#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { classifyFleetRead } = require('./lib/pm-readback.js');
const [action, ...args] = process.argv.slice(2);
const opts = {};
for (let i = 0; i < args.length; i += 2) opts[args[i]] = args[i + 1];
const card = opts['--card'];
if (!/^d-[0-9a-f]{8}$/.test(card || '') || !['grant', 'revoke'].includes(action)) {
  console.error('Invalid action or card'); process.exit(2);
}
const dir = path.join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), 'autopilot', 'card-exceptions');
const file = path.join(dir, `${card}.json`);
if (action === 'revoke') {
  try { fs.unlinkSync(file); } catch (e) { if (e.code !== 'ENOENT') throw e; }
} else {
  const answer = opts['--answer']; const sha = opts['--content-sha256']; const mode = opts['--mode'];
  const expires = opts['--expires-at'];
  // copy (read-only copy of own-home items, e.g. settings.json,plugins,skills,CLAUDE.md): --items a,b --dest /abs/dir --expires-at (max 7 days).
  const credName = /credential|token|secret|passw(?:or)?d|api[-_]?key|oauth|auth\.json|\.netrc|\.pem$|\.key$|id_(?:rsa|dsa|ecdsa|ed25519)/i;
  const items = mode === 'copy' ? String(opts['--items'] || '').split(',') : [];
  const dest = opts['--dest'];
  // edit (read and write of exact absolute files, e.g. a global rules file): --files /abs/a,/abs/b --expires-at (max 24 h).
  const files = mode === 'edit' ? String(opts['--files'] || '').split(',') : [];
  const editOk = mode !== 'edit' || (files.length > 0 && files.every((f) => path.isAbsolute(f) && !/[*?\[\]{}$`\\\0]/.test(f) &&
    f.split('/').slice(1).every((x) => x && x !== '.' && x !== '..') && !credName.test(path.basename(f))) && Date.parse(expires) <= Date.now() + 864e5);
  const itemsOk = items.length > 0 && items.every((i) => i && !i.startsWith('/') && !i.startsWith('~') && !/[*?\[\]{}$`\\\0]/.test(i) &&
    i.split('/').every((x) => x && x !== '.' && x !== '..' && !credName.test(x)));
  const copyOk = mode !== 'copy' || (itemsOk && typeof dest === 'string' && path.isAbsolute(dest) && !/(?:^|\/)\.claude(?:\/|$)/.test(path.normalize(dest)) &&
    Date.parse(expires) <= Date.now() + 7 * 864e5);
  if (!['usage', 'hooks-read', 'copy', 'edit', 'drift-md'].includes(mode) || (mode !== 'usage' && !(Date.parse(expires) > Date.now())) || !copyOk || !editOk || !answer || !/^[0-9a-f]{64}$/.test(sha || '')) {
    console.error('Invalid mode, answer, content SHA-256, (hooks-read/copy/drift-md) --expires-at, or (copy) --items/--dest, or (edit) --files'); process.exit(2);
  }
  const result = spawnSync(process.env.AUTOPILOT_FLEET_BIN || 'fleet', ['decision', 'verify', card, answer, '--content-sha256', sha], { encoding: 'utf8', timeout: 3000, maxBuffer: 1024 * 1024 });
  if (result.error || result.status === 3 || result.status === 4 || result.status !== 0) {
    const tail = String(result.stderr || '').trim().split('\n').pop() || '';
    const unknown = classifyFleetRead(result).kind === 'unknown';
    console.error(unknown
      ? `狀態未知：decision verify 讀失敗或截斷${result.status != null ? ` exit ${result.status}` : ''}${tail ? `（${tail}）` : ''}。補救：重跑 fleet decision verify。`
      : `Decision verification failed: ${tail || `exit ${result.status}`}`);
    process.exit(1);
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  fs.writeFileSync(file, JSON.stringify({ card, answer, content_sha256: sha, mode, verified_at: new Date().toISOString(), ...(mode === 'edit' ? { issued_at: new Date().toISOString() } : {}), ...(mode !== 'usage' ? { expires_at: new Date(expires).toISOString() } : {}), ...(mode === 'copy' ? { items, dest: path.normalize(dest) } : {}), ...(mode === 'edit' ? { files: files.map((f) => path.normalize(f)) } : {}) }), { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}
