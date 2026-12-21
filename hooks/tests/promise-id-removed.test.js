'use strict';
// Negative control for deleting promise-needs-id-guard (Fleet-Task 01MAAYRZQ01EM3ZDA3YKX3DQ5V).
// A task_comment that says 「已開卡」 with no card id used to be denied; after the hook is
// gone that payload must not be registered or denied. bash-test-timeout-guard stays and
// still blocks a bare `npm test`.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..', '..');
const HOOKS_JSON = path.join(ROOT, 'hooks', 'hooks.json');
const PROMISE_HOOK = path.join(ROOT, 'hooks', 'promise-needs-id-guard.js');

const PROMISE_PAYLOAD = {
  session_id: 't',
  hook_event_name: 'PreToolUse',
  tool_name: 'mcp__fleet__task_comment',
  tool_input: { id: '01MAAYRZQ01EM3ZDA3YKX3DQ5V', content: '已開卡，等操作員' },
};

test('已開卡 without a card id is no longer registered or denied', () => {
  const manifest = fs.readFileSync(HOOKS_JSON, 'utf8');
  assert.equal(manifest.includes('promise-needs-id-guard'), false);
  assert.equal(fs.existsSync(PROMISE_HOOK), true);
  assert.equal(fs.readFileSync(PROMISE_HOOK, 'utf8').includes('已刪 hook 的墓碑'), true);

  // Remaining PreToolUse hooks on this matcher must not deny the old counterexample.
  const cfg = JSON.parse(manifest);
  const groups = (cfg.hooks && cfg.hooks.PreToolUse) || [];
  for (const group of groups) {
    const matcher = group.matcher || '';
    if (matcher && !new RegExp(`^(?:${matcher})$`).test('mcp__fleet__task_comment')) continue;
    for (const hook of group.hooks || []) {
      const cmd = String(hook.command || '');
      const m = cmd.match(/hooks\/([A-Za-z0-9_-]+)\.js/);
      if (!m) continue;
      const script = path.join(ROOT, 'hooks', `${m[1]}.js`);
      if (!fs.existsSync(script)) continue;
      const r = spawnSync('node', [script], {
        input: JSON.stringify(PROMISE_PAYLOAD),
        encoding: 'utf8',
        env: {
          ...process.env,
          AUTOPILOT_GATE_ASSUME_BLOCK: '1',
          AUTOPILOT_GUARD_STATS: 'off',
          AUTOPILOT_HOOK_LOG: 'off',
          AUTOPILOT_GATE_EVENTS: 'off',
        },
      });
      const denied = r.status === 2
        || /"permissionDecision"\s*:\s*"deny"/.test(r.stdout || '');
      assert.equal(denied, false, `${m[1]} still denied a promise phrase without an id`);
    }
  }
});

test('remaining bash-test-timeout-guard still blocks npm test without timeout', () => {
  const r = spawnSync('node', [path.join(ROOT, 'hooks', 'bash-test-timeout-guard.js')], {
    input: JSON.stringify({
      session_id: 't',
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'npm test' },
    }),
    encoding: 'utf8',
    env: {
      ...process.env,
      AUTOPILOT_GUARD_STATS: 'off',
      AUTOPILOT_HOOK_LOG: 'off',
      AUTOPILOT_GATE_EVENTS: 'off',
    },
  });
  assert.equal(r.status, 2);
});
