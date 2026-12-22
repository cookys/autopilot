/**
 * Tests for the BLOCKED_ON_PERMISSION detection (rm-block item 4, lane permwatch).
 *   - hook path: hooks/awaiting-owner.js on the REAL PermissionRequest + Notification(permission_prompt) payloads captured from a
 *     Claude Code 2.1.318 session under bypassPermissions (hooks/fixtures/permission-block-real.jsonl; the Notification came 6.0 s
 *     after the PermissionRequest)
 *   - pane path: scripts/lib/permission-prompt-detect.js + scripts/permission-prompt-watch.js on a real captured pane
 *     (hooks/fixtures/permission-prompt-pane.txt) and variants of it.
 * Detection only: nothing here sends keys; tmux is never started (the watch CLI reads --text-file).
 * Run: node --test hooks/permission-block.test.js
 */
'use strict';
require('../scripts/lib/test-git-env'); // drop ambient GIT_DIR & co and the account's global git config so fixture git cannot write into the launching repo or run its hooks

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const ATTN = process.env.PB_ATTN || path.join(ROOT, 'hooks', 'awaiting-owner.js');
const WATCH = path.join(ROOT, 'scripts', 'permission-prompt-watch.js');
const detect = require('../scripts/lib/permission-prompt-detect.js');
const EV = fs.readFileSync(path.join(__dirname, 'fixtures', 'permission-block-real.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const [PERM, NOTIF] = EV;
const PANE = fs.readFileSync(path.join(__dirname, 'fixtures', 'permission-prompt-pane.txt'), 'utf8');
const SID = PERM.session_id;

function mkEnv(extra = {}) {
  const live = fs.mkdtempSync(path.join(fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir(), 'pb-live-'));
  fs.chmodSync(live, 0o700);
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-repo-'));
  spawnSync('git', ['init', '-q', repo]);
  const env = { ...process.env, HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'pb-home-')), AUTOPILOT_LIVE_DIR: live, TMUX_PANE: '%7', AUTOPILOT_CARD_NOTIFY: 'off', ...extra };
  delete env.AUTOPILOT_ROOT_RUN_ID;
  return { live, repo, env };
}
function feed(env, ev) {
  const r = spawnSync('node', [ATTN], { input: JSON.stringify(ev), encoding: 'utf8', env });
  assert.strictEqual(r.status, 0, r.stderr);
  return r;
}
const attnFile = (live) => path.join(live, 'attention', `${SID}.json`);
const readJ = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
// All stored cards, closed ones included (cardtrail keeps a closed card with status 'closed').
function allCards(repo) {
  const dir = path.join(repo, '.git', 'autopilot', 'decisions');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).flatMap((f) => readJ(path.join(dir, f)).decisions || []);
}
// The open questions only (status absent or 'open'): what "the card is closed" means to the owner's panel.
const cards = (repo) => allCards(repo).filter((c) => !c.status || c.status === 'open');
const inRepo = (ev, repo) => ({ ...ev, cwd: repo });
// Simulate a card opened by an older version (origin permission_prompt): the current code never opens one.
function legacyCard(env, repo, { session, origin = 'permission_prompt', question = 'legacy permission prompt card' } = {}) {
  const od = path.join(ROOT, 'scripts', 'open-decision.js');
  const payload = { cwd: repo, session, question, ...(origin ? { origin } : {}) };
  const code = `const od=require(${JSON.stringify(od)});process.stdout.write(JSON.stringify(od.openDecision(${JSON.stringify(payload)})));`;
  const r = spawnSync('node', ['-e', code], { encoding: 'utf8', env });
  assert.strictEqual(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.strictEqual(j.status, 'ok', j.message);
  return { file: j.file, id: j.id };
}
const stateRecordFile = (stateDir) => path.join(stateDir, fs.readdirSync(stateDir).find((f) => /^_7-[0-9a-f]{8}\.json$/.test(f)));

// ---------- hook path ----------

test('Notification permission_prompt marks BLOCKED_ON_PERMISSION and opens no decision card', () => {
  const { live, repo, env } = mkEnv();
  feed(env, inRepo(PERM, repo));
  assert.strictEqual(readJ(attnFile(live)).pending[0].state, undefined, 'PermissionRequest alone is not yet BLOCKED (a prompt answered in seconds must not notify)');
  assert.strictEqual(cards(repo).length, 0);
  feed(env, inRepo(NOTIF, repo));
  const a = readJ(attnFile(live));
  const e = a.pending[0];
  assert.strictEqual(e.state, 'BLOCKED_ON_PERMISSION');
  assert.strictEqual(e.pane_id, '%7');
  assert.strictEqual(e.cwd, repo);
  assert.match(e.summary, /^Bash: rm -rf "\$\(cat cfg-pw\)" victim-b/);
  assert.strictEqual(e.decision_id, undefined);
  assert.strictEqual(e.decision_file, undefined);
  assert.strictEqual(cards(repo).length, 0);
  assert.strictEqual(allCards(repo).length, 0);
});

test('duplicate Notification (and duplicate PermissionRequest) keeps one entry and opens no card', () => {
  const { live, repo, env } = mkEnv();
  feed(env, inRepo(PERM, repo));
  feed(env, inRepo(NOTIF, repo));
  feed(env, inRepo(NOTIF, repo));
  feed(env, inRepo(PERM, repo));
  feed(env, inRepo(NOTIF, repo));
  assert.strictEqual(cards(repo).length, 0);
  assert.strictEqual(readJ(attnFile(live)).pending.length, 1);
  assert.strictEqual(readJ(attnFile(live)).pending[0].state, 'BLOCKED_ON_PERMISSION');
});

test('clear on resolve: PostToolUse removes the state (no card was opened)', () => {
  const { live, repo, env } = mkEnv();
  feed(env, inRepo(PERM, repo));
  feed(env, inRepo(NOTIF, repo));
  assert.strictEqual(cards(repo).length, 0);
  feed(env, inRepo({ ...PERM, hook_event_name: 'PostToolUse', tool_response: {} }, repo));
  assert.ok(!fs.existsSync(attnFile(live)));
  assert.strictEqual(cards(repo).length, 0);
  assert.strictEqual(allCards(repo).length, 0);
});

test('clear on deny (UserPromptSubmit) and on SessionEnd', () => {
  for (const end of ['UserPromptSubmit', 'SessionEnd']) {
    const { live, repo, env } = mkEnv();
    feed(env, inRepo(PERM, repo));
    feed(env, inRepo(NOTIF, repo));
    assert.strictEqual(cards(repo).length, 0, end);
    feed(env, inRepo({ session_id: SID, hook_event_name: end }, repo));
    assert.ok(!fs.existsSync(attnFile(live)), end);
    assert.strictEqual(cards(repo).length, 0, end);
    assert.strictEqual(allCards(repo).length, 0, end);
  }
});

test('legacy pointer: an attention entry decision_id still closes its card when the entry ends', () => {
  for (const end of ['PostToolUse', 'Stop', 'UserPromptSubmit', 'SessionEnd']) {
    const { live, repo, env } = mkEnv();
    feed(env, inRepo(PERM, repo));
    const card = legacyCard(env, repo, { session: SID });
    const a = readJ(attnFile(live));
    Object.assign(a.pending[0], { state: 'BLOCKED_ON_PERMISSION', decision_file: card.file, decision_id: card.id });
    fs.writeFileSync(attnFile(live), JSON.stringify(a));
    assert.strictEqual(cards(repo).length, 1, end);
    const payload = end === 'PostToolUse' ? { ...PERM, hook_event_name: 'PostToolUse', tool_response: {}, cwd: repo } : { session_id: SID, hook_event_name: end, cwd: repo };
    feed(env, payload);
    assert.strictEqual(cards(repo).length, 0, `${end}: legacy card closed`);
    assert.strictEqual(allCards(repo).find((c) => c.id === card.id).status, 'closed', `${end}: closed, not pending_dispatch`);
  }
});

test("orphan legacy card: Stop/UserPromptSubmit/SessionEnd closes this session's permission_prompt card; other session and normal cards stay", () => {
  for (const end of ['Stop', 'UserPromptSubmit', 'SessionEnd']) {
    const { repo, env } = mkEnv();
    const mine = legacyCard(env, repo, { session: SID });
    const other = legacyCard(env, repo, { session: 'other-session' });
    const normal = legacyCard(env, repo, { session: SID, origin: null, question: 'normal decision card' });
    assert.strictEqual(cards(repo).length, 3, end);
    feed(env, { session_id: SID, hook_event_name: end, cwd: repo });
    const left = cards(repo);
    assert.strictEqual(left.length, 2, end);
    assert.ok(!left.some((c) => c.id === mine.id), `${end}: this session's legacy permission card is closed`);
    assert.ok(left.some((c) => c.id === other.id), `${end}: another session's card is untouched`);
    assert.ok(left.some((c) => c.id === normal.id), `${end}: a normal decision card is untouched`);
    assert.strictEqual(allCards(repo).find((c) => c.id === mine.id).status, 'closed', end);
  }
});

test('orphan legacy card stays open while another permission dialog is pending (subagent survives main Stop)', () => {
  const { live, repo, env } = mkEnv();
  const mine = legacyCard(env, repo, { session: SID });
  feed(env, inRepo({ ...PERM, agent_id: 'sub-1' }, repo));
  feed(env, { session_id: SID, hook_event_name: 'Stop', cwd: repo });
  assert.ok(cards(repo).some((c) => c.id === mine.id), 'old card must not close while the subagent permission dialog is pending');
  assert.ok(fs.existsSync(attnFile(live)));
});

test('no legacy card: decision file content and mtime are unchanged by Stop/UserPromptSubmit/SessionEnd', () => {
  for (const end of ['Stop', 'UserPromptSubmit', 'SessionEnd']) {
    const { repo, env } = mkEnv();
    const other = legacyCard(env, repo, { session: 'other-session' });
    legacyCard(env, repo, { session: SID, origin: null, question: 'normal decision card' });
    const before = fs.readFileSync(other.file, 'utf8');
    const past = new Date('2020-01-01T00:00:00Z');
    fs.utimesSync(other.file, past, past);
    const mtime = fs.statSync(other.file).mtimeMs;
    feed(env, { session_id: SID, hook_event_name: end, cwd: repo });
    assert.strictEqual(fs.readFileSync(other.file, 'utf8'), before, `${end}: bytes unchanged`);
    assert.strictEqual(fs.statSync(other.file).mtimeMs, mtime, `${end}: mtime unchanged`);
    assert.strictEqual(cards(repo).length, 2, end);
  }
});

test('no legacy card at all: Stop does not create a decisions dir', () => {
  const { repo, env } = mkEnv();
  feed(env, { session_id: SID, hook_event_name: 'Stop', cwd: repo });
  assert.ok(!fs.existsSync(path.join(repo, '.git', 'autopilot', 'decisions')));
});

test('a prompt answered before the Notification leaves no BLOCKED state and no card', () => {
  const { live, repo, env } = mkEnv();
  feed(env, inRepo(PERM, repo));
  feed(env, inRepo({ ...PERM, hook_event_name: 'PostToolUse', tool_response: {} }, repo));
  feed(env, inRepo(NOTIF, repo));
  assert.ok(!fs.existsSync(attnFile(live)));
  assert.strictEqual(cards(repo).length, 0);
});

test("another session's legacy card is never closed", () => {
  const { repo, env } = mkEnv();
  const other = legacyCard(env, repo, { session: 'other-session' });
  feed(env, inRepo(PERM, repo));
  feed(env, inRepo(NOTIF, repo));
  feed(env, inRepo({ session_id: SID, hook_event_name: 'Stop' }, repo));
  assert.strictEqual(cards(repo).length, 1);
  assert.strictEqual(cards(repo)[0].id, other.id);
});

test('cwd outside a git repo: state is still written, no card, exit 0', () => {
  const { live, repo, env } = mkEnv();
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-plain-'));
  feed(env, inRepo(PERM, plain));
  feed(env, inRepo(NOTIF, plain));
  const e = readJ(attnFile(live)).pending[0];
  assert.strictEqual(e.state, 'BLOCKED_ON_PERMISSION');
  assert.strictEqual(e.decision_id, undefined);
  assert.strictEqual(cards(repo).length, 0);
  assert.strictEqual(cards(plain).length, 0);
});

test('knob AUTOPILOT_AWAITING_OWNER=off: no state, no card', () => {
  const { live, repo, env } = mkEnv({ AUTOPILOT_AWAITING_OWNER: 'off' });
  feed(env, inRepo(PERM, repo));
  feed(env, inRepo(NOTIF, repo));
  assert.ok(!fs.existsSync(attnFile(live)));
  assert.strictEqual(cards(repo).length, 0);
});

// ---------- pane path: detector ----------

test('detector: the real prompt frame is recognised, with reason and command', () => {
  const f = detect.frameOf(PANE);
  assert.ok(f);
  assert.match(f.reason, /^Dangerous rm operation on statically-unresolvable target/);
  assert.match(f.command, /^rm -rf "\$\(cat cfg-pw\)" victim-b$/);
  assert.ok(f.frame.includes('Do you want to proceed?') && f.frame.includes('1. Yes') && f.frame.includes('2. No') && /Esc to cancel · Tab to amend$/.test(f.frame), 'frame is the exact dialog text');
});

test('detector: held 10 s -> trigger once; the countdown ticking does not reset the hold', () => {
  let s = detect.step(null, PANE, 0);
  assert.strictEqual(s.trigger, false);
  s = detect.step(s.state, PANE.replace('1:58', '1:54'), 5000);
  assert.strictEqual(s.trigger, false);
  s = detect.step(s.state, PANE.replace('1:58', '1:49'), 10000);
  assert.strictEqual(s.trigger, true);
  s = detect.step(s.state, PANE.replace('1:58', '1:44'), 15000);
  assert.strictEqual(s.trigger, false, 'reported once');
});

test('detector: a prompt gone after 5 s never triggers and clears nothing', () => {
  let s = detect.step(null, PANE, 0);
  s = detect.step(s.state, PANE, 5000);
  assert.strictEqual(s.trigger, false);
  s = detect.step(s.state, 'ordinary pane\n❯ \n', 6000);
  assert.deepStrictEqual(s, { state: null, trigger: false, clear: false });
  s = detect.step(s.state, PANE, 20000);
  assert.strictEqual(s.trigger, false, 'a returning frame restarts the 10 s hold');
});

test('detector: the same words in a code block the model printed do not trigger', () => {
  const printed = [
    '❯ show me the dialog text',
    '',
    '● Here is what the prompt looks like:',
    '',
    '  ```',
    ...PANE.trimEnd().split('\n').slice(-9).map((l) => `  ${l}`),
    '  ```',
    '',
    '────────────────────────────────────────',
    '❯ ',
    '────────────────────────────────────────',
    '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
  ].join('\n');
  assert.strictEqual(detect.frameOf(printed), null);
  let s = detect.step(null, printed, 0);
  s = detect.step(s.state, printed, 60000);
  assert.strictEqual(s.trigger, false);
  // even when the printed block is the last thing streamed so far, the dialog's own frame (rules, side bar) is missing
  const bare = ['Dangerous rm operation on statically-unresolvable target', 'Do you want to proceed?', '1. Yes', '2. No', 'Esc to cancel · Tab to amend'].join('\n');
  assert.strictEqual(detect.frameOf(bare), null);
});

test('detector: a frame whose choices or footer are missing is not a prompt', () => {
  assert.strictEqual(detect.frameOf(PANE.replace(/^ ❯ 1\. Yes.*\n/m, '')), null);
  assert.strictEqual(detect.frameOf(`${PANE}✻ Thinking…\n`), null);
});

test('detector: clear fires only for a frame that was reported', () => {
  let s = detect.step(null, PANE, 0);
  s = detect.step(s.state, PANE, 10000);
  assert.strictEqual(s.trigger, true);
  s = detect.step(s.state, 'back to normal\n', 11000);
  assert.strictEqual(s.clear, true);
});

// ---------- pane path: the watch CLI end to end (text file, no tmux) ----------

function watch(env, repo, stateDir, textFile, nowMs, extra = []) {
  const r = spawnSync('node', [WATCH, '--pane', '%7', '--cwd', repo, '--state-dir', stateDir, '--text-file', textFile, '--now-ms', String(nowMs), ...extra], { encoding: 'utf8', env });
  assert.strictEqual(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim());
}

test('watch CLI: pending -> BLOCKED_ON_PERMISSION with no card -> repeat -> cleared', () => {
  const { repo, env } = mkEnv();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-state-'));
  const text = path.join(stateDir, 'pane.txt');
  fs.writeFileSync(text, PANE);
  assert.strictEqual(watch(env, repo, stateDir, text, 1000).verdict, 'pending');
  assert.strictEqual(cards(repo).length, 0);
  const hit = watch(env, repo, stateDir, text, 11500);
  assert.strictEqual(hit.verdict, 'BLOCKED_ON_PERMISSION');
  assert.strictEqual(hit.card, null);
  assert.match(hit.command, /rm -rf/);
  assert.ok(hit.frame.includes('Dangerous rm operation'));
  const rec = readJ(stateRecordFile(stateDir));
  assert.ok(rec.fired && rec.pane === '%7' && rec.session === 'pane-_7' && rec.cwd === repo && rec.frame === hit.frame && rec.command === hit.command, 'state record carries frame, command, pane, session, cwd');
  assert.ok(!('card' in rec), 'the state record carries no card pointer');
  assert.strictEqual(cards(repo).length, 0);
  const again = watch(env, repo, stateDir, text, 20000);
  assert.strictEqual(again.verdict, 'BLOCKED_ON_PERMISSION');
  assert.strictEqual(cards(repo).length, 0, 'still no card for the same prompt');
  fs.writeFileSync(text, 'prompt answered, normal screen\n');
  assert.strictEqual(watch(env, repo, stateDir, text, 21000).verdict, 'cleared');
  assert.strictEqual(cards(repo).length, 0);
  assert.strictEqual(watch(env, repo, stateDir, text, 22000).verdict, 'idle');
});

test('watch CLI: prompt gone after 5 s -> no card ever', () => {
  const { repo, env } = mkEnv();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-state-'));
  const text = path.join(stateDir, 'pane.txt');
  fs.writeFileSync(text, PANE);
  watch(env, repo, stateDir, text, 0);
  watch(env, repo, stateDir, text, 5000);
  fs.writeFileSync(text, 'normal\n');
  assert.strictEqual(watch(env, repo, stateDir, text, 6000).verdict, 'idle');
  assert.strictEqual(cards(repo).length, 0);
});

test('watch CLI: the hook got there first (attention says BLOCKED) -> watcher reports BLOCKED with card null, no card', () => {
  const { live, repo, env } = mkEnv();
  feed(env, inRepo(PERM, repo));
  feed(env, inRepo(NOTIF, repo));
  assert.strictEqual(cards(repo).length, 0);
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-state-'));
  const text = path.join(stateDir, 'pane.txt');
  fs.writeFileSync(text, PANE);
  watch(env, repo, stateDir, text, 0, ['--session', SID]);
  const hit = watch(env, repo, stateDir, text, 11000, ['--session', SID]);
  assert.strictEqual(hit.verdict, 'BLOCKED_ON_PERMISSION');
  assert.strictEqual(hit.card, null);
  assert.strictEqual(cards(repo).length, 0);
  assert.ok(fs.existsSync(attnFile(live)));
});

test('watch CLI: usage error exits 2', () => {
  const r = spawnSync('node', [WATCH, '--pane'], { encoding: 'utf8' });
  assert.strictEqual(r.status, 2);
});

// ---------- g1 review classes B, C, D ----------

function watchRaw(env, repo, stateDir, args) {
  return spawnSync('node', [WATCH, '--pane', '%7', '--cwd', repo, '--state-dir', stateDir, ...args], { encoding: 'utf8', env });
}
function firePrompt(env, repo, stateDir, extra = []) {
  const text = path.join(stateDir, 'pane.txt');
  fs.writeFileSync(text, PANE);
  watch(env, repo, stateDir, text, 0, extra);
  return watch(env, repo, stateDir, text, 11000, extra);
}

test('class B: the pane is gone (capture fails) -> a legacy state card is closed and the state dropped, exit 3', () => {
  const { repo, env } = mkEnv();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-state-'));
  const sock = path.join(stateDir, 'no-such.sock');
  const hit = firePrompt(env, repo, stateDir, ['--socket', sock]);
  assert.strictEqual(hit.verdict, 'BLOCKED_ON_PERMISSION');
  assert.strictEqual(hit.card, null);
  assert.strictEqual(cards(repo).length, 0);
  const recFile = stateRecordFile(stateDir);
  const rec = readJ(recFile);
  const legacy = legacyCard(env, repo, { session: rec.session });
  fs.writeFileSync(recFile, JSON.stringify({ ...rec, card: { file: legacy.file, id: legacy.id } }));
  assert.strictEqual(cards(repo).length, 1);
  const r = watchRaw(env, repo, stateDir, ['--socket', sock]);
  assert.strictEqual(r.status, 3, r.stderr);
  assert.strictEqual(cards(repo).length, 0, 'the legacy card of a vanished pane is closed');
  assert.deepStrictEqual(fs.readdirSync(stateDir).filter((f) => f.endsWith('.json')), [], 'the state record is removed');
});

test('class C: the hook reports first, the watcher (same session) also opens no card', () => {
  const { repo, env } = mkEnv();
  feed(env, inRepo(PERM, repo));
  feed(env, inRepo(NOTIF, repo));
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-state-'));
  const hit = firePrompt(env, repo, stateDir, ['--session', SID]);
  assert.strictEqual(hit.verdict, 'BLOCKED_ON_PERMISSION');
  assert.strictEqual(hit.card, null);
  assert.strictEqual(cards(repo).length, 0, 'no card for a permission prompt');
});

test('class C: the watcher reports first (same session and socket), the hook then opens no card', () => {
  const { repo, env } = mkEnv({ TMUX: '/x/a.sock,4242,0' });
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-state-'));
  assert.strictEqual(firePrompt(env, repo, stateDir, ['--session', SID, '--socket', '/x/a.sock']).card, null);
  assert.strictEqual(cards(repo).length, 0);
  feed(env, inRepo(PERM, repo));
  feed(env, inRepo(NOTIF, repo));
  assert.strictEqual(cards(repo).length, 0, 'no card for a permission prompt');
});

test('class D: a run with a different --session still closes the legacy state card with the session that opened it', () => {
  const { repo, env } = mkEnv();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-state-'));
  firePrompt(env, repo, stateDir);
  const recFile = stateRecordFile(stateDir);
  const rec = readJ(recFile);
  const legacy = legacyCard(env, repo, { session: rec.session });
  fs.writeFileSync(recFile, JSON.stringify({ ...rec, card: { file: legacy.file, id: legacy.id } }));
  assert.strictEqual(cards(repo).length, 1);
  const empty = path.join(stateDir, 'empty.txt');
  fs.writeFileSync(empty, 'normal screen\n');
  assert.strictEqual(watch(env, repo, stateDir, empty, 13000, ['--session', 'OTHER']).verdict, 'cleared');
  assert.strictEqual(cards(repo).length, 0, 'closed with the session that opened it, not the current one');
});

test('class D: two tmux servers with the same pane id keep separate state', () => {
  const { repo, env } = mkEnv();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-state-'));
  const text = path.join(stateDir, 'pane.txt');
  fs.writeFileSync(text, PANE);
  watch(env, repo, stateDir, text, 0, ['--socket', '/x/a.sock']);
  watch(env, repo, stateDir, text, 0, ['--socket', '/x/b.sock']);
  assert.strictEqual(fs.readdirSync(stateDir).filter((f) => f.endsWith('.json')).length, 2);
  assert.strictEqual(cards(repo).length, 0);
});

// ---------- g2: legacy cards of another session/socket are never reused or closed ----------

test("g2: an old legacy card of session S1 is not touched by a new prompt of S2 in the same pane and cwd", () => {
  const { repo, env } = mkEnv();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-state-'));
  const legacy = legacyCard(env, repo, { session: 'S1-died-without-sessionend' });
  assert.strictEqual(firePrompt(env, repo, stateDir, ['--session', SID]).card, null);
  assert.strictEqual(cards(repo).length, 1);
  feed(env, inRepo(PERM, repo));
  feed(env, inRepo(NOTIF, repo));
  const all = cards(repo);
  assert.strictEqual(all.length, 1, 'neither a watcher nor the hook opens a card');
  assert.strictEqual(all[0].id, legacy.id, "the other owner's card is left open");
});

test('g2: two tmux sockets with the same pane id and cwd keep separate state and close only their own legacy card', () => {
  const { repo, env } = mkEnv();
  const sA = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-state-'));
  const sB = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-state-'));
  assert.strictEqual(firePrompt(env, repo, sA, ['--session', SID, '--socket', '/x/a.sock']).verdict, 'BLOCKED_ON_PERMISSION');
  assert.strictEqual(firePrompt(env, repo, sB, ['--session', SID, '--socket', '/x/b.sock']).verdict, 'BLOCKED_ON_PERMISSION');
  assert.strictEqual(cards(repo).length, 0, 'no card is opened for either socket');
  const recA = readJ(stateRecordFile(sA));
  const recB = readJ(stateRecordFile(sB));
  const legacyA = legacyCard(env, repo, { session: recA.session });
  const legacyB = legacyCard(env, repo, { session: recB.session });
  fs.writeFileSync(stateRecordFile(sA), JSON.stringify({ ...recA, card: { file: legacyA.file, id: legacyA.id } }));
  fs.writeFileSync(stateRecordFile(sB), JSON.stringify({ ...recB, card: { file: legacyB.file, id: legacyB.id } }));
  assert.strictEqual(cards(repo).length, 2);
  const empty = path.join(sA, 'empty.txt');
  fs.writeFileSync(empty, 'normal screen\n');
  assert.strictEqual(watch(env, repo, sA, empty, 13000, ['--session', SID, '--socket', '/x/a.sock']).verdict, 'cleared');
  const left = cards(repo);
  assert.strictEqual(left.length, 1, 'the second socket still keeps its own legacy card');
  assert.strictEqual(left[0].id, legacyB.id);
});
