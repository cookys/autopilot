'use strict';
require('./lib/test-git-env'); // drop ambient GIT_DIR & co so fixture git cannot write into the launching repo
// node --test scripts/ticket-run-writeback-result.test.js
//
// Fleet-Task 01MAGKNZE7THCFNBPGSJGBTV01: the writeback comment's HUMAN lines. The second
// line is the run outcome — result=merged | result=stopped (terminal, rc) — never a
// `verdict=` word (that read like the ticket's result; verdict=success stays a JSON-only
// field for out.verdict / WRITEBACK_JSON / the refill-sweep --writeback-report readers).
// A stopped run carries reason=<cause> right after the result line: the first red test
// path (tests step log), the first MUST-FIX summary (review-driven stops), the conflict
// filenames (MERGE_LOG CONFLICT lines, which also land in detail.conflict and one stderr
// line), or the terminal detail's own reason/impl_reason. Every reason text is masked
// (maskSecrets) and hex-shortened (shortHex) before it reaches the ticket.
//
// Isolation: same fixture family as ticket-run-completion-gates.test.js — fresh temp repo
// + sandbox HOME + REFILL_CLAIM_STORE + REFILL_CLAIM_PROC_ROOT per test. No real fleet,
// no real ticket, no real config. The fleet stub CAPTURES the comment body (the writeback
// comment is the only `task comment` a NO_COMMENT=1 run writes).
//
// Negative controls (run by mutating the implementation, then reverting):
//   - reverting the body line to `verdict=...` turns test (a) red on its own assertion
//     message; dropping the reason= line turns (b)/(c)/(d) red the same way.
//   - FIXED (the last test): replacing the review-stop gate (const reviewStopped = ...) in
//     the writeback pass with an always-true constant turns (e)/(f) red — the stale round-1
//     review finding resurfaces as the reason of a stop the review did not cause.
//   - FIXED (the second-to-last test): removing the two review_exhausted marks from the
//     repair-budget escalations turns (h) red — the budget stop falls back to the generic
//     detail cause instead of the first review finding.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const { mkTestTmp } = require('./lib/test-tmp');

const SCRIPTS = __dirname;
const TICKET_RUN = path.join(SCRIPTS, 'ticket-run.sh');
const TASK = '01MAWBTXTTESTTASKKEY0000AA'; // 26-char Crockford base32 ULID

// Runtime-built fake secret / long hex (never literals in this source: a secret-shaped
// string in the diff is a refused commit — secret_in_diff). The key is vendor-prefixed
// (maskSecrets masks it), the hex run is 40 chars of pure hex (shortHex shortens it).
const fakeKey = ['sk', 'test', 'x'.repeat(30)].join('-');
const fakeHex = 'ab'.repeat(20);

function cleanGitEnv() {
  const e = { ...process.env };
  const count = Number(e.GIT_CONFIG_COUNT);
  if (Number.isSafeInteger(count) && count >= 0) {
    for (let i = 0; i < count; i += 1) { delete e[`GIT_CONFIG_KEY_${i}`]; delete e[`GIT_CONFIG_VALUE_${i}`]; }
  }
  delete e.GIT_CONFIG_COUNT;
  delete e.GIT_CONFIG_PARAMETERS;
  delete e.GIT_ALLOW_PROTOCOL;
  e.GIT_CONFIG_GLOBAL = path.join(__dirname, 'lib', 'test-gitconfig');
  e.GIT_CONFIG_NOSYSTEM = '1';
  if (process.env.__CG_HOME) e.HOME = process.env.__CG_HOME;
  e.GIT_AUTHOR_NAME = 't';
  e.GIT_AUTHOR_EMAIL = 't@t';
  e.GIT_COMMITTER_NAME = 't';
  e.GIT_COMMITTER_EMAIL = 't@t';
  return e;
}

function git(cwd, args) {
  const r = cp.spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 60000, env: cleanGitEnv() });
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
  return (r.stdout || '').trim();
}

// A local file remote push/fetches only with the allowance set (git >= 2.38 refuses the
// file transport; the sandbox lockdown is already dropped by cleanGitEnv).
function gitFile(cwd, args) {
  const r = cp.spawnSync('git', ['-c', 'protocol.file.allow=always'].concat(args), {
    cwd, encoding: 'utf8', timeout: 60000, env: cleanGitEnv(),
  });
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
  return (r.stdout || '').trim();
}

function makeWorld(prefix, opts = {}) {
  const root = mkTestTmp(`ticket-run-wbr-${prefix}-`);
  process.env.__CG_HOME = path.join(root, 'home');
  fs.mkdirSync(process.env.__CG_HOME, { recursive: true });
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q', '-b', 'develop']);
  git(repo, ['config', 'user.name', 't']);
  git(repo, ['config', 'user.email', 't@t']);
  git(repo, ['commit', '-q', '--allow-empty', '-m', 'base']);
  const base = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['checkout', '-q', '-b', 'feat/x']);
  fs.writeFileSync(path.join(repo, 'afile'), 'a\n');
  git(repo, ['add', 'afile']);
  git(repo, ['commit', '-q', '-m', 'c1', '-m', `Fleet-Task: ${TASK}`]);
  git(repo, ['branch', 'baseref', base]);
  git(repo, ['checkout', '-q', 'develop']);
  const remote = path.join(root, 'remote.git');
  git(repo, ['init', '-q', '--bare', remote]);
  git(repo, ['remote', 'add', 'origin', remote]);
  // The merge path fetches origin/develop before merging (REMOTE_NAME=origin for a base
  // without a remote prefix) — the bare origin carries the same history.
  gitFile(repo, ['push', '-q', 'origin', 'develop']);
  const store = path.join(root, 'store');
  const proc = path.join(root, 'proc');
  fs.mkdirSync(store, { recursive: true });
  fs.mkdirSync(proc, { recursive: true });
  const brief = path.join(root, 'brief.md');
  fs.writeFileSync(brief, 'Make a small clean update.\n');
  const show = path.join(root, 'show.json');
  fs.writeFileSync(show, JSON.stringify({ title: 't', revision: 'rev-g', done_when_items: [{ text: 'x', evidence: 'ev-1' }], assignee: 'alpha--seat', comments: [] }));
  const commentFile = path.join(root, 'writeback-comment.txt');
  const rails = path.join(root, 'rails');
  fs.mkdirSync(rails, { recursive: true });
  // The hetero stub: commits on feat/x and reports the rail result JSON — unless
  // STUB_REFUSED is set, when it reports the refusal reason instead (impl_failed).
  fs.writeFileSync(path.join(rails, 'hetero'), [
    '#!/usr/bin/env bash',
    'repo=""',
    'prev=""',
    'for a in "$@"; do',
    '  if [ "$prev" = "--repo-root" ]; then repo="$a"; fi',
    '  prev="$a"',
    'done',
    '[ -n "$repo" ] || exit 1',
    // Call counting (STUB_IMPL_COUNT): the Nth dispatch can refuse instead of committing
    // (STUB_REFUSE_CALL / STUB_REFUSE_REASON) — the round-2 engine-refusal scenario.
    'count_file="${STUB_IMPL_COUNT:-}"',
    'if [ -n "$count_file" ]; then',
    '  n=0; [ -f "$count_file" ] && n="$(cat "$count_file")"',
    '  n=$((n+1)); printf \'%s\' "$n" > "$count_file"',
    '  if [ -n "${STUB_REFUSE_CALL:-}" ] && [ "$n" -eq "$STUB_REFUSE_CALL" ]; then',
    '    printf \'{"status":"refused","reason":"%s"}\\n\' "${STUB_REFUSE_REASON:-engine_unavailable: no_free_slot}"',
    '    exit 0',
    '  fi',
    'fi',
    'if [ -n "${STUB_REFUSED:-}" ]; then',
    '  printf \'{"status":"refused","reason":"%s"}\\n\' "$STUB_REFUSED"',
    '  exit 0',
    'fi',
    'git -C "$repo" checkout -q feat/x',
    'echo "stub work" >> "$repo/stub-work.txt"',
    'git -C "$repo" add stub-work.txt',
    `git -C "$repo" commit -qm "stub: ${TASK}" -m "Fleet-Task: ${TASK}"`,
    'sha="$(git -C "$repo" rev-parse HEAD)"',
    `printf '{"status":"committed","tip_verify":{"status":"pass","commit":"%s"},"commit":"%s","runner":"stub","model":"stub-model"}\\n' "$sha" "$sha"`,
    'exit 0',
    '',
  ].join('\n'));
  // The review stub: SHIP-AS-IS by default; STUB_VERDICT/FINDINGS switch it to a
  // needs-repair verdict carrying findings (the first line is the first MUST-FIX).
  // Call counting (STUB_REVIEW_COUNT): from the second call, STUB_VERDICT2/STUB_FINDINGS2
  // take over — the round-1 FIX-THEN-SHIP -> round-2 SHIP-AS-IS scenario; from the third
  // call, STUB_VERDICT3/STUB_FINDINGS3 take precedence — the rounds-exhausted scenario
  // where the final review's finding differs from every earlier round's.
  fs.writeFileSync(path.join(rails, 'review'), [
    '#!/usr/bin/env bash',
    'head=""',
    'prev=""',
    'for a in "$@"; do',
    '  if [ "$prev" = "--head-sha" ]; then head="$a"; fi',
    '  prev="$a"',
    'done',
    'rv_count="${STUB_REVIEW_COUNT:-}"',
    'if [ -n "$rv_count" ]; then',
    '  n=0; [ -f "$rv_count" ] && n="$(cat "$rv_count")"',
    '  n=$((n+1)); printf \'%s\' "$n" > "$rv_count"',
    '  if [ "$n" -ge 2 ] && [ -n "${STUB_VERDICT2:-}" ]; then STUB_VERDICT="$STUB_VERDICT2"; STUB_FINDINGS="${STUB_FINDINGS2:-}"; fi',
    '  if [ "$n" -ge 3 ] && [ -n "${STUB_VERDICT3:-}" ]; then STUB_VERDICT="$STUB_VERDICT3"; STUB_FINDINGS="${STUB_FINDINGS3:-}"; fi',
    'fi',
    'findings="${STUB_FINDINGS:-}"',
    `printf '{"runner":"stub","model":"stub-model","status":"reviewed","verdict":"%s","head_sha":"%s","findings":"%s"}\\n' "\${STUB_VERDICT:-SHIP-AS-IS}" "$head" "$findings"`,
    'exit 0',
    '',
  ].join('\n'));
  // The suites stub: green by default; STUB_SUITES_RC=1 prints the affected-suites
  // contract line `rc=<n> <path>` for one red test and exits 1.
  fs.writeFileSync(path.join(rails, 'suites.js'), [
    '#!/usr/bin/env node',
    'if (process.env.STUB_SUITES_RC === "1") {',
    '  process.stdout.write("rc=1 " + process.env.STUB_RED_TEST + "\\n");',
    '  process.exit(1);',
    '}',
    'process.exit(0)',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(rails, 'hot-path.js'),
    '#!/usr/bin/env node\n' + 'process.stdout.write(\'{"hot":false,"matched":[]}\' + String.fromCharCode(10))\n');
  fs.writeFileSync(path.join(rails, 'fleet'), [
    '#!/usr/bin/env bash',
    `case "$1 $2" in`,
    `  "task show") cat "${show}"; exit 0;;`,
    `  "task comment") printf '%s' "$4" >"${commentFile}"; exit 0;;`,
    '  *) exit 0;;',
    'esac',
    '',
  ].join('\n'));
  // The resolve-dispatch stub (TICKET_RUN_RESOLVE_DISPATCH seam): the repair ladder's
  // seat walk answers deterministically — a second implementer seat (never ridden: the
  // rails echo stub/stub-model) and a three-family reviewer pool, so rounds 2 and 3 both
  // resolve a different-family reviewer instead of escalating on seat resolution.
  // STUB_RESOLVE_NO_IMPL=1 empties the implementer answer: the ladder then escalates on
  // "no next implementer engine".
  fs.writeFileSync(path.join(rails, 'resolve'), [
    '#!/usr/bin/env bash',
    'role=""',
    'prev=""',
    'for a in "$@"; do',
    '  if [ "$prev" = "--role" ]; then role="$a"; fi',
    '  prev="$a"',
    'done',
    'if [ "$role" = "implementer" ]; then',
    '  [ -n "${STUB_RESOLVE_NO_IMPL:-}" ] || printf \'{"runner":"stub2","model":"gpt-impl-stub2"}\\n\'',
    '  exit 0',
    'fi',
    'if [ "$role" = "trio" ]; then',
    '  printf \'agy:gemini-review-stub available:true\\ncodex:gpt-review-stub available:true\\nclaude-native:claude-review-stub available:true\\n\'',
    'fi',
    'exit 0',
    '',
  ].join('\n'));
  fs.chmodSync(path.join(rails, 'resolve'), 0o755);
  for (const f of ['hetero', 'review', 'suites.js', 'hot-path.js', 'fleet']) fs.chmodSync(path.join(rails, f), 0o755);
  // The fake land-branch (merge-conflict scenario): a status=conflict JSON + exit 1, and
  // (LAND_MODE=conflict) one CONFLICT line on stderr — ticket-run captures land-branch's
    // stderr into MERGE_LOG, where the conflict reader reads it.
  const landScript = path.join(rails, 'fake-land.js');
  fs.writeFileSync(landScript, [
    '#!/usr/bin/env node',
    'if (process.env.LAND_MODE === "conflict") {',
    '  process.stderr.write("CONFLICT (content): Merge conflict in a.txt\\n");',
    '}',
    'process.stdout.write(JSON.stringify({ status: "conflict", sha: "" }) + "\\n");',
    'process.exit(1);',
    '',
  ].join('\n'));
  fs.chmodSync(landScript, 0o755);
  // --known-red selects the land-branch merge path (the seam's own contract); the list
  // itself is empty — the suites stub decides green/red on its own.
  const knownRed = path.join(root, 'known-red.txt');
  fs.writeFileSync(knownRed, '');
  return { root, repo, store, proc, brief, rails, base, commentFile, landScript, knownRed };
}

function env(w, extra) {
  return {
    PATH: process.env.PATH,
    HOME: path.join(w.root, 'home'),
    TMPDIR: w.root,
    LANG: 'C.UTF-8',
    REFILL_CLAIM_STORE: w.store,
    REFILL_CLAIM_PROC_ROOT: w.proc,
    ...(extra || {}),
  };
}

function run(cmd, args, w, extraEnv) {
  const r = cp.spawnSync(cmd, args, { cwd: w.repo, encoding: 'utf8', timeout: 180000, env: env(w, extraEnv) });
  return { rc: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

// A NO_COMMENT run writes exactly ONE `task comment`: the writeback body.
// `script` defaults to the real ticket-run.sh; the fixed negative control passes a mutant.
function runWriter(w, args, extraEnv, script) {
  const extra = {
    FLEET_BIN: path.join(w.rails, 'fleet'),
    TICKET_RUN_HETERO: path.join(w.rails, 'hetero'),
    TICKET_RUN_REVIEW: path.join(w.rails, 'review'),
    TICKET_RUN_SUITES: path.join(w.rails, 'suites.js'),
    TICKET_RUN_HOT_PATH: path.join(w.rails, 'hot-path.js'),
    AUTOPILOT_TICKET_RUN_NO_COMMENT: '1',
    ...(extraEnv || {}),
  };
  return run('bash', [script || TICKET_RUN, '--brief', w.brief, '--fleet-task', TASK, '--repo-root', w.repo, '--branch', 'feat/x', '--base', 'baseref', '--no-push', ...(args || [])], w, extra);
}

function writebackBody(w) {
  return fs.readFileSync(w.commentFile, 'utf8');
}

function lastState(stdout) {
  // The state doc is the (pretty-printed) tail of the run's stdout.
  const lines = stdout.split('\n');
  const start = lines.findIndex((l) => l.startsWith('{'));
  return JSON.parse(lines.slice(start).join('\n'));
}

function lineOf(body, prefix) {
  const line = body.split('\n').find((l) => l.startsWith(prefix));
  assert.ok(line, `a line starting "${prefix}" must exist in the comment:\n${body}`);
  return line;
}

const FIRST_FINDING = 'MUST-FIX-ONE: handler drops the retry budget on an empty payload';

// (a) merged: the second line is result=merged terminal=merged rc=0 — no reason= line, no
// verdict= word anywhere in the human comment. The JSON record keeps verdict=success.
test('(a) merged: result=merged, no reason=, no verdict=; JSON verdict stays success', { timeout: 180000 }, () => {
  const w = makeWorld('merged-');
  const r = runWriter(w);
  assert.equal(r.rc, 0, `the run must merge: rc=${r.rc}\n${r.stderr}\n${r.stdout.slice(-800)}`);
  const body = writebackBody(w);
  // Line 1 is the idempotency key (prepended by lib/fleet-task.js), line 2 the run record,
  // line 3 — the second element of the composed body — is the result line.
  assert.equal(body.split('\n')[0].startsWith('[writeback] key='), true, `line 1 is the idempotency key:\n${body}`);
  assert.equal(body.split('\n')[2], 'result=merged terminal=merged rc=0', `the result line names the run outcome:\n${body}`);
  assert.match(body, /^result=merged /m, `the result=merged line is present:\n${body}`);
  assert.doesNotMatch(body, /reason=/, `a merged run carries no reason= line:\n${body}`);
  assert.doesNotMatch(body, /verdict=/, `the human comment never says verdict=:\n${body}`);
  const state = lastState(r.stdout);
  assert.equal(state.terminal, 'merged');
  assert.equal(state.writeback.verdict, 'success', 'the JSON verdict field stays verdict=success');
  assert.equal(state.writeback.terminal, 'merged');
  assert.equal(state.writeback.writeback, 'written');
});

// (b) tests red: result=stopped terminal=red, and reason= names the FIRST red test path
// from the tests step record's log (the affected-suites `rc=<n> <path>` line).
test('(b) tests red: reason= carries the red test file', { timeout: 180000 }, () => {
  const w = makeWorld('red-');
  const r = runWriter(w, [], { STUB_SUITES_RC: '1', STUB_RED_TEST: 'scripts/alpha.test.js' });
  assert.equal(r.rc, 1, 'a red gate is terminal red');
  const body = writebackBody(w);
  assert.equal(body.split('\n')[2], 'result=stopped terminal=red rc=1', `the result line marks the stop:\n${body}`);
  assert.equal(lineOf(body, 'reason='), 'reason=scripts/alpha.test.js', `the reason names the red test:\n${body}`);
  const state = lastState(r.stdout);
  assert.equal(state.terminal, 'red');
  assert.equal(state.writeback.verdict, 'success', 'verdict=success stays the JSON writeback verdict for a stopped run too');
});

// (c) review-driven verdict but a NON-review escalation: the ladder cannot resolve a next
// implementer seat, so the run stops on seat resolution, not on the review — the reason is
// the escalation's own detail cause, never the review finding (only a review-driven stop
// — needs_fix, or the review-exhausted escalated — may name firstFinding).
test('(c) ladder cannot resolve a seat: reason= is the escalation cause, not the finding', { timeout: 180000 }, () => {
  const w = makeWorld('fix-');
  // The \\n travels as a JSON escape through the stub's printf (a raw newline would break
  // the result JSON); JSON.parse turns it back into the findings' second line.
  const findings = `${FIRST_FINDING}\\nFOLLOW-UP: strengthen the negative control`;
  const r = runWriter(w, [], {
    TICKET_RUN_RESOLVE_DISPATCH: path.join(w.rails, 'resolve'),
    STUB_RESOLVE_NO_IMPL: '1',
    STUB_VERDICT: 'FIX-THEN-SHIP', STUB_FINDINGS: findings,
  });
  assert.equal(r.rc, 3, `the repair ladder escalates: rc=${r.rc}\n${r.stderr}\n${r.stdout.slice(-800)}`);
  const body = writebackBody(w);
  assert.equal(lineOf(body, 'result='), 'result=stopped terminal=escalated rc=3', `the result line marks the stop:\n${body}`);
  assert.equal(lineOf(body, 'reason='), 'reason=no next implementer engine from resolve-dispatch', `the reason is the escalation's own cause:\n${body}`);
  assert.doesNotMatch(body, /MUST-FIX-ONE/, `a non-review escalation never carries the review finding:\n${body}`);
});

// (d1) engine unavailable: the rail's refusal reason rides detail.impl_reason and becomes
// the reason= line verbatim (masked).
test('(d1) impl refused: reason= follows the detail impl_reason', { timeout: 180000 }, () => {
  const w = makeWorld('refused-');
  const r = runWriter(w, [], { STUB_REFUSED: 'engine_unavailable: no_free_slot' });
  assert.equal(r.rc, 1, 'a refused impl is terminal impl_failed');
  const body = writebackBody(w);
  assert.equal(lineOf(body, 'result='), 'result=stopped terminal=impl_failed rc=1', `line 2 marks the stop:\n${body}`);
  assert.equal(lineOf(body, 'reason='), 'reason=engine_unavailable: no_free_slot', `the reason follows the detail:\n${body}`);
});

// (d2) merge conflict: the CONFLICT line in MERGE_LOG becomes detail.conflict, one stderr
// line, and the reason= filenames. Negative control: no CONFLICT line — no conflict field,
// no stderr line, and a reason without the filename.
test('(d2) merge conflict: detail.conflict + stderr line + reason= filename', { timeout: 180000 }, () => {
  const w = makeWorld('conflict-');
  // --known-red selects the land-branch merge path, where the fake land script fails.
  const r = runWriter(w, ['--known-red', w.knownRed], { TICKET_RUN_LAND: w.landScript, LAND_MODE: 'conflict' });
  assert.equal(r.rc, 1, `a landing failure is terminal merge_failed\n${r.stderr}\n${r.stdout.slice(-800)}`);
  const state = lastState(r.stdout);
  assert.equal(state.terminal, 'merge_failed');
  assert.deepEqual(state.detail.conflict, ['content: a.txt'], `detail.conflict carries kind + path:\n${JSON.stringify(state.detail)}`);
  assert.match(r.stderr, /ticket-run: merge conflict: content a\.txt/, `the stderr one-liner:\n${r.stderr}`);
  const body = writebackBody(w);
  assert.match(body, /^reason=content: a\.txt$/m, `the reason names the conflicting file:\n${body}`);

  // Negative control: the same landing failure WITHOUT a CONFLICT line in the log —
  // no conflict field, no stderr line, no filename anywhere in the comment.
  const w2 = makeWorld('noconflict-');
  const r2 = runWriter(w2, ['--known-red', w2.knownRed], { TICKET_RUN_LAND: w2.landScript, LAND_MODE: 'plain' });
  assert.equal(r2.rc, 1, 'the landing still fails');
  const state2 = lastState(r2.stdout);
  assert.equal(state2.terminal, 'merge_failed');
  assert.equal(state2.detail.conflict, undefined, 'no CONFLICT line means no conflict field');
  assert.doesNotMatch(r2.stderr, /ticket-run: merge conflict:/, 'no stderr conflict line');
  const body2 = writebackBody(w2);
  assert.doesNotMatch(body2, /a\.txt/, 'no filename in the comment');
  assert.equal(lineOf(body2, 'reason='), 'reason=land_status=conflict', `the reason falls back to the land status:\n${body2}`);
});

// Masking: the reason text goes through maskSecrets (the fake vendor key is masked) and
// shortHex (the 40-char hex run is shortened) before it reaches the ticket. Both fakes
// are built at runtime; neither literal appears in this source file.
test('masking: secret-shaped and long-hex runs never reach the comment verbatim', { timeout: 180000 }, () => {
  const w = makeWorld('mask-');
  const reason = `${fakeKey} and ${fakeHex} gone`;
  const r = runWriter(w, [], { STUB_REFUSED: reason });
  assert.equal(r.rc, 1, 'the refused terminal');
  const body = writebackBody(w);
  assert.match(body, /reason=/, `the reason line exists:\n${body}`);
  assert.doesNotMatch(body, /x{30}/, `the fake key material is masked away:\n${body}`);
  assert.doesNotMatch(body, /sk-test/, `the vendor-prefixed fake key never survives:\n${body}`);
  assert.match(body, /〔已遮罩〕/, `the mask marker is on the ticket:\n${body}`);
  assert.doesNotMatch(body, new RegExp(fakeHex), `the 40-char hex run is shortened:\n${body}`);
  assert.match(body, /a{8}|ab/, 'the shortened hex prefix remains readable');
});

// (e) round-1 review FIX-THEN-SHIP, round-2 engine refused (no free slot): the reason is
// the ENGINE cause (detail.impl_reason), never round 1's review finding — the finding is
// stale the moment the run stops for a non-review cause.
test('(e) round-2 engine refused: reason= is the engine cause, not round 1 finding', { timeout: 180000 }, () => {
  const w = makeWorld('r2refused-');
  const findings = `${FIRST_FINDING}\\nFOLLOW-UP: strengthen the negative control`;
  const r = runWriter(w, [], {
    TICKET_RUN_RESOLVE_DISPATCH: path.join(w.rails, 'resolve'),
    STUB_IMPL_COUNT: path.join(w.root, 'impl-count'),
    STUB_REFUSE_CALL: '2', // round 1 commits, round 2 is refused
    STUB_VERDICT: 'FIX-THEN-SHIP', STUB_FINDINGS: findings,
  });
  assert.equal(r.rc, 3, `a refused round-2 impl escalates: rc=${r.rc}\n${r.stderr}\n${r.stdout.slice(-800)}`);
  const state = lastState(r.stdout);
  assert.equal(state.terminal, 'escalated');
  assert.equal(state.detail.impl_reason, 'engine_unavailable: no_free_slot', `the engine cause rides the detail:\n${JSON.stringify(state.detail)}`);
  const body = writebackBody(w);
  assert.equal(lineOf(body, 'result='), 'result=stopped terminal=escalated rc=3', `the result line marks the stop:\n${body}`);
  assert.equal(lineOf(body, 'reason='), 'reason=engine_unavailable: no_free_slot', `the reason is the engine cause:\n${body}`);
  assert.doesNotMatch(body, /MUST-FIX-ONE/, `round 1 review finding never reaches the ticket:\n${body}`);
});

// (f) round-1 review FIX-THEN-SHIP, the round-2 repair SHIPs, then the merge fails: the
// reason is the merge cause (the land status), never round 1's review finding. The land
// conflict here carries no parseable CONFLICT line, so the reason falls to land_status —
// the seat firstFinding used to steal even on a merge stop.
test('(f) round-2 merge fails: reason= is the merge cause, not round 1 finding', { timeout: 180000 }, () => {
  const w = makeWorld('r2conflict-');
  const findings = `${FIRST_FINDING}\\nFOLLOW-UP: strengthen the negative control`;
  const r = runWriter(w, ['--known-red', w.knownRed], {
    TICKET_RUN_RESOLVE_DISPATCH: path.join(w.rails, 'resolve'),
    STUB_REVIEW_COUNT: path.join(w.root, 'review-count'),
    STUB_VERDICT: 'FIX-THEN-SHIP', STUB_FINDINGS: findings,
    STUB_VERDICT2: 'SHIP-AS-IS', // the round-2 repair ships
    TICKET_RUN_LAND: w.landScript, LAND_MODE: 'plain',
  });
  assert.equal(r.rc, 1, `a landing failure is terminal merge_failed\n${r.stderr}\n${r.stdout.slice(-800)}`);
  const state = lastState(r.stdout);
  assert.equal(state.terminal, 'merge_failed');
  assert.equal(state.detail.conflict, undefined, 'no CONFLICT line means no conflict field');
  const body = writebackBody(w);
  assert.equal(lineOf(body, 'result='), 'result=stopped terminal=merge_failed rc=1', `the result line marks the stop:\n${body}`);
  assert.equal(lineOf(body, 'reason='), 'reason=land_status=conflict', `the reason names the merge cause:\n${body}`);
  assert.doesNotMatch(body, /MUST-FIX-ONE/, `round 1 review finding never reaches the ticket:\n${body}`);
});

// (g) the ladder spends its review rounds and the review is still short: the escalated IS
// review-driven (its detail carries review_exhausted), so the reason IS the first MUST-FIX.
test('(g) review rounds exhausted: reason= stays the first MUST-FIX summary', { timeout: 180000 }, () => {
  const w = makeWorld('rounds-');
  const findings = `${FIRST_FINDING}\\nFOLLOW-UP: strengthen the negative control`;
  const r = runWriter(w, [], {
    TICKET_RUN_RESOLVE_DISPATCH: path.join(w.rails, 'resolve'),
    TICKET_RUN_FIX_ROUND_CAP: '5', // the budget outlives MAX_ROUNDS: the loop bound fires
    STUB_VERDICT: 'FIX-THEN-SHIP', STUB_FINDINGS: findings,
  });
  assert.equal(r.rc, 3, `the spent ladder escalates: rc=${r.rc}\n${r.stderr}\n${r.stdout.slice(-800)}`);
  const state = lastState(r.stdout);
  assert.equal(state.terminal, 'escalated');
  assert.equal(state.detail.review_exhausted, true, `the escalated marks itself review-driven:\n${JSON.stringify(state.detail)}`);
  const body = writebackBody(w);
  assert.equal(lineOf(body, 'result='), 'result=stopped terminal=escalated rc=3', `the result line marks the stop:\n${body}`);
  assert.equal(lineOf(body, 'reason='), `reason=${FIRST_FINDING}`, `the reason is the first MUST-FIX summary:\n${body}`);
});

// (h) TICKET_RUN_FIX_ROUND_CAP=0: the round-1 review demands a repair and the budget is
// already spent — the most common stop. The loop extracts the findings BEFORE the cap
// check, so the escalation is review-driven (detail review_exhausted) and the reason IS
// the first MUST-FIX, never a bare "repair budget exhausted" (01MAGKNZE7THCFNBPGSJGBTV01).
test('(h) fixcap 0, round-1 review FIX-THEN-SHIP: reason= is the first review finding', { timeout: 180000 }, () => {
  const w = makeWorld('fixcap0-');
  const findings = `${FIRST_FINDING}\\nFOLLOW-UP: strengthen the negative control`;
  const r = runWriter(w, [], {
    TICKET_RUN_RESOLVE_DISPATCH: path.join(w.rails, 'resolve'),
    TICKET_RUN_FIX_ROUND_CAP: '0', // the budget is spent before the first repair round
    STUB_VERDICT: 'FIX-THEN-SHIP', STUB_FINDINGS: findings,
  });
  assert.equal(r.rc, 3, `the spent budget escalates: rc=${r.rc}\n${r.stderr}\n${r.stdout.slice(-800)}`);
  const state = lastState(r.stdout);
  assert.equal(state.terminal, 'escalated');
  assert.equal(state.detail.fix_round_cap, 0, `the cap rides the detail:\n${JSON.stringify(state.detail)}`);
  assert.equal(state.detail.review_exhausted, true, `the budget stop marks itself review-driven:\n${JSON.stringify(state.detail)}`);
  const body = writebackBody(w);
  assert.equal(lineOf(body, 'reason='), `reason=${FIRST_FINDING}`, `the reason is the first MUST-FIX summary:\n${body}`);
  assert.doesNotMatch(body, /repair budget exhausted/, `the bare budget cause never replaces the finding:\n${body}`);
});

// (i) rounds exhausted with a different final review: the reason= is the LAST round's
// first finding — re-extracted from the final REVIEW_JSON before the escalate, not the
// loop-top extraction (which holds the PREVIOUS round's review) and not round 1's.
test('(i) rounds exhausted: reason= is the last round first finding', { timeout: 180000 }, () => {
  const w = makeWorld('rounds3-');
  const round2Finding = 'MUST-FIX-TWO: round two found a different defect';
  const lastFinding = 'MUST-FIX-LAST: the final review found the surviving defect';
  const r = runWriter(w, [], {
    TICKET_RUN_RESOLVE_DISPATCH: path.join(w.rails, 'resolve'),
    TICKET_RUN_FIX_ROUND_CAP: '5', // the budget outlives MAX_ROUNDS: the loop bound fires
    STUB_REVIEW_COUNT: path.join(w.root, 'review-count-i'),
    STUB_VERDICT: 'FIX-THEN-SHIP', STUB_FINDINGS: `${FIRST_FINDING}\\nFOLLOW-UP: round one`,
    STUB_VERDICT2: 'FIX-THEN-SHIP', STUB_FINDINGS2: `${round2Finding}\\nFOLLOW-UP: round two`,
    STUB_VERDICT3: 'FIX-THEN-SHIP', STUB_FINDINGS3: `${lastFinding}\\nFOLLOW-UP: round three`,
  });
  assert.equal(r.rc, 3, `the spent ladder escalates: rc=${r.rc}\n${r.stderr}\n${r.stdout.slice(-800)}`);
  const state = lastState(r.stdout);
  assert.equal(state.terminal, 'escalated');
  assert.equal(state.detail.review_exhausted, true, `the escalated marks itself review-driven:\n${JSON.stringify(state.detail)}`);
  const body = writebackBody(w);
  assert.equal(lineOf(body, 'reason='), `reason=${lastFinding}`, `the reason is the LAST round first finding:\n${body}`);
  assert.doesNotMatch(body, /MUST-FIX-TWO/, `the previous round finding is not the reason:\n${body}`);
  assert.doesNotMatch(body, /MUST-FIX-ONE/, `round 1 finding is not the reason:\n${body}`);
});

// Fixed negative control (evidence-discipline 58): with the review-stop gate REMOVED from
// the writeback pass, (e) and (f) go red — the stale round-1 finding resurfaces as the
// reason of a stop that has nothing to do with the review.
test('negative control: without the review-stop gate the stale finding wins again', { timeout: 300000 }, () => {
  const src = fs.readFileSync(TICKET_RUN, 'utf8');
  const gate = 'const reviewStopped = terminal === "needs_fix" || detail.review_exhausted === true;';
  const selfLine = 'SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"';
  assert.ok(src.includes(gate), 'mutation anchor drifted');
  assert.ok(src.includes(selfLine), 'SELF_DIR anchor drifted');
  // The mutant runs from a temp dir, so SELF_DIR is pinned back to the real scripts dir:
  // every lib/ and default rail the writeback pass requires resolves as in the real run.
  const mutant = path.join(mkTestTmp('ticket-run-wbr-mut-'), 'ticket-run.sh');
  fs.writeFileSync(mutant, src.replace(gate, 'const reviewStopped = true;').replace(selfLine, `SELF_DIR="${SCRIPTS}"`));
  fs.chmodSync(mutant, 0o755);
  const findings = `${FIRST_FINDING}\\nFOLLOW-UP: strengthen the negative control`;

  // Scenario (e) against the mutant: the reason is round 1's finding, not the engine cause.
  const w1 = makeWorld('mut-refused-');
  const r1 = runWriter(w1, [], {
    TICKET_RUN_RESOLVE_DISPATCH: path.join(w1.rails, 'resolve'),
    STUB_IMPL_COUNT: path.join(w1.root, 'impl-count'),
    STUB_REFUSE_CALL: '2',
    STUB_VERDICT: 'FIX-THEN-SHIP', STUB_FINDINGS: findings,
  }, mutant);
  assert.equal(r1.rc, 3, `the mutant still escalates: rc=${r1.rc}\n${r1.stderr}\n${r1.stdout.slice(-800)}`);
  assert.equal(lineOf(writebackBody(w1), 'reason='), `reason=${FIRST_FINDING}`, 'mutant (e): the stale finding IS the reason — (e) is red');

  // Scenario (f) against the mutant: same for the merge stop.
  const w2 = makeWorld('mut-conflict-');
  const r2 = runWriter(w2, ['--known-red', w2.knownRed], {
    TICKET_RUN_RESOLVE_DISPATCH: path.join(w2.rails, 'resolve'),
    STUB_REVIEW_COUNT: path.join(w2.root, 'review-count'),
    STUB_VERDICT: 'FIX-THEN-SHIP', STUB_FINDINGS: findings,
    STUB_VERDICT2: 'SHIP-AS-IS',
    TICKET_RUN_LAND: w2.landScript, LAND_MODE: 'plain',
  }, mutant);
  assert.equal(r2.rc, 1, `the mutant still fails the merge: rc=${r2.rc}\n${r2.stderr}\n${r2.stdout.slice(-800)}`);
  assert.equal(lineOf(writebackBody(w2), 'reason='), `reason=${FIRST_FINDING}`, 'mutant (f): the stale finding IS the reason — (f) is red');
});

// Fixed negative control for the budget stops (evidence-discipline 58): with the two
// review_exhausted marks removed from the repair-budget escalations, (h) goes red — the
// budget stop is no longer review-driven, so the reason falls back to the generic detail
// cause instead of the first review finding.
test('negative control: without the budget-stop review_exhausted marks, (h) is red', { timeout: 300000 }, () => {
  const src = fs.readFileSync(TICKET_RUN, 'utf8');
  const mark = 'verdict:verdict||null,review_exhausted:true,reason:"repair budget exhausted';
  const selfLine = 'SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"';
  assert.ok(src.includes(selfLine), 'SELF_DIR anchor drifted');
  // Exactly the TWO repair-budget escalations carry the mark (the rounds-exhausted
  // escalation spells its own reason and must not match).
  assert.equal(src.split(mark).length - 1, 2, 'exactly the two budget-exhausted escalations carry the mark');
  const mutant = path.join(mkTestTmp('ticket-run-wbr-mut2-'), 'ticket-run.sh');
  fs.writeFileSync(mutant, src.split(mark).join('verdict:verdict||null,reason:"repair budget exhausted').replace(selfLine, `SELF_DIR="${SCRIPTS}"`));
  fs.chmodSync(mutant, 0o755);

  // Scenario (h) against the mutant: the reason is the bare budget-exhausted cause, so
  // the (h) assertion reason=FIRST_FINDING is red.
  const w = makeWorld('mut-fixcap0-');
  const findings = `${FIRST_FINDING}\\nFOLLOW-UP: strengthen the negative control`;
  const r = runWriter(w, [], {
    TICKET_RUN_RESOLVE_DISPATCH: path.join(w.rails, 'resolve'),
    TICKET_RUN_FIX_ROUND_CAP: '0',
    STUB_VERDICT: 'FIX-THEN-SHIP', STUB_FINDINGS: findings,
  }, mutant);
  assert.equal(r.rc, 3, `the mutant still escalates: rc=${r.rc}\n${r.stderr}\n${r.stdout.slice(-800)}`);
  assert.equal(lineOf(writebackBody(w), 'reason='), 'reason=repair budget exhausted across classes (round 3 is never reserved)', 'mutant (h): the generic cause wins — (h) is red');
  assert.doesNotMatch(writebackBody(w), /MUST-FIX-ONE/, 'mutant (h): the finding never reaches the ticket — (h) is red');
});

// Fleet-Task 01MB6JTNKB3STZXRV3ZWJ5VD1Q: a FINAL review conclusion wakes the chair with one
// fleet message; the intermediate repair rounds send nothing. The stub's origin names no
// owner, so the recipient is the ticket's assignee.
function wakeRun(w, extraEnv) {
  const log = path.join(w.root, 'sends.txt');
  const fleet = path.join(w.rails, 'fleet');
  const stub = fs.readFileSync(fleet, 'utf8');
  fs.writeFileSync(fleet, stub.replace('case "$1 $2" in', `if [ "$1" = "send" ]; then printf '%s\\n%s\\n--end--\\n' "$2" "$3" >>"${log}"; exit 0; fi\ncase "$1 $2" in`));
  const r = runWriter(w, [], { AUTOPILOT_TICKET_RUN_NO_COMMENT: '0', AUTOPILOT_AUTO_REVIEW_STATE_DIR: path.join(w.root, 'wake-state'), ...extraEnv });
  const sends = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('--end--\n').filter(Boolean) : [];
  return { ...r, sends };
}

test('wake (merged): one message, 可收, naming ticket, branch and commit', { timeout: 180000 }, () => {
  const w = makeWorld('wake-ok-');
  const r = wakeRun(w, {});
  assert.equal(r.rc, 0, r.stderr);
  assert.equal(r.sends.length, 1, `${r.sends.join('|')}\n${r.stderr}`);
  const head12 = git(w.repo, ['rev-parse', 'feat/x']).slice(0, 12);
  assert.ok(r.sends[0].startsWith(`alpha--seat\n[auto-review] 可收 單 ${TASK} 分支 feat/x\n提交 ${head12}`), r.sends[0]);
  assert.equal(lastState(r.stdout).terminal, 'merged', 'stdout stays the state record');
});

test('wake (repair rounds spent): one message for the whole ladder, 要人處理', { timeout: 180000 }, () => {
  const w = makeWorld('wake-fix-');
  const r = wakeRun(w, { STUB_VERDICT: 'FIX-THEN-SHIP', STUB_FINDINGS: FIRST_FINDING });
  assert.notEqual(r.rc, 0);
  assert.equal(r.sends.length, 1, `${r.sends.join('|')}\n${r.stderr}`);
  assert.ok(r.sends[0].includes('要人處理'), r.sends[0]);
});

// Fleet-Task 01MAZ2KH0M8PA7RWEECFH80R8E: a review that SHIPPED behind a red GATE used to reach
// the chair as 「看審查檔，決定重派或改任務書」, which sent it to redo work that had already
// shipped. The wake-up now names the half that actually failed. The judgement is untouched: the
// run is still terminal red and still exits non-zero.
test('wake (shipped review, red gate): the message says 審查過 and 不用重派, never 重派', { timeout: 180000 }, () => {
  const w = makeWorld('wake-gate-red-');
  const r = wakeRun(w, { STUB_SUITES_RC: '1', STUB_RED_TEST: 'scripts/alpha.test.js' });
  assert.notEqual(r.rc, 0, 'a red gate is still terminal red');
  assert.equal(r.sends.length, 1, `${r.sends.join('|')}\n${r.stderr}`);
  assert.ok(r.sends[0].includes('審查過（SHIP-AS-IS）'), r.sends[0]);
  assert.ok(r.sends[0].includes('關卡紅：scripts/alpha.test.js'), r.sends[0]);
  assert.ok(r.sends[0].includes('不用重派'), r.sends[0]);
  assert.ok(r.sends[0].includes('結論 red；審查過'), r.sends[0]);
  assert.ok(!r.sends[0].includes('重派或改任務書'), `a red gate is not a reason to re-dispatch:\n${r.sends[0]}`);
  const state = lastState(r.stdout);
  assert.equal(state.terminal, 'red', 'the terminal judgement is unchanged');
  assert.equal(state.report.review.status, 'pass');
  assert.equal(state.report.review.verdict, 'SHIP-AS-IS');
  assert.equal(state.report.gate.status, 'red');
  assert.equal(state.report.gate.item, 'scripts/alpha.test.js');
  // The three fields agree with each other, and the message carried the record's own summary.
  assert.ok(state.report.summary.includes('審查過（SHIP-AS-IS）') && state.report.summary.includes('關卡紅：scripts/alpha.test.js'), state.report.summary);
  assert.ok(state.report.next.includes('不用重派'), state.report.next);
  assert.ok(r.sends[0].includes(state.report.summary), `the message and the record must say the same thing:\n${r.sends[0]}\n${state.report.summary}`);
});

// A git that refuses `worktree remove` and logs the attempt, so the test can prove the failure
// path was actually walked rather than silently skipped. Every other git call is the real one.
function refusingWorktreeRemoveGit(w) {
  const bin = path.join(w.root, 'fakebin');
  const log = path.join(w.root, 'worktree-remove.log');
  fs.mkdirSync(bin, { recursive: true });
  const real = cp.spawnSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  assert.ok(real, 'this test needs a real git on PATH to delegate every other call to');
  fs.writeFileSync(path.join(bin, 'git'), `#!/usr/bin/env bash\ncase " $* " in\n  *" worktree remove "*) printf '%s\\n' "$*" >> '${log}'; exit 1;;\nesac\nexec '${real}' "$@"\n`, { mode: 0o755 });
  return { bin, log };
}

// The cleanup runs in the EXIT trap and already falls back to `rm -rf`; the record is written
// before it. A worktree that will not remove therefore changes nothing about the conclusion.
test('wake (merged) with a worktree cleanup that fails: terminal and report unchanged', { timeout: 180000 }, () => {
  const w = makeWorld('wake-cleanup-fail-');
  const { bin, log } = refusingWorktreeRemoveGit(w);
  const r = wakeRun(w, { PATH: `${bin}:${process.env.PATH}` });
  assert.ok(fs.existsSync(log) && fs.readFileSync(log, 'utf8').trim(), 'the refusal was never exercised, so this test would prove nothing');
  assert.equal(r.rc, 0, r.stderr);
  const state = lastState(r.stdout);
  assert.equal(state.terminal, 'merged');
  assert.equal(state.report.review.status, 'pass');
  assert.equal(state.report.gate.status, 'pass');
  assert.equal(state.report.next, '已併入，做讀回驗收');
  assert.equal(r.sends.length, 1, `${r.sends.join('|')}\n${r.stderr}`);
  assert.ok(r.sends[0].includes('可收'), r.sends[0]);
});

// Nothing selected is neither red nor passed: the wake-up says the tests did not run, and the
// terminal and exit code stay what they were (no merge).
test('wake (shipped review, zero suites selected): 測試沒跑, no red, no merge, no 重派', { timeout: 180000 }, () => {
  const w = makeWorld('wake-gate-empty-');
  const suites = path.join(w.rails, 'suites-empty.js');
  fs.writeFileSync(suites, "console.log('empty suites is not a pass: not every changed file is documentation');\nconsole.log('summary: 0 run, 1 failed');\nprocess.exit(1);\n");
  const r = wakeRun(w, { TICKET_RUN_SUITES: suites });
  assert.notEqual(r.rc, 0, 'unrun tests still do not merge');
  const state = lastState(r.stdout);
  assert.equal(state.terminal, 'red');
  assert.equal(state.report.gate.status, 'not_run');
  assert.equal(r.sends.length, 1, `${r.sends.join('|')}\n${r.stderr}`);
  assert.ok(r.sends[0].includes(state.report.summary) && r.sends[0].includes('測試沒跑'), r.sends[0]);
  assert.ok(r.sends[0].includes('先跑受影響測試，綠了再合併'), r.sends[0]);
  assert.doesNotMatch(r.sends[0], /\bred\b|關卡紅|可以合併|重派/);
});
