'use strict';

// scripts/lib/dispatch-usage.js — the dispatch usage ledger writer (schema dispatch_usage/1).
//
// A start row is appended when a dispatch starts (status "running", ended_at null, usage null) and one more row
// per finished dispatch, to <state_dir>/dispatch-usage-YYYYMM.jsonl (state_dir is lib/state-dir.js: AUTOPILOT_STATE_DIR, else
// $XDG_STATE_HOME/autopilot, else ~/.local/state/autopilot; persistent, never tmpfs; YYYYMM is UTC, taken from started_at so every row of a run lands in one file, from ended_at only
// when started_at is null). Rows of the same run_id are read by the consumer as "last row wins". Fleet only reads this file.
// account on every row: lib/account-alias.js (claude family acct-<hash>, codex codex-<hash>, endpoint runners
// local:<courier> or the endpoint name, other runners the runner name).
//
//   node scripts/lib/dispatch-usage.js append --from-result <result.json|-> --role <role> [flags]
//   node scripts/lib/dispatch-usage.js start --role <role> --run-id <id> --runner <r> [--model <m>] [flags]
//
//   --run-id --parent-run-id --root-run-id --started-at <epoch> --ended-at <epoch> --wall-secs <n>
//   --usage-json '<object>'      (raw usage with missing keys null; preferred over the result's usage, which a rail may have zero-filled)
//   --provider-session-id <id>   (claude-family runners: the child Claude session id, NOT in the result JSON)
//   --endpoint <name>            (named endpoint the run was sent to)   --runner/--model override the result's
//   --served-runner --served-model --served-endpoint --fallbacks-json '[{runner,model,endpoint,reason}]'
//   --lane --upstream-task-id --upstream-message-id --requester-member --brief-file <path>   (env fallbacks: AUTOPILOT_DISPATCH_LANE,
//   AUTOPILOT_LANE, AUTOPILOT_UPSTREAM_TASK_ID, AUTOPILOT_UPSTREAM_MESSAGE_ID, AUTOPILOT_REQUESTER_MEMBER, AUTOPILOT_DISPATCH_BRIEF_FILE)
// requester.lane: --lane, else AUTOPILOT_DISPATCH_LANE, else AUTOPILOT_LANE, else the brief's `Lane:` line (first 8
// lines, including a pipe-joined `Engine: … | Lane: slug` header), else the last `/` segment of the fleet seat,
// else of requester.member. Never an Agent description. Invalid slug -> null.
// seat (row field, additive): the dispatching session's fleet address (env FLEET_ADDRESS family, else the session identity,
// else — when the upstream task is known — the task's assignee address via `fleet task show`, else null).
// seat_source (row field, additive): "env" | "session" | "upstream_assignee", null when the seat is unknown.
// upstream.task_id: --upstream-task-id, AUTOPILOT_UPSTREAM_TASK_ID, AUTOPILOT_FLEET_TASK, then the `Fleet-Task: <ULID>` line of
// the brief file; null when none. requester.member defaults to the seat.
// fleet_task (row field): the same id as upstream.task_id (an explicit fleet_task wins, e.g. the Agent/Task hooks);
// null when neither source knows it. Cost-by-task readers key on fleet_task, so a finished row must carry it on
// the same row as its tokens, never only on the done rows the hooks write.
//
// Rules: unknown is null, never 0; no token or credential value is ever copied (the row is built from a fixed
// field whitelist, error text and logs are not copied); usage is never estimated (usage_source says where it
// came from). Writing never throws and the CLI always exits 0: a failed write prints one "dispatch-usage: warn"
// line on stderr and the dispatch result is untouched. AUTOPILOT_DISPATCH_USAGE=off disables it.
//
// Node >= 20.10, built-ins only.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { stateDir } = require('./state-dir');
const { classifyFleetRead } = require('./pm-readback');
const { claudeAccount, codexAccount } = require('./account-alias');
const { fleetTask, memberFor, memberAddress } = require('./event-attribution');
const { bin: fleetBin } = require('./fleet-task');
const { normalizeList: normalizePerRequestTokens, KEYS: PER_REQUEST_KEYS } = require('./per-request-tokens');

const SCHEMA = 'dispatch_usage/1';
const ROLES = ['reviewer', 'implementer', 'consult', 'exam', 'author', 'plan-review', 'other'];
const USAGE_SOURCES = ['provider_response', 'transcript', 'none'];
const SEAT_SOURCES = ['env', 'session', 'upstream_assignee'];
const USAGE_KEYS = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'reasoning_tokens'];
// thinking_tokens is agy's name for the reasoning share. It is recorded as its own column and never
// added into a total: agy's output_tokens already contains the thinking (measured), so any sum that
// adds both would count it twice.
const USAGE_ALIASES = { cache_read_tokens: 'cache_read_input_tokens', cache_write_tokens: 'cache_creation_input_tokens', thinking_tokens: 'reasoning_tokens' };
// Runners that run the claude CLI: their child session id is the dedupe key against the Claude transcript.
const CLAUDE_FAMILY = ['claude', 'claude-native', 'cc-shim', 'claude-code'];
const ACCOUNT_RE = /^[A-Za-z0-9_.-]+(:[A-Za-z0-9_.@-]+)?$/;

const isInt = (v) => Number.isInteger(v) && v >= 0;
const str = (v) => (typeof v === 'string' && v.length > 0 ? v : null);
const intOrNull = (v) => (isInt(v) ? v : null);
const numOrNull = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

// ---- account mapping -------------------------------------------------------------------------------------
// accountFor({runner, endpoint, endpointLocal, courier, claudeAccount, codexAccount}) -> alias string or null.
//   named endpoint on a private/loopback address  -> local:<courier name>   (courier "<ns>/<courier>"; unknown -> null)
//   named endpoint elsewhere (glm, minimax, ...)  -> <endpoint name>
//   claude family without an endpoint             -> claudeAccount           (acct-<hash> or the AUTOPILOT_ACCOUNT value)
//   codex                                         -> codexAccount            (codex-<hash>; no codex dir -> null)
//   every other single-account runner             -> the runner name
// Never a credential: only names go in.
function accountFor(o) {
  const x = o || {};
  const runner = str(x.runner);
  const endpoint = str(x.endpoint);
  if (endpoint) {
    if (x.endpointLocal) {
      const courier = str(x.courier);
      const name = courier ? courier.split('/').pop() : null;
      return name ? `local:${name}` : null;
    }
    return endpoint;
  }
  if (!runner) return null;
  if (CLAUDE_FAMILY.includes(runner)) return str(x.claudeAccount);
  if (runner === 'codex') return str(x.codexAccount);
  return runner;
}

// ---- row ---------------------------------------------------------------------------------------------------
function normalizeUsage(u) {
  const out = {};
  for (const k of USAGE_KEYS) out[k] = null;
  if (u && typeof u === 'object' && !Array.isArray(u)) {
    const keys = Object.keys(u);
    // Canonical keys first, aliases second: an alias (thinking_tokens -> reasoning_tokens) only fills a
    // field the canonical key left empty. A reasoning_tokens value already present in the same usage
    // is never overwritten by the alias, whatever the key order.
    for (const k of keys) {
      if (USAGE_KEYS.includes(k) && isInt(u[k])) out[k] = u[k];
    }
    for (const k of keys) {
      const target = USAGE_ALIASES[k];
      if (target && out[target] === null && isInt(u[k])) out[target] = u[k];
    }
  }
  return out;
}

function normalizeRole(r) {
  return ROLES.includes(r) ? r : 'other';
}

function normalizeFallbacks(list) {
  if (!Array.isArray(list)) return [];
  return list.map((f) => {
    const g = f && typeof f === 'object' ? f : {};
    return {
      runner: str(g.runner), model: str(g.model),
      account: str(g.account) || accountFor({ runner: g.runner, endpoint: g.endpoint, endpointLocal: g.endpointLocal, courier: g.courier, claudeAccount: g.claudeAccount, codexAccount: g.codexAccount }),
      reason: str(g.reason),
    };
  });
}

// input: flat object (see rowFromResult). Missing means null. Returns the row object (not yet validated).
// Task size label: only XS|S|M|L|XL (or the literal "unknown" a dispatcher records when neither the
// --size flag, the task book nor the task ticket named one — task 01MASSMV6GZ231ZP3GB69SF3RZ);
// anything else (absent, unknown value) is null; never guessed.
// S_compile is graded as S.
const SIZES = ['XS', 'S', 'M', 'L', 'XL'];
function normalizeSize(v) {
  if (typeof v !== 'string') return null;
  if (v === 'unknown') return v;
  if (v === 'S_compile') return 'S';
  return SIZES.includes(v) ? v : null;
}

function normalizeRow(i) {
  const x = i || {};
  const usage = normalizeUsage(x.usage);
  const anyUsage = USAGE_KEYS.some((k) => usage[k] !== null);
  let usageSource = USAGE_SOURCES.includes(x.usage_source) ? x.usage_source : (anyUsage ? 'provider_response' : 'none');
  if (!anyUsage) usageSource = 'none';
  const endedAt = intOrNull(x.ended_at);
  const wall = intOrNull(x.wall_secs);
  let startedAt = intOrNull(x.started_at);
  if (startedAt === null && endedAt !== null && wall !== null) startedAt = endedAt - wall;
  const runner = str(x.runner);
  const model = str(x.model);
  const account = str(x.account);
  const served = x.served_by && typeof x.served_by === 'object' ? x.served_by : {};
  return {
    schema: SCHEMA,
    run_id: str(x.run_id),
    parent_run_id: str(x.parent_run_id),
    root_run_id: str(x.root_run_id),
    started_at: startedAt,
    ended_at: endedAt,
    courier: str(x.courier),
    seat: str(x.seat),
    seat_source: SEAT_SOURCES.includes(x.seat_source) ? x.seat_source : null,
    os_user: str(x.os_user),
    host: str(x.host),
    requester: {
      member: str(x.requester_member),
      session_id: str(x.requester_session_id),
      lane: str(x.lane),
    },
    upstream: { task_id: str(x.upstream_task_id), message_id: str(x.upstream_message_id) },
    role: normalizeRole(x.role),
    subagent_type: str(x.subagent_type),
    runner,
    model,
    usd: numOrNull(x.usd),
    account,
    served_by: {
      runner: str(served.runner) || runner,
      model: str(served.model) || model,
      account: str(served.runner) ? str(served.account) : (str(served.account) || account),
    },
    fallbacks: normalizeFallbacks(x.fallbacks),
    usage,
    usage_source: usageSource,
    status: str(x.status),
    wall_secs: wall,
    timed_out: typeof x.timed_out === 'boolean' ? x.timed_out : null,
    error_category: str(x.error_category),
    provider_session_id: str(x.provider_session_id),
    branch: str(x.branch),
    base: str(x.base),
    commit: str(x.commit),
    sandbox_blocked_writes: intOrNull(x.sandbox_blocked_writes),
    per_request_tokens: normalizePerRequestTokens(x.per_request_tokens),
    size: normalizeSize(x.size),
    entry: str(x.entry),
    // Same task id as upstream.task_id: rail rows arrive with only upstream_task_id set, hook rows with only
    // fleet_task set. The explicit value wins; neither source known means null, never a guess.
    fleet_task: str(x.fleet_task) || str(x.upstream_task_id),
    model_source: str(x.model_source),
    engine_source: ['explicit', 'override', 'default', 'builtin'].includes(x.engine_source) ? x.engine_source : null,
    // cloud | local by destination (route-table engineScope), so a record says
    // whether the engine left this machine; null when no destination was named.
    engine_scope: x.engine_scope === 'cloud' || x.engine_scope === 'local' ? x.engine_scope : null,
    model_source: str(x.model_source),
    engine_config_version: typeof x.engine_config_version === 'number' ? x.engine_config_version : null,
    engine_config_item: str(x.engine_config_item),
    item_key: str(x.item_key),
  };
}

// Returns null when the row is valid, else one reason string.
function validateRow(row) {
  if (!row || typeof row !== 'object') return 'row_not_object';
  if (row.schema !== SCHEMA) return 'bad_schema';
  if (!str(row.run_id)) return 'run_id_missing';
  if (!ROLES.includes(row.role)) return 'bad_role';
  if (!str(row.runner)) return 'runner_missing';
  if (row.status === 'running') {
    if (row.ended_at !== null) return 'running_row_has_ended_at';
    if (!isInt(row.started_at)) return 'running_row_needs_started_at';
  } else if (!isInt(row.ended_at)) return 'ended_at_not_epoch_int';
  if (row.started_at !== null && !isInt(row.started_at)) return 'started_at_not_epoch_int';
  if (row.usd !== undefined && row.usd !== null && (typeof row.usd !== 'number' || !Number.isFinite(row.usd) || row.usd < 0)) return 'usd_not_number_or_null';
  if (!USAGE_SOURCES.includes(row.usage_source)) return 'bad_usage_source';
  for (const k of USAGE_KEYS) {
    if (row.usage[k] !== null && !isInt(row.usage[k])) return `usage_${k}_not_int_or_null`;
  }
  const anyUsage = USAGE_KEYS.some((k) => row.usage[k] !== null);
  if (row.usage_source === 'none' && anyUsage) return 'usage_present_but_source_none';
  if (row.usage_source !== 'none' && !anyUsage) return 'usage_source_set_but_usage_empty';
  for (const a of [row.account, row.served_by && row.served_by.account]) {
    if (a !== null && !ACCOUNT_RE.test(a)) return 'bad_account';
  }
  if (!Array.isArray(row.fallbacks)) return 'fallbacks_not_array';
  // Dedupe key: a claude-family row that claims provider usage must name the child Claude session.
  if (CLAUDE_FAMILY.includes(row.runner) && row.usage_source !== 'none' && !row.provider_session_id) {
    return 'claude_family_missing_provider_session_id';
  }
  const prt = row.per_request_tokens;
  // Absent on older rows is the same as null. A present value must be null or an array of six-key objects.
  if (prt != null) {
    if (!Array.isArray(prt)) return 'per_request_tokens_not_array';
    for (const el of prt) {
      if (!el || typeof el !== 'object' || Array.isArray(el)) return 'per_request_tokens_elem';
      const keys = Object.keys(el);
      if (keys.length !== PER_REQUEST_KEYS.length || PER_REQUEST_KEYS.some((k) => !Object.prototype.hasOwnProperty.call(el, k))) {
        return 'per_request_tokens_keys';
      }
    }
  }
  return null;
}

// result: the parsed dispatch result JSON. ctx: the flag values (see header). Returns the flat input of normalizeRow.
function rowFromResult(result, ctx) {
  const r = result && typeof result === 'object' ? result : {};
  const c = ctx || {};
  const runner = str(c.runner) || str(r.runner);
  const model = str(c.model) || str(r.model) || str(r.engine);
  const endpoint = str(c.endpoint);
  return {
    run_id: str(c.run_id) || str(r.run_id),
    parent_run_id: c.parent_run_id,
    root_run_id: c.root_run_id,
    started_at: c.started_at,
    ended_at: c.ended_at,
    courier: c.courier,
    seat: c.seat,
    seat_source: c.seat_source,
    os_user: c.os_user,
    host: c.host,
    requester_member: c.requester_member,
    requester_session_id: c.requester_session_id,
    lane: c.lane,
    upstream_task_id: c.upstream_task_id,
    upstream_message_id: c.upstream_message_id,
    role: c.role,
    subagent_type: str(c.subagent_type) || str(r.subagent_type),
    runner,
    model,
    usd: c.usd !== undefined ? c.usd : (r.usd !== undefined ? r.usd : (r.total_cost_usd !== undefined ? r.total_cost_usd : r.cost_usd)),
    account: accountFor({ runner, endpoint, endpointLocal: c.endpointLocal, courier: c.courier, claudeAccount: c.claudeAccount, codexAccount: c.codexAccount }),
    served_by: {
      runner: str(c.served_runner),
      model: str(c.served_model),
      account: c.served_runner || c.served_endpoint
        ? accountFor({ runner: c.served_runner || runner, endpoint: c.served_endpoint, endpointLocal: c.servedEndpointLocal, courier: c.courier, claudeAccount: c.claudeAccount, codexAccount: c.codexAccount })
        : null,
    },
    fallbacks: c.fallbacks,
    usage: c.usage_json !== undefined && c.usage_json !== null ? c.usage_json : r.usage,
    usage_source: c.usage_source,
    status: str(c.status) || str(r.status),
    wall_secs: c.wall_secs !== undefined && c.wall_secs !== null ? c.wall_secs : r.wall_secs,
    timed_out: r.timed_out,
    error_category: r.error_category,
    provider_session_id: str(c.provider_session_id) || str(r.provider_session_id),
    branch: r.branch,
    base: r.base,
    commit: r.commit,
    sandbox_blocked_writes: r.sandbox_blocked_writes,
    per_request_tokens: r.per_request_tokens,
    size: c.size !== undefined && c.size !== null ? c.size : r.size,
    engine_source: str(c.engine_source) || r.engine_source,
    model_source: str(c.model_source) || str(r.model_source),
    engine_config_version: c.engine_config_version != null ? c.engine_config_version : r.engine_config_version,
    engine_config_item: str(c.engine_config_item) || r.engine_config_item,
    item_key: str(c.item_key) || r.item_key,
    entry: c.entry,
    fleet_task: c.fleet_task,
  };
}

// ---- writing ---------------------------------------------------------------------------------------------
function ledgerFileName(epoch) {
  const d = new Date(epoch * 1000);
  const ym = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  return `dispatch-usage-${ym}.jsonl`;
}

// Append one validated row. Never throws; returns { ok: true, file } or { ok: false, error }.
// Persistent state dir (lib/state-dir.js). An explicit AUTOPILOT_LIVE_DIR without AUTOPILOT_STATE_DIR is an
// isolation request (tests and probes pin only that one): honour it, never leak into the real state dir.
function ledgerDir(env) {
  if (!env.AUTOPILOT_STATE_DIR && env.AUTOPILOT_LIVE_DIR) return env.AUTOPILOT_LIVE_DIR;
  return stateDir(env);
}

// ---- board publish trigger ------------------------------------------------------------------------------------
// After every written row, scripts/dispatch-board-publish.js runs in the BACKGROUND: detached, stdio ignored,
// never waited on, so a slow or dead fleet can never delay or fail the ledger write. Throttle: at most one
// publish per 5 s per seat, keyed by the seat on a timestamp file in the state dir (dispatch-board-publish-
// <seat>.ts); a seat is a filesystem-unsafe string until proven otherwise, so it is hashed into the file name.
// AUTOPILOT_DISPATCH_BOARD_PUBLISH=off disables the trigger entirely (tests and probes).
const PUBLISH_THROTTLE_MS = 5000;

function publishThrottleFile(dir, seat) {
  const key = String(seat || 'none').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64);
  const digest = require('crypto').createHash('sha1').update(String(seat || 'none')).digest('hex').slice(0, 16);
  return path.join(dir, `dispatch-board-publish-${key}-${digest}.ts`);
}

// True when a publish may run now (and stamps the file); false when the last stamp is younger than 5 s.
// Never throws: an unreadable or unwritable stamp file means "publish now" (the writer's own row is the trigger).
function publishDue(dir, seat) {
  const file = publishThrottleFile(dir, seat);
  try {
    const st = fs.statSync(file);
    if (Date.now() - st.mtimeMs < PUBLISH_THROTTLE_MS) return false;
  } catch (_) { /* absent: due */ }
  try { fs.writeFileSync(file, `${Date.now()}\n`); } catch (_) { /* stamping failed: still publish */ }
  return true;
}

// dir is the directory the row was just written to (path.dirname of the ledger file), never a re-derivation
// from env: an explicit appendRow dir (opts.dir) is not inherited by the child, so stamping the throttle and
// pointing the child at ledgerDir(env) would read seat numbers from a different ledger than the write.
function spawnBoardPublish(env, seat, dir) {
  try {
    if (env.AUTOPILOT_DISPATCH_BOARD_PUBLISH === 'off') return;
    if (!publishDue(dir, seat)) return;
    // The publisher defaults to the same state dir, but the writer may write a dir the CHILD does not inherit
    // (an explicit --state-dir flag belongs to the writer only): point the child at the dir just written.
    const script = path.join(__dirname, '..', 'dispatch-board-publish.js');
    if (!fs.existsSync(script)) return;
    const child = require('child_process').spawn(process.execPath, [script], {
      detached: true, stdio: 'ignore', env: { ...env, AUTOPILOT_STATE_DIR: dir },
    });
    child.unref();
  } catch (_) { /* silent by contract: the ledger write is never affected */ }
}

function appendRow(row, opts) {
  try {
    const bad = validateRow(row);
    if (bad) return { ok: false, error: bad };
    const o = opts || {};
    const base = o.dir || ledgerDir(o.env || process.env);
    if (!o.dir) fs.mkdirSync(base, { recursive: true, mode: 0o700 });
    const file = path.join(base, ledgerFileName(row.started_at !== null ? row.started_at : row.ended_at));
    const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT, 0o600);
    try {
      const buf = Buffer.from(`${JSON.stringify(row)}\n`);
      // One write for the whole row: O_APPEND makes it atomic against a concurrent appender.
      const n = fs.writeSync(fd, buf, 0, buf.length);
      if (n !== buf.length) return { ok: false, error: 'short_write' };
    } finally {
      fs.closeSync(fd);
    }
    // The board publish trigger lives here (every written row), NOT in the CLI: the hooks that require this
    // module and call appendRow directly (agent-usage-close, dispatch-model-guard) write rows the same way.
    spawnBoardPublish(o.env || process.env, row.seat, path.dirname(file));
    return { ok: true, file };
  } catch (e) {
    return { ok: false, error: `write_failed (${String(e && e.code || e && e.message).slice(0, 80)})` };
  }
}

// ---- process facts (cached: at most one `fleet whoami` per process) --------------------------------------
let courierCache;
function courierFromFleet(env) {
  if (courierCache !== undefined) return courierCache;
  courierCache = null;
  try {
    const r = spawnSync((env && env.FLEET_BIN) || 'fleet', ['whoami'], { encoding: 'utf8', timeout: 4000, maxBuffer: 1024 * 1024, env });
    const tail = String(r.stderr || '').trim().split('\n').pop() || '';
    const kind = classifyFleetRead(r);
    if (kind.kind !== 'ok') {
      const sig = r.signal ? ` signal ${r.signal}` : '';
      warn(`fleet whoami 狀態未知${r.status != null ? ` exit ${r.status}` : ''}${sig}${tail ? `: ${tail}` : ''}。補救：重跑 fleet whoami。courier 留空，不記成沒有 courier。`);
    } else if (r.status === 0) {
      const ns = /^namespace:\s*(\S+)/m.exec(r.stdout || '');
      const cr = /^courier:\s*(\S+)/m.exec(r.stdout || '');
      if (ns && cr) courierCache = `${ns[1]}/${cr[1]}`;
    }
  } catch (e) { warn(`fleet whoami 狀態未知：${e && e.message ? e.message : e}`); }
  return courierCache;
}

// The dispatching session's seat address: env, else the session identity (fleet whoami --session, cached). null when unknown.
// seat_source: "env" when an env family member gave it, "session" when the session identity did, null when unknown.
// `task show` answers and the whoami probe are injectable (opts) so tests never spawn a fleet CLI.
function seatOf(env, opts = {}) {
  const e = env || {};
  const envHit = memberAddress(e.FLEET_ADDRESS) || memberAddress(e.AUTOPILOT_FLEET_ADDRESS) || memberAddress(e.FLEET_MEMBER) || memberAddress(e.FLEET_SEAT);
  if (envHit) return { seat: envHit, seat_source: 'env' };
  try {
    const sid = str(e.CLAUDE_CODE_SESSION_ID);
    if (!sid) return { seat: null, seat_source: null };
    const addr = memberFor({
      env: e, sessionId: sid,
      whoami: opts.whoami || ((s) => { const r = require('./fleet-task').whoamiSession(s, { env: e }); return r.ok ? r.address : null; }),
    });
    return { seat: addr, seat_source: addr ? 'session' : null };
  } catch (_) { return { seat: null, seat_source: null }; }
}

// Fallback seat for a row whose seat is empty but whose upstream task is known: the task's assignee address
// (`<fleet> task show <id> --json`, 5 s cap, silent on any failure). The @<session> suffix is dropped
// (memberAddress does it); anything non-triple stays null. Never throws. `task show` injectable via opts.show.
function seatOfTaskAssignee(env, taskId, opts = {}) {
  try {
    let text = null;
    if (typeof opts.show === 'function') text = opts.show(String(taskId));
    else {
      const r = spawnSync(fleetBin(env), ['task', 'show', String(taskId), '--json'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], env });
      if (!r || r.error || r.signal || r.status !== 0) return null;
      text = r.stdout;
    }
    const task = JSON.parse(String(text || ''));
    if (!task || typeof task !== 'object' || Array.isArray(task)) return null;
    return memberAddress(str(task.assignee_addr) || str(task.assignee));
  } catch (_) { return null; }
}

const FLEET_TASK_TEXT_RE = /^[ \t]*Fleet-Task:[ \t]*([0-9A-HJKMNP-TV-Z]{26})\b/m;
const LANE_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const LANE_LINE_RE = /^Lane:[ \t]*([A-Za-z0-9][A-Za-z0-9._-]{0,63})[ \t]*$/;

function laneSlug(v) {
  const s = str(v);
  if (!s) return null;
  const t = s.trim();
  return LANE_SLUG_RE.test(t) ? t : null;
}

// First `Lane: <slug>` in the brief head (first 8 lines). A pipe-joined header is split on `|`.
function laneFromText(text) {
  const lines = String(text == null ? '' : text).slice(0, 65536).split(/\r?\n/).slice(0, 8);
  for (const raw of lines) {
    const segs = raw.includes('|') ? raw.split('|').map((s) => s.trim()) : [raw.trim()];
    for (const line of segs) {
      const m = LANE_LINE_RE.exec(line);
      if (m) return m[1];
    }
  }
  return null;
}

function laneFromBrief(file) {
  if (!str(file)) return null;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(65536);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      return laneFromText(buf.toString('utf8', 0, n));
    } finally { fs.closeSync(fd); }
  } catch (_) { return null; }
}

// Last `/` segment of a fleet address, validated as a lane slug. Same fallback the calibration reader uses
// for old rows whose requester.lane is null.
function laneFromAddress(addr) {
  const s = str(addr);
  if (!s) return null;
  return laneSlug(s.trim().split('/').pop());
}

function resolveLane(args, env, addr) {
  return laneSlug(args && args.lane)
    || laneSlug(env && env.AUTOPILOT_DISPATCH_LANE)
    || laneSlug(env && env.AUTOPILOT_LANE)
    || laneFromBrief((args && str(args.brief_file)) || str(env && env.AUTOPILOT_DISPATCH_BRIEF_FILE))
    || laneFromAddress(addr && addr.seat)
    || laneFromAddress(addr && (addr.member || addr.requester_member));
}

// First `Fleet-Task: <ULID>` in the first 64 KiB of a string. null when absent.
function taskFromText(text) {
  const s = String(text == null ? '' : text).slice(0, 65536);
  const m = FLEET_TASK_TEXT_RE.exec(s);
  return m ? m[1] : null;
}

// Seat stamped on an Agent/Task usage row: env only, never a fleet CLI call.
function seatFromEnv(env) {
  const e = env || {};
  return str(e.FLEET_ADDRESS) || str(e.FLEET_MEMBER);
}

// entry column: autopilot-typed agents vs a bare Claude subagent.
function agentEntry(subagentType) {
  const t = str(subagentType);
  if (!t) return 'bare-subagent:general-purpose';
  if (t.startsWith('autopilot:')) return `autopilot-agent:${t}`;
  return `bare-subagent:${t}`;
}

// First `Fleet-Task: <ULID>` line of the brief (first 64 KiB); null when absent or unreadable.
function taskFromBrief(file) {
  if (!str(file)) return null;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(65536);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      return taskFromText(buf.toString('utf8', 0, n));
    } finally { fs.closeSync(fd); }
  } catch (_) { return null; }
}

function endpointIsLocal(name, env) {
  try {
    const script = path.join(__dirname, '..', 'resolve-endpoint.sh');
    const r = spawnSync('bash', [script, name], { encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'], env });
    const m = /"transport_security":"([^"]*)"/.exec(r.stdout || '');
    return !!m && m[1] === 'plaintext_private';
  } catch (_) { return false; }
}

// ---- CLI ---------------------------------------------------------------------------------------------------
function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2).replace(/-/g, '_');
    out[key] = i + 1 < argv.length && !argv[i + 1].startsWith('--') ? argv[++i] : '';
  }
  return out;
}

function epochOrNull(v) {
  return v !== undefined && /^[0-9]+$/.test(String(v)) ? Number(v) : null;
}

// DISPATCH_QUIET=1: the caller reads the wrapper's stderr as data (dispatch-plan-review digests it), so warnings stay off it.
function warn(msg) {
  if (process.env.DISPATCH_QUIET) return;
  try { fs.writeSync(2, `dispatch-usage: warn: ${msg}\n`); } catch (_) { /* nothing left to do */ }
}

// cloud | local for a dispatch record, via the ONE destination judgment in
// lib/route-table.js (engineScope). A helper failure keeps null, never a guess.
function engineScopeFor(args, env) {
  try {
    return require('./route-table').engineScope({ runner: str(args.runner), model: str(args.model), endpoint: str(args.endpoint) }, env) || null;
  } catch (_) { return null; }
}

function runAppend(args, env, nowSecs, isStart) {
  if (env.AUTOPILOT_DISPATCH_USAGE === 'off') return { ok: true, skipped: true };
  let result = null;
  if (!isStart && args.from_result) {
    const raw = args.from_result === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(args.from_result, 'utf8');
    try { result = JSON.parse(raw); } catch (_) { return { ok: false, error: 'result_not_json' }; }
  }
  const endpoint = str(args.endpoint);
  const servedEndpoint = str(args.served_endpoint);
  let fallbacks = null;
  if (args.fallbacks_json) { try { fallbacks = JSON.parse(args.fallbacks_json); } catch (_) { return { ok: false, error: 'fallbacks_not_json' }; } }
  let usageJson = null;
  if (args.usage_json) { try { usageJson = JSON.parse(args.usage_json); } catch (_) { return { ok: false, error: 'usage_json_not_json' }; } }
  const courier = courierFromFleet(env);
  const seatHit = seatOf(env);
  const noNone = (v) => (str(v) === 'none' ? null : str(v));
  const upstreamTask = noNone(args.upstream_task_id) || noNone(env.AUTOPILOT_UPSTREAM_TASK_ID) || fleetTask(env.AUTOPILOT_FLEET_TASK)
    || taskFromBrief(str(args.brief_file) || str(env.AUTOPILOT_DISPATCH_BRIEF_FILE));
  // Every row should carry a seat: when env/session gave none but the upstream task is known, the task's
  // assignee is the dispatching seat (silent, 5 s cap, stays null on any failure).
  let seat = seatHit.seat;
  let seatSource = seatHit.seat_source;
  if (!seat && upstreamTask) {
    const assigneeSeat = seatOfTaskAssignee(env, upstreamTask);
    if (assigneeSeat) { seat = assigneeSeat; seatSource = 'upstream_assignee'; }
  }
  const ctx0 = { claudeAccount: claudeAccount(env), codexAccount: codexAccount(env) };
  const requesterMember = str(args.requester_member) || str(env.AUTOPILOT_REQUESTER_MEMBER) || seat;
  const ctx = {
    role: args.role, subagent_type: str(args.subagent_type), run_id: str(args.run_id), parent_run_id: str(args.parent_run_id), root_run_id: str(args.root_run_id),
    usd: args.usd !== undefined && args.usd !== '' ? Number(args.usd) : undefined,
    status: isStart ? 'running' : null,
    started_at: epochOrNull(args.started_at) !== null ? epochOrNull(args.started_at) : (isStart ? nowSecs : null),
    ended_at: isStart ? null : (epochOrNull(args.ended_at) !== null ? epochOrNull(args.ended_at) : nowSecs),
    wall_secs: epochOrNull(args.wall_secs),
    runner: str(args.runner), model: str(args.model), endpoint,
    endpointLocal: endpoint ? endpointIsLocal(endpoint, env) : false,
    served_runner: str(args.served_runner), served_model: str(args.served_model), served_endpoint: servedEndpoint,
    servedEndpointLocal: servedEndpoint ? endpointIsLocal(servedEndpoint, env) : false,
    fallbacks: fallbacks === null ? null : fallbacks.map((f) => ({ ...f, endpointLocal: f && f.endpoint ? endpointIsLocal(f.endpoint, env) : false, courier, claudeAccount: ctx0.claudeAccount, codexAccount: ctx0.codexAccount })),
    provider_session_id: str(args.provider_session_id),
    usage_source: str(args.usage_source), usage_json: usageJson,
    courier, seat, seat_source: seatSource, os_user: os.userInfo().username, host: os.hostname() || str(env.HOSTNAME),
    requester_member: requesterMember,
    requester_session_id: str(env.CLAUDE_CODE_SESSION_ID),
    lane: resolveLane(args, env, { seat, member: requesterMember }),
    size: args.size !== undefined
      ? normalizeSize(str(args.size))
      : normalizeSize(str(env.AUTOPILOT_DISPATCH_SIZE) || str(env.AUTOPILOT_TASK_SIZE)),
    engine_source: str(args.engine_source), model_source: str(args.model_source), engine_scope: engineScopeFor(args, env), engine_config_version: args.engine_config_version !== undefined && args.engine_config_version !== '' ? Number(args.engine_config_version) : null, engine_config_item: str(args.engine_config_item), item_key: str(args.item_key),
    upstream_task_id: upstreamTask,
    upstream_message_id: str(args.upstream_message_id) || str(env.AUTOPILOT_UPSTREAM_MESSAGE_ID),
    ...ctx0,
  };
  return appendRow(normalizeRow(rowFromResult(result, ctx)), { env });
}

// ---- reading --------------------------------------------------------------------------------------------
// listRows(taskId, env) — every ledger row attributed to the fleet task (fleet_task, or
// upstream.task_id on rows written before the field existed), in file order (months ascending,
// lines in write order; the reader applies last-row-wins). The read-only counterpart of the
// removed dispatch start note: a run is located here instead (dispatch-hetero,
// 01MADH1YJND6JC30JQXR4DP99G). Never throws: a missing or unreadable state dir, a torn or
// foreign line — each is skipped silently.
function listRows(taskId, env) {
  const id = str(taskId);
  if (!id) return [];
  const dir = ledgerDir(env || process.env);
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((f) => /^dispatch-usage-\d{6}\.jsonl$/.test(f)).sort();
  } catch (_) {
    return [];
  }
  const rows = [];
  for (const name of names) {
    let text = '';
    try {
      text = fs.readFileSync(path.join(dir, name), 'utf8');
    } catch (_) {
      continue;
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        if (row && typeof row === 'object' && (row.fleet_task === id || (row.upstream && row.upstream.task_id === id))) {
          rows.push(row);
        }
      } catch (_) { /* torn or foreign line: skip */ }
    }
  }
  return rows;
}

function main(argv, env) {
  try {
    const cmd = argv[0];
    if (cmd === 'list') {
      const args = parseArgs(argv.slice(1));
      if (!str(args.task)) { warn('usage: dispatch-usage.js list --task <fleet task id>'); return 0; }
      for (const row of listRows(args.task, env || process.env)) {
        try { process.stdout.write(`${JSON.stringify(row)}\n`); } catch (_) { break; }
      }
      return 0;
    }
    if (cmd !== 'append' && cmd !== 'start') { warn('usage: dispatch-usage.js list --task <fleet task id> | append --from-result <file|-> --role <role> [flags] | start --role <role> --run-id <id> --runner <r> [flags]'); return 0; }
    const r = runAppend(parseArgs(argv.slice(1)), env || process.env, Math.floor(Date.now() / 1000), cmd === 'start');
    if (!r.ok) warn(r.error);
  } catch (e) {
    warn(String(e && e.message || e).slice(0, 120));
  }
  return 0;
}

module.exports = {
  SCHEMA, ROLES, USAGE_KEYS, CLAUDE_FAMILY, SEAT_SOURCES,
  accountFor, normalizeUsage, normalizeSize, normalizeRow, validateRow, rowFromResult, ledgerFileName, appendRow, courierFromFleet, listRows, main,
  taskFromText, taskFromBrief, laneFromText, laneFromBrief, laneFromAddress, resolveLane, seatFromEnv, agentEntry, seatOfTaskAssignee, publishDue, publishThrottleFile,
};

if (require.main === module) {
  // Exit via the exit code only after stderr is flushed: warn() uses writeSync, so nothing is left in a pipe.
  process.exitCode = main(process.argv.slice(2), process.env);
}
