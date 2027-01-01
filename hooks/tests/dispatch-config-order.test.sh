#!/usr/bin/env bash
# dispatch-config-order: orderForSize precedence + max_attempts counting (fake home/pool only).
set -u
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
export TMPDIR="${TMPDIR:-$ROOT/.scratch}"; mkdir -p "$TMPDIR"
export AUTOPILOT_HOME="$(mktemp -d "$TMPDIR/dc-home.XXXXXX")"
trap 'rm -rf "$AUTOPILOT_HOME"' EXIT
export AUTOPILOT_FLEET_ADDRESS="seat-a"
fail=0
node - "$ROOT" <<'JS' || fail=1
const assert=require('node:assert/strict'), dc=require(process.argv[2]+'/scripts/lib/dispatch-config');
const pool={version:17,dispatch_defaults:{engine_by_size:{S:['qwen4-a3b','glimmer-1.5']},max_attempts:3}};
const builtin={S:['qwen4-a3b']};
assert.deepEqual(dc.orderForSize({seat:'seat-a',size:'S',poolDoc:pool,builtinMap:builtin}).order,['qwen4-a3b','glimmer-1.5']);
// no pool -> builtin identical
assert.deepEqual(dc.orderForSize({seat:'seat-a',size:'S',poolDoc:{},builtinMap:builtin}).order,['qwen4-a3b']);
// explicit engine_source marking is a dispatch-hetero concern; lib exposes maxAttempts
assert.equal(dc.maxAttempts({poolDoc:pool}),3);
assert.equal(dc.maxAttempts({poolDoc:{}}),null);
// S_compile set in dispatch_defaults uses its own list (builtin S fills the rest).
assert.deepEqual(dc.orderForSize({seat:'seat-a',size:'S_compile',poolDoc:{version:17,dispatch_defaults:{engine_by_size:{S_compile:['glimmer-1.5']}}},builtinMap:builtin}).order,['glimmer-1.5','qwen4-a3b']);
// S_compile unset falls back to the S order.
assert.deepEqual(dc.orderForSize({seat:'seat-a',size:'S_compile',poolDoc:pool,builtinMap:builtin}).order,['qwen4-a3b','glimmer-1.5']);
JS
[ "$fail" = 0 ] && echo "dispatch-config-order: ok"
exit $fail
