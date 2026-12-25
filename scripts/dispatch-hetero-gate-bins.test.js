'use strict';
require('./lib/test-git-env'); // drop ambient GIT_DIR & co so the fixture repo cannot write into the launching repo
// node --test scripts/dispatch-hetero-gate-bins.test.js
//
// depth0-H (a): dispatch-hetero.sh's additive `sandbox_gate_bins` result field.
// The rail resolves the tip-verify / repo-gate executables (node, git, bash, timeout +
// the scripts/ gate entry points) against the PATH the sandboxed worker runs with and
// reports each as an absolute path or "missing". This test lifts the two functions
// verbatim out of the rail (both shipped copies) and drives them with a controlled
// PATH — including the negative control: a PATH without node must report "missing".

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const SCRIPTS = [
  'scripts/dispatch-hetero.sh',
  'platforms/codex/plugin/scripts/dispatch-hetero.sh',
];

const dirs = [];
function mk(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `dispatch-hetero-gate-bins-${prefix}`)));
  dirs.push(dir);
  return dir;
}
test.after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

function lift(scriptRel, pattern) {
  const source = fs.readFileSync(path.join(__dirname, '..', scriptRel), 'utf8');
  const m = source.match(pattern);
  assert.ok(m, `${scriptRel}: function not found: ${pattern}`);
  return m[0];
}

// Absolute path of a binary under the test's own PATH (empty when absent).
function which(name) {
  const r = cp.spawnSync('bash', ['-c', `command -v ${name} || true`], {
    encoding: 'utf8',
    env: { ...process.env },
  });
  return (r.stdout || '').trim();
}

// Finding [gate-harness-path]: the resolver harness must NOT launch bash through the PATH
// under test — the controlled-PATH fixtures plant a dispatcher-side bash decoy (and the
// empty-PATH fixture has no bash at all). Resolve the harness interpreter through the
// ORIGINAL PATH once and invoke it by absolute path.
const REAL_BASH = (() => {
  const r = cp.spawnSync('bash', ['-c', 'command -v bash'], {
    encoding: 'utf8',
    env: { ...process.env },
  });
  const p = (r.stdout || '').trim();
  if (!p) throw new Error('test environment cannot resolve bash on the original PATH');
  return p;
})();

// Run the lifted functions in a bare bash with SELF_DIR pointed at a fixture scripts/
// dir; the PATH string is passed as an argument, so the resolver is fully controlled.
// The harness lifts _gb_abs_path too (finding [gate-bin-realpath]: the resolver absolutizes
// lexically, without realpath — the lifted set must carry it or the harness breaks).
function runResolver({ abs, esc, fn, binDir, entries, workerCwd, spawnCwd }) {
  const self = path.join(mk('gatebins-self-'), 'scripts');
  fs.mkdirSync(self, { recursive: true });
  for (const name of entries) fs.writeFileSync(path.join(self, name), `# fixture ${name}\n`, { encoding: 'utf8', mode: 0o755 });
  const harness = `set -u
SELF_DIR="${self}"
${abs}
${esc}
${fn}
sandbox_gate_bins_json "$1" "$2"
`;
  const r = cp.spawnSync(REAL_BASH, ['-c', harness, 'bash', binDir, workerCwd || ''], {
    encoding: 'utf8',
    cwd: spawnCwd || undefined,
    env: { ...process.env, PATH: binDir },
  });
  assert.equal(r.status, 0, `resolver harness failed:\n${r.stderr}`);
  const out = (r.stdout || '').trim();
  assert.ok(out.startsWith('{') && out.endsWith('}'), `not a JSON object: ${out}`);
  return JSON.parse(out);
}

const ENTRY_POINTS = [
  'affected-suites.js',
  'completeness-scan.sh',
  'check-redispatch-prompt.sh',
  'check-phase-review-receipt.js',
  'check-unmerged-ship.js',
];

for (const script of SCRIPTS) {
  test(`${script}: sandbox_gate_bins resolves node/git on a populated PATH`, () => {
    for (const name of ['node', 'git', 'bash', 'timeout']) {
      assert.ok(which(name), `test environment must have ${name} on PATH (got: ${which(name)})`);
    }
    const binDir = process.env.PATH;
    const bins = runResolver({
      abs: lift(script, /_gb_abs_path\(\) \{[\s\S]*?\n\}/),
      esc: lift(script, /_gb_json_escape\(\) \{[\s\S]*?\n\}/),
      fn: lift(script, /sandbox_gate_bins_json\(\) \{[\s\S]*?\n\}/),
      binDir,
      entries: ENTRY_POINTS,
    });
    for (const name of ['node', 'git', 'bash', 'timeout']) {
      assert.ok(
        typeof bins[name] === 'string' && bins[name].startsWith('/'),
        `${name} must resolve to an absolute path, got ${JSON.stringify(bins[name])}`,
      );
      assert.notEqual(bins[name], 'missing', `${name} unexpectedly missing`);
    }
    for (const name of ENTRY_POINTS) {
      assert.ok(
        typeof bins[name] === 'string' && bins[name].startsWith('/') && bins[name].endsWith(`/${name}`),
        `gate entry point ${name} must resolve under $SELF_DIR, got ${JSON.stringify(bins[name])}`,
      );
    }
  });

  test(`${script}: negative control — a PATH without node reports "missing" for node`, () => {
    // Build a PATH dir holding everything EXCEPT node.
    const binDir = mk('gatebins-neg-');
    for (const name of ['git', 'bash', 'timeout']) {
      const target = which(name);
      assert.ok(target, `test environment must have ${name} on PATH`);
      fs.symlinkSync(target, path.join(binDir, name));
    }
    const bins = runResolver({
      abs: lift(script, /_gb_abs_path\(\) \{[\s\S]*?\n\}/),
      esc: lift(script, /_gb_json_escape\(\) \{[\s\S]*?\n\}/),
      fn: lift(script, /sandbox_gate_bins_json\(\) \{[\s\S]*?\n\}/),
      binDir,
      entries: ENTRY_POINTS,
    });
    assert.equal(bins.node, 'missing', `node must be "missing" without a PATH entry: ${JSON.stringify(bins)}`);
    // The siblings still resolve through the same controlled PATH.
    for (const name of ['git', 'bash', 'timeout']) {
      assert.ok(bins[name].startsWith(`${binDir}/`), `${name} must resolve inside the controlled PATH: ${JSON.stringify(bins[name])}`);
    }
  });

  test(`${script}: the lifted resolver does NOT need realpath on the PATH under test (gate-bin-realpath)`, () => {
    // Negative control for finding [gate-bin-realpath]: a controlled PATH holding ONLY the
    // four gate bins (no realpath binary anywhere on it). The resolver must still report all
    // four as absolute paths — it absolutizes lexically, never by invoking realpath, and
    // KEEPS the matched symlink exactly as the fixture PATH named it (no dereference).
    const binDir = mk('gatebins-noreal-');
    for (const name of ['node', 'git', 'bash', 'timeout']) {
      const target = which(name);
      assert.ok(target, `test environment must have ${name} on PATH`);
      fs.symlinkSync(target, path.join(binDir, name));
    }
    const bins = runResolver({
      abs: lift(script, /_gb_abs_path\(\) \{[\s\S]*?\n\}/),
      esc: lift(script, /_gb_json_escape\(\) \{[\s\S]*?\n\}/),
      fn: lift(script, /sandbox_gate_bins_json\(\) \{[\s\S]*?\n\}/),
      binDir,
      entries: ENTRY_POINTS,
    });
    for (const name of ['node', 'git', 'bash', 'timeout']) {
      assert.equal(bins[name], path.join(binDir, name),
        `${name} must resolve to the symlink the fixture PATH named (no realpath dependency, no dereference), got ${JSON.stringify(bins[name])}`);
    }
  });

  test(`${script}: relative and empty PATH components resolve against the worker cwd as absolute paths`, () => {
    const worker = mk('gatebins-worker-');
    const dispatcher = mk('gatebins-disp-');
    const workerBin = path.join(worker, 'bin');
    const dispBin = path.join(dispatcher, 'bin');
    fs.mkdirSync(workerBin, { recursive: true });
    fs.mkdirSync(dispBin, { recursive: true });
    for (const name of ['node', 'git', 'bash', 'timeout']) {
      const target = which(name);
      assert.ok(target, `test environment must have ${name} on PATH`);
      fs.symlinkSync(target, path.join(workerBin, name));
      // Dispatcher-cwd decoys: resolving ./bin against the dispatcher would pick these.
      fs.writeFileSync(path.join(dispBin, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    }
    const bins = runResolver({
      abs: lift(script, /_gb_abs_path\(\) \{[\s\S]*?\n\}/),
      esc: lift(script, /_gb_json_escape\(\) \{[\s\S]*?\n\}/),
      fn: lift(script, /sandbox_gate_bins_json\(\) \{[\s\S]*?\n\}/),
      binDir: './bin',
      workerCwd: worker,
      spawnCwd: dispatcher,
      entries: ENTRY_POINTS,
    });
    for (const name of ['node', 'git', 'bash', 'timeout']) {
      assert.ok(bins[name].startsWith('/'), `${name} must be absolute, got ${JSON.stringify(bins[name])}`);
      assert.ok(
        bins[name].startsWith(`${workerBin}/`) || bins[name] === path.join(workerBin, name),
        `${name} must resolve under the worker cwd, got ${JSON.stringify(bins[name])}`,
      );
    }
    const emptyBins = runResolver({
      abs: lift(script, /_gb_abs_path\(\) \{[\s\S]*?\n\}/),
      esc: lift(script, /_gb_json_escape\(\) \{[\s\S]*?\n\}/),
      fn: lift(script, /sandbox_gate_bins_json\(\) \{[\s\S]*?\n\}/),
      binDir: '',
      workerCwd: workerBin,
      spawnCwd: dispatcher,
      entries: ENTRY_POINTS,
    });
    for (const name of ['node', 'git', 'bash', 'timeout']) {
      assert.ok(emptyBins[name].startsWith('/'), `${name} empty-PATH component must be absolute, got ${JSON.stringify(emptyBins[name])}`);
      assert.ok(
        emptyBins[name].startsWith(`${workerBin}/`),
        `${name} empty PATH component must resolve against the worker cwd, got ${JSON.stringify(emptyBins[name])}`,
      );
    }
  });

  test(`${script}: missing-node fallback still emits valid JSON when a path carries 0x1B`, () => {
    const binDir = mk('gatebins-nonode-');
    for (const name of ['git', 'bash', 'timeout']) {
      const target = which(name);
      assert.ok(target, `test environment must have ${name} on PATH`);
      fs.symlinkSync(target, path.join(binDir, name));
    }
    const esc = lift(script, /_gb_json_escape\(\) \{[\s\S]*?\n\}/);
    const raw = `${binDir}/git\u001bpath`;
    const r = cp.spawnSync(REAL_BASH, ['-c', `${esc}\n_gb_json_escape "$1"`, 'bash', raw], {
      encoding: 'utf8',
      env: { PATH: binDir, LC_ALL: 'C', AUTOPILOT_ACCOUNTS_DIR: path.join(binDir, 'no-accounts') },
    });
    assert.equal(r.status, 0, `escape harness failed:\n${r.stderr}`);
    const escaped = r.stdout || '';
    assert.equal(escaped.includes('\u001b'), false, `raw ESC must not survive: ${JSON.stringify(escaped)}`);
    assert.match(escaped, /\\u001b/);
    const parsed = JSON.parse(`{"p":"${escaped}"}`);
    assert.equal(parsed.p, raw);
  });
}

test('a fake runner: the emitted result JSON parses and carries sandbox_gate_bins (both copies)', { timeout: 60000 }, () => {
  for (const script of SCRIPTS) {
    const rail = path.join(__dirname, '..', script);
    const dir = mk('gatebins-run-');
    const repo = path.join(dir, 'repo');
    const home = path.join(dir, 'home');
    const tmp = path.join(dir, 'tmp');
    const bin = path.join(dir, 'bin');
    const runsDir = path.join(dir, 'runs');
    const capDir = path.join(dir, 'cap');
    for (const d of [repo, home, tmp, bin, runsDir, capDir]) fs.mkdirSync(d, { recursive: true });
    const fakeStatfs = path.join(dir, 'fake-statfs.json');
    fs.writeFileSync(fakeStatfs, JSON.stringify({ free_pct: 80 }), 'utf8');
    git(repo, ['init', '-q', '-b', 'develop']);
    git(repo, ['config', 'user.name', 'gatebins-test']);
    git(repo, ['config', 'user.email', 't@t']);
    fs.writeFileSync(path.join(repo, 'README.md'), 'base\n');
    git(repo, ['add', 'README.md']);
    git(repo, ['commit', '-q', '-m', 'base']);
    const prompt = path.join(dir, 'prompt.txt');
    fs.writeFileSync(prompt, 'noop fixture\n');
    const fakeGrok = path.join(bin, 'grok');
    fs.writeFileSync(fakeGrok, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const env = {
      ...process.env,
      HOME: home,
      TMPDIR: tmp,
      // Sandbox HOME under /tmp (or /fast/*/tmp) makes resolve-repo-placement refuse the
      // default /fast/<user> parent; "off" keeps placement inside the fixture repo.
      AUTOPILOT_FAST_ROOT: 'off',
      AUTOPILOT_ACCOUNTS_DIR: path.join(dir, 'no-accounts'),
      AUTOPILOT_DISK_GUARD_FAKE_STATFS: fakeStatfs,
      AUTOPILOT_STRIKE_WRITER: 'off',
      ENGINE_CAPABILITY_DIR: capDir,
      AUTOPILOT_TEST_CN_GATE_OFF: '1',
      AUTOPILOT_NONCLAUDE_HOME_DENY: '0',
      DISPATCH_QUIET: '1',
      AUTOPILOT_DISPATCH_ROLE: 'probe-gatebins-fixture',
      DISPATCH_DETACH: '0', // inline: the result JSON lands on this stdout
      AUTOPILOT_GROK_EFFORT_PROBE: '0',
      AUTOPILOT_DISPATCH_USAGE: 'off',
      AUTOPILOT_RUNNER_HOME_FALLBACK: 'off',
      AUTOPILOT_EMPTY_GRACE_MS: '200',
      AUTOPILOT_SETTLE_MS: '200',
      AUTOPILOT_STABLE_POLLS: '1',
      AUTOPILOT_DISPATCH_RUNS_DIR: runsDir,
      AUTOPILOT_OUTBOUND_SCAN_ALLOW: path.join(dir, 'no-allow'),
      PATH: bin + path.delimiter + (process.env.PATH || ''),
    };
    for (const key of [
      'AUTOPILOT_PARENT_RUN_ID', 'AUTOPILOT_ROOT_RUN_ID', 'AUTOPILOT_WORKTREE_ROOT_RUN_ID',
      'AUTOPILOT_PARENT_SESSION_ID', 'AUTOPILOT_DISPATCH_DEPTH', 'AUTOPILOT_MISSION_ROOT_RUN_ID',
      'ENGINE_CAPABILITY_FILE', 'AUTOPILOT_RESUME_COUNT', 'AUTOPILOT_RESUMED_FROM_RUN',
      'AUTOPILOT_RESUME_REDISPATCH', 'LOCAL_BUSY_REDISPATCH', 'AUTOPILOT_HETERO_FELL_BACK',
    ]) delete env[key];
    env.FLEET_ADDRESS = 'testns/build/lane--claude';
    const r = cp.spawnSync('bash', [
      rail,
      '--runner', 'grok', '--pin-reason', 'test fixture', '--model', 'grok-4.5',
      '--prompt-file', prompt, '--branch', 'feat/gatebins-fixture', '--effort', 'low',
      '--timeout', '120s', '--idle-timeout', '4s', '--commit-quiet-secs', '0',
      '--context-window', 'off', '--scaffold-tier', 'off', '--skill-mode', 'off', '--no-verify-tip', '--no-verify-reason', 'test-stub-scores-own-output',
    ], { cwd: repo, env, encoding: 'utf8', timeout: 55000 });
    const combined = `${r.stdout || ''}\n${r.stderr || ''}`;
    const results = [];
    for (const line of (r.stdout || '').trim().split('\n')) {
      if (!line.trim().startsWith('{')) continue;
      try {
        const o = JSON.parse(line);
        if (o && typeof o === 'object' && typeof o.status === 'string') results.push(o);
      } catch { /* not a result line */ }
    }
    assert.ok(results.length >= 1, `${script}: no result JSON emitted\n${combined}`);
    const last = results[results.length - 1];
    // The field rides the main result builder UNCONDITIONALLY (emit's gate_bins_fields),
    // independent of sandbox mode — a precondition/refusal result carries it too.
    const bins = last.sandbox_gate_bins;
    assert.ok(bins && typeof bins === 'object' && !Array.isArray(bins),
      `${script}: sandbox_gate_bins must be a JSON object, got ${JSON.stringify(bins)}\n${combined}`);
    for (const name of ['node', 'git', 'bash', 'timeout']) {
      assert.ok(typeof bins[name] === 'string' && bins[name].startsWith('/'),
        `${script}: ${name} must resolve to an absolute path, got ${JSON.stringify(bins[name])}`);
    }
    for (const name of ENTRY_POINTS) {
      assert.ok(typeof bins[name] === 'string',
        `${script}: gate entry point ${name} must be reported (path or "missing"), got ${JSON.stringify(bins[name])}`);
    }
  }
});

function git(cwd, args) {
  const r = cp.spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env } });
  assert.strictEqual(r.status, 0, `git ${args.join(' ')} failed:\n${r.stderr}`);
}
