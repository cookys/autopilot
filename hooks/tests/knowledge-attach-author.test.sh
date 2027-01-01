#!/usr/bin/env bash
# fast-gate: full-only (end-to-end dispatch runs; runs in post-merge-suite only)
# suite-timeout-secs: 900
# knowledge-attach-author.test.sh — dispatch-author.sh joins the knowledge-lookup attach
# (Fleet-Task 01MAKR8EC7GDBWZSNM3TE6X9GZ): a target repo that ships scripts/knowledge-lookup.py
# gets one prior-art lookup appended to the authoring brief before the outbound scan, under the
# SAME engine allowlist and the SAME mechanics dispatch-hetero.sh already uses
# (scripts/lib/knowledge-attach.sh). All cases here are sandboxed: a throwaway git repo, a fake
# engine, a scratch TMPDIR, no network; fake keys are assembled from parts at run time.
#
#   (1) local_attach_received — a LOCAL seat (--runner local, LOCAL_RUNNER=1, glm_local on the
#       listed-endpoint roster) receives the marker + the lookup output, the manifest records
#       knowledge_lookup.result=attached, the claude argv disables web search, and no
#       dispatch-author-knowledge-prompt-* temp survives the run.
#   (2) cn_cloud_never — grok with a Kimi model id is outside the allowlist: the lookup script
#       runs 0 times, the manifest records engine_not_allowed, and the dispatch still completes
#       with the original brief (authored).
#   (3) brief_secret_blocked — a key in the brief blocks the WHOLE dispatch exactly as before:
#       0 lookups, 0 engine runs, and the refusal (line numbers included) is byte-identical on
#       three paths — allowlisted engine with the lookup script present, allowlisted engine
#       without it, and a disallowed engine (which never pre-scans). The named line number is
#       the key's line in the wrapped prompt the engine would have received.
#   (4) lookup_secret_dropped — a key in the LOOKUP OUTPUT drops the attachment only: the
#       dispatch runs (authored), the manifest records scan_hit, the engine receives the
#       original brief with no marker and no key material, the lookup ran exactly once.
#   (5) lookup_degraded_never — lookup too slow (>2s), output one byte over the cap, broken
#       script, and a repo without the script: no attachment, dispatch proceeds; the manifest
#       records timeout / too_large / skipped(lookup_failed) / absent.
#   (6) switch_engine_rejudge — the first (allowlisted, local) engine fails after receiving the
#       attachment; the follow-up dispatch onto a disallowed engine re-judges and its brief
#       carries NO attachment.
#   (7) norepo_local_attach — NO --repo-root: the caller's cwd checkout is the lookup repo;
#       the local seat receives the attachment and the manifest records attached.
#
# The dispatches are independent (own repo, runs dir, TMPDIR) and run in the background
# together; the switch case runs after its first leg. Assertions stay in the main shell.
# The sealed fixture repins TMPDIR before TEST_tmp allocation and provides the fake bwrap
# the --runner local case needs (real bwrap cannot start inside this sandbox).
. "$(dirname "$0")/lib/sealed-fixture.sh"
# Never the real library (lib/knowledge-library.js runs `fleet library`).
export FLEET_LIBRARY_STORE="${TMPDIR:-/tmp}/kl-no-library.$$.jsonl" FLEET_LIBRARY_NO_HUB=1
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
unset AUTOPILOT_SESSION_ID CLAUDE_CODE_SESSION_ID AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID \
  AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT \
  AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH EVIDENCE_NOTES_PATH \
  AUTOPILOT_EVIDENCE_NOTES 2>/dev/null || true
export AUTOPILOT_STRIKE_WRITER=off AUTOPILOT_DISPATCH_END_SWEEP=0 DISPATCH_QUIET=1
export AUTOPILOT_TEST_CN_GATE_OFF=1
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
export WORKER_MOUNT_FORCE_MODE=no_root
export ENGINE_CAPABILITY_DIR="$(mktemp -d "$TEST_TMP/cap.XXXXXX")"
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"
mkdir -p "$AUTOPILOT_SESSION_MODE_DIR"

SCRIPT="$REPO_ROOT/scripts/dispatch-author.sh"

last_json() { printf '%s\n' "$1" | grep '^{' | tail -n 1; }
jget() { # <dotted-key> — JSON (one object) on stdin
  node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const o=JSON.parse(s);let v=o;for(const k of process.argv[1].split("."))v=v?.[k];process.stdout.write(v===undefined||v===null?"":String(v))}catch{}})' "$1";
}
out_status() { # <out-json-file> — the dispatch result's status field
  last_json "$(cat "$1" 2>/dev/null)" | jget status
}
manifest_file() { # <runs-dir> — the one manifest the run wrote
  ls "$1"/*.manifest.json 2>/dev/null | head -n 1
}
manifest_get() { # <runs-dir> <dotted-key>
  local mf; mf="$(manifest_file "$1")"
  [ -n "$mf" ] || { echo "manifest_get: no manifest in $1" >&2; return 1; }
  node -e 'const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));let v=o;for(const k of process.argv[2].split("."))v=v?.[k];process.stdout.write(v===undefined||v===null?"":String(v))' "$mf" "$2"
}

# setup_repo <dir> <mode:py|secret|sleep|broken|capover|-> — fresh git repo; with a lookup
# mode, commit a minimal scripts/knowledge-lookup.py (regular file, HEAD-identical: the attach
# contract) whose output the mode picks. Every run appends one line to lookup-runs.log in the
# repo root, so a case can assert the script ran 0 or N times.
setup_repo() {
  local dir="$1" lookup="$2"
  mkdir -p "$dir"
  git -C "$dir" init -q -b develop
  git -C "$dir" config user.email t@t; git -C "$dir" config user.name t
  case "$lookup" in
    py|secret|sleep|broken|capover)
      mkdir -p "$dir/scripts"
      {
        printf 'import sys, time\n'
        printf '# Prior-art probe: the brief path is argv[1]; the output is plain prose on stdout.\n'
        printf '# Every run appends one line to the run log (cwd is the repo root).\n'
        printf 'open("lookup-runs.log", "a").write("run\\n")\n'
        printf 'MODE = "%s"\n' "$lookup"
        printf 'if MODE == "secret":\n'
        printf '    print("AKIA" + "IOSF" + "ODNN" + "7EXA" + "MPLE" + "4321")\n'
        printf 'elif MODE == "sleep":\n'
        printf '    time.sleep(5); print("slow prior-art sweep")\n'
        printf 'elif MODE == "broken":\n'
        printf '    sys.stderr.write("boom\\n"); sys.exit(7)\n'
        printf 'elif MODE == "capover":\n'
        printf '    sys.stdout.write("x" * 16385)\n'
        printf 'else:\n'
        printf '    print("Prior-art sweep: no earlier implementation of this task exists in this repo.")\n'
      } > "$dir/scripts/knowledge-lookup.py"
      ;;
  esac
  echo base > "$dir/base.txt"
  git -C "$dir" add -A
  git -C "$dir" commit -q -m base
}

mk_brief() { # <file> [extra-line] — a two-line brief
  { printf 'add a file\n'; printf '%s\n' "${2:-SCOPE: only feature.txt.}"; } > "$1"
}
BRIEF="$TEST_TMP/brief.txt"; mk_brief "$BRIEF"
# Fake AWS-shaped key assembled from parts (no full literal in any file); it sits on the
# brief's SECOND line, so the wrapped-prompt line number is the wrap-header lines + 2.
KEY_BRIEF="$TEST_TMP/brief-key.txt"
# (assembled from parts at run time so no full literal sits in any file)
{ printf 'add a file\n'; printf 'deploy key %s for tonight\n' "AKIA""IOSF""ODNN""7EXA""MPLE""4321"; } > "$KEY_BRIEF"

# run_local <runs> <ktmp> <bin-dir> <repo> <prompt> [extra author args...] — one inline local
# seat dispatch (the listed-endpoint glm_local wiring); TMPDIR is the case's own <ktmp> dir.
run_local() {
  local runs="$1" ktmp="$2" bin="$3" repo="$4" pf="$5"; shift 5
  mkdir -p "$runs" "$ktmp"
  (cd "$repo" && \
    PATH="$bin:$PATH" HOME="$TEST_TMP/home" \
    TMPDIR="$ktmp" AUTOPILOT_DISPATCH_RUNS_DIR="$runs" \
    AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off AUTOPILOT_LANE=kt-local \
    AUTOPILOT_ENDPOINTS_ENV="$ktmp/no-endpoints.env" \
    AUTOPILOT_GATEWAY_TOKEN_DIR="$ktmp/gw-tokens" \
    AUTOPILOT_ENDPOINT_GLM_LOCAL_URL="http://127.0.0.1:9" \
    AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN="fake-kt-token" \
    AUTOPILOT_ENDPOINT_GLM_LOCAL_TRANSPORT=plaintext-private \
    env -u AUTOPILOT_FLEET_TASK -u HETERO_FLEET_TASK_ID \
    "$SCRIPT" --runner local  --model GLM-5.3-Flash \
    --repo-root "$repo" --timeout 30s --context-window off \
    --prompt-file "$pf" --endpoint glm_local "$@" >"$runs/out.json" 2>"$runs/stderr")
}
# run_grok <runs> <ktmp> <stub> <repo> <model> <prompt> [extra...] — one inline grok dispatch
# (grok is NOT on the attach allowlist: its CLI cannot record the request it sends).
run_grok() {
  local runs="$1" ktmp="$2" stub="$3" repo="$4" model="$5" pf="$6"; shift 6
  mkdir -p "$runs" "$ktmp"
  (cd "$repo" && \
    TMPDIR="$ktmp" AUTOPILOT_DISPATCH_RUNS_DIR="$runs" HOME="$TEST_TMP/home" \
    env -u AUTOPILOT_FLEET_TASK -u HETERO_FLEET_TASK_ID \
    "$SCRIPT" --runner grok  --model "$model" \
    --bin "$stub" --effort low --repo-root "$repo" --timeout 30s --context-window off \
    --prompt-file "$pf" "$@" >"$runs/out.json" 2>"$runs/stderr")
}

# run_local_norepo <runs> <ktmp> <bin-dir> <repo> <prompt> [extra author args...] — run_local
# WITHOUT --repo-root: the rail never moves, so the cwd checkout is the lookup's repo.
run_local_norepo() {
  local runs="$1" ktmp="$2" bin="$3" repo="$4" pf="$5"; shift 5
  mkdir -p "$runs" "$ktmp"
  (cd "$repo" && \
    PATH="$bin:$PATH" HOME="$TEST_TMP/home" \
    TMPDIR="$ktmp" AUTOPILOT_DISPATCH_RUNS_DIR="$runs" \
    AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off AUTOPILOT_LANE=kt-local \
    AUTOPILOT_ENDPOINTS_ENV="$ktmp/no-endpoints.env" \
    AUTOPILOT_GATEWAY_TOKEN_DIR="$ktmp/gw-tokens" \
    AUTOPILOT_ENDPOINT_GLM_LOCAL_URL="http://127.0.0.1:9" \
    AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN="fake-kt-token" \
    AUTOPILOT_ENDPOINT_GLM_LOCAL_TRANSPORT=plaintext-private \
    env -u AUTOPILOT_FLEET_TASK -u HETERO_FLEET_TASK_ID \
    "$SCRIPT" --runner local  --model GLM-5.3-Flash \
    --timeout 30s --context-window off \
    --prompt-file "$pf" --endpoint glm_local "$@" >"$runs/out.json" 2>"$runs/stderr")
}

# Local claude stand-in: stdin IS the full prompt. Captures it, echoes a clean AUTHOR frame
# (mode ok) or dies after the capture (mode fail). Records its argv for the web-tool asserts.
kt_local_bin() { # <bin-dir> <capture-file> <argv-file> <mode:ok|fail>
  local bin="$1" cap="$2" argv="$3" mode="$4"
  sealed_fixture_install "$bin"
  local reap log
  reap="$(printf '%q' "$bin/sealed-fixture-reap-own-bridge")"
  log="$(printf '%q' "$bin/.sealed-fixture-bridge-pids")"
  cat > "$bin/claude" <<EOF
#!/usr/bin/env bash
__sf_reap=$reap
__sf_log=$log
trap '"\$__sf_reap" "\$__sf_log"' EXIT
printf '%s\n' "\$@" > $argv
prompt="\$(cat || true)"
printf '%s\n' "\$prompt" >> $cap
begin="\$(printf '%s\n' "\$prompt" | grep -E '^<<<AUTOPILOT-AUTHOR-[0-9a-f]{32}>>>\$' | head -n1)"
end="\$(printf '%s\n' "\$prompt" | grep -E '^<<<AUTOPILOT-END-[0-9a-f]{32}>>>\$' | head -n1)"
if [ "$mode" = "fail" ]; then
  echo 'local stub: quota exceeded for this account' >&2
  exit 1
fi
if [ -n "\$begin" ] && [ -n "\$end" ]; then
  printf '%s\nauthored body\n%s\n' "\$begin" "\$end"
else
  echo "authored body"
fi
EOF
  chmod +x "$bin/claude"
}

# grok stand-in: --prompt-file carries the wrapped prompt; capture it and echo a clean frame.
kt_grok_stub() { # <path> <capture-file>
  local path="$1" cap="$2"
  cat > "$path" <<EOF
#!/usr/bin/env bash
if [ "\${1:-}" = "--version" ]; then echo "grok 0.0.0-test"; exit 0; fi
prompt=""; cwd="."
while [ \$# -gt 0 ]; do case "\$1" in --prompt-file) prompt="\$2"; shift 2 ;; --cwd) cwd="\$2"; shift 2 ;; *) shift ;; esac; done
cat "\$prompt" >> $cap
begin="\$(grep -E '^<<<AUTOPILOT-AUTHOR-[0-9a-f]{32}>>>\$' "\$prompt" | head -n1)"
end="\$(grep -E '^<<<AUTOPILOT-END-[0-9a-f]{32}>>>\$' "\$prompt" | head -n1)"
cd "\$cwd" || exit 1
if [ -n "\$begin" ] && [ -n "\$end" ]; then
  printf '%s\nauthored body\n%s\n' "\$begin" "\$end"
else
  echo "authored body"
fi
exit 0
EOF
  chmod +x "$path"
  printf '%s' "$path"
}

# ── case fixtures ──────────────────────────────────────────────────────────────
declare -A CASE_PID=()
start() { # <case> <cmd...> — run one dispatch in the background; stdout and rc land in files.
  local c="$1"; shift
  ( "$@"; echo "$?" >"$TEST_TMP/$c.rc" ) &
  CASE_PID[$c]=$!
}
collect() {
  [ -n "${CASE_PID[$1]:-}" ] || fail "collect $1: no such case was started"
  wait "${CASE_PID[$1]:-0}" 2>/dev/null || true
}
# (1) local attach
R1="$TEST_TMP/c1"; setup_repo "$R1/repo" py
CAP1="$TEST_TMP/captured-c1.txt"; : > "$CAP1"
ARGV1="$TEST_TMP/c1-claude.argv"
BIN1="$TEST_TMP/bin-c1"; kt_local_bin "$BIN1" "$CAP1" "$ARGV1" ok
start c1 run_local "$R1/runs" "$R1/tmp" "$BIN1" "$R1/repo" "$BRIEF"

# (2) grok + Kimi model id: engine outside the allowlist
R2="$TEST_TMP/c2"; setup_repo "$R2/repo" py
CAP2="$TEST_TMP/captured-c2.txt"; : > "$CAP2"
STUB2="$(kt_grok_stub "$TEST_TMP/grok-c2" "$CAP2")"
start c2 run_grok "$R2/runs" "$R2/tmp" "$STUB2" "$R2/repo" kimi-k2.5 "$BRIEF"

# (3) key in the brief: three blocked paths, one refusal message
R3A="$TEST_TMP/c3a"; setup_repo "$R3A/repo" py
CAP3A="$TEST_TMP/captured-c3a.txt"; : > "$CAP3A"
BIN3A="$TEST_TMP/bin-c3a"; kt_local_bin "$BIN3A" "$CAP3A" "$TEST_TMP/c3a.argv" ok
start c3a run_local "$R3A/runs" "$R3A/tmp" "$BIN3A" "$R3A/repo" "$KEY_BRIEF"
R3B="$TEST_TMP/c3b"; setup_repo "$R3B/repo" -        # no lookup script at all
CAP3B="$TEST_TMP/captured-c3b.txt"; : > "$CAP3B"
BIN3B="$TEST_TMP/bin-c3b"; kt_local_bin "$BIN3B" "$CAP3B" "$TEST_TMP/c3b.argv" ok
start c3b run_local "$R3B/runs" "$R3B/tmp" "$BIN3B" "$R3B/repo" "$KEY_BRIEF"
R3C="$TEST_TMP/c3c"; setup_repo "$R3C/repo" py       # grok never pre-scans: plain scan path
CAP3C="$TEST_TMP/captured-c3c.txt"; : > "$CAP3C"
STUB3C="$(kt_grok_stub "$TEST_TMP/grok-c3c" "$CAP3C")"
start c3c run_grok "$R3C/runs" "$R3C/tmp" "$STUB3C" "$R3C/repo" kimi-k2.5 "$KEY_BRIEF"

# (4) key in the lookup OUTPUT: attachment dropped, dispatch proceeds
R4="$TEST_TMP/c4"; setup_repo "$R4/repo" secret
CAP4="$TEST_TMP/captured-c4.txt"; : > "$CAP4"
BIN4="$TEST_TMP/bin-c4"; kt_local_bin "$BIN4" "$CAP4" "$TEST_TMP/c4-claude.argv" ok
start c4 run_local "$R4/runs" "$R4/tmp" "$BIN4" "$R4/repo" "$BRIEF"

# (5) degraded lookups: too slow / too large / broken / absent
for _d in sleep broken capover noscript; do
  case "$_d" in
    sleep)    _mode="sleep";  _want="timeout" ;;
    broken)   _mode="broken"; _want="skipped" ;;
    capover)  _mode="capover"; _want="too_large" ;;
    noscript) _mode="-";      _want="absent" ;;
  esac
  _R="$TEST_TMP/c5-$_d"; setup_repo "$_R/repo" "$_mode"
  _CAP="$TEST_TMP/captured-c5-$_d.txt"; : > "$_CAP"
  _BIN="$TEST_TMP/bin-c5-$_d"; kt_local_bin "$_BIN" "$_CAP" "$TEST_TMP/c5-$_d-claude.argv" ok
  eval "run_c5_$_d() { run_local \"$_R/runs\" \"$_R/tmp\" \"$_BIN\" \"$_R/repo\" \"\$BRIEF\"; }"
  start "c5-$_d" "run_c5_$_d"
  eval "C5_WANT_${_d}='$_want'"
done
unset _d _mode _want _R _CAP _BIN

# ── (6) switch: first engine (local, allowed) fails; the follow-up dispatch onto a
#        disallowed engine re-judges and receives NO attachment. Sequential pair. ──
R6="$TEST_TMP/c6"; setup_repo "$R6/repo" py
CAP6A="$TEST_TMP/captured-c6a.txt"; : > "$CAP6A"
BIN6="$TEST_TMP/bin-c6"; kt_local_bin "$BIN6" "$CAP6A" "$TEST_TMP/c6-claude.argv" fail
run_local "$R6/runs-a" "$R6/tmp-a" "$BIN6" "$R6/repo" "$BRIEF" >"$R6/rc-a" 2>&1 || true
CAP6B="$TEST_TMP/captured-c6b.txt"; : > "$CAP6B"
STUB6B="$(kt_grok_stub "$TEST_TMP/grok-c6b" "$CAP6B")"
run_grok "$R6/runs-b" "$R6/tmp-b" "$STUB6B" "$R6/repo" kimi-k2.5 "$BRIEF" >"$R6/rc-b" 2>&1 || true

# ── (7) no --repo-root: the cwd checkout is the lookup repo ────────────────────
R7="$TEST_TMP/c7"; setup_repo "$R7/repo" py
CAP7="$TEST_TMP/captured-c7.txt"; : > "$CAP7"
ARGV7="$TEST_TMP/c7-claude.argv"
BIN7="$TEST_TMP/bin-c7"; kt_local_bin "$BIN7" "$CAP7" "$ARGV7" ok
start c7 run_local_norepo "$R7/runs" "$R7/tmp" "$BIN7" "$R7/repo" "$BRIEF"

# ── assertions (main shell, after the wait) ───────────────────────────────────

collect c1
assert_eq "$(out_status "$R1/runs/out.json")" "authored" "(1) local attach dispatch exit ($(tail -c 300 "$R1/runs/stderr" 2>/dev/null | tr '\n' ' '))"
assert_eq "$(manifest_get "$R1/runs" knowledge_lookup.result 2>/dev/null)" "attached" "(1) manifest records attached"
assert_contains "$(cat "$CAP1" 2>/dev/null)" "<!-- knowledge-lookup -->" "(1) engine received the attachment marker"
assert_contains "$(cat "$CAP1" 2>/dev/null)" "Prior-art sweep" "(1) engine received the lookup output"
assert_contains "$(cat "$CAP1" 2>/dev/null)" "add a file" "(1) engine still received the original brief"
assert_contains "$(cat "$ARGV1" 2>/dev/null)" "--disallowedTools" "(1) attached claude argv disables web tools"
assert_contains "$(cat "$ARGV1" 2>/dev/null)" "WebSearch,WebFetch" "(1) web search AND fetch are named"
KL_LEFTOVER="$(find "$R1/tmp" -name 'dispatch-author-knowledge-prompt-*' 2>/dev/null | wc -l)"
assert_eq "$KL_LEFTOVER" "0" "(1) no knowledge prompt temp survives the run"

collect c2
assert_eq "$(out_status "$R2/runs/out.json")" "authored" "(2) grok dispatch proceeds ($(tail -c 300 "$R2/runs/stderr" 2>/dev/null | tr '\n' ' '))"
assert_eq "$(manifest_get "$R2/runs" knowledge_lookup.result 2>/dev/null)" "engine_not_allowed" "(2) manifest records engine_not_allowed"
[ -f "$R2/repo/lookup-runs.log" ] && C2_LOOKUPS="$(wc -l < "$R2/repo/lookup-runs.log")" || C2_LOOKUPS=0
assert_eq "$C2_LOOKUPS" "0" "(2) the lookup script ran zero times"
assert_contains "$(cat "$CAP2" 2>/dev/null)" "add a file" "(2) engine received the original brief"
assert_not_contains "$(cat "$CAP2" 2>/dev/null)" "knowledge-lookup" "(2) engine received no attachment marker"

collect c3a c3b c3c
# DISPATCH_QUIET mutes the stderr line; the refusal lives in the result's error field.
MSG_A="$(last_json "$(cat "$R3A/runs/out.json" 2>/dev/null)" | jget error)"
MSG_B="$(last_json "$(cat "$R3B/runs/out.json" 2>/dev/null)" | jget error)"
MSG_C="$(last_json "$(cat "$R3C/runs/out.json" 2>/dev/null)" | jget error)"
[ -n "$MSG_A" ] || fail "(3) the allowed-engine blocked run carries no outbound refusal: $(tail -c 300 "$R3A/runs/stderr")"
assert_eq "$MSG_A" "$MSG_B" "(3) refusal identical with and without the lookup script (line numbers included)"
assert_eq "$MSG_A" "$MSG_C" "(3) refusal identical on the disallowed-engine path (no pre-scan)"
[ -f "$R3A/repo/lookup-runs.log" ] && C3A_LOOKUPS="$(wc -l < "$R3A/repo/lookup-runs.log")" || C3A_LOOKUPS=0
assert_eq "$C3A_LOOKUPS" "0" "(3) blocked brief is never queried"
assert_eq "$(wc -l < "$CAP3A" 2>/dev/null || echo 0)" "0" "(3) the engine never ran on a blocked brief"
assert_eq "$(last_json "$(cat "$R3A/runs/out.json")" | jget status 2>/dev/null)" "runner_failed" "(3) blocked dispatch reports runner_failed"
# The named line number is the key's line in the WRAPPED prompt: the wrap header's line count
# comes from the captured (wrapped) prompt case (2) — same non-codex wrap, same brief length.
WRAP_TASK_LINE="$(grep -n 'AUTHORING TASK:' "$CAP2" 2>/dev/null | head -n1 | cut -d: -f1)"
assert_contains "$MSG_A" "第 $((WRAP_TASK_LINE + 2)) 行" "(3) the named line is the key's line in the wrapped prompt ($MSG_A)"

collect c4
assert_eq "$(out_status "$R4/runs/out.json")" "authored" "(4) scan_hit dispatch proceeds"
assert_eq "$(manifest_get "$R4/runs" knowledge_lookup.result 2>/dev/null)" "scan_hit" "(4) manifest records scan_hit"
assert_contains "$(cat "$CAP4" 2>/dev/null)" "add a file" "(4) engine received the original brief"
assert_not_contains "$(cat "$CAP4" 2>/dev/null)" "knowledge-lookup" "(4) no attachment marker in the engine prompt"
assert_not_contains "$(cat "$CAP4" 2>/dev/null)" "AKIA" "$(printf '(4) no key material reaches the engine')"
[ -f "$R4/repo/lookup-runs.log" ] && C4_LOOKUPS="$(wc -l < "$R4/repo/lookup-runs.log")" || C4_LOOKUPS=0
assert_eq "$C4_LOOKUPS" "1" "(4) the lookup ran exactly once"

for _d in sleep broken capover noscript; do
  collect "c5-$_d"
  eval "_want=\"\$C5_WANT_${_d}\""
  _R="$TEST_TMP/c5-$_d"
  _CAP="$TEST_TMP/captured-c5-$_d.txt"
  assert_eq "$(out_status "$_R/runs/out.json")" "authored" "(5:$_d) degraded lookup dispatch proceeds"
  assert_eq "$(manifest_get "$_R/runs" knowledge_lookup.result 2>/dev/null)" "$_want" "(5:$_d) manifest records $_want"
  assert_not_contains "$(cat "$_CAP" 2>/dev/null)" "knowledge-lookup" "(5:$_d) no attachment marker reaches the engine"
done
unset _d _want _R _CAP
# The broken lookup's skip record names the reason (the shared skip shape, fleet 01MAKR8EC7GDBWZSNM3TE6X9GZ).
assert_eq "$(manifest_get "$TEST_TMP/c5-broken/runs" knowledge_lookup.reason 2>/dev/null)" "lookup_failed" "(5:broken) manifest records reason lookup_failed"

assert_contains "$(cat "$CAP6A" 2>/dev/null)" "knowledge-lookup" "(6) the first, allowlisted engine received the attachment"
assert_eq "$(manifest_get "$R6/runs-a" knowledge_lookup.result 2>/dev/null)" "attached" "(6) the first leg records attached"
assert_eq "$(out_status "$R6/runs-a/out.json")" "quota_exhausted" "(6) the first leg failed as staged (a named quota exhaustion)"
assert_not_contains "$(cat "$CAP6B" 2>/dev/null)" "knowledge-lookup" "(6) the fallback engine receives NO attachment"
assert_eq "$(manifest_get "$R6/runs-b" knowledge_lookup.result 2>/dev/null)" "engine_not_allowed" "(6) the fallback leg re-judged the allowlist"
assert_contains "$(cat "$CAP6B" 2>/dev/null)" "add a file" "(6) the fallback engine still receives the brief"

collect c7
assert_eq "$(out_status "$R7/runs/out.json")" "authored" "(7) no-repo-root dispatch proceeds ($(tail -c 300 "$R7/runs/stderr" 2>/dev/null | tr '\n' ' '))"
assert_eq "$(manifest_get "$R7/runs" knowledge_lookup.result 2>/dev/null)" "attached" "(7) manifest records attached"
assert_contains "$(cat "$CAP7" 2>/dev/null)" "<!-- knowledge-lookup -->" "(7) engine received the attachment marker"
assert_contains "$(cat "$CAP7" 2>/dev/null)" "Prior-art sweep" "(7) engine received the lookup output"
assert_contains "$(cat "$CAP7" 2>/dev/null)" "add a file" "(7) engine still received the original brief"

finalize_test
