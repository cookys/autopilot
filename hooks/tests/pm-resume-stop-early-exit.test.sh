#!/usr/bin/env bash
# pm-resume-stop-early-exit.test.sh — Fleet ticket 01M9V94HT5PSXH5PH9X1P428SF: the pure-sh early exit for
# pm-resume-stop in fleet-hook-run.sh (hooks.json registers `sh .../fleet-hook-run.sh pm-resume-stop`).
#
# The layer may exit 0 (skip node) ONLY when the payload cannot lead to a reminder, mirroring one early
# return of decide() (hooks/pm-resume-stop.js): opt-out env, no session id at all, or a session marker that
# already recorded `reminded`. Every "has work to do" payload MUST still reach node and produce the real
# reminder text (negative controls); any doubt goes to node; AUTOPILOT_SH_EARLY_EXIT=0 is the rollback
# switch (every call goes to node).
#
# This host mounts / and /fast as uid 65534, so a TEST_TMP path fails runtime-paths' private-dir walk
# ("every parent of a private directory must belong to this user or root") and the marker round-trip
# silently no-ops (the has-work negative controls would then pass vacuously). The marker dir therefore
# lives under the lib.sh tmpfs live dir when present, else under TEST_TMP (a user-owned-root host passes
# either way); the /tmp-fallback case asserts the marker dir is readable, never that it round-trips.
. "$(dirname "$0")/lib.sh"
fail=0
ok() { printf 'ok - %s\n' "$*"; __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); }
no() { printf 'not ok - %s\n' "$*" >&2; fail=$((fail + 1)); fail "$*"; }

export HOME="$TEST_TMP/home"; mkdir -p "$HOME" "$TEST_TMP/bin"
unset FLEET_HOOK_OFF FLEET_HOOK_BIN FLEET_HOOK_NODE AUTOPILOT_HOOKQ
# The launching session leaks its identity into the test process; the no-session-id skip cases must not
# see it (lib.sh keeps it unless a suite scrubs).
scrub_session_env
export AUTOPILOT_GUARD_STATS=off TEST_TMP
WRAP="$REPO_ROOT/hooks/fleet-hook-run.sh"
printf '%s' "$(command -v node)" >"$TEST_TMP/real-node"
# Marker node stub on PATH: every `node ...` the wrapper execs appends one argv line, saves the exact
# stdin bytes it received to node.stdin.<n>, then runs the real node on those same bytes (the hook
# reads stdin itself, so the saved bytes must be handed back as fd 0).
printf '#!/bin/sh\nn=0\n[ -f "%s/node.calls" ] && n=$(wc -l <"%s/node.calls" | tr -d " ")\nn=$((n + 1))\ncat >"%s/node.stdin.$n"\nprintf "%%s\\n" "$*" >>"%s/node.calls"\nexec "$(cat "%s/real-node")" "$@" <"%s/node.stdin.$n"\n' \
  "$TEST_TMP" "$TEST_TMP" "$TEST_TMP" "$TEST_TMP" "$TEST_TMP" "$TEST_TMP" >"$TEST_TMP/bin/node"
chmod +x "$TEST_TMP/bin/node"

# Sandbox runtime dir: the marker lives under $XDG_RUNTIME_DIR/autopilot/pm-resume/<sid>.json.
if [ -n "${__TEST_OWN_LIVE_DIR:-}" ]; then
  XDG="$__TEST_OWN_LIVE_DIR/xdg"
else
  XDG="$TEST_TMP/xdg"
fi
mkdir -p "$XDG/autopilot/pm-resume"
MARKER_DIR="$XDG/autopilot/pm-resume"
ID="01M7R4PE3RN586XSY3ET1P4YNF"
SEAT_ENV='FLEET_ADDRESS=cookys/testhost/pm--claude' # placeholder host, same as tests/pm-resume-stop.test.js
EXTRA_ENV=   # extra `env VAR=value` pairs for run_wrap (seat identity, opt-out value, …)

run_wrap() { # <json> ; sets NODES, OUT, ERR, RC. Honours $EXTRA_ENV and $ROLLBACK.
  rm -f "$TEST_TMP/node.calls"
  # shellcheck disable=SC2086 # EXTRA_ENV is a fixed list of VAR=value pairs set by this file
  OUT=$(printf '%s' "$1" | env PATH="$TEST_TMP/bin:$PATH" HOME="$HOME" XDG_RUNTIME_DIR="$XDG" \
    FLEET_HOOK_BIN=/nonexistent FLEET_HOOKQ_BIN=/nonexistent \
    CLAUDE_PLUGIN_ROOT="$REPO_ROOT" $EXTRA_ENV ${ROLLBACK:+AUTOPILOT_SH_EARLY_EXIT=0} \
    timeout 20 sh "$WRAP" pm-resume-stop 2>"$TEST_TMP/err.capture")
  RC=$?
  ERR=$(cat "$TEST_TMP/err.capture" 2>/dev/null)
  NODES=0; [ -f "$TEST_TMP/node.calls" ] && NODES=$(wc -l <"$TEST_TMP/node.calls" | tr -d ' ')
}
stop_payload() { printf '{"hook_event_name":"Stop","session_id":"%s","transcript_path":"%s"}' "$1" "$2"; }
mk_tr() { local f="$TEST_TMP/tr-$RANDOM.jsonl"; printf '%s\n' "$1" >"$f"; printf '%s' "$f"; }
mk_marker() { printf '%s' "$2" >"$MARKER_DIR/$1.json"; }
rm_marker() { rm -f "$MARKER_DIR/$1.json"; }
marker_ok() { [ -r "$MARKER_DIR/$1.json" ]; }
ROLLBACK=

# The marker round-trip must work in this env, or the has-work negative controls would pass vacuously.
# One probe up front: write, read back through the real lib, and require ok:true. The node env carries
# XDG_RUNTIME_DIR exactly like run_wrap's, so the probe and the hook resolve the same marker dir.
PROBE="$TEST_TMP/probe.json"
XDG_RUNTIME_DIR="$XDG" node -e '
const { writeMarker, readMarker } = require(process.argv[1] + "/hooks/lib/pm-resume.js");
writeMarker("probe", { ok: true, ids: [], at: 1 });
const m = readMarker("probe");
process.exit(m && m.ok === true ? 0 : 1);
' "$REPO_ROOT" >/dev/null 2>&1
if [ $? = 0 ]; then ok "marker round-trip works in this sandbox"; else no "marker round-trip broken: the has-work controls cannot be trusted (XDG_RUNTIME_DIR=$XDG)"; fi
rm -f "$MARKER_DIR/probe.json"

# --- skip cases: the payload cannot lead to a reminder, node must not start ---

# 1. reminded marker (the production common path: every Stop after the first reminder of the session).
#    No trailing newline: read returns 1 with the line populated; the skip must still fire.
TR=$(mk_tr '{}')
mk_marker s-reminded "{\"ok\":true,\"ids\":[\"$ID\"],\"reminded\":true}"
run_wrap "$(stop_payload s-reminded "$TR")"
[ "$NODES" = 0 ] && [ -z "$OUT$ERR" ] && ok "reminded marker skips node, silent" || no "reminded marker skips node, silent [nodes=$NODES out=$OUT err=$ERR]"

# 2. opt-out env: exactly false/0/off/no (lowercase)
for v in false 0 off no; do
  rm_marker s-optout
  EXTRA_ENV="AUTOPILOT_PM_RESUME_STOP=$v"
  run_wrap "$(stop_payload s-optout "$TR")"
  EXTRA_ENV=
  [ "$NODES" = 0 ] && [ -z "$OUT$ERR" ] && ok "AUTOPILOT_PM_RESUME_STOP=$v skips node" || no "AUTOPILOT_PM_RESUME_STOP=$v skips node [nodes=$NODES]"
done
# padded value: sh trims exactly like node (v.trim().toLowerCase()) and matches the trimmed word, so a
# padded opt-out skips node just like the bare one. The padding is \r (CR): it is in [:space:] (both
# trim it) but not an IFS character, so the value survives $EXTRA_ENV's word split in run_wrap.
CR=$(printf '\r')
rm_marker s-optpad
EXTRA_ENV="AUTOPILOT_PM_RESUME_STOP=${CR}off${CR}"
run_wrap "$(stop_payload s-optpad "$TR")"
EXTRA_ENV=
[ "$NODES" = 0 ] && [ -z "$OUT$ERR" ] && ok "padded opt-out value skips node (sh trims like node)" || no "padded opt-out value skips node [nodes=$NODES out=$OUT err=$ERR]"

# 3. no session id at all: payload has none AND $CLAUDE_CODE_SESSION_ID is unset/empty
rm_marker s-nosid
run_wrap '{"hook_event_name":"Stop","transcript_path":"'"$TR"'"}'
[ "$NODES" = 0 ] && [ -z "$OUT$ERR" ] && ok "no session id anywhere skips node" || no "no session id anywhere skips node [nodes=$NODES]"
# empty-string session id in the payload + no env fallback: node also sees an empty id ⇒ null
run_wrap '{"hook_event_name":"Stop","session_id":"","transcript_path":"'"$TR"'"}'
[ "$NODES" = 0 ] && ok "empty session_id skips node" || no "empty session_id skips node [nodes=$NODES]"

# 4. CLAUDE_CODE_SESSION_ID fallback: env session id, no payload session_id, reminded marker under it.
# The marker is a valid complete record (the id quoted, so node's own JSON.parse agrees with the sh skip).
TR_E=$(mk_tr '{}')
rm_marker s-envsid
mk_marker s-envsid '{"ok":true,"ids":["'"$ID"'"],"reminded":true}'
EXTRA_ENV='CLAUDE_CODE_SESSION_ID=s-envsid'
run_wrap '{"hook_event_name":"Stop","transcript_path":"'"$TR_E"'"}'
EXTRA_ENV=
[ "$NODES" = 0 ] && ok "CLAUDE_CODE_SESSION_ID reminded marker skips node" || no "CLAUDE_CODE_SESSION_ID reminded marker skips node [nodes=$NODES]"
rm_marker s-envsid

# --- negative controls: "has work to do" MUST reach node and produce the real reminder ---

TR_TOUCHED=$(mk_tr '{"type":"attachment","text":"IN_FLIGHT x"}')

# marker ok + an in-flight id never touched in the transcript → 一張都沒碰過
mk_marker s-haswork "{\"ok\":true,\"ids\":[\"$ID\"],\"at\":1}"
run_wrap "$(stop_payload s-haswork "$TR_TOUCHED")"
[ "$NODES" -ge 1 ] && ok "has-work (untouched ids) reaches node" || no "has-work (untouched ids) reaches node [nodes=$NODES]"
case $ERR in *一張都沒碰過*) ok "has-work reminder text reaches the session";; *) no "has-work reminder text reaches the session [$ERR]";; esac
# the marker must be updated to reminded:true by the real node logic (the sh side never writes markers)
if grep -q '"reminded":true' "$MARKER_DIR/s-haswork.json" 2>/dev/null; then ok "node wrote reminded:true after the reminder"; else no "node wrote reminded:true after the reminder [$(cat "$MARKER_DIR/s-haswork.json" 2>/dev/null)]"; fi
rm_marker s-haswork

# marker ok:false (injection failed) → resume 沒讀到
mk_marker s-failed '{"ok":false,"ids":[]}'
run_wrap "$(stop_payload s-failed "$TR_TOUCHED")"
[ "$NODES" -ge 1 ] && ok "failed-injection marker reaches node" || no "failed-injection marker reaches node [nodes=$NODES]"
case $ERR in *"resume 沒讀到"*) ok "failed-injection reminder text reaches the session";; *) no "failed-injection reminder text reaches the session [$ERR]";; esac
rm_marker s-failed

# marker with a spaces serialisation (`"reminded": true`) — the sh needle is the exact literal, so this
# must NOT skip: node reads it, sees reminded, stays silent. Proves the needle cannot false-skip.
printf '{ "ok": true, "reminded": true }' >"$MARKER_DIR/s-spaced.json"
run_wrap "$(stop_payload s-spaced "$TR_TOUCHED")"
[ "$NODES" -ge 1 ] && [ -z "$OUT$ERR" ] && ok "spaced reminded:true does not false-skip (node decides, silent)" || no "spaced reminded:true does not false-skip [nodes=$NODES out=$OUT err=$ERR]"
rm_marker s-spaced

# truncated marker: holds the `"reminded":true` substring but is not a recognizable complete record
# (missing closing brace) — the sh side must NOT skip on it; node's JSON.parse fails, so node decides.
# (Negative control for the complete-record check: the pre-fix substring check skipped this.)
EXTRA_ENV="$SEAT_ENV"
mk_marker s-trunc '{"ok":true,"ids":['"$ID"'],"reminded":true'
run_wrap "$(stop_payload s-trunc "$TR_TOUCHED")"
EXTRA_ENV=
[ "$NODES" -ge 1 ] && ok "truncated marker (no closing brace) delegates to node" || no "truncated marker (no closing brace) delegates to node [nodes=$NODES]"
rm_marker s-trunc

# no marker on a fleet seat → 沒有記錄到 fleet pm resume (seat from FLEET_ADDRESS)
rm_marker s-noseat
EXTRA_ENV="$SEAT_ENV"
run_wrap "$(stop_payload s-noseat "$TR_TOUCHED")"
EXTRA_ENV=
[ "$NODES" -ge 1 ] && ok "no marker + fleet seat reaches node" || no "no marker + fleet seat reaches node [nodes=$NODES]"
case $ERR in *"沒有記錄到 fleet pm resume"*) ok "no-injection reminder text reaches the session";; *) no "no-injection reminder text reaches the session [$ERR]";; esac

# no marker, no seat (no FLEET_ADDRESS): node runs (whoami cap) and stays silent — the sh side cannot
# prove seatlessness without a fork, so this is a doubt case: it MUST reach node.
rm_marker s-noseat2
run_wrap "$(stop_payload s-noseat2 "$TR_TOUCHED")"
[ "$NODES" -ge 1 ] && ok "no marker + no seat still reaches node (doubt case)" || no "no marker + no seat still reaches node [nodes=$NODES]"
[ -z "$OUT$ERR" ] && ok "no marker + no seat stays silent" || no "no marker + no seat stays silent [$OUT$ERR]"

# hand-run `fleet pm resume` in the transcript with no marker: node runs, sees the manual resume, silent.
TR_MANUAL=$(mk_tr '{"type":"assistant","message":{"content":[{"type":"tool_use","input":{"command":"fleet pm resume --seat pm--claude --role pm"}}]}}')
rm_marker s-manual
EXTRA_ENV="$SEAT_ENV"
run_wrap "$(stop_payload s-manual "$TR_MANUAL")"
EXTRA_ENV=
[ "$NODES" -ge 1 ] && ok "manual-resume transcript reaches node" || no "manual-resume transcript reaches node [nodes=$NODES]"
[ -z "$OUT$ERR" ] && ok "manual-resume seat stays silent" || no "manual-resume seat stays silent [$OUT$ERR]"

# --- stdin byte-exact replay: a has-work payload reaching node must arrive unchanged (trailing newline kept) ---
rm -f "$TEST_TMP/node.calls" "$TEST_TMP"/node.stdin.*
mk_marker s-replay '{"ok":false,"ids":[]}'
REPLAY_BASE=$(printf '{"hook_event_name":"Stop","session_id":"s-replay","transcript_path":"%s"}' "$TR_TOUCHED")
# original payload: the base line plus its trailing newline (the $() above stripped it)
printf '%s\n' "$REPLAY_BASE" >"$TEST_TMP/replay.orig"
printf '%s\n' "$REPLAY_BASE" |
  env PATH="$TEST_TMP/bin:$PATH" HOME="$HOME" XDG_RUNTIME_DIR="$XDG" \
    FLEET_HOOK_BIN=/nonexistent FLEET_HOOKQ_BIN=/nonexistent \
    CLAUDE_PLUGIN_ROOT="$REPO_ROOT" \
    timeout 20 sh "$WRAP" pm-resume-stop 2>"$TEST_TMP/err.capture" >/dev/null
ERR=$(cat "$TEST_TMP/err.capture" 2>/dev/null)
# the real hook ran on the replayed bytes: the failed-injection reminder proves it saw the payload
case $ERR in *"resume 沒讀到"*) ok "stdin replayed byte-exact to node";; *) no "stdin replayed byte-exact to node [$ERR]";; esac
# the stub captured the stdin node actually received: it must equal the original payload byte-for-byte
# (the reminder text alone cannot detect a lost trailing newline — JSON.parse ignores it)
if [ -f "$TEST_TMP/node.stdin.1" ] && cmp -s "$TEST_TMP/node.stdin.1" "$TEST_TMP/replay.orig"; then
  ok "node received the original stdin bytes (trailing newline kept)"
else
  no "node received the original stdin bytes (trailing newline kept) [captured: $(ls "$TEST_TMP"/node.stdin.* 2>/dev/null | tr '\n' ' ')]"
fi
# same byte-exactness without a trailing newline (read fails on the final chunk; the tail is replayed verbatim).
# re-arm the marker: the run above made node write reminded:true, which would silence the second one.
rm -f "$TEST_TMP/node.calls" "$TEST_TMP"/node.stdin.*
mk_marker s-replay '{"ok":false,"ids":[]}'
printf '%s' "$REPLAY_BASE" >"$TEST_TMP/replay.orig"
printf '%s' "$REPLAY_BASE" |
  env PATH="$TEST_TMP/bin:$PATH" HOME="$HOME" XDG_RUNTIME_DIR="$XDG" \
    FLEET_HOOK_BIN=/nonexistent FLEET_HOOKQ_BIN=/nonexistent \
    CLAUDE_PLUGIN_ROOT="$REPO_ROOT" \
    timeout 20 sh "$WRAP" pm-resume-stop 2>"$TEST_TMP/err.capture" >/dev/null
ERR=$(cat "$TEST_TMP/err.capture" 2>/dev/null)
if [ -f "$TEST_TMP/node.stdin.1" ] && cmp -s "$TEST_TMP/node.stdin.1" "$TEST_TMP/replay.orig"; then
  ok "unterminated stdin replayed byte-exact to node"
else
  no "unterminated stdin replayed byte-exact to node [captured: $(ls "$TEST_TMP"/node.stdin.* 2>/dev/null | tr '\n' ' ')]"
fi
case $ERR in *"resume 沒讀到"*) ok "unterminated payload still produces the reminder";; *) no "unterminated payload still produces the reminder [$ERR]";; esac
rm_marker s-replay

# --- rollback switch: AUTOPILOT_SH_EARLY_EXIT=0 keeps every call on node, even the skip cases ---
ROLLBACK=1
mk_marker s-rb "{\"ok\":true,\"ids\":[\"$ID\"],\"reminded\":true}"
run_wrap "$(stop_payload s-rb "$TR_TOUCHED")"
[ "$NODES" -ge 1 ] && ok "rollback switch keeps the node path on a skip case" || no "rollback switch keeps the node path on a skip case [nodes=$NODES]"
rm_marker s-rb
ROLLBACK=

# --- no residue: the replay temp file is unlinked on every skip exit ---
before=$(ls "${TMPDIR:-/tmp}"/fleet-hook-replay.* 2>/dev/null | wc -l)
mk_marker s-rb2 '{"reminded":true}'
run_wrap "$(stop_payload s-rb2 "$TR_TOUCHED")"
rm_marker s-rb2
after=$(ls "${TMPDIR:-/tmp}"/fleet-hook-replay.* 2>/dev/null | wc -l)
[ "$before" = "$after" ] && ok "skip exit leaves no replay residue" || no "skip exit leaves no replay residue (before=$before after=$after)"

finalize_test