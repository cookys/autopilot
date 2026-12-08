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
  function run(args, liveLookup = false) {
    const out = execFileSync(process.execPath, [path.join(__dirname, 'usage-week-collect.js'),
      '--projects-dir', 'projects', '--skills-dir', 'skills', '--state-dir', 'state',
      ...(liveLookup ? [] : ['--peers-json', 'peers', '--directory-text', 'directory']), '--now', end, ...args], {
      cwd: root, env: { PATH: process.env.PATH, HOME: root, FLEET_BIN: path.join(root, 'fleet'),
        AUTOPILOT_USAGE_COURIER: liveLookup ? '' : 'local', AUTOPILOT_USAGE_HOST: 'fixture' }, encoding: 'utf8',
    });
    assert.doesNotMatch(out, /PRIVATE_PAYLOAD|stage-advance\.js/);
    return JSON.parse(out);
  }
  return { put, rows, collect: (...args) => run(args), lookup: () => run([], true), root };
}

function assistant(id, model, usage, content = [], timestamp = start) {
  return { type: 'assistant', timestamp, message: { id, model, usage, content } };
}
const call = (id, name, input) => ({ type: 'tool_use', id, name, input });
const skill = name => call('skill-' + name, 'Skill', { skill: name, args: 'PRIVATE_PAYLOAD' });
const project = 'projects/-home-<user>-projects-shared/';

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
  assert.deepEqual(s.flags.unavailable_nodes, measured(6));
  assert.deepEqual(s.flags.synthetic, measured(1));
  assert.deepEqual(s.flags.missing_usage, measured(1));
  assert.deepEqual(b.diagnostics.transcript.missing_time, measured(1));
  for (const [k, v] of Object.entries(usage)) assert.deepEqual(s.tokens_by_model.model[k], measured(2 * v));
  assert.equal(s.flags.attribution, 'measured');
  assert.equal(b.seats['fixture/-home-<user>-projects-shared'].flags.attribution, 'unavailable');
  assert.equal(b.seats['fixture/派工暫存'].flags.attribution, 'unavailable');
  assert.equal(b.seats.third.flags.attribution, 'measured');
  assert.equal(b.seats.remote, undefined);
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
  assert.deepEqual(b.seats['fixture/-home-<user>-projects-shared'].tokens_by_model.transcript.input_tokens, measured(6));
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
    guard('native', null)].join('\n'));
  put('peers', 'broken');
  put('directory', '');
  rows(project + 'parent.jsonl', assistant('m', 'model', { output_tokens: 2 }));
  const b = collect();
  assert.deepEqual(b.gates.by_hook.native, measured(1));
  assert.deepEqual(b.diagnostics.gates.missing_time, measured(1));
  assert.deepEqual(b.diagnostics.gates.malformed, measured(1));
  assert.equal(b.gates.by_hook.js?.value || 0, 0);
  assert.equal(b.seats['fixture/-home-<user>-projects-shared'].flags.attribution, 'unavailable');
  assert.deepEqual(collect('--days', '1').gates.by_hook, {});
});

test('absolute project metadata, unreadable project, valid ISO week-year and Monday default', t => {
  const { collect, put, rows } = fixture(t);
  put('directory', 'third kind=Session project=/home/<user>/projects/unique\n');
  put('projects/-home-<user>-projects-empty/.keep', '');
  rows('projects/-home-<user>-projects-unique/random.jsonl', assistant('m', 'model', { input_tokens: 1 }));
  const b = collect();
  assert.equal(b.seats.third?.flags.attribution, 'measured');
  assert.equal(b.seats['fixture/-home-<user>-projects-empty']?.flags.transcript, 'unavailable');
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
