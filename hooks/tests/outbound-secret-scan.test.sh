# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
export AUTOPILOT_TEST_CN_GATE_OFF=1  # cn-model gate: sentinel dispatch tests carry no Size/Role/Scope
unset AUTOPILOT_TOKEN_SEAT AUTOPILOT_SESSION_ID
# hooks/tests/outbound-secret-scan.test.sh
# scripts/lib/outbound-secret-scan.js + its wiring in dispatch-review.sh / dispatch-author.sh.
# Every fake token is built at runtime so no fixture in the repo looks like a real credential.
# Nothing real is sent: runners are stubs that touch a sentinel when invoked.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host

SCAN="$REPO_ROOT/scripts/lib/outbound-secret-scan.js"
export AUTOPILOT_OUTBOUND_SCAN_ALLOW="$TEST_TMP/allow-none"   # absent file: empty allowlist
# This host has no user namespaces, so the bwrap probe in nonclaude-home-deny.sh
# fails (before the scan in dispatch-hetero.sh, after it in dispatch-review.sh).
# That refusal happens instead of / before the stub runner is invoked, so the
# sentinel files the dispatch tests assert on are never created and the hetero
# reason never names the outbound_secret category. Disable the deny sandbox
# for this test file: the tests exercise the secret scan itself, not the sandbox.
export AUTOPILOT_NONCLAUDE_HOME_DENY=0

rep() { head -c "$2" < /dev/zero | tr '\0' "$1"; }   # rep CHAR COUNT

# Fake tokens (runtime-built)
GHP="gh""p_$(rep a 36)"
SKP="s""k-$(rep b 24)"
XOX="xo""xb-$(rep 1 12)-$(rep c 12)"
PEM="-----BEGIN ""RSA PRIVATE KEY-----"
BEARER="Bearer $(rep Q 30)"
# Long runs must look random (a repeated-character filler is not a key): sha256 hex chained 9x = 576 hex chars.
LONGHEX="$(for i in 1 2 3 4 5 6 7 8 9; do printf '%s' "$i" | sha256sum | cut -c1-64; done | tr -d '\n')"
LONGB64="$(printf '%s' "$LONGHEX" | base64 -w0 | tr -d '=')"
NUMS="$(seq -s, 1 70)"
KEY44="$(rep A 20)$(rep 5 22)z="            # 43 chars + '=' with digits

run_scan() { # run_scan NAME CONTENT [expected_category]
  local f="$TEST_TMP/p-$1.txt"
  printf 'line one\n%s\nline three\n' "$2" > "$f"
  SCAN_OUT="$(node "$SCAN" "$f" 2>&1)"; SCAN_RC=$?
}

check_hit() { # check_hit NAME CONTENT CATEGORY TOKEN
  run_scan "$1" "$2"
  assert_eq "1" "$SCAN_RC" "$1: exit 1"
  assert_contains "$SCAN_OUT" ":2: $3" "$1: category $3 at line 2"
  [ -z "$4" ] || assert_not_contains "$SCAN_OUT" "$4" "$1: matched text must not be printed"
}

check_hit pem "$PEM" pem_key "$PEM"
check_hit bearer "Authorization: $BEARER" bearer_token "$BEARER"
check_hit ghp "x=$GHP" token_prefix "$GHP"
check_hit sk "x=$SKP" token_prefix "$SKP"
check_hit xox "x=$XOX" token_prefix "$XOX"
check_hit b64 "$LONGB64" long_base64 "$LONGB64"
check_hit hex "$LONGHEX" long_hex "$LONGHEX"
check_hit nums "[$NUMS]" number_run "$NUMS"
check_hit key32 "key: $KEY44" b64_key32 "$KEY44"

# filler is not a key: a 150000-char repeated-letter run (padding / size tests) is clean ...
run_scan filler "$(rep y 150000)"; assert_eq "0" "$SCAN_RC" "repeated-letter filler: clean"
run_scan filler-hex "$(rep a 600)"; assert_eq "0" "$SCAN_RC" "repeated-hex filler: clean"
# ... but random key material hidden inside filler is still a hit (negative control)
run_scan filler-key "$(rep y 5000)${LONGHEX}$(rep y 5000)"; assert_eq "1" "$SCAN_RC" "random key inside filler: hit"
assert_contains "$SCAN_OUT" ":2: " "random key inside filler: reported at its line"
# negative control: a fake AWS-shaped key (AKIA + 16 capitals, synthetic) in plain text
run_scan akia "k=AK""IA$(rep Q 16)"; assert_eq "1" "$SCAN_RC" "fake AWS-shaped key: hit"
assert_contains "$SCAN_OUT" "token_prefix" "fake AWS-shaped key: token_prefix"

# scripts/ copied without hooks/: no crash into "unreadable"; local shapes still scan, stderr says the prefix list is skipped
NOH="$TEST_TMP/nohooks/scripts/lib"; mkdir -p "$NOH"; cp "$SCAN" "$NOH/"
printf 'plain text\n' > "$TEST_TMP/nh-clean.txt"; NH_OUT="$(node "$NOH/outbound-secret-scan.js" "$TEST_TMP/nh-clean.txt" 2>&1)"
assert_eq "0" "$?" "copy without hooks/: clean file exits 0, not unreadable"
assert_contains "$NH_OUT" "token-prefix list skipped" "copy without hooks/: stderr names the missing list"
printf '%s\n' "$LONGHEX" > "$TEST_TMP/nh-key.txt"; node "$NOH/outbound-secret-scan.js" "$TEST_TMP/nh-key.txt" >/dev/null 2>&1
assert_eq "1" "$?" "copy without hooks/: a random long run is still a hit"

# 63 numbers is not a run; 64 is
run_scan nums63 "$(seq -s, 1 63)"; assert_eq "0" "$SCAN_RC" "63 numbers: clean"
run_scan nums64 "$(seq -s, 1 64)"; assert_eq "1" "$SCAN_RC" "64 numbers: hit"

# binary (NUL / invalid UTF-8): scanned as latin1, passes when clean, one stderr reason line; only a missing file is unreadable
printf 'ab\0cd\n' > "$TEST_TMP/nul.txt"; BIN_OUT="$(node "$SCAN" "$TEST_TMP/nul.txt" 2>&1)"
assert_eq "0" "$?" "NUL input: clean binary passes (exit 0)"
assert_contains "$BIN_OUT" "binary payload" "NUL input: one reason line on stderr"
printf 'ab\xff\xfecd\n' > "$TEST_TMP/bad8.txt"; node "$SCAN" "$TEST_TMP/bad8.txt" >/dev/null 2>&1
assert_eq "0" "$?" "non-UTF-8 input: clean binary passes (exit 0)"
# negative control: a fake AWS-shaped key (AKIA + 16 capitals, synthetic) hidden inside a binary payload is still a hit
{ printf '\x89PNG\r\n\x1a\n\0\0\0\rIHDR'; printf 'AK''IA%s' "$(rep Q 16)"; printf '\0\xff\xfe'; } > "$TEST_TMP/png-key.bin"
BK_OUT="$(node "$SCAN" "$TEST_TMP/png-key.bin" 2>&1)"; assert_eq "1" "$?" "binary payload with a fake AWS-shaped key: still a hit"
assert_contains "$BK_OUT" "token_prefix" "binary payload: category token_prefix"
node "$SCAN" "$TEST_TMP/missing.txt" >/dev/null 2>&1
assert_eq "2" "$?" "missing file: exit 2"

# --- replay of alfred's 7 audit hits (synthetic shapes) ---
# A x4: 43-char letters-only camelCase identifier (8 humps) -> NOT a hit
IDENT="fooBarBazQuxQuuxCorgeGraultGarplyWaldoFredPlugh"; IDENT="${IDENT:0:43}"
assert_eq "43" "${#IDENT}" "A: identifier is 43 chars"
run_scan identA "fun \`$IDENT\`() = runTest { }"
assert_eq "0" "$SCAN_RC" "A: letters-only 43-char identifier is not a hit"
# B x1: 43 'A' + '=' in a JSON wg_pubkey field -> NOT a hit
run_scan pubB "{\"wg_pubkey\": \"$(rep A 43)=\"}"
assert_eq "0" "$SCAN_RC" "B: all-A pubkey placeholder is not a hit"
# C x2: 44-char mixed-case base64 with digits ending '=' in a nonce field -> HIT; allowlisted token -> clean
NONCE_TOK="Ab3dEf6hIj9lMn2pQr5tUv8xYz1BcDeFgHiJkLmNoPq"; NONCE_TOK="${NONCE_TOK:0:43}="
assert_eq "44" "${#NONCE_TOK}" "C: nonce token is 44 chars"
run_scan nonceC "{\"nonce\": \"$NONCE_TOK\"}"
assert_eq "1" "$SCAN_RC" "C: nonce-shaped key is a hit"
assert_contains "$SCAN_OUT" ":2: b64_key32" "C: category b64_key32"
assert_not_contains "$SCAN_OUT" "$NONCE_TOK" "C: token text never printed"
TOKSHA="$(printf '%s' "$NONCE_TOK" | sha256sum | cut -d' ' -f1)"
printf '# known-public vector\n%s b64_key32 public test nonce\n' "$TOKSHA" > "$TEST_TMP/allow-c"
AUTOPILOT_OUTBOUND_SCAN_ALLOW="$TEST_TMP/allow-c" node "$SCAN" "$TEST_TMP/p-nonceC.txt" >/dev/null 2>&1
assert_eq "0" "$?" "C: allowlisted token sha is clean"
# the allowlist covers the token only: a second, different key in the same file still hits
printf 'x\n%s\n%s\n' "$NONCE_TOK" "k: $KEY44" > "$TEST_TMP/p-two.txt"
AUTOPILOT_OUTBOUND_SCAN_ALLOW="$TEST_TMP/allow-c" node "$SCAN" "$TEST_TMP/p-two.txt" >/dev/null 2>&1
assert_eq "1" "$?" "allowlist is per token, rest of file stays scanned"
# wrong category in the allowlist does not exempt
printf '%s long_hex wrong category\n' "$TOKSHA" > "$TEST_TMP/allow-wrong"
AUTOPILOT_OUTBOUND_SCAN_ALLOW="$TEST_TMP/allow-wrong" node "$SCAN" "$TEST_TMP/p-nonceC.txt" >/dev/null 2>&1
assert_eq "1" "$?" "allowlist entry for another category does not exempt"

# Allowlisted token A and a different token B on the SAME line: B is still a hit.
GHP_B="gh""p_$(rep b 36)"
GHP_SHA="$(printf '%s' "$GHP" | sha256sum | cut -d' ' -f1)"
printf '%s token_prefix public test vector\n' "$GHP_SHA" > "$TEST_TMP/allow-ab"
printf 'pair %s %s\n' "$GHP" "$GHP_B" > "$TEST_TMP/p-ab.txt"
AB_OUT="$(AUTOPILOT_OUTBOUND_SCAN_ALLOW="$TEST_TMP/allow-ab" node "$SCAN" "$TEST_TMP/p-ab.txt" 2>&1)"; AB_RC=$?
assert_eq "1" "$AB_RC" "same line: allowlisted A does not hide B"
assert_contains "$AB_OUT" ":1: token_prefix" "same line: B is token_prefix"
assert_not_contains "$AB_OUT" "$GHP" "same line: token A not printed"
assert_not_contains "$AB_OUT" "$GHP_B" "same line: token B not printed"

# --- dispatch-review.sh: fake ghp_ token in the diff -> refused, stub never invoked ---
REVIEW_STUB="$TEST_TMP/review-stub.sh"
cat > "$REVIEW_STUB" <<'EOF'
#!/usr/bin/env bash
touch "$SENTINEL"
exit 0
EOF
chmod +x "$REVIEW_STUB"
export SENTINEL="$TEST_TMP/sentinel"
printf 'diff --git a/x.js b/x.js\n--- a/x.js\n+++ b/x.js\n@@ -1 +1 @@\n-const a = 1\n+const a = "%s"\n' "$GHP" > "$TEST_TMP/leak.diff"
rm -f "$SENTINEL"
RV_OUT="$(DISPATCH_QUIET=1 bash "$REPO_ROOT/scripts/dispatch-review.sh" --runner codex --model gpt-test --diff-file "$TEST_TMP/leak.diff" --bin "$REVIEW_STUB" 2>&1)"; RV_RC=$?
assert_neq "0" "$RV_RC" "review: leaked token refuses the dispatch"
assert_file_absent "$SENTINEL" "review: stub runner never invoked"
# The refusal names the sent file (差異檔), the hit line IN that assembled prompt file, and the
# rule — and no rule name sits after an ASCII `outbound_secret: ` key (output maskers treat that
# shape as key-value and masked the rule name to ***).
assert_contains "$RV_OUT" "outbound_secret：送出檔（差異檔）" "review: reason names the sent file (差異檔)"
assert_contains "$RV_OUT" "行: token_prefix" "review: reason carries 第 N 行: 規則名"
assert_not_contains "$RV_OUT" "outbound_secret: " "review: no key-value shaped outbound_secret prefix"
assert_not_contains "$RV_OUT" "$GHP" "review: token text not in output"

# regression: a clean diff of padding filler (150000 repeated letters) reaches the runner, a PNG-bearing prompt too
printf 'diff --git a/p b/p\n+%s\n' "$(rep y 150000)" > "$TEST_TMP/filler.diff"
rm -f "$SENTINEL"
DISPATCH_QUIET=1 bash "$REPO_ROOT/scripts/dispatch-review.sh" --runner codex --model gpt-test --diff-file "$TEST_TMP/filler.diff" --bin "$REVIEW_STUB" >/dev/null 2>&1
assert_file_exists "$SENTINEL" "review: filler diff is not refused, stub runner invoked"

# --- dispatch-author.sh: same ---
printf 'Write a config. Use this token: %s\n' "$GHP" > "$TEST_TMP/leak-prompt.txt"
rm -f "$SENTINEL"
AU_OUT="$(DISPATCH_QUIET=1 bash "$REPO_ROOT/scripts/dispatch-author.sh" --runner codex --model gpt-test --prompt-file "$TEST_TMP/leak-prompt.txt" --bin "$REVIEW_STUB" 2>&1)"; AU_RC=$?
assert_eq "3" "$AU_RC" "author: leaked token is runner_failed (exit 3)"
assert_file_absent "$SENTINEL" "author: stub runner never invoked"
assert_contains "$AU_OUT" "\"status\": \"runner_failed\"" "author: status runner_failed"
# codex keeps exact prompt bytes: the fake token sits on line 1 of the scanned file
assert_contains "$AU_OUT" "outbound_secret：送出檔（任務書）第 1 行: token_prefix" "author: reason names 任務書, line 1 and the rule"
assert_not_contains "$AU_OUT" "outbound_secret: " "author: no key-value shaped outbound_secret prefix"
assert_not_contains "$AU_OUT" "$GHP" "author: token text not in output"

# 規則名過輸出遮罩後仍看得見：the actual refusal, run through the same mask the
# secret-output-redact hook applies to Bash tool output, keeps 第 N 行: 規則名.
AU_MASKED="$(printf '%s' "$AU_OUT" | node -e '
  let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
    try { const { redactOutput } = require(process.argv[1]); process.stdout.write(redactOutput(s)); } catch (e) { process.exit(1); }
  });' "$REPO_ROOT/hooks/_shared/secret-patterns.js")"
assert_contains "$AU_MASKED" "第 1 行: token_prefix" "author: rule name survives the output mask"

# --- dispatch-hetero.sh: brief with a fake token is a no-spawn failure; stub never runs ---
# The guarded PATH below leads with the stub dir and never contains a whole bin dir: the
# host's real engine CLIs (fleet, claude, codex, grok, agy) can live in the same bin dir as
# node. NODE_ONLY holds only the symlinks the hetero rail needs (node, git, bash) and
# `fleet` resolves to the tripwire fake, which records argv and exits 1 — the end-of-suite
# check reds on any record. /usr/bin:/bin stay as the original backstop.
HETERO="$REPO_ROOT/scripts/dispatch-hetero.sh"
HSTUB_DIR="$TEST_TMP/hetero-path"
mkdir -p "$HSTUB_DIR"
cat > "$HSTUB_DIR/grok" <<'EOF'
#!/usr/bin/env bash
touch "$SENTINEL"
exit 0
EOF
chmod +x "$HSTUB_DIR/grok"
NODE_ONLY="$TEST_TMP/node-only"
mkdir -p "$NODE_ONLY"
ln -s "$(command -v node)" "$NODE_ONLY/node"
ln -s "$(command -v git)" "$NODE_ONLY/git"
ln -s "$(command -v bash)" "$NODE_ONLY/bash"
FAKE_FLEET_DIR="$TEST_TMP/fake-fleet"
FLEET_TRIPWIRE_LOG="$TEST_TMP/fleet-tripwire.log"
mkdir -p "$FAKE_FLEET_DIR"
cat > "$FAKE_FLEET_DIR/fleet" <<STUB
#!/usr/bin/env bash
{ printf 'tripwire:'; printf ' <%s>' "\$@"; printf '\n'; } >> "$FLEET_TRIPWIRE_LOG"
echo FLEET-TRIPWIRE-MARKER
exit 1
STUB
chmod +x "$FAKE_FLEET_DIR/fleet"
_keep_path="$FAKE_FLEET_DIR:$NODE_ONLY:/usr/bin:/bin"
HREPO="$TEST_TMP/hetero-repo"
mkdir -p "$HREPO"
git -C "$HREPO" init -q -b develop
git -C "$HREPO" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
printf 'Write a config. Use this token: %s\n' "$GHP" > "$TEST_TMP/hetero-leak.txt"
rm -f "$SENTINEL"
# Fleet-Task and the CN gate run before the scan. A clean shell has no open task,
# so the rail used to die as missing Fleet-Task and the category never appeared.
# probe-* is the documented bin-stub/caller exemption; this case is about the scan.
HT_OUT="$(cd "$HREPO" && env -u AUTOPILOT_GROK_EFFORT_PROBE \
  -u AUTOPILOT_FLEET_TASK -u AUTOPILOT_UPSTREAM_TASK_ID -u AUTOPILOT_PARENT_RUN_ID \
  -u AUTOPILOT_ROOT_RUN_ID \
  AUTOPILOT_DISPATCH_ROLE=probe-outbound-secret-scan \
  AUTOPILOT_TEST_CN_GATE_OFF=1 FLEET_BIN="$FLEET_SENTINEL_DIR/fleet" \
  AUTOPILOT_FLEET_BIN="$FLEET_SENTINEL_DIR/fleet" \
  DISPATCH_QUIET=1 PATH="$HSTUB_DIR:$_keep_path" \
  bash "$HETERO" --no-verify-tip --runner grok --model grok-test \
  --grok-bin "$HSTUB_DIR/grok" --prompt-file "$TEST_TMP/hetero-leak.txt" \
  --branch hands/outbound-scan --context-window off \
  --scaffold-tier off --skill-mode off 2>&1)"; HT_RC=$?
assert_eq "2" "$HT_RC" "hetero: leaked token is precondition_failed (exit 2), no spawn"
assert_file_absent "$SENTINEL" "hetero: stub runner never invoked"
assert_contains "$HT_OUT" "outbound_secret：送出檔（任務書）" "hetero: reason names the sent file (任務書)"
assert_contains "$HT_OUT" "行: token_prefix" "hetero: reason carries 第 N 行: 規則名"
assert_not_contains "$HT_OUT" "outbound_secret: " "hetero: no key-value shaped outbound_secret prefix"
assert_not_contains "$HT_OUT" "$GHP" "hetero: token text not in output"

# --- 7 fake hits: the refusal lists the first 5 lines and collapses the rest into 另有 N 筆 ---
{ printf 'diff --git a/x.js b/x.js\n--- a/x.js\n+++ b/x.js\n@@ -1,7 +1,7 @@\n'
  for _c in a b c d e f g; do printf '+const t = "%s"\n' "ghp_$(rep "$_c" 36)"; done
} > "$TEST_TMP/leak7.diff"
rm -f "$SENTINEL"
RV7_OUT="$(DISPATCH_QUIET=1 bash "$REPO_ROOT/scripts/dispatch-review.sh" --runner codex --model gpt-test --diff-file "$TEST_TMP/leak7.diff" --bin "$REVIEW_STUB" 2>&1)"; RV7_RC=$?
assert_neq "0" "$RV7_RC" "review: 7 fake hits still refuse the dispatch"
assert_contains "$RV7_OUT" "（另有 2 筆）" "review: hits beyond five collapse into 另有 N 筆"
assert_not_contains "$RV7_OUT" "ghp_$(rep g 36)" "review: no hit value is ever printed"

# ── tripwire negative control: a deliberate fleet call under the guarded PATH ──
# Runs after the last case that uses the guarded PATH. Proves the end-of-suite tripwire
# check CAN red: the fake-fleet subprocess really runs (marker on stdout, exit exactly 1)
# and its record names the argv. Its own dir and log keep the main tripwire record clean.
# Also: the node-only dir alone resolves none of the real engine CLIs.
NEG_FLEET_DIR="$TEST_TMP/fake-fleet-negctl"
NEG_TRIPWIRE_LOG="$TEST_TMP/fleet-tripwire-negctl.log"
mkdir -p "$NEG_FLEET_DIR"
cat > "$NEG_FLEET_DIR/fleet" <<STUB
#!/usr/bin/env bash
{ printf 'tripwire:'; printf ' <%s>' "\$@"; printf '\n'; } >> "$NEG_TRIPWIRE_LOG"
echo FLEET-TRIPWIRE-MARKER
exit 1
STUB
chmod +x "$NEG_FLEET_DIR/fleet"
NEG_TRIP_OUT="$(PATH="$NEG_FLEET_DIR:$NODE_ONLY:/usr/bin:/bin" fleet --probe 2>&1)"; NEG_TRIP_RC=$?
assert_eq "$NEG_TRIP_RC" "1" "tripwire negctl: the fake fleet exits exactly 1"
assert_contains "$NEG_TRIP_OUT" "FLEET-TRIPWIRE-MARKER" "tripwire negctl: the fake-fleet subprocess ran (marker received)"
assert_contains "$(cat "$NEG_TRIPWIRE_LOG")" "tripwire: <--probe>" "tripwire negctl: the record names the invoked argv, so the end-of-suite check reds on it"
for __cli in fleet claude codex grok agy; do
  assert_eq "$(PATH="$NODE_ONLY" command -v "$__cli")" "" "tripwire negctl: node-only PATH alone does not resolve $__cli"
done

# --- url_credentials placeholder exemption ---
# URLs are assembled at runtime so the source carries no complete credential URL.
U_SCHEME="htt""ps"
U_DSLASH="://"
U_COLON=":"
U_AT="@"
U_DOLLAR='$'
U_BADPW="s3cr""et-value"

run_scan urlcred-ph-percent "${U_SCHEME}${U_DSLASH}alice${U_COLON}%s${U_AT}relay.corp/x"
assert_eq "0" "$SCAN_RC" "urlcred: %s placeholder password is exempt"
run_scan urlcred-ph-empty-braces "${U_SCHEME}${U_DSLASH}alice${U_COLON}{}${U_AT}relay.corp/x"
assert_eq "0" "$SCAN_RC" "urlcred: {} placeholder password is exempt"
run_scan urlcred-ph-brace-ident "${U_SCHEME}${U_DSLASH}alice${U_COLON}{token}${U_AT}relay.corp/x"
assert_eq "0" "$SCAN_RC" "urlcred: {ident} placeholder password is exempt"
run_scan urlcred-ph-dollar-brace "${U_SCHEME}${U_DSLASH}alice${U_COLON}${U_DOLLAR}{token}${U_AT}relay.corp/x"
assert_eq "0" "$SCAN_RC" "urlcred: dollar-brace placeholder password is exempt"
run_scan urlcred-ph-dollar-upper "${U_SCHEME}${U_DSLASH}alice${U_COLON}${U_DOLLAR}TOKEN_2${U_AT}relay.corp/x"
assert_eq "0" "$SCAN_RC" "urlcred: uppercase dollar placeholder password is exempt"
run_scan urlcred-ph-socks5h "socks5h${U_DSLASH}%s${U_COLON}%s${U_AT}%s"
assert_eq "0" "$SCAN_RC" "urlcred: socks5h with all placeholder segments is exempt"

check_hit urlcred-dollar-lower "${U_SCHEME}${U_DSLASH}alice${U_COLON}${U_DOLLAR}token${U_AT}relay.corp/x" url_credentials ""
check_hit urlcred-dollar-mixed "${U_SCHEME}${U_DSLASH}alice${U_COLON}${U_DOLLAR}Token${U_AT}relay.corp/x" url_credentials ""
check_hit urlcred-prefix-cling "${U_SCHEME}${U_DSLASH}alice${U_COLON}pre%s${U_AT}relay.corp/x" url_credentials ""
check_hit urlcred-suffix-cling "${U_SCHEME}${U_DSLASH}alice${U_COLON}%ssuf${U_AT}relay.corp/x" url_credentials ""
check_hit urlcred-user-placeholder "${U_SCHEME}${U_DSLASH}%s${U_COLON}${U_BADPW}${U_AT}relay.corp/x" url_credentials "$U_BADPW"
check_hit urlcred-extra-at "${U_SCHEME}${U_DSLASH}alice${U_COLON}%s${U_AT}${U_BADPW}${U_AT}relay.corp/x" url_credentials ""
check_hit urlcred-comma-pair "${U_SCHEME}${U_DSLASH}alice${U_COLON}%s${U_AT}first.corp,${U_SCHEME}${U_DSLASH}bob${U_COLON}${U_BADPW}${U_AT}second.corp/x" url_credentials ""

# --- url_credentials reserved-host exemption (RFC 2606 / 6761) ---
# Hosts are assembled at runtime so the source carries no complete credential URL.
urlcred_host() { printf '%s%s%s%s%s%s%s' "$U_SCHEME" "$U_DSLASH" "alice" "$U_COLON" "$U_BADPW" "$U_AT" "$1"; }
run_scan urlcred-reserved-com "$(urlcred_host 'example.com/x')"
assert_eq "0" "$SCAN_RC" "urlcred: example.com host is exempt"
run_scan urlcred-reserved-sub "$(urlcred_host 'api.example.org/x')"
assert_eq "0" "$SCAN_RC" "urlcred: subdomain of example.org is exempt"
run_scan urlcred-reserved-port "$(urlcred_host 'example.net:8443/x')"
assert_eq "0" "$SCAN_RC" "urlcred: example.net with a port is exempt"
run_scan urlcred-reserved-invalid "$(urlcred_host 'widget.invalid/x')"
assert_eq "0" "$SCAN_RC" "urlcred: .invalid host is exempt"
run_scan urlcred-reserved-case "$(urlcred_host 'EXAMPLE.COM/x')"
assert_eq "0" "$SCAN_RC" "urlcred: reserved host match is case-insensitive"
# A reserved host immediately followed by `//` is NOT exempt; the same URL with a normal path still is.
check_hit urlcred-reserved-double-slash "$(urlcred_host 'example.com//x')" url_credentials "$U_BADPW"
run_scan urlcred-reserved-normal-path "$(urlcred_host 'example.com/x')"
assert_eq "0" "$SCAN_RC" "urlcred: reserved host with a normal path is exempt"

check_hit urlcred-reserved-suffix "$(urlcred_host 'example.com.evil.com/x')" url_credentials "$U_BADPW"
check_hit urlcred-reserved-notexample "$(urlcred_host 'notexample.com/x')" url_credentials "$U_BADPW"
check_hit urlcred-reserved-private "$(urlcred_host '203.0.113.10/x')" url_credentials "$U_BADPW"
check_hit urlcred-reserved-at "$(urlcred_host 'example.com@evilhost/x')" url_credentials "$U_BADPW"
check_hit urlcred-reserved-percent "$(urlcred_host 'ex%61mple.com/x')" url_credentials "$U_BADPW"
# Negative control: a key-shaped password on a reserved host still hits its own rule.
KEYPW_URL="${U_SCHEME}${U_DSLASH}alice${U_COLON}${SKP}${U_AT}example.com/x"
run_scan urlcred-reserved-keypw "$KEYPW_URL"
assert_eq "1" "$SCAN_RC" "urlcred: reserved host with a key-shaped password still hits"
assert_contains "$SCAN_OUT" "token_prefix" "urlcred: reserved host with a key-shaped password: token_prefix"
assert_not_contains "$SCAN_OUT" "url_credentials" "urlcred: reserved host with a key-shaped password: not url_credentials"

# --- SSH fingerprint (SHA256: + 43 base64 chars, no padding) is public, not a key ---
# Derived at runtime from a fixed seed so no key-shaped literal is in the file.
# 32 bytes -> base64 44 chars ending '='; dropping the pad gives the 43-char fingerprint body.
FP_B64="$(printf 'fingerprint-seed-01' | sha256sum | cut -c1-64 | xxd -r -p | base64 -w0)"
FP43="${FP_B64%=}"
assert_eq "44" "${#FP_B64}" "fp: seed base64 is 44 chars"
assert_eq "43" "${#FP43}" "fp: fingerprint body is 43 chars"
FP_PFX="S""HA""256:"   # assembled so the source carries no literal fingerprint prefix
run_scan fp-one "$FP_PFX$FP43"
assert_eq "0" "$SCAN_RC" "fp: single SHA256: fingerprint is clean"
run_scan fp-two "keys: $FP_PFX$FP43 and $FP_PFX$FP43"
assert_eq "0" "$SCAN_RC" "fp: two fingerprints on one content are clean"
# negative control: a second 43/44-char key-shaped string after a fingerprint still hits
run_scan fp-plus-key44 "$FP_PFX$FP43 $FP_B64"
assert_eq "1" "$SCAN_RC" "fp: fingerprint plus a 44-char key-shaped string hits"
assert_contains "$SCAN_OUT" ":2: b64_key32" "fp: fingerprint plus key-shaped string: b64_key32"
run_scan fp-plus-key43 "$FP_PFX$FP43 $FP43"
assert_eq "1" "$SCAN_RC" "fp: fingerprint plus a bare 43-char key-shaped string hits"
assert_contains "$SCAN_OUT" ":2: b64_key32" "fp: fingerprint plus bare 43-char: b64_key32"
# only the exact uppercase `SHA256:` prefix exempts
run_scan fp-lower "s""ha256:$FP43"
assert_eq "1" "$SCAN_RC" "fp: lowercase sha256: prefix still hits"
run_scan fp-space "$FP_PFX $FP43"
assert_eq "1" "$SCAN_RC" "fp: space after SHA256: still hits"
run_scan fp-sha-only "S""HA:$FP43"
assert_eq "1" "$SCAN_RC" "fp: SHA: prefix only still hits"
# wrong length / padding after the prefix still hits
run_scan fp-44 "$FP_PFX$FP_B64"
assert_eq "1" "$SCAN_RC" "fp: SHA256: followed by 44 chars still hits"
run_scan fp-43-eq "$FP_PFX$FP43="
assert_eq "1" "$SCAN_RC" "fp: SHA256: + 43 chars + '=' still hits"
# no prefix at all still hits
run_scan fp-noprefix "$FP43"
assert_eq "1" "$SCAN_RC" "fp: bare 43-char string still hits"

# --- PEM marker minimal allow rule: condition A (tail char) and B (no mixed 24-char base64 <=60 lines) ---
MIXB64="${LONGB64:0:32}"
run_scan pem-dq "x=\"$PEM\""; assert_eq "0" "$SCAN_RC" "pem A: double-quoted marker allowed"
run_scan pem-sq "x='$PEM'"; assert_eq "0" "$SCAN_RC" "pem A: single-quoted marker allowed"
run_scan pem-bt "x=\`$PEM\`"; assert_eq "0" "$SCAN_RC" "pem A: backtick-quoted marker allowed"
run_scan pem-re "/$PEM/"; assert_eq "0" "$SCAN_RC" "pem A: marker before slash allowed"
run_scan pem-fn "f($PEM)"; assert_eq "0" "$SCAN_RC" "pem A: marker before right paren allowed"
run_scan pem-zh "請勿外流 $PEM。"; assert_eq "0" "$SCAN_RC" "pem A: marker before full-width period allowed"
printf 'first line\n%s\n' "$PEM" > "$TEST_TMP/pem-last.txt"
node "$SCAN" "$TEST_TMP/pem-last.txt" >/dev/null 2>&1; assert_eq "0" "$?" "pem A: marker as last line allowed"

run_scan pem-std "$PEM"$'\n'"$MIXB64"; assert_eq "1" "$SCAN_RC" "pem A: standard multiline marker blocks"
assert_contains "$SCAN_OUT" ":2: pem_key" "pem A: standard multiline reports pem_key"
run_scan pem-json "{\"k\":\"$PEM\\n$MIXB64\"}"; assert_eq "1" "$SCAN_RC" "pem A: escaped-newline JSON marker blocks"
run_scan pem-space "x=\"$PEM $MIXB64\""; assert_eq "1" "$SCAN_RC" "pem A: marker then whitespace+content blocks"
FOLD20="$(printf '%s' "$LONGB64" | fold -w 20)"
run_scan pem-fold "$PEM"$'\n'"$FOLD20"; assert_eq "1" "$SCAN_RC" "pem A: 20-char folded body blocks"
LOGLINES="$(printf '%s' "$LONGHEX" | fold -w 52 | sed 's/^/[2026-12-23T00:00:00Z] INFO /')"
run_scan pem-log "$PEM"$'\n'"$LOGLINES"; assert_eq "1" "$SCAN_RC" "pem A: timestamped 80-col log blocks"
TRUNC20="${LONGB64:0:20}"
run_scan pem-trunc "$PEM"$'\n'"$TRUNC20"; assert_eq "1" "$SCAN_RC" "pem A: 20-char truncated body blocks"
run_scan pem-plus "\"$PEM\" +"$'\n'"\"$MIXB64\""; assert_eq "1" "$SCAN_RC" "pem B: quoted marker plus next-line content blocks"
PEM_ARRAY="[\"$PEM\", \"$MIXB64\"]"
run_scan pem-array "$PEM_ARRAY"; assert_eq "1" "$SCAN_RC" "pem B: quoted marker then array element content blocks"
run_scan pem-nl-text "$PEM"$'\n'"plain words"; assert_eq "1" "$SCAN_RC" "pem A: marker then newline+text blocks"
assert_contains "$SCAN_OUT" ":2: pem_key" "pem: blocked marker reports pem_key"
assert_not_contains "$SCAN_OUT" "$PEM" "pem: blocked marker content not printed"

run_scan pem-fwparen "（$PEM）"; assert_eq "0" "$SCAN_RC" "pem A: marker inside full-width parens allowed"
ESC_CRLF="$(printf '\\r\\n%.0s' $(seq 1 40))"
run_scan pem-esc-crlf "\"$PEM\"${ESC_CRLF}${MIXB64}"; assert_eq "1" "$SCAN_RC" "pem B: quoted marker then 40 escaped CRLF + content blocks"

mutate_scan() { # mutate_scan OUT FROM TO
  node -e 'const fs=require("fs"),[src,dst,from,to]=process.argv.slice(1),s=fs.readFileSync(src,"utf8");if(!s.includes(from))process.exit(3);fs.writeFileSync(dst,s.replace(from,to));' "$SCAN" "$1" "$2" "$3"
}
PEM_A_LINE='if (!(PEM_TAIL.has(rest[0]) || /^\s*$/.test(rest))) return false;'
PEM_B_LINE='if (/[A-Z]/.test(s) && /[a-z]/.test(s) && /[0-9]/.test(s)) return false;'
mutate_scan "$TEST_TMP/mut-a.js" "$PEM_A_LINE" 'if (false) return false;'
node "$TEST_TMP/mut-a.js" "$TEST_TMP/p-pem-log.txt" >/dev/null 2>&1
assert_eq "0" "$?" "pem negative control: dropping A allows timestamp log"
mutate_scan "$TEST_TMP/mut-b.js" "$PEM_B_LINE" 'if (false) return false;'
node "$TEST_TMP/mut-b.js" "$TEST_TMP/p-pem-array.txt" >/dev/null 2>&1
assert_eq "0" "$?" "pem negative control: dropping B allows array element"
PEM_SPLIT_LINE='const window = rest.split(/\r?\n|\\r\\n|\\[nr]|\r/).slice(0, 60);'
PEM_SPLIT_OLD='const window = rest.split(/\r?\n|\\[nr]|\r/).slice(0, 60);'
mutate_scan "$TEST_TMP/mut-split.js" "$PEM_SPLIT_LINE" "$PEM_SPLIT_OLD"
node "$TEST_TMP/mut-split.js" "$TEST_TMP/p-pem-esc-crlf.txt" >/dev/null 2>&1
assert_eq "0" "$?" "pem negative control: dropping escaped-CRLF join allows 40 escaped CRLF"

# ── fleet tripwire: no guarded run reached the fake fleet ────────────────────
# Checked at the very end, after every case that ran under the guarded PATH: any record
# means a `fleet` call resolved to the tripwire — off this host it would have reached the
# real fleet.
if [ -s "$FLEET_TRIPWIRE_LOG" ]; then
  fail "tripwire: a fleet call reached the guarded-PATH fake fleet (no stub covered it, a real fleet call would have fired): $(head -c 300 "$FLEET_TRIPWIRE_LOG" | tr '\n' ' ')"
fi

finalize_test
