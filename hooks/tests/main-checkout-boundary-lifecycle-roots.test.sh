#!/usr/bin/env bash
# BL-0285: autopilot's own lifecycle-roots bookkeeping refs (written by
# reap-dispatch-branches.sh / reap-dispatch-worktrees.sh into the shared .git)
# must not trip main_checkout_mutated when HEAD never moves. Only the exact
# refs/autopilot/lifecycle-roots/ namespace is exempt; any other
# refs/autopilot/* ref (e.g. a hands-written refs/autopilot/x) still counts.
. "$(dirname "$0")/lib.sh"

LIBSRC="$REPO_ROOT/scripts/lib/main-checkout-boundary.sh"
D="$TEST_TMP/lifecycle-roots"; mkdir -p "$D"
R="$D/repo"; mkdir -p "$R"
git -C "$R" init -q -b develop
git -C "$R" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
echo base > "$R/README.md"; git -C "$R" add README.md
git -C "$R" -c user.email=t@t -c user.name=t commit -q -m readme
HEAD1="$(git -C "$R" rev-parse HEAD)"
# A second commit to move a ref to (HEAD itself is then reset back, so the
# checkout branch never moves between fingerprint readings).
git -C "$R" -c user.email=t@t -c user.name=t commit -q --allow-empty -m second
HEAD2="$(git -C "$R" rev-parse HEAD)"
git -C "$R" reset -q --hard "$HEAD1"

# fp <scope> — digest over $R; own branch never exists, BASE is a sha.
fp() {
  (
    MAIN_CHECKOUT="$R"
    BRANCH="hetero/unit/x"
    BASE="$HEAD1"
    MAIN_CHECKOUT_FP_REF_SCOPE="$1"
    # shellcheck disable=SC1090
    . "$LIBSRC"
    main_checkout_fingerprint
  )
}

for scope in round ""; do
  label="scope=${scope:-default}"
  D0="$(fp "$scope")"
  assert_eq "64" "${#D0}" "$label: digest is a sha256"

  # lifecycle-roots ref created, moved and deleted: no digest change.
  git -C "$R" update-ref "refs/autopilot/lifecycle-roots/key1" "$HEAD1"
  D1="$(fp "$scope")"
  assert_eq "$D0" "$D1" "$label: creating refs/autopilot/lifecycle-roots/* does not change the digest"
  git -C "$R" update-ref "refs/autopilot/lifecycle-roots/key1" "$HEAD2"
  D2="$(fp "$scope")"
  assert_eq "$D0" "$D2" "$label: moving refs/autopilot/lifecycle-roots/* does not change the digest"
  git -C "$R" update-ref -d "refs/autopilot/lifecycle-roots/key1"
  D3="$(fp "$scope")"
  assert_eq "$D0" "$D3" "$label: deleting refs/autopilot/lifecycle-roots/* does not change the digest"

  # Negative control: a hands-written ref in the same parent namespace counts.
  git -C "$R" update-ref "refs/autopilot/x" "$HEAD1"
  D4="$(fp "$scope")"
  assert_neq "$D0" "$D4" "$label: refs/autopilot/x still changes the digest"
  git -C "$R" update-ref "refs/autopilot/x" "$HEAD2"
  D5="$(fp "$scope")"
  assert_neq "$D0" "$D5" "$label: moving refs/autopilot/x still changes the digest"
  git -C "$R" update-ref -d "refs/autopilot/x"
  # A prefix-lookalike outside the namespace also counts.
  git -C "$R" update-ref "refs/autopilot/lifecycle-roots-other" "$HEAD1"
  D6="$(fp "$scope")"
  assert_neq "$D0" "$D6" "$label: refs/autopilot/lifecycle-roots-other (no slash) still changes the digest"
  git -C "$R" update-ref -d "refs/autopilot/lifecycle-roots-other"
done

finalize_test
