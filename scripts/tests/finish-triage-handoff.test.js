'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { handoff } = require('../finish-triage');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');

test('handoff writes only the original running task after successful triage', () => {
  const calls = [];
  const deps = {
    fetch: () => ({ task_id: 'T', state: 'running' }),
    evaluate: () => ({ ok: true, cells: { live_pin: { kind: 'readback' } } }),
    merged: () => true,
    reserve: () => true,
    result: (...args) => { calls.push(args); return { ok: true }; },
  };
  assert.equal(handoff({ task: 'T', sha: 'a'.repeat(40), content: 'evidence' }, deps).status, 'submitted');
  assert.deepEqual(calls, [['T', 'evidence']]);
  deps.evaluate = () => ({ ok: false, waiting_on: 'live_pin' });
  assert.equal(handoff({ task: 'T', sha: 'a'.repeat(40), content: 'evidence' }, deps).status, 'repair_original');
  assert.equal(calls.length, 1);
});

test('unknown state, already delivered, mismatched task and failed write never trigger a second write', () => {
  let writes = 0;
  const deps = { fetch: () => ({ task_id: 'T', state: 'result_reported' }), evaluate: () => ({ ok: true, cells: { live_pin: { kind: 'readback' } } }), merged: () => true, reserve: () => true, result: () => { writes++; return { ok: false }; } };
  const opts = { task: 'T', sha: 'a'.repeat(40), content: 'evidence' };
  assert.equal(handoff(opts, deps).status, 'already_reported');
  deps.fetch = () => ({ task_id: 'T' });
  assert.equal(handoff(opts, deps).status, 'unknown_state');
  deps.fetch = () => ({ task_id: 'OTHER', state: 'running' });
  assert.equal(handoff(opts, deps).status, 'task_mismatch');
  assert.equal(writes, 0);
  deps.fetch = () => ({ task_id: 'T', state: 'running' });
  assert.equal(handoff(opts, deps).status, 'write_uncertain');
  assert.equal(writes, 1);
});

test('unmerged commit and an outstanding reservation cannot send', () => {
  let writes = 0;
  const opts = { task: 'T', sha: 'a'.repeat(40), content: 'evidence', mergedRef: 'main' };
  const deps = { fetch: () => ({ task_id: 'T', state: 'running' }), evaluate: () => ({ ok: true, cells: { live_pin: { kind: 'readback' } } }), merged: () => false, reserve: () => true, result: () => { writes++; return { ok: true }; } };
  assert.equal(handoff(opts, deps).status, 'not_merged');
  deps.merged = () => true;
  deps.reserve = () => false;
  assert.equal(handoff(opts, deps).status, 'write_uncertain');
  assert.equal(writes, 0);
});

test('CLI requires readback and reserves each original task before sending', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-live-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  git('init'); git('config', 'user.name', 'test'); git('config', 'user.email', 'nobody');
  fs.writeFileSync(path.join(dir, 'a'), 'a'); git('add', 'a'); git('commit', '-m', 'base');
  const sha = git('rev-parse', 'HEAD'); const sha16 = sha.slice(0, 16);
  const pin = path.join(dir, 'pin'); fs.writeFileSync(pin, sha16);
  const used = path.join(dir, 'used'); const output = `line 1
verified sha=${sha16}
line 3`;
  const hash = crypto.createHash('sha256').update(output).digest('hex');
  fs.writeFileSync(used, `cmd: echo ok\nrc=0\nout-sha256: ${hash}\n${output}\n`);
  const bin = path.join(dir, 'fleet'); const log = path.join(dir, 'sent');
  fs.writeFileSync(bin, `#!/usr/bin/env node\nconst fs=require('fs'); const a=process.argv.slice(2); if(a[1]==='show') console.log(JSON.stringify({task_id:a[2],state:'running'})); else fs.appendFileSync(${JSON.stringify(log)},a[2]+'\\n');\n`, { mode: 0o755 });
  const content = path.join(dir, 'content');
  const call = (id, pinValue) => {
    fs.writeFileSync(content, `Target: prod\nTests: 1\nPinned: host ${pinValue}\nUsed: command ${used}\n`);
    return spawnSync(process.execPath, [path.join(__dirname, '../finish-triage.js'), '--task', id, '--sha', sha, '--repo', dir, '--handoff', '--merged-ref', 'HEAD', '--content-file', content], { encoding: 'utf8', env: { ...process.env, FINISH_TRIAGE_FLEET_BIN: bin, FINISH_TRIAGE_STATE_DIR: path.join(dir, 'state') } });
  };
  assert.match(call('A', sha16).stdout, /readback_required/);
  assert.equal(fs.existsSync(log), false);
  assert.match(call('A', pin).stdout, /submitted/);
  assert.match(call('A', pin).stdout, /write_uncertain/);
  assert.match(call('B', pin).stdout, /submitted/);
  assert.equal(fs.readFileSync(log, 'utf8'), 'A\nB\n');
});

test('CLI refuses a commit outside the requested merged ref', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  git('init'); git('config', 'user.name', 'test'); git('config', 'user.email', 'nobody');
  fs.writeFileSync(path.join(dir, 'a'), 'a'); git('add', 'a'); git('commit', '-m', 'base'); git('branch', 'target');
  fs.writeFileSync(path.join(dir, 'a'), 'b'); git('commit', '-am', 'off target');
  const sha = git('rev-parse', 'HEAD');
  const bin = path.join(dir, 'fleet');
  fs.writeFileSync(bin, '#!/bin/sh\nif [ "$2" = show ]; then printf \'{"task_id":"T","state":"running"}\'; else touch "' + path.join(dir, 'sent') + '"; fi\n', { mode: 0o755 });
  const content = path.join(dir, 'content'); fs.writeFileSync(content, 'evidence');
  const r = spawnSync(process.execPath, [path.join(__dirname, '../finish-triage.js'), '--task', 'T', '--sha', sha, '--repo', dir, '--handoff', '--merged-ref', 'target', '--content-file', content], { encoding: 'utf8', env: { ...process.env, FINISH_TRIAGE_FLEET_BIN: bin } });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /not_merged/);
  assert.equal(fs.existsSync(path.join(dir, 'sent')), false);
});
