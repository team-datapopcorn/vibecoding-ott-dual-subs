/**
 * 넷플릭스 플레이어 다리 (페이지 쪽, world: MAIN)
 *
 * 넷플릭스는 작품마다 자막·더빙 음성을 여러 언어로 준다. AI로 만들기 전에
 * 넷플릭스가 이미 가진 트랙이 있는지 확인하고, 있으면 그 트랙을 쓰게 하려고
 * 콘텐츠 스크립트가 window.postMessage로 다음 요청을 보낸다.
 *   tracks   : 자막·음성 트랙 목록과 현재 트랙
 *   setText  : 자막 트랙 바꾸기 { id } 또는 { lang }
 *   setAudio : 음성 트랙 바꾸기 { id } 또는 { lang }
 * 넷플릭스 계정 정보나 시청 기록은 읽지 않는다.
 */
(function () {
  'use strict';
  if (window.__ottDualSubsBridge) return;
  window.__ottDualSubsBridge = true;

  function player() {
    const vp = window.netflix?.appContext?.state?.playerApp?.getAPI?.()?.videoPlayer;
    if (!vp) return null;
    const ids = vp.getAllPlayerSessionIds?.() || [];
    const id = ids.filter((x) => /^watch/.test(x)).pop() || ids[ids.length - 1];
    return id ? vp.getVideoPlayerBySessionId(id) : null;
  }

  const baseLang = (code) => String(code || '').toLowerCase().split('-')[0];
  const isDescription = (t) => /description|화면 해설|audio description|音声ガイド/i.test(`${t.displayName || ''} ${t.rawTrackType || ''} ${t.subType || ''}`);

  function textInfo(t) {
    return { id: t.trackId, lang: t.bcp47 || '', name: t.displayName || '', none: Boolean(t.isNoneTrack), forced: Boolean(t.isForcedNarrative), image: Boolean(t.isImageBased) };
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

  function handle(op, args) {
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
