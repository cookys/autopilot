'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const T = require('./tool-call-record.js');

// Fake secret, assembled by concatenation so no contiguous key-looking literal lands in this file.
const SECRET = 'sk-ant-' + 'api03-' + 'Zx9qQw7Lm4' + 'Tt2Vb8Nc5' + 'Yr6Hj3Gs1' + 'Pd4Fk7Wq2' + 'Zm8Xn5';
const OUTPUT_MARKER = 'TOOLREC-OUTPUT-MARKER-9f2q';

function writeTranscript(dir, sessionId, lines, proj = 'proj-a') {
  const p = path.join(dir, 'projects', proj);
  fs.mkdirSync(p, { recursive: true });
  fs.writeFileSync(path.join(p, `${sessionId}.jsonl`), lines.join('\n') + '\n');
}

function assistant(content) {
  return JSON.stringify({ type: 'assistant', message: { id: 'm', model: 'claude-sonnet-5', content } });
}

function user(content) {
  return JSON.stringify({ type: 'user', message: { content } });
}

function toolUse(id, name, input) {
  return { type: 'tool_use', id, name, input };
}

function toolResult(id, content, isError) {
  const r = { type: 'tool_result', tool_use_id: id, content };
  if (isError !== undefined) r.is_error = isError;
  return r;
}

test('a multiple tool_use blocks pair with their tool_results in transcript order', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcr-'));
  const sid = 'sess-a';
  writeTranscript(dir, sid, [
    user('do things'),
    assistant([toolUse('tu1', 'Bash', { command: 'echo one' }), { type: 'text', text: 'thinking' }]),
    user([toolResult('tu1', 'Exit code 2\nboom', true)]),
    assistant([toolUse('tu2', 'Bash', { command: 'echo two' })]),
    user([toolResult('tu2', 'ok')]),
    assistant([toolUse('tu3', 'Read', { file_path: '/tmp/x.txt' })]),
    user([toolResult('tu3', [{ type: 'text', text: 'abcdef' }, { type: 'image', source: {} }, { type: 'text', text: 'gh' }])]),
  ]);
  const rows = T.collect(dir, sid);
  assert.strictEqual(rows.length, 3);
  assert.deepStrictEqual(rows[0], {
    tool: 'Bash',
    command: 'echo one',
    exit_code: 2,
    output_chars: 'Exit code 2\nboom'.length,
    host: os.hostname(),
    isolated: false,
  });
  assert.deepStrictEqual(rows[1], {
    tool: 'Bash',
    command: 'echo two',
    exit_code: 0,
    output_chars: 2,
    host: os.hostname(),
    isolated: false,
  });
  assert.strictEqual(rows[2].tool, 'Read');
  assert.strictEqual(rows[2].command, '/tmp/x.txt');
  assert.strictEqual(rows[2].exit_code, 0);
  assert.strictEqual(rows[2].output_chars, 8); // array content: sum of the text blocks only
});

test('b exit code: success without the line is 0, error without a readable code is null', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcr-'));
  const sid = 'sess-b';
  writeTranscript(dir, sid, [
    assistant([toolUse('s1', 'Bash', { command: 'true' })]),
    user([toolResult('s1', 'all fine')]),
    assistant([toolUse('s2', 'Bash', { command: 'false' })]),
    user([toolResult('s2', 'something broke', true)]),
    assistant([toolUse('s3', 'Bash', { command: 'x' })]),
    user([toolResult('s3', undefined, true)]),
    assistant([toolUse('s4', 'Bash', { command: 'y' })]),
    user([toolResult('s4', 'Exit code 143\ntimeout', true)]),
  ]);
  const rows = T.collect(dir, sid);
  assert.strictEqual(rows.length, 4);
  assert.strictEqual(rows[0].exit_code, 0); // no Exit code line, not an error
  assert.strictEqual(rows[1].exit_code, null); // error, no readable code
  assert.strictEqual(rows[2].exit_code, null); // error, no content at all
  assert.strictEqual(rows[3].exit_code, 143); // the Exit code line wins
});

test('c command over 300 chars is truncated; redaction runs before truncation', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcr-'));
  const sid = 'sess-c';
  const long = 'echo ' + 'x'.repeat(500);
  writeTranscript(dir, sid, [
    assistant([toolUse('l1', 'Bash', { command: long })]),
    user([toolResult('l1', 'done')]),
  ]);
  const rows = T.collect(dir, sid);
  assert.strictEqual(rows[0].command.length, T.COMMAND_MAX);
  assert.ok(rows[0].command.startsWith('echo '));
  assert.ok(long.length > 300);
});

test('d fake secret in a command is redacted and never appears in the serialized rows', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcr-'));
  const sid = 'sess-d';
  writeTranscript(dir, sid, [
    assistant([toolUse('k1', 'Bash', { command: `deploy --token ${SECRET}` })]),
    user([toolResult('k1', 'deployed')]),
  ]);
  const rows = T.collect(dir, sid);
  const dumped = JSON.stringify(rows);
  assert.ok(!dumped.includes(SECRET), 'the raw fake secret must not survive into the record');
  assert.ok(rows[0].command.includes('[REDACTED'), `expected a redaction tag, got: ${rows[0].command}`);
  assert.ok(rows[0].command.includes('deploy'), 'the non-secret part of the command survives');
});

test('e tool output content, prompts and assistant text never reach the rows', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcr-'));
  const sid = 'sess-e';
  writeTranscript(dir, sid, [
    user('PROMPT-MARKER-do-not-leak'),
    assistant([toolUse('o1', 'Bash', { command: 'cat notes.txt' }), { type: 'text', text: 'ASSISTANT-MARKER-do-not-leak' }]),
    user([toolResult('o1', `${OUTPUT_MARKER}: lots of text`)]),
  ]);
  const rows = T.collect(dir, sid);
  const dumped = JSON.stringify(rows);
  assert.ok(!dumped.includes(OUTPUT_MARKER), 'tool output content must not appear');
  assert.ok(!dumped.includes('PROMPT-MARKER-do-not-leak'), 'prompt text must not appear');
  assert.ok(!dumped.includes('ASSISTANT-MARKER-do-not-leak'), 'assistant text must not appear');
  assert.deepStrictEqual(Object.keys(rows[0]), T.KEYS);
  assert.strictEqual(rows[0].output_chars, `${OUTPUT_MARKER}: lots of text`.length);
});

test('f rows carry host and the isolated flag', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcr-'));
  const sid = 'sess-f';
  writeTranscript(dir, sid, [
    assistant([toolUse('h1', 'Bash', { command: 'hostname' })]),
    user([toolResult('h1', 'x')]),
  ]);
  const rows = T.collect(dir, sid, true);
  assert.strictEqual(rows[0].host, os.hostname());
  assert.strictEqual(typeof rows[0].host, 'string');
  assert.ok(rows[0].host.length > 0);
  assert.strictEqual(rows[0].isolated, true);
  assert.strictEqual(T.collect(dir, sid, false)[0].isolated, false);
  assert.strictEqual(T.collect(dir, sid)[0].isolated, false);
});

test('g illegal session id and missing config dir return null; CLI prints an error object and exits 0', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcr-'));
  assert.strictEqual(T.collect(dir, '../etc/passwd'), null);
  assert.strictEqual(T.collect(dir, ''), null);
  assert.strictEqual(T.collect('/nonexistent-config-dir-xyz', 'sess-g'), null);
  const cli = spawnSync(process.execPath, [
    path.join(__dirname, 'tool-call-record.js'),
    '--config-dir', '/nonexistent-config-dir-xyz',
    '--session', 'sess-g',
    '--out', path.join(dir, 'out.jsonl'),
    '--isolated', '0',
  ], { encoding: 'utf8' });
  assert.strictEqual(cli.status, 0);
  const parsed = JSON.parse(cli.stdout.trim());
  assert.ok(typeof parsed.error === 'string' && parsed.error.length > 0, `expected an error object, got: ${cli.stdout}`);
  assert.strictEqual(parsed.path, undefined);
  assert.ok(!fs.existsSync(path.join(dir, 'out.jsonl')), 'no record file is written on the error path');
});

test('h CLI writes one jsonl row per call and prints {"path","count"}; bad --out still exits 0 with an error', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcr-'));
  const sid = 'sess-h';
  const out = path.join(dir, 'calls.jsonl');
  writeTranscript(dir, sid, [
    assistant([toolUse('c1', 'Bash', { command: 'echo hi' }), toolUse('c2', 'Grep', { pattern: 'todo' })]),
    user([toolResult('c1', 'hi'), toolResult('c2', 'no matches')]),
  ]);
  const cli = spawnSync(process.execPath, [
    path.join(__dirname, 'tool-call-record.js'),
    '--config-dir', dir,
    '--session', sid,
    '--out', out,
    '--isolated', '1',
  ], { encoding: 'utf8' });
  assert.strictEqual(cli.status, 0);
  const parsed = JSON.parse(cli.stdout.trim());
  assert.deepStrictEqual(Object.keys(parsed), ['path', 'count']);
  assert.strictEqual(parsed.path, out);
  assert.strictEqual(parsed.count, 2);
  const lines = fs.readFileSync(out, 'utf8').split('\n').filter(Boolean);
  assert.strictEqual(lines.length, 2);
  const rows = lines.map((l) => JSON.parse(l));
  assert.strictEqual(rows[0].isolated, true);
  assert.strictEqual(rows[1].tool, 'Grep');
  assert.strictEqual(rows[1].command, 'todo');

  // An --out that cannot be written (a directory sits at the path) still exits 0 with an error object.
  const blocked = path.join(dir, 'blocked.jsonl');
  fs.mkdirSync(blocked);
  const cli2 = spawnSync(process.execPath, [
    path.join(__dirname, 'tool-call-record.js'),
    '--config-dir', dir,
    '--session', sid,
    '--out', blocked,
    '--isolated', '0',
  ], { encoding: 'utf8' });
  assert.strictEqual(cli2.status, 0);
  assert.ok(JSON.parse(cli2.stdout.trim()).error, `expected an error object, got: ${cli2.stdout}`);
});

test('i transcript with no tool calls yields an empty record with count 0', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcr-'));
  const sid = 'sess-i';
  writeTranscript(dir, sid, [user('just talk'), assistant([{ type: 'text', text: 'hello' }])]);
  const rows = T.collect(dir, sid);
  assert.deepStrictEqual(rows, []);
});

// ---- prefix swap before redaction (worktree -> ".", worker home -> "~") ----
// FAKE_WT is >=40 path chars with mixed case and digits, so without the swap the
// redactor's base64 rule swallows the whole path into [REDACTED:base64] — the bug
// these tests pin.
// Negative control: with the prefix swap in commandFor removed, tests j1, j2, j3,
// j4 and k go red (the worktree/home paths are no longer swapped, and j1's premise
// assertion documents exactly how the path dies); j5 stays green — it asserts the
// unchanged no-flag behavior.
const FAKE_WT = '/scratch/worktrees/hetero-lane-toolrec4-1224-C40rbB';
const FAKE_HOME = '/scratch/homes/worker-xyz';

test('j1 the worktree prefix is swapped to "." before redaction, so the path survives as relative', () => {
  // Premise (the bug): with no swap the base64 rule eats the whole worktree path.
  assert.ok(
    T.commandFor('Bash', { command: `cat ${FAKE_WT}/scripts/x.js` }).includes('[REDACTED:base64]'),
    'premise: without the swap the worktree path is redacted as base64',
  );
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcr-'));
  const sid = 'sess-j1';
  writeTranscript(dir, sid, [
    assistant([toolUse('w1', 'Bash', { command: `cat ${FAKE_WT}/scripts/x.js` })]),
    user([toolResult('w1', 'ok')]),
  ]);
  const rows = T.collect(dir, sid, false, FAKE_WT, '');
  assert.strictEqual(rows[0].command, 'cat ./scripts/x.js');
});

test('j2 a concatenated fake secret in the same command is still redacted while the worktree path goes relative', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcr-'));
  const sid = 'sess-j2';
  writeTranscript(dir, sid, [
    assistant([toolUse('w2', 'Bash', { command: `deploy --token ${SECRET} ${FAKE_WT}/scripts/x.js` })]),
    user([toolResult('w2', 'deployed')]),
  ]);
  const rows = T.collect(dir, sid, false, FAKE_WT, '');
  const dumped = JSON.stringify(rows);
  assert.ok(!dumped.includes(SECRET), 'the raw fake secret must not survive into the record');
  assert.ok(rows[0].command.includes('[REDACTED'), `expected a redaction tag, got: ${rows[0].command}`);
  assert.ok(rows[0].command.includes('./scripts/x.js'), `expected the relative path, got: ${rows[0].command}`);
});

test('j3 the worker home prefix is swapped to "~"', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcr-'));
  const sid = 'sess-j3';
  writeTranscript(dir, sid, [
    assistant([toolUse('w3', 'Bash', { command: `cat ${FAKE_HOME}/notes.txt` })]),
    user([toolResult('w3', 'ok')]),
  ]);
  const rows = T.collect(dir, sid, false, '', FAKE_HOME);
  assert.strictEqual(rows[0].command, 'cat ~/notes.txt');
});

test('j4 the prefix is swapped only at a boundary: "<wt>-other" stays untouched', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcr-'));
  const sid = 'sess-j4';
  writeTranscript(dir, sid, [
    assistant([toolUse('w4', 'Bash', { command: `diff ${FAKE_WT}/y.js ${FAKE_WT}-other/x.js` })]),
    user([toolResult('w4', 'ok')]),
  ]);
  const rows = T.collect(dir, sid, false, FAKE_WT, '');
  // First occurrence (followed by "/") is swapped to "./y.js". The second one
  // ("<wt>-other", followed by "-") is NOT swapped — and being a long unswapped
  // path it is then base64-redacted exactly like today. Had the swap crossed the
  // boundary, the row would read "diff ./y.js ./-other/x.js" instead.
  assert.strictEqual(rows[0].command, 'diff ./y.js [REDACTED:base64].js');
});

test('j5 without --worktree/--home (or with empty values) the record matches the pre-swap behavior', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcr-'));
  const sid = 'sess-j5';
  writeTranscript(dir, sid, [
    assistant([toolUse('w5', 'Bash', { command: `cat ${FAKE_WT}/scripts/x.js` })]),
    user([toolResult('w5', 'ok')]),
  ]);
  const noArgs = T.collect(dir, sid);
  assert.ok(noArgs[0].command.includes('[REDACTED:base64]'), `path swallowed as before, got: ${noArgs[0].command}`);
  assert.ok(!noArgs[0].command.includes('./scripts/x.js'), 'nothing swapped without the flag');
  const emptyArgs = T.collect(dir, sid, false, '', '');
  assert.strictEqual(emptyArgs[0].command, noArgs[0].command, 'empty values swap nothing');
});

test('k CLI accepts --worktree and --home; the written rows carry the swapped paths', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcr-'));
  const sid = 'sess-k';
  const out = path.join(dir, 'calls.jsonl');
  writeTranscript(dir, sid, [
    assistant([
      toolUse('p1', 'Bash', { command: `cat ${FAKE_WT}/scripts/x.js` }),
      toolUse('p2', 'Bash', { command: `ls ${FAKE_HOME}` }),
    ]),
    user([toolResult('p1', 'ok'), toolResult('p2', 'ok')]),
  ]);
  const cli = spawnSync(process.execPath, [
    path.join(__dirname, 'tool-call-record.js'),
    '--config-dir', dir,
    '--session', sid,
    '--out', out,
    '--worktree', FAKE_WT,
    '--home', FAKE_HOME,
  ], { encoding: 'utf8' });
  assert.strictEqual(cli.status, 0);
  const parsed = JSON.parse(cli.stdout.trim());
  assert.strictEqual(parsed.count, 2);
  const rows = fs.readFileSync(out, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.strictEqual(rows[0].command, 'cat ./scripts/x.js');
  assert.strictEqual(rows[1].command, 'ls ~'); // end-of-string counts as a boundary
});

// ---- toolrec6-1224: a call without a result must not look like a success ----
// Negative control: with the collect() fix reverted (the
// `|| { isError: false, content: undefined }` fallback back in place), test l
// goes red (exit_code/output_chars come out 0 instead of null). With the
// Bash-only "Exit code" parse reverted, test m goes red (the Read row records
// exit_code 7 instead of 0, and the erroring Read row 7 instead of null).

test('l a tool_use whose tool_result never arrived records null, not a fake success', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcr-'));
  const sid = 'sess-l';
  writeTranscript(dir, sid, [
    assistant([toolUse('n1', 'Bash', { command: 'echo done' })]),
    user([toolResult('n1', 'done')]),
    // Last call: the engine was killed / timed out before any tool_result landed.
    assistant([toolUse('n2', 'Bash', { command: 'sleep 99' })]),
  ]);
  const rows = T.collect(dir, sid);
  assert.strictEqual(rows.length, 2); // one row per call, result or not
  assert.deepStrictEqual(Object.keys(rows[1]), T.KEYS); // still the same six fields
  assert.strictEqual(rows[1].exit_code, null); // not 0
  assert.strictEqual(rows[1].output_chars, null); // not 0
});

test('m "Exit code" is parsed for Bash only: a Read result starting with it is not an exit code', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcr-'));
  const sid = 'sess-m';
  writeTranscript(dir, sid, [
    assistant([
      toolUse('r1', 'Read', { file_path: '/tmp/notes.txt' }),
      toolUse('r2', 'Bash', { command: 'echo notes' }),
      toolUse('r3', 'Read', { file_path: '/tmp/broken.txt' }),
    ]),
    user([
      toolResult('r1', 'Exit code 7\nwas just the first line of the file'),
      toolResult('r2', 'Exit code 7\nreal shell failure'),
      toolResult('r3', 'Exit code 7\nalso file content, but errored', true),
    ]),
  ]);
  const rows = T.collect(dir, sid);
  assert.strictEqual(rows[0].exit_code, 0); // not 7: for Read those words are content
  assert.strictEqual(rows[1].exit_code, 7); // Bash still parses the same head
  assert.strictEqual(rows[2].exit_code, null); // a non-Bash error without a real code
});

test('n the record file is owner-only (600), both when new and when a wider file already exists', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcr-'));
  const sid = 'sess-n';
  writeTranscript(dir, sid, [
    assistant([toolUse('tu1', 'Bash', { command: 'echo one' })]),
    user([toolResult('tu1', 'ok')]),
  ]);
  const fresh = path.join(dir, 'fresh.jsonl');
  const wide = path.join(dir, 'wide.jsonl');
  fs.writeFileSync(wide, 'old\n');
  fs.chmodSync(wide, 0o664);
  for (const out of [fresh, wide]) {
    const cli = spawnSync(process.execPath, [
      path.join(__dirname, 'tool-call-record.js'), '--config-dir', dir, '--session', sid, '--out', out,
    ], { encoding: 'utf8' });
    assert.strictEqual(JSON.parse(cli.stdout).count, 1);
    assert.strictEqual(fs.statSync(out).mode & 0o777, 0o600);
    assert.strictEqual(fs.readFileSync(out, 'utf8').trim().split('\n').length, 1);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});
