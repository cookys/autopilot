'use strict';
process.env.AUTOPILOT_GATE_ASSUME_BLOCK = '1';

// Tests never write the real state dir: the decision log is off unless a test sets its own path.
process.env.AUTOPILOT_HOOK_LOG = 'off';  // force off: never inherit a caller's real log path; tests that need one pass it via envExtra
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
    // The rows below used to split into "exempt" (pass without Fleet-Task) and "work
    // dispatch" (denied without one). The PM Console Fleet-Task admission gate
    // (checkPmFleetTask / resolvePmGate) was removed on PM ruling 2026-12-19 (Fleet-Task
    // 01MA7Q5280E081C83MCY7SBA7E; recorded at hooks/dispatch-model-guard.js:423 — the block
    // stats showed it pure cost, 79 blocks). Every worker Role now passes without a Fleet-Task,
    // so the table pins that none of these dispatch shapes is over-blocked, and the surviving
    // Fleet-Task requirement — the executor conditional gate — is asserted below.
    for (const [type, model] of [
      ['web-fetch', 'sonnet'],
      ['claude-code-guide', 'sonnet'],
      ['general-purpose', 'Claude-Haiku-4'],
      ['general-purpose', 'sonnet'],
      ['autopilot:reviewer', 'sonnet'],
    ]) {
      const payload = { tool_name: 'Agent', cwd: fx.pmRepo, tool_input: { subagent_type: type, model, prompt: `Engine: ${model}\nRole: reviewer\nDo work.` } };
      const res = runGuard(path.join(__dirname, 'dispatch-model-guard.js'), payload, { ...fx, envExtra: { AUTOPILOT_MECHANICAL_REROUTE: 'off' } });
      assert.equal(res.status, 0, type);
      assert.ok(!res.stdout.includes('"permissionDecision":"deny"'), `${type}: expected pass, got denial: ${res.stdout}`);
    }
    // Surviving Fleet-Task discipline: Role: executor without a valid brief (exactly one valid
    // Fleet-Task, one Lane, the no-repo-edit line, a registered go approval) is denied.
    const execPayload = { tool_name: 'Agent', cwd: fx.pmRepo, tool_input: { subagent_type: 'general-purpose', model: 'sonnet', prompt: 'Engine: sonnet\nRole: executor\nDo work.' } };
    const exec = runGuard(path.join(__dirname, 'dispatch-model-guard.js'), execPayload, { ...fx, envExtra: { AUTOPILOT_MECHANICAL_REROUTE: 'off' } });
    assert.equal(exec.status, 0, `executor denial rides exit 0 (${exec.stderr})`);
    assert.ok(exec.stdout.includes('"permissionDecision":"deny"'), `expected executor denial, got: ${exec.stdout}`);
    assert.ok(exec.stdout.includes('exactly one valid Fleet-Task'), `executor denial must name the missing Fleet-Task, got: ${exec.stdout}`);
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
    // The ptt-p4b (8ae92c425) era rule "the Fleet-Task gate applies to every seat, not only the
    // PM console" is over: the admission gate was removed on PM ruling 2026-12-19 (Fleet-Task
    // 01MA7Q5280E081C83MCY7SBA7E; hooks/dispatch-model-guard.js:423). The loop now pins that no
    // seat — PM fleet address or not — is denied for a missing Fleet-Task on a worker Role brief.
    for (const address of ['x/y/pm--claude', 'x/y/autopilot--claude']) {
      const res = runGuard(path.join(__dirname, 'dispatch-model-guard.js'), payload, { ...fx, envExtra: { FLEET_ADDRESS: address, AUTOPILOT_FLEET_ADDRESS: '', CLAUDE_CODE_SESSION_ID: '', AUTOPILOT_MECHANICAL_REROUTE: 'off' } });
      assert.equal(res.status, 0, `${address}: guard exit 0 (${res.stderr})`);
      assert.ok(!res.stdout.includes('"permissionDecision":"deny"'), `${address}: expected pass, got denial: ${res.stdout}`);
    }
    // The undetermined-seat warning this section used to assert ("pm-console: cannot determine
    // PM seat ...") does not exist in the product: the string is nowhere in hooks/ or the codex
    // mirror, no CHANGELOG/plan records it, and the seat-admission machinery around it was
    // removed on PM ruling 2026-12-19 (Fleet-Task 01MA7Q5280E081C83MCY7SBA7E;
    // hooks/dispatch-model-guard.js:423). The shared-core guard is off-limits for product edits
    // in this ticket, so the section pins the current contract: an undetermined seat allows the
    // run (exit 0) and prints no seat warning. Whether the warning should have survived is a
    // product question — recorded as a defect observation in the ticket notes, not papered
    // over here.
    const seatWarn = 'pm-console: cannot determine PM seat (no console.json mode, no fleet address)';
    const warned = runGuard(
      path.join(__dirname, 'dispatch-model-guard.js'),
      { tool_name: 'Agent', cwd: fx.childRepoDir, tool_input: { model: 'sonnet', prompt: 'Engine: sonnet\nRole: reviewer\nDo work.' } },
      { ...fx, envExtra: { FLEET_ADDRESS: '', AUTOPILOT_FLEET_ADDRESS: '', CLAUDE_CODE_SESSION_ID: '' } },
    );
    assert.equal(warned.status, 0, `guard exit 0 (${warned.stderr})`);
    assert.ok(!warned.stderr.includes(seatWarn), `no undetermined-seat warning on an undetermined seat, got: ${warned.stderr}`);
  } finally { fx.cleanup(); }
});
