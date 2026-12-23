'use strict';
/**
 * PM-seat intake hooks A/B/C.
 * Run: node --test hooks/pm-intake-hooks.test.js
 *
 * MUTATION (core action removed → this case goes red):
 * - Hook A: deleting the additionalContext write → "stub output reaches additionalContext".
 * - Hook B: deleting the missing-verdict block → "missing verdict blocks".
 * - Hook C: deleting the forbid-regex deny → "F2 vzdump whole-VM migration denies".
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const FIXTURE = path.join(__dirname, 'fixtures/pm-intake/constraints.md');
const HOOK_A = path.join(__dirname, 'pm-intake-a.js');
const HOOK_B = path.join(__dirname, 'pm-intake-b.js');
const HOOK_C = path.join(__dirname, 'pm-intake-c.js');
const VERDICT_SH = path.join(ROOT, 'scripts/pm-intake-verdict.sh');
const PM = 'cookys/<host>/pm--claude';
const OTHER = 'cookys/<host>/fleet--claude';
const TASK = '01M7XFGT2GCRD8WFJVCANF4HCK';
const CONFIRM = '01M7XFGT2GCRD8WFJVCANF4HCM';

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'pm-intake-'));
}

function run(hook, payload, env) {
  return spawnSync(process.execPath, [hook], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 20000,
    env: {
      ...process.env,
      HOME: env.HOME,
      FLEET_ADDRESS: env.FLEET_ADDRESS || '',
      AUTOPILOT_FLEET_ADDRESS: env.FLEET_ADDRESS || '',
      PM_INTAKE_BIN: env.PM_INTAKE_BIN || '',
      PM_CONSTRAINTS_FILE: env.PM_CONSTRAINTS_FILE || '',
      PM_INTAKE_LOG: env.PM_INTAKE_LOG || '',
      PM_HOST_DENY_FILE: env.PM_HOST_DENY_FILE || path.join(env.HOME, 'no-deny.txt'),
      PM_PLAN_REPO: env.PM_PLAN_REPO || '',
      PM_ANSWER_LOOKUP_BIN: env.PM_ANSWER_LOOKUP_BIN || '',
      AUTOPILOT_PATROL_NOTICES: env.AUTOPILOT_PATROL_NOTICES || '',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    },
  });
}

function writeExe(file, body) {
  fs.writeFileSync(file, body, { mode: 0o755 });
}

function gitRepo(dir) {
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@example.com',
  };
  const g = (args) => {
    const r = spawnSync('git', args, { cwd: dir, env, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(r.stderr || r.stdout);
  };
  g(['init', '-q']);
  g(['config', 'user.email', 't@example.com']);
  g(['config', 'user.name', 't']);
  fs.writeFileSync(path.join(dir, 'plan.md'), '搬遷計畫：目錄打包，不用 vzdump。\n');
  g(['add', 'plan.md']);
  g(['commit', '-q', '-m', 'plan']);
  const sha = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: dir, env, encoding: 'utf8' }).stdout.trim();
  return sha;
}

function transcript(dir, text) {
  const p = path.join(dir, 't.jsonl');
  fs.writeFileSync(p, `${JSON.stringify({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  })}\n`);
  return p;
}

test('stub output reaches additionalContext', () => {
  const home = tmp();
  const bin = path.join(home, 'pm-intake');
  writeExe(bin, '#!/bin/sh\ncat >/dev/null\nprintf "%s\\n" "## constraints" "- all of them" "- second" "## hits"\n');
  for (let i = 1; i <= 12; i += 1) fs.appendFileSync(bin, `echo hit-${i}\n`);
  const r = run(HOOK_A, { hook_event_name: 'UserPromptSubmit', prompt: 'Flash-Next 在哪' }, {
    HOME: home, FLEET_ADDRESS: PM, PM_INTAKE_BIN: bin,
  });
  assert.strictEqual(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  const ctx = out.hookSpecificOutput.additionalContext;
  assert.match(ctx, /all of them/);
  assert.match(ctx, /second/);
  assert.match(ctx, /hit-10/);
  assert.doesNotMatch(ctx, /hit-11/);
  assert.doesNotMatch(ctx, /hit-12/);
});

test('non-PM seat is silent exit 0', () => {
  const home = tmp();
  const bin = path.join(home, 'pm-intake');
  writeExe(bin, '#!/bin/sh\necho SHOULD_NOT_RUN; exit 99\n');
  const r = run(HOOK_A, { hook_event_name: 'UserPromptSubmit', prompt: 'hello' }, {
    HOME: home, FLEET_ADDRESS: OTHER, PM_INTAKE_BIN: bin,
  });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout, '');
});

test('missing verdict blocks', () => {
  const home = tmp();
  const log = path.join(home, 'intake.jsonl');
  const tp = transcript(home, '建議改用目錄打包，我會派給 fleet。選項 A) 打包 B) vzdump');
  const r = run(HOOK_B, { hook_event_name: 'Stop', transcript_path: tp }, {
    HOME: home, FLEET_ADDRESS: PM, PM_INTAKE_LOG: log,
  });
  assert.strictEqual(r.status, 0);
  const out = JSON.parse(r.stdout);
  assert.strictEqual(out.decision, 'block');
  assert.match(out.reason, /判定/);
  assert.strictEqual(fs.existsSync(log), false);
});

test('verdict plus evidence passes and logs', () => {
  const home = tmp();
  const log = path.join(home, 'intake.jsonl');
  const tp = transcript(home, `建議先查。\n判定：沒有 docs/plans/x.md@abc1234 擁有 lane：fleet`);
  const r = run(HOOK_B, { hook_event_name: 'Stop', transcript_path: tp }, {
    HOME: home, FLEET_ADDRESS: PM, PM_INTAKE_LOG: log,
  });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout, '');
  const line = fs.readFileSync(log, 'utf8').trim();
  const rec = JSON.parse(line);
  assert.strictEqual(rec.verdict, '沒有');
});

test('已經有 without a confirm id blocks', () => {
  const home = tmp();
  const log = path.join(home, 'intake.jsonl');
  const tp = transcript(home, `建議沿用。\n判定：已經有 docs/plans/x.md@abc1234`);
  const r = run(HOOK_B, { hook_event_name: 'Stop', transcript_path: tp }, {
    HOME: home, FLEET_ADDRESS: PM, PM_INTAKE_LOG: log,
  });
  const out = JSON.parse(r.stdout);
  assert.strictEqual(out.decision, 'block');
  assert.match(out.reason, /待確認|確認/);
});

test('已經有 with 待確認 passes', () => {
  const home = tmp();
  const log = path.join(home, 'intake.jsonl');
  const tp = transcript(home, `推薦沿用。\n判定：已經有 docs/plans/x.md@abc1234\n待確認 ${CONFIRM}`);
  const r = run(HOOK_B, { hook_event_name: 'Stop', transcript_path: tp }, {
    HOME: home, FLEET_ADDRESS: PM, PM_INTAKE_LOG: log,
  });
  assert.strictEqual(r.stdout, '', r.stdout + r.stderr);
  assert.strictEqual(JSON.parse(fs.readFileSync(log, 'utf8')).verdict, '已經有');
});

test('stop_hook_active passes', () => {
  const home = tmp();
  const tp = transcript(home, '建議改一下。');
  const r = run(HOOK_B, { hook_event_name: 'Stop', transcript_path: tp, stop_hook_active: true }, {
    HOME: home, FLEET_ADDRESS: PM, PM_INTAKE_LOG: path.join(home, 'intake.jsonl'),
  });
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stdout, '');
});

test('host deny refuses the log line and blocks', () => {
  const home = tmp();
  const log = path.join(home, 'intake.jsonl');
  const deny = path.join(home, 'deny.txt');
  fs.writeFileSync(deny, 'secretbox\n');
  const tp = transcript(home, '建議不要。\n判定：沒有 docs/a.md@abc1234 擁有 lane：fleet secretbox');
  const r = run(HOOK_B, { hook_event_name: 'Stop', transcript_path: tp }, {
    HOME: home, FLEET_ADDRESS: PM, PM_INTAKE_LOG: log, PM_HOST_DENY_FILE: deny,
  });
  const out = JSON.parse(r.stdout);
  assert.strictEqual(out.decision, 'block');
  assert.match(out.reason, /secretbox/);
  assert.strictEqual(fs.existsSync(log), false);
});


// ---- script-recorded verdicts (pm-intake-verdict.sh) ----
const T_USER = '2026-12-01T10:00:00.000Z';
const T_BEFORE = '2026-12-01T09:59:00.000Z';
const T_AFTER = '2026-12-01T10:00:05.000Z';

function turnTranscript(dir, { text, dispatch, tasks, userTs = T_USER, bash }) {
  const lines = [
    { type: 'user', timestamp: userTs, message: { role: 'user', content: '幫我看一下' } },
  ];
  const blocks = [];
  const results = [];
  if (dispatch) blocks.push({ type: 'tool_use', name: 'mcp__fleet__dispatch', input: { task: 'x' } });
  (tasks || []).forEach((t, i) => {
    const spec = typeof t === 'string' ? { task: t } : t;
    const id = `tu_${i}`;
    blocks.push({ type: 'tool_use', id, name: 'mcp__fleet__dispatch', input: { task: spec.task } });
    results.push({ type: 'tool_result', tool_use_id: id, is_error: spec.error === true, content: spec.raw !== undefined ? spec.raw : (spec.noId ? 'refused' : '{"message_id":"01ABC"}') });
  });
  for (const b of [].concat(bash || [])) blocks.push({ type: 'tool_use', name: 'Bash', input: { command: b } });
  if (blocks.length) {
    lines.push({ type: 'assistant', message: { role: 'assistant', content: blocks } });
    lines.push({ type: 'user', message: { role: 'user', content: results.length ? results : [{ type: 'tool_result', content: 'ok' }] } });
  }
  lines.push({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
  const p = path.join(dir, 'turn.jsonl');
  fs.writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return p;
}

function scriptLine(ts, sid = '') {
  return `${JSON.stringify({ ts, verdict: '沒有', ref: TASK, source: 'script', session_id: sid })}\n`;
}

function stopB(home, tp, log, extra) {
  return run(HOOK_B, { hook_event_name: 'Stop', transcript_path: tp, ...(extra || {}) }, {
    HOME: home, FLEET_ADDRESS: PM, PM_INTAKE_LOG: log,
  });
}

test('status report with advice word, no option marker, no dispatch does not block', () => {
  const home = tmp();
  const tp = turnTranscript(home, { text: '目前進度：建議的修正已合併，等 PM 看。' });
  const r = stopB(home, tp, path.join(home, 'l.jsonl'));
  assert.strictEqual(r.stdout, '', r.stdout + r.stderr);
});

test('dispatch tool_use without a recorded verdict blocks and names the script', () => {
  const home = tmp();
  const tp = turnTranscript(home, { text: '已派給 fleet。', dispatch: true });
  const out = JSON.parse(stopB(home, tp, path.join(home, 'l.jsonl')).stdout);
  assert.strictEqual(out.decision, 'block');
  assert.match(out.reason, /pm-intake-verdict\.sh/);
});

test('Bash fleet dispatch counts as a dispatch', () => {
  const home = tmp();
  const tp = turnTranscript(home, { text: '好了。', bash: 'fleet dispatch --to x "do it"' });
  const out = JSON.parse(stopB(home, tp, path.join(home, 'l.jsonl')).stdout);
  assert.match(out.reason, /pm-intake-verdict\.sh/);
});

test('advice with option marker blocks; fenced dispatch word alone does not', () => {
  const home = tmp();
  const log = path.join(home, 'l.jsonl');
  const a = turnTranscript(home, { text: '我建議 方案 A 或 B。' });
  assert.strictEqual(JSON.parse(stopB(home, a, log).stdout).decision, 'block');
  const b = turnTranscript(home, { text: '範例：\n```\nfleet dispatch x\n```' });
  assert.strictEqual(stopB(home, b, log).stdout, '');
});

test('script record from this turn passes without rewriting the log', () => {
  const home = tmp();
  const log = path.join(home, 'l.jsonl');
  fs.writeFileSync(log, scriptLine(T_AFTER));
  const tp = turnTranscript(home, { text: '已派。', dispatch: true });
  const r = stopB(home, tp, log);
  assert.strictEqual(r.stdout, '', r.stdout + r.stderr);
  assert.strictEqual(fs.readFileSync(log, 'utf8').trim().split('\n').length, 1);
});

test('script record from the previous turn still blocks', () => {
  const home = tmp();
  const log = path.join(home, 'l.jsonl');
  fs.writeFileSync(log, scriptLine(T_BEFORE));
  const tp = turnTranscript(home, { text: '已派。', dispatch: true });
  assert.strictEqual(JSON.parse(stopB(home, tp, log).stdout).decision, 'block');
});

test('no transcript timestamp: fresh record passes, stale or foreign-session record blocks', () => {
  const home = tmp();
  const log = path.join(home, 'l.jsonl');
  const tp = turnTranscript(home, { text: '已派。', dispatch: true, userTs: null });
  fs.writeFileSync(log, scriptLine(new Date().toISOString(), 'sess-1'));
  assert.strictEqual(stopB(home, tp, log, { session_id: 'sess-1' }).stdout, '');
  assert.strictEqual(JSON.parse(stopB(home, tp, log, { session_id: 'sess-2' }).stdout).decision, 'block');
  fs.writeFileSync(log, scriptLine(new Date(Date.now() - 11 * 60 * 1000).toISOString()));
  assert.strictEqual(JSON.parse(stopB(home, tp, log).stdout).decision, 'block');
});

test('legacy verdict line still works alongside the new rules', () => {
  const home = tmp();
  const log = path.join(home, 'l.jsonl');
  const tp = turnTranscript(home, { text: `已派。\n判定：沒有 docs/a.md@abc1234 擁有 lane：fleet`, dispatch: true });
  assert.strictEqual(stopB(home, tp, log).stdout, '');
  assert.strictEqual(JSON.parse(fs.readFileSync(log, 'utf8')).verdict, '沒有');
});

// ---- dispatch-body verdict lines (chores plan §3.7 item 2) ----
const GOOD_BODY = `判定：沒有 docs/a.md@abc1234 擁有 lane：fleet\n做 X。`;
const NO_VERDICT_BODY = '做 Y。';

test('body verdict: 2 dispatches, only 1 qualified, blocks', () => {
  const home = tmp();
  const tp = turnTranscript(home, { text: '已派。', tasks: [GOOD_BODY, NO_VERDICT_BODY] });
  assert.strictEqual(JSON.parse(stopB(home, tp, path.join(home, 'l.jsonl')).stdout).decision, 'block');
});

test('body verdict: 2 dispatches both qualified, passes and logs both', () => {
  const home = tmp();
  const log = path.join(home, 'l.jsonl');
  const tp = turnTranscript(home, { text: '已派。', tasks: [GOOD_BODY, GOOD_BODY] });
  const r = stopB(home, tp, log);
  assert.strictEqual(r.stdout, '', r.stdout + r.stderr);
  assert.strictEqual(fs.readFileSync(log, 'utf8').trim().split('\n').length, 2);
});

test('body verdict: line beyond the first 5 lines is not recognised', () => {
  const home = tmp();
  const late = `${'前言\n'.repeat(19)}${GOOD_BODY}`;
  const tp = turnTranscript(home, { text: '已派。', tasks: [late] });
  assert.strictEqual(JSON.parse(stopB(home, tp, path.join(home, 'l.jsonl')).stdout).decision, 'block');
});

test('body verdict: unqualified line (no evidence) fails closed', () => {
  const home = tmp();
  const tp = turnTranscript(home, { text: '已派。', tasks: ['判定：沒有\n做 X。'] });
  assert.strictEqual(JSON.parse(stopB(home, tp, path.join(home, 'l.jsonl')).stdout).decision, 'block');
});

test('body verdict: a machine ledger (pm-intake-chore.jsonl) cannot release the block', () => {
  const home = tmp();
  const stateDir = path.join(home, '.local', 'state', 'autopilot');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'pm-intake-chore.jsonl'), scriptLine(T_AFTER));
  const log = path.join(home, 'l.jsonl'); // PM_INTAKE_LOG stays empty of script records
  const tp = turnTranscript(home, { text: '已派。', tasks: [NO_VERDICT_BODY] });
  assert.strictEqual(JSON.parse(stopB(home, tp, log).stdout).decision, 'block');
  // even a machine-written line with source:"dispatch-body" in the script log does not count
  fs.writeFileSync(log, `${JSON.stringify({ ts: T_AFTER, verdict: '沒有', source: 'dispatch-body' })}\n`);
  assert.strictEqual(JSON.parse(stopB(home, tp, log).stdout).decision, 'block');
});

const blocksIt = (home, tp) => JSON.parse(stopB(home, tp, path.join(home, 'l.jsonl')).stdout).decision === 'block';
const BASH_BODY = '判定：沒有 docs/a.md@abc1234 擁有 lane：fleet';

test('body verdict: Bash dispatch is never relaxed (falls back to the old rules)', () => {
  const home = tmp();
  assert.ok(blocksIt(home, turnTranscript(home, { text: '好了。', bash: `fleet dispatch --to x "${BASH_BODY}\n做 X"` })));
});

test('body verdict: a Bash command chaining two dispatches falls back', () => {
  const home = tmp();
  const cmd = `fleet dispatch --to a "${BASH_BODY}" && fleet dispatch --to b "做 Y"`;
  assert.ok(blocksIt(home, turnTranscript(home, { text: '好了。', bash: cmd })));
});

test('body verdict: line-continuation, quote-split and CR/U+2028 tricks in Bash fall back', () => {
  for (const cmd of ['fleet \\\ndispatch --to x y', '"fleet" dispatch --to x y', 'fl"eet" "dis"patch x', 'FLEET\u2028DISPATCH x', 'fleet\rdispatch x']) {
    const home = tmp();
    const tp = turnTranscript(home, { text: '好了。', tasks: [GOOD_BODY], bash: cmd });
    assert.ok(blocksIt(home, tp), cmd);
  }
});

test('body verdict: a non-dispatch Bash command that mentions both words also falls back (fail closed)', () => {
  const home = tmp();
  const tp = turnTranscript(home, { text: '好了。', tasks: [GOOD_BODY], bash: 'rg "fleet dispatch" docs' });
  assert.ok(blocksIt(home, tp));
});

test('body verdict: an unrelated Bash command does not disable the relaxation', () => {
  const home = tmp();
  const tp = turnTranscript(home, { text: '好了。', tasks: [GOOD_BODY], bash: 'git status' });
  assert.strictEqual(stopB(home, tp, path.join(home, 'l.jsonl')).stdout, '');
});

test('body verdict: U+2028 / CR line breaks cannot push a late line into the first 5', () => {
  const home = tmp();
  const late = `${'前言\u2028'.repeat(6)}${GOOD_BODY}`;
  assert.ok(blocksIt(home, turnTranscript(home, { text: '已派。', tasks: [late] })));
  const okCr = `前言\r\n${GOOD_BODY.replace('\n', '\r')}`;
  assert.strictEqual(stopB(home, turnTranscript(home, { text: '已派。', tasks: ['\uFEFF' + okCr] }), path.join(home, 'l.jsonl')).stdout, '');
});

test('body verdict: qualified dispatch does not skip the advice-with-options check', () => {
  const home = tmp();
  const tp = turnTranscript(home, { text: '我建議 方案 A 或 B。', tasks: [GOOD_BODY] });
  assert.ok(blocksIt(home, tp));
});

test('body verdict: failed dispatches (is_error / no message_id) do not count', () => {
  const home = tmp();
  const log = path.join(home, 'l.jsonl');
  // failed dispatches never relax: advice-with-options in the reply still blocks, and nothing is logged
  assert.ok(blocksIt(home, turnTranscript(home, { text: '我建議 方案 A 或 B。', tasks: [{ task: GOOD_BODY, error: true }] })));
  assert.ok(blocksIt(home, turnTranscript(home, { text: '我建議 方案 A 或 B。', tasks: [{ task: GOOD_BODY, noId: true }] })));
  assert.strictEqual(fs.existsSync(log), false);
});

test('g2fix: soft-error JSON (message_id null) is not a dispatch; no body log, advice still blocks', () => {
  const home = tmp();
  const log = path.join(home, 'l.jsonl');
  const soft = '{"message_id":null,"error":"x"}';
  const tp = turnTranscript(home, { text: '已派。', tasks: [{ task: GOOD_BODY, raw: soft }] });
  assert.strictEqual(stopB(home, tp, log).stdout, '');
  assert.strictEqual(fs.existsSync(log), false);
  assert.ok(blocksIt(home, turnTranscript(home, { text: '我建議 方案 A 或 B。', tasks: [{ task: GOOD_BODY, raw: soft }] })));
  // unparseable text that merely mentions message_id also fails closed
  const tp2 = turnTranscript(home, { text: '已派。', tasks: [{ task: GOOD_BODY, raw: 'refused: no message_id' }] });
  assert.strictEqual(stopB(home, tp2, log).stdout, '');
  assert.strictEqual(fs.existsSync(log), false);
});

test('g2fix: only failed dispatches and no verdict in the reply does not block', () => {
  const home = tmp();
  const log = path.join(home, 'l.jsonl');
  const tp = turnTranscript(home, { text: '派單失敗了。', tasks: [{ task: NO_VERDICT_BODY, error: true }] });
  assert.strictEqual(stopB(home, tp, log).stdout, '');
  const tp2 = turnTranscript(home, { text: '派單失敗了。', tasks: [{ task: NO_VERDICT_BODY, raw: '{"message_id":null}' }] });
  assert.strictEqual(stopB(home, tp2, log).stdout, '');
});

test('g2fix: host name in a dispatch body does not block when the reply carries its own verdict', () => {
  const home = tmp();
  const deny = path.join(home, 'deny.txt');
  fs.writeFileSync(deny, 'secrethost\n');
  const tp = turnTranscript(home, {
    text: `已派。\n判定：沒有 docs/a.md@abc1234 擁有 lane：fleet`,
    tasks: ['判定：沒有 docs/a.md@abc1234 擁有 lane：secrethost'],
  });
  const r = run(HOOK_B, { hook_event_name: 'Stop', transcript_path: tp }, {
    HOME: home, FLEET_ADDRESS: PM, PM_INTAKE_LOG: path.join(home, 'l.jsonl'), PM_HOST_DENY_FILE: deny,
  });
  assert.strictEqual(r.stdout, '', r.stdout + r.stderr);
});

test('body verdict: failure then a qualified retry passes and logs only the retry', () => {
  const home = tmp();
  const log = path.join(home, 'l.jsonl');
  const tp = turnTranscript(home, { text: '已派。', tasks: [{ task: NO_VERDICT_BODY, error: true }, GOOD_BODY] });
  assert.strictEqual(stopB(home, tp, log).stdout, '');
  assert.strictEqual(fs.readFileSync(log, 'utf8').trim().split('\n').length, 1);
});

test('body verdict: host-name hit in a body line refuses and blocks', () => {
  const home = tmp();
  const deny = path.join(home, 'deny.txt');
  fs.writeFileSync(deny, 'secrethost\n');
  const tp = turnTranscript(home, { text: '已派。', tasks: ['判定：沒有 docs/a.md@abc1234 擁有 lane：secrethost'] });
  const r = run(HOOK_B, { hook_event_name: 'Stop', transcript_path: tp }, {
    HOME: home, FLEET_ADDRESS: PM, PM_INTAKE_LOG: path.join(home, 'l.jsonl'), PM_HOST_DENY_FILE: deny,
  });
  assert.strictEqual(JSON.parse(r.stdout).decision, 'block');
  assert.match(JSON.parse(r.stdout).reason, /secrethost/);
});

function sh(args, env) {
  const home = env.HOME;
  return spawnSync('sh', [VERDICT_SH, ...args], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: home, PM_HOST_DENY_FILE: path.join(home, 'no-deny.txt'), ...env },
  });
}

test('pm-intake-verdict.sh records a valid verdict, and the hook then passes', () => {
  const home = tmp();
  const log = path.join(home, 'l.jsonl');
  const r = sh(['沒有', TASK, 'fleet'], { HOME: home, PM_INTAKE_LOG: log, CLAUDE_SESSION_ID: 'abc-1' });
  assert.strictEqual(r.status, 0, r.stderr);
  const rec = JSON.parse(fs.readFileSync(log, 'utf8'));
  assert.deepStrictEqual(Object.keys(rec), ['ts', 'verdict', 'ref', 'source', 'session_id']);
  assert.strictEqual(rec.source, 'script');
  assert.strictEqual(rec.session_id, 'abc-1');
  const tp = turnTranscript(home, { text: '已派。', dispatch: true, userTs: '2020-01-01T00:00:00.000Z' });
  assert.strictEqual(stopB(home, tp, log).stdout, '');
});

test('pm-intake-verdict.sh accepts path@sha and 已經有 with a confirm id', () => {
  const home = tmp();
  const log = path.join(home, 'l.jsonl');
  assert.strictEqual(sh(['已經有', 'docs/a.md@abc1234', CONFIRM], { HOME: home, PM_INTAKE_LOG: log }).status, 0);
  assert.strictEqual(sh(['衝突', TASK], { HOME: home, PM_INTAKE_LOG: log }).status, 0);
});

test('pm-intake-verdict.sh rejects bad verdict, bad ref, missing 3rd arg with exit 2', () => {
  const home = tmp();
  const log = path.join(home, 'l.jsonl');
  const env = { HOME: home, PM_INTAKE_LOG: log };
  assert.strictEqual(sh(['也許', TASK, 'fleet'], env).status, 2);
  assert.strictEqual(sh(['沒有', 'not-a-ref', 'fleet'], env).status, 2);
  assert.strictEqual(sh(['已經有', TASK], env).status, 2);
  assert.strictEqual(sh(['沒有', TASK], env).status, 2);
  assert.strictEqual(fs.existsSync(log), false);
});

test('pm-intake-verdict.sh refuses to write on a host-name hit (exit 3)', () => {
  const home = tmp();
  const log = path.join(home, 'l.jsonl');
  const deny = path.join(home, 'deny.txt');
  fs.writeFileSync(deny, '# c\nsecretbox\n');
  const r = sh(['沒有', TASK, 'secretbox'], { HOME: home, PM_INTAKE_LOG: log, PM_HOST_DENY_FILE: deny });
  assert.strictEqual(r.status, 3);
  assert.strictEqual(fs.existsSync(log), false);
});

function go(text) {
  return {
    hook_event_name: 'PreToolUse',
    tool_name: 'mcp__fleet__dispatch',
    tool_input: { task: text },
  };
}

function lookupStub(home, mode) {
  const bin = path.join(home, 'lookup');
  const body = `#!/bin/sh
id="$1"
if [ "$id" = "OPGOOD" ]; then echo '{"exists":true,"from_operator":true,"question":"please release 16c69c54"}'; exit 0; fi
if [ "$id" = "PMSELF" ]; then echo '{"exists":true,"from_operator":false,"question":"please release 16c69c54"}'; exit 0; fi
if [ "$id" = "NOSHA" ]; then echo '{"exists":true,"from_operator":true,"question":"unrelated card"}'; exit 0; fi
echo '{"exists":false,"from_operator":false,"question":""}'
`;
  writeExe(bin, body);
  return bin;
}

test('F2 vzdump whole-VM migration denies', () => {
  const home = tmp();
  const r = run(HOOK_C, go('核准整機搬遷，用 vzdump 做 whole-VM'), {
    HOME: home, FLEET_ADDRESS: PM, PM_CONSTRAINTS_FILE: FIXTURE, PM_ANSWER_LOOKUP_BIN: lookupStub(home),
  });
  assert.strictEqual(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.strictEqual(out.hookSpecificOutput.permissionDecision, 'deny');
  const reason = out.hookSpecificOutput.permissionDecisionReason;
  assert.match(reason, /C-16c69c54-f2/);
  assert.match(reason, /vzdump/);
  assert.match(reason, /override:16c69c54:/);
});

test('F2 目錄打包 v3 allows', () => {
  const home = tmp();
  const r = run(HOOK_C, go('核准搬遷。用目錄打包，不整機複製。\nC-16c69c54-f2: 符合'), {
    HOME: home, FLEET_ADDRESS: PM, PM_CONSTRAINTS_FILE: FIXTURE, PM_ANSWER_LOOKUP_BIN: lookupStub(home),
  });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout, '');
});

test('valid operator override allows a forbid hit', () => {
  const home = tmp();
  const r = run(HOOK_C, go('go 整機 vzdump 搬遷 override:16c69c54:OPGOOD'), {
    HOME: home, FLEET_ADDRESS: PM, PM_CONSTRAINTS_FILE: FIXTURE, PM_ANSWER_LOOKUP_BIN: lookupStub(home),
  });
  assert.strictEqual(r.stdout, '', r.stdout + r.stderr);
});

test('forbid hit still denies when PM_ANSWER_LOOKUP_BIN is unset (no fail-open)', () => {
  const home = tmp();
  const r = run(HOOK_C, go('核准整機搬遷，用 vzdump 做 whole-VM'), {
    HOME: home, FLEET_ADDRESS: PM, PM_CONSTRAINTS_FILE: FIXTURE,
  });
  const out = JSON.parse(r.stdout);
  assert.strictEqual(out.hookSpecificOutput.permissionDecision, 'deny');
});

test('PM seat with PM_CONSTRAINTS_FILE unset or unreadable fails open with a patrol notice', () => {
  const home = tmp();
  const notices = path.join(home, 'patrol.jsonl');
  const base = { HOME: home, FLEET_ADDRESS: PM, AUTOPILOT_PATROL_NOTICES: notices };
  const r = run(HOOK_C, go('ruling go: 任何內容'), base);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout, '');
  const r2 = run(HOOK_C, go('ruling go: 任何內容'), { ...base, PM_CONSTRAINTS_FILE: path.join(home, 'nope.md') });
  assert.strictEqual(r2.status, 0, r2.stderr);
  assert.strictEqual(r2.stdout, '');
  const rows = fs.readFileSync(notices, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.strictEqual(rows.length, 2);
  for (const row of rows) {
    assert.strictEqual(row.gate, 'pm-intake-c');
    assert.strictEqual(row.kind, 'fail_open');
    assert.strictEqual(row.task_id, null);
  }
  const r3 = run(HOOK_C, go('核准整機搬遷，用 vzdump 做 whole-VM'), {
    ...base, PM_CONSTRAINTS_FILE: FIXTURE, PM_ANSWER_LOOKUP_BIN: lookupStub(home),
  });
  assert.strictEqual(r3.status, 0, r3.stderr);
  assert.strictEqual(JSON.parse(r3.stdout).hookSpecificOutput.permissionDecision, 'deny');
});

function reply(text) {
  return { hook_event_name: 'PreToolUse', tool_name: 'mcp__fleet__reply', tool_input: { text } };
}
const HC_ENV = (home) => ({ HOME: home, FLEET_ADDRESS: PM, PM_CONSTRAINTS_FILE: FIXTURE, PM_ANSWER_LOOKUP_BIN: lookupStub(home) });

test('tag: result / progress / question never trigger even if the body says ruling, go, vzdump', () => {
  const home = tmp();
  for (const tag of ['result', 'progress', 'question']) {
    const r = run(HOOK_C, reply(`task_id: 01M8EXAMPLE\ntag: ${tag}\n已收到 ruling，go 照做；之前提過 vzdump 和 migration 核准。`), HC_ENV(home));
    assert.strictEqual(r.stdout, '', `${tag}: ${r.stdout}`);
  }
});

test('tag: ruling triggers and vzdump is denied', () => {
  const home = tmp();
  const r = run(HOOK_C, reply('task_id: 01M8EXAMPLE\ntag: ruling\n搬遷改用 vzdump 整機備份'), HC_ENV(home));
  assert.strictEqual(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, 'deny');
});

test('untagged text only triggers when the first line opens with ruling/go/核准', () => {
  const home = tmp();
  const quiet = run(HOOK_C, reply('回報：昨天那個 go 已經做完，搬遷用 vzdump 的舊案不再用'), HC_ENV(home));
  assert.strictEqual(quiet.stdout, '');
  const loud = run(HOOK_C, reply('go 搬遷用 vzdump'), HC_ENV(home));
  assert.strictEqual(JSON.parse(loud.stdout).hookSpecificOutput.permissionDecision, 'deny');
});

test('ASCII scope keywords match at word start only (guide does not hit ui)', () => {
  const home = tmp();
  const r = run(HOOK_C, reply('tag: ruling\nSee the guide and quick notes'), HC_ENV(home));
  assert.strictEqual(r.stdout, '', r.stdout);
});

test('PM-origin answer id denies', () => {
  const home = tmp();
  const r = run(HOOK_C, go('核准 vzdump 搬遷 override:16c69c54:PMSELF'), {
    HOME: home, FLEET_ADDRESS: PM, PM_CONSTRAINTS_FILE: FIXTURE, PM_ANSWER_LOOKUP_BIN: lookupStub(home),
  });
  const out = JSON.parse(r.stdout);
  assert.strictEqual(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /C-16c69c54-f2/);
});

test('answer whose question lacks the sha denies', () => {
  const home = tmp();
  const r = run(HOOK_C, go('核准 vzdump 搬遷 override:16c69c54:NOSHA'), {
    HOME: home, FLEET_ADDRESS: PM, PM_CONSTRAINTS_FILE: FIXTURE, PM_ANSWER_LOOKUP_BIN: lookupStub(home),
  });
  const out = JSON.parse(r.stdout);
  assert.strictEqual(out.hookSpecificOutput.permissionDecision, 'deny');
});

test('unreadable path@sha blocks', () => {
  const home = tmp();
  const repo = path.join(home, 'repo');
  fs.mkdirSync(repo);
  gitRepo(repo);
  const r = run(HOOK_C, go('核准。docs/missing.md@abc1234 C-16c69c54-f2: 不適用：沒有搬遷'), {
    HOME: home, FLEET_ADDRESS: PM, PM_CONSTRAINTS_FILE: FIXTURE, PM_PLAN_REPO: repo, PM_ANSWER_LOOKUP_BIN: lookupStub(home),
  });
  const out = JSON.parse(r.stdout);
  assert.strictEqual(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /docs\/missing\.md@abc1234/);
});

test('readable path@sha is part of the plan text', () => {
  const home = tmp();
  const repo = path.join(home, 'repo');
  fs.mkdirSync(repo);
  const sha = gitRepo(repo);
  const short = sha.slice(0, 7);
  const r = run(HOOK_C, go(`核准。plan.md@${short}\nC-16c69c54-f2: 符合`), {
    HOME: home, FLEET_ADDRESS: PM, PM_CONSTRAINTS_FILE: FIXTURE, PM_PLAN_REPO: repo, PM_ANSWER_LOOKUP_BIN: lookupStub(home),
  });
  // fetched body contains vzdump, so the forbid hits even though the go says 符合
  const out = JSON.parse(r.stdout);
  assert.strictEqual(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /vzdump/);
});

test('open-decision close is a trigger', () => {
  const home = tmp();
  const r = run(HOOK_C, {
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'node scripts/open-decision.js close --id d-abc 整機 vzdump 搬遷' },
  }, {
    HOME: home, FLEET_ADDRESS: PM, PM_CONSTRAINTS_FILE: FIXTURE, PM_ANSWER_LOOKUP_BIN: lookupStub(home),
  });
  const out = JSON.parse(r.stdout);
  assert.strictEqual(out.hookSpecificOutput.permissionDecision, 'deny');
});

test('non-PM PreToolUse is silent', () => {
  const home = tmp();
  const r = run(HOOK_C, go('核准 vzdump 搬遷'), {
    HOME: home, FLEET_ADDRESS: OTHER, PM_CONSTRAINTS_FILE: FIXTURE,
  });
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stdout, '');
});

test('scope match without a forbid hit: the hook fills the compliance line and audits it', () => {
  const home = tmp();
  const r = run(HOOK_C, go(`核准搬遷用目錄打包。收據 ${TASK}`), {
    HOME: home, FLEET_ADDRESS: PM, PM_CONSTRAINTS_FILE: FIXTURE, PM_ANSWER_LOOKUP_BIN: lookupStub(home),
  });
  const out = JSON.parse(r.stdout);
  assert.strictEqual(out.hookSpecificOutput.permissionDecision, undefined);
  const filled = out.hookSpecificOutput.updatedInput.task;
  assert.match(filled, /^核准搬遷用目錄打包。收據 /);
  assert.match(filled, /\nC-16c69c54-f2: 符合\(hook 代填\)$/);
  const audit = fs.readFileSync(path.join(home, '.autopilot/pm-intake-c/autofill.jsonl'), 'utf8').trim().split('\n');
  assert.strictEqual(audit.length, 1);
  assert.deepStrictEqual(JSON.parse(audit[0]).filled, ['C-16c69c54-f2']);
  // the filled text now passes on its own (idempotent: a resend is silent)
  const again = run(HOOK_C, go(filled), {
    HOME: home, FLEET_ADDRESS: PM, PM_CONSTRAINTS_FILE: FIXTURE, PM_ANSWER_LOOKUP_BIN: lookupStub(home),
  });
  assert.strictEqual(again.stdout, '');
});

test('negative control: a forbid hit still blocks and is never filled in', () => {
  const home = tmp();
  const r = run(HOOK_C, go('核准搬遷用 vzdump 整機備份'), {
    HOME: home, FLEET_ADDRESS: PM, PM_CONSTRAINTS_FILE: FIXTURE, PM_ANSWER_LOOKUP_BIN: lookupStub(home),
  });
  const out = JSON.parse(r.stdout);
  assert.strictEqual(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.strictEqual(out.hookSpecificOutput.updatedInput, undefined);
  assert.strictEqual(fs.existsSync(path.join(home, '.autopilot/pm-intake-c/autofill.jsonl')), false);
});

function bash(command) {
  return { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } };
}

test('fleet task go without a compliance line in --scope is blocked', () => {
  const home = tmp();
  const r = run(HOOK_C, bash('fleet task go 01M8ZSGYHXJC8GXPPGKPWFE4AH --scope "ship the hook"'), HC_ENV(home));
  const out = JSON.parse(r.stdout);
  assert.strictEqual(out.hookSpecificOutput.permissionDecision, 'deny');
  const reason = out.hookSpecificOutput.permissionDecisionReason;
  assert.match(reason, /約束符合/);
  assert.match(reason, /--scope/);
  assert.match(reason, /fleet task approvals/);
  assert.match(reason, /--json/);
});

test('fleet task go with the compliance line in --scope is allowed', () => {
  const home = tmp();
  const r = run(HOOK_C, bash('fleet task go 01M8ZSGYHXJC8GXPPGKPWFE4AH --scope "deadbeef 約束符合: 沒改目標"'), HC_ENV(home));
  assert.strictEqual(r.stdout, '', r.stderr);
});

test('fleet task go --scope= form with the line is allowed', () => {
  const home = tmp();
  const r = run(HOOK_C, bash('fleet task go 01M8ZSGYHXJC8GXPPGKPWFE4AH --scope="C-16c69c54-f2: 符合" --executors a,b'), HC_ENV(home));
  assert.strictEqual(r.stdout, '', r.stderr);
});

test('fleet task go with a bare sha scope is blocked', () => {
  const home = tmp();
  const r = run(HOOK_C, bash('fleet task go 01M8ZSGYHXJC8GXPPGKPWFE4AH --scope abc1234'), HC_ENV(home));
  const out = JSON.parse(r.stdout);
  assert.strictEqual(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /--scope/);
});

test('backslash-newline continuation of fleet task go without the line is blocked', () => {
  const home = tmp();
  const r = run(HOOK_C, bash('fleet \\\ntask go 01M8ZSGYHXJC8GXPPGKPWFE4AH --scope nope'), HC_ENV(home));
  const out = JSON.parse(r.stdout);
  assert.strictEqual(out.hookSpecificOutput.permissionDecision, 'deny');
});

test('escaped spaces in --scope keep the compliance line and are allowed', () => {
  const home = tmp();
  const r = run(HOOK_C, bash('fleet task go 01M8ZSGYHXJC8GXPPGKPWFE4AH --scope abc\\ 約束符合:\\ yes'), HC_ENV(home));
  assert.strictEqual(r.stdout, '', r.stderr);
});

test('a trailing # comment cannot supply the compliance line', () => {
  const home = tmp();
  const r = run(HOOK_C, bash('fleet task go 01M8ZSGYHXJC8GXPPGKPWFE4AH --scope nope # --scope "約束符合: yes"'), HC_ENV(home));
  const out = JSON.parse(r.stdout);
  assert.strictEqual(out.hookSpecificOutput.permissionDecision, 'deny');
});

test('echo mention of fleet task go is not a go', () => {
  const home = tmp();
  const quoted = run(HOOK_C, bash('echo "fleet task go 01M8ZSGYHXJC8GXPPGKPWFE4AH --scope nope"'), HC_ENV(home));
  assert.strictEqual(quoted.stdout, '', quoted.stderr);
  const bare = run(HOOK_C, bash('echo fleet task go 01M8ZSGYHXJC8GXPPGKPWFE4AH --scope nope'), HC_ENV(home));
  assert.strictEqual(bare.stdout, '', bare.stderr);
  const chained = run(HOOK_C, bash('true && fleet task go 01M8ZSGYHXJC8GXPPGKPWFE4AH --scope nope'), HC_ENV(home));
  const out = JSON.parse(chained.stdout);
  assert.strictEqual(out.hookSpecificOutput.permissionDecision, 'deny');
});

test('quote-split executable name cannot dodge the go check', () => {
  const home = tmp();
  const split = run(HOOK_C, bash("f'leet' task go 01M8ZSGYHXJC8GXPPGKPWFE4AH --scope nope"), HC_ENV(home));
  const out = JSON.parse(split.stdout);
  assert.strictEqual(out.hookSpecificOutput.permissionDecision, 'deny');
});

test('non-PM fleet task go is unaffected', () => {
  const home = tmp();
  const r = run(HOOK_C, bash('fleet task go 01M8ZSGYHXJC8GXPPGKPWFE4AH --scope nope'), {
    HOME: home, FLEET_ADDRESS: OTHER, PM_CONSTRAINTS_FILE: FIXTURE,
  });
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stdout, '');
});

test('a Bash close cannot be rewritten: it is denied with the missing lines listed', () => {
  const home = tmp();
  const bash = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'node scripts/open-decision.js close d-12345678 --note 搬遷用目錄打包' } };
  const r = run(HOOK_C, bash, { HOME: home, FLEET_ADDRESS: PM, PM_CONSTRAINTS_FILE: FIXTURE, PM_ANSWER_LOOKUP_BIN: lookupStub(home) });
  const out = JSON.parse(r.stdout);
  assert.strictEqual(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /C-16c69c54-f2: 符合\(hook 代填\)/);
});

// ---- pm-intake-b: only human input opens a judged turn ----
const userEntry = (content, extra) => ({ type: 'user', ...extra, message: { role: 'user', content } });
const textEntry = (text, extra) => ({ type: 'assistant', ...extra, message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text }] } });
const dispatchEntry = (task = '做 X') => ({ type: 'assistant', message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'mcp__fleet__dispatch', input: { task } }] } });
const DISPATCHED_TEXT = '已派。';
const HUMAN = { origin: { kind: 'human' } };
const FLEET = { origin: { kind: 'channel', server: 'fleet' }, isMeta: true };
const TASK_NOTIF = { origin: { kind: 'task-notification' } };
const STOP_FEEDBACK = { isMeta: true };

function originTranscript(dir, lines) {
  const p = path.join(dir, 'origin-turn.jsonl');
  fs.writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return p;
}

test('fleet message opening a turn with a dispatch and no verdict passes', () => {
  const home = tmp();
  const tp = originTranscript(home, [
    userEntry([{ type: 'text', text: '請派單' }], FLEET),
    dispatchEntry(),
    textEntry(DISPATCHED_TEXT),
  ]);
  assert.strictEqual(stopB(home, tp, path.join(home, 'l.jsonl')).stdout, '');
});

test('background task-notification opening a turn with a dispatch and no verdict passes', () => {
  const home = tmp();
  const tp = originTranscript(home, [
    userEntry([{ type: 'text', text: '<task-notification>背景工作完成</task-notification>' }], TASK_NOTIF),
    dispatchEntry(),
    textEntry(DISPATCHED_TEXT),
  ]);
  assert.strictEqual(stopB(home, tp, path.join(home, 'l.jsonl')).stdout, '');
});

test('human opening a turn with a dispatch and no verdict still blocks', () => {
  const home = tmp();
  const tp = originTranscript(home, [
    userEntry([{ type: 'text', text: '幫我看一下' }], HUMAN),
    dispatchEntry(),
    textEntry(DISPATCHED_TEXT),
  ]);
  assert.strictEqual(JSON.parse(stopB(home, tp, path.join(home, 'l.jsonl')).stdout).decision, 'block');
});

test('fleet message mid-turn after a human opening still blocks', () => {
  const home = tmp();
  const tp = originTranscript(home, [
    userEntry([{ type: 'text', text: '幫我看一下' }], HUMAN),
    userEntry([{ type: 'text', text: '提醒' }], FLEET),
    dispatchEntry(),
    textEntry(DISPATCHED_TEXT),
  ]);
  assert.strictEqual(JSON.parse(stopB(home, tp, path.join(home, 'l.jsonl')).stdout).decision, 'block');
});

test('a human turn blocked once, continued after Stop hook feedback, still blocks', () => {
  const home = tmp();
  const tp = originTranscript(home, [
    userEntry([{ type: 'text', text: '幫我看一下' }], HUMAN),
    dispatchEntry(),
    { type: 'assistant', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: '已派。' }] } },
    userEntry([{ type: 'text', text: 'Stop hook feedback: intake 判定缺' }], STOP_FEEDBACK),
    textEntry('補了一段說明。'),
  ]);
  assert.strictEqual(JSON.parse(stopB(home, tp, path.join(home, 'l.jsonl')).stdout).decision, 'block');
});

test('earlier human turn ended, current turn fleet-started, passes', () => {
  const home = tmp();
  const tp = originTranscript(home, [
    userEntry([{ type: 'text', text: '看一下' }], HUMAN),
    { type: 'assistant', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: '好的。' }] } },
    userEntry([{ type: 'text', text: '請派單' }], FLEET),
    dispatchEntry(),
    textEntry(DISPATCHED_TEXT),
  ]);
  assert.strictEqual(stopB(home, tp, path.join(home, 'l.jsonl')).stdout, '');
});

test('legacy human message without origin still blocks', () => {
  const home = tmp();
  const tp = originTranscript(home, [
    userEntry('幫我看一下'),
    dispatchEntry(),
    textEntry(DISPATCHED_TEXT),
  ]);
  assert.strictEqual(JSON.parse(stopB(home, tp, path.join(home, 'l.jsonl')).stdout).decision, 'block');
});

test('no-origin message starting with <channel is not human and passes', () => {
  const home = tmp();
  const tp = originTranscript(home, [
    userEntry([{ type: 'text', text: '<channel name="fleet">提醒</channel>' }]),
    dispatchEntry(),
    textEntry(DISPATCHED_TEXT),
  ]);
  assert.strictEqual(stopB(home, tp, path.join(home, 'l.jsonl')).stdout, '');
});

test('human opening, dispatched, no verdict, last assistant end_turn blocks', () => {
  const home = tmp();
  const tp = originTranscript(home, [
    userEntry([{ type: 'text', text: '幫我看一下' }], HUMAN),
    dispatchEntry(),
    textEntry(DISPATCHED_TEXT),
  ]);
  assert.strictEqual(JSON.parse(stopB(home, tp, path.join(home, 'l.jsonl')).stdout).decision, 'block');
});

test('human turn blocked once, finished, then a fleet-started turn with a dispatch passes', () => {
  const home = tmp();
  const tp = originTranscript(home, [
    userEntry([{ type: 'text', text: '幫我看一下' }], HUMAN),
    dispatchEntry(),
    textEntry(DISPATCHED_TEXT),
    userEntry([{ type: 'text', text: 'Stop hook feedback: intake 判定缺' }], STOP_FEEDBACK),
    textEntry('補了一段說明。'),
    userEntry([{ type: 'text', text: '請派單' }], FLEET),
    dispatchEntry(),
    textEntry(DISPATCHED_TEXT),
  ]);
  assert.strictEqual(stopB(home, tp, path.join(home, 'l.jsonl')).stdout, '');
});

test('human turn blocked twice, still no verdict, blocks', () => {
  const home = tmp();
  const tp = originTranscript(home, [
    userEntry([{ type: 'text', text: '幫我看一下' }], HUMAN),
    dispatchEntry(),
    textEntry(DISPATCHED_TEXT),
    userEntry([{ type: 'text', text: 'Stop hook feedback: intake 判定缺' }], STOP_FEEDBACK),
    textEntry('補了一段說明。'),
    userEntry([{ type: 'text', text: 'Stop hook feedback: intake 判定缺' }], STOP_FEEDBACK),
    textEntry('又補了一段說明。'),
  ]);
  assert.strictEqual(JSON.parse(stopB(home, tp, path.join(home, 'l.jsonl')).stdout).decision, 'block');
});

test('last assistant message split into two end_turn rows, human opening still blocks', () => {
  const home = tmp();
  const tp = originTranscript(home, [
    userEntry([{ type: 'text', text: '幫我看一下' }], HUMAN),
    dispatchEntry(),
    textEntry(DISPATCHED_TEXT),
    textEntry('補充說明。'),
  ]);
  assert.strictEqual(JSON.parse(stopB(home, tp, path.join(home, 'l.jsonl')).stdout).decision, 'block');
});

// ---- turn-start read bound (Fleet-Task 01MAHBXND9E1XGFD9JHFJPX0ZY) ----
// A fleet-only session can keep a real user entry hours back; the tail must stop
// doubling once this turn's start (an end_turn followed by a user entry) is in
// the window, not once a human entry appears.
const DEFAULT_TAIL_BYTES = 4 * 1024 * 1024;

function fleetHeavyTranscript(dir, lastOrigin) {
  const lines = [userEntry([{ type: 'text', text: '很早以前的真人訊息' }], HUMAN), textEntry('很早以前的回答。')];
  let bytes = lines.map((l) => Buffer.byteLength(`${JSON.stringify(l)}\n`)).reduce((a, b) => a + b, 0);
  const filler = 'x'.repeat(64 * 1024);
  while (bytes <= 8 * DEFAULT_TAIL_BYTES) {
    lines.push(userEntry([{ type: 'text', text: 'fleet 提醒' }], FLEET), dispatchEntry(), textEntry(`已派。${filler}`));
    bytes += 64 * 1024 + 512;
  }
  lines.push(userEntry([{ type: 'text', text: '請派單' }], lastOrigin), dispatchEntry(), textEntry(DISPATCHED_TEXT));
  const p = path.join(dir, 'fleet-heavy.jsonl');
  fs.writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return p;
}

// Count fs.readSync bytes inside the hook child process (NODE_OPTIONS --require).
// readFileSync does not go through the JS-level fs.readSync, so this measures
// only readTranscriptTail's reads.
function runCounted(home, tp, log) {
  const counter = path.join(home, 'count-reads.js');
  const countFile = path.join(home, 'reads.txt');
  fs.writeFileSync(counter, `const fs = require('fs');
const orig = fs.readSync;
let total = 0;
fs.readSync = function (...args) { const n = orig.apply(this, args); total += n; return n; };
process.on('exit', () => { try { fs.writeFileSync(process.env.READSYNC_COUNT_FILE, String(total)); } catch {} });
`);
  const r = spawnSync(process.execPath, [HOOK_B], {
    input: JSON.stringify({ hook_event_name: 'Stop', transcript_path: tp, session_id: 's' }),
    encoding: 'utf8',
    timeout: 20000,
    env: {
      ...process.env,
      HOME: home,
      FLEET_ADDRESS: PM,
      AUTOPILOT_FLEET_ADDRESS: PM,
      PM_INTAKE_LOG: log,
      PM_HOST_DENY_FILE: path.join(home, 'no-deny.txt'),
      PM_CONSTRAINTS_FILE: '',
      NODE_OPTIONS: `--require ${counter}`,
      READSYNC_COUNT_FILE: countFile,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    },
  });
  return { r, bytes: Number(fs.readFileSync(countFile, 'utf8')) };
}

test('fleet-started last turn passes and reads at most twice the default tail cap', () => {
  const home = tmp();
  const tp = fleetHeavyTranscript(home, FLEET);
  assert.ok(fs.statSync(tp).size > 8 * DEFAULT_TAIL_BYTES, 'fixture must exceed 8x the default cap');
  const { r, bytes } = runCounted(home, tp, path.join(home, 'l.jsonl'));
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout, '', `fleet-started turn must pass, got ${r.stdout}`);
  assert.ok(bytes <= 2 * DEFAULT_TAIL_BYTES, `read ${bytes} bytes, expected <= ${2 * DEFAULT_TAIL_BYTES}`);
});

test('same heavy transcript, human-started last turn blocks', () => {
  const home = tmp();
  const tp = fleetHeavyTranscript(home, HUMAN);
  assert.ok(fs.statSync(tp).size > 8 * DEFAULT_TAIL_BYTES, 'fixture must exceed 8x the default cap');
  const r = stopB(home, tp, path.join(home, 'l.jsonl'));
  assert.strictEqual(JSON.parse(r.stdout).decision, 'block');
});

test('a human turn larger than the default cap still reads to its start and blocks', () => {
  const home = tmp();
  const lines = [userEntry([{ type: 'text', text: '幫我看一下' }], HUMAN)];
  for (let i = 0; i < 30; i += 1) {
    lines.push(userEntry([{ type: 'tool_result', tool_use_id: `r${i}`, content: 'y'.repeat(200 * 1024) }]));
  }
  lines.push(dispatchEntry(), textEntry(DISPATCHED_TEXT));
  const p = path.join(home, 'big-human.jsonl');
  fs.writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  assert.ok(fs.statSync(p).size > DEFAULT_TAIL_BYTES, 'fixture must exceed the default cap');
  const r = stopB(home, p, path.join(home, 'l.jsonl'));
  assert.strictEqual(JSON.parse(r.stdout).decision, 'block');
});

test('force reason in the previous turn does not release this turn', () => {
  const home = tmp();
  const tp = originTranscript(home, [
    userEntry([{ type: 'text', text: '第一輪' }], HUMAN),
    { type: 'assistant', message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls --force --reason "old reason"' } }] } },
    textEntry('第一輪回答。'),
    userEntry([{ type: 'text', text: '第二輪' }], HUMAN),
    textEntry('建議改用目錄打包。選項 A) 打包 B) vzdump'),
  ]);
  const r = stopB(home, tp, path.join(home, 'l.jsonl'));
  assert.strictEqual(JSON.parse(r.stdout).decision, 'block');
  assert.doesNotMatch(r.stderr, /pm-force 放行/);
});

test('force reason in this turn releases even after a fleet message is interleaved', () => {
  const home = tmp();
  const tp = originTranscript(home, [
    userEntry([{ type: 'text', text: '第一輪' }], HUMAN),
    textEntry('第一輪回答。'),
    userEntry([{ type: 'text', text: '第二輪' }], HUMAN),
    { type: 'assistant', message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls --force --reason "this turn"' } }] } },
    userEntry([{ type: 'text', text: 'fleet 夾進來' }], FLEET),
    textEntry('建議改用目錄打包。選項 A) 打包 B) vzdump'),
  ]);
  const r = stopB(home, tp, path.join(home, 'l.jsonl'));
  assert.strictEqual(r.stdout, '', `force in this turn must release, got ${r.stdout}`);
  assert.match(r.stderr, /pm-force 放行/);
});

// ---- mid-turn interjections and interrupted turns (Fleet-Task 01MAHBXND9E1XGFD9JHFJPX0ZY) ----
// A mid-turn interjection is not a user row but an attachment row (attachment.type
// `queued_command`, text in attachment.prompt). MUTATION (core check removed → the named case
// goes red): dropping the attachment branch from isRealUser → "interjection (origin) blocks";
// reading the LAST human row instead of the first → "human opens ... interjects ... blocks";
// treating peer as human → "peer interjection passes"; dropping the isCompactSummary check →
// "compact-summary row passes"; scanning the note without the turn boundary → "note in the
// interrupted turn ... blocks"; dropping the attachment skip from lastUserIndex → "big turn
// with a tail interjection ..." and "force reason in the session-first turn ..." go red;
// counting a human-origin row as an interrupt row → "human message quoting the interrupt
// prefix" goes red; dropping the interjection row from the notification-opened case → that
// case goes red.
const queued = (prompt, fields) => ({ type: 'attachment', attachment: { type: 'queued_command', ...fields, prompt } });
const HUMAN_QUEUED = (text) => queued(text, { origin: { kind: 'human' }, humanTurn: true, commandMode: 'prompt' });
const INTERRUPT_ROW = () => userEntry([{ type: 'text', text: '[Request interrupted by user for tool use]' }]);
const PREV_TURN = [userEntry([{ type: 'text', text: '上一輪的話' }], HUMAN), textEntry('上一輪的回答。')];
const ADVICE_REPLY = '建議改用目錄打包。選項 A) 打包 B) vzdump';

test('mid-turn human interjection (with origin) after the opening blocks', () => {
  const home = tmp();
  const tp = originTranscript(home, [
    ...PREV_TURN,
    userEntry([{ type: 'text', text: '請派單' }], FLEET),
    HUMAN_QUEUED('先看這個再派'),
    dispatchEntry(),
    textEntry(DISPATCHED_TEXT),
  ]);
  assert.strictEqual(JSON.parse(stopB(home, tp, path.join(home, 'l.jsonl')).stdout).decision, 'block');
});

test('mid-turn human interjection (no origin) blocks', () => {
  const home = tmp();
  const tp = originTranscript(home, [
    ...PREV_TURN,
    userEntry([{ type: 'text', text: '請派單' }], FLEET),
    queued('先看這個再派', { commandMode: 'prompt' }),
    dispatchEntry(),
    textEntry(DISPATCHED_TEXT),
  ]);
  assert.strictEqual(JSON.parse(stopB(home, tp, path.join(home, 'l.jsonl')).stdout).decision, 'block');
});

test('notification-opened turn with a human interjection asking for options blocks', () => {
  const home = tmp();
  const tp = originTranscript(home, [
    ...PREV_TURN,
    // The turn opens with a notification USER row and the dispatch carries its tool_result, so
    // the human interjection is the only human input: dropping it must turn this red (the
    // reply's advice words alone would otherwise block either way and verify nothing).
    userEntry([{ type: 'text', text: '<task-notification>背景工作完成</task-notification>' }], TASK_NOTIF),
    { type: 'assistant', message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'd1', name: 'mcp__fleet__dispatch', input: { task: '做 X' } }] } },
    userEntry([{ type: 'tool_result', tool_use_id: 'd1', content: 'ok' }]),
    HUMAN_QUEUED('有什麼方案可以選？'),
    textEntry(ADVICE_REPLY),
  ]);
  assert.strictEqual(JSON.parse(stopB(home, tp, path.join(home, 'l.jsonl')).stdout).decision, 'block');
});

test('fleet opens, dispatch first, human interjects, dispatch again blocks', () => {
  const home = tmp();
  const tp = originTranscript(home, [
    ...PREV_TURN,
    userEntry([{ type: 'text', text: '請派單' }], FLEET),
    dispatchEntry(),
    HUMAN_QUEUED('等一下，先看這個'),
    dispatchEntry(),
    textEntry(DISPATCHED_TEXT),
  ]);
  assert.strictEqual(JSON.parse(stopB(home, tp, path.join(home, 'l.jsonl')).stdout).decision, 'block');
});

test('human opens, dispatched, human interjects, plain reply still blocks', () => {
  const home = tmp();
  const tp = originTranscript(home, [
    ...PREV_TURN,
    userEntry([{ type: 'text', text: '幫我看一下' }], HUMAN),
    dispatchEntry(),
    HUMAN_QUEUED('順便看一下那份文件'),
    textEntry('回好了。'),
  ]);
  assert.strictEqual(JSON.parse(stopB(home, tp, path.join(home, 'l.jsonl')).stdout).decision, 'block');
});

test('fleet interjection (channel origin) mid-turn passes', () => {
  const home = tmp();
  const tp = originTranscript(home, [
    ...PREV_TURN,
    userEntry([{ type: 'text', text: '請派單' }], FLEET),
    queued('fleet 提醒', { origin: { kind: 'channel', server: 'fleet' }, commandMode: 'prompt' }),
    dispatchEntry(),
    textEntry(DISPATCHED_TEXT),
  ]);
  assert.strictEqual(stopB(home, tp, path.join(home, 'l.jsonl')).stdout, '');
});

test('background-notification interjection (no origin, task-notification mode) passes', () => {
  const home = tmp();
  const tp = originTranscript(home, [
    ...PREV_TURN,
    userEntry([{ type: 'text', text: '請派單' }], FLEET),
    queued('<task-notification>背景工作完成</task-notification>', { commandMode: 'task-notification' }),
    dispatchEntry(),
    textEntry(DISPATCHED_TEXT),
  ]);
  assert.strictEqual(stopB(home, tp, path.join(home, 'l.jsonl')).stdout, '');
});

test('peer (agent message) interjection passes', () => {
  const home = tmp();
  const tp = originTranscript(home, [
    ...PREV_TURN,
    userEntry([{ type: 'text', text: '請派單' }], FLEET),
    queued('同儕的回覆', { origin: { kind: 'peer', from: 'fleet-lane' } }),
    dispatchEntry(),
    textEntry(DISPATCHED_TEXT),
  ]);
  assert.strictEqual(stopB(home, tp, path.join(home, 'l.jsonl')).stdout, '');
});

test('human turn interrupted, next turn fleet-opened with a dispatch passes', () => {
  const home = tmp();
  const tp = originTranscript(home, [
    ...PREV_TURN,
    userEntry([{ type: 'text', text: '幫我看一下' }], HUMAN),
    { type: 'assistant', message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] } },
    INTERRUPT_ROW(),
    userEntry([{ type: 'text', text: '請派單' }], FLEET),
    dispatchEntry(),
    textEntry(DISPATCHED_TEXT),
  ]);
  assert.strictEqual(stopB(home, tp, path.join(home, 'l.jsonl')).stdout, '');
});

test('previous turn closed with stop_sequence, current fleet-opened turn passes', () => {
  const home = tmp();
  const tp = originTranscript(home, [
    userEntry([{ type: 'text', text: '第一輪' }], HUMAN),
    { type: 'assistant', message: { role: 'assistant', stop_reason: 'stop_sequence', content: [{ type: 'text', text: '第一輪回答。' }] } },
    userEntry([{ type: 'text', text: '請派單' }], FLEET),
    dispatchEntry(),
    textEntry(DISPATCHED_TEXT),
  ]);
  assert.strictEqual(stopB(home, tp, path.join(home, 'l.jsonl')).stdout, '');
});

test('previous turn closed with isApiErrorMessage, current fleet-opened turn passes', () => {
  const home = tmp();
  const tp = originTranscript(home, [
    userEntry([{ type: 'text', text: '第一輪' }], HUMAN),
    { type: 'assistant', isApiErrorMessage: true, message: { role: 'assistant', content: [{ type: 'text', text: 'API Error: 529' }] } },
    userEntry([{ type: 'text', text: '請派單' }], FLEET),
    dispatchEntry(),
    textEntry(DISPATCHED_TEXT),
  ]);
  assert.strictEqual(stopB(home, tp, path.join(home, 'l.jsonl')).stdout, '');
});

test('force reason in the interrupted turn does not release the new human question', () => {
  const home = tmp();
  const tp = originTranscript(home, [
    ...PREV_TURN,
    userEntry([{ type: 'text', text: '第一輪' }], HUMAN),
    { type: 'assistant', message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'fleet task accept 01ABC --force --reason "old turn"' } }] } },
    INTERRUPT_ROW(),
    userEntry([{ type: 'text', text: '那新的一題：怎麼搬？' }], HUMAN),
    textEntry(ADVICE_REPLY),
  ]);
  const r = stopB(home, tp, path.join(home, 'l.jsonl'));
  assert.strictEqual(JSON.parse(r.stdout).decision, 'block');
  assert.doesNotMatch(r.stderr, /pm-force 放行/);
});

test('note in the interrupted turn does not release the new human question', () => {
  const home = tmp();
  // pm-seat.js requires a PM_ADDR_RE-shaped address (no <> placeholders like the PM const above).
  const seat = 'cookys/host.example/pm--claude';
  fs.mkdirSync(path.join(home, '.config', 'fleet'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'fleet', 'decisions.toml'), `decision_pm_seat = "${seat}"\n`);
  const noteCall = { type: 'assistant', message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'mcp__fleet__wait', input: { note: '這一輪的放行理由' } }] } };
  // positive control: the same note in THIS turn does release (the pass machinery works here)
  const tpThis = originTranscript(home, [
    ...PREV_TURN,
    userEntry([{ type: 'text', text: '第一輪' }], HUMAN),
    noteCall,
    userEntry([{ type: 'text', text: '那新的一題：怎麼搬？' }], HUMAN),
    textEntry(ADVICE_REPLY),
  ]);
  const thisTurn = run(HOOK_B, { hook_event_name: 'Stop', transcript_path: tpThis }, {
    HOME: home, FLEET_ADDRESS: seat, PM_INTAKE_LOG: path.join(home, 'l.jsonl'),
  });
  assert.strictEqual(thisTurn.stdout, '', `note in this turn must release, got ${thisTurn.stdout}`);
  assert.match(thisTurn.stderr, /note 放行/);
  // the note one turn earlier, behind an interrupt row, must not release
  const tp = originTranscript(home, [
    ...PREV_TURN,
    userEntry([{ type: 'text', text: '第一輪' }], HUMAN),
    noteCall,
    INTERRUPT_ROW(),
    userEntry([{ type: 'text', text: '那新的一題：怎麼搬？' }], HUMAN),
    textEntry(ADVICE_REPLY),
  ]);
  const r = run(HOOK_B, { hook_event_name: 'Stop', transcript_path: tp }, {
    HOME: home, FLEET_ADDRESS: seat, PM_INTAKE_LOG: path.join(home, 'l.jsonl'),
  });
  assert.strictEqual(JSON.parse(r.stdout).decision, 'block', r.stdout + r.stderr);
  assert.doesNotMatch(r.stderr, /note 放行/);
});

test('a compact-summary row is not human input and passes', () => {
  const home = tmp();
  const tp = originTranscript(home, [
    ...PREV_TURN,
    { type: 'user', isCompactSummary: true, message: { role: 'user', content: '壓縮後的摘要' } },
    dispatchEntry(),
    textEntry(DISPATCHED_TEXT),
  ]);
  assert.strictEqual(stopB(home, tp, path.join(home, 'l.jsonl')).stdout, '');
});

test('big turn with a tail interjection blocks in the default window and whole-file reads alike', () => {
  const home = tmp();
  const tp = originTranscript(home, [
    userEntry([{ type: 'text', text: '幫我看一下' }], HUMAN), // human opens the turn
    dispatchEntry(), // dispatched, no verdict recorded
    userEntry([{ type: 'tool_result', tool_use_id: 'r1', content: 'y'.repeat(6 * 1024 * 1024) }]), // 6 MB tool output
    HUMAN_QUEUED('等一下，先看這個'), // mid-turn human interjection
    textEntry('回好了。'), // short reply, no advice words
  ]);
  assert.ok(fs.statSync(tp).size > DEFAULT_TAIL_BYTES, 'fixture must exceed the default cap');
  // Default window: the tail must keep doubling past the interjection to this turn's
  // opening row; stopping at the interjection hides the dispatch and passes.
  const rDefault = stopB(home, tp, path.join(home, 'l1.jsonl'));
  assert.strictEqual(JSON.parse(rDefault.stdout).decision, 'block');
  // Same transcript, whole-file read: the same verdict, not a different one.
  const prev = process.env.AUTOPILOT_TRANSCRIPT_TAIL_BYTES;
  process.env.AUTOPILOT_TRANSCRIPT_TAIL_BYTES = String(64 * 1024 * 1024);
  let rWhole;
  try {
    rWhole = stopB(home, tp, path.join(home, 'l2.jsonl'));
  } finally {
    if (prev === undefined) delete process.env.AUTOPILOT_TRANSCRIPT_TAIL_BYTES;
    else process.env.AUTOPILOT_TRANSCRIPT_TAIL_BYTES = prev;
  }
  assert.strictEqual(JSON.parse(rWhole.stdout).decision, 'block');
});

test('force reason in the session-first turn still releases after a human interjection', () => {
  const home = tmp();
  const tp = originTranscript(home, [
    // Session's first turn: no end_turn boundary exists, so the force scan falls back to
    // lastUserIndex — which must skip the interjection attachment to reach the force call.
    userEntry([{ type: 'text', text: '第一輪' }], HUMAN),
    { type: 'assistant', message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls --force --reason "第一輪的放行"' } }] } },
    HUMAN_QUEUED('補充一下'),
    textEntry(ADVICE_REPLY),
  ]);
  const r = stopB(home, tp, path.join(home, 'l.jsonl'));
  assert.strictEqual(r.stdout, '', `force in this turn must release, got ${r.stdout}`);
  assert.match(r.stderr, /pm-force 放行/);
});

test('human message quoting the interrupt prefix still blocks', () => {
  const home = tmp();
  const tp = originTranscript(home, [
    ...PREV_TURN,
    // A human message that opens by quoting the interrupt text is human input, not a
    // turn boundary: the turn it opens must be judged.
    userEntry([{ type: 'text', text: '[Request interrupted by user for tool use] 那新的一題：怎麼搬？' }], HUMAN),
    textEntry(ADVICE_REPLY),
  ]);
  assert.strictEqual(JSON.parse(stopB(home, tp, path.join(home, 'l.jsonl')).stdout).decision, 'block');
});
