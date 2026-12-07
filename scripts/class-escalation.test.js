'use strict';
/**
 * class-escalation.test.js — class escalation (plan 2026-12-07-class-escalation).
 * Negative controls: an escalated ticket sized S must NOT stay S; an escalated ticket without a Measured baseline must NOT
 * pass the implement gate; a trio code loop of Google seats only must NOT pass; a third round must NOT pass; an escalated
 * close without a class must NOT pass. Sandbox HOME / marker dir, fake FLEET_BIN, timeouts everywhere.
 */
require('./lib/test-git-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const lib = require('./lib/class-escalation');

const CLI = path.resolve(__dirname, 'class-escalation.js');
const SESSION_MODE = path.resolve(__dirname, 'session-mode.js');
const ID = '01M97R217TB22D5HGXN07MRM5W';
const HUB = { task_id: ID, title: '[S] fix flaky lock', class: 'recurring-patch', escalation: { level: 'class_ticket', class_task_id: ID, reason: 'repeat_14d' }, measured: { metric: 'flake_rate', before: 0.12, unit: 'ratio', at_ms: 1 } };

test('reader: hub field wins; body Class: line is the fallback (last line wins)', () => {
  assert.equal(lib.readEscalation(HUB).source, 'hub');
  assert.equal(lib.readEscalation(HUB).escalated, true);
  const body = lib.readEscalation({ title: '[S] x', body: 'Class: one-off\nClass: recurring-patch\nMeasured: p95=900ms' });
  assert.equal(body.class, 'recurring-patch');
  assert.equal(body.escalated, true);
  assert.equal(body.measured_ok, true);
  assert.equal(body.source, 'body');
  const hubWins = lib.readEscalation({ class: 'one-off', escalation: { level: 'none' }, body: 'Class: recurring-patch' });
  assert.equal(hubWins.class, 'one-off');
  assert.equal(hubWins.escalated, true, 'an escalating body Class: line is sufficient even when the hub class differs');
});

test('plain ticket is not escalated and keeps its size', () => {
  const e = lib.readEscalation({ title: '[S] typo' });
  assert.equal(e.escalated, false);
  assert.equal(lib.policyFor(e, { size: 'S' }).route, 'normal');
  assert.equal(lib.effectiveSize('S', e), 'S');
});

test('NEGATIVE CONTROL: escalated S ticket is raised to L (red = stays S)', () => {
  const e = lib.readEscalation(HUB);
  assert.equal(lib.effectiveSize('S', e), 'L');
  assert.equal(lib.effectiveSize('XL', e), 'XL');
  assert.notEqual(lib.effectiveSize('S', e), 'S');
  const p = lib.policyFor(e, { size: 'S' });
  assert.deepEqual([p.route, p.plan, p.plan_loop, p.max_rounds], ['L', 'trio', 'frozen', 2]);
  assert.equal(p.code_loop.min_non_google, 1);
});

test('small class: one hetero root-cause seat, lead sign-off, no L floor', () => {
  const e = lib.readEscalation(HUB);
  assert.equal(lib.isSmallClass({ lanes: 1, architectureChange: false, fixSize: 'S' }), true);
  assert.equal(lib.isSmallClass({ lanes: 2, architectureChange: false, fixSize: 'S' }), false);
  assert.equal(lib.isSmallClass({ lanes: 1, architectureChange: true, fixSize: 'S' }), false);
  assert.equal(lib.isSmallClass({ lanes: 1, architectureChange: false, fixSize: 'M' }), false);
  const p = lib.policyFor(e, { size: 'S', small: true });
  assert.equal(p.route, 'small-class');
  assert.equal(p.signoff, 'lead');
  assert.equal(p.root_cause.seats, 1);
});

test('NEGATIVE CONTROL: escalated ticket with no Measured baseline is blocked', () => {
  const noBase = lib.readEscalation(Object.assign({}, HUB, { measured: undefined }));
  const g = lib.baselineGate(noBase);
  assert.equal(g.ok, false);
  assert.equal(g.code, 'BASELINE_REQUIRED');
  assert.equal(lib.baselineGate(lib.readEscalation(HUB)).ok, true);
  assert.equal(lib.baselineGate(lib.readEscalation({ title: '[S] x' })).ok, true, 'non-escalated is never blocked');
});

test('NEGATIVE CONTROL: trio code loop with only Google seats, and a third round, are refused', () => {
  assert.equal(lib.codeLoopFamiliesOk(['gemini-4-hydrogen', 'agy/carbon']), false);
  assert.equal(lib.codeLoopFamiliesOk(['gemini-4-hydrogen', 'codex/gpt-6-astra']), true);
  assert.equal(lib.codeLoopFamiliesOk([]), false);
  assert.equal(lib.roundGate(2).ok, true);
  assert.equal(lib.roundGate(3).ok, false);
  assert.equal(lib.roundGate(0).ok, false);
});

test('NEGATIVE CONTROL: escalated close without a class is refused; with a class it passes', () => {
  assert.equal(lib.closeClassGate({ title: '[S] x' }).ok, false);
  assert.equal(lib.closeClassGate({ title: '[S] x', body: 'Class: recurring-patch' }).ok, true);
  assert.equal(lib.closeClassGate(HUB).ok, true);
});

function cli(args, input) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 20000, input });
}

test('CLI end-to-end demo: fake hub ticket JSON sized S classifies as size=L; baseline-check exits 5 without measured', () => {
  const r = cli(['classify', '--json', '-'], JSON.stringify(HUB));
  assert.equal(r.status, 0, r.stderr);
  const o = JSON.parse(r.stdout);
  assert.equal(o.size, 'L');
  assert.equal(o.route, 'L');
  const bad = cli(['baseline-check', '--json', '-'], JSON.stringify(Object.assign({}, HUB, { measured: null })));
  assert.equal(bad.status, 5);
  assert.equal(cli(['round-check', '--round', '3']).status, 5);
  assert.equal(cli(['code-loop-check', '--engines', 'agy/carbon,gemini-4']).status, 5);
  assert.equal(cli(['close-check', '--json', '-'], JSON.stringify({ title: 'x' })).status, 5);
});

// ---- session-mode / stage-advance integration (sandbox marker dir, fake FLEET_BIN) ----
function sandbox(task) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'class-esc-'));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  execFileSync('git', ['-C', repo, 'init', '-b', 'develop'], { stdio: 'ignore' });
  const stub = path.join(root, 'fleet-stub');
  fs.writeFileSync(stub, `#!${process.execPath}\nconst a=process.argv.slice(2);\nif(a[0]==='task'&&a[1]==='show'){process.stdout.write(${JSON.stringify(JSON.stringify(task))}+'\\n');}\nprocess.exit(0);\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(root, 'config.json'), '{}\n');
  fs.mkdirSync(path.join(root, 'markers'));
  const env = Object.assign({}, process.env, { FLEET_BIN: stub, AUTOPILOT_SESSION_MODE_DIR: path.join(root, 'markers'), AUTOPILOT_CONFIG_FILE: path.join(root, 'config.json'), AUTOPILOT_RUNS_WATCH_AUTOSTART: '0', HOME: root });
  for (const k of ['AUTOPILOT_TOKEN_SEAT', 'AUTOPILOT_SESSION_ID', 'AUTOPILOT_PARENT_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_SESSION_ID', 'CODEX_THREAD_ID']) delete env[k];
  return { root, repo, env, marker: (sid) => JSON.parse(fs.readFileSync(path.join(root, 'markers', `${sid}.json`), 'utf8')) };
}

test('session-mode: escalated [S] hub ticket stores wo_size=L and the escalation facts', () => {
  const sbx = sandbox(HUB);
  try {
    const r = spawnSync(process.execPath, [SESSION_MODE, 'set', '--fleet-task', ID, '--session-id', 'sid-esc'], { cwd: sbx.repo, env: sbx.env, encoding: 'utf8', timeout: 30000 });
    assert.equal(r.status, 0, r.stderr);
    const m = sbx.marker('sid-esc');
    assert.equal(m.wo_size, 'L');
    assert.equal(m.wo_escalation.class, 'recurring-patch');
    assert.equal(m.wo_escalation.measured_ok, true);
  } finally { fs.rmSync(sbx.root, { recursive: true, force: true }); }
});

test('NEGATIVE CONTROL: session-mode on a plain [S] ticket keeps S and stores no escalation', () => {
  const sbx = sandbox({ task_id: ID, title: '[S] plain fix' });
  try {
    const r = spawnSync(process.execPath, [SESSION_MODE, 'set', '--fleet-task', ID, '--session-id', 'sid-plain'], { cwd: sbx.repo, env: sbx.env, encoding: 'utf8', timeout: 30000 });
    assert.equal(r.status, 0, r.stderr);
    const m = sbx.marker('sid-plain');
    assert.equal(m.wo_size, 'S');
    assert.equal(m.wo_escalation, undefined);
  } finally { fs.rmSync(sbx.root, { recursive: true, force: true }); }
});

test('stage-advance gate: escalated marker without measured baseline refuses implement (BASELINE_REQUIRED); with baseline it moves on to the plan checks', () => {
  const { checkWorkOrderImplementGate } = require('./stage-advance');
  const base = { fleet_task_id: ID, wo_state: 'resolved', wo_size: 'L', wo_plan: 'plan-first' };
  const refused = checkWorkOrderImplementGate(Object.assign({}, base, { wo_escalation: { measured_ok: false } }), {}, os.tmpdir(), 'plan', 'implement');
  assert.equal(refused.ok, false);
  assert.equal(refused.result.out.code, 'BASELINE_REQUIRED');
  const next = checkWorkOrderImplementGate(Object.assign({}, base, { wo_escalation: { measured_ok: true } }), {}, os.tmpdir(), 'plan', 'implement');
  assert.equal(next.ok, false);
  assert.equal(next.result.out.code, 'PLAN_RECEIPT_REQUIRED', 'an L ticket still needs the frozen plan receipt');
});

test('hook close-dangling-guard: escalated task close without class is blocked, with class allowed', () => {
  const hook = require('../hooks/close-dangling-guard.js');
  const show = (task) => () => ({ ok: true, task });
  const input = (text) => ({ tool_name: 'mcp__fleet__task_result', tool_input: { message_id: ID, result: 'done', content: text } });
  const escalatedNoClass = { task_id: ID, escalation: { level: 'class_ticket' } };
  const blocked = hook.decide(input('done'), {}, { show: show(escalatedNoClass), tasks: () => [] });
  assert.ok(blocked && /故障類別/.test(blocked[0]));
  const ok = hook.decide(input('done\nClass: recurring-patch'), {}, { show: show(escalatedNoClass), tasks: () => [] });
  assert.equal(ok, null);
  const plain = hook.decide(input('done'), {}, { show: show({ task_id: ID, title: 'x' }), tasks: () => [] });
  assert.equal(plain, null);
});

test('NEGATIVE CONTROL: hook adopt route (work-order-adopt) on an escalated [S] ticket still floors to L and arms the baseline gate', () => {
  const sbx = sandbox(Object.assign({}, HUB, { measured: undefined }));
  try {
    const adopt = path.resolve(__dirname, 'work-order-adopt.js');
    const r = spawnSync(process.execPath, [adopt, '--task', ID, '--session-id', 'sid-adopt', '--repo-root', sbx.repo], { cwd: sbx.repo, env: sbx.env, encoding: 'utf8', timeout: 30000 });
    assert.ok(fs.existsSync(path.join(sbx.root, 'markers', 'sid-adopt.json')), `adopt wrote no marker rc=${r.status} ${r.stderr}`);
    const m = sbx.marker('sid-adopt');
    assert.equal(m.wo_size, 'L',`adopt must not keep S (rc=${r.status}) ${r.stderr}`);
    assert.equal(m.wo_escalation.measured_ok, false);
    const { checkWorkOrderImplementGate } = require('./stage-advance');
    const g = checkWorkOrderImplementGate(m, {}, os.tmpdir(), 'plan', 'implement');
    assert.equal(g.result.out.code, 'BASELINE_REQUIRED');
  } finally { fs.rmSync(sbx.root, { recursive: true, force: true }); }
});

// ---- review fixes (fleet task 01M97SEK6K9TRETP6FTA2NG31J) ----
test('NEGATIVE CONTROL: an empty/invalid FINAL Class:/Measured: line clears the earlier value', () => {
  const m = lib.readEscalation({ title: '[S] x', body: 'Measured: p95=900ms\nMeasured:' });
  assert.equal(m.measured_ok, false, 'empty final Measured: must not keep the old baseline');
  const c = lib.readEscalation({ title: '[S] x', body: 'Class: recurring-patch\nClass:' });
  assert.equal(c.escalated, false, 'empty final Class: must clear the marker');
  assert.equal(c.class, null);
  assert.equal(lib.readEscalation({ title: 'x', body: 'Class: recurring-patch\nClass: BAD Slug' }).escalated, false);
});

test('NEGATIVE CONTROL: hub class recurring-patch with escalation.level none and no body marker is NOT escalated', () => {
  const e = lib.readEscalation({ title: '[S] x', class: 'recurring-patch', escalation: { level: 'none' } });
  assert.equal(e.escalated, false);
  assert.equal(e.level, 'none');
});

test('NEGATIVE CONTROL: session-mode with prefetched --wo-size S on an escalated hub ticket stores L + wo_escalation', () => {
  const sbx = sandbox(Object.assign({}, HUB, { measured: undefined }));
  try {
    const run = (size, sid) => spawnSync(process.execPath, [SESSION_MODE, 'set', '--fleet-task', ID, '--size', size, '--wo-size', 'S', '--session-id', sid], { cwd: sbx.repo, env: sbx.env, encoding: 'utf8', timeout: 30000 });
    const refused = run('S', 'sid-pre-s');
    assert.notEqual(refused.status, 0, 'escalated ticket must not be accepted at --size S');
    assert.match(refused.stderr, /requires at least L/);
    const r = run('L', 'sid-pre');
    assert.equal(r.status, 0, r.stderr);
    const m = sbx.marker('sid-pre');
    assert.equal(m.wo_size, 'L');
    assert.ok(m.wo_escalation, 'prefetched path must carry wo_escalation');
    assert.equal(m.wo_escalation.measured_ok, false);
  } finally { fs.rmSync(sbx.root, { recursive: true, force: true }); }
});

test('NEGATIVE CONTROL: an escalating body Class: line escalates whatever the hub class says (level none)', () => {
  const e = lib.readEscalation({ title: '[S] x', class: 'recurring-patch', escalation: { level: 'none' }, body: 'Class: recurring-patch' });
  assert.equal(e.escalated, true, 'explicit body marker agreeing with the hub class must escalate');
  assert.equal(e.level, 'class_ticket');
  assert.equal(lib.readEscalation({ class: 'one-off', escalation: { level: 'none' }, body: 'Class: recurring-patch' }).escalated, true);
});

test('NEGATIVE CONTROL: prefetched --wo-size S with an unreadable hub task fails closed (no resolved S work order)', () => {
  const sbx = sandbox(HUB);
  try {
    fs.writeFileSync(path.join(sbx.root, 'fleet-stub'), `#!${process.execPath}\nprocess.stderr.write('hub ETIMEDOUT\\n');\nprocess.exit(1);\n`, { mode: 0o755 });
    const r = spawnSync(process.execPath, [SESSION_MODE, 'set', '--fleet-task', ID, '--size', 'S', '--wo-size', 'S', '--session-id', 'sid-down'], { cwd: sbx.repo, env: sbx.env, encoding: 'utf8', timeout: 30000 });
    assert.equal(r.status, 0, r.stderr);
    const m = sbx.marker('sid-down');
    assert.equal(m.wo_state, 'unresolved');
    assert.equal(m.wo_size, null, 'unverified escalation must not store the prefetched S');
    assert.match(r.stderr, /class facts unverifiable/);
  } finally { fs.rmSync(sbx.root, { recursive: true, force: true }); }
});

test('NEGATIVE CONTROL: a caller hint (--wo-escalation none) is not trusted during a hub outage: fails closed and flags the marker for re-check', () => {
  const sbx = sandbox({ task_id: ID, title: '[S] plain' });
  try {
    fs.writeFileSync(path.join(sbx.root, 'fleet-stub'), `#!${process.execPath}\nprocess.stderr.write('hub ETIMEDOUT\\n');\nprocess.exit(1);\n`, { mode: 0o755 });
    const r = spawnSync(process.execPath, [SESSION_MODE, 'set', '--fleet-task', ID, '--size', 'S', '--wo-size', 'S', '--wo-escalation', 'none', '--session-id', 'sid-plain-down'], { cwd: sbx.repo, env: sbx.env, encoding: 'utf8', timeout: 30000 });
    assert.equal(r.status, 0, r.stderr);
    const m = sbx.marker('sid-plain-down');
    assert.equal(m.wo_state, 'unresolved', 'PM ruling 01M97VYVM5 (B): no hint keeps a work order while the hub is unreadable');
    assert.equal(m.wo_size, null);
    assert.equal(m.wo_hub_unreadable, true, 'marker must say why, so the adopt hook re-judges it after the hub recovers');
    assert.match(r.stderr, /class facts unverifiable/);
  } finally { fs.rmSync(sbx.root, { recursive: true, force: true }); }
});

test('NEGATIVE CONTROL: a stray --wo-escalation none cannot bypass escalation while the hub is readable', () => {
  const sbx = sandbox(Object.assign({}, HUB, { measured: undefined }));
  try {
    const r = spawnSync(process.execPath, [SESSION_MODE, 'set', '--fleet-task', ID, '--size', 'S', '--wo-size', 'S', '--wo-escalation', 'none', '--session-id', 'sid-lie'], { cwd: sbx.repo, env: sbx.env, encoding: 'utf8', timeout: 30000 });
    assert.notEqual(r.status, 0, 'escalated ticket must still be refused at --size S');
    assert.match(r.stderr, /requires at least L/);
  } finally { fs.rmSync(sbx.root, { recursive: true, force: true }); }
});
