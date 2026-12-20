# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# qc-gate.test.sh — resolve-qc-gate.sh + .githooks/pre-push regression suite.
#
# Covers the anti-skip forcing function: config resolution + fail-closed enum +
# CSV-space normalization (the v2.22.0 review's fail-OPEN Major), and the hook's
# block/warn/off/trailer/artifact/docs-only/zero-SHA paths against a sandbox repo.
. "$(dirname "$0")/lib.sh"

RESOLVE="$REPO_ROOT/scripts/resolve-qc-gate.sh"
HOOK="$REPO_ROOT/.githooks/pre-push"
CFG="$TEST_TMP/cfg.md"

# ---- resolve-qc-gate.sh ----
printf -- '- mode: block\n- protected_paths: skills/,agents/\n- evidence: trailer\n' > "$CFG"
assert_eq "$(QC_GATE_CONFIG_OVERRIDE=$CFG "$RESOLVE" --field mode)" "block" "resolve: block"

printf -- '- mode: warn\n' > "$CFG"
assert_eq "$(QC_GATE_CONFIG_OVERRIDE=$CFG "$RESOLVE" --field mode)" "warn" "resolve: warn"

printf -- '- mode: chaos\n- evidence: telepathy\n' > "$CFG"
assert_eq "$(QC_GATE_CONFIG_OVERRIDE=$CFG "$RESOLVE" --field mode)" "block" "resolve: garbage mode → fail-closed block"
assert_eq "$(QC_GATE_CONFIG_OVERRIDE=$CFG "$RESOLVE" --field evidence)" "trailer" "resolve: garbage evidence → trailer"

# CSV normalization (the Major fail-OPEN fix): space-after-comma must not survive
printf -- '- protected_paths: skills/, agents/ , scripts/\n' > "$CFG"
assert_eq "$(QC_GATE_CONFIG_OVERRIDE=$CFG "$RESOLVE" --field protected_paths)" "skills/,agents/,scripts/" "resolve: CSV spaces normalized"

# no config readable → template/built-in default is block
assert_eq "$(QC_GATE_CONFIG_OVERRIDE=/nonexistent/nope.md "$RESOLVE" --field mode)" "block" "resolve: missing config → block"

# ---- pre-push hook (sandbox git repo) ----
SBX="$TEST_TMP/repo"
mkdir -p "$SBX/scripts" "$SBX/.githooks"
cp "$RESOLVE" "$SBX/scripts/resolve-qc-gate.sh"; chmod +x "$SBX/scripts/resolve-qc-gate.sh"
# resolve-qc-gate.sh sources its sibling libs (scripts/lib/{json-emit,resolve-config}.sh);
# the sandbox must replicate that layout or the source fails and the gate reads fail-open.
mkdir -p "$SBX/scripts/lib"
cp "$REPO_ROOT/scripts/lib/json-emit.sh" "$SBX/scripts/lib/json-emit.sh"
cp "$REPO_ROOT/scripts/lib/resolve-config.sh" "$SBX/scripts/lib/resolve-config.sh"
cp "$REPO_ROOT/scripts/lib/qc-evidence.sh" "$SBX/scripts/lib/qc-evidence.sh"
cp "$REPO_ROOT/scripts/lib/qc-verdict-check.js" "$SBX/scripts/lib/qc-verdict-check.js"
cp "$HOOK" "$SBX/.githooks/pre-push"; chmod +x "$SBX/.githooks/pre-push"
git -C "$SBX" init -q
git -C "$SBX" config user.email t@local; git -C "$SBX" config user.name t
git -C "$SBX" config autopilot.testIdentityGate off
printf '%s\n' '#!/bin/bash' 'exit 0' > "$SBX/scripts/validate.sh"

commit() { # <path> <content> <msg...>
  local p="$1" c="$2"; shift 2
  mkdir -p "$SBX/$(dirname "$p")"; printf '%s\n' "$c" >> "$SBX/$p"
  git -C "$SBX" add -A; git -C "$SBX" commit -q -m "$*"
  git -C "$SBX" rev-parse HEAD
}
run_pre_push() { # <local_sha> <remote_sha> [config-override]
  local override="${3:-}"
  echo "refs/heads/main $1 refs/heads/main $2" | \
    ( cd "$SBX" && QC_GATE_CONFIG_OVERRIDE="$override" bash .githooks/pre-push 2>&1 )
}

BASE="$(commit README.md base "base commit")"

# T1: protected path, no trailer, block → exit 1
TIP="$(commit scripts/x.sh 'echo hi' 'touch scripts no trailer')"
printf -- '- mode: block\n- protected_paths: scripts/,skills/\n- evidence: trailer\n' > "$TEST_TMP/block.md"
OUT="$(run_pre_push "$TIP" "$BASE" "$TEST_TMP/block.md")"; EX=$?
assert_eq "$EX" "1" "hook: protected+no-trailer+block → exit 1"
assert_contains "$OUT" "without review evidence" "hook: block prints banner"

# T2: same range, warn → exit 0
printf -- '- mode: warn\n- protected_paths: scripts/\n' > "$TEST_TMP/warn.md"
OUT="$(run_pre_push "$TIP" "$BASE" "$TEST_TMP/warn.md")"; EX=$?
assert_eq "$EX" "0" "hook: warn → exit 0"
assert_contains "$OUT" "warn" "hook: warn names the mode"

# T3: off → exit 0
printf -- '- mode: off\n' > "$TEST_TMP/off.md"
OUT="$(run_pre_push "$TIP" "$BASE" "$TEST_TMP/off.md")"; EX=$?
assert_eq "$EX" "0" "hook: off → exit 0"

# T4: space-CSV config (the Major regression) still BLOCKS a protected change
printf -- '- mode: block\n- protected_paths: skills/, scripts/\n' > "$TEST_TMP/space.md"
OUT="$(run_pre_push "$TIP" "$BASE" "$TEST_TMP/space.md")"; EX=$?
assert_eq "$EX" "1" "hook: space-CSV still blocks protected (fail-OPEN regression)"

# T5: trailer present → exit 0
TIP2="$(commit scripts/y.sh 'echo y' "with verdict

QC-Verdict: PASS (reviewer test, 2026-06-23)")"
OUT="$(run_pre_push "$TIP2" "$TIP" "$TEST_TMP/block.md")"; EX=$?
assert_eq "$EX" "0" "hook: QC-Verdict trailer in range → exit 0"

# T6: docs-only range (no protected path) → exit 0
TIP3="$(commit CHANGELOG.md x 'docs only')"
OUT="$(run_pre_push "$TIP3" "$TIP2" "$TEST_TMP/block.md")"; EX=$?
assert_eq "$EX" "0" "hook: docs-only range → exit 0"

# T7: artifact evidence
TIP4="$(commit scripts/z.sh 'echo z' 'touch scripts again no trailer')"
printf -- '- mode: block\n- protected_paths: scripts/\n- evidence: artifact\n' > "$TEST_TMP/art.md"
OUT="$(run_pre_push "$TIP4" "$TIP3" "$TEST_TMP/art.md")"; EX=$?
assert_eq "$EX" "1" "hook: artifact mode, no artifact → block"
mkdir -p "$SBX/.qc"; : > "$SBX/.qc/${TIP4}.verdict.json"
OUT="$(run_pre_push "$TIP4" "$TIP3" "$TEST_TMP/art.md")"; EX=$?
assert_eq "$EX" "0" "hook: artifact present → exit 0"

# T8: branch-delete (local all-zero) → exit 0 (nothing to gate)
OUT="$(run_pre_push "0000000000000000000000000000000000000000" "$TIP4" "$TEST_TMP/block.md")"; EX=$?
assert_eq "$EX" "0" "hook: branch-delete (zero local) → exit 0"

# T9: shared decision lib missing -> degrade open (exit 0) but LOUD on stderr
mv "$SBX/scripts/lib/qc-evidence.sh" "$SBX/scripts/lib/qc-evidence.sh.off"
OUT="$(run_pre_push "$TIP4" "$TIP3" "$TEST_TMP/block.md")"; EX=$?
assert_eq "$EX" "0" "hook: qc-evidence.sh missing -> degrade open exit 0"
assert_contains "$OUT" "qc-gate: WARNING shared decision lib" "hook: qc-evidence.sh missing -> stderr warning"
mv "$SBX/scripts/lib/qc-evidence.sh.off" "$SBX/scripts/lib/qc-evidence.sh"

# T10: resolver missing -> degrade open but LOUD
mv "$SBX/scripts/resolve-qc-gate.sh" "$SBX/scripts/resolve-qc-gate.sh.off"
OUT="$(run_pre_push "$TIP4" "$TIP3" "$TEST_TMP/block.md")"; EX=$?
assert_eq "$EX" "0" "hook: resolver missing -> degrade open exit 0"
assert_contains "$OUT" "qc-gate: WARNING resolver" "hook: resolver missing -> stderr warning"
mv "$SBX/scripts/resolve-qc-gate.sh.off" "$SBX/scripts/resolve-qc-gate.sh"

# T11: archive/* tag push is exempt from this gate only (historical snapshot, never merges);
# a normal tag push of the same range is still blocked. A non-develop/main branch push skips
# the QC-Verdict check (including a branch named archive/x).
run_ref() { # <remote_ref> <local_sha> <remote_sha> <config>
  echo "$1 $2 $1 $3" | ( cd "$SBX" && QC_GATE_CONFIG_OVERRIDE="$4" bash .githooks/pre-push 2>&1 )
}
OUT="$(run_ref refs/tags/archive/fix/x "$TIP" "$BASE" "$TEST_TMP/block.md")"; EX=$?
assert_eq "$EX" "0" "hook: archive tag push touching protected path, no trailer → exit 0"
assert_not_contains "$OUT" "without review evidence" "hook: archive tag push not blocked by qc-gate"
OUT="$(run_ref refs/tags/v1 "$TIP" "$BASE" "$TEST_TMP/block.md")"; EX=$?
assert_eq "$EX" "1" "hook: normal tag push same range → still exit 1"
assert_contains "$OUT" "without review evidence" "hook: normal tag push still prints banner"
OUT="$(run_ref refs/heads/archive/x "$TIP" "$BASE" "$TEST_TMP/block.md")"; EX=$?
assert_eq "$EX" "0" "hook: branch named archive/x skips QC-Verdict (not develop/main)"

archive=refs/archive/2026-12-09/fix/x
zero=0000000000000000000000000000000000000000
OUT="$(run_ref "$archive" "$TIP" "$zero" "$TEST_TMP/block.md")"; EX=$?
assert_eq "$EX" "0" "hook: create dated archive"
assert_eq "$OUT" "qc-gate: archive ref $archive allowed (create only)" "hook: archive create diagnostic"
refused="qc-gate: archive ref $archive refused (create only, dated name)"
OUT="$(run_ref "$archive" "$TIP2" "$TIP" "$TEST_TMP/block.md" 2>&1)"; EX=$?
assert_eq "$EX" "1" "hook: reject archive overwrite (commit with QC verdict)"
assert_eq "$OUT" "$refused" "hook: archive overwrite diagnostic"
OUT="$(run_ref "$archive" "$zero" "$TIP" "$TEST_TMP/block.md" 2>&1)"; EX=$?
assert_eq "$EX" "1" "hook: reject archive deletion"
assert_eq "$OUT" "$refused" "hook: archive deletion diagnostic"
OUT="$(run_ref refs/archive/notadate/x "$BASE" "$zero" "$TEST_TMP/block.md" 2>&1)"; EX=$?
assert_eq "$EX" "1" "hook: reject malformed archive name (commit that passes QC)"
assert_eq "$OUT" "qc-gate: archive ref refs/archive/notadate/x refused (create only, dated name)" "hook: malformed archive diagnostic"

# T11b: a push of only the gate-receipt notes ref carries notes, not code: not range-checked.
# Negative control: the same notes line next to a develop/main line is still checked and blocked.
OUT="$(run_ref refs/notes/merge-gate-receipts "$TIP" "$BASE" "$TEST_TMP/block.md")"; EX=$?
assert_eq "$EX" "0" "hook: notes-only gate-receipt push → exit 0"
assert_not_contains "$OUT" "without review evidence" "hook: notes-only push not range-checked"
OUT="$(printf 'refs/notes/merge-gate-receipts %s refs/notes/merge-gate-receipts %s\nrefs/heads/main %s refs/heads/main %s\n' "$TIP" "$BASE" "$TIP" "$BASE" | ( cd "$SBX" && QC_GATE_CONFIG_OVERRIDE="$TEST_TMP/block.md" bash .githooks/pre-push 2>&1 ))"; EX=$?
assert_eq "$EX" "1" "hook: notes line plus a main line → still blocked"

# T12: PM adjudication at the generation cap counts; short of the cap, or a
# missing/malformed required field, does not. A file with no basis still counts
# by existence (T7's empty file, repeated here on its own commit).
printf -- '- mode: block\n- protected_paths: scripts/\n- evidence: artifact\n' > "$TEST_TMP/pmadj.md"
PM_ID='01M929S8GMW869XFCRJ6YQT1Y4'
write_verdict() { # <sha> <json body or empty>
  mkdir -p "$SBX/.qc"
  if [ -n "$2" ]; then printf '%s\n' "$2" > "$SBX/.qc/${1}.verdict.json"
  else : > "$SBX/.qc/${1}.verdict.json"; fi
}

TIP_A="$(commit scripts/pm-a.sh 'echo a' 'pm adjudicated at cap')"
write_verdict "$TIP_A" "{\"basis\":\"pm_adjudicated\",\"pm_message_id\":\"${PM_ID}\",\"generation_cap\":3,\"generation\":3}"
OUT="$(run_pre_push "$TIP_A" "$TIP4" "$TEST_TMP/pmadj.md")"; EX=$?
assert_eq "$EX" "0" "hook: pm_adjudicated generation>=cap → exit 0"

TIP_B="$(commit scripts/pm-b.sh 'echo b' 'pm adjudicated under cap')"
write_verdict "$TIP_B" "{\"basis\":\"pm_adjudicated\",\"pm_message_id\":\"${PM_ID}\",\"generation_cap\":3,\"generation\":2}"
OUT="$(run_pre_push "$TIP_B" "$TIP_A" "$TEST_TMP/pmadj.md")"; EX=$?
assert_eq "$EX" "1" "hook: pm_adjudicated generation<cap → exit 1"

TIP_C="$(commit scripts/pm-c.sh 'echo c' 'pm adjudicated missing message id')"
write_verdict "$TIP_C" '{"basis":"pm_adjudicated","generation_cap":3,"generation":3}'
OUT="$(run_pre_push "$TIP_C" "$TIP_B" "$TEST_TMP/pmadj.md")"; EX=$?
assert_eq "$EX" "1" "hook: pm_adjudicated missing pm_message_id → exit 1"

TIP_D="$(commit scripts/pm-d.sh 'echo d' 'pm adjudicated missing cap')"
write_verdict "$TIP_D" "{\"basis\":\"pm_adjudicated\",\"pm_message_id\":\"${PM_ID}\",\"generation\":3}"
OUT="$(run_pre_push "$TIP_D" "$TIP_C" "$TEST_TMP/pmadj.md")"; EX=$?
assert_eq "$EX" "1" "hook: pm_adjudicated missing generation_cap → exit 1"

TIP_E="$(commit scripts/pm-e.sh 'echo e' 'empty verdict no basis')"
write_verdict "$TIP_E" ""
OUT="$(run_pre_push "$TIP_E" "$TIP_D" "$TEST_TMP/pmadj.md")"; EX=$?
assert_eq "$EX" "0" "hook: artifact with no basis (empty file) → exit 0"

TIP_F="$(commit scripts/pm-f.sh 'echo f' 'pm adjudicated short message id')"
write_verdict "$TIP_F" '{"basis":"pm_adjudicated","pm_message_id":"SHORT","generation_cap":3,"generation":3}'
OUT="$(run_pre_push "$TIP_F" "$TIP_E" "$TEST_TMP/pmadj.md")"; EX=$?
assert_eq "$EX" "1" "hook: pm_adjudicated pm_message_id not 26 chars → exit 1"

TIP_G="$(commit scripts/pm-g.sh 'echo g' 'pm adjudicated message id with trailing newline')"
write_verdict "$TIP_G" "{\"basis\":\"pm_adjudicated\",\"pm_message_id\":\"${PM_ID}\\n\",\"generation_cap\":3,\"generation\":3}"
OUT="$(run_pre_push "$TIP_G" "$TIP_F" "$TEST_TMP/pmadj.md")"; EX=$?
assert_eq "$EX" "1" "hook: pm_adjudicated pm_message_id with trailing newline → exit 1"

# T13a: pushing a lane branch whose range has no QC-Verdict trailer is allowed.
# Negative control: the same range pushed to develop/main is still gated (T1).
OUT="$(run_ref refs/heads/lane/slim32 "$TIP" "$BASE" "$TEST_TMP/block.md")"; EX=$?
assert_eq "$EX" "0" "hook: lane branch push, range has no trailer → exit 0"
assert_not_contains "$OUT" "without review evidence" "hook: lane branch push not blocked by qc-gate"

# T13b/c: develop/main require the trailer on each first-parent merge commit itself.
# A trailer only on the merged-in branch must not satisfy the merge; a trailer on the
# merge must still pass when the merged-in commits (and a later receipt tip) have none.
SBX_MAIN="$(git -C "$SBX" rev-parse --abbrev-ref HEAD)"
DEV_BASE="$TIP_G"
git -C "$SBX" checkout -q -b feat-qc-b "$DEV_BASE"
FEAT_B="$(commit scripts/feat-b.sh 'echo feat-b' "feat b with trailer

QC-Verdict: PASS (reviewer test, 2026-12-21)")"
git -C "$SBX" checkout -q "$SBX_MAIN"
git -C "$SBX" merge -q --no-ff feat-qc-b -m "merge b no trailer on merge commit"
MERGE_B="$(git -C "$SBX" rev-parse HEAD)"
OUT="$(run_ref refs/heads/develop "$MERGE_B" "$DEV_BASE" "$TEST_TMP/block.md")"; EX=$?
assert_eq "$EX" "1" "hook: develop merge without trailer on the merge commit → exit 1"
assert_contains "$OUT" "without review evidence" "hook: develop merge without trailer prints banner"

git -C "$SBX" checkout -q -b feat-qc-c "$DEV_BASE"
FEAT_C="$(commit scripts/feat-c.sh 'echo feat-c' 'feat c no trailer')"
git -C "$SBX" checkout -q "$SBX_MAIN"
# Reset main back to DEV_BASE so merge c is independent of merge b.
git -C "$SBX" reset -q --hard "$DEV_BASE"
git -C "$SBX" merge -q --no-ff feat-qc-c -m "merge c with trailer

QC-Verdict: PASS (reviewer test, 2026-12-21)"
MERGE_C="$(git -C "$SBX" rev-parse HEAD)"
RECEIPT_C="$(commit scripts/receipt-c.sh 'echo receipt' 'm6 receipt tip no trailer')"
OUT="$(run_ref refs/heads/develop "$RECEIPT_C" "$DEV_BASE" "$TEST_TMP/block.md")"; EX=$?
assert_eq "$EX" "0" "hook: develop merge with trailer, merged-in commits and receipt tip without trailer → exit 0"

finalize_test
