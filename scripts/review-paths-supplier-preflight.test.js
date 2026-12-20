#!/usr/bin/env node
// fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
'use strict';
// Four review paths refuse an undeclared lane and an unregistered remote base URL
// before the fake engine is invoked, and a declared lane still reaches that engine.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');

const REPO = path.resolve(__dirname, '..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'review-preflight-home-'));

function sandboxEnv(extra) {
  const env = {
    ...process.env,
    ...extra,
    HOME,
    TMPDIR: HOME,
    AUTOPILOT_ENDPOINT_PREPROBE: 'off',
    DISPATCH_QUIET: '1',
    AUTOPILOT_DISPATCH_USAGE: 'off',
    AUTOPILOT_GROK_EFFORT_PROBE: '0',
    AUTOPILOT_NONCLAUDE_HOME_DENY: '0',
  };
  delete env.AUTOPILOT_REVIEW_LANE;
  for (const k of ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'all_proxy']) delete env[k];
  for (const k of Object.keys(env)) if (k.startsWith('GIT_')) delete env[k];
  return env;
}

function writeStub(dir) {
  const marker = path.join(dir, 'engine-called');
  const stub = path.join(dir, 'stub-engine');
  fs.writeFileSync(stub, `#!/bin/sh\necho called >> ${JSON.stringify(marker)}\nprintf '%s\\n' 'VERDICT: SHIP-AS-IS'\n`, { mode: 0o755 });
  return { stub, marker };
}

function called(marker) {
  return fs.existsSync(marker);
}

test('dispatch-review.sh blocks an undeclared lane and an unregistered base URL', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-pf-'));
  const diff = path.join(dir, 'd.diff');
  fs.writeFileSync(diff, 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-x\n+y\n');
  const { stub, marker } = writeStub(dir);
  const base = ['bash', path.join(REPO, 'scripts/dispatch-review.sh'), '--runner', 'grok', '--model', 'grok-4', '--diff-file', diff, '--bin', stub, '--timeout', '5s', '--effort', 'low'];
  const badLane = spawnSync(base[0], base.slice(1).concat(['--lane', 'not-a-declared-lane']), { encoding: 'utf8', cwd: REPO, env: sandboxEnv({}), timeout: 60000 });
  assert.equal(badLane.status, 3, badLane.stderr);
  const badJson = JSON.parse(badLane.stdout);
  assert.equal(badJson.status, 'refused');
  assert.equal(badJson.reason, 'supplier_preflight');
  assert.equal(badJson.step, 'lane');
  assert.equal(called(marker), false);

  const badUrl = spawnSync('bash', [
    path.join(REPO, 'scripts/dispatch-review.sh'),
    '--runner', 'anthropic-compatible', '--model', 'grok-4', '--diff-file', diff,
    '--timeout', '5s', '--effort', 'low', '--lane', 'autopilot',
  ], {
    encoding: 'utf8', cwd: REPO, timeout: 60000,
    env: sandboxEnv({ ANTHROPIC_COMPATIBLE_BASE_URL: 'https://not-a-registered-supplier.example/anthropic', ANTHROPIC_COMPATIBLE_AUTH_TOKEN: 'test-token' }),
  });
  assert.equal(badUrl.status, 3, badUrl.stdout + badUrl.stderr);
  const urlJson = JSON.parse(badUrl.stdout);
  assert.equal(urlJson.status, 'refused');
  assert.equal(urlJson.reason, 'supplier_preflight');
  assert.equal(urlJson.step, 'operator');

  fs.writeFileSync(stub, `#!/bin/sh\necho called >> ${JSON.stringify(marker)}\nprintf '%s\\n' 'VERDICT: SHIP-AS-IS'\nprintf '%s\\n' 'no findings.'\n`, { mode: 0o755 });
  const ok = spawnSync(base[0], base.slice(1).concat(['--lane', 'autopilot']), { encoding: 'utf8', cwd: REPO, env: sandboxEnv({}), timeout: 60000 });
  assert.equal(called(marker), true, ok.stdout + ok.stderr);
  assert.notEqual(ok.status, 3);
});

test('dispatch-consult.sh blocks an undeclared lane and an unregistered base URL', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-pf-'));
  const question = path.join(dir, 'q.txt');
  const artifact = path.join(dir, 'a.diff');
  fs.writeFileSync(question, 'What does the diff change?\n');
  fs.writeFileSync(artifact, 'diff --git a/a b/a\n+hello\n');
  const cfg = path.join(dir, 'consult.md');
  fs.writeFileSync(cfg, [
    '- override: consult | until 2099-01-01 | preflight fixture',
    '- consult_engine: grok-4',
    '- consult_runner: grok',
    '- consult_effort: low',
    '- consult_dispatch: on',
    '',
  ].join('\n'));
  const override = path.join(dir, 'override.json');
  fs.writeFileSync(override, JSON.stringify({
    schema: 1,
    overrides: [{ engine: 'grok-4', runner: 'grok', role: 'consult', reason: 'preflight fixture', operator: 'review-paths-test', expires: '2099-01-01' }],
  }));
  const { stub, marker } = writeStub(dir);
  const args = [
    path.join(REPO, 'scripts/dispatch-consult.sh'),
    '--question-file', question, '--artifact', artifact, '--repo-root', REPO,
    '--dispatch-author-bin', stub, '--timeout', '5s',
  ];
  const env = sandboxEnv({ REVIEW_LOOP_CONFIG_OVERRIDE: cfg, AUTOPILOT_QUALIFICATION_OVERRIDE: override });
  const badLane = spawnSync('bash', args.concat(['--lane', 'not-a-declared-lane']), { encoding: 'utf8', cwd: REPO, env, timeout: 60000 });
  assert.equal(badLane.status, 3, badLane.stdout + badLane.stderr);
  const badJson = JSON.parse(badLane.stdout);
  assert.equal(badJson.status, 'refused');
  assert.equal(badJson.reason, 'supplier_preflight');
  assert.equal(badJson.step, 'lane');
  assert.equal(called(marker), false);

  const badUrl = spawnSync('bash', args.concat(['--lane', 'autopilot', '--base-url', 'https://not-a-registered-supplier.example/v1']), { encoding: 'utf8', cwd: REPO, env, timeout: 60000 });
  assert.equal(badUrl.status, 3, badUrl.stdout + badUrl.stderr);
  assert.equal(JSON.parse(badUrl.stdout).step, 'operator');
  assert.equal(called(marker), false);

  const ok = spawnSync('bash', args.concat(['--lane', 'autopilot']), { encoding: 'utf8', cwd: REPO, env, timeout: 60000 });
  assert.equal(called(marker), true, ok.stdout + ok.stderr);
  assert.notEqual(ok.status, 3);
});

test('dispatch-anthropic-review.js blocks an undeclared lane and an unregistered base URL', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'an-pf-'));
  const diff = path.join(dir, 'd.diff');
  fs.writeFileSync(diff, 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-x\n+y\n');
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ content: [{ type: 'text', text: 'VERDICT: SHIP-AS-IS\nno findings.' }], stop_reason: 'end_turn' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const local = `http://127.0.0.1:${port}/anthropic`;
  const script = path.join(REPO, 'scripts/dispatch-anthropic-review.js');
  const run = (extra, env) => spawnSync(process.execPath, [script, '--model', 'grok-4', '--diff-file', diff, '--timeout-ms', '5000', ...extra], {
    encoding: 'utf8', cwd: REPO, env: sandboxEnv({ ANTHROPIC_COMPATIBLE_AUTH_TOKEN: 'test-token', ...env }), timeout: 30000,
  });
  try {
    const badLane = run(['--lane', 'not-a-declared-lane', '--base-url', local]);
    assert.equal(badLane.status, 3, badLane.stdout + badLane.stderr);
    assert.equal(JSON.parse(badLane.stdout).reason, 'supplier_preflight');
    assert.equal(JSON.parse(badLane.stdout).step, 'lane');
    assert.equal(hits, 0);
    const badUrl = run(['--lane', 'autopilot', '--base-url', 'https://not-a-registered-supplier.example/anthropic']);
    assert.equal(badUrl.status, 3, badUrl.stdout + badUrl.stderr);
    assert.equal(JSON.parse(badUrl.stdout).step, 'operator');
    assert.equal(hits, 0);
    const ok = run(['--lane', 'autopilot', '--base-url', local]);
    // Past preflight the HTTP client runs. A sandbox that drops loopback still leaves
    // status no_verdict/reviewed, never the supplier refusal, and the refuse cases above
    // never increment hits.
    assert.notEqual(ok.status, 3, ok.stdout + ok.stderr);
    assert.match(ok.stdout, /"status": "(reviewed|no_verdict)"/);
    if (hits === 0) assert.match(ok.stdout, /request failed/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('dispatch-panel.js blocks an undeclared lane and an unregistered base URL', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pn-pf-'));
  const prompt = path.join(dir, 'p.md');
  fs.writeFileSync(prompt, 'Say hello in one line.\n');
  const out = path.join(dir, 'out');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const marker = path.join(dir, 'engine-called');
  fs.writeFileSync(path.join(bin, 'fleet'), `#!/usr/bin/env node
'use strict';
if (process.argv[2] === 'directory') {
  process.stdout.write('{"members":[{"member":"lane-omega--seat99"}]}\\n');
  process.exit(0);
}
process.exit(1);
`, { mode: 0o755 });
  const author = path.join(bin, 'author.js');
  fs.writeFileSync(author, `#!/usr/bin/env node\nrequire('fs').writeFileSync(${JSON.stringify(marker)}, 'called');\nprocess.stdout.write('{"ok":true}\\n');\n`, { mode: 0o755 });
  const script = path.join(REPO, 'scripts/dispatch-panel.js');
  const env = sandboxEnv({ AUTOPILOT_FLEET_BIN: path.join(bin, 'fleet') });
  const seat = ['--prompt-file', prompt, '--out-dir', out, '--seat', 'codex:gpt-5.5:low', '--author-cmd', author, '--timeout', '5s'];
  const badLane = spawnSync(process.execPath, [script, ...seat, '--lane', 'not-a-declared-lane'], { encoding: 'utf8', cwd: REPO, env, timeout: 30000 });
  assert.equal(badLane.status, 3, badLane.stdout + badLane.stderr);
  assert.equal(JSON.parse(badLane.stdout).step, 'lane');
  assert.equal(called(marker), false);
  const badUrl = spawnSync(process.execPath, [script, ...seat, '--lane', 'autopilot', '--base-url', 'https://not-a-registered-supplier.example/v1'], { encoding: 'utf8', cwd: REPO, env, timeout: 30000 });
  assert.equal(badUrl.status, 3, badUrl.stdout + badUrl.stderr);
  assert.equal(JSON.parse(badUrl.stdout).step, 'operator');
  assert.equal(called(marker), false);
  const ok = spawnSync(process.execPath, [script, ...seat, '--lane', 'autopilot'], { encoding: 'utf8', cwd: REPO, env, timeout: 40000 });
  assert.equal(called(marker), true, ok.stdout + ok.stderr);
  assert.notEqual(ok.status, 3);
});

test('dispatch-anthropic-review.js rejects an empty or dangling --lane', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'an-lane-'));
  const diff = path.join(dir, 'd.diff');
  fs.writeFileSync(diff, 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-x\n+y\n');
  const script = path.join(REPO, 'scripts/dispatch-anthropic-review.js');
  const env = sandboxEnv({ ANTHROPIC_COMPATIBLE_AUTH_TOKEN: 'test-token' });
  const base = ['--model', 'grok-4', '--diff-file', diff, '--base-url', 'http://127.0.0.1:9/anthropic'];
  const empty = spawnSync(process.execPath, [script, ...base, '--lane', ''], { encoding: 'utf8', cwd: REPO, env, timeout: 20000 });
  assert.equal(empty.status, 2, empty.stdout + empty.stderr);
  assert.match(empty.stdout + empty.stderr, /--lane requires a non-empty value/);
  const dangling = spawnSync(process.execPath, [script, ...base, '--lane'], { encoding: 'utf8', cwd: REPO, env, timeout: 20000 });
  assert.equal(dangling.status, 2, dangling.stdout + dangling.stderr);
  assert.match(dangling.stdout + dangling.stderr, /--lane requires a non-empty value/);
});

test('dispatch-consult.sh rejects an empty --lane', () => {
  const script = path.join(REPO, 'scripts/dispatch-consult.sh');
  const empty = spawnSync('bash', [script, '--lane', ''], { encoding: 'utf8', cwd: REPO, env: sandboxEnv({}), timeout: 20000 });
  assert.equal(empty.status, 2, empty.stdout + empty.stderr);
  assert.match(empty.stderr, /--lane requires a non-empty value/);
});

test('dispatch-panel.js rejects an empty --lane', () => {
  const script = path.join(REPO, 'scripts/dispatch-panel.js');
  const empty = spawnSync(process.execPath, [script, '--lane', ''], { encoding: 'utf8', cwd: REPO, env: sandboxEnv({}), timeout: 20000 });
  assert.equal(empty.status, 2, empty.stdout + empty.stderr);
  assert.match(empty.stderr, /--lane requires a non-empty value/);
});

test('dispatch-review.sh forwards the lane inferred from SOURCE_REPO, not the child cwd', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-lane-cwd-'));
  const other = path.join(dir, 'other');
  fs.mkdirSync(other);
  const diff = path.join(dir, 'd.diff');
  fs.writeFileSync(diff, 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-x\n+y\n');
  const capture = path.join(dir, 'argv.txt');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const realNode = process.execPath;
  fs.writeFileSync(path.join(bin, 'node'), `#!/bin/sh
hit=0
for a in "\$@"; do
  case "\$a" in
    *dispatch-anthropic-review.js*) hit=1 ;;
  esac
done
if [ "\$hit" -eq 1 ]; then
  printf '%s\\n' "\$@" > ${JSON.stringify(capture)}
  exit 0
fi
exec ${JSON.stringify(realNode)} "\$@"
`, { mode: 0o755 });
  const { laneFromRepo } = require('./lib/data-class-policy');
  const expected = laneFromRepo(REPO);
  assert.ok(expected, 'this checkout must infer a lane');
  const env = sandboxEnv({
    PATH: `${bin}:${process.env.PATH || ''}`,
    SOURCE_REPO: REPO,
    ANTHROPIC_COMPATIBLE_BASE_URL: 'http://127.0.0.1:9/anthropic',
    ANTHROPIC_COMPATIBLE_AUTH_TOKEN: 'test-token',
  });
  delete env.REVIEW_LANE;
  delete env.ANTHROPIC_BASE_URL;
  const run = spawnSync('bash', [
    path.join(REPO, 'scripts/dispatch-review.sh'),
    '--runner', 'anthropic-compatible', '--model', 'grok-4', '--diff-file', diff,
    '--timeout', '5s', '--effort', 'low',
  ], { encoding: 'utf8', cwd: other, env, timeout: 90000 });
  assert.equal(fs.existsSync(capture), true, run.stdout + run.stderr);
  const argv = fs.readFileSync(capture, 'utf8').split('\n');
  const i = argv.indexOf('--lane');
  assert.ok(i >= 0 && argv[i + 1], run.stdout + run.stderr);
  assert.equal(argv[i + 1], expected);
});
