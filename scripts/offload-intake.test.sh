#!/usr/bin/env bash
# offload-intake.test.sh — build-host offload intake adapter (scripts/offload-intake.js).
#
# Fake `fleet` stub (task show/update/comment/upload/fetch, call log in order) and a
# fake dispatch-hetero (records its argv, emits a committed result JSON on stdout).
#   (a) normal payload  -> rail flags exactly per the payload mapping, brief byte-for-byte,
#                          terminal line posted BEFORE the [offload:json] comment
#   (b) wrong kind      -> declined (exit 2), rail stub NOT executed (negative control)
#   (c) unknown repo    -> declined (exit 2), rail stub NOT executed, no clone
#   (d) ctl gate, pass  -> [ctl-gate] rc=0 comment FIRST, commands ran in a throwaway
#                          worktree of the payload commit, worktree removed, rail NOT run
#   (e) ctl gate, fail  -> the failing command's rc written as-is ([ctl-gate] rc=3);
#                          no command after the failure ran (negative control)
#   (f) ctl gate, unknown repo -> declined (exit 2), no command executed (negative
#                          control), no [ctl-gate] verdict posted, no worktree, no clone
#   (g) ctl gate, commit=HEAD  -> declined (exit 2) BEFORE the clone probe: a named
#                          commit (HEAD/branch/tag) resolves in any local clone and
#                          would run the commands on the host's own HEAD (negative
#                          control for the non-hex commit hole)
#   (h) Fleet-Task trailer    -> accepted: real fleet tasks append the one trailer
#                          line after the payload JSON; it is skipped (id must match)
#   (i) trailer, wrong id     -> declined (exit 2), reason names the task id mismatch
#   (j) trailer twice         -> declined (exit 2): only ONE trailer line is skipped
#   (k) other text after JSON -> declined (exit 2): no free-form trailing lines
#   (l) no trailer            -> accepted: the old format without fleet's appendage
#
# Run:  timeout 300 env -u TMPDIR TMPDIR=<tmp> bash scripts/offload-intake.test.sh
# Uses throwaway git repos under a mktemp dir (honors TMPDIR); never touches the real
# origin, fleet hub or credentials.

set -u
set -o pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
INTAKE="$REPO_ROOT/scripts/offload-intake.js"
TASK_ID="01MAA0KHVSD1AJB149AFZVGD5B"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
BIN="$WORK/bin"
mkdir -p "$BIN"

FAIL=0
pass() { printf 'ok: %s\n' "$*"; }
fail() { printf 'FAIL: %s\n' "$*"; FAIL=1; }
check() { # check <desc> <cmd...>
  local desc="$1"; shift
  if "$@" >/dev/null 2>&1; then pass "$desc"; else fail "$desc"; fi
}
check_not() { # check_not <desc> <cmd...>
  local desc="$1"; shift
  if "$@" >/dev/null 2>&1; then fail "$desc"; else pass "$desc"; fi
}

# --- fake fleet -----------------------------------------------------------------
cat > "$BIN/fleet" <<'EOF'
#!/usr/bin/env node
'use strict';
// fake fleet: records every call in order; state dir comes from $OFFLOAD_STATE.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const state = process.env.OFFLOAD_STATE;
const calls = path.join(state, 'calls.log');
const arg = process.argv.slice(2);
function log(line) { fs.appendFileSync(calls, line + '\n'); }
const verb = arg[0];
if (verb === 'task' && arg[1] === 'show') {
  log('task show ' + arg[2]);
  const text = fs.readFileSync(path.join(state, 'task-text.txt'), 'utf8');
  const nl = text.indexOf('\n');
  const title = nl >= 0 ? text.slice(0, nl) : text;
  const body = nl >= 0 ? text.slice(nl + 1) : '';
  const progress = fs.existsSync(path.join(state, 'progress.txt'))
    ? fs.readFileSync(path.join(state, 'progress.txt'), 'utf8') : '';
  const comments = fs.existsSync(path.join(state, 'comments.jsonl'))
    ? fs.readFileSync(path.join(state, 'comments.jsonl'), 'utf8').split('\n').filter(Boolean).map((t) => ({ text: t }))
    : [];
  process.stdout.write(JSON.stringify({ task_id: arg[2], state: 'open', title, body, progress, comments }) + '\n');
  process.exit(0);
}
if (verb === 'task' && arg[1] === 'update') {
  log('task update ' + arg[2] + ' ' + (arg[3] || ''));
  fs.writeFileSync(path.join(state, 'progress.txt'), (arg[3] || '') + '\n');
  process.exit(0);
}
if (verb === 'task' && arg[1] === 'comment') {
  log('task comment ' + arg[2] + ' ' + (arg[3] || ''));
  fs.appendFileSync(path.join(state, 'comments.jsonl'), (arg[3] || '') + '\n');
  process.exit(0);
}
if (verb === 'upload') {
  const file = arg[1];
  log('upload ' + arg.slice(1).join(' '));
  const ref = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  fs.mkdirSync(path.join(state, 'uploads'), { recursive: true });
  fs.copyFileSync(file, path.join(state, 'uploads', ref));
  process.stdout.write(ref + '\n');
  process.exit(0);
}
if (verb === 'fetch') {
  log('fetch ' + arg.slice(1).join(' '));
  const src = path.join(state, 'uploads', arg[1]);
  if (!fs.existsSync(src)) { process.stderr.write('no such artifact\n'); process.exit(1); }
  fs.copyFileSync(src, arg[2]);
  process.exit(0);
}
log('unknown ' + arg.join(' '));
process.exit(2);
EOF
chmod 755 "$BIN/fleet"

# --- fake rail -------------------------------------------------------------------
cat > "$BIN/fake-rail" <<'EOF'
#!/usr/bin/env node
'use strict';
// fake dispatch-hetero: records argv (one flag/value pair per line), copies the
// prompt file the way a real rail consumes it, emits a committed result JSON.
const fs = require('fs');
const args = process.argv.slice(2);
fs.writeFileSync(process.env.FAKE_RAIL_ARGS, args.map((a) => JSON.stringify(a)).join('\n') + '\n');
const pi = args.indexOf('--prompt-file');
if (pi >= 0 && process.env.FAKE_RAIL_PROMPT_COPY) {
  fs.copyFileSync(args[pi + 1], process.env.FAKE_RAIL_PROMPT_COPY);
}
function val(flag) {
  const i = args.indexOf(flag);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
}
const result = {
  status: 'committed',
  runner: 'grok',
  model: val('--model') || null,
  branch: val('--branch') || null,
  base: val('--base') || null,
  commit: 'c'.repeat(39) + 'a',
  files_changed: 2,
  insertions: 10,
  deletions: 1,
  worktree: null,
  agent_log: '/fake/agent.log',
  error: null,
  dispatcher_called: true,
  model_calls: 1,
  mutation_attempts: 0,
  gate_attempts: 0,
  resources_created: 1,
  zero_diff_receipt_digest: null,
  skill_mode_effective: 'none',
  skills_injected: [],
  run_id: val('--run-id') || 'rail-generated-run',
  duplex: null,
  usage: null,
  num_turns: 3,
  retention_lease: null,
};
process.stdout.write(JSON.stringify(result) + '\n');
process.exit(0);
EOF
chmod 755 "$BIN/fake-rail"

# --- throwaway repos (no origin remote: the fetch-fallback path is skipped) -------
make_repo() { # make_repo <dir> -> echoes the head sha
  local dir="$1"
  mkdir -p "$dir"
  git init -q -b main "$dir"
  git -C "$dir" config user.name intake-test
  git -C "$dir" config user.email placeholder-id
  echo base > "$dir/base.txt"
  echo "$dir" >> "$dir/base.txt"
  git -C "$dir" add base.txt
  git -C "$dir" commit -q -m base
  git -C "$dir" rev-parse HEAD
}
REPO_KNOWN="$WORK/repo-known"
REPO_UNKNOWN="$WORK/repo-unknown"
SHA_KNOWN="$(make_repo "$REPO_KNOWN")"
SHA_UNKNOWN="$(make_repo "$REPO_UNKNOWN")"
[ -n "$SHA_KNOWN" ] && [ -n "$SHA_UNKNOWN" ] || { echo "fixture: cannot create test repos"; exit 1; }

new_state() { # new_state <name> -> echoes the state dir
  local s="$WORK/state-$1"
  mkdir -p "$s"
  echo "$s"
}

# Payload JSON builder: last line of the task text (one line, verbatim).
write_task() { # write_task <state-dir> <payload-json>
  printf 'hetero offload: feat/offload-x\n\n%s\n' "$2" > "$1/task-text.txt"
}

run_intake() { # run_intake <cwd> <state> <rail-args-file> -> intake rc in $RC
  local cwd="$1" state="$2" railargs="$3"
  RC=0
  ( cd "$cwd" && env \
      AUTOPILOT_FLEET_BIN="$BIN/fleet" \
      OFFLOAD_INTAKE_DISPATCH_BIN="$BIN/fake-rail" \
      OFFLOAD_STATE="$state" \
      FAKE_RAIL_ARGS="$railargs" \
      FAKE_RAIL_PROMPT_COPY="$state/rail-prompt.md" \
      node "$INTAKE" "$TASK_ID" ) >/dev/null 2>&1 || RC=$?
}

# ================= (a) normal payload: flags correct, receipt order =================
pass "fixture: throwaway repos ready"
STATE_A="$(new_state a)"
PAYLOAD_A="$(node -e '
const p = {
  schema: 1,
  kind: "hetero_dispatch",
  task: "01MAA0KHVSD1AJB149AFZVGD5B",
  run_id: "hetero-test-run-1",
  branch: "feat/offload-x",
  base: "origin/develop",
  base_sha: process.argv[1],
  runner: "grok",
  model: "grok-4.5",
  effort: "high",
  size: "S",
  timeouts: { wall: "9m", idle: "5m", hard: "1h" },
  wall_seconds: 540,
  brief: "DO THE THING\nsecond line of the brief",
  brief_ref: null,
  publish_branch: "origin",
  bogus_unknown_field: "never-spliced",
};
process.stdout.write(JSON.stringify(p));
' "$SHA_KNOWN")"
write_task "$STATE_A" "$PAYLOAD_A"
run_intake "$REPO_KNOWN" "$STATE_A" "$STATE_A/rail-args.txt"
if [ "$RC" -eq 0 ]; then pass "a: intake exit 0 (relayed)"; else fail "a: intake exit 0 (rc=$RC)"; fi
[ -f "$STATE_A/rail-args.txt" ] && pass "a: rail was executed" || fail "a: rail was executed"

rail_arg() { # rail_arg <flag> -> the value following <flag> in the recorded argv (one JSON-quoted arg per line)
  grep -A1 "^\"$1\"$" "$STATE_A/rail-args.txt" | tail -1 | sed 's/^"//; s/"$//'
}
expect_flag() { # expect_flag <desc> <flag> <want>
  local got
  got="$(rail_arg "$2")"
  if [ "$got" = "$3" ]; then pass "a: flag $2 = $3"; else fail "a: flag $2 = $3 (got: $got)"; fi
}
expect_flag "branch"  --branch feat/offload-x
expect_flag "base"    --base origin/develop
expect_flag "runner"  --runner grok
expect_flag "model"   --model grok-4.5
expect_flag "effort"  --effort high
expect_flag "size"    --size S
expect_flag "timeout" --timeout 9m
expect_flag "idle"    --idle-timeout 5m
expect_flag "hard"    --hard-timeout 1h
expect_flag "publish" --publish-branch origin
expect_flag "run-id"  --run-id hetero-test-run-1
check_not "a: unknown payload field is NOT spliced into the rail argv" grep -q bogus_unknown_field "$STATE_A/rail-args.txt"

PROMPT_FILE="$(rail_arg --prompt-file)"
if [ -n "$PROMPT_FILE" ] && [ -f "$STATE_A/rail-prompt.md" ] \
   && [ "$(cat "$STATE_A/rail-prompt.md")" = "DO THE THING
second line of the brief" ]; then
  pass "a: rail received the brief byte-for-byte at the prompt file"
else
  fail "a: rail received the brief byte-for-byte (prompt flag: ${PROMPT_FILE:-<none>})"
fi

# order: upload -> task update (terminal line) -> task comment ([offload:json])
L_UPLOAD="$(grep -n '^upload ' "$STATE_A/calls.log" | head -1 | cut -d: -f1)"
L_UPDATE="$(grep -n '^task update ' "$STATE_A/calls.log" | head -1 | cut -d: -f1)"
L_COMMENT="$(grep -n '^task comment ' "$STATE_A/calls.log" | head -1 | cut -d: -f1)"
if [ -n "$L_UPLOAD" ] && [ -n "$L_UPDATE" ] && [ -n "$L_COMMENT" ] \
   && [ "$L_UPLOAD" -lt "$L_UPDATE" ] && [ "$L_UPDATE" -lt "$L_COMMENT" ]; then
  pass "a: upload ($L_UPLOAD) before terminal line ($L_UPDATE) before [offload:json] comment ($L_COMMENT)"
else
  fail "a: receipt order (upload=$L_UPLOAD update=$L_UPDATE comment=$L_COMMENT)"
fi

EXPECTED_LINE="[dispatch:offload-intake] hetero-test-run-1 committed sha=$(printf 'c%.0s' {1..39})a log=/fake/agent.log"
if [ "$(cat "$STATE_A/progress.txt" | head -1)" = "$EXPECTED_LINE" ]; then
  pass "a: terminal line grammar + fields"
else
  fail "a: terminal line (got: $(head -1 "$STATE_A/progress.txt"))"
fi
REF="$(tail -1 "$STATE_A/comments.jsonl" | sed 's/^\[offload:json\] //')"
if printf '%s' "$REF" | grep -qE '^[0-9a-f]{64}$' && [ -f "$STATE_A/uploads/$REF" ] \
   && node -e '
const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
process.exit(d.status === "committed" && d.run_id === "hetero-test-run-1" && d.commit === "c".repeat(39) + "a" ? 0 : 1);
' "$STATE_A/uploads/$REF"; then
  pass "a: [offload:json] ref is the uploaded complete result JSON"
else
  fail "a: [offload:json] ref (ref=$REF)"
fi

# ================= (b) wrong kind: declined, rail NOT executed (negative control) =
STATE_B="$(new_state b)"
PAYLOAD_B="$(node -e '
const p = {
  schema: 1,
  kind: "wrong_kind",
  run_id: "hetero-test-run-b",
  branch: "feat/offload-x",
  base: "origin/develop",
  base_sha: process.argv[1],
  brief: "SHOULD NEVER RUN",
  brief_ref: null,
};
process.stdout.write(JSON.stringify(p));
' "$SHA_KNOWN")"
write_task "$STATE_B" "$PAYLOAD_B"
run_intake "$REPO_KNOWN" "$STATE_B" "$STATE_B/rail-args.txt"
if [ "$RC" -eq 2 ]; then pass "b: wrong kind declines with exit 2"; else fail "b: wrong kind declines with exit 2 (rc=$RC)"; fi
check_not "b: rail stub NOT executed (negative control)" test -f "$STATE_B/rail-args.txt"
if grep -q 'declined sha=- log=-' "$STATE_B/progress.txt" \
   && grep -q 'wrong_kind' "$STATE_B/comments.jsonl"; then
  pass "b: declined terminal line + reason on the task"
else
  fail "b: declined terminal line + reason on the task"
fi

# ================= (c) unknown repo: declined, rail NOT executed, no clone =========
STATE_C="$(new_state c)"
PAYLOAD_C="$(node -e '
const p = {
  schema: 1,
  kind: "hetero_dispatch",
  run_id: "hetero-test-run-c",
  branch: "feat/offload-x",
  base: "origin/develop",
  base_sha: process.argv[1],
  runner: "grok",
  brief: "SHOULD NEVER RUN",
  brief_ref: null,
};
process.stdout.write(JSON.stringify(p));
' "$SHA_KNOWN")"
write_task "$STATE_C" "$PAYLOAD_C"
run_intake "$REPO_UNKNOWN" "$STATE_C" "$STATE_C/rail-args.txt"
if [ "$RC" -eq 2 ]; then pass "c: unknown repo declines with exit 2"; else fail "c: unknown repo declines with exit 2 (rc=$RC)"; fi
check_not "c: rail stub NOT executed (negative control)" test -f "$STATE_C/rail-args.txt"
if grep -q "base_sha $SHA_KNOWN" "$STATE_C/comments.jsonl" \
   && grep -q 'not a known clone' "$STATE_C/comments.jsonl"; then
  pass "c: reason names the unresolvable base_sha and refuses to clone"
else
  fail "c: reason names the unresolvable base_sha and refuses to clone"
fi
# no clone was created: exactly the two fixture repos exist under the work dir
GITCOUNT="$(find "$WORK" -maxdepth 3 -name .git | wc -l | tr -d ' ')"
if [ "$GITCOUNT" = "2" ]; then
  pass "c: no clone created (git dirs: $GITCOUNT)"
else
  fail "c: no clone created (git dirs: $GITCOUNT, expected 2)"
fi

# ================= (d) ctl gate, pass: [ctl-gate] rc=0, worktree of the commit =====
STATE_D="$(new_state d)"
# A second commit in the known repo: the gate must run in a tree at THIS commit.
( cd "$REPO_KNOWN" && echo tip >> base.txt && git add base.txt && git commit -q -m tip )
SHA_GATE="$(git -C "$REPO_KNOWN" rev-parse HEAD)"
GATE_HEAD_FILE="$WORK/gate-head.txt"
rm -f "$GATE_HEAD_FILE"
PAYLOAD_D="$(node -e '
const p = {
  schema: 1,
  kind: "hetero_ctl_gate",
  host: "ns/build/lane--claude",
  repo: "no-origin-fixture",
  run_id: "gate-test-run-d",
  commit: process.argv[1],
  branch: "feat/offload-x",
  commands: ["test -f base.txt", "git rev-parse HEAD > " + process.argv[2], "true"],
  bogus_field: "never-spliced",
};
process.stdout.write(JSON.stringify(p));
' "$SHA_GATE" "$GATE_HEAD_FILE")"
write_task "$STATE_D" "$PAYLOAD_D"
run_intake "$REPO_KNOWN" "$STATE_D" "$STATE_D/rail-args.txt"
if [ "$RC" -eq 0 ]; then pass "d: gate (pass) exit 0 (relayed)"; else fail "d: gate (pass) exit 0 (rc=$RC)"; fi
check_not "d: the rail stub was NOT executed for a gate payload" test -f "$STATE_D/rail-args.txt"
if grep -q '^\[ctl-gate\] rc=0$' "$STATE_D/comments.jsonl"; then
  pass "d: [ctl-gate] rc=0 comment on the task"
else
  fail "d: [ctl-gate] rc=0 comment (comments: $(tr '\n' ';' < "$STATE_D/comments.jsonl" 2>/dev/null))"
fi
# the verdict line is written FIRST (before the intake's own terminal line)
G_LINE="$(grep -n 'task comment' "$STATE_D/calls.log" | grep '\[ctl-gate\]' | head -1 | cut -d: -f1)"
T_LINE="$(grep -n '^task update ' "$STATE_D/calls.log" | head -1 | cut -d: -f1)"
if [ -n "$G_LINE" ] && [ -n "$T_LINE" ] && [ "$G_LINE" -lt "$T_LINE" ]; then
  pass "d: [ctl-gate] comment ($G_LINE) before the terminal line ($T_LINE)"
else
  fail "d: verdict line first (comment=$G_LINE update=$T_LINE)"
fi
if [ -f "$GATE_HEAD_FILE" ] && [ "$(cat "$GATE_HEAD_FILE")" = "$SHA_GATE" ]; then
  pass "d: commands ran in a worktree checked out at the payload commit"
else
  fail "d: commands ran at the payload commit (head file: $(cat "$GATE_HEAD_FILE" 2>/dev/null || echo '<none>'))"
fi
# the throwaway worktree is cleaned up: the known repo lists only its main worktree
WT_COUNT="$(git -C "$REPO_KNOWN" worktree list | wc -l | tr -d ' ')"
if [ "$WT_COUNT" = "1" ]; then
  pass "d: throwaway worktree removed (worktrees: $WT_COUNT)"
else
  fail "d: throwaway worktree removed (worktrees: $WT_COUNT, expected 1)"
fi

# ================= (e) ctl gate, fail: rc written as-is, later cmds not run ========
STATE_E="$(new_state e)"
GATE_E_LATER="$WORK/gate-e-later.txt"
rm -f "$GATE_E_LATER"
PAYLOAD_E="$(node -e '
const p = {
  schema: 1,
  kind: "hetero_ctl_gate",
  repo: "no-origin-fixture",
  commit: process.argv[1],
  commands: ["true", "exit 3", "touch " + process.argv[2]],
};
process.stdout.write(JSON.stringify(p));
' "$SHA_GATE" "$GATE_E_LATER")"
write_task "$STATE_E" "$PAYLOAD_E"
run_intake "$REPO_KNOWN" "$STATE_E" "$STATE_E/rail-args.txt"
if [ "$RC" -eq 0 ]; then pass "e: gate (fail) exit 0 (the verdict rides on the task)"; else fail "e: gate (fail) exit 0 (rc=$RC)"; fi
if grep -q '^\[ctl-gate\] rc=3$' "$STATE_E/comments.jsonl"; then
  pass "e: [ctl-gate] rc=3 (the failing command's rc, as-is)"
else
  fail "e: [ctl-gate] rc=3 (comments: $(tr '\n' ';' < "$STATE_E/comments.jsonl" 2>/dev/null))"
fi
check_not "e: no command after the failing one ran" test -f "$GATE_E_LATER"

# ================= (f) ctl gate, unknown repo: declined, nothing executed ==========
STATE_F="$(new_state f)"
GATE_F_RAN="$WORK/gate-f-ran.txt"
rm -f "$GATE_F_RAN"
PAYLOAD_F="$(node -e '
const p = {
  schema: 1,
  kind: "hetero_ctl_gate",
  repo: "elsewhere/repo",
  commit: process.argv[1],
  commands: ["touch " + process.argv[2]],
};
process.stdout.write(JSON.stringify(p));
' "$SHA_UNKNOWN" "$GATE_F_RAN")"
write_task "$STATE_F" "$PAYLOAD_F"
run_intake "$REPO_KNOWN" "$STATE_F" "$STATE_F/rail-args.txt"
if [ "$RC" -eq 2 ]; then pass "f: gate on unknown repo declines with exit 2"; else fail "f: gate on unknown repo declines with exit 2 (rc=$RC)"; fi
check_not "f: no gate command executed (negative control)" test -f "$GATE_F_RAN"
check_not "f: no [ctl-gate] verdict posted for a declined gate" grep -q '\[ctl-gate\]' "$STATE_F/comments.jsonl"
if grep -q "commit $SHA_UNKNOWN" "$STATE_F/comments.jsonl" \
   && grep -q 'not a known clone' "$STATE_F/comments.jsonl"; then
  pass "f: reason names the unresolvable commit and refuses to clone"
else
  fail "f: reason names the unresolvable commit and refuses to clone"
fi

# ================= (g) ctl gate, non-hex commit: declined before the clone probe ====
# Negative control for the "commit is a name" hole: "HEAD" (or any branch/tag name)
# resolves in EVERY local clone, so without the object-id check the gate would run
# payload.commands on the build host's OWN HEAD instead of the ctl's tip.
STATE_G="$(new_state g)"
GATE_G_RAN="$WORK/gate-g-ran.txt"
rm -f "$GATE_G_RAN"
PAYLOAD_G="$(node -e '
const p = {
  schema: 1,
  kind: "hetero_ctl_gate",
  repo: "no-origin-fixture",
  commit: "HEAD",
  commands: ["touch " + process.argv[1]],
};
process.stdout.write(JSON.stringify(p));
' "$GATE_G_RAN")"
write_task "$STATE_G" "$PAYLOAD_G"
run_intake "$REPO_KNOWN" "$STATE_G" "$STATE_G/rail-args.txt"
if [ "$RC" -eq 2 ]; then pass "g: gate with commit=HEAD declines with exit 2"; else fail "g: gate with commit=HEAD declines with exit 2 (rc=$RC)"; fi
check_not "g: no gate command executed for a named commit (negative control)" test -f "$GATE_G_RAN"
check_not "g: no [ctl-gate] verdict posted for a declined gate" grep -q '\[ctl-gate\]' "$STATE_G/comments.jsonl"
if grep -q 'not a 40- or 64-hex object id' "$STATE_G/comments.jsonl"; then
  pass "g: reason names the object-id requirement"
else
  fail "g: reason names the object-id requirement (comments: $(tr '\n' ';' < "$STATE_G/comments.jsonl" 2>/dev/null))"
fi

# ================= (h) real fleet format: one Fleet-Task trailer after the JSON =====
# A real fleet-created task carries the trailer fleet auto-appends at the very end;
# the intake must skip exactly that one line and read the JSON above it.
STATE_H="$(new_state h)"
printf 'hetero offload: feat/offload-x\n\n%s\nFleet-Task: %s (put this line as a git trailer on commits for this task)\n' "$PAYLOAD_A" "$TASK_ID" > "$STATE_H/task-text.txt"
run_intake "$REPO_KNOWN" "$STATE_H" "$STATE_H/rail-args.txt"
if [ "$RC" -eq 0 ]; then pass "h: payload followed by the matching Fleet-Task trailer is accepted"; else fail "h: payload followed by the matching Fleet-Task trailer is accepted (rc=$RC)"; fi
[ -f "$STATE_H/rail-args.txt" ] && pass "h: rail was executed" || fail "h: rail was executed"
if [ -f "$STATE_H/rail-prompt.md" ] \
   && [ "$(cat "$STATE_H/rail-prompt.md")" = "DO THE THING
second line of the brief" ]; then
  pass "h: the payload above the trailer was used (brief byte-for-byte)"
else
  fail "h: the payload above the trailer was used (brief byte-for-byte)"
fi

# ================= (i) trailer id differs: declined, reason names the mismatch =====
STATE_I="$(new_state i)"
printf 'hetero offload: feat/offload-x\n\n%s\nFleet-Task: %s (put this line as a git trailer on commits for this task)\n' "$PAYLOAD_A" "01MAA0KHVSD1AJB149AFZVGD5C" > "$STATE_I/task-text.txt"
run_intake "$REPO_KNOWN" "$STATE_I" "$STATE_I/rail-args.txt"
if [ "$RC" -eq 2 ]; then pass "i: trailer naming a different task declines with exit 2"; else fail "i: trailer naming a different task declines with exit 2 (rc=$RC)"; fi
check_not "i: rail stub NOT executed (negative control)" test -f "$STATE_I/rail-args.txt"
if grep -q 'task id mismatch' "$STATE_I/comments.jsonl"; then
  pass "i: reason names the task id mismatch"
else
  fail "i: reason names the task id mismatch (comments: $(tr '\n' ';' < "$STATE_I/comments.jsonl" 2>/dev/null))"
fi

# ================= (j) trailer appears twice: declined, rail NOT executed ==========
STATE_J="$(new_state j)"
printf 'hetero offload: feat/offload-x\n\n%s\nFleet-Task: %s (put this line as a git trailer on commits for this task)\nFleet-Task: %s (put this line as a git trailer on commits for this task)\n' "$PAYLOAD_A" "$TASK_ID" "$TASK_ID" > "$STATE_J/task-text.txt"
run_intake "$REPO_KNOWN" "$STATE_J" "$STATE_J/rail-args.txt"
if [ "$RC" -eq 2 ]; then pass "j: two Fleet-Task trailers decline with exit 2"; else fail "j: two Fleet-Task trailers decline with exit 2 (rc=$RC)"; fi
check_not "j: rail stub NOT executed (negative control)" test -f "$STATE_J/rail-args.txt"

# ================= (k) other text after the JSON: declined, rail NOT executed ======
STATE_K="$(new_state k)"
printf 'hetero offload: feat/offload-x\n\n%s\nsee you tomorrow\n' "$PAYLOAD_A" > "$STATE_K/task-text.txt"
run_intake "$REPO_KNOWN" "$STATE_K" "$STATE_K/rail-args.txt"
if [ "$RC" -eq 2 ]; then pass "k: non-trailer text after the JSON declines with exit 2"; else fail "k: non-trailer text after the JSON declines with exit 2 (rc=$RC)"; fi
check_not "k: rail stub NOT executed (negative control)" test -f "$STATE_K/rail-args.txt"

# ================= (l) no trailer (old format): still accepted ======================
STATE_L="$(new_state l)"
write_task "$STATE_L" "$PAYLOAD_A"
run_intake "$REPO_KNOWN" "$STATE_L" "$STATE_L/rail-args.txt"
if [ "$RC" -eq 0 ]; then pass "l: payload with no Fleet-Task trailer is still accepted"; else fail "l: payload with no Fleet-Task trailer is still accepted (rc=$RC)"; fi
[ -f "$STATE_L/rail-args.txt" ] && pass "l: rail was executed" || fail "l: rail was executed"

echo
if [ "$FAIL" -eq 0 ]; then
  echo "PASS: offload-intake.test.sh"
else
  echo "FAIL: offload-intake.test.sh"
fi
exit "$FAIL"
