# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# Reviewer-seat booking (fleet task 01MASSMWFWAHW21FTJZ7X6772T), three rails in one suite:
#
#   green 1a/1b/1c: dispatch-hetero books a cross-family reviewer BEFORE the implementer
#     launches for three author shapes — the local engine (cc-shim/qwen_local), codex, and a
#     named cc-shim cloud seat (endpoint minimax). The manifest carries reviewer_booked with
#     booked_at earlier than worker_started_at.
#   green 2a/2b: a broken / timing-out booking helper never blocks the dispatch — the run
#     still completes rc 0 and reviewer_booked carries engine:null plus a reason.
#   green 3a: dispatch-review with NO named runner/model consumes the booked seat
#     (reviewer_booking.used=true with the booking run's id).
#   green 3b: a booked seat the capacity table marks spent falls back to the default
#     selection with reviewer_booking.used=false and the skip reason, and the booked key is
#     excluded from the re-selection.
#   green 3c: a caller-named runner/model behaves exactly as before and records
#     reviewer_booking {used:false, reason:"explicit"}.
#   green 5: the five caller-designation shapes — only --model, only --runner, both, neither
#     with a booking (consumed), neither without one (default selection). A half-named seat
#     walks the pre-booking selection path: the roster completes the missing half.
#   green 4: reviewer-booking-readback.js counts — a same-family booking, an unbooked run
#     and a booked-after-start run all stay unqualified.
#
# Negative controls (each green goes red with its code removed):
#   - Delete the booking block in dispatch-hetero.sh (the `reviewer seat booking` section):
#     greens 1a/1b/1c red — no reviewer_booked in the manifest — and 2a/2b red (no null record).
#   - Delete reviewer_booking_consume in dispatch-review.sh: green 3a red — the booked run's
#     marker {used:true, run_id} degrades to {used:false, reason:"no_booking"}.
#   - Delete the --exclude append on the fallback path: green 3b red — the re-selection can
#     land back on the seat the capacity table just refused.
#   - Delete the review_probe_suffix reviewer_booking member: greens 3a/3b/3c red — no
#     reviewer_booking key in the result JSON.
#   - Delete the readback's booked_at/worker_started_at comparison: green 4 red — the
#     booked-after-start fixture would be counted 開工前訂好.
#
# Seam: stub runners (codex, claude via cc-shim) + stub bwrap + fake fleet + pace fixture;
# temp dirs everywhere, sandbox HOME, no real CLI, no courier, no credential read.
export AUTOPILOT_TEST_CN_GATE_OFF=1  # cn-model gate: sentinel dispatches carry no Size/Role/Scope
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
# Review-rail fixtures: SCRIPT (dispatch-review.sh), DIFF, STUB_VERDICT (a runner stub that
# answers the derived review frame), AGY_STUB_MODELS.
. "$(dirname "$0")/lib/dispatch-review-fixtures.sh"

export AUTOPILOT_STRIKE_WRITER=off
export DISPATCH_QUIET=1
export AUTOPILOT_ENDPOINT_PREPROBE=off   # no GET to the stub endpoint URL
export AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL="http://127.0.0.1:9"
export AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="t"
export AUTOPILOT_ENDPOINT_MINIMAX_URL="http://127.0.0.1:9"
export AUTOPILOT_ENDPOINT_MINIMAX_TOKEN="t"
export HOME="$TEST_TMP/home"; mkdir -p "$HOME"
export CLAUDE_CONFIG_DIR="$TEST_TMP/claude-config"; mkdir -p "$CLAUDE_CONFIG_DIR"
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"; mkdir -p "$AUTOPILOT_SESSION_MODE_DIR"
export ENGINE_CAPABILITY_DIR="$TEST_TMP/engine-capability"; mkdir -p "$ENGINE_CAPABILITY_DIR"
export TMPDIR="$TEST_TMP/tmp"; mkdir -p "$TMPDIR"
export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs"; mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR"
export ANTHROPIC_BASE_URL="http://127.0.0.1:9/v1" ANTHROPIC_AUTH_TOKEN="t"
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
export AUTOPILOT_PACE_FILE="$REPO_ROOT/scripts/fixtures/pace-select/ahead-vs-behind.json"
unset AUTOPILOT_SESSION_ID CLAUDE_CODE_SESSION_ID AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID \
  AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_FLEET_BIN \
  AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH 2>/dev/null || true

HETERO_SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
GIT="git -c user.email=t@t -c user.name=t -c init.defaultBranch=develop -c commit.gpgsign=false"
SBX="$TEST_TMP/repo"; mkdir -p "$SBX"; $GIT -C "$SBX" init -q; $GIT -C "$SBX" commit -q --allow-empty -m base
PROMPT="$TEST_TMP/prompt.txt"; printf 'read the ticket and answer\n' > "$PROMPT"

# --- fake fleet: whoami for the build-host pin, task show/done-when for the prefetch; logs calls.
FLEET_BIN="$TEST_TMP/fleet-bin"; mkdir -p "$FLEET_BIN"
FLEET_LOG="$TEST_TMP/fleet-calls.log"
cat > "$FLEET_BIN/fleet" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$FLEET_LOG"
if [ "\${1:-}" = "whoami" ]; then
  printf '%s\n' '{"address":"testns/build/lane--claude","courier":"build"}'
  exit 0
fi
if [ "\${1:-}" = "task" ] && [ "\${2:-}" = "show" ]; then
  printf '%s\n' '原單標題：reviewer booking fixture'
  exit 0
fi
exit 0
EOF
chmod +x "$FLEET_BIN/fleet"
export FLEET_BIN

# --- stub bwrap: passes the probe, then execs the worker past the standalone `--`.
BWBIN="$TEST_TMP/bwrap-bin"; mkdir -p "$BWBIN"
cat > "$BWBIN/bwrap" <<'EOS'
#!/usr/bin/env bash
args=("$@")
i=0
prompt_src=""
while [ $i -lt ${#args[@]} ]; do
  # The local rail hands the worker its prompt at a bind-only path; this stub mounts
  # nothing, so point the worker argv back at the bind source.
  if [ "${args[$((i + 2))]:-}" = /run/ccshim-prompt ]; then
    case "${args[$i]}" in --ro-bind|--bind) prompt_src="${args[$((i + 1))]}" ;; esac
  fi
  if [ "${args[$i]}" = "--" ]; then
    if [ $((i + 1)) -lt ${#args[@]} ]; then
      cmd=("${args[@]:$((i + 1))}")
      [ -z "$prompt_src" ] || cmd=("${cmd[@]//\/run\/ccshim-prompt/$prompt_src}")
      exec "${cmd[@]}"
    fi
    exit 0
  fi
  i=$((i + 1))
done
exec "${args[-1]}"
EOS
chmod +x "$BWBIN/bwrap"

# --- stub claude (the cc-shim worker): success result plus one committable edit,
# mirroring the codex stub — the rail commits worker changes, and a no-op worker
# is judged "nothing was needed" and fails the dispatch.
BINDIR="$TEST_TMP/bin"; mkdir -p "$BINDIR"
cat > "$BINDIR/claude" <<'EOS'
#!/usr/bin/env bash
cat >/dev/null
echo edited > rb-stub-edit.txt
printf '%s' '{"type":"result","is_error":false,"result":"done","usage":{"input_tokens":1,"output_tokens":1,"cache_read_tokens":0,"thinking_tokens":0,"total_tokens":2}}'
EOS
chmod +x "$BINDIR/claude"

# --- stub codex: --version/exec --help probes, then edits one file (bench-window pattern).
mkdir -p "$TEST_TMP/codex-home"
node -e '
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const exp = Math.floor(Date.now() / 1000) + 3 * 86400;
  const jwt = `${b64({alg:"none",typ:"JWT"})}.${b64({exp})}.FAKE-SIGNATURE-NOT-REAL`;
  require("fs").writeFileSync(process.argv[1], JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null,
    tokens: { access_token: jwt, refresh_token: "FAKE-REFRESH-NOT-REAL" } }) + "\n", { mode: 0o600 });
' "$TEST_TMP/codex-home/auth.json"
STUB_CODEX="$TEST_TMP/codex"
cat > "$STUB_CODEX" <<'EOS'
#!/usr/bin/env bash
case "$*" in
  *"exec --help"*) printf -- '--dangerously-bypass-approvals-and-sandbox\n--dangerously-bypass-hook-trust\n'; exit 0 ;;
  *"--version"*) echo "codex-cli 9.9.9 (test stub)"; exit 0 ;;
esac
echo edited > bench-edit.txt
EOS
chmod +x "$STUB_CODEX"

manifest_of() { # <run marker> — the newest manifest naming the marker branch
  local marker="$1"
  for f in "$TEST_TMP/runs"/hetero-*.manifest.json; do
    [ -f "$f" ] || continue
    if node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(j.branch===process.argv[2]?0:1)' "$f" "feat/book-$marker" 2>/dev/null; then
      printf '%s' "$f"; return 0
    fi
  done
  return 1
}

run_booking_dispatch() { # <branch-slug> <extra args...>; prints the manifest path, writes the rc to disp-<slug>.rc
  local slug="$1"; shift
  local out="$TEST_TMP/disp-$slug.out" err="$TEST_TMP/disp-$slug.err"
  (cd "$SBX" && timeout 120 env -u REPO_ROOT -u CONSUMING_REPO_ROOT CODEX_HOME="$TEST_TMP/codex-home" \
    PATH="$BINDIR:$BWBIN:$FLEET_BIN:$PATH" \
    DISPATCH_DETACH=0 AUTOPILOT_SETTLE_MS=0 AUTOPILOT_FLEET_TASK=01MASSMWFWAHW21FTJZ7X6772T \
    bash "$HETERO_SCRIPT" --no-campaign --no-verify-tip --no-verify-reason test-stub-scores-own-output \
    --timeout 30s --prompt-file "$PROMPT" --branch "feat/book-$slug" --pin-reason "booking test" \
    "$@" >"$out" 2>"$err")
  printf '%s\n' "$?" > "$TEST_TMP/disp-$slug.rc"
  [ -z "${RB_DEBUG:-}" ] || { echo "=== disp-$slug rc=$(cat "$TEST_TMP/disp-$slug.rc")" >&2; tail -6 "$err" >&2; node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log("err-field:",j.error)}catch{}' "$out" >&2; }
  manifest_of "$slug"
}
booking_rc() { printf '%s' "$(cat "$TEST_TMP/disp-$1.rc")"; }

# ── green 1a: codex author books a cross-family reviewer ──────────────────────────
MF="$(run_booking_dispatch codex --runner codex --model gpt-6.3-astra --codex-bin "$STUB_CODEX")"
RC="$(booking_rc codex)"
assert_eq "0" "$RC" "codex dispatch completes (booking rides the pre-worker manifest)"
[ -n "$MF" ] && [ -f "$MF" ]; assert_eq "0" "$?" "codex dispatch wrote a manifest"
assert_eq "grok" "$(node -e 'const j=require(process.argv[1]);process.stdout.write(String(j.reviewer_booked?.engine??""))' "$MF")" \
  "codex author books the pace fixture's reviewer seat (grok)"
assert_eq "xai" "$(node -e 'const j=require(process.argv[1]);process.stdout.write(String(j.reviewer_booked?.family??""))' "$MF")" \
  "the booked seat carries its family (xai)"
assert_eq "openai" "$(node -e 'const j=require(process.argv[1]);process.stdout.write(String(j.reviewer_booked?.implementer_family??""))' "$MF")" \
  "the named codex author's family is derived (openai), never left unknown"
node -e 'const j=require(process.argv[1]);const b=j.reviewer_booked,s=j.worker_started_at;const ok=b.engine&&b.booked_at&&s&&Date.parse(b.booked_at)<=Date.parse(s);process.exit(ok?0:1)' "$MF"
assert_eq "0" "$?" "booked_at is not later than the implementer launch (worker_started_at)"

# ── green 1b: local author ────────────────────────────────────────────────────────
# The local rail picks its worktree parent through lib/local-sandbox-parent.js,
# whose default chain (XDG_RUNTIME_DIR/TMPDIR → /tmp → /var/tmp) can be all-tmpfs
# on a test host; hand it the suite's own non-tmpfs TEST_TMP explicitly.
mkdir -p "$TEST_TMP/local-wt-parent"
MF="$(run_booking_dispatch local --runner local --model qwen-local --worktree-parent "$TEST_TMP/local-wt-parent")"
assert_eq "0" "$(booking_rc local)" "local dispatch completes"
assert_eq "grok" "$(node -e 'const j=require(process.argv[1]);process.stdout.write(String(j.reviewer_booked?.engine??""))' "$MF")" \
  "local author books a reviewer seat too"
assert_eq "alibaba" "$(node -e 'const j=require(process.argv[1]);process.stdout.write(String(j.reviewer_booked?.implementer_family??""))' "$MF")" \
  "the local author's family resolves through the shared gate judgment (alibaba/qwen)"
assert_eq "xai" "$(node -e 'const j=require(process.argv[1]);process.stdout.write(String(j.reviewer_booked?.family??""))' "$MF")" \
  "the booked family differs from the local author's"
node -e 'const j=require(process.argv[1]);const b=j.reviewer_booked;process.exit(b.engine&&b.booked_at&&Date.parse(b.booked_at)<=Date.parse(j.worker_started_at)?0:1)' "$MF"
assert_eq "0" "$?" "local booking also predates the implementer launch"

# ── green 1c: named cc-shim cloud seat (minimax endpoint) ─────────────────────────
# cn-limit (cf506fcb55e) refuses MiniMax/Kimi outside the fleet/autopilot slug
# allowlist or without a code declaration — unlike cn-model-dispatch-gate it
# has no AUTOPILOT_TEST_CN_GATE_OFF seam, by design. run_booking_dispatch unsets
# REPO_ROOT, so the gate falls back to the fixture repo (no origin remote, slug
# ''). Point SOURCE_REPO at the real checkout (origin cookys/autopilot) and
# dispatch this case with a code brief.
printf '任務類型：純程式碼\ncreate ok.txt\n' > "$TEST_TMP/prompt-minimax.txt"
_SAVED_PROMPT="$PROMPT"; PROMPT="$TEST_TMP/prompt-minimax.txt"
export SOURCE_REPO="$REPO_ROOT"
MF="$(run_booking_dispatch minimax --runner cc-shim --endpoint minimax --model MiniMax-M3.1-Flash)"
unset SOURCE_REPO
PROMPT="$_SAVED_PROMPT"
assert_eq "0" "$(booking_rc minimax)" "named cc-shim/minimax dispatch completes"
assert_eq "minimax" "$(node -e 'const j=require(process.argv[1]);process.stdout.write(String(j.reviewer_booked?.implementer_family??""))' "$MF")" \
  "the named cc-shim cloud seat's family comes from the endpoint (minimax)"
assert_neq "minimax" "$(node -e 'const j=require(process.argv[1]);process.stdout.write(String(j.reviewer_booked?.family??""))' "$MF")" \
  "the booked reviewer never shares the named author's family"

# ── green 2a: a broken booking helper never blocks the dispatch ───────────────────
export AUTOPILOT_REVIEWER_BOOK_BIN="$TEST_TMP/no-such-booking-bin"
MF="$(run_booking_dispatch broken --runner codex --model gpt-6.3-astra --codex-bin "$STUB_CODEX")"
assert_eq "0" "$(booking_rc broken)" "booking helper failure leaves the dispatch green"
assert_eq "null" "$(node -e 'const j=require(process.argv[1]);process.stdout.write(String(j.reviewer_booked?.engine))' "$MF")" \
  "a failed selection books engine:null"
assert_contains "$(node -e 'const j=require(process.argv[1]);process.stdout.write(String(j.reviewer_booked?.reason??""))' "$MF")" "pace_select_failed" \
  "the null record carries the failure reason"
unset AUTOPILOT_REVIEWER_BOOK_BIN

# ── green 2b: a timing-out booking helper times out at the (overridable) cap ──────
SLOW_BIN="$TEST_TMP/slow-booking"
printf '#!/usr/bin/env bash\nsleep 30\n' > "$SLOW_BIN"; chmod +x "$SLOW_BIN"
export AUTOPILOT_REVIEWER_BOOK_BIN="$SLOW_BIN" AUTOPILOT_REVIEWER_BOOK_TIMEOUT=1
MF="$(run_booking_dispatch slow --runner codex --model gpt-6.3-astra --codex-bin "$STUB_CODEX")"
assert_eq "0" "$(booking_rc slow)" "booking timeout leaves the dispatch green"
assert_eq "timeout" "$(node -e 'const j=require(process.argv[1]);process.stdout.write(String(j.reviewer_booked?.reason??""))' "$MF")" \
  "the null record names the timeout"
unset AUTOPILOT_REVIEWER_BOOK_BIN AUTOPILOT_REVIEWER_BOOK_TIMEOUT

# ── green 3: dispatch-review consumes the booking ─────────────────────────────────
RV_RUNS="$TEST_TMP/review-runs"; mkdir -p "$RV_RUNS"
BRANCH_SHA="$(git -C "$SBX" rev-parse HEAD)"
mk_manifest() { # <name> <booking-engine|null> <booked-at-offset-s>
  node -e '
const [file, runId, engine, offset, sha] = process.argv.slice(1);
const now = Math.floor(Date.now() / 1000);
const iso = (s) => new Date((now + Number(s)) * 1000).toISOString();
const booked = engine === "null" ? { engine: null, runner: null, model: null, endpoint: null, family: null, implementer_family: "openai", booked_at: iso(offset), reason: "pace_select_no_seat" } : engine === "grok" ? { engine: "grok", runner: "grok", model: "grok-4.7", endpoint: null, family: "xai", implementer_family: "openai", booked_at: iso(offset), reason: "quota_score" } : { engine: "agy", runner: "agy", model: "gemini-4-neon-high", endpoint: null, family: "google", implementer_family: "openai", booked_at: iso(offset), reason: "quota_score" };
const doc = {
  schema: 1, run_id: runId, role: "implementer", runner: "codex", model: "gpt-6.3-astra",
  branch: "feat/booked-review", base: "develop", commit: sha,
  started_at: iso(-60), started_epoch: now - 60, worker_started_at: iso(-30),
  reviewer_booked: booked,
};
require("fs").writeFileSync(file, JSON.stringify(doc) + "\n");
' "$RV_RUNS/hetero-$1.manifest.json" "hetero-$1" "$2" "$3" "$BRANCH_SHA"
}
$GIT -C "$SBX" checkout -q -b feat/booked-review 2>/dev/null
# SCRIPT here is the fixtures lib's dispatch-review.sh; the dispatch sections above used HETERO_SCRIPT.
rv_result() { # <extra args...>; prints the result JSON's last line
  local _rv_out _rv_rc
  _rv_out="$(cd "$SBX" && AUTOPILOT_REVIEW_INFLIGHT_GUARD=0 AUTOPILOT_SETTLE_MS=0 AUTOPILOT_DISPATCH_RUNS_DIR="$RV_RUNS" DISPATCH_QUIET=1 \
    timeout 60 bash "$SCRIPT" --diff-file "$DIFF" "$@" 2>"$TEST_TMP/rv.err")"
  _rv_rc=$?
  [ -z "${RB_DEBUG:-}" ] || { echo "=== rv rc=$_rv_rc args=$*" >&2; tail -8 "$TEST_TMP/rv.err" >&2; printf '%s' "$_rv_out" > "${RB_DEBUG_OUT:-/dev/null}"; }
  printf '%s\n' "$_rv_out"
  return $_rv_rc
}

# green 3a: the booked seat is used, with the booking run's id
mk_manifest "1-booked-grok" "grok" "-10"
OUT="$(rv_result --bin "$STUB_VERDICT")"
assert_eq "0" "$?" "booked review completes"
assert_eq "grok" "$(printf '%s' "$OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).runner)}catch{}})')" \
  "the review runs the booked seat (grok)"
assert_eq "grok-4.7" "$(printf '%s' "$OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).model)}catch{}})')" \
  "the review uses the booked model"
assert_eq "true" "$(printf '%s' "$OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).reviewer_booking.used))}catch{}})')" \
  "reviewer_booking.used is true"
assert_eq "hetero-1-booked-grok" "$(printf '%s' "$OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).reviewer_booking.run_id))}catch{}})')" \
  "reviewer_booking.run_id names the run that booked the seat"

# green 3b: a spent booked seat falls back with the skip reason, excluded from the re-selection
node -e '
const fs = require("fs");
fs.writeFileSync(process.argv[1], JSON.stringify({
  schema: "capacity.engines/1", generated_at: new Date().toISOString(),
  engines: [{ harness: "agy", model: "gemini-4-neon-high", availability: "已用完", suggest: "" }],
}) + "\n");
' "$TEST_TMP/engines-spent.json"
mk_manifest "2-booked-agy" "agy" "-10"
OUT="$(AUTOPILOT_ENGINES_TABLE="$TEST_TMP/engines-spent.json" AUTOPILOT_PACE_FILE="$AUTOPILOT_PACE_FILE" \
  rv_result --bin "$STUB_VERDICT")"
assert_eq "0" "$?" "spent-booking review completes"
assert_eq "false" "$(printf '%s' "$OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).reviewer_booking.used))}catch{}})')" \
  "a spent booked seat is not used"
assert_contains "$(printf '%s' "$OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).reviewer_booking.reason??""))}catch{}})')" \
  "capacity:" "the fallback records the capacity skip reason"
assert_eq "grok" "$(printf '%s' "$OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).runner)}catch{}})')" \
  "the re-selection lands on a different seat (the booked agy key was excluded)"

# green 3c: a caller-named runner/model is unchanged and records explicit
# (grok via the generic bin — the agy rail would drag in the tool-less-agent fixture)
OUT="$(rv_result --runner grok --model grok-4.7 --bin "$STUB_VERDICT")"
assert_eq "0" "$?" "named review completes"
assert_eq "explicit" "$(printf '%s' "$OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).reviewer_booking.reason))}catch{}})')" \
  "a named runner/model records reason explicit"
assert_eq "false" "$(printf '%s' "$OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).reviewer_booking.used))}catch{}})')" \
  "a named runner/model never consumes the booking"

# green 5: the five caller-designation shapes (01MASSMWFWAHW21FTJZ7X6772T). A half-named
# seat walks the pre-booking selection path — pace-select runs with the named flags, the
# roster completes the missing half, and the booking stays explicit throughout. Negative
# control: with the selection guard reverted to "skip on any named field", 5a/5b die on
# --runner/--model is required and go red.
# 5a: only --model — the roster completes the runner
OUT="$(rv_result --model grok-4.7 --bin "$STUB_VERDICT")"
assert_eq "0" "$?" "model-only review completes"
assert_eq "grok" "$(printf '%s' "$OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).runner)}catch{}})')" \
  "model-only fills the runner from the roster"
assert_eq "grok-4.7" "$(printf '%s' "$OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).model)}catch{}})')" \
  "model-only keeps the named model"
assert_eq "explicit" "$(printf '%s' "$OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).reviewer_booking.reason))}catch{}})')" \
  "model-only records reason explicit"
# 5b: only --runner — the roster completes the model
OUT="$(rv_result --runner grok --bin "$STUB_VERDICT")"
assert_eq "0" "$?" "runner-only review completes"
assert_eq "grok" "$(printf '%s' "$OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).runner)}catch{}})')" \
  "runner-only keeps the named runner"
assert_eq "grok-4.7" "$(printf '%s' "$OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).model)}catch{}})')" \
  "runner-only fills the model from the roster"
assert_eq "explicit" "$(printf '%s' "$OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).reviewer_booking.reason))}catch{}})')" \
  "runner-only records reason explicit"
# 5c: both named — the pins survive untouched
OUT="$(rv_result --runner grok --model grok-4.7 --bin "$STUB_VERDICT")"
assert_eq "0" "$?" "fully named review completes"
assert_eq "grok" "$(printf '%s' "$OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).runner)}catch{}})')" \
  "fully named keeps the named runner"
assert_eq "grok-4.7" "$(printf '%s' "$OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).model)}catch{}})')" \
  "fully named keeps the named model"
# 5d: nothing named, a booking exists — the booked seat is consumed
mk_manifest "5-none-booked" "grok" "-10"
OUT="$(rv_result --bin "$STUB_VERDICT")"
assert_eq "0" "$?" "unpinned review with a booking completes"
assert_eq "true" "$(printf '%s' "$OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).reviewer_booking.used))}catch{}})')" \
  "nothing named consumes the booking"
assert_eq "hetero-5-none-booked" "$(printf '%s' "$OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).reviewer_booking.run_id))}catch{}})')" \
  "the consumed booking names its run"
# 5e: nothing named and nothing booked — the default selection runs. A fresh runs dir
# keeps the matrix's own earlier no-commit review records from tripping the
# three-discard stop on the grok seat (seven same-diff reviews precede this call).
RV_RUNS="$TEST_TMP/review-runs-5e"; mkdir -p "$RV_RUNS"
mk_manifest "5-none-nobooking" "null" "-10"
OUT="$(rv_result --bin "$STUB_VERDICT")"
assert_eq "0" "$?" "unpinned review without a booking completes"
assert_eq "false" "$(printf '%s' "$OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).reviewer_booking.used))}catch{}})')" \
  "nothing booked is recorded as not used"
assert_eq "no_booking" "$(printf '%s' "$OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).reviewer_booking.reason))}catch{}})')" \
  "the unbooked record names no_booking"
assert_eq "grok" "$(printf '%s' "$OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).runner)}catch{}})')" \
  "the default selection still lands on the pace fixture seat"

# ── green 4: the readback counts only qualifying records ─────────────────────────
RB_RUNS="$TEST_TMP/rb-runs"; mkdir -p "$RB_RUNS"
RB_SHA="cafebabecafebabecafebabecafebabecafebabe"
mk_rb() { # <name> <engine|null> <booked-offset> <family> <impl-family>
  node -e '
const [file, runId, engine, offset, fam, implFam] = process.argv.slice(1);
const now = Math.floor(Date.now() / 1000);
const iso = (s) => new Date((now + Number(s)) * 1000).toISOString();
const booked = engine === "null"
  ? { engine: null, runner: null, model: null, endpoint: null, family: null, implementer_family: implFam, booked_at: iso(offset), reason: "pace_select_no_seat" }
  : { engine, runner: engine, model: "m", endpoint: null, family: fam, implementer_family: implFam, booked_at: iso(offset), reason: "quota_score" };
const doc = {
  schema: 1, run_id: runId, role: "implementer", runner: "codex", model: "gpt-6.3-astra",
  branch: "feat/rb", started_at: iso(-60), started_epoch: now - 60, worker_started_at: iso(-30),
  commit: process.argv[7], reviewer_booked: booked,
};
require("fs").writeFileSync(file, JSON.stringify(doc) + "\n");
' "$RB_RUNS/hetero-rb-$1.manifest.json" "hetero-rb-$1" "$2" "$3" "$4" "$5" "$RB_SHA"
}
mk_rb "good" "grok" "-30" "xai" "openai"        # same second as the launch stamp, cross-family → qualifies
mk_rb "same" "grok" "-40" "xai" "xai"           # same family → 不同家 does not count
mk_rb "none" "null" "-40" "xai" "openai"        # nothing booked → unqualified
mk_rb "late" "grok" "10" "xai" "openai"         # booked AFTER the implementer launch → unqualified
RB_OUT="$(cd "$SBX" && timeout 30 node "$REPO_ROOT/scripts/reviewer-booking-readback.js" --runs-dir "$RB_RUNS" --json)"
assert_eq "0" "$?" "readback exits 0"
assert_contains "$RB_OUT" "讀回1 件數=4 開工前訂好=2 不同家=2 提交=$(git -C "$SBX" rev-parse --short=12 HEAD)" \
  "the readback line counts records, bookings and cross-family seats"
RB_JSON="$(printf '%s' "$RB_OUT" | sed -n '2p')"
assert_contains "$RB_JSON" '"run_id":"hetero-rb-late","ok":false,"reasons":["booked_after_start"]' \
  "the booked-after-start record is listed unqualified"
assert_contains "$RB_JSON" '"run_id":"hetero-rb-none","ok":false,"reasons":["no_booking"]' \
  "the unbooked record is listed unqualified"
assert_contains "$RB_JSON" '"run_id":"hetero-rb-same","ok":true' \
  "the same-family booking still counts as booked before start (family judged separately)"
assert_contains "$(cd "$SBX" && timeout 30 node "$REPO_ROOT/scripts/reviewer-booking-readback.js" --runs-dir "$RB_RUNS" --json --since 2100-01-01T00:00:00Z)" \
  "讀回1 件數=0" "--since past the end of time examines nothing"

finalize_test
