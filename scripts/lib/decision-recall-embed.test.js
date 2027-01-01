'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { mkTestTmp } = require('./test-tmp');
const dr = require('./decision-recall.js');
const emb = require('./decision-recall-embed.js');

// Synthetic cards only. Fake embedding: texts about the 授權表/PM 地址 topic share a direction; anything else gets its own axis.
const TOPIC = /授權|權限|地址|位址/;
function vec(text) {
  const v = new Array(1024).fill(0);
  if (TOPIC.test(text)) { v[0] = 1; v[1 + (text.length % 5)] = 0.1; return v; }
  let h = 0; for (const ch of text) h = (h * 31 + ch.codePointAt(0)) % 900;
  v[10 + h] = 1; return v;
}
const CARDS = [
  { state: 'answered', card: { card_id: 'd-3f8dd50f', question: '搬遷後權限表要把 PM 地址換成哪個？', options: null }, answer: { answer_id: 'a-0001', free_text: '換成 cookys/<host>/pm--claude' } },
  { state: 'answered', card: { card_id: 'd-aaaa0001', question: '備份排程要改成每週嗎', options: null }, answer: { answer_id: 'a-0002', free_text: '維持每日' } },
];
const FOUR = ['PM 新地址換授權表', '搬遷後權限表要換成哪個 PM 地址', '授權表的 PM 位址怎麼改', 'PM 換了新地址，權限表要更新嗎'];
const UNRELATED = ['kimi 週額度續約', '備份排程', 'codeforge 面板配色', 'cn gate 規則', 'worktree 清理', 'live pin 換版'];

const ALL = [];
after(() => { for (const x of ALL) { try { x.closeAllConnections(); x.close(); } catch (_e) { /* closed */ } } });
function server(handler) {
  const log = [];
  const headers = [];
  const srv = http.createServer((req, res) => {
    let raw = ''; req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      const body = JSON.parse(raw); log.push(body.input); headers.push(req.headers);
      handler(body, res, log);
    });
  });
  ALL.push(srv);
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ srv, log, headers, url: `http://127.0.0.1:${srv.address().port}/v1/embeddings` })));
}
const ok = (body, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ data: body.input.map((t) => ({ embedding: vec(t) })) })); };
const mkEnv = (url, over = {}) => {
  const dir = mkTestTmp('dre-');
  return { dir, env: { AUTOPILOT_RECALL_RECORDS_DIR: '/nonexistent-dre', AUTOPILOT_CONFIG_FILE: '/nonexistent-dre.json', XDG_RUNTIME_DIR: dir, AUTOPILOT_DECISION_RECALL_EMBED_URL: url, ...over } };
};
// recall() is synchronous and the fake server lives in this process: run recall in a child so the event loop can serve.
const { spawn } = require('child_process');
function recallAsync(q, env, cards = CARDS) {
  return new Promise((resolve) => {
    const code = `const dr=require(${JSON.stringify(path.join(__dirname, 'decision-recall.js'))});process.stdout.write(JSON.stringify(dr.recall(process.argv[1],{env:process.env,fleetCards:()=>${JSON.stringify(cards)}})))`;
    const c = spawn(process.execPath, ['-e', code, q], { env: { PATH: process.env.PATH, ...env } });
    let out = ''; c.stdout.on('data', (d) => { out += d; });
    c.on('close', () => resolve(JSON.parse(out)));
  });
}

test('threshold constant is pinned', () => { assert.equal(emb.EMBED_THRESHOLD, 0.65); assert.equal(emb.DIMS, 1024); });

test('no URL configured: keyword scores and one note that names the setting', async () => {
  const { env } = mkEnv('');
  const r = await recallAsync(FOUR[0], env);
  assert.equal(emb.embedUrl(env), null);
  assert.equal(r.notes.length, 1);
  assert.match(r.notes[0], /decision_recall_embed_url/);
});

test('requests carry x-lane: decision-recall for gateway accounting', async () => {
  const s = await server(ok); const { env } = mkEnv(s.url);
  await recallAsync(FOUR[0], env);
  assert.equal(s.headers.length >= 1, true);
  assert.equal(s.headers[0]['x-lane'], 'decision-recall');
  s.srv.close();
});

test('four phrasings hit the answered card; six unrelated do not', async () => {
  const s = await server(ok); const { env } = mkEnv(s.url);
  for (const q of FOUR) { const r = await recallAsync(q, env); assert.deepEqual(r.hits.map((h) => h.card_id), ['d-3f8dd50f'], q); assert.deepEqual(r.notes, []); }
  for (const q of UNRELATED) { const r = await recallAsync(q, env); assert.equal(r.hits.length, 0, q); }
  s.srv.close();
});

test('incremental cache: second call sends only the query', async () => {
  const s = await server(ok); const { env, dir } = mkEnv(s.url);
  await recallAsync(FOUR[0], env);
  assert.equal(s.log.length, 1); assert.equal(s.log[0].length, 3); // query + 2 candidates
  await recallAsync(FOUR[1], env);
  assert.equal(s.log.length, 2); assert.deepEqual(s.log[1], [FOUR[1]]);
  const f = path.join(dir, 'autopilot', 'decision-recall-embed.json');
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  s.srv.close();
});

test('new candidate is the only extra text sent', async () => {
  const s = await server(ok); const { env } = mkEnv(s.url);
  await recallAsync(FOUR[0], env);
  const more = CARDS.concat([{ state: 'answered', card: { card_id: 'd-bbbb0002', question: '面板配色要用深色嗎', options: null }, answer: { answer_id: 'a-3', free_text: '是' } }]);
  await recallAsync(FOUR[0], env, more);
  assert.deepEqual(s.log[1], [FOUR[0], '面板配色要用深色嗎']);
  s.srv.close();
});

test('batches never exceed BATCH (<= 64) inputs', async () => {
  const s = await server(ok); const { env } = mkEnv(s.url);
  const many = Array.from({ length: 130 }, (_, i) => ({ state: 'answered', card: { card_id: `d-${String(i).padStart(8, '0')}`, question: `題目 ${i} 面板`, options: null }, answer: { answer_id: `a-${i}`, free_text: 'x' } }));
  await recallAsync('面板', env, many);
  assert.ok(s.log.length >= 3 && s.log.every((b) => b.length <= emb.BATCH && emb.BATCH <= 64), JSON.stringify(s.log.map((b) => b.length)));
  s.srv.close();
});

const failCases = {
  'endpoint down': async () => ({ url: 'http://127.0.0.1:1/v1/embeddings', close() {} }),
  'non-200': async () => { const s = await server((b, res) => { res.statusCode = 500; res.end('x'); }); return { url: s.url, close: () => s.srv.close() }; },
  'wrong dimensions': async () => { const s = await server((b, res) => res.end(JSON.stringify({ data: b.input.map(() => ({ embedding: [1, 2, 3] })) }))); return { url: s.url, close: () => s.srv.close() }; },
  'bad JSON': async () => { const s = await server((b, res) => res.end('not json')); return { url: s.url, close: () => s.srv.close() }; },
  'timeout': async () => { const s = await server(() => { /* never answers */ }); return { url: s.url, close: () => { s.srv.closeAllConnections(); s.srv.close(); } }; },
};
for (const [name, mk] of Object.entries(failCases)) {
  test(`${name}: falls back to keywords with a warning`, async () => {
    const f = await mk(); const { env } = mkEnv(f.url);
    const t0 = Date.now();
    const r = await recallAsync('PM 新地址換授權表', env);
    assert.ok(Date.now() - t0 < 4000);
    assert.ok(r.notes.some((n) => /^embedding 不可用: .+，改用關鍵字$/.test(n)), JSON.stringify(r.notes));
    assert.deepEqual(r.hits.map((h) => h.card_id), ['d-3f8dd50f']); // keyword backend still answers
    assert.equal(dr.warnings(r.notes).length, 1);
    f.close();
  });
}

test('corrupt cache is treated as empty', async () => {
  const s = await server(ok); const { env, dir } = mkEnv(s.url);
  fs.mkdirSync(path.join(dir, 'autopilot')); fs.writeFileSync(path.join(dir, 'autopilot', 'decision-recall-embed.json'), '{broken');
  const r = await recallAsync(FOUR[0], env);
  assert.deepEqual(r.hits.map((h) => h.card_id), ['d-3f8dd50f']); assert.deepEqual(r.notes, []);
  s.srv.close();
});

test('AUTOPILOT_DECISION_RECALL_EMBED=off never touches the endpoint', async () => {
  const s = await server(ok); const { env } = mkEnv(s.url, { AUTOPILOT_DECISION_RECALL_EMBED: 'off' });
  const r = await recallAsync('PM 新地址換授權表', env);
  assert.equal(s.log.length, 0); assert.deepEqual(r.notes, []); assert.equal(r.hits.length, 1);
  s.srv.close();
});

test('partial indexing: later batch fails -> unindexed candidates use keywords and say so', async () => {
  let n = 0;
  const s = await server((b, res) => { n += 1; if (n === 1) ok(b, res); else { res.statusCode = 500; res.end('x'); } }); const { env } = mkEnv(s.url);
  const many = Array.from({ length: 100 }, (_, i) => ({ state: 'answered', card: { card_id: `d-${String(i).padStart(8, '0')}`, question: `題目 ${i} 面板`, options: null }, answer: { answer_id: `a-${i}`, free_text: 'x' } }));
  const r = await recallAsync('面板', env, many);
  assert.ok(r.notes.some((x) => /^\d+ 筆未索引，用關鍵字/.test(x)), JSON.stringify(r.notes));
  s.srv.close();
});
