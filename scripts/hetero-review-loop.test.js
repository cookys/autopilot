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

test('(g) recheck at g2 covers unresolved verified finding from g1 as well as g2 with per-finding head and fix range', () => {
  withTempRepo((ctx) => {
    const git = (args) => {
      const res = spawnSync('git', args, { cwd: ctx.dir, encoding: 'utf8' });
      if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
      return res.stdout.trim();
    };
    // g1Head: a.js has the g1 defect; b.js is clean v1
    fs.writeFileSync(path.join(ctx.dir, 'a.js'), 'const a = 1;\n');
    fs.writeFileSync(path.join(ctx.dir, 'b.js'), 'const b = 1;\n');
    git(['add', 'a.js', 'b.js']);
    git(['commit', '-m', 'g1']);
    const g1Head = git(['rev-parse', 'HEAD']);

    // g2Head: a.js is fixed here (between g1Head and g2Head, never touched after g2Head),
    // while b.js introduces the g2 defect; g2 dispositions omit a resolution for f-g1.
    fs.writeFileSync(path.join(ctx.dir, 'a.js'), 'const a = 2;\n');
    fs.writeFileSync(path.join(ctx.dir, 'b.js'), 'const b = 2;\n');
    git(['add', 'a.js', 'b.js']);
    git(['commit', '-m', 'g2']);
    const g2Head = git(['rev-parse', 'HEAD']);

    // repairedHead: fixes only b.js; a.js is untouched since g2Head so a broken g2Head..HEAD
    // diff would miss f-g1's repair hunk entirely.
    fs.writeFileSync(path.join(ctx.dir, 'b.js'), 'const b = 3;\n');
    git(['add', 'b.js']);
    git(['commit', '-m', 'repair']);
    const repairedHead = git(['rev-parse', 'HEAD']);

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

    const recordedArgsPath = path.join(ctx.dir, 'recheck-args.json');
    const recordedPromptPath = path.join(ctx.dir, 'recheck-prompt.md');
    const recheckStub = path.join(ctx.dir, 'recheck-stub.sh');
    fs.writeFileSync(recheckStub, [
      '#!/usr/bin/env node',
      'const fs = require("fs");',
      'const argv = process.argv.slice(2);',
      `fs.writeFileSync(${JSON.stringify(recordedArgsPath)}, JSON.stringify(argv));`,
      'const specIdx = argv.indexOf("--spec-file");',
      'if (specIdx === -1 || !argv[specIdx + 1]) process.exit(2);',
      'const prompt = fs.readFileSync(argv[specIdx + 1], "utf8");',
      `fs.writeFileSync(${JSON.stringify(recordedPromptPath)}, prompt);`,
      'const ids = [...prompt.matchAll(/<BLOCKER_[0-9a-f]+ id="([^"]+)">/g)].map((m) => m[1]);',
      'const answer = JSON.stringify({ results: ids.map((id) => ({ id, status: "fixed", reason: `verified ${id}` })) });',
      'process.stdout.write(JSON.stringify({ status: "reviewed", answer }) + "\\n");',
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
          AUTOPILOT_STATE_DIR: path.join(ctx.dir, '.state'),
        },
      }
    );
    assert.equal(res.status, 0, `expected recheck exit 0, got ${res.status}: ${res.stderr}`);

    const recordedArgs = JSON.parse(fs.readFileSync(recordedArgsPath, 'utf8'));
    assert.ok(recordedArgs.includes('--spec-file'), 'recheckStub must receive --spec-file');
    assert.ok(recordedArgs.includes('--raw-answer'), 'recheckStub must receive --raw-answer');

    const prompt = fs.readFileSync(recordedPromptPath, 'utf8');
    const blockOf = (id) => {
      const m = prompt.match(new RegExp(`<BLOCKER_[0-9a-f]+ id="${id}">([\\s\\S]*?)</BLOCKER_[0-9a-f]+>`));
      assert.ok(m, `dispatched recheck prompt must contain blocker block for ${id}`);
      return m[1];
    };
    const g1Block = blockOf('f-g1');
    const g2Block = blockOf('f-g2');

    assert.match(g1Block, /ORIGINATING GENERATION: g1/, 'f-g1 prompt block must record originating generation g1');
    assert.ok(g1Block.includes(`ORIGINATING HEAD: ${g1Head}`), `f-g1 prompt block must carry g1Head (${g1Head})`);
    assert.ok(g1Block.includes(`FIX RANGE: ${g1Head}..${repairedHead}`), `f-g1 prompt block must carry g1Head..repairedHead fix range`);
    assert.ok(!g1Block.includes(`ORIGINATING HEAD: ${g2Head}`), 'f-g1 prompt block must not carry g2Head');
    assert.ok(g1Block.includes('-const a = 1;') && g1Block.includes('+const a = 2;'), 'f-g1 prompt block must include repair hunk from g1Head..repairedHead');

    assert.match(g2Block, /ORIGINATING GENERATION: g2/, 'f-g2 prompt block must record originating generation g2');
    assert.ok(g2Block.includes(`ORIGINATING HEAD: ${g2Head}`), `f-g2 prompt block must carry g2Head (${g2Head})`);
    assert.ok(g2Block.includes(`FIX RANGE: ${g2Head}..${repairedHead}`), `f-g2 prompt block must carry g2Head..repairedHead fix range`);
    assert.ok(!g2Block.includes(`ORIGINATING HEAD: ${g1Head}`), 'f-g2 prompt block must not carry g1Head');
    assert.ok(g2Block.includes('-const b = 2;') && g2Block.includes('+const b = 3;'), 'f-g2 prompt block must include repair hunk from g2Head..repairedHead');
    assert.ok(!g2Block.includes('-const b = 1;'), 'f-g2 prompt block must diff from g2Head, not g1Head');

    const out = JSON.parse(fs.readFileSync(path.join(reviewPhaseDir, 'recheck-g2.json'), 'utf8'));
    assert.equal(out.verdict, 'SHIP-AS-IS');
    assert.equal(out.policy_reason, 'generation_cap_repair_recheck_passed');
    assert.equal(out.recheck.blocker_count, 2, `expected 2 blockers (g1 + g2), got ${out.recheck.blocker_count}`);
    const byId = Object.fromEntries(out.recheck.results.map((r) => [r.id, r]));
    assert.deepEqual(Object.keys(byId).sort(), ['f-g1', 'f-g2']);
    assert.equal(byId['f-g1'].from_generation, 1);
    assert.equal(byId['f-g1'].from_head, g1Head);
    assert.equal(byId['f-g1'].fix_range, `${g1Head}..${repairedHead}`);
    assert.equal(byId['f-g2'].from_generation, 2);
    assert.equal(byId['f-g2'].from_head, g2Head);
    assert.equal(byId['f-g2'].fix_range, `${g2Head}..${repairedHead}`);
  });
});

test('(h) recheck at g2 flags untouched g1 finding as not_fixed with g1 head and fix range', () => {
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

    // Repair only b.js; a.js is never touched after g1Head
    fs.writeFileSync(path.join(ctx.dir, 'b.js'), 'const b = 3;\n');
    git(['add', 'b.js']);
    git(['commit', '-m', 'repair']);
    const repairedHead = git(['rev-parse', 'HEAD']);

    const reviewPhaseDir = path.join(ctx.ledgerDir, 'review-p-h');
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
      schema_version: 1, phase: 'p-h', generation: 1,
      findings: [{ id: 'f-g1', disposition: 'verified', rationale: 'confirmed' }],
    }));
    fs.writeFileSync(path.join(reviewPhaseDir, 'g2', 'findings.json'), JSON.stringify({
      findings: [{ id: 'f-g2', severity: 'Major', class: 'bug', class_sites: ['b.js:1'], text: 'g2 bug in b.js' }],
    }));
    fs.writeFileSync(path.join(reviewPhaseDir, 'g2', 'dispositions.json'), JSON.stringify({
      schema_version: 1, phase: 'p-h', generation: 2,
      findings: [{ id: 'f-g2', disposition: 'verified', rationale: 'confirmed' }],
      resolutions: [],
    }));

    const recheckStub = path.join(ctx.dir, 'recheck-stub-h.sh');
    fs.writeFileSync(recheckStub, [
      '#!/usr/bin/env node',
      'const fs = require("fs");',
      'const argv = process.argv.slice(2);',
      'const specIdx = argv.indexOf("--spec-file");',
      'const prompt = fs.readFileSync(argv[specIdx + 1], "utf8");',
      'const ids = [...prompt.matchAll(/<BLOCKER_[0-9a-f]+ id="([^"]+)">/g)].map((m) => m[1]);',
      'const answer = JSON.stringify({ results: ids.map((id) => ({ id, status: "fixed", reason: `verified ${id}` })) });',
      'process.stdout.write(JSON.stringify({ status: "reviewed", answer }) + "\\n");',
      '',
    ].join('\n'));
    fs.chmodSync(recheckStub, 0o755);

    const res = spawnSync(
      process.execPath,
      [
        LOOP_SCRIPT,
        'recheck',
        '--phase', 'p-h',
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
          AUTOPILOT_STATE_DIR: path.join(ctx.dir, '.state'),
        },
      }
    );
    assert.equal(res.status, 0, `expected recheck exit 0, got ${res.status}: ${res.stderr}`);
    const out = JSON.parse(fs.readFileSync(path.join(reviewPhaseDir, 'recheck-g2.json'), 'utf8'));
    assert.equal(out.verdict, 'FIX-THEN-SHIP');
    assert.equal(out.policy_reason, 'generation_cap_requires_depth_0_adjudication');
    assert.deepEqual(out.recheck.not_fixed_ids, ['f-g1']);
    assert.equal(out.findings.length, 1);
    assert.equal(out.findings[0].id, 'f-g1');
    assert.equal(out.findings[0].from_generation, 1);
    assert.equal(out.findings[0].from_head, g1Head);
    assert.equal(out.findings[0].fix_range, `${g1Head}..${repairedHead}`);
  });
});

// Rule 1 (review convergence guards): a blocking severity (Critical/Major) finding without an
// attachable failure_scenario is demoted to a note AT ADMISSION — it never triggers a fix round
// (verdict FIX-THEN-SHIP with a hands-brief) and never counts as an open blocking finding. One
// WITH a failure_scenario stays blocking. Negative control: with the admission-site wiring removed
// the no-scenario case below flips to FIX-THEN-SHIP (red).
test('(i) Major without failure_scenario is a note (no fix round); Major with one stays blocking', () => {
  withTempRepo((ctx) => {
    const runCase = (name, findings) => {
      const dispatchStub = writeFindingsDispatchStub(ctx.dir, name, findings);
      const res = runCollect({
        ...ctx,
        dispatchStub,
        phase: `p-${name}`,
        extraArgs: ['--seats', 'gpt-m1/low@codex', '--ledger', ctx.ledgerDir],
      });
      assert.equal(res.status, 0, `expected collect exit 0, got ${res.status}: ${res.stderr}`);
      const collected = JSON.parse(fs.readFileSync(path.join(ctx.ledgerDir, `review-p-${name}`, 'g1', 'findings.json'), 'utf8')).findings;
      const dispositionsPath = path.join(ctx.dir, `dispositions-${name}.json`);
      fs.writeFileSync(dispositionsPath, JSON.stringify({
        schema_version: 1,
        phase: `p-${name}`,
        generation: 1,
        findings: collected.map((f) => ({ id: f.id, disposition: 'verified', rationale: 'verified in sandbox test' })),
      }));
      const fin = runFinalize({ dir: ctx.dir, ledgerDir: ctx.ledgerDir, phase: `p-${name}`, dispositionsPath });
      assert.equal(fin.status, 0, `expected finalize exit 0, got ${fin.status}: ${fin.stderr}`);
      const receipt = JSON.parse(fs.readFileSync(path.join(ctx.ledgerDir, `receipt-p-${name}.json`), 'utf8'));
      return { collected, receipt };
    };

    // No failure_scenario: demoted to a note at admission -> SHIP-AS-IS, no hands-brief.
    const noScenario = runCase('i-noscenario', [
      { class: 'logic-drift', class_sites: ['a.js:1'], severity: 'Major', text: 'Major claim with no failure scenario' },
    ]);
    // The behavioural contract first (negative control: without the admission wiring the verdict
    // below flips to FIX-THEN-SHIP and this assertion is the red one).
    assert.equal(noScenario.receipt.verdict, 'SHIP-AS-IS', `a Major without failure_scenario must not trigger a fix round, got ${noScenario.receipt.verdict}`);
    assert.equal(fs.existsSync(path.join(ctx.ledgerDir, 'review-p-i-noscenario', 'g1', 'hands-brief.md')), false, 'no hands-brief on a converged verdict');
    assert.equal(noScenario.receipt.open_findings.every((f) => f.severity !== 'Major' && f.severity !== 'Critical'), true,
      `a demoted note is not an open blocking finding, got ${JSON.stringify(noScenario.receipt.open_findings)}`);
    assert.equal(noScenario.collected.length, 1);
    assert.equal(noScenario.collected[0].severity, 'Minor', `demoted finding must be recorded as Minor, got ${noScenario.collected[0].severity}`);
    assert.equal(noScenario.collected[0].demoted_to_note, true, 'demoted finding must carry demoted_to_note');
    assert.equal(noScenario.collected[0].demotion_reason, 'no_reachable_scenario', 'demoted finding must carry the no_reachable_scenario reason');

    // With failure_scenario: stays Major -> FIX-THEN-SHIP with a hands-brief and one open finding.
    const withScenario = runCase('i-scenario', [
      { class: 'logic-drift', class_sites: ['a.js:1'], severity: 'Major', failure_scenario: 'empty input list -> uncaught TypeError', text: 'Major claim with an attachable failure scenario' },
    ]);
    assert.equal(withScenario.receipt.verdict, 'FIX-THEN-SHIP', `a Major with failure_scenario must trigger a fix round, got ${withScenario.receipt.verdict}`);
    assert.equal(fs.existsSync(path.join(ctx.ledgerDir, 'review-p-i-scenario', 'g1', 'hands-brief.md')), true, 'hands-brief on a blocking verdict');
    assert.equal(withScenario.receipt.open_findings.length, 1, `the blocking finding rides in open_findings, got ${withScenario.receipt.open_findings.length}`);
    assert.equal(withScenario.collected.length, 1);
    assert.equal(withScenario.collected[0].severity, 'Major', `a Major with failure_scenario stays blocking, got ${withScenario.collected[0].severity}`);
    assert.equal(withScenario.collected[0].demoted_to_note, undefined, 'an attached finding is not marked demoted');
  });
});

// The severity default is resolved BEFORE the admission demotion: a structured finding with no
// failure_scenario and an omitted or non-canonical severity defaults to the conservative Major and
// must still be demoted to a note. Negative control: with the default resolved after demotion (the
// pre-fix order) demoteNoScenario sees the non-canonical severity, isBlockingSeverity is false, the
// finding stays undemoted, and the later fallback records severity 'Major' WITHOUT demoted_to_note —
// the verdict assertions below flip to FIX-THEN-SHIP (red).
test('(j) Major-default without failure_scenario (omitted or non-canonical severity) is a note, not an unattached blocker', () => {
  withTempRepo((ctx) => {
    const runCase = (name, findings) => {
      const dispatchStub = writeFindingsDispatchStub(ctx.dir, name, findings);
      const res = runCollect({
        ...ctx,
        dispatchStub,
        phase: `p-${name}`,
        extraArgs: ['--seats', 'gpt-m1/low@codex', '--ledger', ctx.ledgerDir],
      });
      assert.equal(res.status, 0, `expected collect exit 0, got ${res.status}: ${res.stderr}`);
      const collected = JSON.parse(fs.readFileSync(path.join(ctx.ledgerDir, `review-p-${name}`, 'g1', 'findings.json'), 'utf8')).findings;
      const dispositionsPath = path.join(ctx.dir, `dispositions-${name}.json`);
      fs.writeFileSync(dispositionsPath, JSON.stringify({
        schema_version: 1,
        phase: `p-${name}`,
        generation: 1,
        findings: collected.map((f) => ({ id: f.id, disposition: 'verified', rationale: 'verified in sandbox test' })),
      }));
      const fin = runFinalize({ dir: ctx.dir, ledgerDir: ctx.ledgerDir, phase: `p-${name}`, dispositionsPath });
      assert.equal(fin.status, 0, `expected finalize exit 0, got ${fin.status}: ${fin.stderr}`);
      const receipt = JSON.parse(fs.readFileSync(path.join(ctx.ledgerDir, `receipt-p-${name}.json`), 'utf8'));
      return { collected, receipt };
    };

    // Severity omitted (undefined in the seat JSON): the fallback default Major is blocking, so the
    // no-scenario rule must demote it at admission.
    const omitted = runCase('j-omitted', [
      { class: 'logic-drift', class_sites: ['a.js:1'], text: 'Claim with no severity and no failure scenario' },
    ]);
    // The behavioural contract first (negative control: with the pre-fix order the verdict below
    // flips to FIX-THEN-SHIP and these assertions are the red ones).
    assert.equal(omitted.receipt.verdict, 'SHIP-AS-IS', `a default-severity Major without failure_scenario must not trigger a fix round, got ${omitted.receipt.verdict}`);
    assert.equal(fs.existsSync(path.join(ctx.ledgerDir, 'review-p-j-omitted', 'g1', 'hands-brief.md')), false, 'no hands-brief on a converged verdict');
    assert.equal(omitted.collected.length, 1);
    assert.equal(omitted.collected[0].severity, 'Minor', `the demoted default-major must be recorded as Minor, got ${omitted.collected[0].severity}`);
    assert.equal(omitted.collected[0].demoted_to_note, true, 'the demoted default-major must carry demoted_to_note');
    assert.equal(omitted.collected[0].demotion_reason, 'no_reachable_scenario', 'the demoted default-major must carry the no_reachable_scenario reason');

    // Non-canonical severity ('major', wrong case): same gate — it defaults to Major, so a finding
    // without a failure_scenario is demoted, never filed as an unattached Major.
    const nonCanonical = runCase('j-noncanonical', [
      { class: 'logic-drift', class_sites: ['a.js:1'], severity: 'major', text: 'Claim with a misspelled severity and no failure scenario' },
    ]);
    assert.equal(nonCanonical.receipt.verdict, 'SHIP-AS-IS', `a non-canonical-severity Major without failure_scenario must not trigger a fix round, got ${nonCanonical.receipt.verdict}`);
    assert.equal(fs.existsSync(path.join(ctx.ledgerDir, 'review-p-j-noncanonical', 'g1', 'hands-brief.md')), false, 'no hands-brief on a converged verdict');
    assert.equal(nonCanonical.collected.length, 1);
    assert.equal(nonCanonical.collected[0].severity, 'Minor', `the demoted non-canonical-severity finding must be recorded as Minor, got ${nonCanonical.collected[0].severity}`);
    assert.equal(nonCanonical.collected[0].demoted_to_note, true, 'the demoted non-canonical-severity finding must carry demoted_to_note');
    assert.equal(nonCanonical.collected[0].demotion_reason, 'no_reachable_scenario', 'the demoted non-canonical-severity finding must carry the no_reachable_scenario reason');
  });
});
