#!/usr/bin/env bash
# A card moved into another project's ledger in the same decisions directory (different project_key) is still
# closed by `close --id`. Two live sibling keys refuse. A file whose name disagrees with its scope key is ignored.
. "$(dirname "$0")/lib.sh"
export HOME="$TEST_TMP/home"; mkdir -p "$HOME"
unset AUTOPILOT_ROOT_RUN_ID AUTOPILOT_SESSION_ID CLAUDE_CODE_SESSION_ID CLAUDE_SESSION_ID CODEX_THREAD_ID
OD="$REPO_ROOT/scripts/open-decision.js"
GIT="git -c user.email=t@t -c user.name=t -c init.defaultBranch=develop -c commit.gpgsign=false"
R="$TEST_TMP/repo"
new_repo() { rm -rf "$R"; mkdir -p "$R"; $GIT -C "$R" init -q; $GIT -C "$R" commit -q --allow-empty -m base; }
D() { echo "$R/.git/autopilot/decisions"; }
open_one() { node "$OD" open --category goal --executor ns/cc/exec--claude --not-authorized irreversible --free-text --title '要改嗎' --cwd "$R" --question "$1"; }
# Rewrite the single current ledger into f0d7511aa63b7218--job-1-ab12.json. Drop executor so --answer closes.
relocate() {
  node -e '
const fs = require("fs"), path = require("path");
const dir = process.argv[1];
const files = fs.readdirSync(dir).filter((n) => n.endsWith(".json"));
if (files.length !== 1) { console.error("expected one ledger"); process.exit(1); }
const src = path.join(dir, files[0]);
const v = JSON.parse(fs.readFileSync(src, "utf8"));
v.project_key = "f0d7511aa63b7218";
v.repo_identity = "git-common-dir:/old/path/.git";
v.root_run_id = "job-1-ab12";
for (const e of v.decisions) delete e.executor;
const dest = path.join(dir, "f0d7511aa63b7218--job-1-ab12.json");
fs.writeFileSync(dest, JSON.stringify(v));
if (src !== dest) fs.unlinkSync(src);
' "$(D)"
}
status_of() { node -e 'const fs=require("fs"); const v=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); const e=v.decisions.find((x)=>x.id===process.argv[2]); process.stdout.write(e?String(e.status):"missing");' "$1" "$2"; }
sha() { sha256sum "$1" | awk '{print $1}'; }

new_repo
ID="$(open_one 'Q-WITHDRAW?')"
relocate
SIB="$(D)/f0d7511aa63b7218--job-1-ab12.json"
OUT="$(node "$OD" close --id "$ID" --withdraw 'stop' --by ns/cc/exec--claude --cwd "$R")"
assert_contains "$OUT" "withdrawn $ID" "close --withdraw finds the sibling ledger"
assert_eq "closed" "$(status_of "$SIB" "$ID")" "sibling file status closed"
assert_eq "f0d7511aa63b7218--job-1-ab12.json" "$(ls "$(D)")" "withdraw writes no new ledger"

new_repo
ID="$(open_one 'Q-ANSWER?')"
relocate
SIB="$(D)/f0d7511aa63b7218--job-1-ab12.json"
OUT="$(node "$OD" close --id "$ID" --answer 'yes' --cwd "$R")"
assert_contains "$OUT" "closed $ID" "close --answer finds the sibling ledger"
assert_eq "closed" "$(status_of "$SIB" "$ID")" "answer closes the sibling file"
assert_eq "f0d7511aa63b7218--job-1-ab12.json" "$(ls "$(D)")" "answer writes no new ledger"

new_repo
ID="$(open_one 'Q-AMBIG?')"
relocate
node -e '
const fs = require("fs"), path = require("path");
const dir = process.argv[1];
const src = path.join(dir, "f0d7511aa63b7218--job-1-ab12.json");
const v = JSON.parse(fs.readFileSync(src, "utf8"));
v.project_key = "aaaaaaaaaaaaaaaa";
v.repo_identity = "git-common-dir:/other/path/.git";
v.root_run_id = "job-2-cd34";
fs.writeFileSync(path.join(dir, "aaaaaaaaaaaaaaaa--job-2-cd34.json"), JSON.stringify(v));
' "$(D)"
F1="$(D)/f0d7511aa63b7218--job-1-ab12.json"
F2="$(D)/aaaaaaaaaaaaaaaa--job-2-cd34.json"
S1="$(sha "$F1")"; S2="$(sha "$F2")"
EC=0
node "$OD" close --id "$ID" --withdraw 'stop' --by ns/cc/exec--claude --cwd "$R" >"$TEST_TMP/amb.out" 2>"$TEST_TMP/amb.err" || EC=$?
assert_eq "2" "$EC" "two live sibling keys exit 2"
assert_eq "$S1" "$(sha "$F1")" "first sibling byte-unchanged"
assert_eq "$S2" "$(sha "$F2")" "second sibling byte-unchanged"
ERR="$(cat "$TEST_TMP/amb.err")"
assert_contains "$ERR" "f0d7511aa63b7218--job-1-ab12.json" "refusal names the first file"
assert_contains "$ERR" "aaaaaaaaaaaaaaaa--job-2-cd34.json" "refusal names the second file"

new_repo
ID="$(open_one 'Q-MISNAME?')"
node -e '
const fs = require("fs"), path = require("path");
const dir = process.argv[1];
const files = fs.readdirSync(dir).filter((n) => n.endsWith(".json"));
const src = path.join(dir, files[0]);
const v = JSON.parse(fs.readFileSync(src, "utf8"));
v.project_key = "f0d7511aa63b7218";
v.repo_identity = "git-common-dir:/old/path/.git";
v.root_run_id = "nope";
const dest = path.join(dir, "f0d7511aa63b7218--job-1-ab12.json");
fs.writeFileSync(dest, JSON.stringify(v));
if (src !== dest) fs.unlinkSync(src);
' "$(D)"
BAD="$(D)/f0d7511aa63b7218--job-1-ab12.json"
SB="$(sha "$BAD")"
EC=0
OUT="$(node "$OD" close --id "$ID" --withdraw 'stop' --by ns/cc/exec--claude --cwd "$R")" || EC=$?
assert_eq "0" "$EC" "disagreed sibling name is ignored"
assert_contains "$OUT" "not open: $ID" "disagreed name is not a card hit"
assert_eq "$SB" "$(sha "$BAD")" "disagreed file is not written"
assert_eq "f0d7511aa63b7218--job-1-ab12.json" "$(ls "$(D)")" "disagreed name creates no ledger"

new_repo
ID="$(open_one 'Q-BOTH-LIVE?')"
OWN="$(D)/$(ls "$(D)")"
node -e '
const fs = require("fs"), path = require("path");
const dir = process.argv[1];
const files = fs.readdirSync(dir).filter((n) => n.endsWith(".json"));
if (files.length !== 1) { console.error("expected one ledger"); process.exit(1); }
const src = path.join(dir, files[0]);
const v = JSON.parse(fs.readFileSync(src, "utf8"));
v.project_key = "f0d7511aa63b7218";
v.repo_identity = "git-common-dir:/old/path/.git";
v.root_run_id = "job-1-ab12";
fs.writeFileSync(path.join(dir, "f0d7511aa63b7218--job-1-ab12.json"), JSON.stringify(v));
' "$(D)"
SIB="$(D)/f0d7511aa63b7218--job-1-ab12.json"
S1="$(sha "$OWN")"; S2="$(sha "$SIB")"
EC=0
node "$OD" close --id "$ID" --withdraw 'stop' --by ns/cc/exec--claude --cwd "$R" >"$TEST_TMP/both.out" 2>"$TEST_TMP/both.err" || EC=$?
assert_eq "2" "$EC" "own and sibling live exit 2"
assert_eq "$S1" "$(sha "$OWN")" "own ledger byte-unchanged"
assert_eq "$S2" "$(sha "$SIB")" "sibling ledger byte-unchanged"
ERR="$(cat "$TEST_TMP/both.err")"
assert_contains "$ERR" "$(basename "$OWN")" "refusal names the own file"
assert_contains "$ERR" "f0d7511aa63b7218--job-1-ab12.json" "refusal names the sibling file"

new_repo
ID="$(open_one 'Q-OWN-CLOSED?')"
OWN="$(D)/$(ls "$(D)")"
node -e '
const fs = require("fs"), path = require("path");
const dir = process.argv[1];
const src = path.join(dir, fs.readdirSync(dir).filter((n) => n.endsWith(".json"))[0]);
const v = JSON.parse(fs.readFileSync(src, "utf8"));
const copy = JSON.parse(JSON.stringify(v));
copy.project_key = "f0d7511aa63b7218";
copy.repo_identity = "git-common-dir:/old/path/.git";
copy.root_run_id = "job-1-ab12";
for (const e of copy.decisions) delete e.executor;
fs.writeFileSync(path.join(dir, "f0d7511aa63b7218--job-1-ab12.json"), JSON.stringify(copy));
for (const e of v.decisions) e.status = "closed";
fs.writeFileSync(src, JSON.stringify(v));
' "$(D)"
SIB="$(D)/f0d7511aa63b7218--job-1-ab12.json"
SO="$(sha "$OWN")"
OUT="$(node "$OD" close --id "$ID" --withdraw 'stop' --by ns/cc/exec--claude --cwd "$R")"
assert_contains "$OUT" "withdrawn $ID" "closed own still closes the live sibling"
assert_eq "closed" "$(status_of "$SIB" "$ID")" "sibling file status closed"
assert_eq "$SO" "$(sha "$OWN")" "closed own file byte-unchanged"
# Marker routing: cwd differs from the marker repo and the card sits only in a sibling ledger of the cwd (fallback) repo.
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/modes"; mkdir -p "$AUTOPILOT_SESSION_MODE_DIR"
new_repo
ID="$(open_one 'Q-STRAY-SIBLING?')"
relocate
SIB="$(D)/f0d7511aa63b7218--job-1-ab12.json"
MARK="$TEST_TMP/mark"; mkdir -p "$MARK"; $GIT -C "$MARK" init -q; $GIT -C "$MARK" commit -q --allow-empty -m base
node -e '
const fs = require("fs");
const [dir, repo] = process.argv.slice(1);
const now = Date.now();
fs.writeFileSync(dir + "/sib.json", JSON.stringify({ session_id: "sib", level: null, started_at: new Date(now - 1000).toISOString(), expires_at: new Date(now + 3600000).toISOString(), root_run_id: "job-marker", repo_root: repo }));
' "$AUTOPILOT_SESSION_MODE_DIR" "$MARK"
OUT="$(cd "$R" && AUTOPILOT_SESSION_ID=sib node "$OD" close --id "$ID" --withdraw 'stop' --by ns/cc/exec--claude 2>"$TEST_TMP/stray.err")"
assert_contains "$OUT" "withdrawn $ID" "fallback repo search includes its sibling ledgers"
assert_eq "closed" "$(status_of "$SIB" "$ID")" "stray sibling file status closed"
# The primary (marker) repo holds only a closed copy: the live card in the fallback repo wins.
new_repo
ID="$(open_one 'Q-PRIMARY-CLOSED?')"
OWN="$(D)/$(ls "$(D)")"
node -e '
const fs = require("fs");
const { scopeFromCwd } = require(process.argv[1] + "/src/status/project-key");
const [, src, mark] = process.argv.slice(1);
const v = JSON.parse(fs.readFileSync(src, "utf8"));
const sc = scopeFromCwd(mark);
v.project_key = sc.project_key; v.repo_identity = sc.repo_identity; v.root_run_id = null;
for (const e of v.decisions) e.status = "closed";
fs.mkdirSync(mark + "/.git/autopilot/decisions", { recursive: true });
fs.writeFileSync(mark + "/.git/autopilot/decisions/" + sc.project_key + ".json", JSON.stringify(v));
' "$REPO_ROOT" "$OWN" "$MARK"
OUT="$(cd "$R" && AUTOPILOT_SESSION_ID=sib node "$OD" close --id "$ID" --withdraw 'stop' --by ns/cc/exec--claude 2>"$TEST_TMP/pc.err")"
assert_contains "$OUT" "withdrawn $ID" "closed primary copy does not hide the live fallback card"
assert_eq "closed" "$(status_of "$OWN" "$ID")" "fallback ledger closed"

# Ambiguity inside the fallback directory refuses and writes nothing.
new_repo
ID="$(open_one 'Q-FALLBACK-AMBIG?')"
OWN="$(D)/$(ls "$(D)")"
node -e '
const fs = require("fs"), path = require("path");
const src = process.argv[1];
const v = JSON.parse(fs.readFileSync(src, "utf8"));
v.project_key = "f0d7511aa63b7218"; v.repo_identity = "git-common-dir:/old/path/.git"; v.root_run_id = "job-1-ab12";
fs.writeFileSync(path.join(path.dirname(src), "f0d7511aa63b7218--job-1-ab12.json"), JSON.stringify(v));
' "$OWN"
SIB="$(D)/f0d7511aa63b7218--job-1-ab12.json"
S1="$(sha "$OWN")"; S2="$(sha "$SIB")"
EC=0
(cd "$R" && AUTOPILOT_SESSION_ID=sib node "$OD" close --id "$ID" --withdraw 'stop' --by ns/cc/exec--claude >/dev/null 2>"$TEST_TMP/fa.err") || EC=$?
assert_eq "2" "$EC" "ambiguity inside the fallback directory exits 2"
assert_eq "$S1" "$(sha "$OWN")" "fallback own ledger byte-unchanged"
assert_eq "$S2" "$(sha "$SIB")" "fallback sibling ledger byte-unchanged"
finalize_test
