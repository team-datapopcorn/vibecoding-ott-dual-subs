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
  const STOP_CODES = new Set(['USER_LIMIT', 'DAILY_LIMIT', 'FORBIDDEN_ORIGIN', 'UNSUPPORTED_LANG']);

  function cleanText(text) {
    return String(text || '')
      .replace(/\[[^\]]*\]|\([^)]*\)|（[^）]*）|♪/g, ' ')
      .replace(/^-\s*/gm, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 300);
  }

  function playbackRate(duration, start, end) {
    if (!duration) return 1;
    const room = Math.max(0.6, end - start + 0.4);
    return Math.min(MAX_RATE, Math.max(1, duration / room));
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
        const clip = { state: 'ready', url, audio, duration: 0 };
        audio.addEventListener('loadedmetadata', () => { clip.duration = audio.duration || 0; }, { once: true });
        audio.preload = 'auto';
        clips.set(item.key, clip);
        if (state !== 'limit') setState('ready');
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
      prefetch(time);
      const now = getItems(time, time + 0.01).find((item) => time >= item.start && time < item.end);
      if (!now || now.key === lastKey || time - now.start > 1.0) return;
      const clip = clips.get(now.key);
      if (!clip || clip.state !== 'ready') return;
      lastKey = now.key;
      stopCurrent();
      clip.audio.currentTime = 0;
      clip.audio.playbackRate = playbackRate(clip.duration || clip.audio.duration, now.start, now.end);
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
