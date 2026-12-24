#!/usr/bin/env bash
# hooks/tests/hookq-parity-samples.test.sh — scripts/hookq-parity.sh --samples mode, fully offline.
#
# Runs the parity script with a fake hookq binary and a fake (real, filesystem-level) daemon socket, so no
# Rust build and no guard daemon are needed. The script under test is copied into a scratch repo root
# together with a controlled hooks/echo-hook.js, so the node side and the fake hookq side produce
# predictable output: identical for case=match / case=fallback, mismatching for case=diff; the marker line
# `fleet-hook-ok v1 ...` (native_decided=yes) is emitted except for case=fallback. Sample corpora are built
# under TEST_TMP at run time — no sample file is committed to this repo.
#
# Negative control (evidence-discipline §58): a copy of the script has its comparison line patched to
# `if false` (report match unconditionally); the mismatch sample then loses both its DIFF line and the
# exit-1 — the signal the mismatch assertions below depend on — so those assertions are load-bearing, not
# vacuous.
ORIG_TMPDIR="${TMPDIR:-/tmp}" # lib.sh re-exports TMPDIR to a deep per-test dir; the socket needs a short path
. "$(dirname "$0")/lib.sh"

PAR="$TEST_TMP/parity-root"
mkdir -p "$PAR/scripts" "$PAR/hooks"
cp "$REPO_ROOT/scripts/hookq-parity.sh" "$PAR/scripts/hookq-parity.sh"

# Controlled hook: prints case=<case> on stdout, err-line on stderr, exit 0.
# Extra cases shared with the fake hookq below (both sides must stay byte-identical per case, modulo the
# native marker line, or every run would read as DIFF):
#   case=blockexit  exit 2 (the parity script counts a hook exit 2 as blocked)
#   case=deny       stdout is a JSON object with hookSpecificOutput.permissionDecision=deny
#   case=envprobe   exit 0 only when PROBE_SANDBOX_ENV=inside reached the hook via the sample env, else 3
#   caller leak     when AUTOPILOT_PROBE_LEAK or FLEET_PROBE_LEAK is visible, print the seen values and exit 2 —
#                   T12 uses the exit codes in the summary line to prove neither side sees the caller's env
cat >"$PAR/hooks/echo-hook.js" <<'EOF'
let d = '';
process.stdin.on('data', (c) => { d += c; });
process.stdin.on('end', () => {
  let c = 'raw';
  try { const j = JSON.parse(d); if (typeof j.case === 'string') c = j.case; } catch (e) {}
  if (process.env.AUTOPILOT_PROBE_LEAK !== undefined || process.env.FLEET_PROBE_LEAK !== undefined) {
    process.stdout.write('leak AUTOPILOT_PROBE_LEAK=' + (process.env.AUTOPILOT_PROBE_LEAK ?? '') +
      ' FLEET_PROBE_LEAK=' + (process.env.FLEET_PROBE_LEAK ?? '') + '\n');
    process.stderr.write('err-line\n');
    process.exit(2);
  }
  if (c === 'blockexit') { process.stdout.write('case=blockexit\n'); process.stderr.write('err-line\n'); process.exit(2); }
  if (c === 'deny') {
    process.stdout.write('{"hookSpecificOutput":{"permissionDecision":"deny"}}\n');
    process.stderr.write('err-line\n');
    process.exit(0);
  }
  if (c === 'envprobe') {
    const ok = process.env.PROBE_SANDBOX_ENV === 'inside';
    process.stdout.write('case=envprobe env=' + (ok ? 'inside' : 'missing') + '\n');
    process.stderr.write('err-line\n');
    process.exit(ok ? 0 : 3);
  }
  process.stdout.write('case=' + c + '\n');
  process.stderr.write('err-line\n');
  process.exit(0);
});
EOF

# Fake hookq: same output contract as echo-hook plus the native marker line on stderr (native_decided=yes);
# case=fallback omits the marker (native_decided=no), case=diff mismatches and exits 1. The blockexit / deny /
# envprobe / caller-leak cases mirror echo-hook.js above — see the contract comment there.
cat >"$TEST_TMP/fake-hookq" <<'EOF'
#!/usr/bin/env node
const hook = process.argv[2];
let d = '';
process.stdin.on('data', (c) => { d += c; });
process.stdin.on('end', () => {
  let c = 'raw';
  try { const j = JSON.parse(d); if (typeof j.case === 'string') c = j.case; } catch (e) {}
  const marker = () => process.stderr.write('fleet-hook-ok v1 ' + hook + ' native\n');
  if (process.env.AUTOPILOT_PROBE_LEAK !== undefined || process.env.FLEET_PROBE_LEAK !== undefined) {
    process.stdout.write('leak AUTOPILOT_PROBE_LEAK=' + (process.env.AUTOPILOT_PROBE_LEAK ?? '') +
      ' FLEET_PROBE_LEAK=' + (process.env.FLEET_PROBE_LEAK ?? '') + '\n');
    process.stderr.write('err-line\n');
    marker();
    process.exit(2);
  }
  if (c === 'blockexit') { process.stdout.write('case=blockexit\n'); process.stderr.write('err-line\n'); marker(); process.exit(2); }
  if (c === 'deny') {
    process.stdout.write('{"hookSpecificOutput":{"permissionDecision":"deny"}}\n');
    process.stderr.write('err-line\n');
    marker();
    process.exit(0);
  }
  if (c === 'envprobe') {
    const ok = process.env.PROBE_SANDBOX_ENV === 'inside';
    process.stdout.write('case=envprobe env=' + (ok ? 'inside' : 'missing') + '\n');
    process.stderr.write('err-line\n');
    marker();
    process.exit(ok ? 0 : 3);
  }
  if (c === 'diff') {
    process.stdout.write('case=MISMATCH\n');
    process.stderr.write('err-line\n');
    marker();
    process.exit(1);
  }
  process.stdout.write('case=' + c + '\n');
  process.stderr.write('err-line\n');
  if (c !== 'fallback') marker();
  process.exit(0);
});
EOF
chmod +x "$TEST_TMP/fake-hookq"

# Fake daemon socket: a real unix socket file at the path the parity script resolves with [ -S ]. Unix socket
# paths are capped at ~108 bytes, so bind at the shortest writable candidate root, not under TEST_TMP (which
# nests deep). The listener self-terminates once the socket file disappears (lib.sh removes the tmp roots on
# exit) or after 10 min.
SOCK=
for cand in "$ORIG_TMPDIR" "$TEST_TMP" /tmp; do
  [ -n "$cand" ] && [ -w "$cand" ] || continue
  p="$cand/hqp.$$.sock"
  [ ${#p} -lt 105 ] || continue # unix socket paths cap at 107 bytes
  SOCK="$p"
  break
done
[ -n "$SOCK" ] || fail "T0: no short writable path for the fake daemon socket"
node -e 'const n=require("net"),f=require("fs");const p=process.argv[1];try{f.unlinkSync(p)}catch(e){};const s=n.createServer();s.listen(p,()=>{});const deadline=Date.now()+600000;const t=setInterval(()=>{if(!f.existsSync(p)||Date.now()>deadline){clearInterval(t);try{s.close()}catch(e){}process.exit(0)}},250)' "$SOCK" &
SOCK_PID=$!
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do [ -S "$SOCK" ] && break; sleep 0.1; done
[ -S "$SOCK" ] || fail "T0: fake daemon socket never appeared at $SOCK"

mk_sample() { # mk_sample <corpus> <name> <json-body> [hook-group]
  printf '%s\n' "$3" >"$CORPUS_ROOT/$1/samples-${4:-echo-hook}/$2.in.json"
}

CORPUS_ROOT="$TEST_TMP/corpora"
mkdir -p "$CORPUS_ROOT/main/samples-echo-hook" "$CORPUS_ROOT/ok/samples-echo-hook" \
  "$CORPUS_ROOT/reject/samples-echo-hook" "$CORPUS_ROOT/unsup/samples-echo-hook" \
  "$CORPUS_ROOT/ten/samples-echo-hook" "$CORPUS_ROOT/ghost/samples-echo-hook" \
  "$CORPUS_ROOT/ghost/samples-ghost-hook" \
  "$CORPUS_ROOT/fb/samples-echo-hook" "$CORPUS_ROOT/envleak/samples-echo-hook" \
  "$CORPUS_ROOT/home/samples-echo-hook" "$CORPUS_ROOT/blocked/samples-echo-hook" \
  "$CORPUS_ROOT/empty"
mk_sample main 01-match '{"payload":{"case":"match"}}'
mk_sample main 02-diff '{"payload":{"case":"diff"}}'
mk_sample main 03-fallback '{"payload":{"case":"fallback"}}'
mk_sample ok a1 '{"payload":{"case":"match"}}'
mk_sample unsup a1 '{"payload":{"case":"match"}}'
mk_sample unsup a2 '{"payload":{"case":"match"},"now_ms":12}'
mk_sample reject esc '{"payload":{"case":"match"},"files":{"{{SB}}/../../hookq-parity-escape-probe.txt":"pwned"}}'
mk_sample reject inside '{"payload":{"case":"match"},"files":{"{{SB}}/repo/inside.txt":"hi"}}'
for i in 1 2 3 4 5 6 7 8 9 10; do mk_sample ten "$(printf 's%02d' "$i")" '{"payload":{"case":"match"}}'; done
mk_sample ghost g1 '{"payload":{"case":"match"}}' ghost-hook
mk_sample ghost a1 '{"payload":{"case":"match"}}'
mk_sample ghost a1 '{"payload":{"case":"match"}}'
mk_sample fb f1 '{"payload":{"case":"fallback"}}'
mk_sample envleak leakprobe '{"payload":{"case":"match"}}'
mk_sample envleak envprobe '{"payload":{"case":"envprobe"},"env":{"PROBE_SANDBOX_ENV":"inside"}}'
mk_sample home outside '{"payload":{"case":"match"},"env":{"HOME":"{{SB}}/../../hqp-home-probe"}}'
mk_sample home inside '{"payload":{"case":"match"},"env":{"HOME":"{{SB}}/home"}}'
mk_sample blocked b1-exit2 '{"payload":{"case":"blockexit"}}'
mk_sample blocked b2-deny '{"payload":{"case":"deny"}}'
mk_sample blocked b3-allow '{"payload":{"case":"match"}}'

# run_parity <root> <args...> — runs the script under test with the fake binary/socket; stdout on stdout
run_parity() {
  local par=$1
  shift
  (
    cd "$TEST_TMP" || exit 97
    FLEET_HOOKQ_BIN="$TEST_TMP/fake-hookq" FLEET_GUARDD_SOCKET="$SOCK" TMPDIR="$TEST_TMP" \
      bash "$par/scripts/hookq-parity.sh" "$@"
  )
}

last_line() { printf '%s\n' "$1" | tail -n 1; }

# --- T1: one matching + one mismatching sample: counts right, exit 1 on the mismatch -----------------------
# Format note (01M9V94HT5PSXH5PH9X1P428SF): the subtotal and total lines gained blocked=<n> before
# unsupported=<n> (old: ... native_decided=<n> unsupported=<n> ...); the assertions below pin the new format.
out=$(run_parity "$PAR" --samples "$CORPUS_ROOT/main" 2>"$TEST_TMP/t1.err")
rc=$?
assert_eq "$rc" 1 "T1: mismatch corpus exits 1"
assert_eq "$(last_line "$out")" "total=3 diff=1 native_decided=2 blocked=0 unsupported=0 rejected=0" "T1: final line"
assert_contains "$out" "echo-hook 01-match 0 0 yes match" "T1: match sample agrees, native decided"
assert_contains "$out" "echo-hook 02-diff 0 1 yes DIFF" "T1: diff sample disagrees"
assert_contains "$out" "echo-hook 03-fallback 0 0 no match" "T1: fallback sample agrees, native punted"
assert_contains "$out" "hook=echo-hook ran=3 diff=1 native_decided=2 blocked=0 unsupported=0" "T1: per-hook subtotal"
assert_contains "$out" "hook=echo-hook ran=" "T1: subtotal carries the hook name"

out=$(run_parity "$PAR" --samples "$CORPUS_ROOT/ok" 2>"$TEST_TMP/t1b.err")
rc=$?
assert_eq "$rc" 0 "T1b: all-match corpus exits 0"
assert_eq "$(last_line "$out")" "total=1 diff=0 native_decided=1 blocked=0 unsupported=0 rejected=0" "T1b: final line"

# --- T2: an unsupported key records unsupported and stays out of total -------------------------------------
out=$(run_parity "$PAR" --samples "$CORPUS_ROOT/unsup" 2>"$TEST_TMP/t2.err")
rc=$?
assert_eq "$rc" 0 "T2: unsupported sample alone does not fail the run"
assert_eq "$(last_line "$out")" "total=1 diff=0 native_decided=1 blocked=0 unsupported=1 rejected=0" "T2: unsupported out of total"
assert_contains "$out" "a2 unsupported" "T2: unsupported sample line"
assert_contains "$out" "hook=echo-hook ran=1 diff=0 native_decided=1 blocked=0 unsupported=1" "T2: per-hook unsupported"

# --- T3: files escaping the sandbox is rejected, exit 1, nothing written outside the sandbox ----------------
probe="$TEST_TMP/hookq-parity-escape-probe.txt"
rm -f "$probe"
out=$(run_parity "$PAR" --samples "$CORPUS_ROOT/reject" 2>"$TEST_TMP/t3.err")
rc=$?
assert_eq "$rc" 1 "T3: rejected sample fails the run"
assert_eq "$(last_line "$out")" "total=1 diff=0 native_decided=1 blocked=0 unsupported=0 rejected=1" "T3: rejected out of total"
assert_contains "$out" "esc rejected" "T3: rejected sample line"
assert_file_absent "$probe" "T3: no file created outside the sandbox"
assert_not_contains "$out" "inside rejected" "T3: inside-sandbox files path is fine"

# --- T4: --require-native counts only native_decided=yes into total, rest is fallback ------------------------
out=$(run_parity "$PAR" --samples "$CORPUS_ROOT/main" --require-native 2>"$TEST_TMP/t4.err")
rc=$?
assert_eq "$rc" 1 "T4: diff still fails the run with --require-native"
assert_eq "$(last_line "$out")" "total=2 diff=1 native_decided=2 blocked=0 unsupported=0 rejected=0 fallback=1" "T4: fallback listed separately"

# --- T5: --max-per-hook 3 over 10+1 samples runs 3, spread evenly over the sort, not the first 3 -------------
out=$(run_parity "$PAR" --samples "$CORPUS_ROOT/ten" --max-per-hook 3 2>"$TEST_TMP/t5.err")
rc=$?
assert_eq "$rc" 0 "T5: max-per-hook run exits 0"
assert_eq "$(last_line "$out")" "total=3 diff=0 native_decided=3 blocked=0 unsupported=0 rejected=0" "T5: exactly 3 ran"
assert_contains "$out" "echo-hook s01 0 0 yes match" "T5: first pick is the first sorted sample"
assert_contains "$out" "echo-hook s04 0 0 yes match" "T5: second pick is mid-list, not s02"
assert_contains "$out" "echo-hook s07 0 0 yes match" "T5: third pick is past mid-list"
assert_not_contains "$out" "echo-hook s02 " "T5: s02 not picked"
assert_not_contains "$out" "echo-hook s03 " "T5: s03 not picked"
assert_not_contains "$out" "echo-hook s10 " "T5: s10 not picked"

# --- T6: empty samples dir -> nothing ran -> exit 1 ----------------------------------------------------------
out=$(run_parity "$PAR" --samples "$CORPUS_ROOT/empty" 2>"$TEST_TMP/t6.err")
rc=$?
assert_eq "$rc" 1 "T6: empty corpus exits 1"
assert_eq "$(last_line "$out")" "total=0 diff=0 native_decided=0 blocked=0 unsupported=0 rejected=0" "T6: zero totals"

# --- T7: --jobs 4 and --jobs 1 produce byte-identical output --------------------------------------------------
run_parity "$PAR" --samples "$CORPUS_ROOT/main" --jobs 4 >"$TEST_TMP/j4.out" 2>"$TEST_TMP/j4.err"
run_parity "$PAR" --samples "$CORPUS_ROOT/main" --jobs 1 >"$TEST_TMP/j1.out" 2>"$TEST_TMP/j1.err"
cmp -s "$TEST_TMP/j4.out" "$TEST_TMP/j1.out"
assert_eq "$?" 0 "T7: stdout byte-identical across --jobs 4 and --jobs 1"
cmp -s "$TEST_TMP/j4.err" "$TEST_TMP/j1.err"
assert_eq "$?" 0 "T7: stderr byte-identical across --jobs 4 and --jobs 1"

# --- T8: fixed negative control — comparison patched to always-match loses the DIFF/exit-1 signal -------------
PAR_SAB="$TEST_TMP/parity-root-sab"
cp -r "$PAR" "$PAR_SAB"
sed 's/^    verdict=DIFF$/    verdict=match/' "$PAR/scripts/hookq-parity.sh" >"$PAR_SAB/scripts/hookq-parity.sh"
out=$(run_parity "$PAR_SAB" --samples "$CORPUS_ROOT/main" 2>"$TEST_TMP/t8.err")
rc=$?
assert_eq "$rc" 0 "T8: sabotaged script reports success where T1 saw a failure"
assert_contains "$out" "echo-hook 02-diff 0 1 yes match" "T8: sabotaged script calls the mismatch a match"
assert_not_contains "$out" " DIFF" "T8: sabotaged script never reports DIFF"
assert_contains "$(last_line "$out")" "total=3 diff=0" "T8: sabotaged script hides the diff count"

# --- T9: hook group without hooks/<hook>.js is no_node_hook and does not run ----------------------------------
out=$(run_parity "$PAR" --samples "$CORPUS_ROOT/ghost" 2>"$TEST_TMP/t9.err")
rc=$?
assert_eq "$rc" 0 "T9: ghost group does not fail the run (its echo-hook sibling ran)"
assert_contains "$out" "hook=ghost-hook no_node_hook" "T9: no_node_hook subtotal line"
assert_not_contains "$out" "ghost-hook g1" "T9: ghost hook sample not run"
assert_eq "$(last_line "$out")" "total=1 diff=0 native_decided=1 blocked=0 unsupported=0 rejected=0" "T9: only echo-hook counted"

# --- T10: without the new options the output format is unchanged (last line starts with total=) ---------------
FIX="$PAR/hooks/tests/fixtures/hookq-parity/echo-hook"
mkdir -p "$FIX"
printf '{"case":"match","_setup":"true"}\n' >"$FIX/l1.json"
printf '{"case":"fallback"}\n' >"$FIX/l2.json"
out=$(run_parity "$PAR" echo-hook 2>"$TEST_TMP/t10.err")
rc=$?
assert_eq "$rc" 0 "T10: legacy fixture mode still works (incl. _setup)"
assert_contains "$out" "echo-hook l1 0 0 yes match" "T10: legacy fixture run line"
assert_contains "$out" "echo-hook l2 0 0 no match" "T10: legacy fixture, native punted"
last=$(last_line "$out")
case "$last" in
  total=*) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;;
  *) fail "T10: last line does not start with total=: $last" ;;
esac
# subtotal now carries blocked=<n> (old format ended at ... native_decided=<n> unsupported=<n>)
assert_contains "$out" "hook=echo-hook ran=2 diff=0 native_decided=1 blocked=0 unsupported=0" "T10: per-hook subtotal present"

# --- T11: --require-native with zero native-decided samples is red, not a silent pass -------------------------
out=$(run_parity "$PAR" --samples "$CORPUS_ROOT/fb" --require-native 2>"$TEST_TMP/t11.err")
rc=$?
assert_eq "$rc" 1 "T11: --require-native with every run punted back to node exits 1"
assert_eq "$(last_line "$out")" "total=0 diff=0 native_decided=0 blocked=0 unsupported=0 rejected=0 fallback=1" "T11: zero native-decided -> total=0, fallback=1"
# fixed negative control: without the zero-native check the same all-fallback run passes (rc 0), so the
# exit-1 assertion above is load-bearing
PAR_RN="$TEST_TMP/parity-root-rn"
cp -r "$PAR" "$PAR_RN"
sed '/NEGCTRL-REQNATIVE/d' "$PAR/scripts/hookq-parity.sh" >"$PAR_RN/scripts/hookq-parity.sh"
out=$(run_parity "$PAR_RN" --samples "$CORPUS_ROOT/fb" --require-native 2>"$TEST_TMP/t11n.err")
rc=$?
assert_eq "$rc" 0 "T11 negative control: sans the zero-native check the all-fallback run goes green"

# --- T12: --samples mode is hermetic — caller FLEET_*/AUTOPILOT_* env never reaches the hooks ------------------
# The fake hook/hookq exit 2 when they can still see AUTOPILOT_PROBE_LEAK/FLEET_PROBE_LEAK, so the `0 0`
# exit pair in the summary line proves BOTH sides lost the caller's vars; case=envprobe exits 3 unless the
# sample's own env (PROBE_SANDBOX_ENV=inside) arrived, so `0 0` there proves the sample env still lands.
export AUTOPILOT_PROBE_LEAK=1 FLEET_PROBE_LEAK=1
out=$(run_parity "$PAR" --samples "$CORPUS_ROOT/envleak" 2>"$TEST_TMP/t12.err")
rc=$?
unset AUTOPILOT_PROBE_LEAK FLEET_PROBE_LEAK
assert_eq "$rc" 0 "T12: envleak corpus exits 0"
assert_contains "$out" "echo-hook leakprobe 0 0 yes match" "T12: neither side sees the caller's leak probes"
assert_contains "$out" "echo-hook envprobe 0 0 yes match" "T12: the sample's own env var reaches both sides"
# fixed negative control: without the drop_caller_env body the caller probes leak into both sides and the
# hooks exit 2 — the T12 assertions go red
PAR_ENV="$TEST_TMP/parity-root-env"
cp -r "$PAR" "$PAR_ENV"
sed '/compgen -v/d' "$PAR/scripts/hookq-parity.sh" >"$PAR_ENV/scripts/hookq-parity.sh"
export AUTOPILOT_PROBE_LEAK=1 FLEET_PROBE_LEAK=1
out=$(run_parity "$PAR_ENV" --samples "$CORPUS_ROOT/envleak" 2>"$TEST_TMP/t12n.err")
rc=$?
unset AUTOPILOT_PROBE_LEAK FLEET_PROBE_LEAK
assert_eq "$rc" 0 "T12 negative control: leaky script still matches (both sides leak alike)"
assert_contains "$out" "echo-hook leakprobe 2 2 yes match" "T12 negative control: sans the unset both sides see the caller's probes"

# --- T13: a sample env HOME resolving outside the sandbox is rejected ------------------------------------------
out=$(run_parity "$PAR" --samples "$CORPUS_ROOT/home" 2>"$TEST_TMP/t13.err")
rc=$?
assert_eq "$rc" 1 "T13: env HOME outside the sandbox fails the run"
assert_eq "$(last_line "$out")" "total=1 diff=0 native_decided=1 blocked=0 unsupported=0 rejected=1" "T13: rejected out of total"
assert_contains "$out" "outside rejected" "T13: outside-HOME sample line"
assert_not_contains "$out" "inside rejected" "T13: inside-sandbox HOME runs fine"

# --- T14: blocked=<n> counts node-side blocks (exit 2 or permissionDecision deny), not the allow ---------------
out=$(run_parity "$PAR" --samples "$CORPUS_ROOT/blocked" 2>"$TEST_TMP/t14.err")
rc=$?
assert_eq "$rc" 0 "T14: blocked corpus itself passes (blocks are not diffs)"
assert_eq "$(last_line "$out")" "total=3 diff=0 native_decided=3 blocked=2 unsupported=0 rejected=0" "T14: blocked=2 (exit-2 + deny), allow not counted"
assert_contains "$out" "echo-hook b1-exit2 2 2 yes match" "T14: exit-2 block ran, sides agree"
assert_contains "$out" "echo-hook b2-deny 0 0 yes match" "T14: permissionDecision-deny block ran, sides agree"
assert_contains "$out" "hook=echo-hook ran=3 diff=0 native_decided=3 blocked=2 unsupported=0" "T14: per-hook blocked subtotal"

kill "$SOCK_PID" 2>/dev/null || true
rm -f "$SOCK"
finalize_test
