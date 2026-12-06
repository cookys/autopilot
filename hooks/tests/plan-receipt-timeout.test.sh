#!/usr/bin/env bash
# plan-receipt-timeout.test.sh — C2 (controller plan, I7): the plan-receipt hook (task_accept matcher) never blocks
# (plan-receipt.js always exits 0; internal stages sum to 18s), so its hooks.json timeout is 20s, not 25s, and it
# stays fail-open (onFailure continue). Pins the value; with the timeout reverted to 25 this test goes red.
. "$(dirname "$0")/lib.sh"
RES=$(cd "$REPO_ROOT" && node -e '
const h=require("./hooks/hooks.json").hooks;
const out=[];
for(const g of Object.values(h)) for(const m of g) for(const x of m.hooks||[])
  if(/hooks\/plan-receipt\.js/.test(x.command)) out.push(m.matcher+"|"+x.timeout+"|"+x.onFailure);
console.log(out.join("\n"));')
assert_eq "$RES" "mcp__fleet__task_accept|20|continue" "plan-receipt: timeout 20s, onFailure continue"
finalize_test
