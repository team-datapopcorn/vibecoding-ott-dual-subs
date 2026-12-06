const test = require('node:test');
const assert = require('node:assert/strict');
const dub = require('../ott-dual-subs-v2/dub-beta.js');

test('cleanText drops sound cues, speaker dashes and extra spaces', () => {
  assert.equal(dub.cleanText('- (웃음) 알았어\n- [문 닫힘] 가자'), '알았어 가자');
  assert.equal(dub.cleanText('♪ la la ♪'), 'la la');
  assert.equal(dub.cleanText('x'.repeat(500)).length, 300);
});

test('playbackRate speeds up long clips but never above 1.35 or below 1', () => {
  assert.equal(dub.playbackRate(1.0, 10, 12), 1);
  assert.equal(dub.playbackRate(3.0, 10, 12), 1.25);
  assert.equal(dub.playbackRate(9.0, 10, 12), 1.35);
  assert.equal(dub.playbackRate(0, 10, 12), 1);
});

test('service worker handler validates input and caches by language and text', async () => {
  let calls = 0;
  const fetchImpl = async (url, init) => {
    calls++;
    const body = JSON.parse(init.body);
    assert.equal(url, dub.API_URL);
    assert.deepEqual(Object.keys(body).sort(), ['iid', 'lang', 'next', 'prev', 'provider', 'text', 'v']);
    assert.ok(['fish', 'typecast'].includes(body.provider));
    return { ok: true, status: 200, headers: { get: () => 'drama-3' }, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer };
  };
  const ctx = { fetchImpl, getInstallId: async () => '00000000-0000-4000-8000-000000000001', version: 't' };
  assert.equal((await dub.handleDub({ lang: 'en', text: 'x' }, ctx)).code, 'UNSUPPORTED_LANG');
  assert.equal((await dub.handleDub({ lang: 'ko', text: '(웃음)' }, ctx)).code, 'BAD_TEXT');
  const a = await dub.handleDub({ lang: 'ko', text: '안녕' }, ctx);
  const b = await dub.handleDub({ lang: 'ko', text: '안녕' }, ctx);
  assert.equal(a.ok, true);
  assert.equal(b.cached, true);
  assert.equal(calls, 1);
});

test('fish and typecast clips are cached separately', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return { ok: true, status: 200, headers: { get: () => '' }, arrayBuffer: async () => new Uint8Array([9]).buffer }; };
  const ctx = { fetchImpl, getInstallId: async () => '00000000-0000-4000-8000-000000000002', version: 't' };
  await dub.handleDub({ lang: 'ko', text: '같은 문장', provider: 'fish' }, ctx);
  await dub.handleDub({ lang: 'ko', text: '같은 문장', provider: 'typecast' }, ctx);
  await dub.handleDub({ lang: 'ko', text: '같은 문장', provider: 'typecast' }, ctx);
  assert.equal(calls, 2);
});

test('previous and next lines are cleaned and sent as acting context', async () => {
  let body = null;
  const fetchImpl = async (url, init) => { body = JSON.parse(init.body); return { ok: true, status: 200, headers: { get: () => '' }, arrayBuffer: async () => new Uint8Array([7]).buffer }; };
  const ctx = { fetchImpl, getInstallId: async () => '00000000-0000-4000-8000-000000000003', version: 't' };
  await dub.handleDub({ lang: 'ko', provider: 'fish', prev: '(총성) 엎드려!', text: '괜찮아?', next: '- 다쳤어' }, ctx);
  assert.equal(body.prev, '엎드려!');
  assert.equal(body.next, '다쳤어');
});

test('playbackRate follows the video speed (1.5x video speeds the voice up too)', () => {
  assert.equal(dub.playbackRate(1.0, 10, 12, 1.5), 1.5);
  assert.equal(+dub.playbackRate(3.0, 10, 12, 1.5).toFixed(3), 1.875);
  assert.equal(+dub.playbackRate(9.0, 10, 12, 1.5).toFixed(3), 2.025);
  assert.equal(dub.playbackRate(9.0, 10, 12, 3), 2.5);
  assert.equal(dub.playbackRate(0, 10, 12, 1.5), 1.5);
  assert.equal(dub.playbackRate(3.0, 10, 12), 1.25);
});
