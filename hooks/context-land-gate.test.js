'use strict';
require('./tests/isolate-self.js');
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
  const clearLogDir = path.join(work, 'clear-log');
  const env = {
    ...process.env,
    HOME: home,
    XDG_RUNTIME_DIR: runtime,
    AUTOPILOT_CONFIG_FILE: configFile,
    AUTOPILOT_LIVE_DIR: live,
    AUTOPILOT_CONTEXT_BUDGET_DIR: stateDir,
    AUTOPILOT_CLEAR_LOG_DIR: clearLogDir,
  };
  delete env.FLEET_ADDRESS;
  delete env.AUTOPILOT_FLEET_ADDRESS;
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  delete env.AUTOPILOT_SESSION_ID;
  return { home, live, runtime, work, stateDir, clearLogDir, configFile, env };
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

// Prompt-only since 2026-12 (Fleet-Task 01MA7R9VKDB3BBTVEJJW4R13CZ): the gate never blocks; every
// message is one stderr prompt line per session per tier. These count only the gate's own lines
// (resolveLiveDir may add one unrelated warn line).
function gateLines(res) {
  return (res.stderr || '').split('\n').filter((l) => /已觸發|不會擋你|handoff 檔還沒寫|landing 還沒交/.test(l));
}
function prompts(res) { return gateLines(res).length; }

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

test('1. learn ran, path@sha only on disk, not in git: prompt once, never a block', () => {
  const sb = sandbox();
  try {
    const sid = 'learn-uncommitted';
    fs.writeFileSync(path.join(sb.work, 'README.md'), 'only on disk\n');
    spawnSync('git', ['init', '-q'], { cwd: sb.work });
    writeState(sb, sid, { calls: 1, skillLanding: ['learn'] });
    writeHandoff(sb, sid, `# h\n\n## 模型段\n### landing\n- README.md@${SHA}\n`);
    const r = stop(sb, sid);
    assert.strictEqual(r.status, 0);
    assert.strictEqual(decision(r), null, 'the gate never decides');
    assert.ok(prompts(r) >= 1, 'one landing prompt on stderr');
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

// Early return: a stop with no pending fire and no landing skill has nothing
// to say, so it must not start any external process. A PATH of shims that
// record their own name makes that observable: on the old code the gate still
// spawned `findmnt` (live-dir probe) and `git` (manual handoff route).
test('early return: no pending fire and no landing skill starts no external process', () => {
  const sb = sandbox();
  try {
    const sid = 'early-return';
    writeState(sb, sid, { calls: 2, lastContext: 1000 });
    const bin = path.join(sb.work, 'bin');
    const seen = path.join(sb.work, 'spawned.txt');
    fs.mkdirSync(bin);
    for (const name of ['findmnt', 'git', 'fleet']) {
      fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nprintf '%s\\n' '${name}' >> '${seen}'\nexit 1\n`);
      fs.chmodSync(path.join(bin, name), 0o755);
    }
    const r = stop(sb, sid, { PATH: bin });
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(decision(r), null, 'the gate never decides');
    assert.strictEqual((r.stdout || '').trim(), '');
    assert.strictEqual(spool(sb).length, 0);
    assert.strictEqual(fs.existsSync(seen), false, `no external process may start, saw: ${fs.existsSync(seen) ? fs.readFileSync(seen, 'utf8') : ''}`);
  } finally { rm(sb); }
});

test('4. prompted once, still bad, second Stop is silent and spools stable fields', () => {
  const sb = sandbox();
  try {
    const sid = 'twice';
    fs.writeFileSync(path.join(sb.work, 'NOTES.md'), 'uncommitted\n');
    spawnSync('git', ['init', '-q'], { cwd: sb.work });
    writeState(sb, sid, { calls: 1, skillLanding: ['handoff'] });
    writeHandoff(sb, sid, `# h\n\n## 模型段\n### landing\n- NOTES.md@${SHA}\n`);
    const first = stop(sb, sid);
    assert.ok(prompts(first) >= 1, 'one landing prompt on stderr');
    assert.strictEqual(decision(first), null, 'the gate never decides');
    assert.strictEqual(spool(sb).length, 0);
    const second = stop(sb, sid, {}, { stop_hook_active: true });
    assert.strictEqual(second.status, 0);
    assert.strictEqual(decision(second), null);
    assert.strictEqual(prompts(second), 0, 'the same session is never prompted twice');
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

test('landing none allows; drop without reason prompts once, never blocks', () => {
  const sb = sandbox();
  try {
    const sid = 'none-ok';
    writeState(sb, sid, { calls: 1, skillLanding: ['dev-flow'] });
    writeHandoff(sb, sid, '# h\n\n## 模型段\n### landing\n- none\n');
    const ok = stop(sb, sid);
    assert.strictEqual(ok.status, 0);
    assert.strictEqual(decision(ok), null);
    assert.strictEqual(prompts(ok), 0, 'a valid landing prompts nothing');
    const sidD = 'drop-empty';
    writeState(sb, sidD, { calls: 1, skillLanding: ['learn'] });
    writeHandoff(sb, sidD, '# h\n\n## 模型段\n### landing\n- drop:\n');
    const bad = stop(sb, sidD);
    assert.strictEqual(bad.status, 0);
    assert.strictEqual(decision(bad), null, 'the gate never decides');
    assert.ok(prompts(bad) >= 1, 'an invalid landing prompts once');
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
    assert.strictEqual(decision(r), null, 'the gate never decides');
    assert.ok(prompts(r) >= 1, 'a failing git check still prompts once');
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
    assert.strictEqual(decision(r), null, 'the gate never decides');
    assert.ok(prompts(r) >= 1, 'an older session handoff does not mask the store: prompt once');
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
  fs.writeFileSync(stub, `#!/bin/sh\ncase "$1" in\n  seat) echo "$*" >> "${calls}"; [ "$2" = clear ] && echo "seat_clear seat=$3 result=ok" ;;\nesac\nexit 0\n`, { mode: 0o755 });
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

test('auto restart: landed + enabled sends pause + clear + resume, a second landing within 10 min sends none', () => {
  const t = restartSandbox();
  try {
    t.state('s1');
    const r = stop(t.sb, 's1', t.env);
    assert.strictEqual(r.status, 0);
    assert.strictEqual(decision(r), null, r.stdout);
    const fp = path.join(t.sb.stateDir, 'fingerprint-s1.json');
    // The handoff-level finally ALWAYS resumes in the same trip (PM 缺陷 01M9W0JH0N): pause + clear +
    // resume, and the pause names the seat and the pause's owner (seatControl's argv, both verbs).
    assert.deepStrictEqual(t.argv(), [`seat pause ${t.seat} --reason handoff-clear --max-min 10 --owner handoff-clear`, `seat clear cookys/testhost/${t.seat} --reason autopilot handoff-landed t2 fp=${fp}`, `seat resume ${t.seat} --owner handoff-clear`]);
    assert.ok(!t.argv()[1].includes('--wait'));
    const st = JSON.parse(fs.readFileSync(path.join(t.sb.stateDir, 's1.json'), 'utf8'));
    assert.strictEqual(st.autoRestart.outcome, 'requested');
    t.state('s2');
    stop(t.sb, 's2', t.env);
    assert.strictEqual(t.argv().length, 3);
  } finally { rm(t.sb); }
});

test('compacted fire: lastContext below thr after compaction still lands and clears', () => {
  const t = restartSandbox();
  try {
    writeState(t.sb, 'compacted', { calls: 1, lastContext: 30000, landFire: { t2: { at: 1000, thr: 150000, blocks: 0, done: false } } });
    const r = stop(t.sb, 'compacted', t.env);
    assert.strictEqual(r.status, 0);
    assert.ok(t.argv().some((l) => /^seat clear /.test(l)), `compacted fire must clear, got ${JSON.stringify(t.argv())}`);
    const st = JSON.parse(fs.readFileSync(path.join(t.sb.stateDir, 'compacted.json'), 'utf8'));
    assert.strictEqual(st.autoRestart.outcome, 'requested');
    assert.strictEqual(st.landFire.t2.done, true, 'fire closed only by the landed clear, not deleted by usage');
  } finally { rm(t.sb); }
});

test('compacted fire with running background work still defers, not clears', () => {
  const t = restartSandbox();
  try {
    writeState(t.sb, 'compacted-bg', { calls: 1, lastContext: 30000, landFire: { t2: { at: 1000, thr: 150000, blocks: 0, done: false } } });
    const r = stop(t.sb, 'compacted-bg', t.env, { background_tasks: [{ id: 'bg', type: 'shell', status: 'running' }] });
    assert.strictEqual(r.status, 0);
    assert.strictEqual(t.argv().length, 0, 'background work holds the clear');
    const st = JSON.parse(fs.readFileSync(path.join(t.sb.stateDir, 'compacted-bg.json'), 'utf8'));
    assert.strictEqual(st.autoRestart.outcome, 'deferred');
    assert.strictEqual(st.autoRestart.reason, 'background-work');
    assert.notStrictEqual(st.landFire.t2.done, true, 'deferred fire stays open');
    assert.match(fs.readFileSync(path.join(t.sb.clearLogDir, 'auto-restart.log'), 'utf8'), /compacted-bg skipped: background-work/);
  } finally { rm(t.sb); }
});

test('auto restart: disabled and excluded member send nothing', () => {
  const done = (t) => JSON.parse(fs.readFileSync(path.join(t.sb.stateDir, 's1.json'), 'utf8')).landFire.t2.done;
  const off = restartSandbox({ enabled: false });
  try { off.state('s1'); stop(off.sb, 's1', off.env); assert.strictEqual(off.argv().length, 0); assert.strictEqual(done(off), true); } finally { rm(off.sb); }
  const ex = restartSandbox({ exclude: ['worker--claude'] });
  try { ex.state('s1'); stop(ex.sb, 's1', ex.env); assert.strictEqual(ex.argv().length, 0); assert.strictEqual(done(ex), true); } finally { rm(ex.sb); }
});

test('auto restart: skipped decisions are logged once per session and reason', () => {
  for (const [opts, reason] of [[{ enabled: false }, 'disabled'], [{ exclude: ['worker--claude'] }, 'excluded']]) {
    const t = restartSandbox(opts);
    try {
      for (let i = 0; i < 2; i++) { t.state('s1'); stop(t.sb, 's1', t.env); }
      const log = fs.readFileSync(path.join(t.sb.clearLogDir, 'auto-restart.log'), 'utf8');
      assert.strictEqual(log.split('\n').filter((line) => line.includes(`s1 skipped: ${reason}`)).length, 1);
    } finally { rm(t.sb); }
  }
  const t = restartSandbox({ valid: false });
  try {
    t.state('missing');
    stop(t.sb, 'missing', t.env);
    stop(t.sb, 'missing', t.env);
    const log = fs.readFileSync(path.join(t.sb.clearLogDir, 'auto-restart.log'), 'utf8');
    assert.strictEqual(log.split('\n').filter((line) => line.includes('missing skipped: not-landed')).length, 1);
  } finally { rm(t.sb); }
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
    // The stub fails EVERY verb (exit 1): the clear is not accepted, so the trip also resumes (the seatControl
    // retry fires because the stub fails the resume too), lifting any pause whose outcome is unknown.
    stop(t.sb, 's1', t.env);
    assert.deepStrictEqual(t.argv().map(a => a.split(' ')[1]), ['pause', 'clear', 'resume', 'resume']);
    const st2 = JSON.parse(fs.readFileSync(path.join(t.sb.stateDir, 's1.json'), 'utf8'));
    assert.strictEqual(st2.autoRestart.outcome, 'skip-backoff');
    assert.notStrictEqual(st2.landFire.t2.done, true);
    const fail = path.join(t.sb.stateDir, 'autorestart-worker--claude.fail');
    const old = (Date.now() - 2 * 60 * 1000) / 1000;
    fs.utimesSync(fail, old, old);
    stop(t.sb, 's1', t.env);
    // Retry trip: pause + clear again, then the resume pair (the stub still fails every verb).
    assert.strictEqual(t.argv().length, 8);
  } finally { rm(t.sb); }
});

test('auto restart: repeated failures are bounded and diagnosed', () => {
  const t = restartSandbox();
  const stub = path.join(t.sb.work, 'fleet');
  fs.writeFileSync(stub, '#!/bin/sh\necho "$*" >> ' + JSON.stringify(path.join(t.sb.work, 'calls.log')) + '\necho broken >&2\nexit 7\n', { mode: 0o755 });
  try {
    t.state('s1');
    const fail = path.join(t.sb.stateDir, 'autorestart-worker--claude.fail');
    stop(t.sb, 's1', t.env);
    stop(t.sb, 's1', t.env);
    stop(t.sb, 's1', t.env);
    for (let i = 0; i < 2; i++) {
      const old = (Date.now() - 31 * 60 * 1000) / 1000;
      fs.utimesSync(fail, old, old);
      stop(t.sb, 's1', t.env);
    }
    const old = (Date.now() - 31 * 60 * 1000) / 1000;
    fs.utimesSync(fail, old, old);
    stop(t.sb, 's1', t.env);
    const log = fs.readFileSync(path.join(t.sb.clearLogDir, 'auto-restart.log'), 'utf8');
    // The stub fails every verb: the clear is never accepted, so each trip is pause + clear + resume pair
    // (the resume fails too and seatControl retries once) — 4 lines per trip. Trips that spawn: the first
    // Stop, the two post-backoff retries (the third failure gives up; the next Stop is skip-gave-up): 3×4=12.
    assert.strictEqual(t.argv().length, 12);
    assert.strictEqual((log.match(/s1 skip-backoff:/g) || []).length, 1);
    assert.match(log, /s1 gave-up:/);
    assert.match(log, /s1 failed:.*(?:rc[=: ]+7).*broken/);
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
    assert.strictEqual(decision(busy), null);
    assert.strictEqual(prompts(busy), 0, 'in flight: no prompt');
    fs.writeFileSync(bg, '[]');
    const quiet = stop(sb, sid, isolated);
    assert.strictEqual(quiet.status, 0);
    assert.strictEqual(decision(quiet), null, 'the gate never decides');
    assert.ok(prompts(quiet) >= 1, 'quiet: one prompt on stderr');
    assert.match(quiet.stderr, /handoff/);
  } finally { rm(sb); }
});

test('auto restart negative control: note missing (no give-up path) prompts once and sends nothing', () => {
  const t = restartSandbox({ valid: false });
  try {
    t.state('s1');
    writeState(t.sb, 's1', { calls: 1, lastContext: 200000, landFire: { t2: { at: 1000, thr: 150000, blocks: 3 } } });
    const r = stop(t.sb, 's1', t.env);
    assert.strictEqual(r.status, 0);
    assert.strictEqual(decision(r), null); // a prompt hook never decides and never gives up
    assert.ok(prompts(r) >= 1, 'one prompt on stderr');
    const st = JSON.parse(fs.readFileSync(path.join(t.sb.stateDir, 's1.json'), 'utf8'));
    assert.strictEqual(st.landAudit, undefined, 'the give-up path is gone: no landAudit line');
    assert.strictEqual(t.argv().length, 0);
  } finally { rm(t.sb); }
});

// ---- deferred clear (in-presence / background deferral) ----

const RID2 = '01M9JRP5TH85W6NATP2DBSAT2N';

// A landed seat plus a rolling prompt file, so deferClear can see the human speaking right now.
// The courier is stubbed per case; `calls` records one line per `seat` invocation.
function deferSandbox({ maxS = 600, idleS = 120, promptAgeMs = 0 } = {}) {
  const sb = sandbox();
  const calls = path.join(sb.work, 'calls.log');
  const stub = path.join(sb.work, 'fleet');
  fs.writeFileSync(stub, '#!/bin/sh\ncase "$1" in\n  seat) echo "$*" >> ' + JSON.stringify(calls) + '; [ "$2" = clear ] && echo "seat_clear seat=$3 result=ok" ;;\nesac\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(sb.configFile, JSON.stringify({
    context_budget: { t1: 100000, t2: 150000, step: 50000, auto_restart: true, defer_max_s: maxS, defer_idle_s: idleS },
  }));
  const seat = 'worker--claude';
  const env = { FLEET_ADDRESS: `cookys/testhost/${seat}`, AUTOPILOT_HANDOFF_ROOT: path.join(sb.work, 'hroot'), FLEET_BIN: stub };
  const good = { intent: '把自動換 session 做完並驗證', next_steps: [{ kind: 'act', text: '跑測試', ref: RID2 }], decisions: [{ text: '用 fresh', ref: RID2 }], traps: ['x'], open_questions: ['y'], landing: ['none'] };
  const wrote = spawnSync(process.execPath, [NOTE_JS, '--seat', seat, '--role', 'worker', '--trigger', 'stop', '--cwd', sb.work],
    { env: { ...sb.env, ...env }, encoding: 'utf8', input: JSON.stringify(good) });
  assert.strictEqual(wrote.status, 0, wrote.stderr);
  // The human spoke promptAgeMs ago: deferDecision sees them present while now - promptAge < idleS * 1000.
  fs.mkdirSync(path.join(sb.home, '.autopilot', 'rolling'), { recursive: true });
  fs.writeFileSync(path.join(sb.home, '.autopilot', 'rolling', `${seat}.jsonl`), `${JSON.stringify({ text: '繼續', ts: Date.now() - promptAgeMs })}\n`);
  const argv = () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean) : []);
  const writeNote = () => spawnSync(process.execPath, [NOTE_JS, '--seat', seat, '--role', 'worker', '--trigger', 'stop', '--cwd', sb.work],
    { env: { ...sb.env, ...env }, encoding: 'utf8', input: JSON.stringify({ ...good, traps: ['again'] }) });
  // The fleet board shows one ticket in a typed wait: "in flight" for the soft tier.
  const waitingOn = () => fs.writeFileSync(stub, '#!/bin/sh\ncase "$1" in\n  seat) echo "$*" >> ' + JSON.stringify(calls) + '; [ "$2" = clear ] && echo "seat_clear seat=$3 result=ok" ;;\n  tasks) echo \'[{"task_id":"' + RID2 + '","waiting_on":{"kind":"person"}}]\' ;;\nesac\nexit 0\n', { mode: 0o755 });
  const state = (sid, extra) => writeState(sb, sid, { calls: 1, lastContext: 200000, landFire: { t2: { at: 1000, thr: 150000, blocks: 0 } }, ...extra });
  const read = (sid) => JSON.parse(fs.readFileSync(path.join(sb.stateDir, `${sid}.json`), 'utf8'));
  const stopAt = (sid, extraEnv, payload) => stop(sb, sid, { ...env, ...extraEnv }, payload);
  return { sb, env, state, read, argv, stopAt, seat, writeNote, waitingOn };
}

test('deferred clear logs disabled when auto restart is turned off', () => {
  const t = deferSandbox({ promptAgeMs: 5000, idleS: 1 });
  try {
    const sid = 'defer-disabled';
    t.state(sid, { clearDefer: { since: Date.now() - 5000, tier: 't2' } });
    const stateFile = path.join(t.sb.stateDir, `${sid}.json`);
    const r = spawnSync(process.execPath, [path.join(__dirname, 'lib/deferred-clear.js'), stateFile, sid, 't2', t.sb.stateDir],
      { env: { ...t.sb.env, ...t.env, AUTOPILOT_AUTO_RESTART: '0' }, timeout: 8000 });
    assert.strictEqual(r.status, 0);
    assert.match(fs.readFileSync(path.join(t.sb.clearLogDir, 'auto-restart.log'), 'utf8'), /defer-disabled skipped: disabled/);
  } finally { rm(t.sb); }
});

test('deferred clear retries a gave-up session after a newer handoff', () => {
  const t = deferSandbox();
  try {
    const sid = 'defer-new-handoff';
    fs.writeFileSync(path.join(t.sb.stateDir, `current-session-${t.seat}.json`), JSON.stringify({ sid, at: Date.now() }));
    t.state(sid);
    fs.writeFileSync(path.join(t.sb.stateDir, `autorestart-failure-${sid}.json`), JSON.stringify({ sid, count: 3, gaveUp: Date.now() - 60000 }));
    assert.strictEqual(t.stopAt(sid).status, 0);
    const st = t.read(sid);
    assert.ok(st.clearDefer.handoffAt > Date.now() - 60000, 'deferral saves the newer handoff timestamp');
    process.kill(st.clearDefer.pid);
    st.clearDefer.pid = null;
    st.clearDefer.since = Date.now() - 700000;
    fs.writeFileSync(path.join(t.sb.stateDir, `${sid}.json`), JSON.stringify(st));
    const r = spawnSync(process.execPath, [path.join(__dirname, 'lib/deferred-clear.js'), path.join(t.sb.stateDir, `${sid}.json`), sid, 't2', t.sb.stateDir],
      { env: { ...t.sb.env, ...t.env }, timeout: 8000 });
    assert.strictEqual(r.status, 0);
    assert.strictEqual(t.argv().length, 3); // pause + clear + the handoff-level finally resume
    assert.strictEqual(t.read(sid).autoRestart.outcome, 'requested');
  } finally { rm(t.sb); }
});

test('fail-open after the restart decision spools exactly one line', () => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) return; // chmod is not a barrier for root
  const t = deferSandbox();
  try {
    t.state('bg-spool');
    // The restart branch records its decision and only afterwards writes stateFile back (the courier
    // outcome line). A read-only state file is still readable, so the gate reaches that branch, and the
    // write throws: the exception lands after restartLog(...) already recorded the decision.
    const stateFile = path.join(t.sb.stateDir, 'bg-spool.json');
    fs.chmodSync(stateFile, 0o444);
    try {
      const r = t.stopAt('bg-spool');
      assert.strictEqual(r.status, 0, 'fail-open never blocks the stop');
      assert.notStrictEqual(decision(r), 'block');
    } finally { fs.chmodSync(stateFile, 0o644); }
    const rows = spool(t.sb);
    const restart = rows.filter((row) => /^auto-restart\b/.test(row.item));
    const failOpen = rows.filter((row) => row.item === 'fail-open:exception');
    // One event, one line: the fail-open item or the restart audit, never both.
    assert.strictEqual(restart.length + failOpen.length, 1, `expected exactly one line, got ${JSON.stringify(rows.map((x) => x.item))}`);
    assert.strictEqual(failOpen.length, 1, 'the state write threw, so the fail-open line is the one that lands');
  } finally { rm(t.sb); }
});

test('deferClear retries a timed-out background clear instead of restarting the max window', () => {
  const t = deferSandbox({ maxS: 600 });
  try {
    const sid = 'bg-retry';
    const bg = [{ id: 'bg-1', status: 'running' }];
    // A background clear was forced (background-timeout) but the courier call failed: the fire stays open,
    // clearDefer is gone, and clearDeferLast remembers when the background wait started. That wait is
    // 240 s into a 600 s window, so the retry must still see 360 s left — not a fresh 600 s.
    const bgSince = Date.now() - 240_000;
    t.state(sid, {
      landFire: { t2: { at: 1000, thr: 150000, blocks: 0 } },
      clearDeferLast: { since: bgSince, fireAt: 1000, tier: 't2', backgroundSince: bgSince, forcedBy: 'background-timeout', forcedAt: Date.now() },
    });
    const r = t.stopAt(sid, undefined, { background_tasks: bg });
    assert.strictEqual(r.status, 0);
    const st = t.read(sid);
    // The clock continues from clearDeferLast.backgroundSince. Resetting bgSince to Date.now() would defer
    // for another full maxS window instead of retrying the clear that already timed out.
    assert.ok(st.clearDefer, 'the still-open background window defers the clear again');
    assert.strictEqual(st.clearDefer.backgroundSince, bgSince, 'bgSince continues from clearDeferLast, not Date.now()');
  } finally { rm(t.sb); }
});

test('deferClear drops a stale background snapshot when it defers for human input', () => {
  const t = deferSandbox({ maxS: 600, idleS: 120 });
  try {
    const sid = 'bg-stale';
    // An earlier Stop deferred on background work; that work has since finished. This Stop has no
    // background_tasks, so the deferral is for recent human input and must not keep the old snapshot.
    t.state(sid, {
      clearDefer: {
        since: Date.now(), fireAt: 1000, tier: 't2', pid: null, startedAt: Date.now(),
        hbFile: path.join(t.sb.stateDir, `${sid}.json.defer-hb`),
        backgroundSince: Date.now() - 1000, backgroundPayload: { background_tasks: [{ id: 'bg-done', status: 'running' }] },
      },
    });
    const r = t.stopAt(sid);
    assert.strictEqual(r.status, 0);
    const st = t.read(sid);
    assert.ok(st.clearDefer, 'the human is present, so the clear defers');
    // deferred-clear.js reads backgroundPayload to decide busy: a stale snapshot keeps it deferring for
    // background_work until defer_max_s instead of firing on human idle.
    assert.strictEqual(Object.hasOwn(st.clearDefer, 'backgroundPayload'), false, 'the stale payload is gone');
    assert.strictEqual(Object.hasOwn(st.clearDefer, 'backgroundSince'), false, 'the stale backgroundSince is gone');
  } finally { rm(t.sb); }
});


test('background work after an idle clear failure starts a new window and eventually forces a retry', () => {
  const t = deferSandbox({ maxS: 1, idleS: 1, promptAgeMs: 5000 });
  try {
    const sid = 'bg-idle-retry';
    const old = Date.now() - 5000;
    const bg = { background_tasks: [{ id: 'bg-new', status: 'running' }] };
    fs.writeFileSync(path.join(t.sb.work, 'fleet'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    t.state(sid, { clearDefer: { since: Date.now(), fireAt: 1000, tier: 't2', backgroundSince: old, backgroundPayload: bg } });
    t.stopAt(sid);
    let st = t.read(sid);
    assert.strictEqual(st.autoRestart.outcome, 'failed');
    assert.strictEqual(st.clearDeferLast.forcedBy, 'idle');
    assert.strictEqual(Object.hasOwn(st.clearDeferLast, 'backgroundSince'), false);
    t.stopAt(sid, undefined, bg);
    st = t.read(sid);
    assert.ok(st.clearDefer, 'new background work gets a new window');
    // Simulate a missing active deferral while the prior open-fire record carries an expired clock.
    delete st.clearDefer;
    st.clearDeferLast.backgroundSince = Date.now() - 5000;
    fs.writeFileSync(path.join(t.sb.stateDir, `${sid}.json`), JSON.stringify(st));
    t.stopAt(sid, undefined, bg);
    st = t.read(sid);
    assert.strictEqual(st.clearDeferLast.forcedBy, 'background-timeout');
    assert.notStrictEqual(st.autoRestart.outcome, 'deferred');
    t.stopAt(sid, undefined, bg);
    assert.notStrictEqual(t.read(sid).autoRestart.outcome, 'deferred');
  } finally { rm(t.sb); }
});

test('a closed fire timeout cannot force background work when deferral fails open', () => {
  const t = deferSandbox();
  try {
    const sid = 'bg-closed-fire';
    t.state(sid, {
      landFire: { t1: { at: 1000, done: true }, t2: { at: 1000, blocks: 0 } },
      clearDeferLast: { since: 1000, fireAt: 1000, tier: 't1', forcedBy: 'background-timeout', forcedAt: Date.now() },
    });
    fs.mkdirSync(path.join(t.sb.stateDir, `${sid}.json.defer-hb`));
    const r = t.stopAt(sid, undefined, { background_tasks: [{ id: 'bg', status: 'running' }] });
    assert.strictEqual(r.status, 0);
    assert.strictEqual(t.argv().length, 0, 'closed fire timeout must not force the courier');
    assert.strictEqual(t.read(sid).autoRestart.outcome, 'deferred');
  } finally { rm(t.sb); }
});

test('a running background shell or subagent holds the landed clear, with no time limit', () => {
  for (const type of ['shell', 'bash', 'subagent']) {
    const t = deferSandbox({ promptAgeMs: 5000, idleS: 1, maxS: 600 });
    try {
      const rows = [{ id: 'w1', type, status: 'running', description: `做 ${type} 的事` }];
      const old = Date.now() - 700000;
      t.state('bg-holds', { clearDefer: { since: old, fireAt: 1000, tier: 't2', backgroundSince: old, backgroundPayload: { background_tasks: rows } } });
      t.stopAt('bg-holds', undefined, { background_tasks: rows });
      assert.strictEqual(t.argv().length, 0, `${type}: held past defer_max_s`);
      assert.strictEqual(t.read('bg-holds').autoRestart.reason, 'background-work');
      t.stopAt('bg-holds', undefined, { background_tasks: [{ ...rows[0], status: 'completed' }] });
      assert.ok(t.argv().some((l) => /^seat clear /.test(l)), `${type}: clears once it is done`);
    } finally { rm(t.sb); }
  }
});

test('the handoff read after a clear carries the running background list, full and compact', () => {
  const t = deferSandbox({ promptAgeMs: 5000, idleS: 1 });
  try {
    const { backgroundJsonItems } = require('./lib/seat-auto-restart.js');
    const items = backgroundJsonItems({ background_tasks: [
      { id: 'bsh1', type: 'shell', status: 'running', description: '跑整套測試' },
      { id: 'ag1', type: 'subagent', status: 'running', description: '盤點 hook' },
      { id: 'old', type: 'shell', status: 'completed', description: '已結束的那件' },
    ] });
    require('../scripts/lib/handoff-store.js').writeBackgroundJson(t.seat, t.env.FLEET_ADDRESS, { sessionId: 'bg-readback', items }, { ...t.sb.env, ...t.env });
    const hread = require('../scripts/lib/handoff-read.js');
    const env = { ...t.sb.env, ...t.env };
    const full = hread.readHandoff({ seat: t.seat, address: t.env.FLEET_ADDRESS, source: 'clear', env }).text;
    for (const want of ['bsh1', '跑整套測試', 'ag1', 'subagent', '盤點 hook']) assert.ok(full.includes(want), `full block misses ${want}:\n${full}`);
    assert.ok(!full.includes('已結束的那件'), 'a finished row is not listed');
    const later = hread.readHandoff({ seat: t.seat, address: t.env.FLEET_ADDRESS, source: 'clear', env, now: Date.now() + 2 * 3600 * 1000 }).text;
    assert.ok(!later.includes('bsh1'), 'a list from an hour-old clear is not shown');
    const rows = Array.from({ length: 60 }, (_, i) => `01M9JRP5TH85W6NATP2DBSAT${String(i).padStart(2, '0')} running ${'x'.repeat(60)}`).join('\n');
    const built = require('./lib/pm-resume.js').buildResumeParts({ source: 'clear', session_id: 's-new' },
      { env, runner: (a) => (a[0] === 'pm' ? { status: 0, stdout: rows, stderr: '' } : { status: 0, stdout: '', stderr: '' }) });
    const compact = built.parts[0].pack(2400, built.parts).handoff;
    for (const want of ['bsh1', '跑整套測試', 'ag1']) assert.ok(compact.includes(want), `compact block misses ${want}:\n${compact}`);
  } finally { rm(t.sb); }
});

test('a later clear with nothing running removes the old background list', () => {
  const t = deferSandbox({ promptAgeMs: 5000, idleS: 1 });
  try {
    const file = path.join(t.sb.work, 'hroot', t.seat, 'BACKGROUND.json');
    fs.writeFileSync(file, JSON.stringify({ at: Date.now(), rows: [{ id: 'gone', type: 'shell', description: 'x' }] }));
    t.state('bg-none');
    t.stopAt('bg-none', undefined, { background_tasks: [] });
    assert.strictEqual(fs.existsSync(file), false);
  } finally { rm(t.sb); }
});

test('the list survives a deferral for human typing and reaches the handoff when the worker clears', () => {
  const t = deferSandbox({ maxS: 600, idleS: 120 });
  try {
    const sid = 'bg-typing';
    fs.writeFileSync(path.join(t.sb.stateDir, `current-session-${t.seat}.json`), JSON.stringify({ sid, at: Date.now() }));
    t.state(sid);
    t.stopAt(sid, undefined, { background_tasks: [{ id: 'sh9', type: 'monitor', status: 'running', description: '長指令' }] });
    assert.strictEqual(t.argv().length, 0, 'the human is typing: no clear yet');
    const file = path.join(t.sb.stateDir, `${sid}.json`);
    const st = t.read(sid);
    process.kill(st.clearDefer.pid);
    st.clearDefer.pid = null;
    st.clearDefer.since = Date.now() - 700000;
    st.clearDefer.backgroundSince = Date.now() - 700000;
    fs.writeFileSync(file, JSON.stringify(st));
    spawnSync(process.execPath, [path.join(__dirname, 'lib/deferred-clear.js'), file, sid, 't2', t.sb.stateDir], { env: { ...t.sb.env, ...t.env }, timeout: 8000 });
    assert.ok(t.argv().some((l) => /^seat clear /.test(l)));
    const list = JSON.parse(fs.readFileSync(path.join(t.sb.work, 'hroot', t.seat, 'BACKGROUND.json'), 'utf8'));
    assert.deepStrictEqual(list.rows.map((r) => r.id), ['sh9']);
  } finally { rm(t.sb); }
});

test('an unrecognised background type still defers, and so does a restart action', () => {
  for (const [row, extra] of [[{ id: 'm1', type: 'monitor', status: 'running' }, {}], [{ id: 'sh1', type: 'shell', status: 'running' }, { auto_action: 'restart' }]]) {
    const t = deferSandbox({ promptAgeMs: 5000, idleS: 1 });
    try {
      const c = JSON.parse(fs.readFileSync(t.sb.configFile, 'utf8'));
      Object.assign(c.context_budget, extra);
      fs.writeFileSync(t.sb.configFile, JSON.stringify(c));
      t.state('bg-held');
      t.stopAt('bg-held', undefined, { background_tasks: [row] });
      assert.strictEqual(t.argv().length, 0, JSON.stringify(row));
      assert.strictEqual(t.read('bg-held').autoRestart.reason, 'background-work');
    } finally { rm(t.sb); }
  }
});

test('no handoff note: background work never causes a clear', () => {
  const t = restartSandbox({ valid: false });
  try {
    t.state('s1');
    stop(t.sb, 's1', t.env, { background_tasks: [{ id: 'sh1', type: 'shell', status: 'running' }] });
    assert.strictEqual(t.argv().length, 0);
  } finally { rm(t.sb); }
});

const softFire = (at) => ({ lastContext: 210000, landFire: { soft: { at, thr: 200000, blocks: 0, done: false } } });

test('soft tier with a waiting_on ticket: a written handoff is cleared', () => {
  const t = deferSandbox({ promptAgeMs: 5000, idleS: 1 });
  try {
    t.waitingOn();
    t.state('soft-wait', softFire(1000));
    t.stopAt('soft-wait', undefined, { background_tasks: [] });
    assert.ok(t.argv().some((l) => /^seat clear /.test(l)), JSON.stringify(t.argv()));
    assert.strictEqual(t.read('soft-wait').autoRestart.outcome, 'requested');
  } finally { rm(t.sb); }
});

test('soft tier with a waiting_on ticket and no handoff for this fire: no prompt, no clear', () => {
  const t = deferSandbox({ promptAgeMs: 5000, idleS: 1 });
  try {
    t.waitingOn();
    t.state('soft-unwritten', softFire(Date.now() + 100000));
    const r = t.stopAt('soft-unwritten');
    assert.strictEqual(prompts(r), 0);
    assert.strictEqual(t.argv().length, 0);
    assert.strictEqual(t.read('soft-unwritten').landFire.soft.done, false);
    assert.match(fs.readFileSync(path.join(t.sb.clearLogDir, 'auto-restart.log'), 'utf8'), /skipped: in-flight/);
  } finally { rm(t.sb); }
});

test('soft tier with a waiting_on ticket and a written handoff: an unknown background type still defers', () => {
  const t = deferSandbox({ promptAgeMs: 5000, idleS: 1 });
  try {
    t.waitingOn();
    t.state('soft-unknown', softFire(1000));
    t.stopAt('soft-unknown', undefined, { background_tasks: [{ id: 'm1', type: 'monitor', status: 'running' }] });
    assert.strictEqual(t.argv().length, 0);
    assert.strictEqual(t.read('soft-unknown').autoRestart.reason, 'background-work');
  } finally { rm(t.sb); }
});

test('the 260k hard prompt under the seat T2 records 260000 and reaches the clear', () => {
  const t = deferSandbox({ promptAgeMs: 5000, idleS: 1 });
  try {
    t.waitingOn();
    const sid = 'hard-under-t2';
    fs.mkdirSync(path.join(t.sb.live, 'context'), { recursive: true });
    fs.writeFileSync(path.join(t.sb.live, 'context', `${sid}.json`), JSON.stringify({
      schema_version: 1, session_id: sid, agent_id: null, written_at: new Date().toISOString(),
      context_window: { context_window_size: 1_000_000, total_input_tokens: 265_000 },
    }));
    const transcript = path.join(t.sb.work, 't.jsonl');
    fs.writeFileSync(transcript, `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', usage: { input_tokens: 1000, cache_read_input_tokens: 264000, cache_creation_input_tokens: 0, output_tokens: 10 } } })}\n`);
    const b = spawnSync(process.execPath, [BUDGET], { input: JSON.stringify({ session_id: sid, transcript_path: transcript, cwd: t.sb.work }), encoding: 'utf8', timeout: 8000,
      env: { ...t.sb.env, ...t.env, AUTOPILOT_CONTEXT_BUDGET_T2: '300000', AUTOPILOT_CONTEXT_BUDGET_T3: '990000' } });
    assert.match(b.stderr, /threshold 260k/, b.stderr);
    assert.strictEqual(t.read(sid).landFire.soft.thr, 260000);
    t.stopAt(sid);
    assert.strictEqual(t.argv().length, 0, 'the handoff on file is older than the fire');
    // The note writer checks ids against the live board; give it the plain stub, then put the waiting ticket back.
    fs.writeFileSync(t.env.FLEET_BIN, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const w = t.writeNote();
    assert.strictEqual(w.status, 0, w.stderr);
    t.waitingOn();
    t.stopAt(sid);
    assert.ok(t.argv().some((l) => /^seat clear .*handoff-landed soft/.test(l)), JSON.stringify(t.argv()));
  } finally { rm(t.sb); }
});

const clears = (t) => t.argv().filter((l) => /^seat clear /.test(l)).length;
const stampFile = (t) => path.join(t.sb.stateDir, `autorestart-${t.seat}.stamp`);
const ageFile = (file, ms) => { const at = (Date.now() - ms) / 1000; fs.utimesSync(file, at, at); };

test('a clear held by the cooldown stays pending and goes out at the next Stop after it', () => {
  const t = deferSandbox({ promptAgeMs: 5000, idleS: 1 });
  try {
    t.state('cool');
    fs.writeFileSync(stampFile(t), String(Date.now()));
    t.stopAt('cool');
    assert.strictEqual(clears(t), 0);
    assert.strictEqual(t.read('cool').autoRestart.outcome, 'skip-cooldown');
    assert.notStrictEqual(t.read('cool').landFire.t2.done, true);
    ageFile(stampFile(t), 11 * 60 * 1000);
    t.stopAt('cool');
    assert.strictEqual(clears(t), 1);
  } finally { rm(t.sb); }
});

test('no second clear is sent while the cooldown runs', () => {
  const t = deferSandbox({ promptAgeMs: 5000, idleS: 1 });
  try {
    t.state('once');
    t.stopAt('once');
    t.stopAt('once');
    t.stopAt('once', undefined, { stop_hook_active: true });
    assert.strictEqual(clears(t), 1);
  } finally { rm(t.sb); }
});

// The real CLI prints `seat_clear seat=<addr> result=<r>`; exit 0 for ok and skipped:*, 10 failed, 2 refused.
function courierAnswers(t, result, rc = 0) {
  const calls = path.join(t.sb.work, 'calls.log');
  const say = result === 'timeout' ? 'sleep 6' : `echo "seat_clear seat=x result=${result} op=01OP"; exit ${rc}`;
  fs.writeFileSync(t.env.FLEET_BIN, `#!/bin/sh\n[ "$1" = seat ] || exit 0\necho "$*" >> ${JSON.stringify(calls)}\n[ "$2" = clear ] || exit 0\n${say}\n`, { mode: 0o755 });
}
// A cooldown later: the accept / reply stamp and the recorded unknown reply both age.
function cooldownPasses(t, sid) {
  const file = path.join(t.sb.stateDir, `${sid}.json`);
  const st = t.read(sid);
  if (st.clearUnknown) st.clearUnknown.at -= 11 * 60 * 1000;
  fs.writeFileSync(file, JSON.stringify(st));
  if (fs.existsSync(stampFile(t))) ageFile(stampFile(t), 11 * 60 * 1000);
}

test('courier ok: the fire is closed and never sent again', () => {
  const t = deferSandbox({ promptAgeMs: 5000, idleS: 1 });
  try {
    courierAnswers(t, 'ok');
    t.state('ok');
    t.stopAt('ok');
    assert.strictEqual(t.read('ok').landFire.t2.done, true);
    cooldownPasses(t, 'ok');
    t.stopAt('ok');
    assert.strictEqual(clears(t), 1);
  } finally { rm(t.sb); }
});

test('courier skipped:*: nothing was sent, so it stays pending and goes again after the cooldown', () => {
  for (const result of ['refused:skipped:menu_open:unknown_menu', 'refused:skipped:draft', 'skipped:clear_not_allowlisted']) {
    const t = deferSandbox({ promptAgeMs: 5000, idleS: 1 });
    try {
      courierAnswers(t, result, result.startsWith('refused:') ? 2 : 0);
      t.state('skip');
      t.stopAt('skip');
      t.stopAt('skip');
      assert.strictEqual(clears(t), 1, `${result}: not before the cooldown`);
      assert.notStrictEqual(t.read('skip').landFire.t2.done, true, result);
      assert.match(fs.readFileSync(path.join(t.sb.clearLogDir, 'auto-restart.log'), 'utf8'), new RegExp(`courier-skipped: .*${result}`));
      for (let i = 0; i < 3; i += 1) { cooldownPasses(t, 'skip'); t.stopAt('skip'); }
      assert.strictEqual(clears(t), 4, `${result}: a skip never counts as a failure`);
    } finally { rm(t.sb); }
  }
});

test('courier failed / end_audit_failed: may have been pressed, resent at most once after the cooldown', () => {
  for (const [result, rc] of [['failed:nonce_missing', 10], ['refused:end_audit_failed', 2]]) {
    const t = deferSandbox({ promptAgeMs: 5000, idleS: 1 });
    try {
      courierAnswers(t, result, rc);
      t.state('unk');
      t.stopAt('unk');
      t.stopAt('unk');
      assert.strictEqual(clears(t), 1, `${result}: no immediate resend`);
      cooldownPasses(t, 'unk');
      t.stopAt('unk');
      assert.strictEqual(clears(t), 2, result);
      cooldownPasses(t, 'unk');
      t.stopAt('unk');
      assert.strictEqual(clears(t), 2, `${result}: only once more`);
    } finally { rm(t.sb); }
  }
});

// An ETIMEDOUT kills the courier child mid-call: the press may or may not have landed, so the trip
// is judged on the seat's current session. The record still names the triggering sid, so the reply
// is unknown WITHOUT the accepted treatment: no clear_sent, no cooldown stamp, not a failure.
// Unlike an accepted unknown there is NO cooldown to wait out — the very next Stop re-sends, and
// the second unknown is final (Fleet-Task 01MAPK8T7Z66BY1H4NH3ZA7KK6).
test('courier ETIMEDOUT with the seat session unchanged: unknown, no clear_sent, no cooldown — resent on the next Stop, at most once', () => {
  const t = deferSandbox({ promptAgeMs: 5000, idleS: 1 });
  try {
    const sid = 'eto-unchanged';
    fs.writeFileSync(path.join(t.sb.stateDir, `current-session-${t.seat}.json`), JSON.stringify({ sid, at: Date.now() }));
    courierAnswers(t, 'timeout');
    t.state(sid);
    t.stopAt(sid);
    assert.strictEqual(clears(t), 1);
    assert.strictEqual(t.read(sid).autoRestart.outcome, 'unknown');
    assert.ok(!fs.existsSync(stampFile(t)), 'no cooldown stamp on an unpressed timeout');
    assert.ok(!fs.existsSync(path.join(t.sb.stateDir, `autorestart-${t.seat}.fail`)), 'a timeout is not a failure');
    const rows = fs.readFileSync(path.join(t.sb.clearLogDir, 'handoff-clear.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
    assert.ok(!rows.some((r) => r.event === 'clear_sent'), `no clear_sent: ${JSON.stringify(rows.map((x) => x.event))}`);
    t.stopAt(sid);
    assert.strictEqual(clears(t), 2, 'no cooldown: the next Stop re-sends');
    t.stopAt(sid);
    assert.strictEqual(clears(t), 2, 'the second unknown is final: at most one resend');
    assert.strictEqual(t.read(sid).landFire.t2.done, true, 'the fire closes after the final unknown');
  } finally { rm(t.sb); }
});

test('courier refused:handoff_stale: fire stays open, 太舊 prompt once per session, resend on the next Stop', () => {
  const t = deferSandbox({ promptAgeMs: 5000, idleS: 1 });
  try {
    courierAnswers(t, 'refused:handoff_stale', 2);
    t.state('stale');
    const r1 = t.stopAt('stale');
    assert.strictEqual(r1.status, 0);
    assert.match(r1.stderr || '', /太舊/, 'the stale prompt tells the seat the handoff is older than its conversation');
    assert.strictEqual(t.read('stale').autoRestart.outcome, 'handoff-stale');
    assert.notStrictEqual(t.read('stale').landFire.t2.done, true, 'the fire stays open: refused, not failed');
    assert.ok(!fs.existsSync(path.join(t.sb.stateDir, `autorestart-${t.seat}.fail`)), 'a stale refusal is not a failure');
    assert.ok(!fs.existsSync(stampFile(t)), 'no cooldown stamp: the next Stop re-sends');
    const r2 = t.stopAt('stale');
    assert.strictEqual(r2.status, 0);
    assert.ok(!/太舊/.test(r2.stderr || ''), 'prompted once per session, not again');
    assert.strictEqual(clears(t), 2, 'the next Stop re-sends the clear');
    assert.strictEqual(t.read('stale').landFire.t2.done, true, 'the second stale is final: at most one resend per fire');
    assert.strictEqual(t.read('stale').autoRestart.final, true);
  } finally { rm(t.sb); }
});

test('an unknown reply is resent once the context has dropped below the fire threshold', () => {
  const t = deferSandbox({ promptAgeMs: 5000, idleS: 1 });
  try {
    courierAnswers(t, 'failed:sid_unchanged', 10);
    t.state('low');
    t.stopAt('low');
    const st = t.read('low');
    st.lastContext = 1000;
    fs.writeFileSync(path.join(t.sb.stateDir, 'low.json'), JSON.stringify(st));
    cooldownPasses(t, 'low');
    t.stopAt('low');
    assert.strictEqual(clears(t), 2, 'compaction below thr does not suppress the unsure resend');
  } finally { rm(t.sb); }
});

test('courier refusal: the failure path (backoff, counted), as before', () => {
  const t = deferSandbox({ promptAgeMs: 5000, idleS: 1 });
  try {
    courierAnswers(t, 'refused:handoff_incomplete', 2);
    t.state('ref');
    t.stopAt('ref');
    assert.strictEqual(t.read('ref').autoRestart.outcome, 'failed');
    assert.notStrictEqual(t.read('ref').landFire.t2.done, true);
  } finally { rm(t.sb); }
});

// Replies in order; the last one repeats. The real reply for a busy pane is `refused:skipped:busy`, exit 2.
function courierReplies(t, ...replies) {
  const calls = path.join(t.sb.work, 'calls.log');
  const count = path.join(t.sb.work, 'clear-count');
  const arms = replies.map(([result, rc], i) => `${i === replies.length - 1 ? '*' : i + 1}) echo "seat_clear seat=x result=${result}"; exit ${rc} ;;`).join('\n');
  fs.writeFileSync(t.env.FLEET_BIN, `#!/bin/sh\n[ "$1" = seat ] || exit 0\necho "$*" >> ${JSON.stringify(calls)}\n[ "$2" = clear ] || exit 0\nn=$(( $(cat ${JSON.stringify(count)} 2>/dev/null || echo 0) + 1 ))\necho $n > ${JSON.stringify(count)}\ncase $n in\n${arms}\nesac\n`, { mode: 0o755 });
}
const BUSY = ['refused:skipped:busy', 2];
// One Stop whose clear is answered busy, then the worker it started, run here with short delays.
function busyStop(t, sid, between = () => {}, maxMs) {
  sessionStarts(t, sid, 'startup');
  t.state(sid);
  Object.assign(t.env, { AUTOPILOT_AFTER_STOP_DELAYS_MS: '600000', AUTOPILOT_DEFER_POLL_MS: '50' });
  t.stopAt(sid);
  assert.strictEqual(clears(t), 1);
  const file = path.join(t.sb.stateDir, `${sid}.json`);
  const st = t.read(sid);
  assert.ok(st.clearDefer && st.clearDefer.afterStop, 'handed to the background timer');
  assert.ok(!fs.existsSync(stampFile(t)), 'no cooldown while the timer still owes the send');
  assert.strictEqual(st.autoRestart.outcome, 'courier-skipped');
  if (st.clearDefer.pid) { try { process.kill(st.clearDefer.pid); } catch { /* already gone */ } }
  st.clearDefer.pid = null;
  fs.writeFileSync(file, JSON.stringify(st));
  between(file);
  const r = spawnSync(process.execPath, [path.join(__dirname, 'lib/deferred-clear.js'), file, sid, 't2', t.sb.stateDir],
    { env: { ...t.sb.env, ...t.env, AUTOPILOT_AFTER_STOP_DELAYS_MS: '50,100,150', ...(maxMs ? { AUTOPILOT_AFTER_STOP_MAX_MS: String(maxMs) } : {}) }, timeout: 8000 });
  assert.strictEqual(r.status, 0);
  return t.read(sid);
}
function busySandbox(replies, check) {
  const t = deferSandbox({ promptAgeMs: 5000, idleS: 1 });
  try { courierReplies(t, ...replies); check(t); } finally { rm(t.sb); }
}

test('busy during the Stop: the timer sends once the Stop is over', () => {
  busySandbox([BUSY, BUSY, ['ok', 0]], (t) => {
    const st = busyStop(t, 'busy-ok');
    assert.strictEqual(clears(t), 3);
    assert.strictEqual(st.landFire.t2.done, true);
    assert.ok(!st.clearDefer);
  });
});

test('still busy at every try: retries without a cap until the overall deadline, then gave-up-waiting', () => {
  busySandbox([BUSY], (t) => {
    const st = busyStop(t, 'busy-all', () => {}, 400);
    assert.ok(clears(t) >= 4, `unbounded tries until the deadline, got ${clears(t)}`);
    assert.notStrictEqual(st.landFire.t2.done, true);
    assert.ok(!st.clearDefer);
    assert.ok(!fs.existsSync(stampFile(t)), 'busy retries never write a cooldown stamp');
    assert.ok(!fs.existsSync(path.join(t.sb.stateDir, 'autorestart-failure-busy-all.json')), 'not a failure');
    assert.match(fs.readFileSync(path.join(t.sb.clearLogDir, 'auto-restart.log'), 'utf8'), /busy-all left-pending: gave-up-waiting/);
  });
});

test('busy four times, ok on the fifth: the timer keeps trying and sends', () => {
  busySandbox([BUSY, BUSY, BUSY, BUSY, ['ok', 0]], (t) => {
    const st = busyStop(t, 'busy-five');
    assert.strictEqual(clears(t), 5);
    assert.strictEqual(st.landFire.t2.done, true);
    assert.ok(!st.clearDefer);
  });
});

test('the seat started working again, then goes quiet: the timer waits and still sends', () => {
  const tool = (file) => { const s = JSON.parse(fs.readFileSync(file, 'utf8')); s.calls += 1; fs.writeFileSync(file, JSON.stringify(s)); };
  for (const [name, between] of [['tool', () => tool], ['human', (t) => () => fs.appendFileSync(path.join(t.sb.home, '.autopilot', 'rolling', `${t.seat}.jsonl`), `${JSON.stringify({ text: '等等', ts: Date.now() + 1000 })}\n`)]]) {
    busySandbox([BUSY, ['ok', 0]], (t) => {
      const st = busyStop(t, `again-${name}`, between(t));
      assert.strictEqual(clears(t), 2, name);
      assert.strictEqual(st.landFire.t2.done, true, name);
      assert.ok(!st.clearDefer, name);
      assert.match(fs.readFileSync(path.join(t.sb.clearLogDir, 'auto-restart.log'), 'utf8'), new RegExp(`${name} skipped: seat-working-again|again-${name} skipped: seat-working-again`), name);
    });
  }
});

test('the seat worked far past the reuse window after a pre-fire note: the timer drops the clear', () => {
  busySandbox([BUSY, ['ok', 0]], (t) => {
    const st = busyStop(t, 'grew-note', (file) => {
      const s = JSON.parse(fs.readFileSync(file, 'utf8'));
      const note = fs.readFileSync(path.join(t.sb.work, 'hroot', t.seat, 'LATEST_WITH_NOTE'), 'utf8').trim();
      s.calls += 1; s.noteSeen = { file: note, ctx: 160000 }; s.lastContext = 200000; s.landFire.t2.at = Date.now() + 60000;
      fs.writeFileSync(file, JSON.stringify(s));
    });
    assert.strictEqual(clears(t), 1);
    assert.ok(!st.clearDefer);
    assert.match(fs.readFileSync(path.join(t.sb.clearLogDir, 'auto-restart.log'), 'utf8'), /grew-note left-pending: note-invalid/);
  });
});

test('open work changed while the seat was working again: the timer drops the clear (note-invalid)', () => {
  busySandbox([BUSY, ['ok', 0]], (t) => {
    const st = busyStop(t, 'stale-note', (file) => {
      const s = JSON.parse(fs.readFileSync(file, 'utf8')); s.calls += 1; fs.writeFileSync(file, JSON.stringify(s));
      fs.rmSync(path.join(t.sb.work, 'hroot', t.seat, 'LATEST_WITH_NOTE'));
    });
    assert.strictEqual(clears(t), 1);
    assert.notStrictEqual(st.landFire.t2.done, true);
    assert.ok(!st.clearDefer);
    assert.match(fs.readFileSync(path.join(t.sb.clearLogDir, 'auto-restart.log'), 'utf8'), /stale-note left-pending: note-invalid/);
  });
});

test('the conversation changed while the timer waited: dispatch skips on the other session', () => {
  busySandbox([BUSY, ['ok', 0]], (t) => {
    const st = busyStop(t, 'gone-conv', () => sessionStarts(t, 'other'));
    assert.strictEqual(clears(t), 1);
    assert.notStrictEqual(st.landFire && st.landFire.t2.done, true);
    assert.ok(!st.clearDefer);
    assert.strictEqual(st.autoRestart.outcome, 'skip-other-session');
  });
});

test('a reply that may have been a press ends the timer: no second try from it', () => {
  busySandbox([BUSY, ['failed:sid_unchanged', 10]], (t) => {
    const st = busyStop(t, 'busy-unsure');
    assert.strictEqual(clears(t), 2);
    assert.strictEqual(st.clearUnknown.count, 1);
    assert.ok(!st.clearDefer);
  });
});

// What SessionStart writes; run through the real hook so the two sides agree on the file.
function sessionStarts(t, sid, source = 'clear') {
  const r = spawnSync(process.execPath, [path.join(__dirname, 'session-start.js')], {
    input: JSON.stringify({ session_id: sid, cwd: t.sb.work, source }), encoding: 'utf8', timeout: 20000, env: { ...t.sb.env, ...t.env },
  });
  assert.strictEqual(r.status, 0, r.stderr);
}
function deferredThenWorker(t, sid, between) {
  t.state(sid);
  t.stopAt(sid);
  assert.strictEqual(clears(t), 0, 'the human is typing: deferred');
  const file = path.join(t.sb.stateDir, `${sid}.json`);
  const st = t.read(sid);
  process.kill(st.clearDefer.pid);
  st.clearDefer.pid = null;
  st.clearDefer.since = Date.now() - 700000;
  fs.writeFileSync(file, JSON.stringify(st));
  between();
  spawnSync(process.execPath, [path.join(__dirname, 'lib/deferred-clear.js'), file, sid, 't2', t.sb.stateDir], { env: { ...t.sb.env, ...t.env }, timeout: 8000 });
}

test('the conversation changed while the worker waited: nothing is sent', () => {
  const t = deferSandbox({ maxS: 600, idleS: 120 });
  try {
    sessionStarts(t, 'conv-a', 'startup');
    deferredThenWorker(t, 'conv-a', () => sessionStarts(t, 'conv-b'));
    assert.strictEqual(clears(t), 0);
    assert.strictEqual(t.read('conv-a').autoRestart.outcome, 'skip-other-session');
    assert.notStrictEqual(t.read('conv-a').landFire.t2.done, true, 'the old conversation sends nothing; its fire is left alone');
  } finally { rm(t.sb); }
});

test('the worker sends when the conversation is still the same, and not at all without a record of it', () => {
  for (const known of [true, false]) {
    const t = deferSandbox({ maxS: 600, idleS: 120 });
    try {
      if (known) sessionStarts(t, 'conv-a', 'startup');
      deferredThenWorker(t, 'conv-a', () => {});
      assert.strictEqual(clears(t), known ? 1 : 0);
      if (!known) assert.notStrictEqual(t.read('conv-a').landFire.t2.done, true, 'left for the next Stop');
    } finally { rm(t.sb); }
  }
});

test('a retried Stop (stop_hook_active) clears a written handoff and never prompts', () => {
  const t = deferSandbox({ promptAgeMs: 5000, idleS: 1 });
  try {
    t.state('retried');
    t.stopAt('retried', undefined, { stop_hook_active: true });
    assert.strictEqual(clears(t), 1);
    t.state('retried-unwritten', { landFire: { t2: { at: Date.now() + 100000, thr: 150000, blocks: 0 } } });
    const r = t.stopAt('retried-unwritten', undefined, { stop_hook_active: true });
    assert.strictEqual(prompts(r), 0);
    assert.strictEqual(clears(t), 1);
    assert.strictEqual(t.read('retried-unwritten').tierPrompted, undefined);
  } finally { rm(t.sb); }
});

test('one background deferral records exactly one auto-restart.log line, spelled background-work', () => {
  const t = deferSandbox({ promptAgeMs: 5000, idleS: 1 });
  try {
    const sid = 'bg-one-line';
    t.state(sid);
    const r = t.stopAt(sid, undefined, { background_tasks: [{ id: 'ag1', type: 'monitor', status: 'running' }] });
    assert.strictEqual(r.status, 0);
    assert.strictEqual(t.read(sid).autoRestart.outcome, 'deferred');
    assert.strictEqual(t.read(sid).autoRestart.reason, 'background-work');
    const log = fs.readFileSync(path.join(t.sb.clearLogDir, 'auto-restart.log'), 'utf8');
    const lines = log.split('\n').filter(Boolean);
    assert.strictEqual(lines.length, 1, `one deferral must log one line, got: ${JSON.stringify(lines)}`);
    assert.match(lines[0], /skipped: background-work$/);
    assert.ok(!/background_work/.test(log), 'the underscore spelling must not appear');
  } finally { rm(t.sb); }
});

test('handoff written before the fire still clears when seen within the reuse window; not after 30k growth', () => {
  const t = deferSandbox({ promptAgeMs: 5000, idleS: 1 });
  try {
    const noteFile = fs.readFileSync(path.join(t.sb.work, 'hroot', t.seat, 'LATEST_WITH_NOTE'), 'utf8').trim();
    const covered = 'note-before-fire';
    writeState(t.sb, covered, { calls: 1, lastContext: 200000, noteSeen: { file: noteFile, ctx: 190000 }, landFire: { t2: { at: Date.now() + 1000, thr: 150000, blocks: 0 } } });
    t.stopAt(covered);
    assert.strictEqual(clears(t), 1, 'the pre-fire note covers the fire');
    const grown = 'note-grew-past';
    writeState(t.sb, grown, { calls: 1, lastContext: 200000, noteSeen: { file: noteFile, ctx: 150000 }, landFire: { t2: { at: Date.now() + 1000, thr: 150000, blocks: 0 } } });
    const before = clears(t);
    const r = t.stopAt(grown);
    assert.strictEqual(clears(t), before, '50k growth since the note was seen does not cover');
    assert.ok(prompts(r) >= 1);
  } finally { rm(t.sb); }
});

test('timer path: a courier that sleeps 5s then answers ok is requested, not unknown', () => {
  const t = deferSandbox({ promptAgeMs: 5000, idleS: 1 });
  try {
    const sid = 'slow-courier';
    sessionStarts(t, sid, 'startup');
    const calls = path.join(t.sb.work, 'calls.log');
    fs.writeFileSync(t.env.FLEET_BIN, `#!/bin/sh\n[ "$1" = seat ] || exit 0\necho "$*" >> ${JSON.stringify(calls)}\n[ "$2" = clear ] || exit 0\nsleep 5\necho "seat_clear seat=x result=ok"; exit 0\n`, { mode: 0o755 });
    t.state(sid);
    const file = path.join(t.sb.stateDir, `${sid}.json`);
    const st = t.read(sid);
    const now = Date.now();
    st.clearDefer = { since: now, fireAt: 1000, tier: 't2', pid: null, hbFile: `${file}.defer-hb`, handoffAt: now, afterStop: { at: now, calls: 1, tries: 0, first: now } };
    fs.writeFileSync(file, JSON.stringify(st));
    const r = spawnSync(process.execPath, [path.join(__dirname, 'lib/deferred-clear.js'), file, sid, 't2', t.sb.stateDir],
      { env: { ...t.sb.env, ...t.env, AUTOPILOT_AFTER_STOP_DELAYS_MS: '1', AUTOPILOT_DEFER_POLL_MS: '50' }, timeout: 15000 });
    assert.strictEqual(r.status, 0);
    assert.strictEqual(t.read(sid).landFire.t2.done, true);
    assert.strictEqual(clears(t), 1);
    const log = fs.readFileSync(path.join(t.sb.clearLogDir, 'auto-restart.log'), 'utf8');
    assert.match(log, /slow-courier requested: after-stop/);
    assert.doesNotMatch(log, /slow-courier unknown/);
  } finally { rm(t.sb); }
});

test('three Stops: prompt, prompt again, then machine handoff stored and clear path sends', () => {
  const t = restartSandbox({ valid: false });
  try {
    spawnSync('git', ['init', '-q'], { cwd: t.sb.work });
    spawnSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '--allow-empty', '-m', 'seed'], { cwd: t.sb.work });
    fs.writeFileSync(path.join(t.sb.work, 'dirty.txt'), 'uncommitted\n');
    t.state('machine');
    const r1 = stop(t.sb, 'machine', t.env);
    assert.ok(prompts(r1) >= 1, 'first Stop prompts');
    const r2 = stop(t.sb, 'machine', t.env);
    assert.ok(prompts(r2) >= 1, 'second Stop prompts again');
    const r3 = stop(t.sb, 'machine', t.env);
    assert.strictEqual(prompts(r3), 0, 'third Stop writes machine handoff, no prompt');
    const st = JSON.parse(fs.readFileSync(path.join(t.sb.stateDir, 'machine.json'), 'utf8'));
    assert.strictEqual(st.machineHandoff && st.machineHandoff.ok, true, 'machine handoff recorded');
    // Machine note landed in the store with legal landing rows.
    const gate = require('../scripts/lib/handoff-note-validate.js').gateStatus(t.seat, { ...process.env, ...t.sb.env, ...t.env });
    assert.strictEqual(gate.valid, true, `machine handoff passes gateStatus: ${gate.reason}`);
    const text = fs.readFileSync(gate.path, 'utf8');
    assert.match(text, /機器交接/);
    assert.match(text, /dirty\.txt|未提交/);
    assert.strictEqual(t.argv().length, 3, 'third Stop itself sends pause+clear+resume');
    const r4 = stop(t.sb, 'machine', t.env);
    assert.strictEqual(prompts(r4), 0, 'fourth Stop: landed, no prompt');
    assert.strictEqual(t.argv().length, 3, 'no second clear');
  } finally { rm(t.sb); }
});

test('confirmed machine handoff does not silence a NEW fire of the same tier', () => {
  const t = restartSandbox({ valid: false });
  try {
    spawnSync('git', ['init', '-q'], { cwd: t.sb.work });
    spawnSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '--allow-empty', '-m', 'seed'], { cwd: t.sb.work });
    fs.writeFileSync(path.join(t.sb.work, 'dirty.txt'), 'uncommitted\n');
    t.state('refire');
    assert.ok(prompts(stop(t.sb, 'refire', t.env)) >= 1, 'first Stop prompts');
    assert.ok(prompts(stop(t.sb, 'refire', t.env)) >= 1, 'second Stop prompts again');
    assert.strictEqual(prompts(stop(t.sb, 'refire', t.env)), 0, 'third Stop writes machine handoff');
    assert.strictEqual(t.argv().length, 3, 'first handoff clears');
    // Same tier fires again, newer than the confirmed note (context still over threshold).
    const statePath = path.join(t.sb.stateDir, 'refire.json');
    const st = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    st.landFire.t2 = { at: Date.parse(st.machineHandoff.at) + 50, thr: 150000, blocks: 0 };
    delete st.landFire.t2.done;
    fs.writeFileSync(statePath, JSON.stringify(st));
    const r = stop(t.sb, 'refire', t.env);
    assert.strictEqual(prompts(r), 0, 're-fire third Stop rewrites machine handoff, no prompt');
    const st2 = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    assert.strictEqual(st2.machineHandoff.ok, true, 'fresh handoff recorded');
    assert.strictEqual(st2.machineHandoff.confirmed, true);
    assert.strictEqual(st2.machineHandoff.attempts, 1, 'attempts restart for the new fire');
    assert.ok(Date.parse(st2.machineHandoff.at) > Date.parse(st.machineHandoff.at), 'fresh note written for the new fire');
    assert.strictEqual(t.argv().length, 3, 'clear stays deduplicated within the 10-min window');
  } finally { rm(t.sb); }
});

test('three Stops without a fleet seat: machine handoff file written, fourth Stop silent', () => {
  const sb = sandbox();
  try {
    const sid = 'machine-noseat';
    spawnSync('git', ['init', '-q'], { cwd: sb.work });
    fs.writeFileSync(path.join(sb.work, 'dirty.txt'), 'uncommitted\n');
    writeState(sb, sid, { calls: 1, lastContext: 200000, landFire: { t2: { at: 1000, thr: 150000, blocks: 0 } } });
    assert.ok(prompts(stop(sb, sid)) >= 1, 'first prompt');
    assert.ok(prompts(stop(sb, sid)) >= 1, 'second prompt');
    assert.strictEqual(prompts(stop(sb, sid)), 0, 'third Stop writes machine handoff file');
    assert.strictEqual(prompts(stop(sb, sid)), 0, 'fourth Stop landed, silent');
    const st = JSON.parse(fs.readFileSync(path.join(sb.stateDir, `${sid}.json`), 'utf8'));
    assert.strictEqual(st.machineHandoff && st.machineHandoff.ok, true);
    const found = [];
    const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else if (e.name.includes(sid)) found.push(f); } };
    walk(sb.live); walk(sb.runtime);
    assert.ok(found.length >= 1, 'session handoff file written');
    const content = found.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
    assert.match(content, /fleet|在途/, 'fallback carries in-flight fleet state');
    assert.match(content, /dirty\.txt/, 'fallback carries git dirty state');
  } finally { rm(sb); }
});

test('machine handoff write fails: bounded retries, then exhaustion takes the clear path', () => {
  const t = restartSandbox({ valid: false });
  try {
    const blocker = path.join(t.sb.work, 'blocker-file');
    fs.writeFileSync(blocker, 'not a directory');
    const badEnv = { ...t.env, AUTOPILOT_HANDOFF_ROOT: blocker };
    t.state('fail-machine');
    assert.ok(prompts(stop(t.sb, 'fail-machine', t.env)) >= 1, 'first prompt');
    assert.ok(prompts(stop(t.sb, 'fail-machine', t.env)) >= 1, 'second prompt');
    const attempts = () => JSON.parse(fs.readFileSync(path.join(t.sb.stateDir, 'fail-machine.json'), 'utf8')).machineHandoff;
    for (let i = 1; i <= 3; i++) {
      const r = stop(t.sb, 'fail-machine', badEnv);
      assert.strictEqual(prompts(r), 0, `failed attempt ${i}: no prompt`);
      assert.strictEqual(attempts().attempts, i, `attempt ${i} recorded`);
      assert.strictEqual(attempts().ok, false);
      assert.strictEqual(t.argv().length, 0, `attempt ${i}: no clear yet`);
    }
    const r = stop(t.sb, 'fail-machine', badEnv);
    assert.strictEqual(prompts(r), 0, 'exhausted Stop: no prompt');
    assert.strictEqual(attempts().exhausted, true, 'exhaustion recorded');
    assert.strictEqual(t.argv().length, 3, 'exhaustion takes the existing clear path');
  } finally { rm(t.sb); }
});

test('machine handoff written but unconfirmed: later Stop re-checks, confirms, then clears', () => {
  const t = restartSandbox({ valid: false });
  try {
    // Fire in the future: the machine note's ts is always older, so noteCovers never confirms.
    const future = Date.now() + 3600_000;
    writeState(t.sb, 'unconfirmed', { calls: 1, lastContext: 200000, landFire: { t2: { at: future, thr: 150000, blocks: 0 } } });
    assert.ok(prompts(stop(t.sb, 'unconfirmed', t.env)) >= 1, 'first prompt');
    assert.ok(prompts(stop(t.sb, 'unconfirmed', t.env)) >= 1, 'second prompt');
    const r3 = stop(t.sb, 'unconfirmed', t.env);
    assert.strictEqual(prompts(r3), 0, 'third Stop writes machine handoff');
    let mh = JSON.parse(fs.readFileSync(path.join(t.sb.stateDir, 'unconfirmed.json'), 'utf8')).machineHandoff;
    assert.strictEqual(mh.ok, true, 'write succeeded');
    assert.strictEqual(mh.confirmed, false, 'same-Stop re-check did not confirm');
    assert.strictEqual(t.argv().length, 0, 'no clear while unconfirmed');
    // Fire moves into the past (e.g. re-recorded): the next Stop must re-check and clear, not return on ok.
    const file = path.join(t.sb.stateDir, 'unconfirmed.json');
    const st = JSON.parse(fs.readFileSync(file, 'utf8'));
    st.landFire.t2.at = 1000;
    fs.writeFileSync(file, JSON.stringify(st));
    const r4 = stop(t.sb, 'unconfirmed', t.env);
    assert.strictEqual(prompts(r4), 0, 're-check Stop: no prompt');
    const st2 = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.strictEqual(st2.landFire.t2.done, true, 'fire closed by the clear');
    assert.strictEqual(t.argv().length, 3, 'later Stop takes the clear path instead of returning on ok');
  } finally { rm(t.sb); }
});

test('machine handoff written but never confirmed: bounded re-checks, exhaustion clears', () => {
  const t = restartSandbox({ valid: false });
  try {
    const future = Date.now() + 3600_000;
    writeState(t.sb, 'never-confirmed', { calls: 1, lastContext: 200000, landFire: { t2: { at: future, thr: 150000, blocks: 0 } } });
    stop(t.sb, 'never-confirmed', t.env);
    stop(t.sb, 'never-confirmed', t.env);
    const mh = () => JSON.parse(fs.readFileSync(path.join(t.sb.stateDir, 'never-confirmed.json'), 'utf8')).machineHandoff;
    stop(t.sb, 'never-confirmed', t.env); // write, attempts 1, unconfirmed
    assert.strictEqual(mh().attempts, 1);
    assert.strictEqual(mh().confirmed, false);
    stop(t.sb, 'never-confirmed', t.env); // re-check, attempts 2
    assert.strictEqual(mh().attempts, 2);
    assert.strictEqual(t.argv().length, 0, 'no clear before exhaustion');
    stop(t.sb, 'never-confirmed', t.env); // re-check, attempts 3
    assert.strictEqual(mh().attempts, 3);
    assert.strictEqual(t.argv().length, 0, 'no clear before exhaustion');
    const r = stop(t.sb, 'never-confirmed', t.env);
    assert.strictEqual(prompts(r), 0, 'exhausted Stop: no prompt');
    assert.strictEqual(mh().exhausted, true, 'exhaustion recorded');
    assert.strictEqual(t.argv().length, 3, 'exhaustion takes the existing clear path');
  } finally { rm(t.sb); }
});

test('legacy machineHandoff ok:true without confirmed: re-checks bounded, exhaustion clears', () => {
  const t = restartSandbox({ valid: false });
  try {
    const future = Date.now() + 3600_000;
    // State as written by the pre-confirmed version: ok:true, no confirmed / attempts / seat.
    writeState(t.sb, 'legacy-ok', { calls: 1, lastContext: 200000, tierPrompted: { t2: 2 },
      machineHandoff: { tier: 't2', at: new Date().toISOString(), ok: true },
      landFire: { t2: { at: future, thr: 150000, blocks: 0 } } });
    const mh = () => JSON.parse(fs.readFileSync(path.join(t.sb.stateDir, 'legacy-ok.json'), 'utf8')).machineHandoff;
    stop(t.sb, 'legacy-ok', t.env); // must re-check, not return on ok
    assert.strictEqual(mh().attempts, 1, 'legacy ok without confirmed re-checks');
    stop(t.sb, 'legacy-ok', t.env);
    assert.strictEqual(mh().attempts, 2);
    stop(t.sb, 'legacy-ok', t.env);
    assert.strictEqual(mh().attempts, 3);
    assert.strictEqual(t.argv().length, 0, 'no clear before exhaustion');
    const r = stop(t.sb, 'legacy-ok', t.env);
    assert.strictEqual(prompts(r), 0, 'exhausted Stop: no prompt');
    assert.strictEqual(mh().exhausted, true, 'exhaustion recorded');
    assert.strictEqual(t.argv().length, 3, 'exhaustion takes the existing clear path');
  } finally { rm(t.sb); }
});

// ---- clear_with_background_include: the listed seats clear after a model handoff without waiting (01M9G8VW, PM 01MB6PF5) ----
const BG_ROWS_RUNNING = [
  { id: 'agwait1', type: 'subagent', status: 'running', description: '工頭甲' },
  { id: 'agwait2', type: 'subagent', status: 'running', description: '工頭乙 01MB0000AB' },
  { id: 'shwait1', type: 'shell', status: 'running', description: '整套測試', command: 'sleep 99' },
];

function pastSandbox({ include = ['worker--claude'], extra = {}, ...opts } = {}) {
  const t = deferSandbox({ promptAgeMs: 5000, idleS: 1, ...opts });
  const c = JSON.parse(fs.readFileSync(t.sb.configFile, 'utf8'));
  Object.assign(c.context_budget, { clear_with_background_include: include }, extra);
  fs.writeFileSync(t.sb.configFile, JSON.stringify(c));
  const clears = () => t.argv().filter((l) => /^seat (clear|restart) /.test(l));
  const courierSays = (result) => fs.writeFileSync(t.env.FLEET_BIN, `#!/bin/sh\ncase "$1" in\n  seat) echo "$*" >> ${JSON.stringify(path.join(t.sb.work, 'calls.log'))}; [ "$2" = clear ] && echo "seat_clear seat=$3 result=${result}" ;;\nesac\nexit 0\n`, { mode: 0o755 });
  return { ...t, clears, courierSays };
}

test('switch on: the clear after a handoff goes while subagents and shells run, and the new conversation is told who, which ticket and what is awaited', () => {
  const t = pastSandbox();
  try {
    const sid = '11111111-past';
    const project = path.join(t.sb.work, 'projects', '-slug');
    const agents = path.join(project, sid, 'subagents');
    fs.mkdirSync(agents, { recursive: true });
    fs.writeFileSync(path.join(agents, 'agent-agwait1.jsonl'), `${JSON.stringify({ type: 'user', message: { role: 'user', content: `Fleet-Task: ${RID2}\n做事` } })}\n`);
    fs.writeFileSync(path.join(project, `${sid}.jsonl`), '');
    const tmp = path.join(t.sb.work, 'cctmp');
    const out = path.join(tmp, `claude-${process.getuid()}`, '-slug', sid, 'tasks', 'shwait1.output');
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, '');
    t.state(sid);
    t.stopAt(sid, { CLAUDE_CODE_TMPDIR: tmp }, { background_tasks: BG_ROWS_RUNNING, transcript_path: path.join(project, `${sid}.jsonl`) });
    assert.strictEqual(t.clears().length, 1, t.argv().join('\n'));
    assert.match(t.clears()[0], /^seat clear /);
    const env = { ...t.sb.env, ...t.env };
    const text = require('../scripts/lib/handoff-read.js').readHandoff({ seat: t.seat, address: t.env.FLEET_ADDRESS, source: 'clear', env }).text;
    for (const want of [`agwait1（subagent）工頭甲｜單 ${RID2}｜在等 完成通知（結果隨通知帶回）`, 'agwait2（subagent）工頭乙 01MB0000AB｜單 01MB0000AB', `shwait1（shell）整套測試｜單 未標｜在等 完成通知；輸出檔 ${out}`]) {
      assert.ok(text.includes(want), `missing ${want}:\n${text}`);
    }
  } finally { rm(t.sb); }
});

test('switch off or another seat listed: the clear still waits for running work', () => {
  for (const include of [[], ['someone-else--claude']]) {
    const t = pastSandbox({ include });
    try {
      t.state('past-off');
      t.stopAt('past-off', undefined, { background_tasks: BG_ROWS_RUNNING });
      assert.deepStrictEqual(t.clears(), [], JSON.stringify(include));
      assert.strictEqual(t.read('past-off').autoRestart.reason, 'background-work');
    } finally { rm(t.sb); }
  }
});

test('switch on: a restart still waits for running work, with no time limit', () => {
  const t = pastSandbox({ extra: { auto_action: 'restart' } });
  try {
    const old = Date.now() - 700000;
    t.state('past-restart', { clearDefer: { since: old, fireAt: 1000, tier: 't2', backgroundSince: old, backgroundPayload: { background_tasks: BG_ROWS_RUNNING } } });
    for (const row of BG_ROWS_RUNNING) t.stopAt('past-restart', undefined, { background_tasks: [row] });
    assert.deepStrictEqual(t.clears(), []);
    assert.strictEqual(t.read('past-restart').autoRestart.reason, 'background-work');
  } finally { rm(t.sb); }
});

test('switch on: a monitor still holds the clear, but the shells beside it no longer remove the time limit', () => {
  const t = pastSandbox({ maxS: 600 });
  try {
    const rows = [...BG_ROWS_RUNNING, { id: 'mon1', type: 'monitor', status: 'running' }];
    t.state('past-mon');
    t.stopAt('past-mon', undefined, { background_tasks: rows });
    assert.deepStrictEqual(t.clears(), []);
    const file = path.join(t.sb.stateDir, 'past-mon.json');
    const st = t.read('past-mon');
    process.kill(st.clearDefer.pid);
    st.clearDefer.pid = null;
    st.clearDefer.backgroundSince = Date.now() - 700000;
    fs.writeFileSync(file, JSON.stringify(st));
    t.stopAt('past-mon', undefined, { background_tasks: rows });
    assert.strictEqual(t.clears().length, 1);
  } finally { rm(t.sb); }
});

test('switch on: no handoff, or one older than the trigger, clears nothing', () => {
  for (const kind of ['none', 'stale']) {
    const t = pastSandbox();
    try {
      if (kind === 'none') fs.rmSync(path.join(t.sb.work, 'hroot'), { recursive: true, force: true });
      t.state('past-nonote', kind === 'stale' ? { landFire: { t2: { at: Date.now() + 3600000, thr: 150000, blocks: 0 } } } : {});
      const r = t.stopAt('past-nonote', undefined, { background_tasks: BG_ROWS_RUNNING });
      assert.strictEqual(prompts(r), 1, kind);
      assert.deepStrictEqual(t.clears(), [], kind);
    } finally { rm(t.sb); }
  }
});

test('switch on: a machine handoff is not a model handoff, the clear waits', () => {
  const t = pastSandbox();
  try {
    fs.rmSync(path.join(t.sb.work, 'hroot'), { recursive: true, force: true });
    t.state('past-machine');
    for (let i = 0; i < 4; i += 1) t.stopAt('past-machine', undefined, { background_tasks: BG_ROWS_RUNNING });
    const st = t.read('past-machine');
    assert.strictEqual(st.machineHandoff && st.machineHandoff.ok, true);
    assert.strictEqual(st.autoRestart.reason, 'background-work');
    assert.deepStrictEqual(t.clears(), []);
  } finally { rm(t.sb); }
});

test('switch on: a permission box (courier skips) leaves the fire open, as before', () => {
  const t = pastSandbox();
  try {
    t.courierSays('skipped:dialog');
    t.state('past-dialog');
    t.stopAt('past-dialog', undefined, { background_tasks: BG_ROWS_RUNNING });
    assert.strictEqual(t.clears().length, 1, 'asked once; the courier refused');
    const st = t.read('past-dialog');
    assert.strictEqual(st.autoRestart.outcome, 'courier-skipped');
    assert.notStrictEqual(st.landFire.t2.done, true);
  } finally { rm(t.sb); }
});

test('switch on: the worker does not send while the main turn is working again', () => {
  const t = pastSandbox();
  try {
    const sid = 'past-turn';
    fs.writeFileSync(path.join(t.sb.stateDir, `current-session-${t.seat}.json`), JSON.stringify({ sid, at: Date.now() }));
    t.state(sid, { calls: 7, clearDefer: { since: Date.now(), fireAt: 1000, tier: 't2', carry: { background_tasks: BG_ROWS_RUNNING }, afterStop: { at: Date.now() - 60000, calls: 3, tries: 0 } } });
    const file = path.join(t.sb.stateDir, `${sid}.json`);
    spawnSync(process.execPath, [path.join(__dirname, 'lib/deferred-clear.js'), file, sid, 't2', t.sb.stateDir], { env: { ...t.sb.env, ...t.env, AUTOPILOT_DEFER_POLL_MS: '100' }, timeout: 1500 });
    assert.deepStrictEqual(t.clears(), []);
    assert.strictEqual(t.read(sid).clearDefer.afterStop.calls, 7);
  } finally { rm(t.sb); }
});

test('switch on: after the machine retries ran out, a newer model handoff still clears past running work', () => {
  const t = pastSandbox();
  try {
    t.state('past-exhausted', { machineHandoff: { tier: 't2', at: new Date(Date.now() - 3600000).toISOString(), ok: false, confirmed: false, attempts: 3, exhausted: true } });
    t.stopAt('past-exhausted', undefined, { background_tasks: BG_ROWS_RUNNING });
    assert.strictEqual(t.clears().length, 1, t.argv().join('\n'));
  } finally { rm(t.sb); }
});

test('switch on: more running jobs than the list shows are counted and pointed to', () => {
  const t = pastSandbox();
  try {
    const rows = Array.from({ length: 13 }, (_, i) => ({ id: `job${i}`, type: 'subagent', status: 'running', description: 'w' }));
    t.state('past-many');
    t.stopAt('past-many', undefined, { background_tasks: rows });
    assert.strictEqual(t.clears().length, 1);
    const env = { ...t.sb.env, ...t.env };
    const text = require('../scripts/lib/handoff-read.js').readHandoff({ seat: t.seat, address: t.env.FLEET_ADDRESS, source: 'clear', env }).text;
    assert.match(text, /另有 3 件，見 .*background\.json/);
  } finally { rm(t.sb); }
});

for (const [group, payload] of [
  ['running rows without a ticket', null],
  ['rows to restart', { session_crons: Array.from({ length: 12 }, (_, i) => ({ id: `cron${i}`, prompt: 'p' })) }],
]) {
  test(`the handoff counts what the list leaves out: ${group}`, () => {
    const t = deferSandbox();
    try {
      const items = payload ? require('./lib/seat-auto-restart.js').backgroundJsonItems(payload)
        : Array.from({ length: 12 }, (_, i) => ({ id: `job${i}`, kind: 'shell', summary: 'w', survives_clear: true }));
      const env = { ...t.sb.env, ...t.env };
      require('../scripts/lib/handoff-store.js').writeBackgroundJson(t.seat, t.env.FLEET_ADDRESS, { sessionId: 'bg-more', items }, env);
      const text = require('../scripts/lib/handoff-read.js').readHandoff({ seat: t.seat, address: t.env.FLEET_ADDRESS, source: 'clear', env }).text;
      assert.match(text, /另有 2 件，見 .*background\.json/);
    } finally { rm(t.sb); }
  });
}
