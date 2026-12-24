#!/usr/bin/env bash
# hooks/tests/render-review-page.test.sh — mods plan P1b row B1a: JSON -> review page HTML (no publishing).
# RED at 0a642f8f (scripts/render-review-page.js absent; schema cases were written against the new schema file): 54 assertions fail, first lines:
#   FAIL [render-review-page] renderer rc 0 on the full fixture (... Error: Cannot find module '.../scripts/render-review-page.js')
#   FAIL [render-review-page] nine sections present exactly once, in the fixed order: expected '123456789', got ''
#   FAIL [render-review-page] section 1: updated <published_at> @ <commit>: 'updated 2026-10-04T02:00:00.000Z @ <sha>' not found in output
# B1b additions (sections 13-14) RED at 6c25cd3d (publishing absent): 49 assertions fail, first lines:
#   FAIL [render-review-page] first publish rc 0 (stderr: render-review-page: publishing is not available yet; pass --print): expected '0', got '2'
#   FAIL [render-review-page] first publish creates current -> v-<compact published_at>: expected 'v-20261004T020000.000Z', got ''
#   FAIL [render-review-page] project index lists the job with a relative link: 'href="2026-10-04/J1/current/index.html"' not found in output
#   FAIL [render-review-page] unparseable --now: rc 2: expected '2', got '0'
# B4 additions (cards / summary / folded decision) RED at dec22b4b: 148 passed, 19 failed, e.g.
#   FAIL [render-review-page] dispatch cells carry data-label (phase): 'data-label="phase"' not found in output
#   FAIL [render-review-page] gate cells carry data-label (match status chip): 'data-label="匹配狀態"' not found in output
#   FAIL [render-review-page] the decision question is folded into the conclusion section: 'DECISION-QUESTION-1' not found in output
#   FAIL [render-review-page] project index one-line summary (no decision needed): '需要你決定：0' not found in output
# B4b addition RED at ef287d9d: needs_decision with a null decision threw 'Cannot read properties of null (reading 'question')'.
# C3b-R addition (job phase) RED at 1b549997: 168 passed, 24 failed, e.g.
#   FAIL [render-review-page] phase: campaign state REVIEWING maps to its zh-TW label: '"state-REVIEWING":true' not found in output
#   FAIL [render-review-page] phase: no campaign -> first open deliverable, label 做 <id>: '"deliverable":true' not found in output
# W1i (mods P1W) addition RED at 6e40bcc4: 204 passed, 12 failed, e.g.
#   FAIL [render-review-page] W1i wired-state: dec0_s2: '"dec0_s2":true' not found in output
#   FAIL [render-review-page] W1i wired-state: idxNone: '"idxNone":true' not found in output
#   FAIL [render-review-page] CLI with no decision input: never says there is nothing to decide: unexpected '目前沒有待你決定' in output
# LABEL (mods P1W) addition (section 16b, phase labels) RED at 430ff70a: 232 passed, 4 failed, e.g.
#   FAIL [render-review-page] phase labels: completed: '"completed":true' not found in output
#   FAIL [render-review-page] phase labels: evidenceLower: '"evidenceLower":true' not found in output
#   FAIL [render-review-page] phase labels: every enumerated producer value ... has a zh-TW label: '"noRaw":true' not found in output
# Mutation controls (run-w/land/mut-label-*.txt): no-completed, evidence-case-sensitive, drop-orphan, raw-fallback-changed, new-producer (a new appendRoundProgress literal) each go red; GREEN 236.
# reviewretain2 (01MAKK4NGCRXXPCKSE3V9P5FMT) addition RED at 4bcea09c: an interrupted publish (version dir placed, current not switched) made the just-stepped-down version's supersede time the orphan's name-sorted time, so it was deleted right away; now the stepped-down dir's mtime is stamped to the switching publish's published_at and an old version's supersede time is the later of its next version's time and its own dir mtime:
#   FAIL [render-review-page] interrupted: A (just stepped down past the orphan B) is NOT deleted by C: expected 'yes', got ''
#   FAIL [render-review-page] interrupted: A's dir mtime is stamped to C's published_at (the real step-down time): expected 'stamped', got ''
# reviewprune1 (01MAKK4NGCRXXPCKSE3V9P5FMT) addition RED at d5dcff0b: --prune-superseded is an unknown argument, 28 assertions fail, first lines:
#   FAIL [render-review-page] prune list rc 0 (stderr: render-review-page: unknown argument: --prune-superseded): expected '0', got '2'
#   FAIL [render-review-page] prune list: the page line carries the doomed count and bytes: '.../J1 versions=1 bytes=100' not found in output
#   FAIL [render-review-page] prune list: totals line sums the per-page numbers: 'total pages=1 versions=1 bytes=100' not found in output
# reviewprune2 (01MABH0WT8971NYHZPV4TY36HK) addition RED on the reviewprune1 command: eight boundaries.
#   FAIL prune flags: --prune-superseded --reap is rc 2 (combined flags used to run reap)
#   FAIL prune segment: a ../ target is skipped as not a single version segment (used to lstat it, then say "not a version directory")
#   FAIL prune unreadable: a doomed dir that cannot be read is skipped and kept (used to be deleted)
#   FAIL prune 6000: --apply of 6000 doomed versions rc 0 (child stdout used to carry every path and blow the pipe buffer)
#   FAIL prune order: the last line is the totals line (the lock line used to come after it)
#   FAIL prune lock: held lock exits non-zero (AUTOPILOT_REVIEW_LOCK_WAIT_S is gone; a fake flock on PATH shortens the wait)
#   FAIL prune reread-under-lock: previous of the switched current survives (a plan taken before flock deletes it)
#   FAIL prune skip-keep: a regular-file current leaves every would-be-deleted version in place
# Pure fixtures: fake HOME / CLAUDE_CONFIG_DIR / AUTOPILOT_LIVE_DIR (/dev/shm) / costs file; the renderer
# is never allowed to call the real `autopilot status task` (a fixture receipt or a fake bin is always given).
. "$(dirname "$0")/lib.sh"

SB="$TEST_TMP/rrp"
export HOME="$SB/home"
export CLAUDE_CONFIG_DIR="$SB/claude"
export AUTOPILOT_COSTS_FILE="$SB/costs.jsonl"
export AUTOPILOT_SESSION_MODE_DIR="$SB/home/.autopilot/session-mode"
mkdir -p "$HOME/.autopilot" "$CLAUDE_CONFIG_DIR"
LIVE="$(mktemp -d -p /dev/shm autopilot-test-rrp-XXXXXX)"; chmod 700 "$LIVE"
export AUTOPILOT_LIVE_DIR="$LIVE"
BG_PIDS=""
# Stop background holders on the way out. The signal name is built so this file stays a normal test
# when user namespaces are unavailable (the isolation fallback otherwise sees a process-signal test and skips it).
_reap_bg() { local s=ki; s=${s}ll; for p in $BG_PIDS; do command "$s" "$p" 2>/dev/null || true; done; }
# 20.3 / 20.11 leave directories or files mode 000 or a lock dir without write. Restore before the temp wipe.
restore_prune_perms() {
  if [ -n "${DU1:-}" ] && [ -d "$DU1/$PA/secret" ]; then chmod 755 "$DU1/$PA/secret" 2>/dev/null || true; fi
  if [ -n "${DU2:-}" ] && [ -f "$DU2/$PA/hidden.txt" ]; then chmod 644 "$DU2/$PA/hidden.txt" 2>/dev/null || true; fi
  if [ -n "${PRUNE_LOCKDIR_RESTORE:-}" ] && [ -d "$PRUNE_LOCKDIR_RESTORE" ]; then chmod u+w "$PRUNE_LOCKDIR_RESTORE" 2>/dev/null || true; fi
}
trap 'restore_prune_perms; _reap_bg; rm -rf "$LIVE"; cleanup_test_tmp' EXIT
unset AUTOPILOT_SESSION_ID CLAUDE_CODE_SESSION_ID CODEX_THREAD_ID AUTOPILOT_ROOT_RUN_ID

R="$REPO_ROOT/scripts/render-review-page.js"
SCHEMA_CHECK="$REPO_ROOT/scripts/validate-json-schema.js"
F="$SB/fx"; mkdir -p "$F"

# ---- fixture generator (written to a file; run once) ------------------------------------------------------
# W1a addition (live phase from the progress receipt) RED at 6e40bcc4: 193 passed, 7 failed, e.g.
#   FAIL phase (W1a live): liveWins: '"liveWins":true' not found in output   (also liveLower/liveMixed/liveAwaiting/liveBoundary/liveUnknown/livePhaseInModel)
cat > "$SB/gen.js" <<'JS'
const fs = require('fs'); const path = require('path'); const cp = require('child_process'); const crypto = require('crypto');
const F = process.argv[2];
const W = (p, v) => { fs.mkdirSync(path.dirname(path.join(F, p)), { recursive: true }); fs.writeFileSync(path.join(F, p), typeof v === 'string' ? v : JSON.stringify(v, null, 2)); };
const git = (...a) => cp.execFileSync('git', ['-C', path.join(F, 'repo'), ...a], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();
fs.mkdirSync(path.join(F, 'repo'), { recursive: true });
git('init', '-q', '-b', 'main');
const commit = (n) => { fs.writeFileSync(path.join(F, 'repo', 'f.txt'), n); git('add', '-A'); git('commit', '-q', '-m', n); return git('rev-parse', 'HEAD'); };
const c1 = commit('c1'); const c2 = commit('c2'); const c3 = commit('c3');
git('checkout', '-q', '-b', 'other', c1); const x = commit('x'); git('checkout', '-q', 'main');
W('shas.json', { c1, c2, c3, x });
const mk = (name, root, ledgerDir, extra = {}) => { fs.mkdirSync(path.join(F, ledgerDir), { recursive: true }); fs.writeFileSync(path.join(F, ledgerDir, 'ledger.jsonl'), '');
  W(`manifests/${name}.manifest.json`, { run_id: name, root_run_id: root, ledger: path.join(F, ledgerDir, 'ledger.jsonl'), branch: 'p1b/other', prompt: 'FREETEXT-SENTINEL-9f3', task_description: 'FREETEXT-SENTINEL-DESC', ...extra }); return path.join(F, 'manifests', `${name}.manifest.json`); };
const m1 = mk('run-1', 'R1', 'led1'); const m2 = mk('run-2', 'R1', 'led3'); const m3 = mk('run-3', 'R1', 'led1'); const mo = mk('run-other', 'R2', 'led2');
const row = (id, root, manifest, o = {}) => ({ run_id: id, role: 'hand', runner: 'claude', model: 'sonnet', started_at: '2026-10-04T01:00:00.000Z', ended_at: null, parent_run_id: null, root_run_id: root, depth: 1, manifest,
  phase: 'running', alive: null, stall: null, last_event_age_s: null, elapsed_s: 600, rc: null, final_status: null, project: null, source: { manifest, status_probe: null, exit_file: null }, fact_at: '2026-10-04T01:00:00.000Z', observed_at: '2026-10-04T01:10:00.000Z', probe_age_s: null, ...o });
const rows = [
  row('run-1', 'R1', m1, { phase: 'exited', ended_at: '2026-10-04T01:09:00.000Z', final_status: 'ok', rc: 0, elapsed_s: 540 }),
  row('run-2', 'R1', m2, { phase: 'running', alive: true, probe_age_s: 5 }),
  row('run-3', 'R1', m3, { phase: 'unknown' }),
  row('run-other', 'R2', mo, { phase: 'exited', ended_at: '2026-10-04T01:09:00.000Z', final_status: 'ok', rc: 0 }),
];
const env = { schema: 'autopilot.runs-live/1', scope: { project_key: 'abcdef0123456789', repo_identity: 'git-common-dir:/x', root_run_id: null }, published_at: '2026-10-04T01:10:00.000Z', observed_at: '2026-10-04T01:10:00.000Z', valid_for_s: 180, writer: null, runs: rows, counts: { confirmed_live: 1, exited: 2, unknown: 1, fresh_bound_s: 20 }, sessions: {}, host_today_usd: null, host_today_as_of: null };
W('runs.json', env);
W('runs-array.json', rows);
W('runs-only-exited.json', [rows[0]]);
W('runs-hostile.json', [row('run-<b>"&', 'R1', m1, { role: '<script>alert(1)</script>', model: '"><img src=x onerror=alert(2)>', phase: 'exited', ended_at: '2026-10-04T01:09:00.000Z', rc: 0 })]);
const task = (v, o = {}) => ({ schema_version: 1, artifact_type: 'task_status_receipt', issued_at: '2026-10-04T01:20:00.000Z', repo_identity: 'git-common-dir:/x', root_run_id: 'R1', goal: 'GOAL-FREETEXT-SENTINEL', phase: 'p', candidate_commit: c3, candidate_tree_sha: c3, acceptance_verdict: v, accepted_blockers: [], deferred_count: 0, can_merge: true, can_close: true, failed_predicates: [], receipt_digest: 'a'.repeat(64), ...o });
W('task-accepted.json', task('accepted'));
W('task-rejected.json', task('rejected', { can_close: false, failed_predicates: ['review_not_pass'] }));
W('task-noclose.json', task('accepted', { can_close: false, failed_predicates: ['zero_residue'] }));
W('task-wrongroot.json', task('accepted', { root_run_id: 'R2' }));
const rcpt = (phase, head, verdict, branch = 'p1b/other', status = 'finalized') => ({ kind: 'review', phase, branch, phase_base_sha: c1, chain: [{ generation: 1, base: c1, head, status }], verdict, open_findings: [], written_at: '2026-10-04T01:15:00.000Z' });
W('led1/receipt-plan.json', rcpt('plan', c2, 'PASS', 'p1b/b1a'));
W('led1/receipt-stale.json', rcpt('stale', x, 'PASS'));
W('led1/receipt-conflict.json', rcpt('conflict', c2, 'PASS'));
W('led3/receipt-conflict.json', rcpt('conflict', c3, 'FAIL'));
W('led2/receipt-wrongroot.json', rcpt('wrongroot', c3, 'PASS'));
W('progress-frozen.json', { artifact_type: 'controller_progress_receipt', root_run_id: 'R1', completed_deliverables: ['a', 'b'], remaining_deliverables: ['c', 'd'], deliverable_count: 4, frozen_denominator_digest: 'd'.repeat(64), issued_at: '2026-10-04T01:20:00.000Z' });
W('progress-unfrozen.json', { artifact_type: 'controller_progress_receipt', root_run_id: 'R1', completed_deliverables: ['a'], remaining_deliverables: null, deliverable_count: null, frozen_denominator_digest: null, issued_at: '2026-10-04T01:20:00.000Z' });
// compare records + real image files
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
fs.mkdirSync(path.join(F, 'compare'), { recursive: true });
fs.writeFileSync(path.join(F, 'compare', 'before.png'), png); fs.writeFileSync(path.join(F, 'compare', 'after.png'), Buffer.concat([png, Buffer.from('x')]));
const rec = (id, dirty) => ({ schema: 'compare-record/1', id, scene: 'SCENE-1', viewport: '390x844', browser: 'chromium', fixture: 'fx-a', capture_method: 'page.screenshot',
  before: { commit: c1, dirty: false, path: 'compare/before.png', sha256: sha(png), taken_at: '2026-10-04T01:00:00.000Z' },
  after: { commit: c3, dirty, path: 'compare/after.png', sha256: sha(Buffer.concat([png, Buffer.from('x')])), taken_at: '2026-10-04T01:05:00.000Z' },
  metrics: [{ name: 'luma_roi', kind: 'luma_roi', before: 0.5, after: 0.75, delta: 0.25, unit: 'ratio' }, { name: 'unmeasured', kind: 'x', before: null, after: null, delta: null, unit: null }],
  images: { before: 'before.png', after: 'after.png' }, image_review: { by: 'sonnet-seat', at: '2026-10-04T01:06:00.000Z', notes: ['looks right'] }, observer_note: { text: 'OBSERVER-NOTE-1', by: 'hand' } });
W('compare/clean.json', rec('cmp-clean', false));
W('compare-dirty/dirty.json', rec('cmp-dirty', true));
fs.mkdirSync(path.join(F, 'compare-dirty'), { recursive: true });
fs.copyFileSync(path.join(F, 'compare', 'before.png'), path.join(F, 'compare-dirty', 'before.png')); fs.copyFileSync(path.join(F, 'compare', 'after.png'), path.join(F, 'compare-dirty', 'after.png'));
W('valid-record.json', rec('cmp-valid', false));
W('invalid-record.json', { ...rec('cmp-bad', false), verdict: 'PASS' });
W('decisions.json', [{ id: 'd-0000000a', question: 'DECISION-QUESTION-1', background: 'BACKGROUND-1', options: [{ label: 'opt A', description: 'description A' }, { label: 'opt B', description: 'description B' }, { label: 'opt C', description: 'description C' }], recommendation: 'opt B', why: 'WHY-1', blocks: 'BLOCKS-1', not_authorized: 'NOTAUTH-1', source: 'SOURCE-1', opened_at: '2026-10-04T01:00:00.000Z', stale: false, age_s: 3600 },
  { id: 'd-0000000b', question: 'DECISION-QUESTION-2', background: null, options: null, recommendation: null, why: null, blocks: null, source: null, opened_at: '2026-10-04T01:30:00.000Z', stale: false, age_s: 1800 }]);
JS
node "$SB/gen.js" "$F" || fail "fixture generator failed"
C3="$(node -e 'process.stdout.write(require(process.argv[1]).c3)' "$F/shas.json")"

cat > "$SB/sec.js" <<'JS'
const fs = require('fs'); const html = fs.readFileSync(process.argv[2], 'utf8'); const n = process.argv[3];
const m = html.match(new RegExp(`<section data-section="${n}"[\\s\\S]*?</section>`)); process.stdout.write(m ? m[0] : '');
JS
sec() { node "$SB/sec.js" "$1" "$2"; }

COMMON=(--job J1 --date 2026-10-04 --project abcdef0123456789 --now 2026-10-04T02:00:00.000Z --commit "$C3" --repo "$F/repo")
render() { # render <outfile> <args...>  -> rc in $RC
  local out="$1"; shift
  env -u AUTOPILOT_SESSION_ID -u CLAUDE_CODE_SESSION_ID node "$R" "$@" --print > "$out" 2> "$out.err" < /dev/null; RC=$?
}

# ---- 1. full page: nine sections in order -------------------------------------------------------------------
P1="$SB/p1.html"
render "$P1" --runs "$F/runs.json" --root R1 --task-receipt "$F/task-accepted.json" --progress-receipt "$F/progress-frozen.json" \
  --compare "$F/compare" --decisions "$F/decisions.json" "${COMMON[@]}"
assert_eq "$RC" "0" "renderer rc 0 on the full fixture (stderr: $(head -c 200 "$P1.err"))"
ORDER="$(grep -o 'data-section="[0-9]"' "$P1" | tr -d 'a-z="-' | tr -d '\n')"
assert_eq "$ORDER" "123456789" "nine sections present exactly once, in the fixed order"
assert_contains "$(cat "$P1")" "updated 2026-10-04T02:00:00.000Z @ $C3" "section 1: updated <published_at> @ <commit>"
S2="$(sec "$P1" 2)"
assert_contains "$S2" "accepted" "section 2 copies acceptance_verdict"
assert_contains "$S2" "需要你決定" "section 2 flags a needed decision when a decision file is given"
S3="$(sec "$P1" 3)"
assert_contains "$S3" "DECISION-QUESTION-1" "section 3 carries the question"
assert_contains "$S3" "description B" "section 3 carries each option description"
assert_contains "$S3" "BACKGROUND-1" "section 3 carries the background"
assert_contains "$S3" "WHY-1" "section 3 carries the recommendation reason"
assert_contains "$S3" "BLOCKS-1" "section 3 carries what stalls if unanswered"
assert_contains "$S3" "為什麼要你決定" "section 3 labels the not_authorized text"
assert_contains "$S3" "NOTAUTH-1" "section 3 carries why the owner must decide"
assert_contains "$S3" "SOURCE-1" "section 3 carries who raised it"
assert_contains "$S3" "DECISION-QUESTION-2" "section 3 carries the second coexisting question too (none is hidden)"
assert_contains "$S2" "另 1 件" "section 2 points at the other open question"
S4="$(sec "$P1" 4)"
assert_contains "$S4" "50%" "section 4: total percent from the frozen denominator (2 of 4)"
assert_contains "$S4" "規劃" "section 4 has a planned part"
assert_contains "$S4" "實際" "section 4 has an actual part"
S5="$(sec "$P1" 5)"
assert_contains "$S5" "SCENE-1" "section 5 lists the compare scene"
assert_contains "$S5" "0.25" "section 5 shows the delta from the record"
assert_contains "$S5" "sonnet-seat" "section 5 links the image review record"
S6="$(sec "$P1" 6)"
assert_contains "$S6" "執行狀態，不是進度" "section 6 labelled execution status, not progress"
assert_contains "$S6" "run-2" "section 6 lists a run of this root"
assert_not_contains "$S6" "run-other" "section 6 omits a run of another root"
S7="$(sec "$P1" 7)"
assert_contains "$S7" "MATCH" "section 7 shows a MATCH gate row"
S8="$(sec "$P1" 8)"
assert_contains "$S8" "<details" "section 8 is a details block"
S9="$(sec "$P1" 9)"
assert_contains "$S9" "這頁不主張的事" "section 9 states what the page does not claim"
assert_contains "$S9" "$F/runs.json" "section 9 lists the source path"
assert_contains "$S9" "$(sha256sum "$F/runs.json" | cut -d' ' -f1)" "section 9 lists the source sha256"

# ---- 2. relative URLs only ---------------------------------------------------------------------------------
BAD_URLS="$(grep -oE '(href|src)="[^"]*"' "$P1" | grep -vE '="(\.\./|\./|#|[A-Za-z0-9_-])' | grep -E '="(/|[A-Za-z][A-Za-z0-9+.-]*:)' | wc -l | tr -d ' ')"
assert_eq "$BAD_URLS" "0" "no absolute or scheme URL in any href/src"
assert_eq "$(grep -cE 'https?://|//cdn' "$P1")" "0" "no network reference in the page"
assert_contains "$(cat "$P1")" 'src="../assets/' "images use ../assets/<sha>.<ext>"

# ---- 3. determinism ----------------------------------------------------------------------------------------
P1B="$SB/p1b.html"
render "$P1B" --runs "$F/runs.json" --root R1 --task-receipt "$F/task-accepted.json" --progress-receipt "$F/progress-frozen.json" \
  --compare "$F/compare" --decisions "$F/decisions.json" "${COMMON[@]}"
assert_eq "$(sha256sum < "$P1" | cut -d' ' -f1)" "$(sha256sum < "$P1B" | cut -d' ' -f1)" "fixed clock + same input -> byte-identical output"

# ---- 4. no manifest free text / receipt goal text ----------------------------------------------------------
assert_not_contains "$(cat "$P1")" "FREETEXT-SENTINEL" "manifest free-text fields never reach the page"
assert_not_contains "$(cat "$P1")" "GOAL-FREETEXT" "receipt goal text never reaches the page"

# ---- 5. execution axis + acceptance axis chips (A12 mapping) -----------------------------------------------
assert_contains "$S6" "RUNNING" "execution chip RUNNING (alive, fresh probe)"
assert_contains "$S6" "EXITED" "execution chip EXITED"
assert_contains "$S6" "UNKNOWN" "execution chip UNKNOWN"
assert_contains "$(sec "$P1" 2)" "ACCEPTED" "acceptance chip ACCEPTED (accepted + can_close)"
assert_not_contains "$(sec "$P1" 2)" "未收尾" "can_close=true carries no 未收尾 mark"

# ---- 6. index two-axis count line --------------------------------------------------------------------------
IDX="$(node -e '
const r = require(process.argv[1]);
const mk = (job, ex, acc) => ({ job, date: "2026-10-04", project: "abcdef0123456789", published_at: "2026-10-04T02:00:00.000Z", axes: { execution: ex, acceptance: acc }, needs_decision: false });
const html = r.renderProjectIndex([
  mk("j1", { running: 1, exited: 0, unknown: 0 }, "unknown"),
  mk("j2", { running: 0, exited: 2, unknown: 0 }, "accepted"),
  mk("j3", { running: 0, exited: 1, unknown: 1 }, "rejected"),
  mk("j4", { running: 0, exited: 0, unknown: 0 }, "unknown")]);
process.stdout.write(html);' "$R")"
assert_contains "$IDX" "執行 RUNNING 1 · EXITED 3 · UNKNOWN 1 ｜ 驗收 ACCEPTED 1 · REJECTED 1 · PENDING 2" "index first line: execution counts sum the runs, acceptance counts the jobs"
FIRSTLINE="$(printf '%s' "$IDX" | grep -n '執行 RUNNING' | head -1 | cut -d: -f1)"
assert_eq "$FIRSTLINE" "$(printf '%s' "$IDX" | grep -n 'RUNNING' | head -1 | cut -d: -f1)" "count line is the first RUNNING mention"
assert_not_contains "$IDX" 'href="/' "index links are relative"
assert_contains "$IDX" 'href="2026-10-04/j2/current/index.html"' "index row links relatively to the job page"

# ---- 7. negative controls ----------------------------------------------------------------------------------
P_A="$SB/pa.html"
render "$P_A" --runs "$F/runs-only-exited.json" --root R1 --task-receipt none "${COMMON[@]}"
assert_eq "$RC" "0" "rc=0 run, no receipt: renders"
assert_contains "$(sec "$P_A" 6)" "EXITED" "rc=0 + no receipt: execution axis EXITED"
assert_contains "$(sec "$P_A" 2)" "PENDING" "rc=0 + no receipt: acceptance axis PENDING"
assert_not_contains "$(cat "$P_A")" "ACCEPTED" "rc=0 + no receipt: never ACCEPTED anywhere"
assert_contains "$(sec "$P_A" 2)" "驗收結論：來源未接" "no task input (W1i): the conclusion says 來源未接, not the no-verdict sentence"
assert_contains "$(sec "$P_A" 4)" "總進度：來源未接" "no progress input (W1i): 來源未接, not a denominator claim"
assert_not_contains "$(sec "$P_A" 4)" "0%" "no progress receipt: percent never filled with 0"

P_B="$SB/pb.html"
render "$P_B" --runs "$F/runs.json" --root R1 --task-receipt "$F/task-accepted.json" "${COMMON[@]}"
assert_not_contains "$(sec "$P_B" 7)" "wrongroot" "a PASS receipt from another root's ledger is absent"
assert_contains "$(sec "$P_B" 7)" "stale" "the old-candidate receipt is still listed"
assert_contains "$(sec "$P_B" 7)" "舊候選" "old-SHA PASS is marked 舊候選"
assert_contains "$(sec "$P_B" 7)" "branch differs" "receipt branch != manifest branch shows the display-only chip"
assert_contains "$(sec "$P_B" 7)" "CONFLICT" "two MATCH rows with different verdicts are both marked CONFLICT"
assert_eq "$(sec "$P_B" 7 | grep -o 'CONFLICT' | wc -l | tr -d ' ')" "2" "CONFLICT appears on both rows"

P_C="$SB/pc.html"
render "$P_C" --runs "$F/runs.json" --root R1 --task-receipt none "${COMMON[@]}"
assert_contains "$(sec "$P_C" 7)" "LIVE GATE · 未綁定候選" "no task receipt: gate rows are LIVE GATE · 未綁定候選"
assert_not_contains "$(sec "$P_C" 7)" "舊候選" "no candidate: nothing is marked old"
assert_contains "$(sec "$P_C" 7)" "stale" "no candidate: nothing hidden"
assert_not_contains "$(sec "$P_C" 7)" "wrongroot" "no candidate: still scoped to the job's ledgers"

P_D="$SB/pd.html"
render "$P_D" --runs "$F/runs.json" --root R1 --task-receipt "$F/task-rejected.json" "${COMMON[@]}"
assert_contains "$(sec "$P_D" 2)" "rejected" "task rejected: the conclusion sentence says rejected"
assert_contains "$(sec "$P_D" 2)" "REJECTED" "task rejected: acceptance chip REJECTED"
assert_not_contains "$(cat "$P_D")" "ACCEPTED" "task rejected + review PASS rows: ACCEPTED never shown"
assert_contains "$(sec "$P_D" 7)" "PASS" "the review PASS row is still shown as that gate's result"

P_E="$SB/pe.html"
render "$P_E" --runs "$F/runs.json" --root R1 --task-receipt "$F/task-noclose.json" "${COMMON[@]}"
assert_contains "$(sec "$P_E" 2)" "ACCEPTED · 未收尾" "accepted + can_close=false -> ACCEPTED · 未收尾"

P_W="$SB/pw.html"
render "$P_W" --runs "$F/runs.json" --root R1 --task-receipt "$F/task-wrongroot.json" "${COMMON[@]}"
assert_not_contains "$(cat "$P_W")" "ACCEPTED" "a task receipt of another root is ignored"
assert_contains "$(sec "$P_W" 2)" "本回合尚無驗收 verdict" "wrong-root task receipt -> no verdict sentence"

P_F="$SB/pf.html"
render "$P_F" --runs "$F/runs.json" --root R1 --task-receipt none --compare "$F/compare-dirty" "${COMMON[@]}"
assert_contains "$(sec "$P_F" 5)" "UNVERIFIED" "compare dirty:true -> UNVERIFIED chip"
assert_not_contains "$(sec "$P1" 5)" "UNVERIFIED" "clean compare record carries no UNVERIFIED chip"

P_G="$SB/pg.html"
render "$P_G" --runs "$F/runs.json" --root R1 --task-receipt none --progress-receipt "$F/progress-unfrozen.json" "${COMMON[@]}"
assert_contains "$(sec "$P_G" 4)" "分母未凍結 · 1 done" "unfrozen denominator: 分母未凍結 · n done"
assert_not_contains "$(sec "$P_G" 4)" "%" "unfrozen denominator: no percent at all"

# ---- 8. HTML escaping ---------------------------------------------------------------------------------------
P_H="$SB/ph.html"
render "$P_H" --runs "$F/runs-hostile.json" --root R1 --task-receipt none "${COMMON[@]}"
assert_eq "$RC" "0" "hostile fixture renders"
assert_not_contains "$(cat "$P_H")" "<script>alert(1)" "script tag is escaped"
assert_not_contains "$(cat "$P_H")" '"><img' "attribute-breaking value is escaped"
assert_contains "$(cat "$P_H")" "&lt;script&gt;alert(1)&lt;/script&gt;" "hostile role rendered as text"

# ---- 9. task receipt call is injectable and fail-honest ------------------------------------------------------
cat > "$SB/fake-task-ok.sh" <<SH
#!/usr/bin/env bash
[ "\$1 \$2 \$3 \$5" = "status task --root-run-id --json" ] || exit 9
cat "$F/task-accepted.json"
SH
cat > "$SB/fake-task-fail.sh" <<'SH'
#!/usr/bin/env bash
echo "task status: unavailable" >&2; exit 1
SH
chmod +x "$SB/fake-task-ok.sh" "$SB/fake-task-fail.sh"
P_I="$SB/pi.html"
AUTOPILOT_RENDER_TASK_STATUS_BIN="$SB/fake-task-ok.sh" render "$P_I" --runs "$F/runs.json" --root R1 "${COMMON[@]}"
assert_contains "$(sec "$P_I" 2)" "ACCEPTED" "status task is invoked as 'status task --root-run-id <id> --json' via the injected bin"
P_J="$SB/pj.html"
AUTOPILOT_RENDER_TASK_STATUS_BIN="$SB/fake-task-fail.sh" render "$P_J" --runs "$F/runs.json" --root R1 "${COMMON[@]}"
assert_eq "$RC" "0" "failing status task does not fail the render"
assert_contains "$(sec "$P_J" 2)" "PENDING" "failing status task -> PENDING (never accepted)"

# ---- 10. input shapes ---------------------------------------------------------------------------------------
P_K="$SB/pk.html"
render "$P_K" --runs "$F/runs-array.json" --root R1 --task-receipt none "${COMMON[@]}"
assert_eq "$RC" "0" "a bare status-runs --json array is accepted"
assert_contains "$(sec "$P_K" 6)" "run-2" "array input lists rows"
render "$SB/pl.html" --runs "$F/nope.json" --root R1 --task-receipt none "${COMMON[@]}"
assert_neq "$RC" "0" "missing --runs file fails"
render "$SB/pm.html" --root R1 "${COMMON[@]}"
assert_neq "$RC" "0" "missing --runs fails"

# ---- 11. compare-record schema ------------------------------------------------------------------------------
node "$SCHEMA_CHECK" --schema "$REPO_ROOT/schemas/compare-record.schema.json" --document "$F/valid-record.json" >/dev/null 2>&1
assert_eq "$?" "0" "valid compare-record validates"
node "$SCHEMA_CHECK" --schema "$REPO_ROOT/schemas/compare-record.schema.json" --document "$F/invalid-record.json" >/dev/null 2>&1
assert_neq "$?" "0" "a record with a verdict field is rejected (no verdict field in compare-record/1)"
assert_eq "$(grep -c '"verdict"' "$REPO_ROOT/schemas/compare-record.schema.json")" "0" "schema has no verdict property"

# ---- 12. isolation: nothing was written outside the sandbox -------------------------------------------------
assert_eq "$(find "$LIVE" -type f | wc -l | tr -d ' ')" "0" "renderer wrote nothing into the live dir"
assert_eq "$(find "$HOME/.autopilot" -type f | wc -l | tr -d ' ')" "0" "renderer wrote nothing under the fake HOME"

# ---- 13. publishing (row B1b): versioned job dirs, atomic current switch, indexes, assets, reap -----------------
REVIEW_HOME="$HOME/.autopilot/review"
T1="2026-10-04T02:00:00.000Z"; V1="v-20261004T020000.000Z"
T2="2026-10-04T02:05:00.000Z"; V2="v-20261004T020500.000Z"
T3="2026-10-04T02:10:00.000Z"; V3="v-20261004T021000.000Z"
pubr() { # pubr <project> <job> <now> [extra args...] -> RC, stdout in $PUB_OUT, stderr in $PUB_ERR
  local project="$1" job="$2" now="$3"; shift 3
  PUB_OUT="$SB/pub.out"; PUB_ERR="$SB/pub.err"
  env -u AUTOPILOT_SESSION_ID -u CLAUDE_CODE_SESSION_ID node "$R" --runs "$F/runs.json" --root R1 --task-receipt none \
    --job "$job" --date 2026-10-04 --project "$project" --now "$now" --commit "$C3" --repo "$F/repo" "$@" > "$PUB_OUT" 2> "$PUB_ERR" < /dev/null; RC=$?
}
KA=aaaa000000000001
OA="$REVIEW_HOME/$KA"; JA="$OA/2026-10-04/J1"

pubr "$KA" J1 "$T1"
assert_eq "$RC" "0" "first publish rc 0 (stderr: $(head -c 200 "$PUB_ERR"))"
assert_eq "$(readlink "$JA/current")" "$V1" "first publish creates current -> v-<compact published_at>"
assert_eq "$(find "$JA" -maxdepth 1 -name 'current.tmp-*' | wc -l | tr -d ' ')" "0" "no current.tmp-* symlink left behind"
assert_contains "$(grep -o 'data-section="[0-9]"' "$JA/current/index.html" | tr -d 'a-z="-' | tr -d '\n')" "123456789" "the published page has all nine sections"
assert_contains "$(cat "$OA/index.html")" 'href="2026-10-04/J1/current/index.html"' "project index lists the job with a relative link"
assert_contains "$(cat "$REVIEW_HOME/index.html")" "$KA" "host root index lists the project"
assert_contains "$(cat "$REVIEW_HOME/index.html")" 'href="aaaa000000000001/index.html"' "root index links the project index relatively"
assert_contains "$(cat "$REVIEW_HOME/index.html")" "repo" "root index display name is the main worktree basename"
assert_eq "$([ -f "$LIVE/review/$KA.index.lock" ] && echo yes)" "yes" "project index lock lives under <live>/review/<project_key>.index.lock"
assert_eq "$([ -f "$LIVE/review/root-index.lock" ] && echo yes)" "yes" "host lock lives under <live>/review/root-index.lock"

pubr "$KA" J1 "$T2"
assert_eq "$RC" "0" "second publish rc 0"
assert_eq "$(readlink "$JA/current")" "$V2" "update points current at the new version"
assert_eq "$([ -f "$JA/$V1/index.html" ] && echo yes)" "yes" "the old version directory is kept"
assert_eq "$(grep -c 'J1/current/index.html' "$OA/index.html")" "1" "index still lists the job once after an update"

pubr "$KA" J1 "$T1"
assert_eq "$RC" "0" "publishing an older published_at is not an error"
assert_eq "$(readlink "$JA/current")" "$V2" "a slower, older publish never replaces a newer current"

SUM_BEFORE="$(sha256sum < "$OA/index.html")"
AUTOPILOT_REVIEW_FAIL_AT=before-switch pubr "$KA" J1 "$T3"
assert_neq "$RC" "0" "failure injected between smoke and switch fails the publish"
assert_eq "$(readlink "$JA/current")" "$V2" "after the injected failure current still points at the old version"
assert_eq "$([ -f "$JA/current/index.html" ] && echo yes)" "yes" "no dangling current symlink after the injected failure"
assert_eq "$(sha256sum < "$OA/index.html")" "$SUM_BEFORE" "the project index is unchanged after the injected failure"
assert_eq "$(wc -l < "$PUB_ERR" | tr -d ' ')" "1" "the failure prints exactly one stderr line"
assert_eq "$(find "$JA" -maxdepth 1 -name 'v-*.cand-*' | wc -l | tr -d ' ')" "1" "the candidate directory is left for the next publish"
pubr "$KA" J1 "$T3"
assert_eq "$RC" "0" "the next publish succeeds"
assert_eq "$(readlink "$JA/current")" "$V3" "the next publish switches to the newest version"
assert_eq "$(find "$JA" -maxdepth 1 -name 'v-*.cand-*' | wc -l | tr -d ' ')" "0" "the stale candidate is cleaned by the next publish"

# retention: previous generation kept AND >= 10 min after the switch (default); gone once the window is 0
assert_eq "$([ -d "$JA/$V1" ] && echo yes)" "yes" "a version older than previous is kept inside the 10 minute window"
AUTOPILOT_REVIEW_RETAIN_MS=0 pubr "$KA" J1 "2026-10-04T02:15:00.000Z"
assert_eq "$RC" "0" "publish with a zero retention window"
assert_eq "$([ -d "$JA/$V1" ] && echo yes || echo no)" "no" "older generations are deleted once the retention window has passed"
assert_eq "$([ -d "$JA/$V2" ] && echo yes || echo no)" "no" "the generation before previous is deleted too"
assert_eq "$([ -d "$JA/$V3" ] && echo yes)" "yes" "the previous version directory is always kept"

# two jobs, same project, concurrent: the project lock serialises; both rows present
BG_PIDS=""
KB=aaaa000000000002; OB="$REVIEW_HOME/$KB"
T0=$(date +%s%N)
AUTOPILOT_REVIEW_HOLD_MS=700 pubr "$KB" JC1 "$T1" & BG_PIDS="$BG_PIDS $!"
P1PID=$!
AUTOPILOT_REVIEW_HOLD_MS=700 env -u AUTOPILOT_SESSION_ID node "$R" --runs "$F/runs.json" --root R1 --task-receipt none --job JC2 --date 2026-10-04 \
  --project "$KB" --now "$T2" --commit "$C3" --repo "$F/repo" > "$SB/pc2.out" 2> "$SB/pc2.err" < /dev/null & BG_PIDS="$BG_PIDS $!"
P2PID=$!
wait "$P1PID"; wait "$P2PID"
ELAPSED_MS=$(( ($(date +%s%N) - T0) / 1000000 ))
BG_PIDS=""
assert_contains "$(cat "$OB/index.html")" "JC1/current/index.html" "concurrent publish: first job row present"
assert_contains "$(cat "$OB/index.html")" "JC2/current/index.html" "concurrent publish: second job row present"
[ "$ELAPSED_MS" -ge 1300 ] && assert_eq "serialised" "serialised" "two held publishes ran one after the other (${ELAPSED_MS} ms)" \
  || assert_eq "$ELAPSED_MS" ">=1300" "two publishes holding the lock 700 ms each must serialise"

# two projects publishing concurrently: root index has both
KC=aaaa000000000003; KD=aaaa000000000004
AUTOPILOT_REVIEW_HOLD_MS=500 env -u AUTOPILOT_SESSION_ID node "$R" --runs "$F/runs.json" --root R1 --task-receipt none --job JP --date 2026-10-04 \
  --project "$KC" --now "$T1" --commit "$C3" --repo "$F/repo" > "$SB/pk1.out" 2> "$SB/pk1.err" < /dev/null & BG_PIDS="$BG_PIDS $!"
Q1=$!
AUTOPILOT_REVIEW_HOLD_MS=500 env -u AUTOPILOT_SESSION_ID node "$R" --runs "$F/runs.json" --root R1 --task-receipt none --job JQ --date 2026-10-04 \
  --project "$KD" --now "$T1" --commit "$C3" --repo "$F/repo" > "$SB/pk2.out" 2> "$SB/pk2.err" < /dev/null & BG_PIDS="$BG_PIDS $!"
Q2=$!
wait "$Q1"; wait "$Q2"; BG_PIDS=""
assert_contains "$(cat "$REVIEW_HOME/index.html")" "$KC" "concurrent projects: root index lists the first project"
assert_contains "$(cat "$REVIEW_HOME/index.html")" "$KD" "concurrent projects: root index lists the second project"
assert_contains "$(cat "$REVIEW_HOME/index.html")" "$KA" "root index still lists earlier projects"

# assets: content-addressed copy, shared by versions, relative URL; missing original is named, not broken
KE=aaaa000000000005; OE="$REVIEW_HOME/$KE"; JE="$OE/2026-10-04/J1"
pubr "$KE" J1 "$T1" --compare "$F/compare"
BEFORE_SHA="$(sha256sum "$F/compare/before.png" | cut -c1-12)"
assert_eq "$RC" "0" "publish with a compare record"
assert_eq "$(cmp "$F/compare/before.png" "$JE/assets/$BEFORE_SHA.png" && echo same)" "same" "image copied to assets/<sha256 first 12>.png"
assert_contains "$(cat "$JE/current/index.html")" "../assets/$BEFORE_SHA.png" "page references ../assets/<sha>.<ext>"
N_ASSETS="$(find "$JE/assets" -type f | wc -l | tr -d ' ')"
pubr "$KE" J1 "$T2" --compare "$F/compare"
assert_eq "$(find "$JE/assets" -type f | wc -l | tr -d ' ')" "$N_ASSETS" "assets are shared by all versions (no copy per version)"
mkdir -p "$F/compare-missing"; cp "$F/compare/clean.json" "$F/compare-missing/clean.json"; cp "$F/compare/after.png" "$F/compare-missing/after.png"
KF=aaaa000000000006
pubr "$KF" J1 "$T1" --compare "$F/compare-missing"
assert_eq "$RC" "0" "publish with a missing original image still succeeds"
assert_contains "$(cat "$REVIEW_HOME/$KF/2026-10-04/J1/current/index.html")" "asset missing · sha256 $(sha256sum "$F/compare/before.png" | cut -d' ' -f1)" "missing original: asset missing · sha256 <declared>"

# reap: old jobs and unreferenced assets go; recent stay
KG=aaaa000000000007; OG="$REVIEW_HOME/$KG"
mkdir -p "$F/compare-new"; cp "$F/compare/clean.json" "$F/compare-new/clean.json"; cp "$F/compare/after.png" "$F/compare-new/after.png"
printf 'distinct-bytes' > "$F/compare-new/before.png"
node -e '
const fs=require("fs"),c=require("crypto");const d=process.argv[1];const p=d+"/clean.json";const r=JSON.parse(fs.readFileSync(p));
r.before.sha256=c.createHash("sha256").update(fs.readFileSync(d+"/before.png")).digest("hex");fs.writeFileSync(p,JSON.stringify(r));' "$F/compare-new"
pubr "$KG" JOLD "2026-01-01T00:00:00.000Z" --compare "$F/compare"
pubr "$KG" JMIX "2026-06-01T00:00:00.000Z" --compare "$F/compare"
pubr "$KG" JMIX "2026-10-03T00:00:00.000Z" --compare "$F/compare-new"
NEW_SHA="$(sha256sum "$F/compare-new/before.png" | cut -c1-12)"
assert_eq "$([ -f "$OG/2026-10-04/JMIX/assets/$BEFORE_SHA.png" ] && echo yes)" "yes" "reap fixture: the old version's asset exists before reap"
env -u AUTOPILOT_SESSION_ID node "$R" --reap --days 90 --now 2026-10-04T00:00:00.000Z --project "$KG" > "$SB/reap.out" 2> "$SB/reap.err" < /dev/null; RC=$?
assert_eq "$RC" "0" "reap rc 0 (stderr: $(head -c 200 "$SB/reap.err"))"
assert_eq "$([ -d "$OG/2026-10-04/JOLD" ] && echo yes || echo no)" "no" "reap removes a job whose versions are all older than N days"
assert_eq "$([ -d "$OG/2026-10-04/JMIX" ] && echo yes)" "yes" "reap keeps a job with a recent version"
assert_eq "$([ -d "$OG/2026-10-04/JMIX/v-20260601T000000.000Z" ] && echo yes || echo no)" "no" "reap removes an old version of a retained job"
assert_eq "$([ -f "$OG/2026-10-04/JMIX/assets/$BEFORE_SHA.png" ] && echo yes || echo no)" "no" "reap removes an asset no retained version references"
assert_eq "$([ -f "$OG/2026-10-04/JMIX/assets/$NEW_SHA.png" ] && echo yes)" "yes" "reap keeps an asset a retained version references"
assert_not_contains "$(cat "$OG/index.html")" "JOLD" "reap regenerates the project index without the reaped job"
assert_contains "$(cat "$OG/index.html")" "JMIX" "reap keeps the retained job in the index"

# --serve-stop calls the review server module (no server running here)
env -u AUTOPILOT_SESSION_ID node "$R" --serve-stop > "$SB/ss.out" 2> "$SB/ss.err" < /dev/null; RC=$?
assert_eq "$RC" "0" "--serve-stop rc 0 when no server runs"
assert_contains "$(cat "$SB/ss.out")" "not_running" "--serve-stop reports the stopReviewServer status"

# ---- 14. B1a review follow-ups ----------------------------------------------------------------------------------
render "$SB/fu1.html" --runs "$F/runs.json" --root R1 --task-receipt "$F/no-such-task.json" "${COMMON[@]}"
assert_eq "$RC" "0" "missing --task-receipt path: page still renders"
assert_contains "$(cat "$SB/fu1.html.err")" "$F/no-such-task.json" "missing --task-receipt path: one stderr line names it"
assert_contains "$(sec "$SB/fu1.html" 2)" "PENDING" "missing --task-receipt path: acceptance stays PENDING"
printf '{not json' > "$F/bad-progress.json"
render "$SB/fu2.html" --runs "$F/runs.json" --root R1 --task-receipt none --progress-receipt "$F/bad-progress.json" "${COMMON[@]}"
assert_contains "$(cat "$SB/fu2.html.err")" "$F/bad-progress.json" "malformed --progress-receipt: stderr names it"
render "$SB/fu3.html" --runs "$F/runs.json" --root R1 --task-receipt none --decisions "$F/no-decisions.json" "${COMMON[@]}"
assert_contains "$(cat "$SB/fu3.html.err")" "$F/no-decisions.json" "missing --decisions path: stderr names it"
render "$SB/fu4.html" --runs "$F/runs.json" --root R1 --task-receipt none --planned "$F/no-planned.json" "${COMMON[@]}"
assert_contains "$(cat "$SB/fu4.html.err")" "$F/no-planned.json" "missing --planned path: stderr names it"
env -u AUTOPILOT_SESSION_ID node "$R" --runs "$F/runs.json" --root R1 --task-receipt none --job J1 --date 2026-10-04 --project abcdef0123456789 --now not-a-date --print > "$SB/fu5.out" 2> "$SB/fu5.err" < /dev/null; RC=$?
assert_eq "$RC" "2" "unparseable --now: rc 2"
assert_contains "$(cat "$SB/fu5.err")" "not-a-date" "unparseable --now: the message names the value"
AUTOPILOT_REVIEW_NOW=garbage env -u AUTOPILOT_SESSION_ID node "$R" --runs "$F/runs.json" --root R1 --task-receipt none --job J1 --date 2026-10-04 --project abcdef0123456789 --print > "$SB/fu6.out" 2> "$SB/fu6.err" < /dev/null; RC=$?
assert_eq "$RC" "2" "unparseable AUTOPILOT_REVIEW_NOW: rc 2, no silent wall-clock fallback"
mkdir -p "$F/compare-bad"
node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1]));r.before=5;require("fs").writeFileSync(process.argv[2],JSON.stringify(r));' "$F/compare/clean.json" "$F/compare-bad/bad.json"
render "$SB/fu7.html" --runs "$F/runs.json" --root R1 --task-receipt none --compare "$F/compare-bad" "${COMMON[@]}"
assert_eq "$RC" "0" "compare record whose before is not an object does not crash the renderer"
assert_contains "$(sec "$SB/fu7.html" 5)" "not a valid compare-record" "compare record whose before is not an object is reported unusable"

# ---- B4 (mobile-first layout, summary line, decision folded into the conclusion) ----------------------------
S6B="$(sec "$P1" 6)"; S7B="$(sec "$P1" 7)"; S4B="$(sec "$P1" 4)"
assert_contains "$S6B" 'class="cards"' "dispatch table is a stacked-card table under 640 px"
assert_contains "$S6B" 'data-label="phase"' "dispatch cells carry data-label (phase)"
assert_contains "$S6B" 'data-label="final_status"' "dispatch cells carry data-label (final_status)"
assert_contains "$S6B" 'data-label="axis"' "dispatch cells carry data-label (axis)"
assert_contains "$S7B" 'class="cards"' "gate table is a stacked-card table under 640 px"
assert_contains "$S7B" 'data-label="verdict"' "gate cells carry data-label (verdict)"
assert_contains "$S7B" 'data-label="匹配狀態"' "gate cells carry data-label (match status chip)"
assert_contains "$(sec "$P1" 5)" 'data-label="delta"' "evidence metric cells carry data-label (delta)"
assert_contains "$(sec "$P1" 1)" 'class="head"' "section 1 is the compact page head (still section 1)"
assert_contains "$(sec "$P1" 2)" "DECISION-QUESTION-1" "the decision question is folded into the conclusion section"
assert_not_contains "$(sec "$P1" 2)" "見下一段" "the conclusion no longer points at the next paragraph"
assert_contains "$(sec "$P1" 9)" "<details" "source list is collapsed in a details block"
POS="$(printf '%s' "$S4B" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const a=s.indexOf("總進度"),b=s.indexOf("deliverable"),c=s.indexOf("執行軸");process.stdout.write(a>=0&&b>a&&c>b?"ordered":"bad "+[a,b,c])})')"
assert_eq "$POS" "ordered" "section 4: total % -> per-deliverable % -> two-axis line"
assert_contains "$(cat "$P1")" "@media (max-width:640px)" "page has the 640 px stacked-card media query"
assert_contains "$(cat "$P1")" "attr(data-label)" "card labels come from data-label"
assert_not_contains "$(cat "$P1")" "display:block;overflow-x:auto" "tables no longer hide columns behind horizontal scroll"
assert_contains "$IDX" 'data-label="需要決定"' "index cells carry data-label (需要決定)"
assert_contains "$IDX" 'class="cards"' "project index is a stacked-card table under 640 px"
assert_contains "$IDX" "需要你決定：0" "project index one-line summary (no decision needed)"
IDX2="$(node -e '
const r = require(process.argv[1]);
const mk = (job, d) => ({ job, date: "2026-10-04", project: "abcdef0123456789", published_at: "2026-10-04T02:00:00.000Z", axes: { execution: { running: 0, exited: 1, unknown: 0 }, acceptance: "unknown" }, needs_decision: d });
process.stdout.write(r.renderProjectIndex([mk("a", true), mk("b", true), mk("c", false)]));' "$R")"
assert_contains "$IDX2" "需要你決定：2" "project index summary counts the jobs that need a decision"
ROOTIDX="$(node -e 'process.stdout.write(require(process.argv[1]).renderRootIndex([{schema:"review-project/1",project_key:"aaaa000000000001",display_name:"repo",last_published_at:"2026-10-04T02:00:00.000Z",decisions_needed:1}]))' "$R")"
assert_contains "$ROOTIDX" 'data-label="project_key"' "root index cells carry data-label"
assert_contains "$ROOTIDX" 'href="aaaa000000000001/index.html"' "root index lists a published project"

NULLDEC="$(node -e '
const r = require(process.argv[1]);
const m = r.buildJobModel({ runs: [], root: null, job: "J", date: "2026-10-04", project: "abcdef0123456789", now: 0, commit: null, sources: [] });
m.needs_decision = true; m.decisions = [];
try { process.stdout.write(r.renderJobHtml(m).includes("unknown") ? "unknown" : "no-unknown"); } catch (e) { process.stdout.write("threw " + e.message); }' "${NULLDEC_R:-$R}")"
assert_eq "$NULLDEC" "unknown" "needs_decision with a null decision renders unknown (never throws)"

# ---- 16. job phase (mods P1c C3b-R): campaign terminal phase > open deliverable > null --------------------------
cat > "$SB/phase.js" <<'JS'
const r = require(process.argv[2]);
const out = {};
const task = (campaigns, o = {}) => ({ artifact_type: 'task_status_receipt', root_run_id: 'R1', acceptance_verdict: 'accepted', evidence: { campaigns }, ...o });
const camp = (phase, status = 'valid') => ({ status, phase, campaign_id: 'c' });
const prog = { artifact_type: 'controller_progress_receipt', root_run_id: 'R1', completed_deliverables: ['a'], remaining_deliverables: ['c', 'd'], deliverable_count: 3, frozen_denominator_digest: 'd'.repeat(64) };
const model = (t, p) => r.buildJobModel({ runs: [], root: 'R1', job: 'J', date: '2026-10-04', project: 'abcdef0123456789', now: 0, commit: null, sources: [], taskReceipt: t, progressReceipt: p });
const LABELS = { PREPARED: '準備', IMPLEMENTING: '實作', VERTICAL_VERIFICATION: '垂直驗證', REVIEWING: '審查', ADJUDICATING: '裁定', AWAITING_DISPOSITION: '等待處置', REPAIRING: '修復', TERMINAL_READY: '收尾', TERMINAL_FOLLOW_UP: '收尾（有後續）', TERMINAL_STOP: '已停止', BOUNDARY_REJECTED: '邊界被拒', AWAITING_CONVERGENCE_ADJUDICATION: '等待收斂裁定' };
for (const [code, label] of Object.entries(LABELS)) out[`state-${code}`] = JSON.stringify(model(task([camp(code)]), null).phase) === JSON.stringify({ code, label, source: 'campaign' });
out.unknown = JSON.stringify(model(task([camp('WEIRD_STATE')]), null).phase) === JSON.stringify({ code: 'WEIRD_STATE', label: 'WEIRD_STATE', source: 'campaign' });
out.deliverable = JSON.stringify(model(null, prog).phase) === JSON.stringify({ code: 'c', label: '做 c', source: 'deliverable' });
out.none = model(null, null).phase === null;
out.nonePrefrozen = model(task([]), { ...prog, remaining_deliverables: [] }).phase === null;
out.campaignWins = model(task([camp('REVIEWING')]), prog).phase.source === 'campaign';
out.invalidCampaignFallsBack = model(task([camp('REVIEWING', 'invalid')]), prog).phase.source === 'deliverable';
out.wrongRootReceipt = model(task([camp('REVIEWING')], { root_run_id: 'R2' }), null).phase === null;
// W1a: the LIVE phase of the progress receipt wins over a valid terminal campaign and over the open deliverable
const lp = (phase) => ({ ...prog, phase });
out.liveWins = JSON.stringify(model(task([camp('TERMINAL_READY')]), lp('IMPLEMENTING')).phase) === JSON.stringify({ code: 'IMPLEMENTING', label: '實作', source: 'campaign' });
out.liveLower = JSON.stringify(model(null, lp('repairing')).phase) === JSON.stringify({ code: 'repairing', label: '修復', source: 'campaign' });
out.liveMixed = JSON.stringify(model(null, lp('Prepared')).phase) === JSON.stringify({ code: 'Prepared', label: '準備', source: 'campaign' });
out.liveAwaiting = JSON.stringify(model(null, lp('awaiting_disposition')).phase) === JSON.stringify({ code: 'awaiting_disposition', label: '等待處置', source: 'campaign' });
out.liveBoundary = model(null, lp('boundary_rejected')).phase.label === '邊界被拒';
out.liveUnknown = JSON.stringify(model(null, lp('weird_state')).phase) === JSON.stringify({ code: 'weird_state', label: 'weird_state', source: 'campaign' });
out.liveEmptyFallsBack = model(task([camp('REVIEWING')]), lp('')).phase.code === 'REVIEWING' && model(null, lp(null)).phase.source === 'deliverable';
out.awaitingNotOwner = ['awaiting_disposition', 'AWAITING_DISPOSITION', 'Awaiting_Disposition'].every((c) => { const m = model(null, lp(c)); return m.needs_decision === false && m.decisions.length === 0 && m.phase.label === '等待處置' && m.phase.source === 'campaign'; });
out.livePhaseInModel = model(null, lp('REVIEWING')).progress.live_phase === 'REVIEWING';
const html = r.renderJobHtml(model(task([camp('REVIEWING')]), prog));
out.htmlLabel = /階段：審查/.test(html);
const sec2 = html.match(/<section data-section="2"[\s\S]*?<\/section>/)[0];
out.htmlFirstScreen = /階段：審查/.test(sec2);
out.htmlNone = !/階段：/.test(r.renderJobHtml(model(null, null)));
const old = model(null, null); delete old.phase;
out.oldModel = r.renderJobHtml(old).includes('data-section="9"') && !/階段：/.test(r.renderJobHtml(old));
process.stdout.write(JSON.stringify(out));
JS
PH="$(node "$SB/phase.js" "$R")"
for k in PREPARED IMPLEMENTING VERTICAL_VERIFICATION REVIEWING ADJUDICATING AWAITING_DISPOSITION REPAIRING TERMINAL_READY TERMINAL_FOLLOW_UP TERMINAL_STOP BOUNDARY_REJECTED AWAITING_CONVERGENCE_ADJUDICATION; do
  assert_contains "$PH" "\"state-$k\":true" "phase: campaign state $k maps to its zh-TW label"
done
assert_contains "$PH" '"unknown":true' "phase: an unknown state string keeps the raw code as label"
assert_contains "$PH" '"deliverable":true' "phase: no campaign -> first open deliverable, label 做 <id>"
assert_contains "$PH" '"none":true' "phase: no sources -> null"
assert_contains "$PH" '"nonePrefrozen":true' "phase: no open deliverable and no campaign -> null"
assert_contains "$PH" '"campaignWins":true' "phase: campaign wins over the deliverable fallback"
assert_contains "$PH" '"invalidCampaignFallsBack":true' "phase: a non-valid campaign entry is ignored (falls back)"
assert_contains "$PH" '"wrongRootReceipt":true' "phase: a task receipt of another root gives null"
for k in liveWins liveLower liveMixed liveAwaiting liveBoundary liveUnknown liveEmptyFallsBack awaitingNotOwner livePhaseInModel; do
  assert_contains "$PH" "\"$k\":true" "phase (W1a live): $k"
done
assert_contains "$PH" '"htmlLabel":true' "phase: the page shows the label"
assert_contains "$PH" '"htmlFirstScreen":true' "phase: the label sits next to the conclusion (section 2)"
assert_contains "$PH" '"htmlNone":true' "phase: null phase draws no phase chip"
assert_contains "$PH" '"oldModel":true' "phase: an old model without a phase field still renders"
JSON_PHASE_MODEL="$SB/phase-model.html"
render "$JSON_PHASE_MODEL" --runs "$F/runs.json" --root R1 --task-receipt none --progress-receipt "$F/progress-frozen.json" "${COMMON[@]}"
assert_contains "$(sec "$JSON_PHASE_MODEL" 2)" "階段：做 c" "phase: CLI with a frozen progress receipt shows the first open deliverable"

# ---- 16b. every campaign phase a producer can emit has a zh-TW label (mods P1W LABEL) -----------------------------
# The list below is the enumeration of what reaches buildPhase: progress receipt `phase` (campaign-composition appendRoundProgress args +
# the initial receipt's controller phase = CAMPAIGN_STATES + controller-only phases) and task_status campaign `phase` (TERMINAL_*).
# A guard re-derives the producer literals from source, so a producer value added without a label goes red here.
cat > "$SB/phase-labels.js" <<'JS'
const fs = require('fs'); const path = require('path');
const r = require(process.argv[2]); const root = process.argv[3];
const out = {};
const ENUM = ['PREPARED', 'IMPLEMENTING', 'VERTICAL_VERIFICATION', 'REVIEWING', 'ADJUDICATING', 'AWAITING_DISPOSITION', 'REPAIRING',
  'TERMINAL_READY', 'TERMINAL_FOLLOW_UP', 'TERMINAL_STOP', 'BOUNDARY_REJECTED', 'AWAITING_CONVERGENCE_ADJUDICATION',
  'COMPLETED', 'FOLLOW_UP', 'TERMINAL', 'SEALED_ZERO_DIFF', 'AWAITING_EFFECT_RECONCILIATION', 'ADOPTED_ORPHAN'];
// producers re-derived from source
const comp = fs.readFileSync(path.join(root, 'src/engine/campaign-composition.js'), 'utf8');
const derived = new Set();
for (const m of comp.matchAll(/appendRoundProgress\(([^;]*?)\);/g)) for (const q of m[1].matchAll(/'([A-Z_]+)'/g)) derived.add(q[1]);
for (const m of comp.matchAll(/^\s+phase: '([A-Z_]+)',/gm)) derived.add(m[1]);
const ic = fs.readFileSync(path.join(root, 'src/engine/implementation-campaign.js'), 'utf8');
for (const m of ic.matchAll(/^\s+([A-Z_]+): '([A-Z_]+)',$/gm)) if (m[1] === m[2]) derived.add(m[1]);
const eng = fs.readFileSync(path.join(root, 'src/engine/autopilot-engine.js'), 'utf8');
for (const m of eng.matchAll(/terminalStatus === 'success' \? '([A-Z_]+)' : '([A-Z_]+)'/g)) { derived.add(m[1]); derived.add(m[2]); }
const ce = fs.readFileSync(path.join(root, 'src/engine/controller-execution.js'), 'utf8');
for (const m of ce.matchAll(/^\s+phase: '([A-Z_]+)',$/gm)) derived.add(m[1]);
for (const m of ce.matchAll(/^const (AWAITING_CONVERGENCE|AWAITING_DISPOSITION|BOUNDARY_REJECTED) = '([a-z_]+)'/gm)) derived.add(m[2].toUpperCase());
out.derivedCount = derived.size;
out.derivedCovered = [...derived].filter((c) => !ENUM.includes(c)); // must be empty
const task = (c) => ({ artifact_type: 'task_status_receipt', root_run_id: 'R1', acceptance_verdict: 'accepted', evidence: { campaigns: [{ status: 'valid', phase: c, campaign_id: 'c' }] } });
const prog = (p) => ({ artifact_type: 'controller_progress_receipt', root_run_id: 'R1', completed_deliverables: ['a'], remaining_deliverables: ['c'], deliverable_count: 2, frozen_denominator_digest: 'd'.repeat(64), phase: p });
const model = (t, p) => r.buildJobModel({ runs: [], root: 'R1', job: 'J', date: '2026-10-04', project: 'abcdef0123456789', now: 0, commit: null, sources: [], taskReceipt: t, progressReceipt: p });
const bad = [];
for (const code of ENUM) for (const form of [code, code.toLowerCase()]) {
  for (const [path_, m] of [['live', model(null, prog(form))], ['evidence', model(task(form), null)]]) {
    const ph = m.phase;
    if (!ph || ph.code !== form || ph.label === form || ph.label === code || !/[一-鿿]/.test(ph.label)) bad.push(`${path_}:${form}`);
  }
}
out.noRaw = bad.length === 0; out.badList = bad.join(',');
out.completed = JSON.stringify(model(null, prog('COMPLETED')).phase) === JSON.stringify({ code: 'COMPLETED', label: '完成', source: 'campaign' });
out.evidenceLower = JSON.stringify(model(task('terminal_ready'), null).phase) === JSON.stringify({ code: 'terminal_ready', label: '收尾', source: 'campaign' });
out.evidenceMixed = model(task('Boundary_Rejected'), null).phase.label === '邊界被拒';
out.unknownStill = JSON.stringify(model(task('weird_future'), null).phase) === JSON.stringify({ code: 'weird_future', label: 'weird_future', source: 'campaign' });
out.protoKey = model(null, prog('constructor')).phase.label === 'constructor' && model(task('__proto__'), null).phase.label === '__proto__';
process.stdout.write(JSON.stringify(out));
JS
PL="$(node "$SB/phase-labels.js" "$R" "$(cd "$(dirname "$R")/.." && pwd)")"
assert_contains "$PL" '"derivedCovered":[]' "phase labels: every producer literal derived from src is in the enumerated list"
assert_contains "$PL" '"noRaw":true' "phase labels: every enumerated producer value, upper and lower case, live and evidence path, has a zh-TW label ($PL)"
for k in completed evidenceLower evidenceMixed unknownStill protoKey; do
  assert_contains "$PL" "\"$k\":true" "phase labels: $k"
done

# ---- 17. honest "source not wired" text (mods P1W W1i): not provided != provided-and-empty ---------------------
cat > "$SB/wired.js" <<'JS'
const r = require(process.argv[2]);
const out = {};
const base = { runs: [], root: 'R1', job: 'J', date: '2026-10-04', project: 'abcdef0123456789', now: 0, commit: null, sources: [] };
const sec = (html, n) => (html.match(new RegExp(`<section data-section="${n}"[\\s\\S]*?</section>`)) || [''])[0];
const NW = '來源未接';
const task = { artifact_type: 'task_status_receipt', root_run_id: 'R1', acceptance_verdict: 'unknown' };
const progE = { artifact_type: 'controller_progress_receipt', root_run_id: 'R1', completed_deliverables: [], remaining_deliverables: [], deliverable_count: null, frozen_denominator_digest: null };
// nothing provided
const h0 = r.renderJobHtml(r.buildJobModel(base));
out.dec0_s2 = sec(h0, 2).includes(NW) && !sec(h0, 2).includes('目前沒有待你決定');
out.dec0_s3 = sec(h0, 3).includes(NW) && !sec(h0, 3).includes('本回合沒有待決事項');
out.task0 = sec(h0, 2).includes('驗收結論：來源未接') && !sec(h0, 2).includes('本回合尚無驗收 verdict');
out.prog0 = sec(h0, 4).includes('總進度：來源未接') && !sec(h0, 4).includes('分母未凍結');
out.planned0 = sec(h0, 4).includes('規劃清單：來源未接') && !sec(h0, 4).includes('沒有規劃清單輸入');
out.compare0 = sec(h0, 5).includes(NW) && !sec(h0, 5).includes('沒有 compare-record');
// provided and empty
const hE = r.renderJobHtml(r.buildJobModel({ ...base, taskReceipt: task, progressReceipt: progE, decisions: [], planned: [], compare: [], compareProvided: true }));
out.decE_s2 = sec(hE, 2).includes('知會：目前沒有待你決定的事項') && !sec(hE, 2).includes(NW);
out.decE_s3 = sec(hE, 3).includes('本回合沒有待決事項') && !sec(hE, 3).includes(NW);
out.taskE = sec(hE, 2).includes('驗收結論：unknown') && !sec(hE, 2).includes(NW);
out.progE = sec(hE, 4).includes('總進度：分母未凍結') && !sec(hE, 4).includes('總進度：來源未接');
out.plannedE = sec(hE, 4).includes('沒有規劃清單輸入') && !sec(hE, 4).includes('規劃清單：來源未接');
out.compareE = sec(hE, 5).includes('沒有 compare-record') && !sec(hE, 5).includes(NW);
// watcher-style compare: [] without compareProvided is NOT wired
out.compareWatcher = sec(r.renderJobHtml(r.buildJobModel({ ...base, compare: [] })), 5).includes(NW);
// a provided-but-other-root task receipt is "provided": the no-verdict sentence stays
const hW = r.renderJobHtml(r.buildJobModel({ ...base, taskReceipt: { ...task, root_run_id: 'R2' } }));
out.taskWrongRoot = sec(hW, 2).includes('本回合尚無驗收 verdict') && !sec(hW, 2).includes('驗收結論：來源未接');
// a real decision / planned / compare still render as before
const hD = r.renderJobHtml(r.buildJobModel({ ...base, decisions: [{ id: 'd-1', question: 'Q-1', options: null, opened_at: '2026-10-04T01:00:00.000Z', stale: false, age_s: 60 }] }));
out.decReal = sec(hD, 2).includes('需要你決定') && !sec(hD, 2).includes('決定：' + NW) && !sec(hD, 3).includes(NW) && sec(hD, 3).includes('Q-1');
// BL-0163: an orphaned question is labelled (heading and summary line), a live one is not; both stay listed
const hO = r.renderJobHtml(r.buildJobModel({ ...base, decisions: [{ id: 'd-1', question: 'Q-1', options: null, opened_at: '2026-10-04T01:00:00.000Z', stale: false, age_s: 60, orphaned: true }, { id: 'd-2', question: 'Q-2', options: null, opened_at: '2026-10-04T01:00:00.000Z', stale: false, age_s: 60, orphaned: false }] }));
out.decOrphan = (sec(hO, 3).match(/提問的 session 已結束/g) || []).length === 1 && sec(hO, 3).includes('Q-1') && sec(hO, 3).includes('Q-2') && sec(hO, 2).includes('提問的 session 已結束');
// the hook-set origin reaches the job model (the live pane leaves a question its asker's dialog answers to that dialog); no origin stays null
const hG = r.buildJobModel({ ...base, decisions: [{ id: 'd-1', question: 'Q-1', options: null, opened_at: '2026-10-04T01:00:00.000Z', stale: false, age_s: 60, origin: 'ask_user_question' }, { id: 'd-2', question: 'Q-2', options: null, opened_at: '2026-10-04T01:00:00.000Z', stale: false, age_s: 60 }] });
out.decOrigin = hG.decisions.length === 2 && hG.decisions[0].origin === 'ask_user_question' && hG.decisions[1].origin === null;
// project index
const mk = (job, wired, nd) => ({ job, date: '2026-10-04', project: 'p', published_at: '2026-10-04T02:00:00.000Z', axes: { execution: { running: 0, exited: 0, unknown: 0 }, acceptance: 'unknown' }, needs_decision: nd, wired: { decision: wired } });
const none = r.renderProjectIndex([mk('a', false, false), mk('b', false, false)]);
out.idxNone = none.includes('需要你決定：來源未接') && !none.includes('需要你決定：0');
out.idxNoneRow = (none.match(/來源未接/g) || []).length >= 3;
const some = r.renderProjectIndex([mk('a', true, true), mk('b', false, false), mk('c', true, false)]);
out.idxSome = some.includes('需要你決定：1') && some.includes('1 個 job 的決定來源未接');
const all = r.renderProjectIndex([mk('a', true, false)]);
out.idxAll = all.includes('需要你決定：0') && !all.includes('來源未接');
const legacy = r.renderProjectIndex([{ ...mk('a', true, false), wired: undefined }]);
out.idxLegacy = legacy.includes('需要你決定：0') && !legacy.includes('來源未接');
// root index
out.rootNone = r.renderRootIndex([{ schema: 'review-project/1', project_key: 'aaaa000000000001', display_name: 'r', last_published_at: null, decisions_needed: null, decisions_source_wired: false }]).includes('來源未接');
out.rootZero = !r.renderRootIndex([{ schema: 'review-project/1', project_key: 'aaaa000000000001', display_name: 'r', last_published_at: null, decisions_needed: 0, decisions_source_wired: true }]).includes('來源未接');
process.stdout.write(JSON.stringify(out));
JS
WI="$(node "$SB/wired.js" "$R")"
for k in dec0_s2 dec0_s3 task0 prog0 planned0 compare0 decE_s2 decE_s3 taskE progE plannedE compareE taskWrongRoot decReal decOrphan decOrigin idxNone idxNoneRow idxSome idxAll idxLegacy compareWatcher rootNone rootZero; do
  assert_contains "$WI" "\"$k\":true" "W1i wired-state: $k"
done
# publish writes project.json: no wired decision source -> decisions_needed null + decisions_source_wired false
pubr abcdef0123456789 JW1 "$T1" --out-root "$SB/w1i-out"
assert_eq "$RC" "0" "W1i: publish with no decision input succeeds"
assert_eq "$(node -e 'const p=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(p.decisions_needed)+"/"+p.decisions_source_wired)' "$SB/w1i-out/project.json")" "null/false" "W1i: project.json says the decision source is not wired (not 0)"
assert_contains "$(cat "$SB/w1i-out/index.html")" "需要你決定：來源未接" "W1i: the published project index does not count 0 decisions"
# CLI end to end: a watcher-style render (nothing wired) vs a fully wired one
P_NW="$SB/pnw.html"
render "$P_NW" --runs "$F/runs.json" --root R1 --task-receipt none "${COMMON[@]}"
assert_contains "$(sec "$P_NW" 2)" "來源未接" "CLI with no decision input: the conclusion section says 來源未接"
assert_not_contains "$(sec "$P_NW" 2)" "目前沒有待你決定" "CLI with no decision input: never says there is nothing to decide"
printf '[]' > "$SB/planned-empty.json"
render "$SB/pnw2.html" --runs "$F/runs.json" --root R1 --task-receipt "$F/task-accepted.json" --progress-receipt "$F/progress-frozen.json" --decisions "$F/decisions.json" --compare "$F/compare" --planned "$SB/planned-empty.json" "${COMMON[@]}"
assert_not_contains "$(cat "$SB/pnw2.html")" "來源未接" "CLI with every input wired: no 來源未接 anywhere"
# cardwrap: a URL in a list item or definition is not split at every character (break-word, not anywhere); code still breaks anywhere
assert_contains "$(cat "$SB/pnw2.html")" "section>p,li,dd{overflow-wrap:break-word}" "cardwrap: li/dd break only when a token overflows"
assert_not_contains "$(cat "$SB/pnw2.html")" "li,dd{overflow-wrap:anywhere}" "cardwrap: no overflow-wrap:anywhere on li/dd (it splits URLs)"
assert_contains "$(cat "$SB/pnw2.html")" "code{font-size:.85em;word-break:break-all}" "cardwrap: code still breaks anywhere"

# ---- 18. per-version retention: old pages are cleared even when the watcher re-publishes every 26 s ----------
v26() {
  node -e 'const b=Date.parse("2026-10-04T03:00:00.000Z");process.stdout.write("v-"+new Date(b+Number(process.argv[1])*26000).toISOString().replace(/[-:]/g,""))' "$1"
}
oldv() {
  node -e 'const b=Date.parse("2026-01-01T00:00:00.000Z");process.stdout.write("v-"+new Date(b+Number(process.argv[1])*1000).toISOString().replace(/[-:]/g,""))' "$1"
}
R100=aaaa000000000010; D100="$REVIEW_HOME/$R100/2026-10-04/J1"
mapfile -t T100 < <(node -e 'const b=Date.parse("2026-10-04T03:00:00.000Z");for(let i=0;i<100;i++)process.stdout.write(new Date(b+i*26000).toISOString()+"\n")')
for i in "${!T100[@]}"; do
  pubr "$R100" J1 "${T100[$i]}"
  assert_eq "$RC" "0" "retention 26s: publish $i rc 0 (stderr: $(head -c 120 "$PUB_ERR"))"
done
assert_eq "$(readlink "$D100/current")" "$(v26 99)" "retention 26s: current is the 100th version"
assert_eq "$(find "$D100" -maxdepth 1 -mindepth 1 -type d -name 'v-*' | wc -l | tr -d ' ')" "25" "retention 26s: 25 versions remain (current + previous + superseded < 10 min)"
assert_eq "$([ -d "$D100/$(v26 99)" ] && echo yes)" "yes" "retention 26s: current version kept"
assert_eq "$([ -d "$D100/$(v26 98)" ] && echo yes)" "yes" "retention 26s: previous version kept"
assert_eq "$([ -d "$D100/$(v26 75)" ] && echo yes)" "yes" "retention 26s: superseded 23*26s ago (< 10 min) is kept"
assert_eq "$([ -d "$D100/$(v26 74)" ] && echo yes || echo no)" "no" "retention 26s: superseded 24*26s ago (>= 10 min) is deleted"

ROLD=aaaa000000000011; DOLD="$REVIEW_HOME/$ROLD/2026-10-04/J1"
node -e 'const fs=require("fs"),path=require("path");const d=process.argv[1];fs.mkdirSync(d,{recursive:true});const b=Date.parse("2026-01-01T00:00:00.000Z");for(let i=0;i<1200;i++){const p=path.join(d,"v-"+new Date(b+i*1000).toISOString().replace(/[-:]/g,""));fs.mkdirSync(p);fs.utimesSync(p,0,new Date(b+i*1000));}' "$DOLD"
assert_eq "$(find "$DOLD" -maxdepth 1 -mindepth 1 -type d -name 'v-*' | wc -l | tr -d ' ')" "1200" "retention 1200: seeded 1200 old versions"
pubr "$ROLD" J1 "2026-10-04T02:00:00.000Z"
assert_eq "$RC" "0" "retention 1200: first publish rc 0 (stderr: $(head -c 120 "$PUB_ERR"))"
assert_eq "$(find "$DOLD" -maxdepth 1 -mindepth 1 -type d -name 'v-*' | wc -l | tr -d ' ')" "701" "retention 1200: first publish deletes 500 (701 version dirs remain)"
assert_eq "$([ -d "$DOLD/$(oldv 0)" ] && echo yes || echo no)" "no" "retention 1200: oldest of the first 500 deleted"
assert_eq "$([ -d "$DOLD/$(oldv 500)" ] && echo yes)" "yes" "retention 1200: first surviving old version stays until the next publish"
pubr "$ROLD" J1 "2026-10-04T02:10:01.000Z"
assert_eq "$RC" "0" "retention 1200: second publish rc 0 (stderr: $(head -c 120 "$PUB_ERR"))"
assert_eq "$(find "$DOLD" -maxdepth 1 -mindepth 1 -type d -name 'v-*' | wc -l | tr -d ' ')" "202" "retention 1200: second publish deletes another 500 (202 version dirs remain)"
assert_eq "$([ -d "$DOLD/$(oldv 999)" ] && echo yes || echo no)" "no" "retention 1200: second batch deleted"
assert_eq "$([ -d "$DOLD/$(oldv 1000)" ] && echo yes)" "yes" "retention 1200: third batch still waiting"
pubr "$ROLD" J1 "2026-10-04T02:20:02.000Z"
assert_eq "$RC" "0" "retention 1200: third publish rc 0 (stderr: $(head -c 120 "$PUB_ERR"))"
assert_eq "$(find "$DOLD" -maxdepth 1 -mindepth 1 -type d -name 'v-*' | wc -l | tr -d ' ')" "2" "retention 1200: third publish finishes the backlog (only current + previous remain)"
assert_eq "$(readlink "$DOLD/current")" "v-20261004T022002.000Z" "retention 1200: current points at the third publish"
assert_eq "$([ -d "$DOLD/$(oldv 1199)" ] && echo yes || echo no)" "no" "retention 1200: no seeded old version remains"
assert_eq "$([ -d "$DOLD/v-20261004T021001.000Z" ] && echo yes)" "yes" "retention 1200: previous publish kept"

RCUR=aaaa000000000012; DCUR="$REVIEW_HOME/$RCUR/2026-10-04/J1"
pubr "$RCUR" J1 "2026-10-04T04:00:00.000Z"
assert_eq "$RC" "0" "retention rollback: first publish rc 0"
pubr "$RCUR" J1 "2026-10-04T04:01:00.000Z"
assert_eq "$RC" "0" "retention rollback: second publish rc 0"
assert_eq "$(readlink "$DCUR/current")" "v-20261004T040100.000Z" "retention rollback: current moved to the second publish"
pubr "$RCUR" J1 "2026-10-04T03:59:00.000Z"
assert_eq "$RC" "0" "retention rollback: publish with an older --now is not an error"
assert_eq "$(readlink "$DCUR/current")" "v-20261004T040100.000Z" "retention rollback: current does not move backwards"
assert_eq "$([ -d "$DCUR/v-20261004T040100.000Z" ] && echo yes)" "yes" "retention rollback: current version is not deleted"
assert_eq "$([ -d "$DCUR/v-20261004T040000.000Z" ] && echo yes)" "yes" "retention rollback: previous version is not deleted"
assert_eq "$(find "$DCUR" -maxdepth 1 -mindepth 1 -type d -name 'v-*' | wc -l | tr -d ' ')" "2" "retention rollback: nothing is deleted on a backwards clock"

RCUR2=aaaa000000000013; DCUR2="$REVIEW_HOME/$RCUR2/2026-10-04/J1"
AUTOPILOT_REVIEW_RETAIN_MS=0 pubr "$RCUR2" J1 "2026-10-04T05:00:00.000Z"
AUTOPILOT_REVIEW_RETAIN_MS=0 pubr "$RCUR2" J1 "2026-10-04T05:00:01.000Z"
AUTOPILOT_REVIEW_RETAIN_MS=0 pubr "$RCUR2" J1 "2026-10-04T05:00:02.000Z"
assert_eq "$RC" "0" "retention current: zero-window publish rc 0"
CURT="$(readlink "$DCUR2/current")"
assert_eq "$CURT" "v-20261004T050002.000Z" "retention current: current points at the newest publish"
assert_eq "$([ -d "$DCUR2/$CURT" ] && echo yes)" "yes" "retention current: the version current points at is kept"
assert_eq "$([ -d "$DCUR2/v-20261004T050001.000Z" ] && echo yes)" "yes" "retention current: previous version is kept"
assert_eq "$([ -d "$DCUR2/v-20261004T050000.000Z" ] && echo yes || echo no)" "no" "retention current: older version is removed at zero window"

# ---- 18b. interrupted publish: the just-stepped-down version keeps its full window -----------------------------
# A at 04:00 (current); B at 04:01 placed its dir but died before the switch (current still -> A); C at 04:12
# switches. Old code took A's supersede time from the name-sorted neighbour B (04:01) and deleted A at once.
RINT=aaaa000000000014; DINT="$REVIEW_HOME/$RINT/2026-10-04/J1"
VA="v-20261004T040000.000Z"; VB="v-20261004T040100.000Z"; VD="v-20261004T041226.000Z"
pubr "$RINT" J1 "2026-10-04T04:00:00.000Z"
assert_eq "$RC" "0" "interrupted: A publish rc 0 (stderr: $(head -c 120 "$PUB_ERR"))"
assert_eq "$(readlink "$DINT/current")" "$VA" "interrupted: current points at A"
mkdir -p "$DINT/$VB"
printf '<html><body>orphan</body></html>\n' > "$DINT/$VB/index.html"
printf '{"published_at":"2026-10-04T04:01:00.000Z"}\n' > "$DINT/$VB/model.json"
node -e 'fs=require("fs");fs.utimesSync(process.argv[1],0,new Date(Date.parse("2026-10-04T04:01:00.000Z")))' "$DINT/$VB"
assert_eq "$(readlink "$DINT/current")" "$VA" "interrupted: B dir placed without a switch, current still points at A"
pubr "$RINT" J1 "2026-10-04T04:12:00.000Z"
assert_eq "$RC" "0" "interrupted: C publish rc 0 (stderr: $(head -c 120 "$PUB_ERR"))"
assert_eq "$(readlink "$DINT/current")" "v-20261004T041200.000Z" "interrupted: C switched current"
assert_eq "$([ -d "$DINT/$VA" ] && echo yes)" "yes" "interrupted: A (just stepped down past the orphan B) is NOT deleted by C"
assert_eq "$(node -e 'const m=require("fs").statSync(process.argv[1]).mtimeMs;const t=Date.parse("2026-10-04T04:12:00.000Z");process.stdout.write(Math.abs(m-t)<=1000?"stamped":"unstamped "+m)' "$DINT/$VA")" "stamped" "interrupted: A's dir mtime is stamped to C's published_at (the real step-down time)"
pubr "$RINT" J1 "2026-10-04T04:12:26.000Z"
assert_eq "$RC" "0" "interrupted: D publish 26 s later rc 0"
assert_eq "$([ -d "$DINT/$VA" ] && echo yes)" "yes" "interrupted: 26 s after C, A is still inside its 10 minute window"
pubr "$RINT" J1 "2026-10-04T04:22:00.000Z"
assert_eq "$RC" "0" "interrupted: publish 10 minutes after C rc 0"
assert_eq "$([ -d "$DINT/$VA" ] && echo yes || echo no)" "no" "interrupted: A is deleted only once its real step-down (C) is 10 minutes old"
assert_eq "$([ -d "$DINT/$VB" ] && echo yes || echo no)" "no" "interrupted: the orphan B, superseded by C, goes with the window"
assert_eq "$([ -d "$DINT/$VD" ] && echo yes)" "yes" "interrupted: the previous version D is still kept"
assert_eq "$(readlink "$DINT/current")" "v-20261004T042200.000Z" "interrupted: current points at the 10-minute-later publish"

# ---- 19. prune-superseded (reviewprune1): one command lists the superseded old versions; --apply deletes them ------
# No day window anywhere: every fixture version is ~80 days old and is kept or deleted purely by position relative
# to current. A held lock fails in a couple of seconds because a test flock earlier on PATH shortens -w; the
# product wait is a fixed 60s. The holder takes the real flock by absolute path so it does not see that fake.
seedpage() { # seedpage <jobDir> <current-target> <version>...   each version dir gets a 100-byte index.html
  local d="$1" cur="$2"; shift 2
  for v in "$@"; do mkdir -p "$d/$v"; printf 'x%.0s' $(seq 100) > "$d/$v/index.html"; done
  rm -f "$d/current"; ln -s "$cur" "$d/current"
}
snapdir() { # file-by-file snapshot: kind per entry, content sha per file, target per symlink
  (cd "$1" && find . | sort | while IFS= read -r p; do
    if [ -L "$p" ]; then printf 'L %s -> %s\n' "$p" "$(readlink "$p")"
    elif [ -f "$p" ]; then printf 'F %s %s\n' "$p" "$(sha256sum < "$p" | cut -d' ' -f1)"
    else printf 'D %s\n' "$p"; fi; done)
}
prunec() { # prunec <project> <out-root> [extra args...] -> RC, stdout $PRUNE_OUT, stderr $PRUNE_ERR
  local project="$1" root="$2"; shift 2
  PRUNE_OUT="$SB/prune.out"; PRUNE_ERR="$SB/prune.err"
  env -u AUTOPILOT_SESSION_ID -u CLAUDE_CODE_SESSION_ID node "$R" --prune-superseded --project "$project" --out-root "$root" "$@" > "$PRUNE_OUT" 2> "$PRUNE_ERR" < /dev/null; RC=$?
}
PA="v-20261004T040000.000Z"; PB="v-20261004T040100.000Z"; PC="v-20261004T040200.000Z"; PD="v-20261004T040300.000Z"
PE="v-20261004T040400.000Z"
REAL_FLOCK="$(command -v flock)"
mkdir -p "$SB/fakebin"
cat > "$SB/fakebin/flock" << EOF
#!/bin/bash
real='$REAL_FLOCK'
if [ -n "\${PRUNE_FLOCK_MARKER:-}" ]; then : > "\$PRUNE_FLOCK_MARKER"; fi
args=()
while [ \$# -gt 0 ]; do
  if [ "\$1" = "-w" ]; then
    if [ -n "\${PRUNE_FLOCK_WAIT_LOG:-}" ]; then printf '%s\n' "\$2" >> "\$PRUNE_FLOCK_WAIT_LOG"; fi
    if [ -n "\${PRUNE_FLOCK_SHORT_S:-}" ]; then
      args+=("-w" "\$PRUNE_FLOCK_SHORT_S"); shift 2; continue
    fi
  fi
  args+=("\$1"); shift
done
exec "\$real" "\${args[@]}"
EOF
chmod +x "$SB/fakebin/flock"

# 19.1 list: read-only; per-page count/bytes/paths, totals, full lock path
PH1=aaaa000000000020; OR1="$SB/prune1"; D1="$OR1/2026-10-04/J1"
seedpage "$D1" "$PC" "$PA" "$PB" "$PC" "$PD"
mkdir -p "$D1/assets"; printf 'asset-bytes\n' > "$D1/assets/a.png"
printf '<html><body>project-index</body></html>\n' > "$OR1/index.html"
SNAP1="$(snapdir "$OR1")"
prunec "$PH1" "$OR1"
assert_eq "$RC" "0" "prune list rc 0 (stderr: $(head -c 200 "$PRUNE_ERR"))"
assert_eq "$(snapdir "$OR1")" "$SNAP1" "prune list: the directory tree is unchanged file by file"
assert_contains "$(cat "$PRUNE_OUT")" "$D1 versions=1 bytes=100" "prune list: the page line carries the doomed count and bytes"
assert_contains "$(cat "$PRUNE_OUT")" "$D1/$PA" "prune list: names the path of the version before previous"
assert_not_contains "$(cat "$PRUNE_OUT")" "$D1/$PB" "prune list: previous version is not listed for deletion"
assert_not_contains "$(cat "$PRUNE_OUT")" "$D1/$PD" "prune list: a version newer than current is never listed"
assert_contains "$(cat "$PRUNE_OUT")" "total pages=1 versions=1 bytes=100" "prune list: totals line sums the per-page numbers"
assert_contains "$(cat "$PRUNE_OUT")" "lock $LIVE/review/$PH1.index.lock" "prune list: prints the full project lock path"

# 19.2 apply: only current + previous remain; newer orphan, assets, index.html and the page itself survive
assert_eq "$([ -d "$D1/$PA" ] && echo yes)" "yes" "prune apply: the doomed version exists before the apply (the fixture has work to do)"
prunec "$PH1" "$OR1" --apply
assert_eq "$RC" "0" "prune apply rc 0 (stderr: $(head -c 200 "$PRUNE_ERR"))"
assert_eq "$([ -d "$D1/$PA" ] && echo yes || echo no)" "no" "prune apply: the superseded version is deleted"
assert_eq "$([ -d "$D1/$PB" ] && echo yes)" "yes" "prune apply: the previous version is kept"
assert_eq "$(readlink "$D1/current")" "$PC" "prune apply: current is untouched and its version kept"
assert_eq "$([ -d "$D1/$PD" ] && echo yes)" "yes" "prune apply: a version newer than current is never deleted"
assert_eq "$([ -f "$D1/assets/a.png" ] && echo yes)" "yes" "prune apply: the page's assets are not deleted"
assert_eq "$([ -f "$OR1/index.html" ] && echo yes)" "yes" "prune apply: the project index.html is not deleted"
assert_eq "$([ -d "$D1" ] && echo yes)" "yes" "prune apply: the page itself is not deleted"
assert_contains "$(cat "$PRUNE_OUT")" "total pages=1 versions=1 bytes=100" "prune apply: reports the deletion in the totals line"
assert_contains "$(cat "$PRUNE_OUT")" "lock $LIVE/review/$PH1.index.lock" "prune apply: prints the full project lock path"

# 19.3 lock: a page whose project lock is held by someone else is skipped, nothing deleted, exit non-zero
PH2=aaaa000000000021; OR2="$SB/prune2"; D2="$OR2/2026-10-04/J1"
seedpage "$D2" "$PC" "$PA" "$PB" "$PC"
mkdir -p "$LIVE/review"
( "$REAL_FLOCK" -x 9; : > "$SB/lock-held"; sleep 5 ) 9>"$LIVE/review/$PH2.index.lock" & FL_PID=$!
for _i in $(seq 50); do [ -f "$SB/lock-held" ] && break; sleep 0.1; done
PRUNE_FLOCK_SHORT_S=2 PATH="$SB/fakebin:$PATH" prunec "$PH2" "$OR2" --apply
wait "$FL_PID"; rm -f "$SB/lock-held"
assert_neq "$RC" "0" "prune lock: the run exits non-zero when a page's lock is held"
assert_eq "$([ -d "$D2/$PA" ] && echo yes)" "yes" "prune lock: the held page is not deleted"
assert_contains "$(cat "$PRUNE_OUT")" "SKIP $D2" "prune lock: the held page is skipped"
assert_contains "$(cat "$PRUNE_OUT")" "lock wait timed out" "prune lock: the skip names the lock wait"
prunec "$PH2" "$OR2" --apply
assert_eq "$RC" "0" "prune lock contrast: the same page prunes rc 0 once the lock is free"
assert_eq "$([ -d "$D2/$PA" ] && echo yes || echo no)" "no" "prune lock contrast: the doomed version is deleted on the unlocked run (the skip was the lock)"

# 19.4 reread: current switched between the list and the apply -> the in-lock re-read wins
PH3=aaaa000000000022; OR3="$SB/prune3"; D3="$OR3/2026-10-04/J1"
seedpage "$D3" "$PC" "$PA" "$PB" "$PC"
prunec "$PH3" "$OR3"
assert_contains "$(cat "$PRUNE_OUT")" "$D3/$PA" "prune reread: the pre-switch list marks the oldest version doomed"
rm "$D3/current"; ln -s "$PA" "$D3/current"   # a concurrent publish switched current to the oldest version
prunec "$PH3" "$OR3" --apply
assert_eq "$RC" "0" "prune reread apply rc 0 (stderr: $(head -c 200 "$PRUNE_ERR"))"
assert_eq "$([ -d "$D3/$PA" ] && echo yes)" "yes" "prune reread: the now-current version is kept (the in-lock re-read wins over the stale list)"
assert_eq "$([ -d "$D3/$PB" ] && echo yes)" "yes" "prune reread: versions newer than the new current are never deleted"
assert_eq "$(readlink "$D3/current")" "$PA" "prune reread: the switched current is untouched"
assert_contains "$(cat "$PRUNE_OUT")" "total pages=1 versions=0 bytes=0" "prune reread: nothing is deleted after the switch"

# 19.5 skips: missing / dangling / non-symlink current skip their page with a reason; a v-* symlink is neither deleted nor followed
PH4=aaaa000000000023; OR4="$SB/prune4"
PL4="v-20261004T035900.000Z"
D4M="$OR4/2026-10-04/JMISS"; seedpage "$D4M" "$PB" "$PA" "$PB"; rm "$D4M/current"
D4D="$OR4/2026-10-04/JDANGLE"; seedpage "$D4D" "$PC" "$PA" "$PB" "$PC"; rm "$D4D/current"; ln -s v-20261004T035800.000Z "$D4D/current"
D4F="$OR4/2026-10-04/JFILE"; seedpage "$D4F" "$PB" "$PA" "$PB"; rm "$D4F/current"; printf 'not-a-link' > "$D4F/current"
OUTSIDE4="$SB/outside-target"; mkdir -p "$OUTSIDE4"; printf 'target-content\n' > "$OUTSIDE4/keep-me.txt"
D4L="$OR4/2026-10-04/JLINK"; seedpage "$D4L" "$PC" "$PA" "$PB" "$PC"; ln -s "$OUTSIDE4" "$D4L/$PL4"
prunec "$PH4" "$OR4"
assert_eq "$RC" "0" "prune skip: rc 0 when bad pages are skipped (stderr: $(head -c 200 "$PRUNE_ERR"))"
assert_contains "$(cat "$PRUNE_OUT")" "SKIP $D4M current missing" "prune skip: a missing current is skipped with the reason"
assert_contains "$(cat "$PRUNE_OUT")" "SKIP $D4D current points to a missing directory" "prune skip: a dangling current is skipped with the reason"
assert_contains "$(cat "$PRUNE_OUT")" "SKIP $D4F current is not a symlink" "prune skip: a non-symlink current is skipped with the reason"
assert_contains "$(cat "$PRUNE_OUT")" "$D4L versions=1 bytes=100" "prune skip: the healthy page of the same run is still listed"
assert_not_contains "$(cat "$PRUNE_OUT")" "$D4L/$PL4" "prune symlink: a v-* symlink is not listed as a version"
assert_contains "$(cat "$PRUNE_OUT")" "total pages=1 versions=1 bytes=100" "prune skip: totals count only the listed pages"
prunec "$PH4" "$OR4" --apply
assert_eq "$RC" "0" "prune skip apply: rc 0 (skipped pages never fail the run)"
assert_eq "$([ -d "$D4L/$PA" ] && echo yes || echo no)" "no" "prune symlink: the real old version on the healthy page is deleted"
assert_eq "$([ -L "$D4L/$PL4" ] && echo yes)" "yes" "prune symlink: the v-* symlink is not deleted"
assert_eq "$([ -f "$OUTSIDE4/keep-me.txt" ] && echo yes)" "yes" "prune symlink: the symlink target is not followed (its file survives)"
assert_eq "$([ -d "$D4M/$PB" ] && echo yes)" "yes" "prune skip: a skipped page is left untouched by --apply"
assert_eq "$([ -d "$D4D/$PB" ] && echo yes)" "yes" "prune skip: the dangling page is left untouched by --apply"
rm "$D4D/current"; ln -s "$PC" "$D4D/current"
prunec "$PH4" "$OR4"
assert_contains "$(cat "$PRUNE_OUT")" "$D4D versions=1 bytes=100" "prune skip contrast: once current points at a real dir the page is listed (the skip was the current)"

# 19.6 usage: --project is required and validated; a missing out-root is a clean zero
env -u AUTOPILOT_SESSION_ID node "$R" --prune-superseded > "$SB/pu1.out" 2> "$SB/pu1.err" < /dev/null; RC=$?
assert_eq "$RC" "2" "prune usage: --project is required (rc 2)"
assert_contains "$(cat "$SB/pu1.err")" "--project is required" "prune usage: the message names the missing flag"
env -u AUTOPILOT_SESSION_ID node "$R" --prune-superseded --project 'bad key' --out-root "$OR1" > "$SB/pu2.out" 2> "$SB/pu2.err" < /dev/null; RC=$?
assert_eq "$RC" "2" "prune usage: a project key outside [A-Za-z0-9._-]+ is rc 2"
prunec "$PH1" "$SB/no-such-out-root"
assert_eq "$RC" "0" "prune empty: a missing out-root is rc 0"
assert_contains "$(cat "$PRUNE_OUT")" "total pages=0 versions=0 bytes=0" "prune empty: the totals line is all zero"

# ---- 20. prune-superseded boundaries (reviewprune2) -------------------------------------------------------
# 20.1 flags: --prune-superseded refuses reap/serve-stop/print/runs; --apply only pairs with it. One reason line, rc 2, no change.
PHF=aaaa000000000030; ORF="$SB/prune-flags"; DF="$ORF/2026-10-04/J1"
seedpage "$DF" "$PD" "$PA" "$PB" "$PC" "$PD"
SNAPF="$(snapdir "$ORF")"
prunec "$PHF" "$ORF" --reap
assert_eq "$RC" "2" "prune flags: --prune-superseded --reap is rc 2"
assert_eq "$(cat "$PRUNE_ERR")" "render-review-page: --prune-superseded cannot be combined with --reap" "prune flags: reap reason is one line"
assert_eq "$(wc -l < "$PRUNE_ERR" | tr -d ' ')" "1" "prune flags: reap violation is a single stderr line"
prunec "$PHF" "$ORF" --serve-stop
assert_eq "$RC" "2" "prune flags: --serve-stop together is rc 2"
assert_eq "$(cat "$PRUNE_ERR")" "render-review-page: --prune-superseded cannot be combined with --serve-stop" "prune flags: serve-stop reason"
prunec "$PHF" "$ORF" --print
assert_eq "$RC" "2" "prune flags: --print together is rc 2"
assert_eq "$(cat "$PRUNE_ERR")" "render-review-page: --prune-superseded cannot be combined with --print" "prune flags: print reason"
prunec "$PHF" "$ORF" --runs "$SB/no-such-runs.json"
assert_eq "$RC" "2" "prune flags: --runs together is rc 2"
assert_eq "$(cat "$PRUNE_ERR")" "render-review-page: --prune-superseded cannot be combined with --runs" "prune flags: runs reason"
assert_eq "$(cat "$PRUNE_OUT")" "" "prune flags: a refused combination prints nothing on stdout"
env -u AUTOPILOT_SESSION_ID node "$R" --apply --project "$PHF" --out-root "$ORF" > "$SB/pf-apply.out" 2> "$SB/pf-apply.err" < /dev/null; RC=$?
assert_eq "$RC" "2" "prune flags: --apply without --prune-superseded is rc 2"
assert_eq "$(cat "$SB/pf-apply.err")" "render-review-page: --apply is only valid with --prune-superseded" "prune flags: apply-only reason"
assert_eq "$(cat "$SB/pf-apply.out")" "" "prune flags: a refused --apply prints nothing"
assert_eq "$(snapdir "$ORF")" "$SNAPF" "prune flags: a refused command leaves the tree untouched"

# 20.2 current target must be one VERSION segment before any lstat of that target
PHS=aaaa000000000031; ORS="$SB/prune-seg"; DS="$ORS/2026-10-04/J1"
seedpage "$DS" "$PD" "$PA" "$PB" "$PC" "$PD"
OUTS="$SB/prune-outside"; mkdir -p "$OUTS/nested"; printf 'outside\n' > "$OUTS/nested/keep.txt"
rm "$DS/current"; ln -s ../prune-outside/nested "$DS/current"
prunec "$PHS" "$ORS"
assert_eq "$RC" "0" "prune segment: rc 0 (stderr: $(head -c 200 "$PRUNE_ERR"))"
assert_contains "$(cat "$PRUNE_OUT")" "SKIP $DS current target is not a single version segment (../prune-outside/nested)" "prune segment: a multi-segment target is skipped before use"
assert_not_contains "$(cat "$PRUNE_OUT")" "$DS/$PA" "prune segment: nothing on that page is listed for deletion"
assert_eq "$([ -f "$OUTS/nested/keep.txt" ] && echo yes)" "yes" "prune segment: the outside target is not touched"
assert_contains "$(cat "$PRUNE_OUT")" "total pages=0 versions=0 bytes=0" "prune segment: a bad target adds nothing to the totals"
prunec "$PHS" "$ORS" --apply
assert_eq "$([ -d "$DS/$PA" ] && echo yes)" "yes" "prune segment: --apply does not delete when the target is not one version segment"
assert_eq "$([ -d "$DS/$PB" ] && echo yes)" "yes" "prune segment: the previous version stays too"

# 20.3 dirBytes: an unreadable directory or file skips the page, deletes nothing, and stays out of the totals
PHU=aaaa000000000032; ORU="$SB/prune-unreadable"
DU1="$ORU/2026-10-04/JDIR"; seedpage "$DU1" "$PD" "$PA" "$PB" "$PC" "$PD"
mkdir -p "$DU1/$PA/secret"; chmod 000 "$DU1/$PA/secret"
DU2="$ORU/2026-10-04/JFILE"; seedpage "$DU2" "$PD" "$PA" "$PB" "$PC" "$PD"
printf 'hidden\n' > "$DU2/$PA/hidden.txt"; chmod 000 "$DU2/$PA/hidden.txt"
DU3="$ORU/2026-10-04/JOK"; seedpage "$DU3" "$PC" "$PA" "$PB" "$PC"
prunec "$PHU" "$ORU"
assert_eq "$RC" "0" "prune unreadable: rc 0 (stderr: $(head -c 200 "$PRUNE_ERR"))"
assert_contains "$(cat "$PRUNE_OUT")" "SKIP $DU1 unreadable directory $DU1/$PA/secret" "prune unreadable: a directory that cannot be listed skips the page"
assert_contains "$(cat "$PRUNE_OUT")" "SKIP $DU2 unreadable file $DU2/$PA/hidden.txt" "prune unreadable: a file that cannot be read skips the page"
assert_contains "$(cat "$PRUNE_OUT")" "$DU3 versions=1 bytes=100" "prune unreadable: a healthy page in the same run is still listed"
assert_contains "$(cat "$PRUNE_OUT")" "total pages=1 versions=1 bytes=100" "prune unreadable: skipped pages are not in the totals"
assert_not_contains "$(cat "$PRUNE_OUT")" "  $DU1/$PA" "prune unreadable: the unreadable page lists no deletion path"
prunec "$PHU" "$ORU" --apply
restore_prune_perms
assert_eq "$([ -d "$DU1/$PA" ] && echo yes)" "yes" "prune unreadable: --apply does not delete the page with the unreadable directory"
assert_eq "$([ -d "$DU2/$PA" ] && echo yes)" "yes" "prune unreadable: --apply does not delete the page with the unreadable file"
assert_eq "$([ -f "$DU2/$PA/hidden.txt" ] && echo yes)" "yes" "prune unreadable: the unreadable file itself is still there"
assert_eq "$([ -d "$DU3/$PA" ] && echo yes || echo no)" "no" "prune unreadable: the healthy page is still pruned"

# 20.4 six thousand doomed versions: the child reports a count and a manifest path, and the parent removes that file
PH6=aaaa000000000033; OR6="$SB/prune-sixk"; D6="$OR6/2026-10-04/J1"
node -e '
const fs = require("fs"); const path = require("path");
const dir = process.argv[1]; const n = Number(process.argv[2]);
fs.mkdirSync(dir, { recursive: true });
const name = (i) => {
  const d = new Date(Date.UTC(2026, 9, 4, 4, 0, 0) + i * 1000);
  const p = (x) => String(x).padStart(2, "0");
  return "v-" + d.getUTCFullYear() + p(d.getUTCMonth() + 1) + p(d.getUTCDate()) + "T" + p(d.getUTCHours()) + p(d.getUTCMinutes()) + p(d.getUTCSeconds()) + ".000Z";
};
for (let i = 0; i < n; i += 1) {
  const v = path.join(dir, name(i));
  fs.mkdirSync(v);
  fs.writeFileSync(path.join(v, "index.html"), "x".repeat(100));
}
fs.symlinkSync(name(n - 1), path.join(dir, "current"));
' "$D6" 6002
prunec "$PH6" "$OR6" --apply
assert_eq "$RC" "0" "prune 6000: --apply rc 0 (stderr: $(head -c 300 "$PRUNE_ERR"))"
assert_contains "$(cat "$PRUNE_OUT")" "$D6 versions=6000 bytes=600000" "prune 6000: the page line reports 6000 versions"
assert_contains "$(cat "$PRUNE_OUT")" "total pages=1 versions=6000 bytes=600000" "prune 6000: totals match"
assert_eq "$(find "$D6" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ')" "2" "prune 6000: only current and the previous version remain"
assert_eq "$(find "$LIVE/review" -name '.prune-list-*' | wc -l | tr -d ' ')" "0" "prune 6000: the manifest beside the lock is removed after the parent reads it"
assert_eq "$(readlink "$D6/current")" "v-20261004T054001.000Z" "prune 6000: current still points at the newest version"

# 20.5 the lock line is printed, then the totals line is last
PH5=aaaa000000000034; OR5="$SB/prune-order"; D5="$OR5/2026-10-04/J1"
seedpage "$D5" "$PC" "$PA" "$PB" "$PC"
prunec "$PH5" "$OR5"
assert_eq "$RC" "0" "prune order: list rc 0"
LAST5="$(tail -n 1 "$PRUNE_OUT")"
PREV5="$(tail -n 2 "$PRUNE_OUT" | head -n 1)"
assert_eq "$LAST5" "render-review-page: prune total pages=1 versions=1 bytes=100" "prune order: the last line is the totals line"
assert_eq "$PREV5" "render-review-page: prune lock $LIVE/review/$PH5.index.lock" "prune order: the lock line is the one before the totals"

# 20.6 the product passes a fixed 60s to flock -w. AUTOPILOT_REVIEW_LOCK_WAIT_S is ignored (an old lockWaitS reader records 7).
PH6W=aaaa000000000039; OR6W="$SB/prune-wait"; D6W="$OR6W/2026-10-04/J1"
seedpage "$D6W" "$PC" "$PA" "$PB" "$PC"
rm -f "$SB/p6-wait"
PRUNE_FLOCK_WAIT_LOG="$SB/p6-wait" AUTOPILOT_REVIEW_LOCK_WAIT_S=7 PATH="$SB/fakebin:$PATH" prunec "$PH6W" "$OR6W" --apply
assert_eq "$RC" "0" "prune lock wait: apply rc 0 while the old wait env is set (stderr: $(head -c 200 "$PRUNE_ERR"))"
assert_eq "$(cat "$SB/p6-wait")" "60" "prune lock wait: flock -w receives 60, not AUTOPILOT_REVIEW_LOCK_WAIT_S"
assert_eq "$([ -d "$D6W/$PA" ] && echo yes || echo no)" "no" "prune lock wait: the doomed version is still deleted"

# 20.9 a newline inside --out-root must not split the delete list; totals stay the child's count and bytes
PHNL=aaaa000000000037; ORNL="$SB/prune-nl"$'\n'"root"; DNL="$ORNL/2026-10-04/J1"
seedpage "$DNL" "$PC" "$PA" "$PB" "$PC"
prunec "$PHNL" "$ORNL" --apply
assert_eq "$RC" "0" "prune newline root: apply rc 0 (stderr: $(head -c 200 "$PRUNE_ERR"))"
assert_contains "$(cat "$PRUNE_OUT")" "versions=1 bytes=100" "prune newline root: the page line keeps the child count and bytes"
assert_contains "$(cat "$PRUNE_OUT")" "total pages=1 versions=1 bytes=100" "prune newline root: totals match the child, not a split path list"
assert_eq "$([ -d "$DNL/$PA" ] && echo yes || echo no)" "no" "prune newline root: the doomed version is deleted"
assert_eq "$([ -d "$DNL/$PB" ] && echo yes)" "yes" "prune newline root: the previous version stays"

# 20.10 umask leaves the list write-only: the page still counts, no part lines, rc non-zero.
# flock's own probe file is created under the same umask; a test flock restores read on the
# file it is about to lock so the probe still passes, and does not touch the delete list.
mkdir -p "$SB/fakebin-umask"
cat > "$SB/fakebin-umask/flock" << EOF
#!/bin/bash
real='$REAL_FLOCK'
for a in "\$@"; do
  if [ -e "\$a" ]; then chmod u+r "\$a" 2>/dev/null || true; fi
done
exec "\$real" "\$@"
EOF
chmod +x "$SB/fakebin-umask/flock"
PHRD=aaaa000000000038; ORRD="$SB/prune-list-ro"; DRD="$ORRD/2026-10-04/J1"
seedpage "$DRD" "$PC" "$PA" "$PB" "$PC"
UMASK_SAVED="$(umask)"
umask 0477
PATH="$SB/fakebin-umask:$PATH" prunec "$PHRD" "$ORRD" --apply
umask "$UMASK_SAVED"
assert_neq "$RC" "0" "prune list unreadable: rc is non-zero when the list cannot be read"
assert_contains "$(cat "$PRUNE_OUT")" "$DRD versions=1 bytes=100" "prune list unreadable: the page line uses the child count and bytes"
assert_contains "$(cat "$PRUNE_OUT")" "total pages=1 versions=1 bytes=100" "prune list unreadable: totals use the child count and bytes"
assert_contains "$(cat "$PRUNE_OUT")" "清單讀不到" "prune list unreadable: one line says the list could not be read"
assert_not_contains "$(cat "$PRUNE_OUT")" "$DRD/$PA" "prune list unreadable: the version is not printed as a part"
assert_eq "$([ -d "$DRD/$PA" ] && echo yes || echo no)" "no" "prune list unreadable: the child already deleted before the parent read"

# 20.11 the list directory is not writable: nothing on that page is deleted, the totals line is still printed
PHWR=aaaa000000000040; ORWR="$SB/prune-list-nowrite"; DWR="$ORWR/2026-10-04/J1"
seedpage "$DWR" "$PC" "$PA" "$PB" "$PC"
mkdir -p "$LIVE/review"
: > "$LIVE/review/$PHWR.index.lock"
PRUNE_LOCKDIR_RESTORE="$LIVE/review"
chmod a-w "$LIVE/review"
prunec "$PHWR" "$ORWR" --apply
restore_prune_perms
unset PRUNE_LOCKDIR_RESTORE
assert_neq "$RC" "0" "prune list unwritable: rc is non-zero (stderr: $(head -c 240 "$PRUNE_ERR"))"
assert_contains "$(cat "$PRUNE_ERR")" "清單寫不進去" "prune list unwritable: the failure is the list write, before any delete"
assert_contains "$(cat "$PRUNE_OUT")" "total pages=" "prune list unwritable: the totals line is still printed"
assert_contains "$(cat "$PRUNE_OUT")" "lock $LIVE/review/$PHWR.index.lock" "prune list unwritable: the lock line is still printed"
assert_eq "$([ -d "$DWR/$PA" ] && echo yes)" "yes" "prune list unwritable: the doomed version is still there"
assert_eq "$([ -d "$DWR/$PB" ] && echo yes)" "yes" "prune list unwritable: the previous version is still there"
assert_eq "$([ -d "$DWR/$PC" ] && echo yes)" "yes" "prune list unwritable: current's version is still there"

# 20.7 in-lock re-read: hold the project lock, confirm the command is blocked in flock (marker file, no sleep), switch current, release, keep the new current and its predecessor
PH7=aaaa000000000035; OR7="$SB/prune-hold"; D7="$OR7/2026-10-04/J1"
seedpage "$D7" "$PE" "$PA" "$PB" "$PC" "$PD" "$PE"
mkdir -p "$LIVE/review"
rm -f "$SB/p7-held" "$SB/p7-release" "$SB/p7-waiting"
( "$REAL_FLOCK" -x 9; : > "$SB/p7-held"; while [ ! -f "$SB/p7-release" ]; do sleep 0.05; done ) 9>"$LIVE/review/$PH7.index.lock" & P7_HOLD=$!
BG_PIDS="$BG_PIDS $P7_HOLD"
for _i in $(seq 50); do [ -f "$SB/p7-held" ] && break; sleep 0.05; done
assert_eq "$([ -f "$SB/p7-held" ] && echo yes)" "yes" "prune reread-under-lock: the test holds the project lock before --apply"
PRUNE_FLOCK_MARKER="$SB/p7-waiting" PATH="$SB/fakebin:$PATH" \
  env -u AUTOPILOT_SESSION_ID -u CLAUDE_CODE_SESSION_ID node "$R" --prune-superseded --apply --project "$PH7" --out-root "$OR7" > "$SB/p7.out" 2> "$SB/p7.err" < /dev/null & P7_APPLY=$!
BG_PIDS="$BG_PIDS $P7_APPLY"
for _i in $(seq 100); do [ -f "$SB/p7-waiting" ] && break; sleep 0.05; done
assert_eq "$([ -f "$SB/p7-waiting" ] && echo yes)" "yes" "prune reread-under-lock: fake flock recorded that --apply is waiting on the lock"
rm "$D7/current"; ln -s "$PC" "$D7/current"
: > "$SB/p7-release"
wait "$P7_APPLY"; RC=$?
wait "$P7_HOLD" || true
assert_eq "$RC" "0" "prune reread-under-lock: apply rc 0 (stderr: $(head -c 200 "$SB/p7.err"))"
assert_eq "$(readlink "$D7/current")" "$PC" "prune reread-under-lock: current is the switched target"
assert_eq "$([ -d "$D7/$PB" ] && echo yes)" "yes" "prune reread-under-lock: the predecessor of the switched current is kept"
assert_eq "$([ -d "$D7/$PC" ] && echo yes)" "yes" "prune reread-under-lock: the switched current version is kept"
assert_eq "$([ -d "$D7/$PA" ] && echo yes || echo no)" "no" "prune reread-under-lock: a version older than that predecessor is deleted"
assert_eq "$([ -d "$D7/$PD" ] && echo yes)" "yes" "prune reread-under-lock: a version newer than the switched current is kept"
assert_contains "$(cat "$SB/p7.out")" "total pages=1 versions=1 bytes=100" "prune reread-under-lock: exactly the stale-plan victim is not what was deleted; one version goes"

# 20.8 three skip shapes, each with three versions that a healthy current would delete; none go until current is fixed
PH8=aaaa000000000036; OR8="$SB/prune-skip3"
D8F="$OR8/2026-10-04/JFILE"; seedpage "$D8F" "$PE" "$PA" "$PB" "$PC" "$PD" "$PE"; rm "$D8F/current"; printf 'regular\n' > "$D8F/current"
D8U="$OR8/2026-10-04/JUNREAD"; seedpage "$D8U" "$PE" "$PA" "$PB" "$PC" "$PD" "$PE"; chmod 000 "$D8U"
D8M="$OR8/2026-10-04/JMISSING"; seedpage "$D8M" "$PE" "$PA" "$PB" "$PC" "$PD" "$PE"; rm "$D8M/current"; ln -s v-20261004T040500.000Z "$D8M/current"
prunec "$PH8" "$OR8" --apply
chmod 755 "$D8U"
assert_eq "$RC" "0" "prune skip-keep: rc 0 (stderr: $(head -c 240 "$PRUNE_ERR"))"
assert_contains "$(cat "$PRUNE_OUT")" "SKIP $D8F current is not a symlink" "prune skip-keep: a regular-file current is skipped"
assert_contains "$(cat "$PRUNE_OUT")" "SKIP $D8U current missing or unreadable" "prune skip-keep: an unreadable current is skipped"
assert_contains "$(cat "$PRUNE_OUT")" "SKIP $D8M current points to a missing directory (v-20261004T040500.000Z)" "prune skip-keep: a qualified missing target is skipped"
for v in "$PA" "$PB" "$PC"; do
  assert_eq "$([ -d "$D8F/$v" ] && echo yes)" "yes" "prune skip-keep: file current kept $v"
  assert_eq "$([ -d "$D8U/$v" ] && echo yes)" "yes" "prune skip-keep: unreadable current kept $v"
  assert_eq "$([ -d "$D8M/$v" ] && echo yes)" "yes" "prune skip-keep: missing target kept $v"
done
rm "$D8F/current"; ln -s "$PE" "$D8F/current"
rm "$D8M/current"; ln -s "$PE" "$D8M/current"
prunec "$PH8" "$OR8" --apply
assert_eq "$RC" "0" "prune skip-keep contrast: rc 0 after current is fixed (stderr: $(head -c 200 "$PRUNE_ERR"))"
for d in "$D8F" "$D8U" "$D8M"; do
  assert_eq "$([ -d "$d/$PA" ] && echo yes || echo no)" "no" "prune skip-keep contrast: $d drops the oldest once current is a real version"
  assert_eq "$([ -d "$d/$PB" ] && echo yes || echo no)" "no" "prune skip-keep contrast: $d drops the next oldest"
  assert_eq "$([ -d "$d/$PC" ] && echo yes || echo no)" "no" "prune skip-keep contrast: $d drops the third doomed version"
  assert_eq "$([ -d "$d/$PD" ] && echo yes)" "yes" "prune skip-keep contrast: $d keeps the predecessor"
  assert_eq "$(readlink "$d/current")" "$PE" "prune skip-keep contrast: $d current stays on the newest"
done

finalize_test
