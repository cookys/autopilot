#!/usr/bin/env node
'use strict';
// Count the CLI processes that Stop and UserPromptSubmit hooks start, per seat and workload.
// One JSON line per row: {seat, event, spawns, fleet, inbox, argv}. argv entries are [bin, ...args].
// Cold rows run each event once. Warm rows repeat the event inside the read-cache TTL, so the
// cache savings show up as a lower count. --json selects the same format (kept for callers).
// AUTOPILOT_SPAWN_COUNT_ROOT measures another checkout (e.g. a develop worktree for "before").
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// The Codex package mirrors this script without the Claude hooks; resolve a source checkout that has them.
function sourceRoot() {
  const candidates = [process.env.AUTOPILOT_SPAWN_COUNT_ROOT, path.resolve(__dirname, '..'), path.resolve(__dirname, '../../../..')];
  for (const root of candidates.filter(Boolean)) {
    if (fs.existsSync(path.join(root, 'hooks/hooks.json')) && fs.existsSync(path.join(root, 'hooks/stop-aggregator.js'))) return root;
  }
  throw new Error('hook-fleet-spawn-count: no checkout with hooks/hooks.json and hooks/stop-aggregator.js; set AUTOPILOT_SPAWN_COUNT_ROOT');
}

const root = sourceRoot();
const hooks = path.join(root, 'hooks');
const commands = JSON.parse(fs.readFileSync(path.join(hooks, 'hooks.json'), 'utf8')).hooks.Stop.flatMap(group => group.hooks);
const stop = commands.find(entry => entry.command.includes('/stop-aggregator.js ')).command;
const members = stop.split('/stop-aggregator.js ')[1].trim().split(/\s+/);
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
    const stopRun = ['Stop', ['stop-aggregator.js', ...members]];
    const recall = (prompt) => ['UserPromptSubmit', ['past-reference-recall.js'], prompt];
    for (const [event, runs] of [
      ['Stop', [stopRun]],
      ['UserPromptSubmit', [recall(''), ['UserPromptSubmit', ['bg-quiet-sweep.js']]]],
      // Warm: two Stops inside the TTL (inbox gate on for pm/lead seats) and two challenge prompts for one task.
      ['Stop x2', [stopRun, stopRun]],
      ['UserPromptSubmit challenge x2', [recall(challenge), recall(challenge)]],
    ]) {
      fs.writeFileSync(log, '');
      // Each row starts with an empty read cache so rows do not share reads (removed with home).
      env.XDG_RUNTIME_DIR = env.TMPDIR = path.join(home, `state${++rowNo}`);
      fs.mkdirSync(env.XDG_RUNTIME_DIR);
      for (const [hookEvent, [script, ...args], prompt] of runs) {
        const input = JSON.stringify({ session_id: 'spawn-count', cwd: home, hook_event_name: hookEvent, prompt: prompt || '' });
        execFileSync(process.execPath, [path.join(hooks, script), ...args], { cwd: home, env, input, timeout: 30000 });
      }
      const argv = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
      const count = (bin) => argv.filter(a => a[0] === bin).length;
      console.log(JSON.stringify({ seat, event, spawns: argv.length, fleet: count('fleet'), inbox: count('inbox-cli'), argv }));
    }
  } finally {
    if (home) fs.rmSync(home, { recursive: true, force: true });
  }
}
