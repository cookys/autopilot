#!/usr/bin/env node
'use strict';

/**
 * noncq.js — queue of work any non-Claude engine can do (noncq W1).
 *
 * Lanes file items (review-seat1 / research / replay / data / draft). When a
 * capacity.pace/1 row for a mapped non-Claude pool is fresh (stale === false),
 * hours_to_reset is under 24 h and not negative, a present reset_at has not
 * passed, a present seen_at is within 24 h, the file's generated_at is within
 * the last hour, and the row still has quota (a numeric used_pct < 100;
 * waste_pct_if_unused is never a substitute), `drain` dispatches queued
 * items whose prefer list names that pool's engine key through the read-only
 * rails (dispatch-review / dispatch-author), then reaps finished runs and
 * notifies the filing lane. A stale or missing reading is unknown: it does
 * not qualify and it does not cancel another row that shows headroom. Status
 * `ok` (in use, not only `ALERT_behind`) still counts when quota remains.
 * An empty qualifying pool is reported once per 6 h, naming the pool the
 * number came from; the queue is never filled with busy-work.
 *
 * Author prompts list each input by absolute path, byte size and sha256.
 * Input contents are never inlined. `add` refuses (exit 2) when that prompt,
 * plus diff and spec bytes for review-seat1, exceeds 150000 bytes, when
 * two `--input` files share a basename, or when the `--brief` file's first
 * 8 lines omit any gate header (`Size:`, `Role:`, `Scope:`, `Task-Class:`) or
 * use a `Task-Class:` outside noncq's fixed task-class set.
 * `--needs-shell` stores `needs_shell: true`; drain will not assign that item
 * to a runner of `agy`.
 * Notify copies `result.md` to `share/result.md` (0640), uploads it with the
 * fleet bin, and puts `ref=<sha256>` on the line (`upload_failed:<reason>` if
 * upload fails). A rail failure whose stderr or raw log contains `agy_stdin_ceiling`
 * is terminal.
 *
 * USAGE:
 *   scripts/noncq.js add --lane A --kind K --brief F --accept S [--accept S]...
 *     --prefer k1,k2 [--input F]... [--needs-shell] [--wall 20m] [--expires 72h]
 *     [--diff F --spec F]   # required for review-seat1; refused otherwise
 *   scripts/noncq.js list [--state S] [--json]
 *   scripts/noncq.js drain [--pace <pace.v1.json>] [--dry-run] [--json]
 *     # default input: the live `fleet seats --quota --json` table (lib/quota-table.js,
 *     # the same reader as pace-select). --pace / AUTOPILOT_PACE_FILE: replay and tests.
 *
 * Queue root: AUTOPILOT_NONCQ_DIR or ~/.autopilot/noncq (0700). Item dir
 * items/<id>/ with item.json (0600), brief.md, optional inputs/, diff.patch,
 * spec.md; later result.md + receipt.json. Writes under scripts/lib/jsonl-store
 * withWriteLock.
 *
 * Env: AUTOPILOT_NONCQ_DIR, AUTOPILOT_NONCQ_REPORT_TO (empty reports; falls back
 * to AUTOPILOT_PM_ADDRESS), AUTOPILOT_FLEET_BIN (default fleet; send and upload).
 * Test seams:
 * AUTOPILOT_NONCQ_RAIL_DIR (fake dispatch-*.sh), AUTOPILOT_NOW (ISO clock).
 *
 * EXIT: 0 ok · 2 bad input / usage.
 *
 * Node >= 20.10, built-ins only. Contract: references/noncq.md.
 * Pool map: scripts/lib/noncq-pools.json.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const {
  expandTilde,
  ensureDir,
  withWriteLock,
} = require('./lib/jsonl-store.js');
const {
  PACE_SCHEMA,
  finiteNum,
  isFreshRow,
  isSeenAtFresh,
  rowRemaining,
} = require('./lib/pace-reading.js');
// Fleet-Task 01MAHPMW90WMMF1HA1F2N3W4RA: clear the repo-selecting git env (GIT_DIR,
// GIT_WORK_TREE, ...) before any argument or git call — main program only: a required
// instance must not touch the importer's environment.
// Contract and rationale: lib/git-env-sanitize.js.
if (require.main === module) require('./lib/git-env-sanitize').gitEnvSanitize();
const NONCQ_TASK_CLASSES = Object.freeze(['format-convert', 'log-summary', 'simple-script', 'test-scaffold']);

const SCHEMA = 'noncq/1';
const KINDS = Object.freeze(['review-seat1', 'research', 'replay', 'data', 'draft']);
const STATES = Object.freeze(['queued', 'dispatched', 'done', 'failed', 'expired']);
const MAX_ATTEMPTS = 2;
const PROMPT_MAX_BYTES = 150000;
const EMPTY_COOLDOWN_MS = 6 * 60 * 60 * 1000;
// A pace file generated over an hour ago is a stale snapshot, not a reading.
const GENERATED_AT_MAX_AGE_MS = 3600 * 1000;
const EMPTY_SOURCE_LINE = 'lane backlog items that are ready and non-private';
const DEFAULT_WALL_MIN = 20;
const DEFAULT_EXPIRES_H = 72;
const LANE_RE = /^[^/\s]+\/[^/\s]+\/[^/\s]+$/;
const POOLS_PATH = path.join(__dirname, 'lib', 'noncq-pools.json');
const BRIEF_HEADER_EXAMPLE = [
  'Size: S',
  'Role: implementer',
  'Scope: docs/example.md',
  'Task-Class: simple-script',
].join('\n');

function usage(msg) {
  if (msg) process.stderr.write(`noncq.js: ${msg}\n`);
  process.stderr.write(
    'usage: noncq.js add --lane A --kind K --brief F --accept S [--accept S]...\n'
    + '                --prefer k1,k2 [--input F]... [--needs-shell] [--wall 20m] [--expires 72h]\n'
    + '                [--diff F --spec F]\n'
    + '                (--brief first 8 lines must include Size:, Role:, Scope:, Task-Class:)\n'
    + '       noncq.js list [--state S] [--json]\n'
    + '       noncq.js drain [--pace <pace.v1.json>] [--dry-run] [--json]\n',
  );
  process.exit(2);
}

function nowMs(env = process.env) {
  if (env.AUTOPILOT_NOW) {
    const t = Date.parse(env.AUTOPILOT_NOW);
    if (!Number.isFinite(t)) usage(`AUTOPILOT_NOW is not a valid ISO time: ${env.AUTOPILOT_NOW}`);
    return t;
  }
  return Date.now();
}

function nowIso(env = process.env) {
  return new Date(nowMs(env)).toISOString();
}

function queueRoot(env = process.env) {
  const raw = env.AUTOPILOT_NONCQ_DIR
    ? expandTilde(env.AUTOPILOT_NONCQ_DIR)
    : path.join(os.homedir(), '.autopilot', 'noncq');
  return path.resolve(raw);
}

function ensureQueue(root) {
  ensureDir(root);
  try { fs.chmodSync(root, 0o700); } catch { /* best-effort */ }
  ensureDir(path.join(root, 'items'));
  return root;
}

function lockOpts(root) {
  return { storeDir: root, lockFile: path.join(root, '.lock'), name: 'noncq' };
}

function withQueueLock(root, fn) {
  return withWriteLock(lockOpts(root), fn);
}

function loadPools(poolsPath = POOLS_PATH) {
  const raw = JSON.parse(fs.readFileSync(poolsPath, 'utf8'));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('noncq-pools.json must be an object');
  }
  return raw;
}

function knownEngineKeys(pools) {
  const keys = new Set();
  for (const entry of Object.values(pools)) {
    if (entry && typeof entry.key === 'string' && entry.key) keys.add(entry.key);
  }
  return keys;
}

function engineProfile(pools, key) {
  for (const entry of Object.values(pools)) {
    if (entry && entry.key === key) return entry;
  }
  return null;
}

function parseDurationToMinutes(raw, label) {
  const s = String(raw).trim();
  let m;
  if ((m = /^(\d+)\s*m$/i.exec(s))) return Number(m[1]);
  if ((m = /^(\d+)\s*h$/i.exec(s))) return Number(m[1]) * 60;
  if ((m = /^(\d+)$/.exec(s))) return Number(m[1]);
  usage(`${label} must look like 20m, 2h, or a bare minute count (got ${JSON.stringify(raw)})`);
}

function parseDurationToMs(raw, label) {
  const s = String(raw).trim();
  let m;
  if ((m = /^(\d+)\s*m$/i.exec(s))) return Number(m[1]) * 60 * 1000;
  if ((m = /^(\d+)\s*h$/i.exec(s))) return Number(m[1]) * 60 * 60 * 1000;
  if ((m = /^(\d+)\s*d$/i.exec(s))) return Number(m[1]) * 24 * 60 * 60 * 1000;
  if ((m = /^(\d+)$/.exec(s))) return Number(m[1]) * 60 * 60 * 1000; // bare = hours for expires
  usage(`${label} must look like 72h, 30m, or a bare hour count (got ${JSON.stringify(raw)})`);
}

function makeId(atMs) {
  const d = new Date(atMs);
  const y = d.getFullYear();
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const h = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  const hex = crypto.randomBytes(2).toString('hex');
  return `nq-${y}${mo}${day}-${h}${mi}-${hex}`;
}

function itemDir(root, id) {
  return path.join(root, 'items', id);
}

function itemJsonPath(dir) {
  return path.join(dir, 'item.json');
}

function writeJsonAtomic(file, obj, mode = 0o600) {
  const dir = path.dirname(file);
  ensureDir(dir);
  const tmp = path.join(dir, `.${path.basename(file)}.tmp.${process.pid}.${process.hrtime.bigint()}`);
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, { mode });
  try { fs.chmodSync(tmp, mode); } catch { /* best-effort */ }
  fs.renameSync(tmp, file);
}

function readItem(dir) {
  return JSON.parse(fs.readFileSync(itemJsonPath(dir), 'utf8'));
}

function writeItem(dir, item) {
  writeJsonAtomic(itemJsonPath(dir), item, 0o600);
}

function listItemDirs(root) {
  const itemsRoot = path.join(root, 'items');
  if (!fs.existsSync(itemsRoot)) return [];
  return fs.readdirSync(itemsRoot)
    .map((name) => path.join(itemsRoot, name))
    .filter((p) => {
      try { return fs.statSync(p).isDirectory() && fs.existsSync(itemJsonPath(p)); } catch { return false; }
    });
}

function loadAllItems(root) {
  const out = [];
  for (const dir of listItemDirs(root)) {
    try {
      out.push({ dir, item: readItem(dir) });
    } catch {
      // skip corrupt
    }
  }
  return out;
}

function copyFileInto(src, dest) {
  fs.copyFileSync(src, dest);
  try { fs.chmodSync(dest, 0o600); } catch { /* best-effort */ }
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/** Prompt text for an author rail. Input files are named, never inlined. */
function renderAuthorPrompt({ briefText, accept, inputs }) {
  const parts = [];
  parts.push('# Brief\n');
  parts.push(briefText);
  if (!briefText.endsWith('\n')) parts.push('\n');
  parts.push('\n# Acceptance\n');
  for (const a of accept) parts.push(`- ${a}\n`);
  if (inputs && inputs.length) {
    parts.push('\n# Inputs\n');
    parts.push('The input files are read-only and must be opened with the file tools.\n');
    for (const inp of inputs) {
      parts.push(`- ${inp.absPath}\n`);
      parts.push(`  bytes: ${inp.bytes}\n`);
      parts.push(`  sha256: ${inp.sha256}\n`);
    }
  }
  return parts.join('');
}

/**
 * Byte size of the author prompt, plus raw diff/spec bytes for review-seat1.
 * Input file bodies are not included — only the path listing.
 */
function measureAssembledBytes({ briefText, accept, inputs, diffBuf, specBuf }) {
  let n = Buffer.byteLength(renderAuthorPrompt({ briefText, accept, inputs }), 'utf8');
  if (diffBuf) {
    n += Buffer.byteLength('\n# Diff\n', 'utf8') + diffBuf.length;
    if (diffBuf.length === 0 || diffBuf[diffBuf.length - 1] !== 0x0a) n += 1;
  }
  if (specBuf) {
    n += Buffer.byteLength('\n# Spec\n', 'utf8') + specBuf.length;
    if (specBuf.length === 0 || specBuf[specBuf.length - 1] !== 0x0a) n += 1;
  }
  return n;
}

function refuseDuplicateInputBasenames(files) {
  const seen = new Set();
  for (const inp of files) {
    const base = path.basename(inp);
    if (seen.has(base)) usage(`duplicate input basename ${base}`);
    seen.add(base);
  }
}

function inputMetaFromFiles(files, destDir) {
  return files.map((inp) => {
    const buf = fs.readFileSync(inp);
    return {
      absPath: path.join(destDir, 'inputs', path.basename(inp)),
      bytes: buf.length,
      sha256: sha256Hex(buf),
    };
  });
}

function listInputMeta(dir) {
  const inDir = path.join(dir, 'inputs');
  if (!fs.existsSync(inDir)) return [];
  return fs.readdirSync(inDir).sort().map((name) => {
    const absPath = path.join(inDir, name);
    const buf = fs.readFileSync(absPath);
    return { absPath, bytes: buf.length, sha256: sha256Hex(buf) };
  });
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json' || a === '--dry-run' || a === '--needs-shell') {
      out[a.slice(2)] = true;
    } else if (a.startsWith('--')) {
      const key = a.slice(2);
      const val = argv[i + 1];
      if (val === undefined || val.startsWith('--')) usage(`flag --${key} needs a value`);
      i += 1;
      if (key === 'accept' || key === 'input') {
        if (!out[key]) out[key] = [];
        out[key].push(val);
      } else {
        out[key] = val;
      }
    } else {
      out._.push(a);
    }
  }
  return out;
}

function validateLane(lane) {
  if (typeof lane !== 'string' || !LANE_RE.test(lane)) {
    usage(`--lane must be a fleet address a/b/c (got ${JSON.stringify(lane)})`);
  }
}

function validateBriefHeader(briefPath, cwd = process.cwd()) {
  let lines = [];
  try { lines = fs.readFileSync(briefPath, 'utf8').split(/\r?\n/, 8); } catch { /* reported as missing headers */ }
  const field = (name) => (lines.map((line) => new RegExp(`(?:^|\\|)\\s*${name}:\\s*([^|]+)`, 'i').exec(line)?.[1]?.trim()).find(Boolean) || '');
  const size = field('Size').toUpperCase();
  const role = field('Role');
  const scope = field('Scope');
  const taskClass = field('Task-Class').toLowerCase();
  const missing = [];
  if (!size) missing.push('Size:');
  if (!role) missing.push('Role:');
  if (!scope) missing.push('Scope:');
  if (!taskClass) missing.push('Task-Class:');
  if (missing.length > 0) {
    throw new Error(
      `--brief 標頭（前 8 行）缺少必要欄位：${missing.join(', ')}\n`
      + '範例標頭區塊：\n'
      + `${BRIEF_HEADER_EXAMPLE}`,
    );
  }
  const allowed = NONCQ_TASK_CLASSES;
  if (!allowed.includes(taskClass)) {
    throw new Error(
      `--brief 標頭的 Task-Class ${JSON.stringify(taskClass)} 不在允許清單內；允許值：${allowed.join(', ')}\n`
      + '範例標頭區塊：\n'
      + `${BRIEF_HEADER_EXAMPLE}`,
    );
  }
}

function cmdAdd(flags, env = process.env) {
  const pools = loadPools();
  const keys = knownEngineKeys(pools);

  const lane = flags.lane;
  const kind = flags.kind;
  const brief = flags.brief;
  const accept = flags.accept || [];
  const preferRaw = flags.prefer;
  const inputs = flags.input || [];
  const diff = flags.diff;
  const spec = flags.spec;

  if (!lane) usage('--lane is required');
  if (!kind) usage('--kind is required');
  if (!brief) usage('--brief is required');
  if (!preferRaw) usage('--prefer is required');
  validateLane(lane);

  if (!KINDS.includes(kind)) usage(`--kind must be one of ${KINDS.join('|')} (got ${JSON.stringify(kind)})`);
  if (!Array.isArray(accept) || accept.length === 0 || accept.some((s) => !String(s).trim())) {
    usage('--accept requires at least one non-empty string');
  }
  if (!fs.existsSync(brief) || !fs.statSync(brief).isFile()) usage(`--brief file not found: ${brief}`);

  if (kind === 'review-seat1') {
    if (!diff || !spec) usage('review-seat1 requires --diff and --spec');
    if (!fs.existsSync(diff) || !fs.statSync(diff).isFile()) usage(`--diff file not found: ${diff}`);
    if (!fs.existsSync(spec) || !fs.statSync(spec).isFile()) usage(`--spec file not found: ${spec}`);
  } else if (diff || spec) {
    usage(`${kind} refuses --diff / --spec`);
  }

  const prefer = String(preferRaw).split(',').map((s) => s.trim()).filter(Boolean);
  if (prefer.length === 0) usage('--prefer needs at least one engine key');
  for (const k of prefer) {
    if (!keys.has(k)) usage(`--prefer unknown engine key ${JSON.stringify(k)} (known: ${[...keys].sort().join(',')})`);
  }

  let wallMin = DEFAULT_WALL_MIN;
  if (flags.wall !== undefined) {
    wallMin = parseDurationToMinutes(flags.wall, '--wall');
  }
  if (!Number.isInteger(wallMin) || wallMin < 1 || wallMin > 60) {
    usage(`--wall must be an integer 1..60 minutes (got ${wallMin})`);
  }

  const at = nowMs(env);
  let expiresMs = DEFAULT_EXPIRES_H * 60 * 60 * 1000;
  if (flags.expires !== undefined) {
    expiresMs = parseDurationToMs(flags.expires, '--expires');
  }
  if (!(expiresMs > 0)) usage('--expires must be positive');

  for (const inp of inputs) {
    if (!fs.existsSync(inp) || !fs.statSync(inp).isFile()) usage(`--input file not found: ${inp}`);
  }
  // Basename is the on-disk name under inputs/. Two sources with the same
  // basename would copy onto one path; refuse before any item dir is created.
  refuseDuplicateInputBasenames(inputs);
  validateBriefHeader(brief);

  const root = queueRoot(env);
  const id = makeId(at);
  const dir = itemDir(root, id);
  const inputMeta = inputMetaFromFiles(inputs, dir);
  const briefText = fs.readFileSync(brief, 'utf8');
  const diffBuf = kind === 'review-seat1' ? fs.readFileSync(diff) : null;
  const specBuf = kind === 'review-seat1' ? fs.readFileSync(spec) : null;
  const promptBytes = measureAssembledBytes({
    briefText,
    accept,
    inputs: inputMeta,
    diffBuf,
    specBuf,
  });
  if (promptBytes > PROMPT_MAX_BYTES) {
    usage(`assembled prompt is ${promptBytes} bytes, over the ${PROMPT_MAX_BYTES}-byte limit`);
  }

  ensureQueue(root);

  withQueueLock(root, () => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    copyFileInto(brief, path.join(dir, 'brief.md'));
    if (inputs.length) {
      const inDir = path.join(dir, 'inputs');
      fs.mkdirSync(inDir, { recursive: true, mode: 0o700 });
      for (const inp of inputs) {
        copyFileInto(inp, path.join(inDir, path.basename(inp)));
      }
    }
    if (kind === 'review-seat1') {
      copyFileInto(diff, path.join(dir, 'diff.patch'));
      copyFileInto(spec, path.join(dir, 'spec.md'));
    }
    const item = {
      schema: SCHEMA,
      id,
      lane,
      kind,
      accept: accept.map((s) => String(s)),
      prefer,
      wall_min: wallMin,
      created_at: new Date(at).toISOString(),
      expires_at: new Date(at + expiresMs).toISOString(),
      state: 'queued',
      attempts: 0,
      needs_shell: flags['needs-shell'] === true,
      result: null,
      notified: false,
    };
    writeItem(dir, item);
  });

  process.stdout.write(`${id}\n`);
  return 0;
}

function cmdList(flags, env = process.env) {
  const root = ensureQueue(queueRoot(env));
  const stateFilter = flags.state;
  if (stateFilter && !STATES.includes(stateFilter)) {
    usage(`--state must be one of ${STATES.join('|')}`);
  }
  const rows = loadAllItems(root)
    .map(({ item }) => item)
    .filter((it) => !stateFilter || it.state === stateFilter)
    .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));

  if (flags.json) {
    process.stdout.write(`${JSON.stringify({ items: rows }, null, 2)}\n`);
  } else {
    for (const it of rows) {
      process.stdout.write(
        `${it.id}\t${it.state}\t${it.kind}\t${it.lane}\tprefer=${(it.prefer || []).join(',')}\tneeds_shell=${it.needs_shell ? 'true' : 'false'}\n`,
      );
    }
  }
  return 0;
}

/**
 * Qualifying pace rows → Map engineKey → { profile, waste_pct_if_unused,
 * waste_pool, pools[] }. `waste_pool` names the pool the reported number came
 * from (an alias row must not be reported under the main pool's name).
 * `opts.now` pins the clock (ms or Date) so tests are deterministic.
 */
function qualifyingEngines(pace, pools, opts = {}) {
  const requireHoursLt24 = opts.requireHoursLt24 !== false;
  const now = opts.now === undefined
    ? Date.now()
    : (opts.now instanceof Date ? opts.now.getTime() : Number(opts.now));
  if (!pace || pace.schema !== PACE_SCHEMA || !Array.isArray(pace.rows)) {
    usage(`pace file must have schema ${JSON.stringify(PACE_SCHEMA)} and rows[]`);
  }
  const byKey = new Map();
  // A file generated over an hour ago is a stale snapshot: none of its rows is
  // a current reading. No generated_at is unknown — judge rows as before.
  const generatedAt = typeof pace.generated_at === 'string' && pace.generated_at.trim() !== ''
    ? Date.parse(pace.generated_at.trim())
    : Number.NaN;
  if (Number.isFinite(generatedAt) && Number.isFinite(now) && now - generatedAt > GENERATED_AT_MAX_AGE_MS) {
    return byKey;
  }
  for (const row of pace.rows) {
    // stale missing / null / true or non-object row: unknown (shared pace-reading).
    // Do not qualify and do not cancel a sibling alias row with fresh headroom.
    if (!isFreshRow(row)) continue;
    const poolName = row.pool;
    const entry = Object.prototype.hasOwnProperty.call(pools, poolName) ? pools[poolName] : null;
    // Unmapped pool name: not a verdict. It must not be read as "no quota".
    if (!entry) continue;
    if (entry.runner === 'kimi' && require('./lib/kimi-local-stop').isStopped(opts.env || process.env)) continue;
    if (row.class === 'claude' || row.class === 'scarce') continue;
    const status = typeof row.status === 'string' ? row.status : '';
    // `ok` is in-use with quota still left. ALERT_behind is the waste alert.
    // behind_early / no_source / unknown are not a quota reading.
    if (status !== 'ALERT_behind' && status !== 'ok') continue;
    const hours = finiteNum(row.hours_to_reset);
    if (hours === null) continue;
    if (hours < 0) continue; // the reset already came around
    if (requireHoursLt24 && !(hours < 24)) continue;
    // reset_at already passed: the window rolled over, this reading is void.
    const resetAt = typeof row.reset_at === 'string' && row.reset_at.trim() !== ''
      ? Date.parse(row.reset_at.trim())
      : Number.NaN;
    if (Number.isFinite(resetAt) && Number.isFinite(now) && now >= resetAt) continue;
    // A seen_at older than 24 h is an old reading; a row without seen_at
    // keeps the stale-flag rule above.
    const hasSeenAt = typeof row.seen_at === 'string' && row.seen_at.trim() !== '';
    if (hasSeenAt && !isSeenAtFresh(row, now)) continue;
    const remaining = rowRemaining(row);
    if (remaining === null) continue;
    // Known exhaustion does not qualify and does not clear another alias.
    if (!(remaining > 0)) continue;

    const key = entry.key;
    const cur = byKey.get(key);
    if (!cur) {
      byKey.set(key, {
        key,
        profile: entry,
        waste_pct_if_unused: remaining,
        waste_pool: poolName,
        pools: [poolName],
      });
    } else {
      if (remaining > cur.waste_pct_if_unused) {
        cur.waste_pct_if_unused = remaining;
        cur.waste_pool = poolName;
      }
      cur.pools.push(poolName);
    }
  }
  return byKey;
}

function railDir(env = process.env) {
  if (env.AUTOPILOT_NONCQ_RAIL_DIR) return path.resolve(env.AUTOPILOT_NONCQ_RAIL_DIR);
  return __dirname;
}

function assembleAuthorPrompt(dir, item) {
  const briefText = fs.readFileSync(path.join(dir, 'brief.md'), 'utf8');
  const text = renderAuthorPrompt({
    briefText,
    accept: item.accept,
    inputs: listInputMeta(dir),
  });
  const promptPath = path.join(dir, 'assembled-prompt.md');
  fs.writeFileSync(promptPath, text, { mode: 0o600 });
  return promptPath;
}

/** True when a failed rail's stderr or raw log names the agy stdin ceiling. */
function mentionsStdinCeiling(dir, parsed, stdoutText) {
  const chunks = [];
  if (stdoutText) chunks.push(String(stdoutText));
  try { chunks.push(fs.readFileSync(path.join(dir, 'rail.stderr'), 'utf8')); } catch { /* none */ }
  if (parsed && typeof parsed.error === 'string') chunks.push(parsed.error);
  if (parsed && typeof parsed.raw_log === 'string') {
    chunks.push(parsed.raw_log);
    try {
      if (parsed.raw_log && fs.existsSync(parsed.raw_log) && fs.statSync(parsed.raw_log).isFile()) {
        chunks.push(fs.readFileSync(parsed.raw_log, 'utf8'));
      }
    } catch { /* unreadable raw log */ }
  }
  return chunks.some((c) => c.includes('agy_stdin_ceiling'));
}

function buildRailCommand(dir, item, profile, runId, env) {
  const rails = railDir(env);
  const wall = `${item.wall_min}m`;
  const stdoutPath = path.join(dir, 'rail.stdout');
  const stderrPath = path.join(dir, 'rail.stderr');
  const exitPath = path.join(dir, 'rail.exit');
  // Resolve via railDir so AUTOPILOT_NONCQ_RAIL_DIR stubs never source the real script.
  const loadEnv = path.join(rails, 'load-endpoints-env.sh');

  let railScript;
  const args = [];
  if (item.kind === 'review-seat1') {
    railScript = path.join(rails, 'dispatch-review.sh');
    args.push(
      '--runner', profile.runner,
      '--model', String(profile.model),
      '--diff-file', path.join(dir, 'diff.patch'),
      '--spec-file', path.join(dir, 'spec.md'),
      '--timeout', wall,
    );
  } else {
    railScript = path.join(rails, 'dispatch-author.sh');
    const promptFile = assembleAuthorPrompt(dir, item);
    args.push(
      '--runner', profile.runner,
      '--model', String(profile.model),
      '--prompt-file', promptFile,
      '--timeout', wall,
    );
  }
  if (profile.endpoint) {
    args.push('--endpoint', profile.endpoint);
  }

  const argStr = args.map((a) => `'${String(a).replace(/'/g, `'\\''`)}'`).join(' ');
  const loadEnvQ = loadEnv.replace(/'/g, `'\\''`);
  const exitPathQ = exitPath.replace(/'/g, `'\\''`);
  const sourceBit = profile.endpoint
    ? `[ -f '${loadEnvQ}' ] && . '${loadEnvQ}'\nset +e`
    : '';
  // EXIT trap is registered BEFORE sourcing so an exit inside the sourced file still records rail.exit.
  const shell = [
    'set +e',
    `exit_path='${exitPathQ}'`,
    'trap \'ec=$?; set +e; printf "%s" "$ec" > "$exit_path.tmp"; mv "$exit_path.tmp" "$exit_path"\' EXIT',
    sourceBit,
    `bash '${railScript.replace(/'/g, `'\\''`)}' ${argStr} > '${stdoutPath.replace(/'/g, `'\\''`)}' 2> '${stderrPath.replace(/'/g, `'\\''`)}'`,
  ].filter((line) => line !== '').join('\n');

  return { shell, stdoutPath, stderrPath, exitPath, runId, railScript, args };
}

function spawnDetachedRail(shell, env) {
  const child = spawn('bash', ['-c', shell], {
    detached: true,
    stdio: 'ignore',
    env: { ...env, DISPATCH_DETACH: '0' },
  });
  child.unref();
  return child.pid;
}

function parseRailJson(stdoutText) {
  const lines = String(stdoutText).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const obj = JSON.parse(lines[i]);
      if (obj && typeof obj === 'object' && typeof obj.status === 'string') return obj;
    } catch {
      // keep scanning
    }
  }
  return null;
}

function expireItems(entries, atIso, dryRun, actions) {
  const atMs = Date.parse(atIso);
  for (const { dir, item } of entries) {
    // Expiry applies only to queued (incl. retryable failures requeued past expires_at).
    // Dispatched items are reaped first; still-running ones keep counting toward max_parallel.
    if (item.state !== 'queued') continue;
    const exp = Date.parse(item.expires_at);
    if (!Number.isFinite(exp) || !(exp <= atMs)) continue;
    actions.expired.push(item.id);
    if (dryRun) continue;
    item.state = 'expired';
    writeItem(dir, item);
  }
}

function reapOne(dir, item, atIso) {
  const exitPath = path.join(dir, 'rail.exit');
  if (!fs.existsSync(exitPath)) return null; // still running
  let exitCode = Number(fs.readFileSync(exitPath, 'utf8').trim());
  if (!Number.isFinite(exitCode)) exitCode = 1;
  let stdout = '';
  try { stdout = fs.readFileSync(path.join(dir, 'rail.stdout'), 'utf8'); } catch { /* empty */ }
  const parsed = parseRailJson(stdout);
  const receiptPath = path.join(dir, 'receipt.json');
  let receipt = {};
  try { receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8')); } catch { /* */ }

  const runId = (item.result && item.result.run_id) || receipt.run_id || null;
  const engine = (item.result && item.result.engine) || receipt.engine || null;

  const success = parsed && (parsed.status === 'authored' || parsed.status === 'reviewed');
  if (success) {
    let resultBody = '';
    if (parsed.status === 'authored') {
      const raw = parsed.raw_log;
      if (typeof raw === 'string' && raw && fs.existsSync(raw)) {
        resultBody = fs.readFileSync(raw, 'utf8');
      } else {
        resultBody = typeof parsed.raw_log === 'string' ? parsed.raw_log : JSON.stringify(parsed, null, 2);
      }
    } else {
      // reviewed → findings JSON
      const findings = parsed.findings;
      if (typeof findings === 'string') {
        try { resultBody = `${JSON.stringify(JSON.parse(findings), null, 2)}\n`; } catch {
          resultBody = `${JSON.stringify({ findings }, null, 2)}\n`;
        }
      } else {
        resultBody = `${JSON.stringify({ findings: findings ?? null, verdict: parsed.verdict ?? null }, null, 2)}\n`;
      }
    }
    const resultPath = path.join(dir, 'result.md');
    fs.writeFileSync(resultPath, resultBody, { mode: 0o600 });
    item.state = 'done';
    item.result = {
      status: 'done',
      path: resultPath,
      run_id: runId,
      engine,
      finished_at: atIso,
    };
    item.notified = false;
    writeItem(dir, item);
    writeJsonAtomic(receiptPath, { ...receipt, finished_at: atIso, rail: parsed, exit: exitCode }, 0o600);
    return { id: item.id, lane: item.lane, outcome: 'done', path: resultPath };
  }

  // failure path. agy_stdin_ceiling is terminal: the same prompt will be refused again.
  const attempts = (item.attempts || 0) + 1;
  item.attempts = attempts;
  const ceiling = mentionsStdinCeiling(dir, parsed, stdout);
  const failed = ceiling || attempts >= MAX_ATTEMPTS;
  item.state = failed ? 'failed' : 'queued';
  const resultPath = path.join(dir, 'result.md');
  const errBody = [
    `# noncq failure (attempt ${attempts}/${MAX_ATTEMPTS})`,
    `exit: ${exitCode}`,
    `rail_status: ${parsed ? parsed.status : 'unparseable'}`,
    parsed && parsed.error ? `error: ${parsed.error}` : '',
  ].filter(Boolean).join('\n') + '\n';
  fs.writeFileSync(resultPath, errBody, { mode: 0o600 });
  item.result = failed
    ? { status: 'failed', path: resultPath, run_id: runId, engine, finished_at: atIso }
    : null;
  item.notified = failed ? false : item.notified;
  // clear rail artifacts so a re-dispatch starts clean
  for (const name of ['rail.exit', 'rail.stdout', 'rail.stderr']) {
    try { fs.unlinkSync(path.join(dir, name)); } catch { /* */ }
  }
  writeItem(dir, item);
  writeJsonAtomic(receiptPath, { ...receipt, finished_at: atIso, rail: parsed, exit: exitCode, attempts }, 0o600);
  if (failed) return { id: item.id, lane: item.lane, outcome: 'failed', path: resultPath };
  return { id: item.id, lane: item.lane, outcome: 'requeued', path: resultPath };
}

function reapDispatched(entries, atIso, dryRun, actions) {
  const finished = [];
  const requeuedIds = new Set();
  for (const { dir, item } of entries) {
    if (item.state !== 'dispatched') continue;
    if (dryRun) {
      if (fs.existsSync(path.join(dir, 'rail.exit'))) actions.would_reap.push(item.id);
      continue;
    }
    const r = reapOne(dir, item, atIso);
    if (r && (r.outcome === 'done' || r.outcome === 'failed')) {
      finished.push(r);
      actions.reaped.push(r);
    } else if (r && r.outcome === 'requeued') {
      actions.requeued.push(r.id);
      requeuedIds.add(r.id);
    }
  }
  return { finished, requeuedIds };
}

/**
 * One predicate for "this queued item may be assigned to this engine profile".
 * `pickForEngine` and the [noncq-empty] count both call it. Skip-ids and
 * expiry stay with the caller: they are drain bookkeeping, not engine fit.
 * agy under dispatch-author has no usable shell, so needs_shell leaves the
 * item queued for a later non-agy engine.
 */
function itemEligibleForEngine(item, profile) {
  return item.state === 'queued'
    && Array.isArray(item.prefer)
    && item.prefer.includes(profile.key)
    && !(item.needs_shell === true && profile.runner === 'agy');
}

function pickForEngine(entries, engineKey, maxParallel, alreadyDispatchedCount, atMs, skipIds = new Set(), profile) {
  const slots = Math.max(0, maxParallel - alreadyDispatchedCount);
  if (slots === 0) return [];
  const eligible = entries
    .filter(({ item }) => itemEligibleForEngine(item, profile)
      && !skipIds.has(item.id)
      && Date.parse(item.expires_at) > atMs) // safety; expire pass already ran
    .map(({ dir, item }) => ({
      dir,
      item,
      rank: item.prefer.indexOf(engineKey),
    }))
    .sort((a, b) => {
      if (a.rank !== b.rank) return a.rank - b.rank;
      return String(a.item.created_at).localeCompare(String(b.item.created_at));
    });
  return eligible.slice(0, slots);
}

function countDispatched(entries, engineKey) {
  let n = 0;
  for (const { item, dir } of entries) {
    if (item.state !== 'dispatched') continue;
    let eng = item.result && item.result.engine;
    if (!eng) {
      try {
        const rec = JSON.parse(fs.readFileSync(path.join(dir, 'receipt.json'), 'utf8'));
        eng = rec.engine;
      } catch { /* */ }
    }
    if (eng === engineKey) n += 1;
  }
  return n;
}

function dispatchOne(dir, item, profile, engineKey, env, dryRun, actions) {
  const at = nowIso(env);
  const runId = `${item.id}-a${item.attempts || 0}-${crypto.randomBytes(2).toString('hex')}`;
  if (profile.model == null) {
    process.stderr.write(`noncq.js: skip engine ${engineKey}: model is null (not verified)\n`);
    actions.skipped_null_model.push(engineKey);
    return false;
  }
  // Dry-run: record the would-dispatch only — no assembleAuthorPrompt, no receipt, no spawn.
  if (dryRun) {
    const rails = railDir(env);
    const railScript = item.kind === 'review-seat1'
      ? path.join(rails, 'dispatch-review.sh')
      : path.join(rails, 'dispatch-author.sh');
    actions.dispatched.push({ id: item.id, engine: engineKey, run_id: runId, rail: railScript });
    return true;
  }

  const cmd = buildRailCommand(dir, item, profile, runId, env);
  actions.dispatched.push({ id: item.id, engine: engineKey, run_id: runId, rail: cmd.railScript });

  const receipt = {
    run_id: runId,
    engine: engineKey,
    runner: profile.runner,
    model: profile.model,
    endpoint: profile.endpoint || null,
    started_at: at,
    stdout_path: cmd.stdoutPath,
    exit_path: cmd.exitPath,
  };
  writeJsonAtomic(path.join(dir, 'receipt.json'), receipt, 0o600);
  item.state = 'dispatched';
  item.result = { status: 'dispatched', path: null, run_id: runId, engine: engineKey, finished_at: null };
  writeItem(dir, item);
  spawnDetachedRail(cmd.shell, env);
  return true;
}

function fleetSpawn(args, env = process.env) {
  const bin = env.AUTOPILOT_FLEET_BIN || 'fleet';
  const childEnv = { ...env };
  delete childEnv.FLEET_FYI;
  return spawnSync(bin, args, {
    encoding: 'utf8',
    timeout: 30000,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function fleetSend(lane, message, env = process.env) {
  const r = fleetSpawn(['send', lane, message], env);
  return r.status === 0;
}

function parsePrintedSha256(text) {
  const m = /[0-9a-fA-F]{64}/.exec(String(text || ''));
  return m ? m[0].toLowerCase() : null;
}

const UPLOAD_REASON_PREFIX = 'fleet upload: ';
const UPLOAD_REASON_MAX = 80;

function firstNonEmptyLine(text) {
  if (typeof text !== 'string' || text.length === 0) return '';
  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.trim() !== '') return line;
  }
  return '';
}

/** Leading `fleet upload: ` off, whitespace runs to `_`, then a token of at most 80. */
function sanitizeUploadReason(text) {
  let s = String(text);
  if (s.startsWith(UPLOAD_REASON_PREFIX)) s = s.slice(UPLOAD_REASON_PREFIX.length);
  s = s.replace(/\s+/g, '_').replace(/[^A-Za-z0-9._:()=-]/g, '');
  return s.length > UPLOAD_REASON_MAX ? s.slice(0, UPLOAD_REASON_MAX) : s;
}

function uploadFailureReason(r) {
  const line = firstNonEmptyLine(r && r.stderr) || firstNonEmptyLine(r && r.stdout);
  if (line) {
    const cleaned = sanitizeUploadReason(line);
    if (cleaned) return cleaned;
  }
  if (r && r.error && r.error.code) {
    const code = sanitizeUploadReason(String(r.error.code));
    if (code) return code;
  }
  if (r && typeof r.status === 'number') return `rc=${r.status}`;
  return 'rc=';
}

/** Upload the 0640 share copy. Same AUTOPILOT_FLEET_BIN seam as fleetSend. */
function fleetUpload(file, name, summary, env = process.env) {
  const r = fleetSpawn(['upload', file, '--name', name, '--summary', summary], env);
  if (r && !r.error && r.status === 0) {
    const sha = parsePrintedSha256(r.stdout);
    if (sha) return { sha };
  }
  return { reason: uploadFailureReason(r) };
}

/**
 * Copy result.md to items/<id>/share/result.md (0640) and upload it.
 * The notice keeps the local path and adds ref=<sha> or upload_failed:<reason>.
 */
function resultNoticeLine(row, env) {
  const src = row.path;
  let tag = 'upload_failed';
  try {
    if (src && fs.existsSync(src) && fs.statSync(src).isFile()) {
      const share = path.join(path.dirname(src), 'share', 'result.md');
      fs.mkdirSync(path.dirname(share), { recursive: true, mode: 0o750 });
      fs.copyFileSync(src, share);
      fs.chmodSync(share, 0o640);
      const uploaded = fleetUpload(share, `${row.id}-result.md`, `${row.id} ${row.outcome}`, env);
      tag = uploaded.sha ? `ref=${uploaded.sha}` : `upload_failed:${uploaded.reason}`;
    }
  } catch (err) {
    const code = err && err.code ? sanitizeUploadReason(String(err.code)) : '';
    tag = `upload_failed:${code || 'copy_error'}`;
  }
  return `${row.id} ${row.outcome} ${src} ${tag}`;
}

function notifyLanes(finished, entriesById, dryRun, actions, env) {
  // Group freshly finished + any prior done/failed not yet notified
  const pending = new Map(); // lane → [{id, outcome, path}]
  const add = (lane, row) => {
    if (!pending.has(lane)) pending.set(lane, []);
    pending.get(lane).push(row);
  };
  for (const f of finished) add(f.lane, f);
  for (const { dir, item } of entriesById) {
    if ((item.state === 'done' || item.state === 'failed') && item.notified === false) {
      const already = finished.some((f) => f.id === item.id);
      if (!already) {
        add(item.lane, {
          id: item.id,
          lane: item.lane,
          outcome: item.state,
          path: (item.result && item.result.path) || path.join(dir, 'result.md'),
        });
      }
    }
  }

  for (const [lane, rows] of pending) {
    const body = rows.map((r) => (dryRun
      ? `${r.id} ${r.outcome} ${r.path}`
      : resultNoticeLine(r, env)));
    const lines = ['[noncq-result]', ...body];
    const msg = `${lines.join('\n')}\n`;
    actions.notified.push({ lane, ids: rows.map((r) => r.id) });
    if (dryRun) continue;
    const ok = fleetSend(lane, msg, env);
    if (!ok) {
      actions.notify_failed.push(lane);
      continue;
    }
    for (const r of rows) {
      const hit = entriesById.find(({ item }) => item.id === r.id);
      if (!hit) continue;
      hit.item.notified = true;
      writeItem(hit.dir, hit.item);
    }
  }
}

function emptyStampPath(root) {
  return path.join(root, 'empty-stamps.json');
}

function loadEmptyStamps(root) {
  try {
    const o = JSON.parse(fs.readFileSync(emptyStampPath(root), 'utf8'));
    return o && typeof o === 'object' && !Array.isArray(o) ? o : {};
  } catch {
    return {};
  }
}

function reportIdleUsable(root, engineKey, waste, pool, ticketId, atMs, dryRun, actions, env) {
  const stamps = loadEmptyStamps(root);
  const prev = stamps[engineKey] ? Date.parse(stamps[engineKey]) : NaN;
  if (Number.isFinite(prev) && (atMs - prev) < EMPTY_COOLDOWN_MS) {
    actions.empty_suppressed.push(engineKey);
    return;
  }
  // PM ruling: notify only when the engine has idle capacity AND a usable
  // ticket exists but was not dispatched this drain — and name the ticket,
  // so the recipient can act. An empty queue (nothing to use) is not news.
  const msg = `[noncq-idle-usable] ${engineKey} waste_pct_if_unused=${waste} pool=${pool} ticket=${ticketId}\n${EMPTY_SOURCE_LINE}`;
  actions.empty_reported.push({ engine: engineKey, waste_pct_if_unused: waste, pool, ticket: ticketId });
  if (dryRun) return;

  const to = (env.AUTOPILOT_NONCQ_REPORT_TO || env.AUTOPILOT_PM_ADDRESS || '').trim();
  if (!to) {
    process.stderr.write(`noncq.js: ${msg} (no AUTOPILOT_NONCQ_REPORT_TO / AUTOPILOT_PM_ADDRESS)\n`);
  } else {
    const ok = fleetSend(to, `${msg}\n`, env);
    if (!ok) {
      process.stderr.write(`noncq.js: empty report send failed for ${engineKey}\n`);
      return; // do not stamp on failure — retry next drain
    }
  }
  stamps[engineKey] = new Date(atMs).toISOString();
  writeJsonAtomic(emptyStampPath(root), stamps, 0o600);
}

/**
 * The drain's pace input. --pace, else AUTOPILOT_PACE_FILE, pins a capacity.pace/1
 * file (replay, tests). Otherwise the live quota table; unreadable means no rows, so
 * nothing qualifies, and `why` names the reason.
 */
function loadDrainPace(flags, env, atMs) {
  const pinned = flags.pace || String(env.AUTOPILOT_PACE_FILE || '').trim();
  if (!pinned) {
    const quota = require('./lib/quota-table.js').paceFromQuota({ env, now: new Date(atMs) });
    return { pace: quota.pace, why: quota.ok ? '' : (quota.why || 'unreadable') };
  }
  const file = expandTilde(pinned);
  if (!fs.existsSync(file)) usage(`pace file not found: ${file}`);
  try {
    return { pace: JSON.parse(fs.readFileSync(file, 'utf8')), why: '' };
  } catch (e) {
    return usage(`pace file is not JSON: ${e.message}`);
  }
}

/** A 5-hour window at 100% whose reset is still ahead (or unknown) takes no work. */
function fiveHourFull(pace, key, atMs) {
  const window = pace.five_hour && pace.five_hour[key];
  if (!window || !(finiteNum(window.used_pct) >= 100)) return false;
  const reset = finiteNum(window.resets_at_ms);
  return reset === null || reset > atMs;
}

function cmdDrain(flags, env = process.env, opts = {}) {
  const dryRun = !!flags.dryRun || !!flags['dry-run'];
  const pools = loadPools(env.AUTOPILOT_NONCQ_POOLS || POOLS_PATH);
  const root = queueRoot(env);
  // Dry-run must not create the queue directory tree.
  if (!dryRun) ensureQueue(root);
  const atIso = nowIso(env);
  const atMs = nowMs(env);
  // A failed read still reaps and expires below; it only dispatches nothing.
  const { pace, why: quotaWhy } = loadDrainPace(flags, env, atMs);
  if (quotaWhy) {
    process.stderr.write(`noncq.js: quota table unreadable (${quotaWhy}): nothing dispatched this drain\n`);
  }

  const actions = {
    expired: [],
    would_reap: [],
    reaped: [],
    requeued: [],
    dispatched: [],
    skipped_null_model: [],
    notified: [],
    notify_failed: [],
    empty_reported: [],
    empty_suppressed: [],
    qualifying: [],
  };
  if (quotaWhy) actions.quota_error = quotaWhy;

  const requireHoursLt24 = opts.requireHoursLt24 !== false;
  const qualified = qualifyingEngines(pace, pools, { requireHoursLt24, env, now: atMs });
  for (const key of [...qualified.keys()]) {
    if (!fiveHourFull(pace, key, atMs)) continue;
    process.stderr.write(`noncq.js: skip engine ${key}: five_hour_full\n`);
    qualified.delete(key);
  }
  actions.qualifying = [...qualified.keys()];

  const runBody = () => {
    let entries = loadAllItems(root);
    // Reap finished dispatched items BEFORE expiry so a finished run past
    // expires_at is reaped (and its lane notified), not marked expired.
    const { finished, requeuedIds } = reapDispatched(entries, atIso, dryRun, actions);
    entries = dryRun ? entries : loadAllItems(root);

    expireItems(entries, atIso, dryRun, actions);
    entries = dryRun ? entries : loadAllItems(root);

    // Track picks in memory so one dry-run item is not reported for two engines.
    const pickedIds = new Set(requeuedIds);

    for (const [engineKey, info] of qualified) {
      const profile = engineProfile(pools, engineKey) || info.profile;
      if (profile.model == null) {
        process.stderr.write(`noncq.js: skip engine ${engineKey}: model is null (not verified)\n`);
        actions.skipped_null_model.push(engineKey);
        continue;
      }
      const dispatchedCount = countDispatched(entries, engineKey);
      const picks = pickForEngine(
        entries, engineKey, profile.max_parallel || 1, dispatchedCount, atMs, pickedIds, profile,
      );
      if (picks.length === 0) {
        // Notify only when the engine still has an idle slot AND a ticket
        // usable by this engine exists but was not dispatched (e.g. picked
        // for another engine earlier in this drain). Busy engines and
        // empty queues stay silent.
        const idle = dispatchedCount < (profile.max_parallel || 1);
        const usable = entries.filter(({ item }) => itemEligibleForEngine(item, profile)
          && Date.parse(item.expires_at) > atMs);
        if (idle && usable.length > 0) {
          reportIdleUsable(root, engineKey, info.waste_pct_if_unused, info.waste_pool, usable[0].item.id, atMs, dryRun, actions, env);
        }
        continue;
      }
      for (const pick of picks) {
        dispatchOne(pick.dir, pick.item, profile, engineKey, env, dryRun, actions);
        pickedIds.add(pick.item.id);
        // refresh so max_parallel counts the just-dispatched item within this drain
        if (!dryRun) {
          pick.item.state = 'dispatched';
        }
      }
      entries = dryRun ? entries : loadAllItems(root);
    }

    entries = dryRun ? entries : loadAllItems(root);
    notifyLanes(finished, entries, dryRun, actions, env);
  };

  if (dryRun) runBody();
  else withQueueLock(root, runBody);

  if (flags.json) {
    process.stdout.write(`${JSON.stringify(actions, null, 2)}\n`);
  } else {
    process.stdout.write(
      `noncq drain: qualifying=${actions.qualifying.join(',') || '-'} `
      + `expired=${actions.expired.length} dispatched=${actions.dispatched.length} `
      + `reaped=${actions.reaped.length} empty=${actions.empty_reported.length}`
      + `${dryRun ? ' (dry-run)' : ''}\n`,
    );
  }
  return 0;
}

function main(argv = process.argv.slice(2), env = process.env) {
  if (argv.length === 0 || argv[0] === '-h' || argv[0] === '--help') usage();
  const cmd = argv[0];
  const flags = parseArgs(argv.slice(1));
  if (cmd === 'add') return cmdAdd(flags, env);
  if (cmd === 'list') return cmdList(flags, env);
  if (cmd === 'drain') return cmdDrain(flags, env);
  usage(`unknown command ${JSON.stringify(cmd)}`);
}

if (require.main === module) {
  try {
    process.exit(main());
  } catch (err) {
    process.stderr.write(`noncq.js: ${err && err.message ? err.message : err}\n`);
    process.exit(2);
  }
}

module.exports = {
  main,
  cmdAdd,
  cmdList,
  cmdDrain,
  validateBriefHeader,
  qualifyingEngines,
  knownEngineKeys,
  loadPools,
  makeId,
  parseRailJson,
  assembleAuthorPrompt,
  buildRailCommand,
  SCHEMA,
  PACE_SCHEMA,
  KINDS,
  STATES,
  MAX_ATTEMPTS,
  EMPTY_COOLDOWN_MS,
  POOLS_PATH,
  queueRoot,
  nowMs,
};
