# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# The run manifest of every dispatch rail records `lane`: $AUTOPILOT_LANE, else the `Lane:` field in the first 8
# lines of the brief (header form `Engine: x | Role: y | Lane: slug | Size: S` or one field per line), else null.
# A slug outside ^[a-z0-9][a-z0-9._-]{0,63}$ is null. Seam: run the rails end to end with a stub grok runner.
# RED on the base (rails wrote no `lane` key): every mf_get below returned '<absent>'.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
eq() { assert_eq "$2" "$1" "$3"; }  # eq <expected> <actual> <msg>

export HOME="$TEST_TMP/home"; mkdir -p "$HOME"
export CLAUDE_CONFIG_DIR="$TEST_TMP/claude-config"; mkdir -p "$CLAUDE_CONFIG_DIR"
# Live dir must be tmpfs and mode 0700 or live-state-dir.js ignores it (see manifest-repo-identity.test.sh).
export AUTOPILOT_LIVE_DIR="$(mktemp -d -p /dev/shm autopilot-test-mlane-XXXXXX)"
# Runs dirs must sit under an ancestor this uid owns: runtime-paths.js refuses a
# manifest dir below /fast (owned by uid 65534 on this sandbox host), so the suite
# runs on tmpfs like the live dir above. run_rail still takes its own $runs leaf.
export MANIFEST_TMP="$(mktemp -d -p /dev/shm autopilot-test-mlane-runs-XXXXXX)"
trap 'rm -rf "$AUTOPILOT_LIVE_DIR" "$MANIFEST_TMP"; cleanup_test_tmp' EXIT
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"; mkdir -p "$AUTOPILOT_SESSION_MODE_DIR"
export ENGINE_CAPABILITY_DIR="$TEST_TMP/engine-capability"; mkdir -p "$ENGINE_CAPABILITY_DIR"
export AUTOPILOT_GROK_EFFORT_PROBE=0 DISPATCH_QUIET=1
# This sandbox blocks user namespaces (NoNewPrivs), so the non-Claude home-deny
# bwrap probe fails closed before any manifest is written; the sibling suites
# (dispatch-hetero-local-pool-engine) disable it the same way.
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
# Nothing from the host's seat, lane or run identity may decide this suite's
# manifest fields; each case sets the seat env it needs.
unset FLEET_ADDRESS AUTOPILOT_FLEET_ADDRESS FLEET_MEMBER FLEET_SEAT AUTOPILOT_LANE \
  AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID \
  AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH 2>/dev/null || true

HETERO="$REPO_ROOT/scripts/dispatch-hetero.sh"
REVIEW="$REPO_ROOT/scripts/dispatch-review.sh"
AUTHOR="$REPO_ROOT/scripts/dispatch-author.sh"
LIB="$REPO_ROOT/scripts/lib/dispatch-lane.sh"
GIT="git -c user.email=t@t -c user.name=t -c init.defaultBranch=develop -c commit.gpgsign=false"
SBX="$TEST_TMP/repo"; mkdir -p "$SBX"; $GIT -C "$SBX" init -q; $GIT -C "$SBX" commit -q --allow-empty -m base

GROK_STUB="$TEST_TMP/grok-stub"
cat > "$GROK_STUB" <<'EOS'
#!/usr/bin/env bash
if [ "${1:-}" = "--list-models" ]; then printf 'Available models\n\ngrok-4.5 - Grok 4.5\n'; exit 0; fi
case " $* " in *" __autopilot_probe__ "*)
  echo "Error: --effort/--reasoning-effort: unknown effort level '__autopilot_probe__'; use one of: high, medium, low" >&2; exit 1 ;;
esac
exit 0
EOS
chmod +x "$GROK_STUB"
# A fleet stub whose whoami answers a build courier: seat cases that must not
# inherit the suite-wide FLEET_ADDRESS pin set it to a garbage address (seat
# derivation falls through to the brief) and point the fleet bin here, so ctl
# detection still resolves without the env pin.
FLEET_STUB="$TEST_TMP/fleet-stub"
cat > "$FLEET_STUB" <<'EOS'
#!/usr/bin/env bash
printf '%s\n' '{"courier":"build"}'
EOS
chmod +x "$FLEET_STUB"
DIFF="$TEST_TMP/d.diff"; printf '+x\n' > "$DIFF"
mf_get() { node -e '
  const o = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  const k = process.argv[2];
  if (!(k in o)) process.stdout.write("<absent>"); else process.stdout.write(o[k] === null ? "<null>" : String(o[k]));' "$1" "$2"; }
one_manifest() { find "$1" -name '*.manifest.json' | head -1; }
brief() { printf '%b' "$2" > "$TEST_TMP/$1"; echo "$TEST_TMP/$1"; }

run_rail() { # <rail> <brief> <runsdir> [env options/assignments...] -> prints manifest lane
  local rail="$1" pf="$2" runs="$3"; shift 3
  # env -u options must precede assignments; hoist any leading -u X pairs.
  local unsets=() rest=() a
  while [ "$#" -gt 0 ] && [ "$1" = "-u" ]; do unsets+=(-u "$2"); shift 2; done
  rest=("$@")
  mkdir -p "$runs"
  # hetero resolves the control host before any worker starts; without a seat
  # address it would call the lib.sh fleet sentinel and die precondition_failed.
  # Give only hetero cases that test address; a case's own env assignments in
  # rest follow and override it (the seat cases set their own seat or stub).
  local ctl_env=()
  if [ "$rail" = hetero ]; then ctl_env=(FLEET_ADDRESS=testns/build/lane--claude); fi
  case "$rail" in
    hetero) ( cd "$SBX" && timeout 60 env "${unsets[@]}" AUTOPILOT_DISPATCH_RUNS_DIR="$runs" "${ctl_env[@]}" "${rest[@]}" "$HETERO" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --model grok-4.5 --effort high \
              --grok-bin "$GROK_STUB" --branch "feat/lane-$RANDOM" --prompt-file "$pf" >/dev/null 2>&1 ) || true ;;
    author) ( cd "$SBX" && timeout 60 env "${unsets[@]}" AUTOPILOT_DISPATCH_RUNS_DIR="$runs" "${rest[@]}" "$AUTHOR" --runner grok --model grok-4.5 \
              --prompt-file "$pf" --bin "$GROK_STUB" >/dev/null 2>&1 ) || true ;;
    review) ( cd "$SBX" && timeout 60 env "${unsets[@]}" AUTOPILOT_DISPATCH_RUNS_DIR="$runs" "${rest[@]}" "$REVIEW" --runner grok --model grok-4.5 \
              --diff-file "$DIFF" --bin "$GROK_STUB" >/dev/null 2>&1 ) || true ;;
  esac
  local mf; mf="$(one_manifest "$runs")"
  [ -n "$mf" ] || { echo "<no-manifest>"; return; }
  mf_get "$mf" lane
}

HDR="$(brief hdr.txt 'Engine: sonnet | Role: implementer | Lane: autopilot-pool-shift | Size: S\n\ncreate ok.txt\n')"
LINES="$(brief lines.txt 'Engine: sonnet\nRole: implementer\nLane: game.lead-2\nSize: S\n\ncreate ok.txt\n')"
BAD="$(brief bad.txt 'Engine: sonnet | Lane: Bad Lane! | Size: S\n\ncreate ok.txt\n')"
NONE="$(brief none.txt 'create ok.txt\n')"
LATE="$(brief late.txt 'a\nb\nc\nd\ne\nf\ng\nh\nLane: too-late\n')"

for rail in hetero author; do
  eq "autopilot-pool-shift" "$(run_rail $rail "$HDR" "$MANIFEST_TMP/r-$rail-hdr")" "$rail: header form"
  eq "game.lead-2" "$(run_rail $rail "$LINES" "$MANIFEST_TMP/r-$rail-lines")" "$rail: one field per line"
  eq "envlane" "$(run_rail $rail "$HDR" "$MANIFEST_TMP/r-$rail-env" AUTOPILOT_LANE=envlane)" "$rail: AUTOPILOT_LANE beats the brief"
  eq "<null>" "$(run_rail $rail "$BAD" "$MANIFEST_TMP/r-$rail-bad")" "$rail: bad slug in brief -> null"
  eq "<null>" "$(run_rail $rail "$HDR" "$MANIFEST_TMP/r-$rail-badenv" 'AUTOPILOT_LANE=Bad Env')" "$rail: bad slug in env -> null"
  eq "<null>" "$(run_rail $rail "$NONE" "$MANIFEST_TMP/r-$rail-none")" "$rail: no lane anywhere -> null"
  eq "<null>" "$(run_rail $rail "$LATE" "$MANIFEST_TMP/r-$rail-late")" "$rail: Lane: past line 8 is ignored"
done

# seat (Fleet-Task 01MAEC9WN3): the manifest names the dispatching seat from the fleet
# env vars (full address -> member), else the brief Lane line, else null. lane above is
# untouched: AUTOPILOT_LANE still decides it. run_rail passes assignments after the runs
# dir through to the rail, so a FLEET_ADDRESS=... case records exactly that seat.
mf_seat() { node -e 'const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); const k=process.argv[2]; process.stdout.write(!(k in o)?"<absent>":o[k]===null?"<null>":String(o[k]));' "$1" "$2"; }
run_seat() { local key="$1" pf="$2" runs="$3"; shift 3; run_rail hetero "$pf" "$runs" "$@" >/dev/null; mf_seat "$(one_manifest "$runs")" "$key"; }
eq "lane--claude" "$(run_seat seat "$NONE" "$MANIFEST_TMP/r-seat-addr" 'FLEET_ADDRESS=ns/build/lane--claude')" "seat: full FLEET_ADDRESS derives to the member"
eq "FLEET_ADDRESS" "$(run_seat seat_source "$NONE" "$MANIFEST_TMP/r-seat-addr-src" 'FLEET_ADDRESS=ns/build/lane--claude')" "seat_source: FLEET_ADDRESS named"
# Seat cases must not inherit the suite-wide FLEET_ADDRESS pin: brief-only and
# no-source cases set it to a garbage address (derives to nothing, so the seat
# falls through to the brief / null) and point the fleet bin at the whoami
# stub, so ctl detection still resolves. The member case unsets FLEET_ADDRESS
# through the garbage address too, or the pin would outrank FLEET_MEMBER.
eq "game.lead-2" "$(run_seat seat "$LINES" "$MANIFEST_TMP/r-seat-brief" 'FLEET_ADDRESS=ns/build/!!!' "AUTOPILOT_FLEET_BIN=$FLEET_STUB")" "seat: brief Lane line when no seat env"
eq "brief" "$(run_seat seat_source "$LINES" "$MANIFEST_TMP/r-seat-brief-src" 'FLEET_ADDRESS=ns/build/!!!' "AUTOPILOT_FLEET_BIN=$FLEET_STUB")" "seat_source: brief named"
eq "<null>" "$(run_seat seat "$NONE" "$MANIFEST_TMP/r-seat-none" 'FLEET_ADDRESS=ns/build/!!!' "AUTOPILOT_FLEET_BIN=$FLEET_STUB")" "seat: nothing given -> null"
eq "<null>" "$(run_seat seat_source "$NONE" "$MANIFEST_TMP/r-seat-none-src" 'FLEET_ADDRESS=ns/build/!!!' "AUTOPILOT_FLEET_BIN=$FLEET_STUB")" "seat_source: nothing given -> null"
eq "seat-from-member" "$(run_seat seat "$NONE" "$MANIFEST_TMP/r-seat-member" 'FLEET_ADDRESS=ns/build/!!!' FLEET_MEMBER=seat-from-member "AUTOPILOT_FLEET_BIN=$FLEET_STUB")" "seat: FLEET_MEMBER used"
eq "envlane" "$(run_rail review "$NONE" "$MANIFEST_TMP/r-review-env" AUTOPILOT_LANE=envlane)" "review: AUTOPILOT_LANE recorded"
eq "<null>" "$(run_rail review "$NONE" "$MANIFEST_TMP/r-review-none")" "review: unset -> null"
eq "<null>" "$(run_rail review "$NONE" "$MANIFEST_TMP/r-review-bad" 'AUTOPILOT_LANE=-x')" "review: bad slug -> null"

# a header-only brief whose last line has no trailing newline still records its lane
NONL="$TEST_TMP/nonl.txt"; printf 'Engine: sonnet | Role: implementer | Lane: mylane | Size: S' > "$NONL"
eq "\"mylane\"" "$(. "$LIB"; dispatch_lane_json "$NONL")" "resolver: no trailing newline"
eq "mylane" "$(run_rail hetero "$NONL" "$MANIFEST_TMP/r-hetero-nonl")" "hetero: no trailing newline"

# the resolver itself: a 65-char slug is too long, a 64-char one passes
LONG64="$(printf 'a%.0s' $(seq 1 64))"; LONG65="${LONG64}a"
eq "\"$LONG64\"" "$(. "$LIB"; AUTOPILOT_LANE="$LONG64" dispatch_lane_json)" "resolver: 64-char slug ok"
eq "null" "$(. "$LIB"; AUTOPILOT_LANE="$LONG65" dispatch_lane_json)" "resolver: 65-char slug -> null"

# brief_header: the manifest carries the parsed Engine/Role/Lane/Size/Used-by of the brief (additive; null without a header)
bh_get() { node -e 'const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); const b=o.brief_header; process.stdout.write(!("brief_header" in o)?"<absent>":b===null?"<null>":[b.engine,b.role,b.lane,b.size,b.used_by].map(x=>x===null?"~":x).join("/"))' "$1"; }
BHB="$(brief bh.txt 'Engine: sonnet | Role: implementer | Lane: autopilot | Size: S\nUsed-by: n/a mechanical\n\ncreate ok.txt\n')"
run_rail hetero "$BHB" "$MANIFEST_TMP/r-bh" >/dev/null
eq "sonnet/implementer/autopilot/S/n/a mechanical" "$(bh_get "$(one_manifest "$MANIFEST_TMP/r-bh")")" "hetero: brief_header recorded"
run_rail hetero "$NONE" "$MANIFEST_TMP/r-bh-none" >/dev/null
eq "<null>" "$(bh_get "$(one_manifest "$MANIFEST_TMP/r-bh-none")")" "hetero: no header -> brief_header null"
eq "null" "$(. "$LIB"; dispatch_brief_header_json "$TEST_TMP/missing-file")" "resolver: unreadable brief -> null"
# BL-0455: every manifest carries a top-level `endpoint` (the --endpoint name, else null), exactly once
eq "minimax" "$(. "$LIB"; DISPATCH_POOL_JSON_CACHE=null; printf '{"x":0%s}' "$(dispatch_attr_fields "" cc-shim minimax)" | node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(0,"utf8")).endpoint))')" "resolver: --endpoint name recorded"
eq "null" "$(. "$LIB"; DISPATCH_POOL_JSON_CACHE=null; printf '{"x":0%s}' "$(dispatch_attr_fields "" cc-shim 'bad"name')" | node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(0,"utf8")).endpoint))')" "resolver: invalid endpoint name -> null"
for rail in hetero author review; do
  run_rail $rail "$NONE" "$MANIFEST_TMP/r-$rail-ep" >/dev/null
  eq "<null>" "$(mf_get "$(one_manifest "$MANIFEST_TMP/r-$rail-ep")" endpoint)" "$rail: no --endpoint -> endpoint null"
done
for f in "$HETERO" "$AUTHOR"; do
  eq "0" "$(grep -cE '^ *(\[.*LOCAL_RUNNER.*(role_kit_manifest_fields|_rk_ident)=).*endpoint' "$f")" "$(basename "$f"): local manifest adds no second endpoint key"
done

# size: the manifest carries a top-level `size` (XS|S|M|L|XL): $AUTOPILOT_DISPATCH_SIZE, else the brief's `Size:` header, else the rail fallback.
# A dispatch always records a size (task 01MASSMV6GZ231ZP3GB69SF3RZ): anything outside the five values falls back without blocking — hetero to S (one stderr line), author to "unknown"; a header size is case-normalized (m -> M). RED on the base: the rails wrote no top-level `size` key ('<absent>').
SZM="$(brief szm.txt 'Engine: sonnet | Role: implementer | Lane: x | Size: M\n\ncreate ok.txt\n')"
SZBAD="$(brief szbad.txt 'Engine: sonnet | Role: implementer | Lane: x | Size: HUGE\n\ncreate ok.txt\n')"
SZLOW="$(brief szlow.txt 'Engine: sonnet | Role: implementer | Lane: x | Size: m\n\ncreate ok.txt\n')"
size_of() { local rail="$1" pf="$2" d="$3"; shift 3; run_rail "$rail" "$pf" "$d" "$@" >/dev/null; mf_get "$(one_manifest "$d")" size; }
for rail in hetero author; do
  [ "$rail" = hetero ] && _fb="S" || _fb="unknown"
  eq "M" "$(size_of $rail "$SZM" "$MANIFEST_TMP/s-$rail-m")" "$rail: brief Size: M -> manifest size M"
  eq "$_fb" "$(size_of $rail "$NONE" "$MANIFEST_TMP/s-$rail-none")" "$rail: no Size -> $_fb"
  eq "$_fb" "$(size_of $rail "$SZBAD" "$MANIFEST_TMP/s-$rail-bad")" "$rail: invalid Size -> $_fb"
  eq "M" "$(size_of $rail "$SZLOW" "$MANIFEST_TMP/s-$rail-low")" "$rail: lowercase brief Size m -> M (header is case-normalized)"
  eq "XL" "$(size_of $rail "$SZM" "$MANIFEST_TMP/s-$rail-env" AUTOPILOT_DISPATCH_SIZE=XL)" "$rail: env beats brief"
  eq "$_fb" "$(size_of $rail "$SZM" "$MANIFEST_TMP/s-$rail-envbad" AUTOPILOT_DISPATCH_SIZE=large)" "$rail: invalid env is $_fb, does not fall through to the brief"
  eq "$_fb" "$(size_of $rail "$SZM" "$MANIFEST_TMP/s-$rail-envlow" AUTOPILOT_DISPATCH_SIZE=m)" "$rail: lowercase env is $_fb, not folded"
done
eq "\"S\"" "$(. "$LIB"; unset AUTOPILOT_DISPATCH_SIZE AUTOPILOT_TASK_SIZE; dispatch_size_json "$HDR")" "resolver: Size S"
eq "null" "$(. "$LIB"; unset AUTOPILOT_DISPATCH_SIZE AUTOPILOT_TASK_SIZE; dispatch_size_json "$TEST_TMP/missing-file")" "resolver: unreadable brief -> null"
eq "XL" "$(. "$LIB"; unset AUTOPILOT_DISPATCH_SIZE; AUTOPILOT_TASK_SIZE=XL dispatch_size_value "$SZM")" "resolver: AUTOPILOT_TASK_SIZE=XL beats brief M"
eq "" "$(. "$LIB"; unset AUTOPILOT_DISPATCH_SIZE; AUTOPILOT_TASK_SIZE=huge dispatch_size_value "$SZM")" "resolver: invalid AUTOPILOT_TASK_SIZE=huge -> empty (no fallthrough)"
eq "S" "$(. "$LIB"; AUTOPILOT_DISPATCH_SIZE=S AUTOPILOT_TASK_SIZE=XL dispatch_size_value "$SZM")" "resolver: AUTOPILOT_DISPATCH_SIZE beats AUTOPILOT_TASK_SIZE"
# resolver: env decides when set (invalid -> empty), header json is parsed tolerantly, snapshot argument wins
eq "" "$(. "$LIB"; AUTOPILOT_DISPATCH_SIZE=large dispatch_size_value "$SZM")" "resolver: invalid env, brief M -> empty"
eq "M" "$(. "$LIB"; unset AUTOPILOT_DISPATCH_SIZE; dispatch_size_value "" '{"engine": null,"size":"M","lane": null}')" "resolver: header json without a space after the colon"
eq "M" "$(. "$LIB"; unset AUTOPILOT_DISPATCH_SIZE; dispatch_size_value "" '{"size"  :   "M"}')" "resolver: header json with extra spaces"
eq "M" "$(. "$LIB"; unset AUTOPILOT_DISPATCH_SIZE; dispatch_size_value "" '{"size": "m"}')" "resolver: lowercase header size -> M"
eq "XL" "$(. "$LIB"; unset AUTOPILOT_DISPATCH_SIZE; dispatch_size_value "" '{"size": "xl"}')" "resolver: lowercase xl -> XL"
eq "" "$(. "$LIB"; unset AUTOPILOT_DISPATCH_SIZE; dispatch_size_value "" '{"extra": {"size": "S"}, "lane": null}')" "resolver: size only inside a nested object -> empty"
eq "L" "$(. "$LIB"; unset AUTOPILOT_DISPATCH_SIZE; dispatch_size_value "" '{"extra": {"size": "S"}, "size": "L"}')" "resolver: nested size ignored, top-level size wins"
eq "L" "$(. "$LIB"; unset AUTOPILOT_DISPATCH_SIZE; dispatch_size_value "" '{"size": "S", "size": "L"}')" "resolver: duplicated top-level key takes the last (JSON semantics)"
eq "" "$(. "$LIB"; unset AUTOPILOT_DISPATCH_SIZE; dispatch_size_value "" '{"size": ')" "resolver: unparsable header -> empty"
eq "" "$(. "$LIB"; unset AUTOPILOT_DISPATCH_SIZE; dispatch_size_value "" '["size", "M"]')" "resolver: non-object header -> empty"
eq "null" "$(. "$LIB"; unset AUTOPILOT_DISPATCH_SIZE; dispatch_size_json "$SZM" "" "")" "resolver: resolved-size snapshot (empty) wins over the brief"
eq "\"L\"" "$(. "$LIB"; AUTOPILOT_DISPATCH_SIZE=S dispatch_size_json "$SZM" "" L)" "resolver: resolved-size snapshot L wins over a later env"
eq "XL" "$(. "$LIB"; DISPATCH_POOL_JSON_CACHE=null; printf '{"x":0%s}' "$(AUTOPILOT_DISPATCH_SIZE=S dispatch_attr_fields "$SZM" grok "" "" '{"size": "M"}' XL)" | node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(0,"utf8")).size))')" "attr_fields: 6th argument (snapshot) is what the manifest records"
finalize_test
