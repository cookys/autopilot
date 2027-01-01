#!/usr/bin/env node
'use strict';

/**
 * pace-select.js — pace-aware non-Claude engine selector (PM 01M79D2S).
 *
 * Reads a capacity.pace/1 file, maps pools to engine keys via
 * scripts/lib/noncq-pools.json merged with routing-table.json `pace.pools`
 * (which supplies scarce pools such as "codex A" / "codex B" excluded from
 * noncq drain), determines role eligibility from an autopilot.qualified/1 file
 * when present (pass or provisional row matching pool runner + model; falls
 * back to routing-table.json#pace when missing, reporting qualified_source) minus
 * --exclude, checks endpoint readiness for any candidate pool with an
 * `endpoint` field via scripts/resolve-endpoint.sh, and selects the engine
 * whose best fresh pool has the largest quota score:
 * (100 - used_pct) / max(hours_to_reset, 1). Ties use larger linear-pace
 * slack (expected_pct - used_pct), then priority.<role> order.
 *
 * Rules:
 *   - Rows with class === "claude" are never candidates; class === "scarce"
 *     and class === "other" rows are read.
 *   - Candidate pools with `endpoint` must pass `resolve-endpoint.sh <endpoint>`
 *     (`ready === true`); otherwise the candidate is listed as
 *     `{ engine, reason: "endpoint_not_ready" }` and never chosen.
 *   - Fresh rows need finite used_pct, expected_pct and reset hours (or a future reset_at).
 *   - stale === true is usable as stale_recent only with finite used_pct, a
 *     future reset_at and seen_at within the last 24 h. Every fresh row ranks
 *     before every stale_recent row. Older/incomplete rows stay unknown.
 *   - A recent stale row may lack expected_pct: its slack stays unknown, never zero.
 *   - Alias pools sharing an engine key merge by quota score, then slack.
 *   - used_pct >= PACE_CEILING_PCT (routing-table.json#pace, default 100) is over_ceiling
 *     and cannot be selected automatically.
 *   - priority.<role> is only a tie-breaker, never a preference before quota.
 *   - A paid subscription without a weekly reading (routing-table.json#pace
 *     .paid_subscriptions) ranks BEFORE every engine with a reading while a concurrent
 *     slot is free (status paid_free_slot, reason paid_subscription_free_slot); among
 *     such seats the subscription whose weekly (monthly) reset comes first wins, unknown
 *     resets after known ones in the table's subscription order. An engine whose only
 *     reading is a 5-hour window counts as "no weekly reading" here, unless that window
 *     is 100% full and not yet reset (five_hour_full). codex joins this tier when even
 *     its fastest observed pace (pace.reading_pace, from the quota snapshot's reading
 *     history) cannot exhaust the remaining quota before reset
 *     (reason cannot_exhaust_before_reset); two readings at least 30 min apart are the
 *     evidence, anything less keeps the ordinary quota score.
 *   - filtered / stopped: engines dropped by a filter are reported, never silent.
 *     filtered carries {engine, key?, reason} — no_qualification_row (the qualification
 *     file has no row for the engine), kimi_broker_unreachable (set up but the broker
 *     cannot be reached) and kimi_broker_not_configured (never set up: no paths file,
 *     no env override, no default socket — 「Kimi 路徑沒設定」) today; stopped carries
 *     {engine, reason: "three_discards"} — the engine's last three ended dispatches in
 *     the dispatch-runs records all failed or produced no commit. Each entry also prints
 *     one stderr line.
 *   - WARN_*_low readings remain visible in low_keys; quota score sets rank.
 *   - The emitted `model` for agy comes from the fleet pool's runner default for the
 *     role first (`runnerDefaultModel('agy', <role>)`; builtin reviewer/author ->
 *     gemini-4-neon-high, implementer/default -> gemini-helium-low), else
 *     routing-table.json#pace `role_models.<role>.<key>`, else the pool entry's
 *     model; the fleet rename table applies to agy output last, and an explicitly
 *     named `--model` seat never takes the default (it is only renamed). Other keys
 *     emit `role_models.<role>.<key>` when present (codex -> gpt-6.1-terra), else
 *     the pool entry's model. An unpinned `--dispatch` (no named runner/model/
 *     endpoint) may only emit `unpinned_seats` (grok-4.7/low, gpt-6.1-terra/low,
 *     gemini-helium-low/low, opencode-go/beam-free/default) and sets `effort`.
 *   - `reviewer_exclude` (implementer role only) lists the chosen key's family keys that a reviewer
 *     must not share. agy and agyclaude are different families (google vs
 *     anthropic), so choosing agy emits ["agy"] and never excludes agyclaude;
 *     callers pass it to a follow-up `--role reviewer --exclude <joined>`.
 *   - A pool with `available_dates_file` is offered only when today's Asia/Taipei
 *     date is a line of that file (one YYYY-MM-DD per line; blank lines and lines
 *     starting with # are ignored) AND its `available_window` holds. `~` expands
 *     to $HOME. AUTOPILOT_DS_SEAM_DAYS_FILE overrides the path. The file is read
 *     at pick time, never cached. Missing or unreadable: seam_days_unreadable.
 *     A non-blank non-comment line that is not YYYY-MM-DD: bad_available_dates.
 *     Date not listed: not_seam_day. Outside the window stays outside_window.
 *     Absent the key, the window rule is unchanged. A skipped seat is not chosen.
 *   - A pool flagged `cloud_cn` (cloud Chinese vendors) is never offered inside the
 *     game repos of routing-table.json#pace.cn_cloud_barred_repos (reason
 *     game_repo_cn_barred) — the repo is resolved with the CN dispatch gate's own
 *     judgment (lib/game-repo-gate.js), an unrecognizable repo counts as barred
 *     (fail closed), and the local GLM seat carries no flag and is unaffected.
 *   - If no candidate key has a usable reading, emit
 *     { engine: null, reason: "pace_unknown", low_keys: [], ... } and exit 3.
 *     If ceiling exclusions exhaust the candidates, reason is "over_ceiling".
 *
 * Behind-pace preference (cursor and kimi implementers only): when eligible and
 * behind pace, cursor or kimi gets a yes/no preference before normally-scored
 * candidates — never scaled or boosted proportionally by how many points behind
 * a pool is. A fresh pace row with finite used_pct and expected_pct wins
 * (`basis: "pace"`, behind = status `ALERT_behind` or `behind_early`; for kimi,
 * reading freshness is judged by row `seen_at` within 24 h, never by `reset_at`
 * or file mtime); otherwise scripts/lib/broker-run-pace.js counts today's
 * completed Asia/Taipei broker runs from the audit TSV (`basis: "proxy_runs"`,
 * expected_runs = daily_target * elapsed_day_fraction). The proxy measures runs
 * per day, not quota percent, and is retired automatically when a fresh reading
 * exists. Missing/unreadable audit -> `basis: "none"` and old fallback rules.
 *
 * Ahead-of-pace demotion: a candidate with a fresh `WARN_ahead` row is demoted
 * (`basis: "pace"`, `demoted: "ahead"`) and picked only if no non-ahead eligible
 * candidate exists. Missing or stale pace data causes no demotion.
 *
 * USAGE:
 *   node scripts/pace-select.js --role <reviewer|implementer|author>
 *     [--pace <pace.v1.json>] [--qualified <qualified.v1.json>]
 *     [--exclude k1,k2] [--json]
 *
 * Default source (task 01MASSMV6GZ231ZP3GB69SF3RZ): the live quota table `fleet seats --quota --json`
 * via lib/quota-table.js (60 s read cache). --pace / $AUTOPILOT_PACE_FILE pin a capacity.pace/1 file
 * instead (tests, replay, offline overrides).
 * Default --qualified: $AUTOPILOT_QUALIFIED_FILE, else $HOME/.autopilot/qualified.v1.json.
 *
 * --dispatch is the shell adapter: five newline-separated values (runner, model,
 * endpoint, full selector JSON, pace_choice JSON). It prints the selection to
 * stderr. --named-runner/--named-model emit only a fresh over-ceiling warning.
 * Missing/unreadable/invalid pace data emits pace_unknown and exits 0 with no
 * selection so rails retain their existing defaults. No capacity schema changes.
 * Task context: --prompt-file (repeatable) feeds the operator-based cloud gate before
 * ranking. --exclude-family and --exclude-model constrain reviewer retreats.
 * EXIT: 0 selected · 2 bad flags/config/schema · 3 no admissible quota reading.
 * Node >= 20.10, built-ins only.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  PACE_SCHEMA,
  SEEN_AT_FRESH_MS,
  finiteNum,
  isAheadPaceStatus,
  isFreshRowForKey,
  isSeenAtFresh,
} = require('./lib/pace-reading.js');
const { sameEngine, isChineseFamily } = require('./lib/engine-spelling.js');
const {
  normRunner,
  engineFamilyOf,
  REVIEWER_FAMILY_EXCLUDE,
  buildEngineTable,
  engineOrderRank,
  isEngineAvailable,
} = require('./lib/engine-table.js');
const { BEHIND_PACE_KEYS, evaluateBehindSignal } = require('./lib/broker-run-pace.js');
const { pace: loadRoutingPace } = require('./lib/routing-table.js');
const { renameModel, runnerDefaultModel } = require('./lib/model-pool.js');
const gameRepoGate = require('./lib/game-repo-gate.js');

const EXIT_OK = 0;
const EXIT_USAGE = 2;
const EXIT_PACE_UNKNOWN = 3;
const OVER_PACE_SLACK_FLOOR = -10;
// capacity pace.v1 rule: a non-Claude pool is "behind" from 20 points under the linear pace.
const GENERAL_BEHIND_MIN_SLACK = 20;
// Task 01MASSMV6GZ231ZP3GB69SF3RZ ordering: "at the current pace more than 10% of the
// window is left at reset" is a filter only — and it is skipped in the first 10% of the
// 7-day cycle, where a linear projection is noise.
const PROJECTED_REMAINING_FILTER_PCT = 10;
const CYCLE_FILTER_FLOOR_FRACTION = 0.1;
// route5b point 6: a subscription with expiry_window "five_hour" spends at most three
// picks per 5-hour window, then stops until the next window opens.
const FIVE_HOUR_EXPIRY_CAP = 3;

// behind = yes/no filter for the wasted-quota preference. Quota-table readings carry the
// linear projection (projected_remaining at reset, cycle_fraction of the 7-day window);
// rows without one fall back to the historical behind-slack bar.
function behindFilterHit(reading) {
  if (reading.projected_remaining === null || reading.projected_remaining === undefined) {
    return Number.isFinite(reading.slack) && reading.slack >= GENERAL_BEHIND_MIN_SLACK;
  }
  return reading.projected_remaining > PROJECTED_REMAINING_FILTER_PCT
    && !(Number.isFinite(reading.cycle_fraction) && reading.cycle_fraction < CYCLE_FILTER_FLOOR_FRACTION);
}
const QUALIFIED_SCHEMA = 'autopilot.qualified/1';
const VALID_QUALIFIED_RESULTS = new Set(['pass', 'fail', 'provisional']);

const PACE_SOURCE_LABEL = 'routing-table.json#pace';
const POOLS_PATH = path.join(__dirname, 'lib', 'noncq-pools.json');
const ROLES_PATH = path.join(__dirname, 'lib', 'routing-table.json');
const RESOLVE_ENDPOINT_SH = path.join(__dirname, 'resolve-endpoint.sh');
const ENDPOINT_PROBE_JS = path.join(__dirname, 'lib', 'endpoint-probe.js');

const USAGE_TEXT = [
  'usage: pace-select.js --role <role> [--pace <pace.v1.json>] [--qualified <qualified.v1.json>] [--exclude k1,k2] [--scope mechanical] [--now <ISO>] [--json]',
  '  --role R        Role to select for (reviewer|implementer|author; required)',
  '  --pace F        capacity.pace/1 file (default: $AUTOPILOT_PACE_FILE, else $HOME/projects/capacity/out/pace.v1.json)',
  '  --qualified F   autopilot.qualified/1 file (default: $AUTOPILOT_QUALIFIED_FILE, else $HOME/.autopilot/qualified.v1.json; falls back to routing-table.json#pace when missing)',
  '  --exclude k1,k2 Comma-separated engine keys to exclude',
  '  --scope S       Work scope; a cn_gate (Chinese-family restricted) seat is a candidate only with --scope mechanical',
  '  --now ISO       Clock for availability windows and seam-day dates (default: now)',
  '  --cn-limit-checked  Caller has already run the CN code-only limit check (e.g. via dispatch-hetero.sh); skip the built-in cn_code_only gate (default: gate on)',
  '  --no-local      Cloud-only: suppress the local-implementer rescue (used by the cloud fallback, which must not be steered back onto the local seat)',
  '  --json          Emit JSON output (default)',
  '',
].join('\n');

function usageError(message) {
  const err = new Error(message);
  err.exitCode = EXIT_USAGE;
  return err;
}

function resolveHome(env = process.env) {
  return (typeof env.HOME === 'string' && env.HOME.trim() !== '')
    ? env.HOME.trim()
    : os.homedir();
}

function expandHome(raw, env = process.env) {
  if (typeof raw !== 'string' || raw === '') return raw;
  const home = resolveHome(env);
  if (raw === '~') return home;
  if (raw.startsWith('~/') || raw.startsWith(`~${path.sep}`)) {
    return path.join(home, raw.slice(2));
  }
  return raw;
}

const LOW_STATUS_RE = /^WARN_.*_low$/;

function isLowStatus(status) {
  return typeof status === 'string' && LOW_STATUS_RE.test(status.trim());
}

function defaultPacePath(env = process.env) {
  if (typeof env.AUTOPILOT_PACE_FILE === 'string' && env.AUTOPILOT_PACE_FILE.trim() !== '') {
    return path.resolve(expandHome(env.AUTOPILOT_PACE_FILE.trim(), env));
  }
  return require('./lib/capacity-out.js').capacityOutFile('pace.v1.json', { ...env, HOME: resolveHome(env) });
}

function resolvePacePath(pacePath, env = process.env) {
  if (typeof pacePath === 'string' && pacePath.trim() !== '') {
    return path.resolve(expandHome(pacePath.trim(), env));
  }
  return defaultPacePath(env);
}

function readPaceFile(pacePath, env = process.env) {
  const resolvedPath = resolvePacePath(pacePath, env);
  let raw;
  try {
    raw = fs.readFileSync(resolvedPath, 'utf8');
  } catch (err) {
    return {
      ok: false,
      path: resolvedPath,
      status: err && err.code === 'ENOENT' ? 'missing' : 'unreadable',
      error: err && err.message ? err.message : 'unreadable',
      pace: null,
    };
  }
  let pace;
  try {
    pace = JSON.parse(raw);
  } catch (err) {
    return {
      ok: false,
      path: resolvedPath,
      status: 'invalid_json',
      error: err && err.message ? err.message : 'invalid JSON',
      pace: null,
    };
  }
  return { ok: true, path: resolvedPath, status: 'ok', error: null, pace };
}

function defaultQualifiedPath(env = process.env) {
  if (typeof env.AUTOPILOT_QUALIFIED_FILE === 'string' && env.AUTOPILOT_QUALIFIED_FILE.trim() !== '') {
    return path.resolve(expandHome(env.AUTOPILOT_QUALIFIED_FILE.trim(), env));
  }
  return path.join(resolveHome(env), '.autopilot', 'qualified.v1.json');
}

function readJsonObject(filePath, label) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    throw usageError(`${label} (${filePath}): ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw usageError(`${label} must be a JSON object`);
  }
  return parsed;
}

function loadPools(poolsPath = POOLS_PATH) {
  return readJsonObject(poolsPath, 'noncq-pools.json');
}

function loadRoles(rolesPath = ROLES_PATH) {
  if (!rolesPath || rolesPath === ROLES_PATH) {
    return loadRoutingPace();
  }
  return readJsonObject(rolesPath, PACE_SOURCE_LABEL);
}

function mergePools(pools, roles) {
  const rolePools = (
    roles
    && typeof roles.pools === 'object'
    && roles.pools !== null
    && !Array.isArray(roles.pools)
  )
    ? roles.pools
    : {};
  return { ...rolePools, ...pools };
}

function defaultCheckEndpoint(endpoint, env = process.env, entry = null) {
  if (typeof endpoint !== 'string' || endpoint.trim() === '') return false;
  const res = spawnSync('bash', [RESOLVE_ENDPOINT_SH, endpoint.trim()], {
    encoding: 'utf8',
    env,
    input: '',
  });
  if (res.error || res.status !== 0 || typeof res.stdout !== 'string') {
    return false;
  }
  let ready;
  try {
    const parsed = JSON.parse(res.stdout);
    ready = Boolean(parsed && parsed.ready === true);
  } catch (_err) {
    return false;
  }
  if (!ready) return false;
  // A pool entry with `probe_model` is also live-probed: GET <base>/models must answer 200 and list the model
  // (scripts/lib/endpoint-probe.js, 2 s budget). Anything but decision "ok" is offline, so a restricted seat
  // whose host is down is skipped, never waited for.
  const probeModel = entry && typeof entry.probe_model === 'string' ? entry.probe_model.trim() : '';
  if (probeModel === '') return true;
  const probe = spawnSync('node', [ENDPOINT_PROBE_JS, '--endpoint', endpoint.trim(), '--model', probeModel], {
    encoding: 'utf8',
    env,
    input: '',
    timeout: 10000,
  });
  if (probe.error || probe.status !== 0 || typeof probe.stdout !== 'string') return false;
  try {
    return JSON.parse(probe.stdout.trim()).decision === 'ok';
  } catch (_err) {
    return false;
  }
}

// `available_window` {tz, start:"HH:MM", end:"HH:MM"}: true when `now` falls in [start, end) on the wall clock
// of `tz`. A missing or malformed window never restricts (the entry has none).
function inAvailableWindow(windowSpec, now) {
  if (!windowSpec || typeof windowSpec !== 'object') return true;
  const hm = (v) => {
    const m = /^(\d{1,2}):(\d{2})$/u.exec(String(v || '').trim());
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
  };
  const start = hm(windowSpec.start);
  const end = hm(windowSpec.end);
  if (start === null || end === null) return true;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: windowSpec.tz || 'UTC', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now);
  const get = (t) => Number(parts.find((p) => p.type === t).value);
  const minutes = get('hour') * 60 + get('minute');
  return minutes >= start && minutes < end;
}

// Asia/Taipei calendar date for seam-day lists. The window's own tz is not reused:
// the file's contract is one YYYY-MM-DD in Asia/Taipei per line.
const SEAM_DAY_TZ = 'Asia/Taipei';
const SEAM_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function taipeiDate(now) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: SEAM_DAY_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t).value;
  return `${get('year')}-${get('month').padStart(2, '0')}-${get('day').padStart(2, '0')}`;
}

function isCalendarDate(text) {
  const m = SEAM_DAY_RE.exec(text);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

// null when the seat has no date list, or today's Asia/Taipei date is listed.
// Otherwise not_seam_day | seam_days_unreadable | bad_available_dates.
// The key absent (or null) is not a restriction, and the env override is ignored then.
// A present key that is empty or not a string fails closed (seam_days_unreadable).
function seamDayBlock(entry, now, env = process.env) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  if (!Object.prototype.hasOwnProperty.call(entry, 'available_dates_file') || entry.available_dates_file == null) {
    return null;
  }
  const spec = entry.available_dates_file;
  if (typeof spec !== 'string' || spec.trim() === '') return 'seam_days_unreadable';
  const override = env && typeof env.AUTOPILOT_DS_SEAM_DAYS_FILE === 'string'
    ? env.AUTOPILOT_DS_SEAM_DAYS_FILE.trim()
    : '';
  const raw = override !== '' ? override : spec.trim();
  let filePath;
  try {
    filePath = path.resolve(expandHome(raw, env || process.env));
  } catch (_err) {
    return 'seam_days_unreadable';
  }
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (_err) {
    return 'seam_days_unreadable';
  }
  const clock = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const today = taipeiDate(clock);
  let listed = false;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    if (!isCalendarDate(trimmed)) return 'bad_available_dates';
    if (trimmed === today) listed = true;
  }
  return listed ? null : 'not_seam_day';
}

function validRoleNames(roles) {
  return Object.keys(roles)
    .filter((k) => !k.startsWith('_') && Array.isArray(roles[k]))
    .sort();
}

function assertValidRole(roles, role) {
  if (
    typeof role !== 'string'
    || role.trim() === ''
    || role.startsWith('_')
    || !Object.prototype.hasOwnProperty.call(roles, role)
    || !Array.isArray(roles[role])
  ) {
    throw usageError(`--role must be one of ${validRoleNames(roles).join('|')} (got ${JSON.stringify(role)})`);
  }
}

function normalizeExclude(exclude) {
  if (exclude === undefined || exclude === null || exclude === '') return new Set();
  if (exclude instanceof Set) {
    return new Set([...exclude].map((s) => String(s).trim()).filter(Boolean));
  }
  if (Array.isArray(exclude)) {
    const out = new Set();
    for (const item of exclude) {
      for (const part of String(item).split(',')) {
        const k = part.trim();
        if (k) out.add(k);
      }
    }
    return out;
  }
  if (typeof exclude === 'string') {
    return new Set(exclude.split(',').map((s) => s.trim()).filter(Boolean));
  }
  throw usageError('--exclude must be a comma-separated string, array, or Set');
}

function qualifiedRoleMatches(rowRole, requestedRole) {
  if (rowRole === requestedRole) return true;
  if (requestedRole === 'author' && rowRole === 'verification_author') return true;
  return false;
}

function validateQualified(qualified) {
  if (
    !qualified
    || typeof qualified !== 'object'
    || Array.isArray(qualified)
    || qualified.schema !== QUALIFIED_SCHEMA
    || !Array.isArray(qualified.rows)
  ) {
    throw usageError(`qualified input must have schema ${JSON.stringify(QUALIFIED_SCHEMA)} and rows[]`);
  }
  for (let i = 0; i < qualified.rows.length; i += 1) {
    const row = qualified.rows[i];
    if (
      !row
      || typeof row !== 'object'
      || Array.isArray(row)
      || typeof row.engine !== 'string'
      || row.engine.trim() === ''
      || typeof row.runner !== 'string'
      || row.runner.trim() === ''
      || typeof row.role !== 'string'
      || row.role.trim() === ''
      || !VALID_QUALIFIED_RESULTS.has(row.result)
    ) {
      throw usageError(
        `qualified.rows[${i}] must have non-empty engine, runner, role, and result in pass|fail|provisional`,
      );
    }
  }
}

function poolEntryEligibleInQualified(entry, role, qualifiedRows) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  if (typeof entry.runner !== 'string' || typeof entry.model !== 'string') return false;
  const entryRunner = normRunner(entry.runner);
  const entryModel = entry.model.trim();
  if (!entryRunner || !entryModel) return false;

  for (const row of qualifiedRows) {
    if (row.result !== 'pass' && row.result !== 'provisional') continue;
    if (!qualifiedRoleMatches(row.role.trim(), role)) continue;
    if (normRunner(row.runner) !== entryRunner) continue;
    if (sameEngine(row.engine.trim(), entryModel)) return true;
  }
  return false;
}

// Noncq retains its strict freshness contract; only this selector admits recent stale rows.
// For kimi, reading freshness is judged by row seen_at within 24 h, never by reset_at or file mtime.
function quotaReading(row, now = new Date(), key = null) {
  const used = finiteNum(row.used_pct);
  if (used === null) return null;
  const clock = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const reset = typeof row.reset_at === 'string' ? Date.parse(row.reset_at) : NaN;
  if (key === 'kimi') {
    if (!isSeenAtFresh(row, clock)) return null;
    const expected = finiteNum(row.expected_pct);
    if (expected === null) return null;
    const hours = finiteNum(row.hours_to_reset)
      ?? (reset > clock.getTime() ? (reset - clock.getTime()) / 3600000 : null);
    return {
      pool: row.pool,
      used_pct: used,
      expected_pct: expected,
      slack: expected - used,
      hours_to_reset: hours,
      reset_at: Number.isFinite(reset) ? row.reset_at : null,
      status: 'fresh',
      score: hours !== null ? (100 - used) / Math.max(hours, 1) : 100 - used,
    };
  }
  if (![false, true].includes(row.stale)) return null;
  const seen = typeof row.seen_at === 'string' ? Date.parse(row.seen_at) : NaN;
  const age = clock.getTime() - seen;
  const recent = row.stale === true;
  if (recent && !(reset > clock.getTime() && age >= 0 && age <= SEEN_AT_FRESH_MS)) return null;
  const hours = finiteNum(row.hours_to_reset)
    ?? (reset > clock.getTime() ? (reset - clock.getTime()) / 3600000 : null);
  // A quota-table reading without a reset column still carries a usable remaining
  // share: it scores as its remaining percentage and never trips the projection filter.
  const expected = finiteNum(row.expected_pct);
  if (!recent && expected === null) return null;
  return { pool: row.pool, used_pct: used, expected_pct: expected,
    slack: expected === null ? null : expected - used, hours_to_reset: hours,
    reset_at: Number.isFinite(reset) ? row.reset_at : null,
    status: recent ? 'stale_recent' : 'fresh',
    score: hours !== null ? (100 - used) / Math.max(hours, 1) : 100 - used };
}

function compareDesc(aVal, bVal) {
  if (aVal === bVal) return 0;
  return bVal > aVal ? 1 : -1;
}

function compareReadings(a, b) {
  return (readingStatusRank(a) - readingStatusRank(b))
    || compareDesc(a.score, b.score)
    || compareDesc(a.slack ?? -Infinity, b.slack ?? -Infinity);
}

// Sort tier of a reading's status. A paid subscription with a free concurrent slot and no
// weekly reading ranks before every measured reading (its paid quota expires at reset —
// task 01MASSMV6GZ231ZP3GB69SF3RZ); measured fresh rows come next, then recent stale;
// schedule-only and the other observed-available seats rank after every measured reading.
function readingStatusRank(r) {
  if (r.status === 'paid_free_slot') return -1;
  if (['schedule_only', 'observed_available'].includes(r.status)) return 2;
  return Number(r.status === 'stale_recent');
}

// Same strict confirmed_at rule as run-approval.js validConfirmedAt: strict
// ISO 8601, a real calendar date, not in the future (checked against `nowMs`).
function validConfirmedAt(v, nowMs) {
  if (typeof v !== 'string') return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})$/.exec(v);
  if (!m) return false;
  const [y, mo, d, h, mi, se] = m.slice(1, 7).map(Number);
  if (mo < 1 || mo > 12 || h > 23 || mi > 59 || se > 59) return false;
  const cal = new Date(Date.UTC(y, mo - 1, d));
  if (cal.getUTCFullYear() !== y || cal.getUTCMonth() !== mo - 1 || cal.getUTCDate() !== d) return false;
  const tz = m[7];
  if (tz !== 'Z' && (Number(tz.slice(1, 3)) > 23 || Number(tz.slice(4, 6)) > 59)) return false;
  const t = Date.parse(v);
  return !Number.isNaN(t) && t <= nowMs;
}

// Owner confirmation for the claude-native implementer fallback: <HOME>/.autopilot/config.json,
// implementer_claude_native.confirmed_at. Same path rule as run-approval.js
// cnativeConfigPath — AUTOPILOT_CONFIG_FILE overrides are ignored here on
// purpose, so a caller cannot point the gate at a self-made confirmed config.
function claudeNativeConfirmedFromConfig(env, nowMs) {
  try {
    const file = path.join(resolveHome(env), '.autopilot', 'config.json');
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    const v = cfg && cfg.implementer_claude_native && cfg.implementer_claude_native.confirmed_at;
    return validConfirmedAt(v, nowMs);
  } catch {
    return false;
  }
}

function selectEngine({
  pace,
  pools,
  roles,
  role,
  exclude,
  checkEndpoint,
  files = [],
  excludeFamily,
  qualified,
  qualifiedSource,
  scope,
  now,
  env,
  cwd,
  dispatchCheap = false,
  paidSubs: paidSubsOverride = null,
  brokerAvailable: brokerAvailableOverride = null,
  // route5b point 8/12: a caller that has already judged the working copy's repo (the
  // offline replay, from the dispatch seat) passes the verdict here — true bars every
  // cloud_cn engine, false clears them — and the cwd-based resolution below never runs.
  // null (the default) keeps the existing cwd judgment for live callers, unchanged.
  cnRepoBarred: cnRepoBarredHint = null,
  cnLimitChecked = false,
  claudeNativeConfirmed,
  noLocal = false,
} = {}) {
  const resolvedEnv = env && typeof env === 'object' ? env : process.env;
  const resolvedPools = pools === undefined ? loadPools() : pools;
  const resolvedRoles = roles === undefined ? loadRoles() : roles;
  if (!resolvedPools || typeof resolvedPools !== 'object' || Array.isArray(resolvedPools)) {
    throw usageError('pools must be an object');
  }
  if (!resolvedRoles || typeof resolvedRoles !== 'object' || Array.isArray(resolvedRoles)) {
    throw usageError('roles must be an object');
  }
  if (checkEndpoint !== undefined && typeof checkEndpoint !== 'function') {
    throw usageError('checkEndpoint must be a function');
  }
  assertValidRole(resolvedRoles, role);

  const useQualified = qualified !== undefined && qualified !== null;
  if (useQualified) {
    validateQualified(qualified);
  }
  const resolvedQualifiedSource = useQualified
    ? (typeof qualifiedSource === 'string' && qualifiedSource.trim() !== ''
      ? qualifiedSource
      : 'qualified.v1.json')
    : PACE_SOURCE_LABEL;

  if (
    !pace
    || typeof pace !== 'object'
    || Array.isArray(pace)
    || pace.schema !== PACE_SCHEMA
    || !Array.isArray(pace.rows)
  ) {
    throw usageError(`pace input must have schema ${JSON.stringify(PACE_SCHEMA)} and rows[]`);
  }

  const mergedPools = Object.fromEntries(Object.entries(mergePools(resolvedPools, resolvedRoles)).map(([name, entry]) => [name,
    entry && typeof entry === 'object' ? { ...entry, model: resolvedRoles.role_models?.[role]?.[entry.key] || entry.model } : entry]));
  const excluded = normalizeExclude(exclude);
  // Engines filtered or stopped carry their reason in the output — never a silent
  // disappearance (task 01MASSMV6GZ231ZP3GB69SF3RZ).
  const filteredList = [];
  const stoppedList = [];
  // routing-table.json#pace `_disabled`: keys kept in the tables but never offered by the picker (operator: test before enabling).
  // kimi has no usage command: a dispatch-observed exhaustion (kimi-quota-observe.js) is unpickable until its reset.
  if (require('./lib/kimi-quota-observe').exhaustedKimi({ env: resolvedEnv, now: now instanceof Date ? now.getTime() : undefined })) excluded.add('kimi');
  // The kimi broker probe is a live-host check. Offline callers (the replay) stub it the
  // same way they stub endpoint readiness, so the replay's kimi picks don't depend on the
  // host's /srv sockets.
  const kimiBrokerProbe = typeof brokerAvailableOverride === 'function'
    ? brokerAvailableOverride
    : (probeOpts) => require('./lib/cursor-broker-client').brokerAvailable('kimi', probeOpts);
  const kimiBrokerAvailable = kimiBrokerProbe({ env: resolvedEnv, now: now instanceof Date ? now.getTime() : undefined });
  // route5c point 4: an unavailable kimi names WHY — never set up (no paths file, no
  // env override, no default socket) is kimi_broker_not_configured; set up but
  // unreachable stays kimi_broker_unreachable. The verdict itself is unchanged.
  const kimiUnavailableReasonOf = () => {
    const { reason } = require('./lib/cursor-broker-client').kimiBrokerUnavailableReason(resolvedEnv);
    return reason;
  };
  const kimiStopped = require('./lib/kimi-local-stop').isStopped(resolvedEnv);
  const stoppedKeys = new Set();
  if (role !== 'implementer' || !kimiBrokerAvailable) {
    excluded.add('kimi');
    if (role === 'implementer' && !kimiBrokerAvailable) {
      const kimiReason = kimiUnavailableReasonOf();
      filteredList.push({ engine: 'kimi', reason: kimiReason });
      if (kimiReason === 'kimi_broker_not_configured') {
        process.stderr.write('pace-select: filtered kimi (kimi_broker_not_configured: Kimi 路徑沒設定)\n');
      }
    }
    for (const entry of Object.values(mergedPools)) {
      if (entry && entry.runner === 'kimi') excluded.add(entry.key);
    }
  }
  if (role !== 'implementer' && kimiStopped) {
    stoppedKeys.add('kimi');
    for (const entry of Object.values(mergedPools)) {
      if (entry && entry.runner === 'kimi') stoppedKeys.add(entry.key);
    }
    for (const key of stoppedKeys) excluded.add(key);
  }
  const cursorState = require('./lib/cursor-quota-observe').cursorState({ env: resolvedEnv, now: now instanceof Date ? now.getTime() : undefined });
  if (role !== 'implementer' || cursorState !== 'available') excluded.add('cursor');
  if (Array.isArray(resolvedRoles._disabled)) for (const k of resolvedRoles._disabled) if (typeof k === 'string') excluded.add(k);
  // Engines whose only reading is the 5-hour window (pace.five_hour, built by
  // lib/quota-table.js): no weekly reading, so they walk the paid-subscription rules,
  // except a 5-hour window already 100% full and not yet reset.
  const fiveHourState = (pace.five_hour && typeof pace.five_hour === 'object' && !Array.isArray(pace.five_hour))
    ? pace.five_hour
    : {};
  // Engines whose newest WEEKLY reading sits at 100% (pace.weekly_full, built by
  // lib/quota-table.js) — including stale / past-freshness / untrusted readings that
  // have no scoring row. The paid-subscription free slot must not admit a full tank
  // whose reset is still ahead.
  const weeklyFullState = (pace.weekly_full && typeof pace.weekly_full === 'object' && !Array.isArray(pace.weekly_full))
    ? pace.weekly_full
    : {};
  // Per-subscription reset time, read from the engines' pace rows: the earliest known
  // reset among the subscription's engines, or null when no reading names one. Drives
  // both the free-slot tier order and the window-named refusal stops
  // (task 01MASSMV6GZ231ZP3GB69SF3RZ).
  const subTableCfg = resolvedRoles.paid_subscriptions && typeof resolvedRoles.paid_subscriptions === 'object'
    ? resolvedRoles.paid_subscriptions
    : {};
  const resetMsByKey = new Map();
  for (const row of pace.rows) {
    if (!row || typeof row !== 'object') continue;
    const entry = mergedPools[row.pool];
    if (!entry || typeof entry.key !== 'string') continue;
    const ms = typeof row.reset_at === 'string' ? Date.parse(row.reset_at) : NaN;
    if (!Number.isFinite(ms)) continue;
    const prev = resetMsByKey.get(entry.key);
    if (prev === undefined || ms < prev) resetMsByKey.set(entry.key, ms);
  }
  const subEnginesOf = new Map();
  const subResetMs = new Map();
  // route5b point 6: a subscription may expire on the 5-hour window instead of the
  // weekly one ("expiry_window": "five_hour"; the default "weekly" is today's behavior).
  const fiveHourExpirySubs = new Map();
  for (const [sub, cfg] of Object.entries(subTableCfg)) {
    if (!cfg || typeof cfg !== 'object' || !Array.isArray(cfg.engines)) continue;
    if (cfg.expiry_window === 'five_hour') fiveHourExpirySubs.set(sub, true);
    const keys = cfg.engines.filter((k) => typeof k === 'string');
    subEnginesOf.set(sub, keys);
    let earliest = null;
    for (const k of keys) {
      const ms = resetMsByKey.get(k);
      if (Number.isFinite(ms) && (earliest === null || ms < earliest)) earliest = ms;
    }
    if (earliest !== null) subResetMs.set(sub, earliest);
  }
  const fiveHourResetOf = (sub) => {
    let earliest = null;
    for (const k of subEnginesOf.get(sub) || []) {
      const fh = fiveHourState[k];
      const ms = fh && Number.isFinite(fh.resets_at_ms) ? fh.resets_at_ms : null;
      if (ms !== null && (earliest === null || ms < earliest)) earliest = ms;
    }
    return earliest;
  };
  // Paid subscriptions without a quota reading (routing-table.json#pace.paid_subscriptions):
  // concurrent caps from the table, running counts from the dispatch-state records, and a
  // dispatch-observed provider limit (kimi-quota-observe.js) stopping the engine until its
  // reset — or 1 h when the limit message named none (task 01MASSMV6GZ231ZP3GB69SF3RZ).
  // opts.paidSubs injects the state (offline replay); the default reads live records.
  // A refusal message that named its window (5-hour / week / month) but no reset time is
  // stopped until that window's reset, resolved against the readings here; the readings
  // carry only the 7-day long window, so a month named resolves to it too.
  const paidSubs = paidSubsOverride || require('./lib/quota-table').paidSubState({
    env: resolvedEnv,
    now,
    roles: resolvedRoles,
    windowResets: (sub) => ({
      five_hour: fiveHourResetOf(sub),
      week: subResetMs.get(sub) ?? null,
      month: subResetMs.get(sub) ?? null,
    }),
  });
  // Tie-break order of the subscriptions: the routing table's paid_subscriptions order
  // (Map insertion order), used when several free slots share an unknown reset time.
  const paidSubOrder = new Map([...paidSubs.caps.keys()].map((sub, i) => [sub, i]));
  const subRefusedKeys = new Map(); // engine key -> subscription name (refusal standing)
  for (const [key, sub] of paidSubs.engines.entries()) {
    if (paidSubs.refusals.has(sub)) subRefusedKeys.set(key, sub);
  }
  let allowedKeys;
  if (useQualified) {
    const eligibleKeys = new Set();
    // The eligible keys come off the engine table (lib/engine-table.js): rows in
    // pool order, entries without a string model already dropped — they could
    // never be eligible anyway (poolEntryEligibleInQualified requires one), so
    // the scan order and the resulting Set order are unchanged.
    for (const row of buildEngineTable(mergedPools).rows) {
      if (excluded.has(row.key)) continue;
      if (poolEntryEligibleInQualified(row.entry, role, qualified.rows)) {
        eligibleKeys.add(row.key);
      }
    }
    allowedKeys = [];
    const seen = new Set();
    for (const k of resolvedRoles[role]) {
      if (typeof k === 'string' && eligibleKeys.has(k) && !seen.has(k)) {
        seen.add(k);
        allowedKeys.push(k);
      }
    }
    for (const k of eligibleKeys) {
      if (!seen.has(k)) {
        seen.add(k);
        allowedKeys.push(k);
      }
    }
  } else {
    // Availability decision lives in the engine table (lib/engine-table.js).
    allowedKeys = resolvedRoles[role].filter(
      (k) => isEngineAvailable(k, { roles: resolvedRoles, role, excluded }),
    );
  }
  const cheapSeats = (
    dispatchCheap
    && resolvedRoles.unpinned_seats
    && typeof resolvedRoles.unpinned_seats === 'object'
    && !Array.isArray(resolvedRoles.unpinned_seats)
  ) ? resolvedRoles.unpinned_seats : null;
  if (cheapSeats) {
    allowedKeys = Object.keys(cheapSeats).filter((k) => !excluded.has(k) && cheapSeats[k] && typeof cheapSeats[k] === 'object');
  }
  // Same engine, three consecutive discards in the existing dispatch records: stop
  // dispatching it (task 01MASSMV6GZ231ZP3GB69SF3RZ). The records are read, never
  // written; telling anyone is somebody else's job.
  const discardStops = require('./lib/quota-table').threeDiscardStops({ env: resolvedEnv, pools: mergedPools, now: now instanceof Date ? now.getTime() : Date.now() });
  if (discardStops.size > 0) {
    const kept = [];
    for (const k of allowedKeys) {
      if (discardStops.has(k)) {
        excluded.add(k);
        stoppedList.push({ engine: k, reason: 'three_discards' });
        process.stderr.write(`pace-select: stopped ${k} (three_discards)\n`);
      } else {
        kept.push(k);
      }
    }
    allowedKeys = kept;
  }
  const allowedSet = new Set(allowedKeys);

  // Rollback switch (AUTOPILOT_PACE_ROUTE_LEGACY=1): back to "local first, else the
  // fleet.model-pool list" instead of quota-scored cloud seats. Every gate, cap and
  // refusal above and below still holds — only the order changes (task 01MASSMV6GZ231ZP3GB69SF3RZ).
  // The routing table's local implementer engines join the pool map as pseudo entries, so
  // they pass the same CN-gate and endpoint checks every candidate passes.
  const legacyRoute = resolvedEnv.AUTOPILOT_PACE_ROUTE_LEGACY === '1';
  const legacyRank = new Map();
  const localRank = new Map();
  {
    // Local implementer engines join the pool map in BOTH routes: the legacy route
    // ranks them first; the quota route admits them only as a last resort
    // (local_fallback, below), so a row with every cloud engine full still lands
    // on an idle local engine instead of select_failed (task 01MASSMV6GZ231ZP3GB69SF3RZ).
    let table = null;
    try { table = require('./lib/routing-table').load(); } catch { table = null; }
    const localEntries = [];
    if (table && typeof table.implementer_engines === 'object' && table.implementer_engines) {
      for (const [name, e] of Object.entries(table.implementer_engines)) {
        if (!e || typeof e !== 'object' || e.local !== true) continue;
        if (typeof e.key !== 'string' || !e.key) continue;
        if (!require('./lib/routing-table').engineSelectable(e)) continue;
        localEntries.push({ name, entry: e });
      }
    }
    for (const { name, entry: e } of localEntries) {
      if (role !== 'implementer') continue;
      if (!mergedPools[name]) {
        mergedPools[name] = {
          key: e.key,
          runner: e.runner,
          model: e.model,
          ...(e.endpoint ? { endpoint: e.endpoint } : {}),
          ...(e.sandbox ? { sandbox: e.sandbox } : {}),
          ...(e.family ? { family: e.family } : {}),
          local: true,
        };
      }
      if (!allowedSet.has(e.key)) {
        if (excluded.has(e.key) || (Array.isArray(e.aliases) && e.aliases.some((a) => excluded.has(a)))) continue;
        allowedKeys.push(e.key);
        allowedSet.add(e.key);
      }
    }
    // Rank: the size's local order first (local_first.size_model_order, env size), then
    // the published model-pool list order, then everything else by quota score.
    const rawSize = String(resolvedEnv.AUTOPILOT_DISPATCH_SIZE || resolvedEnv.AUTOPILOT_TASK_SIZE || '').trim();
    const size = ['XS', 'S', 'M', 'L', 'XL', 'S_compile'].includes(rawSize) ? rawSize : rawSize.toUpperCase();
    let poolDoc = null;
    try { poolDoc = require('./lib/model-pool').loadModelPool({ env: resolvedEnv }).doc; } catch { poolDoc = null; }
    let sizeModels = [];
    try {
      const ordered = require('./lib/dispatch-config').orderForSize({ size, env: resolvedEnv, poolDoc });
      if (ordered && Array.isArray(ordered.order) && ordered.order.length) sizeModels = ordered.order;
    } catch {}
    if (!sizeModels.length) {
      sizeModels = (
        table
        && table.local_first
        && typeof table.local_first === 'object'
        && table.local_first.enabled !== false
        && table.local_first.size_model_order
        && typeof table.local_first.size_model_order === 'object'
      ) ? (table.local_first.size_model_order[size] || []) : [];
    }
    const localRankOf = (key) => {
      const hit = localEntries.find(({ entry }) => (entry.key === key));
      if (!hit) return Infinity;
      const model = hit.entry.model;
      const idx = sizeModels.indexOf(model);
      return idx >= 0 ? idx : sizeModels.length;
    };
    let poolList = Array.isArray(poolDoc && poolDoc.local_engines) ? poolDoc.local_engines : [];
    const modelRankOf = (key) => {
      const hit = localEntries.find(({ entry }) => entry.key === key);
      const model = hit ? hit.entry.model : null;
      const idx = poolList.findIndex((row) => row && (row.model === model || row.id === key));
      return idx >= 0 ? idx : poolList.length;
    };
    for (const key of allowedKeys) {
      const localIdx = localEntries.findIndex(({ entry }) => entry.key === key);
      if (localIdx >= 0) localRank.set(key, localRankOf(key) * 1000 + modelRankOf(key));
      legacyRank.set(key, localIdx >= 0 ? localRankOf(key) : localEntries.length + modelRankOf(key));
    }
  }

  const endpointProbe = checkEndpoint || ((ep, entry) => defaultCheckEndpoint(ep, resolvedEnv, entry));
  const endpointCache = new Map();
  const isEndpointReady = (ep, entry) => {
    if (endpointCache.has(ep)) return endpointCache.get(ep);
    const ready = Boolean(endpointProbe(ep, entry));
    endpointCache.set(ep, ready);
    return ready;
  };

  // Determine endpoint readiness per candidate pool before scanning pace rows.
  const readyPools = new Map();
  const keyHadPool = new Set();
  const keyHadReadyPool = new Set();
  const blockedKeys = new Map();
  // Game-repo rule (task 01MASSMV6GZ231ZP3GB69SF3RZ): judged once per selection, lazily.
  let cnRepoBarred = cnRepoBarredHint;
  for (const [poolName, entry] of Object.entries(mergedPools)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    if (typeof entry.key !== 'string' || !allowedSet.has(entry.key)) continue;
    if (useQualified && !poolEntryEligibleInQualified(entry, role, qualified.rows)) continue;
    keyHadPool.add(entry.key);
    // cn_gate seat (Chinese-family, restricted): only for mechanical scope, inside its
    // availability window, and — when available_dates_file is set — on a listed seam day.
    // Checked before the endpoint probe, so a closed gate costs no network call.
    // Outside the window stays outside_window and does not read the date file.
    // A present available_dates_file on any seat uses the same seamDayBlock helper.
    const clock = now instanceof Date ? now : new Date();
    let blocked = null;
    if (entry.cn_gate === true && scope !== 'mechanical') blocked = 'cn_gate_scope';
    else if (entry.cn_gate === true && !inAvailableWindow(entry.available_window, clock)) blocked = 'outside_window';
    else {
      const seamReason = seamDayBlock(entry, clock, resolvedEnv);
      if (seamReason) blocked = seamReason;
    }
    const cnGate = require('./lib/cn-model-dispatch-gate');
    const isKimiEntry = entry.key === 'kimi' || normRunner(entry.runner) === 'kimi';
    const gateBaseOpts = {
      runner: entry.runner,
      model: entry.model,
      endpoint: entry.endpoint,
      env: resolvedEnv,
      ...(cwd !== undefined ? { cwd } : {}),
    };
    let gate;
    if (isKimiEntry && Array.isArray(files) && files.length > 0) {
      for (const promptFile of files) {
        gate = cnGate.check({ ...gateBaseOpts, files: [promptFile] });
        if (!gate.allowed) break;
      }
    } else {
      gate = cnGate.check({ ...gateBaseOpts, files });
    }
    if (!blocked && !gate.allowed) {
      blocked = isKimiEntry ? `cn_gate:${gate.cls || 'barred'}` : 'cn_model_dispatch_barred';
    }
    // The production game-code repos (routing-table.json#pace.cn_cloud_barred_repos)
    // never dispatch a cloud Chinese model (cloud_cn pool marker), whatever the
    // operator gate says — the operator gate's own judgment is unchanged. A repo the
    // gate cannot recognize counts as barred (fail closed); the local GLM seat has no
    // cloud_cn marker and is untouched.
    if (!blocked && entry.cloud_cn === true) {
      if (cnRepoBarred === null) cnRepoBarred = gameRepoGate.cloudCnBarred(cwd, resolvedRoles);
      if (cnRepoBarred) blocked = 'game_repo_cn_barred';
    }
    if (!cnLimitChecked && role === 'implementer' && !blocked) {
      const { cnLimitReason, isCodeBrief } = require('./lib/cn-limit');
      let code = false;
      for (const f of Array.isArray(files) ? files : []) { try { if (isCodeBrief(fs.readFileSync(f, 'utf8'))) { code = true; break; } } catch {} }
      if (cnLimitReason({ runner: entry.runner, model: entry.model, endpoint: entry.endpoint }, { cwd: cwd || process.cwd(), code })) blocked = 'cn_code_only';
    }
    if (excludeFamily && excludeFamily.split(',').map(f => f.trim()).includes(gate.family)) blocked = 'same_family';
    if (blocked) {
      blockedKeys.set(entry.key, blocked);
      continue;
    }
    const endpoint = typeof entry.endpoint === 'string' ? entry.endpoint.trim() : '';
    if (endpoint !== '' && !isEndpointReady(endpoint, entry)) {
      continue;
    }
    keyHadReadyPool.add(entry.key);
    readyPools.set(poolName, entry);
  }

  // A qualification file in play: an engine whose pool entries all lack a pass/provisional
  // row for this role is reported, never silently dropped (task 01MASSMV6GZ231ZP3GB69SF3RZ).
  // The engine is named the way the qualification file spells it (the pool entry's model),
  // with the selector's key alongside. Engines excluded for other reasons keep those reasons.
  if (useQualified) {
    const reported = new Set();
    // Relevance is the role's key list plus the paid-subscription engines — not the
    // qualified-narrowed allowedKeys, which by construction already excludes the very
    // engines this scan has to name.
    const relevantKeys = new Set(Array.isArray(resolvedRoles[role]) ? resolvedRoles[role] : []);
    for (const k of paidSubs.engines.keys()) relevantKeys.add(k);
    for (const entry of Object.values(mergedPools)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      if (typeof entry.key !== 'string' || !entry.key || reported.has(entry.key)) continue;
      if (excluded.has(entry.key)) continue;
      if (!relevantKeys.has(entry.key)) continue;
      if (poolEntryEligibleInQualified(entry, role, qualified.rows)) continue;
      reported.add(entry.key);
      filteredList.push({ engine: entry.model ?? entry.key, key: entry.key, reason: 'no_qualification_row' });
      process.stderr.write(`pace-select: filtered ${entry.model ?? entry.key} (no_qualification_row)\n`);
    }
  }

  const ceiling = Number.isFinite(resolvedRoles.PACE_CEILING_PCT) ? resolvedRoles.PACE_CEILING_PCT : 100;
  const selectClock = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  // route5b point 7: engines whose newest reading is untrusted (pace.untrusted, built
  // by lib/quota-table.js). Their readings never entered the score; a pick admitted
  // through the no-reading path is marked quota:"untrusted" instead of no_reading.
  const paceUntrusted = (pace.untrusted && typeof pace.untrusted === 'object' && !Array.isArray(pace.untrusted))
    ? pace.untrusted
    : {};
  const overCeiling = new Map();
  const localHits = []; // ready local implementer engines, last-resort only
  const bestByKey = new Map();
  for (const row of pace.rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    if (row.class === 'claude') continue;
    const poolName = typeof row.pool === 'string' ? row.pool : '';
    if (!poolName || !readyPools.has(poolName)) continue;
    const entry = readyPools.get(poolName);
    const key = entry.key;
    // A fresh high reading must not evade the ceiling through missing pace fields.
    if (isFreshRowForKey(row, key, selectClock) && finiteNum(row.used_pct) !== null && row.used_pct >= ceiling) {
      overCeiling.set(key, { used_pct: row.used_pct, reset_at: row.reset_at ?? null });
      continue;
    }
    const reading = quotaReading(row, selectClock, key);
    if (!reading) continue;
    if (reading.used_pct >= ceiling) {
      overCeiling.set(key, reading);
      continue;
    }
    const heteroReserveRaw = finiteNum(pace.burn_more?.hetero_reserve_pct) ?? finiteNum(pace.hetero_reserve_pct);
    const heteroReservePct = heteroReserveRaw !== null ? heteroReserveRaw : 50;
    if (scope === 'mechanical' && key === 'agy' && reading.used_pct !== null && reading.used_pct >= (100 - heteroReservePct)) {
      blockedKeys.set(key, 'hetero_reserve');
      continue;
    }
    const low = isLowStatus(row.status);
    const ahead = reading.status === 'fresh' && isAheadPaceStatus(row.status);

    const prev = bestByKey.get(key);
    if (
      !prev
      || compareReadings(reading, prev.reading) < 0
    ) {
      bestByKey.set(key, { key, entry, reading, low, ahead });
    }
  }

  const hasPromptFiles = Array.isArray(files) && files.length > 0;
  const behindSignals = new Map();
  for (const key of BEHIND_PACE_KEYS) {
    if (!allowedSet.has(key)) continue;
    const poolNames = new Set();
    for (const [poolName, entry] of Object.entries(mergedPools)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      if (entry.key !== key) continue;
      if (useQualified && !poolEntryEligibleInQualified(entry, role, qualified.rows)) continue;
      poolNames.add(poolName);
    }
    behindSignals.set(key, evaluateBehindSignal({
      key,
      paceRows: pace.rows,
      poolNames,
      ceiling,
      roles: resolvedRoles,
      now: selectClock,
      env: resolvedEnv,
      expandHome,
    }));
  }

  const quotaUnknown = new Set(Array.isArray(pace.unknown) ? pace.unknown : []);
  // Admit seats without a usable reading whose own non-quota gates already passed.
  for (const [poolName, entry] of readyPools.entries()) {
    // A stale 100% reading whose reset is still ahead stays full (weekly_full), not unknown.
    const fullReset = finiteNum(pace.weekly_full?.[entry.key]?.resets_at_ms);
    const stillFull = pace.weekly_full?.[entry.key] !== undefined && (fullReset === null || fullReset > selectClock.getTime());
    if (quotaUnknown.has(entry.key) && !stillFull && !bestByKey.has(entry.key) && !overCeiling.has(entry.key)) {
      bestByKey.set(entry.key, { key: entry.key, entry, low: false,
        reading: { pool: poolName, slack: null, used_pct: null, expected_pct: null, score: null, status: 'unknown' } });
    }
    // A successful broker observation admits Cursor without inventing a usage
    // percentage. Rank it behind all measured readings, including recent stale.
    if (entry.key === 'cursor' && cursorState === 'available' && !bestByKey.has(entry.key) && !overCeiling.has(entry.key)) {
      bestByKey.set(entry.key, { key: entry.key, entry, low: false,
        reading: { pool: 'cursor', slack: null, used_pct: null, expected_pct: null, score: -Infinity, status: 'observed_available' } });
    }
    // Local engines are collected, not admitted: they rescue a select_failed pick
    // only (below), so a cloud candidate keeps its exact candidates list.
    if (entry.local === true && role === 'implementer') localHits.push({ key: entry.key, entry, pool: poolName });
    // A paid subscription dispatches while its concurrent cap has a free slot — with
    // or without a weekly quota reading (route6 point 4: "a capped subscription that
    // is not full dispatches first", readings or no readings). It ranks BEFORE every
    // pool with a remaining reading (status tier paid_free_slot) — the paid quota
    // would otherwise expire unused at the reset (task 01MASSMV6GZ231ZP3GB69SF3RZ).
    // An engine that already carries a reading joins the same tier with its reading
    // kept on the hit; the tier's order is unchanged — earliest reset first. The
    // guards that still block: over the weekly ceiling, a standing refusal, and the
    // concurrent cap (route6 point 4) — plus, judged against every admission below,
    // the 5-hour guard and the MiniMax weekly pace window (route5b points 1 and 2).
    const paidSub = paidSubs.engines.get(entry.key);
    // Paid subscriptions are small-work engines (Fleet-Task 01MB3F41ZC13C0WNHN7XPHD1HY):
    // XS/S/S_compile/M only. Kimi's last-7-day failures were timeouts on L tasks, so
    // L/XL never takes the free-slot tier (a normal quota reading can still pick it).
    const paidSizes = [resolvedEnv.AUTOPILOT_DISPATCH_SIZE, resolvedEnv.AUTOPILOT_TASK_SIZE]
      .map((v) => String(v || '').trim().toUpperCase());
    const paidSizeBarred = paidSizes.some((v) => v === 'L' || v === 'XL');
    if (
      paidSub
      && !paidSizeBarred
      && !overCeiling.has(entry.key)
      && !paidSubs.refusals.has(paidSub)
      && paidSubs.caps.has(paidSub)
      && (paidSubs.running[paidSub] || 0) < paidSubs.caps.get(paidSub)
    ) {
      const slot = {
        // The subscription's earliest known weekly reset (Infinity: no reading names
        // one) — the free-slot tier's own order, not a running/cap ratio.
        resetMs: subResetMs.get(paidSub) ?? Infinity,
        order: paidSubOrder.get(paidSub) ?? paidSubOrder.size,
        // route5b point 6: a subscription whose expiry_window is "five_hour" sits at
        // the very front of the capped tier while its window runs.
        front: fiveHourExpirySubs.has(paidSub),
      };
      const prevHit = bestByKey.get(entry.key);
      if (prevHit) prevHit.paidFreeSlot = slot;
      else {
        bestByKey.set(entry.key, {
          key: entry.key,
          entry,
          low: false,
          paidFreeSlot: slot,
          reading: { pool: poolName, slack: null, used_pct: null, expected_pct: null, score: -Infinity, status: 'paid_free_slot' },
        });
      }
    }
    // Rollback route: a local engine needs no fleet quota reading — it is admitted the
    // same way and the legacy rank puts it first.
    if (
      legacyRoute
      && legacyRank.has(entry.key)
      && !bestByKey.has(entry.key)
      && !overCeiling.has(entry.key)
    ) {
      bestByKey.set(entry.key, { key: entry.key, entry, low: false,
        reading: { pool: poolName, slack: null, used_pct: null, expected_pct: null, score: -Infinity, status: 'observed_available' } });
    }
    // No usable grok pace row: one live probe (cached 15 min) can admit the seat the way a cursor observation does.
    if (
      role === 'implementer'
      && entry.key === 'grok'
      && !bestByKey.has(entry.key)
      && !overCeiling.has(entry.key)
      && !excluded.has(entry.key)
      && !blockedKeys.has(entry.key)
    ) {
      const grokState = require('./lib/grok-live-probe').grokProbeState({
        env: resolvedEnv,
        now: selectClock,
        model: entry.model,
      });
      if (grokState === 'available') {
        bestByKey.set(entry.key, { key: entry.key, entry, low: false,
          reading: { pool: poolName, slack: null, used_pct: null, expected_pct: null, score: -Infinity, status: 'observed_available' } });
      }
    }
    if (
      BEHIND_PACE_KEYS.has(entry.key)
      && !bestByKey.has(entry.key)
      && !overCeiling.has(entry.key)
      && (entry.key !== 'kimi' || hasPromptFiles)
      && behindSignals.get(entry.key)?.behind === true
    ) {
      const sig = behindSignals.get(entry.key);
      const fr = sig.freshReading;
      bestByKey.set(entry.key, {
        key: entry.key,
        entry,
        low: sig.freshRow ? isLowStatus(sig.freshRow.status) : false,
        reading: fr
          ? {
              pool: fr.pool,
              slack: fr.slack,
              used_pct: fr.used_pct,
              expected_pct: fr.expected_pct,
              reset_at: sig.freshRow?.reset_at ?? null,
              score: -Infinity,
              status: 'fresh',
            }
          : {
              pool: poolName,
              slack: null,
              used_pct: null,
              expected_pct: null,
              reset_at: null,
              score: -Infinity,
              status: 'observed_available',
            },
      });
    }
    if (entry.schedule_only === true && !bestByKey.has(entry.key)) {
      bestByKey.set(entry.key, {
        key: entry.key,
        entry,
        reading: { pool: entry.key, slack: 0, used_pct: null, expected_pct: null, score: -Infinity, status: 'schedule_only' },
        low: false,
      });
    }
  }

  // route5b points 1 and 2 (task 01MASSMV6GZ231ZP3GB69SF3RZ): the 5-hour guard and the
  // subscription's concurrent cap are judged against EVERY admission path — an engine
  // with a weekly reading, a legacy-routed seat, a behind-pace pick, a paid free slot —
  // not only the paid-subscription no-reading path above.
  const selectClockMs = selectClock.getTime();
  for (const [key, fh] of Object.entries(fiveHourState)) {
    if (!allowedSet.has(key) || blockedKeys.has(key)) continue;
    if (
      bestByKey.has(key)
      && Number.isFinite(fh.used_pct) && fh.used_pct >= 100
      && (fh.resets_at_ms === null || fh.resets_at_ms === undefined || fh.resets_at_ms > selectClockMs)
    ) {
      blockedKeys.set(key, 'five_hour_full');
      process.stderr.write(`pace-select: blocked ${key} (five_hour_full)\n`);
    }
  }
  for (const key of allowedSet) {
    if (blockedKeys.has(key)) continue;
    const sub = paidSubs.engines.get(key);
    if (sub === undefined) continue;
    const cap = paidSubs.caps.get(sub);
    if (cap !== undefined && (paidSubs.running[sub] || 0) >= cap) {
      blockedKeys.set(key, 'subscription_at_cap');
      process.stderr.write(`pace-select: blocked ${key} (subscription_at_cap)\n`);
    }
  }
  // The weekly twin of the 5-hour guard, aimed at the paid-subscription free slot
  // (task 01MASSMV6GZ231ZP3GB69SF3RZ): a weekly window already 100% full whose reset
  // is still ahead holds the slot back even when the reading is stale, past the
  // freshness limit, or untrusted — those readings have no scoring row, so the free
  // slot would otherwise admit a full tank. Reset passed or unknown: no block (the
  // window may have rolled over). Only full tanks are blocked; the stale percentage
  // never re-enters the score.
  for (const [key, wf] of Object.entries(weeklyFullState)) {
    if (!allowedSet.has(key) || blockedKeys.has(key)) continue;
    const hit = bestByKey.get(key);
    if (!hit || hit.paidFreeSlot === undefined) continue;
    if (
      Number.isFinite(wf.used_pct) && wf.used_pct >= 100
      && Number.isFinite(wf.resets_at_ms) && wf.resets_at_ms > selectClockMs
    ) {
      blockedKeys.set(key, 'weekly_full');
      process.stderr.write(`pace-select: blocked ${key} (weekly_full)\n`);
    }
  }
  // route5b point 6: a five_hour-expiry subscription spends at most 3 picks per
  // 5-hour window (epoch-aligned, from the dispatch-runs records); spent until the
  // next window. The offline replay counts its own picks and injects the state, so
  // this live read never runs for it (its runs dir is a throwaway sandbox).
  if (fiveHourExpirySubs.size > 0) {
    const fiveHourExpiryKeys = [...paidSubs.engines.entries()]
      .filter(([, sub]) => fiveHourExpirySubs.has(sub))
      .map(([key]) => key)
      .filter((key) => allowedSet.has(key) && !blockedKeys.has(key));
    if (fiveHourExpiryKeys.length > 0) {
      const picks = require('./lib/quota-table').fiveHourWindowPicks({ env: resolvedEnv, pools: mergedPools, now: selectClock });
      for (const key of fiveHourExpiryKeys) {
        if ((picks.get(key) || 0) >= FIVE_HOUR_EXPIRY_CAP) {
          blockedKeys.set(key, 'five_hour_expiry_full');
          process.stderr.write(`pace-select: blocked ${key} (five_hour_expiry_full)\n`);
        }
      }
    }
  }

  // A subscription whose limit message is still standing stops its engines until the
  // reset the message named (or 1 h when it named none) — the refusal is the reading.
  for (const [key, sub] of subRefusedKeys.entries()) {
    if (allowedSet.has(key) && !blockedKeys.has(key)) blockedKeys.set(key, `quota_exhausted:${sub}`);
  }

  // Any other engine whose fresh reading lags the linear pace — at the current speed more
  // than 10% of the window is left at reset — gets the same yes/no preference (the pool is
  // under-used and its unused quota is wasted at reset). It stays a filter, never scaled or
  // ranked by how far behind the pool is; skipped in the first 10% of the cycle, where the
  // projection is noise. Quota-table rows carry the projection (projected_remaining /
  // cycle_fraction); hand-built pace rows keep the historical 20-point-slack test.
  for (const [poolKey, hit] of bestByKey.entries()) {
    if (BEHIND_PACE_KEYS.has(poolKey)) continue;
    if (
      hit.reading.status === 'fresh'
      && hit.ahead !== true
      && behindFilterHit(hit.reading)
      && !blockedKeys.has(poolKey)
      && !overCeiling.has(poolKey)
    ) {
      hit.preferBehind = true;
      hit.generalBehind = true;
    }
  }
  for (const [key, hit] of bestByKey.entries()) {
    if (!BEHIND_PACE_KEYS.has(key)) continue;
    const sig = behindSignals.get(key);
    if (!sig) continue;
    Object.assign(hit.reading, sig.fields);
    const preferEligible = role === 'implementer'
      && (key !== 'kimi' || hasPromptFiles)
      && !blockedKeys.has(key)
      && !overCeiling.has(key);
    if (preferEligible && sig.behind === true) {
      hit.preferBehind = true;
    }
  }
  // codex exception (task 01MASSMV6GZ231ZP3GB69SF3RZ): when even its fastest observed
  // pace (reading_pace: the max pct-per-hour over the same weekly window's reading
  // history) cannot exhaust the remaining quota before the reset, codex joins the
  // paid-subscription tier — the unused quota would expire at the reset exactly like a
  // paid subscription's. Two readings at least 30 min apart are the evidence; anything
  // less keeps codex in the measured tier under its ordinary score.
  const codexHit = bestByKey.get('codex');
  if (
    codexHit
    && !blockedKeys.has('codex')
    && codexHit.reading.status === 'fresh'
    && codexHit.reading.used_pct !== null
  ) {
    const paceInfo = pace.reading_pace && pace.reading_pace.codex;
    const hours = codexHit.reading.hours_to_reset;
    if (paceInfo && Number.isFinite(paceInfo.pct_per_hour) && Number.isFinite(hours)) {
      if (100 - codexHit.reading.used_pct > paceInfo.pct_per_hour * hours) {
        const ms = typeof codexHit.reading.reset_at === 'string' ? Date.parse(codexHit.reading.reset_at) : NaN;
        codexHit.cannotExhaust = { resetMs: Number.isFinite(ms) ? ms : Infinity };
      }
    }
  }

  // Never sole: a cn_gate seat is a candidate only while a non-Chinese-family key has a known reading to pair
  // with it; the pairing key is reported as `pair_with`.
  const pairable = [...bestByKey.values()].filter((h) => h.entry.cn_gate !== true && !isChineseFamily(h.entry.family));
  if (pairable.length === 0) {
    for (const [key, hit] of [...bestByKey.entries()]) {
      if (hit.entry.cn_gate === true) {
        bestByKey.delete(key);
        blockedKeys.set(key, 'no_non_cn_pair');
      }
    }
  }

  const paceGeneratedAt = typeof pace.generated_at === 'string'
    ? pace.generated_at
    : (typeof pace.pace_generated_at === 'string' ? pace.pace_generated_at : null);

  const candidates = [...stoppedKeys].filter((key) => resolvedRoles[role].includes(key) && !resolvedRoles._disabled?.includes(key) && !normalizeExclude(exclude).has(key))
    .map((engine) => ({ engine, reason: 'kimi_local_stopped' }));
  // The broker socket is not reachable from this account (socket group) or kimi is out of quota: say so, never drop it silently.
  const kimiPoolNames = new Set(Object.entries(mergedPools).filter(([, e]) => e && e.runner === 'kimi').map(([name]) => name));
  if (role === 'implementer' && !kimiBrokerAvailable && pace.rows.some((r) => r && kimiPoolNames.has(r.pool)) && resolvedRoles[role].includes('kimi') && !resolvedRoles._disabled?.includes('kimi') &&!normalizeExclude(exclude).has('kimi')) {
    candidates.push({ engine: 'kimi', reason: kimiUnavailableReasonOf() });
  }
  const known = [];
  const lowKeys = [];
  for (const key of allowedKeys) {
    // Local engines are rescue-only (localHits): they never appear as candidates
    // while a cloud pick exists, keeping the candidates list quota-route-shaped.
    if (!legacyRoute && Object.values(mergedPools).some((e) => e && e.local === true && e.key === key)) continue;
    const behindFields = behindSignals.get(key)?.fields || {};
    if (blockedKeys.has(key)) {
      candidates.push({ engine: key, reason: blockedKeys.get(key), ...behindFields });
      continue;
    }
    if (keyHadPool.has(key) && !keyHadReadyPool.has(key)) {
      candidates.push({
        engine: key,
        reason: 'endpoint_not_ready',
        ...behindFields,
      });
      continue;
    }
    const hit = bestByKey.get(key);
    if (hit) {
      candidates.push({
        engine: key,
        pool: hit.reading.pool,
        slack_pts: hit.reading.slack,
        ...(hit.reading.status === 'stale_recent' ? { status: 'stale_recent' } : {}),
        ...(hit.ahead ? { basis: 'pace', demoted: 'ahead' } : {}),
        ...behindFields,
      });
      known.push(hit);
      if (hit.low) lowKeys.push(key);
    } else if (overCeiling.has(key)) {
      const r = overCeiling.get(key);
      candidates.push({ engine: key, reason: 'over_ceiling', used_pct: r.used_pct, reset_at: r.reset_at, ...behindFields });
    } else {
      candidates.push({
        engine: key,
        reason: 'unknown',
        ...behindFields,
      });
    }
  }

  if (known.length === 0) {
    // Local engines rescue a select_failed pick (task 01MASSMV6GZ231ZP3GB69SF3RZ):
    // no quota reading needed, endpoint already probed above. Size order, then the
    // model-pool list, then declaration order.
    if (role === 'implementer' && localHits.length > 0 && !legacyRoute && !noLocal) {
      const hit = [...localHits].sort((a, b) => (localRank.get(a.key) ?? Infinity) - (localRank.get(b.key) ?? Infinity))[0];
      return {
        engine: hit.key,
        runner: hit.entry.runner ?? null,
        model: hit.entry.model ?? null,
        pool: hit.pool,
        slack_pts: null,
        used_pct: null,
        expected_pct: null,
        reset_at: null,
        score: -Infinity,
        status: 'local_available',
        over_pace: false,
        selected_by: 'local_fallback',
        reason: 'local_fallback',
        low_keys: [],
        filtered: filteredList,
        stopped: stoppedList,
        role,
        qualified_source: resolvedQualifiedSource,
        pace_generated_at: paceGeneratedAt,
        candidates: [...candidates, { engine: hit.key, reason: 'local_fallback' }],
      };
    }
    // claude-native fallback (implementer only — resolve-dispatch-topology keeps
    // it out of every other role's ladder): only when no known candidate and no
    // qualified candidate exists, and only behind the owner's confirmed_at.
    // Unconfirmed stays the existing engine:null return, with the refusal
    // recorded in filtered.
    if (role === 'implementer' && candidates.length === 0) {
      // claude-native's family is 'claude' (engineFamilyOf: runner starts with
      // 'claude'); 'anthropic' names the same family, and 'claude-native' the
      // fallback engine itself — any of them in excludeFamily bars the fallback.
      const excludedFamilies = excludeFamily ? excludeFamily.split(',').map((f) => f.trim()) : [];
      if (excludedFamilies.includes('claude') || excludedFamilies.includes('anthropic')
        || excludedFamilies.includes('claude-native')) {
        filteredList.push({ engine: 'claude-native', reason: 'excluded_family' });
        process.stderr.write('pace-select: filtered claude-native (excluded_family)\n');
      } else if (excluded.has('claude-native')) {
        filteredList.push({ engine: 'claude-native', reason: 'excluded' });
        process.stderr.write('pace-select: filtered claude-native (excluded)\n');
      } else {
      const confirmed = typeof claudeNativeConfirmed === 'boolean'
        ? claudeNativeConfirmed
        : claudeNativeConfirmedFromConfig(resolvedEnv, Date.now());
      if (confirmed) {
        const fallbackModel = runnerDefaultModel('claude-native', role)
          || resolvedRoles.role_models?.[role]?.['claude-native']
          || 'claude-sonnet-5-6';
        return {
          engine: 'claude-native',
          runner: 'claude-native',
          model: fallbackModel,
          used_pct: null,
          reset_at: null,
          reason: 'claude_native_fallback',
          low_keys: [],
          filtered: filteredList,
          stopped: stoppedList,
          role,
          qualified_source: resolvedQualifiedSource,
          pace_generated_at: paceGeneratedAt,
          candidates: [...candidates, { engine: 'claude-native', reason: 'claude_native_fallback' }],
        };
      }
      filteredList.push({ engine: 'claude-native', reason: 'claude_native_unconfirmed' });
      process.stderr.write('pace-select: filtered claude-native (claude_native_unconfirmed)\n');
      }
    }
    return {
      engine: null,
      reason: overCeiling.size ? 'over_ceiling' : 'pace_unknown',
      low_keys: [],
      filtered: filteredList,
      stopped: stoppedList,
      role,
      qualified_source: resolvedQualifiedSource,
      pace_generated_at: paceGeneratedAt,
      candidates,
    };
  }

  const paceIsStale = pace.stale === true || (paceGeneratedAt !== null && !isSeenAtFresh({ pool: 'pace', seen_at: paceGeneratedAt }, selectClock));
  const rawTargets = !paceIsStale && Array.isArray(pace.burn_more?.targets_in_order)
    ? pace.burn_more.targets_in_order.filter((t) => typeof t === 'string' && t.trim() !== '').map((t) => t.trim())
    : [];
  const targetRank = key => engineOrderRank(key, rawTargets);

  const priorityList = Array.isArray(resolvedRoles.priority?.[role]) ? resolvedRoles.priority[role] : [];
  const priorityRank = key => engineOrderRank(key, priorityList);
  const statusRank = readingStatusRank;
  known.sort((a, b) => {
    // Paid free slots and the cannot-exhaust pick keep their own tier below.
    const isUnknown = (h) => quotaUnknown.has(h.key) && h.reading.used_pct === null
      && h.paidFreeSlot === undefined && h.cannotExhaust === undefined;
    const aUnknown = isUnknown(a);
    const bUnknown = isUnknown(b);
    if (legacyRoute && aUnknown !== bUnknown) return aUnknown ? 1 : -1;
    if (legacyRoute) {
      const aL = legacyRank.get(a.key);
      const bL = legacyRank.get(b.key);
      if (aL !== bL) return aL - bL;
    }
    if (role === 'implementer' && !legacyRoute && Array.isArray(resolvedRoles.implementer_tiers) && resolvedRoles.implementer_tiers.length) {
      const tiers = resolvedRoles.implementer_tiers;
      const locate = key => {
        for (let i = 0; i < tiers.length; i++) {
          const j = (tiers[i].seats || []).findIndex(s => s.key === key);
          if (j >= 0) return [i, j];
        }
        return [Infinity, Infinity];
      };
      const [ai, aj] = locate(a.key), [bi, bj] = locate(b.key);
      if (ai !== bi) return ai - bi;
      if (Number.isFinite(ai)) {
        if (tiers[ai].pick === 'most_remaining') {
          const au = finiteNum(a.reading.used_pct) ?? Infinity;
          const bu = finiteNum(b.reading.used_pct) ?? Infinity;
          if (au !== bu) return au - bu;
        }
        if (aj !== bj) return aj - bj;
      }
    }
    if (aUnknown !== bUnknown) return aUnknown ? 1 : -1;
    if (rawTargets.length > 0) {
      const aT = targetRank(a.key);
      const bT = targetRank(b.key);
      if (aT !== bT) return aT - bT;
    }
    // Paid subscriptions with a free slot — and codex, when its fastest observed pace
    // cannot exhaust the window before reset — rank before every engine with a reading.
    // Within the tier: a known reset first, earliest first (task 01MASSMV6GZ231ZP3GB69SF3RZ);
    // unknown resets after, in the routing table's paid_subscriptions order, codex last.
    // (The previous smallest-running/cap-ratio rule is retired.)
    const aT2 = a.paidFreeSlot !== undefined || a.cannotExhaust !== undefined;
    const bT2 = b.paidFreeSlot !== undefined || b.cannotExhaust !== undefined;
    if (aT2 !== bT2) return aT2 ? -1 : 1;
    if (aT2) {
      // route5b point 6: a five_hour-expiry subscription sits at the very front of the
      // tier while its window runs, ahead of every other free slot and codex's exception.
      const aF = a.paidFreeSlot !== undefined && a.paidFreeSlot.front === true;
      const bF = b.paidFreeSlot !== undefined && b.paidFreeSlot.front === true;
      if (aF !== bF) return aF ? -1 : 1;
      const tierResetMs = (h) => (h.paidFreeSlot !== undefined ? h.paidFreeSlot.resetMs : h.cannotExhaust.resetMs);
      const aR = tierResetMs(a);
      const bR = tierResetMs(b);
      if (aR !== bR) return aR - bR;
      const aO = a.paidFreeSlot !== undefined ? a.paidFreeSlot.order : paidSubOrder.size;
      const bO = b.paidFreeSlot !== undefined ? b.paidFreeSlot.order : paidSubOrder.size;
      if (aO !== bO) return aO - bO;
    }
    const aAhead = a.ahead === true ? 1 : 0;
    const bAhead = b.ahead === true ? 1 : 0;
    if (aAhead !== bAhead) return aAhead - bAhead;
    // explicit behind signal (cursor, broker seats) first, then generalBehind pools, then the rest
    const tier = (x) => (x.preferBehind !== true ? 2 : (x.generalBehind === true ? 1 : 0));
    const aTier = tier(a);
    const bTier = tier(b);
    if (aTier !== bTier) return aTier - bTier;
    const aPref = aTier === 2 ? 1 : 0;
    // cursor and the broker seats: a yes/no preference only, never ranked by how far behind. Other behind pools
    // (generalBehind) go furthest-behind first, then the usual order.
    if (aTier === 1 && bTier === 1) {
      const bySlack = compareDesc(a.reading.slack, b.reading.slack);
      if (bySlack !== 0) return bySlack;
    }
    const rd = aPref === 0
      ? ((statusRank(a.reading) - statusRank(b.reading)) || compareDesc(a.reading.score, b.reading.score))
      : compareReadings(a.reading, b.reading);
    if (rd !== 0) return rd;
    const aPrio = priorityRank(a.key);
    const bPrio = priorityRank(b.key);
    if (aPrio !== bPrio) return aPrio - bPrio;
    return 0;
  });
  const chosen = known[0];
  const overPace = chosen.reading.slack !== null && chosen.reading.slack < OVER_PACE_SLACK_FLOOR;
  const selectedBy = chosen.preferBehind === true ? 'behind_pace' : 'quota_score';
  // A paid subscription picked through its free concurrent slot carries its own reason —
  // never quota_score; the same tier's codex exception carries its own (task 01MASSMV6GZ231ZP3GB69SF3RZ).
  const selectionReason = chosen.paidFreeSlot
    ? 'paid_subscription_free_slot'
    : chosen.cannotExhaust
      ? 'cannot_exhaust_before_reset'
      : chosen.preferBehind === true
        ? 'behind_pace'
        : (known[1]?.reading.status === 'stale_recent' && chosen.reading.status === 'fresh' ? 'fresh_before_stale_recent' : 'quota_score');
  const chosenBehindFields = behindSignals.get(chosen.key)?.fields || {};

  // role_models overrides the emitted model per role. An unpinned dispatch
  // uses unpinned_seats (cheap qualified seats only) for model and effort.
  const roleModelMap = (
    resolvedRoles.role_models
    && typeof resolvedRoles.role_models === 'object'
    && !Array.isArray(resolvedRoles.role_models)
    && resolvedRoles.role_models[role]
    && typeof resolvedRoles.role_models[role] === 'object'
    && !Array.isArray(resolvedRoles.role_models[role])
  )
    ? resolvedRoles.role_models[role]
    : {};
  const cheapSeat = cheapSeats && cheapSeats[chosen.key];
  let modelOut = cheapSeat && typeof cheapSeat.model === 'string' && cheapSeat.model.trim() !== ''
    ? cheapSeat.model.trim()
    : (typeof roleModelMap[chosen.key] === 'string' && roleModelMap[chosen.key].trim() !== ''
      ? roleModelMap[chosen.key].trim()
      : (chosen.entry.model ?? null));
  // agy emits the fleet pool's default model for the role first (Fleet-Task
  // 01MAPY2SXRVQSA1C3FJ4W1CZZQ); the routing-table value resolved above is the
  // fallback and the fleet rename applies last. An explicitly named --model seat
  // never takes the default (named seats emit no model here), and an unpinned
  // cheap seat keeps its own model/effort pairing — the rail's rename gate and
  // expensive-model guard see that model verbatim.
  if (chosen.key === 'agy' && !cheapSeat) {
    const fleetDefault = runnerDefaultModel('agy', role);
    if (fleetDefault) modelOut = fleetDefault;
    modelOut = renameModel('agy', modelOut == null ? '' : modelOut).model || modelOut;
  }
  const effortOut = cheapSeat && typeof cheapSeat.effort === 'string' && cheapSeat.effort.trim() !== ''
    ? cheapSeat.effort.trim()
    : null;

  const out = {
    engine: chosen.key,
    runner: chosen.entry.runner ?? null,
    model: modelOut,
    ...(effortOut ? { effort: effortOut } : {}),
    pool: chosen.reading.pool,
    slack_pts: chosen.reading.slack,
    used_pct: chosen.reading.used_pct,
    expected_pct: chosen.reading.expected_pct,
    reset_at: chosen.reading.reset_at ?? null,
    score: chosen.reading.score,
    status: chosen.reading.status,
    ...chosenBehindFields,
    over_pace: overPace,
    selected_by: selectedBy,
    // An engine dispatched through its subscription's free slot WITHOUT a reading of
    // its own has no usable quota reading: say so, never a fabricated 0% (task
    // 01MASSMV6GZ231ZP3GB69SF3RZ). When the engine DOES have a reading but it is
    // untrusted (route5b point 7 — a frozen gauge or a status other than "in use"),
    // the pick is marked quota:"untrusted": treated as no reading, never as a full
    // tank. A reading-holding engine admitted through the same tier (route6 point 4)
    // keeps its reading and carries no quota marker.
    ...(quotaUnknown.has(chosen.key) && chosen.reading.used_pct === null
      ? { quota: 'unknown' }
      : chosen.reading.status === 'paid_free_slot'
      ? { quota: paceUntrusted[chosen.key] === true ? 'untrusted' : 'no_reading' }
      : {}),
    low_keys: lowKeys,
    ...(role === 'implementer'
      ? { reviewer_exclude: REVIEWER_FAMILY_EXCLUDE[chosen.key] || [chosen.key] }
      : {}),
    role,
    qualified_source: resolvedQualifiedSource,
    pace_generated_at: paceGeneratedAt,
    filtered: filteredList,
    stopped: stoppedList,
    candidates,
    ranked_candidates: known.map((entry) => ({
      runner: entry.entry.runner ?? null,
      model: cheapSeats?.[entry.key]?.model || roleModelMap[entry.key] || entry.entry.model || null,
      endpoint: entry.entry.endpoint || '',
      effort: cheapSeats?.[entry.key]?.effort || entry.entry.effort || '',
    })),
    runner_up: known[1]?.key ?? null,
    reason: selectionReason,
  };
  if (chosen.entry.cn_gate === true) {
    const pair = pairable.reduce((best, h) => (!best || h.reading.slack > best.reading.slack ? h : best), null);
    out.cn_gate = { scope: 'mechanical', never_sole: true, pair_with: pair ? pair.key : null };
  }
  if (typeof chosen.entry.endpoint === 'string' && chosen.entry.endpoint.trim() !== '') {
    out.endpoint = chosen.entry.endpoint.trim();
  }
  return out;
}

function parseArgs(argv) {
  const out = {
    help: false,
    dispatch: false,
    namedRunner: null,
    namedModel: null,
    namedEndpoint: null,
    files: [],
    excludeFamily: null,
    excludeModel: null,
    role: null,
    pace: null,
    qualified: null,
    exclude: [],
    scope: null,
    now: null,
    cnLimitChecked: false,
    noLocal: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '-h' || a === '--help') {
      out.help = true;
      continue;
    }
    if (a === '--dispatch') { out.dispatch = true; continue; }
    const extraFlags = { '--named-runner': 'namedRunner', '--named-model': 'namedModel', '--named-endpoint': 'namedEndpoint', '--prompt-file': 'files', '--exclude-family': 'excludeFamily', '--exclude-model': 'excludeModel' };
    if (extraFlags[a]) {
      const val = argv[++i];
      if (!val || val.startsWith('--')) throw usageError('flag ' + a + ' requires a value');
      if (Array.isArray(out[extraFlags[a]])) out[extraFlags[a]].push(val); else out[extraFlags[a]] = val;
      continue;
    }
    if (a === '--json') {
      out.json = true;
      continue;
    }
    if (a === '--cn-limit-checked') {
      out.cnLimitChecked = true;
      continue;
    }
    if (a === '--no-local') {
      // Cloud-only selection: the local-implementer rescue (and the legacy local
      // admission) is suppressed. Used by dispatch-hetero.sh's cloud fallback, which
      // has already ruled the local seat out (local_ctx_over / no free slot /
      // cn_gate_barred) and must not be steered back onto it by the local rescue.
      out.noLocal = true;
      continue;
    }
    if (a === '--role' || a === '--pace' || a === '--qualified' || a === '--exclude' || a === '--scope' || a === '--now') {
      const val = argv[i + 1];
      if (val === undefined || val === '' || val.startsWith('--')) {
        throw usageError(`flag ${a} requires a value`);
      }
      i += 1;
      if (a === '--role') out.role = val;
      else if (a === '--pace') out.pace = val;
      else if (a === '--qualified') out.qualified = val;
      else if (a === '--scope') out.scope = val;
      else if (a === '--now') out.now = val;
      else out.exclude.push(val);
      continue;
    }
    if (a.startsWith('--role=')) {
      out.role = a.slice('--role='.length);
      continue;
    }
    if (a.startsWith('--pace=')) {
      const val = a.slice('--pace='.length);
      if (val === '') throw usageError('flag --pace requires a value');
      out.pace = val;
      continue;
    }
    if (a.startsWith('--qualified=')) {
      const val = a.slice('--qualified='.length);
      if (val === '') throw usageError('flag --qualified requires a value');
      out.qualified = val;
      continue;
    }
    if (a.startsWith('--exclude=')) {
      out.exclude.push(a.slice('--exclude='.length));
      continue;
    }
    throw usageError(`unknown argument: ${a}`);
  }
  return out;
}

// --dispatch emits five lines: runner, model, endpoint, full choice, pace_choice.
// Named seats are never changed; only fresh over-ceiling usage produces a warning.
function emitSelection(result, flags, pace, pools, roles, nowDate = null) {
  if (!flags.dispatch) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return result.engine === null ? EXIT_PACE_UNKNOWN : EXIT_OK;
  }
  if (flags.namedRunner || flags.namedModel || flags.namedEndpoint) {
    const entries = mergePools(pools, roles);
    const namedRunner = flags.namedRunner && flags.namedRunner !== 'auto' ? flags.namedRunner : null;
    const runnerKeys = new Set();
    if (namedRunner) {
      const targetRunner = normRunner(namedRunner);
      for (const e of Object.values(entries)) {
        if (e && typeof e === 'object' && typeof e.key === 'string' && e.key && normRunner(e.runner) === targetRunner) {
          runnerKeys.add(e.key);
        }
      }
    }
    const singleKeyRunner = runnerKeys.size === 1;
    const clock = nowDate instanceof Date && !Number.isNaN(nowDate.getTime()) ? nowDate : new Date();
    const rows = (Array.isArray(pace?.rows) ? pace.rows : []).filter(row => {
      const entry = entries[row.pool];
      if (!entry || row.class === 'claude' || !isFreshRowForKey(row, entry.key, clock) || finiteNum(row.used_pct) === null) return false;
      if (namedRunner && normRunner(entry.runner) !== normRunner(namedRunner)) return false;
      if (flags.namedEndpoint && (entry.endpoint || '') !== flags.namedEndpoint) return false;
      if (flags.namedModel) {
        return sameEngine(entry.model, flags.namedModel)
          || sameEngine(roles.role_models?.[flags.role]?.[entry.key] || '', flags.namedModel)
          || singleKeyRunner;
      }
      return Boolean(flags.namedEndpoint) || singleKeyRunner;
    }).sort((a, b) => a.used_pct - b.used_pct);
    const row = rows[0];
    if (row && row.used_pct >= (roles.PACE_CEILING_PCT ?? 100)) {
      const key = entries[row.pool].key;
      const alternative = result.engine
        ? (result.basis === 'proxy_runs'
          ? `${result.engine} is behind daily run target (${result.runs_today}/${result.daily_target} runs today)`
          : (finiteNum(result.used_pct) !== null
            ? `${result.engine} has ${100 - result.used_pct}% left`
            : `${result.engine} is available`))
        : 'no eligible alternative has known quota left';
      process.stderr.write('pace: ' + key + ' is at ' + row.used_pct + '% of its 7-day window (resets ' + (row.reset_at ?? 'unknown') + '); named by caller, dispatching anyway — ' + alternative + '\n');
    }
    return EXIT_OK;
  }
  if (!result.engine) {
    process.stderr.write('pace: ' + result.reason + (result.reason === 'pace_unknown' ? '; using existing dispatch default' : '; no engine below ceiling') + '\n');
    return result.reason === 'pace_unknown' ? EXIT_OK : EXIT_PACE_UNKNOWN;
  }
  const choice = { engine: result.engine, used_pct: result.used_pct, reset_at: result.reset_at,
    runner_up: result.runner_up, reason: result.reason };
  const rejected = result.candidates.filter(c => c.reason === 'over_ceiling').map(c => c.engine + ': over_ceiling');
  const usageLabel = result.basis === 'proxy_runs'
    ? `${result.runs_today}/${result.daily_target} runs today, expected ${result.expected_runs}`
    : `${result.used_pct}% used, resets ${result.reset_at}`;
  process.stderr.write('pace: chose ' + result.engine + ' (' + usageLabel + ') over ' + (result.runner_up ?? 'none') + ' (' + [result.reason, ...rejected].join('; ') + ')\n');
  process.stdout.write([result.runner, result.model, result.endpoint || '', JSON.stringify(result), JSON.stringify(choice)].join('\n') + '\n');
  return EXIT_OK;
}

function main(argv = process.argv.slice(2), env = process.env) {
  let flags;
  try {
    flags = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`pace-select.js: ${err.message}\n${USAGE_TEXT}`);
    return EXIT_USAGE;
  }

  if (flags.help) {
    process.stdout.write(USAGE_TEXT);
    return EXIT_OK;
  }

  if (!flags.role) {
    process.stderr.write(`pace-select.js: --role is required\n${USAGE_TEXT}`);
    return EXIT_USAGE;
  }
  const namedSeat = flags.dispatch && (flags.namedRunner || flags.namedModel || flags.namedEndpoint);

  let pools;
  let roles;
  try {
    pools = loadPools(env.AUTOPILOT_NONCQ_POOLS || POOLS_PATH);
    roles = loadRoles(env.AUTOPILOT_PACE_ROLES || ROLES_PATH);
    assertValidRole(roles, flags.role);
  } catch (err) {
    if (namedSeat) return EXIT_OK; // telemetry/config cannot veto an explicit seat
    process.stderr.write(`pace-select.js: ${err.message}\n`);
    return EXIT_USAGE;
  }

  if (flags.excludeModel) {
    for (const entry of Object.values(mergePools(pools, roles))) {
      if (sameEngine(entry.model, flags.excludeModel)
        || sameEngine(roles.role_models?.[flags.role]?.[entry.key] || '', flags.excludeModel)) flags.exclude.push(entry.key);
    }
  }

  const qualifiedPath = flags.qualified !== null
    ? path.resolve(expandHome(flags.qualified, env))
    : defaultQualifiedPath(env);

  let qualified = null;
  let qualifiedSource = PACE_SOURCE_LABEL;
  let rawQualified = null;
  try {
    rawQualified = fs.readFileSync(qualifiedPath, 'utf8');
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      if (namedSeat) {
        qualified = { schema: QUALIFIED_SCHEMA, rows: [] }; // no qualified alternative can be claimed
      } else {
        process.stderr.write(`pace-select.js: cannot read qualified file (${qualifiedPath}): ${err.message}\n`);
        return EXIT_USAGE;
      }
    }
  }
  if (rawQualified !== null) {
    try {
      qualified = JSON.parse(rawQualified);
      validateQualified(qualified);
    } catch (err) {
      if (namedSeat) {
        qualified = { schema: QUALIFIED_SCHEMA, rows: [] };
      } else {
        process.stderr.write(`pace-select.js: invalid qualified file (${qualifiedPath}): ${err.message}\n`);
        return EXIT_USAGE;
      }
    }
    qualifiedSource = qualifiedPath;
  }

  let nowDate = null;
  if (flags.now !== null) {
    nowDate = new Date(flags.now);
    if (Number.isNaN(nowDate.getTime())) {
      process.stderr.write(`pace-select.js: --now is not an ISO time: ${flags.now}\n`);
      return EXIT_USAGE;
    }
  }
  const checkEndpoint = (ep, entry) => defaultCheckEndpoint(ep, env, entry);
  const dispatchCheap = Boolean(flags.dispatch && !flags.namedRunner && !flags.namedModel && !flags.namedEndpoint);
  // Usage source (task 01MASSMV6GZ231ZP3GB69SF3RZ): the live quota table
  // `fleet seats --quota --json` through the shared 60 s read cache. pace.v1.json is
  // no longer read by default; an explicit --pace (or $AUTOPILOT_PACE_FILE) stays as
  // the offline override (replay, tests). An unreadable table is all engines without
  // a reading — the selection still answers through the paid-subscription path.
  let paceRead;
  const paceEnvOverride = typeof env.AUTOPILOT_PACE_FILE === 'string' && env.AUTOPILOT_PACE_FILE.trim() !== '';
  if (flags.pace !== null || paceEnvOverride) {
    paceRead = readPaceFile(flags.pace, env);
  } else {
    const quota = require('./lib/quota-table').paceFromQuota({ env, now: nowDate || undefined });
    paceRead = { ok: true, path: quota.source, status: 'ok', error: null, pace: quota.pace };
  }
  if (!paceRead.ok) {
    if (paceRead.status === 'missing') {
      if (!flags.dispatch) process.stderr.write(`pace-select.js: pace file not found: ${paceRead.path}\n`);
      const unknownResult = selectEngine({
        pace: { schema: PACE_SCHEMA, generated_at: null, rows: [] },
        pools,
        roles,
        role: flags.role,
        files: flags.files, excludeFamily: flags.excludeFamily,
        exclude: flags.exclude,
        checkEndpoint,
        qualified,
        qualifiedSource,
        scope: flags.scope,
        now: nowDate,
        cnLimitChecked: flags.cnLimitChecked,
        env,
        dispatchCheap,
        noLocal: flags.noLocal,
      });
      return emitSelection(unknownResult, flags, null, pools, roles, nowDate);
    }
    if (flags.dispatch) return emitSelection({ engine: null, reason: 'pace_unknown' }, flags, null, pools, roles, nowDate);
    if (paceRead.status === 'invalid_json') {
      process.stderr.write(`pace-select.js: pace file is not JSON (${paceRead.path}): ${paceRead.error}\n`);
      return EXIT_USAGE;
    }
    process.stderr.write(`pace-select.js: cannot read pace file (${paceRead.path}): ${paceRead.error}\n`);
    return EXIT_USAGE;
  }
  const pace = paceRead.pace;

  let result;
  try {
    result = selectEngine({
      pace,
      pools,
      roles,
      role: flags.role,
      files: flags.files, excludeFamily: flags.excludeFamily,
      exclude: flags.exclude,
      checkEndpoint,
      qualified,
      qualifiedSource,
      scope: flags.scope,
      now: nowDate,
      cnLimitChecked: flags.cnLimitChecked,
      env,
      dispatchCheap,
      noLocal: flags.noLocal,
    });
  } catch (err) {
    if (flags.dispatch) return emitSelection({ engine: null, reason: 'pace_unknown' }, flags, pace, pools, roles, nowDate);
    process.stderr.write(`pace-select.js: ${err.message}\n`);
    return err.exitCode || EXIT_USAGE;
  }

  return emitSelection(result, flags, pace, pools, roles, nowDate);
}

if (require.main === module) {
  process.exit(main());
}

module.exports = {
  selectEngine,
  loadPools,
  loadRoles,
  mergePools,
  engineFamilyOf,
  defaultCheckEndpoint,
  inAvailableWindow,
  seamDayBlock,
  defaultPacePath,
  resolvePacePath,
  readPaceFile,
  isLowStatus,
  LOW_STATUS_RE,
  defaultQualifiedPath,
  main,
  POOLS_PATH,
  ROLES_PATH,
  RESOLVE_ENDPOINT_SH,
  OVER_PACE_SLACK_FLOOR,
  QUALIFIED_SCHEMA,
  EXIT_OK,
  EXIT_USAGE,
  EXIT_PACE_UNKNOWN,
};
