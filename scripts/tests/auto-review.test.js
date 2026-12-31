'use strict';

// auto-review.test.js — scripts/auto-review.js (Fleet-Task 01MB4VD4YYQT2SYS22A3ZNQSYR).
//
// Everything is faked: a temp git repo whose origin URL ends in /fleet.git (no network), a
// fake fleet binary (FLEET_BIN) that logs its argv, a fake resolve-dispatch and a fake
// dispatch-review (AUTOPILOT_AUTO_REVIEW_RESOLVE / AUTOPILOT_AUTO_REVIEW_SCRIPT). HOME and
// the state dir are temp dirs: no real dispatch, no real ticket writes, no merge, no push.
// Run: node --test scripts/tests/auto-review.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO = path.resolve(__dirname, '..', '..');
const AUTO_REVIEW_JS = path.join(REPO, 'scripts', 'auto-review.js');
const TICKET_RUN_SH = path.join(REPO, 'scripts', 'ticket-run.sh');
const TASK_ID = '01MB4VD4YYQT2SYS22A3ZNQSYR';
const IMPL_MODEL = 'claude-sonnet-5.6'; // anthropic family
const IMPL_RUNNER = 'claude-native';
const BRANCH = 'feat/x';
const FLEET_ORIGIN = 'https://fleet.invalid/fleet.git'; // last path component: fleet

// ---- fakes ---------------------------------------------------------------------------

const FLEET_STUB = `#!/usr/bin/env bash
# fake fleet: logs every argv as one JSON line; answers task show / owners from fixtures.
if [ -n "\${FLEET_ARGV_LOG:-}" ]; then
  node -e 'require("fs").appendFileSync(process.env.FLEET_ARGV_LOG, JSON.stringify(process.argv.slice(1)) + "\\n");' -- "$@"
fi
case "\${1:-} \${2:-}" in
  "task show") cat "\${FAKE_TASK_JSON:-/dev/null}" ;;
  "owners "*) cat "\${FAKE_OWNERS_JSON:-/dev/null}" ;;
esac
exit 0
`;

const RESOLVE_STUB = `#!/usr/bin/env bash
# fake resolve-dispatch: prints the configured pool lines (FAKE_POOL_LINES, newline-separated).
printf '%s\\n' "\${FAKE_POOL_LINES:-}"
`;

const REVIEW_STUB = `#!/usr/bin/env bash
# fake dispatch-review: logs argv; copies the --spec-file; prints the configured verdict JSON.
if [ -n "\${FAKE_REVIEW_LOG:-}" ]; then
  node -e 'require("fs").appendFileSync(process.env.FAKE_REVIEW_LOG, JSON.stringify(process.argv.slice(1)) + "\\n");' -- "$@"
fi
prev=""
for a in "$@"; do
  if [ "\$prev" = "--spec-file" ] && [ -n "\${FAKE_SPEC_COPY:-}" ]; then cp "\$a" "\$FAKE_SPEC_COPY"; fi
  prev="\$a"
done
if [ -n "\${FAKE_REVIEW_JSON:-}" ]; then
  printf '%s\\n' "\$FAKE_REVIEW_JSON"
else
  printf '%s\\n' '{"runner":"x","model":"y","status":"reviewed","verdict":"SHIP-AS-IS","findings":"looks fine"}'
fi
`;

// The task show payload the fake fleet answers with (the {task:...} wrapper the CLI may use).
const TASK_JSON = JSON.stringify({
  task: {
    task_id: TASK_ID,
    title: '[S] 自動審查測試',
    body: 'do the thing',
    done_when: { total: 1, checked: 0 },
    done_when_items: [{ text: 'evidence exists' }],
  },
});
const OWNERS_JSON = JSON.stringify({ owners: [{ owner: 'owner-seat', lead: 'chair-lead' }] });

// Pool lines in the resolver's format; codex(gpt)=openai and agy(gemini)=google are both
// cross-family against the anthropic implementer.
const POOL_CROSS = 'codex:gpt-6.1-terra available:true effort:high\nagy:gemini-3-pro available:true effort:high';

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
      const probe = path.join(c, `.ar-probe-${process.pid}-${Date.now()}`);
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

function revParse(cwd, ref, env) {
  return git(cwd, ['rev-parse', ref], env);
}

function readJsonl(p) {
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

function flagValue(argv, flag) {
  const i = argv.indexOf(flag);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
}

function commentTexts(fx) {
  return readJsonl(fx.fleetLog)
    .filter((a) => a[0] === 'task' && a[1] === 'comment')
    .map((a) => a[3]);
}

function workArgvs(fx) {
  return readJsonl(fx.fleetLog).filter((a) => a[0] === 'task' && a[1] === 'work');
}

// One fixture: temp git repo (develop base + feat/x commit, origin -> fleet.git), temp HOME
// and state dir, fake fleet/resolve/review binaries with their logs.
function makeFixture(t, opts = {}) {
  const base = scratchBase();
  const root = fs.mkdtempSync(path.join(base, 'ar-'));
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
    GIT_AUTHOR_NAME: 'AutoReview Test',
    GIT_AUTHOR_EMAIL: 'autoreview@example.invalid',
    GIT_COMMITTER_NAME: 'AutoReview Test',
    GIT_COMMITTER_EMAIL: 'autoreview@example.invalid',
  };
  git(repo, ['init', '-b', 'develop'], gitEnv);
  git(repo, ['config', 'user.name', 'AutoReview Test'], gitEnv);
  git(repo, ['config', 'user.email', 'autoreview@example.invalid'], gitEnv);
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git(repo, ['add', 'base.txt'], gitEnv);
  git(repo, ['commit', '-m', 'base'], gitEnv);
  const baseSha = revParse(repo, 'develop', gitEnv);
  git(repo, ['checkout', '-b', BRANCH], gitEnv);
  fs.writeFileSync(path.join(repo, 'change.txt'), 'change\n');
  git(repo, ['add', 'change.txt'], gitEnv);
  git(repo, ['commit', '-m', 'feat: change'], gitEnv);
  const head = revParse(repo, BRANCH, gitEnv);
  git(repo, ['remote', 'add', 'origin', opts.originUrl || FLEET_ORIGIN], gitEnv);

  const fleetLog = path.join(root, 'fleet-argv.jsonl');
  const reviewLog = path.join(root, 'review-argv.jsonl');
  const specCopy = path.join(root, 'spec-copy.txt');
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: root,
    GIT_CONFIG_GLOBAL: path.join(home, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    FLEET_BIN: writeExecutable(path.join(root, 'bin', 'fleet'), FLEET_STUB),
    FLEET_ARGV_LOG: fleetLog,
    FAKE_TASK_JSON: (() => { const p = path.join(root, 'task.json'); fs.writeFileSync(p, TASK_JSON); return p; })(),
    FAKE_OWNERS_JSON: (() => { const p = path.join(root, 'owners.json'); fs.writeFileSync(p, OWNERS_JSON); return p; })(),
    AUTOPILOT_AUTO_REVIEW_STATE_DIR: stateDir,
    AUTOPILOT_AUTO_REVIEW_RESOLVE: writeExecutable(path.join(root, 'bin', 'resolve-dispatch.sh'), RESOLVE_STUB),
    AUTOPILOT_AUTO_REVIEW_SCRIPT: writeExecutable(path.join(root, 'bin', 'dispatch-review.sh'), REVIEW_STUB),
    FAKE_REVIEW_LOG: reviewLog,
    FAKE_SPEC_COPY: specCopy,
    ...opts.env,
  };
  return { root, home, stateDir, repo, fleetLog, reviewLog, specCopy, env, head, baseSha };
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

// ---- the cases -------------------------------------------------------------------------

test('SHIP: one comment names the chair and both engines; nothing is merged or pushed', (t) => {
  const fx = makeFixture(t);
  const r = runAutoReview(fx, { FAKE_POOL_LINES: POOL_CROSS });
  assert.equal(r.status, 0);
  assert.equal(r.json.outcome, 'ship');
  const comments = commentTexts(fx);
  assert.equal(comments.length, 1);
  const c = comments[0];
  assert.ok(c.startsWith('[auto-review] 審過'), c);
  assert.ok(c.includes(BRANCH) && c.includes(fx.head.slice(0, 12)), c);
  assert.ok(c.includes('codex/gpt-6.1-terra'), `reviewer engine missing: ${c}`);
  assert.ok(c.includes(IMPL_MODEL), `implementer engine missing: ${c}`);
  assert.ok(c.includes('@chair-lead'), `chair missing: ${c}`);
  assert.ok(c.includes('請合併') && c.includes('不自動合併'), c);
  // The review ran exactly once, on the cross-family seat, with the full contract argv.
  const calls = readJsonl(fx.reviewLog);
  assert.equal(calls.length, 1);
  assert.equal(flagValue(calls[0], '--runner'), 'codex');
  assert.equal(flagValue(calls[0], '--model'), 'gpt-6.1-terra');
  assert.equal(flagValue(calls[0], '--head-sha'), fx.head);
  assert.equal(flagValue(calls[0], '--fleet-task'), TASK_ID);
  assert.ok(fs.existsSync(flagValue(calls[0], '--diff-file')) === false, 'diff file must be removed with the temp dir');
  // The spec baseline carried the ticket title/body/done_when.
  const spec = fs.readFileSync(fx.specCopy, 'utf8');
  assert.ok(spec.includes('自動審查測試'), spec);
  assert.ok(spec.includes('do the thing'), spec);
  assert.ok(spec.includes('evidence exists'), spec);
  // No merge, no push: refs untouched, and no merge/work verb ever reached fleet.
  assert.equal(revParse(fx.repo, BRANCH, fx.env), fx.head);
  assert.equal(revParse(fx.repo, 'develop', fx.env), fx.baseSha);
  const verbs = readJsonl(fx.fleetLog).map((a) => a.join(' '));
  assert.ok(!verbs.some((v) => /\b(merge|push|close|done)\b/.test(v)), verbs.join('\n'));
  // Default: no work-field writes.
  assert.deepEqual(workArgvs(fx), []);
});

test('a same-family reviewer seat is skipped; the cross-family seat reviews', (t) => {
  const fx = makeFixture(t);
  const pool = 'claude-native:claude-opus-5.6 available:true effort:high\ncodex:gpt-6.1-terra available:true effort:high';
  const r = runAutoReview(fx, { FAKE_POOL_LINES: pool });
  assert.equal(r.json.outcome, 'ship');
  const calls = readJsonl(fx.reviewLog);
  assert.equal(calls.length, 1);
  assert.equal(flagValue(calls[0], '--runner'), 'codex');
  assert.equal(flagValue(calls[0], '--model'), 'gpt-6.1-terra');
  const comments = commentTexts(fx);
  assert.equal(comments.length, 1);
  assert.ok(comments[0].includes('codex/gpt-6.1-terra'), comments[0]);
});

test('all seats same family (or grok/unavailable): no_reviewer, the review script never runs', (t) => {
  const fx = makeFixture(t);
  const pool = 'claude-native:claude-opus-5.6 available:true effort:high\ngrok:grok-4.7 available:true effort:high\ncodex:gpt-6.1-terra available:false';
  const r = runAutoReview(fx, { FAKE_POOL_LINES: pool });
  assert.equal(r.status, 0);
  assert.equal(r.json.outcome, 'no_reviewer');
  assert.equal(fs.existsSync(fx.reviewLog), false, 'the review script must never run');
  const comments = commentTexts(fx);
  assert.equal(comments.length, 1);
  assert.ok(comments[0].startsWith('[auto-review] 未審'), comments[0]);
  assert.ok(comments[0].includes(fx.head.slice(0, 12)), comments[0]);
});

test('implementer family unknown: fail closed, not reviewed', (t) => {
  const fx = makeFixture(t);
  const r = runAutoReview(fx, { FAKE_POOL_LINES: POOL_CROSS }, { '--impl-model': 'mystery-engine-9000', '--impl-runner': 'mystery' });
  assert.equal(r.status, 0);
  assert.equal(r.json.outcome, 'no_reviewer');
  assert.equal(fs.existsSync(fx.reviewLog), false, 'the review script must never run');
  const comments = commentTexts(fx);
  assert.equal(comments.length, 1);
  assert.equal(comments[0], `[auto-review] ${BRANCH} ${fx.head.slice(0, 12)}: implementer engine family unknown, not reviewed`);
});

test('FIX-THEN-SHIP: not_ship comment with the collapsed findings', (t) => {
  const fx = makeFixture(t);
  const env = {
    FAKE_POOL_LINES: POOL_CROSS,
    FAKE_REVIEW_JSON: '{"status":"reviewed","verdict":"FIX-THEN-SHIP","findings":"first line\\nsecond line"}',
    AUTOPILOT_AUTO_REVIEW_WORK: '1',
  };
  const r = runAutoReview(fx, env);
  assert.equal(r.status, 0);
  assert.equal(r.json.outcome, 'not_ship');
  const comments = commentTexts(fx);
  assert.equal(comments.length, 1);
  const c = comments[0];
  assert.ok(c.includes('[auto-review] 未過（FIX-THEN-SHIP）'), c);
  assert.ok(c.includes(BRANCH) && c.includes(fx.head.slice(0, 12)), c);
  assert.ok(c.includes('codex/gpt-6.1-terra'), c);
  assert.ok(c.includes('first line second line'), `findings must collapse newlines: ${c}`);
  // The work rows: review started, then the not-SHIP write row.
  const works = workArgvs(fx);
  assert.equal(works.length, 2, JSON.stringify(works));
  assert.deepEqual(works.map((a) => flagValue(a, '--step')), ['review', 'write']);
  assert.equal(flagValue(works[1], '--reason'), 'review_failed');
  assert.equal(flagValue(works[1], '--note'), 'first line second line');
});

test('second run for the same head is "already" and reviews nothing twice', (t) => {
  const fx = makeFixture(t);
  const env = { FAKE_POOL_LINES: POOL_CROSS };
  const first = runAutoReview(fx, env);
  assert.equal(first.json.outcome, 'ship');
  const second = runAutoReview(fx, env);
  assert.equal(second.status, 0);
  assert.equal(second.json.outcome, 'already');
  assert.equal(readJsonl(fx.reviewLog).length, 1, 'the review must not run twice');
  assert.equal(commentTexts(fx).length, 1, 'the comment must not be posted twice');
  // The marker carries the final outcome.
  const marker = path.join(fx.stateDir, `${TASK_ID}-${fx.head.slice(0, 12)}.json`);
  assert.ok(fs.existsSync(marker));
  assert.equal(JSON.parse(fs.readFileSync(marker, 'utf8')).outcome, 'ship');
});

test('switch off: AUTOPILOT_AUTO_REVIEW=0, and a non-fleet origin with the env unset', (t) => {
  const fx = makeFixture(t);
  const zero = runAutoReview(fx, { AUTOPILOT_AUTO_REVIEW: '0', FAKE_POOL_LINES: POOL_CROSS });
  assert.equal(zero.status, 0);
  assert.equal(zero.json.outcome, 'off');
  assert.equal(fs.existsSync(fx.fleetLog), false, 'off must touch no fleet at all');
  assert.equal(fs.existsSync(fx.reviewLog), false);
  assert.deepEqual(fs.readdirSync(fx.stateDir), [], 'off must not create a marker');

  const fx2 = makeFixture(t, { originUrl: 'https://git.invalid/other-repo.git' });
  const unset = runAutoReview(fx2, { FAKE_POOL_LINES: POOL_CROSS });
  assert.equal(unset.status, 0);
  assert.equal(unset.json.outcome, 'off');
  assert.equal(fs.existsSync(fx2.fleetLog), false);
  assert.equal(fs.existsSync(fx2.reviewLog), false);

  // The explicit "1" forces on even for a non-fleet origin.
  const forced = runAutoReview(fx2, { AUTOPILOT_AUTO_REVIEW: '1', FAKE_POOL_LINES: POOL_CROSS });
  assert.equal(forced.json.outcome, 'ship');
});

test('work writes: absent by default, present with AUTOPILOT_AUTO_REVIEW_WORK=1', (t) => {
  const fx = makeFixture(t);
  const off = runAutoReview(fx, { FAKE_POOL_LINES: POOL_CROSS });
  assert.equal(off.json.outcome, 'ship');
  assert.deepEqual(workArgvs(fx), [], 'default off: no work writes');

  const fx2 = makeFixture(t);
  const on = runAutoReview(fx2, { FAKE_POOL_LINES: POOL_CROSS, AUTOPILOT_AUTO_REVIEW_WORK: '1' });
  assert.equal(on.json.outcome, 'ship');
  const works = workArgvs(fx2);
  assert.equal(works.length, 2, JSON.stringify(works));
  // seatWrite shortens a 32+ hex run (the 40-hex head rides as its first 16).
  const head16 = fx2.head.slice(0, 16);
  const steps = works.map((a) => flagValue(a, '--step'));
  assert.deepEqual(steps, ['review', 'merge']);
  for (const a of works) {
    assert.equal(a[0], 'task');
    assert.equal(a[1], 'work');
    assert.equal(a[2], TASK_ID);
    assert.equal(flagValue(a, '--repo'), 'fleet');
    assert.equal(flagValue(a, '--branch'), BRANCH);
    assert.equal(flagValue(a, '--head'), head16);
  }
  // The review row precedes the comment; the merge row follows it.
  const verbs = readJsonl(fx2.fleetLog).map((a) => a.join(' '));
  assert.ok(verbs.findIndex((v) => v.includes('--step review')) < verbs.findIndex((v) => v.includes('task comment')), verbs.join('\n'));
  assert.ok(verbs.findIndex((v) => v.includes('task comment')) < verbs.findIndex((v) => v.includes('--step merge')), verbs.join('\n'));
});

test('a refused comment is kept in the marker and re-sent on the next run without a second review', (t) => {
  const fx = makeFixture(t);
  const refusing = writeExecutable(path.join(fx.root, 'bin', 'fleet-refuse'), '#!/bin/sh\n[ "$2" = comment ] && { echo "refused: task_terminal" >&2; exit 1; }\nexit 1\n');
  const lost = runAutoReview(fx, { FAKE_POOL_LINES: POOL_CROSS, FLEET_BIN: refusing });
  assert.equal(lost.json.outcome, 'ship');
  assert.match(lost.json.write_failed, /task_terminal/);
  const again = runAutoReview(fx, { FAKE_POOL_LINES: POOL_CROSS });
  assert.equal(again.json.outcome, 'already');
  assert.equal(again.json.resent, true);
  assert.equal(commentTexts(fx).length, 1);
  assert.equal(readJsonl(fx.reviewLog).length, 1);
  assert.equal(runAutoReview(fx, { FAKE_POOL_LINES: POOL_CROSS }).json.resent, undefined);
  assert.equal(commentTexts(fx).length, 1);
});

test('bad arguments exit 2', (t) => {
  const fx = makeFixture(t);
  const missing = spawnSync(process.execPath, [AUTO_REVIEW_JS, '--task', TASK_ID], { encoding: 'utf8', env: fx.env });
  assert.equal(missing.status, 2);
  const badHead = runAutoReview(fx, {}, { '--head': 'not-a-sha' });
  assert.equal(badHead.status, 2);
  assert.equal(badHead.json.outcome, 'bad_args');
  const unknown = spawnSync(process.execPath, [AUTO_REVIEW_JS, '--task', TASK_ID, '--nope', 'x'], { encoding: 'utf8', env: fx.env });
  assert.equal(unknown.status, 2);
});

// The ticket-run side: the function is cheap enough to run for real (extracted and driven
// with stub node/setsid/nohup), PLUS a textual check that its call sits inside the
// --branch-only terminal block, after `cat "$STATE_TMP"` and before the refill trigger.
function extractFn(src, name) {
  const lines = src.split('\n');
  const start = lines.findIndex((l) => l.startsWith(`${name}() {`));
  if (start < 0) return null;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i] === '}') return lines.slice(start, i + 1).join('\n');
  }
  return null;
}

test('ticket-run: the auto-review call is inside the branch-only block', (t) => {
  const src = fs.readFileSync(TICKET_RUN_SH, 'utf8');
  const lines = src.split('\n');
  const start = lines.findIndex((l) => l.includes('if [ "$BRANCH_ONLY" -eq 1 ] && [ -n "${COMMIT:-}" ]; then'));
  assert.ok(start >= 0, 'the --branch-only terminal block is gone');
  let end = -1;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i] === 'fi') { end = i; break; }
  }
  assert.ok(end > start, 'the --branch-only block has no closing fi');
  const block = lines.slice(start, end + 1);
  const catIdx = block.findIndex((l) => l.includes('cat "$STATE_TMP"'));
  const callIdx = block.findIndex((l) => l.includes('trigger_auto_review_after_terminal || true'));
  const refillIdx = block.findIndex((l) => l.includes('trigger_refill_after_terminal || true'));
  assert.ok(catIdx >= 0 && callIdx > catIdx && refillIdx > callIdx, `call must sit between cat and refill: ${block.join('\n')}`);
});

test('ticket-run: trigger_auto_review_after_terminal starts node detached with the right argv', (t) => {
  const src = fs.readFileSync(TICKET_RUN_SH, 'utf8');
  const fn = extractFn(src, 'trigger_auto_review_after_terminal');
  assert.ok(fn, 'trigger_auto_review_after_terminal is not defined in ticket-run.sh');

  const base = scratchBase();
  const root = fs.mkdtempSync(path.join(base, 'ar-tr-'));
  t.after(() => rmrf(root));
  const home = path.join(root, 'home');
  const stubBin = path.join(root, 'stubbin');
  fs.mkdirSync(home);
  fs.mkdirSync(stubBin);
  const nodeLog = path.join(root, 'node-argv.log');
  // Stub node (logs argv, one line per invocation) and pass-through setsid/nohup.
  writeExecutable(path.join(stubBin, 'node'), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${nodeLog}"\nexit 0\n`);
  writeExecutable(path.join(stubBin, 'setsid'), '#!/usr/bin/env bash\nexec "$@"\n');
  writeExecutable(path.join(stubBin, 'nohup'), '#!/usr/bin/env bash\nexec "$@"\n');

  const harness = (extraEnv, vars) => `
set -u
export PATH="${stubBin}:${process.env.PATH}"
export HOME="${home}"
export FLEET_TASK="${TASK_ID}"
export COMMIT="${'0123456789abcdef0123456789abcdef01234567'}"
export BRANCH="${BRANCH}"
export BASE="develop"
export REPO_ROOT="${root}"
export SELF_DIR="/nonexistent-self-dir"
export TICKET_RUN_AUTO_REVIEW="${AUTO_REVIEW_JS}"
${vars}
${extraEnv}
${fn}
trigger_auto_review_after_terminal
echo "rc=$?"
for _ in $(seq 1 200); do [ -s "${nodeLog}" ] && break; sleep 0.02; done
exit 0
`;

  const runHarness = (extraEnv = '', vars = 'IMPL_ACTUAL_MODEL=""\nIMPL_ACTUAL_RUNNER=""\nIMPL_MODEL="gpt-6.1-terra"\nIMPL_RUNNER="codex"\n') =>
    spawnSync('bash', ['-c', harness(extraEnv, vars)], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: home } });

  // Default (env unset): the detached launch carries the full contract argv.
  let r = runHarness();
  assert.match(r.stdout, /rc=0/);
  let launched = fs.readFileSync(nodeLog, 'utf8').trim();
  assert.ok(launched.includes(AUTO_REVIEW_JS), launched);
  for (const frag of ['--task', TASK_ID, '--repo-root', root, '--branch', BRANCH, '--head', '0123456789abcdef0123456789abcdef01234567', '--base', 'develop', '--impl-model', 'gpt-6.1-terra', '--impl-runner', 'codex']) {
    assert.ok(launched.includes(frag), `missing ${frag} in: ${launched}`);
  }
  // The log file rides the default state dir under HOME.
  const runLog = path.join(home, '.local', 'state', 'autopilot', 'auto-review', 'run.log');
  assert.ok(fs.existsSync(runLog), 'run.log missing under $HOME/.local/state/autopilot/auto-review');

  // IMPL_ACTUAL_* lead over the requested IMPL_*.
  fs.rmSync(nodeLog, { force: true });
  r = runHarness('', 'IMPL_ACTUAL_MODEL="claude-opus-5.6"\nIMPL_ACTUAL_RUNNER="claude-native"\nIMPL_MODEL="gpt-6.1-terra"\nIMPL_RUNNER="codex"\n');
  assert.match(r.stdout, /rc=0/);
  launched = fs.readFileSync(nodeLog, 'utf8').trim();
  assert.ok(launched.includes('claude-opus-5.6') && launched.includes('claude-native'), launched);
  assert.ok(!launched.includes('gpt-6.1-terra'), launched);

  // AUTOPILOT_AUTO_REVIEW=0: never started.
  fs.rmSync(nodeLog, { force: true });
  r = runHarness('export AUTOPILOT_AUTO_REVIEW=0\n');
  assert.match(r.stdout, /rc=0/);
  assert.equal(fs.existsSync(nodeLog), false, 'AUTOPILOT_AUTO_REVIEW=0 must not start the process');

  // Empty FLEET_TASK: never started.
  fs.rmSync(nodeLog, { force: true });
  r = runHarness('', 'FLEET_TASK=""\nIMPL_ACTUAL_MODEL=""\nIMPL_ACTUAL_RUNNER=""\nIMPL_MODEL="gpt-6.1-terra"\nIMPL_RUNNER="codex"\n');
  assert.match(r.stdout, /rc=0/);
  assert.equal(fs.existsSync(nodeLog), false, 'an empty FLEET_TASK must not start the process');
});