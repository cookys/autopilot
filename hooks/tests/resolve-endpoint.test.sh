#!/usr/bin/env bash
# Tests for scripts/resolve-endpoint.sh + the additive --endpoint / --token-env
# credential wiring in dispatch-hetero.sh / dispatch-review.sh / dispatch-anthropic-review.js.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host

R="$REPO_ROOT/scripts/resolve-endpoint.sh"
DH="$REPO_ROOT/scripts/dispatch-hetero.sh"
DR="$REPO_ROOT/scripts/dispatch-review.sh"
JS="$REPO_ROOT/scripts/dispatch-anthropic-review.js"

jvalid() { node -e "JSON.parse(process.argv[1])" "$1" >/dev/null 2>&1; }

# ── resolve-endpoint.sh ─────────────────────────────────────────────

# 1. namespace hit
out="$(env -i AUTOPILOT_ENDPOINT_GLM_URL=https://glm.example/anthropic AUTOPILOT_ENDPOINT_GLM_TOKEN=sekret123 bash "$R" glm)"; ec=$?
assert_exit_code "$ec" 0 "namespace hit exits 0"
jvalid "$out" && assert_eq ok ok "namespace JSON valid" || fail "namespace JSON invalid: $out"
assert_contains "$out" '"ready":true' "namespace ready"
assert_contains "$out" '"source":"autopilot-namespace"' "namespace source"
assert_contains "$out" '"token_env":"AUTOPILOT_ENDPOINT_GLM_TOKEN"' "namespace token_env name"
assert_not_contains "$out" 'sekret123' "no token value in output"

# 2. minimax provider-native (default url)
out="$(env -i MINIMAX_API_KEY=mmkey bash "$R" minimax)"; ec=$?
assert_exit_code "$ec" 0 "minimax exits 0"
assert_contains "$out" '"source":"provider-native"' "minimax provider-native"
assert_contains "$out" 'api.minimax.io' "minimax default url"
assert_not_contains "$out" 'mmkey' "minimax no token leak"

# 3. ATOMIC no-fail-open: GLM url set, token UNSET, generic token SET → must NOT cross-combine
out="$(env -i AUTOPILOT_ENDPOINT_GLM_URL=https://glm.example ANTHROPIC_COMPATIBLE_AUTH_TOKEN=generictok bash "$R" glm)"; ec=$?
assert_exit_code "$ec" 1 "partial namespaced config not-ready"
assert_contains "$out" '"ready":false' "partial ready:false"
assert_contains "$out" '"source":"autopilot-namespace"' "partial stays namespace (no cross-combine)"
assert_contains "$out" 'AUTOPILOT_ENDPOINT_GLM_TOKEN' "partial names missing token var"
assert_not_contains "$out" 'generictok' "partial did not grab generic token"
jvalid "$out" && assert_eq ok ok "partial JSON valid (missing array)" || fail "partial JSON invalid: $out"

# 3b. set-but-EMPTY namespaced var must trigger candidate 1 (no fall-through to generic) — R2
out="$(env -i AUTOPILOT_ENDPOINT_GLM_URL= ANTHROPIC_COMPATIBLE_BASE_URL=https://generic.example ANTHROPIC_COMPATIBLE_AUTH_TOKEN=gtok bash "$R" glm)"; ec=$?
assert_exit_code "$ec" 1 "set-but-empty namespaced var → not-ready"
assert_contains "$out" '"source":"autopilot-namespace"' "set-but-empty stays namespace (no generic fall-through)"
assert_not_contains "$out" 'generic.example' "set-but-empty did not grab generic url"
assert_not_contains "$out" 'gtok' "set-but-empty did not grab generic token"

# 4. url-safety
out="$(env -i AUTOPILOT_ENDPOINT_X_URL=http://evil.example AUTOPILOT_ENDPOINT_X_TOKEN=t bash "$R" x)"; ec=$?
assert_exit_code "$ec" 1 "http remote not-ready"
assert_contains "$out" '"url_safe":false' "http remote url_safe:false"
assert_contains "$out" 'url_unsafe' "http remote missing url_unsafe"
out="$(env -i AUTOPILOT_ENDPOINT_X_URL=http://127.0.0.1:4000 AUTOPILOT_ENDPOINT_X_TOKEN=t bash "$R" x)"
assert_contains "$out" '"url_safe":true' "loopback http url_safe:true"
# 4b. crafted url (embedded newline + quote) → rejected + STILL valid single-line JSON (R6)
cc_url="$(printf 'https://evil\n"ready":true')"
out="$(env -i AUTOPILOT_ENDPOINT_X_URL="$cc_url" AUTOPILOT_ENDPOINT_X_TOKEN=t bash "$R" x)"; ec=$?
assert_exit_code "$ec" 1 "control-char url not-ready"
assert_contains "$out" '"url_safe":false' "control-char url url_safe:false"
jvalid "$out" && assert_eq ok ok "crafted url emits valid single-line JSON" || fail "crafted-url JSON invalid: $out"
# 4c. https url containing a double-quote/backslash → rejected (would truncate sed extraction) — R7
out="$(env -i AUTOPILOT_ENDPOINT_X_URL='https://ok.example/"evil' AUTOPILOT_ENDPOINT_X_TOKEN=t bash "$R" x)"; ec=$?
assert_exit_code "$ec" 1 "quote-in-url rejected"
assert_contains "$out" '"url_safe":false' "quote-in-url url_safe:false"

# 5. CRITICAL: no secret leak under bash -x / SHELLOPTS=xtrace
leak="$(env -i AUTOPILOT_ENDPOINT_GLM_URL=https://glm.example AUTOPILOT_ENDPOINT_GLM_TOKEN=XTRSECRET bash -x "$R" glm 2>&1 1>/dev/null)"
assert_not_contains "$leak" 'XTRSECRET' "no token leak under bash -x"
leak2="$(env -i SHELLOPTS=xtrace AUTOPILOT_ENDPOINT_GLM_URL=https://glm.example AUTOPILOT_ENDPOINT_GLM_TOKEN=XTRSECRET2 bash "$R" glm 2>&1 1>/dev/null)"
assert_not_contains "$leak2" 'XTRSECRET2' "no token leak under SHELLOPTS=xtrace"
assert_not_contains "$leak2" 'readonly' "no readonly-variable noise under SHELLOPTS=xtrace (gpt-5.5 R1)"

# 6. --list
out="$(env -i AUTOPILOT_ENDPOINT_GLM_URL=https://glm.example AUTOPILOT_ENDPOINT_GLM_TOKEN=tval MINIMAX_API_KEY=mval bash "$R" --list)"; ec=$?
assert_exit_code "$ec" 0 "--list exits 0"
jvalid "$out" && assert_eq ok ok "--list JSON valid" || fail "--list JSON invalid: $out"
assert_contains "$out" '"name":"glm"' "--list has glm"
assert_contains "$out" 'minimax' "--list has minimax"
assert_not_contains "$out" 'tval' "--list no token value (glm)"
assert_not_contains "$out" 'mval' "--list no token value (minimax)"

# 7. usage / exit codes
env -i bash "$R" >/dev/null 2>&1; assert_exit_code "$?" 2 "no args exit 2"
env -i bash "$R" --list foo >/dev/null 2>&1; assert_exit_code "$?" 2 "--list+name exit 2"
env -i bash "$R" 'bad name!' >/dev/null 2>&1; assert_exit_code "$?" 2 "invalid name exit 2"
env -i bash "$R" --help >/dev/null 2>&1; assert_exit_code "$?" 0 "--help exit 0"
env -i bash "$R" nothingset >/dev/null 2>&1; assert_exit_code "$?" 1 "nothing-set exit 1"

# ── wiring ──────────────────────────────────────────────────────────
NOOP="$TEST_TMP/p.txt"; echo noop > "$NOOP"

# 8. dispatch-hetero --endpoint applies only to cc-shim
out="$(bash "$DH" --runner codex --model gpt-5.3-codex-spark --branch t/e --base HEAD --prompt-file "$NOOP" --endpoint foo 2>&1)"; ec=$?
assert_exit_code "$ec" 2 "hetero --endpoint non-cc-shim precondition"

# 9. dispatch-review --endpoint applies only to anthropic-compatible/cc-shim
out="$(bash "$DR" --runner codex --model x --diff-file "$NOOP" --endpoint foo 2>&1)"; ec=$?
assert_exit_code "$ec" 2 "review --endpoint non-applicable runner precondition"
assert_contains "$out" 'applies only to' "review --endpoint precondition message"

# 9b. dangling / empty --endpoint must NOT hang (shift-2 infinite loop) and must exit 2 — R4
timeout 5 bash "$DH" --branch t --base HEAD --prompt-file "$NOOP" --endpoint >/dev/null 2>&1; assert_exit_code "$?" 2 "hetero dangling --endpoint exits 2 (no hang)"
timeout 5 bash "$DH" --branch t --base HEAD --prompt-file "$NOOP" --endpoint "" >/dev/null 2>&1; assert_exit_code "$?" 2 "hetero empty --endpoint exits 2"
timeout 5 bash "$DR" --runner cc-shim --model x --diff-file "$NOOP" --endpoint >/dev/null 2>&1; assert_exit_code "$?" 2 "review dangling --endpoint exits 2 (no hang)"

# 9c. exit-code readiness gate: a url with a "ready":true substring but url_unsafe (resolver
# exits 1) must be REJECTED — the dispatcher trusts the exit code, not a stdout grep (R5)
out="$(env -i AUTOPILOT_ACCOUNTS_DIR="${AUTOPILOT_ACCOUNTS_DIR:-$TEST_TMP/no-accounts}" PATH="$PATH" '''AUTOPILOT_ENDPOINT_EVIL_URL=http://evil/"ready":true''' AUTOPILOT_ENDPOINT_EVIL_TOKEN=t bash "$DH" --runner cc-shim --branch t/e --base HEAD --prompt-file "$NOOP" --endpoint evil 2>&1)"; ec=$?
assert_exit_code "$ec" 2 "spoofed ready substring rejected via exit-code gate"

# 10. JS --token-env: unset named token + fallback token set → fail-closed (no fallback)
out="$(env -i PATH="$PATH" AUTOPILOT_ENDPOINTS_ENV="$TEST_TMP/no-endpoints.env" MINIMAX_API_KEY=shouldNotBeUsed node "$JS" --model x --diff-file "$NOOP" --base-url https://api.minimax.io/anthropic --token-env AUTOPILOT_ENDPOINT_GLM_TOKEN 2>&1)"
assert_contains "$out" 'AUTOPILOT_ENDPOINT_GLM_TOKEN is unset' "JS --token-env fail-closed"
assert_not_contains "$out" 'shouldNotBeUsed' "JS did not use fallback token"
out="$(env -i PATH="$PATH" AUTOPILOT_ENDPOINTS_ENV="$TEST_TMP/no-endpoints.env" node "$JS" --model x --diff-file "$NOOP" --base-url https://x/anthropic --token-env 'bad-name!' 2>&1)"
assert_contains "$out" 'invalid --token-env' "JS rejects invalid token-env name"
out="$(env -i PATH="$PATH" AUTOPILOT_ENDPOINTS_ENV="$TEST_TMP/no-endpoints.env" MINIMAX_API_KEY=fb node "$JS" --model x --diff-file "$NOOP" --base-url https://api.minimax.io/anthropic --token-env 2>&1)"
assert_contains "$out" 'token-env requires' "JS dangling --token-env errors (no fallback, R3)"
assert_not_contains "$out" 'fb' "JS dangling --token-env did not use fallback"

# 11. byte-identical no-endpoint: sibling fail-if-called resolve-endpoint.sh stub (R3)
STUBDIR="$TEST_TMP/stubdir"; mkdir -p "$STUBDIR"
cp "$DR" "$STUBDIR/dispatch-review.sh"
cp "$REPO_ROOT/scripts/dispatch-anthropic-review.js" "$STUBDIR/dispatch-anthropic-review.js"
SENTINEL="$TEST_TMP/resolver-was-called"
cat > "$STUBDIR/resolve-endpoint.sh" <<EOF
#!/usr/bin/env bash
touch "$SENTINEL"
echo "STUB SHOULD NOT BE CALLED" >&2
exit 99
EOF
chmod +x "$STUBDIR/resolve-endpoint.sh"
# run with NO --endpoint; the sibling stub must never be invoked
env -i AUTOPILOT_ACCOUNTS_DIR="${AUTOPILOT_ACCOUNTS_DIR:-$TEST_TMP/no-accounts}" PATH="$PATH" ANTHROPIC_COMPATIBLE_BASE_URL=https://x.invalid/anthropic ANTHROPIC_COMPATIBLE_AUTH_TOKEN=t \
  bash "$STUBDIR/dispatch-review.sh" --runner anthropic-compatible --model x --diff-file "$NOOP" --timeout 2s >/dev/null 2>&1 || true
assert_file_absent "$SENTINEL" "no-endpoint path never calls the sibling resolver"

# ── transport policy: plaintext-private opt-in (v2.35.11) ───────────
# private-range http WITHOUT the opt-in stays not-ready, and says why
out="$(env -i AUTOPILOT_ENDPOINT_Q_URL=http://192.168.1.7:8001 AUTOPILOT_ENDPOINT_Q_TOKEN=t bash "$R" q 2>/dev/null)"; ec=$?
assert_exit_code "$ec" 1 "private http without opt-in → not-ready"
assert_contains "$out" '"transport_optin_required"' "private http without opt-in names the marker"
assert_contains "$out" '"transport_security":""' "not-ready row has empty transport_security"
# WITH the opt-in: ready, disclosed, warned on stderr only
out="$(env -i AUTOPILOT_ENDPOINT_Q_URL=http://192.168.1.7:8001 AUTOPILOT_ENDPOINT_Q_TOKEN=t AUTOPILOT_ENDPOINT_Q_TRANSPORT=plaintext-private bash "$R" q 2>/dev/null)"; ec=$?
assert_exit_code "$ec" 0 "private http with opt-in → ready"
assert_contains "$out" '"transport_security":"plaintext_private"' "opt-in row discloses plaintext_private"
jvalid "$out" && assert_eq ok ok "opt-in JSON valid" || fail "opt-in JSON invalid: $out"
err="$(env -i AUTOPILOT_ENDPOINT_Q_URL=http://192.168.1.7:8001 AUTOPILOT_ENDPOINT_Q_TOKEN=t AUTOPILOT_ENDPOINT_Q_TRANSPORT=plaintext-private bash "$R" q 2>&1 >/dev/null)"
assert_contains "$err" 'PLAINTEXT' "opt-in warns on stderr"
assert_not_contains "$out" 'PLAINTEXT' "warning is not on stdout"
# every other private range + IPv6 ULA/link-local
for u in http://10.0.0.2 http://172.16.0.1:1 http://172.31.255.254/x http://169.254.1.1 http://192.168.0.0 'http://[fd12::1]:8001' 'http://[fe80::1]/' 'http://[fc00:1:2:3:4:5:6:7]/' 'http://[fd00:0:0:0:0:0:0:1]/' 'http://[fd00:1:2:3:4:5:6::]/' 'http://[fd00::]/' 'http://[fd00::1:2:3:4:5:6]/'; do
  out="$(env -i AUTOPILOT_ENDPOINT_Q_URL="$u" AUTOPILOT_ENDPOINT_Q_TOKEN=t AUTOPILOT_ENDPOINT_Q_TRANSPORT=plaintext-private bash "$R" q 2>/dev/null)"; ec=$?
  assert_exit_code "$ec" 0 "opt-in accepts private literal $u"
done
# opt-in does NOT open hostnames, public IPs, 172 outside /12, malformed octets, userinfo tricks
# (round-1 review: zero-padded octets are OCTAL to the URL parser — 172.016.0.1 dials public
#  172.14.0.1 — and loose IPv6 prefixes accepted non-literals such as [fc00:])
for u in http://cuda.local:8001 http://cuda:8001 http://8.8.8.8 http://172.32.0.1 http://172.15.0.1 http://999.168.1.1 'http://192.168.1.5@evil.example/' 'http://user@192.168.1.5/' 'http://[2001:db8::1]/' \
         http://172.016.0.1 http://010.0.0.1 http://192.168.01.1 'http://[fc00:]/' 'http://[fd12:::1]/' 'http://[fd12::1::2]/' 'http://[fd12:1:2:3:4:5:6:7:8]/' 'http://[fd00:1:2:3:4:5:6:7::]/' 'http://[fd00::1:2:3:4:5:6:7]/' 'http://[fd12::1%25eth0]/' 'http://[fdzz::1]/' 'http://[fd12:12345::1]/'; do
  out="$(env -i AUTOPILOT_ENDPOINT_Q_URL="$u" AUTOPILOT_ENDPOINT_Q_TOKEN=t AUTOPILOT_ENDPOINT_Q_TRANSPORT=plaintext-private bash "$R" q 2>/dev/null)"; ec=$?
  assert_exit_code "$ec" 1 "opt-in rejects non-private $u"
  assert_contains "$out" '"transport_private_range_required"' "rejection of $u names the private-range marker"
done
# bogus transport value fails closed even for https
out="$(env -i AUTOPILOT_ENDPOINT_Q_URL=https://glm.example AUTOPILOT_ENDPOINT_Q_TOKEN=t AUTOPILOT_ENDPOINT_Q_TRANSPORT=yolo bash "$R" q 2>/dev/null)"; ec=$?
assert_exit_code "$ec" 1 "invalid transport value → not-ready"
assert_contains "$out" '"transport_value_invalid"' "invalid transport value names the marker"
# disclosure on the always-safe classes, and byte-compat: absent flag still resolves https/loopback
out="$(env -i AUTOPILOT_ENDPOINT_Q_URL=https://glm.example AUTOPILOT_ENDPOINT_Q_TOKEN=t bash "$R" q 2>/dev/null)"
assert_contains "$out" '"transport_security":"tls"' "https discloses tls"
out="$(env -i AUTOPILOT_ENDPOINT_Q_URL=http://127.0.0.1:8001 AUTOPILOT_ENDPOINT_Q_TOKEN=t bash "$R" q 2>/dev/null)"
assert_contains "$out" '"transport_security":"loopback"' "loopback http discloses loopback"
# --list rows carry the field
out="$(env -i AUTOPILOT_ENDPOINT_Q_URL=http://10.0.0.2 AUTOPILOT_ENDPOINT_Q_TOKEN=t AUTOPILOT_ENDPOINT_Q_TRANSPORT=plaintext-private bash "$R" --list 2>/dev/null)"
assert_contains "$out" '"transport_security":"plaintext_private"' "--list discloses transport_security"
# the opt-in is namespace-only: the generic-compatible candidate gets no plaintext story
out="$(env -i ANTHROPIC_COMPATIBLE_BASE_URL=http://10.0.0.2 ANTHROPIC_COMPATIBLE_AUTH_TOKEN=t AUTOPILOT_ENDPOINT_Q_TRANSPORT=plaintext-private bash "$R" q 2>/dev/null)"; ec=$?
assert_exit_code "$ec" 1 "generic-compatible private http stays not-ready (opt-in is namespace-only)"
# dispatch-hetero re-surfaces the disclosure on stderr at dispatch time (resolver stderr is
# discarded there). Run the REAL rail from a throwaway repo with a PATH that has no `claude`:
# the --endpoint block runs before the cc-shim binary precondition, so the notice is printed
# and the run then fails closed uncharged (no engine is ever spawned).
# the env -i rail gets a stub fleet so any fleet read stays off the real hub
# node may live outside /usr/bin (and beside the real `claude`/`fleet`): expose node alone.
DHNODE="$TEST_TMP/node-only"; mkdir -p "$DHNODE"; ln -s "$(command -v node)" "$DHNODE/node"
DHFLEET="$TEST_TMP/fleet-open"; printf '#!/usr/bin/env bash\necho "{\\"status\\":\\"open\\"}"\n' > "$DHFLEET"; chmod +x "$DHFLEET"
DHREPO="$(mktemp -d)"; git -C "$DHREPO" init -q; git -C "$DHREPO" -c user.name=t -c user.email=t@t commit -q --allow-empty -m init
dherr="$(cd "$DHREPO" && env -i AUTOPILOT_ACCOUNTS_DIR="${AUTOPILOT_ACCOUNTS_DIR:-$TEST_TMP/no-accounts}" PATH="$DHNODE:/usr/bin:/bin" HOME="$DHREPO" AUTOPILOT_DATA_CLASS_LANE_MODE=off AUTOPILOT_FLEET_TASK=01M8F07G74HH0N19TG1BPQPE59 FLEET_BIN="$DHFLEET" AUTOPILOT_FLEET_BIN="$DHFLEET" AUTOPILOT_ENDPOINT_Q_URL=http://10.0.0.2:1 AUTOPILOT_ENDPOINT_Q_TOKEN=t AUTOPILOT_ENDPOINT_Q_TRANSPORT=plaintext-private \
  bash "$DH" --runner cc-shim --model m --endpoint q --branch x --prompt-file /dev/null --base HEAD --timeout 1s --context-window off 2>&1 >/dev/null || true)"
assert_contains "$dherr" 'PLAINTEXT to a private-range address' "dispatch-hetero --endpoint prints the plaintext notice on stderr"
# ...and DISPATCH_QUIET (which silences operational chatter) must NOT silence the disclosure
dherrq="$(cd "$DHREPO" && env -i AUTOPILOT_ACCOUNTS_DIR="${AUTOPILOT_ACCOUNTS_DIR:-$TEST_TMP/no-accounts}" PATH="$DHNODE:/usr/bin:/bin" HOME="$DHREPO" AUTOPILOT_DATA_CLASS_LANE_MODE=off AUTOPILOT_FLEET_TASK=01M8F07G74HH0N19TG1BPQPE59 FLEET_BIN="$DHFLEET" AUTOPILOT_FLEET_BIN="$DHFLEET" DISPATCH_QUIET=1 AUTOPILOT_ENDPOINT_Q_URL=http://10.0.0.2:1 AUTOPILOT_ENDPOINT_Q_TOKEN=t AUTOPILOT_ENDPOINT_Q_TRANSPORT=plaintext-private \
  bash "$DH" --runner cc-shim --model m --endpoint q --branch x --prompt-file /dev/null --base HEAD --timeout 1s --context-window off 2>&1 >/dev/null || true)"
assert_contains "$dherrq" 'PLAINTEXT to a private-range address' "DISPATCH_QUIET does not silence the plaintext notice"
assert_not_contains "$dherrq" 'may run for MANY minutes' "DISPATCH_QUIET still silences the operational heads-up"
rm -rf "$DHREPO"

# ── direct-endpoint refusal + legacy drift against the published pool (v2.x) ──
# Fake fleet feed publishes endpoint edge_ep -> a loopback fake gateway. A caller
# env URL for another loopback port is refused; a legacy endpoints.env value only
# drifts. Counters prove the rejected path sends zero outbound requests.
POOL_DIR="$TEST_TMP/directrefuse"
mkdir -p "$POOL_DIR/home/.autopilot" "$POOL_DIR/bin"
cat > "$POOL_DIR/srv.js" <<'JS'
const http = require('http');
const fs = require('fs');
const path = require('path');
const [dir, label] = process.argv.slice(2);
const srv = http.createServer((req, res) => {
  req.resume();
  const f = path.join(dir, `${label}.hits`);
  let n = 0;
  try { n = Number(fs.readFileSync(f, 'utf8')) || 0; } catch (_e) {}
  fs.writeFileSync(f, String(n + 1));
  res.setHeader('content-type', 'application/json');
  res.end('{}');
});
srv.listen(0, '127.0.0.1', () => fs.writeFileSync(path.join(dir, `${label}.port`), String(srv.address().port)));
JS
node "$POOL_DIR/srv.js" "$POOL_DIR" poolgw & POOL_GW_PID=$!
node "$POOL_DIR/srv.js" "$POOL_DIR" pooldirect & POOL_DIRECT_PID=$!
for _i in $(seq 1 100); do
  [ -s "$POOL_DIR/poolgw.port" ] && [ -s "$POOL_DIR/pooldirect.port" ] && break
  sleep 0.05
done
POOL_GW_PORT="$(cat "$POOL_DIR/poolgw.port")"
POOL_DIRECT_PORT="$(cat "$POOL_DIR/pooldirect.port")"
POOL_GW_URL="http://127.0.0.1:$POOL_GW_PORT/gateway"
POOL_DIRECT_URL="http://127.0.0.1:$POOL_DIRECT_PORT/direct"
POOL_FAKE_TOKEN="FAKE-DIRECT-TOKEN-b41f9c"
POOL_LEGACY_TOKEN="FAKE-LEGACY-TOKEN-2e8a77"
node - "$POOL_DIR/feed.json" "$POOL_GW_URL" <<'JS'
const fs = require('fs');
const [out, base] = process.argv.slice(2);
const doc = { schema: 'fleet.model-pool/1', version: 7, generated_at: '2026-12-22T08:00:00Z', roles: {}, engine_rules: [],
  local_engines: [{ id: 'edge-1', model: 'edge-1', state: 'ok', max_concurrency: 4, free: 1,
    dispatch: { endpoint: 'edge_ep', base_url: base, rank: 1, roles: ['implementer'], family: 'meta', aliases: [] } }],
  role_pools: { implementer: { cloud: [], local: [{ runner: 'cc-shim', model: 'edge-1', hint: 'published' }] } } };
fs.writeFileSync(out, JSON.stringify({ entries: [{ name: 'fleet.model-pool', payload: JSON.stringify(doc) }] }));
JS
cat > "$POOL_DIR/bin/fleet" <<EOF
#!/usr/bin/env bash
case "\$1 \$2" in
  "feed show") cat "$POOL_DIR/feed.json" ;;
  "whoami "*) echo '{"address":"testns/build/lane--claude","courier":"build"}' ;;
  *) echo '{"status":"open"}' ;;
esac
EOF
chmod +x "$POOL_DIR/bin/fleet"
echo noop > "$POOL_DIR/noop"
pool_hits() { local f="$POOL_DIR/$1.hits"; if [ -f "$f" ]; then cat "$f"; else printf '0'; fi; }
pool_resolve() { # [ENV=val ...]
  local errf="$POOL_DIR/resolve.err"
  POOL_OUT="$(env -i PATH="$PATH" HOME="$POOL_DIR/home" AUTOPILOT_HOME="$POOL_DIR/home/.autopilot" \
    AUTOPILOT_FLEET_BIN="$POOL_DIR/bin/fleet" AUTOPILOT_ENDPOINTS_ENV="$POOL_DIR/no.env" "$@" \
    bash "$R" edge_ep 2>"$errf")"; POOL_RC=$?
  POOL_ERR="$(cat "$errf")"
}

# (1) process env URL differs in port -> refuse; no URL/token in stderr; JSON marker + source.
pool_resolve AUTOPILOT_ENDPOINT_EDGE_EP_URL="$POOL_DIRECT_URL" AUTOPILOT_ENDPOINT_EDGE_EP_TOKEN="$POOL_FAKE_TOKEN"
assert_exit_code "$POOL_RC" 1 "pool direct env differs: exits 1 (not-ready convention)"
assert_contains "$POOL_OUT" '"ready":false' "pool direct env differs: ready false"
assert_contains "$POOL_OUT" '"direct_endpoint_refused"' "pool direct env differs: missing marker"
assert_contains "$POOL_OUT" '"refused_source":"process-env"' "pool direct env differs: refused_source process-env"
assert_contains "$POOL_OUT" "\"base_url\":\"$POOL_GW_URL\"" "pool direct env differs: roster gateway retained in metadata"
assert_contains "$POOL_ERR" 'direct_endpoint_refused' "pool direct env differs: stderr marker"
assert_contains "$POOL_ERR" 'endpoint=edge_ep' "pool direct env differs: stderr endpoint name"
assert_contains "$POOL_ERR" 'source=process-env' "pool direct env differs: stderr source layer"
assert_contains "$POOL_ERR" 'var=AUTOPILOT_ENDPOINT_EDGE_EP_URL' "pool direct env differs: stderr var name"
assert_contains "$POOL_ERR" 'reason=' "pool direct env differs: stderr reason"
assert_not_contains "$POOL_ERR" "$POOL_DIRECT_URL" "pool direct env differs: stderr hides direct URL"
assert_not_contains "$POOL_OUT$POOL_ERR" "$POOL_FAKE_TOKEN" "pool direct env differs: no fake token in output"
assert_eq "0" "$(pool_hits poolgw)" "pool direct env differs: fake gateway received 0 requests"
assert_eq "0" "$(pool_hits pooldirect)" "pool direct env differs: fake direct server received 0 requests"

# (1b) dispatcher refuses before any engine/pre-probe; result JSON carries marker + source.
DISP_OUT="$(env -i PATH="$PATH" HOME="$POOL_DIR/home" AUTOPILOT_HOME="$POOL_DIR/home/.autopilot" \
  AUTOPILOT_FLEET_BIN="$POOL_DIR/bin/fleet" FLEET_BIN="$POOL_DIR/bin/fleet" \
  AUTOPILOT_ENDPOINTS_ENV="$POOL_DIR/no.env" AUTOPILOT_ACCOUNTS_DIR="$POOL_DIR/noacct" \
  AUTOPILOT_DATA_CLASS_LANE_MODE=off AUTOPILOT_CARD_PREGATE=off AUTOPILOT_HOOK_LOG=off AUTOPILOT_GATE_EVENTS=off \
  AUTOPILOT_FAST_ROOT=off AUTOPILOT_ENDPOINT_EDGE_EP_URL="$POOL_DIRECT_URL" AUTOPILOT_ENDPOINT_EDGE_EP_TOKEN="$POOL_FAKE_TOKEN" \
  bash "$DH" --runner cc-shim --model edge-1 --branch feat/direct-refuse --base HEAD --prompt-file "$POOL_DIR/noop" \
  --endpoint edge_ep --context-window off --no-verify-tip --no-verify-reason test-stub-scores-own-output --no-campaign 2>"$POOL_DIR/disp.err")"; DISP_RC=$?
assert_exit_code "$DISP_RC" 2 "dispatcher direct env differs: precondition/refusal exit"
assert_contains "$DISP_OUT" '"status": "precondition_failed"' "dispatcher direct env differs: precondition_failed JSON"
assert_contains "$DISP_OUT" 'direct_endpoint_refused' "dispatcher direct env differs: JSON error names marker"
assert_contains "$DISP_OUT" 'process-env' "dispatcher direct env differs: JSON error names source layer"
assert_not_contains "$DISP_OUT$(cat "$POOL_DIR/disp.err")" "$POOL_FAKE_TOKEN" "dispatcher direct env differs: no fake token in output"
assert_eq "0" "$(pool_hits poolgw)" "dispatcher direct env differs: fake gateway received 0 requests"
assert_eq "0" "$(pool_hits pooldirect)" "dispatcher direct env differs: fake direct server received 0 requests"

# (1c) negative control: removing the host/port comparison turns the refusal green.
mkdir -p "$POOL_DIR/mut/scripts"
cp -r "$REPO_ROOT/scripts/lib" "$POOL_DIR/mut/scripts/lib"
cp "$REPO_ROOT/scripts/load-endpoints-env.sh" "$POOL_DIR/mut/scripts/load-endpoints-env.sh"
sed_mutant "$R" "$POOL_DIR/mut/scripts/resolve-endpoint.sh" \
  's/if \[ -z "\$_env_hp" \] .*_pool_hp" \]; then/if false; then/' \
  || fail "pool direct-refusal negative control mutation did not apply"
MUT_OUT="$(env -i PATH="$PATH" HOME="$POOL_DIR/home" AUTOPILOT_HOME="$POOL_DIR/home/.autopilot" \
  AUTOPILOT_FLEET_BIN="$POOL_DIR/bin/fleet" AUTOPILOT_ENDPOINTS_ENV="$POOL_DIR/no.env" \
  AUTOPILOT_ENDPOINT_EDGE_EP_URL="$POOL_DIRECT_URL" AUTOPILOT_ENDPOINT_EDGE_EP_TOKEN="$POOL_FAKE_TOKEN" \
  bash "$POOL_DIR/mut/scripts/resolve-endpoint.sh" edge_ep 2>/dev/null)"; MUT_RC=$?
assert_exit_code "$MUT_RC" 0 "NEG pool direct refusal: without comparison it is ready"
assert_contains "$MUT_OUT" '"ready":true' "NEG pool direct refusal: ready true"
assert_not_contains "$MUT_OUT" 'direct_endpoint_refused' "NEG pool direct refusal: marker gone"

# (2) same host+port (path /v1 + trailing slash + scheme case ignored) -> pass silently.
pool_resolve AUTOPILOT_ENDPOINT_EDGE_EP_URL="HTTP://127.0.0.1:${POOL_GW_PORT}/v1/" AUTOPILOT_ENDPOINT_EDGE_EP_TOKEN="$POOL_FAKE_TOKEN"
assert_exit_code "$POOL_RC" 0 "pool same host/port (normalized): ready"
assert_contains "$POOL_OUT" '"ready":true' "pool same host/port (normalized): ready true"
assert_contains "$POOL_OUT" "\"base_url\":\"$POOL_GW_URL\"" "pool same host/port (normalized): roster gateway used"
assert_eq "" "$POOL_ERR" "pool same host/port (normalized): stderr silent"
assert_not_contains "$POOL_OUT" 'direct_endpoint_refused' "pool same host/port (normalized): no refusal marker"

# (3) legacy endpoints.env value differs -> no refusal; gateway used; drift + DRIFT legacy line.
printf 'AUTOPILOT_ENDPOINT_EDGE_EP_URL=%s\nAUTOPILOT_ENDPOINT_EDGE_EP_TOKEN=%s\n' \
  "$POOL_DIRECT_URL" "$POOL_LEGACY_TOKEN" > "$POOL_DIR/legacy.env"
chmod 600 "$POOL_DIR/legacy.env"
POOL_OUT="$(env -i PATH="$PATH" HOME="$POOL_DIR/home" AUTOPILOT_HOME="$POOL_DIR/home/.autopilot" \
  AUTOPILOT_FLEET_BIN="$POOL_DIR/bin/fleet" AUTOPILOT_ENDPOINTS_ENV="$POOL_DIR/legacy.env" \
  bash "$R" edge_ep 2>"$POOL_DIR/legacy.err")"; POOL_RC=$?
POOL_ERR="$(cat "$POOL_DIR/legacy.err")"
assert_exit_code "$POOL_RC" 0 "pool legacy file differs: not refused"
assert_contains "$POOL_OUT" '"ready":true' "pool legacy file differs: ready true"
assert_contains "$POOL_OUT" "\"base_url\":\"$POOL_GW_URL\"" "pool legacy file differs: roster gateway used"
assert_contains "$POOL_OUT" '"drift":["AUTOPILOT_ENDPOINT_EDGE_EP_URL"]' "pool legacy file differs: drift names key"
assert_not_contains "$POOL_OUT" 'direct_endpoint_refused' "pool legacy file differs: no refusal marker"
assert_contains "$POOL_ERR" 'DRIFT AUTOPILOT_ENDPOINT_EDGE_EP_URL' "pool legacy file differs: stderr DRIFT names key"
assert_contains "$POOL_ERR" 'source=legacy-file' "pool legacy file differs: stderr DRIFT names legacy source"
assert_not_contains "$POOL_ERR" "$POOL_DIRECT_URL" "pool legacy file differs: stderr hides legacy URL"
assert_not_contains "$POOL_OUT$POOL_ERR" "$POOL_LEGACY_TOKEN" "pool legacy file differs: no fake token in output"

# (3b) legacy file with same host/port -> silent pass, no drift entry.
printf 'AUTOPILOT_ENDPOINT_EDGE_EP_URL=%s\nAUTOPILOT_ENDPOINT_EDGE_EP_TOKEN=%s\n' \
  "HTTP://127.0.0.1:${POOL_GW_PORT}/v1/" "$POOL_LEGACY_TOKEN" > "$POOL_DIR/legacy-same.env"
chmod 600 "$POOL_DIR/legacy-same.env"
POOL_OUT="$(env -i PATH="$PATH" HOME="$POOL_DIR/home" AUTOPILOT_HOME="$POOL_DIR/home/.autopilot" \
  AUTOPILOT_FLEET_BIN="$POOL_DIR/bin/fleet" AUTOPILOT_ENDPOINTS_ENV="$POOL_DIR/legacy-same.env" \
  bash "$R" edge_ep 2>"$POOL_DIR/legacy-same.err")"; POOL_RC=$?
POOL_ERR="$(cat "$POOL_DIR/legacy-same.err")"
assert_exit_code "$POOL_RC" 0 "pool legacy same host/port: ready"
assert_contains "$POOL_OUT" '"drift":[]' "pool legacy same host/port: no drift"
assert_eq "" "$POOL_ERR" "pool legacy same host/port: stderr silent"

# (4) no roster row and no managed endpoint -> unchanged behavior (no marker / source field).
PLAIN_OUT="$(env -i PATH="$PATH" HOME="$POOL_DIR/home" AUTOPILOT_HOME="$POOL_DIR/home/.autopilot" \
  AUTOPILOT_FLEET_BIN="$POOL_DIR/bin/fleet" AUTOPILOT_ENDPOINTS_ENV="$POOL_DIR/no.env" \
  AUTOPILOT_ENDPOINT_PLAIN_EP_URL="https://plain.example.invalid/anthropic" \
  AUTOPILOT_ENDPOINT_PLAIN_EP_TOKEN="$POOL_FAKE_TOKEN" \
  bash "$R" plain_ep 2>"$POOL_DIR/plain.err")"; PLAIN_RC=$?
assert_exit_code "$PLAIN_RC" 0 "unlisted endpoint: namespace resolution unchanged"
assert_contains "$PLAIN_OUT" '"ready":true' "unlisted endpoint: ready true"
assert_not_contains "$PLAIN_OUT" 'direct_endpoint_refused' "unlisted endpoint: no refusal marker"
assert_not_contains "$PLAIN_OUT" 'refused_source' "unlisted endpoint: no refused_source field"
assert_eq "" "$(cat "$POOL_DIR/plain.err")" "unlisted endpoint: stderr silent"

# (5) inherited legacy provenance survives a child load: no refusal, DRIFT reported.
INHERIT_ENV="$POOL_DIR/inherit.env"
printf 'AUTOPILOT_ENDPOINT_EDGE_EP_URL=%s\nAUTOPILOT_ENDPOINT_EDGE_EP_TOKEN=%s\n' \
  "$POOL_DIRECT_URL" "$POOL_LEGACY_TOKEN" > "$INHERIT_ENV"
chmod 600 "$INHERIT_ENV"
INH_OUT="$(env -i PATH="$PATH" HOME="$POOL_DIR/home" AUTOPILOT_HOME="$POOL_DIR/home/.autopilot" \
  AUTOPILOT_FLEET_BIN="$POOL_DIR/bin/fleet" AUTOPILOT_ENDPOINTS_ENV="$INHERIT_ENV" bash -c '
    . "$1/load-endpoints-env.sh" || exit 99
    autopilot_load_endpoints_env >/dev/null 2>&1 || exit 98
    autopilot_load_endpoints_env >/dev/null 2>&1 || exit 97
    bash "$1/resolve-endpoint.sh" edge_ep
  ' _ "$REPO_ROOT/scripts" 2>"$POOL_DIR/inherit.err")"; INH_RC=$?
INH_ERR="$(cat "$POOL_DIR/inherit.err")"
assert_exit_code "$INH_RC" 0 "inherited legacy: resolve child not refused"
assert_contains "$INH_OUT" '"ready":true' "inherited legacy: resolve child ready"
assert_contains "$INH_OUT" '"drift":["AUTOPILOT_ENDPOINT_EDGE_EP_URL"]' "inherited legacy: drift names key"
assert_not_contains "$INH_OUT" 'direct_endpoint_refused' "inherited legacy: no refusal marker"
assert_contains "$INH_ERR" 'DRIFT AUTOPILOT_ENDPOINT_EDGE_EP_URL' "inherited legacy: stderr DRIFT names key"
assert_contains "$INH_ERR" 'source=legacy-file' "inherited legacy: stderr DRIFT names source"
assert_not_contains "$INH_OUT$INH_ERR" "$POOL_LEGACY_TOKEN" "inherited legacy: no token leak"

# unreachable roster feed for the dispatch-child check (stops at pre-probe, no worktree)
node - "$POOL_DIR/feed-unreach.json" "http://127.0.0.1:9/gateway" <<'JS'
const fs = require('fs');
const [out, base] = process.argv.slice(2);
const doc = { schema: 'fleet.model-pool/1', version: 7, generated_at: '2026-12-22T08:00:00Z', roles: {}, engine_rules: [],
  local_engines: [{ id: 'edge-1', model: 'edge-1', state: 'ok', max_concurrency: 4, free: 1,
    dispatch: { endpoint: 'edge_ep', base_url: base, rank: 1, roles: ['implementer'], family: 'meta', aliases: [] } }],
  role_pools: { implementer: { cloud: [], local: [{ runner: 'cc-shim', model: 'edge-1', hint: 'published' }] } } };
fs.writeFileSync(out, JSON.stringify({ entries: [{ name: 'fleet.model-pool', payload: JSON.stringify(doc) }] }));
JS
mkdir -p "$POOL_DIR/bin-unreach"
cat > "$POOL_DIR/bin-unreach/fleet" <<EOF
#!/usr/bin/env bash
case "\$1 \$2" in
  "feed show") cat "$POOL_DIR/feed-unreach.json" ;;
  "whoami "*) echo '{"address":"testns/build/lane--claude","courier":"build"}' ;;
  *) echo '{"status":"open"}' ;;
esac
EOF
chmod +x "$POOL_DIR/bin-unreach/fleet"
INH_DISP_OUT="$(timeout 20 env -i PATH="$PATH" HOME="$POOL_DIR/home" AUTOPILOT_HOME="$POOL_DIR/home/.autopilot" \
  AUTOPILOT_FLEET_BIN="$POOL_DIR/bin-unreach/fleet" FLEET_BIN="$POOL_DIR/bin-unreach/fleet" \
  AUTOPILOT_ENDPOINTS_ENV="$INHERIT_ENV" AUTOPILOT_ACCOUNTS_DIR="$POOL_DIR/noacct" \
  AUTOPILOT_DATA_CLASS_LANE_MODE=off AUTOPILOT_CARD_PREGATE=off AUTOPILOT_HOOK_LOG=off AUTOPILOT_GATE_EVENTS=off \
  AUTOPILOT_FAST_ROOT=off bash -c '
    . "$1/load-endpoints-env.sh" || exit 99
    autopilot_load_endpoints_env >/dev/null 2>&1 || exit 98
    bash "$1/dispatch-hetero.sh" --runner cc-shim --model edge-1 --branch feat/inherit-drift --base HEAD \
      --prompt-file "$2" --endpoint edge_ep --context-window off --no-verify-tip --no-verify-reason test-stub-scores-own-output --no-campaign
  ' _ "$REPO_ROOT/scripts" "$POOL_DIR/noop" 2>&1)"; INH_DISP_RC=$?
assert_not_contains "$INH_DISP_OUT" 'direct_endpoint_refused' "inherited legacy: dispatch child not refused"
assert_contains "$INH_DISP_OUT" 'DRIFT AUTOPILOT_ENDPOINT_EDGE_EP_URL' "inherited legacy: dispatch reports DRIFT"
assert_contains "$INH_DISP_OUT" 'source=legacy-file' "inherited legacy: dispatch DRIFT names source"

# (5b) negative control: removing retained provenance makes the dispatch refusal fire.
mkdir -p "$POOL_DIR/mut-inherit/scripts"
cp -r "$REPO_ROOT/scripts/lib" "$POOL_DIR/mut-inherit/scripts/lib"
sed_mutant "$REPO_ROOT/scripts/load-endpoints-env.sh" "$POOL_DIR/mut-inherit/scripts/load-endpoints-env.sh" \
  's|_AE_RETAINED="$out"|_AE_RETAINED=""|' \
  || fail "inherited legacy negative control mutation did not apply"
cp "$REPO_ROOT/scripts/dispatch-hetero.sh" "$POOL_DIR/mut-inherit/scripts/dispatch-hetero.sh"
cp "$REPO_ROOT/scripts/resolve-endpoint.sh" "$POOL_DIR/mut-inherit/scripts/resolve-endpoint.sh"
MUT_INH_OUT="$(timeout 20 env -i PATH="$PATH" HOME="$POOL_DIR/home" AUTOPILOT_HOME="$POOL_DIR/home/.autopilot" \
  AUTOPILOT_FLEET_BIN="$POOL_DIR/bin-unreach/fleet" FLEET_BIN="$POOL_DIR/bin-unreach/fleet" \
  AUTOPILOT_ENDPOINTS_ENV="$INHERIT_ENV" AUTOPILOT_ACCOUNTS_DIR="$POOL_DIR/noacct" \
  AUTOPILOT_DATA_CLASS_LANE_MODE=off AUTOPILOT_CARD_PREGATE=off AUTOPILOT_HOOK_LOG=off AUTOPILOT_GATE_EVENTS=off \
  AUTOPILOT_FAST_ROOT=off bash -c '
    . "$1/load-endpoints-env.sh" || exit 99
    autopilot_load_endpoints_env >/dev/null 2>&1 || exit 98
    bash "$1/dispatch-hetero.sh" --runner cc-shim --model edge-1 --branch feat/inherit-drift --base HEAD \
      --prompt-file "$2" --endpoint edge_ep --context-window off --no-verify-tip --no-verify-reason test-stub-scores-own-output --no-campaign
  ' _ "$POOL_DIR/mut-inherit/scripts" "$POOL_DIR/noop" 2>&1)"; MUT_INH_RC=$?
assert_contains "$MUT_INH_OUT" 'direct_endpoint_refused' "NEG inherited legacy: without retention dispatch refuses"
assert_not_contains "$MUT_INH_OUT" 'DRIFT AUTOPILOT_ENDPOINT_EDGE_EP_URL' "NEG inherited legacy: no DRIFT when direct refusal fires"
MUT_RES_OUT="$(env -i PATH="$PATH" HOME="$POOL_DIR/home" AUTOPILOT_HOME="$POOL_DIR/home/.autopilot" \
  AUTOPILOT_FLEET_BIN="$POOL_DIR/bin/fleet" AUTOPILOT_ENDPOINTS_ENV="$INHERIT_ENV" bash -c '
    . "$1/load-endpoints-env.sh" || exit 99
    autopilot_load_endpoints_env >/dev/null 2>&1 || exit 98
    autopilot_load_endpoints_env >/dev/null 2>&1 || exit 97
    bash "$1/resolve-endpoint.sh" edge_ep
  ' _ "$POOL_DIR/mut-inherit/scripts" 2>"$POOL_DIR/mut-inherit.err")"; MUT_RES_RC=$?
assert_exit_code "$MUT_RES_RC" 1 "NEG inherited legacy: without retention resolve child refuses"
assert_contains "$MUT_RES_OUT" '"direct_endpoint_refused"' "NEG inherited legacy: resolver names direct_endpoint_refused"

# (6) kimi direct refusal is not masked by the kimi-roster branch.
KIMI_STUB="$TEST_TMP/kimi-direct-stub"; rm -rf "$KIMI_STUB"; mkdir -p "$KIMI_STUB"
for _entry in "$REPO_ROOT/scripts"/*; do
  _base="$(basename "$_entry")"
  [ "$_base" = "resolve-endpoint.sh" ] && continue
  [ "$_base" = "dispatch-hetero.sh" ] && continue
  ln -s "$_entry" "$KIMI_STUB/$_base"
done
cp "$DH" "$KIMI_STUB/dispatch-hetero.sh"
cat > "$KIMI_STUB/resolve-endpoint.sh" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' '{"name":"kimi","base_url":"","base_url_source":"none","token_env":"AUTOPILOT_ENDPOINT_KIMI_TOKEN","token_present":false,"token_source":"","token_file_error":"","url_safe":false,"transport_security":"","ready":false,"missing":["direct_endpoint_refused"],"source":"","endpoint_source":"legacy","drift":[],"refused_source":"process-env"}'
exit 1
EOF
chmod +x "$KIMI_STUB/resolve-endpoint.sh"
KIMI_HOME="$TEST_TMP/kimi-home"; mkdir -p "$KIMI_HOME"
KIMI_REPO="$TEST_TMP/kimi-gate-repo"; rm -rf "$KIMI_REPO"; mkdir -p "$KIMI_REPO"
git -C "$KIMI_REPO" init -q -b develop
git -C "$KIMI_REPO" config user.name t
git -C "$KIMI_REPO" config user.email t@t
git -C "$KIMI_REPO" remote add origin https://github.com/cookys/autopilot.git
printf 'fixture source marker\n' > "$KIMI_REPO/source.txt"
git -C "$KIMI_REPO" add source.txt
git -C "$KIMI_REPO" commit -q -m base
kimi_run() { # <dispatch-script>
  local script="$1"
  (cd "$KIMI_REPO" && env -i PATH="$PATH" HOME="$KIMI_HOME" AUTOPILOT_ENDPOINTS_ENV="$TEST_TMP/no-kimi.env" \
    AUTOPILOT_FLEET_BIN="$POOL_DIR/bin/fleet" FLEET_BIN="$POOL_DIR/bin/fleet" \
    AUTOPILOT_CN_WORK_TIER=T0 \
    AUTOPILOT_ACCOUNTS_DIR="$POOL_DIR/noacct" AUTOPILOT_DATA_CLASS_LANE_MODE=off AUTOPILOT_CARD_PREGATE=off \
    AUTOPILOT_HOOK_LOG=off AUTOPILOT_GATE_EVENTS=off AUTOPILOT_FAST_ROOT=off \
    bash "$script" --runner cc-shim --model kimi-for-coding --branch feat/kimi-direct \
      --base HEAD --prompt-file "$POOL_DIR/noop" --endpoint kimi --context-window off --no-verify-tip --no-verify-reason test-stub-scores-own-output --no-campaign 2>&1)
}
KIMI_OUT="$(kimi_run "$KIMI_STUB/dispatch-hetero.sh")"; KIMI_RC=$?
assert_exit_code "$KIMI_RC" 2 "kimi direct refusal: precondition exit"
assert_contains "$KIMI_OUT" 'direct_endpoint_refused' "kimi direct refusal: reason names marker"
assert_contains "$KIMI_OUT" 'source=process-env' "kimi direct refusal: reason names source"
assert_not_contains "$KIMI_OUT" 'not in the endpoint roster' "kimi direct refusal: not masked by roster branch"
assert_not_contains "$KIMI_OUT" 'cn_model_dispatch_barred' "kimi direct refusal: CN gate passed"
assert_not_contains "$KIMI_OUT" 'bad_feed_json' "kimi direct refusal: fake list formatted"
sed_mutant "$DH" "$KIMI_STUB/dispatch-hetero-mut.sh" \
  's|if \[ "\$_ep_rc" -ne 0 \] && \[\[|if [ "$_ep_rc" -ne 0 ] \&\& [ "$ENDPOINT" != "kimi" ] \&\& [[|' \
  || fail "kimi direct refusal negative control mutation did not apply"
KIMI_MUT_OUT="$(kimi_run "$KIMI_STUB/dispatch-hetero-mut.sh")"; KIMI_MUT_RC=$?
assert_exit_code "$KIMI_MUT_RC" 2 "NEG kimi direct refusal: precondition exit"
assert_contains "$KIMI_MUT_OUT" 'not in the endpoint roster' "NEG kimi direct refusal: kimi branch masks refusal"
assert_not_contains "$KIMI_MUT_OUT" 'direct_endpoint_refused' "NEG kimi direct refusal: direct marker masked"

kill "$POOL_GW_PID" "$POOL_DIRECT_PID" 2>/dev/null || true
wait "$POOL_GW_PID" "$POOL_DIRECT_PID" 2>/dev/null || true

finalize_test
