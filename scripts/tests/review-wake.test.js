'use strict';

// review-wake.test.js — scripts/lib/review-wake.js, driven through a REAL scripts/auto-review.js
// run (Fleet-Task 01MB4VD4YYQT2SYS22A3ZNQSYR).
//
// A ticket comment is a record; the wake-up is the message. These cases pin the message side:
// who it goes to, what the body carries, and that it goes out exactly ONCE per (task, head-12,
// conclusion) — including when the lib CLI is called by hand against the same state dir.
//
// Everything is faked, exactly as scripts/tests/auto-review.test.js does it: a temp git repo
// whose origin ends in /fleet.git (no network), a fake fleet binary (FLEET_BIN) that logs every
// argv, a fake resolve-dispatch and a fake dispatch-review, temp HOME and temp state dir. The
// REAL fleet is never called and nothing is ever merged, pushed or closed.
// Run: node --test scripts/tests/review-wake.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO = path.resolve(__dirname, '..', '..');
const AUTO_REVIEW_JS = path.join(REPO, 'scripts', 'auto-review.js');
const REVIEW_WAKE_JS = path.join(REPO, 'scripts', 'lib', 'review-wake.js');
const TASK_ID = '01MB4VD4YYQT2SYS22A3ZNQSYR';
const IMPL_MODEL = 'claude-sonnet-5.6'; // anthropic family
const IMPL_RUNNER = 'claude-native';
const BRANCH = 'feat/x';
const FLEET_ORIGIN = 'https://fleet.invalid/fleet.git'; // last path component: fleet
const CHAIR = 'chair-lead'; // the lead of the fake `owners` payload below
const FAKE_ACK_ID = '01FAKEWAKE0000000000000001'; // the message_id inside the fake send ack

// ---- fakes ---------------------------------------------------------------------------

// The fake fleet: logs every argv as one JSON line, answers `owners` / `task show` from
// fixtures, and accepts everything else (a `send` therefore lands as a logged row and nothing
// else). It is a stub on disk under the temp root — the real fleet is never on this PATH.
const FLEET_STUB = `#!/usr/bin/env bash
if [ -n "\${FLEET_ARGV_LOG:-}" ]; then
  node -e 'require("fs").appendFileSync(process.env.FLEET_ARGV_LOG, JSON.stringify(process.argv.slice(1)) + "\\n");' -- "$@"
fi
case "\${1:-}" in
  "send")
    # FAKE_SEND_JSON shapes the answer: unset or 1 = the JSON ack (the default), 0 = nothing at
    # all, human = a human line (「已送出 <id>」) printed BEFORE the same JSON ack — which is how
    # the real fleet answers, so the ack never sits alone on line 1.
    if [ "\${FAKE_SEND_JSON:-1}" = human ]; then printf '%s\\n' '已送出 fake-msg-human'; fi
    if [ "\${FAKE_SEND_JSON:-1}" != 0 ]; then printf '%s\\n' '{"message_id":"${FAKE_ACK_ID}","ok":true}'; fi ;;
esac
case "\${1:-} \${2:-}" in
  "task show") cat "\${FAKE_TASK_JSON:-/dev/null}" ;;
  "owners "*) cat "\${FAKE_OWNERS_JSON:-/dev/null}" ;;
esac
exit 0
`;

const RESOLVE_STUB = `#!/usr/bin/env bash
printf '%s\\n' "\${FAKE_POOL_LINES:-}"
`;

const REVIEW_STUB = (json) => `#!/usr/bin/env bash
if [ -n "\${FAKE_REVIEW_LOG:-}" ]; then
  node -e 'require("fs").appendFileSync(process.env.FAKE_REVIEW_LOG, JSON.stringify(process.argv.slice(1)) + "\\n");' -- "$@"
fi
printf '%s\\n' '${json}'
`;

const TASK_JSON = JSON.stringify({ task: { task_id: TASK_ID, title: '[S] 叫醒主席測試', body: 'do the thing' } });
const OWNERS_JSON = JSON.stringify({ owners: [{ owner: 'owner-seat', lead: CHAIR }] });

// codex(gpt)=openai and agy(gemini)=google are both cross-family against the anthropic
// implementer, so the review always lands on the codex seat.
const POOL_CROSS = 'codex:gpt-6.1-terra available:true effort:high\nagy:gemini-3-pro available:true effort:high';
const SHIP_JSON = '{"status":"reviewed","verdict":"SHIP-AS-IS","findings":"looks fine"}';
const FIX_JSON = '{"status":"reviewed","verdict":"FIX-THEN-SHIP","findings":"first line\\nsecond line"}';

// ---- helpers --------------------------------------------------------------------------

function rmrf(p) {
  try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* best effort */ }
}

// A writable scratch base: TMPDIR when set and writable, else os.tmpdir(), else the
// worktree-local .scratch/ (the sandbox may keep /tmp read-only).
function scratchBase() {
  const cands = [];
  if (process.env.TMPDIR) cands.push(process.env.TMPDIR);
  cands.push(os.tmpdir());
  cands.push(path.join(REPO, '.scratch'));
  for (const c of cands) {
    try {
      fs.mkdirSync(c, { recursive: true });
      const probe = path.join(c, `.rw-probe-${process.pid}-${Date.now()}`);
      fs.writeFileSync(probe, 'x');
      fs.rmSync(probe);
      return c;
    } catch { /* next candidate */ }
  }
  return os.tmpdir();
}

function writeExecutable(p, body) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body, { mode: 0o755 });
  return p;
}

function git(cwd, args, env) {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} -> ${r.status}\n${r.stderr}`);
  return String(r.stdout).trim();
}

function readJsonl(p) {
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

// Every `send` row the fake fleet saw: [{to, body}].
function sends(fx) {
  return readJsonl(fx.fleetLog)
    .filter((a) => a[0] === 'send')
    .map((a) => ({ to: a[1], body: a[2] }));
}

// One fixture: temp git repo (develop base + feat/x commit, origin -> fleet.git), temp HOME and
// state dir, fake fleet/resolve/review binaries with their logs.
function makeFixture(t, opts = {}) {
  const base = scratchBase();
  const root = fs.mkdtempSync(path.join(base, 'rw-'));
  t.after(() => rmrf(root));
  const home = path.join(root, 'home');
  const stateDir = path.join(root, 'state');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(home);
  fs.mkdirSync(stateDir);
  fs.mkdirSync(repo);
  const gitEnv = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: root,
    GIT_CONFIG_GLOBAL: path.join(home, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'ReviewWake Test',
    GIT_AUTHOR_EMAIL: 'reviewwake@example.invalid',
    GIT_COMMITTER_NAME: 'ReviewWake Test',
    GIT_COMMITTER_EMAIL: 'reviewwake@example.invalid',
  };
  git(repo, ['init', '-b', 'develop'], gitEnv);
  git(repo, ['config', 'user.name', 'ReviewWake Test'], gitEnv);
  git(repo, ['config', 'user.email', 'reviewwake@example.invalid'], gitEnv);
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git(repo, ['add', 'base.txt'], gitEnv);
  git(repo, ['commit', '-m', 'base'], gitEnv);
  const baseSha = git(repo, ['rev-parse', 'develop'], gitEnv);
  git(repo, ['checkout', '-b', BRANCH], gitEnv);
  fs.writeFileSync(path.join(repo, 'change.txt'), 'change\n');
  git(repo, ['add', 'change.txt'], gitEnv);
  git(repo, ['commit', '-m', 'feat: change'], gitEnv);
  const head = git(repo, ['rev-parse', BRANCH], gitEnv);
  git(repo, ['remote', 'add', 'origin', opts.originUrl || FLEET_ORIGIN], gitEnv);

  const fleetLog = path.join(root, 'fleet-argv.jsonl');
  const reviewLog = path.join(root, 'review-argv.jsonl');
  const write = (name, body) => {
    const p = path.join(root, name);
    fs.writeFileSync(p, body);
    return p;
  };
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: root,
    GIT_CONFIG_GLOBAL: path.join(home, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    FLEET_BIN: writeExecutable(path.join(root, 'bin', 'fleet'), FLEET_STUB),
    FLEET_ARGV_LOG: fleetLog,
    FAKE_TASK_JSON: write('task.json', TASK_JSON),
    FAKE_OWNERS_JSON: write('owners.json', OWNERS_JSON),
    AUTOPILOT_AUTO_REVIEW_STATE_DIR: stateDir,
    AUTOPILOT_AUTO_REVIEW_RESOLVE: writeExecutable(path.join(root, 'bin', 'resolve-dispatch.sh'), RESOLVE_STUB),
    AUTOPILOT_AUTO_REVIEW_SCRIPT: writeExecutable(path.join(root, 'bin', 'dispatch-review.sh'), REVIEW_STUB(opts.reviewJson || SHIP_JSON)),
    FAKE_REVIEW_LOG: reviewLog,
    ...opts.env,
  };
  return { root, home, stateDir, repo, fleetLog, reviewLog, env, head, baseSha };
}

function runAutoReview(fx, envOverrides = {}, argOverrides = {}) {
  const args = {
    '--task': TASK_ID,
    '--repo-root': fx.repo,
    '--branch': BRANCH,
    '--head': fx.head,
    '--base': 'develop',
    '--impl-model': IMPL_MODEL,
    '--impl-runner': IMPL_RUNNER,
    ...argOverrides,
  };
  const argv = Object.entries(args).flatMap(([k, v]) => [k, v]);
  const r = spawnSync(process.execPath, [AUTO_REVIEW_JS, ...argv], {
    encoding: 'utf8',
    env: { ...fx.env, ...envOverrides },
  });
  let json = null;
  try { json = JSON.parse(String(r.stdout).trim()); } catch { /* not JSON */ }
  return { ...r, json };
}

// The lib CLI, called by hand against the fixture's own state dir. Always exit 0.
function runWakeCli(fx, req, envOverrides = {}) {
  const argv = Object.entries(req).flatMap(([k, v]) => [`--${k}`, String(v)]);
  const r = spawnSync(process.execPath, [REVIEW_WAKE_JS, ...argv], {
    encoding: 'utf8',
    env: { ...fx.env, ...envOverrides },
  });
  let json = null;
  try { json = JSON.parse(String(r.stdout).trim()); } catch { /* not JSON */ }
  return { ...r, json };
}

// The body's contract: at most 4 lines, no 32+ hex run (fleet refuses one as a secret).
function assertBodyShape(body, head12) {
  const lines = String(body).split('\n');
  assert.ok(lines.length <= 4, `body must be at most 4 lines, got ${lines.length}:\n${body}`);
  assert.ok(!/[0-9a-fA-F]{32,}/.test(body), `body carries a long hex run fleet would refuse:\n${body}`);
  assert.ok(lines[0].startsWith('[auto-review] '), lines[0]);
  assert.ok(body.includes(head12), `head12 missing from body:\n${body}`);
}

// ---- the cases -------------------------------------------------------------------------

test('accept: SHIP wakes the chair once, with task, branch, commit, review file and next step', (t) => {
  const fx = makeFixture(t);
  const r = runAutoReview(fx, { FAKE_POOL_LINES: POOL_CROSS });
  assert.equal(r.status, 0);
  assert.equal(r.json.outcome, 'ship');

  const sent = sends(fx);
  assert.equal(sent.length, 1, `exactly one wake-up, got ${sent.length}:\n${JSON.stringify(sent)}`);
  assert.equal(sent[0].to, CHAIR, 'the wake goes to the owners lead');
  const body = sent[0].body;
  assertBodyShape(body, fx.head.slice(0, 12));
  assert.ok(body.includes('可收'), `SHIP is 可收:\n${body}`);
  assert.ok(body.includes(TASK_ID), `task id missing:\n${body}`);
  assert.ok(body.includes(BRANCH), `branch missing:\n${body}`);
  assert.ok(body.includes('SHIP-AS-IS'), `verdict missing:\n${body}`);
  assert.ok(body.includes('主席審閱後合併（不自動合併）'), `next step missing:\n${body}`);

  // The review file the body names exists, sits under the state dir, and carries the opinion.
  const reviewFile = path.join(fx.stateDir, `${TASK_ID}-${fx.head.slice(0, 12)}.review.txt`);
  assert.ok(body.includes(reviewFile), `body must name the review file:\n${body}`);
  assert.ok(fs.existsSync(reviewFile), 'the review file was not written');
  const recorded = fs.readFileSync(reviewFile, 'utf8');
  assert.ok(recorded.includes('SHIP-AS-IS'), recorded);
  assert.ok(recorded.includes('looks fine'), recorded);

  // The marker records the conclusion, the branch and where the opinion landed.
  const marker = JSON.parse(fs.readFileSync(path.join(fx.stateDir, `${TASK_ID}-${fx.head.slice(0, 12)}.json`), 'utf8'));
  assert.equal(marker.outcome, 'ship');
  assert.equal(marker.branch, BRANCH);
  assert.equal(marker.review_file, reviewFile);

  // A wake-up is a message: nothing here merges, pushes or closes, and the refs never move.
  const verbs = readJsonl(fx.fleetLog).map((a) => a.join(' '));
  assert.ok(!verbs.some((v) => /\b(merge|push|close|done)\b/.test(v)), verbs.join('\n'));
  assert.equal(git(fx.repo, ['rev-parse', BRANCH], fx.env), fx.head);
  assert.equal(git(fx.repo, ['rev-parse', 'develop'], fx.env), fx.baseSha);
  // The ticket comment is unchanged by all of this.
  const comments = readJsonl(fx.fleetLog).filter((a) => a[0] === 'task' && a[1] === 'comment');
  assert.equal(comments.length, 1);
});

test('human: FIX-THEN-SHIP wakes the chair with 要人處理 and the findings file', (t) => {
  const fx = makeFixture(t, { reviewJson: FIX_JSON });
  const r = runAutoReview(fx, { FAKE_POOL_LINES: POOL_CROSS });
  assert.equal(r.status, 0);
  assert.equal(r.json.outcome, 'not_ship');

  const sent = sends(fx);
  assert.equal(sent.length, 1, `exactly one wake-up, got ${sent.length}:\n${JSON.stringify(sent)}`);
  assert.equal(sent[0].to, CHAIR);
  const body = sent[0].body;
  assertBodyShape(body, fx.head.slice(0, 12));
  assert.ok(body.includes('要人處理'), `not_ship is 要人處理:\n${body}`);
  assert.ok(body.includes('FIX-THEN-SHIP'), `verdict missing:\n${body}`);
  assert.ok(body.includes(TASK_ID) && body.includes(BRANCH), body);
  // Fleet-Task 01MAZ2KH0M8PA7RWEECFH80R8E: a review that came back FIX-THEN-SHIP has an opinion
  // to act on, so the next step points at it — not at re-dispatching the branch.
  assert.ok(body.includes('審查沒過，看審查檔'), `next step missing:\n${body}`);
  const reviewFile = path.join(fx.stateDir, `${TASK_ID}-${fx.head.slice(0, 12)}.review.txt`);
  assert.ok(body.includes(reviewFile), `body must name the review file:\n${body}`);
  // The comment still carries the collapsed findings, exactly as before.
  const comments = readJsonl(fx.fleetLog).filter((a) => a[0] === 'task' && a[1] === 'comment');
  assert.equal(comments.length, 1);
  assert.ok(comments[0][3].includes('first line second line'), comments[0][3]);
});

test('the same commit twice wakes the chair once; the second run is "already" and re-sends nothing', (t) => {
  const fx = makeFixture(t);
  const env = { FAKE_POOL_LINES: POOL_CROSS };
  const first = runAutoReview(fx, env);
  assert.equal(first.json.outcome, 'ship');
  assert.equal(sends(fx).length, 1);

  const second = runAutoReview(fx, env);
  assert.equal(second.status, 0);
  assert.equal(second.json.outcome, 'already');
  assert.equal(sends(fx).length, 1, 'a re-run for the same head must not wake the chair twice');
  // The claim file is the evidence, and it records who was woken.
  const claim = path.join(fx.stateDir, `wake-${TASK_ID}-${fx.head.slice(0, 12)}-accept.json`);
  assert.ok(fs.existsSync(claim), 'the dedup claim is missing');
  assert.equal(JSON.parse(fs.readFileSync(claim, 'utf8')).to, CHAIR);
  // The claim records the courier's message_id so a later readback can cite it.
  assert.equal(JSON.parse(fs.readFileSync(claim, 'utf8')).message_id, '01FAKEWAKE0000000000000001');
});

test('a send that acks nothing still wakes the chair, and the claim carries no message_id key', (t) => {
  const fx = makeFixture(t);
  const r = runWakeCli(fx, {
    'repo-root': fx.repo, task: TASK_ID, branch: BRANCH, head: fx.head,
    conclusion: 'accept', verdict: 'SHIP-AS-IS', 'review-file': '', next: '主席審閱後合併（不自動合併）',
  }, { FAKE_SEND_JSON: '0' });
  assert.equal(r.status, 0);
  assert.equal(r.json.sent, true, `a missing ack id must not block the wake-up: ${JSON.stringify(r.json)}`);
  assert.equal(sends(fx).length, 1, `exactly one send went out, got ${sends(fx).length}`);
  const claim = path.join(fx.stateDir, `wake-${TASK_ID}-${fx.head.slice(0, 12)}-accept.json`);
  assert.ok(fs.existsSync(claim), 'the dedup claim is missing');
  const doc = JSON.parse(fs.readFileSync(claim, 'utf8'));
  // No id from the courier means NO key at all: an absent ack is not a recorded null.
  assert.equal(Object.prototype.hasOwnProperty.call(doc, 'message_id'), false, JSON.stringify(doc));
  assert.equal(doc.to, CHAIR, 'the rest of the claim is still recorded');
  assert.equal(doc.task, TASK_ID);
});

test('a human line before the JSON ack still lands the ack id in the claim', (t) => {
  const fx = makeFixture(t);
  const r = runWakeCli(fx, {
    'repo-root': fx.repo, task: TASK_ID, branch: BRANCH, head: fx.head,
    conclusion: 'accept', verdict: 'SHIP-AS-IS', 'review-file': '', next: '主席審閱後合併（不自動合併）',
  }, { FAKE_SEND_JSON: 'human' });
  assert.equal(r.status, 0);
  assert.equal(r.json.sent, true, JSON.stringify(r.json));
  const claim = path.join(fx.stateDir, `wake-${TASK_ID}-${fx.head.slice(0, 12)}-accept.json`);
  assert.ok(fs.existsSync(claim), 'the dedup claim is missing');
  const doc = JSON.parse(fs.readFileSync(claim, 'utf8'));
  // 「已送出 <id>」 is not JSON: the parse must reach the ack line under it, not give up on line 1.
  assert.equal(doc.message_id, FAKE_ACK_ID, JSON.stringify(doc));
});

test('the lib CLI against the same state dir does not resend; a different conclusion is its own wake', (t) => {
  const fx = makeFixture(t);
  const first = runAutoReview(fx, { FAKE_POOL_LINES: POOL_CROSS });
  assert.equal(first.json.outcome, 'ship');
  assert.equal(sends(fx).length, 1);

  const head12 = fx.head.slice(0, 12);
  const again = runWakeCli(fx, {
    'repo-root': fx.repo, task: TASK_ID, branch: BRANCH, head: fx.head,
    conclusion: 'accept', verdict: 'SHIP-AS-IS',
    'review-file': path.join(fx.stateDir, `${TASK_ID}-${head12}.review.txt`),
    next: '主席審閱後合併（不自動合併）',
  });
  assert.equal(again.status, 0, 'the CLI never fails the run that asked for it');
  assert.equal(again.json.sent, false);
  assert.equal(again.json.reason, 'already_sent');
  assert.equal(sends(fx).length, 1, 'the CLI must respect the claim auto-review.js left');

  // A DIFFERENT conclusion is a different claim: it goes out (and carries its own body).
  const other = runWakeCli(fx, {
    'repo-root': fx.repo, task: TASK_ID, branch: BRANCH, head: fx.head,
    conclusion: 'human', verdict: 'ship', 'review-file': '', next: '看審查意見，決定重派或改任務書',
  });
  assert.equal(other.status, 0);
  assert.equal(other.json.sent, true);
  const sent = sends(fx);
  assert.equal(sent.length, 2);
  assert.ok(sent[1].body.includes('要人處理'), sent[1].body);
  assert.ok(sent[1].body.includes('審查檔 -'), `an empty review file reads as -:\n${sent[1].body}`);
  // The first wake-up's body is untouched by the second.
  assert.ok(sent[0].body.includes('可收'), sent[0].body);
});

test('a run that never got a verdict wakes the chair as 要人處理 with no review file', (t) => {
  // No cross-family seat at all: no_reviewer. Nothing was reviewed, so the body says `-`.
  const fx = makeFixture(t);
  const pool = 'claude-native:claude-opus-5.6 available:true effort:high\ngrok:grok-4.7 available:true effort:high';
  const r = runAutoReview(fx, { FAKE_POOL_LINES: pool });
  assert.equal(r.status, 0);
  assert.equal(r.json.outcome, 'no_reviewer');
  const sent = sends(fx);
  assert.equal(sent.length, 1, `one wake-up even though nothing was reviewed:\n${JSON.stringify(sent)}`);
  assert.equal(sent[0].to, CHAIR);
  const body = sent[0].body;
  assertBodyShape(body, fx.head.slice(0, 12));
  assert.ok(body.includes('要人處理'), body);
  // Fleet-Task 01MAZ2KH0M8PA7RWEECFH80R8E: nothing was reviewed, so the message says 沒審成 and
  // why — it does not send the chair to weigh an opinion that was never formed.
  assert.ok(body.includes('沒審成，重送審查'), body);
  assert.ok(body.includes('沒審成（no cross-family reviewer available）'), `the verdict must say why nothing was concluded:\n${body}`);
  assert.ok(body.includes('審查檔 -'), `nothing was reviewed, so the review file reads -:\n${body}`);
  assert.equal(fs.existsSync(fx.reviewLog), false, 'the review script must never run');
});

test('off sends nothing, and a bad conclusion is refused before anything is written', (t) => {
  const fx = makeFixture(t, { originUrl: 'https://git.invalid/other-repo.git' });
  const off = runAutoReview(fx, { AUTOPILOT_AUTO_REVIEW: '0', FAKE_POOL_LINES: POOL_CROSS });
  assert.equal(off.json.outcome, 'off');
  assert.deepEqual(sends(fx), [], 'off must not wake anyone');
  assert.equal(fs.existsSync(fx.fleetLog), false, 'off must touch no fleet at all');

  // A conclusion outside {accept, human} is refused before the claim is even written.
  const bad = runWakeCli(fx, {
    'repo-root': fx.repo, task: TASK_ID, branch: BRANCH, head: fx.head,
    conclusion: 'maybe', verdict: 'x', 'review-file': '', next: 'y',
  });
  assert.equal(bad.status, 0);
  assert.equal(bad.json.sent, false);
  assert.equal(bad.json.reason, 'bad_conclusion:maybe');
  assert.deepEqual(sends(fx), []);
  assert.deepEqual(fs.readdirSync(fx.stateDir), [], 'a refused conclusion leaves no claim behind');
});
test('a late wake keeps the branch the conclusion was reached on', (t) => {
  const fx = makeFixture(t);
  const env = { FAKE_POOL_LINES: POOL_CROSS };
  runAutoReview(fx, env);
  // The first message never went out (claim gone); the rerun names another branch.
  fs.rmSync(path.join(fx.stateDir, `wake-${TASK_ID}-${fx.head.slice(0, 12)}-accept.json`));
  const second = runAutoReview(fx, env, { '--branch': 'feat/other' });
  assert.equal(second.json.outcome, 'already');
  const sent = sends(fx);
  assert.equal(sent.length, 2);
  assert.ok(sent[1].body.includes(`分支 ${BRANCH}`) && !sent[1].body.includes('feat/other'), sent[1].body);
});
