#!/usr/bin/env node
'use strict';
require('./tests/isolate-self.js');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SRC = path.resolve(__dirname, 'decision-unbound-stop.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dus-'));

const FAKE = path.join(TMP, 'fake_unbound.py');
fs.writeFileSync(FAKE, `import sys, os, time
assert sys.argv[1] == 'unbound'
args = sys.argv[2:]
assert args[0] == '--transcript' and len(args) == 2
text = open(args[1], encoding='utf8').read()
log = os.environ.get('FAKE_LOG')
if log:
    open(log, 'a').write(args[1] + '\\n')
if 'SLEEP' in text:
    open(os.environ['FAKE_PID'], 'w').write(str(os.getpid())); time.sleep(30)
if 'ARGS' in text:
    sys.exit(2)
if 'ODD' in text:
    sys.exit(9)
if 'UNBOUND' in text:
    for i in range(7):
        print('UNBOUND\\t2026-01-0%dT00:00:00Z\\texcerpt line %d' % (i + 1, i + 1), file=sys.stderr)
    sys.exit(3)
sys.exit(0)
`);

function setup(extra = {}) {
  const dir = fs.mkdtempSync(path.join(TMP, 's-'));
  const notice = path.join(dir, 'notice.tsv');
  const cfg = path.join(dir, 'cfg.json');
  fs.writeFileSync(cfg, JSON.stringify({ decision_unbound_script: FAKE, decision_unbound_notice_file: notice, ...extra }));
  return { cfg, notice, dir };
}
function transcript(dir, text) {
  const p = path.join(dir, 't.jsonl');
  fs.writeFileSync(p, text);
  return p;
}
function run(input, cfg, { hook = SRC, env = {} } = {}) {
  return spawnSync(process.execPath, [hook], {
    input: JSON.stringify(input), encoding: 'utf8', timeout: 10000,
    env: { PATH: process.env.PATH, HOME: TMP, AUTOPILOT_CONFIG_FILE: cfg, AUTOPILOT_DECISION_UNBOUND_STOP: '1', AUTOPILOT_HOOK_MODE_DECISION_UNBOUND_STOP: 'enforce', ...env },
  });
}
const lines = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean) : []);
const blocked = (r) => r.status === 2 && /BLOCKED/.test(r.stderr);
const passed = (r) => r.status === 0 && r.stderr === '';

function mutant(name, from, to) {
  const src = fs.readFileSync(SRC, 'utf8');
  assert.ok(src.includes(from), `mutant anchor missing: ${name}`);
  const file = path.join(__dirname, `.mut-${name}-${process.pid}.js`);
  fs.writeFileSync(file, src.replace(from, to));
  return file;
}

test('inert by default: exit 3 transcript is allowed', () => {
  const { cfg, dir, notice } = setup();
  const r = run({ transcript_path: transcript(dir, 'UNBOUND') }, cfg, { env: { AUTOPILOT_DECISION_UNBOUND_STOP: '' } });
  assert.ok(passed(r), r.stderr);
  assert.equal(lines(notice).length, 0);
});

test('flag on and exit 0 allows', () => {
  const { cfg, dir } = setup();
  assert.ok(passed(run({ transcript_path: transcript(dir, 'ok') }, cfg)));
});

test('exit 3 blocks and keeps only the first 5 of 7 stderr lines', () => {
  const { cfg, dir } = setup();
  const r = run({ transcript_path: transcript(dir, 'UNBOUND') }, cfg);
  assert.ok(blocked(r), r.stderr);
  for (let i = 1; i <= 5; i++) assert.ok(r.stderr.includes(`excerpt line ${i}`), r.stderr);
  assert.ok(!r.stderr.includes('excerpt line 6'));
  assert.ok(!r.stderr.includes('excerpt line 7'));
  const out = JSON.parse(r.stdout);
  assert.equal(out.decision, 'block');
  assert.ok(!out.reason.includes('excerpt line 6'));
});

test('config key turns it on', () => {
  const { cfg, dir } = setup();
  const c = JSON.parse(fs.readFileSync(cfg, 'utf8'));
  c.decision_unbound_stop = true;
  fs.writeFileSync(cfg, JSON.stringify(c));
  const r = run({ transcript_path: transcript(dir, 'UNBOUND') }, cfg, { env: { AUTOPILOT_DECISION_UNBOUND_STOP: '' } });
  assert.ok(blocked(r), r.stderr);
});

test('env 0 forces off even when config is on', () => {
  const { cfg, dir } = setup({ decision_unbound_stop: true });
  assert.ok(passed(run({ transcript_path: transcript(dir, 'UNBOUND') }, cfg, { env: { AUTOPILOT_DECISION_UNBOUND_STOP: '0' } })));
});

function expectNotice(r, notice, frag) {
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '', 'goes to the spool, not stderr');
  const l = lines(notice);
  assert.equal(l.length, 1, `one spool line, got ${l.length}`);
  const f = l[0].split('\t');
  assert.equal(f.length, 4);
  assert.ok(!Number.isNaN(Date.parse(f[0])), 'ISO time');
  assert.equal(f[1], 'decision-unbound-stop');
  assert.equal(f[2], 'fail-open');
  assert.ok(f[3].includes(frag), f[3]);
}

test('fail-open: script missing writes a notice', () => {
  const { cfg, notice, dir } = setup({ decision_unbound_script: path.join(TMP, 'nope.py') });
  expectNotice(run({ transcript_path: transcript(dir, 'UNBOUND') }, cfg), notice, 'script missing');
});

test('fail-open: exit 2 and exit 9', () => {
  const a = setup();
  expectNotice(run({ transcript_path: transcript(a.dir, 'ARGS') }, a.cfg), a.notice, 'exit 2');
  const b = setup();
  expectNotice(run({ transcript_path: transcript(b.dir, 'ODD') }, b.cfg), b.notice, 'unexpected exit 9');
});

test('timeout: allow, spool line, child killed', () => {
  const { cfg, notice, dir } = setup();
  const pidFile = path.join(dir, 'pid');
  const t0 = Date.now();
  const r = run({ transcript_path: transcript(dir, 'SLEEP') }, cfg, { env: { FAKE_PID: pidFile } });
  const took = Date.now() - t0;
  expectNotice(r, notice, 'timeout');
  assert.ok(took < 6000, `returned in ${took} ms`);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.throws(() => process.kill(pid, 0), /ESRCH/, 'child gone');
});

test('stop_hook_active allows without running the script', () => {
  const { cfg, dir, notice } = setup();
  const log = path.join(dir, 'log');
  const r = run({ transcript_path: transcript(dir, 'UNBOUND'), stop_hook_active: true }, cfg, { env: { FAKE_LOG: log } });
  assert.ok(passed(r), r.stderr);
  assert.equal(lines(notice).length, 0);
  assert.equal(fs.existsSync(log), false);
});

test('e2e: temp stub exit 3 with two UNBOUND stderr lines blocks and echoes both', () => {
  const dir = fs.mkdtempSync(path.join(TMP, 'e2e-'));
  const stub = path.join(dir, 'stub.py');
  fs.writeFileSync(stub, [
    'import sys',
    "sys.stderr.write('UNBOUND\\t2026-01-01T00:00:00Z\\texcerpt one\\n')",
    "sys.stderr.write('UNBOUND\\t2026-01-02T00:00:00Z\\texcerpt two\\n')",
    'sys.exit(3)',
    '',
  ].join('\n'));
  const { cfg } = setup({ decision_unbound_script: stub });
  const r = run({ transcript_path: transcript(dir, 'turn') }, cfg);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /UNBOUND\t2026-01-01T00:00:00Z\texcerpt one/);
  assert.match(r.stderr, /UNBOUND\t2026-01-02T00:00:00Z\texcerpt two/);
});

test('negative control: treating exit 3 as allow lets UNBOUND through', () => {
  const file = mutant('exit3', 'if (r.status === 3) return { allow: false, lines: stderrLines(r.stderr).slice(0, 5) };', 'if (false) return { allow: false, lines: [] };');
  try {
    const { cfg, dir } = setup();
    const input = { transcript_path: transcript(dir, 'UNBOUND') };
    assert.ok(blocked(run(input, cfg)));
    assert.ok(!blocked(run(input, cfg, { hook: file })));
  } finally { fs.rmSync(file, { force: true }); }
});

test('cleanup', () => { fs.rmSync(TMP, { recursive: true, force: true }); });
