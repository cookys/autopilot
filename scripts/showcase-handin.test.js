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

const { saveCopy, savedCopy, seatKey, lockPath } = require('./lib/showcase-seat-copy');

const WRAPPER = path.join(__dirname, '..', 'bin', 'showcase-publish');
const V1 = 1800000000.125;
const V2 = 1800000001.25;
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
    `d="$PUBLISH_RECORD_DIR"; mkdir -p "$d"; rm -rf "$d/published"; cp -r "$1" "$d/published"; echo '{"ok": true, "url": "https://p.invalid/open/0123456789abcdef0123456789abcdef", "expires_at": ${V2}}'`,
    '',
  ].join('\n'));
  const pubFail = writeExe(path.join(bin, 'publisher-fail'), '#!/bin/sh\necho boom-err >&2\nexit 3\n');
  const portal = writeExe(path.join(bin, 'portal'), [
    '#!/bin/sh',
    'case "$PORTAL_MODE" in',
    '  fail) exit 1 ;;',
    '  has) printf \'{"ok": true, "items": [{"id": "%s", "expires_at": %s}]}\\n\' "$PORTAL_SEATKEY" "$PORTAL_VERSION" ;;',
    '  junk) echo "try later" ;;',
    '  *) echo \'{"ok": true, "items": []}\' ;;',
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
    PORTAL_VERSION: String(V1),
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
  assert.strictEqual(saveCopy(src, ADDR, env, V1).saved, true);
  env.PORTAL_MODE = 'has';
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
  const names = fs.readdirSync(path.join(env.PUBLISH_RECORD_DIR, 'published', 'handin'));
  assert.strictEqual(names.length, 1);
  assert.match(names[0], /^auto-[0-9a-f]{32}\.png$/);
  assert.strictEqual(publishedShowcase(env).images[0], `handin/${names[0]}`);
  const html = fs.readFileSync(path.join(env.PUBLISH_RECORD_DIR, 'published', 'pages', 'index.html'), 'utf8');
  assert.ok(html.includes(`<img src="../handin/${names[0]}"`), html);
  assert.ok(!/<img src="handin\//.test(html));
});

const TEXT = '給操作員看：已完成上線。\n讀回通過\n第二行';

test('page published elsewhere since the copy was saved: skipped page_changed', (t) => {
  const { env } = setup(t);
  makeSourceCopy(t, env);
  env.PORTAL_VERSION = String(V2);
  const r = runHandin(env, { task_id: 'T8', text: TEXT, attachments: [] });
  assert.match(r.stdout, /skipped page_changed/);
  assert.ok(!fs.existsSync(env.PUBLISH_RECORD_DIR));
});

test('list exits 0 with something that is not a list: skipped list_failed', (t) => {
  const { env } = setup(t);
  env.PORTAL_MODE = 'junk';
  const r = runHandin(env, { task_id: 'T9', text: TEXT, attachments: [] });
  assert.match(r.stdout, /skipped list_failed/);
  assert.ok(!fs.existsSync(env.PUBLISH_RECORD_DIR));
});

test('list with a malformed page id: skipped list_failed', (t) => {
  const { env } = setup(t);
  env.PORTAL_MODE = 'has';
  env.PORTAL_SEATKEY = `${seatKey(ADDR)} `;
  const r = runHandin(env, { task_id: 'T16', text: TEXT, attachments: [] });
  assert.match(r.stdout, /skipped list_failed/);
  assert.ok(!fs.existsSync(env.PUBLISH_RECORD_DIR));
});

test('an image edited in place is not overwritten by its original', (t) => {
  const { root, env } = setup(t);
  const shot = path.join(root, 'shot.png');
  fs.writeFileSync(shot, 'one');
  runHandin(env, { task_id: 'T17', text: TEXT, attachments: [shot] });
  env.PORTAL_MODE = 'has';
  env.PORTAL_VERSION = String(V2);
  const [rel] = publishedShowcase(env).images;
  fs.writeFileSync(path.join(savedCopy(ADDR, env).path, rel), 'edited');
  runHandin(env, { task_id: 'T18', text: TEXT, attachments: [shot] });
  assert.strictEqual(fs.readFileSync(path.join(env.PUBLISH_RECORD_DIR, 'published', rel), 'utf8'), 'edited');
});

test('an image edited in place, and the page showing it, survive later hand-ins with other images', (t) => {
  const { root, env } = setup(t);
  const shot = path.join(root, 'shot.png');
  fs.writeFileSync(shot, 'one');
  runHandin(env, { task_id: 'T17', text: TEXT, attachments: [shot] });
  env.PORTAL_MODE = 'has';
  env.PORTAL_VERSION = String(V2);
  const [rel] = publishedShowcase(env).images;
  fs.writeFileSync(path.join(savedCopy(ADDR, env).path, rel), 'edited');
  fs.writeFileSync(shot, 'two');
  runHandin(env, { task_id: 'T18', text: TEXT, attachments: [shot] });
  env.PORTAL_VERSION = String(savedCopy(ADDR, env).version);
  fs.writeFileSync(shot, 'three');
  runHandin(env, { task_id: 'T19', text: TEXT, attachments: [shot] });
  assert.match(publishedShowcase(env).images[0], new RegExp(require('node:crypto').createHash('sha256').update('three').digest('hex').slice(0, 32)));
  const out = path.join(env.PUBLISH_RECORD_DIR, 'published');
  assert.strictEqual(fs.readFileSync(path.join(out, rel), 'utf8'), 'edited');
  assert.ok(fs.readFileSync(path.join(out, 'pages', 'index.html'), 'utf8').includes(path.basename(rel)));
});

test('a copy that cannot be replaced is no longer used', (t) => {
  const { root, env } = setup(t);
  makeSourceCopy(t, env);
  assert.ok(savedCopy(ADDR, env));
  assert.strictEqual(saveCopy(path.join(root, 'missing'), ADDR, env, V2).saved, false);
  assert.strictEqual(savedCopy(ADDR, env), null);
});

test('generated page is rebuilt by the next hand-in, but kept once edited', (t) => {
  const { env } = setup(t);
  const page = path.join(env.PUBLISH_RECORD_DIR, 'published', 'pages', 'index.html');
  runHandin(env, { task_id: 'T10', text: '給操作員看：第一次。\n一\n二', attachments: [] });
  assert.match(fs.readFileSync(page, 'utf8'), /<h1>第一次。<\/h1>/);
  env.PORTAL_MODE = 'has';
  env.PORTAL_VERSION = String(V2);
  runHandin(env, { task_id: 'T11', text: '給操作員看：第二次。\n一\n二', attachments: [] });
  assert.match(fs.readFileSync(page, 'utf8'), /<h1>第二次。<\/h1>/);
  const saved = path.join(savedCopy(ADDR, env).path, 'pages', 'index.html');
  fs.writeFileSync(saved, fs.readFileSync(saved, 'utf8').replace('第二次', '手改過'));
  runHandin(env, { task_id: 'T12', text: '給操作員看：第三次。\n一\n二', attachments: [] });
  assert.match(fs.readFileSync(page, 'utf8'), /<h1>手改過。<\/h1>/);
});

test('an attachment never replaces a hand-written page asset', (t) => {
  const { root, env } = setup(t);
  const src = makeSourceCopy(t, env);
  fs.mkdirSync(path.join(src, 'handin'));
  fs.writeFileSync(path.join(src, 'handin', '0.png'), 'page asset');
  assert.strictEqual(saveCopy(src, ADDR, env, V1).saved, true);
  const shot = path.join(root, 'shot.png');
  fs.writeFileSync(shot, 'attachment');
  runHandin(env, { task_id: 'T13', text: TEXT, attachments: [shot] });
  assert.strictEqual(fs.readFileSync(path.join(env.PUBLISH_RECORD_DIR, 'published', 'handin', '0.png'), 'utf8'), 'page asset');
});

test('a folder that cannot be read completely leaves no usable copy', (t) => {
  const { env } = setup(t);
  const src = makeSourceCopy(t, env);
  const real = fs.readdirSync;
  fs.readdirSync = (dir, ...rest) => {
    if (dir === path.join(src, 'pages')) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    return real(dir, ...rest);
  };
  try {
    assert.strictEqual(saveCopy(src, ADDR, env, V2).saved, false);
  } finally {
    fs.readdirSync = real;
  }
  assert.strictEqual(savedCopy(ADDR, env), null);
});

test('a new image replaces only the image an earlier hand-in added', (t) => {
  const { root, env } = setup(t);
  const shot = path.join(root, 'shot.png');
  fs.writeFileSync(shot, 'one');
  runHandin(env, { task_id: 'T14', text: TEXT, attachments: [shot] });
  env.PORTAL_MODE = 'has';
  env.PORTAL_VERSION = String(V2);
  const [first] = publishedShowcase(env).images;
  fs.writeFileSync(path.join(savedCopy(ADDR, env).path, 'handin', 'auto-logo.png'), 'mine');
  fs.writeFileSync(shot, 'two');
  runHandin(env, { task_id: 'T15', text: TEXT, attachments: [shot] });
  const names = fs.readdirSync(path.join(env.PUBLISH_RECORD_DIR, 'published', 'handin'));
  assert.ok(names.includes('auto-logo.png'));
  assert.ok(!names.includes(path.basename(first)));
  assert.strictEqual(names.length, 2);
});

function wrapperEnv(root, env, python) {
  writeExe(path.join(root, 'bin', 'python3'), python);
  return { ...env, PATH: `${path.join(root, 'bin')}:${process.env.PATH}` };
}

test('manual publish: output and exit code pass through, copy saved with its version, lock shared', (t) => {
  const { root, env } = setup(t);
  const src = makeSourceCopy(t, env);
  const e = wrapperEnv(root, env, [
    '#!/bin/sh',
    `flock -n "${lockPath(ADDR, env)}" true && echo free > "${root}/lock" || echo held > "${root}/lock"`,
    '[ -z "$FAKE_RC" ] || { echo no; exit "$FAKE_RC"; }',
    `echo '{"ok": true, "expires_at": ${V2}}'`,
    '',
  ].join('\n'));
  const ok = spawnSync(WRAPPER, [src], { encoding: 'utf8', env: e });
  assert.strictEqual(ok.status, 0, ok.stderr);
  assert.strictEqual(ok.stdout, `{"ok": true, "expires_at": ${V2}}\n`);
  assert.strictEqual(fs.readFileSync(path.join(root, 'lock'), 'utf8'), 'held\n');
  assert.strictEqual(savedCopy(ADDR, env).version, V2);
  const bad = spawnSync(WRAPPER, [src], { encoding: 'utf8', env: { ...e, FAKE_RC: '3' } });
  assert.strictEqual(bad.status, 3);
  assert.strictEqual(bad.stdout, 'no\n');
});
