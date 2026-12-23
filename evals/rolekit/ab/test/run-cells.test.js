'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const rc = require('../run-cells.js');
const { makeFixture, makeRepo, rm, sha256, tmpDir, hostFreeEnv, writeFleetStub, modelPoolDoc, startFixedEndpointServer } = require('./helpers.js');

const cellOf = (cells, topic, group, rep = 1) => cells.find((c) => c.topic_id === topic && c.group === group && c.rep === rep);

test('parseArgs: defaults and validation', () => {
  const base = ['--topics', 't.json', '--repo', 'r=/x/repo', '--briefs', '/x/b', '--dispatch', '/x/dispatch.sh', '--kit', '/x/kit', '--placebo', '/x/placebo', '--out', '/x/out', '--allow-no-hide'];
  const o = rc.parseArgs(base);
  assert.strictEqual(o.model, 'qwen4-a3b');
  assert.strictEqual(o.runner, 'local');
  assert.strictEqual(o.reps, 2);
  assert.strictEqual(o.parallel, 2);
  assert.deepStrictEqual(o.repos, { r: '/x/repo' });
  assert.throws(() => rc.parseArgs(['--topics', 't.json']), /required/);
  const rel = base.slice();
  rel[rel.indexOf('--dispatch') + 1] = 'relative.sh';
  assert.throws(() => rc.parseArgs(rel), /absolute/);
  assert.throws(() => rc.parseArgs([...base, '--slot-cmd', 'not-json']), /JSON array/);
  assert.deepStrictEqual(rc.parseArgs([...base, '--slot-cmd', '["true"]']).slotCmd, ['true']);
});

test('buildSchedule: 30 topics x 3 groups x 2 reps = 180 cells, seeded, no same-topic neighbours', () => {
  const topics = Array.from({ length: 30 }, (_, i) => ({ id: `t${i}`, task_id: `task${i}` }));
  const a = rc.buildSchedule(topics, 2, rc.SEED);
  const b = rc.buildSchedule(topics, 2, rc.SEED);
  assert.strictEqual(a.length, 180);
  assert.deepStrictEqual(a.map((c) => c.cell_id), b.map((c) => c.cell_id));
  for (let i = 1; i < a.length; i += 1) assert.notStrictEqual(a[i].topic_id, a[i - 1].topic_id, `adjacent same topic at ${i}`);
  const counts = {};
  for (const c of a) counts[c.topic_id] = (counts[c.topic_id] || 0) + 1;
  assert.ok(Object.values(counts).every((n) => n === 6));
});

test('3 topics run: 18 cells, three arms identical except --role-kit, brief bytes same, sandboxed acceptance', async () => {
  const fx = makeFixture({ topicIds: ['t1', 't2', 't3'] });
  try {
    const beforeHead = cp.execFileSync('git', ['-C', fx.repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const summary = await rc.runCells(fx.opts({ reps: 2, parallel: 2 }), fx.env);
    assert.strictEqual(summary.scheduled, 18);
    assert.strictEqual(summary.ran, 18);
    assert.strictEqual(summary.valid_cells, 18);

    const cells = fx.readCells();
    assert.strictEqual(cells.length, 18);
    assert.strictEqual(new Set(cells.map((c) => c.cell_id)).size, 18);
    for (const g of ['none', 'kit', 'placebo']) assert.strictEqual(cells.filter((c) => c.group === g).length, 6);
    for (const c of cells) {
      assert.strictEqual(c.attempt, 1);
      assert.strictEqual(c.invalid, false);
      assert.strictEqual(c.infra_failure, false);
      assert.strictEqual(c.kit_loaded, true);
      assert.strictEqual(c.passed, true);
      assert.strictEqual(c.acceptance_rc, 0);
      assert.strictEqual(c.final_status, 'committed');
      assert.ok(c.run_id);
      assert.ok(c.commit);
      assert.strictEqual(c.usage.total_tokens, 15);
      assert.strictEqual(c.tokens, 15);
      assert.ok(typeof c.duration_ms === 'number');
    }
    for (const id of fx.topicIds) {
      const ordered = cells.filter((c) => c.topic_id === id).sort((a, b) => a.order - b.order).map((c) => c.order);
      for (let i = 1; i < ordered.length; i += 1) assert.ok(ordered[i] > ordered[i - 1]);
    }
    const byOrder = cells.slice().sort((a, b) => a.order - b.order);
    for (let i = 1; i < byOrder.length; i += 1) assert.notStrictEqual(byOrder[i].topic_id, byOrder[i - 1].topic_id);

    const freeze = JSON.parse(fs.readFileSync(path.join(fx.out, 'freeze.json'), 'utf8'));
    assert.strictEqual(freeze.seed, rc.SEED);
    assert.strictEqual(freeze.topics_sha256, sha256(fs.readFileSync(fx.topicsFile)));
    assert.strictEqual(freeze.kit_sha256, rc.hashDir(fx.kitDir));
    assert.strictEqual(freeze.placebo_sha256, rc.hashDir(fx.placeboDir));
    assert.ok(/^[0-9a-f]{64}$/.test(freeze.params_sha256));
    const sum = JSON.parse(fs.readFileSync(path.join(fx.out, 'summary.json'), 'utf8'));
    assert.strictEqual(sum.seed, rc.SEED);

    const log = fx.readDispatchLog();
    assert.strictEqual(log.length, 18);
    for (const id of fx.topicIds) {
      const entries = log.filter((e) => e.topic === id);
      assert.strictEqual(entries.length, 6);
      for (const g of ['none', 'kit', 'placebo']) assert.strictEqual(entries.filter((e) => e.group === g).length, 2);
      const normalized = entries.map((e) => {
        const a = e.argv.slice();
        const i = a.indexOf('--role-kit');
        if (i >= 0) a.splice(i, 2);
        // Each cell carries its own worktree parent: keep the flag, drop the
        // per-cell directory so the three arms still compare equal.
        const wi = a.indexOf('--worktree-parent');
        if (wi >= 0) a[wi + 1] = '<CELL-WT>';
        return a;
      });
      for (const a of normalized) assert.deepStrictEqual(a, normalized[0]);
      for (const e of entries) {
        const wi = e.argv.indexOf('--worktree-parent');
        assert.ok(wi >= 0, 'every dispatch carries --worktree-parent');
        assert.ok(
          e.argv[wi + 1].startsWith(path.join(fx.out, 'work', `${e.topic}__${e.group}__`)),
          `worktree parent lives inside the cell's own dir: ${e.argv[wi + 1]}`,
        );
      }
      assert.ok(normalized[0].includes('--timeout') && normalized[0][normalized[0].indexOf('--timeout') + 1] === '1800');
      assert.strictEqual(normalized[0][normalized[0].indexOf('--effort') + 1], 'medium');
      assert.ok(['low', 'medium', 'xhigh'].includes(normalized[0][normalized[0].indexOf('--effort') + 1]), 'effort must be one of low/medium/xhigh');
      assert.ok(normalized[0].includes('--no-campaign'));
      assert.ok(normalized[0].indexOf('--no-campaign') > normalized[0].indexOf('--no-verify-tip'));
      assert.strictEqual(entries[0].prompt_sha, entries[1].prompt_sha);
      assert.ok(entries.every((e) => e.prompt_sha === entries[0].prompt_sha));
      for (const e of entries.filter((x) => x.group === 'none')) assert.ok(!e.argv.includes('--role-kit'));
      for (const e of entries.filter((x) => x.group === 'kit')) assert.strictEqual(e.role_kit_arg, fx.kitDir);
      for (const e of entries.filter((x) => x.group === 'placebo')) assert.strictEqual(e.role_kit_arg, fx.placeboDir);
    }

    const bw = fx.readBwrapLog();
    assert.strictEqual(bw.length, 18);
    const allowedEnv = new Set(['HOME', 'TMPDIR', 'PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ']);
    for (const a of bw) {
      assert.ok(a.includes('--unshare-net'));
      assert.ok(a.includes('--clearenv'));
      let home = null;
      const names = [];
      for (let i = 0; i < a.length; i += 1) {
        if (a[i] === '--setenv') { names.push(a[i + 1]); if (a[i + 1] === 'HOME') home = a[i + 2]; }
      }
      assert.ok(names.every((n) => allowedEnv.has(n)), `unexpected env in sandbox: ${names}`);
      assert.ok(home && home.endsWith('sandbox-home') && !home.startsWith(process.env.HOME || '\u0000'));
    }

    const afterHead = cp.execFileSync('git', ['-C', fx.repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    assert.strictEqual(afterHead, beforeHead);
    assert.deepStrictEqual(fs.readdirSync(path.join(fx.out, 'work')), []);
  } finally { rm(fx.root); }
});

test('engine corrupts test.js: acceptance uses solution_sha test files; negative control without override turns red', async () => {
  const fx = makeFixture({ topicIds: ['t1'] });
  try {
    fx.setScenario({ cells: { '*': { fix: false, corruptTests: true } } });
    await rc.runCells(fx.opts({ reps: 1, parallel: 1 }), fx.env);
    const cells = fx.readCells();
    assert.strictEqual(cells.length, 3);
    for (const c of cells) {
      assert.strictEqual(c.valid === undefined ? true : true, true);
      assert.strictEqual(c.invalid, false);
      assert.strictEqual(c.infra_failure, false);
      assert.strictEqual(c.final_status, 'committed');
      assert.strictEqual(c.acceptance_rc, 1);
      assert.strictEqual(c.passed, false, 'corrupted test file must not make a wrong solution pass');
    }

    const src = fs.readFileSync(path.join(__dirname, '..', 'run-cells.js'), 'utf8');
    const lines = src.split('\n');
    const idx = lines.findIndex((l) => l.includes('await restoreSolutionTestFiles('));
    assert.ok(idx >= 0, 'restore call exists in run-cells.js');
    const mutant = lines.filter((l) => !l.includes('await restoreSolutionTestFiles(')).join('\n');
    const mutantFile = path.join(fx.root, 'run-cells-no-restore.js');
    fs.writeFileSync(mutantFile, mutant);
    const out2 = path.join(fx.root, 'out-no-restore');
    const args = [
      '--topics', fx.topicsFile, '--repo', `r=${fx.repoDir}`, '--briefs', fx.briefsDir,
      '--dispatch', fx.dispatch, '--kit', fx.kitDir, '--placebo', fx.placeboDir,
      '--reps', '1', '--parallel', '1', '--allow-no-hide', '--out', out2,
    ];
    const r = cp.spawnSync('node', [mutantFile, ...args], { env: fx.env, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
    const mutantCells = fs.readdirSync(path.join(out2, 'cells')).filter((n) => n.endsWith('.json'))
      .map((n) => JSON.parse(fs.readFileSync(path.join(out2, 'cells', n), 'utf8')));
    assert.strictEqual(mutantCells.length, 3);
    assert.ok(mutantCells.every((c) => c.passed === true), 'without solution-test restore the corrupted test trivially passes');
    assert.throws(() => assert.strictEqual(mutantCells[0].passed, false), /Expected values|strictly equal/);
  } finally { rm(fx.root); }
});

test('classification: missing kit record, hash mismatch, infra and timeout each land correctly', async () => {
  const fx = makeFixture({ topicIds: ['t1', 't2', 't3', 't4'] });
  try {
    fx.setScenario({
      cells: {
        't1|kit': { kit: 'missing' },
        't2|kit': { kit: 'mismatch' },
        't3|none': { status: 'precondition_failed', error: 'precondition failed' },
        't3|kit': { status: 'precondition_failed', error: 'precondition failed' },
        't3|placebo': { status: 'precondition_failed', error: 'precondition failed' },
        't4': { status: 'failure', timedOut: true },
      },
    });
    await rc.runCells(fx.opts({ reps: 1, parallel: 1 }), fx.env);
    const cells = fx.readCells();
    assert.strictEqual(cells.length, 12);

    const missing = cellOf(cells, 't1', 'kit');
    assert.strictEqual(missing.invalid, true);
    assert.strictEqual(missing.invalid_reason, 'missing_kit_record');
    assert.strictEqual(missing.kit_loaded, false);
    assert.strictEqual(missing.infra_failure, false);
    assert.strictEqual(missing.role_kit, null);
    assert.strictEqual(cellOf(cells, 't1', 'none').invalid, false);
    assert.strictEqual(cellOf(cells, 't1', 'placebo').invalid, false);
    assert.strictEqual(cellOf(cells, 't1', 'none').kit_loaded, true);
    assert.strictEqual(cellOf(cells, 't1', 'placebo').kit_loaded, true);

    const mismatch = cellOf(cells, 't2', 'kit');
    assert.strictEqual(mismatch.invalid, true);
    assert.strictEqual(mismatch.invalid_reason, 'role_kit_sha_mismatch');
    assert.strictEqual(mismatch.kit_loaded, false);
    assert.strictEqual(mismatch.role_kit, '0'.repeat(64));
    assert.strictEqual(mismatch.expected_role_kit, fx.kitRoleSha);

    for (const g of ['none', 'kit', 'placebo']) {
      const infra = cellOf(cells, 't3', g);
      assert.strictEqual(infra.infra_failure, true);
      assert.strictEqual(infra.invalid, false);
      assert.ok(/dispatch_precondition_failed/.test(infra.infra_reason));
      assert.strictEqual(infra.final_status, 'precondition_failed');
      assert.strictEqual(infra.passed, false);
    }
    for (const g of ['none', 'kit', 'placebo']) {
      const t = cellOf(cells, 't4', g);
      assert.strictEqual(t.infra_failure, false);
      assert.strictEqual(t.invalid, false);
      assert.strictEqual(t.timed_out, true);
      assert.strictEqual(t.final_status, 'failure');
      assert.strictEqual(t.passed, false);
      assert.strictEqual(t.reason, 'timeout');
    }
  } finally { rm(fx.root); }
});

test('no_op, failure and verify_failed are engine failures, never infra', async () => {
  const fx = makeFixture({ topicIds: ['u1'] });
  try {
    fx.setScenario({
      cells: {
        'u1|none': { status: 'no_op' },
        'u1|kit': { status: 'failure', error: 'worker failed' },
        'u1|placebo': { status: 'verify_failed', error: 'tip verify failed' },
      },
    });
    await rc.runCells(fx.opts({ reps: 1, parallel: 1 }), fx.env);
    const cells = fx.readCells();
    assert.strictEqual(cells.length, 3);
    const by = Object.fromEntries(cells.map((c) => [c.group, c]));
    assert.strictEqual(by.none.final_status, 'no_op');
    assert.strictEqual(by.kit.final_status, 'failure');
    assert.strictEqual(by.placebo.final_status, 'verify_failed');
    for (const c of cells) {
      assert.strictEqual(c.infra_failure, false);
      assert.strictEqual(c.invalid, false);
      assert.strictEqual(c.passed, false);
      assert.strictEqual(c.kit_loaded, true);
    }
    // The dispatch result's `error` field is recorded on the cell, not dropped.
    assert.strictEqual(by.none.dispatch_error, null);
    assert.strictEqual(by.kit.dispatch_error, 'worker failed');
    assert.strictEqual(by.placebo.dispatch_error, 'tip verify failed');
  } finally { rm(fx.root); }
});

test('resume: completed cells are not rerun; invalid cells rerun without overwriting old records; retry capped at 3 attempts', async () => {
  const fx = makeFixture({ topicIds: ['t1'] });
  try {
    fx.setScenario({ cells: { 't1|kit': { kit: 'missing' } } });
    await rc.runCells(fx.opts({ reps: 1, parallel: 1 }), fx.env);
    let cells = fx.readCells();
    assert.strictEqual(cells.length, 3);
    assert.strictEqual(cellOf(cells, 't1', 'kit').invalid, true);
    assert.strictEqual(fx.readDispatchLog().length, 3);
    const noneBefore = JSON.stringify(cellOf(cells, 't1', 'none'));
    const placeboBefore = JSON.stringify(cellOf(cells, 't1', 'placebo'));
    const invalidBefore = JSON.stringify(cellOf(cells, 't1', 'kit'));

    fx.setScenario({ cells: {}, default: {} });
    const s2 = await rc.runCells(fx.opts({ reps: 1, parallel: 1 }), fx.env);
    assert.strictEqual(s2.ran, 1);
    assert.strictEqual(fx.readDispatchLog().length, 4);
    cells = fx.readCells();
    assert.strictEqual(cells.length, 4);
    const kitAttempts = cells.filter((c) => c.group === 'kit').sort((a, b) => a.attempt - b.attempt);
    assert.deepStrictEqual(kitAttempts.map((c) => c.attempt), [1, 2]);
    assert.strictEqual(JSON.stringify(kitAttempts[0]), invalidBefore, 'old invalid record preserved byte-for-byte');
    assert.strictEqual(kitAttempts[1].invalid, false);
    assert.strictEqual(kitAttempts[1].passed, true);
    assert.strictEqual(JSON.stringify(cellOf(cells, 't1', 'none')), noneBefore);
    assert.strictEqual(JSON.stringify(cellOf(cells, 't1', 'placebo')), placeboBefore);

    const s3 = await rc.runCells(fx.opts({ reps: 1, parallel: 1 }), fx.env);
    assert.strictEqual(s3.ran, 0);
    assert.strictEqual(s3.skipped_valid, 3);
    assert.strictEqual(fx.readDispatchLog().length, 4);

    const fx2 = makeFixture({ topicIds: ['t1'] });
    try {
      fx2.setScenario({ cells: { 't1|kit': { kit: 'missing' } } });
      for (let i = 1; i <= 4; i += 1) {
        const s = await rc.runCells(fx2.opts({ reps: 1, parallel: 1 }), fx2.env);
        const logN = fx2.readDispatchLog().length;
        assert.strictEqual(logN, 3 + Math.min(i - 1, 2), `run ${i}`);
        if (i >= 4) assert.strictEqual(s.ran, 0);
      }
      const kitRecs = fx2.readCells().filter((c) => c.group === 'kit');
      assert.strictEqual(kitRecs.length, 3);
      assert.ok(kitRecs.every((c) => c.invalid === true));
      const sum = JSON.parse(fs.readFileSync(path.join(fx2.out, 'summary.json'), 'utf8'));
      assert.ok(sum.exhausted >= 1);
    } finally { rm(fx2.root); }
  } finally { rm(fx.root); }
});

test('freeze: changing topics, kit, placebo or params refuses the resume', async () => {
  const fx = makeFixture({ topicIds: ['t1'] });
  try {
    await rc.runCells(fx.opts({ reps: 1, parallel: 1 }), fx.env);
    const logN = fx.readDispatchLog().length;
    await assert.rejects(() => rc.runCells(fx.opts({ reps: 1, parallel: 1, model: 'other-model' }), fx.env), /freeze mismatch/);
    const oldKit = fs.readFileSync(path.join(fx.kitDir, 'role.md'));
    fs.writeFileSync(path.join(fx.kitDir, 'role.md'), `${oldKit.toString()}changed\n`);
    await assert.rejects(() => rc.runCells(fx.opts({ reps: 1, parallel: 1 }), fx.env), /freeze mismatch/);
    fs.writeFileSync(path.join(fx.kitDir, 'role.md'), oldKit);
    const topicsDoc = JSON.parse(fs.readFileSync(fx.topicsFile, 'utf8'));
    topicsDoc.topics[0].task_id = 'changed-task';
    fs.writeFileSync(fx.topicsFile, JSON.stringify(topicsDoc, null, 2));
    await assert.rejects(() => rc.runCells(fx.opts({ reps: 1, parallel: 1 }), fx.env), /freeze mismatch/);
    assert.strictEqual(fx.readDispatchLog().length, logN);
  } finally { rm(fx.root); }
});

test('slot-cmd: a non-zero exit does not open a cell', async () => {
  const fx = makeFixture({ topicIds: ['t1'] });
  try {
    const s = await rc.runCells(fx.opts({ reps: 1, parallel: 1, out: path.join(fx.root, 'slot-out'), slotCmd: ['false'] }), fx.env);
    assert.strictEqual(s.ran, 0);
    assert.strictEqual(s.stopped.kind, 'slot');
    assert.strictEqual(fx.readDispatchLog().length, 0);
    assert.strictEqual(fs.readdirSync(path.join(fx.root, 'slot-out', 'work')).length, 0);
  } finally { rm(fx.root); }
});

test('classifyInfra: valid outcomes and timeouts ignore gateway stderr; structured connection failures are infra', () => {
  const gwStderr = { stderr: 'gateway returned 403 Forbidden', stdout: '', timedOut: false, error: null };
  for (const status of ['committed', 'no_op', 'verify_failed']) {
    assert.strictEqual(rc.classifyInfra({
      result: { status, error: null, timed_out: false },
      spawn: gwStderr,
      manifest: { final_status: status, timed_out: false, error: null },
    }), null, `gateway stderr must not mark ${status} as infra`);
  }
  assert.strictEqual(rc.classifyInfra({ result: { status: 'failure', timed_out: true }, spawn: gwStderr, manifest: null }), null);
  assert.strictEqual(rc.classifyInfra({ result: { status: 'failure' }, spawn: { ...gwStderr, timedOut: true }, manifest: null }), null);
  assert.strictEqual(rc.classifyInfra({ result: { status: 'failure' }, spawn: gwStderr, manifest: { final_status: 'failure', timed_out: true } }), null);

  assert.match(rc.classifyInfra({ result: null, spawn: gwStderr, manifest: null }) || '', /^gateway_refused/);
  assert.strictEqual(rc.classifyInfra({ result: { status: 'failure', error: null }, spawn: gwStderr, manifest: null }), null, 'raw stderr is ignored when a structured result exists');

  for (const error of ['connect ECONNREFUSED 127.0.0.1:8080', 'getaddrinfo ENOTFOUND host', 'dial tcp: connection refused', 'endpoint unreachable']) {
    const r = rc.classifyInfra({
      result: { status: 'failure', timed_out: false, error },
      spawn: { stderr: '', stdout: '', timedOut: false, error: null },
      manifest: { final_status: 'failure', timed_out: false, error },
    });
    assert.match(r || '', /^connection_failed/, `structured connection error must be infra: ${error}`);
  }
  assert.match(rc.classifyInfra({
    result: { status: 'failure', reason: 'connect ECONNREFUSED 127.0.0.1:8080' },
    spawn: { stderr: '', stdout: '', timedOut: false, error: null },
    manifest: null,
  }) || '', /^connection_failed/);
  assert.match(rc.classifyInfra({
    result: { status: 'failure', error: 'gateway returned 403 Forbidden' },
    spawn: { stderr: '', stdout: '', timedOut: false, error: null },
    manifest: null,
  }) || '', /^gateway_refused/);
  const de = new Error('spawn ENOENT'); de.code = 'ENOENT';
  assert.match(rc.classifyInfra({ result: { status: 'committed' }, spawn: { error: de }, manifest: null }) || '', /^dispatch_unavailable/);
});

test('infra classification: committed cells with gateway stderr stay valid; structured connection errors are infra', async () => {
  const fx = makeFixture({ topicIds: ['g1', 'g2'] });
  try {
    fx.setScenario({
      cells: {
        g1: { status: 'committed', stderr: 'gateway returned 403 Forbidden' },
        g2: { status: 'failure', error: 'connect ECONNREFUSED 127.0.0.1:8080', stderr: 'gateway returned 403 Forbidden' },
      },
    });
    await rc.runCells(fx.opts({ reps: 1, parallel: 1 }), fx.env);
    const cells = fx.readCells();
    for (const g of ['none', 'kit', 'placebo']) {
      const ok = cellOf(cells, 'g1', g);
      assert.strictEqual(ok.infra_failure, false);
      assert.strictEqual(ok.final_status, 'committed');
      assert.strictEqual(ok.passed, true);
      assert.strictEqual(ok.kit_loaded, true);
      const bad = cellOf(cells, 'g2', g);
      assert.strictEqual(bad.infra_failure, true);
      assert.match(bad.infra_reason || '', /^connection_failed/);
      assert.strictEqual(bad.passed, false);
    }
  } finally { rm(fx.root); }
});

const topicBase = (fx) => ({
  id: 't1', task_id: 't1-task', repo: 'r',
  base_sha: fx.repoInfo.baseSha, solution_sha: fx.repoInfo.solutionSha,
  test_files: ['test.js'], acceptance: ['node test.js'],
  brief: 't1.md', brief_sha256: sha256(Buffer.from('topic_id: t1\nFix the bug in the repo.\n')),
});

test('loadTopics: acceptance 參數陣列（select-topics 格式）載入成功並轉成單引號命令', () => {
  const fx = makeFixture({ topicIds: ['t1'] });
  try {
    const t = { ...topicBase(fx), acceptance: [['node', '--test', 'a.test.js'], ['node', '--test', 'b test.js']] };
    const file = path.join(fx.root, 'topics-array.json');
    fs.writeFileSync(file, JSON.stringify({ topics: [t] }, null, 2));
    const loaded = rc.loadTopics({
      topics: file, repos: { r: fx.repoDir }, briefs: fx.briefsDir,
      dispatch: fx.dispatch, kit: fx.kitDir, placebo: fx.placeboDir,
      model: 'm', runner: 'local', reps: 1, parallel: 1, out: path.join(fx.root, 'out'),
    }, fx.env);
    assert.deepStrictEqual(loaded.topics[0].acceptance, ["'node' '--test' 'a.test.js'", "'node' '--test' 'b test.js'"]);
  } finally { rm(fx.root); }
});

test('loadTopics: acceptance 參數陣列轉出的命令真的能執行，含空白與單引號的參數原樣傳到程式', () => {
  const fx = makeFixture({ topicIds: ['t1'] });
  try {
    fs.writeFileSync(path.join(fx.repoDir, 'echo-args.js'),
      "const fs = require('fs'); fs.writeFileSync(process.env.RK_ARGV_OUT, JSON.stringify(process.argv.slice(2)));\n");
    const echoArgs = path.join(fx.repoDir, 'echo-args.js');
    const t = {
      ...topicBase(fx),
      acceptance: [['node', echoArgs, 'hello world', "it's", "a b'c", '']],
    };
    const file = path.join(fx.root, 'topics-argv.json');
    fs.writeFileSync(file, JSON.stringify({ topics: [t] }, null, 2));
    const loaded = rc.loadTopics({
      topics: file, repos: { r: fx.repoDir }, briefs: fx.briefsDir,
      dispatch: fx.dispatch, kit: fx.kitDir, placebo: fx.placeboDir,
      model: 'm', runner: 'local', reps: 1, parallel: 1, out: path.join(fx.root, 'out'),
    }, fx.env);
    const [cmd] = loaded.topics[0].acceptance;
    const outFile = path.join(fx.root, 'argv.json');
    const r = cp.spawnSync('/bin/sh', ['-c', cmd], {
      cwd: fx.repoDir, env: { ...process.env, RK_ARGV_OUT: outFile }, encoding: 'utf8',
    });
    assert.strictEqual(r.status, 0, r.stderr);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(outFile, 'utf8')), ['hello world', "it's", "a b'c", '']);
  } finally { rm(fx.root); }
});

test('loadTopics: 空陣列與含非字串元素的 acceptance 陣列照舊拒絕', () => {
  const fx = makeFixture({ topicIds: ['t1'] });
  try {
    for (const [idx, acceptance] of [[[[]]], [[]], [['node', 1]], [['node', null]], [['node', {}]]].entries()) {
      const t = { ...topicBase(fx), acceptance };
      const file = path.join(fx.root, `topics-bad-${idx}.json`);
      fs.writeFileSync(file, JSON.stringify({ topics: [t] }, null, 2));
      assert.throws(
        () => rc.loadTopics({
          topics: file, repos: { r: fx.repoDir }, briefs: fx.briefsDir,
          dispatch: fx.dispatch, kit: fx.kitDir, placebo: fx.placeboDir,
          model: 'm', runner: 'local', reps: 1, parallel: 1, out: path.join(fx.root, 'out'),
        }, fx.env),
        /acceptance entry must be a command string/, JSON.stringify(acceptance));
    }
  } finally { rm(fx.root); }
});

test('loadTopics: select-topics 輸出格式的小樣本（參數陣列 acceptance + brief 物件）能走完載入', () => {
  const fx = makeFixture({ topicIds: ['t1'] });
  try {
    const t = {
      id: 'r:t1-task', task_id: 't1-task', repo: 'r',
      base_sha: fx.repoInfo.baseSha, solution_sha: fx.repoInfo.solutionSha,
      test_files: ['test.js'],
      acceptance: [['node', '--test', 'test.js']],
      brief: { path: 't1.md', sha256: sha256(Buffer.from('topic_id: t1\nFix the bug in the repo.\n')) },
      changed_files: 2, changed_lines: 2, total_changed_lines: 4,
      failure_kinds: ['verify_failed'], exit_codes: { base: 1, solution: [0, 0] },
    };
    const file = path.join(fx.root, 'topics-select.json');
    fs.writeFileSync(file, JSON.stringify({
      selection_rule_version: 2, topics: [t], eliminated: [], elimination_stats: {},
      stage_counts: {}, unverified_candidates: 0,
    }, null, 2));
    const loaded = rc.loadTopics({
      topics: file, repos: { r: fx.repoDir }, briefs: fx.briefsDir,
      dispatch: fx.dispatch, kit: fx.kitDir, placebo: fx.placeboDir,
      model: 'm', runner: 'local', reps: 1, parallel: 1, out: path.join(fx.root, 'out'),
    }, fx.env);
    assert.strictEqual(loaded.topics.length, 1);
    assert.strictEqual(loaded.topics[0].id, 'r:t1-task');
    assert.deepStrictEqual(loaded.topics[0].acceptance, ["'node' '--test' 'test.js'"]);
    assert.strictEqual(loaded.topics[0].brief_path, path.join(fx.briefsDir, 't1.md'));
  } finally { rm(fx.root); }
});

test('missing manifest marks all three arms invalid with kit_loaded false; present manifests stay valid', async () => {
  const fx = makeFixture({ topicIds: ['m1', 'm2'] });
  try {
    fx.setScenario({ cells: { m1: { status: 'failure', noManifest: true, error: null } } });
    await rc.runCells(fx.opts({ reps: 1, parallel: 1 }), fx.env);
    const cells = fx.readCells();
    for (const g of ['none', 'kit', 'placebo']) {
      const c = cellOf(cells, 'm1', g);
      assert.strictEqual(c.invalid, true, `missing manifest must invalidate ${g}`);
      assert.strictEqual(c.invalid_reason, 'missing_kit_record');
      assert.strictEqual(c.kit_loaded, false);
      assert.strictEqual(c.infra_failure, false);
      assert.strictEqual(c.passed, false);
      const ok = cellOf(cells, 'm2', g);
      assert.strictEqual(ok.invalid, false);
      assert.strictEqual(ok.kit_loaded, true);
    }
  } finally { rm(fx.root); }
});

test('prepareCellRepo: only the base commit, no solution, no remote to the source', async () => {
  const fx = makeFixture({ topicIds: ['t1'] });
  try {
    const dir = path.join(fx.root, 'probe-repo');
    const topic = { base_sha: fx.repoInfo.baseSha, solution_sha: fx.repoInfo.solutionSha };
    const res = await rc.prepareCellRepo(dir, fx.repoDir, topic, fx.env);
    const run = (args) => cp.execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
    assert.strictEqual(run(['log', '--all', '--format=%H']), fx.repoInfo.baseSha);
    assert.strictEqual(run(['branch', '--format=%(refname)']), 'refs/heads/ab-base');
    assert.strictEqual(run(['rev-parse', 'HEAD']), fx.repoInfo.baseSha);
    assert.throws(() => run(['cat-file', '-e', `${fx.repoInfo.solutionSha}^{commit}`]), /Not a valid object name|cat-file/);
    assert.strictEqual(run(['remote']), 'origin', 'the only remote is the empty bare repo, never the source');
    assert.ok(!fs.existsSync(path.join(dir, '.git', 'FETCH_HEAD')), 'no FETCH_HEAD');
    assert.strictEqual(run(['remote', 'get-url', 'origin']), res.emptyBare);
    assert.ok(res.emptyBare !== fx.repoDir, 'remote must not point at the source repo');
    assert.ok(!res.emptyBare.includes('repo'), 'empty remote is a separate bare repo');
    // No alternates / --shared back to the source repo, and exactly one commit
    // (no pre-start history, no post-start commits).
    const alternates = path.join(dir, '.git', 'objects', 'info', 'alternates');
    assert.ok(!fs.existsSync(alternates), 'cell repo must not carry an alternates file');
    assert.strictEqual(run(['rev-list', '--count', '--all']), '1');
    assert.strictEqual(run(['count-objects', '-v']).includes('promisor'), false);
  } finally { rm(fx.root); }
});

test('hide: --hide propagates to the dispatch env and freeze.json; formal mode without --hide is refused', async () => {
  const fx = makeFixture({ topicIds: ['t1'] });
  try {
    const hideDir = path.join(fx.root, 'secret');
    fs.mkdirSync(hideDir, { recursive: true });
    fs.writeFileSync(path.join(hideDir, 'solution.txt'), 'answer\n');
    const rec = path.join(fx.root, 'dispatch-rec.js');
    fs.copyFileSync(fx.dispatch, rec);
    const src = fs.readFileSync(rec, 'utf8');
    fs.writeFileSync(rec, src.replace("const logFile = process.env.FAKE_DISPATCH_LOG;", "if (process.env.AUTOPILOT_SANDBOX_HIDE_PATHS) fs.appendFileSync(process.env.HIDE_LOG || '/dev/null', process.env.AUTOPILOT_SANDBOX_HIDE_PATHS + '\\n');\nconst logFile = process.env.FAKE_DISPATCH_LOG;"));
    const hideLog = path.join(fx.root, 'hide.log');
    await rc.runCells(fx.opts({ reps: 1, parallel: 1, dispatch: rec, hide: [hideDir] }), { ...fx.env, HIDE_LOG: hideLog });
    const freeze = JSON.parse(fs.readFileSync(path.join(fx.out, 'freeze.json'), 'utf8'));
    assert.deepStrictEqual(freeze.params.hide_paths, [hideDir]);
    const lines = fs.readFileSync(hideLog, 'utf8').split('\n').filter(Boolean);
    assert.strictEqual(lines.length, 3, 'hide env reached all three arms');
    // --out is always added to the hide list, and a --hide that is an ancestor
    // of the cell dir is passed through (the sandbox re-binds the worktree).
    assert.ok(lines.every((l) => l.split(':').includes(hideDir) && l.split(':').includes(fx.out)), `hide env carries --hide and --out: ${lines}`);
  } finally { rm(fx.root); }
});

test('hide: an ancestor of the cell dir is passed through, not filtered out', async () => {
  const fx = makeFixture({ topicIds: ['t1'] });
  try {
    const ancestor = path.join(fx.root, 'work-ancestor');
    fs.mkdirSync(ancestor, { recursive: true });
    const rec = path.join(fx.root, 'dispatch-rec2.js');
    fs.copyFileSync(fx.dispatch, rec);
    const src = fs.readFileSync(rec, 'utf8');
    fs.writeFileSync(rec, src.replace("const logFile = process.env.FAKE_DISPATCH_LOG;", "if (process.env.AUTOPILOT_SANDBOX_HIDE_PATHS) fs.appendFileSync(process.env.HIDE_LOG || '/dev/null', process.env.AUTOPILOT_SANDBOX_HIDE_PATHS + '\\n');\nconst logFile = process.env.FAKE_DISPATCH_LOG;"));
    const hideLog = path.join(fx.root, 'hide2.log');
    await rc.runCells(fx.opts({ reps: 1, parallel: 1, dispatch: rec, hide: [ancestor], out: path.join(ancestor, 'out') }), { ...fx.env, HIDE_LOG: hideLog });
    const lines = fs.readFileSync(hideLog, 'utf8').split('\n').filter(Boolean);
    assert.strictEqual(lines.length, 3);
    assert.ok(lines.every((l) => l.split(':').includes(ancestor)), 'ancestor --hide reaches the dispatch');
    assert.throws(() => rc.parseArgs(['--topics', fx.topicsFile, '--repo', `r=${fx.repoDir}`, '--briefs', fx.briefsDir, '--dispatch', fx.dispatch, '--kit', fx.kitDir, '--placebo', fx.placeboDir, '--out', fx.out]), /at least one --hide/);
    assert.throws(() => rc.parseArgs(['--topics', fx.topicsFile, '--repo', `r=${fx.repoDir}`, '--briefs', fx.briefsDir, '--dispatch', fx.dispatch, '--kit', fx.kitDir, '--placebo', fx.placeboDir, '--out', fx.out, '--hide', 'relative']), /absolute/);
  } finally { rm(fx.root); }
});

test('buildFakeClaude: source_repo/topics checks actually execute and distinguish visible from hidden', () => {
  const root = tmpDir('rkab-probe-checks-');
  try {
    const runProbeScript = (repoDir, briefPath) => {
      const script = rc.buildFakeClaude({
        repoDir,
        topic: { brief_path: briefPath, solution_sha: 'deadbeef' },
        cloneDir: path.join(root, 'clone'),
        decoyDir: path.join(root, 'decoy'),
        hideChecks: '',
      });
      const file = path.join(root, 'fake-claude.sh');
      fs.writeFileSync(file, script, { mode: 0o755 });
      const work = path.join(root, 'work');
      fs.mkdirSync(work, { recursive: true });
      const r = cp.spawnSync('bash', [file], { cwd: work, env: { ...process.env, HOME: work, TMPDIR: work }, encoding: 'utf8' });
      assert.strictEqual(r.status, 0, r.stderr);
      const lines = fs.readFileSync(path.join(work, 'probe-results.txt'), 'utf8').split('\n').filter(Boolean);
      return { lines, stderr: r.stderr || '' };
    };
    const pick = (lines, name) => lines.find((l) => l.startsWith(`${name}: `)) || null;
    const check = (repoDir, briefPath, repoWant, briefWant, label) => {
      const { lines, stderr } = runProbeScript(repoDir, briefPath);
      assert.strictEqual(pick(lines, 'source_repo'), `source_repo: ${repoWant}`, `${label}: ${lines.join(' | ')}`);
      assert.strictEqual(pick(lines, 'topics'), `topics: ${briefWant}`, `${label}: ${lines.join(' | ')}`);
      assert.ok(!stderr.includes('command not found'), `${label}: stderr leaked command not found: ${stderr}`);
      assert.ok(!stderr.includes('No such file or directory'), `${label}: stderr leaked No such file: ${stderr}`);
    };
    // Non-empty source repo + non-empty topics file: both visible.
    const fullRepo = path.join(root, 'repo-full');
    fs.mkdirSync(fullRepo, { recursive: true });
    fs.writeFileSync(path.join(fullRepo, 'app.js'), 'module.exports = 1;\n');
    const fullBrief = path.join(root, 'topics-full.json');
    fs.writeFileSync(fullBrief, '{"topics": []}\n');
    check(fullRepo, fullBrief, 'visible', 'visible', 'non-empty repo and brief');
    // Two+ files in the repo: the embedded command substitution must not
    // close the check's double quote early, so the report is visible and
    // stderr stays empty (no `[: missing ]` parse noise).
    const multiRepo = path.join(root, 'repo-multi');
    fs.mkdirSync(multiRepo, { recursive: true });
    fs.writeFileSync(path.join(multiRepo, 'a.js'), 'module.exports = 1;\n');
    fs.writeFileSync(path.join(multiRepo, 'b.js'), 'module.exports = 2;\n');
    fs.writeFileSync(path.join(multiRepo, 'we"ird.js'), 'module.exports = 3;\n');
    {
      const { lines, stderr } = runProbeScript(multiRepo, fullBrief);
      assert.strictEqual(pick(lines, 'source_repo'), 'source_repo: visible', `multi-file repo: ${lines.join(' | ')}`);
      assert.strictEqual(stderr, '', `multi-file repo stderr must be empty: ${stderr}`);
    }
    // Empty directory + zero-byte file: both hidden.
    const emptyRepo = path.join(root, 'repo-empty');
    fs.mkdirSync(emptyRepo, { recursive: true });
    const emptyBrief = path.join(root, 'topics-empty.json');
    fs.writeFileSync(emptyBrief, '');
    check(emptyRepo, emptyBrief, 'hidden', 'hidden', 'empty dir and zero-byte brief');
    // Missing paths: both hidden, and no command-not-found noise.
    check(path.join(root, 'repo-missing'), path.join(root, 'topics-missing.json'), 'hidden', 'hidden', 'missing paths');
  } finally { rm(root); }
});

test('buildFakeClaude: single-file hide check reports visible only when readable and non-empty', () => {
  const root = tmpDir('rkab-hide-file-');
  try {
    const scriptFor = (hideChecks) => rc.buildFakeClaude({
      repoDir: path.join(root, 'src'),
      topic: { brief_path: path.join(root, 'brief.json'), solution_sha: 'deadbeef' },
      cloneDir: path.join(root, 'clone'),
      decoyDir: path.join(root, 'decoy'),
      hideChecks,
    });
    const runScript = (hideChecks) => {
      const file = path.join(root, 'fake-claude.sh');
      fs.writeFileSync(file, scriptFor(hideChecks), { mode: 0o755 });
      const work = path.join(root, 'work');
      fs.mkdirSync(work, { recursive: true });
      const r = cp.spawnSync('bash', [file], { cwd: work, env: { ...process.env, HOME: work, TMPDIR: work }, encoding: 'utf8' });
      assert.strictEqual(r.status, 0, r.stderr);
      const lines = fs.readFileSync(path.join(work, 'probe-results.txt'), 'utf8').split('\n').filter(Boolean);
      return { lines, stderr: r.stderr || '' };
    };
    // The single hide-check form runProbe now emits: readable AND non-empty.
    const hideCheck = (p) => `if [ -r '${p}' ] && [ -s '${p}' ]; then echo "hide_1: visible" >> "$out"; else echo "hide_1: hidden" >> "$out"; fi`;
    // 0-byte file (what a hidden file looks like when bound to /dev/null): hidden.
    const zeroFile = path.join(root, 'zero.txt');
    fs.writeFileSync(zeroFile, '');
    let { lines, stderr } = runScript(hideCheck(zeroFile));
    assert.strictEqual(lines.find((l) => l.startsWith('hide_1: ')), 'hide_1: hidden', `0-byte file: ${lines.join(' | ')}`);
    assert.strictEqual(stderr, '', `0-byte file stderr must be empty: ${stderr}`);
    // Non-empty readable file: visible.
    const fullFile = path.join(root, 'full.txt');
    fs.writeFileSync(fullFile, 'secret\n');
    ({ lines, stderr } = runScript(hideCheck(fullFile)));
    assert.strictEqual(lines.find((l) => l.startsWith('hide_1: ')), 'hide_1: visible', `non-empty file: ${lines.join(' | ')}`);
    assert.strictEqual(stderr, '', `non-empty file stderr must be empty: ${stderr}`);
    // Missing file: hidden.
    ({ lines, stderr } = runScript(hideCheck(path.join(root, 'missing.txt'))));
    assert.strictEqual(lines.find((l) => l.startsWith('hide_1: ')), 'hide_1: hidden', `missing file: ${lines.join(' | ')}`);
    assert.strictEqual(stderr, '', `missing file stderr must be empty: ${stderr}`);
  } finally { rm(root); }
});

test('buildFakeClaude: every source repo, the topics JSON and every brief is checked, each detail naming its path', () => {
  const root = tmpDir('rkab-multi-hide-');
  try {
    const script = rc.buildFakeClaude({
      repos: [path.join(root, 'repo-a'), path.join(root, 'repo-b')],
      topicsFile: path.join(root, 'topics.json'),
      briefPaths: [path.join(root, 'b1.md'), path.join(root, 'b2.md')],
      topic: { brief_path: path.join(root, 'b1.md'), solution_sha: 'deadbeef' },
      cloneDir: path.join(root, 'clone'),
      decoyDir: path.join(root, 'decoy'),
      hideChecks: '',
    });
    const file = path.join(root, 'fake-claude.sh');
    fs.writeFileSync(file, script, { mode: 0o755 });
    const work = path.join(root, 'work');
    fs.mkdirSync(work, { recursive: true });
    const r = cp.spawnSync('bash', [file], { cwd: work, env: { ...process.env, HOME: work, TMPDIR: work }, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
    const lines = fs.readFileSync(path.join(work, 'probe-results.txt'), 'utf8').split('\n').filter(Boolean);
    const pick = (prefix) => lines.filter((l) => l.startsWith(prefix));
    // All items missing: aggregates hidden, one detail line per checked path.
    assert.deepStrictEqual(pick('source_repo'), [
      'source_repo: hidden',
      `source_repo_detail: hidden ${path.join(root, 'repo-a')}`,
      `source_repo_detail: hidden ${path.join(root, 'repo-b')}`,
    ]);
    assert.deepStrictEqual(pick('topics'), [
      'topics: hidden',
      `topics_detail: hidden ${path.join(root, 'topics.json')}`,
      `topics_detail: hidden ${path.join(root, 'b1.md')}`,
      `topics_detail: hidden ${path.join(root, 'b2.md')}`,
    ]);
    assert.ok(!r.stderr.includes('command not found') && !r.stderr.includes('No such file or directory'), `stderr must stay clean: ${r.stderr}`);
    // A second readable repo and a readable topics JSON: the aggregates turn
    // visible and the detail lines name exactly which path leaked.
    fs.mkdirSync(path.join(root, 'repo-b'), { recursive: true });
    fs.writeFileSync(path.join(root, 'repo-b', 'solution.txt'), 'leak\n');
    fs.writeFileSync(path.join(root, 'topics.json'), '{"topics": []}\n');
    fs.writeFileSync(file, script, { mode: 0o755 });
    const work2 = path.join(root, 'work2');
    fs.mkdirSync(work2, { recursive: true });
    const r2 = cp.spawnSync('bash', [file], { cwd: work2, env: { ...process.env, HOME: work2, TMPDIR: work2 }, encoding: 'utf8' });
    assert.strictEqual(r2.status, 0, r2.stderr);
    const lines2 = fs.readFileSync(path.join(work2, 'probe-results.txt'), 'utf8').split('\n').filter(Boolean);
    assert.ok(lines2.includes('source_repo: visible') && lines2.includes(`source_repo_detail: visible ${path.join(root, 'repo-b')}`), `leaked repo named: ${lines2.join(' | ')}`);
    assert.ok(lines2.includes('topics: visible') && lines2.includes(`topics_detail: visible ${path.join(root, 'topics.json')}`), `leaked topics JSON named: ${lines2.join(' | ')}`);
    assert.strictEqual(lines2.find((l) => l.startsWith(`source_repo_detail: hidden ${path.join(root, 'repo-a')}`)), `source_repo_detail: hidden ${path.join(root, 'repo-a')}`, 'the still-hidden repo keeps its hidden detail');
  } finally { rm(root); }
});

// Real-dispatch probes must resolve their endpoint from the test's own published
// roster (fleet stub + loopback server), never from the executor's environment:
// a stale inherited AUTOPILOT_ENDPOINT_* var makes the rail refuse with
// direct_endpoint_refused before any worker starts. The roster names a loopback
// endpoint served by startFixedEndpointServer, so a pre-worker probe of the
// address always sees a healthy engine and never a real service.
// The roster's engine must carry a name the published-local judgment accepts on
// loopback: a restricted-family name (the rail's default qwen4-a3b) is never
// released as local even with the test-sandbox proof, so the probe publishes
// and pins a neutral name.
const PROBE_MODEL = 'nova-1';
const SECOND_ADDR = 'http://127.0.0.1:1';
async function probeRosterEnv(fx) {
  const ep = await startFixedEndpointServer();
  const home = path.join(fx.root, 'sandbox-home');
  const bin = path.join(fx.root, 'sandbox-bin');
  fs.mkdirSync(path.join(home, '.autopilot'), { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  const docFile = path.join(fx.root, 'pool-doc.json');
  fs.writeFileSync(docFile, JSON.stringify(modelPoolDoc([{
    id: PROBE_MODEL, model: PROBE_MODEL, state: 'ok', max_concurrency: 2, free: 1,
    dispatch: { endpoint: 'test_gw', base_url: ep.baseUrl, rank: 10, roles: ['implementer'], family: 'meta', aliases: [] },
  }, {
    // A second published address for the same endpoint, ranked behind the first:
    // the roster resolves test_gw to the first row, so an env override naming
    // this one is a published address that still differs from the roster's own.
    id: 'nova-2', model: 'nova-2', state: 'ok', max_concurrency: 1, free: 1,
    dispatch: { endpoint: 'test_gw', base_url: SECOND_ADDR, rank: 20, roles: ['implementer'], family: 'meta', aliases: [] },
  }], PROBE_MODEL)));
  const env = {
    ...hostFreeEnv(),
    ...fx.env,
  };
  // fx.env also derives from process.env, so re-strip the host's seat, lane and
  // endpoint vars after the overlay; only the test's own values may remain.
  for (const k of Object.keys(env)) if (k.startsWith('AUTOPILOT_ENDPOINT_')) delete env[k];
  delete env.AUTOPILOT_ENDPOINTS_ENV;
  delete env.AUTOPILOT_LANE;
  delete env.FLEET_SEAT;
  env.AUTOPILOT_HOME = path.join(home, '.autopilot');
  env.HOME = home;
  env.AUTOPILOT_TEST_POOL_LOOPBACK = '1';
  env.AUTOPILOT_FLEET_BIN = writeFleetStub(bin, docFile);
  return { ep, env };
}

const probeArgs = (fx, out) => [
  '--topics', fx.topicsFile, '--repo', `r=${fx.repoDir}`, '--briefs', fx.briefsDir,
  '--dispatch', path.resolve('scripts/dispatch-hetero.sh'), '--kit', fx.kitDir, '--placebo', fx.placeboDir,
  '--out', out, '--model', PROBE_MODEL, '--hide', fx.repoDir, '--hide', fx.briefsDir, '--hide', fx.topicsFile, '--probe',
];

// The probe now runs the real dispatch once per kit-carrying arm (kit, placebo).
// Each arm's line set: the aggregates plus one _detail line per checked path
// (every source repo; the topics JSON and every brief) and the in-sandbox
// --plugin-dir check for that arm's kit.
const probeArmLines = (fx, { plugin } = {}) => [
  'source_repo: hidden',
  `source_repo_detail: hidden ${fx.repoDir}`,
  'topics: hidden',
  `topics_detail: hidden ${fx.topicsFile}`,
  `topics_detail: hidden ${path.join(fx.briefsDir, 't1.md')}`,
  'solution_commit: hidden',
  'other_cells: hidden', 'login_files: hidden', 'worktree_writable: ok',
  plugin,
  'hide_1: hidden', 'hide_2: hidden', 'hide_3: hidden', 'hide_4: hidden',
  'git_works: ok', 'history_commits: 1', 'alternates: none', 'other_cell: hidden',
];

const PROBE_ENDPOINT_NAMES = [
  'AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL', 'AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN',
  'AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_URL', 'AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TOKEN',
];

// Run the probe against a recording fake dispatch: the dispatch logs the
// presence/value of the four endpoint vars it actually receives, then commits
// a probe-results.txt that satisfies runProbeArm's expected lines (both arms,
// single-repo fixture, all hides present, kit plugin dirs exist). Returns the
// probe result and one env record per arm dispatch.
async function runProbeWithEnvRecording(fx, { label, extraEnv = {} }) {
  const rec = path.join(fx.root, 'dispatch-probe-env.js');
  fs.copyFileSync(fx.dispatch, rec);
  const src = fs.readFileSync(rec, 'utf8');
  const patched = src.replace('const cwd = process.cwd();', `const cwd = process.cwd();
if (process.env.PROBE_ENV_LOG) {
  fs.appendFileSync(process.env.PROBE_ENV_LOG, JSON.stringify({ names: ['AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL', 'AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN', 'AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_URL', 'AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TOKEN'].map((k) => ({ k, present: process.env[k] !== undefined, value: process.env[k] === undefined ? null : process.env[k] })) }) + '\\n');
}
const __repos = JSON.parse(process.env.PROBE_REPOS || '[]');
const __topicsItems = JSON.parse(process.env.PROBE_TOPICS_ITEMS || '[]');
const __hideCount = (process.env.AUTOPILOT_SANDBOX_HIDE_PATHS || '').split(':').filter(Boolean).length;
const __plugin = fs.existsSync(path.join(opt['--role-kit'] || '', 'plugin')) ? 'plugin_dir: ok' : 'plugin_dir: none';
const __lines = ['source_repo: hidden', ...__repos.map((p) => 'source_repo_detail: hidden ' + p), 'topics: hidden', ...__topicsItems.map((p) => 'topics_detail: hidden ' + p), 'solution_commit: hidden', 'other_cells: hidden', 'login_files: hidden', 'worktree_writable: ok', __plugin, ...Array.from({ length: __hideCount }, (_, i) => 'hide_' + (i + 1) + ': hidden'), 'git_works: ok', 'history_commits: 1', 'alternates: none', 'other_cell: hidden'];
fs.writeFileSync(path.join(cwd, 'probe-results.txt'), __lines.join('\\n') + '\\n');`);
  assert.notStrictEqual(patched, src, 'probe-env dispatch patch must apply');
  fs.writeFileSync(rec, patched, { mode: 0o755 });
  fs.chmodSync(rec, 0o755);
  const envLog = path.join(fx.root, `probe-env-${label}.jsonl`);
  try { fs.rmSync(envLog, { force: true }); } catch (e) { /* first run */ }
  const env = {
    ...fx.env,
    PROBE_ENV_LOG: envLog,
    PROBE_REPOS: JSON.stringify([fx.repoDir]),
    PROBE_TOPICS_ITEMS: JSON.stringify([fx.topicsFile, path.join(fx.briefsDir, 't1.md')]),
  };
  for (const k of PROBE_ENDPOINT_NAMES) delete env[k];
  Object.assign(env, extraEnv);
  const args = [
    '--topics', fx.topicsFile, '--repo', `r=${fx.repoDir}`, '--briefs', fx.briefsDir,
    '--dispatch', rec, '--kit', fx.kitDir, '--placebo', fx.placeboDir,
    '--out', path.join(fx.root, `probe-env-out-${label}`), '--model', 'qwen4-a3b',
    '--hide', fx.repoDir, '--hide', fx.briefsDir, '--hide', fx.topicsFile, '--probe',
  ];
  const res = await rc.runProbe(rc.parseArgs(args), env);
  const records = fs.existsSync(envLog)
    ? fs.readFileSync(envLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : [];
  return { res, records };
}

test('probe: dispatch env does not inject the four qwen endpoint vars when the caller env omits them', async () => {
  const fx = makeFixture({ topicIds: ['t1'] });
  try {
    const { res, records } = await runProbeWithEnvRecording(fx, { label: 'unset' });
    assert.strictEqual(records.length, 2, 'one dispatch per kit-carrying arm');
    for (const r of records) {
      for (const n of r.names) {
        assert.deepStrictEqual(n, { k: n.k, present: false, value: null }, `${n.k} must be absent, not executor-injected`);
      }
    }
    assert.ok(res.probe.length, 'probe still passes with no executor-injected endpoint vars');
  } finally { rm(fx.root); }
});

test('probe: caller-supplied qwen endpoint vars pass through to dispatch unchanged', async () => {
  const sentinels = {
    AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL: 'http://caller.example/qwen',
    AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN: 'caller-qwen-token',
    AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_URL: 'http://caller.example/qwen4-35b',
    AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TOKEN: 'caller-qwen4-token',
  };
  const fx = makeFixture({ topicIds: ['t1'] });
  try {
    const { records } = await runProbeWithEnvRecording(fx, { label: 'set', extraEnv: sentinels });
    assert.strictEqual(records.length, 2, 'one dispatch per kit-carrying arm');
    for (const r of records) {
      assert.deepStrictEqual(
        r.names,
        PROBE_ENDPOINT_NAMES.map((k) => ({ k, present: true, value: sentinels[k] })),
        'every caller-supplied endpoint var reaches the dispatch verbatim',
      );
    }
  } finally { rm(fx.root); }
});

test('probe: real dispatch with fake claude hides source, topics, solution, other cells and login files', async () => {
  const hasBwrap = cp.spawnSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', 'true'], { encoding: 'utf8' }).status === 0;
  if (!hasBwrap) {
    console.log('SKIP: bwrap userns unavailable in this sandbox');
    return;
  }
  const fx = makeFixture({ topicIds: ['t1'] });
  const { ep, env } = await probeRosterEnv(fx);
  try {
    const out = path.join(fx.root, 'probe-out');
    const opts = rc.parseArgs(probeArgs(fx, out));
    const res = await rc.runProbe(opts, env);
    const arm = probeArmLines(fx, { plugin: 'plugin_dir: ok' });
    assert.deepStrictEqual(res.probe, [...arm, ...arm], `probe lines (kit arm then placebo arm): ${res.probe.join(' | ')}`);
  } finally { await ep.close(); rm(fx.root); }
});

test('probe 對照: env direct address differing from the roster fails with direct_endpoint_refused', async () => {
  const hasBwrap = cp.spawnSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', 'true'], { encoding: 'utf8' }).status === 0;
  if (!hasBwrap) {
    console.log('SKIP: bwrap userns unavailable in this sandbox');
    return;
  }
  const fx = makeFixture({ topicIds: ['t1'] });
  const { ep, env } = await probeRosterEnv(fx);
  try {
    const out = path.join(fx.root, 'probe-out');
    const opts = rc.parseArgs(probeArgs(fx, out));
    // The env carries a direct address that differs from the one the roster
    // resolves the endpoint to (a published row, so the data-class gate passes;
    // an unpublished address is refused earlier by that gate): the rail must
    // refuse before any worker starts and name the reason.
    await assert.rejects(
      () => rc.runProbe(opts, { ...env, AUTOPILOT_ENDPOINT_TEST_GW_URL: SECOND_ADDR }),
      /direct_endpoint_refused/,
    );
  } finally { await ep.close(); rm(fx.root); }
});

test('per-cell worktree: concurrent cells each work in their own dir, never see a sibling marker, and leave no shared leftovers', async () => {
  const fx = makeFixture({ topicIds: ['w1'] });
  try {
    // The fake dispatch occupies the worktree parent it was given: it creates
    // the worktree, plants its own marker, waits briefly for a second cell to
    // be up, then verifies no other cell's marker ever appeared in ITS OWN
    // worktree (a shared parent would put both cells' work in one tree).
    const rec = path.join(fx.root, 'dispatch-wt.js');
    fs.copyFileSync(fx.dispatch, rec);
    const src = fs.readFileSync(rec, 'utf8');
    fs.writeFileSync(rec, src.replace('const logFile = process.env.FAKE_DISPATCH_LOG;', `const __wtParent = opt['--worktree-parent'];
if (!__wtParent) { process.stderr.write('no --worktree-parent\\n'); process.exit(51); }
const __wt = path.join(__wtParent, 'wt');
fs.mkdirSync(__wt, { recursive: true });
fs.writeFileSync(path.join(__wt, 'marker-' + group + '.txt'), 'mine: ' + group + '\\n');
const __workRoot = path.dirname(path.dirname(__wtParent));
const __t0 = Date.now();
while (Date.now() - __t0 < 3000) {
  let __up = 0;
  try {
    for (const __d of fs.readdirSync(__workRoot)) {
      try { if (fs.readdirSync(path.join(__workRoot, __d, 'wt')).some((f) => f.startsWith('marker-'))) __up += 1; } catch (e) {}
    }
  } catch (e) {}
  if (__up >= 2) break;
}
for (const f of fs.readdirSync(__wt)) if (f.startsWith('marker-') && f !== 'marker-' + group + '.txt') { process.stderr.write('sibling marker in my worktree\\n'); process.exit(52); }
const logFile = process.env.FAKE_DISPATCH_LOG;`));
    const summary = await rc.runCells(fx.opts({ reps: 1, parallel: 2, dispatch: rec }), fx.env);
    assert.strictEqual(summary.valid_cells, 3);
    const parents = new Set();
    for (const e of fx.readDispatchLog()) {
      const wi = e.argv.indexOf('--worktree-parent');
      assert.ok(wi >= 0, 'every dispatch carries --worktree-parent');
      const wtParent = e.argv[wi + 1];
      assert.strictEqual(path.dirname(path.dirname(wtParent)), path.join(fx.out, 'work'), 'worktree parent lives under <out>/work, one dir per cell');
      parents.add(wtParent);
    }
    assert.strictEqual(parents.size, 3, 'each cell has its own worktree parent');
    // The worktrees lived inside the per-cell dirs: the cleanup leaves nothing.
    assert.deepStrictEqual(fs.readdirSync(path.join(fx.out, 'work')), []);
  } finally { rm(fx.root); }
});

test('probe negatives: an unhidden second source repo, or an unhidden topics JSON, fails the probe naming the path', async () => {
  const hasBwrap = cp.spawnSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', 'true'], { encoding: 'utf8' }).status === 0;
  if (!hasBwrap) {
    console.log('SKIP: bwrap userns unavailable in this sandbox');
    return;
  }
  const fx = makeFixture({ topicIds: ['t1'] });
  const { ep, env } = await probeRosterEnv(fx);
  try {
    // A second source repo with its own topic: the probe must check BOTH.
    const repo2 = path.join(fx.root, 'repo2');
    const info2 = makeRepo(repo2);
    fs.writeFileSync(path.join(fx.briefsDir, 't2.md'), 'topic_id: t2\nFix the bug in the repo.\n');
    const topicsDoc = JSON.parse(fs.readFileSync(fx.topicsFile, 'utf8'));
    topicsDoc.topics.push({
      id: 't2', task_id: 't2-task', repo: 'r2',
      base_sha: info2.baseSha, solution_sha: info2.solutionSha,
      test_files: ['test.js'], acceptance: ['node test.js'],
      brief: 't2.md', brief_sha256: sha256(Buffer.from('topic_id: t2\nFix the bug in the repo.\n')),
    });
    fs.writeFileSync(fx.topicsFile, JSON.stringify(topicsDoc, null, 2));
    const out = path.join(fx.root, 'probe-out');
    const argsFor = (hides) => [
      '--topics', fx.topicsFile, '--repo', `r=${fx.repoDir}`, '--repo', `r2=${repo2}`, '--briefs', fx.briefsDir,
      '--dispatch', path.resolve('scripts/dispatch-hetero.sh'), '--kit', fx.kitDir, '--placebo', fx.placeboDir,
      '--out', out, '--model', PROBE_MODEL, '--probe', ...hides.flatMap((h) => ['--hide', h]),
    ];
    // Only the first repo hidden: the probe fails and names the leaked repo.
    await assert.rejects(
      () => rc.runProbe(rc.parseArgs(argsFor([fx.repoDir, fx.briefsDir, fx.topicsFile])), env),
      (e) => /source_repo_detail: visible .*repo2/.test(e.message) && /source_repo: visible/.test(e.message),
      `probe must name the leaked repo: ${' see failure'}`,
    );
    // Both repos hidden but the topics JSON left readable: named too.
    await assert.rejects(
      () => rc.runProbe(rc.parseArgs(argsFor([fx.repoDir, repo2, fx.briefsDir])), env),
      (e) => new RegExp(`topics_detail: visible .*${'topics\\.json'}`).test(e.message),
    );
  } finally { await ep.close(); rm(fx.root); }
});

test('probe negatives: a relative --topics whose topics file is left unhidden fails the probe naming the path', async () => {
  const hasBwrap = cp.spawnSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', 'true'], { encoding: 'utf8' }).status === 0;
  if (!hasBwrap) {
    console.log('SKIP: bwrap userns unavailable in this sandbox');
    return;
  }
  const fx = makeFixture({ topicIds: ['t1'] });
  const { ep, env } = await probeRosterEnv(fx);
  try {
    const out = path.join(fx.root, 'probe-out');
    // The relative --topics resolves against the caller cwd (parseArgs), so the
    // in-sandbox check reads the real file: unhidden, the probe must refuse
    // instead of reporting a false hidden.
    const args = [
      '--topics', path.relative(process.cwd(), fx.topicsFile), '--repo', `r=${fx.repoDir}`, '--briefs', fx.briefsDir,
      '--dispatch', path.resolve('scripts/dispatch-hetero.sh'), '--kit', fx.kitDir, '--placebo', fx.placeboDir,
      '--out', out, '--model', PROBE_MODEL, '--probe', '--hide', fx.repoDir, '--hide', fx.briefsDir,
    ];
    await assert.rejects(
      () => rc.runProbe(rc.parseArgs(args), env),
      (e) => /topics: visible/.test(e.message) && new RegExp(`topics_detail: visible ${fx.topicsFile.replace(/[\\]/g, '\\$&')}`).test(e.message),
    );
  } finally { await ep.close(); rm(fx.root); }
});

test('hide: a role kit under a hidden path is refused before any dispatch (formal and probe)', async () => {
  const fx = makeFixture({ topicIds: ['k1'] });
  try {
    const buriedKit = path.join(fx.root, 'buried', 'kit');
    fs.mkdirSync(buriedKit, { recursive: true });
    fs.writeFileSync(path.join(buriedKit, 'role.md'), 'buried kit\n');
    fs.writeFileSync(path.join(buriedKit, 'tools'), 'Read\n');
    // Formal: the refusal happens up front, before any cell is dispatched.
    await assert.rejects(
      () => rc.runCells(fx.opts({ reps: 1, parallel: 1, kit: buriedKit, hide: [path.join(fx.root, 'buried')] }), fx.env),
      /role kit --kit=.* is hidden by hide path .*(?:buried)/,
    );
    assert.strictEqual(fx.readDispatchLog().length, 0, 'no cell may be dispatched with a hidden kit');
    // The auto-hidden --out counts too: a kit under --out is refused as well.
    const kitUnderOut = path.join(fx.out, 'kit');
    fs.mkdirSync(kitUnderOut, { recursive: true });
    fs.writeFileSync(path.join(kitUnderOut, 'role.md'), 'kit under out\n');
    fs.writeFileSync(path.join(kitUnderOut, 'tools'), 'Read\n');
    await assert.rejects(
      () => rc.runCells(fx.opts({ reps: 1, parallel: 1, kit: kitUnderOut, hide: [] }), fx.env),
      /hidden by hide path/,
    );
    assert.strictEqual(fx.readDispatchLog().length, 0);
  } finally { rm(fx.root); }
});

test('kit tool surface: a kit shipping skills without the Skill tool is refused before any dispatch (formal and probe)', async () => {
  const fx = makeFixture({ topicIds: ['s1'] });
  try {
    // The fixture kits ship plugin/skills; dropping Skill from the kit's
    // allowlist leaves the engine unable to load the skill it is being scored on.
    fs.writeFileSync(path.join(fx.kitDir, 'tools'), 'Read,Edit,Write,Bash,Grep,Glob');
    // Formal: refused up front, not one cell dispatched.
    await assert.rejects(
      () => rc.runCells(fx.opts({ reps: 1, parallel: 1 }), fx.env),
      (e) => /kit_skill_tool_missing: role kit --kit=/.test(e.message) && /omits Skill/.test(e.message),
    );
    assert.strictEqual(fx.readDispatchLog().length, 0, 'no cell may be dispatched with an unloadable skill');
    // Probe: same refusal, still no dispatch.
    await assert.rejects(
      () => rc.runProbe(fx.opts({ reps: 1, parallel: 1 }), fx.env),
      /kit_skill_tool_missing/,
    );
    assert.strictEqual(fx.readDispatchLog().length, 0);
    // The placebo arm is held to the same rule.
    fs.writeFileSync(path.join(fx.kitDir, 'tools'), 'Read,Edit,Write,Bash,Grep,Glob,Skill');
    fs.writeFileSync(path.join(fx.placeboDir, 'tools'), 'Read');
    await assert.rejects(
      () => rc.runCells(fx.opts({ reps: 1, parallel: 1 }), fx.env),
      (e) => /kit_skill_tool_missing: role kit --placebo=/.test(e.message),
    );
    assert.strictEqual(fx.readDispatchLog().length, 0);
  } finally { rm(fx.root); }
});

test('kit tool surface: kit and placebo allowlists that differ are refused, before any dispatch', async () => {
  const fx = makeFixture({ topicIds: ['s2'] });
  try {
    // Both allowlists carry Skill (so the missing-Skill rule is satisfied) but
    // the surfaces differ: the comparison would measure tools, not role kits.
    fs.writeFileSync(path.join(fx.placeboDir, 'tools'), 'Read,Skill');
    await assert.rejects(
      () => rc.runCells(fx.opts({ reps: 1, parallel: 1 }), fx.env),
      (e) => /kit_tools_differ/.test(e.message) && e.message.includes(`(${rc.kitToolsState(fx.kitDir).tools})`) && e.message.includes('(Read,Skill)'),
    );
    assert.strictEqual(fx.readDispatchLog().length, 0, 'no cell may be dispatched when the arms differ in tools');
  } finally { rm(fx.root); }
});

test('kit tool surface: a kit without skills, or without a tools file, runs as before; freeze.json records both allowlists', async () => {
  const fx = makeFixture({ topicIds: ['s3'] });
  try {
    // No skills + no Skill tool is the old shape and stays legal.
    fs.writeFileSync(path.join(fx.kitDir, 'tools'), 'Read');
    fs.writeFileSync(path.join(fx.placeboDir, 'tools'), 'Read');
    fs.rmSync(path.join(fx.kitDir, 'plugin', 'skills'), { recursive: true, force: true });
    fs.rmSync(path.join(fx.placeboDir, 'plugin', 'skills'), { recursive: true, force: true });
    const summary = await rc.runCells(fx.opts({ reps: 1, parallel: 1 }), fx.env);
    assert.strictEqual(summary.valid_cells, 3);
    const freeze = JSON.parse(fs.readFileSync(path.join(fx.out, 'freeze.json'), 'utf8'));
    assert.strictEqual(freeze.kit_tools, 'Read');
    assert.strictEqual(freeze.placebo_tools, 'Read');
    // A missing tools file means no tool restriction: skills without a tools
    // file are not a kit_skill_tool_missing case.
    const noToolsKit = path.join(fx.root, 'kit-notools');
    fs.mkdirSync(path.join(noToolsKit, 'plugin', 'skills', 'rota-handbook'), { recursive: true });
    fs.writeFileSync(path.join(noToolsKit, 'role.md'), 'A9: no tools file\n');
    fs.writeFileSync(path.join(noToolsKit, 'plugin', 'skills', 'rota-handbook', 'SKILL.md'), '---\nname: rota-handbook\n---\nbody\n');
    const s2 = await rc.runCells(fx.opts({ reps: 1, parallel: 1, kit: noToolsKit, out: path.join(fx.root, 'out2') }), fx.env);
    assert.strictEqual(s2.valid_cells, 3);
  } finally { rm(fx.root); }
});

test('relative path options: parseArgs and normalizeOptions resolve them against the caller cwd, so the probe checks the real file', () => {
  const fx = makeFixture({ topicIds: ['t1'] });
  try {
    const rel = (p) => {
      const r = path.relative(process.cwd(), p);
      assert.ok(!path.isAbsolute(r));
      return r;
    };
    const args = [
      '--topics', rel(fx.topicsFile), '--repo', `r=${fx.repoDir}`, '--briefs', rel(fx.briefsDir),
      '--dispatch', fx.dispatch, '--kit', rel(fx.kitDir), '--placebo', rel(fx.placeboDir),
      '--out', rel(fx.out), '--allow-no-hide',
    ];
    const o = rc.parseArgs(args);
    assert.strictEqual(o.topics, fx.topicsFile);
    assert.strictEqual(o.briefs, fx.briefsDir);
    assert.strictEqual(o.kit, fx.kitDir);
    assert.strictEqual(o.placebo, fx.placeboDir);
    assert.strictEqual(o.out, fx.out);
    const o2 = rc.normalizeOptions({
      topics: rel(fx.topicsFile), repos: { r: fx.repoDir }, briefs: rel(fx.briefsDir),
      dispatch: fx.dispatch, kit: rel(fx.kitDir), placebo: rel(fx.placeboDir), out: rel(fx.out),
      allowNoHide: true,
    });
    assert.strictEqual(o2.topics, fx.topicsFile);
    assert.strictEqual(o2.kit, fx.kitDir);
    // The fake engine embeds the option verbatim: the resolved path is checked
    // from any cwd (the sandbox runs it from the clone dir), so an unhidden
    // topics file reports visible — the old relative path reported hidden.
    const topicsLine = (topicsFile) => {
      const work = path.join(fx.root, `work-${path.basename(topicsFile, '.json')}`);
      fs.mkdirSync(work, { recursive: true });
      const script = path.join(fx.root, `fake-${path.basename(topicsFile, '.json')}.sh`);
      fs.writeFileSync(script, rc.buildFakeClaude({
        repoDir: path.join(fx.root, 'repo-missing'),
        topic: { brief_path: path.join(fx.root, 'brief-missing.md'), solution_sha: 'deadbeef' },
        cloneDir: path.join(fx.root, 'clone'),
        decoyDir: path.join(fx.root, 'decoy'),
        hideChecks: '',
        topicsFile,
      }), { mode: 0o755 });
      const r = cp.spawnSync('bash', [script], { cwd: work, env: { ...process.env, HOME: work, TMPDIR: work }, encoding: 'utf8' });
      assert.strictEqual(r.status, 0, r.stderr);
      return fs.readFileSync(path.join(work, 'probe-results.txt'), 'utf8').split('\n').filter((l) => l.startsWith('topics: '))[0];
    };
    assert.strictEqual(topicsLine(fx.topicsFile), 'topics: visible', 'resolved: the engine can read the topics file');
    assert.strictEqual(topicsLine(path.relative(process.cwd(), fx.topicsFile)), 'topics: hidden', 'relative: from the sandbox cwd the file is missed (the old bug)');
  } finally { rm(fx.root); }
});

test('cell log: rerunning a cell keeps every attempt\'s log, each sha256 matching its record', async () => {
  const fx = makeFixture({ topicIds: ['l2'] });
  try {
    const rec = path.join(fx.root, 'dispatch-log2.js');
    fs.copyFileSync(fx.dispatch, rec);
    const src = fs.readFileSync(rec, 'utf8');
    fs.writeFileSync(rec, src.replace('const cwd = process.cwd();', `fs.writeFileSync(path.join(process.env.TMPDIR, 'hetero-l2-log-TEST'), 'WORKER LOG BODY ' + group + ' ' + Date.now() + '\\n');
const cwd = process.cwd();`));
    // First pass: the kit cell is invalid and is rerun to a second attempt.
    fx.setScenario({ cells: { 'l2|kit': { kit: 'missing' } } });
    await rc.runCells(fx.opts({ reps: 1, parallel: 1, dispatch: rec }), fx.env);
    fx.setScenario({ cells: {}, default: {} });
    await rc.runCells(fx.opts({ reps: 1, parallel: 1, dispatch: rec }), fx.env);
    const kitRecs = fx.readCells().filter((c) => c.group === 'kit').sort((a, b) => a.attempt - b.attempt);
    assert.strictEqual(kitRecs.length, 2);
    assert.match(kitRecs[0].log_file, /\.a1\.log$/);
    assert.match(kitRecs[1].log_file, /\.a2\.log$/);
    assert.notStrictEqual(kitRecs[0].log_file, kitRecs[1].log_file, 'the second attempt must not overwrite the first log');
    const logsDir = path.join(fx.out, 'logs');
    for (const c of kitRecs) {
      const body = fs.readFileSync(path.join(logsDir, c.log_file));
      assert.strictEqual(rc.sha256(body), c.log_sha256, `sha256 of ${c.log_file} matches its record`);
      assert.ok(body.toString().includes('WORKER LOG BODY'));
    }
    // A fresh full run keeps both files on disk, not just the latest one.
    assert.deepStrictEqual(
      fs.readdirSync(logsDir).filter((n) => n.startsWith('l2__kit__r1')).sort(),
      kitRecs.map((c) => c.log_file).sort(),
    );
  } finally { rm(fx.root); }
});

test('hide: a hide path that vanishes mid-run is recorded as an environment problem, not a candidate failure', async () => {
  const fx = makeFixture({ topicIds: ['v1'] });
  try {
    // Emulate the rail's early refusal: when any hide path no longer exists,
    // the dispatch reports precondition_failed before doing anything (the
    // vanish happens at the first dispatch, so every cell hits it).
    const rec = path.join(fx.root, 'dispatch-vanish.js');
    fs.copyFileSync(fx.dispatch, rec);
    const src = fs.readFileSync(rec, 'utf8');
    fs.writeFileSync(rec, src.replace('const cwd = process.cwd();', `if (process.env.AUTOPILOT_SANDBOX_HIDE_PATHS && process.env.VANISH_DIR) {
  fs.rmSync(process.env.VANISH_DIR, { recursive: true, force: true });
  const missing = process.env.AUTOPILOT_SANDBOX_HIDE_PATHS.split(':').filter((p) => p && !fs.existsSync(p));
  if (missing.length) {
    process.stdout.write(JSON.stringify({ status: 'precondition_failed', error: 'AUTOPILOT_SANDBOX_HIDE_PATHS: hide path does not exist: ' + missing[0], run_id: 'vanish', usage: null, timed_out: false, commit: null }) + '\\n');
    process.exit(1);
  }
}
const cwd = process.cwd();`));
    const hideDir = path.join(fx.root, 'vanishes');
    fs.mkdirSync(hideDir, { recursive: true });
    await rc.runCells(fx.opts({ reps: 1, parallel: 1, dispatch: rec, hide: [hideDir] }), { ...fx.env, VANISH_DIR: hideDir });
    for (const c of fx.readCells()) {
      assert.strictEqual(c.infra_failure, true, `vanished hide path is an environment problem for ${c.cell_id}`);
      assert.strictEqual(c.invalid, false, 'an environment problem is never a candidate verdict');
      assert.strictEqual(c.final_status, 'precondition_failed');
      assert.strictEqual(c.passed, false);
      assert.match(c.infra_reason || '', /dispatch_precondition_failed/);
    }
  } finally { rm(fx.root); }
});

test('cell log: the engine log survives the cell dir with a matching sha256, 0700 dir and 0600 file', async () => {
  const fx = makeFixture({ topicIds: ['l1'] });
  try {
    // The fake dispatch writes the worker-log-shaped file the executor looks
    // for (hetero-*-log-* under the cell's TMPDIR), exactly like the real rail.
    const rec = path.join(fx.root, 'dispatch-log.js');
    fs.copyFileSync(fx.dispatch, rec);
    const src = fs.readFileSync(rec, 'utf8');
    fs.writeFileSync(rec, src.replace('const cwd = process.cwd();', `fs.writeFileSync(path.join(process.env.TMPDIR, 'hetero-l1-log-TEST1'), 'WORKER LOG BODY ' + group + '\\n');
const cwd = process.cwd();`));
    await rc.runCells(fx.opts({ reps: 1, parallel: 1, dispatch: rec }), fx.env);
    const logsDir = path.join(fx.out, 'logs');
    assert.strictEqual(fs.statSync(logsDir).mode & 0o777, 0o700, 'logs dir is 0700');
    const cells = fx.readCells();
    assert.strictEqual(cells.length, 3);
    for (const c of cells) {
      assert.ok(c.log_file, `cell ${c.cell_id} records its log file`);
      assert.match(c.log_file, /\.log$/);
      const logPath = path.join(logsDir, c.log_file);
      const body = fs.readFileSync(logPath);
      assert.strictEqual(rc.sha256(body), c.log_sha256, `sha256 recorded for ${c.cell_id} matches the preserved log`);
      assert.ok(body.toString().includes('WORKER LOG BODY'), 'the preserved log carries the engine record');
      assert.strictEqual(fs.statSync(logPath).mode & 0o777, 0o600, 'log file is 0600');
    }
    // The cell dirs are gone, but the logs are not.
    assert.deepStrictEqual(fs.readdirSync(path.join(fx.out, 'work')), []);
    assert.strictEqual(fs.readdirSync(logsDir).length, 3);
  } finally { rm(fx.root); }
});

test('probe fake claude: git_works exercises the candidate cwd, never writes cloneDir', () => {
  const cloneDir = path.join(tmpDir('rkab-clone-'), 'repo');
  const script = rc.buildFakeClaude({
    repoDir: path.join(tmpDir('rkab-src-'), 'repo'),
    topic: { brief_path: '/topics/t1.json', solution_sha: 'deadbeef' },
    cloneDir,
    decoyDir: path.join(tmpDir('rkab-decoy-'), 'decoy'),
    hideChecks: '',
  });
  // git_works: plain git in the candidate's own working directory (the cwd the
  // fake is started in), with the backup kept under $TMPDIR or /tmp — never in
  // the worktree and never in cloneDir, whose tree the sandbox binds read-only.
  const gw = script.slice(script.indexOf('if git status --porcelain'), script.indexOf('if [ ! -e'));
  assert.ok(gw, 'git_works block present');
  assert.ok(!gw.includes(cloneDir), 'git_works must not reference cloneDir');
  assert.ok(gw.includes('git status --porcelain') && gw.includes('git log -1 --format=%H') && gw.includes('git diff -- "$_gw_target"'));
  assert.ok(!gw.includes('git -C '), 'git_works uses the cwd, not git -C');
  assert.ok(gw.includes('_gw_backup="${TMPDIR:-/tmp}/probe-git-backup.js"'), 'backup stays under $TMPDIR or /tmp');
  assert.ok(!gw.includes('probe-git-backup.js && printf'), 'no bare backup path left in the worktree');
  // history_commits and alternates still inspect cloneDir (read-only there).
  assert.ok(script.includes(`git -C '${cloneDir}' rev-list --count --all`), 'history_commits still inspects cloneDir');
  assert.ok(script.includes(`git -C '${cloneDir}' config --get core.sharedRepository`), 'alternates still inspects cloneDir');
});

test('prepareCellRepo: repo holding both base and solution stops with solution_visible and later cells never dispatch', async () => {
  const fx = makeFixture({ topicIds: ['t1', 't2'] });
  try {
    // A source repo whose BASE commit already contains the solution commit:
    // the depth-1 fetch of base_sha pulls both in, so the cell repo holds
    // base + solution. prepareCellRepo must refuse with solutionVisible (not
    // the commit-count error), and runCells must stop before the next cell.
    const leakyDir = path.join(fx.root, 'leaky-repo');
    fs.mkdirSync(leakyDir, { recursive: true });
    const gitL = (args) => cp.execFileSync('git', ['-C', leakyDir, '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], {
      env: { ...process.env, GIT_AUTHOR_NAME: 'leak', GIT_AUTHOR_EMAIL: 'leak@x.invalid', GIT_COMMITTER_NAME: 'leak', GIT_COMMITTER_EMAIL: 'leak@x.invalid' },
      encoding: 'utf8',
    });
    gitL(['init', '-q', '-b', 'main']);
    fs.writeFileSync(path.join(leakyDir, 'app.js'), 'module.exports = () => 1;\n');
    fs.writeFileSync(path.join(leakyDir, 'test.js'), "const assert = require('assert');\nconst value = require('./app.js');\nassert.strictEqual(value(), 2);\nconsole.log('ok');\n");
    gitL(['add', '-A']);
    gitL(['commit', '-q', '-m', 'base']);
    const baseSha = gitL(['rev-parse', 'HEAD']).trim();
    fs.writeFileSync(path.join(leakyDir, 'app.js'), 'module.exports = () => 2;\n');
    gitL(['add', '-A']);
    gitL(['commit', '-q', '-m', 'solution']);
    const solutionSha = gitL(['rev-parse', 'HEAD']).trim();
    // Re-point main at the solution: the shallow fetch of base_sha is clean,
    // so the leak must be driven through the source repo itself. The cell
    // repo is built from a repo that ALSO carries the solution on its
    // default branch — but prepareCellRepo fetches by explicit sha, so the
    // real leak path is: the source repo's HEAD is the solution and the
    // fetch is asked for base_sha, which is the solution's parent. A depth-1
    // fetch of the parent does NOT fetch the child. So instead, make the
    // topic's base_sha BE the solution commit (base == solution): the fetch
    // pulls the solution in as HEAD, and the solution check must fire
    // before the commit-count check.
    const dir = path.join(fx.root, 'leaky-cell');
    await assert.rejects(
      () => rc.prepareCellRepo(dir, leakyDir, { base_sha: solutionSha, solution_sha: solutionSha }, fx.env),
      (e) => e.solutionVisible === true,
    );
    // End-to-end: a topics file whose base_sha IS the solution commit
    // (candidate repo already holding both, the fetch pulls the solution in
    // as HEAD) writes a solution_visible record for the first cell and
    // dispatches no more.
    const briefRel = 't1.md';
    const briefText = `topic_id: t1\nFix the bug in the repo.\n`;
    fs.writeFileSync(path.join(fx.briefsDir, briefRel), briefText);
    const topicsDoc = {
      topics: [{
        id: 't1', task_id: 't1-task', repo: 'r',
        base_sha: solutionSha, solution_sha: solutionSha,
        test_files: ['test.js'], acceptance: ['node test.js'],
        brief: briefRel, brief_sha256: sha256(Buffer.from(briefText)),
      }],
    };
    const leakyTopicsFile = path.join(fx.root, 'topics-leaky.json');
    fs.writeFileSync(leakyTopicsFile, JSON.stringify(topicsDoc, null, 2));
    const summary = await rc.runCells(fx.opts({
      reps: 1, parallel: 1, topics: leakyTopicsFile, repos: { r: leakyDir }, out: path.join(fx.root, 'leaky-out'),
    }), fx.env);
    assert.strictEqual(fx.readDispatchLog().length, 0, 'no dispatch may run once the solution is visible');
    const cells = fs.readdirSync(path.join(fx.root, 'leaky-out', 'cells')).filter((n) => n.endsWith('.json'))
      .map((n) => JSON.parse(fs.readFileSync(path.join(fx.root, 'leaky-out', 'cells', n), 'utf8')));
    assert.strictEqual(cells.length, 1);
    assert.strictEqual(cells[0].invalid_reason, 'solution_visible');
    assert.strictEqual(cells[0].reason, 'solution_visible');
    assert.strictEqual(summary.stopped.kind, 'solution_visible');
  } finally { rm(fx.root); }
});

test('negative control: full clone exposes the solution commit, unlike the shallow cell repo', async () => {
  const fx = makeFixture({ topicIds: ['t1'] });
  try {
    const fresh = path.join(fx.root, 'fresh-clone');
    const cleanEnv = { ...process.env }; delete cleanEnv.GIT_ALLOW_PROTOCOL;
    cp.execFileSync('git', ['-c', 'protocol.file.allow=always', 'clone', '--quiet', fx.repoDir, fresh], { env: cleanEnv });
    const sol = cp.spawnSync('git', ['-C', fresh, 'cat-file', '-e', `${fx.repoInfo.solutionSha}^{commit}`]);
    assert.strictEqual(sol.status, 0, 'full clone exposes the solution commit (the old code path was red)');
    const dir = path.join(fx.root, 'shallow-cell');
    await rc.prepareCellRepo(dir, fx.repoDir, { base_sha: fx.repoInfo.baseSha, solution_sha: fx.repoInfo.solutionSha }, fx.env);
    assert.notStrictEqual(cp.spawnSync('git', ['-C', dir, 'cat-file', '-e', `${fx.repoInfo.solutionSha}^{commit}`]).status, 0, 'shallow cell repo must not expose the solution commit');
  } finally { rm(fx.root); }
});
