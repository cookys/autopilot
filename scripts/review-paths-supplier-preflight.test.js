#!/usr/bin/env node
// fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
'use strict';
require('../hooks/tests/isolate-self.js');
// Four review paths refuse an undeclared lane and an unregistered remote base URL
// before the fake engine is invoked, and a declared lane still reaches that engine.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawnSync, spawn } = require('child_process');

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

test('dispatch-anthropic-review.js: --no-exam-lane marks the general review, supplier checks still run', async () => {
  // A repo with no origin remote resolves no lane (laneFromRepo returns ''). Skipping the lane and
  // lane-gate steps for that case is the caller's explicit call — review-supplier-preflight.sh
  // sends it as --no-exam-lane; without the flag the JS checks the unresolvable lane fail-closed.
  // Operator/family still judge the supplier either way.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'an-gen-'));
  const repoDir = path.join(dir, 'laneless');
  fs.mkdirSync(repoDir);
  assert.equal(spawnSync('git', ['init', '-q', repoDir], { timeout: 10000 }).status, 0);
  const diff = path.join(repoDir, 'd.diff');
  fs.writeFileSync(diff, 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-x\n+y\n');
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ content: [{ type: 'text', text: 'VERDICT: SHIP-AS-IS\nno findings.' }], stop_reason: 'end_turn' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const script = path.join(REPO, 'scripts/dispatch-anthropic-review.js');
  // A registered, non-restricted endpoint name on a fake https host: judged non-local (so the
  // lane-gate step really runs), never resolves (.invalid), no network.
  const fakeHttps = 'https://supplier-preflight-fake.invalid/anthropic';
  const run = (extra) => spawnSync(process.execPath, [script, '--diff-file', diff, '--timeout-ms', '5000', ...extra], {
    encoding: 'utf8', cwd: repoDir, env: sandboxEnv({ ANTHROPIC_COMPATIBLE_AUTH_TOKEN: 'test-token' }), timeout: 30000,
  });
  try {
    // No --lane and no AUTOPILOT_REVIEW_LANE, caller-confirmed general review: past preflight
    // into the request stage.
    const general = run(['--model', 'grok-4', '--no-exam-lane', '--endpoint', 'openrouter', '--base-url', fakeHttps]);
    assert.notEqual(general.status, 3, general.stdout + general.stderr);
    const g = JSON.parse(general.stdout);
    assert.equal(g.status, 'no_verdict', general.stdout);
    assert.match(g.error, /request failed/);

    // skipLane skips only the lane steps: the supplier checks still refuse an unregistered
    // endpoint (operator step) and an unknown model (family step) in the very same setup.
    const badOperator = run(['--model', 'grok-4', '--no-exam-lane', '--endpoint', 'not-registered-supplier', '--base-url', fakeHttps]);
    assert.equal(badOperator.status, 3, badOperator.stdout + badOperator.stderr);
    assert.equal(JSON.parse(badOperator.stdout).step, 'operator');
    const badFamily = run(['--model', 'not-a-known-family-model', '--no-exam-lane', '--endpoint', 'openrouter', '--base-url', fakeHttps]);
    assert.equal(badFamily.status, 3, badFamily.stdout + badFamily.stderr);
    assert.equal(JSON.parse(badFamily.stdout).step, 'family');

    // A lane that IS given (here unregistered) keeps the full check, refusal unchanged.
    const badLane = run(['--model', 'grok-4', '--endpoint', 'openrouter', '--base-url', fakeHttps, '--lane', 'not-a-declared-lane']);
    assert.equal(badLane.status, 3, badLane.stdout + badLane.stderr);
    const b = JSON.parse(badLane.stdout);
    assert.equal(b.reason, 'supplier_preflight');
    assert.equal(b.step, 'lane-gate');
    assert.match(b.error, /private lane "not-a-declared-lane" refused endpoint openrouter/);

    // The general review reaches a served endpoint: loopback server, no --endpoint.
    const ok = run(['--model', 'grok-4', '--no-exam-lane', '--base-url', `http://127.0.0.1:${port}/anthropic`]);
    assert.notEqual(ok.status, 3, ok.stdout + ok.stderr);
    assert.match(ok.stdout, /"status": "(reviewed|no_verdict)"/);
    if (hits === 0) assert.match(ok.stdout, /request failed/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('dispatch-anthropic-review.js: skipping the exam-lane check needs an explicit --no-exam-lane from the caller', async () => {
  // Regression guard (Fleet-Task 01MAHB15Z5J0B876MW1Z67MVT2): an unresolvable lane used to be
  // inferred as a general review, which silently skipped the lane and lane-gate steps on the
  // authoring path (no shell-side preflight there) and sent private-repo content to a remote
  // supplier. Without the flag the JS must fail closed again, and only --no-exam-lane — set by
  // a caller that ran its own precheck — reopens the skip.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'an-flag-'));
  const repoDir = path.join(dir, 'privrepo');
  fs.mkdirSync(repoDir);
  assert.equal(spawnSync('git', ['init', '-q', repoDir], { timeout: 10000 }).status, 0);
  const diff = path.join(repoDir, 'd.diff');
  fs.writeFileSync(diff, 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-x\n+y\n');
  let hits = 0;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      hits += 1;
      // Echo the framed answer the calling shell expects: the prompt carries the derived
      // BEGIN marker; END shares the same hash on both the review and the author rail.
      let promptText = '';
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        promptText = body.messages[0].content.map((c) => c.text || '').join('\n');
      } catch { /* fall through to the unframed answer */ }
      const beginMatch = promptText.match(/^<<<AUTOPILOT-(REVIEW|AUTHOR)-([0-9a-f]{32})>>>$/m);
      let text = 'VERDICT: SHIP-AS-IS\nno findings.';
      if (beginMatch) {
        const inner = beginMatch[0].includes('AUTHOR')
          ? 'Fixture authored body for the sandbox test.\n'
          : 'VERDICT: SHIP-AS-IS\nFINDINGS: none\nNO-FINDING-PROOF: checked=review brief surfaces; evidence=fixture verify output recorded in this run; conclusion=all must-fix candidates cleared for this change\n';
        text = `${beginMatch[0]}\n${inner}<<<AUTOPILOT-END-${beginMatch[2]}>>>\n`;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ content: [{ type: 'text', text }], stop_reason: 'end_turn' }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const script = path.join(REPO, 'scripts/dispatch-anthropic-review.js');
  // The fake https host is judged remote, so the lane-gate step really runs; the fixture operator
  // row registers that host so the refusal lands on the lane-gate step (the one the flag skips),
  // not the operator step. No request ever reaches the network (.invalid never resolves).
  const operators = path.join(dir, 'operators.json');
  fs.writeFileSync(operators, JSON.stringify({
    operators: [{
      operator: 'preflight-fixture', restricted: false, endpoints: ['openrouter'],
      host_suffixes: ['supplier-preflight-fake.invalid'], model_patterns: [],
    }],
  }));
  const fakeHttps = 'https://supplier-preflight-fake.invalid/anthropic';
  const env = sandboxEnv({
    ANTHROPIC_COMPATIBLE_AUTH_TOKEN: 'test-token',
    AUTOPILOT_CLOUD_OPERATORS_PATH: operators,
  });
  const runJs = (extra) => spawnSync(process.execPath, [script, '--model', 'glm-5.3', '--diff-file', diff, '--timeout-ms', '5000', ...extra], {
    encoding: 'utf8', cwd: repoDir, env, timeout: 30000,
  });
  // Async spawn for the runs that must reach the in-test server: a sync spawn blocks this
  // process's event loop, the loopback server could never accept, and every request would
  // time out before it was served.
  const runAsync = (args, opts) => new Promise((resolve) => {
    const child = spawn('bash', args, { encoding: 'utf8', timeout: 90000, ...opts });
    let out = '';
    let errTxt = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { errTxt += d; });
    child.on('close', (code) => resolve({ status: code, stdout: out, stderr: errTxt }));
  });
  try {
    // (b) Direct JS run, no flag and no lane: blocked again at the lane-gate, 0 requests.
    const direct = runJs(['--endpoint', 'openrouter', '--base-url', fakeHttps]);
    assert.equal(direct.status, 3, direct.stdout + direct.stderr);
    const dj = JSON.parse(direct.stdout);
    assert.equal(dj.reason, 'supplier_preflight');
    assert.equal(dj.step, 'lane-gate');
    assert.match(dj.error, /private lane/);

    // (d) Flag plus a lane: --lane wins, the full check runs, an undeclared lane is blocked.
    const both = runJs(['--no-exam-lane', '--lane', 'not-a-declared-lane', '--endpoint', 'openrouter', '--base-url', fakeHttps]);
    assert.equal(both.status, 3, both.stdout + both.stderr);
    assert.equal(JSON.parse(both.stdout).step, 'lane-gate');
    assert.equal(hits, 0);

    // (c) The review script with no resolvable lane forwards --no-exam-lane. The endpoint is a
    // remote fake host (judged non-local), so the JS lane-gate step really runs: the raw record
    // must show the request leaving — it fails on the unresolvable .invalid host — and no
    // lane-gate refusal. The JS writes that record only after its preflight passes, so if the
    // shell stopped sending the flag, the fail-closed lane-gate refusal leaves no raw log at all
    // and this case goes red.
    const jsLogDirsBefore = new Set(fs.readdirSync(HOME).filter((d) => d.startsWith('dispatch-anthropic-review-')));
    const review = await runAsync([
      path.join(REPO, 'scripts/dispatch-review.sh'),
      '--runner', 'anthropic-compatible', '--model', 'glm-5.3', '--diff-file', diff,
      '--timeout', '5s', '--effort', 'low', '--endpoint', 'openrouter',
    ], {
      cwd: repoDir, env: sandboxEnv({
        ANTHROPIC_COMPATIBLE_BASE_URL: fakeHttps,
        ANTHROPIC_COMPATIBLE_AUTH_TOKEN: 'test-token',
        AUTOPILOT_CLOUD_OPERATORS_PATH: operators,
      }),
    });
    assert.match(review.stdout, /"status": "no_verdict"/, review.stdout + review.stderr);
    const jsLogDirs = fs.readdirSync(HOME)
      .filter((d) => d.startsWith('dispatch-anthropic-review-') && !jsLogDirsBefore.has(d));
    assert.equal(jsLogDirs.length, 1, review.stdout + review.stderr);
    const reviewRaw = fs.readFileSync(path.join(HOME, jsLogDirs[0], 'raw.log'), 'utf8');
    assert.match(reviewRaw, /request failed/, reviewRaw);
    assert.doesNotMatch(reviewRaw, /lane-gate/, reviewRaw);

    // (c2) The local-endpoint path the old (c) guarded: against a served loopback endpoint the
    // shell transport still ends in a reviewed verdict, exactly once. The lane-gate step is
    // skipped for local addresses, so this case alone does not pin the flag forwarding — (c) does.
    const reviewLocal = await runAsync([
      path.join(REPO, 'scripts/dispatch-review.sh'),
      '--runner', 'anthropic-compatible', '--model', 'grok-4', '--diff-file', diff,
      '--timeout', '5s', '--effort', 'low',
    ], {
      cwd: repoDir, env: sandboxEnv({
        ANTHROPIC_COMPATIBLE_BASE_URL: `http://127.0.0.1:${port}/anthropic`,
        ANTHROPIC_COMPATIBLE_AUTH_TOKEN: 'test-token',
      }),
    });
    assert.equal(reviewLocal.status, 0, reviewLocal.stdout + reviewLocal.stderr);
    assert.match(reviewLocal.stdout, /"status": "reviewed"/, reviewLocal.stdout);
    assert.equal(hits, 1, reviewLocal.stdout + reviewLocal.stderr);

    // (a) The author script (no shell-side preflight, no flag): the unresolvable lane is
    // refused again — non-zero exit, no request leaves the process. --endpoint openrouter
    // (resolved from env) lets the author's own CN gate pass so the block lands on the
    // JS's lane-gate, the step the flag would have skipped.
    const prompt = path.join(repoDir, 'p.md');
    fs.writeFileSync(prompt, 'Write one line of text.\n');
    const author = spawnSync('bash', [
      path.join(REPO, 'scripts/dispatch-author.sh'),
      '--runner', 'anthropic-compatible', '--model', 'glm-5.3', '--prompt-file', prompt,
      '--endpoint', 'openrouter', '--timeout', '5s',
    ], {
      encoding: 'utf8', cwd: repoDir, env: sandboxEnv({
        ANTHROPIC_COMPATIBLE_AUTH_TOKEN: 'test-token',
        AUTOPILOT_CLOUD_OPERATORS_PATH: operators,
        AUTOPILOT_ENDPOINT_OPENROUTER_URL: fakeHttps,
        AUTOPILOT_ENDPOINT_OPENROUTER_TOKEN: 'test-token',
      }), timeout: 90000,
    });
    assert.notEqual(author.status, 0, author.stdout + author.stderr);
    assert.equal(hits, 1, `author refusal must not add requests: ${author.stdout} ${author.stderr}`);
    const authorResult = JSON.parse(author.stdout);
    assert.match(String(authorResult.raw_log || ''), /\S/, author.stdout);
    const authorRaw = fs.readFileSync(authorResult.raw_log, 'utf8');
    assert.match(authorRaw, /supplier_preflight/, authorRaw);
    assert.match(authorRaw, /lane-gate/, authorRaw);

    // (e) A repo that names a lane keeps the authoring path working, unchanged: the lane is
    // given, so the flag is irrelevant and the request goes out exactly once.
    const { laneFromRepo } = require('./lib/data-class-policy');
    assert.ok(laneFromRepo(REPO), 'this checkout must infer a lane');
    const authorPublic = await runAsync([
      path.join(REPO, 'scripts/dispatch-author.sh'),
      '--runner', 'anthropic-compatible', '--model', 'grok-4', '--prompt-file', prompt,
      '--timeout', '5s',
    ], {
      cwd: REPO, env: sandboxEnv({
        ANTHROPIC_COMPATIBLE_BASE_URL: `http://127.0.0.1:${port}/anthropic`,
        ANTHROPIC_COMPATIBLE_AUTH_TOKEN: 'test-token',
      }),
    });
    assert.equal(authorPublic.status, 0, authorPublic.stdout + authorPublic.stderr);
    assert.equal(JSON.parse(authorPublic.stdout).status, 'authored', authorPublic.stdout);
    assert.equal(hits, 2, authorPublic.stdout + authorPublic.stderr);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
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
