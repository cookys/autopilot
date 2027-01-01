#!/usr/bin/env bash
# ticket-run-env-unverified.test.sh — a red tests step whose log shows hidden borrowed objects
# is labelled 沒驗到 in the result, and stays red (nothing merges).
. "$(dirname "$0")/lib.sh"

jget() { # <json> <dotted key>
  printf '%s' "$1" | node -e '
    let c; try { c = JSON.parse(require("fs").readFileSync(0, "utf8")); } catch { process.exit(0); }
    for (const k of process.argv[1].split(".")) c = c == null ? c : c[k];
    process.stdout.write(c == null ? "" : typeof c === "object" ? JSON.stringify(c) : String(c));
  ' "$2"
}

PROMPT="$TEST_TMP/prompt.txt"
printf 'Size: XS\nfixture\n' > "$PROMPT"
REPO="$TEST_TMP/repo"; BARE="$TEST_TMP/bare.git"
git init -q -b develop "$REPO"
c() { git -C "$REPO" -c user.email=t@t -c user.name=t commit -q --allow-empty -m "$1"; }
c base
git -C "$REPO" checkout -q -b feat/tv; echo x > "$REPO/note.txt"; git -C "$REPO" add note.txt; c delivered; TIP="$(git -C "$REPO" rev-parse HEAD)"
git -C "$REPO" checkout -q develop; BASE="$(git -C "$REPO" rev-parse develop)"
git init -q --bare "$BARE"
git -C "$REPO" remote add origin "$BARE"
git -C "$REPO" push -q -u origin develop feat/tv

printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$FAKE_RAIL_JSON"\n' > "$TEST_TMP/rail.sh"
cat > "$TEST_TMP/review.sh" <<'EOS'
#!/usr/bin/env bash
_prev=""; _head=""
for _a in "$@"; do [ "$_prev" = "--head-sha" ] && _head="$_a"; _prev="$_a"; done
printf '{"verdict":"SHIP-AS-IS","model":"fixture","head_sha":"%s"}\n' "$_head"
EOS
chmod +x "$TEST_TMP/rail.sh" "$TEST_TMP/review.sh"
printf '%s\n' 'console.log(process.env.FAKE_SUITES_LINE || ""); process.exit(1);' > "$TEST_TMP/suites.js"

# run_red <line the red suites print> — sets JSON
run_red() {
  rm -f "$TEST_TMP/out.json"
  AUTOPILOT_TICKET_VERSION=v1 TICKET_RUN_HETERO="$TEST_TMP/rail.sh" TICKET_RUN_REVIEW="$TEST_TMP/review.sh" \
    TICKET_RUN_SUITES="$TEST_TMP/suites.js" FAKE_SUITES_LINE="$1" \
    FAKE_RAIL_JSON="{\"status\":\"committed\",\"commit\":\"$TIP\",\"tip_verify\":{\"status\":\"pass\"}}" \
    bash "$REPO_ROOT/scripts/ticket-run.sh" --brief "$PROMPT" \
      --fleet-task 01ARZ3NDEKTSV4RRFFQ69G5FAV --branch feat/tv --base "$BASE" \
      --repo-root "$REPO" --out "$TEST_TMP/out.json" --no-push --allow-merged >/dev/null 2>&1
  JSON="$(cat "$TEST_TMP/out.json" 2>/dev/null || true)"
}

run_red 'error: unable to normalize alternate object path: /x/.git/objects'
assert_eq "$(jget "$JSON" terminal)" "red" "hidden borrowed objects: the run stays red"
assert_contains "$(jget "$JSON" detail.unverified)" '沒驗到' "hidden borrowed objects: labelled unverified"
assert_eq "$(git -C "$REPO" rev-parse develop)" "$BASE" "hidden borrowed objects: nothing merged"

run_red 'FAIL some assertion'
assert_eq "$(jget "$JSON" terminal)" "red" "ordinary red stays red"
assert_eq "$(jget "$JSON" detail.unverified)" "" "ordinary red carries no unverified label"

finalize_test "ticket-run-env-unverified"
