'use strict';

// stage-event.js — one fleet progress line for a transition the calling script just caused,
// and one fleet comment for a dispatch or merge failure.
//
//   emitStage({ taskId, stage, sha, detail, repoRoot, headSha, parkReleaseWait }) -> { ok, skipped? }
//   emitFailure({ taskId, phase, kind, engine, eventId, counted, detail }) -> { ok, line, skipped?, error? }
//
// Task id: the argument when it is a non-empty string, else the session marker's fleet_task_id
// (the marker stage-advance reads: AUTOPILOT_SESSION_MODE_DIR + the session id). Neither: return
// without a fleet call and without extra output. Never guess an id.
// Line: `[stage:<stage>] <detail>` (detail defaults to sha). Idempotent key is task id + stage + sha,
// stored in stage-events.json under the session-marker directory, or under $XDG_RUNTIME_DIR/autopilot
// when AUTOPILOT_SESSION_MODE_DIR is unset and XDG_RUNTIME_DIR is set. A repeat key writes nothing.
// A fleet failure prints exactly one stderr line `stage-event: <reason>` per process and does not throw.
//
// stage === 'merged' additionally parks the task on the typed release wait and carries the next step,
// unless the caller passes parkReleaseWait: false (land-branch's pushed land already decided the
// wait — ok, failed, or skipped — and a second park must not overwrite or backfill it). Other
// callers omit the flag and keep this park. The pair runs under the same idempotent key
// (after the progress line; one process emits them once):
//   fleet task progress <id> waiting --waiting-on release:<repo>@<sha10> \
//     stage-event: merged, awaiting rollout readback --next-step "換版上線後在原單讀回交件 by <UTC today+1 YYYY-MM-DD>"
// <repo> is repoRoot's `git remote get-url origin` last segment (trailing slashes and one `.git` stripped;
// the directory name when there is no origin), <sha10> the first 10 characters of the sha, the date UTC
// tomorrow. The flag text must be "<what> by <YYYY-MM-DD>" (fleet's own rule). A failure of either call
// prints the same single stderr line and writes no keys, so the next process retries the pair.
// EXCEPTION (obsnorel-1224): a merge whose every changed file (vs the FIRST parent) is test/docs parks
// NO wait — emitStage returns { ok, skipped: 'no_product_files' } before any write and the ticket
// auto-closes at merge; every classification failure falls back to writing the wait.
// OBSCLOSE-1224: the classification only ever judges THIS run's own merge — `sha` must be a
// merge commit whose SECOND parent is `headSha` (the reviewed head the caller passes; the
// second parent of a land-branch/direct merge IS that tip). No headSha, a non-merge sha (a
// rerun that walked the already-merged path falls back to the lane tip), or a second parent
// that belongs to someone else's later merge on the destination: the wait is written, never
// a classification of the wrong commit. Product/test/docs is per PATH with renames judged on
// BOTH endpoints (`git diff -M` old/new): a plugin-loaded .md (a .md in a subdirectory outside
// docs/ and project/ — skills/*/SKILL.md, agents/*.md, references/seat-rules/*.md and their
// platforms/ mirrors) is a product file; only a root-level .md and docs/, project/ .md are
// docs. Everything else (test files, .autopilot/) stays gate.isProductPath.
// Other stages keep the single progress call.
//
// Failure line (fleet task comment, never task progress / task update):
//   [fail:<實作|合併>/<n|->] <kind> engine=<engine> run=<eventId>[ <detail>]
// Review line (fleet task comment, no fail semantics):
//   [review] verdict=<V> engine=<engine> run=<event>
//   Dedup key: task + event + verdict (review-scoped, separate from task-fail-keys.state).
//   n starts at 1 from the max numbered line of that phase on the supersedes chain.
//   The same task + event id + kind is not written again (local task-fail-keys.state — never *.json: the marker dir is globbed for markers —, or a comment
//   that already has that run and kind). A counted event whose history cannot be read uses `?`.
//   AUTOPILOT_TASK_FAIL_WRITE=0 writes nothing. A failed comment is appended to task-failures.jsonl
//   (at, task, key, line) in the same state directory.
// CLI (only when this file is the main module):
//   node scripts/lib/stage-event.js fail --task <id> --phase <實作|合併> --kind <k> --engine <e>
//     --event <id> (--counted|--uncounted) [--detail <one line>]
//   node scripts/lib/stage-event.js review --task <id> --engine <e> --event <id> --verdict <V>
//   Always exits 0 and prints one JSON object.
// Node >= 20.10, built-ins only.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const sessionMode = require('../session-mode');
const fleetTask = require('./fleet-task');
const seatWrite = require('./fleet-seat-write');

let fleetDown = false;

const FAIL_PHASES = ['實作', '合併'];
const FAIL_RE = /^\[fail:(實作|合併)\/(\d+|-|\?)\] (\S+) engine=(\S+) run=(\S+)(?: (.*))?$/;
const TOKEN_RE = /^[^\s]+$/;

function stateDir() {
  if (process.env.AUTOPILOT_SESSION_MODE_DIR) return sessionMode.markerDir();
  const xdg = process.env.XDG_RUNTIME_DIR;
  if (xdg) return path.join(xdg, 'autopilot');
  return sessionMode.markerDir();
}

function resolveTaskId(taskId) {
  if (typeof taskId === 'string' && taskId.trim()) return taskId.trim();
  try {
    const marker = sessionMode.readSessionRecord();
    const id = marker && typeof marker.fleet_task_id === 'string' ? marker.fleet_task_id.trim() : '';
    return id || '';
  } catch {
    return '';
  }
}

function readKeys(file) {
  try {
    const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!obj || typeof obj !== 'object' || !obj.keys || typeof obj.keys !== 'object') return {};
    return obj.keys;
  } catch {
    return {};
  }
}

// Repo name for the merged release wait: repoRoot's `git remote get-url origin` last segment
// (trailing slashes and one `.git` stripped), the directory name when there is no origin.
// Same shape as land-branch's release wait; every git failure falls back to the dir name.
function mergedRepoName(repoRoot) {
  const fallback = (() => {
    try {
      return path.basename(path.resolve(repoRoot || process.cwd()));
    } catch {
      return '';
    }
  })();
  if (!repoRoot) return fallback;
  try {
    // Strip GIT_DIR/GIT_WORK_TREE: a land hook or any wrapping git process leaks them, and they
    // would make `git -C repoRoot` resolve THAT repo instead of repoRoot's own origin.
    const { GIT_DIR, GIT_WORK_TREE, ...gitEnv } = process.env;
    const git = spawnSync('git', ['-C', String(repoRoot), 'remote', 'get-url', 'origin'], {
      encoding: 'utf8', env: gitEnv, timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (git.error || git.status !== 0) return fallback;
    const s = String(git.stdout || '').trim().replace(/[\\/]+$/, '').replace(/\.git$/, '');
    const cut = Math.max(s.lastIndexOf('/'), s.lastIndexOf(':'));
    const name = cut >= 0 ? s.slice(cut + 1) : s;
    return name || fallback;
  } catch {
    return fallback;
  }
}

// UTC tomorrow, YYYY-MM-DD.
function utcTomorrow() {
  return new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

// `git rev-parse --verify` of one ref inside repoRoot; '' on any failure (unknown ref, not a
// commit, not a repo, timeout). GIT_DIR/GIT_WORK_TREE stripped for the same reason as
// mergedRepoName: a land hook or wrapping git process leaks them and `git -C repoRoot` would
// resolve THAT repo instead.
function gitRevParse(repoRoot, ref) {
  const { GIT_DIR, GIT_WORK_TREE, ...gitEnv } = process.env;
  const g = spawnSync('git', ['-C', String(repoRoot), 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`], {
    encoding: 'utf8', env: gitEnv, timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (g.error || g.status !== 0) return '';
  return String(g.stdout || '').trim().toLowerCase();
}

// Product/test/docs for ONE path (Fleet-Task 01M9TH43500T3NVNW7517GKB3V): a `.md` in a
// SUBDIRECTORY outside docs/ and project/ is loaded by the plugin runtime (skills/*/SKILL.md,
// agents/*.md, references/seat-rules/*.md, and their platforms/ mirrors) — a change to it is a
// product change even though isProductPath answers false for every .md. Only a root-level .md
// (CHANGELOG.md, README.md) and docs/, project/ .md stay docs. Every non-.md judgment (test
// files, .autopilot/) stays isProductPath's.
function isProductishPath(gate, p) {
  const s = String(p || '');
  if (!s) return false;
  if (/\.md$/.test(s)) return s.includes('/') && !s.startsWith('docs/') && !s.startsWith('project/');
  return Boolean(gate.isProductPath(s));
}

// obsfold-1224 (M3): TRUE = the full ancestor history (全部祖先) BEFORE this merge already
// mentions the ticket (an earlier merge of the same ticket), or the lookup failed. Either way the caller
// must write the wait: a prior product merge's rollout readback may still be pending, and a
// later test-only merge must not auto-close the ticket out from under it. FALSE = the query
// ran clean and found nothing — the caller classifies this merge on its own.
function priorMergeMentionsTicket(repoRoot, sha, ticketId) {
  if (!String(ticketId || '').trim()) return false;
  const { GIT_DIR, GIT_WORK_TREE, ...gitEnv } = process.env;
  const g = spawnSync('git', ['-C', String(repoRoot), 'log', '-F', '--grep', String(ticketId), `${sha}^1`], {
    encoding: 'utf8', env: gitEnv, timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (g.error || g.status !== 0) return true; // failed lookup: fail safe, write the wait
  return String(g.stdout || '').trim() !== '';
}

// Pure test/docs merge (Fleet-Task 01M9TH43500T3NVNW7517GKB3V): when EVERY file the merge
// brought in (the merge commit against its FIRST parent) is a test or docs file, no release
// wait is parked and close_merged_ticket auto-closes the ticket at merge. The classification
// runs ONLY on this run's own merge: `sha` must be a merge commit whose second parent is
// `headSha` (the reviewed head; see the header EXCEPTION). A rerun that walked the
// already-merged path passes the lane tip (not a merge), and a MERGE_SHA pointing at someone
// else's later merge fails the second-parent match — both write the wait. Renames are judged
// on both endpoints (oldPath from `git diff -M`). The product/test/docs notion is
// new-mechanism-gate.js's changedFiles/isProductPath — the same list the M6 gate judges, never
// a second copy, extended only by isProductishPath above. Fail-safe: a git failure, an empty
// file list, a classifier error or a timeout answers '' and the caller writes the wait exactly
// as before. (The whole emitStage call runs under ticket-run's `timeout 15`, which bounds the
// classification too.)
// obsfold-1224 (M3): `ticketId` — when this ticket's full ancestor history already carries
// an earlier merge (the ticket's FIRST merge parked the release wait and stayed open for the
// rollout readback), the wait is written and the close is withheld no matter how test-only
// THIS merge is; a lookup failure writes the wait too.
function mergedWaitSkipReason(repoRoot, sha, headSha, ticketId) {
  try {
    const head = String(headSha || '').trim().toLowerCase();
    if (!head) return '';
    const shaText = String(sha);
    // sha^2 resolves only for a merge commit; anything else (and any mismatch) refuses.
    if (gitRevParse(repoRoot, `${shaText}^2`) !== head) return '';
    if (priorMergeMentionsTicket(repoRoot, shaText, ticketId)) return '';
    const gate = require(process.env.AUTOPILOT_STAGE_EVENT_PRODUCT_GATE_JS || path.join(__dirname, 'new-mechanism-gate.js'));
    const files = gate.changedFiles(String(repoRoot), `${shaText}^1`, shaText);
    if (!Array.isArray(files) || files.length === 0) return '';
    const productish = (f) => isProductishPath(gate, f && f.path) || isProductishPath(gate, f && f.oldPath);
    return files.every((f) => !productish(f)) ? 'no_product_files' : '';
  } catch {
    return '';
  }
}

function writeKeys(file, keys) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ keys }));
  fs.renameSync(tmp, file);
}

function emitStage({ taskId, stage, sha, detail, repoRoot, headSha, parkReleaseWait } = {}) {
  const id = resolveTaskId(taskId);
  if (!id) return { ok: true, skipped: 'no-task' };
  const stageName = String(stage || '');
  const shaText = String(sha || '');
  if (!stageName || !shaText) return { ok: true, skipped: 'incomplete' };
  const text = `[stage:${stageName}] ${detail == null || detail === '' ? shaText : detail}`;
  const file = path.join(stateDir(), 'stage-events.json');
  const key = `${id}\n${stageName}\n${shaText}`;
  const keys = readKeys(file);
  if (keys[key]) return { ok: true, skipped: 'duplicate' };
  if (fleetDown) return { ok: false, skipped: 'fleet-down' };
  const merged = stageName === 'merged';
  // obsnorel-1224: a pure test/docs merge parks no release wait — return before ANY write (no
  // progress line, no dedupe key) so a re-run re-decides and the close keeps getting retried.
  // Anything else, including every classification failure, falls through to the writes below.
  const waitSkip = merged ? mergedWaitSkipReason(repoRoot, shaText, headSha, id) : '';
  if (waitSkip) return { ok: true, skipped: waitSkip };
  // parkReleaseWait defaults to true. false skips only the typed wait; the [stage:] line
  // still goes out. Callers that do not register a wait themselves omit the flag.
  const waitArgs = merged && parkReleaseWait !== false
    ? [
      'task', 'progress', id, 'waiting',
      '--waiting-on', `release:${mergedRepoName(repoRoot)}@${shaText.slice(0, 10)}`,
      'stage-event: merged, awaiting rollout readback',
      '--next-step', `換版上線後在原單讀回交件 by ${utcTomorrow()}`,
    ]
    : null;
  // Both writes ride the shared seat-write entry (lib/fleet-seat-write.js): direct first,
  // and a seat-identity refusal (seat_mismatch / unattributed — a detached run) parks the
  // row in the write outbox for the seat's next foreground flush. A queued row IS a
  // delivered row for the dedupe key's purpose: the outbox dedupes content and the key
  // keeps a later process from enqueueing the same line twice.
  const writeViaSeat = (argv) => {
    const res = seatWrite.seatWrite({ argv, purpose: 'stage_event', timeoutMs: 15000 });
    if (res.ok) return { ok: true };
    return { ok: false, error: res.error };
  };
  const calls = [() => writeViaSeat(['task', 'update', id, text])];
  if (waitArgs) {
    calls.push(() => writeViaSeat(waitArgs));
  }
  for (const call of calls) {
    let result;
    try {
      result = call();
    } catch (error) {
      result = { ok: false, error: error.message };
    }
    if (!result.ok) {
      fleetDown = true;
      const why = String(result.error || 'fleet progress failed').split('\n')[0];
      process.stderr.write(`stage-event: ${why}\n`);
      return { ok: false, error: why };
    }
  }
  keys[key] = true;
  try {
    writeKeys(file, keys);
  } catch (error) {
    process.stderr.write(`stage-event: ${String(error.message || error).split('\n')[0]}\n`);
  }
  return { ok: true, text };
}

function taskRef(value) {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (value && typeof value === 'object') {
    if (typeof value.task_id === 'string' && value.task_id.trim()) return value.task_id.trim();
    if (typeof value.id === 'string' && value.id.trim()) return value.id.trim();
  }
  return '';
}

function commentText(entry) {
  if (typeof entry === 'string') return entry;
  if (!entry || typeof entry !== 'object') return '';
  if (typeof entry.text === 'string') return entry.text;
  if (typeof entry.body === 'string') return entry.body;
  return '';
}

function loadFailHistory(taskId) {
  const tasks = new Map();
  let unreadable = false;
  function load(id) {
    if (!id || tasks.has(id)) return tasks.get(id) || null;
    let result;
    try {
      result = fleetTask.show(id);
    } catch (error) {
      unreadable = true;
      return null;
    }
    if (!result.ok || !result.task || !Array.isArray(result.task.comments)) {
      unreadable = true;
      return null;
    }
    tasks.set(id, result.task);
    return result.task;
  }

  const backward = [];
  let cursor = String(taskId || '');
  const guard = new Set();
  while (cursor && !guard.has(cursor)) {
    guard.add(cursor);
    const task = load(cursor);
    if (!task) break;
    backward.push(cursor);
    const prev = taskRef(task.supersedes);
    if (!prev) break;
    cursor = prev;
  }
  const head = cursor && tasks.has(cursor) ? cursor : String(taskId || '');

  const ordered = [];
  const seen = new Set();
  let walk = tasks.has(head) ? head : '';
  while (walk && !seen.has(walk)) {
    const task = load(walk);
    if (!task) break;
    seen.add(walk);
    ordered.push(walk);
    walk = taskRef(task.superseded_by);
  }
  for (let i = backward.length - 1; i >= 0; i -= 1) {
    const id = backward[i];
    if (seen.has(id)) continue;
    seen.add(id);
    ordered.push(id);
  }

  const texts = [];
  for (const id of ordered) {
    for (const entry of tasks.get(id).comments) {
      const text = commentText(entry);
      if (text) texts.push(text);
    }
  }
  return { head: head || String(taskId || ''), unreadable, texts, members: ordered };
}

function parseFailLine(line) {
  const match = FAIL_RE.exec(String(line || '').trim());
  if (!match) return null;
  const slot = match[2];
  return {
    phase: match[1],
    slot,
    n: /^\d+$/.test(slot) ? Number(slot) : null,
    kind: match[3],
    engine: match[4],
    eventId: match[5],
    detail: match[6] || '',
  };
}

function linesOf(texts) {
  const out = [];
  for (const text of texts) {
    for (const line of String(text).split('\n')) {
      const parsed = parseFailLine(line);
      if (parsed) out.push(parsed);
    }
  }
  return out;
}

function token(value) {
  const text = String(value == null ? '' : value).trim();
  return TOKEN_RE.test(text) ? text : '';
}

function emitFailure({ taskId, phase, kind, engine, eventId, counted, detail } = {}) {
  if (process.env.AUTOPILOT_TASK_FAIL_WRITE === '0') return { ok: true, skipped: 'disabled' };
  const id = resolveTaskId(taskId);
  if (!id) return { ok: true, skipped: 'no-task' };
  const phaseName = String(phase || '');
  if (!FAIL_PHASES.includes(phaseName)) return { ok: false, error: 'bad phase' };
  const kindText = token(kind);
  const engineText = token(engine);
  const eventText = token(eventId);
  if (!kindText || !engineText || !eventText) return { ok: false, error: 'bad token' };
  if (counted !== true && counted !== false) return { ok: false, error: 'counted flag required' };
  let detailText = '';
  if (detail != null && String(detail) !== '') {
    detailText = String(detail).trim();
    if (!detailText || /[\r\n]/.test(detailText)) return { ok: false, error: 'bad detail' };
  }

  const keyFile = path.join(stateDir(), 'task-fail-keys.state');
  const key = `${id}\n${eventText}\n${kindText}`;
  const keys = readKeys(keyFile);
  if (keys[key]) return { ok: true, skipped: 'duplicate' };

  const history = loadFailHistory(id);
  const parsed = history.unreadable ? [] : linesOf(history.texts);
  if (parsed.some((row) => row.kind === kindText && row.eventId === eventText)) {
    return { ok: true, skipped: 'duplicate' };
  }

  let slot = '-';
  if (counted) {
    if (history.unreadable) slot = '?';
    else {
      let max = 0;
      for (const row of parsed) {
        if (row.phase === phaseName && row.n != null && row.n > max) max = row.n;
      }
      slot = String(max + 1);
    }
  }
  const line = `[fail:${phaseName}/${slot}] ${kindText} engine=${engineText} run=${eventText}${detailText ? ` ${detailText}` : ''}`;

  let result;
  try {
    // Shared seat-write entry: direct first; a seat-identity refusal queues the row for the
    // seat's foreground flush (detached run), any other refusal keeps the failure path.
    const run = seatWrite.seatWrite({ argv: ['task', 'comment', id, line], purpose: 'stage_event', timeoutMs: 8000 });
    result = run.ok ? { ok: true } : { ok: false, error: run.error };
  } catch (error) {
    result = { ok: false, error: error.message };
  }

  if (!result.ok) {
    const why = String(result.error || 'fleet comment failed').split('\n')[0];
    process.stderr.write(`stage-event: ${why}\n`);
    try {
      const file = path.join(stateDir(), 'task-failures.jsonl');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), task: id, key, line })}\n`);
    } catch (error) {
      const disk = String(error.message || error).split('\n')[0];
      process.stderr.write(`stage-event: ${disk}\n`);
      return { ok: false, line, error: why };
    }
    try { writeKeys(keyFile, { ...keys, [key]: true }); } catch { /* the jsonl row is the record */ }
    return { ok: false, line, error: why };
  }

  try { writeKeys(keyFile, { ...keys, [key]: true }); } catch (error) {
    process.stderr.write(`stage-event: ${String(error.message || error).split('\n')[0]}\n`);
  }
  return { ok: true, line, queued: result.queued };
}

function failCli(argv) {
  const opts = {};
  let sawCounted = false;
  let sawUncounted = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--counted') { sawCounted = true; continue; }
    if (arg === '--uncounted') { sawUncounted = true; continue; }
    const next = argv[i + 1];
    if (next == null || next.startsWith('--')) return { ok: false, error: `missing value for ${arg}` };
    i += 1;
    if (arg === '--task') opts.taskId = next;
    else if (arg === '--phase') opts.phase = next;
    else if (arg === '--kind') opts.kind = next;
    else if (arg === '--engine') opts.engine = next;
    else if (arg === '--event') opts.eventId = next;
    else if (arg === '--detail') opts.detail = next;
    else return { ok: false, error: `unknown arg ${arg}` };
  }
  if (sawCounted === sawUncounted) return { ok: false, error: 'counted flag required' };
  opts.counted = sawCounted;
  return emitFailure(opts);
}

// emitReview — write a [review] verdict line to the fleet task comment (no fail semantics).
// Dedup key: task + event + verdict, scoped under 'review' prefix in task-fail-keys.state.
function emitReview({ taskId, engine, eventId, verdict } = {}) {
  if (process.env.AUTOPILOT_TASK_FAIL_WRITE === '0') return { ok: true, skipped: 'disabled' };
  const id = resolveTaskId(taskId);
  if (!id) return { ok: true, skipped: 'no-task' };
  const engineText = token(engine);
  const eventText = token(eventId);
  const verdictText = token(verdict);
  if (!engineText || !eventText || !verdictText) return { ok: false, error: 'bad token' };

  const keyFile = path.join(stateDir(), 'task-fail-keys.state');
  // Review-scoped key: prefix distinguishes from fail lines sharing the same task+event.
  const key = `review\n${id}\n${eventText}\n${verdictText}`;
  const keys = readKeys(keyFile);
  if (keys[key]) return { ok: true, skipped: 'duplicate' };

  const line = `[review] verdict=${verdictText} engine=${engineText} run=${eventText}`;

  let result;
  try {
    // Same shared entry as emitStage/emitFailure: direct first, queue on a seat refusal.
    const run = seatWrite.seatWrite({ argv: ['task', 'comment', id, line], purpose: 'stage_event', timeoutMs: 8000 });
    result = run.ok ? { ok: true } : { ok: false, error: run.error };
  } catch (error) {
    result = { ok: false, error: error.message };
  }

  if (!result.ok) {
    const why = String(result.error || 'fleet comment failed').split('\n')[0];
    process.stderr.write(`stage-event: ${why}\n`);
    try {
      const file = path.join(stateDir(), 'task-failures.jsonl');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), task: id, key, line })}\n`);
    } catch (error) {
      const disk = String(error.message || error).split('\n')[0];
      process.stderr.write(`stage-event: ${disk}\n`);
      return { ok: false, line, error: why };
    }
    try { writeKeys(keyFile, { ...keys, [key]: true }); } catch { /* the jsonl row is the record */ }
    return { ok: false, line, error: why };
  }

  try { writeKeys(keyFile, { ...keys, [key]: true }); } catch (error) {
    process.stderr.write(`stage-event: ${String(error.message || error).split('\n')[0]}\n`);
  }
  return { ok: true, line };
}

function reviewCli(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (next == null || next.startsWith('--')) return { ok: false, error: `missing value for ${arg}` };
    i += 1;
    if (arg === '--task') opts.taskId = next;
    else if (arg === '--engine') opts.engine = next;
    else if (arg === '--event') opts.eventId = next;
    else if (arg === '--verdict') opts.verdict = next;
    else return { ok: false, error: `unknown arg ${arg}` };
  }
  return emitReview(opts);
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  const result = argv[0] === 'fail'
    ? failCli(argv.slice(1))
    : argv[0] === 'review'
      ? reviewCli(argv.slice(1))
      : { ok: false, error: 'usage' };
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exit(0);
}

module.exports = { emitStage, emitFailure, emitReview, stateDir, parseFailLine, loadFailHistory, FAIL_PHASES, mergedWaitSkipReason };
