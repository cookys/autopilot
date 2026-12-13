#!/usr/bin/env node
'use strict';
/**
 * convergence-readout.js — read-only convergence readout: two open-task counts, one line,
 * exit code for `fleet watch --until` wake-up. Never writes a fleet task, never sends a message.
 *
 * Usage:
 *   node scripts/convergence-readout.js --g6
 *
 * G6 is a separate offline budget and hook review readout; see
 * docs/scripts-inventory.md. Its startup figure is an estimate, not actual session usage.
 *   node scripts/convergence-readout.js --g4-only [--g4-events <file>]
 *
 * G4 snapshot JSON (provided by the system that observes these events):
 *   {"downgrade":{"observations":N,"count":N},
 *    "unlock":{"observations":N,"seconds":N},
 *    "conflict":{"observations":N,"count":N}}
 * A count covers its stated observations; seconds is the latest gate-end to
 * actual unlock duration. Missing, malformed, or zero-sample metrics are 未驗.
 * --g4-only never calls fleet and exits 0 after printing the available evidence.
 *   node scripts/convergence-readout.js --qualified-file <JSON array> [--runs-dir <dir>]
 * G1 mode is read-only: qualification rows use runner, model, role, status (or
 * admission_status); failed implementer rows count exams, qualified rows admit seats.
 *   node scripts/convergence-readout.js [--state <file>] [--fleet-json <file>] [--s8-batch <ids-file>]
 *
 * Source: the JSON array of `fleet tasks --all --json --open-only`. The fleet binary is
 * AUTOPILOT_FLEET_BIN, else `fleet`. stdout goes to a private temp file (mkdtemp 0700 +
 * O_EXCL, streamed with readSync, then deleted) instead of a pipe: 600+ rows would exceed
 * spawnSync's default maxBuffer. --fleet-json <file> reads that file directly and skips the
 * fleet call (tests).
 *
 * Counts:
 *   S4  a row whose first_progress_at is empty (not started yet) and that is a plan task:
 *       either its parent (parent_task_id, else parent_id) is an open row whose title matches
 *       /計畫|plan/i (a plan umbrella; PM ruling 01M9KX5TQ5: `fleet tasks --json` has no body
 *       field, so the plan-to-tasks marker alone undercounts), or its title or any
 *       comments[].text has one line starting with "Plan: " that also contains " Phase: ".
 *       The rule is printed as the first output line (S4_RULE).
 *   S8  a row whose stage is an object with stage.stage === "merged" and whose next_step is
 *       empty or absent.
 *
 * State: --state <file>, default $HOME/.autopilot/state/convergence-readout.json,
 * storing {s4, s8, at}. Every run writes this run's numbers back, except a failed read.
 *
 * Output: line 1 is S4_RULE, line 2 is S8_RULE, line 3 "S4=<n>（上次 <m|無>） S8=<n>（上次 <m|無>）".
 * Next to the state file: <state>.s4-ids.txt holds this run's S4 task ids (rewritten every run);
 * <state>.s4-baseline.txt is written once, on the first successful run, and never rewritten
 * (the frozen baseline list the moved-back == cancelled check is counted against).
 * Exit (for courier `fleet watch --until`; exit 0 wakes):
 *   either count larger than the stored one, or the fleet read fails / the JSON is broken
 *   -> exit 0 (a failure prints one "讀取失敗：<原因>" line and leaves the state file alone);
 *   numbers unchanged or smaller -> exit 1 (a missing previous reading counts as unchanged;
 *   the state file is still written).
 * Node >= 20.10, built-ins only.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const DEFAULT_TIMEOUT_MS = 15000;
const MAX_REASON_CHARS = 180;

function fleetBin(env) {
  return (env && env.AUTOPILOT_FLEET_BIN) || 'fleet';
}

function oneLine(s) {
  return String(s == null ? '' : s).replace(/[\t\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function isBlank(v) {
  if (v == null) return true;
  if (typeof v === 'number') return false; // a finite or non-finite number is a value, not blank
  if (typeof v === 'string') return oneLine(v) === '';
  return false; // other types (objects, arrays, booleans) are values
}

function hasMarker(v) {
  // One line starting with "Plan: " that also contains " Phase: " on the same line.
  return String(v == null ? '' : v)
    .split(/\r\n|\r|\n/)
    .some((line) => line.startsWith('Plan: ') && line.includes(' Phase: '));
}

// PM 01M9PH1796: a row with a dispatch record in its comments has started even when no
// progress stamp was written (first_progress_at empty).
const DISPATCH_RECORD = /hetero-\d+-\d+-[0-9a-f]+|\[已派\]/;

function dispatched(t) {
  const comments = Array.isArray(t.comments) ? t.comments : [];
  return comments.some((c) => c && typeof c === 'object' && DISPATCH_RECORD.test(String(c.text || '')));
}

function rowTexts(t) {
  const texts = [];
  if (t && typeof t === 'object') {
    texts.push(t.title, t.body);
    const comments = Array.isArray(t.comments) ? t.comments : [];
    for (const c of comments) {
      if (c && typeof c === 'object') texts.push(c.text);
    }
  }
  return texts;
}

const S4_RULE = 'S4 口徑：未結、first_progress_at 空、留言無派工紀錄（hetero 派工編號或［已派］），且（母單 parent_task_id 為未結且標題含「計畫」或 plan 的單，或標題／留言有一行以「Plan: 」開頭且含「 Phase: 」）';
const S8_RULE = 'S8 口徑：stage 為物件且 stage.stage 為 "merged"，而 next_step 空或缺（已合併、沒寫下一步）';
const PLAN_TITLE = /計畫|plan/i;

function parentOf(t) {
  return t.parent_task_id || t.parent_id || '';
}

function s4Ids(tasks) {
  const byId = new Map();
  for (const t of tasks) {
    if (t && typeof t === 'object' && t.task_id) byId.set(String(t.task_id), t);
  }
  const ids = [];
  for (const t of tasks) {
    if (!t || typeof t !== 'object') continue;
    if (!isBlank(t.first_progress_at) || dispatched(t)) continue;
    const parent = byId.get(String(parentOf(t)));
    const underPlan = parent && PLAN_TITLE.test(String(parent.title || ''));
    if (underPlan || rowTexts(t).some(hasMarker)) ids.push(String(t.task_id || ''));
  }
  return ids;
}

function countS4(tasks) {
  return s4Ids(tasks).length;
}

function countS8(tasks) {
  let n = 0;
  for (const t of tasks) {
    if (!t || typeof t !== 'object') continue;
    if (!t.stage || typeof t.stage !== 'object' || Array.isArray(t.stage)) continue;
    if (t.stage.stage !== 'merged') continue;
    if (isBlank(t.next_step)) n += 1;
  }
  return n;
}

function count(tasks) {
  return { s4: countS4(tasks), s8: countS8(tasks) };
}

function fail(reason) {
  const chars = Array.from(oneLine(reason) || 'unknown');
  const line = chars.length <= MAX_REASON_CHARS ? chars.join('') : chars.slice(0, MAX_REASON_CHARS - 1).join('') + '…';
  return { ok: false, text: `讀取失敗：${line}\n` };
}

function readFd(fd) {
  const chunks = [];
  const buf = Buffer.alloc(64 * 1024);
  let pos = 0;
  let n;
  while ((n = fs.readSync(fd, buf, 0, buf.length, pos)) > 0) {
    chunks.push(Buffer.from(buf.subarray(0, n)));
    pos += n;
  }
  return Buffer.concat(chunks).toString('utf8');
}

// Parse a fleet tasks JSON document (array, or {tasks: [...]} envelope) into a row array.
function parseTasks(text) {
  if (!text.trim()) return fail('empty output');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return fail('unparsable json');
  }
  if (parsed && !Array.isArray(parsed) && Array.isArray(parsed.tasks)) {
    if (parsed.complete === false || parsed.error) return fail(oneLine(parsed.error) || 'incomplete task list');
    parsed = parsed.tasks;
  }
  if (!Array.isArray(parsed)) return fail('not an array');
  return { ok: true, tasks: parsed };
}

// Read the JSON from a file path (--fleet-json); no spawn.
function loadFromFile(file) {
  try {
    return parseTasks(fs.readFileSync(String(file), 'utf8'));
  } catch (e) {
    return fail(e.code || e.message);
  }
}

// Read via the fleet binary: stdout to a private temp file, never a pipe.
function loadFromFleet(env, timeoutMs) {
  let dir;
  let fd;
  let efd;
  try {
    const base = (env && env.TMPDIR) || os.tmpdir();
    dir = fs.mkdtempSync(path.join(base, 'convergence-readout-'));
    fs.chmodSync(dir, 0o700);
    const outPath = path.join(dir, 'out');
    const errPath = path.join(dir, 'err');
    const flags = fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL;
    fd = fs.openSync(outPath, flags, 0o600);
    efd = fs.openSync(errPath, flags, 0o600);
    const r = spawnSync(fleetBin(env), ['tasks', '--all', '--json', '--open-only'], {
      env,
      timeout: timeoutMs,
      stdio: ['ignore', fd, efd],
    });
    let stderr = '';
    try { stderr = oneLine(readFd(efd)); } catch { stderr = ''; }
    if (r.error) {
      const code = r.error.code === 'ETIMEDOUT' ? `timeout ${timeoutMs}ms` : (r.error.code || r.error.message);
      return fail(code);
    }
    if (r.status !== 0) return fail(stderr || `exit ${r.status}`);
    let text = '';
    try { text = readFd(fd); } catch (e) { return fail(e.code || e.message); }
    return parseTasks(text);
  } catch (e) {
    return fail(e.code || e.message);
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    if (efd !== undefined) { try { fs.closeSync(efd); } catch { /* ignore */ } }
    if (dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
  }
}

function defaultStatePath(env) {
  const home = (env && env.HOME) || os.homedir() || '';
  return path.join(home, '.autopilot', 'state', 'convergence-readout.json');
}

function readState(statePath) {
  let raw;
  try {
    raw = fs.readFileSync(statePath, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    return null; // unreadable state is the same as no previous reading: exit 1 path, state rewritten
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  return { s4: parsed.s4, s8: parsed.s8, at: parsed.at };
}

function writeState(statePath, cur) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify({ s4: cur.s4, s8: cur.s8, at: new Date().toISOString() }) + '\n');
}

function fmtPrev(v) {
  return typeof v === 'number' && Number.isFinite(v) ? String(v) : '無';
}

function g4Readout(file) {
  let data = {};
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* no evidence */ }
  const samples = row => row && Number.isSafeInteger(row.observations) && row.observations > 0;
  const count = row => samples(row) && Number.isSafeInteger(row.count) && row.count >= 0 && row.count <= row.observations ? row.count : '未驗';
  const unlock = data && data.unlock;
  const seconds = samples(unlock) && typeof unlock.seconds === 'number' && Number.isFinite(unlock.seconds) && unlock.seconds >= 0 ? unlock.seconds : '未驗';
  return `G4 降版=${count(data && data.downgrade)} 閘門結束到解鎖秒數=${seconds} 並行寫入衝突=${count(data && data.conflict)}\n`;
}

function run(opts = {}) {
  const env = opts.env || process.env;
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
  const statePath = opts.state ? String(opts.state) : defaultStatePath(env);
  const loaded = opts.fleetJson ? loadFromFile(opts.fleetJson) : loadFromFleet(env, timeoutMs);
  if (!loaded.ok) return { exit: 0, text: loaded.text, cur: null, prev: null };
  let batchLine = '';
  if (opts.s8Batch) {
    let ids;
    try {
      ids = fs.readFileSync(opts.s8Batch, 'utf8').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    } catch (e) {
      return { exit: 0, text: fail(`S8 batch: ${e.message}`).text, cur: null, prev: null };
    }
    if (new Set(ids).size !== ids.length) return { exit: 0, text: fail('S8 batch: duplicate IDs').text, cur: null, prev: null };
    const byId = new Map(loaded.tasks.filter((t) => t && t.task_id).map((t) => [String(t.task_id), t]));
    const rows = ids.filter((id) => byId.has(id)).map((id) => byId.get(id));
    const missing = ids.length - rows.length;
    const noStep = countS8(rows);
    const notMerged = rows.filter((t) => !t.stage || typeof t.stage !== 'object' || Array.isArray(t.stage) || t.stage.stage !== 'merged').length;
    const verdict = !ids.length || missing || notMerged ? '未驗' : noStep ? '未通過' : '通過';
    batchLine = `S8批次：總數=${ids.length} 無下一步=${noStep} 未讀到=${missing} 非merged=${notMerged} 結果=${verdict}\n`;
  }
  const cur = count(loaded.tasks);
  const ids = s4Ids(loaded.tasks);
  const prev = readState(statePath);
  const prevS4 = prev ? prev.s4 : null;
  const prevS8 = prev ? prev.s8 : null;
  const grew = (typeof prevS4 === 'number' && Number.isFinite(prevS4) && cur.s4 > prevS4)
    || (typeof prevS8 === 'number' && Number.isFinite(prevS8) && cur.s8 > prevS8);
  try {
    writeState(statePath, cur);
  } catch { /* a failed state write does not change the verdict; the line still prints */ }
  try {
    fs.writeFileSync(`${statePath}.s4-ids.txt`, ids.join('\n') + (ids.length ? '\n' : ''));
    const base = `${statePath}.s4-baseline.txt`;
    if (!fs.existsSync(base)) fs.writeFileSync(base, ids.join('\n') + (ids.length ? '\n' : ''));
  } catch { /* the id lists are side outputs; the counts still print */ }
  const exit = grew ? 0 : 1;
  const text = `${S4_RULE}\n${S8_RULE}\nS4=${cur.s4}（上次 ${fmtPrev(prevS4)}） S8=${cur.s8}（上次 ${fmtPrev(prevS8)}）\n${batchLine}${opts.g4Events ? g4Readout(opts.g4Events) : ''}`;
  return { exit, text, cur, prev };
}

function g1Readout(opts, env = process.env) {
  try {
    const rows = JSON.parse(fs.readFileSync(opts.qualifiedFile, 'utf8'));
    if (!Array.isArray(rows)) throw new Error('qualification file must be an array');
    const seats = new Set();
    const recorded = new Set();
    let failures = 0;
    for (const row of rows) {
      if (!row || typeof row.runner !== 'string' || typeof row.model !== 'string') throw new Error('qualification row needs runner and model');
      if (row.role && row.role !== 'implementer') continue;
      const status = row.admission_status || row.status;
      if (status === 'qualified') seats.add(JSON.stringify([row.runner, row.model]));
      if (status && status !== 'no_record') recorded.add(JSON.stringify([row.runner, row.model]));
      if (status === 'failed') failures++;
    }
    const dir = opts.runsDir || path.join(env.TMPDIR || os.tmpdir(), 'autopilot-dispatch-runs');
    let unqualified = 0;
    let recordedNotQualified = 0;
    const noRecord = new Map();
    for (const name of fs.readdirSync(dir).filter(n => n.endsWith('.manifest.json'))) {
      const row = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      if ((row.kind || row.role) !== 'implementer') continue;
      const key = JSON.stringify([row.runner, row.model]);
      if (seats.has(key)) continue;
      unqualified++;
      if (recorded.has(key)) recordedNotQualified++;
      else { const engine = `${row.runner}/${row.model}`; noRecord.set(engine, (noRecord.get(engine) || 0) + 1); }
    }
    const noRecordTotal = [...noRecord.values()].reduce((a, b) => a + b, 0);
    const top5 = [...noRecord.entries()].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0])).slice(0, 5).map(([e, n]) => `${e}=${n}`).join('、');
    return { exit: 0, text: `正式路徑資格測試失敗數：${failures}\n未合格引擎正式派工數：${unqualified}\nG1(a) 有考試紀錄且未合格卻被派：${recordedNotQualified}（判準，目標 0）\nG1(b) 無考試紀錄引擎派工數：${noRecordTotal}（不算 G1 未過；前五：${top5 || '無'}）\n` };
  } catch (e) {
    return { exit: 2, text: `G1 讀取失敗：${oneLine(e.message)}\n` };
  }
}

function parseArgs(argv) {
  const o = { state: null, fleetJson: null, g4Events: null, g4Only: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--runs-dir' || a === '--qualified-file') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) return { error: `${a} needs a path` };
      if (a === '--runs-dir') o.runsDir = value;
      else o.qualifiedFile = value;
    } else if (a === '--state') {
      o.state = argv[++i];
      if (!o.state) return { error: '--state needs a file path' };
    } else if (a === '--fleet-json') {
      o.fleetJson = argv[++i];
      if (!o.fleetJson) return { error: '--fleet-json needs a file path' };
    } else if (a === '--g4-events') {
      o.g4Events = argv[++i];
      if (!o.g4Events) return { error: '--g4-events needs a file path' };
    } else if (a === '--g4-only') {
      o.g4Only = true;
    } else if (a === '--s8-batch') {
      o.s8Batch = argv[++i];
      if (!o.s8Batch) return { error: '--s8-batch needs a file path' };
    } else {
      return { error: `unknown argument ${a}` };
    }
  }
  return o;
}

function evaluateG6(inventory, baseline, policy, today) {
  const hooks = [...inventory.defaultOn, ...inventory.optIn];
  const entries = policy.hooks || {};
  const dateValid = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
  const incomplete = hooks.filter((name) => {
    const e = entries[name];
    return !e || typeof e.owner !== 'string' || !e.owner.trim() || !dateValid(e.review_date);
  });
  const overdue = hooks.filter((name) => entries[name] && dateValid(entries[name].review_date) && entries[name].review_date < today);
  const parts = [baseline.entry_docs?.['CLAUDE.md'], baseline.session_start_static?.default, baseline.skills_descriptions];
  if (parts.some((v) => !v || !Number.isFinite(v.est_tokens))) throw new Error('startup baseline unavailable');
  const tokens = parts.reduce((n, v) => n + v.est_tokens, 0);
  if (!Number.isSafeInteger(policy.hook_limit) || policy.hook_limit < 1 || !Number.isSafeInteger(policy.startup_estimated_tokens_limit) || policy.startup_estimated_tokens_limit < 1) throw new Error('invalid G6 budget');
  return { missing: incomplete.length, overdue: overdue.length, hooks: hooks.length, tokens,
    ok: incomplete.length === 0 && overdue.length === 0 && !inventory.modErrors.length && hooks.length <= policy.hook_limit && tokens <= policy.startup_estimated_tokens_limit };
}

function main(argv) {
  if (argv.length === 1 && argv[0] === '--g6') {
    try {
      const policy = JSON.parse(fs.readFileSync(path.join(__dirname, 'convergence-g6-policy.json'), 'utf8'));
      const inventory = require('./check-hook-inventory.js').deriveInventory();
      const baseline = require('./lib/seat-rule-layers.js').measureLayers().baseline;
      const result = evaluateG6(inventory, baseline, policy, new Date().toISOString().slice(0, 10));
      process.stdout.write(`G6 初始靜態載入估算=${result.tokens}/${policy.startup_estimated_tokens_limit} tokens（CLAUDE.md + SessionStart default + skills descriptions；非實測）\nG6 hooks=${result.hooks}/${policy.hook_limit} 缺責任人或複查日=${result.missing} 複查逾期=${result.overdue}\n`);
      return result.ok ? 0 : 1;
    } catch (error) { process.stderr.write(`G6 讀取失敗：${error.message}\n`); return 2; }
  }
  const o = parseArgs(argv);
  if (o.error) {
    process.stderr.write(`${o.error}\n`);
    return 2;
  }
  if (o.g4Only) {
    process.stdout.write(g4Readout(o.g4Events));
    return 0;
  }
  if (o.runsDir && !o.qualifiedFile) {
    process.stderr.write('--runs-dir requires --qualified-file\n');
    return 2;
  }
  const r = o.qualifiedFile ? g1Readout(o) : run(o);
  process.stdout.write(r.text);
  return r.exit;
}

module.exports = { run, count, countS4, s4Ids, S4_RULE, S8_RULE, countS8, hasMarker, isBlank, main, parseTasks, defaultStatePath, evaluateG6 };

if (require.main === module) process.exit(main(process.argv.slice(2)));
