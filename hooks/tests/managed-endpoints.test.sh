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
assert_contains "$(cat "$WORK/last.err")" 'source=legacy-file' "resolve stderr names the legacy file source"
assert_not_contains "$(cat "$WORK/last.out")" 'direct_endpoint_refused' "legacy drift is not refused"
assert_not_contains "$(cat "$WORK/last.out")" 'refused_source' "legacy drift has no refused_source field"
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
assert_contains "$(cat "$WORK/last.err")" 'direct_endpoint_refused' "env URL override: resolve stderr names direct_endpoint_refused"
assert_contains "$(cat "$WORK/last.err")" 'endpoint=glm' "env URL override: stderr names endpoint"
assert_contains "$(cat "$WORK/last.err")" 'source=process-env' "env URL override: stderr names source layer"
assert_contains "$(cat "$WORK/last.err")" 'var=AUTOPILOT_ENDPOINT_GLM_URL' "env URL override: stderr names variable"
assert_contains "$(cat "$WORK/last.err")" 'reason=' "env URL override: stderr names reason"
assert_contains "$(cat "$WORK/last.out")" '"direct_endpoint_refused"' "env URL override: JSON missing marker"
assert_contains "$(cat "$WORK/last.out")" '"refused_source":"process-env"' "env URL override: JSON refused_source"
assert_contains "$(cat "$WORK/last.out")" '"ready":false' "env URL override: JSON ready false"
assert_not_contains "$(cat "$WORK/last.out")" "$FAKE_DIRECT_URL" "env URL override: JSON hides direct URL"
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

# ── 2b. same host/port (different path/case/trailing slash) is not a refusal ──
F_SH="$WORK/samehost"
rm -rf "$F_SH"
mkdir -p "$F_SH/root/$ACCOUNT" "$F_SH/home/.autopilot"
printf 'AUTOPILOT_ENDPOINT_GLM_URL=%s\nAUTOPILOT_ENDPOINT_GLM_TOKEN=%s\n' \
  "$FAKE_GW_URL" "$FAKE_GW_TOKEN" > "$F_SH/root/$ACCOUNT/endpoints.env"
chmod 600 "$F_SH/root/$ACCOUNT/endpoints.env"
lock_fixture "$F_SH"
SAME_HOST_URL="http://127.0.0.1:${GW_PORT}/v1/"
probe_resolve_named "$F_SH/root" "$MYUID" "$WORK/no-legacy-samehost.env" "$WORK" glm \
  AUTOPILOT_ENDPOINT_GLM_URL="$SAME_HOST_URL" AUTOPILOT_ENDPOINT_GLM_TOKEN="$FAKE_ENV_TOKEN" >/dev/null; rc=$?
assert_exit_code "$rc" 0 "managed same host/port: resolve passes"
assert_contains "$(cat "$WORK/last.out")" '"ready":true' "managed same host/port: ready true"
assert_not_contains "$(cat "$WORK/last.out")" 'direct_endpoint_refused' "managed same host/port: no refusal marker"
assert_not_contains "$(cat "$WORK/last.out")" 'refused_source' "managed same host/port: no refused_source field"
assert_eq "" "$(cat "$WORK/last.err")" "managed same host/port: stderr silent"

# ── 2c. negative control: removing the managed host/port comparison lets the direct env win ──
mkdir -p "$WORK/mut-direct/scripts"
cp -r "$REPO_ROOT/scripts/lib" "$WORK/mut-direct/scripts/lib"
sed_mutant "$SH" "$WORK/mut-direct/scripts/load-endpoints-env.sh" \
  's/if \[ -n "\$_cur_hp" \] && \[ "\$_cur_hp" = "\$_m_hp" \]; then/if true; then/' \
  || fail "managed direct refusal negative control mutation did not apply"
cp "$RESOLVE" "$WORK/mut-direct/scripts/resolve-endpoint.sh"
mut_direct_out="$(env -i PATH="$BIN:$PATH" HOME="$WORK/home" AUTOPILOT_CONFIG_FILE="$WORK/cfg.json" \
  AUTOPILOT_ENDPOINTS_ENV="$F1/legacy.env" \
  AUTOPILOT_ENDPOINT_GLM_URL="$FAKE_DIRECT_URL" AUTOPILOT_ENDPOINT_GLM_TOKEN="$FAKE_ENV_TOKEN" bash -c '
    dir="$1"; root="$2"; uid="$3"
    export RESOLVE_ENDPOINT_FUNCS_ONLY=1
    . "$dir/resolve-endpoint.sh"
    endpoints_file_fallback "$root" "$uid" || true
    resolve_single glm; rc=$?
    emit_result_json
    exit "$rc"
  ' _ "$WORK/mut-direct/scripts" "$F1/root" "$MYUID" 2>/dev/null)"; mut_direct_rc=$?
assert_exit_code "$mut_direct_rc" 0 "NEG managed direct refusal: mutant passes"
assert_contains "$mut_direct_out" '"ready":true' "NEG managed direct refusal: ready true"
assert_contains "$mut_direct_out" "\"base_url\":\"$FAKE_DIRECT_URL\"" "NEG managed direct refusal: direct env used"
assert_not_contains "$mut_direct_out" 'direct_endpoint_refused' "NEG managed direct refusal: marker gone"

# ── 2d. loader distinguishes file-provided keys from caller-original env keys ──
TRACK_LEG="$WORK/track-legacy.env"
printf 'AUTOPILOT_ENDPOINT_GLM_URL=%s\nAUTOPILOT_ENDPOINT_GLM_TOKEN=%s\n' "$FAKE_DIRECT_URL" "$FAKE_LEGACY_TOKEN" > "$TRACK_LEG"
chmod 600 "$TRACK_LEG"
track_out="$(env -i PATH="$PATH" HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$TRACK_LEG" \
  AUTOPILOT_ENDPOINT_OTHER_EP_URL="https://caller.example.invalid/anthropic" bash -c '
    . "'"$SH"'"
    autopilot_load_endpoints_env "'"$WORK/no-managed-root"'" "'"$MYUID"'" >/dev/null 2>&1
    echo "LOADED=[${AUTOPILOT_ENDPOINTS_LOADED:-}]"
  ')"
assert_contains "$track_out" 'AUTOPILOT_ENDPOINT_GLM_URL' "file-loaded key tracked as file-sourced"
assert_contains "$track_out" 'AUTOPILOT_ENDPOINT_GLM_TOKEN' "file-loaded token tracked as file-sourced"
assert_not_contains "$track_out" 'AUTOPILOT_ENDPOINT_OTHER_EP_URL' "caller-original env key not marked file-sourced"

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

resolve_legacy_json() { # <root> <uid> <envfile> <out> <err>
  env -i PATH="$PATH" HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$3" bash -c '
    export RESOLVE_ENDPOINT_FUNCS_ONLY=1
    . "$1/resolve-endpoint.sh"
    endpoints_file_fallback "$2" "$3" || true
    resolve_single glm; rc=$?
    emit_result_json
    exit "$rc"
  ' _ "$REPO_ROOT/scripts" "$1" "$2" > "$4" 2> "$5"
}
resolve_legacy_json "$WORK/no-managed-root" "$MYUID" "$F_L/legacy.env" "$WORK/legacy1.json" "$WORK/legacy1.err"; rc1=$?
resolve_legacy_json "$WORK/other-missing-root" "$MYUID" "$F_L/legacy.env" "$WORK/legacy2.json" "$WORK/legacy2.err"; rc2=$?
assert_exit_code "$rc1" 0 "no managed file: injected absent root resolve exits 0"
assert_exit_code "$rc2" 0 "no managed file: second injected absent root exits 0"
assert_eq "$(cat "$WORK/legacy1.json")" "$(cat "$WORK/legacy2.json")" "no managed file: resolve output is identical across absent roots"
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


# ── 9. point 2: authoritative lookup error refuses without legacy fallback; prior values stay ──
make_lookup_error_root() { # <name> -> temp root with a self-referential account symlink (ELOOP)
  local d="$WORK/$1"
  rm -rf "$d"; mkdir -p "$d/root"
  ln -s "$d/root/$ACCOUNT" "$d/root/$ACCOUNT"
  printf '%s' "$d/root"
}
F2G="$(make_fixture p2good "$FAKE_GW_URL" "$FAKE_GW_TOKEN" "$FAKE_DIRECT_URL" "$FAKE_LEGACY_TOKEN")"
lock_fixture "$F2G"
BADROOT="$(make_lookup_error_root p2bad)"
out="$(env -i PATH="$PATH" HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$F2G/legacy.env" bash -c '
  . "'"$SH"'"
  autopilot_load_endpoints_env "'"$F2G/root"'" "'"$MYUID"'"; rc1=$?
  first_loaded="${AUTOPILOT_ENDPOINTS_LOADED:-}"
  autopilot_load_endpoints_env "'"$BADROOT"'" "'"$MYUID"'"; rc2=$?
  echo "RC1=$rc1 RC2=$rc2"
  echo "ERR=${_AE_ERROR:-}"
  echo "URL=[${AUTOPILOT_ENDPOINT_GLM_URL:-}]"
  echo "LOADED=[${AUTOPILOT_ENDPOINTS_LOADED:-}]"
  echo "FIRST_LOADED=[$first_loaded]"
' 2>"$WORK/p2.err")"
assert_contains "$out" 'RC1=0 RC2=1' "point 2: lookup error refuses on second load"
assert_contains "$out" 'ERR=managed_endpoints_refused' "point 2: managed error code"
assert_contains "$out" "URL=[$FAKE_GW_URL]" "point 2: previously loaded value preserved"
assert_contains "$out" 'FIRST_LOADED=[' "point 2: loaded list recorded"
first_loaded_line="$(printf '%s\n' "$out" | sed -n 's/^FIRST_LOADED=\[\(.*\)\]$/\1/p')"
assert_contains "$out" "LOADED=[$first_loaded_line]" "point 2: loaded list unchanged on error"
assert_contains "$out" 'ERR=managed_endpoints_refused' "point 2: lookup error reported"
assert_not_contains "$out" "$FAKE_DIRECT_URL" "point 2: legacy direct value not loaded"
assert_contains "$(cat "$WORK/p2.err")" 'lookup error' "point 2: explicit lookup error diagnostic"
# fresh process: never loaded values, only error
fout="$(load_sh "$SH" "$BADROOT" "$MYUID" "$F2G/legacy.env")"; frc=$?
assert_exit_code "$frc" 1 "point 2: fresh lookup error exits 1"
assert_contains "$fout" 'ERR=managed_endpoints_refused' "point 2: fresh error code"
assert_contains "$fout" 'URL=[]' "point 2: fresh process loads nothing"
probe_resolve_named "$BADROOT" "$MYUID" "$F2G/legacy.env" "$WORK" glm >/dev/null; rc=$?
assert_exit_code "$rc" 1 "point 2: resolve refuses lookup error"
assert_not_contains "$(cat "$WORK/last.out")" "$FAKE_DIRECT_URL" "point 2: resolve does not fall back to legacy"
assert_contains "$(cat "$WORK/last.err")" 'lookup error' "point 2: resolve reports explicit lookup error"
# negative control: classify lookup error as absent -> legacy fallback loads
mkdir -p "$WORK/mutp2"
sed_mutant "$SH" "$WORK/mutp2/load-endpoints-env.sh" \
  's|_AE_LOOKUP="error"|_AE_LOOKUP="absent"|' \
  || fail "point 2 negative control mutation did not apply"
mut_out="$(load_sh "$WORK/mutp2/load-endpoints-env.sh" "$BADROOT" "$MYUID" "$F2G/legacy.env")"; mut_rc=$?
assert_exit_code "$mut_rc" 0 "NEG point 2: mutant treats lookup error as absent"
assert_contains "$mut_out" "URL=[$FAKE_DIRECT_URL]" "NEG point 2: mutant falls back to legacy direct"

# ── 10. point 3: account only from system account data (id -un), never USER ──
P3="$WORK/p3"
mkdir -p "$P3/root/$ACCOUNT" "$P3/root/evil-acct"
printf 'AUTOPILOT_ENDPOINT_GLM_URL=%s\n' "$FAKE_GW_URL" > "$P3/root/$ACCOUNT/endpoints.env"; chmod 600 "$P3/root/$ACCOUNT/endpoints.env"
printf 'AUTOPILOT_ENDPOINT_GLM_URL=%s\n' "$FAKE_DIRECT_URL" > "$P3/root/evil-acct/endpoints.env"; chmod 600 "$P3/root/evil-acct/endpoints.env"
chmod 555 "$P3/root" "$P3/root/$ACCOUNT" "$P3/root/evil-acct"
out="$(env -i PATH="$PATH" HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$WORK/p3-absent.env" USER=evil-acct bash -c '
  . "'"$SH"'"
  autopilot_load_endpoints_env "'"$P3/root"'" "'"$MYUID"'" >/dev/null 2>&1
  echo "RC=$?"
  echo "URL=[${AUTOPILOT_ENDPOINT_GLM_URL:-}]"
')"
assert_contains "$out" 'RC=0' "point 3: normal load succeeds"
assert_contains "$out" "URL=[$FAKE_GW_URL]" "point 3: USER env is ignored; system account used"
REAL_ID="$(command -v id)"
mkdir -p "$WORK/p3bin"
cat > "$WORK/p3bin/id" <<EOF
#!/usr/bin/env bash
if [ "\${1:-}" = "-un" ]; then exit 1; fi
exec "$REAL_ID" "\$@"
EOF
chmod +x "$WORK/p3bin/id"
out="$(env -i PATH="$WORK/p3bin:$PATH" HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$WORK/p3-absent.env" USER="$ACCOUNT" bash -c '
  . "'"$SH"'"
  autopilot_load_endpoints_env "'"$P3/root"'" "'"$MYUID"'" >/dev/null 2>&1
  echo "RC=$?"
  echo "ERR=${_AE_ERROR:-}"
  echo "URL=[${AUTOPILOT_ENDPOINT_GLM_URL:-}]"
')"
assert_contains "$out" 'RC=1' "point 3: unavailable account refuses"
assert_contains "$out" 'ERR=managed_endpoints_refused' "point 3: unavailable account error code"
assert_contains "$out" 'URL=[]' "point 3: no USER fallback loaded"

# ── 11. point 4: export accepts space or Tab in managed/legacy/overlay ──
P4="$WORK/p4"
mkdir -p "$P4/root/$ACCOUNT" "$P4/endpoints.d"
printf 'export\tAUTOPILOT_ENDPOINT_GLM_URL=%s\nexport AUTOPILOT_ENDPOINT_GLM_TOKEN=%s\nexport\tAUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=%s\n' \
  "$FAKE_GW_URL" "$FAKE_GW_TOKEN" "$FAKE_GW_URL" > "$P4/root/$ACCOUNT/endpoints.env"
chmod 600 "$P4/root/$ACCOUNT/endpoints.env"
printf 'export\tAUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=%s\n' "$FAKE_LEGACY_TOKEN" > "$P4/legacy.env"; chmod 600 "$P4/legacy.env"
P4REPO="$WORK/p4repo"; mkdir -p "$P4REPO"
git -C "$P4REPO" init -q >/dev/null 2>&1
git -C "$P4REPO" remote add origin https://example.com/p4.git
P4KEY="$(cd "$P4REPO" && bash -c '. "'"$SH"'"; _autopilot_repo_key')"
printf 'export\tAUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=overlay-tab-tok\n' > "$P4/endpoints.d/$P4KEY.env"; chmod 600 "$P4/endpoints.d/$P4KEY.env"
chmod 555 "$P4/root" "$P4/root/$ACCOUNT"
out="$(cd "$P4REPO" && load_sh "$SH" "$P4/root" "$MYUID" "$P4/legacy.env")"; rc=$?
assert_exit_code "$rc" 0 "point 4: tab export load succeeds"
assert_contains "$out" "URL=[$FAKE_GW_URL]" "point 4: managed export<TAB> parsed"
assert_contains "$out" "TOKEN=[$FAKE_GW_TOKEN]" "point 4: managed export<SPACE> parsed"
assert_contains "$out" "Q_URL=[$FAKE_GW_URL]" "point 4: managed tab parses QWEN URL"
assert_contains "$out" 'Q_TOKEN=[overlay-tab-tok]' "point 4: overlay export<TAB> parsed and wins"
P4LEG="$WORK/p4legacy.env"
printf 'export\tAUTOPILOT_ENDPOINT_GLM_URL=%s\n' "$FAKE_DIRECT_URL" > "$P4LEG"; chmod 600 "$P4LEG"
out="$(load_sh "$SH" "$WORK/no-managed-root" "$MYUID" "$P4LEG")"; rc=$?
assert_exit_code "$rc" 0 "point 4: legacy tab load succeeds"
assert_contains "$out" "URL=[$FAKE_DIRECT_URL]" "point 4: legacy export<TAB> parsed"

# ── 12. point 5: rejected legacy blocks overlay; empty overlay does not block legacy ──
P5="$WORK/p5"
mkdir -p "$P5/root/$ACCOUNT" "$P5/endpoints.d"
printf 'AUTOPILOT_ENDPOINT_GLM_URL=%s\nAUTOPILOT_ENDPOINT_GLM_TOKEN=%s\n' "$FAKE_GW_URL" "$FAKE_GW_TOKEN" > "$P5/root/$ACCOUNT/endpoints.env"; chmod 600 "$P5/root/$ACCOUNT/endpoints.env"
printf 'AUTOPILOT_ENDPOINT_MINIMAX_URL=%s\n' "$FAKE_DIRECT_URL" > "$P5/legacy.env"; chmod 666 "$P5/legacy.env"
P5REPO="$WORK/p5repo"; mkdir -p "$P5REPO"
git -C "$P5REPO" init -q >/dev/null 2>&1
git -C "$P5REPO" remote add origin https://example.com/p5.git
P5KEY="$(cd "$P5REPO" && bash -c '. "'"$SH"'"; _autopilot_repo_key')"
printf 'AUTOPILOT_ENDPOINT_MINIMAX_URL=%s\n' "$FAKE_DIRECT_URL" > "$P5/endpoints.d/$P5KEY.env"; chmod 600 "$P5/endpoints.d/$P5KEY.env"
chmod 555 "$P5/root" "$P5/root/$ACCOUNT"
out="$(cd "$P5REPO" && load_sh "$SH" "$P5/root" "$MYUID" "$P5/legacy.env")"; rc=$?
assert_exit_code "$rc" 0 "point 5: managed still loads with rejected legacy"
assert_contains "$out" "URL=[$FAKE_GW_URL]" "point 5: managed URL loads"
assert_contains "$out" 'MM_URL=[]' "point 5: rejected legacy blocks overlay load"
P5B="$WORK/p5b"
mkdir -p "$P5B/root/$ACCOUNT" "$P5B/endpoints.d"
printf 'AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=%s\n' "$FAKE_GW_URL" > "$P5B/root/$ACCOUNT/endpoints.env"; chmod 600 "$P5B/root/$ACCOUNT/endpoints.env"
printf 'AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=%s\n' "$FAKE_LEGACY_TOKEN" > "$P5B/legacy.env"; chmod 600 "$P5B/legacy.env"
P5BREPO="$WORK/p5brepo"; mkdir -p "$P5BREPO"
git -C "$P5BREPO" init -q >/dev/null 2>&1
git -C "$P5BREPO" remote add origin https://example.com/p5b.git
P5BKEY="$(cd "$P5BREPO" && bash -c '. "'"$SH"'"; _autopilot_repo_key')"
printf 'AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=\n' > "$P5B/endpoints.d/$P5BKEY.env"; chmod 600 "$P5B/endpoints.d/$P5BKEY.env"
chmod 555 "$P5B/root" "$P5B/root/$ACCOUNT"
out="$(cd "$P5BREPO" && load_sh "$SH" "$P5B/root" "$MYUID" "$P5B/legacy.env")"; rc=$?
assert_exit_code "$rc" 0 "point 5: empty overlay merge succeeds"
assert_contains "$out" "Q_URL=[$FAKE_GW_URL]" "point 5: managed URL wins"
assert_contains "$out" "Q_TOKEN=[$FAKE_LEGACY_TOKEN]" "point 5: empty overlay does not block legacy non-empty token"
mkdir -p "$WORK/mutp5"
sed_mutant "$SH" "$WORK/mutp5/load-endpoints-env.sh" \
  's|_AE_LEGACY_STATUS="rejected"|_AE_LEGACY_STATUS="ok"|' \
  || fail "point 5 negative control mutation did not apply"
mut_out="$(cd "$P5REPO" && load_sh "$WORK/mutp5/load-endpoints-env.sh" "$P5/root" "$MYUID" "$P5/legacy.env")"
assert_contains "$mut_out" "MM_URL=[$FAKE_DIRECT_URL]" "NEG point 5: mutant loads overlay despite rejected legacy"

# ── 13. point 8: rejection leaves caller environment (AUTOPILOT_ENDPOINTS_LOADED) untouched ──
out="$(env -i PATH="$PATH" HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$F1/legacy.env" \
  AUTOPILOT_ENDPOINTS_LOADED=PRESET AUTOPILOT_ENDPOINT_GLM_URL="$FAKE_DIRECT_URL" bash -c '
    . "'"$SH"'"
    autopilot_load_endpoints_env "'"$F1/root"'" "'"$MYUID"'" >/dev/null 2>&1; rc=$?
    echo "RC=$rc"
    echo "ERR=${_AE_ERROR:-}"
    echo "LOADED=[${AUTOPILOT_ENDPOINTS_LOADED:-}]"
    echo "URL=[${AUTOPILOT_ENDPOINT_GLM_URL:-}]"
  ')"
assert_contains "$out" 'RC=1' "point 8: override refusal exits 1"
assert_contains "$out" 'ERR=endpoint_override_refused' "point 8: override refusal code"
assert_contains "$out" 'LOADED=[PRESET]' "point 8: AUTOPILOT_ENDPOINTS_LOADED not cleared before validation"
assert_contains "$out" "URL=[$FAKE_DIRECT_URL]" "point 8: caller env unchanged on refusal"

# ── 14. point 9 (shell resolver): legacy rejection without managed keeps existing env creds ──
P9ROOT="$WORK/p9-no-managed-root"; mkdir -p "$P9ROOT"
P9LEG="$WORK/p9-legacy.env"
printf 'AUTOPILOT_ENDPOINT_GLM_URL=%s\nAUTOPILOT_ENDPOINT_GLM_TOKEN=%s\n' "$FAKE_DIRECT_URL" "$FAKE_LEGACY_TOKEN" > "$P9LEG"
chmod 666 "$P9LEG"
out="$(env -i PATH="$PATH" HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$P9LEG" \
  AUTOPILOT_ENDPOINT_GLM_URL="$FAKE_GW_URL" AUTOPILOT_ENDPOINT_GLM_TOKEN="$FAKE_ENV_TOKEN" bash -c '
    export RESOLVE_ENDPOINT_FUNCS_ONLY=1
    . "$1/resolve-endpoint.sh"
    endpoints_file_fallback "$2" "$3" || true
    resolve_single glm; rc=$?
    echo "RC=$rc"
    echo "URL=[${RESULT_BASE_URL:-}]"
  ' _ "$REPO_ROOT/scripts" "$P9ROOT" "$MYUID" 2>"$WORK/p9.err")"
assert_contains "$out" 'RC=0' "point 9 shell: legacy rejection does not block existing env credentials"
assert_contains "$out" "URL=[$FAKE_GW_URL]" "point 9 shell: existing env URL used"
assert_not_contains "$(cat "$WORK/p9.err")" "$FAKE_LEGACY_TOKEN" "point 9 shell: legacy token never printed"

# ── 15. item 1: set -e caller with no managed file does not abort on absent lookup ──
set_e_out="$(env -i PATH="$PATH" HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$F_L/legacy.env" bash -c '
  set -e
  . "'"$SH"'"
  autopilot_load_endpoints_env "'"$WORK/no-managed-root"'" "'"$MYUID"'"
  echo "AFTER=yes"
  echo "URL=[${AUTOPILOT_ENDPOINT_GLM_URL:-}]"
' 2>&1)"; set_e_rc=$?
assert_exit_code "$set_e_rc" 0 "item 1: set -e caller does not abort on absent managed lookup"
assert_contains "$set_e_out" 'AFTER=yes' "item 1: shell continues after load"
assert_contains "$set_e_out" "URL=[$FAKE_DIRECT_URL]" "item 1: legacy file still loaded"
mkdir -p "$WORK/mut-item1"
sed_mutant "$SH" "$WORK/mut-item1/load-endpoints-env.sh" \
  's|\|\| rc=\$?|; rc=\$?|' \
  || fail "item 1 negative control mutation did not apply"
mut1_out="$(env -i PATH="$PATH" HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$F_L/legacy.env" bash -c '
  set -e
  . "'"$WORK/mut-item1/load-endpoints-env.sh"'"
  autopilot_load_endpoints_env "'"$WORK/no-managed-root"'" "'"$MYUID"'"
  echo "AFTER=yes"
' 2>&1)"; mut1_rc=$?
assert_neq "$mut1_rc" 0 "NEG item 1: unguarded stat aborts under set -e"
assert_not_contains "$mut1_out" 'AFTER=yes' "NEG item 1: mutant never reaches the line after load"

# ── 16. item 2: consecutive loads retain file-sourced provenance while values still match ──
twice_out="$(env -i PATH="$PATH" HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$F1/legacy.env" bash -c '
  . "'"$SH"'"
  autopilot_load_endpoints_env "'"$F1/root"'" "'"$MYUID"'" >/dev/null 2>&1; rc1=$?
  first="${AUTOPILOT_ENDPOINTS_LOADED:-}"
  autopilot_load_endpoints_env "'"$F1/root"'" "'"$MYUID"'" >/dev/null 2>&1; rc2=$?
  second="${AUTOPILOT_ENDPOINTS_LOADED:-}"
  echo "RC1=$rc1 RC2=$rc2"
  echo "FIRST=[$first]"
  echo "SECOND=[$second]"
')"
assert_contains "$twice_out" 'RC1=0 RC2=0' "item 2: both loads succeed"
assert_not_contains "$twice_out" 'FIRST=[]' "item 2: first load records loaded keys"
first_line="$(printf '%s\n' "$twice_out" | sed -n 's/^FIRST=\[\(.*\)\]$/\1/p')"
assert_contains "$twice_out" "SECOND=[$first_line]" "item 2: second load retains still-matching file keys"
changed_out="$(env -i PATH="$PATH" HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$F1/legacy.env" bash -c '
  . "'"$SH"'"
  autopilot_load_endpoints_env "'"$F1/root"'" "'"$MYUID"'" >/dev/null 2>&1
  AUTOPILOT_ENDPOINT_GLM_TOKEN="caller-changed-token"
  autopilot_load_endpoints_env "'"$F1/root"'" "'"$MYUID"'" >/dev/null 2>&1
  echo "SECOND=[${AUTOPILOT_ENDPOINTS_LOADED:-}]"
')"
assert_contains "$changed_out" 'AUTOPILOT_ENDPOINT_GLM_URL' "item 2: unchanged matching key stays file-sourced"
assert_not_contains "$changed_out" 'AUTOPILOT_ENDPOINT_GLM_TOKEN' "item 2: changed value is treated as caller-set"
legacy_twice_out="$(env -i PATH="$PATH" HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$F_L/legacy.env" bash -c '
  . "'"$SH"'"
  autopilot_load_endpoints_env "'"$WORK/no-managed-root"'" "'"$MYUID"'" >/dev/null 2>&1; rc1=$?
  first="${AUTOPILOT_ENDPOINTS_LOADED:-}"
  autopilot_load_endpoints_env "'"$WORK/no-managed-root"'" "'"$MYUID"'" >/dev/null 2>&1; rc2=$?
  second="${AUTOPILOT_ENDPOINTS_LOADED:-}"
  echo "RC1=$rc1 RC2=$rc2"
  echo "FIRST=[$first]"
  echo "SECOND=[$second]"
')"
assert_contains "$legacy_twice_out" 'RC1=0 RC2=0' "item 2 legacy: both loads succeed"
assert_not_contains "$legacy_twice_out" 'FIRST=[]' "item 2 legacy: first load records loaded keys"
legacy_first="$(printf '%s\n' "$legacy_twice_out" | sed -n 's/^FIRST=\[\(.*\)\]$/\1/p')"
assert_contains "$legacy_twice_out" "SECOND=[$legacy_first]" "item 2 legacy: second load retains still-matching file keys"
mkdir -p "$WORK/mut-item2"
sed_mutant "$SH" "$WORK/mut-item2/load-endpoints-env.sh" \
  's|_AE_RETAINED="$out"|_AE_RETAINED=""|' \
  || fail "item 2 negative control mutation did not apply"
mut2_out="$(env -i PATH="$PATH" HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$F1/legacy.env" bash -c '
  . "'"$WORK/mut-item2/load-endpoints-env.sh"'"
  autopilot_load_endpoints_env "'"$F1/root"'" "'"$MYUID"'" >/dev/null 2>&1
  autopilot_load_endpoints_env "'"$F1/root"'" "'"$MYUID"'" >/dev/null 2>&1
  echo "SECOND=[${AUTOPILOT_ENDPOINTS_LOADED:-}]"
')"
assert_contains "$mut2_out" 'SECOND=[]' "NEG item 2: without retention the second loaded list is empty"

# ── 17. item 3: caller-set-empty legacy endpoint var is not filled from legacy under managed ──
F3E="$WORK/item3-empty"
mkdir -p "$F3E/root/$ACCOUNT"
printf 'AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=%s\n' "$FAKE_GW_URL" > "$F3E/root/$ACCOUNT/endpoints.env"
chmod 600 "$F3E/root/$ACCOUNT/endpoints.env"
printf 'AUTOPILOT_ENDPOINT_GLM_URL=%s\nAUTOPILOT_ENDPOINT_GLM_TOKEN=%s\n' "$FAKE_DIRECT_URL" "$FAKE_LEGACY_TOKEN" > "$F3E/legacy.env"
chmod 600 "$F3E/legacy.env"
chmod 555 "$F3E/root" "$F3E/root/$ACCOUNT"
probe_resolve_named "$F3E/root" "$MYUID" "$F3E/legacy.env" "$WORK" glm AUTOPILOT_ENDPOINT_GLM_URL= >/dev/null; rc=$?
assert_exit_code "$rc" 1 "item 3: GLM with caller-empty URL is not ready"
assert_contains "$(cat "$WORK/last.out")" '"ready":false' "item 3: GLM ready false"
assert_not_contains "$(cat "$WORK/last.out")" "$FAKE_DIRECT_URL" "item 3: legacy URL did not fill caller-empty URL"
mkdir -p "$WORK/mut-item3/scripts"
sed_mutant "$SH" "$WORK/mut-item3/load-endpoints-env.sh" \
  's|\[ -z "${!k+x}" \]|\[ -z "${!k:-}" \]|' \
  || fail "item 3 negative control mutation did not apply"
cp "$RESOLVE" "$WORK/mut-item3/scripts/resolve-endpoint.sh"
ln -s "$REPO_ROOT/scripts/lib" "$WORK/mut-item3/scripts/lib"
mv "$WORK/mut-item3/load-endpoints-env.sh" "$WORK/mut-item3/scripts/load-endpoints-env.sh"
mut3_out="$(env -i PATH="$PATH" HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$F3E/legacy.env" AUTOPILOT_ENDPOINT_GLM_URL= bash -c '
  dir="$1"; root="$2"; uid="$3"
  export RESOLVE_ENDPOINT_FUNCS_ONLY=1
  . "$dir/resolve-endpoint.sh"
  endpoints_file_fallback "$root" "$uid" || true
  resolve_single glm; rc=$?
  emit_result_json
  exit "$rc"
' _ "$WORK/mut-item3/scripts" "$F3E/root" "$MYUID" 2>/dev/null)"; mut3_rc=$?
assert_exit_code "$mut3_rc" 0 "NEG item 3: without presence check mutant fills legacy URL"
assert_contains "$mut3_out" "$FAKE_DIRECT_URL" "NEG item 3: mutant GLM becomes ready from legacy"

# ── 18. item 4: caller-empty env URL still loads the managed endpoint value ──
F4M="$WORK/item4-managed-empty"
mkdir -p "$F4M/root/$ACCOUNT"
printf 'AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=%s\nAUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=%s\n' \
  "$FAKE_GW_URL" "$FAKE_GW_TOKEN" > "$F4M/root/$ACCOUNT/endpoints.env"
chmod 600 "$F4M/root/$ACCOUNT/endpoints.env"
printf 'AUTOPILOT_ENDPOINT_GLM_URL=%s\nAUTOPILOT_ENDPOINT_GLM_TOKEN=%s\n' \
  "$FAKE_DIRECT_URL" "$FAKE_LEGACY_TOKEN" > "$F4M/legacy.env"
chmod 600 "$F4M/legacy.env"
chmod 555 "$F4M/root" "$F4M/root/$ACCOUNT"
out="$(load_sh_state "$SH" "$F4M/root" "$MYUID" "$F4M/legacy.env" "$FAKE_LEGACY_TOKEN" \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL= AUTOPILOT_ENDPOINT_GLM_URL=)"; rc=$?
assert_exit_code "$rc" 0 "item 4: load succeeds with caller-empty URLs"
assert_contains "$out" "Q_URL=[$FAKE_GW_URL]" "item 4: empty env URL does not block managed QWEN_LOCAL URL"
assert_contains "$out" "Q_TOKEN=[$FAKE_GW_TOKEN]" "item 4: managed QWEN_LOCAL token loaded"
assert_contains "$out" 'URL=[]' "item 4: legacy-only GLM keeps caller-empty URL"
assert_contains "$out" 'TOKEN_KEPT=yes' "item 4: legacy-only GLM token still loaded"
mkdir -p "$WORK/mut-item4"
sed_mutant "$SH" "$WORK/mut-item4/load-endpoints-env.sh" \
  's|local presence_only=0|local presence_only=1|' \
  || fail "item 4 negative control mutation did not apply"
mut4_out="$(load_sh_state "$WORK/mut-item4/load-endpoints-env.sh" "$F4M/root" "$MYUID" "$F4M/legacy.env" "$FAKE_LEGACY_TOKEN" \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL= AUTOPILOT_ENDPOINT_GLM_URL=)"; mut4_rc=$?
assert_exit_code "$mut4_rc" 0 "NEG item 4: mutant still loads"
assert_contains "$mut4_out" 'Q_URL=[]' "NEG item 4: without managed-endpoint exception the caller-empty URL suppresses managed value"

# ── 19. item 5: loading a managed file does not clobber caller fd 3 ──
F5FD="$WORK/item5-fd3"
mkdir -p "$F5FD/root/$ACCOUNT"
printf 'AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=%s\nAUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=%s\n' \
  "$FAKE_GW_URL" "$FAKE_GW_TOKEN" > "$F5FD/root/$ACCOUNT/endpoints.env"
chmod 600 "$F5FD/root/$ACCOUNT/endpoints.env"
chmod 555 "$F5FD/root" "$F5FD/root/$ACCOUNT"
run_fd3_load() { # <loader>
  local loader="$1" outfile="$WORK/fd3.out"
  : > "$outfile"
  env -i PATH="$PATH" HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$F5FD/legacy.env" bash -c '
    . "'"$loader"'" || exit 99
    exec 3>"'"$outfile"'"
    autopilot_load_endpoints_env "'"$F5FD/root"'" "'"$MYUID"'" >/dev/null 2>&1; rc=$?
    printf "fd3-still-open\n" >&3 2>/dev/null && wrote=1 || wrote=0
    exec 3>&-
    printf "RC=%s WROTE=%s Q_URL=[%s]\n" "$rc" "$wrote" "${AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL:-}"
  ' 2>&1
}
fd3_out="$(run_fd3_load "$SH")"; rc=$?
assert_exit_code "$rc" 0 "item 5: fd-3 probe exits 0"
assert_contains "$fd3_out" "RC=0 WROTE=1 Q_URL=[$FAKE_GW_URL]" "item 5: managed load succeeds and caller fd 3 still writable"
assert_eq "fd3-still-open" "$(cat "$WORK/fd3.out")" "item 5: fd 3 still writes to the caller file"
mkdir -p "$WORK/mut-item5"
sed_mutant "$SH" "$WORK/mut-item5/load-endpoints-env.sh" \
  's|exec {map_fd}< "$envfile"|exec 3< "$envfile"|' \
  || fail "item 5 negative control open mutation did not apply"
sed_mutate "$WORK/mut-item5/load-endpoints-env.sh" \
  's|<&\$map_fd|<\&3|' \
  || fail "item 5 negative control read-fd mutation did not apply"
sed_mutate "$WORK/mut-item5/load-endpoints-env.sh" \
  's|exec {map_fd}<&-|exec 3<\&-|' \
  || fail "item 5 negative control close mutation did not apply"
mut5_out="$(run_fd3_load "$WORK/mut-item5/load-endpoints-env.sh")"; mut5_rc=$?
assert_exit_code "$mut5_rc" 0 "NEG item 5: mutant probe exits 0"
assert_contains "$mut5_out" 'WROTE=0' "NEG item 5: fixed fd 3 closes caller fd"

# ── 20. item 2: URL host/port parser is safe under set -u for portless/default/IPv6 URLs ──
urlhp() {
  local url="$1"
  env -i PATH="$PATH" bash -c 'set -u; . "$1"; _autopilot_url_host_port "$2"' _ "$SH" "$url" 2>&1
}
out="$(urlhp "http://host.example/anthropic")"; rc=$?
assert_exit_code "$rc" 0 "url_host_port no-port under set -u exits 0"
assert_eq "host.example|80" "$out" "url_host_port no-port defaults http to 80"
out="$(urlhp "http://host.example:80/anthropic")"; rc=$?
assert_exit_code "$rc" 0 "url_host_port explicit default port under set -u exits 0"
assert_eq "host.example|80" "$out" "url_host_port explicit default port normalized"
out="$(urlhp "https://host.example/v1")"; rc=$?
assert_exit_code "$rc" 0 "url_host_port https no-port under set -u exits 0"
assert_eq "host.example|443" "$out" "url_host_port https no-port defaults to 443"
out="$(urlhp "https://host.example:443/v1")"; rc=$?
assert_exit_code "$rc" 0 "url_host_port https default port under set -u exits 0"
assert_eq "host.example|443" "$out" "url_host_port https explicit default port normalized"
out="$(urlhp "http://[fd00::1]/x")"; rc=$?
assert_exit_code "$rc" 0 "url_host_port IPv6 no-port under set -u exits 0"
assert_eq "fd00::1|80" "$out" "url_host_port IPv6 no-port defaults to 80"
out="$(urlhp "https://[fd00::1]:8443/x")"; rc=$?
assert_exit_code "$rc" 0 "url_host_port IPv6 explicit port under set -u exits 0"
assert_eq "fd00::1|8443" "$out" "url_host_port IPv6 explicit port preserved"

# ── 21. legacy overlay empty string keeps base URL and file provenance under set -u ──
OVEMPTY="$WORK/ovempty"
mkdir -p "$OVEMPTY/endpoints.d" "$OVEMPTY/repo"
OVEMPTY_REPO="$OVEMPTY/repo"
git -C "$OVEMPTY_REPO" init -q >/dev/null 2>&1
git -C "$OVEMPTY_REPO" remote add origin https://example.com/ovempty.git
OVEMPTY_BASE="$OVEMPTY/base.env"
printf 'AUTOPILOT_ENDPOINT_GLM_URL=%s\n' "$FAKE_DIRECT_URL" > "$OVEMPTY_BASE"
chmod 600 "$OVEMPTY_BASE"
OVEMPTY_KEY="$(cd "$OVEMPTY_REPO" && bash -c '. "$1"; _autopilot_repo_key' _ "$SH")"
printf 'AUTOPILOT_ENDPOINT_GLM_URL=\n' > "$OVEMPTY/endpoints.d/$OVEMPTY_KEY.env"
chmod 600 "$OVEMPTY/endpoints.d/$OVEMPTY_KEY.env"
ovempty_run() { # <script>
  local script="$1"
  (cd "$OVEMPTY_REPO" && env -i PATH="$PATH" HOME="$WORK/home" AUTOPILOT_ENDPOINTS_ENV="$OVEMPTY_BASE" bash -uc '
    . "$1" || exit 99
    autopilot_load_endpoints_env "$2" "$3" >/dev/null 2>&1 || exit 98
    u1="${AUTOPILOT_ENDPOINT_GLM_URL:-}"; l1="${AUTOPILOT_ENDPOINTS_LOADED:-}"
    autopilot_load_endpoints_env "$2" "$3" >/dev/null 2>&1 || exit 97
    u2="${AUTOPILOT_ENDPOINT_GLM_URL:-}"; l2="${AUTOPILOT_ENDPOINTS_LOADED:-}"
    src=no
    _autopilot_endpoints_key_from_file AUTOPILOT_ENDPOINT_GLM_URL && src=yes
    printf "URL1=[%s] URL2=[%s] LOADED1=[%s] LOADED2=[%s] SRC=%s\n" "$u1" "$u2" "$l1" "$l2" "$src"
  ' _ "$script" "$WORK/no-managed-root" "$MYUID" 2>"$WORK/ovempty.err")
}
out="$(ovempty_run "$SH")"; rc=$?
assert_exit_code "$rc" 0 "overlay empty base URL: load succeeds under set -u"
assert_contains "$out" "URL1=[$FAKE_DIRECT_URL]" "overlay empty base URL: base URL on first load"
assert_contains "$out" "URL2=[$FAKE_DIRECT_URL]" "overlay empty base URL: base URL on reload"
assert_contains "$out" 'LOADED1=[AUTOPILOT_ENDPOINT_GLM_URL]' "overlay empty base URL: first load tracks key"
assert_contains "$out" 'LOADED2=[AUTOPILOT_ENDPOINT_GLM_URL]' "overlay empty base URL: reload keeps file source"
assert_contains "$out" 'SRC=yes' "overlay empty base URL: source still file"
mkdir -p "$WORK/mut-ovempty"
sed_mutant "$SH" "$WORK/mut-ovempty/load-endpoints-env.sh" \
  's|"\${_legacy_vals\[\$lk\]+x}"|"${!_legacy_vals[$lk]+x}"|' \
  || fail "overlay empty base URL negative control mutation did not apply"
mut_out="$(ovempty_run "$WORK/mut-ovempty/load-endpoints-env.sh")"; mut_rc=$?
assert_exit_code "$mut_rc" 0 "NEG overlay empty base URL: wrong syntax exits 0"
assert_contains "$mut_out" "URL2=[$FAKE_DIRECT_URL]" "NEG overlay empty base URL: base URL value unchanged"
assert_contains "$mut_out" 'LOADED2=[]' "NEG overlay empty base URL: wrong syntax loses file source"
assert_contains "$mut_out" 'SRC=no' "NEG overlay empty base URL: wrong syntax source not file"

assert_eq "$REPO_HEAD_BEFORE" "$(git -C "$REPO_ROOT" rev-parse HEAD)" "tests did not move this repo's HEAD"
finalize_test
