// fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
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

    // The collect path asks the fleet about the task; a real id goes stale once its task closes.
    // A stub fleet binary keeps the test off the real fleet.
    const fleetStub = path.join(dir, 'fleet-stub.sh');
    fs.writeFileSync(fleetStub, '#!/usr/bin/env bash\necho \'{"status":"open"}\'\n');
    fs.chmodSync(fleetStub, 0o755);

    // Guard against the cap follow-up dispatch reaching the real fleet: every test env that does
    // not set AUTOPILOT_FLEET_BIN itself points it here, and the stub fails loudly if ever called.
    const fleetGuardStub = path.join(dir, 'fleet-guard-stub.sh');
    fs.writeFileSync(fleetGuardStub, [
      '#!/usr/bin/env bash',
      'echo "fleet-guard-stub: unexpected fleet call in test env: $*" >&2',
      'exit 97',
      '',
    ].join('\n'));
    fs.chmodSync(fleetGuardStub, 0o755);

    return fn({ dir, baseSha, ledgerDir, dispatchStub, fleetStub, fleetGuardStub });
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
  return writeReviewStub(dir, name, findings);
}

// Same as writeFindingsDispatchStub but the seat verdict is passed through: a SHIP-AS-IS seat
// response with blocking findings exercises the cap demotion at finalize (test (k)), where the
// verdict must come from the re-derived state, not the seat's opinion.
function writeReviewStub(dir, name, findings, verdict = 'FIX-THEN-SHIP') {
  const review = {
    status: 'reviewed',
    verdict,
    findings: JSON.stringify({ findings }),
  };
  const stub = path.join(dir, `dispatch-stub-${name}.sh`);
  fs.writeFileSync(stub, `#!/usr/bin/env bash\nprintf '%s\\n' '${JSON.stringify(review)}'\n`);
  fs.chmodSync(stub, 0o755);
  return stub;
}

// Seat payload whose findings field is class-contract text and whose
// findings_list is the string-array split of that text (the live seat shape).
function writeStringFindingsDispatchStub(dir, name, findingsText, verdict = 'FIX-THEN-SHIP') {
  const findings_list = findingsText.split(/\n(?=🟠 |🔴 |🟡 |🔵 |Major |Critical )/).filter(Boolean);
  const review = {
    status: 'reviewed',
    verdict,
    findings: findingsText,
    findings_list,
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

// Rule 1 (review convergence guards): a blocking severity (Critical/Major) finding whose
// failure_scenario is present and empty is demoted to a note AT ADMISSION. A missing field is
// not unreachability: the Major stays blocking, scenario_missing is recorded, and the chair
// judges. One WITH a reachable failure_scenario stays blocking. Negative control: treat a
// missing field as no_reachable_scenario and the missing-field case below flips to SHIP-AS-IS.
test('(i) Major with missing failure_scenario stays blocking; explicit empty demotes; attached scenario stays blocking', () => {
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

    // Missing failure_scenario: keep Major, mark scenario_missing, chair judges -> FIX-THEN-SHIP.
    const missingScenario = runCase('i-noscenario', [
      { class: 'logic-drift', class_sites: ['a.js:1'], severity: 'Major', text: 'Major claim with no failure scenario field' },
    ]);
    assert.equal(missingScenario.receipt.verdict, 'FIX-THEN-SHIP', `a Major with a missing failure_scenario must stay blocking, got ${missingScenario.receipt.verdict}`);
    assert.equal(fs.existsSync(path.join(ctx.ledgerDir, 'review-p-i-noscenario', 'g1', 'hands-brief.md')), true, 'hands-brief on a blocking verdict');
    assert.equal(missingScenario.collected.length, 1);
    assert.equal(missingScenario.collected[0].severity, 'Major', `missing field keeps Major, got ${missingScenario.collected[0].severity}`);
    assert.equal(missingScenario.collected[0].scenario_missing, true, 'missing field is marked scenario_missing for the chair');
    assert.equal(missingScenario.collected[0].demoted_to_note, undefined, 'missing field is not demoted');

    // Explicitly empty failure_scenario: demoted to a note at admission -> SHIP-AS-IS.
    const emptyScenario = runCase('i-emptyscenario', [
      { class: 'logic-drift', class_sites: ['a.js:1'], severity: 'Major', failure_scenario: '', text: 'Major claim with an explicitly empty failure scenario' },
    ]);
    assert.equal(emptyScenario.receipt.verdict, 'SHIP-AS-IS', `a Major with an explicit empty failure_scenario must not trigger a fix round, got ${emptyScenario.receipt.verdict}`);
    assert.equal(fs.existsSync(path.join(ctx.ledgerDir, 'review-p-i-emptyscenario', 'g1', 'hands-brief.md')), false, 'no hands-brief on a converged verdict');
    assert.equal(emptyScenario.receipt.open_findings.every((f) => f.severity !== 'Major' && f.severity !== 'Critical'), true,
      `a demoted note is not an open blocking finding, got ${JSON.stringify(emptyScenario.receipt.open_findings)}`);
    assert.equal(emptyScenario.collected.length, 1);
    assert.equal(emptyScenario.collected[0].severity, 'Minor', `demoted finding must be recorded as Minor, got ${emptyScenario.collected[0].severity}`);
    assert.equal(emptyScenario.collected[0].demoted_to_note, true, 'demoted finding must carry demoted_to_note');
    assert.equal(emptyScenario.collected[0].demotion_reason, 'no_reachable_scenario', 'demoted finding must carry the no_reachable_scenario reason');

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

// Replacement for the deleted "Major with no failure_scenario demotes to a note"
// assertion: a missing field is scenario_missing and stays MUST-FIX. String
// findings_list items parse failure_scenario= from the text; an unreachable
// parsed value demotes, and a string with no marker stays scenario_missing.
test('(i-str) string findings_list: unreachable failure_scenario= is a note; no marker is scenario_missing MUST-FIX', () => {
  withTempRepo((ctx) => {
    const runTextCase = (name, findingsText) => {
      const dispatchStub = writeStringFindingsDispatchStub(ctx.dir, name, findingsText);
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

    const unreachable = runTextCase('i-str-empty', [
      '🟠 [str-empty] MUST-FIX real defect',
      'class: logic-drift',
      'class_sites: a.js:1',
      'failure_scenario=',
    ].join('\n'));
    assert.equal(unreachable.receipt.verdict, 'SHIP-AS-IS', `string with unreachable failure_scenario= must not trigger a fix round, got ${unreachable.receipt.verdict}`);
    assert.equal(unreachable.collected.length, 1);
    assert.equal(unreachable.collected[0].severity, 'Minor');
    assert.equal(unreachable.collected[0].demoted_to_note, true);
    assert.equal(unreachable.collected[0].demotion_reason, 'no_reachable_scenario');

    const missing = runTextCase('i-str-missing', [
      '🟠 [str-missing] MUST-FIX real defect',
      'class: logic-drift',
      'class_sites: a.js:1',
    ].join('\n'));
    assert.equal(missing.receipt.verdict, 'FIX-THEN-SHIP', `string with no scenario marker must stay MUST-FIX, got ${missing.receipt.verdict}`);
    assert.equal(missing.collected.length, 1);
    assert.equal(missing.collected[0].severity, 'Major');
    assert.equal(missing.collected[0].scenario_missing, true, 'no field and no marker is scenario_missing');
    assert.equal(missing.collected[0].demoted_to_note, undefined);
  });
});

// The severity default is resolved BEFORE the admission demotion: a structured finding with an
// explicitly empty failure_scenario and an omitted or non-canonical severity defaults to the
// conservative Major and must still be demoted to a note. Negative control: with the default
// resolved after demotion (the pre-fix order) demoteNoScenario sees the non-canonical severity,
// isBlockingSeverity is false, the finding stays undemoted, and the later fallback records
// severity 'Major' WITHOUT demoted_to_note — the verdict assertions below flip to FIX-THEN-SHIP.
test('(j) Major-default with explicit empty failure_scenario (omitted or non-canonical severity) is a note, not an unattached blocker', () => {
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
    // explicit-empty scenario rule must demote it at admission.
    const omitted = runCase('j-omitted', [
      { class: 'logic-drift', class_sites: ['a.js:1'], failure_scenario: '', text: 'Claim with no severity and an empty failure scenario' },
    ]);
    // The behavioural contract first (negative control: with the pre-fix order the verdict below
    // flips to FIX-THEN-SHIP and these assertions are the red ones).
    assert.equal(omitted.receipt.verdict, 'SHIP-AS-IS', `a default-severity Major with an empty failure_scenario must not trigger a fix round, got ${omitted.receipt.verdict}`);
    assert.equal(fs.existsSync(path.join(ctx.ledgerDir, 'review-p-j-omitted', 'g1', 'hands-brief.md')), false, 'no hands-brief on a converged verdict');
    assert.equal(omitted.collected.length, 1);
    assert.equal(omitted.collected[0].severity, 'Minor', `the demoted default-major must be recorded as Minor, got ${omitted.collected[0].severity}`);
    assert.equal(omitted.collected[0].demoted_to_note, true, 'the demoted default-major must carry demoted_to_note');
    assert.equal(omitted.collected[0].demotion_reason, 'no_reachable_scenario', 'the demoted default-major must carry the no_reachable_scenario reason');

    // Non-canonical severity ('major', wrong case): same gate — it defaults to Major, so a finding
    // without a failure_scenario is demoted, never filed as an unattached Major.
    const nonCanonical = runCase('j-noncanonical', [
      { class: 'logic-drift', class_sites: ['a.js:1'], severity: 'major', failure_scenario: '', text: 'Claim with a misspelled severity and an empty failure scenario' },
    ]);
    assert.equal(nonCanonical.receipt.verdict, 'SHIP-AS-IS', `a non-canonical-severity Major with an empty failure_scenario must not trigger a fix round, got ${nonCanonical.receipt.verdict}`);
    assert.equal(fs.existsSync(path.join(ctx.ledgerDir, 'review-p-j-noncanonical', 'g1', 'hands-brief.md')), false, 'no hands-brief on a converged verdict');
    assert.equal(nonCanonical.collected.length, 1);
    assert.equal(nonCanonical.collected[0].severity, 'Minor', `the demoted non-canonical-severity finding must be recorded as Minor, got ${nonCanonical.collected[0].severity}`);
    assert.equal(nonCanonical.collected[0].demoted_to_note, true, 'the demoted non-canonical-severity finding must carry demoted_to_note');
    assert.equal(nonCanonical.collected[0].demotion_reason, 'no_reachable_scenario', 'the demoted non-canonical-severity finding must carry the no_reachable_scenario reason');
  });
});

// depth0-R (PM ruling 01M9SS39Q6 item 3), end to end through finalize: at the generation cap the
// remaining blockers that are test-coverage shaped or name no reachable scenario are auto-demoted
// to notes (verdict SHIP-AS-IS, no hands-brief) and a follow-up ticket draft JSON is written; a
// blocker WITH a written reachable scenario (product defect) still blocks (FIX-THEN-SHIP, draft
// absent). review astra D0R premature-coverage-demotion: the coverage finding enters g2 at
// admission UNDEMOTED (still Major — the coverage demotion is gated on the cap, and admission at
// g2 IS the cap, but the collected snapshot must show the finding as the seat wrote it), so the
// cap block — not the admission demotion — is what makes it a note.
// Negative controls: (1) remove the cap-demote block in handleFinalize and the demoted case's
// verdict flips to FIX-THEN-SHIP (red) with no draft file; (2) restore the pre-fix admission
// demotion (coverage demotes at any generation) and the collected-severity assertion turns red.
// Test seam for the cap follow-up fleet dispatch (ticket 01M9SS60WJ): the real `fleet` binary must
// never be called from a test. AUTOPILOT_FLEET_BIN points every dispatch call at a stub that records
// its argv (one JSON line per call) and replays a canned outcome.
function writeFleetDispatchStub(logPath, { taskId = '01J9SS60WJ3AHRZ6DMV29GQY5C', rc = 0 } = {}) {
  const dir = path.dirname(logPath);
  fs.mkdirSync(dir, { recursive: true });
  const stub = path.join(dir, 'fleet-dispatch-stub.sh');
  fs.writeFileSync(stub, [
    '#!/usr/bin/env bash',
    // One JSON line per call: the argv the dispatch was made with.
    `printf '%s\\n' "$(node -e 'process.stdout.write(JSON.stringify({argv: process.argv.slice(1)}))' "$@")" >> ${JSON.stringify(logPath)}`,
    // Success: the JSON the real fleet prints — message_id (26-char) is the created task id.
    `if [ "${rc}" -eq 0 ]; then printf '%s\\n' '${JSON.stringify({ ok: true, message_id: taskId })}'; exit 0; fi`,
    'echo "stub fleet refused the dispatch" >&2',
    `exit ${rc}`,
    '',
  ].join('\n'));
  fs.chmodSync(stub, 0o755);
  return { stub, logPath, taskId };
}

// Same as writeFleetDispatchStub but the canned success output is overridden verbatim (the mixed-ID
// regression feeds the pre-fix output shape: `created: T-42` plus the parent ULID, no message_id).
function writeFleetDispatchStubRaw(logPath, stdoutText, { rc = 0 } = {}) {
  const dir = path.dirname(logPath);
  fs.mkdirSync(dir, { recursive: true });
  const stub = path.join(dir, 'fleet-dispatch-stub.sh');
  fs.writeFileSync(stub, [
    '#!/usr/bin/env bash',
    // One JSON line per call: the argv the dispatch was made with.
    `printf '%s\\n' "$(node -e 'process.stdout.write(JSON.stringify({argv: process.argv.slice(1)}))' "$@")" >> ${JSON.stringify(logPath)}`,
    `if [ "${rc}" -eq 0 ]; then printf '%b\\n' ${JSON.stringify(stdoutText)}; exit 0; fi`,
    'echo "stub fleet refused the dispatch" >&2',
    `exit ${rc}`,
    '',
  ].join('\n'));
  fs.chmodSync(stub, 0o755);
  return { stub, logPath };
}

function readFleetDispatchCalls(logPath) {
  if (!fs.existsSync(logPath)) return [];
  return fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

// fleet dispatch success replies with JSON whose message_id (26-char) IS the new task id.
const FLEET_DISPATCH_TASK_ID = '01J9SS60WJ3AHRZ6DMV29GQY5C';
function fleetDispatchSuccessStdout(taskId = FLEET_DISPATCH_TASK_ID) {
  return JSON.stringify({ ok: true, message_id: taskId });
}

// Same two-generation cap case as test (k), but with the follow-up fleet dispatch seams set so the
// stub records every `fleet dispatch` call. The stub and its call log live INSIDE the per-test temp
// repo (os.tmpdir() paths would let concurrent test runs overwrite each other's log and exit
// status), and the recorded calls are read before withTempRepo cleans up. Returns the receipt plus
// the recorded calls.
function runCapFleetCase(phase, { rc = 0, stdoutText = null } = {}) {
  return withTempRepo((ctx) => {
    const logPath = path.join(ctx.dir, `hrl-fleet-${phase}.jsonl`);
    const fleet = stdoutText === null
      ? writeFleetDispatchStub(logPath, { taskId: FLEET_DISPATCH_TASK_ID, rc })
      : writeFleetDispatchStubRaw(logPath, stdoutText, { rc });
    const g1Findings = [{ class: 'logic-drift', class_sites: ['file.txt:1'], severity: 'Minor', text: 'style note in file.txt' }];
    fs.mkdirSync(path.join(ctx.ledgerDir, `review-${phase}`), { recursive: true });
    fs.writeFileSync(path.join(ctx.ledgerDir, `review-${phase}`, 'class-scan.json'), JSON.stringify({
      class_scan: [{ class: 'logic-drift', sites: [{ site: 'file.txt:1', test: 'file.test.js' }] }],
    }));
    const baseEnv = {
      ...process.env,
      AUTOPILOT_STATE_DIR: path.join(ctx.dir, '.state'),
      FLEET_BIN: ctx.fleetStub,
      AUTOPILOT_FLEET_BIN: fleet.stub,
      AUTOPILOT_FLEET_TASK: '01M80G8NR1KYG7ZVK5KJA80YX3',
      // Deterministic seat address for the follow-up dispatch (to=本席); the session fallback
      // would reach the real fleet, so the test always sets it explicitly.
      FLEET_ADDRESS: 'ns/host/cap-followup--claude',
    };
    const g1Stub = writeFindingsDispatchStub(ctx.dir, `kf-${phase}-g1`, g1Findings);
    const g1Collect = spawnSync(
      process.execPath,
      [
        LOOP_SCRIPT, 'collect',
        '--phase', phase, '--generation', '1', '--branch', 'HEAD',
        '--phase-base', ctx.baseSha, '--repo-root', ctx.dir, '--ledger', ctx.ledgerDir,
        '--implementer-engine', 'claude-sonnet-4-6',
        '--fleet-task', '01M80G8NR1KYG7ZVK5KJA80YX3',
        '--seats', 'gpt-m1/low@codex',
      ],
      { cwd: ctx.dir, encoding: 'utf8', env: { ...baseEnv, AUTOPILOT_DISPATCH_REVIEW_SCRIPT: g1Stub } },
    );
    assert.equal(g1Collect.status, 0, `expected g1 collect exit 0, got ${g1Collect.status}: ${g1Collect.stderr}`);
    const g1Dispositions = path.join(ctx.dir, `dispositions-${phase}-g1.json`);
    const g1Collected = JSON.parse(fs.readFileSync(path.join(ctx.ledgerDir, `review-${phase}`, 'g1', 'findings.json'), 'utf8')).findings;
    fs.writeFileSync(g1Dispositions, JSON.stringify({
      schema_version: 1, phase, generation: 1,
      findings: g1Collected.map((f) => ({ id: f.id, disposition: 'deferred', rationale: 'deferred in sandbox test' })),
    }));
    const g1Finalize = spawnSync(
      process.execPath,
      [
        LOOP_SCRIPT, 'finalize',
        '--phase', phase, '--generation', '1', '--dispositions', g1Dispositions,
        '--repo-root', ctx.dir, '--ledger', ctx.ledgerDir,
      ],
      { cwd: ctx.dir, encoding: 'utf8', env: baseEnv },
    );
    assert.equal(g1Finalize.status, 0, `expected g1 finalize exit 0, got ${g1Finalize.status}: ${g1Finalize.stderr}`);

    // Generation 2 (the cap): a coverage-class blocker with a written scenario — demoted at the cap.
    fs.writeFileSync(path.join(ctx.dir, `g2-${phase}.js`), 'const g2 = 1;\n');
    const gitArgs = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false'];
    assert.equal(spawnSync('git', [...gitArgs, 'add', `g2-${phase}.js`], { cwd: ctx.dir, encoding: 'utf8' }).status, 0);
    assert.equal(spawnSync('git', [...gitArgs, 'commit', '-m', `g2 work ${phase}`], { cwd: ctx.dir, encoding: 'utf8' }).status, 0);

    const g2Stub = writeReviewStub(ctx.dir, `kf-${phase}-g2`, [
      { class: 'test-coverage', class_sites: ['c.js:1'], severity: 'Major', failure_scenario: 'input X -> wrong result', text: 'coverage gap in c.js' },
    ], 'FIX-THEN-SHIP');
    const g2Collect = spawnSync(
      process.execPath,
      [
        LOOP_SCRIPT, 'collect',
        '--phase', phase, '--generation', '2', '--branch', 'HEAD',
        '--repo-root', ctx.dir, '--ledger', ctx.ledgerDir,
        '--implementer-engine', 'claude-sonnet-4-6',
        '--fleet-task', '01M80G8NR1KYG7ZVK5KJA80YX3',
        '--seats', 'gpt-m1/low@codex',
      ],
      { cwd: ctx.dir, encoding: 'utf8', env: { ...baseEnv, AUTOPILOT_DISPATCH_REVIEW_SCRIPT: g2Stub } },
    );
    assert.equal(g2Collect.status, 0, `expected g2 collect exit 0, got ${g2Collect.status}: ${g2Collect.stderr}`);
    const g2Collected = JSON.parse(fs.readFileSync(path.join(ctx.ledgerDir, `review-${phase}`, 'g2', 'findings.json'), 'utf8')).findings;
    const g2Dispositions = path.join(ctx.dir, `dispositions-${phase}-g2.json`);
    fs.writeFileSync(g2Dispositions, JSON.stringify({
      schema_version: 1, phase, generation: 2,
      findings: g2Collected.map((f) => ({ id: f.id, disposition: 'verified', rationale: 'verified in sandbox test' })),
    }));
    const fin2 = spawnSync(
      process.execPath,
      [
        LOOP_SCRIPT, 'finalize',
        '--phase', phase, '--generation', '2', '--dispositions', g2Dispositions,
        '--repo-root', ctx.dir, '--ledger', ctx.ledgerDir,
      ],
      { cwd: ctx.dir, encoding: 'utf8', env: baseEnv },
    );
    assert.equal(fin2.status, 0, `expected g2 finalize exit 0, got ${fin2.status}: ${fin2.stderr}`);
    const receipt = JSON.parse(fs.readFileSync(path.join(ctx.ledgerDir, `receipt-${phase}.json`), 'utf8'));
    return { receipt, calls: readFleetDispatchCalls(logPath), logPath };
  });
}

test('(l) cap follow-up: at the cap with a demoted blocker the fake fleet is called once with parent and the blocker text, and the receipt records the ticket id', () => {
  const { receipt, calls } = runCapFleetCase('l-followup');
  assert.equal(receipt.verdict, 'SHIP-AS-IS', `the demoted case must still converge, got ${receipt.verdict}`);
  assert.equal(calls.length, 1, `expected exactly one fake fleet dispatch call, got ${calls.length}`);
  const [call] = calls;
  assert.equal(call.argv[0], 'dispatch', `the first argv must be the dispatch subcommand, got ${JSON.stringify(call.argv)}`);
  assert.ok(call.argv.includes('--parent'), `the dispatch args must carry --parent: ${JSON.stringify(call.argv)}`);
  const parentIdx = call.argv.indexOf('--parent');
  assert.equal(call.argv[parentIdx + 1], '01M80G8NR1KYG7ZVK5KJA80YX3',
    `the parent must be the original task id, got ${call.argv[parentIdx + 1]}`);
  const taskText = call.argv.join(' ');
  assert.ok(taskText.includes('coverage gap in c.js'), `the dispatch task text must carry the demoted blocker's original text: ${taskText}`);
  assert.ok(taskText.includes('input X -> wrong result'), `the dispatch task text must carry the blocker's failure scenario: ${taskText}`);
  assert.ok(call.argv.includes('--size'), 'the dispatch args must carry --size');
  const sizeIdx = call.argv.indexOf('--size');
  assert.equal(call.argv[sizeIdx + 1], 'S', `the follow-up ticket size must be S, got ${call.argv[sizeIdx + 1]}`);
  assert.equal(receipt.cap_followup_ticket_id, '01J9SS60WJ3AHRZ6DMV29GQY5C',
    `the receipt must record the created ticket id, got ${JSON.stringify(receipt.cap_followup_ticket_id)}`);
  assert.equal(receipt.cap_followup_error, undefined, 'a successful open must not record an error');
});

test('(m) cap follow-up: no demotion at the cap means no fleet dispatch call at all', () => {
  // A reachable-scenario product defect keeps blocking: no draft, no follow-up ticket.
  const phase = 'm-nofleet';
  withTempRepo((ctx) => {
    const logPath = path.join(ctx.dir, `hrl-fleet-${phase}.jsonl`);
    const fleet = writeFleetDispatchStub(logPath);
    const g1Findings = [{ class: 'logic-drift', class_sites: ['file.txt:1'], severity: 'Minor', text: 'style note in file.txt' }];
    fs.mkdirSync(path.join(ctx.ledgerDir, `review-${phase}`), { recursive: true });
    fs.writeFileSync(path.join(ctx.ledgerDir, `review-${phase}`, 'class-scan.json'), JSON.stringify({
      class_scan: [{ class: 'logic-drift', sites: [{ site: 'file.txt:1', test: 'file.test.js' }] }],
    }));
    const baseEnv = {
      ...process.env,
      AUTOPILOT_STATE_DIR: path.join(ctx.dir, '.state'),
      FLEET_BIN: ctx.fleetStub,
      AUTOPILOT_FLEET_BIN: fleet.stub,
      AUTOPILOT_FLEET_TASK: '01M80G8NR1KYG7ZVK5KJA80YX3',
      // Deterministic seat address for the follow-up dispatch (to=本席); the session fallback
      // would reach the real fleet, so the test always sets it explicitly.
      FLEET_ADDRESS: 'ns/host/cap-followup--claude',
    };
    const g1Stub = writeFindingsDispatchStub(ctx.dir, `m-${phase}-g1`, g1Findings);
    const g1Collect = spawnSync(
      process.execPath,
      [
        LOOP_SCRIPT, 'collect',
        '--phase', phase, '--generation', '1', '--branch', 'HEAD',
        '--phase-base', ctx.baseSha, '--repo-root', ctx.dir, '--ledger', ctx.ledgerDir,
        '--implementer-engine', 'claude-sonnet-4-6',
        '--fleet-task', '01M80G8NR1KYG7ZVK5KJA80YX3',
        '--seats', 'gpt-m1/low@codex',
      ],
      { cwd: ctx.dir, encoding: 'utf8', env: { ...baseEnv, AUTOPILOT_DISPATCH_REVIEW_SCRIPT: g1Stub } },
    );
    assert.equal(g1Collect.status, 0, `expected g1 collect exit 0, got ${g1Collect.status}: ${g1Collect.stderr}`);
    const g1Dispositions = path.join(ctx.dir, `dispositions-${phase}-g1.json`);
    const g1Collected = JSON.parse(fs.readFileSync(path.join(ctx.ledgerDir, `review-${phase}`, 'g1', 'findings.json'), 'utf8')).findings;
    fs.writeFileSync(g1Dispositions, JSON.stringify({
      schema_version: 1, phase, generation: 1,
      findings: g1Collected.map((f) => ({ id: f.id, disposition: 'deferred', rationale: 'deferred in sandbox test' })),
    }));
    const g1Finalize = spawnSync(
      process.execPath,
      [
        LOOP_SCRIPT, 'finalize',
        '--phase', phase, '--generation', '1', '--dispositions', g1Dispositions,
        '--repo-root', ctx.dir, '--ledger', ctx.ledgerDir,
      ],
      { cwd: ctx.dir, encoding: 'utf8', env: baseEnv },
    );
    assert.equal(g1Finalize.status, 0, `expected g1 finalize exit 0, got ${g1Finalize.status}: ${g1Finalize.stderr}`);

    fs.writeFileSync(path.join(ctx.dir, `g2-${phase}.js`), 'const g2 = 1;\n');
    const gitArgs = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false'];
    assert.equal(spawnSync('git', [...gitArgs, 'add', `g2-${phase}.js`], { cwd: ctx.dir, encoding: 'utf8' }).status, 0);
    assert.equal(spawnSync('git', [...gitArgs, 'commit', '-m', `g2 work ${phase}`], { cwd: ctx.dir, encoding: 'utf8' }).status, 0);

    const g2Stub = writeReviewStub(ctx.dir, `m-${phase}-g2`, [
      { class: 'logic-drift', class_sites: ['c.js:1'], severity: 'Major', failure_scenario: 'empty input list -> uncaught TypeError', text: 'real defect in c.js' },
    ], 'FIX-THEN-SHIP');
    const g2Collect = spawnSync(
      process.execPath,
      [
        LOOP_SCRIPT, 'collect',
        '--phase', phase, '--generation', '2', '--branch', 'HEAD',
        '--repo-root', ctx.dir, '--ledger', ctx.ledgerDir,
        '--implementer-engine', 'claude-sonnet-4-6',
        '--fleet-task', '01M80G8NR1KYG7ZVK5KJA80YX3',
        '--seats', 'gpt-m1/low@codex',
      ],
      { cwd: ctx.dir, encoding: 'utf8', env: { ...baseEnv, AUTOPILOT_DISPATCH_REVIEW_SCRIPT: g2Stub } },
    );
    assert.equal(g2Collect.status, 0, `expected g2 collect exit 0, got ${g2Collect.status}: ${g2Collect.stderr}`);
    const g2Collected = JSON.parse(fs.readFileSync(path.join(ctx.ledgerDir, `review-${phase}`, 'g2', 'findings.json'), 'utf8')).findings;
    const g2Dispositions = path.join(ctx.dir, `dispositions-${phase}-g2.json`);
    fs.writeFileSync(g2Dispositions, JSON.stringify({
      schema_version: 1, phase, generation: 2,
      findings: g2Collected.map((f) => ({ id: f.id, disposition: 'verified', rationale: 'verified in sandbox test' })),
    }));
    const fin2 = spawnSync(
      process.execPath,
      [
        LOOP_SCRIPT, 'finalize',
        '--phase', phase, '--generation', '2', '--dispositions', g2Dispositions,
        '--repo-root', ctx.dir, '--ledger', ctx.ledgerDir,
      ],
      { cwd: ctx.dir, encoding: 'utf8', env: baseEnv },
    );
    assert.equal(fin2.status, 0, `expected g2 finalize exit 0, got ${fin2.status}: ${fin2.stderr}`);
    const receipt = JSON.parse(fs.readFileSync(path.join(ctx.ledgerDir, `receipt-${phase}.json`), 'utf8'));
    assert.equal(receipt.verdict, 'FIX-THEN-SHIP', `a reachable-scenario defect must still block, got ${receipt.verdict}`);
    assert.equal(receipt.cap_demotions, undefined, 'no cap demotion is recorded');
    assert.equal(readFleetDispatchCalls(logPath).length, 0, 'no demotion means no fleet dispatch call');
    assert.equal(receipt.cap_followup_ticket_id, undefined, 'no ticket id without a demotion');
    assert.equal(receipt.cap_followup_error, undefined, 'no error record without a demotion');
  });
});

test('(n) cap follow-up: a nonzero fake fleet does not change the review result and the receipt records cap_followup_error', () => {
  const { receipt, calls } = runCapFleetCase('n-failopen', { rc: 7 });
  assert.equal(calls.length, 1, `the dispatch was attempted once, got ${calls.length}`);
  // The verdict and every other receipt field stay exactly as they would be with no fleet at all.
  assert.equal(receipt.verdict, 'SHIP-AS-IS', `the failed open must not change the verdict, got ${receipt.verdict}`);
  assert.equal(receipt.cap_demotions.length, 1, 'the demotion is still recorded');
  assert.equal(typeof receipt.cap_followup_error, 'string', `the receipt must record cap_followup_error, got ${JSON.stringify(receipt.cap_followup_error)}`);
  assert.ok(receipt.cap_followup_error.length > 0, 'cap_followup_error must be non-empty');
  assert.equal(receipt.cap_followup_ticket_id, undefined, 'no ticket id on a failed open');
});

// review followup-ticket-identity: the parser must read the created-task identifier out of the
// fleet success JSON (message_id), never any ULID found anywhere in stdout. Two regression shapes,
// each the exact output the pre-fix parser misread: (1) mixed ids — `created: T-42` plus the
// parent ULID, no message_id; (2) a message_id equal to the parent (echoed back). Both must record
// cap_followup_error and NO ticket id; the verdict stays SHIP-AS-IS (fail-open by contract).
// Negative controls: (a) restore the pre-fix any-ULID-anywhere scan (`out.match(/\b[0-9A-HJKMNP-TV-Z]{26}\b/) || out.match(/\bT-\d+\b/)`)
// and case (1) records the parent ULID as the follow-up with no error (red); (b) drop the
// parent-equality check and case (2) records the parent as the created ticket (red).
test('(o) cap follow-up: mixed-id output (created: T-42 + parent ULID) and a parent-equal message_id are refused, never recorded as the follow-up', () => {
  const mixed = runCapFleetCase('o-mixed-ids', {
    stdoutText: `created: T-42\nparent: 01M80G8NR1KYG7ZVK5KJA80YX3`,
  });
  assert.equal(mixed.receipt.verdict, 'SHIP-AS-IS', `the demoted case must still converge, got ${mixed.receipt.verdict}`);
  assert.equal(mixed.calls.length, 1, `the dispatch was attempted once, got ${mixed.calls.length}`);
  assert.equal(mixed.receipt.cap_followup_ticket_id, undefined,
    `a T-number plus the parent ULID is not a created task id: no ticket may be recorded, got ${JSON.stringify(mixed.receipt.cap_followup_ticket_id)}`);
  assert.equal(typeof mixed.receipt.cap_followup_error, 'string',
    `the receipt must record cap_followup_error for the mixed-id output, got ${JSON.stringify(mixed.receipt.cap_followup_error)}`);

  const echoed = runCapFleetCase('o-parent-echo', {
    stdoutText: fleetDispatchSuccessStdout('01M80G8NR1KYG7ZVK5KJA80YX3'),
  });
  assert.equal(echoed.receipt.verdict, 'SHIP-AS-IS', `the demoted case must still converge, got ${echoed.receipt.verdict}`);
  assert.equal(echoed.calls.length, 1, `the dispatch was attempted once, got ${echoed.calls.length}`);
  assert.equal(echoed.receipt.cap_followup_ticket_id, undefined,
    `a message_id equal to the parent is the parent echoed back: no ticket may be recorded, got ${JSON.stringify(echoed.receipt.cap_followup_ticket_id)}`);
  assert.equal(typeof echoed.receipt.cap_followup_error, 'string',
    `the receipt must record cap_followup_error for the parent-equal message_id, got ${JSON.stringify(echoed.receipt.cap_followup_error)}`);
});

// review followup-success-selection: a progress JSON line (event=progress, message_id, NO ok field)
// printed before the success JSON. The pre-fix parser accepts any JSON line carrying a message_id,
// so it records the progress line's id and ignores the created ticket. Only a j.ok === true object's
// message_id is the created task id; the progress id must never be recorded.
// Negative control: drop the `j.ok === true` condition in the parse loop of hetero-review-loop.js
// (both copies) and this test records the progress id as the follow-up ticket (red). The stub is the
// fake fleet (AUTOPILOT_FLEET_BIN): the real fleet binary is never called from a test.
test('(p) cap follow-up: a progress JSON line before the success JSON is never the created ticket', () => {
  const createdId = '01J9SS60WJ3AHRZ6DMV29GQY5C';
  const progressId = '01J9SS60WJ3AHRZ6DMV29GQY5D';
  const { receipt, calls } = runCapFleetCase('p-progress-first', {
    stdoutText: `${JSON.stringify({ event: 'progress', message_id: progressId })}\n${JSON.stringify({ ok: true, message_id: createdId })}`,
  });
  assert.equal(receipt.verdict, 'SHIP-AS-IS', `the demoted case must still converge, got ${receipt.verdict}`);
  assert.equal(calls.length, 1, `the dispatch was attempted once, got ${calls.length}`);
  assert.equal(receipt.cap_followup_ticket_id, createdId,
    `the created ticket id from the ok:true JSON must be recorded, got ${JSON.stringify(receipt.cap_followup_ticket_id)}`);
  assert.notEqual(receipt.cap_followup_ticket_id, progressId,
    `a progress line's message_id is never the created ticket, got ${JSON.stringify(receipt.cap_followup_ticket_id)}`);
  assert.equal(receipt.cap_followup_error, undefined, 'a successful open must not record an error');
});

test('(k) cap demotion: coverage/no-scenario blockers become notes with a draft; reachable defect still blocks', () => {
  withTempRepo((ctx) => {
    // One full cap case per phase: g1 (Minor note, class gate fed by a class_scan report) -> g2
    // (the cap judgment). Phases are independent chains; generation numbers are never reused.
    // The coverage case writes a blocking Major with a scenario; the collected g2 snapshot keeps
    // it Major (admission does not demote coverage before the cap), and the cap block at finalize
    // demotes it. Negative control: remove the cap-demote block in handleFinalize and the coverage
    // case's verdict stays FIX-THEN-SHIP (red) with no draft file.
    // afterCollect(ctx, phase): an optional hook run between the g2 collect and finalize that
    // rewrites the on-disk g2 findings.json (and re-stamps the chain entry's findings_sha256),
    // simulating a generation collected by an OLDER code version — the legacy-scenario-loss case
    // below uses it to strip a persisted failure_scenario the current admission would have kept.
    const runCapCase = (phase, g2Findings, { stubVerdict = 'FIX-THEN-SHIP', afterCollect = null } = {}) => {
      const g1Findings = [{ class: 'logic-drift', class_sites: ['file.txt:1'], severity: 'Minor', text: 'style note in file.txt' }];
      fs.mkdirSync(path.join(ctx.ledgerDir, `review-${phase}`), { recursive: true });
      fs.writeFileSync(path.join(ctx.ledgerDir, `review-${phase}`, 'class-scan.json'), JSON.stringify({
        class_scan: [{ class: 'logic-drift', sites: [{ site: 'file.txt:1', test: 'file.test.js' }] }],
      }));
      const g1Stub = writeFindingsDispatchStub(ctx.dir, `k-${phase}-g1`, g1Findings);
      const g1Collect = spawnSync(
        process.execPath,
        [
          LOOP_SCRIPT,
          'collect',
          '--phase', phase,
          '--generation', '1',
          '--branch', 'HEAD',
          '--phase-base', ctx.baseSha,
          '--repo-root', ctx.dir,
          '--ledger', ctx.ledgerDir,
          '--implementer-engine', 'claude-sonnet-4-6',
          '--fleet-task', '01M80G8NR1KYG7ZVK5KJA80YX3',
          '--seats', 'gpt-m1/low@codex',
        ],
        {
          cwd: ctx.dir,
          encoding: 'utf8',
          env: {
            ...process.env,
            AUTOPILOT_DISPATCH_REVIEW_SCRIPT: g1Stub,
            FLEET_BIN: ctx.fleetStub,
            AUTOPILOT_STATE_DIR: path.join(ctx.dir, '.state'),
          },
        },
      );
      assert.equal(g1Collect.status, 0, `expected g1 collect exit 0, got ${g1Collect.status}: ${g1Collect.stderr}`);
      const g1Dispositions = path.join(ctx.dir, `dispositions-${phase}-g1.json`);
      const g1Collected = JSON.parse(fs.readFileSync(path.join(ctx.ledgerDir, `review-${phase}`, 'g1', 'findings.json'), 'utf8')).findings;
      fs.writeFileSync(g1Dispositions, JSON.stringify({
        schema_version: 1,
        phase,
        generation: 1,
        findings: g1Collected.map((f) => ({ id: f.id, disposition: 'deferred', rationale: 'deferred in sandbox test' })),
      }));
      const g1Finalize = spawnSync(
        process.execPath,
        [
          LOOP_SCRIPT,
          'finalize',
          '--phase', phase,
          '--generation', '1',
          '--dispositions', g1Dispositions,
          '--repo-root', ctx.dir,
          '--ledger', ctx.ledgerDir,
        ],
        {
          cwd: ctx.dir,
          encoding: 'utf8',
          env: { ...process.env, AUTOPILOT_FLEET_BIN: ctx.fleetGuardStub },
        },
      );
      assert.equal(g1Finalize.status, 0, `expected g1 finalize exit 0, got ${g1Finalize.status}: ${g1Finalize.stderr}`);

      // Generation 2 (the code-loop cap, repair-recheck CODE_CAP): a new commit so the delta is
      // non-empty, then collect + finalize — the cap judgment.
      fs.writeFileSync(path.join(ctx.dir, `g2-${phase}.js`), 'const g2 = 1;\n');
      const gitArgs = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false'];
      const add = spawnSync('git', [...gitArgs, 'add', `g2-${phase}.js`], { cwd: ctx.dir, encoding: 'utf8' });
      assert.equal(add.status, 0, `git add failed: ${add.stderr}`);
      const commit = spawnSync('git', [...gitArgs, 'commit', '-m', `g2 work ${phase}`], { cwd: ctx.dir, encoding: 'utf8' });
      assert.equal(commit.status, 0, `git commit failed: ${commit.stderr}`);

      const g2Stub = writeReviewStub(ctx.dir, `k-${phase}-g2`, g2Findings, stubVerdict);
      const g2Collect = spawnSync(
        process.execPath,
        [
          LOOP_SCRIPT,
          'collect',
          '--phase', phase,
          '--generation', '2',
          '--branch', 'HEAD',
          '--repo-root', ctx.dir,
          '--ledger', ctx.ledgerDir,
          '--implementer-engine', 'claude-sonnet-4-6',
          '--fleet-task', '01M80G8NR1KYG7ZVK5KJA80YX3',
          '--seats', 'gpt-m1/low@codex',
        ],
        {
          cwd: ctx.dir,
          encoding: 'utf8',
          env: {
            ...process.env,
            AUTOPILOT_DISPATCH_REVIEW_SCRIPT: g2Stub,
            FLEET_BIN: ctx.fleetStub,
            AUTOPILOT_STATE_DIR: path.join(ctx.dir, '.state'),
          },
        },
      );
      assert.equal(g2Collect.status, 0, `expected g2 collect exit 0, got ${g2Collect.status}: ${g2Collect.stderr}`);
      const g2FindingsPath = path.join(ctx.ledgerDir, `review-${phase}`, 'g2', 'findings.json');
      if (afterCollect) afterCollect(ctx, phase, g2FindingsPath);
      const g2Collected = JSON.parse(fs.readFileSync(g2FindingsPath, 'utf8')).findings;
      const g2Dispositions = path.join(ctx.dir, `dispositions-${phase}-g2.json`);
      fs.writeFileSync(g2Dispositions, JSON.stringify({
        schema_version: 1,
        phase,
        generation: 2,
        findings: g2Collected.map((f) => ({ id: f.id, disposition: 'verified', rationale: 'verified in sandbox test' })),
      }));
      const fin2 = spawnSync(
        process.execPath,
        [
          LOOP_SCRIPT,
          'finalize',
          '--phase', phase,
          '--generation', '2',
          '--dispositions', g2Dispositions,
          '--repo-root', ctx.dir,
          '--ledger', ctx.ledgerDir,
        ],
        {
          cwd: ctx.dir,
          encoding: 'utf8',
          env: { ...process.env, AUTOPILOT_FLEET_BIN: ctx.fleetGuardStub },
        },
      );
      assert.equal(fin2.status, 0, `expected g2 finalize exit 0, got ${fin2.status}: ${fin2.stderr}`);
      const receipt = JSON.parse(fs.readFileSync(path.join(ctx.ledgerDir, `receipt-${phase}.json`), 'utf8'));
      receipt.collectedFindings = g2Collected;
      return receipt;
    };

    // Coverage class WITH a written scenario: still demoted at the cap (the ruling's OR) ->
    // SHIP-AS-IS + draft. The finding enters g2 blocking (a scenario is attached) and the
    // collected snapshot keeps it Major (admission does not demote coverage before the cap), so
    // the cap block — not the admission demotion — is what makes it a note.
    const covNoScenario = runCapCase('k-cov', [
      { class: 'test-coverage', class_sites: ['c.js:1'], severity: 'Major', failure_scenario: 'input X -> wrong result', text: 'coverage gap in c.js' },
    ]);
    assert.equal(covNoScenario.collectedFindings.length, 1);
    assert.equal(covNoScenario.collectedFindings[0].severity, 'Major',
      `the collected coverage finding must stay Major until finalize (review astra D0R premature-coverage-demotion), got ${covNoScenario.collectedFindings[0].severity}`);
    assert.equal(covNoScenario.collectedFindings[0].demoted_to_note, undefined,
      'admission must not stamp the coverage finding demoted before the cap');
    assert.equal(covNoScenario.verdict, 'SHIP-AS-IS', `a coverage-class blocker must not block at the cap, got ${covNoScenario.verdict}`);
    const draftPath = path.join(ctx.ledgerDir, 'review-k-cov', 'cap-followup-draft.json');
    assert.equal(fs.existsSync(draftPath), true, 'the follow-up ticket draft must be written');
    const draft = JSON.parse(fs.readFileSync(draftPath, 'utf8'));
    assert.equal(draft.artifact_type, 'cap_followup_ticket_draft');
    assert.equal(draft.demotions.length, 1);
    assert.equal(draft.demotions[0].reason, 'coverage_class');
    assert.equal(covNoScenario.cap_demotions.length, 1, 'the receipt records the cap demotion');

    // review astra D0R cap-stamp-precedence: a coverage-class finding WITHOUT a scenario is
    // stamped no_reachable_scenario AT ADMISSION (admission never demotes coverage early, but the
    // no-scenario rule stamps it Minor at every admission). At the cap the shared precedence rule
    // applies to stamped findings too — coverage outranks the stale stamp — so the cap draft and
    // the convergence arithmetic (loop-convergence classifyFindings, which assigns coverage_class
    // to the same input) agree on the reason. Collect-to-finalize regression: the draft reason
    // must be coverage_class, and the finding must agree with the convergence assignment for the
    // same input. Negative control: revert capDemoteDecision to preserve the stamp and the
    // draft/receipt reason flips to no_reachable_scenario (red) while convergence says
    // coverage_class — the drift the finding names.
    const covStamped = runCapCase('k-cov-stamped', [
      { class: 'test-coverage', class_sites: ['c.js:1'], severity: 'Major', failure_scenario: '', text: 'coverage gap in c.js with an empty scenario (admission-stamped note)' },
    ]);
    assert.equal(covStamped.collectedFindings.length, 1);
    assert.equal(covStamped.collectedFindings[0].severity, 'Minor',
      `the admission-stamped coverage note must stay Minor, got ${covStamped.collectedFindings[0].severity}`);
    assert.equal(covStamped.collectedFindings[0].demoted_to_note, true,
      'the no-scenario rule stamps the coverage note at admission');
    // review astra D0R3 cap-stamp-negative-control: assert the INCOMING demotion_reason the
    // admission stamped BEFORE finalization — the coverage-class no-scenario input carries
    // no_reachable_scenario at admission, and only the cap re-decides it to coverage_class.
    // Negative control: revert the coverage precedence in capDemoteDecision (the stamped finding
    // keeps its recorded reason) and this assertion turns red (no_reachable_scenario) while the
    // draft/receipt below still say coverage_class — the drift astra D0R3 names.
    assert.equal(covStamped.collectedFindings[0].demotion_reason, 'no_reachable_scenario',
      `admission must stamp the incoming coverage-class no-scenario finding no_reachable_scenario (review astra D0R3 cap-stamp-negative-control), got ${covStamped.collectedFindings[0].demotion_reason}`);
    assert.equal(covStamped.verdict, 'SHIP-AS-IS', `a stamped coverage note must not block at the cap, got ${covStamped.verdict}`);
    const stampedDraftPath = path.join(ctx.ledgerDir, 'review-k-cov-stamped', 'cap-followup-draft.json');
    assert.equal(fs.existsSync(stampedDraftPath), true, 'the follow-up ticket draft must be written for the stamped coverage note');
    const stampedDraft = JSON.parse(fs.readFileSync(stampedDraftPath, 'utf8'));
    assert.equal(stampedDraft.demotions.length, 1);
    // THE regression: coverage precedence at the cap, agreement with convergence.
    assert.equal(stampedDraft.demotions[0].reason, 'coverage_class',
      `the cap draft must apply coverage precedence to the stamped finding (review astra D0R cap-stamp-precedence), got ${stampedDraft.demotions[0].reason}`);
    assert.equal(covStamped.cap_demotions.length, 1);
    assert.equal(covStamped.cap_demotions[0].reason, 'coverage_class',
      `the receipt must record the same coverage-precedence reason, got ${covStamped.cap_demotions[0].reason}`);
    // The convergence arithmetic assigns coverage_class to the same input (coverage class, no
    // scenario, at the generation floor) — the two paths must not drift.
    const loopConvergence = require('./lib/loop-convergence');
    const convClassified = loopConvergence.classifyFindings({
      generation: 2,
      findings: [{
        id: 'cov-stamped-probe',
        locus_key: 'L',
        severity: 'blocking',
        class: 'test-coverage',
        failure_scenario: '',
        introduced_by_change: false,
        cites_changed: false,
      }],
      priorBlockers: [],
      locusChanged: () => true,
    })[0];
    assert.equal(convClassified.class, 'demoted');
    assert.equal(convClassified.reason, 'coverage_class',
      `convergence must assign coverage_class to the same input, got ${convClassified.reason}`);
    assert.equal(stampedDraft.demotions[0].reason, convClassified.reason,
      'the cap draft and the convergence arithmetic must agree on the reason for the same input');

    // Reachable-scenario product defect: still blocks at the cap -> FIX-THEN-SHIP, no draft.
    const defect = runCapCase('k-defect', [
      { class: 'logic-drift', class_sites: ['c.js:1'], severity: 'Major', failure_scenario: 'empty input list -> uncaught TypeError', text: 'real defect in c.js' },
    ]);
    assert.equal(defect.verdict, 'FIX-THEN-SHIP', `a reachable-scenario defect must still block at the cap, got ${defect.verdict}`);
    assert.equal(fs.existsSync(path.join(ctx.ledgerDir, 'review-k-defect', 'cap-followup-draft.json')), false, 'no follow-up draft when nothing was demoted');
    assert.equal(defect.open_findings.length, 1, 'the blocking defect rides in open_findings');

    // review astra D0R legacy-scenario-loss: a generation collected before the failure_scenario
    // field was persisted lacks the field even though admission verified a reachable defect. The
    // hook simulates exactly that: the finding enters WITH its scenario (current admission keeps
    // it Major and persists it), then the on-disk g2 findings.json is rewritten into the legacy
    // shape — the scenario stripped, no admission stamp, ids preserved so the verified
    // disposition still matches — and the chain entry's findings_sha256 re-stamped, the way an
    // older code version would have left the ledger. Finalizing that generation must NOT read the
    // missing field as evidence for demotion — the blocker keeps blocking (FIX-THEN-SHIP, no
    // draft). Negative control: restore the missing-field demotion branch in capDemoteDecision
    // and this case's verdict flips to SHIP-AS-IS (red) with a draft written.
    const stripLegacy = (ctxArg, phaseArg, findingsPathArg) => {
      const fPath = findingsPathArg || path.join(ctxArg.ledgerDir, `review-${phaseArg}`, 'g2', 'findings.json');
      const data = JSON.parse(fs.readFileSync(fPath, 'utf8'));
      data.findings = data.findings.map((f) => ({
        id: f.id,
        severity: f.severity,
        seat: f.seat,
        text: f.text,
        class: f.class,
        class_sites: f.class_sites,
      }));
      const content = JSON.stringify(data, null, 2) + '\n';
      fs.writeFileSync(fPath, content);
      const chainPath = path.join(ctxArg.ledgerDir, `review-${phaseArg}`, 'chain.json');
      const chain = JSON.parse(fs.readFileSync(chainPath, 'utf8'));
      const entry = chain.find((c) => c && c.generation === 2);
      assert.ok(entry, 'chain entry for generation 2 exists');
      entry.findings_sha256 = require('node:crypto').createHash('sha256').update(content).digest('hex');
      fs.writeFileSync(chainPath, JSON.stringify(chain, null, 2) + '\n');
    };
    const legacy = runCapCase('k-legacy', [
      { class: 'logic-drift', class_sites: ['c.js:1'], severity: 'Major', failure_scenario: 'empty input list -> uncaught TypeError', text: 'real defect in c.js with no persisted scenario (legacy generation)' },
    ], { afterCollect: stripLegacy });
    assert.equal(legacy.verdict, 'FIX-THEN-SHIP', `a legacy blocker with no persisted failure_scenario must keep blocking, got ${legacy.verdict}`);
    assert.equal(fs.existsSync(path.join(ctx.ledgerDir, 'review-k-legacy', 'cap-followup-draft.json')), false, 'a missing failure_scenario is not evidence for demotion: no draft');
    assert.equal(legacy.cap_demotions, undefined, 'no cap demotion is recorded for a legacy no-scenario blocker');
    assert.equal(legacy.open_findings.length, 1, 'the legacy blocker rides in open_findings');
  });
});

// cap-stale-demotion-stamp (ticket 01M9T2T5ZT, astra item 1): the admission stamp is only evidence
// while the severity it was written for is still on the finding. demoteNoScenario always rewrites
// the severity to Minor when it stamps, so a demoted_to_note on a CURRENTLY blocking severity
// (Critical/Major) is stale — an earlier decision the finding has since outgrown. A blocking
// severity with such a stale stamp must block at the cap (FIX-THEN-SHIP, no draft, no receipt
// demotion); only a stamp consistent with the current (non-blocking) severity keeps the old
// demotion. The probe input (rb/probe 01M9T2T5ZT/1.json): a blocking severity plus a stale
// demoted_to_note must read stale=false — the cap must not demote it.
// Negative control: revert capDemoteDecision to honour the stamp regardless of severity and this
// case's verdict flips to SHIP-AS-IS with a draft written (red).
test('(v) cap demotion: a blocking severity with a stale demoted_to_note stamp still blocks at the cap', () => {
  withTempRepo((ctx) => {
    const phase = 'k-stale-stamp';
    const g1Findings = [{ class: 'logic-drift', class_sites: ['file.txt:1'], severity: 'Minor', text: 'style note in file.txt' }];
    fs.mkdirSync(path.join(ctx.ledgerDir, `review-${phase}`), { recursive: true });
    fs.writeFileSync(path.join(ctx.ledgerDir, `review-${phase}`, 'class-scan.json'), JSON.stringify({
      class_scan: [{ class: 'logic-drift', sites: [{ site: 'file.txt:1', test: 'file.test.js' }] }],
    }));
    const g1Stub = writeFindingsDispatchStub(ctx.dir, `k-${phase}-g1`, g1Findings);
    const g1Collect = spawnSync(
      process.execPath,
      [
        LOOP_SCRIPT, 'collect', '--phase', phase, '--generation', '1', '--branch', 'HEAD',
        '--phase-base', ctx.baseSha, '--repo-root', ctx.dir, '--ledger', ctx.ledgerDir,
        '--implementer-engine', 'claude-sonnet-4-6',
        '--fleet-task', '01M80G8NR1KYG7ZVK5KJA80YX3',
        '--seats', 'gpt-m1/low@codex',
      ],
      {
        cwd: ctx.dir, encoding: 'utf8',
        env: {
          ...process.env,
          AUTOPILOT_DISPATCH_REVIEW_SCRIPT: g1Stub,
          FLEET_BIN: ctx.fleetStub,
          AUTOPILOT_STATE_DIR: path.join(ctx.dir, '.state'),
        },
      },
    );
    assert.equal(g1Collect.status, 0, `expected g1 collect exit 0, got ${g1Collect.status}: ${g1Collect.stderr}`);
    const g1Dispositions = path.join(ctx.dir, `dispositions-${phase}-g1.json`);
    const g1Collected = JSON.parse(fs.readFileSync(path.join(ctx.ledgerDir, `review-${phase}`, 'g1', 'findings.json'), 'utf8')).findings;
    fs.writeFileSync(g1Dispositions, JSON.stringify({
      schema_version: 1, phase, generation: 1,
      findings: g1Collected.map((f) => ({ id: f.id, disposition: 'deferred', rationale: 'deferred in sandbox test' })),
    }));
    const g1Finalize = spawnSync(
      process.execPath,
      [
        LOOP_SCRIPT, 'finalize', '--phase', phase, '--generation', '1',
        '--dispositions', g1Dispositions, '--repo-root', ctx.dir, '--ledger', ctx.ledgerDir,
      ],
      {
        cwd: ctx.dir, encoding: 'utf8',
        env: { ...process.env, AUTOPILOT_FLEET_BIN: ctx.fleetGuardStub },
      },
    );
    assert.equal(g1Finalize.status, 0, `expected g1 finalize exit 0, got ${g1Finalize.status}: ${g1Finalize.stderr}`);

    // Generation 2 (the cap): a NEW commit, then a finding that enters the seat response as
    // blocking Major WITH a reachable scenario AND a stale demoted_to_note stamp (the shape the
    // probe feeds: blocking severity + expired demotion mark).
    fs.writeFileSync(path.join(ctx.dir, `g2-${phase}.js`), 'const g2 = 1;\n');
    const gitArgs = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false'];
    assert.equal(spawnSync('git', [...gitArgs, 'add', `g2-${phase}.js`], { cwd: ctx.dir, encoding: 'utf8' }).status, 0);
    assert.equal(spawnSync('git', [...gitArgs, 'commit', '-m', `g2 work ${phase}`], { cwd: ctx.dir, encoding: 'utf8' }).status, 0);

    const g2Stub = writeReviewStub(ctx.dir, `k-${phase}-g2`, [
      {
        id: 'f-stale',
        class: 'logic-drift', class_sites: ['c.js:1'], severity: 'Major',
        failure_scenario: 'empty input list -> uncaught TypeError',
        text: 'real defect in c.js carrying a stale demoted_to_note stamp',
        demoted_to_note: true,
        demotion_reason: 'no_reachable_scenario',
      },
    ]);
    const g2Collect = spawnSync(
      process.execPath,
      [
        LOOP_SCRIPT, 'collect', '--phase', phase, '--generation', '2', '--branch', 'HEAD',
        '--repo-root', ctx.dir, '--ledger', ctx.ledgerDir,
        '--implementer-engine', 'claude-sonnet-4-6',
        '--fleet-task', '01M80G8NR1KYG7ZVK5KJA80YX3',
        '--seats', 'gpt-m1/low@codex',
      ],
      {
        cwd: ctx.dir, encoding: 'utf8',
        env: {
          ...process.env,
          AUTOPILOT_DISPATCH_REVIEW_SCRIPT: g2Stub,
          FLEET_BIN: ctx.fleetStub,
          AUTOPILOT_STATE_DIR: path.join(ctx.dir, '.state'),
        },
      },
    );
    assert.equal(g2Collect.status, 0, `expected g2 collect exit 0, got ${g2Collect.status}: ${g2Collect.stderr}`);
    const g2FindingsPath = path.join(ctx.ledgerDir, `review-${phase}`, 'g2', 'findings.json');
    // Re-stamp the persisted finding the way an earlier decision would have left it: blocking
    // severity Major WITH the stale demoted_to_note mark. The seat response alone cannot carry a
    // consistent stamp (admission rewrites the severity to Minor when it stamps), so the stale
    // shape is written here and the chain sha re-pinned, the same seam the legacy case uses.
    const g2Data = JSON.parse(fs.readFileSync(g2FindingsPath, 'utf8'));
    assert.equal(g2Data.findings.length, 1);
    assert.equal(g2Data.findings[0].severity, 'Major',
      `the seat's blocking Major with a scenario must survive collection, got ${g2Data.findings[0].severity}`);
    g2Data.findings[0].demoted_to_note = true;
    g2Data.findings[0].demotion_reason = 'no_reachable_scenario';
    const g2Content = `${JSON.stringify(g2Data, null, 2)}\n`;
    fs.writeFileSync(g2FindingsPath, g2Content);
    const chainPath = path.join(ctx.ledgerDir, `review-${phase}`, 'chain.json');
    const chain = JSON.parse(fs.readFileSync(chainPath, 'utf8'));
    const entry = chain.find((c) => c && c.generation === 2);
    assert.ok(entry, 'chain entry for generation 2 exists');
    entry.findings_sha256 = require('node:crypto').createHash('sha256').update(g2Content).digest('hex');
    fs.writeFileSync(chainPath, `${JSON.stringify(chain, null, 2)}\n`);

    const g2Dispositions = path.join(ctx.dir, `dispositions-${phase}-g2.json`);
    fs.writeFileSync(g2Dispositions, JSON.stringify({
      schema_version: 1, phase, generation: 2,
      findings: [{ id: 'f-stale', disposition: 'verified', rationale: 'verified in sandbox test' }],
    }));
    const fin2 = spawnSync(
      process.execPath,
      [
        LOOP_SCRIPT, 'finalize', '--phase', phase, '--generation', '2',
        '--dispositions', g2Dispositions, '--repo-root', ctx.dir, '--ledger', ctx.ledgerDir,
      ],
      {
        cwd: ctx.dir, encoding: 'utf8',
        env: { ...process.env, AUTOPILOT_FLEET_BIN: ctx.fleetGuardStub },
      },
    );
    assert.equal(fin2.status, 0, `expected g2 finalize exit 0, got ${fin2.status}: ${fin2.stderr}`);
    const receipt = JSON.parse(fs.readFileSync(path.join(ctx.ledgerDir, `receipt-${phase}.json`), 'utf8'));
    assert.equal(receipt.verdict, 'FIX-THEN-SHIP',
      `a blocking severity with a stale demoted_to_note must keep blocking at the cap (stale=false), got ${receipt.verdict}`);
    assert.equal(fs.existsSync(path.join(ctx.ledgerDir, `review-${phase}`, 'cap-followup-draft.json')), false,
      'no follow-up draft when nothing was demoted');
    assert.equal(receipt.cap_demotions, undefined, 'no cap demotion is recorded for a stale-stamp blocker');
    assert.equal(receipt.open_findings.length, 1, 'the blocking finding rides in open_findings');
    assert.equal(receipt.open_findings[0].severity, 'Major',
      `the finding keeps its blocking severity, got ${receipt.open_findings[0].severity}`);
  });
});

// ---- depth0-R (PM ruling 01M9SS39Q6 item 3): the cap demotion on the RE-CHECK path ----
// finalize's cap judgment is the demotion's main path; the cap repair recheck is the second route a
// remaining blocker takes to hold the merge. It reads the same on-disk findings, so without the same
// rule it dispatched every Critical/Major — including the coverage-class and scenario-less blockers
// the ruling auto-demotes — to the repair seat, holding the merge by another route.
//
// Test seam: AUTOPILOT_DISPATCH_REVIEW_SCRIPT records the recheck prompt (which blockers were
// dispatched) and answers every one fixed; AUTOPILOT_FLEET_BIN is the recording stub (its argv is
// the evidence for the follow-up ticket call), FLEET_BIN the task-status stub. The real fleet is
// never called from a test.

// A ledger whose g2 (the cap) carries `g2Findings` and whose g1 carries a resolved Minor note, so
// only the g2 blocker is under test. `g1Opts.findings` overrides the g1 findings (and its
// resolutions) when a case needs an earlier-generation blocker. Returns the review-phase dir and
// the recorded prompt path.
function setupCapRecheckLedger(ctx, phase, g2Findings, g1Opts) {
  const reviewPhaseDir = path.join(ctx.ledgerDir, `review-${phase}`);
  fs.mkdirSync(path.join(reviewPhaseDir, 'g1'), { recursive: true });
  fs.mkdirSync(path.join(reviewPhaseDir, 'g2'), { recursive: true });
  const g1Findings = (g1Opts && Array.isArray(g1Opts.findings))
    ? g1Opts.findings
    : [{ id: 'f-g1', severity: 'Minor', class: 'logic-drift', class_sites: ['a.js:1'], text: 'g1 style note' }];
  const g1Resolutions = (g1Opts && Array.isArray(g1Opts.resolutions))
    ? g1Opts.resolutions
    : [{ id: 'f-g1', rationale: 'fixed in g2' }];
  const writeGen = (g, findings, resolutions) => {
    fs.writeFileSync(path.join(reviewPhaseDir, `g${g}`, 'findings.json'), `${JSON.stringify({ findings }, null, 2)}\n`);
    fs.writeFileSync(path.join(reviewPhaseDir, `g${g}`, 'dispositions.json'), JSON.stringify({
      schema_version: 1, phase, generation: g,
      findings: findings.map((f) => ({ id: f.id, disposition: 'verified', rationale: 'confirmed' })),
      resolutions,
    }, null, 2));
  };
  writeGen(1, g1Findings, g1Resolutions);
  writeGen(2, g2Findings, []);
  const chain = [
    { generation: 1, head: ctx.g1Head, status: 'finalized', implementer_engine: 'claude-sonnet-4-6' },
    { generation: 2, head: ctx.g2Head, status: 'finalized', implementer_engine: 'claude-sonnet-4-6' },
  ];
  const crypto = require('node:crypto');
  const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  for (const entry of chain) {
    const g = entry.generation;
    entry.findings_sha256 = sha(path.join(reviewPhaseDir, `g${g}`, 'findings.json'));
    entry.dispositions_sha256 = sha(path.join(reviewPhaseDir, `g${g}`, 'dispositions.json'));
    entry.dispositions_path = `review-${phase}/g${g}/dispositions.json`;
  }
  fs.writeFileSync(path.join(reviewPhaseDir, 'chain.json'), `${JSON.stringify(chain, null, 2)}\n`);
  return reviewPhaseDir;
}

// Three commits: g1Head (g1 reviewed), g2Head (the cap head reviewed), repairedHead (the repair).
function setupCapRecheckRepo(ctx) {
  const git = (args) => {
    const res = spawnSync('git', args, { cwd: ctx.dir, encoding: 'utf8' });
    if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
    return res.stdout.trim();
  };
  fs.writeFileSync(path.join(ctx.dir, 'a.js'), 'const a = 1;\n');
  git(['add', 'a.js']);
  git(['commit', '-m', 'g1']);
  ctx.g1Head = git(['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(ctx.dir, 'a.js'), 'const a = 2;\n');
  git(['add', 'a.js']);
  git(['commit', '-m', 'g2']);
  ctx.g2Head = git(['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(ctx.dir, 'a.js'), 'const a = 3;\n');
  git(['add', 'a.js']);
  git(['commit', '-m', 'repair']);
  return git(['rev-parse', 'HEAD']);
}

function runCapRecheck(ctx, phase) {
  const promptPath = path.join(ctx.dir, `recheck-prompt-${phase}.md`);
  const stub = path.join(ctx.dir, `recheck-stub-${phase}.sh`);
  fs.writeFileSync(stub, [
    '#!/usr/bin/env node',
    'const fs = require("fs");',
    'const argv = process.argv.slice(2);',
    'const i = argv.indexOf("--spec-file");',
    'if (i === -1 || !argv[i + 1]) process.exit(2);',
    `fs.writeFileSync(${JSON.stringify(promptPath)}, fs.readFileSync(argv[i + 1], "utf8"));`,
    'const ids = [...fs.readFileSync(argv[i + 1], "utf8").matchAll(/<BLOCKER_[0-9a-f]+ id="([^"]+)">/g)].map((m) => m[1]);',
    'const answer = JSON.stringify({ results: ids.map((id) => ({ id, status: "fixed", reason: "ok" })) });',
    'process.stdout.write(JSON.stringify({ status: "reviewed", answer }) + "\\n");',
  ].join('\n'));
  fs.chmodSync(stub, 0o755);

  // The follow-up ticket stub: records every dispatch argv, then replies with a created task id.
  const fleetLog = path.join(ctx.dir, `cap-fleet-${phase}.jsonl`);
  const fleet = writeFleetDispatchStub(fleetLog, { taskId: '01J9SS60WJ3AHRZ6DMV29GQY5C', rc: 0 });

  const res = spawnSync(
    process.execPath,
    [
      LOOP_SCRIPT, 'recheck',
      '--phase', phase,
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
        AUTOPILOT_DISPATCH_REVIEW_SCRIPT: stub,
        FLEET_BIN: ctx.fleetStub,
        AUTOPILOT_FLEET_BIN: fleet.stub,
        AUTOPILOT_FLEET_TASK: '01M80G8NR1KYG7ZVK5KJA80YX3',
        FLEET_ADDRESS: 'ns/host/cap-recheck--claude',
        AUTOPILOT_STATE_DIR: path.join(ctx.dir, '.state'),
      },
    },
  );
  const prompt = fs.existsSync(promptPath) ? fs.readFileSync(promptPath, 'utf8') : '';
  return { res, prompt, calls: readFleetDispatchCalls(fleetLog) };
}

// One shared case: build the ledger, run the cap recheck, return the outcome. `g1Opts` is passed
// through to setupCapRecheckLedger when a case needs earlier-generation findings.
function runCapRecheckCase(phase, g2Findings, g1Opts) {
  return withTempRepo((ctx) => {
    setupCapRecheckRepo(ctx);
    setupCapRecheckLedger(ctx, phase, g2Findings, g1Opts);
    return runCapRecheck(ctx, phase);
  });
}

test('(q) cap recheck: a coverage-class blocker alone is not dispatched to the repair seat', () => {
  // The ruling's first class: a test/coverage-shaped blocker at the cap is a coverage note, so the
  // repair recheck has nothing to fix and no seat is asked. Negative control: drop the
  // `g >= CODE_CAP && capDemoteDecision(f).demoted` skip in collectRecheckBlockers and f-cov is
  // dispatched (the prompt carries it) — red.
  const { res, prompt } = runCapRecheckCase('q-cov', [
    { id: 'f-cov', severity: 'Major', class: 'test-coverage', class_sites: ['a.js:1'], failure_scenario: 'input X -> wrong result', text: 'coverage gap in a.js' },
  ]);
  assert.ok(!/id="f-cov"/.test(prompt),
    `a coverage-class blocker at the cap must not be dispatched to the repair seat, but the prompt carries it: ${prompt.slice(0, 300)}`);
  assert.equal(res.status, 1, `with nothing to recheck the recheck exits 1, got ${res.status}: ${res.stderr}`);
  assert.match(res.stderr, /no unresolved Critical or Major finding/, 'the recheck reports there is nothing to recheck');
});

test('(r) cap recheck: a blocker with no reachable scenario is not dispatched to the repair seat', () => {
  // The ruling's second class: a blocking finding that names no reachable scenario is a note. It
  // arrives here the way an earlier admission stamped it (demoted_to_note, severity already
  // rewritten to Minor — demoteNoScenario never stamps a blocking severity, ticket 01M9T2T5ZT
  // cap-stale-demotion-stamp) and is not a blocker the repair seat should be asked to fix.
  // Negative control: replace the shared capDemoteDecision skip with a coverage-class-only test
  // (`isCoverageClass(f.class) && isBlockingSeverity(f.severity)`) — the shape finalize's own
  // coverage branch uses — and a stamped scenario-less note is dispatched again: red. (A plain
  // Minor alone would prove nothing: the blocking-severity filter already skips it, so this case
  // carries the admission stamp and its rewritten Minor severity together.)
  const { res, prompt } = runCapRecheckCase('r-noscenario', [
    {
      id: 'f-note',
      severity: 'Minor',
      class: 'logic-drift',
      class_sites: ['a.js:1'],
      text: 'unattached blocker with no reachable scenario',
      demoted_to_note: true,
      demotion_reason: 'no_reachable_scenario',
    },
  ]);
  assert.ok(!/id="f-note"/.test(prompt),
    `a scenario-less demoted blocker at the cap must not be dispatched to the repair seat, but the prompt carries it: ${prompt.slice(0, 300)}`);
  assert.equal(res.status, 1, `with nothing to recheck the recheck exits 1, got ${res.status}: ${res.stderr}`);
  assert.match(res.stderr, /no unresolved Critical or Major finding/, 'the recheck reports there is nothing to recheck');
});

test('(s) negative control: a reachable-scenario product defect at the cap is still rechecked and blocks', () => {
  // The ruling's other half: a product defect with a written reachable scenario still holds the
  // merge, so the repair seat IS asked and no follow-up ticket is opened for it.
  // Negative control: make the skip unconditional (drop the blocking/coverage test in
  // capDemoteDecision) and the defect is never dispatched — red.
  const { res, prompt, calls } = runCapRecheckCase('s-defect', [
    { id: 'f-defect', severity: 'Major', class: 'logic-drift', class_sites: ['a.js:1'], failure_scenario: 'empty input list -> uncaught TypeError', text: 'real defect in a.js' },
  ]);
  assert.ok(/id="f-defect"/.test(prompt),
    `a reachable-scenario defect must still be dispatched to the repair seat, got prompt: ${prompt.slice(0, 300)}`);
  assert.equal(res.status, 0, `the recheck must run for a real defect, got ${res.status}: ${res.stderr}`);
  const out = JSON.parse(res.stdout);
  assert.equal(out.verdict, 'SHIP-AS-IS', `the repaired defect freezes as SHIP-AS-IS, got ${out.verdict}`);
  assert.equal(out.policy_reason, 'generation_cap_repair_recheck_passed', `got ${out.policy_reason}`);
  // The follow-up ticket belongs to demoted blockers only: a defect that keeps blocking opens none.
  assert.equal(calls.length, 0, `a blocking defect must not open a cap follow-up ticket, got ${JSON.stringify(calls)}`);
});

test('(t) cap recheck: the demotion skip is scoped to the cap generation — a pre-cap verified blocker is still dispatched', () => {
  // recheck-cap-scope: the cap demotion the ruling decides applies only to the generation being
  // finalized (finalize rewrites the cap generation's findings only); an EARLIER generation's
  // coverage-class Major was never demoted and stays a blocker in the receipt. The recheck must
  // therefore still dispatch it — otherwise the receipt carries an open blocker the recheck omits
  // and check-phase-review-receipt can never adopt the repair. g1 (pre-cap) carries the coverage
  // Major, verified with no resolution; g2 (the cap) carries nothing.
  // Negative control: widen the skip to every generation (`generation >= CODE_CAP` instead of
  // `g >= CODE_CAP`) and the prompt carries no blocker while the recheck exits 1 "nothing to recheck" — red.
  const { res, prompt } = runCapRecheckCase('t-prescope', [], {
    findings: [
      { id: 'f-g1cov', severity: 'Major', class: 'test-coverage', class_sites: ['a.js:1'], failure_scenario: 'input X -> wrong result', text: 'pre-cap coverage blocker g1 never demoted' },
    ],
    resolutions: [],
  });
  assert.ok(/id="f-g1cov"/.test(prompt),
    `a verified pre-cap coverage blocker must still be dispatched to the repair seat (the cap skip applies only to the cap generation), got prompt: ${prompt.slice(0, 300)}`);
  assert.equal(res.status, 0, `the recheck must run for the pre-cap blocker, got ${res.status}: ${res.stderr}`);
  const out = JSON.parse(res.stdout);
  assert.equal(out.verdict, 'SHIP-AS-IS', `the repaired pre-cap blocker freezes as SHIP-AS-IS, got ${out.verdict}`);
});

test('(u) cap recheck: a later demoted occurrence of the same id supersedes the earlier verified blocker', () => {
  // recheck-skip-supersede: the same id re-occurs at the cap and capDemoteDecision marks it
  // demoted (admission-stamped note: severity already rewritten to Minor — demoteNoScenario never
  // stamps a blocking severity, ticket 01M9T2T5ZT cap-stale-demotion-stamp). The re-occurrence
  // supersedes the earlier verified Critical, so the id must leave the recheck set and the repair
  // seat must NOT be asked for it.
  // Negative control: move the skip's `continue` before `active.delete(f.id)` and the earlier
  // verified Critical survives in the set — the prompt still carries id="f-sup" — red.
  const { res, prompt } = runCapRecheckCase('u-supersede', [
    {
      id: 'f-sup',
      severity: 'Minor',
      class: 'logic-drift',
      class_sites: ['a.js:1'],
      text: 're-occurrence of the earlier blocker, now stamped demoted',
      demoted_to_note: true,
      demotion_reason: 'no_reachable_scenario',
    },
  ], {
    findings: [
      { id: 'f-sup', severity: 'Critical', class: 'logic-drift', class_sites: ['a.js:1'], failure_scenario: 'empty input list -> uncaught TypeError', text: 'earlier blocker verified Critical' },
    ],
    resolutions: [],
  });
  assert.ok(!/id="f-sup"/.test(prompt),
    `a later demoted occurrence of the same id supersedes the earlier verified blocker; the repair seat must not be asked for it, but the prompt carries it: ${prompt.slice(0, 300)}`);
  assert.equal(res.status, 1, `with nothing left to recheck the recheck exits 1, got ${res.status}: ${res.stderr}`);
  assert.match(res.stderr, /no unresolved Critical or Major finding/, 'the recheck reports there is nothing to recheck');
});

// Same as runCollect but with a child PATH override (for a fake git) and a raised parent
// maxBuffer so the test can see the child's full stderr even when the bug makes it huge.
function runCollectWithEnv(ctx, phase, extraEnv, maxBuffer) {
  return spawnSync(
    process.execPath,
    [
      LOOP_SCRIPT,
      'collect',
      '--phase', phase,
      '--generation', '1',
      '--branch', 'HEAD',
      '--phase-base', ctx.baseSha,
      '--repo-root', ctx.dir,
      '--ledger', ctx.ledgerDir,
      '--implementer-engine', 'claude-sonnet-4-6',
      '--fleet-task', '01M80G8NR1KYG7ZVK5KJA80YX3',
      // Mixed families, like test (c): the sandbox resolver otherwise picks a same-family
      // panel and collect refuses before the diff is ever generated.
      '--seats', 'gpt-5.6-sol/max@codex,grok-4.7/high@grok',
    ],
    {
      cwd: ctx.dir,
      encoding: 'utf8',
      maxBuffer,
      env: {
        ...process.env,
        AUTOPILOT_DISPATCH_REVIEW_SCRIPT: ctx.dispatchStub,
        FLEET_BIN: ctx.fleetStub,
        AUTOPILOT_STATE_DIR: path.join(ctx.dir, '.state'),
        ...extraEnv,
      },
    },
  );
}

// Writes a fake `git` into dir that breaks ONLY `git diff` the way the broken case demands
// (stdoutBytes of stdout via the diff call, stderrLine to stderr if given, exit code), and
// delegates every other subcommand to the real git. Returns the dir to put first on PATH.
function writeFakeGit(dir, { stdoutBytes, marker, stderrLine, exitCode, realGit }) {
  const bin = path.join(dir, 'fake-bin');
  fs.mkdirSync(bin);
  const lines = [
    '#!/usr/bin/env bash',
    'if [ "$1" = "diff" ]; then',
  ];
  if (marker) lines.push(`  echo '${marker}'`);
  if (stdoutBytes) lines.push(`  head -c ${stdoutBytes} /dev/zero | tr "\\000" x`);
  if (stderrLine) lines.push(`  echo "${stderrLine}" >&2`);
  lines.push(`  exit ${exitCode}`);
  lines.push('fi');
  lines.push(`exec ${realGit} "$@"`);
  lines.push('');
  const fakeGit = path.join(bin, 'git');
  fs.writeFileSync(fakeGit, lines.join('\n'));
  fs.chmodSync(fakeGit, 0o755);
  return bin;
}

test('(v) diff output over maxBuffer: failure message stays short, names ENOBUFS, and leaks no stdout', () => {
  withTempRepo((ctx) => {
    // runGitDiff's maxBuffer is 64 MiB; the fake diff writes 70 MB, so the inner spawnSync
    // dies with ENOBUFS (status null, stderr empty, stdout full) — the shape of the 67 MB log.
    const marker = 'SEAL-STDOUT-MARKER-9c41d7';
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    assert.ok(realGit, 'real git not found on PATH');
    const fakeBin = writeFakeGit(ctx.dir, {
      stdoutBytes: 70000000,
      marker,
      exitCode: 128,
      realGit,
    });
    const res = runCollectWithEnv(ctx, 'p-obuf', { PATH: `${fakeBin}${path.delimiter}${process.env.PATH}` }, 128 * 1024 * 1024);
    assert.equal(res.status, 1, `collect should exit 1 on the diff failure, got ${res.status}: ${(res.stderr || '').slice(0, 300)}`);
    // The thrown message is everything after 'failed: ' on the ERROR line (it may span
    // multiple lines — that is exactly the shape of the old 64 MB leak). Nothing follows it:
    // the catch exits immediately.
    const errLine = (res.stderr || '').indexOf('Failed to generate diff: git diff');
    assert.ok(errLine !== -1, `no 'Failed to generate diff' line in stderr: ${(res.stderr || '').slice(0, 300)}`);
    const failIdx = (res.stderr || '').indexOf('failed: ', errLine);
    const detail = (res.stderr || '').slice(failIdx + 'failed: '.length);
    assert.ok(detail.length < 2000, `failure detail must stay under 2000 chars, got ${detail.length}: ${detail.slice(0, 200)}`);
    assert.match(detail, /ENOBUFS/, 'failure detail must name the ENOBUFS spawn error');
    assert.doesNotMatch(res.stderr || '', new RegExp(marker), 'stdout content must never reach the failure message');
  });
});

test('(w) ordinary diff failure (unknown commit) keeps git stderr in the message', () => {
  withTempRepo((ctx) => {
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    assert.ok(realGit, 'real git not found on PATH');
    const fakeBin = writeFakeGit(ctx.dir, {
      stderrLine: "fatal: ambiguous argument 'deadbeef..': unknown revision or path not in the working directory.",
      exitCode: 128,
      realGit,
    });
    const res = runCollectWithEnv(ctx, 'p-stderr', { PATH: `${fakeBin}${path.delimiter}${process.env.PATH}` }, 8 * 1024 * 1024);
    assert.equal(res.status, 1, `collect should exit 1 on the diff failure, got ${res.status}: ${(res.stderr || '').slice(0, 300)}`);
    const errLine = (res.stderr || '').indexOf('Failed to generate diff: git diff');
    assert.ok(errLine !== -1, `no 'Failed to generate diff' line in stderr: ${(res.stderr || '').slice(0, 300)}`);
    const failIdx = (res.stderr || '').indexOf('failed: ', errLine);
    const detail = (res.stderr || '').slice(failIdx + 'failed: '.length);
    assert.match(detail, /fatal: ambiguous argument 'deadbeef\.\.'/, 'git stderr must survive in the failure message');
    assert.ok(detail.length < 2000, `failure detail must stay under 2000 chars, got ${detail.length}`);
  });
});
