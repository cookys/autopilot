#!/usr/bin/env bash
# after-run.sh — the fleet closeout adapter (plan 2026-12-18-lane-launch.md §收尾與分支交接;
# Fleet-Task 01MA41SAV97XMER5KTQ3ZQJZXB).
#
# TWO interfaces, one file:
#
# 1. HOOK mode (new — invoked by dispatch-hetero.sh's --after-run hook, once per
#    accepted attempt):
#      after-run.sh <impl-json-abs> <branch> <ticket>
#    with the LANE_* env block (LANE_IMPL_JSON LANE_BRANCH LANE_TICKET
#    LANE_DISPATCH_RC LANE_REPO_ROOT LANE_HETERO_CLONE LANE_PREPARED_BRIEF
#    LANE_BASE_SHA LANE_TICKET_RUN LANE_RECEIPT LANE_RUN_ID LANE_ATTEMPT_ID
#    LANE_ATTEMPT_CLASS LANE_RUNS_DIR). Classification (LANE_ATTEMPT_CLASS)
#    decides:
#      candidate            -> verify the candidate commit in the closing repo
#                               (exists, ahead of base, branch matches), then
#                               delegate to ticket-run --from-branch for the
#                               review/gate/merge; wt-merge/hot-path receipts
#                               stay OUTSIDE this adapter (fleet periphery).
#      retryable_no_commit  -> write a SUCCESSFUL skipped receipt; never call
#                               ticket-run (the launcher owns the fallback).
#      terminal / unknown   -> terminal receipt only; no ticket-run, no redispatch.
#      empty ticket         -> terminal no_ticket receipt; never call ticket-run
#                               (it requires a fleet task).
#    The adapter's OWN result lands in a SIBLING file (<receipt>.adapter.json),
#    never on the dispatcher's after-run.json: the dispatcher overwrites that
#    after the hook, and an empty ticket with a commit used to be reported
#    closeout_ok once the adapter marker was gone. no_ticket is terminal manual
#    handling: the adapter exits 1 so the dispatcher's receipt records
#    closeout_failed, never a clean closeout.
#    ticket-run rc=5 (terminal hot_path: reviewed and tested, merge left for the
#    train) is a DEFERRED closeout, not a failure: adapter receipt `deferred`
#    with reason hot_path, exit 0, worktree kept.
#    Exit 0 on a completed or deferred closeout (including a skipped receipt); non-zero on a
#    failed closeout — the dispatcher records closeout_rc in its own receipt and
#    the dispatcher's stdout JSON/exit are never rewritten.
#
# 2. LEGACY mode (positional, the pre-lane-launch interface used by
#    launch.sh): after-run.sh <task> <short> <log> [brief] [runner]
#    [cid] [base] — unchanged behavior (child end, lane.log event, boundary
#    retry, pipe4 handoff for committed runs).
set -eu
source "$(dirname "$0")/common.sh"

# --- interface detection: HOOK mode carries LANE_IMPL_JSON -------------------------------
if [ -n "${LANE_IMPL_JSON:-}" ]; then
  impl=${LANE_IMPL_JSON:?}
  branch=${LANE_BRANCH:-${2:-}}
  ticket=${LANE_TICKET:-${3:-}}
  class=${LANE_ATTEMPT_CLASS:-unknown}
  receipt=${LANE_RECEIPT:-}
  repo=${LANE_REPO_ROOT:-$REPO}
  clone=${LANE_HETERO_CLONE:-$HETERO_CLONE}
  base=${LANE_BASE_SHA:-}
  prepared_brief=${LANE_PREPARED_BRIEF:-}
  ticket_run=${LANE_TICKET_RUN:-$AP/scripts/ticket-run.sh}

  # The adapter's own result lands in a SIBLING of the dispatcher's receipt,
  # never on after-run.json itself: the dispatcher overwrites that file after
  # the hook returns (MUST-FIX receipt-clobber), so an adapter marker written
  # there vanished and an empty ticket with a commit reported closeout_ok.
  # <receipt>.adapter.json keeps the adapter verdict durable and separate.
  adapter_receipt=""
  [ -n "$receipt" ] && adapter_receipt="$receipt.adapter.json"

  # Write one terminal/skipped receipt file. Atomic: tmp + mv. Extra JSON fields
  # arrive as ONE pre-built fragment starting with a comma (or empty): a bare
  # concatenation used to drop the comma before extra fields and emit invalid
  # JSON (MUST-FIX receipt-clobber).
  write_receipt() { # $1=status $2=extra-json-fields (comma-led or empty)
    [ -n "$adapter_receipt" ] || return 0
    local dir tmp
    dir=$(dirname "$adapter_receipt")
    mkdir -p "$dir" 2>/dev/null || return 0
    tmp="$dir/.after-run-adapter.json.tmp.$$"
    printf '{"status":"%s","adapter":"lane-pipe","class":"%s","branch":"%s","ticket":"%s"%s,"at":"%s"}\n' \
      "$1" "$class" "$branch" "$ticket" "${2:-}" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$tmp" 2>/dev/null || return 0
    mv -f "$tmp" "$adapter_receipt" 2>/dev/null || rm -f "$tmp" 2>/dev/null
    return 0
  }

  # Empty ticket: the adapter must NOT call ticket-run (it requires a fleet task).
  # no_ticket is TERMINAL manual handling: exit 1 so the dispatcher's own receipt
  # records closeout_failed — an exit 0 here let the dispatcher stamp a clean
  # closeout over an unhandled ticket (MUST-FIX receipt-clobber).
  if [ -z "$ticket" ]; then
    echo "lane-pipe after-run: empty ticket — terminal no_ticket, manual handling required" >&2
    write_receipt no_ticket
    exit 1
  fi

  case "$class" in
    retryable_no_commit)
      # Engine death mid-dispatch (Fleet-Task 01MAZZKQ19TJE061YNX5QVBPF2): when the
      # implementation engine died on a SIGNAL with no committed tip (the dispatcher's
      # engine_signal field, or its own signal rc), and no launcher owns the fallback, the SAME
      # pipeline swaps once to the next engine and relaunches — the timer is only
      # a backstop. The swap is a one-shot per lineage (LANE_ENGINE_SWAP_TRIED)
      # and only local -> codex exists (next_engine: codex -> none). Anything else
      # — already tried, no successor, or a non-signal death — keeps the old
      # behavior: a skipped receipt and exit 0 (the launcher owns the retry).
      _engine_signal=$(node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(j.engine_signal||""))}catch{}' "$impl" 2>/dev/null || true)
      # The dispatcher itself dying on a signal leaves no result field; its rc says it.
      _dispatch_rc="${LANE_DISPATCH_RC:-}"
      if [[ -z $_engine_signal && $_dispatch_rc =~ ^[0-9]+$ ]] && (( _dispatch_rc >= 129 && _dispatch_rc <= 160 )); then
        _engine_signal=$(( _dispatch_rc - 128 ))
      fi
      _cur_engine=local
      case "$branch" in
        impl/q4l-*) _cur_engine=codex ;;
      esac
      _next_engine="$(next_engine "$_cur_engine")"
      # lane-launch redispatches from its own fallback list: swapping here too would
      # dispatch the same death twice.
      if [[ ${LANE_FALLBACK_OWNER:-} != lane-launch && ${LANE_ENGINE_SWAP_TRIED:-0} != 1 ]] \
         && [[ "$_next_engine" == codex && -n "$_engine_signal" ]]
      then
        case "$branch" in
          impl/q4l-*) _swap_short="${branch#impl/q4l-}" ;;
          impl/q-*)   _swap_short="${branch#impl/q-}" ;;
          *)          _swap_short="${branch#impl/}" ;;
        esac
        _swap_short="${_swap_short%-swap1}"
        [ -n "$_swap_short" ] || _swap_short=swap
        _swap_line="$(date -u +%FT%TZ) engine-swap $ticket $branch $_cur_engine -> codex attempt=1"
        echo "$_swap_line" >&2
        echo "$_swap_line" >> "$STATE/runs/lane.log" 2>/dev/null || true
        # The relaunched pipeline is the LEGACY one: drop the hook marker.
        unset LANE_IMPL_JSON
        LANE_ENGINE_SWAP_TRIED=1 exec "$BIN/launch.sh" codex "$ticket" "$_swap_short-swap1" "$prepared_brief" "${base:-$BASE}"
      fi
      write_receipt skipped
      exit 0
      ;;
    terminal|unknown)
      write_receipt terminal
      exit 0
      ;;
    candidate) ;;
    *)
      echo "lane-pipe after-run: unknown class '$class' — terminal receipt, no ticket-run" >&2
      write_receipt terminal
      exit 0
      ;;
  esac

  # Candidate: verify before delegating. The impl JSON must be parseable; the
  # commit must exist in the closing repo, be ahead of base, and the branch
  # must match. Anything unverifiable stops (boundary_rejected family).
  if ! node -e 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))' "$impl" 2>/dev/null; then
    echo "lane-pipe after-run: impl JSON unreadable — stop" >&2
    write_receipt failed_unreadable_impl
    exit 1
  fi
  commit=$(node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(j.commit?String(j.commit):"")}catch{process.stdout.write("")}' "$impl" 2>/dev/null || true)
  impl_branch=$(node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(j.branch?String(j.branch):"")}catch{process.stdout.write("")}' "$impl" 2>/dev/null || true)
  if [ -z "$commit" ] || ! [[ "$commit" =~ ^[0-9a-f]{7,40}$ ]]; then
    echo "lane-pipe after-run: no verifiable candidate commit — stop" >&2
    write_receipt failed_no_commit
    exit 1
  fi
  if [ -n "$impl_branch" ] && [ -n "$branch" ] && [ "$impl_branch" != "$branch" ]; then
    echo "lane-pipe after-run: branch mismatch impl=$impl_branch arg=$branch — stop" >&2
    write_receipt failed_branch_mismatch
    exit 1
  fi
  if ! git -C "$repo" cat-file -e "${commit}^{commit}" 2>/dev/null; then
    # Fetch the branch from the hetero clone WITHOUT force, then re-verify the
    # fetched SHA equals the receipt's (plan: 非 force fetch, 核對取回 SHA).
    if [ -n "$clone" ] && [ -d "$clone" ]; then
      git -C "$repo" fetch --no-tags "$clone" "refs/heads/$branch:refs/heads/$branch" 2>/dev/null || true
    fi
    if ! git -C "$repo" cat-file -e "${commit}^{commit}" 2>/dev/null; then
      echo "lane-pipe after-run: candidate commit $commit not found in the closing repo — stop" >&2
      write_receipt failed_commit_missing
      exit 1
    fi
  fi
  # The branch ref must RESOLVE to exactly the receipt commit: a mere object
  # existence check let ticket-run --branch follow a DIFFERENT branch tip than
  # the one reviewed and merged (MUST-FIX fetch-sha-unpinned). Fail closed.
  branch_tip="$(git -C "$repo" rev-parse --verify --quiet "refs/heads/$branch^{commit}" 2>/dev/null || true)"
  if [ -z "$branch_tip" ]; then
    echo "lane-pipe after-run: refs/heads/$branch does not resolve in the closing repo — stop" >&2
    write_receipt failed_branch_ref_missing
    exit 1
  fi
  if [ "$branch_tip" != "$commit" ]; then
    echo "lane-pipe after-run: refs/heads/$branch resolves to $branch_tip, not the receipt commit $commit — stop" >&2
    write_receipt failed_branch_tip_mismatch
    exit 1
  fi
  # The candidate must be ahead of base: base SHA visible and an ancestor check.
  if [ -n "$base" ]; then
    if ! git -C "$repo" cat-file -e "${base}^{commit}" 2>/dev/null; then
      echo "lane-pipe after-run: base $base not visible — stop" >&2
      write_receipt failed_base_missing
      exit 1
    fi
    if ! git -C "$repo" merge-base --is-ancestor "$base" "$commit" 2>/dev/null; then
      echo "lane-pipe after-run: candidate $commit is not ahead of base $base — stop" >&2
      write_receipt failed_not_ahead
      exit 1
    fi
  fi

  # Delegate to ticket-run --from-branch: review, tip/affected-suites gate,
  # fix rounds and merge are ticket-run's state machine (plan §收尾與分支交接).
  # The same-round ticket-lock identity rides along (LANE_LOCK_HOLDER_PID /
  # LANE_LOCK_TASK): this closeout runs INSIDE the process holding the ticket
  # lock, so a lane_busy from the rail's re-dispatch is this round's own lock.
  # ticket-run must let it through instead of waiting out the bound (lane.log
  # 2026-12-20: 40x "lane busy ... residual dispatch" until closeout_rc=124).
  brief_arg=${prepared_brief:-$impl}
  out_receipt="$repo/.lane-after-run-ticket.json"
  set +e
  bash "$ticket_run" --brief "$brief_arg" --fleet-task "$ticket" --branch "$branch" \
    --from-branch "$branch" --repo-root "$repo" ${base:+--base "$base"} --out "$out_receipt" \
    ${LANE_LOCK_HOLDER_PID:+--ticket-lock-holder-pid "$LANE_LOCK_HOLDER_PID"} \
    ${LANE_LOCK_TASK:+--ticket-lock-task "$LANE_LOCK_TASK"} \
    >&2
  tr_rc=$?
  set -e
  if [ "$tr_rc" = 0 ]; then
    # Lane end: the candidate merged, so the kept committed-tip worktree can go. Best effort and
    # never fatal; dispatch-residue refuses a dirty/in-use tree and keeps the branch rules.
    impl_wt=$(node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(j.path||j.worktree||""))}catch{}' "$impl" 2>/dev/null || true)
    if [ -n "$impl_wt" ] && [ -d "$impl_wt" ] && [ -n "${LANE_RUN_ID:-}" ]; then
      node "$AP/scripts/lib/dispatch-residue.js" closeout --repo "$clone" --run "$LANE_RUN_ID" \
        --branch "$branch" --tip "$commit" --worktree "$impl_wt" --outcome committed \
        --phase lane-end --integration-ref "${BASE#origin/}" >/dev/null 2>&1 || true
    fi
    write_receipt ok
    exit 0
  fi
  # rc=5 is ticket-run's hot_path terminal: nothing failed, the merge waits for the
  # train. A non-zero exit here would record closeout_failed, which makes
  # lane-launch refuse every later dispatch of this task+branch. No residue
  # closeout: the candidate is not merged yet, so the worktree stays.
  if [ "$tr_rc" = 5 ]; then
    echo "lane-pipe after-run: ticket-run exited 5 (hot_path) — merge deferred" >&2
    write_receipt deferred ",\"reason\":\"hot_path\",\"ticket_run_rc\":5"
    exit 0
  fi
  # A non-zero ticket-run keeps its own --out terminal state; this adapter
  # reports the failure without re-dispatching (only the launcher redispatches,
  # and only on retryable_no_commit).
  echo "lane-pipe after-run: ticket-run exited $tr_rc — terminal receipt" >&2
  write_receipt failed_ticket_run ",\"ticket_run_rc\":$tr_rc"
  exit 1
fi

# --- LEGACY positional interface (launch.sh) ---------------------------------
# field <log> <key> — one field of the LAST status-bearing JSON record. All
# fields come from that single object: a per-key scan across records would
# carry fields of earlier records (e.g. a failed attempt's worktree) into the
# final receipt. (Legacy mode only; HOOK mode reads the impl JSON directly.)
field() { node -e 'const fs=require("fs");const[k]=process.argv.slice(2);let r;for(const l of fs.readFileSync(process.argv[1],"utf8").split("\n")){try{const o=JSON.parse(l);if(typeof o.status==="string")r=o}catch{}}console.log(r&&k in r?String(r[k]??""):"")' "$1" "$2"; }
task=$1 short=$2 log=$3 brief=${4:-} runner=${5:-} cid=${6:-} base=${7:-$BASE}
status=$(field "$log" status) || status=""
runner=${runner:-$(field "$log" runner)}
if [[ $runner == codex || $log == *.q4l.log ]]; then
  runner=codex engine=codex prefix=q4l
else
  runner=local engine=$LOCAL_FAMILY prefix=q
fi
# The lease persisted at start (launch.sh) wins over anything re-derived here from runner/log names.
child_json="$STATE/runs/$task.$short.child.json"
if [[ -f $child_json ]]; then
  p_cid=$(node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(j.child||""))}catch{}' "$child_json" 2>/dev/null || true)
  p_engine=$(node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(j.engine||""))}catch{}' "$child_json" 2>/dev/null || true)
  [[ -z $p_cid ]] || cid=$p_cid
  [[ -z $p_engine ]] || engine=$p_engine
fi
# The Fleet child record is optional: the lane must close even without a fleet CLI.
if command -v fleet >/dev/null 2>&1; then
  [[ $status == committed ]] && lease=ok || lease=error
  fleet child end --seat "${SEAT##*/}" --session "$SESSION" --child "${cid:-$prefix-$short-p$PPID}" \
    --source external --engine "$engine" --task "$task" --status "$lease" --result "${status:-none}" >/dev/null &&
    rm -f "$child_json" ||
    echo "child end failed for $task" >&2
fi
echo "$(date -u +%FT%TZ) external $task $short ${status:-none}" >> "$STATE/runs/lane.log"
# Only a committed implementation reaches the pipe. A boundary_rejected
# receipt never enters the pipe whether or not it carried a commit: it rides
# the retry chain (re-dispatch) until a fresh receipt clears the rejection.
# An uncommitted rejection is nothing to clear; it rides the normal retry
# handling too. One escalation per lineage: under LANE_READBACK_RETRY=1 the
# rejection is unresolved — stop here with a loud failure instead of
# re-dispatching again.
if [[ $status == boundary_rejected ]]; then
  if [[ ${LANE_READBACK_RETRY:-0} == 1 ]]; then
    echo "boundary_rejected unresolved for $task $log" >&2
    exit 1
  fi
  retry=$STATE/briefs/$task.$short.boundary-retry.md
  {
    echo "Fleet-Task: $task"
    echo "The previous attempt on $short ended boundary_rejected (boundary check failed)"
    echo "Re-implement so the boundary check passes, then verify."
    echo "Do not force, rewrite history, or touch the main checkout. Dispatcher commits."
    if [[ -n $brief ]]; then cat "$brief"; else fleet task show "$task" --json; fi
  } > "$retry"
  export LANE_READBACK_RETRY=1
  exec "$BIN/launch-terra.sh" "$task" "$short-br$PPID" "$retry" "$base"
fi
# A dead engine (signal, no commit) swaps the SAME pipeline once (local -> codex).
# The first dispatcher has exited, so its ticket lock is gone; its child lease must be
# closed too (the record is removed above only when `fleet child end` succeeded).
if [[ $status != committed && -n $(field "$log" engine_signal) && ${LANE_ENGINE_SWAP_TRIED:-0} != 1 ]] \
   && [[ $(next_engine "$([[ $runner == codex ]] && echo codex || echo local)") == codex ]]; then
  if [[ -e $child_json ]]; then
    echo "engine-swap skipped for $task $short: child record still open" >&2
  else
    echo "$(date -u +%FT%TZ) engine-swap $task $short local -> codex attempt=1" >> "$STATE/runs/lane.log"
    LANE_ENGINE_SWAP_TRIED=1 exec "$BIN/launch.sh" codex "$task" "$short-swap1" "$brief" "$base"
  fi
fi
case "$status" in
  committed) ;;
  *) exit 0 ;;
esac
# A committed run whose worktree is gone is recreated from the branch.
branch=$(field "$log" branch)
branch=${branch:-impl/$prefix-$short}
wt=$(field "$log" worktree)
if [[ ! -d $wt ]]; then
  result=$("$BIN/rewt.sh" "$short" "$branch")
  wt=${result##*|}
fi
FLEET_GATE_BUDGET_S=0 "$BIN/pipe4.sh" "${branch#impl/}" "$wt" "$task"