'use strict';
/**
 * hook-log.js — one shared decision log for guard hooks (M7d).
 *
 * One JSONL line per decision: {hook, rule, decision: allow|warn|block|would_block, intercepted, tool?, recipient?, at}.
 *   intercepted = true when the hook really changed what happens (deny, or an input rewrite);
 *   a warn that only adds text is intercepted=false.
 *   tool and recipient are optional: a non-empty string is written (cut to 200 chars); anything else is omitted.
 * callFields(payload) reads tool_name and tool_input.to when those values are strings.
 * `hook` must be registered in hooks/gates.tsv (same id column as capacity's gates.tsv).
 *
 * Default-on. Destination: AUTOPILOT_HOOK_LOG=<file>, else
 * ${XDG_STATE_HOME:-$HOME/.local/state}/autopilot/hook-log.jsonl; AUTOPILOT_HOOK_LOG=off disables.
 * The log FAILS LOUDLY: logDecision throws when the line cannot be written, and
 * record() turns that into stderr + exit 1. It never silently skips.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const DECISIONS = new Set(['allow', 'warn', 'block', 'would_block']);
const GATES_TSV = path.join(__dirname, '..', 'gates.tsv');

function registeredHooks(tsv = GATES_TSV) {
  const rows = fs.readFileSync(tsv, 'utf8').split('\n').slice(1);
  return new Set(rows.map((r) => r.split('\t')[0]).filter(Boolean));
}

function envVar(env, key) {
  const v = env ? env[key] : process.env[key];
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

// Where decisions go: AUTOPILOT_HOOK_LOG, else ${XDG_STATE_HOME:-$HOME/.local/state}/autopilot/hook-log.jsonl.
// AUTOPILOT_HOOK_LOG=off disables logging (null). `dflt` marks the default path (its directory is created).
function logTarget(env) {
  const o = envVar(env, 'AUTOPILOT_HOOK_LOG');
  if (o && o.toLowerCase() === 'off') return null;
  if (o) return { file: o, dflt: false };
  const state = envVar(env, 'XDG_STATE_HOME') || path.join(envVar(env, 'HOME') || os.homedir(), '.local', 'state');
  return { file: path.join(state, 'autopilot', 'hook-log.jsonl'), dflt: true };
}

function logPath(env) {
  const t = logTarget(env);
  return t && t.file;
}

// Throws on any problem: bad entry, unregistered hook, unwritable path.
function logDecision(entry, opts = {}) {
  const t = opts.path ? { file: opts.path, dflt: false } : logTarget(opts.env);
  if (!t) throw new Error('hook-log: logging is off (AUTOPILOT_HOOK_LOG=off)');
  const file = t.file;
  const e = entry || {};
  if (!registeredHooks(opts.gates).has(e.hook)) throw new Error(`hook-log: hook "${e.hook}" is not registered in hooks/gates.tsv`);
  if (typeof e.rule !== 'string' || !e.rule) throw new Error('hook-log: rule must be a non-empty string');
  if (!DECISIONS.has(e.decision)) throw new Error(`hook-log: decision must be allow|warn|block|would_block, got "${e.decision}"`);
  if (typeof e.intercepted !== 'boolean') throw new Error('hook-log: intercepted must be boolean');
  const clip = (v) => (typeof v === 'string' && v.length > 0 ? v.slice(0, 200) : undefined);
  const tool = clip(e.tool);
  const recipient = clip(e.recipient);
  const extra = {};
  for (const k of ['key', 'head', 'reason']) {
    if (typeof e[k] === 'string' && e[k]) extra[k] = e[k].slice(0, 200);
  }
  const line = JSON.stringify({
    hook: e.hook, rule: e.rule, decision: e.decision, intercepted: e.intercepted,
    ...(tool !== undefined ? { tool } : {}),
    ...(recipient !== undefined ? { recipient } : {}),
    ...extra,
    at: e.at || new Date().toISOString(),
  });
  if (t.dflt) fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.appendFileSync(file, `${line}\n`, { mode: 0o600 });
}

// For hooks: no-op when unconfigured; on failure print and exit 1 (outside any fail-open catch).
function record(entry, opts = {}) {
  if (!opts.path && !logTarget(opts.env)) return;
  try {
    logDecision(entry, opts);
  } catch (err) {
    process.stderr.write(`hook-log: cannot record decision: ${err && err.message}\n`);
    process.exit(1);
  }
}

// Only string tool_name / tool_input.to are returned. Null or missing payload yields {}.
function callFields(payload) {
  const out = {};
  if (!payload || typeof payload !== 'object') return out;
  if (typeof payload.tool_name === 'string') out.tool = payload.tool_name;
  const ti = payload.tool_input;
  if (ti && typeof ti === 'object' && typeof ti.to === 'string') out.recipient = ti.to;
  return out;
}

// ---- guard stats: one line per guard run {hook, result, seconds, at}; plain measurement, never affects the guard ----
// AUTOPILOT_GUARD_STATS=<file>|off; default ${XDG_STATE_HOME:-$HOME/.local/state}/autopilot/guard-stats.jsonl.
// Test runs (AUTOPILOT_TEST_RUN_GUARD=1) record only when the file is named explicitly.
const REPORT_AFTER_DAYS = 14;
const RESULTS = ['allow', 'warn', 'rewrite', 'ask', 'block', 'error'];

function statsPath(env = process.env) {
  const o = envVar(env, 'AUTOPILOT_GUARD_STATS');
  if (o) return o.toLowerCase() === 'off' ? null : o;
  if (env.AUTOPILOT_TEST_RUN_GUARD === '1') return null;
  const state = envVar(env, 'XDG_STATE_HOME') || path.join(envVar(env, 'HOME') || os.homedir(), '.local', 'state');
  return path.join(state, 'autopilot', 'guard-stats.jsonl');
}

function recordStat(hook, result, seconds, env = process.env) {
  try {
    const file = statsPath(env);
    if (!file) return;
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const row = { hook, result, seconds: Math.round(seconds * 1000) / 1000, at: new Date().toISOString() };
    // self-reported CPU and peak RSS (S0 measurement; resourceUsage is in microseconds and KiB)
    const ru = process.resourceUsage();
    row.cpu_user_s = Math.round(ru.userCPUTime / 1000) / 1000;
    row.cpu_sys_s = Math.round(ru.systemCPUTime / 1000) / 1000;
    row.max_rss_kb = ru.maxRSS;
    // non-blocking open, then check the opened descriptor: a FIFO must never hold up a guard's exit
    const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NONBLOCK, 0o600);
    try { if (fs.fstatSync(fd).isFile()) fs.writeSync(fd, `${JSON.stringify(row)}\n`); } finally { fs.closeSync(fd); }
  } catch { /* measurement only */ }
}

function classify(code, out) {
  if (code === 2 || /"permissionDecision"\s*:\s*"deny"|"decision"\s*:\s*"block"/.test(out)) return 'block';
  if (code !== 0) return 'error';
  if (/"permissionDecision"\s*:\s*"ask"/.test(out)) return 'ask';
  if (out.includes('"updatedInput"')) return 'rewrite';
  if (out.includes('"additionalContext"') || out.includes('"systemMessage"')) return 'warn';
  return 'allow';
}

// Called once at the top of a guard script: armStats('<stem>', module). Does nothing when the file is only required.
function armStats(hook, mod) {
  if (require.main !== mod || !statsPath()) return;
  let out = '';
  const keep = (chunk) => { if (out.length < 65536) out += String(chunk); };
  const write = process.stdout.write;
  process.stdout.write = function tap(chunk, ...rest) { keep(chunk); return write.call(this, chunk, ...rest); };
  const writeSync = fs.writeSync;
  fs.writeSync = function tapSync(fd, chunk, ...rest) { if (fd === 1) keep(chunk); return writeSync.call(fs, fd, chunk, ...rest); };
  process.on('exit', (code) => recordStat(hook, classify(code, out), process.uptime()));
}

function readStats(file) {
  let text = '';
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    try { if (fs.fstatSync(fd).isFile()) text = fs.readFileSync(fd, 'utf8'); } finally { fs.closeSync(fd); }
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const rows = [];
  for (const line of text.split('\n')) {
    try { const r = JSON.parse(line); if (r.hook && r.at) rows.push(r); } catch { /* blank or torn line */ }
  }
  return rows;
}

// Markdown table per hook over the given rows.
function buildReport(rows) {
  const by = new Map();
  for (const r of rows) (by.get(r.hook) || by.set(r.hook, []).get(r.hook)).push(r);
  const times = rows.map((r) => r.at).sort();
  const lines = [
    `# guard stats ${times[0] || '-'} .. ${times[times.length - 1] || '-'} (${rows.length} rows)`, '',
    `| hook | runs | ${RESULTS.slice(1).join(' | ')} | median s | total s |`,
    `|---|---|${RESULTS.slice(1).map(() => '---|').join('')}---|---|`,
  ];
  for (const [hook, list] of [...by].sort((a, b) => a[0].localeCompare(b[0]))) {
    const secs = list.map((r) => Number(r.seconds) || 0).sort((a, b) => a - b);
    const counts = RESULTS.slice(1).map((k) => list.filter((r) => r.result === k).length);
    lines.push(`| ${hook} | ${list.length} | ${counts.join(' | ')} | ${secs[Math.floor(secs.length / 2)]} | ${Math.round(secs.reduce((a, b) => a + b, 0))} |`);
  }
  return `${lines.join('\n')}\n`;
}

// Due = the oldest row is at least REPORT_AFTER_DAYS old and no report was written in that many days.
// Writes guard-stats-report-<date>.md beside the stats file and returns its path; null when not due.
function reportIfDue(env = process.env, now = Date.now()) {
  const file = statsPath(env);
  if (!file) return null;
  const span = REPORT_AFTER_DAYS * 86400000;
  const dir = path.dirname(file);
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return null; }
  const last = names.map((n) => /^guard-stats-report-(\d{4}-\d{2}-\d{2})\.md$/.exec(n)).filter(Boolean).map((m) => Date.parse(m[1])).sort((a, b) => a - b).pop();
  if (last !== undefined && now - last < span) return null;
  const rows = readStats(file);
  if (!rows.length || now - Date.parse(rows[0].at) < span) return null;
  const since = new Date(now - span).toISOString();
  const out = path.join(dir, `guard-stats-report-${new Date(now).toISOString().slice(0, 10)}.md`);
  fs.writeFileSync(out, buildReport(rows.filter((r) => r.at >= since)), { mode: 0o600 });
  return out;
}

// CLI: `report` prints the table for all rows; `stat <name> <rc> <ms>` records a git hook run.
function cli(argv) {
  const [cmd, name, rc, ms] = argv;
  if (cmd === 'stat') recordStat(name, Number(rc) === 0 ? 'allow' : 'block', Number(ms) / 1000);
  else if (cmd === 'report') process.stdout.write(buildReport(readStats(statsPath() || '')));
  else { process.stderr.write('usage: hook-log.js report | stat <name> <rc> <ms>\n'); process.exitCode = 64; }
}

module.exports = { logDecision, record, logPath, logTarget, registeredHooks, DECISIONS, callFields, statsPath, recordStat, armStats, readStats, buildReport, reportIfDue };

if (require.main === module) cli(process.argv.slice(2));
