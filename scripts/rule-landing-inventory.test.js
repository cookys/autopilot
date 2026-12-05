'use strict';
// rule-landing-inventory tests: temp repo + fake fleet only; never the real fleet or claude config dir.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const inv = require('./rule-landing-inventory.js');

const SCRIPT = path.join(__dirname, 'rule-landing-inventory.js');
const RULES = [
  '- 必須先跑 landed-gate 才能合併 [enforced:landed-gate]',
  '- 禁止直接 push 到 main，一律走 PM。',
  '- Never run unwired-gate on live [enforced:unwired-gate]',
].join('\n');

function mkRepo({ wireLanded = true, wireUnwired = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rli-'));
  fs.mkdirSync(path.join(root, 'hooks'), { recursive: true });
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(root, 'CLAUDE.md'), `# Rules\n${RULES}\n`);
  fs.writeFileSync(path.join(root, 'hooks/gates.tsv'), 'id\towner\nlanded-gate\tautopilot--claude\n');
  fs.writeFileSync(path.join(root, 'hooks/landed-gate.js'), '// gate\n');
  fs.writeFileSync(path.join(root, 'scripts/unwired-gate.js'), '// script\n');
  fs.writeFileSync(path.join(root, 'hooks/hooks.json'), JSON.stringify({ hooks: { Stop: wireLanded ? [{ command: 'node hooks/landed-gate.js' }] : [] } }));
  fs.writeFileSync(path.join(root, 'hooks/caller.js'), wireUnwired ? "require('../scripts/unwired-gate.js');\n" : '// nothing\n');
  return root;
}
const byTag = (rep, re) => rep.rules.find((r) => re.test(r.text));

test('three preset rules: landed, text_only, script_unwired', () => {
  const rep = inv.buildReport({ root: mkRepo() });
  assert.equal(byTag(rep, /landed-gate/).status, 'landed');
  assert.equal(byTag(rep, /禁止直接/).status, 'text_only');
  assert.equal(byTag(rep, /unwired-gate/).status, 'script_unwired');
  assert.deepEqual(rep.counts, { total: 3, landed: 1, text_only: 1, script_unwired: 1 });
  assert.equal(rep.owners['autopilot--claude'].text_only, 1);
});

test('fixing the wiring turns the rule into landed on re-run', () => {
  const root = mkRepo();
  assert.equal(byTag(inv.buildReport({ root }), /unwired-gate/).status, 'script_unwired');
  fs.writeFileSync(path.join(root, 'hooks/caller.js'), "require('../scripts/unwired-gate.js');\n");
  assert.equal(byTag(inv.buildReport({ root }), /unwired-gate/).status, 'landed');
  fs.writeFileSync(path.join(root, 'CLAUDE.md'), RULES.replace('一律走 PM。', '一律走 PM。 [enforced:landed-gate]') + '\n');
  assert.equal(byTag(inv.buildReport({ root }), /禁止直接/).status, 'landed');
});

test('NEG: breaking the wiring turns landed red (classification is real)', () => {
  const rep = inv.buildReport({ root: mkRepo({ wireLanded: false }) });
  assert.equal(byTag(rep, /landed-gate/).status, 'script_unwired');
});

test('NEG: tag with an unregistered id is not landed', () => {
  const root = mkRepo();
  fs.writeFileSync(path.join(root, 'CLAUDE.md'), '- 必須用 ghost [enforced:ghost-gate]\n');
  const r = inv.buildReport({ root }).rules[0];
  assert.equal(r.status, 'script_unwired');
  assert.match(r.reason, /not_registered/);
});

test('NEG: a hook that only names itself is not wired', () => {
  const root = mkRepo({ wireLanded: false });
  fs.writeFileSync(path.join(root, 'hooks/landed-gate.js'), '// landed-gate.js self reference\n');
  assert.equal(byTag(inv.buildReport({ root }), /landed-gate/).status, 'script_unwired');
});

test('NEG: prose, table rows and fenced lines are not rules; fixed list counts as landed', () => {
  assert.equal(inv.isRuleSentence('這是一般說明，必須這樣但不是條列'), false);
  assert.equal(inv.isRuleSentence('| 必須 | x |'), false);
  assert.equal(inv.isRuleSentence('- 必須先做這件事情再繼續'), true);
  const rules = inv.extractRules('```\n- 必須在圍欄內\n```\n- 一律走 operator-quote-source-guard 檢查\n', 'CLAUDE.md');
  assert.equal(rules.length, 1);
  assert.equal(inv.classify(rules[0], { root: '/nonexistent', gateIds: new Set(), hay: [] }).status, 'landed');
});

test('ownerFor: CODEOWNERS wins, then path map, else PM', () => {
  const co = [['/hooks/', '@hooks-team'], ['*.md', '@docs']];
  assert.equal(inv.ownerFor('hooks/x.js', co), 'hooks-team');
  assert.equal(inv.ownerFor('CLAUDE.md', []), 'autopilot--claude');
  assert.equal(inv.ownerFor('memory/a.md', []), 'PM');
});

test('memory dir is scanned only when given; MEMORY.md skipped; owner PM', () => {
  const root = mkRepo();
  const mem = fs.mkdtempSync(path.join(os.tmpdir(), 'rli-mem-'));
  fs.writeFileSync(path.join(mem, 'a.md'), '- 一律先問 PM\n');
  fs.writeFileSync(path.join(mem, 'MEMORY.md'), '- 一律索引\n');
  assert.equal(inv.buildReport({ root }).counts.total, 3);
  const rep = inv.buildReport({ root, memoryDir: mem });
  assert.equal(rep.counts.total, 4);
  assert.equal(rep.rules.find((r) => r.file === 'memory/a.md').owner, 'PM');
});

function fakeFleet(dir, tasksFile) {
  const bin = path.join(dir, 'fleet');
  const log = path.join(dir, 'calls.log');
  fs.writeFileSync(bin, `#!/usr/bin/env bash\necho "$*" >> "${log}"\nif [ "$1" = tasks ]; then cat "${tasksFile}"; exit 0; fi\nif [ "$1" = task ] && [ "$2" = open ]; then echo 01TESTTASK; exit 0; fi\nexit 1\n`, { mode: 0o755 });
  return { bin, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter((l) => l.startsWith('task open')) : []) };
}

test('--open-tickets: dedup across runs, closed ticket allows a new one, lookup failure opens nothing', () => {
  const root = mkRepo();
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rli-f-'));
  const tasks = path.join(d, 'tasks.json');
  fs.writeFileSync(tasks, '[]');
  const f = fakeFleet(d, tasks);
  const env = { ...process.env, FLEET_BIN: f.bin, AUTOPILOT_STOP_AUDIT: path.join(d, 'audit.jsonl'), AUTOPILOT_PATROL_NOTICES: path.join(d, 'patrol.jsonl'), AUTOPILOT_PATROL_ROLLUP_STATE: path.join(d, 'rollup.json') };
  const run = () => spawnSync('node', [SCRIPT, '--root', root, '--json', '--open-tickets'], { env, encoding: 'utf8' });
  let r = run();
  assert.equal(r.status, 0);
  assert.equal(f.calls().length, 1);
  assert.match(f.calls()[0], /\[kind=mechanism\] M7:autopilot--claude/);
  // second week: the opened ticket now shows as unclosed
  fs.writeFileSync(tasks, JSON.stringify([{ task_id: 'T1', state: 'open', title: '[kind=mechanism] M7:autopilot--claude x' }]));
  r = run();
  assert.equal(f.calls().length, 1, 'no reopen while unclosed');
  assert.equal(JSON.parse(r.stdout).tickets[0].action, 'exists');
  // closed -> next trigger may open
  fs.writeFileSync(tasks, JSON.stringify([{ task_id: 'T1', state: 'done', title: 'M7:autopilot--claude x' }]));
  run();
  assert.equal(f.calls().length, 2);
  // NEG: lookup failure -> nothing opened
  fs.writeFileSync(tasks, 'not json');
  run();
  assert.equal(f.calls().length, 2);
  // audit rows written
  assert.ok(fs.readFileSync(path.join(d, 'audit.jsonl'), 'utf8').split('\n').filter(Boolean).every((l) => JSON.parse(l).gate === 'rule-landing-inventory'));
});

test('default is dry-run: no fleet call at all', () => {
  const root = mkRepo();
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rli-f-'));
  fs.writeFileSync(path.join(d, 't.json'), '[]');
  const f = fakeFleet(d, path.join(d, 't.json'));
  const r = spawnSync('node', [SCRIPT, '--root', root, '--json'], { env: { ...process.env, FLEET_BIN: f.bin, AUTOPILOT_STOP_AUDIT: path.join(d, 'a.jsonl'), AUTOPILOT_PATROL_NOTICES: path.join(d, 'p.jsonl'), AUTOPILOT_PATROL_ROLLUP_STATE: path.join(d, 'rollup.json') }, encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.equal(fs.existsSync(path.join(d, 'calls.log')), false);
  assert.equal(JSON.parse(r.stdout).counts.total, 3);
});

test('C1: own error exits 0 and notifies patrol', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rli-f-'));
  const r = spawnSync('node', [SCRIPT, '--bogus'], { env: { ...process.env, AUTOPILOT_STOP_AUDIT: path.join(d, 'a.jsonl'), AUTOPILOT_PATROL_NOTICES: path.join(d, 'p.jsonl'), AUTOPILOT_PATROL_ROLLUP_STATE: path.join(d, 'rollup.json') }, encoding: 'utf8' });
  assert.equal(r.status, 0);
  const row = JSON.parse(fs.readFileSync(path.join(d, 'p.jsonl'), 'utf8').trim().split('\n')[0]);
  assert.equal(row.gate, 'rule-landing-inventory');
  assert.match(row.reason, /inventory_failed/);
});
