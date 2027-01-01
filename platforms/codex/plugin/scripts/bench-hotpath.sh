#!/usr/bin/env bash
# bench-hotpath.sh: rust-hotpath measurement harness (P0, non-root).
# Usage: bench-hotpath.sh --stage s0 --selftest
# Runs every tool on synthetic input inside a sandbox (HOME, XDG_*, AUTOPILOT_* state paths all in one temp dir).
# Root-only tools (execsnoop-bpfcc) are P0L and are never invoked here.
set -u
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
stage="" ; selftest=0
while [ $# -gt 0 ]; do
  case "$1" in
    --stage) [ $# -ge 2 ] || { echo "usage: bench-hotpath.sh --stage s0 --selftest" >&2; exit 64; }; stage="$2"; shift 2 ;;
    --selftest) selftest=1; shift ;;
    *) echo "usage: bench-hotpath.sh --stage s0 --selftest" >&2; exit 64 ;;
  esac
done
[ "$stage" = "s0" ] && [ "$selftest" = 1 ] || { echo "usage: bench-hotpath.sh --stage s0 --selftest" >&2; exit 64; }

# Unset TMPDIR defaults to the fast data disk when the host has one (never the small root fs; lib/fast-tmp.sh).
[ -r "$ROOT/scripts/lib/fast-tmp.sh" ] && . "$ROOT/scripts/lib/fast-tmp.sh" && autopilot_fast_tmp_default || true

SB="$(mktemp -d "${TMPDIR:-/tmp}/bench-hotpath.XXXXXX")"
trap 'rm -rf "$SB"' EXIT
mkdir -p "$SB"/{state,config,run}
export HOME="$SB" XDG_STATE_HOME="$SB/state" XDG_CONFIG_HOME="$SB/config" XDG_RUNTIME_DIR="$SB/run"
export AUTOPILOT_STOP_AUDIT="$SB/stop-audit.jsonl" AUTOPILOT_PATROL_NOTICES="$SB/patrol-notices.jsonl" AUTOPILOT_PATROL_ROLLUP_STATE="$SB/patrol-rollup.json"
export AUTOPILOT_GUARD_STATS="$SB/state/guard-stats.jsonl"

fail=0
ok()   { echo "PASS $1"; }
bad()  { echo "FAIL $1"; fail=1; }
skip() { echo "SKIP $1 (tool not available)"; }
expect_red() { # name, command...: the command must FAIL (negative control)
  local n="$1"; shift
  if "$@" >/dev/null 2>&1; then bad "negative-control $n (was green, must be red)"; else ok "negative-control $n (red as expected)"; fi
}

# 1. replay tool
timeout 300 node "$ROOT/scripts/replay-hook-payloads.js" --selftest >/dev/null 2>&1 && ok replay-hook-payloads || bad replay-hook-payloads
expect_red replay-missing-fixture timeout 300 node "$ROOT/scripts/replay-hook-payloads.js" --fixture "$SB/nope.json" --cmd true

# 2. recordStat resource fields (hooks/_shared/hook-log.js)
timeout 300 node "$ROOT/hooks/tests/hook-log-resource-usage.test.js" >/dev/null 2>&1 && ok hook-log-resource-usage || bad hook-log-resource-usage
timeout 300 node -e "require('$ROOT/hooks/_shared/hook-log.js').recordStat('selftest','allow',0.01)" 2>/dev/null
grep -q '"max_rss_kb"' "$AUTOPILOT_GUARD_STATS" 2>/dev/null && ok hook-log-sandbox-row || bad hook-log-sandbox-row
timeout 300 node "$ROOT/hooks/_shared/hook-log.js" report 2>/dev/null | grep -q selftest && ok hook-log-report || bad hook-log-report

# 3. no-new-node-hotpath lint: green on the repo, red on a fake new hook (the unit test carries the negative case)
timeout 300 node "$ROOT/scripts/check-no-new-node-hotpath.js" >/dev/null 2>&1 && ok check-no-new-node-hotpath || bad check-no-new-node-hotpath
timeout 300 node "$ROOT/scripts/check-no-new-node-hotpath.test.js" >/dev/null 2>&1 && ok check-no-new-node-hotpath-negative-case || bad check-no-new-node-hotpath-negative-case

# 4. consumer inventory generator
timeout 300 node "$ROOT/scripts/hotpath-hook-consumers.js" --out "$SB/consumers.md" >/dev/null 2>&1 && grep -q 'hooks/hooks.json:' "$SB/consumers.md" && ok hook-consumer-inventory || bad hook-consumer-inventory

# 5. measurement tools on a synthetic workload (non-root only)
echo '{}' > "$SB/payload.json"
if [ -x /usr/bin/time ]; then
  /usr/bin/time -v -o "$SB/time.txt" timeout 300 node -e 'process.stdin.resume();process.stdin.on("end",()=>{})' < "$SB/payload.json" >/dev/null 2>&1
  grep -q 'Maximum resident set size' "$SB/time.txt" && ok usr-bin-time-v || bad usr-bin-time-v
else skip usr-bin-time-v; fi
if command -v strace >/dev/null 2>&1; then
  if strace -f -c -e trace=execve -o "$SB/strace.txt" bash -c 'true; /bin/true' >/dev/null 2>&1 && grep -q execve "$SB/strace.txt"; then ok strace-execve-count; else echo "SKIP strace-execve-count (ptrace not permitted here)"; fi
else skip strace-execve-count; fi
if command -v hyperfine >/dev/null 2>&1; then
  hyperfine --warmup 1 --runs 3 -N 'true' >/dev/null 2>&1 && ok hyperfine || bad hyperfine
else skip hyperfine; fi
if command -v systemd-run >/dev/null 2>&1; then
  if systemd-run --user --scope --quiet -p CPUAccounting=yes true >/dev/null 2>&1; then ok systemd-run-cgroup-scope; else echo "SKIP systemd-run-cgroup-scope (no user manager)"; fi
else skip systemd-run-cgroup-scope; fi

if [ "$fail" = 0 ]; then echo "SELFTEST PASS (stage s0)"; else echo "SELFTEST FAIL (stage s0)"; exit 1; fi
