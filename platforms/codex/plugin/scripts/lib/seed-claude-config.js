#!/usr/bin/env node
'use strict';
// seed-claude-config.js — build a throwaway CLAUDE_CONFIG_DIR for a claude child.
//
//   node scripts/lib/seed-claude-config.js [--parent DIR] [--check]
//   node scripts/lib/seed-claude-config.js --exec [--parent DIR] [--collect-err-fd N] -- <cmd> [args...]
//   node scripts/lib/seed-claude-config.js --sweep <parent>
//
// Single-shot mode creates a fresh mode-0700 directory under --parent (default os.tmpdir()) holding ONLY a
// mode-0600 copy of `.credentials.json` when a source file is readable. The source is resolved in two tiers and
// the first readable file wins. Tier "env": the dispatch seat's current pool config dir — CLAUDE_CONFIG_DIR, then
// CLAUDE_SECURESTORAGE_CONFIG_DIR (both when set). Tier "default": the repo's seat-pool helper (lib/pool-mech-route.js
// seatPool: AUTOPILOT_ACCOUNT, else the <name> of a CLAUDE_CONFIG_DIR=.../.claude-profiles/<name> path) resolved
// under $HOME as ~/.claude-pools/<name>, then $HOME/.claude — a symlink into another account dir counts. The
// absolute path is printed on stdout; --json-source prints {dir, source} on stdout instead, where source is the
// class that supplied the file ("env", "helper" or "default"; a token seat with no file gets "none"). The child
// therefore gets native auth but never the operator's settings.json, projects/, hooks, plugins or history. The
// caller owns removal of the directory in single-shot mode.
// A declared token seat (AUTOPILOT_TOKEN_SEAT=1) with a non-empty CLAUDE_CODE_OAUTH_TOKEN and no readable
// source file gets that same mode-0700 directory empty: the child authenticates with the inherited env
// token and still never receives the real config dir. A declared seat with no token is refused first.
//
// --exec seeds that same directory, spawns <cmd> with stdio inherited and CLAUDE_CONFIG_DIR set to
// the seeded dir, then removes the dir when the child exits, is killed, or cannot be spawned.
// After a child was actually spawned, and only when the dir still exists, it asks codeforge to
// collect usage from that dir. Collect is best-effort and never changes the child's status.
// The collect log goes to stderr unless --collect-err-fd N (3..63, only with --exec) names the fd
// the caller kept for it (dispatch passes 3 together with 3>&2). That fd is closed in the child
// before exec. SIGINT, SIGTERM and SIGHUP are forwarded to the child; the wrapper then waits,
// removes the dir, and exits with the child's status (128+N when the child died of signal N).
//
// --sweep lists <parent>/claude-config-*/.credentials.json (one absolute path per line, sorted)
// and deletes nothing. Exit 1 if any path was listed, 0 if none.
//
// SEED_TEST_PAUSE_AFTER_WRITE_MS (TEST-ONLY, honoured only when set): --exec blocks that many ms right after the
// credentials copy is written, so a test can signal the wrapper inside the seeding window. Never set in production.
//
// --check validates that a source credentials file is readable, or that this process is a token seat
// with a non-empty CLAUDE_CODE_OAUTH_TOKEN, and creates nothing.
// --check combined with --exec is an error.
// --json-source (single-shot only) prints one JSON line {dir, source} on stdout instead of the bare dir;
// it cannot be combined with --check, --exec or --sweep.
// Fails closed: exit 2 with a one-line stderr message when the source credentials are missing
// (unless the token-seat exception above applies) or the directory cannot be built (a half-built
// directory is removed). Node built-ins only.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { tokenSeatError } = require('./token-seat');
const { configPath } = require('./config-path');

// poolsDir — the ONE place that decides where the seat pool credential directories live.
//
//   poolsDir({ env?, home? }) -> $AUTOPILOT_CLAUDE_POOLS_DIR when set (non-empty), else config.json
//   claude_pools_dir when it is a non-empty string, else <home>/.claude-pools
//
// The env name is the seam the repo's directory resolvers use (config-path.js: an AUTOPILOT_*_FILE /
// AUTOPILOT_*_DIR override beats the config value, which beats the default).
//
// `home` defaults to env.HOME else os.homedir() — never the passwd home when HOME is set, so a
// fixture HOME cannot pick up the real pools. The config file is the repo's ONE config resolver
// (lib/config-path.js configPath: $AUTOPILOT_CONFIG_FILE else <home>/.autopilot/config.json).
// A missing, unreadable or malformed config falls back to the default; a non-string or empty
// claude_pools_dir is ignored. No pool NAME is validated here — callers join an already-validated
// name onto the root. Node >= 20.10, built-ins only.
function poolsDir(opts = {}) {
  const o = opts || {};
  const env = o.env || process.env;
  const home = o.home || env.HOME || os.homedir();
  if (typeof env.AUTOPILOT_CLAUDE_POOLS_DIR === 'string' && env.AUTOPILOT_CLAUDE_POOLS_DIR !== '') {
    return env.AUTOPILOT_CLAUDE_POOLS_DIR;
  }
  try {
    const text = fs.readFileSync(configPath({ env, home }), 'utf8');
    const user = JSON.parse(text);
    const raw = user && typeof user === 'object' && !Array.isArray(user) ? user.claude_pools_dir : undefined;
    if (typeof raw === 'string' && raw !== '') return raw;
  } catch { /* absent/corrupt config -> default */ }
  return path.join(home, '.claude-pools');
}

function fail(msg) {
  process.stderr.write(`seed-claude-config: ${msg}\n`);
  process.exit(2);
}

if (require.main === module) {
let parent = os.tmpdir();
let check = false;
let jsonSource = false;
let execMode = false;
let sweepParent = null;
let collectErrFd = null;
let cmd = null;
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === '--') {
    cmd = argv.slice(i + 1);
    break;
  } else if (argv[i] === '--check') check = true;
  else if (argv[i] === '--json-source') jsonSource = true;
  else if (argv[i] === '--exec') execMode = true;
  else if (argv[i] === '--sweep' && argv[i + 1]) { sweepParent = argv[i + 1]; i += 1; }
  else if (argv[i] === '--parent' && argv[i + 1]) { parent = argv[i + 1]; i += 1; }
  else if (argv[i] === '--collect-err-fd' && argv[i + 1]) {
    const raw = argv[i + 1];
    if (!/^[0-9]+$/.test(raw)) fail('--collect-err-fd requires an integer fd');
    const n = Number(raw);
    if (n < 3 || n > 63) fail('--collect-err-fd must be an fd from 3 to 63');
    collectErrFd = n;
    i += 1;
  }
  else fail(`unknown or incomplete argument "${argv[i]}"`);
}

if (execMode && check) fail('--check cannot be combined with --exec');
if (jsonSource && (execMode || check || sweepParent !== null)) fail('--json-source cannot be combined with --check, --exec or --sweep');
if (collectErrFd !== null && !execMode) fail('--collect-err-fd requires --exec');
if (sweepParent !== null && (execMode || check || cmd)) fail('--sweep cannot be combined with other modes');

if (sweepParent !== null) {
  let names = [];
  try {
    names = fs.readdirSync(sweepParent);
  } catch {
    process.exit(0);
  }
  const hits = [];
  for (const name of names) {
    if (!name.startsWith('claude-config-')) continue;
    const cred = path.join(sweepParent, name, '.credentials.json');
    try {
      fs.lstatSync(cred);
    } catch {
      continue;
    }
    hits.push(path.resolve(cred));
  }
  hits.sort();
  if (hits.length === 0) process.exit(0);
  process.stdout.write(`${hits.join('\n')}\n`);
  process.exit(1);
}

if (execMode && (!cmd || cmd.length === 0)) fail('--exec requires -- <cmd> [args...]');
if (!execMode && cmd) fail('unknown or incomplete argument "--"');

// A declared token seat with no token must not copy host credentials or spawn.
const seatErr = tokenSeatError(process.env);
if (seatErr) fail(seatErr);

// Same lookup the other runners use (eval scratch seeders, benchmark): the file Claude
// actually logged in with, resolved in order. First the dispatch seat's current pool config dir:
// CLAUDE_CONFIG_DIR, then CLAUDE_SECURESTORAGE_CONFIG_DIR (both when set) — tier "env". A profile
// dir often holds no credentials (profile-link never links them); then the repo's seat-pool
// helper (lib/pool-mech-route.js seatPool: AUTOPILOT_ACCOUNT, else the <name> of a
// CLAUDE_CONFIG_DIR=.../.claude-profiles/<name> path), resolved through the poolsDir resolver
// (the claude_pools_dir config.json key, else $HOME/.claude-pools) —
// tier "helper".
// Last the plain default $HOME/.claude/.credentials.json, which may itself be a symlink into
// another account dir — tier "default". stat follows that symlink. A missing file falls through
// to the next tier. Never the passwd home when HOME is set, so a fixture HOME cannot pick up the
// real account. No credential bytes are logged.
function credentialCandidates(env) {
  const list = [];
  if (env.CLAUDE_CONFIG_DIR) list.push({ source: 'env', file: path.join(env.CLAUDE_CONFIG_DIR, '.credentials.json') });
  if (env.CLAUDE_SECURESTORAGE_CONFIG_DIR) list.push({ source: 'env', file: path.join(env.CLAUDE_SECURESTORAGE_CONFIG_DIR, '.credentials.json') });
  const home = env.HOME || os.homedir();
  let seatPool;
  try {
    // The repo's seat-pool helper (pool-mech-route.js): AUTOPILOT_ACCOUNT when it matches its
    // grammar, else the <name> of a CLAUDE_CONFIG_DIR=.../.claude-profiles/<name> path. Pure
    // (no fs, no clock). The name is validated before it joins a path, so nothing from the
    // environment can escape the pools root; the root itself comes from this file's poolsDir
    // resolver, never hardcoded. The resolver takes ONE
    // opts object — passing the env positionally would be read as { env, home } fields, ignoring
    // a lowercase `env` variable and letting the seat's real environment win.
    ({ seatPool } = require('./pool-mech-route'));
    const poolName = seatPool(env);
    if (poolName && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(poolName)) {
      list.push({ source: 'helper', file: path.join(poolsDir({ env, home }), poolName, '.credentials.json') });
    }
  } catch { /* helper unusable: fall through to the default */ }
  list.push({ source: 'default', file: path.join(home, '.claude', '.credentials.json') });
  return list;
}
function readableCredential(p) {
  try {
    if (!fs.statSync(p).isFile()) return false;
    fs.accessSync(p, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}
const candidates = credentialCandidates(process.env);
const hit = candidates.find((c) => readableCredential(c.file));
const src = hit ? hit.file : null;
// Token seat: env token is the auth. A missing credentials file is not a failure; the throwaway
// dir is empty. An ordinary seat, or a declared seat whose token is empty, still fails closed
// (the empty-token case already exited via tokenSeatError).
const tokenSeatEmptyOk = process.env.AUTOPILOT_TOKEN_SEAT === '1'
  && typeof process.env.CLAUDE_CODE_OAUTH_TOKEN === 'string'
  && process.env.CLAUDE_CODE_OAUTH_TOKEN.length > 0;
if (!src && !tokenSeatEmptyOk) {
  fail(`source credentials missing or unreadable: ${candidates[0].file} (not a regular file); inside a Claude Code session, run this pass with the Agent tool with model: fable instead of a claude-native runner, or ask the PM for an account-registry alias for this seat`);
}
if (check) process.exit(0);

function buildSeed(onCreated) {
  let dir = '';
  try {
    fs.mkdirSync(parent, { recursive: true });
    dir = fs.mkdtempSync(path.join(parent, 'claude-config-'));
    if (onCreated) onCreated(dir);
    fs.chmodSync(dir, 0o700);
    if (src) {
      const dst = path.join(dir, '.credentials.json');
      fs.writeFileSync(dst, fs.readFileSync(src), { mode: 0o600 });
      fs.chmodSync(dst, 0o600);
    }
    // Test-only (SEED_TEST_PAUSE_AFTER_WRITE_MS): block here, credentials copy on disk, so a test can signal the window.
    const pauseMs = Number(process.env.SEED_TEST_PAUSE_AFTER_WRITE_MS || 0);
    if (pauseMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pauseMs);
    return dir;
  } catch (e) {
    if (dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } }
    fail(`could not seed config dir: ${e.message}`);
  }
  return '';
}

if (!execMode) {
  const dir = buildSeed();
  if (jsonSource) {
    // {dir, source}: source is the class that supplied the credentials file ("env", "helper",
    // "default", or "none" for a token seat with no file). No path beyond dir, no credential bytes.
    process.stdout.write(`${JSON.stringify({ dir, source: hit ? hit.source : 'none' })}\n`);
  } else {
    process.stdout.write(`${dir}\n`);
  }
} else {
// Only this variable names the directory this process created. Removal never reads argv, env, or stdin.
// Handlers are installed BEFORE the dir exists. Seeding is synchronous, so a signal that lands in it is delivered
// right after the child is spawned and forwarded; the dir is recorded in `seeded` the moment mkdtemp returns, so
// even a failure mid-seed removes exactly that dir.
let seeded = '';
let childSpawned = false;
// Collect only after a child was spawned, and only while the dir still exists.
// The log fd is 2 unless the caller passed --collect-err-fd (dispatch pairs it with 3>&2
// so the line is not trailing text after the verdict END marker).
function collectSeeded(target) {
  if (!childSpawned) return;
  try {
    if (!fs.statSync(target).isDirectory()) return;
  } catch { return; }
  const helper = path.join(__dirname, 'codeforge-collect.sh');
  const logFd = collectErrFd === null ? 2 : collectErrFd;
  try {
    spawnSync('bash', ['-c',
      'set +e; if [ -r "$1" ]; then . "$1"; fi; if declare -F codeforge_collect_claude_dir >/dev/null 2>&1; then codeforge_collect_claude_dir "$2"; fi; exit 0',
      'codeforge-collect', helper, target], { stdio: ['ignore', 'ignore', logFd] });
  } catch { /* collect must not change the child status */ }
}
function removeSeeded() {
  const target = seeded;
  if (!target) return;
  seeded = '';
  try { collectSeeded(target); } catch { /* still remove */ }
  try { fs.rmSync(target, { recursive: true, force: true }); } catch { /* idempotent */ }
}
process.on('exit', removeSeeded);

let child = null;
let settled = false;
function finish(code) {
  if (settled) return;
  settled = true;
  removeSeeded();
  process.exit(code);
}
function forward(sig) {
  if (child && child.pid) {
    try { child.kill(sig); } catch { /* already gone */ }
  }
}
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => forward(sig));
}

seeded = buildSeed((d) => { seeded = d; });
const childEnv = Object.assign({}, process.env, { CLAUDE_CONFIG_DIR: seeded });

// Close the collect-log fd in the child. stdio stays inherit either way: a blind
// stdio[3]='ignore' does not close an fd the shell opened with 3>&2.
let spawnFile = cmd[0];
let spawnArgs = cmd.slice(1);
if (collectErrFd !== null) {
  spawnFile = '/bin/sh';
  spawnArgs = ['-c', `exec ${collectErrFd}>&-; exec "$@"`, '_', ...cmd];
}
child = spawn(spawnFile, spawnArgs, { stdio: 'inherit', env: childEnv });
childSpawned = Boolean(child.pid);
child.on('error', (err) => {
  const detail = err && err.code === 'ENOENT' ? `command not found: ${cmd[0]}` : `could not spawn: ${err.message}`;
  process.stderr.write(`seed-claude-config: ${detail}\n`);
  finish(127);
});
child.on('exit', (code, signal) => {
  if (signal) {
    const n = os.constants.signals[signal];
    finish(128 + (typeof n === 'number' ? n : 0));
    return;
  }
  finish(code == null ? 1 : code);
});
}
}

module.exports = { poolsDir };
