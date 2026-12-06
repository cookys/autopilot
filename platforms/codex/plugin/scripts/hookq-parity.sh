#!/usr/bin/env bash
# scripts/hookq-parity.sh [hook ...]
# Parity check for the hooks routed through fleet-hookq (hooks/fleet-hook-run.sh): feeds every fixture
# hooks/tests/fixtures/hookq-parity/<hook>/*.json through `node hooks/<hook>.js` and through the fleet-hookq binary
# (FLEET_HOOKQ_BIN, default ~/.local/share/fleet/current/bin/fleet-hookq), each in a fresh sandbox HOME / XDG_RUNTIME_DIR /
# git-repo cwd. hookq still reaches the real guard daemon: the socket path is resolved from the caller's environment
# (FLEET_GUARDD_SOCKET, else $XDG_RUNTIME_DIR/fleet/guardd.sock, else /run/user/<uid>/fleet/guardd.sock, else
# $HOME/.local/state/fleet/guardd.sock) and passed explicitly. A fixture may carry a `_setup` shell snippet (run in the
# sandbox before each side; stripped from the payload). Compares exit code + stdout + stderr (minus the last marker line).
# One line per sample: hook sample node_exit native_exit native_decided(yes|no) match|DIFF. Exit 1 on any DIFF.
set -u
root=$(cd "$(dirname "$0")/.." && pwd)
hookq=${FLEET_HOOKQ_BIN:-$HOME/.local/share/fleet/current/bin/fleet-hookq}
[ -x "$hookq" ] || { echo "hookq-parity: no hookq binary at $hookq" >&2; exit 2; }

sock=${FLEET_GUARDD_SOCKET:-}
if [ -z "$sock" ]; then
  if [ -n "${XDG_RUNTIME_DIR:-}" ]; then sock=$XDG_RUNTIME_DIR/fleet/guardd.sock
  elif [ -S "/run/user/$(id -u)/fleet/guardd.sock" ]; then sock=/run/user/$(id -u)/fleet/guardd.sock
  else sock=$HOME/.local/state/fleet/guardd.sock; fi
fi
[ -S "$sock" ] || { echo "hookq-parity: no guard daemon socket at $sock" >&2; exit 2; }

hooks=("$@")
[ ${#hooks[@]} -gt 0 ] || hooks=(bash-test-timeout-guard waiting-typed-guard fleet-quota-wait-guard promise-needs-id-guard no-op-rerun-guard reload-watch)
work=
trap '[ -z "$work" ] || rm -rf "$work"' EXIT
work=$(mktemp -d "${TMPDIR:-/tmp}/hookq-parity.XXXXXX")

# run_side <node|native> <hook> <fixture> <outprefix>
run_side() {
  local mode=$1 hook=$2 fx=$3 out=$4 sb="$work/sb.$1"
  rm -rf "$sb"; mkdir -p "$sb/home" "$sb/xdg" "$sb/repo"
  ( cd "$sb/repo" && git init -q && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m init ) >/dev/null 2>&1
  node -e 'const fs=require("fs");const p=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));const s=p._setup||"";delete p._setup;fs.writeFileSync(process.argv[2],JSON.stringify(p));fs.writeFileSync(process.argv[3],s)' "$fx" "$sb/in" "$sb/setup"
  ( cd "$sb/repo" && HOME="$sb/home" sh "$sb/setup" ) >/dev/null 2>&1
  local cmd
  if [ "$mode" = node ]; then cmd=(node "$root/hooks/$hook.js"); else cmd=("$hookq" "$hook"); fi
  ( cd "$sb/repo" && env HOME="$sb/home" XDG_RUNTIME_DIR="$sb/xdg" FLEET_GUARDD_SOCKET="$sock" CLAUDE_PLUGIN_ROOT="$root" \
      AUTOPILOT_GUARD_STATS=off timeout 20 "${cmd[@]}" <"$sb/in" >"$out.out" 2>"$out.err" )
  echo $? >"$out.code"
}

total=0; diffs=0
for hook in "${hooks[@]}"; do
  for fx in "$root/hooks/tests/fixtures/hookq-parity/$hook"/*.json; do
    sample=$(basename "$fx" .json)
    run_side node "$hook" "$fx" "$work/node"
    run_side native "$hook" "$fx" "$work/native"
    nexit=$(cat "$work/node.code"); qexit=$(cat "$work/native.code")
    decided=no
    if tail -n 1 "$work/native.err" | grep -q "^fleet-hook-ok v1 $hook "; then
      decided=yes; sed -i '$d' "$work/native.err"
    fi
    # sandbox paths differ per side; mask them before comparing
    for s in node native; do
      sed -i "s|$work/sb\.[a-z]*|<SB>|g" "$work/$s.out" "$work/$s.err"
    done
    verdict=match
    if [ "$nexit" != "$qexit" ] || ! cmp -s "$work/node.out" "$work/native.out" || ! cmp -s "$work/node.err" "$work/native.err"; then
      verdict=DIFF; diffs=$((diffs + 1))
      { echo "--- DIFF $hook/$sample"; diff <(cat "$work/node.out" "$work/node.err") <(cat "$work/native.out" "$work/native.err") | head -10; } >&2
    fi
    printf '%s %s %s %s %s %s\n' "$hook" "$sample" "$nexit" "$qexit" "$decided" "$verdict"
    total=$((total + 1))
  done
done
echo "total=$total diff=$diffs"
[ "$diffs" -eq 0 ]
