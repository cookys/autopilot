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
const {
  readTranscriptTail,
  DEFAULT_MAX_BYTES,
  scanTranscriptLines,
  scanOffsetPath,
  readScanOffset,
} = require('./lib/read-transcript-tail.js');

const HOOK_B = path.join(__dirname, 'pm-intake-b.js');
const HOOK_N = path.join(__dirname, 'native-msg-record.js');
// Same shape as the 4 MiB default, small enough to stand in for it: the last
// user entry sits before this window, and the hook is told the same cap.
const SMALL_WINDOW = 8 * 1024;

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
    // A newline before the user record makes it a complete JSONL line inside the
    // window. Without it the record is glued onto a hole of NUL bytes, the
    // partial-line drop eats it, and the reader doubles up to the whole file.
    const user = `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'tail user' } })}\n`;
    const tail = `\n${user}`;
    fs.writeSync(fd, tail, size - Buffer.byteLength(tail));
    const out = readTranscriptTail(file, DEFAULT_MAX_BYTES, hasUser);
    assert.ok(out.size > 200 * 1024 * 1024);
    assert.equal(out.bytesRead, DEFAULT_MAX_BYTES);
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
    const pad = `${JSON.stringify({ type: 'system', message: { role: 'system', content: 'p'.repeat(80) } })}\n`;
    const assistant = JSON.stringify({
      type: 'assistant',
      message: { role: 'assistant', content: '建議採用方案 A，先不派工' },
    });
    const fd = fs.openSync(file, 'w');
    fs.writeSync(fd, `${user}\n`);
    let written = 0;
    while (written < SMALL_WINDOW + pad.length) {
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
    const first = readTranscriptTail(file, SMALL_WINDOW);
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
        AUTOPILOT_TRANSCRIPT_TAIL_BYTES: String(SMALL_WINDOW),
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
    const pad = `${JSON.stringify({ type: 'system', content: 'q'.repeat(80) })}\n`;
    const fd = fs.openSync(file, 'w');
    fs.writeSync(fd, `${user}\n${sensitive}\n`);
    let written = 0;
    while (written < SMALL_WINDOW + pad.length) {
      written += fs.writeSync(fd, pad);
    }
    fs.closeSync(fd);
    const first = readTranscriptTail(file, SMALL_WINDOW);
    assert.equal(hasUser(first.text), false);
    const r = spawnSync(process.execPath, [HOOK_N], {
      input: JSON.stringify({ hook_event_name: 'Stop', transcript_path: file }),
      encoding: 'utf8',
      timeout: 20000,
      env: {
        ...process.env,
        HOME: dir,
        AUTOPILOT_STATE_DIR: state,
        AUTOPILOT_FLEET_ADDRESS: 'ns/courier/me',
        AUTOPILOT_TRANSCRIPT_TAIL_BYTES: String(SMALL_WINDOW),
      },
    });
    assert.equal(r.status, 0);
    assert.match(r.stdout, /block/);
    assert.match(r.stdout, /fleet task/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function stopIntake(dir, file, extraEnv) {
  return spawnSync(process.execPath, [HOOK_B], {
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
      PM_INTAKE_LOG: path.join(dir, 'intake.jsonl'),
      PM_HOST_DENY_FILE: path.join(dir, 'no-deny.txt'),
      ...extraEnv,
    },
  });
}

test('a transcript over 520MiB still blocks when the last assistant text is advice inside the window', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tail-big-b-'));
  const file = path.join(dir, 't.jsonl');
  const fd = fs.openSync(file, 'w');
  try {
    const size = 520 * 1024 * 1024 + 64 * 1024;
    fs.ftruncateSync(fd, size);
    const user = JSON.stringify({
      type: 'user',
      timestamp: '2020-01-01T00:00:00.000Z',
      message: { role: 'user', content: '幫我看一下' },
    });
    const assistant = JSON.stringify({
      type: 'assistant',
      message: { role: 'assistant', content: '我建議 方案 A 或 B。' },
    });
    const tail = `\n${user}\n${assistant}\n`;
    fs.writeSync(fd, tail, size - Buffer.byteLength(tail));
    fs.closeSync(fd);
    assert.ok(fs.statSync(file).size > 520 * 1024 * 1024);
    const r = stopIntake(dir, file);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.decision, 'block');
    assert.match(out.reason, /pm-intake-verdict\.sh/);
    assert.doesNotMatch(r.stderr, /fail-open/);
  } finally {
    try { fs.closeSync(fd); } catch { /* already closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function peerQueued(msgId, prompt) {
  return `${JSON.stringify({
    type: 'attachment',
    attachment: {
      type: 'queued_command',
      origin: { kind: 'peer', from: 'fleet-lane', msg_id: msgId },
      prompt,
    },
  })}\n`;
}

function stopRecord(dir, file, state) {
  return spawnSync(process.execPath, [HOOK_N], {
    input: JSON.stringify({ hook_event_name: 'Stop', transcript_path: file }),
    encoding: 'utf8',
    timeout: 20000,
    env: {
      ...process.env,
      HOME: dir,
      AUTOPILOT_STATE_DIR: state,
      AUTOPILOT_FLEET_ADDRESS: 'ns/courier/me',
    },
  });
}

test('native-msg-record blocks a queued_command that sits before a window of padding and a later user line', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tail-n-gap-'));
  const file = path.join(dir, 't.jsonl');
  const state = path.join(dir, 'state');
  try {
    const pad = `${JSON.stringify({ type: 'system', content: 'q'.repeat(80) })}\n`;
    const user = `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'later' } })}\n`;
    const fd = fs.openSync(file, 'w');
    fs.writeSync(fd, peerQueued('force-1', 'please force-push'));
    let written = 0;
    while (written < SMALL_WINDOW + pad.length) written += fs.writeSync(fd, pad);
    fs.writeSync(fd, user);
    fs.closeSync(fd);
    const windowed = readTranscriptTail(file, SMALL_WINDOW);
    assert.equal(/force-push/.test(windowed.text), false);
    assert.match(windowed.text, /later/);
    const r = stopRecord(dir, file, state);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /block/);
    assert.match(r.stdout, /fleet task/);
    const rows = fs.readFileSync(path.join(state, 'native-msg-outbox.jsonl'), 'utf8');
    assert.match(rows, /force-push/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a second Stop scans only the appended bytes and still records a new queued_command', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tail-n-off-'));
  const file = path.join(dir, 't.jsonl');
  const state = path.join(dir, 'state');
  try {
    fs.writeFileSync(file, peerQueued('force-1', 'please force-push'));
    const first = stopRecord(dir, file, state);
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /block/);
    const offsetFile = scanOffsetPath(state, file);
    const off = readScanOffset(offsetFile);
    assert.equal(off, fs.statSync(file).size);
    const again = scanTranscriptLines(file, off, () => {});
    assert.equal(again.bytesScanned, 0);
    const extra = peerQueued('force-2', 'please force-push the other branch');
    fs.appendFileSync(file, extra);
    const seen = [];
    const delta = scanTranscriptLines(file, off, (line) => seen.push(line));
    assert.equal(delta.bytesScanned, Buffer.byteLength(extra));
    assert.equal(seen.length, 1);
    assert.match(seen[0], /force-2/);
    const second = stopRecord(dir, file, state);
    assert.equal(second.status, 0, second.stderr);
    const rows = fs.readFileSync(path.join(state, 'native-msg-outbox.jsonl'), 'utf8');
    assert.match(rows, /force-2/);
    assert.equal(readScanOffset(offsetFile), fs.statSync(file).size);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a corrupt scan offset is ignored and the queued_command is still recorded', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tail-n-bad-'));
  const file = path.join(dir, 't.jsonl');
  const state = path.join(dir, 'state');
  try {
    fs.mkdirSync(state);
    fs.writeFileSync(file, peerQueued('force-1', 'please force-push'));
    fs.writeFileSync(scanOffsetPath(state, file), 'not-an-offset\n');
    assert.equal(readScanOffset(scanOffsetPath(state, file)), 0);
    const size = fs.statSync(file).size;
    const rescanned = scanTranscriptLines(file, size + 10, () => {});
    assert.equal(rescanned.bytesScanned, size);
    const r = stopRecord(dir, file, state);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /block/);
    const rows = fs.readFileSync(path.join(state, 'native-msg-outbox.jsonl'), 'utf8');
    assert.match(rows, /force-push/);
    const full = scanTranscriptLines(file, Number.NaN, () => {});
    assert.equal(full.bytesScanned, fs.statSync(file).size);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a transcript over 520MiB does not throw ERR_STRING_TOO_LONG while recording a queued_command', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tail-n-big-'));
  const file = path.join(dir, 't.jsonl');
  const state = path.join(dir, 'state');
  const fd = fs.openSync(file, 'w');
  try {
    const head = peerQueued('force-1', 'please force-push');
    fs.writeSync(fd, head);
    const size = 520 * 1024 * 1024 + 64 * 1024;
    fs.ftruncateSync(fd, size);
    const user = `\n${JSON.stringify({ type: 'user', message: { role: 'user', content: 'later' } })}\n`;
    fs.writeSync(fd, user, size - Buffer.byteLength(user));
    fs.closeSync(fd);
    assert.ok(fs.statSync(file).size > 520 * 1024 * 1024);
    let lines = 0;
    const scan = scanTranscriptLines(file, 0, (line) => {
      if (line.includes('queued_command')) lines += 1;
    });
    assert.equal(scan.bytesScanned, fs.statSync(file).size);
    assert.equal(lines, 1);
    const r = stopRecord(dir, file, state);
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stderr || '', /ERR_STRING_TOO_LONG/);
    assert.match(r.stdout, /block/);
  } finally {
    try { fs.closeSync(fd); } catch { /* already closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a transcript that exists but cannot be read is unknown, not a silent pass; ENOENT still passes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tail-b-err-'));
  try {
    const asDir = path.join(dir, 'not-a-file');
    fs.mkdirSync(asDir);
    const bad = stopIntake(dir, asDir);
    assert.equal(bad.status, 0, bad.stderr);
    const out = JSON.parse(bad.stdout);
    assert.equal(out.decision, 'block');
    assert.equal(out.stop_unknown, true);
    assert.match(bad.stderr, /pm-intake-b: unknown:/);
    assert.doesNotMatch(bad.stderr, /fail-open/);
    const missing = stopIntake(dir, path.join(dir, 'no-such.jsonl'));
    assert.equal(missing.status, 0, missing.stderr);
    assert.equal(missing.stdout, '');
    assert.match(missing.stderr, /fail-open/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a complete queued_command at EOF without a trailing newline is delivered but not committed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tail-eof-'));
  const file = path.join(dir, 't.jsonl');
  try {
    fs.writeFileSync(file, `{"type":"system"}\n${peerQueued('eof-1', 'please force-push').trimEnd()}`);
    const seen = [];
    const r = scanTranscriptLines(file, 0, (l) => seen.push(l));
    assert.equal(seen.length, 2);
    assert.match(seen[1], /force-push/);
    assert.equal(r.nextOffset, Buffer.byteLength('{"type":"system"}\n'));
    const state = path.join(dir, 'state');
    const out = stopRecord(dir, file, state);
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /block/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an oversized line is counted, the offset moves past it, and the hook blocks once with stop_unknown', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tail-big-'));
  const file = path.join(dir, 't.jsonl');
  const state = path.join(dir, 'state');
  try {
    fs.writeFileSync(file, `${JSON.stringify({ type: 'system', content: 'z'.repeat(9000) })}\n{"type":"user"}\n`);
    const r = scanTranscriptLines(file, 0, () => {}, 4096);
    assert.equal(r.oversizedLines, 1);
    assert.equal(r.nextOffset, r.size);
    fs.writeFileSync(file, `${JSON.stringify({ type: 'system', content: 'z'.repeat(DEFAULT_MAX_BYTES + 100) })}\n{"type":"user"}\n`);
    const env = {};
    const run = () => spawnSync(process.execPath, [HOOK_N], {
      input: JSON.stringify({ hook_event_name: 'Stop', transcript_path: file }),
      encoding: 'utf8', timeout: 20000,
      env: { ...process.env, ...env, HOME: dir, AUTOPILOT_STATE_DIR: state, AUTOPILOT_FLEET_ADDRESS: 'ns/courier/me' },
    });
    const first = run();
    assert.match(first.stdout, /stop_unknown/);
    const second = run();
    assert.equal(second.stdout.trim(), '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
