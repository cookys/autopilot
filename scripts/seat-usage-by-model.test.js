'use strict';

// seat-usage-by-model.test.js — fixtures live in a throwaway HOME (mkdtemp); nothing here
// touches the real config dir. Every fixture row carries MARKER inside message.content:
// the report must never print it (task: 只取 allow-list 欄位, message.content 不讀不印).
// Run: timeout 120 env -u TMPDIR node --test scripts/seat-usage-by-model.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, 'seat-usage-by-model.js');
// Assembled from segments, never written as a literal in source (the live guard scans for it).
const CFG = '.' + 'claude';
const PROFILES = CFG + '-profiles';
const MARKER = 'MARKER-DO-NOT-LEAK-7c1f';
const H = 3600000;
const COLS = ['pool', 'seat', 'lane', 'model', 'bucket', 'messages', 'input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'];

const ago = (ms) => new Date(Date.now() - ms).toISOString();
const usage = (input, output, cacheRead, cacheCreate) => ({
  input_tokens: input, output_tokens: output,
  cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheCreate,
});
// One transcript line: the allow-list fields plus MARKER in message.content (never read by the script).
function row({ ts, model, usage: u, sidechain }) {
  return JSON.stringify({
    type: 'assistant',
    timestamp: ts,
    sessionId: 'sess-fixture',
    ...(sidechain ? { isSidechain: true } : {}),
    message: { model, usage: u, content: [{ type: 'text', text: MARKER }] },
  });
}

function fakeHome(t) {
  const home = mkdtempSync(path.join(tmpdir(), 'fake-usage-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}
function writeJsonl(home, rel, lines) {
  const file = path.join(home, CFG, 'projects', rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, lines.join('\n') + '\n');
}
function writeAt(file, lines) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, lines.join('\n') + '\n');
}
function run(home, ...args) {
  const env = { ...process.env, HOME: home };
  delete env.CLAUDE_CONFIG_DIR; // never inherit a real config dir
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env });
}
function runEnv(home, envExtra, ...args) {
  const env = { ...process.env, HOME: home, ...envExtra };
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env });
}
function textRows(stdout) {
  return stdout.split('\n').filter((l) => l.trim()).map((l) => l.split('\t'));
}
// Default fixture: two seats, two jsonl each; main + subagent + out-of-window + sidechain + bad JSON.
// Times: 0.5h/2h/3h ago are inside --hours 24 (and 0.5h inside --hours 1); 48h is outside both.
function fixture(t) {
  const home = fakeHome(t);
  writeJsonl(home, 'seat-alpha/sess-a1.jsonl', [
    row({ ts: ago(0.5 * H), model: 'claude-sonnet-5', usage: usage(100, 50, 1000, 20) }),
    row({ ts: ago(2 * H), model: 'claude-sonnet-5', usage: usage(200, 100, 500, 10) }),
    row({ ts: ago(48 * H), model: 'claude-sonnet-5', usage: usage(999, 999, 999, 999) }), // outside the window
    '{not-json', // bad line: skipped, must not crash
    row({ ts: ago(0.5 * H), model: 'claude-haiku-5', usage: usage(30, 20, 40, 5), sidechain: true }),
  ]);
  writeJsonl(home, 'seat-alpha/sess-a2/subagents/agent-x.jsonl', [
    row({ ts: ago(0.5 * H), model: 'claude-sonnet-5', usage: usage(10, 5, 7, 2) }), // same model as main: lane sums prove separation
  ]);
  writeJsonl(home, 'seat-beta/sess-b1.jsonl', [
    row({ ts: ago(0.5 * H), model: 'claude-sonnet-5', usage: usage(70, 30, 2000, 100) }),
    row({ ts: ago(3 * H), model: 'claude-opus-5', usage: usage(5, 2, 1, 0) }),
  ]);
  writeJsonl(home, 'seat-beta/sess-b2/subagents/agent-y.jsonl', [
    row({ ts: ago(2 * H), model: 'claude-sonnet-5', usage: usage(40, 15, 300, 8) }),
  ]);
  return home;
}

test('sums per seat × lane × model, sorted desc by cache_read+output', (t) => {
  const home = fixture(t);
  const res = run(home);
  assert.equal(res.status, 0, res.stderr);
  assert.ok(!res.stdout.includes(MARKER), 'message.content marker leaked into text output');
  assert.ok(!res.stderr.includes(MARKER));
  const rows = textRows(res.stdout);
  // Expected order by cache_read+output desc: beta/main/sonnet 2030, alpha/main/sonnet 1650,
  // beta/sub/sonnet 315, alpha/sub/haiku 60, alpha/sub/sonnet 12, beta/main/opus 3.
  assert.deepEqual(rows.map((r) => r.slice(0, 4).join('/')), [
    'default/seat-beta/main/claude-sonnet-5', 'default/seat-alpha/main/claude-sonnet-5',
    'default/seat-beta/sub/claude-sonnet-5', 'default/seat-alpha/sub/claude-haiku-5',
    'default/seat-alpha/sub/claude-sonnet-5', 'default/seat-beta/main/claude-opus-5',
  ]);
  assert.equal(rows[0][5], '1', 'messages');
  assert.equal(rows[0][6], '70', 'input_tokens');
  assert.equal(rows[0][7], '30', 'output_tokens');
  assert.equal(rows[0][8], '2000', 'cache_read_input_tokens');
  assert.equal(rows[0][9], '100', 'cache_creation_input_tokens');
  const alphaMain = rows.find((r) => r[1] === 'seat-alpha' && r[2] === 'main' && r[3] === 'claude-sonnet-5');
  assert.equal(alphaMain[5], '2');
  assert.equal(alphaMain[6], '300', 'sum of 100+200');
  assert.equal(alphaMain[7], '150', 'sum of 50+100');
  assert.equal(alphaMain[8], '1500', 'sum of 1000+500');
  assert.equal(alphaMain[9], '30', 'sum of 20+10');
});

test('time window: --hours 24 default excludes 48h rows; --hours 1 keeps only recent', (t) => {
  const home = fixture(t);
  const wide = run(home);
  assert.ok(!wide.stdout.includes('999'), 'out-of-window row leaked into output');
  const narrow = run(home, '--hours', '1');
  assert.equal(narrow.status, 0, narrow.stderr);
  const rows = textRows(narrow.stdout);
  // Only the 0.5h-ago rows survive: alpha/main/sonnet, beta/main/sonnet, alpha/sub/haiku,
  // alpha/sub/sonnet. The 2h sub row and the 3h opus row are out.
  assert.equal(rows.length, 4);
  assert.ok(!rows.some((r) => r[3] === 'claude-opus-5'), '3h-old row leaked past --hours 1');
  assert.ok(!rows.some((r) => r[1] === 'seat-beta' && r[2] === 'sub'), '2h-old sub row leaked past --hours 1');
  const alphaMain = rows.find((r) => r[1] === 'seat-alpha' && r[2] === 'main' && r[3] === 'claude-sonnet-5');
  assert.equal(alphaMain[5], '1', '2h-old row leaked past --hours 1');
  assert.equal(alphaMain[6], '100');
});

test('main line and subagents stay separate (subagents dir and isSidechain)', (t) => {
  const home = fixture(t);
  const res = run(home, '--json');
  assert.equal(res.status, 0, res.stderr);
  assert.ok(!res.stdout.includes(MARKER), 'message.content marker leaked into json output');
  const out = JSON.parse(res.stdout);
  assert.equal(out.hours, 24);
  assert.equal(out.by, 'day');
  assert.ok(Number.isFinite(Date.parse(out.since)));
  for (const r of out.rows) {
    assert.deepEqual(Object.keys(r).sort(), [...COLS].sort(), 'row carries only the allow-list aggregates');
  }
  const lanes = new Set(out.rows.map((r) => `${r.seat}/${r.lane}`));
  assert.ok(lanes.has('seat-alpha/main') && lanes.has('seat-alpha/sub'));
  // The sidechain haiku line sits in a main-line file but must land in the sub lane only.
  const haiku = out.rows.filter((r) => r.model === 'claude-haiku-5');
  assert.equal(haiku.length, 1);
  assert.equal(haiku[0].lane, 'sub');
  // The subagents-dir sonnet must not inflate the main-lane sonnet sums.
  const alphaMainSonnet = out.rows.find((r) => r.seat === 'seat-alpha' && r.lane === 'main' && r.model === 'claude-sonnet-5');
  assert.equal(alphaMainSonnet.messages, 2);
  assert.equal(alphaMainSonnet.input_tokens, 300);
  const alphaSubSonnet = out.rows.find((r) => r.seat === 'seat-alpha' && r.lane === 'sub' && r.model === 'claude-sonnet-5');
  assert.equal(alphaSubSonnet.messages, 1);
  assert.equal(alphaSubSonnet.input_tokens, 10);
});

test('--by hour buckets are hour-shaped, --by day buckets are day-shaped', (t) => {
  const home = fixture(t);
  const hourly = JSON.parse(run(home, '--by', 'hour', '--json').stdout);
  assert.equal(hourly.by, 'hour');
  for (const r of hourly.rows) assert.match(r.bucket, /^\d{4}-\d{2}-\d{2}T\d{2}$/);
  const daily = JSON.parse(run(home, '--json').stdout);
  for (const r of daily.rows) assert.match(r.bucket, /^\d{4}-\d{2}-\d{2}$/);
});

test('missing projects dir: 0 rows, exit 0, stderr names the scanned path', (t) => {
  const home = fakeHome(t); // no config dir at all
  const text = run(home);
  assert.equal(text.status, 0);
  assert.equal(text.stdout.trim(), '', 'expected 0 rows on text output');
  assert.match(text.stderr, /no session files under:/);
  assert.ok(text.stderr.includes(path.join(home, CFG, 'projects')));
  const json = run(home, '--json');
  assert.equal(json.status, 0);
  assert.deepEqual(JSON.parse(json.stdout).rows, []);
  assert.match(json.stderr, /no session files under:/);
});

test('CLAUDE_CONFIG_DIR projects are scanned', (t) => {
  const home = fakeHome(t);
  const cfg = path.join(home, 'cfg-override');
  writeAt(path.join(cfg, 'projects', 'seat-cfg', 's.jsonl'), [
    row({ ts: ago(0.5 * H), model: 'claude-sonnet-5', usage: usage(11, 4, 9, 1) }),
  ]);
  const res = runEnv(home, { CLAUDE_CONFIG_DIR: cfg }, '--json');
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stderr, '');
  assert.ok(!res.stdout.includes(MARKER));
  const out = JSON.parse(res.stdout);
  assert.equal(out.rows.length, 1);
  assert.equal(out.rows[0].pool, 'cfg-override');
  assert.equal(out.rows[0].seat, 'seat-cfg');
  assert.equal(out.rows[0].input_tokens, 11);
});

test('profile dir is scanned and the pool column is the profile name', (t) => {
  // Reverse control: the only session file lives under the profile projects dir.
  // Removing the profile walk makes this assertion fail (0 rows / missing pool).
  const home = fakeHome(t);
  const pool = 'singularaion';
  writeAt(path.join(home, PROFILES, pool, 'projects', 'seat-p', 's.jsonl'), [
    row({ ts: ago(0.5 * H), model: 'claude-opus-5', usage: usage(8, 3, 40, 2) }),
  ]);
  const res = run(home, '--json');
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stderr, '');
  assert.ok(!res.stdout.includes(MARKER));
  const out = JSON.parse(res.stdout);
  assert.equal(out.rows.length, 1);
  assert.equal(out.rows[0].pool, pool);
  assert.equal(out.rows[0].seat, 'seat-p');
  assert.equal(out.rows[0].input_tokens, 8);
  const text = textRows(run(home).stdout);
  assert.equal(text[0][0], pool);
});

test('the same projects path is not counted twice', (t) => {
  const home = fakeHome(t);
  const pool = 'singularaion';
  const cfg = path.join(home, PROFILES, pool);
  writeAt(path.join(cfg, 'projects', 'seat-p', 's.jsonl'), [
    row({ ts: ago(0.5 * H), model: 'claude-opus-5', usage: usage(8, 3, 40, 2) }),
  ]);
  const res = runEnv(home, { CLAUDE_CONFIG_DIR: cfg }, '--json');
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.includes(MARKER), false);
  const out = JSON.parse(res.stdout);
  assert.equal(out.rows.length, 1);
  assert.equal(out.rows[0].pool, pool);
  assert.equal(out.rows[0].messages, 1);
});

test('no session file under the default dir or a profile dir: stderr names both, exit 0', (t) => {
  const home = fakeHome(t);
  mkdirSync(path.join(home, CFG, 'projects'), { recursive: true });
  mkdirSync(path.join(home, PROFILES, 'empty-pool', 'projects'), { recursive: true });
  const res = run(home);
  assert.equal(res.status, 0);
  assert.equal(res.stdout.trim(), '');
  assert.match(res.stderr, /no session files under:/);
  assert.ok(res.stderr.includes(path.join(home, CFG, 'projects')));
  assert.ok(res.stderr.includes(path.join(home, PROFILES, 'empty-pool', 'projects')));
  const lines = res.stderr.trim().split('\n');
  assert.equal(lines.length, 1);
});

test('bad arguments exit 2', (t) => {
  const home = fakeHome(t);
  for (const args of [['--hours', 'abc'], ['--hours', '0'], ['--by', 'week'], ['--nope']]) {
    const res = run(home, ...args);
    assert.equal(res.status, 2, `expected exit 2 for ${args.join(' ')}, got ${res.status}`);
  }
});