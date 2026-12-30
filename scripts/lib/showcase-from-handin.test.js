'use strict';

// node --test scripts/lib/showcase-from-handin.test.js
// Integration: a real hand-in text + attachments -> SHOWCASE.json spec -> the
// portal publisher's own _showcase_problems gate must accept it, so the
// produced spec is genuinely consumable by the publish path.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { showcaseMetaFromHandin, buildShowcaseSpec, writeShowcaseSpec } = require('./showcase-from-handin');

const HANDIN = '讀回全數通過\n給操作員看：合併已上線，現在可以正常使用。\nUsed: 已在線上確認';

test('hand-in with operator line + attachments -> log[0] is the sentence, images[0] is the first image', () => {
  const meta = showcaseMetaFromHandin(HANDIN, ['notes.txt', 'shot.png', 'cover.jpg']);
  assert.strictEqual(meta.log[0], '合併已上線，現在可以正常使用。');
  assert.strictEqual(meta.images[0], 'shot.png');
  assert.deepStrictEqual(meta.images, ['shot.png', 'cover.jpg']);
  assert.ok(meta.log.length >= 3 && meta.log.length <= 5, `log length ${meta.log.length}`);
});

test('no operator line -> null, so no description is shown', () => {
  assert.strictEqual(showcaseMetaFromHandin('讀回全數通過\nUsed: n/a', ['shot.png']), null);
  assert.strictEqual(showcaseMetaFromHandin(`給操作員看：單 01MB2ZD8DQSEMD3KMD8AR3V1C6 已合併\nUsed: n/a`, ['shot.png']), null);
  assert.strictEqual(buildShowcaseSpec({ title: 't', seat: 's', updatedAt: '2026-12-30T00:00:00+08:00', handinText: 'Used: n/a', attachments: [] }), null);
});

test('integration: produced SHOWCASE.json passes the portal publisher gate', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'showcase-from-handin-'));
  fs.mkdirSync(path.join(dir, 'pages'));
  fs.writeFileSync(path.join(dir, 'pages', 'index.html'), '<h1>合併已上線，現在可以正常使用。</h1>');
  const spec = buildShowcaseSpec({
    title: '測試交件', seat: 'ns/courier/member', updatedAt: '2026-12-30T23:45:00+08:00',
    handinText: HANDIN, attachments: ['shot.png'],
  });
  assert.ok(spec);
  writeShowcaseSpec(dir, spec);
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'SHOWCASE.json'), 'utf8'));
  assert.strictEqual(onDisk.log[0], '合併已上線，現在可以正常使用。');
  assert.strictEqual(onDisk.images[0], 'shot.png');
  const portalDir = path.join(__dirname, '..', '..', 'bin', 'portal-standalone');
  const check = spawnSync('python3', ['-c', [
    'import json, sys',
    `sys.path.insert(0, ${JSON.stringify(portalDir)})`,
    'from portal.cli import _showcase_problems',
    `data = json.load(open(${JSON.stringify(path.join(dir, 'SHOWCASE.json'))}, encoding="utf-8"))`,
    'print(json.dumps(_showcase_problems(data), ensure_ascii=False))',
  ].join('\n')], { encoding: 'utf8' });
  assert.strictEqual(check.status, 0, check.stderr);
  assert.deepStrictEqual(JSON.parse(check.stdout.trim()), []);
});

const { refreshShowcaseFromHandin } = require('./showcase-from-handin');

test('refresh: valid line + image updates the page, stale description gone', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'showcase-refresh-'));
  fs.writeFileSync(path.join(dir, 'SHOWCASE.json'), JSON.stringify({
    seat: 'ns/courier/member', title: 't', updated_at: '2026-12-30T00:00:00+08:00',
    log: ['舊描述：上次的句子', '其餘一', '其餘二'], images: ['old.png'],
  }));
  const out = refreshShowcaseFromHandin({
    dir, result: { handin_text: HANDIN }, attachments: ['shot.png'],
    meta: { title: 't', seat: 'ns/courier/member', updatedAt: '2026-12-30T23:45:00+08:00' },
  });
  assert.strictEqual(out.written, true);
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'SHOWCASE.json'), 'utf8'));
  assert.strictEqual(onDisk.log[0], '合併已上線，現在可以正常使用。');
  assert.strictEqual(onDisk.images[0], 'shot.png');
  assert.ok(!JSON.stringify(onDisk).includes('舊描述'));
});

test('refresh: no valid line removes the stale description and does not invent one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'showcase-refresh-'));
  fs.writeFileSync(path.join(dir, 'SHOWCASE.json'), JSON.stringify({
    seat: 'ns/courier/member', title: 't', updated_at: '2026-12-30T00:00:00+08:00',
    log: ['舊描述：上次的句子', '其餘一', '其餘二'], images: ['old.png'],
  }));
  const out = refreshShowcaseFromHandin({
    dir, result: { handin_text: '讀回通過\nUsed: n/a' }, attachments: [],
    meta: { title: 't', seat: 'ns/courier/member', updatedAt: '2026-12-30T23:45:00+08:00' },
  });
  assert.strictEqual(out.cleared, true);
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'SHOWCASE.json'), 'utf8'));
  assert.ok(!onDisk.log.includes('舊描述：上次的句子'), JSON.stringify(onDisk.log));
  assert.deepStrictEqual(onDisk.log, ['其餘一', '其餘二']);
  // No existing file: nothing to clear, never throws.
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'showcase-refresh-'));
  assert.deepStrictEqual(refreshShowcaseFromHandin({
    dir: empty, result: { handin_text: 'Used: n/a' }, attachments: [], meta: { title: 't', seat: 's', updatedAt: '2026-12-30T23:45:00+08:00' },
  }), { written: false, cleared: false });
});
