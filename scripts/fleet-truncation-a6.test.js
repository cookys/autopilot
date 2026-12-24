'use strict';
require('../hooks/tests/isolate-self.js');
// Reverse cases for fleet exit 3/4: a stub fleet, temp HOME, never the real fleet.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const repo = path.resolve(__dirname, '..');

function binDir(code) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-a6-'));
  const fleet = path.join(dir, 'fleet');
  fs.writeFileSync(fleet, `#!/bin/sh\necho truncated >&2\nexit ${code}\n`, { mode: 0o755 });
  return { dir, fleet };
}

function runNode(script, args, env) {
  return spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env, cwd: repo, timeout: 20000 });
}

test('owner due escape stays closed when fleet task show exits 3 with a due in stdout', () => {
  const { dir, fleet } = binDir(3);
  fs.writeFileSync(fleet, '#!/bin/sh\necho \'{"next_evidence_due":"2099-06-01T00:00:00Z","hard_deadline":"2099-06-01T00:00:00Z"}\'\necho truncated >&2\nexit 3\n', { mode: 0o755 });
  const probe = path.join(dir, 'probe.js');
  fs.writeFileSync(probe, `'use strict';
const { hasDueTask } = require(${JSON.stringify(path.join(repo, 'hooks/lib/owner-question-rules.js'))});
const ok = hasDueTask('task_id=01M8THE1CXV4798T0C2AKNJ1GY due=2099-01-01T00:00:00Z');
process.stdout.write(ok ? 'due\\n' : 'closed\\n');
`);
  const r = spawnSync(process.execPath, [probe], { encoding: 'utf8', timeout: 20000, env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, HOME: dir } });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout.trim(), 'closed');
});

test('past-reference challenge does not treat a truncated task list as no tasks', () => {
  const { dir } = binDir(3);
  const records = path.join(dir, 'records');
  fs.mkdirSync(records);
  const probe = path.join(dir, 'probe.js');
  fs.writeFileSync(probe, `'use strict';
const hook = require(${JSON.stringify(path.join(repo, 'hooks/past-reference-recall.js'))});
const r = hook.recall({ prompt: '為什麼結了驗收' }, { env: { AUTOPILOT_RECALL_RECORDS_DIR: ${JSON.stringify(records)} } });
process.stdout.write(String(r && r.context));
`);
  const r = spawnSync(process.execPath, [probe], { encoding: 'utf8', timeout: 20000, env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, HOME: dir } });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /狀態未知/);
  assert.match(r.stdout, /不要把這次讀取當成沒有相關單/);
});

test('card grant does not write an exception when decision verify exits 4', () => {
  const { dir, fleet } = binDir(4);
  const r = runNode(path.join(repo, 'scripts/card-exception-grant.js'), [
    'grant', '--card', 'd-0123abcd', '--answer', 'answer-1',
    '--content-sha256', 'a'.repeat(64), '--mode', 'usage',
  ], { ...process.env, HOME: dir, AUTOPILOT_FLEET_BIN: fleet, XDG_RUNTIME_DIR: dir, PATH: dir });
  assert.notStrictEqual(r.status, 0);
  assert.match(r.stderr, /狀態未知/);
  assert.strictEqual(fs.existsSync(path.join(dir, 'autopilot', 'card-exceptions', 'd-0123abcd.json')), false);
});

test('route advise does not pick an engine from a truncated quota read', () => {
  const { dir } = binDir(3);
  const probe = path.join(dir, 'probe.js');
  fs.writeFileSync(probe, `'use strict';
const { advise } = require(${JSON.stringify(path.join(repo, 'scripts/lib/route-fallback.js'))});
const r = advise('Type: implementation\\n', { PATH: process.env.PATH });
process.stdout.write(JSON.stringify({ engine: r.engine, error: r.error ? String(r.error.message || r.error) : null }));
`);
  const r = spawnSync(process.execPath, [probe], { encoding: 'utf8', timeout: 20000, env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, HOME: dir } });
  assert.strictEqual(r.status, 0, r.stderr);
  const body = JSON.parse(r.stdout);
  assert.strictEqual(body.engine, null);
  assert.match(body.error, /狀態未知/);
});

test('quota-wait-check exit 3 is unknown, not exhausted and not a full reading', () => {
  const { dir } = binDir(3);
  const r = runNode(path.join(repo, 'scripts/quota-wait-check.js'), ['--engine', 'kimi', '--json'], {
    ...process.env, PATH: `${dir}:${process.env.PATH}`, HOME: dir,
  });
  assert.strictEqual(r.status, 0, r.stderr);
  const body = JSON.parse(r.stdout);
  assert.strictEqual(body.verdict, 'unknown');
  assert.match(body.reason, /狀態未知/);
});

test('quota-wait-sweep exit 4 is a failed read, not an empty sweep', () => {
  const { dir } = binDir(4);
  const empty = path.join(dir, 'open');
  fs.mkdirSync(empty);
  const probe = path.join(dir, 'probe.js');
  fs.writeFileSync(probe, `'use strict';
const { sweepQuotaWaitTasks } = require(${JSON.stringify(path.join(repo, 'scripts/quota-wait-sweep.js'))});
const r = sweepQuotaWaitTasks({ openFleetTasksDir: ${JSON.stringify(empty)} });
process.stdout.write(JSON.stringify(r));
`);
  const r = spawnSync(process.execPath, [probe], { encoding: 'utf8', timeout: 20000, env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, HOME: dir } });
  assert.strictEqual(r.status, 0, r.stderr);
  const body = JSON.parse(r.stdout);
  assert.strictEqual(body.ok, false);
  assert.match(body.error, /狀態未知/);
  assert.ok(!Array.isArray(body.tasks) || body.tasks.length === 0);
});

test('pm-accept-drain does not drain when fleet pm resume exits 3', () => {
  const { dir, fleet } = binDir(3);
  const r = spawnSync('bash', [path.join(repo, 'scripts/pm-accept-drain.sh')], {
    encoding: 'utf8',
    timeout: 20000,
    env: { ...process.env, HOME: dir, FLEET_BIN: fleet, PATH: `${dir}:${process.env.PATH}` },
  });
  assert.notStrictEqual(r.status, 0);
  assert.match(r.stderr, /狀態未知/);
  assert.match(r.stderr, /truncated/);
  assert.doesNotMatch(r.stdout, /drain:/);
});

test('rc-alarm send exit 3 does not count as a delivered alarm', () => {
  const { dir, fleet } = binDir(3);
  const state = path.join(dir, 'state');
  fs.mkdirSync(state);
  fs.writeFileSync(path.join(state, 'lab.count'), '1\n');
  const r = runNode(path.join(repo, 'scripts/rc-alarm.js'), [
    'record', '--label', 'lab', '--rc', '1', '--lead', 'ns/c/m', '--state-dir', state,
  ], { ...process.env, HOME: dir, FLEET_BIN: fleet, PATH: dir });
  assert.match(r.stderr, /狀態未知/);
  assert.strictEqual(fs.readFileSync(path.join(state, 'lab.count'), 'utf8'), '2\n');
});

test('profile-health does not record a notification when fleet send exits 4', () => {
  const { dir, fleet } = binDir(4);
  fs.writeFileSync(path.join(dir, 'claude'), '#!/bin/sh\necho {}\nexit 0\n', { mode: 0o755 });
  fs.mkdirSync(path.join(dir, '.claude-profiles', 'home'), { recursive: true });
  const state = path.join(dir, 'xdg');
  const r = runNode(path.join(repo, 'scripts/profile-health.js'), ['notify', '--to', 'ns/c/m'], {
    ...process.env, HOME: dir, XDG_STATE_HOME: state, AUTOPILOT_FLEET_BIN: fleet, PATH: `${dir}:${process.env.PATH}`,
  });
  assert.strictEqual(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /狀態未知/);
  const marker = path.join(state, 'autopilot', 'profile-health.json');
  if (fs.existsSync(marker)) {
    const saved = JSON.parse(fs.readFileSync(marker, 'utf8'));
    assert.deepStrictEqual(saved.sent, {});
  }
});

test('quota watch does not write the marker when fleet send exits 3', () => {
  const { dir, fleet } = binDir(3);
  const probe = path.join(dir, 'probe.js');
  fs.writeFileSync(probe, `'use strict';
const { watchFirstUsed5h } = require(${JSON.stringify(path.join(repo, 'scripts/quota-provider-sync.js'))});
const r = watchFirstUsed5h({
  alias: 'glm',
  shape: { limits: [{ type: 'TOKENS_LIMIT', unit: 3, number: 5, pct_positive: true, keys: [] }] },
}, {
  env: { AUTOPILOT_FLEET_BIN: ${JSON.stringify(fleet)}, AUTOPILOT_QUOTA_WATCH_TO: 'ns/c/m', HOME: ${JSON.stringify(dir)} },
  liveDir: ${JSON.stringify(path.join(dir, 'live'))},
});
process.stdout.write(JSON.stringify(r));
`);
  const r = spawnSync(process.execPath, [probe], { encoding: 'utf8', timeout: 20000, env: { ...process.env, HOME: dir, PATH: dir } });
  assert.strictEqual(r.status, 0, r.stderr);
  const body = JSON.parse(r.stdout);
  assert.strictEqual(body.fired, false);
  assert.strictEqual(body.reason, 'send_failed');
  assert.match(r.stderr, /狀態未知/);
});

test('dispatch-usage whoami exit 3 leaves courier unset', () => {
  const { dir, fleet } = binDir(3);
  const probe = path.join(dir, 'probe.js');
  fs.writeFileSync(probe, `'use strict';
const { courierFromFleet } = require(${JSON.stringify(path.join(repo, 'scripts/lib/dispatch-usage.js'))});
process.stdout.write(String(courierFromFleet({ FLEET_BIN: ${JSON.stringify(fleet)}, HOME: ${JSON.stringify(dir)} })));
`);
  const r = spawnSync(process.execPath, [probe], { encoding: 'utf8', timeout: 20000, env: { ...process.env, HOME: dir } });
  assert.strictEqual(r.stdout.trim(), 'null');
  assert.match(r.stderr, /狀態未知/);
});

test('open-decision close --dispatched stays pending when task show exits 3', () => {
  const { scopeFromCwd } = require('../src/status/project-key.js');
  const { scopeKeyOf, commonDirOf } = require('../src/status/scope-key.js');
  const { dir, fleet } = binDir(3);
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir);
  assert.strictEqual(spawnSync('git', ['init', '-q', repoDir], { encoding: 'utf8', timeout: 20000 }).status, 0);
  const scope = scopeFromCwd(repoDir);
  const store = path.join(commonDirOf(scope.repo_identity), 'autopilot', 'decisions');
  fs.mkdirSync(store, { recursive: true });
  const id = 'd-0123abcd';
  fs.writeFileSync(path.join(store, `${scopeKeyOf(scope.project_key, null)}.json`), `${JSON.stringify({
    schema: 'autopilot.decision/2', project_key: scope.project_key, repo_identity: scope.repo_identity, root_run_id: null,
    decisions: [{ id, question: 'q', opened_at: '2026-01-01T00:00:00.000Z', status: 'pending_dispatch', executor: 'ns/c/m' }],
  })}\n`);
  const r = runNode(path.join(repo, 'scripts/open-decision.js'), ['close', '--id', id, '--dispatched', '01M8THE1CXV4798T0C2AKNJ1GY', '--cwd', repoDir], {
    ...process.env, HOME: dir, AUTOPILOT_FLEET_BIN: fleet, PATH: `${dir}:${process.env.PATH}`,
  });
  assert.notStrictEqual(r.status, 0);
  assert.match(`${r.stdout}\n${r.stderr}`, /狀態未知/);
  const after = fs.readFileSync(path.join(store, `${scopeKeyOf(scope.project_key, null)}.json`), 'utf8');
  assert.match(after, /pending_dispatch/);
});

function termFleet() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-term-'));
  const fleet = path.join(dir, 'fleet');
  fs.writeFileSync(fleet, '#!/bin/sh\nkill -TERM $$\n', { mode: 0o755 });
  return { dir, fleet };
}

test('owner due escape stays closed when fleet task show is SIGTERM', () => {
  const { dir } = termFleet();
  const probe = path.join(dir, 'probe.js');
  fs.writeFileSync(probe, `'use strict';
const { hasDueTask } = require(${JSON.stringify(path.join(repo, 'hooks/lib/owner-question-rules.js'))});
const ok = hasDueTask('task_id=01M8THE1CXV4798T0C2AKNJ1GY due=2099-01-01T00:00:00Z');
process.stdout.write(ok ? 'due\\n' : 'closed\\n');
`);
  const r = spawnSync(process.execPath, [probe], { encoding: 'utf8', timeout: 20000, env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, HOME: dir } });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout.trim(), 'closed');
  assert.match(r.stderr, /狀態未知/);
});

test('dispatch-usage whoami SIGTERM leaves courier unset', () => {
  const { dir, fleet } = termFleet();
  const probe = path.join(dir, 'probe.js');
  fs.writeFileSync(probe, `'use strict';
const { courierFromFleet } = require(${JSON.stringify(path.join(repo, 'scripts/lib/dispatch-usage.js'))});
process.stdout.write(String(courierFromFleet({ FLEET_BIN: ${JSON.stringify(fleet)}, HOME: ${JSON.stringify(dir)} })));
`);
  const r = spawnSync(process.execPath, [probe], { encoding: 'utf8', timeout: 20000, env: { ...process.env, HOME: dir } });
  assert.strictEqual(r.stdout.trim(), 'null');
  assert.match(r.stderr, /狀態未知/);
});

test('pm-readback showTask classifies SIGTERM as unknown', () => {
  const { dir, fleet } = termFleet();
  const probe = path.join(dir, 'probe.js');
  fs.writeFileSync(probe, `'use strict';
const { showTask } = require(${JSON.stringify(path.join(repo, 'scripts/lib/pm-readback.js'))});
const { spawnSync } = require('child_process');
const shown = showTask('01M8THE1CXV4798T0C2AKNJ1GY', {
  run: (_cmd, args, opts) => spawnSync(${JSON.stringify(fleet)}, args, opts),
});
process.stdout.write(JSON.stringify({ ok: shown.ok, unknown: shown.unknown, absent: shown.absent, status: shown.status }));
`);
  const r = spawnSync(process.execPath, [probe], { encoding: 'utf8', timeout: 20000, env: { ...process.env, HOME: dir } });
  assert.strictEqual(r.status, 0, r.stderr);
  const body = JSON.parse(r.stdout);
  assert.strictEqual(body.ok, false);
  assert.strictEqual(body.unknown, true);
  assert.strictEqual(body.absent, false);
  assert.strictEqual(body.status, null);
});

test('card grant does not write an exception when decision verify is SIGTERM', () => {
  const { dir, fleet } = termFleet();
  const r = runNode(path.join(repo, 'scripts/card-exception-grant.js'), [
    'grant', '--card', 'd-0123abcd', '--answer', 'answer-1',
    '--content-sha256', 'a'.repeat(64), '--mode', 'usage',
  ], { ...process.env, HOME: dir, AUTOPILOT_FLEET_BIN: fleet, XDG_RUNTIME_DIR: dir, PATH: dir });
  assert.notStrictEqual(r.status, 0);
  assert.match(r.stderr, /狀態未知/);
  assert.strictEqual(fs.existsSync(path.join(dir, 'autopilot', 'card-exceptions', 'd-0123abcd.json')), false);
});

test('quota-wait-check SIGTERM is unknown, not a full reading', () => {
  const { dir } = termFleet();
  const r = runNode(path.join(repo, 'scripts/quota-wait-check.js'), ['--engine', 'kimi', '--json'], {
    ...process.env, PATH: `${dir}:${process.env.PATH}`, HOME: dir,
  });
  assert.strictEqual(r.status, 0, r.stderr);
  const body = JSON.parse(r.stdout);
  assert.strictEqual(body.verdict, 'unknown');
  assert.match(body.reason, /狀態未知/);
});

test('open-decision close --dispatched stays pending when task show is SIGTERM', () => {
  const { scopeFromCwd } = require('../src/status/project-key.js');
  const { scopeKeyOf, commonDirOf } = require('../src/status/scope-key.js');
  const { dir, fleet } = termFleet();
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir);
  assert.strictEqual(spawnSync('git', ['init', '-q', repoDir], { encoding: 'utf8', timeout: 20000 }).status, 0);
  const scope = scopeFromCwd(repoDir);
  const store = path.join(commonDirOf(scope.repo_identity), 'autopilot', 'decisions');
  fs.mkdirSync(store, { recursive: true });
  const id = 'd-0123abcd';
  fs.writeFileSync(path.join(store, `${scopeKeyOf(scope.project_key, null)}.json`), `${JSON.stringify({
    schema: 'autopilot.decision/2', project_key: scope.project_key, repo_identity: scope.repo_identity, root_run_id: null,
    decisions: [{ id, question: 'q', opened_at: '2026-01-01T00:00:00.000Z', status: 'pending_dispatch', executor: 'ns/c/m' }],
  })}\n`);
  const r = runNode(path.join(repo, 'scripts/open-decision.js'), ['close', '--id', id, '--dispatched', '01M8THE1CXV4798T0C2AKNJ1GY', '--cwd', repoDir], {
    ...process.env, HOME: dir, AUTOPILOT_FLEET_BIN: fleet, PATH: `${dir}:${process.env.PATH}`,
  });
  assert.notStrictEqual(r.status, 0);
  assert.match(`${r.stdout}\n${r.stderr}`, /狀態未知/);
  const after = fs.readFileSync(path.join(store, `${scopeKeyOf(scope.project_key, null)}.json`), 'utf8');
  assert.match(after, /pending_dispatch/);
});
