'use strict';
/**
 * residue-auto-reap-lib — the logic behind hooks/residue-auto-reap.js (SessionStart; sweep default-off, opt-in), plus the detached
 * runner the hook starts. Contract: evidence/2026-10-09-residue-auto-reap/contract.md R3.
 *
 * Two roles in one file (a `-lib.js` name keeps check-hook-inventory from counting it as a hook):
 *   - helpers the hook calls (`disabled`, `gitFacts`, `stampFresh`, `buildSpawn`, `sweepRepoForCommon`,
 *     `dispatchedRepos`, `lastResult`, `injectionText`, `openNeedsHumanTicket`): cheap, no sweep work.
 *     `openNeedsHumanTicket` runs ONLY in the hook's detached ticket child (`--needs-human-ticket`), never
 *     in the SessionStart process: its fleet spawnSync calls (3 s caps) must not block the hook (must-fix 1,
 *     Fleet-Task 01MA45CWV6YNMVG0D1305XGGGF);
 *   - the runner, `node residue-auto-reap-lib.js run --repo <main worktree> --common <git-common-dir> --sid <sid>
 *     [--sweep <sweep.js>]`, started detached by the hook under `flock -n <common>/autopilot-residue-auto.lock`. Under that
 *     lock it re-checks the 24 h stamp, writes the stamp, runs `repo-residue-sweep.js reap --auto --yes --repo <repo>`,
 *     then (needs_human_count > 0) appends ONE advisory through the P7a bridge (hooks/_shared/advisory-sink.js). The
 *     advisory can only exist after the sweep ends, which is why this is a wrapper and not the hook itself.
 */

const fs = require('fs');
const os = require('os');
const { configPath } = require('../scripts/lib/config-path.js');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { loadResidueConfig } = require('../scripts/lib/residue-config.js');

const STEM = 'residue-auto-reap';
const STAMP_NAME = 'autopilot-residue-auto.stamp';
const LOCK_NAME = 'autopilot-residue-auto.lock';
const RESULT_NAME = 'autopilot-residue-auto.json';
const THROTTLE_MS = 24 * 60 * 60 * 1000;
const SWEEP_TIMEOUT_MS = 10 * 60 * 1000;
const OFF_WORDS = ['0', 'false', 'off', 'no'];
// Fleet ticket opened when a round leaves needs_human items (Fleet-Task 01MA45CWV6YNMVG0D1305XGGGF).
// Dedupe state: <git-common-dir>/residue-needs-human-ticket.json { repo, task_id, opened_at }.
const TICKET_TITLE_PREFIX = 'repo 殘留待清：';
const TICKET_STATE_NAME = 'residue-needs-human-ticket.json';
const TICKET_TIMEOUT_MS = 3000;
const TICKET_MAX_BUFFER = 1024 * 1024;
const TASK_ID_RE = /\b[0-9A-HJKMNP-TV-Z]{26}\b/;

function isOff(v) {
  if (v === false || v === 0) return true;
  return typeof v === 'string' && OFF_WORDS.includes(v.trim().toLowerCase());
}

function userConfig() {
  try {
    const cfg = JSON.parse(fs.readFileSync(configPath({ home: process.env.HOME || os.homedir() }), 'utf8'));
    return cfg && typeof cfg === 'object' ? cfg : {};
  } catch (_error) {
    return {};
  }
}

// Disable convention: the sweep defaults off unless explicitly enabled; a missing/corrupt config or
// wrong type leaves it off.
//   hook-specific knobs: env AUTOPILOT_HOOK_RESIDUE_AUTO_REAP=0 | ~/.autopilot/config.json {"hooks":{"residue-auto-reap":false}}
//   residue.auto_reap: decided by scripts/lib/residue-config.js, the same chain and env as the sweep
//   (default false -> ~/.autopilot/config.json residue -> env AUTOPILOT_RESIDUE_AUTO_REAP=0|1).
//   For residue.auto_reap, env values other than 0/1 are ignored and fall back to the config value;
//   turning off an enabled config value requires AUTOPILOT_RESIDUE_AUTO_REAP=0.
function disabled(env = process.env, cfg = userConfig(), home) {
  if (isOff(env.AUTOPILOT_HOOK_RESIDUE_AUTO_REAP)) return true;
  if (cfg.hooks && typeof cfg.hooks === 'object' && isOff(cfg.hooks[STEM])) return true;
  return !loadResidueConfig({ env, home: home || env.HOME || os.homedir() }).auto_reap;
}

// One git process: { toplevel, common } or null (not a repo / git missing).
function gitFacts(cwd) {
  try {
    const out = execFileSync('git', ['-C', cwd, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000,
    }).split('\n').filter(Boolean);
    if (out.length < 2) return null;
    return { toplevel: out[0], common: out[1] };
  } catch (_error) {
    return null;
  }
}

// A dispatch worktree carries a schema-2 `.autopilot-worktree` marker at its top.
function insideDispatchWorktree(toplevel) {
  try {
    return fs.statSync(path.join(toplevel, '.autopilot-worktree')).isFile();
  } catch (_error) {
    return false;
  }
}

// The sweep excludes the checkout it is pointed at, so it is pointed at the MAIN worktree (src/status/residue.js does the same).
function sweepRepo(facts) {
  return path.basename(facts.common) === '.git' ? path.dirname(facts.common) : facts.toplevel;
}

// A git-common-dir from a dispatch manifest carries no toplevel, so only the basename rule applies:
// ".git" -> the parent directory is the main worktree, anything else (bare repo) is the repo itself.
function sweepRepoForCommon(common) {
  return path.basename(common) === '.git' ? path.dirname(common) : common;
}

// Repos this seat dispatched into, read from the dispatch run manifests. The runs dirs and the manifest
// reading are scripts/lib/dispatch-runs-manifests.js — the same resolution the closeout table uses.
//   - only manifests belonging to the CURRENT account count (manifest file uid === process.getuid()):
//     a shared readable runs dir must not schedule sweeps from another account's manifests. The
//     closeout table (scripts/dispatch-closeout-table.js) is a report over every account's manifests
//     and is NOT filtered; the filter lives on this automatic-reap path only;
//   - only manifests whose started_epoch is within sinceSec of now count. `now` is captured ONCE and
//     the window is closed on both sides: cutoff <= epoch <= now, so a millisecond epoch (or any
//     future timestamp) is never eligible for years;
//   - repo_identity "git-common-dir:<path>" gives the repo's git-common-dir, deduped by resolved path;
//   - a candidate is kept only when it is a REAL git common dir: `git --git-dir=<dir> rev-parse
//     --path-format=absolute --git-common-dir` must succeed and resolve back to the same path. A
//     plain directory that merely holds a file named HEAD (or objects/) is not one, and must never
//     receive the runner's lock and stamp files;
//   - repos already reaped within the last 24 h (a fresh stamp under their own git-common-dir) are
//     EXCLUDED FIRST, then the maxRepos cap applies: fresh repos never consume the cap and starve
//     the ones after them in enumeration order;
//   - excludeCommon drops the repo the session cwd already sits in (it has its own stamp pass);
//   - order preserved, at most maxRepos (the hook passes 8).
// Returns an array of { common, repo } with repo the main-worktree path the sweep is pointed at.
function isGitCommonDir(common) {
  try {
    const out = execFileSync('git', [`--git-dir=${common}`, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000,
    }).trim();
    if (out === '') return false;
    return path.resolve(out) === path.resolve(common);
  } catch (_error) {
    return false;
  }
}

function dispatchedRepos({ env = process.env, nowMs = Date.now, sinceSec = 7 * 24 * 3600, excludeCommon = null, maxRepos = 8 } = {}) {
  const { defaultRunsDirs, dedupeDirs, readManifests } = require('../scripts/lib/dispatch-runs-manifests.js');
  const nowSec = Math.floor(nowMs() / 1000);
  const cutoff = nowSec - sinceSec;
  const dirs = dedupeDirs(defaultRunsDirs(env));
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  let manifests;
  try {
    manifests = readManifests(dirs, new Set(), uid === null ? {} : { onlyUid: uid }).manifests;
  } catch (_error) {
    return [];
  }
  const out = [];
  const seen = new Set();
  for (const { obj, epoch } of manifests) {
    if (!(epoch >= cutoff) || epoch > nowSec) continue; // the window is closed on both sides
    if (out.length >= maxRepos) break; // cap applies AFTER fresh exclusion: fresh repos never consume it
    const identity = obj.repo_identity;
    if (typeof identity !== 'string' || !identity.startsWith('git-common-dir:')) continue;
    const common = path.resolve(identity.slice('git-common-dir:'.length));
    if (common === '' || seen.has(common)) continue;
    if (excludeCommon && common === excludeCommon) continue;
    if (!isGitCommonDir(common)) continue;
    if (stampFresh(common, nowSec * 1000)) continue; // reaped within 24 h: excluded before the cap
    seen.add(common);
    out.push({ common, repo: sweepRepoForCommon(common) });
  }
  return out;
}

function stampFresh(common, nowMs = Date.now()) {
  try {
    return nowMs - fs.statSync(path.join(common, STAMP_NAME)).mtimeMs < THROTTLE_MS;
  } catch (_error) {
    return false;
  }
}

function onPath(bin, env = process.env) {
  for (const dir of String(env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    try { fs.accessSync(path.join(dir, bin), fs.constants.X_OK); return true; } catch (_error) { /* next */ }
  }
  return false;
}

// The detached command: flock -n <lock> node <this file> run ...  (lock busy => flock exits at once, no second sweep).
function buildSpawn({ nodeBin, common, repo, sid, sweep }) {
  const args = ['-n', path.join(common, LOCK_NAME), nodeBin, __filename, 'run', '--repo', repo, '--common', common, '--sid', sid];
  if (sweep) args.push('--sweep', sweep);
  return { cmd: 'flock', args };
}

function advisoryText(result) {
  const n = result.needs_human_count;
  const bytes = Number(result.needs_human_bytes);
  let size = '';
  if (Number.isFinite(bytes) && bytes > 0) {
    size = bytes >= 1073741824 ? `, ${(bytes / 1073741824).toFixed(1)} GB` : `, ${Math.max(1, Math.round(bytes / 1048576))} MB`;
  }
  return `${n} worktree/branch leftover${n === 1 ? '' : 's'} need you${size}. Open the Hygiene tab of the live pane for what and the exact commands.`;
}

// The result file of the LAST round (this round's detached sweep cannot finish inside the fast hook budget).
// Returns { needs_human_count, needs_human_bytes } when the file parses and carries a positive integer count,
// otherwise null. Never throws.
function lastResult(common) {
  try {
    const result = JSON.parse(fs.readFileSync(path.join(common, RESULT_NAME), 'utf8'));
    if (!result || result.schema !== 'autopilot.residue-auto/1') return null;
    if (!Number.isInteger(result.needs_human_count) || result.needs_human_count <= 0) return null;
    return result;
  } catch (_error) {
    return null;
  }
}

// ONE injected line for the session: repo, the count, the remediation command, the skill name.
function injectionText(repo, result) {
  const scanCmd = `node scripts/repo-residue-sweep.js scan --repo ${repo} --json`;
  return `repo-hygiene: ${result.needs_human_count} worktree/branch leftover(s) in ${repo} need a human (see the Hygiene tab). Run ${scanCmd} and follow the repo-hygiene skill.`;
}

// Dedupe state of one repo: { repo, task_id, opened_at } from <common>/residue-needs-human-ticket.json, else null.
function readTicketState(common) {
  try {
    const state = JSON.parse(fs.readFileSync(path.join(common, TICKET_STATE_NAME), 'utf8'));
    return state && typeof state === 'object' && typeof state.task_id === 'string' ? state : null;
  } catch (_error) {
    return null;
  }
}

function writeTicketState(common, state) {
  try {
    const file = path.join(common, TICKET_STATE_NAME);
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify(state)}\n`);
    fs.renameSync(tmp, file);
  } catch (_error) {
    // the state file is dedupe memory only: a failed write means the next session re-checks the hub
  }
}

// Opens ONE fleet ticket for a repo whose last round left needs_human items, deduped by the repo:
// a claim file under the repo's own git-common-dir is created with O_EXCL BEFORE any fleet call — an
// exclusive claim per repo, so two concurrent openers (two SessionStarts in the same second) cannot both
// open (must-fix 2, Fleet-Task 01MA45CWV6YNMVG0D1305XGGGF). The winner then asks the hub (through
// scripts/lib/fleet-task.js, the existing fleet CLI wrapper) whether a RECORDED ticket is still open —
// `fleet tasks --mine --json` lists open tasks. Only an explicit false (the hub answered with a clean
// list that does not contain the recorded id) falls through to a new open; null (timeout, non-zero exit,
// non-array JSON, unreadable list) is UNKNOWN and never opens a second ticket (the claim/marker stands).
// Every failure (no fleet binary, hub down, timeout, unreadable list) is silent. Returns the ticket id,
// or null. `env` is a required argument (no process.env default): in the detached ticket child the hook
// does NOT hand the env over (that would be one whole-process.env use in the hook); the child inherits
// it, so the lib resolves it here from its own env instead.
// This function runs in the DETACHED ticket child (hooks/residue-auto-reap.js --needs-human-ticket), never
// in the SessionStart process: its spawnSync calls (3 s caps) must not block the hook.
function openNeedsHumanTicket({ repo, common, count, env = process.env, nodeBin = process.execPath }) {
  const fleetBin = fleetTaskBin(env);
  const title = `${TICKET_TITLE_PREFIX}${repo}（${count} 項待清）`.slice(0, 120);
  const state = readTicketState(common);
  if (state && state.repo === repo && state.task_id) {
    if (ticketStillOpen({ taskId: state.task_id, fleetBin, nodeBin }) !== false) return state.task_id; // open, or unknown: never reopen
    // the recorded ticket is EXPLICITLY closed on the hub: fall through and open a new one. The claim file
    // IS the state file (same name), so the stale marker is dropped first — otherwise claimTicket would
    // hit EEXIST on it and the reopen would never happen.
    releaseClaim(common);
  }
  if (!claimTicket(common)) return null; // another opener claimed this repo first (O_EXCL loser): skip silently
  const opened = spawnTicketOpen(title, { fleetBin, nodeBin });
  if (!opened) {
    releaseClaim(common); // the open did not yield a ticket id: drop the claim so the next session may retry
    return null;
  }
  writeTicketState(common, { repo, task_id: opened, opened_at: new Date().toISOString() }); // claim file replaced by the marker
  return opened;
}

// Exclusive claim: O_EXCL create of <common>/residue-needs-human-ticket.json. true when THIS call created it
// (the winner); false when the file already exists (another opener or marker is ahead — skip). Never throws.
function claimTicket(common) {
  try {
    const fd = fs.openSync(path.join(common, TICKET_STATE_NAME), 'wx', 0o644);
    fs.closeSync(fd);
    return true;
  } catch (error) {
    return error && error.code === 'EEXIST' ? false : true; // unreadable common dir etc.: let the caller try, it is fail-silent anyway
  }
}

// Drop the claim file when the open that followed it produced no ticket id (must-fix 2): without this the
// claim would block every later session from ever opening. Best-effort; never throws.
function releaseClaim(common) {
  try { fs.unlinkSync(path.join(common, TICKET_STATE_NAME)); } catch (_error) { /* best-effort */ }
}

// true only when the hub's CLEAN list proves the recorded id is NOT open. null (unknown: timeout, non-zero
// exit, non-array JSON, unreadable list) stays null — the caller must not treat unknown as closed.
function ticketStillOpen({ taskId, fleetBin, nodeBin }) {
  const rows = listOpenTasks({ fleetBin, nodeBin });
  if (!rows) return null; // unknown: never reopen on an unknown state, the marker stands
  return rows.some((r) => r && String(r.task_id || r.id || '') === taskId);
}

// `fleet tasks --mine --json` through the wrapper's binary resolution; an array of open task rows,
// or null when the list could not be read (fleet unavailable, hub down, timeout, bad JSON).
// exit 3/4 (truncated / failed read) is unknown, never an empty list.
function listOpenTasks({ fleetBin, nodeBin }) {
  try {
    const r = spawnSync(fleetBin, ['tasks', '--mine', '--json'], {
      encoding: 'utf8', timeout: TICKET_TIMEOUT_MS, maxBuffer: TICKET_MAX_BUFFER,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (r.error || r.signal || r.status === 3 || r.status === 4 || r.status !== 0) return null;
    const rows = JSON.parse(r.stdout || '');
    return Array.isArray(rows) ? rows : null;
  } catch (_error) {
    return null;
  }
}

function spawnTicketOpen(title, { fleetBin, nodeBin }) {
  try {
    const r = spawnSync(fleetBin, ['task', 'open', title, '--kind', 'ops'], {
      encoding: 'utf8', timeout: TICKET_TIMEOUT_MS, maxBuffer: TICKET_MAX_BUFFER,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (r.error || r.signal || r.status !== 0) return null;
    const ids = String(r.stdout || '').match(new RegExp(TASK_ID_RE.source, 'g')) || [];
    return ids[0] || null;
  } catch (_error) {
    return null;
  }
}

// The fleet binary the wrapper would use (FLEET_BIN, else ~/.local/bin/fleet when it exists, else
// `fleet` on PATH): scripts/lib/fleet-task.js IS the existing fleet CLI wrapper; its bin() is the
// one resolution every caller shares, so the hook and the wrapper never disagree about which
// fleet binary to spawn. The caller passes its own env in (no process.env default here).
function fleetTaskBin(env) {
  return require('../scripts/lib/fleet-task.js').bin(env);
}

function runOnce({ repo, common, sid, sweep, nodeBin = process.execPath, nowMs = Date.now, writeAdvisory }) {
  if (stampFresh(common, nowMs())) return { ran: false, reason: 'throttled' };
  const started = nowMs();
  const stamp = path.join(common, STAMP_NAME);
  const tmp = `${stamp}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify({ at: new Date(started).toISOString(), sid, pid: process.pid })}\n`);
  fs.renameSync(tmp, stamp); // claimed before the sweep: a failing sweep is not retried by every later session
  const r = spawnSync(nodeBin, [sweep, 'reap', '--auto', '--yes', '--repo', repo], {
    stdio: 'ignore', timeout: SWEEP_TIMEOUT_MS, cwd: repo,
  });
  if (r.error || r.status !== 0) return { ran: true, ok: false, status: r.status };
  let result;
  try { result = JSON.parse(fs.readFileSync(path.join(common, RESULT_NAME), 'utf8')); } catch (_error) { return { ran: true, ok: false, status: 'no-result' }; }
  if (!result || result.schema !== 'autopilot.residue-auto/1') return { ran: true, ok: false, status: 'bad-result' };
  const ranAt = Date.parse(result.ran_at);
  if (!Number.isFinite(ranAt) || ranAt < started - 1000) return { ran: true, ok: false, status: 'stale-result' }; // not THIS run's file
  if (Number.isInteger(result.needs_human_count) && result.needs_human_count > 0 && sid) {
    const write = writeAdvisory || require('./_shared/advisory-sink.js').writeAdvisory;
    write({ sid, kind: 'residue', severity: 'info', text: advisoryText(result) });
    return { ran: true, ok: true, advisory: true };
  }
  return { ran: true, ok: true, advisory: false };
}

function argValue(argv, name) {
  const at = argv.indexOf(name);
  return at !== -1 && at + 1 < argv.length ? argv[at + 1] : '';
}

module.exports = {
  STEM, STAMP_NAME, LOCK_NAME, RESULT_NAME, THROTTLE_MS,
  TICKET_TITLE_PREFIX, TICKET_STATE_NAME, TICKET_TIMEOUT_MS, TICKET_MAX_BUFFER,
  disabled, gitFacts, insideDispatchWorktree, sweepRepo, sweepRepoForCommon, dispatchedRepos, isGitCommonDir, stampFresh, onPath, buildSpawn, advisoryText, runOnce,
  lastResult, injectionText, openNeedsHumanTicket, readTicketState, listOpenTasks, fleetTaskBin, ticketStillOpen, claimTicket, releaseClaim, argValue,
};

if (require.main === module && process.argv[2] === 'run') {
  try {
    const argv = process.argv.slice(3);
    const repo = argValue(argv, '--repo');
    const common = argValue(argv, '--common');
    if (repo && common) {
      runOnce({
        repo, common, sid: argValue(argv, '--sid'),
        sweep: argValue(argv, '--sweep') || path.resolve(__dirname, '..', 'scripts', 'repo-residue-sweep.js'),
      });
    }
  } catch (error) {
    process.stderr.write(`${STEM}: ${error.message}\n`);
  }
  process.exit(0);
}
