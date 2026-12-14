#!/usr/bin/env bash
# suite-timeout-secs: 320
# dispatch-hetero-ticket-lock.test.sh — per-ticket implementation lock.
# Scratch lives under the worktree's .t/ so no fixture lands in the host TMPDIR; HOME stays the
# lib.sh sandbox. The suite pins AUTOPILOT_TICKET_LOCK_DIR to a .t/ dir: one lock namespace per
# ticket inside this suite. The mixed-runtime case below runs against that pin (the sanctioned
# override) — the shipped default /tmp/autopilot-ticket-locks-<uid> is the same expression with
# the pin removed, and on a read-only-/tmp host its failure path (precondition_failed) was
# exercised directly; the lock no longer reads XDG_RUNTIME_DIR or TMPDIR either way.
. "$(dirname "$0")/lib.sh"
install_cli_sentinels
unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_DISPATCH_DEPTH GIT_CONFIG_COUNT GIT_ALLOW_PROTOCOL
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_CONFIG_NOSYSTEM=1 AUTOPILOT_GROK_EFFORT_PROBE=0 WORKER_MOUNT_FORCE_MODE=no_root
# The suite's own scratch tree under the worktree: HOME (lib.sh sandbox), TMPDIR and the suite
# lock namespace all stay inside .t/<suite>-XXXX, never the host TMPDIR.
T_ROOT="$REPO_ROOT/.t/dispatch-hetero-ticket-lock.$$"
mkdir -p "$T_ROOT"
trap 'rm -rf "$T_ROOT"' EXIT
export TMPDIR="$T_ROOT/tmp"; mkdir -p "$TMPDIR"
# Orphan state dir: the rail derives it from TMPDIR (${TMPDIR}/autopilot-<uid>) and refuses a
# parent chain that runtime-paths.js deems unsafe (this host's /fast and /run have uid-65534
# ancestors). Pin the dir inside lib.sh's TEST_TMP so every TMPDIR variation stays in one
# accepted namespace.
export AUTOPILOT_ORPHAN_STATE_DIR="$TEST_TMP/orphans"; mkdir -p "$AUTOPILOT_ORPHAN_STATE_DIR"; chmod 700 "$AUTOPILOT_ORPHAN_STATE_DIR"
export XDG_RUNTIME_DIR="$T_ROOT/runtime"; mkdir -p "$XDG_RUNTIME_DIR"; chmod 700 "$XDG_RUNTIME_DIR"
# Lock namespace pin: the suite shares ONE lock dir across every dispatcher of this suite so the
# default per-uid dir (/tmp/autopilot-ticket-locks-<uid>) stays untouched on the host.
export AUTOPILOT_TICKET_LOCK_DIR="$T_ROOT/locks"; mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"; chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
export ENGINE_CAPABILITY_DIR="$TEST_TMP/cap" AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session"
mkdir -p "$ENGINE_CAPABILITY_DIR" "$AUTOPILOT_SESSION_MODE_DIR" "$TEST_TMP/repo"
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
# Mixed-runtime contention (mixed-runtime-lock finding): dispatcher A runs with XDG_RUNTIME_DIR
# set; dispatcher B runs with XDG_RUNTIME_DIR UNSET and a DIFFERENT TMPDIR. Both must land in the
# SAME lock dir so B reports lane_busy. A is the dispatcher already running above (feat/first:
# suite XDG_RUNTIME_DIR set, lock held) — the lock is per-ticket, so a second same-ticket holder
# would collide with it instead of with the intended contender. B inherits the suite's
# AUTOPILOT_TICKET_LOCK_DIR pin (the sanctioned override); post-fix that single var decides the
# namespace and XDG/TMP are ignored. Against the pre-fix code (lock under ${XDG_RUNTIME_DIR:-/tmp},
# no override) A locks $XDG_RUNTIME_DIR/… while B — with XDG unset — locks /tmp/…: split
# namespaces, B would run concurrently, so this case is red there. (The literal shipped default
# /tmp/autopilot-ticket-locks-<uid> is the same expression with the pin removed; its failure path
# on a read-only-/tmp host was exercised and refused with precondition_failed.) B keeps the suite
# HOME and a distinct pre-created TMPDIR.
mkdir -p "$T_ROOT/mix-b"
# Contender B: XDG_RUNTIME_DIR unset, TMPDIR different — pin still inherited.
(cd "$TEST_TMP/repo" && env -u XDG_RUNTIME_DIR TMPDIR="$T_ROOT/mix-b" AUTOPILOT_FLEET_TASK="$TASK" timeout 45 "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --runner grok --pin-reason test --model grok-4.5 --effort high --grok-bin "$TEST_TMP/runner" --branch feat/mixenv --prompt-file "$TEST_TMP/prompt" --timeout 40s) > "$TEST_TMP/mixenv.out" 2> "$TEST_TMP/mixenv.err" &
mixenv=$!
for i in {1..100}; do kill -0 "$mixenv" 2>/dev/null || break; sleep .1; done
if kill -0 "$mixenv" 2>/dev/null; then kill "$mixenv" "$first" 2>/dev/null || true; echo 'FAIL mixed-runtime dispatcher did not report lane_busy' >&2; exit 1; fi
wait "$mixenv" || { cat "$TEST_TMP/mixenv.out" "$TEST_TMP/mixenv.err" >&2; kill "$first" 2>/dev/null || true; exit 1; }
node -e 'const fs=require("fs");const rows=fs.readFileSync(process.argv[1],"utf8").trim().split("\n");const x=JSON.parse(rows[0]);if(rows.length!==1||x.status!=="lane_busy"||x.task!==process.argv[2]||!Number.isInteger(x.holder_pid)||x.holder_pid<=0)process.exit(1)' "$TEST_TMP/mixenv.out" "$TASK" || { cat "$TEST_TMP/mixenv.out" >&2; kill "$first" 2>/dev/null || true; exit 1; }
if git -C "$TEST_TMP/repo" show-ref --verify --quiet refs/heads/feat/mixenv; then echo 'FAIL mixed-runtime dispatcher created branch' >&2; kill "$first" 2>/dev/null || true; exit 1; fi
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
# Invalid AUTOPILOT_FLEET_TASK (nonempty, not `none`, not a 26-char ULID): the resolver must
# refuse (precondition_failed, exit 2) instead of silently resolving empty and skipping the lock.
# The gate fires before any worktree exists, so the branch must not appear.
(cd "$TEST_TMP/repo" && AUTOPILOT_FLEET_TASK="not-a-ulid" timeout 45 "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --runner grok --pin-reason test --model grok-4.5 --effort high --grok-bin "$TEST_TMP/runner" --branch feat/badtask --prompt-file "$TEST_TMP/prompt" --timeout 40s) > "$TEST_TMP/badtask.out" 2> "$TEST_TMP/badtask.err"
badtask_rc=$?
[ "$badtask_rc" = 2 ] || { echo "FAIL invalid AUTOPILOT_FLEET_TASK exit $badtask_rc, expected 2" >&2; cat "$TEST_TMP/badtask.out" "$TEST_TMP/badtask.err" >&2; kill "$first" 2>/dev/null || true; exit 1; }
node -e 'const x=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));if(x.status!=="precondition_failed")process.exit(1)' "$TEST_TMP/badtask.out" \
  || { echo 'FAIL invalid AUTOPILOT_FLEET_TASK: expected precondition_failed' >&2; cat "$TEST_TMP/badtask.out" >&2; kill "$first" 2>/dev/null || true; exit 1; }
if git -C "$TEST_TMP/repo" show-ref --verify --quiet refs/heads/feat/badtask; then echo 'FAIL invalid-task dispatcher created branch' >&2; kill "$first" 2>/dev/null || true; exit 1; fi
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
# Negative control for the flock-error classification (finding 3): mutate a copy so the injected
# NON-contention flock failure (exit 70) is treated as contention — i.e. the OLD
# all-errors-are-busy behaviour. Against the SHIPPED script the same injection must instead be a
# die_precondition (exit 2, precondition_failed): that assertion is the control — normalizing
# every flock failure to 1 (or any non-1 code to busy) must fail it.
neg70_copy="$REPO_ROOT/scripts/.dispatch-hetero-ticket-lock-neg70.$$.sh"
node -e '
const fs = require("fs");
const [src, dst, from, to] = process.argv.slice(1);
const text = fs.readFileSync(src, "utf8");
if (!text.includes(from)) { console.error("neg control: pattern missing: " + from); process.exit(1); }
fs.writeFileSync(dst, text.replace(from, to));
' "$REPO_ROOT/scripts/dispatch-hetero.sh" "$neg70_copy" \
  'flock -n "$_ticket_lock_fd" || _tl_lock_rc=$?' \
  'if flock -n "$_ticket_lock_fd" 2>/dev/null; then _tl_lock_rc=0; else _tl_lock_rc=70; fi' \
  || { rm -f "$neg70_copy"; echo 'FAIL ticket-lock neg-70 control: pattern missing' >&2; kill "$first" 2>/dev/null || true; exit 1; }
# SHIPPED script + injected non-contention exit 70 -> must be precondition_failed, exit 2.
# The first dispatcher still holds the real lock, so the genuine contention path (exit 1) is NOT
# taken; the injected 70 is the only failure the classification sees.
(cd "$TEST_TMP/repo" && AUTOPILOT_FLEET_TASK="$TASK" timeout 45 bash "$neg70_copy" --no-verify-tip --runner grok --pin-reason test --model grok-4.5 --effort high --grok-bin "$TEST_TMP/runner" --branch feat/neg70 --prompt-file "$TEST_TMP/prompt" --timeout 40s) > "$TEST_TMP/neg70.out" 2> "$TEST_TMP/neg70.err"
neg70_rc=$?
[ "$neg70_rc" = 2 ] || { echo "FAIL neg-70 control: shipped script exit $neg70_rc, expected 2" >&2; cat "$TEST_TMP/neg70.out" "$TEST_TMP/neg70.err" >&2; kill "$first" 2>/dev/null || true; rm -f "$neg70_copy"; exit 1; }
node -e 'const x=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));if(x.status!=="precondition_failed")process.exit(1)' "$TEST_TMP/neg70.out" \
  || { echo 'FAIL neg-70 control: expected precondition_failed' >&2; cat "$TEST_TMP/neg70.out" >&2; kill "$first" 2>/dev/null || true; rm -f "$neg70_copy"; exit 1; }
rm -f "$neg70_copy"
if git -C "$TEST_TMP/repo" show-ref --verify --quiet refs/heads/feat/neg70; then echo 'FAIL neg-70 dispatcher created branch' >&2; kill "$first" 2>/dev/null || true; exit 1; fi
# Restore-the-old-behaviour control: the same exit-70 injection, but the copy ALSO normalizes
# every non-1 flock failure to busy (the old all-errors-busy behaviour). That copy must report
# lane_busy instead of precondition_failed — proving the assertion above is the one that catches
# the normalization, not the injection itself.
old_copy="$REPO_ROOT/scripts/.dispatch-hetero-ticket-lock-old.$$.sh"
node -e '
const fs = require("fs");
const [src, dst] = process.argv.slice(1);
let text = fs.readFileSync(src, "utf8");
const from = "flock -n \"$_ticket_lock_fd\" || _tl_lock_rc=$?";
if (!text.includes(from)) { console.error("old-behaviour control: pattern missing: " + from); process.exit(1); }
text = text.replace(from, "if flock -n \"$_ticket_lock_fd\" 2>/dev/null; then _tl_lock_rc=0; else _tl_lock_rc=70; fi");
const gate = "if [ \"$_tl_lock_rc\" -eq 1 ]; then";
if (!text.includes(gate)) { console.error("old-behaviour control: gate missing: " + gate); process.exit(1); }
text = text.replace(gate, "if [ \"$_tl_lock_rc\" -ne 0 ]; then");
fs.writeFileSync(dst, text);
' "$REPO_ROOT/scripts/dispatch-hetero.sh" "$old_copy" \
  || { rm -f "$old_copy"; echo 'FAIL old-behaviour control: pattern missing' >&2; kill "$first" 2>/dev/null || true; exit 1; }
(cd "$TEST_TMP/repo" && AUTOPILOT_FLEET_TASK="$TASK" timeout 45 bash "$old_copy" --no-verify-tip --runner grok --pin-reason test --model grok-4.5 --effort high --grok-bin "$TEST_TMP/runner" --branch feat/oldbusy --prompt-file "$TEST_TMP/prompt" --timeout 40s) > "$TEST_TMP/oldbusy.out" 2> "$TEST_TMP/oldbusy.err" &
old=$!
for i in {1..100}; do kill -0 "$old" 2>/dev/null || break; sleep .1; done
if kill -0 "$old" 2>/dev/null; then echo 'FAIL old-behaviour control: copy hung' >&2; kill "$old" "$first" 2>/dev/null || true; rm -f "$old_copy"; exit 1; fi
wait "$old" || { echo 'FAIL old-behaviour control: copy did not exit 0' >&2; cat "$TEST_TMP/oldbusy.out" "$TEST_TMP/oldbusy.err" >&2; kill "$first" 2>/dev/null || true; rm -f "$old_copy"; exit 1; }
node -e 'const fs=require("fs");const rows=fs.readFileSync(process.argv[1],"utf8").trim().split("\n");const x=JSON.parse(rows[0]);if(rows.length!==1||x.status!=="lane_busy")process.exit(1)' "$TEST_TMP/oldbusy.out" \
  || { echo 'FAIL old-behaviour control: expected lane_busy (normalization masquerades as contention)' >&2; cat "$TEST_TMP/oldbusy.out" >&2; kill "$first" 2>/dev/null || true; rm -f "$old_copy"; exit 1; }
rm -f "$old_copy"
if git -C "$TEST_TMP/repo" show-ref --verify --quiet refs/heads/feat/oldbusy; then echo 'FAIL old-behaviour dispatcher created branch' >&2; kill "$first" 2>/dev/null || true; exit 1; fi
# Negative controls for the lock-directory ownership check (finding: the old fallback accepted
# any writable directory, so a foreign owner could swap the directory under a running
# dispatcher — different inode, same ticket, two concurrent implementations).
# Case 1, real fixture: the override points at a SYMLINK to a real 0700 dir we own. The old
# code passed it ([ -w ] follows the link); the shipped script must die_precondition (exit 2,
# precondition_failed) without creating a branch. The lock file must stay inside the TARGET,
# never the link path.
sym_target="$T_ROOT/sym-target"; command mkdir -p "$sym_target"; chmod 700 "$sym_target"
sym_link="$T_ROOT/sym-link"; ln -s "$sym_target" "$sym_link"
(cd "$TEST_TMP/repo" && AUTOPILOT_TICKET_LOCK_DIR="$sym_link" AUTOPILOT_FLEET_TASK="$TASK" timeout 45 "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --runner grok --pin-reason test --model grok-4.5 --effort high --grok-bin "$TEST_TMP/runner" --branch feat/symdir --prompt-file "$TEST_TMP/prompt" --timeout 40s) > "$TEST_TMP/symdir.out" 2> "$TEST_TMP/symdir.err"
symdir_rc=$?
[ "$symdir_rc" = 2 ] || { echo "FAIL symlink lock dir: exit $symdir_rc, expected 2" >&2; cat "$TEST_TMP/symdir.out" "$TEST_TMP/symdir.err" >&2; kill "$first" 2>/dev/null || true; exit 1; }
node -e 'const x=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));if(x.status!=="precondition_failed")process.exit(1)' "$TEST_TMP/symdir.out" \
  || { echo 'FAIL symlink lock dir: expected precondition_failed' >&2; cat "$TEST_TMP/symdir.out" >&2; kill "$first" 2>/dev/null || true; exit 1; }
if [ -e "$sym_target/autopilot-ticket-$TASK.lock" ]; then echo 'FAIL symlink lock dir: lock file followed the link' >&2; kill "$first" 2>/dev/null || true; exit 1; fi
if git -C "$TEST_TMP/repo" show-ref --verify --quiet refs/heads/feat/symdir; then echo 'FAIL symlink lock dir dispatcher created branch' >&2; kill "$first" 2>/dev/null || true; exit 1; fi
# Case 1b, REAL fixture, no mutation: a symlink chain (link2 -> link1 -> real dir). `-L` sees
# through the whole chain (lstat of link2 is a symlink; only link1's target is a dir), so the
# check must refuse it. This is the direct red case for the old `[ -w ]` fallback, which
# accepted every link shape.
ln -s "$sym_link" "$T_ROOT/sym-link2"
(cd "$TEST_TMP/repo" && AUTOPILOT_TICKET_LOCK_DIR="$T_ROOT/sym-link2" AUTOPILOT_FLEET_TASK="$TASK" timeout 45 "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --runner grok --pin-reason test --model grok-4.5 --effort high --grok-bin "$TEST_TMP/runner" --branch feat/symchain --prompt-file "$TEST_TMP/prompt" --timeout 40s) > "$TEST_TMP/symchain.out" 2> "$TEST_TMP/symchain.err"
symchain_rc=$?
[ "$symchain_rc" = 2 ] || { echo "FAIL symlink-chain lock dir: exit $symchain_rc, expected 2" >&2; cat "$TEST_TMP/symchain.out" "$TEST_TMP/symchain.err" >&2; kill "$first" 2>/dev/null || true; exit 1; }
node -e 'const x=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));if(x.status!=="precondition_failed")process.exit(1)' "$TEST_TMP/symchain.out" \
  || { echo 'FAIL symlink-chain lock dir: expected precondition_failed' >&2; cat "$TEST_TMP/symchain.out" >&2; kill "$first" 2>/dev/null || true; exit 1; }
if git -C "$TEST_TMP/repo" show-ref --verify --quiet refs/heads/feat/symchain; then echo 'FAIL symlink-chain dispatcher created branch' >&2; kill "$first" 2>/dev/null || true; exit 1; fi
# Case 2, mutation mirror: an owned-but-FOREIGN directory (uid != effective uid) that is still
# writable. This sandbox forbids chown (no sudo, no user namespaces), so the foreign-owner arm
# is exercised through a mutation mirror that rewrites ONLY the stat line the check reads to
# report a foreign uid — same technique as the neg-70 control above. The mirrored copy must
# die_precondition; the old `[ -w ]` fallback would have accepted this directory.
foreign_copy="$REPO_ROOT/scripts/.dispatch-hetero-ticket-lock-foreign.$$.sh"
node -e '
const fs = require("fs");
const [src, dst, from, to] = process.argv.slice(1);
const text = fs.readFileSync(src, "utf8");
if (!text.includes(from)) { console.error("foreign-owner control: pattern missing: " + from); process.exit(1); }
fs.writeFileSync(dst, text.replace(from, to));
' "$REPO_ROOT/scripts/dispatch-hetero.sh" "$foreign_copy" \
  '_tl_dir_owner="$(stat -c '"'"'%u'"'"' -- "$_ticket_lock_dir" 2>/dev/null || printf x)"' \
  '_tl_dir_owner=65534' \
  || { rm -f "$foreign_copy"; echo 'FAIL foreign-owner control: pattern missing' >&2; kill "$first" 2>/dev/null || true; exit 1; }
(cd "$TEST_TMP/repo" && AUTOPILOT_FLEET_TASK="$TASK" timeout 45 bash "$foreign_copy" --no-verify-tip --runner grok --pin-reason test --model grok-4.5 --effort high --grok-bin "$TEST_TMP/runner" --branch feat/foreign --prompt-file "$TEST_TMP/prompt" --timeout 40s) > "$TEST_TMP/foreign.out" 2> "$TEST_TMP/foreign.err"
foreign_rc=$?
rm -f "$foreign_copy"
[ "$foreign_rc" = 2 ] || { echo "FAIL foreign-owner control: exit $foreign_rc, expected 2" >&2; cat "$TEST_TMP/foreign.out" "$TEST_TMP/foreign.err" >&2; kill "$first" 2>/dev/null || true; exit 1; }
node -e 'const x=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));if(x.status!=="precondition_failed")process.exit(1)' "$TEST_TMP/foreign.out" \
  || { echo 'FAIL foreign-owner control: expected precondition_failed' >&2; cat "$TEST_TMP/foreign.out" >&2; kill "$first" 2>/dev/null || true; exit 1; }
if git -C "$TEST_TMP/repo" show-ref --verify --quiet refs/heads/feat/foreign; then echo 'FAIL foreign-owner dispatcher created branch' >&2; kill "$first" 2>/dev/null || true; exit 1; fi
kill "$first" 2>/dev/null || true
wait "$first" 2>/dev/null || true
printf 'PASS ticket lock\n'