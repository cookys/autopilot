#!/usr/bin/env bash
# Unit tests for the main-checkout boundary detail machinery (fleet 01MAHB8KFG7CNMDAQT0RBX3Q1Z):
#   - parts-mode detail dump (MAIN_CHECKOUT_FP_DETAIL_PREFIX): walk full text, config keys with
#     value hashes (never the value), hooks listing; an unset prefix stays byte-identical;
#   - main_checkout_describe_changes / main_checkout_describe_delta: names the moved paths, caps
#     the list (5 + a count), sanitises control characters, falls back to the old wording when
#     the detail files are missing;
#   - main_checkout_worker_ro_proof: static shape conditions and, where bwrap runs, the live probe;
#   - main_checkout_ro_warning_eligible: only working-tree-content deltas are warning-eligible,
#     and only when head/sym/cfg/hooks and every ref line are identical.
# Every negative control is a sed mutant of this repo's lib, shown red before the green case.
. "$(dirname "$0")/lib.sh"

LIBSRC="$REPO_ROOT/scripts/lib/main-checkout-boundary.sh"
D="$TEST_TMP/bdetail"; mkdir -p "$D"
eq() { assert_eq "$2" "$1" "$3"; } # eq <expected> <actual> <msg>

# --- sandbox repo: a small main checkout with a tracked file and a config
R="$D/repo"; mkdir -p "$R"
git -C "$R" init -q -b develop
git -C "$R" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
echo base > "$R/README.md"; git -C "$R" add README.md
git -C "$R" -c user.email=t@t -c user.name=t commit -q -m readme
git -C "$R" config detail.probe value-before

# fp_measure <prefix|empty> [lib] — one parts measurement over $R (own branch never exists here,
# so the round-scope ref filter is stable across the pair).
fp_measure() {
  local pfx="$1" lib="${2:-$LIBSRC}"
  (
    cd "$R" || exit 1
    MAIN_CHECKOUT="$R"
    BRANCH="hetero/unit/x"
    MAIN_CHECKOUT_FP_REF_SCOPE=round
    MAIN_CHECKOUT_FP_MODE=parts
    MAIN_CHECKOUT_FP_DETAIL_PREFIX="$pfx"
    # shellcheck disable=SC1090
    . "$lib"
    main_checkout_fingerprint
  )
}

# describe_changes <limit> <prefix-b> <prefix-a> [lib]
describe_changes() {
  local limit="$1" pb="$2" pa="$3" lib="${4:-$LIBSRC}"
  (
    MAIN_CHECKOUT="$R"
    # shellcheck disable=SC1090
    . "$lib"
    main_checkout_describe_changes "$pb" "$pa" "$limit"
  )
}

# --- 5: no prefix ⇒ parts output byte-identical to the same measurement with the prefix set
# (the detail dump adds files, never stdout bytes — the no-prefix run IS the pre-change behaviour).
OUT_NOB="$(fp_measure "")"
OUT_B="$(fp_measure "$D/pfx")"
assert_eq "$OUT_NOB" "$OUT_B" "no-prefix: parts output is byte-identical with and without the detail prefix"
assert_file_exists "$D/pfx.walk" "prefix set: the walk detail file is written"
assert_file_exists "$D/pfx.cfgkeys" "prefix set: the cfgkeys detail file is written"
assert_file_exists "$D/pfx.hooks" "prefix set: the hooks detail file is written"
assert_contains "$(cat "$D/pfx.walk")" "README.md" "prefix set: the walk file carries relative paths"
assert_contains "$(cat "$D/pfx.cfgkeys")" "detail.probe" "prefix set: cfgkeys carries the key name"
assert_not_contains "$(cat "$D/pfx.cfgkeys")" "value-before" "prefix set: cfgkeys never carries the value"

# --- 1: seven new files between the two measurements → exactly 5 paths listed plus 另 2 項;
# a marker in the file CONTENTS never appears in the message (names only, never contents).
B1="$D/b1"; A1="$D/a1"
OUT_B="$(fp_measure "$B1")"
MARKER="marker-content-should-never-appear-in-any-message"
for i in 1 2 3 4 5 6 7; do printf '%s\n' "$MARKER" > "$R/c$i.md"; done
OUT_A="$(fp_measure "$A1")"
OUT="$(describe_changes 5 "$B1" "$A1")"
assert_contains "$OUT" "新增 7" "seven: all seven files are counted"
assert_contains "$OUT" "另 2 項未列" "seven: the message caps the list and counts the remainder"
LISTED="$(printf '%s' "$OUT" | grep -o 'c[0-9]\.md' | sort -u | wc -l | tr -d ' ')"
assert_eq "$LISTED" "5" "seven: exactly 5 paths are listed"
case "$OUT" in
  *"$MARKER"*) fail "seven: the message never carries file contents" ;;
  *) eq 0 0 "seven: the message never carries file contents" ;;
esac
assert_contains "$OUT" "c1.md" "seven: the listed names are the moved relative paths"
rm -f "$R"/c[1-7].md

# --- 2: a directory whose only change is its mtime is counted, never listed as a file
mkdir -p "$R/adir"; echo x > "$R/adir/x"; git -C "$R" add -A
git -C "$R" -c user.email=t@t -c user.name=t commit -q -m adir
B2="$D/b2"; A2="$D/a2"
fp_measure "$B2" >/dev/null
sleep 1.1
touch "$R/adir"
fp_measure "$A2" >/dev/null
OUT="$(describe_changes 5 "$B2" "$A2")"
assert_contains "$OUT" "目錄只改了時間" "dir-mtime: counted as a directory time change"
assert_contains "$OUT" "共 1 項" "dir-mtime: it is the only delta"
assert_not_contains "$OUT" "（adir" "dir-mtime: the directory is not listed as a file"
assert_not_contains "$OUT" ", adir" "dir-mtime: the directory is not in a path list"

# --- 3: a filename with a newline is sanitised: single-line message, control chars become ?
B3="$D/b3"; A3="$D/a3"
fp_measure "$B3" >/dev/null
printf 'x' > "$R/line1"$'\a'"line2"   # bell: a control char the walk line can carry intact
printf 'y' > "$R/br"$'\n'"ken"        # a literal newline splits at the walk layer; still one message line
fp_measure "$A3" >/dev/null
OUT="$(describe_changes 5 "$B3" "$A3")"
LINES="$(printf '%s\n' "$OUT" | wc -l | tr -d ' ')"
assert_eq "$LINES" "1" "sanitise: the message is one line"
assert_contains "$OUT" "line1?line2" "sanitise: the control char in the name became ?"
rm -f "$R/line1"$'\a'"line2" "$R/br"$'\n'"ken"

# --- 4: a changed config value shows the KEY, never the value. The value is built at runtime
# from parts (no complete account-bearing URL literal may exist in this source — the outbound
# secret scan blocks one) and must never reach the message.
SECRET_USER="acct-$RANDOM"; SECRET_PASS="tok-$RANDOM"; SECRET_HOST="host$RANDOM.example"
SECRET_AT="@"
SECRET_URL="http://${SECRET_USER}:${SECRET_PASS}${SECRET_AT}${SECRET_HOST}/git.git"
B4="$D/b4"; A4="$D/a4"
fp_measure "$B4" >/dev/null
git -C "$R" config remote.detailprobe.url "$SECRET_URL"
fp_measure "$A4" >/dev/null
OUT="$(describe_changes 5 "$B4" "$A4")"
assert_contains "$OUT" "remote.detailprobe.url" "cfg: the changed key is named"
case "$OUT" in
  *"$SECRET_URL"*|*tok-$RANDOM*) fail "cfg: the value never appears" ;;
  *) eq 0 0 "cfg: the value never appears" ;;
esac
git -C "$R" config --unset remote.detailprobe.url

# --- 4b (negative control): two coupled mutations — the cfgkeys writer stores the raw value
# (instead of the hash) and the name emitter prints field 2 (instead of the name) — make the
# value reach the message, so the green case's value-absence assertion is proven meaningful.
sed_mutant "$LIBSRC" "$D/mut-step1.sh" 's/${_fp_h:-unhashable}/$_fp_v/'
sed_mutant "$D/mut-step1.sh" "$D/mut-value.sh" 's/print "added\\t" n/print "added\\t" $2/'
# re-measure the pair with the mutant: the real lib's detail files carry only the hash
fp_measure "$B4" "$D/mut-value.sh" >/dev/null
git -C "$R" config remote.detailprobe.url "$SECRET_URL"
fp_measure "$A4" "$D/mut-value.sh" >/dev/null
OUT="$(describe_changes 5 "$B4" "$A4" "$D/mut-value.sh")"
case "$OUT" in
  *"$SECRET_URL"*) eq 0 0 "neg control (value): with the value-printing mutant the value DOES leak into the message" ;;
  *) fail "neg control (value): expected the mutant to leak the value into the message: $OUT" ;;
esac

# --- 4c: a key that IS a credentialed URL (url.<url>.insteadOf — base64 passwords end in `=`):
# the mask must run BEFORE the key is cut at the first `=`, or the cut leaves no `@` for the
# mask to match and the account reaches the key column. The fake password is deliberately not
# key-shaped; the key is assembled at runtime (no complete account-bearing URL literal may
# exist in this source — the outbound secret scan blocks one).
B4C="$D/b4c"; A4C="$D/a4c"
IKEY_USER="fakeuser"; IKEY_PASS="fakefake=="; IKEY_HOST="host$RANDOM.example"; IKEY_AT="@"
IKEY_KEY="url.ssh://${IKEY_USER}:${IKEY_PASS}${IKEY_AT}${IKEY_HOST}/git.insteadOf"
fp_measure "$B4C" >/dev/null
git -C "$R" config "$IKEY_KEY" /srv/git
fp_measure "$A4C" >/dev/null
OUT="$(describe_changes 5 "$B4C" "$A4C")"
assert_contains "$OUT" "$IKEY_HOST" "insteadOf: the host is named"
assert_contains "$OUT" ".insteadof" "insteadOf: the key name is named"
assert_not_contains "$OUT" "fakefake" "insteadOf: the fake account never reaches the message"
# negative control: restore the old cut-then-mask order and the fake password DOES leak.
sed_mutant "$LIBSRC" "$D/mut-order.sh" 's|gsub(\(.*\), key); sub(\(.*\), key)|sub(\2, key); gsub(\1, key)|'
# re-measure the pair with the mutant: the real lib's detail files are already masked
git -C "$R" config --unset "$IKEY_KEY"
fp_measure "$B4C" "$D/mut-order.sh" >/dev/null
git -C "$R" config "$IKEY_KEY" /srv/git
fp_measure "$A4C" "$D/mut-order.sh" >/dev/null
OUT="$(describe_changes 5 "$B4C" "$A4C" "$D/mut-order.sh")"
case "$OUT" in
  *fakefake*) eq 0 0 "neg control (mask-order): with cut-before-mask restored the fake password DOES leak" ;;
  *) fail "neg control (mask-order): expected the reverted order to leak the fake password: $OUT" ;;
esac
git -C "$R" config --unset "$IKEY_KEY"

# --- 6: missing/unreadable detail files ⇒ the old wording; rc and verdict unchanged
(
  MAIN_CHECKOUT="$R"
  # shellcheck disable=SC1090
  . "$LIBSRC"
  BP='P head 000
P walk 111
D 000'
  AP='P head 000
P walk 222
D 111'
  out="$(main_checkout_describe_delta "$BP" "$AP" "$D/missing-prefix-b" "$D/missing-prefix-a")" || { echo "FAIL [fallback] describe_delta failed" >&2; exit 1; }
  [ "$out" = "component walk changed" ] || { echo "FAIL [fallback] expected the old wording, got: $out" >&2; exit 1; }
) && eq 0 0 "fallback: missing detail files keep the old wording and the rc" || fail "fallback: describe_delta changed under missing detail files"

# --- 1neg (negative control): strip the name-listing logic (describe_changes returns nothing)
# and the same seven-file delta falls back to the bare component text — the capped-list case
# above would be red against this mutant.
sed_mutant "$LIBSRC" "$D/mut-nolist.sh" 's/^main_checkout_describe_changes() {/main_checkout_describe_changes() { return 0;/'
OUT="$(describe_changes 5 "$B1" "$A1" "$D/mut-nolist.sh")"
case "$OUT" in
  "") eq 0 0 "neg control (no-list): the mutant emits no names at all" ;;
  *) fail "neg control (no-list): the mutant should emit no names: $OUT" ;;
esac

# --- 8: a filename longer than 120 chars is truncated in the message (_fp_detail_clean_path)
B8="$D/b8"; A8="$D/a8"
LONG_BASE="$(printf 'l%.0s' $(seq 1 130))"
fp_measure "$B8" >/dev/null
printf 'x' > "$R/$LONG_BASE.md"
fp_measure "$A8" >/dev/null
OUT="$(describe_changes 5 "$B8" "$A8")"
assert_contains "$OUT" "新增 1" "long-name: the long file is counted"
assert_contains "$OUT" "${LONG_BASE:0:117}" "long-name: the listed name is the truncated path"
case "$OUT" in
  *"$LONG_BASE.md"*) fail "long-name: the full 134-char name must be truncated to 120: $OUT" ;;
  *) eq 0 0 "long-name: the full name does not appear" ;;
esac
rm -f "$R/$LONG_BASE.md"

# --- 9: changing ONE config key names exactly that key; untouched keys stay unnamed
git -C "$R" config oneprobe.other keep-me-1
git -C "$R" config oneprobe.keep keep-me-2
B9="$D/b9"; A9="$D/a9"
fp_measure "$B9" >/dev/null
git -C "$R" config oneprobe.target changed-now
fp_measure "$A9" >/dev/null
OUT="$(describe_changes 5 "$B9" "$A9")"
assert_contains "$OUT" "變動 1 個設定鍵" "one-key: exactly one key changed"
assert_contains "$OUT" "oneprobe.target" "one-key: the changed key is named"
case "$OUT" in
  *oneprobe.other*|*oneprobe.keep*) fail "one-key: untouched keys are not listed: $OUT" ;;
  *) eq 0 0 "one-key: untouched keys stay unnamed" ;;
esac

# --- 10: the same key exists at global AND local scope; changing one entry still names the
# key once, and the multi-entry value line (scope column) is not mistaken for a continuation
mkdir -p "$D/home"
export GIT_CONFIG_GLOBAL="$D/home/.gitconfig"
git -C "$R" config --global dual.probe global-value
B10="$D/b10"; A10="$D/a10"
fp_measure "$B10" >/dev/null
git -C "$R" config dual.probe local-value-changed
fp_measure "$A10" >/dev/null
OUT="$(describe_changes 5 "$B10" "$A10")"
assert_contains "$OUT" "變動 1 個設定鍵" "dual-scope: one key changed"
assert_contains "$OUT" "dual.probe" "dual-scope: the key is named"
git -C "$R" config --global --unset dual.probe
git -C "$R" config --unset dual.probe
unset GIT_CONFIG_GLOBAL
rm -rf "$D/home"

# --- 11: deleting ONE value of a multi-valued key counts one changed key
git -C "$R" config --add multi.probe v1
git -C "$R" config --add multi.probe v2
B11="$D/b11"; A11="$D/a11"
fp_measure "$B11" >/dev/null
git -C "$R" config --unset multi.probe '^v1$'
fp_measure "$A11" >/dev/null
OUT="$(describe_changes 5 "$B11" "$A11")"
assert_contains "$OUT" "變動 1 個設定鍵" "multi-value: deleting one of two values counts 1"
assert_contains "$OUT" "multi.probe" "multi-value: the key is named"
git -C "$R" config --unset multi.probe

# --- warning eligibility: config and hooks must be identical; head, sym and every ref line MAY
# differ (fleet 01MAWK09CCK6Q6D5X9TJ4MPBHS: the ro-proof's protected set covers the git dirs, so a
# worker behind it cannot write a ref either — someone else advancing the mainline is not a discard).
eligible() { # <parts-b> <parts-a> [lib] → rc of main_checkout_ro_warning_eligible
  local b="$1" a="$2" lib="${3:-$LIBSRC}"
  (
    MAIN_CHECKOUT="$R"
    # shellcheck disable=SC1090
    . "$lib"
    main_checkout_ro_warning_eligible "$b" "$a"
  )
}
BP='P head 000
P sym refs/heads/develop
P cfg c
P hooks h
P walk w1
P dirty d
P idx i
R refs/heads/develop=abc=
D x'
AP_OK='P head 000
P sym refs/heads/develop
P cfg c
P hooks h
P walk w2
P dirty d
P idx i
R refs/heads/develop=abc=
D y'
AP_TAG='P head 000
P sym refs/heads/develop
P cfg c
P hooks h
P walk w1
P dirty d
P idx i
R refs/tags/v9=abc=
R refs/heads/develop=abc=
D y'
AP_CFG='P head 000
P sym refs/heads/develop
P cfg c2
P hooks h
P walk w1
P dirty d
P idx i
R refs/heads/develop=abc=
D y'
# HEAD moved under the round (another seat committed on the checkout's branch).
AP_HEAD='P head 999
P sym refs/heads/develop
P cfg c
P hooks h
P walk w1
P dirty d
P idx i
R refs/heads/develop=abc=
D y'
# The checkout switched branch (sym is the symbolic ref, not a ref line).
AP_SYM='P head 000
P sym refs/heads/other
P cfg c
P hooks h
P walk w1
P dirty d
P idx i
R refs/heads/develop=abc=
D y'
AP_HOOKS='P head 000
P sym refs/heads/develop
P cfg c
P hooks h2
P walk w1
P dirty d
P idx i
R refs/heads/develop=abc=
D y'
eligible "$BP" "$AP_OK"; assert_eq "$?" "0" "eligible: a walk/dirty-only delta is warning-eligible"
eligible "$BP" "$AP_TAG"; assert_eq "$?" "0" "eligible: a ref delta (a tag added here) IS warning-eligible — the worker cannot write refs behind the ro-proof"
eligible "$BP" "$AP_HEAD"; assert_eq "$?" "0" "eligible: a HEAD delta is warning-eligible (same reason)"
eligible "$BP" "$AP_SYM"; assert_eq "$?" "0" "eligible: a symbolic-ref delta is warning-eligible (same reason)"
eligible "$BP" "$AP_CFG"; assert_eq "$?" "1" "eligible: a cfg delta is never warning-eligible"
eligible "$BP" "$AP_HOOKS"; assert_eq "$?" "1" "eligible: a hooks delta is never warning-eligible"
# Negative control: restore the OLD strict body and the deltas above must flip to 1. Without this
# the green cases would also pass on a lib that never consults the parts at all. Two halves are
# needed — AP_HEAD/AP_SYM differ in the head/sym parts, AP_TAG differs only in an R line — and
# lib.sh allows exactly one sed command per call, so they are chained (same shape as mut-step1).
MUT_ELIG_REFS="$(cat <<'SED'
s@  # component (head, sym, refs or working-tree content) actually moved.@  [ "$(sed -n 's/^R //p' <<<"$b")" = "$(sed -n 's/^R //p' <<<"$a")" ] || return 1@
SED
)"
sed_mutant "$LIBSRC" "$D/mut-elig-headsym.sh" 's|for n in cfg hooks; do|for n in head sym cfg hooks; do|'
sed_mutant "$D/mut-elig-headsym.sh" "$D/mut-elig-strict.sh" "$MUT_ELIG_REFS"
eligible "$BP" "$AP_TAG" "$D/mut-elig-strict.sh"; assert_eq "$?" "1" "neg control (elig-strict): with the R-line comparison restored a ref delta is ineligible"
eligible "$BP" "$AP_HEAD" "$D/mut-elig-strict.sh"; assert_eq "$?" "1" "neg control (elig-strict): with head compared again a HEAD delta is ineligible"
eligible "$BP" "$AP_SYM" "$D/mut-elig-strict.sh"; assert_eq "$?" "1" "neg control (elig-strict): with sym compared again a symbolic-ref delta is ineligible"
eligible "$BP" "$AP_OK" "$D/mut-elig-strict.sh"; assert_eq "$?" "0" "neg control (elig-strict): the content-only delta stays eligible under the mutant"

# --- 7: proof shape conditions (unit: hand-built prefixes; no worker). Static conditions hold
# without bwrap; cases that need the live probe run only where bwrap works.
proof_rc() { # <wt> <argv...> → rc of main_checkout_worker_ro_proof over the argv
  local wt="$1"; shift
  (
    MAIN_CHECKOUT="$R"
    # shellcheck disable=SC1090
    . "$LIBSRC"
    PFX=("$@")
    main_checkout_worker_ro_proof PFX "$wt" >/dev/null 2>&1
  )
}
WTDIR="$D/wt"; mkdir -p "$WTDIR"
RO_ROOT=(bwrap --die-with-parent --unshare-pid --ro-bind / / --dev /dev --proc /proc --tmpfs /dev/shm --tmpfs /run/user)
proof_rc "$WTDIR" bwrap --die-with-parent --unshare-pid --bind / / --dev-bind /dev /dev --proc /proc -- >/dev/null 2>&1
assert_eq "$?" "1" "proof: a writable root bind (--bind / /: cnative and non-codex deny shapes) never proves"
proof_rc "$WTDIR" "${RO_ROOT[@]}" --overlay /tmp/x=/tmp/x -- >/dev/null 2>&1
assert_eq "$?" "1" "proof: an overlay mount never proves"
proof_rc "$WTDIR" bwrap --die-with-parent --proc /proc -- >/dev/null 2>&1
assert_eq "$?" "1" "proof: a prefix without a read-only root never proves"
for tgt in "$R" "$D" "$R/.git/refs" "$R/.git/config"; do
  proof_rc "$WTDIR" "${RO_ROOT[@]}" --bind "$tgt" "$tgt" -- >/dev/null 2>&1
  assert_eq "$?" "1" "proof: a writable bind onto $tgt never proves"
done
# a non-bwrap first element never proves
proof_rc "$WTDIR" notbwrap --ro-bind / / -- >/dev/null 2>&1
assert_eq "$?" "1" "proof: a prefix that does not start with bwrap never proves"

# the codex default worktree lives under <main>/.claude/worktrees: a writable bind strictly
# below that subtree is exempt (the fingerprint prunes it), but every shape that reaches past
# it — .claude itself, the worktrees root, a .. path, a symlink back to <main> — still voids.
CLAUDE_WT="$R/.claude/worktrees/codex-wt"
for tgt in "$R/.claude" "$R/.claude/worktrees" "$R/.claude/worktrees/../escape"; do
  proof_rc "$WTDIR" "${RO_ROOT[@]}" --bind "$tgt" "$tgt" -- >/dev/null 2>&1
  assert_eq "$?" "1" "proof: a writable bind onto $tgt never proves"
done
mkdir -p "$R/.claude/worktrees/linked"
ln -sfn "$R" "$R/.claude/worktrees/linked/back"
proof_rc "$WTDIR" "${RO_ROOT[@]}" --bind "$R/.claude/worktrees/linked/back" "$R/.claude/worktrees/linked/back" -- >/dev/null 2>&1
assert_eq "$?" "1" "proof: a writable bind through a symlink back to the main checkout never proves"

if command -v bwrap >/dev/null 2>&1 && bwrap --ro-bind / / --dev /dev --proc /proc true >/dev/null 2>&1; then
  UNREL="$D/unrelated"; mkdir -p "$UNREL/1" "$UNREL/2" "$UNREL/3"
  proof_rc "$WTDIR" "${RO_ROOT[@]}" --bind "$UNREL/1" "$UNREL/1" --bind "$UNREL/2" "$UNREL/2" --bind "$UNREL/3" "$UNREL/3" --bind "$WTDIR" "$WTDIR" -- >/dev/null 2>&1
  assert_eq "$?" "0" "proof: read-only root, unrelated writables and the worktree prove (static + live probe)"
  proof_rc "$WTDIR" "${RO_ROOT[@]}" -- >/dev/null 2>&1
  assert_eq "$?" "1" "proof: the probe's positive control refuses a prefix where even the worktree is not writable"
  # the codex default worktree location itself: the worktree under <main>/.claude/worktrees
  # with its writable bind there still proves, so a mid-round main-checkout change by another
  # seat stays a warning (and the four shapes above stay rejections).
  mkdir -p "$CLAUDE_WT"
  proof_rc "$CLAUDE_WT" "${RO_ROOT[@]}" --bind "$CLAUDE_WT" "$CLAUDE_WT" -- >/dev/null 2>&1
  assert_eq "$?" "0" "proof: a worktree under <main>/.claude/worktrees with a writable bind there proves (static + live probe)"
else
  echo "SKIP: bwrap not usable on this host; the live-probe proof cases cannot run here"
fi

# --- 12: static coverage — every _fp_detail_* function the boundary lib defines must be in
# dispatch-hetero.sh's detached `declare -f` list (the block whose first line starts with
# `declare -f` and names agy_print_timeout, ending at the `2>/dev/null || true` that closes
# it). A missing name reaches the detached child as `command not found` — exactly the failure
# this suite guards. The anchor only requires the line to be a `declare -f` line (leading
# indentation allowed) that carries agy_print_timeout, so names added ahead of it in the
# list do not break the match. The block ends at the FIRST continuation line carrying the
# `2>/dev/null || true` terminator, and only the continuation lines of that block are scanned.
DISPATCH_SH="$REPO_ROOT/scripts/dispatch-hetero.sh"
DETACH_FBLOCK="$(awk '
  /^[ \t]*declare -f / && /agy_print_timeout/ { in_block=1 }
  in_block { print; if ($0 ~ /2>\/dev\/null \|\| true$/) exit }
' "$DISPATCH_SH")"
assert_neq "" "$DETACH_FBLOCK" "declare-f: the detached declare -f block is found"
# every identifier the block names (declare -f itself is not a function name)
DETACH_FNAMES="$(printf '%s\n' "$DETACH_FBLOCK" | grep -oE '\b[A-Za-z_][A-Za-z0-9_]*\b' | grep -vx declare | sort -u)"
for fn in $(grep -oE '^_fp_detail_[A-Za-z0-9_]*\(\)' "$LIBSRC" | sed 's/()$//'); do
  if printf '%s\n' "$DETACH_FNAMES" | grep -qx "$fn"; then
    eq 0 0 "declare-f: $fn is serialized into the detached child"
  else
    fail "declare-f: $fn is defined in the boundary lib but missing from dispatch-hetero.sh's declare -f list"
  fi
done
# --- 12neg (negative control): drop _fp_detail_clean_path from the block in a mutant of the
# dispatch script and the same extraction must then miss it.
sed_mutant "$DISPATCH_SH" "$D/dispatch-no-clean-path.sh" 's/_fp_detail_clean_path //'
MUT_FBLOCK="$(awk '
  /^[ \t]*declare -f / && /agy_print_timeout/ { in_block=1 }
  in_block { print; if ($0 ~ /2>\/dev\/null \|\| true$/) exit }
' "$D/dispatch-no-clean-path.sh")"
if printf '%s\n' "$MUT_FBLOCK" | grep -q '_fp_detail_clean_path'; then
  fail "neg control (declare-f): the mutant still carries _fp_detail_clean_path"
else
  eq 0 0 "neg control (declare-f): the mutant drops _fp_detail_clean_path from the declare -f list"
fi
# --- 12neg2 (anchor negative control): drop agy_print_timeout itself from the list and the
# same anchor must no longer match — the anchor is load-bearing, not "any declare -f line".
sed_mutant "$DISPATCH_SH" "$D/dispatch-no-anchor.sh" 's/ agy_print_timeout / /'
ANCHOR_FBLOCK="$(awk '
  /^[ \t]*declare -f / && /agy_print_timeout/ { in_block=1 }
  in_block { print; if ($0 ~ /2>\/dev\/null \|\| true$/) exit }
' "$D/dispatch-no-anchor.sh")"
assert_eq "" "$ANCHOR_FBLOCK" "neg control (anchor): without agy_print_timeout the declare -f block is not found"

# --- 13: detached round, sandbox off: a mid-round main-checkout edit by another seat must
# surface as boundary_rejected with the mutated path named in the relayed result JSON.
# The detached child's stderr is /dev/null, so a missing _fp_detail_clean_lines in the
# declare -f list is only observable as the delta falling back to the bare
# "component walk changed" wording — the filename vanishes from `error`.
pin_fake_build_host
install_cli_sentinels
export HOME="$TEST_TMP/home"; mkdir -p "$HOME"
export CLAUDE_CONFIG_DIR="$TEST_TMP/claude-config"; mkdir -p "$CLAUDE_CONFIG_DIR"
export AUTOPILOT_LIVE_DIR="$(mktemp -d -p /dev/shm autopilot-test-dbnd-XXXXXX)"
# lib.sh already sets an EXIT trap (cleanup_test_tmp) and, when AUTOPILOT_LIVE_DIR is
# unset, a suite-owned /dev/shm dir; chain the reaping onto it instead of replacing it.
# Installed only after AUTOPILOT_LIVE_DIR points at this run's own fresh dir above: an
# interrupt before that export must not rm -rf a directory inherited from the caller.
trap 'rm -rf "$AUTOPILOT_LIVE_DIR"; cleanup_test_tmp' EXIT
export AUTOPILOT_TEST_CN_GATE_OFF=1
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"; mkdir -p "$AUTOPILOT_SESSION_MODE_DIR"
export ENGINE_CAPABILITY_DIR="$TEST_TMP/engine-capability"; mkdir -p "$ENGINE_CAPABILITY_DIR"
export DISPATCH_QUIET=1
export DISPATCH_HEARTBEAT_SECS=1
export TMPDIR="$TEST_TMP/tmp"; mkdir -p "$TMPDIR"
export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs"; mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR"
export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/ticket-locks"
mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"; chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
export ANTHROPIC_BASE_URL="http://127.0.0.1:9/v1" ANTHROPIC_AUTH_TOKEN="t"
# Named-endpoint env (as dispatch-hetero-sandbox.test.sh, which exports these at line 283):
# resolve-endpoint reads them before the worker ever spawns.
export AUTOPILOT_ENDPOINT_GLM_URL="http://127.0.0.1:9"
export AUTOPILOT_ENDPOINT_GLM_TOKEN="t"
export AUTOPILOT_ENDPOINT_PREPROBE=off
unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID \
  AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH \
  CLAUDE_CODE_SESSION_ID AUTOPILOT_SESSION_ID AUTOPILOT_PARENT_SESSION_ID \
  XDG_RUNTIME_DIR 2>/dev/null || true
DBIN="$TEST_TMP/dbin"; mkdir -p "$DBIN"
DSENTINEL="$TEST_TMP/claude-detach-spawned"
DPROMPT="$TEST_TMP/detach-prompt.txt"; echo "say ok" > "$DPROMPT"
cat > "$DBIN/claude" <<EOS
#!/usr/bin/env bash
cat >/dev/null
{ echo spawned > "$DSENTINEL"; } 2>/dev/null || true
echo edited >> sandbox-edit.txt
if [ -n "\${STUB_BOUNDARY_FIFO:-}" ] && [ -p "\$STUB_BOUNDARY_FIFO" ]; then
  IFS= read -r _boundary_sync < "\$STUB_BOUNDARY_FIFO" || true
fi
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
EOS
chmod +x "$DBIN/claude"
# result_json / jfield: same strict-JSON extraction as dispatch-hetero-sandbox.test.sh
d_result_json() {
  node -e '
const s = require("fs").readFileSync(0, "utf8");
let best = "";
for (const line of s.split("\n")) {
  const t = line.trim();
  if (!t.startsWith("{")) continue;
  try { const o = JSON.parse(t); if (o && typeof o === "object" && !Array.isArray(o) && "status" in o) best = t; } catch {}
}
if (best === "") process.exit(3);
process.stdout.write(best);
'
}
d_jfield() {
  node -e '
const o = JSON.parse(require("fs").readFileSync(0, "utf8"));
let v = o;
for (const k of process.argv[1].split(".")) { v = v === null || v === undefined ? undefined : v[k]; }
process.stdout.write(v === undefined ? "<absent>" : JSON.stringify(v));
' "$1"
}
# --worktree-parent must exist before the round starts; the rail refuses a missing dir.
mkdir -p "$D/wts"
DFIFO="$TEST_TMP/detach-boundary-fifo"
DMUT="$TEST_TMP/detach-mut.sh"
cat > "$DMUT" <<EOF
printf '%s\n' 'mid-round-edit' > "$R/extra-untracked.txt"
printf 'appended\n' >> "$R/README.md"
EOF
rm -f "$R/extra-untracked.txt"; git -C "$R" checkout -q -- README.md 2>/dev/null || true
DLEDG="$TEST_TMP/detach-ledger.jsonl"
bash "$REPO_ROOT/scripts/run-ledger.sh" init --ledger "$DLEDG" >/dev/null
rm -f "$DFIFO"; mkfifo "$DFIFO"
timeout 120 bash -c 'exec 3>"$2"; bash "$1"; echo go >&3' _ "$DMUT" "$DFIFO" &
_mpid=$!
RC=0
DOUT="$(cd "$R" && timeout 90 env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
    STUB_BOUNDARY_FIFO="$DFIFO" PATH="$DBIN:$PATH" \
    "$DISPATCH_SH" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --pin-reason "test fixture" --model MiniMax-M3 \
    --endpoint glm \
    --prompt-file "$DPROMPT" --context-window off --branch "feat/detach-boundary-$RANDOM$RANDOM" \
    --worktree-parent "$D/wts" --sandbox off \
    --ledger "$DLEDG" --run-id "rk-dbg-$RANDOM" --stage implement 2>"$TEST_TMP/detach-stderr")" || RC=$?
wait "$_mpid" 2>/dev/null || true
rm -f "$DFIFO" "$R/extra-untracked.txt"
git -C "$R" checkout -q -- README.md 2>/dev/null || true
eq "yes" "$([ -e "$DSENTINEL" ] && echo yes || echo no)" "detached: the stub claude was spawned (rc=$RC)"
eq '"boundary_rejected"' "$(printf '%s' "$DOUT" | d_result_json | d_jfield status)" "detached: the mid-round mutation rejects the round (rc=$RC)"
case "$(printf '%s' "$DOUT" | d_result_json | d_jfield error)" in
  *"main checkout mutated"*extra-untracked.txt*) eq 0 0 "detached: the relayed error names the mutated relative path" ;;
  *) fail "detached: error lacks the named path: $(printf '%s' "$DOUT" | d_result_json | d_jfield error)" ;;
esac
case "$DOUT $(cat "$TEST_TMP/detach-stderr" 2>/dev/null)" in
  *"command not found"*) fail "detached: a helper is missing from the detached child" ;;
  *) eq 0 0 "detached: no command not found in the relayed output or stderr" ;;
esac
eq '<absent>' "$(printf '%s' "$DOUT" | d_result_json | d_jfield boundary_warning)" "detached: no boundary_warning without a proven read-only worker"

# --- 14: detached state handover (fleet 01MAHB8KFG7CNMDAQT0RBX3Q1Z): under umask 0002 the
# .tmp the serialized state is moved from is 0600 at handover, and the round still commits.
# Fake engine ($DBIN/claude), fake endpoint (glm -> 127.0.0.1:9), fake login value; a fake mv
# on PATH records every existing argument's mode and defers to the real mv by absolute path.
MVBIN="$TEST_TMP/mvbin"; mkdir -p "$MVBIN"
_REAL_MV="$(command -v mv)"
cat > "$MVBIN/mv" <<MVEOF
#!/usr/bin/env bash
# recorder shim: mode of every existing argument, then the real mv (absolute, no recursion)
for _a in "\$@"; do
  [ -e "\$_a" ] && stat -c '%a %n' "\$_a" >> "\$MV_RECORD_FILE" 2>/dev/null
done
exec "$_REAL_MV" "\$@"
MVEOF
chmod +x "$MVBIN/mv"
# state_tmp_mode <record-file> — the mode recorded for the detach state .tmp at handover
state_tmp_mode() { awk '$2 ~ /\/hetero-detach-state-[^/]+\.tmp$/ { print $1; exit }' "$1"; }
DETACH_BEARER="bdetach-bearer-$RANDOM$RANDOM"
run_detach_round() { # <dispatch-script> <record-file> <stderr-file>; sets DETACH_OUT
  local script="$1" rc=0
  local ledg="$TEST_TMP/detach-mv-ledger-$RANDOM$RANDOM.jsonl"
  bash "$REPO_ROOT/scripts/run-ledger.sh" init --ledger "$ledg" >/dev/null
  DETACH_OUT="$( umask 0002; cd "$R" && timeout 90 env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
    MV_RECORD_FILE="$2" PATH="$MVBIN:$DBIN:$PATH" \
    ANTHROPIC_AUTH_TOKEN="$DETACH_BEARER" AUTOPILOT_ENDPOINT_GLM_TOKEN="$DETACH_BEARER" \
    "$script" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --pin-reason "test fixture" --model MiniMax-M3 \
    --endpoint glm \
    --prompt-file "$DPROMPT" --context-window off --branch "feat/detach-mv-$RANDOM$RANDOM" \
    --worktree-parent "$D/wts" --sandbox off \
    --ledger "$ledg" --run-id "rk-mv-$RANDOM$RANDOM" --stage implement 2>"$3" )" || rc=$?
  return "$rc"
}
DMVREC="$TEST_TMP/detach-mv-records.txt"; : > "$DMVREC"
DERR="$TEST_TMP/detach-mv-stderr"
rm -f "$DSENTINEL" # test 13 already created it; this round must re-create its own
RC=0
run_detach_round "$DISPATCH_SH" "$DMVREC" "$DERR" || RC=$?
eq "yes" "$([ -e "$DSENTINEL" ] && echo yes || echo no)" "detach-mv: the stub engine ran (rc=$RC)"
eq '"committed"' "$(printf '%s' "$DETACH_OUT" | d_result_json | d_jfield status)" "detach-mv: the round commits (rc=$RC)"
eq "600" "$(state_tmp_mode "$DMVREC")" "detach-mv: the state .tmp is handed over 0600 under umask 0002"
case "$DETACH_OUT $(cat "$DERR" 2>/dev/null)" in
  *"$DETACH_BEARER"*) fail "detach-mv: the fake bearer leaked into the relayed output or stderr (redacted)" ;;
  *) eq 0 0 "detach-mv: the fake bearer never appears in the relayed output or stderr" ;;
esac

# --- 15: negative control — a copy without the umask 077 pre-creation hands the state over
# at the ambient umask's mode (664 under 0002), i.e. test 14's mode assertion is red on it.
DMUTANT="$TEST_TMP/mut-detach-state"; mkdir -p "$DMUTANT/scripts"
# The rail reads sibling top-level dirs through $SELF_DIR/../ (src, hooks, references, docs),
# so the tree links every repo-top entry except scripts/ — then every scripts/ entry except
# the one carrying the mutant.
for _mte in "$REPO_ROOT"/*; do
  _mtb="$(basename "$_mte")"
  [ "$_mtb" = "scripts" ] || ln -s "$_mte" "$DMUTANT/$_mtb"
done
ln -s "$REPO_ROOT"/scripts/* "$DMUTANT/scripts/"
rm -f "$DMUTANT/scripts/dispatch-hetero.sh"
sed_mutant "$DISPATCH_SH" "$DMUTANT/scripts/dispatch-hetero.sh" \
  '/( umask 077; : > "\$state_file\.tmp" )/d' || true
DMVREC2="$TEST_TMP/detach-mv-records-mut.txt"; : > "$DMVREC2"
DERR2="$TEST_TMP/detach-mv-stderr-mut"
RC=0
run_detach_round "$DMUTANT/scripts/dispatch-hetero.sh" "$DMVREC2" "$DERR2" || RC=$?
_nc_status="$(printf '%s' "$DETACH_OUT" | d_result_json | d_jfield status)"
_nc_err="$(printf '%s' "$DETACH_OUT" | d_result_json | d_jfield error | sed "s/$DETACH_BEARER/<bearer>/g")"
eq '"committed"' "$_nc_status" "detach-mv NC: the mutant round itself still commits (rc=$RC, err=$_nc_err)"
eq "664" "$(state_tmp_mode "$DMVREC2")" "detach-mv NC: without the pre-creation the handover mode is 664 — test 14's check goes red (got $(state_tmp_mode "$DMVREC2"))"

finalize_test
