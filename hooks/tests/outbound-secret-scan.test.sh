# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
export AUTOPILOT_TEST_CN_GATE_OFF=1  # cn-model gate: sentinel dispatch tests carry no Size/Role/Scope
unset AUTOPILOT_TOKEN_SEAT AUTOPILOT_SESSION_ID
# hooks/tests/outbound-secret-scan.test.sh
# scripts/lib/outbound-secret-scan.js + its wiring in dispatch-review.sh / dispatch-author.sh /
# dispatch-hetero.sh.
# Every fake token is built at runtime so no fixture in the repo looks like a real credential.
# Nothing real is sent: runners are stubs that touch a sentinel when invoked.
# The local-seat dispatch-hetero case below runs the real sealed exam sandbox shape (a listed
# local endpoint forces --sandbox-root exam), so the shared fixture is sourced BEFORE lib.sh:
# it repins TMPDIR before the test tree allocates TEST_TMP and provides the fake bwrap that
# plays the sealed argv (a real bwrap cannot start on this host: user namespaces blocked).
. "$(dirname "$0")/lib/sealed-fixture.sh"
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
  bash "$HETERO" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --model grok-test \
  --grok-bin "$HSTUB_DIR/grok" --prompt-file "$TEST_TMP/hetero-leak.txt" \
  --branch hands/outbound-scan --context-window off \
  --scaffold-tier off --skill-mode off 2>&1)"; HT_RC=$?
assert_eq "2" "$HT_RC" "hetero: leaked token is precondition_failed (exit 2), no spawn"
assert_file_absent "$SENTINEL" "hetero: stub runner never invoked"
assert_contains "$HT_OUT" "outbound_secret：送出檔（任務書）" "hetero: reason names the sent file (任務書)"
assert_contains "$HT_OUT" "行: token_prefix" "hetero: reason carries 第 N 行: 規則名"
assert_not_contains "$HT_OUT" "outbound_secret: " "hetero: no key-value shaped outbound_secret prefix"
assert_not_contains "$HT_OUT" "$GHP" "hetero: token text not in output"

# ── 來源檔在席位記憶目錄或對話紀錄底下（privateSourcePath）：不送外部引擎 ──
# 題一：--source-paths 路徑模式。暫存目錄造假路徑，不碰真正的設定目錄；不讀檔案內容。
PS_ROOT="$TEST_TMP/privsrc"
mkdir -p "$PS_ROOT/x/.claude-pools/t/projects/p/memory" "$PS_ROOT/x/ok" "$PS_ROOT/x/projects"
PS_MEM="$PS_ROOT/x/.claude-pools/t/projects/p/memory/a.md"
printf 'just prose, no secret here\n' > "$PS_MEM"
PS_OUT="$(node "$SCAN" --source-paths "$PS_MEM" 2>&1)"; PS_RC=$?
assert_eq "1" "$PS_RC" "privsrc: memory-dir source path exits 1"
assert_contains "$PS_OUT" "outbound-secret-scan: 來源檔在席位記憶目錄或對話紀錄底下，不送外部引擎：$PS_MEM" "privsrc: stderr carries the refusal line with the path"
# 同內容放在一般目錄：乾淨
printf 'just prose, no secret here\n' > "$PS_ROOT/x/ok/a.md"
node "$SCAN" --source-paths "$PS_ROOT/x/ok/a.md" >/dev/null 2>&1
assert_eq "0" "$?" "privsrc: same content outside the memory shape exits 0"
# 沒有 .claude 那段的 projects 路徑：乾淨
printf 'just prose, no secret here\n' > "$PS_ROOT/x/projects/a.md"
node "$SCAN" --source-paths "$PS_ROOT/x/projects/a.md" >/dev/null 2>&1
assert_eq "0" "$?" "privsrc: a projects path without a .claude segment exits 0"
# 這個模式不做其他掃描：記憶路徑上的檔案就算帶假 token，輸出也只有路徑拒絕行
printf 'x=%s\n' "$GHP" > "$PS_MEM"
PS_OUT="$(node "$SCAN" --source-paths "$PS_MEM" 2>&1)"; PS_RC=$?
assert_eq "1" "$PS_RC" "privsrc: source-paths mode does not run the content scan"
assert_not_contains "$PS_OUT" "token_prefix" "privsrc: no content-scan category in source-paths mode"
assert_not_contains "$PS_OUT" "$GHP" "privsrc: token text never printed"

# 題二：符號連結指進記憶目錄也算（realpath 命中），離開碼 1。
ln -s "$PS_MEM" "$PS_ROOT/x/ok/link.md"
node "$SCAN" --source-paths "$PS_ROOT/x/ok/link.md" >/dev/null 2>&1
assert_eq "1" "$?" "privsrc: a symlink into the memory dir exits 1"
# '-' 開頭的檔名也是路徑，不是旗標：指進記憶目錄的要擋，一般檔要過。
ln -s "$PS_MEM" "$PS_ROOT/x/ok/-h"
( cd "$PS_ROOT/x/ok" && node "$SCAN" --source-paths a.md -h ) >/dev/null 2>&1
assert_eq "1" "$?" "privsrc: a dash-named symlink into the memory dir exits 1"
printf 'just prose\n' > "$PS_ROOT/x/ok/-notes.md"
( cd "$PS_ROOT/x/ok" && node "$SCAN" --source-paths -notes.md ) >/dev/null 2>&1
assert_eq "0" "$?" "privsrc: an ordinary dash-named file exits 0"

# 題二（真跑）：dispatch-hetero.sh --prompt-file 指到記憶檔，要在啟動引擎前失敗，
# 錯誤含路徑，且沒有開出工作樹。
printf 'just prose, no secret here\n' > "$PS_MEM"
PS_WT_PARENT="$TEST_TMP/privsrc-worktrees"
mkdir -p "$PS_WT_PARENT"
rm -f "$SENTINEL"
PS_HT_OUT="$(cd "$HREPO" && env -u AUTOPILOT_GROK_EFFORT_PROBE \
  -u AUTOPILOT_FLEET_TASK -u AUTOPILOT_UPSTREAM_TASK_ID -u AUTOPILOT_PARENT_RUN_ID \
  -u AUTOPILOT_ROOT_RUN_ID \
  AUTOPILOT_DISPATCH_ROLE=probe-outbound-secret-scan \
  AUTOPILOT_TEST_CN_GATE_OFF=1 FLEET_BIN="$FLEET_SENTINEL_DIR/fleet" \
  AUTOPILOT_FLEET_BIN="$FLEET_SENTINEL_DIR/fleet" \
  DISPATCH_QUIET=1 PATH="$HSTUB_DIR:$_keep_path" \
  bash "$HETERO" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --model grok-test \
  --grok-bin "$HSTUB_DIR/grok" --prompt-file "$PS_MEM" \
  --worktree-parent "$PS_WT_PARENT" \
  --branch hands/outbound-privsrc --context-window off \
  --scaffold-tier off --skill-mode off 2>&1)"; PS_HT_RC=$?
assert_eq "2" "$PS_HT_RC" "privsrc hetero: memory-dir prompt file is precondition_failed (exit 2), no spawn"
assert_file_absent "$SENTINEL" "privsrc hetero: stub runner never invoked"
assert_contains "$PS_HT_OUT" "$PS_MEM" "privsrc hetero: the error carries the refused path"
assert_contains "$PS_HT_OUT" "來源檔在席位記憶目錄或對話紀錄底下" "privsrc hetero: the error carries the refusal reason"
assert_eq "" "$(ls -A "$PS_WT_PARENT" 2>/dev/null)" "privsrc hetero: no worktree was opened"

# --- 7 fake hits: the refusal lists the first 5 lines and collapses the rest into 另有 N 筆 ---
{ printf 'diff --git a/x.js b/x.js\n--- a/x.js\n+++ b/x.js\n@@ -1,7 +1,7 @@\n'
  for _c in a b c d e f g; do printf '+const t = "%s"\n' "ghp_$(rep "$_c" 36)"; done
} > "$TEST_TMP/leak7.diff"
rm -f "$SENTINEL"
RV7_OUT="$(DISPATCH_QUIET=1 bash "$REPO_ROOT/scripts/dispatch-review.sh" --runner codex --model gpt-test --diff-file "$TEST_TMP/leak7.diff" --bin "$REVIEW_STUB" 2>&1)"; RV7_RC=$?
assert_neq "0" "$RV7_RC" "review: 7 fake hits still refuse the dispatch"
assert_contains "$RV7_OUT" "（另有 2 筆）" "review: hits beyond five collapse into 另有 N 筆"
assert_not_contains "$RV7_OUT" "ghp_$(rep g 36)" "review: no hit value is ever printed"

# ── host facts (--host-facts): private IPv4, ssh targets, .lan/.local/.internal, name list ──
# Every sample is assembled at runtime from fake octets and fake names: no real host, account
# or address lives in this file. Exit-code map (one test each below): 0 clean, 1 hit, 2
# unreadable (or bad flag value), 3 --host-facts with the list env unset (warn and send),
# 4 list env set but the file missing/unreadable/empty (refuse).
unset AUTOPILOT_OUTBOUND_HOST_NAMES
HF_IP="$(printf '192.168.%d.%d' 7 33)"
HF_USER="deployer-""42"
HF_HOST="build-host""42"
HF_SSH="ssh ${HF_USER}@${HF_HOST}"
HF_SCP="scp data.tgz ${HF_USER}@${HF_HOST}:/srv/spool"
HF_SUFFIXED="nas""42".lan
HF_LISTNAME="buildhost-""seven"
HF_NAMES="$TEST_TMP/hf-names.txt"
printf '# fake host names, not real ones\n%s\nNAS-SITE\n' "$HF_LISTNAME" > "$HF_NAMES"

hf_file() { # hf_file NAME CONTENT -> path (one content line unless $3.. carry more)
  local f="$TEST_TMP/hf-$1.txt"; shift
  printf '%s\n' "$@" > "$f"
  printf '%s' "$f"
}

# Four categories, each: the old scan (no flag) lets it through, the flagged scan blocks.
for hf_case in \
  "ip|gateway ${HF_IP} at runtime" \
  "ssh|run ${HF_SSH}" \
  "scp|${HF_SCP}" \
  "suffix|backups land on ${HF_SUFFIXED} nightly" \
  "list|ping ${HF_LISTNAME} before the build"; do
  hf_kind="${hf_case%%|*}"; hf_body="${hf_case#*|}"
  hf_f="$(hf_file "$hf_kind" "$hf_body")"
  node "$SCAN" "$hf_f" >/dev/null 2>&1
  assert_eq "0" "$?" "hostfact $hf_kind: without the flag the old scan is clean"
  HF_OUT="$(AUTOPILOT_OUTBOUND_HOST_NAMES="$HF_NAMES" node "$SCAN" --host-facts "$hf_f" 2>&1)"
  assert_eq "1" "$?" "hostfact $hf_kind: flagged scan exits 1"
  assert_contains "$HF_OUT" ":1: host_fact" "hostfact $hf_kind: category host_fact on line 1"
  assert_not_contains "$HF_OUT" "$HF_IP" "hostfact $hf_kind: matched text never printed"
done

# Exclusions: every 「不算」 shape from the ticket in one file stays clean under the flag.
# Every address and mail-shaped string is assembled at runtime from fragments (leak-guard):
# this source carries no complete address and no email-shaped literal.
HF_LOOPBACK="$(printf '127.0.0.%d' 1)"
HF_DOC_A="$(printf '192.0.2.%d' 9)"
HF_DOC_B="$(printf '198.51.100.%d' 7)"
HF_DOC_C="$(printf '203.0.113.%d' 5)"
HF_PUB_IP="$(printf '9.9.9.%d' 9)"
HF_MASKED_NETS="$(printf '10.0.0.%d/%d and 172.16.0.%d/%d and 192.168.0.%d/%d and 100.64.0.%d/%d' 0 8 0 12 0 16 0 10)"
HF_VER5="$(printf '1.2.3.4.%d' 5)"
HF_MAIL_EX='ops-team''@''ourcompany.example'
HF_FORGE_CLONE='git''@''github.com:org/repo.git'
HF_PKG_OLD='left-pad''@''1.3.0'
HF_MAIL_EXCOM='admin''@''example.com'
HF_MAIL_TEST='admin''@''db.test'
HF_MAIL_INVALID='admin''@''db.invalid'
HF_EXCL="$(hf_file excl \
  "loopback ${HF_LOOPBACK}, docs ${HF_DOC_A} and ${HF_DOC_B} and ${HF_DOC_C}, public ${HF_PUB_IP}" \
  "nets ${HF_MASKED_NETS}, version ${HF_VER5}" \
  "mail ${HF_MAIL_EX}, clone ${HF_FORGE_CLONE}, pkg ${HF_PKG_OLD}, deco @dataclass" \
  "paths ~/.local/share and \$HOME/.local/share and /.local/state, attrs obj.local() ns.internal(" \
  "reserved ssh ${HF_MAIL_EXCOM} and ${HF_MAIL_TEST} and ${HF_MAIL_INVALID}")"
node "$SCAN" "$HF_EXCL" >/dev/null 2>&1
assert_eq "0" "$?" "hostfact excl: old scan clean"
HF_OUT="$(AUTOPILOT_OUTBOUND_HOST_NAMES="$HF_NAMES" node "$SCAN" --host-facts "$HF_EXCL" 2>&1)"
assert_eq "0" "$?" "hostfact excl: no false positive on any excluded shape"

# 誤判回歸: Rust 的 `self.local_model = None;` 曾被判成以 .local 結尾的主機名（字尾後接底線
# 不是詞邊界）。同一行在 --host-facts 下必須乾淨。
HF_LOCAL_ATTR="$(hf_file localattr "self.local_model = None;")"
HF_OUT="$(AUTOPILOT_OUTBOUND_HOST_NAMES="$HF_NAMES" node "$SCAN" --host-facts "$HF_LOCAL_ATTR" 2>&1)"
assert_eq "0" "$?" "hostfact local-attr: self.local_model is not a host_fact"
assert_not_contains "$HF_OUT" "host_fact" "hostfact local-attr: no host_fact category reported"
# 對照題: 以 .local 結尾的假主機名仍要被擋（名稱執行時組出，照上方 suffix 題的組法）。
HF_LOCAL_HOST="node""7".local
HF_LOCAL_FAKED="$(hf_file localfake "deploy to ${HF_LOCAL_HOST} tonight")"
HF_OUT="$(AUTOPILOT_OUTBOUND_HOST_NAMES="$HF_NAMES" node "$SCAN" --host-facts "$HF_LOCAL_FAKED" 2>&1)"
assert_eq "1" "$?" "hostfact local-fake: a fake .local hostname is a hit"
assert_contains "$HF_OUT" ":1: host_fact" "hostfact local-fake: category host_fact"
assert_not_contains "$HF_OUT" "$HF_LOCAL_HOST" "hostfact local-fake: matched text never printed"

# ── host facts, suffix context: bare ident.<suffix> in a CODE file is property access ──
# Fictional names only. Red on the old rules: the bare code lines hit too; green: only the
# string and the comment hit. All three suffixes (.lan/.local/.internal) are relaxed
# alike; config/doc files, unknown kinds and undetermined diff hunks keep blocking.
HF_PRINTER7="printer""7".local
HF_NODE7="node""7".local
HF_CODE_JS="$TEST_TMP/hf-ctx-attr.js"
{ printf 'if (doc.local === 1) return;\n'
  printf 'const t = table.local,\n'
  printf 'const host = "%s";\n' "$HF_PRINTER7"
  printf '// deploy to %s before release\n' "$HF_NODE7"; } > "$HF_CODE_JS"
node "$SCAN" "$HF_CODE_JS" >/dev/null 2>&1
assert_eq "0" "$?" "hostfact local-ctx js: without the flag the old scan is clean"
HF_OUT="$(AUTOPILOT_OUTBOUND_HOST_NAMES="$HF_NAMES" node "$SCAN" --host-facts "$HF_CODE_JS" 2>&1)"
assert_eq "1" "$?" "hostfact local-ctx js: the string and comment .local still hit"
assert_contains "$HF_OUT" ":3: host_fact" "hostfact local-ctx js: a .local inside a string is a hit"
assert_contains "$HF_OUT" ":4: host_fact" "hostfact local-ctx js: a .local in a comment is a hit"
assert_not_contains "$HF_OUT" ":1:" "hostfact local-ctx js: bare doc.local === is property access, not a host"
assert_not_contains "$HF_OUT" ":2:" "hostfact local-ctx js: bare table.local, is property access, not a host"
assert_not_contains "$HF_OUT" "$HF_PRINTER7" "hostfact local-ctx js: matched text never printed"
# A slashed line (a bare `/` — division or regex boundary, never guessed) keeps the .local
# exemption off for the whole line, and the quotes of a slashed line that started fresh are
# discarded (a quote in /"/ is a phantom, not a string) so the next line's real string
# hostname still hits. Fictional hostnames only.
HF_RE_JS="$TEST_TMP/hf-ctx-regex.js"
{ printf 'const re = /"/;\n'
  printf 'const host = "%s";\n' "$HF_PRINTER7"; } > "$HF_RE_JS"
node "$SCAN" "$HF_RE_JS" >/dev/null 2>&1
assert_eq "0" "$?" "hostfact local-ctx js regex: without the flag the old scan is clean"
HF_OUT="$(AUTOPILOT_OUTBOUND_HOST_NAMES="$HF_NAMES" node "$SCAN" --host-facts "$HF_RE_JS" 2>&1)"
assert_eq "1" "$?" "hostfact local-ctx js regex: a double quote inside a regex literal must not open a phantom string"
assert_contains "$HF_OUT" ":2: host_fact" "hostfact local-ctx js regex: the string on the line after the regex line still hits"
assert_not_contains "$HF_OUT" "$HF_PRINTER7" "hostfact local-ctx js regex: matched text never printed"
HF_RE2_JS="$TEST_TMP/hf-ctx-regex2.js"
printf 'const re = /%s/;\n' "$HF_PRINTER7" > "$HF_RE2_JS"
HF_OUT="$(AUTOPILOT_OUTBOUND_HOST_NAMES="$HF_NAMES" node "$SCAN" --host-facts "$HF_RE2_JS" 2>&1)"
assert_eq "1" "$?" "hostfact local-ctx js regex: a .local hostname inside a regex literal is a hit"
assert_contains "$HF_OUT" ":1: host_fact" "hostfact local-ctx js regex: category host_fact on the regex line"
assert_not_contains "$HF_OUT" "$HF_PRINTER7" "hostfact local-ctx js regex: regex-line hit prints no matched text"
# 對照題: a regex literal that names no hostname (/x\.local/ — the backslash is not a
# token char) must not loosen a case that was always blocked: the string hostname below
# the regex line still hits.
HF_RE3_JS="$TEST_TMP/hf-ctx-regex3.js"
{ printf 'const re = /x\\.local/;\n'
  printf 'const host = "%s";\n' "$HF_PRINTER7"; } > "$HF_RE3_JS"
HF_OUT="$(AUTOPILOT_OUTBOUND_HOST_NAMES="$HF_NAMES" node "$SCAN" --host-facts "$HF_RE3_JS" 2>&1)"
assert_eq "1" "$?" "hostfact local-ctx js regex: /x\\.local/ does not loosen the string hit below it"
assert_contains "$HF_OUT" ":2: host_fact" "hostfact local-ctx js regex: the string line still hits"
# Round 3: the division-vs-regex guess is gone. Any `/` that belongs to neither `//`, `/*`
# nor a star-slash close (a division or a regex boundary, never guessed) keeps the .local
# exemption off for the whole line; a slashed line that also carries a backtick or `/*`
# (a multi-line construct may swallow what follows) keeps it off for every later line of
# the file. Fictional hostnames only; red on the old expression-start heuristic, which read
# a `/` after `)` or `]` as division and let the quote in /"/ open a phantom string that
# un-hid the hostname.
HF_SLASH_JS="$TEST_TMP/hf-ctx-slash.js"
{ printf 'if (x) /"/; const host = "%s";\n' "$HF_PRINTER7"
  printf 'if (ready) /%s/.test(url);\n' "$HF_NODE7"
  printf 'a[0]/"/; const h = "%s";\n' "$HF_PRINTER7"; } > "$HF_SLASH_JS"
node "$SCAN" "$HF_SLASH_JS" >/dev/null 2>&1
assert_eq "0" "$?" "hostfact slash js: without the flag the old scan is clean"
HF_OUT="$(AUTOPILOT_OUTBOUND_HOST_NAMES="$HF_NAMES" node "$SCAN" --host-facts "$HF_SLASH_JS" 2>&1)"
assert_eq "1" "$?" "hostfact slash js: a slashed line's .local is blocked, no division guess"
assert_contains "$HF_OUT" ":1: host_fact" "hostfact slash js: the )-preceded slash line is a hit"
assert_contains "$HF_OUT" ":2: host_fact" "hostfact slash js: a hostname in a regex body is a hit"
assert_contains "$HF_OUT" ":3: host_fact" "hostfact slash js: the ]-preceded slash line is a hit"
assert_not_contains "$HF_OUT" "$HF_PRINTER7" "hostfact slash js: matched text never printed"
# 對照題: a line with no `/` at all keeps the exemption (property access is not a host),
# and a lone slashed line without a backtick or `/*` kills nothing below it.
HF_SLASH_OK_JS="$TEST_TMP/hf-ctx-slashok.js"
{ printf 'if (doc.local === 1) return;\n'
  printf 'const t = table.local,\n'
  printf 'const p = p.local_only\n'
  printf 'const re = /x/;\n'
  printf 'const doc2 = %s;\n' "$HF_NODE7"; } > "$HF_SLASH_OK_JS"
HF_OUT="$(AUTOPILOT_OUTBOUND_HOST_NAMES="$HF_NAMES" node "$SCAN" --host-facts "$HF_SLASH_OK_JS" 2>&1)"
assert_eq "0" "$?" "hostfact slash ok js: no-slash lines and a lone slashed line keep the exemption"
# A slashed line that also carries a backtick or `/*` turns the .local exemption off for
# every later line of the file (red on the old rules: the bare .local below was property
# access).
HF_REST_JS="$TEST_TMP/hf-ctx-restoff.js"
{ printf 'const t = `${h} /x/`;\n'
  printf 'const doc = %s;\n' "$HF_NODE7"
  printf '/* c */ const re = /y/;\n'
  printf 'const doc2 = %s;\n' "$HF_PRINTER7"
  printf 'if (doc.local === 1) return;\n'; } > "$HF_REST_JS"
HF_OUT="$(AUTOPILOT_OUTBOUND_HOST_NAMES="$HF_NAMES" node "$SCAN" --host-facts "$HF_REST_JS" 2>&1)"
assert_eq "1" "$?" "hostfact restoff js: a slashed backtick line turns the exemption off below"
assert_contains "$HF_OUT" ":2: host_fact" "hostfact restoff js: the bare .local below the rest-off line is a hit"
assert_contains "$HF_OUT" ":4: host_fact" "hostfact restoff js: the later bare .local is a hit too"
assert_not_contains "$HF_OUT" "$HF_NODE7" "hostfact restoff js: matched text never printed"
HF_CODE_PY="$TEST_TMP/hf-ctx-attr.py"
{ printf 'p.local = None\n'
  printf 'host = "%s"\n' "$HF_PRINTER7"
  printf '# route via %s\n' "$HF_NODE7"; } > "$HF_CODE_PY"
HF_OUT="$(AUTOPILOT_OUTBOUND_HOST_NAMES="$HF_NAMES" node "$SCAN" --host-facts "$HF_CODE_PY" 2>&1)"
assert_eq "1" "$?" "hostfact local-ctx py: the string and comment .local still hit"
assert_contains "$HF_OUT" ":2: host_fact" "hostfact local-ctx py: a .local inside a string is a hit"
assert_contains "$HF_OUT" ":3: host_fact" "hostfact local-ctx py: a .local in a comment is a hit"
assert_not_contains "$HF_OUT" ":1:" "hostfact local-ctx py: bare p.local is attribute access, not a host"
# 對照題: all three suffixes are relaxed alike in bare code — .lan/.internal property
# access is not a host, while the same names inside a string or a comment still hit.
# Fictional names only, assembled at runtime like HF_SUFFIXED above.
HF_INT7="node""7"".internal"
HF_LAN_JS="$TEST_TMP/hf-ctx-lan.js"
{ printf 'obj.internal = 1; if (cfg.lan) return;\n'
  printf 'const a = "%s";\n' "$HF_SUFFIXED"
  printf '// route via %s\n' "$HF_INT7"; } > "$HF_LAN_JS"
HF_OUT="$(AUTOPILOT_OUTBOUND_HOST_NAMES="$HF_NAMES" node "$SCAN" --host-facts "$HF_LAN_JS" 2>&1)"
assert_eq "1" "$?" "hostfact local-ctx lan: the string and comment .lan/.internal still hit"
assert_contains "$HF_OUT" ":2: host_fact" "hostfact local-ctx lan: a .lan inside a string is a hit"
assert_contains "$HF_OUT" ":3: host_fact" "hostfact local-ctx lan: a .internal in a comment is a hit"
assert_not_contains "$HF_OUT" ":1:" "hostfact local-ctx lan: bare obj.internal/cfg.lan is property access, not a host"
assert_not_contains "$HF_OUT" "$HF_SUFFIXED" "hostfact local-ctx lan: matched text never printed"
# 誤判回歸: the whole file is bare code — obj.internal = 1 and cfg.lan are property access,
# so the flagged scan is clean (red on the old rules, which blocked .lan/.internal in code).
HF_LAN_OK_JS="$TEST_TMP/hf-ctx-lanok.js"
{ printf 'obj.internal = 1;\n'
  printf 'if (cfg.lan) return;\n'
  printf 'const t = table.lan, u = doc.internal;\n'; } > "$HF_LAN_OK_JS"
node "$SCAN" "$HF_LAN_OK_JS" >/dev/null 2>&1
assert_eq "0" "$?" "hostfact local-ctx lan ok: without the flag the old scan is clean"
HF_OUT="$(AUTOPILOT_OUTBOUND_HOST_NAMES="$HF_NAMES" node "$SCAN" --host-facts "$HF_LAN_OK_JS" 2>&1)"
assert_eq "0" "$?" "hostfact local-ctx lan ok: bare obj.internal = 1 and cfg.lan are not hosts"
assert_not_contains "$HF_OUT" "host_fact" "hostfact local-ctx lan ok: no host_fact category reported"
# Config and doc files keep blocking (no code context at all).
HF_CTX_MD="$TEST_TMP/hf-ctx-host.md"
printf 'backup to %s nightly\n' "$HF_NODE7" > "$HF_CTX_MD"
HF_OUT="$(AUTOPILOT_OUTBOUND_HOST_NAMES="$HF_NAMES" node "$SCAN" --host-facts "$HF_CTX_MD" 2>&1)"
assert_eq "1" "$?" "hostfact local-ctx md: a .local hostname in a doc file is a hit"
assert_contains "$HF_OUT" ":1: host_fact" "hostfact local-ctx md: category host_fact"
HF_CTX_JSON="$TEST_TMP/hf-ctx-host.json"
printf '{"target": "%s"}\n' "$HF_NODE7" > "$HF_CTX_JSON"
HF_OUT="$(AUTOPILOT_OUTBOUND_HOST_NAMES="$HF_NAMES" node "$SCAN" --host-facts "$HF_CTX_JSON" 2>&1)"
assert_eq "1" "$?" "hostfact local-ctx json: a .local hostname in a config file is a hit"
assert_contains "$HF_OUT" ":1: host_fact" "hostfact local-ctx json: category host_fact"
# git diff: the file kind comes from the +++ header; the +, - or space prefix is not code.
HF_CTX_DIFF_JS="$TEST_TMP/hf-ctx-code.diff"
{ printf 'diff --git a/app.js b/app.js\n'
  printf -- '--- a/app.js\n'
  printf '+++ b/app.js\n'
  printf '@@ -1,2 +1,3 @@\n'
  printf ' const ref = doc.local;\n'
  printf -- '-if (table.local === 2) return;\n'
  printf '+const host = "%s";\n' "$HF_PRINTER7"; } > "$HF_CTX_DIFF_JS"
HF_OUT="$(AUTOPILOT_OUTBOUND_HOST_NAMES="$HF_NAMES" node "$SCAN" --host-facts "$HF_CTX_DIFF_JS" 2>&1)"
assert_eq "1" "$?" "hostfact local-ctx diff js: only the added string line of the .js hunk hits"
assert_contains "$HF_OUT" ":7: host_fact" "hostfact local-ctx diff js: the added string line hits"
assert_not_contains "$HF_OUT" ":5:" "hostfact local-ctx diff js: a context line's bare .local is property access"
assert_not_contains "$HF_OUT" ":6:" "hostfact local-ctx diff js: a removed line's bare .local is property access"
HF_CTX_DIFF_MD="$TEST_TMP/hf-ctx-doc.diff"
{ printf 'diff --git a/notes.md b/notes.md\n'
  printf -- '--- a/notes.md\n'
  printf '+++ b/notes.md\n'
  printf '@@ -1 +1 @@\n'
  printf -- '-old target\n'
  printf '+backup to %s nightly\n' "$HF_NODE7"; } > "$HF_CTX_DIFF_MD"
HF_OUT="$(AUTOPILOT_OUTBOUND_HOST_NAMES="$HF_NAMES" node "$SCAN" --host-facts "$HF_CTX_DIFF_MD" 2>&1)"
assert_eq "1" "$?" "hostfact local-ctx diff md: the .md hunk keeps blocking"
assert_contains "$HF_OUT" ":6: host_fact" "hostfact local-ctx diff md: the added line hits"
HF_CTX_DIFF_BAD="$TEST_TMP/hf-ctx-undiffable.diff"
printf 'diff --git a/x b/x\n+backup to %s nightly\n' "$HF_NODE7" > "$HF_CTX_DIFF_BAD"
HF_OUT="$(AUTOPILOT_OUTBOUND_HOST_NAMES="$HF_NAMES" node "$SCAN" --host-facts "$HF_CTX_DIFF_BAD" 2>&1)"
assert_eq "1" "$?" "hostfact local-ctx diff undiffable: a hunk with no determined file keeps blocking"
assert_contains "$HF_OUT" ":2: host_fact" "hostfact local-ctx diff undiffable: the added line hits"

# List file missing: one warning line, and the three built-in kinds still scan.
HF_OUT="$(AUTOPILOT_OUTBOUND_HOST_NAMES="$TEST_TMP/hf-absent" node "$SCAN" --host-facts \
  "$(hf_file mixed "gateway ${HF_IP} then ${HF_SSH} then ${HF_SUFFIXED}")" 2>&1)"
assert_contains "$HF_OUT" "主機名單沒有載入，這次沒有查名字" "hostfact: a missing list file is never silent"
assert_contains "$HF_OUT" ":1: host_fact" "hostfact: built-in kinds still scan without the list"

# Without the flag, host-fact-laden content behaves exactly like the old scanner: clean, silent.
HF_BOTH="$(hf_file both "gateway ${HF_IP}, ${HF_SSH}, ${HF_SUFFIXED}, ${HF_LISTNAME}")"
node "$SCAN" "$HF_BOTH" >/dev/null 2>&1
assert_eq "0" "$?" "hostfact: no-flag run of host-fact content is clean"
HF_OUT="$(node "$SCAN" "$HF_BOTH" 2>&1)"
assert_eq "" "$HF_OUT" "hostfact: no-flag run prints nothing"

# The five exit codes, one each (2 also outranks 1/3/4; 1 outranks 3/4).
HF_CLEAN="$(hf_file clean "just prose, nothing here")"
AUTOPILOT_OUTBOUND_HOST_NAMES="$HF_NAMES" node "$SCAN" --host-facts "$HF_CLEAN" >/dev/null 2>&1
assert_eq "0" "$?" "hostfact rc0: clean with the list loaded"
HF_OUT="$(AUTOPILOT_OUTBOUND_HOST_NAMES="$HF_NAMES" node "$SCAN" --host-facts "$HF_BOTH" 2>&1)"
assert_eq "1" "$?" "hostfact rc1: hit"
node "$SCAN" --host-facts "$TEST_TMP/hf-missing-file.txt" >/dev/null 2>&1
assert_eq "2" "$?" "hostfact rc2: unreadable file"
env -u AUTOPILOT_OUTBOUND_HOST_NAMES node "$SCAN" --host-facts "$TEST_TMP/hf-missing-file.txt" >/dev/null 2>&1
assert_eq "2" "$?" "hostfact rc2: unreadable outranks the unset-list case"
env -u AUTOPILOT_OUTBOUND_HOST_NAMES node "$SCAN" --host-facts "$HF_CLEAN" >/dev/null 2>&1
assert_eq "3" "$?" "hostfact rc3: flag on, list env unset, clean content"
AUTOPILOT_OUTBOUND_HOST_NAMES="$TEST_TMP/hf-absent" node "$SCAN" --host-facts "$HF_CLEAN" >/dev/null 2>&1
assert_eq "4" "$?" "hostfact rc4: list env set but the file is missing"
node "$SCAN" --host-facts=banana "$HF_CLEAN" >/dev/null 2>&1
assert_eq "2" "$?" "hostfact: a flag value that is neither empty nor strict is a usage error"

# Strict vs lenient: a list name inside a /home/<name>/ or /fast/<name>/ worktree path.
HF_PATH="$(hf_file path "worktree /home/${HF_LISTNAME}/src and /fast/NAS-SITE/run")"
HF_OUT="$(AUTOPILOT_OUTBOUND_HOST_NAMES="$HF_NAMES" node "$SCAN" --host-facts "$HF_PATH" 2>&1)"
assert_eq "0" "$?" "hostfact lenient: a worktree path mention is not a hit"
assert_contains "$HF_OUT" "名單內主機名出現在工作樹路徑" "hostfact lenient: the path mention warns on stderr"
HF_OUT="$(AUTOPILOT_OUTBOUND_HOST_NAMES="$HF_NAMES" node "$SCAN" --host-facts=strict "$HF_PATH" 2>&1)"
assert_eq "1" "$?" "hostfact strict: the same path mention is a hit"
assert_contains "$HF_OUT" ":1: host_fact" "hostfact strict: category host_fact"

# ── kind 4, whole-word boundary: a boundary is any neighbour that is not an ASCII letter ──
# or digit (no minimum length). A shorter second list name so substring shapes are testable.
# The hit cases are red on the old rules, which treated - _ and a following . as token chars.
HF_SHORT_NAME="bar"
HF_SHORT_NAMES="$TEST_TMP/hf-names-short.txt"
printf '%s\n' "$HF_SHORT_NAME" > "$HF_SHORT_NAMES"
hf_list_run() { # hf_list_run NAMES_FILE CONTENT -> flagged lenient scan, output in HF_OUT
  hf_file listcase "$2" > /dev/null
  HF_OUT="$(AUTOPILOT_OUTBOUND_HOST_NAMES="$1" node "$SCAN" --host-facts "$TEST_TMP/hf-listcase.txt" 2>&1)"
}
for hf_bnd in "hyphen|${HF_SHORT_NAME}-1" "underscore|${HF_SHORT_NAME}_x" "dot|${HF_SHORT_NAME}.example"; do
  hf_kind="${hf_bnd%%|*}"; hf_shape="${hf_bnd#*|}"
  hf_list_run "$HF_SHORT_NAMES" "reboot ${hf_shape} first"
  assert_eq "1" "$?" "hostfact boundary $hf_kind: $hf_shape is a whole-word hit"
  assert_contains "$HF_OUT" ":1: host_fact" "hostfact boundary $hf_kind: category host_fact"
done
# 反面題: a name inside a longer word is not a match — foobar is not bar, nor bar1 or 1bar2.
hf_list_run "$HF_SHORT_NAMES" "the foobar bar1 1bar2 shapes stay whole"
assert_eq "0" "$?" "hostfact boundary: a name embedded in a longer word is not a match"

# ── kind 4, account path exception: only the FIRST segment after /home/ or /fast/ ──
# A name that is only part of the segment still warns (red on the old rules, which needed the
# name to be the whole segment AND the next character to be a slash).
# The home prefix itself is assembled from fragments at runtime — no /home/<account> path
# literal in this source (same leak-guard as the addresses above).
HF_HOME_PFX='/ho''me/'
hf_list_run "$HF_SHORT_NAMES" "worktree ${HF_HOME_PFX}foo-${HF_SHORT_NAME}/src"
assert_eq "0" "$?" "hostfact account-path: a name inside the first segment only warns"
assert_contains "$HF_OUT" "名單內主機名出現在工作樹路徑" "hostfact account-path: the partial-segment mention warns on stderr"
HF_STRICT_OUT="$(AUTOPILOT_OUTBOUND_HOST_NAMES="$HF_SHORT_NAMES" node "$SCAN" --host-facts=strict "$TEST_TMP/hf-listcase.txt" 2>&1)"
assert_eq "1" "$?" "hostfact account-path: the same partial mention is a hit under strict"
assert_contains "$HF_STRICT_OUT" ":1: host_fact" "hostfact account-path: strict category host_fact"
# The segment may also end at end of line — no trailing slash needed.
hf_list_run "$HF_SHORT_NAMES" "worktree /home/${HF_SHORT_NAME}"
assert_eq "0" "$?" "hostfact account-path: the segment may end at end of line"
# ... and /fast/ behaves the same as /home/.
hf_list_run "$HF_SHORT_NAMES" "worktree /fast/x-${HF_SHORT_NAME}/y"
assert_eq "0" "$?" "hostfact account-path: /fast/ first-segment partial mention warns"
# 反面題: the exception is only valid in the first segment — a later segment is a real hit.
hf_list_run "$HF_SHORT_NAMES" "worktree ${HF_HOME_PFX}team/${HF_SHORT_NAME}/run"
assert_eq "1" "$?" "hostfact account-path: a second-segment mention is a real hit"
assert_contains "$HF_OUT" ":1: host_fact" "hostfact account-path: second-segment category host_fact"
# 反面題: a mention after the segment end (quote or whitespace closed it) is a real hit too.
hf_list_run "$HF_SHORT_NAMES" "worktree \"${HF_HOME_PFX}foo\" ${HF_SHORT_NAME} now"
assert_eq "1" "$?" "hostfact account-path: a mention after the segment end is a real hit"

# ── kind 2, ssh target with a dotted-quad address: public ones count, doc ranges do not ──
HF_NUMPUB="$(printf '9.9.9.%d' 9)"
HF_DOC_SSH="$(printf '192.0.2.%d' 9)"
HF_PKGVER='pkg''@''1.2.3'
HF_CJKVER='套件''@''1.2.3'
for hf_num in \
  "cmd|run ssh ${HF_USER}@${HF_NUMPUB} then exit" \
  "path|${HF_USER}@${HF_NUMPUB}:/srv/spool" \
  "digit-user|ssh 42ops@${HF_NUMPUB}"; do
  hf_kind="${hf_num%%|*}"; hf_body="${hf_num#*|}"
  hf_file "sshnum-$hf_kind" "$hf_body" > /dev/null
  node "$SCAN" "$TEST_TMP/hf-sshnum-$hf_kind.txt" > /dev/null 2>&1
  assert_eq "0" "$?" "hostfact sshnum $hf_kind: the old letter-host rules stay clean (red on old)"
  HF_OUT="$(AUTOPILOT_OUTBOUND_HOST_NAMES="$HF_NAMES" node "$SCAN" --host-facts "$TEST_TMP/hf-sshnum-$hf_kind.txt" 2>&1)"
  assert_eq "1" "$?" "hostfact sshnum $hf_kind: a dotted-quad ssh target is a hit"
  assert_contains "$HF_OUT" ":1: host_fact" "hostfact sshnum $hf_kind: category host_fact"
done
# 反面題: the documentation example ranges are skipped, and version-like user@1.2.3 (even
# with a CJK package name) is not an ssh target.
hf_file sshnum-excl "ssh admin@${HF_DOC_SSH} docs, upgrade ${HF_PKGVER} and ${HF_CJKVER} nightly" > /dev/null
node "$SCAN" "$TEST_TMP/hf-sshnum-excl.txt" > /dev/null 2>&1
assert_eq "0" "$?" "hostfact sshnum excl: old scan clean"
HF_OUT="$(AUTOPILOT_OUTBOUND_HOST_NAMES="$HF_NAMES" node "$SCAN" --host-facts "$TEST_TMP/hf-sshnum-excl.txt" 2>&1)"
assert_eq "0" "$?" "hostfact sshnum excl: doc ranges and package versions are not hits"
# 反面題: each of the three documentation example /24s as an ssh target stays clean. The third
# (203.0.113.0/24) is red while isDocRangeV4 still writes that range's second number as 2.
for hf_doc in "docA|${HF_DOC_A}" "docB|${HF_DOC_B}" "docC|${HF_DOC_C}"; do
  hf_kind="${hf_doc%%|*}"; hf_addr="${hf_doc#*|}"
  hf_file "sshnum-doc-$hf_kind" "run ssh ${HF_USER}@${hf_addr} then exit" > /dev/null
  node "$SCAN" "$TEST_TMP/hf-sshnum-doc-$hf_kind.txt" > /dev/null 2>&1
  assert_eq "0" "$?" "hostfact sshnum doc $hf_kind: the old scan stays clean"
  HF_OUT="$(AUTOPILOT_OUTBOUND_HOST_NAMES="$HF_NAMES" node "$SCAN" --host-facts "$TEST_TMP/hf-sshnum-doc-$hf_kind.txt" 2>&1)"
  assert_eq "0" "$?" "hostfact sshnum doc $hf_kind: a doc-range ssh target is not a hit"
done
# 對照題 (negative control): the same shape whose second number is 2 — not a documentation
# range, so the identical ssh target is a real hit.
HF_DOC_203X="$(printf '203.%d.%d.%d' 2 113 9)"
hf_file sshnum-doc203x "run ssh ${HF_USER}@${HF_DOC_203X} then exit" > /dev/null
node "$SCAN" "$TEST_TMP/hf-sshnum-doc203x.txt" > /dev/null 2>&1
assert_eq "0" "$?" "hostfact sshnum doc203x: the old scan stays clean"
HF_OUT="$(AUTOPILOT_OUTBOUND_HOST_NAMES="$HF_NAMES" node "$SCAN" --host-facts "$TEST_TMP/hf-sshnum-doc203x.txt" 2>&1)"
assert_eq "1" "$?" "hostfact sshnum doc203x: a 203.2.113.x ssh target is a hit"
assert_contains "$HF_OUT" ":1: host_fact" "hostfact sshnum doc203x: category host_fact"

# dispatch-review.sh, external engine: a host fact in the diff refuses the dispatch, stub never invoked.
# The list env is set here (the operator's list is configured): with it unset the scanner exits
# 3 — warn and send — which the hetero rc-3 case below covers.
printf 'diff --git a/x.sh b/x.sh\n--- a/x.sh\n+++ b/x.sh\n@@ -1 +1 @@\n-old\n+%s\n' "$HF_SSH" > "$TEST_TMP/hf-leak.diff"
rm -f "$SENTINEL"
HF_RV="$(AUTOPILOT_OUTBOUND_HOST_NAMES="$HF_NAMES" DISPATCH_QUIET=1 bash "$REPO_ROOT/scripts/dispatch-review.sh" --runner codex --model gpt-test --diff-file "$TEST_TMP/hf-leak.diff" --bin "$REVIEW_STUB" 2>&1)"; HF_RV_RC=$?
assert_neq "0" "$HF_RV_RC" "hostfact review: external engine refuses on a host fact"
assert_file_absent "$SENTINEL" "hostfact review: stub runner never invoked"
assert_contains "$HF_RV" "行: host_fact" "hostfact review: reason carries the host_fact rule name"
assert_not_contains "$HF_RV" "$HF_USER" "hostfact review: the user@host text is never printed"

# dispatch-review.sh, local endpoint (--runner local → llmgw): no flag, no host-fact scan, sent on.
HF_RL="$(AUTOPILOT_ENDPOINT_LLMGW_URL="http://127.0.0.1:18642" AUTOPILOT_ENDPOINT_LLMGW_TOKEN="test-token" \
  AUTOPILOT_ENDPOINT_PREPROBE=off DISPATCH_QUIET=1 bash "$REPO_ROOT/scripts/dispatch-review.sh" \
  --runner local --model glimmer-1.5 --diff-file "$TEST_TMP/hf-leak.diff" --bin "$REVIEW_STUB" 2>&1)"
assert_contains "$HF_RL" '"endpoint": "llmgw"' "hostfact review local: resolved past endpoint setup"
assert_not_contains "$HF_RL" "host_fact" "hostfact review local: the host fact did not block"
assert_not_contains "$HF_RL" "outbound_secret" "hostfact review local: no outbound-scan refusal"
assert_not_contains "$HF_RL" "主機名單沒有載入" "hostfact review local: the flag is not passed, so no list warning"

# dispatch-author.sh: external engine refuses; local endpoint sends the same prompt through.
printf 'Deploy to %s tonight.\n' "$HF_SUFFIXED" > "$TEST_TMP/hf-prompt.txt"
rm -f "$SENTINEL"
HF_AU="$(AUTOPILOT_OUTBOUND_HOST_NAMES="$HF_NAMES" DISPATCH_QUIET=1 bash "$REPO_ROOT/scripts/dispatch-author.sh" --runner codex --model gpt-test --prompt-file "$TEST_TMP/hf-prompt.txt" --bin "$REVIEW_STUB" 2>&1)"; HF_AU_RC=$?
assert_eq "3" "$HF_AU_RC" "hostfact author: external engine is runner_failed (exit 3)"
assert_file_absent "$SENTINEL" "hostfact author: stub runner never invoked"
assert_contains "$HF_AU" "host_fact" "hostfact author: reason names the host_fact rule"
HF_AL="$(AUTOPILOT_ENDPOINT_LLMGW_URL="http://127.0.0.1:18642" AUTOPILOT_ENDPOINT_LLMGW_TOKEN="test-token" \
  AUTOPILOT_ENDPOINT_PREPROBE=off DISPATCH_QUIET=1 bash "$REPO_ROOT/scripts/dispatch-author.sh" \
  --runner local --model glimmer-1.5 --prompt-file "$TEST_TMP/hf-prompt.txt" --bin "$REVIEW_STUB" 2>&1)"
assert_contains "$HF_AL" '"endpoint": "llmgw"' "hostfact author local: resolved past endpoint setup"
assert_not_contains "$HF_AL" "host_fact" "hostfact author local: the host fact did not block"
assert_not_contains "$HF_AL" "outbound_secret" "hostfact author local: no outbound-scan refusal"

# dispatch-hetero.sh: external engine (grok) refuses on a host-fact brief, no spawn; and with the
# list env unset a clean brief warns (rc 3 → the rail sends anyway) and the stub runs.
printf 'Deploy to %s tonight.\n' "$HF_SUFFIXED" > "$TEST_TMP/hf-hetero-leak.txt"
rm -f "$SENTINEL"
HT_HF_OUT="$(cd "$HREPO" && env -u AUTOPILOT_GROK_EFFORT_PROBE \
  -u AUTOPILOT_FLEET_TASK -u AUTOPILOT_UPSTREAM_TASK_ID -u AUTOPILOT_PARENT_RUN_ID \
  -u AUTOPILOT_ROOT_RUN_ID AUTOPILOT_OUTBOUND_HOST_NAMES="$HF_NAMES" \
  AUTOPILOT_DISPATCH_ROLE=probe-outbound-secret-scan \
  AUTOPILOT_TEST_CN_GATE_OFF=1 FLEET_BIN="$FLEET_SENTINEL_DIR/fleet" \
  AUTOPILOT_FLEET_BIN="$FLEET_SENTINEL_DIR/fleet" \
  DISPATCH_QUIET=1 PATH="$HSTUB_DIR:$_keep_path" \
  bash "$HETERO" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --model grok-test \
  --grok-bin "$HSTUB_DIR/grok" --prompt-file "$TEST_TMP/hf-hetero-leak.txt" \
  --branch hands/outbound-hostfact --context-window off \
  --scaffold-tier off --skill-mode off 2>&1)"; HT_HF_RC=$?
assert_eq "2" "$HT_HF_RC" "hostfact hetero: leaked host fact is precondition_failed (exit 2), no spawn"
assert_file_absent "$SENTINEL" "hostfact hetero: stub runner never invoked"
assert_contains "$HT_HF_OUT" "host_fact" "hostfact hetero: reason names the host_fact rule"
printf 'Just compile the list and stop.\n' > "$TEST_TMP/hf-hetero-clean.txt"
rm -f "$SENTINEL"
HT_HF2_OUT="$(cd "$HREPO" && env -u AUTOPILOT_GROK_EFFORT_PROBE \
  -u AUTOPILOT_FLEET_TASK -u AUTOPILOT_UPSTREAM_TASK_ID -u AUTOPILOT_PARENT_RUN_ID \
  -u AUTOPILOT_ROOT_RUN_ID -u AUTOPILOT_OUTBOUND_HOST_NAMES \
  AUTOPILOT_DISPATCH_ROLE=probe-outbound-secret-scan \
  AUTOPILOT_TEST_CN_GATE_OFF=1 FLEET_BIN="$FLEET_SENTINEL_DIR/fleet" \
  AUTOPILOT_FLEET_BIN="$FLEET_SENTINEL_DIR/fleet" \
  DISPATCH_QUIET=1 PATH="$HSTUB_DIR:$_keep_path" \
  bash "$HETERO" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --model grok-test \
  --grok-bin "$HSTUB_DIR/grok" --prompt-file "$TEST_TMP/hf-hetero-clean.txt" \
  --branch hands/outbound-hostfact-clean --context-window off \
  --scaffold-tier off --skill-mode off 2>&1)"; HT_HF2_RC=$?
assert_contains "$HT_HF2_OUT" "主機名單沒有載入，這次沒有查名字" "hostfact hetero rc3: the unset-list warning is on stderr"
assert_file_exists "$SENTINEL" "hostfact hetero rc3: the rail warns and sends anyway"

# ── dispatch-hetero.sh, LOCAL seat (--runner local): the SAME host-fact brief the external
# engine above was refused on passes the outbound scan unscanned — the fake engine runs and
# the output carries no host_fact (the rail's local judgments skip --host-facts; the list env
# is set here, which without the flag the scanner never consults). A listed local endpoint
# forces the sealed exam sandbox, so the shared fake bwrap (installed before lib.sh) plays
# the sealed argv and the stub claude is the engine; every path is assembled at runtime.
export AUTOPILOT_ENDPOINTS_ENV="$TEST_TMP/absent-endpoints.env"
: > "$AUTOPILOT_ENDPOINTS_ENV"
chmod 600 "$AUTOPILOT_ENDPOINTS_ENV"
mkdir -p "$TEST_TMP/bin" "$TEST_TMP/no-gw-tokens" "$TEST_TMP/hf-worktrees"
sealed_fixture_install "$TEST_TMP/bin"
HF_REAP_Q="$(printf '%q' "$TEST_TMP/bin/sealed-fixture-reap-own-bridge")"
HF_LOG_Q="$(printf '%q' "$TEST_TMP/bin/.sealed-fixture-bridge-pids")"
HF_SENTINEL_Q="$(printf '%q' "$SENTINEL")"
cat > "$TEST_TMP/bin/claude" <<STUB_HEADER
#!/usr/bin/env bash
# Record and end THIS run's exam-key-proxy bridge (a child of this worker). The paths are
# baked in: the worker env is env -i'd, so no fixture variable reaches this script.
__sf_reap=$HF_REAP_Q
__sf_log=$HF_LOG_Q
hf_sentinel=$HF_SENTINEL_Q
trap '"\$__sf_reap" "\$__sf_log"' EXIT
STUB_HEADER
cat >> "$TEST_TMP/bin/claude" <<'STUB'
cat >/dev/null
touch "$hf_sentinel"
echo done > hf-local-probe.txt
git add hf-local-probe.txt
git -c user.name=fixture -c user.email=fixture commit -q -m "hostfact local probe"
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
STUB
chmod +x "$TEST_TMP/bin/claude"
hf_hetero_local_run() { # hf_hetero_local_run RUNS_DIR RUN_ID BRANCH SCRIPT -> HF_LM_OUT/HF_LM_RC
  HF_LM_OUT="$(cd "$HREPO" && env -u AUTOPILOT_GROK_EFFORT_PROBE \
    -u AUTOPILOT_FLEET_TASK -u AUTOPILOT_UPSTREAM_TASK_ID -u AUTOPILOT_PARENT_RUN_ID \
    -u AUTOPILOT_ROOT_RUN_ID -u ANTHROPIC_CUSTOM_HEADERS \
    AUTOPILOT_OUTBOUND_HOST_NAMES="$HF_NAMES" \
    AUTOPILOT_DISPATCH_ROLE=probe-outbound-secret-scan \
    AUTOPILOT_TEST_CN_GATE_OFF=1 FLEET_BIN="$FLEET_SENTINEL_DIR/fleet" \
    AUTOPILOT_FLEET_BIN="$FLEET_SENTINEL_DIR/fleet" \
    AUTOPILOT_LANE=probe-lane \
    AUTOPILOT_ENDPOINT_GLM_LOCAL_URL="http://127.0.0.1:9" \
    AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN="glm-local-fake-token" \
    AUTOPILOT_ENDPOINT_GLM_LOCAL_TRANSPORT=plaintext-private \
    AUTOPILOT_ENDPOINT_PREPROBE=off \
    AUTOPILOT_GATEWAY_TOKEN_DIR="$TEST_TMP/no-gw-tokens" \
    AUTOPILOT_DISPATCH_RUNS_DIR="$1" \
    XDG_RUNTIME_DIR= DISPATCH_DETACH=0 AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1 \
    PATH="$TEST_TMP/bin:$HSTUB_DIR:$_keep_path" \
    bash "$4" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner local --endpoint glm_local --model GLM-5.3-Flash \
    --worktree-parent "$TEST_TMP/hf-worktrees" --allow-parallel --run-id "$2" \
    --pin-reason "test fixture" --prompt-file "$TEST_TMP/hf-hetero-leak.txt" \
    --branch "$3" --context-window off \
    --scaffold-tier off --skill-mode off 2>&1)"; HF_LM_RC=$?
}
HF_LM_RUNS="$TEST_TMP/runs-hf-lm"; mkdir -p "$HF_LM_RUNS"; chmod 700 "$HF_LM_RUNS"
rm -f "$SENTINEL"
hf_hetero_local_run "$HF_LM_RUNS" hf-local-1 hands/outbound-local "$HETERO"
assert_eq "0" "$HF_LM_RC" "hostfact hetero local: the local seat sends a host-fact brief (exit 0)"
assert_file_exists "$SENTINEL" "hostfact hetero local: the fake engine ran"
assert_contains "$HF_LM_OUT" '"runner": "local"' "hostfact hetero local: the result records the local seat"
assert_not_contains "$HF_LM_OUT" "host_fact" "hostfact hetero local: no host_fact refusal in the output"
assert_not_contains "$HF_LM_OUT" "$HF_SUFFIXED" "hostfact hetero local: the host-fact text is not echoed"

# 變異 negative control: copy the rail into this test's temp dir (symlinked siblings, so the
# copy's SELF_DIR still resolves its libs) and make the LOCAL seat carry --host-facts too.
# The same dispatch must then refuse before the spawn: the case above goes red on this
# mutation, so it really pins the local-seat exemption and not an accident of the stub.
HF_MUT="$TEST_TMP/hetero-mut"
HF_MUT_SCRIPTS="$HF_MUT/scripts"
mkdir -p "$HF_MUT_SCRIPTS"
for _hf_e in "$REPO_ROOT/"*; do
  _hf_b="$(basename "$_hf_e")"
  [ "$_hf_b" = "scripts" ] && continue
  ln -s "$_hf_e" "$HF_MUT/$_hf_b"
done
for _hf_e in "$REPO_ROOT/scripts/"*; do
  _hf_b="$(basename "$_hf_e")"
  [ "$_hf_b" = "dispatch-hetero.sh" ] && continue
  ln -s "$_hf_e" "$HF_MUT_SCRIPTS/$_hf_b"
done
cp "$HETERO" "$HF_MUT_SCRIPTS/dispatch-hetero.sh"
node -e 'const fs=require("fs"),[f,from,to]=process.argv.slice(1);const s=fs.readFileSync(f,"utf8");if(!s.includes(from))process.exit(3);fs.writeFileSync(f,s.replace(from,to));' \
  "$HF_MUT_SCRIPTS/dispatch-hetero.sh" \
  '_HF_FLAGS=""; [ "$_hf_local" -eq 0 ] && _HF_FLAGS="--host-facts"' \
  '_HF_FLAGS="--host-facts"'
assert_eq "0" "$?" "hostfact hetero local: the mutation landed on the copied rail"
HF_MUT_RUNS="$TEST_TMP/runs-hf-lm-mut"; mkdir -p "$HF_MUT_RUNS"; chmod 700 "$HF_MUT_RUNS"
rm -f "$SENTINEL"
hf_hetero_local_run "$HF_MUT_RUNS" hf-local-mut hands/outbound-local-mut "$HF_MUT_SCRIPTS/dispatch-hetero.sh"
assert_eq "2" "$HF_LM_RC" "hostfact hetero local mutant: the local seat refuses on a host fact (exit 2)"
assert_file_absent "$SENTINEL" "hostfact hetero local mutant: the engine is never invoked"
assert_contains "$HF_LM_OUT" "outbound_secret：送出檔（任務書）" "hostfact hetero local mutant: the reason names the sent brief"
assert_contains "$HF_LM_OUT" "行: host_fact" "hostfact hetero local mutant: the reason carries the host_fact rule"
sealed_fixture_shim_leak_check outbound-hostfact-local
sealed_fixture_cleanup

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
check_hit urlcred-reserved-private "$(urlcred_host "$(printf '203.0.113.%d/x' 10)")" url_credentials "$U_BADPW"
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
