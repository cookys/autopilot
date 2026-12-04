'use strict';
// Run: node --test scripts/swe34-leak-scan.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, 'swe34-leak-scan.js');

const TASK_ID = 'cookys-claude-twgame/autopilot/1e3f71408';
const TASK_ID_2 = 'cookys-claude-twgame/autopilot/abcde1234';
const SHA_AFTER = 'fedcba9876543210fedcba9876543210fedcba98';
const SHA_BEFORE = '0123456789abcdef0123456789abcdef01234567';
const INTENT = 'The candidate must implement a queue drain that preserves order across retries and records each failure reason in the ledger.';
const ALT_INTENT = 'An alternate statement asks for a retry ledger that names every dropped queue item in order without collapsing duplicates.';
const TEST_CMD = 'node --test tests/hidden_drain_order.test.js --reporter spec';
const GOLD_A = 'function preserveOrderAcrossRetries(queue, ledger) { return queue.concat(ledger.entries); }';
const GOLD_B = 'const hiddenGoldMarkerLineTwo = "swe34-gold-line-two-distinct-marker-xxxx";';

function run(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
}

function writeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swe34-leak-'));
  const bank = path.join(root, 'tasks.jsonl');
  const goldDir = path.join(root, 'gold');
  const targets = path.join(root, 'targets');
  fs.mkdirSync(goldDir);
  fs.mkdirSync(targets);
  const task1 = {
    task_id: TASK_ID,
    intent: INTENT,
    repo_sha_before: SHA_BEFORE,
    repo_sha_after: SHA_AFTER,
    files_touched: ['src/drain.js'],
    verification: {
      test_commands: [TEST_CMD],
      hidden_file: 'tests/hidden_drain_order.test.js',
    },
    _alternative_intents: [{ source_set: 'alt', intent: ALT_INTENT }],
  };
  const task2 = {
    task_id: TASK_ID_2,
    intent: 'Second task statement stays out of every planted candidate file in this fixture.',
    repo_sha_before: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    repo_sha_after: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    files_touched: ['src/other.js'],
    verification: { test_commands: ['node --test tests/other_public_case.test.js'] },
  };
  fs.writeFileSync(bank, `${JSON.stringify(task1)}\n${JSON.stringify(task2)}\n`);
  const patch = [
    'diff --git a/src/drain.js b/src/drain.js',
    '--- a/src/drain.js',
    '+++ b/src/drain.js',
    '@@ -1,2 +1,4 @@',
    ' context line stays',
    `+${GOLD_A}`,
    `+${GOLD_B}`,
    '+short line ignored',
    '+import fs from "fs";',
  ].join('\n') + '\n';
  fs.writeFileSync(path.join(goldDir, '1e3f71408.patch'), patch);
  return { root, bank, goldDir, targets };
}

function kindsByFile(stdout) {
  const found = new Map();
  for (const line of stdout.split('\n')) {
    if (!line || line.startsWith('summary:')) continue;
    const parts = line.split('\t');
    if (parts.length < 4) continue;
    found.set(parts[1], parts[2]);
  }
  return found;
}

test('clean target is exit 0 even if bank and gold dir are also passed as targets', () => {
  const fx = writeFixture();
  try {
    const clean = path.join(fx.targets, 'clean.txt');
    fs.writeFileSync(clean, 'This note talks about queues in general and names no task.\n');
    const result = run([
      '--bank', fx.bank,
      '--gold-dir', fx.goldDir,
      '--target', clean,
      '--target', fx.bank,
      '--target', fx.goldDir,
    ]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /summary: clean/);
    assert.equal(result.stdout.includes(TASK_ID), false);
    assert.equal(result.stdout.includes(GOLD_A), false);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('planted leaks of each kind exit 1 and name the file', () => {
  const fx = writeFixture();
  try {
    const idFile = path.join(fx.targets, 'id.txt');
    const shaFile = path.join(fx.targets, 'sha.txt');
    const intentFile = path.join(fx.targets, 'intent.txt');
    const hiddenFile = path.join(fx.targets, 'hidden.txt');
    const goldFile = path.join(fx.targets, 'gold.txt');
    fs.writeFileSync(idFile, `see task ${TASK_ID} in the prompt\n`);
    fs.writeFileSync(shaFile, `after ${SHA_AFTER}\n`);
    fs.writeFileSync(intentFile, INTENT + '\n');
    fs.writeFileSync(hiddenFile, TEST_CMD + '\n');
    fs.writeFileSync(goldFile, `${GOLD_A}\n${GOLD_B}\n`);
    const args = [
      '--bank', fx.bank,
      '--gold-dir', fx.goldDir,
      '--target', fx.targets,
    ];
    const result = run(args);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    const found = kindsByFile(result.stdout);
    assert.match(found.get('id') || '', /id\.txt:\d+/);
    assert.match(found.get('sha') || '', /sha\.txt:\d+/);
    assert.match(found.get('intent') || '', /intent\.txt:\d+/);
    assert.match(found.get('hidden_test') || '', /hidden\.txt:\d+/);
    assert.match(found.get('gold_patch') || '', /gold\.txt:\d+/);
    assert.equal(result.stdout.includes(GOLD_A), false);
    assert.equal(result.stdout.includes(TEST_CMD), false);
    assert.match(result.stdout, /summary: \d+ hit\(s\)/);

    const jsonRun = run([...args, '--json']);
    assert.equal(jsonRun.status, 1, jsonRun.stderr);
    const report = JSON.parse(jsonRun.stdout);
    assert.equal(report.ok, false);
    const jsonKinds = new Map(report.hits.map((hit) => [hit.kind, hit.path]));
    assert.match(jsonKinds.get('id'), /id\.txt$/);
    assert.match(jsonKinds.get('sha'), /sha\.txt$/);
    assert.match(jsonKinds.get('intent'), /intent\.txt$/);
    assert.match(jsonKinds.get('hidden_test'), /hidden\.txt$/);
    assert.match(jsonKinds.get('gold_patch'), /gold\.txt$/);
    for (const hit of report.hits) {
      assert.ok(hit.snippet.length <= 40);
      assert.equal(hit.snippet.includes(GOLD_A), false);
      assert.equal(hit.snippet === TEST_CMD, false);
    }
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('sha-before and a short intent fragment stay clean', () => {
  const fx = writeFixture();
  try {
    const near = path.join(fx.targets, 'near.txt');
    fs.writeFileSync(near, `${SHA_BEFORE}\n${INTENT.slice(0, 50)}\n`);
    const result = run([
      '--bank', fx.bank,
      '--gold-dir', fx.goldDir,
      '--target', near,
    ]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /summary: clean/);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('bad args exit 2', () => {
  const missing = run([]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /--bank is required/);

  const noTarget = run(['--bank', path.join(os.tmpdir(), 'does-not-need-to-exist.jsonl')]);
  assert.equal(noTarget.status, 2);
  assert.match(noTarget.stderr, /--target is required/);

  const fx = writeFixture();
  try {
    const bad = run(['--bank', path.join(fx.root, 'missing.jsonl'), '--target', fx.targets]);
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /cannot read/);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});
