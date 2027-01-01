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
const { mkTestTmp } = require('./test-tmp');
const { spawnSync } = require('child_process');

const { showcaseMetaFromHandin, buildShowcaseSpec, writeShowcaseSpec, projectNameForRepo } = require('./showcase-from-handin');

const HANDIN = '讀回全數通過\n給操作員看：合併已上線，現在可以正常使用。\nUsed: 已在線上確認';

test('hand-in with operator line + attachments -> log[0] is the sentence, images[0] is the first image', () => {
  const meta = showcaseMetaFromHandin(HANDIN, ['notes.txt', 'shot.png', 'cover.jpg']);
  assert.strictEqual(meta.log[0], '合併已上線，現在可以正常使用。');
  assert.strictEqual(meta.images[0], 'shot.png');
  assert.deepStrictEqual(meta.images, ['shot.png', 'cover.jpg']);
  assert.ok(meta.log.length >= 3 && meta.log.length <= 5, `log length ${meta.log.length}`);
});

test('address-shaped seat is written as the project name, never the full address', () => {
  const withRepo = buildShowcaseSpec({
    title: 't', seat: 'ns/courier/member', updatedAt: '2026-12-30T23:45:00+08:00',
    handinText: HANDIN, attachments: [], repo: path.join(path.sep, 'srv', 'autopilot'),
  });
  assert.strictEqual(withRepo.seat, 'autopilot');
  const noRepo = buildShowcaseSpec({
    title: 't', seat: 'ns/courier/member', updatedAt: '2026-12-30T23:45:00+08:00',
    handinText: HANDIN, attachments: [],
  });
  assert.strictEqual(noRepo.seat, '');
  const plain = buildShowcaseSpec({
    title: 't', seat: 'autopilot', updatedAt: '2026-12-30T23:45:00+08:00',
    handinText: HANDIN, attachments: [],
  });
  assert.strictEqual(plain.seat, 'autopilot');
  assert.strictEqual(projectNameForRepo(''), null);
  assert.strictEqual(projectNameForRepo(path.join(path.sep, 'srv', 'fleet')), 'fleet');
  // A worktree's top-level basename is the worktree directory; the remote
  // repo name still wins.
  const repoDir = mkTestTmp('showcase-project-name-');
  const sub = path.join(repoDir, 'wt-weird-name');
  fs.mkdirSync(sub, { recursive: true });
  spawnSync('git', ['init', '-q', sub], { encoding: 'utf8' });
  spawnSync('git', ['-C', sub, 'remote', 'add', 'origin', 'git@example.com:cookys/autopilot.git'], { encoding: 'utf8' });
  assert.strictEqual(projectNameForRepo(sub), 'autopilot');
});
test('no operator line -> null, so no description is shown', () => {
  assert.strictEqual(showcaseMetaFromHandin('讀回全數通過\nUsed: n/a', ['shot.png']), null);
  assert.strictEqual(showcaseMetaFromHandin(`給操作員看：單 01MB2ZD8DQSEMD3KMD8AR3V1C6 已合併\nUsed: n/a`, ['shot.png']), null);
  assert.strictEqual(buildShowcaseSpec({ title: 't', seat: 's', updatedAt: '2026-12-30T00:00:00+08:00', handinText: 'Used: n/a', attachments: [] }), null);
});

test('integration: produced SHOWCASE.json passes the portal publisher gate', () => {
  const dir = mkTestTmp('showcase-from-handin-');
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

const { refreshShowcaseFromHandin, publishShowcaseDir } = require('./showcase-from-handin');

test('refresh: valid line + image updates the page, stale description gone', () => {
  const dir = mkTestTmp('showcase-refresh-');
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
  const dir = mkTestTmp('showcase-refresh-');
  fs.writeFileSync(path.join(dir, 'SHOWCASE.json'), JSON.stringify({
    seat: 'ns/courier/member', title: 't', updated_at: '2026-12-30T00:00:00+08:00',
    log: ['舊描述：上次的句子', '其餘一', '其餘二'], images: ['old.png'],
  }));
  fs.writeFileSync(path.join(dir, 'operator-line.json'), JSON.stringify({ sentence: '舊描述：上次的句子' }));
  const out = refreshShowcaseFromHandin({
    dir, result: { handin_text: '讀回通過\nUsed: n/a\n附：截圖已附' }, attachments: [],
    meta: { title: 't', seat: 'ns/courier/member', updatedAt: '2026-12-30T23:45:00+08:00' },
  });
  assert.strictEqual(out.cleared, true);
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'SHOWCASE.json'), 'utf8'));
  assert.ok(!onDisk.log.includes('舊描述：上次的句子'), JSON.stringify(onDisk.log));
  assert.deepStrictEqual(onDisk.log, ['讀回通過', 'Used: n/a', '附：截圖已附']);
  // No existing file: nothing to clear, never throws.
  const empty = mkTestTmp('showcase-refresh-');
  assert.deepStrictEqual(refreshShowcaseFromHandin({
    dir: empty, result: { handin_text: 'Used: n/a' }, attachments: [], meta: { title: 't', seat: 's', updatedAt: '2026-12-30T23:45:00+08:00' },
  }), { written: false, cleared: false });
});

test('refresh clear is idempotent: only a description we wrote is removed, twice in a row', () => {
  const dir = mkTestTmp('showcase-refresh-');
  refreshShowcaseFromHandin({
    dir, result: { handin_text: HANDIN }, attachments: [],
    meta: { title: 't', seat: 'ns/courier/member', updatedAt: '2026-12-30T23:45:00+08:00' },
  });
  const first = refreshShowcaseFromHandin({
    dir, result: { handin_text: '讀回通過\nUsed: n/a\n附：截圖已附' }, attachments: [],
    meta: { title: 't', seat: 'ns/courier/member', updatedAt: '2026-12-30T23:46:00+08:00' },
  });
  assert.strictEqual(first.cleared, true);
  const afterFirst = JSON.parse(fs.readFileSync(path.join(dir, 'SHOWCASE.json'), 'utf8'));
  const second = refreshShowcaseFromHandin({
    dir, result: { handin_text: '讀回通過\nUsed: n/a\n附：截圖已附' }, attachments: [],
    meta: { title: 't', seat: 'ns/courier/member', updatedAt: '2026-12-30T23:47:00+08:00' },
  });
  assert.deepStrictEqual(second, { written: false, cleared: false });
  const afterSecond = JSON.parse(fs.readFileSync(path.join(dir, 'SHOWCASE.json'), 'utf8'));
  assert.deepStrictEqual(afterSecond.log, afterFirst.log, 'second clear must not delete unrelated log entries');
});

test('refresh clear never touches a first log entry it did not write', () => {
  const dir = mkTestTmp('showcase-refresh-');
  fs.writeFileSync(path.join(dir, 'SHOWCASE.json'), JSON.stringify({
    seat: 'ns/courier/member', title: 't', updated_at: '2026-12-30T00:00:00+08:00',
    log: ['人手寫的第一條', '其餘一', '其餘二'], images: [],
  }));
  const out = refreshShowcaseFromHandin({
    dir, result: { handin_text: '讀回通過\nUsed: n/a\n附：截圖已附' }, attachments: [],
    meta: { title: 't', seat: 'ns/courier/member', updatedAt: '2026-12-30T23:45:00+08:00' },
  });
  assert.deepStrictEqual(out, { written: false, cleared: false });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'SHOWCASE.json'), 'utf8')).log,
    ['人手寫的第一條', '其餘一', '其餘二']);
});

test('refresh clear reports write failure instead of silently keeping the stale description', () => {
  const dir = mkTestTmp('showcase-refresh-');
  refreshShowcaseFromHandin({
    dir, result: { handin_text: HANDIN }, attachments: [],
    meta: { title: 't', seat: 'ns/courier/member', updatedAt: '2026-12-30T23:45:00+08:00' },
  });
  const file = path.join(dir, 'SHOWCASE.json');
  fs.chmodSync(file, 0o444);
  try {
    const out = refreshShowcaseFromHandin({
      dir, result: { handin_text: '讀回通過\nUsed: n/a\n附：截圖已附' }, attachments: [],
      meta: { title: 't', seat: 'ns/courier/member', updatedAt: '2026-12-30T23:46:00+08:00' },
    });
    assert.strictEqual(out.cleared, false);
    assert.strictEqual(out.clear_failed, true, JSON.stringify(out));
  } finally {
    fs.chmodSync(file, 0o644);
  }
});

test('refresh clear keeps the marker when the target file is not writable, so a retry can clear', () => {
  const dir = mkTestTmp('showcase-refresh-');
  refreshShowcaseFromHandin({
    dir, result: { handin_text: HANDIN }, attachments: [],
    meta: { title: 't', seat: 'ns/courier/member', updatedAt: '2026-12-30T23:45:00+08:00' },
  });
  const file = path.join(dir, 'SHOWCASE.json');
  const before = fs.readFileSync(file, 'utf8');
  fs.chmodSync(file, 0o444);
  try {
    const out = refreshShowcaseFromHandin({
      dir, result: { handin_text: '讀回通過\nUsed: n/a\n附：截圖已附' }, attachments: [],
      meta: { title: 't', seat: 'ns/courier/member', updatedAt: '2026-12-30T23:46:00+08:00' },
    });
    assert.strictEqual(out.clear_failed, true, JSON.stringify(out));
    assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
    assert.ok(fs.existsSync(path.join(dir, 'operator-line.json')), 'marker must survive a failed clear');
  } finally {
    fs.chmodSync(file, 0o644);
  }
  // Retry after restoring writability clears the stale entry.
  const out = refreshShowcaseFromHandin({
    dir, result: { handin_text: '讀回通過\nUsed: n/a\n附：截圖已附' }, attachments: [],
    meta: { title: 't', seat: 'ns/courier/member', updatedAt: '2026-12-30T23:47:00+08:00' },
  });
  assert.strictEqual(out.cleared, true, JSON.stringify(out));
  assert.ok(!fs.existsSync(path.join(dir, 'operator-line.json')));
});

test('refresh clear preserves the original file permissions', () => {
  const dir = mkTestTmp('showcase-refresh-');
  refreshShowcaseFromHandin({
    dir, result: { handin_text: HANDIN }, attachments: [],
    meta: { title: 't', seat: 'ns/courier/member', updatedAt: '2026-12-30T23:45:00+08:00' },
  });
  const file = path.join(dir, 'SHOWCASE.json');
  fs.chmodSync(file, 0o600);
  const out = refreshShowcaseFromHandin({
    dir, result: { handin_text: '讀回通過\nUsed: n/a\n附：截圖已附' }, attachments: [],
    meta: { title: 't', seat: 'ns/courier/member', updatedAt: '2026-12-30T23:46:00+08:00' },
  });
  assert.strictEqual(out.cleared, true, JSON.stringify(out));
  assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
  assert.ok(!fs.existsSync(path.join(dir, 'operator-line.json')));
  assert.ok(!fs.readdirSync(dir).some((n) => n.endsWith('.bak-' + process.pid) || n.includes('.tmp-')),
    'no temp or marker-backup residue');
});

test('publishShowcaseDir resolves a relative dir to absolute before setting cwd', () => {
  const parent = mkTestTmp('showcase-rel-');
  fs.mkdirSync(path.join(parent, 'demo'));
  const record = path.join(parent, 'argv.txt');
  const pub = path.join(parent, 'fake-pub');
  fs.writeFileSync(pub, ['#!/bin/sh', `printf '%s' "$1" > ${JSON.stringify(record)}`, 'echo "published /open/0123456789abcdef0123456789abcdef"', ''].join('\n'), { mode: 0o755 });
  const prev = process.cwd();
  try {
    process.chdir(parent);
    const out = publishShowcaseDir('demo', { SHOWCASE_PUBLISH_BIN: pub });
    assert.strictEqual(out.status, 'published', JSON.stringify(out));
    assert.strictEqual(fs.readFileSync(record, 'utf8'), path.join(parent, 'demo'));
  } finally {
    process.chdir(prev);
  }
});

test('refresh clear reports failure when the sidecar marker cannot be removed, file untouched', () => {
  const dir = mkTestTmp('showcase-refresh-');
  refreshShowcaseFromHandin({
    dir, result: { handin_text: HANDIN }, attachments: [],
    meta: { title: 't', seat: 'ns/courier/member', updatedAt: '2026-12-30T23:45:00+08:00' },
  });
  const before = fs.readFileSync(path.join(dir, 'SHOWCASE.json'), 'utf8');
  fs.chmodSync(dir, 0o555); // marker cannot be deleted from a read-only dir
  try {
    const out = refreshShowcaseFromHandin({
      dir, result: { handin_text: '讀回通過\nUsed: n/a\n附：截圖已附' }, attachments: [],
      meta: { title: 't', seat: 'ns/courier/member', updatedAt: '2026-12-30T23:46:00+08:00' },
    });
    assert.strictEqual(out.cleared, false);
    assert.strictEqual(out.clear_failed, true, JSON.stringify(out));
    assert.strictEqual(fs.readFileSync(path.join(dir, 'SHOWCASE.json'), 'utf8'), before,
      'a failed marker removal must not leave a shifted file with the marker still present');
  } finally {
    fs.chmodSync(dir, 0o755);
  }
});

test('refresh: a hand-in with only an operator line is not written (log would be < 3)', () => {
  const dir = mkTestTmp('showcase-refresh-');
  const out = refreshShowcaseFromHandin({
    dir, result: { handin_text: '給操作員看：頁面已上線' }, attachments: [],
    meta: { title: 't', seat: 'ns/courier/member', updatedAt: '2026-12-30T23:45:00+08:00' },
  });
  assert.strictEqual(out.written, false, JSON.stringify(out));
  assert.ok(!fs.existsSync(path.join(dir, 'SHOWCASE.json')), 'an unpublishable log must not be written');
});

test('refresh clear with a 2-line hand-in fails and keeps the marker for a fuller retry', () => {
  const dir = mkTestTmp('showcase-refresh-');
  refreshShowcaseFromHandin({
    dir, result: { handin_text: HANDIN }, attachments: [],
    meta: { title: 't', seat: 'ns/courier/member', updatedAt: '2026-12-30T23:45:00+08:00' },
  });
  const before = fs.readFileSync(path.join(dir, 'SHOWCASE.json'), 'utf8');
  assert.strictEqual(JSON.parse(before).log.length, 3);
  const out = refreshShowcaseFromHandin({
    dir, result: { handin_text: '讀回通過\nUsed: n/a' }, attachments: [],
    meta: { title: 't', seat: 'ns/courier/member', updatedAt: '2026-12-30T23:46:00+08:00' },
  });
  assert.strictEqual(out.cleared, false, JSON.stringify(out));
  assert.strictEqual(out.clear_failed, true, JSON.stringify(out));
  assert.strictEqual(out.clear_skipped, 'log_too_short', JSON.stringify(out));
  assert.strictEqual(fs.readFileSync(path.join(dir, 'SHOWCASE.json'), 'utf8'), before);
  assert.ok(fs.existsSync(path.join(dir, 'operator-line.json')), 'marker must survive a failed clear');
  // A fuller hand-in retries the clear successfully.
  const retry = refreshShowcaseFromHandin({
    dir, result: { handin_text: '讀回通過\nUsed: n/a\n附：截圖已附' }, attachments: [],
    meta: { title: 't', seat: 'ns/courier/member', updatedAt: '2026-12-30T23:47:00+08:00' },
  });
  assert.strictEqual(retry.cleared, true, JSON.stringify(retry));
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'SHOWCASE.json'), 'utf8')).log,
    ['讀回通過', 'Used: n/a', '附：截圖已附']);
});

test('refresh clear rebuilds the log from the current hand-in, not the old tail', () => {
  const dir = mkTestTmp('showcase-refresh-');
  refreshShowcaseFromHandin({
    dir, result: { handin_text: '讀回全數通過\n給操作員看：合併已上線，現在可以正常使用。\nUsed: 已在線上確認\n備註：附圖為截圖' }, attachments: [],
    meta: { title: 't', seat: 'ns/courier/member', updatedAt: '2026-12-30T23:45:00+08:00' },
  });
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'SHOWCASE.json'), 'utf8')).log.length, 4);
  const out = refreshShowcaseFromHandin({
    dir, result: { handin_text: '讀回通過\nUsed: n/a\n附：截圖已附' }, attachments: [],
    meta: { title: 't', seat: 'ns/courier/member', updatedAt: '2026-12-30T23:46:00+08:00' },
  });
  assert.strictEqual(out.cleared, true, JSON.stringify(out));
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'SHOWCASE.json'), 'utf8')).log,
    ['讀回通過', 'Used: n/a', '附：截圖已附']);
});

test('refresh aborts the rewrite when the existing spec cannot be parsed, instead of dropping its fields', () => {
  const dir = mkTestTmp('showcase-refresh-');
  const file = path.join(dir, 'SHOWCASE.json');
  // Unparsable content is a deterministic read failure under any uid
  // (a chmod-based unreadable file is still readable by root).
  fs.writeFileSync(file, '{"visibility": "allowlist", ', 'utf8');
  const out = refreshShowcaseFromHandin({
    dir, result: { handin_text: HANDIN }, attachments: ['shot.png'],
    meta: { title: 't', seat: 'ns/courier/member', updatedAt: '2026-12-30T23:45:00+08:00' },
  });
  assert.strictEqual(out.written, false, JSON.stringify(out));
  assert.strictEqual(out.preserve_failed, true, JSON.stringify(out));
  assert.ok(!fs.existsSync(path.join(dir, 'operator-line.json')), 'sidecar must not be written on an aborted rewrite');
  assert.strictEqual(fs.readFileSync(file, 'utf8'), '{"visibility": "allowlist", ', 'existing file must survive untouched');
});

test('refresh preserves hand-maintained entry, links and visibility on rewrite', () => {
  const dir = mkTestTmp('showcase-refresh-');
  const file = path.join(dir, 'SHOWCASE.json');
  fs.writeFileSync(file, JSON.stringify({
    seat: 'old', title: 'old', updated_at: '2026-12-29T00:00:00+08:00',
    log: ['舊說明', '舊一', '舊二'], images: [], entry: 'index.html',
    links: [{ title: '文件', url: 'https://example.test/doc' }], visibility: 'allowlist',
  }, null, 2) + '\n', 'utf8');
  const out = refreshShowcaseFromHandin({
    dir, result: { handin_text: HANDIN }, attachments: ['shot.png'],
    meta: { title: 't', seat: 'ns/courier/member', updatedAt: '2026-12-30T23:45:00+08:00' },
  });
  assert.strictEqual(out.written, true, JSON.stringify(out));
  const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.strictEqual(onDisk.log[0], '合併已上線，現在可以正常使用。');
  assert.strictEqual(onDisk.entry, 'index.html');
  assert.deepStrictEqual(onDisk.links, [{ title: '文件', url: 'https://example.test/doc' }]);
  assert.strictEqual(onDisk.visibility, 'allowlist');
});
