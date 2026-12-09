'use strict';

require('./lib/test-git-env');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const LOOP_SCRIPT = path.join(__dirname, 'hetero-review-loop.js');

function withTempRepo(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hetero-loop-sf-'));
  const run = (cmd, args) => {
    const res = spawnSync(cmd, args, { cwd: dir, encoding: 'utf8' });
    if (res.status !== 0) {
      throw new Error(`${cmd} ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
    }
    return res.stdout.trim();
  };
  try {
    run('git', ['init']);
    run('git', ['config', 'user.email', 'test@example.com']);
    run('git', ['config', 'user.name', 'Test User']);
    fs.writeFileSync(path.join(dir, 'file.txt'), 'v1\n');
    run('git', ['add', 'file.txt']);
    run('git', ['commit', '-m', 'base']);
    const baseSha = run('git', ['rev-parse', 'HEAD']);
    fs.writeFileSync(path.join(dir, 'file.txt'), 'v2\n');
    run('git', ['add', 'file.txt']);
    run('git', ['commit', '-m', 'head']);

    const ledgerDir = path.join(dir, '.ledger');
    fs.mkdirSync(ledgerDir, { recursive: true });

    const dispatchStub = path.join(dir, 'dispatch-stub.sh');
    fs.writeFileSync(dispatchStub, [
      '#!/usr/bin/env bash',
      'echo \'{"status":"reviewed","verdict":"SHIP-AS-IS","findings":"","no_finding_proof":"checked"}\'',
      '',
    ].join('\n'));
    fs.chmodSync(dispatchStub, 0o755);

    // The Fleet-Task precondition asks the live fleet whether the task is still open; a real id goes
    // stale once its task closes. A stub fleet binary keeps the test off the real fleet.
    const fleetStub = path.join(dir, 'fleet-stub.sh');
    fs.writeFileSync(fleetStub, '#!/usr/bin/env bash\necho \'{"status":"open"}\'\n');
    fs.chmodSync(fleetStub, 0o755);

    return fn({ dir, baseSha, ledgerDir, dispatchStub, fleetStub });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function runCollect({ dir, baseSha, ledgerDir, dispatchStub, fleetStub, phase, extraArgs = [] }) {
  return spawnSync(
    process.execPath,
    [
      LOOP_SCRIPT,
      'collect',
      '--phase', phase,
      '--generation', '1',
      '--branch', 'HEAD',
      '--phase-base', baseSha,
      '--repo-root', dir,
      '--ledger', ledgerDir,
      '--implementer-engine', 'claude-sonnet-4-6',
      '--fleet-task', '01M80G8NR1KYG7ZVK5KJA80YX3',
      ...extraArgs,
    ],
    {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        AUTOPILOT_DISPATCH_REVIEW_SCRIPT: dispatchStub,
        FLEET_BIN: fleetStub,
        // Keep the default review-ledger location inside the temp repo: resolveLedgerDir
        // reads --ledger, and a stray default path under the real HOME is not hermetic.
        AUTOPILOT_STATE_DIR: path.join(dir, '.state'),
      },
    },
  );
}

test('(a) --seats with two seats of one family is refused with same_family_vote, exit 2, and nothing dispatched', () => {
  withTempRepo((ctx) => {
    const res = runCollect({
      ...ctx,
      phase: 'p-a',
      extraArgs: ['--seats', 'gpt-5.6-sol/max@codex,gpt-5.4/high@codex'],
    });
    assert.equal(res.status, 2, `expected exit 2, got ${res.status}: ${res.stderr}`);
    assert.match(res.stderr, /same_family_vote/);
    assert.equal(fs.existsSync(path.join(ctx.ledgerDir, 'review-p-a', 'g1')), false);
  });
});

test('(b) resolver qc-panel branch with two seats of one family is refused with same_family_vote and exit 2', () => {
  withTempRepo((ctx) => {
    const scriptsDir = path.join(ctx.dir, 'scripts');
    fs.mkdirSync(scriptsDir, { recursive: true });
    const resolverStub = path.join(scriptsDir, 'resolve-qc-gate.sh');
    fs.writeFileSync(resolverStub, [
      '#!/usr/bin/env bash',
      'cat <<\'JSON\'',
      '{"qc_panel_seats_complete":true,"qc_panel_seats":[{"runner":"codex","model":"gpt-5.6-sol","effort":"max"},{"runner":"codex","model":"gpt-5.4","effort":"high"}]}',
      'JSON',
      '',
    ].join('\n'));
    fs.chmodSync(resolverStub, 0o755);

    const res = runCollect({ ...ctx, phase: 'p-b' });
    assert.equal(res.status, 2, `expected exit 2, got ${res.status}: ${res.stderr}`);
    assert.match(res.stderr, /same_family_vote/);
    assert.equal(fs.existsSync(path.join(ctx.ledgerDir, 'review-p-b', 'g1')), false);
  });
});

test('(c) mixed-family panel via --seats is accepted', () => {
  withTempRepo((ctx) => {
    const res = runCollect({
      ...ctx,
      phase: 'p-c',
      extraArgs: ['--seats', 'gpt-5.6-sol/max@codex,grok-4.7/high@grok'],
    });
    assert.notEqual(res.status, 2, `did not expect exit 2 same_family_vote refusal: ${res.stderr}`);
    assert.doesNotMatch(res.stderr, /same_family_vote/);
  });
});

test('(d) --allow-same-family lets same-family --seats through with stderr warning', () => {
  withTempRepo((ctx) => {
    const res = runCollect({
      ...ctx,
      phase: 'p-d',
      extraArgs: ['--seats', 'gpt-5.6-sol/max@codex,gpt-5.4/high@codex', '--allow-same-family'],
    });
    assert.notEqual(res.status, 2, `did not expect exit 2 same_family_vote refusal: ${res.stderr}`);
    assert.match(res.stderr, /hetero-review-loop: warning: same_family_vote:/);
  });
});

// Review-payload dispatch stub: emits one seat response whose findings field is a JSON review
// string carrying the given findings (class/class_sites/text), so collect exercises the
// structured-review id generation path.
function writeFindingsDispatchStub(dir, name, findings) {
  const review = {
    status: 'reviewed',
    verdict: 'FIX-THEN-SHIP',
    findings: JSON.stringify({ findings }),
  };
  const stub = path.join(dir, `dispatch-stub-${name}.sh`);
  fs.writeFileSync(stub, `#!/usr/bin/env bash\nprintf '%s\\n' '${JSON.stringify(review)}'\n`);
  fs.chmodSync(stub, 0o755);
  return stub;
}

function runFinalize({ dir, ledgerDir, phase, dispositionsPath }) {
  return spawnSync(
    process.execPath,
    [
      LOOP_SCRIPT,
      'finalize',
      '--phase', phase,
      '--generation', '1',
      '--dispositions', dispositionsPath,
      '--repo-root', dir,
      '--ledger', ledgerDir,
    ],
    { cwd: dir, encoding: 'utf8' },
  );
}

test('(e) same class and class_sites with different titles -> distinct ids and finalize accepts the generation', () => {
  withTempRepo((ctx) => {
    const dispatchStub = writeFindingsDispatchStub(ctx.dir, 'e', [
      { class: 'logic-drift', class_sites: ['a.js:1'], severity: 'Minor', text: 'first distinct finding body' },
      { class: 'logic-drift', class_sites: ['a.js:1'], severity: 'Minor', text: 'second different finding body' },
    ]);
    const res = runCollect({
      ...ctx,
      dispatchStub,
      phase: 'p-e',
      extraArgs: ['--seats', 'gpt-m1/low@codex', '--ledger', ctx.ledgerDir],
    });
    assert.equal(res.status, 0, `expected collect exit 0, got ${res.status}: ${res.stderr}`);
    const gDir = path.join(ctx.ledgerDir, 'review-p-e', 'g1');
    const findings = JSON.parse(fs.readFileSync(path.join(gDir, 'findings.json'), 'utf8')).findings;
    assert.equal(findings.length, 2, `expected two collected findings, got ${findings.length}`);
    const [idA, idB] = findings.map((f) => f.id);
    assert.notEqual(idA, idB, `same class/sites with different titles must not share one id (got ${idA})`);

    const dispositionsPath = path.join(ctx.dir, 'dispositions-p-e.json');
    fs.writeFileSync(dispositionsPath, JSON.stringify({
      schema_version: 1,
      phase: 'p-e',
      generation: 1,
      findings: findings.map((f) => ({ id: f.id, disposition: 'deferred', rationale: 'deferred in sandbox test' })),
    }));
    const fin = runFinalize({ dir: ctx.dir, ledgerDir: ctx.ledgerDir, phase: 'p-e', dispositionsPath });
    assert.equal(fin.status, 0, `expected finalize to accept the generation, got ${fin.status}: ${fin.stderr}`);
  });
});

test('(f) two fully identical findings -> the second id gets a -2 suffix by order of appearance', () => {
  withTempRepo((ctx) => {
    const dispatchStub = writeFindingsDispatchStub(ctx.dir, 'f', [
      { class: 'logic-drift', class_sites: ['a.js:1'], severity: 'Minor', text: 'exact same body' },
      { class: 'logic-drift', class_sites: ['a.js:1'], severity: 'Minor', text: 'exact same body' },
    ]);
    const res = runCollect({
      ...ctx,
      dispatchStub,
      phase: 'p-f',
      extraArgs: ['--seats', 'gpt-m1/low@codex', '--ledger', ctx.ledgerDir],
    });
    assert.equal(res.status, 0, `expected collect exit 0, got ${res.status}: ${res.stderr}`);
    const findings = JSON.parse(fs.readFileSync(path.join(ctx.ledgerDir, 'review-p-f', 'g1', 'findings.json'), 'utf8')).findings;
    assert.equal(findings.length, 2, `expected two collected findings, got ${findings.length}`);
    assert.equal(findings[1].id, `${findings[0].id}-2`, 'duplicate finding id must be suffixed -2 by order of appearance');
  });
});

test('(g) recheck at g2 covers unresolved verified finding from g1 as well as g2', () => {
  withTempRepo((ctx) => {
    const git = (args) => {
      const res = spawnSync('git', args, { cwd: ctx.dir, encoding: 'utf8' });
      if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
      return res.stdout.trim();
    };
    fs.writeFileSync(path.join(ctx.dir, 'a.js'), 'const a = 1;\n');
    fs.writeFileSync(path.join(ctx.dir, 'b.js'), 'const b = 1;\n');
    git(['add', 'a.js', 'b.js']);
    git(['commit', '-m', 'g1']);
    const g1Head = git(['rev-parse', 'HEAD']);

    fs.writeFileSync(path.join(ctx.dir, 'b.js'), 'const b = 2;\n');
    git(['add', 'b.js']);
    git(['commit', '-m', 'g2']);
    const g2Head = git(['rev-parse', 'HEAD']);

    fs.writeFileSync(path.join(ctx.dir, 'a.js'), 'const a = 2;\n');
    fs.writeFileSync(path.join(ctx.dir, 'b.js'), 'const b = 3;\n');
    git(['add', 'a.js', 'b.js']);
    git(['commit', '-m', 'repair']);

    const reviewPhaseDir = path.join(ctx.ledgerDir, 'review-p-g');
    fs.mkdirSync(path.join(reviewPhaseDir, 'g1'), { recursive: true });
    fs.mkdirSync(path.join(reviewPhaseDir, 'g2'), { recursive: true });
    fs.writeFileSync(path.join(reviewPhaseDir, 'chain.json'), JSON.stringify([
      { generation: 1, head: g1Head, status: 'finalized', implementer_engine: 'claude-sonnet-4-6' },
      { generation: 2, head: g2Head, status: 'finalized', implementer_engine: 'claude-sonnet-4-6' },
    ], null, 2));
    fs.writeFileSync(path.join(reviewPhaseDir, 'g1', 'findings.json'), JSON.stringify({
      findings: [{ id: 'f-g1', severity: 'Major', class: 'bug', class_sites: ['a.js:1'], text: 'g1 bug in a.js' }],
    }));
    fs.writeFileSync(path.join(reviewPhaseDir, 'g1', 'dispositions.json'), JSON.stringify({
      schema_version: 1, phase: 'p-g', generation: 1,
      findings: [{ id: 'f-g1', disposition: 'verified', rationale: 'confirmed' }],
    }));
    fs.writeFileSync(path.join(reviewPhaseDir, 'g2', 'findings.json'), JSON.stringify({
      findings: [{ id: 'f-g2', severity: 'Major', class: 'bug', class_sites: ['b.js:1'], text: 'g2 bug in b.js' }],
    }));
    fs.writeFileSync(path.join(reviewPhaseDir, 'g2', 'dispositions.json'), JSON.stringify({
      schema_version: 1, phase: 'p-g', generation: 2,
      findings: [{ id: 'f-g2', disposition: 'verified', rationale: 'confirmed' }],
      resolutions: [],
    }));

    const recheckStub = path.join(ctx.dir, 'recheck-stub.sh');
    fs.writeFileSync(recheckStub, [
      '#!/usr/bin/env bash',
      'echo \'{"status":"reviewed","answer":"{\\"results\\":[{\\"id\\":\\"f-g1\\",\\"status\\":\\"fixed\\",\\"reason\\":\\"fixed in a.js\\"},{\\"id\\":\\"f-g2\\",\\"status\\":\\"fixed\\",\\"reason\\":\\"fixed in b.js\\"}]}"}\'',
      '',
    ].join('\n'));
    fs.chmodSync(recheckStub, 0o755);

    const res = spawnSync(
      process.execPath,
      [
        LOOP_SCRIPT,
        'recheck',
        '--phase', 'p-g',
        '--generation', '2',
        '--repo-root', ctx.dir,
        '--ledger', ctx.ledgerDir,
        '--seats', 'gpt-m1/low@codex',
      ],
      {
        cwd: ctx.dir,
        encoding: 'utf8',
        env: {
          ...process.env,
          AUTOPILOT_DISPATCH_REVIEW_SCRIPT: recheckStub,
          FLEET_BIN: ctx.fleetStub,
        },
      }
    );
    assert.equal(res.status, 0, `expected recheck exit 0, got ${res.status}: ${res.stderr}`);
    const out = JSON.parse(fs.readFileSync(path.join(reviewPhaseDir, 'recheck-g2.json'), 'utf8'));
    assert.equal(out.recheck.blocker_count, 2, `expected 2 blockers (g1 + g2), got ${out.recheck.blocker_count}`);
    const ids = out.recheck.results.map((r) => r.id).sort();
    assert.deepEqual(ids, ['f-g1', 'f-g2']);
  });
});
