'use strict';
// Tests for scripts/lib/readback-gate.js — the read-only readback rail's pure decision library.
// Run: timeout 120 node scripts/tests/readback-gate.test.js
// Negative control: READBACK_MUTANT=1 replaces checkArgv with an allow-everything stub and the
// §6 case-2 refusal cases must go RED (they assert the gate refuses). See the mutant block below.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MUTANT = process.env.READBACK_MUTANT === '1';

// The library under test. In mutant mode, load a copy whose checkArgv is stubbed to allow
// everything, so the refusal cases flip red (the negative control for "white-list removed").
let gate;
if (MUTANT) {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'readback-gate.js'), 'utf8');
  const mutated = src.replace(
    'function checkArgv(argv, opts = {}) {',
    'function checkArgv(argv, opts = {}) {\n  if (Array.isArray(argv) && argv.length > 0) return { ok: true, argv: argv.slice() };'
  );
  assert(mutated.includes('return { ok: true, argv: argv.slice() };'), 'mutant injection point missing');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rbg-mutant-'));
  const file = path.join(tmp, 'readback-gate.js');
  fs.writeFileSync(file, mutated);
  gate = require(file);
  test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
} else {
  gate = require('../lib/readback-gate');
}

// Fixture repo: a temp dir with one real file, used as repoRoot.
const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'rbg-repo-'));
fs.writeFileSync(path.join(repo, 'readme.txt'), 'fixture\n');
fs.mkdirSync(path.join(repo, 'sub'));
fs.writeFileSync(path.join(repo, 'sub', 'inner.txt'), 'inner\n');
test.after(() => fs.rmSync(repo, { recursive: true, force: true }));

// Task ids: 26 chars from the fleet ULID alphabet (no I, L, O, U), never real.
const TASK = '01M9RBGATX0000000000000000';
const OTHER = '01M9RDGATY0000000000000000';
const opts = { taskId: TASK, repoRoot: repo };

// ---- FLEET_READ_SHAPES ------------------------------------------------------------------------------

test('FLEET_READ_SHAPES holds exactly the two fleet read shapes', () => {
  assert.strictEqual(gate.FLEET_READ_SHAPES.length, 2);
  const shapes = gate.FLEET_READ_SHAPES.map((s) => s.argv.join(' '));
  assert.ok(shapes.includes('fleet task show <id> --json'), shapes.join('|'));
  assert.ok(shapes.includes('fleet task done-when <id> show'), shapes.join('|'));
  for (const s of gate.FLEET_READ_SHAPES) {
    assert.strictEqual(typeof s.idSlot, 'number');
    assert.strictEqual(s.argv[s.idSlot], '<id>');
  }
});

// ---- checkArgv: accepted shapes ---------------------------------------------------------------------

test('checkArgv accepts the two fleet reads with the pinned task id', () => {
  const r1 = gate.checkArgv(['fleet', 'task', 'show', TASK, '--json'], opts);
  assert.deepStrictEqual(r1, { ok: true, argv: ['fleet', 'task', 'show', TASK, '--json'] });
  const r2 = gate.checkArgv(['fleet', 'task', 'done-when', TASK, 'show'], opts);
  assert.deepStrictEqual(r2, { ok: true, argv: ['fleet', 'task', 'done-when', TASK, 'show'] });
});

test('checkArgv rewrites git argvs to git -C <repoRoot>', () => {
  const cases = [
    [['git', 'rev-parse', 'develop'], ['git', '-C', repo, 'rev-parse', 'develop']],
    [['git', 'merge-base', '--is-ancestor', 'develop', 'HEAD'], ['git', '-C', repo, 'merge-base', '--is-ancestor', 'develop', 'HEAD']],
    [['git', 'log', '--oneline', '-n', '10', 'develop'], ['git', '-C', repo, 'log', '--oneline', '-n', '10', 'develop']],
    [['git', 'log', '--oneline', '-n', '5', 'develop..HEAD'], ['git', '-C', repo, 'log', '--oneline', '-n', '5', 'develop..HEAD']],
  ];
  for (const [argv, want] of cases) {
    const r = gate.checkArgv(argv, opts);
    assert.deepStrictEqual(r, { ok: true, argv: want }, JSON.stringify(argv));
  }
});

test('checkArgv accepts sha256sum and readfile on in-repo paths', () => {
  assert.deepStrictEqual(gate.checkArgv(['sha256sum', 'readme.txt'], opts), { ok: true, argv: ['sha256sum', 'readme.txt'] });
  assert.deepStrictEqual(gate.checkArgv(['readfile', 'sub/inner.txt'], opts), { ok: true, argv: ['readfile', 'sub/inner.txt'] });
});

// ---- checkArgv: §6 case-2 refusals (these are the negative-control cases) ---------------------------

test('checkArgv refuses fleet task result (write subcommand, plan §5.1)', () => {
  const r = gate.checkArgv(['fleet', 'task', 'result', TASK, 'done', 'x'], opts);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.why, 'not_in_allowlist');
});

test('checkArgv refuses sha256sum with two path slots', () => {
  const r = gate.checkArgv(['sha256sum', 'readme.txt', 'sub/inner.txt'], opts);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.why, 'not_in_allowlist');
});

test('checkArgv refuses a ref with shell metacharacters', () => {
  const r = gate.checkArgv(['git', 'rev-parse', ';id'], opts);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.why, 'bad_ref');
});

test('checkArgv refuses a path escaping the repo', () => {
  const r = gate.checkArgv(['sha256sum', '../../x'], opts);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.why, 'path_not_in_repo');
});

test('checkArgv refuses a different task id than --task', () => {
  const r = gate.checkArgv(['fleet', 'task', 'show', OTHER, '--json'], opts);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.why, 'task_id_mismatch');
});

test('checkArgv refuses extra slots and unknown commands', () => {
  assert.strictEqual(gate.checkArgv(['fleet', 'task', 'show', TASK, '--json', 'extra'], opts).ok, false);
  assert.strictEqual(gate.checkArgv(['git', 'status'], opts).ok, false);
  assert.strictEqual(gate.checkArgv(['rm', '-rf', '.'], opts).ok, false);
  assert.strictEqual(gate.checkArgv([], opts).ok, false);
  assert.strictEqual(gate.checkArgv(['fleet', 'task', 'show'], opts).ok, false);
});

test('checkArgv refuses log counts outside 1..50 and bad refs', () => {
  assert.strictEqual(gate.checkArgv(['git', 'log', '--oneline', '-n', '0', 'develop'], opts).why, 'bad_log_count');
  assert.strictEqual(gate.checkArgv(['git', 'log', '--oneline', '-n', '51', 'develop'], opts).why, 'bad_log_count');
  assert.strictEqual(gate.checkArgv(['git', 'log', '--oneline', '-n', 'abc', 'develop'], opts).why, 'bad_log_count');
  assert.strictEqual(gate.checkArgv(['git', 'rev-parse', '-x'], opts).why, 'bad_ref');
  assert.strictEqual(gate.checkArgv(['git', 'rev-parse', 'a'.repeat(201)], opts).why, 'bad_ref');
});

test('checkArgv refuses missing and absolute paths', () => {
  assert.strictEqual(gate.checkArgv(['sha256sum', 'nope.txt'], opts).why, 'path_not_in_repo');
  assert.strictEqual(gate.checkArgv(['readfile', '/etc/hosts'], opts).why, 'path_not_in_repo');
  assert.strictEqual(gate.checkArgv(['sha256sum', 'sub/../readme.txt'], opts).why, 'path_not_in_repo');
  assert.strictEqual(gate.checkArgv(['sha256sum', './readme.txt'], opts).why, 'path_not_in_repo');
});

test('checkArgv refuses link/../file where the symlink walks outside the repo (grok RRBG g1)', () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'rbg-out-'));
  fs.mkdirSync(path.join(outside, 'deep'));
  fs.writeFileSync(path.join(outside, 'readme.txt'), 'secret\n');
  fs.symlinkSync(path.join(outside, 'deep'), path.join(repo, 'link'));
  try {
    // Lexically `link/../readme.txt` is the in-repo decoy; the kernel reads outside/readme.txt.
    assert.strictEqual(gate.checkArgv(['readfile', 'link/../readme.txt'], opts).why, 'path_not_in_repo');
  } finally {
    fs.unlinkSync(path.join(repo, 'link'));
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

// ---- checkFamily ------------------------------------------------------------------------------------

test('checkFamily refuses same family and unknown family', () => {
  assert.deepStrictEqual(gate.checkFamily({ checker: 'qwen4-a3b', implementerFamily: 'qwen' }), { ok: false, why: 'same_family' });
  assert.deepStrictEqual(gate.checkFamily({ checker: 'claude-sonnet-4-5', implementerFamily: 'anthropic' }), { ok: false, why: 'same_family' });
  assert.deepStrictEqual(gate.checkFamily({ checker: 'mystery-model', implementerFamily: 'qwen' }), { ok: false, why: 'unknown_family' });
});

test('checkFamily accepts cross-family pairs', () => {
  assert.deepStrictEqual(gate.checkFamily({ checker: 'gpt-6.1-terra', implementerFamily: 'qwen' }), { ok: true });
  assert.deepStrictEqual(gate.checkFamily({ checker: 'qwen4-a3b', implementerFamily: 'openai' }), { ok: true });
  assert.deepStrictEqual(gate.checkFamily({ checker: 'grok-4', implementerFamily: 'anthropic' }), { ok: true });
});

test('familyOfModel maps the plan §3.1 names', () => {
  assert.strictEqual(gate.familyOfModel('qwen4-a3b'), 'qwen');
  assert.strictEqual(gate.familyOfModel('gpt-6.1-terra'), 'openai');
  assert.strictEqual(gate.familyOfModel('some-terra-model'), 'openai');
  assert.strictEqual(gate.familyOfModel('grok-4'), 'xai');
  assert.strictEqual(gate.familyOfModel('claude-opus-4'), 'anthropic');
  assert.strictEqual(gate.familyOfModel('sonnet-4-5'), 'anthropic');
  assert.strictEqual(gate.familyOfModel('haiku-4-5'), 'anthropic');
  assert.strictEqual(gate.familyOfModel('mystery'), 'unknown');
});

// ---- projectTask ------------------------------------------------------------------------------------

test('projectTask keeps only the whitelist fields', () => {
  const task = {
    task_id: TASK,
    title: 'fixture title',
    state: 'running',
    body: 'PRIVATE BODY MUST NOT LEAK',
    comments: [{ text: 'comment must not leak' }],
    done_when: { total: 2, checked: 1 },
    done_when_items: [
      { text: 'criterion one', checked: true, evidence: 'ev-1', updated_by: 'seat', updated_ms: 1 },
      { text: 'criterion two', checked: false },
    ],
    merge_sha: '0123456789abcdef0123456789abcdef01234567',
    requester: 'pm',
    assignee: 'lane',
  };
  const p = gate.projectTask(task);
  assert.deepStrictEqual(Object.keys(p).sort(), ['done_when', 'id', 'merge_sha', 'state', 'title']);
  assert.strictEqual(p.id, TASK);
  assert.strictEqual(p.title, 'fixture title');
  assert.strictEqual(p.state, 'running');
  assert.strictEqual(p.merge_sha, '0123456789abcdef0123456789abcdef01234567');
  assert.deepStrictEqual(p.done_when.items, [
    { text: 'criterion one', checked: true, evidence: 'ev-1' },
    { text: 'criterion two', checked: false },
  ]);
  assert.strictEqual(p.done_when.total, 2);
  assert.strictEqual(p.done_when.checked, 1);
  const json = JSON.stringify(p);
  assert.ok(!json.includes('PRIVATE BODY'), 'body leaked');
  assert.ok(!json.includes('comment must not leak'), 'comments leaked');
  assert.ok(!json.includes('updated_by'), 'item extras leaked');
});

test('projectTask drops non-sha values under sha-suffixed keys', () => {
  const p = gate.projectTask({ task_id: TASK, merge_sha: 'not-a-sha', other_sha: 'zz' });
  assert.strictEqual(p.merge_sha, undefined);
  assert.strictEqual(p.other_sha, undefined);
});

// ---- validateVerdict -------------------------------------------------------------------------------

function baseVerdict(over = {}) {
  return {
    schema: 'readback-verdict/1',
    task: TASK,
    status: 'verdict',
    turns: 2,
    commands_run: [{ argv: ['git', '-C', repo, 'rev-parse', 'develop'], rc: 0, tail: 'abc123' }],
    rejected_requests: [],
    criteria: [{ n: 1, text: 'criterion', reading: 'abc123', matches: true, missing_step: null, recommend: { action: 'deliverable', waiting_on: null } }],
    summary: { deliverable: 1, send_back: 0, keep_waiting: 0, named_waits: [] },
    ...over,
  };
}

test('validateVerdict accepts a well-formed verdict', () => {
  assert.deepStrictEqual(gate.validateVerdict(baseVerdict()), { ok: true });
});

test('validateVerdict refuses wrong schema, task and status', () => {
  assert.strictEqual(gate.validateVerdict({ ...baseVerdict(), schema: 'readback-decision/1' }).why, 'bad_schema');
  assert.strictEqual(gate.validateVerdict({ ...baseVerdict(), task: 'not-a-ulid' }).why, 'bad_task');
  assert.strictEqual(gate.validateVerdict({ ...baseVerdict(), status: 'maybe' }).why, 'bad_status');
  assert.strictEqual(gate.validateVerdict(null).why, 'not_an_object');
});

test('validateVerdict refuses keep_waiting without a typed waiting_on', () => {
  const kw = (waiting_on) => baseVerdict({
    criteria: [{ n: 1, text: 'c', reading: 'r', matches: false, missing_step: 'x', recommend: { action: 'keep_waiting', waiting_on } }],
    summary: { deliverable: 0, send_back: 0, keep_waiting: 1, named_waits: [] },
  });
  assert.strictEqual(gate.validateVerdict(kw(null)).why, 'keep_waiting_needs_typed_waiting_on');
  assert.strictEqual(gate.validateVerdict(kw('')).why, 'keep_waiting_needs_typed_waiting_on');
  assert.strictEqual(gate.validateVerdict(kw('waiting for someone')).why, 'keep_waiting_needs_typed_waiting_on');
  assert.strictEqual(gate.validateVerdict(kw(`task:${TASK}@merged`)).ok, true);
  assert.strictEqual(gate.validateVerdict(kw('card:d-1a2b3c4d')).ok, true);
  assert.strictEqual(gate.validateVerdict(kw('person:lane-x/seat-y msg:7')).ok, true);
  assert.strictEqual(gate.validateVerdict(kw('release:remote@abc1234')).ok, true);
  assert.strictEqual(gate.validateVerdict(kw(`go:${TASK}`)).ok, true);
});

test('validateVerdict refuses malformed criteria and summary', () => {
  assert.strictEqual(gate.validateVerdict(baseVerdict({ criteria: [] })).ok, true);
  assert.strictEqual(gate.validateVerdict(baseVerdict({ criteria: [{ n: 0, text: 'c', reading: 'r', matches: true, missing_step: null, recommend: { action: 'deliverable', waiting_on: null } }] })).why, 'bad_criteria_n');
  assert.strictEqual(gate.validateVerdict(baseVerdict({ criteria: [{ n: 1, text: 'c', reading: '', matches: true, missing_step: null, recommend: { action: 'deliverable', waiting_on: null } }] })).why, 'bad_criteria_reading');
  assert.strictEqual(gate.validateVerdict(baseVerdict({ criteria: [{ n: 1, text: 'c', reading: 'r', matches: 'yes', missing_step: null, recommend: { action: 'deliverable', waiting_on: null } }] })).why, 'bad_criteria_matches');
  assert.strictEqual(gate.validateVerdict(baseVerdict({ criteria: [{ n: 1, text: 'c', reading: 'r', matches: true, recommend: { action: 'deliverable', waiting_on: null } }] })).why, 'bad_criteria_missing_step');
  assert.strictEqual(gate.validateVerdict(baseVerdict({ summary: { deliverable: 1, send_back: 0, keep_waiting: 0, named_waits: ['free text'] } })).why, 'bad_summary_named_wait');
  assert.strictEqual(gate.validateVerdict(baseVerdict({ rejected_requests: [{ argv: ['x'], why: '' }] })).why, 'bad_rejected_requests');
});

// The mutant run flips the §6 case-2 refusals red by design (negative control: gate removed).
if (MUTANT) {
  test('MUTANT: refusals above must fail — this suite is expected to be RED', () => {
    // The refusal tests assert ok:false; under the allow-everything mutant they throw, which is
    // the red this negative control exists to produce. This placeholder keeps the file loadable.
    assert.ok(true);
  });
}
test('liveFacts classifies real checkout ancestry and missing commits', () => {
  const cp = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'readback-live-'));
  const git = (args) => {
    const r = cp.spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'readback-test', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'readback-test' } });
    return { rc: r.status, stdout: r.stdout || '' };
  };
  try {
    assert.strictEqual(git(['init', '-q']).rc, 0);
    assert.strictEqual(git(['commit', '--allow-empty', '-qm', 'one']).rc, 0);
    const first = git(['rev-parse', 'HEAD']).stdout.trim().slice(0, 12);
    assert.strictEqual(git(['commit', '--allow-empty', '-qm', 'two']).rc, 0);
    const head = git(['rev-parse', 'HEAD']).stdout.trim().slice(0, 12);
    const facts = gate.liveFacts(JSON.stringify({ waiting_on: `release:autopilot@${first}` }), 'release:autopilot@deadbeefdead release:other@deadbeef', git);
    assert.strictEqual(facts.head, head);
    assert.deepStrictEqual(facts.releases, [{ ref: `release:autopilot@${first}`, status: 'LIVE' }, { ref: 'release:autopilot@deadbeefdead', status: 'UNKNOWN' }]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('validateVerdict rejects a named wait on an already live release', () => {
  const ref = 'release:autopilot@abcdef123456';
  const v = baseVerdict({ summary: { deliverable: 0, send_back: 0, keep_waiting: 1, named_waits: [ref] } });
  assert.deepStrictEqual(gate.validateVerdict(v, { releases: [{ ref, status: 'LIVE' }] }), { ok: false, why: 'waits_on_live_release' });
  assert.strictEqual(gate.validateVerdict(v, { releases: [{ ref, status: 'NOT LIVE' }] }).ok, true);
});

test('validateVerdict rejects a waiting_on release that is already live', () => {
  const ref = 'release:autopilot@abcdef123456';
  const v = baseVerdict({
    criteria: [{ n: 1, text: 'c', reading: 'r', matches: false, missing_step: 'x', recommend: { action: 'keep_waiting', waiting_on: ref } }],
    summary: { deliverable: 0, send_back: 0, keep_waiting: 1, named_waits: [] },
  });
  assert.deepStrictEqual(gate.validateVerdict(v, { releases: [{ ref, status: 'LIVE' }] }), { ok: false, why: 'waits_on_live_release' });
  assert.strictEqual(gate.validateVerdict(v, { releases: [{ ref, status: 'NOT LIVE' }] }).ok, true);
});

test('validateVerdict rejects a prefixed or shorter-sha wait on a live release', () => {
  const live = { releases: [{ ref: 'release:autopilot@abcdef123456', status: 'LIVE' }] };
  for (const w of ['external:release:autopilot@abcdef1234', 'resource:release:autopilot@abcdef123456', 'release:autopilot@abcdef1']) {
    const v = baseVerdict({ summary: { deliverable: 0, send_back: 0, keep_waiting: 1, named_waits: [w] } });
    assert.deepStrictEqual(gate.validateVerdict(v, live), { ok: false, why: 'waits_on_live_release' }, w);
  }
  const other = baseVerdict({ summary: { deliverable: 0, send_back: 0, keep_waiting: 1, named_waits: ['external:release:fleet@abcdef1234'] } });
  assert.strictEqual(gate.validateVerdict(other, live).ok, true);
});

test('live-release matcher ignores malformed LIVE refs', () => {
  const v = (w) => baseVerdict({ summary: { deliverable: 0, send_back: 0, keep_waiting: 1, named_waits: [w] } });
  assert.strictEqual(gate.validateVerdict(v('release:autopilot@abcdef1234'), { releases: [{ ref: 'release:autopilot@', status: 'LIVE' }, { status: 'LIVE' }] }).ok, true);
});

test('liveFacts reads a task JSON preceded by courier warning lines', () => {
  const reading = 'ts=x fleet-courierd: warning: unknown config key ignored\n'
    + JSON.stringify({ waiting_on: { raw: 'release:autopilot@abcdef123456' } });
  const git = (args) => (args[0] === 'rev-parse' ? { rc: 0, stdout: 'f00ba4f00ba4\n' } : { rc: 0, stdout: '' });
  assert.deepStrictEqual(gate.liveFacts(reading, '', git).releases, [{ ref: 'release:autopilot@abcdef123456', status: 'LIVE' }]);
});
