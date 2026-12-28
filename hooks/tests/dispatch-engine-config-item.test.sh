#!/usr/bin/env bash
# engine_config_key -> engine_config_item rename, manifest engine fields, and the
# local_ctx_over no-cloud-fallback exit code. Stub node (local-impl-slot only),
# stub codex worker, stub fleet only. No live CLI, no HTTP endpoint.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
export AUTOPILOT_STRIKE_WRITER=off AUTOPILOT_DISPATCH_USAGE=off AUTOPILOT_CODEFORGE_COLLECT=off
export AUTOPILOT_GROK_PROBE=off AUTOPILOT_ENDPOINT_PREPROBE=off DISPATCH_DETACH=0 AUTOPILOT_NONCLAUDE_HOME_DENY=0
export AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1
export HOME="$TEST_TMP/home"; mkdir -p "$HOME"
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"; mkdir -p "$AUTOPILOT_SESSION_MODE_DIR"
export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/ticket-locks"; mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"; chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
export ENGINE_CAPABILITY_DIR="$TEST_TMP/capabilities"; mkdir -p "$ENGINE_CAPABILITY_DIR"

TEST_NAME="dispatch-engine-config-item"
SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
SBX="$TEST_TMP/repo"; mkdir -p "$SBX" "$TEST_TMP/bin"
git -C "$SBX" init -q -b develop
git -C "$SBX" config user.email t@t; git -C "$SBX" config user.name t
git -C "$SBX" commit -q --allow-empty -m base

FLEET_STUB="$TEST_TMP/fleet-stub"
printf '#!/usr/bin/env bash\nif [ "${1:-}" = "whoami" ]; then printf %%s\\n %s; exit 0; fi\nprintf %%s\\n %s\nexit 0\n' \
  "'{\"address\":\"testns/build/lane--claude\",\"courier\":\"build\"}'" "'{\"status\":\"open\"}'" > "$FLEET_STUB"
chmod +x "$FLEET_STUB"
export FLEET_BIN="$FLEET_STUB" AUTOPILOT_FLEET_BIN="$FLEET_STUB"

# Codex stub: answers --help/--version probes, then commits a fixture file.
cat > "$TEST_TMP/bin/codex" <<'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = exec ] && [ "${2:-}" = --help ]; then echo '--dangerously-bypass-hook-trust'; exit 0; fi
if [ "${1:-}" = --version ]; then echo 'codex-cli 0.146.0 (test stub)'; exit 0; fi
printf 'codex fixture\n' >> impl-fixture.txt
git add impl-fixture.txt
git -c user.email=t@t -c user.name=t commit -m 'test: engine-config-item stub' >/dev/null
printf '%s\n' '{"type":"result","is_error":false,"result":"ok"}'
EOF
chmod +x "$TEST_TMP/bin/codex"

# Node stub: only local-impl-slot.js is answered from $ECI_SLOT_RESULT; every
# other node call goes to the real node.
REAL_NODE="$(command -v node)"
cat > "$TEST_TMP/bin/node" <<'EOF'
#!/usr/bin/env bash
# Slot probe: env-driven result (default: local slots full). The default lives in
# a variable: nested braces inside ${var:-{...}} would close the expansion early.
_eci_slot_default='{"choose":false,"reason":"no_free_slot","detail":"endpoint_not_ready","local_lease":{"status":null},"local_slots":{"free":0}}'
if [[ "${1:-}" == *"local-impl-slot.js"* ]]; then
  printf '%s\n' "${ECI_SLOT_RESULT:-$_eci_slot_default}"
  exit 0
fi
exec "$ECI_REAL_NODE" "$@"
EOF
chmod +x "$TEST_TMP/bin/node"
export ECI_REAL_NODE="$REAL_NODE"

PROMPT="$TEST_TMP/prompt.txt"
printf 'Fleet-Task: 01M9JF50W3QDSR0S8R7F1K98EV\nSize: S\nedit impl-fixture.txt\n' > "$PROMPT"

json_get() {
  node -e '
    const lines = String(process.argv[1] || "").split(/\r?\n/).reverse();
    const raw = lines.find((l) => l.trim().startsWith("{"));
    if (!raw) { process.stdout.write("<no-json>"); process.exit(0); }
    const o = JSON.parse(raw); const k = process.argv[2];
    if (!(k in o)) process.stdout.write("<absent>");
    else process.stdout.write(o[k] === null ? "<null>" : String(o[k]));
  ' "$1" "$2"
}
manifest_in() {
  node -e '
    const fs = require("fs"), path = require("path");
    const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const f = path.join(dir, e.name);
      return e.isDirectory() ? walk(f) : (e.name.endsWith(".manifest.json") ? [f] : []);
    });
    process.stdout.write(walk(process.argv[1])[0] || "");
  ' "$1"
}
mf_get() { node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const v=j[process.argv[2]];process.stdout.write(v===undefined?"<absent>":v===null?"<null>":String(v))' "$1" "$2"; }
run_dispatch() { # $1=runs-dir $2=err-file $3=branch-tag [env-assignments...] -- [script-args...]
  local runs="$1" errf="$2" tag="$3"; shift 3
  local -a envs=() args=()
  while [ $# -gt 0 ]; do
    if [ "$1" = "--" ]; then shift; args=("$@"); break; fi
    envs+=("$1"); shift
  done
  OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$runs" \
    "${envs[@]}" "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output \
    --context-window off --branch "feat/eci-$tag" --prompt-file "$PROMPT" "${args[@]}" </dev/null 2>"$errf")"
  EXIT=$?
}
check_manifest_matches_result() { # $1=runs-dir $2=label
  local mf; mf="$(manifest_in "$1")"
  assert_file_exists "$mf" "$2: manifest written"
  assert_eq "$(json_get "$OUT" engine_source)" "$(mf_get "$mf" engine_source)" "$2: manifest engine_source matches result"
  assert_eq "$(json_get "$OUT" engine_config_version)" "$(mf_get "$mf" engine_config_version)" "$2: manifest engine_config_version matches result"
  assert_eq "$(json_get "$OUT" engine_config_item)" "$(mf_get "$mf" engine_config_item)" "$2: manifest engine_config_item matches result"
}

# (1)+(2) auto local_ctx_over with cloud fallback allowed: slot names the engine
# config; result and manifest must carry engine_config_item (never the old name).
RUNS="$TEST_TMP/runs-auto"; mkdir -p "$RUNS"
export ECI_SLOT_RESULT='{"choose":false,"reason":"local_ctx_over","est_tokens":999999,"limit":100,"detail":"est_tokens=999999 limit=100","local_lease":{"status":null},"local_slots":{"free":0},"engine_source":"dispatch_defaults","engine_config_version":17,"engine_config_item":"engine_by_size.S"}'
run_dispatch "$RUNS" "$TEST_TMP/auto.err" auto -- --allow-cloud-fallback --codex-bin "$TEST_TMP/bin/codex"
unset ECI_SLOT_RESULT
assert_eq "0" "$EXIT" "auto: local_ctx_over with allowed cloud fallback exits 0"
assert_eq "dispatch_defaults" "$(json_get "$OUT" engine_source)" "auto: result engine_source from slot"
assert_eq "17" "$(json_get "$OUT" engine_config_version)" "auto: result engine_config_version from slot"
assert_eq "engine_by_size.S" "$(json_get "$OUT" engine_config_item)" "auto: result has engine_config_item"
assert_eq "<absent>" "$(json_get "$OUT" engine_config_key)" "auto: result has no engine_config_key"
assert_not_contains "$(printf '%s' "$OUT" | grep '^{' | tail -n 1)" 'engine_config_key' "auto: raw result JSON has no old field name"
check_manifest_matches_result "$RUNS" "auto"
assert_eq "dispatch_defaults" "$(mf_get "$(manifest_in "$RUNS")" engine_source)" "auto: manifest engine_source is slot value"
assert_eq "17" "$(mf_get "$(manifest_in "$RUNS")" engine_config_version)" "auto: manifest engine_config_version is slot value"
assert_eq "engine_by_size.S" "$(mf_get "$(manifest_in "$RUNS")" engine_config_item)" "auto: manifest engine_config_item is slot value"
assert_not_contains "$(cat "$(manifest_in "$RUNS")")" 'engine_config_key' "auto: raw manifest has no old field name"

# (3) explicit engine: manifest engine_source is explicit, matching the result.
RUNS="$TEST_TMP/runs-explicit"; mkdir -p "$RUNS"
run_dispatch "$RUNS" "$TEST_TMP/explicit.err" explicit -- --runner codex --pin-reason "test fixture" --codex-bin "$TEST_TMP/bin/codex"
assert_eq "0" "$EXIT" "explicit: dispatch exits 0"
assert_eq "explicit" "$(json_get "$OUT" engine_source)" "explicit: result engine_source is explicit"
assert_eq "explicit" "$(mf_get "$(manifest_in "$RUNS")" engine_source)" "explicit: manifest engine_source is explicit"
assert_eq "<absent>" "$(json_get "$OUT" engine_config_key)" "explicit: result has no engine_config_key"
check_manifest_matches_result "$RUNS" "explicit"

# (4) local_ctx_over, no engine named, cloud fallback NOT allowed: no dispatch,
# non-zero exit, and the over-limit reason (estimate + limit) is visible.
RUNS="$TEST_TMP/runs-over"; mkdir -p "$RUNS"
export ECI_SLOT_RESULT='{"choose":false,"reason":"local_ctx_over","est_tokens":999999,"limit":100,"detail":"est_tokens=999999 limit=100","local_lease":{"status":null},"local_slots":{"free":0},"engine_source":"dispatch_defaults","engine_config_version":17,"engine_config_item":"engine_by_size.S"}'
run_dispatch "$RUNS" "$TEST_TMP/over.err" over -- --codex-bin "$TEST_TMP/bin/codex"
unset ECI_SLOT_RESULT
assert_neq "0" "$EXIT" "over: local_ctx_over without cloud fallback exits non-zero"
assert_contains "$(cat "$TEST_TMP/over.err")$(printf '%s' "$OUT")" 'local_ctx_over' "over: no-dispatch reason names local_ctx_over"
assert_contains "$(cat "$TEST_TMP/over.err")$(printf '%s' "$OUT")" '999999' "over: reason carries the estimate"
assert_contains "$(cat "$TEST_TMP/over.err")$(printf '%s' "$OUT")" '100' "over: reason carries the limit"

finalize_test
