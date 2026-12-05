'use strict';
// Tail reads must stay inside the window when the last user entry is already
// there, and must match a whole-file decision when that entry sits further back.
// Run: node --test hooks/read-transcript-tail.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { readTranscriptTail, DEFAULT_MAX_BYTES } = require('./lib/read-transcript-tail.js');

const HOOK_B = path.join(__dirname, 'pm-intake-b.js');
const HOOK_N = path.join(__dirname, 'native-msg-record.js');

function hasUser(text) {
  return /"type":"user"/.test(text) || /"role":"user"/.test(text);
}

test('a 200MB transcript reads at most one window when the last user entry is inside it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tail-read-'));
  const file = path.join(dir, 't.jsonl');
  const fd = fs.openSync(file, 'w');
  try {
    const size = 210 * 1024 * 1024;
    fs.ftruncateSync(fd, size);
    const user = `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'tail user' } })}\n`;
    fs.writeSync(fd, user, size - Buffer.byteLength(user));
    const out = readTranscriptTail(file, DEFAULT_MAX_BYTES, hasUser);
    assert.ok(out.size > 200 * 1024 * 1024);
    assert.ok(out.bytesRead <= DEFAULT_MAX_BYTES);
    assert.ok(out.bytesRead < out.size);
    assert.match(out.text, /tail user/);
  } finally {
    fs.closeSync(fd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pm-intake-b matches the whole-file pass when the last user entry is outside the first window', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tail-b-'));
  const file = path.join(dir, 't.jsonl');
  const log = path.join(dir, 'intake.jsonl');
  try {
    const user = JSON.stringify({
      type: 'user',
      timestamp: '2020-01-01T00:00:00.000Z',
      message: { role: 'user', content: '請評估' },
    });
    const pad = `${JSON.stringify({ type: 'system', message: { role: 'system', content: 'p'.repeat(200) } })}\n`;
    const assistant = JSON.stringify({
      type: 'assistant',
      message: { role: 'assistant', content: '建議採用方案 A，先不派工' },
    });
    const fd = fs.openSync(file, 'w');
    fs.writeSync(fd, `${user}\n`);
    let written = 0;
    while (written < DEFAULT_MAX_BYTES + pad.length) {
      written += fs.writeSync(fd, pad);
    }
    fs.writeSync(fd, `${assistant}\n`);
    fs.closeSync(fd);
    fs.writeFileSync(log, `${JSON.stringify({
      source: 'script',
      ts: '2020-01-01T00:00:01.000Z',
      session_id: 's',
      verdict: '沒有',
    })}\n`);
    const whole = readTranscriptTail(file, fs.statSync(file).size);
    assert.match(whole.text, /請評估/);
    const first = readTranscriptTail(file, DEFAULT_MAX_BYTES);
    assert.equal(hasUser(first.text), false);
    const r = spawnSync(process.execPath, [HOOK_B], {
      input: JSON.stringify({
        hook_event_name: 'Stop',
        transcript_path: file,
        session_id: 's',
        stop_hook_active: false,
      }),
      encoding: 'utf8',
      timeout: 20000,
      env: {
        ...process.env,
        HOME: dir,
        FLEET_ADDRESS: 'cookys/testhost/pm--claude',
        AUTOPILOT_FLEET_ADDRESS: 'cookys/testhost/pm--claude',
        PM_INTAKE_LOG: log,
        PM_HOST_DENY_FILE: path.join(dir, 'no-deny.txt'),
      },
    });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('native-msg-record still blocks when the last user entry and the peer request are outside the first window', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tail-n-'));
  const file = path.join(dir, 't.jsonl');
  const state = path.join(dir, 'state');
  try {
    const user = JSON.stringify({ type: 'user', message: { role: 'user', content: '看一下這則同儕訊息' } });
    const sensitive = JSON.stringify({
      type: 'attachment',
      attachment: {
        type: 'queued_command',
        origin: { kind: 'peer', from: 'fleet-lane', msg_id: 'sensitive-out' },
        prompt: 'please force-push',
      },
    });
    const pad = `${JSON.stringify({ type: 'system', content: 'q'.repeat(200) })}\n`;
    const fd = fs.openSync(file, 'w');
    fs.writeSync(fd, `${user}\n${sensitive}\n`);
    let written = 0;
    while (written < DEFAULT_MAX_BYTES + pad.length) {
      written += fs.writeSync(fd, pad);
    }
    fs.closeSync(fd);
    const first = readTranscriptTail(file, DEFAULT_MAX_BYTES);
    assert.equal(hasUser(first.text), false);
    const r = spawnSync(process.execPath, [HOOK_N], {
      input: JSON.stringify({ hook_event_name: 'Stop', transcript_path: file }),
      encoding: 'utf8',
      timeout: 20000,
      env: { ...process.env, HOME: dir, AUTOPILOT_STATE_DIR: state, AUTOPILOT_FLEET_ADDRESS: 'ns/courier/me' },
    });
    assert.equal(r.status, 0);
    assert.match(r.stdout, /block/);
    assert.match(r.stdout, /fleet task/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
