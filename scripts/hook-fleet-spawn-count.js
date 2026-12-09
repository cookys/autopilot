#!/usr/bin/env node
'use strict';
// Count the CLI processes that Stop and UserPromptSubmit hooks start, per seat and workload.
// One JSON line per row: {seat, event, spawns, fleet, inbox, window_ms, ttl_ms, argv}. argv entries are [bin, ...args].
// A hook that fails to run (not exit 0 or 2) aborts the sample and names the command.
// Every hook the checkout registers for the event runs, with the same payload.
// Cold rows run each event once. Warm rows repeat the event inside the read-cache TTL, so the
// cache savings show up as a lower count. --json selects the same format (kept for callers).
// AUTOPILOT_SPAWN_COUNT_ROOT measures another checkout (e.g. a develop worktree for "before").
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

// The Codex package mirrors this script without the Claude hooks; resolve a source checkout that has them.
// An explicit override must name such a checkout: a typo must not silently measure the candidate twice.
const hasHooks = (root) => fs.existsSync(path.join(root, 'hooks/hooks.json')) && fs.existsSync(path.join(root, 'hooks/stop-aggregator.js'));
function sourceRoot() {
  const override = process.env.AUTOPILOT_SPAWN_COUNT_ROOT;
  if (override) {
    const root = path.resolve(override);
    if (!hasHooks(root)) throw new Error(`hook-fleet-spawn-count: AUTOPILOT_SPAWN_COUNT_ROOT=${override} has no hooks/hooks.json and hooks/stop-aggregator.js`);
    return root;
  }
  const found = [path.resolve(__dirname, '..'), path.resolve(__dirname, '../../../..')].find(hasHooks);
  if (!found) throw new Error('hook-fleet-spawn-count: no checkout with hooks/hooks.json and hooks/stop-aggregator.js; set AUTOPILOT_SPAWN_COUNT_ROOT');
  return found;
}

const root = sourceRoot();
const registered = JSON.parse(fs.readFileSync(path.join(root, 'hooks/hooks.json'), 'utf8')).hooks;
// Every command the checkout registers for an event (empty matcher = all seats), run as Claude Code would.
const commandsFor = (event) => registered[event].flatMap(group => group.hooks.map(entry => entry.command));
// TTLs of the measured checkout's caches (the shortest one a warm row relies on).
const READ_CACHE_TTL_MS = require(path.join(root, 'scripts/lib/fleet-read-cache.js')).TTL_MIN_MS;
const TASK_SHOW_TTL_MS = require(path.join(root, 'scripts/lib/task-show-cache.js')).TTL_MS;
const TASK = '01M9AMDHCERWP357JBFNM39VVY';
const challenge = `為什麼結了 ${TASK}`;

// The fakes are plain sh: the argv line is appended as the first command, before any other work and
// without an interpreter start-up, so a caller that kills the fake on its timeout still finds it counted.
// One record per call, written with one printf: NUL-terminated fields, the argument count first, then
// the binary and every argument, so an argument holding a newline or any other byte cannot split a record.
const recorder = (bin, reply) => `#!/bin/sh
printf '%s\\0' "$#" ${bin} "$@" >> "$SPAWN_LOG"
${reply}
`;
// Parse a log of such records into [bin, ...args] entries; a truncated record is an error, not a short count.
function parseLog(text) {
  const fields = text.split('\0');
  if (fields.pop() !== '') throw new Error('hook-fleet-spawn-count: spawn log ends inside a field');
  const calls = [];
  for (let i = 0; i < fields.length;) {
    const argc = Number(fields[i]);
    if (!/^\d+$/.test(fields[i]) || i + 2 + argc > fields.length) throw new Error('hook-fleet-spawn-count: malformed spawn log record');
    calls.push(fields.slice(i + 1, i + 2 + argc));
    i += 2 + argc;
  }
  return calls;
}
const FLEET_REPLY = `case "$1" in
  tasks) echo '[]' ;;
  pm) echo '{"projects":[]}' ;;
  task) if [ "$2" = show ]; then printf '{"task_id":"%s","title":"t","state":"done","comments":[]}\\n' "$3"; else echo '{}'; fi ;;
  *) echo '{}' ;;
esac`;

// Run one hook command; resolve with its exit status (0 passes, 2 blocks), reject on anything else.
// Each hook leads its own process group, so the timeout kills the hook's children too, not only sh.
const HOOK_TIMEOUT_MS = Number(process.env.AUTOPILOT_SPAWN_COUNT_HOOK_TIMEOUT_MS) || 30000;
function runHook(command, hookEvent, input, env) {
  return new Promise((resolve, reject) => {
    const child = spawn('sh', ['-c', command], { cwd: env.HOME, env: { ...env, CLAUDE_PLUGIN_ROOT: root }, stdio: ['pipe', 'ignore', 'pipe'], detached: true });
    let stderr = '';
    const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* group already gone */ } }, HOOK_TIMEOUT_MS);
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (err) => { clearTimeout(timer); reject(new Error(`hook-fleet-spawn-count: ${hookEvent} hook failed (${err.message}): ${command}`)); });
    child.on('close', (status, signal) => {
      clearTimeout(timer);
      // Exit 0 passes and exit 2 blocks; anything else means the hook did not run, which must not read as zero spawns.
      if (signal || ![0, 2].includes(status)) {
        const why = signal ? `signal ${signal}` : `exit ${status}`;
        reject(new Error(`hook-fleet-spawn-count: ${hookEvent} hook failed (${why}): ${command}\n${stderr.trim().split('\n').slice(-3).join('\n')}`));
      } else resolve(status);
    });
    child.stdin.on('error', () => { /* a hook that does not read stdin */ });
    child.stdin.end(input);
  });
}

let rowNo = 0;
async function main() {
for (const seat of ['pm--claude', 'autopilot--claude']) {
  let home;
  try {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-fleet-count-'));
    const fleet = path.join(home, 'fleet');
    const log = path.join(home, 'argv');
    fs.symlinkSync(process.execPath, path.join(home, 'node'));
    fs.writeFileSync(fleet, recorder('fleet', FLEET_REPLY), { mode: 0o755 });
    // The inbox adapter runs the fleet project's separate inbox-cli; record it beside fleet.
    fs.writeFileSync(path.join(home, 'inbox-cli'), recorder('inbox-cli', "echo '[]'"), { mode: 0o755 });
    const env = { HOME: home, PATH: home + ':/usr/bin:/bin', TMPDIR: home, XDG_RUNTIME_DIR: home,
      // Keep process scheduling under load from consuming the two read budgets before either fake starts.
      AUTOPILOT_PM_P0_FLEET_TIMEOUT_MS: '900', AUTOPILOT_PM_BACKLOG_FLEET_TIMEOUT_MS: '3000',
      AUTOPILOT_PM_INBOX_ADAPTER: 'fleet', AUTOPILOT_PM_INBOX_MEMBER: seat,
      AUTOPILOT_FLEET_ADDRESS: 'cookys/h/' + seat, FLEET_SEAT: seat, FLEET_BIN: fleet, SPAWN_LOG: log };
    // Warm rows must finish inside the shortest TTL of the cache they exercise, or a correct cache reads twice.
    const workloads = [
      ['Stop', [['Stop', '']], null],
      ['UserPromptSubmit', [['UserPromptSubmit', '']], null],
      // Warm: two Stops inside the TTL (inbox gate on for pm/lead seats) and two challenge prompts for one task.
      ['Stop x2', [['Stop', ''], ['Stop', '']], READ_CACHE_TTL_MS],
      ['UserPromptSubmit challenge x2', [['UserPromptSubmit', challenge], ['UserPromptSubmit', challenge]], TASK_SHOW_TTL_MS],
    ];
    // Claude Code starts every hook of an event at once; so does the sampler, then waits for all of them.
    const runRow = async (runs) => {
      fs.writeFileSync(log, '');
      // Each row starts with an empty read cache so rows do not share reads (removed with home).
      env.XDG_RUNTIME_DIR = env.TMPDIR = path.join(home, `state${++rowNo}`);
      fs.mkdirSync(env.XDG_RUNTIME_DIR);
      const started = Date.now();
      for (const [hookEvent, prompt] of runs) {
        const input = JSON.stringify({ session_id: 'spawn-count', cwd: home, hook_event_name: hookEvent, prompt });
        // Wait for every hook before failing, so HOME is not removed under a sibling that still runs.
        const settled = await Promise.allSettled(commandsFor(hookEvent).map(command => runHook(command, hookEvent, input, env)));
        const failed = settled.find(r => r.status === 'rejected');
        if (failed) throw failed.reason;
      }
      const windowMs = Date.now() - started;
      const argv = parseLog(fs.readFileSync(log, 'utf8'));
      return { argv, windowMs };
    };
    for (const [event, runs, ttlMs] of workloads) {
      let row = await runRow(runs);
      for (let retry = 0; ttlMs && row.windowMs > ttlMs && retry < 2; retry++) row = await runRow(runs);
      if (ttlMs && row.windowMs > ttlMs) {
        throw new Error(`hook-fleet-spawn-count: ${seat} ${event} took ${row.windowMs} ms, over the ${ttlMs} ms cache TTL in 3 tries; the warm count would not measure the cache`);
      }
      const count = (bin) => row.argv.filter(a => a[0] === bin).length;
      console.log(JSON.stringify({ seat, event, spawns: row.argv.length, fleet: count('fleet'), inbox: count('inbox-cli'),
        window_ms: row.windowMs, ttl_ms: ttlMs, argv: row.argv }));
    }
  } finally {
    if (home) fs.rmSync(home, { recursive: true, force: true });
  }
}
}

if (require.main === module) main().catch((err) => { console.error(err.message); process.exitCode = 1; });
module.exports = { recorder, parseLog };
