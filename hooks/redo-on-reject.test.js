'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const hook = path.join(__dirname, 'redo-on-reject.js');
const task = '01M9QYW4XSG9YYVZ8RDM9Q79Y0';

test('fleet rejection dispatches only assigned new messages once per ten minutes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redo-hook-'));
  try {
    const transcript = path.join(dir, 'transcript');
    const calls = path.join(dir, 'calls');
    const fleet = path.join(dir, 'fleet');
    const redo = path.join(dir, 'redo.js');
    fs.writeFileSync(fleet, '#!/bin/sh\nprintf "warning\\n{\\"task\\":{\\"assignee\\":\\"%s\\"}}\\n" "$ASSIGNEE"\n', { mode: 0o755 });
    fs.writeFileSync(redo, "require('fs').appendFileSync(process.env.CALLS, JSON.stringify(process.argv.slice(2))+'\\n'); console.log(JSON.stringify({pid:123}));\n");
    fs.writeFileSync(transcript, '');
    const env = { ...process.env, AUTOPILOT_STATE_DIR: dir, AUTOPILOT_FLEET_ADDRESS: 'team/host/seat', FLEET_BIN: fleet, REDO_DISPATCH: redo, CALLS: calls, ASSIGNEE: 'team/host/seat' };
    const append = (text, source = 'fleet', type = 'user') => fs.appendFileSync(transcript, JSON.stringify({ type, message: { content: `<channel source="${source}">${text}</channel>` } }) + '\n');
    const run = (extra = {}) => { const r = spawnSync(process.execPath, [hook], { input: JSON.stringify({ transcript_path: transcript, cwd: dir, ...extra }), env, encoding: 'utf8' }); assert.equal(r.status, 0); assert.equal(r.stdout, ''); };
    const count = () => fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').length : 0;
    append(`result_rejected ${task}`, 'other'); run(); assert.equal(count(), 0);
    append(`result_rejected ${task}`, 'fleet', 'assistant'); run(); assert.equal(count(), 0);
    append(`result_rejected ${task}`); run({ agent_id: 'child' }); assert.equal(count(), 0);
    run(); assert.equal(count(), 1);
    const args = JSON.parse(fs.readFileSync(calls, 'utf8').trim()); assert.ok(args.includes(task)); assert.ok(args.includes('--detach')); assert.equal(args[args.indexOf('--repo-root') + 1], dir);
    const audit = path.join(dir, 'redo-on-reject-audit.jsonl');
    const rows = fs.readFileSync(audit, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(rows.length, 1); assert.equal(rows[0].task, task); assert.equal(rows[0].pid, 123);
    append(`退回 ${task}`); run(); assert.equal(count(), 1);
    const stamp = path.join(dir, `redo-on-reject-${task}.stamp`);
    const old = new Date(Date.now() - 601000); fs.utimesSync(stamp, old, old);
    append(`result_rejected ${task}`); run(); assert.equal(count(), 2);

  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
