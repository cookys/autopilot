'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const JS = path.join(__dirname, 'guard-deny-replay.js');
const DENY = '這個操作會讀到真正的 Claude 預設設定目錄（/x）。 [claude-home-read-guard]（規則 bashDecision）';

function guardScript(denyOn) {
  return `'use strict';\nlet s='';process.stdin.on('data',c=>s+=c).on('end',()=>{let p;try{p=JSON.parse(s)}catch{return}\nconst cmd=(p.tool_input&&p.tool_input.command)||'';\nif(${JSON.stringify(denyOn)}.some(k=>cmd.includes(k))){process.stdout.write(JSON.stringify({hookSpecificOutput:{permissionDecision:'deny',permissionDecisionReason:'denied 規則 bashDecision'}}))}else{process.stdout.write('{}')}});\n`;
}
function run(args, env = {}) {
  return spawnSync(process.execPath, [JS, ...args], { encoding: 'utf8', timeout: 60000, env: { ...process.env, ...env } });
}
function writeProjects(root, rows) {
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'a.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}
function pair(id, command, ts, extra = {}) {
  return [
    { type: 'assistant', cwd: '/work', timestamp: ts, message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } },
    { type: 'user', cwd: '/work', timestamp: ts, message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: extra.isError !== false, content: extra.content || DENY }] } },
  ];
}
const nowIso = (daysAgo) => new Date(Date.now() - daysAgo * 86400000).toISOString();

function setup(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-test-'));
  const oldG = path.join(d, 'old.js'); fs.writeFileSync(oldG, guardScript(['stillbad', 'fixedbad', 'oldonly']));
  const newG = path.join(d, 'new.js'); fs.writeFileSync(newG, guardScript(['stillbad', 'newbad']));
  return { d, oldG, newG };
}

test('pairing, dedup, non-error quote, old entry, symlink outside', () => {
  const { d, oldG, newG } = setup();
  const proj = path.join(d, 'proj'); const outside = path.join(d, 'outside');
  fs.mkdirSync(outside, { recursive: true });
  writeProjects(outside, pair('ext1', 'stillbad', nowIso(0)));
  fs.mkdirSync(proj, { recursive: true });
  fs.symlinkSync(outside, path.join(proj, 'link'));
  const rows = [
    ...pair('u1', 'stillbad UNIQUECMD123', nowIso(0)), // still
    ...pair('u2', 'fixedbad', nowIso(0)), // fixed (old denies, new allows)
    ...pair('u1', 'stillbad UNIQUECMD123', nowIso(0)), // duplicate id
    ...pair('u3', 'stillbad', nowIso(20)), // too old
    ...pair('u4', 'stillbad', nowIso(0), { isError: false }), // quote only
    ...pair('u5', 'newbad', nowIso(0)), // old_allow_now + newly_blocked
  ];
  writeProjects(proj, rows);
  const r = run(['--projects-dir', proj, '--days', '14', '--old', oldG, '--new', newG, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const s = JSON.parse(r.stdout);
  assert.equal(s.total, 3);
  assert.equal(s.old_deny, 2);
  assert.equal(s.new_deny, 2);
  assert.equal(s.fixed, 1);
  assert.equal(s.still, 1);
  assert.equal(s.newly_blocked, 1);
  assert.equal(s.old_allow_now, 1);
  assert.equal(s.timeouts, 0);
  assert.deepEqual(s.by_rule, { bashDecision: 3 });
  assert.ok(!r.stdout.includes('UNIQUECMD123'));
});

test('no denied records prints all zero, exit 0', () => {
  const { d, oldG, newG } = setup();
  const proj = path.join(d, 'proj'); fs.mkdirSync(proj, { recursive: true });
  const r = run(['--projects-dir', proj, '--old', oldG, '--new', newG]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /total=0/);
});

test('bad arguments exit 2', () => {
  assert.equal(run(['--old', 'x']).status, 2);
  const { d, oldG, newG } = setup();
  const r = run(['--projects-dir', d, '--old', oldG, '--new', newG, '--samples', '--json']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--samples needs a value/);
  assert.equal(run(['--projects-dir', '/nonexistent-xyz', '--old', 'x', '--new', 'y']).status, 2);
});

test('samples file is 0600, redacted, and recorded commands are not executed', () => {
  const { d, oldG, newG } = setup();
  const proj = path.join(d, 'proj');
  const marker = path.join(d, 'executed-marker');
  const fakeKey = 'sk-' + 'FAKEKEY'.repeat(4);
  writeProjects(proj, pair('s1', `touch ${marker} ${fakeKey}`, nowIso(0)));
  // old denies (command includes stillbad? no) -> use stillbad token instead
  const proj2 = path.join(d, 'proj2');
  writeProjects(proj2, pair('s1', `stillbad touch ${marker} ${fakeKey}`, nowIso(0)));
  const samples = path.join(d, 'samples.jsonl');
  const r = run(['--projects-dir', proj2, '--old', oldG, '--new', newG, '--samples', samples, '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.statSync(samples).mode & 0o777, 0o600);
  const sample = JSON.parse(fs.readFileSync(samples, 'utf8').trim());
  assert.equal(sample.tool, 'Bash');
  assert.ok(!sample.command.includes(fakeKey));
  assert.equal(fs.existsSync(marker), false, 'recorded command must not be executed');
});

test('timeout is counted', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-timeout-'));
  const oldG = path.join(d, 'old.js'); fs.writeFileSync(oldG, guardScript(['slowbad']));
  const newG = path.join(d, 'new.js');
  fs.writeFileSync(newG, "'use strict';Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,12000);process.stdout.write('{}');\n");
  const proj = path.join(d, 'proj');
  writeProjects(proj, pair('t1', 'slowbad', nowIso(0)));
  const r = run(['--projects-dir', proj, '--old', oldG, '--new', newG, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const s = JSON.parse(r.stdout);
  assert.equal(s.total, 1);
  assert.ok(s.timeouts >= 1);
});

test('a guard that crashes counts as an error, never as allow', () => {
  const { d, oldG } = setup();
  const newG = path.join(d, 'crash.js'); fs.writeFileSync(newG, 'process.exit(1);\n');
  const proj = path.join(d, 'proj');
  writeProjects(proj, pair('c1', 'stillbad', nowIso(0)));
  const r = run(['--projects-dir', proj, '--old', oldG, '--new', newG, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const s = JSON.parse(r.stdout);
  assert.equal(s.errors, 1);
  assert.equal(s.fixed, 0);
});

test('a missing redactor stops the run before any sample is written', () => {
  const { d, oldG, newG } = setup();
  fs.mkdirSync(path.join(d, 'scripts'));
  fs.copyFileSync(JS, path.join(d, 'scripts', 'r.js'));
  const proj = path.join(d, 'proj'); const samples = path.join(d, 's.jsonl');
  writeProjects(proj, pair('m1', 'stillbad', nowIso(0)));
  const r = spawnSync(process.execPath, [path.join(d, 'scripts', 'r.js'), '--projects-dir', proj, '--old', oldG, '--new', newG, '--samples', samples], { encoding: 'utf8' });
  assert.notEqual(r.status, 0);
  assert.equal(fs.existsSync(samples), false);
});

test('unpaired or undated denials are reported as skipped, not dropped or counted', () => {
  const { d, oldG, newG } = setup();
  const proj = path.join(d, 'proj');
  const [k4use, k4res] = pair('k4', 'stillbad', nowIso(0)); // unreadable result time: the call's time decides
  writeProjects(proj, [pair('k1', 'stillbad', nowIso(0))[1], ...pair('k2', 'stillbad', ''), ...pair('k3', 'stillbad', nowIso(0)), k4use, { ...k4res, timestamp: 'invalid' }]);
  const s = JSON.parse(run(['--projects-dir', proj, '--old', oldG, '--new', newG, '--json']).stdout);
  assert.equal(s.total, 2);
  assert.equal(s.skipped, 2);
});

test('the cwd of the call wins over the cwd of its result', () => {
  const { d, oldG } = setup();
  const newG = path.join(d, 'cwd.js');
  fs.writeFileSync(newG, "let s='';process.stdin.on('data',c=>s+=c).on('end',()=>process.stdout.write(JSON.parse(s).cwd==='/call'?'{\"permissionDecision\":\"deny\"}':'{}'));\n");
  const [use, res] = pair('w1', 'stillbad', nowIso(0));
  use.cwd = '/call'; res.cwd = '/result';
  const proj = path.join(d, 'proj'); writeProjects(proj, [use, res]);
  const s = JSON.parse(run(['--projects-dir', proj, '--old', oldG, '--new', newG, '--json']).stdout);
  assert.equal(s.still, 1);
});

test('a path after the rule label is never printed as a rule name', () => {
  const { d, oldG, newG } = setup();
  const proj = path.join(d, 'proj');
  writeProjects(proj, pair('p1', 'stillbad', nowIso(0), { content: DENY.replace('bashDecision', '/private/path') }));
  const r = run(['--projects-dir', proj, '--old', oldG, '--new', newG, '--json']);
  assert.deepEqual(JSON.parse(r.stdout).by_rule, { unknown: 1 });
});

test('a guard that ignores SIGTERM still ends as a timeout', () => {
  const { d, oldG } = setup();
  const newG = path.join(d, 'stubborn.js');
  fs.writeFileSync(newG, "process.on('SIGTERM',()=>{});setTimeout(()=>process.stdout.write('{}'),25000);\n");
  const proj = path.join(d, 'proj'); writeProjects(proj, pair('z1', 'stillbad', nowIso(0)));
  const t0 = Date.now();
  const s = JSON.parse(run(['--projects-dir', proj, '--old', oldG, '--new', newG, '--json']).stdout);
  assert.equal(s.timeouts, 1);
  assert.ok(Date.now() - t0 < 20000);
});

test('an id with one unusable and one dated denial is judged once and not skipped', () => {
  const { d, oldG, newG } = setup();
  const proj = path.join(d, 'proj');
  const [use, res] = pair('q1', 'stillbad', '');
  writeProjects(proj, [use, res, res, { ...res, timestamp: nowIso(0) }, ...pair('q2', 'stillbad', ''), pair('q2', 'stillbad', '')[1]]);
  const s = JSON.parse(run(['--projects-dir', proj, '--old', oldG, '--new', newG, '--json']).stdout);
  assert.equal(s.total, 1);
  assert.equal(s.skipped, 1);
});

test('an old file mtime does not hide a recent denial, and an existing open samples file ends up 0600', () => {
  const { d, oldG, newG } = setup();
  const proj = path.join(d, 'proj'); const samples = path.join(d, 's.jsonl');
  writeProjects(proj, pair('o1', 'stillbad', nowIso(0)));
  const past = new Date(Date.now() - 60 * 86400000);
  fs.utimesSync(path.join(proj, 'a.jsonl'), past, past);
  fs.writeFileSync(samples, 'old'); fs.chmodSync(samples, 0o666);
  const ino = fs.statSync(samples).ino;
  const s = JSON.parse(run(['--projects-dir', proj, '--old', oldG, '--new', newG, '--samples', samples, '--json']).stdout);
  assert.equal(s.total, 1);
  assert.equal(fs.statSync(samples).mode & 0o777, 0o600);
  assert.notEqual(fs.statSync(samples).ino, ino);
  assert.deepEqual(fs.readdirSync(d).filter((n) => n.endsWith('.tmp')), []);
});
