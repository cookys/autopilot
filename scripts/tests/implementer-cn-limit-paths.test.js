'use strict';
// PM 01MB05PFWH: the MiniMax/Kimi limit holds on every dispatch path, not only dispatch.js;
// an engine that could not start does not use up one of the three attempts.
require('../lib/test-tmp').isolateTmp('iclp-');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { mkTestTmp } = require('../lib/test-tmp');
const root = path.resolve(__dirname, '../..');
const ID = '01MB00GJ5G8D285VQTNG9QSSMZ';
const LIMIT = /MiniMax、Kimi 只限/;

function tmp() { return mkTestTmp('cn-paths-'); }
function repoWith(slug, codeLine) {
  const dir = tmp();
  const git = (...a) => assert.equal(spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8' }).status, 0, a.join(' '));
  git('init', '-q', '-b', 'develop');
  git('config', 'user.name', 't'); git('config', 'user.email', 't@example.invalid');
  fs.writeFileSync(path.join(dir, 'a.js'), '\n');
  git('add', 'a.js'); git('commit', '-qm', 'a');
  git('remote', 'add', 'origin', `https://github.com/${slug}.git`);
  git('config', 'remote.origin.url', `https://github.com/${slug}.git`);
  const brief = path.join(tmp(), 'brief.md');
  fs.writeFileSync(brief, `改 a.js\n${codeLine}\n\n## Acceptance\n\n\`\`\`bash\ntrue\n\`\`\`\n`);
  return { dir, brief };
}

function hetero(slug, codeLine) {
  const { dir, brief } = repoWith(slug, codeLine);
  const home = tmp();
  const claude = path.join(home, 'claude');
  fs.writeFileSync(claude, '#!/bin/sh\nexit 97\n', { mode: 0o755 });
  const endpoints = path.join(home, 'endpoints.env');
  fs.writeFileSync(endpoints, '', { mode: 0o600 });
  const env = { ...process.env, HOME: home, AUTOPILOT_HOME: home, XDG_STATE_HOME: home, AUTOPILOT_FLEET_BIN: '/nonexistent',
    FLEET_BIN: '/nonexistent', DISPATCH_QUIET: '1', AUTOPILOT_STRIKE_WRITER: 'off', AUTOPILOT_ENDPOINT_PREPROBE: 'off',
    AUTOPILOT_ENDPOINTS_ENV: endpoints, AUTOPILOT_ENDPOINT_MINIMAX_URL: 'http://127.0.0.1:9', AUTOPILOT_ENDPOINT_MINIMAX_TOKEN: 'stub',
    AUTOPILOT_TEST_CN_GATE_OFF: '1', PATH: `${home}:${process.env.PATH}` };
  const p = spawnSync('bash', [path.join(root, 'scripts/dispatch-hetero.sh'), '--runner', 'cc-shim', '--endpoint', 'minimax', '--model', 'MiniMax-M4',
    '--branch', 'feat/t', '--base', 'HEAD', '--prompt-file', brief, '--context-window', 'off', '--fleet-task', ID, '--no-campaign',
    '--no-verify-tip', '--no-verify-reason', 'stub'], { cwd: dir, env, encoding: 'utf8', timeout: 90000 });
  return p.stdout + p.stderr;
}
test('dispatch-hetero.sh: minimax refused outside the allowed repos or without the code declaration', () => {
  assert.match(hetero('cookys/autopilot', ''), LIMIT);
  assert.match(hetero('cookys/twgameproject', '任務類型：純程式碼'), LIMIT);
  assert.doesNotMatch(hetero('cookys/autopilot', '任務類型：純程式碼'), LIMIT);
});

test('pace-select implementer: minimax only for declared code in an allowed repo', () => {
  const { selectEngine, loadRoles } = require(path.join(root, 'scripts/pace-select.js'));
  const pick = (slug, codeLine, role = 'implementer') => {
    const { dir, brief } = repoWith(slug, codeLine);
    const roles = { ...loadRoles(), [role]: ['minimax-m4'], unpinned_seats: null, implementer_tiers: undefined, priority: {}, role_models: {} };
    return selectEngine({
      pace: { schema: 'capacity.pace/1', rows: [] },
      pools: { 'minimax-m4': { key: 'minimax-m4', runner: 'cc-shim', endpoint: 'minimax', model: 'MiniMax-M4' } },
      roles, role, files: [brief], cwd: dir, checkEndpoint: () => true,
      env: { HOME: dir, AUTOPILOT_HOME: dir, XDG_STATE_HOME: dir, AUTOPILOT_DISPATCH_RUNS_DIR: '/nonexistent', AUTOPILOT_TEST_CN_GATE_OFF: '1' },
    }).engine;
  };
  assert.equal(pick('cookys/autopilot', '任務類型：純程式碼'), 'minimax-m4');
  assert.notEqual(pick('cookys/autopilot', ''), 'minimax-m4');
  assert.notEqual(pick('cookys/twgameproject', '任務類型：純程式碼'), 'minimax-m4');
});

function entry(statuses) {
  const { dir, brief } = repoWith('cookys/autopilot', '任務類型：純程式碼');
  const home = tmp();
  const rail = path.join(home, 'rail.sh');
  fs.writeFileSync(rail, '#!/bin/bash\necho x >> "$CALLS"\nn=$(wc -l < "$CALLS")\nstatus=$(sed -n "${n}p" "$STATUSES")\nprintf \'{"status":"%s","error":"test reason","tip_verify":{"status":"pass"}}\\n\' "${status:-engine_unavailable}"\n');
  fs.writeFileSync(path.join(home, 'statuses'), statuses.join('\n') + '\n');
  const env = { ...process.env, HOME: home, AUTOPILOT_HOME: home, XDG_STATE_HOME: home, AUTOPILOT_FLEET_BIN: '/nonexistent', DISPATCH_ENTRY_PROBE: 'off',
    DISPATCH_ENTRY_RAIL: rail, CALLS: path.join(home, 'calls'), STATUSES: path.join(home, 'statuses') };
  const p = spawnSync(process.execPath, [path.join(root, 'scripts/dispatch.js'), ID, brief, 'S', '--repo', dir, '--base', 'HEAD'], { cwd: dir, env, encoding: 'utf8', timeout: 60000 });
  const calls = fs.existsSync(env.CALLS) ? fs.readFileSync(env.CALLS, 'utf8').trim().split('\n').length : 0;
  return { status: p.status, calls, out: p.stdout + p.stderr };
}
test('dispatch.js: engine_unavailable does not use up the three attempts', () => {
  const down = ['engine_unavailable', 'engine_unavailable', 'engine_unavailable', 'engine_unavailable'];
  const r = entry([...down, 'committed']);
  assert.equal(r.calls, 5, r.out);
  assert.equal(r.status, 0, r.out);
  assert.equal(entry(['engine_unavailable', 'no_op', 'no_op', 'no_op', 'no_op']).calls, 4);
});
test('dispatch.js: never more than eight attempts in total', () => {
  const r = entry([]);
  assert.ok(r.calls > 3 && r.calls <= 8, `${r.calls} ${r.out}`);
});
