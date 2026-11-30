'use strict';
// Shared source runners for handoff profiles: every source has its own timeout and degrades to
// { status: 'unavailable', reason } instead of failing the handoff. Arrays are quota'd and carry a total.
const { spawnSync } = require('child_process');
const { bin } = require('../fleet-task.js');

const ID_RE = /\b[0-9A-HJKMNP-TV-Z]{26}\b/g;

function run(cmd, args, { timeoutMs, cwd, env }) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: timeoutMs, cwd, env, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 4 * 1024 * 1024 });
  if (r.error) return { ok: false, reason: r.error.code === 'ETIMEDOUT' ? `timeout ${timeoutMs}ms` : String(r.error.code || r.error.message) };
  if (r.status !== 0) return { ok: false, reason: `exit ${r.status}`, stdout: r.stdout || '' };
  return { ok: true, stdout: r.stdout || '' };
}

const fleet = (args, o) => run(bin(o.env), args, o);
const git = (args, o) => run('git', args, o);

// Cut a string to at most `max` UTF-8 bytes without splitting a character.
function clipBytes(s, max) {
  const str = String(s);
  if (Buffer.byteLength(str) <= max) return str;
  let out = '';
  for (const ch of str) { if (Buffer.byteLength(out + ch) > max - 3) break; out += ch; }
  return out + '...';
}

function quota(rows, limit, rowBytes = 140) {
  return { total: rows.length, shown: Math.min(rows.length, limit), rows: rows.slice(0, limit).map((r) => clipBytes(r.replace(/\s+/g, ' ').trim(), rowBytes)) };
}

// Split `fleet pm resume` text into { NAME: {count, rows} } by upper-case header lines ("NAME" or "NAME (n)").
function cutSections(out) {
  const secs = {};
  let cur = null;
  for (const line of String(out).split(/\r?\n/)) {
    const m = /^([A-Z][A-Z_]+)(?:\s*\((\d+)\))?(?=\s|$)/.exec(line);
    if (m && (m[2] !== undefined || line.trim() === m[1])) { cur = secs[m[1]] = { count: m[2] === undefined ? null : Number(m[2]), rows: [] }; continue; }
    if (m) { cur = secs[m[1]] = { count: null, rows: [line] }; continue; }
    if (cur && line.trim()) cur.rows.push(line);
  }
  return secs;
}

function gitSource(o) {
  const g = (a) => git(a, o);
  const br = g(['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!br.ok) return { status: 'unavailable', reason: br.reason };
  const head = g(['rev-parse', 'HEAD']);
  const dirty = g(['status', '--porcelain']);
  const ahead = g(['rev-list', '--count', '@{u}..HEAD']);
  const top = g(['rev-parse', '--show-toplevel']);
  const lines = dirty.ok ? dirty.stdout.split('\n').filter(Boolean).length : null;
  const partial = !(head.ok && dirty.ok); // no upstream is a state, not a failure: unpushed_commits stays null
  return {
    status: partial ? 'partial' : 'ok',
    ...(partial ? { reason: [head, dirty].filter((x) => !x.ok).map((x) => x.reason).join('; ') } : {}),
    branch: br.stdout.trim(), head: head.ok ? head.stdout.trim().slice(0, 16) : null,
    dirty_files: lines, unpushed_commits: ahead.ok ? Number(ahead.stdout.trim()) : null,
    worktree: top.ok ? top.stdout.trim() : null,
  };
}

module.exports = { run, fleet, git, clipBytes, quota, cutSections, gitSource, ID_RE };
