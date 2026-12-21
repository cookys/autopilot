#!/usr/bin/env node
'use strict';
// gate-block-stats.test.js — synthetic transcripts in a mkdtemp sandbox; the real home is never read (HOME points at the sandbox).
//   1 the three block shapes each yield their gate name (string content AND content-block-array form)
//   2 unnamable blocks land in `unknown`; a hostile paren blob never becomes a gate label
//   3 retried_ok: the 2nd following call of the same tool succeeds -> 1; success further away or a
//     different tool succeeding -> 0; two successes after one block still count 1 (max per block);
//     a retry window of 0 (mutated copy) turns every retried_ok into 0
//   4 a bad line is skipped, counted on stderr only, and its text never reaches stdout or stderr
//   5 leak control: the fake path /secret/path and fake hostname host.example planted in fixtures
//     never appear in any output
//   6 negative control: a deliberately broken copy with the retry window forced to 0 turns every
//     retried_ok into 0 on the same fixture
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, 'gate-block-stats.js');
const FAKE_PATH = '/secret/path';
const FAKE_HOST = 'host.example';

// The verify command runs with `env -u TMPDIR`, so os.tmpdir() falls back to /tmp, which is a
// read-only mount in the dispatch sandbox. Walk up from the script location to the first
// writable ancestor and use it as the sandbox root (never /tmp, never the home dir).
function tmpRoot() {
  let dir = __dirname;
  for (;;) {
    try {
      const probe = fs.mkdtempSync(path.join(dir, 'gbs-probe-'));
      fs.rmSync(probe, { recursive: true, force: true });
      return dir;
    } catch { /* not writable here */ }
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('no writable root found above ' + __dirname);
    dir = parent;
  }
}
const sandbox = fs.mkdtempSync(path.join(tmpRoot(), 'gate-block-stats-'));
test.after(() => { fs.rmSync(sandbox, { recursive: true, force: true }); });

// ---- fixture builders (transcript shape from the task brief) ----
const asst = (id, name, input) => JSON.stringify({
  type: 'assistant',
  message: { content: [{ type: 'tool_use', id, name, input: input || { command: 'ls' } }] },
});
const result = (id, isError, text) => JSON.stringify({
  type: 'user',
  message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content: text }] },
});

// The three shapes, one block each; texts carry the fake path and hostname on purpose.
const BLOCK1 = `PreToolUse:Bash hook error: foreman-guard: depth-0 denied at ${FAKE_PATH} on ${FAKE_HOST}`;
const BLOCK2 = `hook error: [sh /repo/hooks/fleet-hook-run.sh bash-test-timeout-guard]: BLOCKED (see ${FAKE_PATH} on ${FAKE_HOST})`;
const BLOCK3 = `PreToolUse:Bash hook error: 這個指令會印出秘密。請把建檔和讀取拆成兩次執行。 (secret-print) 修正方式見 ${FAKE_PATH} (${FAKE_HOST})`;
const UNNAMABLE = 'hook error: something went wrong with no shape at all';

// ---- fixtures: one transcript per scenario, each with its own call ids ----
// A block is an is_error:true tool_result whose text contains "hook error"; one with no gate shape
// counts as `unknown`. A plain failed command (is_error:true, no "hook error") is not a block.
// Transcript A: the three block shapes plus one unnamable block.
//   a1 Bash blocked (shape 1) -> a2 Bash ok      => foreman-guard retried_ok
//   a3 Bash blocked (shape 2) -> a5 Bash ok      => bash-test-timeout-guard retried_ok
//   a6 Bash blocked (shape 3) -> a7 Read ok      => secret-print NOT retried (different tool)
//   a8 Bash blocked (unknown) -> a10 Bash ok     => unknown retried_ok
const linesA = [
  asst('toolu_a1', 'Bash'),
  result('toolu_a1', true, BLOCK1),
  asst('toolu_a2', 'Bash'),
  result('toolu_a2', false, 'ok'),
  asst('toolu_a3', 'Bash'),
  result('toolu_a3', true, BLOCK2),
  asst('toolu_a4', 'Read'),
  result('toolu_a4', false, 'file contents'),
  asst('toolu_a5', 'Bash'),
  result('toolu_a5', false, 'ok'),
  asst('toolu_a6', 'Bash'),
  result('toolu_a6', true, BLOCK3),
  asst('toolu_a7', 'Read'),
  result('toolu_a7', false, 'file contents'),
  asst('toolu_a8', 'Bash'),
  result('toolu_a8', true, UNNAMABLE),
  asst('toolu_a9', 'Read'),
  result('toolu_a9', false, 'file contents'),
  asst('toolu_a10', 'Bash'),
  result('toolu_a10', false, 'ok'),
];
// Transcript B: retried_ok edge cases.
//   b1 Bash blocked (shape 1, array-form content) -> b2 Bash ok, b3 Bash ok => ONE retried_ok (max per block)
//   b4 Bash blocked (shape 2) -> b5 Read ok, b6 Bash ok, b7 Read ok
//                               => retried_ok: b6 is the same tool with is_error not true, inside the window
const linesB = [
  asst('toolu_b1', 'Bash'),
  JSON.stringify({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_b1', is_error: true, content: [{ type: 'text', text: BLOCK1 }] }] },
  }),
  asst('toolu_b2', 'Bash'),
  asst('toolu_b3', 'Bash'),
  result('toolu_b2', false, 'ok'),
  result('toolu_b3', false, 'ok'),
  asst('toolu_b4', 'Bash'),
  result('toolu_b4', true, BLOCK2),
  asst('toolu_b5', 'Read'),
  asst('toolu_b6', 'Bash'),
  asst('toolu_b7', 'Read'),
  result('toolu_b5', false, 'file contents'),
  result('toolu_b6', false, 'ok'), // is_error:false is "not true": a success for the look-ahead
  result('toolu_b7', false, 'file contents'),
  // two unparseable lines carrying fixture secrets; they must only raise the stderr count
  '{"type": "assistant", broken json ' + FAKE_PATH + ' ' + FAKE_HOST,
  'not json at all ' + FAKE_PATH + ' ' + FAKE_HOST,
];

fs.writeFileSync(path.join(sandbox, 'a.jsonl'), linesA.join('\n') + '\n');
fs.writeFileSync(path.join(sandbox, 'b.jsonl'), linesB.join('\n') + '\n');
// a non-jsonl file in the same dir must be ignored
fs.writeFileSync(path.join(sandbox, 'ignore-me.txt'), 'hook error: not-a-transcript (secret-print)\n');

function run(args, opts) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], Object.assign({
    encoding: 'utf8',
    env: { HOME: sandbox, PATH: process.env.PATH },
  }, opts || {}));
  assert.strictEqual(r.error, undefined);
  return r;
}

// expected totals across a.jsonl + b.jsonl, in the script's sort order (blocked desc, then
// retried_ok desc, then gate name asc):
//   foreman-guard: 2 blocked (A shape1 + B array form), 2 retried_ok (A a2; B b2 — b3's second ok is capped)
//   bash-test-timeout-guard: 2 blocked (A shape2 + B shape2), 2 retried_ok (A a5; B b6)
//   unknown: 1 blocked (A unnamable), 1 retried_ok (A a10)
//   secret-print: 1 blocked (A shape3), 0 retried_ok (only a Read succeeded nearby)
const EXPECTED_JSON = [
  { gate: 'bash-test-timeout-guard', blocked: 2, retried_ok: 2 },
  { gate: 'foreman-guard', blocked: 2, retried_ok: 2 },
  { gate: 'unknown', blocked: 1, retried_ok: 1 },
  { gate: 'secret-print', blocked: 1, retried_ok: 0 },
];

test('text table: header, order by blocked desc, expected counts', () => {
  const r = run(['--dir', sandbox]);
  assert.strictEqual(r.status, 0, r.stderr);
  const lines = r.stdout.trim().split('\n');
  assert.strictEqual(lines[0], 'gate\tblocked\tretried_ok');
  assert.deepStrictEqual(lines.slice(1).map((l) => l.split('\t')), EXPECTED_JSON.map((e) => [e.gate, String(e.blocked), String(e.retried_ok)]));
});

test('json output matches expected rows', () => {
  const r = run(['--dir', sandbox, '--json']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(JSON.parse(r.stdout), EXPECTED_JSON);
});

test('bad lines: stderr carries only the count, stdout stays clean', () => {
  const r = run(['--dir', sandbox]);
  assert.strictEqual(r.status, 0);
  assert.match(r.stderr, /skipped 2 unparseable line/);
  assert.ok(!r.stdout.includes(FAKE_PATH) && !r.stdout.includes(FAKE_HOST));
  assert.ok(!r.stderr.includes(FAKE_PATH) && !r.stderr.includes(FAKE_HOST));
});

test('leak control: no fixture path, hostname, or message text in any output', () => {
  for (const args of [['--dir', sandbox], ['--dir', sandbox, '--json']]) {
    const r = run(args);
    const all = r.stdout + r.stderr;
    assert.ok(!all.includes(FAKE_PATH), `leaked ${FAKE_PATH} in ${args}`);
    assert.ok(!all.includes(FAKE_HOST), `leaked ${FAKE_HOST} in ${args}`);
    assert.ok(!all.includes('BLOCKED'), 'leaked message text in ' + args);
    assert.ok(!all.includes('toolu_'), 'leaked tool_use id in ' + args);
  }
});

test('gate label validation: hostile blobs never become names', () => {
  const { extractGate } = require('./gate-block-stats');
  // a paren blob of 49 chars passes [a-z0-9-]+ but must fail the length bound -> no name
  assert.strictEqual(extractGate('hook error: blah (' + 'a'.repeat(49) + ')'), null);
  assert.strictEqual(extractGate('hook error: blah (Secret-Print)'), null); // uppercase never matches shape 3
  assert.strictEqual(extractGate('hook error: blah (/secret/path)'), null);
  assert.strictEqual(extractGate('PreToolUse:Bash hook error: ' + FAKE_HOST + ': denied'), null);
  assert.strictEqual(extractGate('hook error: [sh ' + FAKE_PATH + '/fleet-hook-run.sh ' + FAKE_HOST + ']'), null);
  // the valid shapes still work
  assert.strictEqual(extractGate(BLOCK1), 'foreman-guard');
  assert.strictEqual(extractGate(BLOCK2), 'bash-test-timeout-guard');
  assert.strictEqual(extractGate(BLOCK3), 'secret-print');
});

test('negative control: broken copy with retry window 0 zeroes every retried_ok', () => {
  // Deliberately broken copy of the script: the look-ahead window is hard-coded to 0, so no
  // retried_ok can ever be counted. On the same fixture the blocked counts must stay and
  // retried_ok must go to 0. With every retried_ok zeroed the tiebreak falls to gate name asc,
  // so the expected order here is NOT the main table's order. This copy is red by construction;
  // the original is the control.
  const broken = fs.readFileSync(SCRIPT, 'utf8').replace('const RETRY_WINDOW = 3;', 'const RETRY_WINDOW = 0;');
  assert.notStrictEqual(broken, fs.readFileSync(SCRIPT, 'utf8'), 'mutation did not apply');
  const brokenPath = path.join(sandbox, 'broken-copy.js');
  fs.writeFileSync(brokenPath, broken);
  const r = spawnSync(process.execPath, [brokenPath, '--dir', sandbox, '--json'], {
    encoding: 'utf8',
    env: { HOME: sandbox, PATH: process.env.PATH },
  });
  assert.strictEqual(r.status, 0, r.stderr);
  const rows = JSON.parse(r.stdout);
  assert.deepStrictEqual(rows.map((e) => [e.gate, e.blocked, e.retried_ok]), [
    ['bash-test-timeout-guard', 2, 0],
    ['foreman-guard', 2, 0],
    ['secret-print', 1, 0],
    ['unknown', 1, 0],
  ]);
});

test('usage: --dir is required; a missing dir exits 3', () => {
  const noDir = run([]);
  assert.strictEqual(noDir.status, 2);
  const badDir = run(['--dir', path.join(sandbox, 'nope')]);
  assert.strictEqual(badDir.status, 3);
});
// Real seat transcripts also carry these shapes; before this fix they fell to `unknown` or leaked
// prose tokens like "(s)" as gate names.
test('extractGate: hook file basename, rule suffix, and non-hyphenated parens', () => {
  const { extractGate } = require('./gate-block-stats.js');
  assert.strictEqual(extractGate('PreToolUse:Bash hook error: [node /x/hooks/close-dangling.js]: blocked'), 'close-dangling');
  assert.strictEqual(extractGate('PreToolUse:Bash hook error: bash-launch-guard (bare-ls): a bare ls'), 'bash-launch-guard');
  assert.strictEqual(extractGate('PreToolUse:Bash hook error: 這個(s)不是閘門 (2)'), null);
  assert.strictEqual(extractGate('PreToolUse:Bash hook error: 會印出秘密 (secret-print)修正'), 'secret-print');
});

test('extractGate: prefix table and post-tool-chain label', () => {
  const { extractGate } = require('./gate-block-stats.js');
  assert.strictEqual(extractGate('PreToolUse:Bash hook error: 這個指令會印出秘密。要檢查設定'), 'secret-print');
  assert.strictEqual(extractGate('PreToolUse:Read hook error: 這個操作會讀到真正的 Claude 預設設定目錄（x）'), 'claude-home-read-guard');
  // the chain message names no gate; a known prefix inside it still wins over the chain label
  assert.strictEqual(extractGate('PreToolUse:mcp__fleet__task_accept hook error: [node /x/hooks/post-tool-chain.js --pre a-guard b-guard]: BLOCKED: fleet 終態呼叫（cancel）'), 'pm-terminal-call-guard');
  assert.strictEqual(extractGate('PreToolUse:mcp__fleet__task_accept hook error: [node /x/hooks/post-tool-chain.js --pre a-guard b-guard]: BLOCKED: 結案寫了建議'), 'post-tool-chain');
  // negative control: an unrelated message stays unknown
  assert.strictEqual(extractGate('PreToolUse:Bash hook error: 完全無關的訊息'), null);
});

test('a failed command (is_error true, no "hook error") is not a block', () => {
  const { analyzeTranscript } = require('./gate-block-stats.js');
  const lines = [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_x1', name: 'Bash', input: {} }] } }),
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_x1', is_error: true, content: 'Exit code 1\nsomething failed' }] } }),
  ];
  const { stats } = analyzeTranscript(lines);
  assert.strictEqual(stats.size, 0);
});

test('an unreadable --dir exits 3 and stderr never carries the path', { skip: process.getuid && process.getuid() === 0 }, () => {
  const locked = path.join(sandbox, 'locked-dir-xyz');
  fs.mkdirSync(locked, { mode: 0o000 });
  try {
    const r = run(['--dir', locked]);
    assert.strictEqual(r.status, 3);
    assert.ok(!r.stderr.includes('locked-dir-xyz'), 'stderr leaks the --dir path');
  } finally { fs.chmodSync(locked, 0o700); }
});

test('an argument-less post-tool-chain block still reaches the prefix table', () => {
  const { extractGate } = require('./gate-block-stats.js');
  assert.strictEqual(extractGate('PreToolUse:Bash hook error: [node /x/hooks/post-tool-chain.js]: 這個指令會印出秘密'), 'secret-print');
  assert.strictEqual(extractGate('PreToolUse:Bash hook error: [node /x/hooks/post-tool-chain.js]: BLOCKED: other'), 'post-tool-chain');
});

test('non-blocking status code 75 is not counted; exit 2 still is', () => {
  const { analyzeTranscript } = require('./gate-block-stats.js');
  const nonBlocking = [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_nb1', name: 'Bash', input: {} }] } }),
    JSON.stringify({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_nb1', is_error: true, content: 'PreToolUse:Bash hook error: [sh /x/hooks/fleet-hook-run.sh pm-terminal-call-guard]: Failed with non-blocking status code: 75' }] },
    }),
  ];
  const blocked = [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_b2', name: 'Bash', input: {} }] } }),
    JSON.stringify({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_b2', is_error: true, content: 'PreToolUse:Bash hook error: [sh /x/hooks/fleet-hook-run.sh pm-terminal-call-guard]: BLOCKED: fleet 終態呼叫' }] },
    }),
  ];
  const skip = analyzeTranscript(nonBlocking).stats;
  assert.strictEqual(skip.size, 0, 'non-blocking status code 75 must not count as blocked');
  const kept = analyzeTranscript(blocked).stats.get('pm-terminal-call-guard');
  assert.ok(kept, 'exit 2 block must still be counted');
  assert.strictEqual(kept.blocked, 1);
});

test('scripts/*.sh path labels are not counted as gates', () => {
  const { analyzeTranscript, extractGate } = require('./gate-block-stats.js');
  assert.strictEqual(extractGate('PreToolUse:Bash hook error: [sh /x/scripts/dispatch-foreman.sh]: BLOCKED'), null);
  const lines = [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_sh1', name: 'Bash', input: {} }] } }),
    JSON.stringify({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_sh1', is_error: true, content: 'PreToolUse:Bash hook error: [sh /repo/scripts/dispatch-foreman.sh]: BLOCKED' }] },
    }),
  ];
  const { stats } = analyzeTranscript(lines);
  assert.strictEqual(stats.size, 0, 'scripts/*.sh labels must not count as blocked or unknown');
});

test('fleet-hook-run under a scripts/ install path is counted', () => {
  const { analyzeTranscript, extractGate } = require('./gate-block-stats.js');
  const text = 'PreToolUse:Bash hook error: [sh /data/scripts/hangar/hooks/fleet-hook-run.sh pm-terminal-call-guard]: BLOCKED';
  assert.strictEqual(extractGate(text), 'pm-terminal-call-guard');
  const lines = [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_fh1', name: 'Bash', input: {} }] } }),
    JSON.stringify({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_fh1', is_error: true, content: text }] },
    }),
  ];
  const kept = analyzeTranscript(lines).stats.get('pm-terminal-call-guard');
  assert.ok(kept, 'wrapper block under a scripts/ install path must be counted');
  assert.strictEqual(kept.blocked, 1);
});

test('scripts/dispatch-foreman.sh path labels stay excluded', () => {
  const { analyzeTranscript, extractGate } = require('./gate-block-stats.js');
  const text = 'PreToolUse:Bash hook error: [sh /repo/scripts/dispatch-foreman.sh]: BLOCKED';
  assert.strictEqual(extractGate(text), null);
  const lines = [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_df1', name: 'Bash', input: {} }] } }),
    JSON.stringify({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_df1', is_error: true, content: text }] },
    }),
  ];
  const { stats } = analyzeTranscript(lines);
  assert.strictEqual(stats.size, 0, 'scripts/dispatch-foreman.sh labels must stay excluded');
});
