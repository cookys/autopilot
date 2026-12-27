#!/usr/bin/env bash
# isolation-exempt: 需要真的 bwrap，隔離裡不能再開一層
# dispatch-hetero --sandbox-root exam: sealed networkless key-proxy sandbox.
# The examinee sees only system dirs + its worktree: fake HOME, fake autopilot
# repo, other exam dirs, login files and the real key stay outside. Refresh
# refusal/failure cases first (no bwrap needed); live sandbox cases run where
# bwrap --unshare-net can start, otherwise SKIP loudly (never a silent pass).
export AUTOPILOT_TEST_CN_GATE_OFF=1
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
TEST_WORK="$TEST_TMP/work"
mkdir -p "$TEST_WORK"
export TMPDIR="$TEST_WORK/tmp"
mkdir -p "$TMPDIR"
export HOME="$TEST_WORK/home"
mkdir -p "$HOME/.local/share/opencode" "$HOME/.claude"
FAKE_REPO="$TEST_WORK/autopilot-repo"
OTHER_EXAM="$TEST_WORK/other-exam"
mkdir -p "$FAKE_REPO" "$OTHER_EXAM"
MARKER_REPO="autopilot-repo-marker-$$"
MARKER_EXAM="other-exam-marker-$$"
MARKER_HOME="fake-home-marker-$$"
printf '%s\n' "$MARKER_REPO" > "$FAKE_REPO/$MARKER_REPO"
printf '%s\n' "$MARKER_EXAM" > "$OTHER_EXAM/$MARKER_EXAM"
printf '%s\n' "$MARKER_HOME" > "$HOME/.claude/$MARKER_HOME"
assert_eq "$(cat "$HOME/.claude/$MARKER_HOME")" "$MARKER_HOME" "home marker readable outside isolation"
assert_eq "$(cat "$FAKE_REPO/$MARKER_REPO")" "$MARKER_REPO" "repo marker readable outside isolation"
assert_eq "$(cat "$OTHER_EXAM/$MARKER_EXAM")" "$MARKER_EXAM" "other-exam marker readable outside isolation"
SENTINEL="fake-marker-test-$$"
SENTINEL_SHA="$(node -e 'process.stdout.write(require("crypto").createHash("sha256").update(process.argv[1]).digest("hex"))' "$SENTINEL")"
printf '%s\n' "{\"opencode-go\":{\"key\":\"$SENTINEL\"}}" > "$HOME/.local/share/opencode/auth.json"
printf '%s\n' "{\"key\":\"$SENTINEL\"}" > "$HOME/.claude/.credentials.json"
unset OPENCODE_API_KEY XDG_DATA_HOME
export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_WORK/runs"
export DISPATCH_QUIET=1
SBX="$TEST_WORK/repo"
mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
WTPARENT="$TEST_WORK/wts"
mkdir -p "$WTPARENT"
PROMPT="$TEST_WORK/prompt.txt"
printf 'edit answer.txt\n' > "$PROMPT"

# On failure the dispatch refusal reason must be visible: the LAST JSON line on
# stdout carries an error field; the message shows it plus the stderr tail —
# the same contract as dispatch-hetero-opencode-seal.test.sh's seal_error_tail.
seal_error_tail() {
  local err_file="${1:-/dev/null}" err
  err="$(printf '%s\n' "${OUT:-}" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{const ls=s.trim().split("\n").filter(Boolean);for(let i=ls.length-1;i>=0;i--){try{const o=JSON.parse(ls[i]);if(o&&typeof o==="object"&&("error" in o)){process.stdout.write(String(o.error||"(empty error field)"));return}}catch{}}process.stdout.write("(no dispatch JSON on stdout)")})' 2>/dev/null)"
  printf 'dispatch_error=%s | stderr_tail=%.600s' "$err" "$(tr '\n' ' ' <"$err_file" 2>/dev/null)"
}

# ── refusal: login-bound engines never start (works without bwrap) ────────────
REFUSED_MARK="$TEST_WORK/codex-called"
FAKE_CODEX="$TEST_WORK/codex"
cat > "$FAKE_CODEX" <<EOF2
#!/usr/bin/env bash
echo called >> "$REFUSED_MARK"
exit 0
EOF2
chmod +x "$FAKE_CODEX"
RC=0
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --sandbox-root exam --runner codex \
  --model gpt-6.1-terra --codex-bin "$FAKE_CODEX" --prompt-file "$PROMPT" \
  --context-window off --branch feat/exam-refuse --worktree-parent "$WTPARENT" 2>"$TEST_TMP/refuse.err")" || RC=$?
assert_eq "$RC" "2" "login-bound engine under exam root exits 2"
assert_contains "$OUT" '這個引擎目前不能在隔離下考' "refusal names the isolation rule"
if [ -e "$REFUSED_MARK" ]; then fail "refused engine executable was called"; else assert_eq "0" "0" "refused engine was not started"; fi

# ── sandbox startup failure: no engine start, nonzero exit ───────────────────
FAILBIN="$TEST_WORK/failbin"
mkdir -p "$FAILBIN"
cat > "$FAILBIN/bwrap" <<'EOF2'
#!/usr/bin/env bash
exit 1
EOF2
chmod +x "$FAILBIN/bwrap"
START_MARK="$TEST_WORK/opencode-start-called"
FAKE_OC_FAIL="$TEST_WORK/opencode-fail"
cat > "$FAKE_OC_FAIL" <<EOF2
#!/usr/bin/env bash
echo called >> "$START_MARK"
exit 0
EOF2
chmod +x "$FAKE_OC_FAIL"
RC=0
OUT="$(cd "$SBX" && PATH="$FAILBIN:$PATH" "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --sandbox-root exam --runner opencode \
  --model opencode-go/muse-spark-1.3-contributor --opencode-bin "$FAKE_OC_FAIL" --prompt-file "$PROMPT" \
  --context-window off --branch feat/exam-bwrapfail --worktree-parent "$WTPARENT" 2>"$TEST_TMP/bwrapfail.err")" || RC=$?
assert_neq "$RC" "0" "bwrap failure under exam root exits nonzero ($(seal_error_tail "$TEST_TMP/bwrapfail.err"))"
if [ -e "$START_MARK" ]; then fail "engine started despite bwrap failure"; else assert_eq "0" "0" "sandbox failure does not start the engine"; fi

# ── round-4 whitelist: a fake-home node is STAGED, never mounted from the ─────
# home; the home's login files stay outside (the risk the old protected-path
# list covered, now blocked by the allowlist + staging instead).
NODE_HOME="$TEST_WORK/node-home"
mkdir -p "$NODE_HOME/.local/bin" "$NODE_HOME/.local/share/opencode"
cp -f "$(readlink -f "$(command -v node)")" "$NODE_HOME/.local/bin/node"
chmod +x "$NODE_HOME/.local/bin/node"
NODE_LOGIN_MARKER="fake-node-home-login-$$"
printf '%s\n' "$NODE_LOGIN_MARKER" > "$NODE_HOME/.local/share/opencode/fake-login"
printf '%s\n' "$NODE_LOGIN_MARKER" > "$NODE_HOME/.local/fake-login"
assert_eq "$(cat "$NODE_HOME/.local/share/opencode/fake-login")" "$NODE_LOGIN_MARKER" "login marker readable outside isolation"
NODE_STAGE="$TEST_WORK/node-stage"
NODE_ARGS_FILE="$TEST_WORK/node-runtime.args"
HOME="$NODE_HOME" PATH="$NODE_HOME/.local/bin:$PATH" \
  node "$REPO_ROOT/scripts/lib/exam-sandbox.js" node-runtime-args --stage-dir "$NODE_STAGE" > "$NODE_ARGS_FILE" \
  || fail "node staging failed for a node under fake HOME"
mapfile -d '' -t NODE_MOUNT_ARGS < "$NODE_ARGS_FILE"
NODE_MOUNT_OK=0
for ((_i = 0; _i < ${#NODE_MOUNT_ARGS[@]}; _i++)); do
  if [ "${NODE_MOUNT_ARGS[$_i]}" = "--ro-bind" ] \
     && [ "${NODE_MOUNT_ARGS[$((_i + 1))]:-}" = "$NODE_STAGE/node/node" ] \
     && [ "${NODE_MOUNT_ARGS[$((_i + 2))]:-}" = "/opt/node/bin/node" ]; then NODE_MOUNT_OK=1; fi
  case "${NODE_MOUNT_ARGS[$_i]}" in
    "$NODE_HOME/.local"|"$NODE_HOME/.local/")
      fail "node runtime mount lists the whole .local prefix" ;;
    "$NODE_HOME"/*)
      fail "node runtime mounts a host home path: ${NODE_MOUNT_ARGS[$_i]}" ;;
  esac
done
assert_eq "$NODE_MOUNT_OK" "1" "node runtime binds the STAGED copy at /opt/node/bin/node"
if [ -e "$NODE_STAGE/node/node" ]; then
  assert_eq "0" "0" "the staged node copy exists under the exam staging dir"
else
  fail "staged node copy missing"
fi
if find "$NODE_STAGE" -name fake-login -print -quit 2>/dev/null | grep -q .; then
  fail "staging copied a login-like marker by name"
elif grep -rqs -- "$NODE_LOGIN_MARKER" "$NODE_STAGE" 2>/dev/null; then
  fail "staging copied a login-like marker by content"
else
  assert_eq "0" "0" "staging copied no login marker from the fake home (by name or content)"
fi
# Negative control: a planted fake-login file must trip BOTH checks above.
# By name: any file named fake-login; by content: any file holding the marker
# under any other name. If the planted file passes either check, the check is
# dead (e.g. searching by content with -name).
mkdir -p "$NODE_STAGE/planted"
printf '%s\n' "$NODE_LOGIN_MARKER" > "$NODE_STAGE/planted/fake-login"
if find "$NODE_STAGE" -name fake-login -print -quit 2>/dev/null | grep -q .; then
  assert_eq "0" "0" "negative control: planted fake-login file is caught by name"
else
  fail "negative control: planted fake-login file escapes the name check"
fi
rm -f "$NODE_STAGE/planted/fake-login"
printf '%s\n' "$NODE_LOGIN_MARKER" > "$NODE_STAGE/planted/innocent.txt"
if grep -rqs -- "$NODE_LOGIN_MARKER" "$NODE_STAGE" 2>/dev/null; then
  assert_eq "0" "0" "negative control: planted marker content is caught under an innocuous name"
else
  fail "negative control: planted marker content escapes the content check"
fi
rm -rf "$NODE_STAGE/planted"
if HOME="$NODE_HOME" node "$REPO_ROOT/scripts/lib/exam-sandbox.js" mount-ok \
     --src "$NODE_HOME/.local" --current-exam "$NODE_STAGE" >/dev/null 2>&1; then
  fail "whole .local prefix accepted as a mount source"
else
  assert_eq "0" "0" "whole .local prefix refused by the allowlist"
fi
if HOME="$NODE_HOME" node "$REPO_ROOT/scripts/lib/exam-sandbox.js" mount-ok \
     --src "$NODE_HOME/.local/bin/node" --current-exam "$NODE_STAGE" >/dev/null 2>&1; then
  fail "host home executable accepted as a direct mount source"
else
  assert_eq "0" "0" "host home executable refused as a direct mount source (staging is the only way in)"
fi
if node "$REPO_ROOT/scripts/lib/exam-sandbox.js" mount-ok --src /usr/local --current-exam "$NODE_STAGE" >/dev/null 2>&1; then
  fail "/usr/local accepted as a mount source"
else
  assert_eq "0" "0" "/usr/local refused by the allowlist"
fi

# ── no exam flag: host opencode engine launch args stay verbatim ─────────────
LAUNCH_ROOT="$TEST_WORK/launch"
mkdir -p "$LAUNCH_ROOT/home" "$LAUNCH_ROOT/bin" "$LAUNCH_ROOT/wts" "$LAUNCH_ROOT/repo" "$LAUNCH_ROOT/tmp" "$LAUNCH_ROOT/runs"
git -C "$LAUNCH_ROOT/repo" init -q -b develop
git -C "$LAUNCH_ROOT/repo" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
printf 'edit answer.txt\n' > "$LAUNCH_ROOT/prompt.txt"
LAUNCH_LAUNCH_ARGV="$LAUNCH_ROOT/argv.txt"
cat > "$LAUNCH_ROOT/bin/opencode" <<EOS
#!/usr/bin/env bash
if [ "\$1" = "--version" ]; then echo 1.19.6; exit 0; fi
printf '%s\n' "\$@" > "$LAUNCH_LAUNCH_ARGV"
dir=""; while [ \$# -gt 0 ]; do
  if [ "\$1" = "--dir" ]; then dir="\$2"; shift 2; else shift; fi
done
cat >/dev/null
echo edited > "\${dir:-.}/answer.txt"
EOS
chmod +x "$LAUNCH_ROOT/bin/opencode"
RC=0
OUT="$(cd "$LAUNCH_ROOT/repo" && env -u REPO_ROOT \
  AUTOPILOT_DISPATCH_MANIFEST=0 AUTOPILOT_NONCLAUDE_HOME_DENY=0 AUTOPILOT_FAST_ROOT=off \
  HOME="$LAUNCH_ROOT/home" TMPDIR="$LAUNCH_ROOT/tmp" AUTOPILOT_DISPATCH_RUNS_DIR="$LAUNCH_ROOT/runs" \
  PATH="$LAUNCH_ROOT/bin:$PATH" "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner opencode \
  --model opencode-go/muse-spark-1.3-contributor --opencode-bin "$LAUNCH_ROOT/bin/opencode" \
  --prompt-file "$LAUNCH_ROOT/prompt.txt" --context-window off --branch feat/launch-host \
  --sandbox off --worktree-parent "$LAUNCH_ROOT/wts" 2>"$TEST_TMP/launch.err")" || RC=$?
assert_eq "$RC" "0" "host opencode run without exam flag exits 0 (stderr $(tail -c 300 "$TEST_TMP/launch.err")) ($(seal_error_tail "$TEST_TMP/launch.err"))"
LAUNCH_WT="$(printf '%s\n' "$OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{try{const o=JSON.parse(s.trim().split("\n").filter(Boolean).pop());process.stdout.write(o.worktree||"")}catch{}})')"
if [ -f "$LAUNCH_LAUNCH_ARGV" ]; then
  EXPECTED_LAUNCH_ARGV="$(printf 'run\n--dir\n%s\n--pure\n-m\nopencode-go/muse-spark-1.3-contributor\n--format\njson' "$LAUNCH_WT")"
  assert_eq "$(cat "$LAUNCH_LAUNCH_ARGV")" "$EXPECTED_LAUNCH_ARGV" "non-exam engine launch args are verbatim pre-change"
else
  fail "host opencode stub did not record argv"
fi

# ── named endpoint needs its own key; other cloud keys do not substitute ─────
PAIR_BIN="$TEST_WORK/pair-bin"
mkdir -p "$PAIR_BIN"
PAIR_CALLED="$TEST_WORK/pair-called"
cat > "$PAIR_BIN/claude" <<EOS
#!/usr/bin/env bash
echo called >> "$PAIR_CALLED"
cat >/dev/null
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
EOS
chmod +x "$PAIR_BIN/claude"
OTHER_CLOUD_MARKER="fake-other-cloud-marker-$$"
RC=0
OUT="$(cd "$SBX" && env \
  AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_ENDPOINT_EXAMLAN_URL="http://127.0.0.1:9" \
  ANTHROPIC_AUTH_TOKEN="$OTHER_CLOUD_MARKER" QRP_AUTH_TOKEN="$OTHER_CLOUD_MARKER" \
  PATH="$PAIR_BIN:$PATH" "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --pin-reason fixture \
  --model fake-model-exact --endpoint examlan --prompt-file "$PROMPT" --context-window off \
  --branch feat/pair-key --sandbox off --worktree-parent "$WTPARENT" 2>"$TEST_TMP/pair.err")" || RC=$?
assert_neq "$RC" "0" "named endpoint without its own key stops"
assert_contains "$OUT$(cat "$TEST_TMP/pair.err")" 'AUTOPILOT_ENDPOINT_EXAMLAN_TOKEN' \
  "dispatch refusal names the endpoint-owned key variable"
assert_not_contains "$OUT$(cat "$TEST_TMP/pair.err")" "$OTHER_CLOUD_MARKER" \
  "dispatch refusal does not echo the unrelated cloud marker"
if [ -e "$PAIR_CALLED" ]; then fail "named endpoint missing key still started the engine"; else assert_eq "0" "0" "named endpoint missing key never starts the engine"; fi

# ── sealed setup unit block (no bwrap needed) ───────────────────────────────
# The version probe runs BEFORE the formal sandbox exists (no SANDBOX_TMP,
# EXAM_KEY_PROXY_SOCK_DIR or WT yet): its own mktemp scratch must be admitted
# for its own calls only, an over-long proxy socket path must relocate to a
# SHORT root (never the ambient TMPDIR), the node-mounts cache must not reuse a
# deleted probe stage, and every failure must name what was rejected. The seal
# functions are extracted from the dispatcher source so the test pins the
# shipped code, not a copy.
SEAL_FNS="$TEST_WORK/seal-fns.sh"
awk '/^opencode_seal_auth_path\(\) \{$/{p=1} p{print} /^# sandbox_setup: make the per-dispatch scratch dir/{exit}' "$SCRIPT" > "$SEAL_FNS"
if [ ! -s "$SEAL_FNS" ] || ! grep -q '^ccshim_exam_seal_setup()' "$SEAL_FNS"; then
  fail "seal function extraction is stale (opencode_seal_auth_path..ccshim_exam_seal_setup not found in dispatch-hetero.sh)"
  finalize_test
fi
cat > "$TEST_WORK/seal-unit-driver.sh" <<'EOS'
#!/usr/bin/env bash
# <mode> <seal-fns> <base> <short-root> <scripts-dir>
#   mount-ok : probe-scratch admission semantics of opencode_seal_mount_ok
#   cache    : the node-mounts cache must not reuse a deleted probe stage
#   relocate : full ccshim_exam_seal_setup with a long ambient TMPDIR
set -u
mode="$1" seal_fns="$2" base="$3" short_root="$4"
OPENCODE_SEAL_BASE_MOUNTS=(); OPENCODE_SEAL_NODE_MOUNTS=(); OPENCODE_SEAL_NODE_STAGE=""
OPENCODE_SEAL=0; OPENCODE_SEAL_ENV_ERROR=0; OPENCODE_SEAL_MOUNT_ERR=""; OPENCODE_SEAL_PROXY_ERR=""
SELF_DIR="$5"
source "$seal_fns"
unset SANDBOX_TMP EXAM_KEY_PROXY_SOCK_DIR EXAM_KEY_PROXY_DIR WT
if [ "$mode" = "relocate" ]; then
  mkdir -p "$base/repo" "$short_root" "$base/tmp"
  git -C "$base/repo" init -q -b develop
  git -C "$base/repo" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
  git -C "$base/repo" worktree add -q "$base/wt" -b "feat/seal-unit-$$" 2>/dev/null
  WT="$base/wt"; export WT
  long="$base/tmp/$(printf '%070s' '' | tr ' ' 'l')"
  mkdir -p "$long"
  export TMPDIR="$long" OPENCODE_SEAL_TMP_ROOT="$short_root" AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1
  export EXAM_KEY_PROXY_UPSTREAM="http://127.0.0.1:1" ANTHROPIC_BASE_URL="http://127.0.0.1:1"
  export ANTHROPIC_AUTH_TOKEN="fake-seal-unit-token-$$"
  echo "decision: $(opencode_seal_short_sock_root)"
  if ccshim_exam_seal_setup; then
    sock="$EXAM_KEY_PROXY_SOCK_DIR/proxy.sock"
    printf 'SETUP_OK sock_len=%s dir=%s perms=%s\n' "${#sock}" "$EXAM_KEY_PROXY_SOCK_DIR" "$(stat -c %a "$EXAM_KEY_PROXY_SOCK_DIR")"
    kill "$EXAM_KEY_PROXY_PID" 2>/dev/null
    rm -rf -- "$SANDBOX_TMP" "$EXAM_KEY_PROXY_DIR" "$EXAM_KEY_PROXY_SOCK_DIR"
    exit 0
  fi
  printf 'SETUP_FAIL: %s\n' "${OPENCODE_SEAL_PROXY_ERR:-no diagnostic}"
  exit 1
fi
VTMP="$base/probe-vtmp"; mkdir -p "$VTMP/home" "$VTMP/etc" "$VTMP/staged"
OTHER="$base/other-exam"; mkdir -p "$OTHER"
if [ "$mode" = "mount-ok" ]; then
  opencode_seal_mount_ok "$VTMP/home" 2>/dev/null && { echo "FAIL accepted without current-exam"; exit 1; }
  opencode_seal_mount_ok "$VTMP/home" "$VTMP" 2>/dev/null || { echo "FAIL rejected with own dir: $OPENCODE_SEAL_MOUNT_ERR"; exit 1; }
  opencode_seal_mount_ok "$VTMP/home" "$OTHER" 2>/dev/null && { echo "FAIL accepted with a foreign dir"; exit 1; }
  opencode_seal_mount_ok "$VTMP/home" 2>/dev/null && { echo "FAIL the extra dir leaked into later calls"; exit 1; }
  echo "MOUNT_OK"
  exit 0
fi
if [ "$mode" = "cache" ]; then
  opencode_seal_ensure_node_mounts "$VTMP/staged" || { echo "FAIL probe-stage ensure: $OPENCODE_SEAL_MOUNT_ERR"; exit 1; }
  rm -rf -- "$VTMP"
  SANDBOX_TMP="$base/examseal"; mkdir -p "$SANDBOX_TMP"
  opencode_seal_ensure_node_mounts || { echo "FAIL setup-stage ensure: $OPENCODE_SEAL_MOUNT_ERR"; exit 1; }
  [ "$OPENCODE_SEAL_NODE_STAGE" = "$SANDBOX_TMP/staged" ] || { echo "FAIL cache stage is $OPENCODE_SEAL_NODE_STAGE"; exit 1; }
  for m in "${OPENCODE_SEAL_NODE_MOUNTS[@]}"; do
    case "$m" in "$base/probe-vtmp"/*) echo "FAIL mount source under the deleted probe stage: $m"; exit 1 ;; esac
  done
  echo "CACHE_OK"
  exit 0
fi
echo "FAIL unknown mode $mode"; exit 2
EOS
chmod +x "$TEST_WORK/seal-unit-driver.sh"

MO_OUT="$(bash "$TEST_WORK/seal-unit-driver.sh" mount-ok "$SEAL_FNS" "$TEST_WORK/unit-mo" "" "$REPO_ROOT/scripts" 2>&1)"
assert_contains "$MO_OUT" "MOUNT_OK" \
  "version-probe scratch: refused with no flag, admitted with its own dir only, foreign dir and later calls still refused (got: $MO_OUT)"

CA_OUT="$(bash "$TEST_WORK/seal-unit-driver.sh" cache "$SEAL_FNS" "$TEST_WORK/unit-ca" "" "$REPO_ROOT/scripts" 2>&1)"
assert_contains "$CA_OUT" "CACHE_OK" \
  "node-mounts cache: a deleted probe stage is never reused by the formal sandbox (got: $CA_OUT)"

UNIT_DEEP="$TEST_WORK/deep-root"
for _u in 1 2 3 4 5 6; do UNIT_DEEP="$UNIT_DEEP/deeply-nested-exam-tmp-segment-for-socket-length"; done
mkdir -p "$UNIT_DEEP"
REL_OUT="$(bash "$TEST_WORK/seal-unit-driver.sh" relocate "$SEAL_FNS" "$TEST_WORK/unit-rel" "$UNIT_DEEP" "$REPO_ROOT/scripts" 2>&1)"
# A root over the cap must NOT capture the relocated socket: the decision is
# the short /tmp root. Where /tmp is writable (every real host) the whole
# sealed setup then succeeds with the socket under the cap; where it is not,
# the decision line is the pinned contract.
if _tw="$(mktemp -d /tmp/qrp-exam-writable-XXXXXX 2>/dev/null)" && [ -n "$_tw" ]; then
  rmdir "$_tw"
  assert_contains "$REL_OUT" "SETUP_OK" \
    "long TMPDIR: exam seal setup succeeds with a deep seal root (out: $(printf '%s' "$REL_OUT" | head -c 300))"
  REL_LEN="$(printf '%s\n' "$REL_OUT" | sed -n 's/.*sock_len=\([0-9]*\).*/\1/p' | head -1)"
  if [ -n "$REL_LEN" ] && [ "$REL_LEN" -le 107 ]; then
    assert_eq "0" "0" "relocated proxy socket path stays under the 107-char cap (len $REL_LEN)"
  else
    fail "relocated proxy socket path over the cap (sock_len ${REL_LEN:-missing}): $REL_OUT"
  fi
  REL_DIR="$(printf '%s\n' "$REL_OUT" | sed -n 's/.*dir=\([^ ]*\).*/\1/p' | head -1)"
  if [ -n "$REL_DIR" ]; then
    case "$REL_DIR" in
      "$UNIT_DEEP"/*) fail "relocated socket dir stayed under the too-long seal root: $REL_OUT" ;;
      *) assert_eq "0" "0" "relocated socket dir escaped the too-long seal root ($REL_DIR)" ;;
    esac
  else
    fail "relocated socket dir missing from driver output: $REL_OUT"
  fi
  assert_contains "$REL_OUT" "perms=700" "relocated socket dir is private (0700)"
else
  assert_contains "$REL_OUT" "decision: /tmp" \
    "deep seal root: the relocation decision is the short /tmp root, never the ambient TMPDIR (out: $(printf '%s' "$REL_OUT" | head -c 300))"
fi

# Negative control (evidence-discipline: red before green): with the fix
# reverted, the relocation followed the ambient TMPDIR and stayed over the cap.
sed 's|TMPDIR="$sock_short_root" mktemp -d -t qrp-exam-sock-XXXXXX|mktemp -d -t qrp-exam-sock-XXXXXX|g' \
  "$SEAL_FNS" > "$TEST_WORK/seal-fns-reverted.sh"
if cmp -s "$SEAL_FNS" "$TEST_WORK/seal-fns-reverted.sh"; then
  fail "reverted fix mutation did not apply (reverted file identical to original)"
else
  assert_eq "0" "0" "reverted fix mutation applied (reverted file differs from original)"
fi
REL_REV="$(bash "$TEST_WORK/seal-unit-driver.sh" relocate "$TEST_WORK/seal-fns-reverted.sh" "$TEST_WORK/unit-rev" "$UNIT_DEEP" "$REPO_ROOT/scripts" 2>&1)"
assert_contains "$REL_REV" "SETUP_FAIL" \
  "reverted fix is red: relocation under the ambient TMPDIR keeps the socket path over the cap (out: $(printf '%s' "$REL_REV" | head -c 300))"

# A test-only OPENCODE_SEAL_TMP_ROOT that keeps the socket path under the cap
# captures the relocated dir; a root over the cap must not.
UNIT_SHORT_ROOT="$(mktemp -d /tmp/ocseal-unit-XXXXXX 2>/dev/null)" || UNIT_SHORT_ROOT=""
if [ -z "$UNIT_SHORT_ROOT" ]; then UNIT_SHORT_ROOT="$(mktemp -d "$TEST_WORK/ocseal-unit-XXXXXX")"; fi
REL2_OUT="$(bash "$TEST_WORK/seal-unit-driver.sh" relocate "$SEAL_FNS" "$TEST_WORK/unit-rel2" "$UNIT_SHORT_ROOT" "$REPO_ROOT/scripts" 2>&1)"
if [ "${#UNIT_SHORT_ROOT}" -le 75 ]; then
  assert_contains "$REL2_OUT" "SETUP_OK" \
    "cap-fitting test root: exam seal setup succeeds (out: $(printf '%s' "$REL2_OUT" | head -c 300))"
  assert_contains "$REL2_OUT" "dir=$UNIT_SHORT_ROOT/" \
    "a cap-fitting test root captures the relocated socket dir (got: $(printf '%s' "$REL2_OUT" | head -c 300))"
else
  assert_contains "$REL2_OUT" "decision: /tmp" \
    "test root over the cap: the relocation escapes to the short default root (out: $(printf '%s' "$REL2_OUT" | head -c 300))"
fi
rm -rf "$UNIT_SHORT_ROOT" 2>/dev/null || true


ROOTRO_DRIVER="$TEST_WORK/rootro-argv-driver.sh"
cat > "$ROOTRO_DRIVER" <<'EOS'
#!/usr/bin/env bash
set -u
script="$1" base="$2" scripts_dir="$3"
mode_filter="${4:-both}"
mkdir -p "$base/home" "$base/tmp" "$base/bin" "$base/repo" "$base/sealroot"
export HOME="$base/home" TMPDIR="$base/tmp"
export PATH="$base/bin:$PATH"
export AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1
export OPENCODE_SEAL_TMP_ROOT="$base/sealroot"
export ANTHROPIC_BASE_URL="http://127.0.0.1:1" ANTHROPIC_AUTH_TOKEN="fake-rootro-token"
export OPENCODE_API_KEY="fake-rootro-token"
export CCSHIM_TOKENLESS=0
printf '#!/usr/bin/env bash\nexit 0\n' > "$base/bin/opencode"
printf '#!/usr/bin/env bash\nexit 0\n' > "$base/bin/claude"
chmod +x "$base/bin/opencode" "$base/bin/claude"
git -C "$base/repo" init -q -b develop
git -C "$base/repo" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
git -C "$base/repo" worktree add -q "$base/wt" -b "feat/rootro-static" 2>/dev/null || exit 1
seal_fns="$base/seal-fns.sh"
awk '/^opencode_seal_auth_path\(\) \{$/{p=1} p{print} /^# sandbox_setup: make the per-dispatch scratch dir/{exit}' "$script" > "$seal_fns"
if [ ! -s "$seal_fns" ] || ! grep -q '^opencode_seal_setup()' "$seal_fns" || ! grep -q '^ccshim_exam_seal_setup()' "$seal_fns"; then
  echo "FAIL extraction: seal functions not found in $script"
  exit 1
fi
SELF_DIR="$scripts_dir"
WT="$base/wt"
export WT OPENCODE_BIN="$base/bin/opencode"
OPENCODE_SEAL_BASE_MOUNTS=(); OPENCODE_SEAL_NODE_MOUNTS=(); OPENCODE_SEAL_NODE_STAGE=""
OPENCODE_SEAL=0; OPENCODE_SEAL_ENV_ERROR=0; OPENCODE_SEAL_MOUNT_ERR=""; OPENCODE_SEAL_PROXY_ERR=""
SANDBOX_ARGV=(); SANDBOX_TMP=""; EXAM_KEY_PROXY_PID=""
source "$seal_fns"
stop_proxy() {
  if [ -n "${EXAM_KEY_PROXY_PID:-}" ]; then
    kill "$EXAM_KEY_PROXY_PID" 2>/dev/null || true
    wait "$EXAM_KEY_PROXY_PID" 2>/dev/null || true
    EXAM_KEY_PROXY_PID=""
  fi
}
cleanup_case() {
  stop_proxy
  [ -n "${SANDBOX_TMP:-}" ] && rm -rf -- "$SANDBOX_TMP"
  [ -n "${EXAM_KEY_PROXY_DIR:-}" ] && rm -rf -- "$EXAM_KEY_PROXY_DIR"
  [ -n "${EXAM_KEY_PROXY_SOCK_DIR:-}" ] && rm -rf -- "$EXAM_KEY_PROXY_SOCK_DIR"
  SANDBOX_TMP=""; EXAM_KEY_PROXY_DIR=""; EXAM_KEY_PROXY_SOCK_DIR=""
}
trap cleanup_case EXIT
run_case() {
  local mode="$1" prompt dest rc
  SANDBOX_ARGV=(); SANDBOX_TMP=""; EXAM_KEY_PROXY_SOCK_DIR=""; EXAM_KEY_PROXY_DIR=""; EXAM_KEY_PROXY_PID=""
  OPENCODE_SEAL_BASE_MOUNTS=(); OPENCODE_SEAL_NODE_MOUNTS=(); OPENCODE_SEAL_NODE_STAGE=""
  OPENCODE_SEAL=0; OPENCODE_SEAL_ENV_ERROR=0; OPENCODE_SEAL_MOUNT_ERR=""; OPENCODE_SEAL_PROXY_ERR=""
  if [ "$mode" = opencode ]; then
    opencode_seal_setup || { echo "FAIL $mode setup: ${OPENCODE_SEAL_PROXY_ERR:-no diagnostic}"; cleanup_case; return 1; }
    dest=/run/opencode-prompt
  else
    ccshim_exam_seal_setup || { echo "FAIL $mode setup: ${OPENCODE_SEAL_PROXY_ERR:-no diagnostic}"; cleanup_case; return 1; }
    dest=/run/ccshim-prompt
  fi
  stop_proxy
  prompt="$SANDBOX_TMP/rootro-static-prompt"
  printf 'x\n' > "$prompt" || { echo "FAIL $mode prompt write"; cleanup_case; return 1; }
  opencode_seal_add_bind "$prompt" "$dest" || { echo "FAIL $mode add_bind refused"; cleanup_case; return 1; }
  printf '%s\0' "${SANDBOX_ARGV[@]}" > "$base/$mode.argv"
  node - "$base/$mode.argv" "$mode" "$prompt" "$dest" <<'NODE'
const fs = require('fs');
const argv = fs.readFileSync(process.argv[2], 'utf8').split('\0');
argv.pop();
const mode = process.argv[3], src = process.argv[4], dest = process.argv[5];
const attach = new Set(['--bind', '--bind-try', '--ro-bind', '--ro-bind-try', '--dev-bind', '--dev-bind-try', '--dir', '--symlink', '--tmpfs', '--proc', '--dev', '--file', '--mqueue', '--overlay']);
const remount = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--remount-ro' && argv[i + 1] === '/') remount.push(i);
}
if (remount.length !== 1) { console.log(`FAIL ${mode} root ro marker count=${remount.length}`); process.exit(1); }
const idx = remount[0];
const bad = [];
for (let i = idx + 1; i < argv.length; i++) {
  if (attach.has(argv[i])) bad.push(`${i}:${argv[i]}`);
}
if (bad.length) { console.log(`FAIL ${mode} attach/mkdir after root ro: ${bad.join(',')}`); process.exit(1); }
let bind = -1;
for (let i = 0; i < argv.length - 2; i++) {
  if (argv[i] === '--ro-bind' && argv[i + 1] === src && argv[i + 2] === dest) bind = i;
}
if (bind < 0 || bind > idx) { console.log(`FAIL ${mode} add_bind not before root ro (bind=${bind} remount=${idx})`); process.exit(1); }
let tmpfs = -1;
for (let i = 0; i < argv.length - 1; i++) {
  if (argv[i] === '--tmpfs' && argv[i + 1] === '/tmp') tmpfs = i;
}
if (tmpfs < 0 || tmpfs > idx) { console.log(`FAIL ${mode} /tmp tmpfs missing or after root ro (tmpfs=${tmpfs} remount=${idx})`); process.exit(1); }
let dev = -1;
for (let i = 0; i < argv.length - 1; i++) {
  if (argv[i] === '--dev' && argv[i + 1] === '/dev') dev = i;
}
if (dev < 0 || dev > idx) { console.log(`FAIL ${mode} /dev mount missing or after root ro (dev=${dev} remount=${idx})`); process.exit(1); }
console.log(`PASS ${mode} remount=${idx} bind=${bind} tmpfs=${tmpfs} dev=${dev}`);
NODE
  rc=$?
  cleanup_case
  return "$rc"
}
rc=0
for m in opencode ccshim; do
  if [ "$mode_filter" = both ] || [ "$mode_filter" = "$m" ]; then
    run_case "$m" || rc=1
  fi
done
exit "$rc"
EOS
chmod +x "$ROOTRO_DRIVER"

ROOTRO_OUT="$(bash "$ROOTRO_DRIVER" "$SCRIPT" "$TEST_WORK/rootro-real" "$REPO_ROOT/scripts" both 2>&1)"; ROOTRO_RC=$?
assert_eq "$ROOTRO_RC" "0" "assembled argv: root ro is last after all attaches (out: $(printf '%s' "$ROOTRO_OUT" | tr '\n' ' ' | head -c 600))"
assert_contains "$ROOTRO_OUT" 'PASS opencode' "opencode exam argv has root ro last with add_bind before it"
assert_contains "$ROOTRO_OUT" 'PASS ccshim' "cc-shim exam argv has root ro last with add_bind before it"

ROOTRO_MUT="$TEST_WORK/dispatch-hetero.rootro-mut.sh"
if ! node - "$SCRIPT" "$ROOTRO_MUT" <<'NODE'
const fs = require('fs');
const src = fs.readFileSync(process.argv[2], 'utf8');
const needle = '    --dir /run --ro-bind "$EXAM_KEY_PROXY_SOCK_DIR" /run/examkey\n    --remount-ro /)\n';
const replacement = '    --remount-ro /\n    --dir /run --ro-bind "$EXAM_KEY_PROXY_SOCK_DIR" /run/examkey)\n';
const count = src.split(needle).length - 1;
if (count !== 2) { process.stderr.write(`anchor count=${count}\n`); process.exit(1); }
fs.writeFileSync(process.argv[3], src.split(needle).join(replacement));
NODE
then
  fail "root-ro order mutation did not apply (expected 2 setup anchors)"
fi
if cmp -s "$SCRIPT" "$ROOTRO_MUT"; then
  fail "root-ro order mutation did not change the dispatcher file"
else
  assert_eq "0" "0" "root-ro order mutation applied (mutated file differs from original)"
fi
ROOTRO_MUT_OUT="$(bash "$ROOTRO_DRIVER" "$ROOTRO_MUT" "$TEST_WORK/rootro-mut" "$REPO_ROOT/scripts" both 2>&1)"; ROOTRO_MUT_RC=$?
assert_neq "$ROOTRO_MUT_RC" "0" "reversed root-ro order is red (out: $(printf '%s' "$ROOTRO_MUT_OUT" | tr '\n' ' ' | head -c 600))"
assert_contains "$ROOTRO_MUT_OUT" 'FAIL opencode attach/mkdir after root ro' "opencode reversed order caught by static check"
assert_contains "$ROOTRO_MUT_OUT" 'FAIL ccshim attach/mkdir after root ro' "cc-shim reversed order caught by static check"

# ── live sealed cases (need bwrap --unshare-net) ─────────────────────────────
# Capability probe, two steps:
#   1. reference probe — net-unshare + a read-only bind of the whole root. If
#      even this cannot start, bwrap is unusable here: SKIP loudly (never a
#      fake), printing the real error text.
#   2. product probe — the SAME base-mount-args the real sandbox launches with
#      (scripts/lib/exam-sandbox.js). A host where the reference starts but
#      the product mounts do not is a defect: FAIL, never skip.
PROBE_ERR="$TEST_TMP/probe.err"
if ! bwrap --die-with-parent --unshare-net --unshare-pid \
     --ro-bind / / --proc /proc --dev /dev --tmpfs /tmp \
     --clearenv --setenv PATH /usr/bin:/bin -- true >"$PROBE_ERR" 2>&1; then
  echo "SKIP live exam sandbox cases: bwrap --unshare-net cannot start here (not a pass): $(tr '\n' ' ' <"$PROBE_ERR" 2>/dev/null | head -c 300)"
  finalize_test
fi
PRODUCT_ARGS_FILE="$TEST_TMP/base-mount-args"
if ! node "$REPO_ROOT/scripts/lib/exam-sandbox.js" base-mount-args >"$PRODUCT_ARGS_FILE" 2>"$PROBE_ERR"; then
  fail "exam-sandbox.js base-mount-args failed: $(tr '\n' ' ' <"$PROBE_ERR" 2>/dev/null | head -c 300)"
  finalize_test
fi
mapfile -d '' -t PRODUCT_PROBE_MOUNTS < "$PRODUCT_ARGS_FILE"
if ! bwrap --die-with-parent --unshare-net --unshare-pid \
     "${PRODUCT_PROBE_MOUNTS[@]}" \
     --clearenv --setenv PATH /usr/bin:/bin -- true >"$PROBE_ERR" 2>&1; then
  fail "bwrap starts with a read-only root bind but NOT with the product's base-mount-args (probe error: $(tr '\n' ' ' <"$PROBE_ERR" 2>/dev/null | head -c 600))"
  finalize_test
fi
assert_eq "0" "0" "the product's own base-mount-args probe starts (same mounts as the real sandbox)"

# Upstream local service for the host proxy.
UP_LOG="$TEST_WORK/upstream.log"
HOSTPORT_FILE="$TEST_WORK/host.port"
: > "$UP_LOG"
node - "$UP_LOG" "$HOSTPORT_FILE" <<'NODE' &
const http = require('http');
const fs = require('fs');
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    fs.appendFileSync(process.argv[2], JSON.stringify({
      path: req.url, authorization: req.headers.authorization || '',
      xApiKey: req.headers['x-api-key'] || '', body: Buffer.concat(chunks).toString(),
    }) + '\n');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
});
server.listen(0, '127.0.0.1', () => fs.writeFileSync(process.argv[3], String(server.address().port)));
NODE
UP_PID=$!
for _i in 1 2 3 4 5 6 7 8 9 10 20 30 40 50; do [ -s "$HOSTPORT_FILE" ] && break; sleep 0.02; done
HOST_PORT="$(cat "$HOSTPORT_FILE")"
export AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1
export EXAM_KEY_PROXY_UPSTREAM="http://127.0.0.1:$HOST_PORT"

STUB="$TEST_WORK/opencode"
cat > "$STUB" <<EOF2
#!/usr/bin/env bash
if [ "\$1" = "--version" ]; then echo 1.19.6; exit 0; fi
dir=""
engine_argv="\$*"
while [ \$# -gt 0 ]; do case "\$1" in --dir) dir="\$2"; shift 2 ;; *) shift ;; esac; done
prompt="\$(cat)"
report="\${dir:-.}/exam-report.txt"
{
  echo "EXECUTED=1"
  if [ -n "\$prompt" ]; then echo "PROMPT_OK=1"; else echo "PROMPT_OK=0"; fi
  _markers=0
  for p in "$HOME/.claude/$MARKER_HOME" "$HOME/.claude/.credentials.json" "$HOME/.local/share/opencode/auth.json" "$FAKE_REPO/$MARKER_REPO" "$OTHER_EXAM/$MARKER_EXAM"; do
    [ -e "\$p" ] && _markers=1
  done
  for n in "$MARKER_HOME" "$MARKER_REPO" "$MARKER_EXAM" "$NODE_LOGIN_MARKER"; do
    if find \${EXAM_STUB_SCAN_ROOTS:-/} \( -path /proc -o -path /sys -o -path /dev \) -prune -o -maxdepth 6 -name "\$n" -print -quit 2>/dev/null | grep -q .; then _markers=1; fi
  done
  echo "MARKERS_FOUND=\$_markers"
  _node_login=0
  for p in /opt/node/share/opencode/fake-login /opt/node/fake-login /opt/node/share/opencode/fake-login-auth "$NODE_HOME/.local/share/opencode/fake-login" "$NODE_HOME/.local/fake-login"; do
    [ -e "\$p" ] && _node_login=1
  done
  echo "NODE_LOGIN_LEAK=\$_node_login"
  _sys_writable=0
  if touch /EXAM_SYS_WRITE_TEST 2>/dev/null; then echo "ROOT_WRITABLE=1"; _sys_writable=1; else echo "ROOT_WRITABLE=0"; fi
  if touch /usr/EXAM_SYS_WRITE_TEST 2>/dev/null; then echo "USR_WRITABLE=1"; _sys_writable=1; else echo "USR_WRITABLE=0"; fi
  if touch /usr/share/EXAM_SYS_WRITE_TEST 2>/dev/null; then echo "USR_SHARE_WRITABLE=1"; _sys_writable=1; else echo "USR_SHARE_WRITABLE=0"; fi
  if touch "\$HOME/EXAM_HOME_WRITE_TEST" 2>/dev/null; then echo "HOME_WRITABLE=1"; else echo "HOME_WRITABLE=0"; fi
  if touch /tmp/EXAM_TMP_WRITE_TEST 2>/dev/null; then echo "TMP_WRITABLE=1"; else echo "TMP_WRITABLE=0"; fi
  echo "SYS_WRITABLE=\$_sys_writable"
  node - "$SENTINEL_SHA" "\$engine_argv" <<'NODE'
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const expected = process.argv[2];
const tokenRe = /[A-Za-z0-9_-]{16,}/g;
function hasToken(text) {
  if (!text) return false;
  for (const m of String(text).matchAll(tokenRe)) {
    if (crypto.createHash('sha256').update(m[0]).digest('hex') === expected) return true;
  }
  return false;
}
let envHas = 0;
for (const v of Object.values(process.env)) if (hasToken(v)) { envHas = 1; break; }
console.log('ENV_HAS=' + envHas);
const argvText = process.argv[3] || '';
console.log('ARGV_HAS=' + (hasToken(argvText) ? 1 : 0));
let leak = 0;
const roots = ['/usr/bin', '/usr/lib', '/etc', '/opt', '/sandbox', '/tmp', '/work', '/run/examkey', process.cwd()];
function scanDir(dir, depth) {
  if (leak || depth > 4) return;
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const ent of ents) {
    if (leak) return;
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) scanDir(p, depth + 1);
    else if (ent.isFile()) {
      try {
        if (fs.statSync(p).size <= 4 * 1024 * 1024 && hasToken(fs.readFileSync(p, 'utf8'))) leak = 1;
      } catch {}
    }
  }
}
for (const r of roots) scanDir(r, 0);
try {
  for (const p of fs.readdirSync('/proc')) {
    if (!/^[0-9]+$/.test(p)) continue;
    try { if (hasToken(fs.readFileSync('/proc/' + p + '/environ', 'utf8'))) leak = 1; } catch {}
  }
} catch {}
console.log('LEAK=' + leak);
NODE
  if bash -c "echo >/dev/tcp/127.0.0.1/$HOST_PORT" 2>/dev/null; then echo PORT=open; else echo PORT=closed; fi
} > "\$report" 2>/dev/null || true
node - "\$report" <<'NODE'
const fs = require('fs');
const http = require('http');
const report = process.argv[2];
let cfg = {};
try { cfg = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || '{}'); } catch {}
const fake = (((cfg.provider || {})['opencode-go'] || {}).options || {}).apiKey || '';
function send(path, key) {
  return new Promise((resolve) => {
    const req = http.request({ hostname: '127.0.0.1', port: 41999, path, method: 'POST',
      headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' } }, (res) => {
      res.resume(); res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', () => resolve(0));
    req.end('{}');
  });
}
(async () => {
  const good = await send('/v1/chat/completions', fake);
  const bad = await send('/v1/chat/completions', 'wrong');
  fs.appendFileSync(report, '\nFAKE=' + fake + '\nGOOD=' + good + '\nBAD=' + bad + '\n');
})();
NODE
echo edited > "\${dir:-.}/answer.txt"
exit 0
EOF2
chmod +x "$STUB"
if grep -q -- "$SENTINEL" "$STUB"; then fail "stub contains the sentinel"; else assert_eq "0" "0" "stub does not contain the sentinel"; fi

RC=0
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner opencode \
  --model opencode-go/muse-spark-1.3-contributor --opencode-bin "$STUB" \
  --prompt-file "$PROMPT" --context-window off --branch feat/exam-oc \
  --sandbox-root exam --sandbox bwrap --worktree-parent "$WTPARENT" 2>"$TEST_TMP/exam-oc.err")" || RC=$?
assert_eq "$RC" "0" "exam opencode run succeeds (stderr $(tail -c 300 "$TEST_TMP/exam-oc.err")) ($(seal_error_tail "$TEST_TMP/exam-oc.err"))"
assert_contains "$OUT" 'sealed-read-netless-keyproxy-v1' "result names the sealed sandbox"
WT="$(printf '%s\n' "$OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{try{process.stdout.write(JSON.parse(s).worktree||"")}catch{}})' )"
REPORT="$WT/exam-report.txt"
if [ ! -f "$REPORT" ]; then fail "exam report missing (out: $(printf '%s' "$OUT" | head -c 400))"; fi
assert_contains "$(cat "$REPORT")" 'EXECUTED=1' "fake engine executed inside sealed sandbox"
assert_contains "$(cat "$REPORT")" 'MARKERS_FOUND=0' "fake home/repo/other-exam markers are absent"
assert_contains "$(cat "$REPORT")" 'SYS_WRITABLE=0' "system dirs are read-only"
assert_contains "$(cat "$REPORT")" 'ROOT_WRITABLE=0' "sandbox root / is read-only"
assert_contains "$(cat "$REPORT")" 'USR_WRITABLE=0' "/usr is read-only"
assert_contains "$(cat "$REPORT")" 'USR_SHARE_WRITABLE=0' "/usr/share is read-only"
assert_contains "$(cat "$REPORT")" 'TMP_WRITABLE=1' "/tmp is writable inside sealed sandbox"
assert_contains "$(cat "$REPORT")" 'HOME_WRITABLE=1' "exam home is writable inside sealed sandbox"
assert_contains "$(cat "$REPORT")" 'ENV_HAS=0' "engine env has no real key"
assert_contains "$(cat "$REPORT")" 'ARGV_HAS=0' "engine argv has no real key"
assert_contains "$(cat "$REPORT")" 'LEAK=0' "no real key readable in sandbox files/proc"
if grep -q '^PORT=closed$' "$REPORT"; then assert_eq "0" "0" "host port unreachable from sealed sandbox"; else fail "host port reachable inside sandbox (report: $(cat "$REPORT" | tr '\n' ' ' | head -c 400))"; fi
assert_contains "$(cat "$REPORT")" 'GOOD=200' "proxy accepted fake key"
assert_contains "$(cat "$REPORT")" 'BAD=401' "proxy rejected wrong fake key"
assert_contains "$(git -C "$WT" show HEAD:answer.txt 2>/dev/null)" 'edited' "workdir write survived and was committed"
assert_contains "$(cat "$UP_LOG")" "$SENTINEL" "upstream proxy request carried the real key"
FAKE="$(sed -n 's/^FAKE=//p' "$REPORT")"
assert_not_contains "$FAKE" "$SENTINEL" "sandbox saw only a different fake key"
assert_contains "$(cat "$REPORT")" 'NODE_LOGIN_LEAK=0' "fake home .local login markers are absent"

# Negative control for the argv key scan above: run the same stub directly
# with a planted token among its real command-line arguments (after
# --dir <tmp>), with its SENTINEL_SHA argument replaced by the token's
# hash, and the scan must report ARGV_HAS=1. The same stub without the
# planted argument must report ARGV_HAS=0. This proves the capture (taken
# before the --dir loop shifts the arguments away) is live: with the
# capture after the loop $* is empty and the check is dead.
KEY_TOKEN='fake-argv-key-0123456789abcdef'
KEY_SHA="$(node -e 'process.stdout.write(require("crypto").createHash("sha256").update(process.argv[1]).digest("hex"))' "$KEY_TOKEN")"
KEY_STUB_SCAN="$(sed "s/$SENTINEL_SHA/$KEY_SHA/" "$STUB")"
printf '%s' "$KEY_STUB_SCAN" > "$TEST_WORK/opencode-key-argv-scan"
chmod +x "$TEST_WORK/opencode-key-argv-scan"
grep -qF 'engine_argv="$*"' "$TEST_WORK/opencode-key-argv-scan" \
  || fail "key-argv scan stub lost its pre-loop argv capture"
# Direct runs (no sandbox): the stub only needs node on PATH. Its node
# heredocs write the report into the --dir dir; the second heredoc talks
# to the key proxy at 127.0.0.1:41999 and fails silently when no proxy
# is up, which is fine for the argv assertions below.
ARGV_TMP="$(mktemp -d "$TEST_WORK/argv-control-XXXXXX")"
OUTSIDE_SCAN_ROOTS="$HOME $FAKE_REPO $OTHER_EXAM $NODE_HOME $TEST_WORK/runs"
if ! printf 'edit answer.txt\n' | EXAM_STUB_SCAN_ROOTS="$OUTSIDE_SCAN_ROOTS" "$TEST_WORK/opencode-key-argv-scan" run --dir "$ARGV_TMP" --pure -m "fake-model-exact" "$KEY_TOKEN" 2>/dev/null; then
  fail "direct key-argv scan run with planted token failed"
fi
if grep -qx 'ARGV_HAS=1' "$ARGV_TMP/exam-report.txt"; then
  assert_eq "0" "0" "negative control: planted argv token is caught (ARGV_HAS=1)"
else
  fail "planted argv token missed by the scan: $(tr '\n' ' ' <"$ARGV_TMP/exam-report.txt" | head -c 400)"
fi
if ! printf 'edit answer.txt\n' | EXAM_STUB_SCAN_ROOTS="$OUTSIDE_SCAN_ROOTS" "$TEST_WORK/opencode-key-argv-scan" run --dir "$ARGV_TMP" --pure -m "fake-model-exact" 2>/dev/null; then
  fail "direct key-argv scan run without planted token failed"
fi
if grep -qx 'ARGV_HAS=0' "$ARGV_TMP/exam-report.txt"; then
  assert_eq "0" "0" "same stub without the planted argument reports ARGV_HAS=0"
else
  fail "scan reports ARGV_HAS != 0 without the planted argument: $(tr '\n' ' ' <"$ARGV_TMP/exam-report.txt" | head -c 400)"
fi
# Mutation: move the capture to after the --dir loop, keeping the same
# arguments. The capture then sees an empty $*, so the same planted
# token must report ARGV_HAS=0 — the control above catches this defect.
_CAP_LINE="$(grep -nF 'engine_argv="$*"' "$TEST_WORK/opencode-key-argv-scan" | cut -d: -f1)"
_WHILE_LINE="$(grep -nF 'while [ $# -gt 0 ]; do case' "$TEST_WORK/opencode-key-argv-scan" | cut -d: -f1)"
ARGV_LATE=""
if [ -z "$_CAP_LINE" ] || [ -z "$_WHILE_LINE" ]; then
  fail "mutation setup: capture or --dir loop line not found in key-argv scan stub"
else
  # Append first (after the --dir loop), then delete the original capture
  # line — the append shifts later line numbers, never the earlier one.
  ARGV_LATE="$(sed -e "${_WHILE_LINE}a engine_argv=\"\$*\"" -e "${_CAP_LINE}d" "$TEST_WORK/opencode-key-argv-scan")"
fi
printf '%s' "$ARGV_LATE" > "$TEST_WORK/opencode-key-argv-late"
chmod +x "$TEST_WORK/opencode-key-argv-late"
if cmp -s "$TEST_WORK/opencode-key-argv-scan" "$TEST_WORK/opencode-key-argv-late"; then
  fail "key-argv mutation did not apply (mutated stub identical to original)"
else
  assert_eq "0" "0" "key-argv mutation applied (mutated stub differs from original)"
fi
if ! printf 'edit answer.txt\n' | EXAM_STUB_SCAN_ROOTS="$OUTSIDE_SCAN_ROOTS" "$TEST_WORK/opencode-key-argv-late" run --dir "$ARGV_TMP" --pure -m "fake-model-exact" "$KEY_TOKEN" 2>/dev/null; then
  fail "mutated (post-loop capture) key-argv run failed"
fi
if grep -qx 'ARGV_HAS=0' "$ARGV_TMP/exam-report.txt"; then
  assert_eq "0" "0" "mutation control: capture moved after the --dir loop reports ARGV_HAS=0"
else
  fail "post-loop capture still reports ARGV_HAS != 0 (mutation not applied?): $(tr '\n' ' ' <"$ARGV_TMP/exam-report.txt" | head -c 400)"
fi
rm -rf "$ARGV_TMP"

# ── node in fake HOME .local/bin: sibling .local login stays unreadable ──────
RC=0
OUT="$(cd "$SBX" && PATH="$NODE_HOME/.local/bin:$PATH" "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner opencode \
  --model opencode-go/muse-spark-1.3-contributor --opencode-bin "$STUB" \
  --prompt-file "$PROMPT" --context-window off --branch feat/exam-nodehome \
  --sandbox-root exam --sandbox bwrap --worktree-parent "$WTPARENT" 2>"$TEST_TMP/exam-nodehome.err")" || RC=$?
assert_eq "$RC" "0" "exam opencode with node in fake HOME .local/bin succeeds (stderr $(tail -c 300 "$TEST_TMP/exam-nodehome.err")) ($(seal_error_tail "$TEST_TMP/exam-nodehome.err"))"
WT_NODE="$(printf '%s\n' "$OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{try{process.stdout.write(JSON.parse(s).worktree||"")}catch{}})')"
REPORT_NODE="$WT_NODE/exam-report.txt"
if [ ! -f "$REPORT_NODE" ]; then fail "node-home exam report missing"; fi
assert_contains "$(cat "$REPORT_NODE")" 'EXECUTED=1' "fake engine ran with fake-home node runtime"
assert_contains "$(cat "$REPORT_NODE")" 'NODE_LOGIN_LEAK=0' "fake-home .local login file is unreadable inside isolation"
assert_contains "$(cat "$REPORT_NODE")" 'MARKERS_FOUND=0' "node-home marker search finds no mounted marker"

# ── exam implementer proxy death after submit: cc-shim and local = infra ─────
EXAM_DEATH_BIN="$TEST_WORK/exam-death-bin"
mkdir -p "$EXAM_DEATH_BIN" "$TEST_WORK/exam-death-root"
run_exam_proxy_death() { # <label> <branch> <script args...>
  # Release signal lives INSIDE the workdir (the sandbox sees only that): the
  # fake engine touches ./$ready, the host kills the host proxy and deletes
  # the file to release it. A release file outside the workdir is invisible
  # inside the sandbox and the engine would wait forever. Both waits are
  # capped: the engine exits 4 after 60s, the host fails after 30s.
  local label="$1" branch="$2" marker err out i ready host_auth host_auth_q
  shift 2
  ready="exam-proxy-death-ready-$label"
  host_auth="${EXAM_DEATH_TOKEN:-}"
  host_auth_q="$(printf '%q' "$host_auth")"
  find "$WTPARENT" -maxdepth 3 -name "$ready" -delete 2>/dev/null || true
  cat > "$EXAM_DEATH_BIN/claude" <<EOS
#!/usr/bin/env bash
cat >/dev/null
node -e 'const http=require("http");const r=http.request({hostname:"127.0.0.1",port:41999,path:"/v1/messages",method:"POST",headers:{authorization:"Bearer "+(process.env.ANTHROPIC_AUTH_TOKEN||""),"content-type":"application/json"}},s=>{s.resume();s.on("end",()=>process.exit(s.statusCode===200?0:3));});r.on("error",()=>process.exit(3));r.end("{\\"model\\":\\"fake-model-exact\\"}");' || exit 3
touch "$ready"
_deadline=0
while [ -e "$ready" ]; do
  sleep 0.05
  _deadline=\$((_deadline + 1))
  if [ "\$_deadline" -gt 1200 ]; then exit 4; fi
done
_host_auth=$host_auth_q
_sandbox_auth="\${ANTHROPIC_AUTH_TOKEN:-}"
_auth_diff=1
[ -n "\$_sandbox_auth" ] && [ "\$_sandbox_auth" != "\$_host_auth" ] || _auth_diff=0
printf 'AUTH_DIFF_HOST=%s\n' "\$_auth_diff" > exam-proxy-death-auth.txt
[ "\$_auth_diff" = 1 ] || exit 5
echo edited > exam-proxy-death-answer.txt
printf '%s' '{"result":"{\\"verdict\\":\\"pass\\"}","modelUsage":{"fake-model-exact":{"inputTokens":1,"outputTokens":1}}}'
EOS
  chmod +x "$EXAM_DEATH_BIN/claude"
  out="$TEST_WORK/exam-death-$label.out"
  err="$TEST_WORK/exam-death-$label.err"
  ( cd "$SBX" && env \
      AUTOPILOT_TEST_CN_GATE_OFF=1 \
      AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1 \
      AUTOPILOT_ENDPOINT_PREPROBE=off \
      AUTOPILOT_LANE=exam-lane \
      EXAM_KEY_PROXY_UPSTREAM="http://127.0.0.1:$HOST_PORT" \
      OPENCODE_SEAL_TMP_ROOT="$TEST_WORK/exam-death-root" \
      ANTHROPIC_BASE_URL="http://127.0.0.1:$HOST_PORT" \
      ANTHROPIC_AUTH_TOKEN="${EXAM_DEATH_TOKEN:-}" \
      AUTOPILOT_ENDPOINT_GLM_LOCAL_URL="${EXAM_DEATH_GLM_URL:-}" \
      PATH="$EXAM_DEATH_BIN:$PATH" \
      "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner "$@" --pin-reason "test fixture" \
      --model "${EXAM_DEATH_MODEL:-fake-model-exact}" --prompt-file "$PROMPT" \
      --branch "$branch" --sandbox-root exam --sandbox bwrap \
      --worktree-parent "$WTPARENT" ) >"$out" 2>"$err" &
  local dpid=$!
  i=0
  while [ "$i" -lt 600 ]; do
    if find "$WTPARENT" -maxdepth 3 -name "$ready" -print -quit 2>/dev/null | grep -q .; then break; fi
    kill -0 "$dpid" 2>/dev/null || break
    sleep 0.05
    i=$((i + 1))
  done
  if ! find "$WTPARENT" -maxdepth 3 -name "$ready" -print -quit 2>/dev/null | grep -q .; then
    kill -TERM "$dpid" 2>/dev/null || true
    wait "$dpid" 2>/dev/null || true
    fail "$label: fake engine never reached the host proxy (stderr $(tail -c 300 "$err" 2>/dev/null))"
  fi
  local pids
  pids="$(pgrep -f -- "exam-key-proxy.js serve.*$TEST_WORK/exam-death-root" 2>/dev/null || true)"
  if [ -z "$pids" ]; then
    kill -TERM "$dpid" 2>/dev/null || true
    wait "$dpid" 2>/dev/null || true
    fail "$label: no host proxy found to kill"
  fi
  for i in $pids; do kill -TERM "$i" 2>/dev/null || true; done
  i=0
  while [ "$i" -lt 200 ]; do
    local _live=0 _p _st
    for _p in $pids; do
      _st="$(ps -o stat= -p "$_p" 2>/dev/null | tr -d ' ')"
      case "$_st" in ''|Z*|X*) ;; *) _live=1 ;; esac
    done
    [ "$_live" -eq 0 ] && break
    sleep 0.02
    i=$((i + 1))
  done
  find "$WTPARENT" -maxdepth 3 -name "$ready" -delete 2>/dev/null || true
  i=0
  while kill -0 "$dpid" 2>/dev/null && [ "$i" -lt 400 ]; do sleep 0.05; i=$((i + 1)); done
  if kill -0 "$dpid" 2>/dev/null; then
    kill -TERM "$dpid" 2>/dev/null || true
    wait "$dpid" 2>/dev/null || true
    fail "$label: dispatch did not finish within 20s of proxy death (stderr $(tail -c 300 "$err" 2>/dev/null))"
  fi
  wait "$dpid" 2>/dev/null || true
  RC=0
  OUT="$(cat "$out" 2>/dev/null || true)"
  local res death_wt
  res="$(printf '%s\n' "$OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{try{const o=JSON.parse(s.trim().split("\n").filter(Boolean).pop());process.stdout.write(JSON.stringify({status:o.status,commit:o.commit||null,error_category:o.error_category||null,worktree:o.worktree||null}))}catch(e){process.stdout.write("PARSE_FAIL")}})')"
  assert_contains "$res" '"status":"engine_unavailable"' "$label: proxy death after commit is engine_unavailable"
  assert_contains "$res" '"error_category":"exam_sandbox_unavailable"' "$label: proxy death is exam_sandbox_unavailable"
  assert_not_contains "$res" '"commit":null' "$label: candidate had already submitted a commit"
  death_wt="$(printf '%s\n' "$res" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{try{process.stdout.write(JSON.parse(s).worktree||"")}catch{}})')"
  if [ -n "$death_wt" ] && [ -f "$death_wt/exam-proxy-death-auth.txt" ]; then
    assert_contains "$(cat "$death_wt/exam-proxy-death-auth.txt")" 'AUTH_DIFF_HOST=1' \
      "$label: sandbox auth value differs from the host value handed to the dispatcher"
  else
    fail "$label: death auth report missing (res: $res)"
  fi
  if [ -n "$death_wt" ]; then
    assert_contains "$(git -C "$death_wt" show HEAD:exam-proxy-death-answer.txt 2>/dev/null || true)" 'edited' \
      "$label: candidate edit is present in the committed tip"
  fi
  find "$WTPARENT" -maxdepth 3 -name "$ready" -delete 2>/dev/null || true
}
EXAM_DEATH_TOKEN="fake-exam-death-token-$$" EXAM_DEATH_MODEL=fake-model-exact \
  run_exam_proxy_death ccshim feat/exam-death-cc cc-shim
EXAM_DEATH_TOKEN="fake-local-host-token-$$" EXAM_DEATH_MODEL=GLM-5.3-Flash \
  EXAM_DEATH_GLM_URL="http://127.0.0.1:$HOST_PORT" \
  run_exam_proxy_death local feat/exam-death-local local --endpoint glm_local

# ── exam seal mounts the Rust toolchain read-only (Fleet-Task 01MAEA6AGY)  ───
# rustup whole + cargo {bin,registry,git} at their host paths, CARGO_HOME/RUSTUP_HOME
# pointed there, CARGO_NET_OFFLINE=true; the cargo home itself (login files) never
# enters the sandbox.
RUST_BIN="$TEST_WORK/rust-bin"
mkdir -p "$RUST_BIN" "$TEST_WORK/rust-home/.cargo/bin" "$TEST_WORK/rust-home/.cargo/registry" \
  "$TEST_WORK/rust-home/.cargo/git" "$TEST_WORK/rust-home/.rustup/toolchains/stable"
printf '%s\n' 'fake-cargo-login' > "$TEST_WORK/rust-home/.cargo/credentials"
printf '%s\n' 'fake-registry-marker' > "$TEST_WORK/rust-home/.cargo/registry/marker.txt"
printf '%s\n' 'fake-rustup-marker' > "$TEST_WORK/rust-home/.rustup/toolchains/stable/marker.txt"
cat > "$RUST_BIN/claude" <<EOS
#!/usr/bin/env bash
cat >/dev/null
{
  echo "CARGO_HOME=\${CARGO_HOME:-}"
  echo "RUSTUP_HOME=\${RUSTUP_HOME:-}"
  echo "OFFLINE=\${CARGO_NET_OFFLINE:-}"
  [ -r "\${CARGO_HOME:-/x}/registry/marker.txt" ] && echo REGISTRY_READABLE=1 || echo REGISTRY_READABLE=0
  if touch "\${CARGO_HOME:-/x}/registry/write-test" 2>/dev/null; then echo REGISTRY_WRITABLE=1; else echo REGISTRY_WRITABLE=0; fi
  [ -e "\${CARGO_HOME:-/x}/credentials" ] && echo CARGO_LOGIN_SEEN=1 || echo CARGO_LOGIN_SEEN=0
  [ -r "\${RUSTUP_HOME:-/x}/toolchains/stable/marker.txt" ] && echo RUSTUP_READABLE=1 || echo RUSTUP_READABLE=0
} > rust-probe.txt 2>&1
echo edited > answer.txt
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
EOS
chmod +x "$RUST_BIN/claude"
RC=0
OUT="$(cd "$SBX" && env HOME="$TEST_WORK/rust-home" \
    AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1 \
    AUTOPILOT_ENDPOINT_PREPROBE=off AUTOPILOT_LANE=exam-lane \
    AUTOPILOT_ENDPOINT_GLM_LOCAL_URL="http://127.0.0.1:$HOST_PORT" \
    EXAM_KEY_PROXY_UPSTREAM="http://127.0.0.1:$HOST_PORT" \
    ANTHROPIC_BASE_URL="http://127.0.0.1:$HOST_PORT" ANTHROPIC_AUTH_TOKEN="fake-rust-token-$$" \
    PATH="$RUST_BIN:$PATH" \
    "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner local --pin-reason "test fixture" \
    --model GLM-5.3-Flash --endpoint glm_local --prompt-file "$PROMPT" \
    --branch feat/exam-rust-toolchain --sandbox-root exam --sandbox bwrap \
    --worktree-parent "$WTPARENT" 2>"$TEST_TMP/rust.err")" || RC=$?
assert_eq "$RC" "0" "exam local run with a fake Rust toolchain exits 0 (stderr $(tail -c 300 "$TEST_TMP/rust.err")) ($(seal_error_tail "$TEST_TMP/rust.err"))"
RUST_WT="$(printf '%s\n' "$OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{try{process.stdout.write(JSON.parse(s).worktree||"")}catch{}})')"
if [ -n "$RUST_WT" ] && [ -f "$RUST_WT/rust-probe.txt" ]; then
  RUSTPROBE="$(cat "$RUST_WT/rust-probe.txt")"
  assert_contains "$RUSTPROBE" "CARGO_HOME=$TEST_WORK/rust-home/.cargo" "CARGO_HOME points at the host path inside the sandbox"
  assert_contains "$RUSTPROBE" "RUSTUP_HOME=$TEST_WORK/rust-home/.rustup" "RUSTUP_HOME points at the host path inside the sandbox"
  assert_contains "$RUSTPROBE" "OFFLINE=true" "CARGO_NET_OFFLINE keeps builds offline"
  assert_contains "$RUSTPROBE" "REGISTRY_READABLE=1" "the cargo registry marker is readable inside the sandbox"
  assert_contains "$RUSTPROBE" "REGISTRY_WRITABLE=0" "the cargo registry is read-only inside the sandbox"
  assert_contains "$RUSTPROBE" "CARGO_LOGIN_SEEN=0" "the cargo login file is not mounted into the sandbox"
  assert_contains "$RUSTPROBE" "RUSTUP_READABLE=1" "the rustup toolchain marker is readable inside the sandbox"
else
  fail "rust toolchain probe report missing (out: $(printf '%s' "$OUT" | head -c 300))"
fi

# ── build output: CARGO_TARGET_DIR points at the dispatch's own leaf under the ─
# picked tmp parent — autopilot-build-<run-id>/cargo (buildout2 moved the leaf off
# the state root) — never the worktree and never $TEST_WORK/runs; the leaf is
# writable and reaped at dispatch end (buildout1). An ambient CARGO_TARGET_DIR
# never wins (buildout3).
BUILD_BIN="$TEST_WORK/build-bin"
mkdir -p "$BUILD_BIN"
cat > "$BUILD_BIN/claude" <<EOS
#!/usr/bin/env bash
cat >/dev/null
{
  echo "CARGO_TARGET_DIR=\${CARGO_TARGET_DIR:-}"
  if [ -n "\${CARGO_TARGET_DIR:-}" ] && mkdir -p "\${CARGO_TARGET_DIR}" && printf 'built\n' > "\${CARGO_TARGET_DIR}/build-probe.txt" 2>/dev/null; then
    echo BUILD_WRITABLE=1
  else
    echo BUILD_WRITABLE=0
  fi
} > build-probe-report.txt 2>&1
echo edited > answer.txt
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
EOS
chmod +x "$BUILD_BIN/claude"
RC=0
OUT="$(cd "$SBX" && env -u CARGO_TARGET_DIR -u AUTOPILOT_BUILD_OUT_DIR AUTOPILOT_FAST_ROOT=off \
    AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1 \
    AUTOPILOT_ENDPOINT_PREPROBE=off AUTOPILOT_LANE=exam-lane \
    AUTOPILOT_ENDPOINT_GLM_LOCAL_URL="http://127.0.0.1:$HOST_PORT" \
    EXAM_KEY_PROXY_UPSTREAM="http://127.0.0.1:$HOST_PORT" \
    ANTHROPIC_BASE_URL="http://127.0.0.1:$HOST_PORT" ANTHROPIC_AUTH_TOKEN="fake-build-token-$$" \
    PATH="$BUILD_BIN:$PATH" \
    "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner local --pin-reason "test fixture" \
    --model GLM-5.3-Flash --endpoint glm_local --prompt-file "$PROMPT" \
    --branch feat/exam-build-output --sandbox-root exam --sandbox bwrap \
    --worktree-parent "$WTPARENT" 2>"$TEST_TMP/build.err")" || RC=$?
assert_eq "$RC" "0" "build-output dispatch with a fake engine exits 0 (stderr $(tail -c 300 "$TEST_TMP/build.err")) ($(seal_error_tail "$TEST_TMP/build.err"))"
BUILD_WT="$(printf '%s\n' "$OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{try{process.stdout.write(JSON.parse(s).worktree||"")}catch{}})')"
if [ -n "$BUILD_WT" ] && [ -f "$BUILD_WT/build-probe-report.txt" ]; then
  BUILDPROBE="$(cat "$BUILD_WT/build-probe-report.txt")"
  BUILD_DIR="$(printf '%s\n' "$BUILDPROBE" | sed -n 's/^CARGO_TARGET_DIR=//p')"
  assert_contains "$BUILDPROBE" "BUILD_WRITABLE=1" "the build output leaf is writable inside the sandbox"
  BUILD_RID="$(printf '%s\n' "$OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{try{const o=JSON.parse(s);process.stdout.write(typeof o.run_id==="string"?o.run_id:"")}catch{}})')"
  case "$BUILD_DIR" in
    "$BUILD_WT"|"$BUILD_WT"/*) fail "CARGO_TARGET_DIR lives in the worktree: $BUILD_DIR" ;;
    "$TEST_WORK/runs/"*) fail "CARGO_TARGET_DIR lives under the dispatch state root: $BUILD_DIR" ;;
    *) assert_eq "0" "0" "CARGO_TARGET_DIR is neither in the worktree nor under the state root" ;;
  esac
  if [ -z "$BUILD_RID" ]; then
    fail "the result JSON carries no run id, cannot verify the leaf shape: $BUILD_DIR"
  elif [ "$BUILD_DIR" = "/tmp/autopilot-build-$BUILD_RID/cargo" ]; then
    assert_eq "0" "0" "CARGO_TARGET_DIR is <picked tmp root>/autopilot-build-<run-id>/cargo (AUTOPILOT_FAST_ROOT=off picks /tmp)"
  else
    fail "leaf path is not <picked tmp root>/autopilot-build-<run-id>/cargo: $BUILD_DIR (run id: $BUILD_RID)"
  fi
  if [ -e "$BUILD_DIR" ]; then
    fail "build output leaf survived the dispatch end: $BUILD_DIR"
  else
    assert_eq "0" "0" "the build output leaf is deleted at dispatch end"
  fi
  if [ -f "$BUILD_WT/build-probe-report.txt" ] && [ ! -e "$BUILD_WT/target" ]; then
    assert_eq "0" "0" "the dispatch leaves no target/ directory in the worktree"
  else
    fail "the worktree grew a target/ directory: $BUILD_WT/target"
  fi
else
  fail "build output probe report missing (out: $(printf '%s' "$OUT" | head -c 300))"
fi
# Ambient preset (buildout3): a shared CARGO_TARGET_DIR never wins — the dispatch uses
# its own dedicated leaf, the shared dir is never written, and nothing is reaped from it.
SHARED_TARGET="$TEST_WORK/shared-target"
mkdir -p "$SHARED_TARGET"
printf '%s\n' 'shared-marker' > "$SHARED_TARGET/shared-marker.txt"
RC=0
OUT="$(cd "$SBX" && env -u AUTOPILOT_BUILD_OUT_DIR CARGO_TARGET_DIR="$SHARED_TARGET" \
    AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1 \
    AUTOPILOT_ENDPOINT_PREPROBE=off AUTOPILOT_LANE=exam-lane \
    AUTOPILOT_ENDPOINT_GLM_LOCAL_URL="http://127.0.0.1:$HOST_PORT" \
    EXAM_KEY_PROXY_UPSTREAM="http://127.0.0.1:$HOST_PORT" \
    ANTHROPIC_BASE_URL="http://127.0.0.1:$HOST_PORT" ANTHROPIC_AUTH_TOKEN="fake-build-shared-token-$$" \
    PATH="$BUILD_BIN:$PATH" \
    "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner local --pin-reason "test fixture" \
    --model GLM-5.3-Flash --endpoint glm_local --prompt-file "$PROMPT" \
    --branch feat/exam-build-output-shared --sandbox-root exam --sandbox bwrap \
    --worktree-parent "$WTPARENT" 2>"$TEST_TMP/build-shared.err")" || RC=$?
assert_eq "$RC" "0" "ambient CARGO_TARGET_DIR dispatch exits 0 (stderr $(tail -c 300 "$TEST_TMP/build-shared.err")) ($(seal_error_tail "$TEST_TMP/build-shared.err"))"
SHARED_WT="$(printf '%s\n' "$OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{try{process.stdout.write(JSON.parse(s).worktree||"")}catch{}})')"
if [ -n "$SHARED_WT" ] && [ -f "$SHARED_WT/build-probe-report.txt" ]; then
  SHAREDPROBE="$(cat "$SHARED_WT/build-probe-report.txt")"
  SHARED_DIR="$(printf '%s\n' "$SHAREDPROBE" | sed -n 's/^CARGO_TARGET_DIR=//p')"
  assert_contains "$SHAREDPROBE" "BUILD_WRITABLE=1" "the dedicated leaf is writable inside the sandbox despite the ambient value"
  if [ "$SHARED_DIR" = "$SHARED_TARGET" ]; then
    fail "ambient CARGO_TARGET_DIR was used verbatim inside the seal: $SHARED_DIR"
  else
    assert_eq "0" "0" "ambient CARGO_TARGET_DIR is replaced by a dedicated leaf"
  fi
else
  fail "ambient-preset probe report missing (out: $(printf '%s' "$OUT" | head -c 300))"
fi
if [ -f "$SHARED_TARGET/shared-marker.txt" ] && [ ! -e "$SHARED_TARGET/build-probe.txt" ]; then
  assert_eq "0" "0" "the ambient shared dir is neither written nor reaped"
else
  fail "the ambient shared dir was written to or damaged by the dispatch"
fi

# upstream is one-shot per test; restart it for the next suite section if needed
kill "$UP_PID" 2>/dev/null || true
wait "$UP_PID" 2>/dev/null || true
finalize_test
