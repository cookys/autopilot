# fast-gate: full-only (drives the four real dispatch rails against loopback fakes; over the 10s fast cap)
# suite-timeout-secs: 2400
#!/usr/bin/env bash
# dispatch-seat-header.test.sh — when the four dispatch entry points (dispatch-hetero.sh,
# dispatch-review.sh, dispatch-author.sh, dispatch-readback.sh) hit the local gateway they
# carry x-fleet-seat on the line immediately after x-lane, so the gateway knows which seat
# is in use. The seat is resolved ONCE in the shared lib (scripts/lib/fleet-task-header.js
# --seat; the dispatch-board-publish.js ownSeatNames order — AUTOPILOT_REQUESTER_MEMBER,
# FLEET_ADDRESS, FLEET_SEAT, else the session identity) — never re-implemented per rail.
#
# Three questions per rail:
#   (1) listed local endpoint + a resolvable seat -> x-fleet-seat present, immediately
#       after the x-lane line (exact order asserted);
#   (2) no seat identity anywhere (every seat env var cleared, no session identity) ->
#       x-lane exactly as before, NO x-fleet-seat — the header is byte-identical to the
#       pre-change form;
#   (3) external (unlisted/cloud) endpoint -> no x-lane and no x-fleet-seat at all.
# Negative control (evidence-discipline §58): a copy of each rail with the new seat-line
# append removed — the (1) "carries the seat line" question must go red (the seat line is
# gone from the child/request; the lane append and the dispatch itself keep working).
#
# Sandbox: fake claude stubs (record the child's own ANTHROPIC_CUSTOM_HEADERS verbatim —
# that block IS the header block the gateway receives, the rails hand it to the CLI byte
# for byte), fake fleet, a loopback-only stub model server for the readback rail (records
# the raw wire header order). No real settings, no external network. The hetero cases run
# through the sealed exam sandbox (a listed local endpoint forces it) via the
# sealed-fixture fake bwrap, the same shape as local-lane-same-identity.test.sh. The seat
# env is consumed by the RAIL process (the seat line is built there), so the seat env is
# passed to the rail invocation, not the child.
. "$(dirname "$0")/lib/sealed-fixture.sh"
. "$(dirname "$0")/lib/dispatch-hetero-prelude.sh"

export FLEET_BIN="$TEST_TMP/bin/fleet"
export AUTOPILOT_FLEET_BIN="$TEST_TMP/bin/fleet"
mkdir -p "$TEST_TMP/bin"
# whoami answers with the courier the ctl-host check needs but carries NO seat identity:
# the seat cases drive the seat through FLEET_SEAT (or its absence), never through the
# host's real fleet.
cat > "$TEST_TMP/bin/fleet" <<'EOF'
#!/bin/sh
[ "$1" = whoami ] && { printf '%s\n' '{"courier":"fixture-courier"}'; exit 0; }
exit 1
EOF
chmod +x "$TEST_TMP/bin/fleet"
sealed_fixture_install "$TEST_TMP/bin"

# Fake HOME + empty config: no host endpoint, credential, seat or gateway-allowlist leaks in.
# The empty config also pins the fleet-gateway allowlist to empty (no X-Fleet-Task line), so
# the asserted header blocks are exactly the x-lane (+ x-fleet-seat) lines the rails append.
export HOME="$TEST_TMP/home"
mkdir -p "$HOME/.autopilot"
export AUTOPILOT_CONFIG_FILE="$HOME/.autopilot/config.json"
printf '{}\n' > "$AUTOPILOT_CONFIG_FILE"
unset AUTOPILOT_LANE FLEET_SEAT AUTOPILOT_REQUESTER_MEMBER CLAUDE_CODE_SESSION_ID \
  ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN ANTHROPIC_API_KEY ANTHROPIC_CUSTOM_HEADERS \
  CLAUDE_CODE_OAUTH_TOKEN 2>/dev/null || true
while IFS= read -r _v; do unset "$_v"; done < <(compgen -e | sed -n '/^AUTOPILOT_ENDPOINT_/p')
unset _v

# One listed no_token local endpoint for the local cases; one unlisted (cloud) endpoint for
# the external cases. Port 9 refuses instantly — nothing here makes a real connection (the
# cc-shim child is a stub; the readback model call goes to the stub server below).
export AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_URL="http://127.0.0.1:9"
export AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TOKEN=""
export AUTOPILOT_ENDPOINT_OPENROUTER_URL="http://127.0.0.1:9"
export AUTOPILOT_ENDPOINT_OPENROUTER_TOKEN="fixture-cloud-key"
export AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off
export DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 AUTOPILOT_CONTEXT_WINDOW_GATE=off
export AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens"; mkdir -p "$AUTOPILOT_GATEWAY_TOKEN_DIR"
export AUTOPILOT_ORPHAN_STATE_DIR="$TEST_TMP/orphans"; mkdir -p "$AUTOPILOT_ORPHAN_STATE_DIR"; chmod 700 "$AUTOPILOT_ORPHAN_STATE_DIR"
export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/ticket-locks"; mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"; chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"

PROMPT="$TEST_TMP/prompt.txt"
printf 'Write a one-line note.\n' > "$PROMPT"
DIFF="$TEST_TMP/diff.txt"
printf 'diff --git a/x b/x\n+fixture\n' > "$DIFF"
mkdir -p "$TEST_TMP/scratch" "$TEST_TMP/tmp"

# ── the fake claude stubs for the three cc-shim rails ───────────────────────────────────────
# Each records the child's own ANTHROPIC_CUSTOM_HEADERS verbatim between probe markers — that
# block IS the header the gateway receives (the rails hand it to the CLI byte for byte). An
# unset value records an empty block. The seat value is never printed by the rail or the
# stub: it only lands in the probe file the suite reads. The rail's own child env keeps
# SEAT_HEADER_PROBE (it is not on any -u scrub list).
PROBE_STUB_BODY='
{
  printf "probe-begin\n"
  printf "%s\n" "${ANTHROPIC_CUSTOM_HEADERS-}"
  printf "probe-end\n"
} > "${SEAT_HEADER_PROBE:?seat-header probe needs SEAT_HEADER_PROBE}"
'
# dispatch-hetero: the sealed worker is env -i'd, so the probe rides the rail-owned
# AUTOPILOT_EVIDENCE_NOTES channel instead of a suite env var. The rail re-points that
# variable to its own evidence-pack path before the worker starts (the caller-set path is
# never written for a sealed worker — the path is rail-owned, allowlist doc), and bakes the
# notes into the wrapper commit's message (the channel hetero-bwrap-evidence-notes.test.sh
# pins: notes in the commit body, absent from the committed tree and the worktree). The
# suite therefore reads the probe block from that commit body (het_commit_body below).
# The sealed exam gitdir is read-only in the seal, so the stub leaves its edit uncommitted
# for the rail's host-side wrapper commit (the same cooperative shape as that suite's stub:
# file edit, no git in the worker).
__sf_reap_q="$(printf '%q' "$TEST_TMP/bin/sealed-fixture-reap-own-bridge")"
__sf_log_q="$(printf '%q' "$TEST_TMP/bin/.sealed-fixture-bridge-pids")"
cat > "$TEST_TMP/bin/claude" <<STUB_HEADER
#!/usr/bin/env bash
__sf_reap=$__sf_reap_q
__sf_log=$__sf_log_q
trap '"\$__sf_reap" "\$__sf_log"' EXIT
STUB_HEADER
cat >> "$TEST_TMP/bin/claude" <<'STUB'
cat >/dev/null
printf 'seat header probe note\n' > seat-header-probe.txt
{
  printf 'probe-begin\n'
  printf '%s\n' "${ANTHROPIC_CUSTOM_HEADERS-}"
  printf 'probe-end\n'
} >> "${AUTOPILOT_EVIDENCE_NOTES:?seat-header probe needs AUTOPILOT_EVIDENCE_NOTES}"
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
STUB
chmod +x "$TEST_TMP/bin/claude"
cat > "$TEST_TMP/bin/review-claude" <<STUB
#!/usr/bin/env bash
$PROBE_STUB_BODY
prompt="\$(cat)"
begin="\$(printf '%s\n' "\$prompt" | sed -n 's/^\(<<<AUTOPILOT-REVIEW-[0-9a-f]\{32\}>>>\)\$/\1/p' | sed -n '1p')"
end="\$(printf '%s\n' "\$prompt" | sed -n 's/^\(<<<AUTOPILOT-END-[0-9a-f]\{32\}>>>\)\$/\1/p' | sed -n '1p')"
printf '%s\nVERDICT: SHIP-AS-IS\nFINDINGS: none\nNO-FINDING-PROOF: checked=fixture diff and acceptance criteria; evidence=fixture reaches runner; conclusion=local dispatch works\n%s\n' "\$begin" "\$end"
STUB
chmod +x "$TEST_TMP/bin/review-claude"
cat > "$TEST_TMP/bin/author-claude" <<STUB
#!/usr/bin/env bash
$PROBE_STUB_BODY
prompt="\$(cat || true)"
begin="\$(printf '%s\n' "\$prompt" | sed -n 's/^\(<<<AUTOPILOT-AUTHOR-[0-9a-f]\{32\}>>>.*\)\$/\1/p' | sed -n '1p')"
end="\$(printf '%s\n' "\$prompt" | sed -n 's/^\(<<<AUTOPILOT-END-[0-9a-f]\{32\}>>>.*\)\$/\1/p' | sed -n '1p')"
[ -n "\$begin" ] && [ -n "\$end" ] || exit 1
printf '%s\n%s\n%s\n' "\$begin" "OK authored" "\$end"
STUB
chmod +x "$TEST_TMP/bin/author-claude"

# The probe block a case recorded: the header lines between the markers (empty block -> '').
probe_block() { # $1 = probe file
  sed -n '/^probe-begin$/,/^probe-end$/p' "$1" 2>/dev/null | sed '1d;$d'
}
# The hetero probe channel: the rail bakes the worker's notes (where the stub appends the
# probe block) into the wrapper commit's message, so the suite reads the block from the
# latest commit on the dispatched branch of the sandbox repo.
het_commit_body() { # $1 = branch
  git -C "$SBX" log -1 --format=%B "$1" 2>/dev/null
}
HET_WTS="$TEST_TMP/het-wts"; mkdir -p "$HET_WTS"

# ── the four entry points, three questions each ─────────────────────────────────────────────

# ── 1. dispatch-hetero.sh (listed local endpoint forces the sealed exam sandbox) ────────────
# run_het <branch> <notes-file> <seat env assignments...> -- [extra rail args]
run_het() {
  local branch="$1" notes="$2"; shift 2
  local -a enva=()
  while [ "${1:-}" != "--" ]; do enva+=("$1"); shift; done
  shift
  (cd "$SBX" && env "${enva[@]+"${enva[@]}"}" \
    PATH="$TEST_TMP/bin:$PATH" \
    AUTOPILOT_LANE=fixture-lane \
    AUTOPILOT_EVIDENCE_NOTES="$notes" \
    timeout 300 "$REAL_SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output \
    --context-window off --runner local --allow-parallel \
    --pin-reason "test fixture" --model qwen4-a3b --endpoint qwen4_35b_local \
    --worktree-parent "$HET_WTS" --branch "$branch" --prompt-file "$PROMPT" \
    "$@" > "$TEST_TMP/${branch//\//-}.out" 2> "$TEST_TMP/${branch//\//-}.err")
}
# (1a) listed local endpoint + a resolvable seat (address form ns/courier/member — a
# single-segment account name is NOT a seat anymore): x-fleet-seat right after x-lane.
run_het feat/seat-h1 "$TEST_TMP/h1-notes" -u FLEET_ADDRESS FLEET_SEAT=fixture-ns/fixture-courier/seat-fixture --
assert_eq "$?" "0" "hetero local dispatch (seat known) succeeds"
assert_eq "$(probe_block <(het_commit_body feat/seat-h1))" $'x-lane: fixture-lane\nx-fleet-seat: seat-fixture' \
  "hetero local: x-fleet-seat rides immediately after x-lane"
assert_not_contains "$(cat "$TEST_TMP/feat-seat-h1.err")" 'no fleet seat resolved' \
  "hetero local: a resolved seat warns nothing"
# (1b) no seat identity anywhere: x-lane exactly as before, no seat line (byte-identical);
# the rail's stderr carries the unknown-seat warning naming the entry point.
run_het feat/seat-h2 "$TEST_TMP/h2-notes" -u FLEET_ADDRESS -u FLEET_SEAT -u CLAUDE_CODE_SESSION_ID --
assert_eq "$?" "0" "hetero local dispatch (seat unknown) succeeds"
assert_eq "$(probe_block <(het_commit_body feat/seat-h2))" 'x-lane: fixture-lane' \
  "hetero local: unknown seat sends x-lane only, header byte-identical to before"
assert_contains "$(cat "$TEST_TMP/feat-seat-h2.err")" 'dispatch-hetero: no fleet seat resolved; x-fleet-seat not sent' \
  "hetero local: unknown seat warns on the rail's stderr with the entry name"
# (1c) external (unlisted) endpoint: no x-lane and no x-fleet-seat. Explicit cc-shim (the
# local shorthand refuses an unlisted endpoint); a seat IS resolvable here, which is exactly
# the contrast: the endpoint, not the seat, decides.
run_het feat/seat-h3 "$TEST_TMP/h3-notes" -u FLEET_ADDRESS FLEET_SEAT=fixture-ns/fixture-courier/seat-fixture \
  -- --runner cc-shim --endpoint openrouter --model claude-sonnet-4
assert_eq "$?" "0" "hetero cloud dispatch succeeds"
assert_eq "$(probe_block <(het_commit_body feat/seat-h3))" "" \
  "hetero external: neither x-lane nor x-fleet-seat reaches the child"

# ── 2. dispatch-review.sh ─────────────────────────────────────────────────────────────────────
# run_review <tag> <seat env assignments...> -- [extra rail args]
run_review() {
  local tag="$1"; shift
  local -a enva=()
  while [ "${1:-}" != "--" ]; do enva+=("$1"); shift; done
  shift
  (cd "$TEST_TMP/scratch" && env "${enva[@]+"${enva[@]}"}" \
    PATH="$TEST_TMP/bin:$PATH" \
    AUTOPILOT_LANE=fixture-lane \
    SEAT_HEADER_PROBE="$TEST_TMP/$tag-probe" \
    bash "$REPO_ROOT/scripts/dispatch-review.sh" --runner cc-shim --endpoint qwen4_35b_local \
    --model qwen4-a3b --diff-file "$DIFF" --timeout 90s --bin "$TEST_TMP/bin/review-claude" \
    "$@" > "$TEST_TMP/$tag.out" 2> "$TEST_TMP/$tag.err")
}
# (2a) listed local endpoint + a resolvable seat (address form).
run_review r1 -u FLEET_ADDRESS FLEET_SEAT=fixture-ns/fixture-courier/seat-fixture --
assert_eq "$?" "0" "review local dispatch (seat known) succeeds"
assert_eq "$(probe_block "$TEST_TMP/r1-probe")" $'x-lane: fixture-lane\nx-fleet-seat: seat-fixture' \
  "review local: x-fleet-seat rides immediately after x-lane"
assert_not_contains "$(cat "$TEST_TMP/r1.err")" 'no fleet seat resolved' \
  "review local: a resolved seat warns nothing"
# (2b) no seat identity anywhere.
run_review r2 -u FLEET_ADDRESS -u FLEET_SEAT -u CLAUDE_CODE_SESSION_ID --
assert_eq "$?" "0" "review local dispatch (seat unknown) succeeds"
assert_eq "$(probe_block "$TEST_TMP/r2-probe")" 'x-lane: fixture-lane' \
  "review local: unknown seat sends x-lane only, header byte-identical to before"
assert_contains "$(cat "$TEST_TMP/r2.err")" 'dispatch-review: no fleet seat resolved; x-fleet-seat not sent' \
  "review local: unknown seat warns on the rail's stderr with the entry name"
# (2c) external (unlisted) endpoint.
run_review r3 -u FLEET_ADDRESS FLEET_SEAT=fixture-ns/fixture-courier/seat-fixture -- --endpoint openrouter --model claude-sonnet-4
assert_eq "$?" "0" "review cloud dispatch succeeds"
assert_eq "$(probe_block "$TEST_TMP/r3-probe")" "" \
  "review external: neither x-lane nor x-fleet-seat reaches the child"

# ── 3. dispatch-author.sh ─────────────────────────────────────────────────────────────────────
# run_author <tag> <seat env assignments...> -- [extra rail args]
run_author() {
  local tag="$1"; shift
  local -a enva=()
  while [ "${1:-}" != "--" ]; do enva+=("$1"); shift; done
  shift
  (cd "$TEST_TMP/scratch" && env "${enva[@]+"${enva[@]}"}" \
    PATH="$TEST_TMP/bin:$PATH" \
    AUTOPILOT_LANE=fixture-lane \
    SEAT_HEADER_PROBE="$TEST_TMP/$tag-probe" \
    timeout 90 "$REPO_ROOT/scripts/dispatch-author.sh" --runner cc-shim --endpoint qwen4_35b_local \
    --model qwen4-a3b --prompt-file "$PROMPT" --bin "$TEST_TMP/bin/author-claude" --timeout 30s \
    "$@" > "$TEST_TMP/$tag.out" 2> "$TEST_TMP/$tag.err")
}
# (3a) listed local endpoint + a resolvable seat (address form).
run_author a1 -u FLEET_ADDRESS FLEET_SEAT=fixture-ns/fixture-courier/seat-fixture --
assert_eq "$?" "0" "author local dispatch (seat known) succeeds"
assert_eq "$(probe_block "$TEST_TMP/a1-probe")" $'x-lane: fixture-lane\nx-fleet-seat: seat-fixture' \
  "author local: x-fleet-seat rides immediately after x-lane"
assert_not_contains "$(cat "$TEST_TMP/a1.err")" 'no fleet seat resolved' \
  "author local: a resolved seat warns nothing"
# (3b) no seat identity anywhere.
run_author a2 -u FLEET_ADDRESS -u FLEET_SEAT -u CLAUDE_CODE_SESSION_ID --
assert_eq "$?" "0" "author local dispatch (seat unknown) succeeds"
assert_eq "$(probe_block "$TEST_TMP/a2-probe")" 'x-lane: fixture-lane' \
  "author local: unknown seat sends x-lane only, header byte-identical to before"
assert_contains "$(cat "$TEST_TMP/a2.err")" 'dispatch-author: no fleet seat resolved; x-fleet-seat not sent' \
  "author local: unknown seat warns on the rail's stderr with the entry name"
# (3c) external (unlisted) endpoint.
run_author a3 -u FLEET_ADDRESS FLEET_SEAT=fixture-ns/fixture-courier/seat-fixture -- --endpoint openrouter --model claude-sonnet-4
assert_eq "$?" "0" "author cloud dispatch succeeds"
assert_eq "$(probe_block "$TEST_TMP/a3-probe")" "" \
  "author external: neither x-lane nor x-fleet-seat reaches the child"

# ── 4. dispatch-readback.sh (the model call goes to a loopback stub that records the wire) ────
RB_TASK="01M9RBGATX0000000000000000"
RB_REPO="$TEST_TMP/rb-repo"; mkdir -p "$RB_REPO"
printf 'fixture repo\n' > "$RB_REPO/readme.txt"
RB_BIN="$TEST_TMP/rb-bin"; mkdir -p "$RB_BIN"
cat > "$RB_BIN/fleet" <<'EOF'
#!/usr/bin/env bash
case "$1 $2" in
  "task show") echo '{"task_id":"01M9RBGATX0000000000000000","title":"stub card","state":"waiting"}' ;;
  "task done-when") echo '1. [x] rail ships  check=judgment  evidence=-' ;;
  *) exit 1 ;;
esac
EOF
chmod +x "$RB_BIN/fleet"
RB_PORT_FILE="$TEST_TMP/rb-port"
RB_REQ_FILE="$TEST_TMP/rb-requests.jsonl"
: > "$RB_REQ_FILE"
# The stub model server records the RAW header order (req.rawHeaders: name/value pairs in
# wire order) so the suite can assert x-fleet-seat sits on the header line after x-lane, and
# always answers one valid verdict so the rail reaches status verdict. It serves the local
# cases AND the readback negative control below, so it stays up until the end.
node - "$RB_REQ_FILE" "$RB_PORT_FILE" <<'NODE' &
const fs = require('fs'), http = require('http');
const [reqFile, portFile] = process.argv.slice(2);
const verdict = {
  schema: 'readback-verdict/1', task: '01M9RBGATX0000000000000000', status: 'verdict', turns: 1,
  commands_run: [], rejected_requests: [],
  criteria: [{ n: 1, text: 'rail ships', reading: '1. [x] rail ships  check=judgment  evidence=-',
    matches: true, missing_step: null, recommend: { action: 'deliverable', waiting_on: null } }],
  summary: { deliverable: 1, send_back: 0, keep_waiting: 0, named_waits: [] },
};
const srv = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    fs.appendFileSync(reqFile, JSON.stringify({ raw: req.rawHeaders }) + '\n');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'stub', type: 'message', role: 'assistant', model: 'qwen4-a3b',
      content: [{ type: 'text', text: JSON.stringify(verdict) }], stop_reason: 'end_turn' }));
  });
});
srv.listen(0, '127.0.0.1', () => fs.writeFileSync(portFile, String(srv.address().port)));
NODE
RB_PID=$!
for _i in 1 2 3 4 5 6 7 8 9 10 20 30 40; do [ -s "$RB_PORT_FILE" ] && break; sleep 0.05; done
RB_URL="http://127.0.0.1:$(cat "$RB_PORT_FILE" 2>/dev/null)"
case "$RB_URL" in http://127.0.0.1:[0-9]*) ;; *) fail "readback stub server did not start"; kill "$RB_PID" 2>/dev/null; finalize_test ;; esac

# The rail runs from a copied scripts/ tree whose resolve-endpoint.sh is stubbed (the
# readback-endpoint.test.sh seam): endpoint metadata is fixture, everything under test
# (dispatch-readback.sh, lib/readback-loop.js, lib/fleet-task-header.js) is the real code.
RB_TREE="$TEST_TMP/rb-tree/scripts"
mkdir -p "$TEST_TMP/rb-tree"
cp -a "$REPO_ROOT/scripts/." "$RB_TREE"
write_rb_resolver() { # $1 = scripts tree
  cat > "$1/resolve-endpoint.sh" <<EOF
#!/usr/bin/env bash
printf '{"name":"qwen4_35b_local","base_url":"'$RB_URL'","token_env":"AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TOKEN","token_present":true,"token_source":"env","url_safe":true,"transport_security":"loopback","ready":true,"missing":[],"source":"seat-header-test"}\n'
exit 0
EOF
  chmod +x "$1/resolve-endpoint.sh"
}
write_rb_resolver "$RB_TREE"
# run_readback <tag> <env assignments...> -- [extra rail args]; runs from $RB_TREE
run_readback() {
  local tag="$1"; shift
  local -a enva=()
  while [ "${1:-}" != "--" ]; do enva+=("$1"); shift; done
  shift
  env -i \
    PATH="$RB_BIN:$PATH" \
    HOME="$HOME" \
    TMPDIR="$TEST_TMP/tmp" \
    AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TOKEN=fixture-rb-token \
    "${enva[@]+"${enva[@]}"}" \
    bash "$RB_TREE/dispatch-readback.sh" --task "$RB_TASK" --repo-root "$RB_REPO" \
    --engine qwen4-a3b --max-turns 2 --timeout 30 "$@" \
    > "$TEST_TMP/$tag.out" 2> "$TEST_TMP/$tag.err"
}
# The seat value on the wire line immediately after x-lane ('' when x-lane or a seat line is
# absent): rawHeaders is [name, value, name, value, ...] in wire order, so the name two slots
# after x-lane's value is the next header line.
rb_seat_after_lane() { # $1 = raw-header JSON line
  printf '%s' "$1" | node -e '
let s = "";
process.stdin.on("data", (d) => (s += d)).on("end", () => {
  let r = []; try { r = JSON.parse(s).raw || []; } catch { }
  const i = r.indexOf("x-lane");
  if (i === -1) { process.stdout.write(""); return; }
  if (i + 2 < r.length && r[i + 2] === "x-fleet-seat") process.stdout.write(r[i + 3]);
});'
}
rb_lane_value() { # $1 = raw-header JSON line
  printf '%s' "$1" | node -e '
let s = "";
process.stdin.on("data", (d) => (s += d)).on("end", () => {
  let r = []; try { r = JSON.parse(s).raw || []; } catch { }
  const i = r.indexOf("x-lane");
  if (i !== -1 && i + 1 < r.length) process.stdout.write(r[i + 1]);
});'
}
# (4a) local endpoint + a resolvable seat (address form): the seat line rides the wire right
# after x-lane.
: > "$RB_REQ_FILE"
run_readback rb1 AUTOPILOT_LANE=rb-lane FLEET_SEAT=rb-ns/rb-courier/rb-seat-fixture --
assert_eq "$?" "0" "readback local run (seat known) reaches a verdict"
assert_contains "$(cat "$TEST_TMP/rb1.out")" '"status":"verdict"' "readback local (seat known) verdict status"
assert_eq "$(rb_seat_after_lane "$(tail -n 1 "$RB_REQ_FILE")")" "rb-seat-fixture" \
  "readback local: x-fleet-seat rides the wire immediately after x-lane"
assert_not_contains "$(cat "$TEST_TMP/rb1.err")" 'no fleet seat resolved' \
  "readback local: a resolved seat warns nothing"
# (4b) no seat identity anywhere (env -i clears the rest; the fleet stub's whoami carries no
# member): x-lane (the rail's own 'autopilot' fallback) exactly as before, no seat line; the
# unknown-seat warning names the entry point on the rail's stderr.
: > "$RB_REQ_FILE"
run_readback rb2 --
assert_eq "$?" "0" "readback local run (seat unknown) reaches a verdict"
assert_eq "$(rb_seat_after_lane "$(tail -n 1 "$RB_REQ_FILE")")" "" \
  "readback local: unknown seat sends x-lane only, request byte-identical to before"
assert_eq "$(rb_lane_value "$(tail -n 1 "$RB_REQ_FILE")")" "autopilot" \
  "readback local: the rail's own x-lane fallback is unchanged"
assert_contains "$(cat "$TEST_TMP/rb2.err")" 'dispatch-readback: no fleet seat resolved; x-fleet-seat not sent' \
  "readback local: unknown seat warns on the rail's stderr with the entry name"
# (4c) external (cloud) checker: refused before any model call — no x-lane, no seat line.
: > "$RB_REQ_FILE"
run_readback rb3 -- --cloud-checker
assert_eq "$?" "2" "readback external checker is refused (rc 2)"
assert_contains "$(cat "$TEST_TMP/rb3.out")" '"status":"precondition_failed"' "readback external: precondition_failed status"
assert_eq "$(wc -l < "$RB_REQ_FILE" | tr -d ' ')" "0" "readback external: the model is never called"

# ── negative control: drop the new seat-line append, the "carries" question goes red ─────────
# A copy of each rail with ONLY the seat append removed (the lane append stays): the (1)
# local+seat case above asserts the seat line is present, so against these copies that
# assertion must fail. The copies also prove the dispatch itself still completes.
MUT_HET="$TEST_TMP/mut-het"
mkdir -p "$MUT_HET"
cp -a "$REPO_ROOT/scripts" "$MUT_HET/scripts"
for d in src references hooks docs; do ln -s "$REPO_ROOT/$d" "$MUT_HET/$d"; done
python3 - "$MUT_HET/scripts/dispatch-hetero.sh" <<'PY'
from pathlib import Path
import sys
p = Path(sys.argv[1]); s = p.read_text()
old = """      if [ -n "$_local_lane_seat" ]; then
        FLEET_TASK_HEADER="${FLEET_TASK_HEADER}"$'\\n'"$_local_lane_seat"
      fi
"""
assert old in s, 'hetero seat append anchor missing'
p.write_text(s.replace(old, '      : # negative control: x-fleet-seat append removed\n', 1))
PY
bash -n "$MUT_HET/scripts/dispatch-hetero.sh" || fail 'hetero mutant syntax'
(cd "$SBX" && env -u FLEET_ADDRESS FLEET_SEAT=fixture-ns/fixture-courier/seat-fixture \
  PATH="$TEST_TMP/bin:$PATH" \
  AUTOPILOT_LANE=fixture-lane \
  AUTOPILOT_EVIDENCE_NOTES="$TEST_TMP/mh1-notes" \
  timeout 300 "$MUT_HET/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output \
  --context-window off --runner local --allow-parallel \
  --pin-reason "test fixture" --model qwen4-a3b --endpoint qwen4_35b_local \
  --worktree-parent "$HET_WTS" --branch feat/seat-mh1 --prompt-file "$PROMPT" \
  > "$TEST_TMP/mh1.out" 2> "$TEST_TMP/mh1.err")
assert_eq "$?" "0" "hetero mutant still dispatches"
assert_eq "$(probe_block <(het_commit_body feat/seat-mh1))" 'x-lane: fixture-lane' \
  'negative control: hetero (1a) "carries the seat line" goes red (seat line gone, x-lane kept)'

MUT_REV="$TEST_TMP/mut-rev"
mkdir -p "$MUT_REV"
cp -a "$REPO_ROOT/scripts" "$MUT_REV/scripts"
for d in src references hooks docs; do ln -s "$REPO_ROOT/$d" "$MUT_REV/$d"; done
python3 - "$MUT_REV/scripts/dispatch-review.sh" <<'PY'
from pathlib import Path
import sys
p = Path(sys.argv[1]); s = p.read_text()
old = """    _review_lane_seat="$(node "$_REVIEW_SELF_DIR/lib/fleet-task-header.js" --rail dispatch-review --seat)"
    if [ -n "$_review_lane_seat" ]; then
      _FT_HEADER="${_FT_HEADER}"$'\\n'"$_review_lane_seat"
    fi
    unset _review_lane_seat
"""
assert old in s, 'review seat append anchor missing'
p.write_text(s.replace(old, '    : # negative control: x-fleet-seat append removed\n', 1))
PY
bash -n "$MUT_REV/scripts/dispatch-review.sh" || fail 'review mutant syntax'
(cd "$TEST_TMP/scratch" && env -u FLEET_ADDRESS FLEET_SEAT=fixture-ns/fixture-courier/seat-fixture \
  PATH="$TEST_TMP/bin:$PATH" \
  AUTOPILOT_LANE=fixture-lane \
  SEAT_HEADER_PROBE="$TEST_TMP/mr1-probe" \
  bash "$MUT_REV/scripts/dispatch-review.sh" --runner cc-shim --endpoint qwen4_35b_local \
  --model qwen4-a3b --diff-file "$DIFF" --timeout 90s --bin "$TEST_TMP/bin/review-claude" \
  > "$TEST_TMP/mr1.out" 2> "$TEST_TMP/mr1.err")
assert_eq "$?" "0" "review mutant still reviews"
assert_eq "$(probe_block "$TEST_TMP/mr1-probe")" 'x-lane: fixture-lane' \
  'negative control: review (2a) "carries the seat line" goes red (seat line gone, x-lane kept)'

MUT_AUTH="$TEST_TMP/mut-auth"
mkdir -p "$MUT_AUTH"
cp -a "$REPO_ROOT/scripts" "$MUT_AUTH/scripts"
for d in src references hooks docs; do ln -s "$REPO_ROOT/$d" "$MUT_AUTH/$d"; done
python3 - "$MUT_AUTH/scripts/dispatch-author.sh" <<'PY'
from pathlib import Path
import sys
p = Path(sys.argv[1]); s = p.read_text()
old = """  if [ -n "${LOCAL_LANE:-}" ]; then
    _author_lane_seat="$(node "$_AUTHOR_SELF_DIR/lib/fleet-task-header.js" --rail dispatch-author --seat)"
    if [ -n "$_author_lane_seat" ]; then
      _FT_HEADER="${_FT_HEADER}"$'\\n'"$_author_lane_seat"
    fi
    unset _author_lane_seat
  fi
"""
assert old in s, 'author seat append anchor missing'
p.write_text(s.replace(old, '  : # negative control: x-fleet-seat append removed\n', 1))
PY
bash -n "$MUT_AUTH/scripts/dispatch-author.sh" || fail 'author mutant syntax'
(cd "$TEST_TMP/scratch" && env -u FLEET_ADDRESS FLEET_SEAT=fixture-ns/fixture-courier/seat-fixture \
  PATH="$TEST_TMP/bin:$PATH" \
  AUTOPILOT_LANE=fixture-lane \
  SEAT_HEADER_PROBE="$TEST_TMP/ma1-probe" \
  timeout 90 "$MUT_AUTH/scripts/dispatch-author.sh" --runner cc-shim --endpoint qwen4_35b_local \
  --model qwen4-a3b --prompt-file "$PROMPT" --bin "$TEST_TMP/bin/author-claude" --timeout 30s \
  > "$TEST_TMP/ma1.out" 2> "$TEST_TMP/ma1.err")
assert_eq "$?" "0" "author mutant still authors"
assert_eq "$(probe_block "$TEST_TMP/ma1-probe")" 'x-lane: fixture-lane' \
  'negative control: author (3a) "carries the seat line" goes red (seat line gone, x-lane kept)'

# dispatch-readback: mutate the loop lib's header line in a second copy (same rail, same
# stub server — the mutated request must reach the wire with x-lane but no seat line).
MUT_RB="$TEST_TMP/mut-rb/scripts"
mkdir -p "$TEST_TMP/mut-rb"
cp -a "$REPO_ROOT/scripts/." "$MUT_RB"
write_rb_resolver "$MUT_RB"
python3 - "$MUT_RB/lib/readback-loop.js" <<'PY'
from pathlib import Path
import sys
p = Path(sys.argv[1]); s = p.read_text()
old = """    const seat = parseSeatLine(seatLine);
    if (seat) headers['x-fleet-seat'] = seat;
"""
assert old in s, 'readback seat line anchor missing'
p.write_text(s.replace(old, '    // negative control: x-fleet-seat line removed\n', 1))
PY
node --check "$MUT_RB/lib/readback-loop.js" || fail 'readback mutant syntax'
: > "$RB_REQ_FILE"
env -i \
  PATH="$RB_BIN:$PATH" \
  HOME="$HOME" \
  TMPDIR="$TEST_TMP/tmp" \
  AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TOKEN=fixture-rb-token \
  AUTOPILOT_LANE=rb-lane FLEET_SEAT=rb-ns/rb-courier/rb-seat-fixture \
  bash "$MUT_RB/dispatch-readback.sh" --task "$RB_TASK" --repo-root "$RB_REPO" \
  --engine qwen4-a3b --max-turns 2 --timeout 30 \
  > "$TEST_TMP/mrb1.out" 2> "$TEST_TMP/mrb1.err"
assert_eq "$?" "0" "readback mutant still reaches a verdict"
assert_eq "$(rb_seat_after_lane "$(tail -n 1 "$RB_REQ_FILE")")" "" \
  'negative control: readback (4a) "carries the seat line" goes red (seat line gone, x-lane kept)'
assert_eq "$(rb_lane_value "$(tail -n 1 "$RB_REQ_FILE")")" "rb-lane" \
  "readback mutant: x-lane itself is untouched by the control"
kill "$RB_PID" 2>/dev/null || true
wait "$RB_PID" 2>/dev/null || true

# ── the shared lib itself (the one definition every rail above called) ───────────────────────
LIB_JS="$REPO_ROOT/scripts/lib/fleet-task-header.js"
# Pin stateBase (scripts/lib/fleet-hub-breaker.js) to a suite-owned dir so the
# unknown-seat record line lands where the asserts below can read it — no new directory
# structure, one FILE in the existing state dir.
export AUTOPILOT_LIVE_DIR="$TEST_TMP/live-state"
mkdir -p "$AUTOPILOT_LIVE_DIR"
SEAT_UNRESOLVED_LOG="$AUTOPILOT_LIVE_DIR/fleet-seat-unresolved.log"
: > "$SEAT_UNRESOLVED_LOG"
assert_eq "$(env -u FLEET_ADDRESS -u FLEET_SEAT -u CLAUDE_CODE_SESSION_ID -u AUTOPILOT_REQUESTER_MEMBER node "$LIB_JS" --seat)" \
  '' "lib --seat: no seat identity anywhere prints nothing"
assert_eq "$(env -u FLEET_ADDRESS -u AUTOPILOT_REQUESTER_MEMBER FLEET_SEAT=unit-ns/unit-courier/unit-seat node "$LIB_JS" --seat)" \
  'x-fleet-seat: unit-seat' "lib --seat: an address-form FLEET_SEAT resolves the line"
assert_eq "$(env -u FLEET_ADDRESS AUTOPILOT_REQUESTER_MEMBER=ns/courier/member@cluster node "$LIB_JS" --seat)" \
  'x-fleet-seat: member' "lib --seat: AUTOPILOT_REQUESTER_MEMBER wins, @ and / stripped"
assert_eq "$(env -u FLEET_SEAT FLEET_ADDRESS=ns/courier/member@cluster node "$LIB_JS" --seat)" \
  'x-fleet-seat: member' "lib --seat: FLEET_ADDRESS outranks FLEET_SEAT"
assert_eq "$(env -u FLEET_ADDRESS -u FLEET_SEAT -u CLAUDE_CODE_SESSION_ID FLEET_SEAT= node "$LIB_JS" --seat)" '' \
  "lib --seat: set-but-empty env vars fall through (no session id -> nothing)"
assert_eq "$(env -u FLEET_ADDRESS FLEET_SEAT=fleet-cli node "$LIB_JS" --seat)" '' \
  "lib --seat: fleet-cli (the CLI's own whoami member) is never a seat"
assert_eq "$(env -u FLEET_ADDRESS FLEET_SEAT='bad seat!' node "$LIB_JS" --seat)" '' \
  "lib --seat: a name with characters outside A-Za-z0-9._- is refused, not guessed at"
assert_eq "$(wc -l < "$SEAT_UNRESOLVED_LOG" | tr -d ' ')" "4" \
  "lib --seat: each of the four unknown-seat calls above appended exactly one record line"
# ── x-fleet-seat-no-account-fallback: a single-segment value is an account name, never a seat ──
# The env-var path now accepts only the address form (ns/courier/member — the value contains
# '/'), the same form the ownerAddress whoami path already required; a single-segment value
# (seats-twgame, ink, team) reads as absent. The --seat CLI reports the miss: one stderr line
# naming the entry point (--rail, default dispatch) and one record line (time + entry) in the
# existing state dir; stdout stays empty, exit stays 0. A resolved seat warns nothing, logs
# nothing.
assert_eq "$(env -u FLEET_ADDRESS -u AUTOPILOT_REQUESTER_MEMBER FLEET_SEAT=seats-twgame node "$LIB_JS" --rail dispatch-hetero --seat)" \
  '' "lib --seat: a single-segment account name is not a seat (no stdout)"
assert_eq "$(env -u FLEET_ADDRESS -u AUTOPILOT_REQUESTER_MEMBER FLEET_SEAT=seats-twgame node "$LIB_JS" --rail dispatch-hetero --seat 2>&1 1>/dev/null)" \
  'dispatch-hetero: no fleet seat resolved; x-fleet-seat not sent' \
  "lib --seat: the single-segment miss warns on stderr with the entry name"
assert_eq "$(env -u FLEET_ADDRESS -u AUTOPILOT_REQUESTER_MEMBER FLEET_SEAT=ink node "$LIB_JS" --seat 2>&1 1>/dev/null)" \
  'dispatch: no fleet seat resolved; x-fleet-seat not sent' \
  "lib --seat: without --rail the warning uses the default entry name (dispatch)"
assert_eq "$(wc -l < "$SEAT_UNRESOLVED_LOG" | tr -d ' ')" "7" \
  "lib --seat: each of the three single-segment misses appended exactly one record line"
assert_contains "$(tail -n 1 "$SEAT_UNRESOLVED_LOG")" 'dispatch' \
  "lib --seat: record line names the entry (dispatch for the no-rail call)"
assert_contains "$(tail -n 2 "$SEAT_UNRESOLVED_LOG" | head -n 1)" 'dispatch-hetero' \
  "lib --seat: record line names the entry (dispatch-hetero when --rail is given)"
assert_eq "$(env -u FLEET_ADDRESS -u AUTOPILOT_REQUESTER_MEMBER FLEET_SEAT=seats-twgame node "$LIB_JS" --rail dispatch-hetero --seat > /dev/null 2>&1; echo "$?")" \
  "0" "lib --seat: unknown seat still exits 0 (a bad seat never fails a dispatch)"
assert_eq "$(env -u FLEET_ADDRESS -u AUTOPILOT_REQUESTER_MEMBER FLEET_SEAT=ns/cour/seat-one node "$LIB_JS" --seat)" \
  'x-fleet-seat: seat-one' "lib --seat: the address form still resolves (ns/cour/seat-one -> seat-one)"
assert_eq "$(wc -l < "$SEAT_UNRESOLVED_LOG" | tr -d ' ')" "8" \
  "lib --seat: a resolved seat appends no record line"
assert_not_contains "$(env -u FLEET_ADDRESS -u AUTOPILOT_REQUESTER_MEMBER FLEET_SEAT=ns/cour/seat-one node "$LIB_JS" --seat 2>&1 1>/dev/null)" \
  'no fleet seat' "lib --seat: a resolved seat warns nothing"
# A rejected single-segment value is read as absent, not as a hard stop: a single-segment
# FLEET_ADDRESS (the middle source) does not mask a later address-form FLEET_SEAT.
assert_eq "$(env -u AUTOPILOT_REQUESTER_MEMBER FLEET_ADDRESS=ink FLEET_SEAT=ns/cour/seat-one node "$LIB_JS" --seat)" \
  'x-fleet-seat: seat-one' \
  "lib --seat: a single-segment value is read as absent, not a hard stop (scan continues)"
env -u FLEET_ADDRESS FLEET_SEAT=unit-ns/unit-courier/unit-seat node "$LIB_JS" --rail dispatch-hetero > /dev/null 2>&1
assert_eq "$?" "0" "lib CLI: the pre-existing --rail path still exits 0 (no regression)"

assert_real_strike_store_untouched
finalize_test
