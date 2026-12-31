'use strict';

// node --test scripts/showcase-handin.test.js
// Publisher, portal `list` and fleet are all fake executables; HOME and the
// state/copy directories live under a temp dir per test.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const { saveCopy, seatKey } = require('./lib/showcase-seat-copy');

const HANDIN = path.join(__dirname, 'showcase-handin.js');
const ADDR = 'ns/courier/member';

function writeExe(file, body) {
  fs.writeFileSync(file, body, { mode: 0o755 });
  return file;
}

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'showcase-handin-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin'); fs.mkdirSync(bin);
  const pub = writeExe(path.join(bin, 'publisher-ok'), [
    '#!/bin/sh',
    `d="$PUBLISH_RECORD_DIR"; mkdir -p "$d"; cp -r "$1" "$d/published"; echo 'published /open/0123456789abcdef0123456789abcdef'`,
    '',
  ].join('\n'));
  const pubFail = writeExe(path.join(bin, 'publisher-fail'), '#!/bin/sh\necho boom-err >&2\nexit 3\n');
  const portal = writeExe(path.join(bin, 'portal'), [
    '#!/bin/sh',
    'case "$PORTAL_MODE" in',
    '  fail) exit 1 ;;',
    '  has) echo "$PORTAL_SEATKEY" ;;',
    '  *) echo "[]" ;;',
    'esac',
    '',
  ].join('\n'));
  const fleet = writeExe(path.join(bin, 'fleet'), [
    '#!/bin/sh',
    `printf '%s|' "$@" >> "$FLEET_LOG"; printf '\\n' >> "$FLEET_LOG"`,
    '',
  ].join('\n'));
  const env = {
    ...process.env,
    HOME: root,
    XDG_STATE_HOME: path.join(root, 'state'),
    AUTOPILOT_SHOWCASE_COPY_DIR: path.join(root, 'copy'),
    FLEET_ADDRESS: ADDR,
    SHOWCASE_PUBLISH_BIN: pub,
    SHOWCASE_PORTAL_BIN: portal,
    FLEET_BIN: fleet,
    PUBLISH_RECORD_DIR: path.join(root, 'record'),
    FLEET_LOG: path.join(root, 'fleet.log'),
    PORTAL_MODE: 'empty',
    PORTAL_SEATKEY: seatKey(ADDR),
  };
  return { root, env, pub, pubFail, fleet };
}

function runHandin(env, input) {
  return spawnSync('node', [HANDIN], { input: JSON.stringify(input), encoding: 'utf8', env });
}

function publishedShowcase(env) {
  const dir = path.join(env.PUBLISH_RECORD_DIR, 'published');
  return JSON.parse(fs.readFileSync(path.join(dir, 'SHOWCASE.json'), 'utf8'));
}

function makeSourceCopy(t, env) {
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'showcase-src-'));
  t.after(() => fs.rmSync(src, { recursive: true, force: true }));
  fs.mkdirSync(path.join(src, 'pages'), { recursive: true });
  fs.writeFileSync(path.join(src, 'pages', 'index.html'), '<h1>手寫主頁內容</h1>');
  fs.writeFileSync(path.join(src, 'SHOWCASE.json'), JSON.stringify({
    seat: 'old', title: '手寫標題', updated_at: '2026-12-30T00:00:00+08:00',
    log: ['舊說明', '舊一', '舊二'], images: [], entry: 'pages/index.html',
  }, null, 2));
  assert.strictEqual(saveCopy(src, ADDR, env).saved, true);
  return src;
}

test('no operator line: skipped, nothing published, exit 0', (t) => {
  const { env } = setup(t);
  const r = runHandin(env, { task_id: 'T1', text: '讀回通過\nUsed: n/a', attachments: [] });
  assert.strictEqual(r.status, 0);
  assert.match(r.stdout, /skipped no_operator_line/);
  assert.ok(!fs.existsSync(env.PUBLISH_RECORD_DIR));
  assert.ok(!fs.existsSync(env.FLEET_LOG));
});

test('with copy: keeps title, entry and hand-written page; log[0] is the sentence; copy updated', (t) => {
  const { env } = setup(t);
  makeSourceCopy(t, env);
  const r = runHandin(env, {
    task_id: 'T2',
    text: '給操作員看：已完成上線，可以使用。\n讀回通過\n第二行說明',
    attachments: [],
  });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  const spec = publishedShowcase(env);
  assert.strictEqual(spec.title, '手寫標題');
  assert.strictEqual(spec.entry, 'pages/index.html');
  assert.strictEqual(spec.log[0], '已完成上線，可以使用。');
  assert.strictEqual(fs.readFileSync(path.join(env.PUBLISH_RECORD_DIR, 'published', 'pages', 'index.html'), 'utf8'),
    '<h1>手寫主頁內容</h1>');
  const copy = JSON.parse(fs.readFileSync(path.join(env.AUTOPILOT_SHOWCASE_COPY_DIR, seatKey(ADDR), 'SHOWCASE.json'), 'utf8'));
  assert.strictEqual(copy.log[0], '已完成上線，可以使用。');
  assert.match(fs.readFileSync(env.FLEET_LOG, 'utf8'), /\[showcase\] 已更新：/);
});

test('no copy and list shows this seat: skipped existing_page_no_copy, nothing published', (t) => {
  const { env } = setup(t);
  env.PORTAL_MODE = 'has';
  const r = runHandin(env, { task_id: 'T3', text: '給操作員看：已完成上線。\n讀回通過\n第二行', attachments: [] });
  assert.strictEqual(r.status, 0);
  assert.match(r.stdout, /skipped existing_page_no_copy/);
  assert.ok(!fs.existsSync(env.PUBLISH_RECORD_DIR));
});

test('no copy and list fails: skipped list_failed, nothing published', (t) => {
  const { env } = setup(t);
  env.PORTAL_MODE = 'fail';
  const r = runHandin(env, { task_id: 'T4', text: '給操作員看：已完成上線。\n讀回通過\n第二行', attachments: [] });
  assert.strictEqual(r.status, 0);
  assert.match(r.stdout, /skipped list_failed/);
  assert.ok(!fs.existsSync(env.PUBLISH_RECORD_DIR));
});

test('no copy and list has no seat: builds a new page, publishes, escapes the sentence', (t) => {
  const { env } = setup(t);
  const r = runHandin(env, {
    task_id: 'T5',
    text: '給操作員看：已完成 <script>alert(1)</script> 上線。',
    attachments: [],
  });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  const html = fs.readFileSync(path.join(env.PUBLISH_RECORD_DIR, 'published', 'pages', 'index.html'), 'utf8');
  assert.ok(html.includes('&lt;script&gt;'), html);
  assert.ok(!html.includes('<script>alert'), html);
  const spec = publishedShowcase(env);
  assert.strictEqual(spec.title, '交件成果');
  assert.ok(spec.log.length >= 3, JSON.stringify(spec.log));
});

test('publish failure: copy unchanged, failure comment on the task, exit 0', (t) => {
  const { env, pubFail } = setup(t);
  makeSourceCopy(t, env);
  const before = fs.readFileSync(path.join(env.AUTOPILOT_SHOWCASE_COPY_DIR, seatKey(ADDR), 'SHOWCASE.json'), 'utf8');
  env.SHOWCASE_PUBLISH_BIN = pubFail;
  const r = runHandin(env, { task_id: 'T6', text: '給操作員看：已完成上線。\n讀回通過\n第二行', attachments: [] });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.strictEqual(fs.readFileSync(path.join(env.AUTOPILOT_SHOWCASE_COPY_DIR, seatKey(ADDR), 'SHOWCASE.json'), 'utf8'), before);
  assert.match(fs.readFileSync(env.FLEET_LOG, 'utf8'), /\[showcase\] 更新失敗：boom-err/);
});

test('image attachments are copied into handin/ and images[0] is it; non-images are skipped', (t) => {
  const { env } = setup(t);
  const shot = path.join(env.HOME, 'shot.png');
  fs.writeFileSync(shot, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const txt = path.join(env.HOME, 'notes.txt');
  fs.writeFileSync(txt, 'hello');
  const r = runHandin(env, {
    task_id: 'T7',
    text: '給操作員看：已完成上線。\n讀回通過\n第二行',
    attachments: [txt, 'shot.png', shot],
  });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.ok(fs.existsSync(path.join(env.PUBLISH_RECORD_DIR, 'published', 'handin', '0.png')));
  assert.ok(!fs.existsSync(path.join(env.PUBLISH_RECORD_DIR, 'published', 'handin', '1.png')));
  assert.strictEqual(publishedShowcase(env).images[0], 'handin/0.png');
  const html = fs.readFileSync(path.join(env.PUBLISH_RECORD_DIR, 'published', 'pages', 'index.html'), 'utf8');
  assert.match(html, /<img src="\.\.\/handin\/0\.png"/);
  assert.ok(!/<img src="handin\//.test(html));
});
