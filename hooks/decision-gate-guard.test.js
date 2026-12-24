#!/usr/bin/env node
// fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
'use strict';
require('./tests/isolate-self.js');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SRC = path.resolve(__dirname, 'decision-gate-guard.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dgg-'));

// Fixture stand-in for the pm repo's decision_gate.py (never the real one). Behaviour keyed by the stdin content.
const FAKE = path.join(TMP, 'fake_gate.py');
fs.writeFileSync(FAKE, `import sys, json, os, time
assert sys.argv[1] == 'send' and sys.argv[2] == '--meta'
meta = json.loads(sys.argv[3])
text = sys.stdin.read()
with open(os.environ.get('FAKE_LOG', os.devnull), 'a') as f:
    f.write(json.dumps({'text': text, 'meta': meta}) + '\\n')
if 'REJECT' in text:
    print('缺綁單的決定鍵：d-1:1', file=sys.stderr); sys.exit(3)
if 'EMPTY3' in text: sys.exit(3)
if 'ODD' in text: sys.exit(7)
if 'SLEEP' in text:
    open(os.environ['FAKE_PID'], 'w').write(str(os.getpid())); time.sleep(30)
`);

function setup(extra = {}) {
  const dir = fs.mkdtempSync(path.join(TMP, 's-'));
  const notice = path.join(dir, 'notice.tsv');
  const cfg = path.join(dir, 'cfg.json');
  fs.writeFileSync(cfg, JSON.stringify({ decision_gate_script: FAKE, decision_gate_notice_file: notice, ...extra }));
  return { cfg, notice, dir };
}
function run(input, cfg, { hook = SRC, env = {} } = {}) {
  return spawnSync(process.execPath, [hook], {
    input: JSON.stringify(input), encoding: 'utf8', timeout: 10000,
    env: { PATH: process.env.PATH, HOME: TMP, AUTOPILOT_CONFIG_FILE: cfg, AUTOPILOT_DECISION_GATE_GUARD: '1', AUTOPILOT_HOOK_MODE_DECISION_GATE_GUARD: 'enforce', ...env },
  });
}
const mcp = (content, extra = {}) => ({ tool_name: 'mcp__fleet__send', tool_input: { to: 'x/y/z', content, ...extra } });
const bash = (command) => ({ tool_name: 'Bash', tool_input: { command } });
const blocked = (r) => r.status === 2 && /BLOCKED/.test(r.stderr);
const passed = (r) => r.status === 0 && r.stderr === '';
const lines = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean) : []);

function mutant(name, from, to) {
  const src = fs.readFileSync(SRC, 'utf8');
  assert.ok(src.includes(from), `mutant anchor missing: ${name}`);
  const file = path.join(__dirname, `.mut-${name}-${process.pid}.js`);
  fs.writeFileSync(file, src.replace(from, to));
  return file;
}

test('exit 3 blocks MCP send with the reason', () => {
  const { cfg } = setup();
  const r = run(mcp('REJECT this'), cfg);
  assert.ok(blocked(r), r.stderr);
  assert.ok(r.stderr.includes('缺綁單的決定鍵：d-1:1'));
});

test('exit 0 passes MCP send silently', () => {
  assert.ok(passed(run(mcp('一般詢問'), setup().cfg)));
});

test('fyi=true send is judged too', () => {
  assert.ok(blocked(run(mcp('REJECT', { fyi: true }), setup().cfg)));
});

test('send without content is not judged', () => {
  const { cfg } = setup();
  assert.ok(passed(run({ tool_name: 'mcp__fleet__send', tool_input: { to: 'x/y/z' } }, cfg)));
  assert.ok(passed(run(mcp('  '), cfg)));
});

test('meta carries tool_input decisions and bindings', () => {
  const { cfg, dir } = setup();
  const log = path.join(dir, 'log.jsonl');
  const r = run(mcp('hello', { decisions: ['d-1:1'], bindings: { 'd-1:1': 'no-task:info' } }), cfg, { env: { FAKE_LOG: log } });
  assert.ok(passed(r));
  const got = JSON.parse(lines(log)[0]);
  assert.equal(got.text, 'hello');
  assert.deepEqual(got.meta, { decisions: ['d-1:1'], bindings: { 'd-1:1': 'no-task:info' } });
});

test('Bash fleet send: blocked / passed / other commands untouched', () => {
  const { cfg, dir } = setup();
  const log = path.join(dir, 'log.jsonl');
  assert.ok(blocked(run(bash('fleet send ns/c/m "REJECT 這個"'), cfg)));
  assert.ok(blocked(run(bash('fleet send --priority urgent ns/c/m REJECT now'), cfg)));
  assert.ok(passed(run(bash('fleet send ns/c/m "只是詢問"'), cfg, { env: { FAKE_LOG: log } })));
  assert.equal(JSON.parse(lines(log)[0]).text, '只是詢問');
  assert.ok(passed(run(bash('echo REJECT'), cfg)));
  assert.ok(passed(run(bash("echo 'fleet send a/b/c REJECT'"), cfg)));
  assert.ok(passed(run(bash('fleet task show REJECT'), cfg)));
});

test('Bash fleet send -f reads the file body', () => {
  const { cfg, dir } = setup();
  const f = path.join(dir, 'body.txt');
  fs.writeFileSync(f, 'REJECT from file');
  assert.ok(blocked(run(bash(`fleet send ns/c/m -f ${f}`), cfg)));
});

test('inert without opt-in, config key turns it on, env 0 forces off', () => {
  const { cfg } = setup();
  assert.ok(passed(run(mcp('REJECT'), cfg, { env: { AUTOPILOT_DECISION_GATE_GUARD: '' } })));
  const c = JSON.parse(fs.readFileSync(cfg, 'utf8'));
  c.decision_gate_guard = true;
  fs.writeFileSync(cfg, JSON.stringify(c));
  assert.ok(blocked(run(mcp('REJECT'), cfg, { env: { AUTOPILOT_DECISION_GATE_GUARD: '' } })));
  assert.ok(passed(run(mcp('REJECT'), cfg, { env: { AUTOPILOT_DECISION_GATE_GUARD: '0' } })));
});

function expectNotice(r, notice, frag) {
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '', 'goes to the spool, not stderr');
  const l = lines(notice);
  assert.equal(l.length, 1, `one spool line, got ${l.length}`);
  const f = l[0].split('\t');
  assert.equal(f.length, 4);
  assert.ok(!Number.isNaN(Date.parse(f[0])), 'ISO time');
  assert.equal(f[1], 'decision-gate-guard');
  assert.equal(f[2], 'fail-open');
  assert.ok(f[3].includes(frag), f[3]);
}

test('fail-open: script missing -> allow + spool line', () => {
  const { cfg, notice } = setup({ decision_gate_script: path.join(TMP, 'nope.py') });
  expectNotice(run(mcp('REJECT'), cfg), notice, 'script missing');
});

test('fail-open: decision_gate_script unset -> allow + spool line', () => {
  const { dir, notice } = setup();
  const cfg = path.join(dir, 'c2.json');
  fs.writeFileSync(cfg, JSON.stringify({ decision_gate_notice_file: notice }));
  expectNotice(run(mcp('REJECT'), cfg), notice, 'unset');
});

test('fail-open: unexpected exit code -> allow + spool line', () => {
  const { cfg, notice } = setup();
  expectNotice(run(mcp('ODD'), cfg), notice, 'unexpected exit 7');
});

test('fail-open: exit 3 with unparsable (empty) output -> allow + spool line', () => {
  const { cfg, notice } = setup();
  expectNotice(run(mcp('EMPTY3'), cfg), notice, 'no reason');
});

test('fail-open: spawn failure (python3 absent from PATH) -> allow + spool line', () => {
  const { cfg, notice } = setup();
  const r = spawnSync(process.execPath, [SRC], {
    input: JSON.stringify(mcp('REJECT')), encoding: 'utf8', timeout: 10000,
    env: { PATH: path.join(TMP, 'no-bin'), HOME: TMP, AUTOPILOT_CONFIG_FILE: cfg, AUTOPILOT_DECISION_GATE_GUARD: '1' },
  });
  expectNotice(r, notice, 'spawn failed');
});

test('timeout: 2 s, allow, spool line, child killed', () => {
  const { cfg, notice, dir } = setup();
  const pidFile = path.join(dir, 'pid');
  const t0 = Date.now();
  const r = run(mcp('SLEEP'), cfg, { env: { FAKE_PID: pidFile } });
  const took = Date.now() - t0;
  expectNotice(r, notice, 'timeout');
  assert.ok(took < 6000, `returned in ${took} ms`);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.throws(() => process.kill(pid, 0), /ESRCH/, 'child gone');
});

test('notice file not writable -> falls back to stderr, still allows', () => {
  const { cfg } = setup({ decision_gate_script: path.join(TMP, 'nope.py'), decision_gate_notice_file: path.join(TMP, 'no-dir', 'n.tsv') });
  const r = run(mcp('x'), cfg);
  assert.equal(r.status, 0);
  assert.match(r.stderr, /^\S+\tdecision-gate-guard\tfail-open\tscript missing/);
});

test('notice lines append (two fail-opens = two lines)', () => {
  const { cfg, notice } = setup({ decision_gate_script: path.join(TMP, 'nope.py') });
  run(mcp('a'), cfg); run(mcp('b'), cfg);
  assert.equal(lines(notice).length, 2);
});

// negative controls: each broken copy changes the outcome of the case the real hook gets right
test('negative control: ignoring exit 3 lets REJECT through', () => {
  const file = mutant('exit3', 'if (r.status === 3) {', 'if (false) {');
  try {
    const { cfg } = setup();
    assert.ok(blocked(run(mcp('REJECT'), cfg)));
    assert.ok(!blocked(run(mcp('REJECT'), cfg, { hook: file })));
  } finally { fs.rmSync(file, { force: true }); }
});

test('negative control: unexpected exit treated as block is caught', () => {
  const file = mutant('oddexit', 'return { allow: true, failOpen: `unexpected exit', 'return { allow: false, reason: `unexpected exit');
  try {
    const { cfg, notice } = setup();
    expectNotice(run(mcp('ODD'), cfg), notice, 'unexpected exit 7');
    const { cfg: c2, notice: n2 } = setup();
    assert.ok(blocked(run(mcp('ODD'), c2, { hook: file })));
    assert.equal(lines(n2).length, 0);
  } finally { fs.rmSync(file, { force: true }); }
});

test('negative control: no timeout makes the hook hang past 2 s', () => {
  const file = mutant('timeout', 'timeout: TIMEOUT_MS,', 'timeout: 6000,');
  try {
    const { cfg, dir } = setup();
    const t0 = Date.now();
    const r = run(mcp('SLEEP'), cfg, { hook: file, env: { FAKE_PID: path.join(dir, 'pid') } });
    assert.equal(r.status, 0);
    assert.ok(Date.now() - t0 >= 5500, 'mutant waits the longer timeout');
    const real = Date.now();
    run(mcp('SLEEP'), setup().cfg, { env: { FAKE_PID: path.join(dir, 'pid2') } });
    assert.ok(Date.now() - real < 5000, 'real hook gives up at 2 s');
  } finally { fs.rmSync(file, { force: true }); }
});

test('negative control: dropping the Bash path lets a Bash REJECT through', () => {
  const file = mutant('bash', "tool === 'Bash' &&", "tool === 'NoSuchTool' &&");
  try {
    const { cfg } = setup();
    assert.ok(blocked(run(bash('fleet send ns/c/m REJECT'), cfg)));
    assert.ok(!blocked(run(bash('fleet send ns/c/m REJECT'), cfg, { hook: file })));
  } finally { fs.rmSync(file, { force: true }); }
});

test('negative control: dropping the meta fields is caught', () => {
  const file = mutant('meta', 'if (Array.isArray(ti.decisions)) meta.decisions = ti.decisions;', '');
  try {
    const { cfg, dir } = setup();
    const log = path.join(dir, 'log.jsonl');
    const input = mcp('hello', { decisions: ['d-1:1'] });
    run(input, cfg, { env: { FAKE_LOG: log } });
    run(input, cfg, { hook: file, env: { FAKE_LOG: log } });
    const [real, mut] = lines(log).map((l) => JSON.parse(l));
    assert.deepEqual(real.meta, { decisions: ['d-1:1'] });
    assert.deepEqual(mut.meta, {});
  } finally { fs.rmSync(file, { force: true }); }
});

test('negative control: notice written to stderr only (no spool) is caught', () => {
  const file = mutant('spool', 'fs.appendFileSync(file, line);', 'throw new Error("x");');
  try {
    const { cfg, notice } = setup({ decision_gate_script: path.join(TMP, 'nope.py') });
    const r = run(mcp('x'), cfg, { hook: file });
    assert.equal(lines(notice).length, 0);
    assert.notEqual(r.stderr, '');
  } finally { fs.rmSync(file, { force: true }); }
});

test('cleanup', () => { fs.rmSync(TMP, { recursive: true, force: true }); });
