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
const { spawnSync } = require('node:child_process');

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

const recorder = (bin, reply) => `#!/usr/bin/env node
const args = process.argv.slice(2);
require('node:fs').appendFileSync(process.env.SPAWN_LOG, JSON.stringify([${JSON.stringify(bin)}, ...args]) + '\\n');
${reply}
`;

let rowNo = 0;
for (const seat of ['pm--claude', 'autopilot--claude']) {
  let home;
  try {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-fleet-count-'));
    const fleet = path.join(home, 'fleet');
    const log = path.join(home, 'argv');
    fs.symlinkSync(process.execPath, path.join(home, 'node'));
    fs.writeFileSync(fleet, recorder('fleet', `console.log(args[0] === 'tasks' ? '[]' : args[0] === 'pm' ? '{"projects":[]}'
  : args[0] === 'task' && args[1] === 'show' ? JSON.stringify({ task_id: args[2], title: 't', state: 'done', comments: [] }) : '{}');`), { mode: 0o755 });
    // The inbox adapter runs the fleet project's separate inbox-cli; record it beside fleet.
    fs.writeFileSync(path.join(home, 'inbox-cli'), recorder('inbox-cli', "console.log('[]');"), { mode: 0o755 });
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
    const runRow = (runs) => {
      fs.writeFileSync(log, '');
      // Each row starts with an empty read cache so rows do not share reads (removed with home).
      env.XDG_RUNTIME_DIR = env.TMPDIR = path.join(home, `state${++rowNo}`);
      fs.mkdirSync(env.XDG_RUNTIME_DIR);
      const started = Date.now();
      for (const [hookEvent, prompt] of runs) {
        const input = JSON.stringify({ session_id: 'spawn-count', cwd: home, hook_event_name: hookEvent, prompt });
        for (const command of commandsFor(hookEvent)) {
          const r = spawnSync('sh', ['-c', command], { cwd: home, env: { ...env, CLAUDE_PLUGIN_ROOT: root }, input, timeout: 30000, stdio: ['pipe', 'ignore', 'pipe'], encoding: 'utf8' });
          // Exit 0 passes and exit 2 blocks; anything else means the hook did not run, which must not read as zero spawns.
          if (r.error || r.signal || ![0, 2].includes(r.status)) {
            const why = r.error ? r.error.message : r.signal ? `signal ${r.signal}` : `exit ${r.status}`;
            throw new Error(`hook-fleet-spawn-count: ${hookEvent} hook failed (${why}): ${command}\n${String(r.stderr || '').trim().split('\n').slice(-3).join('\n')}`);
          }
        }
      }
      const windowMs = Date.now() - started;
      const argv = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
      return { argv, windowMs };
    };
    for (const [event, runs, ttlMs] of workloads) {
      let row = runRow(runs);
      for (let retry = 0; ttlMs && row.windowMs > ttlMs && retry < 2; retry++) row = runRow(runs);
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
