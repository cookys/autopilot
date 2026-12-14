#!/usr/bin/env bash
. "$(dirname "$0")/lib.sh"
install_cli_sentinels
unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_DISPATCH_DEPTH GIT_CONFIG_COUNT GIT_ALLOW_PROTOCOL
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_CONFIG_NOSYSTEM=1 AUTOPILOT_GROK_EFFORT_PROBE=0 WORKER_MOUNT_FORCE_MODE=no_root
export AUTOPILOT_NONCLAUDE_HOME_DENY=0 TMPDIR=/dev/shm
export ENGINE_CAPABILITY_DIR="$TEST_TMP/cap" AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session" XDG_RUNTIME_DIR="$TEST_TMP/runtime"
mkdir -p "$ENGINE_CAPABILITY_DIR" "$AUTOPILOT_SESSION_MODE_DIR" "$XDG_RUNTIME_DIR" "$TEST_TMP/repo"
git -C "$TEST_TMP/repo" init -q -b develop
git -C "$TEST_TMP/repo" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
printf 'make change\n' > "$TEST_TMP/prompt"
cat > "$TEST_TMP/runner" <<RUNNER
#!/usr/bin/env bash
printf 'started\n' >> "$TEST_TMP/started"
sleep 30
RUNNER
chmod +x "$TEST_TMP/runner"
TASK=01M9SQR2HAGJFW0P9C8JKV761D
run_dispatch() {
  local branch="$1"; shift
  (cd "$TEST_TMP/repo" && AUTOPILOT_FLEET_TASK="$TASK" timeout 45 "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --runner grok --pin-reason test --model grok-4.5 --effort high --grok-bin "$TEST_TMP/runner" --branch "$branch" --prompt-file "$TEST_TMP/prompt" --timeout 40s "$@")
}
run_dispatch feat/first > "$TEST_TMP/first.out" 2> "$TEST_TMP/first.err" &
first=$!
for i in {1..200}; do [ -f "$TEST_TMP/started" ] && break; kill -0 "$first" 2>/dev/null || break; sleep .1; done
if [ ! -f "$TEST_TMP/started" ]; then cat "$TEST_TMP/first.err" "$TEST_TMP/first.out" >&2; kill "$first" 2>/dev/null || true; exit 1; fi
run_dispatch feat/second > "$TEST_TMP/second.out" 2> "$TEST_TMP/second.err" &
second=$!
for i in {1..100}; do kill -0 "$second" 2>/dev/null || break; sleep .1; done
if kill -0 "$second" 2>/dev/null; then kill "$second" "$first" 2>/dev/null || true; echo 'FAIL second dispatcher did not report lane_busy' >&2; exit 1; fi
wait "$second" || { cat "$TEST_TMP/second.out" "$TEST_TMP/second.err" >&2; kill "$first" 2>/dev/null || true; exit 1; }
node -e 'const fs=require("fs");const rows=fs.readFileSync(process.argv[1],"utf8").trim().split("\n");const x=JSON.parse(rows[0]);if(rows.length!==1||x.status!=="lane_busy"||x.task!==process.argv[2]||!Number.isInteger(x.holder_pid)||x.holder_pid<=0)process.exit(1)' "$TEST_TMP/second.out" "$TASK" || { cat "$TEST_TMP/second.out" >&2; kill "$first" 2>/dev/null || true; exit 1; }
if git -C "$TEST_TMP/repo" show-ref --verify --quiet refs/heads/feat/second; then echo 'FAIL busy dispatcher created branch' >&2; kill "$first" 2>/dev/null || true; exit 1; fi
# Cross-source contention (finding 1): the first run holds the lock via AUTOPILOT_FLEET_TASK;
# the second resolves the SAME ticket only through a Fleet-Task line in its brief (env unset).
# Pre-fix the lock read only the two env sources, so this dispatcher ran concurrently.
printf 'make change\nFleet-Task: %s\n' "$TASK" > "$TEST_TMP/prompt-brief"
(cd "$TEST_TMP/repo" && env -u AUTOPILOT_FLEET_TASK timeout 45 "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --runner grok --pin-reason test --model grok-4.5 --effort high --grok-bin "$TEST_TMP/runner" --branch feat/briefline --prompt-file "$TEST_TMP/prompt-brief" --timeout 40s) > "$TEST_TMP/briefline.out" 2> "$TEST_TMP/briefline.err" &
briefline=$!
for i in {1..100}; do kill -0 "$briefline" 2>/dev/null || break; sleep .1; done
if kill -0 "$briefline" 2>/dev/null; then kill "$briefline" "$first" 2>/dev/null || true; echo 'FAIL brief-line dispatcher did not report lane_busy' >&2; exit 1; fi
wait "$briefline" || { cat "$TEST_TMP/briefline.out" "$TEST_TMP/briefline.err" >&2; kill "$first" 2>/dev/null || true; exit 1; }
node -e 'const fs=require("fs");const rows=fs.readFileSync(process.argv[1],"utf8").trim().split("\n");const x=JSON.parse(rows[0]);if(rows.length!==1||x.status!=="lane_busy"||x.task!==process.argv[2]||!Number.isInteger(x.holder_pid)||x.holder_pid<=0)process.exit(1)' "$TEST_TMP/briefline.out" "$TASK" || { cat "$TEST_TMP/briefline.out" >&2; kill "$first" 2>/dev/null || true; exit 1; }
if git -C "$TEST_TMP/repo" show-ref --verify --quiet refs/heads/feat/briefline; then echo 'FAIL brief-line dispatcher created branch' >&2; kill "$first" 2>/dev/null || true; exit 1; fi
check_bypass() {
  local label="$1" expected="$2"; shift 2
  run_dispatch "feat/$label" "$@" > "$TEST_TMP/$label.out" 2> "$TEST_TMP/$label.err" &
  local child=$!
  for i in {1..200}; do [ "$(wc -l < "$TEST_TMP/started")" -ge "$expected" ] && break; kill -0 "$child" 2>/dev/null || break; sleep .1; done
  if [ "$(wc -l < "$TEST_TMP/started")" -lt "$expected" ]; then cat "$TEST_TMP/$label.err" "$TEST_TMP/$label.out" >&2; kill "$child" "$first" 2>/dev/null || true; exit 1; fi
  kill "$child" 2>/dev/null || true
}
check_bypass parallel 2 --allow-parallel
AUTOPILOT_DISPATCH_ROLE=reviewer check_bypass reviewer 3
# Negative control for the flock-exit classification (finding 2): mutate a copy so ONLY exit 1
# (genuine contention) is no longer treated as lane_busy. The held lock then makes the contender
# take the die_precondition path instead of lane_busy — proof the distinct exit code is load-bearing.
neg_copy="$REPO_ROOT/scripts/.dispatch-hetero-ticket-lock-neg.$$.sh"
node -e '
const fs = require("fs");
const [src, dst, from, to] = process.argv.slice(1);
const text = fs.readFileSync(src, "utf8");
if (!text.includes(from)) { console.error("neg control: pattern missing: " + from); process.exit(1); }
fs.writeFileSync(dst, text.replace(from, to));
' "$REPO_ROOT/scripts/dispatch-hetero.sh" "$neg_copy" \
  'if [ "$_tl_lock_rc" -eq 1 ]; then' 'if [ "$_tl_lock_rc" -eq 2 ]; then' || { rm -f "$neg_copy"; echo 'FAIL ticket-lock neg control: pattern missing' >&2; kill "$first" 2>/dev/null || true; exit 1; }
(cd "$TEST_TMP/repo" && AUTOPILOT_FLEET_TASK="$TASK" timeout 45 bash "$neg_copy" --no-verify-tip --runner grok --pin-reason test --model grok-4.5 --effort high --grok-bin "$TEST_TMP/runner" --branch feat/negctrl --prompt-file "$TEST_TMP/prompt" --timeout 40s) > "$TEST_TMP/negctrl.out" 2> "$TEST_TMP/negctrl.err" &
neg=$!
for i in {1..100}; do kill -0 "$neg" 2>/dev/null || break; sleep .1; done
if kill -0 "$neg" 2>/dev/null; then echo 'FAIL neg control: mutated copy hung' >&2; kill "$neg" "$first" 2>/dev/null || true; rm -f "$neg_copy"; exit 1; fi
wait "$neg" && { echo 'FAIL neg control: mutated copy still reported lane_busy' >&2; kill "$first" 2>/dev/null || true; rm -f "$neg_copy"; exit 1; }
node -e 'const x=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));if(x.status!=="precondition_failed")process.exit(1)' "$TEST_TMP/negctrl.out" \
  || { echo 'FAIL neg control: expected precondition_failed' >&2; cat "$TEST_TMP/negctrl.out" >&2; kill "$first" 2>/dev/null || true; rm -f "$neg_copy"; exit 1; }
rm -f "$neg_copy"
if git -C "$TEST_TMP/repo" show-ref --verify --quiet refs/heads/feat/negctrl; then echo 'FAIL neg control dispatcher created branch' >&2; kill "$first" 2>/dev/null || true; exit 1; fi
kill "$first" 2>/dev/null || true
wait "$first" 2>/dev/null || true
printf 'PASS ticket lock\n'