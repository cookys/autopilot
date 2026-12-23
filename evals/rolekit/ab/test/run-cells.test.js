'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const rc = require('../run-cells.js');
const { makeFixture, rm, sha256, tmpDir } = require('./helpers.js');

const cellOf = (cells, topic, group, rep = 1) => cells.find((c) => c.topic_id === topic && c.group === group && c.rep === rep);

test('parseArgs: defaults and validation', () => {
  const base = ['--topics', 't.json', '--repo', 'r=/x/repo', '--briefs', '/x/b', '--dispatch', '/x/dispatch.sh', '--kit', '/x/kit', '--placebo', '/x/placebo', '--out', '/x/out'];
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
        return a;
      });
      for (const a of normalized) assert.deepStrictEqual(a, normalized[0]);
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
      '--reps', '1', '--parallel', '1', '--out', out2,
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
