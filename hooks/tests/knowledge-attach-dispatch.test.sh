#!/usr/bin/env bash
# fast-gate: full-only (end-to-end dispatch runs; runs in post-merge-suite only)
# suite-timeout-secs: 900
# knowledge-attach-dispatch.test.sh — the knowledge-attach prompt temp lives until the whole
# dispatch is done (Fleet-Task 01MAKR8EC7GDBWZSNM3TE6X9GZ), plus the attach allowlist,
# secret-scan and size-cap cases (Fleet-Task 01MAMCNKVWJDNB2WNNX7Q6XH8S).
#
# When the attached lookup IS the brief, PROMPT_FILE == $KNOWLEDGE_PROMPT_FILE when the
# engine starts. If EVIDENCE_NOTES_PATH is set, run_agent first copies PROMPT_FILE into
# another temp (the evidence-notes section appended) and repoints PROMPT_FILE at that
# copy, and the scope check (`write-scope.js scope --brief "$PROMPT_FILE"`, fail closed
# on an unreadable brief) reads the COPY; only when no such copy exists does it read
# this temp directly. Either way the engine-exit path does not track which one the check
# will see, so the temp is uniformly kept until closeout: reaped at the EXIT
# cleanup / by the detached child's tail, never right after the engine. All cases here
# are sandboxed: a throwaway git repo, a fake engine, a scratch TMPDIR, no network.
# grok is not on the attach allowlist (its CLI cannot record the request it sends,
# so a web-search-off claim cannot be shown). Cases that need an attachment use
# codex or the local seat. --resume-session is verified only for grok, so the
# resume case checks that grok still receives the original brief and no search flag.
#
#   (1) attached_then_scope_check_commits — DETACHED dispatch with the lookup attached:
#       the child commits, the manifest records knowledge_lookup=attached, the engine
#       saw the attached content, and no dispatch-hetero-knowledge-prompt-* temp is
#       left behind once the dispatch (parent + detached child) has ended.
#   (2) attached_scope_still_enforced — same attach, inline, engine writes OUT of scope:
#       refused for the scope reason itself, never "could not be read from the brief".
#   (3) packed_prompt_scope_check_commits — no attach (repo without the lookup script),
#       --skill-mode prompt packs the brief into $PACKED_PROMPT_TEMP, scaffold off,
#       inline: the packed round commits.
#
# Allowlist / scan / cap cases (01MAMCNKVWJDNB2WNNX7Q6XH8S). The throwaway repo's committed
# scripts/knowledge-lookup.py appends one line to lookup-runs.log in the repo root on every
# run; the fake engine binaries save the FULL prompt they were handed to baked capture
# files; all data is fake, nothing touches the network, and every original brief is clean.
#   (4) attach_local_received — a LOCAL seat (--runner local, LOCAL_RUNNER=1) receives the
#       marker and the lookup output. This is the listed-endpoint control (b): glm_local
#       is on local-sandbox-endpoints.json, so the attachment still arrives.
#   (4u) attach_local_unlisted_never — --runner local --endpoint minimax (not on that
#       list): the fake engine's captured prompt has no attachment and the manifest
#       records engine_not_allowed. An empty capture is a failure: the engine has to
#       run and the original brief has to arrive.
#   (5) attach_secret_only_dropped — the lookup output carries a fake AWS-shaped key
#       (assembled from parts in the test and the lookup; no full literal in any file):
#       the local dispatch still runs, receives the ORIGINAL brief unchanged, stderr names
#       the secret scan, and no matched content is sent. A China-cloud model on opencode
#       go does not receive it either (engine_not_allowed). The LOCAL seat (dispatched
#       exactly like (4)) gets the same drop, verified on the FULL prompt: byte-identical
#       (after the kt_norm_prompt normalization) to the same local dispatch from the same
#       repo without the lookup script, stderr names the rule on exactly one line, and no
#       part of the fake key appears anywhere.
#   (6) attach_cn_cloud_never — the lookup output is a fake intranet hostname and LAN
#       address; opencode go with Kimi, MiniMax, GLM and DeepSeek ids, one dispatch each:
#       the received prompt has neither the marker nor those strings, the lookup script
#       ran zero times, and the manifest records knowledge_lookup.result engine_not_allowed.
#   (7) attach_unknown_runner_never — the agy runner (not on the allowlist) gets no attach.
#   (8) attach_switch_local_to_cn_removed — a local-endpoint cc-shim dispatch whose endpoint
#       pre-probe is DOWN retreats through the real cloud-fallback path (re-exec from
#       ORIG_ARGS; cloud_fallback_rung configured to a cloud-China rung, kimi): the child
#       re-judges the allowlist, attaches nothing, and the China engine receives the
#       original brief. Under the allowlist the child re-attaches — the case goes red.
#       The China engine's FULL prompt is additionally compared byte-for-byte (cmp after
#       the kt_norm_prompt normalization) against the FULL prompt a direct dispatch onto
#       the same engine receives from the same repo shape WITHOUT the lookup script and
#       the same brief — so nothing but the per-run fields may differ.
#       (8b) a local seat that DID receive the attachment dies with a quota error and the
#       chain retry re-execs onto a China-cloud opencode seat, which gets the original brief.
#   (9) attach_cap_exact_and_over — a lookup output of exactly 16,384 bytes attaches; one
#       byte more does not, and stderr names the exceeds limit.
#   (10) norepo_attached_detached / (11) norepo_absent_empty_lookup_failed — NO --repo-root:
#       the rail never cds, so the caller's cwd checkout IS the lookup repo. (10) detached:
#       the attach arrives and the child's final manifest keeps the same record. (11) a repo
#       without the lookup script records absent, the fixed 沒有找到 paragraph records empty
#       (nothing attaches, the brief rides unchanged), and a lookup that exits non-zero
#       records skipped/lookup_failed — the dispatch proceeds in all three.
#
# The dispatches are independent (own repo, runs dir, TMPDIR) and run in the background
# together: each one is fork-heavy and takes tens of seconds on a busy host. Assertions
# stay in the main shell, after the wait.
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
# The China-cloud cases (opencode go with Kimi/MiniMax/GLM/DeepSeek ids, the kimi fallback
# rung) are refused by the CN dispatch gate for non-public-source work; every fixture here
# is throwaway data, so the gate runs in its test-off mode (same seam as cloud-fallback.test.sh).
export AUTOPILOT_TEST_CN_GATE_OFF=1
export ENGINE_CAPABILITY_DIR="$(mktemp -d "$TEST_TMP/cap.XXXXXX")"
# Ticket-lock namespace pin (the sanctioned test-only override in dispatch-hetero.sh): the
# suite must not create the shipped per-uid default under a shared /tmp.
export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/ticket-locks"; mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"; chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
# Hermetic fleet: the rail's Fleet-Task probe reads $FLEET_BIN; a real host binary would
# answer not_found for the fixture ids and every dispatch would die precondition_failed.
FLEET_STUB="$TEST_TMP/fleet-open"
printf '#!/usr/bin/env bash\nprintf '"'"'{"status":"open"}\\n'"'"'\nexit 0\n' > "$FLEET_STUB"; chmod +x "$FLEET_STUB"
export FLEET_BIN="$FLEET_STUB" AUTOPILOT_FLEET_BIN="$FLEET_STUB"
# The deny sandbox cannot nest inside this suite's own sandbox (same pin as the sibling
# dispatch suites); worker isolation is not the subject of this test.
export AUTOPILOT_NONCLAUDE_HOME_DENY=0

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
LEDGER_SH="$REPO_ROOT/scripts/run-ledger.sh"

# --- fake grok engine stubs (the same response shape the live grok runner parses). The
# capture path is BAKED into the stub: run_worker spawns the worker through `env -i`, so
# only the prompt-file argument and the baked path survive to the stub. ---
mk_stub_kt() { # <path> <capture-file> <body-lines...> → executable stub that appends the
  local path="$1" capture="$2"          # handed prompt file to <capture-file>, then edits
  shift 2                               # the worktree per the body lines
  {
    printf '#!/usr/bin/env bash\n'
    printf 'if [ "${1:-}" = "--version" ]; then echo "grok 0.0.0-test"; exit 0; fi\n'
    printf 'prompt=""; cwd="."\n'
    printf 'while [ $# -gt 0 ]; do case "$1" in --prompt-file) prompt="$2"; shift 2 ;; --cwd) cwd="$2"; shift 2 ;; *) shift ;; esac; done\n'
    printf '[ -n "%s" ] && cat "$prompt" >> "%s"\n' "$capture" "$capture"
    printf 'cd "$cwd" || exit 1\n'
    printf '%s\n' "$@"
    printf "node -e 'process.stdout.write(JSON.stringify({text:\"done\",stopReason:\"EndTurn\"})+\"\\\\n\")'\n"
    printf 'exit 0\n'
  } > "$path"
  chmod +x "$path"
  printf '%s' "$path"
}
# Codex stand-in for cases that used to attach through grok. Prompt is stdin on `exec`.
mk_stub_codex_kt() { # <path> <capture-file> <body-lines...>
  local path="$1" capture="$2"
  shift 2
  {
    printf '#!/usr/bin/env bash\n'
    printf 'case "$*" in\n'
    printf '  *"exec --help"*) printf -- '"'"'--dangerously-bypass-approvals-and-sandbox\\n--dangerously-bypass-hook-trust\\n  -s, --sandbox <MODE>\\n'"'"'; exit 0 ;;\n'
    printf '  *"--version"*) echo "codex-cli 9.9.9 (test stub)"; exit 0 ;;\n'
    printf 'esac\n'
    printf 'case " $* " in *" exec "*) cat >> %q ;; esac\n' "$capture"
    printf '%s\n' "$@"
    printf 'git add -A && git -c user.email=t@t -c user.name=t commit -q -m codex-stub || true\n'
    printf 'exit 0\n'
  } > "$path"
  chmod +x "$path"
  printf '%s' "$path"
}
CAP1="$TEST_TMP/captured-c1.txt"; : > "$CAP1"
STUB_OK="$(mk_stub_kt "$TEST_TMP/grok-ok" "$CAP1" 'echo feature > feature.txt')"
STUB_CODEX_OUTSIDE="$(mk_stub_codex_kt "$TEST_TMP/codex-outside" "$TEST_TMP/captured-c2-unused.txt" 'echo outside > outside.txt')"

last_json() { printf '%s\n' "$1" | grep '^{' | tail -n 1; }
jget() { node -e 'const o=JSON.parse(process.argv[1]);let v=o;for(const k of process.argv[2].split("."))v=v?.[k];process.stdout.write(v===undefined||v===null?"":String(v))' "$1" "$2"; }
manifest_get() { # <runs-dir> <dotted-key>
  local mf; mf="$(ls "$1"/*.manifest.json 2>/dev/null | head -n 1)"
  [ -n "$mf" ] || { echo "manifest_get: no manifest in $1" >&2; return 1; }
  node -e 'const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));let v=o;for(const k of process.argv[2].split("."))v=v?.[k];process.stdout.write(v===undefined||v===null?"":String(v))' "$mf" "$2"
}

# setup_repo <dir> <lookup:py|plain|secret|host|cap|capover|-> — fresh sandbox repo on
# develop. With a lookup mode, commit a minimal scripts/knowledge-lookup.py (regular file,
# HEAD-identical: the attach contract) whose output the mode picks; every run appends one
# line to lookup-runs.log in the repo root, so a case can assert the script ran 0 or N times.
#   py|plain  one prose line (the original fixture)
#   nohit     the lookup's fixed no-hit paragraph (starts 沒有找到; the whole output is
#             that one paragraph) — the attach must record empty and attach nothing
#   fail      writes nothing on stdout and exits 3 — the attach records skipped/lookup_failed
#   secret    a fake AWS-shaped access key, assembled from parts so no full literal
#             appears in this file or the lookup (the scan matches /AKIA[A-Z0-9]{16}/)
#   host      a fake intranet hostname and LAN address (clean for the secret scan: the
#             reverse probe must attach them once the allowlist check is removed)
#   cap       exactly 16,384 bytes on stdout (the cap is "over 16,384 drops")
#   capover   16,385 bytes on stdout (one byte over: nothing attaches)
setup_repo() {
  local dir="$1" lookup="$2"
  mkdir -p "$dir"
  git -C "$dir" init -q -b develop
  git -C "$dir" config user.email t@t; git -C "$dir" config user.name t
  case "$lookup" in
    py|plain|nohit|fail|secret|host|cap|capover)
      mkdir -p "$dir/scripts"
      {
        printf 'import sys\n'
        printf '# Prior-art probe: the brief path is argv[1]; the lookup output is plain prose on stdout.\n'
        printf '# Every run appends one line to the run log (cwd is the repo root).\n'
        printf 'open("lookup-runs.log", "a").write("run\\n")\n'
        printf 'MODE = "%s"\n' "$lookup"
        printf 'if MODE == "nohit":\n'
        printf '    print("沒有找到相關的做法。")\n'
        printf 'elif MODE == "fail":\n'
        printf '    sys.stderr.write("lookup boom\\\\n"); sys.exit(3)\n'
        printf 'elif MODE == "secret":\n'
        printf '    print("AKIA" + "IOSF" + "ODNN" + "7EXA" + "MPLE" + "4321")\n'
        printf 'elif MODE == "host":\n'
        printf '    print("prior-art mirror at build-cache" + ".internal.corp (LAN http://192.0.2.7:8181)")\n'
        printf 'elif MODE == "cap":\n'
        printf '    sys.stdout.write("x" * 16384)\n'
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

# run_inline <repo> <wtp> <stub> <runs> <ktmp> <branch> [extra-flags...]
# One inline (DISPATCH_DETACH=0) dispatch whose TMPDIR (and so the mktemp -t
# dispatch-hetero-knowledge-prompt-* location) is the case's own <ktmp> dir.
run_inline() {
  local repo="$1" wtp="$2" stub="$3" runs="$4" ktmp="$5" branch="$6"
  shift 6
  mkdir -p "$runs" "$wtp" "$ktmp"
  (cd "$repo" && \
    TMPDIR="$ktmp" DISPATCH_DETACH=0 AUTOPILOT_DISPATCH_RUNS_DIR="$runs" \
    env -u AUTOPILOT_FLEET_TASK -u HETERO_FLEET_TASK_ID \
    "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --pin-reason "test fixture" --model grok-4.7 --effort low \
    --grok-bin "$stub" --worktree-parent "$wtp" --context-window off \
    --repo-root "$repo" --scaffold-tier off \
    --branch "$branch" --prompt-file "$BRIEF" "$@" 2>"$runs/dispatch.stderr")
}
run_inline_codex() { # <repo> <wtp> <stub> <runs> <ktmp> <branch>
  local repo="$1" wtp="$2" stub="$3" runs="$4" ktmp="$5" branch="$6"
  mkdir -p "$runs" "$wtp" "$ktmp"
  (cd "$repo" && \
    TMPDIR="$ktmp" DISPATCH_DETACH=0 AUTOPILOT_DISPATCH_RUNS_DIR="$runs" \
    env -u AUTOPILOT_FLEET_TASK -u HETERO_FLEET_TASK_ID \
    "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner codex --pin-reason "test fixture" \
    --model gpt-5.3-codex-spark --effort low --codex-bin "$stub" \
    --worktree-parent "$wtp" --context-window off \
    --repo-root "$repo" --scaffold-tier off \
    --branch "$branch" --prompt-file "$BRIEF" 2>"$runs/dispatch.stderr")
}

# run_inline_norepo <repo> <wtp> <stub> <runs> <ktmp> <branch> — run_inline_codex WITHOUT
# --repo-root: the rail never cds, so the dispatch runs in the caller's cwd (the repo the
# case cd'd into) and the attach must resolve the lookup's repo from that cwd itself.
run_inline_norepo() {
  local repo="$1" wtp="$2" stub="$3" runs="$4" ktmp="$5" branch="$6"
  mkdir -p "$runs" "$wtp" "$ktmp"
  (cd "$repo" && \
    TMPDIR="$ktmp" DISPATCH_DETACH=0 AUTOPILOT_DISPATCH_RUNS_DIR="$runs" \
    env -u AUTOPILOT_FLEET_TASK -u HETERO_FLEET_TASK_ID \
    "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner codex --pin-reason "test fixture" \
    --model gpt-5.3-codex-spark --effort low --codex-bin "$stub" \
    --worktree-parent "$wtp" --context-window off \
    --scaffold-tier off \
    --branch "$branch" --prompt-file "$BRIEF" 2>"$runs/dispatch.stderr")
}

# start <case> <cmd...> — run one dispatch in the background; stdout and rc land in files.
# collect <case> — wait for it, then set OUT / RUN_RC / J.
declare -A CASE_PID=()
start() {
  local c="$1"; shift
  ( "$@" >"$TEST_TMP/$c.out"; echo "$?" >"$TEST_TMP/$c.rc" ) &
  CASE_PID[$c]=$!
}
collect() {
  [ -n "${CASE_PID[$1]:-}" ] || fail "collect $1: no such case was started"
  wait "${CASE_PID[$1]:-0}" 2>/dev/null || true
  OUT="$(cat "$TEST_TMP/$1.out" 2>/dev/null)"
  RUN_RC="$(cat "$TEST_TMP/$1.rc" 2>/dev/null)"
  J="$(last_json "$OUT")"
}

mk_brief() { # <file> — brief body carrying the canonical SCOPE line
  {
    printf 'add a file\n'
    printf 'SCOPE: You may create or modify ONLY these paths: feature.txt.\n'
  } > "$1"
}
BRIEF="$TEST_TMP/brief.txt"; mk_brief "$BRIEF"

# =====================================================================
# (1) attached_then_scope_check_commits: DETACHED dispatch, lookup
# attached, engine edits an in-scope file. The attached temp is the
# detached child's to reap: nothing may survive the dispatch.
# Not codex: a detached codex run that commits is still reported as
# failure (old background-mode bug, fixed elsewhere). Same local seat
# wiring as (e) run_local_detach_web: glm_local / GLM-5.3-Flash.
# =====================================================================
R1="$TEST_TMP/c1"; setup_repo "$R1/repo" py
RUNS1="$R1/runs"; W1="$R1/wts"; KTMP1="$R1/tmp"; mkdir -p "$R1" "$RUNS1" "$W1"
LEDGER1="$R1/ledger.jsonl"; bash "$LEDGER_SH" init --ledger "$LEDGER1" >/dev/null
# Local claude stand-in (same shape as (e)): stdin is the full prompt.
sealed_fixture_install "$R1/bin"
cat > "$R1/bin/claude" <<EOF
#!/usr/bin/env bash
trap '$(printf '%q' "$R1/bin/sealed-fixture-reap-own-bridge") $(printf '%q' "$R1/bin/.sealed-fixture-bridge-pids")' EXIT
cat >> "$CAP1"
echo feature > feature.txt
git add feature.txt
git -c user.email=t@t -c user.name=t commit -q -m local-stub
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
EOF
chmod +x "$R1/bin/claude"
run_detached1() {
  TEST_BIN="$R1/bin"
  cd "$R1/repo" || return 1
  PATH="$TEST_BIN:$PATH" \
  TMPDIR="$KTMP1" DISPATCH_HEARTBEAT_SECS=1 AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS1" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off AUTOPILOT_LANE=kt-local \
  AUTOPILOT_ENDPOINTS_ENV="$KTMP1/no-endpoints.env" \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$KTMP1/gw-tokens" \
  AUTOPILOT_ENDPOINT_GLM_LOCAL_URL="http://127.0.0.1:9" \
  AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN="fake-kt-token" \
  AUTOPILOT_ENDPOINT_GLM_LOCAL_TRANSPORT=plaintext-private \
  env -u AUTOPILOT_FLEET_TASK -u HETERO_FLEET_TASK_ID \
  "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner local --allow-parallel \
    --pin-reason "test fixture" --model GLM-5.3-Flash \
    --worktree-parent "$W1" --repo-root "$R1/repo" --scaffold-tier off \
    --branch feat-attach --prompt-file "$BRIEF" --endpoint glm_local \
    --ledger "$LEDGER1" --run-id kt1 --stage implement \
    >"$RUNS1/wrapper.out" 2>"$RUNS1/wrapper.err"
}
start c1 run_detached1

# =====================================================================
# (2) attached_scope_still_enforced: same attach, inline, the engine
# edits an OUT-of-scope file. The refusal must name the scope breach,
# not a brief the rail itself deleted.
# =====================================================================
R2="$TEST_TMP/c2"; setup_repo "$R2/repo" py
RUNS2="$R2/runs"; W2="$R2/wts"; KTMP2="$R2/tmp"; mkdir -p "$R2"
start c2 run_inline_codex "$R2/repo" "$W2" "$STUB_CODEX_OUTSIDE" "$RUNS2" "$KTMP2" feat-scope

# =====================================================================
# (3) packed_prompt_scope_check_commits: no attach (no lookup script),
# the brief is packed into $PACKED_PROMPT_TEMP (--skill-mode prompt) —
# the packed round must commit with the scope line still in the brief.
# =====================================================================
R3="$TEST_TMP/c3"; setup_repo "$R3/repo" -
RUNS3="$R3/runs"; W3="$R3/wts"; KTMP3="$R3/tmp"; mkdir -p "$R3"
start c3 run_inline "$R3/repo" "$W3" "$STUB_OK" "$RUNS3" "$KTMP3" feat-packed \
  --skill-mode prompt --skill project-lifecycle

# =====================================================================
# Allowlist / scan / cap cases (01MAMCNKVWJDNB2WNNX7Q6XH8S).
# =====================================================================
run_inline_args() { # <repo> <wtp> <runs> <ktmp> <dispatch-args...> — a generic inline
  local repo="$1" wtp="$2" runs="$3" ktmp="$4"; shift 4   # dispatch: the case picks the runner
  mkdir -p "$runs" "$wtp" "$ktmp"
  (cd "$repo" && \
    TMPDIR="$ktmp" DISPATCH_DETACH=0 AUTOPILOT_DISPATCH_RUNS_DIR="$runs" \
    env -u AUTOPILOT_FLEET_TASK -u HETERO_FLEET_TASK_ID \
    "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --pin-reason "test fixture" \
    --worktree-parent "$wtp" --context-window off \
    --repo-root "$repo" --scaffold-tier off "$@" 2>"$runs/dispatch.stderr")
}

# Fake opencode stub: the rail pipes the prompt to the worker's STDIN and probes --version
# through opencode-containment.js. The capture path is baked (run_worker spawns env -i).
mk_stub_oc_kt() { # <path> <capture-file>
  local path="$1" capture="$2"
  {
    printf '#!/usr/bin/env bash\n'
    printf 'if [ "${1:-}" = "--version" ]; then echo "opencode 1.0.0"; exit 0; fi\n'
    printf 'cat >> "%s"\n' "$capture"
    printf 'echo oc-feature > feature.txt\n'
    printf 'git add feature.txt\n'
    printf 'git -c user.email=t@t -c user.name=t commit -q -m oc-stub\n'
    printf 'printf "ok\\n"\n'
  } > "$path"
  chmod +x "$path"
  printf '%s' "$path"
}

# Fake agy stub: the rail wraps it in lib/agy-stream-json.js — the prompt arrives as one
# NDJSON line on STDIN, the result event is read back from STDOUT.
mk_stub_agy_kt() { # <path> <capture-file>
  local path="$1" capture="$2"
  {
    printf '#!/usr/bin/env bash\n'
    printf 'if [ "${1:-}" = "--version" ]; then echo "agy 1.1.10"; exit 0; fi\n'
    printf 'if [ "${1:-}" = "models" ]; then printf "gemini-4-hydrogen-low\\tHydrogen\\n"; exit 0; fi\n'
    printf 'cat >> "%s"\n' "$capture"
    printf 'printf "%%s\\n" '"'"'{"event":"result","result":{"status":"SUCCESS","response":"ok","usage":{"input_tokens":42}}}'"'"'\n'
  } > "$path"
  chmod +x "$path"
  printf '%s' "$path"
}

# Fake kimi stub (--kimi-bin fixture seam): the rail invokes it broker-style —
# `kimi -m <model> -p <prompt text> --output-format text` — so capture every argument.
mk_stub_kimi_kt() { # <path> <capture-file>
  local path="$1" capture="$2"
  {
    printf '#!/usr/bin/env bash\n'
    printf 'if [ "${1:-}" = "--version" ]; then echo "kimi 0.41.0"; exit 0; fi\n'
    printf 'printf "%%s\\n" "$*" >> "%s"\n' "$capture"
    printf 'echo kimi-feature > feature.txt\n'
    printf 'git add feature.txt\n'
    printf 'git -c user.email=t@t -c user.name=t commit -q -m kimi-stub\n'
    printf 'printf "done\\n"\n'
  } > "$path"
  chmod +x "$path"
  printf '%s' "$path"
}

_KT_K1='AKIA'; _KT_K2='IOSFODNN'; _KT_K3='7EXAMPLE4321'   # joined at run time only
FAKE_SECRET_KT="$_KT_K1$_KT_K2$_KT_K3"                      # same value setup_repo's lookup prints
FAKE_HOST_KT='build-cache.internal.corp'
FAKE_LAN_KT='http://192.0.2.7:8181'   # RFC 5737 documentation range

# --- (4) attach_local_received: the LOCAL seat receives the marker and the content ---
R4="$TEST_TMP/c4"; setup_repo "$R4/repo" py
RUNS4="$R4/runs"; W4="$R4/wts"; KTMP4="$R4/tmp"; mkdir -p "$R4" "$RUNS4" "$W4"
TEST_BIN="$TEST_TMP/kt-bin"; mkdir -p "$TEST_BIN"
sealed_fixture_install "$TEST_BIN"
CL_LOCAL_CAP="$TEST_TMP/captured-local.txt"; : > "$CL_LOCAL_CAP"
__sf_reap_q="$(printf '%q' "$TEST_BIN/sealed-fixture-reap-own-bridge")"
__sf_log_q="$(printf '%q' "$TEST_BIN/.sealed-fixture-bridge-pids")"
cat > "$TEST_BIN/claude" <<EOF
#!/usr/bin/env bash
__sf_reap=$__sf_reap_q
__sf_log=$__sf_log_q
trap '"\$__sf_reap" "\$__sf_log"' EXIT
case " \$* " in *" -p "*|*" --disallowedTools "*) printf '%s\n' "\$@" > "$TEST_TMP/c4-claude.argv" ;; esac
cat >> "$CL_LOCAL_CAP"
echo local-feature > feature.txt
git add feature.txt
git -c user.email=t@t -c user.name=t commit -q -m local-stub
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
EOF
chmod +x "$TEST_BIN/claude"
run_local_case() { # <repo> <wtp> <runs> <ktmp> <branch> <prompt-file>
  local repo="$1" wtp="$2" runs="$3" ktmp="$4" branch="$5" pf="$6"
  mkdir -p "$runs" "$wtp" "$ktmp"
  (cd "$repo" && \
    PATH="$TEST_BIN:$PATH" \
    TMPDIR="$ktmp" DISPATCH_DETACH=0 AUTOPILOT_DISPATCH_RUNS_DIR="$runs" \
    AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off AUTOPILOT_LANE=kt-local \
    AUTOPILOT_ENDPOINTS_ENV="$ktmp/no-endpoints.env" \
    AUTOPILOT_GATEWAY_TOKEN_DIR="$ktmp/gw-tokens" \
    AUTOPILOT_ENDPOINT_GLM_LOCAL_URL="http://127.0.0.1:9" \
    AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN="fake-kt-token" \
    AUTOPILOT_ENDPOINT_GLM_LOCAL_TRANSPORT=plaintext-private \
    env -u AUTOPILOT_FLEET_TASK -u HETERO_FLEET_TASK_ID \
    "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner local --allow-parallel \
    --pin-reason "test fixture" --model GLM-5.3-Flash \
    --worktree-parent "$wtp" --repo-root "$repo" --scaffold-tier off \
    --branch "$branch" --prompt-file "$pf" --endpoint glm_local "${@:7}" 2>"$runs/dispatch.stderr")
}
start c4 run_local_case "$R4/repo" "$W4" "$RUNS4" "$KTMP4" feat-local-attach "$BRIEF"

# --- (4u) attach_local_unlisted_never: --runner local --endpoint minimax is not a
#          listed local sandbox endpoint. Same local stub as (4); the attachment must
#          not be in the prompt the stub actually reads. ---
R4U="$TEST_TMP/c4u"; setup_repo "$R4U/repo" py
RUNS4U="$R4U/runs"; W4U="$R4U/wts"; KTMP4U="$R4U/tmp"; mkdir -p "$R4U" "$RUNS4U" "$W4U"
CAP4U="$TEST_TMP/captured-c4u.txt"; : > "$CAP4U"

# --- (5) attach_secret_only_dropped: the local dispatch runs, sends the ORIGINAL brief,
#         stderr names the secret scan; a China-cloud model on opencode go gets none ---
R5="$TEST_TMP/c5"; setup_repo "$R5/repo" secret
RUNS5="$R5/runs"; W5="$R5/wts"; KTMP5="$R5/tmp"; mkdir -p "$R5"
CAP5="$TEST_TMP/captured-c5.txt"; : > "$CAP5"
STUB_SECRET_CODEX="$(mk_stub_codex_kt "$TEST_TMP/codex-secret" "$CAP5" 'echo feature > feature.txt')"
start c5 run_inline_args "$R5/repo" "$W5" "$RUNS5" "$KTMP5" \
  --runner codex --model gpt-5.3-codex-spark --effort low --codex-bin "$STUB_SECRET_CODEX" \
  --branch feat-secret --prompt-file "$BRIEF"

R5B="$TEST_TMP/c5b"; setup_repo "$R5B/repo" secret
RUNS5B="$R5B/runs"; W5B="$R5B/wts"; KTMP5B="$R5B/tmp"; mkdir -p "$R5B"
CAP5B="$TEST_TMP/captured-c5b.txt"; : > "$CAP5B"
STUB_OC="$(mk_stub_oc_kt "$TEST_TMP/opencode-kt" "$CAP5B")"
start c5b run_inline_args "$R5B/repo" "$W5B" "$RUNS5B" "$KTMP5B" \
  --runner opencode --model opencode-go/kimi-k2.5 --opencode-bin "$STUB_OC" \
  --branch feat-oc-secret --prompt-file "$BRIEF"

# (5 local) the LOCAL seat gets the same drop, judged on the FULL prompt: c5c is this
# case's repo shape (secret lookup) and c5d the identical repo WITHOUT the lookup script;
# both are dispatched exactly the way attach_local_received (c4) dispatches, and the
# dropped prompt must be byte-identical to the no-lookup one after kt_norm_prompt.
R5C="$TEST_TMP/c5c"; setup_repo "$R5C/repo" secret
RUNS5C="$R5C/runs"; W5C="$R5C/wts"; KTMP5C="$R5C/tmp"; mkdir -p "$R5C"
R5D="$TEST_TMP/c5d"; setup_repo "$R5D/repo" -
RUNS5D="$R5D/runs"; W5D="$R5D/wts"; KTMP5D="$R5D/tmp"; mkdir -p "$R5D"
CAP5C="$TEST_TMP/captured-c5c.txt"; : > "$CAP5C"
CAP5D="$TEST_TMP/captured-c5d.txt"; : > "$CAP5D"
kt_local_stub_install() { # <bin-dir> <capture-file> [argv-file] — sealed-fixture bin dir + the local
  local bin="$1" cap="$2" argv="${3:-}"             # claude stub that captures its stdin (the FULL
  sealed_fixture_install "$bin"                    # prompt the rail hands the local engine)
  cat > "$bin/claude" <<EOF
#!/usr/bin/env bash
trap '$(printf '%q' "$bin/sealed-fixture-reap-own-bridge") $(printf '%q' "$bin/.sealed-fixture-bridge-pids")' EXIT
$( [ -n "$argv" ] && printf 'case " $* " in *" -p "*|*" --disallowedTools "*) printf '"'"'%%s\\n'"'"' "$@" > %q ;; esac\n' "$argv" )
cat >> "$cap"
echo local-feature > feature.txt
git add feature.txt
git -c user.email=t@t -c user.name=t commit -q -m local-stub
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
EOF
  chmod +x "$bin/claude"
}
ARGV5D="$TEST_TMP/c5d-claude.argv"
kt_local_stub_install "$TEST_TMP/kt-bin-5c" "$CAP5C"
kt_local_stub_install "$TEST_TMP/kt-bin-5d" "$CAP5D" "$ARGV5D"
kt_local_stub_install "$TEST_TMP/kt-bin-4u" "$CAP4U"
run_local_unlisted_case() {
  TEST_BIN="$TEST_TMP/kt-bin-4u"   # start() runs this in a subshell: the override stays local
  local repo="$R4U/repo" wtp="$W4U" runs="$RUNS4U" ktmp="$KTMP4U"
  mkdir -p "$runs" "$wtp" "$ktmp"
  (cd "$repo" && \
    PATH="$TEST_BIN:$PATH" \
    MINIMAX_API_KEY="fake-kt-minimax-key" \
    TMPDIR="$ktmp" DISPATCH_DETACH=0 AUTOPILOT_DISPATCH_RUNS_DIR="$runs" \
    AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off AUTOPILOT_LANE=kt-local \
    AUTOPILOT_ENDPOINTS_ENV="$ktmp/no-endpoints.env" \
    AUTOPILOT_GATEWAY_TOKEN_DIR="$ktmp/gw-tokens" \
    env -u AUTOPILOT_FLEET_TASK -u HETERO_FLEET_TASK_ID \
    "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner local --allow-parallel \
    --pin-reason "test fixture" --model GLM-5.3-Flash \
    --worktree-parent "$wtp" --repo-root "$repo" --scaffold-tier off \
    --branch feat-local-unlisted --prompt-file "$BRIEF" --endpoint minimax \
    2>"$runs/dispatch.stderr")
}
start c4u run_local_unlisted_case
run_local_secret_case() {
  TEST_BIN="$TEST_TMP/kt-bin-5c"   # start() runs this in a subshell: the override stays local
  run_local_case "$R5C/repo" "$W5C" "$RUNS5C" "$KTMP5C" feat-local-secret "$BRIEF"
}
start c5c run_local_secret_case
run_local_plain_case() {
  TEST_BIN="$TEST_TMP/kt-bin-5d"
  run_local_case "$R5D/repo" "$W5D" "$RUNS5D" "$KTMP5D" feat-local-plain "$BRIEF"
}
start c5d run_local_plain_case

# --- (6) attach_cn_cloud_never: opencode go x Kimi/MiniMax/GLM/DeepSeek — no marker,
#         no fake host/LAN strings, the lookup script runs 0 times, engine_not_allowed ---
oc_cn_start() { # <tag> <model> — starts the case; sets C6_LAST_REPO for assertions.
  # No command substitution: start() registers the case pid in the caller's shell.
  local tag="$1" model="$2"
  local r="$TEST_TMP/c6-$tag" cap="$TEST_TMP/captured-c6-$tag.txt"
  C6_LAST_REPO="$r"
  setup_repo "$r/repo" host
  mkdir -p "$r/runs" "$r/wts" "$r/tmp"
  : > "$cap"
  local stub; stub="$(mk_stub_oc_kt "$TEST_TMP/opencode-kt-$tag" "$cap")"
  start "c6-$tag" run_inline_args "$r/repo" "$r/wts" "$r/runs" "$r/tmp" \
    --runner opencode --model "$model" --opencode-bin "$stub" \
    --branch "feat-oc-$tag" --prompt-file "$BRIEF"
}
oc_cn_start kimi opencode-go/kimi-k2.5
oc_cn_start minimax opencode-go/MiniMax-M3
oc_cn_start glm opencode-go/glm-5.3
oc_cn_start deepseek opencode-go/deepseek-v4

# --- (7) attach_unknown_runner_never: agy is not on the allowlist — no attach ---
R7="$TEST_TMP/c7"; setup_repo "$R7/repo" host
RUNS7="$R7/runs"; W7="$R7/wts"; KTMP7="$R7/tmp"; mkdir -p "$R7"
CAP7="$TEST_TMP/captured-c7.txt"; : > "$CAP7"
STUB_AGY="$(mk_stub_agy_kt "$TEST_TMP/agy-kt" "$CAP7")"
start c7 run_inline_args "$R7/repo" "$W7" "$RUNS7" "$KTMP7" \
  --runner agy --model gemini-4-hydrogen-low --agy-bin "$STUB_AGY" \
  --branch feat-agy --prompt-file "$BRIEF"

# --- (8) attach_switch_local_to_cn_removed: a local-endpoint cc-shim dispatch whose
#         endpoint pre-probe is DOWN re-execs through the real cloud-fallback path onto
#         the configured cloud-China rung (kimi); the child re-judges the allowlist and
#         sends the ORIGINAL brief. (The local rail itself has no ran-and-failed re-exec:
#         the pre-probe retreat is the one local->cloud switch dispatch-hetero owns.) ---
R8="$TEST_TMP/c8"; setup_repo "$R8/repo" host
RUNS8="$R8/runs"; W8="$R8/wts"; KTMP8="$R8/tmp"; mkdir -p "$R8" "$RUNS8" "$W8"
CAP8="$TEST_TMP/captured-c8.txt"; : > "$CAP8"
STUB_KIMI="$(mk_stub_kimi_kt "$TEST_TMP/kimi-kt" "$CAP8")"
CFG8="$TEST_TMP/cfg-switch.md"
printf -- '- on_engine_unavailable: cloud-fallback\n- cloud_fallback_rung: kimi-for-coding/low@kimi\n' > "$CFG8"
run_switch_case() { # <repo> <wtp> <runs> <ktmp> <branch> <pf>
  local repo="$1" wtp="$2" runs="$3" ktmp="$4" branch="$5" pf="$6"
  mkdir -p "$runs" "$wtp" "$ktmp"
  (cd "$repo" && \
    REVIEW_LOOP_CONFIG_OVERRIDE="$CFG8" AUTOPILOT_TEST_CN_GATE_OFF=1 \
    AUTOPILOT_KIMI_LOCAL_ALLOW=1 \
    AUTOPILOT_ENDPOINT_PREPROBE=on \
    AUTOPILOT_ENDPOINTS_ENV="$ktmp/no-endpoints.env" \
    AUTOPILOT_ENDPOINT_GPU1_URL="http://127.0.0.1:9" \
    AUTOPILOT_ENDPOINT_GPU1_TOKEN="fake-kt-token" \
    ANTHROPIC_BASE_URL="http://127.0.0.1:9" ANTHROPIC_AUTH_TOKEN="fake-kt-token" \
    TMPDIR="$ktmp" DISPATCH_DETACH=0 AUTOPILOT_DISPATCH_RUNS_DIR="$runs" \
    env -u AUTOPILOT_FLEET_TASK -u HETERO_FLEET_TASK_ID \
    "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner cc-shim --model mini \
    --pin-reason "test fixture" --effort low \
    --worktree-parent "$wtp" --repo-root "$repo" --scaffold-tier off \
    --branch "$branch" --prompt-file "$pf" --endpoint gpu1 --allow-cloud-fallback \
    --kimi-bin "$STUB_KIMI" 2>"$runs/dispatch.stderr")
}
start c8 run_switch_case "$R8/repo" "$W8" "$RUNS8" "$KTMP8" feat-switch-cn "$BRIEF"

# (8 control) the byte-identity baseline for CAP8: the same repo shape WITHOUT the lookup
# script, the same brief, the same engine — the fallback rung's model (kimi-for-coding) —
# dispatched DIRECTLY (no pre-probe, no retreat, no allowlist question).
R8C="$TEST_TMP/c8c"; setup_repo "$R8C/repo" -
RUNS8C="$R8C/runs"; W8C="$R8C/wts"; KTMP8C="$R8C/tmp"; mkdir -p "$R8C" "$RUNS8C" "$W8C"
CAP8C="$TEST_TMP/captured-c8c.txt"; : > "$CAP8C"
STUB_KIMI_CTL="$(mk_stub_kimi_kt "$TEST_TMP/kimi-kt-ctl" "$CAP8C")"
run_switch_ctl() { # <repo> <wtp> <runs> <ktmp> <branch> <pf>
  local repo="$1" wtp="$2" runs="$3" ktmp="$4" branch="$5" pf="$6"
  mkdir -p "$runs" "$wtp" "$ktmp"
  (cd "$repo" && \
    AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_KIMI_LOCAL_ALLOW=1 \
    TMPDIR="$ktmp" DISPATCH_DETACH=0 AUTOPILOT_DISPATCH_RUNS_DIR="$runs" \
    env -u AUTOPILOT_FLEET_TASK -u HETERO_FLEET_TASK_ID \
    "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner kimi \
    --model kimi-for-coding --effort low \
    --pin-reason "test fixture" \
    --worktree-parent "$wtp" --repo-root "$repo" --scaffold-tier off \
    --branch "$branch" --prompt-file "$pf" --kimi-bin "$STUB_KIMI_CTL" 2>"$runs/dispatch.stderr")
}
start c8c run_switch_ctl "$R8C/repo" "$W8C" "$RUNS8C" "$KTMP8C" feat-switch-cn "$BRIEF"

# --- (8b) attached first, then switched: the LOCAL seat receives the attachment, dies with a
#          quota error leaving nothing behind, and local_busy_next_retry re-execs (from
#          ORIG_ARGS) onto the pool's China-cloud seat. No production path sets the chain
#          marker for a first LOCAL seat, so the test sets AUTOPILOT_LOCAL_BUSY_NEXT itself;
#          the retry, the argv rebuild and the child are the real ones. ---
R8B="$TEST_TMP/c8b"; setup_repo "$R8B/repo" host
RUNS8B="$R8B/runs"; W8B="$R8B/wts"; KTMP8B="$R8B/tmp"; mkdir -p "$R8B/aphome" "$R8B/cap" "$R8B/bin"
CAP8B_LOCAL="$TEST_TMP/captured-c8b-local.txt"; : > "$CAP8B_LOCAL"
CAP8B_CN="$TEST_TMP/captured-c8b-cn.txt"; : > "$CAP8B_CN"
STUB_OC8B="$(mk_stub_oc_kt "$TEST_TMP/opencode-kt-8b" "$CAP8B_CN")"
sealed_fixture_install "$R8B/bin"
cat > "$R8B/bin/claude" <<EOF
#!/usr/bin/env bash
__sf_reap=$(printf '%q' "$R8B/bin/sealed-fixture-reap-own-bridge")
__sf_log=$(printf '%q' "$R8B/bin/.sealed-fixture-bridge-pids")
trap '"\$__sf_reap" "\$__sf_log"' EXIT
cat >> "$CAP8B_LOCAL"
echo 'local stub: quota exceeded for this account' >&2
exit 1
EOF
chmod +x "$R8B/bin/claude"
node -e 'const doc={schema:"fleet.model-pool/1",version:1,role_pools:{implementer:{cloud:[{runner:"opencode",model:"opencode-go/kimi-k2.5",hint:"fixture row"}],local:[]}}};process.stdout.write(JSON.stringify({entries:[{name:"fleet.model-pool",payload:JSON.stringify(doc)}]})+"\n")' > "$R8B/pool.json"
FLEET_POOL_STUB="$R8B/fleet-pool"
printf '#!/usr/bin/env bash\nif [ "${1:-}" = feed ]; then cat %q; exit 0; fi\nprintf '"'"'{"status":"open"}\\n'"'"'\n' "$R8B/pool.json" > "$FLEET_POOL_STUB"; chmod +x "$FLEET_POOL_STUB"
run_attached_switch_case() {
  TEST_BIN="$R8B/bin"   # start() runs this in a subshell: the override stays local
  export AUTOPILOT_LOCAL_BUSY_NEXT="none/none" AUTOPILOT_HOME="$R8B/aphome" \
    ENGINE_CAPABILITY_DIR="$R8B/cap" FLEET_BIN="$FLEET_POOL_STUB" AUTOPILOT_FLEET_BIN="$FLEET_POOL_STUB"
  run_local_case "$R8B/repo" "$W8B" "$RUNS8B" "$KTMP8B" feat-attached-switch "$BRIEF" \
    --opencode-bin "$STUB_OC8B"
}
start c8b run_attached_switch_case

# --- (9) attach_cap_exact_and_over: 16,384 bytes attaches; 16,385 does not ---
R9A="$TEST_TMP/c9a"; setup_repo "$R9A/repo" cap
RUNS9A="$R9A/runs"; W9A="$R9A/wts"; KTMP9A="$R9A/tmp"; mkdir -p "$R9A"
CAP9A="$TEST_TMP/captured-c9a.txt"; : > "$CAP9A"
STUB_CAP_CODEX="$(mk_stub_codex_kt "$TEST_TMP/codex-cap" "$CAP9A" 'echo feature > feature.txt')"
start c9a run_inline_args "$R9A/repo" "$W9A" "$RUNS9A" "$KTMP9A" \
  --runner codex --model gpt-5.3-codex-spark --effort low --codex-bin "$STUB_CAP_CODEX" \
  --branch feat-cap-ok --prompt-file "$BRIEF"

R9B="$TEST_TMP/c9b"; setup_repo "$R9B/repo" capover
RUNS9B="$R9B/runs"; W9B="$R9B/wts"; KTMP9B="$R9B/tmp"; mkdir -p "$R9B"
CAP9B="$TEST_TMP/captured-c9b.txt"; : > "$CAP9B"
STUB_CAPOVER_CODEX="$(mk_stub_codex_kt "$TEST_TMP/codex-capover" "$CAP9B" 'echo feature > feature.txt')"
start c9b run_inline_args "$R9B/repo" "$W9B" "$RUNS9B" "$KTMP9B" \
  --runner codex --model gpt-5.3-codex-spark --effort low --codex-bin "$STUB_CAPOVER_CODEX" \
  --branch feat-cap-over --prompt-file "$BRIEF"

# --- (10) norepo_attached_detached: NO --repo-root, DETACHED — the rail never cds, so
# the lookup's repo is the caller's cwd toplevel; the child's final manifest keeps the
# same record the parent judged (the background dispatch's last record). Same local-seat
# wiring as (1), minus the --repo-root flag.
R10="$TEST_TMP/c10"; setup_repo "$R10/repo" py
RUNS10="$R10/runs"; W10="$R10/wts"; KTMP10="$R10/tmp"; mkdir -p "$R10" "$RUNS10" "$W10"
LEDGER10="$R10/ledger.jsonl"; bash "$LEDGER_SH" init --ledger "$LEDGER10" >/dev/null
CAP10="$TEST_TMP/captured-c10.txt"; : > "$CAP10"
sealed_fixture_install "$R10/bin"
cat > "$R10/bin/claude" <<EOF
#!/usr/bin/env bash
trap '$(printf '%q' "$R10/bin/sealed-fixture-reap-own-bridge") $(printf '%q' "$R10/bin/.sealed-fixture-bridge-pids")' EXIT
cat >> "$CAP10"
echo feature > feature.txt
git add feature.txt
git -c user.email=t@t -c user.name=t commit -q -m local-stub
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
EOF
chmod +x "$R10/bin/claude"
run_detached_norepo() {
  TEST_BIN="$R10/bin"
  cd "$R10/repo" || return 1
  PATH="$TEST_BIN:$PATH" \
  TMPDIR="$KTMP10" DISPATCH_HEARTBEAT_SECS=1 AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS10" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off AUTOPILOT_LANE=kt-local \
  AUTOPILOT_ENDPOINTS_ENV="$KTMP10/no-endpoints.env" \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$KTMP10/gw-tokens" \
  AUTOPILOT_ENDPOINT_GLM_LOCAL_URL="http://127.0.0.1:9" \
  AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN="fake-kt-token" \
  AUTOPILOT_ENDPOINT_GLM_LOCAL_TRANSPORT=plaintext-private \
  env -u AUTOPILOT_FLEET_TASK -u HETERO_FLEET_TASK_ID \
  "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner local --allow-parallel \
    --pin-reason "test fixture" --model GLM-5.3-Flash \
    --worktree-parent "$W10" --scaffold-tier off \
    --branch feat-attach-norepo --prompt-file "$BRIEF" --endpoint glm_local \
    --ledger "$LEDGER10" --run-id kt10 --stage implement \
    >"$RUNS10/wrapper.out" 2>"$RUNS10/wrapper.err"
}
start c10 run_detached_norepo

# --- (11) no --repo-root, inline: absent (no lookup script) / empty (the fixed 沒有找到
# paragraph) / lookup_failed (the lookup exits 3). codex is on the allowlist, so the
# lookup actually runs in all three.
R11="$TEST_TMP/c11"
setup_repo "$R11/repo-absent" -; setup_repo "$R11/repo-nohit" nohit; setup_repo "$R11/repo-fail" fail
W11="$R11/wts"; mkdir -p "$R11" "$W11"
CAP11A="$TEST_TMP/captured-c11a.txt"; : > "$CAP11A"
STUB_ABSENT_CODEX="$(mk_stub_codex_kt "$TEST_TMP/codex-absent" "$CAP11A" 'echo feature > feature.txt')"
CAP11B="$TEST_TMP/captured-c11b.txt"; : > "$CAP11B"
STUB_NOHIT_CODEX="$(mk_stub_codex_kt "$TEST_TMP/codex-nohit" "$CAP11B" 'echo feature > feature.txt')"
CAP11C="$TEST_TMP/captured-c11c.txt"; : > "$CAP11C"
STUB_FAIL_CODEX="$(mk_stub_codex_kt "$TEST_TMP/codex-fail" "$CAP11C" 'echo feature > feature.txt')"
RUNS11A="$R11/runs-a"; KTMP11A="$R11/tmp-a"
RUNS11B="$R11/runs-b"; KTMP11B="$R11/tmp-b"
RUNS11C="$R11/runs-c"; KTMP11C="$R11/tmp-c"
start c11a run_inline_norepo "$R11/repo-absent" "$W11" "$STUB_ABSENT_CODEX" "$RUNS11A" "$KTMP11A" feat-norepo-absent
start c11b run_inline_norepo "$R11/repo-nohit" "$W11" "$STUB_NOHIT_CODEX" "$RUNS11B" "$KTMP11B" feat-norepo-nohit
start c11c run_inline_norepo "$R11/repo-fail" "$W11" "$STUB_FAIL_CODEX" "$RUNS11C" "$KTMP11C" feat-norepo-fail

# Web-tool flag cases. Stubs record the argv they were handed. (b) reuses the
# listed local dispatch (c4). (e) is the same seat with detach left on.
mk_stub_grok_argv() { # <path> <argv-file> [prompt-capture]
  local path="$1" argvfile="$2" capture="${3:-}"
  {
    printf '#!/usr/bin/env bash\n'
    printf 'if [ "${1:-}" = "--version" ]; then echo "grok 0.0.0-test"; exit 0; fi\n'
    printf 'case " $* " in *" --prompt-file "*) printf "%%s\\n" "$@" > "%s" ;; esac\n' "$argvfile"
    printf 'prompt=""; cwd="."\n'
    printf 'while [ $# -gt 0 ]; do case "$1" in --prompt-file) prompt="$2"; shift 2 ;; --cwd) cwd="$2"; shift 2 ;; *) shift ;; esac; done\n'
    if [ -n "$capture" ]; then
      printf '[ -n "$prompt" ] && cat "$prompt" >> %q\n' "$capture"
    fi
    printf 'cd "$cwd" || exit 1\n'
    printf 'echo feature > feature.txt\n'
    printf "node -e 'process.stdout.write(JSON.stringify({text:\"done\",stopReason:\"EndTurn\"})+\"\\\\n\")'\n"
    printf 'exit 0\n'
  } > "$path"
  chmod +x "$path"
  printf '%s' "$path"
}
mk_stub_codex_argv() { # <path> <argv-file> [stdin-capture]
  local path="$1" argvfile="$2" capture="${3:-}"
  cat > "$path" <<EOF
#!/usr/bin/env bash
case "\$*" in
  *"exec --help"*) printf -- '--dangerously-bypass-approvals-and-sandbox\n--dangerously-bypass-hook-trust\n  -s, --sandbox <MODE>\n'; exit 0 ;;
  *"--version"*) echo "codex-cli 9.9.9 (test stub)"; exit 0 ;;
esac
case " \$* " in
  *" exec --help "*|*" --version "*) ;;
  *" exec "*)
    printf '%s\n' "\$@" > $(printf '%q' "$argvfile")
    $( [ -n "$capture" ] && printf 'cat > %q\n' "$capture" )
    ;;
esac
echo feature > feature.txt
exit 0
EOF
  chmod +x "$path"
  printf '%s' "$path"
}
ARGV_GROK_ON="$TEST_TMP/grok-web-on.argv"
ARGV_GROK_OFF="$TEST_TMP/grok-web-off.argv"
CAP_GROK_ON="$TEST_TMP/captured-grok-web-on.txt"; : > "$CAP_GROK_ON"
ARGV_CODEX_ON="$TEST_TMP/codex-web-on.argv"
ARGV_CODEX_OFF="$TEST_TMP/codex-web-off.argv"
R_GW="$TEST_TMP/c-web-grok"; setup_repo "$R_GW/repo" py
mkdir -p "$R_GW/runs" "$R_GW/wts" "$R_GW/tmp"
STUB_GROK_ON="$(mk_stub_grok_argv "$TEST_TMP/grok-web-on" "$ARGV_GROK_ON" "$CAP_GROK_ON")"
start c-web-grok run_inline "$R_GW/repo" "$R_GW/wts" "$STUB_GROK_ON" "$R_GW/runs" "$R_GW/tmp" feat-web-grok
# (g) grok --resume-session. Only grok implements this flag. The lookup script is
# present; the resume argv must still carry the original brief and no search flag.
ARGV_GROK_RESUME="$TEST_TMP/grok-resume.argv"
CAP_GROK_RESUME="$TEST_TMP/captured-grok-resume.txt"; : > "$CAP_GROK_RESUME"
R_GR="$TEST_TMP/c-web-grok-resume"; setup_repo "$R_GR/repo" py
mkdir -p "$R_GR/runs" "$R_GR/wts" "$R_GR/tmp"
STUB_GROK_RESUME="$(mk_stub_grok_argv "$TEST_TMP/grok-resume" "$ARGV_GROK_RESUME" "$CAP_GROK_RESUME")"
start c-web-grok-resume run_inline "$R_GR/repo" "$R_GR/wts" "$STUB_GROK_RESUME" "$R_GR/runs" "$R_GR/tmp" feat-web-grok-resume \
  --resume-session 11111111-1111-4111-8111-111111111111
R_GO="$TEST_TMP/c-web-grok-off"; setup_repo "$R_GO/repo" -
mkdir -p "$R_GO/runs" "$R_GO/wts" "$R_GO/tmp"
STUB_GROK_OFF="$(mk_stub_grok_argv "$TEST_TMP/grok-web-off" "$ARGV_GROK_OFF")"
start c-web-grok-off run_inline "$R_GO/repo" "$R_GO/wts" "$STUB_GROK_OFF" "$R_GO/runs" "$R_GO/tmp" feat-web-grok-off
R_CW="$TEST_TMP/c-web-codex"; setup_repo "$R_CW/repo" py
mkdir -p "$R_CW/runs" "$R_CW/wts" "$R_CW/tmp"
STUB_CODEX_ON="$(mk_stub_codex_argv "$TEST_TMP/codex-web-on" "$ARGV_CODEX_ON")"
start c-web-codex run_inline_args "$R_CW/repo" "$R_CW/wts" "$R_CW/runs" "$R_CW/tmp" \
  --runner codex --model gpt-5.3-codex-spark --codex-bin "$STUB_CODEX_ON" \
  --branch feat-web-codex --prompt-file "$BRIEF"
R_CO="$TEST_TMP/c-web-codex-off"; setup_repo "$R_CO/repo" -
mkdir -p "$R_CO/runs" "$R_CO/wts" "$R_CO/tmp"
STUB_CODEX_OFF="$(mk_stub_codex_argv "$TEST_TMP/codex-web-off" "$ARGV_CODEX_OFF")"
start c-web-codex-off run_inline_args "$R_CO/repo" "$R_CO/wts" "$R_CO/runs" "$R_CO/tmp" \
  --runner codex --model gpt-5.3-codex-spark --codex-bin "$STUB_CODEX_OFF" \
  --branch feat-web-codex-off --prompt-file "$BRIEF"

# --- (f) attached, then switched onto an allowlisted engine: the local seat
#         receives the attachment, dies on a quota error, and the chain retry
#         re-execs onto codex. The second seat receives the attachment and its
#         argv disables web search. Same harness as (8b), different pool row. ---
R8F="$TEST_TMP/c8f"; setup_repo "$R8F/repo" py
RUNS8F="$R8F/runs"; W8F="$R8F/wts"; KTMP8F="$R8F/tmp"; mkdir -p "$R8F/aphome" "$R8F/cap" "$R8F/bin"
CAP8F_LOCAL="$TEST_TMP/captured-c8f-local.txt"; : > "$CAP8F_LOCAL"
CAP8F_CODEX="$TEST_TMP/captured-c8f-codex.txt"; : > "$CAP8F_CODEX"
ARGV8F="$TEST_TMP/c8f-codex.argv"
sealed_fixture_install "$R8F/bin"
cat > "$R8F/bin/claude" <<EOF
#!/usr/bin/env bash
__sf_reap=$(printf '%q' "$R8F/bin/sealed-fixture-reap-own-bridge")
__sf_log=$(printf '%q' "$R8F/bin/.sealed-fixture-bridge-pids")
trap '"\$__sf_reap" "\$__sf_log"' EXIT
cat >> "$CAP8F_LOCAL"
echo 'local stub: quota exceeded for this account' >&2
exit 1
EOF
chmod +x "$R8F/bin/claude"
mk_stub_codex_argv "$R8F/bin/codex" "$ARGV8F" "$CAP8F_CODEX" >/dev/null
node -e 'const doc={schema:"fleet.model-pool/1",version:1,role_pools:{implementer:{cloud:[{runner:"codex",model:"gpt-5.3-codex-spark",hint:"fixture row"}],local:[]}}};process.stdout.write(JSON.stringify({entries:[{name:"fleet.model-pool",payload:JSON.stringify(doc)}]})+"\n")' > "$R8F/pool.json"
FLEET_POOL_STUB_F="$R8F/fleet-pool"
printf '#!/usr/bin/env bash\nif [ "${1:-}" = feed ]; then cat %q; exit 0; fi\nprintf '"'"'{"status":"open"}\\n'"'"'\n' "$R8F/pool.json" > "$FLEET_POOL_STUB_F"; chmod +x "$FLEET_POOL_STUB_F"
run_attached_switch_allowed() {
  TEST_BIN="$R8F/bin"
  export AUTOPILOT_LOCAL_BUSY_NEXT="none/none" AUTOPILOT_HOME="$R8F/aphome" \
    ENGINE_CAPABILITY_DIR="$R8F/cap" FLEET_BIN="$FLEET_POOL_STUB_F" AUTOPILOT_FLEET_BIN="$FLEET_POOL_STUB_F"
  run_local_case "$R8F/repo" "$W8F" "$RUNS8F" "$KTMP8F" feat-attached-switch-allowed "$BRIEF"
}
start c8f run_attached_switch_allowed

# (e) detached local seat, attachment on, argv recorded by the staged claude stub.
R_DET="$TEST_TMP/c-web-detach"; setup_repo "$R_DET/repo" py
RUNS_DET="$R_DET/runs"; W_DET="$R_DET/wts"; KTMP_DET="$R_DET/tmp"
mkdir -p "$RUNS_DET" "$W_DET" "$KTMP_DET"
LEDGER_DET="$R_DET/ledger.jsonl"; bash "$LEDGER_SH" init --ledger "$LEDGER_DET" >/dev/null
ARGV_DET="$TEST_TMP/c-web-detach.argv"
CAP_DET="$TEST_TMP/captured-web-detach.txt"; : > "$CAP_DET"
kt_local_stub_install "$R_DET/bin" "$CAP_DET" "$ARGV_DET"
run_local_detach_web() {
  TEST_BIN="$R_DET/bin"
  cd "$R_DET/repo" || return 1
  PATH="$TEST_BIN:$PATH" \
  TMPDIR="$KTMP_DET" DISPATCH_HEARTBEAT_SECS=1 AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS_DET" \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off AUTOPILOT_LANE=kt-local \
  AUTOPILOT_ENDPOINTS_ENV="$KTMP_DET/no-endpoints.env" \
  AUTOPILOT_GATEWAY_TOKEN_DIR="$KTMP_DET/gw-tokens" \
  AUTOPILOT_ENDPOINT_GLM_LOCAL_URL="http://127.0.0.1:9" \
  AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN="fake-kt-token" \
  AUTOPILOT_ENDPOINT_GLM_LOCAL_TRANSPORT=plaintext-private \
  env -u AUTOPILOT_FLEET_TASK -u HETERO_FLEET_TASK_ID \
  "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner local --allow-parallel \
    --pin-reason "test fixture" --model GLM-5.3-Flash \
    --worktree-parent "$W_DET" --repo-root "$R_DET/repo" --scaffold-tier off \
    --branch feat-web-detach --prompt-file "$BRIEF" --endpoint glm_local \
    --ledger "$LEDGER_DET" --run-id ktweb --stage implement \
    >"$RUNS_DET/wrapper.out" 2>"$RUNS_DET/wrapper.err"
}
start c-web-detach run_local_detach_web

# =====================================================================
# Collect and assert.
# =====================================================================
collect c1
RESULT1="${LEDGER1}.results/kt1.implement.result.json"
poll_until 60 test -f "$RESULT1" || fail "(1) detached child never landed its result (wrapper stderr: $(tail -n 5 "$RUNS1/wrapper.err" 2>/dev/null | tr '\n' ' '))"
J1="$(last_json "$(cat "$RESULT1" 2>/dev/null)")"
assert_eq "$(jget "$J1" status)" "committed" "(1) detached child status committed (scope check read a surviving brief)"
assert_eq "$(manifest_get "$RUNS1" knowledge_lookup.result)" "attached" "(1) manifest knowledge_lookup.result attached"
assert_contains "$(cat "$CAP1" 2>/dev/null)" "knowledge-lookup" "(1) engine received the attached marker"
assert_contains "$(cat "$CAP1" 2>/dev/null)" "Prior-art sweep" "(1) engine received the lookup output"
# The dispatch is over: parent cleanup and the detached child's tail must have reaped
# the knowledge temp between them (child owns it in detach; the parent clears its own
# reference at the ownership transfer, never deleting the file first).
no_knowledge_temp() { # re-runs ls on EVERY poll: a $( ) here would freeze one result
  [ -z "$(ls "$KTMP1"/dispatch-hetero-knowledge-prompt-* 2>/dev/null)" ]
}
poll_until 30 no_knowledge_temp \
  || fail "(1) knowledge-prompt temp left after the dispatch: $(ls "$KTMP1"/dispatch-hetero-knowledge-prompt-* 2>/dev/null)"

collect c2
assert_eq "$RUN_RC" "1" "(2) out-of-scope exit code"
assert_eq "$(jget "$J" status)" "scope_violation" "(2) status scope_violation"
assert_contains "$(jget "$J" error)" "changes outside write scope" "(2) refusal names the scope breach"
assert_not_contains "$(jget "$J" error)" "could not be read from the brief" "(2) refusal is not the unreadable-brief fail-closed path"

collect c3
assert_eq "$RUN_RC" "0" "(3) packed-prompt exit code"
assert_eq "$(jget "$J" status)" "committed" "(3) status committed (scope check read the brief with the SCOPE line)"
assert_eq "$(jget "$J" skill_mode_effective)" "prompt" "(3) skill pack was active"

# --- case assertion functions; each prints `ok <case>` / `not ok <case>` and the
#     tail prints CASES_OK n/8 over the allowlist/scan/cap cases. ---
# kt_knowledge_result <runs-dir> <label> — the manifest's knowledge_lookup.result; on a
# missing manifest, fail with the dispatch's own stderr tail so the precondition is visible.
kt_knowledge_result() {
  local runs="$1" case_name="$2" label="$3" mf
  mf="$(ls "$runs"/*.manifest.json 2>/dev/null | head -n 1)"
  if [ -z "$mf" ]; then
    fail "$label: no manifest (rc=$(cat "$TEST_TMP/$case_name.rc" 2>/dev/null)); stdout tail: $(tail -c 900 "$TEST_TMP/$case_name.out" 2>/dev/null | tr '\n' ' '); stderr tail: $(tail -c 400 "$runs/dispatch.stderr" 2>/dev/null | tr '\n' ' ')"
    return 1
  fi
  node -e 'const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String((o.knowledge_lookup||{}).result??""))' "$mf"
}
# kt_norm_prompt <in> <out> — normalize the ONLY field two independent dispatches of the
# same brief legitimately differ on, so the FULL prompts can be compared byte-for-byte.
# Replaced with a fixed string, listed here: the per-run path inside the appended
# "Evidence notes: write <path> (not committed)" line — for the local (bwrap) runner that
# is the sandbox tmpdir (<case-TMPDIR>/dispatch-hetero-examseal-XXXXXX), for the
# non-sandboxed runners the worktree (<repo>/.git/worktrees/hetero-<branch>-XXXXXX); in
# both forms the random 6-char suffix and the case-specific parent differ between runs.
# No run id and no clock field appear in these prompts (the rail appends only that one
# per-run path — verified against the raw captures), so that is the whole normalization.
# The attachment marker and the lookup output text are deliberately NOT normalized: if
# one differs, the cmp must go red.
kt_norm_prompt() {
  sed -E 's|Evidence notes: write .*evidence-notes\.md \(not committed\)|Evidence notes: write <WT>/evidence-notes.md (not committed)|' \
    "$1" > "$2"
}
# kt_prompts_byte_equal <a> <b> <label> — normalize both captures, then cmp them byte-for-byte.
kt_prompts_byte_equal() {
  local a="$1" b="$2" label="$3"
  local na="$TEST_TMP/kt-norm-${label//[!a-z0-9]/_}-a" nb="$TEST_TMP/kt-norm-${label//[!a-z0-9]/_}-b"
  kt_norm_prompt "$a" "$na"
  kt_norm_prompt "$b" "$nb"
  assert_eq "$(cmp -s -- "$na" "$nb" && printf identical || printf differ)" "identical" \
    "$label: normalized FULL prompts differ (first diff lines): $(diff -u -- "$na" "$nb" 2>/dev/null | head -n 15 | tr '\n' '~')"
}
case_assert_local_received() {
  collect c4
  assert_eq "$RUN_RC" "0" "(4) local dispatch exit code"
  assert_eq "$(jget "$J" status)" "committed" "(4) local dispatch committed"
  assert_eq "$(kt_knowledge_result "$RUNS4" c4 "(4)")" "attached" "(4) manifest knowledge_lookup.result attached"
  assert_contains "$(cat "$CL_LOCAL_CAP" 2>/dev/null)" "knowledge-lookup" "(4) local engine received the marker"
  assert_contains "$(cat "$CL_LOCAL_CAP" 2>/dev/null)" "Prior-art sweep" "(4) local engine received the lookup output"
  assert_contains "$(cat "$CL_LOCAL_CAP" 2>/dev/null)" "SCOPE:" "(4) the original brief body still reaches the local engine"
}
# (a) unlisted local endpoint. The engine's captured prompt must not carry the
# attachment, and the manifest records engine_not_allowed. An empty capture
# fails: the engine has to run.
case_assert_local_unlisted_never() {
  collect c4u
  local cap; cap="$(cat "$CAP4U" 2>/dev/null)"
  if [ -z "$cap" ]; then
    fail "(4u) engine capture is empty; dispatch.stderr: $(tail -c 500 "$RUNS4U/dispatch.stderr" 2>/dev/null | tr '\n' ' ')"
    return 1
  fi
  printf 'c4u-engine-ran\n'
  assert_not_contains "$cap" "knowledge-lookup" "(4u) unlisted local endpoint received no marker"
  assert_not_contains "$cap" "Prior-art sweep" "(4u) unlisted local endpoint received no lookup output"
  assert_contains "$cap" "SCOPE:" "(4u) the original brief still reaches the engine"
  assert_eq "$(kt_knowledge_result "$RUNS4U" c4u "(4u)")" "engine_not_allowed" "(4u) manifest engine_not_allowed"
  if [ -s "$R4U/repo/lookup-runs.log" ]; then
    fail "(4u) the lookup script ran for an unlisted local endpoint"
  fi
}
# Pull knowledge_engine_allowed out of a dispatch-hetero.sh copy and define it here.
# The copy's scripts/lib is what local_sandbox_endpoint_listed reads (SELF_DIR).
kt_define_allowed_from() {
  local script="$1"
  local body
  body="$(awk '
    index($0, "knowledge_engine_allowed() {") {on=1}
    on {
      line=$0
      sub(/^  /, "", line)
      print line
      if (line == "}") {exit}
    }
  ' "$script")"
  [ -n "$body" ] || { fail "could not extract knowledge_engine_allowed from $script"; return 1; }
  eval "$body"
}
# (c) registry unreadable on a COPY of scripts: attachment not allowed.
# (d) the same copy with the new condition removed allows the (a) seat, so the
#     test can see the condition.
case_assert_registry_and_negative() {
  local copy="$TEST_TMP/scripts-copy-ke"
  rm -rf "$copy"
  mkdir -p "$copy"
  cp -a "$REPO_ROOT/scripts/dispatch-hetero.sh" "$copy/dispatch-hetero.sh"
  mkdir -p "$copy/lib"
  cp -a "$REPO_ROOT/scripts/lib/local-sandbox-endpoint.sh" "$copy/lib/local-sandbox-endpoint.sh"
  cp -a "$REPO_ROOT/scripts/lib/local-sandbox-endpoints.json" "$copy/lib/local-sandbox-endpoints.json"
  cp -a "$REPO_ROOT/scripts/lib/model-pool.js" "$copy/lib/model-pool.js"
  # Break only the copy. The worktree original stays readable.
  printf 'NOT JSON\n' > "$copy/lib/local-sandbox-endpoints.json"
  (
    unset LOCAL_RUNNER CCSHIM_LOCAL_LANE ENDPOINT RUNNER MODEL
    export SELF_DIR="$copy"
    # shellcheck disable=SC1091
    . "$copy/lib/local-sandbox-endpoint.sh"
    kt_define_allowed_from "$copy/dispatch-hetero.sh" || exit 1
    LOCAL_RUNNER=1 RUNNER=cc-shim ENDPOINT=glm_local CCSHIM_LOCAL_LANE=0
    if knowledge_engine_allowed; then
      echo "allowed-unreadable"
      exit 1
    fi
    LOCAL_RUNNER=0 CCSHIM_LOCAL_LANE=1 ENDPOINT=glm_local RUNNER=cc-shim
    if knowledge_engine_allowed; then
      echo "allowed-unreadable-lane"
      exit 1
    fi
    echo "denied-unreadable"
  ) > "$TEST_TMP/ke-unreadable.out" 2>"$TEST_TMP/ke-unreadable.err"
  assert_eq "$(cat "$TEST_TMP/ke-unreadable.out")" "denied-unreadable" "(c) unreadable registry copy denies attachment"
  # (d) negative control: drop the listed-endpoint condition from the copy, then
  # the (a) seat (LOCAL_RUNNER=1, endpoint minimax) is allowed again.
  local neg="$TEST_TMP/scripts-copy-ke-neg"
  rm -rf "$neg"
  mkdir -p "$neg/lib"
  cp -a "$REPO_ROOT/scripts/dispatch-hetero.sh" "$neg/dispatch-hetero.sh"
  cp -a "$REPO_ROOT/scripts/lib/local-sandbox-endpoint.sh" "$neg/lib/local-sandbox-endpoint.sh"
  cp -a "$REPO_ROOT/scripts/lib/local-sandbox-endpoints.json" "$neg/lib/local-sandbox-endpoints.json"
  cp -a "$REPO_ROOT/scripts/lib/model-pool.js" "$neg/lib/model-pool.js"
  python3 - "$neg/dispatch-hetero.sh" <<'PY'
import pathlib, sys
p = pathlib.Path(sys.argv[1])
t = p.read_text()
old = '''    if [ "${LOCAL_RUNNER:-0}" = 1 ] || { [ "$RUNNER" = cc-shim ] && [ "${CCSHIM_LOCAL_LANE:-0}" = 1 ]; }; then
      [ -n "${ENDPOINT:-}" ] || return 1
      local _ke_listed=0
      local_sandbox_endpoint_listed "$ENDPOINT" || _ke_listed=$?
      [ "$_ke_listed" -eq 0 ] || return 1
      # Same rule for every listed local endpoint, including llmgw: the model
      # name must be non-empty and belong to this endpoint, with no warning.
      # A mismatch or an unreadable roster skips the attachment only.
      [ -n "${MODEL:-}" ] || return 1
      local _ke_model_rc=0 _ke_model_out=""
      _ke_model_out="$(node "$SELF_DIR/lib/local-model-names.js" check "$ENDPOINT" "$MODEL" 2>&1)" || _ke_model_rc=$?
      [ "$_ke_model_rc" -eq 0 ] || return 1
      case "$_ke_model_out" in *warning*) return 1 ;; esac
      return 0
    fi'''
new = '''    if [ "${LOCAL_RUNNER:-0}" = 1 ] || { [ "$RUNNER" = cc-shim ] && [ "${CCSHIM_LOCAL_LANE:-0}" = 1 ]; }; then
      return 0
    fi'''
if old not in t:
    raise SystemExit("negative-control pattern missing")
p.write_text(t.replace(old, new, 1))
PY
  (
    unset LOCAL_RUNNER CCSHIM_LOCAL_LANE ENDPOINT RUNNER MODEL
    export SELF_DIR="$neg"
    # shellcheck disable=SC1091
    . "$neg/lib/local-sandbox-endpoint.sh"
    kt_define_allowed_from "$neg/dispatch-hetero.sh" || exit 1
    LOCAL_RUNNER=1 RUNNER=cc-shim ENDPOINT=minimax CCSHIM_LOCAL_LANE=0
    knowledge_engine_allowed && echo "allowed-without-condition" || echo "still-denied"
  ) > "$TEST_TMP/ke-negative.out" 2>"$TEST_TMP/ke-negative.err"
  assert_eq "$(cat "$TEST_TMP/ke-negative.out")" "allowed-without-condition" "(d) removing the new condition allows the unlisted local seat"
  # The worktree original is still valid JSON.
  node -e 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))' \
    "$REPO_ROOT/scripts/lib/local-sandbox-endpoints.json" \
    || fail "(c) worktree registry was modified"
}
case_assert_secret_only_dropped() {
  collect c5
  assert_eq "$RUN_RC" "0" "(5) secret-scan dispatch exit code"
  assert_eq "$(jget "$J" status)" "committed" "(5) secret-scan dispatch still commits"
  assert_eq "$(manifest_get "$RUNS5" knowledge_lookup.result)" "scan_hit" "(5) manifest knowledge_lookup.result scan_hit"
  assert_contains "$(cat "$RUNS5/dispatch.stderr" 2>/dev/null)" "attachment omitted: secret scan (rule: token_prefix)" "(5) stderr names the secret scan rule"
  local part
  for part in "$_KT_K2" "$_KT_K3"; do
    assert_not_contains "$(cat "$RUNS5/dispatch.stderr" 2>/dev/null)" "$part" "(5) stderr carries no part of the fake key"
  done
  assert_not_contains "$(cat "$CAP5" 2>/dev/null)" "knowledge-lookup" "(5) received prompt has no marker"
  assert_not_contains "$(cat "$CAP5" 2>/dev/null)" "$FAKE_SECRET_KT" "(5) received prompt carries no matched secret text"
  assert_not_contains "$(cat "$CAP5" 2>/dev/null)" "Prior-art sweep" "(5) received prompt carries no lookup output"
  assert_contains "$(cat "$CAP5" 2>/dev/null)" "SCOPE:" "(5) the original brief body still reaches the engine"
  collect c5b
  assert_contains "$(cat "$CAP5B" 2>/dev/null)" "SCOPE:" "(5) opencode go China model was handed the original brief"
  assert_not_contains "$(cat "$RUNS5/dispatch.stderr" 2>/dev/null)" "$FAKE_SECRET_KT" "(5) stderr carries no matched secret text"
  assert_not_contains "$(cat "$CAP5B" 2>/dev/null)" "knowledge-lookup" "(5) opencode go China model received no marker"
  assert_not_contains "$(cat "$CAP5B" 2>/dev/null)" "$FAKE_SECRET_KT" "(5) opencode go China model received no secret text"
  assert_eq "$(kt_knowledge_result "$RUNS5B" c5b "(5) opencode go China model")" "engine_not_allowed" "(5) opencode go China model manifest engine_not_allowed"
  # (5 local) the LOCAL seat, dispatched like (4): the dispatch runs normally, stderr names
  # the rule on exactly one line, no part of the fake key appears anywhere, and the FULL
  # received prompt is byte-identical to the no-lookup-script local dispatch (same
  # kt_norm_prompt normalization as (8)).
  collect c5c
  assert_eq "$RUN_RC" "0" "(5 local) local dispatch exit code"
  assert_eq "$(jget "$J" status)" "committed" "(5 local) local dispatch still commits"
  assert_eq "$(manifest_get "$RUNS5C" knowledge_lookup.result)" "scan_hit" "(5 local) manifest knowledge_lookup.result scan_hit"
  assert_eq "$(grep -c 'attachment omitted: secret scan (rule: token_prefix)' "$RUNS5C/dispatch.stderr" 2>/dev/null)" "1" "(5 local) stderr names the secret scan rule on exactly one line"
  for part in "$_KT_K2" "$_KT_K3"; do
    assert_not_contains "$(cat "$RUNS5C/dispatch.stderr" 2>/dev/null)" "$part" "(5 local) stderr carries no part of the fake key"
    assert_not_contains "$(cat "$CAP5C" 2>/dev/null)" "$part" "(5 local) received prompt carries no part of the fake key"
  done
  assert_not_contains "$(cat "$RUNS5C/dispatch.stderr" 2>/dev/null)" "$FAKE_SECRET_KT" "(5 local) stderr carries no matched secret text"
  assert_not_contains "$(cat "$CAP5C" 2>/dev/null)" "knowledge-lookup" "(5 local) received prompt has no marker"
  assert_not_contains "$(cat "$CAP5C" 2>/dev/null)" "$FAKE_SECRET_KT" "(5 local) received prompt carries no matched secret text"
  assert_not_contains "$(cat "$CAP5C" 2>/dev/null)" "Prior-art sweep" "(5 local) received prompt carries no lookup output"
  assert_contains "$(cat "$CAP5C" 2>/dev/null)" "SCOPE:" "(5 local) the original brief body still reaches the local engine"
  collect c5d
  assert_eq "$RUN_RC" "0" "(5 local-ctl) no-lookup local dispatch exit code"
  assert_eq "$(jget "$J" status)" "committed" "(5 local-ctl) no-lookup local dispatch committed"
  kt_prompts_byte_equal "$CAP5C" "$CAP5D" "(5 local) FULL local prompt vs no-lookup local prompt"
}
case_assert_cn_cloud_never() {
  local tag cap repo
  for tag in kimi minimax glm deepseek; do
    collect "c6-$tag"
    cap="$TEST_TMP/captured-c6-$tag.txt"
    repo="$TEST_TMP/c6-$tag/repo"
    assert_eq "$(kt_knowledge_result "$TEST_TMP/c6-$tag/runs" "c6-$tag" "(6 $tag)")" "engine_not_allowed" "(6 $tag) manifest knowledge_lookup.result engine_not_allowed"
    assert_contains "$(cat "$cap" 2>/dev/null)" "SCOPE:" "(6 $tag) the engine was handed the original brief"
    assert_not_contains "$(cat "$cap" 2>/dev/null)" "knowledge-lookup" "(6 $tag) received prompt has no marker"
    assert_not_contains "$(cat "$cap" 2>/dev/null)" "$FAKE_HOST_KT" "(6 $tag) received prompt has no fake intranet hostname"
    assert_not_contains "$(cat "$cap" 2>/dev/null)" "$FAKE_LAN_KT" "(6 $tag) received prompt has no LAN address"
    if [ -s "$repo/lookup-runs.log" ]; then
      fail "(6 $tag) the lookup script ran $(wc -l < "$repo/lookup-runs.log" | tr -d ' ') times, expected 0"
    fi
  done
}
case_assert_unknown_runner_never() {
  collect c7
  assert_contains "$(cat "$CAP7" 2>/dev/null)" "SCOPE:" "(7) agy was handed the original brief"
  assert_not_contains "$(cat "$CAP7" 2>/dev/null)" "knowledge-lookup" "(7) agy received no marker"
  assert_not_contains "$(cat "$CAP7" 2>/dev/null)" "Prior-art sweep" "(7) agy received no lookup output"
  assert_eq "$(kt_knowledge_result "$RUNS7" c7 "(7)")" "engine_not_allowed" "(7) agy manifest engine_not_allowed"
  if [ -s "$R7/repo/lookup-runs.log" ]; then
    fail "(7) the lookup script ran for agy, expected 0 runs"
  fi
}
case_assert_switch_local_to_cn_removed() {
  collect c8
  assert_eq "$(jget "$J" runner)" "kimi" "(8) the run finished on the cloud-China kimi rung"
  assert_contains "$(cat "$TEST_TMP/c8.out" 2>/dev/null)" "actual_engine: kimi/kimi-for-coding" "(8) stdout records the retreat to kimi"
  assert_contains "$(cat "$RUNS8/dispatch.stderr" 2>/dev/null)" "retreating once to cloud rung" "(8) stderr records the pre-probe retreat"
  assert_eq "$(kt_knowledge_result "$RUNS8" c8 "(8)")" "engine_not_allowed" "(8) child re-judged the allowlist: engine_not_allowed"
  assert_contains "$(cat "$CAP8" 2>/dev/null)" "SCOPE:" "(8) the kimi engine received the original brief body"
  assert_not_contains "$(cat "$CAP8" 2>/dev/null)" "knowledge-lookup" "(8) the kimi engine received no attachment marker"
  assert_not_contains "$(cat "$CAP8" 2>/dev/null)" "$FAKE_HOST_KT" "(8) the kimi engine received no fake intranet hostname"
  assert_not_contains "$(cat "$CAP8" 2>/dev/null)" "$FAKE_LAN_KT" "(8) the kimi engine received no LAN address"
  assert_contains "$(cat "$CAP8" 2>/dev/null)" "add a file" "(8) the kimi engine received the brief task line"
  if [ -s "$R8/repo/lookup-runs.log" ]; then
    fail "(8) the lookup script ran across the switch, expected 0 runs"
  fi
  # (8 byte) the China engine's FULL prompt equals, byte-for-byte after the
  # kt_norm_prompt normalization, the FULL prompt of a DIRECT dispatch onto the same
  # engine from the same repo shape without the lookup script and the same brief: no
  # attachment marker, no lookup text, and nothing else the retreat path adds or drops.
  collect c8c
  assert_eq "$RUN_RC" "0" "(8 ctl) direct China dispatch exit code"
  assert_eq "$(jget "$J" status)" "committed" "(8 ctl) direct China dispatch committed"
  assert_contains "$(cat "$CAP8C" 2>/dev/null)" "SCOPE:" "(8 ctl) the direct China dispatch handed the original brief"
  kt_prompts_byte_equal "$CAP8" "$CAP8C" "(8) FULL China-engine prompt vs no-lookup direct dispatch"
  collect c8b
  assert_contains "$(cat "$CAP8B_LOCAL" 2>/dev/null)" "knowledge-lookup" "(8b) the first, local seat received the attachment"
  assert_contains "$(cat "$CAP8B_LOCAL" 2>/dev/null)" "$FAKE_HOST_KT" "(8b) the first, local seat received the lookup output"
  assert_eq "$(jget "$(last_json "$(cat "$TEST_TMP/c8b.out" 2>/dev/null)")" runner)" "opencode" "(8b) the run finished on the China-cloud seat"
  assert_contains "$(cat "$CAP8B_CN" 2>/dev/null)" "add a file" "(8b) the China-cloud seat was handed the brief"
  assert_not_contains "$(cat "$CAP8B_CN" 2>/dev/null)" "knowledge-lookup" "(8b) the China-cloud seat got no marker"
  assert_not_contains "$(cat "$CAP8B_CN" 2>/dev/null)" "$FAKE_HOST_KT" "(8b) the China-cloud seat got no fake intranet hostname"
  assert_not_contains "$(cat "$CAP8B_CN" 2>/dev/null)" "$FAKE_LAN_KT" "(8b) the China-cloud seat got no LAN address"
  if [ "$(wc -l < "$R8B/repo/lookup-runs.log" 2>/dev/null | tr -d ' ')" != 1 ]; then
    fail "(8b) the lookup script must run exactly once (for the local seat only)"
  fi
}
case_assert_cap_exact_and_over() {
  collect c9a
  assert_eq "$RUN_RC" "0" "(9 exact) dispatch exit code"
  assert_eq "$(manifest_get "$RUNS9A" knowledge_lookup.result)" "attached" "(9 exact) exactly 16384 bytes attaches"
  assert_contains "$(cat "$CAP9A" 2>/dev/null)" "knowledge-lookup" "(9 exact) the engine received the attached marker"
  collect c9b
  assert_eq "$(manifest_get "$RUNS9B" knowledge_lookup.result)" "too_large" "(9 over) 16385 bytes does not attach"
  assert_contains "$(cat "$RUNS9B/dispatch.stderr" 2>/dev/null)" "output exceeds 16384 bytes" "(9 over) stderr names the exceeds limit"
  assert_contains "$(cat "$CAP9B" 2>/dev/null)" "SCOPE:" "(9 over) the engine was handed the original brief"
  assert_not_contains "$(cat "$CAP9B" 2>/dev/null)" "knowledge-lookup" "(9 over) the engine received no marker"
}

case_assert_norepo_attached() {
  collect c10
  local result10="${LEDGER10}.results/kt10.implement.result.json"
  poll_until 60 test -f "$result10" || fail "(10) detached child never landed its result (wrapper stderr: $(tail -n 5 "$RUNS10/wrapper.err" 2>/dev/null | tr '\n' ' '))"
  assert_eq "$(manifest_get "$RUNS10" knowledge_lookup.result)" "attached" "(10) manifest knowledge_lookup.result attached"
  assert_contains "$(cat "$CAP10" 2>/dev/null)" "knowledge-lookup" "(10) engine received the attached marker"
  assert_contains "$(cat "$CAP10" 2>/dev/null)" "Prior-art sweep" "(10) engine received the lookup output"
  # The child owns the attached temp in detach; nothing may survive the dispatch.
  no_knowledge_temp10() { # re-runs ls on EVERY poll: a $( ) here would freeze one result
    [ -z "$(ls "$KTMP10"/dispatch-hetero-knowledge-prompt-* 2>/dev/null)" ]
  }
  poll_until 30 no_knowledge_temp10 \
    || fail "(10) knowledge-prompt temp left after the dispatch: $(ls "$KTMP10"/dispatch-hetero-knowledge-prompt-* 2>/dev/null)"
}

case_assert_norepo_variants() {
  collect c11a
  assert_eq "$RUN_RC" "0" "(11a) absent: dispatch exit ($(tail -c 400 "$RUNS11A/dispatch.stderr" 2>/dev/null | tr '\n' ' '))"
  assert_eq "$(manifest_get "$RUNS11A" knowledge_lookup.result)" "absent" "(11a) manifest records absent"
  assert_contains "$(cat "$CAP11A" 2>/dev/null)" "SCOPE:" "(11a) the engine was handed the original brief"
  collect c11b
  assert_eq "$RUN_RC" "0" "(11b) empty: dispatch exit ($(tail -c 400 "$RUNS11B/dispatch.stderr" 2>/dev/null | tr '\n' ' '))"
  assert_eq "$(manifest_get "$RUNS11B" knowledge_lookup.result)" "empty" "(11b) the no-hit lookup records empty"
  assert_eq "$(wc -l < "$R11/repo-nohit/lookup-runs.log" 2>/dev/null | tr -d ' ')" "1" "(11b) the lookup ran exactly once"
  assert_contains "$(cat "$CAP11B" 2>/dev/null)" "SCOPE:" "(11b) the engine was handed the original brief"
  assert_not_contains "$(cat "$CAP11B" 2>/dev/null)" "knowledge-lookup" "(11b) the engine received no marker"
  assert_not_contains "$(cat "$CAP11B" 2>/dev/null)" "沒有找到" "(11b) nothing of the no-hit output is attached"
  collect c11c
  assert_eq "$RUN_RC" "0" "(11c) lookup_failed: dispatch exit ($(tail -c 400 "$RUNS11C/dispatch.stderr" 2>/dev/null | tr '\n' ' '))"
  assert_eq "$(manifest_get "$RUNS11C" knowledge_lookup.result)" "skipped" "(11c) the failed lookup records skipped"
  assert_eq "$(manifest_get "$RUNS11C" knowledge_lookup.reason)" "lookup_failed" "(11c) the failed lookup records reason lookup_failed"
  assert_contains "$(cat "$CAP11C" 2>/dev/null)" "SCOPE:" "(11c) the engine was handed the original brief"
  assert_not_contains "$(cat "$CAP11C" 2>/dev/null)" "knowledge-lookup" "(11c) the engine received no marker"
}

KT_CASEResults=()
kt_case() { # <case-name> <assert-fn>: run the assertions, tag the case ok/not ok
  local name="$1" fn="$2" before="${#__TEST_FAIL_MSGS[@]}" after
  "$fn"
  after="${#__TEST_FAIL_MSGS[@]}"
  if [ "$after" -eq "$before" ]; then
    printf 'ok %s\n' "$name"
    KT_CASEResults+=("ok $name")
  else
    printf 'not ok %s\n' "$name"
    KT_CASEResults+=("not ok $name")
  fi
}
# (a) listed endpoint, model name that is not one of its names. The earlier
# model check refuses the whole dispatch (die_precondition), so this judges
# knowledge_engine_allowed directly.
case_assert_model_name_mismatch() {
  (
    unset LOCAL_RUNNER CCSHIM_LOCAL_LANE ENDPOINT RUNNER MODEL
    export SELF_DIR="$REPO_ROOT/scripts"
    # shellcheck disable=SC1091
    . "$SELF_DIR/lib/local-sandbox-endpoint.sh"
    kt_define_allowed_from "$SCRIPT" || exit 1
    LOCAL_RUNNER=1 RUNNER=cc-shim ENDPOINT=glm_local CCSHIM_LOCAL_LANE=0 MODEL=kimi-k2
    if knowledge_engine_allowed; then echo "allowed-mismatch"; exit 1; fi
    MODEL=""
    if knowledge_engine_allowed; then echo "allowed-empty"; exit 1; fi
    MODEL="GLM-5.3-Flash"
    knowledge_engine_allowed || { echo "denied-match"; exit 1; }
    ENDPOINT=llmgw MODEL=GLM-5.3-Flash
    if knowledge_engine_allowed; then echo "allowed-llmgw-mismatch"; exit 1; fi
    MODEL="glimmer-1.5"
    knowledge_engine_allowed || { echo "denied-llmgw-match"; exit 1; }
    echo "model-name-ok"
  ) > "$TEST_TMP/ke-model.out" 2>"$TEST_TMP/ke-model.err"
  assert_eq "$(cat "$TEST_TMP/ke-model.out")" "model-name-ok" "(a) listed endpoint with a foreign model name is engine_not_allowed ($(cat "$TEST_TMP/ke-model.err" | tr '\n' ' '))"
}
kt_disallowed_has_task_and_web() { # <argv-file> <label>
  local file="$1" label="$2" flat
  flat="$(tr '\n' ' ' < "$file" 2>/dev/null || true)"
  assert_contains "$flat" "--disallowedTools TaskCreate,TaskUpdate,TaskGet,TaskList,WebSearch,WebFetch" "$label disables WebSearch,WebFetch and keeps the four Task tools"
}
case_assert_web_local_attached() {
  collect c4
  kt_disallowed_has_task_and_web "$TEST_TMP/c4-claude.argv" "(b) local attached"
}
case_assert_web_grok_codex() {
  collect c-web-grok
  assert_eq "$RUN_RC" "0" "(h) grok dispatch exit"
  assert_eq "$(kt_knowledge_result "$R_GW/runs" c-web-grok "(h)")" "engine_not_allowed" "(h) grok manifest engine_not_allowed"
  assert_contains "$(cat "$R_GW/runs/dispatch.stderr" 2>/dev/null)" "attachment omitted: engine not allowed" "(h) grok stderr names engine not allowed"
  assert_contains "$(cat "$CAP_GROK_ON" 2>/dev/null)" "SCOPE:" "(h) grok received the original brief"
  assert_contains "$(cat "$CAP_GROK_ON" 2>/dev/null)" "add a file" "(h) grok received the brief task line"
  assert_not_contains "$(cat "$CAP_GROK_ON" 2>/dev/null)" "knowledge-lookup" "(h) grok received no attachment marker"
  assert_not_contains "$(cat "$CAP_GROK_ON" 2>/dev/null)" "Prior-art sweep" "(h) grok received no lookup output"
  assert_not_contains "$(cat "$ARGV_GROK_ON" 2>/dev/null)" "--disable-web-search" "(h) grok argv has no web-search flag"
  assert_not_contains "$(cat "$ARGV_GROK_ON" 2>/dev/null)" "web_search" "(h) grok argv has no web_search setting"
  collect c-web-codex
  assert_eq "$RUN_RC" "0" "(c) codex attached dispatch exit ($(tail -c 400 "$R_CW/runs/dispatch.stderr" 2>/dev/null | tr '\n' ' '))"
  assert_contains "$(cat "$ARGV_CODEX_ON" 2>/dev/null)" 'web_search="disabled"' "(c) codex attached argv disables web search"
}
case_assert_grok_resume_unattached() {
  collect c-web-grok-resume
  assert_eq "$RUN_RC" "0" "(g) grok resume dispatch exit ($(tail -c 400 "$R_GR/runs/dispatch.stderr" 2>/dev/null | tr '\n' ' '))"
  assert_eq "$(kt_knowledge_result "$R_GR/runs" c-web-grok-resume "(g)")" "engine_not_allowed" "(g) grok resume manifest engine_not_allowed"
  assert_contains "$(cat "$CAP_GROK_RESUME" 2>/dev/null)" "SCOPE:" "(g) grok resume received the original brief"
  assert_not_contains "$(cat "$CAP_GROK_RESUME" 2>/dev/null)" "knowledge-lookup" "(g) grok resume received no attachment marker"
  assert_contains "$(cat "$ARGV_GROK_RESUME" 2>/dev/null)" "--resume" "(g) grok resume argv still passes --resume"
  assert_not_contains "$(cat "$ARGV_GROK_RESUME" 2>/dev/null)" "--disable-web-search" "(g) grok resume argv has no web-search flag"
}
case_assert_switch_to_allowed() {
  collect c8f
  assert_contains "$(cat "$CAP8F_LOCAL" 2>/dev/null)" "knowledge-lookup" "(f) the first, local seat received the attachment"
  assert_eq "$(jget "$(last_json "$(cat "$TEST_TMP/c8f.out" 2>/dev/null)")" runner)" "codex" "(f) the run finished on codex ($(tail -c 500 "$RUNS8F/dispatch.stderr" 2>/dev/null | tr '\n' ' '))"
  assert_contains "$(cat "$CAP8F_CODEX" 2>/dev/null)" "knowledge-lookup" "(f) the second seat received the attachment marker"
  assert_contains "$(cat "$CAP8F_CODEX" 2>/dev/null)" "Prior-art sweep" "(f) the second seat received the lookup output"
  assert_contains "$(cat "$ARGV8F" 2>/dev/null)" 'web_search="disabled"' "(f) the second seat argv disables web search"
}
case_assert_web_absent_without_attach() {
  collect c-web-grok-off
  assert_eq "$RUN_RC" "0" "(d) grok no-attach dispatch exit"
  assert_not_contains "$(cat "$ARGV_GROK_OFF" 2>/dev/null)" "--disable-web-search" "(d) grok without an attachment has no web-search flag"
  collect c-web-codex-off
  assert_eq "$RUN_RC" "0" "(d) codex no-attach dispatch exit"
  assert_not_contains "$(cat "$ARGV_CODEX_OFF" 2>/dev/null)" "web_search" "(d) codex without an attachment has no web_search setting"
  collect c5d
  assert_not_contains "$(cat "$ARGV5D" 2>/dev/null)" "WebSearch" "(d) local without an attachment does not name WebSearch"
  assert_not_contains "$(cat "$ARGV5D" 2>/dev/null)" "WebFetch" "(d) local without an attachment does not name WebFetch"
  assert_contains "$(cat "$ARGV5D" 2>/dev/null)" "TaskCreate,TaskUpdate,TaskGet,TaskList" "(d) local without an attachment keeps the four Task tools"
}
case_assert_web_local_detached() {
  collect c-web-detach
  local result="${LEDGER_DET}.results/ktweb.implement.result.json"
  poll_until 90 test -f "$result" || fail "(e) detached local child never landed its result (wrapper stderr: $(tail -c 500 "$RUNS_DET/wrapper.err" 2>/dev/null | tr '\n' ' '))"
  kt_disallowed_has_task_and_web "$ARGV_DET" "(e) detached local attached"
}
kt_case attach_local_received case_assert_local_received
kt_case attach_local_unlisted_never case_assert_local_unlisted_never
kt_case attach_registry_unreadable_and_negative case_assert_registry_and_negative
kt_case attach_secret_only_dropped case_assert_secret_only_dropped
kt_case attach_cn_cloud_never case_assert_cn_cloud_never
kt_case attach_unknown_runner_never case_assert_unknown_runner_never
kt_case attach_switch_local_to_cn_removed case_assert_switch_local_to_cn_removed
kt_case attach_cap_exact_and_over case_assert_cap_exact_and_over
kt_case norepo_attached_detached case_assert_norepo_attached
kt_case norepo_absent_empty_lookup_failed case_assert_norepo_variants
kt_case attach_model_name_mismatch case_assert_model_name_mismatch
kt_case attach_web_local case_assert_web_local_attached
kt_case attach_web_grok_codex case_assert_web_grok_codex
kt_case attach_grok_resume_unattached case_assert_grok_resume_unattached
kt_case attach_switch_to_allowed case_assert_switch_to_allowed
kt_case attach_web_absent_without_attach case_assert_web_absent_without_attach
kt_case attach_web_local_detached case_assert_web_local_detached
KT_OK=0
for _kt_r in "${KT_CASEResults[@]}"; do
  case "$_kt_r" in "ok "*) KT_OK=$((KT_OK + 1)) ;; esac
done
printf 'CASES_OK %s/17\n' "$KT_OK"
unset _kt_r

finalize_test
