/**
 * Content Script - OTT 이중자막
 *
 * 쿠팡플레이 / 넷플릭스에서 한국어+영어 자막을 동시 오버레이합니다.
 * - 쿠팡플레이: 자막 설정 패널에 "한국어+영어" 옵션 주입
 * - 넷플릭스: 자막 설정 패널에 "한국어+영어" 옵션 주입
 * - 공통: 영상 위에 이중자막 오버레이 렌더링
 */

(function () {
  'use strict';

  // === 플랫폼 감지 ===
  const hostname = location.hostname;
  const PLATFORM = hostname.includes('netflix')
    ? 'netflix'
    : hostname.includes('coupangplay')
      ? 'coupangplay'
      : 'unknown';

  if (PLATFORM === 'unknown') return;

  const subtitleSessionApi = globalThis.OTTDualSubsSession || {};
  const resolveSubtitleSourceUpdate =
    subtitleSessionApi.resolveSubtitleSourceUpdate ||
    ((currentSignature, urls, formats) => {
      const safeUrls = Array.isArray(urls) ? urls : [];
      const safeFormats = Array.isArray(formats) ? formats : [];
      const recentUrls = safeUrls.slice(-2);
      const recentFormats = safeFormats.slice(-2);
      const sources = recentUrls.map((url, index) => ({
        url,
        format: recentFormats[index] || 'vtt',
      }));
      const signature = sources.map((source) => `${source.url}::${source.format}`).join('|');
      return { sources, signature, changed: signature !== currentSignature };
    });

  // === 상태 ===
  let isEnabled = false;
  let koCues = [];
  let enCues = [];
  let jaCues = []; // 넷플릭스가 주는 실제 일본어 자막 (위 줄 日本語일 때)
  let overlayEl = null;
  let annotationController = null;
  let jaVocab = null; // 일본어 단어 카드
  let jaVocabVisible = false;
  let koTextEl = null;
  let enTextEl = null;
  let videoEl = document.querySelector('video');
  let animFrameId = null;
  let subtitleUrls = [];
  let subtitleFormats = [];
  let subtitleSignature = '';
  let loadRequestId = 0;
  let lastKnownHref = location.href;

  // === 설정 (기본값) ===
  // 2026-10: 기본 글씨를 키움(영어 18→26, 한국어 20→30). 사용자가 바꾼 값은 저장해 다음 편에도 쓴다.
  let settings = {
    enFontSize: 26,
    koFontSize: 30,
    enColor: '#FFD54F',
    position: 'bottom',
    inlineNotes: true,
    annotationDepth: 'medium',
    subLang: 'en', // 'en' = 영어 원문, 'ja' = 일본어 무료 베타(영어 자막을 AI 번역)
    jaVocab: 'n4', // 일본어 단어 카드: off | all | n4 | n3 | n2 | n1 (그 급수 이상)
    dub: 'off', // 'off' | 'ko'(아래 줄 한국어) | 'ja'(위 줄 일본어) — AI 더빙 실험
    dubVoice: 'typecast', // 'typecast'(기본, 감정 연기) | 'fish'(Fish Audio 무료 모델)
  };

  // === AI 자막 생성·번역 (무료 베타) ===
  // 위 줄(영어/일본어)과 아래 줄(한국어) 중 OTT가 주지 않는 자막은 AI로 만들어 채운다.
  const betaApi = globalThis.OTTDualSubsTranslateBeta;
  let renderEpoch = 0;
  let betaBadgeEl = null;
  let linePlan = { top: null, bottom: null };
  const SINGLE_TRACK_WAIT_MS = 8000;
  let singleTrackTimer = null;
  let singleTrackReadyUrl = '';
  let singleTrackExtended = false;

  function betaRequest(message) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(message, (response) => {
          resolve(chrome.runtime.lastError ? { ok: false, code: 'RUNTIME_ERROR' } : response);
        });
      } catch { resolve({ ok: false, code: 'RUNTIME_ERROR' }); }
    });
  }
  const topTranslator = betaApi ? betaApi.createTranslator({ request: betaRequest, onChange: () => { renderEpoch += 1; } }) : null;
  const bottomTranslator = betaApi ? betaApi.createTranslator({ request: betaRequest, onChange: () => { renderEpoch += 1; } }) : null;

  // === 넷플릭스 우선 (2026-12-06) ===
  // 넷플릭스는 작품마다 자막·더빙 음성이 많다. AI로 만들기 전에 넷플릭스 트랙부터 찾아 쓰고, 없을 때만 AI로 만든다.
  const nf = {
    checked: {}, // 언어 → 확인 끝
    pending: {}, // 언어 → 확인 중 (그동안 AI를 시작하지 않는다)
    extraUrls: new Set(), // 두 줄 자막 밖에서 따로 쓰는 자막 URL (일본어)
    urlLang: new Map(), // URL → 판별한 언어
    holdNew: null, // 트랙을 바꾸는 동안 새로 잡힌 URL은 판별 전까지 두 줄 자막에 넣지 않는다
    jaUrl: '',
    added: [], // 넷플릭스 목록에서 직접 받은 한국어·영어 자막 { url, format }
    queue: Promise.resolve(), // 트랙 확인은 한 번에 하나씩
    dub: { key: '', state: '', origAudioId: null },
    notice: { text: '', until: 0 },
  };
  function baseLang(code) { return String(code || '').toLowerCase().split('-')[0]; }
  function nfBridge(op, args = {}) {
    if (PLATFORM !== 'netflix') return Promise.resolve(null);
    return new Promise((resolve) => {
      const id = 'ottds-' + Math.random().toString(36).slice(2);
      const done = (result) => { window.removeEventListener('message', onMessage); clearTimeout(timer); resolve(result); };
      const onMessage = (event) => { if (event.source === window && event.data && event.data.__ottDualSubs === 'res' && event.data.id === id) done(event.data.result); };
      const timer = setTimeout(() => done(null), 3000);
      window.addEventListener('message', onMessage);
      window.postMessage({ __ottDualSubs: 'req', id, op, args }, location.origin);
    });
  }
  function nfNotice(text) {
    nf.notice = { text, until: Date.now() + 7000 };
    renderEpoch += 1;
    setTimeout(() => { renderEpoch += 1; }, 7100);
  }
  function backgroundSources() {
    return new Promise((resolve) => {
      try { chrome.runtime.sendMessage({ type: 'GET_MY_SUBTITLES' }, (res) => { void chrome.runtime.lastError; resolve((res && res.subtitles) || []); }); } catch { resolve([]); }
    });
  }
  async function cuesFromUrl(url, format) {
    const text = await (await fetch(url)).text();
    const kind = detectFormat(text) || format;
    return kind === 'ttml' ? parseTTML(text) : parseVTT(text);
  }
  function netflixMovieId() {
    const m = location.pathname.match(/\/watch\/(\d+)/);
    return m ? m[1] : '';
  }
  async function langOfUrl(source) {
    if (nf.urlLang.has(source.url)) return nf.urlLang.get(source.url);
    let lang = '';
    try {
      const cues = await cuesFromUrl(source.url, source.format);
      if (cues.length) lang = betaApi ? betaApi.detectLang(cues) : (isKorean(cues) ? 'ko' : 'en');
    } catch {}
    nf.urlLang.set(source.url, lang);
    return lang;
  }
  // 넷플릭스 자막 트랙을 잠깐 그 언어로 바꿔 자막 파일을 받게 한 뒤 원래 트랙으로 돌린다.
  // 넷플릭스 기본 자막은 이중자막이 가리고 있어서 바뀌는 게 화면에 보이지 않는다.
  // 넷플릭스에 그 언어 자막이 있으면 { url, format, via }를 돌려준다. 확인 순서:
  // ① 재생 시작 때 넷플릭스가 받은 목록의 자막 주소 ② 이미 잡힌 자막 ③ 자막 트랙을 잠깐 바꿔 내려받기
  function loadNetflixText(lang) {
    const run = nf.queue.then(() => loadNetflixTextNow(lang));
    nf.queue = run.catch(() => null);
    return run;
  }
  async function loadNetflixTextNow(lang) {
    const viaManifest = await nfBridge('textUrl', { lang, movieId: netflixMovieId() });
    if (viaManifest?.ok && viaManifest.url) {
      const cues = await cuesFromUrl(viaManifest.url, viaManifest.format).catch(() => []);
      const detected = cues.length ? (betaApi ? betaApi.detectLang(cues) : '') : '';
      if (cues.length && (!detected || detected === lang)) {
        nf.urlLang.set(viaManifest.url, lang);
        return { url: viaManifest.url, format: viaManifest.format, via: 'manifest', cues };
      }
    }
    const url = await loadNetflixTextBySwitch(lang);
    return url ? { url, format: 'ttml', via: 'switch' } : null;
  }
  async function loadNetflixTextBySwitch(lang) {
    const info = await nfBridge('tracks');
    if (!info?.ok) return null;
    const track = info.text.find((t) => !t.none && !t.forced && !t.image && baseLang(t.lang) === lang);
    if (!track) return null;
    const known = await backgroundSources();
    for (const source of known) if ((await langOfUrl(source)) === lang) return source.url;
    nf.holdNew = new Set(known.map((s) => s.url));
    const previous = info.currentText;
    let found = '';
    try {
      if (previous?.id !== track.id) await nfBridge('setText', { id: track.id });
      for (let i = 0; i < 20 && !found; i++) {
        await new Promise((r) => setTimeout(r, 500));
        for (const source of await backgroundSources()) {
          if (nf.holdNew.has(source.url)) continue;
          if ((await langOfUrl(source)) === lang) { found = source.url; break; }
        }
      }
    } finally {
      if (previous && previous.id !== track.id) await nfBridge('setText', { id: previous.id });
      nf.holdNew = null;
    }
    return found || null;
  }
  async function releaseHeldSources() {
    const subs = await backgroundSources();
    if (!subs.length) return;
    const changed = applySubtitleSourceUpdate(subs.map((s) => s.url), subs.map((s) => s.format), 'netflix-track');
    if (changed && isEnabled) reloadActiveSubtitles('netflix-track').catch(() => {});
  }
  // 한국어·영어 중 하나만 잡혔을 때: 넷플릭스에 그 언어 자막이 있으면 받아서 두 줄 자막에 넣는다.
  async function ensureNetflixCore(lang) {
    if (PLATFORM !== 'netflix' || nf.checked[lang] || nf.pending[lang]) return;
    nf.pending[lang] = true;
    let found = null;
    try { found = await loadNetflixText(lang); } catch {}
    if (found?.via === 'manifest' && !nf.added.some((s) => s.url === found.url)) nf.added.push({ url: found.url, format: found.format });
    nf.pending[lang] = false;
    nf.checked[lang] = true;
    if (found) nfNotice(`넷플릭스 ${lang === 'ko' ? '한국어' : '영어'} 자막을 찾아 썼어요`);
    await releaseHeldSources();
    syncTranslation();
  }
  // 위 줄 日本語: 넷플릭스 일본어 자막이 있으면 그걸 쓰고, 없을 때만 영어 자막을 AI로 번역한다.
  async function ensureNetflixJa() {
    if (PLATFORM !== 'netflix' || nf.checked.ja || nf.pending.ja) return;
    nf.pending.ja = true;
    try {
      const found = nf.jaUrl ? { url: nf.jaUrl } : await loadNetflixText('ja');
      if (found?.url) {
        nf.jaUrl = found.url;
        nf.extraUrls.add(found.url);
        jaCues = found.cues || await cuesFromUrl(found.url, found.format).catch(() => []);
        if (jaCues.length) nfNotice('넷플릭스 일본어 자막을 써요');
      }
    } catch {}
    nf.pending.ja = false;
    nf.checked.ja = true;
    await releaseHeldSources();
    syncTranslation();
  }
  // 더빙: 원래 음성이 그 언어면 그대로 듣고, 넷플릭스 더빙 음성이 있으면 그 음성으로 바꾼다. 둘 다 없을 때만 AI 더빙.
  function syncNetflixDub(want) {
    const key = want + '|' + location.pathname;
    if (nf.dub.key === key) return;
    nf.dub.key = key;
    if (!want) {
      nf.dub.state = '';
      if (nf.dub.origAudioId) { const id = nf.dub.origAudioId; nf.dub.origAudioId = null; nfBridge('setAudio', { id }); }
      return;
    }
    nf.dub.state = 'checking';
    const name = want === 'ko' ? '한국어' : '일본어';
    (async () => {
      const info = await nfBridge('tracks');
      if (nf.dub.key !== key) return;
      const finish = (state, notice) => { nf.dub.state = state; if (notice) nfNotice(notice); syncDub(); };
      if (!info?.ok || !info.audio.length) return finish('ai');
      const original = info.audio.find((a) => a.native) || info.currentAudio;
      if (baseLang(original?.lang) === want) {
        if (nf.dub.origAudioId) { await nfBridge('setAudio', { id: nf.dub.origAudioId }); nf.dub.origAudioId = null; }
        return finish('original', `원래 음성이 ${name}라 AI 더빙 없이 그대로 들어요`);
      }
      const dubTrack = info.audio.find((a) => baseLang(a.lang) === want && !a.description);
      if (dubTrack) {
        if (!nf.dub.origAudioId) nf.dub.origAudioId = info.currentAudio?.id || null;
        const res = await nfBridge('setAudio', { id: dubTrack.id });
        if (nf.dub.key !== key) return;
        if (res?.ok) return finish('netflix', `넷플릭스 ${name} 더빙 음성으로 바꿨어요`);
      }
      if (nf.dub.origAudioId) { await nfBridge('setAudio', { id: nf.dub.origAudioId }); nf.dub.origAudioId = null; }
      finish('ai', `넷플릭스에 ${name} 더빙이 없어 AI 더빙으로 읽어요`);
    })();
  }

  // === AI 더빙 (실험) ===
  const dubApi = globalThis.OTTDualSubsDubBeta;
  function dubPlan() {
    if (settings.dub === 'ko') return linePlan.bottom ? { plan: linePlan.bottom, translator: bottomTranslator, lang: 'ko' } : null;
    if (settings.dub === 'ja' && (linePlan.top?.to === 'ja' || (linePlan.top?.kind === 'real' && linePlan.top.from === 'ja'))) return { plan: linePlan.top, translator: topTranslator, lang: 'ja' };
    return null;
  }
  function dubItems(from, to) {
    const target = dubPlan();
    if (!target) return [];
    const cues = sourceCues(target.plan.from);
    const textOf = (i) => {
      if (i < 0 || i >= cues.length || !dubApi) return '';
      return dubApi.cleanText(target.plan.kind === 'real' ? cues[i].text : target.translator?.textAt(i));
    };
    const out = [];
    for (let i = 0; i < cues.length; i++) {
      const cue = cues[i];
      if (cue.endTime <= from) continue;
      if (cue.startTime >= to) break;
      const text = textOf(i);
      if (!text) continue;
      // 감정 연기를 위해 앞뒤 대사를 함께 보낸다.
      out.push({ key: target.lang + ':' + cue.startTime.toFixed(2) + ':' + text, text, prev: textOf(i - 1), next: textOf(i + 1), start: cue.startTime, end: cue.endTime });
    }
    return out;
  }
  const dubber = dubApi ? dubApi.createDubber({
    request: betaRequest,
    getVideo: () => videoEl,
    getItems: dubItems,
    onChange: () => { renderEpoch += 1; },
  }) : null;
  function syncDub() {
    if (!dubber) return;
    if (PLATFORM === 'netflix') {
      syncNetflixDub(isEnabled && (settings.dub === 'ko' || settings.dub === 'ja') ? settings.dub : '');
      if (['checking', 'original', 'netflix'].includes(nf.dub.state)) { dubber.setLang(''); return; }
    }
    dubber.setLang(isEnabled && dubPlan() ? dubPlan().lang : '', settings.dubVoice === 'fish' ? 'fish' : 'typecast');
  }

  function betaLang() {
    return betaApi && betaApi.isBetaLang(settings.subLang) ? settings.subLang : '';
  }

  function dualLabel() {
    return betaLang() === 'ja' ? '한국어+日本語' : '한국어+영어';
  }

  function sourceCues(lang) {
    return lang === 'ko' ? koCues : lang === 'ja' ? jaCues : enCues;
  }

  function syncOne(translator, plan) {
    if (!translator) return;
    const current = translator.status();
    if (!plan || plan.kind !== 'ai' || !isEnabled) {
      if (current.lang) { translator.stop(); renderEpoch += 1; }
      return;
    }
    const cues = sourceCues(plan.from);
    if (current.src === plan.from && current.lang === plan.to && current.total === cues.length) return;
    translator.start(cues, plan.to, () => (videoEl ? videoEl.currentTime : 0), plan.from);
    renderEpoch += 1;
  }

  function syncTranslation() {
    if (PLATFORM === 'netflix' && isEnabled) {
      if (!koCues.length && enCues.length) ensureNetflixCore('ko');
      if (!enCues.length && koCues.length) ensureNetflixCore('en');
      if (settings.subLang === 'ja' && !jaCues.length) ensureNetflixJa();
    }
    linePlan = betaApi
      ? betaApi.planLines({ koReal: koCues.length > 0, enReal: enCues.length > 0, jaReal: jaCues.length > 0, subLang: settings.subLang, pending: nf.pending })
      : { top: enCues.length ? { kind: 'real', from: 'en' } : null, bottom: koCues.length ? { kind: 'real', from: 'ko' } : null };
    if (!annotationsAllowed()) annotationController?.clear();
    syncOne(topTranslator, linePlan.top);
    syncOne(bottomTranslator, linePlan.bottom);
    syncDub();
    renderEpoch += 1;
  }

  // 영어 표현 주석은 실제 영어·한국어 자막이 모두 있고 위 줄이 영어 원문일 때만 쓴다.
  function annotationsAllowed() {
    return linePlan.top?.kind === 'real' && linePlan.top.from === 'en' && linePlan.bottom?.kind === 'real';
  }

  function aiStatusText(plan, status) {
    if (!plan || plan.kind !== 'ai' || !status || !status.lang) return '';
    const target = plan.to === 'ja' ? '日本語 베타' : plan.to === 'en' ? '영어 자막이 없어 AI로' : '한국어 자막이 없어 AI로';
    const verb = plan.to === 'ja' ? '번역' : '만드는';
    if (status.state === 'working') return plan.to === 'ja' ? `${target} · AI 번역 중 ${status.done}/${status.total}` : `${target} ${verb} 중 ${status.done}/${status.total}`;
    if (status.state === 'limit') {
      return status.code === 'USER_LIMIT' || status.code === 'DAILY_LIMIT'
        ? '오늘 무료 AI 자막 한도에 도달했어요. 내일 다시 이용할 수 있어요'
        : 'AI 자막을 쓸 수 없어요';
    }
    if (status.state === 'error' || status.state === 'partial') return `AI 자막 일부 실패 (${status.done}/${status.total})`;
    if (status.state === 'ready') return '';
    return '';
  }

  function betaBadgeText() {
    const dubStatus = dubber ? dubber.status() : null;
    const dubText = dubStatus?.lang
      ? dubStatus.state === 'loading' ? 'AI 더빙 준비 중'
        : dubStatus.state === 'limit' ? '오늘 AI 더빙 한도에 도달했어요'
        : dubStatus.state === 'error' ? 'AI 더빙 일부 실패' : ''
      : '';
    const parts = [
      nf.notice.until > Date.now() ? nf.notice.text : '',
      nf.pending.ja || nf.pending.ko || nf.pending.en || nf.dub.state === 'checking' ? '넷플릭스 자막·음성 확인 중' : '',
      aiStatusText(linePlan.top, topTranslator?.status()),
      aiStatusText(linePlan.bottom, bottomTranslator?.status()),
      dubText,
    ].filter(Boolean);
    return [...new Set(parts)].join(' · ');
  }

  // 자막이 하나만 잡힐 때: 잠시 기다렸다가(두 번째 자막이 올 수 있으므로) 하나로도 켠다.
  function listedTrackLangs() {
    const out = new Set();
    try {
      for (const track of Array.from(videoEl?.textTracks || [])) {
        const code = String(track.language || '').toLowerCase();
        const label = String(track.label || '');
        if (code.startsWith('en') || /english|영어/i.test(label)) out.add('en');
        if (code.startsWith('ko') || /korean|한국어/i.test(label)) out.add('ko');
      }
    } catch {}
    return out;
  }

  function wakeListedTracks() {
    try {
      for (const track of Array.from(videoEl?.textTracks || [])) {
        const code = String(track.language || '').toLowerCase();
        if ((code.startsWith('en') || code.startsWith('ko')) && track.mode === 'disabled') track.mode = 'hidden';
      }
    } catch {}
  }

  function hasEnoughTracks() {
    return subtitleUrls.length >= 2 || (subtitleUrls.length === 1 && singleTrackReadyUrl === subtitleUrls[0]);
  }

  function markSingleTrackReady(reason) {
    if (subtitleUrls.length !== 1) return;
    singleTrackReadyUrl = subtitleUrls[0];
    console.log(`[이중자막][${PLATFORM}] 자막 1개로 시작 (${reason}) — 없는 언어는 AI로 생성`);
    if (isEnabled) reloadActiveSubtitles('single-track').catch(() => {});
    else tryAutoEnable('single-track');
  }

  function scheduleSingleTrack() {
    clearTimeout(singleTrackTimer);
    if (subtitleUrls.length !== 1 || singleTrackReadyUrl === subtitleUrls[0]) return;
    const url = subtitleUrls[0];
    wakeListedTracks();
    singleTrackTimer = setTimeout(() => {
      if (subtitleUrls.length !== 1 || subtitleUrls[0] !== url) return;
      // 플레이어 목록에 영어·한국어가 모두 있으면 한 번 더 기다린다(실제 자막이 더 정확하므로).
      if (!singleTrackExtended && listedTrackLangs().size >= 2) {
        singleTrackExtended = true;
        wakeListedTracks();
        scheduleSingleTrack();
        return;
      }
      markSingleTrackReady('timeout');
    }, SINGLE_TRACK_WAIT_MS);
  }

  // 저장된 설정과 "이중자막 켜 둠" 상태를 불러온다. 켜 둔 상태면 다음 편·새로고침에도 자동으로 켠다.
  let autoEnable = false;
  try {
    chrome.storage.local.get(['dualSettings', 'dualEnabled'], (saved) => {
      saved = saved || {};
      if (saved.dualSettings) { settings = { ...settings, ...saved.dualSettings }; applySettings(); }
      autoEnable = saved.dualEnabled === true;
      if (autoEnable) tryAutoEnable('stored');
    });
  } catch {}

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if(area==='local' && changes.dualSettings?.newValue){settings={...settings,...changes.dualSettings.newValue};applySettings();}
      if(area==='local' && changes.studyGeminiConfig)annotationController?.refreshStatus({force:true});
    });
  } catch {}
  function saveEnabled(value) {
    autoEnable = value;
    try { chrome.storage.local.set({ dualEnabled: value }); } catch {}
  }

  let autoEnabling = false;
  async function tryAutoEnable(reason) {
    if (!autoEnable || isEnabled || autoEnabling) return;
    autoEnabling = true;
    try {
      if (await ensureSubtitleSources()) {
        console.log(`[이중자막][${PLATFORM}] 자동 켜기 (${reason})`);
        await enableDualSubs();
        const dualOpt = document.getElementById('dual-sub-option');
        if (dualOpt) applyActiveStyle(dualOpt);
      } else { createWaitingIndicator(); }
    } finally { autoEnabling = false; }
  }

  // ------------------------------------------------------------------
  // 1) 메시지 수신 (Background / Popup → Content)
  // ------------------------------------------------------------------
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.type === 'SUBTITLE_URLS') {
      const changed = applySubtitleSourceUpdate(message.urls, message.formats, 'message');
      console.log(`[이중자막][${PLATFORM}] 자막 URL 수신: ${subtitleUrls.length}개`);

      if (changed && isEnabled) {
        reloadActiveSubtitles('subtitle-update').catch(() => {});
      } else if (!isEnabled) {
        tryAutoEnable('subtitle-detected');
      }

      sendResponse({ ok: true });
      return true;
    }

    if (message.type === 'TOGGLE_DUAL_SUBS') {
      saveEnabled(Boolean(message.enabled));
      message.enabled ? enableDualSubs() : disableDualSubs();
      sendResponse({ ok: true });
      return true;
    }

    if (message.type === 'UPDATE_SETTINGS') {
      settings = { ...settings, ...message.settings };
      applySettings();
      try { chrome.storage.local.set({ dualSettings: settings }); } catch {}
      sendResponse({ ok: true });
      return true;
    }

    if (message.type === 'GET_DUAL_SUB_STATUS') {
      sendResponse({
        enabled: isEnabled,
        hasSubtitles: hasEnoughTracks(),
        platform: PLATFORM,
        subLang: settings.subLang,
        translation: {
          plan: linePlan,
          top: topTranslator ? topTranslator.status() : null,
          bottom: bottomTranslator ? bottomTranslator.status() : null,
        },
      });
      return true;
    }

    return true;
  });

  // ------------------------------------------------------------------
  // 2) 자막 설정 패널 감시 → "한국어+영어" 옵션 주입
  // ------------------------------------------------------------------
  const panelObserver = new MutationObserver(() => {
    injectDualOption();
  });
  panelObserver.observe(document.body, { childList: true, subtree: true });

  function injectDualOption() {
    if (document.getElementById('dual-sub-option')) return;

    if (PLATFORM === 'coupangplay') {
      injectCoupangOption();
    } else if (PLATFORM === 'netflix') {
      injectNetflixOption();
    }
  }

  function injectCoupangOption() {
    const items = findCoupangSubtitleItems();
    if (items.length === 0) return;
    injectAfterLastItem(items);
  }

  function findCoupangSubtitleItems() {
    const items = [];
    // 2026-10: 쿠팡플레이가 '자막' 제목을 <h4>로 바꿔서 제목 태그도 함께 찾는다.
    const allElements = document.querySelectorAll('div, span, li, button, p, h1, h2, h3, h4, h5, h6');
    let sectionFound = false;

    for (const el of allElements) {
      const text = el.textContent?.trim();
      if (text === '자막' && el.offsetParent !== null) {
        sectionFound = true;
        continue;
      }
      if (sectionFound) {
        if (
          (text === '자막없음' || text === '한국어' || text === '영어' || text === 'English' || text === 'Korean') &&
          el.offsetParent !== null &&
          el.children.length <= 2
        ) {
          items.push(el);
        }
        if (text === '자막 스타일' || text === '음성') break;
      }
    }
    return items;
  }

  function injectNetflixOption() {
    const items = findNetflixSubtitleItems();
    if (items.length === 0) return;
    injectAfterLastItem(items);
  }

  function findNetflixSubtitleItems() {
    const items = [];
    const allElements = document.querySelectorAll('li, div[role="option"], div[class*="track"]');

    for (const el of allElements) {
      const text = el.textContent?.trim();
      if (!text || text.length > 30) continue;
      if (el.offsetParent === null) continue;

      if (
        text === '한국어' || text === 'Korean' ||
        text === '영어' || text === 'English' ||
        text === '끄기' || text === 'Off'
      ) {
        items.push(el);
      }
    }

    return items;
  }

  function injectAfterLastItem(items) {
    if (items.length === 0) return;

    const lastItem = items[items.length - 1];
    const container = lastItem.parentElement;

    const dualOption = lastItem.cloneNode(true);
    dualOption.id = 'dual-sub-option';

    setInnerText(dualOption, dualLabel());
    removeCheckmark(dualOption);

    if (isEnabled) applyActiveStyle(dualOption);

    dualOption.style.cursor = 'pointer';
    dualOption.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      handleDualOptionClick(container);
    });

    if (lastItem.nextSibling) {
      container.insertBefore(dualOption, lastItem.nextSibling);
    } else {
      container.appendChild(dualOption);
    }

    syncMenuChecks();
    console.log(`[이중자막][${PLATFORM}] "한국어+영어" 옵션 주입 완료`);
  }

  function handleDualOptionClick(container) {
    if (!isEnabled) {
      saveEnabled(true);
      enableDualSubs();

      if (container) {
        container.querySelectorAll('svg, [class*="check"], img[src*="check"]').forEach((el) => {
          if (!el.closest('#dual-sub-option')) {
            el.style.visibility = 'hidden';
          }
        });
      }

      const dualOpt = document.getElementById('dual-sub-option');
      if (dualOpt) applyActiveStyle(dualOpt);
    } else {
      saveEnabled(false);
      disableDualSubs();
    }
  }

  // ------------------------------------------------------------------
  // 3) 이중자막 활성화 / 비활성화
  // ------------------------------------------------------------------
  async function enableDualSubs() {
    isEnabled = true;

    // 사용자가 직접 켰는데 자막이 하나뿐이면 기다리지 않고 바로 시작한다.
    if (!(await ensureSubtitleSources()) && subtitleUrls.length === 1) singleTrackReadyUrl = subtitleUrls[0];
    if (!hasEnoughTracks()) {
      isEnabled = false;
      console.warn(`[이중자막][${PLATFORM}] 자막 2개 미만, 이중자막 불가`);
      return;
    }

    console.log(`[이중자막][${PLATFORM}] 활성화`);
    await loadCurrentSubtitleSet('manual-enable');
  }

  async function ensureSubtitleSources() {
    if (hasEnoughTracks()) {
      return true;
    }

    console.log(`[이중자막][${PLATFORM}] 자막 URL 부족 — Background에 요청`);
    try {
      const res = await new Promise((resolve) => {
        chrome.runtime.sendMessage({ type: 'GET_MY_SUBTITLES' }, (response) => resolve(response || {}));
      });

      if (res.subtitles && res.subtitles.length > 0) {
        applySubtitleSourceUpdate(
          res.subtitles.map((subtitle) => subtitle.url),
          res.subtitles.map((subtitle) => subtitle.format),
          'background-sync'
        );
      }
    } catch {}

    return hasEnoughTracks();
  }

  async function reloadActiveSubtitles(reason) {
    if (!isEnabled) return;

    console.log(`[이중자막][${PLATFORM}] 자막 세트 변경 감지 — 재로딩 (${reason})`);
    resetLoadedCues();
    await loadCurrentSubtitleSet(reason);
  }

  async function loadCurrentSubtitleSet(reason) {
    if (!hasEnoughTracks()) return;

    const requestId = ++loadRequestId;

    try {
      const responses = await Promise.all(subtitleUrls.map((url) => fetch(url)));
      const texts = await Promise.all(responses.map((response) => response.text()));

      if (requestId !== loadRequestId || !isEnabled) return;

      const allCues = texts.map((text, index) => {
        const format = subtitleFormats[index] || detectFormat(text);
        if (format === 'ttml') return parseTTML(text);
        return parseVTT(text);
      });

      assignLanguages(allCues);

      if (requestId !== loadRequestId || !isEnabled) return;

      console.log(`[이중자막] 로드 완료 (${reason}): 한국어 ${koCues.length}개, 영어 ${enCues.length}개`);
      if (!koCues.length && !enCues.length) { isEnabled = false; return; }

      createOverlay();
      if (overlayEl) overlayEl.style.display = 'flex';
      setNativeSubsHidden(true);
      syncMenuChecks();
      startRendering();
      syncTranslation();
    } catch (err) {
      console.error(`[이중자막][${PLATFORM}] 자막 로딩 실패:`, err);
      if (requestId === loadRequestId) {
        isEnabled = false;
      }
    }
  }

  function disableDualSubs() {
    dubber?.reset();
    jaVocab?.hide(); jaVocabVisible = false;
    if (PLATFORM === 'netflix') syncNetflixDub('');
    annotationController?.destroy(); annotationController = null;
    isEnabled = false;
    loadRequestId += 1;
    resetLoadedCues();

    if (overlayEl) overlayEl.style.display = 'none';
    setNativeSubsHidden(false);
    syncMenuChecks();
    if (animFrameId) {
      cancelAnimationFrame(animFrameId);
      animFrameId = null;
    }

    const dualOpt = document.getElementById('dual-sub-option');
    if (dualOpt) dualOpt.style.color = '';
    console.log(`[이중자막][${PLATFORM}] 비활성화`);
  }

  // 이중자막을 켜면 사이트 기본 자막을 숨겨 같은 줄이 겹쳐 보이지 않게 한다.
  function setNativeSubsHidden(hidden) {
    const id = 'dual-sub-hide-native';
    const existing = document.getElementById(id);
    if (!hidden) { if (existing) existing.remove(); return; }
    if (existing) return;
    const style = document.createElement('style');
    style.id = id;
    style.textContent = PLATFORM === 'netflix'
      ? '.player-timedtext{visibility:hidden !important}'
      : '.vjs-text-track-display{visibility:hidden !important}';
    (document.head || document.documentElement).appendChild(style);
  }

  function applySubtitleSourceUpdate(urls, formats, reason) {
    // 일본어처럼 따로 쓰는 자막과, 넷플릭스 트랙 확인 중에 새로 잡힌 자막은 두 줄 자막에 넣지 않는다.
    const kept = (urls || []).map((url, i) => [url, (formats || [])[i]]).filter(([url]) => !nf.extraUrls.has(url) && !(nf.holdNew && !nf.holdNew.has(url)));
    // 넷플릭스 목록에서 직접 받은 자막을 더한다(백그라운드는 이 주소를 모른다).
    for (const source of nf.added) if (!kept.some((pair) => pair[0] === source.url)) kept.push([source.url, source.format]);
    urls = kept.map((pair) => pair[0]);
    formats = kept.map((pair) => pair[1]);
    // 넷플릭스는 자막을 여러 개 잡을 수 있어서(한국어·영어·일본어) 마지막 2개만 남기면 한국어가 빠졌다. 모두 받아 언어로 고른다.
    const update = resolveSubtitleSourceUpdate(subtitleSignature, urls || [], formats || [], PLATFORM === 'netflix' ? 8 : 2);

    subtitleUrls = update.sources.map((source) => source.url);
    subtitleFormats = update.sources.map((source) => source.format || 'vtt');
    subtitleSignature = update.signature;
    if (subtitleUrls.length === 1) scheduleSingleTrack();
    else clearTimeout(singleTrackTimer);

    if (update.changed) {
      console.log(`[이중자막][${PLATFORM}] 자막 세트 갱신 (${reason}): ${subtitleUrls.length}개`);
    }

    return update.changed;
  }

  function resetLoadedCues() {
    koCues = [];
    enCues = [];
    topTranslator?.stop();
    bottomTranslator?.stop();
    linePlan = { top: null, bottom: null };
    renderEpoch += 1;
    clearOverlayText();
  }

  function clearOverlayText() {
    annotationController?.clear();
    if (koTextEl) koTextEl.textContent = '';
    if (enTextEl) enTextEl.textContent = '';
  }

  function resetPlaybackState(reason, resetBackground) {
    annotationController?.clear();
    jaCues = [];
    nf.checked = {}; nf.pending = {}; nf.extraUrls.clear(); nf.urlLang.clear(); nf.jaUrl = ''; nf.holdNew = null; nf.added = [];
    nf.dub = { key: '', state: '', origAudioId: null };
    loadRequestId += 1;
    subtitleUrls = [];
    subtitleFormats = [];
    subtitleSignature = '';
    clearTimeout(singleTrackTimer);
    singleTrackReadyUrl = '';
    singleTrackExtended = false;
    resetLoadedCues();

    if (overlayEl) {
      overlayEl.style.display = isEnabled ? 'flex' : 'none';
    }

    if (resetBackground) {
      chrome.runtime.sendMessage({ type: 'RESET_SUBTITLE_SESSION', reason }, () => {
        void chrome.runtime.lastError;
      });
    }
  }

  function trackRouteChanges() {
    const onRouteMaybeChanged = () => {
      if (location.href === lastKnownHref) return;

      lastKnownHref = location.href;
      resetPlaybackState('route-change', true);
    };

    const originalPushState = history.pushState;
    history.pushState = function (...args) {
      const result = originalPushState.apply(this, args);
      setTimeout(onRouteMaybeChanged, 0);
      return result;
    };

    const originalReplaceState = history.replaceState;
    history.replaceState = function (...args) {
      const result = originalReplaceState.apply(this, args);
      setTimeout(onRouteMaybeChanged, 0);
      return result;
    };

    window.addEventListener('popstate', onRouteMaybeChanged);
  }

  // ------------------------------------------------------------------
  // 4) 자막 포맷 감지 및 언어 판별
  // ------------------------------------------------------------------
  function detectFormat(text) {
    const trimmed = text.trim();
    if (trimmed.startsWith('WEBVTT') || trimmed.startsWith('NOTE')) return 'vtt';
    if (trimmed.startsWith('<?xml') || trimmed.startsWith('<tt')) return 'ttml';
    if (trimmed.includes('-->')) return 'vtt';
    if (trimmed.includes('xmlns')) return 'ttml';
    return 'vtt';
  }

  function assignLanguages(allCues) {
    koCues = [];
    enCues = [];
    const detect = betaApi ? betaApi.detectLang : (cues) => (isKorean(cues) ? 'ko' : 'en');
    const tagged = allCues.map((cues) => ({ cues, lang: detect(cues) })).filter((item) => item.cues.length > 0);
    for (const item of tagged) {
      if (item.lang === 'ko' && !koCues.length) koCues = item.cues;
      else if (item.lang === 'en' && !enCues.length) enCues = item.cues;
      else if (item.lang === 'ja' && !jaCues.length) jaCues = item.cues; // 넷플릭스에서 잡힌 실제 일본어 자막
    }
    // 언어를 못 가린 트랙은 예전처럼 남은 자리에 넣는다.
    for (const item of tagged) {
      if (item.cues === koCues || item.cues === enCues || item.lang === 'ja') continue;
      if (!enCues.length && item.lang !== 'ko') enCues = item.cues;
      else if (!koCues.length && item.lang !== 'en') koCues = item.cues;
    }
  }

  function isKorean(cues) {
    const sample = cues.slice(0, 10).map((cue) => cue.text).join('');
    const korChars = sample.match(/[\uAC00-\uD7AF]/g);
    return Boolean(korChars && korChars.length > 3);
  }

  // ------------------------------------------------------------------
  // 5) 오버레이 UI
  // ------------------------------------------------------------------
  function findVideoContainer() {
    return (PLATFORM === 'netflix' && (videoEl.closest('.watch-video--player-view') || videoEl.closest('[data-uia="video-canvas"]'))) || videoEl.closest('[class*="player"]') || videoEl.parentElement;
  }
  function createWaitingIndicator() {
    if(!autoEnable||!globalThis.OTTDualSubsAnnotations)return;
    videoEl=document.querySelector('video');if(!videoEl)return;
    if(!annotationController){
      const container=findVideoContainer();
      if(getComputedStyle(container).position==='static')container.style.position='relative';
      enTextEl=document.createElement('span');koTextEl=document.createElement('span');
      annotationController=globalThis.OTTDualSubsAnnotations.mount({container,englishEl:enTextEl,koreanEl:koTextEl,getVideo:()=>videoEl,getSettings:()=>settings,request:message=>new Promise(resolve=>{try{chrome.runtime.sendMessage(message,response=>{resolve(chrome.runtime.lastError?{ok:false,code:'RUNTIME_ERROR'}:response);});}catch{resolve({ok:false,code:'RUNTIME_ERROR'});}})});
    }
    annotationController.waitForTracks(subtitleUrls.length);
  }
  function createOverlay() {
    annotationController?.destroy(); annotationController = null;
    const existing = document.getElementById('dual-sub-overlay');
    if (existing) existing.remove();

    videoEl = document.querySelector('video');
    if (!videoEl) {
      setTimeout(createOverlay, 1000);
      return;
    }

    const videoContainer = findVideoContainer();

    overlayEl = document.createElement('div');
    overlayEl.id = 'dual-sub-overlay';
    overlayEl.style.cssText = `
      position: absolute;
      ${settings.position === 'top' ? 'top: 60px;' : 'bottom: 80px;'}
      left: 0; right: 0;
      display: flex; flex-direction: column;
      align-items: center; gap: 6px;
      pointer-events: none;
      z-index: 999999;
    `;

    betaBadgeEl = document.createElement('div');
    betaBadgeEl.id = 'dual-sub-beta-status';
    betaBadgeEl.style.cssText = `
      display: none; font: 600 12px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      color: #FFE082; background: rgba(0,0,0,0.55); border-radius: 10px; padding: 2px 10px;
    `;

    enTextEl = document.createElement('div');
    enTextEl.id = 'dual-sub-en';
    enTextEl.style.cssText = `
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Hiragino Sans', 'Hiragino Kaku Gothic ProN', 'Noto Sans JP', 'Yu Gothic', sans-serif;
      font-size: ${settings.enFontSize}px;
      font-weight: 500;
      color: ${settings.enColor};
      text-align: center;
      text-shadow: 0 0 4px rgba(0,0,0,0.95), 0 0 8px rgba(0,0,0,0.8),
                   1px 1px 3px rgba(0,0,0,0.9), -1px -1px 3px rgba(0,0,0,0.9);
      padding: 2px 16px;
      max-width: 85%;
      line-height: 1.4;
      white-space: pre-wrap;
    `;

    koTextEl = document.createElement('div');
    koTextEl.id = 'dual-sub-ko';
    koTextEl.style.cssText = `
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      font-size: ${settings.koFontSize}px;
      font-weight: 600;
      color: #FFFFFF;
      text-align: center;
      text-shadow: 0 0 4px rgba(0,0,0,0.95), 0 0 8px rgba(0,0,0,0.8),
                   1px 1px 3px rgba(0,0,0,0.9), -1px -1px 3px rgba(0,0,0,0.9);
      padding: 2px 16px;
      max-width: 85%;
      line-height: 1.4;
      white-space: pre-wrap;
    `;

    overlayEl.appendChild(betaBadgeEl);
    overlayEl.appendChild(enTextEl);
    overlayEl.appendChild(koTextEl);

    const containerPos = getComputedStyle(videoContainer).position;
    if (containerPos === 'static') videoContainer.style.position = 'relative';

    videoContainer.appendChild(overlayEl);
    if (globalThis.OTTDualSubsAnnotations) {
      annotationController = globalThis.OTTDualSubsAnnotations.mount({
        container: videoContainer, englishEl: enTextEl, koreanEl: koTextEl,
        getVideo: () => videoEl, getSettings: () => settings,
        request: (message) => new Promise((resolve) => {
          try {
            chrome.runtime.sendMessage(message, (response) => {
              const failed = chrome.runtime.lastError;
              resolve(failed ? { ok: false, code:'RUNTIME_ERROR' } : response);
            });
          } catch { resolve({ ok: false, code:'RUNTIME_ERROR' }); }
        }),
      });
    }
    // 일본어 단어 카드 (JLPT)
    jaVocab?.destroy(); jaVocab = null; jaVocabVisible = false;
    if (globalThis.OTTDualSubsJaVocab) {
      jaVocab = globalThis.OTTDualSubsJaVocab.createJaVocab({ container: videoContainer, lineEl: enTextEl, request: betaRequest, getFilter: () => settings.jaVocab || 'n4' });
    }
    console.log(`[이중자막][${PLATFORM}] 오버레이 생성`);
  }

  function applySettings() {
    jaVocab?.refilter();
    const dualOpt = document.getElementById('dual-sub-option');
    if (dualOpt) setInnerText(dualOpt, dualLabel());
    if (isEnabled && (koCues.length || enCues.length)) syncTranslation();
    if (!annotationsAllowed()) annotationController?.clear();
    else if (annotationController && videoEl) annotationController.update(globalThis.OTTDualSubsStudy?.buildContext(enCues, koCues, videoEl.currentTime));
    renderEpoch += 1;
    if (enTextEl) {
      enTextEl.style.fontSize = settings.enFontSize + 'px';
      enTextEl.style.color = settings.enColor;
    }
    if (koTextEl) {
      koTextEl.style.fontSize = settings.koFontSize + 'px';
    }
    if (overlayEl && settings.position) {
      if (settings.position === 'top') {
        overlayEl.style.bottom = 'auto';
        overlayEl.style.top = '60px';
      } else {
        overlayEl.style.top = 'auto';
        overlayEl.style.bottom = '80px';
      }
    }
  }

  // ------------------------------------------------------------------
  // 6) 렌더링 루프
  // ------------------------------------------------------------------
  function startRendering() {
    if (animFrameId) cancelAnimationFrame(animFrameId);

    let lastKo = null;
    let lastEn = null;
    let lastAnnotationCue = '';
    let lastEpoch = -1;
    let lastWaiting = false;
    let lastBadgeText = '';
    let badgeShownAt = 0;
    let lastShowBadge = null;
    const indexCache = { en: { cue: null, index: -1 }, ko: { cue: null, index: -1 }, ja: { cue: null, index: -1 } };

    function cueIndex(lang, cue) {
      const slot = indexCache[lang];
      if (slot.cue !== cue) { slot.cue = cue; slot.index = cue ? sourceCues(lang).indexOf(cue) : -1; }
      return slot.index;
    }

    // plan에 따라 한 줄의 글자와 상태를 만든다.
    function lineText(plan, translator, time) {
      if (!plan) return { text: '', lang: '', pending: false };
      const cue = findActiveCue(sourceCues(plan.from), time);
      if (!cue) return { text: '', lang: '', pending: false };
      if (plan.kind === 'real') return { text: cue.text, lang: plan.from, pending: false };
      const translated = translator?.textAt(cueIndex(plan.from, cue));
      if (typeof translated === 'string' && translated) return { text: translated, lang: plan.to, pending: false };
      // 번역 전: 영어 원문이 있으면 흐리게 먼저 보여 주고, 한국어 원문은 아래 줄과 겹치므로 비워 둔다.
      if (plan.from === 'en' && plan.to !== 'ko') return { text: cue.text, lang: 'en', pending: true };
      return { text: '', lang: '', pending: true };
    }

    function render() {
      if (!videoEl || !overlayEl || !isEnabled) {
        animFrameId = requestAnimationFrame(render);
        return;
      }

      const time = videoEl.currentTime;
      const top = lineText(linePlan.top, topTranslator, time);
      const bottom = lineText(linePlan.bottom, bottomTranslator, time);
      const epochChanged = renderEpoch !== lastEpoch;

      if (bottom.text !== lastKo || epochChanged) {
        koTextEl.textContent = bottom.text;
        koTextEl.lang = bottom.lang || 'ko';
        koTextEl.style.opacity = bottom.pending ? '0.7' : '1';
        lastKo = bottom.text;
      }
      if (top.text !== lastEn || epochChanged) {
        enTextEl.textContent = top.text;
        enTextEl.lang = top.lang || 'en';
        enTextEl.style.opacity = top.pending ? '0.7' : '1';
        lastEn = top.text;
      }
      // 상태 표시는 지금 줄이 아직 준비 안 됐을 때나, 한도·오류가 생긴 직후 5초만 보여 준다(몰입 방해 방지).
      const waiting = top.pending || bottom.pending;
      if (epochChanged || waiting !== lastWaiting) {
        const badgeNow = betaBadgeText();
        if (badgeNow !== lastBadgeText) { lastBadgeText = badgeNow; badgeShownAt = performance.now(); }
      }
      const showBadge = Boolean(lastBadgeText) && (waiting || performance.now() - badgeShownAt < 5000);
      if (betaBadgeEl && showBadge !== lastShowBadge) {
        betaBadgeEl.textContent = lastBadgeText;
        betaBadgeEl.style.display = showBadge ? 'block' : 'none';
        lastShowBadge = showBadge;
      }
      lastWaiting = waiting;
      if (epochChanged) {
        lastEpoch = renderEpoch;
        // 영어 표현 주석은 실제 영어·한국어 자막이 있고 위 줄이 영어일 때만 보인다.
        const annotationHost = document.getElementById('dual-sub-annotations');
        if (annotationHost) annotationHost.style.display = annotationsAllowed() ? '' : 'none';
      }

      if (annotationsAllowed()) {
        const enCue = findActiveCue(enCues, time);
        const annotationCue = enCue ? enCue.startTime + ':' + enCue.endTime : '';
        if (annotationCue !== lastAnnotationCue) {
          lastAnnotationCue = annotationCue;
          annotationController?.update(globalThis.OTTDualSubsStudy?.buildContext(enCues, koCues, time));
        }
      } else {
        lastAnnotationCue = '';
      }
      // 위 줄이 일본어면 그 대사의 주요 단어를 오른쪽에 보여 준다(JLPT 공부용).
      if (jaVocab && top.lang === 'ja' && !top.pending && linePlan.top) {
        const plan = linePlan.top;
        const cues = sourceCues(plan.from);
        const cue = findActiveCue(cues, time);
        const index = cue ? cueIndex(plan.from, cue) : -1;
        jaVocab.update(index, (i) => {
          const c = cues[i];
          if (!c) return null;
          const ja = plan.kind === 'real' ? c.text : topTranslator?.textAt(i);
          if (typeof ja !== 'string' || !ja) return null;
          const ko = findActiveCue(koCues, c.startTime + Math.min(0.3, (c.endTime - c.startTime) / 2));
          return { ja, ko: ko ? ko.text : '' };
        }, cues.length);
        jaVocabVisible = true;
      } else if (jaVocabVisible) {
        jaVocab?.hide();
        jaVocabVisible = false;
      }
      dubber?.tick();
      animFrameId = requestAnimationFrame(render);
    }

    render();
  }

  // ------------------------------------------------------------------
  // 7) 유틸리티
  // ------------------------------------------------------------------
  function setInnerText(el, text) {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let node;
    let found = false;

    while ((node = walker.nextNode())) {
      if (node.textContent.trim().length > 0) {
        node.textContent = text;
        found = true;
        break;
      }
    }

    if (!found) el.textContent = text;
  }

  function removeCheckmark(el) {
    el.querySelectorAll('svg').forEach((svg) => svg.remove());
    el.querySelectorAll('[class*="check"], [class*="Check"], img[src*="check"]').forEach((check) => check.remove());
  }

  // 이중자막이 켜져 있으면 메뉴의 다른 항목 체크 표시를 숨기고, 꺼지면 되돌린다.
  function syncMenuChecks() {
    const dualOpt = document.getElementById('dual-sub-option');
    if (!dualOpt || !dualOpt.parentElement) return;
    dualOpt.parentElement.querySelectorAll('svg, [class*="check"], img[src*="check"]').forEach((el) => {
      if (!el.closest('#dual-sub-option')) el.style.visibility = isEnabled ? 'hidden' : '';
    });
    dualOpt.style.color = isEnabled ? '#56CCF2' : '';
  }

  function applyActiveStyle(el) {
    el.style.color = '#56CCF2';
  }

  const videoObserver = new MutationObserver(() => {
    const newVideo = document.querySelector('video');

    if (!videoEl && newVideo) {
      videoEl = newVideo;
      return;
    }

    if (newVideo && newVideo !== videoEl) {
      videoEl = newVideo;
      resetPlaybackState('video-change', false);

      if (isEnabled) {
        createOverlay();
      }
    }
    if (newVideo && !newVideo.__dualSubHooked) {
      newVideo.__dualSubHooked = true;
      newVideo.addEventListener('playing', () => tryAutoEnable('playing'));
      newVideo.addEventListener('seeking', () => dubber?.onSeek());
    }
    if(autoEnable&&!isEnabled&&!hasEnoughTracks())createWaitingIndicator();
  });
  videoObserver.observe(document.body, { childList: true, subtree: true });

  trackRouteChanges();

  // 영상 위 플로팅 조작 바 (videospeed처럼)
  if (globalThis.OTTDualSubsFloat) {
    globalThis.OTTDualSubsFloat.createFloatUI({
      // 넷플릭스는 /watch, 쿠팡플레이는 /play 화면에서만 띄운다(홈 미리보기 영상 제외).
      getVideo: () => (/\/(watch|play)\//.test(location.pathname) ? (videoEl && videoEl.isConnected ? videoEl : document.querySelector('video')) : null),
      getState: () => ({ enabled: isEnabled, subLang: settings.subLang, dub: settings.dub, jaVocab: settings.jaVocab, inlineNotes: settings.inlineNotes, enFontSize: settings.enFontSize, koFontSize: settings.koFontSize }),
      onAction: (type, value) => {
        if (type === 'toggle') { saveEnabled(Boolean(value)); value ? enableDualSubs() : disableDualSubs(); return; }
        settings = { ...settings, ...value };
        applySettings();
        try { chrome.storage.local.set({ dualSettings: settings }); } catch {}
      },
    });
  }

  console.log(`[이중자막] Content Script 로드 (${PLATFORM})`);
})();
