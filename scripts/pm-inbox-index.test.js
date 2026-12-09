// scripts/pm-inbox-index.test.js — PM inbox index: routine items become one line, operator words / decisions stay whole.
// Negative control: a renderer that indexes everything (mustStayFull => false) fails the "operator words stay full" cases.
'use strict';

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
    assert.match(line, /^m3 \| cookys\/h\/lane-a \| progress \| 30m \| .{1,80} -> \//);
    const file = line.split(' -> ')[1];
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
