'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const hook = path.join(__dirname, 'redo-on-reject.js');
const task = '01M9QYW4XSG9YYVZ8RDM9Q79Y0';

test('fleet rejection dispatches only assigned new messages once per ten minutes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redo-hook-'));
  try {
    const transcript = path.join(dir, 'transcript');
    const calls = path.join(dir, 'calls');
    const fleet = path.join(dir, 'fleet');
    const redo = path.join(dir, 'redo.js');
    fs.writeFileSync(fleet, '#!/bin/sh\nprintf "warning\\n{\\"task\\":{\\"assignee\\":\\"%s\\" ,\\"state\\":\\"running\\"}}\\n" "$ASSIGNEE"\n', { mode: 0o755 });
    fs.writeFileSync(redo, "require('fs').appendFileSync(process.env.CALLS, JSON.stringify(process.argv.slice(2))+'\\n'); console.log(JSON.stringify({pid:123}));\n");
    fs.writeFileSync(transcript, '');
    const env = { ...process.env, AUTOPILOT_STATE_DIR: dir, AUTOPILOT_FLEET_ADDRESS: 'team/host/seat', FLEET_BIN: fleet, REDO_DISPATCH: redo, CALLS: calls, ASSIGNEE: 'team/host/seat' };
    const append = (text, source = 'fleet', type = 'user') => fs.appendFileSync(transcript, JSON.stringify({ type, message: { content: `<channel source="${source}">${text}</channel>` } }) + '\n');
    const run = (extra = {}) => { const r = spawnSync(process.execPath, [hook], { input: JSON.stringify({ transcript_path: transcript, cwd: dir, ...extra }), env, encoding: 'utf8' }); assert.equal(r.status, 0); assert.equal(r.stdout, ''); };
    const count = () => fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').length : 0;
    append(`ordinary update ${task}`); run(); assert.equal(count(), 0);
    env.AUTOPILOT_FLEET_ADDRESS = 'team/host/other'; run();
    env.AUTOPILOT_FLEET_ADDRESS = 'team/host/seat';
    env.ASSIGNEE = 'team/host/other';
    append(`result_rejected ${task}`); run(); assert.equal(count(), 0);
    env.AUTOPILOT_FLEET_ADDRESS = 'team/host/other';
    run(); assert.equal(count(), 1);
    env.AUTOPILOT_FLEET_ADDRESS = 'team/host/seat';
    env.ASSIGNEE = 'team/host/seat';
    fs.unlinkSync(calls);
    fs.unlinkSync(path.join(dir, 'redo-on-reject-audit.jsonl'));
    append(`result_rejected ${task}`, 'other'); run(); assert.equal(count(), 0);
    append(`result_rejected ${task}`, 'fleet', 'assistant'); run(); assert.equal(count(), 0);
    append(`result_rejected ${task}`); run({ agent_id: 'child' }); assert.equal(count(), 0);
    run(); assert.equal(count(), 1);
    const args = JSON.parse(fs.readFileSync(calls, 'utf8').trim()); assert.ok(args.includes(task)); assert.ok(args.includes('--detach')); assert.equal(args[args.indexOf('--repo-root') + 1], dir);
    const audit = path.join(dir, 'redo-on-reject-audit.jsonl');
    const rows = fs.readFileSync(audit, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(rows.length, 1); assert.equal(rows[0].task, task); assert.equal(rows[0].pid, 123);
    append(`退回 ${task}`); run(); assert.equal(count(), 1);
    const seatHash = crypto.createHash('sha256').update('seat').digest('hex').slice(0, 12);
    const stamp = path.join(dir, `redo-on-reject-${seatHash}-${task}.stamp`);
    const old = new Date(Date.now() - 601000); fs.utimesSync(stamp, old, old);
    run(); assert.equal(count(), 1);
    append(`result_rejected ${task}`); run(); assert.equal(count(), 2);

  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('failed task lookup does not block a later assigned task', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redo-hook-'));
  try {
    const missing = '01M9QYW4XSG9YYVZ8RDM9Q79Y1';
    const transcript = path.join(dir, 'transcript');
    const calls = path.join(dir, 'calls');
    const fleet = path.join(dir, 'fleet');
    const redo = path.join(dir, 'redo.js');
    fs.writeFileSync(fleet, `#!/bin/sh\n[ "$3" = "${missing}" ] && exit 1\nprintf '{"task":{"assignee":"seat","state":"running"}}\\n'\n`, { mode: 0o755 });
    fs.writeFileSync(redo, "require('fs').appendFileSync(process.env.CALLS, 'dispatch\\n'); console.log(JSON.stringify({pid:123}));\n");
    fs.writeFileSync(transcript, '');
    const row = JSON.stringify({ type: 'user', message: { content: `<channel source="fleet">result_rejected ${missing} ${task}</channel>` } }) + '\n';
    const env = { ...process.env, AUTOPILOT_STATE_DIR: dir, AUTOPILOT_FLEET_ADDRESS: 'seat', FLEET_BIN: fleet, REDO_DISPATCH: redo, CALLS: calls };
    spawnSync(process.execPath, [hook], { input: JSON.stringify({ transcript_path: transcript, cwd: dir }), env, encoding: 'utf8' });
    fs.appendFileSync(transcript, row);
    for (let i = 0; i < 3; i++) {
      const result = spawnSync(process.execPath, [hook], { input: JSON.stringify({ transcript_path: transcript, cwd: dir }), env, encoding: 'utf8' });
      assert.equal(result.status, 0);
    }
    assert.equal(fs.readFileSync(calls, 'utf8'), 'dispatch\n');
    const hash = crypto.createHash('sha256').update(transcript).digest('hex');
    const seatHash = crypto.createHash('sha256').update('seat').digest('hex').slice(0, 12);
    assert.equal(Number(fs.readFileSync(path.join(dir, `redo-on-reject-${hash}-${seatHash}.offset`), 'utf8')), fs.statSync(transcript).size);
    const audit = fs.readFileSync(path.join(dir, 'redo-on-reject-audit.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(audit[0].reason, 'fleet-task-show-failed');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('FLEET_SEAT alone identifies the assigned seat', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redo-seat-'));
  try {
    const transcript = path.join(dir, 'transcript');
    const calls = path.join(dir, 'calls');
    const fleet = path.join(dir, 'fleet');
    const redo = path.join(dir, 'redo.js');
    fs.writeFileSync(fleet, '#!/bin/sh\nprintf \'{"task":{"assignee":"team/host/seat","state":"running"}}\\n\'\n', { mode: 0o755 });
    fs.writeFileSync(redo, "require('fs').appendFileSync(process.env.CALLS, 'dispatch\\n'); console.log(JSON.stringify({pid:123}));\n");
    fs.writeFileSync(transcript, '');
    const row = JSON.stringify({ type: 'user', message: { content: `<channel source="fleet">result_rejected ${task}</channel>` } }) + '\n';
    const env = { ...process.env, AUTOPILOT_STATE_DIR: dir, FLEET_SEAT: 'team/host/seat', FLEET_BIN: fleet, REDO_DISPATCH: redo, CALLS: calls };
    delete env.AUTOPILOT_FLEET_ADDRESS; delete env.FLEET_ADDRESS; delete env.FLEET_MEMBER;
    spawnSync(process.execPath, [hook], { input: JSON.stringify({ transcript_path: transcript, cwd: dir }), env, encoding: 'utf8' });
    fs.appendFileSync(transcript, row);
    const result = spawnSync(process.execPath, [hook], { input: JSON.stringify({ transcript_path: transcript, cwd: dir }), env, encoding: 'utf8' });
    assert.equal(result.status, 0);
    assert.equal(fs.readFileSync(calls, 'utf8'), 'dispatch\n');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('queued fleet attachment dispatches once and ignores queue removal', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redo-attachment-'));
  try {
    const transcript = path.join(dir, 'transcript');
    const calls = path.join(dir, 'calls');
    const fleet = path.join(dir, 'fleet');
    const redo = path.join(dir, 'redo.js');
    fs.writeFileSync(fleet, '#!/bin/sh\nprintf \'{"task":{"assignee":"seat","state":"running"}}\\n\'\n', { mode: 0o755 });
    fs.writeFileSync(redo, "require('fs').appendFileSync(process.env.CALLS, 'dispatch\\n'); console.log(JSON.stringify({pid:123}));\n");
    const prompt = `<channel source="fleet">result_rejected ${task}</channel>`;
    fs.writeFileSync(transcript, '');
    const row = [JSON.stringify({ type: 'attachment', attachment: { type: 'queued_command', prompt } }), JSON.stringify({ type: 'queue-operation', operation: 'remove', content: prompt })].join('\n') + '\n';
    const env = { ...process.env, AUTOPILOT_STATE_DIR: dir, AUTOPILOT_FLEET_ADDRESS: 'seat', FLEET_BIN: fleet, REDO_DISPATCH: redo, CALLS: calls };
    spawnSync(process.execPath, [hook], { input: JSON.stringify({ transcript_path: transcript, cwd: dir }), env, encoding: 'utf8' });
    fs.appendFileSync(transcript, row);
    const result = spawnSync(process.execPath, [hook], { input: JSON.stringify({ transcript_path: transcript, cwd: dir }), env, encoding: 'utf8' });
    assert.equal(result.status, 0);
    assert.equal(fs.readFileSync(calls, 'utf8'), 'dispatch\n');
    const hash = crypto.createHash('sha256').update(transcript).digest('hex');
    const seatHash = crypto.createHash('sha256').update('seat').digest('hex').slice(0, 12);
    assert.equal(Number(fs.readFileSync(path.join(dir, `redo-on-reject-${hash}-${seatHash}.offset`), 'utf8')), fs.statSync(transcript).size);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});


test('first stop records the transcript end and dispatches only a later reopen', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redo-first-'));
  try {
    const transcript = path.join(dir, 'transcript');
    const calls = path.join(dir, 'calls');
    const fleet = path.join(dir, 'fleet');
    const redo = path.join(dir, 'redo.js');
    const row = JSON.stringify({ type: 'user', message: { content: `<channel source="fleet">reopen ${task}</channel>` } }) + '\n';
    fs.writeFileSync(transcript, row);
    fs.writeFileSync(fleet, '#!/bin/sh\nprintf \'{"task":{"assignee":"seat","state":"running"}}\\n\'\n', { mode: 0o755 });
    fs.writeFileSync(redo, "require('fs').appendFileSync(process.env.CALLS, 'dispatch\\n');\n");
    const env = { ...process.env, AUTOPILOT_STATE_DIR: dir, AUTOPILOT_FLEET_ADDRESS: 'seat', FLEET_BIN: fleet, REDO_DISPATCH: redo, CALLS: calls };
    const run = () => assert.equal(spawnSync(process.execPath, [hook], { input: JSON.stringify({ transcript_path: transcript, cwd: dir }), env, encoding: 'utf8' }).status, 0);
    run();
    const hash = crypto.createHash('sha256').update(transcript).digest('hex');
    const seatHash = crypto.createHash('sha256').update('seat').digest('hex').slice(0, 12);
    assert.equal(Number(fs.readFileSync(path.join(dir, `redo-on-reject-${hash}-${seatHash}.offset`), 'utf8')), fs.statSync(transcript).size);
    assert.equal(fs.existsSync(calls), false);
    fs.appendFileSync(transcript, row); run();
    assert.equal(fs.readFileSync(calls, 'utf8'), 'dispatch\n');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('done task is skipped and audited', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redo-done-'));
  try {
    const transcript = path.join(dir, 'transcript');
    const calls = path.join(dir, 'calls');
    const fleet = path.join(dir, 'fleet');
    const redo = path.join(dir, 'redo.js');
    fs.writeFileSync(transcript, '');
    fs.writeFileSync(fleet, '#!/bin/sh\nprintf \'{"task":{"assignee":"seat","state":"done"}}\\n\'\n', { mode: 0o755 });
    fs.writeFileSync(redo, "require('fs').writeFileSync(process.env.CALLS, 'dispatch');\n");
    const env = { ...process.env, AUTOPILOT_STATE_DIR: dir, AUTOPILOT_FLEET_ADDRESS: 'seat', FLEET_BIN: fleet, REDO_DISPATCH: redo, CALLS: calls };
    const run = () => assert.equal(spawnSync(process.execPath, [hook], { input: JSON.stringify({ transcript_path: transcript, cwd: dir }), env, encoding: 'utf8' }).status, 0);
    run();
    fs.appendFileSync(transcript, JSON.stringify({ type: 'user', message: { content: `<channel source="fleet">reopen ${task}</channel>` } }) + '\n');
    run();
    assert.equal(fs.existsSync(calls), false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'redo-on-reject-audit.jsonl'), 'utf8')).reason, 'not-open:done');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('first stop dispatches a recent rejection', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redo-recent-'));
  try {
    const transcript = path.join(dir, 'transcript');
    const calls = path.join(dir, 'calls');
    const fleet = path.join(dir, 'fleet');
    const redo = path.join(dir, 'redo.js');
    fs.writeFileSync(transcript, JSON.stringify({ timestamp: new Date().toISOString(), type: 'user', message: { content: `<channel source="fleet">result_rejected ${task}</channel>` } }) + '\n');
    fs.writeFileSync(fleet, '#!/bin/sh\nprintf \'{"task":{"assignee":"seat","state":"running"}}\\n\'\n', { mode: 0o755 });
    fs.writeFileSync(redo, "require('fs').writeFileSync(process.env.CALLS, 'dispatch');\n");
    const env = { ...process.env, AUTOPILOT_STATE_DIR: dir, AUTOPILOT_FLEET_ADDRESS: 'seat', FLEET_BIN: fleet, REDO_DISPATCH: redo, CALLS: calls };
    const result = spawnSync(process.execPath, [hook], { input: JSON.stringify({ transcript_path: transcript, cwd: dir }), env, encoding: 'utf8' });
    assert.equal(result.status, 0);
    assert.equal(fs.readFileSync(calls, 'utf8'), 'dispatch');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('first stop ignores a rejection from two hours ago', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redo-old-'));
  try {
    const transcript = path.join(dir, 'transcript');
    const calls = path.join(dir, 'calls');
    const fleet = path.join(dir, 'fleet');
    const redo = path.join(dir, 'redo.js');
    fs.writeFileSync(transcript, JSON.stringify({ timestamp: new Date(Date.now() - 7200000).toISOString(), type: 'user', message: { content: `<channel source="fleet">result_rejected ${task}</channel>` } }) + '\n');
    fs.writeFileSync(fleet, '#!/bin/sh\nprintf \'{"task":{"assignee":"seat","state":"running"}}\\n\'\n', { mode: 0o755 });
    fs.writeFileSync(redo, "require('fs').writeFileSync(process.env.CALLS, 'dispatch');\n");
    const env = { ...process.env, AUTOPILOT_STATE_DIR: dir, AUTOPILOT_FLEET_ADDRESS: 'seat', FLEET_BIN: fleet, REDO_DISPATCH: redo, CALLS: calls };
    delete env.REDO_ON_REJECT_FIRST_WINDOW_S;
    const result = spawnSync(process.execPath, [hook], { input: JSON.stringify({ transcript_path: transcript, cwd: dir }), env, encoding: 'utf8' });
    assert.equal(result.status, 0);
    assert.equal(fs.existsSync(calls), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
