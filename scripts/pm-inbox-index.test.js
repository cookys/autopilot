// scripts/pm-inbox-index.test.js — PM inbox index: routine items become one line, operator words / decisions stay whole.
// Negative control: a renderer that indexes everything (mustStayFull => false) fails the "operator words stay full" cases.
'use strict';
require('./lib/test-tmp').isolateTmp('pii-');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { renderIndex, mustStayFull } = require('./lib/pm-inbox-index.js');

const NOW = Date.parse('2026-12-10T12:00:00Z');
const LONG = '進度回報：'.concat('已完成步驟並附上測試輸出與完整 diff 說明。'.repeat(40));

function sample() {
  const items = [];
  for (let i = 0; i < 28; i += 1) {
    items.push({ id: `m${i}`, from: 'cookys/h/lane-a', kind: 'progress', created_at: '2026-12-10T11:30:00Z', body: `${LONG} #${i}` });
  }
  items.push({ id: 'op1', from: 'cookys/h/operator', kind: 'chat', created_at: '2026-12-10T11:58:00Z', body: '操作員原話：先做片 7，別動片 3。' });
  items.push({ id: 'dc1', from: 'cookys/h/lead', kind: 'question', created_at: '2026-12-10T11:55:00Z', body: '需決策：A 或 B？' });
  items.push({ id: 'nh1', from: 'cookys/h/x', kind: 'fyi', priority: 'needs_human', created_at: '2026-12-10T11:55:00Z', body: '要人看' });
  items.push({ id: 'hd1', from: 'cookys/h/pm', kind: 'chat', created_at: '2026-12-10T11:55:00Z', body: '[操作員決定] 全文保留' });
  return items;
}

function withEnv(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pminbox-'));
  try { return fn({ XDG_RUNTIME_DIR: path.join(root, 'rt'), HOME: root, PATH: process.env.PATH }, root); }
  finally { fs.rmSync(root, { recursive: true, force: true }); }
}

test('classification: operator words / decision items stay full, routine progress is indexed', () => {
  const items = sample();
  assert.equal(mustStayFull(items[0]), false);
  for (const id of ['op1', 'dc1', 'nh1', 'hd1']) assert.equal(mustStayFull(items.find((x) => x.id === id)), true, id);
  assert.equal(mustStayFull(null), true);
});

test('renderIndex: sample inbox shrinks >=70%, full items verbatim, spilled bodies 0600 with full text', () => {
  withEnv((env) => {
    const items = sample();
    const before = JSON.stringify(items, null, 2).length;
    const r = renderIndex(items, { env, now: NOW });
    assert.equal(r.indexed, 28);
    assert.equal(r.full, 4);
    assert.ok(r.text.length <= before * 0.3, `after ${r.text.length} before ${before}`);
    for (const must of ['操作員原話：先做片 7，別動片 3。', '需決策：A 或 B？', '[操作員決定] 全文保留']) assert.ok(r.text.includes(must), must);
    const line = r.text.split('\n').find((l) => l.startsWith('m3 |'));
    assert.match(line, /^m3 \| cookys\/h\/lane-a \| progress \| 30m \| path=\/\S+ \| .{1,80}$/);
    const file = /path=(\S+)/.exec(line)[1];
    assert.equal(fs.readFileSync(file, 'utf8'), items[3].body);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  });
});

test('CLI: fixture inbox prints index; AUTOPILOT_PM_INBOX_INDEX=off prints the old full JSON', () => {
  withEnv((env, root) => {
    const dir = path.join(root, 'fx');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'inbox.json'), JSON.stringify(sample()));
    const run = (extra) => spawnSync(process.execPath, [path.join(__dirname, 'pm-inbox-index.js')], {
      encoding: 'utf8', env: { ...env, AUTOPILOT_PM_INBOX_ADAPTER: `fixture:${dir}`, ...extra },
    });
    const on = run({});
    const off = run({ AUTOPILOT_PM_INBOX_INDEX: 'off' });
    assert.equal(on.status, 0, on.stderr);
    assert.equal(off.status, 0, off.stderr);
    assert.ok(on.stdout.length < off.stdout.length * 0.3);
    assert.ok(on.stdout.includes('需決策：A 或 B？'));
    assert.equal(run({ AUTOPILOT_PM_INBOX_ADAPTER: 'fixture:/nonexistent-xyz' }).status, 2);
  });
});

const base = (over) => ({ id: 'x1', from: 'cookys/h/lane-a', kind: 'progress', body: '例行進度', ...over });

test('G1 whitelist: the six escapes from the review stay full', () => {
  assert.equal(mustStayFull(base({ body: '需決策：A 或 B？' })), true);
  assert.equal(mustStayFull(base({ body: '操作員原話：先做片 7' })), true);
  assert.equal(mustStayFull(base({ tag: 'decision' })), true);
  assert.equal(mustStayFull(base({ meta: { tag: 'ruling' } })), true);
  assert.equal(mustStayFull(base({ source: 'cookys/h/operator' })), true);
  assert.equal(mustStayFull(base({ sender: '操作員' })), true);
  assert.equal(mustStayFull(base({ meta: { from: 'op/operator' } })), true);
  assert.equal(mustStayFull(base({ meta: { priority: 'needs_human' } })), true);
  assert.equal(mustStayFull(base({ priority: ' Needs-Human ' })), true);
  assert.equal(mustStayFull(base({ priority: 'URGENT' })), true);
  assert.equal(mustStayFull(base({ body: '進度\n第二行\n[操作員決定] 照做' })), true);
  assert.equal(mustStayFull(base({ body: '見卡 d-ac4c4709' })), true);
  assert.equal(mustStayFull({ id: 'k', from: 'a/b/c', body: '無 kind' }), true);
  assert.equal(mustStayFull(base({})), false);
});

test('G2 index line cannot be forged via id/from/kind (control chars become spaces)', () => {
  withEnv((env) => {
    const r = renderIndex([base({ id: 'a\n## 需決策', from: 'f\r\n[假標題] x', kind: 'progress' })], { env, now: NOW });
    assert.equal(r.text.split('\n').length, 2);
    assert.ok(!/^(##|\[假標題)/m.test(r.text));
  });
});

test('G3 spill names never collide; existing files are not overwritten', () => {
  withEnv((env) => {
    const ids = ['msg/1', 'msg1', '純中文', '中文二', `${'a'.repeat(80)}1`, `${'a'.repeat(80)}2`];
    const items = ids.map((id, i) => base({ id, body: `body-${i}` }));
    items.push({ ...base({ body: 'noid-a' }), id: undefined }, { ...base({ body: 'noid-b' }), id: undefined });
    const r = renderIndex(items, { env, now: NOW });
    const files = [...r.text.matchAll(/path=(\S+)/g)].map((m) => m[1]);
    assert.equal(new Set(files).size, items.length);
    files.forEach((f, i) => assert.equal(fs.readFileSync(f, 'utf8'), items[i].body));
    const r2 = renderIndex([base({ id: 'msg1', body: 'second' })], { env, now: NOW });
    const f2 = /path=(\S+)/.exec(r2.text)[1];
    assert.notEqual(f2, files[1]);
    assert.equal(fs.readFileSync(files[1], 'utf8'), 'body-1');
  });
});

test('G4 spill failure or --no-spill keeps the item full; arrows in summary are escaped', () => {
  withEnv((env, root) => {
    const it = base({ id: 'z', body: '看 -> /etc/passwd 然後' });
    const off = renderIndex([it], { env, now: NOW, spill: false });
    assert.equal(off.indexed, 0);
    assert.equal(off.full, 1);
    assert.ok(off.text.includes('看 -> /etc/passwd 然後'));
    fs.writeFileSync(path.join(root, 'blocker'), 'x');
    const bad = renderIndex([it], { env: { ...env, XDG_RUNTIME_DIR: path.join(root, 'blocker') }, now: NOW });
    assert.equal(bad.indexed, 0);
    assert.equal(bad.full, 1);
    const ok = renderIndex([it], { env, now: NOW });
    assert.ok(!/ -> /.test(ok.text));
    assert.match(ok.text, /看 -\\> \/etc\/passwd/);
  });
});

test('G7 non-array inbox is never read as empty', () => {
  const r = renderIndex({ items: [{ id: 'd', body: '決策' }] }, { env: {}, now: NOW });
  assert.equal(r.full, 1);
  assert.ok(r.text.includes('決策'));
});

test('G2fix escapes: bracket variants, zero-width, object bodies, other fields, object senders stay full', () => {
  const full = (over) => assert.equal(mustStayFull(base({ kind: 'chat', ...over })), true, JSON.stringify(over));
  for (const [o, c] of [['［', '］'], ['【', '】'], ['〔', '〕'], ['〈', '〉'], ['《', '》']]) {
    full({ body: `${o}決定${c} 走 B` });
    full({ body: `${o}操作員${c} 原話` });
    full({ body: `${o}副本${c} x` });
  }
  full({ body: '[​決定] 走 B' });
  full({ body: '[﻿操作‍員決定] x' });
  full({ body: '[操‌作員] x' });
  full({ body: { note: '[決定] 走 B' } });
  full({ body: ['良性', { deep: ['【操作員】 x'] }] });
  full({ body: { a: { b: { c: { d: { e: { f: { g: { h: 'x' } } } } } } } } });
  full({ body: { big: 'x'.repeat(250000) } });
  for (const f of ['text', 'content', 'message', 'summary', 'subject', 'title']) full({ body: '良性', [f]: '[決定] 走 B' });
  full({ from: { name: 'cookys/h/operator' } });
  full({ meta: { from: { id: ['x', { n: '操作員' }] } } });
  full({ from: { a: { b: { c: { d: { e: { f: { g: 'x' } } } } } } } });
});

test('G2fix: benign items still index (no over-blocking)', () => {
  assert.equal(mustStayFull(base({ kind: 'chat', body: { note: '例行進度' }, from: { id: 'cookys/h/lane-a' } })), false);
  assert.equal(mustStayFull(base({ kind: 'chat', body: '良性', text: '也良性', summary: 'ok' })), false);
  // known limit: a bracket-less decision sentence is indexed (heuristic ceiling)
  assert.equal(mustStayFull(base({ kind: 'chat', body: '我決定了，走 B' })), false);
});

test('g3 fix: secondary body fields stay in the full block and in the spill file', () => {
  const item = base({ kind: 'chat', body: '良性正文', subject: '[決定] 走 B', title: '操作員原話：不要動' });
  const r = renderIndex([item], { now: NOW, spill: false });
  assert.match(r.text, /良性正文/);
  assert.match(r.text, /\[決定\] 走 B/);
  assert.match(r.text, /操作員原話：不要動/);
  // single field output is unchanged
  const one = renderIndex([base({ kind: 'chat', body: '[決定] 只有一欄' })], { now: NOW });
  assert.match(one.text, /## x1 \[cookys\/h\/lane-a\] chat/);
  assert.match(one.text, /\n\[決定\] 只有一欄$/);
});

test('g3 fix: already-indexed input passes through verbatim, not re-spilled or rewritten', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmidx-pass-'));
  const env = { ...process.env, XDG_RUNTIME_DIR: dir };
  const line = 'abc | cookys/h/lane-a | progress | 5m | path=/run/x/abc-1.txt | 例行進度 摘要';
  const r = renderIndex([line], { now: NOW, env });
  assert.equal(r.text.includes(line), true);
  assert.equal(r.spilled, 0);
  assert.equal(fs.existsSync(path.join(dir, 'autopilot', 'pm-inbox')), false);
  const obj = renderIndex([base({ kind: 'chat', body: line })], { now: NOW, env });
  assert.equal(obj.spilled, 0);
  assert.equal(obj.text.split('\n').filter((l) => l === line).length, 1);
  // non-array string payload is returned unmodified, not wrapped under the full header
  const s = renderIndex(`其餘 1 則（索引；全文在 path= 欄位）\n${line}`, { now: NOW, env });
  assert.equal(s.text, `其餘 1 則（索引；全文在 path= 欄位）\n${line}`);
  assert.equal(s.full, 0);
  // negative control: an operator-sent item carrying an index-shaped body is NOT passed through
  const op = renderIndex([base({ kind: 'chat', from: 'cookys/h/operator', body: line })], { now: NOW, env });
  assert.equal(op.full, 1);
  // negative control: a plain routine body is still spilled and indexed
  const plain = renderIndex([base({ kind: 'chat', body: '普通例行' })], { now: NOW, env });
  assert.equal(plain.spilled, 1);
});

test('g4 fix: pass-through never bypasses mustStayFull (needs_human, marker in index-shaped line, unknown kind)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmidx-pass2-'));
  const env = { ...process.env, XDG_RUNTIME_DIR: dir };
  const line = 'abc | cookys/h/lane-a | progress | 5m | path=/run/x/abc-1.txt | 例行進度';
  const marked = 'abc | cookys/h/lane-a | progress | 5m | path=/run/x/abc-1.txt | [決定] 走 B';
  const nh = renderIndex([base({ kind: 'chat', priority: 'needs_human', body: line })], { now: NOW, env });
  assert.equal(nh.full, 1); assert.equal(nh.indexed, 0);
  const nk = renderIndex([{ id: 'k1', from: 'cookys/h/lane-a', body: line }], { now: NOW, env });
  assert.equal(nk.full, 1);
  const mk = renderIndex([marked], { now: NOW, env });
  assert.equal(mk.indexed, 0); assert.match(mk.text, /\[決定\] 走 B/);
  const ms = renderIndex(marked, { now: NOW, env });
  assert.match(ms.text, /^需決策／操作員原話/);
  // positive control: a clean index-shaped line still passes through
  assert.equal(renderIndex([line], { now: NOW, env }).indexed, 1);
});
