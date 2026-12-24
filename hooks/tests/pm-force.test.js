'use strict';
// pm-force (autopilot side): fleet-send-work-order-guard first-line binding cases.
// The one-case-per-hook bypass coverage, the reason rules, the audit field shape and the
// red-line negative cases live in hooks/lib/pm-force.test.js.
//
// Fleet-Task 01M9REQBEPA0D22J8S571AVPSF.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const HOOKS = path.join(ROOT, 'hooks');

const PM = 'ns/pm/pm--claude';
const ID26 = '01M7RSNEWJ85N4906CNC4Z3QFX'; // valid Crockford base32, 26 chars

test('fleet-send-work-order-guard: first-line binding (appended scope)', () => {
  const guard = require(path.join(HOOKS, 'fleet-send-work-order-guard.js'));
  const call = (content) => guard.decide({
    tool_name: 'mcp__fleet__send',
    tool_input: { to: 'ns/hostC/gpu-lead--claude', content },
  }, {});

  // A 26-char task id on the first line is already bound: no [no-task: …] needed.
  assert.equal(call(`${ID26}\n請回報 run id`), null);
  // A first-line [no-task: 理由] marker binds a message that has no task id.
  assert.equal(call('[no-task: 純裁示]\n請回報 run id'), null);
  // Neither a first-line id nor a first-line [no-task: …]: still a work order, so it is blocked.
  const blocked = call('請回報 run id');
  assert.equal(blocked.hookSpecificOutput.permissionDecision, 'deny');
});

// Review fix ③ (agy round 1): the first-line marker needs a non-empty reason AND a closing bracket.
// Red before the pattern fix: `[no-task:]`, `[no-task:   ]` and an unclosed `[no-task: x` all matched
// \S (the `]` itself, or any non-space) and let an empty-reason marker bypass the work-order guard.
test('fleet-send-work-order-guard: an empty or unclosed [no-task marker does not bind', () => {
  const guard = require(path.join(HOOKS, 'fleet-send-work-order-guard.js'));
  const decisionOf = (content) => {
    const r = guard.decide({
      tool_name: 'mcp__fleet__send',
      tool_input: { to: 'ns/hostC/gpu-lead--claude', content },
    }, {});
    return r && r.hookSpecificOutput ? r.hookSpecificOutput.permissionDecision : 'allow';
  };
  assert.equal(decisionOf('[no-task:]\n請回報 run id'), 'deny', 'empty marker [no-task:] must not bind');
  assert.equal(decisionOf('[no-task:   ]\n請回報 run id'), 'deny', 'whitespace-only marker must not bind');
  assert.equal(decisionOf('[no-task: x\n請回報 run id'), 'deny', 'unclosed marker must not bind');
  // A marker with a real reason and a closing bracket still binds.
  assert.equal(decisionOf('[no-task: 純裁示]\n請回報 run id'), 'allow');
});
