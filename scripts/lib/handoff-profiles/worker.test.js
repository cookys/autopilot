'use strict';
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ownSessionOnly } = require('./worker.js');

const ownId = 'own-session-id';
const otherId = 'other-session-id';
let tmp;
let ownDir;
let otherDir;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ho-worker-'));
  ownDir = path.join(tmp, ownId);
  otherDir = path.join(tmp, otherId);
  fs.mkdirSync(ownDir, { recursive: true });
  fs.mkdirSync(otherDir, { recursive: true });
  fs.writeFileSync(path.join(otherDir, 'other.jsonl'), '{"type":"user"}\n');
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('A: symlink inside own dir pointing at another seat transcript is rejected', () => {
  const linkPath = path.join(ownDir, 'S1.jsonl');
  fs.symlinkSync(path.join(otherDir, 'other.jsonl'), linkPath);
  assert.equal(ownSessionOnly(linkPath, ownId), false);
});

test('B: real file inside own dir named after own session is accepted', () => {
  const realPath = path.join(ownDir, `${ownId}.jsonl`);
  fs.writeFileSync(realPath, '{"type":"user"}\n');
  assert.equal(ownSessionOnly(realPath, ownId), true);
});

test('C: missing path keeps current behaviour (directory match, basename differs, no throw)', () => {
  const missing = path.join(ownDir, 'missing.jsonl');
  assert.equal(fs.existsSync(missing), false);
  assert.doesNotThrow(() => ownSessionOnly(missing, ownId));
  assert.equal(ownSessionOnly(missing, ownId), true);
});
