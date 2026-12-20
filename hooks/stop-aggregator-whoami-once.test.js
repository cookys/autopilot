'use strict';
// Bar C2/C3: one Stop hook process makes at most 2 fleet invocations, and asks `fleet whoami --session` once.
// A fake fleet logs argv; the real registered aggregator command runs in a sandbox HOME. A failing whoami must be memoized too.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO = path.resolve(__dirname, '..');
const SB = fs.mkdtempSync(path.join(os.tmpdir(), 'stop-whoami-'));
process.on('exit', () => fs.rmSync(SB, { recursive: true, force: true }));

test('Stop aggregator asks fleet whoami exactly once, <= 2 fleet calls total', () => {
  const log = path.join(SB, 'argv.log');
  const fake = path.join(SB, 'fleet');
  fs.writeFileSync(fake, `#!/bin/sh\necho "$@" >> ${log}\nexit 1\n`, { mode: 0o755 });
  const stop = JSON.parse(fs.readFileSync(path.join(REPO, 'hooks', 'hooks.json'), 'utf8')).hooks.Stop;
  const cmd = stop.flatMap((g) => g.hooks.map((h) => h.command)).find((c) => /stop-aggregator(\.js|-prefilter\.sh)/.test(c)).replace('${CLAUDE_PLUGIN_ROOT}', REPO);
  const tp = path.join(SB, 't.jsonl');
  fs.writeFileSync(tp, `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '已完成。' }] } })}\n`);
  const sid = `whoami-once-${process.pid}`;
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(FLEET|AUTOPILOT_|CLAUDE_CODE_SESSION)/.test(k)) env[k] = v;
  Object.assign(env, {
    HOME: SB, XDG_STATE_HOME: path.join(SB, 'xdg'), AUTOPILOT_LIVE_DIR: path.join(SB, 'live'), AUTOPILOT_STOP_AUDIT: path.join(SB, 'audit.jsonl'),
    AUTOPILOT_PATROL_NOTICES: path.join(SB, 'patrol.jsonl'), AUTOPILOT_HOOK_LOG: 'off', FLEET_BIN: fake, CLAUDE_CODE_SESSION_ID: sid,
  });
  fs.mkdirSync(path.join(SB, 'live'), { mode: 0o700 });
  const r = spawnSync('sh', ['-c', cmd], { input: JSON.stringify({ hook_event_name: 'Stop', session_id: sid, transcript_path: tp, cwd: SB, stop_hook_active: false }), encoding: 'utf8', env, cwd: SB, timeout: 90000 });
  assert.equal(r.status, 0, r.stderr);
  const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];
  assert.equal(calls.filter((c) => /^whoami\b/.test(c)).length, 1, `whoami calls: ${JSON.stringify(calls)}`);
  assert.ok(calls.length <= 2, `total fleet calls ${calls.length}: ${JSON.stringify(calls)}`);
});
