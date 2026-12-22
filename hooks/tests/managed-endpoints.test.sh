#!/usr/bin/env bash
# Tests for the authoritative managed endpoints reader in scripts/load-endpoints-env.sh and
# scripts/resolve-endpoint.sh. Fixtures only: fake URLs/tokens live under the test sandbox, and
# the managed root / required owner uid are injected through function parameters (never env).
. "$(dirname "$0")/lib.sh"

SH="$REPO_ROOT/scripts/load-endpoints-env.sh"
RESOLVE="$REPO_ROOT/scripts/resolve-endpoint.sh"
WORK="$TEST_TMP/managed-endpoints"
ACCOUNT="$(id -un)"
MYUID="$(id -u)"
REPO_HEAD_BEFORE="$(git -C "$REPO_ROOT" rev-parse HEAD)"
GW_PID=""; DIRECT_PID=""

cleanup() {
  [ "$BASHPID" = "${__TEST_TOP_BASHPID:-$BASHPID}" ] || return 0
  [ -n "$GW_PID" ] && kill "$GW_PID" 2>/dev/null || true
  [ -n "$DIRECT_PID" ] && kill "$DIRECT_PID" 2>/dev/null || true
  wait "$GW_PID" "$DIRECT_PID" 2>/dev/null || true
  chmod -R u+rwX "$WORK" 2>/dev/null || true
  rm -rf "$WORK"
  cleanup_test_tmp
}
trap cleanup EXIT

mkdir -p "$WORK/home/.autopilot"
printf '{}\n' > "$WORK/cfg.json"
BIN="$WORK/bin"; mkdir -p "$BIN"
ln -s "$(command -v node)" "$BIN/node"

# Tiny fake HTTP servers: each records every request in <label>.hits.
cat > "$WORK/srv.js" <<'JS'
const http = require('http');
const fs = require('fs');
const path = require('path');
const dir = process.argv[2];
const label = process.argv[3];
const srv = http.createServer((req, res) => {
  const f = path.join(dir, `${label}.hits`);
  let n = 0;
  try { n = Number(fs.readFileSync(f, 'utf8')) || 0; } catch (_e) {}
  fs.writeFileSync(f, String(n + 1));
  res.setHeader('content-type', 'application/json');
  res.end('{}');
});
srv.listen(0, '127.0.0.1', () => {
  fs.writeFileSync(path.join(dir, `${label}.port`), String(srv.address().port));
});
JS
node "$WORK/srv.js" "$WORK" gateway & GW_PID=$!
node "$WORK/srv.js" "$WORK" direct & DIRECT_PID=$!
for _i in $(seq 1 100); do
  [ -s "$WORK/gateway.port" ] && [ -s "$WORK/direct.port" ] && break
  sleep 0.05
done
GW_PORT="$(cat "$WORK/gateway.port")"
DIRECT_PORT="$(cat "$WORK/direct.port")"
FAKE_GW_URL="http://127.0.0.1:$GW_PORT/gateway"
FAKE_DIRECT_URL="http://127.0.0.1:$DIRECT_PORT/direct"
FAKE_GW_TOKEN="FAKE-MANAGED-TOKEN-9a71c3"
FAKE_LEGACY_TOKEN="FAKE-LEGACY-TOKEN-4d2e88"
FAKE_ENV_TOKEN="FAKE-OVERRIDE-TOKEN-7b16ff"

make_fixture() { # <name> <managed-url> <managed-token> <legacy-url> <legacy-token>
  local name="$1"
  local d="$WORK/$name"
  rm -rf "$d"
  mkdir -p "$d/root/$ACCOUNT" "$d/home/.autopilot"
  printf 'AUTOPILOT_ENDPOINT_GLM_URL=%s\nAUTOPILOT_ENDPOINT_GLM_TOKEN=%s\nAUTOPILOT_ENDPOINT_GLM_MODEL=gw-model\nAUTOPILOT_ENDPOINT_GLM_TRANSPORT=tls\n' \
    "$2" "$3" > "$d/root/$ACCOUNT/endpoints.env"
  chmod 600 "$d/root/$ACCOUNT/endpoints.env"
  printf 'AUTOPILOT_ENDPOINT_GLM_URL=%s\nAUTOPILOT_ENDPOINT_GLM_TOKEN=%s\n' "$4" "$5" > "$d/legacy.env"
  chmod 600 "$d/legacy.env"
  printf '%s' "$d"
}
lock_fixture() { local d="$1"; chmod 555 "$d/root" "$d/root/$ACCOUNT"; }
unlock_fixture() { local d="$1"; chmod 755 "$d/root" "$d/root/$ACCOUNT"; }

load_sh() { # <script> <root> <uid> <envfile> [env assignments...]
  local script="$1" root="$2" uid="$3" envfile="$4"; shift 4
  env -i PATH="$PATH" HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$envfile" "$@" bash -c '
    . "'"$script"'" || exit 99
    autopilot_load_endpoints_env "'"$root"'" "'"$uid"'"
    rc=$?
    echo "RC=$rc"
    echo "SRC=${_AE_SOURCE:-}"
    echo "DRIFT=${_AE_DRIFT:-}"
    echo "ERR=${_AE_ERROR:-}"
    echo "URL=[${AUTOPILOT_ENDPOINT_GLM_URL:-}]"
    echo "TOKEN=[${AUTOPILOT_ENDPOINT_GLM_TOKEN:-}]"
    echo "MODEL=[${AUTOPILOT_ENDPOINT_GLM_MODEL:-}]"
    echo "TRANSPORT=[${AUTOPILOT_ENDPOINT_GLM_TRANSPORT:-}]"
    echo "Q_URL=[${AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL:-}]"
    echo "Q_TOKEN=[${AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN:-}]"
    echo "Q_MODEL=[${AUTOPILOT_ENDPOINT_QWEN_LOCAL_MODEL:-}]"
    echo "Q_TRANSPORT=[${AUTOPILOT_ENDPOINT_QWEN_LOCAL_TRANSPORT:-}]"
    echo "MM_URL=[${AUTOPILOT_ENDPOINT_MINIMAX_URL:-}]"
    echo "MM_TOKEN=[${AUTOPILOT_ENDPOINT_MINIMAX_TOKEN:-}]"
    exit "$rc"
  ' 2>&1
}

load_sh_state() { # <script> <root> <uid> <envfile> <expected-token> [env assignments...]
  local script="$1" root="$2" uid="$3" envfile="$4" expected="$5"; shift 5
  env -i PATH="$PATH" HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$envfile" "$@" bash -c '
    . "'"$script"'" || exit 99
    autopilot_load_endpoints_env "'"$root"'" "'"$uid"'"
    rc=$?
    echo "RC=$rc"
    echo "ERR=${_AE_ERROR:-}"
    echo "URL=[${AUTOPILOT_ENDPOINT_GLM_URL:-}]"
    echo "TOKEN_KEPT=$([ "${AUTOPILOT_ENDPOINT_GLM_TOKEN:-}" = "'"$expected"'" ] && echo yes || echo no)"
    echo "MODEL=[${AUTOPILOT_ENDPOINT_GLM_MODEL:-}]"
    echo "TRANSPORT=[${AUTOPILOT_ENDPOINT_GLM_TRANSPORT:-}]"
    echo "Q_URL=[${AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL:-}]"
    echo "Q_TOKEN=[${AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN:-}]"
    echo "LEGACY=[${_AE_LEGACY_ONLY:-}]"
    exit "$rc"
  ' 2>"$WORK/state.err"
}

probe_resolve_named() { # <root> <uid> <envfile> <cwd> <name> [env assignments...]
  local root="$1" uid="$2" envfile="$3" cwd="$4" name="$5"; shift 5
  local rc=0
  ( cd "$cwd" && env -i PATH="$BIN:$PATH" HOME="$WORK/home" AUTOPILOT_CONFIG_FILE="$WORK/cfg.json" \
      AUTOPILOT_ENDPOINTS_ENV="$envfile" "$@" bash -c '
        out="$(bash -c '"'"'
          dir="$1"; root="$2"; uid="$3"; name="$4"
          export RESOLVE_ENDPOINT_FUNCS_ONLY=1
          . "$dir/resolve-endpoint.sh"
          endpoints_file_fallback "$root" "$uid" || true
          resolve_single "$name"; rc=$?
          emit_result_json
          exit "$rc"
        '"'"' _ "'"$REPO_ROOT/scripts"'" "'"$root"'" "'"$uid"'" "'"$name"'" 2>"'"$WORK/last.err"'")"
        rc=$?
        printf "%s" "$out" > "'"$WORK/last.out"'"
        exit "$rc"
      ' ) || rc=$?
  if [ "$rc" -eq 0 ]; then
    node -e '
      const http=require("http"), fs=require("fs");
      const j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
      const req=http.get(j.base_url,{headers:{}},res=>{res.resume(); res.on("end",()=>process.exit(0));});
      req.on("error",()=>process.exit(0));
      setTimeout(()=>process.exit(0), 2000).unref();
    ' "$WORK/last.out" >/dev/null 2>&1 || true
  fi
  return "$rc"
}

probe_dispatch() { # <root> <uid> <envfile> <cwd> [env assignments...]
  local root="$1" uid="$2" envfile="$3" cwd="$4"; shift 4
  probe_resolve_named "$root" "$uid" "$envfile" "$cwd" glm "$@"
}

hits() { local f="$WORK/$1.hits"; if [ -f "$f" ]; then cat "$f"; else printf '0'; fi; }

# ── 1. legacy file changed back to direct, managed points at the gateway ──
F1="$(make_fixture drift "$FAKE_GW_URL" "$FAKE_GW_TOKEN" "$FAKE_DIRECT_URL" "$FAKE_LEGACY_TOKEN")"
lock_fixture "$F1"
GW_HASH="$(printf '%s' "$FAKE_GW_URL" | sha256sum | cut -c1-8)"
LEG_HASH="$(printf '%s' "$FAKE_DIRECT_URL" | sha256sum | cut -c1-8)"
out="$(load_sh "$SH" "$F1/root" "$MYUID" "$F1/legacy.env")"; rc=$?
assert_exit_code "$rc" 0 "managed valid: loader exits 0"
assert_contains "$out" 'SRC=managed' "managed valid: source managed"
assert_contains "$out" "URL=[$FAKE_GW_URL]" "managed valid: gateway URL wins over legacy direct"
assert_contains "$out" "TOKEN=[$FAKE_GW_TOKEN]" "managed valid: managed token wins"
assert_contains "$out" 'DRIFT=AUTOPILOT_ENDPOINT_GLM_TOKEN AUTOPILOT_ENDPOINT_GLM_URL' "managed valid: drift key list reported"
diag="$(env -i PATH="$PATH" HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$F1/legacy.env" bash -c '
  . "'"$SH"'"
  autopilot_load_endpoints_env "'"$F1/root"'" "'"$MYUID"'" >/dev/null
' 2>&1)"
assert_contains "$diag" "DRIFT AUTOPILOT_ENDPOINT_GLM_URL managed=$GW_HASH legacy=$LEG_HASH" "drift line carries key + sha256[:8] only"
assert_not_contains "$diag" "$FAKE_DIRECT_URL" "drift diagnostics never print legacy URL value"
assert_not_contains "$diag" "$FAKE_LEGACY_TOKEN" "drift diagnostics never print legacy token value"
assert_not_contains "$diag" "$FAKE_GW_TOKEN" "drift diagnostics never print managed token value"
assert_not_contains "$diag" "$FAKE_GW_URL" "drift diagnostics never print managed URL value"

probe_dispatch "$F1/root" "$MYUID" "$F1/legacy.env" "$WORK" >/dev/null; rc=$?
assert_exit_code "$rc" 0 "managed valid resolve exits 0"
assert_contains "$(cat "$WORK/last.out")" '"endpoint_source":"managed"' "resolve JSON endpoint_source managed"
assert_contains "$(cat "$WORK/last.out")" '"base_url":"'"$FAKE_GW_URL"'"' "resolve JSON uses gateway URL"
assert_contains "$(cat "$WORK/last.out")" '"drift":[' "resolve JSON has drift list"
assert_contains "$(cat "$WORK/last.out")" '"AUTOPILOT_ENDPOINT_GLM_URL"' "resolve JSON drift names URL key"
assert_contains "$(cat "$WORK/last.err")" 'DRIFT AUTOPILOT_ENDPOINT_GLM_URL' "resolve stderr reports drift"
assert_not_contains "$(cat "$WORK/last.err")" "$FAKE_DIRECT_URL" "resolve stderr hides legacy URL"
assert_not_contains "$(cat "$WORK/last.err")" "$FAKE_GW_URL" "resolve stderr hides gateway URL"
assert_not_contains "$(cat "$WORK/last.out")" "$FAKE_LEGACY_TOKEN" "resolve JSON hides legacy token"
assert_not_contains "$(cat "$WORK/last.out")" "$FAKE_GW_TOKEN" "resolve JSON hides managed token"
assert_eq "1" "$(hits gateway)" "dispatch hit the fake gateway"
assert_eq "0" "$(hits direct)" "dispatch never hit the fake direct server"

# ── 2. env / overlay / model+transport overrides refused before any request ──
BEFORE_GW="$(hits gateway)"; BEFORE_D="$(hits direct)"
out="$(load_sh_state "$SH" "$F1/root" "$MYUID" "$F1/legacy.env" "$FAKE_ENV_TOKEN" AUTOPILOT_ENDPOINT_GLM_URL="$FAKE_DIRECT_URL" AUTOPILOT_ENDPOINT_GLM_TOKEN="$FAKE_ENV_TOKEN")"; rc=$?
assert_exit_code "$rc" 1 "env URL override: loader refuses"
assert_contains "$out" 'ERR=endpoint_override_refused' "env URL override: error code"
assert_contains "$out" "URL=[$FAKE_DIRECT_URL]" "env URL override: caller env URL unchanged"
assert_contains "$out" 'TOKEN_KEPT=yes' "env URL override: caller env token unchanged"
assert_not_contains "$(cat "$WORK/state.err")" "$FAKE_DIRECT_URL" "env URL override: no URL value printed"
assert_not_contains "$(cat "$WORK/state.err")" "$FAKE_ENV_TOKEN" "env URL override: no token value printed"
probe_dispatch "$F1/root" "$MYUID" "$F1/legacy.env" "$WORK" AUTOPILOT_ENDPOINT_GLM_URL="$FAKE_DIRECT_URL" >/dev/null; rc=$?
assert_exit_code "$rc" 1 "env URL override: resolve refuses"
assert_contains "$(cat "$WORK/last.err")" 'endpoint_override_refused' "env URL override: resolve prints error code"
assert_eq "$BEFORE_GW" "$(hits gateway)" "env URL override: gateway received 0 additional requests"
assert_eq "$BEFORE_D" "$(hits direct)" "env URL override: direct server received 0 requests"

out="$(load_sh_state "$SH" "$F1/root" "$MYUID" "$F1/legacy.env" "" AUTOPILOT_ENDPOINT_GLM_MODEL=direct-model AUTOPILOT_ENDPOINT_GLM_TRANSPORT=plaintext-private)"; rc=$?
assert_exit_code "$rc" 1 "env model/transport override: loader refuses"
assert_contains "$out" 'ERR=endpoint_override_refused' "env model/transport override: error code"
assert_contains "$out" 'MODEL=[direct-model]' "env model/transport override: caller env model unchanged"
assert_contains "$out" 'TRANSPORT=[plaintext-private]' "env model/transport override: caller env transport unchanged"
assert_not_contains "$(cat "$WORK/state.err")" "$FAKE_DIRECT_URL" "env model/transport override: no URL value printed"

# overlay override for the repo's key
OV_REPO="$WORK/ovrepo"; mkdir -p "$OV_REPO"
git -C "$OV_REPO" init -q >/dev/null 2>&1
git -C "$OV_REPO" remote add origin https://example.com/managed.git
OVKEY="$(cd "$OV_REPO" && bash -c '. "'"$SH"'"; _autopilot_repo_key')"
mkdir -p "$WORK/drift/endpoints.d"
printf 'AUTOPILOT_ENDPOINT_GLM_URL=%s\n' "$FAKE_DIRECT_URL" > "$WORK/drift/endpoints.d/$OVKEY.env"
chmod 600 "$WORK/drift/endpoints.d/$OVKEY.env"
probe_dispatch "$F1/root" "$MYUID" "$F1/legacy.env" "$OV_REPO" >/dev/null; rc=$?
assert_exit_code "$rc" 1 "overlay URL override: resolve refuses"
assert_contains "$(cat "$WORK/last.err")" 'endpoint_override_refused' "overlay URL override: error code"
assert_eq "$BEFORE_GW" "$(hits gateway)" "overlay override: gateway received 0 additional requests"
assert_eq "$BEFORE_D" "$(hits direct)" "overlay override: direct server received 0 requests"
for _v in "$FAKE_DIRECT_URL" "$FAKE_GW_URL" "$FAKE_LEGACY_TOKEN" "$FAKE_GW_TOKEN"; do assert_not_contains "$(cat "$WORK/last.out")$(cat "$WORK/last.err")" "$_v" "overlay refusal hides fake value"; done

# ── 3. managed file unqualified: refuse, never fall back to legacy ──
# (a) group/other-writable file
F_W="$(make_fixture writable "$FAKE_GW_URL" "$FAKE_GW_TOKEN" "$FAKE_DIRECT_URL" "$FAKE_LEGACY_TOKEN")"
chmod 666 "$F_W/root/$ACCOUNT/endpoints.env"; lock_fixture "$F_W"
out="$(load_sh "$SH" "$F_W/root" "$MYUID" "$F_W/legacy.env")"; rc=$?
assert_exit_code "$rc" 1 "writable managed file: loader refuses"
assert_contains "$out" 'ERR=managed_endpoints_refused' "writable managed file: managed error code"
assert_contains "$out" 'group/other-writable' "writable managed file: reason line"
assert_contains "$out" 'URL=[]' "writable managed file: did not fall back to legacy"
for _v in "$FAKE_DIRECT_URL" "$FAKE_LEGACY_TOKEN" "$FAKE_GW_URL" "$FAKE_GW_TOKEN"; do assert_not_contains "$out" "$_v" "writable managed file: hides values"; done
probe_dispatch "$F_W/root" "$MYUID" "$F_W/legacy.env" "$WORK" >/dev/null; rc=$?
assert_exit_code "$rc" 1 "writable managed file: resolve refuses"
for _v in "$FAKE_DIRECT_URL" "$FAKE_LEGACY_TOKEN" "$FAKE_GW_URL" "$FAKE_GW_TOKEN"; do assert_not_contains "$(cat "$WORK/last.out")$(cat "$WORK/last.err")" "$_v" "writable managed resolve hides values"; done

# (b) symlink
F_S="$(make_fixture symlink "$FAKE_GW_URL" "$FAKE_GW_TOKEN" "$FAKE_DIRECT_URL" "$FAKE_LEGACY_TOKEN")"
mv "$F_S/root/$ACCOUNT/endpoints.env" "$F_S/target.env"
ln -s "$F_S/target.env" "$F_S/root/$ACCOUNT/endpoints.env"
lock_fixture "$F_S"
out="$(load_sh "$SH" "$F_S/root" "$MYUID" "$F_S/legacy.env")"; rc=$?
assert_exit_code "$rc" 1 "symlink managed file: loader refuses"
assert_contains "$out" 'symlink' "symlink managed file: reason line"
assert_contains "$out" 'URL=[]' "symlink managed file: no legacy fallback"
for _v in "$FAKE_DIRECT_URL" "$FAKE_LEGACY_TOKEN" "$FAKE_GW_URL" "$FAKE_GW_TOKEN"; do assert_not_contains "$out" "$_v" "symlink managed file: hides values"; done

# (c) wrong owner (inject expected owner uid != file owner)
F_O="$(make_fixture owner "$FAKE_GW_URL" "$FAKE_GW_TOKEN" "$FAKE_DIRECT_URL" "$FAKE_LEGACY_TOKEN")"
lock_fixture "$F_O"
out="$(load_sh "$SH" "$F_O/root" "$((MYUID + 1))" "$F_O/legacy.env")"; rc=$?
assert_exit_code "$rc" 1 "wrong-owner managed file: loader refuses"
assert_contains "$out" 'owner uid' "wrong-owner managed file: reason line"
assert_contains "$out" 'URL=[]' "wrong-owner managed file: no legacy fallback"
for _v in "$FAKE_DIRECT_URL" "$FAKE_LEGACY_TOKEN" "$FAKE_GW_URL" "$FAKE_GW_TOKEN"; do assert_not_contains "$out" "$_v" "wrong-owner managed file: hides values"; done

# (d) parent directory writable by this account
F_P="$(make_fixture parent "$FAKE_GW_URL" "$FAKE_GW_TOKEN" "$FAKE_DIRECT_URL" "$FAKE_LEGACY_TOKEN")"
# leave parent writable (0755 owned by this account)
out="$(load_sh "$SH" "$F_P/root" "$MYUID" "$F_P/legacy.env")"; rc=$?
assert_exit_code "$rc" 1 "writable parent: loader refuses"
assert_contains "$out" 'parent writable by this account' "writable parent: reason line"
assert_contains "$out" 'URL=[]' "writable parent: no legacy fallback"
lock_fixture "$F_P"

# ── 4. no managed file: legacy behavior unchanged (apart from endpoint_source/drift) ──
F_L="$WORK/legacy-only"
mkdir -p "$F_L/home/.autopilot" "$WORK/no-managed-root"
printf 'AUTOPILOT_ENDPOINT_GLM_URL=%s\nAUTOPILOT_ENDPOINT_GLM_TOKEN=%s\n' "$FAKE_DIRECT_URL" "$FAKE_LEGACY_TOKEN" > "$F_L/legacy.env"
chmod 600 "$F_L/legacy.env"
out="$(load_sh "$SH" "$WORK/no-managed-root" "$MYUID" "$F_L/legacy.env")"; rc=$?
assert_exit_code "$rc" 0 "no managed file: loader succeeds"
assert_contains "$out" 'SRC=legacy' "no managed file: source legacy"
assert_contains "$out" 'DRIFT=' "no managed file: empty drift"
assert_contains "$out" "URL=[$FAKE_DIRECT_URL]" "no managed file: legacy URL loaded"
assert_contains "$out" "TOKEN=[$FAKE_LEGACY_TOKEN]" "no managed file: legacy token loaded"
assert_not_contains "$out" 'DRIFT ' "no managed file: no drift line"
assert_not_contains "$out" 'refusing' "no managed file: no refusal line"

env -i PATH="$PATH" HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$F_L/legacy.env" bash "$RESOLVE" glm > "$WORK/legacy1.json" 2>"$WORK/legacy1.err"; rc1=$?
env -i PATH="$PATH" HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$F_L/legacy.env" bash -c '
  export RESOLVE_ENDPOINT_FUNCS_ONLY=1
  . "$1/resolve-endpoint.sh"
  endpoints_file_fallback "$2" "$3" || true
  resolve_single glm; rc=$?
  emit_result_json
  exit "$rc"
' _ "$REPO_ROOT/scripts" "$WORK/no-managed-root" "$MYUID" > "$WORK/legacy2.json" 2>"$WORK/legacy2.err"; rc2=$?
assert_exit_code "$rc1" 0 "no managed file: default resolve exits 0"
assert_exit_code "$rc2" 0 "no managed file: injected absent root exits 0"
assert_eq "$(cat "$WORK/legacy1.json")" "$(cat "$WORK/legacy2.json")" "no managed file: resolve output matches legacy path"
assert_contains "$(cat "$WORK/legacy2.json")" '"endpoint_source":"legacy"' "no managed file: endpoint_source legacy"
assert_contains "$(cat "$WORK/legacy2.json")" '"drift":[]' "no managed file: drift empty list"
assert_eq "" "$(cat "$WORK/legacy1.err")$(cat "$WORK/legacy2.err")" "no managed file: no stderr noise"

# ── 5. token overrides are exempt and never printed ──
out="$(load_sh "$SH" "$F1/root" "$MYUID" "$F1/legacy.env" AUTOPILOT_ENDPOINT_GLM_TOKEN="$FAKE_ENV_TOKEN")"; rc=$?
assert_exit_code "$rc" 0 "token override allowed under managed"
assert_contains "$out" "TOKEN=[$FAKE_ENV_TOKEN]" "token override wins"
diag="$(env -i PATH="$PATH" HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$F1/legacy.env" AUTOPILOT_ENDPOINT_GLM_TOKEN="$FAKE_ENV_TOKEN" bash -c '
  . "'"$SH"'"
  autopilot_load_endpoints_env "'"$F1/root"'" "'"$MYUID"'" >/dev/null
' 2>&1)"
assert_not_contains "$diag" "$FAKE_ENV_TOKEN" "token override value not in diagnostics"

# ── 6. negative control: removing the managed gate rejection turns the invalid case green ──
mkdir -p "$WORK/mut"
sed_mutant "$SH" "$WORK/mut/load-endpoints-env.sh" \
  's|if ! _autopilot_managed_gate_ok|if false \&\& _autopilot_managed_gate_ok|' \
  || fail "negative control mutation did not apply"
mut_out="$(load_sh "$WORK/mut/load-endpoints-env.sh" "$F_W/root" "$MYUID" "$F_W/legacy.env")"; mut_rc=$?
assert_exit_code "$mut_rc" 0 "NEG: without gate rejection the writable managed file loads"
assert_contains "$mut_out" "URL=[$FAKE_GW_URL]" "NEG: mutant returns managed value instead of refusing"

# ── 7. transition period: managed qwen_local + legacy minimax/token coexist ──
make_transition_fixture() {
  local name="$1"
  local d="$WORK/$name"
  rm -rf "$d"
  mkdir -p "$d/root/$ACCOUNT" "$d/home/.autopilot"
  printf 'AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=%s\n' "$FAKE_GW_URL" > "$d/root/$ACCOUNT/endpoints.env"
  chmod 600 "$d/root/$ACCOUNT/endpoints.env"
  printf 'AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=%s\nAUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=%s\nAUTOPILOT_ENDPOINT_QWEN_LOCAL_MODEL=legacy-model\nAUTOPILOT_ENDPOINT_QWEN_LOCAL_TRANSPORT=plaintext-private\nAUTOPILOT_ENDPOINT_MINIMAX_URL=%s\nAUTOPILOT_ENDPOINT_MINIMAX_TOKEN=%s\n' \
    "$FAKE_DIRECT_URL" "$FAKE_LEGACY_TOKEN" "$FAKE_GW_URL" "$FAKE_LEGACY_TOKEN" > "$d/legacy.env"
  chmod 600 "$d/legacy.env"
  lock_fixture "$d"
  printf '%s' "$d"
}
FT="$(make_transition_fixture transition)"
out="$(load_sh "$SH" "$FT/root" "$MYUID" "$FT/legacy.env")"; rc=$?
assert_exit_code "$rc" 0 "transition: loader succeeds"
assert_contains "$out" "Q_URL=[$FAKE_GW_URL]" "transition: managed qwen URL wins"
assert_contains "$out" "Q_TOKEN=[$FAKE_LEGACY_TOKEN]" "transition: qwen token inherited from legacy"
assert_contains "$out" 'Q_MODEL=[]' "transition: legacy-only protected MODEL not adopted"
assert_contains "$out" 'Q_TRANSPORT=[]' "transition: legacy-only protected TRANSPORT not adopted"
assert_contains "$out" "MM_URL=[$FAKE_GW_URL]" "transition: legacy minimax URL still loaded"
assert_contains "$out" "MM_TOKEN=[$FAKE_LEGACY_TOKEN]" "transition: legacy minimax token still loaded"
probe_resolve_named "$FT/root" "$MYUID" "$FT/legacy.env" "$WORK" qwen_local >/dev/null; rc=$?
assert_exit_code "$rc" 0 "transition: qwen_local resolves"
assert_contains "$(cat "$WORK/last.out")" '"base_url":"'"$FAKE_GW_URL"'"' "transition: qwen_local uses managed URL"
assert_contains "$(cat "$WORK/last.out")" '"token_present":true' "transition: qwen_local token present from legacy"
assert_contains "$(cat "$WORK/last.out")" '"legacy_only":["minimax"]' "transition: legacy_only lists minimax only"
assert_contains "$(cat "$WORK/last.out")" '"AUTOPILOT_ENDPOINT_QWEN_LOCAL_MODEL"' "transition: protected legacy key reported as drift"
probe_resolve_named "$FT/root" "$MYUID" "$FT/legacy.env" "$WORK" minimax >/dev/null; rc=$?
assert_exit_code "$rc" 0 "transition: minimax still usable"
assert_contains "$(cat "$WORK/last.out")" '"base_url":"'"$FAKE_GW_URL"'"' "transition: minimax uses legacy URL"
assert_contains "$(cat "$WORK/last.out")" '"token_present":true' "transition: minimax token from legacy"

# env override of another (legacy-only) endpoint does not refuse
out="$(load_sh "$SH" "$FT/root" "$MYUID" "$FT/legacy.env" AUTOPILOT_ENDPOINT_MINIMAX_URL="$FAKE_DIRECT_URL")"; rc=$?
assert_exit_code "$rc" 0 "env minimax override: not refused"
assert_contains "$out" 'ERR=' "env minimax override: no error"
assert_contains "$out" "MM_URL=[$FAKE_DIRECT_URL]" "env minimax override: env value wins"
assert_contains "$out" "Q_URL=[$FAKE_GW_URL]" "env minimax override: managed qwen unchanged"

# env override of managed endpoint refuses before any request; caller env unchanged
BEFORE_GW="$(hits gateway)"; BEFORE_D="$(hits direct)"
out="$(load_sh_state "$SH" "$FT/root" "$MYUID" "$FT/legacy.env" "" AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL="$FAKE_DIRECT_URL")"; rc=$?
assert_exit_code "$rc" 1 "env qwen override: refused"
assert_contains "$out" 'ERR=endpoint_override_refused' "env qwen override: error code"
assert_contains "$out" "Q_URL=[$FAKE_DIRECT_URL]" "env qwen override: caller env unchanged"
assert_contains "$out" 'Q_TOKEN=[]' "env qwen override: no values filled on refusal"
probe_resolve_named "$FT/root" "$MYUID" "$FT/legacy.env" "$WORK" qwen_local AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL="$FAKE_DIRECT_URL" >/dev/null; rc=$?
assert_exit_code "$rc" 1 "env qwen override: resolve refuses"
assert_contains "$(cat "$WORK/last.err")" 'endpoint_override_refused' "env qwen override: resolve reports refusal"
assert_eq "$BEFORE_GW" "$(hits gateway)" "env qwen override: fake gateway got 0 requests"
assert_eq "$BEFORE_D" "$(hits direct)" "env qwen override: fake direct got 0 requests"

# ── 8. negative control: dropping legacy read makes the transition case red ──
mkdir -p "$WORK/mut2"
sed_mutant "$SH" "$WORK/mut2/load-endpoints-env.sh" \
  's|_autopilot_endpoints_legacy_map_for_drift "$base" _l|_l=()|' \
  || fail "transition negative control mutation did not apply"
mut_out="$(load_sh "$WORK/mut2/load-endpoints-env.sh" "$FT/root" "$MYUID" "$FT/legacy.env")"; mut_rc=$?
assert_exit_code "$mut_rc" 0 "NEG transition: mutant still loads"
assert_contains "$mut_out" 'MM_URL=[]' "NEG transition: without legacy read minimax disappears (red)"

assert_eq "$REPO_HEAD_BEFORE" "$(git -C "$REPO_ROOT" rev-parse HEAD)" "tests did not move this repo's HEAD"
finalize_test
