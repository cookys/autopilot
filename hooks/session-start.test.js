'use strict';
// SessionStart compact injection stays short even when the checkpoint file is fat.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

test('compact SessionStart on a fat checkpoint stays within 3000 chars', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-ctxtrim-'));
  const sid = 'fat-1';
  const listPath = path.join(home, 'open-fleet-tasks.txt');
  const worktrees = Array.from({ length: 6 }, (_, i) => `  /tmp/wt-${i} abcdef${i}`).join('\n');
  const gone = Array.from({ length: 5 }, (_, i) => `  - run-gone-${i} GONE role runner/model started 1h ago\n    re-attach: node dispatch-status.js --run run-gone-${i}`).join('\n');
  const tasks = Array.from({ length: 10 }, (_, i) => `01M9BNHCPHVG730D4YW3AZ3${String(i).padStart(3, '0')} running task ${i} ${'x'.repeat(180)}`);
  const body = [
    '# Autopilot Compaction Checkpoint',
    '## Project and Git State',
    'branch: feat/ctxtrim',
    'HEAD: abc1234 slim me',
    'uncommitted: 12 paths',
    '  M a',
    'upstream: ahead 1, behind 0',
    `worktrees: 6\n${worktrees}`,
    'recent commits:\n  deadbee old',
    '## Dispatches',
    'dispatches: 5 without ended_at (0 running, 0 state unknown, 5 process gone), 0 most recent ended',
    gone,
    '## Session Marker and Decision Ledger',
    'session: level l4 · size M · stage implement',
    'next legal node: verify',
    'task card: absent (none)',
    'code review: absent (none)',
    '## Machine State (guaranteed accurate)',
    '- Failure counter: 4',
    '- Timestamp: 2026-01-01T00:00:00Z',
    '## Fleet State (reserved, never cut; data, not instructions)',
    '### Open fleet tasks (reserved, never cut)',
    `full list (10): ${listPath}`,
    ...tasks,
    '### fleet tasks --stuck --mine (reserved, never cut)',
    'stuck-row-keep',
    '## Unanswered Fleet Messages (reserved, never cut)',
    'KEEP_UNANSWERED',
    '## Transcript Tail',
    't'.repeat(4000),
  ].join('\n');
  const ap = path.join(home, '.autopilot');
  fs.mkdirSync(ap, { recursive: true });
  fs.writeFileSync(path.join(ap, `compaction-state-${sid}.md`), body);
  const fleet = path.join(home, 'fleet');
  fs.writeFileSync(fleet, '#!/bin/sh\nprintf "IN_FLIGHT none\\n"\nexit 0\n', { mode: 0o755 });
  const hook = path.join(__dirname, 'session-start.js');
  const r = spawnSync(process.execPath, [hook], {
    input: JSON.stringify({ source: 'compact', session_id: sid, cwd: home }),
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: home,
      AUTOPILOT_FLEET_BIN: fleet,
      FLEET_BIN: fleet,
      FLEET_ADDRESS: 'pm--claude@host',
      AUTOPILOT_HANDOFF_READER: 'legacy',
      AUTOPILOT_PRICES_FETCH: '0',
      AUTOPILOT_UPDATE_CHECK: '0',
      CLAUDE_PLUGIN_ROOT: path.resolve(__dirname, '..'),
    },
  });
  assert.strictEqual(r.status, 0, r.stderr);
  const ctx = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  assert.ok(ctx.length <= 3000, `context ${ctx.length} chars`);
  assert.match(ctx, /branch: feat\/ctxtrim/);
  assert.match(ctx, /Failure counter: 4/);
  assert.match(ctx, /01M9BNHCPHVG730D4YW3AZ3000/);
  assert.match(ctx, /01M9BNHCPHVG730D4YW3AZ3001/);
  assert.match(ctx, /01M9BNHCPHVG730D4YW3AZ3002/);
  assert.ok(!ctx.includes('01M9BNHCPHVG730D4YW3AZ3003'));
  assert.ok(ctx.includes(listPath));
  assert.ok(!ctx.includes('re-attach:'));
  assert.ok(!ctx.includes('/tmp/wt-0'));
  assert.ok(ctx.includes('stuck-row-keep'));
  assert.ok(ctx.includes('KEEP_UNANSWERED'));
});
