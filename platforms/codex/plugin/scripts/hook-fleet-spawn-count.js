#!/usr/bin/env node
'use strict';
// Emit one JSON line per seat and event. --json selects the same machine-readable format.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const hooks = path.resolve(__dirname, '../hooks');
const commands = require('../hooks/hooks.json').hooks.Stop.flatMap(group => group.hooks);
const stop = commands.find(entry => entry.command.includes('/stop-aggregator.js ')).command;
const members = stop.split('/stop-aggregator.js ')[1].trim().split(/\s+/);
for (const seat of ['pm--claude', 'autopilot--claude']) {
  let home;
  try {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-fleet-count-'));
    const fleet = path.join(home, 'fleet');
    const log = path.join(home, 'argv');
    fs.symlinkSync(process.execPath, path.join(home, 'node'));
    fs.writeFileSync(fleet, `#!/usr/bin/env node
const args = process.argv.slice(2);
require('node:fs').appendFileSync(process.env.SPAWN_LOG, JSON.stringify(args) + '\\n');
console.log(args[0] === 'tasks' ? '[]' : args[0] === 'pm' ? '{"projects":[]}' : '{}');
`, { mode: 0o755 });
    // The inbox adapter discovers the fleet project's separate inbox-cli executable.
    fs.writeFileSync(path.join(home, 'inbox-cli'), '#!/bin/sh\necho "[]"\n', { mode: 0o755 });
    const env = { HOME: home, PATH: home + ':/usr/bin:/bin', TMPDIR: home, XDG_RUNTIME_DIR: home,
      // Keep process scheduling under load from consuming the two read budgets before either fake starts.
      AUTOPILOT_PM_P0_FLEET_TIMEOUT_MS: '900', AUTOPILOT_PM_BACKLOG_FLEET_TIMEOUT_MS: '3000',
      AUTOPILOT_FLEET_ADDRESS: 'cookys/h/' + seat, FLEET_SEAT: seat, FLEET_BIN: fleet, SPAWN_LOG: log };
    for (const [event, calls] of [
      ['Stop', [['stop-aggregator.js', ...members]]],
      ['UserPromptSubmit', [['past-reference-recall.js'], ['bg-quiet-sweep.js']]],
    ]) {
      fs.writeFileSync(log, '');
      const input = JSON.stringify({ session_id: 'spawn-count', cwd: home, hook_event_name: event });
      for (const [script, ...args] of calls) {
        execFileSync(process.execPath, [path.join(hooks, script), ...args], { cwd: home, env, input, timeout: 30000 });
      }
      const argv = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
      console.log(JSON.stringify({ seat, event, spawns: argv.length, argv }));
    }
  } finally {
    if (home) fs.rmSync(home, { recursive: true, force: true });
  }
}
