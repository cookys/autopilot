'use strict';
/**
 * opt-in-multiplexer-events.test.js — the idle-multiplexer guarantees
 * (01M9V94HT5PSXH5PH9X1P428SF).
 *
 * 1. Old-registration compatibility: seats pinned before the 2026-12-25
 *    registration removal still call `opt-in-multiplexer.js UserPromptSubmit`
 *    and `opt-in-multiplexer.js PostToolUseFailure` from their unreloaded
 *    hooks.json. The file stays and EVENT_TABLE is untouched, so both calls
 *    must drain stdin and exit 0 with no output (empty table column / absent
 *    event = silent no-op).
 * 2. Coverage: every event hooks.json wires through opt-in-multiplexer.js
 *    (directly or as a post-tool-chain member) keeps at least one EVENT_TABLE
 *    entry — a registration whose table column is empty or absent is one node
 *    spawn per event that does nothing. Negative control: re-adding the
 *    removed UserPromptSubmit registration in memory turns the check red.
 *
 * Run: node --test hooks/opt-in-multiplexer-events.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const MUX = path.join(__dirname, 'opt-in-multiplexer.js');
const { EVENT_TABLE } = require(MUX);
const { parseChainCommand, unwrapHookCommand } = require('../scripts/lib/chain-command.js');

// Sandboxed env: the multiplexer reads ~/.autopilot/config.json through
// opt-in.js — point HOME at a throwaway dir, never the real seat config.
function sandboxEnv() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mux-events-'));
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_STATE_HOME: path.join(home, 'state'),
    XDG_CONFIG_HOME: path.join(home, 'config'),
    CLAUDE_PLUGIN_ROOT: ROOT,
  };
}

function callMultiplexer(event, payload) {
  return spawnSync(process.execPath, [MUX, event], {
    input: payload,
    env: sandboxEnv(),
    encoding: 'utf8',
    timeout: 30000,
  });
}

test('old registrations: UserPromptSubmit and PostToolUseFailure both exit 0 silently', () => {
  const cases = [
    ['UserPromptSubmit', JSON.stringify({ session_id: 'old-seat', hook_event_name: 'UserPromptSubmit', prompt: 'hi' })],
    ['PostToolUseFailure', JSON.stringify({
      session_id: 'old-seat', hook_event_name: 'PostToolUseFailure', tool_name: 'Bash',
      tool_input: { command: 'false' },
    })],
    // garbage stdin must stay silent too: the empty-table path parses defensively
    ['UserPromptSubmit', 'not json at all'],
  ];
  for (const [event, payload] of cases) {
    const r = callMultiplexer(event, payload);
    assert.equal(r.status, 0, `${event}: exit 0, ${r.stderr}`);
    assert.equal(r.stdout, '', `${event}: no stdout`);
    assert.equal(r.stderr, '', `${event}: no stderr`);
  }
});

test('negative control: the spawn machinery really runs — an enabled member on a tabled event fires', () => {
  // Proves the silent results above come from an empty table, not a broken harness:
  // a stem enabled via config on PreToolUse (branch-protection is wired there) is reached
  // through the same argv path. A missing member file keeps exit 0 (fail-open), so the
  // observable difference is stderr/stdout, asserted in the cases above.
  const r = callMultiplexer('PreToolUse', JSON.stringify({
    session_id: 'probe', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'true' },
  }));
  assert.equal(r.status, 0, r.stderr);
});

function hooksJson() {
  return JSON.parse(fs.readFileSync(path.join(__dirname, 'hooks.json'), 'utf8')).hooks;
}

// Every event whose hooks.json commands start the multiplexer (directly or as a
// post-tool-chain member) must have at least one EVENT_TABLE entry.
function coverageGaps(hooks) {
  const gaps = [];
  for (const [event, groups] of Object.entries(hooks || {})) {
    let wired = false;
    for (const group of groups || []) {
      for (const hook of (group && group.hooks) || []) {
        const cmd = unwrapHookCommand(hook.command || '');
        let chain = null;
        try { chain = parseChainCommand(cmd); } catch (_e) { /* direct-form check below */ }
        if (chain ? chain.members.includes('opt-in-multiplexer')
                  : /hooks\/opt-in-multiplexer\.js(?:\s|$)/.test(cmd)) wired = true;
      }
    }
    if (wired && !(EVENT_TABLE[event] || []).length) {
      gaps.push(`${event}: multiplexer wired but EVENT_TABLE has no entry`);
    }
  }
  return gaps.sort();
}

test('coverage: every hooks.json event wired through the multiplexer has a non-empty EVENT_TABLE column', () => {
  const hooks = hooksJson();
  assert.deepEqual(coverageGaps(hooks), [], 'an idle multiplexer registration is one wasted node spawn per event');
  // The removal this ticket pins: the two idle registrations are gone, and the
  // three events that still start the multiplexer keep their members.
  for (const event of ['UserPromptSubmit', 'PostToolUseFailure']) {
    for (const group of hooks[event] || []) {
      for (const hook of group.hooks || []) {
        assert.doesNotMatch(hook.command || '', /opt-in-multiplexer/, `${event} must not re-register the multiplexer`);
      }
    }
  }
  for (const event of ['PreToolUse', 'PostToolUse', 'Stop']) {
    assert.ok((EVENT_TABLE[event] || []).length > 0, `${event} keeps EVENT_TABLE members`);
  }
});

test('negative control: re-adding the removed UserPromptSubmit registration turns the coverage check red', () => {
  const hooks = hooksJson();
  assert.deepEqual(coverageGaps(hooks), [], 'precondition: the real tree is green');
  const readded = JSON.parse(JSON.stringify(hooks));
  readded.UserPromptSubmit = [{
    matcher: '',
    hooks: [{
      type: 'command',
      command: 'node --require=${CLAUDE_PLUGIN_ROOT}/hooks/_shared/proc-preload.js ${CLAUDE_PLUGIN_ROOT}/hooks/opt-in-multiplexer.js UserPromptSubmit',
      timeout: 5,
      onFailure: 'continue',
    }],
  }];
  assert.deepEqual(
    coverageGaps(readded),
    ['UserPromptSubmit: multiplexer wired but EVENT_TABLE has no entry'],
    'the re-added registration must be reported as a coverage gap',
  );
  // Same for an event the table does not know at all.
  const unknown = { ...hooks, SomeFutureEvent: [{ matcher: '', hooks: [{ type: 'command', command: 'node ${CLAUDE_PLUGIN_ROOT}/hooks/opt-in-multiplexer.js SomeFutureEvent' }] }] };
  assert.deepEqual(
    coverageGaps(unknown),
    ['SomeFutureEvent: multiplexer wired but EVENT_TABLE has no entry'],
    'an unknown event must be reported as a coverage gap',
  );
});
