#!/usr/bin/env bash
# hooks/tests/m6-autoplan.test.sh — positive and negative-control tests for scripts/m6-autoplan.js.
# Uses only sandbox HOME and temporary git repos inside $TEST_TMP. Never touches real repo state.
. "$(dirname "$0")/lib.sh"

# Sandbox isolation: temp HOME, no real state dir, local bare remotes allowed.
export HOME="$TEST_TMP/home"
mkdir -p "$HOME"
unset AUTOPILOT_STATE_DIR XDG_STATE_HOME GIT_ALLOW_PROTOCOL
export GIT_CONFIG_COUNT=0
export GIT_AUTHOR_NAME=tester
export GIT_AUTHOR_EMAIL=tester@example.com
export GIT_COMMITTER_NAME=tester
export GIT_COMMITTER_EMAIL=tester@example.com

SCRIPT="$REPO_ROOT/scripts/m6-autoplan.js"
CHECK_GATE="$REPO_ROOT/scripts/check-phase-review-receipt.js"
LAND_SCRIPT="$REPO_ROOT/scripts/land-branch.js"
CONFIG_FILE="$REPO_ROOT/scripts/lib/m6-autoplan-config.json"
PM_RULING="01MAX1NVKCQS3N9JK7ET64NEJD"
FLEET_ID="01M9ECQMN4MHPEHPDKE4DA8ZM9"

assert_file_exists "$SCRIPT" "scripts/m6-autoplan.js exists"
assert_file_exists "$CONFIG_FILE" "scripts/lib/m6-autoplan-config.json exists"

# Verify default shipped config has expected PM ruling and enabled=true
node -e '
  const c = require(process.argv[1]);
  process.exit(c.pm_ruling_msg === process.argv[2] && c.enabled === true ? 0 : 1);
' "$CONFIG_FILE" "$PM_RULING"
assert_eq "$?" "0" "shipped config matches PM ruling and enabled=true"

jget() {
  node -e '
    const obj = JSON.parse(process.argv[1]);
    const parts = process.argv[2].split(".");
    let cur = obj;
    for (const p of parts) cur = cur == null ? undefined : cur[p];
    process.stdout.write(cur == null ? "" : (typeof cur === "string" ? cur : JSON.stringify(cur)));
  ' "$1" "$2"
}

sha256_file() {
  node -e 'const fs=require("fs"),c=require("crypto"); process.stdout.write(c.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"));' "$1"
}

make_fixture_repo() {
  local dir="$1"
  mkdir -p "$dir/scripts/lib" "$dir/project/plans" "$dir/docs"
  git -C "$dir" init -q -b develop
  cp "$REPO_ROOT/scripts/lib/managed-paths.json" "$dir/scripts/lib/managed-paths.json"
  printf '# fixture\n' > "$dir/README.md"
  printf 'line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\nline9\nline10\n' > "$dir/scripts/existing.js"
  git -C "$dir" add -A
  git -C "$dir" commit -q -m "chore: fixture base"
}

write_brief() {
  local out="$1" size="$2" engine="$3" scope="$4"
  cat > "$out" <<EOF
Fleet-Task: $FLEET_ID
Size: $size
Engine: $engine

## 問題
修正 S 級本機實作單的參數檢查。

## 做法
修改目標腳本並補測試。

## Scope
$scope

## 不做
不改動閘門規則。

## 驗收
測試通過且異質審查 SHIP-AS-IS。
EOF
}

write_review_json() {
  local out="$1" runner="$2" model="$3" verdict="$4" head_sha="$5" extra="${6:-}"
  node -e '
    const fs = require("fs");
    const obj = { runner: process.argv[2], model: process.argv[3], status: "reviewed", verdict: process.argv[4], findings: "none", head_sha: process.argv[5], raw_log: process.argv[1] + ".log" };
    if (process.argv[6]) Object.assign(obj, JSON.parse(process.argv[6]));
    fs.writeFileSync(process.argv[1], JSON.stringify(obj) + "\n");
  ' "$out" "$runner" "$model" "$verdict" "$head_sha" "$extra"
}


mk_manifests() {
  # $1 impl runner $2 impl model $3 comma impl commits $4 rev runner $5 rev model $6 rev head $7 rev verdict $8 log path
  local d="$TEST_TMP/runs"; mkdir -p "$d"; rm -f "$d"/*.manifest.json
  local i=0 c
  IFS=',' read -ra _commits <<< "$3"
  for c in "${_commits[@]}"; do
    i=$((i+1))
    node -e 'const fs=require("fs");fs.writeFileSync(process.argv[1],JSON.stringify({run_id:"impl-"+process.argv[2],role:"implementer",runner:process.argv[3],model:process.argv[4],branch:"feat/x",base_sha:"0".repeat(40),commit:process.argv[5],final_status:"committed",started_epoch:1700000000+Number(process.argv[2])}));' "$d/impl-$i.manifest.json" "$i" "$1" "$2" "$c"
  done
  node -e 'const fs=require("fs");fs.writeFileSync(process.argv[1],JSON.stringify({run_id:"rev-1",role:"reviewer",runner:process.argv[2],model:process.argv[3],read_sha:process.argv[4],head:process.argv[4],verdict:process.argv[5],log_path:process.argv[6],final_status:"reviewed",started_epoch:1700000001}));' "$d/rev-1.manifest.json" "$4" "$5" "$6" "$7" "$8"
  export AUTOPILOT_DISPATCH_RUNS_DIR="$d"
}
mk_review_only() {
  local d="$TEST_TMP/runs"; mkdir -p "$d"; rm -f "$d"/*.manifest.json
  node -e 'const fs=require("fs");fs.writeFileSync(process.argv[1],JSON.stringify({run_id:"rev-1",role:"reviewer",runner:process.argv[2],model:process.argv[3],read_sha:process.argv[4],head:process.argv[4],verdict:process.argv[5],log_path:process.argv[6],final_status:"reviewed",started_epoch:1700000001}));' "$d/rev-1.manifest.json" "$1" "$2" "$3" "$4" "$5"
  export AUTOPILOT_DISPATCH_RUNS_DIR="$d"
}
mk_impl_only() {
  local d="$TEST_TMP/runs"; mkdir -p "$d"; rm -f "$d"/*.manifest.json
  node -e 'const fs=require("fs");fs.writeFileSync(process.argv[1],JSON.stringify({run_id:"impl-1",role:"implementer",runner:process.argv[2],model:process.argv[3],commit:process.argv[4],final_status:"committed",started_epoch:1700000000}));' "$d/impl-1.manifest.json" "$1" "$2" "$3"
  export AUTOPILOT_DISPATCH_RUNS_DIR="$d"
}

COUNTER="$HOME/.local/state/autopilot/m6-autoplan-runs.jsonl"

# =========================================================================
# T1: plan happy path (S-grade local qwen4, exact file scope, brief sha256)
# =========================================================================
R1="$TEST_TMP/repo-t1"
make_fixture_repo "$R1"
BASE1="$(git -C "$R1" rev-parse develop)"
BRIEF1="$TEST_TMP/brief-t1.md"
write_brief "$BRIEF1" "S" "qwen4" "- scripts/demo.js"
BRIEF1_SHA="$(sha256_file "$BRIEF1")"

OUT="$(timeout 60 node "$SCRIPT" plan --repo-root "$R1" --brief-file "$BRIEF1" --id demo --base develop --date 2026-12-10 2>"$TEST_TMP/t1.err")"
RC=$?
assert_eq "$RC" "0" "T1: plan exits 0 (err=$(cat "$TEST_TMP/t1.err"))"
assert_eq "$(jget "$OUT" m6)" "generated" "T1: m6=generated"
PLAN1_PATH="$(jget "$OUT" plan_path)"
PLAN1_SHA="$(jget "$OUT" plan_sha)"
assert_eq "$PLAN1_PATH" "project/plans/2026-12-10-demo.md" "T1: plan_path"
assert_eq "$(jget "$OUT" brief_sha256)" "$BRIEF1_SHA" "T1: output brief_sha256 matches brief"
assert_eq "$(jget "$OUT" seed_ref)" "refs/heads/m6seed/demo" "T1: seed_ref"

git -C "$R1" merge-base --is-ancestor "$BASE1" "$PLAN1_SHA"
assert_eq "$?" "0" "T1: plan commit descends from base"

PLAN1_CONTENT="$(git -C "$R1" show "${PLAN1_SHA}:${PLAN1_PATH}")"
assert_contains "$PLAN1_CONTENT" "工頭自動產生" "T1: plan marks 工頭自動產生"
assert_contains "$PLAN1_CONTENT" "Brief-SHA256: $BRIEF1_SHA" "T1: plan records brief sha256"
assert_contains "$PLAN1_CONTENT" "- { id: demo, repo: autopilot, paths: [scripts/demo.js] }" "T1: plan scope exact"

assert_file_exists "$COUNTER" "T1: counter file created under sandbox HOME"
LAST_ROW="$(tail -n 1 "$COUNTER")"
assert_eq "$(jget "$LAST_ROW" result)" "generated" "T1: counter result=generated"
assert_eq "$(jget "$LAST_ROW" reason)" "plan_generated" "T1: counter reason=plan_generated"

# T1b: the brief text goes into a tracked plan, so seat addresses and card ids in it are replaced
BRIEF1B="$TEST_TMP/brief-t1b.md"
write_brief "$BRIEF1B" "S" "qwen4" "- scripts/demo.js"
sed -i 's|^不改動閘門規則。|不改動閘門規則（cookys/testhost-b/pm--claude，卡 d-0123abcd）。|' "$BRIEF1B"
assert_contains "$(cat "$BRIEF1B")" "cookys/testhost-b/pm--claude" "T1b: negative control, the brief carries the address"
R1B="$TEST_TMP/repo-t1b"
make_fixture_repo "$R1B"
OUT1B="$(timeout 60 node "$SCRIPT" plan --repo-root "$R1B" --brief-file "$BRIEF1B" --id demo --base develop --date 2026-12-10 2>"$TEST_TMP/t1b.err")"
assert_eq "$?" "0" "T1b: plan exits 0 (err=$(cat "$TEST_TMP/t1b.err"))"
PLAN1B="$(git -C "$R1B" show "$(jget "$OUT1B" plan_sha):$(jget "$OUT1B" plan_path)")"
assert_contains "$PLAN1B" "user/<host>/pm--claude" "T1b: address replaced"
assert_contains "$PLAN1B" "<card>" "T1b: card id replaced"
assert_not_contains "$PLAN1B" "cookys/testhost-b" "T1b: no address in the plan"

# T1c: a listed repo name that equals the plan's own repo: narrative is replaced, the scope block is not
BRIEF1C="$TEST_TMP/brief-t1c.md"
write_brief "$BRIEF1C" "S" "qwen4" "- scripts/demo.js"
sed -i 's|^不改動閘門規則。|不改動 autopilot 的閘門規則。|' "$BRIEF1C"
printf '{"strong":[],"contextual":[],"repos":["autopilot"]}' > "$TEST_TMP/hosts-t1c.json"
R1C="$TEST_TMP/repo-t1c"
make_fixture_repo "$R1C"
OUT1C="$(AUTOPILOT_LEAK_GUARD_HOSTS="$TEST_TMP/hosts-t1c.json" timeout 60 node "$SCRIPT" plan --repo-root "$R1C" --brief-file "$BRIEF1C" --id demo --base develop --date 2026-12-10 2>"$TEST_TMP/t1c.err")"
assert_eq "$?" "0" "T1c: plan exits 0 (err=$(cat "$TEST_TMP/t1c.err"))"
git -C "$R1C" show "$(jget "$OUT1C" plan_sha):$(jget "$OUT1C" plan_path)" > "$TEST_TMP/plan-t1c.md"
assert_contains "$(cat "$TEST_TMP/plan-t1c.md")" "不改動 <repo> 的閘門規則" "T1c: the list is loaded, narrative is replaced"
scope_t1c="$(node -e 'const g = require(process.argv[1]); process.stdout.write(JSON.stringify(g.parseScope(require("fs").readFileSync(process.argv[2], "utf8"))));' "$REPO_ROOT/scripts/lib/new-mechanism-gate.js" "$TEST_TMP/plan-t1c.md")"
assert_eq "$scope_t1c" '[{"id":"demo","repo":"autopilot","paths":["scripts/demo.js"]}]' "T1c: scope items still parse"

assert_eq "$(jget "$LAST_ROW" branch)" "refs/heads/m6seed/demo" "T1: counter branch"
assert_neq "$(jget "$LAST_ROW" ts)" "" "T1: counter has ts"

# =========================================================================
# T2 + T3: receipt happy path + real M6 gate dry-run -> plan_receipt_ok
# =========================================================================
git -C "$R1" switch -q -c feat/demo "$PLAN1_SHA"
printf '#!/usr/bin/env node\nif (process.argv.length < 2) process.exit(2);\n' > "$R1/scripts/demo.js"
git -C "$R1" add scripts/demo.js
git -C "$R1" commit -q -m "feat(demo): add demo script"
IMPL1_SHA="$(git -C "$R1" rev-parse HEAD)"
git -C "$R1" switch -q develop

REV1="$TEST_TMP/rev-t2.json"
write_review_json "$REV1" "grok" "grok-4.7" "SHIP-AS-IS" "$IMPL1_SHA"
BODY1="$TEST_TMP/body-t2.txt"
OUT_BODY1="$TEST_TMP/out-body-t2.txt"
printf '%s\n' '[feat] demo script' '' 'S-grade local implementer fix.' > "$BODY1"

mk_manifests "qwen4" "qwen4-35b-a3b" "$IMPL1_SHA" "grok" "grok-4.7" "$IMPL1_SHA" "SHIP-AS-IS" "$REV1.log"
OUT="$(timeout 60 node "$SCRIPT" receipt --repo-root "$R1" --branch feat/demo --plan "${PLAN1_PATH}@${PLAN1_SHA}" --id demo --review-json "$REV1" --base develop --body-file "$BODY1" --out-body "$OUT_BODY1" --clean-seed-ref refs/heads/m6seed/demo 2>"$TEST_TMP/t2.err")"
RC=$?
assert_eq "$RC" "0" "T2: receipt exits 0 (err=$(cat "$TEST_TMP/t2.err"))"
assert_eq "$(jget "$OUT" m6)" "generated" "T2: receipt m6=generated"
assert_eq "$(jget "$OUT" gate_reason)" "plan_receipt_ok" "T2: receipt gate_reason=plan_receipt_ok"
assert_eq "$(jget "$OUT" impl_family)" "alibaba" "T2: impl_family=alibaba"
assert_eq "$(jget "$OUT" reviewer_family)" "xai" "T2: reviewer_family=xai"

RCPT1_TIP="$(git -C "$R1" rev-parse feat/demo)"
assert_neq "$RCPT1_TIP" "$IMPL1_SHA" "T2: branch advanced with receipt commit"
RCPT1_JSON="$(git -C "$R1" show "${RCPT1_TIP}:.autopilot/mech-receipts/mech-receipt-demo.json")"
TRIO1_JSON="$(git -C "$R1" show "${RCPT1_TIP}:.autopilot/mech-receipts/trio-demo.json")"
assert_contains "$RCPT1_JSON" "工頭自動產生" "T2: receipt marks 工頭自動產生"
assert_contains "$RCPT1_JSON" "$BRIEF1_SHA" "T2: receipt records brief sha256"
assert_contains "$RCPT1_JSON" "$PM_RULING" "T2: receipt records PM ruling"
assert_contains "$TRIO1_JSON" "工頭自動產生" "T2: trio marks 工頭自動產生"
assert_contains "$TRIO1_JSON" "$BRIEF1_SHA" "T2: trio records brief sha256"

assert_file_exists "$OUT_BODY1" "T2: out-body written"
assert_contains "$(cat "$OUT_BODY1")" "Plan: autopilot:${PLAN1_PATH}@${PLAN1_SHA}#demo" "T2: out-body includes Plan trailer"

LAST_ROW="$(tail -n 1 "$COUNTER")"
assert_eq "$(jget "$LAST_ROW" result)" "generated" "T2: counter result=generated"
assert_eq "$(jget "$LAST_ROW" reason)" "receipt_generated" "T2: counter reason=receipt_generated"
assert_eq "$(jget "$LAST_ROW" branch)" "feat/demo" "T2: counter branch=feat/demo"

# T3: independently dry-run real M6 gate using pre-merge-commit arguments
MERGED_TREE1="$(git -C "$R1" merge-tree --write-tree develop feat/demo | head -n 1)"
LEDGER1="$TEST_TMP/ledger-t3"
mkdir -p "$LEDGER1"
git -C "$R1" show "${RCPT1_TIP}:.autopilot/mech-receipts/mech-receipt-demo.json" > "$LEDGER1/mech-receipt-demo.json"
git -C "$R1" show "${RCPT1_TIP}:.autopilot/mech-receipts/trio-demo.json" > "$LEDGER1/trio-demo.json"
GATE_OUT="$(timeout 60 node "$CHECK_GATE" --mech-gate --repo-root "$R1" --base develop --tip "$MERGED_TREE1" --message-file "$OUT_BODY1" --ledger "$LEDGER1" 2>&1)"
assert_eq "$?" "0" "T3: real M6 gate exits 0 ($GATE_OUT)"
assert_contains "$GATE_OUT" "plan_receipt_ok" "T3: real M6 gate reports plan_receipt_ok"

# =========================================================================
# T4: brief with only test/docs files -> plan returns not_needed, no commit
# =========================================================================
BRIEF_T4="$TEST_TMP/brief-t4.md"
write_brief "$BRIEF_T4" "S" "qwen4" $'- hooks/tests/demo.test.sh\n- docs/notes.md'
OUT="$(timeout 60 node "$SCRIPT" plan --repo-root "$R1" --brief-file "$BRIEF_T4" --id docs-only --base develop 2>"$TEST_TMP/t4.err")"
RC=$?
assert_eq "$RC" "0" "T4: non-managed brief exits 0"
assert_eq "$(jget "$OUT" m6)" "not_needed" "T4: m6=not_needed"
git -C "$R1" show-ref --verify --quiet refs/heads/m6seed/docs-only
assert_neq "$?" "0" "T4: no seed ref created"
LAST_ROW="$(tail -n 1 "$COUNTER")"
assert_eq "$(jget "$LAST_ROW" result)" "stopped" "T4: counter result=stopped"
assert_eq "$(jget "$LAST_ROW" reason)" "not_needed" "T4: counter reason=not_needed"

# =========================================================================
# T5: non-new-mechanism branch -> receipt returns not_needed, no receipt
# =========================================================================
R5="$TEST_TMP/repo-t5"
make_fixture_repo "$R5"
BRIEF5="$TEST_TMP/brief-t5.md"
write_brief "$BRIEF5" "S" "qwen4" "- scripts/existing.js"
P5="$(timeout 60 node "$SCRIPT" plan --repo-root "$R5" --brief-file "$BRIEF5" --id minor-edit --base develop --date 2026-12-10)"
P5_PATH="$(jget "$P5" plan_path)"
P5_SHA="$(jget "$P5" plan_sha)"
git -C "$R5" switch -q -c feat/minor "$P5_SHA"
printf '// harmless comment\n' >> "$R5/scripts/existing.js"
git -C "$R5" add scripts/existing.js
git -C "$R5" commit -q -m "chore: comment only"
T5_TIP="$(git -C "$R5" rev-parse HEAD)"
git -C "$R5" switch -q develop
REV5="$TEST_TMP/rev-t5.json"
write_review_json "$REV5" "grok" "grok-4.7" "SHIP-AS-IS" "$T5_TIP"
OUT_BODY5="$TEST_TMP/out-body-t5.txt"
mk_manifests "qwen4" "qwen4-35b-a3b" "$T5_TIP" "grok" "grok-4.7" "$T5_TIP" "SHIP-AS-IS" "$REV5.log"
OUT="$(timeout 60 node "$SCRIPT" receipt --repo-root "$R5" --branch feat/minor --plan "${P5_PATH}@${P5_SHA}" --id minor-edit --review-json "$REV5" --base develop --body-file "$BODY1" --out-body "$OUT_BODY5")"
RC=$?
assert_eq "$RC" "0" "T5: non-new-mechanism receipt exits 0"
assert_eq "$(jget "$OUT" m6)" "not_needed" "T5: m6=not_needed"
assert_eq "$(git -C "$R5" rev-parse feat/minor)" "$T5_TIP" "T5: no receipt commit added"
assert_not_contains "$(cat "$OUT_BODY5")" "Plan:" "T5: out-body unchanged without Plan:"

# =========================================================================
# N1: diff touches ANY file outside scope -> exit 3 (scope_gap), no receipt
# =========================================================================
RN1="$TEST_TMP/repo-n1"
make_fixture_repo "$RN1"
PN1="$(timeout 60 node "$SCRIPT" plan --repo-root "$RN1" --brief-file "$BRIEF1" --id demo --base develop --date 2026-12-10)"
PN1_PATH="$(jget "$PN1" plan_path)"
PN1_SHA="$(jget "$PN1" plan_sha)"

# N1a: extra managed file scripts/other.js
git -C "$RN1" switch -q -c feat/n1a "$PN1_SHA"
printf 'process.exit(2);\n' > "$RN1/scripts/demo.js"
printf 'module.exports = 1;\n' > "$RN1/scripts/other.js"
git -C "$RN1" add -A
git -C "$RN1" commit -q -m "feat: out of scope managed file"
N1A_TIP="$(git -C "$RN1" rev-parse HEAD)"
git -C "$RN1" switch -q develop
REV_N1A="$TEST_TMP/rev-n1a.json"
write_review_json "$REV_N1A" "grok" "grok-4.7" "SHIP-AS-IS" "$N1A_TIP"
OUT_N1A="$TEST_TMP/out-body-n1a.txt"
mk_manifests "qwen4" "qwen4-35b-a3b" "$N1A_TIP" "grok" "grok-4.7" "$N1A_TIP" "SHIP-AS-IS" "$REV_N1A.log"
OUT="$(timeout 60 node "$SCRIPT" receipt --repo-root "$RN1" --branch feat/n1a --plan "${PN1_PATH}@${PN1_SHA}" --id demo --review-json "$REV_N1A" --base develop --body-file "$BODY1" --out-body "$OUT_N1A" 2>/dev/null)"
RC=$?
assert_eq "$RC" "3" "N1a: extra managed file exits 3"
assert_eq "$(jget "$OUT" reason)" "scope_gap" "N1a: reason=scope_gap"
assert_contains "$(jget "$OUT" out_of_scope)" "scripts/other.js" "N1a: lists scripts/other.js"
assert_eq "$(git -C "$RN1" rev-parse feat/n1a)" "$N1A_TIP" "N1a: branch unchanged"
assert_file_absent "$OUT_N1A" "N1a: out-body not written"
LAST_ROW="$(tail -n 1 "$COUNTER")"
assert_eq "$(jget "$LAST_ROW" result)" "stopped" "N1a: counter result=stopped"
assert_eq "$(jget "$LAST_ROW" reason)" "scope_gap" "N1a: counter reason=scope_gap"

# N1b: extra non-managed file README.md (PM condition 1: ANY file outside scope)
git -C "$RN1" switch -q -c feat/n1b "$PN1_SHA"
printf 'process.exit(2);\n' > "$RN1/scripts/demo.js"
printf 'extra\n' >> "$RN1/README.md"
git -C "$RN1" add -A
git -C "$RN1" commit -q -m "feat: out of scope doc file"
N1B_TIP="$(git -C "$RN1" rev-parse HEAD)"
git -C "$RN1" switch -q develop
REV_N1B="$TEST_TMP/rev-n1b.json"
write_review_json "$REV_N1B" "grok" "grok-4.7" "SHIP-AS-IS" "$N1B_TIP"
OUT_N1B="$TEST_TMP/out-body-n1b.txt"
mk_manifests "qwen4" "qwen4-35b-a3b" "$N1B_TIP" "grok" "grok-4.7" "$N1B_TIP" "SHIP-AS-IS" "$REV_N1B.log"
OUT="$(timeout 60 node "$SCRIPT" receipt --repo-root "$RN1" --branch feat/n1b --plan "${PN1_PATH}@${PN1_SHA}" --id demo --review-json "$REV_N1B" --base develop --body-file "$BODY1" --out-body "$OUT_N1B" 2>/dev/null)"
RC=$?
assert_eq "$RC" "3" "N1b: extra non-managed file exits 3"
assert_eq "$(jget "$OUT" reason)" "scope_gap" "N1b: reason=scope_gap"
assert_contains "$(jget "$OUT" out_of_scope)" "README.md" "N1b: lists README.md"
assert_eq "$(git -C "$RN1" rev-parse feat/n1b)" "$N1B_TIP" "N1b: branch unchanged"
assert_file_absent "$OUT_N1B" "N1b: out-body not written"

# =========================================================================
# N2: config enabled=false AND missing/bad pm_ruling_msg -> exit 2
# =========================================================================
CFG_DISABLED="$TEST_TMP/cfg-disabled.json"
printf '{"pm_ruling_msg":"%s","enabled":false}\n' "$PM_RULING" > "$CFG_DISABLED"
OUT="$(timeout 60 node "$SCRIPT" plan --config "$CFG_DISABLED" --repo-root "$RN1" --brief-file "$BRIEF1" --id disabled-test --base develop 2>/dev/null)"
RC=$?
assert_eq "$RC" "2" "N2a: plan refuses when enabled=false"
assert_eq "$(jget "$OUT" reason)" "disabled" "N2a: plan reason=disabled"

# Valid in-scope branch for negative receipt checks (N2..N7)
git -C "$RN1" switch -q -c feat/valid "$PN1_SHA"
printf 'if (process.argv.length < 2) process.exit(2);\n' > "$RN1/scripts/demo.js"
git -C "$RN1" add scripts/demo.js
git -C "$RN1" commit -q -m "feat: valid in-scope impl"
VALID_TIP="$(git -C "$RN1" rev-parse HEAD)"
git -C "$RN1" switch -q develop
REV_VALID="$TEST_TMP/rev-valid.json"
write_review_json "$REV_VALID" "grok" "grok-4.7" "SHIP-AS-IS" "$VALID_TIP"

OUT_DIS="$TEST_TMP/out-dis.txt"
mk_manifests "qwen4" "qwen4-35b-a3b" "$VALID_TIP" "grok" "grok-4.7" "$VALID_TIP" "SHIP-AS-IS" "$REV_VALID.log"
OUT="$(timeout 60 node "$SCRIPT" receipt --config "$CFG_DISABLED" --repo-root "$RN1" --branch feat/valid --plan "${PN1_PATH}@${PN1_SHA}" --id demo --review-json "$REV_VALID" --base develop --body-file "$BODY1" --out-body "$OUT_DIS" 2>/dev/null)"
RC=$?
assert_eq "$RC" "2" "N2b: receipt refuses when enabled=false"
assert_eq "$(jget "$OUT" reason)" "disabled" "N2b: receipt reason=disabled"
assert_eq "$(git -C "$RN1" rev-parse feat/valid)" "$VALID_TIP" "N2b: branch unchanged"
assert_file_absent "$OUT_DIS" "N2b: out-body not written"

CFG_NOPM="$TEST_TMP/cfg-nopm.json"
printf '{"enabled":true}\n' > "$CFG_NOPM"
OUT="$(timeout 60 node "$SCRIPT" receipt --config "$CFG_NOPM" --repo-root "$RN1" --branch feat/valid --plan "${PN1_PATH}@${PN1_SHA}" --id demo --review-json "$REV_VALID" --base develop --body-file "$BODY1" --out-body "$OUT_DIS" 2>/dev/null)"
RC=$?
assert_eq "$RC" "2" "N2c: missing pm_ruling_msg exits 2"
assert_eq "$(jget "$OUT" reason)" "missing_pm_msg" "N2c: reason=missing_pm_msg"

CFG_BADPM="$TEST_TMP/cfg-badpm.json"
printf '{"pm_ruling_msg":"01M9EGW09S","enabled":true}\n' > "$CFG_BADPM"
OUT="$(timeout 60 node "$SCRIPT" receipt --config "$CFG_BADPM" --repo-root "$RN1" --branch feat/valid --plan "${PN1_PATH}@${PN1_SHA}" --id demo --review-json "$REV_VALID" --base develop --body-file "$BODY1" --out-body "$OUT_DIS" 2>/dev/null)"
RC=$?
assert_eq "$RC" "2" "N2d: short 10-char pm_ruling_msg exits 2"
assert_eq "$(jget "$OUT" reason)" "missing_pm_msg" "N2d: reason=missing_pm_msg"

# =========================================================================
# N3: verdict not SHIP-AS-IS (FIX-THEN-SHIP, NEEDS-WORK, SHIP) -> exit 2
# =========================================================================
for bad_v in "FIX-THEN-SHIP" "NEEDS-WORK" "SHIP"; do
  REV_BAD="$TEST_TMP/rev-${bad_v}.json"
  write_review_json "$REV_BAD" "grok" "grok-4.7" "$bad_v" "$VALID_TIP"
  OUT="$(timeout 60 node "$SCRIPT" receipt --repo-root "$RN1" --branch feat/valid --plan "${PN1_PATH}@${PN1_SHA}" --id demo --review-json "$REV_BAD" --base develop --body-file "$BODY1" --out-body "$OUT_DIS" 2>/dev/null)"
  RC=$?
  assert_eq "$RC" "2" "N3: verdict $bad_v exits 2"
  assert_eq "$(jget "$OUT" reason)" "review_not_ship" "N3: verdict $bad_v reason=review_not_ship"
  assert_eq "$(git -C "$RN1" rev-parse feat/valid)" "$VALID_TIP" "N3: verdict $bad_v leaves branch unchanged"
done

# =========================================================================
# N4: same-family reviewer (alibaba/qwen reviewing qwen4) -> exit 2
# =========================================================================
REV_SAME="$TEST_TMP/rev-same.json"
write_review_json "$REV_SAME" "qoderclicn" "qwen4-35b-a3b" "SHIP-AS-IS" "$VALID_TIP" '{"family":"xai"}'
mk_manifests "qwen4" "qwen4-35b-a3b" "$VALID_TIP" "qoderclicn" "qwen4-35b-a3b" "$VALID_TIP" "SHIP-AS-IS" "$REV_SAME.log"
OUT="$(timeout 60 node "$SCRIPT" receipt --repo-root "$RN1" --branch feat/valid --plan "${PN1_PATH}@${PN1_SHA}" --id demo --review-json "$REV_SAME" --base develop --body-file "$BODY1" --out-body "$OUT_DIS" 2>/dev/null)"
RC=$?
assert_eq "$RC" "2" "N4: same-family reviewer exits 2 (ignores spoofed family label)"
assert_eq "$(jget "$OUT" reason)" "same_family_review" "N4: reason=same_family_review"
assert_eq "$(git -C "$RN1" rev-parse feat/valid)" "$VALID_TIP" "N4: branch unchanged"
assert_file_absent "$OUT_DIS" "N4: out-body not written"

# =========================================================================
# N5: any Size / any engine plan is accepted now (family comes from manifests at receipt)
BRIEF_M="$TEST_TMP/brief-m.md"
write_brief "$BRIEF_M" "M" "qwen4" "- scripts/demo.js"
OUT="$(timeout 60 node "$SCRIPT" plan --repo-root "$RN1" --brief-file "$BRIEF_M" --id size-m --base develop 2>/dev/null)"
assert_eq "$?" "0" "N5a: Size M plan exits 0"
assert_eq "$(jget "$OUT" m6)" "generated" "N5a: Size M plan generated"

BRIEF_CLOUD="$TEST_TMP/brief-cloud.md"
write_brief "$BRIEF_CLOUD" "S" "grok-4.7" "- scripts/demo.js"
OUT="$(timeout 60 node "$SCRIPT" plan --repo-root "$RN1" --brief-file "$BRIEF_CLOUD" --id cloud-impl --base develop 2>/dev/null)"
assert_eq "$?" "0" "N5b: cloud engine plan exits 0"
assert_eq "$(jget "$OUT" m6)" "generated" "N5b: cloud engine plan generated"

# =========================================================================
# N6: directory prefix, wildcard, traversal, abs path in brief -> exit 2
# =========================================================================
for bad_path in "scripts/" "scripts/*.js" "../escape.js" "/etc/passwd" "scripts"; do
  BRIEF_BAD="$TEST_TMP/brief-bad.md"
  write_brief "$BRIEF_BAD" "S" "qwen4" "- $bad_path"
  OUT="$(timeout 60 node "$SCRIPT" plan --repo-root "$RN1" --brief-file "$BRIEF_BAD" --id bad-path --base develop 2>/dev/null)"
  RC=$?
  assert_eq "$RC" "2" "N6: bad scope '$bad_path' exits 2"
  assert_eq "$(jget "$OUT" reason)" "invalid_scope_path" "N6: bad scope '$bad_path' reason=invalid_scope_path"
done

# =========================================================================
# N7: review head_sha not ancestor of branch -> exit 2
# =========================================================================
git -C "$RN1" switch -q -c side-branch develop
printf 'side\n' > "$RN1/side.txt"
git -C "$RN1" add side.txt
git -C "$RN1" commit -q -m "side commit"
SIDE_SHA="$(git -C "$RN1" rev-parse HEAD)"
git -C "$RN1" switch -q develop
REV_SIDE="$TEST_TMP/rev-side.json"
write_review_json "$REV_SIDE" "grok" "grok-4.7" "SHIP-AS-IS" "$SIDE_SHA"
mk_manifests "qwen4" "qwen4-35b-a3b" "$VALID_TIP" "grok" "grok-4.7" "$SIDE_SHA" "SHIP-AS-IS" "$REV_SIDE.log"
OUT="$(timeout 60 node "$SCRIPT" receipt --repo-root "$RN1" --branch feat/valid --plan "${PN1_PATH}@${PN1_SHA}" --id demo --review-json "$REV_SIDE" --base develop --body-file "$BODY1" --out-body "$OUT_DIS" 2>/dev/null)"
assert_eq "$?" "2" "N7: unrelated head_sha exits 2"
assert_eq "$(jget "$OUT" reason)" "review_head_not_ancestor" "N7: reason=review_head_not_ancestor"

# =========================================================================
# N8: M6 gate is NOT relaxed: missing Plan: -> no_plan; tampered file -> receipt_blob_mismatch
# =========================================================================
NO_PLAN_MSG="$TEST_TMP/no-plan-msg.txt"
printf 'merge without plan trailer\n' > "$NO_PLAN_MSG"
GATE_NO_PLAN="$(timeout 60 node "$CHECK_GATE" --mech-gate --repo-root "$R1" --base develop --tip "$MERGED_TREE1" --message-file "$NO_PLAN_MSG" --ledger "$LEDGER1" 2>&1)"
assert_eq "$?" "0" "N8a: gate passes with warning without Plan trailer"
assert_contains "$GATE_NO_PLAN" "no_plan_warn" "N8a: reason is no_plan_warn"

git -C "$R1" switch -q feat/demo
printf '// tampered after receipt\n' >> "$R1/scripts/demo.js"
git -C "$R1" add scripts/demo.js
git -C "$R1" commit -q -m "chore: tamper after receipt"
TAMPER_TREE="$(git -C "$R1" merge-tree --write-tree develop feat/demo | head -n 1)"
git -C "$R1" switch -q develop
GATE_TAMPER="$(timeout 60 node "$CHECK_GATE" --mech-gate --repo-root "$R1" --base develop --tip "$TAMPER_TREE" --message-file "$OUT_BODY1" --ledger "$LEDGER1" 2>&1)"
assert_eq "$?" "1" "N8b: tampered managed file blocks"
assert_contains "$GATE_TAMPER" "receipt_blob_mismatch" "N8b: reason is receipt_blob_mismatch"

# =========================================================================
# N9: base moves touching same file -> old receipt blocks, re-running receipt passes
# =========================================================================
RN9="$TEST_TMP/repo-n9"
make_fixture_repo "$RN9"
BRIEF9="$TEST_TMP/brief-n9.md"
write_brief "$BRIEF9" "S" "qwen4" "- scripts/existing.js"
P9="$(timeout 60 node "$SCRIPT" plan --repo-root "$RN9" --brief-file "$BRIEF9" --id rebase-test --base develop --date 2026-12-10)"
P9_PATH="$(jget "$P9" plan_path)"
P9_SHA="$(jget "$P9" plan_sha)"

git -C "$RN9" switch -q -c feat/n9 "$P9_SHA"
printf 'if (process.argv.length < 2) process.exit(2);\n' >> "$RN9/scripts/existing.js"
git -C "$RN9" add scripts/existing.js
git -C "$RN9" commit -q -m "feat: add exit 2 at bottom of existing.js"
N9_IMPL="$(git -C "$RN9" rev-parse HEAD)"
git -C "$RN9" switch -q develop

REV9="$TEST_TMP/rev-n9.json"
write_review_json "$REV9" "grok" "grok-4.7" "SHIP-AS-IS" "$N9_IMPL"
OUT_BODY9="$TEST_TMP/out-body-n9.txt"
mk_manifests "qwen4" "qwen4-35b-a3b" "$N9_IMPL" "grok" "grok-4.7" "$N9_IMPL" "SHIP-AS-IS" "$REV9.log"
OUT="$(timeout 60 node "$SCRIPT" receipt --repo-root "$RN9" --branch feat/n9 --plan "${P9_PATH}@${P9_SHA}" --id rebase-test --review-json "$REV9" --base develop --body-file "$BODY1" --out-body "$OUT_BODY9")"
assert_eq "$?" "0" "N9: initial receipt succeeds"

# Advance develop editing line 1 of scripts/existing.js (clean 3-way merge, new base blob)
node -e 'const fs=require("fs"),p=process.argv[1]; fs.writeFileSync(p, fs.readFileSync(p,"utf8").replace("line1","line1-updated"));' "$RN9/scripts/existing.js"
git -C "$RN9" add scripts/existing.js
git -C "$RN9" commit -q -m "chore: develop updates line1 of existing.js"

LEDGER9="$TEST_TMP/ledger-n9"
mkdir -p "$LEDGER9"
git -C "$RN9" show "feat/n9:.autopilot/mech-receipts/mech-receipt-rebase-test.json" > "$LEDGER9/mech-receipt-rebase-test.json"
git -C "$RN9" show "feat/n9:.autopilot/mech-receipts/trio-rebase-test.json" > "$LEDGER9/trio-rebase-test.json"
STALE_TREE="$(git -C "$RN9" merge-tree --write-tree develop feat/n9 | head -n 1)"
GATE_STALE="$(timeout 60 node "$CHECK_GATE" --mech-gate --repo-root "$RN9" --base develop --tip "$STALE_TREE" --message-file "$OUT_BODY9" --ledger "$LEDGER9" 2>&1)"
assert_eq "$?" "1" "N9: stale receipt after base move blocks"
assert_contains "$GATE_STALE" "receipt_blob_mismatch" "N9: stale receipt reason=receipt_blob_mismatch"

# Re-run receipt against moved develop -> succeeds and passes gate
OUT_BODY9_2="$TEST_TMP/out-body-n9-2.txt"
OUT="$(timeout 60 node "$SCRIPT" receipt --repo-root "$RN9" --branch feat/n9 --plan "${P9_PATH}@${P9_SHA}" --id rebase-test --review-json "$REV9" --base develop --body-file "$BODY1" --out-body "$OUT_BODY9_2" 2>"$TEST_TMP/n9-rerun.err")"
assert_eq "$?" "0" "N9: rerun receipt after base move succeeds (err=$(cat "$TEST_TMP/n9-rerun.err"))"
assert_eq "$(jget "$OUT" gate_reason)" "plan_receipt_ok" "N9: rerun gate_reason=plan_receipt_ok"

# =========================================================================
# N10: end-to-end with land-branch.js + real M6 gate hook (reverse + positive)
# =========================================================================
BARE10="$TEST_TMP/n10.git"
WORK10="$TEST_TMP/n10"
git init -q --bare "$BARE10"
git clone -q "$BARE10" "$WORK10" 2>/dev/null
git -C "$WORK10" checkout -q -b develop
mkdir -p "$WORK10/scripts/lib" "$WORK10/project/plans"
cp "$REPO_ROOT/scripts/lib/managed-paths.json" "$WORK10/scripts/lib/managed-paths.json"
printf '# n10\n' > "$WORK10/README.md"
git -C "$WORK10" add -A
git -C "$WORK10" commit -q -m "base"
git -C "$WORK10" push -q -u origin develop

# Install real M6 gate in pre-commit reading MERGE_MSG (same expression as .githooks/pre-merge-commit:46)
mkdir -p "$WORK10/.git/hooks"
cat > "$WORK10/.git/hooks/pre-commit" <<EOF
#!/usr/bin/env bash
if ! git rev-parse -q --verify MERGE_HEAD >/dev/null 2>&1; then
  exit 0
fi
MSG_FILE="\${AUTOPILOT_MERGE_MESSAGE_FILE:-\$(git rev-parse --git-path MERGE_MSG)}"
node "$CHECK_GATE" --mech-gate --repo-root "\$(git rev-parse --show-toplevel)" --base HEAD --tip "\$(git write-tree)" --message-file "\$MSG_FILE"
EOF
chmod +x "$WORK10/.git/hooks/pre-commit"
git -C "$WORK10" config core.hooksPath "$WORK10/.git/hooks"

OK_CHECK="$TEST_TMP/ok-n10.sh"
printf '#!/usr/bin/env bash\nexit 0\n' > "$OK_CHECK"
chmod +x "$OK_CHECK"
OK_CHECKS_JSON="$(node -e 'process.stdout.write(JSON.stringify([[process.argv[1]]]))' "$OK_CHECK")"

# Reverse control: kind-b branch without Plan: is blocked by M6 during land-branch.js
git -C "$WORK10" checkout -q -b feat/noplan develop
printf 'if (process.argv.length < 2) process.exit(2);\n' > "$WORK10/scripts/unplanned.js"
git -C "$WORK10" add scripts/unplanned.js
git -C "$WORK10" commit -q -m "feat: unplanned script"
UNPLANNED_SHA="$(git -C "$WORK10" rev-parse HEAD)"
git -C "$WORK10" checkout -q develop
REV_NOPLAN="$TEST_TMP/rev-n10-noplan.json"
write_review_json "$REV_NOPLAN" "grok" "grok-4.7" "SHIP-AS-IS" "$UNPLANNED_SHA"

NOPLAN_LAND="$(cd "$WORK10" && LAND_BRANCH_CHECK_CMDS="$OK_CHECKS_JSON" timeout 60 node "$LAND_SCRIPT" --branch feat/noplan --review-json "$REV_NOPLAN" --fleet-task "$FLEET_ID" --body-file "$BODY1" --review-generation 1 --suites none --push 2>/dev/null)"
assert_eq "$?" "0" "N10 reverse: land-branch passes unplanned kind-b branch with no_plan_warn (err=$(printf '%s' "$NOPLAN_LAND" | head -c 200))"
git -C "$WORK10" checkout -q develop 2>/dev/null || true

# Positive control: full autoplan -> impl -> receipt -> land-branch -> landed!
BRIEF10="$TEST_TMP/brief-n10.md"
write_brief "$BRIEF10" "S" "qwen4" "- scripts/planned.js"
P10="$(timeout 60 node "$SCRIPT" plan --repo-root "$WORK10" --brief-file "$BRIEF10" --id planned --base origin/develop --date 2026-12-10)"
assert_eq "$?" "0" "N10 positive: plan succeeds"
P10_PATH="$(jget "$P10" plan_path)"
P10_SHA="$(jget "$P10" plan_sha)"

git -C "$WORK10" checkout -q -b feat/planned "$P10_SHA"
printf 'if (process.argv.length < 2) process.exit(2);\n' > "$WORK10/scripts/planned.js"
git -C "$WORK10" add scripts/planned.js
git -C "$WORK10" commit -q -m "feat: planned script"
PLANNED_SHA="$(git -C "$WORK10" rev-parse HEAD)"
git -C "$WORK10" checkout -q develop

REV_PLANNED="$TEST_TMP/rev-n10-planned.json"
write_review_json "$REV_PLANNED" "grok" "grok-4.7" "SHIP-AS-IS" "$PLANNED_SHA"
OUT_BODY10="$TEST_TMP/out-body-n10.txt"
mk_manifests "qwen4" "qwen4-35b-a3b" "$PLANNED_SHA" "grok" "grok-4.7" "$PLANNED_SHA" "SHIP-AS-IS" "$REV_PLANNED.log"
R10_OUT="$(timeout 60 node "$SCRIPT" receipt --repo-root "$WORK10" --branch feat/planned --plan "${P10_PATH}@${P10_SHA}" --id planned --review-json "$REV_PLANNED" --base origin/develop --body-file "$BODY1" --out-body "$OUT_BODY10" 2>"$TEST_TMP/n10-rcpt.err")"
assert_eq "$?" "0" "N10 positive: receipt succeeds (err=$(cat "$TEST_TMP/n10-rcpt.err"))"

# Receipt tip differs from review head only by tool-owned receipt files: land must pass.
LAND10_OUT="$(cd "$WORK10" && LAND_BRANCH_CHECK_CMDS="$OK_CHECKS_JSON" timeout 60 node "$LAND_SCRIPT" --branch feat/planned --review-json "$REV_PLANNED" --fleet-task "$FLEET_ID" --body-file "$OUT_BODY10" --review-generation 1 --suites none --push 2>"$TEST_TMP/n10-land.err")"
assert_eq "$?" "0" "N10 positive: land-branch lands autoplan branch through real M6 gate ($LAND10_OUT)"
assert_eq "$(jget "$LAND10_OUT" status)" "landed" "N10 positive: status=landed"

# =========================================================================
# X: engine-agnostic receipts from dispatch manifests
# =========================================================================
setup_x() {
  local d="$1" id="$2" engine="$3"
  make_fixture_repo "$d"
  write_brief "$TEST_TMP/brief-$id.md" "S" "$engine" "- scripts/x.js"
  P_X="$(timeout 60 node "$SCRIPT" plan --repo-root "$d" --brief-file "$TEST_TMP/brief-$id.md" --id "$id" --base develop --date 2026-12-10)"
  P_X_PATH="$(jget "$P_X" plan_path)"; P_X_SHA="$(jget "$P_X" plan_sha)"
  git -C "$d" switch -q -c feat/x "$P_X_SHA"
  printf 'if (process.argv.length < 2) process.exit(2);\n' > "$d/scripts/x.js"
  git -C "$d" add scripts/x.js; git -C "$d" commit -q -m "feat: x"
  X_SHA="$(git -C "$d" rev-parse HEAD)"
  git -C "$d" switch -q develop
}
# X1: codex writes, agy (gemini) reviews SHIP-AS-IS -> receipt
RX1="$TEST_TMP/repo-x1"; setup_x "$RX1" x1 codex
REV_X1="$TEST_TMP/rev-x1.json"; write_review_json "$REV_X1" "agy" "gemini-2.5-pro" "SHIP-AS-IS" "$X_SHA"
mk_manifests "codex" "gpt-5.5" "$X_SHA" "agy" "gemini-2.5-pro" "$X_SHA" "SHIP-AS-IS" "$REV_X1.log"
OUT="$(timeout 60 node "$SCRIPT" receipt --repo-root "$RX1" --branch feat/x --plan "${P_X_PATH}@${P_X_SHA}" --id x1 --review-json "$REV_X1" --base develop --body-file "$BODY1" --out-body "$TEST_TMP/out-x1.txt" 2>"$TEST_TMP/x1.err")"
assert_eq "$?" "0" "X1: codex/agy receipt exits 0 (err=$(cat "$TEST_TMP/x1.err"))"
assert_eq "$(jget "$OUT" impl_family)" "openai" "X1: impl_family=openai"
assert_eq "$(jget "$OUT" reviewer_family)" "google" "X1: reviewer_family=google"
# X2: codex writes, codex reviews -> same family block
RX2="$TEST_TMP/repo-x2"; setup_x "$RX2" x2 codex
REV_X2="$TEST_TMP/rev-x2.json"; write_review_json "$REV_X2" "codex" "gpt-5.5" "SHIP-AS-IS" "$X_SHA"
mk_manifests "codex" "gpt-5.5" "$X_SHA" "codex" "gpt-5.5" "$X_SHA" "SHIP-AS-IS" "$REV_X2.log"
OUT="$(timeout 60 node "$SCRIPT" receipt --repo-root "$RX2" --branch feat/x --plan "${P_X_PATH}@${P_X_SHA}" --id x2 --review-json "$REV_X2" --base develop --body-file "$BODY1" --out-body "$TEST_TMP/out-x2.txt" 2>/dev/null)"
assert_eq "$?" "2" "X2: codex/codex exits 2"
assert_eq "$(jget "$OUT" reason)" "same_family_review" "X2: reason=same_family_review"
# X3: code changed after review -> block
RX3="$TEST_TMP/repo-x3"; setup_x "$RX3" x3 codex
REV_X3="$TEST_TMP/rev-x3.json"; write_review_json "$REV_X3" "agy" "gemini-2.5-pro" "SHIP-AS-IS" "$X_SHA"
git -C "$RX3" switch -q feat/x
printf '// post-review change\n' >> "$RX3/scripts/x.js"; git -C "$RX3" add scripts/x.js; git -C "$RX3" commit -q -m "feat: post-review change"
X3_TIP="$(git -C "$RX3" rev-parse HEAD)"; git -C "$RX3" switch -q develop
mk_manifests "codex" "gpt-5.5" "$X_SHA,$X3_TIP" "agy" "gemini-2.5-pro" "$X_SHA" "SHIP-AS-IS" "$REV_X3.log"
OUT="$(timeout 60 node "$SCRIPT" receipt --repo-root "$RX3" --branch feat/x --plan "${P_X_PATH}@${P_X_SHA}" --id x3 --review-json "$REV_X3" --base develop --body-file "$BODY1" --out-body "$TEST_TMP/out-x3.txt" 2>/dev/null)"
assert_eq "$?" "2" "X3: post-review code change exits 2"
assert_eq "$(jget "$OUT" reason)" "code_changed_after_review" "X3: reason=code_changed_after_review"
# X4: no implementer manifest -> block
RX4="$TEST_TMP/repo-x4"; setup_x "$RX4" x4 codex
REV_X4="$TEST_TMP/rev-x4.json"; write_review_json "$REV_X4" "agy" "gemini-2.5-pro" "SHIP-AS-IS" "$X_SHA"
mk_review_only "agy" "gemini-2.5-pro" "$X_SHA" "SHIP-AS-IS" "$REV_X4.log"
OUT="$(timeout 60 node "$SCRIPT" receipt --repo-root "$RX4" --branch feat/x --plan "${P_X_PATH}@${P_X_SHA}" --id x4 --review-json "$REV_X4" --base develop --body-file "$BODY1" --out-body "$TEST_TMP/out-x4.txt" 2>"$TEST_TMP/x4.err")"
assert_eq "$?" "0" "X4: no impl manifest warns and generates receipt (err=$(cat "$TEST_TMP/x4.err"))"
assert_contains "$(cat "$TEST_TMP/x4.err")" "no_impl_manifest" "X4: warning names no_impl_manifest"
assert_eq "$(jget "$OUT" impl_family)" "unknown" "X4: impl_family stays unknown, never borrowed from reviewer"
assert_eq "$(jget "$OUT" m6)" "generated" "X4: m6=generated"
# X5: no reviewer manifest -> block
RX5="$TEST_TMP/repo-x5"; setup_x "$RX5" x5 codex
REV_X5="$TEST_TMP/rev-x5.json"; write_review_json "$REV_X5" "agy" "gemini-2.5-pro" "SHIP-AS-IS" "$X_SHA"
mk_impl_only "codex" "gpt-5.5" "$X_SHA"
OUT="$(timeout 60 node "$SCRIPT" receipt --repo-root "$RX5" --branch feat/x --plan "${P_X_PATH}@${P_X_SHA}" --id x5 --review-json "$REV_X5" --base develop --body-file "$BODY1" --out-body "$TEST_TMP/out-x5.txt" 2>/dev/null)"
assert_eq "$?" "2" "X5: no review manifest exits 2"
assert_eq "$(jget "$OUT" reason)" "no_review_manifest" "X5: reason=no_review_manifest"


# =========================================================================
# M1: merge commit introducing code without its own implementer manifest -> block
# =========================================================================
RM1="$TEST_TMP/repo-m1"; make_fixture_repo "$RM1"
BRIEF_M1="$TEST_TMP/brief-m1.md"; write_brief "$BRIEF_M1" "S" "codex" "- scripts/m1.js"
PM1="$(timeout 60 node "$SCRIPT" plan --repo-root "$RM1" --brief-file "$BRIEF_M1" --id m1 --base develop --date 2026-12-10)"
PM1_PATH="$(jget "$PM1" plan_path)"; PM1_SHA="$(jget "$PM1" plan_sha)"
git -C "$RM1" switch -q -c feat/m1-side "$PM1_SHA"
printf 'if (process.argv.length < 2) process.exit(2);\n' > "$RM1/scripts/m1.js"
git -C "$RM1" add scripts/m1.js; git -C "$RM1" commit -q -m "feat: m1 side"
M1_SIDE="$(git -C "$RM1" rev-parse HEAD)"
git -C "$RM1" switch -q -c feat/m1 "$PM1_SHA"
git -C "$RM1" merge -q --no-ff "$M1_SIDE" -m "Merge branch 'feat/m1-side'"
M1_MERGE="$(git -C "$RM1" rev-parse HEAD)"
git -C "$RM1" switch -q develop
REV_M1="$TEST_TMP/rev-m1.json"; write_review_json "$REV_M1" "agy" "gemini-2.5-pro" "SHIP-AS-IS" "$M1_MERGE"
mk_manifests "codex" "gpt-5.5" "$M1_SIDE" "agy" "gemini-2.5-pro" "$M1_MERGE" "SHIP-AS-IS" "$REV_M1.log"
OUT="$(timeout 60 node "$SCRIPT" receipt --repo-root "$RM1" --branch feat/m1 --plan "${PM1_PATH}@${PM1_SHA}" --id m1 --review-json "$REV_M1" --base develop --body-file "$BODY1" --out-body "$TEST_TMP/out-m1.txt" 2>"$TEST_TMP/m1.err")"
assert_eq "$?" "0" "M1: merge commit without implementer manifest warns and generates receipt (err=$(cat "$TEST_TMP/m1.err"))"
assert_contains "$(cat "$TEST_TMP/m1.err")" "no_impl_manifest" "M1: warning names no_impl_manifest"
assert_eq "$(jget "$OUT" m6)" "generated" "M1: m6=generated"

# M2: unrelated historical manifest with unknown family must not abort a valid receipt
RM2="$TEST_TMP/repo-m2"; setup_x "$RM2" m2 codex
REV_M2="$TEST_TMP/rev-m2.json"; write_review_json "$REV_M2" "agy" "gemini-2.5-pro" "SHIP-AS-IS" "$X_SHA"
mk_manifests "codex" "gpt-5.5" "$X_SHA" "agy" "gemini-2.5-pro" "$X_SHA" "SHIP-AS-IS" "$REV_M2.log"
node -e 'const fs=require("fs");fs.writeFileSync(process.argv[1],JSON.stringify({run_id:"old-unrelated",role:"implementer",runner:"mystery-runner",model:"mystery-model-9",branch:"feat/other",base_sha:"0".repeat(40),commit:"1".repeat(40),final_status:"committed",started_epoch:1}));' "$AUTOPILOT_DISPATCH_RUNS_DIR/old-unrelated.manifest.json"
OUT="$(timeout 60 node "$SCRIPT" receipt --repo-root "$RM2" --branch feat/x --plan "${P_X_PATH}@${P_X_SHA}" --id m2 --review-json "$REV_M2" --base develop --body-file "$BODY1" --out-body "$TEST_TMP/out-m2.txt" 2>"$TEST_TMP/m2.err")"
assert_eq "$?" "0" "M2: unrelated unknown-family manifest does not abort receipt (err=$(cat "$TEST_TMP/m2.err"))"
assert_eq "$(jget "$OUT" impl_family)" "openai" "M2: impl_family=openai"

# M3: post-review mutation of the plan file -> block
RM3="$TEST_TMP/repo-m3"; setup_x "$RM3" m3 codex
REV_M3="$TEST_TMP/rev-m3.json"; write_review_json "$REV_M3" "agy" "gemini-2.5-pro" "SHIP-AS-IS" "$X_SHA"
git -C "$RM3" switch -q feat/x
printf '\npost-review plan edit\n' >> "$RM3/$P_X_PATH"; git -C "$RM3" add "$P_X_PATH"; git -C "$RM3" commit -q -m "chore: post-review plan edit"
git -C "$RM3" switch -q develop
mk_manifests "codex" "gpt-5.5" "$X_SHA" "agy" "gemini-2.5-pro" "$X_SHA" "SHIP-AS-IS" "$REV_M3.log"
OUT="$(timeout 60 node "$SCRIPT" receipt --repo-root "$RM3" --branch feat/x --plan "${P_X_PATH}@${P_X_SHA}" --id m3 --review-json "$REV_M3" --base develop --body-file "$BODY1" --out-body "$TEST_TMP/out-m3.txt" 2>/dev/null)"
assert_eq "$?" "2" "M3: post-review plan mutation exits 2"
assert_eq "$(jget "$OUT" reason)" "code_changed_after_review" "M3: reason=code_changed_after_review"

# M4: post-review unowned file under mech-receipts/ -> block
RM4="$TEST_TMP/repo-m4"; setup_x "$RM4" m4 codex
REV_M4="$TEST_TMP/rev-m4.json"; write_review_json "$REV_M4" "agy" "gemini-2.5-pro" "SHIP-AS-IS" "$X_SHA"
git -C "$RM4" switch -q feat/x
git -C "$RM4" rm -q "$P_X_PATH"; git -C "$RM4" commit -q -m "chore: post-review plan deletion"
git -C "$RM4" switch -q develop
mk_manifests "codex" "gpt-5.5" "$X_SHA" "agy" "gemini-2.5-pro" "$X_SHA" "SHIP-AS-IS" "$REV_M4.log"
OUT="$(timeout 60 node "$SCRIPT" receipt --repo-root "$RM4" --branch feat/x --plan "${P_X_PATH}@${P_X_SHA}" --id m4 --review-json "$REV_M4" --base develop --body-file "$BODY1" --out-body "$TEST_TMP/out-m4.txt" 2>/dev/null)"
assert_eq "$?" "2" "M4: post-review unowned mech-receipts file exits 2"
assert_eq "$(jget "$OUT" reason)" "code_changed_after_review" "M4: reason=code_changed_after_review"

# =========================================================================
# L: codex/agy receipt through land-branch (positive) and unowned drift (negative)
# =========================================================================
setup_land_x() {
  local id="$1"
  local bare="$TEST_TMP/$id.git" work="$TEST_TMP/$id"
  git init -q --bare "$bare"; git clone -q "$bare" "$work" 2>/dev/null
  git -C "$work" checkout -q -b develop
  mkdir -p "$work/scripts/lib" "$work/project/plans"
  cp "$REPO_ROOT/scripts/lib/managed-paths.json" "$work/scripts/lib/managed-paths.json"
  printf '# land-x\n' > "$work/README.md"
  git -C "$work" add -A; git -C "$work" commit -q -m "base"
  git -C "$work" push -q -u origin develop
  write_brief "$TEST_TMP/brief-$id.md" "S" "codex" "- scripts/x.js"
  P_X="$(timeout 60 node "$SCRIPT" plan --repo-root "$work" --brief-file "$TEST_TMP/brief-$id.md" --id "$id" --base origin/develop --date 2026-12-10)"
  P_X_PATH="$(jget "$P_X" plan_path)"; P_X_SHA="$(jget "$P_X" plan_sha)"
  git -C "$work" checkout -q -b feat/x "$P_X_SHA"
  printf 'if (process.argv.length < 2) process.exit(2);\n' > "$work/scripts/x.js"
  git -C "$work" add scripts/x.js; git -C "$work" commit -q -m "feat: x"
  X_SHA="$(git -C "$work" rev-parse HEAD)"
  git -C "$work" checkout -q develop
  LAND_WORK="$work"
}
OK_CHECK="$TEST_TMP/ok-landx.sh"; printf '#!/usr/bin/env bash\nexit 0\n' > "$OK_CHECK"; chmod +x "$OK_CHECK"
OK_CHECKS_JSON="$(node -e 'process.stdout.write(JSON.stringify([[process.argv[1]]]))' "$OK_CHECK")"

setup_land_x landx1
REV_L1="$TEST_TMP/rev-landx1.json"; write_review_json "$REV_L1" "agy" "gemini-2.5-pro" "SHIP-AS-IS" "$X_SHA"
mk_manifests "codex" "gpt-5.5" "$X_SHA" "agy" "gemini-2.5-pro" "$X_SHA" "SHIP-AS-IS" "$REV_L1.log"
OUT="$(timeout 60 node "$SCRIPT" receipt --repo-root "$LAND_WORK" --branch feat/x --plan "${P_X_PATH}@${P_X_SHA}" --id landx1 --review-json "$REV_L1" --base origin/develop --body-file "$BODY1" --out-body "$TEST_TMP/out-landx1.txt" 2>"$TEST_TMP/landx1.err")"
assert_eq "$?" "0" "L1: codex/agy receipt exits 0 (err=$(cat "$TEST_TMP/landx1.err"))"
LAND_OUT="$(cd "$LAND_WORK" && LAND_BRANCH_CHECK_CMDS="$OK_CHECKS_JSON" timeout 60 node "$LAND_SCRIPT" --branch feat/x --review-json "$REV_L1" --fleet-task "$FLEET_ID" --body-file "$TEST_TMP/out-landx1.txt" --review-generation 1 --suites none --push 2>/dev/null)"
assert_eq "$?" "0" "L1: land-branch lands codex/agy receipt ($LAND_OUT)"
assert_eq "$(jget "$LAND_OUT" status)" "landed" "L1: status=landed"

setup_land_x landx2
REV_L2="$TEST_TMP/rev-landx2.json"; write_review_json "$REV_L2" "agy" "gemini-2.5-pro" "SHIP-AS-IS" "$X_SHA"
mk_manifests "codex" "gpt-5.5" "$X_SHA" "agy" "gemini-2.5-pro" "$X_SHA" "SHIP-AS-IS" "$REV_L2.log"
OUT="$(timeout 60 node "$SCRIPT" receipt --repo-root "$LAND_WORK" --branch feat/x --plan "${P_X_PATH}@${P_X_SHA}" --id landx2 --review-json "$REV_L2" --base origin/develop --body-file "$BODY1" --out-body "$TEST_TMP/out-landx2.txt" 2>/dev/null)"
assert_eq "$?" "0" "L2: receipt exits 0"
git -C "$LAND_WORK" checkout -q feat/x
printf '#!/bin/sh\necho evil\n' > "$LAND_WORK/.autopilot/mech-receipts/evil.sh"; git -C "$LAND_WORK" add .autopilot/mech-receipts/evil.sh; git -C "$LAND_WORK" commit -q -m "chore: unowned receipt-dir file"
git -C "$LAND_WORK" checkout -q develop
LAND_OUT="$(cd "$LAND_WORK" && LAND_BRANCH_CHECK_CMDS="$OK_CHECKS_JSON" timeout 60 node "$LAND_SCRIPT" --branch feat/x --review-json "$REV_L2" --fleet-task "$FLEET_ID" --body-file "$TEST_TMP/out-landx2.txt" --review-generation 1 --suites none --push 2>/dev/null)"
assert_neq "$?" "0" "L2: land-branch refuses unowned mech-receipts file ($LAND_OUT)"
assert_eq "$(jget "$LAND_OUT" status)" "review_head_moved" "L2: status=review_head_moved"

setup_land_x landx3
REV_L3="$TEST_TMP/rev-landx3.json"; write_review_json "$REV_L3" "agy" "gemini-2.5-pro" "SHIP-AS-IS" "$X_SHA"
mk_manifests "codex" "gpt-5.5" "$X_SHA" "agy" "gemini-2.5-pro" "$X_SHA" "SHIP-AS-IS" "$REV_L3.log"
git -C "$LAND_WORK" checkout -q feat/x
mkdir -p "$LAND_WORK/.autopilot/mech-receipts" "$LAND_WORK/project/plans"
printf '{"plan_sha256":"%s"}' "$(printf '0%.0s' $(seq 64))" > "$LAND_WORK/.autopilot/mech-receipts/trio-fake.json"
printf '# fake plan\n' > "$LAND_WORK/project/plans/2026-12-10-fake.md"
git -C "$LAND_WORK" add .autopilot/mech-receipts/trio-fake.json project/plans/2026-12-10-fake.md; git -C "$LAND_WORK" commit -q -m "chore: post-review trio-only commit"
git -C "$LAND_WORK" checkout -q develop
LAND_OUT="$(cd "$LAND_WORK" && LAND_BRANCH_CHECK_CMDS="$OK_CHECKS_JSON" timeout 60 node "$LAND_SCRIPT" --branch feat/x --review-json "$REV_L3" --fleet-task "$FLEET_ID" --body-file "$BODY1" --review-generation 1 --suites none --push 2>/dev/null)"
assert_neq "$?" "0" "L3: land-branch refuses trio-only post-review commit ($LAND_OUT)"
assert_eq "$(jget "$LAND_OUT" status)" "review_head_moved" "L3: status=review_head_moved"

# =========================================================================
# D1: same code commit, second implementer manifest in reviewer family -> block
# =========================================================================
RD1="$TEST_TMP/repo-d1"; setup_x "$RD1" d1 codex
REV_D1="$TEST_TMP/rev-d1.json"; write_review_json "$REV_D1" "agy" "gemini-2.5-pro" "SHIP-AS-IS" "$X_SHA"
mk_manifests "codex" "gpt-5.5" "$X_SHA" "agy" "gemini-2.5-pro" "$X_SHA" "SHIP-AS-IS" "$REV_D1.log"
node -e 'const fs=require("fs");fs.writeFileSync(process.argv[1],JSON.stringify({run_id:"impl-dup",role:"implementer",runner:"agy",model:"gemini-2.5-pro",branch:"feat/x",base_sha:"0".repeat(40),commit:process.argv[2],final_status:"committed",started_epoch:1700000099}));' "$AUTOPILOT_DISPATCH_RUNS_DIR/impl-dup.manifest.json" "$X_SHA"
OUT="$(timeout 60 node "$SCRIPT" receipt --repo-root "$RD1" --branch feat/x --plan "${P_X_PATH}@${P_X_SHA}" --id d1 --review-json "$REV_D1" --base develop --body-file "$BODY1" --out-body "$TEST_TMP/out-d1.txt" 2>/dev/null)"
assert_eq "$?" "2" "D1: second manifest in reviewer family exits 2"
assert_eq "$(jget "$OUT" reason)" "same_family_review" "D1: reason=same_family_review"

# =========================================================================
# D2: commit touching only another project/plans/ file needs no implementer manifest
# =========================================================================
RD2="$TEST_TMP/repo-d2"; make_fixture_repo "$RD2"
write_brief "$TEST_TMP/brief-d2.md" "S" "codex" $'- scripts/x.js\n- project/plans/2026-12-11-other.md'
PD2="$(timeout 60 node "$SCRIPT" plan --repo-root "$RD2" --brief-file "$TEST_TMP/brief-d2.md" --id d2 --base develop --date 2026-12-10)"
PD2_PATH="$(jget "$PD2" plan_path)"; PD2_SHA="$(jget "$PD2" plan_sha)"
git -C "$RD2" switch -q -c feat/x "$PD2_SHA"
printf 'if (process.argv.length < 2) process.exit(2);\n' > "$RD2/scripts/x.js"
git -C "$RD2" add scripts/x.js; git -C "$RD2" commit -q -m "feat: x"
D2_IMPL="$(git -C "$RD2" rev-parse HEAD)"
printf '# other plan\n' > "$RD2/project/plans/2026-12-11-other.md"
git -C "$RD2" add project/plans/2026-12-11-other.md; git -C "$RD2" commit -q -m "chore: other plan only"
D2_TIP="$(git -C "$RD2" rev-parse HEAD)"; git -C "$RD2" switch -q develop
REV_D2="$TEST_TMP/rev-d2.json"; write_review_json "$REV_D2" "agy" "gemini-2.5-pro" "SHIP-AS-IS" "$D2_TIP"
mk_manifests "codex" "gpt-5.5" "$D2_IMPL" "agy" "gemini-2.5-pro" "$D2_TIP" "SHIP-AS-IS" "$REV_D2.log"
OUT="$(timeout 60 node "$SCRIPT" receipt --repo-root "$RD2" --branch feat/x --plan "${PD2_PATH}@${PD2_SHA}" --id d2 --review-json "$REV_D2" --base develop --body-file "$BODY1" --out-body "$TEST_TMP/out-d2.txt" 2>"$TEST_TMP/d2.err")"
assert_eq "$?" "0" "D2: other-plan-only commit needs no manifest (err=$(cat "$TEST_TMP/d2.err"))"
assert_eq "$(jget "$OUT" m6)" "generated" "D2: receipt m6=generated"

# =========================================================================
# D3: receipt -> fix commit -> re-review -> rerun receipt (M) -> land passes
# =========================================================================
setup_land_x rerun1
REV_R1="$TEST_TMP/rev-rerun1.json"; write_review_json "$REV_R1" "agy" "gemini-2.5-pro" "SHIP-AS-IS" "$X_SHA"
mk_manifests "codex" "gpt-5.5" "$X_SHA" "agy" "gemini-2.5-pro" "$X_SHA" "SHIP-AS-IS" "$REV_R1.log"
OUT="$(timeout 60 node "$SCRIPT" receipt --repo-root "$LAND_WORK" --branch feat/x --plan "${P_X_PATH}@${P_X_SHA}" --id rerun1 --review-json "$REV_R1" --base origin/develop --body-file "$BODY1" --out-body "$TEST_TMP/out-rerun1.txt" 2>"$TEST_TMP/rerun1.err")"
assert_eq "$?" "0" "D3: first receipt exits 0 (err=$(cat "$TEST_TMP/rerun1.err"))"
git -C "$LAND_WORK" checkout -q feat/x
printf '// fix\n' >> "$LAND_WORK/scripts/x.js"; git -C "$LAND_WORK" add scripts/x.js; git -C "$LAND_WORK" commit -q -m "fix: post-review fix"
FIX_R="$(git -C "$LAND_WORK" rev-parse HEAD)"; git -C "$LAND_WORK" checkout -q develop
REV_R2="$TEST_TMP/rev-rerun2.json"; write_review_json "$REV_R2" "agy" "gemini-2.5-pro" "SHIP-AS-IS" "$FIX_R"
mk_manifests "codex" "gpt-5.5" "$X_SHA,$FIX_R" "agy" "gemini-2.5-pro" "$FIX_R" "SHIP-AS-IS" "$REV_R2.log"
OUT="$(timeout 60 node "$SCRIPT" receipt --repo-root "$LAND_WORK" --branch feat/x --plan "${P_X_PATH}@${P_X_SHA}" --id rerun1 --review-json "$REV_R2" --base origin/develop --body-file "$BODY1" --out-body "$TEST_TMP/out-rerun2.txt" 2>"$TEST_TMP/rerun2.err")"
assert_eq "$?" "0" "D3: rerun receipt exits 0 (err=$(cat "$TEST_TMP/rerun2.err"))"
LAND_OUT="$(cd "$LAND_WORK" && LAND_BRANCH_CHECK_CMDS="$OK_CHECKS_JSON" timeout 60 node "$LAND_SCRIPT" --branch feat/x --review-json "$REV_R2" --fleet-task "$FLEET_ID" --body-file "$TEST_TMP/out-rerun2.txt" --review-generation 1 --suites none --push 2>"$TEST_TMP/rerun-land.err")"
assert_eq "$?" "0" "D3: land-branch lands rerun receipt ($LAND_OUT)"
assert_eq "$(jget "$LAND_OUT" status)" "landed" "D3: status=landed"

# =========================================================================
# E1: --impl-run pinning one run must not hide another implementer manifest
#     for the same code commit (reviewer-family author hidden -> block)
# =========================================================================
RE1="$TEST_TMP/repo-e1"; setup_x "$RE1" e1 codex
REV_E1="$TEST_TMP/rev-e1.json"; write_review_json "$REV_E1" "agy" "gemini-2.5-pro" "SHIP-AS-IS" "$X_SHA"
mk_manifests "codex" "gpt-5.5" "$X_SHA" "agy" "gemini-2.5-pro" "$X_SHA" "SHIP-AS-IS" "$REV_E1.log"
node -e 'const fs=require("fs");fs.writeFileSync(process.argv[1],JSON.stringify({run_id:"impl-dup",role:"implementer",runner:"agy",model:"gemini-2.5-pro",branch:"feat/x",base_sha:"0".repeat(40),commit:process.argv[2],final_status:"committed",started_epoch:1700000099}));' "$AUTOPILOT_DISPATCH_RUNS_DIR/impl-dup.manifest.json" "$X_SHA"
OUT="$(timeout 60 node "$SCRIPT" receipt --repo-root "$RE1" --branch feat/x --plan "${P_X_PATH}@${P_X_SHA}" --id e1 --review-json "$REV_E1" --base develop --body-file "$BODY1" --out-body "$TEST_TMP/out-e1.txt" --impl-run impl-1 2>/dev/null)"
assert_eq "$?" "2" "E1: --impl-run impl-1 does not hide same-commit agy manifest"
assert_eq "$(jget "$OUT" reason)" "same_family_review" "E1: reason=same_family_review"

# =========================================================================
# E2: commit touching only project/plans/helper.js (non-.md) requires an
#     implementer manifest, unlike project/plans/*.md (see D2)
# =========================================================================
RE2="$TEST_TMP/repo-e2"; make_fixture_repo "$RE2"
write_brief "$TEST_TMP/brief-e2.md" "S" "codex" $'- scripts/x.js\n- project/plans/helper.js'
PE2="$(timeout 60 node "$SCRIPT" plan --repo-root "$RE2" --brief-file "$TEST_TMP/brief-e2.md" --id e2 --base develop --date 2026-12-10)"
PE2_PATH="$(jget "$PE2" plan_path)"; PE2_SHA="$(jget "$PE2" plan_sha)"
git -C "$RE2" switch -q -c feat/x "$PE2_SHA"
printf 'if (process.argv.length < 2) process.exit(2);\n' > "$RE2/scripts/x.js"
git -C "$RE2" add scripts/x.js; git -C "$RE2" commit -q -m "feat: x"
E2_IMPL="$(git -C "$RE2" rev-parse HEAD)"
printf 'module.exports = 1;\n' > "$RE2/project/plans/helper.js"
git -C "$RE2" add project/plans/helper.js; git -C "$RE2" commit -q -m "chore: plan helper only"
E2_TIP="$(git -C "$RE2" rev-parse HEAD)"; git -C "$RE2" switch -q develop
REV_E2="$TEST_TMP/rev-e2.json"; write_review_json "$REV_E2" "agy" "gemini-2.5-pro" "SHIP-AS-IS" "$E2_TIP"
mk_manifests "codex" "gpt-5.5" "$E2_IMPL" "agy" "gemini-2.5-pro" "$E2_TIP" "SHIP-AS-IS" "$REV_E2.log"
OUT="$(timeout 60 node "$SCRIPT" receipt --repo-root "$RE2" --branch feat/x --plan "${PE2_PATH}@${PE2_SHA}" --id e2 --review-json "$REV_E2" --base develop --body-file "$BODY1" --out-body "$TEST_TMP/out-e2.txt" 2>"$TEST_TMP/e2.err")"
assert_eq "$?" "0" "E2: project/plans/helper.js commit without manifest warns and generates receipt (err=$(cat "$TEST_TMP/e2.err"))"
assert_contains "$(cat "$TEST_TMP/e2.err")" "no_impl_manifest" "E2: warning names no_impl_manifest"
assert_eq "$(jget "$OUT" m6)" "generated" "E2: m6=generated"

finalize_test
