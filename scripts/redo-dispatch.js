#!/usr/bin/env node
// Re-dispatch a returned fleet task. FLEET_BIN, DISPATCH_HETERO and AUTOPILOT_LOCAL_SLOT_BIN allow
// isolated testing. A local-slot probe failure records one no_local_engine attempt instead of
// burning two dispatches; each attempt records exit_code, stderr head, a bounded reason and the
// full reason (offending path included). A lane held by another dispatch is queued, not counted.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { configPath } = require('./lib/config-path.js');

// dispatch.redo_models (operator config, via config-path.js): model-name allowlist for
// re-dispatched local work. Missing file/key = unrestricted. Malformed or empty = hard error.
const REDO_MODEL_RE = /^[A-Za-z0-9._/-]+$/;
function loadRedoModels() {
  const file = configPath();
  if (!fs.existsSync(file)) return null;
  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (err) { throw new Error(`operator config unreadable at ${file}: ${err.message}`); }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw new Error(`operator config at ${file} must be a JSON object`);
  if (cfg.dispatch === undefined) return null;
  if (!cfg.dispatch || typeof cfg.dispatch !== 'object' || Array.isArray(cfg.dispatch)) throw new Error(`operator config ${file}: "dispatch" must be an object`);
  const list = cfg.dispatch.redo_models;
  if (list === undefined) return null;
  if (!Array.isArray(list) || !list.length || list.some((x) => typeof x !== 'string' || !REDO_MODEL_RE.test(x)))
    throw new Error(`operator config ${file}: "dispatch.redo_models" must be a non-empty array of model-name tokens matching ${REDO_MODEL_RE}`);
  return list;
}

function parseJson(s) {
  const start = s.indexOf('{'), end = s.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error('missing JSON object');
  return JSON.parse(s.slice(start, end + 1));
}
// Why this redo runs: a requester reopened the ticket (reopen, the default), a dispatch ended
// in target_precommit_failed/verify_failed (dispatch_failed), or a review said FIX-THEN-SHIP
// (review_fix). The continuation triggers keep the original branch; reopen starts fresh.
const TRIGGERS = ['reopen', 'dispatch_failed', 'review_fix'];
// PM 裁定 01MB204Z1MDRS8SY0G2RV6A6YK item 3: 環境退件不可觸發自動重派。與
// hooks/redo-on-reject.js 的 ENV_REJECT_REASONS 同一份寫死清單（觸發出生點已分流，
// 此處是第二道閘門：context 帶環境原因時即使被呼叫也不派）。verify_failed 無環境
// token 時是測試失敗，照常重派。
const ENV_REJECT_REASONS = ['target_precommit_failed', 'boundary_rejected', 'precondition_failed', 'verify_env_error', 'verify_inconclusive', 'verify_timeout', 'engine_unavailable'];
const hasEnvReject = text => ENV_REJECT_REASONS.some(r => text.includes(r));
// JSON escape 寫法（_ 等）解碼後再比對，否則 escape 過的環境 token 繞過閘門。
const decodeJsonEscapes = text => text.replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
function options(args) {
  const o = {};
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (key === '--detach') o.detach = true;
    else if (['--task', '--repo-root', '--base', '--trigger', '--context-file'].includes(key) && args[i + 1] && !args[i + 1].startsWith('--')) o[key.slice(2)] = args[++i];
    else throw new Error(`invalid argument: ${key}`);
  }
  if (!/^[0-9A-HJKMNP-TV-Z]{26}$/i.test(o.task || '') || !o['repo-root']) throw new Error('usage: --task <26-character ULID> --repo-root <clone> [--base <ref>] [--trigger <reopen|dispatch_failed|review_fix>] [--context-file <abs-path>] [--detach]');
  if (o.base && (!/^[A-Za-z0-9_]/.test(o.base) || o.base.includes('..'))) throw new Error('invalid base ref');
  o.trigger = o.trigger || 'reopen';
  if (!TRIGGERS.includes(o.trigger)) throw new Error(`invalid trigger: ${o.trigger} (expected one of ${TRIGGERS.join('|')})`);
  if (o['context-file'] && !path.isAbsolute(o['context-file'])) throw new Error('invalid context file: --context-file must be an absolute path');
  return o;
}
function textOf(x) {
  if (typeof x === 'string') return x;
  if (!x || typeof x !== 'object') return '';
  return [x.note, x.text, x.content, x.output, x.failure_output].filter(v => typeof v === 'string').join('\n');
}
// A failure reason: the dispatch result's status when it is not a plain failure, then its
// reason / error_class / fell_back / fallback.reason / error, then the first token of stderr.
// Bounded to one token, never env values or secret values.
const REASON_TOKEN = /^[A-Za-z0-9_.-]{1,64}$/;
const STDERR_LIMIT = 300;
function reasonOf(result, run) {
  const status = typeof result.status === 'string' ? result.status.trim() : '';
  const reasonField = result.reason && typeof result.reason === 'object' ? result.reason.reason : result.reason;
  // A bare "refused" status is generic: fleet_task_preflight's refusal JSON carries the
  // real cause in `reason` (already_merged) and the status alone would mask it, leaving
  // the record with reason="refused" and a stderr fallback full of exit-time noise.
  // Try `reason` first for that shape; every other status keeps its current priority.
  const statusFirst = status && status !== 'failure' && status !== 'refused' ? status : '';
  const rest = [result.error_class, result.fell_back && result.fell_back.reason, result.fallback && result.fallback.reason,
    result.error, typeof run.stderr === 'string' ? run.stderr : ''];
  const candidates = statusFirst ? [statusFirst, reasonField, ...rest]
    : status === 'refused' ? [reasonField, status, ...rest]
    : [reasonField, ...rest];
  for (const c of candidates) {
    const s = typeof c === 'string' ? c.trim() : '';
    // A bounded token; a reason-like key/value pair ('no_free_slot', 'reason=engine_unavailable')
    // yields its value when one is present.
    const kv = s.match(/\breason=([A-Za-z0-9_.-]{1,64})/);
    if (kv && REASON_TOKEN.test(kv[1])) return kv[1];
    const m = s.match(/(?:^|[\s=:,])([A-Za-z0-9_.-]{1,64})(?:\s|=|:|,|$)/);
    if (m && REASON_TOKEN.test(m[1])) return m[1];
  }
  return 'dispatch_failed';
}
// The probe prints {choose,reason,detail}; its detail (endpoint_not_ready) or reason names the cause.
function probeReason(probe) {
  let doc = null; try { doc = parseJson(probe.stdout || ''); } catch (_) { doc = null; }
  const v = doc && (doc.detail || doc.reason);
  return typeof v === 'string' && REASON_TOKEN.test(v) ? v : reasonOf({ status: 'failure' }, probe);
}
// The whole message behind the bounded token: dispatch-hetero writes the offending file into
// `error`/`boundary_reason` and truncates stderr at STDERR_LIMIT, so the record needs a second,
// longer field or the path that tripped the gate is lost. Never empty: falls back to `reason`.
const FULL_REASON_LIMIT = 2000;
// full_reason persists into the completion record and, on a no_op round two, into the next
// engine's brief, so it must not carry raw credential values past the 300-character stderr cut
// (01MB34Q1 terra review item 3). Mask Authorization/Bearer tokens and credential-shaped
// key=value / key: value pairs before the 2000-character cut. This applies to full_reason only:
// the stderr field (300-char cut) and the offending_path extraction keep their behaviour.
function redactSecrets(text) {
  if (typeof text !== 'string' || !text) return text;
  return text
    // Mask the WHOLE Authorization value, whatever the scheme: a JSON-quoted value
    // ({"Authorization":"Basic …"}, {"Authorization":"secret-value"}) in one rule, and a
    // bare header value (Basic/Bearer token, Digest username="…", response="…" chain) up
    // to the line end or a closing brace in the next — stopping at the first token or
    // quote leaks scheme parameters (01MB34Q1 terra reviews items 2-4). Prose containing
    // "Authorization" without a following := never matches.
    .replace(/["']?Authorization["']?\s*[:=]\s*(["'])((?:(?!\1)[^\\]|\\.)*)\1/gi, 'Authorization: [REDACTED]')
    .replace(/["']?Authorization["']?\s*[:=]\s*(?:[^"'\n}]|"[^"]*"|'[^']*')+/gi, 'Authorization: [REDACTED]')
    .replace(/\bBearer\s+[^\s,;'"]+/gi, 'Bearer [REDACTED]')
    // Credential keys (api_key, token, password, …): a quoted value is masked through its
    // closing quote (either quote char, escapes allowed) so whitespace inside the value
    // cannot leak a suffix; a bare value masks to the next delimiter.
    .replace(/\b(api[_-]?key|access[_-]?token|token|password|secret|credential)\b(["']?\s*[:=]\s*)(["'])((?:(?!\3)[^\\]|\\.)*)\3/gi, '$1$2[REDACTED]')
    .replace(/\b(api[_-]?key|access[_-]?token|token|password|secret|credential)\b(["']?\s*[:=]\s*["']?)[^\s"',;]+/gi, '$1$2[REDACTED]');
}
function fullReasonOf(result, run, fallback) {
  // A refusal JSON without `error` (fleet_task_preflight: {status, reason, hint,
  // merged_commit}) still carries its cause: name it before falling back to stderr,
  // whose tail is exit-time lock-release noise, not the refusal.
  const refusalText = result && typeof result.hint === 'string' && result.hint.trim()
    ? `${typeof result.reason === 'string' && result.reason.trim() ? result.reason.trim() + ' — ' : ''}${result.hint.trim()}`
    : (result && typeof result.reason === 'string' ? result.reason.trim() : '');
  const candidates = [result && result.error, result && result.boundary_reason, refusalText,
    run && typeof run.stderr === 'string' ? run.stderr : ''];
  for (const c of candidates) {
    const s = typeof c === 'string' ? c.trim() : '';
    if (s) return redactSecrets(s).slice(0, FULL_REASON_LIMIT);
  }
  return redactSecrets(String(fallback || '')).slice(0, FULL_REASON_LIMIT);
}
// The file named in a scope/boundary rejection. Nothing matched: return null and leave the field
// out of the record rather than write an empty path.
function offendingPathOf(text) {
  if (typeof text !== 'string' || !text) return null;
  for (const re of [/violates scope '([^']+)'/, /scope '([^']+)'/, /staged path[^\n]*?'([^']+)'/, /outside[^\n]*?'([^']+)'/]) {
    const m = text.match(re);
    if (m && m[1]) return m[1];
  }
  // A quoted path only counts when the sentence is about scope or boundary at all.
  if (/scope|boundary/i.test(text)) { const m = text.match(/'([^']+)'/); if (m && m[1]) return m[1]; }
  return null;
}
// dispatch-hetero answers 75 + {"status":"lane_busy","reason":"digest_lock_held"} when another
// live dispatch holds this ticket's digest lock (scripts/dispatch-hetero.sh ~10430). That is a
// queue wait, not a failed attempt: it must not consume one of the three redo slots.
const LANE_BUSY_EXIT = 75;
// A committed result with a clean exit is a completed dispatch even when stderr still carries an
// earlier digest_lock_held diagnostic: the text is history, not a lock failure, and re-dispatching
// would repeat completed work (01MB34Q1 terra second review item 1). The text diagnostic only
// counts when the result gives no explicit non-failure status of its own.
function isLaneBusy(result, run) {
  if (result && typeof result === 'object' && result.status === 'committed'
      && run && typeof run.status === 'number' && run.status === 0) return false;
  if (result && typeof result === 'object' && result.status === 'lane_busy') return true;
  if (run && typeof run.status === 'number' && run.status === LANE_BUSY_EXIT) return true;
  const status = result && typeof result === 'object' ? result.status : undefined;
  if (status !== undefined && status !== null && status !== 'failure') return false;
  const text = [result && result.reason, result && result.error, run && run.stderr]
    .filter(v => typeof v === 'string').join('\n');
  return /digest_lock_held/.test(text);
}
// Name the lock that was held, not the bare status: reasonOf would return 'lane_busy' and lose
// which lock it was.
function laneBusyReason(result, run) {
  const text = [result && result.reason, result && result.error, run && run.stderr]
    .filter(v => typeof v === 'string').join('\n');
  if (/digest_lock_held/.test(text)) return 'digest_lock_held';
  return /\blane_busy\b/.test(text) ? 'lane_busy' : reasonOf(result, run);
}
// One attempt record, assembled the same way on every dispatch path so the two rounds and the
// lane-busy exit cannot drift apart.
function buildAttempt(result, run) {
  const status = result.status === 'committed' && run.status !== 0 ? 'failure' : result.status;
  const reason = isLaneBusy(result, run) ? laneBusyReason(result, run)
    : reasonOf(status === result.status ? result : { ...result, status: 'failure' }, run);
  const full = fullReasonOf(result, run, reason);
  const attempt = {
    model: typeof result.model === 'string' && result.model ? result.model : null,
    status, commit: result.commit || null,
    exit_code: typeof run.status === 'number' ? run.status : null,
    stderr: (typeof run.stderr === 'string' ? run.stderr : String(run.stderr ?? '')).slice(0, STDERR_LIMIT),
    reason, full_reason: full,
  };
  const offending = offendingPathOf(full);
  if (offending) attempt.offending_path = offending;
  return attempt;
}
// Synchronous wait for the lane. Atomics.wait on a SharedArrayBuffer sleeps without a child
// process; a platform without it simply does not wait.
function sleepSync(ms) {
  if (!(ms > 0)) return;
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* cannot sleep: retry now */ }
}
function envNonNegativeInt(name, fallback) {
  const v = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(v) && v >= 0 ? v : fallback;
}
// Second round after a no_op: keep role-only (no --runner/--model) and let the allow list pick
// a different engine. The candidate set never widens past what the caller already allows: an
// existing AUTOPILOT_LOCAL_MODEL_ALLOW is split, deduped and intersected with the routing
// table's implementer engines BEFORE the model that already answered is dropped (01MB34Q1 terra
// review item 1). Returns null when switching is unavailable — the used model is unknown, no
// eligible alternative remains, or the routing table cannot be read — and the caller must then
// not re-dispatch: re-issuing would select the same engine again (item 2).
function engineSwitchEnv(baseEnv, usedModel) {
  const used = typeof usedModel === 'string' ? usedModel.trim() : '';
  if (!used) return null;
  let keys = [];
  try { keys = Object.keys(require('./lib/routing-table').implementerEngines() || {}); }
  catch { return null; }
  const existing = typeof baseEnv.AUTOPILOT_LOCAL_MODEL_ALLOW === 'string' ? baseEnv.AUTOPILOT_LOCAL_MODEL_ALLOW.trim() : '';
  let candidates;
  if (existing) {
    const allowed = [...new Set(existing.split(',').map(m => m.trim()).filter(Boolean))];
    candidates = allowed.filter(m => keys.includes(m));
  } else {
    candidates = keys;
  }
  const rest = candidates.filter(m => m !== used);
  if (!rest.length) return null;
  const env = { ...baseEnv };
  env.AUTOPILOT_LOCAL_MODEL_ALLOW = rest.join(',');
  return env;
}
const CLOSED_STATES = ['done', 'cancelled', 'failed'];
const KNOWN_STATES = new Set([...CLOSED_STATES, 'open', 'running', 'queued', 'waiting', 'task_accepted', 'blocked_human']);
// Read the task body, retrying once with --offline when the hub read fails. Returns
// { data, viaOffline }; throws only when neither read yields a body.
function fetchTaskShow(taskId, childEnv) {
  const show = (offline) => spawnSync(process.env.FLEET_BIN || 'fleet',
    offline ? ['task', 'show', taskId, '--offline', '--json'] : ['task', 'show', taskId, '--json'],
    { env: childEnv, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  const describe = (r) => r.error?.message || r.status;
  let run = show(false);
  let viaOffline = false;
  if (run.error || run.status !== 0) {
    const first = describe(run);
    run = show(true); viaOffline = true;
    if (run.error || run.status !== 0) throw new Error(`fleet task show failed: 讀不到單的內文 (first attempt: ${first}; --offline attempt: ${describe(run)})`);
  }
  try { return { data: parseJson(run.stdout), viaOffline }; }
  catch (firstErr) {
    if (viaOffline) throw new Error(`fleet task show failed: 讀不到單的內文 (unparseable --offline output: ${firstErr.message})`);
    run = show(true); viaOffline = true;
    if (run.error || run.status !== 0) throw new Error(`fleet task show failed: 讀不到單的內文 (first attempt: ${firstErr.message}; --offline attempt: ${describe(run)})`);
    try { return { data: parseJson(run.stdout), viaOffline }; }
    catch (offlineErr) { throw new Error(`fleet task show failed: 讀不到單的內文 (unparseable --offline output: ${offlineErr.message})`); }
  }
}
function main() {
  const o = options(process.argv.slice(2));
  const start = Date.now();
  if (o.detach) {
    const dir = path.join(process.env.AUTOPILOT_STATE_DIR || path.join(os.homedir(), '.autopilot'), 'state', 'redo-dispatch');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const log = path.join(dir, `${o.task}-${start}.log`);
    const fd = fs.openSync(log, 'a', 0o600);
    // REDO_DETACHED_CHILD tells the child that its stdout already lands in the parent's log
    // file: it must not write a second completion record (01MAPPK3 review item 4).
    const child = spawn(process.execPath, [__filename, ...process.argv.slice(2).filter(a => a !== '--detach')], { detached: true, stdio: ['ignore', fd, fd], env: { ...process.env, REDO_DETACHED_CHILD: '1' } });
    child.unref(); fs.closeSync(fd);
    console.log(JSON.stringify({ task: o.task, pid: child.pid, log, started_at_ms: start, trigger: o.trigger }));
    return;
  }
  // The non-detached run owns the trigger context file: whatever ends it — a return path or a
  // throw — the file goes with it. The --detach parent never touches it (01MAPPK3 item 1).
  try { runRedo(o, start); }
  finally { if (o['context-file']) { try { fs.unlinkSync(o['context-file']); } catch {} } }
}
// Normalize a repo URL to lowercase `owner/name`: drop the `git@host:`,
// `ssh://git@host/` or `https://host/` (credentials included) prefix and a
// trailing `.git`. Never returns a URL, so credentials cannot leak via a log.
function normalizeRepo(url) {
  let s = String(url || '').trim().toLowerCase();
  if (!s) return '';
  if (s.endsWith('.git')) s = s.slice(0, -4);
  if (s.startsWith('git@')) {
    s = s.slice(4);
    const i = s.indexOf(':');
    s = i >= 0 ? s.slice(i + 1) : '';
  } else if (s.includes('://')) {
    s = s.slice(s.indexOf('://') + 3);
    // Everything up to the first `/` is the authority (user, host, port): drop it
    // whole, so an `@` inside the repository path is kept.
    // No path means no repository to name: return empty, never the authority.
    const slash = s.indexOf('/');
    s = slash >= 0 ? s.slice(slash + 1) : '';
  } else if (s.includes('@')) {
    const rest = s.slice(s.indexOf('@') + 1);
    const colon = rest.indexOf(':');
    s = colon >= 0 ? rest.slice(colon + 1) : '';
  }
  return s.replace(/\/+$/, '');
}
// The hetero_dispatch JSON line in the task body, when it carries a non-empty
// `repo`; null when the body has no such JSON (then behaviour is unchanged).
function heteroDispatchRepo(task) {
  if (typeof task.body !== 'string') return null;
  for (const line of task.body.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try {
      const doc = JSON.parse(t);
      if (doc && doc.kind === 'hetero_dispatch' && typeof doc.repo === 'string' && doc.repo.trim()) return doc.repo;
    } catch { /* not the dispatch line */ }
  }
  return null;
}
function runRedo(o, start) {
  const redoModels = loadRedoModels();
  const childEnv = { ...process.env };
  if (redoModels) childEnv.AUTOPILOT_LOCAL_MODEL_ALLOW = redoModels.join(',');
  else delete childEnv.AUTOPILOT_LOCAL_MODEL_ALLOW;
  const branch = `redo/${o.task.slice(0, 10).toLowerCase()}-${Math.floor(start / 1000)}`;
  const { data, viaOffline } = fetchTaskShow(o.task, childEnv);
  const task = data.task && typeof data.task === 'object' ? data.task : data;
  // Top-level state first; when the payload is wrapped in `task`, read task.state.
  const state = typeof data.state === 'string' ? data.state : (typeof task.state === 'string' ? task.state : undefined);
  if (viaOffline) console.error('redo-dispatch: fleet task show failed, fell back to --offline; dispatching anyway');
  if (CLOSED_STATES.includes(state)) {
    console.log(JSON.stringify({ task: o.task, task_state: state,
      attempts: [{ model: null, status: 'task_closed', commit: null, exit_code: null, stderr: '', reason: '單已結束，不重做' }],
      branch, started_at_ms: start, ended_at_ms: Date.now(), trigger: o.trigger }));
    return;
  }
  if (!KNOWN_STATES.has(state)) console.error(`redo-dispatch: task state ${state === undefined ? 'missing' : JSON.stringify(state)} is unknown; dispatching anyway`);
  // 3-attempt cap: count this task's COMPLETED redo logs. A log carries ended_at_ms only once the
  // detached child finishes, so the --detach parent's own (empty) log never counts and the child
  // is what is measured. At the cap, record one cap_exceeded attempt and do not dispatch.
  const redoLogDir = path.join(process.env.AUTOPILOT_STATE_DIR || path.join(os.homedir(), '.autopilot'), 'state', 'redo-dispatch');
  // A foreground run leaves the same completion record the detached child's stdout line leaves
  // in the parent's log: the 3-attempt cap counts logs carrying ended_at_ms, so a foreground
  // redo counts too (01MAPPK3 review item 4 — before this, foreground calls bypassed the cap).
  // The detached child does not write one: its stdout already lands in the parent's log file.
  // task_closed and cap_exceeded are not redo attempts and never write.
  const writeCompletionLog = (resultDoc) => {
    if (process.env.REDO_DETACHED_CHILD === '1') return true;
    try {
      fs.mkdirSync(redoLogDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(redoLogDir, `${o.task}-${start}.log`), JSON.stringify(resultDoc), { mode: 0o600 });
      return true;
    } catch (err) { console.error(`redo-dispatch: completion record not written: ${err.message}`); return false; }
  };
  // Fail closed when the completion record cannot be written: emit only a record_failed
  // result (never the success shape) with ended_at_ms, and exit non-zero so the hook
  // treats it as redo-dispatch-failed (no stamp, not counted as handled).
  const emitRecordFailed = () => {
    console.log(JSON.stringify({ task: o.task,
      attempts: [{ model: null, status: 'record_failed', commit: null, exit_code: null, stderr: '', reason: 'completion record write failed' }],
      branch, started_at_ms: start, ended_at_ms: Date.now(), trigger: o.trigger }));
    process.exitCode = 1;
  };
  let completed = 0;
  try {
    for (const f of fs.readdirSync(redoLogDir)) {
      if (!f.startsWith(`${o.task}-`)) continue;
      let text; try { text = fs.readFileSync(path.join(redoLogDir, f), 'utf8'); } catch { continue; }
      if (/"ended_at_ms"\s*:/.test(text)) completed++;
    }
  } catch { /* no log dir yet: nothing completed */ }
  if (completed >= 3) {
    console.log(JSON.stringify({ task: o.task,
      attempts: [{ model: null, status: 'cap_exceeded', commit: null, exit_code: null, stderr: '', reason: 'redo cap 3 reached' }],
      branch, started_at_ms: start, ended_at_ms: Date.now(), trigger: o.trigger }));
    return;
  }
  const events = [...(Array.isArray(task.journal) ? task.journal : []), ...(Array.isArray(task.comments) ? task.comments : [])];
  const time = e => Date.parse(e.created_at || e.timestamp || e.at || e.updated_at || '') || 0;
  events.sort ( (a, b) => time(a) - time(b));
  const relevant = events.filter(e => /reopen|failed|ruling|result/i.test([e.type, e.event, e.action, e.result, e.status, e.tag, ...(Array.isArray(e.tags) ? e.tags : []), textOf(e)].join(' ')));
  const reason = relevant.length ? relevant[relevant.length - 1] : task.result;
  const all = [textOf(task.result), ...events.map(textOf)].filter(Boolean);
  // Base resolution. The continuation triggers (dispatch_failed/review_fix) keep working on the
  // branch the task was last on, so the branch name wins; reopen keeps the original order (a
  // Subject sha first). Both scanners are reused; origin/develop is the last resort.
  const scanSubject = texts => {
    for (const s of texts) { const m = s.match(/^Subject:\s*[^\s@]+@([0-9a-f]{7,40})\b/im); if (m) return m[1]; }
    return null;
  };
  const scanBranch = texts => {
    for (const s of texts) {
      // `branch: x`, `分支：x` and the `=`/full-width-＝ forms (the auto-dispatch task comment
      // writes branch=<name>) all count; a candidate containing `..` never does (01MAPPK3 item 2).
      const m = s.match(/(?:branch|分支)\s*[:：=＝]\s*[`"']?([A-Za-z0-9_][\w./-]*)/i);
      const raw = m?.[1];
      // Check `..` on the raw candidate BEFORE stripping trailing dots: `fix/xyz..` must
      // be rejected outright, not trimmed into a valid-looking `fix/xyz`.
      if (!raw || raw.includes('..')) continue;
      const candidate = raw.replace(/\.+$/, '');
      if (candidate) return candidate;
    }
    return null;
  };
  let base = o.base;
  if (!base) {
    const subjectTexts = all.slice().reverse();
    const branchTexts = events.map(textOf).reverse();
    base = (o.trigger === 'dispatch_failed' || o.trigger === 'review_fix')
      ? (scanBranch(branchTexts) || scanSubject(subjectTexts))
      : (scanSubject(subjectTexts) || scanBranch(branchTexts));
  }
  base ||= 'origin/develop';
  // 外派單 (hetero_dispatch) 只能在它自己的 repo 重派: --repo-root 的 origin
  // 正規化後與內文 repo 不同、或讀不到 origin, 一律不派, 記 repo_mismatch。
  // 沒有這種 JSON 時行為完全不變。留言只印正規化後的 owner/name, 不印原網址。
  const heteroRepo = heteroDispatchRepo(task);
  if (heteroRepo) {
    const origin = spawnSync('git', ['-C', o['repo-root'], 'remote', 'get-url', 'origin'], { encoding: 'utf8', timeout: 10000 });
    const actual = !origin.error && origin.status === 0 ? normalizeRepo(origin.stdout) : '';
    const expected = normalizeRepo(heteroRepo);
    if (!actual || !expected || actual !== expected) {
      console.error(`redo-dispatch: 外派單 repo (${expected || 'unknown'}) 與 --repo-root 的 origin (${actual || 'unknown'}) 不符; 不派, 請用 offload-intake 重跑`);
      try {
        spawnSync(process.env.FLEET_BIN || 'fleet', ['task', 'comment', o.task,
          `[自動派改] trigger=${o.trigger} branch=${branch} base=${base} model=null status=repo_mismatch commit=null repo_mismatch: 外派單 repo=${expected || 'unknown'} repo-root repo=${actual || 'unknown'}，請用 offload-intake 重跑`],
          { env: childEnv, encoding: 'utf8', timeout: 10000 });
      } catch { console.error('redo-dispatch: task comment failed; result unchanged'); }
      console.log(JSON.stringify({ task: o.task,
        attempts: [{ model: null, status: 'repo_mismatch', commit: null, exit_code: null, stderr: '', reason: 'repo_mismatch' }],
        branch, started_at_ms: start, ended_at_ms: Date.now(), trigger: o.trigger }));
      return;
    }
  }
  // 觸發內容: the dispatch-failure line or review body the hook captured, handed over as
  // --context-file. Missing or unreadable: warn on stderr and continue without it. reopen
  // never carries a context section (01MAPPK3 review item 1).
  let triggerContext = '';
  if (o['context-file'] && (o.trigger === 'dispatch_failed' || o.trigger === 'review_fix')) {
    try { triggerContext = fs.readFileSync(o['context-file'], 'utf8'); }
    catch (err) { console.error(`redo-dispatch: --context-file unreadable (${o['context-file']}): ${err.message}; continuing without 觸發內容`); }
  }
  // 第二道閘門：dispatch_failed 的 context 帶環境退件 token 時不派（PM 01MB204Z item 3）。
  if (o.trigger === 'dispatch_failed' && hasEnvReject(decodeJsonEscapes(triggerContext))) {
    console.error(`redo-dispatch: 環境退件不可觸發自動重派（context 帶環境原因 token）；不派`);
    process.exitCode = 1;
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redo-dispatch-'));
  const brief = path.join(dir, 'brief');
  const contextSection = triggerContext ? `\n觸發內容：\n${triggerContext}\n` : '';
  const baseBrief = `Fleet-Task: ${o.task}\nTrigger: ${o.trigger}\n\n${task.body || task.description || ''}\n\n退回原因與失敗輸出：\n${textOf(reason)}\n${textOf(task.result)}\n${contextSection}\n逐條修正；每條補上撤銷修正就會失敗的測試；不放寬閘門；最後一行 SCOPE: <改動檔>。\n禁止讀取使用者設定目錄、憑證、端點環境檔或轉錄。\n`;
  fs.writeFileSync(brief, baseBrief, { mode: 0o600 });
  const attempts = [];
  // Preflight with the same local-slot probe resolve-dispatch.sh uses (scripts/lib/local-impl-slot.js
  // --probe-only --role implementer, which dispatch-hetero's local-first path consults). Not ready:
  // record no_local_engine once and do not burn two dispatch attempts on an unavailable engine.
  // AUTOPILOT_LOCAL_FIRST=0 skips the probe (dispatch-hetero then does not probe either).
  if ((process.env.AUTOPILOT_LOCAL_FIRST ?? '1') !== '0') {
    const slotBin = process.env.AUTOPILOT_LOCAL_SLOT_BIN || path.join(__dirname, 'lib', 'local-impl-slot.js');
    const probe = spawnSync(process.execPath, [slotBin, '--probe-only', '--role', 'implementer'],
      { env: childEnv, encoding: 'utf8', timeout: 20000, maxBuffer: 4 * 1024 * 1024 });
    if (probe.status !== 0) {
      const probeErr = probe.error ? `spawn:${probe.error.code || 'error'}` : '';
      attempts.push({ model: null, status: 'no_local_engine', commit: null,
        exit_code: typeof probe.status === 'number' ? probe.status : null,
        stderr: (probeErr || String(probe.stderr ?? '')).slice(0, STDERR_LIMIT),
        reason: probeErr ? probeErr.split(':')[0] : probeReason(probe) });
      const resultDoc = { task: o.task, attempts, branch, started_at_ms: start, ended_at_ms: Date.now(), trigger: o.trigger };
      if (!writeCompletionLog(resultDoc)) { emitRecordFailed(); return; }
      console.log(JSON.stringify(resultDoc));
      return;
    }
  }
  try {
    // Role-only: dispatch-hetero gets no --runner/--model/--endpoint/--effort, so the published
    // list picks the engine. A digest lock held by another dispatch is waited out and re-issued
    // (never counted as an attempt); a no_op is re-issued once on a different engine. Anything
    // else is recorded once — no third engine, no wider retry.
    const dispatchArgs = promptFile => ['--fleet-task', o.task, '--branch', branch, '--base', base, '--prompt-file', promptFile, '--repo-root', o['repo-root'], '--timeout', '1800', '--no-campaign',
      // A reopened ticket was sent back after its commit landed, so already_merged is expected there.
      ...(o.trigger === 'reopen' ? ['--allow-merged'] : [])];
    const bin = process.env.DISPATCH_HETERO || path.join(__dirname, 'dispatch-hetero.sh');
    const laneBusyDelay = envNonNegativeInt('REDO_LANE_BUSY_DELAY_MS', 5000);
    const laneBusyRetries = envNonNegativeInt('REDO_LANE_BUSY_RETRIES', 2);
    // One dispatch call, retried while the lane is held. Returns the last run/result pair; the
    // caller reads isLaneBusy off it to tell "waited and still busy" from a real answer.
    const dispatch = (promptFile, env) => {
      const args = dispatchArgs(promptFile);
      let run, result;
      for (let tries = 0; ; tries++) {
        run = spawnSync(bin, args, { env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
        // Parse stdout first: dispatch-hetero prints its result JSON even on a non-zero exit
        // (engine_unavailable etc.), and that JSON carries the reason. Only a crashed or non-JSON
        // run falls back to the plain-failure contract.
        try { result = parseJson(run.stdout || ''); } catch (_) { result = null; }
        if (run.error || !result || typeof result.status !== 'string') result = { status: 'failure', commit: null };
        if (!isLaneBusy(result, run) || tries >= laneBusyRetries) return { run, result };
        // Still held: wait and re-issue. Nothing is recorded until the lane answers.
        console.error(`redo-dispatch: lane busy (digest lock held); retry ${tries + 1}/${laneBusyRetries} after ${laneBusyDelay}ms`);
        sleepSync(laneBusyDelay);
      }
    };
    const first = dispatch(brief, childEnv);
    const firstAttempt = buildAttempt(first.result, first.run);
    // The lane never freed up. Print the result but leave out ended_at_ms and skip the
    // completion record: the 3-attempt cap counts records carrying ended_at_ms, and a queued
    // redo has not spent one of its three slots.
    if (isLaneBusy(first.result, first.run)) {
      attempts.push(firstAttempt);
      console.log(JSON.stringify({ task: o.task, attempts, branch, started_at_ms: start, trigger: o.trigger }));
      process.exitCode = LANE_BUSY_EXIT;
      return;
    }
    attempts.push(firstAttempt);
    if (firstAttempt.status === 'no_op') {
      // Two no_op rounds in a row mean the engine picked had nothing to do. Re-issue once: the
      // brief carries the first round's full reason, and the allow list drops the engine that
      // already answered so a different candidate is chosen. Still role-only. When no known
      // eligible alternative remains (engineSwitchEnv returns null: unknown model, a caller
      // allow list that excludes every candidate, or an unreadable routing table), record
      // switch_unavailable on the first attempt and stop — a second dispatch would pick the
      // same engine again (01MB34Q1 terra review item 2).
      const switchEnv = engineSwitchEnv(childEnv, firstAttempt.model);
      if (switchEnv === null) {
        firstAttempt.switch_unavailable = true;
      } else {
        const noOpBrief = path.join(dir, 'brief-2');
        const why = firstAttempt.full_reason || firstAttempt.reason;
        fs.writeFileSync(noOpBrief, `${baseBrief}\n## 上次 no_op 原因\n${why}\n`, { mode: 0o600 });
        const second = dispatch(noOpBrief, switchEnv);
        if (isLaneBusy(second.result, second.run)) {
          attempts.push(buildAttempt(second.result, second.run));
          console.log(JSON.stringify({ task: o.task, attempts, branch, started_at_ms: start, trigger: o.trigger }));
          process.exitCode = LANE_BUSY_EXIT;
          return;
        }
        attempts.push(buildAttempt(second.result, second.run));
      }
    }
    const resultDoc = { task: o.task, attempts, branch, started_at_ms: start, ended_at_ms: Date.now(), trigger: o.trigger };
    if (!writeCompletionLog(resultDoc)) { emitRecordFailed(); return; }
    console.log(JSON.stringify(resultDoc));
    // One line back on the ticket once the dispatch is done (committed or not). A comment
    // failure is a stderr warning only: the result JSON above is already out, exit code unchanged.
    if (process.env.REDO_TASK_COMMENT !== '0') {
      const attempt = attempts.at(-1);
      const comment = `[自動派改] trigger=${o.trigger} branch=${branch} base=${base} model=${attempt.model ?? 'null'} status=${attempt.status} commit=${attempt.commit ?? 'null'}`;
      try {
        const res = spawnSync(process.env.FLEET_BIN || 'fleet', ['task', 'comment', o.task, comment], { env: childEnv, encoding: 'utf8', timeout: 10000 });
        if (res.error || res.status !== 0) console.error('redo-dispatch: task comment failed; result unchanged');
      } catch { console.error('redo-dispatch: task comment failed; result unchanged'); }
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
try { main(); } catch (e) { console.error(`redo-dispatch: ${e.message}`); process.exitCode = 1; }
