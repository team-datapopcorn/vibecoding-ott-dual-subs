/**
 * 일본어 단어 카드 (JLPT 공부용, 2026-12-07)
 *
 * 위 줄이 일본어일 때, 지금 대사에서 공부할 만한 단어를 화면 오른쪽에 카드로 보여 준다.
 * 카드: 읽는 법(히라가나), 단어, 뜻(한국어), JLPT 급수(추정), 품사.
 * 자막 줄에서는 그 단어에 급수 색 점선 밑줄을 긋는다.
 *
 * 단어는 서버(ChatGPT)에서 받는다. 지금 대사부터 8줄씩 미리 받아 두고, 받은 결과는 탭 안에서 다시 쓴다.
 * 팝업의 'jaVocab' 설정: off | all | n4 | n3 | n2 | n1 (그 급수 이상만 보여 줌. n1이 가장 어려움)
 */
(function (root) {
  'use strict';

  const BATCH = 8;
  const LEVEL_COLOR = { N1: '#ef6f6c', N2: '#f2a65a', N3: '#f2d15a', N4: '#8fd18a', N5: '#9aa3b2' };
  const STOP_CODES = new Set(['USER_LIMIT', 'DAILY_LIMIT']);

  function levelNumber(level) { const n = Number(String(level || '').replace(/^N/i, '')); return n >= 1 && n <= 5 ? n : 0; }
  // 'n3' → N3, N2, N1만 보여 준다. 'all' → 전부.
  function passes(level, filter) {
    if (!filter || filter === 'off') return false;
    if (filter === 'all') return true;
    const want = levelNumber(filter.toUpperCase());
    const got = levelNumber(level);
    return Boolean(want && got && got <= want);
  }
  function filterItems(items, filter) { return (items || []).filter((item) => passes(item.level, filter)); }

  function createJaVocab({ container, lineEl, request, getFilter }) {
    const cache = new Map(); // 일본어 대사 → 단어 목록
    const pending = new Set();
    let inflight = false;
    let stopped = '';
    let currentText = '';
    let shownKey = '';

    const host = document.createElement('div');
    host.id = 'dual-sub-ja-vocab';
    host.style.cssText = 'position:absolute;right:2.5%;bottom:14%;z-index:2147483646;pointer-events:none;display:flex;flex-direction:column;gap:8px;align-items:flex-end;max-width:30%';
    const shadow = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = `
      .card{background:#11151cd9;border:1px solid #6266717a;border-radius:10px;padding:7px 12px 8px;color:#e8ecf3;font-family:-apple-system,BlinkMacSystemFont,'Hiragino Sans','Noto Sans JP','Apple SD Gothic Neo',sans-serif;box-shadow:0 2px 10px #0004;min-width:120px;max-width:100%}
      .reading{font-size:.72em;color:#b8c3d7;line-height:1.2}
      .word{font-size:1.25em;font-weight:700;line-height:1.3}
      .meaning{font-size:.9em;margin-top:2px}
      .meta{display:flex;gap:6px;align-items:center;margin-top:4px;font-size:.7em;color:#b8c3d7}
      .level{font-weight:700;border-radius:8px;padding:0 6px;color:#11151c}
      .note{font-size:.75em;color:#d9c48a}
    `;
    shadow.append(style);
    const list = document.createElement('div');
    list.style.cssText = 'display:flex;flex-direction:column;gap:8px;align-items:flex-end';
    shadow.append(list);
    container.appendChild(host);

    function scale() {
      const w = container.clientWidth || 1280;
      host.style.fontSize = Math.round(Math.max(12, Math.min(22, w / 64))) + 'px';
    }

    function clearCards() { list.textContent = ''; shownKey = ''; }

    // 자막 줄에 밑줄을 긋는다. 자막이 다시 그려지면 밑줄이 지워지므로 매 프레임 확인해 다시 긋는다.
    function underline(text, items) {
      if (!lineEl || lineEl.textContent !== text) return;
      const sig = text + '|' + items.map((i) => i.word).join(',');
      const hasMarks = lineEl.childElementCount > 0;
      if (lineEl.dataset.vocab === sig && hasMarks === items.length > 0) return;
      lineEl.dataset.vocab = sig;
      if (!items.length) { if (hasMarks) lineEl.textContent = text; return; }
      const marks = [];
      for (const item of items) {
        const at = text.indexOf(item.word);
        if (at >= 0 && !marks.some((m) => at < m.end && m.start < at + item.word.length)) marks.push({ start: at, end: at + item.word.length, color: LEVEL_COLOR[item.level] || '#fff' });
      }
      if (!marks.length) { if (hasMarks) lineEl.textContent = text; return; }
      marks.sort((a, b) => a.start - b.start);
      const frag = document.createDocumentFragment();
      let pos = 0;
      for (const m of marks) {
        if (m.start > pos) frag.append(text.slice(pos, m.start));
        const span = document.createElement('span');
        span.textContent = text.slice(m.start, m.end);
        span.style.cssText = `text-decoration:underline dotted ${m.color};text-decoration-thickness:2px;text-underline-offset:4px`;
        frag.append(span);
        pos = m.end;
      }
      if (pos < text.length) frag.append(text.slice(pos));
      lineEl.textContent = '';
      lineEl.append(frag);
    }

    function renderCards(text, items) {
      const key = text + '|' + items.map((i) => i.word).join(',');
      if (key === shownKey) return;
      list.textContent = '';
      shownKey = key;
      scale();
      for (const item of items) {
        const card = document.createElement('div');
        card.className = 'card';
        card.lang = 'ja';
        const reading = document.createElement('div'); reading.className = 'reading'; reading.textContent = item.reading;
        const word = document.createElement('div'); word.className = 'word'; word.textContent = item.base || item.word;
        const meaning = document.createElement('div'); meaning.className = 'meaning'; meaning.lang = 'ko'; meaning.textContent = item.meaning;
        const meta = document.createElement('div'); meta.className = 'meta';
        const level = document.createElement('span'); level.className = 'level'; level.textContent = item.level; level.style.background = LEVEL_COLOR[item.level] || '#ccc';
        const pos = document.createElement('span'); pos.textContent = item.pos || '';
        meta.append(level, pos);
        card.append(reading, word, meaning, meta);
        list.append(card);
      }
    }

    function showNote(text) {
      const key = 'note|' + text;
      if (shownKey === key) return;
      list.textContent = '';
      shownKey = key;
      const card = document.createElement('div'); card.className = 'card'; card.lang = 'ko';
      const note = document.createElement('div'); note.className = 'note'; note.textContent = text;
      card.append(note); list.append(card);
    }

    async function fetchBatch(index, getLine, count) {
      if (inflight || stopped) return;
      const lines = [], ko = [];
      for (let i = index; i < count && lines.length < BATCH; i++) {
        const line = getLine(i);
        if (!line || !line.ja || cache.has(line.ja) || pending.has(line.ja) || lines.includes(line.ja)) continue;
        lines.push(line.ja); ko.push(line.ko || '');
      }
      if (!lines.length) return;
      inflight = true;
      lines.forEach((l) => pending.add(l));
      let res;
      try { res = await request({ type: 'JA_VOCAB', lines, ko }); } catch { res = null; }
      lines.forEach((l) => pending.delete(l));
      inflight = false;
      if (res?.ok && Array.isArray(res.items)) {
        lines.forEach((l, i) => cache.set(l, Array.isArray(res.items[i]) ? res.items[i] : []));
        if (currentText && cache.has(currentText)) show(currentText);
      } else if (STOP_CODES.has(res?.code)) {
        stopped = res.code;
        showNote('오늘 일본어 단어 한도에 도달했어요');
      }
    }

    function show(text) {
      const items = filterItems(cache.get(text), getFilter());
      renderCards(text, items);
      underline(text, items);
    }

    // 매 프레임 불러도 된다. index = 지금 대사 번호, getLine(i) → { ja, ko } 또는 null
    function update(index, getLine, count) {
      const filter = getFilter();
      if (!filter || filter === 'off' || index < 0) { currentText = ''; clearCards(); host.style.display = 'none'; return; }
      host.style.display = 'flex';
      const line = getLine(index);
      const text = line?.ja || '';
      if (text !== currentText) {
        currentText = text;
        if (!text) clearCards();
        else if (cache.has(text)) show(text);
        else if (!stopped) clearCards();
      } else if (text && cache.has(text)) {
        underline(text, filterItems(cache.get(text), filter));
      }
      fetchBatch(Math.max(0, index), getLine, count);
    }

    function hide() { currentText = ''; clearCards(); host.style.display = 'none'; }
    function destroy() { host.remove(); }
    function refilter() { shownKey = ''; if (currentText && cache.has(currentText)) show(currentText); }

    return { update, hide, destroy, refilter, status: () => ({ cached: cache.size, stopped }) };
  }

  // ---- 서비스 워커 쪽 ----
  async function handleVocab(message, { fetchImpl, getInstallId, version }) {
    const lines = Array.isArray(message?.lines) ? message.lines.slice(0, BATCH).map((l) => String(l || '').slice(0, 200)) : [];
    const ko = Array.isArray(message?.ko) ? message.ko.slice(0, BATCH).map((l) => String(l || '').slice(0, 200)) : [];
    if (!lines.length) return { ok: false, code: 'BAD_LINES' };
    const iid = await getInstallId();
    try {
      const response = await fetchImpl('https://ott-api.datapopcorn.ai/v1/vocab', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ v: version, iid, lines, ko }),
      });
      let data = null;
      try { data = await response.json(); } catch {}
      if (!response.ok || !data?.ok) return { ok: false, code: data?.code || 'HTTP_' + response.status };
      return { ok: true, items: data.items };
    } catch {
      return { ok: false, code: 'NETWORK' };
    }
  }

  const api = { createJaVocab, handleVocab, passes, filterItems, levelNumber };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.OTTDualSubsJaVocab = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
