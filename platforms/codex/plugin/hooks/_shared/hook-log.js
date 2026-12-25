'use strict';
/**
 * hook-log.js — one shared decision log for guard hooks (M7d).
 *
 * One JSONL line per decision: {hook, rule, decision: allow|warn|block|would_block, intercepted, seat?, session?, tool?, recipient?, digest?, outcome?, at}.
 *   intercepted = true when the hook really changed what happens (deny, or an input rewrite);
 *   a warn that only adds text is intercepted=false.
 *   seat is the environment's seat name (seatFromEnv); when no seat variable is set the field is
 *   omitted and the row keeps the previous key shape. The same field is added to guard-stats rows.
 *   session, tool and recipient are optional: a non-empty string is written (cut to 200 chars); anything else is omitted.
 *   outcome is optional and classifies WHY the row exists for the 14-day tally (scripts/hook-log-tally.js):
 *   hit|warn|block|override|appeal. A non-empty string outside that set is a loud error (same as decision);
 *   absent/empty is omitted, so rows predating the field keep their exact key shape.
 *   digest is content-free: {sha16, len} where sha16 is the first 16 hex chars of sha256(stableJson(tool_input)) and len is UTF-8 byte length.
 * callFields(payload) reads session_id, tool_name, tool_input.to and inputDigest(tool_input).
 * armStats() taps stdin (fd 0 / '/dev/stdin') so both guard-stats.jsonl and hook-log.jsonl automatically inherit session, tool, digest.
 * `hook` must be registered in hooks/gates.tsv (same id column as capacity's gates.tsv).
 *
 * Default-on. Destination: AUTOPILOT_HOOK_LOG=<file>, else
 * ${XDG_STATE_HOME:-$HOME/.local/state}/autopilot/hook-log.jsonl; AUTOPILOT_HOOK_LOG=off disables.
 * The log FAILS LOUDLY: logDecision throws when the line cannot be written, and
 * record() turns that into stderr + exit 1. It never silently skips.
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const DECISIONS = new Set(['allow', 'warn', 'block', 'would_block']);
const OUTCOMES = new Set(['hit', 'warn', 'block', 'override', 'appeal']);
const GATES_TSV = path.join(__dirname, '..', 'gates.tsv');
const SHA16_RE = /^[0-9a-f]{16}$/;

let capturedFields = null;
let stdinTapped = false;

function clip(v) {
  return typeof v === 'string' && v.length > 0 ? v.slice(0, 200) : undefined;
}

// Deterministic JSON serialization: object keys sorted lexicographically at every level,
// matching JSON.stringify semantics for primitives, arrays, toJSON, and omitted undefined properties.
function stableJson(value, seen = new Set()) {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'boolean') return value ? 'true' : 'false';
  if (t === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (t === 'string') return JSON.stringify(value);
  if (t === 'bigint') return JSON.stringify(String(value));
  if (t !== 'object') return undefined;
  if (typeof value.toJSON === 'function') return stableJson(value.toJSON(), seen);
  if (seen.has(value)) return '"[Circular]"';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const parts = [];
      for (let i = 0; i < value.length; i += 1) {
        const el = stableJson(value[i], seen);
        parts.push(el === undefined ? 'null' : el);
      }
      return `[${parts.join(',')}]`;
    }
    const keys = Object.keys(value).sort();
    const parts = [];
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      const v = stableJson(value[k], seen);
      if (v !== undefined) parts.push(`${JSON.stringify(k)}:${v}`);
    }
    return `{${parts.join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

// Content-free input digest: ONLY { sha16, len } of canonical tool_input JSON; never stores raw text.
function inputDigest(toolInput) {
  if (toolInput === undefined) return undefined;
  const json = stableJson(toolInput);
  if (typeof json !== 'string') return undefined;
  const len = Buffer.byteLength(json, 'utf8');
  const sha16 = crypto.createHash('sha256').update(json, 'utf8').digest('hex').slice(0, 16);
  return { sha16, len };
}

function sanitizeDigest(d) {
  if (!d || typeof d !== 'object') return undefined;
  const sha16 = typeof d.sha16 === 'string' ? d.sha16.toLowerCase() : '';
  if (!SHA16_RE.test(sha16)) return undefined;
  if (!Number.isSafeInteger(d.len) || d.len < 0) return undefined;
  return { sha16, len: d.len };
}

function registeredHooks(tsv = GATES_TSV) {
  const rows = fs.readFileSync(tsv, 'utf8').split('\n').slice(1);
  return new Set(rows.map((r) => r.split('\t')[0]).filter(Boolean));
}

function envVar(env, key) {
  const v = env ? env[key] : process.env[key];
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

// Seat name for the stats and decision rows, from the environment only (單 01MAKQK7M6B8X0KF897WM3HM6Q):
// AUTOPILOT_FLEET_ADDRESS, else FLEET_ADDRESS — the @suffix dropped, the last ns/courier segment kept —
// else FLEET_SEAT. null when none resolves: the row then keeps the previous key shape without a seat
// field. Env reads only: no extra process, no hub connection, no config file.
// Exception: a gate-events row keeps FLEET_SEAT first (recordGate, its contract from before this chain);
// the chain only fills it when FLEET_SEAT is unset.
function seatFromEnv(env = process.env) {
  for (const key of ['AUTOPILOT_FLEET_ADDRESS', 'FLEET_ADDRESS']) {
    const raw = env ? env[key] : null;
    if (typeof raw === 'string' && raw.trim()) {
      const seg = raw.trim().replace(/@.*$/, '').split('/').filter(Boolean).pop();
      if (seg) return seg;
    }
  }
  const seat = env ? env.FLEET_SEAT : null;
  return typeof seat === 'string' && seat.trim() ? seat.trim() : null;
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
  const hasOwn = (k) => Object.prototype.hasOwnProperty.call(e, k);
  // outcome: optional. A non-empty string outside the vocabulary is a loud error (a bad
  // value must not silently vanish — that would understate the tally); absent/empty is omitted.
  if (typeof e.outcome === 'string' && e.outcome && !OUTCOMES.has(e.outcome)) {
    throw new Error(`hook-log: outcome must be hit|warn|block|override|appeal, got "${e.outcome}"`);
  }
  const outcome = typeof e.outcome === 'string' && e.outcome ? e.outcome : undefined;
  const seat = seatFromEnv(opts.env);
  const session = clip(hasOwn('session') ? e.session : capturedFields && capturedFields.session);
  const tool = clip(hasOwn('tool') ? e.tool : capturedFields && capturedFields.tool);
  const recipient = clip(e.recipient);
  const digest = sanitizeDigest(hasOwn('digest') ? e.digest : capturedFields && capturedFields.digest);
  const extra = {};
  for (const k of ['key', 'head', 'reason']) {
    if (typeof e[k] === 'string' && e[k]) extra[k] = e[k].slice(0, 200);
  }
  const line = JSON.stringify({
    hook: e.hook, rule: e.rule, decision: e.decision, intercepted: e.intercepted,
    ...(seat ? { seat } : {}),
    ...(session !== undefined ? { session } : {}),
    ...(tool !== undefined ? { tool } : {}),
    ...(recipient !== undefined ? { recipient } : {}),
    ...(digest !== undefined ? { digest } : {}),
    ...(outcome !== undefined ? { outcome } : {}),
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

// Guard-specific, content-free stat columns (01MAMBYYHVJHKS97K6BDK39DBR): a guard calls
// setStatFields before it exits and recordStat merges them into its guard-stats row.
// Accepted keys are the ones recordStat sanitises: size (non-negative safe integer, bytes)
// and ext (lowercase extension tag [a-z0-9]{1,8}, 'none' or 'other'). Never a path, name
// or content — the row already carries digest {sha16, len} for that.
let extraStatFields = null;
function setStatFields(fields) {
  extraStatFields = fields && typeof fields === 'object' ? fields : null;
}

// Extracts session_id, tool_name, tool_input.to, and content-free digest of tool_input. Null or missing payload yields {}.
function callFields(payload) {
  const out = {};
  if (!payload || typeof payload !== 'object') return out;
  if (typeof payload.session_id === 'string' && payload.session_id.length > 0) out.session = payload.session_id;
  if (typeof payload.tool_name === 'string' && payload.tool_name.length > 0) out.tool = payload.tool_name;
  const ti = payload.tool_input;
  if (ti && typeof ti === 'object' && typeof ti.to === 'string' && ti.to.length > 0) out.recipient = ti.to;
  if (ti !== undefined) {
    const digest = inputDigest(ti);
    if (digest) out.digest = digest;
  }
  return out;
}

function captureStdinPayload(raw) {
  try {
    const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : typeof raw === 'string' ? raw : '';
    if (!text.trim()) return;
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      capturedFields = callFields(parsed);
    }
  } catch { /* non-JSON stdin: ignore */ }
}

function tapStdinOnce(onRead) {
  if (stdinTapped) return;
  stdinTapped = true;
  const origReadFileSync = fs.readFileSync;
  function tapReadFileSync(file, ...rest) {
    const res = origReadFileSync.call(fs, file, ...rest);
    if (file === 0 || file === '/dev/stdin') {
      if (onRead) onRead(res);
      captureStdinPayload(res);
      if (fs.readFileSync === tapReadFileSync) fs.readFileSync = origReadFileSync;
    }
    return res;
  }
  fs.readFileSync = tapReadFileSync;
  process.once('exit', () => {
    if (fs.readFileSync === tapReadFileSync) fs.readFileSync = origReadFileSync;
  });
}

// ---- guard stats: one line per guard run {hook, result, seconds, at} plus optional {session, tool, digest} and {size, ext}; plain measurement, never affects the guard ----
// (size/ext: set by the guard via setStatFields when it warns or blocks; content-free, like digest.)
// AUTOPILOT_GUARD_STATS=<file>|off; default ${XDG_STATE_HOME:-$HOME/.local/state}/autopilot/guard-stats.jsonl.
// Test runs (AUTOPILOT_TEST_RUN_GUARD=1) record only when the file is named explicitly.
const REPORT_AFTER_DAYS = 14;
const DEFAULT_STATS_MAX_BYTES = 20 * 1024 * 1024;
const RESULTS = ['allow', 'warn', 'rewrite', 'ask', 'block', 'error'];

function statsMaxBytes(env = process.env) {
  const raw = envVar(env, 'AUTOPILOT_GUARD_STATS_MAX_BYTES');
  if (!raw) return DEFAULT_STATS_MAX_BYTES;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_STATS_MAX_BYTES;
}

function rotateStatsIfNeeded(file, maxBytes) {
  try {
    const st = fs.statSync(file);
    if (st.isFile() && st.size > maxBytes) fs.renameSync(file, `${file}.1`);
  } catch { /* rotation error must never break the hook */ }
}

function statsPath(env = process.env) {
  const o = envVar(env, 'AUTOPILOT_GUARD_STATS');
  if (o) return o.toLowerCase() === 'off' ? null : o;
  if (env.AUTOPILOT_TEST_RUN_GUARD === '1') return null;
  const state = envVar(env, 'XDG_STATE_HOME') || path.join(envVar(env, 'HOME') || os.homedir(), '.local', 'state');
  return path.join(state, 'autopilot', 'guard-stats.jsonl');
}

const EXT_RE = /^[a-z0-9]{1,8}$/;

function recordStat(hook, result, seconds, env = process.env, fields = null) {
  try {
    const file = statsPath(env);
    if (!file) return;
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    rotateStatsIfNeeded(file, statsMaxBytes(env));
    const meta = fields && typeof fields === 'object' ? fields : null;
    const session = clip(meta && meta.session);
    const tool = clip(meta && meta.tool);
    const digest = sanitizeDigest(meta && meta.digest);
    const seat = seatFromEnv(env);
    const size = meta && Number.isSafeInteger(meta.size) && meta.size >= 0 ? meta.size : undefined;
    const ext = meta && typeof meta.ext === 'string' && EXT_RE.test(meta.ext) ? meta.ext : undefined;
    const row = {
      hook, result, seconds: Math.round(seconds * 1000) / 1000, at: new Date().toISOString(),
      ...(seat ? { seat } : {}),
      ...(session !== undefined ? { session } : {}),
      ...(tool !== undefined ? { tool } : {}),
      ...(digest !== undefined ? { digest } : {}),
      ...(size !== undefined ? { size } : {}),
      ...(ext !== undefined ? { ext } : {}),
    };
    // self-reported CPU and peak RSS (S0 measurement; resourceUsage is in microseconds and KiB)
    const ru = process.resourceUsage();
    row.cpu_user_s = Math.round(ru.userCPUTime / 1000) / 1000;
    row.cpu_sys_s = Math.round(ru.systemCPUTime / 1000) / 1000;
    row.max_rss_kb = ru.maxRSS;
    appendMeasurement(file, row);
  } catch { /* measurement only */ }
}

function appendMeasurement(file, row) {
  // non-blocking open, then check the opened descriptor: a FIFO must never hold up a guard's exit
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NONBLOCK, 0o600);
  try { if (fs.fstatSync(fd).isFile()) fs.writeSync(fd, `${JSON.stringify(row)}\n`); } finally { fs.closeSync(fd); }
}

// Deny/warn rows are ALSO appended to gate-hits.jsonl beside gate-events.jsonl (單 01MA6CR59EE13MR5XBR6A7CWF4):
// gate-events rotates at 20 MB — about a day on a busy seat — so block/warn evidence was flushed away before the
// 14-day tallies could count it. The hits copy is the same row (seat keeps the gate-events rule: empty string
// when no seat resolves) plus `test` — true when the row was written from a test-shaped environment (explicit
// test flags, or a state/HOME location outside the live $HOME/.local/state layout), so sandbox rows stay
// countable separately. Content-free: the row carries only these fields — never a command, argument, message
// body or file name. Retention: 14 days (prune only when the file's FIRST line is older; write-new-then-rename
// under a flock, skipped when the lock is busy or unavailable) and a 50 MB cap (rotate to `.1`).
const GATE_HITS_RESULTS = new Set(['deny', 'warn']);
const GATE_HITS_MAX_BYTES = 50 * 1024 * 1024;
const GATE_HITS_RETENTION_MS = 14 * 86400000;

function pathUnder(child, parent) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

// The `test` flag of a gate-hits row, from the environment and the state dir alone.
function gateHitsTestFlag(env, dir) {
  if (env.AUTOPILOT_ISOLATED === '1' || env.NODE_TEST_CONTEXT !== undefined || env.BATS_TEST_NAME !== undefined) return true;
  const home = typeof env.HOME === 'string' && env.HOME.trim() ? path.resolve(env.HOME) : null;
  if (home && (pathUnder(home, '/tmp') || (typeof env.TMPDIR === 'string' && env.TMPDIR.trim() && pathUnder(home, env.TMPDIR)))) return true;
  // The state dir is where the row actually went (dirname of the gate-events target): outside
  // $HOME/.local/state — or with no HOME at all — it is a test-shaped override.
  return !(home && pathUnder(dir, path.join(home, '.local', 'state')));
}

// The `at` of the file's first JSONL row, or null (missing, empty, torn or unparseable first line).
function firstLineAt(file) {
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    let chunk;
    try {
      chunk = Buffer.alloc(4096);
      chunk = chunk.subarray(0, fs.readSync(fd, chunk, 0, chunk.length, 0));
    } finally { fs.closeSync(fd); }
    const nl = chunk.indexOf(10);
    if (nl >= 0) chunk = chunk.subarray(0, nl);
    const at = Date.parse(JSON.parse(chunk.toString('utf8')).at);
    return Number.isFinite(at) ? at : null;
  } catch { return null; }
}

// Prune gate-hits.jsonl when its first line is older than the retention window. The rewrite runs in a
// child under `flock -nx` (gate-registry.js register()'s shape; -n: a busy lock skips the prune instead
// of stalling the gate, a missing flock binary skips too) — pruning must never slow down or fail a gate.
function pruneGateHits(file, now = Date.now()) {
  try {
    const first = firstLineAt(file);
    if (first === null || first >= now - GATE_HITS_RETENTION_MS) return;
    const cutoff = new Date(now - GATE_HITS_RETENTION_MS).toISOString();
    spawnSync('flock', ['-n', '-x', `${file}.lock`, process.execPath, __filename, 'prune-gate-hits-locked', file, cutoff], { stdio: 'ignore', timeout: 5000 });
  } catch { /* retention is best-effort */ }
}

// Runs under `flock -x` (pruneGateHits spawns it): rewrite `file` keeping only the rows at/after the
// cutoff, via write-new-then-rename. Re-checks the first line under the lock (another pruner may have
// just done the work) and leaves the file untouched on any problem.
function pruneGateHitsLocked(file, cutoffISO, now = Date.now()) {
  try {
    const parsed = Date.parse(cutoffISO);
    const cutoff = Number.isFinite(parsed) ? parsed : now - GATE_HITS_RETENTION_MS;
    const first = firstLineAt(file);
    if (first === null || first >= cutoff) return;
    const kept = [];
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let at = null;
      try { at = Date.parse(JSON.parse(line).at); } catch { /* a torn row is not provably in-window */ }
      if (Number.isFinite(at) && at >= cutoff) kept.push(line);
    }
    const tmp = `${file}.prune-tmp`; // fixed name: the lock excludes a second pruner
    fs.writeFileSync(tmp, kept.length ? `${kept.join('\n')}\n` : '', { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch { /* retention is best-effort: leave the file as it is */ }
}

// Gate events never change the hook's verdict, even on a broken state volume.
function recordGate(gate, result, ms, raw, env = process.env, extra = {}) {
  try {
    const override = envVar(env, 'AUTOPILOT_GATE_EVENTS');
    if (override === 'off') return;
    const state = env.XDG_STATE_HOME || path.join(env.HOME || os.homedir(), '.local', 'state');
    const file = override || path.join(state, 'autopilot', 'gate-events.jsonl');
    let payload;
    try { payload = JSON.parse(raw); } catch { /* empty or invalid stdin */ }
    const input = payload?.tool_input;
    const text = typeof input === 'string' ? input : JSON.stringify(input) ?? '';
    // Slice by Unicode code point without copying an entire large tool input.
    const prefix = Array.from(text.slice(0, 400)).slice(0, 200).join('');
    const digest = crypto.createHash('sha1').update(prefix).digest('hex').slice(0, 12);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    rotateStatsIfNeeded(file, statsMaxBytes(env));
    const row = {
      at: new Date().toISOString(), gate, seat: env.FLEET_SEAT || seatFromEnv(env) || '', result,
      ms: Math.max(0, Math.round(ms) || 0),
      tool: typeof payload?.tool_name === 'string' ? payload.tool_name : '', digest, ...extra,
    };
    appendMeasurement(file, row);
    if (!GATE_HITS_RESULTS.has(result)) return;
    const hitsFile = path.join(path.dirname(file), 'gate-hits.jsonl');
    rotateStatsIfNeeded(hitsFile, GATE_HITS_MAX_BYTES);
    appendMeasurement(hitsFile, { ...row, test: gateHitsTestFlag(env, path.dirname(file)) });
    pruneGateHits(hitsFile);
  } catch { /* measurement only */ }
}

function gateResult(code, out, marker) {
  const kind = classify(code, String(out || ''));
  if (kind === 'block' || marker === 'block') return 'deny';
  if (marker === 'warn' || kind !== 'allow') return 'warn';
  return 'allow';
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
  if (require.main !== mod) return;
  tapStdinOnce();
  if (!statsPath()) return;
  observeOutput((code, out) => {
    const meta = { ...(capturedFields || {}), ...(extraStatFields || {}) };
    recordStat(hook, classify(code, out), process.uptime(), process.env, meta);
  });
}

function observeOutput(onExit) {
  let out = '';
  const keep = (chunk) => { if (out.length < 65536) out += String(chunk); };
  const write = process.stdout.write;
  process.stdout.write = function tap(chunk, ...rest) { keep(chunk); return write.call(this, chunk, ...rest); };
  const writeSync = fs.writeSync;
  fs.writeSync = function tapSync(fd, chunk, ...rest) { if (fd === 1) keep(chunk); return writeSync.call(fs, fd, chunk, ...rest); };
  process.on('exit', (code) => onExit(code, out));
}

function readStats(file) {
  let text = '';
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    try { if (fs.fstatSync(fd).isFile()) text = fs.readFileSync(fd, 'utf8'); } finally { fs.closeSync(fd); }
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const rows = [];
  for (const line of text.split('\n')) {
    try {
      const r = JSON.parse(line);
      // kind=proc rows (hooks/_shared/proc-row.js) are process measurements, not guard runs:
      // a gate-row reader must not count them as one more verdict.
      if (r.kind === 'proc') continue;
      if (r.hook && r.at) rows.push(r);
    } catch { /* blank or torn line */ }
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

// CLI: `report` prints the table for all rows; `stat <name> <rc> <ms>` records a git hook run;
// `prune-gate-hits-locked <file> <cutoff>` is the flock-locked prune child pruneGateHits spawns.
function cli(argv) {
  if (argv[0] === 'prune-gate-hits-locked') { pruneGateHitsLocked(argv[1], argv[2]); return; }
  const [cmd, name, rc, ms] = argv;
  if (cmd === 'stat') recordStat(name, Number(rc) === 0 ? 'allow' : 'block', Number(ms) / 1000);
  else if (cmd === 'report') process.stdout.write(buildReport(readStats(statsPath() || '')));
  else { process.stderr.write('usage: hook-log.js report | stat <name> <rc> <ms>\n'); process.exitCode = 64; }
}

module.exports = { tapStdinOnce, observeOutput, recordGate, gateResult, logDecision, record, setStatFields, logPath, logTarget, registeredHooks, DECISIONS, OUTCOMES, callFields, stableJson, inputDigest, statsPath, recordStat, armStats, readStats, buildReport, reportIfDue, seatFromEnv, statsMaxBytes, rotateStatsIfNeeded, appendMeasurement, gateHitsTestFlag, pruneGateHits, pruneGateHitsLocked };

if (require.main === module) cli(process.argv.slice(2));
