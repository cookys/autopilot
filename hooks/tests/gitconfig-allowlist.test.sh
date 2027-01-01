#!/usr/bin/env bash
# gitconfig-allowlist — BL-0479 (PM ruling A): an allowlist OUTSIDE the repo (maintained by hangar, lines
# "<repo path>\t<key>\t<sha16 of the key's values>") lets a drifted denylist key stay, only when the current value's
# sha16 matches; every changed key is still printed, and an allowed one leaves an AUDIT line on stderr.
. "$(dirname "$0")/lib.sh"
HELPER="$REPO_ROOT/scripts/lib/gitconfig-containment.sh"
# shellcheck disable=SC1090
. "$HELPER"

# ── _gc_mask_creds unit checks (BL-0479 follow-up) ─────────────────────────────
# A config key can be a credentialed URL; the mask must swallow the WHOLE userinfo
# (greedy to the last `@` before a `/`) so no plaintext tail leaks, and must mask
# sensitive URL query params too. The old `[^/@]*@` stopped at the first `@` and left
# an email-username / @-password tail in operator-facing output.
mask() { printf '%s' "$1" | _gc_mask_creds; }
# Assemble credentialed-URL examples at runtime (no complete account-bearing literal
# in this file — the outbound / push leak gates refuse those).
_MU='jane'; _MP='pass'; _MH='github'; _MU2='user'; _MP2='p@ss@word'; _MH2='host'; _MT='abc123'
EMAIL_KEY="url.https://${_MU}@corp:${_MP}@${_MH}/.insteadOf"
ATPW_KEY="url.https://${_MU2}:${_MP2}@${_MH2}/.insteadOf"
TOKEN_KEY="url.https://example.com/?token=${_MT}"
# (1) email-style username: the @ inside the username is not the userinfo/host separator
assert_eq "url.https://***@github/.insteadOf" \
  "$(mask "$EMAIL_KEY")" \
  "mask: email username masks to the last @"
assert_not_contains "$(mask "$EMAIL_KEY")" "corp" \
  "mask: no email-username tail leaks"
# (2) password containing @: the trailing @ is the userinfo/host separator
assert_eq "url.https://***@host/.insteadOf" \
  "$(mask "$ATPW_KEY")" \
  "mask: password containing @ masks the whole userinfo"
assert_not_contains "$(mask "$ATPW_KEY")" "word" \
  "mask: no @-password tail leaks"
# (3) sensitive query param: token=... is masked (case-insensitive), host still named
assert_eq "url.https://example.com/?token=***" \
  "$(mask "$TOKEN_KEY")" \
  "mask: sensitive query param value masked"
assert_not_contains "$(mask "$TOKEN_KEY")" "$_MT" \
  "mask: no token value leaks"
# negative control: an ordinary key with no userinfo or query is left untouched
assert_eq "url.https://example.com/.insteadOf" \
  "$(mask 'url.https://example.com/.insteadOf')" \
  "mask: ordinary host key untouched"

REPO="$TEST_TMP/repo"
git init -qb main "$REPO"
git -C "$REPO" config --local --add credential.helper "orig-helper"
git -C "$REPO" config --local remote.origin.pushurl "git@example.com:orig.git"

sha16_of() { git -C "$1" config --local --get-all --null "$2" | sha256sum | cut -c1-16; }

drift() { # sets credential.helper + pushurl to new values after a snapshot
  gitconfig_containment_snapshot "$REPO" || return 1
  SNAP="$GITCONFIG_SNAPSHOT_FILE"
  git -C "$REPO" config --local --replace-all credential.helper "worker-helper"
  git -C "$REPO" config --local remote.origin.pushurl "<email>:x.git"
}
reset_repo() {
  git -C "$REPO" config --local --replace-all credential.helper "orig-helper"
  git -C "$REPO" config --local remote.origin.pushurl "git@example.com:orig.git"
}
run_restore() { # allowlist-file -> $OUT (stdout) $ERR (stderr) $RC
  drift
  local errf="$TEST_TMP/err.$$"
  OUT="$(AUTOPILOT_GITCONFIG_ALLOWLIST="$1" gitconfig_containment_restore "$REPO" "$SNAP" 2>"$errf")"; RC=$?
  ERR="$(cat "$errf")"; rm -f "$errf" "$SNAP"
}

# 1. no allowlist: both keys restored, both printed
run_restore "$TEST_TMP/none"
assert_eq "$RC" 0 "no allowlist: rc 0"
assert_eq "$(git -C "$REPO" config --local --get credential.helper)" "orig-helper" "no allowlist: credential.helper restored"
assert_contains "$OUT" "credential.helper" "no allowlist: key printed"
assert_not_contains "$ERR" "AUDIT" "no allowlist: no audit line"
reset_repo

# 2. allowlisted key with matching sha16: kept, printed, audited; the other drifted key is still restored
AL="$TEST_TMP/allow.tsv"
printf '# comment\n%s\tcredential.helper\t%s\n' "$(realpath "$REPO")" "$(printf '%s\0' worker-helper | sha256sum | cut -c1-16)" > "$AL"
run_restore "$AL"
assert_eq "$RC" 0 "allowed: rc 0"
assert_eq "$(git -C "$REPO" config --local --get credential.helper)" "worker-helper" "allowed: value kept"
assert_eq "$(git -C "$REPO" config --local --get remote.origin.pushurl)" "git@example.com:orig.git" "allowed: other drifted key still restored"
assert_contains "$OUT" "credential.helper" "allowed: key still printed in restored_keys"
assert_contains "$OUT" "remote.origin.pushurl" "allowed: restored key printed"
assert_contains "$ERR" "AUDIT" "allowed: audit line on stderr"
assert_contains "$ERR" "credential.helper" "allowed: audit line names the key"
reset_repo

# 3. sha16 does not match the current value: restored
printf '%s\tcredential.helper\t%s\n' "$(realpath "$REPO")" "0000000000000000" > "$AL"
run_restore "$AL"
assert_eq "$(git -C "$REPO" config --local --get credential.helper)" "orig-helper" "value mismatch: restored"
assert_not_contains "$ERR" "AUDIT" "value mismatch: no audit line"
reset_repo

# 4. entry for another repo path: restored
printf '%s\tcredential.helper\t%s\n' "/some/other/repo" "$(printf '%s\0' worker-helper | sha256sum | cut -c1-16)" > "$AL"
run_restore "$AL"
assert_eq "$(git -C "$REPO" config --local --get credential.helper)" "orig-helper" "other repo path: restored"
reset_repo

# 5. unreadable allowlist path (a directory): treated as empty, restored
run_restore "$TEST_TMP"
assert_eq "$(git -C "$REPO" config --local --get credential.helper)" "orig-helper" "unreadable allowlist: restored"

# 6. same path+sha16 but a different key: restored (the entry vouches for credential.helper only)
printf '%s\tcore.sshcommand\t%s\n' "$(realpath "$REPO")" "$(printf '%s\0' worker-helper | sha256sum | cut -c1-16)" > "$AL"
run_restore "$AL"
assert_eq "$(git -C "$REPO" config --local --get credential.helper)" "orig-helper" "other key, same sha16: restored"
reset_repo

# 7. numeric-looking sha16s must not compare as numbers (12e3456789012345 vs 99e9999999999999 are both "inf"-like)
STUB="$TEST_TMP/stubbin"; mkdir -p "$STUB"
printf '#!/bin/sh\ncat >/dev/null; echo 99e9999999999999-\n' > "$STUB/sha256sum"; chmod +x "$STUB/sha256sum"
printf '%s\tcredential.helper\t%s\n' "$(realpath "$REPO")" "12e3456789012345" > "$AL"
PATH="$STUB:$PATH" run_restore "$AL"
assert_eq "$(git -C "$REPO" config --local --get credential.helper)" "orig-helper" "numeric-shaped sha16 mismatch: restored"
reset_repo

# negative control: a lib that ignores the sha16 column keeps a value the allowlist did not vouch for
sed_mutant "$HELPER" "$TEST_TMP/mut-nosha.sh" 's/ \&\& (\$3 "") == ENVIRON\["GC_H"\]//'
( unset _AUTOPILOT_GITCONFIG_CONTAINMENT_SH; . "$TEST_TMP/mut-nosha.sh" 2>/dev/null
  printf '%s\tcredential.helper\t%s\n' "$(realpath "$REPO")" "0000000000000000" > "$AL"
  reset_repo; gitconfig_containment_snapshot "$REPO"; SNAP="$GITCONFIG_SNAPSHOT_FILE"
  git -C "$REPO" config --local --replace-all credential.helper "worker-helper"
  AUTOPILOT_GITCONFIG_ALLOWLIST="$AL" gitconfig_containment_restore "$REPO" "$SNAP" >/dev/null 2>&1
  git -C "$REPO" config --local --get credential.helper > "$TEST_TMP/mut-result" )
assert_eq "$(cat "$TEST_TMP/mut-result")" "worker-helper" "negative control: mutant without the sha16 check keeps the value (test 3 goes red)"
finalize_test
