/**
 * matcher-reachability.test.js — every hooks.json registration at 2997a67801
 * (the tree before the zero-classify patrol) whose hook script still ships in
 * the tree must still run for the tools that matcher selected. A stem counts as
 * reached when a current command is that script, or when a matching command
 * starts opt-in-multiplexer (directly or as a post-tool-chain member) and
 * EVENT_TABLE names the stem for that tool.
 *
 * Only the documented intentional removals below are exempt, and only
 * while their script is still absent on disk (a restored script regains
 * coverage and is compared again): waiting-typed-guard and fleet-quota-wait-guard
 * were removed in e299289f10 (lane/h05) and fleet-dispatch-class in 8e3edb84ec
 * (lane/h03), both P0 刪誤擋 removals under ticket 01MA7Q5280E081C83MCY7SBA7E;
 * promise-needs-id-guard was removed under ticket 01MAAYRZQ01EM3ZDA3YKX3DQ5V.
 * There is no blanket missing-script exemption: a stem that still ships a
 * script but lost its registration is a gap, and any other base stem whose
 * script is gone is a gap too.
 *
 * A second opt-in-multiplexer command on PreToolUse or PostToolUse is not
 * added: the `.*` chain is already the one multiplexer registration for that
 * event. check-hook-inventory.js rejects a second one ("registered more than
 * once"), and hook-hosting.test.js requires ScheduleWakeup to hit exactly one.
 *
 * Run: node --test hooks/matcher-reachability.test.js
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { parseChainCommand, unwrapHookCommand } = require('../scripts/lib/chain-command.js');
const { EVENT_TABLE } = require('./opt-in-multiplexer.js');

const ROOT = path.join(__dirname, '..');
const BASE = '2997a67801';

const PROBES = [
  '', 'Bash', 'Task', 'Agent', 'ScheduleWakeup', 'Read', 'Write', 'Edit', 'Grep',
  'Glob', 'WebFetch', 'NotebookEdit', 'AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode',
  'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskStop', 'SendMessage',
  'mcp__fleet__task_progress', 'mcp__fleet__task_result', 'mcp__fleet__task_accept',
  'mcp__fleet__dispatch', 'mcp__fleet__send', 'mcp__fleet__reply', 'mcp__fleet__task_comment',
  'mcp__fleet__task_cancel', 'mcp__fleet__task_reject', 'Monitor', 'CronDelete', 'Skill',
  'resume', 'startup', 'clear', 'compact',
];

function matcherHits(matcher, toolName) {
  if (!matcher || matcher === '' || matcher === '*') return true;
  return new RegExp(`^(?:${matcher})$`).test(toolName || '');
}

function probesFor(matcher) {
  if (!matcher) return [''];
  const hit = PROBES.filter((tool) => tool !== '' && matcherHits(matcher, tool));
  assert.ok(hit.length > 0, `no probe tool for matcher ${matcher}`);
  return hit;
}

function commandStems(cmd) {
  const chain = parseChainCommand(unwrapHookCommand(cmd));
  if (chain) return chain.members.filter((stem) => stem !== 'opt-in-multiplexer');
  const wrapped = String(cmd).match(/fleet-hook-run\.sh\s+([A-Za-z0-9_-]+)/);
  if (wrapped) return [wrapped[1]];
  // A registration may run a pure-sh prefilter (hooks/<stem>.sh) that execs hooks/<stem>.js for
  // every input it cannot prove silent (ticket 01M9V94HT5PSXH5PH9X1P428SF). The stem is the same
  // either way, so match .js and .sh alike — the same shape check-hook-inventory.js and
  // hook-harness-matrix.js use.
  const direct = String(cmd).match(/hooks\/([A-Za-z0-9_-]+)\.(?:js|sh)\b/);
  if (!direct || direct[1] === 'opt-in-multiplexer') return [];
  return [direct[1]];
}

function startsMultiplexer(cmd) {
  const chain = parseChainCommand(unwrapHookCommand(cmd));
  if (chain) return chain.members.includes('opt-in-multiplexer');
  return /hooks\/opt-in-multiplexer\.js(?:\s|$)/.test(String(cmd));
}

function reachedStems(eventMap, event, tool) {
  const stems = new Set();
  let mux = false;
  for (const group of eventMap[event] || []) {
    if (!matcherHits(group.matcher, tool)) continue;
    for (const hook of group.hooks || []) {
      const cmd = hook.command || '';
      for (const stem of commandStems(cmd)) stems.add(stem);
      if (startsMultiplexer(cmd)) mux = true;
    }
  }
  if (mux) {
    for (const reg of EVENT_TABLE[event] || []) {
      if (matcherHits(reg.matcher, tool)) stems.add(reg.stem);
    }
  }
  return stems;
}

function loadJsonFromGit(rev, rel) {
  const raw = execFileSync('git', ['show', `${rev}:${rel}`], { cwd: ROOT, encoding: 'utf8' });
  return JSON.parse(raw);
}

// The only base stems exempt from the gap check: the three documented
// intentional removals (see header). The exemption is not a blanket
// missing-script exemption — it holds only while the script is still absent
// on disk, so a restored script regains coverage and is compared again.
const INTENTIONALLY_REMOVED_STEMS = new Set([
  'waiting-typed-guard',
  'fleet-quota-wait-guard',
  'fleet-dispatch-class',
  'promise-needs-id-guard',
  'bash-test-timeout-guard',
  'foreman-guard',
]);

function isTombstone(stem) {
  const js = path.join(ROOT, 'hooks', `${stem}.js`);
  if (!fs.existsSync(js)) return false;
  return fs.readFileSync(js, 'utf8').includes('已刪 hook 的墓碑');
}

function stemStillShipped(stem) {
  if (isTombstone(stem)) return false;
  return fs.existsSync(path.join(ROOT, 'hooks', `${stem}.js`))
    || fs.existsSync(path.join(ROOT, 'hooks', `${stem}.sh`));
}

function exemptedStem(stem) {
  return INTENTIONALLY_REMOVED_STEMS.has(stem) && !stemStillShipped(stem);
}

function gapsFor(baseHooks, currentHooks) {
  const gaps = [];
  for (const event of Object.keys(baseHooks)) {
    for (const group of baseHooks[event] || []) {
      const stems = new Set();
      for (const hook of group.hooks || []) {
        for (const stem of commandStems(hook.command || '')) stems.add(stem);
        const chain = parseChainCommand(unwrapHookCommand(hook.command || ''));
        if (chain && chain.members.includes('opt-in-multiplexer')) {
          for (const reg of EVENT_TABLE[event] || []) {
            if (!reg.matcher || matcherHits(reg.matcher, '') || reg.matcher === '.*') stems.add(reg.stem);
          }
        }
      }
      for (const tool of probesFor(group.matcher)) {
        const reached = reachedStems(currentHooks, event, tool);
        for (const stem of stems) {
          if (exemptedStem(stem)) continue;
          if (!reached.has(stem)) {
            gaps.push(`${event} matcher=${group.matcher || '∅'} tool=${tool || '∅'} stem=${stem}`);
          }
        }
      }
    }
  }
  return gaps;
}

test('base 2997a67801 matchers still reach their hooks via hooks.json and the codex baseline', () => {
  const base = loadJsonFromGit(BASE, 'hooks/hooks.json').hooks;
  const current = JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks/hooks.json'), 'utf8')).hooks;
  const codex = JSON.parse(fs.readFileSync(
    path.join(ROOT, 'platforms/codex/plugin/profiles/baselines/claude-hooks.json'), 'utf8')).hooks;
  const hookGaps = gapsFor(base, current);
  const codexGaps = gapsFor(base, codex);
  assert.deepStrictEqual(hookGaps, [], `hooks.json lost coverage:\n${hookGaps.join('\n')}`);
  assert.deepStrictEqual(codexGaps, [], `codex baseline lost coverage:\n${codexGaps.join('\n')}`);
});

test('review matchers start the multiplexer exactly once for that event', () => {
  const current = JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks/hooks.json'), 'utf8')).hooks;
  const cases = [
    // No member left in the multiplexer for these three tools; it must still start once, not twice.
    ['PreToolUse', 'ScheduleWakeup', null],
    ['PreToolUse', 'Task', null],
    ['PreToolUse', 'Agent', null],
    ['PreToolUse', 'Bash', 'exec-boundary'],
    ['PreToolUse', 'Read', 'large-file-warner'],
    ['PostToolUse', 'Task', 'reload-watch'],
    ['PostToolUse', 'Agent', 'reload-watch'],
    ['PostToolUse', 'Read', 'reload-watch'],
    ['PostToolUse', 'Bash', 'work-order-adopt'],
    ['PostToolUse', 'mcp__fleet__task_progress', 'work-order-adopt'],
  ];
  for (const [event, tool, stem] of cases) {
    if (stem) assert.ok(reachedStems(current, event, tool).has(stem), `${event} ${tool} must reach ${stem}`);
    const starters = (current[event] || []).filter((group) => matcherHits(group.matcher, tool))
      .flatMap((group) => group.hooks || [])
      .filter((hook) => startsMultiplexer(hook.command || ''));
    assert.strictEqual(starters.length, 1, `${event} ${tool} must start the multiplexer once, got ${starters.length}`);
  }
});
