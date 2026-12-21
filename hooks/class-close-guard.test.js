'use strict';
// class-close-guard: the class-escalation close check that outlived close-dangling-guard (retired in hook-slim C4).
// In-process decide() with an injected show, plus the real process with a fake fleet in a temp dir. No real fleet.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HOOK = path.join(__dirname, 'class-close-guard.js');
const { decide, bashCalls } = require('./class-close-guard.js');
const ID = '01M9C1ASSC0SECHECK00000001';
const ESCALATED = { task_id: ID, escalation: { level: 'class_ticket' } };
const PLAIN = { task_id: ID, title: 'x' };
const show = (task) => () => ({ ok: true, task });
const mcp = (text, result = 'done') => ({ tool_name: 'mcp__fleet__task_result', tool_input: { message_id: ID, result, content: text } });
const bash = (command) => ({ tool_name: 'Bash', tool_input: { command } });

test('an escalated task closed done without a fault class is refused; with a class it passes', () => {
  const blocked = decide(mcp('done'), {}, { show: show(ESCALATED) });
  assert.ok(blocked && /故障類別/.test(blocked[0]));
  assert.equal(decide(mcp('done\nClass: recurring-patch'), {}, { show: show(ESCALATED) }), null);
  assert.equal(decide(mcp('done'), {}, { show: show(PLAIN) }), null);
});

test('the retired dangling rule is gone: 建議 / 下一步 / 後續 in a done close is not refused, and no task list is read', () => {
  const text = '做完了。建議下一步另開單處理 X，後續再看。';
  assert.equal(decide(mcp(text), {}, { show: show(PLAIN), tasks: () => { throw new Error('tasks must not be read'); } }), null);
  assert.equal(decide(bash(`fleet task result ${ID} done '${text}'`), {}, { show: show(PLAIN) }), null);
  for (const text of ['"$MSG"', '"$(cat f)"']) {
    assert.ok(decide(bash(`fleet task result ${ID} done ${text}`), {}, { show: show(PLAIN) }));
  }
});

test('Bash forms: result <id> done and close <id> are checked; progress, accepted and reads are not', () => {
  const dep = { show: show(ESCALATED) };
  assert.ok(decide(bash(`fleet task result ${ID} done 'ok'`), {}, dep));
  assert.ok(decide(bash(`fleet task close ${ID}`), {}, dep));
  assert.equal(decide(bash(`fleet task result ${ID} done "$(cat <<'EOF'\nok\nClass: recurring-patch\nEOF\n)"`), {}, dep), null);
  assert.equal(decide(bash(`fleet task result ${ID} in_progress 'still going'`), {}, dep), null);
  assert.equal(decide(bash(`fleet task show ${ID}`), {}, dep), null);
  assert.equal(decide(mcp('x', 'accepted'), {}, dep), null);
  const calls = [];
  bashCalls(`fleet task result ${ID} done 'a b'`, calls);
  assert.deepEqual(calls.map((c) => [c.id, c.idLiteral, c.text]), [[ID, true, 'a b']]);
});

test('an unreadable show, a variable id or a non-26-char id refuses that one close', () => {
  const unread = decide(mcp('done'), {}, { show: () => ({ ok: false, unknown: true, why: 'timeout' }) });
  assert.equal(unread, null);
  const thrown = decide(mcp('done'), {}, { show: () => { throw new Error('boom'); } });
  assert.equal(thrown, null);
  const variable = decide(bash('fleet task result $T done ok'), {}, { show: show(ESCALATED) });
  assert.ok(variable && /字面值/.test(variable[0]) && /26 碼/.test(variable[0]));
  const short = decide(bash('fleet task result 01M9C1ASS done ok'), {}, { show: show(ESCALATED) });
  assert.ok(short && /不是完整 26 碼/.test(short[0]) && /26 碼/.test(short[0]));
});

function sandbox(task) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'class-close-'));
  const bin = path.join(dir, 'fleet');
  fs.writeFileSync(path.join(dir, 'show.json'), JSON.stringify(task));
  fs.writeFileSync(bin, `#!/bin/sh\necho "$*" >> "${dir}/calls.log"\nif [ "$1" = task ] && [ "$2" = show ]; then cat "${dir}/show.json"; exit 0; fi\nexit 1\n`, { mode: 0o755 });
  const env = { PATH: `${dir}:${process.env.PATH}`, HOME: dir, FLEET_BIN: bin, AUTOPILOT_LIVE_DIR: path.join(dir, 'live'), AUTOPILOT_HOOK_LOG: path.join(dir, 'hook.jsonl'), AUTOPILOT_GUARD_STATS: 'off', AUTOPILOT_HOOK_MODE_CLASS_CLOSE_GUARD: 'enforce' };
  fs.mkdirSync(env.AUTOPILOT_LIVE_DIR, { mode: 0o700 });
  const run = (input, extra = {}) => spawnSync(process.execPath, [HOOK], { input: JSON.stringify(input), encoding: 'utf8', env: { ...env, ...extra }, timeout: 20000 });
  const log = () => (fs.existsSync(env.AUTOPILOT_HOOK_LOG) ? fs.readFileSync(env.AUTOPILOT_HOOK_LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const calls = () => (fs.existsSync(path.join(dir, 'calls.log')) ? fs.readFileSync(path.join(dir, 'calls.log'), 'utf8').split('\n').filter(Boolean) : []);
  return { dir, run, log, calls, env };
}

function seedShow(env, task) {
  const frc = require('../scripts/lib/fleet-read-cache.js');
  frc.storeEntry(['task', 'show', task.task_id, '--json'], { env, bin: 'fleet' }, { status: 0, stdout: JSON.stringify(task) });
}

test('cache miss refuses that close and does not spawn fleet; a cached show still applies the class check', () => {
  const miss = sandbox(ESCALATED);
  const m = miss.run(mcp('done'));
  assert.equal(m.status, 0, m.stderr);
  assert.match(m.stderr, /class-close-guard.*01M9C1ASSC0SECHECK00000001/);
  assert.doesNotMatch(m.stderr, /故障類別/);
  assert.deepEqual(miss.calls(), [], miss.calls().join('\n'));
  fs.rmSync(miss.dir, { recursive: true, force: true });

  const hit = sandbox(ESCALATED);
  seedShow(hit.env, ESCALATED);
  const h = hit.run(mcp('done'));
  assert.equal(h.status, 0, h.stderr);
  assert.doesNotMatch(h.stderr, /BLOCKED/);
  assert.deepEqual(hit.calls(), [], hit.calls().join('\n'));
  fs.rmSync(hit.dir, { recursive: true, force: true });
});

test('process: blocks with exit 2 and an audit row; the off switch allows and is audited; the cached show spawns no fleet', () => {
  const sb = sandbox(ESCALATED);
  seedShow(sb.env, ESCALATED);
  const r = sb.run(mcp('done'));
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /BLOCKED/);
  assert.ok(!sb.log().some((x) => x.hook === 'class-close-guard' && x.rule === 'class_close' && x.decision === 'block'));
  assert.deepEqual(sb.calls(), []);
  const off = sb.run(mcp('done'), { AUTOPILOT_CLASS_CLOSE_GUARD: 'off' });
  assert.equal(off.status, 0);
  assert.ok(sb.log().some((x) => x.rule === 'off' && x.decision === 'allow'));
  const ok = sb.run(mcp('done\nClass: recurring-patch'));
  assert.equal(ok.status, 0, ok.stderr);
  fs.rmSync(sb.dir, { recursive: true, force: true });
});

test('process: a Bash command that is not a fleet result/close starts no fleet process', () => {
  const sb = sandbox(ESCALATED);
  assert.equal(sb.run(bash('ls -la')).status, 0);
  assert.equal(sb.run(bash('fleet tasks --mine')).status, 0);
  assert.deepEqual(sb.calls(), []);
  fs.rmSync(sb.dir, { recursive: true, force: true });
});

test('negative control: allowing an unresolved close is the bug; Stop and a plain cached task are not refused', () => {
  const short = bash('fleet task result 01M9C1ASS done ok');
  assert.ok(decide(short, {}, { show: show(ESCALATED) }));
  const src = fs.readFileSync(HOOK, 'utf8');
  const from = /return unresolved\([\s\S]*?\);/g;
  assert.ok(from.test(src), 'mutant anchor missing');
  const file = path.join(__dirname, `.mut-class-close-${process.pid}.js`);
  fs.writeFileSync(file, src.replace(from, 'return null;'));
  try {
    const mut = require(file);
    assert.equal(mut.decide(short, {}, { show: show(ESCALATED) }), null, 'mutant lets a short id through');
  } finally { fs.rmSync(file, { force: true }); }
  assert.equal(decide({ hook_event_name: 'Stop', ...mcp('done') }, {}, { show: show(ESCALATED) }), null);
  assert.equal(decide(mcp('done'), {}, { show: show(PLAIN) }), null);
  assert.equal(decide(bash(`fleet task show ${ID}`), {}, { show: show(ESCALATED) }), null);
});

test('retired: close-dangling-guard is a tombstone and not registered; class-close-guard holds its chain slot', () => {
  const retired = path.join(__dirname, 'close-dangling-guard.js');
  assert.equal(fs.existsSync(retired), true);
  assert.equal(fs.readFileSync(retired, 'utf8').includes('已刪 hook 的墓碑'), true);
  const text = fs.readFileSync(path.join(__dirname, 'hooks.json'), 'utf8');
  assert.ok(!text.includes('close-dangling-guard'));
  assert.match(text, /pm-terminal-call-guard class-close-guard patrol-retire-guard/);
  assert.ok(!fs.readFileSync(path.join(__dirname, 'post-tool-chain-lib.js'), 'utf8').includes("'close-dangling-guard'"));
});
