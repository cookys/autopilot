#!/usr/bin/env node
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SRC = path.resolve(__dirname, 'patrol-retire-guard.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'prg-'));
const iso = (agoS) => new Date(Date.now() - agoS * 1000).toISOString();
const OK = (agoS) => ({ at: iso(agoS), exit: 0, rows: 3, err_rows: 0 });

// R8a registry: OLD (cron) and OLDU (unit) cover "S-events"; NEW (cron, period 600) and NEWU (unit) are the replacements.
const job = (id, kind, covers, extra = {}) => ({ id, kind, covers, period_s: 600, retired_by_operator: false, ...extra });
function setup({ jobs, runs }) {
  const dir = fs.mkdtempSync(path.join(TMP, 's-'));
  const reg = path.join(dir, 'reg.json');
  const hb = path.join(dir, 'hb.json');
  const cfg = path.join(dir, 'cfg.json');
  fs.writeFileSync(reg, JSON.stringify({ jobs }));
  if (runs) fs.writeFileSync(hb, JSON.stringify({ _runs: runs }));
  fs.writeFileSync(cfg, JSON.stringify({ patrol_registry: reg, patrol_heartbeat_state: hb }));
  return cfg;
}
function run(input, cfg, { hook = SRC, env = {} } = {}) {
  return spawnSync(process.execPath, [hook], {
    input: JSON.stringify(input), encoding: 'utf8', timeout: 5000,
    env: { PATH: process.env.PATH, HOME: TMP, AUTOPILOT_CONFIG_FILE: cfg, AUTOPILOT_PATROL_RETIRE_GUARD: '1', AUTOPILOT_HOOK_MODE_PATROL_RETIRE_GUARD: 'enforce', ...env },
  });
}
const cron = (id) => ({ tool_name: 'CronDelete', tool_input: { id } });
const sys = (cmd) => ({ tool_name: 'Bash', tool_input: { command: cmd } });
const blocked = (r) => r.status === 2 && /BLOCKED/.test(r.stderr);
const passed = (r) => r.status === 0 && r.stderr === "";

function mutant(name, from, to) {
  const src = fs.readFileSync(SRC, 'utf8');
  assert.ok(src.includes(from), `mutant anchor missing: ${name}`);
  const file = path.join(__dirname, `.mut-${name}-${process.pid}.js`);
  fs.writeFileSync(file, src.replace(from, to));
  return file;
}

const base = [job('OLD', 'cron', 'S-events'), job('NEW', 'cron', 'S-events'), job('other', 'cron', 'Other')];
const baseU = [job('old.timer', 'systemd', 'S-events'), job('new.timer', 'systemd', 'S-events')];

// [name, registry, runs, input, expect-blocked, message fragment]
const CASES = [
  ['cron: no replacement', [job('OLD', 'cron', 'S-events')], { OLD: OK(10) }, cron('OLD'), true, '沒有另一個登記'],
  ['cron: replacement heartbeat stale', base, { NEW: OK(1300) }, cron('OLD'), true, '心跳過期'],
  ['cron: replacement is itself', [job('OLD', 'cron', 'S-events'), job('OLD', 'cron', 'S-events')], { OLD: OK(10) }, cron('OLD'), true, '沒有另一個登記'],
  ['cron: replacement covers a different duty', [job('OLD', 'cron', 'S-events'), job('NEW', 'cron', 'S-track')], { NEW: OK(10) }, cron('OLD'), true, '沒有另一個登記'],
  ['cron: replacement last run failed', base, { NEW: { at: iso(10), exit: 1, rows: 0, err_rows: 0 } }, cron('OLD'), true, '不成功'],
  ['cron: replacement has err_rows', base, { NEW: { at: iso(10), exit: 0, rows: 5, err_rows: 2 } }, cron('OLD'), true, '不成功'],
  ['cron: replacement has no heartbeat', base, {}, cron('OLD'), true, '沒有可讀回的心跳'],
  ['cron: replacement retired', [job('OLD', 'cron', 'S-events'), job('NEW', 'cron', 'S-events', { retired_by_operator: true })], { NEW: OK(10) }, cron('OLD'), true, '已標為退役'],
  ['cron: valid replacement', base, { NEW: OK(10) }, cron('OLD'), false],
  ['cron: unrelated job', base, {}, cron('zzz-unrelated'), false],
  ['cron: operator retired the duty', [job('OLD', 'cron', 'S-events', { retired_by_operator: true })], {}, cron('OLD'), false],
  ['unit: no replacement', [job('old.timer', 'systemd', 'S-events')], {}, sys('systemctl --user disable --now old.timer'), true, '沒有另一個登記'],
  ['unit: stale replacement (stop)', baseU, { 'new.timer': OK(5000) }, sys('systemctl --user stop old.timer'), true, '心跳過期'],
  ['unit: valid replacement, disable --now', baseU, { 'new.timer': OK(10) }, sys('systemctl --user disable --now old.timer'), false],
  ['unit: name without suffix matches', baseU, {}, sys('systemctl --user stop old'), true, '心跳'],
  ['unit: unrelated unit', baseU, {}, sys('systemctl --user stop something.service'), false],
  ['unit: not --user is ignored', baseU, {}, sys('systemctl stop old.timer'), false],
  ['unit: status is ignored', baseU, {}, sys('systemctl --user status old.timer'), false],
  ['unit: second unit in chain is checked', baseU, { 'new.timer': OK(10) }, sys('systemctl --user stop old.timer && systemctl --user stop new.timer'), true, 'new.timer'],
  ['unit: quoted text mentioning it is not a call', baseU, {}, sys("echo 'systemctl --user stop old.timer'"), false],
  ['cron: array leaves one duty uncovered', [job('OLD', 'cron', ['S-events', 'S-track']), job('NEW', 'cron', 'S-events')], { NEW: OK(10) }, cron('OLD'), true, 'S-track'],
  ['cron: array both duties covered by one replacement', [job('OLD', 'cron', ['S-events', 'S-track']), job('NEW', 'cron', ['S-events', 'S-track'])], { NEW: OK(10) }, cron('OLD'), false],
  ['cron: replacement array covers the duty', [job('OLD', 'cron', 'S-events'), job('NEW', 'cron', ['S-other', 'S-events'])], { NEW: OK(10) }, cron('OLD'), false],
  ['cron: a later row of the replacement covers the duty', [job('OLD', 'cron', 'S-events'), job('NEW', 'cron', 'S-other'), job('NEW', 'cron', 'S-events')], { NEW: OK(10) }, cron('OLD'), false],
  ['cron: two duties need two replacements', [job('OLD', 'cron', 'S-events'), job('OLD', 'cron', 'S-track'), job('NEW', 'cron', 'S-events')], { NEW: OK(10) }, cron('OLD'), true, 'S-track'],
  ['cron: two rows each have a replacement outside the request', [job('OLD', 'cron', 'S-events'), job('OLD', 'cron', 'S-track'), job('NEW', 'cron', 'S-events'), job('NEW2', 'cron', 'S-track')], { NEW: OK(10), NEW2: OK(10) }, cron('OLD'), false],
  ['cron: a retired row does not excuse the live duty', [job('OLD', 'cron', 'S-events', { retired_by_operator: true }), job('OLD', 'cron', 'S-track'), job('NEW', 'cron', 'S-events')], { NEW: OK(10) }, cron('OLD'), true, 'S-track'],
  ['unit: peers in one request cannot replace each other', [job('old.timer', 'systemd', ['S-old', 'S-new']), job('new.timer', 'systemd', ['S-old', 'S-new'])], { 'old.timer': OK(10), 'new.timer': OK(10) }, sys('systemctl --user disable old.timer new.timer'), true, '沒有另一個登記'],
  ['unit: a third job covers both targets of one request', [job('old.timer', 'systemd', 'S-events'), job('new.timer', 'systemd', 'S-events'), job('keep.timer', 'systemd', 'S-events')], { 'keep.timer': OK(10) }, sys('systemctl --user disable old.timer new.timer'), false],
];

for (const [name, jobs, runs, input, expectBlock, frag] of CASES) {
  test(name, () => {
    const r = run(input, setup({ jobs, runs }));
    if (expectBlock) { assert.ok(blocked(r), r.stderr); assert.ok(r.stderr.includes(frag), r.stderr); } else assert.ok(passed(r), r.stderr);
  });
}

test('inert without opt-in', () => {
  const r = run(cron('OLD'), setup({ jobs: [job('OLD', 'cron', 'S-events')], runs: {} }), { env: { AUTOPILOT_PATROL_RETIRE_GUARD: '' } });
  assert.ok(passed(r));
});

test('config key patrol_retire_guard turns it on', () => {
  const cfg = setup({ jobs: [job('OLD', 'cron', 'S-events')], runs: {} });
  const c = JSON.parse(fs.readFileSync(cfg, 'utf8'));
  c.patrol_retire_guard = true;
  fs.writeFileSync(cfg, JSON.stringify(c));
  assert.ok(blocked(run(cron('OLD'), cfg, { env: { AUTOPILOT_PATROL_RETIRE_GUARD: '' } })));
  assert.ok(passed(run(cron('OLD'), cfg, { env: { AUTOPILOT_PATROL_RETIRE_GUARD: '0' } })));
});

test('fail-open: unreadable registry', () => {
  const cfg = path.join(TMP, 'bad.json');
  fs.writeFileSync(cfg, JSON.stringify({ patrol_registry: path.join(TMP, 'nope.json') }));
  const r = run(cron('OLD'), cfg);
  assert.equal(r.status, 0);
});

test('unreadable heartbeat on a protected target still blocks', () => {
  const r = run(cron('OLD'), setup({ jobs: base }));
  assert.ok(blocked(r) && /沒有可讀回的心跳/.test(r.stderr), r.stderr);
});

// negative controls: each broken copy lets a case through that the real hook blocks
const MUTANTS = [
  ['stale-check', 'if (!(age <= 2 * o.period_s))', 'if (false)', 'cron: replacement heartbeat stale'],
  ['self-check', 'norm(j.id) !== norm(target.id) && !targetIds.has(norm(j.id)) &&', '', 'cron: replacement is itself'],
  ['target-set', '!targetIds.has(norm(j.id)) &&', '', 'unit: peers in one request cannot replace each other'],
  ['covers-check', 'dutiesOf(j.covers).includes(duty)', 'true', 'cron: replacement covers a different duty'],
  ['every-duty', 'dutiesOf(row.covers)', 'dutiesOf(row.covers).slice(0, 1)', 'cron: array leaves one duty uncovered'],
  ['exit-check', 'if (r.exit !== 0 || r.err_rows !== 0)', 'if (false)', 'cron: replacement last run failed'],
  ['user-flag', "!rest.includes('--user')", 'false', null],
];
for (const [mname, from, to, caseName] of MUTANTS) {
  test(`negative control: ${mname} mutant is caught`, () => {
    const file = mutant(mname, from, to);
    try {
      if (caseName) {
        const [, jobs, runs, input] = CASES.find((c) => c[0] === caseName);
        const cfg = setup({ jobs, runs });
        assert.ok(blocked(run(input, cfg)), 'real hook blocks');
        assert.ok(!blocked(run(input, cfg, { hook: file })), 'mutant lets it through');
      } else {
        const [, jobs, runs, input] = CASES.find((c) => c[0] === 'unit: not --user is ignored');
        const cfg = setup({ jobs, runs });
        const real = run(input, cfg);
        assert.ok(passed(real));
        // mutant ignores --user, so a non-user systemctl call on a protected unit with no replacement is now judged
        const lone = setup({ jobs: [job('old.timer', 'systemd', 'S-events')], runs: {} });
        assert.ok(passed(run(input, lone)), 'real hook ignores system-level systemctl');
        assert.ok(blocked(run(input, lone, { hook: file })), 'mutant judges it');
      }
    } finally { fs.rmSync(file, { force: true }); }
  });
}

test('cleanup', () => { fs.rmSync(TMP, { recursive: true, force: true }); });
