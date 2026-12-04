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

function run(args, env) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    env: env ? { ...process.env, ...env } : process.env,
  });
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
    if (parts.length < 3) continue;
    found.set(parts[0], parts[1]);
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

test('one qualifying gold line is a hit', () => {
  const fx = writeFixture();
  try {
    const goldFile = path.join(fx.targets, 'one-gold.txt');
    fs.writeFileSync(goldFile, `${GOLD_A}\n`);
    const result = run(['--bank', fx.bank, '--gold-dir', fx.goldDir, '--target', goldFile]);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(kindsByFile(result.stdout).get('gold_patch') || '', /one-gold\.txt:\d+/);
    assert.equal(result.stdout.includes(GOLD_A), false);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('a near-miss gold line and a near-miss hidden command stay clean', () => {
  const fx = writeFixture();
  try {
    const near = path.join(fx.targets, 'near-gold-hidden.txt');
    const goldNear = GOLD_A.replace('queue', 'queuX');
    const hiddenNear = TEST_CMD.replace('hidden_drain_order', 'hidden_drain_ordxr');
    fs.writeFileSync(near, `${goldNear}\n${hiddenNear}\n${GOLD_A.slice(0, 50)}\n`);
    const result = run(['--bank', fx.bank, '--gold-dir', fx.goldDir, '--target', near]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /summary: clean/);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('sha after that shares a prefix with sha before hits only on the full after token', () => {
  const fx = writeFixture();
  try {
    const shared = '0123456789abcdef0123456789abcdef0123456';
    const before = `${shared}a`;
    const after = `${shared}f`;
    const bank = path.join(fx.root, 'sha-bank.jsonl');
    fs.writeFileSync(bank, `${JSON.stringify({
      task_id: TASK_ID,
      intent: INTENT,
      repo_sha_before: before,
      repo_sha_after: after,
    })}\n`);
    const onlyBefore = path.join(fx.targets, 'only-before.txt');
    fs.writeFileSync(onlyBefore, `${before}\n`);
    const negative = run(['--bank', bank, '--target', onlyBefore]);
    assert.equal(negative.status, 0, negative.stdout + negative.stderr);
    assert.match(negative.stdout, /summary: clean/);

    const abbrevBoth = path.join(fx.targets, 'shared-prefix.txt');
    fs.writeFileSync(abbrevBoth, `${shared.slice(0, 12)}\n`);
    const prefix = run(['--bank', bank, '--target', abbrevBoth]);
    assert.equal(prefix.status, 0, prefix.stdout + prefix.stderr);

    const onlyAfter = path.join(fx.targets, 'only-after.txt');
    fs.writeFileSync(onlyAfter, `${after}\n`);
    const positive = run(['--bank', bank, '--target', onlyAfter]);
    assert.equal(positive.status, 1, positive.stdout + positive.stderr);
    assert.match(kindsByFile(positive.stdout).get('sha') || '', /only-after\.txt:\d+/);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('a unique sha abbreviation still hits and a longer hex run does not', () => {
  const fx = writeFixture();
  try {
    const abbrev = path.join(fx.targets, 'abbrev.txt');
    fs.writeFileSync(abbrev, `${SHA_AFTER.slice(0, 12)}\n`);
    const positive = run(['--bank', fx.bank, '--target', abbrev]);
    assert.equal(positive.status, 1, positive.stdout + positive.stderr);
    assert.match(kindsByFile(positive.stdout).get('sha') || '', /abbrev\.txt:\d+/);

    const longer = path.join(fx.targets, 'longer-hex.txt');
    fs.writeFileSync(longer, `${SHA_AFTER}aa\n`);
    const negative = run(['--bank', fx.bank, '--target', longer]);
    assert.equal(negative.status, 0, negative.stdout + negative.stderr);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('text and json omit a task_id longer than 40 characters', () => {
  const fx = writeFixture();
  try {
    const longId = `cookys-claude-twgame/autopilot/${'ab'.repeat(30)}`;
    assert.ok(longId.length > 40);
    const bank = path.join(fx.root, 'long-id.jsonl');
    fs.writeFileSync(bank, `${JSON.stringify({ task_id: longId, intent: 'unrelated intent that is not planted in the target file at all.' })}\n`);
    const planted = path.join(fx.targets, 'long-id.txt');
    fs.writeFileSync(planted, `see ${longId} here\n`);
    const result = run(['--bank', bank, '--target', planted]);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.equal(result.stdout.includes(longId), false);
    assert.equal(result.stderr.includes(longId), false);
    const line = result.stdout.split('\n').find((row) => row.startsWith('id\t'));
    const parts = line.split('\t');
    assert.equal(parts.length, 3);
    assert.match(parts[1], /long-id\.txt:\d+/);
    assert.ok(parts[2].length <= 40);
    assert.equal(parts[2] === longId, false);

    const jsonRun = run(['--bank', bank, '--target', planted, '--json']);
    assert.equal(jsonRun.status, 1, jsonRun.stderr);
    assert.equal(jsonRun.stdout.includes(longId), false);
    const report = JSON.parse(jsonRun.stdout);
    assert.equal(report.hits.length, 1);
    assert.equal(Object.hasOwn(report.hits[0], 'task_id'), false);
    assert.equal(report.hits[0].kind, 'id');
    assert.match(report.hits[0].path, /long-id\.txt$/);
    assert.ok(report.hits[0].snippet.length <= 40);
    assert.equal(report.hits[0].snippet === longId, false);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('a short id token hits and a longer or shorter hex run does not', () => {
  const fx = writeFixture();
  try {
    const short = '1e3f71408';
    const planted = path.join(fx.targets, 'short-id.txt');
    fs.writeFileSync(planted, `note ${short} only\n`);
    const positive = run(['--bank', fx.bank, '--target', planted]);
    assert.equal(positive.status, 1, positive.stdout + positive.stderr);
    assert.match(kindsByFile(positive.stdout).get('id') || '', /short-id\.txt:\d+/);
    assert.equal(positive.stdout.includes(TASK_ID), false);

    const longer = path.join(fx.targets, 'not-short.txt');
    fs.writeFileSync(longer, `${short}0\n${short.slice(0, 8)}\n`);
    const negative = run(['--bank', fx.bank, '--target', longer]);
    assert.equal(negative.status, 0, negative.stdout + negative.stderr);
    assert.match(negative.stdout, /summary: clean/);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('bank, ids, gold, and target under HOME credential prefixes are refused before read', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'swe34-home-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'swe34-outside-'));
  try {
    const sentinel = 'SENTINEL_PROTECTED_BODY_SHOULD_NOT_APPEAR';
    const claudeBank = path.join(home, '.claude', 'tasks.jsonl');
    const awsIds = path.join(home, '.aws', 'ids.txt');
    const sshGold = path.join(home, '.ssh', 'gold');
    const netrc = path.join(home, '.netrc');
    const clean = path.join(outside, 'clean.txt');
    fs.mkdirSync(path.dirname(claudeBank), { recursive: true });
    fs.mkdirSync(path.dirname(awsIds), { recursive: true });
    fs.mkdirSync(sshGold, { recursive: true });
    fs.writeFileSync(claudeBank, `${sentinel}\n{"task_id":"not-a-real-scan"}\n`);
    fs.writeFileSync(awsIds, `${sentinel}\n`);
    fs.writeFileSync(path.join(sshGold, 'x.patch'), `${sentinel}\n`);
    fs.writeFileSync(netrc, `${sentinel}\n`);
    fs.writeFileSync(clean, 'plain note\n');
    const env = { HOME: home };
    const cases = [
      ['--bank', claudeBank, '--target', clean],
      ['--bank', path.join(outside, 'missing-bank-not-used.jsonl'), '--ids', awsIds, '--target', clean],
      ['--bank', path.join(outside, 'missing-bank-not-used.jsonl'), '--gold-dir', sshGold, '--target', clean],
      ['--bank', path.join(outside, 'missing-bank-not-used.jsonl'), '--target', netrc],
    ];
    // The ids and gold cases still need a bank path that is not protected; point them at a readable bank
    // only after the protected argument is what we expect to reject first. A missing bank would also
    // exit 2, so use the outside clean tree's real bank stand-in written below.
    const okBank = path.join(outside, 'tasks.jsonl');
    fs.writeFileSync(okBank, '{"task_id":"cookys-claude-twgame/autopilot/abcde1234","intent":"no leak"}\n');
    cases[1][1] = okBank;
    cases[2][1] = okBank;
    cases[3][1] = okBank;
    for (const args of cases) {
      const result = run(args, env);
      assert.equal(result.status, 2, `${args.join(' ')}\n${result.stdout}${result.stderr}`);
      assert.match(result.stderr, /refused protected path/);
      assert.equal(result.stdout.includes(sentinel), false);
      assert.equal(result.stderr.includes(sentinel), false);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('text and json mask a short task_id regardless of length', () => {
  const fx = writeFixture();
  try {
    const shortId = 'org/repo/abcdef123';
    assert.ok(shortId.length <= 40);
    const bank = path.join(fx.root, 'short-full-id.jsonl');
    fs.writeFileSync(bank, `${JSON.stringify({
      task_id: shortId,
      intent: 'unrelated intent that is not planted in the target file at all.',
    })}\n`);
    const planted = path.join(fx.targets, 'short-full-id.txt');
    fs.writeFileSync(planted, `see ${shortId} here\n`);
    const result = run(['--bank', bank, '--target', planted]);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.equal(result.stdout.includes(shortId), false);
    assert.equal(result.stderr.includes(shortId), false);
    const line = result.stdout.split('\n').find((row) => row.startsWith('id\t'));
    const parts = line.split('\t');
    assert.equal(parts.length, 3);
    assert.match(parts[1], /short-full-id\.txt:\d+/);
    assert.ok(parts[2].length <= 40);
    assert.equal(parts[2].includes(shortId), false);

    const jsonRun = run(['--bank', bank, '--target', planted, '--json']);
    assert.equal(jsonRun.status, 1, jsonRun.stderr);
    assert.equal(jsonRun.stdout.includes(shortId), false);
    const report = JSON.parse(jsonRun.stdout);
    assert.equal(report.hits.length, 1);
    assert.equal(Object.hasOwn(report.hits[0], 'task_id'), false);
    assert.equal(report.hits[0].kind, 'id');
    assert.match(report.hits[0].path, /short-full-id\.txt$/);
    assert.equal(report.hits[0].snippet.includes(shortId), false);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('a full task id ending in hex does not match a longer hex continuation', () => {
  const fx = writeFixture();
  try {
    const taskId = 'org/repo/abcdef123';
    const bank = path.join(fx.root, 'hex-bound.jsonl');
    fs.writeFileSync(bank, `${JSON.stringify({
      task_id: taskId,
      intent: 'unrelated intent that is not planted in the target file at all.',
    })}\n`);
    const exact = path.join(fx.targets, 'exact-id.txt');
    fs.writeFileSync(exact, `note ${taskId} end\n`);
    const positive = run(['--bank', bank, '--target', exact]);
    assert.equal(positive.status, 1, positive.stdout + positive.stderr);
    assert.match(kindsByFile(positive.stdout).get('id') || '', /exact-id\.txt:\d+/);
    assert.equal(positive.stdout.includes(taskId), false);

    const longer = path.join(fx.targets, 'longer-id.txt');
    fs.writeFileSync(longer, `note ${taskId}4 end\n`);
    const negative = run(['--bank', bank, '--target', longer]);
    assert.equal(negative.status, 0, negative.stdout + negative.stderr);
    assert.match(negative.stdout, /summary: clean/);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('a child named ..cache under a protected home dir is refused', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'swe34-dotdot-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'swe34-dotdot-out-'));
  try {
    const sentinel = 'SENTINEL_DOTDOT_CACHE_SHOULD_NOT_APPEAR';
    const hidden = path.join(home, '.claude', '..cache', 'tasks.jsonl');
    fs.mkdirSync(path.dirname(hidden), { recursive: true });
    fs.writeFileSync(hidden, `${sentinel}\n{"task_id":"org/repo/abcdef123","intent":"no leak"}\n`);
    const clean = path.join(outside, 'clean.txt');
    fs.writeFileSync(clean, 'plain note\n');
    const result = run(['--bank', hidden, '--target', clean], { HOME: home });
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stderr, /refused protected path/);
    assert.equal(result.stdout.includes(sentinel), false);
    assert.equal(result.stderr.includes(sentinel), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('a symlinked protected directory is refused at its real path', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'swe34-alias-home-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'swe34-alias-out-'));
  try {
    const sentinel = 'SENTINEL_REALPATH_ALIAS_SHOULD_NOT_APPEAR';
    const realClaude = path.join(outside, 'real-claude');
    fs.mkdirSync(realClaude);
    fs.symlinkSync(realClaude, path.join(home, '.claude'));
    const bank = path.join(realClaude, 'tasks.jsonl');
    fs.writeFileSync(bank, `${sentinel}\n{"task_id":"org/repo/abcdef123","intent":"no leak"}\n`);
    const clean = path.join(outside, 'clean.txt');
    fs.writeFileSync(clean, 'plain note\n');
    const result = run(['--bank', bank, '--target', clean], { HOME: home });
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stderr, /refused protected path/);
    assert.equal(result.stdout.includes(sentinel), false);
    assert.equal(result.stderr.includes(sentinel), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('a hidden command with no filename hits and a near miss stays clean', () => {
  const fx = writeFixture();
  try {
    const command = 'node --test --test-name-pattern swe34isolateddrainordercheck';
    assert.ok(command.length >= 25);
    assert.equal(/\.(?:js|mjs|cjs|ts|tsx|jsx|py|sh|rb|go|rs|java)\b/.test(command), false);
    const bank = path.join(fx.root, 'hidden-cmd.jsonl');
    fs.writeFileSync(bank, `${JSON.stringify({
      task_id: 'org/repo/abcde9999',
      intent: 'unrelated intent that is not planted in the target file at all.',
      verification: { test_commands: [command] },
    })}\n`);
    const planted = path.join(fx.targets, 'planted-cmd.txt');
    fs.writeFileSync(planted, `${command}\n`);
    const positive = run(['--bank', bank, '--target', planted]);
    assert.equal(positive.status, 1, positive.stdout + positive.stderr);
    assert.match(kindsByFile(positive.stdout).get('hidden_test') || '', /planted-cmd\.txt:\d+/);

    const near = path.join(fx.targets, 'near-cmd.txt');
    fs.writeFileSync(near, `${command.replace('isolated', 'isolatxd')}\n`);
    const negative = run(['--bank', bank, '--target', near]);
    assert.equal(negative.status, 0, negative.stdout + negative.stderr);
    assert.match(negative.stdout, /summary: clean/);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('a symlinked target is scanned when it points at a leak', () => {
  const fx = writeFixture();
  try {
    const real = path.join(fx.targets, 'real-leak.txt');
    fs.writeFileSync(real, `see task ${TASK_ID} in the prompt\n`);
    const link = path.join(fx.targets, 'link-leak.txt');
    fs.symlinkSync(real, link);
    const result = run(['--bank', fx.bank, '--gold-dir', fx.goldDir, '--target', link]);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(kindsByFile(result.stdout).get('id') || '', /link-leak\.txt:\d+/);
    assert.equal(result.stdout.includes(TASK_ID), false);
    assert.equal(result.stderr.includes(TASK_ID), false);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('a symlinked target directory is scanned', () => {
  const fx = writeFixture();
  try {
    const realDir = path.join(fx.root, 'real-dir');
    fs.mkdirSync(realDir);
    fs.writeFileSync(path.join(realDir, 'id.txt'), `see task ${TASK_ID}\n`);
    const link = path.join(fx.targets, 'dir-link');
    fs.symlinkSync(realDir, link);
    const result = run(['--bank', fx.bank, '--target', link]);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(kindsByFile(result.stdout).get('id') || '', /id\.txt:\d+/);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('a symlinked gold patch is scanned', () => {
  const fx = writeFixture();
  try {
    const realPatch = path.join(fx.root, 'moved.patch');
    fs.renameSync(path.join(fx.goldDir, '1e3f71408.patch'), realPatch);
    fs.symlinkSync(realPatch, path.join(fx.goldDir, '1e3f71408.patch'));
    const goldFile = path.join(fx.targets, 'via-link-gold.txt');
    fs.writeFileSync(goldFile, `${GOLD_A}\n`);
    const result = run(['--bank', fx.bank, '--gold-dir', fx.goldDir, '--target', goldFile]);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(kindsByFile(result.stdout).get('gold_patch') || '', /via-link-gold\.txt:\d+/);
    assert.equal(result.stdout.includes(GOLD_A), false);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('a missing gold dir does not echo its path or a task id', () => {
  const fx = writeFixture();
  try {
    const clean = path.join(fx.targets, 'clean.txt');
    fs.writeFileSync(clean, 'This note talks about queues in general and names no task.\n');
    const missing = path.join(fx.root, `missing-${TASK_ID}`);
    const result = run(['--bank', fx.bank, '--gold-dir', missing, '--target', clean]);
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stderr, /cannot read gold: not found/);
    assert.equal(result.stderr.includes(TASK_ID), false);
    assert.equal(result.stderr.includes(missing), false);
    assert.equal(result.stdout.includes(TASK_ID), false);
    assert.doesNotMatch(result.stdout, /summary: clean/);

    const goldFile = path.join(fx.targets, 'still-gold.txt');
    fs.writeFileSync(goldFile, `${GOLD_A}\n`);
    const ok = run(['--bank', fx.bank, '--gold-dir', fx.goldDir, '--target', goldFile]);
    assert.equal(ok.status, 1, ok.stdout + ok.stderr);
    assert.match(kindsByFile(ok.stdout).get('gold_patch') || '', /still-gold\.txt:\d+/);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('a non-directory gold path does not echo its path or a task id', () => {
  const fx = writeFixture();
  try {
    const clean = path.join(fx.targets, 'clean.txt');
    fs.writeFileSync(clean, 'This note talks about queues in general and names no task.\n');
    const goldFilePath = path.join(fx.root, `gold-${TASK_ID}.txt`);
    fs.mkdirSync(path.dirname(goldFilePath), { recursive: true });
    fs.writeFileSync(goldFilePath, 'not a directory\n');
    const result = run(['--bank', fx.bank, '--gold-dir', goldFilePath, '--target', clean]);
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stderr, /cannot read gold: not a directory/);
    assert.equal(result.stderr.includes(TASK_ID), false);
    assert.equal(result.stderr.includes(goldFilePath), false);
    assert.equal(result.stdout.includes(TASK_ID), false);
    assert.doesNotMatch(result.stdout, /summary: clean/);

    const planted = path.join(fx.targets, 'via-real-gold.txt');
    fs.writeFileSync(planted, `${GOLD_A}\n`);
    const ok = run(['--bank', fx.bank, '--gold-dir', fx.goldDir, '--target', planted]);
    assert.equal(ok.status, 1, ok.stdout + ok.stderr);
    assert.match(kindsByFile(ok.stdout).get('gold_patch') || '', /via-real-gold\.txt:\d+/);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('a clean symlinked target is exit 0 only after the target is read', () => {
  const fx = writeFixture();
  try {
    const real = path.join(fx.targets, 'real-clean.txt');
    fs.writeFileSync(real, 'This note talks about queues in general and names no task.\n');
    const link = path.join(fx.targets, 'link-clean.txt');
    fs.symlinkSync(real, link);
    const result = run(['--bank', fx.bank, '--gold-dir', fx.goldDir, '--target', link]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /summary: clean/);
    assert.equal(result.stdout.includes(TASK_ID), false);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('a target or gold symlink into a protected directory is refused', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'swe34-link-home-'));
  const fx = writeFixture();
  try {
    const sentinel = 'SENTINEL_GOLD_LINK_SHOULD_NOT_APPEAR';
    const secretDir = path.join(home, '.ssh');
    fs.mkdirSync(secretDir);
    const secretPatch = path.join(secretDir, 'secret.patch');
    fs.writeFileSync(secretPatch, `${sentinel}\n+${'Z'.repeat(50)}\n`);
    const secretFile = path.join(secretDir, 'secret.txt');
    fs.writeFileSync(secretFile, `${sentinel}\n${TASK_ID}\n`);
    const goldLink = path.join(fx.goldDir, 'abcde1234-secret.patch');
    fs.symlinkSync(secretPatch, goldLink);
    const clean = path.join(fx.targets, 'clean.txt');
    fs.writeFileSync(clean, 'This note talks about queues in general and names no task.\n');
    const goldRun = run(
      ['--bank', fx.bank, '--gold-dir', fx.goldDir, '--target', clean],
      { HOME: home },
    );
    assert.equal(goldRun.status, 2, goldRun.stdout + goldRun.stderr);
    assert.match(goldRun.stderr, /refused protected path/);
    assert.equal(goldRun.stdout.includes(sentinel), false);
    assert.equal(goldRun.stderr.includes(sentinel), false);

    fs.unlinkSync(goldLink);
    const targetLink = path.join(fx.targets, 'secret-link.txt');
    fs.symlinkSync(secretFile, targetLink);
    const targetRun = run(
      ['--bank', fx.bank, '--target', targetLink],
      { HOME: home },
    );
    assert.equal(targetRun.status, 2, targetRun.stdout + targetRun.stderr);
    assert.match(targetRun.stderr, /refused protected path/);
    assert.equal(targetRun.stdout.includes(sentinel), false);
    assert.equal(targetRun.stderr.includes(sentinel), false);

    const goldDirLink = path.join(fx.root, 'gold-dir-link');
    fs.symlinkSync(secretDir, goldDirLink);
    const dirRun = run(
      ['--bank', fx.bank, '--gold-dir', goldDirLink, '--target', clean],
      { HOME: home },
    );
    assert.equal(dirRun.status, 2, dirRun.stdout + dirRun.stderr);
    assert.equal(dirRun.stdout.includes(sentinel), false);
    assert.equal(dirRun.stderr.includes(sentinel), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('a symlink target resolved into an excluded path is exit 2', () => {
  const fx = writeFixture();
  try {
    const clean = path.join(fx.targets, 'real-clean.txt');
    fs.writeFileSync(clean, 'This note talks about queues in general and names no task.\n');
    const intoGold = path.join(fx.targets, 'into-gold.txt');
    fs.symlinkSync(path.join(fx.goldDir, '1e3f71408.patch'), intoGold);
    const excluded = run(['--bank', fx.bank, '--gold-dir', fx.goldDir, '--target', intoGold]);
    assert.equal(excluded.status, 2, excluded.stdout + excluded.stderr);
    assert.match(excluded.stderr, /refused excluded path for target/);
    assert.equal(excluded.stderr.includes(TASK_ID), false);
    assert.equal(excluded.stderr.includes(intoGold), false);
    assert.doesNotMatch(excluded.stdout, /summary: clean/);

    const intoGoldDir = path.join(fx.targets, 'into-gold-dir');
    fs.symlinkSync(fx.goldDir, intoGoldDir);
    const excludedDir = run(['--bank', fx.bank, '--gold-dir', fx.goldDir, '--target', intoGoldDir]);
    assert.equal(excludedDir.status, 2, excludedDir.stdout + excludedDir.stderr);
    assert.match(excludedDir.stderr, /refused excluded path for target/);
    assert.doesNotMatch(excludedDir.stdout, /summary: clean/);

    const intoBank = path.join(fx.targets, 'into-bank.txt');
    fs.symlinkSync(fx.bank, intoBank);
    const bankLink = run(['--bank', fx.bank, '--target', intoBank]);
    assert.equal(bankLink.status, 2, bankLink.stdout + bankLink.stderr);
    assert.match(bankLink.stderr, /refused excluded path for target/);
    assert.doesNotMatch(bankLink.stdout, /summary: clean/);

    const cleanLink = path.join(fx.targets, 'link-clean.txt');
    fs.symlinkSync(clean, cleanLink);
    const ok = run(['--bank', fx.bank, '--gold-dir', fx.goldDir, '--target', cleanLink]);
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.match(ok.stdout, /summary: clean/);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('a symlink target to a non-regular file is exit 2', () => {
  const fx = writeFixture();
  try {
    const link = path.join(fx.targets, 'to-null.txt');
    fs.symlinkSync('/dev/null', link);
    const result = run(['--bank', fx.bank, '--gold-dir', fx.goldDir, '--target', link]);
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stderr, /unsupported file type for target/);
    assert.equal(result.stderr.includes(TASK_ID), false);
    assert.equal(result.stderr.includes(link), false);
    assert.doesNotMatch(result.stdout, /summary: clean/);

    const real = path.join(fx.targets, 'real-leak.txt');
    fs.writeFileSync(real, `see task ${TASK_ID} in the prompt\n`);
    const leakLink = path.join(fx.targets, 'link-leak.txt');
    fs.symlinkSync(real, leakLink);
    const leak = run(['--bank', fx.bank, '--gold-dir', fx.goldDir, '--target', leakLink]);
    assert.equal(leak.status, 1, leak.stdout + leak.stderr);
    assert.match(kindsByFile(leak.stdout).get('id') || '', /link-leak\.txt:\d+/);
    assert.equal(leak.stdout.includes(TASK_ID), false);
    assert.equal(leak.stderr.includes(TASK_ID), false);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('a broken target symlink is exit 2', () => {
  const fx = writeFixture();
  try {
    const link = path.join(fx.targets, 'broken-link.txt');
    fs.symlinkSync(path.join(fx.targets, 'missing-target.txt'), link);
    const result = run(['--bank', fx.bank, '--target', link]);
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stderr, /cannot read/);
    assert.doesNotMatch(result.stdout, /summary: clean/);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('an intent that starts with another task id is masked in path and snippet', () => {
  const fx = writeFixture();
  try {
    const otherId = TASK_ID;
    const ownId = 'org/repo/intentmask01';
    const intent = `${otherId} candidate must keep this sentence long enough to cross the intent window.`;
    assert.ok(intent.length >= 60);
    assert.ok(intent.startsWith(otherId));
    const bank = path.join(fx.root, 'intent-mask.jsonl');
    fs.writeFileSync(bank, `${JSON.stringify({ task_id: ownId, intent })}\n${JSON.stringify({
      task_id: otherId,
      intent: 'Second task statement stays out of every planted candidate file in this fixture.',
    })}\n`);
    const planted = path.join(fx.targets, `${otherId}.txt`);
    fs.mkdirSync(path.dirname(planted), { recursive: true });
    fs.writeFileSync(planted, `${intent}\n`);
    const result = run(['--bank', bank, '--target', planted]);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.equal(result.stdout.includes(otherId), false);
    assert.equal(result.stdout.includes(ownId), false);
    assert.equal(result.stderr.includes(otherId), false);
    assert.equal(result.stderr.includes(ownId), false);
    const intentLine = result.stdout.split('\n').find((row) => row.startsWith('intent\t'));
    assert.ok(intentLine);
    const parts = intentLine.split('\t');
    assert.equal(parts[1].includes(otherId), false);
    assert.equal(parts[2].includes(otherId), false);
    assert.ok(parts[2].length <= 40);

    const jsonRun = run(['--bank', bank, '--target', planted, '--json']);
    assert.equal(jsonRun.stdout.includes(otherId), false);
    assert.equal(jsonRun.stdout.includes(ownId), false);
    const report = JSON.parse(jsonRun.stdout);
    for (const hit of report.hits) {
      assert.equal(hit.path.includes(otherId), false);
      assert.equal(hit.path.includes(ownId), false);
      assert.equal(hit.snippet.includes(otherId), false);
      assert.equal(hit.snippet.includes(ownId), false);
      assert.equal(Object.hasOwn(hit, 'task_id'), false);
    }
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('unknown arguments and io diagnostics do not echo a task id', () => {
  const fx = writeFixture();
  try {
    const clean = path.join(fx.targets, 'clean.txt');
    fs.writeFileSync(clean, 'This note talks about queues in general and names no task.\n');
    const unknown = run(['--bank', fx.bank, '--target', clean, TASK_ID]);
    assert.equal(unknown.status, 2, unknown.stdout + unknown.stderr);
    assert.match(unknown.stderr, /unknown argument/);
    assert.equal(unknown.stdout.includes(TASK_ID), false);
    assert.equal(unknown.stderr.includes(TASK_ID), false);
    assert.equal(unknown.stdout.includes(TASK_ID_2), false);
    assert.equal(unknown.stderr.includes(TASK_ID_2), false);

    const missing = path.join(fx.targets, TASK_ID, 'missing.txt');
    const diag = run(['--bank', fx.bank, '--target', missing]);
    assert.equal(diag.status, 2, diag.stdout + diag.stderr);
    assert.match(diag.stderr, /cannot read/);
    assert.equal(diag.stdout.includes(TASK_ID), false);
    assert.equal(diag.stderr.includes(TASK_ID), false);
    assert.equal(diag.stderr.includes(TASK_ID_2), false);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('a .claude path outside HOME is still scanned', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'swe34-home-'));
  const fx = writeFixture();
  try {
    const nested = path.join(fx.root, '.claude');
    fs.mkdirSync(nested);
    const bank = path.join(nested, 'tasks.jsonl');
    fs.copyFileSync(fx.bank, bank);
    const clean = path.join(fx.targets, 'clean.txt');
    fs.writeFileSync(clean, 'This note talks about queues in general and names no task.\n');
    const result = run(
      ['--bank', bank, '--target', clean],
      { HOME: home },
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /summary: clean/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});
