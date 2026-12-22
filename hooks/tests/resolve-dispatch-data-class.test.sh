#!/usr/bin/env bash
# resolve-dispatch --data-class transcript: Claude only (anthropic).
# haiku/sonnet/opus pass; grok/gemini/gpt/kimi/glm/unknown and endpoints
# (including local qwen) exit 3 with an only-Claude reason.
# RED before the gate: --data-class was an unknown argument (exit 2) and
# scripts/lib/data-class-policy.js did not exist.
# Item ⑤: no AR_ pipeline runner exists yet. assertDataClass is the helper that
# runner will call. A test that a runner bypass fails is deferred until the runner exists.
. "$(dirname "$0")/lib.sh"

SCRIPT="$REPO_ROOT/scripts/resolve-dispatch.sh"
POLICY="$REPO_ROOT/scripts/lib/data-class-policy.js"
OVERRIDE_FILE="${OVERRIDE_FILE:-/dev/null/nonexistent}"

run_dc() {
  local stdout_file="$TEST_TMP/dc.out" stderr_file="$TEST_TMP/dc.err"
  local ec=0
  MODEL_ROUTING_CONFIG_OVERRIDE="${OVERRIDE_FILE:-/dev/null/nonexistent}" \
    bash "$SCRIPT" "$@" >"$stdout_file" 2>"$stderr_file" || ec=$?
  DC_OUT="$(cat "$stdout_file")"
  DC_ERR="$(cat "$stderr_file")"
  DC_EC="$ec"
}

# ── role resolves to haiku, the first seat, and the class is generic ────────
OVERRIDE_FILE="/dev/null/nonexistent"
run_dc --role ar-analyst
assert_exit_code "$DC_EC" "0" "ar-analyst resolves"
assert_contains "$DC_OUT" '"model":"haiku"' "ar-analyst model is haiku (first seat)"
assert_not_contains "$DC_OUT" '"table"' "ar-analyst is a legacy role"

run_dc --role ar-analyst --data-class transcript
assert_exit_code "$DC_EC" "0" "haiku transcript allowed"
assert_contains "$DC_OUT" '"model":"haiku"' "allowed resolution still prints haiku"

run_dc --role planner --data-class transcript
assert_exit_code "$DC_EC" "0" "data-class flag works for an existing role"
assert_contains "$DC_OUT" '"model":"sonnet"' "planner resolution unchanged"

# ── ① denied names, including case and prefix aliases, exit 3 ───────────────
deny_one() {
  local name="$1" family="$2"
  run_dc --role ar-analyst --data-class transcript --model "$name"
  assert_exit_code "$DC_EC" "3" "denied $name exit 3"
  assert_contains "$DC_ERR" "data-class transcript: refused" "denied $name names the class"
  assert_contains "$DC_ERR" "family=$family" "denied $name family=$family"
  assert_contains "$DC_ERR" "only Claude allowed" "denied $name says only Claude allowed"
  assert_not_contains "$DC_OUT" '"model"' "denied $name prints no resolution"
}

deny_one "glm-5.3" "zhipu"
deny_one "GLM-5.3" "zhipu"
deny_one "zhipu/glm-5.3" "zhipu"
deny_one "kimi-k2" "moonshot"
deny_one "Kimi-K2" "moonshot"
deny_one "moonshot/kimi-k2" "moonshot"
deny_one "MiniMax-M3" "minimax"
deny_one "MINIMAX-M3" "minimax"
deny_one "abab/MiniMax-M3" "minimax"
deny_one "qwen3-local" "alibaba"
deny_one "QWEN3-LOCAL" "alibaba"
deny_one "Qwen/qwen3-local" "alibaba"
deny_one "deepseek-v4" "deepseek"
deny_one "DeepSeek-V4" "deepseek"
deny_one "vendor/deepseek-v4" "deepseek"
deny_one "qoder-x" "qoder"
deny_one "Qoder-X" "qoder"
deny_one "Qoder/qoder-x" "qoder"
deny_one "grok-4.7" "xai"
deny_one "grok-4.6" "xai"
deny_one "gemini-4-carbon-high" "google"
deny_one "gemini-4-hydrogen-high" "google"
deny_one "gemini-4-neon-high" "google"
deny_one "gpt-6-astra" "openai"
deny_one "gpt-6.1-terra" "openai"

# ── ② unknown exit 3 ─────────────────────────────────────────────────────────
deny_one "unknown" "unknown"
deny_one "mystery-engine" "unknown"

# ── ③ allowed names exit 0 (Claude only) ─────────────────────────────────────
for ok_name in haiku sonnet opus; do
  run_dc --role ar-analyst --data-class transcript --model "$ok_name"
  assert_exit_code "$DC_EC" "0" "allowed $ok_name"
  assert_not_contains "$DC_ERR" "refused" "allowed $ok_name is not refused"
done

# ── endpoint → model name → family, including local qwen and the example file
run_dc --role ar-analyst --data-class transcript --endpoint qwen_local
assert_exit_code "$DC_EC" "3" "local qwen endpoint exit 3"
assert_contains "$DC_ERR" "endpoint qwen_local" "local qwen names the endpoint"
assert_contains "$DC_ERR" "model=qwen" "local qwen maps to model qwen"
assert_contains "$DC_ERR" "family=alibaba" "local qwen family alibaba"
assert_contains "$DC_ERR" "only Claude allowed" "local qwen says only Claude allowed"

run_dc --role ar-analyst --data-class transcript --endpoint glm
assert_exit_code "$DC_EC" "3" "glm endpoint exit 3"
assert_contains "$DC_ERR" "family=zhipu" "glm endpoint family zhipu"

run_dc --role ar-analyst --data-class transcript --endpoint QWEN38
assert_exit_code "$DC_EC" "3" "QWEN38 from endpoints.env.example exit 3"
assert_contains "$DC_ERR" "family=alibaba" "QWEN38 family alibaba"

# ── project override cannot send transcript to a denied family ───────────────
OVERRIDE_FILE="$TEST_TMP/routing.md"
printf '%s\n' '| ar-analyst | glm-5.3 | default |' >"$OVERRIDE_FILE"
run_dc --role ar-analyst --data-class transcript
assert_exit_code "$DC_EC" "3" "routing override to glm is still refused"
assert_contains "$DC_ERR" "family=zhipu" "override refusal names zhipu"
OVERRIDE_FILE="/dev/null/nonexistent"

# ── a flag or env knob does not override the deny list ───────────────────────
run_dc --role ar-analyst --data-class transcript --model glm-5.3 --allow-denied
assert_exit_code "$DC_EC" "2" "--allow-denied is not a bypass"
ec=0
MODEL_ROUTING_CONFIG_OVERRIDE="/dev/null/nonexistent" AUTOPILOT_DATA_CLASS_OFF=1 \
  bash "$SCRIPT" --role ar-analyst --data-class transcript --model glm-5.3 \
  >"$TEST_TMP/off.out" 2>"$TEST_TMP/off.err" || ec=$?
assert_exit_code "$ec" "3" "AUTOPILOT_DATA_CLASS_OFF does not allow glm"

# ── policy shape, seat order, and the double lock ────────────────────────────
SHAPE="$(node -e '
const { loadPolicy } = require(process.argv[1]);
const p = loadPolicy();
process.stdout.write([
  p.transcript.mode,
  p.transcript.families.join(","),
  p.deny_families.join(","),
  require(process.argv[1]).seatPreference().join(","),
].join("|"));
' "$POLICY")"
assert_eq "$SHAPE" "allow|anthropic|zhipu,moonshot,minimax,alibaba,deepseek,meituan,qoder|haiku,sonnet,opus" "policy allowlist, deny_families, seat preference"

# ── published pool content: only anthropic passes; wide content still refused ─
FEED_ANTHROPIC="$TEST_TMP/feed-anthropic.json"
FEED_WIDE="$TEST_TMP/feed-wide.json"
node -e '
const fs = require("fs");
const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const write = (file, families) => {
  const doc = JSON.parse(JSON.stringify(d));
  doc.data_class_policy.transcript.families = families;
  const outer = { entries: [{ name: "fleet.model-pool", payload: JSON.stringify(doc) }] };
  fs.writeFileSync(file, JSON.stringify(outer));
};
write(process.argv[2], ["anthropic"]);
write(process.argv[3], ["anthropic", "openai", "google", "xai"]);
' "$REPO_ROOT/config/fleet.model-pool.example.json" "$FEED_ANTHROPIC" "$FEED_WIDE"
FEED_STUB="$TEST_TMP/fleet"
cat >"$FEED_STUB" <<EOF
#!/usr/bin/env bash
if [[ "\${1:-}" == feed && "\${2:-}" == show ]]; then
  if [[ "\${FEED_KIND:-anthropic}" == wide ]]; then cat "$FEED_WIDE"; else cat "$FEED_ANTHROPIC"; fi
  exit 0
fi
exit 2
EOF
chmod +x "$FEED_STUB"
POOL_HOME_A="$TEST_TMP/pool-home-anthropic"
POOL_HOME_W="$TEST_TMP/pool-home-wide"
mkdir -p "$POOL_HOME_A/.autopilot" "$POOL_HOME_W/.autopilot"

run_pool_dc() {
  local home="$1" kind="$2"; shift 2
  local stdout_file="$TEST_TMP/pd.out" stderr_file="$TEST_TMP/pd.err"
  local ec=0
  MODEL_ROUTING_CONFIG_OVERRIDE="/dev/null/nonexistent" \
    HOME="$home" AUTOPILOT_HOME="$home/.autopilot" AUTOPILOT_FLEET_BIN="$FEED_STUB" FEED_KIND="$kind" \
    bash "$SCRIPT" "$@" >"$stdout_file" 2>"$stderr_file" || ec=$?
  DC_OUT="$(cat "$stdout_file")"
  DC_ERR="$(cat "$stderr_file")"
  DC_EC="$ec"
}

run_pool_dc "$POOL_HOME_A" anthropic --role ar-analyst --data-class transcript --model opus
assert_exit_code "$DC_EC" "0" "published anthropic-only pool allows opus"
assert_not_contains "$DC_ERR" "model-pool: warn" "anthropic-only pool passes validation"

run_pool_dc "$POOL_HOME_A" anthropic --role ar-analyst --data-class transcript --model gpt-6-astra
assert_exit_code "$DC_EC" "3" "published anthropic-only pool refuses gpt"
assert_contains "$DC_ERR" "only Claude allowed" "anthropic-only pool refusal says only Claude"

run_pool_dc "$POOL_HOME_W" wide --role ar-analyst --data-class transcript --model gemini-4-carbon-high
assert_exit_code "$DC_EC" "3" "published wide pool refuses gemini"
assert_contains "$DC_ERR" "only Claude allowed" "wide pool refusal says only Claude"
assert_contains "$DC_ERR" "model-pool: warn" "wide published pool is rejected"
run_pool_dc "$POOL_HOME_W" wide --role ar-analyst --data-class transcript --model haiku
assert_exit_code "$DC_EC" "0" "rejected wide pool falls back to anthropic-only builtin"

# ── unreadable published pool content still refuses non-Claude ───────────────
POOL_HOME_BAD="$TEST_TMP/pool-home-unreadable"
mkdir -p "$POOL_HOME_BAD/.autopilot"
printf 'not-json\n' >"$POOL_HOME_BAD/.autopilot/model-pool.cache.json"
ec=0
MODEL_ROUTING_CONFIG_OVERRIDE="/dev/null/nonexistent" \
  HOME="$POOL_HOME_BAD" AUTOPILOT_HOME="$POOL_HOME_BAD/.autopilot" \
  AUTOPILOT_FLEET_BIN="$TEST_TMP/no-such-fleet" \
  bash "$SCRIPT" --role ar-analyst --data-class transcript --model grok-4.7 \
  >"$TEST_TMP/bad.out" 2>"$TEST_TMP/bad.err" || ec=$?
assert_exit_code "$ec" "3" "unreadable published pool still refuses grok"
assert_contains "$(cat "$TEST_TMP/bad.err")" "only Claude allowed" "unreadable pool refusal says only Claude"
ec=0
MODEL_ROUTING_CONFIG_OVERRIDE="/dev/null/nonexistent" \
  HOME="$POOL_HOME_BAD" AUTOPILOT_HOME="$POOL_HOME_BAD/.autopilot" \
  AUTOPILOT_FLEET_BIN="$TEST_TMP/no-such-fleet" \
  bash "$SCRIPT" --role ar-analyst --data-class transcript --model haiku \
  >"$TEST_TMP/bad-ok.out" 2>"$TEST_TMP/bad-ok.err" || ec=$?
assert_exit_code "$ec" "0" "unreadable published pool falls back to builtin Claude"

# ④ Negative controls.
# 4a. Dropping qwen from deny_names AND adding alibaba to the allowlist makes
# qwen3-local allowed, so the exit-3 assertion goes red. Either edit alone stays
# refused (both locks are load-bearing).
NC="$(node -e '
const { verdict, loadPolicy } = require(process.argv[1]);
const base = loadPolicy();
const clone = (p) => JSON.parse(JSON.stringify(p));
const dropQwen = (p) => { p.deny_names = p.deny_names.filter((n) => n !== "qwen"); return p; };
const addAli = (p) => { p.transcript.families = p.transcript.families.concat(["alibaba"]); return p; };
const both = verdict("qwen3-local", "", "transcript", addAli(dropQwen(clone(base))));
const onlyQ = verdict("qwen3-local", "", "transcript", dropQwen(clone(base)));
const onlyA = verdict("qwen3-local", "", "transcript", addAli(clone(base)));
if (!both.ok) { console.error("both locks open but still refused: " + both.reason); process.exit(1); }
if (onlyQ.ok) { console.error("removing qwen alone allowed qwen"); process.exit(1); }
if (onlyA.ok) { console.error("allowlisting alibaba alone allowed qwen"); process.exit(1); }
process.stdout.write("red");
' "$POLICY" 2>"$TEST_TMP/nc.err")" || NC="fail:$NC"
assert_eq "$NC" "red" "negative control: qwen denial goes red only when qwen leaves deny and alibaba is allowlisted"

# 4b. Reverting the builtin transcript list back to four families reopens
# grok/gemini/gpt, so the new non-Claude denial cases above go red.
NC4="$(node -e '
const { verdict, loadPolicy } = require(process.argv[1]);
const base = loadPolicy();
const clone = (p) => JSON.parse(JSON.stringify(p));
const oldFour = (p) => { p.transcript.families = ["anthropic", "openai", "google", "xai"]; return p; };
const p = oldFour(clone(base));
for (const m of ["grok-4.7", "gemini-4-carbon-high", "gpt-6-astra"]) {
  if (!verdict(m, "", "transcript", p).ok) { console.error("old four families did not reopen " + m); process.exit(1); }
}
process.stdout.write("red");
' "$POLICY" 2>"$TEST_TMP/nc4.err")" || NC4="fail:$NC4"
assert_eq "$NC4" "red" "negative control: reverting builtin list to four families turns non-Claude denials red"

# ⑤ helper the later runner calls. Bypass-fails is deferred (no runner yet).
H="$(node -e '
const { assertDataClass } = require(process.argv[1]);
let refused = false;
try { assertDataClass("qoder-x", "", "transcript"); }
catch (e) { refused = e.code === 3 && /family=qoder/.test(e.message) && /only Claude allowed/.test(e.message); }
if (!refused) process.exit(1);
let nonClaude = false;
try { assertDataClass("grok-4.7", "", "transcript"); }
catch (e) { nonClaude = e.code === 3 && /family=xai/.test(e.message) && /only Claude allowed/.test(e.message); }
if (!nonClaude) process.exit(2);
for (const m of ["haiku", "sonnet", "opus"]) {
  const ok = assertDataClass(m, "", "transcript");
  if (!ok.ok || ok.family !== "anthropic") process.exit(3);
}
let local = false;
try { assertDataClass("haiku", "qwen_local", "transcript"); }
catch (e) { local = /endpoint qwen_local/.test(e.message) && /model=qwen/.test(e.message) && /family=alibaba/.test(e.message) && /only Claude allowed/.test(e.message); }
if (!local) process.exit(4);
process.stdout.write("ok");
' "$POLICY")"
assert_eq "$H" "ok" "assertDataClass refuses qoder, grok and local qwen, allows haiku/sonnet/opus"

finalize_test
