'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const root = path.resolve(__dirname, '../..');
const gate = require('../pm-own-fault-gate.js');
const judge = require('../lib/pm-own-fault-judge.js');
const user = () => ({ type: 'user', message: { role: 'user', content: 'synthetic request' } });
const assistant = (...content) => ({ type: 'assistant', message: { role: 'assistant', content } });
const text = (s) => ({ type: 'text', text: s });
const tool = (name, input = {}) => ({ type: 'tool_use', name, input });
test('new admissions are recognized in each synthetic transcript turn', () => {
  const phrases = ['是我的疏漏', '是我的問題', '是我的问题', '我漏掉的', '我的責任', '我的责任', '我自己的漏洞', '這是我拖的', '这是我拖的'];
  const rows = phrases.flatMap(phrase => [user(), assistant(text(phrase))]);
  const turns = judge.splitTurns(judge.parse(rows.map(JSON.stringify).join('\n')));
  assert.equal(turns.length, phrases.length);
  turns.forEach((turn, i) => assert.equal(judge.judge(turn).phrase, phrases[i]));
});
// Known limitation: a negation such as 這不是我的問題 also matches 是我的問題.
test('bounded tail retains the last complete turn and its excerpt', () => {
  const last = [user(), assistant(text('前文 我漏了 這一步 後文'))];
  const f = setup([user(), assistant(text('x'.repeat(4096))), ...last]);
  const turns = judge.splitTurns(judge.parse(judge.readTail(f.file, 512)));
  const result = judge.judge(turns[turns.length - 1]);
  assert.equal(result.phrase, '我漏了');
  assert.equal(result.excerpt, '前文 我漏了 這一步 後文');
  assert.deepEqual(result.tool_calls, { dispatch: false, write: false, commit: false });
});
function setup(rows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'own-fault-test-'));
  const file = path.join(dir, 'fixture.jsonl'); fs.writeFileSync(file, rows.map(JSON.stringify).join('\n') + '\n');
  return { dir, file, raw: JSON.stringify({ transcript_path: file }), env: { HOME: dir, AUTOPILOT_STATE_DIR: dir, AUTOPILOT_FLEET_ADDRESS: 'team/ctl/pm--claude@host' } };
}
test('unmatched evaluation records one content-free row', () => {
  const f = setup([user(), assistant(text('done'))]);
  assert.equal(gate.main(f.raw, f.env), null);
  const rows = fs.readFileSync(path.join(f.dir, 'state/pm-own-fault-gate.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows.length, 1);
  assert.deepEqual({ evaluated: rows[0].evaluated, hit: rows[0].hit, mode: rows[0].mode }, { evaluated: true, hit: false, mode: 'block' });
  assert.equal('excerpt' in rows[0], false);
});
test('matched evaluation with a mechanism records one hit', () => {
  const f = setup([user(), assistant(tool('mcp__fleet__dispatch')), assistant(text('我漏了'))]);
  assert.equal(gate.main(f.raw, { ...f.env, AUTOPILOT_PM_OWN_FAULT_GATE: 'log' }), null);
  const rows = fs.readFileSync(path.join(f.dir, 'state/pm-own-fault-gate.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].evaluated, true); assert.equal(rows[0].hit, true); assert.equal(rows[0].mode, 'log-only');
  assert.equal(rows[0].has_mechanism, true); assert.equal(rows[0].phrase, '我漏了');
});
test('state write failure is fail-open and reported to hook-log', () => {
  const f = setup([user(), assistant(text('done'))]);
  const bad = path.join(f.dir, 'not-a-directory'); fs.writeFileSync(bad, '');
  const hookLog = path.join(f.dir, 'hook-log.jsonl');
  const p = spawnSync(process.execPath, [path.join(root, 'hooks/pm-own-fault-gate.js')], { input: f.raw, encoding: 'utf8', env: { ...process.env, ...f.env, AUTOPILOT_STATE_DIR: bad, AUTOPILOT_HOOK_LOG: hookLog, AUTOPILOT_GUARD_STATS: 'off' } });
  assert.equal(p.status, 0); assert.equal(p.stdout, '');
  const rows = fs.readFileSync(hookLog, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows.length, 1); assert.equal(rows[0].rule, 'pm-own-fault-gate:state-write'); assert.match(rows[0].reason, /state write failed:/);
});
test('default blocks and explicit log records admission without mechanism', () => {
  const f = setup([user(), assistant(text('我漏了這一步'))]);
  assert.equal(gate.main(f.raw, f.env).decision, 'block');
  assert.equal(gate.main(f.raw, { ...f.env, AUTOPILOT_PM_OWN_FAULT_GATE: 'off' }), null);
  const blockedRows = fs.readFileSync(path.join(f.dir, 'state/pm-own-fault-gate.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(blockedRows.length, 1); assert.equal(blockedRows[0].phrase, '我漏了'); assert.equal(blockedRows[0].has_mechanism, false); assert.equal(blockedRows[0].blocked, true);
  assert.equal(gate.main(f.raw, { ...f.env, AUTOPILOT_PM_OWN_FAULT_GATE: 'log' }), null);
  const rows = fs.readFileSync(path.join(f.dir, 'state/pm-own-fault-gate.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows.length, 2); assert.equal(rows[1].phrase, '我漏了'); assert.equal(rows[1].has_mechanism, false); assert.equal('blocked' in rows[1], false);
  const blocked = gate.main(f.raw, { ...f.env, AUTOPILOT_PM_OWN_FAULT_GATE: 'block' });
  assert.equal(blocked.decision, 'block');
  assert.match(blocked.reason, /dispatch to=<負責席> size=S parent=<原單>/, 'block message names a passing command');
  const afterSecondBlock = fs.readFileSync(path.join(f.dir, 'state/pm-own-fault-gate.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(afterSecondBlock.length, 3); assert.equal(afterSecondBlock[2].blocked, true);
});
test('dispatch and commit of rules release the stop', () => {
  for (const tools of [[tool('mcp__fleet__dispatch')], [tool('Edit', {file_path:'CLAUDE.md'}), tool('Bash', {command:'git commit -m fix'})], [tool('Bash', {command:'echo fix > knowledge/foo.md'}), tool('Bash', {command:'git commit -m fix'})], [tool('Write', {file_path:'knowledge/plans/fix.md'})]]) {
    const f = setup([user(), assistant(...tools), assistant(text('是我的錯'))]);
    assert.equal(gate.main(f.raw, { ...f.env, AUTOPILOT_PM_OWN_FAULT_GATE:'block' }), null);
  }
});
test('stdout-only commands mentioning rules do not count as writes', () => {
  for (const command of ['cat CLAUDE.md', 'echo "check CLAUDE.md"', 'printf "%s" CLAUDE.md']) {
    const f = setup([user(), assistant(tool('Bash', {command}), tool('Bash', {command:'git commit -m unrelated'})), assistant(text('my fault'))]);
    assert.equal(gate.main(f.raw, {...f.env, AUTOPILOT_PM_OWN_FAULT_GATE:'block'}).decision, 'block', command);
  }
});
test('quotes, code, prior turn and non-PM do not block', () => {
  for (const s of ['```js\n我漏了\n```', '`my fault`', '「我漏了」', '> 我漏了']) {
    const f = setup([user(), assistant(text(s))]); assert.equal(gate.main(f.raw, {...f.env, AUTOPILOT_PM_OWN_FAULT_GATE:'block'}), null);
  }
  const f = setup([user(), assistant(text('我漏了')), user(), assistant(text('done'))]);
  assert.equal(gate.main(f.raw, {...f.env, AUTOPILOT_PM_OWN_FAULT_GATE:'block'}), null);
  const n = setup([user(), assistant(text('我漏了'))]); assert.equal(gate.main(n.raw, {...n.env, AUTOPILOT_FLEET_ADDRESS:'team/engine'}), null);
  assert.equal(fs.existsSync(path.join(n.dir,'state')), false);
});
test('contractions preserve admissions while quoted admissions remain ignored', () => {
  const f = setup([user(), assistant(text("It's my fault, I didn't check."))]);
  assert.equal(gate.main(f.raw, {...f.env, AUTOPILOT_PM_OWN_FAULT_GATE:'block'}).decision, 'block');
  assert.equal(judge.judge([assistant(text("They said 'my fault'."))]).phrase, null);
});
test('replay counts admissions and mechanisms without transcript contents', () => {
  const f = setup([user(), assistant(text('my fault')), user(), assistant(tool('mcp__fleet__dispatch')), assistant(text('我漏了')), user(), assistant(text('done'))]);
  const p = spawnSync(process.execPath, [path.join(root,'scripts/pm-own-fault-replay.js'), f.file], {encoding:'utf8'});
  assert.equal(p.status, 0); assert.deepEqual(JSON.parse(p.stdout), {turns:3, flagged:2, flagged_with_mechanism:1, samples:[{turn_index:0,phrase:'my fault'},{turn_index:1,phrase:'我漏了'}]});
});
test('negative control: an always-false judge is detected', () => {
  const f = setup([user(), assistant(text('我漏了'))]);
  const script = `const assert = require('node:assert/strict'); const f = require(${JSON.stringify(path.join(root,'hooks/lib/pm-own-fault-judge.js'))}); f.judge = () => ({phrase:null,has_mechanism:false}); const gate = require(${JSON.stringify(path.join(root,'hooks/pm-own-fault-gate.js'))}); assert.equal(gate.main(${JSON.stringify(f.raw)}, ${JSON.stringify({...f.env, AUTOPILOT_PM_OWN_FAULT_GATE:'block'})})?.decision, 'block');`;
  const p = spawnSync(process.execPath, ['-e', script], {encoding:'utf8'}); assert.notEqual(p.status, 0); assert.match(p.stderr, /AssertionError/);
});
test('assistant parts with the same message id form one final response', () => {
  const a = assistant(text('我漏了')); a.message.id = 'one'; const b = assistant(tool('Read')); b.message.id = 'one';
  assert.equal(judge.judge([a,b]).phrase, '我漏了');
});
test('aggregator runs this gate and releases a repeated block', () => {
  const f = setup([user(), assistant(text('我漏了'))]);
  const env = {...process.env, ...f.env, AUTOPILOT_PM_OWN_FAULT_GATE:'block', AUTOPILOT_LIVE_DIR:path.join(f.dir,'live'), AUTOPILOT_HOOK_LOG:'off'};
  const run = (active) => spawnSync(process.execPath, [path.join(root,'hooks/stop-aggregator.js'),'pm-own-fault-gate'], {input:JSON.stringify({session_id:'synthetic',transcript_path:f.file,stop_hook_active:active}),encoding:'utf8',env});
  const first = run(false); assert.equal(first.status,0); assert.equal(JSON.parse(first.stdout).decision,'block');
  const next = run(true); assert.equal(next.status,0); assert.equal(next.stdout.trim(),'');
});
// --- seat resolution via lib/pm-seat.js thisSeat (Fleet-Task 01M9QYW4XSG9YYVZ8RDM9Q79Y0) ---
// A seat session sets only FLEET_SEAT — neither FLEET_ADDRESS nor AUTOPILOT_FLEET_ADDRESS is
// defined — so the env-only seat read returned '' and main() returned before record(): the gate
// never evaluated on the PM seat. thisSeat() now resolves the seat, falling back to
// `fleet whoami --session` (ownerAddress) when NEITHER env var is defined. A DEFINED env address
// stays authoritative (malformed = unresolvable, never repaired by the fallback).
// Save/restore process.env keys around an in-process call (the whoami fallback reads process.env).
function withProcessEnv(vars, fn) {
  const old = {};
  for (const [k, v] of Object.entries(vars)) {
    old[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try { return fn(); } finally {
    for (const [k, v] of Object.entries(vars)) {
      if (old[k] === undefined) delete process.env[k];
      else process.env[k] = old[k];
    }
  }
}
// A stub fleet bin answering `whoami --session <sid>` with one address line (first stdout line wins).
function stubWhoamiBin(dir, address) {
  const fleetBin = path.join(dir, 'fleet');
  fs.writeFileSync(fleetBin, `#!/bin/sh\nif [ "$1" = whoami ]; then echo '${address}'; exit 0; fi\nexit 1\n`);
  fs.chmodSync(fleetBin, 0o755);
  return fleetBin;
}
// Seat-session env: only FLEET_SEAT, no fleet address var; state lands under AUTOPILOT_STATE_DIR.
// The whoami fallback needs process.env: a unique session id per test (the in-process whoami memo
// is keyed by bin+sid) and the identity cache off (no cache file, no cross-test reuse).
function seatSession(f, address) {
  const fleetBin = stubWhoamiBin(f.dir, address);
  return withProcessEnv({
    FLEET_ADDRESS: undefined, AUTOPILOT_FLEET_ADDRESS: undefined,
    FLEET_BIN: fleetBin, CLAUDE_CODE_SESSION_ID: `seat-sid-${address.replace(/[^A-Za-z0-9]+/g, '-')}`,
    AUTOPILOT_IDENTITY_CACHE: '0',
  }, () => gate.main(f.raw, { HOME: f.dir, AUTOPILOT_STATE_DIR: f.dir, FLEET_SEAT: 'pm--claude', AUTOPILOT_PM_OWN_FAULT_GATE: 'block' }));
}
test('seat session (no address env, FLEET_SEAT only) resolves the PM seat via whoami and records', () => {
  const f = setup([user(), assistant(text('done'))]);
  assert.equal(seatSession(f, 'cookys/cookys-ctl/pm--claude'), null);
  const rows = fs.readFileSync(path.join(f.dir, 'state/pm-own-fault-gate.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows.length, 1);
  assert.deepEqual({ evaluated: rows[0].evaluated, hit: rows[0].hit, mode: rows[0].mode }, { evaluated: true, hit: false, mode: 'block' });
});
test('seat session whose whoami resolves a non-PM seat writes nothing', () => {
  const f = setup([user(), assistant(text('done'))]);
  assert.equal(seatSession(f, 'cookys/host/worker--claude'), null);
  assert.equal(fs.existsSync(path.join(f.dir, 'state')), false);
});
test('defined FLEET_ADDRESS PM seat still records (authoritative env seat)', () => {
  const f = setup([user(), assistant(text('done'))]);
  const env = { HOME: f.dir, AUTOPILOT_STATE_DIR: f.dir, FLEET_SEAT: 'pm--claude', AUTOPILOT_PM_OWN_FAULT_GATE: 'block', FLEET_ADDRESS: 'cookys/cookys-ctl/pm--claude' };
  assert.equal(gate.main(f.raw, env), null);
  const rows = fs.readFileSync(path.join(f.dir, 'state/pm-own-fault-gate.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].evaluated, true);
});
