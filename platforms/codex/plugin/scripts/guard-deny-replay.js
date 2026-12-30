#!/usr/bin/env node
'use strict';
// Replay denied claude-home-read-guard calls from local conversation JSONL files
// against old and new guard scripts, printing counts only. Judges only: never
// executes the recorded commands. Local use only; writes nothing except the
// optional --samples file.
// Usage: node scripts/guard-deny-replay.js --projects-dir <dir> [--days 14]
//          --old <old-guard.js> --new <new-guard.js> [--samples <file>] [--json]
const fs = require('fs');
const path = require('path');
const os = require('os');
const readline = require('readline');
const { execFile } = require('child_process');
const { redactOutput } = require('../hooks/_shared/secret-patterns.js'); // missing redactor = no run, never raw samples

const MARKER = '[claude-home-read-guard]';
const DENY_PHRASE = '這個操作會讀到真正的 Claude 預設設定目錄';

function usageError(msg) {
  process.stderr.write(`guard-deny-replay: ${msg}\nusage: guard-deny-replay.js --projects-dir <dir> [--days 14] --old <guard.js> --new <guard.js> [--samples <file>] [--json]\n`);
  process.exit(2);
}

function parseArgs(argv) {
  const o = { days: 14, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) usageError(`${a} needs a value`); return argv[++i]; };
    if (a === '--projects-dir') o.projectsDir = next();
    else if (a === '--days') { o.days = Number(next()); if (!Number.isFinite(o.days) || o.days <= 0) usageError('--days must be positive'); }
    else if (a === '--old') o.old = next();
    else if (a === '--new') o.new = next();
    else if (a === '--samples') o.samples = next();
    else if (a === '--json') o.json = true;
    else usageError(`unknown argument: ${a}`);
  }
  if (!o.projectsDir) usageError('--projects-dir is required');
  if (!o.old) usageError('--old is required');
  if (!o.new) usageError('--new is required');
  return o;
}

function isUnder(childReal, rootReal) {
  const rel = path.relative(rootReal, childReal);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

async function collectFiles(rootReal) {
  const out = [];
  const visited = new Set([rootReal]);
  async function walk(dir) {
    let entries;
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      let real;
      try { real = await fs.promises.realpath(full); } catch { continue; }
      if (!isUnder(real, rootReal)) continue;
      let st;
      try { st = await fs.promises.stat(real); } catch { continue; }
      if (st.isDirectory()) {
        if (visited.has(real)) continue;
        visited.add(real);
        await walk(full);
      } else if (st.isFile() && e.name.endsWith('.jsonl')) out.push(full);
    }
  }
  await walk(rootReal);
  return out;
}

function textFromContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
  return '';
}

async function scanFile(file, toolUses, denied) {
  const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (!row || typeof row !== 'object') continue;
    const content = row.message && Array.isArray(row.message.content) ? row.message.content : null;
    if (!content) continue;
    if (row.type === 'assistant') {
      for (const b of content) {
        if (b && b.type === 'tool_use' && typeof b.id === 'string') {
          toolUses.set(b.id, { id: b.id, name: b.name || '', input: b.input || {}, cwd: row.cwd || '', timestamp: row.timestamp || '' });
        }
      }
    } else if (row.type === 'user') {
      for (const b of content) {
        if (!b || b.type !== 'tool_result' || b.is_error !== true || typeof b.tool_use_id !== 'string') continue;
        const text = textFromContent(b.content);
        if (text.includes(MARKER) && text.includes(DENY_PHRASE)) denied.push({ id: b.tool_use_id, cwd: row.cwd || '', timestamp: row.timestamp || '', text });
      }
    }
  }
}

function extractRule(text) {
  const m = /規則\s*([A-Za-z][\w-]{0,63})(?=[\s，,;；）)]|$)/.exec(String(text || ''));
  return m ? m[1] : 'unknown';
}

function denyReason(stdout) {
  try { return JSON.parse(stdout)?.hookSpecificOutput?.permissionDecisionReason || ''; } catch { return ''; }
}

const JOBS = Math.max(1, Math.min(6, Math.floor(os.cpus().length / 2)));

function runGuard(guard, rec, env) {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [guard], { encoding: 'utf8', timeout: 10000, killSignal: 'SIGKILL', maxBuffer: 1 << 24, env }, (err, stdout) => {
      if (err) return resolve({ verdict: err.killed && err.signal === 'SIGKILL' ? 'timeout' : 'error' });
      return resolve({ verdict: stdout.includes('"permissionDecision":"deny"') ? 'deny' : 'allow', reason: denyReason(stdout) });
    });
    child.stdin.on('error', () => {}); // a guard that exits early closes stdin; its exit code decides
    child.stdin.end(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: rec.name, tool_input: rec.input, cwd: rec.cwd }));
  });
}

// Judges every record with both guards, at most JOBS records at a time, results in record order.
async function judgeAll(records, oldG, newG, env) {
  const out = new Array(records.length);
  let next = 0;
  await Promise.all(Array.from({ length: JOBS }, async () => {
    while (next < records.length) {
      const i = next; next += 1;
      out[i] = [await runGuard(oldG, records[i], env), await runGuard(newG, records[i], env)];
    }
  }));
  return out;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  let rootReal;
  try { rootReal = fs.realpathSync(o.projectsDir); } catch { usageError('--projects-dir does not exist'); }
  if (!fs.statSync(rootReal).isDirectory()) usageError('--projects-dir is not a directory');
  for (const g of [o.old, o.new]) if (!fs.existsSync(path.resolve(g))) usageError(`guard not found: ${g}`);
  const cutoff = Date.now() - o.days * 86400000;
  const toolUses = new Map();
  const denied = [];
  // A call and its result sit in the same file: pair per file and drop the rest, so memory stays small.
  for (const f of await collectFiles(rootReal)) {
    const uses = new Map(); const hits = [];
    await scanFile(f, uses, hits);
    for (const h of hits) { denied.push(h); if (uses.has(h.id)) toolUses.set(h.id, uses.get(h.id)); }
  }

  const records = [];
  const unusable = new Set(); // ids with no matching call or no readable time: shown, never silently dropped
  const seen = new Set();
  for (const d of denied) {
    if (seen.has(d.id)) continue;
    const tu = toolUses.get(d.id);
    const t = [d, tu].map((x) => Date.parse(x && x.timestamp)).find(Number.isFinite);
    if (t < cutoff) continue;
    if (!tu || t === undefined) { unusable.add(d.id); continue; }
    seen.add(d.id);
    records.push({ ...tu, cwd: tu.cwd || d.cwd, rule: extractRule(d.text) });
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-deny-replay-'));
  const env = { ...process.env, AUTOPILOT_GATE_DENY_LOG: path.join(tmp, 'gate-deny.jsonl'), AUTOPILOT_GATE_MODE_LOG: path.join(tmp, 'gate-mode.jsonl'), XDG_STATE_HOME: path.join(tmp, 'xdg') };
  const summary = { total: records.length, old_deny: 0, new_deny: 0, fixed: 0, still: 0, newly_blocked: 0, old_allow_now: 0, timeouts: 0, errors: 0, skipped: [...unusable].filter((id) => !seen.has(id)).length, by_rule: {} };
  const samples = [];
  try {
    const verdicts = await judgeAll(records, path.resolve(o.old), path.resolve(o.new), env);
    for (let i = 0; i < records.length; i += 1) {
      const rec = records[i];
      const [oldR, newR] = verdicts[i];
      if (oldR.verdict === 'timeout') summary.timeouts += 1;
      if (newR.verdict === 'timeout') summary.timeouts += 1;
      if (oldR.verdict === 'error' || newR.verdict === 'error') summary.errors += 1;
      if (oldR.verdict === 'deny') summary.old_deny += 1;
      if (newR.verdict === 'deny') summary.new_deny += 1;
      let result = 'allow';
      if (oldR.verdict === 'timeout' || newR.verdict === 'timeout') result = 'timeout';
      else if (oldR.verdict === 'error' || newR.verdict === 'error') result = 'error';
      else if (oldR.verdict === 'deny' && newR.verdict === 'allow') { summary.fixed += 1; result = 'fixed'; }
      else if (oldR.verdict === 'deny' && newR.verdict === 'deny') { summary.still += 1; result = 'still'; }
      else if (oldR.verdict === 'allow' && newR.verdict === 'deny') { summary.newly_blocked += 1; result = 'newly_blocked'; }
      if (oldR.verdict === 'allow') summary.old_allow_now += 1;
      summary.by_rule[rec.rule] = (summary.by_rule[rec.rule] || 0) + 1;
      if (o.samples) {
        const rawCmd = rec.name === 'Bash' ? String(rec.input.command || '') : String(rec.input.file_path || rec.input.notebook_path || rec.input.path || '');
        const cmd = redactOutput(rawCmd);
        const reason = redactOutput(oldR.reason || newR.reason || '');
        samples.push({ n: i + 1, rule: rec.rule, result, tool: rec.name, command: cmd, reason });
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  if (o.samples) {
    fs.mkdirSync(path.dirname(path.resolve(o.samples)), { recursive: true, mode: 0o700 });
    const part = `${path.resolve(o.samples)}.${process.pid}.tmp`; // new 0600 file, then rename: never inherits an old file's mode or owner
    fs.writeFileSync(part, samples.map((s) => JSON.stringify(s)).join('\n') + (samples.length ? '\n' : ''), { mode: 0o600, flag: 'wx' });
    fs.renameSync(part, o.samples);
  }
  if (o.json) process.stdout.write(`${JSON.stringify(summary)}\n`);
  else {
    for (const k of ['total', 'old_deny', 'new_deny', 'fixed', 'still', 'newly_blocked', 'old_allow_now', 'timeouts', 'errors', 'skipped']) process.stdout.write(`${k}=${summary[k]}\n`);
    for (const [rule, n] of Object.entries(summary.by_rule).sort((a, b) => b[1] - a[1])) process.stdout.write(`  ${rule}: ${n}\n`);
  }
}
main().catch((e) => { process.stderr.write(`guard-deny-replay: ${e && e.message}\n`); process.exit(1); });
