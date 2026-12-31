#!/usr/bin/env bash
# Verify that hooks/fleet-hook-run.sh exports NODE_COMPILE_CACHE (Node's per-dir
# compile cache) to every node it may start, and only to a dir it is safe to use:
# created 0700 on first use, refused when it is a symlink, not ours, not exactly
# 700, or cannot be created; a preset value or NODE_DISABLE_COMPILE_CACHE is left
# untouched; a corrupted cache changes neither a hook's exit code nor its output.
# The fake node on PATH records the cache var, its stdin and exit code; case 6
# uses the real node with a minimal hook. The fixture isolates the gate registry
# (no gates-registry.tsv: the lookup fails open to "run") and has no opt-in
# manifest, so the only node a run starts is the hook's own.
#
# Sandbox-layout seam (test-only): some engine sandboxes mount the checkout's
# .git as a gitfile pointing at the MAIN gitdir, not <common>/worktrees/<name>.
# scripts/isolated-run.sh refuses that layout with exit 2 before ever trying
# bwrap, which bypasses isolate-entry's designed exit-97 -> isolation-fallback
# path. Only when pid 1 is bwrap (already inside an engine sandbox) AND the
# gitfile is not a worktree pointer do we present a 97 runner, so the fallback
# itself decides (pid-1 bwrap + no tmux socket + no session bus); on a real
# host neither condition holds and isolation runs unchanged. A caller-set
# AUTOPILOT_TEST_ISO_RUNNER is always respected.
if [ -z "${AUTOPILOT_TEST_ISO_RUNNER:-}" ] && [ "$(cat /proc/1/comm 2>/dev/null)" = "bwrap" ]; then
  __cc_root="$(cd "$(dirname "$0")/../.." 2>/dev/null && pwd)"
  if [ -f "$__cc_root/.git" ] && [ ! -L "$__cc_root/.git" ]; then
    __cc_gitdir="$(sed -n 's/^gitdir: //p' "$__cc_root/.git" | head -n 1)"
    case "$__cc_gitdir" in /*) ;; *) __cc_gitdir="$__cc_root/$__cc_gitdir" ;; esac
    case "${__cc_gitdir%/*}" in
      */worktrees) ;;
      *)
        __cc_iso97="$(mktemp /tmp/autopilot-iso97.XXXXXX 2>/dev/null || true)"
        if [ -n "$__cc_iso97" ]; then
          printf '#!/bin/sh\nexit 97\n' > "$__cc_iso97" && chmod +x "$__cc_iso97" \
            && { export AUTOPILOT_TEST_ISO_RUNNER="$__cc_iso97"; __cc_created_iso97=1; }
        fi
        ;;
    esac
  fi
  unset __cc_root __cc_gitdir __cc_iso97
fi
. "$(dirname "$0")/lib.sh"
# The 97 runner was only needed for isolate-entry's re-exec attempt above;
# lib.sh overwrites any EXIT trap, so remove it now rather than leak it in /tmp.
if [ -n "${__cc_created_iso97:-}" ]; then rm -f "${AUTOPILOT_TEST_ISO_RUNNER:-}"; unset __cc_created_iso97 AUTOPILOT_TEST_ISO_RUNNER; fi

fail=0
ok() { printf 'ok - %s\n' "$*"; __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); }
no() { printf 'not ok - %s\n' "$*" >&2; fail "$*"; }

export HOME="$TEST_TMP/home"
mkdir -p "$HOME"
unset FLEET_HOOK_OFF FLEET_HOOK_NODE AUTOPILOT_HOOKQ AUTOPILOT_NATIVE_ENFORCE
unset NODE_COMPILE_CACHE NODE_DISABLE_COMPILE_CACHE XDG_STATE_HOME
export FLEET_HOOK_OFF=1
export AUTOPILOT_GUARD_STATS=off TEST_TMP
export XDG_RUNTIME_DIR="$TEST_TMP/noop-state"
mkdir -p "$XDG_RUNTIME_DIR"
cd "$TEST_TMP" || exit 1

# Fixture plugin root: the wrapper under test is copied INTO $FX/hooks with the
# gate-registry/gate-preload pair beside it. COMPILE_CACHE_WRAP_UNDER_TEST points
# the fixture at another wrapper (mutation controls); by default it is the
# repo's. Deliberately NO gates-registry.tsv (gate lookup fails open to "run")
# and NO opt-in-manifest.json (the scan is skipped), so the only node a run
# starts is the hook's own node stage.
WRAP_SRC="${COMPILE_CACHE_WRAP_UNDER_TEST:-$REPO_ROOT/hooks/fleet-hook-run.sh}"
FX="$TEST_TMP/fx-plugin"
mkdir -p "$FX/hooks/_shared"
cp "$WRAP_SRC" "$FX/hooks/fleet-hook-run.sh"
for f in gate-registry.js gate-preload.js; do
  cp "$REPO_ROOT/hooks/_shared/$f" "$FX/hooks/_shared/$f"
done
export CLAUDE_PLUGIN_ROOT=$FX
WRAP=$FX/hooks/fleet-hook-run.sh

# Minimal real hooks for the real-node case: drain stdin, emit fixed lines, exit 0 (allow) / 2 (block).
cat >"$FX/hooks/cache-allow-hook.js" <<'JS'
'use strict';
process.stdin.resume();
process.stdin.on('end', () => {
  process.stdout.write('cache-allow-out\n');
  process.stderr.write('cache-allow-err\n');
  process.exit(0);
});
JS
cat >"$FX/hooks/cache-block-hook.js" <<'JS'
'use strict';
process.stdin.resume();
process.stdin.on('end', () => {
  process.stdout.write('cache-block-out\n');
  process.stderr.write('cache-block-err\n');
  process.exit(2);
});
JS

printf '%s\n' '{"session_id":"t","hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"true"},"cwd":"'"$REPO_ROOT"'"}' >"$TEST_TMP/payload.json"

# Fake node first on PATH: records the cache var and its stdin, emits fixed
# out/err, exits with the configured code. Real-node runs (case 6) restore the
# pre-prepend PATH so they get the host's node.
REAL_PATH="$PATH"
mkdir -p "$TEST_TMP/bin"
cat >"$TEST_TMP/bin/node" <<'EOF'
#!/bin/sh
# fake node: record the cache env var and the stdin it saw; emit fixed lines; exit the configured code.
cat >"$FAKE_NODE_STDIN" 2>/dev/null
printf '%s\n' "${NODE_COMPILE_CACHE-__unset__}" >"$FAKE_NODE_ENV"
if [ -n "${FAKE_NODE_OUT-}" ]; then printf '%s\n' "$FAKE_NODE_OUT"; fi
if [ -n "${FAKE_NODE_ERR-}" ]; then printf '%s\n' "$FAKE_NODE_ERR" >&2; fi
exit "${FAKE_NODE_EXIT:-0}"
EOF
chmod +x "$TEST_TMP/bin/node"
export FAKE_NODE_STDIN="$TEST_TMP/fake.stdin" FAKE_NODE_ENV="$TEST_TMP/fake.env"
export PATH="$TEST_TMP/bin:$PATH"

run_wrap() { # <home-dir> <hook-name> <clean|disable|preset> [preset-value]
  local home=$1 hname=$2 mode=$3 pval=${4-}
  unset NODE_COMPILE_CACHE NODE_DISABLE_COMPILE_CACHE XDG_STATE_HOME
  case $mode in
    disable) NODE_DISABLE_COMPILE_CACHE=1; export NODE_DISABLE_COMPILE_CACHE ;;
    preset)  NODE_COMPILE_CACHE=$pval; export NODE_COMPILE_CACHE ;;
  esac
  HOME="$home" timeout 30 sh "$WRAP" "$hname" \
    <"$TEST_TMP/payload.json" >"$TEST_TMP/wrap.out" 2>"$TEST_TMP/wrap.err"
  WRAP_STATUS=$?
  unset NODE_COMPILE_CACHE NODE_DISABLE_COMPILE_CACHE
}

run_wrap_real() { # <home-dir> <hook-name>: the host's node, not the fake
  local home=$1 hname=$2
  unset NODE_COMPILE_CACHE NODE_DISABLE_COMPILE_CACHE XDG_STATE_HOME
  HOME="$home" PATH="$REAL_PATH" timeout 30 sh "$WRAP" "$hname" \
    <"$TEST_TMP/payload.json" >"$TEST_TMP/wrap.out" 2>"$TEST_TMP/wrap.err"
  WRAP_STATUS=$?
  unset NODE_COMPILE_CACHE NODE_DISABLE_COMPILE_CACHE
}

cache_of() { printf '%s/.local/state/autopilot/node-cache' "$1"; }

# ── case 1: first run creates the dir at exactly 700 and node sees it ──
FAKE_NODE_OUT='fake-allow-out' FAKE_NODE_ERR='fake-allow-err' FAKE_NODE_EXIT=0
export FAKE_NODE_OUT FAKE_NODE_ERR FAKE_NODE_EXIT
H1="$TEST_TMP/home1"; mkdir -p "$H1"
run_wrap "$H1" cache-allow-hook clean
CC1="$(cache_of "$H1")"
[ "$WRAP_STATUS" -eq 0 ] && ok "case1: first run exits 0" || no "case1: exit was $WRAP_STATUS ($(cat "$TEST_TMP/wrap.err"))"
[ -d "$CC1" ] && [ ! -L "$CC1" ] && ok "case1: first run created a real dir" || no "case1: $CC1 missing or not a dir"
[ "$(stat -c %a "$CC1" 2>/dev/null)" = 700 ] && ok "case1: created dir is exactly 700" || no "case1: mode was $(stat -c %a "$CC1" 2>/dev/null)"
[ "$(cat "$FAKE_NODE_ENV")" = "$CC1" ] && ok "case1: node saw NODE_COMPILE_CACHE=$CC1" || no "case1: node saw [$(cat "$FAKE_NODE_ENV")]"
[ "$(cat "$TEST_TMP/wrap.out")" = 'fake-allow-out' ] && ok "case1: stdout is the node's line only" || no "case1: stdout was [$(cat "$TEST_TMP/wrap.out")]"
[ "$(cat "$TEST_TMP/wrap.err")" = 'fake-allow-err' ] && ok "case1: stderr is the node's line only" || no "case1: stderr was [$(cat "$TEST_TMP/wrap.err")]"
cmp -s "$TEST_TMP/payload.json" "$FAKE_NODE_STDIN" && ok "case1: stdin reaches node byte-exact" || no "case1: stdin changed"

# ── case 2: parent is a regular file, the dir cannot be created ──
# Baseline "no cache": NODE_DISABLE_COMPILE_CACHE=1 makes the wrapper do
# nothing (no export, no mkdir) — the same state node is left in when the
# cache dir cannot be made.
H2="$TEST_TMP/home2"; mkdir -p "$H2/.local/state"
printf 'regular file\n' > "$H2/.local/state/autopilot"
HB="$TEST_TMP/home-base"; mkdir -p "$HB"
run_wrap "$HB" cache-allow-hook disable
[ "$WRAP_STATUS" -eq 0 ] && [ "$(cat "$FAKE_NODE_ENV")" = '__unset__' ] \
  && ok "case2 baseline: disable leaves the var unset, exit 0" || no "case2 baseline: status $WRAP_STATUS, var [$(cat "$FAKE_NODE_ENV")]"
[ ! -e "$HB/.local/state" ] && ok "case2 baseline: disable creates no state dir" || no "case2 baseline: a state dir appeared under the home"
cp "$TEST_TMP/wrap.out" "$TEST_TMP/base.allow.out"; cp "$TEST_TMP/wrap.err" "$TEST_TMP/base.allow.err"
FAKE_NODE_OUT='fake-block-out' FAKE_NODE_ERR='fake-block-err' FAKE_NODE_EXIT=2
export FAKE_NODE_OUT FAKE_NODE_ERR FAKE_NODE_EXIT
run_wrap "$HB" cache-block-hook disable
[ "$WRAP_STATUS" -eq 2 ] && ok "case2 baseline: block hook exits 2" || no "case2 baseline: exit was $WRAP_STATUS"
cp "$TEST_TMP/wrap.out" "$TEST_TMP/base.block.out"; cp "$TEST_TMP/wrap.err" "$TEST_TMP/base.block.err"

FAKE_NODE_OUT='fake-allow-out' FAKE_NODE_ERR='fake-allow-err' FAKE_NODE_EXIT=0
export FAKE_NODE_OUT FAKE_NODE_ERR FAKE_NODE_EXIT
run_wrap "$H2" cache-allow-hook clean
[ "$WRAP_STATUS" -eq 0 ] && ok "case2: allow hook still exits 0" || no "case2: exit was $WRAP_STATUS"
[ "$(cat "$FAKE_NODE_ENV")" = '__unset__' ] && ok "case2: node does not see the var" || no "case2: node saw [$(cat "$FAKE_NODE_ENV")]"
[ ! -e "$H2/.local/state/autopilot/node-cache" ] && ok "case2: no dir appeared under the regular file" || no "case2: something was created at the cache path"
cmp -s "$TEST_TMP/wrap.out" "$TEST_TMP/base.allow.out" && cmp -s "$TEST_TMP/wrap.err" "$TEST_TMP/base.allow.err" \
  && ok "case2: allow stdout/stderr byte-identical to the no-cache run" || no "case2: allow output drifted (out [$(cat "$TEST_TMP/wrap.out")], err [$(cat "$TEST_TMP/wrap.err")])"
FAKE_NODE_OUT='fake-block-out' FAKE_NODE_ERR='fake-block-err' FAKE_NODE_EXIT=2
export FAKE_NODE_OUT FAKE_NODE_ERR FAKE_NODE_EXIT
run_wrap "$H2" cache-block-hook clean
[ "$WRAP_STATUS" -eq 2 ] && ok "case2: block hook still exits 2" || no "case2: exit was $WRAP_STATUS"
cmp -s "$TEST_TMP/wrap.out" "$TEST_TMP/base.block.out" && cmp -s "$TEST_TMP/wrap.err" "$TEST_TMP/base.block.err" \
  && ok "case2: block stdout/stderr byte-identical to the no-cache run" || no "case2: block output drifted (out [$(cat "$TEST_TMP/wrap.out")], err [$(cat "$TEST_TMP/wrap.err")])"

# ── case 3: the cache path is a symlink → not set ──
H3="$TEST_TMP/home3"; mkdir -p "$H3/.local/state/autopilot"
mkdir -m 700 "$TEST_TMP/sym-target"
ln -s "$TEST_TMP/sym-target" "$H3/.local/state/autopilot/node-cache"
FAKE_NODE_OUT='fake-allow-out' FAKE_NODE_ERR='fake-allow-err' FAKE_NODE_EXIT=0
export FAKE_NODE_OUT FAKE_NODE_ERR FAKE_NODE_EXIT
run_wrap "$H3" cache-allow-hook clean
[ "$WRAP_STATUS" -eq 0 ] && ok "case3: hook still exits 0" || no "case3: exit was $WRAP_STATUS"
[ "$(cat "$FAKE_NODE_ENV")" = '__unset__' ] && ok "case3: symlinked dir is not used" || no "case3: node saw [$(cat "$FAKE_NODE_ENV")]"
[ -L "$H3/.local/state/autopilot/node-cache" ] && ok "case3: the symlink is left in place" || no "case3: the symlink was replaced"

# ── case 4: existing dir at 755 → not set, and the mode is not touched ──
H4="$TEST_TMP/home4"; mkdir -p "$H4/.local/state/autopilot/node-cache"
chmod 755 "$H4/.local/state/autopilot/node-cache"
run_wrap "$H4" cache-allow-hook clean
[ "$WRAP_STATUS" -eq 0 ] && ok "case4: hook still exits 0" || no "case4: exit was $WRAP_STATUS"
[ "$(cat "$FAKE_NODE_ENV")" = '__unset__' ] && ok "case4: 755 dir is not used" || no "case4: node saw [$(cat "$FAKE_NODE_ENV")]"
[ "$(stat -c %a "$H4/.local/state/autopilot/node-cache")" = 755 ] && ok "case4: mode was not changed (still 755)" || no "case4: mode became $(stat -c %a "$H4/.local/state/autopilot/node-cache")"

# ── case 5: a preset NODE_COMPILE_CACHE is kept, and nothing is created ──
H5="$TEST_TMP/home5"; mkdir -p "$H5"
PRESET="$TEST_TMP/preset-cache"; mkdir -m 700 "$PRESET"
run_wrap "$H5" cache-allow-hook preset "$PRESET"
[ "$WRAP_STATUS" -eq 0 ] && ok "case5: hook still exits 0" || no "case5: exit was $WRAP_STATUS"
[ "$(cat "$FAKE_NODE_ENV")" = "$PRESET" ] && ok "case5: the preset value is preserved" || no "case5: node saw [$(cat "$FAKE_NODE_ENV")]"
[ ! -e "$H5/.local/state" ] && ok "case5: a preset value means no dir is created" || no "case5: a state dir appeared under the home"

# ── case 6: a corrupted cache changes neither exit codes nor output (real node) ──
H6="$TEST_TMP/home6"; mkdir -p "$H6"
run_wrap_real "$H6" cache-allow-hook
[ "$WRAP_STATUS" -eq 0 ] && [ "$(cat "$TEST_TMP/wrap.out")" = 'cache-allow-out' ] \
  && [ "$(cat "$TEST_TMP/wrap.err")" = 'cache-allow-err' ] \
  && ok "case6: first real run (allow) exits 0 with its fixed output" || no "case6: status $WRAP_STATUS, out [$(cat "$TEST_TMP/wrap.out")], err [$(cat "$TEST_TMP/wrap.err")]"
CC6="$(cache_of "$H6")"
[ -d "$CC6" ] && ok "case6: the cache dir was created" || no "case6: $CC6 missing"
cache_found=0
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
  if [ -n "$(find "$CC6" -type f 2>/dev/null)" ]; then cache_found=1; break; fi
  sleep 0.2
done
[ "$cache_found" = 1 ] && ok "case6: the first run wrote cache files" || no "case6: no cache file appeared under $CC6"
run_wrap_real "$H6" cache-block-hook
[ "$WRAP_STATUS" -eq 2 ] && [ "$(cat "$TEST_TMP/wrap.out")" = 'cache-block-out' ] \
  && [ "$(cat "$TEST_TMP/wrap.err")" = 'cache-block-err' ] \
  && ok "case6: real run (block) exits 2 with its fixed output" || no "case6: status $WRAP_STATUS, out [$(cat "$TEST_TMP/wrap.out")], err [$(cat "$TEST_TMP/wrap.err")]"
find "$CC6" -type f | while IFS= read -r cf; do
  printf 'GARBAGE-CACHE-0123456789\n' > "$cf"
done
run_wrap_real "$H6" cache-allow-hook
[ "$WRAP_STATUS" -eq 0 ] && [ "$(cat "$TEST_TMP/wrap.out")" = 'cache-allow-out' ] \
  && [ "$(cat "$TEST_TMP/wrap.err")" = 'cache-allow-err' ] \
  && ok "case6: corrupted cache: allow hook keeps exit 0 and output" || no "case6: status $WRAP_STATUS, out [$(cat "$TEST_TMP/wrap.out")], err [$(cat "$TEST_TMP/wrap.err")]"
run_wrap_real "$H6" cache-block-hook
[ "$WRAP_STATUS" -eq 2 ] && [ "$(cat "$TEST_TMP/wrap.out")" = 'cache-block-out' ] \
  && [ "$(cat "$TEST_TMP/wrap.err")" = 'cache-block-err' ] \
  && ok "case6: corrupted cache: block hook keeps exit 2 and output" || no "case6: status $WRAP_STATUS, out [$(cat "$TEST_TMP/wrap.out")], err [$(cat "$TEST_TMP/wrap.err")]"

# ── case 7: empty HOME → not set, the hook runs as usual ──
# mkdir shim first on PATH records every mkdir attempt and fails it, so the
# "not set" assertion holds even where / is writable (root/CI): an empty HOME
# must not even try to create a root-level /.local/state cache.
CC_MKDIR_LOG="$TEST_TMP/mkdir-calls.log"; export CC_MKDIR_LOG
cat >"$TEST_TMP/bin/mkdir" <<'EOF'
#!/bin/sh
printf '%s\n' "$*" >>"$CC_MKDIR_LOG"
exit 1
EOF
chmod +x "$TEST_TMP/bin/mkdir"
rm -f "$CC_MKDIR_LOG"
FAKE_NODE_OUT='fake-allow-out' FAKE_NODE_ERR='fake-allow-err' FAKE_NODE_EXIT=0
export FAKE_NODE_OUT FAKE_NODE_ERR FAKE_NODE_EXIT
run_wrap "" cache-allow-hook clean
[ ! -s "$CC_MKDIR_LOG" ] && ok "case7: no mkdir attempted for an empty HOME" || no "case7: mkdir attempted: $(cat "$CC_MKDIR_LOG")"
rm -f "$TEST_TMP/bin/mkdir"
[ "$WRAP_STATUS" -eq 0 ] && ok "case7: hook still runs (exit 0) with an empty HOME" || no "case7: exit was $WRAP_STATUS"
[ "$(cat "$FAKE_NODE_ENV")" = '__unset__' ] && ok "case7: the cache var is not set" || no "case7: node saw [$(cat "$FAKE_NODE_ENV")]"
cmp -s "$TEST_TMP/wrap.out" "$TEST_TMP/base.allow.out" && cmp -s "$TEST_TMP/wrap.err" "$TEST_TMP/base.allow.err" \
  && ok "case7: stdout/stderr identical to the no-cache run" || no "case7: output drifted (out [$(cat "$TEST_TMP/wrap.out")], err [$(cat "$TEST_TMP/wrap.err")])"

finalize_test
