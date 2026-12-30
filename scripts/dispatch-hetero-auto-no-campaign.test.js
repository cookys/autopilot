'use strict';
require('./lib/test-git-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const RAIL = path.join(__dirname, 'dispatch-hetero.sh');
const GOVERNANCE_SRC = path.join(__dirname, '..', '.claude', 'owner-kernel-governance.json');
const dirs = [];
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function git(cwd, args, env) {
  const r = cp.spawnSync('git', args, { cwd, encoding: 'utf8', env });
  assert.equal(r.status, 0, `git ${args.join(' ')} failed:\n${r.stderr}`);
}

function fixture() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'auto-no-campaign-')));
  dirs.push(dir);
  const repo = path.join(dir, 'repo');
  const home = path.join(dir, 'home');
  const tmp = path.join(dir, 'tmp');
  const sandboxParent = fs.mkdtempSync(path.join(process.env.HOME || os.homedir(), 'auto-no-campaign-sandbox-'));
  dirs.push(sandboxParent);
  for (const d of [repo, home, tmp]) fs.mkdirSync(d, { recursive: true });
  const env = { ...process.env, HOME: home, TMPDIR: tmp, AUTOPILOT_LOCAL_SANDBOX_PARENT: sandboxParent, GIT_CONFIG_GLOBAL: path.join(__dirname, 'lib', 'test-gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
  git(repo, ['init', '-q', '-b', 'develop'], env);
  git(repo, ['config', 'user.name', 'auto-test'], env);
  git(repo, ['config', 'user.email', 't@t'], env);
  fs.writeFileSync(path.join(repo, 'README.md'), 'base\n');
  git(repo, ['add', 'README.md'], env);
  git(repo, ['commit', '-q', '-m', 'base'], env);
  fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
  fs.copyFileSync(GOVERNANCE_SRC, path.join(repo, '.claude', 'owner-kernel-governance.json'));
  const prompt = path.join(dir, 'prompt.txt');
  fs.writeFileSync(prompt, 'noop fixture\n');
  return { dir, repo, home, tmp, env, prompt };
}

function run(fx, extra, runner = 'local', model = 'qwen4-a3b') {
  return cp.spawnSync('bash', [RAIL, '--runner', runner, '--model', model,
    '--branch', `auto-test-${Math.random().toString(36).slice(2, 10)}`,
    '--prompt-file', fx.prompt, '--repo-root', fx.repo, ...extra],
    { cwd: fx.repo, env: { ...fx.env, AUTOPILOT_NONCLAUDE_HOME_DENY: '0', AUTOPILOT_TEST_CN_GATE_OFF: '1', DISPATCH_QUIET: '1' }, encoding: 'utf8', timeout: 120000 });
}

function lastJson(combined) {
  const lines = String(combined).split('\n').filter((l) => l.trim().startsWith('{'));
  assert.ok(lines.length, `no JSON result line in output:\n${combined}`);
  return JSON.parse(lines[lines.length - 1]);
}

test('ordinary dispatch without campaign flags auto-carries --no-campaign past the Mission enforce gate', () => {
  const fx = fixture();
  const auto = run(fx, []);
  const explicit = run(fx, ['--no-campaign']);
  const autoJson = lastJson(`${auto.stdout || ''}\n${auto.stderr || ''}`);
  const explicitJson = lastJson(`${explicit.stdout || ''}\n${explicit.stderr || ''}`);
  // The auto run must reach exactly the same downstream outcome as an explicit
  // --no-campaign run: identical status and error prove the Mission gate was
  // passed via the auto-fill (an earlier failure would not match).
  assert.equal(autoJson.status, explicitJson.status, `auto status ${autoJson.status} != explicit ${explicitJson.status}`);
  assert.equal(autoJson.error, explicitJson.error, `auto error ${autoJson.error} != explicit ${explicitJson.error}`);
  assert.ok(!String(autoJson.error || '').includes('Mission enforce mode requires'),
    `mission gate must pass via auto --no-campaign: ${autoJson.error}`);
  // The shared downstream outcome must be a failure that only occurs AFTER the
  // mission gate (check_mission_enforcement_gate runs before the local
  // worktree/sandbox-parent resolution and the engine launch), so identical
  // early failures cannot fake the proof.
  assert.ok(/worktree parent|sandbox parent|engine_unavailable|capability_refused|local_implementer_sandbox|quota|runner/.test(String(autoJson.error || ''))
    || autoJson.status === 'committed',
    `expected a post-mission-gate outcome, got: ${autoJson.error}`);
});

test('a lone --campaign-contract flag suppresses the auto-fill and fails as precondition', () => {
  const fx = fixture();
  // codex runner: the local sandbox-parent check (which precedes the campaign
  // readability check) does not apply, so the campaign precondition surfaces.
  const r = run(fx, ['--campaign-contract', path.join(fx.dir, 'does-not-exist.json')], 'codex', 'gpt-6.1-terra');
  const combined = `${r.stdout || ''}\n${r.stderr || ''}`;
  assert.notEqual(r.status, 0, 'campaign flag without its siblings must fail');
  assert.ok(/campaign contract file not readable|required together/.test(combined),
    `expected campaign precondition message:\n${combined}`);
});
