#!/usr/bin/env bash
# Detached setsid workers must not keep the caller's stderr pipe open.
# The extra HETERO_ORIG_STDERR dup is not FD_CLOEXEC, so the launcher
# closes it inside the setsid bash -c, and self re-execs close it first.
. "$(dirname "$0")/lib.sh"

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
MIRROR="$REPO_ROOT/platforms/codex/plugin/scripts/dispatch-hetero.sh"
CLOSE='[ -n "${HETERO_ORIG_STDERR:-}" ] && exec {HETERO_ORIG_STDERR}>&-'

for f in "$SCRIPT" "$MIRROR"; do
  assert_contains "$(cat "$f")" "$CLOSE" "$(basename "$(dirname "$(dirname "$f")")")/$(basename "$f") closes orig stderr"
done

# The two detached_main launchers close before IN_DETACHED_CHILD.
# Each self re-exec closes on the line above. Watchdog setsid lines are unrelated.
node -e '
const fs = require("fs");
const close = process.argv[1];
for (const file of process.argv.slice(2)) {
  const lines = fs.readFileSync(file, "utf8").split("\n");
  const launchers = lines.filter(l => l.includes("setsid bash -c") && l.includes("detached_main"));
  if (launchers.length !== 2) {
    console.error("expected two detached launchers", file, launchers.length);
    process.exit(1);
  }
  for (const line of launchers) {
    if (!line.includes(close) || line.indexOf(close) > line.indexOf("IN_DETACHED_CHILD")) {
      console.error("setsid launcher missing close-first", file);
      process.exit(1);
    }
  }
  const reexecs = [];
  lines.forEach((l, i) => { if (/exec "\$0"/.test(l)) reexecs.push(i); });
  if (reexecs.length < 3) {
    console.error("expected re-execs", file, reexecs.length);
    process.exit(1);
  }
  for (const i of reexecs) {
    if ((lines[i - 1] || "").trim() !== close) {
      console.error("re-exec without close", file, i + 1);
      process.exit(1);
    }
  }
}
' "$CLOSE" "$SCRIPT" "$MIRROR" || fail "close sits on setsid and re-exec"

# Live: setsid child that runs the close must not still hold the stderr dup.
# The same child without the close still has that fd (negative control).
FDNUM="$TEST_TMP/fdnum"
WITH="$TEST_TMP/fd-with.txt"
WITHOUT="$TEST_TMP/fd-without.txt"
cat > "$TEST_TMP/parent.sh" <<'EOF'
#!/usr/bin/env bash
exec {HETERO_ORIG_STDERR}>&2
export HETERO_ORIG_STDERR
printf '%s\n' "$HETERO_ORIG_STDERR" > "$1"
if [ "$2" = with ]; then
  setsid bash -c '[ -n "${HETERO_ORIG_STDERR:-}" ] && exec {HETERO_ORIG_STDERR}>&-; ls -l /proc/self/fd > "$1"' bash "$3"
else
  setsid bash -c 'ls -l /proc/self/fd > "$1"' bash "$3"
fi
EOF
chmod +x "$TEST_TMP/parent.sh"
bash "$TEST_TMP/parent.sh" "$FDNUM" with "$WITH" || fail "close child failed"
bash "$TEST_TMP/parent.sh" "$FDNUM" without "$WITHOUT" || fail "noclose child failed"
fdnum="$(cat "$FDNUM")"
assert_not_contains "$(cat "$WITH")" " ${fdnum} -> " "detached child drops orig stderr fd"
assert_contains "$(cat "$WITHOUT")" " ${fdnum} -> " "without the close the fd is inherited"

# Detached launchers also unset the variable, so detached_main never writes to a stale fd number.
for f in "$SCRIPT" "$MIRROR"; do
  n_setsid=$(grep -c "setsid bash -c '\[ -n \"\${HETERO_ORIG_STDERR:-}\" \] && exec {HETERO_ORIG_STDERR}>&-" "$f")
  n_unset=$(grep -c "exec {HETERO_ORIG_STDERR}>&-; unset HETERO_ORIG_STDERR; IN_DETACHED_CHILD=1" "$f")
  assert_eq "$n_unset" "$n_setsid" "every setsid close also unsets HETERO_ORIG_STDERR ($f)"
done

finalize_test
