# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# manifest-size.test.sh — implementer manifest & receipt `size` field + implementer-ctx-stats size grouping.
# Covers:
#   1. dispatch-hetero.sh manifest (*.manifest.json) and emitted receipt JSON carry `size` (XS|S|M|L|XL or null):
#      - brief `Size: S` -> "S"
#      - negative control: brief with no Size -> null
#      - negative control: brief with invalid `Size: huge` -> null (never guessed)
#      - explicit `--size` flag beats AUTOPILOT_TASK_SIZE and brief; invalid `--size huge` -> null (no fallthrough)
#      - env AUTOPILOT_TASK_SIZE beats brief; invalid AUTOPILOT_TASK_SIZE=huge -> null (no fallthrough)
#      - detached run (`--ledger/--run-id/--stage`) preserves `size` across the detach boundary
#   2. implementer-ctx-stats.js with mixed new & legacy manifests (temp HOME + temp runs dir):
#      - groups by size (XS..XL) and places null / missing / invalid size into 「未標」
#      - explicit `size: null` on a new manifest stays in 「未標」 even when brief_header.size is present
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
eq() { assert_eq "$2" "$1" "$3"; }  # eq <expected> <actual> <msg>

export HOME="$TEST_TMP/home"; mkdir -p "$HOME"
export CLAUDE_CONFIG_DIR="$TEST_TMP/claude-config"; mkdir -p "$CLAUDE_CONFIG_DIR"
export AUTOPILOT_LIVE_DIR="$(mktemp -d -p /dev/shm autopilot-test-msize-XXXXXX)"
trap 'rm -rf "$AUTOPILOT_LIVE_DIR"; cleanup_test_tmp' EXIT
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"; mkdir -p "$AUTOPILOT_SESSION_MODE_DIR"
export ENGINE_CAPABILITY_DIR="$TEST_TMP/engine-capability"; mkdir -p "$ENGINE_CAPABILITY_DIR"
export AUTOPILOT_STATE_DIR="$TEST_TMP/state"; mkdir -p "$AUTOPILOT_STATE_DIR"; chmod 700 "$AUTOPILOT_STATE_DIR"
export AUTOPILOT_GROK_EFFORT_PROBE=0 DISPATCH_QUIET=1
unset AUTOPILOT_LANE AUTOPILOT_DISPATCH_SIZE AUTOPILOT_TASK_SIZE AUTOPILOT_LEVEL \
  AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID \
  AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH 2>/dev/null || true

HETERO="$REPO_ROOT/scripts/dispatch-hetero.sh"
LIB="$REPO_ROOT/scripts/lib/dispatch-lane.sh"
STATS="$REPO_ROOT/scripts/implementer-ctx-stats.js"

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

brief() { printf '%b' "$2" > "$TEST_TMP/$1"; echo "$TEST_TMP/$1"; }
json_size() { node -e '
  const raw = require("fs").readFileSync(0, "utf8").trim();
  if (!raw) { process.stdout.write("<empty>"); process.exit(0); }
  const o = JSON.parse(raw);
  if (!("size" in o)) process.stdout.write("<absent>");
  else process.stdout.write(o.size === null ? "<null>" : String(o.size));'; }
mf_size() {
  local mf; mf="$(find "$1" -name '*.manifest.json' | head -1)"
  [ -n "$mf" ] || { echo "<no-manifest>"; return; }
  json_size < "$mf"
}

BR_S="$(brief br-s.txt 'Role: implementer\nSize: S\n\ncreate ok.txt\n')"
BR_NONE="$(brief br-none.txt 'Role: implementer\n\ncreate ok.txt\n')"
BR_HUGE="$(brief br-huge.txt 'Role: implementer\nSize: huge\n\ncreate ok.txt\n')"

# --- 1. resolver unit checks (dispatch-lane.sh) ---
eq "S" "$(. "$LIB"; unset AUTOPILOT_DISPATCH_SIZE AUTOPILOT_TASK_SIZE; dispatch_size_value "$BR_S")" "resolver: brief Size: S -> S"
eq "\"S\"" "$(. "$LIB"; unset AUTOPILOT_DISPATCH_SIZE AUTOPILOT_TASK_SIZE; dispatch_size_json "$BR_S")" "resolver: brief Size: S -> JSON \"S\""
eq "null" "$(. "$LIB"; unset AUTOPILOT_DISPATCH_SIZE AUTOPILOT_TASK_SIZE; dispatch_size_json "$BR_NONE")" "resolver: missing Size -> JSON null"
eq "null" "$(. "$LIB"; unset AUTOPILOT_DISPATCH_SIZE AUTOPILOT_TASK_SIZE; dispatch_size_json "$BR_HUGE")" "resolver: invalid Size: huge -> JSON null"
eq "XL" "$(. "$LIB"; unset AUTOPILOT_DISPATCH_SIZE; AUTOPILOT_TASK_SIZE=XL dispatch_size_value "$BR_S")" "resolver: AUTOPILOT_TASK_SIZE=XL beats brief S"
eq "" "$(. "$LIB"; unset AUTOPILOT_DISPATCH_SIZE; AUTOPILOT_TASK_SIZE=huge dispatch_size_value "$BR_S")" "resolver: invalid AUTOPILOT_TASK_SIZE=huge -> empty (no fallthrough)"
eq "M" "$(. "$LIB"; AUTOPILOT_DISPATCH_SIZE=M AUTOPILOT_TASK_SIZE=XL dispatch_size_value "$BR_S")" "resolver: AUTOPILOT_DISPATCH_SIZE beats AUTOPILOT_TASK_SIZE"

# --- 2. dispatch-hetero.sh end-to-end: manifest + emitted receipt ---
run_hetero() { # <runs-dir> <brief> <receipt-out-file> [env-assignments -- extra-flags...]
  local runs="$1" pf="$2" rec="$3"; shift 3
  local envs=() flags=() seen_sep=0
  for arg in "$@"; do
    if [ "$arg" = "--" ]; then seen_sep=1; continue; fi
    if [ "$seen_sep" -eq 0 ]; then envs+=("$arg"); else flags+=("$arg"); fi
  done
  mkdir -p "$runs"
  ( cd "$SBX" && timeout 60 env AUTOPILOT_DISPATCH_RUNS_DIR="$runs" "${envs[@]}" "$HETERO" \
      --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --model grok-4.5 --effort high --grok-bin "$GROK_STUB" \
      --branch "feat/msize-$RANDOM" --prompt-file "$pf" "${flags[@]}" >"$rec" 2>/dev/null ) || true
}

run_hetero "$TEST_TMP/runs-s" "$BR_S" "$TEST_TMP/rec-s.json"
eq "S" "$(mf_size "$TEST_TMP/runs-s")" "hetero manifest: brief Size: S -> S"
eq "S" "$(json_size < "$TEST_TMP/rec-s.json")" "hetero receipt: brief Size: S -> S"

run_hetero "$TEST_TMP/runs-none" "$BR_NONE" "$TEST_TMP/rec-none.json"
eq "unknown" "$(mf_size "$TEST_TMP/runs-none")" "hetero manifest: missing Size -> unknown"
eq "unknown" "$(json_size < "$TEST_TMP/rec-none.json")" "hetero receipt: missing Size -> unknown"

run_hetero "$TEST_TMP/runs-huge" "$BR_HUGE" "$TEST_TMP/rec-huge.json"
eq "unknown" "$(mf_size "$TEST_TMP/runs-huge")" "hetero manifest: Size: huge -> unknown"
eq "unknown" "$(json_size < "$TEST_TMP/rec-huge.json")" "hetero receipt: Size: huge -> unknown"

run_hetero "$TEST_TMP/runs-flag" "$BR_S" "$TEST_TMP/rec-flag.json" AUTOPILOT_TASK_SIZE=M -- --size L
eq "L" "$(mf_size "$TEST_TMP/runs-flag")" "hetero manifest: --size L beats AUTOPILOT_TASK_SIZE and brief"
eq "L" "$(json_size < "$TEST_TMP/rec-flag.json")" "hetero receipt: --size L beats AUTOPILOT_TASK_SIZE and brief"

run_hetero "$TEST_TMP/runs-flag-bad" "$BR_S" "$TEST_TMP/rec-flag-bad.json" AUTOPILOT_TASK_SIZE=M -- --size huge
eq "<null>" "$(mf_size "$TEST_TMP/runs-flag-bad")" "hetero manifest: --size huge -> null (no fallthrough)"
eq "<null>" "$(json_size < "$TEST_TMP/rec-flag-bad.json")" "hetero receipt: --size huge -> null (no fallthrough)"

run_hetero "$TEST_TMP/runs-env" "$BR_S" "$TEST_TMP/rec-env.json" AUTOPILOT_TASK_SIZE=XL
eq "XL" "$(mf_size "$TEST_TMP/runs-env")" "hetero manifest: AUTOPILOT_TASK_SIZE=XL beats brief"
eq "XL" "$(json_size < "$TEST_TMP/rec-env.json")" "hetero receipt: AUTOPILOT_TASK_SIZE=XL beats brief"

run_hetero "$TEST_TMP/runs-env-bad" "$BR_S" "$TEST_TMP/rec-env-bad.json" AUTOPILOT_TASK_SIZE=huge
eq "unknown" "$(mf_size "$TEST_TMP/runs-env-bad")" "hetero manifest: AUTOPILOT_TASK_SIZE=huge -> unknown (no fallthrough)"
eq "unknown" "$(json_size < "$TEST_TMP/rec-env-bad.json")" "hetero receipt: AUTOPILOT_TASK_SIZE=huge -> unknown (no fallthrough)"

LEDGER="$TEST_TMP/detach-ledger.jsonl"; touch "$LEDGER"
run_hetero "$TEST_TMP/runs-detach" "$BR_S" "$TEST_TMP/rec-detach.json" -- --ledger "$LEDGER" --run-id r-det --stage s1
eq "S" "$(mf_size "$TEST_TMP/runs-detach")" "hetero detach manifest: preserves Size: S"
eq "S" "$(json_size < "$TEST_TMP/rec-detach.json")" "hetero detach receipt: preserves Size: S"

# --- 3. implementer-ctx-stats.js with mixed new & old manifests (temp HOME + temp runs dir) ---
MIX_RUNS="$TEST_TMP/mix-runs"; MIX_STATE="$TEST_TMP/mix-state"; MIX_PROJ="$TEST_TMP/mix-proj"
mkdir -p "$MIX_RUNS" "$MIX_STATE" "$MIX_PROJ"
NOW=1800000000
node -e '
  const fs = require("fs"), path = require("path");
  const dir = process.argv[1], now = Number(process.argv[2]);
  const w = (n, o) => fs.writeFileSync(path.join(dir, n), JSON.stringify(o) + "\n");
  // new manifests with valid size
  w("new-s.manifest.json",      { run_id: "r-new-s",    role: "implementer", runner: "grok",  model: "grok-4.7",           started_epoch: now - 500, ended_epoch: now - 400, size: "S" });
  w("new-m.manifest.json",      { run_id: "r-new-m",    role: "implementer", runner: "local", model: "GLM-5.3-Flash-NVFP4", started_epoch: now - 500, ended_epoch: now - 400, size: "M" });
  // new manifest with size: null
  w("new-null.manifest.json",   { run_id: "r-new-null", role: "implementer", runner: "grok",  model: "grok-4.7",           started_epoch: now - 500, ended_epoch: now - 400, size: null });
  // new manifest with explicit size: null even though brief_header has size: S
  w("new-null-bh.manifest.json",{ run_id: "r-new-nbh",  role: "implementer", runner: "grok",  model: "grok-4.7",           started_epoch: now - 500, ended_epoch: now - 400, size: null, brief_header: { size: "S" } });
  // legacy manifest missing the size field entirely
  w("old-nosize.manifest.json", { run_id: "r-old-none", role: "implementer", runner: "grok",  model: "grok-4.7",           started_epoch: now - 500, ended_epoch: now - 400 });
  // manifest with invalid size value
  w("bad-huge.manifest.json",   { run_id: "r-bad-huge", role: "implementer", runner: "local", model: "GLM-5.3-Flash-NVFP4", started_epoch: now - 500, ended_epoch: now - 400, size: "huge" });
' "$MIX_RUNS" "$NOW"

JSON_OUT="$(HOME="$HOME" node "$STATS" --days 7 --json --now "$NOW" --runs-dir "$MIX_RUNS" --state-dir "$MIX_STATE" --projects-dir "$MIX_PROJ")"
MD_OUT="$(HOME="$HOME" node "$STATS" --days 7 --md --now "$NOW" --runs-dir "$MIX_RUNS" --state-dir "$MIX_STATE" --projects-dir "$MIX_PROJ")"

STATS_SUMMARY="$(printf '%s' "$JSON_OUT" | node -e '
  const r = JSON.parse(require("fs").readFileSync(0, "utf8"));
  const topKeys = Object.keys(r.by_size).sort().join(",");
  const topCounts = [r.by_size.S && r.by_size.S.n_runs, r.by_size.M && r.by_size.M.n_runs, r.by_size["未標"] && r.by_size["未標"].n_runs].join("/");
  const grokCounts = [r.engines.grok.by_size.S && r.engines.grok.by_size.S.n_runs, r.engines.grok.by_size["未標"] && r.engines.grok.by_size["未標"].n_runs].join("/");
  const glmCounts = [r.engines["local-glm"].by_size.M && r.engines["local-glm"].by_size.M.n_runs, r.engines["local-glm"].by_size["未標"] && r.engines["local-glm"].by_size["未標"].n_runs].join("/");
  process.stdout.write([topKeys, topCounts, grokCounts, glmCounts].join("|"));
')"
eq "M,S,未標|1/1/4|1/3|1/1" "$STATS_SUMMARY" "ctx-stats JSON: mixed new/old manifests grouped by size with 未標 bucket"
assert_contains "$MD_OUT" "依大小（全引擎）" "ctx-stats MD: has overall by-size section"
assert_contains "$MD_OUT" "- S: runs=1" "ctx-stats MD: has S group"
assert_contains "$MD_OUT" "- M: runs=1" "ctx-stats MD: has M group"
assert_contains "$MD_OUT" "- 未標: runs=4" "ctx-stats MD: has 未標 group"
assert_contains "$MD_OUT" "- grok / S: runs=1" "ctx-stats MD: has engine x size group (grok / S)"
assert_contains "$MD_OUT" "- grok / 未標: runs=3" "ctx-stats MD: has engine x 未標 group (grok / 未標)"

finalize_test
