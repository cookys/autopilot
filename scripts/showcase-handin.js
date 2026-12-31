'use strict';

// showcase-handin.js — refresh the seat's own showcase page from a hand-in.
//
// Invoked detached by hooks/waiting-on-remind.js when task_result done carries
// a 「給操作員看：」 line. Reads one JSON object from stdin:
//   {task_id, text, attachments}
// Seat address: FLEET_ADDRESS. Always exit 0 — a hand-in must never be
// affected by showcase work. Never overwrites a hand-written page that has
// no per-seat copy yet: with no copy, portal `list` is checked first and the
// seat is skipped when its page already exists.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const { firstValidOperatorLine, LINE_RE } = require('./lib/operator-line');
const { refreshShowcaseFromHandin, publishShowcaseDir } = require('./lib/showcase-from-handin');
const seatCopy = require('./lib/showcase-seat-copy');

const PACKAGE_ROOT = path.resolve(__dirname, '..');
const IMAGE_EXT_RE = /\.(png|jpe?g|webp)$/i;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_IMAGES = 4;
const PAD_LINES = ['這是交件時自動更新的說明', '完整交件在工作單上'];

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* ignore */ }
}

function copyTree(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    let st;
    try { st = fs.lstatSync(s); } catch { continue; }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) copyTree(s, d);
    else if (st.isFile()) { fs.mkdirSync(path.dirname(d), { recursive: true }); fs.copyFileSync(s, d); }
  }
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function acquireLock(root, key) {
  const lockDir = path.join(root, `.lock-${key}`);
  const deadline = Date.now() + 180 * 1000;
  for (;;) {
    try {
      fs.mkdirSync(lockDir);
      return lockDir;
    } catch (error) {
      if (!error || error.code !== 'EEXIST') return null;
      if (Date.now() >= deadline) return null;
      try {
        const age = Date.now() - fs.statSync(lockDir).mtimeMs;
        if (age > 10 * 60 * 1000) { fs.rmSync(lockDir, { recursive: true, force: true }); continue; }
      } catch (statError) {
        // Lock vanished between mkdir and stat: retry at once. Anything else (EACCES/EPERM) waits.
        if (statError && statError.code === 'ENOENT') continue;
      }
      sleepSync(1000);
    }
  }
}

function portalBin(env) {
  if (env.SHOWCASE_PORTAL_BIN) return env.SHOWCASE_PORTAL_BIN;
  return path.join(PACKAGE_ROOT, 'bin', 'portal-standalone', 'bin', 'portal');
}

function listExisting(env, key) {
  // {ok:true, has} | {ok:false}
  try {
    const r = spawnSync(portalBin(env), ['list', '--json'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000, env,
    });
    if (!r || r.error || r.status !== 0) return { ok: false };
    return { ok: true, has: `${r.stdout || ''}\n${r.stderr || ''}`.includes(key) };
  } catch {
    return { ok: false };
  }
}

function collectImages(attachments, workDir) {
  const picked = [];
  for (const item of Array.isArray(attachments) ? attachments : []) {
    if (picked.length >= MAX_IMAGES) break;
    if (typeof item !== 'string' || !path.isAbsolute(item)) continue;
    const m = IMAGE_EXT_RE.exec(item);
    if (!m) continue;
    let st;
    try { st = fs.lstatSync(item); } catch { continue; }
    if (!st.isFile() || st.size > MAX_IMAGE_BYTES) continue;
    const rel = `handin/${picked.length}.${m[1].toLowerCase()}`;
    fs.mkdirSync(path.join(workDir, 'handin'), { recursive: true });
    fs.copyFileSync(item, path.join(workDir, rel));
    picked.push(rel);
  }
  return picked;
}

function fleetComment(env, taskId, text) {
  if (!taskId) return;
  try {
    spawnSync(env.FLEET_BIN || 'fleet', ['task', 'comment', String(taskId), text], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000, env,
    });
  } catch { /* best effort */ }
}

function buildNewPage(workDir, sentence, images) {
  fs.mkdirSync(path.join(workDir, 'pages'), { recursive: true });
  // images are folder-root relative (handin/0.png); the page lives in pages/, so resolve from there.
  const imgs = images.map((rel) => `<img src="${escapeHtml(path.posix.relative('pages', rel))}" alt="">`).join('\n');
  fs.writeFileSync(path.join(workDir, 'pages', 'index.html'), [
    '<!DOCTYPE html>',
    '<html lang="zh-Hant"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<style>body{font-family:system-ui,sans-serif;max-width:42rem;margin:2rem auto;padding:0 1rem;line-height:1.7}img{max-width:100%;height:auto;display:block;margin:1rem 0}</style>',
    '</head><body>',
    `<h1>${escapeHtml(sentence)}</h1>`,
    imgs,
    '</body></html>',
    '',
  ].join('\n'), 'utf8');
}

function main() {
  let input;
  try { input = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { process.exit(0); }
  const env = process.env;
  const address = env.FLEET_ADDRESS;
  if (!address) { process.stdout.write('skipped no_address\n'); return; }
  const text = typeof input.text === 'string' ? input.text : (typeof input.content === 'string' ? input.content : '');
  const sentence = firstValidOperatorLine(text);
  if (sentence === null) { process.stdout.write('skipped no_operator_line\n'); return; }

  const root = seatCopy.copyRoot(env);
  const key = seatCopy.seatKey(address);
  let lockDir = null;
  try { fs.mkdirSync(root, { recursive: true, mode: 0o700 }); } catch { /* acquireLock reports failure */ }
  lockDir = acquireLock(root, key);
  if (!lockDir) { process.stdout.write('skipped locked\n'); return; }

  let workDir = null;
  try {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'showcase-handin-'));
    const existingCopy = seatCopy.copyDir(address, env);
    let title = '交件成果';
    let preservedImages = null;
    if (existingCopy) {
      copyTree(existingCopy, workDir);
      const spec = readJson(path.join(workDir, 'SHOWCASE.json'));
      if (spec && typeof spec.title === 'string' && spec.title) title = spec.title;
      if (spec && Array.isArray(spec.images)) preservedImages = spec.images;
    } else {
      const listed = listExisting(env, key);
      if (!listed.ok) { process.stdout.write('skipped list_failed\n'); return; }
      if (listed.has) { process.stdout.write('skipped existing_page_no_copy\n'); return; }
    }

    const images = collectImages(input.attachments, workDir);
    if (!existingCopy) buildNewPage(workDir, sentence, images);

    const restCount = text.split(/\r\n|\r|\n/).filter((l) => l.trim() && !LINE_RE.test(l)).length;
    const effectiveText = restCount < 2 ? `${text}\n${PAD_LINES.join('\n')}` : text;

    const out = refreshShowcaseFromHandin({
      dir: workDir,
      result: { handin_text: effectiveText },
      attachments: images,
      meta: { title, seat: address, updatedAt: new Date().toISOString() },
    });
    if (!out || out.written !== true) {
      process.stdout.write(`skipped ${out && out.error ? String(out.error).slice(0, 200) : 'not_written'}\n`);
      return;
    }
    if (images.length === 0 && preservedImages && preservedImages.length) {
      const spec = readJson(path.join(workDir, 'SHOWCASE.json'));
      if (spec) {
        spec.images = preservedImages;
        fs.writeFileSync(path.join(workDir, 'SHOWCASE.json'), `${JSON.stringify(spec, null, 2)}\n`, 'utf8');
      }
    }

    const published = publishShowcaseDir(workDir, env);
    if (published.status === 'published') {
      seatCopy.saveCopy(workDir, address, env);
      fleetComment(env, input.task_id, `[showcase] 已更新：${published.url || ''}`.trimEnd());
    } else {
      const detail = String((published && published.detail) || 'publish_failed').slice(0, 300);
      fleetComment(env, input.task_id, `[showcase] 更新失敗：${detail}`);
    }
  } catch (error) {
    try { process.stdout.write(`skipped ${String((error && error.message) || error).slice(0, 200)}\n`); } catch { /* ignore */ }
  } finally {
    if (workDir) { try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* ignore */ } }
    if (lockDir) { try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch { /* ignore */ } }
  }
}

if (require.main === module) {
  try { main(); } catch { /* never affect the hand-in */ }
  process.exit(0);
}

module.exports = { escapeHtml, buildNewPage, collectImages };
