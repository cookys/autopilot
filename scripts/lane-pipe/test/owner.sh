#!/usr/bin/env bash
# STUB ASSERTIONS ONLY (lane-pipe-cutover u1): the resident owner is a hard-fail stub (rc 2,
# pointing at the shared water-level round scripts/dispatch-refill.sh --target N). The state
# machine it used to own is tested through the new path — the water-level and blocked-class
# cases in scripts/tests/dispatch-refill.test.sh (target-*, qo-stub-hard-fails) and the
# sweep-side starts in scripts/tests/refill-sweep.test.sh. The stub itself must never forward,
# start a watch, or read or write the queue state — every invocation shape fails rc 2 with the
# pointer, even in the presence of a full-looking pre-cutover state dir.
set -euo pipefail
bin=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp" 2>/dev/null || true' EXIT
# A state dir shaped like the pre-cutover owner's, to prove the stub never touches it.
mkdir -p "$tmp/state/runs"
printf '{}\n' > "$tmp/state/pipe.result"
printf '%s\n' "x end ship four committed" > "$tmp/state/runs/lane.log"
# The owner and the supervisor are both hard-fail stubs: rc 2 for EVERY invocation shape
# (once, dry-run, since, bare), the pointer names the shared round, and nothing is read,
# written or forwarded.
for args in --once --dry-run "--since 1" ""; do
  rc=0
  out="$(LANE_PIPE_CONFIG="$tmp/config" bash "$bin/queue-owner.sh" $args 2>&1)" || rc=$?
  if [ "$rc" -ne 2 ]; then echo "FAIL queue-owner stub rc=$rc (want 2) args=[$args]"; exit 1; fi
  case "$out" in
    *"dispatch-refill.sh --target"*) : ;;
    *) echo "FAIL queue-owner stub does not point at the --target round: $out"; exit 1 ;;
  esac
  rc_sup=0
  out_sup="$(LANE_PIPE_CONFIG="$tmp/config" bash "$bin/queue-owner-sup.sh" $args 2>&1)" || rc_sup=$?
  if [ "$rc_sup" -ne 2 ]; then echo "FAIL queue-owner-sup stub rc=$rc_sup (want 2) args=[$args]"; exit 1; fi
  case "$out_sup" in
    *"dispatch-refill.sh --target"*) : ;;
    *) echo "FAIL queue-owner-sup stub does not point at the --target round: $out_sup"; exit 1 ;;
  esac
done
# No state is read or written and nothing is forwarded: no queue.jsonl, no queue.lock, no
# queue-blocked.txt, the lane log untouched.
[[ ! -e $tmp/state/queue.jsonl ]]
[[ ! -e $tmp/state/queue.lock ]]
[[ ! -e $tmp/state/queue-blocked.txt ]]
[ "$(cat "$tmp/state/runs/lane.log")" = "x end ship four committed" ]
echo 'PASS owner (stub assertions only; the water-level cases live in scripts/tests/dispatch-refill.test.sh)'
