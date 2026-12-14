/**
 * Subtora 영상 위 플로팅 조작 바 (2026-12-07)
 *
 * videospeed처럼 영상 왼쪽 위에 작은 배지를 띄우고, 마우스를 올리면 버튼이 펼쳐진다.
 * - 평소: 작은 배지만, 흐리게. 영상 위에서 마우스를 움직이면 잠깐 또렷해진다.
 * - 펼침: 자막 켜기/끄기, 위 줄 언어(EN/日本語), 더빙(끔/한국어/日本語), 단어·주석, 글자 크기
 * - 배지를 끌어 위치를 옮길 수 있고, 위치는 기억한다(영상 왼쪽 위 기준 거리).
 * - 전체 화면에서도 보이도록 전체 화면 요소 안으로 옮겨 붙는다.
 * 쿠팡·넷플릭스(content.js)와 모든 사이트 모드(generic-video.js)가 함께 쓴다.
 */
(function (root) {
  'use strict';

  const L = {
    ko: { on: '자막 켬', off: '자막 꺼짐', top: '위 줄', dub: '더빙', dubOff: '끔', words: '단어', notes: '주석', smaller: '글자 작게', bigger: '글자 크게', hide: '이 영상에서 숨기기', drag: '끌어서 옮기기 · 더블클릭하면 원래 자리', noSubs: '자막 없음' },
    ja: { on: '字幕オン', off: '字幕オフ', top: '上段', dub: '吹替', dubOff: 'オフ', words: '単語', notes: '注釈', smaller: '文字を小さく', bigger: '文字を大きく', hide: 'この動画で隠す', drag: 'ドラッグで移動・ダブルクリックで元の位置', noSubs: '字幕なし' },
    en: { on: 'Subs on', off: 'Subs off', top: 'Top', dub: 'Dub', dubOff: 'Off', words: 'Words', notes: 'Notes', smaller: 'Smaller text', bigger: 'Bigger text', hide: 'Hide on this video', drag: 'Drag to move · double-click to reset', noSubs: 'No subtitles' },
  };
  const lang = /^ko/i.test(navigator.language) ? 'ko' : /^ja/i.test(navigator.language) ? 'ja' : 'en';
  const T = L[lang];
  const VOCAB_CYCLE = ['n4', 'n3', 'n2', 'n1', 'off'];
  const VOCAB_LABEL = { n4: 'N4+', n3: 'N3+', n2: 'N2+', n1: 'N1', all: 'All', off: '–' };
  const DUB_CYCLE = ['off', 'ko', 'ja'];
  const DUB_LABEL = { off: null, ko: '한', ja: '日' };

  function createFloatUI({ getVideo, getState, onAction }) {
    const host = document.createElement('div');
    host.id = 'dual-subs-float';
    host.style.cssText = 'position:fixed;z-index:2147483647;left:0;top:0;pointer-events:none;display:none';
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>
        :host{all:initial}
        .bar{pointer-events:auto;display:flex;align-items:center;gap:4px;padding:3px;border-radius:16px;background:#11151ccc;border:1px solid #ffffff22;color:#e8ecf3;font:600 12px/1 -apple-system,BlinkMacSystemFont,'Segoe UI','Apple SD Gothic Neo','Hiragino Sans',sans-serif;box-shadow:0 2px 10px #0006;transition:opacity .25s;opacity:.75;user-select:none;backdrop-filter:blur(4px)}
        .bar.awake{opacity:.9}
        .bar:hover{opacity:1}
        .badge{display:flex;align-items:center;gap:6px;padding:5px 10px;border-radius:12px;cursor:grab;white-space:nowrap;font-size:13px}
        .logo{width:16px;height:16px;border-radius:4px;background:#e53935;color:#fff;font:800 10px/16px sans-serif;text-align:center}
        .badge:active{cursor:grabbing}
        .dot{width:7px;height:7px;border-radius:50%;background:#7c8494}
        .dot.on{background:#4caf50}
        .chips{display:none;gap:4px;align-items:center}
        .bar:hover .chips,.bar.pinned .chips{display:flex}
        button{all:unset;cursor:pointer;padding:5px 9px;border-radius:12px;background:#ffffff14;white-space:nowrap}
        button:hover{background:#ffffff2a}
        button.active{background:#e53935;color:#fff}
        button.mini{padding:5px 7px}
        .sep{width:1px;height:16px;background:#ffffff22}
      </style>
      <div class="bar" part="bar">
        <div class="badge" title="${T.drag}"><span class="logo">CC</span><span class="name">Subtora</span><span class="dot"></span></div>
        <div class="chips">
          <button data-a="toggle"></button>
          <button data-a="top"></button>
          <button data-a="dub"></button>
          <button data-a="study"></button>
          <span class="sep"></span>
          <button data-a="smaller" class="mini" title="${T.smaller}">A−</button>
          <button data-a="bigger" class="mini" title="${T.bigger}">A+</button>
          <button data-a="hide" class="mini" title="${T.hide}">✕</button>
        </div>
      </div>`;
    const bar = shadow.querySelector('.bar');
    const badge = shadow.querySelector('.badge');
    const dot = shadow.querySelector('.dot');
    const btn = Object.fromEntries([...shadow.querySelectorAll('button')].map((b) => [b.dataset.a, b]));
    let offset = null; // null이면 영상 오른쪽 위(기본). 끌어서 옮기면 왼쪽 위 기준 거리로 기억한다.
    let hiddenFor = null; // 이 영상에서 숨김
    let awakeTimer = 0;
    let raf = 0;
    let lastVideo = null;

    // 사이트마다 플레이어 모양이 달라서 위치는 사이트별로 기억한다(예전 'floatOffset' 값은 쓰지 않음).
    const POS_KEY = 'floatPos:' + location.hostname;
    try { chrome.storage.local.get([POS_KEY], (r) => { const p = r && r[POS_KEY]; if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) offset = p; }); } catch {}

    function wake() {
      bar.classList.add('awake');
      clearTimeout(awakeTimer);
      awakeTimer = setTimeout(() => bar.classList.remove('awake'), 2500);
    }

    function mountPoint() {
      const fs = document.fullscreenElement;
      if (!fs) return document.body || document.documentElement;
      return fs.shadowRoot || fs;
    }

    function paint() {
      const s = getState() || {};
      btn.toggle.textContent = s.noSubs ? T.noSubs : s.enabled ? T.on : T.off;
      btn.toggle.classList.toggle('active', Boolean(s.enabled) && !s.noSubs);
      dot.classList.toggle('on', Boolean(s.enabled) && !s.noSubs);
      btn.top.textContent = `${T.top}: ${s.subLang === 'ja' ? '日本語' : 'EN'}`;
      btn.top.style.display = s.canTop === false ? 'none' : '';
      btn.dub.textContent = `${T.dub}: ${DUB_LABEL[s.dub] || T.dubOff}`;
      btn.dub.classList.toggle('active', s.dub === 'ko' || s.dub === 'ja');
      btn.dub.style.display = s.canDub === false ? 'none' : '';
      if (s.subLang === 'ja') {
        btn.study.textContent = `${T.words}: ${VOCAB_LABEL[s.jaVocab || 'n4'] || 'N4+'}`;
        btn.study.classList.toggle('active', (s.jaVocab || 'n4') !== 'off');
        btn.study.style.display = s.canVocab === false ? 'none' : '';
      } else {
        btn.study.textContent = `${T.notes}: ${s.inlineNotes === false ? '–' : 'ON'}`;
        btn.study.classList.toggle('active', s.inlineNotes !== false);
        btn.study.style.display = s.canNotes === false ? 'none' : '';
      }
    }

    function frame() {
      raf = requestAnimationFrame(frame);
      const video = getVideo();
      if (video !== lastVideo) { lastVideo = video; hiddenFor = hiddenFor === video ? video : null; }
      const r = video && video.isConnected ? video.getBoundingClientRect() : null;
      if (!r || r.width < 200 || r.height < 120 || hiddenFor === video) { host.style.display = 'none'; return; }
      const mount = mountPoint();
      if (host.parentNode !== mount) mount.appendChild(host);
      host.style.display = 'block';
      if (!offset) {
        // 기본: 영상 오른쪽 위. 오른쪽 끝을 고정하고 왼쪽으로 펼쳐서, 펼쳐져도 배지가 마우스 아래에 그대로 있다.
        bar.style.flexDirection = 'row-reverse';
        bar.style.transform = 'translateX(-100%)';
        host.style.transform = `translate(${Math.round(r.right - 14)}px, ${Math.round(r.top + 14)}px)`;
      } else {
        bar.style.flexDirection = '';
        bar.style.transform = '';
        const w = bar.offsetWidth || 120;
        const x = Math.min(Math.max(r.left + offset.x, r.left), r.right - Math.min(w, r.width) - 4);
        const y = Math.min(Math.max(r.top + offset.y, r.top), r.bottom - 36);
        host.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
      }
    }

    function cycle(list, value) { const i = list.indexOf(value); return list[(i + 1) % list.length]; }

    shadow.addEventListener('click', (event) => {
      const b = event.target.closest && event.target.closest('button');
      if (!b) return;
      event.stopPropagation(); event.preventDefault();
      const s = getState() || {};
      const a = b.dataset.a;
      if (a === 'toggle') onAction('toggle', !s.enabled);
      else if (a === 'top') onAction('settings', { subLang: s.subLang === 'ja' ? 'en' : 'ja' });
      else if (a === 'dub') onAction('settings', { dub: cycle(DUB_CYCLE, s.dub || 'off') });
      else if (a === 'study') {
        if (s.subLang === 'ja') onAction('settings', { jaVocab: cycle(VOCAB_CYCLE, s.jaVocab || 'n4') });
        else onAction('settings', { inlineNotes: s.inlineNotes === false });
      } else if (a === 'smaller' || a === 'bigger') {
        const d = a === 'bigger' ? 2 : -2;
        const clamp = (n) => Math.max(14, Math.min(48, n));
        onAction('settings', { enFontSize: clamp((s.enFontSize || 26) + d), koFontSize: clamp((s.koFontSize || 30) + d) });
      } else if (a === 'hide') { hiddenFor = getVideo(); host.style.display = 'none'; }
      setTimeout(paint, 50);
    }, true);
    // 영상 플레이어가 클릭·키 입력을 가로채지 않게 막는다.
    for (const type of ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'dblclick', 'keydown']) shadow.addEventListener(type, (e) => e.stopPropagation());

    // 배지 끌어 옮기기
    badge.addEventListener('pointerdown', (event) => {
      event.preventDefault(); event.stopPropagation();
      const video = getVideo(); if (!video) return;
      const r0 = video.getBoundingClientRect();
      const b0 = bar.getBoundingClientRect();
      const start = { x: event.clientX, y: event.clientY, ox: b0.left - r0.left, oy: b0.top - r0.top };
      badge.setPointerCapture(event.pointerId);
      let moved = false;
      const move = (e) => {
        if (!moved && Math.abs(e.clientX - start.x) + Math.abs(e.clientY - start.y) < 5) return; // 그냥 클릭은 옮기기가 아니다
        moved = true;
        offset = { x: start.ox + e.clientX - start.x, y: start.oy + e.clientY - start.y };
      };
      const up = () => {
        badge.removeEventListener('pointermove', move); badge.removeEventListener('pointerup', up);
        if (!moved || !offset) return;
        const r = video.getBoundingClientRect();
        offset = { x: Math.max(0, Math.min(offset.x, r.width - 60)), y: Math.max(0, Math.min(offset.y, r.height - 36)) };
        try { chrome.storage.local.set({ [POS_KEY]: offset }); } catch {}
      };
      badge.addEventListener('pointermove', move); badge.addEventListener('pointerup', up);
    });

    // 배지 더블클릭: 기본 위치(영상 오른쪽 위)로 되돌리기
    badge.addEventListener('dblclick', (e) => { e.preventDefault(); offset = null; try { chrome.storage.local.remove(POS_KEY); } catch {} });

    const onMove = (e) => {
      const v = getVideo(); if (!v) return;
      const r = v.getBoundingClientRect();
      if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) wake();
    };
    document.addEventListener('mousemove', onMove, true);
    raf = requestAnimationFrame(frame);
    paint();
    const paintTimer = setInterval(paint, 1000);

    return {
      refresh: paint,
      destroy() { cancelAnimationFrame(raf); clearInterval(paintTimer); document.removeEventListener('mousemove', onMove, true); host.remove(); },
    };
  }

  root.OTTDualSubsFloat = { createFloatUI };
})(typeof globalThis !== 'undefined' ? globalThis : this);
