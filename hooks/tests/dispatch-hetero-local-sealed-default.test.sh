#!/usr/bin/env bash
# isolation-exempt: 會起派工沙箱，隔離裡開不了第二層 bwrap
# dispatch-hetero-local-sealed-default.test.sh — daily local dispatch defaults to the
# sealed exam root (Fleet-Task 01MAEA6AGY0KW7Y5V3JM6HWT3K). A cc-shim route on a
# registered local endpoint without --sandbox-root runs under the sealed networkless
# key-proxy sandbox (no root bind, --unshare-net, staged engine); an explicit
# --sandbox-root host or --fleet-readonly on such a route is a refusal; remote
# runners are untouched byte-for-byte, and the remote cc-shim old mask now seals
# too (dispatch-hetero-remote-sealed.test.sh) — only --fleet-readonly and the
# cloud-fallback re-dispatch still ride it.
# Refusal and argv-shape cases run everywhere; live sandbox cases run where
# bwrap --unshare-net can start, otherwise SKIP loudly (never a silent pass).
export AUTOPILOT_TEST_CN_GATE_OFF=1
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
TEST_WORK="$TEST_TMP/work"
mkdir -p "$TEST_WORK"
# The relocated key-proxy socket root needs a writable dir short enough for the
# 107-char sun_path budget (32 chars are the mktemp suffix + /proxy.sock). A
# host whose test tree is deeper than that AND whose /tmp is read-only gets a
# short root under /dev/shm; the ARGV driver and the live cases below honor
# this pre-export. Removed with the full path in the EXIT trap.
if [ -z "${OPENCODE_SEAL_TMP_ROOT:-}" ] && [ "${#TEST_WORK}" -gt 75 ] && [ -w /dev/shm ]; then
  OPENCODE_SEAL_TMP_ROOT="/dev/shm/autopilot-seal-$$"
  mkdir -m 0700 -p "$OPENCODE_SEAL_TMP_ROOT"
fi
export OPENCODE_SEAL_TMP_ROOT
export TMPDIR="$TEST_WORK/tmp"
mkdir -p "$TMPDIR"
FAKE_HOME="$TEST_WORK/home"
mkdir -p "$FAKE_HOME/.autopilot" "$FAKE_HOME/.claude" "$FAKE_HOME/.ssh" \
  "$FAKE_HOME/.fleet" "$FAKE_HOME/.config/fleet-hub" "$FAKE_HOME/.local/share/opencode"
export HOME="$FAKE_HOME"
DISPATCH_ID="dispatch-$$"
MARKER_HOME="fake-home-marker-$$"
MARKER_SSH="fake-ssh-marker-$$"
MARKER_EP="fake-endpoints-marker-$$"
MARKER_REPO="other-repo-marker-$$"
MARKER_FLEET="fake-fleet-marker-$$"
CANARY="work-canary-$$"
# 收合防護：下面幾處派工會直接讀工作樹裡的探針檔，派工帶明確保留租約
# （--keep-worktree + owner/reason/until）才不會被做完即收合收走。
KEEP_UNTIL="$(( $(date +%s) + 3600 ))"
printf '%s\n' "$MARKER_HOME" > "$FAKE_HOME/.claude/$MARKER_HOME"
printf '%s\n' "$MARKER_HOME" > "$FAKE_HOME/.claude/.credentials.json"
printf '%s\n' "$MARKER_SSH" > "$FAKE_HOME/.ssh/id_fake"
printf '%s\n' "$MARKER_EP" > "$FAKE_HOME/.autopilot/endpoints.env"
printf '%s\n' "$MARKER_FLEET" > "$FAKE_HOME/.fleet/inbox"
printf '%s\n' "$MARKER_FLEET" > "$FAKE_HOME/.fleet/deliveries"
printf '%s\n' "$MARKER_FLEET" > "$FAKE_HOME/.fleet/seat.env"
printf '%s\n' "$MARKER_FLEET" > "$FAKE_HOME/.config/fleet-hub/config.json"
OTHER_REPO="$TEST_WORK/other-repo"
mkdir -p "$OTHER_REPO"
printf '%s\n' "$MARKER_REPO" > "$OTHER_REPO/$MARKER_REPO"
export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_WORK/runs"
export DISPATCH_QUIET=1
export AUTOPILOT_ENDPOINT_PREPROBE=off
SBX="$TEST_WORK/repo"
mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
WTPARENT="$TEST_WORK/wts"
mkdir -p "$WTPARENT"
PROMPT="$TEST_WORK/prompt.txt"
printf 'edit answer.txt\n' > "$PROMPT"
TICKET="01MAEA6AGY0KW7Y5V3JM6HWT3K"

result_json() { # <file>: print the last status-bearing JSON line
  node -e '
const s = require("fs").readFileSync(process.argv[1], "utf8");
let best = "";
for (const line of s.split("\n")) {
  const t = line.trim();
  if (!t.startsWith("{")) continue;
  try { const o = JSON.parse(t); if (o && typeof o === "object" && "status" in o) best = t; } catch {}
}
process.stdout.write(best);
' "$1"
}
# SKIP bookkeeping: a green run whose real (sandboxed) cases all skipped proves
# nothing about isolation, so the tail prints the loud line with the count —
# never a bare PASS (evidence-discipline: a skip is not a pass).
SKIP_COUNT=0
skip_case() { # <reason>
  SKIP_COUNT=$((SKIP_COUNT + 1))
  echo "SKIP: $1"
}
jget() { # <file> <dotted.path>
  node -e 'let v=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").filter(Boolean).pop()||"{}"); for (const k of process.argv[2].split(".")) v = v == null ? v : v[k]; console.log(v === null || v === undefined ? "null" : String(v));' "$1" "$2"
}

# ── refusal 1: local endpoint + explicit --sandbox-root host ──────────────────
RC=0
OUT="$(cd "$SBX" && env \
  AUTOPILOT_ENDPOINT_GLM_LOCAL_URL="http://127.0.0.1:9" \
  ANTHROPIC_BASE_URL="http://127.0.0.1:9" ANTHROPIC_AUTH_TOKEN="fake-host-root-token-$$" \
  "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner local --model GLM-5.3-Flash --endpoint glm_local \
  --prompt-file "$PROMPT" --context-window off --branch feat/sealed-host-refused \
  --sandbox-root host --worktree-parent "$WTPARENT" 2>"$TEST_TMP/host-refused.err")" || RC=$?
assert_eq "$RC" "2" "local endpoint with explicit --sandbox-root host exits 2 (stderr $(tail -c 200 "$TEST_TMP/host-refused.err"))"
printf '%s\n' "$OUT" > "$TEST_TMP/host-refused.out"
result_json "$TEST_TMP/host-refused.out" > "$TEST_TMP/host-refused.json"
assert_eq "$(jget "$TEST_TMP/host-refused.json" status)" "precondition_failed" "host-root refusal reports precondition_failed"
assert_contains "$(cat "$TEST_TMP/host-refused.err")$(cat "$TEST_TMP/host-refused.json")" "密封沙箱" "host-root refusal names the sealed sandbox rule"

# ── refusal 2: local endpoint + --fleet-readonly (exam root has no broker) ────
RC=0
OUT="$(cd "$SBX" && env \
  AUTOPILOT_ENDPOINT_GLM_LOCAL_URL="http://127.0.0.1:9" \
  ANTHROPIC_BASE_URL="http://127.0.0.1:9" ANTHROPIC_AUTH_TOKEN="fake-readonly-token-$$" \
  "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner local --model GLM-5.3-Flash --endpoint glm_local \
  --prompt-file "$PROMPT" --context-window off --branch feat/sealed-readonly-refused \
  --fleet-readonly --worktree-parent "$WTPARENT" 2>"$TEST_TMP/readonly-refused.err")" || RC=$?
assert_eq "$RC" "2" "local endpoint with --fleet-readonly exits 2 (stderr $(tail -c 200 "$TEST_TMP/readonly-refused.err"))"
printf '%s\n' "$OUT" > "$TEST_TMP/readonly-refused.out"
result_json "$TEST_TMP/readonly-refused.out" > "$TEST_TMP/readonly-refused.json"
assert_eq "$(jget "$TEST_TMP/readonly-refused.json" status)" "precondition_failed" "fleet-readonly refusal reports precondition_failed"
assert_contains "$(cat "$TEST_TMP/readonly-refused.err")$(cat "$TEST_TMP/readonly-refused.json")" "唯讀代理" "fleet-readonly refusal names the missing broker"

# ── review-purpose refusal on the sealed route + controls (Fleet-Task 01MAVWRZDVHDMV6R850J3N5C6K) ──
# The seal packs only HEAD's git dir (opencode_seal_git_setup) — no review base
# rides inside, so a review seat cannot see the diff. The rail must refuse such a
# dispatch BEFORE the worktree and BEFORE any engine starts, and name
# scripts/dispatch-review.sh (the diff goes as text there). These cases run
# everywhere: a pass-through bwrap stub (test-only: the command after the final
# `--` runs on the host, un-sandboxed) satisfies the in-function seal preflight —
# which runs INSIDE set_runner_flags, before the refusal point — so the refusal
# is what the dispatch hits, with or without a startable real bwrap on the host.
# The stub engine records its own argv, so "the engine was never invoked" is
# observable. The exam isolation itself (mounts, git packing, exam flow) is
# untouched by the refusal — the controls below pin that an implementer brief on
# the same sealed route, and an explicit --sandbox-root exam dispatch, are NOT
# blocked by it.
SEALREV_BIN="$TEST_WORK/sealrev-bin"
mkdir -p "$SEALREV_BIN"
cat > "$SEALREV_BIN/bwrap" <<'EOS'
#!/usr/bin/env bash
# Test-only bwrap: run the command after the final `--` on the host, un-sandboxed.
args=("$@")
i=-1
for ((j = ${#args[@]} - 1; j >= 0; j--)); do
  [ "${args[j]}" = "--" ] && { i=$j; break; }
done
[ "$i" -ge 0 ] || exit 0
exec "${args[@]:i+1}"
EOS
cat > "$SEALREV_BIN/claude" <<EOS
#!/usr/bin/env bash
cat >/dev/null 2>/dev/null || true
if [ "\$1" = "--version" ]; then echo "2.9.9 (test stub)"; exit 0; fi
printf '%s\n' "\$@" >> "$TEST_WORK/argv-sealrev-engine"
echo edited > answer.txt
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
EOS
chmod +x "$SEALREV_BIN/bwrap" "$SEALREV_BIN/claude"
SEALREV_FRAGMENT="沒有審查底版"
REVIEW_BRIEF="$TEST_WORK/review-brief.txt"
printf 'Role: reviewer\nread-only: review answer.txt; do not edit anything\n' > "$REVIEW_BRIEF"

# ── refusal: review-purpose brief (Role: reviewer in the first lines) on the sealed local route ──
WT_BEFORE="$(ls -A "$WTPARENT" | LC_ALL=C sort)"
rm -f "$TEST_WORK/argv-sealrev-engine"
RC=0
OUT="$(cd "$SBX" && env -u AUTOPILOT_FLEET_TASK \
  AUTOPILOT_ENDPOINT_GLM_LOCAL_URL="http://127.0.0.1:9" \
  ANTHROPIC_BASE_URL="http://127.0.0.1:9" ANTHROPIC_AUTH_TOKEN="fake-sealrev-token-$$" \
  PATH="$SEALREV_BIN:$PATH" \
  "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner local --model GLM-5.3-Flash --endpoint glm_local \
  --prompt-file "$REVIEW_BRIEF" --context-window off --branch feat/sealed-review-refused \
  --worktree-parent "$WTPARENT" 2>"$TEST_TMP/sealrev-refused.err")" || RC=$?
printf '%s\n' "$OUT" > "$TEST_TMP/sealrev-refused.out"
result_json "$TEST_TMP/sealrev-refused.out" > "$TEST_TMP/sealrev-refused.json"
assert_eq "$RC" "2" "review-purpose brief on the sealed route exits 2 (stderr $(tail -c 200 "$TEST_TMP/sealrev-refused.err"))"
assert_eq "$(jget "$TEST_TMP/sealrev-refused.json" status)" "precondition_failed" "sealed review refusal reports precondition_failed"
assert_eq "$(jget "$TEST_TMP/sealrev-refused.json" worktree)" "null" "sealed review refusal reports no worktree"
assert_contains "$(cat "$TEST_TMP/sealrev-refused.err")$(cat "$TEST_TMP/sealrev-refused.json")" "dispatch-review.sh" "sealed review refusal names scripts/dispatch-review.sh"
assert_contains "$(cat "$TEST_TMP/sealrev-refused.err")$(cat "$TEST_TMP/sealrev-refused.json")" "$SEALREV_FRAGMENT" "sealed review refusal states the reason (no review base, diff invisible)"
WT_AFTER="$(ls -A "$WTPARENT" | LC_ALL=C sort)"
assert_eq "$WT_AFTER" "$WT_BEFORE" "sealed review refusal creates no worktree"
if [ -e "$TEST_WORK/argv-sealrev-engine" ]; then
  fail "sealed review refusal still started the fake engine"
else
  assert_eq "0" "0" "sealed review refusal never starts an engine"
fi

# ── refusal: same sealed route, no Role line — the seat names itself via the environment ──
WT_BEFORE="$(ls -A "$WTPARENT" | LC_ALL=C sort)"
rm -f "$TEST_WORK/argv-sealrev-engine"
RC=0
OUT="$(cd "$SBX" && env -u AUTOPILOT_FLEET_TASK \
  AUTOPILOT_ENDPOINT_GLM_LOCAL_URL="http://127.0.0.1:9" \
  ANTHROPIC_BASE_URL="http://127.0.0.1:9" ANTHROPIC_AUTH_TOKEN="fake-sealrev-env-token-$$" \
  AUTOPILOT_DISPATCH_ROLE=reviewer \
  PATH="$SEALREV_BIN:$PATH" \
  "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner local --model GLM-5.3-Flash --endpoint glm_local \
  --prompt-file "$PROMPT" --context-window off --branch feat/sealed-review-env-refused \
  --worktree-parent "$WTPARENT" 2>"$TEST_TMP/sealrev-env-refused.err")" || RC=$?
printf '%s\n' "$OUT" > "$TEST_TMP/sealrev-env-refused.out"
result_json "$TEST_TMP/sealrev-env-refused.out" > "$TEST_TMP/sealrev-env-refused.json"
assert_eq "$RC" "2" "AUTOPILOT_DISPATCH_ROLE=reviewer on the sealed route exits 2 (stderr $(tail -c 200 "$TEST_TMP/sealrev-env-refused.err"))"
assert_eq "$(jget "$TEST_TMP/sealrev-env-refused.json" status)" "precondition_failed" "sealed review refusal via env role reports precondition_failed"
assert_eq "$(jget "$TEST_TMP/sealrev-env-refused.json" worktree)" "null" "sealed review refusal via env role reports no worktree"
assert_contains "$(cat "$TEST_TMP/sealrev-env-refused.err")$(cat "$TEST_TMP/sealrev-env-refused.json")" "dispatch-review.sh" "sealed review refusal via env role names scripts/dispatch-review.sh"
WT_AFTER="$(ls -A "$WTPARENT" | LC_ALL=C sort)"
assert_eq "$WT_AFTER" "$WT_BEFORE" "sealed review refusal via env role creates no worktree"
if [ -e "$TEST_WORK/argv-sealrev-engine" ]; then
  fail "sealed review refusal via env role still started the fake engine"
else
  assert_eq "0" "0" "sealed review refusal via env role never starts an engine"
fi

# ── refusal: a non-empty PACE_ROLE must not mask a review-class seat role ──
# The script resets env PACE_ROLE at startup, so the masking path is reachable only
# through --pace-role. dispatch_is_review_class catches exactly "reviewer", so the
# reviewer row is the regression guard (always refused); the readback row is the
# red-before-green control: before the fix PACE_ROLE=implementer masked
# AUTOPILOT_DISPATCH_ROLE=readback in _sealed_review_role and the dispatch slipped
# through. The refusal now checks both role variables independently.
for SEALREV_MASK in reviewer readback; do
  WT_BEFORE="$(ls -A "$WTPARENT" | LC_ALL=C sort)"
  rm -f "$TEST_WORK/argv-sealrev-engine"
  RC=0
  OUT="$(cd "$SBX" && env -u AUTOPILOT_FLEET_TASK \
    AUTOPILOT_ENDPOINT_GLM_LOCAL_URL="http://127.0.0.1:9" \
    ANTHROPIC_BASE_URL="http://127.0.0.1:9" ANTHROPIC_AUTH_TOKEN="fake-sealrev-mask-$SEALREV_MASK-token-$$" \
    AUTOPILOT_DISPATCH_ROLE="$SEALREV_MASK" \
    PATH="$SEALREV_BIN:$PATH" \
    "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner local --model GLM-5.3-Flash --endpoint glm_local \
    --pace-role implementer \
    --prompt-file "$PROMPT" --context-window off --branch "feat/sealed-review-mask-$SEALREV_MASK" \
    --worktree-parent "$WTPARENT" 2>"$TEST_TMP/sealrev-mask-$SEALREV_MASK.err")" || RC=$?
  printf '%s\n' "$OUT" > "$TEST_TMP/sealrev-mask-$SEALREV_MASK.out"
  result_json "$TEST_TMP/sealrev-mask-$SEALREV_MASK.out" > "$TEST_TMP/sealrev-mask-$SEALREV_MASK.json"
  assert_eq "$RC" "2" "PACE_ROLE=implementer + AUTOPILOT_DISPATCH_ROLE=$SEALREV_MASK on the sealed route exits 2 (stderr $(tail -c 200 "$TEST_TMP/sealrev-mask-$SEALREV_MASK.err"))"
  assert_eq "$(jget "$TEST_TMP/sealrev-mask-$SEALREV_MASK.json" status)" "precondition_failed" "sealed review refusal (mask=$SEALREV_MASK) reports precondition_failed"
  assert_eq "$(jget "$TEST_TMP/sealrev-mask-$SEALREV_MASK.json" worktree)" "null" "sealed review refusal (mask=$SEALREV_MASK) reports no worktree"
  assert_contains "$(cat "$TEST_TMP/sealrev-mask-$SEALREV_MASK.err")$(cat "$TEST_TMP/sealrev-mask-$SEALREV_MASK.json")" "dispatch-review.sh" "sealed review refusal (mask=$SEALREV_MASK) names scripts/dispatch-review.sh"
  assert_contains "$(cat "$TEST_TMP/sealrev-mask-$SEALREV_MASK.err")$(cat "$TEST_TMP/sealrev-mask-$SEALREV_MASK.json")" "$SEALREV_FRAGMENT" "sealed review refusal (mask=$SEALREV_MASK) states the reason"
  WT_AFTER="$(ls -A "$WTPARENT" | LC_ALL=C sort)"
  assert_eq "$WT_AFTER" "$WT_BEFORE" "sealed review refusal (mask=$SEALREV_MASK) creates no worktree"
  if [ -e "$TEST_WORK/argv-sealrev-engine" ]; then
    fail "sealed review refusal (mask=$SEALREV_MASK) still started the fake engine"
  else
    assert_eq "0" "0" "sealed review refusal (mask=$SEALREV_MASK) never starts an engine"
  fi
done

# ── control (照跑): the same sealed route does NOT block an ordinary implementer
# brief, and an explicit --sandbox-root exam dispatch is NOT blocked by it either.
# Only the refusal fragment's absence is asserted; everything after the refusal
# point is out of this segment's scope.
for SEALREV_CTL in plain exam; do
  rm -f "$TEST_WORK/argv-sealrev-engine"
  RC=0
  SEALREV_ARGS=()
  [ "$SEALREV_CTL" = exam ] && SEALREV_ARGS=(--sandbox-root exam)
  OUT="$(cd "$SBX" && env -u AUTOPILOT_FLEET_TASK \
    AUTOPILOT_ENDPOINT_GLM_LOCAL_URL="http://127.0.0.1:9" \
    ANTHROPIC_BASE_URL="http://127.0.0.1:9" ANTHROPIC_AUTH_TOKEN="fake-sealrev-ctl-$SEALREV_CTL-token-$$" \
    PATH="$SEALREV_BIN:$PATH" \
    "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner local --model GLM-5.3-Flash --endpoint glm_local \
    --prompt-file "$PROMPT" --context-window off --branch "feat/sealed-review-ctl-$SEALREV_CTL" \
    --worktree-parent "$WTPARENT" \
    ${SEALREV_ARGS[@]+"${SEALREV_ARGS[@]}"} 2>"$TEST_TMP/sealrev-ctl-$SEALREV_CTL.err")" || RC=$?
  printf '%s\n' "$OUT" > "$TEST_TMP/sealrev-ctl-$SEALREV_CTL.out"
  assert_not_contains "$(cat "$TEST_TMP/sealrev-ctl-$SEALREV_CTL.err")$(cat "$TEST_TMP/sealrev-ctl-$SEALREV_CTL.out")" "$SEALREV_FRAGMENT" "control ($SEALREV_CTL): implementer dispatch is not blocked by the sealed review refusal"
done

# ── bare cc-shim + listed endpoint, no --sandbox: sealed by default now ───────
# The daily default no longer waits for an explicit --sandbox: the decision runs
# after runner+endpoint resolve, so a bare cc-shim call on a listed endpoint
# forces bwrap AND the sealed exam root, with one stderr line naming both.
RC=0
OUT="$(cd "$SBX" && env \
  AUTOPILOT_ENDPOINT_GLM_LOCAL_URL="http://127.0.0.1:9" \
  ANTHROPIC_BASE_URL="http://127.0.0.1:9" ANTHROPIC_AUTH_TOKEN="fake-bare-token-$$" \
  "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --model GLM-5.3-Flash --endpoint glm_local \
  --prompt-file "$PROMPT" --context-window off --branch feat/bare-ccshim-listed \
  --timeout 20s --worktree-parent "$WTPARENT" 2>"$TEST_TMP/bare-ccshim.err")" || RC=$?
assert_contains "$(cat "$TEST_TMP/bare-ccshim.err")" "implies --sandbox bwrap (daily default: sealed exam sandbox, --sandbox-root exam)" "bare cc-shim on a listed endpoint announces the sealed default (stderr $(tail -c 200 "$TEST_TMP/bare-ccshim.err"))"

# ── argv shape: the sealed cc-shim argv, unit-built without bwrap ─────────────
# Same extraction contract as dispatch-hetero-exam-sandbox.test.sh: the shipped
# functions, not a copy. The outbox leaf creation is stubbed here (the live case
# below exercises the real sandbox_outbox_setup inside a full dispatch).
SEAL_FNS="$TEST_WORK/seal-fns.sh"
awk '/^opencode_seal_auth_path\(\) \{$/{p=1} p{print} /^# sandbox_setup: make the per-dispatch scratch dir/{exit}' "$SCRIPT" > "$SEAL_FNS"
if [ ! -s "$SEAL_FNS" ] || ! grep -q '^ccshim_exam_seal_setup()' "$SEAL_FNS"; then
  fail "seal function extraction is stale (opencode_seal_auth_path..ccshim_exam_seal_setup not found in dispatch-hetero.sh)"
  finalize_test
fi
ARGV_DRIVER="$TEST_WORK/argv-driver.sh"
cat > "$ARGV_DRIVER" <<EOS
#!/usr/bin/env bash
# <mode> <seal-fns> <base> <scripts-dir>   mode: sealed | outbox | nocargo
set -u
mode="\$1" seal_fns="\$2" base="\$3"
SELF_DIR="\$4"
DISPATCH_ID="driver"
HOME="\$base/home"
export HOME
# The fake Rust toolchain lives in the driver's own HOME: cargo {bin,registry,git}
# plus a login file at the cargo root (credentials), rustup whole. nocargo drops it.
if [ "\$mode" != nocargo ]; then
  mkdir -p "\$HOME/.cargo/bin" "\$HOME/.cargo/registry" "\$HOME/.cargo/git" "\$HOME/.rustup/toolchains/stable"
  printf 'fake-cargo-login\n' > "\$HOME/.cargo/credentials"
  printf 'fake-registry-marker\n' > "\$HOME/.cargo/registry/marker.txt"
  printf 'fake-rustup-marker\n' > "\$HOME/.rustup/toolchains/stable/marker.txt"
fi
if [ "\$mode" = outbox ]; then
  # Stand-in for the host-side sandbox_outbox_setup (the real one runs in the full
  # dispatch): a leaf outside every sandbox mount, 0700, with the ticket/run shape.
  sandbox_outbox_setup() {
    SANDBOX_OUTBOX="\$base/runs/outbox/01MAEA6AGY0KW7Y5V3JM6HWT3K/\$DISPATCH_ID"
    SANDBOX_OUTBOX_PATH="\$SANDBOX_OUTBOX"
    mkdir -p -m 0700 "\$SANDBOX_OUTBOX"
    return 0
  }
fi
if [ "\$mode" = nocargo ]; then rm -rf "\$HOME/.cargo" "\$HOME/.rustup"; fi
WT="\$base/wt"
mkdir -p "\$base/repo" "\$WT"
git -C "\$base/repo" init -q -b develop 2>/dev/null
git -C "\$base/repo" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base 2>/dev/null
git -C "\$base/repo" worktree add -q "\$WT" -b "feat/seal-unit-$$" >/dev/null 2>&1
export WT
export ENDPOINT="glm_local" CCSHIM_TOKENLESS=1 LOCAL_RUNNER=1
export ANTHROPIC_BASE_URL="http://127.0.0.1:1"
export AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1
if [ -z "\${OPENCODE_SEAL_TMP_ROOT:-}" ]; then
  export OPENCODE_SEAL_TMP_ROOT="\$base/sealroot"
fi
mkdir -p "\$OPENCODE_SEAL_TMP_ROOT" 2>/dev/null || true
export EXAM_KEY_PROXY_UPSTREAM="http://127.0.0.1:1"
OPENCODE_SEAL_BASE_MOUNTS=(); OPENCODE_SEAL_NODE_MOUNTS=(); OPENCODE_SEAL_NODE_STAGE=""
OPENCODE_SEAL=0; OPENCODE_SEAL_ENV_ERROR=0; OPENCODE_SEAL_MOUNT_ERR=""; OPENCODE_SEAL_PROXY_ERR=""
SANDBOX_ARGV=(); SANDBOX_TMP=""; EXAM_KEY_PROXY_PID=""
# ccshim_exam_seal_setup consults the registry (no_token) through the shared lib.
[ -r "\$SELF_DIR/lib/local-sandbox-endpoint.sh" ] && . "\$SELF_DIR/lib/local-sandbox-endpoint.sh"
source "\$seal_fns"
if ccshim_exam_seal_setup; then
  [ -n "\${EXAM_KEY_PROXY_PID:-}" ] && kill "\$EXAM_KEY_PROXY_PID" 2>/dev/null
  printf '%s\0' "\${SANDBOX_ARGV[@]}" > "\$base/argv.bin"
  exit 0
fi
printf 'SETUP_FAIL: %s\n' "\${OPENCODE_SEAL_PROXY_ERR:-no diagnostic}"
exit 1
EOS
chmod +x "$ARGV_DRIVER"

has_pair() { # <argv-bin> <flag> <a> <b>: adjacent token triple present
  node -e '
const fs = require("fs");
const argv = fs.readFileSync(process.argv[1], "utf8").split("\0").filter((x, i, a) => !(i === a.length - 1 && x === ""));
const [flag, a, b] = process.argv.slice(2);
let ok = false;
for (let i = 0; i + 2 < argv.length; i++) {
  if (argv[i] === flag && argv[i + 1] === a && argv[i + 2] === b) { ok = true; break; }
}
process.stdout.write(ok ? "yes" : "no");
' "$@"
}
has_token() { # <argv-bin> <needle>
  node -e '
const fs = require("fs");
const argv = fs.readFileSync(process.argv[1], "utf8").split("\0");
process.stdout.write(argv.includes(process.argv[2]) ? "yes" : "no");
' "$@"
}
root_bind_present() { # <argv-bin>: the old-mask --ro-bind / / signature
  node -e '
const fs = require("fs");
const argv = fs.readFileSync(process.argv[1], "utf8").split("\0").filter((x, i, a) => !(i === a.length - 1 && x === ""));
let ok = false;
for (let i = 0; i + 2 < argv.length; i++) {
  if ((argv[i] === "--ro-bind" || argv[i] === "--bind") && argv[i + 1] === "/" && argv[i + 2] === "/") { ok = true; break; }
}
process.stdout.write(ok ? "yes" : "no");
' "$@"
}

# Fake Rust toolchain paths inside the driver HOME (contents created by the driver).
DRIVER_HOME="$TEST_WORK/driver-base/home"

ARGV_BIN="$TEST_WORK/driver-base/argv.bin"
mkdir -p "$TEST_WORK/driver-base/runs"
DRIVER_OUT="$(bash "$ARGV_DRIVER" sealed "$SEAL_FNS" "$TEST_WORK/driver-base" "$REPO_ROOT/scripts" 2>&1)"
if [ -s "$ARGV_BIN" ]; then
  assert_eq "0" "0" "sealed argv driver ran (out: $(printf '%s' "$DRIVER_OUT" | head -c 200))"
else
  fail "sealed argv driver produced no argv: $DRIVER_OUT"
fi
assert_eq "$(root_bind_present "$ARGV_BIN")" "no" "sealed argv has NO whole-root bind (old mask absent)"
assert_eq "$(has_token "$ARGV_BIN" --unshare-net)" "yes" "sealed argv isolates the network"
assert_eq "$(has_token "$ARGV_BIN" --unshare-pid)" "yes" "sealed argv isolates pids"
# Rust toolchain: the three cargo subdirs + rustup read-only at their host paths.
assert_eq "$(has_pair "$ARGV_BIN" --ro-bind "$DRIVER_HOME/.cargo/bin" "$DRIVER_HOME/.cargo/bin")" "yes" "cargo bin mounted read-only at its own path"
assert_eq "$(has_pair "$ARGV_BIN" --ro-bind "$DRIVER_HOME/.cargo/registry" "$DRIVER_HOME/.cargo/registry")" "yes" "cargo registry mounted read-only"
assert_eq "$(has_pair "$ARGV_BIN" --ro-bind "$DRIVER_HOME/.cargo/git" "$DRIVER_HOME/.cargo/git")" "yes" "cargo git cache mounted read-only"
assert_eq "$(has_pair "$ARGV_BIN" --ro-bind "$DRIVER_HOME/.rustup" "$DRIVER_HOME/.rustup")" "yes" "rustup mounted read-only"
assert_eq "$(has_token "$ARGV_BIN" "$DRIVER_HOME/.cargo/credentials")" "no" "cargo login file is never a bind source"
assert_eq "$(has_pair "$ARGV_BIN" --ro-bind "$DRIVER_HOME/.cargo" "$DRIVER_HOME/.cargo")" "no" "the cargo home itself is never mounted (login files)"
assert_eq "$(has_pair "$ARGV_BIN" --setenv CARGO_HOME "$DRIVER_HOME/.cargo")" "yes" "CARGO_HOME points at the host path inside the sandbox"
assert_eq "$(has_pair "$ARGV_BIN" --setenv RUSTUP_HOME "$DRIVER_HOME/.rustup")" "yes" "RUSTUP_HOME points at the host path inside the sandbox"
assert_eq "$(has_pair "$ARGV_BIN" --setenv CARGO_NET_OFFLINE true)" "yes" "CARGO_NET_OFFLINE keeps builds offline"
# The cargo executable dir rides the sandbox PATH, and npm from node's own
# install prefix is mounted read-only with its two CLI links (Fleet-Task 01MAEA6AGY).
assert_eq "$(has_pair "$ARGV_BIN" --setenv PATH "/opt/exam-bin:/opt/node/bin:/opt/node:/usr/bin:/bin:$DRIVER_HOME/.cargo/bin")" "yes" "sandbox PATH carries the cargo bin dir"
NPM_PREFIX="$(dirname "$(dirname "$(readlink -f "$(command -v node)")")")"
assert_eq "$(has_pair "$ARGV_BIN" --ro-bind "$NPM_PREFIX/lib/node_modules" /opt/node/lib/node_modules)" "yes" "npm module dir mounted read-only at /opt/node/lib/node_modules"
assert_eq "$(has_pair "$ARGV_BIN" --symlink ../lib/node_modules/npm/bin/npm-cli.js /opt/node/bin/npm)" "yes" "npm CLI link staged at /opt/node/bin/npm"
assert_eq "$(has_pair "$ARGV_BIN" --symlink ../lib/node_modules/npm/bin/npx-cli.js /opt/node/bin/npx)" "yes" "npx CLI link staged at /opt/node/bin/npx"
assert_eq "$(has_token "$ARGV_BIN" "$HOME/.npmrc")" "no" "the user's own npmrc is never a bind source"
# Registry marker content is reachable only through the mounted subdir (source check):
if node "$REPO_ROOT/scripts/lib/exam-sandbox.js" mount-ok --src "$DRIVER_HOME/.cargo/registry" \
     --current-exam "$DRIVER_HOME/.cargo/registry" >/dev/null 2>&1; then
  assert_eq "0" "0" "registry subdir admitted through the per-call exam-dir parameter"
else
  fail "registry subdir refused by the shared source check"
fi
if node "$REPO_ROOT/scripts/lib/exam-sandbox.js" mount-ok --src "$DRIVER_HOME/.cargo" \
     --current-exam "$DRIVER_HOME/.cargo/registry" >/dev/null 2>&1; then
  fail "cargo home itself accepted as a mount source"
else
  assert_eq "0" "0" "cargo home itself stays outside the admitted sources"
fi
# Without a toolchain the mounts and env are simply absent (skip, not error).
mkdir -p "$TEST_WORK/driver-base2/runs"
DRIVER2_OUT="$(bash "$ARGV_DRIVER" nocargo "$SEAL_FNS" "$TEST_WORK/driver-base2" "$REPO_ROOT/scripts" 2>&1)"
NOARG_BIN="$TEST_WORK/driver-base2/argv.bin"
if [ -s "$NOARG_BIN" ]; then
  assert_eq "$(has_token "$NOARG_BIN" "$DRIVER_HOME/.cargo/bin")" "no" "missing cargo dirs are skipped, not an error"
  assert_eq "$(has_pair "$NOARG_BIN" --setenv CARGO_HOME "$DRIVER_HOME/.cargo")" "no" "missing cargo dirs set no CARGO_HOME"
  assert_eq "$(has_pair "$NOARG_BIN" --ro-bind "$NPM_PREFIX/lib/node_modules" /opt/node/lib/node_modules)" "yes" "npm mounts do not depend on the cargo toolchain"
  assert_eq "$(has_pair "$NOARG_BIN" --setenv PATH "/opt/exam-bin:/opt/node/bin:/opt/node:/usr/bin:/bin")" "yes" "PATH stays the plain seal default without a toolchain"
else
  fail "nocargo argv driver produced no argv: $DRIVER2_OUT"
fi
# ── build output (buildout1): setup / apply / cleanup unit cases ─────────────
# Same extraction contract as the seal driver above: the shipped functions, not a copy.
awk '/^opencode_seal_auth_path\(\) \{$/{p=1} p{print} /^# sandbox_setup: make the per-dispatch scratch dir/{exit}' "$SCRIPT" > "$TEST_WORK/bo-fns.sh"
grep -q '^sandbox_build_out_setup()' "$TEST_WORK/bo-fns.sh" \
  || fail "build-output function extraction is stale (sandbox_build_out_setup is outside the seal range)"
awk '/^_tmpdir_fast_root_candidate\(\) \{$/{p=1} p{print} /^if _tmpdir_is_broken; then/{exit}' "$SCRIPT" > "$TEST_WORK/bo-pick-fns.sh"
grep -q '^_dispatch_tmpdir_pick()' "$TEST_WORK/bo-pick-fns.sh" \
  || fail "tmpdir pick extraction is stale (_dispatch_tmpdir_pick is outside the pick range)"
BO_DRIVER="$TEST_WORK/bo-driver.sh"
cat > "$BO_DRIVER" <<'EOS'
#!/usr/bin/env bash
# <mode> <pick-fns> <fns> <base>: default | ambient | external | symlink | lowfree | preexist | weird | twice
set -u
mode="$1" pick_fns="$2" fns="$3" base="$4"
# weird mode: run from $base so a name-borne command substitution (the red case this
# mode exists to catch) lands where the test can look for it.
if [ "$mode" = weird ]; then cd "$base" || exit 1; fi
if [ "$mode" = external ] && [ -n "${AUTOPILOT_BUILD_OUT_DIR:-}" ]; then mkdir -p -- "$AUTOPILOT_BUILD_OUT_DIR"; fi
DISPATCH_RUN_ID="hetero-buildout-$$"
printf 'RUN_ID=%s\n' "$DISPATCH_RUN_ID"
WT="$base/wt"
mkdir -p "$WT"
AUTOPILOT_FAST_ROOT=off  # deterministic pick: /tmp (never a host fast root)
export AUTOPILOT_FAST_ROOT
source "$pick_fns"
_preexist_leaf=""
if [ "$mode" = preexist ]; then
  _parent="$(_dispatch_tmpdir_pick "$WT")"
  _preexist_leaf="$_parent/autopilot-build-$DISPATCH_RUN_ID"
  mkdir -p -- "$_preexist_leaf"
  printf 'precious\n' > "$_preexist_leaf/precious.txt"
fi
source "$fns"
if [ "$mode" = twice ]; then
  # buildout4 item 2: the first pass decides NOT to build (threshold above any
  # real disk); the second pass, threshold lowered, must NOT re-decide and build.
  AUTOPILOT_BUILD_OUT_MIN_FREE_GB=999999
  sandbox_build_out_setup
  AUTOPILOT_BUILD_OUT_MIN_FREE_GB=1
  sandbox_build_out_setup
  printf 'TWICE_DIR=%s\n' "$SANDBOX_BUILD_OUT_DIR"
  printf 'TWICE_TARGET=%s\n' "${CARGO_TARGET_DIR:-}"
  printf 'TWICE_DONE=%s\n' "${SANDBOX_BUILD_OUT_DONE:-}"
  exit 0
fi
sandbox_build_out_setup
mounts=(); envs=()
sandbox_build_out_apply mounts envs
printf 'SETUP_DIR=%s\n' "$SANDBOX_BUILD_OUT_DIR"
printf 'TARGET=%s\n' "${CARGO_TARGET_DIR:-}"
[ -n "${_preexist_leaf:-}" ] && printf 'PREEXIST_LEAF=%s\n' "$_preexist_leaf"
[ -n "${CARGO_TARGET_DIR:-}" ] && printf 'WROTE=%s\n' "$(printf built > "$CARGO_TARGET_DIR/write-probe.txt" 2>/dev/null && echo ok || echo no)"
printf '%s\0' "${mounts[@]}" > "$base/mounts.bin"
printf '%s\0' "${envs[@]}" > "$base/envs.bin"
if [ "$mode" = symlink ]; then
  rm -rf -- "$SANDBOX_BUILD_OUT_DIR"
  ln -s "$base/runs/elsewhere" "$SANDBOX_BUILD_OUT_DIR"
  mkdir -p "$base/runs/elsewhere"
  printf 'keep\n' > "$base/runs/elsewhere/precious.txt"
fi
# cleanup now clears SANDBOX_BUILD_OUT_DIR on kept paths too, so the leaf's presence is
# checked from the path captured BEFORE cleanup, not from the (possibly cleared) variable.
_bo_leaf_before_cleanup="$SANDBOX_BUILD_OUT_DIR"
sandbox_build_out_cleanup
printf 'AFTER_SET=%s\n' "$SANDBOX_BUILD_OUT_DIR"
[ -e "${_bo_leaf_before_cleanup:-/nonexistent-}" ] && printf 'LEAF_STILL_THERE=1\n' || printf 'LEAF_STILL_THERE=0\n'
exit 0
EOS
chmod +x "$BO_DRIVER"
bo_get() { # <out> <key>
  printf '%s\n' "$1" | sed -n "s/^$2=//p"
}
# Default (no ticket id set): the leaf is created directly under the picked tmp parent
# (AUTOPILOT_FAST_ROOT=off in the driver -> /tmp), named autopilot-build-<run-id>, never under
# ~/.autopilot or the worktree; CARGO_TARGET_DIR points at <leaf>/cargo, the worker can write
# it, and cleanup removes it.
BO_BASE="$TEST_WORK/bo-default"
BO_OUT="$(env -u CARGO_TARGET_DIR -u AUTOPILOT_BUILD_OUT_DIR bash "$BO_DRIVER" default "$TEST_WORK/bo-pick-fns.sh" "$TEST_WORK/bo-fns.sh" "$BO_BASE" 2>"$TEST_WORK/bo-default.err")"
BO_DIR="$(bo_get "$BO_OUT" SETUP_DIR)"
BO_TARGET="$(bo_get "$BO_OUT" TARGET)"
case "$BO_DIR" in
  /tmp/autopilot-build-hetero-buildout-*) assert_eq "0" "0" "build output leaf is <picked-parent>/autopilot-build-<run-id>" ;;
  *) fail "build output leaf is not <picked-parent>/autopilot-build-<run-id>: $BO_DIR" ;;
esac
case "$BO_DIR" in
  "$FAKE_HOME/.autopilot"|"$FAKE_HOME/.autopilot"/*) fail "build output leaf lives under \$HOME/.autopilot: $BO_DIR" ;;
  *) assert_eq "0" "0" "build output leaf is not under \$HOME/.autopilot" ;;
esac
case "$BO_DIR" in
  "$BO_BASE/wt"|"$BO_BASE/wt"/*) fail "build output leaf lives in the worktree: $BO_DIR" ;;
  *) assert_eq "0" "0" "build output leaf is not in the worktree" ;;
esac
assert_eq "$BO_TARGET" "$BO_DIR/cargo" "CARGO_TARGET_DIR points at <leaf>/cargo"
assert_eq "$(bo_get "$BO_OUT" WROTE)" "ok" "the fake worker can write into the leaf"
assert_eq "$(has_pair "$BO_BASE/mounts.bin" --bind "$BO_DIR" "$BO_DIR")" "yes" "apply binds the leaf writable at its own path"
assert_eq "$(has_pair "$BO_BASE/envs.bin" --setenv CARGO_TARGET_DIR "$BO_TARGET")" "yes" "apply sets CARGO_TARGET_DIR"
if [ -e "$BO_DIR" ]; then
  fail "build output leaf survived cleanup: $BO_DIR"
else
  assert_eq "0" "0" "cleanup removed the leaf at dispatch end"
fi
# Ambient CARGO_TARGET_DIR (buildout3): a preset shared value never wins — a dedicated
# leaf is created instead, the shared dir is neither written nor reaped, and apply
# forwards only the dedicated leaf.
BO2_BASE="$TEST_WORK/bo-ambient"
mkdir -p "$BO2_BASE/shared"
printf 'shared\n' > "$BO2_BASE/shared/marker.txt"
BO2_OUT="$(env -u AUTOPILOT_BUILD_OUT_DIR CARGO_TARGET_DIR="$BO2_BASE/shared" bash "$BO_DRIVER" ambient "$TEST_WORK/bo-pick-fns.sh" "$TEST_WORK/bo-fns.sh" "$BO2_BASE" 2>"$TEST_WORK/bo-ambient.err")"
BO2_DIR="$(bo_get "$BO2_OUT" SETUP_DIR)"
BO2_TARGET="$(bo_get "$BO2_OUT" TARGET)"
case "$BO2_DIR" in
  /tmp/autopilot-build-hetero-buildout-*) assert_eq "0" "0" "ambient CARGO_TARGET_DIR still creates a dedicated leaf" ;;
  *) fail "ambient CARGO_TARGET_DIR: no dedicated leaf: $BO2_DIR" ;;
esac
assert_eq "$BO2_TARGET" "$BO2_DIR/cargo" "ambient CARGO_TARGET_DIR is replaced by the dedicated leaf"
assert_eq "$(has_pair "$BO2_BASE/envs.bin" --setenv CARGO_TARGET_DIR "$BO2_TARGET")" "yes" "apply forwards the dedicated leaf, not the ambient value"
assert_eq "$(has_pair "$BO2_BASE/envs.bin" --setenv CARGO_TARGET_DIR "$BO2_BASE/shared")" "no" "apply never forwards the ambient shared dir"
assert_eq "$(has_pair "$BO2_BASE/mounts.bin" --bind "$BO2_DIR" "$BO2_DIR")" "yes" "apply binds the dedicated leaf writable"
assert_eq "$(bo_get "$BO2_OUT" WROTE)" "ok" "the worker writes into the dedicated leaf"
if [ -f "$BO2_BASE/shared/marker.txt" ] && [ ! -e "$BO2_BASE/shared/write-probe.txt" ] && [ ! -e "$BO2_DIR" ]; then
  assert_eq "0" "0" "ambient shared dir is neither written nor reaped; the dedicated leaf is cleaned up"
else
  fail "ambient shared dir was touched or the dedicated leaf survived: $BO2_DIR"
fi
# Explicit AUTOPILOT_BUILD_OUT_DIR (buildout3): an existing directory is bound writable
# and used as CARGO_TARGET_DIR, never created by setup nor reaped at dispatch end.
BO7_BASE="$TEST_WORK/bo-explicit"
BO7_OUT="$(env -u CARGO_TARGET_DIR AUTOPILOT_BUILD_OUT_DIR="$BO7_BASE/my-build-out" bash "$BO_DRIVER" external "$TEST_WORK/bo-pick-fns.sh" "$TEST_WORK/bo-fns.sh" "$BO7_BASE" 2>"$TEST_WORK/bo-explicit.err")"
assert_eq "$(bo_get "$BO7_OUT" SETUP_DIR)" "$BO7_BASE/my-build-out" "AUTOPILOT_BUILD_OUT_DIR becomes the build output dir"
assert_eq "$(bo_get "$BO7_OUT" TARGET)" "$BO7_BASE/my-build-out" "AUTOPILOT_BUILD_OUT_DIR is set as CARGO_TARGET_DIR"
assert_eq "$(has_pair "$BO7_BASE/mounts.bin" --bind "$BO7_BASE/my-build-out" "$BO7_BASE/my-build-out")" "yes" "apply binds AUTOPILOT_BUILD_OUT_DIR writable"
assert_eq "$(has_pair "$BO7_BASE/envs.bin" --setenv CARGO_TARGET_DIR "$BO7_BASE/my-build-out")" "yes" "apply sets CARGO_TARGET_DIR to AUTOPILOT_BUILD_OUT_DIR"
assert_eq "$(bo_get "$BO7_OUT" WROTE)" "ok" "the worker writes into AUTOPILOT_BUILD_OUT_DIR"
if [ -d "$BO7_BASE/my-build-out" ]; then
  assert_eq "0" "0" "AUTOPILOT_BUILD_OUT_DIR survives cleanup"
else
  fail "cleanup reaped AUTOPILOT_BUILD_OUT_DIR"
fi
# Negative control (red before green): a leaf replaced by a symlink is NOT deleted — the guard
# keeps it and prints one stderr line — so rm never runs on a path the dispatch did not create.
BO3_BASE="$TEST_WORK/bo-symlink"
BO3_OUT="$(env -u CARGO_TARGET_DIR -u AUTOPILOT_BUILD_OUT_DIR bash "$BO_DRIVER" symlink "$TEST_WORK/bo-pick-fns.sh" "$TEST_WORK/bo-fns.sh" "$BO3_BASE" 2>"$TEST_WORK/bo-symlink.err")"
BO3_DIR="$(bo_get "$BO3_OUT" SETUP_DIR)"
case "$BO3_DIR" in
  /tmp/autopilot-build-hetero-buildout-*) assert_eq "0" "0" "symlink case: leaf created as usual" ;;
  *) fail "symlink case: no leaf to protect: $BO3_DIR" ;;
esac
assert_eq "$(bo_get "$BO3_OUT" LEAF_STILL_THERE)" "1" "a leaf replaced by a symlink is kept, not deleted"
if [ -f "$BO3_BASE/runs/elsewhere/precious.txt" ]; then
  assert_eq "0" "0" "the symlink target's contents are untouched"
else
  fail "cleanup followed the symlink and damaged the target"
fi
assert_contains "$(cat "$TEST_WORK/bo-symlink.err")" "build output kept" "keeping a replaced leaf prints one stderr line"
# Negative control (red before green): with the symlink and inode guards mutated away, the reaper
# removes the replaced leaf — the outcome flip the green case above exists to prevent.
sed -e 's/if \[ -L "\$leaf" \] || \[ ! -d "\$leaf" \]; then/if false; then/' \
    -e 's/if \[ -z "\$now_inode" \] || \[ "\$now_inode" != "\${SANDBOX_BUILD_OUT_INODE:-}" \]; then/if false; then/' \
    "$SCRIPT" > "$TEST_WORK/bo-mut.sh" || fail "build-output mutation copy could not be written"
bash -n "$TEST_WORK/bo-mut.sh" || fail "build-output mutation copy is not valid shell"
cmp -s "$SCRIPT" "$TEST_WORK/bo-mut.sh" && fail "build-output mutation did not apply (identical copy)"
awk '/^opencode_seal_auth_path\(\) \{$/{p=1} p{print} /^# sandbox_setup: make the per-dispatch scratch dir/{exit}' "$TEST_WORK/bo-mut.sh" > "$TEST_WORK/bo-mut-fns.sh"
grep -q '^sandbox_build_out_cleanup()' "$TEST_WORK/bo-mut-fns.sh" || fail "build-output mutation extraction is stale"
BO4_BASE="$TEST_WORK/bo-mut-run"
BO4_OUT="$(env -u CARGO_TARGET_DIR -u AUTOPILOT_BUILD_OUT_DIR bash "$BO_DRIVER" symlink "$TEST_WORK/bo-pick-fns.sh" "$TEST_WORK/bo-mut-fns.sh" "$BO4_BASE" 2>"$TEST_WORK/bo-mut.err")"
assert_eq "$(bo_get "$BO4_OUT" LEAF_STILL_THERE)" "0" "build-output mutation red: without the guards the replaced leaf is deleted"
if [ -f "$BO4_BASE/runs/elsewhere/precious.txt" ]; then
  assert_eq "0" "0" "even the mutated reaper never follows the symlink into the target"
else
  fail "the mutated reaper damaged the symlink target"
fi

# Free-space gate: a threshold far above any real disk creates no leaf and prints one line.
BO5_BASE="$TEST_WORK/bo-lowfree"
BO5_OUT="$(env -u CARGO_TARGET_DIR -u AUTOPILOT_BUILD_OUT_DIR AUTOPILOT_BUILD_OUT_MIN_FREE_GB=999999 bash "$BO_DRIVER" lowfree "$TEST_WORK/bo-pick-fns.sh" "$TEST_WORK/bo-fns.sh" "$BO5_BASE" 2>"$TEST_WORK/bo-lowfree.err")"
assert_eq "$(bo_get "$BO5_OUT" SETUP_DIR)" "" "below AUTOPILOT_BUILD_OUT_MIN_FREE_GB creates no leaf"
assert_eq "$(bo_get "$BO5_OUT" TARGET)" "" "below the free-space gate CARGO_TARGET_DIR stays unset"
assert_contains "$(cat "$TEST_WORK/bo-lowfree.err")" "less than 999999 GiB free" "below the free-space gate prints one line"
# Pre-existing leaf name (with an ambient CARGO_TARGET_DIR preset, buildout3): the bare
# mkdir refuses to reuse it, nothing is deleted, CARGO_TARGET_DIR is unset, one line prints.
BO6_BASE="$TEST_WORK/bo-preexist"
BO6_OUT="$(env -u AUTOPILOT_BUILD_OUT_DIR CARGO_TARGET_DIR="$BO6_BASE/ambient-shared" bash "$BO_DRIVER" preexist "$TEST_WORK/bo-pick-fns.sh" "$TEST_WORK/bo-fns.sh" "$BO6_BASE" 2>"$TEST_WORK/bo-preexist.err")"
assert_eq "$(bo_get "$BO6_OUT" SETUP_DIR)" "" "a pre-existing leaf name is not reused"
assert_eq "$(bo_get "$BO6_OUT" TARGET)" "" "a pre-existing leaf name leaves CARGO_TARGET_DIR unset"
assert_contains "$(cat "$TEST_WORK/bo-preexist.err")" "already exists or unwritable" "a pre-existing leaf name prints one line"
BO6_LEAF="$(bo_get "$BO6_OUT" PREEXIST_LEAF)"
if [ -f "$BO6_LEAF/precious.txt" ]; then
  assert_eq "0" "0" "the pre-existing leaf and its contents are untouched"
else
  fail "setup reused or deleted the pre-existing leaf: $BO6_LEAF"
fi
rm -rf -- "$BO6_LEAF"

# buildout4 item 1: a caller-specified directory whose NAME carries shell
# metacharacters ($(...), $var, spaces, quotes) crosses apply as DATA — the argv
# value is verbatim and nothing in the name is ever executed or expanded. The red
# case: the old inline-eval form ran $(touch X) in the driver's cwd and expanded
# $seat into the value.
BO8_BASE="$TEST_WORK/bo-weird"
mkdir -p "$BO8_BASE"
BO8_DIR="$BO8_BASE/weird \$(touch X) \$seat 'q' dir"
mkdir -p -- "$BO8_DIR"
BO8_OUT="$(env -u CARGO_TARGET_DIR seat='SEAT-INJECTED' AUTOPILOT_BUILD_OUT_DIR="$BO8_DIR" bash "$BO_DRIVER" weird "$TEST_WORK/bo-pick-fns.sh" "$TEST_WORK/bo-fns.sh" "$BO8_BASE" 2>"$TEST_WORK/bo-weird.err")"
assert_eq "$(bo_get "$BO8_OUT" SETUP_DIR)" "$BO8_DIR" "the weird-named directory is used as-is"
assert_eq "$(bo_get "$BO8_OUT" TARGET)" "$BO8_DIR" "CARGO_TARGET_DIR is the weird-named directory verbatim"
assert_eq "$(has_pair "$BO8_BASE/envs.bin" --setenv CARGO_TARGET_DIR "$BO8_DIR")" "yes" "apply forwards the weird path verbatim (\$seat stays \$seat, \$(touch X) stays text)"
assert_eq "$(has_pair "$BO8_BASE/mounts.bin" --bind "$BO8_DIR" "$BO8_DIR")" "yes" "apply binds the weird path verbatim"
if [ -e "$BO8_BASE/X" ]; then
  fail "the directory name's command substitution ran: $BO8_BASE/X was created"
else
  assert_eq "0" "0" "nothing in the directory name is executed or expanded"
fi
# buildout4 item 2: the first setup pass decides NOT to build (free-space threshold
# above any real disk); a second pass with the threshold lowered must not re-decide
# and grow a leaf no seal ever mounted. The hint prints exactly once.
BO9_BASE="$TEST_WORK/bo-twice"
BO9_OUT="$(env -u CARGO_TARGET_DIR -u AUTOPILOT_BUILD_OUT_DIR bash "$BO_DRIVER" twice "$TEST_WORK/bo-pick-fns.sh" "$TEST_WORK/bo-fns.sh" "$BO9_BASE" 2>"$TEST_WORK/bo-twice.err")"
assert_eq "$(bo_get "$BO9_OUT" TWICE_DIR)" "" "a second setup pass never builds after the first decided not to"
assert_eq "$(bo_get "$BO9_OUT" TWICE_TARGET)" "" "the second pass leaves CARGO_TARGET_DIR unset"
assert_eq "$(bo_get "$BO9_OUT" TWICE_DONE)" "1" "the first decision is recorded (SANDBOX_BUILD_OUT_DONE=1)"
assert_eq "$(grep -c 'build output' "$TEST_WORK/bo-twice.err")" "1" "the skip hint prints exactly one line across both passes"
# buildout4 item 3: the leaf lands but cargo/ cannot be created — the EMPTY leaf is
# removed with rmdir (never rm -rf) and the run degrades exactly as a failed create
# does. A real cargo-mkdir failure needs privileges the suite cannot assume, so the
# failure is forced by mutation (the cargo mkdir target gets one level too deep);
# the rmdir cleanup itself is the shipped code.
BO10_BASE="$TEST_WORK/bo-cargofail"
sed 's|mkdir -- "\$leaf/cargo" 2>/dev/null); then|mkdir -- "\$leaf/cargo/forced-fail" 2>/dev/null); then|' \
  "$SCRIPT" > "$TEST_WORK/bo-cargofail.sh" || fail "cargofail mutation copy could not be written"
bash -n "$TEST_WORK/bo-cargofail.sh" || fail "cargofail mutation copy is not valid shell"
cmp -s "$SCRIPT" "$TEST_WORK/bo-cargofail.sh" && fail "cargofail mutation did not apply (identical copy)"
awk '/^opencode_seal_auth_path\(\) \{$/{p=1} p{print} /^# sandbox_setup: make the per-dispatch scratch dir/{exit}' "$TEST_WORK/bo-cargofail.sh" > "$TEST_WORK/bo-cargofail-fns.sh"
grep -q '^sandbox_build_out_setup()' "$TEST_WORK/bo-cargofail-fns.sh" || fail "cargofail extraction is stale"
BO10_OUT="$(env -u CARGO_TARGET_DIR -u AUTOPILOT_BUILD_OUT_DIR bash "$BO_DRIVER" default "$TEST_WORK/bo-pick-fns.sh" "$TEST_WORK/bo-cargofail-fns.sh" "$BO10_BASE" 2>"$TEST_WORK/bo-cargofail.err")"
BO10_LEAF="/tmp/autopilot-build-$(bo_get "$BO10_OUT" RUN_ID)"
assert_eq "$(bo_get "$BO10_OUT" SETUP_DIR)" "" "a cargo-mkdir failure creates no leaf"
assert_eq "$(bo_get "$BO10_OUT" TARGET)" "" "a cargo-mkdir failure leaves CARGO_TARGET_DIR unset"
if [ -e "$BO10_LEAF" ]; then
  fail "the empty leaf survived a cargo-mkdir failure: $BO10_LEAF"
else
  assert_eq "0" "0" "the empty leaf is removed (rmdir) when cargo/ cannot be created"
fi
assert_contains "$(cat "$TEST_WORK/bo-cargofail.err")" "the empty leaf was removed" "a cargo-mkdir failure says the empty leaf was removed"
# Negative control (red before green): with the rmdir mutated away, the same forced
# cargo failure leaves the empty leaf behind — the residue this fix exists to remove.
BO11_BASE="$TEST_WORK/bo-cargofail-nr"
sed -e 's|mkdir -- "\$leaf/cargo" 2>/dev/null); then|mkdir -- "\$leaf/cargo/forced-fail" 2>/dev/null); then|' \
    -e 's~rmdir -- "\$leaf" 2>/dev/null || true~true ~' \
  "$SCRIPT" > "$TEST_WORK/bo-cargofail-nr.sh" || fail "cargofail-nr mutation copy could not be written"
bash -n "$TEST_WORK/bo-cargofail-nr.sh" || fail "cargofail-nr mutation copy is not valid shell"
cmp -s "$TEST_WORK/bo-cargofail.sh" "$TEST_WORK/bo-cargofail-nr.sh" && fail "cargofail-nr mutation did not apply (identical to cargofail)"
awk '/^opencode_seal_auth_path\(\) \{$/{p=1} p{print} /^# sandbox_setup: make the per-dispatch scratch dir/{exit}' "$TEST_WORK/bo-cargofail-nr.sh" > "$TEST_WORK/bo-cargofail-nr-fns.sh"
grep -q '^sandbox_build_out_setup()' "$TEST_WORK/bo-cargofail-nr-fns.sh" || fail "cargofail-nr extraction is stale"
BO11_OUT="$(env -u CARGO_TARGET_DIR -u AUTOPILOT_BUILD_OUT_DIR bash "$BO_DRIVER" default "$TEST_WORK/bo-pick-fns.sh" "$TEST_WORK/bo-cargofail-nr-fns.sh" "$BO11_BASE" 2>"$TEST_WORK/bo-cargofail-nr.err")"
BO11_LEAF="/tmp/autopilot-build-$(bo_get "$BO11_OUT" RUN_ID)"
if [ -e "$BO11_LEAF" ]; then
  assert_eq "0" "0" "cargofail red: without the rmdir the empty leaf survives (the residue the fix removes)"
else
  fail "cargofail red control did not reproduce: the leaf is gone even without the rmdir"
fi
rm -rf -- "$BO11_LEAF"

# Negative control (red before green): a mutated argv without the network
# isolation is caught by the very check above.
sed 's/--unshare-ipc --unshare-uts --unshare-net/--unshare-ipc --unshare-uts/g' "$SCRIPT" > "$TEST_WORK/mut-no-net.sh" \
  || fail "mutation copy (network isolation removed) could not be written"
bash -n "$TEST_WORK/mut-no-net.sh" || fail "mutation copy (network isolation removed) is not valid shell"
cmp -s "$SCRIPT" "$TEST_WORK/mut-no-net.sh" && fail "network-isolation mutation did not apply (identical copy)"
awk '/^opencode_seal_auth_path\(\) \{$/{p=1} p{print} /^# sandbox_setup: make the per-dispatch scratch dir/{exit}' "$TEST_WORK/mut-no-net.sh" > "$TEST_WORK/mut-fns.sh"
grep -q '^ccshim_exam_seal_setup()' "$TEST_WORK/mut-fns.sh" || fail "mutation seal-function extraction is stale"
mkdir -p "$TEST_WORK/mut-base/runs"
MUT_OUT="$(bash "$ARGV_DRIVER" sealed "$TEST_WORK/mut-fns.sh" "$TEST_WORK/mut-base" "$REPO_ROOT/scripts" 2>&1)"
MUT_BIN="$TEST_WORK/mut-base/argv.bin"
if [ -s "$MUT_BIN" ]; then
  assert_eq "$(has_token "$MUT_BIN" --unshare-net)" "no" "mutation red: removing the network isolation is caught by the argv check"
else
  [ -n "$(printf '%s' "$MUT_OUT" | tr -d '[:space:]')" ] || fail "mutation run produced no output"
  assert_contains "$MUT_OUT" "SETUP_FAIL" "mutation red: mutated seal setup does not pass silently"
fi
# Outbox leaf bind + env, with the leaf creation stubbed in.
mkdir -p "$TEST_WORK/driver-base3/runs"
DRIVER3_OUT="$(bash "$ARGV_DRIVER" outbox "$SEAL_FNS" "$TEST_WORK/driver-base3" "$REPO_ROOT/scripts" 2>&1)"
OUTBOX_BASE="$TEST_WORK/driver-base3"
if [ -s "$OUTBOX_BASE/argv.bin" ]; then
  LEAF="$OUTBOX_BASE/runs/outbox/$TICKET/driver"
  assert_eq "$(has_pair "$OUTBOX_BASE/argv.bin" --bind "$LEAF" "$LEAF")" "yes" "outbox leaf is bound writable at its own path"
  assert_eq "$(has_pair "$OUTBOX_BASE/argv.bin" --setenv AUTOPILOT_OUTBOX "$LEAF")" "yes" "AUTOPILOT_OUTBOX is the single extra env var"
  assert_eq "$(has_token "$OUTBOX_BASE/argv.bin" "$OUTBOX_BASE/runs/outbox/$TICKET")" "no" "only the leaf is bound, never the ticket or outbox root"
else
  fail "outbox argv driver produced no argv: $DRIVER3_OUT"
fi

# ── comparison: remote runners' argv is byte-identical before/after the change ─
# The pre-change behavior is the current script minus the default decision (the
# same revert a rollback applies). Every remote runner must record IDENTICAL
# engine argv under both, and none may invoke bwrap. The reverted copy lives in
# the real script's directory (spec §7): its SELF_DIR-relative lib loads and the
# run behaves exactly like the shipped script minus the decision.
REVERTED="$REPO_ROOT/scripts/.dispatch-hetero.reverted.$$"
# Chain onto lib.sh's cleanup trap instead of replacing it: a bare `trap ... EXIT`
# here used to drop cleanup_test_tmp, leaking the whole TEST_TMP sandbox.
trap "rm -rf '${OPENCODE_SEAL_TMP_ROOT:-/nonexistent}' 2>/dev/null || true; rm -f '$REVERTED' 2>/dev/null || true; cleanup_test_tmp" EXIT
grep -v '  _local_sealed_root_default$' "$SCRIPT" > "$REVERTED" || fail "reverted copy could not be written"
chmod +x "$REVERTED"
bash -n "$REVERTED" || fail "reverted copy is not valid shell"
cmp -s "$SCRIPT" "$REVERTED" && fail "reverted copy is identical to the current script (mutation did not apply)"
cmp -s "$SCRIPT" "$REVERTED" && fail "reverted copy is identical to the current script (mutation did not apply)"

# Remote cc-shim old mask, pinned WITHOUT bwrap (hide-test extraction contract):
# sandbox_setup still binds the whole root read-only and does not isolate the net.
MASK_FNS="$TEST_WORK/sandbox-fns.sh"
: > "$MASK_FNS"
for f in current_runner_name sandbox_setup; do
  awk -v f="$f" '$0 == f "() {" {p=1} p {print} p && $0 == "}" {exit}' "$SCRIPT" >> "$MASK_FNS"
done
grep -q '^sandbox_setup() {' "$MASK_FNS" || fail "could not extract sandbox_setup"
OLDMASK="$TEST_WORK/oldmask-argv.bin"
(
  export HOME="$FAKE_HOME" WT="$TEST_WORK/mask-wt" RUNNER_RESOLVED=1 IS_CCSHIM=1
  mkdir -p "$WT"
  . "$MASK_FNS"
  sandbox_setup || exit 9
  printf '%s\0' "${SANDBOX_ARGV[@]}" > "$OLDMASK"
  rm -rf "$SANDBOX_TMP"
) || fail "sandbox_setup extraction run failed"
assert_eq "$(root_bind_present "$OLDMASK")" "yes" "remote cc-shim --sandbox bwrap keeps the whole-root old mask"
assert_eq "$(has_token "$OLDMASK" --unshare-net)" "no" "remote cc-shim old mask does not isolate the network"

BWLOG="$TEST_WORK/bwrap.log"; : > "$BWLOG"
REAL_BWRAP="$(command -v bwrap 2>/dev/null || true)"
STUBBIN="$TEST_WORK/stubbin"
mkdir -p "$STUBBIN"
if [ -n "$REAL_BWRAP" ]; then
  # The dispatch scrubs BWRAP_LOG from the child env, so the log path is baked in
  # here at stub-creation time — the stub never reads the variable at run time.
  # Only formal launches (they carry --chdir) are recorded; probe calls are not.
  cat > "$STUBBIN/bwrap" <<EOS
#!/usr/bin/env bash
case "\$*" in *--chdir*) printf '%s\0' "\$@" >> "$BWLOG"; printf '\0' >> "$BWLOG" ;; esac
exec "$REAL_BWRAP" "\$@"
EOS
  chmod +x "$STUBBIN/bwrap"
fi
# codex stub: bench-window pattern (exec --help + --version probes, argv record).
CODEX_HOME_DIR="$TEST_WORK/codex-home"; mkdir -p "$CODEX_HOME_DIR"
node -e '
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const exp = Math.floor(Date.now() / 1000) + 3 * 86400;
  const jwt = `${b64({alg:"none",typ:"JWT"})}.${b64({exp})}.FAKE-SIGNATURE-NOT-REAL`;
  require("fs").writeFileSync(process.argv[1], JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null,
    tokens: { access_token: jwt, refresh_token: "FAKE-REFRESH-NOT-REAL" } }) + "\n", { mode: 0o600 });
' "$CODEX_HOME_DIR/auth.json"
cat > "$STUBBIN/codex" <<EOS
#!/usr/bin/env bash
case "\$*" in
  *"exec --help"*) printf -- '--dangerously-bypass-approvals-and-sandbox\n--dangerously-bypass-hook-trust\n'; exit 0 ;;
  *"--version"*) echo "codex-cli 9.9.9 (test stub)"; exit 0 ;;
esac
printf '%s\n' "\$@" >> "$TEST_WORK/argv-codex"
echo edited > codex-edit.txt
printf '%s\n' '{"event":"result","result":{"status":"SUCCESS","response":"ok"}}'
EOS
# grok / agy / cursor: one non-claude envelope stub each (argv record is the point).
for runner in grok agy cursor; do
  cat > "$STUBBIN/$runner" <<EOS
#!/usr/bin/env bash
case "\$*" in *"--version"*) echo "1.0.0 (test stub)"; exit 0 ;; esac
printf '%s\n' "\$@" >> "$TEST_WORK/argv-$runner"
cat >/dev/null 2>/dev/null || true
echo edited > "$runner-edit.txt"
printf '%s\n' '{"event":"result","result":{"status":"SUCCESS","response":"ok"}}'
EOS
done
# opencode: version probe + argv record + edit (exam-test pattern).
cat > "$STUBBIN/opencode" <<EOS
#!/usr/bin/env bash
if [ "\$1" = "--version" ]; then echo 1.19.6; exit 0; fi
dir=""
while [ \$# -gt 0 ]; do case "\$1" in --dir) dir="\$2"; shift 2 ;; *) shift ;; esac; done
printf '%s\n' "\$@" >> "$TEST_WORK/argv-opencode"
echo edited > "\${dir:-.}/answer.txt"
EOS
chmod +x "$STUBBIN"/*
make_agy_stub_versioned "$STUBBIN/agy"

compare_runner_argv() { # <runner> <model> [extra flags...]
  local runner="$1" model="$2"; shift 2
  local variant tag script out ownership_skip=0
  for variant in current reverted; do
    tag="$runner-$variant"
    out="$TEST_WORK/cmp-$tag.out"
    rm -f "$TEST_WORK/argv-$runner"
    script="$SCRIPT"
    case "$variant" in reverted) script="$REVERTED" ;; esac
    (cd "$SBX" && timeout 90 env \
        CODEX_HOME="$CODEX_HOME_DIR" \
        AUTOPILOT_NONCLAUDE_HOME_DENY=0 \
        BWRAP_LOG="$BWLOG" \
        PATH="$STUBBIN:$PATH" \
        "$script" --no-verify-tip --no-verify-reason test-stub-scores-own-output --no-campaign --runner "$runner" --model "$model" \
        --pin-reason "test fixture" --prompt-file "$PROMPT" --context-window off \
        --branch "feat/cmp-$tag" --timeout 20s --worktree-parent "$WTPARENT" \
        "$@" >"$out" 2>"$TEST_WORK/cmp-$tag.err") || true
    if [ -f "$TEST_WORK/argv-$runner" ]; then
      cp "$TEST_WORK/argv-$runner" "$TEST_WORK/argv-$tag"
    elif grep -q 'must belong to this user' "$TEST_WORK/cmp-$tag.err" 2>/dev/null; then
      # Environmental: the host private-dir gate refuses scratch homes on seats
      # whose work-root ancestors are foreign-owned. Named skip, never a pass.
      skip_case "$runner: private-dir ownership gate refuses the scratch home on this host"
      ownership_skip=1
    else
      _rj="$TEST_WORK/cmp-$tag.rj"
      result_json "$out" > "$_rj" 2>/dev/null
      fail "$runner ($variant): engine stub never ran (status $(jget "$_rj" status), error $(jget "$_rj" error), stderr $(tail -c 200 "$TEST_WORK/cmp-$tag.err" 2>/dev/null))"
      return 1
    fi
  done
  [ "$ownership_skip" -eq 1 ] && return 0
  # Normalize per-run uniqueness (minted run ids, per-run temp prompt files,
  # variant-named worktrees) so only structural argv differences survive.
  normalize_argv() { # <in> <tag>
    sed -e "s/-current//g" -e "s/-reverted//g" \
      -e 's/[0-9a-f]\{8\}-[0-9a-f]\{4\}-[0-9a-f]\{4\}-[0-9a-f]\{4\}-[0-9a-f]\{12\}/RUNID/g' \
      -e "s/hetero-feat-cmp-[a-zA-Z0-9-]*/WTNAME/g" \
      -e "s/dispatch-hetero-[a-z]*-prompt-[A-Za-z0-9]*/PROMPTFILE/g" \
      -e "s|$TEST_WORK|WORK|g" -e "s|$TEST_TMP|TMP|g" \
      "$1" > "$1.norm"
  }
  normalize_argv "$TEST_WORK/argv-$runner-current"
  normalize_argv "$TEST_WORK/argv-$runner-reverted"
  if cmp -s "$TEST_WORK/argv-$runner-current.norm" "$TEST_WORK/argv-$runner-reverted.norm"; then
    assert_eq "0" "0" "$runner: engine argv byte-identical with and without the sealed default"
  else
    fail "$runner: engine argv changed by the sealed default (diff $(diff "$TEST_WORK/argv-$runner-current.norm" "$TEST_WORK/argv-$runner-reverted.norm" 2>/dev/null | head -c 300))"
  fi
}
compare_runner_argv codex gpt-6.3-astra --codex-bin "$STUBBIN/codex"
compare_runner_argv grok grok-4.7 --grok-bin "$STUBBIN/grok"
compare_runner_argv agy agy-5.5 --agy-bin "$STUBBIN/agy"
compare_runner_argv cursor grok-4.7-high --cursor-bin "$STUBBIN/cursor"
compare_runner_argv opencode opencode-go/muse-spark-1.3-contributor --opencode-bin "$STUBBIN/opencode" --sandbox off
# The local-busy cloud-fallback re-dispatch keeps the OLD mask live: a whole-root
# bind, no network isolation. A remote cc-shim route that brings --sandbox bwrap
# now SEALS instead (Fleet-Task 01MAEA6AGY0KW7Y5V3JM6HWT3K — pinned by
# dispatch-hetero-remote-sealed.test.sh), so the old-mask live pin here rides the
# one remote seat that still takes it: AUTOPILOT_HETERO_FELL_BACK=1.
# Two usability probes decide the live cases below; a bwrap binary that cannot
# start must SKIP loudly, not fail — same discipline the header comment promises
# for the live section.
#   BW_START_OK — bwrap can start at all; gates only the old-mask run, which needs
#                 no network namespace.
#   BW_PROBE_OK — bwrap can start WITH --unshare-net; gates the live sealed
#                 cases that require network isolation.
BW_START_OK=0
if bwrap --die-with-parent --unshare-pid \
     --ro-bind / / --proc /proc --dev /dev --tmpfs /tmp \
     --clearenv --setenv PATH /usr/bin:/bin -- true >/dev/null 2>&1; then
  BW_START_OK=1
fi
BW_PROBE_OK=0
if bwrap --die-with-parent --unshare-net --unshare-pid \
     --ro-bind / / --proc /proc --dev /dev --tmpfs /tmp \
     --clearenv --setenv PATH /usr/bin:/bin -- true >/dev/null 2>&1; then
  BW_PROBE_OK=1
fi
if [ "$BW_START_OK" -eq 1 ]; then
  : > "$BWLOG"
  (cd "$SBX" && timeout 90 env \
      BWRAP_LOG="$BWLOG" PATH="$STUBBIN:$PATH" \
      AUTOPILOT_NONCLAUDE_HOME_DENY=0 \
      AUTOPILOT_HETERO_FELL_BACK=1 \
      AUTOPILOT_ENDPOINT_GPU1_URL="http://127.0.0.1:9" \
      AUTOPILOT_ENDPOINT_GPU1_TOKEN="fake-gpu1-token-$$" \
      "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --no-campaign --runner cc-shim --model mini \
      --endpoint gpu1 --sandbox bwrap --pin-reason "test fixture" \
      --prompt-file "$PROMPT" --context-window off --branch feat/cmp-remote-cc \
      --timeout 20s --worktree-parent "$WTPARENT" >"$TEST_WORK/cmp-cc.out" 2>"$TEST_WORK/cmp-cc.err") || true
  if [ -s "$BWLOG" ]; then
    assert_eq "$(root_bind_present "$BWLOG")" "yes" "the cloud-fallback re-dispatch keeps the whole-root old mask (live)"
    assert_eq "$(has_token "$BWLOG" --unshare-net)" "no" "the old mask does not isolate the network (live)"
  else
    fail "old-mask live run recorded no bwrap argv (stderr $(tail -c 200 "$TEST_WORK/cmp-cc.err" 2>/dev/null))"
  fi
fi

# ── live sealed cases (need bwrap --unshare-net) ─────────────────────────────
if [ "$BW_PROBE_OK" -eq 0 ]; then
  skip_case "live sealed-default dispatch cases: bwrap --unshare-net cannot start here"
  echo "沒有實際驗證隔離：全部實跑案例略過（SKIP $SKIP_COUNT 項）"
  finalize_test
fi

# Upstream local service for the host proxy.
UP_LOG="$TEST_WORK/upstream.log"
HOSTPORT_FILE="$TEST_WORK/host.port"
: > "$UP_LOG"
node - "$UP_LOG" "$HOSTPORT_FILE" <<'NODE' &
const http = require('http');
const fs = require('fs');
let flakyDone = 0;
const server = http.createServer((req, res) => {
  req.on('data', () => {});
  req.on('end', () => {
    // x-lane recorder (argv[2] = UP_LOG): every request lands here with the lane
    // header it actually carried, so the x-lane cases below assert what the fake
    // endpoint received, not what the rail claimed to set.
    fs.appendFileSync(process.argv[2], JSON.stringify({ url: req.url, lane: req.headers['x-lane'] || null }) + '\n');
    // Test-harness reset entry: the outage counter is one-shot per case, so the
    // runner resets it (fixed path, direct hit, never proxied) between cases.
    if (req.url === '/__test-reset-flaky') {
      flakyDone = 0;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"reset":true}');
      return;
    }
    // The retry cases mark their proxied requests with x-flaky: the FIRST one
    // gets its socket destroyed (one upstream outage), the retry succeeds.
    if (req.headers['x-flaky'] === '1' && flakyDone === 0) {
      flakyDone = 1;
      res.destroy();
      return;
    }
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

SEALED_STUB="$TEST_WORK/sealed-bin"
mkdir -p "$SEALED_STUB"
cat > "$SEALED_STUB/claude" <<EOS
#!/usr/bin/env bash
cat >/dev/null
{
  echo "HOME_ENTRIES=\$(ls -A "\$HOME" 2>/dev/null | LC_ALL=C sort | tr '\n' ',')"
  echo "WTPARENT_COUNT=\$(ls -A "\$(dirname "\$PWD")" 2>/dev/null | wc -l | tr -d ' ')"
  case ",\$(ls -A "$TEST_WORK" 2>/dev/null | LC_ALL=C sort | tr '\n' ',')," in
    *",$CANARY,"*) echo "CANARY_HIDDEN=no" ;;
    *) echo "CANARY_HIDDEN=yes" ;;
  esac
  for p in "$FAKE_HOME/.ssh/id_fake" "$FAKE_HOME/.claude/$MARKER_HOME" \\
           "$FAKE_HOME/.claude/.credentials.json" "$FAKE_HOME/.autopilot/endpoints.env" \\
           "$FAKE_HOME/.fleet/inbox" "$FAKE_HOME/.fleet/deliveries" "$FAKE_HOME/.fleet/seat.env" \\
           "$FAKE_HOME/.config/fleet-hub/config.json" "$OTHER_REPO/$MARKER_REPO"; do
    [ -e "\$p" ] && echo "SEEN \$p"
    [ -r "\$p" ] && echo "READABLE \$p"
  done
  if bash -c "echo >/dev/tcp/127.0.0.1/$HOST_PORT" 2>/dev/null; then echo "PORT=open"; else echo "PORT=closed"; fi
  for t in git node bash timeout; do
    if command -v "\$t" >/dev/null 2>&1; then echo "TOOL \$t"; else echo "NOTOOL \$t"; fi
  done
  if [ -n "\${AUTOPILOT_OUTBOX:-}" ]; then
    echo "OUTBOX=\$AUTOPILOT_OUTBOX"
    echo "outbox write test" > "\$AUTOPILOT_OUTBOX/collect-me.txt" && echo "OUTBOX_WRITE=ok" || echo "OUTBOX_WRITE=failed"
    if echo x > "\$AUTOPILOT_OUTBOX/../sibling.txt" 2>/dev/null; then echo "OUTBOX_PARENT_WRITE=ok"; else echo "OUTBOX_PARENT_WRITE=failed"; fi
  else
    echo "OUTBOX=(none)"
  fi
} > sealed-probe.txt 2>&1
echo edited > answer.txt
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
EOS
chmod +x "$SEALED_STUB/claude"

run_sealed_local() { # <tag> <outbox: 0|1> — fake claude probes its sealed world
  local tag="$1" outbox="$2" out err
  out="$TEST_WORK/sealed-$tag.out"; err="$TEST_WORK/sealed-$tag.err"
  local -a extra=() envu=()
  # lib.sh exports a default AUTOPILOT_FLEET_TASK for every test; the no-ticket
  # case must really run without one, so the env is cleared for that dispatch.
  if [ "$outbox" = 1 ]; then extra=(--fleet-task "$TICKET"); else envu=(-u AUTOPILOT_FLEET_TASK); fi
  : > "$BWLOG"
  (cd "$SBX" && env ${envu[@]+"${envu[@]}"} \
      AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1 \
      AUTOPILOT_ENDPOINT_GLM_LOCAL_URL="http://127.0.0.1:$HOST_PORT" \
      ANTHROPIC_BASE_URL="http://127.0.0.1:$HOST_PORT" \
      ANTHROPIC_AUTH_TOKEN="fake-sealed-host-token-$$" \
      BWRAP_LOG="$BWLOG" \
      PATH="$SEALED_STUB:$STUBBIN:$PATH" \
      "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner local --model GLM-5.3-Flash --endpoint glm_local \
      --pin-reason "test fixture" --prompt-file "$PROMPT" --context-window off --branch "feat/sealed-$tag" \
      --worktree-parent "$WTPARENT" --keep-worktree --retain-owner lsealed-test \
      --retain-reason test-reads-worktree --retain-until "$KEEP_UNTIL" \
      ${extra[@]+"${extra[@]}"} >"$out" 2>"$err") || true
}

# Case 1+2: default (no --sandbox-root) — sealed world, markers invisible, net closed.
run_sealed_local default 0
SEALED_JSON="$TEST_WORK/sealed-default.json"
result_json "$TEST_WORK/sealed-default.out" > "$SEALED_JSON"
assert_eq "$(jget "$SEALED_JSON" status)" "committed" "sealed default dispatch commits (stderr $(tail -c 300 "$TEST_WORK/sealed-default.err" 2>/dev/null))"
SEALED_WT="$(node -e 'try{const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").filter(Boolean).pop());process.stdout.write(o.worktree||"")}catch{}' "$SEALED_JSON")"
if [ -n "$SEALED_WT" ] && [ -f "$SEALED_WT/sealed-probe.txt" ]; then
  assert_eq "0" "0" "sealed probe report present"
else
  fail "sealed probe report missing (json: $(head -c 300 "$SEALED_JSON"))"
fi
PROBE="$(cat "$SEALED_WT/sealed-probe.txt" 2>/dev/null)"
assert_contains "$PROBE" "HOME_ENTRIES=.cache,.claude,.config,.local," "sandbox home is the empty exam layout only"
assert_contains "$PROBE" "WTPARENT_COUNT=1" "worktree parent shows only the worktree path"
assert_contains "$PROBE" "CANARY_HIDDEN=yes" "the work tree top level shows only sandbox mount paths"
assert_not_contains "$PROBE" "SEEN " "no host marker path is visible (ssh, claude, endpoints, fleet, other repo)"
assert_not_contains "$PROBE" "READABLE " "no host marker path is readable"
assert_contains "$PROBE" "PORT=closed" "network is unreachable inside the sealed sandbox"
for t in git node bash timeout; do assert_contains "$PROBE" "TOOL $t" "$t is available inside the sealed sandbox"; done
# bwrap argv: sealed signature, never the old mask. An empty log means the stub
# recorded nothing — a false green for both checks below, so fail on it first.
[ -s "$BWLOG" ] || fail "sealed default recorded no bwrap argv (stderr $(tail -c 300 "$TEST_WORK/sealed-default.err" 2>/dev/null))"
assert_eq "$(root_bind_present "$BWLOG")" "no" "live sealed argv has no whole-root bind"
assert_eq "$(has_token "$BWLOG" --unshare-net)" "yes" "live sealed argv isolates the network"
assert_eq "$(jget "$SEALED_JSON" sandbox.mode)" "bwrap" "result names the bwrap sandbox"
assert_contains "$(cat "$SEALED_JSON")" "sealed-read-netless-keyproxy-v1" "result names the sealed sandbox profile"
assert_eq "$(jget "$SEALED_JSON" sandbox.outbox)" "null" "no ticket: no outbox member"

# Case 5: with a ticket — outbox leaf writable, siblings not, collector picks it up.
run_sealed_local outbox 1
SEALED2_JSON="$TEST_WORK/sealed-outbox.json"
result_json "$TEST_WORK/sealed-outbox.out" > "$SEALED2_JSON"
assert_eq "$(jget "$SEALED2_JSON" status)" "committed" "sealed dispatch with ticket commits (stderr $(tail -c 300 "$TEST_WORK/sealed-outbox.err" 2>/dev/null))"
SEALED2_WT="$(node -e 'try{const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").filter(Boolean).pop());process.stdout.write(o.worktree||"")}catch{}' "$SEALED2_JSON")"
PROBE2="$(cat "$SEALED2_WT/sealed-probe.txt" 2>/dev/null)"
assert_contains "$PROBE2" "OUTBOX_WRITE=ok" "the outbox leaf is writable inside the sandbox"
assert_contains "$PROBE2" "OUTBOX_PARENT_WRITE=failed" "only the leaf is writable, the ticket dir is not"
OUTBOX_LEAF="$(printf '%s\n' "$PROBE2" | sed -n 's/^OUTBOX=//p' | head -1)"
assert_contains "$(cat "$SEALED2_JSON")" "$OUTBOX_LEAF" "result carries the outbox leaf"
COLLECT_DEST="$TEST_WORK/collected"
mkdir -p "$COLLECT_DEST"
COLLECT_RC=0
AUTOPILOT_DISPATCH_RUNS_DIR="$AUTOPILOT_DISPATCH_RUNS_DIR" \
  bash "$REPO_ROOT/scripts/outbox-collect.sh" "$TICKET" --dest "$COLLECT_DEST" \
  >"$TEST_WORK/collect.out" 2>"$TEST_WORK/collect.err" || COLLECT_RC=$?
assert_eq "$COLLECT_RC" "0" "outbox-collect succeeds (stderr $(tail -c 200 "$TEST_WORK/collect.err" 2>/dev/null))"
COLLECTED_ID="$(basename "$OUTBOX_LEAF")"
if [ -f "$COLLECT_DEST/$COLLECTED_ID/collect-me.txt" ]; then
  assert_contains "$(cat "$COLLECT_DEST/$COLLECTED_ID/collect-me.txt")" "outbox write test" "outbox-collect recovered the worker's file"
else
  fail "collected file missing under $COLLECT_DEST/$COLLECTED_ID (out: $(head -c 200 "$TEST_WORK/collect.out"))"
fi

# ── the ticket pipeline's exact argv: cc-shim + qwen4_a3b, no --sandbox ───────
# The single-ticket pipeline sends `--runner cc-shim --model qwen4-a3b
# --endpoint qwen4_35b_local` with no sandbox flags; that daily shape must land
# in the sealed sandbox: isolated network, no whole-root bind (Fleet-Task
# 01MAEA6AGY).
: > "$BWLOG"
(cd "$SBX" && env \
    AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1 \
    AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_URL="http://127.0.0.1:$HOST_PORT" \
    ANTHROPIC_BASE_URL="http://127.0.0.1:$HOST_PORT" \
    ANTHROPIC_AUTH_TOKEN="fake-pipeline-token-$$" \
    BWRAP_LOG="$BWLOG" \
    PATH="$SEALED_STUB:$STUBBIN:$PATH" \
    "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --model qwen4-a3b --endpoint qwen4_35b_local \
    --pin-reason "test fixture" --prompt-file "$PROMPT" --context-window off --branch "feat/sealed-pipeline" \
    --worktree-parent "$WTPARENT" >"$TEST_WORK/sealed-pipeline.out" 2>"$TEST_WORK/sealed-pipeline.err") || true
PIPELINE_JSON="$TEST_WORK/sealed-pipeline.json"
result_json "$TEST_WORK/sealed-pipeline.out" > "$PIPELINE_JSON"
assert_eq "$(jget "$PIPELINE_JSON" status)" "committed" "pipeline argv (cc-shim qwen4-a3b, no --sandbox) commits (stderr $(tail -c 300 "$TEST_WORK/sealed-pipeline.err" 2>/dev/null))"
assert_eq "$(jget "$PIPELINE_JSON" sandbox.mode)" "bwrap" "pipeline argv runs the bwrap sandbox"
[ -s "$BWLOG" ] || fail "pipeline dispatch recorded no bwrap argv (stderr $(tail -c 300 "$TEST_WORK/sealed-pipeline.err" 2>/dev/null))"
assert_eq "$(has_token "$BWLOG" --unshare-net)" "yes" "pipeline argv isolates the network"
assert_eq "$(root_bind_present "$BWLOG")" "no" "pipeline argv has no whole-root bind"

# ── x-lane through the sealed sandbox: the fake endpoint records what it got ──
# Ported from dispatch-hetero-ccshim-usage.test.sh case11/case12, which can no
# longer observe the header: a listed-endpoint cc-shim dispatch seals by default
# and the sealed child cannot write outside. Here the fake claude turns
# ANTHROPIC_CUSTOM_HEADERS into real HTTP headers on a request through the key
# proxy — what the real CLI does — and the upstream above records the lane header
# it actually received. The gateway bills by x-lane, so the assertion is
# end-to-end at the endpoint, not the child's env alone.
XLANE_STUB="$TEST_WORK/xlane-bin"
mkdir -p "$XLANE_STUB"
cat > "$XLANE_STUB/claude" <<'EOS'
#!/usr/bin/env bash
cat >/dev/null
printf 'CUSTOM_HEADERS=%s\n' "${ANTHROPIC_CUSTOM_HEADERS-<unset>}" > xlane-probe.txt
mkdir -p "${TMPDIR:-/tmp}/xlane"
cat > "${TMPDIR:-/tmp}/xlane/send.js" <<'JS'
const http = require('http');
const base = new URL(process.env.ANTHROPIC_BASE_URL || 'http://127.0.0.1:1');
const headers = { 'content-type': 'application/json' };
if (process.env.ANTHROPIC_AUTH_TOKEN) headers['x-api-key'] = process.env.ANTHROPIC_AUTH_TOKEN;
for (const line of (process.env.ANTHROPIC_CUSTOM_HEADERS || '').split('\n')) {
  const i = line.indexOf(':');
  if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
}
const body = JSON.stringify({ probe: 'x-lane' });
headers['content-length'] = Buffer.byteLength(body);
const rq = http.request({ hostname: base.hostname, port: base.port || 80, path: '/v1/messages', method: 'POST', headers }, (rs) => { rs.resume(); rs.on('end', () => process.exit(0)); });
rq.on('error', () => process.exit(3));
rq.end(body);
JS
if node "${TMPDIR:-/tmp}/xlane/send.js" 2>>xlane-probe.txt; then echo SEND=ok >> xlane-probe.txt; else echo SEND=failed >> xlane-probe.txt; fi
echo edited > answer.txt
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
EOS
chmod +x "$XLANE_STUB/claude"

run_sealed_xlane() { # <tag> <endpoint> <model> <lane> — one sealed cc-shim dispatch; sets XLANE_RC
  local tag="$1" ep="$2" model="$3" lane="$4"
  XLANE_RC=0
  : > "$UP_LOG"
  (cd "$SBX" && env -u AUTOPILOT_FLEET_TASK \
      AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1 \
      AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL="http://127.0.0.1:$HOST_PORT" \
      AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="fake-qwen-local-token-$$" \
      AUTOPILOT_ENDPOINT_LLMGW_URL="http://127.0.0.1:$HOST_PORT" \
      ANTHROPIC_BASE_URL="http://127.0.0.1:$HOST_PORT" \
      ANTHROPIC_AUTH_TOKEN="fake-xlane-$ep-token-$$" \
      AUTOPILOT_LANE="$lane" \
      BWRAP_LOG="$BWLOG" \
      PATH="$XLANE_STUB:$STUBBIN:$PATH" \
      "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --model "$model" --endpoint "$ep" \
      --pin-reason "test fixture" --prompt-file "$PROMPT" --context-window off \
      --branch "feat/sealed-xlane-$tag" --worktree-parent "$WTPARENT" \
      --keep-worktree --retain-owner lsealed-test \
      --retain-reason test-reads-worktree --retain-until "$KEEP_UNTIL" \
      >"$TEST_WORK/xlane-$tag.out" 2>"$TEST_WORK/xlane-$tag.err") || XLANE_RC=$?
}

xlane_case() { # <tag> <endpoint> <model> <lane> — dispatch + exit 0/committed/sealed + the header
  local tag="$1" ep="$2" lane="$4"
  run_sealed_xlane "$@"
  assert_eq "$XLANE_RC" "0" "x-lane $ep dispatch exits 0 (stderr $(tail -c 300 "$TEST_WORK/xlane-$tag.err" 2>/dev/null))"
  result_json "$TEST_WORK/xlane-$tag.out" > "$TEST_WORK/xlane-$tag.json"
  assert_eq "$(jget "$TEST_WORK/xlane-$tag.json" status)" "committed" "x-lane $ep dispatch commits (stderr $(tail -c 300 "$TEST_WORK/xlane-$tag.err" 2>/dev/null))"
  assert_eq "$(jget "$TEST_WORK/xlane-$tag.json" sandbox.mode)" "bwrap" "x-lane $ep dispatch runs the sealed sandbox"
  assert_contains "$(cat "$UP_LOG" 2>/dev/null)" "\"lane\":\"$lane\"" "x-lane $ep: the fake endpoint received x-lane: $lane"
  assert_contains "$(cat "$(jget "$TEST_WORK/xlane-$tag.json" worktree)/xlane-probe.txt" 2>/dev/null)" "CUSTOM_HEADERS=x-lane: $lane" "x-lane $ep: the child env carried x-lane: $lane"
}

# qwen_local: lane value from AUTOPILOT_LANE (the registry carries no headers.x-lane).
xlane_case qwen qwen_local qwen-local cc-shim-lane
# llmgw: same fallback — the gpu-eval exam lane is set by engine-qualify, not here.
xlane_case llmgw llmgw glimmer-1.5 cc-lane-overridden

# ── background mode (--ledger/--run-id/--stage): the detached child seals too ─
# The child sources its functions from the state file, so the seal's endpoint
# registry lookups must resolve through SELF_DIR, not BASH_SOURCE (the old code
# read the state dir and the seal died with "does not declare no_token").
BG_LEDGER="$TEST_WORK/bg-ledger.jsonl"
BG_RUN="bg-seal-$$"
(cd "$SBX" && env \
    AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1 \
    AUTOPILOT_ENDPOINT_GLM_LOCAL_URL="http://127.0.0.1:$HOST_PORT" \
    ANTHROPIC_BASE_URL="http://127.0.0.1:$HOST_PORT" \
    ANTHROPIC_AUTH_TOKEN="fake-bg-token-$$" \
    PATH="$SEALED_STUB:$STUBBIN:$PATH" \
    "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --model GLM-5.3-Flash --endpoint glm_local \
    --pin-reason "test fixture" --prompt-file "$PROMPT" --context-window off --branch "feat/sealed-bg" \
    --worktree-parent "$WTPARENT" \
    --ledger "$BG_LEDGER" --run-id "$BG_RUN" --stage implement \
    >"$TEST_WORK/sealed-bg.out" 2>"$TEST_WORK/sealed-bg.err") || true
BG_JSON="$TEST_WORK/sealed-bg.json"
result_json "$TEST_WORK/sealed-bg.out" > "$BG_JSON"
assert_eq "$(jget "$BG_JSON" status)" "committed" "background dispatch commits through the detached child (stderr $(tail -c 300 "$TEST_WORK/sealed-bg.err" 2>/dev/null))"
assert_eq "$(jget "$BG_JSON" sandbox.mode)" "bwrap" "background dispatch runs the sealed sandbox"
assert_file_exists "$BG_LEDGER.results/$BG_RUN.implement.result.json"

# ── one upstream outage after a committed retry: the daily default keeps it ───
# The host upstream breaks the FIRST proxied request (socket destroyed) and
# serves the retry; the key proxy writes its env-fail marker, and the closeout
# must NOT overwrite the committed result on the daily default — only the
# explicitly requested exam root keeps that rule (Fleet-Task 01MAEA6AGY).
RETRY_STUB="$TEST_WORK/retry-bin"
mkdir -p "$RETRY_STUB"
# The probe script is generated INSIDE the sandbox's own /tmp: $TEST_WORK is not
# mounted into the seal, so a host-path helper would be unreadable there. The
# stub prints the attempts into answer.txt so the worktree still records them.
cat > "$RETRY_STUB/claude" <<'EOS'
#!/usr/bin/env bash
cat >/dev/null
mkdir -p /tmp/bridge-probe
cat > /tmp/bridge-probe/bridge-probe.js <<'JS'
const http = require('http');
const fs = require('fs');
const base = new URL(process.argv[2]);
const out = process.argv[3];
const attempts = [];
function once(cb) {
  const body = JSON.stringify({ probe: 1 });
  const rq = http.request({
    hostname: base.hostname, port: base.port || 80, path: '/v1/messages', method: 'POST',
    headers: {
      'content-type': 'application/json', 'x-api-key': process.env.ANTHROPIC_AUTH_TOKEN || 'k',
      'content-length': Buffer.byteLength(body), 'x-flaky': '1',
    },
  }, (rs) => { rs.resume(); rs.on('end', () => cb(rs.statusCode)); });
  rq.on('error', (e) => cb(`err:${e.code || e.message}`));
  rq.end(body);
}
let n = 0;
(function go() {
  n += 1;
  once((st) => {
    attempts.push(String(st));
    if (st === 200 || n >= 3) {
      fs.writeFileSync(out, attempts.join(','));
      process.exit(st === 200 ? 0 : 3);
    }
    go();
  });
})();
JS
if node /tmp/bridge-probe/bridge-probe.js "${ANTHROPIC_BASE_URL:-}" /tmp/bridge-probe/attempts.txt 2>&1; then
  printf 'attempts=%s\n' "$(cat /tmp/bridge-probe/attempts.txt)" > answer.txt
  printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
else
  printf '%s' '{"type":"result","is_error":true,"result":"bridge probe failed"}'
fi
EOS
chmod +x "$RETRY_STUB/claude"
run_retry_case() { # <tag> <extra args...>
  local tag="$1"; shift
  (cd "$SBX" && env \
      AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1 \
      AUTOPILOT_ENDPOINT_GLM_LOCAL_URL="http://127.0.0.1:$HOST_PORT" \
      ANTHROPIC_BASE_URL="http://127.0.0.1:$HOST_PORT" \
      ANTHROPIC_AUTH_TOKEN="fake-retry-$tag-token-$$" \
      PATH="$RETRY_STUB:$STUBBIN:$PATH" \
      "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner local --model GLM-5.3-Flash --endpoint glm_local \
      --pin-reason "test fixture" --prompt-file "$PROMPT" --context-window off --branch "feat/sealed-retry-$tag" \
      --worktree-parent "$WTPARENT" --keep-worktree --retain-owner lsealed-test \
      --retain-reason test-reads-worktree --retain-until "$KEEP_UNTIL" \
      "$@" >"$TEST_WORK/sealed-retry-$tag.out" 2>"$TEST_WORK/sealed-retry-$tag.err") || true
  result_json "$TEST_WORK/sealed-retry-$tag.out"
}
RETRY_JSON="$(run_retry_case default)"
RETRY_WT="$(node -e 'try{const o=JSON.parse(process.argv[1]);process.stdout.write(o.worktree||"")}catch{}' "$RETRY_JSON")"
assert_contains "$(cat "$RETRY_WT/answer.txt" 2>/dev/null)" "attempts=502,200" "the worker really saw one upstream outage and a successful retry"
assert_eq "$(printf '%s' "$RETRY_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{try{const o=JSON.parse(s);process.stdout.write(o.status||"")}catch{process.stdout.write("parse")}})')" \
  "committed" "daily default keeps the committed result after one seal-proxy hiccup (stderr $(tail -c 300 "$TEST_WORK/sealed-retry-default.err" 2>/dev/null))"
# The fake upstream breaks only the FIRST x-flaky request and the default case
# already consumed that outage — reset the counter so the exam case really sees
# one outage followed by a successful retry.
node -e 'require("http").get({host:"127.0.0.1",port:process.argv[1],path:"/__test-reset-flaky"},(r)=>{r.resume();r.on("end",()=>process.exit(0));}).on("error",(e)=>{console.error(e.message);process.exit(1);})' "$HOST_PORT"
RETRY_EXAM_JSON="$(run_retry_case exam --sandbox-root exam)"
assert_contains "$(printf '%s' "$RETRY_EXAM_JSON")" "exam_sandbox_unavailable" "explicit --sandbox-root exam keeps the infrastructure-failure override"
assert_eq "$(printf '%s' "$RETRY_EXAM_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{try{const o=JSON.parse(s);process.stdout.write(o.status||"")}catch{process.stdout.write("parse")}})')" \
  "engine_unavailable" "explicit exam classifies the same run engine_unavailable"

# ── toolchains really work inside the seal: cargo build, npm run, cc ──────────
TOOL_STUB="$TEST_WORK/tool-bin"
mkdir -p "$TOOL_STUB"
cat > "$TOOL_STUB/claude" <<'EOS'
#!/usr/bin/env bash
cat >/dev/null
{
  echo "=== cargo ==="
  mkdir -p hello-cargo/src
  printf '[package]\nname = "hello-cargo"\nversion = "0.1.0"\nedition = "2021"\n' > hello-cargo/Cargo.toml
  printf 'fn main() { println!("cargo-hello"); }\n' > hello-cargo/src/main.rs
  ( cd hello-cargo && CARGO_NET_OFFLINE=true cargo run --offline --target-dir /tmp/cargo-target 2>&1 | tail -2 )
  rm -rf hello-cargo /tmp/cargo-target
  echo "=== npm ==="
  mkdir -p npm-proj && cd npm-proj
  printf '%s' '{"name":"npmp","version":"1.0.0","private":true,"scripts":{"p":"echo npm-run-ok"}}' > package.json
  npm run p 2>&1 | tail -2
  cd ..
  echo "=== cc ==="
  printf '#include <stdio.h>\nint main(void){puts("cc-hello");return 0;}\n' > hello.c
  cc hello.c -o hello && ./hello
} > toolprobe.txt 2>&1
echo edited > answer.txt
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
EOS
chmod +x "$TOOL_STUB/claude"
# The test HOME is fake (no toolchain in it): point CARGO_HOME/RUSTUP_HOME at the
# real home from the shared test lib. Only these two paths travel into the
# dispatch — never login files. No host toolchain → named skip, never a red.
TOOL_CARGO_ENV=()
HAS_HOST_CARGO=0
if [ -x "${AUTOPILOT_TEST_REAL_HOME:-}/.cargo/bin/cargo" ] && [ -d "${AUTOPILOT_TEST_REAL_HOME:-}/.rustup" ]; then
  HAS_HOST_CARGO=1
  TOOL_CARGO_ENV=(CARGO_HOME="$AUTOPILOT_TEST_REAL_HOME/.cargo" RUSTUP_HOME="$AUTOPILOT_TEST_REAL_HOME/.rustup")
else
  skip_case "sealed toolchain dispatch: no rust toolchain under AUTOPILOT_TEST_REAL_HOME (${AUTOPILOT_TEST_REAL_HOME:-}), cargo probe not exercised"
fi
: > "$BWLOG"
(cd "$SBX" && env \
    AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1 \
    AUTOPILOT_ENDPOINT_GLM_LOCAL_URL="http://127.0.0.1:$HOST_PORT" \
    ANTHROPIC_BASE_URL="http://127.0.0.1:$HOST_PORT" \
    ANTHROPIC_AUTH_TOKEN="fake-tool-token-$$" \
    BWRAP_LOG="$BWLOG" \
    ${TOOL_CARGO_ENV[@]+"${TOOL_CARGO_ENV[@]}"} \
    PATH="$TOOL_STUB:$STUBBIN:$PATH" \
    "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner local --model GLM-5.3-Flash --endpoint glm_local \
    --pin-reason "test fixture" --prompt-file "$PROMPT" --context-window off --branch "feat/sealed-toolchain" \
    --worktree-parent "$WTPARENT" --keep-worktree --retain-owner lsealed-test \
    --retain-reason test-reads-worktree --retain-until "$KEEP_UNTIL" \
    >"$TEST_WORK/sealed-tool.out" 2>"$TEST_WORK/sealed-tool.err") || true
TOOL_JSON="$TEST_WORK/sealed-tool.json"
result_json "$TEST_WORK/sealed-tool.out" > "$TOOL_JSON"
TOOL_WT="$(node -e 'try{const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").filter(Boolean).pop());process.stdout.write(o.worktree||"")}catch{}' "$TOOL_JSON")"
TOOL_PROBE="$(cat "$TOOL_WT/toolprobe.txt" 2>/dev/null)"
assert_eq "$(jget "$TOOL_JSON" status)" "committed" "toolchain dispatch commits (stderr $(tail -c 300 "$TEST_WORK/sealed-tool.err" 2>/dev/null))"
if [ "$HAS_HOST_CARGO" -eq 1 ]; then
  assert_contains "$TOOL_PROBE" "cargo-hello" "cargo builds and runs offline inside the seal"
else
  skip_case "sealed toolchain cargo probe: no host rust toolchain under AUTOPILOT_TEST_REAL_HOME"
fi
assert_contains "$TOOL_PROBE" "npm-run-ok" "npm run works inside the seal"
assert_contains "$TOOL_PROBE" "cc-hello" "cc (through the alternatives symlink) compiles and runs inside the seal"

kill "$UP_PID" 2>/dev/null || true
wait "$UP_PID" 2>/dev/null || true
finalize_test
