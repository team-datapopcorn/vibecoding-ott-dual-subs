/**
 * AI 더빙 (실험)
 *
 * - 자막 줄마다 서버(ott-api.datapopcorn.ai/v1/dub)에서 음성(mp3)을 받아, 영상 재생 시간에 맞춰 튼다.
 * - DRM 때문에 원래 음성은 지울 수 없어서, 더빙이 나오는 동안만 영상 볼륨을 낮춘다.
 * - 콘텐츠 스크립트는 DUB_LINE 메시지만 보내고, 서버 호출·메모리 캐시는 서비스 워커가 맡는다.
 */
(function (root) {
  'use strict';

  const API_URL = 'https://ott-api.datapopcorn.ai/v1/dub';
  const PREFETCH_SECONDS = 25;
  const CONCURRENCY = 2;
  const DUCK_VOLUME = 0.25;
  const MAX_RATE = 1.35;
  const MAX_SPEECH_RATE = 2.5;
  const LEAD_SKIP = 0.06;
  const STOP_CODES = new Set(['USER_LIMIT', 'DAILY_LIMIT', 'FORBIDDEN_ORIGIN', 'UNSUPPORTED_LANG']);

  function cleanText(text) {
    return String(text || '')
      .replace(/\[[^\]]*\]|\([^)]*\)|（[^）]*）|［[^］]*］|〔[^〕]*〕|♪|～/g, ' ')
      .replace(/^-\s*/gm, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 300);
  }

  // 영상 배속(예: 1.5배)을 반영한다. 자막 시간은 영상 시간 기준이라, 실제로 남은 시간은 배속만큼 짧아진다(2026-12-06).
  function playbackRate(duration, start, end, videoRate = 1) {
    const speed = Number.isFinite(videoRate) && videoRate > 0 ? videoRate : 1;
    const floor = Math.max(1, speed);
    const ceil = Math.min(MAX_SPEECH_RATE, Math.max(MAX_RATE, speed * MAX_RATE));
    if (!duration || !Number.isFinite(duration)) return Math.min(ceil, floor);
    const room = Math.max(0.6, end - start + 0.4) / speed;
    return Math.min(ceil, Math.max(floor, duration / room));
  }

  /**
   * getItems(fromTime, toTime) → [{ key, text, start, end }] 지금부터 앞으로 나올 더빙 대상 줄
   */
  function createDubber({ request, getVideo, getItems, onChange = () => {} }) {
    const clips = new Map(); // key → { state: 'pending'|'ready'|'error', url, duration }
    let lang = '';
    let provider = 'fish';
    let active = false;
    let state = 'idle';
    let code = '';
    let current = null;
    let currentSpeed = 0;
    let lastKey = '';
    let ducked = false;
    let baseVolume = 1;
    let inflight = 0;
    let token = 0;

    function setState(next, nextCode = '') {
      if (state === next && code === nextCode) return;
      state = next;
      code = nextCode;
      onChange({ state, code, lang });
    }

    function duck(on) {
      const video = getVideo();
      if (!video) return;
      if (on && !ducked) { baseVolume = video.volume; video.volume = Math.min(baseVolume, DUCK_VOLUME); ducked = true; }
      else if (!on && ducked) { video.volume = baseVolume; ducked = false; }
    }

    function stopCurrent() {
      if (current) { try { current.pause(); } catch {} current = null; }
      duck(false);
    }

    function reset() {
      token += 1;
      stopCurrent();
      for (const clip of clips.values()) if (clip.url) URL.revokeObjectURL(clip.url);
      clips.clear();
      lastKey = '';
      inflight = 0;
      setState('idle');
    }

    function setLang(next, nextProvider = 'fish') {
      const value = next === 'ko' || next === 'ja' ? next : '';
      const voice = nextProvider === 'typecast' ? 'typecast' : 'fish';
      if (value === lang && voice === provider && active === Boolean(value)) return;
      reset();
      lang = value;
      provider = voice;
      active = Boolean(value);
    }

    async function fetchClip(item, myToken) {
      clips.set(item.key, { state: 'pending' });
      inflight += 1;
      let res;
      try { res = await request({ type: 'DUB_LINE', lang, provider, text: item.text, prev: item.prev || '', next: item.next || '' }); } catch { res = { ok: false, code: 'RUNTIME_ERROR' }; }
      inflight -= 1;
      if (myToken !== token) return;
      if (res?.ok && res.audio) {
        const bytes = Uint8Array.from(atob(res.audio), (c) => c.charCodeAt(0));
        const url = URL.createObjectURL(new Blob([bytes], { type: 'audio/mpeg' }));
        const audio = new Audio(url);
        // 길이를 알아야 배속을 맞출 수 있어서, 메타데이터를 읽은 뒤에 준비 완료로 본다.
        const clip = { state: 'loading', url, audio, duration: 0 };
        const markReady = () => {
          if (clip.state !== 'loading') return;
          clip.duration = Number.isFinite(audio.duration) ? audio.duration : 0;
          clip.state = 'ready';
          if (state !== 'limit') setState('ready');
        };
        audio.addEventListener('loadedmetadata', markReady, { once: true });
        audio.addEventListener('error', markReady, { once: true });
        audio.preservesPitch = true;
        audio.preload = 'auto';
        clips.set(item.key, clip);
        setTimeout(markReady, 1500);
      } else {
        clips.set(item.key, { state: 'error' });
        if (STOP_CODES.has(res?.code)) setState('limit', res.code);
        else setState('error', res?.code || 'ERROR');
      }
    }

    function prefetch(time) {
      if (!active || state === 'limit') return;
      const items = getItems(time - 0.5, time + PREFETCH_SECONDS);
      if (!items.length) return;
      if (state === 'idle') setState('loading');
      const myToken = token;
      for (const item of items) {
        if (inflight >= CONCURRENCY) break;
        if (!item.text || clips.has(item.key)) continue;
        fetchClip(item, myToken);
      }
    }

    // 렌더 루프에서 매 프레임 호출
    function tick() {
      if (!active) return;
      const video = getVideo();
      if (!video) return;
      const time = video.currentTime;
      if (video.paused) { if (current) stopCurrent(); return; }
      // 재생 중에 배속을 바꾸면 지금 나오는 더빙도 같은 비율로 바꾼다.
      const speed = video.playbackRate || 1;
      if (current && currentSpeed && speed !== currentSpeed) {
        current.playbackRate = Math.min(MAX_SPEECH_RATE, Math.max(0.5, current.playbackRate * (speed / currentSpeed)));
        currentSpeed = speed;
      }
      prefetch(time);
      const now = getItems(time, time + 0.01).find((item) => time >= item.start && time < item.end);
      if (!now || now.key === lastKey || time - now.start > 1.0) return;
      const clip = clips.get(now.key);
      if (!clip || clip.state !== 'ready') return;
      lastKey = now.key;
      stopCurrent();
      clip.audio.currentTime = LEAD_SKIP; // 음성 파일 앞의 짧은 무음(약 0.1초)을 건너뛴다
      clip.audio.playbackRate = playbackRate(Math.max(0, (clip.duration || clip.audio.duration) - LEAD_SKIP), now.start, now.end, speed);
      currentSpeed = speed;
      clip.audio.onended = () => { if (current === clip.audio) { current = null; duck(false); } };
      duck(true);
      current = clip.audio;
      clip.audio.play().catch(() => { current = null; duck(false); });
    }

    function onSeek() {
      stopCurrent();
      lastKey = '';
    }

    return { setLang, tick, onSeek, stop: stopCurrent, reset, status: () => ({ state, code, lang, provider, cached: clips.size }) };
  }

  // ---- 서비스 워커 쪽 ----
  const memory = new Map();
  const MEMORY_LIMIT = 400;

  function toBase64(buffer) {
    let s = '';
    const u = new Uint8Array(buffer);
    for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
    return btoa(s);
  }

  async function handleDub(message, { fetchImpl, getInstallId, version }) {
    const lang = message?.lang;
    const text = cleanText(message?.text);
    if (lang !== 'ko' && lang !== 'ja') return { ok: false, code: 'UNSUPPORTED_LANG' };
    if (!text) return { ok: false, code: 'BAD_TEXT' };
    const provider = message?.provider === 'typecast' ? 'typecast' : 'fish';
    const prev = cleanText(message?.prev);
    const next = cleanText(message?.next);
    const key = provider + '|' + lang + '|' + prev + '|' + text + '|' + next;
    if (memory.has(key)) return { ok: true, audio: memory.get(key), cached: true };
    const iid = await getInstallId();
    try {
      const response = await fetchImpl(API_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ v: version, iid, lang, text, provider, prev, next }),
      });
      if (!response.ok) {
        let data = null;
        try { data = await response.json(); } catch {}
        return { ok: false, code: data?.code || 'HTTP_' + response.status };
      }
      const audio = toBase64(await response.arrayBuffer());
      memory.set(key, audio);
      if (memory.size > MEMORY_LIMIT) memory.delete(memory.keys().next().value);
      return { ok: true, audio, model: response.headers.get('X-Dub-Model') || '' };
    } catch {
      return { ok: false, code: 'NETWORK' };
    }
  }

  const api = { API_URL, cleanText, playbackRate, createDubber, handleDub };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.OTTDualSubsDubBeta = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
