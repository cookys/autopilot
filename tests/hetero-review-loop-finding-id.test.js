'use strict';
require('../scripts/lib/test-git-env');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const LOOP_SCRIPT = path.join(__dirname, '..', 'scripts', 'hetero-review-loop.js');
const { testRunDir } = require('./helpers/test-root');

function withTempWorkspace(fn) {
  const root = testRunDir('hetero-finding-id-');
  const repoDir = path.join(root, 'repo');
  const homeDir = path.join(root, 'home');
  const stateDir = path.join(root, 'state');
  const ledgerDir = path.join(root, 'ledger');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(ledgerDir, { recursive: true });

  const git = (args) => {
    const res = spawnSync('git', args, {
      cwd: repoDir,
      encoding: 'utf8',
      env: { ...process.env, HOME: homeDir },
    });
    if (res.status !== 0) {
      throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
    }
    return res.stdout.trim();
  };

  try {
    git(['init']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test User']);
    fs.writeFileSync(path.join(repoDir, 'nack.js'), 'v1\n');
    git(['add', 'nack.js']);
    git(['commit', '-m', 'base']);
    const baseSha = git(['rev-parse', 'HEAD']);
    fs.writeFileSync(path.join(repoDir, 'nack.js'), 'v2\n');
    git(['add', 'nack.js']);
    git(['commit', '-m', 'head']);

    const fleetStub = path.join(root, 'fleet-stub.sh');
    fs.writeFileSync(fleetStub, '#!/usr/bin/env bash\necho \'{"status":"open"}\'\n');
    fs.chmodSync(fleetStub, 0o755);

    return fn({ root, repoDir, homeDir, stateDir, ledgerDir, baseSha, fleetStub });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function writeDispatchStub(root, name, reviewPayload) {
  const payloadFile = path.join(root, `payload-${name}.json`);
  fs.writeFileSync(payloadFile, `${JSON.stringify(reviewPayload)}\n`);
  const stub = path.join(root, `dispatch-stub-${name}.sh`);
  fs.writeFileSync(stub, `#!/usr/bin/env bash\ncat ${JSON.stringify(payloadFile)}\n`);
  fs.chmodSync(stub, 0o755);
  return stub;
}

function runCollect(ctx, { phase, dispatchStub, seats = 'gpt-m1/low@codex' }) {
  return spawnSync(
    process.execPath,
    [
      LOOP_SCRIPT,
      'collect',
      '--phase', phase,
      '--generation', '1',
      '--branch', 'HEAD',
      '--phase-base', ctx.baseSha,
      '--repo-root', ctx.repoDir,
      '--ledger', ctx.ledgerDir,
      '--implementer-engine', 'claude-sonnet-4-6',
      '--fleet-task', '01M9CX6RB55P67RQ3VX9GDNA8S',
      '--seats', seats,
    ],
    {
      cwd: ctx.repoDir,
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: ctx.homeDir,
        AUTOPILOT_STATE_DIR: ctx.stateDir,
        AUTOPILOT_DISPATCH_REVIEW_SCRIPT: dispatchStub,
        AUTOPILOT_TEST_CN_GATE_OFF: '1',
        FLEET_BIN: ctx.fleetStub,
      },
    },
  );
}

function runFinalize(ctx, { phase, findings }) {
  const dispositionsPath = path.join(ctx.root, `dispositions-${phase}.json`);
  fs.writeFileSync(dispositionsPath, JSON.stringify({
    schema_version: 1,
    phase,
    generation: 1,
    findings: findings.map((f) => ({
      id: f.id,
      disposition: 'verified',
      rationale: 'verified finding in sandbox regression test',
    })),
  }, null, 2));

  return spawnSync(
    process.execPath,
    [
      LOOP_SCRIPT,
      'finalize',
      '--phase', phase,
      '--generation', '1',
      '--dispositions', dispositionsPath,
      '--repo-root', ctx.repoDir,
      '--ledger', ctx.ledgerDir,
    ],
    {
      cwd: ctx.repoDir,
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: ctx.homeDir,
        AUTOPILOT_STATE_DIR: ctx.stateDir,
      },
    },
  );
}

function readFindings(ctx, phase) {
  const findingsPath = path.join(ctx.ledgerDir, `review-${phase}`, 'g1', 'findings.json');
  return JSON.parse(fs.readFileSync(findingsPath, 'utf8')).findings;
}

test('two findings with same class and class_sites and distinct text get distinct ids and finalize succeeds', () => {
  withTempWorkspace((ctx) => {
    const dispatchStub = writeDispatchStub(ctx.root, 'distinct-text', {
      status: 'reviewed',
      verdict: 'FIX-THEN-SHIP',
      findings: JSON.stringify({
        findings: [
          {
            class: 'nack-ownership-race',
            class_sites: ['src/nack.js:42'],
            severity: 'Major',
            text: 'nack-error-steals-origin: error path steals origin ownership',
          },
          {
            class: 'nack-ownership-race',
            class_sites: ['src/nack.js:42'],
            severity: 'Major',
            text: 'nack-no-row-split: missing row split on concurrent nack',
          },
        ],
      }),
    });

    const col = runCollect(ctx, { phase: 'distinct-text', dispatchStub });
    assert.equal(col.status, 0, `collect failed: ${col.stderr}`);

    const findings = readFindings(ctx, 'distinct-text');
    assert.equal(findings.length, 2);
    assert.notEqual(findings[0].id, findings[1].id);
    assert.doesNotMatch(findings[1].id, /-2$/);

    const fin = runFinalize(ctx, { phase: 'distinct-text', findings });
    assert.equal(fin.status, 0, `finalize failed: ${fin.stderr}`);
  });
});

test('two findings with same class and class_sites and distinct title (no text/body) get distinct title-hashed ids', () => {
  withTempWorkspace((ctx) => {
    const dispatchStub = writeDispatchStub(ctx.root, 'distinct-title', {
      status: 'reviewed',
      verdict: 'FIX-THEN-SHIP',
      findings: JSON.stringify({
        findings: [
          {
            class: 'nack-ownership-race',
            class_sites: ['src/nack.js:42'],
            severity: 'Major',
            title: 'nack-error-steals-origin',
          },
          {
            class: 'nack-ownership-race',
            class_sites: ['src/nack.js:42'],
            severity: 'Major',
            title: 'nack-no-row-split',
          },
        ],
      }),
    });

    const col = runCollect(ctx, { phase: 'distinct-title', dispatchStub });
    assert.equal(col.status, 0, `collect failed: ${col.stderr}`);

    const findings = readFindings(ctx, 'distinct-title');
    assert.equal(findings.length, 2);
    assert.notEqual(findings[0].id, findings[1].id);
    assert.doesNotMatch(
      findings[1].id,
      /-2$/,
      `distinct titles should hash to distinct base ids rather than colliding to a -2 suffix (got ${findings[0].id} and ${findings[1].id})`,
    );

    const fin = runFinalize(ctx, { phase: 'distinct-title', findings });
    assert.equal(fin.status, 0, `finalize failed: ${fin.stderr}`);
  });
});

test('two identical findings with same class, class_sites, and text get -2 suffix and finalize succeeds', () => {
  withTempWorkspace((ctx) => {
    const dispatchStub = writeDispatchStub(ctx.root, 'identical-body', {
      status: 'reviewed',
      verdict: 'FIX-THEN-SHIP',
      findings: JSON.stringify({
        findings: [
          {
            class: 'nack-ownership-race',
            class_sites: ['src/nack.js:42'],
            severity: 'Major',
            text: 'duplicate body',
          },
          {
            class: 'nack-ownership-race',
            class_sites: ['src/nack.js:42'],
            severity: 'Major',
            text: 'duplicate body',
          },
        ],
      }),
    });

    const col = runCollect(ctx, { phase: 'identical-body', dispatchStub });
    assert.equal(col.status, 0, `collect failed: ${col.stderr}`);

    const findings = readFindings(ctx, 'identical-body');
    assert.equal(findings.length, 2);
    assert.equal(findings[1].id, `${findings[0].id}-2`);

    const fin = runFinalize(ctx, { phase: 'identical-body', findings });
    assert.equal(fin.status, 0, `finalize failed: ${fin.stderr}`);
  });
});

test('duplicate explicit finding ids with same class and class_sites are deduplicated so finalize succeeds', () => {
  withTempWorkspace((ctx) => {
    const dispatchStub = writeDispatchStub(ctx.root, 'dup-self-id', {
      status: 'reviewed',
      verdict: 'FIX-THEN-SHIP',
      findings: JSON.stringify({
        findings: [
          {
            id: 'nack-race',
            class: 'nack-ownership-race',
            class_sites: ['src/nack.js:42'],
            severity: 'Major',
            text: 'nack-error-steals-origin',
          },
          {
            id: 'nack-race',
            class: 'nack-ownership-race',
            class_sites: ['src/nack.js:42'],
            severity: 'Major',
            text: 'nack-no-row-split',
          },
        ],
      }),
    });

    const col = runCollect(ctx, { phase: 'dup-self-id', dispatchStub });
    assert.equal(col.status, 0, `collect failed: ${col.stderr}`);

    const findings = readFindings(ctx, 'dup-self-id');
    assert.equal(findings.length, 2);
    assert.equal(findings[0].id, 'nack-race');
    assert.equal(findings[1].id, 'nack-race-2');

    const fin = runFinalize(ctx, { phase: 'dup-self-id', findings });
    assert.equal(fin.status, 0, `finalize failed: ${fin.stderr}`);
  });
});

test('plain-text findings with colliding first lines are deduplicated so finalize succeeds', () => {
  withTempWorkspace((ctx) => {
    const dispatchStub = writeDispatchStub(ctx.root, 'plain-text-dup', {
      status: 'reviewed',
      verdict: 'FIX-THEN-SHIP',
      findings: [
        '🟠 Major',
        'nack-error-steals-origin in src/nack.js:42',
        '🟠 Major',
        'nack-no-row-split in src/nack.js:42',
      ].join('\n'),
    });

    const col = runCollect(ctx, { phase: 'plain-text-dup', dispatchStub });
    assert.equal(col.status, 0, `collect failed: ${col.stderr}`);

    const findings = readFindings(ctx, 'plain-text-dup');
    assert.equal(findings.length, 2);
    assert.equal(findings[1].id, `${findings[0].id}-2`);

    const fin = runFinalize(ctx, { phase: 'plain-text-dup', findings });
    assert.equal(fin.status, 0, `finalize failed: ${fin.stderr}`);
  });
});
