/**
 * 넷플릭스 플레이어 다리 (페이지 쪽, world: MAIN, document_start)
 *
 * 넷플릭스는 작품마다 자막·더빙 음성을 여러 언어로 준다. AI로 만들기 전에
 * 넷플릭스가 이미 가진 트랙이 있는지 확인하고, 있으면 그 트랙을 쓰게 하려고
 * 콘텐츠 스크립트가 window.postMessage로 다음 요청을 보낸다.
 *   tracks   : 자막·음성 트랙 목록과 현재 트랙
 *   textUrl  : 재생 시작 때 넷플릭스가 받은 목록(manifest)에 적힌 자막 파일 주소 { lang, movieId }
 *   setText  : 자막 트랙 바꾸기 { id } 또는 { lang }
 *   setAudio : 음성 트랙 바꾸기 { id } 또는 { lang }
 * 넷플릭스 계정 정보나 시청 기록은 읽지 않는다.
 *
 * 2026-12-07: 트랙을 바꿔도 넷플릭스가 이미 받은 자막은 다시 내려받지 않아서,
 * 트랙 전환만으로는 일본어 자막 파일을 얻지 못했다. 그래서 재생 시작 때 넷플릭스가
 * 받는 목록에서 언어별 자막 파일 주소를 기억해 둔다(목록 내용은 바꾸지 않는다).
 */
(function () {
  'use strict';
  if (window.__ottDualSubsBridge) return;
  window.__ottDualSubsBridge = true;

  const baseLang = (code) => String(code || '').toLowerCase().split('-')[0];
  // 우리 파서가 읽는 형식만, 다루기 쉬운 순서로
  const FORMATS = [
    ['webvtt-lssdh-ios8', 'vtt'],
    ['dfxp-ls-sdh', 'ttml'],
    ['simplesdh', 'ttml'],
    ['imsc1.1', 'ttml'],
  ];
  const manifests = new Map(); // movieId → [{ lang, type, forced, image, urls: { format: url } }]
  let lastMovieId = '';

  function pickUrl(downloadable) {
    if (!downloadable) return '';
    if (downloadable.downloadUrls && typeof downloadable.downloadUrls === 'object') {
      const first = Object.values(downloadable.downloadUrls).find((u) => typeof u === 'string');
      if (first) return first;
    }
    if (Array.isArray(downloadable.urls)) {
      const first = downloadable.urls.find((u) => u && typeof u.url === 'string');
      if (first) return first.url;
    }
    return '';
  }

  function remember(data) {
    const result = data && (data.result || data);
    const tracks = result && result.timedtexttracks;
    if (!Array.isArray(tracks) || !tracks.length) return;
    const movieId = String(result.movieId || result.videoId || '');
    const list = [];
    for (const t of tracks) {
      if (!t || t.isNoneTrack) continue;
      const urls = {};
      for (const [format] of FORMATS) {
        const url = pickUrl(t.ttDownloadables && t.ttDownloadables[format]);
        if (url) urls[format] = url;
      }
      if (!Object.keys(urls).length) continue;
      list.push({ lang: t.language || t.bcp47 || '', type: t.rawTrackType || t.trackType || '', forced: Boolean(t.isForcedNarrative), image: Boolean(t.isImageBased), urls });
    }
    if (!list.length) return;
    manifests.set(movieId, list);
    lastMovieId = movieId;
  }

  // 넷플릭스가 목록을 읽을 때 결과를 살펴보기만 한다. 반환값은 그대로 돌려준다.
  const originalParse = JSON.parse;
  JSON.parse = function (text, reviver) {
    const value = originalParse.call(this, text, reviver);
    try {
      if (typeof text === 'string' && text.length > 200 && text.indexOf('timedtexttracks') !== -1) remember(value);
    } catch {}
    return value;
  };

  function player() {
    const vp = window.netflix?.appContext?.state?.playerApp?.getAPI?.()?.videoPlayer;
    if (!vp) return null;
    const ids = vp.getAllPlayerSessionIds?.() || [];
    const id = ids.filter((x) => /^watch/.test(x)).pop() || ids[ids.length - 1];
    return id ? vp.getVideoPlayerBySessionId(id) : null;
  }

  const isDescription = (t) => /description|화면 해설|audio description|音声ガイド/i.test(String(t.displayName || '') + ' ' + String(t.rawTrackType || '') + ' ' + String(t.subType || ''));
  function textInfo(t) {
    return { id: t.trackId, lang: t.bcp47 || '', name: t.displayName || '', none: Boolean(t.isNoneTrack), forced: Boolean(t.isForcedNarrative), image: Boolean(t.isImageBased), type: t.rawTrackType || '' };
  }
  function audioInfo(t) {
    return { id: t.trackId, lang: t.bcp47 || '', name: t.displayName || '', native: Boolean(t.isNative), description: isDescription(t) };
  }
  function findText(p, args) {
    const list = p.getTimedTextTrackList() || [];
    if (args.id) return list.find((t) => t.trackId === args.id) || null;
    return list.find((t) => !t.isNoneTrack && !t.isForcedNarrative && !t.isImageBased && baseLang(t.bcp47) === baseLang(args.lang)) || null;
  }
  function findAudio(p, args) {
    const list = p.getAudioTrackList() || [];
    if (args.id) return list.find((t) => t.trackId === args.id) || null;
    const same = list.filter((t) => baseLang(t.bcp47) === baseLang(args.lang));
    return same.find((t) => !isDescription(t)) || null;
  }

  function textUrl(args) {
    const wanted = baseLang(args.lang);
    const movieId = String(args.movieId || '');
    const list = (movieId && manifests.get(movieId)) || (!movieId ? manifests.get(lastMovieId) : null);
    if (!list) return { ok: false, code: 'NO_MANIFEST', movieIds: [...manifests.keys()] };
    // 일반 자막을 먼저, 없으면 청각장애인용(CC) 자막. 강제 자막·이미지 자막은 쓰지 않는다.
    const candidates = list.filter((t) => baseLang(t.lang) === wanted && !t.forced && !t.image)
      .sort((a, b) => (a.type === 'SUBTITLES' ? 0 : 1) - (b.type === 'SUBTITLES' ? 0 : 1));
    for (const t of candidates) {
      for (const [format, kind] of FORMATS) {
        if (t.urls[format]) return { ok: true, url: t.urls[format], format: kind, type: t.type };
      }
    }
    return { ok: false, code: 'NO_TRACK' };
  }

  function handle(op, args) {
    if (op === 'textUrl') return textUrl(args || {});
    const p = player();
    if (!p) return { ok: false, code: 'NO_PLAYER' };
    if (op === 'tracks') {
      const text = (p.getTimedTextTrackList() || []).map(textInfo);
      const audio = (p.getAudioTrackList() || []).map(audioInfo);
      const curText = p.getTimedTextTrack();
      const curAudio = p.getAudioTrack();
      return { ok: true, text, audio, currentText: curText ? textInfo(curText) : null, currentAudio: curAudio ? audioInfo(curAudio) : null };
    }
    if (op === 'setText') {
      const track = findText(p, args || {});
      if (!track) return { ok: false, code: 'NO_TRACK' };
      p.setTimedTextTrack(track);
      return { ok: true, track: textInfo(track) };
    }
    if (op === 'setAudio') {
      const track = findAudio(p, args || {});
      if (!track) return { ok: false, code: 'NO_TRACK' };
      p.setAudioTrack(track);
      return { ok: true, track: audioInfo(track) };
    }
    return { ok: false, code: 'UNKNOWN_OP' };
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data || event.data.__ottDualSubs !== 'req') return;
    const { id, op, args } = event.data;
    let result;
    try { result = handle(op, args); } catch (error) { result = { ok: false, code: 'ERROR' }; }
    window.postMessage({ __ottDualSubs: 'res', id, result }, location.origin);
  });
})();
