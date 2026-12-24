/**
 * Tests for the BLOCKED_ON_PERMISSION detection (rm-block item 4, lane permwatch).
 *   - hook path: hooks/awaiting-owner.js on the REAL PermissionRequest + Notification(permission_prompt) payloads captured from a
 *     Claude Code 2.1.318 session under bypassPermissions (hooks/fixtures/permission-block-real.jsonl; the Notification came 6.0 s
 *     after the PermissionRequest)
 * Detection only: nothing here sends keys; tmux is never started.
 * Run: node --test hooks/permission-block.test.js
 */
'use strict';
require('./tests/isolate-self.js');
require('../scripts/lib/test-git-env'); // drop ambient GIT_DIR & co and the account's global git config so fixture git cannot write into the launching repo or run its hooks

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const ATTN = process.env.PB_ATTN || path.join(ROOT, 'hooks', 'awaiting-owner.js');
const EV = fs.readFileSync(path.join(__dirname, 'fixtures', 'permission-block-real.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const [PERM, NOTIF] = EV;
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
