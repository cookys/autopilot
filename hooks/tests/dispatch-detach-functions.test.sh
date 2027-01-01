# isolation-exempt: (f) 會起派工沙箱（claude-native 需真 bwrap，隔離裡開不了第二層），同 dispatch-hetero-claude-native
#!/usr/bin/env bash
# dispatch-detach-functions.test.sh — the detached child's serialized state carries every
# function reachable from its entry point (Fleet-Task 01MAKQK7M6B8X0KF897WM3HM6Q).
#
# The detached child is a fresh shell that only gets what dispatch_detached_run serializes
# into the state file (declare -f / declare -p). run_agent's codex arm ends with
# `codex_notes_copyback || AGENT_EXIT=1`; when that function does not cross the setsid
# boundary, the child turns every clean background commit into status failure.
#
#   (a) codex stub + background dispatch + a clean commit → status committed, exit 0
#   (b) stub exits 3 → still failure (the copyback must not mask real failures)
#   (c) negative control: a mutated copy of the script with codex_notes_copyback removed
#       from the declare -f list turns (a) back into failure with agent exit 1
#   (d) static audit: every function reachable from detached_main that is defined in
#       dispatch-hetero.sh or the scripts/lib/*.sh it sources must be on the detach
#       declare -f lists, except the exempted parent-only ones (table below). Red prints
#       the missing names. Pure source parse, no dispatch — runs in seconds.
#   (e) static-audit negative control: a copy with account_layer_state dropped from the
#       list turns (d) red naming exactly that function
#   (f) claude-native stub + background dispatch → status committed (the cnative arm's
#       $(cnative_account_state) needs account_layer_state across the boundary; without
#       it the child reports "account registry not usable" and no worker starts)
#   (g) static-audit negative control: a copy whose declare -f list drops the three
#       scope-memory helpers run_worker calls turns (d) red naming exactly them
#       (01MAMZ6M6HPM97Y6FGMZVQ1KW1: without them the memory cap dies mid-worker-start)
#
# Sandbox everything: throwaway HOME, throwaway repo, stub engines, no network, no live LLM.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
unset AUTOPILOT_SESSION_ID CLAUDE_CODE_SESSION_ID AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID \
  AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT \
  AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH CODEX_HOME 2>/dev/null || true
export AUTOPILOT_STRIKE_WRITER=off
# Hosts without non-privileged user namespaces cannot run the codex home-deny bwrap
# sandbox; the rail itself offers this override. With the deny off the private notes
# path never engages, so the copyback call returns 0 early on a fixed child and rc 127
# on a broken one — exactly the regression this test pins.
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
export ENGINE_CAPABILITY_DIR="$TEST_TMP/cap"
mkdir -p "$ENGINE_CAPABILITY_DIR"
export DISPATCH_QUIET=1
export HOME="$TEST_TMP/home"
mkdir -p "$HOME/.codex"

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
LEDGER_SH="$REPO_ROOT/scripts/run-ledger.sh"

# --- sandbox git repo (never touch the real repo) ---
SBX="$TEST_TMP/repo"
mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" config user.email "t@t"
git -C "$SBX" config user.name "t"
git -C "$SBX" commit -q --allow-empty -m base

PROMPT="$TEST_TMP/prompt.txt"
printf 'create ok.txt\n' > "$PROMPT"

last_json() { printf '%s\n' "$1" | grep '^{' | tail -n 1; }

# --- codex stub: answers the CLI probes, eats stdin, optionally commits, exits N ---
mk_stub() { # <path> <exit-code> <commit|nocommit>
  cat > "$1" <<EOS
#!/usr/bin/env bash
case "\$*" in
  *"exec --help"*) printf -- '--dangerously-bypass-approvals-and-sandbox\n--dangerously-bypass-hook-trust\n'; exit 0 ;;
  *"--version"*)   echo "codex-cli 9.9.9 (test stub)"; exit 0 ;;
esac
cat >/dev/null
EOS
  if [ "$3" = "commit" ]; then
    cat >> "$1" <<'EOS'
echo ok > ok.txt
git add ok.txt
git -c user.email=t@t -c user.name=t commit -q -m "stub: detached codex commit"
EOS
  fi
  echo "exit $2" >> "$1"
  chmod +x "$1"
}

# run_dispatch <script> <run-id> <stub> [extra dispatch args...] — background dispatch
# (detach engages with ledger coords); stdout/rc land in files so the wrapper's relay is
# readable after the wait. <stub> rides as --codex-bin; extras append after the codex
# defaults and the parser's last-wins assignments let a case override --runner/--model.
run_dispatch() { # <script> <run-id> <stub> [extras...]
  local script="$1" run_id="$2" stub="$3"
  shift 3
  LEDGER="$TEST_TMP/$run_id/ledger.jsonl"
  mkdir -p "$TEST_TMP/$run_id"
  bash "$LEDGER_SH" init --ledger "$LEDGER" >/dev/null
  (
    cd "$SBX" && DISPATCH_HEARTBEAT_SECS=1 bash "$script" \
      --no-verify-tip --no-verify-reason test-stub-scores-own-output --branch "feat/$run_id" --prompt-file "$PROMPT" \
      --runner codex --model gpt-5.3-codex-spark --codex-bin "$stub" \
      --ledger "$LEDGER" --run-id "$run_id" --stage implement \
      "$@" > "$TEST_TMP/$run_id.out" 2> "$TEST_TMP/$run_id.err"
  )
}

# keep-worktree reaping: detach keeps the worktree on both success and failure.
LEAKED_WTS=()
reap_wt() { # <json> → extract "worktree" and remove it
  local wt
  wt="$(json_field "$1" worktree)"
  # json_field prints the EMPTY string for a null worktree (lib/json-assert.sh),
  # so a non-empty value is exactly the kept-worktree case to collect.
  [ -n "$wt" ] && LEAKED_WTS+=("$wt")
  return 0
}

# =========================================================================================
# (a) codex stub, background dispatch, clean commit → committed, agent exit 0
# =========================================================================================
STUB_OK="$TEST_TMP/codex-ok"
mk_stub "$STUB_OK" 0 commit
run_dispatch "$SCRIPT" detach-func-a "$STUB_OK"
RC_A=$?
OUT_A="$(cat "$TEST_TMP/detach-func-a.out" 2>/dev/null)"
JSON_A="$(last_json "$OUT_A")"
[ -n "$OUT_A" ] || printf 'detach-func-a diagnostic (stderr): %s\n' "$(cat "$TEST_TMP/detach-func-a.err" 2>/dev/null)" >&2
reap_wt "$JSON_A"
assert_eq "0" "$RC_A" "codex background dispatch with a clean commit relays exit 0"
assert_eq "committed" "$(printf '%s' "$JSON_A" | jq -r '.status' 2>/dev/null)" "codex background dispatch: clean commit is status committed (agent exit 0)"
assert_file_exists "${LEDGER}.results/detach-func-a.implement.result.json" "codex background dispatch: durable result landed"
RESULT_A="$(cat "${LEDGER}.results/detach-func-a.implement.result.json" 2>/dev/null)"
reap_wt "$RESULT_A"
assert_eq "committed" "$(printf '%s' "$RESULT_A" | jq -r '.status' 2>/dev/null)" "codex background dispatch: durable result is committed"

# =========================================================================================
# (b) stub commits, then exits 3 → still failure (the copyback must not mask real
#     failures, and the fix must not turn a real nonzero agent exit into success)
# =========================================================================================
STUB_3="$TEST_TMP/codex-3"
mk_stub "$STUB_3" 3 commit
run_dispatch "$SCRIPT" detach-func-b "$STUB_3"
RC_B=$?
OUT_B="$(cat "$TEST_TMP/detach-func-b.out" 2>/dev/null)"
JSON_B="$(last_json "$OUT_B")"
reap_wt "$JSON_B"
assert_neq "0" "$RC_B" "codex background dispatch with stub exit 3 relays a nonzero exit"
assert_eq "failure" "$(printf '%s' "$JSON_B" | jq -r '.status' 2>/dev/null)" "codex background dispatch: stub exit 3 is status failure"
grep -q "agent exit 3" <<<"$JSON_B" || fail "codex background dispatch: failure error records the stub's agent exit 3"

# =========================================================================================
# (c) negative control: a mutated copy without codex_notes_copyback in the detach
#     declare -f list turns (a) back into failure (agent exit 1).
#     A lone copy cannot source scripts/lib and would die early (vacuous red), so the
#     mutant lives in a symlinked tree with scripts/dispatch-hetero.sh as the only real
#     file (same pattern as dispatch-hetero-target-release.test.sh).
# =========================================================================================
MUTANT="$TEST_TMP/mutant"
mkdir -p "$MUTANT/scripts"
for e in "$REPO_ROOT"/*; do [ "${e##*/}" = scripts ] || ln -s "$e" "$MUTANT/${e##*/}"; done
for e in "$REPO_ROOT"/scripts/*; do
  [ "${e##*/}" = dispatch-hetero.sh ] || ln -s "$e" "$MUTANT/scripts/${e##*/}"
done
cp "$SCRIPT" "$MUTANT/scripts/dispatch-hetero.sh"
MUTANT_SCRIPT="$MUTANT/scripts/dispatch-hetero.sh"
grep -q 'declare -f codex_notes_copyback ' "$MUTANT_SCRIPT" || fail "negative control setup: mutated copy does not carry codex_notes_copyback on the declare -f list"
sed -i 's/declare -f codex_notes_copyback /declare -f /' "$MUTANT_SCRIPT"
grep -q 'declare -f codex_notes_copyback ' "$MUTANT_SCRIPT" && fail "negative control setup: sed did not remove codex_notes_copyback from the declare -f list"

STUB_C="$TEST_TMP/codex-mutant"
mk_stub "$STUB_C" 0 commit
run_dispatch "$MUTANT_SCRIPT" detach-func-c "$STUB_C"
RC_C=$?
OUT_C="$(cat "$TEST_TMP/detach-func-c.out" 2>/dev/null)"
JSON_C="$(last_json "$OUT_C")"
reap_wt "$JSON_C"
assert_neq "0" "$RC_C" "negative control: without codex_notes_copyback the relayed exit is nonzero"
assert_eq "failure" "$(printf '%s' "$JSON_C" | jq -r '.status' 2>/dev/null)" "negative control: without codex_notes_copyback the clean commit degrades to failure"
grep -q "agent exit 1" <<<"$JSON_C" || fail "negative control: failure is the copyback's command-not-found (agent exit 1), not an unrelated break"

# =========================================================================================
# (d) static audit: walk the child's call graph from its entry point (detached_main) and
#     require every reached function defined in dispatch-hetero.sh or the scripts/lib/*.sh
#     it sources to be carried on the detach declare -f lists. Reaches found only through
#     parent-only paths (arg parsing, parent traps, top-level preflight code) are exempted
#     in the table below, one line each with the reason and the line numbers that prove it.
#     Pure parse of the source — no dispatch, well under 5 s. Red prints the names.
# =========================================================================================
AUDIT_AWK="$TEST_TMP/detach-fn-audit.awk"
cat > "$AUDIT_AWK" <<'AWKEOF'
# detach-fn-audit — static reachability audit for the detached child's function set.
# Usage: awk -f detach-fn-audit.awk <path-to-dispatch-hetero.sh>
# Prints "MISSING <fn> (<file>:<line>) called-by: ..." per reachable-but-not-carried
# function, then a "# defs=... reachable=... carried=... missing=..." summary.
BEGIN {
  main = ARGV[1]
  # ---- discover corpus: main + the scripts/lib/*.sh files it sources at top level ----
  nf = 1; files[1] = main
  while ((rc = getline line < main) > 0) {
    if (line ~ /^(\.|source )/ && match(line, /\$SELF_DIR\/lib\/[A-Za-z0-9_.-]+\.sh/)) {
      lib = substr(line, RSTART, RLENGTH); sub(/^\$SELF_DIR\//, "", lib)
      path = dir_of(main) "/" lib
      dup = 0; for (i = 1; i <= nf; i++) if (files[i] == path) dup = 1
      if (!dup) files[++nf] = path
    }
  }
  close(main)
  # ---- pass 1: function defs + bodies over the corpus ----
  for (fi = 1; fi <= nf; fi++) {
    f = files[fi]; ln = 0; fn = ""
    while ((rc = getline line < f) > 0) {
      ln++
      if (match(line, /^[A-Za-z_][A-Za-z0-9_]*[ \t]*\(\)[ \t]*\{/)) {
      # A def line may carry a trailing comment (run_worker, emit, reap_container do):
      # the name ends at "()", everything from "{" on is def-line noise. Anchoring the
      # strip at end-of-line registered those functions under their whole def line and
      # never expanded them — the worker path was invisible to this audit and the
      # scope-memory helpers slipped through uncarried (01MAMZ6M6HPM97Y6FGMZVQ1KW1).
      fn = line; sub(/[ \t]*\(\)[ \t]*\{.*/, "", fn)
        if (!(fn in DEFFILE)) { DEFFILE[fn] = f; DEFLINE[fn] = ln; ORDER[++nfn] = fn }
        if (line ~ /}[ \t]*$/) { BODY[fn] = BODY[fn] line "\n"; fn = "" }  # one-liner
        continue
      }
      if (fn != "") {
        if (line ~ /^[}]/) fn = ""
        else BODY[fn] = BODY[fn] line "\n"
      }
    }
    close(f)
  }
  # ---- pass 2: carried set = names on dispatch_detached_run's declare -f lists ----
  inblk = 0; pend = ""
  while ((rc = getline line < main) > 0) {
    if (pend != "") { line = pend line; pend = "" }
    if (!inblk && line ~ /^dispatch_detached_run\(\) \{/) { inblk = 1; continue }
    if (inblk && line ~ /^  \} > "\$state_file\.tmp"/) break
    if (inblk) {
      if (line ~ /\\$/) { pend = substr(line, 1, length(line) - 1); continue }
      if (line ~ /^[ \t]*declare -f /) {
        s = line; sub(/^[ \t]*declare -f /, "", s); sub(/2>\/dev\/null.*/, "", s)
        n = split(s, T, /[ \t]+/)
        for (i = 1; i <= n; i++) if (T[i] ~ /^[A-Za-z_][A-Za-z0-9_]*$/) CARRIED[T[i]] = 1
      }
    }
  }
  close(main)
  # ---- pass 3: BFS from the detached child's entry point ----
  if (!("detached_main" in DEFFILE)) { print "FATAL: detached_main not defined" > "/dev/stderr"; exit 1 }
  Q[qi = 1] = "detached_main"; SEEN["detached_main"] = 1
  for (x = 1; x <= qi; x++) {
    cur = Q[x]
    cnt = split(BODY[cur], W, /[^A-Za-z0-9_]+/)
    for (i = 1; i <= cnt; i++) {
      w = W[i]
      if (w != "" && (w in DEFFILE) && !(w in SEEN)) { SEEN[w] = 1; Q[++qi] = w }
    }
  }
  # ---- pass 4: missing = reachable - carried, with callers for the report ----
  for (i = 1; i <= nfn; i++) {
    fn = ORDER[i]
    if ((fn in SEEN) && !(fn in CARRIED)) {
      found++
      callers = ""
      for (x = 1; x <= qi; x++) {
        r = Q[x]
        if (r == fn) continue
        cnt = split(BODY[r], W, /[^A-Za-z0-9_]+/)
        for (ii = 1; ii <= cnt; ii++) if (W[ii] == fn) { callers = callers " " r; break }
      }
      printf "MISSING %s (%s:%d) called-by:%s\n", fn, DEFFILE[fn], DEFLINE[fn], (callers == "" ? " (none)" : callers)
    }
  }
  printf "# defs=%d reachable=%d carried=%d missing=%d\n", nfn, qi, length(CARRIED), found
}
function dir_of(p) { if (p ~ /\//) { r = p; sub(/\/[^/]*$/, "", r); return r } return "." }
AWKEOF

# Exemption table — functions the BFS reaches only through parent-only paths or comment
# mentions in carried bodies. Format: <fn>|<defined at>|<why the child never runs it>.
# A carried mention in parentheses is a comment/label, not a call site.
EXEMPT="
cleanup|scripts/dispatch-hetero.sh:2760|only caller is the parent's \`trap cleanup EXIT\` (2858); the child arms its own EXIT trap in detached_main (21291)
dispatch_record_write_mode_mismatch|scripts/dispatch-hetero.sh:3416|called from parent top level before detach (11263); the write_manifest mention is a comment (7480)
redispatch_cloud_default_busy|scripts/dispatch-hetero.sh:7029|real calls are maybe_redispatch_cloud_busy (7099) and the parent's endpoint pre-probe (10947); the carried dispatch_residue_closeout mention is a comment (1859)
ctl_require_gate_host_before_worker|scripts/dispatch-hetero.sh:12046|called from parent top level (14709); the carried resolve_ctl_host_detection mention is a comment (12005)
ctl_refuse_missing_gate_host|scripts/dispatch-hetero.sh:12041|called only by ctl_require_gate_host_before_worker (12053)
record_interrupted_worktree|scripts/dispatch-hetero.sh:16476|called by abort_dispatch (16525) and the parent's detach INT/TERM traps (21768-21769); traps do not cross setsid
abort_dispatch|scripts/dispatch-hetero.sh:16487|only the parent's INT/TERM/HUP traps call it (16552-16554); the child arms its own handlers in detached_main (21316-21318)
set_runner_flags|scripts/dispatch-hetero.sh:8275|called from parent top level (10478); the carried current_runner_name mention is a comment
require_local_implementer_sandbox|scripts/dispatch-hetero.sh:5117|called only by set_runner_flags (8444)
_local_sealed_root_default|scripts/dispatch-hetero.sh:8247|called only by set_runner_flags (8377)
local_sandbox_endpoint_listed|scripts/lib/local-sandbox-endpoint.sh:10|every real call sits in a parent-only function (5122, 8251, 8349, 8578, 10197, 15009)
role_kit_load|scripts/lib/role-kit.sh:53|called only by set_runner_flags (8434)
role_kit_refuse_unsupported_role|scripts/lib/role-kit.sh:37|called only by set_runner_flags (8433)
role_kit_refuse_unless_claude_or_ccshim|scripts/lib/role-kit.sh:46|called only by set_runner_flags (8432)
role_kit_role_allowed|scripts/lib/role-kit.sh:33|called only by role_kit_refuse_unsupported_role (role-kit.sh:38)
cursor_is_enabled_id|scripts/lib/cursor-model.sh:164|real calls are set_runner_flags (8329) and parent top level (10660)
_cursor_model_base|scripts/lib/cursor-model.sh:93|called only from cursor_is_enabled_id and cursor-model.sh internals (148, 168, 271)
_wt_announce_kept|scripts/lib/worktree-reap.sh:326|called only by _wt_safe_remove_batch (406); the child's collapse path (detached_main:21429) never reaps
_wt_note_safe_remove_ms|scripts/lib/worktree-reap.sh:340|called only by _wt_safe_remove_batch (411)
_wt_safe_remove_batch|scripts/lib/worktree-reap.sh:368|real callers _wt_budget_reconcile_and_count (15235) and reap_worktree_minimal (734) hang off the parent-only reap path
_wt_branch_checked_out|scripts/lib/worktree-reap.sh:743|called only by _wt_finish_minimal_reap (777)
_wt_finish_minimal_reap|scripts/lib/worktree-reap.sh:763|callers local_busy_next_retry (9836) and abort_dispatch (16547) are parent-only
usage|scripts/dispatch-hetero.sh:2972|prints the script's own header comment; real calls are parent CLI-error paths, the child-run mentions are comments/heredoc tokens (21848)
_detach_chain_successor_exit_sidecar|scripts/dispatch-hetero.sh:2658|only caller is cleanup (2809), itself parent-only (row above); the child arms no successor-exit sidecar chain
_gc_mask_creds|scripts/lib/gitconfig-containment.sh:64|emit re-sources the lib at the call site; a background run with a credentialed url key shows it masked and restored, no command-not-found
maybe_redispatch_cloud_busy|scripts/dispatch-hetero.sh:7887|real calls are the parent relay and the top-level tail after emit; the carried dispatch_residue_closeout mention is a comment
_gc_lower|scripts/lib/gitconfig-containment.sh:51|emit re-sources the lib at the call site (dispatch-hetero.sh:3796) before the family runs, so the child has it without it crossing
gitconfig_key_on_denylist|scripts/lib/gitconfig-containment.sh:55|emit re-sources the lib at the call site (dispatch-hetero.sh:3796)
_gc_write_projection|scripts/lib/gitconfig-containment.sh:104|emit re-sources the lib at the call site (dispatch-hetero.sh:3796)
_gc_values_blob|scripts/lib/gitconfig-containment.sh:136|emit re-sources the lib at the call site (dispatch-hetero.sh:3796)
_gc_diff_keys|scripts/lib/gitconfig-containment.sh:147|emit re-sources the lib at the call site (dispatch-hetero.sh:3796)
_gc_allowlist_file|scripts/lib/gitconfig-containment.sh:173|emit re-sources the lib at the call site (dispatch-hetero.sh:3796)
_gc_allowed_keys|scripts/lib/gitconfig-containment.sh:176|emit re-sources the lib at the call site (dispatch-hetero.sh:3796)
_gc_project_without|scripts/lib/gitconfig-containment.sh:195|emit re-sources the lib at the call site (dispatch-hetero.sh:3796)
gitconfig_containment_restore|scripts/lib/gitconfig-containment.sh:206|emit re-sources the lib at the call site (dispatch-hetero.sh:3796)
_gc_values_keys|scripts/lib/gitconfig-containment.sh:261|emit re-sources the lib at the call site (dispatch-hetero.sh:3796)
agy_bind_target|scripts/lib/agy-timeout.sh:44|the dispatch-hetero.sh mention is the agy_bind_target lesson comment in sandbox_setup (6285); the real callers are dispatch-author.sh (2736-2739) and dispatch-review.sh (3891, 3912), outside this audit corpus
offload_validate_publish_destination|scripts/dispatch-hetero.sh:15481|only real caller is the parent offload controller offload_run (15734, top level 16433); the carried publish_candidate_branch mention is a comment (24140)
offload_urls_same_repo|scripts/dispatch-hetero.sh:15081|only real caller is offload_validate_publish_destination (15518), parent-only above
offload_repo_identity|scripts/dispatch-hetero.sh:15043|only real callers are offload_urls_same_repo (15096-15097), parent-only above
offload_url_host_lower|scripts/dispatch-hetero.sh:14968|only real callers are offload_urls_same_repo (15112) and offload_repo_identity (15047), parent-only above
offload_remote_path_base|scripts/dispatch-hetero.sh:15027|only real caller is offload_repo_identity (15057), parent-only above
offload_is_url_shaped|scripts/dispatch-hetero.sh:14944|only real callers are offload_repo_identity (15046), offload_urls_same_repo (15089-15090) and offload_validate_publish_destination; the carried publish_public_dest_host mention is a comment (15189)
"
audit_detach_functions() { # <dispatch-hetero.sh> → rc 0 when nothing non-exempt is missing
  local out rc
  out="$(awk -f "$AUDIT_AWK" "$1")"; rc=$?
  printf '%s\n' "$out"
  [ "$(printf '%s\n' "$out" | grep -c '^MISSING ')" -eq 0 ] || return 1
}
run_static_audit() { # <dispatch-hetero.sh> → fails when a non-exempt function is missing
  local mfn
  for mfn in $(printf '%s\n' "$1" | sed -n 's/^MISSING \([A-Za-z_][A-Za-z0-9_]*\) .*/\1/p'); do
    grep -q "^${mfn}|" <<<"$EXEMPT" \
      || fail "static audit: function reachable from detached_main but not carried into the detached child:$mfn"
  done
}
# one audit run feeds both the pass/fail and the stale-exemption note (audit ≈ 1 s; the
# case stays well under the 5 s cap)
AUDIT_OUT="$(audit_detach_functions "$SCRIPT")"
run_static_audit "$AUDIT_OUT"

# stale-exemption note: an exempt entry whose function is carried (or gone) should be retired
printf '%s\n' "$EXEMPT" | while IFS= read -r row; do
  [ -n "$row" ] || continue
  efn="$(printf '%s' "$row" | cut -d'|' -f1)"
  grep -q "^MISSING $efn " <<<"$AUDIT_OUT" \
    || printf 'static audit: exemption entry now stale (function is carried or gone), retire it: %s\n' "$efn" >&2
done

# =========================================================================================
# (e) static-audit negative control: a copy of the script whose declare -f list drops
#     account_layer_state turns (d) red naming exactly that function (the regression the
#     list exists to prevent — evidence-discipline §58).
# =========================================================================================
MUTANT2="$TEST_TMP/mutant-account-state"
mkdir -p "$MUTANT2/scripts"
for e in "$REPO_ROOT"/*; do [ "${e##*/}" = scripts ] || ln -s "$e" "$MUTANT2/${e##*/}"; done
for e in "$REPO_ROOT"/scripts/*; do
  [ "${e##*/}" = dispatch-hetero.sh ] || ln -s "$e" "$MUTANT2/scripts/${e##*/}"
done
cp "$SCRIPT" "$MUTANT2/scripts/dispatch-hetero.sh"
MUTANT2_SCRIPT="$MUTANT2/scripts/dispatch-hetero.sh"
grep -q 'cnative_account_state account_layer_state ' "$MUTANT2_SCRIPT" || fail "negative control setup: mutated copy does not carry account_layer_state next to cnative_account_state"
sed -i 's/cnative_account_state account_layer_state /cnative_account_state /' "$MUTANT2_SCRIPT"
grep -qE '^    declare -f .* account_layer_state ' "$MUTANT2_SCRIPT" && fail "negative control setup: sed did not remove account_layer_state from the declare -f list"
AUDIT_OUT="$(audit_detach_functions "$MUTANT2_SCRIPT" 2>&1)" && fail "static-audit negative control: dropping account_layer_state must turn the audit red"
grep -q '^MISSING account_layer_state ' <<<"$AUDIT_OUT" || fail "static-audit negative control: red output must name account_layer_state, got: $AUDIT_OUT"

# =========================================================================================
# (f) behavioral: claude-native background dispatch with a stub claude and a legacy account
#     state (no account registry — env-check prints unconfigured). The child's cnative arm
#     calls $(cnative_account_state); with account_layer_state missing from the boundary
#     the state reads empty, the child takes the "account registry not usable" branch and
#     the worker never starts — the previous round's failure, pinned here.
#
#     Needs a bwrap-capable kernel: the rail's cnative preflight refuses (fail closed)
#     without a private PID namespace. Skip — never fake it — where the kernel denies
#     unprivileged userns; the case runs on bwrap-capable hosts.
# =========================================================================================
CN_BWRAP_OK=0
if command -v bwrap >/dev/null 2>&1; then
  bwrap --die-with-parent --unshare-pid --bind / / --dev-bind /dev /dev --proc /proc true 2>/dev/null && CN_BWRAP_OK=1
fi
if [ "$CN_BWRAP_OK" -eq 1 ]; then
node "$REPO_ROOT/scripts/run-approval.js" confirm-claude-native >/dev/null
CN_BIN="$TEST_TMP/cn-bin"; mkdir -p "$CN_BIN"
cat > "$CN_BIN/claude" <<'EOS'
#!/usr/bin/env bash
case "$*" in
  *"--version"*) echo "claude-cli 9.9.9 (test stub)"; exit 0 ;;
esac
cat >/dev/null
echo claude-native-stub-executed > cn_ok.txt
git add cn_ok.txt
git -c user.email=t@t -c user.name=t commit -q -m "stub: detached claude-native commit"
printf '{"type":"result","is_error":false,"result":"done"}\n'
EOS
chmod +x "$CN_BIN/claude"
# legacy account state: a plain CLAUDE_CONFIG_DIR with only .credentials.json, no registry
CN_REAL_CLAUDE="$TEST_TMP/cn-real-claude"
mkdir -p "$CN_REAL_CLAUDE"
printf '{"claudeAiOauth":{"accessToken":"stub","expiresAt":%s}}\n' "$(( $(date +%s) * 1000 + 3 * 86400000 ))" > "$CN_REAL_CLAUDE/.credentials.json"
unset AUTOPILOT_CONFIG_FILE AUTOPILOT_ACCOUNT AUTOPILOT_CLAUDE_POOLS_DIR 2>/dev/null || true
export CLAUDE_CONFIG_DIR="$CN_REAL_CLAUDE"
STUB_CN="$CN_BIN/claude"
(
  export PATH="$CN_BIN:$PATH"
  unset CLAUDE_CODE_OAUTH_TOKEN CLAUDE_CODE_USE_BEDROCK CLAUDE_CODE_USE_VERTEX \
    CLAUDE_CODE_USE_FOUNDRY CLAUDE_CODE_USE_MANTLE CLAUDE_CODE_USE_ANTHROPIC_AWS \
    CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD CLAUDE_CODE_USE_GATEWAY ANTHROPIC_API_KEY \
    ANTHROPIC_AUTH_TOKEN ANTHROPIC_FOUNDRY_API_KEY ANTHROPIC_FOUNDRY_AUTH_TOKEN \
    AWS_BEARER_TOKEN_BEDROCK ANTHROPIC_BASE_URL ANTHROPIC_BEDROCK_BASE_URL \
    ANTHROPIC_BEDROCK_MANTLE_BASE_URL ANTHROPIC_VERTEX_BASE_URL ANTHROPIC_FOUNDRY_BASE_URL \
    ANTHROPIC_FOUNDRY_RESOURCE ANTHROPIC_CUSTOM_HEADERS
  run_dispatch "$SCRIPT" detach-func-cn "$STUB_CN" \
    --runner claude-native --model claude-sonnet-4-6 --pin-reason "test fixture"
)
RC_CN=$?
LEDGER="$TEST_TMP/detach-func-cn/ledger.jsonl"
OUT_CN="$(cat "$TEST_TMP/detach-func-cn.out" 2>/dev/null)"
JSON_CN="$(last_json "$OUT_CN")"
[ -n "$OUT_CN" ] || printf 'detach-func-cn diagnostic (stderr): %s\n' "$(cat "$TEST_TMP/detach-func-cn.err" 2>/dev/null)" >&2
reap_wt "$JSON_CN"
assert_eq "claude-native-stub-executed" "$(git -C "$SBX" show feat/detach-func-cn:cn_ok.txt 2>/dev/null)" "claude-native stub execution marker exists in commit"
assert_eq "0" "$RC_CN" "claude-native background dispatch with a legacy account state relays exit 0"
assert_eq "committed" "$(printf '%s' "$JSON_CN" | jq -r '.status' 2>/dev/null)" "claude-native background dispatch: legacy account state reaches the worker and commits"
assert_file_exists "${LEDGER}.results/detach-func-cn.implement.result.json" "claude-native background dispatch: durable result landed"
RESULT_CN="$(cat "${LEDGER}.results/detach-func-cn.implement.result.json" 2>/dev/null)"
reap_wt "$RESULT_CN"
assert_eq "committed" "$(printf '%s' "$RESULT_CN" | jq -r '.status' 2>/dev/null)" "claude-native background dispatch: durable result is committed"
else
  printf 'SKIP (f): bwrap/unprivileged-userns unavailable on this kernel; the cnative preflight refuses before detach (runs on bwrap-capable hosts)\n'
fi


# =========================================================================================
# (g) static-audit negative control: a copy of the script whose declare -f list drops the
#     scope-memory helpers run_worker calls in the child turns (d) red naming exactly
#     them (01MAMZ6M6HPM97Y6FGMZVQ1KW1 — the memory cap must cross the setsid boundary
#     with the worker that arms it, and the audit is what pins that).
# =========================================================================================
MUTANT3="$TEST_TMP/mutant-scope-memory"
mkdir -p "$MUTANT3/scripts"
for e in "$REPO_ROOT"/*; do [ "${e##*/}" = scripts ] || ln -s "$e" "$MUTANT3/${e##*/}"; done
for e in "$REPO_ROOT"/scripts/*; do
  [ "${e##*/}" = dispatch-hetero.sh ] || ln -s "$e" "$MUTANT3/scripts/${e##*/}"
done
cp "$SCRIPT" "$MUTANT3/scripts/dispatch-hetero.sh"
MUTANT3_SCRIPT="$MUTANT3/scripts/dispatch-hetero.sh"
grep -qE '^    declare -f _scope_memory_resolve ' "$MUTANT3_SCRIPT" || fail "negative control setup: mutated copy does not carry the scope-memory declare -f line"
sed -i 's/^    declare -f _scope_memory_resolve .*$/    declare -f 2>\/dev\/null || true/' "$MUTANT3_SCRIPT"
grep -qE '^    declare -f _scope_memory_resolve ' "$MUTANT3_SCRIPT" && fail "negative control setup: sed did not drop the scope-memory helpers from the declare -f list"
AUDIT_OUT="$(audit_detach_functions "$MUTANT3_SCRIPT" 2>&1)" && fail "static-audit negative control: dropping the scope-memory helpers must turn the audit red"
for sfn in scope_memory_args_into scope_memory_bus_prefix_into scope_memory_wrap_prepare scope_memory_read_oom_kills; do
  grep -q "^MISSING $sfn " <<<"$AUDIT_OUT" || fail "static-audit negative control: red output must name $sfn, got: $AUDIT_OUT"
done

# --- reap the worktrees the detached runs kept ---
for wt in "${LEAKED_WTS[@]}"; do
  [ -n "$wt" ] || continue
  git -C "$SBX" worktree remove --force "$wt" >/dev/null 2>&1 || rm -rf "$wt" 2>/dev/null || true
done

if [ "$CN_BWRAP_OK" -eq 1 ]; then echo "CASES_OK 6/6"; else echo "CASES_OK 5/6 ((f) skipped: no bwrap)"; fi
finalize_test
