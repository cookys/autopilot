'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const HOOK = path.join(__dirname, 'decision-recall-guard.js');

const CARDS = { cards: [
  { state: 'answered', card: { card_id: 'd-3f8dd50f', question: '搬遷後權限表要把 PM 地址換成哪個？', options: null }, answer: { answer_id: 'a-0001', free_text: '換成 cookys/<host>/pm--claude' } },
  { state: 'answered', card: { card_id: 'd-1ced5a06', question: '搬遷後權限表要把 PM 地址換成哪個？', options: null }, answer: { answer_id: 'a-0002', free_text: '換成 cookys/<host>/pm--claude' } },
] };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drg-'));
const stub = path.join(dir, 'fleet');
fs.writeFileSync(path.join(dir, 'cards.json'), JSON.stringify(CARDS));
fs.writeFileSync(stub, `#!/usr/bin/env node\nprocess.stdout.write(require('fs').readFileSync(${JSON.stringify(path.join(dir, 'cards.json'))},'utf8'));\n`, { mode: 0o755 });
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

function run(input, extraEnv = {}) {
  const env = { ...process.env, AUTOPILOT_DECISION_RECALL_FLEET_BIN: stub, AUTOPILOT_RECALL_RECORDS_DIR: '/nonexistent-drg', AUTOPILOT_DECISION_RECALL_EMBED: 'off', AUTOPILOT_CONFIG_FILE: '/nonexistent-drg.json', ...extraEnv };
  delete env.AUTOPILOT_DECISION_RECALL_LEDGER;
  return spawnSync(process.execPath, [HOOK], { input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8', env });
}
const mcp = (content, tool = 'mcp__fleet__send') => ({ tool_name: tool, tool_input: { to: 'x/y/z', content } });
const bash = (command) => ({ tool_name: 'Bash', tool_input: { command } });
const EVIDENCE = '替代路徑已試: rc=1\n舊卡查詢: none\n';
const SAME = `[操作員決定]\nquestion: PM 新地址換授權表\n${EVIDENCE}`;
const OTHER = `[操作員決定]\nquestion: 是否要為 kimi 週額度續約\n${EVIDENCE}`;
const DISK = '[操作員決定]\nlooking for another disk in progress\n';

test('mcp send with header and similar answered question -> exit 2 naming card and answer_id', () => {
  const r = run(mcp(SAME));
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /已有答覆 d-[0-9a-f]{8} a-000\d：換成 cookys\/<host>\/pm--claude/);
  assert.match(r.stderr, /\[not-answered-before: <為何不同>\]/);
  assert.equal(r.stdout, '');
});
test('mcp reply and leading whitespace are judged', () => {
  assert.equal(run(mcp(SAME, 'mcp__fleet__reply')).status, 2);
  assert.equal(run(mcp(`\n  ${SAME}`)).status, 2);
});
test('Bash fleet send and fleet reply are judged', () => {
  assert.equal(run(bash(`fleet send ns/c/pm--claude '${SAME}'`)).status, 2);
  assert.equal(run(bash(`fleet reply 01ABC '${SAME}'`)).status, 2);
});
test('unrelated question passes through all three entries', () => {
  assert.equal(run(mcp(OTHER)).status, 0);
  assert.equal(run(mcp(OTHER, 'mcp__fleet__reply')).status, 0);
  assert.equal(run(bash(`fleet send ns/c/pm--claude '${OTHER}'`)).status, 0);
});
test('message without the header is not judged', () => {
  assert.equal(run(mcp('PM 新地址換授權表')).status, 0);
  assert.equal(run(mcp('FYI\n[操作員決定] PM 新地址換授權表')).status, 0);
});
test('[not-answered-before: reason] passes; empty reason does not', () => {
  assert.equal(run(mcp(`${SAME}[not-answered-before: 這次問的是 Codex 席，不是 PM]`)).status, 0);
  assert.equal(run(mcp(`${SAME}[not-answered-before: ]`)).status, 2);
});
test('AUTOPILOT_DECISION_RECALL=off passes', () => {
  assert.equal(run(mcp(SAME), { AUTOPILOT_DECISION_RECALL: 'off' }).status, 0);
});
test('escalation without the two evidence lines is bounced; both lines pass; a body that does not start with the header is untouched', () => {
  const missing = run(mcp(DISK));
  assert.equal(missing.status, 2, missing.stderr);
  assert.match(missing.stderr, /替代路徑已試:/);
  assert.match(missing.stderr, /舊卡查詢:/);
  assert.equal(run(mcp(`${DISK}替代路徑已試: \n舊卡查詢: none\n`)).status, 2);
  assert.equal(run(mcp(`${DISK}替代路徑已試: still looking\n舊卡查詢: none\n`)).status, 2);
  assert.equal(run(mcp(`${DISK}替代路徑已試: inventory empty\n`)).status, 2);
  assert.equal(run(mcp(`${DISK}${EVIDENCE}`)).status, 0);
  assert.equal(run(mcp('looking for another disk in progress\n')).status, 0);
});
test('fail-open: bad input, missing fleet, other tools', () => {
  assert.equal(run('not json').status, 0);
  assert.equal(run(mcp(SAME), { AUTOPILOT_DECISION_RECALL_FLEET_BIN: '/nonexistent-fleet-bin' }).status, 0);
  assert.equal(run({ tool_name: 'Read', tool_input: { file_path: 'x' } }).status, 0);
  const r = run('not json'); assert.equal(r.stdout, '');
});
