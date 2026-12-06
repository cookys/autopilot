'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HOOK = path.join(__dirname, 'no-op-rerun-guard.js');
const REPO = path.resolve(__dirname, '..');

function runtime() {
  const base = process.env.XDG_RUNTIME_DIR || '/dev/shm';
  return fs.mkdtempSync(path.join(base, 'noop-rerun-test-'));
}

function run(input, env) {
  return spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify(input),
    encoding: 'utf8',
    timeout: 8000,
    cwd: REPO,
    env: {
      PATH: process.env.PATH,
      HOME: os.tmpdir(),
      XDG_RUNTIME_DIR: env.XDG_RUNTIME_DIR,
      AUTOPILOT_GUARD_STATS: 'off',
      AUTOPILOT_HOOK_LOG: env.AUTOPILOT_HOOK_LOG,
      AUTOPILOT_NO_OP_RERUN_MODE: env.AUTOPILOT_NO_OP_RERUN_MODE,
      AUTOPILOT_CONFIG_FILE: env.AUTOPILOT_CONFIG_FILE || '/no/such/autopilot-config.json',
    },
  });
}

test('hook (a): a green command is blocked in block mode and warned by default', () => {
  const dir = runtime();
  const log = path.join(dir, 'hook-log.jsonl');
  const cmd = 'npm test -- src/a.test.js';
  const post = {
    hook_event_name: 'PostToolUse', tool_name: 'Bash', cwd: REPO,
    tool_input: { command: cmd }, tool_response: { exit_code: 0 },
  };
  const pre = { hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: REPO, tool_input: { command: cmd } };
  const pinned = run(pre, { XDG_RUNTIME_DIR: dir, AUTOPILOT_NO_OP_RERUN_MODE: 'block', AUTOPILOT_HOOK_LOG: log });
  assert.equal(pinned.status, 0);
  const recorded = run(post, { XDG_RUNTIME_DIR: dir, AUTOPILOT_NO_OP_RERUN_MODE: 'block', AUTOPILOT_HOOK_LOG: log });
  assert.equal(recorded.status, 0);
  const blocked = run(pre, { XDG_RUNTIME_DIR: dir, AUTOPILOT_NO_OP_RERUN_MODE: 'block', AUTOPILOT_HOOK_LOG: log });
  assert.equal(blocked.status, 2);
  assert.match(blocked.stderr, /已綠，結果不會變/);
  const row = JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n').pop());
  assert.equal(row.hook, 'no-op-rerun-guard');
  assert.equal(row.rule, 'a');
  assert.equal(row.decision, 'block');
  assert.equal(row.intercepted, true);
  const warned = run(pre, { XDG_RUNTIME_DIR: dir, AUTOPILOT_HOOK_LOG: log });
  assert.equal(warned.status, 0);
  assert.match(warned.stderr, /WARN: 已綠，結果不會變 \(a\)/);
});

test('hook (a) reverse: a different command still runs', () => {
  const dir = runtime();
  const log = path.join(dir, 'hook-log.jsonl');
  const env = { XDG_RUNTIME_DIR: dir, AUTOPILOT_NO_OP_RERUN_MODE: 'block', AUTOPILOT_HOOK_LOG: log };
  run({
    hook_event_name: 'PostToolUse', tool_name: 'Bash', cwd: REPO,
    tool_input: { command: 'npm test -- src/a.test.js' }, tool_response: { exit_code: 0 },
  }, env);
  const other = run({
    hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: REPO,
    tool_input: { command: 'npm test -- src/b.test.js' },
  }, env);
  assert.equal(other.status, 0);
  assert.equal(other.stderr, '');
});

test('hook (b): one green path does not cover the merge-base range, so the full suite still runs', () => {
  const dir = runtime();
  const log = path.join(dir, 'hook-log.jsonl');
  const env = { XDG_RUNTIME_DIR: dir, AUTOPILOT_NO_OP_RERUN_MODE: 'block', AUTOPILOT_HOOK_LOG: log };
  const subsetCmd = 'npm test -- src/a.test.js';
  run({ hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: REPO, tool_input: { command: subsetCmd } }, env);
  run({
    hook_event_name: 'PostToolUse', tool_name: 'Bash', cwd: REPO,
    tool_input: { command: subsetCmd }, tool_response: { exit_code: 0 },
  }, env);
  const suite = run({
    hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: REPO, tool_input: { command: 'npm test' },
  }, env);
  assert.equal(suite.status, 0);
  assert.equal(suite.stderr, '');
  const subset = run({
    hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: REPO,
    tool_input: { command: 'npm test -- src/other.test.js' },
  }, env);
  assert.equal(subset.status, 0);
  assert.equal(subset.stderr, '');
});

test('hook (c): the same fleet send warns and still exits 0', () => {
  const dir = runtime();
  const log = path.join(dir, 'hook-log.jsonl');
  const env = { XDG_RUNTIME_DIR: dir, AUTOPILOT_NO_OP_RERUN_MODE: 'block', AUTOPILOT_HOOK_LOG: log };
  const payload = {
    hook_event_name: 'PreToolUse', tool_name: 'mcp__fleet__send', cwd: REPO,
    session_id: 'sess-1', turn_id: 'turn-1', task_id: '01M90P27MG6F5FSGVVGADXYGSM',
    tool_input: { message: '同一正文' },
  };
  const first = run(payload, env);
  assert.equal(first.status, 0);
  assert.equal(first.stderr, '');
  const second = run(payload, env);
  assert.equal(second.status, 0);
  assert.match(second.stderr, /WARN: 已綠，結果不會變 \(c\)/);
  const row = JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n').pop());
  assert.equal(row.rule, 'c');
  assert.equal(row.intercepted, false);
  const fresh = run({
    ...payload,
    tool_input: { message: '同一正文\nabc1234' },
  }, env);
  assert.equal(fresh.status, 0);
  assert.equal(fresh.stderr, '');
  const otherTurn = run({ ...payload, turn_id: 'turn-2' }, env);
  assert.equal(otherTurn.status, 0);
  assert.equal(otherTurn.stderr, '');
});

test('hook Stop reads last_assistant_message, not the tool message', () => {
  const dir = runtime();
  const log = path.join(dir, 'hook-log.jsonl');
  const env = { XDG_RUNTIME_DIR: dir, AUTOPILOT_NO_OP_RERUN_MODE: 'block', AUTOPILOT_HOOK_LOG: log };
  const stop = (assistant, toolMessage) => run({
    hook_event_name: 'Stop', cwd: REPO, session_id: 'sess-stop', turn_id: 'turn-9',
    last_assistant_message: assistant,
    tool_input: { message: toolMessage },
  }, env);
  const task = '01M90P27MG6F5FSGVVGADXYGSM';
  const first = stop(`完成 ${task}`, 'noise-1');
  assert.equal(first.status, 0);
  assert.equal(first.stderr, '');
  const second = stop(`完成 ${task}`, 'noise-2');
  assert.equal(second.status, 0);
  assert.match(second.stderr, /WARN: 已綠，結果不會變 \(c\)/);
  const moved = stop(`完成 ${task}\nabc1234`, 'noise-2');
  assert.equal(moved.status, 0);
  assert.equal(moved.stderr, '');
  const empty = run({
    hook_event_name: 'Stop', cwd: REPO, session_id: 'sess-stop', turn_id: 'turn-9',
    last_assistant_message: '',
  }, env);
  assert.equal(empty.status, 0);
  assert.equal(empty.stderr, '');
});

// ---- incremental transcript reading and file-based HEAD resolution ----

const SID = 'sess-incr';
const made = [];
test.after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
function scratch(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(d);
  return d;
}
const TASK_A = '01AAAAAAAAAAAAAAAAAAAAAAAA';
const TASK_B = '01BBBBBBBBBBBBBBBBBBBBBBBB';
const jl = (o) => `${JSON.stringify(o)}\n`;
const userLine = (text) => jl({ type: 'user', message: { role: 'user', content: text } });
const toolLine = (text) => jl({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: text }] } });
const asstLine = (text) => jl({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });

// Oracle: the pre-change whole-file rules.
function oracle(file) {
  const raw = fs.readFileSync(file, 'utf8');
  let count = 0;
  for (const line of raw.split('\n')) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if ((e && (e.type || (e.message && e.message.role))) !== 'user') continue;
    const c = e.message && e.message.content;
    if (Array.isArray(c) && c.length && c.every((p) => p && p.type === 'tool_result')) continue;
    count += 1;
  }
  const m = raw.match(/\b(01[0-9A-Z]{24})\b/);
  return { count, taskId: m ? m[1] : '' };
}

function stateRows(dir, pick) {
  const state = path.join(dir, 'autopilot-noop-rerun');
  if (!fs.existsSync(state)) return [];
  return fs.readdirSync(state).map((n) => path.join(state, n))
    .map((f) => ({ f, text: fs.readFileSync(f, 'utf8') }))
    .filter((r) => pick(r.f, r.text));
}
const msgRows = (dir) => stateRows(dir, (f, t) => t.includes('"turnId"'));
const cursorRows = (dir) => stateRows(dir, (f) => path.basename(f).startsWith('cursor-'));
const clearMsg = (dir) => msgRows(dir).forEach((r) => fs.unlinkSync(r.f));

function sandbox() {
  const dir = runtime();
  made.push(dir);
  return { dir, env: { XDG_RUNTIME_DIR: dir, AUTOPILOT_HOOK_LOG: path.join(dir, 'log.jsonl') } };
}

test('incremental: a second Stop reads only the appended segment of a large transcript', () => {
  const { dir, env } = sandbox();
  const tmp = scratch('noop-incr-');
  const tp = path.join(tmp, 't.jsonl');
  const block = userLine(`start ${TASK_A}`) + asstLine('x'.repeat(1000)).repeat(8000);
  fs.writeFileSync(tp, block);
  const preload = path.join(tmp, 'count.js');
  fs.writeFileSync(preload, `
    const fs = require('fs'); const target = process.env.COUNT_PATH; const fds = new Set(); let total = 0;
    const { openSync, readSync, readFileSync, closeSync } = fs;
    fs.openSync = function (p, ...a) { const fd = openSync.call(fs, p, ...a); if (p === target) fds.add(fd); return fd; };
    fs.closeSync = function (fd) { fds.delete(fd); return closeSync.call(fs, fd); };
    fs.readSync = function (fd, ...a) { const n = readSync.call(fs, fd, ...a); if (fds.has(fd)) total += n; return n; };
    fs.readFileSync = function (p, ...a) { const r = readFileSync.call(fs, p, ...a); if (p === target || fds.has(p)) total += Buffer.byteLength(r); return r; };
    process.on('exit', () => fs.writeFileSync(process.env.READ_LOG, String(total)));
  `);
  const readLog = path.join(tmp, 'read.txt');
  const go = () => {
    const r = spawnSync(process.execPath, ['-r', preload, HOOK], {
      input: JSON.stringify({ hook_event_name: 'Stop', cwd: REPO, session_id: SID, transcript_path: tp, last_assistant_message: 'no id here' }),
      encoding: 'utf8',
      timeout: 20000,
      env: { PATH: process.env.PATH, HOME: tmp, XDG_RUNTIME_DIR: env.XDG_RUNTIME_DIR, AUTOPILOT_GUARD_STATS: 'off', AUTOPILOT_HOOK_LOG: env.AUTOPILOT_HOOK_LOG, AUTOPILOT_CONFIG_FILE: '/no/such/config.json', COUNT_PATH: tp, READ_LOG: readLog },
    });
    assert.equal(r.status, 0, r.stderr);
    return Number(fs.readFileSync(readLog, 'utf8'));
  };
  go();
  fs.appendFileSync(tp, userLine('one more'));
  clearMsg(dir);
  const second = go();
  assert.ok(second < 200 * 1024, `second run read ${second} bytes`);
  const row = JSON.parse(msgRows(dir)[0].text);
  assert.equal(row.turnId, `${SID}#2`);
  assert.equal(row.taskId, TASK_A);
});

test('incremental parity: turn count and first task id match a full read through every file change', () => {
  const { dir, env } = sandbox();
  const tmp = scratch('noop-par-');
  const tp = path.join(tmp, 't.jsonl');
  const check = (label, sid = SID) => {
    clearMsg(dir);
    const r = run({ hook_event_name: 'Stop', cwd: REPO, session_id: sid, transcript_path: tp, last_assistant_message: 'no id here' }, env);
    assert.equal(r.status, 0, `${label}: ${r.stderr}`);
    const want = oracle(tp);
    const rows = msgRows(dir).map((x) => JSON.parse(x.text));
    if (!want.count || !want.taskId) { assert.equal(rows.length, 0, label); return; }
    assert.equal(rows.length, 1, label);
    assert.equal(rows[0].turnId, `${sid}#${want.count}`, label);
    assert.equal(rows[0].taskId, want.taskId, label);
  };
  const base = userLine('hi') + asstLine(`the "user" asked ${TASK_A}`) + toolLine('ok') + 'not json "user"\n'
    + '{"type":"us\\u0065r","message":{"content":"escaped"}}\n';
  fs.writeFileSync(tp, base);
  check('initial');
  fs.appendFileSync(tp, userLine(`again ${TASK_B}`));
  check('append');
  const half = userLine('split line');
  fs.appendFileSync(tp, half.slice(0, 20));
  check('partial line');
  fs.appendFileSync(tp, half.slice(20, -1));
  check('complete line without newline');
  fs.appendFileSync(tp, '\n');
  check('newline arrives');
  fs.writeFileSync(tp, userLine(`short ${TASK_B}`));
  check('truncated');
  const next = path.join(tmp, 'next.jsonl');
  fs.writeFileSync(next, userLine(`rotated ${TASK_A}`).repeat(5));
  fs.renameSync(next, tp);
  check('rotated');
  // Same inode, same line boundaries, different bytes: only the content hashes can tell.
  fs.writeFileSync(tp, userLine(`rotated ${TASK_B}`).repeat(5) + userLine('x'));
  check('rewritten with identical line boundaries');
  fs.writeFileSync(tp, userLine(`rewrite ${TASK_B}`) + userLine('z'.repeat(2000)).repeat(7));
  check('rewritten in place');
  check('other session', 'sess-other');
  assert.equal(cursorRows(dir).length, 1);
  const cursor = cursorRows(dir)[0].f;
  fs.writeFileSync(cursor, 'garbage{');
  check('garbage cursor', 'sess-other');
  const good = JSON.parse(fs.readFileSync(cursor, 'utf8'));
  for (const bad of [{ count: '3' }, { offset: -1 }, { offset: good.offset - 3 }, { taskId: 'nope' }]) {
    fs.writeFileSync(cursor, JSON.stringify({ ...good, ...bad }));
    check(`bad cursor ${JSON.stringify(bad)}`, 'sess-other');
  }
  fs.appendFileSync(tp, userLine('b'.repeat(5 * 1024 * 1024)) + userLine('after'));
  check('line larger than one chunk', 'sess-other');
});

test('tail read: last assistant text is found behind a huge tool result; a real user turn ends the search', () => {
  const { dir, env } = sandbox();
  const tmp = scratch('noop-tail-');
  const tp = path.join(tmp, 't.jsonl');
  const go = () => run({ hook_event_name: 'Stop', cwd: REPO, session_id: SID, turn_id: 't1', transcript_path: tp }, env);
  // TASK_A comes first in the file, so a missed tail read would fall back to the wrong id.
  for (const first of [asstLine(`old ${TASK_A}`), userLine(`q ${TASK_A}`)]) {
    clearMsg(dir);
    fs.writeFileSync(tp, first + asstLine(`done ${TASK_B}`) + toolLine('y'.repeat(5 * 1024 * 1024)) + '\n\n');
    assert.equal(go().stderr, '');
    assert.equal(JSON.parse(msgRows(dir)[0].text).taskId, TASK_B);
    assert.match(go().stderr, /\(c\)/);
  }
  clearMsg(dir);
  fs.writeFileSync(tp, asstLine(`done ${TASK_B}`) + userLine('new question'));
  assert.equal(go().status, 0);
  const emptyBody = require('node:crypto').createHash('sha256').update('').digest('hex');
  assert.deepEqual(JSON.parse(msgRows(dir)[0].text).bodies, [emptyBody]);
});

function headFixture() {
  const tmp = fs.realpathSync(scratch('noop-head-'));
  const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  const shim = path.join(tmp, 'bin');
  const calls = path.join(tmp, 'git.log');
  fs.mkdirSync(shim);
  fs.writeFileSync(path.join(shim, 'git'), `#!/bin/sh\necho "$@" >> "${calls}"\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
  const cleanEnv = { PATH: process.env.PATH, HOME: tmp, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (cwd, ...args) => {
    const r = spawnSync(realGit, ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t', '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8', env: cleanEnv });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(path.join(repo, 'sub'), { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'one');
  const check = (label, cwd, spawns = 0) => {
    const { dir, env } = sandbox();
    fs.writeFileSync(calls, '');
    const r = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'mcp__fleet__send', cwd, session_id: SID, turn_id: 't', task_id: TASK_A, tool_input: { message: 'm' } }),
      encoding: 'utf8',
      timeout: 8000,
      env: { ...cleanEnv, PATH: `${shim}:${process.env.PATH}`, XDG_RUNTIME_DIR: dir, AUTOPILOT_GUARD_STATS: 'off', AUTOPILOT_HOOK_LOG: env.AUTOPILOT_HOOK_LOG, AUTOPILOT_CONFIG_FILE: '/no/such/config.json' },
    });
    assert.equal(r.status, 0, r.stderr);
    const want = spawnSync(realGit, ['-C', cwd, 'rev-parse', 'HEAD'], { encoding: 'utf8', env: cleanEnv });
    assert.equal(JSON.parse(msgRows(dir)[0].text).head, want.status === 0 ? want.stdout.trim() : '', label);
    const n = fs.readFileSync(calls, 'utf8').split('\n').filter((l) => l.includes('rev-parse HEAD')).length;
    assert.equal(n, spawns, `${label}: rev-parse spawns`);
  };
  return { tmp, repo, git, check, realGit, shim, calls, cleanEnv };
}

test('HEAD: resolved from files like git rev-parse, without spawning rev-parse', () => {
  const { tmp, repo, git, check, shim, calls, cleanEnv } = headFixture();
  check('loose ref', repo);
  check('subdirectory', path.join(repo, 'sub'));
  git(repo, 'pack-refs', '--all');
  check('packed ref', repo);
  const wt = path.join(tmp, 'wt');
  git(repo, 'worktree', 'add', '-q', '-b', 'side', wt);
  git(wt, 'commit', '-q', '--allow-empty', '-m', 'two');
  check('linked worktree', wt);
  git(repo, 'checkout', '-q', '--detach');
  check('detached', repo);
  git(repo, 'symbolic-ref', 'refs/heads/alias', 'refs/heads/main');
  git(repo, 'symbolic-ref', 'HEAD', 'refs/heads/alias');
  check('symbolic ref chain falls back', repo, 1);
  git(repo, 'symbolic-ref', 'HEAD', 'refs/heads/unborn');
  check('unborn branch falls back', repo, 1);
  check('inside the git dir falls back', path.join(repo, '.git', 'worktrees', 'wt'), 1);
  git(repo, 'symbolic-ref', 'HEAD', 'refs/heads/main');

  // A test segment in another directory must not spawn rev-parse either.
  const { env } = sandbox();
  fs.writeFileSync(calls, '');
  for (const hook_event_name of ['PreToolUse', 'PostToolUse']) {
    const r = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({ hook_event_name, tool_name: 'Bash', cwd: repo, tool_input: { command: 'cd sub && npm test' }, tool_response: { exit_code: 0 } }),
      encoding: 'utf8',
      timeout: 8000,
      env: { ...cleanEnv, PATH: `${shim}:${process.env.PATH}`, XDG_RUNTIME_DIR: env.XDG_RUNTIME_DIR, AUTOPILOT_GUARD_STATS: 'off', AUTOPILOT_HOOK_LOG: env.AUTOPILOT_HOOK_LOG, AUTOPILOT_CONFIG_FILE: '/no/such/config.json' },
    });
    assert.equal(r.status, 0, r.stderr);
  }
  assert.equal(fs.readFileSync(calls, 'utf8').split('\n').filter((l) => l.includes('rev-parse HEAD')).length, 0);
});

// Each case: anything doubtful must be answered by git itself (one rev-parse spawn).
const gitPath = (repo, ...p) => path.join(repo, '.git', ...p);
const headSha = (git, repo) => git(repo, 'rev-parse', 'HEAD');

test('HEAD fallback: a symlinked loose ref is not shadowed by a stale packed value', () => {
  const { repo, git, check } = headFixture();
  git(repo, 'pack-refs', '--all');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'two');
  fs.renameSync(gitPath(repo, 'refs', 'heads', 'main'), gitPath(repo, 'refs', 'heads', 'target'));
  fs.symlinkSync('refs/heads/target', gitPath(repo, 'refs', 'heads', 'main'));
  check('symlink alias', repo, 1);
});

test('HEAD fallback: a symlinked HEAD goes to git', () => {
  const { repo, check } = headFixture();
  fs.unlinkSync(gitPath(repo, 'HEAD'));
  fs.symlinkSync('refs/heads/main', gitPath(repo, 'HEAD'));
  check('symlink HEAD', repo, 1);
});

test('HEAD fallback: an incomplete nested .git (objects but no refs) is not trusted', () => {
  const { repo, check } = headFixture();
  const nested = path.join(repo, 'nested');
  fs.mkdirSync(gitPath(nested, 'objects'), { recursive: true });
  fs.writeFileSync(gitPath(nested, 'HEAD'), '1'.repeat(40) + '\n');
  fs.copyFileSync(gitPath(repo, 'config'), gitPath(nested, 'config'));
  check('nested incomplete', nested, 1);
});

for (const [label, damage] of [
  ['HEAD with leading blanks', (repo, git) => fs.writeFileSync(gitPath(repo, 'HEAD'), '  ' + headSha(git, repo) + '\n')],
  ['HEAD with extra lines', (repo, git) => fs.writeFileSync(gitPath(repo, 'HEAD'), headSha(git, repo) + '\n\n\n')],
  ['loose ref with leading blanks', (repo, git) => fs.writeFileSync(gitPath(repo, 'refs', 'heads', 'main'), ' ' + headSha(git, repo) + '\n')],
  ['reftable ref storage', (repo) => fs.appendFileSync(gitPath(repo, 'config'), '[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefStorage = reftable\n')],
  ['unknown repository format', (repo) => fs.appendFileSync(gitPath(repo, 'config'), '[core]\n\trepositoryformatversion = 99\n')],
  ['broken packed-refs line after the match', (repo, git) => {
    git(repo, 'pack-refs', '--all');
    fs.appendFileSync(gitPath(repo, 'packed-refs'), 'broken line\n');
  }],
]) {
  test(`HEAD fallback: ${label}`, () => {
    const { repo, git, check } = headFixture();
    damage(repo, git);
    check(label, repo, 1);
  });
}
