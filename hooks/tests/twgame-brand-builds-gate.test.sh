#!/usr/bin/env bash
# twgame-brand-builds-gate.test.sh -- the enabled external push gate (單 01MAKEBFZJK854C6CSSVZQD2D9).
#
# Pins the registration contract agreed with the twgameproject seat:
#   - the row is enabled=1 in BOTH gates-registry copies, every other field unchanged;
#   - gate-registry.js registry() resolves the id to "run" (and to "skipped_disabled"
#     when the enabled bit is 0 -- negative control, red before green);
#   - the note CLI records allow/block for the id and refuses unregistered ids;
#   - the counterpart pre-push convention, simulated with a fake repo and a fake
#     checker script: the wrapper calls checker <base> <commit> <records-dir> and
#     exits 0 on rc 0 (allow), 1 on rc 1 (missing record, block), and 0 with one
#     stderr warning on rc 2 or a missing checker (checker broken, allow). A push
#     is never blocked by a broken or missing checker, and the note call records
#     from the fake repo's cwd -- the table travels with the plugin, not the repo.
set -euo pipefail
hooks=$(cd "$(dirname "$0")/.." && pwd)
root=$(cd "$hooks/.." && pwd)
box=$(mktemp -d -t "twgame-brand-builds-XXXXXX")
trap 'rm -rf "$box"' EXIT
export HOME="$box/home" XDG_STATE_HOME="$box/state" CLAUDE_PLUGIN_ROOT="$box"
export FLEET_SEAT=fixture AUTOPILOT_GUARD_STATS=off
unset AUTOPILOT_GATE_EVENTS
mkdir -p "$HOME" "$box/hooks" "$box/state"
cp -R "$hooks/_shared" "$box/hooks/"
# The sandbox gets the REAL table: the registration must be live as committed.
cp "$hooks/gates-registry.tsv" "$box/hooks/gates-registry.tsv"
registry="$box/hooks/gates-registry.tsv"
events="$XDG_STATE_HOME/autopilot/gate-events.jsonl"
id=twgame-brand-builds

failures=0
pass() { echo "PASS $1"; }
fail() { echo "FAIL $1"; failures=$((failures+1)); }

# ── 1. the committed row: enabled=1, every other field at its registration value ──
expected_row=$'twgame-brand-builds\ttwgameproject\t01MAKEBFZJK854C6CSSVZQD2D9\t2026-12-25\t2027-01-08\t1\t0\ttwgameproject\tscript\tscripts/check-brand-builds.sh'
for file in "$hooks/gates-registry.tsv" "$root/platforms/codex/plugin/hooks/gates-registry.tsv"; do
  if grep -qx "$expected_row" "$file"; then
    pass "row enabled=1 verbatim: $file"
  else
    fail "row enabled=1 verbatim: $file"
  fi
done
if diff -q "$hooks/gates-registry.tsv" "$root/platforms/codex/plugin/hooks/gates-registry.tsv" >/dev/null; then
  pass "codex mirror identical to source table"
else
  fail "codex mirror identical to source table"
fi
# Exactly one row for the id in each file (no duplicate registration).
for file in "$hooks/gates-registry.tsv" "$root/platforms/codex/plugin/hooks/gates-registry.tsv"; do
  count=$(grep -c $'^twgame-brand-builds\t' "$file" || true)
  [[ $count == 1 ]] && pass "single row: $file" || fail "single row: $file (count=$count)"
done

# ── 2. registry() resolves the id to "run" ──────────────────────────────────
resolve() {
  node - "$box" "$id" <<'JS'
const [dir, id] = process.argv.slice(2); // node - puts the "-" at argv[1]
const { registry } = require(`${dir}/hooks/_shared/gate-registry.js`);
// Fixed "today" inside the 2026-12-25..2027-01-08 window: the assertion must not
// flip to skipped_expired when the row's natural expiry passes.
console.log(registry(`${dir}/hooks`, '2026-12-26')(id));
JS
}
[[ $(resolve "$box") == run ]] && pass "registry() says run" || fail "registry() says run"
# Negative control: with enabled=0 the same lookup says skipped_disabled (red before green).
sed $'s/\t1\t0\ttwgameproject\tscript/\t0\t0\ttwgameproject\tscript/' "$registry" > "$box/disabled.tsv"
cp "$registry" "$box/hooks/gates-registry.tsv.keep"
cp "$box/disabled.tsv" "$registry"
[[ $(resolve "$box") == skipped_disabled ]] && pass "negative control: enabled=0 reads skipped_disabled" || fail "negative control: enabled=0 reads skipped_disabled"
cp "$box/hooks/gates-registry.tsv.keep" "$registry"

# ── 3. note records the verdicts for this id ───────────────────────────────
note_rc() { # note_rc <result> -> prints rc, runs from the fake repo cwd below
  (cd "$1" && node "$box/hooks/_shared/gate-registry.js" note "$id" "$2" >/dev/null 2>&1 || echo $?)
}
last_result() {
  node - "$events" <<'JS'
const fs = require('fs');
try {
  const lines = fs.readFileSync(process.argv[2], 'utf8').split('\n').filter(Boolean); // argv[1] is "-"
  console.log(JSON.parse(lines[lines.length - 1]).result);
} catch { console.log('none'); }
JS
}
fake_repo="$box/fake-repo"
mkdir -p "$fake_repo/scripts"
last_result_before=$(last_result)
out=$(note_rc "$fake_repo" block)
rc=$([[ -n $out ]] && echo "$out" || echo 0)
[[ $rc == 0 ]] && pass "note block exits 0" || fail "note block exits 0 (got $rc)"
[[ $(last_result) == deny && $(last_result) != "$last_result_before" ]] && pass "note block writes a deny row" || fail "note block writes a deny row"
out=$(note_rc "$fake_repo" allow)
rc=$([[ -n $out ]] && echo "$out" || echo 0)
[[ $rc == 0 ]] && pass "note allow exits 0" || fail "note allow exits 0 (got $rc)"
[[ $(last_result) == allow ]] && pass "note allow writes an allow row" || fail "note allow writes an allow row"
# Negative control: an unregistered id is refused with rc 2.
out=$( (cd "$fake_repo" && node "$box/hooks/_shared/gate-registry.js" note no-such-gate allow >/dev/null 2>&1) || echo $? )
[[ $out == 2 ]] && pass "negative control: unregistered id exits 2" || fail "negative control: unregistered id exits 2 (got $out)"

# ── 4. the counterpart convention, simulated with a fake repo + fake checker ──
# The wrapper below stands in for the twgameproject pre-push hook: it calls its
# checker with <base> <commit> <records-dir> and treats rc 0 as allow, rc 1 as
# block, rc 2 and a missing checker as allow-with-warning. The note call goes to
# the plugin table from the fake repo's cwd (pushing from another repo).
cat > "$fake_repo/pre-push" <<'WRAP'
#!/bin/sh
# Fake counterpart pre-push wrapper (test fixture, agreed convention 01MAKEBFZJK854C6CSSVZQD2D9).
set -u
base=$1 commit=$2 records=$3
note="$CLAUDE_PLUGIN_ROOT/hooks/_shared/gate-registry.js"
checker="$PWD/scripts/check-brand-builds.sh"
if [ ! -f "$checker" ]; then
  printf '%s\n' "twgs-build-records: checker script missing, allowing with warning" >&2
  exit 0
fi
"$checker" "$base" "$commit" "$records"
rc=$?
case $rc in
  0) node "$note" note twgame-brand-builds allow >/dev/null 2>&1 || true
     exit 0 ;;
  1) node "$note" note twgame-brand-builds block >/dev/null 2>&1 || true
     exit 1 ;;
  2) printf '%s\n' "twgs-build-records: checker broken (rc 2), allowing with warning" >&2
     exit 0 ;;
  *) printf '%s\n' "twgs-build-records: unknown checker rc $rc, allowing with warning" >&2
     exit 0 ;;
esac
WRAP
chmod +x "$fake_repo/pre-push"
cat > "$fake_repo/scripts/check-brand-builds.sh" <<'CHECK'
#!/bin/sh
# Fake checker: exits with $FAKE_CHECKER_RC after "recording" one record file.
echo "record $(date +%s)" >> "$3/push.log"
exit "${FAKE_CHECKER_RC:-0}"
CHECK
chmod +x "$fake_repo/scripts/check-brand-builds.sh"

run_push() { # run_push <rc|missing> ; prints rc, captures stderr in $box/push.err
  local rc_case=$1
  rm -f "$events" "$fake_repo/records"/push.log
  mkdir -p "$fake_repo/records"
  if [[ $rc_case == missing ]]; then
    mv "$fake_repo/scripts/check-brand-builds.sh" "$fake_repo/scripts/checker.hidden"
  else
    FAKE_CHECKER_RC=$rc_case
  fi
  (cd "$fake_repo" && CLAUDE_PLUGIN_ROOT="$box" FAKE_CHECKER_RC="${FAKE_CHECKER_RC:-0}" \
    ./pre-push main~1 main "$fake_repo/records") >"$box/push.out" 2>"$box/push.err"
  local rc=$?
  if [[ $rc_case == missing ]]; then
    mv "$fake_repo/scripts/checker.hidden" "$fake_repo/scripts/check-brand-builds.sh"
  fi
  echo "$rc"
}

for case in 0 1 2 missing; do
  rc=$(run_push "$case")
  case $case in
    0)
      [[ $rc == 0 ]] && pass "checker rc 0 passes" || fail "checker rc 0 passes (got $rc)"
      [[ $(last_result) == allow ]] && pass "checker rc 0 records allow" || fail "checker rc 0 records allow"
      [[ ! -s "$box/push.err" ]] && pass "checker rc 0 is quiet" || fail "checker rc 0 is quiet"
      ;;
    1)
      [[ $rc == 1 ]] && pass "checker rc 1 blocks" || fail "checker rc 1 blocks (got $rc)"
      [[ $(last_result) == deny ]] && pass "checker rc 1 records block" || fail "checker rc 1 records block"
      ;;
    2)
      [[ $rc == 0 ]] && pass "checker rc 2 passes" || fail "checker rc 2 passes (got $rc)"
      grep -q "warning" "$box/push.err" && pass "checker rc 2 warns on stderr" || fail "checker rc 2 warns on stderr"
      [[ $(last_result) == none ]] && pass "checker rc 2 records no verdict" || fail "checker rc 2 records no verdict"
      ;;
    missing)
      [[ $rc == 0 ]] && pass "missing checker passes (no false block)" || fail "missing checker passes (got $rc)"
      grep -q "warning" "$box/push.err" && pass "missing checker warns on stderr" || fail "missing checker warns on stderr"
      [[ $(last_result) == none ]] && pass "missing checker records no verdict" || fail "missing checker records no verdict"
      ;;
  esac
done

[[ $failures == 0 ]] || { echo "twgame-brand-builds-gate.test.sh: $failures failure(s)"; exit 1; }
echo "twgame-brand-builds-gate.test.sh: all green"
