/**
 * 타빙 자막 주소 잡기 (페이지 MAIN world, document_start, 2026-12-13)
 *
 * 타빙 플레이어는 <track src="data:,WEBVTT"> 빈 자리만 두고, 고른 언어 한 개의 문장만 채운다.
 * 그래서 한국어·영어를 같이 보려면 플레이어가 받은 재생 정보(JSON)에서 언어별 자막 파일 주소를 찾아야 한다.
 * - JSON.parse, Response.json, XHR(json) 결과에서 .vtt/.srt/.smi 주소와 그 옆의 언어 표시를 모은다.
 * - 확장(content script)이 window.postMessage({ __ottds: 'tving-req' })로 물으면 목록을 돌려준다.
 * 자막 주소만 기록하고 다른 응답 내용은 저장하지 않는다.
 */
(function () {
  'use strict';
  if (window.__ottdsTvingBridge) return;
  window.__ottdsTvingBridge = true;
  const subs = [];
  const seen = new Set();
  const SUB_URL = /^https?:\/\/[^\s"']+\.(vtt|srt|smi|ttml|xml)(\?[^\s"']*)?$/i;
  const LANG_KEY = /lang|language|locale|code|name|label|title/i;

  function hintsOf(obj) {
    const out = [];
    for (const [k, v] of Object.entries(obj)) if (typeof v === 'string' && v.length < 40 && LANG_KEY.test(k)) out.push(k + '=' + v);
    return out;
  }
  function walk(node, parentHints, depth) {
    if (!node || typeof node !== 'object' || depth > 12) return;
    if (Array.isArray(node)) { for (const x of node) walk(x, parentHints, depth + 1); return; }
    const hints = hintsOf(node);
    for (const [k, v] of Object.entries(node)) {
      if (typeof v === 'string' && SUB_URL.test(v) && !/\.(mp4|m4s|ts)(\?|$)/i.test(v)) {
        if (!/sub|capt|vtt|smi|srt/i.test(k + v)) continue;
        if (seen.has(v)) continue;
        seen.add(v);
        subs.push({ url: v, key: k, hints: hints.concat(parentHints).slice(0, 8), at: Date.now() });
        if (subs.length > 40) subs.shift();
      } else if (v && typeof v === 'object') walk(v, hints.length ? hints : parentHints, depth + 1);
    }
  }
  function scan(o) { try { if (o && typeof o === 'object') walk(o, [], 0); } catch {} }

  const P = JSON.parse;
  JSON.parse = function (text, reviver) {
    const o = P.call(this, text, reviver);
    if (typeof text === 'string' && text.length > 80 && /\.(vtt|srt|smi)/i.test(text)) scan(o);
    return o;
  };
  const J = Response.prototype.json;
  Response.prototype.json = function () { return J.call(this).then((o) => { scan(o); return o; }); };
  const XS = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (...args) {
    this.addEventListener('load', () => { try { if (this.responseType === 'json') scan(this.response); } catch {} });
    return XS.apply(this, args);
  };

  window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data || event.data.__ottds !== 'tving-req') return;
    window.postMessage({ __ottds: 'tving-subs', subs: subs.slice() }, '*');
  });
})();
