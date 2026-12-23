'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const script = path.join(__dirname, 'safe-inspect.js');
const fake = 'FAKE-S3CRET-do-not-print-91';
const expected = `***len=27 sha8=${createHash('sha256').update(fake).digest('hex').slice(0, 8)}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'safe-inspect-test-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
// Protected PATH: the host's real engine CLIs (fleet, claude, codex, grok, agy) can live in
// the same bin dir as node, so no PATH entry may be a whole bin dir. Every env.PATH below is
// the tripwire fake-fleet dir + a node-only dir (one node symlink). `fleet` resolves to the
// tripwire, which records argv and exits 1; the end-of-suite check reds on any record.
const fleetNodeOnly = path.join(tmp, 'node-only');
fs.mkdirSync(fleetNodeOnly);
fs.symlinkSync(process.execPath, path.join(fleetNodeOnly, 'node'));
const fleetProtectedPath = (fakeDir) => `${fakeDir}${path.delimiter}${fleetNodeOnly}`;
const mkFleetTripwire = (dir, log) => { // fake fleet: record argv, then fail
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'fleet'), [
    '#!/bin/sh',
    `{ printf 'tripwire:'; printf ' <%s>' "$@"; printf '\\n'; } >> ${JSON.stringify(log)}`,
    'echo FLEET-TRIPWIRE-MARKER',
    'exit 1',
    '',
  ].join('\n'), { mode: 0o755 });
};
const fleetFakeDir = path.join(tmp, 'fake-fleet');
const fleetTripwireLog = path.join(tmp, 'fleet-tripwire.log');
fs.writeFileSync(fleetTripwireLog, '');
mkFleetTripwire(fleetFakeDir, fleetTripwireLog);
function run(args, env = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8', env: { PATH: fleetProtectedPath(fleetFakeDir), ...env },
  });
}
function masked(result) {
  assert.equal(result.status, 0, 'viewer must succeed');
  assert.ok(!`${result.stdout}${result.stderr}`.includes(fake), 'fake value must never reach either stream');
  assert.ok(result.stdout.includes(expected), 'mask includes true length and SHA-256 prefix');
}
test('safe-inspect env masks every value, even innocently named ones', () => {
  const r = run(['env'], { APP_SETTING: fake, PASSWORD: fake });
  masked(r);
  const obj = JSON.parse(r.stdout);
  assert.equal(obj.APP_SETTING, expected);
  assert.equal(obj.PASSWORD, expected);
});
for (const [name, content, key] of [
  ['fixture.env', `PASSWORD=${fake}\nexport DB_PASS='${fake}'\n`, 'PASSWORD='],
  ['fixture.php', `<?php\ndefine('DB_PASSWORD', '${fake}');\n$db_pass = '${fake}';\n/*\n${fake}=hidden\n*/\n`, 'DB_PASSWORD'],
  ['fixture.h', `#define DB_PASSWORD "${fake}"\n#define TIMEOUT 30\n/*\n${fake}=hidden\n*/\n`, '#define DB_PASSWORD'],
  ['fixture.json', JSON.stringify({ ordinary: fake, nested: { password: fake }, list: [fake, 42, true, null] }), 'ordinary'],
  ['fixture.yaml', `database:\n  password: ${fake}\n  list:\n    - ${fake}\n    - | # ${fake}\n      ${fake}: hidden\n  cert: |2- # ${fake}\n    ${fake}: hidden\n    ${fake}=hidden\n  next: value\n`, 'password:'],
  ['fixture.unknown', `# ${fake}\n${fake}\n`, '***len='],
]) {
  test(`safe-inspect file masks ${name} and preserves keys`, () => {
    const file = path.join(tmp, name);
    fs.writeFileSync(file, content);
    const r = run(['file', file]);
    masked(r);
    assert.ok(r.stdout.includes(key));
    if (name.endsWith('.json')) {
      const obj = JSON.parse(r.stdout);
      assert.equal(obj.nested.password, expected);
      assert.equal(obj.list.length, 4);
      assert.ok(obj.list.every((v) => typeof v === 'string' && v.startsWith('***len=')));
    }
  });
}
test('safe-inspect docker invokes inspect itself and masks Env, secret keys, URL userinfo and other values', () => {
  const bin = path.join(tmp, 'docker-bin');
  fs.mkdirSync(bin);
  const stub = path.join(bin, 'docker');
  fs.writeFileSync(stub, `#!${process.execPath}\nif (process.argv[2] !== 'inspect' || process.argv[3] !== '--' || process.argv[4] !== 'web') process.exit(9);\nprocess.stdout.write(${JSON.stringify(JSON.stringify([{ Config: {
    Env: [`PASSWORD=${fake}`, `NORMAL=${fake}`], password: fake, passwd: fake,
    secret: fake, token: fake, key: fake, credential: fake, dsn: fake,
    url: `postgres://user:${fake}@db/app`, ordinary: fake,
  }, State: { Running: true } }]))});\n`);
  fs.chmodSync(stub, 0o700);
  const r = run(['docker', 'web'], { PATH: `${bin}${path.delimiter}${fleetProtectedPath(fleetFakeDir)}` });
  masked(r);
  const obj = JSON.parse(r.stdout)[0];
  assert.equal(obj.Config.Env[0], `PASSWORD=${expected}`);
  assert.equal(obj.Config.Env[1], `NORMAL=${expected}`);
  assert.equal(obj.Config.password, expected);
  assert.ok(obj.Config.url.startsWith('***len='));
});
test('safe-inspect errors never echo child stderr, JSON parse snippets, paths or invalid arguments', () => {
  const bin = path.join(tmp, 'error-bin');
  fs.mkdirSync(bin);
  const stub = path.join(bin, 'docker');
  for (const body of [
    `process.stderr.write(${JSON.stringify(fake)}); process.exit(3);`,
    `process.stdout.write(${JSON.stringify(fake)});`,
  ]) {
    fs.writeFileSync(stub, `#!${process.execPath}\n${body}\n`, { mode: 0o700 });
    const r = run(['docker', 'web'], { PATH: bin });
    assert.notEqual(r.status, 0);
    assert.ok(!`${r.stdout}${r.stderr}`.includes(fake));
    assert.equal(r.stdout, '');
  }
  for (const args of [['file', path.join(tmp, fake)], ['unknown', fake], ['env', fake], ['text', path.join(tmp, fake)]]) {
    const r = run(args);
    assert.notEqual(r.status, 0);
    assert.ok(!`${r.stdout}${r.stderr}`.includes(fake));
  }
});

test('safe-inspect text masks whole lines of a generic result file and keeps JSON keys', () => {
  // 01M9SR06SA6PV9V5EFM8JR9RHA: read-only subagents read dispatch result files (rb/*.md,
  // lanes/*.log, *.jsonl). text mode is the safe-inspect-equivalent read: every line is the
  // mask unit, JSON lines keep keys and mask every string value, nothing leaks.
  const file = path.join(tmp, 'result-fixture.md');
  const content = [
    `Fleet-Task: 01M98G60E72XVZ4HCC6CVQ6AFV`,
    `line with ${fake} inside prose`,
    `{"type":"user","content":"${fake}","n":3}`,
    `{"task":{"assignee":"seat","state":"done"}}`,
    `[2026-12-15] plain log line ${fake}`,
  ].join('\n') + '\n';
  fs.writeFileSync(file, content);
  const r = run(['text', file]);
  assert.equal(r.status, 0);
  assert.ok(!`${r.stdout}${r.stderr}`.includes(fake), 'no raw value in text mode output');
  const lines = r.stdout.split('\n');
  assert.equal(lines.length, 6, 'one output line per input line');
  assert.ok(lines[0].startsWith('***len='), 'plain header line is masked whole');
  assert.ok(lines[1].startsWith('***len='), 'prose line masked in full');
  const obj = JSON.parse(lines[2]);
  assert.equal(obj.type, `***len=4 sha8=${createHash('sha256').update('user').digest('hex').slice(0, 8)}`);
  assert.ok(obj.content.startsWith('***len='));
  assert.equal(obj.n, `***len=1 sha8=${createHash('sha256').update('3').digest('hex').slice(0, 8)}`);
  const task = JSON.parse(lines[3]);
  assert.equal(task.task.assignee, `***len=4 sha8=${createHash('sha256').update('seat').digest('hex').slice(0, 8)}`);
  assert.ok(lines[4].startsWith('***len='), 'log line masked in full');
  // Negative control: a line that is not valid JSON is masked whole, never echoed.
  const bad = path.join(tmp, 'bad-json.jsonl');
  fs.writeFileSync(bad, `{"broken": ${fake}\n`);
  const rb = run(['text', bad]);
  assert.equal(rb.status, 0);
  assert.ok(!rb.stdout.includes(fake));
  assert.ok(rb.stdout.startsWith('***len='));
});

test('safe-inspect text masks whitespace-only lines and keeps truly empty lines', () => {
  // Negative control for the whole-line masking guarantee: a line of spaces or tabs is not
  // empty, so it must be masked like any other nonempty line; only the empty line stays as is.
  const file = path.join(tmp, 'whitespace-fixture.txt');
  const content = ['first', '   ', '\t', ' \t ', '', 'last'].join('\n') + '\n';
  fs.writeFileSync(file, content);
  const r = run(['text', file]);
  assert.equal(r.status, 0);
  const lines = r.stdout.split('\n');
  assert.equal(lines.length, 7, 'one output line per input line');
  assert.ok(lines[0].startsWith('***len='), 'first line masked');
  assert.ok(lines[1].startsWith('***len='), 'spaces-only line masked, not echoed');
  assert.ok(lines[2].startsWith('***len='), 'tab-only line masked, not echoed');
  assert.ok(lines[3].startsWith('***len='), 'mixed whitespace line masked, not echoed');
  assert.equal(lines[4], '', 'truly empty line is preserved');
  assert.ok(lines[5].startsWith('***len='), 'last line masked');
  assert.ok(!r.stdout.includes('   '), 'no run of spaces in text-mode output');
  assert.ok(!r.stdout.includes('\t'), 'no tab in text-mode output');
});

test('safe-inspect PATH negative control: a fleet call under the protected PATH lands on the tripwire', () => {
  // Proves the end-of-suite tripwire check CAN red: the fake-fleet subprocess really runs
  // (error undefined, exit exactly 1, marker received) and its record names the argv. Its
  // own dir and log keep the main tripwire record clean.
  const negDir = path.join(tmp, 'fake-fleet-negctl');
  const negLog = path.join(tmp, 'fleet-tripwire-negctl.log');
  fs.writeFileSync(negLog, '');
  mkFleetTripwire(negDir, negLog);
  const r = spawnSync('fleet', ['--probe'], { encoding: 'utf8', env: { PATH: fleetProtectedPath(negDir) } });
  assert.equal(r.error, undefined, 'the fake-fleet subprocess started');
  assert.equal(r.status, 1, 'the fake fleet exits exactly 1');
  assert.ok(r.stdout.includes('FLEET-TRIPWIRE-MARKER'), 'the fake-fleet subprocess ran (marker received)');
  assert.ok(
    fs.readFileSync(negLog, 'utf8').includes('tripwire: <--probe>'),
    'tripwire: the record names the invoked argv, so the end-of-suite check reds on it',
  );
  for (const cli of ['fleet', 'claude', 'codex', 'grok', 'agy']) {
    const w = spawnSync('/bin/sh', ['-c', 'command -v "$1"', 'sh', cli], { encoding: 'utf8', env: { PATH: fleetNodeOnly } });
    assert.notEqual(w.status, 0, `tripwire negctl: node-only PATH alone must not resolve ${cli}`);
  }
});

test('safe-inspect fleet tripwire: no child reached the fake fleet on the protected PATH', () => {
  // Runs last, after every case that ran under the protected PATH: any record means a fleet
  // call resolved to the tripwire — off this host it would have reached the real fleet.
  const log = fs.readFileSync(fleetTripwireLog, 'utf8');
  assert.equal(log, '', `tripwire: a fleet call reached the protected-PATH fake fleet (no stub covered it, a real fleet call would have fired): ${log}`);
});
