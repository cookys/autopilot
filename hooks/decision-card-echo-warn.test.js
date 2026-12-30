'use strict';
// BL-0436 decision-card-echo-warn — Stop warn when the final reply re-lists more than two
// decision cards neither opened nor closed this turn.
// Everything runs in a sandbox: HOME and the live dir are temp, the transcript is a fixture
// file, so nothing touches the real fleet, card store or claude config dir. Each scenario
// returns true when the observed behaviour is the specified one; the negative controls run
// the same scenarios against deliberately broken copies (mutants) and must be false.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO = path.resolve(__dirname, '..');
const HOOKS = __dirname;
const SRC = fs.readFileSync(path.join(HOOKS, 'decision-card-echo-warn.js'), 'utf8');
const { evaluate, idsOf, warnText, MAX_UNTOUCHED } = require('./decision-card-echo-warn.js');

const SB = fs.mkdtempSync(path.join(os.tmpdir(), 'card-echo-'));
process.on('exit', () => fs.rmSync(SB, { recursive: true, force: true }));
const LIVE = path.join(SB, 'live');
fs.mkdirSync(LIVE, { mode: 0o700 });

let seq = 0;
const sid = () => `ce-${process.pid}-${++seq}`;
const WAKE = '<channel source="fleet" from="ns/courier/x@u" message_id="01M8AAAAAAAAAAAAAAAAAAAAAA" kind="chat">ping</channel>';
const OPER = '現在待決卡的狀況？';

// ---- transcript fixture builders (Claude Code jsonl shapes) ----
const u = (text) => JSON.stringify({ type: 'user', message: { role: 'user', content: text } });
const aText = (t) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: t }] } });
const aTool = (id, name, input) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
const tResult = (id, text) => JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text }] } });

const OLD = ['d-11111111', 'd-22222222', 'd-33333333'];
/** Earlier turn: three cards opened (their ids first appear in the open results). */
function prevTurnCards(ids = OLD) {
  const lines = [u('開三張卡'), aText('')];
  ids.forEach((id, i) => {
    lines.push(aTool(`p${i}`, 'Bash', { command: `node scripts/open-decision.js open --category goal --question 問題${i} --executor ns/courier/pm--claude` }));
    lines.push(tResult(`p${i}`, JSON.stringify({ ok: true, id })));
  });
  lines.push(aText('已開卡'));
  return lines;
}

function writeTranscript(lines) {
  const p = path.join(SB, `t-${++seq}.jsonl`);
  fs.writeFileSync(p, `${lines.join('\n')}\n`);
  return p;
}

function envFor(extra = {}) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(FLEET|AUTOPILOT_|CLAUDE_CODE_SESSION|CLAUDE_SESSION)/.test(k)) delete env[k];
  return { ...env, HOME: SB, XDG_STATE_HOME: path.join(SB, 'xdg'), AUTOPILOT_LIVE_DIR: LIVE, AUTOPILOT_HOOK_LOG: 'off', ...extra };
}

/** Run the hook (or a mutant of it) on a Stop payload; returns { status, stdout, stderr }. */
function runHook(file, tp, env, session, extraPayload = {}) {
  const payload = { hook_event_name: 'Stop', session_id: session || sid(), transcript_path: tp, stop_hook_active: false, cwd: SB, ...extraPayload };
  const r = spawnSync(process.execPath, [file], { input: JSON.stringify(payload), encoding: 'utf8', env: env || envFor(), cwd: SB, timeout: 60000 });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** True when the run warned with a systemMessage whose text names every id in `want`. */
function warned(r, want) {
  if (r.status !== 0) return false;
  if (/"decision"/.test(r.stdout)) return false; // it is a warn, never a block
  if (!r.stdout.trim()) return false;
  let json = null;
  try { json = JSON.parse(r.stdout.trim()); } catch { return false; }
  if (typeof json.systemMessage !== 'string') return false;
  return want.every((id) => json.systemMessage.includes(id));
}
const quiet = (r) => r.status === 0 && !r.stdout.trim();

function queueRows(session) {
  const dir = path.join(LIVE, 'advisory-queue');
  try {
    return fs.readdirSync(dir)
      .filter((name) => name.startsWith(`${session}.`) && /\.\d+\.[0-9a-f]{12}\.jsonl$/.test(name))
      .flatMap((name) => fs.readFileSync(path.join(dir, name), 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean));
  } catch { return []; }
}

function mutant(name, from, to) {
  assert.ok(SRC.includes(from), `mutation anchor present for ${name}`);
  assert.ok(!SRC.includes(to) || SRC.includes(from), `mutant replacement is a change for ${name}`);
  const dir = path.join(SB, `mut-${name}`);
  fs.mkdirSync(dir, { recursive: true });
  const src = SRC.replace(from, to).replace("require('./lib/tri-state.js')", `require(${JSON.stringify(path.join(HOOKS, 'lib', 'tri-state.js'))})`);
  const f = path.join(dir, 'decision-card-echo-warn.js');
  fs.writeFileSync(f, src);
  return f;
}

const REAL = path.join(HOOKS, 'decision-card-echo-warn.js');

// The wake fixture reuses the operator fixture shape with a fleet-channel turn start.
function wakeFixture() {
  return [...prevTurnCards(), u(WAKE), aText(`待決：${OLD.join('、')}`)];
}
function operatorFixture(user = OPER, tail = aText(`待決：${OLD.join('、')}`)) {
  return [...prevTurnCards(), u(user), tail];
}

test('BL-0436 acceptance: a reply listing 3 untouched ids warns (operator turn)', () => {
  const tp = writeTranscript(operatorFixture());
  assert.ok(warned(runHook(REAL, tp, envFor(), sid()), OLD));
});

test('BL-0436 negative control: a reply that closes the 3 ids does not warn', () => {
  const lines = [...prevTurnCards(), u(OPER)];
  OLD.forEach((id, i) => {
    lines.push(aTool(`c${i}`, 'Bash', { command: `node scripts/open-decision.js close --id ${id} --option 甲` }));
    lines.push(tResult(`c${i}`, `closed ${id}`));
  });
  lines.push(aText(`待決：${OLD.join('、')}（本輪已結）`));
  assert.ok(quiet(runHook(REAL, writeTranscript(lines), envFor(), sid())));
});

test('BL-0436 negative control: a reply that opens the 3 ids does not warn', () => {
  const NEW = ['d-aaaa0001', 'd-aaaa0002', 'd-aaaa0003'];
  const lines = [u('開三張卡')];
  NEW.forEach((id, i) => {
    lines.push(aTool(`n${i}`, 'Bash', { command: `node scripts/open-decision.js open --category goal --question 問題${i} --executor ns/courier/pm--claude` }));
    lines.push(tResult(`n${i}`, JSON.stringify({ ok: true, id })));
  });
  lines.push(aText(`已開：${NEW.join('、')}`));
  assert.ok(quiet(runHook(REAL, writeTranscript(lines), envFor(), sid())));
});

test('BL-0436 boundary: exactly two untouched ids do not warn', () => {
  const lines = [...prevTurnCards(), u(OPER)];
  lines.push(aTool('c0', 'Bash', { command: `node scripts/open-decision.js close --id ${OLD[0]} --option 甲` }));
  lines.push(tResult('c0', `closed ${OLD[0]}`));
  lines.push(aText(`待決：${OLD[1]}、${OLD[2]}`)); // the third was closed this turn
  assert.ok(quiet(runHook(REAL, writeTranscript(lines), envFor(), sid())));
});

test('BL-0436 strict: a card merely show/listed this turn still counts untouched', () => {
  const lines = [...prevTurnCards(), u(OPER)];
  lines.push(aTool('s0', 'Bash', { command: `node scripts/open-decision.js show --id ${OLD[0]} --json` }));
  lines.push(tResult('s0', JSON.stringify({ schema: 'autopilot.decision/1', cards: OLD.map((id) => ({ id, state: 'open' })) })));
  lines.push(aText(`待決：${OLD.join('、')}`));
  assert.ok(warned(runHook(REAL, writeTranscript(lines), envFor(), sid()), OLD));
});

test('BL-0436 fleet wake-up turn: the warn goes to the advisory queue, not stdout', () => {
  const session = sid();
  const tp = writeTranscript(wakeFixture());
  const r = runHook(REAL, tp, envFor(), session);
  assert.equal(r.status, 0);
  assert.ok(!r.stdout.trim(), `stdout must stay empty on a wake turn: ${r.stdout}`);
  const rows = queueRows(session).filter((x) => x.source === 'decision-card-echo-warn');
  assert.ok(rows.length >= 1, 'an advisory-queue row was queued');
  assert.ok(OLD.every((id) => rows[0].text.includes(id)));
});

test('quiet baselines: no card ids, no transcript, opt-out, and bad id shapes', () => {
  const noIds = [...prevTurnCards(), u(OPER), aText('待決卡見即時窗')];
  assert.ok(quiet(runHook(REAL, writeTranscript(noIds), envFor(), sid())));
  assert.ok(quiet(runHook(REAL, null, envFor(), sid()))); // no transcript_path
  const missing = path.join(SB, 'no-such-transcript.jsonl');
  assert.ok(quiet(runHook(REAL, missing, envFor(), sid())));
  assert.ok(quiet(runHook(REAL, writeTranscript(operatorFixture()), envFor({ AUTOPILOT_CARD_ECHO: 'off' }), sid())));
  const badShapes = [...prevTurnCards(), u(OPER), aText(`d-111111111、d-1234567g、dd-1111111`)] // 9 hex / non-hex / double d: none is a card id
  assert.ok(quiet(runHook(REAL, writeTranscript(badShapes), envFor(), sid())));
});

test('the operator naming a new card in the prompt is not a re-echo', () => {
  const lines = [...prevTurnCards(), u(`d-bbbb0001 還要繼續跟嗎？`), aText(`待決：d-bbbb0001、${OLD[0]}、${OLD[1]}`)];
  // d-bbbb0001 was named by the operator (not opened/closed), the two old ones were: 2 untouched -> quiet
  assert.ok(quiet(runHook(REAL, writeTranscript(lines), envFor(), sid())));
});

test('evaluate() unit: shape, id case normalisation, and no-turn / no-reply nulls', () => {
  assert.equal(MAX_UNTOUCHED, 2);
  const ev = evaluate([u('hi'), aText('d-11111111')].join('\n'));
  assert.deepEqual(ev.replyIds, ['d-11111111']);
  assert.deepEqual(ev.untouched, ['d-11111111']); // never opened/closed in this turn
  assert.equal(ev.wake, false);
  const upper = evaluate([u('hi'), aText('D-11111111')].join('\n'));
  assert.deepEqual(upper.untouched, ['d-11111111']); // idsOf lowercases
  assert.equal(evaluate([aText('d-11111111')].join('\n')), null); // no user entry: no turn boundary
  assert.equal(evaluate([u('hi')].join('\n')), null); // no reply
  assert.equal(evaluate(''), null);
  assert.deepEqual(idsOf('d-111111111 d-11111111 dd-1111111 D-22222222'), new Set(['d-11111111', 'd-22222222']));
  assert.match(warnText(['d-1', 'd-2', 'd-3', 'd-4']), /4 張/);
});

// ---- negative controls: deliberately broken copies must be caught (evidence-discipline §58) ----

test('negative control M1: raising the threshold to 3 misses the 3-untouched warn', () => {
  const m = mutant('threshold', 'const MAX_UNTOUCHED = 2;', 'const MAX_UNTOUCHED = 3;');
  const r = runHook(m, writeTranscript(operatorFixture()), envFor(), sid());
  assert.ok(!warned(r, OLD), 'the mutant must stop warning (the test catches it)');
});

test('negative control M2: flipping the comparison warns at exactly two', () => {
  const m = mutant('comparison', 'ev.untouched.length <= MAX_UNTOUCHED', 'ev.untouched.length < MAX_UNTOUCHED');
  const lines = [...prevTurnCards(), u(OPER)];
  lines.push(aTool('c0', 'Bash', { command: `node scripts/open-decision.js close --id ${OLD[0]} --option 甲` }));
  lines.push(tResult('c0', `closed ${OLD[0]}`));
  lines.push(aText(`待決：${OLD[1]}、${OLD[2]}`));
  const r = runHook(m, writeTranscript(lines), envFor(), sid());
  assert.ok(warned(r, [OLD[1], OLD[2]]), 'the mutant must warn at exactly two (the test catches it)');
});

test('negative control M3: dropping the close-verb check warns on closed cards', () => {
  const m = mutant('verb', 'if (CLOSE_VERB_RE.test(s)) for (const id of idsOf(s)) closed.add(id);', 'for (const id of idsOf(s)) closed.add(id);');
  // M3 counts any tool mention as closed, so the strict show/list fixture no longer warns.
  const lines = [...prevTurnCards(), u(OPER)];
  lines.push(aTool('s0', 'Bash', { command: `node scripts/open-decision.js show --id ${OLD[0]} --json` }));
  lines.push(tResult('s0', JSON.stringify({ cards: OLD.map((id) => ({ id, state: 'open' })) })));
  lines.push(aText(`待決：${OLD.join('、')}`));
  const r = runHook(m, writeTranscript(lines), envFor(), sid());
  assert.ok(!warned(r, OLD), 'the mutant must treat the shown card as touched (the test catches it)');
});

test('negative control M4: dropping the before-turn check treats listed old cards as opened', () => {
  const m = mutant('before-check', 'for (const id of inTurn) if (!before.has(id)) opened.add(id);', 'for (const id of inTurn) opened.add(id);');
  const lines = [...prevTurnCards(), u(OPER)];
  lines.push(aTool('s0', 'Bash', { command: `node scripts/open-decision.js show --id ${OLD[0]} --json` }));
  lines.push(tResult('s0', JSON.stringify({ cards: OLD.map((id) => ({ id, state: 'open' })) })));
  lines.push(aText(`待決：${OLD.join('、')}`));
  const r = runHook(m, writeTranscript(lines), envFor(), sid());
  assert.ok(!warned(r, OLD), 'the mutant must treat the listed ids as opened (the test catches it)');
});
