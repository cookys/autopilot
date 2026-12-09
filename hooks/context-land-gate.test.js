'use strict';
// Skill-output landing on the Stop gate. Sandbox HOME and XDG_RUNTIME_DIR; never the real ~/.claude.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const GATE = path.join(__dirname, 'context-land-gate.js');
const BUDGET = path.join(__dirname, 'context-budget.js');
const SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

function sandbox() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'land-home-'));
  const live = fs.mkdtempSync(path.join(os.tmpdir(), 'land-live-'));
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'land-rt-'));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'land-work-'));
  fs.mkdirSync(path.join(home, '.autopilot'), { recursive: true });
  const configFile = path.join(home, '.autopilot', 'config.json');
  fs.writeFileSync(configFile, JSON.stringify({ context_budget: { t1: 100000, t2: 150000, step: 50000 } }));
  const stateDir = path.join(work, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const env = {
    ...process.env,
    HOME: home,
    XDG_RUNTIME_DIR: runtime,
    AUTOPILOT_CONFIG_FILE: configFile,
    AUTOPILOT_LIVE_DIR: live,
    AUTOPILOT_CONTEXT_BUDGET_DIR: stateDir,
  };
  delete env.FLEET_ADDRESS;
  delete env.AUTOPILOT_FLEET_ADDRESS;
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.AUTOPILOT_SESSION_ID;
  return { home, live, runtime, work, stateDir, configFile, env };
}

function rm(sb) {
  for (const d of [sb.home, sb.live, sb.runtime, sb.work]) fs.rmSync(d, { recursive: true, force: true });
}

function stop(sb, sid, extraEnv, payload) {
  return spawnSync(process.execPath, [GATE], {
    input: JSON.stringify({ session_id: sid, cwd: sb.work, ...payload }),
    encoding: 'utf8',
    env: { ...sb.env, ...extraEnv },
    timeout: 8000,
  });
}

function decision(res) {
  const line = (res.stdout || '').trim();
  if (!line) return null;
  return JSON.parse(line).decision;
}

function spool(sb) {
  const p = path.join(sb.runtime, 'autopilot', 'landing-spool.jsonl');
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

function writeState(sb, sid, obj) {
  fs.writeFileSync(path.join(sb.stateDir, `${sid}.json`), typeof obj === 'string' ? obj : JSON.stringify(obj));
}

function writeHandoff(sb, sid, body) {
  const dir = path.join(sb.live, 'handoff');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${sid}.md`), body);
}

test('1. learn ran, path@sha only on disk, not in git: block', () => {
  const sb = sandbox();
  try {
    const sid = 'learn-uncommitted';
    fs.writeFileSync(path.join(sb.work, 'README.md'), 'only on disk\n');
    spawnSync('git', ['init', '-q'], { cwd: sb.work });
    writeState(sb, sid, { calls: 1, skillLanding: ['learn'] });
    writeHandoff(sb, sid, `# h\n\n## 模型段\n### landing\n- README.md@${SHA}\n`);
    const r = stop(sb, sid);
    assert.strictEqual(r.status, 0);
    assert.strictEqual(decision(r), 'block');
  } finally { rm(sb); }
});

test('2. corrupt state, git missing, validator throw: allow plus one spool line; second Stop allows', () => {
  const sb = sandbox();
  try {
    const sid = 'corrupt';
    writeState(sb, sid, '{');
    const a = stop(sb, sid);
    assert.strictEqual(a.status, 0);
    assert.notStrictEqual(decision(a), 'block');
    assert.strictEqual(spool(sb).length, 1);
    const b = stop(sb, sid);
    assert.notStrictEqual(decision(b), 'block');

    const sidG = 'git-missing';
    writeState(sb, sidG, { calls: 1, skillLanding: ['learn'] });
    writeHandoff(sb, sidG, `# h\n\n## 模型段\n### landing\n- README.md@${SHA}\n`);
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'land-nopath-'));
    const g = stop(sb, sidG, { PATH: empty });
    assert.notStrictEqual(decision(g), 'block');
    const gitLines = spool(sb).filter((row) => row.session === sidG);
    assert.strictEqual(gitLines.length, 1);
    fs.rmSync(empty, { recursive: true, force: true });

    const sidV = 'validator';
    writeState(sb, sidV, { calls: 1, skillLanding: ['distill'] });
    writeHandoff(sb, sidV, '{"landing":1}\n');
    const v = stop(sb, sidV);
    assert.notStrictEqual(decision(v), 'block');
    assert.strictEqual(spool(sb).filter((row) => row.session === sidV).length, 1);
    const v2 = stop(sb, sidV);
    assert.notStrictEqual(decision(v2), 'block');
  } finally { rm(sb); }
});

test('3. plain Q&A, no skill and no T2: no block and no spool', () => {
  const sb = sandbox();
  try {
    const sid = 'plain';
    writeState(sb, sid, { calls: 2, lastContext: 1000 });
    const r = stop(sb, sid);
    assert.strictEqual(r.status, 0);
    assert.strictEqual((r.stdout || '').trim(), '');
    assert.strictEqual(spool(sb).length, 0);
  } finally { rm(sb); }
});

test('4. blocked once, still bad, second Stop allows and spools stable fields', () => {
  const sb = sandbox();
  try {
    const sid = 'twice';
    fs.writeFileSync(path.join(sb.work, 'NOTES.md'), 'uncommitted\n');
    spawnSync('git', ['init', '-q'], { cwd: sb.work });
    writeState(sb, sid, { calls: 1, skillLanding: ['handoff'] });
    writeHandoff(sb, sid, `# h\n\n## 模型段\n### landing\n- NOTES.md@${SHA}\n`);
    const first = stop(sb, sid);
    assert.strictEqual(decision(first), 'block');
    assert.strictEqual(spool(sb).length, 0);
    const second = stop(sb, sid, {}, { stop_hook_active: true });
    assert.strictEqual(second.status, 0);
    assert.notStrictEqual(decision(second), 'block');
    const rows = spool(sb);
    assert.strictEqual(rows.length, 1);
    for (const key of ['source', 'item', 'session', 'ts']) assert.ok(Object.hasOwn(rows[0], key), key);
    assert.strictEqual(rows[0].source, 'context-land-gate');
    assert.strictEqual(rows[0].session, sid);
    assert.strictEqual(rows[0].item, `NOTES.md@${SHA}`);
  } finally { rm(sb); }
});

test('PostToolUse Skill records learn/distill/handoff/dev-flow on the session state', () => {
  const sb = sandbox();
  try {
    const sid = 'skill-mark';
    const transcript = path.join(sb.work, 't.jsonl');
    fs.writeFileSync(transcript, `${JSON.stringify({ timestamp: new Date().toISOString(), message: { usage: { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } })}\n`);
    const r = spawnSync(process.execPath, [BUDGET], {
      input: JSON.stringify({ transcript_path: transcript, session_id: sid, tool_name: 'Skill', tool_input: { skill: 'autopilot:learn' } }),
      encoding: 'utf8',
      env: sb.env,
      timeout: 8000,
    });
    assert.strictEqual(r.status, 0, r.stderr);
    const st = JSON.parse(fs.readFileSync(path.join(sb.stateDir, `${sid}.json`), 'utf8'));
    assert.deepStrictEqual(st.skillLanding, ['learn']);
  } finally { rm(sb); }
});

test('landing none allows; drop without reason blocks once', () => {
  const sb = sandbox();
  try {
    const sid = 'none-ok';
    writeState(sb, sid, { calls: 1, skillLanding: ['dev-flow'] });
    writeHandoff(sb, sid, '# h\n\n## 模型段\n### landing\n- none\n');
    assert.notStrictEqual(decision(stop(sb, sid)), 'block');
    const sidD = 'drop-empty';
    writeState(sb, sidD, { calls: 1, skillLanding: ['learn'] });
    writeHandoff(sb, sidD, '# h\n\n## 模型段\n### landing\n- drop:\n');
    assert.strictEqual(decision(stop(sb, sidD)), 'block');
  } finally { rm(sb); }
});

test('git cat-file child has lazy fetch disabled', () => {
  const sb = sandbox();
  try {
    const sid = 'no-lazy';
    const bin = path.join(sb.work, 'bin');
    const seen = path.join(sb.work, 'git-env');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nprintf '%s\\n' "$GIT_NO_LAZY_FETCH" > '${seen}'\nexit 1\n`);
    fs.chmodSync(path.join(bin, 'git'), 0o755);
    writeState(sb, sid, { calls: 1, skillLanding: ['learn'] });
    writeHandoff(sb, sid, `# h\n\n## 模型段\n### landing\n- README.md@${SHA}\n`);
    const r = stop(sb, sid, { PATH: bin });
    assert.strictEqual(r.status, 0);
    assert.strictEqual(decision(r), 'block');
    assert.strictEqual(fs.readFileSync(seen, 'utf8').trim(), '1');
  } finally { rm(sb); }
});

test('seat-store note wins over an older session handoff of none', () => {
  const sb = sandbox();
  try {
    const sid = 'seat-wins';
    const root = path.join(sb.work, 'hroot');
    const seat = 'worker--claude';
    const dir = path.join(root, seat);
    fs.mkdirSync(dir, { recursive: true });
    const name = '000001-20261205T000000Z-stop.md';
    fs.writeFileSync(path.join(dir, name), `model_note: present\nrole: worker\n\n# h\n\n## 模型段\n### landing\n- README.md@${SHA}\n`);
    fs.writeFileSync(path.join(dir, 'LATEST_WITH_NOTE'), `${name}\n`);
    writeState(sb, sid, { calls: 1, skillLanding: ['learn'] });
    writeHandoff(sb, sid, '# h\n\n## 模型段\n### landing\n- none\n');
    const r = stop(sb, sid, {
      FLEET_ADDRESS: `cookys/testhost/${seat}`,
      AUTOPILOT_HANDOFF_ROOT: root,
    });
    assert.strictEqual(r.status, 0);
    assert.strictEqual(decision(r), 'block');
  } finally { rm(sb); }
});

test('git checks share one budget under the hook limit and spool when it runs out', { timeout: 20000 }, () => {
  const sb = sandbox();
  try {
    const sid = 'budget';
    const bin = path.join(sb.work, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'git'), '#!/bin/sh\n/bin/sleep 3\nexit 0\n');
    fs.chmodSync(path.join(bin, 'git'), 0o755);
    const row = `README.md@${SHA}`;
    writeState(sb, sid, { calls: 1, skillLanding: ['learn'] });
    writeHandoff(sb, sid, `# h\n\n## 模型段\n### landing\n- ${row}\n- NOTES.md@${SHA}\n`);
    const started = Date.now();
    const r = stop(sb, sid, { PATH: bin });
    const elapsed = Date.now() - started;
    assert.strictEqual(r.status, 0);
    assert.notStrictEqual(decision(r), 'block');
    assert.ok(elapsed < 6000, `elapsed ${elapsed}`);
    const rows = spool(sb).filter((x) => x.session === sid);
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].item, 'fail-open:timeout');
  } finally { rm(sb); }
});

test('bad payload and non-ENOENT state access spool; a missing state file does not', () => {
  const sb = sandbox();
  try {
    const bad = spawnSync(process.execPath, [GATE], {
      input: '{',
      encoding: 'utf8',
      env: sb.env,
      timeout: 8000,
    });
    assert.strictEqual(bad.status, 0);
    assert.notStrictEqual(decision(bad), 'block');
    assert.strictEqual(spool(sb).some((row) => row.item === 'fail-open:payload'), true);

    const sid = 'missing-state';
    const quiet = stop(sb, sid);
    assert.strictEqual((quiet.stdout || '').trim(), '');
    assert.strictEqual(spool(sb).some((row) => row.session === sid), false);

    const asFile = path.join(sb.work, 'state-is-a-file');
    fs.writeFileSync(asFile, 'not a directory\n');
    const denied = stop(sb, 'denied-state', { AUTOPILOT_CONTEXT_BUDGET_DIR: asFile });
    assert.strictEqual(denied.status, 0);
    assert.notStrictEqual(decision(denied), 'block');
    const stateRows = spool(sb).filter((row) => row.item === 'fail-open:state');
    assert.strictEqual(stateRows.length, 1);
  } finally { rm(sb); }
});

// ---- auto restart (context_budget.auto_restart) ----
const NOTE_JS = path.join(__dirname, '..', 'scripts', 'handoff-note.js');
const RID = '01M8Q7AVS0DF2PRNWNXBK7J5H8';

// Stub FLEET_BIN: records argv of `seat` calls (one line each); everything else prints nothing, exit 0.
function restartSandbox({ enabled = true, exclude, valid = true } = {}) {
  const sb = sandbox();
  const calls = path.join(sb.work, 'calls.log');
  const stub = path.join(sb.work, 'fleet');
  fs.writeFileSync(stub, `#!/bin/sh\ncase "$1" in\n  seat) echo "$*" >> "${calls}" ;;\nesac\nexit 0\n`, { mode: 0o755 });
  const cb = { t1: 100000, t2: 150000, step: 50000, auto_restart: enabled };
  if (exclude) cb.auto_restart_exclude = exclude;
  fs.writeFileSync(sb.configFile, JSON.stringify({ context_budget: cb }));
  const root = path.join(sb.work, 'hroot');
  const seat = 'worker--claude';
  const env = { FLEET_ADDRESS: `cookys/testhost/${seat}`, AUTOPILOT_HANDOFF_ROOT: root, FLEET_BIN: stub };
  const state = (sid) => writeState(sb, sid, { calls: 1, lastContext: 200000, landFire: { t2: { at: 1000, thr: 150000, blocks: 0 } } });
  if (valid) {
    const good = { intent: '把自動換 session 做完並驗證', next_steps: [{ kind: 'act', text: '跑測試', ref: RID }], decisions: [{ text: '用 fresh', ref: RID }], traps: ['x'], open_questions: ['y'], landing: ['none'] };
    const r = spawnSync(process.execPath, [NOTE_JS, '--seat', seat, '--role', 'worker', '--trigger', 'stop', '--cwd', sb.work],
      { env: { ...sb.env, ...env }, encoding: 'utf8', input: JSON.stringify(good) });
    assert.strictEqual(r.status, 0, r.stderr);
  }
  const argv = () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean) : []);
  return { sb, env, state, argv, seat };
}

test('auto restart: landed + enabled sends exactly one fresh restart, a second landing within 10 min sends none', () => {
  const t = restartSandbox();
  try {
    t.state('s1');
    const r = stop(t.sb, 's1', t.env);
    assert.strictEqual(r.status, 0);
    assert.strictEqual(decision(r), null, r.stdout);
    const fp = path.join(t.sb.stateDir, 'fingerprint-s1.json');
    assert.deepStrictEqual(t.argv(), [`seat clear cookys/testhost/${t.seat} --reason autopilot handoff-landed t2 fp=${fp}`]);
    assert.ok(!t.argv()[0].includes('--wait'));
    const st = JSON.parse(fs.readFileSync(path.join(t.sb.stateDir, 's1.json'), 'utf8'));
    assert.strictEqual(st.autoRestart.outcome, 'requested');
    t.state('s2');
    stop(t.sb, 's2', t.env);
    assert.strictEqual(t.argv().length, 1);
  } finally { rm(t.sb); }
});

test('auto restart: disabled and excluded member send nothing', () => {
  const done = (t) => JSON.parse(fs.readFileSync(path.join(t.sb.stateDir, 's1.json'), 'utf8')).landFire.t2.done;
  const off = restartSandbox({ enabled: false });
  try { off.state('s1'); stop(off.sb, 's1', off.env); assert.strictEqual(off.argv().length, 0); assert.strictEqual(done(off), true); } finally { rm(off.sb); }
  const ex = restartSandbox({ exclude: ['worker--claude'] });
  try { ex.state('s1'); stop(ex.sb, 's1', ex.env); assert.strictEqual(ex.argv().length, 0); assert.strictEqual(done(ex), true); } finally { rm(ex.sb); }
});

test('auto restart: a rejected courier leaves the fire open, writes the result, and the next Stop retries', () => {
  const t = restartSandbox();
  const stub = path.join(t.sb.work, 'fleet');
  fs.writeFileSync(stub, '#!/bin/sh\necho "$*" >> ' + JSON.stringify(path.join(t.sb.work, 'calls.log')) + '\nexit 1\n', { mode: 0o755 });
  try {
    t.state('s1');
    const r = stop(t.sb, 's1', t.env);
    assert.strictEqual(r.status, 0);
    const st = JSON.parse(fs.readFileSync(path.join(t.sb.stateDir, 's1.json'), 'utf8'));
    assert.notStrictEqual(st.landFire.t2.done, true);
    assert.strictEqual(st.autoRestart.outcome, 'failed');
    assert.strictEqual(fs.existsSync(path.join(t.sb.stateDir, 'autorestart-worker--claude.stamp')), false);
    // Within the 60 s backoff the next Stop does not spawn the courier again, and the fire stays open.
    stop(t.sb, 's1', t.env);
    assert.strictEqual(t.argv().length, 1);
    const st2 = JSON.parse(fs.readFileSync(path.join(t.sb.stateDir, 's1.json'), 'utf8'));
    assert.strictEqual(st2.autoRestart.outcome, 'skip-backoff');
    assert.notStrictEqual(st2.landFire.t2.done, true);
    const fail = path.join(t.sb.stateDir, 'autorestart-worker--claude.fail');
    const old = (Date.now() - 2 * 60 * 1000) / 1000;
    fs.utimesSync(fail, old, old);
    stop(t.sb, 's1', t.env);
    assert.strictEqual(t.argv().length, 2);
  } finally { rm(t.sb); }
});

test('soft trigger: Stop asks for a handoff only when nothing is in flight', () => {
  const sb = sandbox();
  try {
    const sid = 'soft-only';
    const bg = path.join(sb.work, 'bg.json');
    const fleet = path.join(sb.work, 'fleet');
    fs.writeFileSync(fleet, '#!/bin/sh\necho \'[]\'\n', { mode: 0o755 });
    fs.writeFileSync(bg, JSON.stringify(['bg-1']));
    writeState(sb, sid, { calls: 1, lastContext: 210000, landFire: { soft: { at: 1000, thr: 200000, blocks: 0, done: false } } });
    const isolated = { HANDOFF_BG_COMMANDS_FILE: bg, FLEET_BIN: fleet, AUTOPILOT_DISPATCH_RUNS_DIR: '', HANDOFF_SCHEDULES_FILE: '' };
    const busy = stop(sb, sid, isolated);
    assert.notStrictEqual(decision(busy), 'block');
    fs.writeFileSync(bg, '[]');
    const quiet = stop(sb, sid, isolated);
    assert.strictEqual(decision(quiet), 'block');
    assert.match(quiet.stdout, /handoff/);
  } finally { rm(sb); }
});

test('auto restart negative control: note missing (give-up path) sends nothing', () => {
  const t = restartSandbox({ valid: false });
  try {
    t.state('s1');
    writeState(t.sb, 's1', { calls: 1, lastContext: 200000, landFire: { t2: { at: 1000, thr: 150000, blocks: 3 } } });
    const r = stop(t.sb, 's1', t.env);
    assert.strictEqual(r.status, 0);
    assert.strictEqual(decision(r), null); // gave up and let go
    const st = JSON.parse(fs.readFileSync(path.join(t.sb.stateDir, 's1.json'), 'utf8'));
    assert.ok(st.landAudit && st.landAudit.length === 1, 'give-up branch was taken');
    assert.strictEqual(t.argv().length, 0);
  } finally { rm(t.sb); }
});
