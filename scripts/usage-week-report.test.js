'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFile } = require('node:child_process');
const exec = require('node:util').promisify(execFile);
const week = '2026-W49';
const script = path.join(__dirname, 'usage-week-report.js');

async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-report-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'fleet');
  fs.writeFileSync(bin, [
    '#!/usr/bin/env node', "const fs = require('node:fs');", 'const [cmd,...args] = process.argv.slice(2);',
    "fs.appendFileSync('calls', JSON.stringify([cmd,...args])+'\\n');",
    "if (cmd === 'fetch') fs.copyFileSync(args[0],args[1],fs.constants.COPYFILE_EXCL);",
    "else if (cmd === 'send') { for (let i=2;i<args.length;i+=2) { if(args[i]!=='--attach')process.exit(7); fs.accessSync(args[i+1]); } }",
    'else process.exit(9);',
  ].join('\n'), { mode: 0o755 });
  const env = { PATH: process.env.PATH, HOME: dir, FLEET_BIN: bin, AUTOPILOT_USAGE_HOST: 'fixture',
    AUTOPILOT_USAGE_ROSTER: 'alpha,beta,absent', AUTOPILOT_USAGE_PM_TO: 'example/group/recipient' };
  const options = { cwd: dir, env };
  const run = async (...args) => (await exec(process.execPath, [script, ...args, '--state-dir', dir], options)).stdout;
  const bundle = JSON.parse((await exec(process.execPath, [path.join(__dirname, 'usage-week-collect.js'),
    '--now', '2026-12-09T00:00:00Z', '--peers-json', 'no-peers', '--directory-text', 'no-directory',
    '--skills-dir', path.join(__dirname, '../skills'), '--state-dir', dir], options)).stdout);
  function blob(obj) {
    const content = JSON.stringify(obj);
    const ref = createHash('sha256').update(content).digest('hex');
    fs.writeFileSync(path.join(dir, ref), content);
    return ref;
  }
  const calls = () => fs.readFileSync(path.join(dir, 'calls'), 'utf8').trim().split('\n').map(s => JSON.parse(s));
  const inbox = path.join(dir, 'usage-week', week);
  return { run, dir, inbox, bundle, blob, calls };
}

test('collects newest of two hosts, reports missing roster member, sends once across simultaneous builds and late add', async t => {
  const { run, inbox, bundle, blob, calls } = await setup(t);
  const make = (host, hour, count) => ({ ...bundle, host, exported_at: '2026-12-09T0' + hour + ':00:00Z',
    gates: { flag: 'measured', by_hook: { native: { value: count, flag: 'measured' } } } });
  const newer = make('alpha', 2, 3);
  const older = make('alpha', 1, 77);
  await Promise.all([older, newer, make('beta', 1, 2)].map(b => run('add', '--ref', blob(b))));
  await run('add', '--ref', blob(older));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(inbox, 'alpha.json'))), newer);
  assert.equal((await run('missing', '--week', week)).trim(), 'absent');
  assert.ok(calls().every(([c]) => c === 'fetch'));
  await Promise.all([run('build', '--week', week, '--send'), run('build', '--week', week, '--send')]);
  assert.ok(fs.existsSync(path.join(inbox, 'sent')));
  const sends = calls().filter(([cmd]) => cmd === 'send');
  assert.equal(sends.length, 1);
  const [, to, body, ...attachments] = sends[0];
  assert.equal(to, 'example/group/recipient');
  assert.match(body, /技能.*節點.*token.*閘門.*5.*實測.*缺件.*absent/i);
  assert.doesNotMatch(body, /[\r\n]|[a-f0-9]{64}/i);
  assert.deepEqual([attachments[0], attachments[2]], ['--attach', '--attach']);
  const md = fs.readFileSync(attachments[1], 'utf8');
  const json = JSON.parse(fs.readFileSync(attachments[3], 'utf8'));
  assert.deepEqual(json.missing, ['absent']);
  assert.equal((md.match(/^\|[ -]*---/gm) || []).length, 3);
  assert.match(md, /absent.*缺件/);
  assert.match(md, /native.*3 實測/);
  await run('add', '--ref', blob(make('absent', 3, 8)));
  assert.equal((await run('missing', '--week', week)).trim(), '');
  await run('build', '--week', week, '--send');
  assert.equal(calls().filter(([c]) => c === 'send').length, 1);
});

test('sample builds from named bundles only, shows unavailable cells without a fabricated zero', async t => {
  const { run, dir, inbox, bundle, blob } = await setup(t);
  const file = blob({ ...bundle, host: 'alpha' });
  const md = await run('build', '--sample', '--bundle', file, '--bundle', blob({ ...bundle, host: 'beta' }));
  assert.match(md, /樣張/);
  assert.match(md, /歸席數不到/);
  assert.match(md, /alpha/);
  assert.match(md, /beta/);
  assert.match(md, /缺件/);
  assert.equal((md.match(/^\|[ -]*---/gm) || []).length, 3);
  assert.doesNotMatch(md, /\b0\b/);
  assert.ok(!fs.existsSync(path.join(dir, 'calls')));
  assert.ok(!fs.existsSync(path.join(inbox, 'sent')));
  await assert.rejects(run('build', '--sample', '--bundle', file, '--send'));
});

test('rejects invalid ref, schema, path-like host, invalid ISO week and wrong-week attachment before filing', async t => {
  const { run, inbox, bundle, blob } = await setup(t);
  await assert.rejects(run('add', '--ref', 'invalid'));
  for (const change of [{ schema: 'other' }, { host: '../escape' }, { week: '2025-W53' },
    { week: '2026-W48' }, { exported_at: 'not-a-date' }, { body: 'PRIVATE_PAYLOAD' },
    { gates: { flag: 'measured', by_hook: { sample: { value: 'PRIVATE_PAYLOAD', flag: 'measured' } } } },
    { seats: { sample: { ...Object.values(bundle.seats)[0], args: 'PRIVATE_PAYLOAD' } } }]) {
    await assert.rejects(run('add', '--week', week, '--ref', blob({ ...bundle, ...change })));
  }
  assert.ok(!fs.existsSync(path.join(inbox, 'fixture.json')));
});


test('mixed coverage preserves measured token subtotal and leaves an all-null dispatch group unavailable', async t => {
  const { run, dir, inbox, bundle, blob } = await setup(t);
  const m = value => ({ flag: 'measured', value });
  const unknown = { flag: 'unavailable', value: null };
  const fields = Object.fromEntries(['input_tokens', 'output_tokens', 'cache_read_input_tokens',
    'cache_creation_input_tokens', 'reasoning_tokens'].map(k => [k, unknown]));
  const known = { ...fields, input_tokens: m(12), output_tokens: m(5), reasoning_tokens: m(3) };
  const sample = { ...bundle, host: 'alpha', dispatch: { flag: 'measured',
    by_engine: { engine: { model: { ...known, by_seat: { first: known } }, absent: { ...fields, by_seat: {} } } },
    unattributed: { engine: { absent: fields } } } };
  const md = await run('build', '--sample', '--bundle', blob(sample));
  assert.match(md, /first.*engine.*model.*12 實測.*5 實測.*數不到.*3 實測.*17 實測 \+ 數不到/);
  assert.match(md, /未歸席.*absent.*數不到/);
  const report = JSON.parse(fs.readFileSync(path.join(inbox, 'sample/usage-week.json')));
  assert.deepEqual(report.totals.tokens, { value: 17, flag: 'measured', partial: true });
  assert.ok(!fs.existsSync(path.join(dir, 'calls')));
});
