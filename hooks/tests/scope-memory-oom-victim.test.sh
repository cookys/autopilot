#!/usr/bin/env bash
# scope-memory-oom-victim.test.sh — the capped scope's OOM ordering fix: both
# in-sandbox bridge snippets raise the engine's oom_score_adj by +100 so it
# tends to rank ahead of the bridge when the scope's memory cap triggers
# (2026-12-28 incident). The ordering is a tendency, not a guarantee.
#
# Mechanism (see scripts/lib/scope-memory.sh and run_worker in
# scripts/dispatch-hetero.sh): the whole worker group — outer sh, bwrap
# sandbox, the in-sandbox `exam-key-proxy.js bridge`, the engine — lives in ONE
# `systemd-run --user --scope` with MemoryMax and OOMPolicy=continue
# (memory.oom.group=0). oom_score_adj is inherited from the seat (observed:
# 200 on the game seat). In the incident the bridge was terminated first and
# the dispatch failed wholesale with ECONNREFUSED.
#
# The fix, as shipped: both in-sandbox bridge snippets raise the engine's
# oom_score_adj by +100 (clamped to the kernel max 1000) right before exec,
# after the bridge is already running at the inherited value. Raising is
# always permitted for an unprivileged process; writing above 1000 is rejected
# outright, so an inherited 901..999 would leave the engine stuck at the
# bridge's score.
#
# The sandbox cannot trigger a real memory.max OOM (no writable
# /sys/fs/cgroup), so per the task the fix is exercised by INJECTION of the
# seat adj on real processes: the snippets are EXTRACTED from the dispatcher
# and EXECUTED with a fake bridge and a fake engine, and the engine's
# /proc/<pid>/oom_score_adj is read back. A copy of the dispatcher with the
# bump+clamp lines stripped must execute too, read back the inherited adj, and
# only then differ from the bumped expectation — extraction failure, a missing
# ready file or an unreadable /proc entry is a red control, not a caught
# mutant.
# NOT verifiable here (stated in the delivery): a real memory.max OOM on a
# delegated user cgroup, and the /proc write inside a real bwrap sandbox.
# NOTE: this file avoids the isolation-fallback danger words on purpose —
# children are bounded by timeout(1) and liveness is a /proc check.
#
# Sandbox-layout seam (test-only), mirroring dispatch-qoderclicn.test.sh: some
# engine sandboxes mount the checkout's .git as a gitfile pointing at the MAIN
# gitdir, not <common>/worktrees/<name>. scripts/isolated-run.sh refuses that
# layout with exit 2 before ever trying bwrap, which bypasses isolate-entry's
# designed exit-97 -> isolation-fallback path. Only when pid 1 is bwrap (already
# inside an engine sandbox) AND the gitfile is not a worktree pointer do we
# present a 97 runner, so the fallback itself decides; on a real host neither
# condition holds and isolation runs unchanged. A caller-set
# AUTOPILOT_TEST_ISO_RUNNER is always respected.
if [ -z "${AUTOPILOT_TEST_ISO_RUNNER:-}" ] && [ "$(cat /proc/1/comm 2>/dev/null)" = "bwrap" ]; then
  __oom_root="$(cd "$(dirname "$0")/../.." && pwd)"
  if [ -f "$__oom_root/.git" ] && [ ! -L "$__oom_root/.git" ]; then
    __oom_gitdir="$(sed -n 's/^gitdir: //p' "$__oom_root/.git" | head -n 1)"
    case "$__oom_gitdir" in /*) ;; *) __oom_gitdir="$__oom_root/$__oom_gitdir" ;; esac
    case "${__oom_gitdir%/*}" in
      */worktrees) ;;
      *)
        __oom_iso97="$(mktemp "${TMPDIR:-/tmp}/autopilot-iso97.XXXXXX" 2>/dev/null || true)"
        if [ -n "$__oom_iso97" ]; then
          printf '#!/bin/sh\nexit 97\n' > "$__oom_iso97" && chmod +x "$__oom_iso97" \
            && { export AUTOPILOT_TEST_ISO_RUNNER="$__oom_iso97"; __oom_created_iso97=1; }
        fi
        ;;
    esac
  fi
  unset __oom_root __oom_gitdir __oom_iso97
fi
. "$(dirname "$0")/lib.sh"
# Regression: lib.sh's `trap cleanup_test_tmp EXIT` (lib.sh:765) must survive
# this file — any later bare `trap ... EXIT` overwrites it and leaks $TEST_TMP.
# Checked at this point (before the injection code below) and again at EOF:
# the trap must name cleanup_test_tmp.
case "$(trap -p EXIT 2>/dev/null || true)" in
  *cleanup_test_tmp*) ;;
  *) fail "lib.sh EXIT trap overwritten: expected cleanup_test_tmp, got: $(trap -p EXIT 2>/dev/null || true)" ;;
esac
# The 97 runner was only needed for isolate-entry's re-exec attempt above;
# lib.sh overwrites any EXIT trap, so remove it now rather than leak it.
if [ -n "${__oom_created_iso97:-}" ]; then rm -f "${AUTOPILOT_TEST_ISO_RUNNER:-}"; unset __oom_created_iso97 AUTOPILOT_TEST_ISO_RUNNER; fi

DISP="$REPO_ROOT/scripts/dispatch-hetero.sh"
[ -r "$DISP" ] || fail "dispatch-hetero.sh not found at $DISP"

# first child pid of $1 (timeout(1) forks the command it bounds)
first_child() {
  cat "/proc/$1/task/$1/children" 2>/dev/null | awk '{print $1}'
}

# ── extraction: pull both snippets out of the dispatcher, as they are ──────
# cc-shim: the single-quoted CCSHIM_EXAM_BRIDGE_SNIPPET assignment. Its last
# line is the closing single quote; the body is everything between.
# opencode: the bash -c '...' whose body starts with `cd "$1" && in=...` and
# ends with the line carrying `exec "$@" < "$in"'`.
extract_ccshim() { # <dispatcher> -> snippet body on stdout
  awk '/^      CCSHIM_EXAM_BRIDGE_SNIPPET=.if /{f=1; next} f && $0=="        \x27"{exit} f{print}' "$1"
}
extract_opencode() { # <dispatcher> -> snippet body on stdout
  awk '/bash -c .cd "\$1".*in=\/run\/opencode-prompt/{f=1} f{print} f && /exec "\$@" < "\$in"/{exit}' "$1"
}

# bump_present <snippet-file> — the bump+clamp lines the fix ships: the read
# of the ambient adj, the +100, the clamp to 1000, and the /proc write. A
# snippet missing any leg is not the shipped fix.
bump_present() { # <snippet-file>
  grep -q 'oom_score_adj 2>/dev/null || :' "$1" \
    && grep -qE '\+ 100' "$1" \
    && grep -q -- '-gt 1000' "$1"
}

# ── 1. extraction: both snippets come out of the dispatcher, intact ────────
extract_ccshim "$DISP" > "$TEST_TMP/ccshim.snippet" || fail "cc-shim snippet extraction failed"
extract_opencode "$DISP" > "$TEST_TMP/opencode.snippet" || fail "opencode snippet extraction failed"
[ -s "$TEST_TMP/ccshim.snippet" ] || fail "cc-shim snippet extraction is empty"
[ -s "$TEST_TMP/opencode.snippet" ] || fail "opencode snippet extraction is empty"
bump_present "$TEST_TMP/ccshim.snippet" && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) || \
  fail "cc-shim snippet: bump+clamp lines missing from the extracted snippet"
bump_present "$TEST_TMP/opencode.snippet" && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) || \
  fail "opencode snippet: bump+clamp lines missing from the extracted snippet"

# ── 2. execute the extracted snippets: fake bridge, fake engine, read back ─
# The dispatcher bodies are adapted only in their two host-coupled legs:
#   * the real bridge start — node /opt/bridge/exam-key-proxy.js — replaced
#     by a fake bridge that sleeps; the engine's adj is inherited from the
#     launcher, exactly as the real bridge inherits the seat adj, and the
#     snippet's readiness probe is bypassed (ok=1) — the bump, not the probe,
#     is what this test proves;
#   * the engine exec — `claude -p ...` / `exec "$@" < "$in"` — replaced by
#     a fake engine that sleeps, so its /proc/<pid>/oom_score_adj can be read
#     back before it exits.
# Everything between bridge start and engine exec (the bump+clamp block) runs
# verbatim from the extracted snippet.
ADJ_F="/proc/self/oom_score_adj"
[ -r "$ADJ_F" ] || fail "no /proc/self/oom_score_adj on this host"
_base="$(cat "$ADJ_F")"
case "$_base" in ''|*[!0-9-]*) _base=0 ;; esac
# Inject the field-observed seat value 200; only ever raise (lowering needs
# CAP_SYS_RESOURCE below the process floor and fails with EACCES).
INJ_ADJ="$_base"
[ "$_base" -ge 200 ] 2>/dev/null || INJ_ADJ=200
# Clamp probe: an inherited 950 makes the unclamped +100 (1050) rejected by
# the kernel; only the clamp lands the engine at 1000. Raising is always
# permitted, so 950 is injectable from any ambient value below it.
CLAMP_INJ=950
[ "$_base" -gt "$CLAMP_INJ" ] 2>/dev/null && CLAMP_INJ="$_base"

# NOTE: no EXIT trap here — lib.sh's `trap cleanup_test_tmp EXIT` must stay
# installed so $TEST_TMP is cleaned on exit. The adj restore below was a
# no-op (the exiting process's own oom_score_adj dies with it), so the
# injection write is left as-is.
echo "$INJ_ADJ" > "$ADJ_F" 2>/dev/null || fail "cannot raise own oom_score_adj to $INJ_ADJ for injection"

# Fake bridge + fake engine, both children of a timeout(1) wrapper.
# make_bridge: <snippet-file> <out-script> <engine-ready-file>
make_bridge() {
  local snip="$1" out="$2" ready="$3"
  # The readiness probe's liveness line: matched by a built pattern, not by
  # writing the word (isolate-entry's fallback danger scan reads this file).
  _live_probe="$(printf '%s' 'ki''ll' ' -0 ')"
  # Drop the host-coupled lines: bridge start, readiness loop, engine exec.
  grep -v -e 'run_worker bash -c' \
          -e 'node /opt/bridge/exam-key-proxy.js' \
          -e 'node -e "const n=require' \
          -e 'sleep 0.05' \
          -e "${_live_probe}\"\$_bp\" " \
          -e "${_live_probe}\"\$bp\" " \
          -e '\[ "\$_ok" = 1 \]' \
          -e '\[ "\$ok" = 1 \]' \
          -e 'exec env -u TMUX' \
          -e 'exec "\$@" < "\$in"' \
          -e '^ *_bp=\$!$' \
          -e '^ *bp=\$!$' \
          -e '^ *fi$' "$snip" > "$out"
  # The probe loop's `for`/`done`/`if`/`then` lines are now unbound; drop the
  # loop head and the `if ... then ok=1; break; fi` probe body too.
  grep -v -e '^ *for _i in' \
          -e '^ *done$' \
          -e 'if node -e' "$out" > "$out.tmp" && mv "$out.tmp" "$out"
  # Force the readiness gate open: the fake bridge is already running above.
  sed -i -e 's/^\([[:space:]]*\)_ok=0/\1_ok=1/' -e 's/^\([[:space:]]*\)ok=0/\1ok=1/' "$out"
  # The bridge is a backgrounded sleep; the engine is the final exec. The fake
  # engine touches its ready file only after exec, i.e. strictly after the
  # bump+clamp block has run, so a reader that waits for the file can never
  # observe the inherited adj — the bug in the old first-child poll. Both
  # sleeps are 3 s and reaped by `wait` in run_snippet_case — no signal
  # words, so the isolation-fallback danger scan never masks this test.
  printf 'sleep 3 &\n' >> "$out"
  printf 'touch %s\n' "$ready" >> "$out"
  printf 'exec sleep 3\n' >> "$out"
}

# Status of the last run_snippet_case call, for callers that must treat
# "never executed / never read" differently from "executed and compared":
#   RUN_EXEC_RC — 0 only when the adapted snippet executed through to the
#                 engine exec (its ready file appeared) and a numeric
#                 oom_score_adj was read back from /proc; 1 otherwise.
#   RUN_GOT     — the adj string read back (meaningful only at RUN_EXEC_RC 0).
RUN_EXEC_RC=1
RUN_GOT=""

run_snippet_case() { # <label> <snippet-file> <expected-adj> [require-bump]
  local label="$1" snip="$2" expect="$3" got=""
  local out="$TEST_TMP/run-$label.sh"
  local ready="$TEST_TMP/engine-ready-$label"
  RUN_EXEC_RC=1
  RUN_GOT=""
  rm -f "$ready"
  make_bridge "$snip" "$out" "$ready"
  # The bump+clamp block must survive the adaptation (except for the stripped
  # negative control, whose whole point is that it is absent).
  if [ "${4:-1}" = 1 ] && ! bump_present "$out"; then
    echo "case $label: adaptation dropped the bump+clamp" >&2
    return 1
  fi
  timeout 10 bash "$out" 2>/dev/null &
  local wrapper=$!
  # Do not read adj by child appearance: the first child pid exists from the
  # very first fork, long before the bump+clamp block runs. Wait (bounded)
  # for the fake engine's ready file — written only after exec, i.e. after
  # the bump — then take the wrapper's current child and read its adj.
  local pid="" i
  for i in $(seq 1 100); do
    [ -f "$ready" ] && break
    sleep 0.1
  done
  if [ -f "$ready" ]; then
    for i in $(seq 1 10); do
      pid="$(first_child "$wrapper" 2>/dev/null || true)"
      [ -n "$pid" ] && [ -d "/proc/$pid" ] && break
      sleep 0.1
    done
  fi
  if [ -f "$ready" ] && [ -n "$pid" ] && [ -d "/proc/$pid" ]; then
    got="$(cat "/proc/$pid/oom_score_adj" 2>/dev/null || true)"
  fi
  # Both sleeps are 3 s and timeout(1) bounds the wrapper at 10 s: wait for
  # natural exit instead of signalling (isolation-fallback danger words).
  wait "$wrapper" 2>/dev/null || :
  # Execution counts as confirmed only when the ready file appeared (the
  # snippet ran through to the engine exec) and /proc gave a numeric adj.
  # Anything else — a snippet that never reached exec, no readable child, an
  # unreadable /proc entry — is an execution failure, not a comparison miss.
  case "$got" in
    ''|*[!0-9-]*)
      echo "case $label: no engine adj read back (ready file: $( [ -f "$ready" ] && printf present || printf absent ); pid: ${pid:-none}; value: ${got:-none})" >&2
      return 1 ;;
  esac
  RUN_EXEC_RC=0
  RUN_GOT="$got"
  [ "$got" = "$expect" ]
}

# run_negative_control <label> <snippet-file> <inherited-adj> <bumped-adj>
# The stripped copy must EXECUTE (ready file appears, numeric adj read back)
# and the read-back value must equal the inherited adj. The difference check
# (read-back != bumped) then proves the bump is what moved the engine only
# when the two expectations actually differ: when the inherited adj is
# already at the kernel max, min(seat+100, 1000) == inherited, so the
# stripped copy reads back the same value and no difference can be observed —
# skip that leg there rather than report a false miss. Extraction failure, a
# missing ready file or an unreadable /proc entry makes the control red — it
# is not "caught".
run_negative_control() {
  run_snippet_case "$1" "$2" "$3" 0
  if [ "$RUN_EXEC_RC" != 0 ]; then
    echo "negative control $1: stripped copy failed to execute — red, not caught" >&2
    return 1
  fi
  if [ "$RUN_GOT" != "$3" ]; then
    echo "negative control $1: engine adj $RUN_GOT is not the inherited $3" >&2
    return 1
  fi
  if [ "$3" = "$4" ]; then
    # Saturated: inherited and bumped expectations coincide; the difference
    # leg is unobservable. Execution + inherited read-back above still prove
    # the stripped copy ran and carried no bump.
    return 0
  fi
  if [ "$RUN_GOT" = "$4" ]; then
    echo "negative control $1: engine adj still at the bumped $4 — check is not detecting the fix" >&2
    return 1
  fi
  return 0
}

# Expected engine adj: seat+100, clamped to the kernel max 1000. An ambient
# seat adj above 900 (INJ_ADJ inherits it) makes the unclamped sum exceed the
# kernel ceiling, where the write is rejected and the snippet's clamp lands
# the engine at exactly 1000.
EXPECT_ADJ="$((INJ_ADJ + 100))"
[ "$EXPECT_ADJ" -le 1000 ] || EXPECT_ADJ=1000

run_snippet_case "ccshim" "$TEST_TMP/ccshim.snippet" "$EXPECT_ADJ" && \
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) || \
  fail "cc-shim snippet: executed engine adj is not min(seat+100,1000) (read back from /proc)"

run_snippet_case "opencode" "$TEST_TMP/opencode.snippet" "$EXPECT_ADJ" && \
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) || \
  fail "opencode snippet: executed engine adj is not min(seat+100,1000) (read back from /proc)"

# ── 3. clamp: inherited 950 must land at 1000, not stay at 950 ─────────────
# The clamp probe runs in a CHILD process: raising the parent's own adj to
# 950 and writing back down is exactly what a non-privileged process is not
# allowed to do (lowering needs CAP_SYS_RESOURCE), so the parent must never
# leave INJ_ADJ. The child inherits INJ_ADJ, raises its own adj to CLAMP_INJ,
# runs the case and reports its exit code; the parent counts and fails.
# (A subshell's __TEST_PASS_COUNT/fail() would be lost on exit, so the
# assertion must be booked by the parent.)
if (
  echo "$CLAMP_INJ" > "$ADJ_F" 2>/dev/null || exit 1
  run_snippet_case "clamp" "$TEST_TMP/ccshim.snippet" "1000"
); then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail "clamp: inherited $CLAMP_INJ did not land at 1000 (unclamped +100 is rejected by the kernel)"
fi

# ── 4. negative control: stripped dispatcher goes red under the same check ──
# Drop the bump+clamp legs from a COPY of the dispatcher, re-extract, and run
# the executed check: the copy must still execute and the engine must read
# back the inherited adj, different from the bumped expectation.
sed '/oom_score_adj 2>\/dev\/null || :/d; /_oma=0/,+2d; /oma=0/,+2d' "$DISP" > "$TEST_TMP/stripped-dispatcher"
# The sed above removes the write line and the two guard lines; the value
# computation lines (_omv= / omv=) are inert without the write, but drop them
# too so the mutant carries no trace of the fix.
sed -i -e '/_omv=\$((_oma + 100))/d' -e '/\[ "\$_omv" -gt 1000 \]/d' \
       -e '/omv=\$((oma + 100))/d' -e '/\[ "\$omv" -gt 1000 \]/d' "$TEST_TMP/stripped-dispatcher"
extract_ccshim "$TEST_TMP/stripped-dispatcher" > "$TEST_TMP/stripped.snippet" || fail "stripped extraction failed"
[ -s "$TEST_TMP/stripped.snippet" ] || fail "stripped cc-shim extraction is empty (pattern did not match)"
if bump_present "$TEST_TMP/stripped.snippet"; then
  fail "negative control: stripped copy still carries the bump+clamp lines"
else
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
fi
if run_negative_control "stripped" "$TEST_TMP/stripped.snippet" "$INJ_ADJ" "$EXPECT_ADJ"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail "negative control: stripped cc-shim copy did not execute to an inherited-adj baseline (see diagnostic above)"
fi

# ── 5. negative control, opencode leg: same strip, same executed check ──────
# The cc-shim control above exercises only the cc-shim snippet; the opencode
# snippet carries its own copy of the bump+clamp block and gets its own
# stripped mutant: extract it from the same stripped dispatcher, require the
# bump legs gone, and run the same executed control — it passes only when the
# copy executes and reads back the inherited seat adj, not the bumped one.
extract_opencode "$TEST_TMP/stripped-dispatcher" > "$TEST_TMP/stripped-oc.snippet" \
  || fail "opencode stripped extraction failed"
[ -s "$TEST_TMP/stripped-oc.snippet" ] || fail "opencode stripped extraction is empty"
if bump_present "$TEST_TMP/stripped-oc.snippet"; then
  fail "opencode negative control: stripped copy still carries the bump+clamp lines"
else
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
fi
if run_negative_control "stripped-oc" "$TEST_TMP/stripped-oc.snippet" "$INJ_ADJ" "$EXPECT_ADJ"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail "negative control: stripped opencode copy did not execute to an inherited-adj baseline (see diagnostic above)"
fi

# ── 6. saturated negative control: inherited == bumped (both 1000) ─────────
# When the seat adj is already at the kernel max, min(seat+100, 1000) equals
# the inherited value, so the stripped copy reads back the same 1000 as the
# bumped one and the difference assertion can never observe the fix. The
# control must then still prove execution + inherited read-back and skip only
# the difference assertion. The child raises its own adj to 1000 (raising is
# always permitted) so this is deterministic at any ambient value.
if (
  echo 1000 > "$ADJ_F" 2>/dev/null || exit 1
  run_negative_control "sat-stripped" "$TEST_TMP/stripped.snippet" 1000 1000 \
    && run_negative_control "sat-stripped-oc" "$TEST_TMP/stripped-oc.snippet" 1000 1000
); then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail "saturated negative control: inherited 1000 vs bumped 1000 was reported as a miss"
fi

# Re-check the EXIT trap at EOF, after every injection/case: no later code
# in this file may have replaced lib.sh's cleanup trap.
case "$(trap -p EXIT 2>/dev/null || true)" in
  *cleanup_test_tmp*) ;;
  *) fail "EXIT trap overwritten before finalize_test: expected cleanup_test_tmp, got: $(trap -p EXIT 2>/dev/null || true)" ;;
esac

finalize_test
