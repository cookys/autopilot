'use strict';
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { write } = require('../scripts/handoff-write.js');
const { run: seatClose } = require('../scripts/seat-close-handoff.js');
const store = require('../scripts/lib/handoff-store.js');
const pmProfile = require('../scripts/lib/handoff-profiles/pm.js');
const workerProfile = require('../scripts/lib/handoff-profiles/worker.js');

const T1 = '01M8Q7AVS0DF2PRNWNXBK7J5H8';
const T2 = '01M8Q7AVS0DF2PRNWNXBK7J5H9';

function makeFakeFleet(dir, scriptBody) {
  const bin = path.join(dir, 'fleet');
  fs.writeFileSync(bin, `#!/usr/bin/env node\n'use strict';\n${scriptBody}\n`, { mode: 0o755 });
  return bin;
}

describe('handoff P4: seat_lease_id, work_cursor, seat-close-handoff', () => {
  let tmp;
  let handoffRoot;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-p4-'));
    handoffRoot = path.join(tmp, 'handoff');
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('seat_lease_id defaults to null and can be passed via seat_lease_id', () => {
    const fleet = makeFakeFleet(tmp, `
      const args = process.argv.slice(2);
      if (args.includes('--check')) { console.log(JSON.stringify({ last_operator: 'check status' })); process.exit(0); }
      console.log('IN_FLIGHT (1)\\n' + '${T1} running test');
    `);
    const env = { ...process.env, AUTOPILOT_HANDOFF_ROOT: handoffRoot, FLEET_BIN: fleet };

    const r1 = write({ seat: 'pm-test', role: 'pm', trigger: 'manual', env, cwd: tmp });
    assert.equal(r1.exit, 0);
    assert.equal(r1.result.seat_lease_id, null);
    const dir = store.seatDir('pm-test', env);
    const text1 = fs.readFileSync(path.join(dir, r1.result.file), 'utf8');
    assert.match(text1, /^seat_lease_id: null$/m);

    const r2 = write({ seat: 'pm-test', role: 'pm', trigger: 'manual', seat_lease_id: 'lease-abc-123', env, cwd: tmp });
    assert.equal(r2.exit, 0);
    assert.equal(r2.result.seat_lease_id, 'lease-abc-123');
    const text2 = fs.readFileSync(path.join(dir, r2.result.file), 'utf8');
    assert.match(text2, /^seat_lease_id: lease-abc-123$/m);

    const rows = store.readIndex(dir);
    assert.equal(rows[0].seat_lease_id, null);
    assert.equal(rows[1].seat_lease_id, 'lease-abc-123');
  });

  it('work_cursor is stable for same in_flight regardless of order, and changes when set or state changes', () => {
    const c1 = pmProfile.computeWorkCursor([`${T1} running a`, `${T2} queued b`]);
    const c2 = pmProfile.computeWorkCursor([`${T2} queued b`, `${T1} running a`]);
    const c3 = pmProfile.computeWorkCursor([`${T1} done a`, `${T2} queued b`]);
    assert.equal(c1, c2);
    assert.notEqual(c1, c3);
    assert.match(c1, /^[0-9a-f]{16}:2$/);

    const w1 = workerProfile.computeWorkCursor([{ task_id: T1, state: 'running' }, { task_id: T2, state: 'queued' }]);
    const w2 = workerProfile.computeWorkCursor([{ task_id: T2, state: 'queued' }, { task_id: T1, state: 'running' }]);
    const w3 = workerProfile.computeWorkCursor([{ task_id: T1, state: 'running' }]);
    assert.equal(w1, w2);
    assert.notEqual(w1, w3);
    assert.match(w1, /^[0-9a-f]{16}:2$/);
    assert.match(w3, /^[0-9a-f]{16}:1$/);
  });

  it('seat-close-handoff returns close: ok when work_cursor is unchanged', () => {
    const fleet = makeFakeFleet(tmp, `
      const args = process.argv.slice(2);
      if (args.includes('--check')) { console.log(JSON.stringify({ last_operator: 'wrap up' })); process.exit(0); }
      console.log('IN_FLIGHT (1)\\n' + '${T1} running task');
    `);
    const env = { ...process.env, AUTOPILOT_HANDOFF_ROOT: handoffRoot, FLEET_BIN: fleet };
    const res = seatClose({ seat: 'pm-ok', role: 'pm', seat_lease_id: 'lease-1', env, cwd: tmp });
    assert.equal(res.exit, 0);
    assert.equal(res.output.close, 'ok');
    assert.equal(res.output.reason, 'ok');
    assert.ok(res.output.file);
    assert.match(res.output.work_cursor, /^[0-9a-f]{16}:1$/);
  });

  it('seat-close-handoff returns close: cancel when work_cursor changes after write', () => {
    const counterFile = path.join(tmp, 'calls.txt');
    const fleet = makeFakeFleet(tmp, `
      const fs = require('fs');
      const args = process.argv.slice(2);
      if (args.includes('--check')) { console.log(JSON.stringify({ last_operator: 'wrap up' })); process.exit(0); }
      const n = fs.existsSync(${JSON.stringify(counterFile)}) ? Number(fs.readFileSync(${JSON.stringify(counterFile)}, 'utf8')) : 0;
      fs.writeFileSync(${JSON.stringify(counterFile)}, String(n + 1));
      if (n === 0) console.log('IN_FLIGHT (1)\\n' + '${T1} running task');
      else console.log('IN_FLIGHT (2)\\n' + '${T1} running task\\n' + '${T2} queued new');
    `);
    const env = { ...process.env, AUTOPILOT_HANDOFF_ROOT: handoffRoot, FLEET_BIN: fleet };
    const res = seatClose({ seat: 'pm-cancel', role: 'pm', env, cwd: tmp });
    assert.equal(res.exit, 0);
    assert.equal(res.output.close, 'cancel');
    assert.equal(res.output.reason, 'work_cursor_changed');
    assert.match(res.output.work_cursor, /^[0-9a-f]{16}:2$/);
  });

  it('model note timeout (--note-wait-sec 1 with missing file) still writes mechanical section and returns close: ok', () => {
    const fleet = makeFakeFleet(tmp, `
      const args = process.argv.slice(2);
      if (args.includes('--check')) { console.log(JSON.stringify({ last_operator: 'ok' })); process.exit(0); }
      console.log('IN_FLIGHT (0)');
    `);
    const env = { ...process.env, AUTOPILOT_HANDOFF_ROOT: handoffRoot, FLEET_BIN: fleet };
    const missingNote = path.join(tmp, 'never-written.json');
    const res = seatClose({ seat: 'pm-timeout', role: 'pm', noteFile: missingNote, noteWaitSec: 1, env, cwd: tmp });
    assert.equal(res.exit, 0);
    assert.equal(res.output.close, 'ok');
    const text = fs.readFileSync(path.join(store.seatDir('pm-timeout', env), res.output.file), 'utf8');
    assert.match(text, /^model_note: missing$/m);
    assert.match(text, /## 機械段/);
  });

  it('model note arriving within timeout is included (model_note: present) and returns close: ok', () => {
    const fleet = makeFakeFleet(tmp, `
      const args = process.argv.slice(2);
      if (args.includes('--check')) { console.log(JSON.stringify({ last_operator: 'ok' })); process.exit(0); }
      console.log('IN_FLIGHT (1)\\n' + '${T1} running task');
    `);
    const env = { ...process.env, AUTOPILOT_HANDOFF_ROOT: handoffRoot, FLEET_BIN: fleet };
    const noteFile = path.join(tmp, 'note.json');
    fs.writeFileSync(noteFile, JSON.stringify({
      intent: 'Closing seat after completing P4 handoff implementation',
      next_steps: [{ kind: 'act', text: 'Resume verification on next open', ref: T1 }],
      decisions: [],
      traps: [],
      open_questions: [],
    }));
    const res = seatClose({ seat: 'pm-present', role: 'pm', noteFile, noteWaitSec: 2, env, cwd: tmp });
    assert.equal(res.exit, 0);
    assert.equal(res.output.close, 'ok');
    const text = fs.readFileSync(path.join(store.seatDir('pm-present', env), res.output.file), 'utf8');
    assert.match(text, /^model_note: present$/m);
    assert.match(text, /## 模型段/);
  });

  it('partial and hub_truncated sources do not block close: ok', () => {
    const fleet = makeFakeFleet(tmp, `
      const args = process.argv.slice(2);
      if (args.includes('--check')) { process.exit(1); }
      console.log('IN_FLIGHT (1) (已截斷)\\n' + '${T1} running task');
      process.exit(1);
    `);
    const env = { ...process.env, AUTOPILOT_HANDOFF_ROOT: handoffRoot, FLEET_BIN: fleet };
    const res = seatClose({ seat: 'pm-partial', role: 'pm', env, cwd: tmp });
    assert.equal(res.exit, 0);
    assert.equal(res.output.close, 'ok');
    const text = fs.readFileSync(path.join(store.seatDir('pm-partial', env), res.output.file), 'utf8');
    assert.match(text, /^hub_truncated: true$/m);
    assert.match(text, /\(status: partial[,)]/);
  });

  it('carried model note is preserved with carried_from on seat-close', () => {
    const fleet = makeFakeFleet(tmp, `
      const args = process.argv.slice(2);
      if (args.includes('--check')) { console.log(JSON.stringify({ last_operator: 'ok' })); process.exit(0); }
      console.log('IN_FLIGHT (1)\\n' + '${T1} running task');
    `);
    const env = { ...process.env, AUTOPILOT_HANDOFF_ROOT: handoffRoot, FLEET_BIN: fleet };
    const w1 = write({
      seat: 'pm-carry', role: 'pm', trigger: 'manual', env, cwd: tmp,
      noteObj: {
        intent: 'Initial handoff note before seat close',
        next_steps: [{ kind: 'act', text: 'Continue task T1', ref: T1 }],
        decisions: [], traps: [], open_questions: [],
      },
    });
    assert.equal(w1.exit, 0);

    const res = seatClose({ seat: 'pm-carry', role: 'pm', env, cwd: tmp });
    assert.equal(res.exit, 0);
    assert.equal(res.output.close, 'ok');
    const text = fs.readFileSync(path.join(store.seatDir('pm-carry', env), res.output.file), 'utf8');
    assert.match(text, /^model_note: carried$/m);
    assert.match(text, /^carried_from: 1$/m);
  });

  it('worker profile does not read transcripts and ownSessionOnly enforces session scope', () => {
    const workerSrc = fs.readFileSync(path.join(__dirname, '../scripts/lib/handoff-profiles/worker.js'), 'utf8');
    assert.equal(/readFileSync|createReadStream/.test(workerSrc), false);
    assert.equal(workerProfile.ownSessionOnly('/tmp/sessions/sess-123/transcript.jsonl', 'sess-123'), true);
    assert.equal(workerProfile.ownSessionOnly('/tmp/sessions/sess-999/transcript.jsonl', 'sess-123'), false);
    assert.equal(workerProfile.ownSessionOnly('', 'sess-123'), false);
  });
});
