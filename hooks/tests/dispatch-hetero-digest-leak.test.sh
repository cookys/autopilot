#!/usr/bin/env bash
# suite-timeout-secs: 120
# dispatch-hetero-digest-leak.test.sh — why the digest:<ticket> lock stayed held for 24 h
# (Fleet-Task 01MB575KFNR1GPFP6HVDW5PNJT). Drives the release helper and the self-held check,
# extracted from the script, against a fake fleet. Nothing here touches a real lock.
#   1. the lock list is read to the end before the parser starts (node aborted with heap
#      corruption when it parsed a `fleet lock list` still being written);
#   2. "row gone", "query failed", "not ours" and a refused release are reported apart,
#      each with the CLI's own reason;
#   3. a list bigger than one argv may be (128 KiB) still reaches the self-held check.
. "$(dirname "$0")/lib.sh"
T="$REPO_ROOT/.t/digest-leak.$$"; mkdir -p "$T/fake" "$T/shim"; trap 'rm -rf "$T"' EXIT
export FAKE_DIR="$T/fake"
TASK=01MB575KFNR1GPFP6HVDW5PNJT
NAME="digest:$TASK"
cat > "$FAKE_DIR/fleet" <<'FLEET'
#!/usr/bin/env bash
case "$1 $2" in
  'lock list')
    rm -f "$FAKE_DIR/list-done"
    row() { printf '{"name":"%s","holder":"box","member":"ns/box/me","state":"ACTIVE","mine":true}' "$FAKE_NAME"; }
    case "${FAKE_LIST:-held}" in
      held) printf '{"name":"%s","holder":"box","member":"ns/box/me","state":"ACTIVE","mine":true}\n' "$FAKE_NAME" ;;
      foreign) printf '{"name":"%s","holder":"other","member":"ns/other/you","state":"ACTIVE","mine":false}\n' "$FAKE_NAME" ;;
      gone) printf '{"name":"%s","holder":"box","state":"EXPIRED","mine":true}\n' "$FAKE_NAME" ;;
      fail) echo 'could not list locks: seat_mismatch' >&2; exit 1 ;;
      blank) printf '\n' ;;
      warned-array) echo 'fleet-courierd: warning: noise' >&2; echo 'fleet-courierd: warning: noise'; printf '[%s]\n' "$(row)" ;;
      broken) row; printf '\n{"name":"trunc\n' ;;
      empty-holder) printf '{"name":"%s","holder":"","member":"ns/other/you","state":"ACTIVE"}\n' "$FAKE_NAME" ;;
      deaf) trap '' TERM; exec sleep 30 ;;
    esac
    sleep "${FAKE_LIST_TAIL:-0}"
    : > "$FAKE_DIR/list-done" ;;
  'lock release')
    echo "$3" >> "$FAKE_DIR/released"
    if [ "${FAKE_RELEASE_STDERR_ONLY:-0}" = 1 ]; then printf 'released: %s\n' "$3" >&2; exit 0; fi
    if [ "${FAKE_REFUSE:-0}" = 1 ]; then
      echo 'fleet-courierd: warning: unrelated noise' >&2
      echo "not_holder: claim '$3' is held by member ns/box/me: only the holder may release it" >&2
      echo 'stdout chatter that is not the reason'
      exit 1
    fi
    printf 'released: %s\n' "$3"
    exit "${FAKE_RELEASE_RC:-0}" ;;
esac
exit 0
FLEET
chmod +x "$FAKE_DIR/fleet"
export FAKE_NAME="$NAME" AUTOPILOT_FLEET_BIN="$FAKE_DIR/fleet"
awk '
  /^_digest_lock_note\(\) \{/     { p = 1 }
  /^_digest_node_note\(\) \{/     { p = 1 }
  /^_digest_fleet_reason\(\) \{/  { p = 1 }
  /^_digest_lock_release\(\) \{/  { p = 1 }
  p { print }
  p && /^}/ { p = 0 }
' "$REPO_ROOT/scripts/dispatch-hetero.sh" > "$T/release.fn"
awk '
  /^_DIGEST_EXPIRES_FN=/       { p = 1 }
  p { print }
  p && /^digest_self_held_check\(\) \{/ { f = 1 }
  f && /^}/ { exit }
' "$REPO_ROOT/scripts/dispatch-hetero.sh" > "$T/check.fn"
[ -s "$T/release.fn" ] && [ -s "$T/check.fn" ] || fail 'fixture: cannot extract the functions'

release() { # -> the helper's stderr
  rm -f "$FAKE_DIR/released"
  ( set -euo pipefail
    _fleet_run_nolock() { "$@"; }
    . "$T/release.fn"
    DIGEST_LOCK_NAME="$NAME" DIGEST_LOCK_HOLDER=""
    _digest_lock_release
    [ -z "$DIGEST_LOCK_NAME" ] && echo returned ) 2>&1
}

# 1. a node that aborts, as the real one did, when the list writer has not finished
REAL_NODE="$(command -v node)"; export REAL_NODE
cat > "$T/shim/node" <<'NODE'
#!/usr/bin/env bash
[ -f "$FAKE_DIR/list-done" ] || exit 134
exec "$REAL_NODE" "$@"
NODE
chmod +x "$T/shim/node"
out="$(PATH="$T/shim:$PATH" FAKE_LIST_TAIL=1 release)"
assert_eq "$(cat "$FAKE_DIR/released" 2>/dev/null)" "$NAME" "parser starts after the list is complete: lock released ($out)"

# 2. three different not-released outcomes, plus a refused release
out="$(FAKE_LIST=gone release)"
assert_contains "$out" "$NAME is no longer held" "row gone: says so"
assert_eq "$(cat "$FAKE_DIR/released" 2>/dev/null)" "" "row gone: no release call"
out="$(FAKE_LIST=fail release)"
assert_contains "$out" "lock list query failed (rc 1: could not list locks: seat_mismatch)" "query failed: rc and the CLI's reason"
assert_eq "$(cat "$FAKE_DIR/released" 2>/dev/null)" "$NAME" "query failed: the release is still tried"
out="$(FAKE_LIST=foreign release)"
assert_contains "$out" "the row is not ours (held by ns/other/you)" "not ours: names the holder"
assert_eq "$(cat "$FAKE_DIR/released" 2>/dev/null)" "" "not ours: no release call"
out="$(FAKE_REFUSE=1 release)"
assert_contains "$out" "release answered: not_holder: claim '$NAME' is held by member ns/box/me" "refused release: the CLI's reason is kept"
out="$(release)"
assert_eq "$out" "returned" "a normal release is silent"

out="$(FAKE_RELEASE_RC=1 release)"
assert_contains "$out" "; rc 1)" "released: with a non-zero rc is a failed release"
assert_contains "$out" "returned" "a failed release still reaches the note and the clearing under set -e"
out="$(FAKE_LIST=blank release)"
assert_contains "$out" "the answer could not be read" "blank list: unreadable, not gone"
assert_eq "$(cat "$FAKE_DIR/released" 2>/dev/null)" "$NAME" "blank list: the release is tried"
out="$(FAKE_LIST=broken release)"
assert_contains "$out" "the answer could not be read" "one unparsable row: unreadable"
out="$(FAKE_LIST=warned-array release)"
assert_eq "$out" "returned" "warning line plus array: read and released"
assert_eq "$(cat "$FAKE_DIR/released" 2>/dev/null)" "$NAME" "warning line plus array: release call"
out="$(FAKE_LIST=empty-holder release)"
assert_contains "$out" "the row is not ours (held by ns/other/you)" "empty holder is never a match"
assert_eq "$(cat "$FAKE_DIR/released" 2>/dev/null)" "" "empty holder: no release call"
started=$SECONDS
out="$(FAKE_LIST=deaf release)"
took=$((SECONDS - started))
[ "$took" -lt 22 ] || fail "a fleet that ignores TERM was not killed: ${took}s"
assert_contains "$out" "lock list query failed (rc " "deaf fleet: recorded as a failed query"

# the reply is read from stdout alone, the reason from stderr alone
out="$(FAKE_RELEASE_STDERR_ONLY=1 release)"
assert_contains "$out" "could not release $NAME" "a released: line on stderr is not the reply"

# a parser that never returns (and ignores TERM) is killed; the release is still tried
cat > "$T/shim/node" <<'NODE'
#!/usr/bin/env bash
trap '' TERM
exec sleep 20
NODE
started=$SECONDS
out="$(PATH="$T/shim:$PATH" AFTER_RUN_SIGNALLED=1 release)"
took=$((SECONDS - started))
[ "$took" -lt 12 ] || fail "a hung list parser was not bounded: ${took}s"
assert_eq "$(cat "$FAKE_DIR/released" 2>/dev/null)" "$NAME" "hung parser: the release is still tried ($out)"
assert_contains "$out" "the answer could not be read, parser rc " "hung parser: recorded as an unreadable list"

# the manifest note that precedes the release is bounded too: a node that hangs everywhere must
# still end in the release
printf '{}\n' > "$T/note.manifest.json"
started=$SECONDS
out="$(PATH="$T/shim:$PATH" AFTER_RUN_SIGNALLED=1 MANIFEST_FILE="$T/note.manifest.json" release)"
took=$((SECONDS - started))
[ "$took" -lt 12 ] || fail "a hung manifest note held up the release: ${took}s"
assert_eq "$(cat "$FAKE_DIR/released" 2>/dev/null)" "$NAME" "hung note: the release is still reached"

# TERM with a janitor that never exits: the lock is let go before the janitor is waited for, on both
# exit paths, well inside the 30s the dispatch entry allows before SIGKILL
for path in cleanup detach; do
  {
    printf '_fleet_run_nolock() { "$@"; }\n'
    cat "$T/release.fn"
    awk '/^oc_plan_drop\(\) \{|^oc_janitor_release\(\) \{/ { p = 1 } p { print } p && /^}/ { p = 0 }' "$REPO_ROOT/scripts/dispatch-hetero.sh"
    if [ "$path" = cleanup ]; then
      awk '/^cleanup\(\) \{/ { p = 1 } p && /^  _ticket_lock_release$/ { print "}"; exit } p { print }' "$REPO_ROOT/scripts/dispatch-hetero.sh"
      printf '_detach_chain_successor_exit_sidecar() { :; }\ntrap cleanup EXIT\non_term() { AFTER_RUN_SIGNALLED=1; exit 143; }\n'
    else
      awk '/^  _detach_signal_exit\(\) \{/ { p = 1 } p { print } p && /^  }/ { exit }' "$REPO_ROOT/scripts/dispatch-hetero.sh"
      printf '_detach_stop_engine() { :; }\ntrap _digest_lock_release EXIT\non_term() { _detach_signal_exit 143; }\n'
    fi
    printf 'DIGEST_LOCK_NAME="%s" DIGEST_LOCK_HOLDER="" OC_PLAN_DIR=""\n' "$NAME"
    printf 'coproc OC_JANITOR { trap "" TERM; exec sleep 60; }\n'
    printf 'OC_JANITOR_WFD="${OC_JANITOR[1]}" OC_JANITOR_RFD="${OC_JANITOR[0]}" OC_JANITOR_WAIT="$OC_JANITOR_PID"\n'
    printf 'sleep 60 </dev/null >/dev/null 2>&1 & napper=$!\n'
    printf "trap 'kill \"\$napper\" 2>/dev/null; on_term' TERM\n"
    printf ': > "%s"\nwait "$napper"\n' "$T/$path.ready"
  } > "$T/$path.sh"
  rm -f "$FAKE_DIR/released"
  bash "$T/$path.sh" >/dev/null 2>&1 &
  harness=$!
  for _ in $(seq 100); do [ -e "$T/$path.ready" ] && break; sleep 0.1; done
  started=$SECONDS
  kill -TERM "$harness"
  for _ in $(seq 60); do [ -s "$FAKE_DIR/released" ] && break; sleep 0.1; done
  assert_eq "$(cat "$FAKE_DIR/released" 2>/dev/null)" "$NAME" "$path path: lock released while the janitor still hangs"
  wait "$harness" 2>/dev/null || true
  took=$((SECONDS - started))
  [ "$took" -lt 20 ] || fail "$path path: a hung janitor held the exit for ${took}s"
done

# 3. the self-held check with a list past the 128 KiB argv limit
RUNS="$T/runs"; mkdir -p "$RUNS"
node -e '
  const fs = require("fs");
  const [file, task] = process.argv.slice(1);
  const rows = [];
  for (let i = 0; i < 1500; i++) rows.push(JSON.stringify({name: "filler/" + i, holder: "x", state: "EXPIRED", mine: false, note: "p".repeat(100)}));
  rows.push(JSON.stringify({name: "digest:" + task, holder: "box", member: "ns/box/me", state: "ACTIVE", mine: true, expires_at: 1750000000}));
  fs.writeFileSync(file, rows.join("\n"));
' "$T/big.jsonl" "$TASK"
[ "$(wc -c < "$T/big.jsonl")" -gt 131072 ] || fail 'fixture: list is not past the argv limit'
manifest() { # <pid> <ended 0|1>
  node -e '
    const [file, task, pid, ended] = process.argv.slice(1);
    const start = 1750000000 - 86400;
    const m = {run_id: "other-run", fleet_task: task, pid: Number(pid), started_epoch: start};
    if (ended === "1") Object.assign(m, {ended_epoch: start + 30, final_status: "committed"});
    require("fs").writeFileSync(file, JSON.stringify(m));
  ' "$RUNS/other-run.manifest.json" "$TASK" "$1" "$2"
}
check() ( # prints "<rc> <dead flag> <busy run>"
  set -uo pipefail
  . "$T/check.fn"
  DIGEST_SELF_BUSY_RUN="" DIGEST_SELF_DEAD_LOCK=0
  rc=0; digest_self_held_check "$(cat "$T/big.jsonl")" "$TASK" this-run "$RUNS" "ns/box/me" || rc=$?
  printf '%s %s %s\n' "$rc" "$DIGEST_SELF_DEAD_LOCK" "$DIGEST_SELF_BUSY_RUN"
)
manifest 2147483646 1
assert_eq "$(check)" "0 1 " "large list, holder run ended and gone: provably dead"
manifest "$$" 0
assert_eq "$(check)" "10 0 other-run" "large list, holder run alive: refused"

finalize_test
