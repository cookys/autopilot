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
  // A close text built from a variable was refused by the old hook; it is no longer this hook's business.
  assert.equal(decide(bash(`fleet task result ${ID} done "$MSG"`), {}, { show: show(PLAIN) }), null);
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

test('an unreadable show, a variable id or a non-26-char id skips the check (allow)', () => {
  assert.equal(decide(mcp('done'), {}, { show: () => ({ ok: false, unknown: true, why: 'timeout' }) }), null);
  assert.equal(decide(mcp('done'), {}, { show: () => { throw new Error('boom'); } }), null);
  assert.equal(decide(bash('fleet task result $T done ok'), {}, { show: show(ESCALATED) }), null);
  assert.equal(decide(bash('fleet task result 01M9C1ASS done ok'), {}, { show: show(ESCALATED) }), null);
});

function sandbox(task) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'class-close-'));
  const bin = path.join(dir, 'fleet');
  fs.writeFileSync(path.join(dir, 'show.json'), JSON.stringify(task));
  fs.writeFileSync(bin, `#!/bin/sh\necho "$*" >> "${dir}/calls.log"\nif [ "$1" = task ] && [ "$2" = show ]; then cat "${dir}/show.json"; exit 0; fi\nexit 1\n`, { mode: 0o755 });
  const env = { PATH: `${dir}:${process.env.PATH}`, HOME: dir, FLEET_BIN: bin, AUTOPILOT_LIVE_DIR: path.join(dir, 'live'), AUTOPILOT_HOOK_LOG: path.join(dir, 'hook.jsonl'), AUTOPILOT_GUARD_STATS: 'off' };
  fs.mkdirSync(env.AUTOPILOT_LIVE_DIR, { mode: 0o700 });
  const run = (input, extra = {}) => spawnSync(process.execPath, [HOOK], { input: JSON.stringify(input), encoding: 'utf8', env: { ...env, ...extra }, timeout: 20000 });
  const log = () => (fs.existsSync(env.AUTOPILOT_HOOK_LOG) ? fs.readFileSync(env.AUTOPILOT_HOOK_LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const calls = () => (fs.existsSync(path.join(dir, 'calls.log')) ? fs.readFileSync(path.join(dir, 'calls.log'), 'utf8').split('\n').filter(Boolean) : []);
  return { dir, run, log, calls };
}

test('process: blocks with exit 2 and an audit row; the off switch allows and is audited; one show, no tasks read', () => {
  const sb = sandbox(ESCALATED);
  const r = sb.run(mcp('done'));
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /^BLOCKED: 升級單（反覆補丁）結案前必須寫明故障類別/);
  assert.ok(sb.log().some((x) => x.hook === 'class-close-guard' && x.rule === 'class_close' && x.decision === 'block'));
  assert.deepEqual(sb.calls(), [`task show ${ID} --json`]);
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

test('retired: close-dangling-guard has no file and no registration; class-close-guard holds its chain slot', () => {
  assert.equal(fs.existsSync(path.join(__dirname, 'close-dangling-guard.js')), false);
  const text = fs.readFileSync(path.join(__dirname, 'hooks.json'), 'utf8');
  assert.ok(!text.includes('close-dangling-guard'));
  assert.match(text, /pm-terminal-call-guard class-close-guard patrol-retire-guard/);
  assert.ok(!fs.readFileSync(path.join(__dirname, 'post-tool-chain-lib.js'), 'utf8').includes("'close-dangling-guard'"));
});
