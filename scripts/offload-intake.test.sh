#!/usr/bin/env bash
# offload-intake.test.sh — build-host offload intake adapter (scripts/offload-intake.js).
#
# Fake `fleet` stub (task show/update/comment/upload/fetch, call log in order), a
# fake dispatch-hetero (records argv, emits a committed result JSON on stdout), and
# generated rail stubs for the failure/normalization cases (empty, non-JSON,
# truncated, hint-line, array/number last lines; a real committing rail for p).
# Endpoint cases pin a fake host model-pool cache under AUTOPILOT_HOME.
#   (a) normal payload  -> rail flags exactly per the payload mapping, brief byte-for-byte,
#                          terminal line posted BEFORE the [offload:json] comment
#   (b) wrong kind      -> declined (exit 2), rail stub NOT executed (negative control)
#   (b2) our kind, unsupported schema -> declined (exit 2) AND the child is handed back
#                          (result_reported), rail stub NOT executed (negative control)
#   (b3) foreign kind + unsupported schema -> declined, task state untouched
#                          (negative control: the schema check never hands back a
#                          task that is not ours)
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
#   (m) ctl gate + bundle_ref -> fetch/verify the fleet bundle, run commands at its
#                          commit, remove the temp ref
#   (n) ctl gate + corrupted bundle -> declined (exit 2), verify failure, no command/verdict
#   (o) ctl gate + bundle missing the named commit -> declined (exit 2), fetch failure,
#                          no command/verdict, no refs/offload residue
#   (p) real committing rail -> candidate shipped as a fleet bundle (upload marker +
#                          offload_bundle in the result JSON), terminal line real sha
#   (q) rail empty stdout, rc=0     -> published result failure, commit null, no bundle
#   (r) rail non-JSON stdout, rc=0  -> published result failure, commit null, no bundle
#   (s) rail truncated JSON, rc=0   -> published result failure, commit null, no bundle
#   (t) hint line before result JSON -> committed result still read (last line wins)
#   (u) truncated last line after a good JSON line -> failure, never fall back
#   (v) last line is a JSON array   -> failure, no guess
#   (w) last line is a JSON number  -> failure, no guess
#   (x) payload endpoint vs this host's registry: xa llmgw+runner null -> cc-shim,
#                          xb unknown -> local endpoint remap, xc unknown+no local
#                          endpoint decline, xd address decline, xe endpoint+non-cc-shim
#                          decline, xf no engine flags, xg runner local travels unchanged,
#                          xh malformed endpoint declines without echoing raw value,
#                          xi missing error -> null / object error -> JSON string,
#                          xj committed result uploaded byte-identical
#   (y) non-committed precondition_failed result normalized before upload (branch/
#                          commit null, error verbatim, ctl-validator shape)
#   (z) digest-lock probe     -> the sender-held lock marks ONLY the dispatch child
#                          (AUTOPILOT_REFILL_CHILD=1); a lane_busy result from another
#                          holder's lock is repaired (run_id re-bound + a one-line
#                          error naming the lock and holder); no holder, a failed or
#                          unreadable fleet answer, and a missing/short payload task
#                          all leave the child env alone (negative controls inline)
#   (z1) seat proof by a real acceptance write ("offload-intake: 已接單 …" via the
#                          same task-update path as the report; refused -> exit 2 with
#                          the engine never run and no record on the task; whoami/env
#                          no longer consulted; the ctl's own parser never mistakes
#                          the line for a receipt)
#   (g1)-(g6) the two "it has not landed yet" failures (01MB4T41B4TRKXWNM1XTPJQZ3R;
#                          the sender posts the ticket and pushes the base seconds
#                          later, and neither lag was reported as such):
#                          g1 body null on read 1, present on read 2 -> re-read and
#                          the dispatch runs; g2 body never lands -> declined as an
#                          empty body in THIS host's courier, NOT "not a JSON object",
#                          with the re-read budget spent exactly (1 read + 2 re-reads);
#                          g3 base missing on fetch 1 and pushed before fetch 2 -> the
#                          retry sees it and runs; g4 base never pushed -> "is not on
#                          origin (fetched 4 times)"; g5 origin is a path that does not
#                          exist -> "git fetch origin failed … cannot tell whether",
#                          a failed fetch counting as an attempt; g6 origin is a
#                          DIFFERENT repo -> exactly one fetch, no waiting for a push
#                          that cannot help
#
# Run:  timeout 300 env -u TMPDIR TMPDIR=<tmp> bash scripts/offload-intake.test.sh
# Uses throwaway git repos under a mktemp dir (honors TMPDIR); never touches the real
# origin, fleet hub or credentials.

set -u
set -o pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
INTAKE="$REPO_ROOT/scripts/offload-intake.js"
TASK_ID="01MAA0KHVSD1AJB149AFZVGD5B"
export FAKE_FLEET_TASK_LIB="$REPO_ROOT/hooks/tests/lib/fake-fleet-task.js"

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
const fakeTask = require(process.env.FAKE_FLEET_TASK_LIB); // the real task row's rules
if (verb === 'task' && arg[1] === 'show') {
  log('task show ' + arg[2]);
  const text = fs.readFileSync(path.join(state, 'task-text.txt'), 'utf8');
  const nl = text.indexOf('\n');
  const title = nl >= 0 ? text.slice(0, nl) : text;
  let body = nl >= 0 ? text.slice(nl + 1) : '';
  // Empty-body mode (cases g5/g6): $OFFLOAD_STATE/body-null holds how many reads must
  // answer with "body": null — the courier replying before the posted text landed.
  // Each such read decrements it (removing it at zero), so a case can say "null on
  // read 1, the real body on read 2" or "null forever". Absent file: unchanged.
  const nullFile = path.join(state, 'body-null');
  if (fs.existsSync(nullFile)) {
    const left = parseInt(fs.readFileSync(nullFile, 'utf8').trim(), 10) || 0;
    if (left > 0) {
      if (left - 1 > 0) fs.writeFileSync(nullFile, String(left - 1));
      else fs.unlinkSync(nullFile);
      body = null;
    }
  }
  const { state: st, progress, comments } = fakeTask.row(state);
  // The sender's address (namespace/courier/member): the intake reads the courier
  // segment for the digest-lock probe. Overridable per state dir; the default names
  // the courier the lock fixtures below grant/deny.
  const requester = fs.existsSync(path.join(state, 'requester.txt'))
    ? fs.readFileSync(path.join(state, 'requester.txt'), 'utf8').trim()
    : 'testns/test-ctl/lane';
  process.stdout.write(JSON.stringify({ task_id: arg[2], state: st, title, body, progress, comments, requester }) + '\n');
  process.exit(0);
}
if (verb === 'message' && arg[1] === 'verify') {
  log('message verify ' + arg[2]);
  // $OFFLOAD_STATE/hub-fail = how many reads the hub refuses first. Otherwise it answers
  // hub-message.json when a case wrote one, else the posted text as it was sent.
  const failFile = path.join(state, 'hub-fail');
  const left = fs.existsSync(failFile) ? parseInt(fs.readFileSync(failFile, 'utf8'), 10) || 0 : 0;
  if (left > 0) {
    fs.writeFileSync(failFile, String(left - 1));
    process.stderr.write('not found\n');
    process.exit(1);
  }
  const f = path.join(state, 'hub-message.json');
  process.stdout.write(fs.existsSync(f) ? fs.readFileSync(f, 'utf8')
    : JSON.stringify({ message_id: arg[2], content: fs.readFileSync(path.join(state, 'task-text.txt'), 'utf8'), truncated: false }));
  process.exit(0);
}
if (verb === 'lock' && arg[1] === 'list') {
  log('lock list');
  // Query failure: a marker file makes the fleet answer like an unreachable hub —
  // the intake must degrade to "no marker" (the child env untouched), never crash.
  if (fs.existsSync(path.join(state, 'locks-fail'))) {
    process.stderr.write('fleet: hub unreachable\n');
    process.exit(1);
  }
  const locks = path.join(state, 'locks.json');
  process.stdout.write(fs.existsSync(locks) ? fs.readFileSync(locks, 'utf8') : '[]\n');
  process.exit(0);
}
if (verb === 'whoami') {
  log('whoami ' + arg.slice(1).join(' '));
  if (fs.existsSync(path.join(state, 'whoami-fail'))) {
    process.stderr.write('fleet: courier socket not found\n');
    process.exit(1);
  }
  const wf = path.join(state, 'whoami.txt');
  const who = fs.existsSync(wf)
    ? fs.readFileSync(wf, 'utf8').trim()
    : '{"address":"testns/test-build/intake--claude","member":"intake--claude"}';
  process.stdout.write(who + '\n');
  process.exit(0);
}
if (verb === 'task' && arg[1] === 'update') {
  log('task update ' + arg[2] + ' ' + (arg[3] || ''));
  // Refusal mode: the hub answers like the real fleet when the calling process's
  // origin is not an attributed seat — the write is rejected, nothing is stored.
  if (fs.existsSync(path.join(state, 'update-refuse'))) {
    process.stderr.write('refused: unattributed write (no seat claims this process)\n');
    process.exit(3);
  }
  const w = fakeTask.taskWrite(state, arg.slice(1));
  process.stderr.write(w.err);
  process.exit(w.rc);
}
if (verb === 'task' && (arg[1] === 'comment' || arg[1] === 'close')) {
  log('task ' + arg[1] + ' ' + arg[2] + ' ' + (arg[1] === 'close' ? arg[4] || '' : arg[3] || ''));
  const w = fakeTask.taskWrite(state, arg.slice(1));
  process.stderr.write(w.err);
  process.exit(w.rc);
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

# --- sandbox pool cache ----------------------------------------------------------
# The intake judges endpoint names against the published local_engines rows too, and
# that pool reads the HOST's own model-pool cache (${AUTOPILOT_HOME:-~/.autopilot})
# whenever the feed is unreachable — the fake fleet answers no `feed show`. Without a
# pinned cache the endpoint tests below are at the mercy of whichever engines THIS
# host has published (a second row serving the model flips the remap's
# exactly-one-endpoint rule into a decline). One deterministic fake row:
# glimmer-1.5 is served by llmgw; every other section reads as builtin.
POOL_HOME="$WORK/autopilot-home"
mkdir -p "$POOL_HOME"
node -e '
const fs = require("fs");
const cache = {
  cache_schema: "model-pool-cache/2",
  section_sources: {
    cloud_operators: "builtin",
    data_class_policy: "builtin",
    cn_repo_allowlist_families: "builtin",
    private_code_exceptions: "builtin",
    role_pools: "builtin",
    trio: "builtin",
    local_engines: "feed",
  },
  doc: {
    schema: "fleet.model-pool/1",
    local_engines: [
      {
        id: "glimmer-local",
        model: "glimmer-1.5",
        dispatch: { endpoint: "llmgw", rank: 1, roles: ["implementer"] },
      },
      // qwen4-a3b is ALSO served by the tracked registry (qwen4_35b_local), so
      // this pool row makes it a TWO-endpoint model: the no-endpoint inference
      // must leave it untouched (the exactly-one-endpoint rule).
      {
        id: "qwen4-pool",
        model: "qwen4-a3b",
        // Non in-code endpoint: a loopback base_url keeps the row listed.
        dispatch: { endpoint: "pool_qwen_ep", base_url: "http://127.0.0.1:8081/v1", rank: 1, roles: ["implementer"] },
      },
    ],
  },
};
fs.writeFileSync(process.argv[1], JSON.stringify(cache));
' "$POOL_HOME/model-pool.cache.json"

# --- fake rail -------------------------------------------------------------------
cat > "$BIN/fake-rail" <<'EOF'
#!/usr/bin/env node
'use strict';
// fake dispatch-hetero: records argv (one flag/value pair per line), copies the
// prompt file the way a real rail consumes it, emits a committed result JSON.
const fs = require('fs');
const args = process.argv.slice(2);
fs.writeFileSync(process.env.FAKE_RAIL_ARGS, args.map((a) => JSON.stringify(a)).join('\n') + '\n');
// The dispatch CHILD's view of the refill marker, recorded when the test asks for it
// (FAKE_RAIL_ENV set): 'set' only when the intake itself put AUTOPILOT_REFILL_CHILD=1
// into the child's environment — never an ambient value of the parent shell (the
// runner pins the parent's variable to empty).
if (process.env.FAKE_RAIL_ENV) {
  fs.writeFileSync(process.env.FAKE_RAIL_ENV, (process.env.AUTOPILOT_REFILL_CHILD === '1' ? 'set' : 'unset') + '\n');
}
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
if (process.env.FAKE_RAIL_MODE === 'digest_gate' && process.env.AUTOPILOT_REFILL_CHILD !== '1') {
  // Real rail digest-lock gate shape: the marker lets a sender-held dispatch skip
  // the acquire; without it a held digest lock answers lane_busy (exit 75).
  process.stdout.write(JSON.stringify({
    status: 'lane_busy',
    task: process.env.FAKE_RAIL_TASK || '01MAA0KHVSD1AJB149AFZVGD5B',
    digest_holder: process.env.FAKE_RAIL_HOLDER || 'test-other',
  }) + '\n');
  process.exit(75);
}
if (process.env.FAKE_RAIL_MODE === 'precondition') {
  // die_precondition shape (same fields, but `branch` is the requested-branch
  // STRING and `commit` is null) and the real rail's exit 2. The intake must
  // normalize this to the frozen contract shape before uploading it.
  process.stdout.write(JSON.stringify({
    status: 'precondition_failed',
    runner: 'grok',
    model: 'grok-4.5',
    branch: val('--branch') || 'feat/offload-x',
    base: val('--base') || 'origin/develop',
    commit: null,
    files_changed: 0,
    insertions: 0,
    deletions: 0,
    worktree: null,
    agent_log: null,
    error: 'data class gate: private repo over a non-local endpoint is refused',
    dispatcher_called: false,
    model_calls: 0,
    mutation_attempts: 0,
    gate_attempts: 0,
    resources_created: 0,
    run_id: val('--run-id') || 'rail-generated-run',
  }) + '\n');
  process.exit(2);
}
if (process.env.FAKE_RAIL_MODE === 'lane_busy') {
  // The REAL dispatch-hetero.sh digest-lock refusal (scripts/dispatch-hetero.sh, the
  // lane_busy verdict taken before any model call): the exact document and exit 75
  // the rail emits when digest:<ticket> is held by another live dispatch. The ctl-side
  // consumption of the intake's normalized version of this document is exercised
  // end-to-end in scripts/dispatch-hetero-offload.test.js.
  process.stdout.write(JSON.stringify({
    status: 'lane_busy',
    task: process.env.FAKE_RAIL_TASK || '01MAA0KHVSD1AJB149AFZVGD5B',
    digest_holder: process.env.FAKE_RAIL_HOLDER || 'test-other',
  }) + '\n');
  process.exit(75);
}
if (process.env.FAKE_RAIL_DOC) {
  // A non-committed rail document for the verification sentence cases (vv-*).
  process.stdout.write(JSON.stringify({ ...result, branch: null, commit: null, ...JSON.parse(process.env.FAKE_RAIL_DOC) }) + '\n');
  process.exit(0);
}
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
  # INTAKE_EXTRA_ENV (optional, test-side only): extra `NAME=value` env assignments
  # handed to the intake process, e.g. an ambient CLAUDE_CODE_SESSION_ID or a short
  # FLEET_SEAT the seat check must be indifferent to.
  # AUTOPILOT_REFILL_CHILD= pins the parent's marker to empty: the fake rail's
  # 'set' verdict must come from the intake's own child-env decision, never from an
  # ambient value of the shell running this suite (empty means not-a-refill-child
  # to the real rail's `${AUTOPILOT_REFILL_CHILD:-0} != 1` gate).
  ( cd "$cwd" && env \
      -u FLEET_ADDRESS -u AUTOPILOT_FLEET_ADDRESS -u FLEET_MEMBER -u FLEET_SEAT \
      -u CLAUDE_CODE_SESSION_ID -u AUTOPILOT_SESSION_ID \
      ${INTAKE_EXTRA_ENV:+"$INTAKE_EXTRA_ENV"} \
      AUTOPILOT_HOME="$POOL_HOME" \
      AUTOPILOT_FLEET_BIN="$BIN/fleet" \
      AUTOPILOT_REFILL_CHILD="${PARENT_REFILL_CHILD-}" \
      OFFLOAD_INTAKE_DISPATCH_BIN="${OFFLOAD_INTAKE_DISPATCH_BIN:-$BIN/fake-rail}" \
      OFFLOAD_STATE="$state" \
      FAKE_RAIL_ARGS="$railargs" \
      FAKE_RAIL_PROMPT_COPY="$state/rail-prompt.md" \
      node "$INTAKE" "$TASK_ID" ) >/dev/null 2>"$state/intake-stderr.log" || RC=$?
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

# order: upload -> terminal line -> [offload:json] -> close. Both lines are comments: the
# close replaces the progress field, so a receipt kept there is gone when the ctl looks.
L_UPLOAD="$(grep -n '^upload ' "$STATE_A/calls.log" | head -1 | cut -d: -f1)"
L_LINE="$(grep -n '^task comment [^ ]* \[dispatch:' "$STATE_A/calls.log" | cut -d: -f1)"
L_COMMENT="$(grep -n '^task comment [^ ]* \[offload:json\]' "$STATE_A/calls.log" | cut -d: -f1)"
L_CLOSE="$(grep -n '^task close ' "$STATE_A/calls.log" | cut -d: -f1)"
if [ -n "$L_UPLOAD" ] && [ -n "$L_LINE" ] && [ -n "$L_COMMENT" ] && [ -n "$L_CLOSE" ] \
   && [ "$L_UPLOAD" -lt "$L_LINE" ] && [ "$L_LINE" -lt "$L_COMMENT" ] && [ "$L_COMMENT" -lt "$L_CLOSE" ] \
   && [ "$L_CLOSE" = "$(wc -l < "$STATE_A/calls.log" | tr -d ' ')" ]; then
  pass "a: upload ($L_UPLOAD), terminal line ($L_LINE), [offload:json] ($L_COMMENT), then the close as the last call ($L_CLOSE)"
else
  fail "a: receipt order (upload=$L_UPLOAD line=$L_LINE comment=$L_COMMENT close=$L_CLOSE)"
fi

# the acceptance write went FIRST (before upload, before the terminal line), through
# the same task-update path, and it is not shaped like a receipt the ctl could mistake
ACCEPT_LINE="$(grep '^task update ' "$STATE_A/calls.log" | head -1)"
if [ "$ACCEPT_LINE" = "task update $TASK_ID offload-intake: 已接單 hetero-test-run-1" ]; then
  pass "a: the acceptance write (已接單) is the first task write"
else
  fail "a: acceptance write first (got: $ACCEPT_LINE)"
fi
case "$ACCEPT_LINE" in
  *" [dispatch:"*|*" [offload:json]"*|*" [ctl-gate]"*)
    fail "a: acceptance line must not use a receipt grammar ($ACCEPT_LINE)" ;;
  "task update "$TASK_ID" offload-intake: 已接單 "*)
    pass "a: acceptance line uses no receipt grammar" ;;
  *) fail "a: acceptance line uses no receipt grammar ($ACCEPT_LINE)" ;;
esac

EXPECTED_LINE="[dispatch:offload-intake] hetero-test-run-1 committed sha=$(printf 'c%.0s' {1..39})a log=/fake/agent.log"
if [ "$(head -1 "$STATE_A/comments.jsonl")" = "$EXPECTED_LINE" ]; then
  pass "a: terminal line grammar + fields"
else
  fail "a: terminal line (got: $(head -1 "$STATE_A/comments.jsonl"))"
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

# ================= (pub) publish_branch + public-allowlisted repo: declined,
# rail NOT executed (01MATMAXSK; negative control for the intake-side public guard).
# The guard judges the repo owner/name against the public-repo allowlist
# (derived, not hand-written: `gh api 'users/cookys/repos?per_page=100' --jq
# '[.[]|select(.private==false)|.full_name]'` — 20 repos incl. cookys/autopilot,
# cookys/codeforge, cookys/fluffos; NOT the host: a private github.com
# repo (pub4, cookys/hangar) is allowed through. ====
STATE_PUB="$(new_state pub)"
PAYLOAD_PUB="$(node -e '
const p = {
  schema: 1,
  kind: "hetero_dispatch",
  run_id: "hetero-test-run-pub",
  branch: "feat/offload-pub",
  base: "origin/develop",
  base_sha: process.argv[1],
  runner: "grok",
  model: "grok-4.5",
  timeouts: { wall: "9m", idle: "5m", hard: "1h" },
  wall_seconds: 540,
  brief: "SHOULD NEVER RUN",
  brief_ref: null,
  publish_branch: "origin",
  repo: "git@" + "github.com:cookys/autopilot.git",
};
process.stdout.write(JSON.stringify(p));
' "$SHA_KNOWN")"
write_task "$STATE_PUB" "$PAYLOAD_PUB"
run_intake "$REPO_KNOWN" "$STATE_PUB" "$STATE_PUB/rail-args.txt"
if [ "$RC" -eq 2 ]; then pass "pub: publish_branch on public cookys/autopilot declines with exit 2"; else fail "pub: publish_branch on public cookys/autopilot declines with exit 2 (rc=$RC)"; fi
check_not "pub: rail stub NOT executed (negative control)" test -f "$STATE_PUB/rail-args.txt"
if grep -q 'declined sha=- log=-' "$STATE_PUB/comments.jsonl" \
   && grep -q 'publish_branch is refused' "$STATE_PUB/comments.jsonl" \
   && grep -q 'cookys/autopilot' "$STATE_PUB/comments.jsonl"; then
  pass "pub: declined terminal line + reason naming the public repo on the task"
else
  fail "pub: declined terminal line + reason naming the public repo on the task"
fi

# (pub2) same, but the repo host carries a trailing DNS root dot (github.com.)
# — owner/name still names the public repo, so it must still refuse.
STATE_PUB2="$(new_state pub2)"
PAYLOAD_PUB2="$(node -e '
const p = {
  schema: 1,
  kind: "hetero_dispatch",
  run_id: "hetero-test-run-pub2",
  branch: "feat/offload-pub2",
  base: "origin/develop",
  base_sha: process.argv[1],
  runner: "grok",
  model: "grok-4.5",
  timeouts: { wall: "9m", idle: "5m", hard: "1h" },
  wall_seconds: 540,
  brief: "SHOULD NEVER RUN",
  brief_ref: null,
  publish_branch: "origin",
  repo: "git@" + "github.com.:cookys/autopilot.git",
};
process.stdout.write(JSON.stringify(p));
' "$SHA_KNOWN")"
write_task "$STATE_PUB2" "$PAYLOAD_PUB2"
run_intake "$REPO_KNOWN" "$STATE_PUB2" "$STATE_PUB2/rail-args.txt"
if [ "$RC" -eq 2 ] && grep -q 'publish_branch is refused' "$STATE_PUB2/comments.jsonl"; then
  pass "pub2: trailing-dot github.com. host also declines"
else
  fail "pub2: trailing-dot github.com. host also declines (rc=$RC)"
fi
check_not "pub2: rail stub NOT executed (negative control)" test -f "$STATE_PUB2/rail-args.txt"

# (pub3) the second public repo on the allowlist: cookys/codeforge + publish_branch
# declines, rail NOT executed.
STATE_PUB3="$(new_state pub3)"
PAYLOAD_PUB3="$(node -e '
const p = {
  schema: 1,
  kind: "hetero_dispatch",
  run_id: "hetero-test-run-pub3",
  branch: "feat/offload-pub3",
  base: "origin/develop",
  base_sha: process.argv[1],
  runner: "grok",
  model: "grok-4.5",
  timeouts: { wall: "9m", idle: "5m", hard: "1h" },
  wall_seconds: 540,
  brief: "SHOULD NEVER RUN",
  brief_ref: null,
  publish_branch: "origin",
  repo: "git@" + "github.com:cookys/codeforge.git",
};
process.stdout.write(JSON.stringify(p));
' "$SHA_KNOWN")"
write_task "$STATE_PUB3" "$PAYLOAD_PUB3"
run_intake "$REPO_KNOWN" "$STATE_PUB3" "$STATE_PUB3/rail-args.txt"
if [ "$RC" -eq 2 ] && grep -q 'publish_branch is refused' "$STATE_PUB3/comments.jsonl" \
   && grep -q 'cookys/codeforge' "$STATE_PUB3/comments.jsonl"; then
  pass "pub3: publish_branch on public cookys/codeforge declines"
else
  fail "pub3: publish_branch on public cookys/codeforge declines (rc=$RC)"
fi
check_not "pub3: rail stub NOT executed (negative control)" test -f "$STATE_PUB3/rail-args.txt"

# (pub4) a PRIVATE github.com repo (cookys/hangar) + publish_branch: the host
# alone no longer refuses — the run goes through to the rail (exit 0).
STATE_PUB4="$(new_state pub4)"
PAYLOAD_PUB4="$(node -e '
const p = {
  schema: 1,
  kind: "hetero_dispatch",
  run_id: "hetero-test-run-pub4",
  branch: "feat/offload-pub4",
  base: "origin/develop",
  base_sha: process.argv[1],
  runner: "grok",
  model: "grok-4.5",
  timeouts: { wall: "9m", idle: "5m", hard: "1h" },
  wall_seconds: 540,
  brief: "PRIVATE REPO PUBLISH IS FINE",
  brief_ref: null,
  publish_branch: "origin",
  repo: "git@" + "github.com:cookys/hangar.git",
};
process.stdout.write(JSON.stringify(p));
' "$SHA_KNOWN")"
write_task "$STATE_PUB4" "$PAYLOAD_PUB4"
run_intake "$REPO_KNOWN" "$STATE_PUB4" "$STATE_PUB4/rail-args.txt"
if [ "$RC" -eq 0 ]; then pass "pub4: publish_branch on private cookys/hangar is allowed (exit 0)"; else fail "pub4: publish_branch on private cookys/hangar is allowed (rc=$RC)"; fi
[ -f "$STATE_PUB4/rail-args.txt" ] && pass "pub4: rail was executed for the private repo" || fail "pub4: rail was executed for the private repo"

# (pub5) a third public repo from the same API-derived list (not just the two
# originally named): cookys/fluffos + publish_branch declines.
STATE_PUB5="$(new_state pub5)"
PAYLOAD_PUB5="$(node -e '
const p = {
  schema: 1,
  kind: "hetero_dispatch",
  run_id: "hetero-test-run-pub5",
  branch: "feat/offload-pub5",
  base: "origin/develop",
  base_sha: process.argv[1],
  runner: "grok",
  model: "grok-4.5",
  timeouts: { wall: "9m", idle: "5m", hard: "1h" },
  wall_seconds: 540,
  brief: "SHOULD NEVER RUN",
  brief_ref: null,
  publish_branch: "origin",
  repo: "https://github.com/cookys/fluffos.git",
};
process.stdout.write(JSON.stringify(p));
' "$SHA_KNOWN")"
write_task "$STATE_PUB5" "$PAYLOAD_PUB5"
run_intake "$REPO_KNOWN" "$STATE_PUB5" "$STATE_PUB5/rail-args.txt"
if [ "$RC" -eq 2 ] && grep -q 'publish_branch is refused' "$STATE_PUB5/comments.jsonl" \
   && grep -q 'cookys/fluffos' "$STATE_PUB5/comments.jsonl"; then
  pass "pub5: publish_branch on public cookys/fluffos declines"
else
  fail "pub5: publish_branch on public cookys/fluffos declines (rc=$RC)"
fi
check_not "pub5: rail stub NOT executed (negative control)" test -f "$STATE_PUB5/rail-args.txt"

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
if grep -q 'declined sha=- log=-' "$STATE_B/comments.jsonl" \
   && grep -q 'wrong_kind' "$STATE_B/comments.jsonl"; then
  pass "b: declined terminal line + reason on the task"
else
  fail "b: declined terminal line + reason on the task"
fi

# fleet refuses a comment over 4,000 bytes: a longer reason is cut, never lost
STATE_BL="$(new_state bl)"
write_task "$STATE_BL" "$(node -e 'process.stdout.write(JSON.stringify({ schema: 1, kind: "字".repeat(3000) }))')"
run_intake "$REPO_KNOWN" "$STATE_BL" "$STATE_BL/rail-args.txt"
if [ "$RC" -eq 2 ] && grep -q '^offload-intake declined: payload kind is .*…$' "$STATE_BL/comments.jsonl" \
   && grep -q '^\[dispatch:offload-intake\] - declined ' "$STATE_BL/comments.jsonl"; then
  pass "b: a reason over fleet's comment limit still reaches the task, cut"
else
  fail "b: a reason over fleet's comment limit still reaches the task (rc=$RC)"
fi

# ============ (b2) our kind, unsupported schema: declined AND handed back =========
# MUST-FIX schema-decline-left-open: the kind identifies the child BEFORE any check can
# decline — a recognized kind with an unsupported schema is still our child, so the
# decline posts the reason AND closes the task (result_reported): never left running.
STATE_B2="$(new_state b2)"
write_task "$STATE_B2" "$(node -e '
const p = {
  schema: 2,
  kind: "hetero_dispatch",
  run_id: "hetero-test-run-b2",
  branch: "feat/offload-x",
  base: "origin/develop",
  base_sha: process.argv[1],
  brief: "SHOULD NEVER RUN",
  brief_ref: null,
};
process.stdout.write(JSON.stringify(p));
' "$SHA_KNOWN")"
run_intake "$REPO_KNOWN" "$STATE_B2" "$STATE_B2/rail-args.txt"
if [ "$RC" -eq 2 ]; then pass "b2: unsupported schema declines with exit 2"; else fail "b2: unsupported schema declines with exit 2 (rc=$RC)"; fi
check_not "b2: rail stub NOT executed (negative control)" test -f "$STATE_B2/rail-args.txt"
if grep -q 'payload schema is 2, expected 1' "$STATE_B2/comments.jsonl"; then
  pass "b2: the schema mismatch reason reaches the task"
else
  fail "b2: the schema mismatch reason reaches the task"
fi
B2_STATE="$(cat "$STATE_B2/state.txt" 2>/dev/null || echo running)"
if [ "$B2_STATE" = "result_reported" ]; then
  pass "b2: the declined offload child is handed back (result_reported)"
else
  fail "b2: the declined offload child is handed back (state: $B2_STATE, expected result_reported)"
fi

# ============ (b3) negative control: a foreign kind stays untouched ================
# The schema check alone must not hand back a task that never carried our kind:
# refusal only, its state stays what it was.
STATE_B3="$(new_state b3)"
write_task "$STATE_B3" "$(node -e '
const p = { schema: 2, kind: "wrong_kind", run_id: "hetero-test-run-b3", branch: "feat/offload-x", base: "origin/develop", brief: "SHOULD NEVER RUN", brief_ref: null };
process.stdout.write(JSON.stringify(p));
')"
run_intake "$REPO_KNOWN" "$STATE_B3" "$STATE_B3/rail-args.txt"
B3_STATE="$(cat "$STATE_B3/state.txt" 2>/dev/null || echo running)"
if [ "$RC" -eq 2 ] && [ "$B3_STATE" = "running" ]; then
  pass "b3: a foreign kind declines without touching the task state (negative control)"
else
  fail "b3: a foreign kind declines without touching the task state (rc=$RC, state: $B3_STATE)"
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
T_LINE="$(grep -n '^task comment [^ ]* \[dispatch:' "$STATE_D/calls.log" | cut -d: -f1)"
C_LINE="$(grep -n '^task close ' "$STATE_D/calls.log" | cut -d: -f1)"
if [ -n "$G_LINE" ] && [ -n "$T_LINE" ] && [ -n "$C_LINE" ] && [ "$G_LINE" -lt "$T_LINE" ] && [ "$T_LINE" -lt "$C_LINE" ]; then
  pass "d: [ctl-gate] comment ($G_LINE) before the terminal line ($T_LINE)"
else
  fail "d: verdict line first (verdict=$G_LINE line=$T_LINE close=$C_LINE)"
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

# ================= (vg) ctl gate: a test run that never started is not a pass =====
vg_case() { # vg_case <name> <commands-json> <expected rc> <not_run: yes|no>
  local s p; s="$(new_state "vg-$1")"
  p="$(node -e 'process.stdout.write(JSON.stringify({schema:1,kind:"hetero_ctl_gate",repo:"no-origin-fixture",commit:process.argv[1],commands:JSON.parse(process.argv[2])}))' "$SHA_GATE" "$2")"
  write_task "$s" "$p"
  run_intake "$REPO_KNOWN" "$s" "$s/rail-args.txt"
  local said=no
  grep -qE "^\[ctl-gate\] not_run ${5:-bwrap 開不了隔離，多半是驗收已在隔離裡、測試自己又包一層，測試沒有跑；bwrap: No permissions}" "$s/comments.jsonl" && said=yes
  if [ "$RC" -eq 0 ] && grep -q "^\[ctl-gate\] rc=$3\$" "$s/comments.jsonl" && [ "$said" = "$4" ]; then
    pass "vg-$1: rc=$3 not_run=$4"
  else
    fail "vg-$1: expected rc=$3 not_run=$4 (rc=$RC comments=$(tr '\n' ';' < "$s/comments.jsonl" 2>/dev/null))"
  fi
}
NS_CMD='echo \"bwrap: No permissions to create a new namespace\"'
vg_case piped "[\"$NS_CMD | tail -1\",\"true\"]" 125 yes
vg_case nonzero "[\"$NS_CMD; exit 1\"]" 1 yes
vg_case later-real-red "[\"$NS_CMD\",\"exit 3\"]" 3 no
# some tests ran and some did not; a program the gate host does not have
vg_case partial "[\"echo ok 1 a; $NS_CMD\"]" 125 yes 'bwrap 開不了隔離，多半是驗收已在隔離裡、測試自己又包一層，這部分沒有跑；bwrap: No permissions'
vg_case own-skip "[\"echo ok 1 a; echo ok 2 b '#' skip no sandbox; $NS_CMD\"]" 0 no
vg_case no-program '["no-such-program-xyz"]' 127 yes '.*no-such-program-xyz'
vg_case red-and-127 '["echo FAIL: real; no-such-program-xyz"]' 127 no '.*no-such-program-xyz'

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
# ================= (m) ctl gate with bundle_ref: tip arrives via fleet bundle =====
# The tip is a commit in a DIFFERENT repo (not in REPO_KNOWN); only the bundle
# carries it. The intake must fleet-fetch it, verify it, import it into a temp
# ref, run the commands at exactly that commit, and delete the temp ref.
SRC_REPO="$WORK/repo-src"
mkdir -p "$SRC_REPO"
git init -q -b main "$SRC_REPO"
git -C "$SRC_REPO" config user.name intake-test
git -C "$SRC_REPO" config user.email placeholder-id
echo base > "$SRC_REPO/base.txt"
git -C "$SRC_REPO" add base.txt
git -C "$SRC_REPO" commit -q -m base
BASE_SRC="$(git -C "$SRC_REPO" rev-parse HEAD)"
echo tip >> "$SRC_REPO/base.txt"
git -C "$SRC_REPO" add base.txt
git -C "$SRC_REPO" commit -q -m tip
TIP_SRC="$(git -C "$SRC_REPO" rev-parse HEAD)"
BUNDLE_SRC="$WORK/gate.bundle"
git -C "$SRC_REPO" bundle create "$BUNDLE_SRC" HEAD "^$BASE_SRC" >/dev/null
# The intake's clone is a clone of the SOURCE repo (same history, stale by one
# commit): the bundle is a range from the shared base, so the prerequisite is
# present and the fetch imports just the tip commit.
SRC_CLONE="$WORK/repo-src-clone"
# Scrub the harness's ambient GIT_CONFIG_* (protocol.*.allow=never) for this
# local-path clone — the fixture's other git calls only read local repos.
env -u GIT_CONFIG_COUNT -u GIT_CONFIG_KEY_0 -u GIT_CONFIG_KEY_1 -u GIT_CONFIG_KEY_2 \
  -u GIT_CONFIG_KEY_3 -u GIT_CONFIG_KEY_4 -u GIT_CONFIG_KEY_5 -u GIT_CONFIG_KEY_6 \
  -u GIT_CONFIG_KEY_7 -u GIT_CONFIG_KEY_8 -u GIT_CONFIG_VALUE_0 -u GIT_CONFIG_VALUE_1 \
  -u GIT_CONFIG_VALUE_2 -u GIT_CONFIG_VALUE_3 -u GIT_CONFIG_VALUE_4 -u GIT_CONFIG_VALUE_5 \
  -u GIT_CONFIG_VALUE_6 -u GIT_CONFIG_VALUE_7 -u GIT_CONFIG_VALUE_8 -u GIT_ALLOW_PROTOCOL \
  git -c protocol.file.allow=always clone -q "$SRC_REPO" "$SRC_CLONE"
git -C "$SRC_CLONE" reset -q --hard "$BASE_SRC"
STATE_M="$(new_state m)"
mkdir -p "$STATE_M/uploads"
cp "$BUNDLE_SRC" "$STATE_M/uploads/bundle-ref-m"
GATE_M_HEAD="$WORK/gate-m-head.txt"
rm -f "$GATE_M_HEAD"
PAYLOAD_M="$(node -e '
const p = {
  schema: 1,
  kind: "hetero_ctl_gate",
  repo: "no-origin-fixture",
  commit: process.argv[1],
  bundle_ref: "bundle-ref-m",
  bundle_base: process.argv[2],
  commands: ["git rev-parse HEAD > " + process.argv[3]],
};
process.stdout.write(JSON.stringify(p));
' "$TIP_SRC" "$BASE_SRC" "$GATE_M_HEAD")"
write_task "$STATE_M" "$PAYLOAD_M"
run_intake "$SRC_CLONE" "$STATE_M" "$STATE_M/rail-args.txt"
if [ "$RC" -eq 0 ]; then pass "m: gate with bundle_ref exits 0"; else fail "m: gate with bundle_ref exits 0 (rc=$RC)"; fi
if [ -f "$GATE_M_HEAD" ] && [ "$(cat "$GATE_M_HEAD")" = "$TIP_SRC" ]; then
  pass "m: commands ran at the bundle commit"
else
  fail "m: commands ran at the bundle commit (head file: $(cat "$GATE_M_HEAD" 2>/dev/null || echo '<none>'))"
fi
if grep -q '^\[ctl-gate\] rc=0$' "$STATE_M/comments.jsonl"; then
  pass "m: [ctl-gate] rc=0 posted"
else
  fail "m: [ctl-gate] rc=0 posted (comments: $(tr '\n' ';' < "$STATE_M/comments.jsonl" 2>/dev/null))"
fi
if [ -z "$(git -C "$SRC_CLONE" for-each-ref --format='%(refname)' "refs/offload/$TIP_SRC")" ]; then
  pass "m: temp ref refs/offload/<commit> was deleted after the run"
else
  fail "m: temp ref refs/offload/<commit> was deleted after the run"
fi

# ================= (n) ctl gate with a corrupted bundle: declined, nothing runs ====
STATE_N="$(new_state n)"
mkdir -p "$STATE_N/uploads"
printf 'not a bundle at all\n' > "$STATE_N/uploads/bundle-ref-n"
GATE_N_RAN="$WORK/gate-n-ran.txt"
rm -f "$GATE_N_RAN"
PAYLOAD_N="$(node -e '
const p = {
  schema: 1,
  kind: "hetero_ctl_gate",
  repo: "no-origin-fixture",
  commit: process.argv[1],
  bundle_ref: "bundle-ref-n",
  commands: ["touch " + process.argv[2]],
};
process.stdout.write(JSON.stringify(p));
' "$TIP_SRC" "$GATE_N_RAN")"
write_task "$STATE_N" "$PAYLOAD_N"
run_intake "$REPO_KNOWN" "$STATE_N" "$STATE_N/rail-args.txt"
if [ "$RC" -eq 2 ]; then pass "n: corrupted bundle declines with exit 2"; else fail "n: corrupted bundle declines with exit 2 (rc=$RC)"; fi
check_not "n: no gate command executed for a corrupted bundle (negative control)" test -f "$GATE_N_RAN"
check_not "n: no [ctl-gate] verdict posted for a corrupted bundle" grep -q '\[ctl-gate\]' "$STATE_N/comments.jsonl"
if grep -q 'failed git bundle verify' "$STATE_N/comments.jsonl"; then
  pass "n: reason names the bundle verify failure"
else
  fail "n: reason names the bundle verify failure (comments: $(tr '\n' ';' < "$STATE_N/comments.jsonl" 2>/dev/null))"
fi

# ================= (o) ctl gate with a bundle that cannot fetch the named commit =
# The bundle carries $TIP_SRC, but the payload names a well-formed 40-hex commit
# that exists in NO repository. Run in $SRC_CLONE, whose prerequisite ($BASE_SRC)
# is present, so the run reaches the bundle fetch instead of ending early on a
# missing prerequisite: the intake must decline at the fetch ("could not be
# fetched into"), never run a gate command, never post a [ctl-gate] verdict,
# and leave no refs/offload/<commit> residue. The absent commit is computed
# with sha1sum over fixed text, never hard-coded.
STATE_O="$(new_state o)"
mkdir -p "$STATE_O/uploads"
cp "$BUNDLE_SRC" "$STATE_O/uploads/bundle-ref-o"
GATE_O_RAN="$WORK/gate-o-ran.txt"
rm -f "$GATE_O_RAN"
MISSING_SHA="$(printf 'offload-intake (o) absent commit fixture\n' | sha1sum | awk '{print $1}')"
PAYLOAD_O="$(node -e '
const p = {
  schema: 1,
  kind: "hetero_ctl_gate",
  repo: "no-origin-fixture",
  commit: process.argv[1],
  bundle_ref: "bundle-ref-o",
  commands: ["touch " + process.argv[2]],
};
process.stdout.write(JSON.stringify(p));
' "$MISSING_SHA" "$GATE_O_RAN")"
write_task "$STATE_O" "$PAYLOAD_O"
run_intake "$SRC_CLONE" "$STATE_O" "$STATE_O/rail-args.txt"
if [ "$RC" -eq 2 ]; then pass "o: bundle naming an absent commit declines with exit 2"; else fail "o: bundle naming an absent commit declines with exit 2 (rc=$RC)"; fi
check_not "o: no gate command executed for an absent commit (negative control)" test -f "$GATE_O_RAN"
check_not "o: no [ctl-gate] verdict posted for an absent commit" grep -q '\[ctl-gate\]' "$STATE_O/comments.jsonl"
if grep -q 'could not be fetched into' "$STATE_O/comments.jsonl"; then
  pass "o: reason names the bundle fetch failure for the named commit"
else
  fail "o: reason names the bundle fetch failure for the named commit (comments: $(tr '\n' ';' < "$STATE_O/comments.jsonl" 2>/dev/null))"
fi
check_not "o: not a bundle-verify failure (the bundle itself is well-formed)" grep -q 'failed git bundle verify' "$STATE_O/comments.jsonl"
if [ -z "$(git -C "$SRC_CLONE" for-each-ref --format='%(refname)' "refs/offload/$MISSING_SHA")" ]; then
  pass "o: no refs/offload/<commit> residue left behind"
else
  fail "o: no refs/offload/<commit> residue left behind"
fi

# ================= (p) dispatch with a real committed rail: bundle shipped =====
# A rail that really commits in the intake's clone: the intake must ship the
# candidate as a fleet bundle (upload marker + offload_bundle in the result
# JSON) and post the receipt pair with the real commit sha.
STATE_P="$(new_state p)"
mkdir -p "$STATE_P/uploads"
PAYLOAD_P="$(node -e '
const p = {
  schema: 1,
  kind: "hetero_dispatch",
  run_id: "offload-intake-p",
  repo: "no-origin-fixture",
  branch: "feat/intake-p",
  base: "origin/develop",
  base_sha: process.argv[1],
  brief: "real commit\n",
  runner: "grok",
  model: "grok-4.5",
  effort: "low",
  size: "S",
  timeouts: { wall: "15s", idle: "5s", hard: "15s" },
};
process.stdout.write(JSON.stringify(p));
' "$(git -C "$REPO_KNOWN" rev-parse HEAD)")"
write_task "$STATE_P" "$PAYLOAD_P"
P_RAIL="$WORK/p-rail.sh"
cat > "$P_RAIL" <<'EOF'
#!/usr/bin/env bash
# Parse --branch, commit a real change in the cwd (the intake's repo root seam
# checkout), and print the result JSON.
branch=""
while [ $# -gt 0 ]; do
  case "$1" in
    --branch) branch="$2"; shift 2 ;;
    *) shift ;;
  esac
done
echo k > p.txt
git add p.txt
git -c user.email=k@k -c user.name=k commit -q -m "p commit"
head="$(git rev-parse HEAD)"
printf '{"status":"committed","branch":"%s","commit":"%s","base":null,"run_id":"offload-intake-p"}\n' "$branch" "$head"
EOF
chmod +x "$P_RAIL"
export OFFLOAD_INTAKE_DISPATCH_BIN="$P_RAIL"
run_intake "$REPO_KNOWN" "$STATE_P" "$STATE_P/rail-args.txt"
unset OFFLOAD_INTAKE_DISPATCH_BIN
if [ "$RC" -eq 0 ]; then pass "p: committed dispatch with a real rail exits 0"; else fail "p: committed dispatch with a real rail exits 0 (rc=$RC)"; fi
if grep -q '^upload ' "$STATE_P/calls.log"; then
  pass "p: candidate bundle was uploaded before the terminal line"
else
  fail "p: candidate bundle was uploaded before the terminal line (log: $(tr '\n' ';' < "$STATE_P/calls.log" 2>/dev/null))"
fi
P_UPLOADS="$STATE_P/uploads"
# Two uploads exist: the candidate bundle (binary) and the result JSON. The
# result is the only upload whose content parses as JSON with a status field.
P_UPLOADED_RESULT="$(for _f in "$P_UPLOADS"/*; do [ -f "$_f" ] || continue; node -e 'try{const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));if(d&&typeof d==="object"&&typeof d.status==="string")process.exit(0)}catch{}process.exit(1)' "$_f" 2>/dev/null && printf '%s\n' "$_f"; done | head -1)"
if [ -n "$P_UPLOADED_RESULT" ] && node -e '
const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
if (!d.offload_bundle || typeof d.offload_bundle.ref !== "string" || !/^[0-9a-f]{64}$/.test(d.offload_bundle.ref)) process.exit(1);
if (d.offload_bundle.commit !== d.commit) process.exit(2);
' "$P_UPLOADED_RESULT"; then
  pass "p: result JSON carries offload_bundle with the real commit sha"
else
  fail "p: result JSON carries offload_bundle with the real commit sha (uploaded: $(ls "$P_UPLOADS" 2>/dev/null | tr '\n' ';'))"
fi
if grep -q '^\[dispatch:offload-intake\] offload-intake-p committed sha=' "$STATE_P/comments.jsonl"; then
  pass "p: terminal line carries the real commit sha"
else
  fail "p: terminal line carries the real commit sha (comments: $(cat "$STATE_P/comments.jsonl" 2>/dev/null || echo '<none>'))"
fi

# ================= (q) fake dispatch, empty stdout, rc=0: failure, no bundle ====
# A rail that exits 0 but prints nothing must NOT be relayed as committed: the
# published result is the synthetic failure document, with no offload_bundle.
STATE_Q="$(new_state q)"
mkdir -p "$STATE_Q/uploads"
PAYLOAD_Q="$(node -e '
const p = {
  schema: 1,
  kind: "hetero_dispatch",
  run_id: "offload-intake-q",
  branch: "feat/intake-q",
  base: "origin/develop",
  base_sha: process.argv[1],
  brief: "empty rail\n",
  runner: "grok",
  model: "grok-4.5",
  effort: "low",
  size: "S",
  timeouts: { wall: "15s", idle: "5s", hard: "15s" },
};
process.stdout.write(JSON.stringify(p));
' "$(git -C "$REPO_KNOWN" rev-parse HEAD)")"
write_task "$STATE_Q" "$PAYLOAD_Q"
Q_RAIL="$WORK/q-rail.sh"
printf '#!/usr/bin/env bash\nexit 0\n' > "$Q_RAIL"
chmod +x "$Q_RAIL"
export OFFLOAD_INTAKE_DISPATCH_BIN="$Q_RAIL"
run_intake "$REPO_KNOWN" "$STATE_Q" "$STATE_Q/rail-args.txt"
unset OFFLOAD_INTAKE_DISPATCH_BIN
if [ "$RC" -eq 0 ]; then pass "q: empty-stdout dispatch exits 0 (relayed as failure)"; else fail "q: empty-stdout dispatch exits 0 (rc=$RC)"; fi
Q_UPLOADED_RESULT="$(for _f in "$STATE_Q/uploads"/*; do [ -f "$_f" ] || continue; node -e 'try{const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));if(d&&typeof d==="object"&&typeof d.status==="string")process.exit(0)}catch{}process.exit(1)' "$_f" 2>/dev/null && printf '%s\n' "$_f"; done | head -1)"
if [ -n "$Q_UPLOADED_RESULT" ] && node -e '
const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
if (d.status !== "failure") process.exit(1);
if (d.commit !== null) process.exit(2);
if ("offload_bundle" in d) process.exit(3);
if (!/without a parseable result JSON/.test(d.error || "")) process.exit(4);
' "$Q_UPLOADED_RESULT"; then
  pass "q: published result is failure, commit null, no offload_bundle"
else
  fail "q: published result is failure, commit null, no offload_bundle (uploaded: $(ls "$STATE_Q/uploads" 2>/dev/null | tr '\n' ';'))"
fi
if grep -q '^\[dispatch:offload-intake\] offload-intake-q failure sha=-' "$STATE_Q/comments.jsonl"; then
  pass "q: terminal line is failure sha=-"
else
  fail "q: terminal line is failure sha=- (comments: $(cat "$STATE_Q/comments.jsonl" 2>/dev/null || echo '<none>'))"
fi

# ================= (r) fake dispatch, non-JSON stdout, rc=0: failure, no bundle ==
STATE_R="$(new_state r)"
mkdir -p "$STATE_R/uploads"
PAYLOAD_R="$(node -e '
const p = {
  schema: 1,
  kind: "hetero_dispatch",
  run_id: "offload-intake-r",
  branch: "feat/intake-r",
  base: "origin/develop",
  base_sha: process.argv[1],
  brief: "noise rail\n",
  runner: "grok",
  model: "grok-4.5",
  effort: "low",
  size: "S",
  timeouts: { wall: "15s", idle: "5s", hard: "15s" },
};
process.stdout.write(JSON.stringify(p));
' "$(git -C "$REPO_KNOWN" rev-parse HEAD)")"
write_task "$STATE_R" "$PAYLOAD_R"
R_RAIL="$WORK/r-rail.sh"
printf '#!/usr/bin/env bash\nprintf "not json at all\\n"\nexit 0\n' > "$R_RAIL"
chmod +x "$R_RAIL"
export OFFLOAD_INTAKE_DISPATCH_BIN="$R_RAIL"
run_intake "$REPO_KNOWN" "$STATE_R" "$STATE_R/rail-args.txt"
unset OFFLOAD_INTAKE_DISPATCH_BIN
if [ "$RC" -eq 0 ]; then pass "r: non-JSON-stdout dispatch exits 0 (relayed as failure)"; else fail "r: non-JSON-stdout dispatch exits 0 (rc=$RC)"; fi
R_UPLOADED_RESULT="$(for _f in "$STATE_R/uploads"/*; do [ -f "$_f" ] || continue; node -e 'try{const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));if(d&&typeof d==="object"&&typeof d.status==="string")process.exit(0)}catch{}process.exit(1)' "$_f" 2>/dev/null && printf '%s\n' "$_f"; done | head -1)"
if [ -n "$R_UPLOADED_RESULT" ] && node -e '
const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
if (d.status !== "failure") process.exit(1);
if (d.commit !== null) process.exit(2);
if ("offload_bundle" in d) process.exit(3);
if (!/without a parseable result JSON/.test(d.error || "")) process.exit(4);
' "$R_UPLOADED_RESULT"; then
  pass "r: published result is failure, commit null, no offload_bundle"
else
  fail "r: published result is failure, commit null, no offload_bundle (uploaded: $(ls "$STATE_R/uploads" 2>/dev/null | tr '\n' ';'))"
fi
if grep -q '^\[dispatch:offload-intake\] offload-intake-r failure sha=-' "$STATE_R/comments.jsonl"; then
  pass "r: terminal line is failure sha=-"
else
  fail "r: terminal line is failure sha=- (comments: $(cat "$STATE_R/comments.jsonl" 2>/dev/null || echo '<none>'))"
fi

# ================= (s) fake dispatch, truncated JSON stdout, rc=0: failure =======
STATE_S="$(new_state s)"
mkdir -p "$STATE_S/uploads"
PAYLOAD_S="$(node -e '
const p = {
  schema: 1,
  kind: "hetero_dispatch",
  run_id: "offload-intake-s",
  branch: "feat/intake-s",
  base: "origin/develop",
  base_sha: process.argv[1],
  brief: "truncated rail\n",
  runner: "grok",
  model: "grok-4.5",
  effort: "low",
  size: "S",
  timeouts: { wall: "15s", idle: "5s", hard: "15s" },
};
process.stdout.write(JSON.stringify(p));
' "$(git -C "$REPO_KNOWN" rev-parse HEAD)")"
write_task "$STATE_S" "$PAYLOAD_S"
S_RAIL="$WORK/s-rail.sh"
printf '#!/usr/bin/env bash\nprintf "{\\"status\\":\\"committed\\",\\"commit\\":\\"abc\\n"\nexit 0\n' > "$S_RAIL"
chmod +x "$S_RAIL"
export OFFLOAD_INTAKE_DISPATCH_BIN="$S_RAIL"
run_intake "$REPO_KNOWN" "$STATE_S" "$STATE_S/rail-args.txt"
unset OFFLOAD_INTAKE_DISPATCH_BIN
if [ "$RC" -eq 0 ]; then pass "s: truncated-JSON dispatch exits 0 (relayed as failure)"; else fail "s: truncated-JSON dispatch exits 0 (rc=$RC)"; fi
S_UPLOADED_RESULT="$(for _f in "$STATE_S/uploads"/*; do [ -f "$_f" ] || continue; node -e 'try{const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));if(d&&typeof d==="object"&&typeof d.status==="string")process.exit(0)}catch{}process.exit(1)' "$_f" 2>/dev/null && printf '%s\n' "$_f"; done | head -1)"
if [ -n "$S_UPLOADED_RESULT" ] && node -e '
const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
if (d.status !== "failure") process.exit(1);
if (d.commit !== null) process.exit(2);
if ("offload_bundle" in d) process.exit(3);
if (!/without a parseable result JSON/.test(d.error || "")) process.exit(4);
' "$S_UPLOADED_RESULT"; then
  pass "s: published result is failure, commit null, no offload_bundle (truncated JSON not trusted)"
else
  fail "s: published result is failure, commit null, no offload_bundle (uploaded: $(ls "$STATE_S/uploads" 2>/dev/null | tr '\n' ';'))"
fi
if grep -q '^\[dispatch:offload-intake\] offload-intake-s failure sha=-' "$STATE_S/comments.jsonl"; then
  pass "s: terminal line is failure sha=-"
else
  fail "s: terminal line is failure sha=- (comments: $(cat "$STATE_S/comments.jsonl" 2>/dev/null || echo '<none>'))"
fi

# Helpers for the rail-stdout parsing cases below: the published result is the
# one uploaded file that parses as JSON with a string status field.
assert_failure_doc() { # assert_failure_doc <state> <desc>
  local _f _ok=0
  for _f in "$1"/uploads/*; do
    [ -f "$_f" ] || continue
    if node -e '
const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
if (d.status !== "failure") process.exit(1);
if (d.commit !== null) process.exit(2);
if ("offload_bundle" in d) process.exit(3);
if (!/without a parseable result JSON/.test(d.error || "")) process.exit(4);
' "$_f" 2>/dev/null; then _ok=1; break; fi
  done
  if [ "$_ok" -eq 1 ]; then pass "$2: published result is failure, commit null, no offload_bundle"; else fail "$2: published result is failure, commit null, no offload_bundle (uploaded: $(ls "$1/uploads" 2>/dev/null | tr '\n' ';'))"; fi
}
assert_terminal_failure() { # assert_terminal_failure <state> <run_id> <desc>
  if grep -q "^\[dispatch:offload-intake\] $2 failure sha=-" "$1/comments.jsonl" 2>/dev/null; then
    pass "$3: terminal line is failure sha=-"
  else
    fail "$3: terminal line is failure sha=- (comments: $(cat "$1/comments.jsonl" 2>/dev/null || echo '<none>'))"
  fi
}

# ================= (t) hint line before the result JSON: committed still read ====
# A re-dispatched cloud engine prints `actual_engine: …` first and the result
# JSON last; the intake must read the last line, not fail the whole relay.
STATE_T="$(new_state t)"
mkdir -p "$STATE_T/uploads"
PAYLOAD_T="$(node -e '
const p = {
  schema: 1,
  kind: "hetero_dispatch",
  run_id: "offload-intake-t",
  branch: "feat/intake-t",
  base: "origin/develop",
  base_sha: process.argv[1],
  brief: "hint rail\n",
  runner: "grok",
  model: "grok-4.7",
  effort: "low",
  size: "S",
  timeouts: { wall: "15s", idle: "5s", hard: "15s" },
};
process.stdout.write(JSON.stringify(p));
' "$(git -C "$REPO_KNOWN" rev-parse HEAD)")"
write_task "$STATE_T" "$PAYLOAD_T"
T_RAIL="$WORK/t-rail.sh"
printf '#!/usr/bin/env bash\nprintf "actual_engine: grok/grok-4.7 (re-dispatched after engine_unavailable)\\n"\nprintf "{\\"status\\":\\"committed\\",\\"branch\\":\\"feat/intake-t\\",\\"commit\\":\\"dddddddddddddddddddddddddddddddddddddddd\\",\\"base\\":null,\\"run_id\\":\\"offload-intake-t\\"}\\n"\nexit 0\n' > "$T_RAIL"
chmod +x "$T_RAIL"
export OFFLOAD_INTAKE_DISPATCH_BIN="$T_RAIL"
run_intake "$REPO_KNOWN" "$STATE_T" "$STATE_T/rail-args.txt"
unset OFFLOAD_INTAKE_DISPATCH_BIN
if [ "$RC" -eq 0 ]; then pass "t: hint-line dispatch exits 0 (relayed)"; else fail "t: hint-line dispatch exits 0 (rc=$RC)"; fi
T_OK=0
for _f in "$STATE_T"/uploads/*; do
  [ -f "$_f" ] || continue
  if node -e '
const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
if (d.status !== "committed") process.exit(1);
if (d.run_id !== "offload-intake-t") process.exit(2);
' "$_f" 2>/dev/null; then T_OK=1; break; fi
done
if [ "$T_OK" -eq 1 ]; then pass "t: published status is committed (hint line before the JSON ignored)"; else fail "t: published status is committed (uploaded: $(ls "$STATE_T/uploads" 2>/dev/null | tr '\n' ';'))"; fi
if grep -q '^\[dispatch:offload-intake\] offload-intake-t committed sha=' "$STATE_T/comments.jsonl" 2>/dev/null; then
  pass "t: terminal line is committed"
else
  fail "t: terminal line is committed (comments: $(cat "$STATE_T/comments.jsonl" 2>/dev/null || echo '<none>'))"
fi

# ================= (u) truncated last line: never fall back to an earlier line ==
# A complete result earlier in stdout must NOT be picked up when the last
# non-blank line is truncated JSON: the relay is a failure, not a guess.
STATE_U="$(new_state u)"
mkdir -p "$STATE_U/uploads"
PAYLOAD_U="$(node -e '
const p = {
  schema: 1,
  kind: "hetero_dispatch",
  run_id: "offload-intake-u",
  branch: "feat/intake-u",
  base: "origin/develop",
  base_sha: process.argv[1],
  brief: "truncated-after-good rail\n",
  runner: "grok",
  model: "grok-4.7",
  effort: "low",
  size: "S",
  timeouts: { wall: "15s", idle: "5s", hard: "15s" },
};
process.stdout.write(JSON.stringify(p));
' "$(git -C "$REPO_KNOWN" rev-parse HEAD)")"
write_task "$STATE_U" "$PAYLOAD_U"
U_RAIL="$WORK/u-rail.sh"
printf '#!/usr/bin/env bash\nprintf "{\\"status\\":\\"committed\\",\\"branch\\":\\"feat/intake-u\\",\\"commit\\":\\"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee\\",\\"run_id\\":\\"offload-intake-u\\"}\\n"\nprintf "{\\"status\\":\\"committed\\",\\"commit\\":\\"abc\\n"\nexit 0\n' > "$U_RAIL"
chmod +x "$U_RAIL"
export OFFLOAD_INTAKE_DISPATCH_BIN="$U_RAIL"
run_intake "$REPO_KNOWN" "$STATE_U" "$STATE_U/rail-args.txt"
unset OFFLOAD_INTAKE_DISPATCH_BIN
if [ "$RC" -eq 0 ]; then pass "u: truncated-last-line dispatch exits 0 (relayed as failure)"; else fail "u: truncated-last-line dispatch exits 0 (rc=$RC)"; fi
assert_failure_doc "$STATE_U" "u"
assert_terminal_failure "$STATE_U" "offload-intake-u" "u"

# ================= (v) last line is a JSON array: failure, no guess ==============
STATE_V="$(new_state v)"
mkdir -p "$STATE_V/uploads"
PAYLOAD_V="$(node -e '
const p = {
  schema: 1,
  kind: "hetero_dispatch",
  run_id: "offload-intake-v",
  branch: "feat/intake-v",
  base: "origin/develop",
  base_sha: process.argv[1],
  brief: "array rail\n",
  runner: "grok",
  model: "grok-4.7",
  effort: "low",
  size: "S",
  timeouts: { wall: "15s", idle: "5s", hard: "15s" },
};
process.stdout.write(JSON.stringify(p));
' "$(git -C "$REPO_KNOWN" rev-parse HEAD)")"
write_task "$STATE_V" "$PAYLOAD_V"
V_RAIL="$WORK/v-rail.sh"
printf '#!/usr/bin/env bash\nprintf "actual_engine: grok/grok-4.7 (re-dispatched)\\n"\nprintf "[{\\"status\\":\\"committed\\"}]\\n"\nexit 0\n' > "$V_RAIL"
chmod +x "$V_RAIL"
export OFFLOAD_INTAKE_DISPATCH_BIN="$V_RAIL"
run_intake "$REPO_KNOWN" "$STATE_V" "$STATE_V/rail-args.txt"
unset OFFLOAD_INTAKE_DISPATCH_BIN
if [ "$RC" -eq 0 ]; then pass "v: array-last-line dispatch exits 0 (relayed as failure)"; else fail "v: array-last-line dispatch exits 0 (rc=$RC)"; fi
assert_failure_doc "$STATE_V" "v"
assert_terminal_failure "$STATE_V" "offload-intake-v" "v"

# ================= (w) last line is a JSON number: failure, no guess =============
STATE_W="$(new_state w)"
mkdir -p "$STATE_W/uploads"
PAYLOAD_W="$(node -e '
const p = {
  schema: 1,
  kind: "hetero_dispatch",
  run_id: "offload-intake-w",
  branch: "feat/intake-w",
  base: "origin/develop",
  base_sha: process.argv[1],
  brief: "number rail\n",
  runner: "grok",
  model: "grok-4.7",
  effort: "low",
  size: "S",
  timeouts: { wall: "15s", idle: "5s", hard: "15s" },
};
process.stdout.write(JSON.stringify(p));
' "$(git -C "$REPO_KNOWN" rev-parse HEAD)")"
write_task "$STATE_W" "$PAYLOAD_W"
W_RAIL="$WORK/w-rail.sh"
printf '#!/usr/bin/env bash\nprintf "actual_engine: grok/grok-4.7 (re-dispatched)\\n"\nprintf "42\\n"\nexit 0\n' > "$W_RAIL"
chmod +x "$W_RAIL"
export OFFLOAD_INTAKE_DISPATCH_BIN="$W_RAIL"
run_intake "$REPO_KNOWN" "$STATE_W" "$STATE_W/rail-args.txt"
unset OFFLOAD_INTAKE_DISPATCH_BIN
if [ "$RC" -eq 0 ]; then pass "w: number-last-line dispatch exits 0 (relayed as failure)"; else fail "w: number-last-line dispatch exits 0 (rc=$RC)"; fi
assert_failure_doc "$STATE_W" "w"
assert_terminal_failure "$STATE_W" "offload-intake-w" "w"

# ================= (x) payload endpoint: judged against THIS host's registry ======
# (a) endpoint llmgw + model glimmer-1.5 + runner null → relayed as
#     --runner cc-shim --endpoint llmgw --model glimmer-1.5
STATE_XA="$(new_state xa)"
PAYLOAD_XA="$(node -e '
const p = {
  schema: 1, kind: "hetero_dispatch", task: "01MAA0KHVSD1AJB149AFZVGD5B",
  run_id: "hetero-test-run-xa", branch: "feat/offload-x", base: "origin/develop",
  base_sha: process.argv[1], runner: null, model: "glimmer-1.5",
  timeouts: { wall: "9m", idle: "5m", hard: null }, wall_seconds: 540,
  brief: "endpoint relay\n", brief_ref: null, publish_branch: null,
  endpoint: "llmgw", local_only: true,
};
process.stdout.write(JSON.stringify(p));
' "$SHA_KNOWN")"
write_task "$STATE_XA" "$PAYLOAD_XA"
run_intake "$REPO_KNOWN" "$STATE_XA" "$STATE_XA/rail-args.txt"
if [ "$RC" -eq 0 ]; then pass "xa: intake exit 0 (relayed)"; else fail "xa: intake exit 0 (rc=$RC)"; fi
rail_arg_x() { # rail_arg_x <state> <flag> -> the value after <flag> in the recorded argv
  grep -A1 "^\"$2\"$" "$1/rail-args.txt" 2>/dev/null | tail -1 | sed 's/^"//; s/"$//'
}
if [ "$(rail_arg_x "$STATE_XA" --endpoint)" = "llmgw" ] \
   && [ "$(rail_arg_x "$STATE_XA" --runner)" = "cc-shim" ] \
   && [ "$(rail_arg_x "$STATE_XA" --model)" = "glimmer-1.5" ]; then
  pass "xa: endpoint llmgw relayed with --runner cc-shim --endpoint llmgw --model glimmer-1.5"
else
  fail "xa: flags (endpoint=$(rail_arg_x "$STATE_XA" --endpoint) runner=$(rail_arg_x "$STATE_XA" --runner) model=$(rail_arg_x "$STATE_XA" --model))"
fi

# (b) unknown endpoint name + local_only + a model this host serves → remap
STATE_XB="$(new_state xb)"
PAYLOAD_XB="$(node -e '
const p = {
  schema: 1, kind: "hetero_dispatch", task: "01MAA0KHVSD1AJB149AFZVGD5B",
  run_id: "hetero-test-run-xb", branch: "feat/offload-x", base: "origin/develop",
  base_sha: process.argv[1], runner: null, model: "glimmer-1.5",
  timeouts: { wall: "9m", idle: "5m", hard: null }, wall_seconds: 540,
  brief: "endpoint remap\n", brief_ref: null, publish_branch: null,
  endpoint: "nosuch-ep", local_only: true,
};
process.stdout.write(JSON.stringify(p));
' "$SHA_KNOWN")"
write_task "$STATE_XB" "$PAYLOAD_XB"
run_intake "$REPO_KNOWN" "$STATE_XB" "$STATE_XB/rail-args.txt"
if [ "$RC" -eq 0 ] && [ "$(rail_arg_x "$STATE_XB" --endpoint)" = "llmgw" ]; then
  pass "xb: unknown endpoint remapped to the local endpoint serving the model (llmgw)"
else
  fail "xb: remap (rc=$RC endpoint=$(rail_arg_x "$STATE_XB" --endpoint))"
fi
if grep -q "note: endpoint nosuch-ep unknown here; model glimmer-1.5 is served by local endpoint llmgw; using it" "$STATE_XB/intake-stderr.log"; then
  pass "xb: remap note on stderr"
else
  fail "xb: remap note on stderr"
fi

# (c) unknown endpoint, no local endpoint serves the model → decline, rail NOT run
STATE_XC="$(new_state xc)"
PAYLOAD_XC="$(node -e '
const p = {
  schema: 1, kind: "hetero_dispatch", task: "01MAA0KHVSD1AJB149AFZVGD5B",
  run_id: "hetero-test-run-xc", branch: "feat/offload-x", base: "origin/develop",
  base_sha: process.argv[1], runner: null, model: "no-such-model-anywhere",
  timeouts: { wall: "9m", idle: "5m", hard: null }, wall_seconds: 540,
  brief: "endpoint decline\n", brief_ref: null, publish_branch: null,
  endpoint: "nosuch-ep", local_only: true,
};
process.stdout.write(JSON.stringify(p));
' "$SHA_KNOWN")"
write_task "$STATE_XC" "$PAYLOAD_XC"
run_intake "$REPO_KNOWN" "$STATE_XC" "$STATE_XC/rail-args.txt"
if [ "$RC" -eq 2 ] && [ ! -f "$STATE_XC/rail-args.txt" ]; then
  pass "xc: decline rc=2, rail NOT executed"
else
  fail "xc: decline (rc=$RC rail-args=$([ -f "$STATE_XC/rail-args.txt" ] && echo yes || echo no))"
fi
XC_REASON="$(grep 'offload-intake declined:' "$STATE_XC/comments.jsonl" | tail -1)"
if printf '%s' "$XC_REASON" | grep -q "not a local endpoint" \
   && printf '%s' "$XC_REASON" | grep -q "llmgw" \
   && ! printf '%s' "$XC_REASON" | grep -q "http"; then
  pass "xc: reason names the local endpoints (names only, no URL)"
else
  fail "xc: reason (got: $XC_REASON)"
fi

# (d) an address instead of a name → decline, rail NOT run
STATE_XD="$(new_state xd)"
PAYLOAD_XD="$(node -e '
const p = {
  schema: 1, kind: "hetero_dispatch", task: "01MAA0KHVSD1AJB149AFZVGD5B",
  run_id: "hetero-test-run-xd", branch: "feat/offload-x", base: "origin/develop",
  base_sha: process.argv[1], runner: null, model: "glimmer-1.5",
  timeouts: { wall: "9m", idle: "5m", hard: null }, wall_seconds: 540,
  brief: "endpoint address\n", brief_ref: null, publish_branch: null,
  endpoint: "http://x.invalid/v1", local_only: true,
};
process.stdout.write(JSON.stringify(p));
' "$SHA_KNOWN")"
write_task "$STATE_XD" "$PAYLOAD_XD"
run_intake "$REPO_KNOWN" "$STATE_XD" "$STATE_XD/rail-args.txt"
if [ "$RC" -eq 2 ] && [ ! -f "$STATE_XD/rail-args.txt" ] \
   && grep -q "endpoint must be a name, not an address" "$STATE_XD/comments.jsonl"; then
  pass "xd: URL-shaped endpoint declined (endpoint must be a name, not an address)"
else
  fail "xd: address decline (rc=$RC)"
fi

# (e) endpoint with a non-cc-shim runner → decline
STATE_XE="$(new_state xe)"
PAYLOAD_XE="$(node -e '
const p = {
  schema: 1, kind: "hetero_dispatch", task: "01MAA0KHVSD1AJB149AFZVGD5B",
  run_id: "hetero-test-run-xe", branch: "feat/offload-x", base: "origin/develop",
  base_sha: process.argv[1], runner: "codex", model: "glimmer-1.5",
  timeouts: { wall: "9m", idle: "5m", hard: null }, wall_seconds: 540,
  brief: "endpoint runner\n", brief_ref: null, publish_branch: null,
  endpoint: "llmgw", local_only: true,
};
process.stdout.write(JSON.stringify(p));
' "$SHA_KNOWN")"
write_task "$STATE_XE" "$PAYLOAD_XE"
run_intake "$REPO_KNOWN" "$STATE_XE" "$STATE_XE/rail-args.txt"
if [ "$RC" -eq 2 ] && [ ! -f "$STATE_XE/rail-args.txt" ] \
   && grep -q "endpoint requires runner cc-shim" "$STATE_XE/comments.jsonl"; then
  pass "xe: endpoint + runner codex declined (endpoint requires runner cc-shim)"
else
  fail "xe: runner decline (rc=$RC)"
fi

# (f) no endpoint, runner/model null → no --runner/--model/--endpoint flags at all
STATE_XF="$(new_state xf)"
PAYLOAD_XF="$(node -e '
const p = {
  schema: 1, kind: "hetero_dispatch", task: "01MAA0KHVSD1AJB149AFZVGD5B",
  run_id: "hetero-test-run-xf", branch: "feat/offload-x", base: "origin/develop",
  base_sha: process.argv[1], runner: null, model: null,
  timeouts: { wall: "9m", idle: "5m", hard: null }, wall_seconds: 540,
  brief: "executor picks\n", brief_ref: null, publish_branch: null,
  endpoint: null, local_only: false,
};
process.stdout.write(JSON.stringify(p));
' "$SHA_KNOWN")"
write_task "$STATE_XF" "$PAYLOAD_XF"
run_intake "$REPO_KNOWN" "$STATE_XF" "$STATE_XF/rail-args.txt"
if [ "$RC" -eq 0 ] && ! grep -q '^"--runner"$\|^"--model"$\|^"--endpoint"$' "$STATE_XF/rail-args.txt"; then
  pass "xf: no engine flags when the payload carries none (the rail's own logic decides)"
else
  fail "xf: bare payload flags (rc=$RC)"
fi

# (xg) runner "local" + a local endpoint: the dispatch program's own daily spelling
# (--runner local --endpoint <name>). The runner travels UNCHANGED to the rail.
STATE_XG="$(new_state xg)"
PAYLOAD_XG="$(node -e '
const p = {
  schema: 1, kind: "hetero_dispatch", task: "01MAA0KHVSD1AJB149AFZVGD5B",
  run_id: "hetero-test-run-xg", branch: "feat/offload-x", base: "origin/develop",
  base_sha: process.argv[1], runner: "local", model: "glimmer-1.5",
  timeouts: { wall: "9m", idle: "5m", hard: null }, wall_seconds: 540,
  brief: "local runner relay\n", brief_ref: null, publish_branch: null,
  endpoint: "llmgw", local_only: true,
};
process.stdout.write(JSON.stringify(p));
' "$SHA_KNOWN")"
write_task "$STATE_XG" "$PAYLOAD_XG"
run_intake "$REPO_KNOWN" "$STATE_XG" "$STATE_XG/rail-args.txt"
if [ "$RC" -eq 0 ]; then
  pass "xg: runner local + local endpoint accepted (rc=0)"
else
  fail "xg: runner local + local endpoint accepted (rc=$RC)"
fi
if [ "$(rail_arg_x "$STATE_XG" --runner)" = "local" ] \
   && [ "$(rail_arg_x "$STATE_XG" --endpoint)" = "llmgw" ] \
   && [ "$(rail_arg_x "$STATE_XG" --model)" = "glimmer-1.5" ]; then
  pass "xg: runner local travels unchanged with --endpoint llmgw --model glimmer-1.5"
else
  fail "xg: rail flags (runner=$(rail_arg_x "$STATE_XG" --runner) endpoint=$(rail_arg_x "$STATE_XG" --endpoint) model=$(rail_arg_x "$STATE_XG" --model))"
fi

# (xi-infer) no endpoint carried: a local model served by exactly ONE local
# endpoint gets that endpoint inferred; anything else travels untouched.
# (1) runner cc-shim + glimmer-1.5 -> --endpoint llmgw, runner preserved, note.
STATE_XI1="$(new_state xi-infer1)"
PAYLOAD_XI1="$(node -e '
const p = {
  schema: 1, kind: "hetero_dispatch", task: "01MAA0KHVSD1AJB149AFZVGD5B",
  run_id: "hetero-test-run-xi-infer1", branch: "feat/offload-x", base: "origin/develop",
  base_sha: process.argv[1], runner: "cc-shim", model: "glimmer-1.5",
  timeouts: { wall: "9m", idle: "5m", hard: null }, wall_seconds: 540,
  brief: "infer endpoint\n", brief_ref: null, publish_branch: null,
  endpoint: null, local_only: false,
};
process.stdout.write(JSON.stringify(p));
' "$SHA_KNOWN")"
write_task "$STATE_XI1" "$PAYLOAD_XI1"
run_intake "$REPO_KNOWN" "$STATE_XI1" "$STATE_XI1/rail-args.txt"
if [ "$RC" -eq 0 ] && [ "$(rail_arg_x "$STATE_XI1" --endpoint)" = "llmgw" ] \
   && [ "$(rail_arg_x "$STATE_XI1" --runner)" = "cc-shim" ] \
   && [ "$(rail_arg_x "$STATE_XI1" --model)" = "glimmer-1.5" ]; then
  pass "xi-infer1: no endpoint + cc-shim + local model -> --endpoint llmgw"
else
  fail "xi-infer1: inference (rc=$RC endpoint=$(rail_arg_x "$STATE_XI1" --endpoint) runner=$(rail_arg_x "$STATE_XI1" --runner))"
fi
if grep -q "offload-intake: note: no endpoint carried; model glimmer-1.5 is served by local endpoint llmgw; using it" "$STATE_XI1/intake-stderr.log"; then
  pass "xi-infer1: inference note on stderr"
else
  fail "xi-infer1: inference note on stderr"
fi

# (2) runner null + glimmer-1.5 -> --runner cc-shim --endpoint llmgw
STATE_XI2="$(new_state xi-infer2)"
PAYLOAD_XI2="$(node -e '
const p = {
  schema: 1, kind: "hetero_dispatch", task: "01MAA0KHVSD1AJB149AFZVGD5B",
  run_id: "hetero-test-run-xi-infer2", branch: "feat/offload-x", base: "origin/develop",
  base_sha: process.argv[1], runner: null, model: "glimmer-1.5",
  timeouts: { wall: "9m", idle: "5m", hard: null }, wall_seconds: 540,
  brief: "infer endpoint runner null\n", brief_ref: null, publish_branch: null,
  endpoint: null, local_only: false,
};
process.stdout.write(JSON.stringify(p));
' "$SHA_KNOWN")"
write_task "$STATE_XI2" "$PAYLOAD_XI2"
run_intake "$REPO_KNOWN" "$STATE_XI2" "$STATE_XI2/rail-args.txt"
if [ "$RC" -eq 0 ] && [ "$(rail_arg_x "$STATE_XI2" --runner)" = "cc-shim" ] \
   && [ "$(rail_arg_x "$STATE_XI2" --endpoint)" = "llmgw" ] \
   && [ "$(rail_arg_x "$STATE_XI2" --model)" = "glimmer-1.5" ]; then
  pass "xi-infer2: no endpoint + runner null + local model -> --runner cc-shim --endpoint llmgw"
else
  fail "xi-infer2: inference (rc=$RC runner=$(rail_arg_x "$STATE_XI2" --runner) endpoint=$(rail_arg_x "$STATE_XI2" --endpoint))"
fi

# (3) cloud model glm-5.4, no local endpoint serves it -> argv unchanged (no --endpoint)
STATE_XI3="$(new_state xi-infer3)"
PAYLOAD_XI3="$(node -e '
const p = {
  schema: 1, kind: "hetero_dispatch", task: "01MAA0KHVSD1AJB149AFZVGD5B",
  run_id: "hetero-test-run-xi-infer3", branch: "feat/offload-x", base: "origin/develop",
  base_sha: process.argv[1], runner: "cc-shim", model: "glm-5.4",
  timeouts: { wall: "9m", idle: "5m", hard: null }, wall_seconds: 540,
  brief: "no inference for cloud model\n", brief_ref: null, publish_branch: null,
  endpoint: null, local_only: false,
};
process.stdout.write(JSON.stringify(p));
' "$SHA_KNOWN")"
write_task "$STATE_XI3" "$PAYLOAD_XI3"
run_intake "$REPO_KNOWN" "$STATE_XI3" "$STATE_XI3/rail-args.txt"
if [ "$RC" -eq 0 ] && [ "$(rail_arg_x "$STATE_XI3" --runner)" = "cc-shim" ] \
   && [ "$(rail_arg_x "$STATE_XI3" --model)" = "glm-5.4" ] \
   && ! grep -q '^"--endpoint"$' "$STATE_XI3/rail-args.txt"; then
  pass "xi-infer3: cloud model with no local endpoint -> no --endpoint inferred"
else
  fail "xi-infer3: cloud model unchanged (rc=$RC endpoint=$(rail_arg_x "$STATE_XI3" --endpoint))"
fi

# (4) runner codex + local model name -> unchanged (no --endpoint)
STATE_XI4="$(new_state xi-infer4)"
PAYLOAD_XI4="$(node -e '
const p = {
  schema: 1, kind: "hetero_dispatch", task: "01MAA0KHVSD1AJB149AFZVGD5B",
  run_id: "hetero-test-run-xi-infer4", branch: "feat/offload-x", base: "origin/develop",
  base_sha: process.argv[1], runner: "codex", model: "glimmer-1.5",
  timeouts: { wall: "9m", idle: "5m", hard: null }, wall_seconds: 540,
  brief: "no inference for codex\n", brief_ref: null, publish_branch: null,
  endpoint: null, local_only: false,
};
process.stdout.write(JSON.stringify(p));
' "$SHA_KNOWN")"
write_task "$STATE_XI4" "$PAYLOAD_XI4"
run_intake "$REPO_KNOWN" "$STATE_XI4" "$STATE_XI4/rail-args.txt"
if [ "$RC" -eq 0 ] && [ "$(rail_arg_x "$STATE_XI4" --runner)" = "codex" ] \
   && [ "$(rail_arg_x "$STATE_XI4" --model)" = "glimmer-1.5" ] \
   && ! grep -q '^"--endpoint"$' "$STATE_XI4/rail-args.txt"; then
  pass "xi-infer4: runner codex + local model name -> no --endpoint inferred"
else
  fail "xi-infer4: codex unchanged (rc=$RC endpoint=$(rail_arg_x "$STATE_XI4" --endpoint))"
fi

# (5) model served by TWO local endpoints (pool_qwen_ep + qwen4_35b_local) -> unchanged
STATE_XI5="$(new_state xi-infer5)"
PAYLOAD_XI5="$(node -e '
const p = {
  schema: 1, kind: "hetero_dispatch", task: "01MAA0KHVSD1AJB149AFZVGD5B",
  run_id: "hetero-test-run-xi-infer5", branch: "feat/offload-x", base: "origin/develop",
  base_sha: process.argv[1], runner: "cc-shim", model: "qwen4-a3b",
  timeouts: { wall: "9m", idle: "5m", hard: null }, wall_seconds: 540,
  brief: "ambiguous model\n", brief_ref: null, publish_branch: null,
  endpoint: null, local_only: false,
};
process.stdout.write(JSON.stringify(p));
' "$SHA_KNOWN")"
write_task "$STATE_XI5" "$PAYLOAD_XI5"
run_intake "$REPO_KNOWN" "$STATE_XI5" "$STATE_XI5/rail-args.txt"
if [ "$RC" -eq 0 ] && [ "$(rail_arg_x "$STATE_XI5" --runner)" = "cc-shim" ] \
   && [ "$(rail_arg_x "$STATE_XI5" --model)" = "qwen4-a3b" ] \
   && ! grep -q '^"--endpoint"$' "$STATE_XI5/rail-args.txt"; then
  pass "xi-infer5: model served by two local endpoints -> no --endpoint inferred"
else
  fail "xi-infer5: two-endpoint model unchanged (rc=$RC endpoint=$(rail_arg_x "$STATE_XI5" --endpoint))"
fi

# (xh) an endpoint field present but MALFORMED (newline, whitespace only, array,
# number) is a decline — never a silent "not carried" — and the raw value is not
# echoed back into the decline reason. Every case checks its OWN comments.jsonl.
xh_run_intake() { # xh_run_intake <intake-js> <cwd> <state> <rail-args-file>
  local intake_js="$1" cwd="$2" state="$3" railargs="$4"
  RC=0
  ( cd "$cwd" && env \
      AUTOPILOT_HOME="$POOL_HOME" \
      AUTOPILOT_FLEET_BIN="$BIN/fleet" \
      OFFLOAD_INTAKE_DISPATCH_BIN="$BIN/fake-rail" \
      OFFLOAD_STATE="$state" \
      FAKE_RAIL_ARGS="$railargs" \
      FAKE_RAIL_PROMPT_COPY="$state/rail-prompt.md" \
      node "$intake_js" "$TASK_ID" ) >/dev/null 2>"$state/intake-stderr.log" || RC=$?
}
XH_DECLINE_LINE="offload-intake declined: endpoint field is present but malformed (a non-empty single-line string is required)"
xh_no_echo_ok() { # xh_no_echo_ok <kind> <comments-file> — 0 when the raw value is absent
  local kind="$1" file="$2"
  [ -f "$file" ] || return 1
  case "$kind" in
    newline)
      ! grep -q -- "line1" "$file" && ! grep -q -- "line2" "$file" ;;
    whitespace)
      [ "$(grep -v '^\[dispatch:' "$file")" = "$XH_DECLINE_LINE" ] ;;
    array)
      ! grep -q -- "xhAlpha" "$file" && ! grep -q -- "xhBeta" "$file" ;;
    number)
      ! grep -q -- "987654321" "$file" ;;
    *) return 1 ;;
  esac
}
XH_KINDS=(newline whitespace array number)
XH_JSONS=('"line1\nline2"' '"   "' '["xhAlpha","xhBeta"]' '987654321')
for XH_IDX in 1 2 3 4; do
  XH_KIND="${XH_KINDS[$((XH_IDX - 1))]}"
  XH_JSON="${XH_JSONS[$((XH_IDX - 1))]}"
  STATE_XH="$(new_state "xh$XH_IDX")"
  PAYLOAD_XH="$(node -e '
const p = {
  schema: 1, kind: "hetero_dispatch", task: "01MAA0KHVSD1AJB149AFZVGD5B",
  run_id: "hetero-test-run-xh" + process.argv[3], branch: "feat/offload-x", base: "origin/develop",
  base_sha: process.argv[1], runner: "cc-shim", model: "glimmer-1.5",
  timeouts: { wall: "9m", idle: "5m", hard: null }, wall_seconds: 540,
  brief: "malformed endpoint\n", brief_ref: null, publish_branch: null,
  endpoint: JSON.parse(process.argv[2]), local_only: true,
};
process.stdout.write(JSON.stringify(p));
' "$SHA_KNOWN" "$XH_JSON" "$XH_IDX")"
  write_task "$STATE_XH" "$PAYLOAD_XH"
  xh_run_intake "$INTAKE" "$REPO_KNOWN" "$STATE_XH" "$STATE_XH/rail-args.txt"
  if [ "$RC" -eq 2 ] && [ ! -f "$STATE_XH/rail-args.txt" ] \
     && grep -q "endpoint field is present but malformed" "$STATE_XH/comments.jsonl"; then
    pass "xh$XH_IDX ($XH_KIND): malformed endpoint $XH_JSON declined, rail not run"
  else
    fail "xh$XH_IDX ($XH_KIND): malformed endpoint $XH_JSON declined (rc=$RC)"
  fi
  if xh_no_echo_ok "$XH_KIND" "$STATE_XH/comments.jsonl"; then
    pass "xh$XH_IDX ($XH_KIND): decline reason does not echo the raw endpoint value"
  else
    fail "xh$XH_IDX ($XH_KIND): decline reason echoes the raw endpoint value (comments: $(tr '\n' ';' < "$STATE_XH/comments.jsonl" 2>/dev/null))"
  fi
done
# Reverse control: a scratch copy of the product code whose decline reason carries
# the raw value must turn the no-echo assertion RED for all four cases, listed one
# per case — proves the per-case assertion is not vacuous.
XH_MUTANT_DIR="$WORK/xh-mutant"
mkdir -p "$XH_MUTANT_DIR"
cp "$INTAKE" "$XH_MUTANT_DIR/offload-intake.js"
cp -R "$REPO_ROOT/scripts/lib" "$XH_MUTANT_DIR/lib"
if node -e '
const fs = require("fs");
const f = process.argv[1];
let s = fs.readFileSync(f, "utf8");
const q = String.fromCharCode(39);
const needle = "return { ok: false, reason: " + q + "endpoint field is present but malformed (a non-empty single-line string is required)" + q + " };";
if (!s.includes(needle)) process.exit(1);
const repl = "return { ok: false, reason: " + q + "endpoint field is present but malformed (a non-empty single-line string is required): " + q + " + String(p.endpoint) + " + q + " " + q + " + JSON.stringify(p.endpoint) };";
fs.writeFileSync(f, s.replace(needle, repl));
' "$XH_MUTANT_DIR/offload-intake.js"; then
  for XH_IDX in 1 2 3 4; do
    XH_KIND="${XH_KINDS[$((XH_IDX - 1))]}"
    XH_JSON="${XH_JSONS[$((XH_IDX - 1))]}"
    STATE_XH_MUT="$(new_state "xh-mutant$XH_IDX")"
    PAYLOAD_XH_MUT="$(node -e '
const p = {
  schema: 1, kind: "hetero_dispatch", task: "01MAA0KHVSD1AJB149AFZVGD5B",
  run_id: "hetero-test-run-xh-mutant" + process.argv[3], branch: "feat/offload-x", base: "origin/develop",
  base_sha: process.argv[1], runner: "cc-shim", model: "glimmer-1.5",
  timeouts: { wall: "9m", idle: "5m", hard: null }, wall_seconds: 540,
  brief: "malformed endpoint\n", brief_ref: null, publish_branch: null,
  endpoint: JSON.parse(process.argv[2]), local_only: true,
};
process.stdout.write(JSON.stringify(p));
' "$SHA_KNOWN" "$XH_JSON" "$XH_IDX")"
    write_task "$STATE_XH_MUT" "$PAYLOAD_XH_MUT"
    xh_run_intake "$XH_MUTANT_DIR/offload-intake.js" "$REPO_KNOWN" "$STATE_XH_MUT" "$STATE_XH_MUT/rail-args.txt"
    if [ "$RC" -eq 2 ] && [ ! -f "$STATE_XH_MUT/rail-args.txt" ] \
       && grep -q "endpoint field is present but malformed" "$STATE_XH_MUT/comments.jsonl" \
       && ! xh_no_echo_ok "$XH_KIND" "$STATE_XH_MUT/comments.jsonl"; then
      pass "xh-reverse $XH_IDX ($XH_KIND): echoing mutant turns the no-echo check RED"
    else
      fail "xh-reverse $XH_IDX ($XH_KIND): echoing mutant NOT caught (rc=$RC, comments: $(tr '\n' ';' < "$STATE_XH_MUT/comments.jsonl" 2>/dev/null))"
    fi
  done
else
  fail "xh-reverse: could not build the echoing mutant copy (needle not found)"
fi

# (xi) a non-committed result without a usable error STRING still normalizes:
# a missing error reads as the generated one-line human reason (a MISSING error
# must never mask the remote verdict — and never the string "undefined"), an
# object error as its JSON form (first 300).
for XI_CASE in missing empty object; do
  STATE_XI="$(new_state "xi-$XI_CASE")"
  PAYLOAD_XI="$(node -e '
const p = {
  schema: 1, kind: "hetero_dispatch", task: "01MAA0KHVSD1AJB149AFZVGD5B",
  run_id: "hetero-test-run-xi-'$XI_CASE'", branch: "feat/offload-x", base: "origin/develop",
  base_sha: process.argv[1], runner: "grok", model: "grok-4.5",
  timeouts: { wall: "9m", idle: "5m", hard: null }, wall_seconds: 540,
  brief: "error normalize\n", brief_ref: null, publish_branch: null,
};
process.stdout.write(JSON.stringify(p));
' "$SHA_KNOWN")"
  write_task "$STATE_XI" "$PAYLOAD_XI"
  XI_RAIL="$WORK/xi-$XI_CASE-rail.sh"
  if [ "$XI_CASE" = "missing" ]; then
    # NO error field at all: the uploaded doc must carry the generated one-line
    # human reason (never the string "undefined", never a bare null).
    printf '#!/usr/bin/env bash\nprintf '"'"'%%s\\n'"'"' '"'"'{"status":"precondition_failed","runner":"grok","model":"grok-4.5","branch":null,"base":"origin/develop","commit":null,"files_changed":0,"insertions":0,"deletions":0,"worktree":null,"agent_log":null,"dispatcher_called":false,"model_calls":0,"mutation_attempts":0,"gate_attempts":0,"resources_created":0,"run_id":"hetero-test-run-xi-missing"}'"'"'\nexit 2\n' > "$XI_RAIL"
  elif [ "$XI_CASE" = "empty" ]; then
    # error as an EMPTY STRING: the ctl would print （遠端沒有給原因） — the generated
    # one-line human reason must replace it too, not only a missing/null error.
    printf '#!/usr/bin/env bash\nprintf '"'"'%%s\\n'"'"' '"'"'{"status":"precondition_failed","runner":"grok","model":"grok-4.5","branch":null,"base":"origin/develop","commit":null,"files_changed":0,"insertions":0,"deletions":0,"worktree":null,"agent_log":null,"error":"","dispatcher_called":false,"model_calls":0,"mutation_attempts":0,"gate_attempts":0,"resources_created":0,"run_id":"hetero-test-run-xi-empty"}'"'"'\nexit 2\n' > "$XI_RAIL"
  else
    # error as an OBJECT: the uploaded doc must carry its JSON form, first 300 chars
    # (never "[object Object]").
    printf '#!/usr/bin/env bash\nprintf '"'"'%%s\\n'"'"' '"'"'{"status":"failure","runner":"grok","model":"grok-4.5","branch":null,"base":"origin/develop","commit":null,"files_changed":0,"insertions":0,"deletions":0,"worktree":null,"agent_log":null,"error":{"reason":"磁碟滿了","code":7},"dispatcher_called":false,"model_calls":0,"mutation_attempts":0,"gate_attempts":0,"resources_created":0,"run_id":"hetero-test-run-xi-object"}'"'"'\nexit 1\n' > "$XI_RAIL"
  fi
  chmod +x "$XI_RAIL"
  export OFFLOAD_INTAKE_DISPATCH_BIN="$XI_RAIL"
  run_intake "$REPO_KNOWN" "$STATE_XI" "$STATE_XI/rail-args.txt"
  unset OFFLOAD_INTAKE_DISPATCH_BIN
  XI_REF="$(tail -1 "$STATE_XI/comments.jsonl" 2>/dev/null | sed 's/^\[offload:json\] //')"
  if [ "$RC" -eq 0 ] && printf '%s' "$XI_REF" | grep -qE '^[0-9a-f]{64}$' && [ -f "$STATE_XI/uploads/$XI_REF" ]; then
    pass "xi-$XI_CASE: intake relayed the non-committed result (rc=0)"
  else
    fail "xi-$XI_CASE: intake relayed the non-committed result (rc=$RC ref=$XI_REF)"
    continue
  fi
  if [ "$XI_CASE" = "missing" ] || [ "$XI_CASE" = "empty" ]; then
    if node -e '
const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
if (!("error" in d)) process.exit(1);
// The generated human reason: one line, names the remote status, and is never the
// literal "undefined" (the old String(undefined) hazard this case pins) nor an
// empty string (an error of "" would print （遠端沒有給原因） on the ctl).
if (d.error !== "the remote rail reported status precondition_failed without an error field") process.exit(2);
if (d.error.includes("\n")) process.exit(3);
' "$STATE_XI/uploads/$XI_REF"; then
      pass "xi-$XI_CASE: error present as the generated one-line human reason (never \"undefined\"/\"\")"
    else
      fail "xi-$XI_CASE: error present as the generated one-line human reason"
    fi
  else
    if node -e '
const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
const want = JSON.stringify({ reason: "磁碟滿了", code: 7 });
if (d.error !== want) process.exit(1);
' "$STATE_XI/uploads/$XI_REF"; then
      pass "xi-object: object error stringified to its JSON form (never \"[object Object]\"), 中文 intact"
    else
      fail "xi-object: object error stringified to its JSON form"
    fi
  fi
done

# (xj) a committed result uploads BYTE-IDENTICAL to the rail's stdout: no
# re-ordering, no re-spacing, no lost trailing newline.
STATE_XJ="$(new_state xj)"
PAYLOAD_XJ="$(node -e '
const p = {
  schema: 1, kind: "hetero_dispatch", task: "01MAA0KHVSD1AJB149AFZVGD5B",
  run_id: "hetero-test-run-xj", branch: "feat/offload-x", base: "origin/develop",
  base_sha: process.argv[1], runner: "grok", model: "grok-4.5",
  timeouts: { wall: "9m", idle: "5m", hard: null }, wall_seconds: 540,
  brief: "byte-identical relay\n", brief_ref: null, publish_branch: null,
};
process.stdout.write(JSON.stringify(p));
' "$SHA_KNOWN")"
write_task "$STATE_XJ" "$PAYLOAD_XJ"
XJ_EXPECTED="$WORK/xj-expected.json"
XJ_RAIL="$WORK/xj-rail.sh"
cat > "$XJ_RAIL" <<EOF
#!/usr/bin/env bash
# A synthetic sha (not a commit of this clone): no candidate bundle is stamped, so
# the uploaded document must be the rail's stdout EXACTLY.
node -e '
const doc = { status: "committed", branch: "feat/offload-x", commit: "d".repeat(40), base: null, run_id: "hetero-test-run-xj", note: "keep 中文 and  spacing" };
const line = JSON.stringify(doc) + "\n";
require("fs").writeFileSync(process.env.XJ_EXPECTED, line);
process.stdout.write(line);
'
exit 0
EOF
chmod +x "$XJ_RAIL"
export OFFLOAD_INTAKE_DISPATCH_BIN="$XJ_RAIL"
export XJ_EXPECTED
run_intake "$REPO_KNOWN" "$STATE_XJ" "$STATE_XJ/rail-args.txt"
unset OFFLOAD_INTAKE_DISPATCH_BIN
XJ_REF="$(tail -1 "$STATE_XJ/comments.jsonl" 2>/dev/null | sed 's/^\[offload:json\] //')"
if [ "$RC" -eq 0 ] && printf '%s' "$XJ_REF" | grep -qE '^[0-9a-f]{64}$' && [ -f "$STATE_XJ/uploads/$XJ_REF" ]; then
  if cmp -s "$STATE_XJ/uploads/$XJ_REF" "$XJ_EXPECTED"; then
    pass "xj: committed result uploaded byte-identical to the rail's stdout"
  else
    fail "xj: committed result uploaded byte-identical (bytes differ)"
  fi
else
  fail "xj: committed result relayed (rc=$RC ref=$XJ_REF)"
fi

# ================= (y) non-committed result normalized before upload ==============
# FAKE_RAIL_MODE=precondition: the rail emits the die_precondition shape (branch as
# the requested-branch STRING, commit null) and exits 2. The intake must upload a
# normalized document: branch null, commit null, error verbatim.
STATE_Y="$(new_state y)"
PAYLOAD_Y="$(node -e '
const p = {
  schema: 1, kind: "hetero_dispatch", task: "01MAA0KHVSD1AJB149AFZVGD5B",
  run_id: "hetero-test-run-y", branch: "feat/offload-y", base: "origin/develop",
  base_sha: process.argv[1], runner: "grok", model: "grok-4.5",
  timeouts: { wall: "9m", idle: "5m", hard: null }, wall_seconds: 540,
  brief: "precondition relay\n", brief_ref: null, publish_branch: null,
};
process.stdout.write(JSON.stringify(p));
' "$SHA_KNOWN")"
write_task "$STATE_Y" "$PAYLOAD_Y"
FAKE_RAIL_MODE=precondition run_intake "$REPO_KNOWN" "$STATE_Y" "$STATE_Y/rail-args.txt"
if [ "$RC" -eq 0 ]; then pass "y: intake exit 0 (precondition relayed)"; else fail "y: intake exit 0 (rc=$RC)"; fi
Y_REF="$(tail -1 "$STATE_Y/comments.jsonl" | sed 's/^\[offload:json\] //')"
if printf '%s' "$Y_REF" | grep -qE '^[0-9a-f]{64}$' && [ -f "$STATE_Y/uploads/$Y_REF" ]; then
  pass "y: uploaded result artifact present"
else
  fail "y: uploaded result artifact (ref=$Y_REF)"
fi
if node -e '
const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
const wantErr = "data class gate: private repo over a non-local endpoint is refused";
if (d.status !== "precondition_failed") process.exit(1);
if (d.branch !== null) process.exit(2);
if (d.commit !== null) process.exit(3);
if (d.error !== wantErr) process.exit(4);
if (d.runner !== "grok" || d.model !== "grok-4.5") process.exit(5);
if (d.base !== "origin/develop") process.exit(6);
if (d.files_changed !== 0 || d.insertions !== 0 || d.deletions !== 0) process.exit(7);
' "$STATE_Y/uploads/$Y_REF"; then
  pass "y: uploaded doc normalized (branch/commit null, error verbatim, payload fields kept)"
else
  fail "y: uploaded doc normalized"
fi
# The normalized document must pass the ctl's non-committed validation rules (the
# same checks the ctl's validator makes: status/runner/model strings, branch AND
# commit exactly null, base a string, counts number-or-null, error null-or-string).
if node -e '
const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
const ok = typeof d.status === "string" && d.status
  && typeof d.runner === "string" && d.runner
  && typeof d.model === "string" && d.model
  && d.branch === null && d.commit === null
  && typeof d.base === "string"
  && ["files_changed", "insertions", "deletions"].every((k) => typeof d[k] === "number" || d[k] === null)
  && (d.error === null || typeof d.error === "string");
process.exit(ok ? 0 : 1);
' "$STATE_Y/uploads/$Y_REF"; then
  pass "y: normalized doc passes the ctl's non-committed validation rules"
else
  fail "y: normalized doc passes the ctl's non-committed validation rules"
fi

# ================= (z) sender-held digest lock: refill-child marker + result fix ====
# Fleet-Task 01MAHJ9DHE0ZHNA2NJV09P8M1R: the ctl that sent the payload holds
# digest:<payload.task> for the whole run; a build-host child that re-acquires it
# answers lane_busy (exit 75) against the host that sent the work, and its result
# document carries no run_id, so the ctl prints bad:run_id_missing and masks the
# reason. Negative controls:
#   - remove the probe in offload-intake.js (the sender-held check) and za goes red
#     (the marker never reaches the child) while zb/zc/zd/ze stay green — the split
#     pins the decision to the probe, never to an ambient env value;
#   - remove the result repair in normalizeNonCommittedResult (run_id/error) and the
#     ctl-side lane_busy test in scripts/dispatch-hetero-offload.test.js goes red
#     with bad:run_id_missing — the incident's masked reason.
Z_TICKET="01MBZ0KHVSD1AJB149AFZVGD5C"

z_payload() { # z_payload <run-id> [task|"-"=drop task] -> payload JSON on stdout
  node -e '
const [sha, runId, task] = process.argv.slice(1);
const p = {
  schema: 1, kind: "hetero_dispatch",
  task: "01MBZ0KHVSD1AJB149AFZVGD5C",
  run_id: runId, branch: "feat/offload-z", base: "origin/develop",
  base_sha: sha, runner: "grok", model: "grok-4.5",
  timeouts: { wall: "9m", idle: "5m", hard: null }, wall_seconds: 540,
  brief: "z relay\n", brief_ref: null, publish_branch: null,
};
if (task === "-") delete p.task;
else if (task) p.task = task;
process.stdout.write(JSON.stringify(p));
' "$SHA_KNOWN" "$1" "${2:-}"
}
z_locks() { # z_locks <state> <json-content|FAIL|BADJSON>
  local s="$1" what="$2"
  case "$what" in
    FAIL) touch "$s/locks-fail" ;;
    BADJSON) printf 'hub noise {{{ not json\n' > "$s/locks.json" ;;
    *) printf '%s\n' "$what" > "$s/locks.json" ;;
  esac
}

# --- za: the sender's courier (test-ctl) holds the lock -> the child is marked -----
STATE_ZA="$(new_state za)"
write_task "$STATE_ZA" "$(z_payload hetero-test-run-za)"
z_locks "$STATE_ZA" '[{"name":"digest:01MBZ0KHVSD1AJB149AFZVGD5C","holder":"test-ctl","state":"ACTIVE"},{"name":"digest:other","holder":"test-ctl","state":"ACTIVE"}]'
FAKE_RAIL_ENV="$STATE_ZA/rail-env.txt" run_intake "$REPO_KNOWN" "$STATE_ZA" "$STATE_ZA/rail-args.txt"
if [ "$RC" -eq 0 ]; then pass "za: intake exit 0 (relayed)"; else fail "za: intake exit 0 (rc=$RC)"; fi
check "za: the rail was executed" test -f "$STATE_ZA/rail-args.txt"
if [ "$(cat "$STATE_ZA/rail-env.txt" 2>/dev/null)" = "set" ]; then
  pass "za: the dispatch child saw AUTOPILOT_REFILL_CHILD=1"
else
  fail "za: the dispatch child saw AUTOPILOT_REFILL_CHILD=1 (got: $(cat "$STATE_ZA/rail-env.txt" 2>/dev/null || echo '<none>'))"
fi

# --- zb: ANOTHER host holds -> no marker; the lane_busy result is repaired ---------
STATE_ZB="$(new_state zb)"
write_task "$STATE_ZB" "$(z_payload hetero-test-run-zb)"
z_locks "$STATE_ZB" '[{"name":"digest:01MBZ0KHVSD1AJB149AFZVGD5C","holder":"test-other","state":"ACTIVE"}]'
FAKE_RAIL_ENV="$STATE_ZB/rail-env.txt" FAKE_RAIL_MODE=lane_busy FAKE_RAIL_TASK="$Z_TICKET" FAKE_RAIL_HOLDER=test-other \
  run_intake "$REPO_KNOWN" "$STATE_ZB" "$STATE_ZB/rail-args.txt"
# The relay itself completed (receipt + artifact out), but the intake must NOT exit 0
# on lane_busy: a sender reading the exit code would read "not reported"/success. 75
# is the same temporary-retryable code the rail itself uses (01MAQ031YN7KN6CV80WHQQY7DN).
if [ "$RC" -eq 75 ]; then pass "zb: intake exit 75 (lane_busy relayed, retryable)"; else fail "zb: intake exit 75 (rc=$RC)"; fi
if [ "$(cat "$STATE_ZB/rail-env.txt" 2>/dev/null)" = "unset" ]; then
  pass "zb: no refill marker when another host holds the lock"
else
  fail "zb: no refill marker when another host holds the lock (got: $(cat "$STATE_ZB/rail-env.txt" 2>/dev/null || echo '<none>'))"
fi
ZB_REF="$(tail -1 "$STATE_ZB/comments.jsonl" 2>/dev/null | sed 's/^\[offload:json\] //')"
if [ -n "$ZB_REF" ] && [ -f "$STATE_ZB/uploads/$ZB_REF" ]; then
  pass "zb: uploaded lane_busy artifact present"
else
  fail "zb: uploaded lane_busy artifact (ref=$ZB_REF)"
fi
if node -e '
const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
const ticket = "01MBZ0KHVSD1AJB149AFZVGD5C";
const ok = d.status === "lane_busy"
  && d.run_id === "hetero-test-run-zb"                       // re-bound from the payload
  && d.digest_holder === "test-other"                        // kept verbatim
  && typeof d.error === "string"
  && d.error.includes("digest:" + ticket)                    // the lock name
  && d.error.includes("test-other")                          // the holder
  && !d.error.includes("\n")
  && d.branch === null && d.commit === null                  // frozen non-committed shape
  && typeof d.runner === "string" && d.runner
  && typeof d.base === "string";
process.exit(ok ? 0 : 1);
' "$STATE_ZB/uploads/$ZB_REF"; then
  pass "zb: repaired doc carries run_id + a one-line error naming the lock and holder"
else
  fail "zb: repaired doc carries run_id + a one-line error naming the lock and holder"
fi
if [ "$(head -1 "$STATE_ZB/comments.jsonl" 2>/dev/null)" = "[dispatch:offload-intake] hetero-test-run-zb lane_busy sha=- log=-" ]; then
  pass "zb: terminal line carries the lane_busy verdict and the payload run id"
else
  fail "zb: terminal line (got: $(head -1 "$STATE_ZB/comments.jsonl" 2>/dev/null))"
fi
# The repaired document passes the ctl's non-committed validation rules — including
# the run-id binding that used to answer bad:run_id_missing (the ctl's own checks,
# mirrored here exactly as the y section mirrors them).
if node -e '
const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
const ok = typeof d.status === "string" && d.status
  && typeof d.runner === "string" && d.runner
  && typeof d.model === "string" && d.model
  && d.branch === null && d.commit === null
  && typeof d.base === "string"
  && ["files_changed", "insertions", "deletions"].every((k) => typeof d[k] === "number" || d[k] === null)
  && typeof d.error === "string" && d.error
  && typeof d.run_id === "string" && d.run_id;
process.exit(ok ? 0 : 1);
' "$STATE_ZB/uploads/$ZB_REF"; then
  pass "zb: repaired doc passes the ctl's non-committed validation incl. the run-id binding"
else
  fail "zb: repaired doc passes the ctl's non-committed validation incl. the run-id binding"
fi

# --- zc: nobody holds -> no marker, the normal flow -------------------------------
STATE_ZC="$(new_state zc)"
write_task "$STATE_ZC" "$(z_payload hetero-test-run-zc)"
z_locks "$STATE_ZC" '[]'
FAKE_RAIL_ENV="$STATE_ZC/rail-env.txt" run_intake "$REPO_KNOWN" "$STATE_ZC" "$STATE_ZC/rail-args.txt"
if [ "$RC" -eq 0 ] && [ -f "$STATE_ZC/rail-args.txt" ] && [ "$(cat "$STATE_ZC/rail-env.txt" 2>/dev/null)" = "unset" ]; then
  pass "zc: no holder -> no marker, the rail ran normally"
else
  fail "zc: no holder -> no marker, the rail ran normally (rc=$RC env=$(cat "$STATE_ZC/rail-env.txt" 2>/dev/null || echo '<none>'))"
fi

# --- zd: the fleet lock query fails / is unreadable -> no marker -------------------
STATE_ZD="$(new_state zd)"
write_task "$STATE_ZD" "$(z_payload hetero-test-run-zd)"
z_locks "$STATE_ZD" FAIL
FAKE_RAIL_ENV="$STATE_ZD/rail-env.txt" run_intake "$REPO_KNOWN" "$STATE_ZD" "$STATE_ZD/rail-args.txt"
if [ "$RC" -eq 0 ] && [ -f "$STATE_ZD/rail-args.txt" ] && [ "$(cat "$STATE_ZD/rail-env.txt" 2>/dev/null)" = "unset" ]; then
  pass "zd: a failed lock query -> no marker, the rail ran normally"
else
  fail "zd: a failed lock query -> no marker, the rail ran normally (rc=$RC)"
fi
STATE_ZD2="$(new_state zd2)"
write_task "$STATE_ZD2" "$(z_payload hetero-test-run-zd2)"
z_locks "$STATE_ZD2" BADJSON
FAKE_RAIL_ENV="$STATE_ZD2/rail-env.txt" run_intake "$REPO_KNOWN" "$STATE_ZD2" "$STATE_ZD2/rail-args.txt"
if [ "$RC" -eq 0 ] && [ -f "$STATE_ZD2/rail-args.txt" ] && [ "$(cat "$STATE_ZD2/rail-env.txt" 2>/dev/null)" = "unset" ]; then
  pass "zd: an unreadable lock answer -> no marker, the rail ran normally"
else
  fail "zd: an unreadable lock answer -> no marker, the rail ran normally (rc=$RC)"
fi

# --- ze: no/short payload task -> no marker even when the sender holds -------------
STATE_ZE="$(new_state ze)"
write_task "$STATE_ZE" "$(z_payload hetero-test-run-ze -)"
z_locks "$STATE_ZE" '[{"name":"digest:01MBZ0KHVSD1AJB149AFZVGD5C","holder":"test-ctl","state":"ACTIVE"}]'
FAKE_RAIL_ENV="$STATE_ZE/rail-env.txt" run_intake "$REPO_KNOWN" "$STATE_ZE" "$STATE_ZE/rail-args.txt"
if [ "$RC" -eq 0 ] && [ "$(cat "$STATE_ZE/rail-env.txt" 2>/dev/null)" = "unset" ]; then
  pass "ze: a payload without task -> no marker"
else
  fail "ze: a payload without task -> no marker (rc=$RC env=$(cat "$STATE_ZE/rail-env.txt" 2>/dev/null || echo '<none>'))"
fi
STATE_ZE2="$(new_state ze2)"
write_task "$STATE_ZE2" "$(z_payload hetero-test-run-ze2 "task:SHORT")"
z_locks "$STATE_ZE2" '[{"name":"digest:01MBZ0KHVSD1AJB149AFZVGD5C","holder":"test-ctl","state":"ACTIVE"}]'
FAKE_RAIL_ENV="$STATE_ZE2/rail-env.txt" run_intake "$REPO_KNOWN" "$STATE_ZE2" "$STATE_ZE2/rail-args.txt"
if [ "$RC" -eq 0 ] && [ "$(cat "$STATE_ZE2/rail-env.txt" 2>/dev/null)" = "unset" ]; then
  pass "ze: a non-26-char payload task -> no marker"
else
  fail "ze: a non-26-char payload task -> no marker (rc=$RC env=$(cat "$STATE_ZE2/rail-env.txt" 2>/dev/null || echo '<none>'))"
fi

# A lane_busy from a LOCAL file lock (no digest_holder, only holder_pid) must not
# claim a digest lock was held: the reason names the local dispatch and the pid
# (the exported repair function — the same one the upload path uses).
if node -e '
const { normalizeNonCommittedResult } = require(process.argv[1]);
const out = normalizeNonCommittedResult({ status: "lane_busy", holder_pid: "4321" }, { task: "01MBZ0KHVSD1AJB149AFZVGD5C" });
const ok = out.error === "lane_busy: 本機已有同單派工在跑 (pid 4321)"
  && !out.error.includes("digest:")
  && out.branch === null && out.commit === null;
process.exit(ok ? 0 : 1);
' "$REPO_ROOT/scripts/offload-intake.js"; then
  pass "z1h: a local-file-lock lane_busy names the local dispatch and pid, never a digest lock"
else
  fail "z1h: a local-file-lock lane_busy names the local dispatch and pid"
fi

# ================= (z1) the seat is proven by a real write, not whoami =============
# The acceptance write (`fleet task update … "offload-intake: 已接單 …"`) IS the seat
# check: it runs after the payload validates and before any engine or gate command,
# through the same write path as the final report. A refused write exits 2 here — the
# engine never starts — and the task is left with no record of the attempt. Removing
# acceptOnTask turns (a)/(c) green and drops the acceptance line from (b)/(d): red.
# (a) whoami answers fine, but the write is refused: unattributed -> exit 2, engine 0.
STATE_Z1A="$(new_state z1a)"
write_task "$STATE_Z1A" "$(z_payload hetero-test-run-z1a)"
touch "$STATE_Z1A/update-refuse"
FAKE_RAIL_ENV="$STATE_Z1A/rail-env.txt" run_intake "$REPO_KNOWN" "$STATE_Z1A" "$STATE_Z1A/rail-args.txt"
if [ "$RC" -eq 2 ]; then pass "z1a: a refused acceptance write exits 2"; else fail "z1a: a refused acceptance write exits 2 (rc=$RC)"; fi
if grep -q 'fleet 認不出席位，不開始派工' "$STATE_Z1A/intake-stderr.log" 2>/dev/null; then
  pass "z1a: refusal prints fleet 認不出席位，不開始派工"
else
  fail "z1a: refusal prints fleet 認不出席位，不開始派工 (stderr: $(cat "$STATE_Z1A/intake-stderr.log" 2>/dev/null))"
fi
if grep -q 'refused: unattributed write' "$STATE_Z1A/intake-stderr.log" 2>/dev/null; then
  pass "z1a: the refusal carries fleet's first reply line"
else
  fail "z1a: the refusal carries fleet's first reply line (stderr: $(cat "$STATE_Z1A/intake-stderr.log" 2>/dev/null))"
fi
if [ ! -f "$STATE_Z1A/rail-args.txt" ] && [ ! -f "$STATE_Z1A/rail-env.txt" ]; then
  pass "z1a: the engine was never executed"
else
  fail "z1a: the engine was never executed"
fi
if [ ! -f "$STATE_Z1A/progress.txt" ] && [ ! -f "$STATE_Z1A/comments.jsonl" ]; then
  pass "z1a: the task carries no record of the refused attempt"
else
  fail "z1a: the task carries no record of the refused attempt (progress: $(cat "$STATE_Z1A/progress.txt" 2>/dev/null || echo '-') comments: $(cat "$STATE_Z1A/comments.jsonl" 2>/dev/null || echo '-'))"
fi

# (b) only a short-name FLEET_SEAT and a whoami answering fleet-cli: env and whoami
# are no longer consulted — the write succeeds and the run proceeds as usual.
STATE_Z1B="$(new_state z1b)"
write_task "$STATE_Z1B" "$(z_payload hetero-test-run-z1b)"
printf '%s\n' '{"address":"testns/test-build/fleet-cli","member":"fleet-cli"}' > "$STATE_Z1B/whoami.txt"
INTAKE_EXTRA_ENV="FLEET_SEAT=intake" FAKE_RAIL_ENV="$STATE_Z1B/rail-env.txt" \
  run_intake "$REPO_KNOWN" "$STATE_Z1B" "$STATE_Z1B/rail-args.txt"
if [ "$RC" -eq 0 ] && [ -f "$STATE_Z1B/rail-args.txt" ]; then
  pass "z1b: short-name FLEET_SEAT + fleet-cli whoami -> accepted as usual"
else
  fail "z1b: short-name FLEET_SEAT + fleet-cli whoami -> accepted as usual (rc=$RC stderr=$(cat "$STATE_Z1B/intake-stderr.log" 2>/dev/null))"
fi
if grep -q "^task update $TASK_ID offload-intake: 已接單 hetero-test-run-z1b$" "$STATE_Z1B/calls.log" 2>/dev/null; then
  pass "z1b: the acceptance line carries the payload run_id"
else
  fail "z1b: the acceptance line carries the payload run_id (calls: $(tr '\n' ';' < "$STATE_Z1B/calls.log" 2>/dev/null))"
fi

# (c) an ambient CLAUDE_CODE_SESSION_ID changes nothing: a refused write still exits 2.
STATE_Z1C="$(new_state z1c)"
write_task "$STATE_Z1C" "$(z_payload hetero-test-run-z1c)"
touch "$STATE_Z1C/update-refuse"
INTAKE_EXTRA_ENV="CLAUDE_CODE_SESSION_ID=test-session-z1c" FAKE_RAIL_ENV="$STATE_Z1C/rail-env.txt" \
  run_intake "$REPO_KNOWN" "$STATE_Z1C" "$STATE_Z1C/rail-args.txt"
if [ "$RC" -eq 2 ] && grep -q 'fleet 認不出席位，不開始派工' "$STATE_Z1C/intake-stderr.log" 2>/dev/null \
   && [ ! -f "$STATE_Z1C/rail-args.txt" ]; then
  pass "z1c: CLAUDE_CODE_SESSION_ID + refused write -> exit 2, engine 0"
else
  fail "z1c: CLAUDE_CODE_SESSION_ID + refused write -> exit 2, engine 0 (rc=$RC)"
fi

# (d) the write succeeds -> the run proceeds as usual and the final receipt pair keeps
# its order: the terminal line (task update) still lands before the [offload:json] comment.
STATE_Z1D="$(new_state z1d)"
write_task "$STATE_Z1D" "$(z_payload hetero-test-run-z1d)"
FAKE_RAIL_ENV="$STATE_Z1D/rail-env.txt" run_intake "$REPO_KNOWN" "$STATE_Z1D" "$STATE_Z1D/rail-args.txt"
if [ "$RC" -eq 0 ] && [ -f "$STATE_Z1D/rail-args.txt" ] \
   && grep -q "^task update $TASK_ID offload-intake: 已接單 hetero-test-run-z1d$" "$STATE_Z1D/calls.log"; then
  pass "z1d: a successful acceptance write -> the run proceeds"
else
  fail "z1d: a successful acceptance write -> the run proceeds (rc=$RC)"
fi
L_U="$(grep -n '^task comment [^ ]* \[dispatch:' "$STATE_Z1D/calls.log" | cut -d: -f1)"
L_C="$(grep -n '^task comment [^ ]* \[offload:json\]' "$STATE_Z1D/calls.log" | cut -d: -f1)"
if [ -n "$L_U" ] && [ -n "$L_C" ] && [ "$L_U" -lt "$L_C" ] \
   && grep -q '^task comment .* \[dispatch:offload-intake\] hetero-test-run-z1d committed ' "$STATE_Z1D/calls.log"; then
  pass "z1d: the receipt pair order is unchanged (terminal line $L_U < [offload:json] $L_C)"
else
  fail "z1d: the receipt pair order is unchanged (line=$L_U comment=$L_C)"
fi

# (e) the gate kind proves the seat the same way; a payload without run_id writes the
# task id. Refused -> exit 2 before any gate command runs.
STATE_Z1E="$(new_state z1e)"
GATE_HEAD_Z1E="$WORK/gate-head-z1e.txt"
rm -f "$GATE_HEAD_Z1E"
PAYLOAD_Z1E="$(node -e '
process.stdout.write(JSON.stringify({
  schema: 1,
  kind: "hetero_ctl_gate",
  host: "ns/build/lane--claude",
  repo: "no-origin-fixture",
  commit: process.argv[1],
  branch: "feat/offload-x",
  commands: ["git rev-parse HEAD > " + process.argv[2], "true"],
}));' "$SHA_GATE" "$GATE_HEAD_Z1E")"
write_task "$STATE_Z1E" "$PAYLOAD_Z1E"
touch "$STATE_Z1E/update-refuse"
run_intake "$REPO_KNOWN" "$STATE_Z1E" "$STATE_Z1E/rail-args.txt"
if [ "$RC" -eq 2 ] && grep -q 'fleet 認不出席位，不開始派工' "$STATE_Z1E/intake-stderr.log" 2>/dev/null; then
  pass "z1e: gate kind + refused write -> exit 2 before the gate"
else
  fail "z1e: gate kind + refused write -> exit 2 before the gate (rc=$RC)"
fi
if [ ! -f "$GATE_HEAD_Z1E" ]; then
  pass "z1e: no gate command executed after the refused write"
else
  fail "z1e: no gate command executed after the refused write"
fi
if [ ! -f "$STATE_Z1E/progress.txt" ] && [ ! -f "$STATE_Z1E/comments.jsonl" ]; then
  pass "z1e: the task carries no record of the refused gate attempt"
else
  fail "z1e: the task carries no record of the refused gate attempt"
fi
STATE_Z1F="$(new_state z1f)"
PAYLOAD_Z1F="$(node -e '
process.stdout.write(JSON.stringify({
  schema: 1,
  kind: "hetero_ctl_gate",
  host: "ns/build/lane--claude",
  repo: "no-origin-fixture",
  commit: process.argv[1],
  branch: "feat/offload-x",
  commands: ["true"],
}));' "$SHA_GATE")"
write_task "$STATE_Z1F" "$PAYLOAD_Z1F"
run_intake "$REPO_KNOWN" "$STATE_Z1F" "$STATE_Z1F/rail-args.txt"
if [ "$RC" -eq 0 ] && grep -q "^task update $TASK_ID offload-intake: 已接單 $TASK_ID$" "$STATE_Z1F/calls.log" 2>/dev/null; then
  pass "z1f: a gate payload without run_id writes the task id as the acceptance line"
else
  fail "z1f: a gate payload without run_id writes the task id as the acceptance line (rc=$RC calls: $(tr '\n' ';' < "$STATE_Z1F/calls.log" 2>/dev/null))"
fi

# --- z1g: the control host's own parser is not fooled by the acceptance line --------
# The ctl also reads receipts from the progress field (older build hosts), where the
# acceptance line sits, so the ctl's own offload_parse_task_doc (extracted verbatim from dispatch-hetero.sh)
# must keep answering the [dispatch:...] receipt, never the acceptance line.
PARSE_FN="$WORK/offload-parse-task-doc.sh"
awk '/^offload_parse_task_doc\(\)/{f=1} f{print} f && /^}$/{exit}' "$REPO_ROOT/scripts/dispatch-hetero.sh" > "$PARSE_FN"
# shellcheck disable=SC1090
. "$PARSE_FN"
CTL_DOC="$(node -e '
const ref = "b".repeat(64);
process.stdout.write(JSON.stringify({ task: {
  progress: "offload-intake: 已接單 hetero-test-run-z1\n[dispatch:offload-intake] hetero-test-run-z1 committed sha=- log=-",
  comments: [{ text: "[offload:json] " + ref }],
}}));')"
offload_parse_task_doc "$CTL_DOC"
if [ "$RECEIPT_LINE" = "[dispatch:offload-intake] hetero-test-run-z1 committed sha=- log=-" ]; then
  pass "z1g: the ctl parser still reads the real receipt past the acceptance line"
else
  fail "z1g: the ctl parser still reads the real receipt past the acceptance line (got: $RECEIPT_LINE)"
fi
CTL_DOC2="$(node -e '
process.stdout.write(JSON.stringify({ task: { progress: "offload-intake: 已接單 hetero-test-run-z1" }}));')"
offload_parse_task_doc "$CTL_DOC2"
if [ -z "$RECEIPT_LINE" ]; then
  pass "z1g: the acceptance line alone is not read as a receipt"
else
  fail "z1g: the acceptance line alone is not read as a receipt (got: $RECEIPT_LINE)"
fi


# --- repo fallback: cwd is a different repo, payload.repo names a candidate clone --
CLONE_ROOTS="$WORK/clone-roots"
mkdir -p "$CLONE_ROOTS"
TARGET_REPO="$CLONE_ROOTS/target-repo"
SHA_TARGET="$(make_repo "$TARGET_REPO")"
git -C "$TARGET_REPO" remote add origin "https://example.com/org/target-repo.git"
OTHER_CWD="$WORK/other-cwd"
SHA_OTHER="$(make_repo "$OTHER_CWD")"
STATE_R1="$(new_state r1)"
PAYLOAD_R1="$(node -e '
process.stdout.write(JSON.stringify({
  schema: 1, kind: "hetero_dispatch", run_id: "hetero-test-run-r1",
  branch: "feat/offload-x", base: "origin/develop", base_sha: process.argv[1],
  runner: "grok", brief: "RUN IN CANDIDATE", brief_ref: null,
  repo: "git@example.com:org/target-repo.git",
}));' "$SHA_TARGET")"
write_task "$STATE_R1" "$PAYLOAD_R1"
INTAKE_EXTRA_ENV="OFFLOAD_INTAKE_CLONE_ROOTS=$CLONE_ROOTS" run_intake "$OTHER_CWD" "$STATE_R1" "$STATE_R1/rail-args.txt"
INTAKE_EXTRA_ENV=""
if [ "$RC" -eq 0 ] && [ -f "$STATE_R1/rail-args.txt" ]; then
  pass "r1: cwd is another repo, candidate clone under clone roots adopted"
else
  fail "r1: candidate clone adopted (rc=$RC rail=$(test -f "$STATE_R1/rail-args.txt" && echo yes || echo no) stderr=$(tail -1 "$STATE_R1/intake-stderr.log" 2>/dev/null))"
fi

# r2: same-name candidate whose origin is a different repo -> declined, naming searched repo
MISMATCH_REPO="$CLONE_ROOTS/mismatch-repo"
SHA_MISMATCH="$(make_repo "$MISMATCH_REPO")"
git -C "$MISMATCH_REPO" remote add origin "https://example.com/other/mismatch-repo.git"
STATE_R2="$(new_state r2)"
PAYLOAD_R2="$(node -e '
process.stdout.write(JSON.stringify({
  schema: 1, kind: "hetero_dispatch", run_id: "hetero-test-run-r2",
  branch: "feat/offload-x", base: "origin/develop", base_sha: process.argv[1],
  runner: "grok", brief: "SHOULD NEVER RUN", brief_ref: null,
  repo: "https://example.com/org/mismatch-repo.git",
}));' "$SHA_MISMATCH")"
write_task "$STATE_R2" "$PAYLOAD_R2"
INTAKE_EXTRA_ENV="OFFLOAD_INTAKE_CLONE_ROOTS=$CLONE_ROOTS" run_intake "$OTHER_CWD" "$STATE_R2" "$STATE_R2/rail-args.txt"
INTAKE_EXTRA_ENV=""
if [ "$RC" -eq 2 ] && [ ! -f "$STATE_R2/rail-args.txt" ] && grep -q 'mismatch-repo' "$STATE_R2/comments.jsonl" 2>/dev/null; then
  pass "r2: same-name candidate with different origin declines, naming searched repo"
else
  fail "r2: same-name different-origin declines (rc=$RC rail=$(test -f "$STATE_R2/rail-args.txt" && echo yes || echo no) comments=$(head -1 "$STATE_R2/comments.jsonl" 2>/dev/null))"
fi

# r3: payload.repo with path traversal -> declined, naming searched repo
STATE_R3="$(new_state r3)"
PAYLOAD_R3="$(node -e '
process.stdout.write(JSON.stringify({
  schema: 1, kind: "hetero_dispatch", run_id: "hetero-test-run-r3",
  branch: "feat/offload-x", base: "origin/develop", base_sha: process.argv[1],
  runner: "grok", brief: "SHOULD NEVER RUN", brief_ref: null,
  repo: "https://example.com/org/../../evil.git",
}));' "$SHA_TARGET")"
write_task "$STATE_R3" "$PAYLOAD_R3"
INTAKE_EXTRA_ENV="OFFLOAD_INTAKE_CLONE_ROOTS=$CLONE_ROOTS" run_intake "$OTHER_CWD" "$STATE_R3" "$STATE_R3/rail-args.txt"
INTAKE_EXTRA_ENV=""
if [ "$RC" -eq 2 ] && [ ! -f "$STATE_R3/rail-args.txt" ] && grep -q 'evil' "$STATE_R3/comments.jsonl" 2>/dev/null; then
  pass "r3: repo name with path traversal declines, naming searched repo"
else
  fail "r3: traversal repo declines (rc=$RC rail=$(test -f "$STATE_R3/rail-args.txt" && echo yes || echo no) comments=$(head -1 "$STATE_R3/comments.jsonl" 2>/dev/null))"
fi

# r4: no repo field (old sender) -> old cwd-only behaviour, declined
STATE_R4="$(new_state r4)"
PAYLOAD_R4="$(node -e '
process.stdout.write(JSON.stringify({
  schema: 1, kind: "hetero_dispatch", run_id: "hetero-test-run-r4",
  branch: "feat/offload-x", base: "origin/develop", base_sha: process.argv[1],
  runner: "grok", brief: "SHOULD NEVER RUN", brief_ref: null,
}));' "$SHA_TARGET")"
write_task "$STATE_R4" "$PAYLOAD_R4"
INTAKE_EXTRA_ENV="OFFLOAD_INTAKE_CLONE_ROOTS=$CLONE_ROOTS" run_intake "$OTHER_CWD" "$STATE_R4" "$STATE_R4/rail-args.txt"
INTAKE_EXTRA_ENV=""
if [ "$RC" -eq 2 ] && [ ! -f "$STATE_R4/rail-args.txt" ]; then
  pass "r4: payload without repo keeps old cwd-only behaviour"
else
  fail "r4: payload without repo declines as before (rc=$RC rail=$(test -f "$STATE_R4/rail-args.txt" && echo yes || echo no))"
fi

# r5: clone root with a trailing slash still contains its candidates
STATE_R5="$(new_state r5)"
PAYLOAD_R5="$(node -e '
process.stdout.write(JSON.stringify({
  schema: 1, kind: "hetero_dispatch", run_id: "hetero-test-run-r5",
  branch: "feat/offload-x", base: "origin/develop", base_sha: process.argv[1],
  runner: "grok", brief: "RUN IN CANDIDATE", brief_ref: null,
  repo: "git@example.com:org/target-repo.git",
}));' "$SHA_TARGET")"
write_task "$STATE_R5" "$PAYLOAD_R5"
INTAKE_EXTRA_ENV="OFFLOAD_INTAKE_CLONE_ROOTS=$CLONE_ROOTS/" run_intake "$OTHER_CWD" "$STATE_R5" "$STATE_R5/rail-args.txt"
INTAKE_EXTRA_ENV=""
if [ "$RC" -eq 0 ] && [ -f "$STATE_R5/rail-args.txt" ]; then
  pass "r5: clone root with trailing slash adopts candidate"
else
  fail "r5: trailing-slash clone root adopts candidate (rc=$RC rail=$(test -f "$STATE_R5/rail-args.txt" && echo yes || echo no) stderr=$(tail -1 "$STATE_R5/intake-stderr.log" 2>/dev/null))"
fi

# r7: a RELATIVE clone root (./clones) is resolved against the intake's cwd,
# exactly like an absolute one: a raw relative root never equals path.dirname of
# a candidate joined under it (path.join normalizes `./` away), so without
# normalizing BOTH sides of the containment check the candidate is skipped and
# the payload declines. The cwd here ($WORK, not a git repo) is the base the
# relative root resolves against.
STATE_R7="$(new_state r7)"
PAYLOAD_R7="$(node -e '
process.stdout.write(JSON.stringify({
  schema: 1, kind: "hetero_dispatch", run_id: "hetero-test-run-r7",
  branch: "feat/offload-x", base: "origin/develop", base_sha: process.argv[1],
  runner: "grok", brief: "RUN IN CANDIDATE", brief_ref: null,
  repo: "git@" + "example.com" + ":org/target-repo.git",
}));' "$SHA_TARGET")"
write_task "$STATE_R7" "$PAYLOAD_R7"
INTAKE_EXTRA_ENV="OFFLOAD_INTAKE_CLONE_ROOTS=./clone-roots" run_intake "$WORK" "$STATE_R7" "$STATE_R7/rail-args.txt"
INTAKE_EXTRA_ENV=""
if [ "$RC" -eq 0 ] && [ -f "$STATE_R7/rail-args.txt" ]; then
  pass "r7: relative clone root (./clone-roots) resolves against the cwd and adopts the candidate"
else
  fail "r7: relative clone root adopts candidate (rc=$RC rail=$(test -f "$STATE_R7/rail-args.txt" && echo yes || echo no) stderr=$(tail -1 "$STATE_R7/intake-stderr.log" 2>/dev/null))"
fi

# r6: first same-origin candidate cannot resolve the base -> next candidate tried
ROOT_BAD="$WORK/clone-roots-bad"
ROOT_GOOD="$WORK/clone-roots-good"
mkdir -p "$ROOT_BAD" "$ROOT_GOOD" "$WORK/origin-bare/org"
git init -q --bare "$WORK/origin-bare/org/target-repo.git"
BAD_REPO="$ROOT_BAD/target-repo"
make_repo "$BAD_REPO" >/dev/null
git -C "$BAD_REPO" remote add origin "$WORK/origin-bare/org/target-repo.git"
GOOD_REPO="$ROOT_GOOD/target-repo"
SHA_GOOD="$(make_repo "$GOOD_REPO")"
git -C "$GOOD_REPO" remote add origin "https://example.com/org/target-repo.git"
STATE_R6="$(new_state r6)"
PAYLOAD_R6="$(node -e '
process.stdout.write(JSON.stringify({
  schema: 1, kind: "hetero_dispatch", run_id: "hetero-test-run-r6",
  branch: "feat/offload-x", base: "origin/develop", base_sha: process.argv[1],
  runner: "grok", brief: "RUN IN SECOND CANDIDATE", brief_ref: null,
  repo: "git@example.com:org/target-repo.git",
}));' "$SHA_GOOD")"
write_task "$STATE_R6" "$PAYLOAD_R6"
INTAKE_EXTRA_ENV="OFFLOAD_INTAKE_CLONE_ROOTS=$ROOT_BAD:$ROOT_GOOD" run_intake "$OTHER_CWD" "$STATE_R6" "$STATE_R6/rail-args.txt"
INTAKE_EXTRA_ENV=""
if [ "$RC" -eq 0 ] && [ -f "$STATE_R6/rail-args.txt" ]; then
  pass "r6: unresolvable first candidate falls through to the next same-origin clone"
else
  fail "r6: second candidate adopted after first cannot resolve base (rc=$RC rail=$(test -f "$STATE_R6/rail-args.txt" && echo yes || echo no) stderr=$(tail -1 "$STATE_R6/intake-stderr.log" 2>/dev/null))"
fi

# --- z2: two dispatch identities replayed =========================================
# Identity 1: the sender's courier holds digest:<task> -> the child gets the marker
# and runs. Identity 2: ANOTHER dispatch (different run_id, different holder) while
# the parent env still carries AUTOPILOT_REFILL_CHILD=1 from the first identity ->
# the inherited marker must NOT reach the child, so the rail meets the lock and stays
# blocked (lane_busy exit 75 -> relayed). Old code passed the marker and ran.
STATE_Z2A="$(new_state z2a)"
write_task "$STATE_Z2A" "$(z_payload hetero-test-run-z2-sender)"
z_locks "$STATE_Z2A" '[{"name":"digest:01MBZ0KHVSD1AJB149AFZVGD5C","holder":"test-ctl","state":"ACTIVE"}]'
FAKE_RAIL_ENV="$STATE_Z2A/rail-env.txt" FAKE_RAIL_MODE=digest_gate FAKE_RAIL_TASK="$Z_TICKET" FAKE_RAIL_HOLDER=test-ctl \
  run_intake "$REPO_KNOWN" "$STATE_Z2A" "$STATE_Z2A/rail-args.txt"
if [ "$RC" -eq 0 ] && [ "$(cat "$STATE_Z2A/rail-env.txt" 2>/dev/null)" = "set" ] \
    && grep -q '"status":"committed"' "$STATE_Z2A"/uploads/* 2>/dev/null; then
  pass "z2a: sender-held lock -> child marked and the reception runs (committed)"
else
  fail "z2a: sender-held lock -> child marked and the reception runs (rc=$RC env=$(cat "$STATE_Z2A/rail-env.txt" 2>/dev/null || echo '<none>'))"
fi
STATE_Z2B="$(new_state z2b)"
write_task "$STATE_Z2B" "$(z_payload hetero-test-run-z2-other)"
z_locks "$STATE_Z2B" '[{"name":"digest:01MBZ0KHVSD1AJB149AFZVGD5C","holder":"test-other","state":"ACTIVE"}]'
FAKE_RAIL_ENV="$STATE_Z2B/rail-env.txt" FAKE_RAIL_MODE=digest_gate FAKE_RAIL_TASK="$Z_TICKET" FAKE_RAIL_HOLDER=test-other \
  PARENT_REFILL_CHILD=1 \
  run_intake "$REPO_KNOWN" "$STATE_Z2B" "$STATE_Z2B/rail-args.txt"
if [ "$(cat "$STATE_Z2B/rail-env.txt" 2>/dev/null)" = "unset" ]; then
  pass "z2b: different run_id/holder -> inherited refill marker scrubbed before the child"
else
  fail "z2b: different run_id/holder -> inherited refill marker scrubbed before the child (got: $(cat "$STATE_Z2B/rail-env.txt" 2>/dev/null || echo '<none>'))"
fi
# The relay still completes (terminal line posted); the intake now ends 75 on the
# relayed lane_busy, the same retryable code the rail itself used (01MAQ031YN7KN6CV80WHQQY7DN).
if [ "$RC" -eq 75 ] && grep -q '^\[dispatch:offload-intake\] hetero-test-run-z2-other lane_busy ' "$STATE_Z2B/comments.jsonl" 2>/dev/null; then
  pass "z2b: another dispatch (different run_id, different holder) is still blocked (lane_busy)"
else
  fail "z2b: another dispatch (different run_id, different holder) is still blocked (rc=$RC comments=$(head -1 "$STATE_Z2B/comments.jsonl" 2>/dev/null))"
fi

# ============ g: the two "it has not landed yet" failures (01MB4T41B4TRKXWNM1XTPJQZ3R) =
# The sender posts the ticket and pushes the base seconds later. An empty body and an
# absent base both used to be reported as though the payload itself were broken ("the
# last line … is not a JSON object", "not a known clone on this host"), which sent the
# reader looking for a truncation that had not happened.

# --- fake git (g3-g6): logs every call, then passes it through to the real git --------
# With $WORK/push-src and $WORK/push-ref in place, the FIRST fetch performs the push
# the sender owes us AFTER that fetch returns: the object is missing on fetch 1 and
# present on fetch 2, which is exactly the race the retry exists for.
REAL_GIT="$(command -v git)"
GITBIN="$WORK/gitbin"
mkdir -p "$GITBIN"
cat > "$GITBIN/git" <<EOF
#!/usr/bin/env bash
set -u
W="$WORK"
REAL="$REAL_GIT"
printf '%s\n' "\$*" >> "\$W/git-calls.log"
is_fetch=0
for a in "\$@"; do
  if [ "\$a" = "fetch" ]; then is_fetch=1; fi
done
if [ "\$is_fetch" = 1 ] && [ -f "\$W/fetch-error" ]; then
  cat "\$W/fetch-error" >&2
  exit 128
fi
if [ "\$is_fetch" = 1 ] && [ -f "\$W/push-src" ] && [ -f "\$W/push-ref" ] && [ ! -e "\$W/pushed-once" ]; then
  "\$REAL" "\$@"
  rc=\$?
  : > "\$W/pushed-once"
  ( cd "\$(cat "\$W/push-src")" && "\$REAL" push -q origin "\$(cat "\$W/push-ref")" ) >/dev/null 2>&1
  exit "\$rc"
fi
exec "\$REAL" "\$@"
EOF
chmod 755 "$GITBIN/git"

git_fetches() { grep -c ' fetch ' "$WORK/git-calls.log" 2>/dev/null || echo 0; }
task_reads() { grep -c '^task show ' "$1/calls.log" 2>/dev/null || echo 0; }

g_payload() { # g_payload <run-id> <base-sha> [repo] -> payload JSON (last line of the task text)
  node -e '
const p = {
  schema: 1, kind: "hetero_dispatch", run_id: process.argv[1],
  branch: "feat/offload-x", base: "origin/develop", base_sha: process.argv[2],
  runner: "grok", brief: "DO THE THING", brief_ref: null,
};
if (process.argv[3]) p.repo = process.argv[3];
process.stdout.write(JSON.stringify(p));
' "$1" "$2" "${3-}"
}

# g1: body null on read 1, the real body on read 2 -> re-read and run as usual.
STATE_G1="$(new_state g1)"
write_task "$STATE_G1" "$(g_payload hetero-test-run-g1 "$SHA_KNOWN")"
echo 1 > "$STATE_G1/body-null"
echo 1 > "$STATE_G1/hub-fail"
export OFFLOAD_INTAKE_RETRY_MS=0
run_intake "$REPO_KNOWN" "$STATE_G1" "$STATE_G1/rail-args.txt"
unset OFFLOAD_INTAKE_RETRY_MS
if [ "$RC" -eq 0 ] && [ -f "$STATE_G1/rail-args.txt" ] && [ "$(task_reads "$STATE_G1")" -eq 2 ]; then
  pass "g1: hub refuses the first read -> retried and the dispatch runs"
else
  fail "g1: body null on read 1, present on read 2 (rc=$RC rail=$(test -f "$STATE_G1/rail-args.txt" && echo yes || echo no) reads=$(task_reads "$STATE_G1") stderr=$(tail -1 "$STATE_G1/intake-stderr.log" 2>/dev/null))"
fi

# g2: body never lands -> declined as an empty body in THIS host's courier, never as a
# truncated payload, and the re-read budget is spent exactly (1 read + 2 re-reads).
STATE_G2="$(new_state g2)"
write_task "$STATE_G2" "$(g_payload hetero-test-run-g2 "$SHA_KNOWN")"
echo 99 > "$STATE_G2/body-null"
echo 99 > "$STATE_G2/hub-fail"
export OFFLOAD_INTAKE_RETRY_MS=0
run_intake "$REPO_KNOWN" "$STATE_G2" "$STATE_G2/rail-args.txt"
unset OFFLOAD_INTAKE_RETRY_MS
if [ "$RC" -eq 2 ] && [ ! -f "$STATE_G2/rail-args.txt" ] \
    && grep -q 'task body is empty' "$STATE_G2/comments.jsonl" 2>/dev/null \
    && ! grep -q 'not a JSON object' "$STATE_G2/comments.jsonl" 2>/dev/null \
    && [ "$(task_reads "$STATE_G2")" -eq 3 ]; then
  pass "g2: body never lands -> 'task body is empty', not 'not a JSON object', 2 re-reads"
else
  fail "g2: body never lands (rc=$RC reads=$(task_reads "$STATE_G2") comments=$(head -1 "$STATE_G2/comments.jsonl" 2>/dev/null))"
fi

# g2b: the courier store lost the body but the hub still has the dispatch message ->
# `fleet message verify` supplies the text. g2c: a truncated hub copy is never used.
hub_message() { # hub_message <state> <truncated:true|false>
  node -e 'const fs=require("fs");const [d,id,tr]=process.argv.slice(1);fs.writeFileSync(d+"/hub-message.json",JSON.stringify({message_id:id,content:fs.readFileSync(d+"/task-text.txt","utf8"),truncated:tr==="true"}))' "$1" "$TASK_ID" "$2"
}
for case_tr in false true; do
  STATE_G2B="$(new_state "g2b-$case_tr")"
  write_task "$STATE_G2B" "$(g_payload "hetero-test-run-g2b-$case_tr" "$SHA_KNOWN")"
  hub_message "$STATE_G2B" "$case_tr"
  echo 99 > "$STATE_G2B/body-null"
  export OFFLOAD_INTAKE_RETRY_MS=0
  run_intake "$REPO_KNOWN" "$STATE_G2B" "$STATE_G2B/rail-args.txt"
  unset OFFLOAD_INTAKE_RETRY_MS
  if [ "$case_tr" = false ]; then
    if [ "$RC" -eq 0 ] && [ -f "$STATE_G2B/rail-args.txt" ] && [ "$(task_reads "$STATE_G2B")" -eq 1 ]; then
      pass "g2b: empty body, hub has the message -> the dispatch runs from the hub text"
    else
      fail "g2b: hub text used (rc=$RC reads=$(task_reads "$STATE_G2B") stderr=$(tail -1 "$STATE_G2B/intake-stderr.log" 2>/dev/null))"
    fi
  elif [ "$RC" -eq 2 ] && [ ! -f "$STATE_G2B/rail-args.txt" ] && grep -q 'content is truncated' "$STATE_G2B/comments.jsonl" 2>/dev/null; then
    pass "g2c: truncated hub copy -> declined, nothing runs"
  else
    fail "g2c: truncated hub copy declined (rc=$RC comments=$(head -1 "$STATE_G2B/comments.jsonl" 2>/dev/null))"
  fi
done

# g2d: a full but stale local body is never parsed: the hub text wins. g2e: the hub
# cannot be read -> declined, even though the local body looks complete.
STATE_G2D="$(new_state g2d)"
write_task "$STATE_G2D" "$(g_payload hetero-test-run-g2d "$SHA_KNOWN")"
hub_message "$STATE_G2D" false
write_task "$STATE_G2D" '{"schema":1,"kind":"stale local copy"}'
run_intake "$REPO_KNOWN" "$STATE_G2D" "$STATE_G2D/rail-args.txt"
if [ "$RC" -eq 0 ] && [ -f "$STATE_G2D/rail-args.txt" ]; then
  pass "g2d: the hub text is used, not the local body"
else
  fail "g2d: hub text over local body (rc=$RC stderr=$(tail -1 "$STATE_G2D/intake-stderr.log" 2>/dev/null))"
fi
STATE_G2E="$(new_state g2e)"
write_task "$STATE_G2E" "$(g_payload hetero-test-run-g2e "$SHA_KNOWN")"
echo 99 > "$STATE_G2E/hub-fail"
export OFFLOAD_INTAKE_RETRY_MS=0
run_intake "$REPO_KNOWN" "$STATE_G2E" "$STATE_G2E/rail-args.txt"
unset OFFLOAD_INTAKE_RETRY_MS
if [ "$RC" -eq 2 ] && [ ! -f "$STATE_G2E/rail-args.txt" ] && grep -q 'cannot be read from the hub' "$STATE_G2E/comments.jsonl" 2>/dev/null \
    && [ "$(task_reads "$STATE_G2E")" -eq 3 ]; then
  pass "g2e: hub unreadable -> declined after 2 retries, no local fallback"
else
  fail "g2e: hub unreadable declines (rc=$RC reads=$(task_reads "$STATE_G2E"))"
fi

# g7: a fetch error that echoes a password containing "@" loses the whole userinfo
G7_CLONE="$WORK/g7-clone"
make_repo "$G7_CLONE" >/dev/null
git -C "$G7_CLONE" remote add origin "$WORK/no-such-origin.git"
printf '%s\n' "fatal: unable to access 'https://user:pa@ss@example.com/repo'" > "$WORK/fetch-error"
STATE_G7="$(new_state g7)"
write_task "$STATE_G7" "$(g_payload hetero-test-run-g7 "$SHA_KNOWN")"
export OFFLOAD_INTAKE_FETCH_RETRY_MS=0
INTAKE_EXTRA_ENV="PATH=$GITBIN:$PATH" run_intake "$G7_CLONE" "$STATE_G7" "$STATE_G7/rail-args.txt"
INTAKE_EXTRA_ENV=""
unset OFFLOAD_INTAKE_FETCH_RETRY_MS
rm -f "$WORK/fetch-error"
if grep -q "https://example.com/repo" "$STATE_G7/comments.jsonl" 2>/dev/null \
    && ! grep -qE 'ss@example|user:pa' "$STATE_G7/comments.jsonl" "$STATE_G7/intake-stderr.log" 2>/dev/null; then
  pass "g7: userinfo is removed up to the last @"
else
  fail "g7: userinfo redaction (comments=$(head -1 "$STATE_G7/comments.jsonl" 2>/dev/null))"
fi

# g3: the base is missing on the first fetch and the sender pushes it before the second
# -> the retry sees it and the dispatch runs. Old code fetched once and declined.
G1_ORIGIN="$WORK/g1-origin.git"
G1_SRC="$WORK/g1-src"
git init -q --bare "$G1_ORIGIN"
SHA_G1_SRC="$(make_repo "$G1_SRC")"
git -C "$G1_SRC" remote add origin "$G1_ORIGIN"
G1_CLONE="$WORK/g1-clone"
git clone -q "$G1_ORIGIN" "$G1_CLONE" 2>/dev/null
printf '%s\n' "$G1_SRC" > "$WORK/push-src"
printf '%s\n' main:develop > "$WORK/push-ref"   # the payload's base is origin/develop
rm -f "$WORK/pushed-once" "$WORK/git-calls.log"
STATE_G3="$(new_state g3)"
write_task "$STATE_G3" "$(g_payload hetero-test-run-g3 "$SHA_G1_SRC")"
export OFFLOAD_INTAKE_FETCH_RETRY_MS=0
INTAKE_EXTRA_ENV="PATH=$GITBIN:$PATH" run_intake "$G1_CLONE" "$STATE_G3" "$STATE_G3/rail-args.txt"
INTAKE_EXTRA_ENV=""
unset OFFLOAD_INTAKE_FETCH_RETRY_MS
rm -f "$WORK/push-src" "$WORK/push-ref"
if [ "$RC" -eq 0 ] && [ -f "$STATE_G3/rail-args.txt" ] && [ "$(git_fetches)" -eq 2 ]; then
  pass "g3: base pushed between fetch 1 and fetch 2 -> the retry sees it and runs"
else
  fail "g3: base pushed between fetches (rc=$RC fetches=$(git_fetches) stderr=$(tail -1 "$STATE_G3/intake-stderr.log" 2>/dev/null))"
fi

# g4: the base never arrives (the origin answers every fetch; the commit is simply not
# there) -> the reason says it is not on origin, not that this clone is the wrong one.
G4_ORIGIN="$WORK/g4-origin.git"
G4_CLONE="$WORK/g4-clone"
git init -q --bare "$G4_ORIGIN"
make_repo "$G4_CLONE" >/dev/null
git -C "$G4_CLONE" remote add origin "$G4_ORIGIN"
rm -f "$WORK/git-calls.log"
STATE_G4="$(new_state g4)"
write_task "$STATE_G4" "$(g_payload hetero-test-run-g4 "$SHA_KNOWN")"
export OFFLOAD_INTAKE_FETCH_RETRY_MS=0
INTAKE_EXTRA_ENV="PATH=$GITBIN:$PATH" run_intake "$G4_CLONE" "$STATE_G4" "$STATE_G4/rail-args.txt"
INTAKE_EXTRA_ENV=""
unset OFFLOAD_INTAKE_FETCH_RETRY_MS
if [ "$RC" -eq 2 ] && [ ! -f "$STATE_G4/rail-args.txt" ] \
    && grep -q 'is not on origin' "$STATE_G4/comments.jsonl" 2>/dev/null \
    && grep -q 'fetched 4 times' "$STATE_G4/comments.jsonl" 2>/dev/null \
    && [ "$(git_fetches)" -eq 4 ]; then
  pass "g4: base never pushed -> 'is not on origin (fetched 4 times)' after 4 fetches"
else
  fail "g4: base never pushed (rc=$RC fetches=$(git_fetches) comments=$(head -1 "$STATE_G4/comments.jsonl" 2>/dev/null))"
fi

# g5: origin points at a path that does not exist -> every fetch fails, and the reason
# says the fetch failed and that we cannot tell whether it was pushed. A failed fetch
# counts as an attempt, so it is retried like any other.
G5_CLONE="$WORK/g5-clone"
make_repo "$G5_CLONE" >/dev/null
git -C "$G5_CLONE" remote add origin "$WORK/no-such-origin.git"
rm -f "$WORK/git-calls.log"
STATE_G5="$(new_state g5)"
write_task "$STATE_G5" "$(g_payload hetero-test-run-g5 "$SHA_KNOWN")"
export OFFLOAD_INTAKE_FETCH_RETRY_MS=0
INTAKE_EXTRA_ENV="PATH=$GITBIN:$PATH" run_intake "$G5_CLONE" "$STATE_G5" "$STATE_G5/rail-args.txt"
INTAKE_EXTRA_ENV=""
unset OFFLOAD_INTAKE_FETCH_RETRY_MS
if [ "$RC" -eq 2 ] && [ ! -f "$STATE_G5/rail-args.txt" ] \
    && grep -q 'git fetch origin failed' "$STATE_G5/comments.jsonl" 2>/dev/null \
    && grep -q 'cannot tell whether' "$STATE_G5/comments.jsonl" 2>/dev/null \
    && ! grep -q 'is not on origin' "$STATE_G5/comments.jsonl" 2>/dev/null \
    && [ "$(git_fetches)" -eq 4 ]; then
  pass "g5: unreachable origin -> 'git fetch origin failed … cannot tell whether', 4 attempts"
else
  fail "g5: unreachable origin (rc=$RC fetches=$(git_fetches) comments=$(head -1 "$STATE_G5/comments.jsonl" 2>/dev/null))"
fi

# g6: the clone's origin is a DIFFERENT repo than the payload names -> it can never gain
# the commit, so it fetches exactly once instead of burning a minute waiting for a push
# that cannot help. (The payload's repo is set, so the candidate-clone search runs and
# finds nothing under an empty clone-roots dir.)
G6_ORIGIN="$WORK/g6-origin.git"
G6_CLONE="$WORK/g6-clone"
git init -q --bare "$G6_ORIGIN"
make_repo "$G6_CLONE" >/dev/null
git -C "$G6_CLONE" remote add origin "$G6_ORIGIN"
mkdir -p "$WORK/empty-roots"
rm -f "$WORK/git-calls.log"
STATE_G6="$(new_state g6)"
write_task "$STATE_G6" "$(g_payload hetero-test-run-g6 "$SHA_KNOWN" "git@example.com:other/elsewhere.git")"
export OFFLOAD_INTAKE_FETCH_RETRY_MS=0 OFFLOAD_INTAKE_CLONE_ROOTS="$WORK/empty-roots"
INTAKE_EXTRA_ENV="PATH=$GITBIN:$PATH" run_intake "$G6_CLONE" "$STATE_G6" "$STATE_G6/rail-args.txt"
INTAKE_EXTRA_ENV=""
unset OFFLOAD_INTAKE_FETCH_RETRY_MS OFFLOAD_INTAKE_CLONE_ROOTS
if [ "$RC" -eq 2 ] && [ ! -f "$STATE_G6/rail-args.txt" ] && [ "$(git_fetches)" -eq 1 ]; then
  pass "g6: origin is a different repo -> one fetch, no waiting for a push that cannot help"
else
  fail "g6: origin is a different repo (rc=$RC fetches=$(git_fetches) comments=$(head -1 "$STATE_G6/comments.jsonl" 2>/dev/null))"
fi

# ================= (g9) base_sha already here, base NAME not fetched yet ========
# The sha sits on a branch this clone has; the payload names a branch pushed to origin
# after the clone. The rail resolves the NAME, so one fetch has to bring it in.
G9_ORIGIN="$WORK/g9-origin.git"
G9_SRC="$WORK/g9-src"
git init -q --bare "$G9_ORIGIN"
SHA_G9="$(make_repo "$G9_SRC")"
git -C "$G9_SRC" remote add origin "$G9_ORIGIN"
git -C "$G9_SRC" push -q origin main 2>/dev/null
G9_CLONE="$WORK/g9-clone"
git clone -q "$G9_ORIGIN" "$G9_CLONE" 2>/dev/null
git -C "$G9_SRC" push -q origin main:late 2>/dev/null
g9_case() { # g9_case <name> <base-name> <expected-fetches>
  local s; s="$(new_state "g9-$1")"
  write_task "$s" "$(g_payload "hetero-test-run-g9-$1" "$SHA_G9" | sed "s|origin/develop|$2|")"
  rm -f "$WORK/git-calls.log"
  INTAKE_EXTRA_ENV="PATH=$GITBIN:$PATH" run_intake "$G9_CLONE" "$s" "$s/rail-args.txt"
  INTAKE_EXTRA_ENV=""
  G9_FETCHES="$(grep -c ' fetch ' "$WORK/git-calls.log" 2>/dev/null)"
  if [ "$RC" -eq 0 ] && [ -f "$s/rail-args.txt" ] && [ "${G9_FETCHES:-0}" -eq "$3" ]; then
    pass "g9-$1: dispatched after $3 fetch(es)"
  else
    fail "g9-$1: (rc=$RC fetches=${G9_FETCHES:-0} want=$3 stderr=$(tail -1 "$s/intake-stderr.log" 2>/dev/null))"
  fi
}
g9_case untracked origin/late 1
check "g9-untracked: the base name resolves when the rail starts" git -C "$G9_CLONE" rev-parse --verify --quiet "origin/late^{commit}"
g9_case present origin/main 0
g9_case nowhere origin/never-pushed 1

# ================= (vv) the verification sentence on the ticket and the progress note =====
vv_case() { # vv_case <name> <rail-doc-json> <expected sentence>
  local s; s="$(new_state "vv-$1")"
  write_task "$s" "$PAYLOAD_A"
  INTAKE_EXTRA_ENV="FAKE_RAIL_DOC=$2"
  run_intake "$REPO_KNOWN" "$s" "$s/rail-args.txt"
  INTAKE_EXTRA_ENV=""
  if [ "$RC" -eq 0 ] && grep -qxF "[verify] $3" "$s/comments.jsonl" && grep -rqF "；$3" "$s"; then
    pass "vv-$1: comment and progress note carry the sentence"
  else
    fail "vv-$1: sentence missing (rc=$RC comments=$(tr '\n' ';' < "$s/comments.jsonl" 2>/dev/null))"
  fi
  if grep -q '^\[dispatch:offload-intake\] [^ ]* [a-z_]* sha=[^ ]* log=[^ ]*$' "$s/comments.jsonl"; then
    pass "vv-$1: receipt line keeps the grammar an older ctl parses"
  else
    fail "vv-$1: receipt grammar (comments=$(tr '\n' ';' < "$s/comments.jsonl" 2>/dev/null))"
  fi
}
vv_case notrun '{"status":"verify_env_error","error":"沒驗到：bwrap: no; x","verify_verdict":{"kind":"not_verified","cause":"not_run","text":"沒驗到：bwrap: no"}}' '沒驗到：bwrap: no，要人補跑'
vv_case oldrail '{"status":"verify_env_error","error":"環境問題，測試沒跑起來：bwrap: no; abc 沒有驗過"}' '沒驗到：環境問題，測試沒跑起來：bwrap: no，要人補跑'

echo
if [ "$FAIL" -eq 0 ]; then
  echo "PASS: offload-intake.test.sh"
else
  echo "FAIL: offload-intake.test.sh"
fi
exit "$FAIL"
