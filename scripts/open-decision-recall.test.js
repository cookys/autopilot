'use strict';
process.env.AUTOPILOT_CARD_PREGATE = 'off'; // unrelated to the pre-open gate (scripts/lib/card-overreach.js); the gate is on by default
require('./lib/test-git-env.js');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const OD = path.join(__dirname, 'open-decision.js');

const CARDS = { cards: [
  { state: 'answered', card: { card_id: 'd-3f8dd50f', question: '搬遷後權限表要把 PM 地址換成哪個？', options: null }, answer: { answer_id: 'a-0001', free_text: '換成 cookys/<host>/pm--claude' } },
  { state: 'answered', card: { card_id: 'd-1ced5a06', question: '搬遷後權限表要把 PM 地址換成哪個？', options: null }, answer: { answer_id: 'a-0002', free_text: '換成 cookys/<host>/pm--claude' } },
] };
function scratch(cards = CARDS) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'odr-home-'));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'odr-repo-'));
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: repo }).status, 0);
  const stub = path.join(home, 'fleet');
  fs.writeFileSync(path.join(home, 'cards.json'), JSON.stringify(cards));
  fs.writeFileSync(stub, `#!/usr/bin/env node\nprocess.stdout.write(require('fs').readFileSync(${JSON.stringify(path.join(home, 'cards.json'))},'utf8'));\n`, { mode: 0o755 });
  const env = { ...process.env, HOME: home, AUTOPILOT_DECISION_RECALL_FLEET_BIN: stub, AUTOPILOT_RECALL_RECORDS_DIR: '/nonexistent-odr', AUTOPILOT_DECISION_RECALL_EMBED: 'off', AUTOPILOT_CONFIG_FILE: '/nonexistent-odr.json', AUTOPILOT_ALLOW_SCRATCH_CARD: '1', AUTOPILOT_RUNS_WATCH_AUTOSTART: '0', AUTOPILOT_CARD_NOTIFY: 'off' };
  for (const k of ['AUTOPILOT_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_SESSION_ID', 'CODEX_THREAD_ID', 'XDG_CONFIG_HOME', 'AUTOPILOT_DECISION_RECALL', 'AUTOPILOT_DECISION_RECALL_LEDGER']) delete env[k];
  return {
    env, repo,
    run(question, extra = [], over = {}) { return spawnSync(process.execPath, [OD, 'open', '--category', 'authority', '--cwd', repo, '--kind', 'step', '--executor', 'ns/courier/member', '--question', question, '--background', 'ctx', ...extra], { env: { ...env, ...over }, encoding: 'utf8' }); },
    cards() { const d = path.join(repo, '.git', 'autopilot', 'decisions'); return fs.existsSync(d) ? fs.readdirSync(d).filter((n) => n.endsWith('.json')).flatMap((n) => JSON.parse(fs.readFileSync(path.join(d, n))).decisions) : []; },
    cleanup() { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(repo, { recursive: true, force: true }); },
  };
}
const SAME = 'PM 新地址換授權表';
const OTHER = '是否要為 kimi 週額度續約';

test('open refuses a question already answered: exit 16, card ids and answer_ids on stderr, nothing written', () => {
  const s = scratch(); try {
    const r = s.run(SAME);
    assert.equal(r.status, 16, r.stderr);
    assert.match(r.stderr, /d-3f8dd50f a-0001/);
    assert.match(r.stderr, /d-1ced5a06 a-0002/);
    assert.match(r.stderr, /照它執行/);
    assert.equal(s.cards().length, 0);
  } finally { s.cleanup(); }
});
test('--free-text card is compared too', () => {
  const s = scratch(); try {
    const r = spawnSync(process.execPath, [OD, 'open', '--category', 'authority', '--cwd', s.repo, '--free-text', '--question', `${SAME}？`, '--title', '換授權表地址？', '--recommendation', '換成新地址', '--not-authorized', 'goal-change:test', '--executor', 'ns/courier/member'], { env: s.env, encoding: 'utf8' });
    assert.equal(r.status, 16, r.stderr);
    assert.match(r.stderr, /d-3f8dd50f/);
  } finally { s.cleanup(); }
});
test('unrelated question opens', () => {
  const s = scratch(); try {
    const r = s.run(OTHER);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(s.cards().length, 1);
  } finally { s.cleanup(); }
});
test('--not-answered-before lets it through and the reason lands in the card background', () => {
  const s = scratch(); try {
    const r = s.run(SAME, ['--not-answered-before', '這次是 Codex 席地址']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /audit: --not-answered-before/);
    assert.match(s.cards()[0].background, /not-answered-before: 這次是 Codex 席地址/);
  } finally { s.cleanup(); }
});
test('AUTOPILOT_DECISION_RECALL=off and missing sources both pass', () => {
  const s = scratch(); try {
    assert.equal(s.run(SAME, [], { AUTOPILOT_DECISION_RECALL: 'off' }).status, 0);
  } finally { s.cleanup(); }
  const t = scratch({ cards: [] }); try {
    assert.equal(t.run(SAME, [], { AUTOPILOT_DECISION_RECALL_FLEET_BIN: '/nonexistent-fleet' }).status, 0);
  } finally { t.cleanup(); }
});
test('--not-answered-before on another subcommand is a usage error; empty reason too', () => {
  const s = scratch(); try {
    const r = spawnSync(process.execPath, [OD, 'show', '--cwd', s.env.HOME, '--not-answered-before', 'x'], { env: s.env, encoding: 'utf8' });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--not-answered-before is an `open` argument/);
    assert.equal(s.run(SAME, ['--not-answered-before', '  ']).status, 2);
  } finally { s.cleanup(); }
});
test('lane seat forwarding to PM is judged before anything is sent', () => {
  const s = scratch(); try {
    const lane = { AUTOPILOT_FLEET_ADDRESS: 'ns/courier/lane--claude' };
    const r = s.run(SAME, [], lane);
    assert.equal(r.status, 16, r.stderr);
    assert.match(r.stderr, /d-3f8dd50f/);
    assert.doesNotMatch(r.stdout, /forwarded_to_pm/);
  } finally { s.cleanup(); }
});
