#!/usr/bin/env bash
# scrub-tracked.test.sh — scripts/scrub-tracked.js, with a negative control.
# Personal-looking literals are assembled at run time, so this file itself carries none.
. "$(dirname "$0")/lib.sh"

SCRUB="$REPO_ROOT/scripts/scrub-tracked.js"
GUARD="$REPO_ROOT/scripts/leak-guard.js"
PATTERNS="$REPO_ROOT/scripts/lib/personal-data-patterns.js"
HOMEDIR="/ho""me"
PERSONAL="$HOMEDIR/someone/proj"
TMPCL="/tmp/claude-""1000/x"
HOSTA="test""word"
MAIL="who@""sample.test"
IP="10.2.""3.4"
SK="sk-""$(printf 'A%.0s' $(seq 1 24))"
export GIT_AUTHOR_NAME=sc GIT_AUTHOR_EMAIL=sc@example.com GIT_COMMITTER_NAME=sc GIT_COMMITTER_EMAIL=sc@example.com

HOSTS_FILE="$TEST_TMP/hosts.json"
printf '{"strong":["testhost-a"],"contextual":["%s"]}\n' "$HOSTA" > "$HOSTS_FILE"
export AUTOPILOT_LEAK_GUARD_HOSTS="$HOSTS_FILE"

# an included hit that contains an excluded one is left whole
PERS="$PERSONAL" MAILTO="$MAIL" node -e '
  const patterns = require(process.argv[1]);
  const home = process.env.PERS.split("/").slice(0, 2).join("/");
  const glued = home + "/" + process.env.MAILTO;
  if (patterns.findAll(glued, ["email"]).length !== 1) process.exit(2);
  if (patterns.redact(glued, ["home_path"]).text !== glued) process.exit(3);
' "$PATTERNS"
assert_eq "$?" "0" "redact: overlap with an excluded category is not rewritten"

# category filter: an excluded category stays byte-identical
PERS="$PERSONAL" MAILTO="$MAIL" node -e '
  const patterns = require(process.argv[1]);
  const text = process.env.PERS + "\n" + process.env.MAILTO + "\n";
  const only = patterns.redact(text, ["home_path"]).text;
  if (only.indexOf(process.env.MAILTO) < 0) process.exit(2);
  if (only.indexOf(process.env.PERS) >= 0) process.exit(3);
  const all = patterns.redact(text).text;
  if (all.indexOf(process.env.MAILTO) >= 0 || all.indexOf(process.env.PERS) >= 0) process.exit(4);
' "$PATTERNS"
assert_eq "$?" "0" "redact: excluded category stays byte-identical"

R="$TEST_TMP/repo"
git init -q "$R"
git -C "$R" config core.hooksPath /dev/null
git -C "$R" config commit.gpgsign false
mkdir -p "$R/evidence" "$R/legacy/_archive" "$R/src" "$R/cfg" "$R/scripts"
printf 'ran %s\n' "$PERSONAL" > "$R/evidence/note.txt"
printf 'sh %s\n' "$PERSONAL" > "$R/evidence/in.sh"
printf '#!/bin/bash\np %s\n' "$PERSONAL" > "$R/evidence/shebang.txt"
printf 'ex %s\n' "$PERSONAL" > "$R/evidence/exec.txt"
printf 'mail %s\n' "$MAIL" > "$R/legacy/_archive/old.txt"
printf 'ip %s\nmeet @%s end\n' "$IP" "$HOSTA" > "$R/src/a.txt"
printf 'tmp %s\n' "$TMPCL" > "$R/src/c.txt"
printf 'sh %s\n' "$PERSONAL" > "$R/src/out.sh"
printf 'js %s\n' "$PERSONAL" > "$R/src/code.js"
printf 'keep %s\n' "$PERSONAL" > "$R/src/keep.txt"
printf 'pin %s\n' "$PERSONAL" > "$R/src/pinned.txt"
printf 'k %s\n' "$SK" > "$R/src/secret.txt"
printf 'A=1\n' > "$R/cfg/app.env"
printf 'a\0b\n' > "$R/src/bin.dat"
# invalid UTF-8 plus an ascii home path: must be reported manual and left untouched
{ printf '\377\376'; printf ' bad %s\n' "$PERSONAL"; } > "$R/src/badenc.txt"
ln -s "$PERSONAL" "$R/src/link.ln"
PIN_SHA="$(sha256sum "$R/src/pinned.txt" | awk '{print $1}')"
printf '{"path":"src/pinned.txt","sha256":"%s"}\n' "$PIN_SHA" | node -e '
  const fs = require("fs");
  const line = fs.readFileSync(0, "utf8").trim();
  fs.writeFileSync(process.argv[1], JSON.stringify([JSON.parse(line)]) + "\n");
' "$TEST_TMP/tree-exempt.json"
export LEAK_GUARD_TEST_TREE_EXEMPT="$TEST_TMP/tree-exempt.json"
printf '{"version":1,"entries":[{"path":"src/keep.txt","category":"home_path","reason":"fixture exemption for the scrub test"}]}\n' > "$R/scripts/leak-guard-registry.json"
chmod 640 "$R/evidence/note.txt"
chmod 755 "$R/evidence/exec.txt"
git -C "$R" add -A
git -C "$R" commit -q -m base

BEFORE="$(mktemp "$TEST_TMP/before.XXXXXX")"
git -C "$R" status --porcelain > "$BEFORE"
cp -a "$R/src/pinned.txt" "$TEST_TMP/pinned.before"
cp -a "$R/src/keep.txt" "$TEST_TMP/keep.before"
cp -a "$R/src/secret.txt" "$TEST_TMP/secret.before"
cp -a "$R/src/bin.dat" "$TEST_TMP/bin.before"
cp -a "$R/src/badenc.txt" "$TEST_TMP/badenc.before"
cp -a "$R/src/a.txt" "$TEST_TMP/a.before"
cp -a "$R/src/c.txt" "$TEST_TMP/c.before"
cp -a "$R/src/out.sh" "$TEST_TMP/outsh.before"
cp -a "$R/src/code.js" "$TEST_TMP/code.before"
cp -a "$R/evidence/in.sh" "$TEST_TMP/insh.before"
cp -a "$R/evidence/shebang.txt" "$TEST_TMP/shebang.before"
cp -a "$R/evidence/exec.txt" "$TEST_TMP/exec.before"
readlink "$R/src/link.ln" > "$TEST_TMP/link.before"

run_scrub() { (cd "$R" && node "$SCRUB" "$@" >"$TEST_TMP/scrub.out" 2>"$TEST_TMP/scrub.err"); }

run_scrub --json
assert_eq "$?" "0" "dry-run exits 0"
assert_eq "$(git -C "$R" status --porcelain)" "$(cat "$BEFORE")" "dry-run writes nothing"
COMBINED="$(cat "$TEST_TMP/scrub.out" "$TEST_TMP/scrub.err")"
for planted in "$PERSONAL" "$TMPCL" "$MAIL" "$IP" "$SK" "@$HOSTA" "$HOSTA"; do
  assert_not_contains "$COMBINED" "$planted" "dry-run output has no planted value"
done
node -e '
  const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  const eq = (g, w, m) => { if (g !== w) { process.stderr.write(m + " got " + g + "\n"); process.exit(1); } };
  eq(r.mode, "dry-run", "mode");
  eq(r.rewritable.files, 2, "files");
  eq(r.rewritable.lines, 2, "lines");
  eq(r.rewritable.by_category.home_path.files, 1, "home files");
  eq(r.rewritable.by_category.home_path.lines, 1, "home lines");
  eq(r.rewritable.by_category.email.files, 1, "email files");
  eq(r.rewritable.by_category.email.lines, 1, "email lines");
  eq(r.rewritable.by_category.private_ip.files, 0, "ip files");
  eq(r.rewritable.by_category.private_ip.lines, 0, "ip lines");
  eq(r.rewritable.by_category.host.files, 0, "host files");
  eq(r.rewritable.by_category.host.lines, 0, "host lines");
  eq(r.rewritable.by_category.tmp_claude_path.files, 0, "tmp files");
  eq(r.rewritable.by_category.tmp_claude_path.lines, 0, "tmp lines");
  eq(r.rewritable.by_category.run_user_path.files, 0, "run files");
  eq(r.rewritable.by_bucket.evidence.files, 1, "evidence files");
  eq(r.rewritable.by_bucket.evidence.lines, 1, "evidence lines");
  eq(r.rewritable.by_bucket.archive.files, 1, "archive files");
  eq(r.rewritable.by_bucket.archive.lines, 1, "archive lines");
  eq(r.rewritable.by_bucket.other.files, 0, "other files");
  eq(r.rewritable.by_bucket.other.lines, 0, "other lines");
  eq(r.manual_code.files, 7, "manual code files");
  eq(r.manual_code.lines, 8, "manual code lines");
  eq(r.binary_skipped, 1, "binary");
  eq(r.manual.by_category.secret, 1, "manual secret");
  eq(r.manual.by_category.env_file, 1, "manual env");
  eq(r.manual.by_category.home_path, 2, "manual home");
  const locs = r.manual.locations.map((x) => x.category + " " + x.file + ":" + x.line).sort();
  const want = ["env_file cfg/app.env:0", "secret src/secret.txt:1"];
  if (locs.join("|") !== want.join("|")) { process.stderr.write("locations " + locs.join("|") + "\n"); process.exit(1); }
' "$TEST_TMP/scrub.out"
assert_eq "$?" "0" "dry-run counts match the planted tree"

run_scrub --apply --json
assert_eq "$?" "0" "apply exits 0"
assert_eq "$(stat -c %a "$R/evidence/note.txt")" "640" "apply preserves mode bits"
assert_contains "$(cat "$R/evidence/note.txt")" '$HOME' "evidence/ file was rewritten"
assert_not_contains "$(cat "$R/evidence/note.txt")" "$PERSONAL" "evidence/ planted path is gone"
assert_contains "$(cat "$R/legacy/_archive/old.txt")" '<email>' "archive file was rewritten"
cmp -s "$R/src/a.txt" "$TEST_TMP/a.before"
assert_eq "$?" "0" "text outside records stays byte-identical"
cmp -s "$R/src/c.txt" "$TEST_TMP/c.before"
assert_eq "$?" "0" "tmp path outside records stays byte-identical"
cmp -s "$R/src/out.sh" "$TEST_TMP/outsh.before"
assert_eq "$?" "0" "shell file outside records stays byte-identical"
cmp -s "$R/src/code.js" "$TEST_TMP/code.before"
assert_eq "$?" "0" "js file outside records stays byte-identical"
cmp -s "$R/evidence/in.sh" "$TEST_TMP/insh.before"
assert_eq "$?" "0" "shell file inside evidence stays byte-identical"
cmp -s "$R/evidence/shebang.txt" "$TEST_TMP/shebang.before"
assert_eq "$?" "0" "shebang file inside evidence stays byte-identical"
cmp -s "$R/evidence/exec.txt" "$TEST_TMP/exec.before"
assert_eq "$?" "0" "executable file inside evidence stays byte-identical"
cmp -s "$R/src/keep.txt" "$TEST_TMP/keep.before"
assert_eq "$?" "0" "registry-exempt file untouched"
cmp -s "$R/src/pinned.txt" "$TEST_TMP/pinned.before"
assert_eq "$?" "0" "sha256-pinned tree exempt untouched"
cmp -s "$R/src/secret.txt" "$TEST_TMP/secret.before"
assert_eq "$?" "0" "secret file untouched"
cmp -s "$R/src/bin.dat" "$TEST_TMP/bin.before"
assert_eq "$?" "0" "binary file untouched"
cmp -s "$R/src/badenc.txt" "$TEST_TMP/badenc.before"
assert_eq "$?" "0" "invalid utf-8 file untouched"
assert_eq "$(readlink "$R/src/link.ln")" "$(cat "$TEST_TMP/link.before")" "symlink target untouched"
COMBINED="$(cat "$TEST_TMP/scrub.out" "$TEST_TMP/scrub.err")"
for planted in "$PERSONAL" "$TMPCL" "$MAIL" "$IP" "$SK" "@$HOSTA"; do
  assert_not_contains "$COMBINED" "$planted" "apply output has no planted value"
done
node -e '
  const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  const locs = r.manual.locations.map((x) => x.category + " " + x.file + ":" + x.line).sort();
  const want = ["env_file cfg/app.env:0", "secret src/secret.txt:1"];
  if (locs.join("|") !== want.join("|")) process.exit(1);
' "$TEST_TMP/scrub.out"
assert_eq "$?" "0" "apply json reports secret and env_file as file:line"
run_scrub
assert_contains "$(cat "$TEST_TMP/scrub.out")" "location secret src/secret.txt:1" "secret reported as file:line"
assert_contains "$(cat "$TEST_TMP/scrub.out")" "location env_file cfg/app.env:0" "env_file reported as file:line"

run_scrub --apply --json
assert_eq "$?" "0" "second apply exits 0"
node -e '
  const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  if (r.rewritable.files !== 0 || r.rewritable.lines !== 0) process.exit(1);
' "$TEST_TMP/scrub.out"
assert_eq "$?" "0" "second apply changes 0 files"
run_scrub --json
node -e '
  const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  if (r.mode !== "dry-run" || r.rewritable.lines !== 0) process.exit(1);
' "$TEST_TMP/scrub.out"
assert_eq "$?" "0" "dry-run after apply reports 0 rewritable lines"

# manual leftovers that leak-guard still scans are removed from this commit only
git -C "$R" rm -q src/link.ln src/badenc.txt src/a.txt src/c.txt src/out.sh src/code.js
git -C "$R" add -A
git -C "$R" commit -q -m scrubbed
CATS="home_path,tmp_claude_path,run_user_path,host,private_ip,email"
OUT="$(cd "$R" && node "$GUARD" --tree HEAD --categories "$CATS" --registry "$R/scripts/leak-guard-registry.json" 2>&1)"
assert_eq "$?" "0" "leak-guard --tree HEAD reports no rewritable-category findings"
assert_not_contains "$OUT" "[home_path]" "tree scan names no home_path"
assert_not_contains "$OUT" "[email]" "tree scan names no email"

# missing host list refuses --apply and writes nothing
SAVE_HOSTS="$AUTOPILOT_LEAK_GUARD_HOSTS"
unset AUTOPILOT_LEAK_GUARD_HOSTS
printf 'again %s\n' "$PERSONAL" > "$R/src/again.txt"
cp -a "$R/src/again.txt" "$TEST_TMP/again.before"
git -C "$R" add src/again.txt
run_scrub --apply --json
assert_eq "$?" "2" "missing host list refuses --apply"
cmp -s "$R/src/again.txt" "$TEST_TMP/again.before"
assert_eq "$?" "0" "missing host list wrote nothing"
export AUTOPILOT_LEAK_GUARD_HOSTS="$SAVE_HOSTS"
git -C "$R" rm -q --cached src/again.txt >/dev/null
rm -f "$R/src/again.txt"

# path-name hits on a binary file and a symlink are manual and not rewritten
PATH_REPO="$TEST_TMP/path-repo"
NH="/ho""me/someone"   # assembled so leak-guard passes on this file
mkdir -p "$PATH_REPO/p:$NH" "$PATH_REPO/scripts"
printf 'a\0b\n' > "$PATH_REPO/p:$NH/b.dat"
ln -s ok "$PATH_REPO/p:$NH/l.ln"
printf '{"version":1,"entries":[]}\n' > "$PATH_REPO/scripts/leak-guard-registry.json"
git init -q "$PATH_REPO"
git -C "$PATH_REPO" config core.hooksPath /dev/null
git -C "$PATH_REPO" config commit.gpgsign false
git -C "$PATH_REPO" add -A
git -C "$PATH_REPO" commit -q -m base
cp -a "$PATH_REPO/p:$NH/b.dat" "$TEST_TMP/path-bin.before"
(cd "$PATH_REPO" && node "$SCRUB" --json >"$TEST_TMP/path.out" 2>"$TEST_TMP/path.err")
assert_eq "$?" "0" "path-hit dry-run exits 0"
node -e '
  const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  if (r.binary_skipped !== 1) process.exit(2);
  if (r.manual.by_category.home_path !== 2) process.exit(3);
  if (r.rewritable.files !== 0) process.exit(4);
' "$TEST_TMP/path.out"
assert_eq "$?" "0" "binary and symlink path hits are manual"
COMBINED="$(cat "$TEST_TMP/path.out" "$TEST_TMP/path.err")"
assert_not_contains "$COMBINED" "$NH" "path-hit output has no planted path"
(cd "$PATH_REPO" && node "$SCRUB" --apply --json >"$TEST_TMP/path-apply.out" 2>"$TEST_TMP/path-apply.err")
assert_eq "$?" "0" "path-hit apply exits 0"
cmp -s "$PATH_REPO/p:$NH/b.dat" "$TEST_TMP/path-bin.before"
assert_eq "$?" "0" "binary path-hit file untouched"
assert_eq "$(readlink "$PATH_REPO/p:$NH/l.ln")" "ok" "symlink path-hit target untouched"

# UTF-8 BOM survives --apply byte for byte
BOM_REPO="$TEST_TMP/bom-repo"
mkdir -p "$BOM_REPO/evidence" "$BOM_REPO/scripts"
printf '{"version":1,"entries":[]}\n' > "$BOM_REPO/scripts/leak-guard-registry.json"
git init -q "$BOM_REPO"
git -C "$BOM_REPO" config core.hooksPath /dev/null
git -C "$BOM_REPO" config commit.gpgsign false
{ printf '\357\273\277'; printf 'p %s\n' "$PERSONAL"; } > "$BOM_REPO/evidence/bom.txt"
git -C "$BOM_REPO" add -A
git -C "$BOM_REPO" commit -q -m base
(cd "$BOM_REPO" && node "$SCRUB" --apply --json >/dev/null)
assert_eq "$?" "0" "bom apply exits 0"
node -e '
  const fs = require("fs");
  const b = fs.readFileSync(process.argv[1]);
  if (b[0] !== 0xef || b[1] !== 0xbb || b[2] !== 0xbf) process.exit(2);
  if (b.includes(Buffer.from(process.argv[2]))) process.exit(3);
' "$BOM_REPO/evidence/bom.txt" "$PERSONAL"
assert_eq "$?" "0" "utf-8 bom kept and planted path rewritten"

# exclusive temp create: a symlink at the chosen temp path is not followed
node -e '
  const crypto = require("crypto");
  const fs = require("fs");
  const os = require("os");
  const path = require("path");
  const { writeAtomic } = require(process.argv[1]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scrub-wx-"));
  const dest = path.join(dir, "out.txt");
  const canary = path.join(dir, "canary.txt");
  fs.writeFileSync(dest, "old\n");
  fs.writeFileSync(canary, "SAFE");
  const orig = crypto.randomBytes;
  const fixed = Buffer.alloc(8, 7);
  crypto.randomBytes = () => fixed;
  const tmp = path.join(dir, ".out.txt.scrub-" + process.pid + "-" + fixed.toString("hex") + ".tmp");
  fs.symlinkSync(canary, tmp);
  let code = "";
  try { writeAtomic(dest, "NEW\n", 0o100644); }
  catch (e) { code = e.code || ""; }
  crypto.randomBytes = orig;
  if (code !== "EEXIST") process.exit(2);
  if (fs.readFileSync(canary, "utf8") !== "SAFE") process.exit(3);
  if (fs.readFileSync(dest, "utf8") !== "old\n") process.exit(4);
  if (!fs.lstatSync(tmp).isSymbolicLink()) process.exit(5);
' "$SCRUB"
assert_eq "$?" "0" "wx temp create does not follow an existing symlink"

# --apply must not write through a swapped parent directory, and an unknown shebang is never rewritten
mk_mini() { # mk_mini <dir>
  mkdir -p "$1/evidence/d" "$1/scripts"
  printf '{"version":1,"entries":[]}\n' > "$1/scripts/leak-guard-registry.json"
  git init -q "$1"
  git -C "$1" config core.hooksPath /dev/null
  git -C "$1" config commit.gpgsign false
  printf 'p %s\n' "$PERSONAL" > "$1/evidence/d/p.txt"
  printf 'p %s\n' "$PERSONAL" > "$1/evidence/plain.txt"
  printf '#!/bin/dash\np %s\n' "$PERSONAL" > "$1/evidence/dash.txt"
  printf '#!/usr/bin/env -S bash -e\np %s\n' "$PERSONAL" > "$1/evidence/envs.txt"
  printf '#!/usr/bin/env node\np %s\n' "$PERSONAL" > "$1/evidence/node.txt"
  git -C "$1" add -A
  git -C "$1" commit -q -m base
}
ESC="$TEST_TMP/esc"
mkdir -p "$ESC/outside"
mk_mini "$ESC/repo"
printf 'outside %s\n' "$PERSONAL" > "$ESC/outside/p.txt"
cp -a "$ESC/outside/p.txt" "$ESC/outside.before"
rm -r "$ESC/repo/evidence/d"
ln -s "$ESC/outside" "$ESC/repo/evidence/d"
(cd "$ESC/repo" && node "$SCRUB" --apply --json >"$ESC/out" 2>"$ESC/err")
assert_eq "$?" "0" "apply with a swapped parent symlink exits 0"
cmp -s "$ESC/outside/p.txt" "$ESC/outside.before"
assert_eq "$?" "0" "file behind a symlinked parent directory stays byte-identical"
assert_not_contains "$(cat "$ESC/out" "$ESC/err")" "$ESC/outside" "output names no outside path"
# reverse sample: the same layout without the swap is rewritten, and unknown shebangs are not
mk_mini "$ESC/ok"
(cd "$ESC/ok" && node "$SCRUB" --apply --json >/dev/null 2>&1)
grep -q -F "$PERSONAL" "$ESC/ok/evidence/d/p.txt"
assert_eq "$?" "1" "reverse sample: in-repo nested record is rewritten"
grep -q -F "$PERSONAL" "$ESC/ok/evidence/plain.txt"
assert_eq "$?" "1" "reverse sample: plain record is rewritten"
for f in dash envs node; do
  grep -q -F "$PERSONAL" "$ESC/ok/evidence/$f.txt"
  assert_eq "$?" "0" "shebang file $f.txt is left untouched"
done

# a tracked file whose NAME is evidence/_archive is not inside a record directory
node -e '
  const { bucketOf } = require(process.argv[1]);
  if (bucketOf("evidence") !== "other") process.exit(2);
  if (bucketOf("_archive") !== "other") process.exit(3);
  if (bucketOf("x/evidence") !== "other") process.exit(4);
  if (bucketOf("evidence/a.txt") !== "evidence") process.exit(5);
  if (bucketOf("a/_archive/b/c.txt") !== "archive") process.exit(6);
' "$SCRUB"
assert_eq "$?" "0" "bucketOf reads directory segments only"

# binary document without NUL (PDF magic) and an evidence symlink into Git metadata are never rewritten
GM="$TEST_TMP/gm"
mkdir -p "$GM/evidence" "$GM/scripts"
printf '{"version":1,"entries":[]}\n' > "$GM/scripts/leak-guard-registry.json"
git init -q "$GM"
git -C "$GM" config core.hooksPath /dev/null
git -C "$GM" config commit.gpgsign false
printf '%%PDF-1.4 ran %s\n' "$PERSONAL" > "$GM/evidence/doc.pdf"
mkdir -p "$GM/.git/logs" "$GM/evidence/lg"
printf 'ref %s\n' "$MAIL" > "$GM/.git/logs/x.txt"
printf 'tracked\n' > "$GM/evidence/lg/x.txt"
printf 'P6\n1 1\n255\n%s\n' "$PERSONAL" > "$GM/evidence/pix.ppm"
printf 'export X=%s\n' "$PERSONAL" > "$GM/evidence/.bashrc"
printf 'export X=%s\n' "$PERSONAL" > "$GM/evidence/setup.rc"
printf 'P6\r\n1 1\r\n255\r\n%s\n' "$PERSONAL" > "$GM/evidence/crlf.txt"
printf '%%PDF-1.4 ran %s\n' "$PERSONAL" > "$GM/evidence/disguised.txt"
printf '!<arch>\n%s\n' "$PERSONAL" > "$GM/evidence/lib.txt"
git -C "$GM" add -A
git -C "$GM" commit -q -m base
rm -rf "$GM/evidence/lg"
ln -s ../.git/logs "$GM/evidence/lg"
cp -a "$GM/evidence/doc.pdf" "$TEST_TMP/doc.before"
cp -a "$GM/.git/logs/x.txt" "$TEST_TMP/head.before"
cp -a "$GM/evidence/pix.ppm" "$TEST_TMP/pix.before"
cp -a "$GM/evidence/.bashrc" "$TEST_TMP/rc.before"
cp -a "$GM/evidence/setup.rc" "$TEST_TMP/setuprc.before"
cp -a "$GM/evidence/crlf.txt" "$TEST_TMP/crlf.before"
cp -a "$GM/evidence/disguised.txt" "$TEST_TMP/dis.before"
cp -a "$GM/evidence/lib.txt" "$TEST_TMP/ar.before"
(cd "$GM" && node "$SCRUB" --apply --json >/dev/null 2>&1)
assert_eq "$?" "0" "magic/git-metadata apply exits 0"
cmp -s "$GM/evidence/doc.pdf" "$TEST_TMP/doc.before"
assert_eq "$?" "0" "PDF-magic file untouched"
cmp -s "$GM/.git/logs/x.txt" "$TEST_TMP/head.before"
assert_eq "$?" "0" "Git metadata behind an evidence symlink untouched"
cmp -s "$GM/evidence/pix.ppm" "$TEST_TMP/pix.before"
assert_eq "$?" "0" "extension outside the plain-text list untouched"
cmp -s "$GM/evidence/.bashrc" "$TEST_TMP/rc.before"
assert_eq "$?" "0" "shell dotfile untouched"
cmp -s "$GM/evidence/setup.rc" "$TEST_TMP/setuprc.before"
assert_eq "$?" "0" "rc file untouched"
cmp -s "$GM/evidence/crlf.txt" "$TEST_TMP/crlf.before"
assert_eq "$?" "0" "PPM header with CRLF untouched"
cmp -s "$GM/evidence/disguised.txt" "$TEST_TMP/dis.before"
assert_eq "$?" "0" "PDF signature under a text name untouched"
cmp -s "$GM/evidence/lib.txt" "$TEST_TMP/ar.before"
assert_eq "$?" "0" "ar archive without NUL under a text name untouched"

# the default registry is not read through a parent directory that leaves the repository
RG="$TEST_TMP/rg"
mkdir -p "$RG/repo/evidence" "$TEST_TMP/rg-out"
printf '{"version":1,"entries":[]}\n' > "$TEST_TMP/rg-out/leak-guard-registry.json"
git init -q "$RG/repo"
git -C "$RG/repo" config core.hooksPath /dev/null
git -C "$RG/repo" config commit.gpgsign false
printf 'p %s\n' "$PERSONAL" > "$RG/repo/evidence/p.txt"
ln -s "$TEST_TMP/rg-out" "$RG/repo/scripts"
git -C "$RG/repo" add -A
git -C "$RG/repo" commit -q -m base
cp -a "$RG/repo/evidence/p.txt" "$TEST_TMP/rg.before"
(cd "$RG/repo" && node "$SCRUB" --apply --json >/dev/null 2>&1)
assert_eq "$?" "2" "default registry behind a symlinked parent is refused"
cmp -s "$RG/repo/evidence/p.txt" "$TEST_TMP/rg.before"
assert_eq "$?" "0" "refused registry run wrote nothing"

# a Git directory kept elsewhere inside the work tree is metadata too
GS="$TEST_TMP/gs"
mkdir -p "$GS/evidence/lg" "$GS/scripts"
printf '{"version":1,"entries":[]}\n' > "$GS/scripts/leak-guard-registry.json"
git init -q --separate-git-dir "$GS/gitdata" "$GS"
git -C "$GS" config core.hooksPath /dev/null
git -C "$GS" config commit.gpgsign false
printf 'tracked\n' > "$GS/evidence/lg/x.txt"
git -C "$GS" add evidence scripts
git -C "$GS" commit -q -m base
mkdir -p "$GS/gitdata/logs"
printf 'ref %s\n' "$MAIL" > "$GS/gitdata/logs/x.txt"
rm -rf "$GS/evidence/lg"
ln -s ../gitdata/logs "$GS/evidence/lg"
cp -a "$GS/gitdata/logs/x.txt" "$TEST_TMP/gs.before"
(cd "$GS" && node "$SCRUB" --apply --json >/dev/null 2>&1)
assert_eq "$?" "0" "separate git dir apply exits 0"
cmp -s "$GS/gitdata/logs/x.txt" "$TEST_TMP/gs.before"
assert_eq "$?" "0" "separate Git directory behind an evidence symlink untouched"

# negative control: with REPLACE_ON forced off, a planted path survives --apply
scrub_verdict() { # scrub_verdict <script>  -> GREEN or RED
  local script="$1" mini="$TEST_TMP/mini-$$-$RANDOM"
  mkdir -p "$mini/repo/evidence" "$mini/repo/scripts"
  printf '{"version":1,"entries":[]}\n' > "$mini/repo/scripts/leak-guard-registry.json"
  git init -q "$mini/repo"
  git -C "$mini/repo" config core.hooksPath /dev/null
  git -C "$mini/repo" config commit.gpgsign false
  printf 'p %s\n' "$PERSONAL" > "$mini/repo/evidence/p.txt"
  git -C "$mini/repo" add -A
  git -C "$mini/repo" commit -q -m base
  (cd "$mini/repo" && node "$script" --apply --json >/dev/null 2>&1) || true
  if grep -q -F "$PERSONAL" "$mini/repo/evidence/p.txt"; then printf 'RED'; else printf 'GREEN'; fi
}
assert_eq "$(scrub_verdict "$SCRUB")" "GREEN" "negative control twin: real script rewrites"
MUT="$TEST_TMP/mut"
mkdir -p "$MUT/scripts/lib" "$MUT/hooks/_shared"
sed_mutant "$SCRUB" "$MUT/scripts/scrub-tracked.js" 's/const REPLACE_ON = true/const REPLACE_ON = false/'
cp "$REPO_ROOT/scripts/leak-guard.js" "$MUT/scripts/leak-guard.js"
cp "$REPO_ROOT/scripts/lib/personal-data-patterns.js" "$MUT/scripts/lib/personal-data-patterns.js"
cp "$REPO_ROOT/hooks/_shared/secret-patterns.js" "$MUT/hooks/_shared/secret-patterns.js"
assert_eq "$(scrub_verdict "$MUT/scripts/scrub-tracked.js")" "RED" "negative control: replace gate off stays RED"

finalize_test
