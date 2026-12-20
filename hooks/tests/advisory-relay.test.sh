# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# RED at ae262ac9: suite missing; group-S hooks do not enqueue; advisory-relay.js absent
# RED at 344f91602: unwritable scope close: stderr names id A: 'd-1ed25cdf' not found in output; writable scope card B closed: unexpected 'd-4128b4d2' in output (hook exit 0, 104 passed, 2 failed).
# RED at 643120569: locked earlier scope: stderr has no fail-open line naming A: unexpected 'd-557c6aa8' in output; card A closed in the later writable scope: unexpected 'd-557c6aa8' in output (107 passed, 2 failed).
# advisory-relay + group-S Stop queue (ha-p2). Isolated HOME / TMPDIR / XDG_RUNTIME_DIR / AUTOPILOT_LIVE_DIR.
. "$(dirname "$0")/lib.sh"

export HOME="$HOOK_HOME"
export XDG_RUNTIME_DIR="$TEST_TMP/xdg"
mkdir -p "$XDG_RUNTIME_DIR"
chmod 700 "$XDG_RUNTIME_DIR"
LIVE_DIR="$(mktemp -d /dev/shm/ap-adv-live-XXXXXX 2>/dev/null || mktemp -d "$TEST_TMP/live-XXXXXX")"
chmod 700 "$LIVE_DIR"
export AUTOPILOT_LIVE_DIR="$LIVE_DIR"
unset AUTOPILOT_ADVISORY_RELAY
# The decide-reply path probes the fleet courier (hooks/advisory-relay.js F4 verify-before-act). A host whose real `fleet` speaks
# `fleet decision` would send every prompt below through verify and leave its cards open as "unverified" (12 FAILs on such a host,
# none on one without). This suite is the no-courier path, so name a binary that cannot exist.
export AUTOPILOT_FLEET_BIN="$TEST_TMP/no-such-fleet"

queue_path() {
  node -e '
    const path = require("path");
    const { resolveLiveDir, sanitizeSessionId } = require(process.argv[1]);
    const sid = process.argv[2];
    const q = path.join(resolveLiveDir().base, "advisory-queue", sanitizeSessionId(sid) + ".jsonl");
    process.stdout.write(q);
  ' "$REPO_ROOT/scripts/lib/live-state-dir.js" "$1"
}

queue_text_of() {
  local f="$1"
  [ -f "$f" ] || { echo ""; return; }
  node -e '
    const fs = require("fs");
    const lines = fs.readFileSync(process.argv[1], "utf8").split("\n").filter(Boolean);
    const texts = lines.map((l) => JSON.parse(l).text);
    process.stdout.write(texts.join("\n"));
  ' "$f"
}

# ── cost-tracker enqueues ────────────────────────────────────────────────────
CT_SID="adv-ct-session"
TR="$TEST_TMP/transcript.jsonl"
turn() {
  printf '{"type":"assistant","message":{"model":"claude-sonnet-5","usage":{"input_tokens":%s,"output_tokens":%s,"cache_read_input_tokens":%s,"cache_creation_input_tokens":0}}}\n' "$2" "$3" "$1"
}
ct_payload() {
  printf '{"session_id":"%s","transcript_path":"%s","hook_event_name":"Stop","cwd":"%s"}' "$1" "$TR" "$TEST_TMP"
}
export AUTOPILOT_COST_TRACKER_CACHE_READ_WARN=1000
unset AUTOPILOT_HOOK_COST_TRACKER AUTOPILOT_COST_TRACKER
{ turn 400 10 5; turn 700 10 5; } > "$TR"

# P7a advisory bridge (default): the owner's advice is NOT queued for the relay and carries no model context; it is exactly one
# row {id, kind, severity, text, at} in <live>/advisories/<sid>.jsonl, text byte-identical to the stderr copy.
SK_SID="adv-ct-sink"
run_hook cost-tracker.js "$(ct_payload "$SK_SID")"
assert_eq 0 "$__RUN_EXIT" "cost-tracker bridge: exit 0"
assert_not_contains "$__RUN_STDOUT" 'additionalContext' "cost-tracker bridge: no additionalContext"
assert_file_absent "$(queue_path "$SK_SID")" "cost-tracker bridge: nothing in advisory-queue"
SK_ROWS="$LIVE_DIR/advisories/$SK_SID.jsonl"
assert_file_exists "$SK_ROWS" "cost-tracker bridge: advisory file written"
assert_eq "1" "$(wc -l < "$SK_ROWS" | tr -d ' ')" "cost-tracker bridge: exactly one advisory row"
SK_TEXT="$(node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8").trim()); if(!r.id||r.kind!=="cost-tracker"||r.severity!=="warn"||!r.at) process.exit(3); process.stdout.write(r.text)' "$SK_ROWS")"
assert_eq "$SK_TEXT" "$(grep '^cost-tracker: session' <<<"$__RUN_STDERR")" "cost-tracker bridge: row text byte-identical to stderr"
run_hook advisory-relay.js "{\"session_id\":\"$SK_SID\",\"hook_event_name\":\"UserPromptSubmit\",\"prompt\":\"x\"}"
assert_not_contains "$__RUN_STDOUT" 'cost-tracker' "cost-tracker bridge: advisory-relay has nothing to relay"

# Everything below tests the queue + relay path, which the knob restores (AUTOPILOT_ADVISORY_BRIDGE_COST_TRACKER=inject).
export AUTOPILOT_ADVISORY_BRIDGE_COST_TRACKER=inject
run_hook cost-tracker.js "$(ct_payload "$CT_SID")"
assert_eq 0 "$__RUN_EXIT" "cost-tracker advisory exit 0"
assert_contains "$__RUN_STDERR" 'cost-tracker: session adv-ct-session has read 1,100 cache tokens' "cost-tracker stderr unchanged"
assert_not_contains "$__RUN_STDOUT" 'hookSpecificOutput' "cost-tracker stdout has no hookSpecificOutput"
assert_not_contains "$__RUN_STDOUT" 'additionalContext' "cost-tracker stdout has no additionalContext"
assert_not_contains "$__RUN_STDOUT" 'permissionDecision' "cost-tracker stdout has no permissionDecision"
CT_Q="$(queue_path "$CT_SID")"
assert_file_exists "$CT_Q" "cost-tracker wrote queue file"
QTEXT="$(queue_text_of "$CT_Q")"
# stderr write includes trailing newline; queue text is that string minus trailing newline
CT_EXPECT="${__RUN_STDERR%$'\n'}"
assert_eq "$QTEXT" "$CT_EXPECT" "cost-tracker queue text byte-identical to stderr"

# ── check-console enqueues ───────────────────────────────────────────────────
CC_REPO="$TEST_TMP/cc-repo"
mkdir -p "$CC_REPO"
(
  cd "$CC_REPO"
  git init -q
  git config user.email placeholder-id
  git config user.name t
  printf 'const a = 1;\n' > app.js
  git add app.js
  git commit -q -m init
  printf 'console.log(1);\n' > app.js
)
export AUTOPILOT_HOOK_CHECK_CONSOLE=1
CC_SID="adv-cc-session"
CC_PAYLOAD="$(printf '{"session_id":"%s","hook_event_name":"Stop"}' "$CC_SID")"
CC_OUT="$TEST_TMP/cc.out"
CC_ERR="$TEST_TMP/cc.err"
(
  cd "$CC_REPO"
  HOME="$HOOK_HOME" TMPDIR="$HOOK_TMPDIR" CLAUDE_PLUGIN_ROOT="$REPO_ROOT" \
    AUTOPILOT_LIVE_DIR="$AUTOPILOT_LIVE_DIR" XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR" \
    AUTOPILOT_HOOK_CHECK_CONSOLE=1 \
    node "$HOOKS_DIR/check-console.js" >"$CC_OUT" 2>"$CC_ERR" <<< "$CC_PAYLOAD"
)
CC_EXIT=$?
assert_eq 0 "$CC_EXIT" "check-console advisory exit 0"
assert_contains "$(cat "$CC_ERR")" 'console.log found in modified files' "check-console stderr warning"
assert_not_contains "$(cat "$CC_OUT")" 'additionalContext' "check-console no additionalContext"
assert_not_contains "$(cat "$CC_OUT")" 'permissionDecision' "check-console no permissionDecision"
CC_Q="$(queue_path "$CC_SID")"
assert_file_exists "$CC_Q" "check-console wrote queue file"
CC_QTEXT="$(queue_text_of "$CC_Q")"
CC_EXPECT="$(cat "$CC_ERR")"
CC_EXPECT="${CC_EXPECT%$'\n'}"
assert_eq "$CC_QTEXT" "$CC_EXPECT" "check-console queue text matches stderr"

# ── batch-format enqueues ────────────────────────────────────────────────────
BF_REPO="$TEST_TMP/bf-repo"
mkdir -p "$BF_REPO/node_modules/.bin"
printf '#!/bin/sh\necho "prettier-w" >&2\n' > "$BF_REPO/node_modules/.bin/prettier"
chmod +x "$BF_REPO/node_modules/.bin/prettier"
printf 'const z = 1;\n' > "$BF_REPO/keep.js"
BF_SID="adv-bf-session"
# list file name uses env session id sanitization in getSessionId()
export CLAUDE_CODE_SESSION_ID="$BF_SID"
printf '%s\n' "$BF_REPO/keep.js" > "$HOOK_TMPDIR/claude-edited-${BF_SID}.txt"
export AUTOPILOT_HOOK_BATCH_FORMAT=1
BF_PAYLOAD="$(printf '{"session_id":"%s","hook_event_name":"Stop"}' "$BF_SID")"
BF_OUT="$TEST_TMP/bf.out"
BF_ERR="$TEST_TMP/bf.err"
(
  cd "$BF_REPO"
  HOME="$HOOK_HOME" TMPDIR="$HOOK_TMPDIR" CLAUDE_PLUGIN_ROOT="$REPO_ROOT" \
    AUTOPILOT_LIVE_DIR="$AUTOPILOT_LIVE_DIR" XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR" \
    AUTOPILOT_HOOK_BATCH_FORMAT=1 CLAUDE_CODE_SESSION_ID="$BF_SID" \
    node "$HOOKS_DIR/batch-format.js" >"$BF_OUT" 2>"$BF_ERR" <<< "$BF_PAYLOAD"
)
BF_EXIT=$?
assert_eq 0 "$BF_EXIT" "batch-format advisory exit 0"
assert_contains "$(cat "$BF_ERR")" 'Prettier warnings:' "batch-format stderr"
assert_not_contains "$(cat "$BF_OUT")" 'additionalContext' "batch-format no additionalContext"
assert_not_contains "$(cat "$BF_OUT")" 'permissionDecision' "batch-format no permissionDecision"
BF_Q="$(queue_path "$BF_SID")"
assert_file_exists "$BF_Q" "batch-format wrote queue file"
BF_QTEXT="$(queue_text_of "$BF_Q")"
BF_EXPECT="$(cat "$BF_ERR")"
BF_EXPECT="${BF_EXPECT%$'\n'}"
assert_eq "$BF_QTEXT" "$BF_EXPECT" "batch-format queue text matches stderr"
unset CLAUDE_CODE_SESSION_ID AUTOPILOT_HOOK_BATCH_FORMAT AUTOPILOT_HOOK_CHECK_CONSOLE

# ── missing/empty session_id ⇒ no enqueue ────────────────────────────────────
MISS_DIR="$(dirname "$(queue_path 'should-not-exist')")"
rm -f "$MISS_DIR"/*.jsonl 2>/dev/null || true
{ turn 400 10 5; turn 700 10 5; } > "$TR"
# new cost-tracker session so watermark fires; empty session_id
printf '{"type":"assistant","message":{"model":"claude-sonnet-5","usage":{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":400,"cache_creation_input_tokens":0}}}\n' > "$TR"
printf '{"type":"assistant","message":{"model":"claude-sonnet-5","usage":{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":700,"cache_creation_input_tokens":0}}}\n' >> "$TR"
run_hook cost-tracker.js "$(printf '{"session_id":"","transcript_path":"%s","hook_event_name":"Stop","cwd":"%s"}' "$TR" "$TEST_TMP")"
assert_eq 0 "$__RUN_EXIT" "empty session_id still exit 0"
assert_contains "$__RUN_STDERR" 'cost-tracker: session' "empty session_id still warns on stderr"
assert_contains "$__RUN_STDERR" 'cost-tracker: debug missing/empty session_id; advisory not enqueued' "empty session_id writes debug line"
# sanitized empty would be 'unknown' — must not create that file either
UNK="$(queue_path 'unknown')"
# queue_path('unknown') uses sanitize of literal 'unknown', not empty. Empty skip means no file for unknown from empty sid.
assert_file_absent "$UNK" "empty session_id did not enqueue unknown.jsonl"
# also no empty-named file
assert_eq "$(find "$MISS_DIR" -name '*.jsonl' 2>/dev/null | wc -l | tr -d ' ')" "0" "no queue files after empty session_id" || true
if [ -d "$MISS_DIR" ]; then
  leftover="$(find "$MISS_DIR" -name '*.jsonl' -print)"
  assert_eq "$leftover" "" "queue dir has no jsonl after empty session_id"
fi

# ── delivery once + no double delivery ───────────────────────────────────────
DEL_SID="adv-deliver"
DEL_Q="$(queue_path "$DEL_SID")"
mkdir -p "$(dirname "$DEL_Q")"
NOW="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
printf '%s\n' "{\"ts\":\"$NOW\",\"source\":\"cost-tracker\",\"text\":\"first-line\"}" > "$DEL_Q"
printf '%s\n' "{\"ts\":\"$NOW\",\"source\":\"check-console\",\"text\":\"second-line\"}" >> "$DEL_Q"
run_hook advisory-relay.js "$(printf '{"session_id":"%s","hook_event_name":"UserPromptSubmit"}' "$DEL_SID")"
assert_eq 0 "$__RUN_EXIT" "relay delivery exit 0"
assert_contains "$__RUN_STDOUT" '"hookEventName":"UserPromptSubmit"' "relay hookEventName"
assert_contains "$__RUN_STDOUT" 'first-line' "relay first text"
assert_contains "$__RUN_STDOUT" 'second-line' "relay second text"
assert_not_contains "$__RUN_STDOUT" 'permissionDecision' "relay no permissionDecision"
node -e '
  const o = JSON.parse(process.argv[1]);
  const t = o.hookSpecificOutput.additionalContext;
  if (t !== "first-line\nsecond-line") process.exit(2);
  if (o.permissionDecision !== undefined) process.exit(3);
  if (o.hookSpecificOutput.hookEventName !== "UserPromptSubmit") process.exit(4);
' "$__RUN_STDOUT"
assert_eq $? 0 "relay stdout is merged JSON in enqueue order"
assert_file_absent "$DEL_Q" "queue deleted after drain"
run_hook advisory-relay.js "$(printf '{"session_id":"%s","hook_event_name":"UserPromptSubmit"}' "$DEL_SID")"
assert_eq 0 "$__RUN_EXIT" "second relay exit 0"
assert_eq "" "$__RUN_STDOUT" "second relay no stdout (no double delivery)"

# ── session isolation ────────────────────────────────────────────────────────
ISO_A="adv-iso-a"
ISO_B="adv-iso-b"
ISO_QA="$(queue_path "$ISO_A")"
mkdir -p "$(dirname "$ISO_QA")"
printf '%s\n' "{\"ts\":\"$NOW\",\"source\":\"cost-tracker\",\"text\":\"only-a\"}" > "$ISO_QA"
run_hook advisory-relay.js "$(printf '{"session_id":"%s"}' "$ISO_B")"
assert_eq 0 "$__RUN_EXIT" "relay other session exit 0"
assert_eq "" "$__RUN_STDOUT" "relay other session silent"
assert_file_exists "$ISO_QA" "session A queue still present"
run_hook advisory-relay.js "$(printf '{"session_id":"%s"}' "$ISO_A")"
assert_contains "$__RUN_STDOUT" 'only-a' "session A still deliverable"

# ── cap at 20 entries (via writer after 25 constructed lines + one append) ───
CAP_SID="adv-cap20"
CAP_Q="$(queue_path "$CAP_SID")"
mkdir -p "$(dirname "$CAP_Q")"
: > "$CAP_Q"
i=1
while [ "$i" -le 25 ]; do
  printf '%s\n' "{\"ts\":\"$NOW\",\"source\":\"cost-tracker\",\"text\":\"cap-entry-$i\"}" >> "$CAP_Q"
  i=$((i + 1))
done
# Drive cost-tracker advisory to append + cap (new session + threshold)
CAP_TR="$TEST_TMP/cap-transcript.jsonl"
{ turn 400 10 5; turn 700 10 5; } > "$CAP_TR"
run_hook cost-tracker.js "$(printf '{"session_id":"%s","transcript_path":"%s","hook_event_name":"Stop","cwd":"%s"}' "$CAP_SID" "$CAP_TR" "$TEST_TMP")"
assert_contains "$__RUN_STDERR" 'cost-tracker: debug dropped advisory-queue entry (cap eviction)' "cap eviction writes debug line"
# After writer cap, at most 20 lines on disk
CAP_LINES="$(grep -c . "$CAP_Q" || true)"
if [ "${CAP_LINES:-0}" -gt 20 ]; then
  fail "writer left $CAP_LINES lines (>20)"
else
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
fi
run_hook advisory-relay.js "$(printf '{"session_id":"%s"}' "$CAP_SID")"
node -e '
  const o = JSON.parse(process.argv[1]);
  const parts = String(o.hookSpecificOutput.additionalContext).split("\n");
  const set = new Set(parts);
  if (set.has("cap-entry-1") || set.has("cap-entry-6")) process.exit(2);
  if (!set.has("cap-entry-25")) process.exit(3);
' "$__RUN_STDOUT"
assert_eq $? 0 "oldest constructed entries dropped; newest 20 retained"

# ── 8 KiB size cap (writer) ──────────────────────────────────────────────────
SZ_SID="adv-8k"
SZ_Q="$(queue_path "$SZ_SID")"
mkdir -p "$(dirname "$SZ_Q")"
node -e '
  const fs = require("fs");
  const big = "B".repeat(3000);
  const now = new Date().toISOString();
  let out = "";
  for (let i = 0; i < 6; i++) {
    out += JSON.stringify({ ts: now, source: "cost-tracker", text: big + i }) + "\n";
  }
  fs.writeFileSync(process.argv[1], out);
' "$SZ_Q"
SZ_TR="$TEST_TMP/sz-transcript.jsonl"
{ turn 400 10 5; turn 700 10 5; } > "$SZ_TR"
run_hook cost-tracker.js "$(printf '{"session_id":"%s","transcript_path":"%s","hook_event_name":"Stop","cwd":"%s"}' "$SZ_SID" "$SZ_TR" "$TEST_TMP")"
SZ_BYTES="$(wc -c < "$SZ_Q" | tr -d ' ')"
if [ "$SZ_BYTES" -le 8192 ]; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail "queue file is $SZ_BYTES bytes (>8192)"
fi

# ── age cap (24h) ────────────────────────────────────────────────────────────
AGE_SID="adv-age"
AGE_Q="$(queue_path "$AGE_SID")"
mkdir -p "$(dirname "$AGE_Q")"
OLD="$(node -e 'process.stdout.write(new Date(Date.now()-25*3600*1000).toISOString())')"
printf '%s\n' "{\"ts\":\"$OLD\",\"source\":\"cost-tracker\",\"text\":\"stale-old\"}" > "$AGE_Q"
printf '%s\n' "{\"ts\":\"$NOW\",\"source\":\"cost-tracker\",\"text\":\"fresh-new\"}" >> "$AGE_Q"
run_hook advisory-relay.js "$(printf '{"session_id":"%s"}' "$AGE_SID")"
assert_eq 0 "$__RUN_EXIT" "age filter exit 0"
assert_contains "$__RUN_STDOUT" 'fresh-new' "recent entry delivered"
assert_not_contains "$__RUN_STDOUT" 'stale-old' "stale entry not delivered"
assert_contains "$__RUN_STDERR" 'advisory-relay: debug dropped' "age-expiry drop writes debug line"
assert_file_absent "$AGE_Q" "age-filtered queue deleted"

# ── fail-open on corrupt queue ───────────────────────────────────────────────
COR_SID="adv-corrupt"
COR_Q="$(queue_path "$COR_SID")"
mkdir -p "$(dirname "$COR_Q")"
printf '%s\n' 'not-json' > "$COR_Q"
printf '%s\n' "{\"ts\":\"$NOW\",\"source\":\"cost-tracker\",\"text\":\"ok-line\"}" >> "$COR_Q"
printf '%s\n' '{"ts":' >> "$COR_Q"
run_hook advisory-relay.js "$(printf '{"session_id":"%s"}' "$COR_SID")"
assert_eq 0 "$__RUN_EXIT" "corrupt queue fail-open exit 0"
# either empty or only parseable
if [ -n "$__RUN_STDOUT" ]; then
  assert_contains "$__RUN_STDOUT" 'ok-line' "corrupt: parseable line kept"
  assert_not_contains "$__RUN_STDOUT" 'not-json' "corrupt: raw junk not emitted as-is unless parsed"
fi

# ── opt-out ──────────────────────────────────────────────────────────────────
OFF_SID="adv-off"
OFF_Q="$(queue_path "$OFF_SID")"
mkdir -p "$(dirname "$OFF_Q")"
printf '%s\n' "{\"ts\":\"$NOW\",\"source\":\"cost-tracker\",\"text\":\"keep-me\"}" > "$OFF_Q"
BEFORE="$(cat "$OFF_Q")"
AUTOPILOT_ADVISORY_RELAY=off run_hook advisory-relay.js "$(printf '{"session_id":"%s"}' "$OFF_SID")"
assert_eq 0 "$__RUN_EXIT" "opt-out exit 0"
assert_eq "" "$__RUN_STDOUT" "opt-out no stdout"
assert_file_exists "$OFF_Q" "opt-out left queue file"
assert_eq "$(cat "$OFF_Q")" "$BEFORE" "opt-out queue unchanged"

# ── missing session_id on relay ──────────────────────────────────────────────
run_hook advisory-relay.js '{}'
assert_eq 0 "$__RUN_EXIT" "relay empty payload exit 0"
assert_eq "" "$__RUN_STDOUT" "relay empty payload silent"
assert_contains "$__RUN_STDERR" 'advisory-relay: debug missing/empty session_id' "relay missing session_id writes debug line"

# ── writer corrupt-line drop (not wrap) ─────────────────────────────────────
CORR_SID="adv-writer-corrupt"
CORR_Q="$(queue_path "$CORR_SID")"
mkdir -p "$(dirname "$CORR_Q")"
printf '%s\n' 'this-is-not-json' > "$CORR_Q"
CORR_TR="$TEST_TMP/corr-transcript.jsonl"
{ turn 400 10 5; turn 700 10 5; } > "$CORR_TR"
run_hook cost-tracker.js "$(printf '{"session_id":"%s","transcript_path":"%s","hook_event_name":"Stop","cwd":"%s"}' "$CORR_SID" "$CORR_TR" "$TEST_TMP")"
assert_eq 0 "$__RUN_EXIT" "cost-tracker corrupt-line path exit 0"
assert_contains "$__RUN_STDERR" 'cost-tracker: debug dropped corrupt advisory-queue line' "cost-tracker corrupt drop debug"
assert_eq "$(grep -c 'this-is-not-json' "$CORR_Q" || true)" "0" "cost-tracker dropped corrupt line"
assert_eq "$(grep -c 'this-is-not-json' "$CORR_Q" || true)" "0" "cost-tracker did not wrap corrupt line"

CC_CORR_SID="adv-cc-corrupt"
CC_CORR_Q="$(queue_path "$CC_CORR_SID")"
mkdir -p "$(dirname "$CC_CORR_Q")"
printf '%s\n' 'this-is-not-json' > "$CC_CORR_Q"
CC_CORR_PAYLOAD="$(printf '{"session_id":"%s","hook_event_name":"Stop"}' "$CC_CORR_SID")"
(
  cd "$CC_REPO"
  HOME="$HOOK_HOME" TMPDIR="$HOOK_TMPDIR" CLAUDE_PLUGIN_ROOT="$REPO_ROOT" \
    AUTOPILOT_LIVE_DIR="$AUTOPILOT_LIVE_DIR" XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR" \
    AUTOPILOT_HOOK_CHECK_CONSOLE=1 \
    node "$HOOKS_DIR/check-console.js" >"$TEST_TMP/cc-corr.out" 2>"$TEST_TMP/cc-corr.err" <<< "$CC_CORR_PAYLOAD"
)
assert_contains "$(cat "$TEST_TMP/cc-corr.err")" 'check-console: debug dropped corrupt advisory-queue line' "check-console corrupt drop debug"
assert_eq "$(grep -c 'this-is-not-json' "$CC_CORR_Q" || true)" "0" "check-console dropped corrupt line"

BF_CORR_SID="adv-bf-corrupt"
BF_CORR_Q="$(queue_path "$BF_CORR_SID")"
mkdir -p "$(dirname "$BF_CORR_Q")"
printf '%s\n' 'this-is-not-json' > "$BF_CORR_Q"
printf '#!/bin/sh\necho "prettier-w" >&2\n' > "$BF_REPO/node_modules/.bin/prettier"
chmod +x "$BF_REPO/node_modules/.bin/prettier"
export CLAUDE_CODE_SESSION_ID="$BF_CORR_SID"
printf '%s\n' "$BF_REPO/keep.js" > "$HOOK_TMPDIR/claude-edited-${BF_CORR_SID}.txt"
BF_CORR_PAYLOAD="$(printf '{"session_id":"%s","hook_event_name":"Stop"}' "$BF_CORR_SID")"
(
  cd "$BF_REPO"
  HOME="$HOOK_HOME" TMPDIR="$HOOK_TMPDIR" CLAUDE_PLUGIN_ROOT="$REPO_ROOT" \
    AUTOPILOT_LIVE_DIR="$AUTOPILOT_LIVE_DIR" XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR" \
    AUTOPILOT_HOOK_BATCH_FORMAT=1 CLAUDE_CODE_SESSION_ID="$BF_CORR_SID" \
    node "$HOOKS_DIR/batch-format.js" >"$TEST_TMP/bf-corr.out" 2>"$TEST_TMP/bf-corr.err" <<< "$BF_CORR_PAYLOAD"
)
assert_contains "$(cat "$TEST_TMP/bf-corr.err")" 'batch-format: debug dropped corrupt advisory-queue line' "batch-format corrupt drop debug"
assert_eq "$(grep -c 'this-is-not-json' "$BF_CORR_Q" || true)" "0" "batch-format dropped corrupt line"

# ── check-console / batch-format missing session_id debug ───────────────────
CC_MISS_PAYLOAD='{"session_id":"","hook_event_name":"Stop"}'
(
  cd "$CC_REPO"
  HOME="$HOOK_HOME" TMPDIR="$HOOK_TMPDIR" CLAUDE_PLUGIN_ROOT="$REPO_ROOT" \
    AUTOPILOT_LIVE_DIR="$AUTOPILOT_LIVE_DIR" XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR" \
    AUTOPILOT_HOOK_CHECK_CONSOLE=1 \
    node "$HOOKS_DIR/check-console.js" >"$TEST_TMP/cc-miss.out" 2>"$TEST_TMP/cc-miss.err" <<< "$CC_MISS_PAYLOAD"
)
assert_contains "$(cat "$TEST_TMP/cc-miss.err")" 'check-console: debug missing/empty session_id; advisory not enqueued' "check-console empty session_id debug"

BF_MISS_SID="adv-bf-miss"
export CLAUDE_CODE_SESSION_ID="$BF_MISS_SID"
printf '%s\n' "$BF_REPO/keep.js" > "$HOOK_TMPDIR/claude-edited-${BF_MISS_SID}.txt"
BF_MISS_PAYLOAD='{"session_id":"","hook_event_name":"Stop"}'
(
  cd "$BF_REPO"
  HOME="$HOOK_HOME" TMPDIR="$HOOK_TMPDIR" CLAUDE_PLUGIN_ROOT="$REPO_ROOT" \
    AUTOPILOT_LIVE_DIR="$AUTOPILOT_LIVE_DIR" XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR" \
    AUTOPILOT_HOOK_BATCH_FORMAT=1 CLAUDE_CODE_SESSION_ID="$BF_MISS_SID" \
    node "$HOOKS_DIR/batch-format.js" >"$TEST_TMP/bf-miss.out" 2>"$TEST_TMP/bf-miss.err" <<< "$BF_MISS_PAYLOAD"
)
assert_contains "$(cat "$TEST_TMP/bf-miss.err")" 'batch-format: debug missing/empty session_id; advisory not enqueued' "batch-format empty session_id debug"

# ── batch-format tsc advisory enqueue ───────────────────────────────────────
TSC_SID="adv-bf-tsc"
TSC_REPO="$TEST_TMP/bf-tsc-repo"
mkdir -p "$TSC_REPO/node_modules/.bin"
printf '#!/bin/sh\nexit 0\n' > "$TSC_REPO/node_modules/.bin/prettier"
chmod +x "$TSC_REPO/node_modules/.bin/prettier"
mkdir -p "$TSC_REPO/bin"
printf '%s\n' '#!/bin/sh' 'echo "error TS2304: Cannot find name fake."' > "$TSC_REPO/bin/npx"
chmod +x "$TSC_REPO/bin/npx"
printf 'export const x = 1;\n' > "$TSC_REPO/keep.ts"
export CLAUDE_CODE_SESSION_ID="$TSC_SID"
printf '%s\n' "$TSC_REPO/keep.ts" > "$HOOK_TMPDIR/claude-edited-${TSC_SID}.txt"
TSC_PAYLOAD="$(printf '{"session_id":"%s","hook_event_name":"Stop"}' "$TSC_SID")"
(
  cd "$TSC_REPO"
  HOME="$HOOK_HOME" TMPDIR="$HOOK_TMPDIR" CLAUDE_PLUGIN_ROOT="$REPO_ROOT" \
    AUTOPILOT_LIVE_DIR="$AUTOPILOT_LIVE_DIR" XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR" \
    AUTOPILOT_HOOK_BATCH_FORMAT=1 CLAUDE_CODE_SESSION_ID="$TSC_SID" \
    PATH="$TSC_REPO/bin:$PATH" \
    node "$HOOKS_DIR/batch-format.js" >"$TEST_TMP/bf-tsc.out" 2>"$TEST_TMP/bf-tsc.err" <<< "$TSC_PAYLOAD"
)
assert_eq 0 "$?" "batch-format tsc path exit 0"
assert_contains "$(cat "$TEST_TMP/bf-tsc.err")" 'TypeScript errors:' "batch-format tsc stderr"
TSC_Q="$(queue_path "$TSC_SID")"
assert_file_exists "$TSC_Q" "batch-format tsc wrote queue file"
TSC_QTEXT="$(queue_text_of "$TSC_Q")"
TSC_EXPECT="$(cat "$TEST_TMP/bf-tsc.err")"
TSC_EXPECT="${TSC_EXPECT%$'\n'}"
assert_eq "$TSC_QTEXT" "$TSC_EXPECT" "batch-format tsc queue text byte-identical to stderr"
unset CLAUDE_CODE_SESSION_ID AUTOPILOT_HOOK_BATCH_FORMAT AUTOPILOT_HOOK_CHECK_CONSOLE

# RED at 792347b09: UserPromptSubmit whose first line is [待決回覆] left both seeded cards open (show still printed d- ids; nothing in advisory-relay.js calls closeDecisionById).
# Panel reply closes the named cards. Store is the temp repo's git common dir.
DEC_REPO="$TEST_TMP/dec-repo"
mkdir -p "$DEC_REPO"
git -C "$DEC_REPO" init -q
dec_ids() {
  env -u AUTOPILOT_SESSION_ID -u CLAUDE_CODE_SESSION_ID -u AUTOPILOT_ROOT_RUN_ID \
    node -e '
      const { openDecision } = require(process.argv[1]);
      const cwd = process.argv[2];
      const a = openDecision({ cwd, question: "第一題？" });
      const b = openDecision({ cwd, question: "第二題？" });
      if (a.status !== "ok" || b.status !== "ok") { process.stderr.write((a.message || b.message || "open failed") + "\n"); process.exit(2); }
      process.stdout.write(a.id + "\n" + b.id + "\n");
    ' "$REPO_ROOT/scripts/open-decision.js" "$DEC_REPO"
}
DEC_IDS="$(dec_ids)"
DEC_A="$(printf '%s\n' "$DEC_IDS" | sed -n '1p')"
DEC_B="$(printf '%s\n' "$DEC_IDS" | sed -n '2p')"
dec_show() {
  env -u AUTOPILOT_SESSION_ID -u CLAUDE_CODE_SESSION_ID -u AUTOPILOT_ROOT_RUN_ID \
    node "$REPO_ROOT/scripts/open-decision.js" show --cwd "$DEC_REPO" --json
}
SHOW0="$(dec_show)"
assert_contains "$SHOW0" "$DEC_A" "seeded card A"
assert_contains "$SHOW0" "$DEC_B" "seeded card B"
DEC_SID="adv-decide-close"
DEC_Q="$(queue_path "$DEC_SID")"
mkdir -p "$(dirname "$DEC_Q")"
NOW_DEC="$(node -e 'process.stdout.write(new Date().toISOString())')"
printf '%s\n' "{\"ts\":\"$NOW_DEC\",\"source\":\"cost-tracker\",\"text\":\"decide-relay-still-here\"}" > "$DEC_Q"
DEC_PROMPT="$(printf '[待決回覆]\n%s｜第一題 → 甲\n%s｜第二題 → 乙\n' "$DEC_A" "$DEC_B")"
run_hook advisory-relay.js "$(node -e 'process.stdout.write(JSON.stringify({session_id:process.argv[1],cwd:process.argv[2],prompt:process.argv[3]}))' "$DEC_SID" "$DEC_REPO" "$DEC_PROMPT")"
assert_eq 0 "$__RUN_EXIT" "decide reply close: exit 0"
assert_contains "$__RUN_STDOUT" "decide-relay-still-here" "decide reply close: advisory stdout unchanged"
SHOW1="$(dec_show || true)"
assert_not_contains "$SHOW1" "$DEC_A" "card A closed"
assert_not_contains "$SHOW1" "$DEC_B" "card B closed"

# Regression for operator card d-54d32366: step cards without operator_steps retain panel answer text.
STEP_ID="$(env -u AUTOPILOT_SESSION_ID -u CLAUDE_CODE_SESSION_ID -u AUTOPILOT_ROOT_RUN_ID node -e 'const{openDecision}=require(process.argv[1]);const r=openDecision({cwd:process.argv[2],root:null,session:null,question:"d-54d32366 operator step",options:null,not_authorized:"irreversible",kind:"step"});process.stdout.write(r.id)' "$REPO_ROOT/scripts/open-decision.js" "$DEC_REPO")"
STEP_STORE="$(env -u AUTOPILOT_SESSION_ID -u CLAUDE_CODE_SESSION_ID -u AUTOPILOT_ROOT_RUN_ID node -e 'const{findCard}=require(process.argv[1]);process.stdout.write(findCard(process.argv[2],process.argv[3],{all:true}).file)' "$REPO_ROOT/scripts/open-decision.js" "$DEC_REPO" "$STEP_ID")"
STEP_PROMPT="$(printf '[待決回覆]\n%s｜d-54d32366 operator step → 已完成：跑了 scripts/check.sh' "$STEP_ID")"
run_hook advisory-relay.js "$(node -e 'process.stdout.write(JSON.stringify({session_id:"adv-d54d32366",cwd:process.argv[1],prompt:process.argv[2]}))' "$DEC_REPO" "$STEP_PROMPT")"
assert_eq 0 "$__RUN_EXIT" "d-54d32366 panel answer hook exits 0"
assert_eq "$(node -e 'const fs=require("fs");const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(String(d.decisions.find(x=>x.id===process.argv[2]).answer))' "$STEP_STORE" "$STEP_ID")" "已完成：跑了 scripts/check.sh" "d-54d32366 stores the panel answer text"
assert_not_contains "$(node -e 'const fs=require("fs");const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(JSON.stringify(d.decisions.find(x=>x.id===process.argv[2])))' "$STEP_STORE" "$STEP_ID")" '"answer":null' "d-54d32366 never stores answer null"

EMPTY_STEP_ID="$(env -u AUTOPILOT_SESSION_ID -u CLAUDE_CODE_SESSION_ID -u AUTOPILOT_ROOT_RUN_ID node -e 'const{openDecision}=require(process.argv[1]);const r=openDecision({cwd:process.argv[2],root:null,session:null,question:"blank panel answer step",options:null,not_authorized:"irreversible",kind:"step"});process.stdout.write(r.id)' "$REPO_ROOT/scripts/open-decision.js" "$DEC_REPO")"
EMPTY_STORE="$(env -u AUTOPILOT_SESSION_ID -u CLAUDE_CODE_SESSION_ID -u AUTOPILOT_ROOT_RUN_ID node -e 'const{findCard}=require(process.argv[1]);process.stdout.write(findCard(process.argv[2],process.argv[3],{all:true}).file)' "$REPO_ROOT/scripts/open-decision.js" "$DEC_REPO" "$EMPTY_STEP_ID")"
EMPTY_PROMPT="$(printf '[待決回覆]\n%s｜blank panel answer step → ' "$EMPTY_STEP_ID")"
run_hook advisory-relay.js "$(node -e 'process.stdout.write(JSON.stringify({session_id:"adv-empty-step",cwd:process.argv[1],prompt:process.argv[2]}))' "$DEC_REPO" "$EMPTY_PROMPT")"
assert_eq 0 "$__RUN_EXIT" "blank panel answer hook exits 0 with report"
assert_eq "$(node -e 'const fs=require("fs");const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(d.decisions.find(x=>x.id===process.argv[2]).status)' "$EMPTY_STORE" "$EMPTY_STEP_ID")" "open" "blank panel answer leaves card open"
# negative: head not on the first line
DEC_IDS2="$(dec_ids)"
DEC_C="$(printf '%s\n' "$DEC_IDS2" | sed -n '1p')"
DEC_D="$(printf '%s\n' "$DEC_IDS2" | sed -n '2p')"
LATER="$(printf 'hello\n[待決回覆]\n%s｜第一題 → 甲\n%s｜第二題 → 乙\n' "$DEC_C" "$DEC_D")"
run_hook advisory-relay.js "$(node -e 'process.stdout.write(JSON.stringify({session_id:"adv-decide-later",cwd:process.argv[1],prompt:process.argv[2]}))' "$DEC_REPO" "$LATER")"
assert_eq 0 "$__RUN_EXIT" "later head: exit 0"
SHOW2="$(dec_show)"
assert_contains "$SHOW2" "$DEC_C" "later head closes nothing (C)"
assert_contains "$SHOW2" "$DEC_D" "later head closes nothing (D)"
LEAD="$(printf 'note [待決回覆]\n%s｜第一題 → 甲\n' "$DEC_C")"
run_hook advisory-relay.js "$(node -e 'process.stdout.write(JSON.stringify({session_id:"adv-decide-lead",cwd:process.argv[1],prompt:process.argv[2]}))' "$DEC_REPO" "$LEAD")"
assert_eq 0 "$__RUN_EXIT" "leading text: exit 0"
SHOW3="$(dec_show)"
assert_contains "$SHOW3" "$DEC_C" "leading text closes nothing"
MISS="$(printf '[待決回覆]\nd-00000000｜沒有這張 → 略\n')"
run_hook advisory-relay.js "$(node -e 'process.stdout.write(JSON.stringify({session_id:"adv-decide-miss",cwd:process.argv[1],prompt:process.argv[2]}))' "$DEC_REPO" "$MISS")"
assert_eq 0 "$__RUN_EXIT" "unknown id: exit 0"
assert_contains "$__RUN_STDOUT" '"systemMessage"' "unknown id: says so on stdout, not silent"
assert_contains "$__RUN_STDOUT" "no open card d-00000000" "unknown id: names the id"
assert_contains "$__RUN_STDERR" "no open card d-00000000" "unknown id: stderr names the id"
SHOW4="$(dec_show)"
assert_contains "$SHOW4" "$DEC_C" "unknown id leaves real cards"

# RED at a84d9453d129bb5a4cbc447c2a99b7302c84ad69: FAIL hook does not keep its own scope walk; FAIL hook calls projectScopeFiles; FAIL open-decision defines projectScopeFiles; FAIL show and close --id use projectScopeFiles. Closing both scope files and leaving the other project's card byte-identical already passed on that base.
# One reply names cards in two scope files of this project. A same id in another project stays byte-identical.
SCOPE_REPO="$TEST_TMP/dec-scope-a"
OTHER_REPO="$TEST_TMP/dec-scope-b"
mkdir -p "$SCOPE_REPO" "$OTHER_REPO"
git -C "$SCOPE_REPO" init -q
git -C "$OTHER_REPO" init -q
SCOPE_META="$(env -u AUTOPILOT_SESSION_ID -u CLAUDE_CODE_SESSION_ID -u AUTOPILOT_ROOT_RUN_ID node -e '
  const fs = require("fs");
  const { openDecision } = require(process.argv[1]);
  const repo = process.argv[2];
  const other = process.argv[3];
  const a = openDecision({ cwd: repo, question: "card A?" });
  const b = openDecision({ cwd: repo, root: "rootb", question: "card B?" });
  const c = openDecision({ cwd: other, question: "card C?" });
  if (a.status !== "ok" || b.status !== "ok" || c.status !== "ok") {
    process.stderr.write("seed failed\n");
    process.exit(2);
  }
  const raw = JSON.parse(fs.readFileSync(c.file, "utf8"));
  raw.decisions[0].id = a.id;
  fs.writeFileSync(c.file, JSON.stringify(raw, null, 2) + "\n");
  process.stdout.write([a.id, b.id, a.file, b.file, c.file].join("\n"));
' "$REPO_ROOT/scripts/open-decision.js" "$SCOPE_REPO" "$OTHER_REPO")"
SCOPE_A="$(printf '%s\n' "$SCOPE_META" | sed -n '1p')"
SCOPE_B="$(printf '%s\n' "$SCOPE_META" | sed -n '2p')"
SCOPE_FILE_A="$(printf '%s\n' "$SCOPE_META" | sed -n '3p')"
SCOPE_FILE_B="$(printf '%s\n' "$SCOPE_META" | sed -n '4p')"
SCOPE_FILE_C="$(printf '%s\n' "$SCOPE_META" | sed -n '5p')"
cp "$SCOPE_FILE_C" "$TEST_TMP/card-c.before"
test "$SCOPE_FILE_A" != "$SCOPE_FILE_B" || fail "card A and card B are different scope files"
SCOPE_SHOW() {
  env -u AUTOPILOT_SESSION_ID -u CLAUDE_CODE_SESSION_ID -u AUTOPILOT_ROOT_RUN_ID \
    node "$REPO_ROOT/scripts/open-decision.js" show --cwd "$SCOPE_REPO" --json
}
SCOPE_BEFORE="$(SCOPE_SHOW)"
assert_contains "$SCOPE_BEFORE" "$SCOPE_A" "scope walk seed A"
assert_contains "$SCOPE_BEFORE" "$SCOPE_B" "scope walk seed B"
SCOPE_PROMPT="$(printf '[待決回覆]\n%s｜A → yes\n%s｜B → yes\n' "$SCOPE_A" "$SCOPE_B")"
run_hook advisory-relay.js "$(node -e 'process.stdout.write(JSON.stringify({session_id:"adv-scope-walk",cwd:process.argv[1],prompt:process.argv[2]}))' "$SCOPE_REPO" "$SCOPE_PROMPT")"
assert_eq 0 "$__RUN_EXIT" "scope walk reply: exit 0"
SCOPE_AFTER="$(SCOPE_SHOW || true)"
assert_not_contains "$SCOPE_AFTER" "$SCOPE_A" "scope walk closes unbound card A"
assert_not_contains "$SCOPE_AFTER" "$SCOPE_B" "scope walk closes root card B"
if cmp -s "$TEST_TMP/card-c.before" "$SCOPE_FILE_C"; then
  assert_eq 1 1 "other project card C byte-identical"
else
  fail "other project card C byte-identical"
fi
if grep -q 'function decideScopeFiles' "$REPO_ROOT/hooks/advisory-relay.js"; then
  fail "hook does not keep its own scope walk"
else
  assert_eq 1 1 "hook does not keep its own scope walk"
fi
if grep -q 'projectScopeFiles' "$REPO_ROOT/hooks/advisory-relay.js"; then
  assert_eq 1 1 "hook calls projectScopeFiles"
else
  fail "hook calls projectScopeFiles"
fi
if grep -q 'function projectScopeFiles' "$REPO_ROOT/scripts/open-decision.js"; then
  assert_eq 1 1 "open-decision defines projectScopeFiles"
else
  fail "open-decision defines projectScopeFiles"
fi
if node -e '
  const fs = require("fs");
  const src = fs.readFileSync(process.argv[1], "utf8");
  const show = src.split("if (cmd === '\''show'\'' || cmd === '\''list'\'')")[1].split("if (cmd === '\''done'\'')")[0];
  const close = src.split("if (cmd === '\''close'\'')")[1].split("// open")[0];
  // findCard walks every scope file through projectScopeFiles (pickCards winner), so a block that locates the card
  // through findCard covers all scope files too.
  const fc = src.split("function findCard(")[1].split("\nfunction ")[0];
  const walks = (blk) => blk.includes("projectScopeFiles") || (blk.includes("findCard(") && fc.includes("projectScopeFiles"));
  if (!walks(show) || !walks(close)) process.exit(1);
' "$REPO_ROOT/scripts/open-decision.js"; then
  assert_eq 1 1 "show and close --id use projectScopeFiles"
else
  fail "show and close --id use projectScopeFiles"
fi

# One [待決回覆] names two ids, A first. The two scope files share
# .../autopilot/decisions, so chmod a-w on that directory would also stop B from
# closing. A's scope directory here is a private directory (chmod a-w, restored
# afterwards) that holds A's scope file; the decisions entry is a symlink to it.
# closeDecisionById locks beside the symlink, so the private directory alone does
# not fail the lock. A live lock on A's scope file makes that close return status
# error. B's root scope file sorts first and stays writable, so isolating A's
# error still closes B. An early abort leaves B open.
PAIR_REPO="$TEST_TMP/dec-unwritable"
mkdir -p "$PAIR_REPO"
git -C "$PAIR_REPO" init -q
PAIR_META="$(env -u AUTOPILOT_SESSION_ID -u CLAUDE_CODE_SESSION_ID -u AUTOPILOT_ROOT_RUN_ID node -e '
  const { openDecision } = require(process.argv[1]);
  const cwd = process.argv[2];
  const a = openDecision({ cwd, question: "unwritable?" });
  const b = openDecision({ cwd, root: "writable", question: "still close?" });
  if (a.status !== "ok" || b.status !== "ok") {
    process.stderr.write((a.message || b.message || "open failed") + "\n");
    process.exit(2);
  }
  process.stdout.write([a.id, a.file, b.id, b.file].join("\n"));
' "$REPO_ROOT/scripts/open-decision.js" "$PAIR_REPO")"
PAIR_A="$(printf '%s\n' "$PAIR_META" | sed -n '1p')"
PAIR_A_FILE="$(printf '%s\n' "$PAIR_META" | sed -n '2p')"
PAIR_B="$(printf '%s\n' "$PAIR_META" | sed -n '3p')"
PAIR_B_FILE="$(printf '%s\n' "$PAIR_META" | sed -n '4p')"
test "$PAIR_A_FILE" != "$PAIR_B_FILE" || fail "card A and card B are different scope files"
PAIR_A_DIR="$TEST_TMP/dec-unwritable-a-scope"
mkdir -p "$PAIR_A_DIR"
mv "$PAIR_A_FILE" "$PAIR_A_DIR/$(basename "$PAIR_A_FILE")"
ln -s "$PAIR_A_DIR/$(basename "$PAIR_A_FILE")" "$PAIR_A_FILE"
# EXIT is chained onto lib.sh's cleanup_test_tmp so a failed assert cannot leave
# the scope directory mode a-w or its lock file behind. BASHPID matches the
# top-level guard inside cleanup_test_tmp: a command-substitution subshell
# inherits EXIT and must not restore (or delete) while this script is still running.
restore_scope_locks() {
  [ "$BASHPID" = "$__TEST_TOP_BASHPID" ] || return 0
  if [ -n "${PAIR_A_DIR:-}" ]; then chmod u+w "$PAIR_A_DIR" 2>/dev/null || true; fi
  if [ -n "${PAIR_A_FILE:-}" ]; then rm -f "${PAIR_A_FILE}.lock"; fi
  if [ -n "${ORDER_LOCK_DIR:-}" ]; then chmod u+w "$ORDER_LOCK_DIR" 2>/dev/null || true; fi
  if [ -n "${ORDER_LOCK_FILE:-}" ]; then rm -f "${ORDER_LOCK_FILE}.lock"; fi
  if [ -n "${MULTI_UNW_DIR:-}" ]; then chmod u+w "$MULTI_UNW_DIR" 2>/dev/null || true; fi
  if [ -n "${MULTI_A_FILE:-}" ]; then rm -f "${MULTI_A_FILE}.lock"; fi
  if [ -n "${MULTI_B_FILE:-}" ]; then rm -f "${MULTI_B_FILE}.lock"; fi
}
trap 'restore_scope_locks; cleanup_test_tmp' EXIT
chmod a-w "$PAIR_A_DIR"
printf '%s\n' "$$" > "${PAIR_A_FILE}.lock"
PAIR_SHOW() {
  env -u AUTOPILOT_SESSION_ID -u CLAUDE_CODE_SESSION_ID -u AUTOPILOT_ROOT_RUN_ID \
    node "$REPO_ROOT/scripts/open-decision.js" show --cwd "$PAIR_REPO" --json
}
PAIR_PROMPT="$(printf '[待決回覆]\n%s｜unwritable → x\n%s｜writable → y\n' "$PAIR_A" "$PAIR_B")"
run_hook advisory-relay.js "$(node -e 'process.stdout.write(JSON.stringify({session_id:"adv-unwritable",cwd:process.argv[1],prompt:process.argv[2]}))' "$PAIR_REPO" "$PAIR_PROMPT")"
chmod u+w "$PAIR_A_DIR"
rm -f "${PAIR_A_FILE}.lock"
assert_eq 0 "$__RUN_EXIT" "unwritable scope close: exit 0"
assert_contains "$__RUN_STDERR" "fail-open" "unwritable scope close: stderr fail-open"
assert_contains "$__RUN_STDERR" "$PAIR_A" "unwritable scope close: stderr names id A"
PAIR_AFTER="$(PAIR_SHOW || true)"
assert_not_contains "$PAIR_AFTER" "$PAIR_B" "writable scope card B closed"

# projectScopeFiles follows listScopeFiles, which returns names.sort().
# `<project>--<root>.json` sorts before `<project>.json` because '-' < '.'.
# Root "aaa" is therefore the first file the close loop visits; the unbound
# file (openDecision with no root) is later. The first file is locked and holds
# only a decoy card, not A. A lives only in the later writable file.
ORDER_REPO="$TEST_TMP/dec-order"
mkdir -p "$ORDER_REPO"
git -C "$ORDER_REPO" init -q
ORDER_META="$(env -u AUTOPILOT_SESSION_ID -u CLAUDE_CODE_SESSION_ID -u AUTOPILOT_ROOT_RUN_ID node -e '
  const { openDecision } = require(process.argv[1]);
  const cwd = process.argv[2];
  const decoy = openDecision({ cwd, root: "aaa", question: "locked first, not A" });
  const a = openDecision({ cwd, question: "close me past the lock" });
  if (decoy.status !== "ok" || a.status !== "ok") {
    process.stderr.write((decoy.message || a.message || "open failed") + "\n");
    process.exit(2);
  }
  process.stdout.write([decoy.file, a.id, a.file].join("\n"));
' "$REPO_ROOT/scripts/open-decision.js" "$ORDER_REPO")"
ORDER_DECOY_FILE="$(printf '%s\n' "$ORDER_META" | sed -n '1p')"
ORDER_A="$(printf '%s\n' "$ORDER_META" | sed -n '2p')"
ORDER_A_FILE="$(printf '%s\n' "$ORDER_META" | sed -n '3p')"
test "$ORDER_DECOY_FILE" != "$ORDER_A_FILE" || fail "locked scope and card A are different scope files"
ORDER_LOCK_DIR="$TEST_TMP/dec-order-locked-scope"
ORDER_LOCK_FILE="$ORDER_DECOY_FILE"
mkdir -p "$ORDER_LOCK_DIR"
mv "$ORDER_DECOY_FILE" "$ORDER_LOCK_DIR/$(basename "$ORDER_DECOY_FILE")"
ln -s "$ORDER_LOCK_DIR/$(basename "$ORDER_DECOY_FILE")" "$ORDER_DECOY_FILE"
chmod a-w "$ORDER_LOCK_DIR"
printf '%s\n' "$$" > "${ORDER_LOCK_FILE}.lock"
ORDER_SHOW() {
  env -u AUTOPILOT_SESSION_ID -u CLAUDE_CODE_SESSION_ID -u AUTOPILOT_ROOT_RUN_ID \
    node "$REPO_ROOT/scripts/open-decision.js" show --cwd "$ORDER_REPO" --json
}
ORDER_PROMPT="$(printf '[待決回覆]\n%s｜past the lock → x\n' "$ORDER_A")"
run_hook advisory-relay.js "$(node -e 'process.stdout.write(JSON.stringify({session_id:"adv-order",cwd:process.argv[1],prompt:process.argv[2]}))' "$ORDER_REPO" "$ORDER_PROMPT")"
chmod u+w "$ORDER_LOCK_DIR"
rm -f "${ORDER_LOCK_FILE}.lock"
assert_eq 0 "$__RUN_EXIT" "locked earlier scope: exit 0"
assert_not_contains "$__RUN_STDERR" "$ORDER_A" "locked earlier scope: stderr has no fail-open line naming A"
ORDER_AFTER="$(ORDER_SHOW || true)"
assert_not_contains "$ORDER_AFTER" "$ORDER_A" "card A closed in the later writable scope"

# RED at ba068e478: two failing scopes: locked scope error is on the fail-open line: 'timed out waiting for …--aaa.json lock' not found in output; two failing scopes: errors are joined with semicolon-space: '; ' not found in output (113 passed, 2 failed).
# One id, two scope files, both closes fail for different reasons. Root "aaa"
# sorts first and is only a live lock (locked). The unbound file is the
# existing unwritable pattern: private directory chmod a-w, symlink back, and
# a live lock beside the symlink. Each close errors before the id lookup, so
# the card stays open. The fail-open line must carry both errors.
MULTI_REPO="$TEST_TMP/dec-multi-fail"
mkdir -p "$MULTI_REPO"
git -C "$MULTI_REPO" init -q
MULTI_META="$(env -u AUTOPILOT_SESSION_ID -u CLAUDE_CODE_SESSION_ID -u AUTOPILOT_ROOT_RUN_ID node -e '
  const { openDecision } = require(process.argv[1]);
  const cwd = process.argv[2];
  const a = openDecision({ cwd, root: "aaa", question: "locked scope" });
  const b = openDecision({ cwd, question: "unwritable scope" });
  if (a.status !== "ok" || b.status !== "ok") {
    process.stderr.write((a.message || b.message || "open failed") + "\n");
    process.exit(2);
  }
  process.stdout.write([a.file, b.id, b.file].join("\n"));
' "$REPO_ROOT/scripts/open-decision.js" "$MULTI_REPO")"
MULTI_A_FILE="$(printf '%s\n' "$MULTI_META" | sed -n '1p')"
MULTI_B="$(printf '%s\n' "$MULTI_META" | sed -n '2p')"
MULTI_B_FILE="$(printf '%s\n' "$MULTI_META" | sed -n '3p')"
test "$MULTI_A_FILE" != "$MULTI_B_FILE" || fail "multi-fail scope files differ"
MULTI_A_BASE="$(basename "$MULTI_A_FILE")"
MULTI_B_BASE="$(basename "$MULTI_B_FILE")"
MULTI_UNW_DIR="$TEST_TMP/dec-multi-unwritable"
mkdir -p "$MULTI_UNW_DIR"
mv "$MULTI_B_FILE" "$MULTI_UNW_DIR/$MULTI_B_BASE"
ln -s "$MULTI_UNW_DIR/$MULTI_B_BASE" "$MULTI_B_FILE"
chmod a-w "$MULTI_UNW_DIR"
printf '%s\n' "$$" > "${MULTI_A_FILE}.lock"
printf '%s\n' "$$" > "${MULTI_B_FILE}.lock"
MULTI_SHOW() {
  env -u AUTOPILOT_SESSION_ID -u CLAUDE_CODE_SESSION_ID -u AUTOPILOT_ROOT_RUN_ID \
    node "$REPO_ROOT/scripts/open-decision.js" show --cwd "$MULTI_REPO" --json
}
MULTI_PROMPT="$(printf '[待決回覆]\n%s｜both fail → x\n' "$MULTI_B")"
run_hook advisory-relay.js "$(node -e 'process.stdout.write(JSON.stringify({session_id:"adv-multi-fail",cwd:process.argv[1],prompt:process.argv[2]}))' "$MULTI_REPO" "$MULTI_PROMPT")"
chmod u+w "$MULTI_UNW_DIR"
rm -f "${MULTI_A_FILE}.lock" "${MULTI_B_FILE}.lock"
assert_eq 0 "$__RUN_EXIT" "two failing scopes: exit 0"
assert_contains "$__RUN_STDERR" "advisory-relay: decide-reply close fail-open: ${MULTI_B}: " "two failing scopes: fail-open line names the id"
assert_contains "$__RUN_STDERR" "timed out waiting for ${MULTI_A_BASE} lock" "two failing scopes: locked scope error is on the fail-open line"
assert_contains "$__RUN_STDERR" "timed out waiting for ${MULTI_B_BASE} lock" "two failing scopes: unwritable scope error is on the fail-open line"
assert_contains "$__RUN_STDERR" "; " "two failing scopes: errors are joined with semicolon-space"
MULTI_AFTER="$(MULTI_SHOW || true)"
assert_contains "$MULTI_AFTER" "$MULTI_B" "two failing scopes: card stays open"

# RED at d2de40a84: a [待決回覆] id found in no scope file closed nothing and said nothing (unknown id / other project / not a git repo);
# hooks.json gave the hook 10 s although probe 5 s + 2 verifies of 15 s per card can take 35 s.
# Card opened under root A, the receiving session runs with root B: the hook walks every scope file of the project, so it still closes.
RB_REPO="$TEST_TMP/dec-rootab"
mkdir -p "$RB_REPO"
git -C "$RB_REPO" init -q
RB_ID="$(env -u AUTOPILOT_SESSION_ID -u CLAUDE_CODE_SESSION_ID -u AUTOPILOT_ROOT_RUN_ID node -e '
  const { openDecision } = require(process.argv[1]);
  const r = openDecision({ cwd: process.argv[2], root: "job-root-a", question: "root A card?" });
  if (r.status !== "ok") process.exit(2);
  process.stdout.write(r.id);' "$REPO_ROOT/scripts/open-decision.js" "$RB_REPO")"
RB_PROMPT="$(printf '[待決回覆]\n%s｜root A card → 甲\n' "$RB_ID")"
RB_PAYLOAD="$(node -e 'process.stdout.write(JSON.stringify({session_id:"adv-rootb",cwd:process.argv[1],prompt:process.argv[2]}))' "$RB_REPO" "$RB_PROMPT")"
rb_show() { env -u AUTOPILOT_SESSION_ID -u CLAUDE_CODE_SESSION_ID -u AUTOPILOT_ROOT_RUN_ID node "$REPO_ROOT/scripts/open-decision.js" show --cwd "$RB_REPO" --root-run-id job-root-a --json; }
assert_contains "$(rb_show)" "$RB_ID" "root A card is open before the reply"
AUTOPILOT_ROOT_RUN_ID=job-root-b run_hook advisory-relay.js "$RB_PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "root A card, session root B: exit 0"
assert_eq "" "$__RUN_STDOUT" "root A card, session root B: nothing to report"
assert_not_contains "$(rb_show || true)" "$RB_ID" "root A card, session root B: closed"
# mutant: the hook looks only at the unbound scope file (as if it derived the file from the session root) -> card stays open, NOT silent
RB_MUT="$TEST_TMP/rbmut"
mkdir -p "$RB_MUT/hooks"
ln -s "$REPO_ROOT/scripts" "$RB_MUT/scripts"
ln -s "$REPO_ROOT/src" "$RB_MUT/src"
for f in "$REPO_ROOT"/hooks/*.js; do [ "$(basename "$f")" = advisory-relay.js ] || ln -s "$f" "$RB_MUT/hooks/$(basename "$f")"; done
sed_mutant "$HOOKS_DIR/advisory-relay.js" "$RB_MUT/hooks/advisory-relay.js" 's/files = projectScopeFiles(payload.cwd, { all: true });/files = projectScopeFiles(payload.cwd, { all: true }).filter((f) => !f.includes("--"));/'
RB_ID2="$(env -u AUTOPILOT_SESSION_ID -u CLAUDE_CODE_SESSION_ID -u AUTOPILOT_ROOT_RUN_ID node -e '
  const { openDecision } = require(process.argv[1]);
  const r = openDecision({ cwd: process.argv[2], root: "job-root-a", question: "root A again?" });
  process.stdout.write(r.id);' "$REPO_ROOT/scripts/open-decision.js" "$RB_REPO")"
RB_PAYLOAD2="$(node -e 'process.stdout.write(JSON.stringify({session_id:"adv-rootb2",cwd:process.argv[1],prompt:"[待決回覆]\n"+process.argv[2]+"｜x → y\n"}))' "$RB_REPO" "$RB_ID2")"
RB_OUT="$(HOME="$HOOK_HOME" TMPDIR="$HOOK_TMPDIR" CLAUDE_PLUGIN_ROOT="$REPO_ROOT" AUTOPILOT_ROOT_RUN_ID=job-root-b node "$RB_MUT/hooks/advisory-relay.js" 2>/dev/null <<< "$RB_PAYLOAD2")"
assert_contains "$(rb_show)" "$RB_ID2" "mutant (unbound scope only): root A card stays open"
assert_contains "$RB_OUT" "no open card $RB_ID2" "mutant (unbound scope only): the miss is reported, not silent"

# Not a git repo: no scope files at all. The hook says so.
NG_DIR="$TEST_TMP/not-a-repo"
mkdir -p "$NG_DIR"
NG_PAYLOAD="$(node -e 'process.stdout.write(JSON.stringify({session_id:"adv-nogit",cwd:process.argv[1],prompt:"[待決回覆]\nd-12345678｜x → y\n"}))' "$NG_DIR")"
GIT_CEILING_DIRECTORIES="$TEST_TMP" run_hook advisory-relay.js "$NG_PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "not a git repo: exit 0"
assert_contains "$__RUN_STDOUT" "no decision scope file exists for cwd" "not a git repo: systemMessage says there is no decision store"
# negative control: without the report the output is empty (the old behaviour)
NG_MUT="$TEST_TMP/ngmut"
mkdir -p "$NG_MUT/hooks"
ln -s "$REPO_ROOT/scripts" "$NG_MUT/scripts"
ln -s "$REPO_ROOT/src" "$NG_MUT/src"
for f in "$REPO_ROOT"/hooks/*.js; do [ "$(basename "$f")" = advisory-relay.js ] || ln -s "$f" "$NG_MUT/hooks/$(basename "$f")"; done
sed_mutant "$HOOKS_DIR/advisory-relay.js" "$NG_MUT/hooks/advisory-relay.js" 's/if (notFound.length > 0) {/if (false) {/'
NG_OUT="$(HOME="$HOOK_HOME" TMPDIR="$HOOK_TMPDIR" CLAUDE_PLUGIN_ROOT="$REPO_ROOT" GIT_CEILING_DIRECTORIES="$TEST_TMP" node "$NG_MUT/hooks/advisory-relay.js" 2>/dev/null <<< "$NG_PAYLOAD")"
assert_eq "" "$NG_OUT" "mutant (report removed): silent, as before"

# bandinput: the band's 附註／其他回答 button fills the prompt box and the OWNER presses Enter, so the prompt is the pane's reply line with the owner's note and with NO answer_id
# (no claim ran). RED control: without the [待決回覆] head on line 1 nothing closes (the LATER/LEAD cases above); here the typed line is the mods/live/model.ts decideFillText text + a note.
FILL_REPO="$TEST_TMP/fill-repo"
mkdir -p "$FILL_REPO"
git -C "$FILL_REPO" init -q
FILL_ID="$(env -u AUTOPILOT_SESSION_ID -u CLAUDE_CODE_SESSION_ID -u AUTOPILOT_ROOT_RUN_ID node -e '
  const r = require(process.argv[1]).openDecision({ cwd: process.argv[2], question: "P5 殘留分頁要不要把已清掉的也列出來" });
  process.stdout.write(r.id);' "$REPO_ROOT/scripts/open-decision.js" "$FILL_REPO")"
fill_show() { env -u AUTOPILOT_SESSION_ID -u CLAUDE_CODE_SESSION_ID -u AUTOPILOT_ROOT_RUN_ID node "$REPO_ROOT/scripts/open-decision.js" show --cwd "$FILL_REPO" --json; }
assert_contains "$(fill_show)" "$FILL_ID" "fill card seeded"
FILL_PROMPT="$(printf '[待決回覆]\n%s｜P5 殘留分頁要不要把已清掉的也列出來 → 完整顯示｜補充：先做 A 再做 B' "$FILL_ID")"
# a host whose courier speaks `fleet decision`: the typed line has no answer_id, so it is NOT acted on and the card stays open (the pane's own send carries the id of a claim it ran)
FILL_FLEET="$TEST_TMP/fill-fleet"
printf '#!/bin/sh\nprintf "usage: fleet <cmd>\\n  fleet decision claim|verify\\n"\nexit 1\n' > "$FILL_FLEET"
chmod +x "$FILL_FLEET"
AUTOPILOT_FLEET_BIN="$FILL_FLEET" run_hook advisory-relay.js "$(node -e 'process.stdout.write(JSON.stringify({session_id:"adv-fill-courier",cwd:process.argv[1],prompt:process.argv[2]}))' "$FILL_REPO" "$FILL_PROMPT")"
assert_eq 0 "$__RUN_EXIT" "typed fill line, courier host: exit 0"
assert_contains "$(fill_show)" "$FILL_ID" "typed fill line, courier host: card stays open (no answer_id, unverified)"
assert_contains "$__RUN_STDOUT" "unverified [待決回覆]" "typed fill line, courier host: says it was not verified"
# a host with no courier: the typed line closes the card exactly as the pane's line does
run_hook advisory-relay.js "$(node -e 'process.stdout.write(JSON.stringify({session_id:"adv-fill-nocourier",cwd:process.argv[1],prompt:process.argv[2]}))' "$FILL_REPO" "$FILL_PROMPT")"
assert_eq 0 "$__RUN_EXIT" "typed fill line, no courier: exit 0"
assert_not_contains "$(fill_show || true)" "$FILL_ID" "typed fill line, no courier: card closed"

# hooks.json timeout covers the worst [待決回覆] case: probe 5 s + 2 cards x (2 verifies x 15 s) + 5 s margin = 70 s
RELAY_TIMEOUT="$(node -e 'const h=require(process.argv[1]);let t=null;for(const g of h.hooks.UserPromptSubmit)for(const x of g.hooks)if(/advisory-relay\.js/.test(x.command))t=x.timeout;process.stdout.write(String(t))' "$REPO_ROOT/hooks/hooks.json")"
[ "$RELAY_TIMEOUT" -ge 70 ] 2>/dev/null && assert_eq ok ok "advisory-relay hook timeout >= 70 s" || assert_eq ">=70" "$RELAY_TIMEOUT" "advisory-relay hook timeout >= 70 s"
HJ_MUT="$TEST_TMP/hooks-mut.json"
sed_mutant "$REPO_ROOT/hooks/hooks.json" "$HJ_MUT" "$(( $(grep -n 'advisory-relay\.js' "$REPO_ROOT/hooks/hooks.json" | head -1 | cut -d: -f1) + 1 ))s/\"timeout\": 70/\"timeout\": 10/"
HJ_T="$(node -e 'const h=require(process.argv[1]);let t=null;for(const g of h.hooks.UserPromptSubmit)for(const x of g.hooks)if(/advisory-relay\.js/.test(x.command))t=x.timeout;process.stdout.write(String(t))' "$HJ_MUT")"
assert_eq 10 "$HJ_T" "mutant (timeout 10) is read back as 10, which the >= 70 check rejects"

finalize_test
