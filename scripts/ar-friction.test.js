'use strict';
require('../hooks/tests/isolate-self.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const { frictionSession, writeJsonl, line, toolUse, toolResult } = require('./lib/ar-friction-fixtures');
const { makeFixture } = require('./lib/account-fixtures/shim-install');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(__dirname, 'ar-friction.js');
const SINCE = '2026-12-09T01:00:00.000Z';

function run(args, envExtra) {
  const extra = envExtra || {};
  const ownedHome = !extra.HOME;
  const home = extra.HOME || fs.mkdtempSync(path.join(os.tmpdir(), 'ar-friction-home-'));
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith('AR_FRICTION_') || key === 'CLAUDE_ACCOUNT_REGISTRY') continue;
    env[key] = value;
  }
  env.HOME = home;
  Object.assign(env, extra);
  try {
    return spawnSync(process.execPath, [SCRIPT, ...args], {
      cwd: ROOT,
      encoding: 'utf8',
      env,
    });
  } finally {
    if (ownedHome) fs.rmSync(home, { recursive: true, force: true });
  }
}

function writeStub(dir, body) {
  const file = path.join(dir, 'stub.js');
  fs.writeFileSync(file, `#!/usr/bin/env node\n${body}\n`);
  fs.chmodSync(file, 0o755);
  return file;
}

function readOut(file) {
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

function extract(dir, stubBody) {
  const transcript = path.join(dir, 'session.jsonl');
  const out = path.join(dir, 'out.jsonl');
  writeJsonl(transcript, frictionSession());
  const stub = writeStub(dir, stubBody);
  const res = run(
    ['extract', '--transcript', transcript, '--seat', 'seat-a', '--since', SINCE, '--out', out, '--task', 'TASK1'],
    { AR_FRICTION_LLM_CMD: stub }
  );
  return { res, out, rows: res.status === 0 && fs.existsSync(out) ? readOut(out) : [] };
}

const PLAIN_STUB = `
let s = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { s += d; });
process.stdin.on('end', () => {
  const events = JSON.parse(s.slice(s.indexOf('[')));
  const out = events.map((e) => ({
    n: e.n,
    desc: '合成事件',
    verdict: e.category === 'gate_block' ? 'right' : 'unknown',
  }));
  process.stdout.write(JSON.stringify(out));
});
`;

test('extracts block, retry, tool failure, and leftover worktree with minutes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ar-friction-'));
  const { res, rows } = extract(dir, PLAIN_STUB);
  assert.equal(res.status, 0, res.stderr);
  const gate = rows.find((r) => r.category === 'gate_block');
  const retry = rows.find((r) => r.category === 'retry' && r.minutes === 10);
  const fail = rows.find((r) => r.category === 'tool_fail');
  const left = rows.find((r) => r.category === 'worktree_left');
  const wait = rows.find((r) => r.category === 'wait');
  const repeat = rows.find((r) => r.category === 'repeat_manual');
  assert.ok(gate && gate.minutes === 4 && gate.gate === 'claude-home-read-guard');
  assert.equal(gate.verdict, 'right');
  assert.ok(retry);
  assert.ok(fail && fail.minutes === 3);
  assert.ok(left && left.minutes === 31);
  assert.ok(wait && wait.minutes === 20);
  assert.ok(repeat && repeat.minutes === 2 && repeat.turns === 3);
  assert.equal(rows.filter((r) => r.category === 'tool_fail').length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('quoted or path desc from the stub is cleared', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ar-friction-'));
  const { res, out } = extract(dir, `
let s = '';
process.stdin.on('data', (d) => { s += d; });
process.stdin.on('end', () => {
  const events = JSON.parse(s.slice(s.indexOf('[')));
  process.stdout.write(JSON.stringify(events.map((e) => ({
    n: e.n, desc: '看到 /tmp/x 與「引號」', verdict: 'unknown',
  }))));
});
`);
  assert.equal(res.status, 4);
  assert.equal(res.stdout, '');
  assert.equal(fs.existsSync(out), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('extra model fields do not appear on output rows', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ar-friction-'));
  const { rows } = extract(dir, `
let s = '';
process.stdin.on('data', (d) => { s += d; });
process.stdin.on('end', () => {
  const events = JSON.parse(s.slice(s.indexOf('[')));
  process.stdout.write(JSON.stringify(events.map((e) => ({
    n: e.n, desc: '沒有多餘', verdict: 'wrong', leak: 'secret-value', raw: 'nope',
  }))));
});
`);
  assert.ok(rows.length > 0);
  for (const row of rows) {
    assert.equal(Object.hasOwn(row, 'leak'), false);
    assert.equal(Object.hasOwn(row, 'raw'), false);
    assert.deepEqual(Object.keys(row).sort(), ['bytes_in', 'category', 'count', 'desc', 'gate', 'minutes', 'seat', 'task_id', 'ts', 'turns', 'verdict']);
  }
  const gate = rows.find((r) => r.category === 'gate_block');
  assert.equal(gate.verdict, 'wrong');
  assert.equal(gate.desc, '沒有多餘');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('model command failure still emits rows with empty desc and unknown verdict', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ar-friction-'));
  const { res, rows } = extract(dir, 'process.exit(1);');
  assert.equal(res.status, 0, res.stderr);
  assert.ok(rows.length > 0);
  for (const row of rows) {
    assert.equal(row.desc, '');
    assert.equal(row.verdict, 'unknown');
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('rollup sorts by minutes and counts seats', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ar-friction-'));
  const a = path.join(dir, 'a.jsonl');
  const b = path.join(dir, 'b.jsonl');
  const base = { task_id: 'T', turns: 1, verdict: 'unknown', desc: '' };
  writeJsonl(a, [
    { ...base, ts: '2026-12-09T03:00:00.000Z', seat: 's1', category: 'tool_fail', minutes: 5, gate: '', count: 1 },
    { ...base, ts: '2026-12-09T03:05:00.000Z', seat: 's1', category: 'gate_block', minutes: 9, gate: 'home-guard', count: 2, verdict: 'right' },
  ]);
  writeJsonl(b, [
    { ...base, ts: '2026-12-09T03:10:00.000Z', seat: 's2', category: 'tool_fail', minutes: 1, gate: '', count: 1 },
    { ...base, ts: '2026-12-09T03:20:00.000Z', seat: 's3', category: 'gate_block', minutes: 4, gate: 'home-guard', count: 1 },
  ]);
  const res = run(['rollup', a, b, '--top', '10', '--json']);
  assert.equal(res.status, 0, res.stderr);
  const rows = JSON.parse(res.stdout);
  assert.equal(rows[0].category, 'gate_block');
  assert.equal(rows[0].gate, 'home-guard');
  assert.equal(rows[0].minutes, 13);
  assert.equal(rows[0].count, 3);
  assert.equal(rows[0].seats, 2);
  assert.equal(rows[1].category, 'tool_fail');
  assert.equal(rows[1].minutes, 6);
  assert.equal(rows[1].seats, 2);
  const top = run(['rollup', a, b, '--top', '1']);
  assert.equal(top.status, 0, top.stderr);
  assert.match(top.stdout.split('\n')[0], /gate_block/);
  assert.equal(top.stdout.trim().split('\n').length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a hetero worktree launch without remove is worktree_left', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ar-friction-'));
  const transcript = path.join(dir, 'session.jsonl');
  const out = path.join(dir, 'out.jsonl');
  writeJsonl(transcript, [
    line('assistant', '2026-12-09T04:00:00.000Z', [toolUse('h1', 'Bash', { command: 'dispatch-hetero --lane demo' })]),
    line('user', '2026-12-09T04:01:00.000Z', [toolResult('h1', 'started', false)]),
    line('assistant', '2026-12-09T04:11:00.000Z', [{ type: 'text', text: 'still open' }]),
  ]);
  const stub = writeStub(dir, 'process.exit(1);');
  const res = run(
    ['extract', '--transcript', transcript, '--seat', 'seat-b', '--since', SINCE, '--out', out, '--task', 'TASK2'],
    { AR_FRICTION_LLM_CMD: stub }
  );
  assert.equal(res.status, 0, res.stderr);
  const rows = readOut(out);
  const left = rows.find((r) => r.category === 'worktree_left');
  assert.ok(left && left.minutes === 11);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a symlink or directory transcript exits 2 and is not read', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ar-friction-'));
  const real = path.join(dir, 'real.jsonl');
  writeJsonl(real, frictionSession());
  const link = path.join(dir, 'link.jsonl');
  fs.symlinkSync(real, link);
  const mark = path.join(dir, 'called');
  const stub = writeStub(dir, `require('node:fs').writeFileSync(${JSON.stringify(mark)}, 'x');\nprocess.exit(0);`);
  const linked = run(
    ['extract', '--transcript', link, '--seat', 'seat-a', '--since', SINCE],
    { AR_FRICTION_LLM_CMD: stub }
  );
  assert.equal(linked.status, 2);
  assert.equal(linked.stdout, '');
  assert.equal(fs.existsSync(mark), false);
  assert.match(linked.stderr, /transcript/);
  const folder = path.join(dir, 'not-a-file');
  fs.mkdirSync(folder);
  const nested = run(
    ['extract', '--transcript', folder, '--seat', 'seat-a', '--since', SINCE],
    { AR_FRICTION_LLM_CMD: stub }
  );
  assert.equal(nested.status, 2);
  assert.equal(nested.stdout, '');
  assert.equal(fs.existsSync(mark), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('extractor source names no non-Claude engine', () => {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  for (const word of ['dispatch-hetero', 'cc-shim', 'endpoint', 'glm', 'qwen', 'grok', 'agy', 'codex']) {
    assert.equal(src.includes(word), false, word);
  }
});

function seatFile(dir, project, name, rows, mtimeMs) {
  const folder = path.join(dir, project);
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, name);
  writeJsonl(file, rows);
  if (mtimeMs !== undefined) {
    const when = mtimeMs / 1000;
    fs.utimesSync(file, when, when);
  }
  return file;
}

function withMember(rows, member) {
  return [{ type: 'metadata', metadata: { member }, timestamp: '2026-12-09T00:30:00.000Z' }, ...rows];
}

test('seat discovery uses a sandbox HOME and ignores an inherited transcript root', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ar-friction-home-'));
  const root = path.join(home, '.claude', 'projects');
  const member = 'autopilot--claude';
  const file = seatFile(root, 'proj', 'kept.jsonl', withMember(frictionSession(), member));
  const stub = writeStub(home, PLAIN_STUB);
  const prev = process.env.AR_FRICTION_TRANSCRIPT_ROOT;
  process.env.AR_FRICTION_TRANSCRIPT_ROOT = path.join(home, 'missing-root');
  // The product resolves CLAUDE_CONFIG_DIR before $HOME (transcriptRoot in ar-friction.js,
  // added for the 2026-12-12 hangar ctl infra seat); a host that sets it would point
  // discovery away from the sandbox HOME fixture, so neutralize it here and restore after.
  const prevCfg = process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CLAUDE_CONFIG_DIR;
  try {
    const res = run(
      ['extract', '--seat', `ns/courier/${member}`, '--since', SINCE, '--task', 'TASKHOME'],
      { AR_FRICTION_LLM_CMD: stub, HOME: home }
    );
    assert.equal(res.status, 0, res.stderr);
    const rows = res.stdout.split('\n---\n')[0].trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.ok(rows.some((r) => r.bytes_in === fs.statSync(file).size));
  } finally {
    if (prev === undefined) delete process.env.AR_FRICTION_TRANSCRIPT_ROOT;
    else process.env.AR_FRICTION_TRANSCRIPT_ROOT = prev;
    if (prevCfg === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevCfg;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('seat maps only in-window files for that member', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ar-friction-'));
  const member = 'autopilot--claude';
  const addr = `ns/courier/${member}`;
  const keepA = seatFile(dir, 'proj-a', 'a.jsonl', withMember(frictionSession(), member));
  const keepB = seatFile(dir, 'proj-b', 'b.jsonl', withMember(frictionSession(), member).concat([
    line('assistant', '2026-12-09T02:40:00.000Z', [{ type: 'text', text: 'pad' }]),
  ]));
  seatFile(dir, 'proj-c', 'other.jsonl', withMember(frictionSession(), 'other-seat'));
  seatFile(dir, 'proj-d', 'old.jsonl', withMember(frictionSession(), member), Date.parse('2020-01-01T00:00:00.000Z'));
  const stub = writeStub(dir, PLAIN_STUB);
  const res = run(
    ['extract', '--seat', addr, '--since', SINCE, '--task', 'TASKSEAT000000000000000000'],
    { AR_FRICTION_LLM_CMD: stub, AR_FRICTION_TRANSCRIPT_ROOT: dir }
  );
  assert.equal(res.status, 0, res.stderr);
  const parts = res.stdout.split('\n---\n');
  assert.equal(parts.length, 2);
  const rows = parts[0].trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const sizes = new Set(rows.map((r) => r.bytes_in));
  assert.deepEqual(sizes, new Set([fs.statSync(keepA).size, fs.statSync(keepB).size]));
  assert.equal(rows.every((r) => r.task_id === 'TASKSEAT000000000000000000'), true);
  assert.ok(parts[1].trim().length > 0);
  const miss = run(
    ['extract', '--seat', 'ns/courier/missing-seat', '--since', SINCE],
    { AR_FRICTION_LLM_CMD: stub, AR_FRICTION_TRANSCRIPT_ROOT: dir }
  );
  assert.equal(miss.status, 2);
  assert.equal(miss.stdout, '');
  assert.equal(miss.stderr.trim().split('\n').length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('seat uuid is resolved from @uuid, directory generation, or --session', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ar-friction-'));
  const uuid = '2e85aa5e-676f-4545-b178-6451708e5e9d';
  const member = 'autopilot--claude';
  const file = seatFile(dir, 'proj', `${uuid}.jsonl`, frictionSession());
  seatFile(dir, 'other', 'not-the-session.jsonl', withMember(frictionSession(), member));
  seatFile(dir, 'stale', `${uuid}.jsonl`, frictionSession(), Date.parse('2020-01-01T00:00:00.000Z'));
  const stub = writeStub(dir, PLAIN_STUB);
  const dirCmd = writeStub(dir, `process.stdout.write(${JSON.stringify(`${member}   kind=Other generation=${uuid} state=live`)}\n);\n`);
  const env = { AR_FRICTION_LLM_CMD: stub, AR_FRICTION_TRANSCRIPT_ROOT: dir, AR_FRICTION_DIRECTORY_CMD: dirCmd };
  const byAt = run(
    ['extract', '--seat', `ns/courier/${member}@${uuid}`, '--since', SINCE, '--dry'],
    env
  );
  assert.equal(byAt.status, 0, byAt.stderr);
  const atRows = byAt.stdout.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(atRows.length, 1);
  assert.equal(atRows[0].file, `${uuid}.jsonl`);
  assert.equal(atRows[0].bytes, fs.statSync(file).size);

  const byName = run(
    ['extract', '--seat', `ns/courier/${member}`, '--since', SINCE, '--dry'],
    env
  );
  assert.equal(byName.status, 0, byName.stderr);
  const nameRows = byName.stdout.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(nameRows.length, 1);
  assert.equal(nameRows[0].file, `${uuid}.jsonl`);

  const bySession = run(
    ['extract', '--session', uuid, '--since', SINCE, '--dry'],
    env
  );
  assert.equal(bySession.status, 0, bySession.stderr);
  assert.equal(JSON.parse(bySession.stdout.trim()).file, `${uuid}.jsonl`);

  const miss = run(
    ['extract', '--seat', 'ns/courier/missing-seat', '--since', SINCE],
    env
  );
  assert.equal(miss.status, 2);
  assert.equal(miss.stderr.trim(), 'no matching transcript');

  const bad = run(
    ['extract', '--session', 'not-a-uuid', '--since', SINCE],
    { AR_FRICTION_LLM_CMD: stub, AR_FRICTION_TRANSCRIPT_ROOT: dir }
  );
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /usage/);
  const badAt = run(
    ['extract', '--seat', `ns/courier/${member}@zzzzzzzz`, '--since', SINCE],
    env
  );
  assert.equal(badAt.status, 2);
  assert.match(badAt.stderr, /usage/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('dry lists basename and bytes and does not call the stub', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ar-friction-'));
  const member = 'autopilot--claude';
  const file = seatFile(dir, 'proj', 'kept.jsonl', withMember(frictionSession(), member));
  const mark = path.join(dir, 'called');
  const stub = writeStub(dir, `require('node:fs').writeFileSync(${JSON.stringify(mark)}, 'x');\nprocess.exit(0);`);
  const res = run(
    ['extract', '--seat', `ns/courier/${member}`, '--since', SINCE, '--dry'],
    { AR_FRICTION_LLM_CMD: stub, AR_FRICTION_TRANSCRIPT_ROOT: dir }
  );
  assert.equal(res.status, 0, res.stderr);
  assert.equal(fs.existsSync(mark), false);
  const listed = res.stdout.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(listed.length, 1);
  assert.equal(listed[0].file, 'kept.jsonl');
  assert.equal(listed[0].bytes, fs.statSync(file).size);
  assert.equal(Object.hasOwn(listed[0], 'mtime'), true);
  assert.equal(res.stdout.includes(dir), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('stdout splits rows and a summary; question replaces the summary', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ar-friction-'));
  const transcript = path.join(dir, 'session.jsonl');
  writeJsonl(transcript, frictionSession());
  const stub = writeStub(dir, `
let s = '';
process.stdin.on('data', (d) => { s += d; });
process.stdin.on('end', () => {
  const raw = s.slice(s.indexOf('['));
  const events = JSON.parse(raw.slice(0, raw.lastIndexOf(']') + 1));
  const items = events.map((e) => ({ n: e.n, desc: '合成事件', verdict: 'unknown' }));
  process.stdout.write(JSON.stringify({ items, answer: '等待最久' }));
});
`);
  const res = run(
    ['extract', '--transcript', transcript, '--seat', 'seat-a', '--since', SINCE, '--question', '哪一類最久'],
    { AR_FRICTION_LLM_CMD: stub }
  );
  assert.equal(res.status, 0, res.stderr);
  const parts = res.stdout.split('\n---\n');
  assert.equal(parts.length, 2);
  const rows = parts[0].trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(rows[0].bytes_in, fs.statSync(transcript).size);
  assert.equal(parts[1].trim(), '等待最久');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a summary with a path or quote is withheld', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ar-friction-'));
  const transcript = path.join(dir, 'session.jsonl');
  writeJsonl(transcript, frictionSession());
  const stub = writeStub(dir, `
let s = '';
process.stdin.on('data', (d) => { s += d; });
process.stdin.on('end', () => {
  const raw = s.slice(s.indexOf('['));
  const events = JSON.parse(raw.slice(0, raw.lastIndexOf(']') + 1));
  const items = events.map((e) => ({ n: e.n, desc: '合成事件', verdict: 'unknown' }));
  process.stdout.write(JSON.stringify({ items, answer: '見 /tmp/x 與「引號」' }));
});
`);
  const res = run(
    ['extract', '--transcript', transcript, '--seat', 'seat-a', '--since', SINCE, '--question', '在哪'],
    { AR_FRICTION_LLM_CMD: stub }
  );
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.split('\n---\n')[1].trim(), '(summary withheld)');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a blocked result does not carry a credential or hostname into gate, prompt, or jsonl', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ar-friction-'));
  const secret = 'sk' + '-ant-api03-abcdefghijklmnopqrstuvwxyz'; // split so leak-guard does not read a literal key
  const host = 'seat-a.example.com';
  const transcript = path.join(dir, 'session.jsonl');
  writeJsonl(transcript, [
    line('assistant', '2026-12-09T02:20:00.000Z', [toolUse('g1', 'Bash', { command: 'cat secret' })]),
    line('user', '2026-12-09T02:24:00.000Z', [toolResult(
      'g1',
      `hook error: PreToolUse BLOCKED by claude-home-read-guard at ${host} token ${secret}`,
      true
    )]),
  ]);
  const promptFile = path.join(dir, 'prompt.txt');
  const stub = writeStub(dir, `
let s = '';
process.stdin.on('data', (d) => { s += d; });
process.stdin.on('end', () => {
  require('node:fs').writeFileSync(${JSON.stringify(promptFile)}, s);
  const raw = s.slice(s.indexOf('['));
  const events = JSON.parse(raw.slice(0, raw.lastIndexOf(']') + 1));
  process.stdout.write(JSON.stringify(events.map((e) => ({ n: e.n, desc: '合成事件', verdict: 'right' }))));
});
`);
  const out = path.join(dir, 'out.jsonl');
  const res = run(
    ['extract', '--transcript', transcript, '--seat', 'seat-a', '--since', SINCE, '--out', out, '--task', 'TASKGATE'],
    { AR_FRICTION_LLM_CMD: stub }
  );
  assert.equal(res.status, 0, res.stderr);
  const rows = readOut(out);
  const gate = rows.find((r) => r.category === 'gate_block');
  assert.ok(gate);
  assert.equal(gate.gate, 'claude-home-read-guard');
  const blob = fs.readFileSync(out, 'utf8') + fs.readFileSync(promptFile, 'utf8');
  assert.equal(blob.includes(secret), false);
  assert.equal(blob.includes('sk-ant-'), false);
  assert.equal(blob.includes(host), false);
  assert.equal(blob.includes('example.com'), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a hostname in desc is absent from --out and from stdout', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ar-friction-'));
  const host = 'box.example.com';
  const transcript = path.join(dir, 'session.jsonl');
  writeJsonl(transcript, frictionSession());
  const stubBody = `
let s = '';
process.stdin.on('data', (d) => { s += d; });
process.stdin.on('end', () => {
  const raw = s.slice(s.indexOf('['));
  const events = JSON.parse(raw.slice(0, raw.lastIndexOf(']') + 1));
  process.stdout.write(JSON.stringify(events.map((e) => ({ n: e.n, desc: '見 ${host}', verdict: 'unknown' }))));
});
`;
  const stub = writeStub(dir, stubBody);
  const out = path.join(dir, 'out.jsonl');
  const filed = run(
    ['extract', '--transcript', transcript, '--seat', 'seat-a', '--since', SINCE, '--out', out],
    { AR_FRICTION_LLM_CMD: stub }
  );
  assert.equal(filed.status, 4);
  assert.equal(filed.stdout, '');
  assert.equal(fs.existsSync(out), false);
  const printed = run(
    ['extract', '--transcript', transcript, '--seat', 'seat-a', '--since', SINCE],
    { AR_FRICTION_LLM_CMD: stub }
  );
  assert.equal(printed.status, 4);
  assert.equal(printed.stdout, '');
  assert.equal(printed.stdout.includes(host), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a model command that closes stdin does not crash the extract', async () => {
  const { callModel } = require('./ar-friction.js');
  const previous = process.env.AR_FRICTION_LLM_CMD;
  process.env.AR_FRICTION_LLM_CMD = '/bin/true';
  const events = Array.from({ length: 1200 }, () => ({
    category: 'tool_fail', tool: 'Bash', gate: '', count: 1, minutes: 1, turns: 1, desc: 'padding-text',
  }));
  try {
    const notes = await callModel(events, '');
    assert.equal(notes, null);
    const src = fs.readFileSync(SCRIPT, 'utf8');
    const body = src.slice(src.indexOf('function spawnCapture'), src.indexOf('async function callModel'));
    assert.match(body, /child\.stdin\.on\('error'/);
  } finally {
    if (previous === undefined) delete process.env.AR_FRICTION_LLM_CMD;
    else process.env.AR_FRICTION_LLM_CMD = previous;
  }
});

test('spawnCapture keeps utf8 text, drops stderr, and reports stdout overflow', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ar-friction-'));
  const { spawnCapture } = require('./ar-friction.js');
  const big = writeStub(dir, `
process.stdout.write('x'.repeat(1100000), () => process.exit(0));
process.stderr.write('e'.repeat(80000));
`);
  const overflowed = await spawnCapture(big, [], 'prompt');
  assert.ok(overflowed.error);
  assert.equal(overflowed.stdout, '');
  assert.equal(overflowed.stderr, '');
  const utf = writeStub(dir, `
const payload = Buffer.from('中文摩擦');
let i = 0;
function writeNext() {
  if (i >= payload.length) return process.exit(0);
  if (!process.stdout.write(payload.subarray(i, i + 1))) {
    process.stdout.once('drain', () => { i += 1; writeNext(); });
    return;
  }
  i += 1;
  setImmediate(writeNext);
}
writeNext();
process.stderr.write('noise');
`);
  const text = await spawnCapture(utf, [], '');
  assert.equal(text.error, null);
  assert.equal(text.stdout, '中文摩擦');
  assert.equal(text.stderr, '');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('model stdout split across utf8 bytes survives and oversize stdout is dropped', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ar-friction-'));
  const transcript = path.join(dir, 'session.jsonl');
  writeJsonl(transcript, frictionSession());
  const stub = writeStub(dir, `
const payload = JSON.stringify([{ n: 0, desc: '中文摩擦', verdict: 'unknown' }]);
process.stdout.write(payload, () => {
  process.stdout.write('x'.repeat(1100000), () => process.exit(0));
});
process.stderr.write('e'.repeat(200000));
`);
  const out = path.join(dir, 'out.jsonl');
  const overflowed = run(
    ['extract', '--transcript', transcript, '--seat', 'seat-a', '--since', SINCE, '--out', out, '--task', 'TASK1'],
    { AR_FRICTION_LLM_CMD: stub }
  );
  assert.equal(overflowed.status, 0, overflowed.stderr);
  const overflowRows = readOut(out);
  assert.ok(overflowRows.length > 0);
  assert.equal(overflowRows.some((row) => row.desc === '中文摩擦'), false);

  const utfStub = writeStub(dir, `
const payload = Buffer.from(JSON.stringify([{ n: 0, desc: '中文摩擦', verdict: 'unknown' }]));
let i = 0;
function writeNext() {
  if (i >= payload.length) return process.exit(0);
  if (!process.stdout.write(payload.subarray(i, i + 1))) {
    process.stdout.once('drain', () => { i += 1; writeNext(); });
    return;
  }
  i += 1;
  setImmediate(writeNext);
}
writeNext();
`);
  const utf = run(
    ['extract', '--transcript', transcript, '--seat', 'seat-a', '--since', SINCE, '--out', out, '--task', 'TASK1'],
    { AR_FRICTION_LLM_CMD: utfStub }
  );
  assert.equal(utf.status, 0, utf.stderr);
  const utfRows = readOut(out);
  assert.equal(utfRows.some((row) => row.desc === '中文摩擦'), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('gate strips a relative path and a long hostname label', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ar-friction-'));
  const rel = 'private-repo/secret.env';
  const host = 'prod-internal-service-cluster-001.example.com';
  const transcript = path.join(dir, 'session.jsonl');
  writeJsonl(transcript, [
    line('assistant', '2026-12-09T02:20:00.000Z', [toolUse('g1', 'Bash', { command: 'cat secret' })]),
    line('user', '2026-12-09T02:24:00.000Z', [toolResult(
      'g1',
      `hook error: PreToolUse BLOCKED by claude-home-read-guard reading ${rel} host ${host}`,
      true
    )]),
  ]);
  const promptFile = path.join(dir, 'prompt.txt');
  const stub = writeStub(dir, `
let s = '';
process.stdin.on('data', (d) => { s += d; });
process.stdin.on('end', () => {
  require('node:fs').writeFileSync(${JSON.stringify(promptFile)}, s);
  const raw = s.slice(s.indexOf('['));
  const events = JSON.parse(raw.slice(0, raw.lastIndexOf(']') + 1));
  process.stdout.write(JSON.stringify(events.map((e) => ({ n: e.n, desc: '合成事件', verdict: 'right' }))));
});
`);
  const out = path.join(dir, 'out.jsonl');
  const res = run(
    ['extract', '--transcript', transcript, '--seat', 'seat-a', '--since', SINCE, '--out', out, '--task', 'TASKGATE'],
    { AR_FRICTION_LLM_CMD: stub }
  );
  assert.equal(res.status, 0, res.stderr);
  const gate = readOut(out).find((r) => r.category === 'gate_block');
  assert.ok(gate);
  assert.equal(gate.gate, 'claude-home-read-guard');
  const blob = fs.readFileSync(out, 'utf8') + fs.readFileSync(promptFile, 'utf8');
  assert.equal(blob.includes(rel), false);
  assert.equal(blob.includes('private-repo'), false);
  assert.equal(blob.includes('secret.env'), false);
  assert.equal(blob.includes(host), false);
  assert.equal(blob.includes('prod-internal-service-cluster-001'), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a forbidden description drops stdout and exits 4', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ar-friction-'));
  const transcript = path.join(dir, 'session.jsonl');
  writeJsonl(transcript, frictionSession());
  const stub = writeStub(dir, `
let s = '';
process.stdin.on('data', (d) => { s += d; });
process.stdin.on('end', () => {
  const raw = s.slice(s.indexOf('['));
  const events = JSON.parse(raw.slice(0, raw.lastIndexOf(']') + 1));
  process.stdout.write(JSON.stringify(events.map((e) => ({ n: e.n, desc: '見 /tmp/x', verdict: 'unknown' }))));
});
`);
  const res = run(
    ['extract', '--transcript', transcript, '--seat', 'seat-a', '--since', SINCE],
    { AR_FRICTION_LLM_CMD: stub }
  );
  assert.equal(res.status, 4);
  assert.equal(res.stdout, '');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('category keeps only the named class', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ar-friction-'));
  const transcript = path.join(dir, 'session.jsonl');
  writeJsonl(transcript, frictionSession());
  const stub = writeStub(dir, PLAIN_STUB);
  const res = run(
    ['extract', '--transcript', transcript, '--seat', 'seat-a', '--since', SINCE, '--category', 'wait'],
    { AR_FRICTION_LLM_CMD: stub }
  );
  assert.equal(res.status, 0, res.stderr);
  const [jsonl, summary] = res.stdout.split('\n---\n');
  const rows = jsonl.trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(rows.length > 0);
  assert.equal(rows.every((r) => r.category === 'wait'), true);
  assert.match(summary, /^wait /);
  fs.rmSync(dir, { recursive: true, force: true });
});

function modelStdout() {
  return '[{"n":0,"desc":"等待下一輪","verdict":"unknown"}]\n';
}

function extractWithFixture(fx) {
  const transcript = path.join(fx.tmpDir, 'session.jsonl');
  const out = path.join(fx.tmpDir, 'out.jsonl');
  writeJsonl(transcript, frictionSession());
  return spawnSync(process.execPath, [
    SCRIPT, 'extract', '--transcript', transcript, '--seat', 'seat-a', '--since', SINCE, '--out', out, '--task', 'TASK1',
  ], { cwd: ROOT, encoding: 'utf8', env: fx.env, timeout: 60000 });
}

function waitFor(pred, ms) {
  const deadline = Date.now() + ms;
  return new Promise((resolve) => {
    const tick = () => {
      const found = pred();
      if (found) return resolve(found);
      if (Date.now() >= deadline) return resolve(null);
      setTimeout(tick, 30);
    };
    tick();
  });
}

test('account-layer stdin is a private random directory and a signal removes it', async () => {
  const fx = makeFixture({ aliases: [{ alias: 'a' }] });
  const transcript = path.join(fx.tmpDir, 'session.jsonl');
  writeJsonl(transcript, frictionSession());
  fx.shim.setControl({ default: { exit: 0, stdout: modelStdout(), hangMs: 4000 } });
  const child = spawn(process.execPath, [
    SCRIPT, 'extract', '--transcript', transcript, '--seat', 'seat-a', '--since', SINCE, '--task', 'TASK1',
  ], { cwd: ROOT, env: fx.env });
  let stdinDir = '';
  try {
    const found = await waitFor(() => {
      const names = fs.readdirSync(fx.tmpDir).filter((name) => name.startsWith('ar-friction-'));
      if (!names.length) return null;
      const dir = path.join(fx.tmpDir, names[0]);
      if (!fs.existsSync(path.join(dir, 'stdin.txt'))) return null;
      return dir;
    }, 5000);
    assert.ok(found, 'stdin temp was not created');
    const st = fs.lstatSync(found);
    assert.equal(st.isDirectory(), true);
    assert.equal(st.mode & 0o777, 0o700);
    const stdinFile = path.join(found, 'stdin.txt');
    assert.equal(fs.statSync(stdinFile).mode & 0o777, 0o600);
    stdinDir = found;
    child.kill('SIGTERM');
    const exited = await waitFor(() => (child.exitCode !== null || child.signalCode !== null ? true : null), 3000);
    assert.ok(exited, 'child did not exit after SIGTERM');
    assert.equal(fs.existsSync(stdinDir), false);
  } finally {
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
    fx.cleanup();
  }
});

test('N9 good: ar-friction.js registry present sends haiku through the account layer', () => {
  const fx = makeFixture({ aliases: [{ alias: 'a' }] });
  try {
    fx.shim.setControl({ default: { exit: 0, stdout: modelStdout() } });
    const res = extractWithFixture(fx);
    assert.equal(res.status, 0, res.stderr);
    const haiku = fx.shim.calls().filter((call) => call.argv && call.argv.includes('haiku'));
    assert.equal(haiku.length, 1);
    const fp = crypto.createHash('sha256').update(fx.tokens.a).digest('hex').slice(0, 8);
    assert.equal(haiku[0].fp, fp);
    assert.equal(haiku[0].account, 'a');
    assert.equal(haiku[0].decoy_read, false);
    assert.ok(haiku[0].argv.includes('-p'));
    const rows = readOut(path.join(fx.tmpDir, 'out.jsonl'));
    assert.equal(rows[0].desc, '等待下一輪');
  } finally {
    fx.cleanup();
  }
});

test('N9 broken: ar-friction.js unusable registry spawns 0', () => {
  const fx = makeFixture({ aliases: [{ alias: 'a' }] });
  try {
    fs.chmodSync(fx.regFile, 0o644);
    const res = extractWithFixture(fx);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(fx.shim.spawns(), 0);
    const rows = readOut(path.join(fx.tmpDir, 'out.jsonl'));
    assert.equal(rows[0].desc, '');
  } finally {
    fx.cleanup();
  }
});

test('N9 mutation: ar-friction.js invalid layer no longer returns before spawn', () => {
  const fx = makeFixture({ aliases: [{ alias: 'a' }] });
  const helper = path.join(fx.tmpDir, 'mut.js');
  fs.writeFileSync(helper, `
    const { loadPatched } = require(${JSON.stringify(path.join(__dirname, 'lib/account-fixtures/shim-install.js'))});
    const patched = loadPatched(${JSON.stringify(SCRIPT)}, [["if (layer.state === 'invalid') return null;", ""]]);
    Promise.resolve(patched.callModel([{ category: 'wait' }], '')).then((notes) => {
      process.stdout.write(JSON.stringify({ notes }));
    });
  `);
  try {
    fs.chmodSync(fx.regFile, 0o644);
    const res = spawnSync(process.execPath, [helper], { cwd: ROOT, encoding: 'utf8', env: fx.env, timeout: 60000 });
    assert.equal(res.status, 0, res.stderr);
    assert.ok(fx.shim.spawns() >= 1);
    const haiku = fx.shim.calls().filter((call) => call.argv && call.argv.includes('haiku'));
    assert.equal(haiku.length, 1);
    assert.equal(haiku[0].fp, '');
    assert.equal(haiku[0].account, null);
  } finally {
    fx.cleanup();
  }
});

// 01M9CZ29HP: findRepeat must give the same answer as the old string-join search, and finish on a long window.
function findRepeatReference(calls) {
  const sig = calls.map((c) => `${c.name}\0${c.norm}`);
  let best = null;
  const maxN = Math.floor(sig.length / 2);
  for (let n = 3; n <= maxN; n += 1) {
    for (let i = 0; i + n <= sig.length; i += 1) {
      const needle = sig.slice(i, i + n).join('\n');
      for (let j = i + n; j + n <= sig.length; j += 1) {
        if (sig.slice(j, j + n).join('\n') !== needle) continue;
        if (!best || j < best.j || (j === best.j && n > best.n)) best = { j, n };
      }
    }
  }
  return best;
}

test('findRepeat matches the reference search on random call sequences', () => {
  const { findRepeat } = require('./ar-friction');
  let seed = 7;
  const rnd = (k) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % k; };
  for (let round = 0; round < 400; round += 1) {
    const len = rnd(28);
    const alphabet = 1 + rnd(4);
    const calls = Array.from({ length: len }, () => ({ name: 'Bash', norm: `c${rnd(alphabet)}` }));
    assert.deepEqual(findRepeat(calls), findRepeatReference(calls), JSON.stringify(calls.map((c) => c.norm)));
  }
});

test('findRepeat finishes on a 4000-call window', () => {
  const { findRepeat } = require('./ar-friction');
  const calls = Array.from({ length: 4000 }, (_, k) => ({ name: 'Bash', norm: `c${k % 7}` }));
  const t0 = Date.now();
  const got = findRepeat(calls);
  assert.deepEqual(got, { j: 7, n: 7 });
  assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0}ms`);
});

test('transcriptRoot honours CLAUDE_CONFIG_DIR, override first', () => {
  const { transcriptRoot } = require('./ar-friction.js');
  const keys = ['AR_FRICTION_TRANSCRIPT_ROOT', 'CLAUDE_CONFIG_DIR', 'HOME'];
  const saved = keys.map((k) => process.env[k]);
  try {
    delete process.env.AR_FRICTION_TRANSCRIPT_ROOT; delete process.env.CLAUDE_CONFIG_DIR; process.env.HOME = '/h';
    assert.equal(transcriptRoot(), path.join('/h', '.claude', 'projects'));
    process.env.CLAUDE_CONFIG_DIR = '/cfg';
    assert.equal(transcriptRoot(), path.join('/cfg', 'projects'));
    process.env.AR_FRICTION_TRANSCRIPT_ROOT = '/o';
    assert.equal(transcriptRoot(), '/o');
  } finally {
    keys.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; });
  }
});

test('eachJsonlRow reads rows that span the 1 MiB read chunk', () => {
  const { eachJsonlRow } = require('./ar-friction.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arf-big-'));
  try {
    const f = path.join(dir, 't.jsonl');
    const big = 'x'.repeat(1536 * 1024);
    fs.writeFileSync(f, `${JSON.stringify({ a: 1, big })}\nnot json\n${JSON.stringify({ a: 2 })}`);
    const rows = [];
    const bytes = eachJsonlRow(f, (r) => rows.push(r));
    assert.deepStrictEqual(rows.map((r) => r.a), [1, 2]);
    assert.strictEqual(rows[0].big.length, big.length);
    assert.strictEqual(bytes, fs.statSync(f).size);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
