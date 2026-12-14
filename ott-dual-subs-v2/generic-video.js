/**
 * 모든 사이트의 <video>에 이중자막 (실험, 2026-12-07)
 *
 * 팝업에서 "모든 사이트 영상"을 켜면 쿠팡플레이·넷플릭스 밖의 페이지에도 이 스크립트가 들어간다.
 * - 페이지(열린 shadow DOM 포함)에서 재생 중인 큰 <video>를 찾는다.
 * - 영상에 들어 있는 자막 트랙(textTracks)을 읽는다. 자막 파일을 따로 내려받지 않는다.
 * - 위 줄: 원문 자막(위 줄 언어가 日本語면 일본어 번역), 아래 줄: 한국어 번역.
 *   원문이 한국어면 위 줄은 비우고 아래 줄에 한국어 원문.
 * - 번역은 쿠팡·넷플릭스와 같은 서버(BETA_TRANSLATE)를 쓴다.
 * - 영상에 자막 트랙이 없으면(YouTube처럼 자막을 따로 그리는 사이트 포함) 아무것도 하지 않는다.
 * - 2026-12-13: 타빙(tving.com)도 이 스크립트를 쓴다(매니페스트에서 기본으로 들어감). 타빙 플레이어는 고른 언어 하나만
 *   텍스트 트랙에 채우므로, tving-bridge.js가 재생 정보에서 잡은 언어별 .vtt(한국어·영어 해설 자막)를 직접 받아
 *   위 줄 영어(또는 일본어) 실제 자막 + 아래 줄 한국어 실제 자막으로 보여 준다. 한쪽만 있으면 기존처럼 AI 번역.
 * - 2026-12-14: 웨이브(wavve.com)도 기본으로 들어간다. Shaka 플레이어가 자막을 직접 그려서 텍스트 트랙이 비어 있으므로,
 *   페이지가 받은 언어별 자막 파일(…/VTT/KO/…/subtitle.vtt, 썸네일 vtt 제외)을 읽는다. 싱크는 웨이브 화면 자막(.subtitle-box)과
 *   파일 문장을 비교해 보정한다. 한국어 자막만 있으면 위 줄은 AI 번역(영어 또는 일본어), 아래 줄은 실제 한국어 자막.
 * - 2026-12-08: Video.js처럼 자막을 직접 그리는 플레이어(AWS Skill Builder/Articulate Rise 등)는
 *   video.textTracks가 비어 있다. 이때는 페이지가 내려받은 .vtt 파일(리소스 기록)을 찾아 직접 읽는다.
 *   플로팅 배지는 자막을 못 찾아도 큰 영상이면 띄워서, 확장이 붙었는지 알 수 있게 한다.
 */
(function () {
  'use strict';
  if (window.__ottDualSubsGeneric) return;
  window.__ottDualSubsGeneric = true;
  if (/(^|\.)(netflix\.com|coupangplay\.com)$/.test(location.hostname)) return;

  const betaApi = globalThis.OTTDualSubsTranslateBeta;
  if (!betaApi) return;

  const MIN_WIDTH = 360;
  const MIN_DURATION = 45;
  let settings = { enFontSize: 26, koFontSize: 30, enColor: '#FFD54F', subLang: 'en' };
  let enabled = true; // 팝업 스위치(이 탭)
  let video = null;
  let track = null;
  let trackOrigMode = '';
  let srcLang = '';
  let cues = [];
  let startedCount = 0;
  let lastGrowth = 0;
  let overlay = null, topEl = null, bottomEl = null, badgeEl = null;
  let raf = 0;
  let extUrl = '';        // 리소스 기록에서 찾은 .vtt 주소(텍스트 트랙이 없을 때)
  let extLoading = '';
  const extTried = new Set();
  let nativeDisplayHidden = [];
  // 타빙
  const isTving = /(^|\.)tving\.com$/.test(location.hostname);
  let tvSubs = [];
  const tvLoaded = {};   // lang -> { url, cues }
  let tvKey = '';
  let tvPath = location.pathname, tvNavAt = 0;
  let koReal = [];       // 아래 줄에 쓰는 실제 한국어 자막(타빙)
  // 타빙 영상 시간축은 0초가 아니라 몇 초(예: 6.048초) 늦게 시작하고, 자막 파일은 0초 기준이다.
  // 플레이어가 맞춰 넣은 텍스트 트랙 문장과 파일 문장을 비교해 보정값을 구한다(2026-12-13 싱크 수정).
  let tvOffset = null;   // 초
  let tvOffsetKey = '';
  let tvOffsetSaved = null; // 이전에 구한 값(텍스트 트랙이 비어 있을 때 임시로 씀)
  // 웨이브
  const isWavve = /(^|\.)wavve\.com$/.test(location.hostname);
  const wvFiles = [];    // { url, lang, at(performance 시각) }
  let wvCid = null, wvNavAt = 0;
  let wvOffset = null;
  const wvObs = [];
  function wvNote(u, at) {
    const m = /\/VTT\/([A-Za-z]{2,3})\/[^?#]*\.vtt(\?|#|$)/.exec(u || '');
    if (!m || /thumbnail/i.test(u)) return;
    if (wvFiles.some((f) => f.url === u)) return;
    wvFiles.push({ url: u, lang: m[1].toLowerCase().slice(0, 2), at: Number.isFinite(at) ? at : performance.now() });
    if (wvFiles.length > 30) wvFiles.shift();
  }
  if (isWavve) {
    // 리소스 기록 버퍼가 차도 놓치지 않게 관찰자로도 받는다.
    try { new PerformanceObserver((list) => { for (const e of list.getEntries()) wvNote(e.name, e.startTime); }).observe({ type: 'resource', buffered: true }); } catch {}
  }
  if (isTving) { try { chrome.storage.local.get(['tvingOffset'], (r) => { if (Number.isFinite(r?.tvingOffset)) tvOffsetSaved = r.tvingOffset; }); } catch {} }
  if (isTving) {
    window.addEventListener('message', (e) => {
      if (e.source === window && e.data && e.data.__ottds === 'tving-subs' && Array.isArray(e.data.subs)) tvSubs = e.data.subs;
    });
  }

  function request(message) {
    return new Promise((resolve) => {
      try { chrome.runtime.sendMessage(message, (res) => resolve(chrome.runtime.lastError ? { ok: false, code: 'RUNTIME_ERROR' } : res)); }
      catch { resolve({ ok: false, code: 'RUNTIME_ERROR' }); }
    });
  }
  const koTranslator = betaApi.createTranslator({ request });
  const topTranslator = betaApi.createTranslator({ request });

  // ---- 영상 찾기 (열린 shadow DOM 안까지) ----
  function allVideos(rootNode, out = []) {
    for (const el of rootNode.querySelectorAll('*')) {
      if (el.tagName === 'VIDEO') out.push(el);
      if (el.shadowRoot) allVideos(el.shadowRoot, out);
    }
    return out;
  }
  function score(v) {
    const r = v.getBoundingClientRect();
    if (r.width < MIN_WIDTH || r.height < 150) return 0;
    if (!(v.duration >= MIN_DURATION)) return 0;
    return r.width * r.height * (v.paused ? 1 : 2);
  }
  function pickVideo() {
    let best = null, bestScore = 0;
    for (const v of allVideos(document)) { const s = score(v); if (s > bestScore) { best = v; bestScore = s; } }
    return best;
  }

  // ---- 자막 트랙 고르기 ----
  function textOf(cue) { return String(cue.text || '').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim(); }
  function pickTrack(v) {
    const list = [...v.textTracks].filter((t) => t.kind === 'subtitles' || t.kind === 'captions');
    if (!list.length) return null;
    const rank = (t) => (t.mode === 'showing' ? 0 : 2) + (/^en/i.test(t.language) || /english/i.test(t.label) ? 0 : 1);
    return list.sort((a, b) => rank(a) - rank(b))[0];
  }
  // ---- 텍스트 트랙이 없는 플레이어: 페이지가 받은 .vtt 파일 ----
  function baseName(url) { try { return decodeURIComponent(new URL(url, location.href).pathname.split('/').pop() || '').replace(/\.[^.]+$/, '').toLowerCase(); } catch { return ''; } }
  function vttCandidates() {
    let names = [];
    try { names = performance.getEntriesByType('resource').map((e) => e.name); } catch {}
    for (const t of document.querySelectorAll('track[src]')) names.push(t.src);
    return [...new Set(names.filter((n) => /\.vtt(\?|#|$)/i.test(n)))];
  }
  function pickVttUrl(v) {
    const list = vttCandidates();
    if (!list.length) return '';
    const vb = baseName(v.currentSrc || v.src || '');
    const same = vb && list.filter((u) => baseName(u) === vb);
    if (same && same.length) return same[same.length - 1];
    const loose = vb && list.filter((u) => { const b = baseName(u); return b && (b.startsWith(vb) || vb.startsWith(b)); });
    if (loose && loose.length) return loose[loose.length - 1];
    return list.length === 1 ? list[0] : '';
  }
  async function fetchText(url) {
    try { const r = await fetch(url, { credentials: 'include' }); if (r.ok) return await r.text(); } catch {}
    const res = await request({ type: 'GENERIC_FETCH_VTT', url });
    return res && res.ok ? res.text : '';
  }
  async function loadExternal(url) {
    if (extLoading === url) return;
    extLoading = url; extTried.add(url);
    const text = await fetchText(url);
    if (extLoading !== url) return;
    extLoading = '';
    const parsed = text && typeof parseVTT === 'function' ? parseVTT(text.replace(/\r\n?/g, '\n')) : [];
    if (!parsed.length) return;
    extUrl = url; cues = parsed; srcLang = ''; startedCount = 0; lastGrowth = Date.now();
  }
  // 플레이어가 직접 그리는 자막(Video.js 등)은 우리 자막과 겹치니 켜져 있는 동안 숨긴다.
  function setPlayerCaptionsHidden(hidden) {
    if (hidden) {
      if (!video) return;
      const box = video.closest('.video-js, .vjs-player, [class*="player" i]') || video.parentElement;
      const els = box ? [...box.querySelectorAll('.vjs-text-track-display')] : [];
      for (const el of els) if (!nativeDisplayHidden.includes(el)) { el.style.setProperty('visibility', 'hidden', 'important'); nativeDisplayHidden.push(el); }
    } else {
      for (const el of nativeDisplayHidden) el.style.removeProperty('visibility');
      nativeDisplayHidden = [];
    }
  }

  // ---- 타빙: 언어별 자막 파일 ----
  function tvLangOf(sub) {
    const h = (sub.hints || []).join(' ');
    if (!/lang_cd=|subtitle_type=|_CC\b/i.test(h)) return ''; // 썸네일용 vtt 등은 빼고
    const m = h.match(/lang_cd=([A-Za-z]{2})\b/) || h.match(/code=([A-Za-z]{2})_/);
    return m ? m[1].toLowerCase() : '';
  }
  function tvPick() {
    const by = {};
    for (const sub of tvSubs) {
      if (sub.at < tvNavAt - 8000) continue; // 다른 회차 것은 무시
      const l = tvLangOf(sub);
      if (l && (!by[l] || sub.at >= by[l].at)) by[l] = sub;
    }
    return by;
  }
  async function tvLoad(lang, url) {
    if (tvLoaded[lang] && tvLoaded[lang].url === url) return;
    tvLoaded[lang] = { url, cues: [] };
    const text = await fetchText(url);
    if (!tvLoaded[lang] || tvLoaded[lang].url !== url) return;
    const parsed = text && typeof parseVTT === 'function' ? parseVTT(text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')) : [];
    tvLoaded[lang].cues = parsed.map((c) => ({ startTime: c.startTime, endTime: c.endTime, text: textOf(c) })).filter((c) => c.text);
  }
  const normText = (t) => String(t || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
  // 플레이어 텍스트 트랙(보정된 시각)과 같은 언어 파일을 문장으로 맞춰 차이의 중앙값을 구한다.
  function tvMeasureOffset() {
    if (!video) return null;
    for (const t of video.textTracks) {
      const l = String(t.language || '').slice(0, 2).toLowerCase();
      const file = tvLoaded[l] && tvLoaded[l].cues;
      if (!file || !file.length || !t.cues || t.cues.length < 5) continue;
      const byText = new Map();
      for (const c of file) { const k = normText(c.text); if (k && !byText.has(k)) byText.set(k, c.startTime); }
      const diffs = [];
      for (const c of t.cues) { const k = normText(c.text); if (byText.has(k)) diffs.push(c.startTime - byText.get(k)); }
      if (diffs.length < 5) continue;
      diffs.sort((a, b) => a - b);
      return diffs[diffs.length >> 1];
    }
    return null;
  }
  const shift = (list, d) => (d ? list.map((c) => ({ startTime: c.startTime + d, endTime: c.endTime + d, text: c.text })) : list);
  function tvNative(hidden) {
    const els = isTving ? [document.getElementById('vtt-rendering-div')] : isWavve ? [...document.querySelectorAll('.subtitle-wrap')] : [];
    for (const el of els) {
      if (!el) continue;
      if (hidden) { if (el.style.visibility !== 'hidden') el.style.setProperty('visibility', 'hidden', 'important'); }
      else if (el.style.visibility) el.style.removeProperty('visibility');
    }
  }
  // ---- 웨이브 ----
  const squash = (t) => String(t || '').replace(/<[^>]+>/g, '').replace(/\s+/g, '');
  // 웨이브 화면 자막과 같은 문장의 파일 시각을 비교해, 보정값이 들어갈 수 있는 구간을 좁혀 간다.
  function wvMeasure(lists) {
    if (!video || video.paused) return;
    const box = document.querySelector('.subtitle-box');
    const txt = squash(box && box.textContent); // visibility:hidden이어도 textContent는 읽힌다
    if (!txt) return;
    const t = video.currentTime;
    for (const list of lists) {
      const hit = list.filter((c) => squash(c.text) === txt);
      if (hit.length !== 1) continue;
      const c = hit[0];
      const last = wvObs[wvObs.length - 1];
      if (last && last.k === txt) return;
      wvObs.push({ k: txt, lo: t - c.endTime - 0.25, hi: t - c.startTime + 0.25 });
      if (wvObs.length > 12) wvObs.shift();
      if (wvObs.length >= 3) {
        let L = -Infinity, H = Infinity;
        for (const o of wvObs) { L = Math.max(L, o.lo); H = Math.min(H, o.hi); }
        if (L > H) { wvObs.splice(0, wvObs.length - 1); return; } // 장면 이동 등으로 어긋나면 다시 모은다
        wvOffset = L <= 0 && H >= 0 ? 0 : Math.round(((L + H) / 2) * 1000) / 1000;
      }
      return;
    }
  }
  function wvScan() {
    const cid = new URLSearchParams(location.search).get('contentid') || location.pathname;
    if (cid !== wvCid) { wvNavAt = wvCid === null ? 0 : performance.now(); wvCid = cid; wvOffset = null; wvObs.length = 0; }
    try { for (const e of performance.getEntriesByType('resource')) wvNote(e.name, e.startTime); } catch {}
    const by = {};
    for (const f of wvFiles) { if (f.at < wvNavAt - 8000) continue; if (!by[f.lang] || f.at >= by[f.lang].at) by[f.lang] = f; }
    const want = settings.subLang === 'ja' ? 'ja' : 'en';
    const topLang = by[want] ? want : by.en ? 'en' : by.ja ? 'ja' : Object.keys(by).find((l) => l !== 'ko') || '';
    for (const l of [topLang, 'ko']) if (l && by[l]) tvLoad(l, by[l].url);
    const ready = (l) => (l && by[l] && tvLoaded[l] && tvLoaded[l].url === by[l].url ? tvLoaded[l].cues : []);
    const rawTop = ready(topLang), rawKo = ready('ko');
    if (!rawTop.length && !rawKo.length) return false;
    wvMeasure([rawKo, rawTop]);
    const off = wvOffset || 0;
    const topList = shift(rawTop, off), koList = shift(rawKo, off);
    const key = 'wv|' + (by[topLang] ? by[topLang].url : '') + '|' + (by.ko ? by.ko.url : '') + '|' + off;
    if (key !== tvKey) { tvKey = key; koTranslator.stop(); topTranslator.stop(); startedCount = 0; }
    if (track) { setNativeHidden(false); track = null; }
    if (topList.length) { cues = topList; srcLang = topLang; koReal = koList; }
    else { cues = koList; srcLang = 'ko'; koReal = []; }
    if (enabled && startedCount === 0) syncTranslators(true);
    return true;
  }
  // 타빙 자막을 쓸 수 있으면 true(이번 scan 처리 끝)
  function tvScan() {
    if (location.pathname !== tvPath) { tvPath = location.pathname; tvNavAt = Date.now(); }
    try { window.postMessage({ __ottds: 'tving-req' }, '*'); } catch {}
    const by = tvPick();
    const want = settings.subLang === 'ja' ? 'ja' : 'en';
    const topLang = by[want] ? want : by.en ? 'en' : by.ja ? 'ja' : Object.keys(by).find((l) => l !== 'ko') || '';
    for (const l of [topLang, 'ko']) if (l && by[l]) tvLoad(l, by[l].url);
    // 보정값을 재려면 플레이어가 지금 채운 언어의 파일도 필요하다.
    if (tvOffset === null && video) for (const t of video.textTracks) { const l = String(t.language || '').slice(0, 2).toLowerCase(); if (t.cues && t.cues.length && by[l]) tvLoad(l, by[l].url); }
    const ready = (l) => (l && by[l] && tvLoaded[l] && tvLoaded[l].url === by[l].url ? tvLoaded[l].cues : []);
    const rawTop = ready(topLang), rawKo = ready('ko');
    if (!rawTop.length && !rawKo.length) return false;
    // 보정값: 플레이어 트랙으로 잴 수 있으면 그 값, 아니면 이전 값. 회차가 바뀌면 다시 잰다.
    const offKey = (by[topLang] ? by[topLang].url : '') + '|' + (by.ko ? by.ko.url : '');
    if (offKey !== tvOffsetKey) { tvOffsetKey = offKey; tvOffset = null; }
    if (tvOffset === null) {
      const m = tvMeasureOffset();
      if (m !== null && Math.abs(m) < 120) {
        tvOffset = Math.round(m * 1000) / 1000;
        tvOffsetSaved = tvOffset;
        try { chrome.storage.local.set({ tvingOffset: tvOffset }); } catch {}
      }
    }
    const off = tvOffset !== null ? tvOffset : (tvOffsetSaved || 0);
    const topList = shift(rawTop, off), koList = shift(rawKo, off);
    const key = offKey + '|' + off;
    if (key !== tvKey) { tvKey = key; koTranslator.stop(); topTranslator.stop(); startedCount = 0; }
    if (track) { setNativeHidden(false); track = null; }
    if (topList.length) { cues = topList; srcLang = topLang; koReal = koList; }
    else { cues = koList; srcLang = 'ko'; koReal = []; }
    if (enabled && startedCount === 0) syncTranslators(true);
    return true;
  }

  function readCues() {
    if (!track || !track.cues) return [];
    return [...track.cues].map((c) => ({ startTime: c.startTime, endTime: c.endTime, text: textOf(c) })).filter((c) => c.text);
  }
  function findActive(list, t) {
    let lo = 0, hi = list.length - 1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; const c = list[mid]; if (t < c.startTime) hi = mid - 1; else if (t >= c.endTime) lo = mid + 1; else return mid; }
    return -1;
  }

  // ---- 화면 ----
  function hostFor() {
    const fs = document.fullscreenElement;
    if (!fs) return document.body;
    return fs.shadowRoot || fs;
  }
  function ensureOverlay() {
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'ott-dual-subs-generic';
      overlay.style.cssText = 'position:fixed;z-index:2147483646;pointer-events:none;display:flex;flex-direction:column;align-items:center;justify-content:flex-end;gap:4px;text-align:center;font-family:-apple-system,BlinkMacSystemFont,"Apple SD Gothic Neo","Hiragino Sans","Noto Sans KR",sans-serif;';
      topEl = document.createElement('div'); bottomEl = document.createElement('div'); badgeEl = document.createElement('div');
      for (const el of [topEl, bottomEl]) el.style.cssText = 'white-space:pre-line;font-weight:700;line-height:1.35;padding:0 8px;text-shadow:0 0 4px #000,0 0 8px #000,0 2px 2px #000;max-width:90%';
      badgeEl.style.cssText = 'font-size:12px;color:#dce1ec;background:#11151cd9;border:1px solid #62667199;border-radius:12px;padding:3px 9px;margin-bottom:4px;display:none';
      overlay.append(badgeEl, topEl, bottomEl);
    }
    const host = hostFor();
    if (overlay.parentNode !== host) host.appendChild(overlay);
  }
  function removeOverlay() { overlay?.remove(); }
  function setNativeHidden(hidden) {
    if (!track) return;
    if (hidden) { if (track.mode === 'showing') { trackOrigMode = 'showing'; track.mode = 'hidden'; } }
    else if (trackOrigMode === 'showing') { track.mode = 'showing'; trackOrigMode = ''; }
  }

  // ---- 번역 계획 ----
  function plan() {
    // 원문이 한국어뿐이면 위 줄은 AI 번역(위 줄 설정: 영어 또는 일본어), 아래 줄은 한국어 원문.
    if (srcLang === 'ko') return { top: 'ai-top', topLang: settings.subLang === 'ja' ? 'ja' : 'en', bottom: 'real' };
    const ja = settings.subLang === 'ja' && srcLang === 'en';
    return { top: ja ? 'ai-top' : 'real', topLang: ja ? 'ja' : '', bottom: koReal.length ? 'real-ko' : 'ai-ko' };
  }
  function syncTranslators(force) {
    const p = plan();
    const now = cues.length;
    if (!force && now === startedCount) return;
    startedCount = now;
    const getTime = () => (video ? video.currentTime : 0);
    if (p.bottom === 'ai-ko' && betaApi.isPair(srcLang, 'ko')) koTranslator.start(cues, 'ko', getTime, srcLang); else koTranslator.stop();
    if (p.top === 'ai-top' && betaApi.isPair(srcLang, p.topLang)) topTranslator.start(cues, p.topLang, getTime, srcLang); else topTranslator.stop();
  }

  function badgeText() {
    const st = koTranslator.status();
    if (st.state === 'limit') return '오늘 AI 자막 한도에 도달했어요';
    if (st.lang && st.done < st.total) return `한국어 자막 만드는 중 ${st.done}/${st.total}`;
    return '';
  }

  function render() {
    raf = requestAnimationFrame(render);
    if (!enabled || !video || !video.isConnected || !cues.length) { if (overlay) overlay.style.display = 'none'; if (isTving || isWavve) tvNative(false); return; }
    if (isTving || isWavve) tvNative(true);
    ensureOverlay();
    const r = video.getBoundingClientRect();
    if (r.width < 50) { overlay.style.display = 'none'; return; }
    overlay.style.display = 'flex';
    overlay.style.left = r.left + 'px'; overlay.style.top = r.top + 'px';
    overlay.style.width = r.width + 'px'; overlay.style.height = (r.height * 0.9) + 'px';
    const scale = Math.max(0.6, Math.min(1.6, r.width / 1280));
    topEl.style.fontSize = Math.round(settings.enFontSize * scale) + 'px';
    topEl.style.color = settings.enColor;
    bottomEl.style.fontSize = Math.round(settings.koFontSize * scale) + 'px';
    bottomEl.style.color = '#fff';
    const i = findActive(cues, video.currentTime);
    const p = plan();
    let top = '', bottom = '';
    if (i >= 0) {
      const src = cues[i].text;
      if (p.top === 'real') top = src;
      else if (p.top === 'ai-top') top = topTranslator.textAt(i) || (srcLang === 'ko' ? '' : src);
      if (p.bottom === 'real') bottom = src;
      else if (p.bottom === 'ai-ko') bottom = koTranslator.textAt(i) || '';
    }
    if (p.bottom === 'real-ko') { const j = findActive(koReal, video.currentTime); bottom = j >= 0 ? koReal[j].text : ''; }
    if (topEl.textContent !== top) { topEl.textContent = top; topEl.lang = p.top === 'ai-top' ? p.topLang : srcLang; }
    if (bottomEl.textContent !== bottom) { bottomEl.textContent = bottom; bottomEl.lang = 'ko'; }
    let b = !bottom && top ? badgeText() : '';
    if (!b && srcLang === 'ko' && bottom && !top) {
      const st = topTranslator.status();
      if (st.state === 'limit') b = '오늘 AI 자막 한도에 도달했어요';
      else if (st.lang && st.done < st.total) b = `${st.lang === 'ja' ? '일본어' : '영어'} 자막 만드는 중 ${st.done}/${st.total}`;
    }
    badgeEl.textContent = b; badgeEl.style.display = b ? 'block' : 'none';
  }

  // ---- 주기적으로 영상·자막 상태 확인 ----
  function scan() {
    const v = pickVideo();
    if (v !== video) {
      if (video) { setNativeHidden(false); setPlayerCaptionsHidden(false); }
      video = v; track = null; cues = []; srcLang = ''; startedCount = 0; extUrl = ''; extLoading = ''; koReal = []; tvKey = '';
      koTranslator.stop(); topTranslator.stop();
    }
    if (!video) return;
    if (isTving && tvScan()) return;
    if (isWavve && wvScan()) return;
    const t = pickTrack(video);
    if (!t) {
      // 텍스트 트랙이 없는 플레이어: 페이지가 받은 .vtt를 직접 읽는다.
      const u = pickVttUrl(video);
      if (u && u !== extUrl && !extTried.has(u)) loadExternal(u);
      if (!extUrl || !cues.length) return;
      if (!srcLang && cues.length >= 5) srcLang = betaApi.detectLang(cues) || 'en';
      if (!srcLang || !enabled) return;
      setPlayerCaptionsHidden(true);
      if (startedCount === 0) syncTranslators(true);
      return;
    }
    if (extUrl) { extUrl = ''; cues = []; srcLang = ''; startedCount = 0; setPlayerCaptionsHidden(false); }
    if (t !== track) {
      if (track) setNativeHidden(false);
      track = t; cues = []; srcLang = ''; startedCount = 0;
      if (track && track.mode === 'disabled') track.mode = 'hidden'; // 자막 문장을 읽으려면 켜 둬야 한다
    }
    if (!track) return;
    const fresh = readCues();
    if (fresh.length !== cues.length) { cues = fresh; lastGrowth = Date.now(); }
    if (!srcLang && cues.length >= 5) srcLang = betaApi.detectLang(cues) || 'en';
    if (!srcLang || !enabled) return;
    setNativeHidden(true);
    // 자막이 재생 위치보다 앞서 조금씩 들어오는 플레이어(HLS)가 많다. 40줄 이상 늘었거나 10초 동안 그대로면 번역을 다시 맞춘다.
    if (cues.length - startedCount >= 40 || (cues.length !== startedCount && Date.now() - lastGrowth > 10000) || startedCount === 0) syncTranslators(true);
  }

  try {
    chrome.storage.local.get(['dualSettings'], (r) => { if (r?.dualSettings) settings = { ...settings, ...r.dualSettings }; });
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes.dualSettings) { settings = { ...settings, ...changes.dualSettings.newValue }; syncTranslators(true); }
    });
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
      if (message?.type === 'GET_DUAL_SUB_STATUS') {
        sendResponse({ ok: true, generic: true, enabled, hasSubtitles: cues.length > 0, subtitleCount: track ? 1 : (koReal.length ? 2 : cues.length ? 1 : 0), tving: isTving, site: isTving ? 'tving' : isWavve ? 'wavve' : '', tvOffset: isWavve ? wvOffset : tvOffset, srcLang, cues: cues.length, found: Boolean(video), track: track ? (track.label || track.language || '') : '' });
        return false;
      }
      if (message?.type === 'TOGGLE_DUAL_SUBS') {
        enabled = Boolean(message.enabled);
        if (!enabled) { setNativeHidden(false); setPlayerCaptionsHidden(false); if (isTving || isWavve) tvNative(false); if (overlay) overlay.style.display = 'none'; }
        sendResponse({ ok: true });
        return false;
      }
      if (message?.type === 'UPDATE_SETTINGS') { settings = { ...settings, ...message.settings }; syncTranslators(true); sendResponse({ ok: true }); return false; }
      return false;
    });
  } catch {}

  // 영상 위 플로팅 조작 바: 큰 영상이면 자막을 아직 못 찾았어도 띄운다(배지에 '자막 없음' 표시).
  if (globalThis.OTTDualSubsFloat) {
    globalThis.OTTDualSubsFloat.createFloatUI({
      getVideo: () => video,
      getState: () => ({ enabled, noSubs: !cues.length, subLang: settings.subLang, enFontSize: settings.enFontSize, koFontSize: settings.koFontSize, canDub: false, canNotes: false, canVocab: false, canTop: srcLang === 'en' || srcLang === 'ko' }),
      onAction: (type, value) => {
        if (type === 'toggle') {
          enabled = Boolean(value);
          if (!enabled) { setNativeHidden(false); setPlayerCaptionsHidden(false); if (isTving || isWavve) tvNative(false); if (overlay) overlay.style.display = 'none'; }
          return;
        }
        settings = { ...settings, ...value };
        syncTranslators(true);
        try { chrome.storage.local.get(['dualSettings'], (r) => chrome.storage.local.set({ dualSettings: { ...(r?.dualSettings || {}), ...value } })); } catch {}
      },
    });
  }

  scan();
  setInterval(scan, 2000);
  document.addEventListener('fullscreenchange', () => { if (overlay) ensureOverlay(); });
  raf = requestAnimationFrame(render);
})();
