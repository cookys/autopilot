#!/usr/bin/env bash
# hooks/tests/hookq-parity-samples.test.sh — scripts/hookq-parity.sh --samples mode, fully offline.
#
# Runs the parity script with a fake hookq binary and a fake (real, filesystem-level) daemon socket, so no
# Rust build and no guard daemon are needed. The script under test is copied into a scratch repo root
# together with a controlled hooks/echo-hook.js, so the node side and the fake hookq side produce
# predictable output: identical for case=match / case=fallback, mismatching for case=diff; the marker line
# `fleet-hook-ok v1 ...` (native_decided=yes) is emitted only when FLEET_HOOKQ_MARKER=1 is set — exactly the
# contract of the real fleet-hookq, which prints it under no other circumstance — and, when set, except for
# case=fallback. Sample corpora are built under TEST_TMP at run time — no sample file is committed to this repo.
#
# Negative control (evidence-discipline §58): a copy of the script has its comparison line patched to
# `if false` (report match unconditionally); the mismatch sample then loses both its DIFF line and the
# exit-1 — the signal the mismatch assertions below depend on — so those assertions are load-bearing, not
# vacuous. Three more fixed negative controls: a copy without the FLEET_HOOKQ_MARKER=1 export line collapses
# every run to native_decided=no (the fake hookq, like the real binary, stays silent without it), a copy
# without the companion check runs a companion-carrying sample half-fed and reports it a plain match, and a
# copy with the previous round's stale classification re-injected (a <base>.node.json recorded exit differing
# from the actual node exit pulls the sample out of total, no DIFF) turns the T17 corpus green again. Three
# more for this round: a copy without the node-side FLEET_HOOKQ_MARKER unset lets the sample env (T18) and,
# in legacy fixture mode, the caller env (T19) reach the node side (nodemarker exits 7 — both corpora red),
# the previous round's exact-name-only companion exclusion makes 01-a.v2.in.json a companion of 01-a and the
# T20 DIFF disappears, and the previous round's trim-based emptiness test marks the T21 `{ }` companions
# content again so nothing runs.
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
  if (c === 'nodemarker') {
    // node-side cleanliness probe: the parity script must never let FLEET_HOOKQ_MARKER reach the node side
    process.stdout.write('case=nodemarker\n');
    process.stderr.write('err-line\n');
    process.exit(process.env.FLEET_HOOKQ_MARKER !== undefined ? 7 : 0);
  }
  process.stdout.write('case=' + c + '\n');
  process.stderr.write('err-line\n');
  process.exit(0);
});
EOF

# Fake hookq: same output contract as echo-hook plus the native marker line on stderr — like the real
# fleet-hookq, the marker line is printed ONLY when FLEET_HOOKQ_MARKER=1 is set (the parity script must set
# it on the native side); case=fallback omits the marker even then (native_decided=no), case=diff mismatches
# and exits 1. The blockexit / deny / envprobe / caller-leak cases mirror echo-hook.js above — see the
# contract comment there. nodemarker: the fake hookq has the marker env by design, so it answers exit 0
# while echo-hook (which must not see the variable) also exits 0 — a script that leaks the export to the
# node side makes that pair DIFF. natblock is the one deliberate departure: byte-identical stdout/stderr
# but exit 2 where echo-hook's default path exits 0 — T17's recorded-exit drift sample rides on it.
cat >"$TEST_TMP/fake-hookq" <<'EOF'
#!/usr/bin/env node
const hook = process.argv[2];
let d = '';
process.stdin.on('data', (c) => { d += c; });
process.stdin.on('end', () => {
  let c = 'raw';
  try { const j = JSON.parse(d); if (typeof j.case === 'string') c = j.case; } catch (e) {}
  const marker = () => { if (process.env.FLEET_HOOKQ_MARKER === '1') process.stderr.write('fleet-hook-ok v1 ' + hook + ' native\n'); };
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
  if (c === 'natblock') { process.stdout.write('case=natblock\n'); process.stderr.write('err-line\n'); marker(); process.exit(2); }
  if (c === 'nodemarker') { process.stdout.write('case=nodemarker\n'); process.stderr.write('err-line\n'); marker(); process.exit(0); }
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
  "$CORPUS_ROOT/marker/samples-echo-hook" "$CORPUS_ROOT/comp/samples-echo-hook" \
  "$CORPUS_ROOT/recexit/samples-echo-hook" "$CORPUS_ROOT/empty" \
  "$CORPUS_ROOT/markerenv/samples-echo-hook" "$CORPUS_ROOT/v2/samples-echo-hook" \
  "$CORPUS_ROOT/wscomp/samples-echo-hook"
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
# marker corpus: native marker honored even though the caller's own FLEET_HOOKQ_MARKER is dropped by the
# hermeticity layer, and a node-side cleanliness probe (echo-hook exits 7 if it ever sees the variable)
mk_sample marker mk-match '{"payload":{"case":"match"}}'
mk_sample marker nodemarker '{"payload":{"case":"nodemarker"}}'
# companion corpus: <base>.<something>.json next to <base>.in.json — non-empty content is companion input
# (unsupported), empty object/array content is not (the sample runs)
mk_sample comp comp-full '{"payload":{"case":"match"}}'
printf '%s\n' '{"steps":[1,2]}' >"$CORPUS_ROOT/comp/samples-echo-hook/comp-full.tasks.json"
mk_sample comp comp-empty '{"payload":{"case":"match"}}'
printf '%s\n' '{}' >"$CORPUS_ROOT/comp/samples-echo-hook/comp-empty.tasks.json"
mk_sample comp comp-emptyarr '{"payload":{"case":"match"}}'
printf '%s\n' '[]' >"$CORPUS_ROOT/comp/samples-echo-hook/comp-emptyarr.env.json"
# recexit corpus: <base>.node.json files are ignored entirely — whatever they recorded at capture time, the
# run itself decides. st-x carries recorded exit 2 while the hook now exits 0 on the node side and the native
# side (natblock) exits 2: node behavior changed since capture and native did not follow — a plain DIFF.
mk_sample recexit st-x '{"payload":{"case":"natblock"}}'
printf '%s\n' '{"exit":2}' >"$CORPUS_ROOT/recexit/samples-echo-hook/st-x.node.json"
mk_sample recexit st-ok '{"payload":{"case":"match"}}'
printf '%s\n' '{"exit":0}' >"$CORPUS_ROOT/recexit/samples-echo-hook/st-ok.node.json"
mk_sample recexit st-status '{"payload":{"case":"match"}}'
printf '%s\n' '{"status":5}' >"$CORPUS_ROOT/recexit/samples-echo-hook/st-status.node.json"
mk_sample recexit st-nofield '{"payload":{"case":"match"}}'
printf '%s\n' '{"note":"no exit field here"}' >"$CORPUS_ROOT/recexit/samples-echo-hook/st-nofield.node.json"
# markerenv corpus: the sample's own env carries FLEET_HOOKQ_MARKER=1 — the native side re-sets it after the
# sample env anyway, the node side must unset it (echo-hook's nodemarker case exits 7 if it ever sees it)
mk_sample markerenv mk-env '{"payload":{"case":"nodemarker"},"env":{"FLEET_HOOKQ_MARKER":"1"}}'
# v2 corpus: 01-a.v2.in.json is a sample of its own, not a companion of 01-a — 01-a must run (and DIFF)
mk_sample v2 01-a '{"payload":{"case":"diff"}}'
mk_sample v2 01-a.v2 '{"payload":{"case":"match"}}'
# wscomp corpus: companions whose content is an empty object/array with insignificant whitespace still count
# as empty — `{ }` and a newline inside the brackets parse to {} / []
mk_sample wscomp w1 '{"payload":{"case":"match"}}'
printf '%s\n' '{ }' >"$CORPUS_ROOT/wscomp/samples-echo-hook/w1.tasks.json"
mk_sample wscomp w2 '{"payload":{"case":"match"}}'
printf '[\n]\n' >"$CORPUS_ROOT/wscomp/samples-echo-hook/w2.env.json"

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
# legacy mode runs the native side with FLEET_HOOKQ_MARKER=1 too, so native_decided>0 there as well
assert_eq "$(last_line "$out")" "total=2 diff=0 native_decided=1 blocked=0 unsupported=0 rejected=0" "T10: legacy mode also counts native-decided runs"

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

# --- T15: the native side runs with FLEET_HOOKQ_MARKER=1; the node side never sees that variable --------------
# The fake hookq, like the real fleet-hookq, prints its marker line only under FLEET_HOOKQ_MARKER=1 — so the
# native_decided=yes below is the script's own doing. The caller's own FLEET_HOOKQ_MARKER is dropped by the
# hermeticity layer on both sides (T12), and echo-hook's nodemarker case exits 7 should the variable ever
# reach the node side, so `0 0 yes` there pins: set by the script, native side only.
export FLEET_HOOKQ_MARKER=1
out=$(run_parity "$PAR" --samples "$CORPUS_ROOT/marker" 2>"$TEST_TMP/t15.err")
rc=$?
unset FLEET_HOOKQ_MARKER
assert_eq "$rc" 0 "T15: marker corpus exits 0"
assert_eq "$(last_line "$out")" "total=2 diff=0 native_decided=2 blocked=0 unsupported=0 rejected=0" "T15: both samples native-decided"
assert_contains "$out" "echo-hook mk-match 0 0 yes match" "T15: native marker line honored"
assert_contains "$out" "echo-hook nodemarker 0 0 yes match" "T15: the node side never sees FLEET_HOOKQ_MARKER"
# fixed negative control: without the marker export line the fake hookq (like the real binary) prints no
# marker line at all and every run collapses to native_decided=no
PAR_MK="$TEST_TMP/parity-root-mk"
cp -r "$PAR" "$PAR_MK"
sed '/NEGCTRL-MARKER/d' "$PAR/scripts/hookq-parity.sh" >"$PAR_MK/scripts/hookq-parity.sh"
out=$(run_parity "$PAR_MK" --samples "$CORPUS_ROOT/marker" 2>"$TEST_TMP/t15n.err")
rc=$?
assert_eq "$rc" 0 "T15 negative control: sans the export the runs still match (both sides punt alike)"
assert_contains "$out" "echo-hook mk-match 0 0 no match" "T15 negative control: sans the export native_decided collapses to no"
assert_contains "$(last_line "$out")" "native_decided=0" "T15 negative control: zero native-decided without the export"

# --- T16: a non-empty companion file makes the sample unsupported; empty {} / [] companions run normally ------
out=$(run_parity "$PAR" --samples "$CORPUS_ROOT/comp" 2>"$TEST_TMP/t16.err")
rc=$?
assert_eq "$rc" 0 "T16: companion corpus exits 0 (unsupported does not fail the run)"
assert_eq "$(last_line "$out")" "total=2 diff=0 native_decided=2 blocked=0 unsupported=1 rejected=0" "T16: comp-full stays out of total"
assert_contains "$out" "echo-hook comp-full unsupported" "T16: non-empty companion -> unsupported"
assert_contains "$(cat "$TEST_TMP/t16.err")" "companion: comp-full.tasks.json" "T16: the companion file is named in the detail"
assert_contains "$out" "echo-hook comp-empty 0 0 yes match" "T16: empty-object companion runs"
assert_contains "$out" "echo-hook comp-emptyarr 0 0 yes match" "T16: empty-array companion runs"
# fixed negative control: without the companion check the half-fed sample runs and reads as a plain match
PAR_CP="$TEST_TMP/parity-root-cp"
cp -r "$PAR" "$PAR_CP"
sed '/NEGCTRL-COMPANION/d' "$PAR/scripts/hookq-parity.sh" >"$PAR_CP/scripts/hookq-parity.sh"
out=$(run_parity "$PAR_CP" --samples "$CORPUS_ROOT/comp" 2>"$TEST_TMP/t16n.err")
rc=$?
assert_eq "$rc" 0 "T16 negative control: sabotaged script passes the corpus"
assert_contains "$out" "echo-hook comp-full 0 0 yes match" "T16 negative control: sans the check the half-fed sample runs"
assert_not_contains "$out" "comp-full unsupported" "T16 negative control: no unsupported verdict without the check"

# --- T17: a <base>.node.json recorded exit is ignored — the run itself decides, so recorded-exit drift --------
# (.node.json says exit 2, node now exits 0, native exits 2: node behavior changed since capture and the
# native side did not follow — exactly a real difference, reported as a plain DIFF that fails the run)
out=$(run_parity "$PAR" --samples "$CORPUS_ROOT/recexit" 2>"$TEST_TMP/t17.err")
rc=$?
assert_eq "$rc" 1 "T17: the recorded-exit drift runs as a real sample and its DIFF fails the run"
assert_eq "$(last_line "$out")" "total=4 diff=1 native_decided=4 blocked=0 unsupported=0 rejected=0" "T17: final line, no stale column"
assert_contains "$out" "echo-hook st-x 0 2 yes DIFF" "T17: recorded exit 2, node ran 0, native ran 2 -> DIFF"
assert_contains "$out" "echo-hook st-status 0 0 yes match" "T17: a recorded status field changes nothing"
assert_contains "$out" "echo-hook st-ok 0 0 yes match" "T17: a matching recorded exit runs normally"
assert_contains "$out" "echo-hook st-nofield 0 0 yes match" "T17: a .node.json without an integer field changes nothing"
assert_contains "$out" "hook=echo-hook ran=4 diff=1 native_decided=4 blocked=0 unsupported=0" "T17: per-hook subtotal"
# fixed negative control: with the previous round's stale classification re-injected, the drift sample is
# pulled out of total (no DIFF) and the corpus turns green — the assertions above are load-bearing
PAR_ST="$TEST_TMP/parity-root-stale"
cp -r "$PAR" "$PAR_ST"
# the old short-circuit: a recorded node exit differing from the actual one marks the sample stale, out of
# total, no DIFF (the recorded mode of prep.js is gone, so the JSON read is inline; the classification is
# the previous round's, verbatim in behavior)
cat >"$TEST_TMP/stale.block" <<'EOF'
  if [ "$kind" = sample ]; then
    rex=$(node -e 'let j;try{j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))}catch(e){process.exit(0)};if(j&&j.constructor===Object)for(const k of["exit","code","exit_code","status"])if(Number.isInteger(j[k])){process.stdout.write(String(j[k]))}process.exit(0)' "${fx%.in.json}.node.json" 2>/dev/null)
    if [ -n "$rex" ] && [ "$rex" != "$nexit" ]; then
      printf '%s %s stale\n' "$hook" "$sample" >"$res"
      printf 'stale\n' >"$res.meta"
      return 0
    fi
  fi
EOF
sed '/^  nexit=$(cat "$nout.node.code"); qexit=$(cat "$nout.native.code")$/r '"$TEST_TMP"'/stale.block' \
  "$PAR/scripts/hookq-parity.sh" |
  sed 's|^    unsupported)$|    stale) ;;\n    unsupported)|' \
    >"$PAR_ST/scripts/hookq-parity.sh"
out=$(run_parity "$PAR_ST" --samples "$CORPUS_ROOT/recexit" 2>"$TEST_TMP/t17n.err")
rc=$?
assert_eq "$rc" 0 "T17 negative control: the re-injected stale classification turns the corpus green"
assert_contains "$out" "echo-hook st-x stale" "T17 negative control: the drift sample is classified stale again"
assert_not_contains "$out" "echo-hook st-x 0 2" "T17 negative control: no DIFF line for the stale sample"
assert_contains "$(last_line "$out")" "total=2 diff=0" "T17 negative control: stale samples stay out of total"

# --- T18: the sample env's own FLEET_HOOKQ_MARKER=1 never reaches the node side --------------------------------
# The sample env is applied to both sides; the native side re-sets the marker after it, the node side unsets
# it. echo-hook's nodemarker case exits 7 the moment the node side sees the variable, so `0 0 yes` pins it.
out=$(run_parity "$PAR" --samples "$CORPUS_ROOT/markerenv" 2>"$TEST_TMP/t18.err")
rc=$?
assert_eq "$rc" 0 "T18: markerenv corpus exits 0"
assert_eq "$(last_line "$out")" "total=1 diff=0 native_decided=1 blocked=0 unsupported=0 rejected=0" "T18: final line"
assert_contains "$out" "echo-hook mk-env 0 0 yes match" "T18: the sample env's marker reaches the native side only"

# --- T19: legacy fixture mode — the caller's FLEET_HOOKQ_MARKER never reaches the node side either ------------
# Legacy mode has no drop_caller_env, so only the explicit unset keeps the caller's marker off the node side.
cp "$PAR/hooks/echo-hook.js" "$PAR/hooks/nm-hook.js"
FIX_NM="$PAR/hooks/tests/fixtures/hookq-parity/nm-hook"
mkdir -p "$FIX_NM"
printf '{"case":"nodemarker"}\n' >"$FIX_NM/m1.json"
export FLEET_HOOKQ_MARKER=1
out=$(run_parity "$PAR" nm-hook 2>"$TEST_TMP/t19.err")
rc=$?
unset FLEET_HOOKQ_MARKER
assert_eq "$rc" 0 "T19: legacy mode with the caller's FLEET_HOOKQ_MARKER exported exits 0"
assert_contains "$out" "nm-hook m1 0 0 yes match" "T19: legacy mode node side does not see the caller's marker"
# fixed negative control: without the node-side unset the sample env (T18) and, in legacy fixture mode, the
# caller env (T19) reach the node side; nodemarker then exits 7 where the native side exits 0 — both go red
PAR_MU="$TEST_TMP/parity-root-mu"
cp -r "$PAR" "$PAR_MU"
sed 's/; else unset FLEET_HOOKQ_MARKER//' "$PAR/scripts/hookq-parity.sh" >"$PAR_MU/scripts/hookq-parity.sh"
out=$(run_parity "$PAR_MU" --samples "$CORPUS_ROOT/markerenv" 2>"$TEST_TMP/t18n.err")
rc=$?
assert_eq "$rc" 1 "T18 negative control: sans the unset the sample env's marker leaks to the node side"
assert_contains "$out" "echo-hook mk-env 7 0 yes DIFF" "T18 negative control: the node side saw the marker and exited 7"
export FLEET_HOOKQ_MARKER=1
out=$(run_parity "$PAR_MU" nm-hook 2>"$TEST_TMP/t19n.err")
rc=$?
unset FLEET_HOOKQ_MARKER
assert_eq "$rc" 1 "T19 negative control: sans the unset the caller's marker leaks to the legacy node side"
assert_contains "$out" "nm-hook m1 7 0 yes DIFF" "T19 negative control: the node side saw the marker and exited 7"

# --- T20: another sample's input is not a companion — 01-a.v2.in.json must not stop 01-a from running ----------
out=$(run_parity "$PAR" --samples "$CORPUS_ROOT/v2" 2>"$TEST_TMP/t20.err")
rc=$?
assert_eq "$rc" 1 "T20: 01-a runs and its DIFF fails the run"
assert_eq "$(last_line "$out")" "total=2 diff=1 native_decided=2 blocked=0 unsupported=0 rejected=0" "T20: both samples ran"
assert_contains "$out" "echo-hook 01-a 0 1 yes DIFF" "T20: 01-a ran and DIFFs"
assert_contains "$out" "echo-hook 01-a.v2 0 0 yes match" "T20: 01-a.v2 ran and matches"
# fixed negative control: the previous round's filter (only the exactly-named .in.json/.node.json excluded)
# makes 01-a.v2.in.json a companion of 01-a — 01-a stops running and the DIFF disappears
PAR_V2="$TEST_TMP/parity-root-v2"
cp -r "$PAR" "$PAR_V2"
sed -e "s/!n.endsWith('.in.json')/n !== stem + '.in.json'/" \
  -e "s/!n.endsWith('.node.json')/n !== stem + '.node.json'/" \
  "$PAR/scripts/hookq-parity.sh" >"$PAR_V2/scripts/hookq-parity.sh"
out=$(run_parity "$PAR_V2" --samples "$CORPUS_ROOT/v2" 2>"$TEST_TMP/t20n.err")
rc=$?
assert_eq "$rc" 0 "T20 negative control: the old exact-name filter turns the corpus green"
assert_contains "$out" "echo-hook 01-a unsupported" "T20 negative control: 01-a is back to unsupported (companion 01-a.v2.in.json)"
assert_not_contains "$out" "echo-hook 01-a 0 1" "T20 negative control: no DIFF line for 01-a"

# --- T21: companions whose empty object/array carries whitespace still count as empty --------------------------
out=$(run_parity "$PAR" --samples "$CORPUS_ROOT/wscomp" 2>"$TEST_TMP/t21.err")
rc=$?
assert_eq "$rc" 0 "T21: wscomp corpus exits 0"
assert_eq "$(last_line "$out")" "total=2 diff=0 native_decided=2 blocked=0 unsupported=0 rejected=0" "T21: both samples ran"
assert_contains "$out" "echo-hook w1 0 0 yes match" "T21: a { } companion is empty"
assert_contains "$out" "echo-hook w2 0 0 yes match" "T21: a bracket-newline-bracket companion is empty"
# fixed negative control: the previous round's trim-based emptiness test (`{ }` != `{}`) marks both samples
# unsupported again and nothing runs
PAR_EM="$TEST_TMP/parity-root-empty"
cp -r "$PAR" "$PAR_EM"
sed "s/const empty = jsonEmpty(t);/const empty = t.trim() === '{}' || t.trim() === '[]';/" \
  "$PAR/scripts/hookq-parity.sh" >"$PAR_EM/scripts/hookq-parity.sh"
out=$(run_parity "$PAR_EM" --samples "$CORPUS_ROOT/wscomp" 2>"$TEST_TMP/t21n.err")
rc=$?
assert_eq "$rc" 1 "T21 negative control: the old trim test leaves nothing runnable (zero ran -> exit 1)"
assert_contains "$out" "echo-hook w1 unsupported" "T21 negative control: the { } companion is content again"
assert_contains "$out" "echo-hook w2 unsupported" "T21 negative control: the bracket-newline-bracket companion is content again"

kill "$SOCK_PID" 2>/dev/null || true
rm -f "$SOCK"
finalize_test
