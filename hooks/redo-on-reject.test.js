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
    const append = text => fs.appendFileSync(transcript, JSON.stringify({ type: 'user', message: { content: `<channel source="fleet">${text}</channel>` } }) + '\n');
    const run = () => { const r = spawnSync(process.execPath, [hook], { input: JSON.stringify({ transcript_path: transcript, cwd: dir }), env, encoding: 'utf8' }); assert.equal(r.status, 0); assert.equal(r.stdout, ''); };
    const count = () => fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').length : 0;
    append(`normal ${task}`); run(); assert.equal(count(), 0);
    env.ASSIGNEE = 'team/host/other'; append(`reopened ${task}`); run(); assert.equal(count(), 0);
    env.ASSIGNEE = 'team/host/seat'; run(); assert.equal(count(), 0);
    append(`result_rejected ${task}`); run(); assert.equal(count(), 1);
    const args = JSON.parse(fs.readFileSync(calls, 'utf8').trim()); assert.ok(args.includes(task)); assert.ok(args.includes('--detach')); assert.equal(args[args.indexOf('--repo-root') + 1], dir);
    append(`退回 ${task}`); run(); assert.equal(count(), 1);
    run(); assert.equal(count(), 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
