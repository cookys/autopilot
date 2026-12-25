'use strict';
process.env.AUTOPILOT_GATE_ASSUME_BLOCK = '1';

// Tests never write the real state dir: the decision log is off unless a test sets its own path.
process.env.AUTOPILOT_HOOK_LOG = process.env.AUTOPILOT_HOOK_LOG || 'off';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { isPmConsole, pmConsoleStatus } = require('./_shared/pm-console.js');
function mkPmFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-guard-test-'));
  const home = path.join(root, 'home');
  const pmRepo = path.join(root, 'pm-ws');
  const pmSub = path.join(pmRepo, 'packages', 'sub');
  const childRepoDir = path.join(pmRepo, 'child-dir');
  const childRepoFile = path.join(pmRepo, 'child-file');
  const nonProgramRepo = path.join(root, 'tui-ws');
  const noGitDir = path.join(root, 'plain-dir');

  fs.mkdirSync(path.join(home, '.autopilot'), { recursive: true });
  fs.mkdirSync(path.join(pmRepo, '.git'), { recursive: true });
  fs.writeFileSync(path.join(pmRepo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.mkdirSync(path.join(pmRepo, '.claude'), { recursive: true });
  fs.writeFileSync(
    path.join(pmRepo, '.claude', 'console.json'),
    JSON.stringify({ schema: 'autopilot.console/1', mode: 'program' }),
  );
  fs.mkdirSync(pmSub, { recursive: true });

  fs.mkdirSync(path.join(childRepoDir, '.git'), { recursive: true });
  fs.writeFileSync(path.join(childRepoDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');

  fs.mkdirSync(childRepoFile, { recursive: true });
  fs.writeFileSync(path.join(childRepoFile, '.git'), 'gitdir: ../pm-ws/.git/worktrees/child\n');

  fs.mkdirSync(path.join(nonProgramRepo, '.git'), { recursive: true });
  fs.writeFileSync(path.join(nonProgramRepo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.mkdirSync(path.join(nonProgramRepo, '.claude'), { recursive: true });
  fs.writeFileSync(
    path.join(nonProgramRepo, '.claude', 'console.json'),
    JSON.stringify({ schema: 'autopilot.console/1', mode: 'tui' }),
  );

  fs.mkdirSync(noGitDir, { recursive: true });
  const cfgPath = path.join(home, '.autopilot', 'config.json');
  fs.writeFileSync(cfgPath, '{}\n');

  return {
    root,
    home,
    cfgPath,
    pmRepo,
    pmSub,
    childRepoDir,
    childRepoFile,
    nonProgramRepo,
    noGitDir,
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

function runGuard(guardScript, payload, { home, cfgPath, envExtra = {} }) {
  const env = {
    ...process.env,
    HOME: home,
    AUTOPILOT_CONFIG_FILE: cfgPath,
    ...envExtra,
  };
  // The suite asserts the missing-Fleet-Task denial: never inherit the caller's task id or parent-run exemption.
  for (const key of [
    'AUTOPILOT_FLEET_TASK',
    'AUTOPILOT_UPSTREAM_TASK_ID',
    'AUTOPILOT_PARENT_RUN_ID',
    'AUTOPILOT_DISPATCH_ROLE',
    'AUTOPILOT_DISPATCH_MODEL_GUARD_MODE',
    'AUTOPILOT_HOOK_PM_DISPATCH_PLAN_GUARD',
  ]) {
    if (!(key in envExtra)) delete env[key];
  }
  const r = spawnSync(process.execPath, [guardScript], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env,
  });
  return {
    status: r.status,
    stdout: (r.stdout || '').trim(),
    stderr: (r.stderr || '').trim(),
  };
}

test('PM Fleet-Task exemptions and work dispatches', () => {
  const fx = mkPmFixture();
  try {
    for (const [type, model, allowed] of [
      ['web-fetch', 'sonnet', true],
      ['claude-code-guide', 'sonnet', true],
      ['general-purpose', 'Claude-Haiku-4', false],
      ['general-purpose', 'sonnet', false],
      ['autopilot:reviewer', 'sonnet', false],
    ]) {
      const payload = { tool_name: 'Agent', cwd: fx.pmRepo, tool_input: { subagent_type: type, model, prompt: `Engine: ${model}\nRole: reviewer\nDo work.` } };
      const res = runGuard(path.join(__dirname, 'dispatch-model-guard.js'), payload, { ...fx, envExtra: { AUTOPILOT_MECHANICAL_REROUTE: 'off' } });
      assert.equal(res.status, 0, type);
      if (allowed) assert.ok(!res.stdout.includes('Fleet-Task:'), `${type}: expected no Fleet-Task denial`);
      else assert.ok(res.stdout.includes('Fleet-Task:'), `${type}: expected Fleet-Task denial`);
    }
  } finally {
    fx.cleanup();
  }
});

test('pm-console: walks up to first .git and requires autopilot.console/1 + mode program', () => {
  const fx = mkPmFixture();
  try {
    assert.equal(isPmConsole(fx.pmRepo), true);
    assert.equal(isPmConsole(fx.pmSub), true);
    assert.equal(isPmConsole({ cwd: fx.pmSub }), true);
    assert.equal(isPmConsole(fx.childRepoDir), false);
    assert.equal(isPmConsole(fx.childRepoFile), false);
    assert.equal(isPmConsole(fx.nonProgramRepo), false);
    assert.equal(isPmConsole(fx.noGitDir), false);

    // Wrong schema
    fs.writeFileSync(
      path.join(fx.nonProgramRepo, '.claude', 'console.json'),
      JSON.stringify({ schema: 'other/1', mode: 'program' }),
    );
    assert.equal(isPmConsole(fx.nonProgramRepo), false);

    // Corrupt JSON
    fs.writeFileSync(path.join(fx.nonProgramRepo, '.claude', 'console.json'), '{bad');
    assert.equal(isPmConsole(fx.nonProgramRepo), false);
  } finally {
    fx.cleanup();
  }
});

test('pm-console: isPmConsole writes nothing to stderr when seat is undetermined', () => {
  const fx = mkPmFixture();
  const xdg = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-stdio-'));
  const dirs = { undet: fx.noGitDir, pm: fx.pmRepo, nonPm: fx.nonProgramRepo };
  try {
    // Hermetic child: the checks must not inherit the caller's FLEET_ADDRESS /
    // session ids, or "undetermined" flips on a real seat.
    const r = spawnSync(process.execPath, ['-e', `
      const pm = require(process.argv[1]);
      const dirs = JSON.parse(process.argv[2]);
      const out = {};
      for (const [name, dir] of Object.entries(dirs)) {
        out[name] = { isPm: pm.isPmConsole(dir), status: pm.pmConsoleStatus(dir) };
      }
      process.stdout.write(JSON.stringify(out));
    `, path.join(__dirname, '_shared/pm-console.js'), JSON.stringify(dirs)], {
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: fx.home,
        FLEET_ADDRESS: '',
        AUTOPILOT_FLEET_ADDRESS: '',
        CLAUDE_CODE_SESSION_ID: '',
        AUTOPILOT_SESSION_ID: '',
        XDG_RUNTIME_DIR: xdg,
      },
    });
    assert.equal(r.status, 0, `child exit 0 (${r.stderr})`);
    assert.equal(r.stderr, '', `expected silent child, got: ${r.stderr}`);
    const results = JSON.parse(r.stdout);
    assert.equal(results.undet.isPm, false);
    assert.deepEqual(results.undet.status, { pm: false, undetermined: true });
    assert.deepEqual(results.pm.status, { pm: true, undetermined: false });
    assert.deepEqual(results.nonPm.status, { pm: false, undetermined: false });
  } finally {
    fs.rmSync(xdg, { recursive: true, force: true });
    fx.cleanup();
  }
});

test('pm-console fleet address identifies the PM and gates Agent briefs', () => {
  const fx = mkPmFixture();
  try {
    fs.writeFileSync(path.join(fx.nonProgramRepo, '.claude', 'console.json'), JSON.stringify({ schema: 'autopilot.console/1' }));
    const probe = (address, cwd = fx.nonProgramRepo) => spawnSync(process.execPath, ['-e', 'process.stdout.write(String(require(process.argv[1]).isPmConsole(process.argv[2])))', path.join(__dirname, '_shared/pm-console.js'), cwd], {
      encoding: 'utf8', env: { ...process.env, HOME: fx.home, FLEET_ADDRESS: address, AUTOPILOT_FLEET_ADDRESS: '', CLAUDE_CODE_SESSION_ID: '' },
    });
    assert.equal(probe('x/y/pm--claude').stdout, 'true');
    assert.equal(probe('x/y/autopilot--claude').stdout, 'false');
    const missing = probe('', fx.childRepoDir);
    assert.equal(missing.stdout, 'false');
    assert.equal(missing.stderr, '');
    assert.equal(probe('', fx.pmRepo).stdout, 'true');
    const payload = { tool_name: 'Agent', cwd: fx.nonProgramRepo, tool_input: { model: 'sonnet', prompt: 'Engine: sonnet\nRole: reviewer\nDo work.' } };
    // Since ptt-p4b (8ae92c425) the Fleet-Task gate applies to every seat, not only the PM console.
    for (const [address, denied] of [['x/y/pm--claude', true], ['x/y/autopilot--claude', true]]) {
      const res = runGuard(path.join(__dirname, 'dispatch-model-guard.js'), payload, { ...fx, envExtra: { FLEET_ADDRESS: address, AUTOPILOT_FLEET_ADDRESS: '', CLAUDE_CODE_SESSION_ID: '', AUTOPILOT_MECHANICAL_REROUTE: 'off' } });
      assert.equal(res.stdout.includes('Fleet-Task:'), denied, address);
    }
    // The undetermined-seat warning moved from isPmConsole to dispatch-model-guard:
    // one Agent run on an undetermined seat must print it exactly once on stderr.
    const seatWarn = 'pm-console: cannot determine PM seat (no console.json mode, no fleet address)';
    const warned = runGuard(
      path.join(__dirname, 'dispatch-model-guard.js'),
      { tool_name: 'Agent', cwd: fx.childRepoDir, tool_input: { model: 'sonnet', prompt: 'Engine: sonnet\nRole: reviewer\nDo work.' } },
      { ...fx, envExtra: { FLEET_ADDRESS: '', AUTOPILOT_FLEET_ADDRESS: '', CLAUDE_CODE_SESSION_ID: '' } },
    );
    assert.equal(warned.status, 0, `guard exit 0 (${warned.stderr})`);
    assert.equal(warned.stderr.split(seatWarn).length - 1, 1, `expected ${seatWarn} exactly once, got: ${warned.stderr}`);
  } finally { fx.cleanup(); }
});
