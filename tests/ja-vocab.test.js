const test = require('node:test');
const assert = require('node:assert/strict');
const jv = require('../ott-dual-subs-v2/ja-vocab.js');

test('level filter keeps the chosen level and harder ones', () => {
  assert.equal(jv.passes('N4', 'n4'), true);
  assert.equal(jv.passes('N5', 'n4'), false);
  assert.equal(jv.passes('N1', 'n3'), true);
  assert.equal(jv.passes('N4', 'n3'), false);
  assert.equal(jv.passes('N5', 'all'), true);
  assert.equal(jv.passes('N1', 'off'), false);
  assert.deepEqual(jv.filterItems([{ level: 'N5' }, { level: 'N2' }], 'n3'), [{ level: 'N2' }]);
});

test('service worker handler sends only lines, Korean lines, version and install id', async () => {
  let sent = null;
  const fetchImpl = async (url, init) => { sent = { url, body: JSON.parse(init.body) }; return { ok: true, status: 200, json: async () => ({ ok: true, items: [[{ word: '約束', level: 'N4' }]] }) }; };
  const res = await jv.handleVocab({ lines: ['約束は守れよ'], ko: ['약속은 지켜.'] }, { fetchImpl, getInstallId: async () => '00000000-0000-4000-8000-000000000009', version: 't' });
  assert.equal(res.ok, true);
  assert.equal(sent.url, 'https://ott-api.datapopcorn.ai/v1/vocab');
  assert.deepEqual(Object.keys(sent.body).sort(), ['iid', 'ko', 'lines', 'v']);
  assert.equal((await jv.handleVocab({ lines: [] }, { fetchImpl, getInstallId: async () => 'x', version: 't' })).code, 'BAD_LINES');
});
