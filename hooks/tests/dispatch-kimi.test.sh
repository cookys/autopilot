# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
# isolation-exempt: 會起派工沙箱，隔離裡開不了第二層 bwrap
#!/usr/bin/env bash
export AUTOPILOT_KIMI_LOCAL_ALLOW=1  # Test-only: this suite uses fake Kimi binaries.
export AUTOPILOT_TEST_CN_GATE_OFF=1  # cn-model gate: sentinel dispatch tests carry no Size/Role/Scope
# dispatch-hetero --runner kimi integration test (v2.36.x, kimi-implementer-rail).
#
# The kimi rail is grok/opencode-shaped (EDIT-ONLY directive prepended,
# wrapper commits, verdict from git artifacts) EXCEPT for prompt transport: kimi 0.41.0
# takes the prompt ONLY as one -p argv string (no --prompt-file, no STDIN — Stage-0 spike
# 2026-09-11, docs/plans/_archive/2026/09/2026-09-11-kimi-implementer-rail.md §0), so a pre-spend argv-byte
# gate sends oversized prompts through temporary part files. `-p` cannot combine with --auto/-y — no such flags are
# passed. Only the binary is stubbed; the real dispatch-hetero.sh runs.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
# A host (or sandbox) that forbids non-privileged user namespaces makes the bwrap probe of the
# non-Claude home deny sandbox (scripts/lib/nonclaude-home-deny.sh) fail, and every non-claude
# rail — kimi included — would die_precondition before the fake binary is ever spawned. The
# documented override keeps this suite about the kimi rail; the deny gate has its own suites
# (nonclaude-home-deny*.test.sh). Probe first, exactly like dispatch-hetero-grok-identity.
if ! bwrap --ro-bind / / --dev /dev --proc /proc true >/dev/null 2>&1; then
  export AUTOPILOT_NONCLAUDE_HOME_DENY=0
fi
# The dispatch's private dirs (runs/manifests, worker scratch) go through
# scripts/lib/runtime-paths.js, which refuses any chain below a parent not owned by this user
# or root. Some sandboxes make the whole ambient TMPDIR chain unusable (manifest never written,
# scratch missing); pick the first candidate the check accepts, same as
# dispatch-hetero-local-busy-minimax.test.sh, so the suite runs in both places.
REAL_NODE_PROBE="$(command -v node)"
kimi_private_ok() { # $1 = candidate base dir
  "$REAL_NODE_PROBE" -e '
    const rp = require(process.argv[1]);
    const env = Object.assign({}, process.env, { AUTOPILOT_DISPATCH_RUNS_DIR: process.argv[2] });
    const r = rp.evaluateRunsDir(env);
    process.exit(r.decision === "refuse" ? 1 : 0);
  ' "$REPO_ROOT/scripts/lib/runtime-paths.js" "$1" 2>/dev/null
}
KIMI_PRIVATE_BASE=""
for _cand in "${TMPDIR:-/tmp}" /dev/shm "$HOME"; do
  [ -n "$_cand" ] && [ -d "$_cand" ] && [ -w "$_cand" ] || continue
  if kimi_private_ok "$_cand/kimi-runs-probe"; then KIMI_PRIVATE_BASE="$_cand"; break; fi
done
if [ -z "$KIMI_PRIVATE_BASE" ]; then
  echo "FAIL [dispatch-kimi] no usable private-dir base (runs/manifests) found" >&2
  exit 1
fi
unset _cand
KIMI_PRIVATE_RUNS="$(mktemp -d "$KIMI_PRIVATE_BASE/kimi-runs-XXXXXX")" \
  || { echo "FAIL [dispatch-kimi] cannot create the runs base under $KIMI_PRIVATE_BASE" >&2; exit 1; }
TMPDIR="$(mktemp -d "$KIMI_PRIVATE_BASE/kimi-tmp-XXXXXX")" \
  || { echo "FAIL [dispatch-kimi] cannot create the scratch TMPDIR under $KIMI_PRIVATE_BASE" >&2; exit 1; }
export TMPDIR
# Chain lib.sh's EXIT trap: the runs base and the scratch TMPDIR may live outside TEST_TMP
# (e.g. /dev/shm when the ambient chain is refused here); clean both up, then hand back to
# the standard TEST_TMP cleanup.
cleanup_kimi_private() {
  if [ "$BASHPID" = "$__TEST_TOP_BASHPID" ]; then
    rm -rf "$KIMI_PRIVATE_RUNS" 2>/dev/null || true
    case "${TMPDIR:-}" in "$KIMI_PRIVATE_BASE"/kimi-tmp-*) rm -rf "$TMPDIR" 2>/dev/null || true ;; esac
  fi
  cleanup_test_tmp
}
trap cleanup_kimi_private EXIT
SBX="$TEST_TMP/repo"
mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
PROMPT="$TEST_TMP/prompt.txt"
printf 'update repo file\n' > "$PROMPT"
RUNS_DIR="$KIMI_PRIVATE_RUNS"
mkdir -p "$RUNS_DIR"
export AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS_DIR"
# Read-only /tmp hosts (and `env -u TMPDIR`): the rail's ticket-lock default lives under /tmp;
# pin it to the per-test sandbox like the other dispatch suites (kimi-nobroker-msg et al.).
export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/.t/locks"
mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"
chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
export DISPATCH_QUIET=1
ARGV_LOG="$TEST_TMP/argv.log"

# The final envelope's bytes are NOT a stable wire format: the success path re-emits the
# envelope through JSON.stringify (compact, no space after ':'), while the precondition
# path printf's the spaced layout — the same instability the manifest reads below already
# document. Extract the envelope line and read its fields as JSON, so the assertions keep
# their exactness without depending on spacing.
envelope_of() { printf '%s\n' "$1" | grep '^{' | tail -1; }
json_field() { # $1=envelope JSON, $2=key → string value; "" when missing or unparseable
  printf '%s' "${1:-}" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{let v="";try{const o=JSON.parse(s);v=o[process.argv[1]];v=(v===null||v===undefined)?"":(typeof v==="object"?JSON.stringify(v):String(v))}catch(_){}process.stdout.write(v)})' "$2"
}
envelope_field_of() { json_field "$(envelope_of "$1")" "$2"; }

# Stub kimi: records argv (the -p value included, since kimi takes it as one argv string),
# honors process cwd (no --dir/--cwd flag on this rail), writes a file (committed path).
mkdir -p "$TEST_TMP/bin"
export PATH="$TEST_TMP/bin:$PATH"
STUB_OK="$TEST_TMP/bin/kimi"
cat > "$STUB_OK" <<__EOF1
#!/usr/bin/env bash
printf '%s\n' "\$*" > "$ARGV_LOG"
python3 - "$ARGV_LOG" "$TEST_TMP" "\$@" <<'PYFAKE'
import pathlib, re, sys
args = sys.argv[3:]
prompt = args[args.index('-p') + 1]
paths = re.findall(r'(/[^ ,]+/autopilot-hetero-prompt\.part-\d+)', prompt)
if paths:
    pathlib.Path(sys.argv[2], 'parts-dir').write_text(str(pathlib.Path(paths[0]).parent))
    pathlib.Path(sys.argv[2], 'reassembled').write_bytes(b''.join(pathlib.Path(p).read_bytes() for p in paths))
PYFAKE
# The rail runs kimi in a scrubbed env, so the failure switch is a file, not an env var.
[ ! -e "$TEST_TMP/kimi-fail-flag" ] || exit 1
echo kimi-edited > ki_out.txt
printf 'done\n'
__EOF1
chmod +x "$STUB_OK"

# Stub kimi: no edit, exit 0 (no_op).
STUB_NOOP="$TEST_TMP/kimi-noop"
cat > "$STUB_NOOP" <<'__EOF2'
#!/usr/bin/env bash
printf 'nothing to do\n'
__EOF2
chmod +x "$STUB_NOOP"

# Stub kimi: exits non-zero.
STUB_FAIL="$TEST_TMP/kimi-fail"
cat > "$STUB_FAIL" <<'__EOF3'
#!/usr/bin/env bash
echo "provider error" >&2
exit 1
__EOF3
chmod +x "$STUB_FAIL"

# 1) committed path
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner kimi --model kimi-code/k3 --branch feat/kimi-ok --prompt-file "$PROMPT" --kimi-bin "$STUB_OK" --context-window off 2>&1)"
RC=$?
assert_eq "0" "$RC" "kimi committed path exit 0"
OUT_JSON="$(envelope_of "$OUT")"
assert_eq "committed" "$(json_field "$OUT_JSON" status)" "kimi committed status"
assert_eq "kimi" "$(json_field "$OUT_JSON" runner)" "kimi runner in final JSON"
assert_eq "kimi-code/k3" "$(json_field "$OUT_JSON" model)" "model id passed through verbatim"
assert_eq "1" "$(json_field "$OUT_JSON" files_changed)" "one file committed by the wrapper"
assert_eq "number" "$(printf '%s' "$OUT_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{let t="";try{t=typeof JSON.parse(s).files_changed}catch{}process.stdout.write(t)})')" "files_changed is a JSON number"
# argv contract: -m <model> -p <combined-prompt-string> --output-format text
ARGV="$(cat "$ARGV_LOG")"
assert_contains "$ARGV" '-m kimi-code/k3' "argv carries -m <model>"
assert_contains "$ARGV" '--output-format text' "argv carries --output-format text"
assert_not_contains "$ARGV" '--auto' "argv never carries --auto (cannot combine with -p)"
assert_not_contains "$ARGV" ' -y ' "argv never carries -y (cannot combine with -p)"
# prompt travels as ONE argv string with the EDIT-ONLY directive prepended, task text intact
assert_contains "$ARGV" 'HARNESS DIRECTIVE' "argv -p string carries the EDIT-ONLY directive"
assert_contains "$ARGV" 'Do NOT
git commit' "directive forbids committing"
assert_contains "$ARGV" 'update repo file' "argv -p string carries the task text"
# the commit landed on the branch, HEAD of the caller repo untouched
assert_eq "base" "$(git -C "$SBX" log -1 --format=%s)" "caller HEAD untouched"
assert_eq "kimi-edited" "$(git -C "$SBX" show feat/kimi-ok:ki_out.txt)" "edited file is on the dispatch branch"
RUN_ID="$(json_field "$OUT_JSON" run_id)"
assert_file_exists "$RUNS_DIR/$RUN_ID.manifest.json" "kimi run manifest written"
# The manifest bytes are NOT a stable wire format: write_manifest printf's one layout, but any
# extra-field write (engine_preflight, model_substituted, boundary/verify_tail — cd2915b9f9 made
# the last one fire on EVERY run carrying tip_verify) rewrites the file through JSON.stringify,
# which is compact ("runner":"kimi"). Read the fields as JSON, not as printf spacing.
KIMI_MF="$(cat "$RUNS_DIR/$RUN_ID.manifest.json")"
assert_eq "kimi" "$(printf '%s' "$KIMI_MF" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>process.stdout.write(JSON.parse(s).runner??""))')" "manifest runner provenance"
assert_eq "plain" "$(printf '%s' "$KIMI_MF" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>process.stdout.write(JSON.parse(s).log_format??""))')" "manifest log_format plain (kimi stream-json has no usage today)"

# 2) no_op path
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner kimi --model kimi-code/k3 --branch feat/kimi-noop --prompt-file "$PROMPT" --kimi-bin "$STUB_NOOP" --context-window off 2>&1)"
assert_eq "no_op" "$(envelope_field_of "$OUT" status)" "no edit → no_op"
assert_eq "kimi" "$(envelope_field_of "$OUT" runner)" "no_op keeps runner provenance"

# 3) failure path
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner kimi --model kimi-code/k3 --branch feat/kimi-fail --prompt-file "$PROMPT" --kimi-bin "$STUB_FAIL" --context-window off 2>&1)"
RC=$?
# Capture RC right after the call: the old `[ "$RC" -ne 0 ] && ... || fail` idiom could read a
# stale RC when an earlier assertion's failure branch left $RC holding a previous value.
if [ "$RC" -ne 0 ]; then assert_eq ok ok "failure path exits nonzero"; else fail "failure path exited 0"; fi
# same classification every rail gives a nonzero exit with no commit: question_suspected
assert_eq "question_suspected" "$(envelope_field_of "$OUT" status)" "nonzero exit + no edit → question_suspected (worktree kept)"
assert_neq "committed" "$(envelope_field_of "$OUT" status)" "failure path is not committed"

# 4) Large payload is carried in ordered part files, then removed on either exit.
BIG_PROMPT="$TEST_TMP/kimi-big-prompt.txt"
python3 - "$BIG_PROMPT" <<'PYBIG'
import pathlib, sys
pathlib.Path(sys.argv[1]).write_bytes((b'UNIQUE-PROMPT-CONTENT-' * 10000)[:200000])
PYBIG
for outcome in success failure; do
  rm -f "$ARGV_LOG" "$TEST_TMP/parts-dir" "$TEST_TMP/reassembled"
  rm -f "$TEST_TMP/kimi-fail-flag"; [ "$outcome" = success ] || : > "$TEST_TMP/kimi-fail-flag"
  OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner kimi --model kimi-code/k3 --branch "feat/kimi-big-$outcome" --prompt-file "$BIG_PROMPT" --kimi-bin "$STUB_OK" --context-window off 2>&1)"
  RC=$?
  if [ "$outcome" = success ]; then
    assert_eq "$RC" 0 'large prompt accepted'
    assert_eq "committed" "$(envelope_field_of "$OUT" status)" 'large prompt committed'
  else
    [ "$RC" -ne 0 ] && assert_eq ok ok 'fake failure exits nonzero' || fail 'fake failure exited 0'
  fi
  assert_file_exists "$ARGV_LOG" "$outcome: fake ran"
  assert_file_exists "$TEST_TMP/parts-dir" "$outcome: pointer names parts"
  if [ -f "$ARGV_LOG" ]; then
    assert_not_contains "$(cat "$ARGV_LOG")" 'UNIQUE-PROMPT-CONTENT' "$outcome: argv excludes prompt"
    [ "$(wc -c < "$ARGV_LOG")" -lt 4096 ] && assert_eq ok ok "$outcome: argv is short" || fail "$outcome: argv too long"
  fi
  if [ -f "$TEST_TMP/reassembled" ]; then
    python3 - "$TEST_TMP/reassembled" "$BIG_PROMPT" <<'PYCHECK'
import pathlib, sys
combined, original = (pathlib.Path(p).read_bytes() for p in sys.argv[1:])
assert combined.startswith(b'=== HARNESS DIRECTIVE') and combined.count(original) == 1
PYCHECK
    assert_eq "$?" 0 "$outcome: parts reproduce prompt bytes in order"
  else
    fail "$outcome: no reassembled prompt"
  fi
  if [ -f "$TEST_TMP/parts-dir" ]; then
    [ ! -e "$(cat "$TEST_TMP/parts-dir")" ] && assert_eq ok ok "$outcome: parts directory removed" || fail "$outcome: parts directory remains"
  fi
done

# 4b) effort reaches kimi as KIMI_MODEL_THINKING_EFFORT (the CLI has no effort flag; without
# the variable it runs config.toml's default_effort, so a "high" seat silently ran "max").
ENV_LOG="$TEST_TMP/kimi-env.log"
STUB_ENV="$TEST_TMP/kimi-env"
cat > "$STUB_ENV" <<__EOFE
#!/usr/bin/env bash
printf '%s\n' "\$*" > "$ARGV_LOG"
if [ "\${KIMI_MODEL_THINKING_EFFORT+set}" = set ]; then printf 'SET:%s\n' "\$KIMI_MODEL_THINKING_EFFORT" > "$ENV_LOG"; else printf 'UNSET\n' > "$ENV_LOG"; fi
echo kimi-edited > ki_out.txt
__EOFE
chmod +x "$STUB_ENV"
for e in low high max; do
  rm -f "$ENV_LOG"
  OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner kimi --model kimi-code/k3 --effort "$e" --branch "feat/kimi-eff-$e" --prompt-file "$PROMPT" --kimi-bin "$STUB_ENV" --context-window off 2>&1)"
  assert_eq "SET:$e" "$(cat "$ENV_LOG" 2>/dev/null)" "kimi --effort $e reaches the CLI as KIMI_MODEL_THINKING_EFFORT=$e"
  assert_not_contains "$(cat "$ARGV_LOG")" "--effort" "kimi effort travels in the env, not argv"
done
rm -f "$ENV_LOG"
OUT="$(cd "$SBX" && KIMI_MODEL_THINKING_EFFORT=max "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner kimi --model kimi-code/k3 --effort default --branch feat/kimi-eff-default --prompt-file "$PROMPT" --kimi-bin "$STUB_ENV" --context-window off 2>&1)"
assert_eq "UNSET" "$(cat "$ENV_LOG" 2>/dev/null)" "kimi --effort default sends no effort variable (an ambient one is scrubbed)"
rm -f "$ENV_LOG"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner kimi --model kimi-code/k3 --branch feat/kimi-eff-unset --prompt-file "$PROMPT" --kimi-bin "$STUB_ENV" --context-window off 2>&1)"
assert_eq "UNSET" "$(cat "$ENV_LOG" 2>/dev/null)" "kimi without an explicit --effort sends no effort variable (the xhigh script default is not a seat decision)"
for e in medium xhigh; do
  rm -f "$ENV_LOG"
  OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner kimi --model kimi-code/k3 --effort "$e" --branch "feat/kimi-eff-bad-$e" --prompt-file "$PROMPT" --kimi-bin "$STUB_ENV" --context-window off 2>&1)"
  RC=$?
  assert_eq "2" "$RC" "kimi --effort $e fails closed (kimi supports low|high|max only)"
  assert_contains "$OUT" '"status": "precondition_failed"' "kimi --effort $e reports precondition_failed"
  assert_contains "$OUT" 'low|high|max' "kimi --effort $e refusal names the accepted values"
  assert_file_absent "$ENV_LOG" "kimi --effort $e: the CLI was never spawned"
done

# 5) preconditions: missing binary; auto never selects kimi; --model required; runner enum names kimi
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner kimi --model kimi-code/x --branch feat/kimi-nobin --prompt-file "$PROMPT" --kimi-bin "$TEST_TMP/does-not-exist" --context-window off 2>&1)"
assert_contains "$OUT" '"status": "precondition_failed"' "missing kimi binary fails closed"
assert_contains "$OUT" 'kimi binary not found' "missing binary names the fix"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner auto --model kimi-code/k3 --branch feat/kimi-auto --prompt-file "$PROMPT" --agy-bin "$TEST_TMP/does-not-exist" --context-window off 2>&1)"
assert_not_contains "$OUT" '"runner": "kimi"' "auto never routes a provider/alias id to kimi"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner bogus --model x --branch feat/kimi-enum --prompt-file "$PROMPT" 2>&1)"
assert_contains "$OUT" 'opencode|kimi' "runner enum error names kimi"

finalize_test
