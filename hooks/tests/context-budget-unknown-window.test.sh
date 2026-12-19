#!/usr/bin/env bash
# context-budget-unknown-window — with no live file and no remembered window, a sub-200K
# RED at 53ddc02f: 10 passed, 4 failed — "FAIL — unknown window 151k: exit 2", "FAIL — no unknown-window text", "FAIL — directive leaked", "FAIL — no additionalContext".
# observation cannot tell a 200K session from a 1M one, so T2 must degrade to an advisory
# (exit 0, no STOP/clear directive). Known windows, observedMax >= 200K and user-explicit
# T2 keep today's behaviour.
set -u

SELF_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SELF_DIR/../.." && pwd)"
HOOK="$REPO_ROOT/hooks/context-budget.js"

TMP="$(mktemp -d "/dev/shm/context-budget-unknown-window-XXXXXX")"
export AUTOPILOT_MANAGED_SETTINGS_FILE="$TMP/.no-managed-settings.json"  # isolate from a host /etc/claude-code
trap 'rm -rf "$TMP"' EXIT

SID="aaaaaaaa-2222-3333-4444-555555555555"
LIVE="$TMP/live"
mkdir -p "$LIVE/context" "$TMP/home"
chmod 0700 "$LIVE"
export AUTOPILOT_LIVE_DIR="$LIVE"
export AUTOPILOT_CONTEXT_BUDGET_DIR="$TMP/state"
export CLAUDE_CODE_SESSION_ID="$SID"
export HOME="$TMP/home"
export AUTOPILOT_CONFIG_FILE="$TMP/home/.autopilot/config.json"  # BL-0181: hooks read this, not just $HOME
unset AUTOPILOT_CONTEXT_BUDGET_T1 AUTOPILOT_CONTEXT_BUDGET_T2 AUTOPILOT_CONTEXT_BUDGET_MODE

PASS=0; FAIL=0
ok()  { PASS=$((PASS+1)); printf 'ok — %s\n' "$1"; }
bad() { FAIL=$((FAIL+1)); printf 'FAIL — %s\n' "$1"; }

TRANSCRIPT="$TMP/transcript.jsonl"
PAYLOAD="{\"transcript_path\":\"$TRANSCRIPT\",\"session_id\":\"$SID\"}"

set_tokens() {  # $1 = cache_read tokens
  printf '{"timestamp":"2026-10-03T08:00:00.000Z","message":{"usage":{"input_tokens":2,"cache_read_input_tokens":%s,"cache_creation_input_tokens":0,"output_tokens":10}}}\n' "$1" > "$TRANSCRIPT"
}
reset_state() { rm -rf "$TMP/state"; rm -f "$LIVE/context/$SID.json"; rm -f "$TMP/home/.autopilot/config.json"; }
run_hook() {
  OUT="$(printf '%s' "$PAYLOAD" | node "$HOOK" 2>"$TMP/err.txt")"; RC=$?
  ERR="$(cat "$TMP/err.txt")"
}

# 1. no live file, no memory, 151k observed -> advisory, exit 0, no STOP
reset_state; set_tokens 151000; run_hook
[ "$RC" = "0" ] && ok "unknown window 151k: exit 0" || bad "unknown window 151k: exit $RC ($ERR)"
case "$ERR" in *"window"*"unknown"*|*"unknown"*"window"*) ok "advisory names the unknown window" ;; *) bad "no unknown-window text: $ERR" ;; esac
case "$ERR" in *"151k"*) ok "advisory gives the token count" ;; *) bad "no token count: $ERR" ;; esac
case "$ERR" in *"STOP"*|*"/clear"*) bad "directive leaked: $ERR" ;; *) ok "no STOP / clear directive" ;; esac
case "$OUT" in *additionalContext*unknown*) ok "advisory also delivered via additionalContext" ;; *) bad "no additionalContext: $OUT" ;; esac
case "$OUT$ERR" in *permissionDecision*) bad "permissionDecision emitted" ;; *) ok "no permissionDecision" ;; esac

# 2. remembered 1M window, 151k -> no T2 at all
reset_state; mkdir -p "$TMP/state"
printf '{"calls":10,"lastT1Call":0,"lastT2Call":0,"lastContext":0,"observedMax":0,"knownWindow":1000000}\n' > "$TMP/state/$SID.json"
set_tokens 151000; run_hook
[ "$RC" = "0" ] && ok "remembered 1M: exit 0" || bad "remembered 1M: exit $RC"
case "$ERR" in *"T2"*|*"STOP"*) bad "remembered 1M fired T2: $ERR" ;; *) ok "remembered 1M: no T2" ;; esac

# 3. explicit t2=150000 -> T2 prompt (exit 0, never a block)
reset_state; mkdir -p "$TMP/home/.autopilot"
printf '{"context_budget":{"t2":150000}}\n' > "$TMP/home/.autopilot/config.json"
set_tokens 151000; run_hook
[ "$RC" = "0" ] && ok "explicit t2: exit 0" || bad "explicit t2: exit $RC ($ERR)"
case "$ERR" in *"/handoff"*) ok "explicit t2: land checklist" ;; *) bad "explicit t2 lost keep-working: $ERR" ;; esac
case "$ERR" in *"/clear"*|*"next session"*|*"new session"*|*"wait"*|*"STOP"*) bad "explicit t2 stop wording: $ERR" ;; *) ok "explicit t2: no stop wording" ;; esac

# 4. observedMax 250k, no live file -> window inferred 1M, but tiers are ABSOLUTE: 250k >= 150k fires T2 directive
reset_state; set_tokens 250000; run_hook
[ "$RC" = "0" ] && ok "observed 250k: absolute T2 exit 0 (no upscaling to 750k)" || bad "observed 250k: exit $RC ($ERR)"
case "$ERR" in *"threshold 150k"*"/handoff"*) ok "observed 250k: land checklist, threshold 150k" ;; *) bad "250k wrong message: $ERR" ;; esac
case "$ERR" in *"/clear"*|*"wait"*|*"STOP"*) bad "observed 250k stop wording: $ERR" ;; *) ok "observed 250k: no stop wording" ;; esac
case "$ERR" in *"window is unknown"*) bad "250k observation proves the window; must not be the unknown advisory: $ERR" ;; *) ok "observed 250k: not the unknown-window advisory" ;; esac
# a 120k observation (below T2, above T1) is only a T1 nudge
reset_state; set_tokens 120000; run_hook
[ "$RC" = "0" ] && ok "observed 120k: exit 0" || bad "observed 120k: exit $RC ($ERR)"

# 5. explicit window override (glm 262144): no live file, 230k tokens
reset_state; set_tokens 230000; AUTOPILOT_CONTEXT_WINDOW=262144 run_hook
[ "$RC" = "0" ] && ok "override 262144 @230k: directive T2 exit 0" || bad "override 262144 @230k: exit $RC ($ERR)"
case "$ERR" in *"/handoff"*) ok "override: land checklist" ;; *) bad "override: no land checklist: $ERR" ;; esac
case "$ERR" in *"window is unknown"*|*"(advisory)"*) bad "override still advisory/unknown: $ERR" ;; *) ok "override: not unknown-window advisory" ;; esac
case "$ERR" in *"AUTOPILOT_CONTEXT_WINDOW"*|*"override"*) ok "override: wording names the override" ;; *) bad "override wording missing: $ERR" ;; esac
case "$ERR" in *"~262k window"*"threshold 212k"*) ok "override: known 262k window, T2 = point - 33k - gap 17k (formula T2 223k is capped)" ;; *) bad "override tiers wrong: $ERR" ;; esac
# negative control: same tokens, no override -> window inferred 1M from observation, absolute 150k threshold
reset_state; set_tokens 230000; run_hook
case "$ERR" in *"~1000k window inferred"*"threshold 150k"*) ok "control: no override @230k infers 1M, threshold 150k" ;; *) bad "control @230k unexpected: $ERR" ;; esac
reset_state; set_tokens 190000; run_hook
[ "$RC" = "0" ] && case "$ERR" in *"window is unknown"*) ok "control: no override @190k stays advisory" ;; *) bad "control not advisory: $ERR" ;; esac || bad "control @190k: exit $RC ($ERR)"
# config key works; env wins over config
reset_state; mkdir -p "$TMP/home/.autopilot"
printf '{"context_budget":{"window":262144}}\n' > "$TMP/home/.autopilot/config.json"
set_tokens 230000; run_hook
[ "$RC" = "0" ] && [[ "$ERR" == *"Context budget T2"* ]] && ok "config context_budget.window: directive T2" || bad "config window: exit $RC ($ERR)"
# malformed override ignored (junk, 0, negative): 190k stays advisory
for bad_val in junk 0 -5 1.5; do
  reset_state; set_tokens 190000; AUTOPILOT_CONTEXT_WINDOW="$bad_val" run_hook
  case "$ERR" in *"window is unknown"*) ok "malformed override '$bad_val' ignored" ;; *) bad "malformed override '$bad_val' not ignored (rc $RC): $ERR" ;; esac
done

printf '\n%s passed, %s failed\n' "$PASS" "$FAIL"
[ "$FAIL" = "0" ]
