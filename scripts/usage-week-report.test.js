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
  const env = { PATH: process.env.PATH, HOME: dir, AUTOPILOT_ACCOUNTS_DIR: path.join(dir, 'accounts'),
    FLEET_BIN: bin, AUTOPILOT_USAGE_HOST: 'fixture',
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
  assert.equal((md.match(/^## /gm) || []).length, 3);
  assert.match(md, /absent.*缺件/);
  assert.match(md, /native.*3 實測/);
  await run('add', '--ref', blob(make('absent', 3, 8)));
  assert.equal((await run('missing', '--week', week)).trim(), '');
  await run('build', '--week', week, '--send');
  assert.equal(calls().filter(([c]) => c === 'send').length, 1);
});

test('missing, build and add recover from the same invalid stored period', async t => {
  const { run, inbox, bundle, blob } = await setup(t);
  const valid = { ...bundle, host: 'alpha' };
  const file = path.join(inbox, 'alpha.json');
  fs.mkdirSync(inbox, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ ...valid, period: { ...valid.period, start: valid.period.end } }));
  const missing = ['absent', 'alpha', 'beta'];
  await t.test('missing lists the host', async () => {
    assert.deepEqual((await run('missing', '--week', week)).trim().split('\n'), missing);
  });
  await t.test('build reports the host as missing', async () => {
    await run('build', '--week', week);
    const report = JSON.parse(fs.readFileSync(path.join(inbox, 'output/usage-week.json')));
    assert.deepEqual(report.missing, missing);
    assert.deepEqual(report.bundles, []);
  });
  await t.test('add replaces the invalid file', async () => {
    await run('add', '--ref', blob(valid));
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), valid);
    assert.deepEqual((await run('missing', '--week', week)).trim().split('\n'), ['absent', 'beta']);
  });
});

test('stored bundle I/O errors propagate through missing, build and add', async t => {
  const { run, inbox, bundle, blob } = await setup(t);
  fs.mkdirSync(path.join(inbox, 'alpha.json'), { recursive: true });
  await assert.rejects(run('missing', '--week', week), /I\/O failure/);
  await assert.rejects(run('build', '--week', week), /I\/O failure/);
  await assert.rejects(run('add', '--ref', blob({ ...bundle, host: 'alpha' })), /I\/O failure/);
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
  assert.equal((md.match(/^## /gm) || []).length, 3);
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

test('token table merges direct and dispatched contributions once per seat and model', async t => {
  const { run, inbox, bundle, blob } = await setup(t);
  const m = value => ({ flag: 'measured', value });
  const direct = { input_tokens: m(2), output_tokens: m(3), cache_creation_input_tokens: m(0),
    cache_read_input_tokens: { ...m(1), partial: true } };
  const dispatched = { ...direct, input_tokens: m(7), output_tokens: { flag: 'unavailable', value: null },
    reasoning_tokens: m(1) };
  const seat = Object.values(bundle.seats)[0];
  const md = await run('build', '--sample', '--bundle', blob({ ...bundle, host: 'alpha',
    seats: { first: { ...seat, flags: { ...seat.flags, attribution: 'measured' }, tokens_by_model: { model: direct } } },
    dispatch: { flag: 'measured', by_engine: { claude: { model: { ...dispatched, by_seat: { first: dispatched } } } },
      unattributed: {} } }));
  const rows = md.split('\n').filter(line => line.includes('| claude | model |'));
  assert.equal(rows.length, 1);
  assert.match(rows[0], /first（已歸席）.*9 實測 \| 3 實測 \+ 數不到 \| 2 實測 \+ 數不到 .*14 實測 \+ 數不到/);
  const json = JSON.parse(fs.readFileSync(path.join(inbox, 'sample/usage-week.json')));
  assert.deepEqual(json.totals.tokens, { ...m(14), partial: true });
});

test('weekly skill union spans host attachments in table one', async t => {
  const { run, bundle, blob } = await setup(t);
  const seat = Object.values(bundle.seats)[0];
  const sample = (host, readable, skills) => blob({ ...bundle, host, seats: {
    member: { ...seat, skills, flags: { ...seat.flags, transcript: readable ? 'measured' : 'unavailable' } },
  } });
  const md = await run('build', '--sample', '--bundle', sample('alpha', true, { external: { flag: 'measured', value: 1 } }),
    '--bundle', sample('beta', true, {}), '--bundle', sample('absent', false, {}));
  assert.match(md, /\| alpha \| member[^\n]*\| external 1 \|/);
  assert.match(md, /\| beta \| member[^\n]*\| 另 1 個為 0 \|/);
  assert.doesNotMatch(md, /\| beta \| member[^\n]*external/);
  assert.match(md, /\| absent \| member[^\n]*\| 數不到 \|/);
  assert.doesNotMatch(md, /\| absent \| member[^\n]*external/);
});

test('skill column lists only positive counts with zero-count summary and collapses all-unavailable seats', async t => {
  const { run, bundle, blob } = await setup(t);
  const seat = Object.values(bundle.seats)[0];
  const m = value => ({ flag: 'measured', value });
  const u = { flag: 'unavailable', value: null };
  const skills = { alpha_skill: m(3), beta_skill: m(0), gamma_skill: m(1), delta_skill: m(0) };
  const unavailSkills = { alpha_skill: u, beta_skill: u, gamma_skill: u, delta_skill: u };
  const sample = {
    ...bundle,
    host: 'alpha',
    seats: {
      active: { ...seat, skills, flags: { ...seat.flags, attribution: 'measured', transcript: 'measured' } },
      quiet: { ...seat, skills: { alpha_skill: m(0), beta_skill: m(0), gamma_skill: m(0), delta_skill: m(0) },
        flags: { ...seat.flags, attribution: 'measured', transcript: 'measured' } },
      blind: { ...seat, skills: unavailSkills, flags: { ...seat.flags, attribution: 'measured', transcript: 'unavailable' } },
    },
  };
  const md = await run('build', '--sample', '--bundle', blob(sample));
  const skillSection = md.split('## 技能與節點')[1]?.split('### 直接指令')[0] || '';
  const activeRow = skillSection.split('\n').find(l => l.includes('| active（已歸席） |'));
  const quietRow = skillSection.split('\n').find(l => l.includes('| quiet（已歸席） |'));
  const blindRow = skillSection.split('\n').find(l => l.includes('| blind（已歸席） |'));
  assert.ok(activeRow && quietRow && blindRow);
  const cellOf = line => line.split('|')[3]?.trim();
  assert.equal(cellOf(activeRow), 'alpha_skill 3、gamma_skill 1；另 2 個為 0');
  assert.doesNotMatch(activeRow, /beta_skill|delta_skill/);
  assert.equal(cellOf(quietRow), '另 4 個為 0');
  assert.doesNotMatch(quietRow, /alpha_skill|beta_skill|gamma_skill|delta_skill/);
  assert.equal(cellOf(blindRow), '數不到');
  assert.doesNotMatch(blindRow, /alpha_skill|beta_skill|gamma_skill|delta_skill/);
});

test('attachment labels and diagnostic fields are checked before filing', async t => {
  const { run, inbox, bundle, blob } = await setup(t);
  const seat = Object.values(bundle.seats)[0];
  const label = 'private message text';
  const value = { value: 1, flag: 'measured' };
  const group = { input_tokens: value, by_seat: {} };
  const seatField = (key, data) => ({ seats: { first: { ...seat, [key]: data } } });
  const dispatchField = (key, data) => ({ dispatch: { ...bundle.dispatch, [key]: data } });
  const cases = [
    { seats: { [label]: seat } }, seatField('skills', { [label]: value }), seatField('nodes', { [label]: value }),
    seatField('tokens_by_model', { [label]: {} }), { gates: { ...bundle.gates, by_hook: { [label]: value } } },
    dispatchField('by_engine', { [label]: { model: group } }), dispatchField('by_engine', { runner: { [label]: group } }),
    dispatchField('by_engine', { runner: { model: { ...group, by_seat: { [label]: {} } } } }),
    dispatchField('unattributed', { [label]: { model: {} } }), dispatchField('unattributed', { runner: { [label]: {} } }),
    { diagnostics: { extra: { malformed: value } } }, { diagnostics: { transcript: { extra: value } } },
    { exported_at: '2026-12-09T00:00:00Z (private message text)' },
  ];
  for (const change of cases) {
    await assert.rejects(run('add', '--ref', blob({ ...bundle, ...change })), /invalid bundle/);
    assert.ok(!fs.existsSync(path.join(inbox, 'fixture.json')));
  }
});

test('official period must match both ISO week endpoints before replacing a submission', async t => {
  const { run, inbox, bundle, blob } = await setup(t);
  await run('add', '--ref', blob(bundle));
  for (const period of [
    { ...bundle.period, start: '2026-11-30T00:00:01Z' },
    { ...bundle.period, end: '2026-12-07T00:00:00.0009Z' },
    { ...bundle.period, end: '2026-12-06T23:59:59Z' }, null,
  ]) {
    const newer = { ...bundle, exported_at: '2026-12-10T00:00:00Z', period };
    await assert.rejects(run('add', '--week', week, '--ref', blob(newer)));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(inbox, 'fixture.json'))), bundle);
  }
  const legacy = { ...bundle, exported_at: '2026-12-11T00:00:00Z' };
  delete legacy.period;
  await run('add', '--ref', blob(legacy));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(inbox, 'fixture.json'))), legacy);
});

test('a nonexistent calendar day cannot replace a valid official submission', async t => {
  const { run, dir, bundle, blob } = await setup(t);
  const valid = { ...bundle, week: '2026-W10',
    period: { start: '2026-03-02T00:00:00Z', end: '2026-03-09T00:00:00Z', sample: false } };
  await run('add', '--ref', blob(valid));
  const newer = { ...valid, exported_at: '2026-12-10T00:00:00Z', period: { ...valid.period, start: '2026-02-30T00:00:00Z' } };
  await assert.rejects(run('add', '--ref', blob(newer)), /invalid bundle/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'usage-week', valid.week, valid.host + '.json'))), valid);
});

test('two exports in one millisecond require exact millisecond precision for inbox and sample', async t => {
  const { run, inbox, bundle, blob } = await setup(t);
  const exact = { ...bundle, exported_at: '2026-12-09T00:00:00.123000Z' };
  const first = blob(exact);
  const later = blob({ ...bundle, exported_at: '2026-12-09T00:00:00.123001Z' });
  await run('add', '--ref', first);
  await assert.rejects(run('add', '--ref', later), /invalid bundle/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(inbox, 'fixture.json'))), exact);
  await assert.rejects(run('build', '--sample', '--bundle', first, '--bundle', later), /invalid bundle/);
});

test('confirmed fleet launch failures allow retry while ambiguous sends remain pending', async t => {
  const { run, dir, inbox, calls } = await setup(t);
  const bin = path.join(dir, 'fleet');
  const pending = path.join(inbox, '.sending');
  const send = () => run('build', '--week', week, '--send');
  fs.renameSync(bin, bin + '.saved');
  await assert.rejects(send(), /fleet send failed/);
  assert.ok(!fs.existsSync(pending));
  fs.renameSync(bin + '.saved', bin);
  fs.chmodSync(bin, 0o644);
  await assert.rejects(send(), /fleet send failed/);
  assert.ok(!fs.existsSync(pending));
  fs.chmodSync(bin, 0o755);
  await send();
  await send();
  assert.equal(calls().filter(([c]) => c === 'send').length, 1);
  assert.ok(fs.existsSync(path.join(inbox, 'sent')));

  fs.writeFileSync(bin, '#!/bin/sh\nexit 9\n');
  const uncertain = () => run('build', '--week', '2026-W50', '--send');
  await assert.rejects(uncertain(), /fleet send failed/);
  assert.ok(fs.existsSync(path.join(dir, 'usage-week', '2026-W50', '.sending')));
  await assert.rejects(uncertain(), /unconfirmed delivery/);
});

test('direct dispatch command subtable shows measured counts and legacy coverage in sample Markdown', async t => {
  const { run, bundle, blob, inbox } = await setup(t);
  const seat = Object.values(bundle.seats)[0];
  const m = value => ({ value, flag: 'measured' });
  const legacy = { ...seat, flags: { ...seat.flags, transcript: 'measured' } };
  delete legacy.commands;
  const commands = { dispatch_hetero: m(0), dispatch_author: m(2), dispatch_review: m(1) };
  const sample = { ...bundle, seats: { legacy, active: { ...legacy, commands }, idle: seat } };
  await run('build', '--sample', '--bundle', blob(sample));
  const md = fs.readFileSync(path.join(inbox, 'sample/usage-week.md'), 'utf8');
  const subtable = md.split('### 直接指令')[1]?.split('## Token')[0];
  assert.ok(subtable);
  assert.match(subtable, /dispatch_hetero \| dispatch_author \| dispatch_review/);
  assert.match(subtable, /active[^\n]*\| 0 實測 \| 2 實測 \| 1 實測/);
  for (const key of ['legacy', 'idle']) assert.match(subtable, new RegExp(key + '[^\\n]*數不到 \\| 數不到 \\| 數不到'));
  const bad = { ...legacy, commands: { ...commands, unknown: m(0) } };
  await assert.rejects(run('add', '--ref', blob({ ...bundle, seats: { active: bad } })), /invalid bundle/);
});

test('conclusion adds highlights section after summary only for seats with measured skills below one tenth of measured direct commands', async t => {
  const { run, bundle, blob } = await setup(t);
  const seat = Object.values(bundle.seats)[0];
  const m = value => ({ flag: 'measured', value });
  const u = { flag: 'unavailable', value: null };
  const mk = (skills, commands, transcript = 'measured') => ({
    ...seat,
    skills,
    commands,
    flags: { ...seat.flags, attribution: 'measured', transcript },
  });
  const matchedBundle = {
    ...bundle,
    host: 'alpha',
    seats: {
      bypass: mk({ dev: m(1), other: m(0) }, { dispatch_hetero: m(5), dispatch_author: m(4), dispatch_review: m(2) }),
      border: mk({ dev: m(1), other: m(0) }, { dispatch_hetero: m(5), dispatch_author: m(3), dispatch_review: m(2) }),
      unavail_cmd: mk({ dev: m(0), other: m(0) }, { dispatch_hetero: m(20), dispatch_author: m(5), dispatch_review: u }),
      partial_cmd: mk({ dev: m(0), other: m(0) }, { dispatch_hetero: { ...m(20), partial: true }, dispatch_author: m(5), dispatch_review: m(1) }),
      unavail_skill: mk({ dev: u, other: u }, { dispatch_hetero: m(20), dispatch_author: m(5), dispatch_review: m(1) }, 'unavailable'),
    },
  };
  const md = await run('build', '--sample', '--bundle', blob(matchedBundle));
  const intro = md.split('## 技能與節點')[0];
  assert.match(intro, /缺件[^\n]*\n\n重點/);
  assert.match(intro, /bypass（已歸席）：技能 1 次，直接指令 11 次，流程大多繞過技能直接叫腳本/);
  assert.doesNotMatch(intro, /border|unavail_cmd|partial_cmd|unavail_skill/);
  assert.equal((md.match(/^## /gm) || []).length, 3);

  const noneBundle = {
    ...bundle,
    host: 'alpha',
    seats: {
      border: matchedBundle.seats.border,
      unavail_cmd: matchedBundle.seats.unavail_cmd,
    },
  };
  const mdNone = await run('build', '--sample', '--bundle', blob(noneBundle));
  assert.doesNotMatch(mdNone, /重點|流程大多繞過技能直接叫腳本/);
});

test('token exclusion counts render as per-seat notes below token table and never as table rows', async t => {
  const { run, inbox, bundle, blob } = await setup(t);
  const seat = Object.values(bundle.seats)[0];
  const m = value => ({ flag: 'measured', value });
  const usage = { input_tokens: m(10), output_tokens: m(5), cache_read_input_tokens: m(0), cache_creation_input_tokens: m(0) };
  const mk = (attribution, synthetic, missingUsage, tokensByModel = {}) => ({
    ...seat,
    tokens_by_model: tokensByModel,
    flags: { ...seat.flags, attribution, transcript: 'measured', synthetic: m(synthetic), missing_usage: m(missingUsage) },
  });
  const sample = {
    ...bundle,
    host: 'alpha',
    seats: {
      first: mk('measured', 3, 2, { model: usage }),
      second: mk('unavailable', 1, 0),
      clean: mk('measured', 0, 0, { model: usage }),
    },
  };
  const md = await run('build', '--sample', '--bundle', blob(sample));
  const tokenSection = md.split('## Token')[1]?.split('## 閘門')[0] || '';
  const lines = tokenSection.split('\n').map(l => l.trim()).filter(Boolean);
  const tableRows = lines.filter(l => l.startsWith('|'));
  const noteLines = lines.filter(l => !l.startsWith('|'));
  for (const row of tableRows) {
    assert.doesNotMatch(row, /排除筆數|合成|缺 usage/);
  }
  assert.deepEqual(noteLines, [
    'first（已歸席） 排除：合成 3、缺 usage 2',
    'second（歸席數不到） 排除：合成 1、缺 usage 0',
    'clean（已歸席） 排除：合成 0、缺 usage 0',
  ]);
  assert.match(tokenSection, /缺 usage 2 {2}\n/);
  const report = JSON.parse(fs.readFileSync(path.join(inbox, 'sample/usage-week.json'), 'utf8'));
  assert.equal(report.totals.tokens.partial, true);
});

test('waive_count: the collect reads the hook decision log and the report shows the waived count', async t => {
  const { run, dir, inbox, blob } = await setup(t);
  const collect = async () => JSON.parse((await exec(process.execPath, [path.join(__dirname, 'usage-week-collect.js'),
    '--now', '2026-12-09T00:00:00Z', '--peers-json', 'no-peers', '--directory-text', 'no-directory',
    '--skills-dir', path.join(__dirname, '../skills'), '--state-dir', dir],
    { cwd: dir, env: { PATH: process.env.PATH, HOME: dir, AUTOPILOT_USAGE_HOST: 'fixture' } })).stdout);
  fs.writeFileSync(path.join(dir, 'hook-log.jsonl'), [
    // one waive = two rows: the waive_accept plus its post-mode receipt row (pre-seat log row: no seat field)
    JSON.stringify({ hook: 'pm-terminal-call-guard', rule: 'waive_accept', decision: 'allow', intercepted: false, at: '2026-12-01T10:00:00Z' }),
    JSON.stringify({ hook: 'pm-terminal-call-guard', rule: 'waive_followup_missing', decision: 'allow', intercepted: false, at: '2026-12-02T11:00:00Z' }),
    // not waive rows: another rule, another hook, a block, another week
    JSON.stringify({ hook: 'pm-terminal-call-guard', rule: 'prefix-unknown', decision: 'allow', intercepted: false, at: '2026-12-03T12:00:00Z' }),
    JSON.stringify({ hook: 'class-close-guard', rule: 'waive_accept', decision: 'allow', intercepted: false, at: '2026-12-03T13:00:00Z' }),
    JSON.stringify({ hook: 'pm-terminal-call-guard', rule: 'waive_accept', decision: 'block', intercepted: true, at: '2026-12-03T14:00:00Z' }),
    JSON.stringify({ hook: 'pm-terminal-call-guard', rule: 'waive_accept', decision: 'allow', intercepted: false, at: '2026-11-20T10:00:00Z' }),
    '',
  ].join('\n'));
  const collected = await collect();
  // the waive_followup_missing receipt row describes the same waive and must not count a second time;
  // a log row without a seat field lands on the `unknown` seat
  assert.deepEqual(collected.waive, { by_seat: { unknown: { value: 1, flag: 'measured' } }, flag: 'measured' });
  // two seats, one waive each (accept + its own receipt row): the counts split per seat, 1 and 1
  fs.writeFileSync(path.join(dir, 'hook-log.jsonl'), [
    JSON.stringify({ hook: 'pm-terminal-call-guard', rule: 'waive_accept', decision: 'allow', intercepted: false, seat: 'alpha/one', at: '2026-12-01T10:00:00Z' }),
    JSON.stringify({ hook: 'pm-terminal-call-guard', rule: 'waive_followup', decision: 'allow', intercepted: false, seat: 'alpha/one', at: '2026-12-01T10:00:01Z' }),
    JSON.stringify({ hook: 'pm-terminal-call-guard', rule: 'waive_accept', decision: 'allow', intercepted: false, seat: 'alpha/two', at: '2026-12-02T11:00:00Z' }),
    JSON.stringify({ hook: 'pm-terminal-call-guard', rule: 'waive_followup_missing', decision: 'allow', intercepted: false, seat: 'alpha/two', at: '2026-12-02T11:00:01Z' }),
    '',
  ].join('\n'));
  const recollected = await collect();
  assert.deepEqual(recollected.waive, {
    by_seat: { 'alpha/one': { value: 1, flag: 'measured' }, 'alpha/two': { value: 1, flag: 'measured' } },
    flag: 'measured',
  });
  await run('add', '--ref', blob({ ...recollected, host: 'alpha' }));
  await run('build', '--week', week);
  const md = fs.readFileSync(path.join(inbox, 'output', 'usage-week.md'), 'utf8');
  assert.match(md, /waive 放行/);
  assert.match(md, /\| alpha \| 數不到 \| alpha\/one 1 實測<br>alpha\/two 1 實測 \| 數不到 \|\n/);
  await run('add', '--ref', blob({ ...collected, host: 'beta', waive: { by_seat: { legacy: { value: 5, flag: 'measured' } }, flag: 'measured' } }));
  // a bundle collected before the waive field existed renders as 數不到, not a fabricated zero
  await run('add', '--ref', blob({ ...collected, host: 'gamma', waive: undefined }));
  await run('build', '--week', week);
  const md2 = fs.readFileSync(path.join(inbox, 'output', 'usage-week.md'), 'utf8');
  assert.match(md2, /\| alpha \| 數不到 \| alpha\/one 1 實測<br>alpha\/two 1 實測 \| 數不到 \|\n/);
  assert.match(md2, /\| beta \| 數不到 \| legacy 5 實測 \| 數不到 \|\n/);
  assert.match(md2, /\| gamma \| 數不到 \| 數不到 \| 數不到 \|\n/);
});
