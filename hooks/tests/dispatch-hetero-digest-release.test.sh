#!/usr/bin/env bash
# suite-timeout-secs: 120
# dispatch-hetero-digest-release.test.sh — the lane releases the digest:<ticket> lock it took on
# EVERY terminal state (Fleet-Task 01MA5XM79KR11CJB124T9DBJCM). The real fleet CLI's `acquired:`
# line carries no `holder=` token (12-19 fkv/fp8/fla: lock stayed 24h after ticket-run escalated,
# same-ticket fix rounds all got lane_busy), so the old release ("holder recorded at acquire must
# match") never released. This drives _digest_lock_release, extracted from the script, inside a
# subshell whose EXIT trap mirrors cleanup(), against a fake fleet that logs acquire/release and
# answers like the real hub (mine:true/false, holder = seat name, member = per session).
# Negative control: the pre-fix function body (git HEAD~ copy kept inline below) leaks the lock.
. "$(dirname "$0")/lib.sh"
T="$REPO_ROOT/.t/digest-release.$$"; mkdir -p "$T"; trap 'rm -rf "$T"' EXIT
export FAKE_DIR="$T/fake"; mkdir -p "$FAKE_DIR"
cat > "$FAKE_DIR/fleet" <<'FLEET'
#!/usr/bin/env bash
echo "$1 $2 $3" >> "$FAKE_DIR/calls"
case "$1 $2" in
  'lock acquire') printf '%s\n' "$3" > "$FAKE_DIR/held"; printf 'acquired: %s ttl=86400s\n' "$3" ;;  # real shape: no holder=
  'lock release') if [ "${FAKE_FOREIGN:-0}" = 1 ]; then printf 'denied\n'; else rm -f "$FAKE_DIR/held"; printf 'released: %s\n' "$3"; fi ;;
  'lock list') [ -f "$FAKE_DIR/held" ] && printf '{"name":"%s","holder":"seat-x","member":"ns/seat-x/s","state":"ACTIVE","mine":%s}\n' "$(cat "$FAKE_DIR/held")" "${FAKE_MINE:-true}" ;;
esac
exit 0
FLEET
chmod +x "$FAKE_DIR/fleet"
extract() { # <script> -> function text
  awk '/^_digest_lock_release\(\) \{/{p=1} p{print} p&&/^}/{exit}' "$1"
}
extract "$REPO_ROOT/scripts/dispatch-hetero.sh" > "$T/new.fn"
[ -s "$T/new.fn" ] || { echo 'FAIL cannot extract _digest_lock_release' >&2; exit 1; }
# Pre-fix body: require the recorded holder (parsed from acquire output) to equal the hub holder.
node -e '
  const fs=require("fs"); let t=fs.readFileSync(process.argv[1],"utf8");
  const cur="  if [ \"$holder\" != \"mine:\" ] && { [ -z \"$DIGEST_LOCK_HOLDER\" ] || [ \"$holder\" != \"holder:$DIGEST_LOCK_HOLDER\" ]; }; then";
  const old="  if [ -z \"$DIGEST_LOCK_HOLDER\" ] || [ \"$holder\" != \"$DIGEST_LOCK_HOLDER\" ]; then";
  if (!t.includes(cur)) process.exit(1);
  fs.writeFileSync(process.argv[2], t.split(cur).join(old));
' "$T/new.fn" "$T/old.fn" || { echo 'FAIL cannot build pre-fix control' >&2; exit 1; }

run_state() { # <fn-file> <terminal state> -> 0 if lock gone at end
  local fn="$1" state="$2"
  rm -f "$FAKE_DIR/held" "$FAKE_DIR/calls"
  ( export AUTOPILOT_FLEET_BIN="$FAKE_DIR/fleet"
    . "$fn"
    DIGEST_LOCK_NAME=""; DIGEST_LOCK_HOLDER=""
    out="$("$AUTOPILOT_FLEET_BIN" lock acquire digest:TASK1 --ttl 86400)"
    DIGEST_LOCK_NAME="digest:TASK1"
    DIGEST_LOCK_HOLDER="${out#*holder=}"; [ "$DIGEST_LOCK_HOLDER" != "$out" ] || DIGEST_LOCK_HOLDER=""
    [ -z "${FORCE_HOLDER:-}" ] || DIGEST_LOCK_HOLDER="$FORCE_HOLDER"
    cleanup() { _digest_lock_release; }
    trap cleanup EXIT
    case "$state" in
      escalated) exit 3 ;; needs_fix) exit 4 ;; red) exit 1 ;; precondition_failed) exit 2 ;;
      ok) exit 0 ;;
    esac ) 2>/dev/null || true
  [ ! -f "$FAKE_DIR/held" ]
}
for st in ok escalated needs_fix red precondition_failed; do
  run_state "$T/new.fn" "$st" || { echo "FAIL $st: lock leaked with the fix" >&2; exit 1; }
  grep -q '^lock release digest:TASK1' "$FAKE_DIR/calls" || { echo "FAIL $st: no release call" >&2; exit 1; }
  echo "PASS $st: digest lock released"
done
echo 'PASS release on ok/escalated/needs_fix/red/precondition_failed'
# Only our own lock: a row that says mine:false with no recorded holder must stay untouched.
FAKE_MINE=false run_state "$T/new.fn" escalated && { echo 'FAIL released a lock that is not ours' >&2; exit 1; }
grep -q '^lock release' "$FAKE_DIR/calls" && { echo 'FAIL release called for a foreign lock' >&2; exit 1; }
echo 'PASS foreign lock untouched'
# mine:false must win even when the hub holder equals our own seat (or the literal "mine").
FORCE_HOLDER=seat-x FAKE_MINE=false run_state "$T/new.fn" escalated && { echo 'FAIL released mine:false lock with matching holder' >&2; exit 1; }
grep -q '^lock release' "$FAKE_DIR/calls" && { echo 'FAIL release called for mine:false same-holder lock' >&2; exit 1; }
echo 'PASS mine:false with holder == own seat: not released'
# Negative control: pre-fix body leaks the lock in the real-shaped hub.
if run_state "$T/old.fn" escalated; then echo 'FAIL control: pre-fix body did not leak' >&2; exit 1; fi
echo 'control red: pre-fix release leaves the digest lock held'
finalize_test
