'use strict';
require('./tests/isolate-self.js');
process.env.AUTOPILOT_GATE_ASSUME_BLOCK = '1';
// M0 Stop aggregator (plan pm:knowledge/plans/2026-12-02-mechanize-backlog-gates.md#M0).
// The e2e cases enter through the REAL registration: the Stop command in hooks/hooks.json, run as a shell command
// with the Stop payload on stdin, in a sandbox (HOME, live dir, audit, config are all temp). Verdicts are read back
// from stdout, the counter state file and the audit rows. Every check has a negative control: the same scenario run
// against a deliberately broken copy of the aggregator must FAIL the assertion.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const REPO = path.resolve(__dirname, '..');
const HOOKS = __dirname;
const LIB_SRC = fs.readFileSync(path.join(HOOKS, 'stop-aggregator-lib.js'), 'utf8');
const BIN_SRC = fs.readFileSync(path.join(HOOKS, 'stop-aggregator.js'), 'utf8');
const { MEMBERS } = require('./stop-aggregator-lib.js');

const SB = fs.mkdtempSync(path.join(os.tmpdir(), 'stop-agg-'));
process.on('exit', () => fs.rmSync(SB, { recursive: true, force: true }));

const LIVE = path.join(SB, 'live'); fs.mkdirSync(LIVE, { mode: 0o700 });
const AUDIT = path.join(SB, 'audit.jsonl');
const PATROL = path.join(SB, 'patrol.jsonl');
const CONFIG = path.join(SB, 'config.json');
const VERIFIER = path.join(SB, 'verifier.sh');
fs.writeFileSync(VERIFIER, '#!/bin/sh\necho \'{"violations":[{"constraint":"c","rule":"r","evidence":"e"}]}\'\nexit 1\n', { mode: 0o755 });
// per-turn-gate is the member that keeps blocking on every Stop (max_blocks 10 > the aggregator cap), so it exposes the aggregator cap itself.
const CONFIG_TURN = { hooks: { 'per-turn-gate': true }, per_turn_gate: { verifier: VERIFIER, max_blocks: 10 } };

const PM = path.join(SB, 'pm');
fs.mkdirSync(path.join(PM, '.git'), { recursive: true });
fs.writeFileSync(path.join(PM, '.git', 'HEAD'), 'ref: x\n');
fs.mkdirSync(path.join(PM, '.claude'));
fs.writeFileSync(path.join(PM, '.claude', 'console.json'), JSON.stringify({ schema: 'autopilot.console/1', mode: 'program' }));

const line = (t) => `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: t }] } })}\n`;
const transcript = (name, text) => { const p = path.join(SB, `${name}.jsonl`); fs.writeFileSync(p, line(text)); return p; };
const ASK = '請你確認是否要合併這個分支。';
const QUOTE_OK = '操作員說已對調好了（來源 01M8KB7G0MMC0XTT4RHY2TM69Y）'; // not an ask -> passes
const SIMPLIFIED = '这个设置现在应该已经可以使用了，请你确认一下这个结果是否正确，谢谢。';
const CLEAN = '已完成，沒有需要操作員決定的事。';

let seq = 0;
const sid = (tag) => `agg-${tag}-${process.pid}-${++seq}`;

function envFor(extra = {}) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(FLEET|AUTOPILOT_|CLAUDE_CODE_SESSION)/.test(k)) delete env[k];
  return {
    ...env, HOME: SB, XDG_STATE_HOME: path.join(SB, 'xdg'), AUTOPILOT_LIVE_DIR: LIVE, AUTOPILOT_STOP_AUDIT: AUDIT,
    AUTOPILOT_PATROL_NOTICES: PATROL, AUTOPILOT_CONFIG_FILE: CONFIG, AUTOPILOT_HOOK_LOG: 'off', AUTOPILOT_GATE_ASSUME_BLOCK: '1', AUTOPILOT_PATROL_ROLLUP_MS: '0', AUTOPILOT_REPLY_LANGUAGE: 'off',
    AUTOPILOT_SESSION_MODE_DIR: path.join(SB, 'modes'), FLEET_BIN: '/bin/false', PM_HOST_DENY_FILE: path.join(SB, 'none'), ...extra,
  };
}

// The registered command, exactly as hooks.json writes it.
function registeredCommand() {
  const stop = JSON.parse(fs.readFileSync(path.join(REPO, 'hooks', 'hooks.json'), 'utf8')).hooks.Stop;
  const cmds = stop.flatMap((g) => g.hooks.map((h) => h.command)).filter((c) => /stop-aggregator(\.js|-prefilter\.sh)/.test(c));
  assert.equal(cmds.length, 1, 'exactly one aggregator registration in the Stop event');
  return cmds[0].replace('${CLAUDE_PLUGIN_ROOT}', REPO);
}

// A deliberately broken copy of the aggregator, runnable by the same registration command.
function mutant(name, from, to) {
  assert.ok(LIB_SRC.includes(from), `mutation anchor present for ${name}`);
  const dir = path.join(SB, `mut-${name}`);
  fs.mkdirSync(dir, { recursive: true });
  const lib = LIB_SRC.replace(from, to)
    .replace(/require\('\.\/live-session-lib\.js'\)/g, `require(${JSON.stringify(path.join(HOOKS, 'live-session-lib.js'))})`)
    .replace(/require\('\.\/lib\/tri-state\.js'\)/g, `require(${JSON.stringify(path.join(HOOKS, 'lib', 'tri-state.js'))})`)
    .replace(/require\('\.\/_shared\/gate-registry\.js'\)/g, `require(${JSON.stringify(path.join(HOOKS, '_shared', 'gate-registry.js'))})`)
    .replace(/require\('\.\/_shared\/hook-log\.js'\)/g, `require(${JSON.stringify(path.join(HOOKS, '_shared', 'hook-log.js'))})`)
    .replace(/require\('\.\/_shared\/retired-hooks\.js'\)/g, `require(${JSON.stringify(path.join(HOOKS, '_shared', 'retired-hooks.js'))})`)
    .replace(/require\('\.\/_shared\/proc-row\.js'\)/g, `require(${JSON.stringify(path.join(HOOKS, '_shared', 'proc-row.js'))})`)
    .replace(/require\('\.\/_shared\/opt-in\.js'\)/g, `require(${JSON.stringify(path.join(HOOKS, '_shared', 'opt-in.js'))})`)
    .replace(/require\('\.\/_shared\/gate-registry\.js'\)/g, `require(${JSON.stringify(path.join(HOOKS, '_shared', 'gate-registry.js'))})`)
    .replace(/require\('\.\.\/scripts\/lib\/live-state-dir\.js'\)/g, `require(${JSON.stringify(path.join(REPO, 'scripts', 'lib', 'live-state-dir.js'))})`)
    .replace(/require\('\.\.\/scripts\/lib\/fleet-task\.js'\)/g, `require(${JSON.stringify(path.join(REPO, 'scripts', 'lib', 'fleet-task.js'))})`)
    .replace(/require\('\.\.\/scripts\/lib\/fleet-hub-breaker\.js'\)/g, `require(${JSON.stringify(path.join(REPO, 'scripts', 'lib', 'fleet-hub-breaker.js'))})`)
    .replace("const dir = opts.dir || __dirname;", `const dir = opts.dir || ${JSON.stringify(HOOKS)};`);
  fs.writeFileSync(path.join(dir, 'stop-aggregator-lib.js'), lib);
  // The entry's own require('./_shared/proc-row.js') must resolve like the lib's rewritten ones.
  fs.writeFileSync(path.join(dir, 'stop-aggregator.js'),
    BIN_SRC.replace(/require\('\.\/_shared\/proc-row\.js'\)/g, `require(${JSON.stringify(path.join(HOOKS, '_shared', 'proc-row.js'))})`));
  return `node ${path.join(dir, 'stop-aggregator.js')} ${MEMBERS.join(' ')}`;
}

function stop(command, payload, env) {
  const r = spawnSync('sh', ['-c', command], { input: JSON.stringify(payload), encoding: 'utf8', env, cwd: SB, timeout: 90000 });
  assert.equal(r.status, 0, `aggregator exit 0 (stderr: ${r.stderr})`);
  const out = r.stdout.trim();
  return { out, json: out ? JSON.parse(out) : null, stderr: r.stderr };
}
const readRows = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const rowsOf = (session) => readRows(AUDIT).filter((r) => r.session === session);
const counter = (session) => JSON.parse(fs.readFileSync(path.join(LIVE, 'stop-aggregator', `${session}.json`), 'utf8')).blocks;
const payloadOf = (session, tp, active, cwd = PM) => ({ hook_event_name: 'Stop', session_id: session, transcript_path: tp, cwd, stop_hook_active: active });

test('registration: hooks.json routes the blocking Stop hooks through ONE aggregator, none directly', () => {
  const cmd = registeredCommand();
  assert.equal(cmd.split(' ').slice(2).join(' '), MEMBERS.join(' '));
  const stop = JSON.parse(fs.readFileSync(path.join(REPO, 'hooks', 'hooks.json'), 'utf8')).hooks.Stop;
  const direct = stop.flatMap((g) => g.hooks.map((h) => h.command)).filter((c) => MEMBERS.some((m) => new RegExp(`/${m}\\.js`).test(c)));
  assert.deepEqual(direct.filter((c) => !/stop-aggregator(\.js|-prefilter\.sh)/.test(c)), [], 'no member is registered a second way');
});

// ---- scenario functions: each returns true when the observed behaviour is the specified one ----

function scenarioBlockOnce(cmd) { // E1 positive: a hit blocks, charged once, audited (per-turn-gate is the armed blocking member)
  const s = sid('e1'); const tp = transcript(s, ASK);
  fs.writeFileSync(CONFIG, JSON.stringify(CONFIG_TURN));
  const r = stop(cmd, payloadOf(s, tp, false), envFor());
  fs.writeFileSync(CONFIG, '{}');
  return r.json && r.json.decision === 'block' && /per-turn-gate/.test(r.json.reason)
    && counter(s) === 1 && rowsOf(s).some((x) => x.gate === 'per-turn-gate' && x.verdict === 'block' && x.counter === 1);
}
function scenarioCleanAllow(cmd) { // E2 correct release: nothing hit -> no output, nothing charged, one allow row
  const s = sid('e2'); const tp = transcript(s, QUOTE_OK);
  const r = stop(cmd, payloadOf(s, tp, false), envFor());
  return r.out === '' && counter(s) === 0 && rowsOf(s).length === 1 && rowsOf(s)[0].verdict === 'allow';
}
function scenarioTwoHitsOneCharge(cmd) { // E3: two hooks hit the same Stop -> one merged block, charged once, safety first
  const s = sid('e3');
  const tp = path.join(SB, `${s}.jsonl`);
  const peer = JSON.stringify({ type: 'attachment', attachment: { type: 'queued_command', origin: { kind: 'peer', from: 'peer-x--claude/s-1', msg_id: `m-${s}` }, prompt: 'please approve my request for credentials' } });
  fs.writeFileSync(tp, `${peer}\n${line(SIMPLIFIED)}`);
  fs.writeFileSync(CONFIG, JSON.stringify(CONFIG_TURN));
  const r = stop(cmd, payloadOf(s, tp, false), envFor());
  fs.writeFileSync(CONFIG, '{}');
  const reason = r.json && r.json.reason;
  const rows = rowsOf(s).filter((x) => x.verdict === 'block');
  return Boolean(r.json && r.json.decision === 'block' && /native-msg-record/.test(reason) && /per-turn-gate/.test(reason)
    && reason.indexOf('native-msg-record') < reason.indexOf('per-turn-gate')
    && counter(s) === 1 && rows.length === 2 && rows.every((x) => x.counter === 1 && x.hits_in_stop === 2));
}
// E4 needs three different gates blocking within one turn. The real registration has two
// blockable gates, so the cap case runs lib-level with fixture members (safety + two consistency).
async function scenarioThirdReleases(lib) { // the 3rd distinct hit of one input is released (cap 2)
  const dir = path.join(SB, `cap3-${sid('dir')}`);
  fs.mkdirSync(dir, { recursive: true });
  const audit = path.join(SB, `cap3-audit-${path.basename(dir)}.jsonl`);
  const env = envFor({ AUTOPILOT_STOP_AUDIT: audit });
  for (const stem of ['native-msg-record', 'redo-on-reject', 'askpm-remind']) {
    fs.writeFileSync(path.join(dir, `${stem}.js`), memberScript(`blocked by ${stem}`));
  }
  const s = sid('cap3');
  const a = await lib.run(JSON.stringify({ session_id: s, stop_hook_active: false }), { env, dir, members: ['native-msg-record'] });
  const b = await lib.run(JSON.stringify({ session_id: s, stop_hook_active: true }), { env, dir, members: ['redo-on-reject'] });
  const c = await lib.run(JSON.stringify({ session_id: s, stop_hook_active: true }), { env, dir, members: ['askpm-remind'] });
  const all = readRows(audit).filter((x) => x.session === s);
  const rel = all.filter((x) => x.verdict === 'release');
  return Boolean(a.stdout && JSON.parse(a.stdout).decision === 'block'
    && JSON.parse(b.stdout).decision === 'block' && c.stdout === ''
    && all.some((x) => x.verdict === 'block' && x.counter === 2)
    && rel.length === 1 && rel[0].gate === 'askpm-remind' && rel[0].counter === 2 && /^cap\(2\)/.test(rel[0].reason));
}
function scenarioWakeupRecount(cmd) { // E5: each new input clears the same-gate dedup and the cap
  const s = sid('e5'); const tp = transcript(s, CLEAN);
  fs.writeFileSync(CONFIG, JSON.stringify(CONFIG_TURN));
  const seqs = [false, true, true, false, true, true, false].map((active) => (stop(cmd, payloadOf(s, tp, active), envFor()).out ? 'B' : 'A'));
  return seqs.join('') === 'BAABAAB' && counter(s) === 1;
}
function scenarioFirstStopActiveTrue(cmd) { // E6 boundary: no state yet but the payload says re-entry -> counts from 0, so it still blocks once
  const s = sid('e6'); const tp = transcript(s, CLEAN);
  fs.writeFileSync(CONFIG, JSON.stringify(CONFIG_TURN));
  const a = stop(cmd, payloadOf(s, tp, true), envFor());
  return Boolean(a.json) && counter(s) === 1;
}
function scenarioFailOpen(cmd) { // C1: the aggregator itself breaks (live dir is a file) -> release + patrol notice, never a block
  const s = sid('c1'); const tp = transcript(s, ASK);
  const bad = path.join(SB, 'not-a-dir'); fs.writeFileSync(bad, 'x');
  fs.rmSync(PATROL, { force: true });
  const r = stop(cmd, payloadOf(s, tp, false), envFor({ AUTOPILOT_LIVE_DIR: bad }));
  return r.out === '' && readRows(PATROL).some((x) => x.kind === 'fail_open' && x.gate === 'stop-aggregator' && /^aggregator_failed/.test(x.reason) && typeof x.ts === 'string' && Number.isFinite(Date.parse(x.ts)));
}

const real = () => registeredCommand();

test('e2e positive block: one hit blocks, is charged once and audited', () => assert.ok(scenarioBlockOnce(real())));
test('e2e correct release: no hit -> silent, counter 0, one allow row', () => assert.ok(scenarioCleanAllow(real())));
test('e2e two hooks hit the same Stop -> ONE merged block, charged once, safety listed before consistency', () => assert.ok(scenarioTwoHitsOneCharge(real())));
test('e2e the 3rd Stop of one input is released (cap 2), audited as release/cap', async () => assert.ok(await scenarioThirdReleases(require('./stop-aggregator-lib.js'))));
test('tri-state: four consecutive unknown stops never block; each writes one unknown_allow audit row and no patrol alert', async () => {
  const { run } = require('./stop-aggregator-lib.js');
  const dir = path.join(SB, 'unk-member');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'pm-backlog-stop-gate.js'), 'process.stdout.write(JSON.stringify({decision:"block",stop_unknown:true,reason:"狀態未知（exit 3）。請重讀或查 counts。"})+"\\n")\n');
  const audit = path.join(SB, 'unk-audit.jsonl');
  const patrol = path.join(SB, 'unk-patrol.jsonl');
  fs.rmSync(audit, { force: true });
  fs.rmSync(patrol, { force: true });
  const live = path.join(SB, 'unk-live');
  fs.mkdirSync(live, { recursive: true });
  const env = envFor({ AUTOPILOT_STOP_AUDIT: audit, AUTOPILOT_PATROL_NOTICES: patrol, AUTOPILOT_LIVE_DIR: live });
  const s = sid('unk');
  for (let i = 0; i < 4; i += 1) {
    const r = await run(JSON.stringify({ session_id: s, stop_hook_active: i > 0 }), { env, dir, members: ['pm-backlog-stop-gate'] });
    assert.equal(r.stdout, '', `stop ${i} is allowed`);
  }
  const rows = fs.readFileSync(audit, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(rows.filter((x) => x.gate === 'pm-backlog-stop-gate' && x.verdict === 'unknown_allow').length, 4);
  assert.equal(rows.filter((x) => x.verdict === 'block' || x.verdict === 'unknown_stop').length, 0);
  assert.equal(rows.filter((x) => x.gate === 'stop-aggregator' && x.verdict === 'allow' && x.reason === 'unknown_allow' && x.counter === 0).length, 4);
  assert.ok(!fs.existsSync(patrol) || !/unknown_stop/.test(fs.readFileSync(patrol, 'utf8')));
});

// Total gate (hooks/lib/tri-state.js): a block must cite a read of the last 60 s. Fake members stand in for the real stems.
async function evidenceCase(tag, stem, memberOut) {
  const { run } = require('./stop-aggregator-lib.js');
  const dir = path.join(SB, `ev-${tag}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${stem}.js`), `process.stdout.write(JSON.stringify(${memberOut})+"\\n")\n`);
  const audit = path.join(SB, `ev-${tag}-audit.jsonl`);
  fs.rmSync(audit, { force: true });
  const live = path.join(SB, `ev-${tag}-live`);
  fs.mkdirSync(live, { recursive: true });
  const s = sid(tag);
  const envKey = `AUTOPILOT_HOOK_${stem.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
  const r = await run(JSON.stringify({ session_id: s, stop_hook_active: false }), { env: envFor({ AUTOPILOT_STOP_AUDIT: audit, AUTOPILOT_LIVE_DIR: live, [envKey]: '1' }), dir, members: [stem] });
  return { stdout: r.stdout, rows: fs.readFileSync(audit, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) };
}
test('tri-state total gate: fresh evidence blocks and the reason ends by citing the read; stale or missing evidence allows with unknown_allow', async () => {
  const freshOut = await evidenceCase('fresh', 'context-land-gate', '{decision:"block",reason:"單沒交件",evidence_at_ms:Date.now()-5000,evidence_source:"tasks.json"}');
  const j = JSON.parse(freshOut.stdout);
  assert.equal(j.decision, 'block');
  assert.match(j.reason, /單沒交件\n依據：tasks\.json 產生於 \d\d:\d\d:\d\d（5 秒前）\n/);
  assert.ok(freshOut.rows.some((x) => x.gate === 'context-land-gate' && x.verdict === 'block'));

  const stale = await evidenceCase('stale', 'context-land-gate', '{decision:"block",reason:"單沒交件",evidence_at_ms:Date.now()-61000,evidence_source:"tasks.json"}');
  assert.equal(stale.stdout, '', 'a 61 s old read cannot hold a Stop');
  const row = stale.rows.find((x) => x.gate === 'context-land-gate');
  assert.equal(row.verdict, 'unknown_allow');
  assert.match(row.reason, /evidence is 61 s old/);
  assert.ok(row.age_ms >= 61000);

  // A member that judges hub state only (requireEvidence) cannot block without citing a read at all.
  const bare = await evidenceCase('bare', 'pm-p0-stop-gate', '{decision:"block",reason:"P0 停滯"}');
  assert.equal(bare.stdout, '');
  assert.equal(bare.rows.find((x) => x.gate === 'pm-p0-stop-gate').verdict, 'unknown_allow');
  // A local-state member (no hub read) still blocks without evidence.
  const local = await evidenceCase('local', 'per-turn-gate', '{decision:"block",reason:"本地規則"}');
  assert.equal(JSON.parse(local.stdout).decision, 'block');
});
test('negative control: without the 60 s check a stale read blocks the Stop again', async () => {
  const tri = require('./lib/tri-state.js');
  const real = tri.judgeBlock;
  tri.judgeBlock = (m) => (m.unknown ? { verdict: 'unknown', why: 'x' } : { verdict: 'block' });
  try {
    const stale = await evidenceCase('stale-neg', 'context-land-gate', '{decision:"block",reason:"單沒交件",evidence_at_ms:Date.now()-61000,evidence_source:"tasks.json"}');
    assert.match(stale.stdout, /"decision":"block"/);
  } finally { tri.judgeBlock = real; }
});
test('A9 stop-class member hang: a timeout is unknown, the Stop is allowed and audited as unknown_allow', async () => {
  const { run } = require('./stop-aggregator-lib.js');
  const dir = path.join(SB, 'a9-stop-hang');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'askpm-remind.js'), 'setInterval(() => {}, 1000);\n');
  const audit = path.join(SB, 'a9-stop-audit.jsonl');
  const patrol = path.join(SB, 'a9-stop-patrol.jsonl');
  fs.rmSync(audit, { force: true });
  fs.rmSync(patrol, { force: true });
  const live = path.join(SB, 'a9-stop-live');
  fs.mkdirSync(live, { recursive: true });
  const env = envFor({
    AUTOPILOT_STOP_AUDIT: audit,
    AUTOPILOT_PATROL_NOTICES: patrol,
    AUTOPILOT_LIVE_DIR: live,
    AUTOPILOT_PATROL_ROLLUP_MS: '0',
    AUTOPILOT_STOP_MEMBER_TIMEOUT_MS: '80',
  });
  const s = sid('a9s');
  for (let i = 0; i < 3; i += 1) {
    const r = await run(JSON.stringify({ session_id: s, stop_hook_active: i > 0 }), { env, dir, members: ['askpm-remind'] });
    assert.equal(r.stdout, '', `stop ${i} is allowed`);
  }
  const rows = fs.readFileSync(audit, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const unknown = rows.filter((x) => x.gate === 'askpm-remind' && x.verdict === 'unknown_allow');
  assert.equal(unknown.length, 3);
  assert.match(unknown[0].reason, /unknown_allow: 成員 askpm-remind 逾時（timeout after 80ms）/);
  assert.equal(rows.filter((x) => x.verdict === 'unknown_stop' || x.verdict === 'block').length, 0);
});
test('A9 record-class member hang: timeout writes an unknown audit row and a patrol alert, and does not block', async () => {
  const { run } = require('./stop-aggregator-lib.js');
  const dir = path.join(SB, 'a9-rec-hang');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'native-msg-record.js'), 'setInterval(() => {}, 1000);\n');
  const audit = path.join(SB, 'a9-rec-audit.jsonl');
  const patrol = path.join(SB, 'a9-rec-patrol.jsonl');
  fs.rmSync(audit, { force: true });
  fs.rmSync(patrol, { force: true });
  const live = path.join(SB, 'a9-rec-live');
  fs.mkdirSync(live, { recursive: true });
  const env = envFor({
    AUTOPILOT_STOP_AUDIT: audit,
    AUTOPILOT_PATROL_NOTICES: patrol,
    AUTOPILOT_LIVE_DIR: live,
    AUTOPILOT_PATROL_ROLLUP_MS: '0',
    AUTOPILOT_STOP_MEMBER_TIMEOUT_MS: '80',
  });
  const s = sid('a9r');
  const r = await run(JSON.stringify({ session_id: s, stop_hook_active: false }), { env, dir, members: ['native-msg-record'] });
  assert.equal(r.stdout, '');
  const rows = fs.readFileSync(audit, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(rows.some((x) => x.gate === 'native-msg-record' && x.verdict === 'unknown' && /逾時/.test(x.reason) && /重讀或查 counts/.test(x.reason)));
  const alerts = fs.readFileSync(patrol, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(alerts.some((x) => x.gate === 'native-msg-record' && /native-msg-record/.test(x.reason) && /逾時|timeout/.test(x.reason)));
});
test('e2e operator offline: every fleet wake-up (new input) recounts from zero', () => assert.ok(scenarioWakeupRecount(real())));
test('e2e boundary: first Stop seen with stop_hook_active=true still counts from 0', () => assert.ok(scenarioFirstStopActiveTrue(real())));
test('e2e C1: aggregator failure releases and writes a patrol notice', () => assert.ok(scenarioFailOpen(real())));

// ---- negative controls: the same scenario against a broken copy must be RED ----
test('negative control: charging once per hook (not per block) is caught by the two-hits case', () => {
  assert.ok(!scenarioTwoHitsOneCharge(mutant('perhit', 'const blocks = before + 1;', 'const blocks = before + hits.length;')));
});
// A mutated copy of the lib, loaded fresh (mutantLib writes it; here it is required directly):
// for negative controls against the lib-level scenarios.
function mutatedLib(name, from, to) {
  const resolved = require.resolve(mutantLib(name, from, to));
  delete require.cache[resolved];
  return require(resolved);
}

test('negative control: no cap is caught by the 3rd-Stop case', async () => {
  assert.ok(!await scenarioThirdReleases(mutatedLib('nocap', 'if (before >= MAX_BLOCKS)', 'if (false)')));
});
test('negative control: never resetting on a new input is caught by the wake-up case', () => {
  assert.ok(!scenarioWakeupRecount(mutant('noreset', 'const newTurn = !payload || payload.stop_hook_active !== true;', 'const newTurn = false;')));
});
test('negative control: class order ignored (reverse member order) is caught by the ordering assertion', () => {
  assert.ok(!scenarioTwoHitsOneCharge(mutant('order', '(clsRank(a.stem) - clsRank(b.stem)) || (MEMBERS.indexOf(a.stem) - MEMBERS.indexOf(b.stem))', '(MEMBERS.indexOf(b.stem) - MEMBERS.indexOf(a.stem))')));
});
test('negative control: failing closed on an aggregator fault is caught by the C1 case', () => {
  assert.ok(!scenarioFailOpen(mutant('closed', "notifyPatrol(env, 'stop-aggregator', `aggregator_failed: ${e && e.message ? e.message : String(e)}`);\n    return { stdout: '', exit: 0 };", "notifyPatrol(env, 'stop-aggregator', `aggregator_failed: ${e && e.message ? e.message : String(e)}`);\n    return { stdout: '{\"decision\":\"block\",\"reason\":\"x\"}\\n', exit: 0 };")));
});
test('negative control: auditing a capped release as a block is caught by the 3rd-Stop case', async () => {
  assert.ok(!await scenarioThirdReleases(mutatedLib('norelease', "verdict: d.verdict === 'block' ? 'block' : 'release'", "verdict: 'block'")));
});

// ---- retired names (a seat that has not reloaded passes its old argument list to the new files) ----
const { RETIRED_STOP_MEMBERS } = require('./_shared/retired-hooks.js');

// The registered command with another member list, and a patrol file of its own so the once-per-day state starts empty.
function withMembers(cmd, names) { return `${cmd.slice(0, cmd.length - MEMBERS.join(' ').length)}${names.join(' ')}`; }
function ownPatrol(tag, extra = {}) {
  const dir = fs.mkdtempSync(path.join(SB, `${tag}-`));
  return { patrol: path.join(dir, 'patrol.jsonl'), env: envFor({ AUTOPILOT_PATROL_NOTICES: path.join(dir, 'patrol.jsonl'), ...extra }) };
}
const unknownRows = (f) => readRows(f).filter((r) => /unknown_member/.test(r.reason));

function scenarioOldRegistration(cmd) {
  const { patrol, env } = ownPatrol('retired');
  const old = [...RETIRED_STOP_MEMBERS, ...MEMBERS];
  const s = sid('retired'); const tp = transcript(s, ASK);
  fs.writeFileSync(CONFIG, JSON.stringify(CONFIG_TURN));
  const r = stop(withMembers(cmd, old), payloadOf(s, tp, false), env);
  fs.writeFileSync(CONFIG, '{}');
  return Boolean(r.json && r.json.decision === 'block' && /per-turn-gate/.test(r.json.reason) && !/owner-question-guard/.test(r.json.reason)
    && !/unknown_member/.test(r.stderr) && readRows(patrol).filter((x) => x.kind === 'fail_open').length === 0);
}

test('retired names in an old registration are skipped silently and the other members run', () => {
  assert.equal(RETIRED_STOP_MEMBERS.length, 8);
  assert.ok(scenarioOldRegistration(real()));
});

test('only retired names: empty output, exit 0, no notice', () => {
  const { patrol, env } = ownPatrol('only-retired');
  const s = sid('only'); const tp = transcript(s, ASK);
  const r = stop(withMembers(real(), RETIRED_STOP_MEMBERS), payloadOf(s, tp, false), env);
  assert.equal(r.out, '');
  assert.deepEqual(readRows(patrol), []);
});

test('an unknown name is reported once per seat and day, naming only that name', () => {
  const { patrol, env } = ownPatrol('unknown', { AUTOPILOT_FLEET_ADDRESS: 'ns/c/seat-a' });
  const cmd = withMembers(real(), [...RETIRED_STOP_MEMBERS, 'no-such-hook', ...MEMBERS]);
  const run = (e) => { const s = sid('unk'); return stop(cmd, payloadOf(s, transcript(s, QUOTE_OK), false), e); };
  assert.match(run(env).stderr, /unknown_member: no-such-hook\n/);
  assert.doesNotMatch(run(env).stderr, /unknown_member/);
  assert.deepEqual(unknownRows(patrol).map((r) => r.reason), ['unknown_member: no-such-hook']);
  run({ ...env, AUTOPILOT_FLEET_ADDRESS: 'ns/c/seat-b' });
  assert.deepEqual(unknownRows(patrol).map((r) => r.reason), ['unknown_member: no-such-hook', 'unknown_member: no-such-hook']);
});

test('an unknown name is reported every time when its state cannot be stored', () => {
  const { patrol, env } = ownPatrol('unk-ro');
  fs.mkdirSync(path.join(path.dirname(patrol), 'stop-unknown-members.json'));
  const cmd = withMembers(real(), ['no-such-hook', ...MEMBERS]);
  for (let i = 0; i < 2; i += 1) { const s = sid('ro'); stop(cmd, payloadOf(s, transcript(s, QUOTE_OK), false), env); }
  assert.equal(unknownRows(patrol).length, 2);
});

test('negative control: without the retired list an old registration reports unknown_member', () => {
  assert.ok(!scenarioOldRegistration(mutant('noretired', ' && !RETIRED_STOP_MEMBERS.includes(s)', '')));
});

test('no retired name is a current member', () => {
  assert.deepEqual(RETIRED_STOP_MEMBERS.filter((n) => MEMBERS.includes(n)), []);
});

function memberScript(reason) {
  if (!reason) return 'process.exit(0)\n';
  return `process.stdout.write(JSON.stringify({decision:"block",reason:${JSON.stringify(reason)}})+"\\n")\n`;
}

async function scenarioSameGateDedup(lib) {
  const dir = path.join(SB, `dedup-m-${sid('dir')}`);
  fs.mkdirSync(dir, { recursive: true });
  const audit = path.join(SB, `dedup-audit-${path.basename(dir)}.jsonl`);
  const env = envFor({ AUTOPILOT_STOP_AUDIT: audit });
  const s = sid('same');
  fs.writeFileSync(path.join(dir, 'askpm-remind.js'), memberScript('unsourced quote "the operator said it"'));
  const a = await lib.run(JSON.stringify({ session_id: s, stop_hook_active: false }), { env, dir, members: ['askpm-remind'] });
  const b = await lib.run(JSON.stringify({ session_id: s, stop_hook_active: true }), { env, dir, members: ['askpm-remind'] });
  const rows = readRows(audit).filter((x) => x.session === s && x.gate === 'askpm-remind');
  return Boolean(a.stdout && JSON.parse(a.stdout).decision === 'block' && b.stdout === ''
    && rows.length === 2 && rows[0].verdict === 'block' && rows[0].counter === 1
    && rows[1].verdict === 'release' && rows[1].reason === 'dedup' && rows[1].counter === 1);
}

async function scenarioTwoGatesBlock(lib) {
  const dir = path.join(SB, `twogate-${sid('dir')}`);
  fs.mkdirSync(dir, { recursive: true });
  const audit = path.join(SB, `twogate-audit-${path.basename(dir)}.jsonl`);
  const env = envFor({ AUTOPILOT_STOP_AUDIT: audit });
  const s = sid('two');
  const members = ['native-msg-record', 'askpm-remind'];
  fs.writeFileSync(path.join(dir, 'native-msg-record.js'), memberScript('unsourced quote'));
  fs.writeFileSync(path.join(dir, 'askpm-remind.js'), memberScript(null));
  const a = await lib.run(JSON.stringify({ session_id: s, stop_hook_active: false }), { env, dir, members });
  fs.writeFileSync(path.join(dir, 'native-msg-record.js'), memberScript(null));
  fs.writeFileSync(path.join(dir, 'askpm-remind.js'), memberScript('question: "請你確認" -> open a card'));
  const b = await lib.run(JSON.stringify({ session_id: s, stop_hook_active: true }), { env, dir, members });
  const rows = readRows(audit).filter((x) => x.session === s && x.verdict === 'block');
  return Boolean(a.stdout && b.stdout && JSON.parse(a.stdout).decision === 'block' && JSON.parse(b.stdout).decision === 'block'
    && rows.map((x) => x.gate).join(',') === 'native-msg-record,askpm-remind'
    && rows[0].counter === 1 && rows[1].counter === 2);
}

test('same gate blocks once, the 2nd Stop of the turn is released as dedup', async () => {
  assert.equal(await scenarioSameGateDedup(require('./stop-aggregator-lib.js')), true);
});
test('two different gates in one turn both block', async () => {
  assert.equal(await scenarioTwoGatesBlock(require('./stop-aggregator-lib.js')), true);
});
test('negative control: without same-gate dedup the 2nd Stop still blocks', async () => {
  const cmd = mutant('nodedup', 'seenSet.has(h.stem) ? deduped : fresh', 'fresh');
  assert.ok(cmd);
  const dir = path.join(SB, 'mut-nodedup');
  const resolved = require.resolve(path.join(dir, 'stop-aggregator-lib.js'));
  delete require.cache[resolved];
  assert.equal(await scenarioSameGateDedup(require(resolved)), false);
});

// ---- member-failure handling (C1 at member level) through the same spawn path, with fake members ----
test('a member that crashes or times out is released with a patrol notice; exit 2 counts as a block; others still decide', async () => {
  const { run } = require('./stop-aggregator-lib.js');
  const dir = path.join(SB, 'fake-members'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'native-msg-record.js'), 'process.exit(3)\n');
  fs.writeFileSync(path.join(dir, 'redo-on-reject.js'), 'process.stderr.write("fix the thing");process.exit(2)\n');
  fs.writeFileSync(path.join(dir, 'askpm-remind.js'), 'process.stdout.write(JSON.stringify({decision:"block",reason:"intake missing"})+"\\n")\n');
  const s = sid('mf');
  // Private patrol file and rollup off: the suite shares PATROL and one live rollup window, so a
  // parallel fail-open (opened once pm-p0 joined the member list and e2e overlap grew) suppressed this line.
  const patrol = path.join(SB, `mf-patrol-${s}.jsonl`);
  fs.rmSync(patrol, { force: true });
  const env = envFor({ AUTOPILOT_PATROL_NOTICES: patrol, AUTOPILOT_PATROL_ROLLUP_MS: '0' }); Object.assign(process.env, env);
  const r = await run(JSON.stringify({ session_id: s, stop_hook_active: false }), { env, dir, members: ['native-msg-record', 'redo-on-reject', 'askpm-remind'] });
  const j = JSON.parse(r.stdout);
  assert.equal(j.decision, 'block');
  assert.match(j.reason, /1\. \[redo-on-reject\] fix the thing/);
  assert.match(j.reason, /2\. \[askpm-remind\] intake missing/);
  assert.ok(readRows(patrol).some((x) => x.kind === 'fail_open' && x.gate === 'native-msg-record' && /^member_failed/.test(x.reason)));
  assert.ok(rowsOf(s).some((x) => x.gate === 'native-msg-record' && x.verdict === 'release' && /member_error/.test(x.reason)));
});

test('fail-open patrol rollup: ten member_failed in one window append one line; the next after expiry appends one rollup', () => {
  const { notifyPatrol } = require('./stop-aggregator-lib.js');
  const patrol = path.join(SB, 'rollup-patrol.jsonl');
  const state = path.join(SB, 'patrol-rollup.json');
  fs.rmSync(patrol, { force: true });
  fs.rmSync(state, { force: true });
  const base = { HOME: SB, AUTOPILOT_PATROL_NOTICES: patrol, AUTOPILOT_PATROL_ROLLUP_STATE: state, AUTOPILOT_FLEET_ADDRESS: 'ns/c/pm--claude' };
  for (let i = 0; i < 6; i++) notifyPatrol(base, 'native-msg-record', `member_failed: timeout ${i}`, '01M8TASKAAAAAAAAAAAAAAAAA1');
  for (let i = 0; i < 4; i++) notifyPatrol(base, 'askpm-remind', `member_failed: timeout b${i}`);
  let rows = readRows(patrol);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].gate, 'native-msg-record');
  assert.equal(rows[0].kind, 'fail_open');
  assert.match(rows[0].reason, /^member_failed: timeout 0$/);
  const st = JSON.parse(fs.readFileSync(state, 'utf8'));
  assert.equal(st.suppressed['native-msg-record'].n, 5);
  assert.equal(st.suppressed['askpm-remind'].n, 4);
  st.window_start_ms = Date.now() - 3600001;
  fs.writeFileSync(state, JSON.stringify(st));
  notifyPatrol(base, 'askpm-remind', 'member_failed: timeout last-one-reason');
  rows = readRows(patrol);
  assert.equal(rows.length, 2);
  assert.equal(rows[1].gate, 'rollup');
  assert.equal(rows[1].kind, 'fail_open');
  assert.equal(rows[1].reason, 'rollup 60m: 10 fail-open; members: askpm-remind x5, native-msg-record x5; last: member_failed: timeout last-one-reason');
  const opened = JSON.parse(fs.readFileSync(state, 'utf8'));
  assert.deepEqual(opened.suppressed, {});
  opened.window_start_ms = Date.now() - 3600001;
  fs.writeFileSync(state, JSON.stringify(opened));
  notifyPatrol(base, 'askpm-remind', 'member_failed: alone');
  rows = readRows(patrol);
  assert.equal(rows.length, 3);
  assert.equal(rows[2].gate, 'askpm-remind');
  assert.equal(rows[2].reason, 'member_failed: alone');
});

test('fail-open patrol rollup off (AUTOPILOT_PATROL_ROLLUP_MS=0) appends one line per event', () => {
  const { notifyPatrol } = require('./stop-aggregator-lib.js');
  const patrol = path.join(SB, 'rollup-off-patrol.jsonl');
  const state = path.join(SB, 'patrol-rollup-off.json');
  fs.rmSync(patrol, { force: true });
  fs.rmSync(state, { force: true });
  const base = { HOME: SB, AUTOPILOT_PATROL_NOTICES: patrol, AUTOPILOT_PATROL_ROLLUP_STATE: state, AUTOPILOT_PATROL_ROLLUP_MS: '0', AUTOPILOT_FLEET_ADDRESS: 'ns/c/pm--claude' };
  for (let i = 0; i < 6; i++) notifyPatrol(base, 'native-msg-record', `member_failed: timeout ${i}`);
  for (let i = 0; i < 4; i++) notifyPatrol(base, 'askpm-remind', `member_failed: timeout b${i}`);
  const rows = readRows(patrol);
  assert.equal(rows.length, 10);
  assert.ok(rows.every((x) => x.kind === 'fail_open' && x.gate !== 'rollup'));
  assert.equal(fs.existsSync(state), false);
});

test('fail-open patrol rollup: a damaged state file appends every line', () => {
  const { notifyPatrol } = require('./stop-aggregator-lib.js');
  const patrol = path.join(SB, 'rollup-bad-patrol.jsonl');
  const state = path.join(SB, 'patrol-rollup-bad.json');
  fs.rmSync(patrol, { force: true });
  fs.writeFileSync(state, '{');
  const base = { HOME: SB, AUTOPILOT_PATROL_NOTICES: patrol, AUTOPILOT_PATROL_ROLLUP_STATE: state, AUTOPILOT_FLEET_ADDRESS: 'ns/c/pm--claude' };
  notifyPatrol(base, 'native-msg-record', 'member_failed: a');
  notifyPatrol(base, 'askpm-remind', 'member_failed: b');
  const rows = readRows(patrol);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].gate, 'native-msg-record');
  assert.equal(rows[1].gate, 'askpm-remind');
  assert.equal(fs.readFileSync(state, 'utf8'), '{');
});

function mutantLib(name, from, to) {
  assert.ok(LIB_SRC.includes(from), `mutation anchor present for ${name}`);
  const dir = path.join(SB, `mutlib-${name}`);
  fs.mkdirSync(dir, { recursive: true });
  const lib = LIB_SRC.replace(from, to)
    .replace(/require\('\.\/live-session-lib\.js'\)/g, `require(${JSON.stringify(path.join(HOOKS, 'live-session-lib.js'))})`)
    .replace(/require\('\.\/lib\/tri-state\.js'\)/g, `require(${JSON.stringify(path.join(HOOKS, 'lib', 'tri-state.js'))})`)
    .replace(/require\('\.\/_shared\/gate-registry\.js'\)/g, `require(${JSON.stringify(path.join(HOOKS, '_shared', 'gate-registry.js'))})`)
    .replace(/require\('\.\/_shared\/hook-log\.js'\)/g, `require(${JSON.stringify(path.join(HOOKS, '_shared', 'hook-log.js'))})`)
    .replace(/require\('\.\/_shared\/retired-hooks\.js'\)/g, `require(${JSON.stringify(path.join(HOOKS, '_shared', 'retired-hooks.js'))})`)
    .replace(/require\('\.\/_shared\/proc-row\.js'\)/g, `require(${JSON.stringify(path.join(HOOKS, '_shared', 'proc-row.js'))})`)
    .replace(/require\('\.\/_shared\/opt-in\.js'\)/g, `require(${JSON.stringify(path.join(HOOKS, '_shared', 'opt-in.js'))})`)
    .replace(/require\('\.\.\/scripts\/lib\/live-state-dir\.js'\)/g, `require(${JSON.stringify(path.join(REPO, 'scripts', 'lib', 'live-state-dir.js'))})`);
  const file = path.join(dir, 'stop-aggregator-lib.js');
  fs.writeFileSync(file, lib);
  return file;
}

const REAL_LIB = path.join(HOOKS, 'stop-aggregator-lib.js');

function waitExists(file, ms) {
  const deadline = Date.now() + ms;
  return new Promise((resolve) => {
    const tick = () => {
      if (fs.existsSync(file)) { resolve(true); return; }
      if (Date.now() >= deadline) { resolve(false); return; }
      setTimeout(tick, 5);
    };
    tick();
  });
}

// Two processes, one notify each, started together. A window holds a single new line only when the state update is locked.
// opts.rendezvous is only for the unlocked negative control: the mutant waits after both have read a missing state.
async function scenarioRollupRace(libFile, opts) {
  const rendezvous = Boolean(opts && opts.rendezvous);
  const tag = path.basename(path.dirname(libFile));
  const patrol = path.join(SB, `race-${tag}.jsonl`);
  const state = path.join(SB, `race-${tag}.json`);
  const start = path.join(SB, `race-${tag}.start`);
  const rdvDir = path.join(SB, `race-${tag}.rdv`);
  const ready = [0, 1].map((i) => path.join(SB, `race-${tag}.${i}.ready`));
  const done = [0, 1].map((i) => path.join(SB, `race-${tag}.${i}.done`));
  for (const p of [patrol, state, start, ...ready, ...done]) fs.rmSync(p, { force: true });
  fs.rmSync(rdvDir, { recursive: true, force: true });
  if (rendezvous) fs.mkdirSync(rdvDir, { recursive: true });
  const base = { HOME: SB, AUTOPILOT_PATROL_NOTICES: patrol, AUTOPILOT_PATROL_ROLLUP_STATE: state, AUTOPILOT_FLEET_ADDRESS: 'ns/c/pm--claude' };
  const code = `
    const fs = require('fs');
    const { notifyPatrol } = require(${JSON.stringify(libFile)});
    const ready = process.argv[1];
    const start = process.argv[2];
    const done = process.argv[3];
    const base = JSON.parse(process.argv[4]);
    fs.writeFileSync(ready, '1');
    const deadline = Date.now() + 10000;
    while (!fs.existsSync(start)) {
      if (Date.now() > deadline) process.exit(2);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
    notifyPatrol(base, 'native-msg-record', 'member_failed: race');
    fs.writeFileSync(done, '1');
  `;
  const kids = [0, 1].map((i) => spawn(process.execPath, ['-e', code, ready[i], start, done[i], JSON.stringify(base)], {
    stdio: 'ignore',
    env: {
      ...process.env,
      ...(rendezvous ? { AUTOPILOT_PATROL_RACE_RDV: rdvDir, AUTOPILOT_PATROL_RACE_ID: String(i) } : {}),
    },
  }));
  const opened = (await Promise.all(ready.map((p) => waitExists(p, 5000)))).every(Boolean);
  fs.writeFileSync(start, 'go\n');
  const finished = (await Promise.all(done.map((p) => waitExists(p, 10000)))).every(Boolean);
  for (const p of kids) { if (p.exitCode === null) { try { p.kill('SIGKILL'); } catch { /* gone */ } } }
  if (!opened || !finished) return opts && opts.rows ? -1 : false;
  const rows = readRows(patrol);
  if (opts && opts.rows) return rows.length;
  return rows.length === 1 && rows[0].gate === 'native-msg-record' && rows[0].kind === 'fail_open';
}

function scenarioExpiryEmpty(libFile) {
  const { notifyPatrol } = require(libFile);
  const tag = path.basename(path.dirname(libFile));
  const patrol = path.join(SB, `empty-exp-${tag}.jsonl`);
  const state = path.join(SB, `empty-exp-${tag}.json`);
  fs.rmSync(patrol, { force: true });
  fs.writeFileSync(state, JSON.stringify({ window_start_ms: Date.now() - 3600001, suppressed: {} }));
  const base = { HOME: SB, AUTOPILOT_PATROL_NOTICES: patrol, AUTOPILOT_PATROL_ROLLUP_STATE: state, AUTOPILOT_FLEET_ADDRESS: 'ns/c/pm--claude' };
  notifyPatrol(base, 'askpm-remind', 'member_failed: alone');
  const rows = readRows(patrol);
  const st = JSON.parse(fs.readFileSync(state, 'utf8'));
  return rows.length === 1 && rows[0].gate === 'askpm-remind' && rows[0].reason === 'member_failed: alone'
    && !rows.some((r) => r.gate === 'rollup') && Object.keys(st.suppressed).length === 0 && Date.now() - st.window_start_ms < 10000;
}

function scenarioCorruptCounts(libFile) {
  const { notifyPatrol } = require(libFile);
  const tag = path.basename(path.dirname(libFile));
  const bad = [
    { window_start_ms: Date.now(), suppressed: { 'native-msg-record': { n: 1.5, reasons: [] } } },
    { window_start_ms: Date.now(), suppressed: { 'native-msg-record': { n: -1, reasons: [] } } },
    { window_start_ms: Date.now(), suppressed: { 'native-msg-record': { n: '2', reasons: [] } } },
    { window_start_ms: Date.now(), suppressed: { 'native-msg-record': null } },
  ];
  return bad.every((state, i) => {
    const patrol = path.join(SB, `corrupt-${tag}-${i}.jsonl`);
    const file = path.join(SB, `corrupt-${tag}-${i}.json`);
    fs.rmSync(patrol, { force: true });
    const raw = JSON.stringify(state);
    fs.writeFileSync(file, raw);
    const base = { HOME: SB, AUTOPILOT_PATROL_NOTICES: patrol, AUTOPILOT_PATROL_ROLLUP_STATE: file, AUTOPILOT_FLEET_ADDRESS: 'ns/c/pm--claude' };
    notifyPatrol(base, 'askpm-remind', 'member_failed: a');
    notifyPatrol(base, 'askpm-remind', 'member_failed: b');
    const rows = readRows(patrol);
    return rows.length === 2 && rows[0].gate === 'askpm-remind' && rows[1].gate === 'askpm-remind' && fs.readFileSync(file, 'utf8') === raw;
  });
}

function scenarioUnwritable(libFile) {
  const { notifyPatrol } = require(libFile);
  const tag = path.basename(path.dirname(libFile));
  const dir = path.join(SB, `uw-${tag}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const state = path.join(dir, 'state.json');
  const patrol = path.join(SB, `uw-${tag}.jsonl`);
  fs.rmSync(patrol, { force: true });
  const raw = JSON.stringify({ window_start_ms: Date.now() - 3600001, suppressed: { 'native-msg-record': { n: 4, reasons: ['a'] } } });
  fs.writeFileSync(state, raw);
  fs.mkdirSync(`${state}.${process.pid}.tmp`);
  const base = { HOME: SB, AUTOPILOT_PATROL_NOTICES: patrol, AUTOPILOT_PATROL_ROLLUP_STATE: state, AUTOPILOT_FLEET_ADDRESS: 'ns/c/pm--claude' };
  notifyPatrol(base, 'askpm-remind', 'member_failed: one');
  notifyPatrol(base, 'askpm-remind', 'member_failed: two');
  const rows = readRows(patrol);
  return rows.length === 2 && rows.every((r) => r.gate === 'askpm-remind' && r.kind === 'fail_open')
    && !rows.some((r) => r.gate === 'rollup') && fs.readFileSync(state, 'utf8') === raw;
}

function scenarioRollupCounts(libFile) {
  const { notifyPatrol } = require(libFile);
  const tag = path.basename(path.dirname(libFile));
  const patrol = path.join(SB, `counts-${tag}.jsonl`);
  const state = path.join(SB, `counts-${tag}.json`);
  fs.rmSync(patrol, { force: true });
  const suppressed = {};
  let pending = 0;
  for (let i = 0; i < 30; i++) {
    const n = 30 - i;
    suppressed[`gate-member-${String(i).padStart(2, '0')}-padname`] = { n, reasons: [] };
    pending += n;
  }
  fs.writeFileSync(state, JSON.stringify({ window_start_ms: Date.now() - 3600001, suppressed }));
  const base = { HOME: SB, AUTOPILOT_PATROL_NOTICES: patrol, AUTOPILOT_PATROL_ROLLUP_STATE: state, AUTOPILOT_FLEET_ADDRESS: 'ns/c/pm--claude' };
  notifyPatrol(base, 'gate-member-99-padname', 'member_failed: last-reason-text');
  const rows = readRows(patrol);
  if (rows.length !== 1 || rows[0].gate !== 'rollup' || rows[0].reason.length > 500) return false;
  const total = pending + 1;
  const m = rows[0].reason.match(/^rollup 60m: (\d+) fail-open; members: (.*); last: member_failed: last-reason-text$/);
  if (!m || Number(m[1]) !== total) return false;
  const body = m[2];
  const rest = body.match(/其餘 (\d+) 個成員共 (\d+) 次$/);
  if (!rest) return false;
  const head = body.slice(0, body.length - rest[0].length).replace(/, $/, '');
  const shown = head ? head.split(', ') : [];
  let shownSum = 0;
  const counts = [];
  for (const part of shown) {
    const mm = part.match(/^(gate-member-\d\d-padname) x(\d+)$/);
    if (!mm) return false;
    const n = Number(mm[2]);
    shownSum += n;
    counts.push(n);
  }
  if (shownSum + Number(rest[2]) !== total) return false;
  if (Number(rest[1]) + shown.length !== 31) return false;
  if (counts[0] !== 30) return false;
  for (let i = 1; i < counts.length; i++) if (counts[i] > counts[i - 1]) return false;
  return true;
}

test('fail-open patrol rollup: two children in one window append only one line', async () => {
  assert.equal(await scenarioRollupRace(REAL_LIB), true);
});
test('negative control: rollup without the state lock lets two children append two lines', async () => {
  const lib = mutantLib('nolock', `function withRollupLock(stateFile, fn) {
  const held = acquireRollupLock(stateFile);
  if (!held) return false;
  try { fn(); return true; } finally { releaseRollupLock(held); }
}`, `function withRollupLock(stateFile, fn) {
  fn();
  return true;
}`);
  const srcPath = lib;
  const loadedAnchor = '      const loaded = loadRollupState(stateFile);\n';
  let src = fs.readFileSync(srcPath, 'utf8');
  assert.ok(src.includes(loadedAnchor));
  src = src.replace(loadedAnchor, `${loadedAnchor}      if (loaded.missing && process.env.AUTOPILOT_PATROL_RACE_RDV && process.env.AUTOPILOT_PATROL_RACE_ID) {
        const rdvDir = process.env.AUTOPILOT_PATROL_RACE_RDV;
        const rdvId = process.env.AUTOPILOT_PATROL_RACE_ID;
        fs.writeFileSync(path.join(rdvDir, rdvId), '1');
        const rdvPeer = rdvId === '0' ? '1' : '0';
        const rdvDeadline = Date.now() + 2000;
        while (!fs.existsSync(path.join(rdvDir, rdvPeer))) {
          if (Date.now() >= rdvDeadline) break;
          sleepMs(5);
        }
      }
`);
  fs.writeFileSync(srcPath, src);
  assert.equal(await scenarioRollupRace(lib, { rendezvous: true, rows: true }), 2);
});

test('rollup lock: a holder paused past the wait is not stolen; the waiter appends its own row', async () => {
  const { notifyPatrol } = require(REAL_LIB);
  const patrol = path.join(SB, 'lock-held-patrol.jsonl');
  const state = path.join(SB, 'lock-held.json');
  const lock = `${state}.lock`;
  const ready = path.join(SB, 'lock-held.ready');
  for (const p of [patrol, state, lock, ready]) fs.rmSync(p, { force: true });
  const holder = spawn(process.execPath, ['-e', `
    const fs = require('fs');
    const fd = fs.openSync(process.argv[1], 'wx', 0o600);
    fs.writeSync(fd, 'holder-token');
    fs.writeFileSync(process.argv[2], '1');
    setInterval(() => {}, 1000);
  `, lock, ready], { stdio: 'ignore' });
  assert.equal(await waitExists(ready, 5000), true);
  process.kill(holder.pid, 'SIGSTOP');
  const before = fs.readFileSync(lock, 'utf8');
  const base = { HOME: SB, AUTOPILOT_PATROL_NOTICES: patrol, AUTOPILOT_PATROL_ROLLUP_STATE: state, AUTOPILOT_FLEET_ADDRESS: 'ns/c/pm--claude' };
  const started = Date.now();
  notifyPatrol(base, 'native-msg-record', 'member_failed: waited');
  const elapsed = Date.now() - started;
  try { process.kill(holder.pid, 'SIGCONT'); } catch { /* gone */ }
  try { holder.kill('SIGKILL'); } catch { /* gone */ }
  const rows = readRows(patrol);
  assert.ok(elapsed >= 200);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].gate, 'native-msg-record');
  assert.equal(fs.readFileSync(lock, 'utf8'), before);
  assert.equal(fs.existsSync(state), false);
});

test('rollup lock: a lock older than 10s is cleared and the event takes the state path', () => {
  const { notifyPatrol } = require(REAL_LIB);
  const patrol = path.join(SB, 'lock-stale-patrol.jsonl');
  const state = path.join(SB, 'lock-stale.json');
  const lock = `${state}.lock`;
  fs.rmSync(patrol, { force: true });
  fs.rmSync(state, { force: true });
  fs.mkdirSync(path.dirname(state), { recursive: true });
  fs.writeFileSync(lock, '2147483646.deadbeef');
  const old = (Date.now() - 11000) / 1000;
  fs.utimesSync(lock, old, old);
  const base = { HOME: SB, AUTOPILOT_PATROL_NOTICES: patrol, AUTOPILOT_PATROL_ROLLUP_STATE: state, AUTOPILOT_FLEET_ADDRESS: 'ns/c/pm--claude' };
  notifyPatrol(base, 'native-msg-record', 'member_failed: stale');
  const rows = readRows(patrol);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].gate, 'native-msg-record');
  assert.equal(fs.existsSync(lock), false);
  const st = JSON.parse(fs.readFileSync(state, 'utf8'));
  assert.equal(typeof st.window_start_ms, 'number');
});

test('rollup lock: an old lock whose holder pid is alive is not cleared; the event appends its own row', () => {
  const { notifyPatrol } = require(REAL_LIB);
  const patrol = path.join(SB, 'lock-live-patrol.jsonl');
  const state = path.join(SB, 'lock-live.json');
  const lock = `${state}.lock`;
  fs.rmSync(patrol, { force: true });
  fs.rmSync(state, { force: true });
  fs.mkdirSync(path.dirname(state), { recursive: true });
  fs.writeFileSync(lock, `${process.pid}.livetoken`);
  const old = (Date.now() - 60000) / 1000;
  fs.utimesSync(lock, old, old);
  const base = { HOME: SB, AUTOPILOT_PATROL_NOTICES: patrol, AUTOPILOT_PATROL_ROLLUP_STATE: state, AUTOPILOT_FLEET_ADDRESS: 'ns/c/pm--claude' };
  notifyPatrol(base, 'native-msg-record', 'member_failed: live holder');
  assert.equal(readRows(patrol).length, 1);
  assert.equal(fs.readFileSync(lock, 'utf8'), `${process.pid}.livetoken`);
  fs.rmSync(lock, { force: true });
});

test('rollup lock: release does not unlink a successor lock', () => {
  const { acquireRollupLock, releaseRollupLock } = require(REAL_LIB);
  const state = path.join(SB, 'lock-successor.json');
  fs.rmSync(state, { force: true });
  fs.rmSync(`${state}.lock`, { force: true });
  const held = acquireRollupLock(state);
  assert.ok(held);
  fs.unlinkSync(held.lock);
  fs.writeFileSync(held.lock, 'successor-token', { mode: 0o600 });
  releaseRollupLock(held);
  assert.equal(fs.readFileSync(held.lock, 'utf8'), 'successor-token');
});

test('fail-open patrol rollup: an expired window with nothing suppressed appends a normal line and opens a new window', () => {
  assert.equal(scenarioExpiryEmpty(REAL_LIB), true);
});
test('negative control: emitting a rollup when the expired window suppressed nothing is red', () => {
  const lib = mutantLib('empty-rollup', 'if (!loaded.missing && pending > 0)', 'if (!loaded.missing)');
  assert.equal(scenarioExpiryEmpty(lib), false);
});

test('fail-open patrol rollup: a non-integer, negative, or non-object count is damaged state and appends every line', () => {
  assert.equal(scenarioCorruptCounts(REAL_LIB), true);
});
test('negative control: accepting a fractional suppressed count is red', () => {
  const lib = mutantLib('frac-n', 'if (!Number.isInteger(slot.n) || slot.n < 0) return { corrupt: true };', 'if (!Number.isFinite(slot.n) || slot.n < 0) return { corrupt: true };');
  assert.equal(scenarioCorruptCounts(lib), false);
});

test('fail-open patrol rollup: a state file that cannot be replaced appends each event and does not repeat a rollup', () => {
  assert.equal(scenarioUnwritable(REAL_LIB), true);
});
test('negative control: delivering the rollup when the new window cannot be stored is red', () => {
  const lib = mutantLib('rewrite-rollup', '/* unwritable-state: per-line, never repeat the rollup */ deliver(original); return;', '/* unwritable-state: per-line, never repeat the rollup */ deliver(rolled); return;');
  assert.equal(scenarioUnwritable(lib), false);
});

test('fail-open patrol rollup: many members keep the full total, top counts, and a remainder clause inside 500 chars', () => {
  assert.equal(scenarioRollupCounts(REAL_LIB), true);
});
test('negative control: dropping the remainder clause from a long rollup is red', () => {
  const lib = mutantLib('cut-members', '其餘 ${rest.length} 個成員共 ${rest.reduce((s, [, n]) => s + n, 0)} 次', '');
  assert.equal(scenarioRollupCounts(lib), false);
});

test('slow hub: Stop reminders share one short cold-read budget and never block', async () => {
  const { run } = require('./stop-aggregator-lib.js');
  const slowBin = path.join(SB, 'slow-fleet.sh');
  const callsLog = path.join(SB, 'slow-fleet-calls.log');
  fs.rmSync(callsLog, { force: true });
  fs.writeFileSync(slowBin, '#!/bin/sh\necho "$*" >> "$SLOW_FLEET_LOG"\nsleep 3\n', { mode: 0o755 });
  const audit = path.join(SB, 'slow-audit.jsonl');
  const live = path.join(SB, 'slow-live');
  fs.rmSync(audit, { force: true });
  fs.rmSync(live, { recursive: true, force: true });
  fs.mkdirSync(live, { recursive: true });
  const s = sid('slow-budget');
  const tp = transcript(s, CLEAN);
  const env = envFor({
    AUTOPILOT_STOP_AUDIT: audit,
    AUTOPILOT_LIVE_DIR: live,
    AUTOPILOT_FLEET_ADDRESS: 'cookys/hostx/pm--claude',
    FLEET_BIN: slowBin,
    SLOW_FLEET_LOG: callsLog,
  });
  const t0 = Date.now();
  const r = await run(JSON.stringify(payloadOf(s, tp, false)), { env, dir: HOOKS, members: ['pm-p0-stop-gate', 'pm-backlog-stop-gate'] });
  const elapsed = Date.now() - t0;
  assert.equal(r.stdout, '', 'slow-hub Stop reminders never block');
  assert.ok(elapsed < 700, `shared 200 ms cold-read budget must finish well under 700 ms (got ${elapsed} ms)`);
  const rows = readRows(audit).filter((x) => x.session === s);
  assert.ok(rows.some((x) => x.gate === 'pm-p0-stop-gate' && x.verdict === 'unknown_allow'));
  assert.ok(rows.some((x) => x.gate === 'pm-backlog-stop-gate' && x.verdict === 'unknown_allow'));

  // An already-spent shared deadline starts zero fleet processes and allows immediately.
  fs.rmSync(callsLog, { force: true });
  const s2 = sid('slow-spent');
  const r2 = await run(JSON.stringify(payloadOf(s2, tp, false)), {
    env: { ...env, AUTOPILOT_STOP_REMINDER_DEADLINE_MS: String(Date.now() - 10) },
    dir: HOOKS,
    members: ['pm-p0-stop-gate', 'pm-backlog-stop-gate'],
  });
  assert.equal(r2.stdout, '');
  assert.equal(fs.existsSync(callsLog), false, 'spent shared deadline must not start any fleet read');
});

// Batch-D teardown: an unreloaded seat's argv still names owner-question-guard. It must be
// skipped silently — never spawned, no notice, the other members run in their given order.
test('retired member in the argv: skipped silently, the rest run in order', async () => {
  const { run } = require('./stop-aggregator-lib.js');
  assert.ok(RETIRED_STOP_MEMBERS.includes('owner-question-guard'));
  const dir = path.join(SB, `retired-${sid('dir')}`);
  fs.mkdirSync(dir, { recursive: true });
  const audit = path.join(SB, `retired-audit-${path.basename(dir)}.jsonl`);
  const patrol = path.join(SB, `retired-patrol-${path.basename(dir)}.jsonl`);
  const env = envFor({ AUTOPILOT_STOP_AUDIT: audit, AUTOPILOT_PATROL_NOTICES: patrol });
  const marker = path.join(dir, 'spawned.log');
  fs.writeFileSync(path.join(dir, 'owner-question-guard.js'), `require('fs').appendFileSync(${JSON.stringify(marker)}, 'oqg\\n');\n`);
  fs.writeFileSync(path.join(dir, 'redo-on-reject.js'), `require('fs').appendFileSync(${JSON.stringify(marker)}, 'ror\\n');\nprocess.stdout.write(JSON.stringify({decision:"block",reason:"ror hit"})+"\\n")\n`);
  fs.writeFileSync(path.join(dir, 'native-msg-record.js'), `require('fs').appendFileSync(${JSON.stringify(marker)}, 'nmr\\n');\nprocess.stdout.write(JSON.stringify({decision:"block",reason:"nmr hit"})+"\\n")\n`);
  const s = sid('retired');
  const r = await run(JSON.stringify({ session_id: s, stop_hook_active: false }), { env, dir, members: ['native-msg-record', 'owner-question-guard', 'redo-on-reject'] });
  assert.equal(r.exit, 0);
  assert.deepEqual(fs.readFileSync(marker, 'utf8').split('\n').filter(Boolean).sort(), ['nmr', 'ror'], 'the retired stem is never spawned; the others all run');
  // the merge order is unchanged: safety (native-msg-record) lists before consistency (redo-on-reject)
  const reason = JSON.parse(r.stdout).reason;
  assert.ok(reason.indexOf('native-msg-record') < reason.indexOf('redo-on-reject'), reason);
  const arows = readRows(audit).filter((x) => x.session === s);
  assert.ok(arows.some((x) => x.gate === 'redo-on-reject' && x.verdict === 'block'));
  assert.ok(arows.every((x) => x.gate !== 'owner-question-guard'), 'no audit row for the retired member');
  assert.equal(fs.existsSync(patrol) && /owner-question-guard/.test(fs.readFileSync(patrol, 'utf8')), false, 'no patrol notice for the retired member');
});

test('negative control: removing the retired-member skip makes the silent-skip case red', async () => {
  // Mutant 1: the retired name loses its silence -> the unknown_member notice fires.
  const lib = mutatedLib('retired-skip', ' && !RETIRED_STOP_MEMBERS.includes(s)', '');
  const dir = path.join(SB, 'retired-mut');
  fs.mkdirSync(dir, { recursive: true });
  const audit = path.join(SB, 'retired-mut-audit.jsonl');
  const patrol = path.join(SB, 'retired-mut-patrol.jsonl');
  const env = envFor({ AUTOPILOT_STOP_AUDIT: audit, AUTOPILOT_PATROL_NOTICES: patrol });
  fs.writeFileSync(path.join(dir, 'owner-question-guard.js'), 'process.exit(0)\n');
  const s = sid('retired-mut');
  await lib.run(JSON.stringify({ session_id: s, stop_hook_active: false }), { env, dir, members: ['owner-question-guard'] });
  assert.match(fs.readFileSync(patrol, 'utf8'), /unknown_member: owner-question-guard/);

  // Mutant 2: the retired name is wired back into MEMBERS -> the member runs again (it shows up
  // in the audit; with the real lib there is no owner-question-guard row at all).
  const lib2 = mutatedLib('retired-run', "'redo-on-reject', 'askpm-remind'", "'redo-on-reject', 'owner-question-guard', 'askpm-remind'");
  const marker = path.join(dir, 'spawned.log');
  fs.writeFileSync(path.join(dir, 'owner-question-guard.js'), `require('fs').appendFileSync(${JSON.stringify(marker)}, 'oqg\\n');\n`);
  const s2 = sid('retired-mut-2');
  const r2 = await lib2.run(JSON.stringify({ session_id: s2, stop_hook_active: false }), { env, dir, members: ['owner-question-guard'] });
  assert.equal(r2.exit, 0);
  assert.ok(readRows(audit).some((x) => x.session === s2 && x.gate === 'owner-question-guard'), 'without the retirement the member file is run');
});

test('an explicit list of only unknown names returns empty after one patrol notice', async () => {
  const { run } = require('./stop-aggregator-lib.js');
  const patrol = path.join(SB, 'unknown-only-patrol.jsonl');
  fs.rmSync(patrol, { force: true });
  const env = envFor({ AUTOPILOT_PATROL_NOTICES: patrol });
  const r = await run('{}', { env, dir: HOOKS, members: ['never-a-hook-1', 'never-a-hook-2'] });
  assert.equal(r.stdout, '');
  assert.equal(r.exit, 0);
  const rows = readRows(patrol);
  assert.equal(rows.length, 1);
  assert.match(rows[0].reason, /unknown_member: never-a-hook-1,never-a-hook-2/);
});

test('a stubbed remaining member still blocks when the argv also names an unknown member', async () => {
  const { run } = require('./stop-aggregator-lib.js');
  const dir = path.join(SB, 'skip-stub');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'askpm-remind.js'), 'process.stdout.write(JSON.stringify({decision:"block",reason:"stub still runs"})+"\\n")\n');
  const patrol = path.join(SB, 'skip-stub-patrol.jsonl');
  fs.rmSync(patrol, { force: true });
  const s = sid('skipstub');
  const env = envFor({ AUTOPILOT_PATROL_NOTICES: patrol });
  const r = await run(JSON.stringify({ session_id: s, stop_hook_active: false }), { env, dir, members: ['never-a-hook-3', 'askpm-remind'] });
  const j = JSON.parse(r.stdout);
  assert.equal(j.decision, 'block');
  assert.match(j.reason, /askpm-remind/);
  assert.match(j.reason, /stub still runs/);
  assert.equal(readRows(patrol).length, 1);
});
