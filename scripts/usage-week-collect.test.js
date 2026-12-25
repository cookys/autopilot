'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const start = '2026-11-30T00:00:00Z';
const end = '2026-12-07T00:00:00Z';
const epoch = Date.parse(start) / 1000;
const measured = value => ({ value, flag: 'measured' });
const unavailable = { value: null, flag: 'unavailable' };

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-week-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  function put(file, body) {
    const dest = path.join(root, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, body);
  }
  function rows(file, ...items) {
    put(file, items.map(x => JSON.stringify(x)).join('\n') + '\n');
  }
  put('skills/unused/SKILL.md', '');
  put('peers', JSON.stringify({ members: [
    { member: 'first', sub: 'parent', courier: 'local' },
    { member: 'second', sub: 'elsewhere', courier: 'local' },
    { member: 'remote', sub: 'foreign', courier: 'other' },
  ] }));
  put('directory', 'first kind=Session project=shared\nsecond kind=Session project=shared\nthird kind=Session project=unique\n');
  function run(args, liveLookup = false, nodeArgs = []) {
    const out = execFileSync(process.execPath, [...nodeArgs, path.join(__dirname, 'usage-week-collect.js'),
      '--projects-dir', 'projects', '--skills-dir', 'skills', '--state-dir', 'state',
      ...(liveLookup ? [] : ['--peers-json', 'peers', '--directory-text', 'directory']), '--now', end, ...args], {
      cwd: root, env: { PATH: process.env.PATH, HOME: root, AUTOPILOT_ACCOUNTS_DIR: path.join(root, 'accounts'), FLEET_BIN: path.join(root, 'fleet'),
        AUTOPILOT_USAGE_COURIER: liveLookup ? '' : 'local', AUTOPILOT_USAGE_HOST: 'fixture' }, encoding: 'utf8',
    });
    assert.doesNotMatch(out, /PRIVATE_PAYLOAD|stage-advance\.js/);
    return JSON.parse(out);
  }
  return { put, rows, run, collect: (...args) => run(args), lookup: () => run([], true), root };
}

function assistant(id, model, usage, content = [], timestamp = start) {
  return { type: 'assistant', timestamp, message: { id, model, usage, content } };
}
const call = (id, name, input) => ({ type: 'tool_use', id, name, input });
const skill = name => call('skill-' + name, 'Skill', { skill: name, args: 'PRIVATE_PAYLOAD' });
const project = 'projects/shared/';

test('recursive transcripts, local attribution, counters, UTC window and paired stage results', t => {
  const { collect, rows } = fixture(t);
  const bash = (id, args = '--to verify') => call(id, 'Bash', { command: 'node "/repo/scripts/stage-advance.js" ' + args });
  const tools = [skill('autopilot:learn'), skill('vendor:extra'), bash('ok'), bash('same'), bash('denied'),
    bash('missing'), bash('bad'), bash('coarse', '--coarse build'), bash('resume', '--resume-from old')];
  tools.push(call('mention', 'Bash', { command: 'cat scripts/stage-advance.js' }));
  const results = Object.entries({ mention: { allowed: true, from: 'plan', to: 'verify' }, ok: { allowed: true, from: 'implement', to: 'verify' },
    same: { allowed: true, from: 'plan', to: 'plan' }, denied: { allowed: false, from: 'plan', to: 'verify' },
    coarse: { allowed: true, coarse_stage: 'build' }, resume: { allowed: true, resumed_from: 'old' },
    unrelated: { allowed: true, from: 'plan', to: 'verify' }, bad: 'PRIVATE_PAYLOAD' })
    .reverse().map(([id, v]) => ({ type: 'tool_result', tool_use_id: id,
      content: [{ type: 'text', text: typeof v === 'string' ? v : JSON.stringify(v) }] }));
  const usage = { input_tokens: 2, output_tokens: 3, cache_read_input_tokens: 4, cache_creation_input_tokens: 5 };
  rows(project + 'parent.jsonl', assistant('m', 'model', usage, tools),
    assistant('m', 'model', usage), assistant('fake', '<synthetic>', usage),
    assistant('unknown', 'model', undefined), { type: 'user', timestamp: start, message: { content: results } },
    assistant('late', 'model', usage, [skill('outside')], end), { type: 'assistant' });
  rows(project + 'parent/subagents/agent-child.jsonl', assistant('child', 'model', usage, [skill('plugin:learn')]));
  rows(project + 'foreign.jsonl', assistant('another', 'other', usage));
  rows('projects/-home-<user>-projects-unique/nested/random.jsonl', assistant('unique', 'other', usage));
  rows('projects/-fast-user-wt-work/parent.jsonl', assistant('temp', 'other', usage));
  const b = collect();
  assert.equal(b.schema, 'usage-week-bundle/1');
  assert.equal(b.week, '2026-W49');
  const s = b.seats.first;
  assert.deepEqual(s.skills.learn, measured(2));
  assert.deepEqual(s.skills.extra, measured(1));
  assert.deepEqual(s.skills.unused, measured(0));
  assert.equal(s.skills.outside, undefined);
  assert.deepEqual(s.nodes.verify, measured(1));
  assert.deepEqual(s.nodes.implement, measured(0));
  assert.deepEqual(s.flags.unavailable_nodes, measured(2));
  assert.deepEqual(s.flags.synthetic, measured(1));
  assert.deepEqual(s.flags.missing_usage, measured(1));
  assert.deepEqual(b.diagnostics.transcript.missing_time, measured(1));
  for (const [k, v] of Object.entries(usage)) assert.deepEqual(s.tokens_by_model.model[k], measured(2 * v));
  assert.equal(s.flags.attribution, 'measured');
  assert.equal(b.seats['fixture/shared'].flags.attribution, 'unavailable');
  assert.equal(b.seats['fixture/派工暫存'].flags.attribution, 'unavailable');
  assert.equal(b.seats.third.flags.attribution, 'measured');
  assert.equal(b.seats.remote, undefined);
});

test('quoted coarse and resume options apply only to their stage invocation', t => {
  const { collect, rows } = fixture(t);
  const bash = (id, args) => call(id, 'Bash', { command: 'node scripts/stage-advance.js ' + args });
  rows(project + 'parent.jsonl', assistant('calls', 'model', {}, [
    bash('coarse', "'--coarse' build"), bash('resume', '"--resume-from" old'),
    bash('real', "--to verify && echo '--coarse'"),
  ]), { type: 'user', timestamp: start, message: { content: [
    { type: 'tool_result', tool_use_id: 'coarse', content: '{"allowed":true,"coarse_stage":"build"}' },
    { type: 'tool_result', tool_use_id: 'resume', content: '{"allowed":true,"resumed_from":"old"}' },
  ] } }, stageResult('real', start));
  const s = collect().seats.first;
  assert.deepEqual(s.nodes.verify, measured(1));
  assert.deepEqual(s.flags.unavailable_nodes, measured(0));
});

test('ledger selects the last row before dates, prefers measured provider usage, resolves requester', t => {
  const { collect, rows } = fixture(t);
  for (const sid of ['parent', 'fallback']) rows(project + sid + '.jsonl', assistant(sid, 'transcript', { input_tokens: 6 }));
  const run = { run_id: 'r', provider_session_id: 'parent', requester: { session_id: 'parent' },
    started_at: epoch, runner: 'requested', model: 'request', served_by: { runner: 'served', model: 'actual' } };
  rows('state/dispatch-usage-202611.jsonl', { ...run, usage: { input_tokens: 700 } },
    { ...run, run_id: 'moved', started_at: epoch, usage: { output_tokens: 900 } });
  rows('state/dispatch-usage-202612.jsonl', { ...run, usage: { input_tokens: 8 } },
    { ...run, run_id: 'moved', started_at: epoch + 604800, ended_at: epoch },
    { ...run, run_id: 'lost', started_at: null, ended_at: epoch, provider_session_id: 'fallback', usage: { input_tokens: null } },
    { run_id: 'null', ended_at: epoch, runner: 'unknown-runner', model: 'unknown-model', usage: { output_tokens: null } },
    { run_id: 'no-date' });
  const b = collect('--week', '2026-W49');
  assert.deepEqual(b.seats.first.tokens_by_model, {});
  assert.deepEqual(b.seats['fixture/shared'].tokens_by_model.transcript.input_tokens, measured(6));
  const g = b.dispatch.by_engine.served.actual;
  assert.deepEqual(g.by_seat.first.input_tokens, measured(8));
  assert.deepEqual(g.input_tokens, measured(8));
  assert.deepEqual(g.output_tokens, unavailable);
  assert.deepEqual(b.dispatch.unattributed['unknown-runner']['unknown-model'].input_tokens, unavailable);
  assert.deepEqual(b.diagnostics.dispatch.missing_time, measured(1));
});

test('missing, readable zero, corrupt and native guards, both fleet lookups unavailable, rolling days', t => {
  const { collect, rows, put } = fixture(t);
  const absent = collect();
  assert.equal(absent.gates.flag, 'unavailable');
  assert.equal(absent.dispatch.flag, 'unavailable');
  assert.deepEqual(Object.values(absent.seats)[0].skills.unused, unavailable);
  put('state/guard-stats.jsonl', '');
  assert.equal(collect().gates.flag, 'measured');
  const guard = (hook, at, result = 'block') => JSON.stringify({ hook, at, result });
  put('state/guard-stats.jsonl', ['broken', guard('native', start), guard('js', end), guard('js', start, 'allow'),
    guard('native', null),
    // a process row is not a guard row: with at:null it must not count as one more missing time (反例: drop the kind check)
    JSON.stringify({ kind: 'proc', hook: 'native', at: null, cpu_s: 0.1, path: 'fast' })].join('\n'));
  put('peers', 'broken');
  put('directory', '');
  rows(project + 'parent.jsonl', assistant('m', 'model', { output_tokens: 2 }));
  const b = collect();
  assert.deepEqual(b.gates.by_hook.native, measured(1));
  assert.deepEqual(b.diagnostics.gates.missing_time, measured(1));
  assert.deepEqual(b.diagnostics.gates.malformed, measured(1));
  assert.equal(b.gates.by_hook.js?.value || 0, 0);
  assert.equal(b.seats['fixture/shared'].flags.attribution, 'unavailable');
  assert.deepEqual(collect('--days', '1').gates.by_hook, {});
});

test('absolute project metadata, unreadable project, valid ISO week-year and Monday default', t => {
  const { collect, put, rows } = fixture(t);
  put('directory', 'third kind=Session project=/home/<user>/projects/unique\n');
  put('projects/empty/.keep', '');
  rows('projects/-home-<user>-projects-unique/random.jsonl', assistant('m', 'model', { input_tokens: 1 }));
  const b = collect();
  assert.equal(b.seats.third?.flags.attribution, 'measured');
  assert.equal(b.seats['fixture/empty']?.flags.transcript, 'unavailable');
  assert.equal(collect('--now', '2021-01-04T00:00:00Z').week, '2020-W53');
  assert.deepEqual(collect('--days', '2').period, { start: '2026-12-05T00:00:00.000Z',
    end: '2026-12-07T00:00:00.000Z', sample: true });
});

test('fleet executable consults local identity, shows seats without files and survives total fleet failure', t => {
  const { root, lookup, put, rows } = fixture(t);
  rows(project + 'parent.jsonl', assistant('p', 'model', { input_tokens: 1 }, [skill('observed')]));
  const fail = lookup();
  assert.equal(fail.seats['fixture/' + project.split('/')[1]].flags.attribution, 'unavailable');
  put('peers', JSON.stringify({ members: [
    { namespace: 'example', courier: 'local', member: 'first', sub: 'parent' },
    { namespace: 'example', courier: 'local', member: 'idle', sub: 'idle-id' },
    { namespace: 'example', courier: 'remote', member: 'foreign', sub: 'parent' },
  ] }));
  put('fleet', [
    '#!/bin/sh', 'echo "$*" >> calls', 'case "$*" in', "'peers --json') cat peers ;;",
    "'directory --local') exit 4 ;;", "'whoami') echo 'namespace: example'; echo 'courier: local' ;;",
    '*) exit 5 ;;', 'esac',
  ].join('\n'));
  fs.chmodSync(path.join(root, 'fleet'), 0o755);
  const b = lookup();
  assert.deepEqual(fs.readFileSync(path.join(root, 'calls'), 'utf8').trim().split('\n').sort(),
    ['directory --local', 'peers --json', 'whoami']);
  assert.deepEqual(b.seats.first.skills.observed, measured(1));
  assert.equal(b.seats.idle?.flags.transcript, 'unavailable');
  assert.deepEqual(b.seats.idle.skills.unused, unavailable);
  assert.equal(b.seats.foreign, undefined);
});

test('observed stage destinations survive graph changes and result order', t => {
  const { rows, collect } = fixture(t);
  rows(project + 'parent.jsonl',
    { type: 'user', timestamp: start, message: { content: [{ type: 'tool_result', tool_use_id: 'stage',
      content: JSON.stringify({ allowed: true, from: 'plan', to: 'historical' }) }] } },
    assistant('id', 'model', {}, [call('stage', 'Bash', { command: 'cd repo && node scripts/stage-advance.js --to historical' })]));
  assert.deepEqual(collect().seats.first.nodes.historical, measured(1));
});

test('ledger coverage requires each UTC month intersecting the half-open week', t => {
  const { collect, put } = fixture(t);
  put('state/dispatch-usage-202610.jsonl', '');
  assert.equal(collect('--week', '2026-W50').dispatch.flag, 'unavailable');
  put('state/dispatch-usage-202612.jsonl', '');
  assert.equal(collect('--week', '2026-W49').dispatch.flag, 'unavailable');
  assert.equal(collect('--week', '2026-W50').dispatch.flag, 'measured');
  put('state/dispatch-usage-202611.jsonl', '');
  assert.equal(collect('--week', '2026-W49').dispatch.flag, 'measured');
});

test('an unreadable historical ledger does not reduce coverage of a readable reporting month', t => {
  const { run, put } = fixture(t);
  put('state/dispatch-usage-202610.jsonl', '');
  put('state/dispatch-usage-202612.jsonl', '');
  // Remove the listed file just before open. This produces a real read error even as root.
  put('expire-ledger.cjs', [
    "const fs = require('node:fs');",
    'const open = fs.createReadStream;',
    'fs.createReadStream = (file, options) => {',
    "  if (file.endsWith('dispatch-usage-202610.jsonl')) fs.unlinkSync(file);",
    '  return open(file, options);',
    '};',
  ].join('\n'));
  assert.equal(run(['--week', '2026-W50'], false, ['--require', './expire-ledger.cjs']).dispatch.flag, 'measured');
});

test('provider overlap is resolved before adjacent reports partition both sources', t => {
  const { collect, rows } = fixture(t);
  const run = { run_id: 'dispatch', runner: 'claude', model: 'model', started_at: Date.parse(end) / 1000 - 1 };
  rows('state/dispatch-usage-202612.jsonl', { ...run, provider_session_id: 'parent', usage: { input_tokens: 7 } },
    { ...run, run_id: 'fallback', model: 'fallback', provider_session_id: 'elsewhere', usage: {} });
  for (const sid of ['parent', 'elsewhere']) {
    rows(project + sid + '.jsonl', assistant(sid, 'model', { input_tokens: 7 }, [], end));
  }
  const before = collect('--week', '2026-W49');
  const after = collect('--week', '2026-W50');
  assert.deepEqual(before.dispatch.by_engine.claude.model.input_tokens, measured(7));
  assert.deepEqual(after.dispatch.by_engine, {});
  assert.deepEqual(after.seats.first.tokens_by_model, {});
  assert.equal(before.dispatch.by_engine.claude.fallback, undefined);
  assert.deepEqual(after.seats.second.tokens_by_model.model.input_tokens, measured(7));
});

test('a ledger-covered copy suppresses a message across session files in either scan order', t => {
  const { collect, rows } = fixture(t);
  const sunday = '2026-12-06T23:59:59Z';
  const copy = (id, timestamp = end) => assistant(id, 'model', { input_tokens: 7 }, [], timestamp);
  rows('state/dispatch-usage-202611.jsonl');
  rows('state/dispatch-usage-202612.jsonl', { run_id: 'r', provider_session_id: 'parent',
    started_at: Date.parse(sunday) / 1000, runner: 'claude', model: 'model', usage: { input_tokens: 21 } });
  rows(project + 'a.jsonl', copy('covered-last'));
  rows(project + 'parent.jsonl', copy('covered-first'), copy('covered-last'), copy('earlier-week', sunday));
  rows(project + 'z.jsonl', copy('covered-first'), copy('earlier-week'));
  const before = collect('--week', '2026-W49');
  const after = collect('--week', '2026-W50');
  assert.deepEqual(before.dispatch.by_engine.claude.model.input_tokens, measured(21));
  assert.deepEqual(after.dispatch.by_engine, {});
  for (const b of [before, after]) {
    for (const s of Object.values(b.seats)) assert.deepEqual(s.tokens_by_model, {});
  }
});

const stageCall = id => call(id, 'Bash', { command: 'node scripts/stage-advance.js --to verify' });
const stageResult = (id, timestamp) => ({ type: 'user', timestamp, message: { content: [
  { type: 'tool_result', tool_use_id: id, content: JSON.stringify({ allowed: true, from: 'implement', to: 'verify' }) },
] } });

test('stage results own the transition week across the Monday boundary', t => {
  const { collect, rows } = fixture(t);
  const undated = assistant('no-date', 'model', {}, [stageCall('linked'), stageCall('unmatched')]);
  delete undated.timestamp;
  rows(project + 'parent.jsonl', undated, assistant('sun', 'model', {}, [stageCall('stage')], '2026-12-06T23:59:59Z'),
    assistant('no-date', 'model', {}, [stageCall('unmatched')], '2026-12-06T23:59:59Z'),
    stageResult('stage', end), stageResult('linked', end));
  const sunday = collect('--week', '2026-W49').seats.first;
  const monday = collect('--week', '2026-W50').seats.first;
  assert.deepEqual(sunday.flags.unavailable_nodes, measured(1));
  assert.deepEqual(sunday.nodes.verify, measured(0));
  assert.deepEqual(monday.nodes.verify, measured(2));
  assert.deepEqual(monday.flags.unavailable_nodes, measured(0));
});

for (const [outcome, result] of Object.entries({
  denial: { allowed: false }, 'same-node update': { allowed: true, from: 'verify', to: 'verify' },
  transition: { allowed: true, from: 'implement', to: 'verify' },
})) {
  test('a dated call with an undated ' + outcome + ' contributes zero unavailable nodes', t => {
    const { collect, rows } = fixture(t);
    rows(project + 'parent.jsonl', assistant('calls', 'model', {}, [stageCall('stage')]),
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'stage', content: JSON.stringify(result) }] } });
    const bundle = collect();
    const seat = bundle.seats.first;
    assert.deepEqual(bundle.diagnostics.transcript.missing_time, measured(1));
    assert.deepEqual(seat.flags.unavailable_nodes, measured(0));
    assert.deepEqual(seat.nodes.verify, measured(0));
  });
}

for (const datedFirst of [false, true]) {
  test('a dated transition copy owns the week when read ' + (datedFirst ? 'first' : 'last'), t => {
    const { collect, rows } = fixture(t);
    const undated = stageResult('stage');
    const dated = stageResult('stage', end);
    rows(project + 'parent.jsonl', assistant('calls', 'model', {}, [stageCall('stage')]),
      ...(datedFirst ? [dated, undated] : [undated, dated]));
    const callWeek = collect('--week', '2026-W49').seats.first;
    const resultWeek = collect('--week', '2026-W50').seats.first;
    assert.deepEqual(callWeek.nodes.verify, measured(0));
    assert.deepEqual(resultWeek.nodes.verify, measured(1));
    assert.deepEqual(callWeek.flags.unavailable_nodes, measured(0));
    assert.deepEqual(resultWeek.flags.unavailable_nodes, measured(0));
  });
}

test('an undecodable result copy preserves an earlier denial or transition and its week', t => {
  const { collect, rows } = fixture(t);
  const result = (id, content) => ({ type: 'tool_result', tool_use_id: id, content });
  rows(project + 'parent.jsonl', assistant('calls', 'model', {}, [stageCall('denied'), stageCall('ok')]),
    { type: 'user', timestamp: start, message: { content: [result('denied', '{"allowed":false}')] } },
    stageResult('ok', start));
  rows(project + 'z.jsonl', { type: 'user', timestamp: end, message: { content: [
    result('denied', 'unreadable'), result('ok', 'unreadable'),
  ] } });
  const before = collect('--week', '2026-W49').seats.first;
  const after = collect('--week', '2026-W50').seats.first;
  assert.deepEqual(before.nodes.verify, measured(1));
  assert.deepEqual(before.flags.unavailable_nodes, measured(0));
  assert.deepEqual(after.flags.unavailable_nodes, measured(0));
});

test('transcript copies share activity identities and pair results from either file', t => {
  const { rows, collect } = fixture(t);
  const msg = assistant('original', 'model', {}, [skill('vendor:extra'), stageCall('both'), stageCall('split')]);
  rows(project + 'parent.jsonl', msg, stageResult('both', start));
  rows(project + 'parent/subagents/agent-copy.jsonl', msg, stageResult('both', start), stageResult('split', start),
    assistant('distinct', 'model', {}, [skill('vendor:extra')]));
  const s = collect().seats.first;
  assert.deepEqual(s.skills.extra, measured(2));
  assert.deepEqual(s.nodes.verify, measured(2));
  assert.deepEqual(s.flags.unavailable_nodes, measured(0));
});

test('weekly skill union fills readable and unavailable seats', t => {
  const { rows, collect } = fixture(t);
  rows(project + 'parent.jsonl', assistant('id', 'model', {}, [skill('vendor:extra')]));
  rows('projects/-home-<user>-projects-unique/random.jsonl', assistant('other', 'model', {}));
  const { seats } = collect();
  assert.deepEqual(seats.first.skills.extra, measured(1));
  assert.deepEqual(seats.third.skills.extra, measured(0));
  assert.deepEqual(seats.second.skills.extra, unavailable);
});

test('a directory-only seat without a transcript has unavailable direct command counts', t => {
  const { put, collect } = fixture(t);
  put('directory', 'listed kind=Session project=unobserved\n');
  const { seats } = collect();
  assert.ok(seats.listed, 'directory-only seat is present');
  assert.deepEqual(seats.listed.commands, {
    dispatch_hetero: unavailable, dispatch_author: unavailable, dispatch_review: unavailable,
  });
});

test('direct dispatch commands count Bash tool uses once across copies in their own week', t => {
  const { rows, collect } = fixture(t);
  const bash = (id, command) => call(id, 'Bash', { command });
  const msg = assistant('cmds', 'model', {}, [
    bash('two', 'scripts/dispatch-hetero.sh && dispatch-author && dispatch-author'), bash('review', 'dispatch-review.sh'),
    call('other', 'Read', { command: 'dispatch-review' }), bash('none', 'dispatch-explore'),
  ]);
  const placeholder = assistant('cmds', 'model', {}, [call('two', 'Bash', {})]);
  rows(project + 'parent.jsonl', placeholder, msg, assistant('late', 'model', {}, [bash('next', 'dispatch-review')], end),
    { type: 'user', timestamp: start, message: { content: [bash('user', 'dispatch-author')] } });
  rows(project + 'parent/subagents/agent-copy.jsonl', placeholder, msg);
  rows('projects/-home-<user>-projects-unique/random.jsonl', assistant('idle', 'model', {}));
  const { seats } = collect('--week', '2026-W49');
  const expected = (h, a, r) => ({ dispatch_hetero: h, dispatch_author: a, dispatch_review: r });
  assert.deepEqual(seats.first.commands, expected(measured(1), measured(1), measured(1)));
  assert.deepEqual(seats.third.commands, expected(measured(0), measured(0), measured(0)));
  assert.deepEqual(seats.second.commands, expected(unavailable, unavailable, unavailable));
  assert.deepEqual(collect('--week', '2026-W50').seats.first.commands, expected(measured(0), measured(0), measured(1)));
});
