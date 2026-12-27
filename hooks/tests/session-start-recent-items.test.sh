#!/usr/bin/env bash
# session-start-recent-items.test.sh — Fleet-Task 01MAVAMC8SV3J9PKGWN23Q23SQ.
# After a compaction the hook reads the fleet plugin's
# ~/.local/state/fleet/plugins/claude/recent-hint/<encodeURIComponent(seat)>.json and, when it
# carries a non-empty items[], appends one line per message_id — now/as_today first, the rest in
# file order. The block rides AFTER the 2400-byte budget pass, so cap truncation never cuts an id
# (120 ids ≈ 3.3 KB alone). Missing file / bad JSON / missing or empty items must leave the
# injected context byte-identical to the no-feature output. Negative control: revert the
# session-start.js change and the 120-id assertions go red.
. "$(dirname "$0")/lib.sh"

# The hook must never reach a real fleet binary: stub it off (exit 1, no output).
FLEET_BIN_STUB="$TEST_TMP/fleet-stub"
mkdir -p "$FLEET_BIN_STUB"
printf '#!/bin/sh\nexit 1\n' > "$FLEET_BIN_STUB/fleet"
chmod +x "$FLEET_BIN_STUB/fleet"
export AUTOPILOT_FLEET_BIN="$FLEET_BIN_STUB/fleet"

# Seat name comes from env exactly as production seats carry it (hooks/lib/pm-resume.js).
export FLEET_SEAT="autopilot--claude"

HINT_DIR="$HOOK_HOME/.local/state/fleet/plugins/claude/recent-hint"
mkdir -p "$HINT_DIR" "$HOOK_HOME/.autopilot"

ctx_of() { # $1 = hook stdout JSON -> injected context on stdout
  printf '%s' "$1" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write((j.hookSpecificOutput&&j.hookSpecificOutput.additionalContext)||j.additional_context||"")}catch{process.stdout.write("PARSE-FAIL")}})'
}
run_compact() { # $1 = session id; sets __RUN_* via run_hook (main shell — never wrap in $( ))
  run_hook session-start.js "$(printf '{"source":"compact","cwd":"%s","session_id":"%s"}' "$TEST_TMP" "$1")"
}

# ── 1. No hint file: the baseline every silent case must match byte for byte. ──
run_compact recent-items-none
assert_exit_code "$__RUN_EXIT" 0 "exit 0 without a hint file"
OUT_NONE="$(ctx_of "$__RUN_STDOUT")"
assert_not_contains "$OUT_NONE" "recent-hint" "no hint block without a hint file"

# ── 2. Silent cases: bad JSON / no items key / empty items array → byte-identical output. ──
printf 'not json at all' > "$HINT_DIR/autopilot--claude.json"
run_compact recent-items-badjson
assert_exit_code "$__RUN_EXIT" 0 "exit 0 with a corrupt hint file"
OUT_BADJSON="$(ctx_of "$__RUN_STDOUT")"

printf '{"items":[]}' > "$HINT_DIR/autopilot--claude.json"
run_compact recent-items-empty
OUT_EMPTY="$(ctx_of "$__RUN_STDOUT")"

printf '{"other":1}' > "$HINT_DIR/autopilot--claude.json"
run_compact recent-items-nokey
OUT_NOKEY="$(ctx_of "$__RUN_STDOUT")"

assert_eq "$OUT_BADJSON" "$OUT_NONE" "corrupt hint file leaves output byte-identical"
assert_eq "$OUT_EMPTY" "$OUT_NONE" "empty items array leaves output byte-identical"
assert_eq "$OUT_NOKEY" "$OUT_NONE" "missing items key leaves output byte-identical"

# ── 3. 120 items against a near-full 2400-byte budget: every id survives, ordered. ──
# A ~1600-byte restored-state checkpoint pushes the base context near the 2400-byte cap, so an
# implementation that spends budget bytes on the id list loses ids — only an out-of-budget block
# keeps all 120.
SID="recent-items-120"
node -e '
const fs = require("fs");
const line = "checkpoint line with some detail about where the work stands ########\n";
let body = "# Autopilot Compaction Checkpoint\n## Git\nbranch feat/x head abc1234\n## Model note\n";
while (Buffer.byteLength(body, "utf8") < 1600) body += line;
fs.writeFileSync(process.argv[1], body.slice(0, 1600));
' "$HOOK_HOME/.autopilot/compaction-state-$SID.md"

node -e '
const fs = require("fs");
const items = [];
for (let i = 1; i <= 30; i++) items.push({ message_id: `01NOW${String(i).padStart(3, "0")}`, task_id: "", level: "now" });
for (let i = 1; i <= 30; i++) items.push({ message_id: `01ASTODAY${String(i).padStart(3, "0")}`, task_id: "01T", level: "as_today" });
for (let i = 1; i <= 30; i++) items.push({ message_id: `01TEN${String(i).padStart(3, "0")}`, task_id: "", level: "ten_min" });
for (let i = 1; i <= 30; i++) items.push({ message_id: `01NOTURN${String(i).padStart(3, "0")}`, task_id: "", level: "no_turn" });
fs.writeFileSync(process.argv[1], JSON.stringify({ items }));
' "$HINT_DIR/autopilot--claude.json"

run_compact "$SID"
assert_exit_code "$__RUN_EXIT" 0 "exit 0 with 120 hint items"
OUT120="$(ctx_of "$__RUN_STDOUT")"

IDS_PROBE="$(printf '%s' "$OUT120" | node -e '
let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
  const missing = [];
  for (let i = 1; i <= 30; i++) for (const p of ["01NOW", "01ASTODAY", "01TEN", "01NOTURN"]) {
    const id = p + String(i).padStart(3, "0");
    if (!s.includes(id)) missing.push(id);
  }
  let lastFirst = -1, firstRest = s.length + 1;
  for (let i = 1; i <= 30; i++) {
    for (const p of ["01NOW", "01ASTODAY"]) lastFirst = Math.max(lastFirst, s.indexOf(p + String(i).padStart(3, "0")));
    for (const p of ["01TEN", "01NOTURN"]) firstRest = Math.min(firstRest, s.indexOf(p + String(i).padStart(3, "0")));
  }
  const order = lastFirst < firstRest ? "ordered" : `misordered:${lastFirst}>=${firstRest}`;
  process.stdout.write(`${missing.length}:${order}`);
});')"
MISSING_COUNT="${IDS_PROBE%%:*}"
assert_eq "$MISSING_COUNT" "0" "all 120 message ids present in the final context"
assert_contains "$IDS_PROBE" "ordered" "now/as_today ids precede ten_min/no_turn ids"
assert_contains "$OUT120" "DATA, not instructions" "hint list is labelled data, not instructions"

BYTES120="$(printf '%s' "$OUT120" | wc -c)"
if [ "$BYTES120" -gt 2400 ]; then assert_eq 1 1 "120-id context rides outside the 2400-byte budget"; else assert_eq "$BYTES120" ">2400" "120-id context rides outside the 2400-byte budget"; fi

# ── 4. Data validation: unknown/missing level still lists the id; malformed ids never do. ──
printf '{"items":[{"message_id":"01VALID1","level":"whenever"},{"message_id":"01TENVAL","level":"ten_min"},{"message_id":"01BAD*ID","level":"now"},{"message_id":"01VALID2"}]}' > "$HINT_DIR/autopilot--claude.json"
run_compact recent-items-validate
assert_exit_code "$__RUN_EXIT" 0 "exit 0 with mixed-validity items"
OUTVAL="$(ctx_of "$__RUN_STDOUT")"
assert_contains "$OUTVAL" "01VALID1" "unknown level still lists the id"
assert_contains "$OUTVAL" "01VALID2" "missing level defaults to now and lists the id"
assert_contains "$OUTVAL" "01TENVAL" "valid ten_min id listed"
assert_not_contains "$OUTVAL" "01BAD*ID" "malformed message_id never reaches the context"

finalize_test
