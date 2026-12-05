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
    const second = stop(sb, sid);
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
