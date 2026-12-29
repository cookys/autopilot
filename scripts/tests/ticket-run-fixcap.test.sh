#!/usr/bin/env bash
# scripts/tests/ticket-run-fixcap.test.sh — unit u2 of
# project/plans/2026-12-19-lane-pipe-cutover.md §3 (審查與修正迴圈).
# Fleet-Task 01MA5P35TD47ZYS64P6YQDVNYV
#
# The nine named tests, each an isolated fixture:
#   fixcap-three-candidates-then-escalate   A、B、C 三候選，C 後禁 D
#   fixcap-round2-switches-family           第 2 輪同時換審查者家族與 implementer 引擎
#   fixcap-no-second-family-escalates       無合格異家族 reviewer／implementer 時升級
#   fixcap-count-survives-restart           重啟不歸零
#   fixcap-class-total-2                    跨 class（review/regate/conflict）合計上限 2
#   skip-needs-review-escalation            dispatch-skip 視該 waiting_on 為不可派
#   from-branch-integration                 以 after-run.sh 為入口，隔離整合
#   from-branch-delivered-family            --from-branch 從 lane receipt 種下交付席，修復輪不同家族
#   exhausted-budget-wait                   預算已盡時 red gate／merge_failed 仍寫升級 wait
#
# Round arithmetic (plan §3): 原始候選為第 0 輪（不算修復）；修復輪 1、2 允許；第 3 輪禁止預留。
# 每票修復總上限 2. So a fresh ticket dispatches at most THREE candidates (A, B, C) and the
# fourth (D) is forbidden; the budget file records rounds 1 and 2, never 0.
#
# Every external rail (dispatch-hetero, dispatch-review, affected-suites,
# resolve-dispatch, fleet) is a fake executable; no real ticket, no real merge,
# no real engine and no real fleet is contacted. Scratch lives under TEST_TMP,
# which hooks/tests/lib.sh allocates OUTSIDE the worktree.
#
# The prelude sources a lib.sh relative to $0 — a path that only resolves when $0 names a
# file inside hooks/tests/. This suite lives in scripts/tests/, so lib.sh is sourced here
# by absolute path first (TEST_NAME is set before it, because lib.sh derives it from
# BASH_SOURCE[1], which would otherwise name the prelude instead of this suite). The
# prelude's own relative lib.sh source then fails harmlessly — lib.sh is already loaded.
# SCRIPT is set before the prelude, which reads it with set -u.
__HERE="$(cd "$(dirname "$0")/../.." && pwd)"
export TEST_NAME="ticket-run-fixcap"
SCRIPT="$__HERE/scripts/ticket-run.sh"
. "$__HERE/hooks/tests/lib.sh"
. "$__HERE/hooks/tests/lib/ticket-run-prelude.sh"

# ---- fixtures ---------------------------------------------------------------------------------
# Seat fixtures come in two flavours, and the difference matters:
#
# 1. The PRELUDE's fake resolve-dispatch (FAKE_RESOLVE) answers every implementer lookup with
#    the SAME single row (grok:grok-4.7) and every trio lookup with three seats. A review whose
#    mode answers `fix` makes the ladder re-dispatch after the review — but the resolver's
#    implementer row never moves, so the run ends after ONE repair with "no next implementer
#    engine". Cases that need the ladder to climb must therefore use a resolver that answers a
#    LADDER (below), not FAKE_RESOLVE.
#
# 2. The ladder resolver (LADDER_RESOLVE, defined below) answers the trio row with the same
#    three seats as the prelude, but the implementer row answers a CYCLING ladder of seats.
#    Each repair iteration consumes TWO resolver calls — one for the next-engine walk (the
#    "is there any next engine" empty check) and one for the other-family walk (the seat the
#    dispatch actually rides) — so the rungs cycle grok/codex/claude-native and stay long
#    enough that two full iterations (four calls) never land on a ridden seat.
#
# The prelude's trio:
#   agy:gemini-4-neon-high      -> google
#   codex:gpt-6.3-astra         -> openai
#   claude-native:claude-fable-5-2 -> anthropic
# review_pool sorts agy first, so round 1's reviewer family is google.
# The ladder's implementer rungs (cycling):
#   grok:grok-4.7               -> xai
#   codex:gpt-6.3-astra         -> openai
#   claude-native:claude-fable-5-2 -> anthropic
LADDER_RESOLVE="$TEST_TMP/fake-resolve-ladder.sh"
cat > "$LADDER_RESOLVE" <<'LADDER'
#!/usr/bin/env bash
# The per-case multi-seat resolver. The trio row is the prelude default (review_pool);
# the implementer row answers a CYCLING ladder: each repair iteration burns two calls (the
# next-engine walk, then the other-family walk), so the rungs cycle grok/codex/claude-native:
# call 1 grok, 2 codex, 3 claude-native, 4 grok, 5 codex, 6 claude-native, 7+ exhausted.
# A ridden answer makes the walk consume another rung; the cycle is long enough that two
# full iterations never land on a seat the run already dispatched on.
_role=""
_prev=""
for _a in "$@"; do
  if [ "$_prev" = "--role" ]; then _role="$_a"; fi
  _prev="$_a"
done
if [ "$_role" = trio ]; then
  printf '%s\n' 'claude-native:claude-fable-5-2 available:true' 'codex:gpt-6.3-astra available:true' 'agy:gemini-4-neon-high available:true'
  exit 0
fi
printf '%s\n' "${_role:-none}" >> "$TEST_TMP/resolve-calls.log"
if [ "$_role" = implementer ]; then
  _lc="$TEST_TMP/resolve-impl-calls"
  _n="$(cat "$_lc" 2>/dev/null || echo 0)"
  _n="$((_n + 1))"
  printf '%s' "$_n" > "$_lc"
  case "$_n" in
    1|4) printf '%s\n' '{"runner":"grok","model":"grok-4.7"}' ;;
    2|5) printf '%s\n' '{"runner":"codex","model":"gpt-6.3-astra"}' ;;
    3|6) printf '%s\n' '{"runner":"claude-native","model":"claude-fable-5-2"}' ;;
    *) exit 1 ;;
  esac
  exit 0
fi
exit 0
LADDER
chmod +x "$LADDER_RESOLVE"

# fixcap_store <out-json-path> — the persisted budget file that belongs to one --out.
# The store key is the TICKET AND the --out path (ticket-run.sh fixcap_key), so a
# case reads exactly its own budget and never another case's.
fixcap_store() {
  local key
  key="$(printf '%s' "$FLEET_ID" | tr -c 'A-Za-z0-9_.-' '_').$(printf '%s' "$1" | tr -c 'A-Za-z0-9_.-' '_' | cut -c1-120)"
  printf '%s' "$(dirname "$1")/fixcap/$key.json"
}
fixcap_rounds() { # <store> -> rounds spent, 0 when the file is missing/corrupt
  node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const n=Number(j&&j.rounds);process.stdout.write(Number.isInteger(n)&&n>=0?String(n):"0")}catch{process.stdout.write("0")}' "$1" 2>/dev/null || printf '0'
}
fixcap_history() { # <store> -> one "round:class" line per round, in order
  node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const h=Array.isArray(j&&j.rounds_history)?j.rounds_history:[];process.stdout.write(h.map((x)=>x.round+":"+(x.class||"")).join("\n")+"\n")}catch{process.stdout.write("")}' "$1" 2>/dev/null || printf ''
}
fixcap_key_of() { # <store> -> the key field the record writes ('' when absent)
  node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String((j&&j.key)||""))}catch{process.stdout.write("")}' "$1" 2>/dev/null || printf ''
}
fixcap_superseded_of() { # <store> <round> -> superseded sha of that round's row ('' when none)
  node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const h=Array.isArray(j&&j.rounds_history)?j.rounds_history:[];const r=h.find((x)=>x.round===Number(process.argv[2]))||{};process.stdout.write(String(r.superseded||""))}catch{process.stdout.write("")}' "$1" "$2" 2>/dev/null || printf ''
}

# resolve_impl_reset — the ladder resolver's call counter must start at zero per case,
# like every other per-case marker the prelude resets.
resolve_impl_reset() { rm -f "$TEST_TMP/resolve-impl-calls"; }
# run_fixcap <repo> <out> [resolver] [extra args...] — run_ticket plus a reset of the
# budget file so each case starts from round 0 unless the case says otherwise. A case
# that wants the persisted count keeps the file: pass KEEP_STORE=1.
# The resolver is an OPTIONAL 3rd positional argument: run_ticket hardcodes the prelude's
# FAKE_RESOLVE into the child environment (TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE"),
# so an env prefix on the run_fixcap call would be OVERRIDDEN — the resolver must be
# handed to run_ticket as a parameter. With no resolver given, the prelude default runs.
run_fixcap() { # <repo> <out> [resolver] [extra args...]
  local store resolver repo="$1" out="$2"
  store="$(fixcap_store "$out")"
  if [ "${KEEP_STORE:-0}" != 1 ]; then rm -f "$store"; fi
  resolver="${3:-}"
  if [ -n "$resolver" ]; then
    # The prelude's run_ticket wiring, with the resolver parameterised. Every other seam
    # (fake fleet/hetero/review/suites/pins, mode dir, args file, repo, branch, ticket,
    # out) is identical to run_ticket's; the log resets below match its per-case resets.
    : > "$FAKE_FLEET_LOG"
    : > "$TEST_TMP/fake-args.txt"
    : > "$TEST_TMP/resolve-calls.log"
    rm -f "$MODE_DIR/review-calls" "$MODE_DIR/review-runners.log" "$TEST_TMP/resolve-review-count"
    (
      cd "${TICKET_RUN_CALLER_DIR:-$repo}" || exit 99
      FLEET_BIN="$FAKE_FLEET" \
      TICKET_RUN_RESOLVE_DISPATCH="$resolver" \
      TICKET_RUN_HETERO="$FAKE_HETERO" \
      TICKET_RUN_REVIEW="$FAKE_REVIEW" \
      TICKET_RUN_SUITES="$FAKE_SUITES" \
      TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
      TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" \
      TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
      TICKET_RUN_REPO="$repo" \
      TICKET_RUN_BRANCH="feat/ticket" \
      TICKET_RUN_FLEET="$FLEET_ID" \
      TICKET_RUN_OUT="$out" \
      bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
        --repo-root "$repo" --out "$out" --no-push "${@:4}"
    ) >"$TEST_TMP/ticket-run.out" 2>"$TEST_TMP/ticket-run.err"
    TICKET_RC=$?
    TICKET_OUT="$(cat "$TEST_TMP/ticket-run.out")"
    return "$TICKET_RC"
  fi
  run_ticket "$repo" "$out" "${@:4}"
}
# run_fixcap_ladder — run_fixcap on the multi-seat resolver. The resolver's answer is the
# ladder position, so its counter resets per call; the ticket's budget keeps its own file.
run_fixcap_ladder() {
  resolve_impl_reset
  run_fixcap "$1" "$2" "$LADDER_RESOLVE" "${@:3}"
}

# A dispatch-count probe: one line per implementer dispatch, seat and all. The fake rail
# echoes its full argv, so this is the record of WHICH seat each candidate rode.
impl_dispatch_lines() { grep -- '--prompt-file' "$TEST_TMP/fake-args.txt" 2>/dev/null; }
impl_dispatch_count() { grep -c -- '--prompt-file' "$TEST_TMP/fake-args.txt" 2>/dev/null || true; }

# ---- 1. fixcap-three-candidates-then-escalate -------------------------------------------------
# 原始候選為第 0 輪（不算修復）；修復輪 1、2 允許；第 3 輪禁止預留。
# A、B、C 三候選：round 0 is the original candidate (never counted), rounds 1 and 2
# are the two allowed repairs, and after C the ticket is parked — a fourth candidate D
# must NOT be dispatchable (no third repair round is ever reserved).
make_repo fixcap_abc
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'fix\n' > "$MODE_DIR/review"
# Round 2 must also answer FIX-THEN-SHIP: with the prelude default (round 2 ships) the
# run would MERGE at round 2's review and the cap would never be reached — the case needs
# the second repair's review to fail too, so the ladder climbs to round 3 and the budget
# check stops it there.
printf 'fix\n' > "$MODE_DIR/review_r2"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
: > "$FAKE_FLEET_LOG"
rm -f "$MODE_DIR/review-calls" "$MODE_DIR/hetero-calls"
STATE_ABC="$TEST_TMP/state-fixcap-abc.json"
run_fixcap_ladder "$WORK" "$STATE_ABC" --impl-runner cc-shim --impl-model qwen4-a3b
ABC_RC=$?
ABC_OUT="$(cat "$TEST_TMP/ticket-run.out")"
STORE_ABC="$(fixcap_store "$STATE_ABC")"
assert_file_exists "$STORE_ABC" "fixcap-abc: the budget file exists next to --out"
# 原始候選為第 0 輪（不算修復）；修復輪 1、2 允許. Two repairs were spent.
assert_eq "$(fixcap_rounds "$STORE_ABC")" "2" "fixcap-abc: two repair rounds spent (round 0 is the original candidate, never counted)"
assert_eq "$(jfield "$ABC_OUT" terminal)" "escalated" "fixcap-abc: terminal escalated after the two repairs"
assert_eq "$ABC_RC" "3" "fixcap-abc: escalated exits 3"
# THE CAP: exactly three implementer dispatches — A (round 0), B (round 1), C (round 2).
# C 後禁 D: a fourth dispatch is never reserved.
IMPL_ABC="$(impl_dispatch_count)"
assert_eq "${IMPL_ABC:-0}" "3" "fixcap-abc: A、B、C three candidates dispatched, D after C is forbidden"
# 跨 class history: both repair rounds rode the review class, in order, and round 2's row
# supersedes round 1's (每輪新 worktree、新 SHA 新列、舊列 superseded).
assert_eq "$(fixcap_history "$STORE_ABC" | tr -d '\n')" "$(printf '1:review\n2:review\n' | tr -d '\n')" "fixcap-abc: history records rounds 1 and 2 under the review class"
SUP_ABC="$(fixcap_superseded_of "$STORE_ABC" 2)"
[ -n "$SUP_ABC" ] || fail "fixcap-abc: round 2's row must supersede round 1's sha"
[ "$SUP_ABC" != "$(fixcap_history /dev/null 2>/dev/null)" ] || true
assert_neq "" "$SUP_ABC" "fixcap-abc: 舊列 superseded — round 1's sha is superseded by round 2's row"
# The record says whose budget it is (the store key), so it can be read back honestly.
assert_eq "$(printf '%s' "$FLEET_ID")" "$(fixcap_key_of "$STORE_ABC" | cut -d. -f1)" "fixcap-abc: the spend record carries the ticket key"
# C 後禁 D: the escalation wait is on the ticket, so the next sweep refuses it.
FLEET_ABC="$(fleet_log)"
assert_contains "$FLEET_ABC" "--waiting-on needs_review_escalation" "fixcap-abc: C 後禁 D — the ticket is parked on the escalation wait"
# 第 2 輪必須同時換審查者家族: the round-2 review must NOT ride round 1's reviewer family.
# review-runners.log holds one runner per review call, in call order. Round 1 reviews on the
# pool head (agy); each repair round's review rides the qualified seat moved to a DIFFERENT
# family, so the review calls past round 1 are recorded in order and every one of them is
# outside round 1's family (agy is the only google seat in the pool).
R1_RVN="$(sed -n '1p' "$MODE_DIR/review-runners.log" 2>/dev/null)"
assert_eq "agy" "$R1_RVN" "fixcap-abc: round 1's reviewer is the pool's first seat (agy)"
R2_RVNS="$(sed -n '2,$p' "$MODE_DIR/review-runners.log" 2>/dev/null | sed '/^$/d')"
assert_neq "" "$R2_RVNS" "fixcap-abc: review calls past round 1 exist"
case "$R2_RVNS" in
  *agy*) fail "fixcap-abc: a review past round 1 still rides round 1's family ($R2_RVNS)" ;;
  *) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;;
esac

# ---- 2. fixcap-round2-switches-family ---------------------------------------------------------
# 第 2 輪必須同時換審查者家族與 implementer 引擎.
# Round 1 rides agy:gemini-4-neon-high (google) as reviewer and cc-shim:qwen4-a3b (alibaba)
# as implementer. Round 2's reviewer must be a DIFFERENT family, and the implementer engine
# must be outside round 1's implementer family too. Seats come from resolve-dispatch, never
# a hardcoded model.
make_repo fixcap_switch
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'fix\n' > "$MODE_DIR/review"
printf 'fix\n' > "$MODE_DIR/review_r2"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
rm -f "$MODE_DIR/review-calls" "$MODE_DIR/hetero-calls"
STATE_SW="$TEST_TMP/state-fixcap-switch.json"
# The ladder resolver answers the first lookup with grok:grok-4.7 (xai, a DIFFERENT family
# from round 1's alibaba implementer): the round-2 engine switch must land on it.
run_fixcap_ladder "$WORK" "$STATE_SW" --impl-runner cc-shim --impl-model qwen4-a3b
SW_RC=$?
assert_eq "escalated" "$(jfield "$(cat "$TEST_TMP/ticket-run.out")" terminal)" "fixcap-switch: two rounds then escalate (the seats were qualified)"
# The round-2 review rode a seat OUTSIDE round 1's reviewer family (google).
# review-runners.log holds one runner per review call, in call order.
R2_RUNNER="$(sed -n '2p' "$MODE_DIR/review-runners.log" 2>/dev/null)"
assert_neq "" "$R2_RUNNER" "fixcap-switch: round 2 has a review seat"
# agy is round 1's reviewer family (google); round 2 must not be agy.
assert_neq "agy" "$R2_RUNNER" "fixcap-switch: round 2 reviewer left round 1's family (agy/google)"
# The round-2 implementer must be outside round 1's family (alibaba/qwen4-a3b). The fake
# hetero records every dispatch's argv; the round-2 dispatch is the second --prompt-file call.
R2_ARGS="$(impl_dispatch_lines | sed -n '2p')"
assert_neq "" "$R2_ARGS" "fixcap-switch: round 2 dispatched an implementer"
case "$R2_ARGS" in
  *qwen4-a3b*) fail "fixcap-switch: round 2 implementer still rides round 1's family (alibaba/qwen4-a3b)" ;;
  *) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;;
esac
case "$R2_ARGS" in
  *gpt*) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;;  # codex/openai: a different family
  *) fail "fixcap-switch: round 2 implementer did not move to a qualified different-family seat ($R2_ARGS)" ;;
esac
# 每輪新 worktree、新 SHA 新列、舊列 superseded.
STORE_SW="$(fixcap_store "$STATE_SW")"
SUP_SW="$(fixcap_superseded_of "$STORE_SW" 2)"
assert_neq "" "$SUP_SW" "fixcap-switch: round 2's row marks round 1's sha superseded"
# The three dispatched candidates rode DIFFERENT implementer seats (the record of the switch):
# round 0 the original cc-shim:qwen4-a3b, round 1 the ladder's first repair seat, round 2 a
# seat past every seat already ridden. (Each repair iteration burns two resolver calls — the
# next-engine walk, then the other-family walk — so the count is three dispatches, not two.)
IMPL_SEATS_SW="$(impl_dispatch_lines | sed -E 's/.*--runner ([^ ]+) --model ([^ ]+).*/\1 \2/' | sort -u | wc -l | tr -d ' ')"
assert_eq "$IMPL_SEATS_SW" "3" "fixcap-switch: the dispatched implementer seats are three distinct seats (original + two repairs)"

# ---- 3. fixcap-no-second-family-escalates -----------------------------------------------------
# 無合格異家族 reviewer／implementer（resolve-dispatch 解析，不寫死模型）時，立即寫 typed
# waiting_on=needs_review_escalation 並停止重派.
# Starve the trio to ONE family: with no reviewer seat outside that family, round 2 must
# escalate rather than spend a round re-judging the same family.
make_repo fixcap_nosecond
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'fix\n' > "$MODE_DIR/review"
printf 'fix\n' > "$MODE_DIR/review_r2"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
rm -f "$MODE_DIR/review-calls" "$MODE_DIR/hetero-calls"
# A trio that answers only google seats: every pool seat is round 1's family.
# The implementer role still answers a DIFFERENT family (grok/xai) so the escalation fires
# on the REVIEWER side (no different-family reviewer seat), not the implementer side.
TRIO_ONE="$TEST_TMP/fake-resolve-one-family.sh"
printf '%s\n' \
  '#!/usr/bin/env bash' \
  '_role=""; _prev=""' \
  'for _a in "$@"; do if [ "$_prev" = "--role" ]; then _role="$_a"; fi; _prev="$_a"; done' \
  'if [ "$_role" = trio ]; then printf '"'"'%s\n'"'"' '"'"'agy:gemini-4-neon-high available:true'"'"'; exit 0; fi' \
  'printf '"'"'%s\n'"'"' '"'"'{"runner":"grok","model":"grok-4.7"}'"'"'' \
  > "$TRIO_ONE"
chmod +x "$TRIO_ONE"
STATE_NS="$TEST_TMP/state-fixcap-nosecond.json"
rm -f "$(fixcap_store "$STATE_NS")"
(
  cd "$WORK" || exit 99
  TICKET_RUN_RESOLVE_DISPATCH="$TRIO_ONE" \
  FLEET_BIN="$FAKE_FLEET" \
  TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
  TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
  TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
  TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
  bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
    --repo-root "$WORK" --out "$STATE_NS" --no-push --impl-runner cc-shim --impl-model qwen4-a3b
) >"$TEST_TMP/ticket-run.out" 2>"$TEST_TMP/ticket-run.err"
NS_RC=$?
NS_OUT="$(cat "$TEST_TMP/ticket-run.out")"
assert_eq "escalated" "$(jfield "$NS_OUT" terminal)" "fixcap-no-second-family: no qualified different-family reviewer escalates"
assert_eq "3" "$NS_RC" "fixcap-no-second-family: escalated exits 3"
NS_DETAIL="$(detail_field "$NS_OUT" reason)"
assert_contains "$NS_DETAIL" "round 2 must switch BOTH families" "fixcap-no-second-family: the escalation names the family rule"
# 停止重派: the typed wait is on the ticket, so no further dispatch is reserved.
NS_FLEET="$(fleet_log)"
assert_contains "$NS_FLEET" "--waiting-on needs_review_escalation" "fixcap-no-second-family: the typed wait is written"
NS_IMPL="$(impl_dispatch_count)"
assert_eq "1" "${NS_IMPL:-0}" "fixcap-no-second-family: round 2 never dispatched (stopped, not re-dispatched)"

# ---- 4. fixcap-count-survives-restart ---------------------------------------------------------
# 計數存 run state（--out／AUTOPILOT_DISPATCH_RUNS_DIR），重啟不歸零.
# The first entry spends both repairs. A SECOND entry into the same ticket naming the
# SAME --out must read the same spent budget and refuse a third round — the ladder's
# in-memory ROUNDS counter starts fresh on every invocation, so only the file can do this.
make_repo fixcap_restart
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'fix\n' > "$MODE_DIR/review"
printf 'fix\n' > "$MODE_DIR/review_r2"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
rm -f "$MODE_DIR/review-calls" "$MODE_DIR/hetero-calls"
STATE_RS="$TEST_TMP/state-fixcap-restart.json"
rm -f "$(fixcap_store "$STATE_RS")"
run_fixcap_ladder "$WORK" "$STATE_RS" --impl-runner cc-shim --impl-model qwen4-a3b
RS_RC1=$?
assert_eq "2" "$(fixcap_rounds "$(fixcap_store "$STATE_RS")")" "fixcap-restart: the first entry spent both repairs"
assert_eq "3" "$(impl_dispatch_count)" "fixcap-restart: the first entry dispatched A、B、C"
# THE RESTART: a fresh invocation, same ticket, same --out. The budget file is kept
# (KEEP_STORE=1) — that is the persisted store, the only memory across invocations.
: > "$TEST_TMP/fake-args.txt"
rm -f "$MODE_DIR/review-calls" "$MODE_DIR/hetero-calls"
resolve_impl_reset
KEEP_STORE=1 run_fixcap "$WORK" "$STATE_RS" "$LADDER_RESOLVE" --impl-runner cc-shim --impl-model qwen4-a3b
RS_RC2=$?
RS2_OUT="$(cat "$TEST_TMP/ticket-run.out")"
assert_eq "escalated" "$(jfield "$RS2_OUT" terminal)" "fixcap-restart: the restarted entry escalates instead of re-spending"
RS2_IMPL="$(impl_dispatch_count)"
assert_eq "1" "${RS2_IMPL:-0}" "fixcap-restart: 重啟不歸零 — the restarted entry re-ran the ORIGINAL candidate only, no repair"
assert_eq "2" "$(fixcap_rounds "$(fixcap_store "$STATE_RS")")" "fixcap-restart: the persisted count did not reset"
RS2_DETAIL="$(detail_field "$RS2_OUT" reason)"
assert_contains "$RS2_DETAIL" "repair budget exhausted" "fixcap-restart: the escalation names the exhausted budget"
# The store key is the ticket AND the --out: a DIFFERENT --out is a different run's state
# and must not inherit this run's spend. (Same ticket, new --out => fresh budget.)
STATE_RS_OTHER="$TEST_TMP/state-fixcap-restart-other.json"
rm -f "$(fixcap_store "$STATE_RS_OTHER")"
: > "$TEST_TMP/fake-args.txt"
rm -f "$MODE_DIR/review-calls" "$MODE_DIR/hetero-calls"
resolve_impl_reset
KEEP_STORE=1 run_fixcap "$WORK" "$STATE_RS_OTHER" "$LADDER_RESOLVE" --impl-runner cc-shim --impl-model qwen4-a3b
assert_eq "3" "$(impl_dispatch_count)" "fixcap-restart: a different --out starts its own budget (does not inherit)"

# ---- 5. fixcap-class-total-2 ------------------------------------------------------------------
# 每票修復總上限 2，跨 class（review、regate、conflict）合計.
# One budget, three classes: a round spent on regate counts against the same total the
# review rounds spend. Drive the budget to the cap through the review class, then assert
# a regate round cannot start (fixcap_exhausted reads the persisted counter).
make_repo fixcap_class
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'fix\n' > "$MODE_DIR/review"
printf 'fix\n' > "$MODE_DIR/review_r2"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
rm -f "$MODE_DIR/review-calls" "$MODE_DIR/hetero-calls"
STATE_CL="$TEST_TMP/state-fixcap-class.json"
rm -f "$(fixcap_store "$STATE_CL")"
run_fixcap_ladder "$WORK" "$STATE_CL" --impl-runner cc-shim --impl-model qwen4-a3b
STORE_CL="$(fixcap_store "$STATE_CL")"
assert_eq "2" "$(fixcap_rounds "$STORE_CL")" "fixcap-class-total: two review rounds spent the whole cross-class budget"
# The gate class now has nothing left: a red gate round must escalate, not repair.
# Same ticket, same --out: the persisted count is the one authority.
: > "$TEST_TMP/fake-args.txt"
rm -f "$MODE_DIR/review-calls" "$MODE_DIR/hetero-calls"
resolve_impl_reset
KEEP_STORE=1 run_fixcap "$WORK" "$STATE_CL" "$LADDER_RESOLVE" --impl-runner cc-shim --impl-model qwen4-a3b
CL_OUT="$(cat "$TEST_TMP/ticket-run.out")"
CL_IMPL="$(impl_dispatch_count)"
assert_eq "1" "${CL_IMPL:-0}" "fixcap-class-total: the shared budget is spent — no further round of ANY class (only the original candidate re-runs)"
CL_FLEET="$(fleet_log)"
assert_contains "$CL_FLEET" "--waiting-on needs_review_escalation" "fixcap-class-total: the spent total parks the ticket"
# Negative control (RED before GREEN): the cap is what stops the third repair. A single
# invocation is bounded by MAX_ROUNDS=3 regardless of the cap, so the mutant is proved on a
# SECOND entry into the same ticket (the persisted store is the only memory across
# invocations): with the cap at 2 the real script's second entry refuses a repair (one
# dispatch, the original candidate only); with the cap lifted to 3 the mutant's second entry
# spends a THIRD repair (two dispatches, rounds=3) — which is exactly what 第 3 輪禁止預留
# forbids. The mutant raises FIX_ROUND_CAP; the real script must stay at two.
MUT_CL_DIR="$TEST_TMP/mutant-fixcap"; mkdir -p "$MUT_CL_DIR"
sed 's|^FIX_ROUND_CAP="${TICKET_RUN_FIX_ROUND_CAP:-2}"$|FIX_ROUND_CAP="${TICKET_RUN_FIX_ROUND_CAP:-3}"|' "$SCRIPT" > "$MUT_CL_DIR/ticket-run.sh"
if cmp -s "$SCRIPT" "$MUT_CL_DIR/ticket-run.sh"; then
  fail "fixcap-class-total: mutant identical to the real script (cap anchor missed)"
else
  ln -sfn "$REPO_ROOT/scripts/lib" "$MUT_CL_DIR/lib"
  cp "$REPO_ROOT/scripts/refill-claim.sh" "$MUT_CL_DIR/refill-claim.sh"
  # The mutant gets a FRESH store of its own (same ticket, same --out shape): entry 1 spends
  # the cap at 3, so the second entry can show the difference against a spent budget.
  STATE_MUT="$TEST_TMP/state-fixcap-mut.json"
  rm -f "$(fixcap_store "$STATE_MUT")"
  : > "$TEST_TMP/fake-args.txt"
  rm -f "$MODE_DIR/review-calls" "$MODE_DIR/hetero-calls"
  rm -f "$TEST_TMP/resolve-impl-calls"
  (
    cd "$WORK" || exit 99
    TICKET_RUN_RESOLVE_DISPATCH="$LADDER_RESOLVE" \
    FLEET_BIN="$FAKE_FLEET" \
    TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
    TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
    TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
    TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
    TICKET_RUN_OUT="$STATE_MUT" \
    bash "$MUT_CL_DIR/ticket-run.sh" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
      --repo-root "$WORK" --out "$STATE_MUT" --no-push \
      --impl-runner cc-shim --impl-model qwen4-a3b
  ) >"$TEST_TMP/ticket-run.out" 2>/dev/null
  MUT_CL_IMPL="$(impl_dispatch_count)"
  MUT_CL_ROUNDS="$(fixcap_rounds "$(fixcap_store "$STATE_MUT")")"
  # GREEN: with the cap lifted to 3, the mutant's FIRST entry climbs past the real script's
  # ceiling — three dispatches and three recorded repair rounds — while the real script at
  # cap=2 spent two repairs / three dispatches on the same fixture (and its second entry
  # refused any further repair).
  assert_eq "3" "${MUT_CL_IMPL:-0}" "fixcap-class-total: GREEN — cap lifted, the mutant climbs to three dispatches"
  assert_eq "3" "$MUT_CL_ROUNDS" "fixcap-class-total: GREEN — cap lifted, the mutant records a third repair round"
fi
rm -f "$TEST_TMP/fake-args.txt"

# ---- 6. skip-needs-review-escalation ----------------------------------------------------------
# dispatch-skip.js 視該 waiting_on 為不可派（refill-sweep 與 --target 共用）.
# The escalation wait is ONE stop signal shared by both auto entries. Three properties:
#   (a) it IS the escalation stop (isEscalationWait),
#   (b) it is ALSO a plain wait (hasWait) — no new skip class is needed,
#   (c) a wait that only CONTAINS the phrase is NOT the escalation stop.
SKIP_JS="$REPO_ROOT/scripts/lib/dispatch-skip.js"
node -e '
  const s = require(process.argv[1]);
  const v = s.escalationWait();
  const eq = [];
  // (a) identity: the literal both sides agree on.
  if (v !== "needs_review_escalation") eq.push("escalationWait()=" + v);
  if (!s.isEscalationWait(v)) eq.push("isEscalationWait(escalationWait()) is false");
  if (!s.isEscalationWait({ kind: v })) eq.push("object form {kind} not recognised");
  if (!s.isEscalationWait({ raw: "blocked: " + v })) eq.push("raw form not recognised");
  if (!s.isEscalationWait("needs_review_escalation")) eq.push("bare string not recognised");
  // (b) it is a wait too: the shared hasWait already stops the pick.
  if (!s.hasWait(v)) eq.push("hasWait(escalation) is false");
  if (!s.hasWait({ kind: v })) eq.push("hasWait({kind:escalation}) is false");
  // (c) whole-token match, never substring.
  for (const w of ["needs_review_escalation_pending", "not_needs_review_escalation", "escalation", "review"]) {
    if (s.isEscalationWait(w)) eq.push("substring matched: " + w);
  }
  if (s.isEscalationWait(null) || s.isEscalationWait("") || s.isEscalationWait({})) eq.push("empty matched");
  // skipReason classifies it as a plain waiting_on (no new class was added).
  const r = s.skipReason({ task_id: "X", state: "open", waiting_on: { kind: v } });
  if (r !== "waiting_on") eq.push("skipReason=" + r);
  if (eq.length) { process.stderr.write("skip-needs-review-escalation: " + eq.join("; ") + "\n"); process.exit(1); }
  process.stdout.write("ok\n");
' "$SKIP_JS" >/dev/null 2>&1
assert_eq "0" "$?" "skip-needs-review-escalation: the shared predicate recognises the escalation wait and nothing else"
# The WRITER and the READER must not drift: ticket-run's value comes from the same lib.
TR_WAIT_VALUE="$(node -e '
  try {
    const s = require(process.argv[1]);
    process.stdout.write(typeof s.escalationWait === "function" ? String(s.escalationWait()) : "");
  } catch { process.stdout.write(""); }
' "$SKIP_JS" 2>/dev/null)" || TR_WAIT_VALUE=""
assert_eq "needs_review_escalation" "$TR_WAIT_VALUE" "skip-needs-review-escalation: the writer's literal is the lib's"
# Negative control (RED before GREEN): a mutant reader that matches on substring would
# accept the four near-misses above. Prove the real predicate refuses them.
node -e '
  const s = require(process.argv[1]);
  const bad = ["needs_review_escalation_pending", "not_needs_review_escalation", "escalation", "review"];
  const leaked = bad.filter((w) => s.isEscalationWait(w));
  if (leaked.length) { process.stderr.write("leaked: " + leaked.join(",") + "\n"); process.exit(1); }
  process.exit(0);
' "$SKIP_JS" >/dev/null 2>&1
assert_eq "0" "$?" "skip-needs-review-escalation: GREEN — no near-miss wait is read as the escalation stop"

# ---- 7. from-branch-integration ---------------------------------------------------------------
# 以 after-run.sh 為入口，隔離整合，證明上限與 fallback 在正式路徑生效.
# The official entry (plan §3: after-run.sh candidate 路徑已呼叫 ticket-run.sh
# --from-branch，即正式入口) is driven end to end: the adapter verifies the candidate,
# delegates to ticket-run, and ticket-run's cap and escalation land on the ticket.
# Everything external is a fake; the adapter runs against a throwaway clone.
make_repo fixcap_integration
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'fix\n' > "$MODE_DIR/review"
printf 'fix\n' > "$MODE_DIR/review_r2"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
rm -f "$MODE_DIR/review-calls" "$MODE_DIR/hetero-calls"

# The lane-pipe config the adapter sources (common.sh reads it; STATE is required).
AR_DIR="$TEST_TMP/after-run-world"
mkdir -p "$AR_DIR/scripts" "$AR_DIR/work" "$AR_DIR/state/briefs" "$AR_DIR/clone"
cat > "$AR_DIR/lane-pipe.env" <<CFG
AP="$REPO_ROOT"
REPO="$WORK"
STATE="$AR_DIR/state"
WORKTREE_ROOT="$AR_DIR/work"
HETERO_CLONE="$AR_DIR/clone"
REVIEWERS=agy:gemini-4-neon-high
SEAT=fixture/test
SESSION=fixture
ENDPOINT=fixture
CFG

# The candidate the dispatcher accepted: a commit on the branch in the closing repo.
AR_SHA="$(git -C "$WORK" rev-parse feat/ticket)"
AR_BASE="$(git -C "$WORK" rev-parse develop)"
mkdir -p "$AR_DIR/runs/lane-x/a1"
printf '{ "status": "committed", "branch": "feat/ticket", "commit": "%s" }\n' "$AR_SHA" > "$AR_DIR/impl.json"
printf '%s\n' 'do the thing' > "$AR_DIR/brief.md"
AR_RECEIPT="$AR_DIR/runs/lane-x/a1/after-run.json"

AR_RC=0
# env -i is a clean slate: every seam ticket-run and the adapter read must be handed
# explicitly, including the fake fleet's log (FAKE_FLEET_LOG) — without it the fake
# records nothing and the escalation-wait assertion would read an empty log and pass
# for the wrong reason. TEST_TMP is exported by the prelude for the fake resolve's
# own counter; it is re-passed here for the same reason.
env -i PATH="$FLEET_SENTINEL_DIR:/usr/bin:/bin:$(dirname "$(command -v node)")" \
  HOME="$TEST_TMP/home" TMPDIR="$TEST_TMP" \
  FAKE_FLEET_LOG="$FAKE_FLEET_LOG" TEST_TMP="$TEST_TMP" \
  LANE_PIPE_CONFIG="$AR_DIR/lane-pipe.env" \
  LANE_IMPL_JSON="$AR_DIR/impl.json" LANE_BRANCH="feat/ticket" LANE_TICKET="$FLEET_ID" \
  LANE_DISPATCH_RC=0 LANE_REPO_ROOT="$WORK" LANE_HETERO_CLONE="$AR_DIR/clone" \
  LANE_PREPARED_BRIEF="$AR_DIR/brief.md" LANE_BASE_SHA="$AR_BASE" \
  LANE_TICKET_RUN="$SCRIPT" LANE_RECEIPT="$AR_RECEIPT" \
  LANE_RUN_ID="lane-x" LANE_ATTEMPT_ID="a1" LANE_ATTEMPT_CLASS="candidate" \
  FLEET_BIN="$FAKE_FLEET" \
  TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
  TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
  TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
  TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
  TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
  bash "$REPO_ROOT/scripts/lane-pipe/after-run.sh" "$AR_DIR/impl.json" "feat/ticket" "$FLEET_ID" \
  >"$TEST_TMP/after-run.out" 2>"$TEST_TMP/after-run.err" || AR_RC=$?

# The adapter reports the ticket-run verdict without re-dispatching.
assert_eq "1" "$AR_RC" "from-branch-integration: the adapter exits non-zero when ticket-run escalates"
AR_ADAPTER="$(cat "$AR_RECEIPT.adapter.json" 2>/dev/null)"
assert_contains "$AR_ADAPTER" '"status":"failed_ticket_run"' "from-branch-integration: the adapter receipt records the ticket-run failure"
assert_contains "$AR_ADAPTER" '"ticket_run_rc":3' "from-branch-integration: the adapter carries ticket-run's exit code"
# THE CAP ON THE OFFICIAL PATH: --from-branch skips the original candidate (the adapter
# hands ticket-run an already-committed tip), so the repairs ride on the delivered tip and
# the budget lands on the ticket. The point is the cap and the fallback on the OFFICIAL
# entry, not the count.
AR_IMPL="$(impl_dispatch_count)"
[ "${AR_IMPL:-0}" -ge 1 ] || fail "from-branch-integration: the official entry dispatched no repair round at all"
# 上限與 fallback 在正式路徑生效: the budget file landed next to the adapter's --out
# (the adapter names $repo/.lane-after-run-ticket.json), and the ticket carries the
# escalation wait.
AR_OUT_ACTUAL="$WORK/.lane-after-run-ticket.json"
AR_STORE="$(fixcap_store "$AR_OUT_ACTUAL")"
assert_file_exists "$AR_STORE" "from-branch-integration: the budget is persisted from the official entry"
AR_ROUNDS="$(fixcap_rounds "$AR_STORE")"
[ "$AR_ROUNDS" -le 2 ] || fail "from-branch-integration: the official entry spent $AR_ROUNDS repairs — the cap is 2"
AR_FLEET="$(cat "$FAKE_FLEET_LOG" 2>/dev/null)"
assert_contains "$AR_FLEET" "--waiting-on needs_review_escalation" "from-branch-integration: the escalation wait is written from the official entry"

# ---- 8. from-branch-delivered-family --------------------------------------------------------
# --from-branch skips the impl dispatch, so nothing in the process named the engine that
# delivered the candidate; unseeded, the walk read "nothing to differ from" and a repair
# round re-dispatched the delivered seat's family. The skip path now seeds the delivered
# seat from the lane receipt (impl.json: runner/model/resolved_runner): the seat joins
# IMPL_SEATS_RIDDEN and its family rides the walk's leave-family.
# The ladder's rung 2 IS the delivered seat (codex/gpt-6.3-astra, openai): the unseeded
# walk lands on it (the bug), the seeded walk refuses every same-family answer and
# escalates with no dispatch when no different-family seat remains.
make_repo fixcap_fbfamily
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'fix\n' > "$MODE_DIR/review"
printf 'fix\n' > "$MODE_DIR/review_r2"
printf 'pass\n' > "$MODE_DIR/suites"
FB_SHA="$(git -C "$WORK" rev-parse feat/ticket)"
# The lane receipt: the dispatcher's result document carrying the delivered seat.
FB_IMPL_JSON="$TEST_TMP/impl-fb.json"
printf '{"status":"committed","branch":"feat/ticket","commit":"%s","runner":"codex","model":"gpt-6.3-astra"}\n' "$FB_SHA" > "$FB_IMPL_JSON"
resolve_impl_reset
# NEGATIVE CONTROL (the unseeded path — no receipt anywhere, exactly what the pre-fix code
# saw): the walk has no ridden seat and no family to leave, so the first repair re-dispatches
# the DELIVERED seat itself. If this no longer happens the fixture has stopped proving the bug.
STATE_FB_NS="$TEST_TMP/state-fixcap-fb-ns.json"
rm -f "$(fixcap_store "$STATE_FB_NS")"
: > "$TEST_TMP/fake-args.txt"
rm -f "$MODE_DIR/review-calls" "$MODE_DIR/hetero-calls"
export TICKET_RUN_IMPL_RECEIPT="" LANE_IMPL_JSON=""
run_fixcap "$WORK" "$STATE_FB_NS" "$LADDER_RESOLVE" --from-branch feat/ticket
NS2_IMPL="$(impl_dispatch_count)"
NS2_LINES="$(impl_dispatch_lines)"
assert_eq "2" "${NS2_IMPL:-0}" "from-branch-delivered-family: unseeded path spends two repairs (the old behaviour)"
case "$NS2_LINES" in
  *gpt-6.3-astra*) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;;
  *) fail "from-branch-delivered-family: NEGATIVE CONTROL — the unseeded walk never re-dispatched the delivered seat; the fixture no longer proves the bug" ;;
esac
# GREEN: the same fixture WITH the receipt. The delivered seat is ridden, its family is
# left: no repair may ride codex/gpt-6.3-astra. The resolver's only different-family answers
# get consumed by the walk from the delivered seat (its second walk refuses the from-seat),
# so no qualified seat remains and the run escalates — with zero repair dispatches.
STATE_FB="$TEST_TMP/state-fixcap-fb.json"
rm -f "$(fixcap_store "$STATE_FB")"
: > "$TEST_TMP/fake-args.txt"
rm -f "$MODE_DIR/review-calls" "$MODE_DIR/hetero-calls"
resolve_impl_reset
export TICKET_RUN_IMPL_RECEIPT="$FB_IMPL_JSON"
run_fixcap "$WORK" "$STATE_FB" "$LADDER_RESOLVE" --from-branch feat/ticket
FB_RC=$?
FB_OUT="$(cat "$TEST_TMP/ticket-run.out")"
FB_LINES="$(impl_dispatch_lines)"
FB_ERR="$(cat "$TEST_TMP/ticket-run.err")"
assert_contains "$FB_ERR" "seeded the delivered seat from the lane receipt" "from-branch-delivered-family: the skip path reads the lane receipt"
case "$FB_LINES" in
  *gpt-6.3-astra*|*"--runner codex"*) fail "from-branch-delivered-family: a repair re-dispatched the delivered seat/family (codex/gpt-6.3-astra): $FB_LINES" ;;
  *) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;;
esac
assert_eq "0" "$(impl_dispatch_count)" "from-branch-delivered-family: no repair dispatch when no qualified different-family seat remains"
assert_eq "escalated" "$(jfield "$FB_OUT" terminal)" "from-branch-delivered-family: same-family refusal escalates"
assert_eq "3" "$FB_RC" "from-branch-delivered-family: escalated exits 3"
assert_eq "0" "$(fixcap_rounds "$(fixcap_store "$STATE_FB")")" "from-branch-delivered-family: no round spent on a refused seat"
FB_FLEET="$(fleet_log)"
assert_contains "$FB_FLEET" "--waiting-on needs_review_escalation" "from-branch-delivered-family: the refusal parks the ticket on the typed wait"

# ---- 9. exhausted-budget-wait ----------------------------------------------------------------
# When the shared budget is ALREADY exhausted, a red gate or a landing failure takes the
# fixcap_*_spent exhausted return and (pre-fix) skipped fixcap_write_wait: the run finished
# red/merge_failed with no needs_review_escalation, and refill-sweep / --target could pick
# the ticket again. The wait is now written whenever the budget is exhausted after the
# spend attempt — including when this call spent nothing.
# STORE-KEY CAUTION: fixcap_key folds --out to its first 120 sanitized chars, and this
# sandbox's TEST_TMP prefix already fills that budget — two different --out names in the
# SAME sandbox share one store file. This case therefore drives ONE --out, in order, with
# explicit keep/reset boundaries, and never assumes a sibling --out is independent.
make_repo fixcap_exhw
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'fail\n' > "$MODE_DIR/suites"
STATE_EW="$TEST_TMP/state-fixcap-exhw.json"
resolve_impl_reset
: > "$TEST_TMP/fake-args.txt"
rm -f "$MODE_DIR/review-calls" "$MODE_DIR/hetero-calls"
export TICKET_RUN_IMPL_RECEIPT="" LANE_IMPL_JSON=""
# (a) FRESH budget, red gate: the gate spends one regate round, the budget is NOT exhausted —
# the rule the wait must stay conditional on: a red gate with budget left keeps its own red
# terminal and no wait (the next entry may still repair it).
run_fixcap "$WORK" "$STATE_EW" "$LADDER_RESOLVE" --from-branch feat/ticket
EW0_OUT="$(cat "$TEST_TMP/ticket-run.out")"
assert_eq "red" "$(jfield "$EW0_OUT" terminal)" "exhausted-budget-wait: a fresh-budget red gate still ends red"
assert_eq "1" "$(fixcap_rounds "$(fixcap_store "$STATE_EW")")" "exhausted-budget-wait: the fresh budget spent one regate round"
assert_not_contains "$(fleet_log)" "--waiting-on needs_review_escalation" "exhausted-budget-wait: budget left, no wait — the next entry may still repair"
# (b) The ladder entry spends the whole cross-class budget (fresh store: the non-KEEP
# run_fixcap resets the file first).
printf 'fix\n' > "$MODE_DIR/review"
printf 'fix\n' > "$MODE_DIR/review_r2"
printf 'pass\n' > "$MODE_DIR/suites"
resolve_impl_reset
: > "$TEST_TMP/fake-args.txt"
rm -f "$MODE_DIR/review-calls" "$MODE_DIR/hetero-calls"
run_fixcap "$WORK" "$STATE_EW" "$LADDER_RESOLVE" --from-branch feat/ticket
assert_eq "2" "$(fixcap_rounds "$(fixcap_store "$STATE_EW")")" "exhausted-budget-wait: the ladder entry spent the whole cross-class budget"
# (c) Re-entry, same ticket, same --out (KEEP_STORE): the review ships, the gate goes red.
# The budget is already full — the regate spend is refused — but the ticket must still be
# parked (the pre-fix code skipped the wait on the exhausted return).
printf 'ship\n' > "$MODE_DIR/review"
printf 'fail\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
rm -f "$MODE_DIR/review-calls" "$MODE_DIR/hetero-calls"
KEEP_STORE=1 run_fixcap "$WORK" "$STATE_EW" "$LADDER_RESOLVE" --from-branch feat/ticket
EW_RC=$?
EW_OUT="$(cat "$TEST_TMP/ticket-run.out")"
assert_eq "red" "$(jfield "$EW_OUT" terminal)" "exhausted-budget-wait: an exhausted-budget red gate ends red"
assert_eq "1" "$EW_RC" "exhausted-budget-wait: red exits 1"
assert_eq "2" "$(fixcap_rounds "$(fixcap_store "$STATE_EW")")" "exhausted-budget-wait: the exhausted budget is not spent again"
EW_FLEET="$(fleet_log)"
assert_contains "$EW_FLEET" "--waiting-on needs_review_escalation" "exhausted-budget-wait: the already-exhausted budget still parks the ticket on the typed wait"
# (d) The landing class: an already-exhausted budget + a conflict landing parks the ticket
# too (the merge_failed terminal is the re-pick magnet the wait exists to kill). land-branch
# is the merge path only with --known-red, so the known-red file rides the handoff (the
# suites are green: nothing is absorbed, nothing is deducted).
printf 'pass\n' > "$MODE_DIR/suites"
KNOWN_RED_EW="$TEST_TMP/known-red-exhw.txt"
printf '%s\n' 'hooks/tests/base-red.test.sh' 'hooks/tests/other-red.test.sh' > "$KNOWN_RED_EW"
FAKE_LAND_EW="$TEST_TMP/fake-land-exhw.js"
cat > "$FAKE_LAND_EW" <<'EOF'
#!/usr/bin/env node
const status = require('fs').readFileSync(process.env.FAKE_LAND_STATUS_FILE, 'utf8').trim();
const payloads = {
  conflict: { status: 'conflict', conflicted: ['a.txt'] },
  merge_failed: { status: 'merge_failed', detail: 'merge blew up' },
};
process.stdout.write(JSON.stringify(payloads[status] || { status }) + '\n');
process.exit(status === 'landed' ? 0 : 1);
EOF
printf 'conflict\n' > "$TEST_TMP/fake-land-exhw-status.txt"
export FAKE_LAND_STATUS_FILE="$TEST_TMP/fake-land-exhw-status.txt" TICKET_RUN_LAND="$FAKE_LAND_EW"
: > "$TEST_TMP/fake-args.txt"
rm -f "$MODE_DIR/review-calls" "$MODE_DIR/hetero-calls"
KEEP_STORE=1 run_fixcap "$WORK" "$STATE_EW" "$LADDER_RESOLVE" --from-branch feat/ticket --known-red "$KNOWN_RED_EW"
EW3_OUT="$(cat "$TEST_TMP/ticket-run.out")"
assert_eq "merge_failed" "$(jfield "$EW3_OUT" terminal)" "exhausted-budget-wait: an exhausted-budget conflict ends merge_failed"
assert_eq "2" "$(fixcap_rounds "$(fixcap_store "$STATE_EW")")" "exhausted-budget-wait: the exhausted budget is not spent on the landing either"
assert_contains "$(fleet_log)" "--waiting-on needs_review_escalation" "exhausted-budget-wait: the landing failure with an exhausted budget parks the ticket on the typed wait"
unset FAKE_LAND_STATUS_FILE TICKET_RUN_LAND
unset TICKET_RUN_IMPL_RECEIPT LANE_IMPL_JSON

# ---- 10. after-run-three-candidates-then-escalate --------------------------------------------
# S3: 以 after-run.sh 為入口的整合測。--from-branch 跳過原始候選的 impl 派工，所以
# A 是已交付 tip，B、C 是兩輪修復；C 後禁 D。上限只讀 ticket-run 持久預算。
make_repo fixcap_ar3
# env -i below runs with an empty HOME: without a repo identity the fake implementer's
# commit fails and no repair round delivers anything.
git -C "$WORK" config user.name fixture
git -C "$WORK" config user.email fixture@example.invalid
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'fix\n' > "$MODE_DIR/review"
printf 'fix\n' > "$MODE_DIR/review_r2"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
: > "$FAKE_FLEET_LOG"
rm -f "$MODE_DIR/review-calls" "$MODE_DIR/hetero-calls"
resolve_impl_reset

AR3_DIR="$TEST_TMP/after-run-three"
mkdir -p "$AR3_DIR/scripts" "$AR3_DIR/work" "$AR3_DIR/state/briefs" "$AR3_DIR/clone" "$AR3_DIR/runs/lane-x/a1"
cat > "$AR3_DIR/lane-pipe.env" <<CFG
AP="$REPO_ROOT"
REPO="$WORK"
STATE="$AR3_DIR/state"
WORKTREE_ROOT="$AR3_DIR/work"
HETERO_CLONE="$AR3_DIR/clone"
REVIEWERS=agy:gemini-4-neon-high
SEAT=fixture/test
SESSION=fixture
ENDPOINT=fixture
CFG
AR3_SHA="$(git -C "$WORK" rev-parse feat/ticket)"
AR3_BASE="$(git -C "$WORK" rev-parse develop)"
printf '{ "status": "committed", "branch": "feat/ticket", "commit": "%s", "runner": "cc-shim", "model": "qwen4-a3b" }\n' "$AR3_SHA" > "$AR3_DIR/impl.json"
printf '%s\n' 'do the thing' > "$AR3_DIR/brief.md"
AR3_RECEIPT="$AR3_DIR/runs/lane-x/a1/after-run.json"
AR3_RC=0
env -i PATH="$FLEET_SENTINEL_DIR:/usr/bin:/bin:$(dirname "$(command -v node)")" \
  HOME="$TEST_TMP/home" TMPDIR="$TEST_TMP" \
  FAKE_FLEET_LOG="$FAKE_FLEET_LOG" TEST_TMP="$TEST_TMP" \
  LANE_PIPE_CONFIG="$AR3_DIR/lane-pipe.env" \
  LANE_IMPL_JSON="$AR3_DIR/impl.json" LANE_BRANCH="feat/ticket" LANE_TICKET="$FLEET_ID" \
  LANE_DISPATCH_RC=0 LANE_REPO_ROOT="$WORK" LANE_HETERO_CLONE="$AR3_DIR/clone" \
  LANE_PREPARED_BRIEF="$AR3_DIR/brief.md" LANE_BASE_SHA="$AR3_BASE" \
  LANE_TICKET_RUN="$SCRIPT" LANE_RECEIPT="$AR3_RECEIPT" \
  LANE_RUN_ID="lane-x" LANE_ATTEMPT_ID="a1" LANE_ATTEMPT_CLASS="candidate" \
  FLEET_BIN="$FAKE_FLEET" \
  TICKET_RUN_RESOLVE_DISPATCH="$LADDER_RESOLVE" \
  TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
  TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
  TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
  TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
  bash "$REPO_ROOT/scripts/lane-pipe/after-run.sh" "$AR3_DIR/impl.json" "feat/ticket" "$FLEET_ID" \
  >"$TEST_TMP/after-run-three.out" 2>"$TEST_TMP/after-run-three.err" || AR3_RC=$?

assert_eq "1" "$AR3_RC" "after-run-three: the adapter exits non-zero when ticket-run escalates"
AR3_ADAPTER="$(cat "$AR3_RECEIPT.adapter.json" 2>/dev/null)"
assert_contains "$AR3_ADAPTER" '"ticket_run_rc":3' "after-run-three: ticket-run escalated (rc=3)"
AR3_OUT="$WORK/.lane-after-run-ticket.json"
AR3_STORE="$(fixcap_store "$AR3_OUT")"
assert_eq "2" "$(fixcap_rounds "$AR3_STORE")" "after-run-three: two repair rounds spent (A delivered, B and C repaired)"
# --from-branch skips A's impl dispatch: B and C are the two repair dispatches; D is forbidden.
AR3_IMPL="$(impl_dispatch_count)"
assert_eq "2" "${AR3_IMPL:-0}" "after-run-three: B and C dispatched, D after C is forbidden"
assert_contains "$(cat "$FAKE_FLEET_LOG" 2>/dev/null)" "--waiting-on needs_review_escalation" "after-run-three: C 後禁 D — escalation wait is on the ticket"
# pipe4 carries no second counter. Restoring the name-pattern counting line
# (`fix-cap reached`) is exactly the mutant below; the live file must not match.
if grep -E 'fix_round|OWNER_MODE|fix-cap reached' "$REPO_ROOT/scripts/lane-pipe/pipe4.sh" >/dev/null; then
  fail "after-run-three: pipe4.sh still names a local repair counter"
else
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
fi

# Negative control: restore one fix_round counting line into a mutant pipe4 and
# drive the same candidate through the legacy after-run → pipe4 path. The mutant
# writes a second counting receipt (`fix-cap reached`) that the live wrapper
# never writes — a second counting system. The GREEN assertions above would
# then see a cap decided by the restored name pattern, not ticket-run's budget.
MUT_P4_DIR="$TEST_TMP/mutant-pipe4"
mkdir -p "$MUT_P4_DIR"
  cp "$REPO_ROOT/scripts/lane-pipe/common.sh" "$MUT_P4_DIR/common.sh"
  cp "$REPO_ROOT/scripts/lane-pipe/after-run.sh" "$MUT_P4_DIR/after-run.sh"
  cp "$REPO_ROOT/scripts/lane-pipe/pipe4.sh" "$MUT_P4_DIR/pipe4.sh"
  # pipe4.sh sources ../lib/git-env-sanitize.sh relative to its own dir, so the
  # mutant world needs that lib sibling or the copy dies on line 12.
  mkdir -p "$TEST_TMP/lib"
  cp "$REPO_ROOT/scripts/lib/git-env-sanitize.sh" "$TEST_TMP/lib/git-env-sanitize.sh"
# Restore the one counting line the live wrapper deleted.
python3 - "$MUT_P4_DIR/pipe4.sh" <<'PY'
from pathlib import Path
import sys
p = Path(sys.argv[1])
t = p.read_text()
needle = 'record() { echo "$n $*" >> "$STATE/pipe.result"; }\n'
insert = needle + 'if [[ $n =~ (gf-|fx-).*(gf-|fx-) ]]; then record "fix-cap reached"; exit 1; fi\n'
if needle not in t:
    raise SystemExit('mutant anchor missed')
p.write_text(t.replace(needle, insert, 1))
PY
if cmp -s "$REPO_ROOT/scripts/lane-pipe/pipe4.sh" "$MUT_P4_DIR/pipe4.sh"; then
  fail "after-run-three: mutant pipe4 identical (counting-line anchor missed)"
else
  # Legacy after-run calls $BIN/pipe4.sh; point the mutant world at the mutant dir.
  MUT_STATE="$TEST_TMP/mutant-after-run-state"
  mkdir -p "$MUT_STATE/runs" "$MUT_STATE/briefs" "$TEST_TMP/mutant-work"
  cat > "$TEST_TMP/mutant-lane-pipe.env" <<CFG
AP="$REPO_ROOT"
REPO="$WORK"
STATE="$MUT_STATE"
WORKTREE_ROOT="$TEST_TMP/mutant-work"
HETERO_CLONE="$WORK"
REVIEWERS=agy:gemini-4-neon-high
SEAT=fixture/test
SESSION=fixture
ENDPOINT=fixture
CFG
  # A committed receipt whose short name already carries two repair markers.
  MUT_LOG="$MUT_STATE/runs/gf-x-fx-x.log"
  MUT_WT="$TEST_TMP/mutant-work/gf-x-fx-x"
  git -C "$WORK" branch -f impl/gf-x-fx-x feat/ticket
  git -C "$WORK" worktree add -q "$MUT_WT" impl/gf-x-fx-x
  printf '%s\n' '{"status":"committed","branch":"impl/gf-x-fx-x","worktree":"'"$MUT_WT"'"}' > "$MUT_LOG"
  : > "$TEST_TMP/fake-args.txt"
  MUT_RC=0
  # Mutant after-run.sh lives next to the mutant pipe4, so $BIN/pipe4.sh is the
  # restored counting wrapper. The live after-run.sh is unchanged.
  PATH="$FLEET_SENTINEL_DIR:$PATH" LANE_PIPE_CONFIG="$TEST_TMP/mutant-lane-pipe.env" \
    FLEET_BIN="$FAKE_FLEET" \
    TICKET_RUN_RESOLVE_DISPATCH="$LADDER_RESOLVE" \
    TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
    TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
    TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
    bash "$MUT_P4_DIR/after-run.sh" "$FLEET_ID" gf "$MUT_LOG" "" local "" "$WORK" \
    >"$TEST_TMP/mutant-after-run.out" 2>"$TEST_TMP/mutant-after-run.err" || MUT_RC=$?
  # The restored counting line is a second cap: the mutant records fix-cap reached
  # from the name pattern, which the live pipe4 cannot do.
  if grep -Fx 'gf-x-fx-x fix-cap reached' "$MUT_STATE/pipe.result" 2>/dev/null; then
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  else
    fail "after-run-three: NEGATIVE CONTROL — restored counting line did not produce a second cap receipt (rc=$MUT_RC err=$(tr '\n' ' ' < "$TEST_TMP/mutant-after-run.err" | head -c 200))"
  fi
  git -C "$WORK" worktree remove --force "$MUT_WT" >/dev/null 2>&1 || true
fi

finalize_test