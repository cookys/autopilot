'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const HOOK = path.join(__dirname, 'task-boundary-clear.js');

// A qualified handoff note committed through the real scripts/handoff-note.js (the only writer the
// Stop gate trusts: gateStatus + an index-row ts strictly after the mark, never mtime). Written AFTER
// done() so its store ts is newer than the mark, which is what the boundary clear requires.
const NOTE_JS = path.join(__dirname, '..', 'scripts', 'handoff-note.js');
const RID = '01M8Q7AVS0DF2PRNWNXBK7J5H8';
const GOOD_NOTE = { intent: '把邊界清除前的交接寫完並驗證', next_steps: [{ kind: 'act', text: '跑測試', ref: RID }], decisions: [{ text: '用 fresh', ref: RID }], traps: ['x'], open_questions: ['y'], landing: ['none'] };

function writeNote(dir, env, seat = 'worker--claude') {
  const r = spawnSync('node', [NOTE_JS, '--seat', seat, '--role', 'worker', '--trigger', 'stop', '--cwd', dir], { env, encoding: 'utf8', input: JSON.stringify(GOOD_NOTE) });
  assert.strictEqual(r.status, 0, r.stderr);
}

function injectedOf(runResult) {
  try { return JSON.parse((runResult.stdout || '').trim()).hookSpecificOutput || null; } catch { return null; }
}

function setup(ctxTokens, cb, { busy = false, waiting = false, throwProbe = false, nonObject = false, address = 'cookys/h/worker--claude', stamp = false } = {}) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'tbc-'));
  const stDir = path.join(dir, 'state');
  fs.mkdirSync(stDir, { recursive: true });
  fs.mkdirSync(path.join(dir, '.autopilot'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.autopilot', 'config.json'), JSON.stringify({ context_budget: { auto_restart: true, auto_restart_include: ['worker--claude'], ...cb } }));
  // lastContext is deliberately stale (tiny): the Stop path must measure the transcript instead
  fs.writeFileSync(path.join(stDir, 'sid1.json'), JSON.stringify({ lastContext: 1000 }));
  const tr = path.join(dir, 't.jsonl');
  fs.writeFileSync(tr, JSON.stringify({ type: 'assistant', message: { role: 'assistant', usage: { input_tokens: 10, cache_read_input_tokens: ctxTokens - 10, cache_creation_input_tokens: 0, output_tokens: 5 } } }) + '\n');
  const log = path.join(dir, 'argv.log');
  const bin = path.join(dir, 'fleet');
  fs.writeFileSync(bin, `#!/usr/bin/env node\nrequire('fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n');\nif (process.argv[3] === 'clear') console.log('seat_clear seat=x result=ok');\n${waiting ? `if (process.argv[2] === 'tasks') console.log(JSON.stringify([{ task_id: '${RID}', state: 'in_progress', assignee: 'worker--claude', waiting_on: { kind: 'person', target: 'x' } }]));\n` : ''}`, { mode: 0o755 });
  const bg = path.join(dir, 'bg.json');
  if (busy) fs.writeFileSync(bg, JSON.stringify({ ids: ['bg1'] }));
  const env = { ...process.env, HOME: dir, CLAUDE_CONFIG_DIR: dir, AUTOPILOT_CONTEXT_BUDGET_DIR: stDir, FLEET_BIN: bin, FLEET_ADDRESS: address, CLAUDE_CODE_SESSION_ID: 'sid1', AUTOPILOT_HANDOFF_ROOT: path.join(dir, 'hroot') };
  if (throwProbe || nonObject) {
    const pre = path.join(dir, 'pre.js');
    const common = path.join(__dirname, '..', 'scripts/lib/handoff-profiles/common.js');
    fs.writeFileSync(pre, `const c=require(${JSON.stringify(common)});c.inFlightSource=()=>{${throwProbe ? "throw new Error('probe')" : "return 'x'"}};`);
    env.NODE_OPTIONS = `--require ${pre}`;
  }
  if (stamp) fs.writeFileSync(path.join(stDir, 'autorestart-worker--claude.stamp'), String(Date.now()));
  if (busy) env.HANDOFF_BG_COMMANDS_FILE = bg;
  const go = (payload) => spawnSync('node', [HOOK], { input: JSON.stringify({ session_id: 'sid1', transcript_path: tr, ...payload }), encoding: 'utf8', env });
  const done = (result = 'done') => go({ tool_name: 'mcp__fleet__task_result', tool_input: { result } });
  const stop = () => go({ hook_event_name: 'Stop' });
  const note = () => writeNote(dir, env);
  const argv = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((a) => a[0] === 'seat') : []);
  const state = () => JSON.parse(fs.readFileSync(path.join(stDir, 'sid1.json'), 'utf8'));
  return { dir, env, tr, go, done, stop, note, argv, state, bg };
}

test('done only marks; the clear waits for the Stop (turn end) and uses the live transcript size', () => {
  const t = setup(130_000, {});
  try {
    t.done();
    assert.deepEqual(t.argv(), [], 'PostToolUse must not clear');
    assert.ok(t.state().boundaryPending);
    t.note();
    t.stop();
    assert.equal(t.argv().length, 1);
    assert.equal(t.argv()[0][1], 'clear');
    assert.equal(t.state().boundaryPending, undefined);
  } finally { fs.rmSync(t.dir, { recursive: true, force: true }); }
});

test('negative control: in-flight work (background command) blocks the clear; it fires at the Stop after it ends', () => {
  const t = setup(130_000, {}, { busy: true });
  try {
    t.done();
    t.note();
    t.stop();
    assert.deepEqual(t.argv(), [], 'busy: no clear');
    assert.ok(t.state().boundaryPending, 'the mark stays for the next Stop');
    fs.writeFileSync(t.bg, JSON.stringify({ ids: [] }));
    t.stop();
    assert.equal(t.argv().length, 1);
  } finally { fs.rmSync(t.dir, { recursive: true, force: true }); }
});

test('empty whitelist clears no seat at the boundary (fail closed; negative: listed seat clears)', () => {
  const empty = setup(130_000, { auto_restart_include: [] });
  try { empty.done(); empty.note(); empty.stop(); assert.deepEqual(empty.argv(), []); } finally { fs.rmSync(empty.dir, { recursive: true, force: true }); }
});

test('below 100k at the Stop: no clear (negative control); only done marks; threshold tunable; whitelist gates it', () => {
  const lo = setup(90_000, {});
  const inp = setup(130_000, {});
  const hiMin = setup(130_000, { boundary_clear_min: 200_000 });
  const off = setup(130_000, { auto_restart_include: ['other--claude'] });
  try {
    lo.done(); lo.note(); lo.stop(); assert.deepEqual(lo.argv(), []);
    inp.done('in_progress'); inp.done('failed'); inp.note(); inp.stop(); assert.deepEqual(inp.argv(), []);
    hiMin.done(); hiMin.note(); hiMin.stop(); assert.deepEqual(hiMin.argv(), []);
    off.done(); off.note(); off.stop(); assert.deepEqual(off.argv(), []);
  } finally { for (const x of [lo, inp, hiMin, off]) fs.rmSync(x.dir, { recursive: true, force: true }); }
});

test('busy but below the threshold: the mark is dropped (eligibility judged before the busy return)', () => {
  const t = setup(90_000, {}, { busy: true });
  try {
    t.done();
    t.stop();
    assert.deepEqual(t.argv(), [], 'no clear');
    assert.equal(t.state().boundaryPending, undefined, 'ineligible mark must not survive a busy Stop');
  } finally { fs.rmSync(t.dir, { recursive: true, force: true }); }
});

test('G4: HANDOFF_BG_COMMANDS_FILE set but corrupt or missing: unreadable source is busy, no clear', () => {
  for (const mode of ['corrupt', 'missing']) {
    const t = setup(130_000, {}, { busy: true });
    try {
      if (mode === 'corrupt') fs.writeFileSync(t.bg, '{"ids": ['); else fs.rmSync(t.bg);
      t.done();
      t.note();
      t.stop();
      assert.deepEqual(t.argv(), [], `${mode}: no clear`);
      assert.ok(t.state().boundaryPending, `${mode}: mark kept`);
    } finally { fs.rmSync(t.dir, { recursive: true, force: true }); }
  }
});

test('(a) after done only a typed waiting_on is pending: the Stop still clears', () => {
  const t = setup(130_000, {}, { waiting: true });
  try {
    t.done(); t.note(); t.stop();
    assert.equal(t.argv().length, 1);
    assert.equal(t.state().boundaryPending, undefined);
  } finally { fs.rmSync(t.dir, { recursive: true, force: true }); }
});

test('(c) probe throws or returns a non-object: fail-closed, no clear, mark kept', () => {
  for (const o of [{ throwProbe: true }, { nonObject: true }]) {
    const t = setup(130_000, {}, o);
    try {
      t.done(); t.stop();
      assert.deepEqual(t.argv(), []);
      assert.ok(t.state().boundaryPending);
    } finally { fs.rmSync(t.dir, { recursive: true, force: true }); }
  }
});

test('(d) skip-cooldown keeps the mark; skip-below-min drops it', () => {
  const cd = setup(130_000, {}, { stamp: true });
  const lo = setup(90_000, {});
  try {
    cd.done(); cd.note(); cd.stop();
    assert.deepEqual(cd.argv(), []);
    assert.ok(cd.state().boundaryPending, 'cooldown keeps the mark');
    // no handoff written on purpose: eligibility (below the threshold) is judged BEFORE the handoff
    // gate, so the mark is dropped without needing a note to carry the decision
    lo.done(); lo.stop();
    assert.equal(lo.state().boundaryPending, undefined);
  } finally { for (const x of [cd, lo]) fs.rmSync(x.dir, { recursive: true, force: true }); }
});

test('(d2) failed courier call (seat verb exits 1, probe verbs fine) keeps the mark', () => {
  const t = setup(130_000, {});
  try {
    fs.writeFileSync(path.join(t.dir, 'fleet'), `#!/usr/bin/env node\nrequire('fs').appendFileSync(${JSON.stringify(path.join(t.dir, 'argv.log'))}, JSON.stringify(process.argv.slice(2)) + '\\n');\nif (process.argv[2] === 'seat') process.exit(1);\n`, { mode: 0o755 });
    t.done(); t.note(); t.stop();
    assert.equal(t.argv().length, 1, 'the clear WAS attempted (not a probe failure)');
    assert.ok(t.state().boundaryPending, 'failed keeps the mark');
    assert.equal(t.state().boundaryPending.sentAt, undefined, 'failed resets the sent flag so the next Stop retries');
    assert.equal(t.state().autoRestart.outcome, 'failed');
  } finally { fs.rmSync(t.dir, { recursive: true, force: true }); }
});

test('N2: probe object without arrays in both keys (missing / boolean / number) is busy; two empty arrays is idle', () => {
  const cases = [[{}, true], [{ dispatch_running: [], background_commands: true }, true], [{ dispatch_running: 0, background_commands: [] }, true], [{ dispatch_running: [] }, true], [{ dispatch_running: 'unknown', background_commands: 'unknown', reason: 'background commands shape' }, true], [{ dispatch_running: [], background_commands: [] }, false], [{ dispatch_running: 'unknown', background_commands: [] }, false]];
  for (const [obj, busy] of cases) {
    const t = setup(130_000, {});
    try {
      const pre = path.join(t.dir, 'pre2.js');
      const common = path.join(__dirname, '..', 'scripts/lib/handoff-profiles/common.js');
      fs.writeFileSync(pre, `const c=require(${JSON.stringify(common)});c.inFlightSource=()=>(${JSON.stringify(obj)});`);
      const env = { ...process.env, HOME: t.dir, CLAUDE_CONFIG_DIR: t.dir, AUTOPILOT_CONTEXT_BUDGET_DIR: path.join(t.dir, 'state'), FLEET_BIN: path.join(t.dir, 'fleet'), FLEET_ADDRESS: 'cookys/h/worker--claude', CLAUDE_CODE_SESSION_ID: 'sid1', AUTOPILOT_HANDOFF_ROOT: path.join(t.dir, 'hroot'), NODE_OPTIONS: `--require ${pre}` };
      const run = (payload) => spawnSync('node', [HOOK], { input: JSON.stringify({ session_id: 'sid1', transcript_path: path.join(t.dir, 't.jsonl'), ...payload }), encoding: 'utf8', env });
      run({ tool_name: 'mcp__fleet__task_result', tool_input: { result: 'done' } });
      writeNote(t.dir, env);
      run({ hook_event_name: 'Stop' });
      assert.equal(t.argv().length, busy ? 0 : 1, JSON.stringify(obj));
      assert.equal(!!t.state().boundaryPending, busy, JSON.stringify(obj));
    } finally { fs.rmSync(t.dir, { recursive: true, force: true }); }
  }
});

test('N3a: the sent flag is written under the lock BEFORE the courier call; a mark already sent is never re-sent', () => {
  const t = setup(130_000, {});
  try {
    const snap = path.join(t.dir, 'state-at-call.json');
    fs.writeFileSync(path.join(t.dir, 'fleet'), `#!/usr/bin/env node\nconst fs=require('fs');fs.appendFileSync(${JSON.stringify(path.join(t.dir, 'argv.log'))}, JSON.stringify(process.argv.slice(2)) + '\\n');\nif (process.argv[2] === 'seat') fs.copyFileSync(${JSON.stringify(path.join(t.dir, 'state', 'sid1.json'))}, ${JSON.stringify(snap)});\n`, { mode: 0o755 });
    t.done(); t.note(); t.stop();
    const during = JSON.parse(fs.readFileSync(snap, 'utf8'));
    assert.ok(during.boundaryPending && during.boundaryPending.sentAt === during.boundaryPending.at, 'sent flag visible while the request is in flight');
    // simulate the killed run: mark left with sentAt === at; the next Stop must not clear again
    const f = path.join(t.dir, 'state', 'sid1.json');
    fs.writeFileSync(f, JSON.stringify({ lastContext: 1, boundaryPending: { at: 5, sentAt: 5 } }));
    fs.rmSync(path.join(t.dir, 'state', 'autorestart-worker--claude.stamp'), { force: true });
    const n = t.argv().length;
    t.stop();
    assert.equal(t.argv().length, n, 'no second clear for the same mark');
    assert.equal(t.state().boundaryPending, undefined, 'the spent mark is dropped');
  } finally { fs.rmSync(t.dir, { recursive: true, force: true }); }
});

test('N3b: a same-named autoRestart key changed by another writer during the request is not reverted', () => {
  const t = setup(130_000, {});
  try {
    const f = path.join(t.dir, 'state', 'sid1.json');
    fs.writeFileSync(f, JSON.stringify({ lastContext: 1, autoRestart: { tier: 'boundary', action: 'clear', outcome: 'requested', rc: 0, stderr: '' } }));
    fs.writeFileSync(path.join(t.dir, 'fleet'), `#!/usr/bin/env node\nconst fs=require('fs');if (process.argv[2] === 'seat') { const s=JSON.parse(fs.readFileSync(${JSON.stringify(f)},'utf8')); s.autoRestart.tier='other-writer'; fs.writeFileSync(${JSON.stringify(f)}, JSON.stringify(s)); if (process.argv[3] === 'clear') console.log('seat_clear seat=x result=ok'); }\n`, { mode: 0o755 });
    t.done(); t.note(); t.stop();
    assert.equal(t.state().autoRestart.tier, 'other-writer');
    assert.equal(t.state().autoRestart.outcome, 'requested');
  } finally { fs.rmSync(t.dir, { recursive: true, force: true }); }
});

test('(e) exclude matches a full fleet address or an @suffix on either side', () => {
  for (const [ex, addr] of [['cookys/h/worker--claude', 'cookys/h/worker--claude'], ['worker--claude@abc', 'cookys/h/worker--claude@gen2'], ['worker--claude', 'cookys/h/worker--claude@gen2']]) {
    const t = setup(130_000, { auto_restart_exclude: [ex] }, { address: addr });
    try {
      t.done(); t.note(); t.stop();
      assert.deepEqual(t.argv(), [], `${ex} vs ${addr}`);
    } finally { fs.rmSync(t.dir, { recursive: true, force: true }); }
  }
});

test('(f) a payload with no event name never clears', () => {
  const t = setup(130_000, {});
  try {
    t.done();
    t.go({});
    assert.deepEqual(t.argv(), []);
    assert.ok(t.state().boundaryPending);
  } finally { fs.rmSync(t.dir, { recursive: true, force: true }); }
});

test('N4: a Stop identified only by a non-boolean stop_hook_active does not clear; a boolean (false) legacy payload does', () => {
  const t = setup(130_000, {});
  try {
    t.done();
    t.note();
    t.go({ stop_hook_active: 'yes' });
    assert.deepEqual(t.argv(), []);
    t.go({ stop_hook_active: false });
    assert.equal(t.argv().length, 1);
  } finally { fs.rmSync(t.dir, { recursive: true, force: true }); }
});

// --- the handoff-first contract (boundary clear only fires on a qualified note newer than the mark) ---

test('110k (between the new 100k default and the old 120k) with a qualified handoff newer than the mark: clears', () => {
  const t = setup(110_000, {});
  try {
    t.done();
    t.note();
    t.stop();
    assert.equal(t.argv().length, 1);
    assert.equal(t.argv()[0][1], 'clear');
    assert.equal(t.state().boundaryPending, undefined);
  } finally { fs.rmSync(t.dir, { recursive: true, force: true }); }
});

test('over the threshold but no handoff: no clear, the mark stays; a later Stop with the note clears', () => {
  const t = setup(130_000, {});
  try {
    t.done();
    t.stop();
    assert.deepEqual(t.argv(), [], 'no handoff: no clear');
    assert.ok(t.state().boundaryPending, 'the mark stays for the next Stop');
    t.note();
    t.stop();
    assert.equal(t.argv().length, 1, 'the next Stop, with the handoff written, clears');
  } finally { fs.rmSync(t.dir, { recursive: true, force: true }); }
});

test('a qualified handoff older than the mark does not clear', () => {
  const t = setup(130_000, {});
  try {
    t.note();
    t.done();
    t.stop();
    assert.deepEqual(t.argv(), [], 'the note predates the mark');
    assert.ok(t.state().boundaryPending);
  } finally { fs.rmSync(t.dir, { recursive: true, force: true }); }
});

test('a handoff written before the mark never covers the clear (no reuse window here): the mark asks for the handoff first and keeps the mark; a note written after the mark clears', () => {
  const t = setup(130_000, {});
  try {
    t.note(); // the earlier piece of work's handoff
    // the context-budget hook saw that note while the seat kept working (under the 30k reuse limit):
    // the reuse-window baseline (noteCovers' second branch) is armed — this is what used to clear on
    // the stale note. Seed it exactly the way trackNote does.
    const store = require(path.join(__dirname, '..', 'scripts', 'lib', 'handoff-store.js'));
    const name = store.readPointer(store.resolveDir('worker--claude', undefined, t.env), 'LATEST_WITH_NOTE');
    assert.ok(name, 'the note is in the seat store');
    fs.writeFileSync(path.join(t.dir, 'state', 'sid1.json'), JSON.stringify({ lastContext: 1000, noteSeen: { file: name, ctx: 1000 } }));
    const ask = injectedOf(t.done()); // the next piece ends: over the threshold → the mark asks for the handoff
    assert.ok(ask && /handoff-note\.js/.test(ask.additionalContext), 'the mark prompts the seat to write the handoff first');
    t.stop();
    assert.deepEqual(t.argv(), [], 'the pre-mark note (within the 30k reuse window) must not clear: the work after it has no handoff');
    assert.ok(t.state().boundaryPending, 'the mark stays for the next Stop');
    t.note(); // qualified handoff written AFTER the mark
    t.stop();
    assert.equal(t.argv().length, 1, 'a handoff written after the mark clears');
    assert.equal(t.argv()[0][1], 'clear');
    assert.equal(t.state().boundaryPending, undefined);
  } finally { fs.rmSync(t.dir, { recursive: true, force: true }); }
});

test('mark prompt: over the threshold + whitelisted injects the handoff ask; off the whitelist or below stays silent', () => {
  const on = setup(130_000, {});
  const off = setup(130_000, { auto_restart_include: ['other--claude'] });
  const lo = setup(90_000, {});
  try {
    const ask = injectedOf(on.done());
    assert.ok(ask, 'whitelisted + over the threshold: one additionalContext');
    assert.equal(ask.hookEventName, 'PostToolUse');
    assert.match(ask.additionalContext, /scripts\/handoff-note\.js'? --seat worker--claude --role worker --trigger stop/);
    assert.match(ask.additionalContext, /130k/);
    assert.equal(injectedOf(off.done()), null, 'off the whitelist: silent');
    assert.equal(injectedOf(lo.done()), null, 'below the threshold: silent');
  } finally { for (const x of [on, off, lo]) fs.rmSync(x.dir, { recursive: true, force: true }); }
});

test('mark prompt: the handoff command shell-quotes the script path (install dir with a space)', () => {
  const t = setup(130_000, {});
  try {
    // run the hook from a copy whose install path contains a space, like a plugin mounted there
    const root = path.join(t.dir, 'plug dir');
    fs.cpSync(__dirname, path.join(root, 'autopilot', 'hooks'), { recursive: true });
    fs.cpSync(path.join(__dirname, '..', 'scripts'), path.join(root, 'autopilot', 'scripts'), { recursive: true });
    const hook = path.join(root, 'autopilot', 'hooks', 'task-boundary-clear.js');
    const run = (payload) => spawnSync('node', [hook], { input: JSON.stringify({ session_id: 'sid1', transcript_path: t.tr, ...payload }), encoding: 'utf8', env: t.env });
    const ask = injectedOf(run({ tool_name: 'mcp__fleet__task_result', tool_input: { result: 'done' } }));
    assert.ok(ask, 'over the threshold + whitelisted: the ask is injected');
    const noteJs = path.join(root, 'autopilot', 'scripts', 'handoff-note.js');
    assert.ok(ask.additionalContext.includes(`node '${noteJs}' --seat worker--claude`), `quoted path expected, got: ${ask.additionalContext}`);
  } finally { fs.rmSync(t.dir, { recursive: true, force: true }); }
});

test('idle check throws: no clear, mark kept (cannot tell whether the human is typing)', () => {
  const t = setup(130_000, {});
  try {
    t.done();
    t.note();
    const pre = path.join(t.dir, 'pre-idle.js');
    fs.writeFileSync(pre, `require(${JSON.stringify(path.join(__dirname, 'lib', 'rolling-input.js'))}).deferDecision = () => { throw new Error('idle'); };`);
    const r = spawnSync('node', [HOOK], { input: JSON.stringify({ session_id: 'sid1', transcript_path: t.tr, hook_event_name: 'Stop' }), encoding: 'utf8', env: { ...t.env, NODE_OPTIONS: `--require ${pre}` } });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(t.argv(), []);
    assert.ok(t.state().boundaryPending, 'mark kept for the next Stop');
    t.stop();
    assert.equal(t.argv().length, 1, 'positive control: a working check clears');
  } finally { fs.rmSync(t.dir, { recursive: true, force: true }); }
});
