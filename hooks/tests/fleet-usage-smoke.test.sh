#!/usr/bin/env bash
# fleet-usage-smoke — repo carries the member-edition fleet-usage skill (SKILL.md plus its
# same-directory pages), the PM-edition pm-skills/fleet-pm, and documents harness coverage.
# No real fleet CLI/MCP calls: grep-only assertions on the skill files and guide inventory
# row, sha256 fingerprint verification of the five canonical files against
# scripts/lib/fleet-skill-source.json (mismatch = red: 正本在 fleet repo，請重新同步),
# and one pm-plugin-source.sh packaging run into a temp dir (the PM edition must land in
# the package's skills/ with matching fingerprints and no pm-skills/ left behind).
. "$(dirname "$0")/lib.sh"

SKILL="$REPO_ROOT/skills/fleet-usage/SKILL.md"
GUIDE="$REPO_ROOT/docs/guide/fleet-usage-by-harness.md"
INV="$REPO_ROOT/docs/guide/skills.md"
MANIFEST="$REPO_ROOT/scripts/lib/fleet-skill-source.json"

assert_file_exists "$SKILL" "skills/fleet-usage/SKILL.md exists"
assert_file_exists "$MANIFEST" "fingerprint manifest scripts/lib/fleet-skill-source.json exists"

sha256_of() { sha256sum < "$1" | cut -d' ' -f1; }

# Manifest sha256 for one repo-relative path (empty string when the key is absent).
manifest_sha() {
  node -e '
const m = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
process.stdout.write(String((m.files || {})[process.argv[2]] || ""));
' "$MANIFEST" "$1"
}

# check_source_manifest <root>: for every file listed in the manifest, verify the file
# exists under <root> at that relative path with the listed sha256. Prints one line per
# failure; exit 0 clean, 1 on any mismatch.
check_source_manifest() {
  node - "$1" "$MANIFEST" <<'NODE'
const fs = require('fs');
const crypto = require('crypto');
const [root, manifestPath] = process.argv.slice(2);
let manifest;
try {
  manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
} catch (e) {
  console.log(`manifest parse error: ${e.message}`);
  process.exit(1);
}
const failures = [];
const files = manifest.files || {};
for (const rel of Object.keys(files)) {
  let actual;
  try {
    actual = crypto.createHash('sha256').update(fs.readFileSync(`${root}/${rel}`)).digest('hex');
  } catch {
    failures.push(`missing ${rel}`);
    continue;
  }
  if (actual !== files[rel]) failures.push(`sha256 mismatch ${rel}: expected ${files[rel]}, got ${actual}`);
}
for (const f of failures) console.log(f);
process.exit(failures.length > 0 ? 1 : 0);
NODE
}

# Fingerprint gate: the five canonical files must match the manifest byte for byte.
if ! manifest_err="$(check_source_manifest "$REPO_ROOT" 2>&1)"; then
  fail "fleet 說明指紋核對失敗（正本在 fleet repo，請重新同步；清單 scripts/lib/fleet-skill-source.json）: $manifest_err"
fi

# Negative control: corrupt one character and the fingerprint check must go red.
bad_root="$TEST_TMP/source-bad"
while IFS= read -r rel; do
  [ -n "$rel" ] || continue
  mkdir -p "$bad_root/$(dirname "$rel")"
  cp "$REPO_ROOT/$rel" "$bad_root/$rel"
done < <(node -e '
const m = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
for (const rel of Object.keys(m.files || {})) process.stdout.write(rel + "\n");
' "$MANIFEST")
printf 'x' >> "$bad_root/skills/fleet-usage/decisions.md"
if check_source_manifest "$bad_root" >/dev/null 2>&1; then
  fail "negative control: 改壞一個字後指紋核對仍綠（應該紅）"
fi

body="$(cat "$SKILL")"
assert_contains "$body" "fleet watch" "fleet-usage skill documents fleet watch"
assert_contains "$body" "upload" "fleet-usage skill documents upload"
assert_contains "$body" "fetch" "fleet-usage skill documents fetch"
assert_contains "$body" "task_result" "fleet-usage skill documents task_result"
# Member edition: the same-directory pages are linked from SKILL.md and present.
assert_contains "$body" "messaging.md" "member SKILL.md links the messaging page"
assert_contains "$body" "decisions.md" "member SKILL.md links the decisions page"
assert_file_exists "$REPO_ROOT/skills/fleet-usage/messaging.md" "messaging page exists"
assert_file_exists "$REPO_ROOT/skills/fleet-usage/decisions.md" "decisions page exists"

first="$(head -1 "$SKILL")"
assert_eq "---" "$first" "fleet-usage SKILL.md has YAML frontmatter"
fm="$(awk 'NR==1{next} /^---$/{exit} {print}' "$SKILL")"
assert_contains "$fm" "name: fleet-usage" "frontmatter names fleet-usage"
assert_contains "$fm" "description:" "frontmatter has description"

# The PM edition is not part of the general plugin: zero fleet-pm hits under skills/,
# by path and by content.
assert_eq 0 "$(find "$REPO_ROOT/skills" -name '*fleet-pm*' | wc -l | tr -d ' ')" "no fleet-pm path under skills/"
assert_eq 0 "$(grep -rl 'fleet-pm' "$REPO_ROOT/skills" 2>/dev/null | wc -l | tr -d ' ')" "no fleet-pm mention under skills/"

# Packaging: pm-plugin-source.sh must move pm-skills/* into the package's skills/ and
# drop pm-skills/ from the package (both export paths converge on this check).
PMOUT="$TEST_TMP/pm-plugin-out"
if ! pm_log="$(bash "$REPO_ROOT/scripts/pm-plugin-source.sh" "$PMOUT" 2>&1)"; then
  fail "pm-plugin-source.sh packaging run failed: $pm_log"
fi
assert_file_exists "$PMOUT/skills/fleet-pm/SKILL.md" "package has skills/fleet-pm/SKILL.md"
assert_file_exists "$PMOUT/skills/fleet-pm/seats.md" "package has skills/fleet-pm/seats.md"
assert_file_absent "$PMOUT/pm-skills" "package does not carry pm-skills/"
assert_eq "$(sha256_of "$PMOUT/skills/fleet-pm/SKILL.md")" "$(manifest_sha pm-skills/fleet-pm/SKILL.md)" "package fleet-pm/SKILL.md fingerprint matches the canonical"
assert_eq "$(sha256_of "$PMOUT/skills/fleet-pm/seats.md")" "$(manifest_sha pm-skills/fleet-pm/seats.md)" "package fleet-pm/seats.md fingerprint matches the canonical"

assert_file_exists "$GUIDE" "fleet-usage-by-harness guide exists"
guide="$(cat "$GUIDE")"
assert_contains "$guide" "skills/fleet-usage" "harness guide names the shared skill path"
assert_contains "$guide" "Claude Code" "harness guide lists Claude Code"
assert_contains "$guide" "codex" "harness guide lists codex"

assert_contains "$(cat "$INV")" "fleet-usage" "skills catalog inventory lists fleet-usage"

finalize_test
