'use strict';
require('./tests/isolate-self.js');
// hookcpu5: Bash-command prefilter in the PRE chain + scripts/hook-cpu-window.sh.
// Stub members (AUTOPILOT_PTC_DIR) append their stem to a counter file when they run, so "did the member start" is
// counted directly. Negative controls: a command carrying the trigger words still runs the member and still blocks;
// AUTOPILOT_PRE_PREFILTER=0 runs every member again. Sandbox HOME; the real ~/.claude is never touched.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const HOOKS = __dirname;
const ROOT = path.dirname(HOOKS);
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ptc-prefilter-'));
test.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));

const { PRE_BASH_NEEDS, PRE_SPEC } = require(path.join(HOOKS, 'post-tool-chain-lib.js'));
const FILTERED = Object.keys(PRE_BASH_NEEDS);
const stubDir = path.join(sandbox, 'stubs');
fs.mkdirSync(stubDir);
for (const stem of Object.keys(PRE_SPEC)) {
  const body = stem === 'opt-in-multiplexer'
    ? 'exports.hasEnabled = () => false;\n'
    : `require('fs').appendFileSync(process.env.COUNT_FILE, ${JSON.stringify(stem)} + '\\n');\n` +
      (stem === 'class-close-guard'
        ? `if (/task close/.test(require('fs').readFileSync(0, 'utf8') || '')) { process.stderr.write('blocked-by-stub'); process.exit(2); }\n`
        : '');
  fs.writeFileSync(path.join(stubDir, `${stem}.js`), body);
}

let n = 0;
function run(tool, toolInput, extra = {}) {
  const home = path.join(sandbox, `h${n++}`);
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  const count = path.join(home, 'count');
  fs.writeFileSync(count, '');
  const env = { ...process.env, HOME: home, CLAUDE_PLUGIN_ROOT: ROOT, AUTOPILOT_PTC_DIR: stubDir, COUNT_FILE: count, ...extra };
  for (const k of Object.keys(env)) if (/^(FLEET_|AUTOPILOT_(?!PTC_DIR))/.test(k) && !(k in extra)) delete env[k];
  const r = spawnSync(process.execPath, [path.join(HOOKS, 'post-tool-chain.js'), '--pre'], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: tool, session_id: 's', tool_input: toolInput }), env, cwd: sandbox, encoding: 'utf8'
  });
  const ran = fs.readFileSync(count, 'utf8').split('\n').filter(Boolean);
  return { code: r.status, err: r.stderr, ran };
}

test('plain Bash command: no filtered member starts, the unfiltered ones still do', () => {
  const r = run('Bash', { command: 'ls -la && git status' });
  for (const s of FILTERED) assert.ok(!r.ran.includes(s), `${s} must not start`);
  assert.ok(r.ran.includes('lease-reclaim-guard'));
});

test('negative control: trigger words start exactly the matching member and the block still lands', () => {
  const close = run('Bash', { command: 'fleet task close 01ARZ3NDEKTSV4RRFFQ69G5FAV done' });
  assert.ok(close.ran.includes('class-close-guard'));
  assert.strictEqual(close.code, 2);
  assert.match(close.err, /blocked-by-stub/);
  assert.ok(!close.ran.includes('patrol-retire-guard') && !close.ran.includes('decision-gate-guard'));
  const send = run('Bash', { command: 'fleet send a/b/c hello' });
  assert.ok(send.ran.includes('decision-gate-guard') && send.ran.includes('decision-recall-guard'));
  assert.ok(!send.ran.includes('class-close-guard'));
  const sysd = run('Bash', { command: 'systemctl --user stop x.service' });
  assert.ok(sysd.ran.includes('patrol-retire-guard'));
  const quoted = run('Bash', { command: `f"leet" ta'sk' clo"se" X` });
  assert.ok(quoted.ran.includes('class-close-guard'), 'quote-split words still trigger');
});

test('negative control: non-Bash tools and the rollback switch run every registered member', () => {
  const mcp = run('mcp__fleet__send', { to: 'a', text: 'x' });
  assert.ok(mcp.ran.includes('decision-gate-guard') && mcp.ran.includes('decision-recall-guard'));
  const off = run('Bash', { command: 'ls' }, { AUTOPILOT_PRE_PREFILTER: '0' });
  for (const s of FILTERED) assert.ok(off.ran.includes(s), `${s} runs with the prefilter off`);
});

test('every filtered stem is a real PRE member registered for Bash', () => {
  for (const s of FILTERED) assert.ok(PRE_SPEC[s] && new RegExp(`^(?:${PRE_SPEC[s].matcher})$`).test('Bash'), s);
});

test('hook-cpu-window.sh: per-hook split, window edge, torn rows, usage errors', () => {
  const f = path.join(sandbox, 'stats.jsonl');
  const row = (hook, at, u, s) => JSON.stringify({ hook, at, cpu_user_s: u, cpu_sys_s: s });
  fs.writeFileSync(f, [
    row('a-guard', '2026-12-19T10:09:00Z', 1, 0.5), row('a-guard', '2026-12-19T10:08:00Z', 2, 0),
    row('b-guard', '2026-12-19T10:05:00Z', 0.25, 0.25), row('b-guard', '2026-12-19T09:00:00Z', 99, 99),
    '{torn', '', '[]', JSON.stringify({ hook: 'c', at: 'nope' })
  ].join('\n') + '\n');
  const sh = (...a) => spawnSync('sh', [path.join(ROOT, 'scripts', 'hook-cpu-window.sh'), ...a], { encoding: 'utf8' });
  const r = sh(f, '10', '--now', '2026-12-19T10:10:00Z');
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(r.stdout.trim().split('\n'), ['a-guard\t2\t3.500', 'b-guard\t1\t0.500', 'TOTAL\t3\t4.000']);
  assert.strictEqual(sh(f, '0').status, 2);
  assert.strictEqual(sh(path.join(sandbox, 'missing'), '5').status, 2);
});
