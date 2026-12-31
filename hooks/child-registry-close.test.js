#!/usr/bin/env node
'use strict';
require('../scripts/lib/test-tmp').isolateTmp('crc-');

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HOOK = path.join(__dirname, 'subagent-fleet-task.js');
const SID = 'sess-close-1';

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'child-close-'));
  const log = path.join(dir, 'argv.log');
  const stub = path.join(dir, 'fleet');
  fs.writeFileSync(stub, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${log}"\nexit 0\n`, { mode: 0o755 });
  const tp = path.join(dir, `${SID}.jsonl`);
  fs.writeFileSync(tp, '');
  const sub = path.join(dir, SID, 'subagents');
  fs.mkdirSync(sub, { recursive: true });
  for (const id of ['a1', 'b2']) fs.writeFileSync(path.join(sub, `agent-${id}.jsonl`), '');
  return { dir, log, stub, tp };
}

function run(ctx, payload) {
  const r = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ session_id: SID, transcript_path: ctx.tp, cwd: ctx.dir, ...payload }), encoding: 'utf8', timeout: 8000,
    env: { ...process.env, FLEET_BIN: ctx.stub, FLEET_ADDRESS: 'ns/courier/seat', AUTOPILOT_WRITE_OUTBOX: '0' },
  });
  assert.equal(r.status, 0);
  return fs.existsSync(ctx.log) ? fs.readFileSync(ctx.log, 'utf8').trim().split('\n').filter((l) => l.startsWith('child ')) : [];
}

test('TaskStop of a subagent sends child end killed', () => {
  const ctx = setup();
  const l = run(ctx, { hook_event_name: 'PostToolUse', tool_name: 'TaskStop', tool_input: { task_id: 'a1' } });
  assert.equal(l.length, 1);
  assert.match(l[0], /^child end --seat ns\/courier\/seat --session sess-close-1 --child a1 --source in_process --engine claude --status killed /);
});

test('TaskStop of a non-subagent task sends nothing', () => {
  const ctx = setup();
  assert.deepEqual(run(ctx, { hook_event_name: 'PostToolUse', tool_name: 'TaskStop', tool_input: { task_id: 'bash1' } }), []);
});

test('SessionEnd ends every subagent of the session', () => {
  const ctx = setup();
  const l = run(ctx, { hook_event_name: 'SessionEnd' });
  assert.equal(l.length, 2);
  assert.ok(l.every((x) => x.includes('--status killed') && x.includes('--result session_end')));
  assert.ok(l.some((x) => x.includes('--child a1')) && l.some((x) => x.includes('--child b2')));
});

test('SessionStart resume ends old subagents; startup does not', () => {
  const ctx = setup();
  assert.equal(run(ctx, { hook_event_name: 'SessionStart', source: 'startup' }).length, 0);
  const l = run(ctx, { hook_event_name: 'SessionStart', source: 'resume' });
  assert.equal(l.length, 2);
  assert.ok(l.every((x) => x.includes('--result parent_gone')));
});

test('hooks.json registers the close hook on SessionEnd and SessionStart resume', () => {
  const h = JSON.parse(fs.readFileSync(path.join(__dirname, 'hooks.json'), 'utf8')).hooks;
  const has = (ev, m) => h[ev].some((g) => g.matcher === m && g.hooks.some((x) => x.command.includes('subagent-fleet-task.js')));
  assert.ok(has('SessionEnd', ''));
  assert.ok(has('SessionStart', 'resume'));
});
