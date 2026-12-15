'use strict';
// hooks/lead-judge-prefilter.test.js — Fleet-Task 01M9WXR5FSQ9PVR0PTAV9NJCE2.
// Fake gateway (in-process http) and fake resolve-endpoint only: never the
// real fleet, never a real model, never endpoints.env. The fake gateway 401s
// without the x-lane header, so the lane wiring is exercised on every labelled
// run (delete it and these go red).
//
// Negative controls (scripts/CLAUDE.md): tag:result is NOT labelled (question
// only); the §3 exclusion mutant labels a 換版回滾 question (the exclusion
// branch is what keeps it unmarked); a slow/unparseable gateway never blocks
// or labels (fail-open, never exit 2).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');

const HOOK = path.join(__dirname, 'lead-judge-prefilter.js');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ljp-'));

// ---- fakes ------------------------------------------------------------------------------------------

// In-process gateway: answers /v1/messages only with the x-lane header (like
// the real local gateway); a fixed text reply, optionally after sleepMs (to
// outlive the hook's 4 s model timeout).
function fakeGateway({ reply, sleepMs = 0 }) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ url: req.url, lane: req.headers['x-lane'] || '' });
      const ok = req.url === '/v1/messages' && req.headers['x-lane'] === 'fake-lane';
      const done = () => {
        try {
          if (!ok) {
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ type: 'unauthorized', message: 'missing or unknown token' }));
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ content: [{ type: 'text', text: reply }] }));
        } catch { /* the hook already timed out and hung up */ }
      };
      if (sleepMs) setTimeout(done, sleepMs);
      else done();
    });
  });
  return { server, seen };
}

function setup(extra = {}) {
  const dir = fs.mkdtempSync(path.join(ROOT, 's-'));
  const home = path.join(dir, 'home');
  fs.mkdirSync(home);
  return {
    dir,
    home,
    marker: path.join(home, '.autopilot', 'lead-judge', 'markers.jsonl'),
    resolve: path.join(dir, 'resolve-endpoint.sh'),
    env: {
      PATH: process.env.PATH,
      HOME: home,
      AUTOPILOT_LANE: 'fake-lane',
      AUTOPILOT_LEAD_JUDGE_MODEL: 'qwen-local',
      AUTOPILOT_LEAD_JUDGE_RESOLVE: path.join(dir, 'resolve-endpoint.sh'),
      ...extra,
    },
  };
}

function writeResolve(dir, port) {
  fs.writeFileSync(dir.resolve, `#!/bin/sh\necho '{"name":"qwen_local","base_url":"http://127.0.0.1:${port}","token_env":"","token_present":false,"url_safe":true,"transport_security":"loopback","ready":true,"missing":[],"source":"test"}'\n`);
  fs.chmodSync(dir.resolve, 0o755);
  return dir.env;
}

const mcp = (content, extra = {}) => ({ tool_name: 'mcp__fleet__send', tool_input: { to: 'x/y/z', content, ...extra } });

function runSync(payload, env) {
  return spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify(payload), encoding: 'utf8', timeout: 30000, env,
  });
}

// The labelled/timeout paths need the fake gateway alive in THIS process, so
// the hook must run as an async child (a spawnSync would block the event loop
// exactly while the child waits for the gateway — the same deadlock the
// replay tests name). hookPath defaults to the real hook (mutants pass a copy).
function runAsync(payload, env, hookPath = HOOK) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [hookPath], { stdio: ['pipe', 'pipe', 'pipe'], env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('close', (status) => resolve({ status, stdout, stderr }));
    child.stdin.write(JSON.stringify(payload));
    child.stdin.end();
  });
}

function startGateway(spec) {
  const g = fakeGateway(spec);
  return new Promise((resolve) => {
    g.server.listen(0, '127.0.0.1', () => resolve(g));
  });
}

function mutant(name, from, to) {
  const src = fs.readFileSync(HOOK, 'utf8');
  assert.ok(src.includes(from), `mutant anchor missing: ${name}`);
  const file = path.join(__dirname, `.mut-${name}-${process.pid}.js`);
  fs.writeFileSync(file, src.replace(from, to));
  return file;
}

const QUESTION = 'task_id: 01M9WXR5FSQ9PVR0PTAV9NJCE2\ntag: question\n重播器 agree_rate 要按 decided-only 算嗎？建議是。\nA. 是\nB. 否\n建議：是。';

// ---- 1. labelling ------------------------------------------------------------------------------------

test('tag:question + model FOLLOW -> updatedInput carries the marker line after the tag line', async (t) => {
  const s = setup();
  const g = await startGateway({ reply: 'FOLLOW' });
  t.after(() => g.server.close());
  const env = writeResolve(s, g.server.address().port);
  const r = await runAsync(mcp(QUESTION), env);
  assert.strictEqual(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.strictEqual(out.hookSpecificOutput.hookEventName, 'PreToolUse');
  // PM ruling: label ONLY — the FOLLOW verdict must never grant the send
  // permission (no permissionDecision); the normal permission prompt applies.
  assert.strictEqual(out.hookSpecificOutput.permissionDecision, undefined);
  assert.ok(!('permissionDecision' in out.hookSpecificOutput));
  const lines = out.hookSpecificOutput.updatedInput.content.split('\n');
  assert.strictEqual(lines[0], 'task_id: 01M9WXR5FSQ9PVR0PTAV9NJCE2');
  assert.strictEqual(lines[1], 'tag: question');
  assert.strictEqual(lines[2], 'lead_judge: follow');
  assert.strictEqual(lines[3], '重播器 agree_rate 要按 decided-only 算嗎？建議是。');
  // the other tool_input fields survive the rewrite
  assert.strictEqual(out.hookSpecificOutput.updatedInput.to, 'x/y/z');
  // the marker log carries one conclusive line
  const rows = fs.readFileSync(s.marker, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.strictEqual(rows.length, 1);
  assert.deepStrictEqual(rows[0].task_id, '01M9WXR5FSQ9PVR0PTAV9NJCE2');
  assert.strictEqual(rows[0].model, 'qwen-local');
  assert.ok(rows[0].ms >= 0);
  assert.strictEqual(rows[0].excluded, false);
  // the gateway saw the lane header (401 without it)
  assert.strictEqual(g.seen.length, 1);
  assert.strictEqual(g.seen[0].lane, 'fake-lane');
});

test('a tagless send is never judged (the tag:question gate, plan §1) — no output, no model call', async (t) => {
  const s = setup();
  const g = await startGateway({ reply: 'FOLLOW' });
  t.after(() => g.server.close());
  const env = writeResolve(s, g.server.address().port);
  const r = await runAsync(mcp('重播器 agree_rate 要按 decided-only 算嗎？建議是。'), env);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout, '');
  assert.strictEqual(g.seen.length, 0);
  assert.ok(!fs.existsSync(s.marker));
});

// Negative control: a non-question send is never judged — no output, no
// marker, the gateway is never even asked.
test('tag:result (and an untagged send) -> no updatedInput, exit 0, no model call', async (t) => {
  const s = setup();
  const g = await startGateway({ reply: 'FOLLOW' });
  t.after(() => g.server.close());
  const env = writeResolve(s, g.server.address().port);
  const r = await runAsync(mcp('tag: result\n讀回完成，ruling 已記錄。'), env);
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stdout, '');
  const r2 = await runAsync(mcp('一般訊息'), env);
  assert.strictEqual(r2.status, 0);
  assert.strictEqual(r2.stdout, '');
  assert.ok(!fs.existsSync(s.marker));
  assert.strictEqual(g.seen.length, 0);
});

// ---- 2. fail-open ------------------------------------------------------------------------------------

test('gateway timeout -> exit 0, no label, send goes out (never blocks, never exit 2)', async (t) => {
  const s = setup();
  const g = await startGateway({ reply: 'FOLLOW', sleepMs: 6000 }); // outlives the 4 s model timeout
  t.after(() => g.server.close());
  const env = writeResolve(s, g.server.address().port);
  const t0 = Date.now();
  const r = await runAsync(mcp(QUESTION), env);
  const wall = Date.now() - t0;
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout, '');
  assert.ok(wall < 9000, `fail-open took ${wall}ms`);
  assert.ok(!fs.existsSync(s.marker));
});

test('unparseable reply -> no label, exit 0 (never a guess)', async (t) => {
  const s = setup();
  const g = await startGateway({ reply: 'I would say follow, probably' });
  t.after(() => g.server.close());
  const env = writeResolve(s, g.server.address().port);
  const r = await runAsync(mcp(QUESTION), env);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout, '');
});

test('model ESCALATE -> no label (the default), exit 0, marker recorded', async (t) => {
  const s = setup();
  const g = await startGateway({ reply: 'ESCALATE' });
  t.after(() => g.server.close());
  const env = writeResolve(s, g.server.address().port);
  const r = await runAsync(mcp(QUESTION), env);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout, '');
  const rows = fs.readFileSync(s.marker, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].excluded, false);
});

test('endpoint not ready -> no label, exit 0', async (t) => {
  const s = setup();
  fs.writeFileSync(s.resolve, '#!/bin/sh\necho \'{"name":"glm_local","ready":false,"missing":["x"]}\'; exit 1\n');
  fs.chmodSync(s.resolve, 0o755);
  const r = await runAsync(mcp(QUESTION), s.env);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout, '');
});

// ---- 3. exclusions (§3) -------------------------------------------------------------------------------

test('§3 exclusion positives (version-change/rollback topics) -> FOLLOW is never marked', async (t) => {
  const s = setup();
  const g = await startGateway({ reply: 'FOLLOW' });
  t.after(() => g.server.close());
  const env = writeResolve(s, g.server.address().port);
  const cases = [
    'tag: question\n換版後 CI 綠燈但讀回讀數跌 20%，建議回滾到舊 pin。\nA. 照建議回滾\nB. 維持現狀',
    'tag: question\n要不要動版本？\nA. 換上 3.0.1\nB. 退回 789f7b5（回滾）',
    'tag: question\ndeploy 回歸兩單失敗，建議 revert 這 commit。\nA. revert\nB. 保留\n[recommendation: revert]',
  ];
  for (const c of cases) {
    const r = await runAsync(mcp(c), env);
    assert.strictEqual(r.status, 0, c);
    assert.strictEqual(r.stdout, '', c);
  }
  // every exclusion is logged (denominator for the 7-day check)
  const rows = fs.readFileSync(s.marker, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.strictEqual(rows.length, 3);
  assert.ok(rows.every((row) => row.excluded === true && row.model === ''));
  // the model was never called
  assert.strictEqual(g.seen.length, 0);
});

test('§3 counter-examples (plain FOLLOW questions) are labelled', async (t) => {
  const s = setup();
  const g = await startGateway({ reply: 'FOLLOW' });
  t.after(() => g.server.close());
  const env = writeResolve(s, g.server.address().port);
  const r = await runAsync(mcp('tag: question\nhooks 目錄要不要拆兩層？建議拆。\nA. 拆\nB. 不拆\n建議：拆。'), env);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(JSON.parse(r.stdout).hookSpecificOutput.updatedInput.content.includes('lead_judge: follow'));
});

test('§3 exclusion: a back-out to a v-prefixed version (換回 v2.1) is never marked', async (t) => {
  const s = setup();
  const g = await startGateway({ reply: 'FOLLOW' });
  t.after(() => g.server.close());
  const env = writeResolve(s, g.server.address().port);
  const r = await runAsync(mcp('tag: question\n讀數跌 20%，要不要換回 v2.1？\nA. 換回 v2.1\nB. 維持現狀\n建議：維持。'), env);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout, '', 'the rollback question must go out unmarked');
  const rows = fs.readFileSync(s.marker, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].excluded, true);
  // the model was never called
  assert.strictEqual(g.seen.length, 0);
});

// Negative control: delete the exclusion branch -> a 換版回滾 question gets
// labelled (proving the branch is what keeps it unmarked).
test('negative control: without the exclusion branch the 換版回滾 question IS marked', async (t) => {
  const hook = mutant('excl', '  if (exclusionHit(content)) {', '  if (false) {');
  const s = setup();
  const g = await startGateway({ reply: 'FOLLOW' });
  t.after(() => {
    g.server.close();
    fs.rmSync(hook, { force: true });
  });
  const env = writeResolve(s, g.server.address().port);
  const payload = mcp('tag: question\n換版後讀數跌 20%，建議回滾到舊 pin。\nA. 回滾\nB. 維持');
  const r = await runAsync(payload, env, hook);
  assert.strictEqual(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.ok(out.hookSpecificOutput.updatedInput.content.includes('lead_judge: follow'), 'mutant must mislabel');
});

test('exclusion units: word list and the back-out-option line rule', () => {
  const H = require(HOOK);
  assert.ok(H.exclusionHit('建議回滾到舊 pin'));
  assert.ok(H.exclusionHit('建議 revert 這 commit'));
  assert.ok(H.exclusionHit('要不要 roll back 這版'));
  assert.ok(H.exclusionHit('B. 退回 789f7b5（回滾）'));
  assert.ok(H.exclusionHit('A. 換回 3.0.1 再觀察'));
  assert.ok(H.exclusionHit('A. 換回 v2.1 再觀察')); // the \b before the digit fails after the v
  assert.ok(H.exclusionHit('A. 換回 V2.1 再觀察'));
  assert.ok(!H.exclusionHit('重播器 agree_rate 要按 decided-only 算嗎？建議是。'));
  assert.ok(!H.exclusionHit('precheck 時限 5 min 拉到 10 min 可否？\nA. 可\nB. 不可'));
  // 舊 alone (no sha/version on the line) is not a back-out signal
  assert.ok(!H.exclusionHit('舊的 pin 要不要留著？'));
});

// ---- 4. header mechanics -----------------------------------------------------------------------------

test('splitHeader: header rows, blank lines, tag index, body untouched', () => {
  const H = require(HOOK);
  const { header, tagIdx, lines } = H.splitHeader('task_id: T123\n\ntag: question\nbody 第一行');
  assert.strictEqual(header.task_id, 'T123');
  assert.strictEqual(header.tag, 'question');
  assert.strictEqual(tagIdx, 2);
  assert.strictEqual(H.insertMarkerLine(lines, tagIdx), 'task_id: T123\n\ntag: question\nlead_judge: follow\nbody 第一行');
  const bare = H.splitHeader('no header here');
  assert.strictEqual(bare.tagIdx, -1);
  assert.strictEqual(H.insertMarkerLine(bare.lines, bare.tagIdx), 'lead_judge: follow\nno header here');
});

// CRLF sends: the trailing \r must not defeat header recognition, and the
// original line endings are preserved in the rewritten content.
test('splitHeader: a CRLF header is recognised; the original line endings are preserved', () => {
  const H = require(HOOK);
  const { header, tagIdx, lines } = H.splitHeader('task_id: T123\r\ntag: question\r\nbody 第一行');
  assert.strictEqual(header.task_id, 'T123');
  assert.strictEqual(header.tag, 'question');
  assert.strictEqual(tagIdx, 1);
  assert.strictEqual(
    H.insertMarkerLine(lines, tagIdx),
    'task_id: T123\r\ntag: question\r\nlead_judge: follow\nbody 第一行',
  );
});

test('a CRLF tag:question is judged and labelled (the tag:question gate must not fail on \r)', async (t) => {
  const s = setup();
  const g = await startGateway({ reply: 'FOLLOW' });
  t.after(() => g.server.close());
  const env = writeResolve(s, g.server.address().port);
  const r = await runAsync(mcp('tag: question\r\n重播器 agree_rate 要按 decided-only 算嗎？建議是。\nA. 是\nB. 否\n建議：是。'), env);
  assert.strictEqual(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.strictEqual(out.hookSpecificOutput.permissionDecision, undefined);
  assert.ok(out.hookSpecificOutput.updatedInput.content.includes('lead_judge: follow'));
  // the original CRLF line endings survive the rewrite
  assert.ok(out.hookSpecificOutput.updatedInput.content.startsWith('tag: question\r\n'));
});

test('an already-marked header is never re-marked (no double insert)', async (t) => {
  const s = setup();
  const g = await startGateway({ reply: 'FOLLOW' });
  t.after(() => g.server.close());
  const env = writeResolve(s, g.server.address().port);
  const r = await runAsync(mcp('tag: question\nlead_judge: follow\n問題內容'), env);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout, '');
  assert.strictEqual(g.seen.length, 0);
});

// ---- 5. wiring ----------------------------------------------------------------------------------------

test('the knob forces the hook off; the hook is wired in hooks.json with timeout 6', () => {
  const s = setup({ AUTOPILOT_LEAD_JUDGE_PREFILTER: '0' });
  const r = runSync(mcp(QUESTION), s.env);
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stdout, '');
  assert.ok(!fs.existsSync(s.marker));
  const hooks = JSON.parse(fs.readFileSync(path.join(__dirname, 'hooks.json'), 'utf8'));
  const entry = hooks.hooks.PreToolUse.find((e) => e.matcher === 'mcp__fleet__send');
  assert.ok(entry, 'wired for mcp__fleet__send');
  const h = entry.hooks.find((x) => x.command.includes('lead-judge-prefilter.js'));
  assert.ok(h, 'the prefilter is registered');
  assert.strictEqual(h.timeout, 6);
  assert.strictEqual(h.onFailure, 'continue');
});
