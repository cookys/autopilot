'use strict';

// showcase-handin.js — refresh the seat's own showcase page from a hand-in.
//
// Invoked detached by hooks/waiting-on-remind.js when task_result done carries
// a 「給操作員看：」 line. Reads one JSON object from stdin:
//   {task_id, text, attachments}
// Seat address: FLEET_ADDRESS. Always exit 0 — a hand-in must never be
// affected by showcase work. Never overwrites a page it does not hold the
// current version of: portal `list` is always read first, and an existing page
// is refreshed only when its version equals the one saved with the per-seat
// copy. A page this script generated itself is rebuilt from each hand-in; one
// anybody edited keeps its content.

const crypto = require('crypto');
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
const AUTO_IMAGE_RE = /^handin\/auto-([0-9a-f]{32})\.(png|jpe?g|webp)$/;
const PAD_LINES = ['這是交件時自動更新的說明', '完整交件在工作單上'];

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function copyTree(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    const st = fs.lstatSync(s);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) copyTree(s, d);
    else if (st.isFile()) { fs.mkdirSync(path.dirname(d), { recursive: true }); fs.copyFileSync(s, d); }
  }
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

// Kernel lock on an open file: it is shared with bin/showcase-publish and drops
// by itself when this process ends, so there is no stale lock to clean up.
function acquireLock(address, env) {
  let fd = null;
  try {
    fd = fs.openSync(seatCopy.lockPath(address, env), 'a', 0o600);
    const r = spawnSync('flock', ['-w', '180', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] });
    if (r.status === 0) return fd;
  } catch { /* fall through */ }
  if (fd !== null) fs.closeSync(fd);
  return null;
}

function portalBin(env) {
  if (env.SHOWCASE_PORTAL_BIN) return env.SHOWCASE_PORTAL_BIN;
  return path.join(PACKAGE_ROOT, 'bin', 'portal-standalone', 'bin', 'portal');
}

function listExisting(env, key) {
  // {ok:true, item: <this seat's page> | null} | {ok:false}
  try {
    const r = spawnSync(portalBin(env), ['list', '--json'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000, env,
    });
    if (!r || r.error || r.status !== 0) return { ok: false };
    const body = JSON.parse(r.stdout);
    if (!body || body.ok !== true || !Array.isArray(body.items)) return { ok: false };
    if (!body.items.every((it) => it && typeof it.id === 'string' && /^[0-9a-f]{32}$/.test(it.id))) return { ok: false };
    return { ok: true, item: body.items.find((it) => it.id === key) || null };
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
    // Named by content, so it can only ever replace an identical file, never a page's own asset.
    let bytes;
    try { bytes = fs.readFileSync(item); } catch { continue; }
    const rel = `handin/auto-${sha256(bytes).slice(0, 32)}.${m[1].toLowerCase()}`;
    if (picked.includes(rel)) continue;
    fs.mkdirSync(path.join(workDir, 'handin'), { recursive: true });
    const dest = path.join(workDir, rel);
    // Same name but other bytes: someone edited that image in place. Keep theirs.
    if (fs.existsSync(dest) && !fs.readFileSync(dest).equals(bytes)) continue;
    fs.writeFileSync(dest, bytes);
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

const AUTO_MARK_RE = /<!-- autopilot-handin ([0-9a-f]{64}) -->\n$/;

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

// True when any image a hand-in added no longer matches its name: someone edited it in place.
// Reads the folder, not SHOWCASE.json, whose images list only names the latest attachments.
function hasEditedAutoImage(workDir) {
  const dir = path.join(workDir, 'handin');
  if (!fs.existsSync(dir)) return false;
  return fs.readdirSync(dir).some((name) => {
    const m = AUTO_IMAGE_RE.exec(`handin/${name}`);
    return Boolean(m) && sha256(fs.readFileSync(path.join(dir, name))).slice(0, 32) !== m[1];
  });
}

// True only for a page buildNewPage wrote that nobody has edited since.
function isGeneratedPage(file) {
  try {
    const html = fs.readFileSync(file, 'utf8');
    const m = AUTO_MARK_RE.exec(html);
    return Boolean(m) && sha256(html.slice(0, m.index)) === m[1];
  } catch {
    return false;
  }
}

function buildNewPage(workDir, sentence, images) {
  fs.mkdirSync(path.join(workDir, 'pages'), { recursive: true });
  // images are folder-root relative (handin/0.png); the page lives in pages/, so resolve from there.
  const imgs = images.map((rel) => `<img src="${escapeHtml(path.posix.relative('pages', rel))}" alt="">`).join('\n');
  const html = [
    '<!DOCTYPE html>',
    '<html lang="zh-Hant"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<style>body{font-family:system-ui,sans-serif;max-width:42rem;margin:2rem auto;padding:0 1rem;line-height:1.7}img{max-width:100%;height:auto;display:block;margin:1rem 0}</style>',
    '</head><body>',
    `<h1>${escapeHtml(sentence)}</h1>`,
    imgs,
    '</body></html>',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(workDir, 'pages', 'index.html'), `${html}<!-- autopilot-handin ${sha256(html)} -->\n`, 'utf8');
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

  const key = seatCopy.seatKey(address);
  const lockFd = acquireLock(address, env);
  if (lockFd === null) { process.stdout.write('skipped locked\n'); return; }

  let workDir = null;
  try {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'showcase-handin-'));
    const listed = listExisting(env, key);
    if (!listed.ok) { process.stdout.write('skipped list_failed\n'); return; }
    const copy = seatCopy.savedCopy(address, env);
    if (listed.item && !copy) { process.stdout.write('skipped existing_page_no_copy\n'); return; }
    if (listed.item && listed.item.expires_at !== copy.version) { process.stdout.write('skipped page_changed\n'); return; }

    let title = '交件成果';
    let preservedImages = null;
    let generated = true;
    if (copy) {
      copyTree(copy.path, workDir);
      const spec = readJson(path.join(workDir, 'SHOWCASE.json'));
      if (spec && typeof spec.title === 'string' && spec.title) title = spec.title;
      if (spec && Array.isArray(spec.images)) preservedImages = spec.images;
      generated = isGeneratedPage(path.join(workDir, 'pages', 'index.html'))
        && !hasEditedAutoImage(workDir);
    }

    const images = collectImages(input.attachments, workDir);
    if (generated) {
      const kept = (preservedImages || []).filter((rel) => typeof rel === 'string');
      buildNewPage(workDir, sentence, images.length ? images : kept);
      if (images.length) {
        // Drop only the images an earlier hand-in put there and the rebuilt page no longer shows.
        for (const rel of kept) {
          if (AUTO_IMAGE_RE.test(rel) && !images.includes(rel)) fs.rmSync(path.join(workDir, rel), { force: true });
        }
      }
    }

    const restCount = text.split(/\r\n|\r|\n/).filter((l) => l.trim() && !LINE_RE.test(l)).length;
    const effectiveText = restCount < 2 ? `${text}\n${PAD_LINES.join('\n')}` : text;

    const out = refreshShowcaseFromHandin({
      dir: workDir,
      result: { handin_text: effectiveText },
      attachments: images,
      meta: { title, seat: address, updatedAt: new Date().toISOString(), repo: PACKAGE_ROOT },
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

    const published = publishShowcaseDir(workDir, { ...env, SHOWCASE_LOCK_HELD: '1' });
    if (published.status === 'published') {
      seatCopy.saveCopy(workDir, address, env, published.version);
      fleetComment(env, input.task_id, `[showcase] 已更新：${published.url || ''}`.trimEnd());
    } else {
      const detail = String((published && published.detail) || 'publish_failed').slice(0, 300);
      fleetComment(env, input.task_id, `[showcase] 更新失敗：${detail}`);
    }
  } catch (error) {
    try { process.stdout.write(`skipped ${String((error && error.message) || error).slice(0, 200)}\n`); } catch { /* ignore */ }
  } finally {
    if (workDir) { try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* ignore */ } }
    try { fs.closeSync(lockFd); } catch { /* ignore */ }
  }
}

if (require.main === module) {
  try { main(); } catch { /* never affect the hand-in */ }
  process.exit(0);
}

module.exports = { escapeHtml, buildNewPage, collectImages };
