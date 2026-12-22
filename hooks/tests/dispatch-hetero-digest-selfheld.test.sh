#!/usr/bin/env bash
# suite-timeout-secs: 420
# dispatch-hetero-digest-selfheld.test.sh — a digest:<ticket> lock held by the SAME seat
# must not mask a second live dispatch. `fleet lock acquire` answers `acquired:` for a
# same-member re-acquire (hub-verified), indistinguishable from a fresh take, so
# dispatch-hetero's digest block pre-lists before acquiring and splits the two cases
# with the runs-dir manifests (the same non-terminal + kill -0 liveness judgment
# dispatch-refill.sh's live_running_run uses):
#   1. same seat, DIFFERENT run_id, holder's manifest live (non-terminal, pid alive)
#      -> the second dispatch REFUSES: lane_busy, exit 0, holder run_id and pid named,
#         no runner started, no branch created;
#   2. same seat, SAME run_id (a continuation re-acquiring its own lock)
#      -> proceeds (the re-exec refresh path);
#   3. same seat, different run_id, holder's pid GONE
#      -> proceeds: the stale/legacy lock is taken over by the acquire;
#      reverse probe: a copy whose liveness judgment is pinned always-alive
#      refuses the same dead-pid fixture;
#   4. --allow-parallel
#      -> proceeds regardless (the whole digest block stays gated off);
#      reverse probe: the same live-holder fixture without --allow-parallel
#      refuses;
#   5. negative control (evidence-discipline §58): a mutated copy with the pre-acquire
#      check removed lets case 1 start the runner beside the live same-seat lock — red.
#   unit: stop_dispatch_tree kills a TERM-ignoring child whose parent already
#      died on TERM (the retained target list across the KILL round).
# Scratch under the worktree's .t/; the fake fleet is the only fleet ever seen
# (AUTOPILOT_FLEET_BIN), the runs dir is pinned to scratch (AUTOPILOT_DISPATCH_RUNS_DIR),
# and a fake sleep-30 process plays the holder's pid — nothing reaches the real hub
# or a real model.
. "$(dirname "$0")/lib.sh"
install_cli_sentinels
unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_DISPATCH_DEPTH GIT_CONFIG_COUNT GIT_ALLOW_PROTOCOL
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_CONFIG_NOSYSTEM=1 AUTOPILOT_GROK_EFFORT_PROBE=0 WORKER_MOUNT_FORCE_MODE=no_root
T_ROOT="$REPO_ROOT/.t/dispatch-hetero-digest-selfheld.$$"
mkdir -p "$T_ROOT"
mut_a="$REPO_ROOT/scripts/.dispatch-hetero-no-selfheld-a.$$.sh"
mut_b="$REPO_ROOT/scripts/.dispatch-hetero-always-alive-b.$$.sh"
trap 'rm -f "$mut_a" "$mut_b"; rm -rf "$T_ROOT"' EXIT
export TMPDIR="$T_ROOT/tmp"; mkdir -p "$TMPDIR"
export AUTOPILOT_ORPHAN_STATE_DIR="$TEST_TMP/orphans"; mkdir -p "$AUTOPILOT_ORPHAN_STATE_DIR"; chmod 700 "$AUTOPILOT_ORPHAN_STATE_DIR"
export XDG_RUNTIME_DIR="$T_ROOT/runtime"; mkdir -p "$XDG_RUNTIME_DIR"; chmod 700 "$XDG_RUNTIME_DIR"
export AUTOPILOT_TICKET_LOCK_DIR="$T_ROOT/locks"; mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"; chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
export ENGINE_CAPABILITY_DIR="$TEST_TMP/cap" AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session"
mkdir -p "$ENGINE_CAPABILITY_DIR" "$AUTOPILOT_SESSION_MODE_DIR" "$TEST_TMP/repo"
git -C "$TEST_TMP/repo" init -q -b develop
git -C "$TEST_TMP/repo" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
printf 'make change\n' > "$TEST_TMP/prompt"
DL_STARTED_FILE="$TEST_TMP/started"
printf '#!/usr/bin/env bash\nprintf "started\\n" >> %q\nsleep 30\n' "$DL_STARTED_FILE" > "$TEST_TMP/runner"
chmod +x "$TEST_TMP/runner"
: > "$DL_STARTED_FILE"

# A valid 26-char Crockford ULID — the digest name grammar is ^digest:[0-9A-HJKMNP-TV-Z]{26}$.
TASK=01MA3KT48NYV9H48F120K2QM96
RUNS_DIR="$T_ROOT/runs"; mkdir -p "$RUNS_DIR"
export AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS_DIR"

# ---- stateful fake fleet: same-member re-acquire is idempotent (the real hub behaviour) ------
export FAKE_DIR="$T_ROOT/fakefleet"; mkdir -p "$FAKE_DIR"
: > "$FAKE_DIR/locks"
cat > "$FAKE_DIR/fleet" <<'FLEET'
#!/usr/bin/env bash
state="$FAKE_DIR/locks"
me="${FAKE_MEMBER:-direct}"
case "$1 $2" in
  'lock acquire')
    name="$3"
    [ -f "$state" ] || : > "$state"
    holder="$(awk -v n="$name" '$1 == n { print $2; exit }' "$state" 2>/dev/null)"
    if [ -n "$holder" ] && [ "$holder" != "$me" ]; then
      printf 'fleet lock: %s is held by %s\n' "$name" "$holder" >&2
      exit 1
    fi
    [ -n "$holder" ] || printf '%s %s\n' "$name" "$me" >> "$state"   # same-member re-acquire: idempotent
    printf 'acquired: %s holder=%s ttl=86400s\n' "$name" "$me"
    exit 0
    ;;
  'lock release')
    name="$3"
    if [ -f "$state" ]; then
      grep -v "^$name " "$state" > "$state.tmp" 2>/dev/null || : > "$state.tmp"
      mv "$state.tmp" "$state" 2>/dev/null || true
    fi
    printf 'released: %s\n' "$name"
    exit 0
    ;;
  'lock list')
    if [ -f "$state" ]; then
      while read -r n h; do
        mine=false; [ "$h" = "$me" ] && mine=true
        [ -n "$n" ] && printf '{"name":"%s","holder":"%s","state":"ACTIVE","mine":%s}\n' "$n" "$h" "$mine"
      done < "$state"
    fi
    exit 0
    ;;
esac
exit 1
FLEET
chmod +x "$FAKE_DIR/fleet"

# One dispatch of $TASK, run in a distinct per-case ticket-lock dir so only the
# digest check (not the local flock) can stop it. Backgrounded via exec so $!
# is the timeout wrapper itself; callers kill/wait it explicitly.
run_case() { # <branch> <run-id> <lock-dir> [extra args...]
  local branch="$1" run_id="$2" lock_dir="$3"; shift 3
  (cd "$TEST_TMP/repo" && exec env AUTOPILOT_FLEET_BIN="$FAKE_DIR/fleet" \
    AUTOPILOT_FLEET_TASK="$TASK" AUTOPILOT_TICKET_LOCK_DIR="$lock_dir" \
    timeout 60 "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --runner grok \
    --pin-reason test --model grok-4.5 --effort high --grok-bin "$TEST_TMP/runner" \
    --branch "$branch" --run-id "$run_id" --prompt-file "$TEST_TMP/prompt" \
    --timeout 50s "$@")
}

wait_for() { # <secs> <cmd...> — bounded poll, returns the cmd's final status
  local i=0 n=$(( $1 * 10 )); shift
  while [ "$i" -lt "$n" ]; do
    if "$@"; then return 0; fi
    i=$((i + 1)); sleep 0.1
  done
  "$@"
}

assert_started() { # <label> <seconds>
  : > "$DL_STARTED_FILE"
  wait_for "$2" grep -q '^started' "$DL_STARTED_FILE" \
    || { echo "FAIL $1: lane never reached the runner" >&2; return 1; }
}

assert_lock_listed() { # <label> — the fake fleet's lock list must name digest:$TASK
  FAKE_MEMBER=direct "$FAKE_DIR/fleet" lock list --json 2>/dev/null | grep -q '"name":"digest:'"$TASK"'"' \
    || { echo "FAIL $1: digest:$TASK not in the fake fleet lock list" >&2; FAKE_MEMBER=direct "$FAKE_DIR/fleet" lock list --json >&2 2>/dev/null || true; return 1; }
}

# Mutate a copy of dispatch-hetero.sh with the node -e block's liveness
# judgment pinned to always-alive: `if (!alive(pid)) continue;` becomes a
# tautology. The copy asserts exactly one hit before writing, so a drifted
# source fails loudly instead of silently testing the unmutated script.
make_always_alive_copy() { # <dst>
  node -e '
    const fs = require("fs");
    const [src, dst, from, to] = process.argv.slice(1);
    const text = fs.readFileSync(src, "utf8");
    if (text.split(from).length - 1 !== 1) { console.error("control: pattern count " + (text.split(from).length - 1)); process.exit(1); }
    fs.writeFileSync(dst, text.replace(from, to));
  ' "$REPO_ROOT/scripts/dispatch-hetero.sh" "$1" 'if (!alive(pid)) continue;' 'if (false) continue;' \
    || { echo 'FAIL control: always-alive mutation not found' >&2; exit 1; }
  [ -s "$1" ] && cmp -s "$REPO_ROOT/scripts/dispatch-hetero.sh" "$1" && { echo 'FAIL control: always-alive copy is identical to the source' >&2; exit 1; }
  grep -q 'if (false) continue;' "$1" || { echo 'FAIL control: always-alive copy lacks the mutated line' >&2; exit 1; }
}

# Print the descendants of <pid>, parents before children (BFS over ps).
# Taken BEFORE signalling: a setsid-escaped worker stays a descendant until
# its parent dies, so the set must be collected while the tree is intact.
descendants_of() { # <pid>
  ps -eo pid=,ppid= 2>/dev/null | awk -v root="$1" '
    { pid[$1] = 1; parent[$1] = $2 }
    END {
      seen[root] = 1; n = 1; q[1] = root
      for (i = 1; i <= n; i++)
        for (p in pid)
          if (parent[p] == q[i] && !(p in seen)) { seen[p] = 1; n++; q[n] = p }
      for (i = 2; i <= n; i++) print q[i]
    }'
}

# 0 if any of <pid...> is alive (exists and is not a zombie).
_tree_alive() { # <pid...>
  local t st
  for t in "$@"; do
    st="$(ps -o stat= -p "$t" 2>/dev/null | tr -d ' ')"
    [ -n "$st" ] && case "$st" in Z*) ;; *) return 0 ;; esac
  done
  return 1
}

# descendants_of prints one pid per line. descendants_with_start prints
# "<pid> <start_ticks>" (field 22 of /proc/<pid>/stat, Linux-only; ps has no
# starttime field, and ps is the source descendants_of uses).
descendants_with_start() { # <pid>
  local p start
  descendants_of "$1" | while IFS= read -r p; do
    start="$(awk '{print $22}' "/proc/$p/stat" 2>/dev/null || true)"
    [ -n "$start" ] && printf '%s %s\n' "$p" "$start"
  done
}

# A pid is a collected target only while /proc still shows the start ticks
# recorded at collection time; a recycled pid number must never be signalled.
_is_target_alive() { # <pid> <start_ticks>
  local now st
  now="$(awk '{print $22}' "/proc/$1/stat" 2>/dev/null || true)"
  [ "$now" = "$2" ] || return 1
  st="$(ps -o stat= -p "$1" 2>/dev/null | tr -d ' ')"
  [ -n "$st" ] && case "$st" in Z*) return 1 ;; *) return 0 ;; esac
  return 1
}

# Stop a background dispatch (a `timeout` wrapper from run_case, or the same
# `( ... ) &` shape) together with its whole descendant tree, wait (bounded)
# until every process is really gone, then drop this run's manifest from the
# scratch runs dir so the next case's pre-acquire scan cannot mistake it for
# a live holder. TERM first, KILL after a bounded grace; still alive after
# the KILL grace => FAIL, printing the survivors. Returns 0 only when the
# tree is dead and the manifest is gone.
# The target list is declared OUTSIDE the signal loop: a child reparented to
# pid 1 when its parent dies on TERM is invisible to a fresh descendants_of
# scan, so the KILL round must signal the targets collected in the TERM round
# (with new descendants merged in, still-live entries kept). Every target
# carries its start ticks, re-checked before each signal and liveness read.
stop_dispatch_tree() { # <label> <pid> <run-id>
  local label="$1" pid="$2" run_id="$3" sig t start pgid i entry p s
  local -a targets=() starts=()
  local -A known=()
  case "$pid" in ''|*[!0-9]*) echo "FAIL $label: no dispatch pid to stop" >&2; return 1 ;; esac
  start="$(awk '{print $22}' "/proc/$pid/stat" 2>/dev/null || true)"
  [ -n "$start" ] && { targets+=("$pid"); starts+=("$start"); known["$pid"]="$start"; }
  for sig in TERM KILL; do
    # Merge in descendants collected so far (still-live known targets stay).
    while IFS=' ' read -r p s; do
      [ -n "$p" ] && [ -n "$s" ] || continue
      [ -n "${known[$p]:-}" ] || { targets+=("$p"); starts+=("$s"); known["$p"]="$s"; }
    done < <(descendants_with_start "$pid")
    for ((i = 0; i < ${#targets[@]}; i++)); do
      t="${targets[i]}"
      [ "$t" != "$$" ] || continue
      _is_target_alive "$t" "${starts[i]}" && kill -"$sig" "$t" 2>/dev/null || true
    done
    # A leader that is its own process-group leader takes the group too.
    pgid="$(ps -o pgid= -p "$pid" 2>/dev/null | tr -d ' ')"
    if [ -n "$pgid" ] && [ "$pgid" = "$pid" ]; then kill -"$sig" -- "-$pid" 2>/dev/null || true; fi
    # Bounded wait for the whole tree to disappear; re-scan each round so a
    # child forked mid-teardown is caught too. The root's own pgid check
    # above is enough for the group case; targets are tracked by start ticks.
    for ((i = 0; i < 40; i++)); do
      local alive_now=0
      for ((j = 0; j < ${#targets[@]}; j++)); do
        _is_target_alive "${targets[j]}" "${starts[j]}" && alive_now=1 && break
      done
      [ "$alive_now" = 0 ] && break
      sleep 0.1
    done
    local -a survivors=()
    for ((i = 0; i < ${#targets[@]}; i++)); do
      _is_target_alive "${targets[i]}" "${starts[i]}" && survivors+=("${targets[i]}")
    done
    if [ "${#survivors[@]}" -gt 0 ]; then
      [ "$sig" = "KILL" ] && { echo "FAIL $label: dispatch tree (pid $pid) still alive after KILL: ${survivors[*]}" >&2; return 1; }
      continue
    fi
    break
  done
  wait "$pid" 2>/dev/null || true
  rm -f "$RUNS_DIR/$run_id.manifest.json" "$RUNS_DIR/$run_id.manifest.json.tmp."* 2>/dev/null || true
  if [ -e "$RUNS_DIR/$run_id.manifest.json" ]; then
    echo "FAIL $label: manifest for $run_id still present after teardown" >&2; return 1
  fi
  return 0
}

# Fixture: a fake holder process (sleep 30) whose manifest claims the ticket for
# $1 as run $2 with $3 as its pid field. The pid is chosen by the caller.
write_holder_manifest() { # <run-id> <pid>
  printf '{ "run_id": "%s", "pid": %s, "ended_at": null, "final_status": null, "fleet_task": "%s" }\n' \
    "$1" "$2" "$TASK" > "$RUNS_DIR/$1.manifest.json"
}


# ---- stop_dispatch_tree unit: parent dies on TERM, child ignores TERM --------------
# The child must still be killed: it is collected in the TERM round and must
# survive in the target list into the KILL round. A temporary copy of the
# helper functions with the declaration moved back into the loop must turn
# this red, then is deleted. (The helper functions are extracted, not the
# whole test file, which would re-run every case.)
unit_fake_tree() { # <helper-file> — run stop_dispatch_tree against a fake parent
  (
    RUNS_DIR="$T_ROOT/unit-runs"; mkdir -p "$RUNS_DIR"
    . "$1"
    child_file="$T_ROOT/unit-child.$$"; : > "$child_file"
    bash -c '
      trap "exit 0" TERM
      bash -c '\''trap "" TERM; sleep 60'\'' &
      printf "%s\n" "$!" > "$1"
      wait "$!" 2>/dev/null || true
    ' _ "$child_file" &
    parent=$!
    wait_for 20 test -s "$child_file" && wait_for 20 kill -0 "$parent" || exit 1
    child="$(cat "$child_file")"
    wait_for 20 kill -0 "$child" || exit 1
    # Give the parent time to actually exec bash (trap armed) before TERM.
    sleep 0.2
    stop_dispatch_tree 'unit' "$parent" 'unit-run' || exit 1
    if kill -0 "$child" 2>/dev/null; then
      st="$(ps -o stat= -p "$child" 2>/dev/null | tr -d ' ')"
      case "$st" in Z*) ;; *) exit 1 ;; esac
    fi
    wait "$parent" 2>/dev/null || true
    wait "$child" 2>/dev/null || true
  )
}
unit_src="$REPO_ROOT/hooks/tests/dispatch-hetero-digest-selfheld.test.sh"
unit_helpers="$T_ROOT/unit-helpers.$$"
unit_mut="$T_ROOT/unit-stop-dispatch-broken.$$"
awk '/^descendants_of\(\) \{/, /^# ---- stop_dispatch_tree unit:/ { if ($0 !~ /^# ---- stop_dispatch_tree unit:/) print }' "$unit_src" > "$unit_helpers"
grep -q '^stop_dispatch_tree() {' "$unit_helpers" || { echo 'FAIL unit: helper extraction failed' >&2; exit 1; }
unit_fake_tree "$unit_helpers" || { echo 'FAIL unit: TERM-ignoring child survived stop_dispatch_tree' >&2; exit 1; }
echo 'unit ok: stop_dispatch_tree kills a TERM-ignoring child whose parent died on TERM'
node -e '
  const fs = require("fs");
  const [src, dst] = process.argv.slice(1);
  let text = fs.readFileSync(src, "utf8");
  const decl = "  local -a targets=() starts=()\n  local -A known=()\n";
  const inLoop = "    local -a targets=(\"$pid\")\n    local -A known=()\n";
  if (!text.includes(decl) || !text.includes("for sig in TERM KILL; do")) { console.error("unit control: anchors missing"); process.exit(1); }
  text = text.replace(decl, "");
  text = text.replace("  for sig in TERM KILL; do\n", "  for sig in TERM KILL; do\n" + inLoop);
  fs.writeFileSync(dst, text);
' "$unit_helpers" "$unit_mut" || { echo 'FAIL unit control: broken-copy mutation failed' >&2; exit 1; }
if grep -q 'local -a targets=() starts=()' "$unit_mut" || ! grep -q 'local -a targets=("$pid")' "$unit_mut"; then
  echo 'FAIL unit control: broken copy not mutated as intended' >&2; exit 1
fi
if unit_fake_tree "$unit_mut"; then
  echo 'FAIL unit control: broken copy (list reset inside loop) still passed — test does not catch the bug' >&2
  exit 1
fi
echo 'unit reverse ok: broken copy (list reset inside loop) is red'
rm -f "$unit_helpers" "$unit_mut"

# ---- 1. same seat, different run_id, holder alive -> REFUSE ----------------------------------
sleep 30 & HOLDER_PID=$!
write_holder_manifest holder-run-1 "$HOLDER_PID"
FAKE_MEMBER=direct "$FAKE_DIR/fleet" lock acquire "digest:$TASK" --ttl 86400 >/dev/null \
  || { echo 'FAIL fixture: same-seat pre-hold failed' >&2; exit 1; }
: > "$DL_STARTED_FILE"
mkdir -m 700 "$T_ROOT/locks-1"
(cd "$TEST_TMP/repo" && AUTOPILOT_FLEET_BIN="$FAKE_DIR/fleet" AUTOPILOT_FLEET_TASK="$TASK" \
  AUTOPILOT_TICKET_LOCK_DIR="$T_ROOT/locks-1" \
  timeout 60 "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --runner grok \
  --pin-reason test --model grok-4.5 --effort high --grok-bin "$TEST_TMP/runner" \
  --branch feat/selfheld1 --run-id second-run-1 --prompt-file "$TEST_TMP/prompt" --timeout 50s) \
  > "$TEST_TMP/selfheld1.out" 2> "$TEST_TMP/selfheld1.err"
[ $? -eq 0 ] || { echo 'FAIL case 1: refused dispatch did not exit 0' >&2; cat "$TEST_TMP/selfheld1.out" "$TEST_TMP/selfheld1.err" >&2; exit 1; }
node -e '
  const fs = require("fs");
  const rows = fs.readFileSync(process.argv[1], "utf8").trim().split("\n");
  const x = JSON.parse(rows[0]);
  if (rows.length !== 1 || x.status !== "lane_busy" || x.task !== process.argv[2] ||
      x.holder_run_id !== "holder-run-1" || Number(x.holder_pid) !== Number(process.argv[3])) process.exit(1);
' "$TEST_TMP/selfheld1.out" "$TASK" "$HOLDER_PID" \
  || { echo 'FAIL case 1: refusal did not name the holder run_id and pid' >&2; cat "$TEST_TMP/selfheld1.out" "$TEST_TMP/selfheld1.err" >&2; exit 1; }
grep -q "holder-run-1" "$TEST_TMP/selfheld1.err" && grep -q "pid $HOLDER_PID" "$TEST_TMP/selfheld1.err" \
  || { echo 'FAIL case 1: stderr did not print the holder run and pid' >&2; cat "$TEST_TMP/selfheld1.err" >&2; exit 1; }
[ "$(grep -c '^started' "$DL_STARTED_FILE" || true)" = "0" ] \
  || { echo 'FAIL case 1: refused dispatch started a runner' >&2; exit 1; }
if git -C "$TEST_TMP/repo" show-ref --verify --quiet refs/heads/feat/selfheld1; then
  echo 'FAIL case 1: refused dispatch created its branch' >&2; exit 1
fi
echo 'case 1 ok: same seat, different live run_id refused with holder run_id and pid'

# ---- 2. same seat, SAME run_id (continuation re-acquiring its own lock) -> proceed -----------
mkdir -m 700 "$T_ROOT/locks-2"
run_case feat/selfheld2 holder-run-1 "$T_ROOT/locks-2" \
  > "$TEST_TMP/selfheld2.out" 2> "$TEST_TMP/selfheld2.err" &
SELF2=$!
assert_started 'case 2' 60 || { cat "$TEST_TMP/selfheld2.out" "$TEST_TMP/selfheld2.err" >&2; stop_dispatch_tree 'case 2' "$SELF2" holder-run-1 || true; exit 1; }
echo 'case 2 ok: same run_id continuation refreshed its own lock'
stop_dispatch_tree 'case 2' "$SELF2" holder-run-1 || exit 1
git -C "$TEST_TMP/repo" branch -D feat/selfheld2 >/dev/null 2>&1 || true

# ---- 3. same seat, different run_id, holder pid GONE -> proceed (takeover) -------------------
# Isolate: the case-1 holder is done — kill its process and drop its manifest, so
# only the dead-pid fixture below can be seen by the pre-acquire check.
kill "$HOLDER_PID" 2>/dev/null || true; wait "$HOLDER_PID" 2>/dev/null || true
rm -f "$RUNS_DIR/holder-run-1.manifest.json"
# The holder manifest still claims the run (non-terminal), but its pid is dead:
# the stale lock is refreshed by the acquire, exactly the legacy takeover path.
# Use a just-reaped child for a pid that is certainly gone.
sleep 0.1 & DEAD_PID=$!; wait "$DEAD_PID" 2>/dev/null || true
write_holder_manifest holder-run-3 "$DEAD_PID"
# Case 2 released the lock on exit, so re-hold it with the fake fleet and
# assert the pre-hold landed before dispatching — without this the pre-acquire
# check sees no self-held row and case 3 tests nothing.
FAKE_MEMBER=direct "$FAKE_DIR/fleet" lock acquire "digest:$TASK" --ttl 86400 >/dev/null \
  || { echo 'FAIL fixture: case 3 pre-hold failed' >&2; exit 1; }
assert_lock_listed 'case 3' || exit 1
mkdir -m 700 "$T_ROOT/locks-3"
run_case feat/selfheld3 third-run-3 "$T_ROOT/locks-3" \
  > "$TEST_TMP/selfheld3.out" 2> "$TEST_TMP/selfheld3.err" &
SELF3=$!
assert_started 'case 3' 60 || { cat "$TEST_TMP/selfheld3.out" "$TEST_TMP/selfheld3.err" >&2; stop_dispatch_tree 'case 3' "$SELF3" third-run-3 || true; exit 1; }
echo 'case 3 ok: dead holder pid taken over'
stop_dispatch_tree 'case 3' "$SELF3" third-run-3 || exit 1
git -C "$TEST_TMP/repo" branch -D feat/selfheld3 >/dev/null 2>&1 || true
# Reverse probe: with the liveness judgment pinned to always-alive, the same
# dead-pid fixture must now REFUSE — the runner must never start.
# Case 3's teardown may have released the digest lock, so re-acquire it and
# assert it landed before the reverse probe — without this the always-alive
# copy sees no self-held row and the probe tests nothing.
FAKE_MEMBER=direct "$FAKE_DIR/fleet" lock acquire "digest:$TASK" --ttl 86400 >/dev/null \
  || { echo 'FAIL fixture: case 3 reverse pre-hold failed' >&2; exit 1; }
assert_lock_listed 'case 3 reverse' || exit 1
make_always_alive_copy "$mut_b"
: > "$DL_STARTED_FILE"
mkdir -m 700 "$T_ROOT/locks-3b"
(cd "$TEST_TMP/repo" && exec env AUTOPILOT_FLEET_BIN="$FAKE_DIR/fleet" \
  AUTOPILOT_FLEET_TASK="$TASK" AUTOPILOT_TICKET_LOCK_DIR="$T_ROOT/locks-3b" \
  timeout 60 bash "$mut_b" --no-verify-tip --runner grok \
  --pin-reason test --model grok-4.5 --effort high --grok-bin "$TEST_TMP/runner" \
  --branch feat/selfheld3b --run-id third-run-3b --prompt-file "$TEST_TMP/prompt" --timeout 50s) \
  > "$TEST_TMP/selfheld3b.out" 2> "$TEST_TMP/selfheld3b.err"
[ $? -eq 0 ] || { echo 'FAIL case 3 reverse: always-alive copy did not exit 0' >&2; cat "$TEST_TMP/selfheld3b.out" "$TEST_TMP/selfheld3b.err" >&2; exit 1; }
node -e '
  const fs = require("fs");
  const rows = fs.readFileSync(process.argv[1], "utf8").trim().split("\n");
  const x = JSON.parse(rows[0]);
  if (rows.length !== 1 || x.status !== "lane_busy" || x.task !== process.argv[2] ||
      x.holder_run_id !== "holder-run-3" || Number(x.holder_pid) !== Number(process.argv[3])) process.exit(1);
' "$TEST_TMP/selfheld3b.out" "$TASK" "$DEAD_PID" \
  || { echo 'FAIL case 3 reverse: always-alive copy did not refuse naming holder-run-3 and the dead pid' >&2; cat "$TEST_TMP/selfheld3b.out" "$TEST_TMP/selfheld3b.err" >&2; exit 1; }
[ "$(grep -c '^started' "$DL_STARTED_FILE" || true)" = "0" ] \
  || { echo 'FAIL case 3 reverse: always-alive copy started a runner' >&2; exit 1; }
if git -C "$TEST_TMP/repo" show-ref --verify --quiet refs/heads/feat/selfheld3b; then
  echo 'FAIL case 3 reverse: always-alive copy created its branch' >&2; exit 1
fi
echo 'case 3 reverse ok: always-alive copy refuses the dead holder'
rm -f "$RUNS_DIR/holder-run-3.manifest.json"
rm -f "$mut_b"

# ---- 4. --allow-parallel -> proceed regardless of the live same-seat holder ------------------
# Fresh live holder: the case-1 sleep is long dead, so start a new one, write
# its manifest, re-acquire the digest lock, and assert both before dispatching.
sleep 30 & HOLDER_PID=$!
kill -0 "$HOLDER_PID" 2>/dev/null || { echo 'FAIL fixture: case 4 holder not alive' >&2; exit 1; }
write_holder_manifest holder-run-1 "$HOLDER_PID"
FAKE_MEMBER=direct "$FAKE_DIR/fleet" lock acquire "digest:$TASK" --ttl 86400 >/dev/null \
  || { echo 'FAIL fixture: case 4 pre-hold failed' >&2; exit 1; }
assert_lock_listed 'case 4' || exit 1
mkdir -m 700 "$T_ROOT/locks-4"
run_case feat/selfheld4 fourth-run-4 "$T_ROOT/locks-4" --allow-parallel \
  > "$TEST_TMP/selfheld4.out" 2> "$TEST_TMP/selfheld4.err" &
SELF4=$!
assert_started 'case 4' 60 || { cat "$TEST_TMP/selfheld4.out" "$TEST_TMP/selfheld4.err" >&2; stop_dispatch_tree 'case 4' "$SELF4" fourth-run-4 || true; exit 1; }
echo 'case 4 ok: --allow-parallel bypassed the digest check'
stop_dispatch_tree 'case 4' "$SELF4" fourth-run-4 || exit 1
git -C "$TEST_TMP/repo" branch -D feat/selfheld4 >/dev/null 2>&1 || true
# Reverse probe: the same live-holder fixture WITHOUT --allow-parallel must
# REFUSE — no runner, no branch, exit 0 with the holder named. Re-acquire the
# digest lock (case 4's teardown may have released it) and pin the fixture
# before dispatching: the lock must be listed, the holder process must be
# alive, and the runs dir must hold ONLY holder-run-1's manifest for this
# ticket — a leftover live fourth-run-4 manifest would be named instead.
FAKE_MEMBER=direct "$FAKE_DIR/fleet" lock acquire "digest:$TASK" --ttl 86400 >/dev/null \
  || { echo 'FAIL fixture: case 4 reverse pre-hold failed' >&2; exit 1; }
assert_lock_listed 'case 4 reverse' || exit 1
kill -0 "$HOLDER_PID" 2>/dev/null || { echo 'FAIL fixture: case 4 reverse holder not alive' >&2; exit 1; }
node -e '
  const fs = require("fs"), path = require("path");
  const [dir, task, wantRun, wantPid] = process.argv.slice(1);
  let names;
  try { names = fs.readdirSync(dir); } catch (e) { console.error("runs dir unreadable: " + e.message); process.exit(1); }
  const mine = [];
  for (const n of names) {
    if (!n.endsWith(".manifest.json")) continue;
    let m; try { m = JSON.parse(fs.readFileSync(path.join(dir, n), "utf8")); } catch { continue; }
    if (m && m.fleet_task === task) mine.push({ file: n, run_id: m.run_id, pid: m.pid, ended_at: m.ended_at, final_status: m.final_status });
  }
  if (mine.length !== 1 || mine[0].run_id !== wantRun || Number(mine[0].pid) !== Number(wantPid) ||
      mine[0].ended_at !== null || mine[0].final_status !== null) {
    console.error("expected only holder-run-1 live manifest, got: " + JSON.stringify(mine));
    process.exit(1);
  }
' "$RUNS_DIR" "$TASK" holder-run-1 "$HOLDER_PID" \
  || { echo 'FAIL fixture: case 4 reverse runs dir is not exactly holder-run-1' >&2; exit 1; }
: > "$DL_STARTED_FILE"
mkdir -m 700 "$T_ROOT/locks-4b"
(cd "$TEST_TMP/repo" && AUTOPILOT_FLEET_BIN="$FAKE_DIR/fleet" AUTOPILOT_FLEET_TASK="$TASK" \
  AUTOPILOT_TICKET_LOCK_DIR="$T_ROOT/locks-4b" \
  timeout 60 "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --runner grok \
  --pin-reason test --model grok-4.5 --effort high --grok-bin "$TEST_TMP/runner" \
  --branch feat/selfheld4b --run-id fourth-run-4b --prompt-file "$TEST_TMP/prompt" --timeout 50s) \
  > "$TEST_TMP/selfheld4b.out" 2> "$TEST_TMP/selfheld4b.err"
[ $? -eq 0 ] || { echo 'FAIL case 4 reverse: dispatch without --allow-parallel did not exit 0' >&2; cat "$TEST_TMP/selfheld4b.out" "$TEST_TMP/selfheld4b.err" >&2; exit 1; }
node -e '
  const fs = require("fs");
  const rows = fs.readFileSync(process.argv[1], "utf8").trim().split("\n");
  const x = JSON.parse(rows[0]);
  if (rows.length !== 1 || x.status !== "lane_busy" || x.task !== process.argv[2] ||
      x.holder_run_id !== "holder-run-1" || Number(x.holder_pid) !== Number(process.argv[3])) process.exit(1);
' "$TEST_TMP/selfheld4b.out" "$TASK" "$HOLDER_PID" \
  || { echo 'FAIL case 4 reverse: dispatch without --allow-parallel did not refuse naming holder-run-1 and pid' >&2; cat "$TEST_TMP/selfheld4b.out" "$TEST_TMP/selfheld4b.err" >&2; exit 1; }
[ "$(grep -c '^started' "$DL_STARTED_FILE" || true)" = "0" ] \
  || { echo 'FAIL case 4 reverse: dispatch without --allow-parallel started a runner' >&2; exit 1; }
if git -C "$TEST_TMP/repo" show-ref --verify --quiet refs/heads/feat/selfheld4b; then
  echo 'FAIL case 4 reverse: dispatch without --allow-parallel created its branch' >&2; exit 1
fi
echo 'case 4 reverse ok: without --allow-parallel the live holder refuses'
kill "$HOLDER_PID" 2>/dev/null || true; wait "$HOLDER_PID" 2>/dev/null || true

# ---- 5. negative control: without the pre-acquire check, case 1 goes red ---------------------
# Mutate a copy so the refusal branch never fires: the live same-seat holder no
# longer stops the second dispatch — the runner starts, exactly the bug.
node -e '
  const fs = require("fs");
  const [src, dst, from, to] = process.argv.slice(1);
  const text = fs.readFileSync(src, "utf8");
  if (text.split(from).length - 1 !== 1) { console.error("control: pattern count " + (text.split(from).length - 1)); process.exit(1); }
  fs.writeFileSync(dst, text.replace(from, to));
' "$REPO_ROOT/scripts/dispatch-hetero.sh" "$mut_a" 'if [ "$_digest_pre_rc" -eq 10 ]' 'if [ "$_digest_pre_rc" -eq 99 ]' \
  || { echo 'FAIL control: refusal-branch mutation not found' >&2; exit 1; }
sleep 30 & HOLDER_PID=$!
write_holder_manifest holder-run-1 "$HOLDER_PID"
FAKE_MEMBER=direct "$FAKE_DIR/fleet" lock acquire "digest:$TASK" --ttl 86400 >/dev/null \
  || { echo 'FAIL fixture: control pre-hold failed' >&2; exit 1; }
: > "$DL_STARTED_FILE"
mkdir -m 700 "$T_ROOT/locks-5"
(cd "$TEST_TMP/repo" && exec env AUTOPILOT_FLEET_BIN="$FAKE_DIR/fleet" \
  AUTOPILOT_FLEET_TASK="$TASK" AUTOPILOT_TICKET_LOCK_DIR="$T_ROOT/locks-5" \
  timeout 60 bash "$mut_a" --no-verify-tip --runner grok \
  --pin-reason test --model grok-4.5 --effort high --grok-bin "$TEST_TMP/runner" \
  --branch feat/selfheld5 --run-id control-run-5 --prompt-file "$TEST_TMP/prompt" --timeout 50s) \
  > "$TEST_TMP/selfheld5.out" 2> "$TEST_TMP/selfheld5.err" &
MUT5=$!
if ! wait_for 60 grep -q '^started' "$DL_STARTED_FILE"; then
  echo 'FAIL control: fix-less copy did not dispatch beside the live same-seat lock (refusal still live?)' >&2
  cat "$TEST_TMP/selfheld5.out" "$TEST_TMP/selfheld5.err" >&2
  stop_dispatch_tree 'control' "$MUT5" control-run-5 || true
  kill "$HOLDER_PID" 2>/dev/null || true; wait "$HOLDER_PID" 2>/dev/null || true; exit 1
fi
if grep -Eiq 'no such file|not found|cannot find' "$TEST_TMP/selfheld5.err"; then
  echo 'FAIL control: missing file or command' >&2
  cat "$TEST_TMP/selfheld5.err" >&2
  stop_dispatch_tree 'control' "$MUT5" control-run-5 || true
  kill "$HOLDER_PID" 2>/dev/null || true; wait "$HOLDER_PID" 2>/dev/null || true; exit 1
fi
echo 'control red: without the pre-acquire check the second dispatch starts beside the live same-seat lock'
stop_dispatch_tree 'control' "$MUT5" control-run-5 || exit 1
kill "$HOLDER_PID" 2>/dev/null || true; wait "$HOLDER_PID" 2>/dev/null || true
git -C "$TEST_TMP/repo" branch -D feat/selfheld5 >/dev/null 2>&1 || true

printf 'PASS digest self-held lock\n'
finalize_test
