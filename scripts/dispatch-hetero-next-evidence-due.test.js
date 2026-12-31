// node --test scripts/dispatch-hetero-next-evidence-due.test.js
// fast-gate: full-only (end-to-end rail dispatches exceed the 10s fast-gate budget)
'use strict';
require('../hooks/tests/isolate-self.js');
require('./lib/test-git-env');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const SCRIPTS = __dirname;
const REPO_ROOT = path.resolve(SCRIPTS, '..');
const HETERO = path.join(SCRIPTS, 'dispatch-hetero.sh');
const TASK = '01MA1HY7AEYEPF35RGCFV7XERG';
const DUE = '2027-01-02T03:04:05Z';

const dirs = [];
function mk(prefix) {
  const candidates = [process.env.TMPDIR, os.tmpdir(), '/dev/shm'];
  let lastErr;
  for (const base of candidates) {
    if (!base) continue;
    try {
      fs.mkdirSync(base, { recursive: true });
      const dir = fs.realpathSync(fs.mkdtempSync(path.join(base, prefix)));
      dirs.push(dir);
      return dir;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('no writable scratch base');
}
test.after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

function makeWorld(prefix) {
  const root = mk(prefix);
  const repo = path.join(root, 'repo');
  const home = path.join(root, 'home');
  const tmp = path.join(root, 'tmp');
  const bin = path.join(root, 'bin');
  const runs = path.join(root, 'runs');
  const locks = path.join(root, 'locks');
  const worktrees = path.join(root, 'worktrees');
  const sessionMode = path.join(root, 'session-mode');
  const capStore = path.join(root, 'cap-store');
  const livedir = path.join(root, 'livedir');
  const prompt = path.join(root, 'prompt.txt');
  for (const d of [repo, home, tmp, bin, runs, locks, worktrees, sessionMode, capStore, livedir, path.join(home, '.codex')]) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.chmodSync(locks, 0o700);
  fs.writeFileSync(path.join(home, '.codex', 'auth.json'), '{"OPENAI_API_KEY":"fixture"}\n', { mode: 0o600 });
  fs.writeFileSync(prompt, 'Inspect environment only. Do not edit files.\n');

  const env = {
    PATH: bin + path.delimiter + (process.env.PATH || '/usr/bin:/bin'),
    HOME: home,
    LANG: 'C.UTF-8',
    TMPDIR: tmp,
    XDG_RUNTIME_DIR: path.join(root, 'xdg'),
    AUTOPILOT_STATE_DIR: path.join(root, 'state'),
    XDG_CONFIG_HOME: path.join(root, 'xdg-config'),
    XDG_DATA_HOME: path.join(root, 'xdg-data'),
    XDG_CACHE_HOME: path.join(root, 'xdg-cache'),
  };
  for (const d of [env.AUTOPILOT_STATE_DIR, env.XDG_CONFIG_HOME, env.XDG_DATA_HOME, env.XDG_CACHE_HOME, env.XDG_RUNTIME_DIR]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  }
  Object.assign(env, {
    AUTOPILOT_TEST_CN_GATE_OFF: '1',
    AUTOPILOT_FAST_ROOT: 'off',
    AUTOPILOT_DATA_CLASS_LANE_MODE: 'off',
    AUTOPILOT_NONCLAUDE_HOME_DENY: '0',
    AUTOPILOT_DISPATCH_RUNS_DIR: runs,
    AUTOPILOT_TICKET_LOCK_DIR: locks,
    AUTOPILOT_DISPATCH_USAGE: 'off',
    AUTOPILOT_RUNNER_HOME_FALLBACK: 'off',
    AUTOPILOT_GROK_EFFORT_PROBE: '0',
    AUTOPILOT_ENDPOINT_PREPROBE: 'off',
    AUTOPILOT_SESSION_MODE_DIR: sessionMode,
    ENGINE_CAPABILITY_DIR: capStore,
    AUTOPILOT_HUB_BREAKER: '0',
    AUTOPILOT_LIVE_DIR: livedir,
    DISPATCH_QUIET: '1',
    DISPATCH_DETACH: '0',
    AUTOPILOT_SETTLE_MS: '0',
    AUTOPILOT_EMPTY_GRACE_MS: '0',
    AUTOPILOT_STABLE_POLLS: '1',
    AUTOPILOT_CLONE_POOL_CONFIG: path.join(root, 'no-clone-pool.json'),
    AUTOPILOT_DISK_GUARD_FAKE_STATFS: (() => {
      const f = path.join(root, 'disk-guard-fake-statfs.json');
      fs.writeFileSync(f, '{"free_pct":50}\n');
      return f;
    })(),
    GIT_CONFIG_NOSYSTEM: '1',
  });

  const git = (args) => {
    const res = cp.spawnSync('git', args, { cwd: repo, encoding: 'utf8', env });
    assert.strictEqual(res.status, 0, `git ${args.join(' ')}\n${res.stderr || ''}`);
  };
  git(['init', '-q', '-b', 'develop']);
  git(['-c', 'user.name=dned-test', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'base']);
  git(['symbolic-ref', 'refs/remotes/origin/develop', 'refs/heads/develop']);

  fs.writeFileSync(path.join(bin, 'codex'), [
    `#!${process.execPath}`,
    "'use strict';",
    "if (process.argv[2] === 'exec' && process.argv[3] === '--help') {",
    "  process.stdout.write('  --dangerously-bypass-hook-trust\\n  -s, --sandbox <MODE>  sandbox policy\\n');",
    '  process.exit(0);',
    '}',
    "if (process.argv.includes('--version')) { process.stdout.write('codex-cli 0.146.0\\n'); process.exit(0); }",
    "try { require('fs').readFileSync(0); } catch {}",
    "process.stdout.write('ok\\n');",
    '',
  ].join('\n'), { mode: 0o755 });

  fs.writeFileSync(path.join(bin, 'fleet'), [
    `#!${process.execPath}`,
    "'use strict';",
    'const a = process.argv.slice(2);',
    "if (a[0] === 'task' && a[1] === 'show') { process.stdout.write(JSON.stringify({ id: a[2], status: 'open', title: 'fixture ticket' }) + '\\n'); process.exit(0); }",
    "if (a[0] === 'tasks' && a.includes('--all') && a.includes('--json')) { process.stdout.write('[]\\n'); process.exit(0); }",
    "if (a[0] === 'whoami') { process.stdout.write(JSON.stringify({ address: 'testns/build/lane--claude', courier: 'build' }) + '\\n'); process.exit(0); }",
    'process.exit(0);',
    '',
  ].join('\n'), { mode: 0o755 });

  return { root, repo, home, tmp, bin, runs, locks, worktrees, prompt, env };
}

function runDispatch(railPath, w, branch, extraArgs, extraEnv) {
  return cp.spawnSync('bash', [
    railPath,
    '--branch', branch,
    '--no-verify-tip', '--no-verify-reason', 'test-stub-scores-own-output',
    '--no-campaign',
    '--context-window', 'off',
    '--scaffold-tier', 'off',
    '--skill-mode', 'off',
    '--timeout', '20s',
    '--prompt-file', w.prompt,
    '--runner', 'codex',
    '--pin-reason', 'test fixture',
    '--model', 'gpt-6.1-terra',
    '--codex-bin', path.join(w.bin, 'codex'),
    '--fleet-task', TASK,
    '--repo-root', w.repo,
    '--worktree-parent', w.worktrees,
    ...extraArgs,
  ], {
    cwd: w.repo,
    env: { ...w.env, ...extraEnv },
    encoding: 'utf8',
    timeout: 90000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function lastJsonLine(text) {
  const lines = String(text || '').trim().split('\n').filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try { return JSON.parse(lines[i]); } catch {}
  }
  return null;
}

function manifestForBranch(runsDir, branch) {
  const hits = [];
  for (const f of fs.readdirSync(runsDir).filter((n) => n.endsWith('.manifest.json'))) {
    try {
      const m = JSON.parse(fs.readFileSync(path.join(runsDir, f), 'utf8'));
      if (m.branch === branch) hits.push(m);
    } catch {}
  }
  assert.strictEqual(hits.length, 1, `expected one manifest for ${branch}`);
  return hits[0];
}

test('parser rejects invalid or missing RFC3339 values with exit 2 before any manifest', () => {
  const w = makeWorld('dned-test-bad-');
  const bad = ['not-a-date', '2027-02-30T00:00:00Z', '2027-01-01T24:00:00Z', '2027-01-01T00:00:00', '2027-01-01T00:00:00+25:00', ''];
  let i = 0;
  for (const value of bad) {
    i += 1;
    const r = runDispatch(HETERO, w, `feat/dned-bad-${i}`, ['--next-evidence-due', value]);
    assert.strictEqual(r.status, 2, `value ${JSON.stringify(value)}: ${r.stdout}\n${r.stderr}`);
    const j = lastJsonLine(r.stdout);
    assert.ok(j, `expected JSON result: ${r.stdout}`);
    assert.strictEqual(j.status, 'precondition_failed');
    assert.match(j.error, /--next-evidence-due/);
  }
  const missing = runDispatch(HETERO, w, 'feat/dned-missing', ['--next-evidence-due']);
  assert.strictEqual(missing.status, 2, `${missing.stdout}\n${missing.stderr}`);
  assert.ok(!fs.readdirSync(w.runs).some((f) => f.endsWith('.manifest.json')), 'invalid flag must not create a run manifest');
});

test('valid --next-evidence-due lands in manifest and result JSON; absent flag leaves both unchanged', () => {
  const w = makeWorld('dned-test-ok-');
  const rDue = runDispatch(HETERO, w, 'feat/dned-with', ['--next-evidence-due', DUE]);
  assert.ok(rDue.status === 0 || rDue.status === 1, `unexpected rail rc ${rDue.status}: ${rDue.stdout}\n${rDue.stderr}`);
  const mDue = manifestForBranch(w.runs, 'feat/dned-with');
  assert.strictEqual(mDue.next_evidence_due, DUE);
  const jDue = lastJsonLine(rDue.stdout);
  assert.ok(jDue, `no result JSON: ${rDue.stdout}`);
  assert.strictEqual(jDue.next_evidence_due, DUE);

  const rNone = runDispatch(HETERO, w, 'feat/dned-none', []);
  assert.ok(rNone.status === 0 || rNone.status === 1, `absent rc ${rNone.status}: ${rNone.stdout}\n${rNone.stderr}`);
  const mNone = manifestForBranch(w.runs, 'feat/dned-none');
  assert.ok(!Object.prototype.hasOwnProperty.call(mNone, 'next_evidence_due'), 'manifest must omit next_evidence_due without flag');
  const jNone = lastJsonLine(rNone.stdout);
  assert.ok(jNone, `no result JSON for absent run: ${rNone.stdout}`);
  assert.ok(!Object.prototype.hasOwnProperty.call(jNone, 'next_evidence_due'), 'result JSON must omit next_evidence_due without flag');
});

test('detach state carries NEXT_EVIDENCE_DUE so detached manifest rewrites keep it', () => {
  const w = makeWorld('dned-test-det-');
  const ledger = path.join(w.root, 'ledger.jsonl');
  const r = runDispatch(HETERO, w, 'feat/dned-detach', [
    '--next-evidence-due=' + DUE, '--ledger', ledger, '--run-id', 'r-dned-detach', '--stage', 'implementer',
  ], { DISPATCH_DETACH: '1' });
  assert.ok(r.status === 0 || r.status === 1, `detach run rc ${r.status}: ${r.stdout}\n${r.stderr}`);
  const m = manifestForBranch(w.runs, 'feat/dned-detach');
  assert.strictEqual(m.next_evidence_due, DUE);
  assert.ok(typeof m.final_status === 'string' && m.final_status.length > 0, 'final manifest rewritten with final_status');
  const j = lastJsonLine(r.stdout);
  assert.strictEqual(j && j.next_evidence_due, DUE);
});

test('negative control: manifest without the next_evidence_due field line fails the readback assertion', () => {
  const w = makeWorld('dned-test-neg-');
  const farmRoot = path.join(w.root, 'farm');
  fs.mkdirSync(farmRoot, { recursive: true });
  for (const name of fs.readdirSync(REPO_ROOT)) {
    if (name === 'scripts' || name === '.git') continue;
    fs.symlinkSync(path.join(REPO_ROOT, name), path.join(farmRoot, name));
  }
  const farmScripts = path.join(farmRoot, 'scripts');
  fs.mkdirSync(farmScripts);
  for (const name of fs.readdirSync(SCRIPTS)) {
    if (name !== 'dispatch-hetero.sh') fs.symlinkSync(path.join(SCRIPTS, name), path.join(farmScripts, name));
  }
  const src = fs.readFileSync(HETERO, 'utf8');
  const needle = '[ -z "${NEXT_EVIDENCE_DUE:-}" ] || next_evidence_due_fields=';
  assert.ok(src.includes(needle), 'manifest field line must exist to be mutated');
  const baseRail = path.join(farmScripts, 'dispatch-hetero.sh');
  fs.writeFileSync(baseRail, src.replace(needle, ': # '), { mode: 0o755 });
  const r = runDispatch(baseRail, w, 'feat/dned-neg', ['--next-evidence-due', DUE]);
  assert.ok(r.status === 0 || r.status === 1, `neg rail rc ${r.status}: ${r.stdout}\n${r.stderr}`);
  const m = manifestForBranch(w.runs, 'feat/dned-neg');
  assert.ok(!Object.prototype.hasOwnProperty.call(m, 'next_evidence_due'), 'negative control must lack manifest next_evidence_due');
  assert.strictEqual(lastJsonLine(r.stdout).next_evidence_due, DUE, 'result JSON line unaffected by manifest-only mutation');
});

test('sandbox_outbox_setup writes outbox next_evidence_due.json only when flag value is set', () => {
  const w = mk('dned-test-ob-');
  const src = fs.readFileSync(HETERO, 'utf8');
  const m = /^sandbox_outbox_setup\(\) \{[\s\S]*?^\}/m.exec(src);
  assert.ok(m, 'sandbox_outbox_setup function found');
  const runs = path.join(w, 'runs');
  fs.mkdirSync(runs, { recursive: true });
  const script = [
    'set -u',
    '_flat_json_escape() { printf "%s" "$1"; }',
    m[0],
    'HETERO_FLEET_TASK_ID="' + TASK + '"',
    'DISPATCH_RUN_ID="run-dned-ob"',
    'MANIFEST_DIR_PATH="' + runs + '"',
    'NEXT_EVIDENCE_DUE="' + DUE + '"',
    'sandbox_outbox_setup',
    'NEXT_EVIDENCE_DUE=""',
    'DISPATCH_RUN_ID="run-dned-off"',
    'sandbox_outbox_setup',
  ].join('\n');
  const r = cp.spawnSync('bash', ['-c', script], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  const leafOn = path.join(runs, 'outbox', TASK, 'run-dned-ob');
  const rec = path.join(leafOn, 'next_evidence_due.json');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(rec, 'utf8')), { next_evidence_due: DUE });
  assert.strictEqual(fs.statSync(rec).mode & 0o777, 0o600);
  assert.ok(!fs.existsSync(path.join(runs, 'outbox', TASK, 'run-dned-off', 'next_evidence_due.json')));

  const home = path.join(w, 'home'), state = path.join(w, 'state'), dest = path.join(w, 'collected');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(state, { recursive: true });
  const c = cp.spawnSync('bash', [path.join(SCRIPTS, 'outbox-collect.sh'), TASK, '--dest', dest], {
    env: { PATH: process.env.PATH, HOME: home, TMPDIR: w, AUTOPILOT_DISPATCH_RUNS_DIR: runs, AUTOPILOT_STATE_DIR: state, AUTOPILOT_ACCOUNTS_DIR: path.join(w, 'accounts') },
    encoding: 'utf8',
  });
  assert.strictEqual(c.status, 0, `outbox-collect failed: ${c.stdout}\n${c.stderr}`);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dest, 'run-dned-ob', 'next_evidence_due.json'), 'utf8')), { next_evidence_due: DUE });
});
