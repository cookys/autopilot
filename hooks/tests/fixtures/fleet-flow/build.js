'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');

const TASK = 'T-1';
const PLAN = '# plan\n\nbody\n';
const RUBRIC = '# rubric\n';

function sha(b) {
  return crypto.createHash('sha256').update(b).digest('hex');
}

function envOf() {
  const e = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  delete e.GIT_DIR;
  delete e.GIT_WORK_TREE;
  delete e.GIT_INDEX_FILE;
  delete e.GIT_COMMON_DIR;
  return e;
}

function git(repo, args) {
  const r = cp.spawnSync('git', args, { cwd: repo, env: envOf(), encoding: 'utf8', maxBuffer: 1 << 26 });
  if (r.status !== 0) throw new Error(args.join(' ') + '\n' + (r.stderr || r.stdout));
  return r.stdout;
}

function variantHolds(v, fines) {
  const walk = v.walk || [];
  const entry = v.entry;
  const ei = fines.indexOf(entry);
  if (ei < 0) return false;
  for (const n of walk) {
    if (n === entry) continue;
    const i = fines.indexOf(n);
    if (i !== -1 && i < ei) return false;
  }
  const q = walk.indexOf('qc-gate');
  const startName = walk.includes('plan') ? 'plan' : entry;
  let s = walk.indexOf(startName);
  if (s < 0) s = 0;
  const end = q < 0 ? walk.length : q;
  for (let i = s; i < end; i++) {
    if (walk[i] === 'research') continue;
    if (!fines.includes(walk[i])) return false;
  }
  return true;
}

function pickVariants(graph, size, urgent) {
  const all = graph.sizes[size] || [];
  let v = all.filter((x) => !x.bug && !!x.urgent_low === !!urgent);
  if ((size === 'XS' || size === 'S') && v.length === 0) v = all.filter((x) => !x.bug);
  return v;
}

function finesFor(v) {
  const walk = v.walk || [];
  const seq = [v.entry, ...walk.filter((n) => n !== v.entry)].filter((n) => typeof n === 'string' && n);
  if (variantHolds(v, seq)) return seq;
  return walk.slice();
}

function writeLedger(ledger, repo, phase, base, head) {
  const gd = path.join(ledger, `review-${phase}`, 'g1');
  fs.mkdirSync(gd, { recursive: true });
  const diff = cp.spawnSync('git', ['diff', `${base}..${head}`], { cwd: repo, env: envOf(), encoding: 'utf8', maxBuffer: 1 << 26 }).stdout;
  fs.writeFileSync(path.join(gd, 'range.json'), JSON.stringify({ base, head, diff_sha256: sha(diff) }));
  fs.writeFileSync(path.join(gd, 'findings.json'), JSON.stringify({ findings: [] }));
  fs.writeFileSync(path.join(gd, 'dispositions.json'), JSON.stringify({ findings: [] }));
  fs.writeFileSync(path.join(gd, 'seat-s0.json'), JSON.stringify({
    status: 'reviewed', verdict: 'SHIP-AS-IS', findings: '',
    no_finding_proof: 'checked=all; evidence=clean diff; conclusion=safe',
  }));
  const h = (f) => sha(fs.readFileSync(path.join(gd, f)));
  const entry = {
    generation: 1, base, head, status: 'finalized', implementer_engine: 'claude-sonnet-5',
    seats: [{ id: 's0', status: 'reviewed', engine: 'gpt-5' }],
    dispositions_sha256: h('dispositions.json'), findings_sha256: h('findings.json'),
    seat_artifact_sha256: { s0: h('seat-s0.json') },
  };
  fs.writeFileSync(path.join(ledger, `review-${phase}`, 'chain.json'), JSON.stringify([entry]));
  fs.writeFileSync(path.join(ledger, `receipt-${phase}.json`), JSON.stringify({
    kind: 'review', phase, branch: head, phase_base_sha: base,
    chain: [entry], verdict: 'SHIP-AS-IS', open_findings: [],
    resolved_from: 'test', written_at: '2026-11-04T00:00:00Z',
  }));
}

function writePlanReview(dir, opts) {
  fs.mkdirSync(dir, { recursive: true });
  const planBody = (opts && opts.planBody) || PLAN;
  const planPath = path.join(dir, '2026-01-01-x.md');
  const rubricPath = path.join(dir, 'rubric.md');
  fs.writeFileSync(planPath, planBody);
  fs.writeFileSync(rubricPath, RUBRIC);
  const dispFindings = (opts && opts.findings) || [];
  const artifact = {
    artifact_type: 'plan_review_artifact',
    logical_plan_id: '2026-01-01-x',
    generation: 1,
    plan_sha256: sha(planBody),
    rubric_sha256: sha(RUBRIC),
    verdict: (opts && opts.verdict) || 'READY',
    findings: dispFindings.map((f) => ({ id: f.id, candidate_blocker: true, disposition: null })),
    reviewer_verdicts: [
      { runner: 'claude', model: 'claude-sonnet-5', status: 'reviewed', verdict: 'READY' },
      { runner: 'codex', model: 'gpt-5', status: 'reviewed', verdict: 'READY' },
    ],
  };
  fs.writeFileSync(path.join(dir, 'g1.json'), JSON.stringify(artifact));
  fs.writeFileSync(path.join(dir, 'g1-disp.json'), JSON.stringify({
    logical_plan_id: '2026-01-01-x', generation: 1,
    findings: dispFindings.map((f) => ({ id: f.id, disposition: f.disposition, rationale: 'repair the plan blob' })),
  }));
}

function mergeMessage(task, fleet, qc) {
  const lines = ['merge work', ''];
  if (fleet) lines.push(`Fleet-Task: ${task}`);
  if (qc) lines.push('QC-Verdict: PASS (reviewer r, 2026-01-01)');
  return lines.join('\n') + '\n';
}

function qcFile(repo, merge) {
  const cd = git(repo, ['rev-parse', '--git-common-dir']).trim();
  return path.join(path.resolve(repo, cd), 'autopilot', 'qc-runs', `${merge}.json`);
}

function writeQc(repo, merge) {
  const p = qcFile(repo, merge);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify({
    schema: 1, head: merge, suites: [{ path: 'hooks/tests/a.test.sh', rc: 0 }],
  }));
}

function writeUsed(receipts, sha, drop) {
  const body = drop ? 'done\n' : `Used: e2e ${sha}\n`;
  fs.writeFileSync(path.join(receipts, 'task_result.txt'), body);
}

const SCEN = {
  'm-finish': { size: 'M', premerge: false, urgent: false, plan: 'sha' },
  'm-premerge': { size: 'M', premerge: true, urgent: false, plan: 'sha' },
  's-finish': { size: 'S', premerge: false, urgent: false, plan: 'none' },
  'urgent-finish': { size: 'M', premerge: false, urgent: true, plan: 'sha' },
  'plan-first': { size: 'M', premerge: false, urgent: false, plan: 'first' },
  'plan-late': { size: 'M', premerge: false, urgent: false, plan: 'late' },
};

function build(name, outdir) {
  const all = JSON.parse(fs.readFileSync(path.join(__dirname, 'cases.json'), 'utf8'));
  const spec = all.cases.find((c) => c.name === name);
  if (!spec) throw new Error('unknown case ' + name);
  const sc = SCEN[spec.scenario];
  const repo = path.resolve(outdir, 'repo');
  const receipts = path.resolve(outdir, 'receipts');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(receipts, { recursive: true });
  git(repo, ['init', '-b', 'develop']);
  git(repo, ['config', 'user.email', 'fixture@example.com']);
  git(repo, ['config', 'user.name', 'Fixture']);
  git(repo, ['config', 'commit.gpgsign', 'false']);
  git(repo, ['config', 'commit.cleanup', 'verbatim']);
  fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.claude', 'qc-gate-config.md'),
    '- mode: block\n- protected_paths: scripts/\n- evidence: trailer\n');
  git(repo, ['add', '.claude/qc-gate-config.md']);
  git(repo, ['commit', '-m', 'base']);
  const baseSha = git(repo, ['rev-parse', 'HEAD']).trim();

  const layout = require(path.join(__dirname, '../../../../scripts/lib/repo-layout.js'));
  let plansDir = layout.pathFor(repo, 'plans_dir');
  if (path.isAbsolute(plansDir)) plansDir = path.relative(repo, plansDir);
  plansDir = plansDir.split(path.sep).join('/').replace(/^\.\//, '').replace(/\/+$/, '');
  const planRel = `${plansDir}/2026-01-01-x.md`;

  git(repo, ['checkout', '-b', 'work']);
  function commitPlan(body) {
    const abs = path.join(repo, ...planRel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
    git(repo, ['add', planRel]);
    git(repo, ['commit', '-m', 'add plan']);
  }
  if (sc.plan === 'sha' || sc.plan === 'first') commitPlan(PLAN);
  fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'hooks', 'tests'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'scripts', 'a.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(repo, 'hooks', 'tests', 'a.test.sh'), '#!/bin/sh\nnode scripts/a.js\n');
  git(repo, ['add', 'scripts/a.js', 'hooks/tests/a.test.sh']);
  git(repo, ['commit', '-m', 'code']);
  if (sc.plan === 'late') commitPlan(PLAN);
  const tip = git(repo, ['rev-parse', 'HEAD']).trim();

  let merge = null;
  if (!sc.premerge) {
    git(repo, ['checkout', 'develop']);
    git(repo, ['merge', '--no-ff', 'work', '-m', mergeMessage(TASK, true, true)]);
    merge = git(repo, ['rev-parse', 'HEAD']).trim();
    git(repo, ['update-ref', 'refs/remotes/origin/develop', merge]);
  } else {
    git(repo, ['update-ref', 'refs/remotes/origin/develop', baseSha]);
  }

  let phaseBase;
  if (sc.premerge) phaseBase = git(repo, ['merge-base', baseSha, tip]).trim();
  else {
    const p1 = git(repo, ['log', '-1', '--format=%P', merge]).trim().split(/\s+/)[0];
    phaseBase = git(repo, ['merge-base', p1, tip]).trim();
  }
  writeLedger(path.join(receipts, 'code-review'), repo, 'impl', phaseBase, tip);
  if (sc.plan !== 'none') writePlanReview(path.join(receipts, 'plan-review'));

  const graph = JSON.parse(fs.readFileSync(path.join(__dirname, '../../../../references/fleet-flow-graph.json'), 'utf8'));
  const vars = pickVariants(graph, sc.size, sc.urgent);
  let fines = vars.length ? finesFor(vars[0]) : ['plan', 'code-review', 'qc-gate'];
  if (sc.urgent && !fines.includes('code-review')) fines.push('code-review');
  fs.writeFileSync(path.join(receipts, 'task.json'), JSON.stringify({
    stages: fines.map((fine) => ({ stage: fine, fine })),
  }));
  writeUsed(receipts, merge || tip, false);
  if (merge) writeQc(repo, merge);

  const ctx = {
    repo, receipts, size: sc.size, urgent: sc.urgent, bug: false, tip, merge, planRel, baseSha,
    mode: null,
    planMode: sc.plan === 'late' ? 'first' : sc.plan,
    includePlan: sc.plan === 'sha', noUsed: false, qc: !!merge,
    forceTip: false, tipArg: null, forceMerge: false, mergeArg: null, planAt: null, row: null,
  };

  function rewriteMerge(fleet, qc) {
    git(repo, ['commit', '--amend', '-m', mergeMessage(TASK, fleet, qc)]);
    const old = ctx.merge;
    ctx.merge = git(repo, ['rev-parse', 'HEAD']).trim();
    git(repo, ['update-ref', 'refs/remotes/origin/develop', ctx.merge]);
    if (old && fs.existsSync(qcFile(repo, old))) fs.rmSync(qcFile(repo, old));
    writeQc(repo, ctx.merge);
    if (!ctx.noUsed) writeUsed(receipts, ctx.merge, false);
  }

  for (const m of spec.mutations) {
    if (m === 'omit-plan') ctx.includePlan = false;
    else if (m === 'drop-plan-review') fs.rmSync(path.join(receipts, 'plan-review'), { recursive: true, force: true });
    else if (m === 'drop-code-review') fs.rmSync(path.join(receipts, 'code-review'), { recursive: true, force: true });
    else if (m === 'drop-stages') {
      fs.writeFileSync(path.join(receipts, 'task.json'), JSON.stringify({ stages: [] }));
    } else if (m === 'strip-fleet-task') rewriteMerge(false, true);
    else if (m === 'extra-develop-commit') {
      fs.writeFileSync(path.join(repo, 'unrelated.txt'), 'x\n');
      git(repo, ['add', 'unrelated.txt']);
      git(repo, ['commit', '-m', 'unrelated']);
      git(repo, ['update-ref', 'refs/remotes/origin/develop', git(repo, ['rev-parse', 'HEAD']).trim()]);
    } else if (m === 'drop-qc-record') {
      if (ctx.merge) fs.rmSync(qcFile(repo, ctx.merge), { force: true });
    } else if (m === 'strip-qc-verdict') rewriteMerge(true, false);
    else if (m === 'drop-code-review-stage') {
      const p = path.join(receipts, 'task.json');
      const j = JSON.parse(fs.readFileSync(p, 'utf8'));
      j.stages = j.stages.filter((s) => s.fine !== 'code-review');
      fs.writeFileSync(p, JSON.stringify(j));
    } else if (m === 'drop-used') {
      ctx.noUsed = true;
      writeUsed(receipts, ctx.merge || ctx.tip, true);
    } else if (m === 'used-in-merge-only') {
      ctx.noUsed = true;
      writeUsed(receipts, ctx.merge || ctx.tip, true);
      if (ctx.merge) {
        const msg = git(repo, ['log', '-1', '--format=%B', ctx.merge]).trimEnd() + '\nUsed: e2e ' + ctx.merge + '\n';
        git(repo, ['commit', '--amend', '-m', msg]);
        const old = ctx.merge;
        ctx.merge = git(repo, ['rev-parse', 'HEAD']).trim();
        git(repo, ['update-ref', 'refs/remotes/origin/develop', ctx.merge]);
        if (old && fs.existsSync(qcFile(repo, old))) fs.rmSync(qcFile(repo, old));
        writeQc(repo, ctx.merge);
      }
    } else if (m === 'plan-at-base') ctx.planAt = baseSha;
    else if (m === 'two-receipts') {
      const dir = path.join(receipts, 'code-review');
      fs.copyFileSync(path.join(dir, 'receipt-impl.json'), path.join(dir, 'receipt-other.json'));
    } else if (m === 'origin-behind') {
      git(repo, ['update-ref', 'refs/remotes/origin/develop', baseSha]);
    } else if (m === 'stale-tip') {
      ctx.forceTip = true;
      ctx.tipArg = baseSha;
    } else if (m === 'widen-tip') {
      const extra = path.join(repo, ...planRel.split('/').slice(0, -1), '2026-01-02-y.md');
      fs.writeFileSync(extra, '# other\n');
      git(repo, ['add', path.relative(repo, extra)]);
      git(repo, ['commit', '-m', 'second plan']);
      ctx.forceTip = true;
      ctx.tipArg = git(repo, ['rev-parse', 'HEAD']).trim();
      git(repo, ['checkout', 'develop']);
    } else if (m === 'delete-branch') {
      git(repo, ['branch', '-D', 'work']);
    } else if (m === 'older-head') {
      const dir = path.join(receipts, 'code-review');
      const chainPath = path.join(dir, 'review-impl', 'chain.json');
      const chain = JSON.parse(fs.readFileSync(chainPath, 'utf8'));
      chain[0].head = baseSha;
      fs.writeFileSync(chainPath, JSON.stringify(chain));
      const recPath = path.join(dir, 'receipt-impl.json');
      const rec = JSON.parse(fs.readFileSync(recPath, 'utf8'));
      rec.chain = chain;
      rec.branch = baseSha;
      fs.writeFileSync(recPath, JSON.stringify(rec));
    } else if (m === 'bug-no-diagnose') ctx.bug = true;
    else if (m === 'used-na') {
      fs.writeFileSync(path.join(receipts, 'task_result.txt'), 'Used: n/a nothing here\n');
    } else if (m === 'note-urgent-title') {
      fs.writeFileSync(path.join(receipts, 'work-order.txt'), '[!M] title\nPlan: x\n');
    } else if (m === 'empty-bundle') {
      fs.rmSync(path.join(receipts, 'code-review'), { recursive: true, force: true });
      fs.mkdirSync(path.join(receipts, 'code-review'));
    } else if (m === 'seat-pending') {
      const dir = path.join(receipts, 'code-review', 'review-impl', 'g1');
      const seatPath = path.join(dir, 'seat-s0.json');
      const seat = JSON.parse(fs.readFileSync(seatPath, 'utf8'));
      seat.status = 'pending';
      fs.writeFileSync(seatPath, JSON.stringify(seat));
      const h = sha(fs.readFileSync(seatPath));
      const chainPath = path.join(receipts, 'code-review', 'review-impl', 'chain.json');
      const chain = JSON.parse(fs.readFileSync(chainPath, 'utf8'));
      chain[0].seat_artifact_sha256.s0 = h;
      fs.writeFileSync(chainPath, JSON.stringify(chain));
      const recPath = path.join(receipts, 'code-review', 'receipt-impl.json');
      const rec = JSON.parse(fs.readFileSync(recPath, 'utf8'));
      rec.chain = chain;
      fs.writeFileSync(recPath, JSON.stringify(rec));
    } else if (m === 'other-head') {
      const dir = path.join(receipts, 'code-review');
      const chainPath = path.join(dir, 'review-impl', 'chain.json');
      const chain = JSON.parse(fs.readFileSync(chainPath, 'utf8'));
      chain[0].head = baseSha;
      chain[0].base = baseSha;
      fs.writeFileSync(chainPath, JSON.stringify(chain));
      const recPath = path.join(dir, 'receipt-impl.json');
      const rec = JSON.parse(fs.readFileSync(recPath, 'utf8'));
      rec.chain = chain;
      fs.writeFileSync(recPath, JSON.stringify(rec));
    } else if (m === 'as-finish') ctx.mode = 'finish';
    else if (m === 'row-6') ctx.row = '6';
    else if (m === 'wrong-merge') {
      ctx.forceMerge = true;
      ctx.mergeArg = baseSha;
    } else if (m === 'merge-twice') {
      git(repo, ['checkout', 'work']);
      fs.writeFileSync(path.join(repo, 'scripts', 'a.js'), 'module.exports = 2;\n');
      git(repo, ['add', 'scripts/a.js']);
      git(repo, ['commit', '-m', 'fix']);
      const tip2 = git(repo, ['rev-parse', 'HEAD']).trim();
      git(repo, ['checkout', 'develop']);
      git(repo, ['merge', '--no-ff', 'work', '-m', mergeMessage(TASK, true, true)]);
      const old = ctx.merge;
      ctx.merge = git(repo, ['rev-parse', 'HEAD']).trim();
      ctx.tip = tip2;
      git(repo, ['update-ref', 'refs/remotes/origin/develop', ctx.merge]);
      if (old && fs.existsSync(qcFile(repo, old))) fs.rmSync(qcFile(repo, old));
      writeQc(repo, ctx.merge);
      writeUsed(receipts, ctx.merge, false);
      const p1 = git(repo, ['log', '-1', '--format=%P', ctx.merge]).trim().split(/\s+/)[0];
      const pb = git(repo, ['merge-base', p1, tip2]).trim();
      fs.rmSync(path.join(receipts, 'code-review'), { recursive: true, force: true });
      writeLedger(path.join(receipts, 'code-review'), repo, 'impl', pb, tip2);
    } else if (m === 'merge-ambiguous') {
      git(repo, ['checkout', '--orphan', 'side']);
      git(repo, ['rm', '-rf', '.']);
      fs.writeFileSync(path.join(repo, 'side.txt'), 's\n');
      git(repo, ['add', 'side.txt']);
      git(repo, ['commit', '-m', 'side root']);
      const a = git(repo, ['rev-parse', 'HEAD']).trim();
      fs.writeFileSync(path.join(repo, 'side.txt'), 's2\n');
      git(repo, ['add', 'side.txt']);
      git(repo, ['commit', '-m', 'side child']);
      const b = git(repo, ['rev-parse', 'HEAD']).trim();
      const tree = git(repo, ['rev-parse', `${b}^{tree}`]).trim();
      const sideMerge = git(repo, ['commit-tree', tree, '-p', a, '-p', b, '-m', mergeMessage(TASK, true, false)]).trim();
      git(repo, ['checkout', 'develop']);
      git(repo, ['merge', '--no-ff', '--allow-unrelated-histories', sideMerge, '-m', 'integrate side\n']);
      git(repo, ['update-ref', 'refs/remotes/origin/develop', git(repo, ['rev-parse', 'HEAD']).trim()]);
      git(repo, ['branch', '-D', 'side']);
    } else if (m === 'blocker' || m === 'ruling-invented' || m === 'ruling-non-pm' || m === 'ruling-other-task' || m === 'ruling-other-sha') {
      const v2 = PLAN + 'repaired\n';
      writePlanReview(path.join(receipts, 'plan-review'), {
        planBody: PLAN,
        findings: [{ id: 'b1', disposition: 'accepted_blocker' }],
      });
      git(repo, ['checkout', 'work']);
      const abs = path.join(repo, ...planRel.split('/'));
      fs.writeFileSync(abs, v2);
      git(repo, ['add', planRel]);
      git(repo, ['commit', '--amend', '-m', 'code']);
      ctx.tip = git(repo, ['rev-parse', 'HEAD']).trim();
      const old = ctx.merge;
      git(repo, ['checkout', 'develop']);
      git(repo, ['reset', '--hard', baseSha]);
      git(repo, ['merge', '--no-ff', 'work', '-m', mergeMessage(TASK, true, true)]);
      ctx.merge = git(repo, ['rev-parse', 'HEAD']).trim();
      git(repo, ['update-ref', 'refs/remotes/origin/develop', ctx.merge]);
      if (old && fs.existsSync(qcFile(repo, old))) fs.rmSync(qcFile(repo, old));
      writeQc(repo, ctx.merge);
      const hex = m === 'ruling-other-sha' ? 'ab'.repeat(32) : sha(v2);
      const pointed = m === 'ruling-invented' ? 'R-MISSING' : 'R-1';
      const taskId = m === 'ruling-other-task' ? 'T-OTHER' : TASK;
      fs.writeFileSync(path.join(receipts, 'task_result.txt'), `Ruling: ${pointed}\nUsed: e2e ${ctx.merge}\n`);
      fs.writeFileSync(path.join(receipts, 'rulings.json'), JSON.stringify([{
        id: 'R-1', sender_is_pm: m !== 'ruling-non-pm', body: `Authorize: ${taskId} ${hex}\n`,
      }]));
      const p1 = git(repo, ['log', '-1', '--format=%P', ctx.merge]).trim().split(/\s+/)[0];
      const pb = git(repo, ['merge-base', p1, ctx.tip]).trim();
      fs.rmSync(path.join(receipts, 'code-review'), { recursive: true, force: true });
      writeLedger(path.join(receipts, 'code-review'), repo, 'impl', pb, ctx.tip);
    } else if (m === 'blocker-unchanged') {
      writePlanReview(path.join(receipts, 'plan-review'), {
        findings: [{ id: 'b1', disposition: 'accepted_blocker' }],
      });
      fs.writeFileSync(path.join(receipts, 'task_result.txt'), `Ruling: R-1\nUsed: e2e ${ctx.merge}\n`);
      fs.writeFileSync(path.join(receipts, 'rulings.json'), JSON.stringify([{
        id: 'R-1', sender_is_pm: true, body: `Authorize: ${TASK} ${sha(PLAN)}\n`,
      }]));
    } else if (m === 'post-head-advanced' || m === 'post-head-off-history' || m === 'post-head-non-pm') {
      const pin = m === 'post-head-off-history' ? ctx.tip : baseSha;
      fs.writeFileSync(path.join(receipts, 'code-review', 'post-head-ledger.json'), JSON.stringify({
        schema: 'post-head-ledger/1', phase: 'impl', reviewed_head: ctx.tip, ruling: 'R-PH', commits: [],
      }));
      fs.writeFileSync(path.join(receipts, 'task_result.txt'), `Ruling: R-PH\nUsed: e2e ${ctx.merge}\n`);
      fs.writeFileSync(path.join(receipts, 'rulings.json'), JSON.stringify([{
        id: 'R-PH', sender_is_pm: m !== 'post-head-non-pm', body: `Authorize: ${TASK} ${pin}\n`,
      }]));
      fs.writeFileSync(path.join(repo, 'unrelated.txt'), 'x\n');
      git(repo, ['add', 'unrelated.txt']);
      git(repo, ['commit', '-m', 'unrelated']);
      git(repo, ['update-ref', 'refs/remotes/origin/develop', git(repo, ['rev-parse', 'HEAD']).trim()]);
    } else if (m === 'fix-then-ship') {
      const dir = path.join(receipts, 'code-review');
      const gd = path.join(dir, 'review-impl', 'g1');
      const finding = { id: 'f1', severity: 'Major', text: 'a real defect', seat: 's0' };
      fs.writeFileSync(path.join(gd, 'findings.json'), JSON.stringify({ findings: [finding] }));
      fs.writeFileSync(path.join(gd, 'dispositions.json'), JSON.stringify({
        findings: [{ id: 'f1', disposition: 'verified', rationale: 'confirmed on the diff' }],
      }));
      fs.writeFileSync(path.join(gd, 'seat-s0.json'), JSON.stringify({
        status: 'reviewed', verdict: 'FIX-THEN-SHIP', findings: 'Major: a real defect',
      }));
      const h = (f) => sha(fs.readFileSync(path.join(gd, f)));
      const chainPath = path.join(dir, 'review-impl', 'chain.json');
      const chain = JSON.parse(fs.readFileSync(chainPath, 'utf8'));
      chain[0].dispositions_sha256 = h('dispositions.json');
      chain[0].findings_sha256 = h('findings.json');
      chain[0].seat_artifact_sha256.s0 = h('seat-s0.json');
      fs.writeFileSync(chainPath, JSON.stringify(chain));
      const recPath = path.join(dir, 'receipt-impl.json');
      const rec = JSON.parse(fs.readFileSync(recPath, 'utf8'));
      rec.chain = chain;
      rec.verdict = 'FIX-THEN-SHIP';
      rec.open_findings = [{ id: 'f1', severity: 'Major', disposition: 'verified' }];
      fs.writeFileSync(recPath, JSON.stringify(rec));
    } else if (m === 'ruling-two-messages' || m === 'ruling-two-authorizes') {
      const v2 = PLAN + 'repaired\n';
      writePlanReview(path.join(receipts, 'plan-review'), {
        planBody: PLAN,
        findings: [{ id: 'b1', disposition: 'accepted_blocker' }],
      });
      git(repo, ['checkout', 'work']);
      const abs = path.join(repo, ...planRel.split('/'));
      fs.writeFileSync(abs, v2);
      git(repo, ['add', planRel]);
      git(repo, ['commit', '--amend', '-m', 'code']);
      ctx.tip = git(repo, ['rev-parse', 'HEAD']).trim();
      const old = ctx.merge;
      git(repo, ['checkout', 'develop']);
      git(repo, ['reset', '--hard', baseSha]);
      git(repo, ['merge', '--no-ff', 'work', '-m', mergeMessage(TASK, true, true)]);
      ctx.merge = git(repo, ['rev-parse', 'HEAD']).trim();
      git(repo, ['update-ref', 'refs/remotes/origin/develop', ctx.merge]);
      if (old && fs.existsSync(qcFile(repo, old))) fs.rmSync(qcFile(repo, old));
      writeQc(repo, ctx.merge);
      const planHex = sha(v2);
      const pin = baseSha;
      const p1 = git(repo, ['log', '-1', '--format=%P', ctx.merge]).trim().split(/\s+/)[0];
      const pb = git(repo, ['merge-base', p1, ctx.tip]).trim();
      fs.rmSync(path.join(receipts, 'code-review'), { recursive: true, force: true });
      writeLedger(path.join(receipts, 'code-review'), repo, 'impl', pb, ctx.tip);
      fs.writeFileSync(path.join(receipts, 'code-review', 'post-head-ledger.json'), JSON.stringify({
        schema: 'post-head-ledger/1', phase: 'impl', reviewed_head: ctx.tip,
        ruling: m === 'ruling-two-messages' ? 'R-PH' : 'R-1', commits: [],
      }));
      if (m === 'ruling-two-messages') {
        fs.writeFileSync(path.join(receipts, 'task_result.txt'), `Ruling: R-PH\nRuling: R-PLAN\nUsed: e2e ${ctx.merge}\n`);
        fs.writeFileSync(path.join(receipts, 'rulings.json'), JSON.stringify([
          { id: 'R-PH', sender_is_pm: true, body: `Authorize: ${TASK} ${pin}\n` },
          { id: 'R-PLAN', sender_is_pm: true, body: `Authorize: ${TASK} ${planHex}\n` },
        ]));
      } else {
        fs.writeFileSync(path.join(receipts, 'task_result.txt'), `Ruling: R-1\nUsed: e2e ${ctx.merge}\n`);
        fs.writeFileSync(path.join(receipts, 'rulings.json'), JSON.stringify([{
          id: 'R-1', sender_is_pm: true,
          body: `Authorize: ${TASK} ${pin}\nAuthorize: ${TASK} ${planHex}\n`,
        }]));
      }
      fs.writeFileSync(path.join(repo, 'unrelated.txt'), 'x\n');
      git(repo, ['add', 'unrelated.txt']);
      git(repo, ['commit', '-m', 'unrelated']);
      git(repo, ['update-ref', 'refs/remotes/origin/develop', git(repo, ['rev-parse', 'HEAD']).trim()]);
    } else if (m === 'qc-bundle-only' || m === 'qc-bundle-missing-file' || m === 'qc-bundle-wrong-head') {
      const dir = path.join(receipts, 'qc-record');
      fs.mkdirSync(dir, { recursive: true });
      if (m === 'qc-bundle-only') {
        fs.rmSync(qcFile(repo, ctx.merge), { force: true });
        const runs = path.join(dir, 'qc-runs');
        fs.mkdirSync(runs, { recursive: true });
        fs.writeFileSync(path.join(runs, `${ctx.merge}.json`), JSON.stringify({
          schema: 1, head: ctx.merge, suites: [{ path: 'hooks/tests/a.test.sh', rc: 0 }],
        }));
      } else if (m === 'qc-bundle-wrong-head') {
        const runs = path.join(dir, 'qc-runs');
        fs.mkdirSync(runs, { recursive: true });
        fs.writeFileSync(path.join(runs, `${ctx.merge}.json`), JSON.stringify({
          schema: 1, head: baseSha, suites: [{ path: 'hooks/tests/a.test.sh', rc: 0 }],
        }));
      }
    } else if (m === 'qc-artifact-empty' || m === 'qc-artifact-malformed' || m === 'qc-artifact-empty-object' || m === 'qc-artifact-fail-verdict' || m === 'qc-artifact-wrong-tree' || m === 'qc-artifact-good') {
      const cfg = path.join(repo, '.claude', 'qc-gate-config.md');
      fs.writeFileSync(cfg, fs.readFileSync(cfg, 'utf8').replace(/- evidence: \S+/, '- evidence: artifact'));
      git(repo, ['add', '.claude/qc-gate-config.md']);
      git(repo, ['commit', '-m', 'evidence artifact']);
      const tree = git(repo, ['rev-parse', `${ctx.merge}^{tree}`]).trim();
      const other = git(repo, ['rev-parse', `${baseSha}^{tree}`]).trim();
      let body = '';
      if (m === 'qc-artifact-malformed') body = '{';
      else if (m === 'qc-artifact-empty-object') body = '{}\n';
      else if (m === 'qc-artifact-fail-verdict') body = JSON.stringify({ verdict: 'FAIL' }) + '\n';
      else if (m === 'qc-artifact-wrong-tree') body = JSON.stringify({ tree: other }) + '\n';
      else if (m === 'qc-artifact-good') body = JSON.stringify({ verdict: 'PASS', tree }) + '\n';
      const rel = path.join('.qc', `${ctx.merge}.verdict.json`);
      fs.mkdirSync(path.join(repo, '.qc'), { recursive: true });
      fs.writeFileSync(path.join(repo, rel), body);
      git(repo, ['add', rel]);
      git(repo, ['commit', '-m', 'qc artifact']);
      git(repo, ['update-ref', 'refs/remotes/origin/develop', git(repo, ['rev-parse', 'HEAD']).trim()]);
    } else if (m === 'octopus') {
      git(repo, ['checkout', '-b', 'side3', baseSha]);
      fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'scripts', 'b.js'), 'module.exports = 3;\n');
      git(repo, ['add', 'scripts/b.js']);
      git(repo, ['commit', '-m', 'unreviewed side']);
      const third = git(repo, ['rev-parse', 'HEAD']).trim();
      git(repo, ['checkout', 'develop']);
      const ps = git(repo, ['log', '-1', '--format=%P', ctx.merge]).trim().split(/\s+/);
      const tree = git(repo, ['rev-parse', `${ctx.merge}^{tree}`]).trim();
      const neu = git(repo, ['commit-tree', tree, '-p', ps[0], '-p', ps[1], '-p', third, '-m', mergeMessage(TASK, true, true)]).trim();
      const old = ctx.merge;
      git(repo, ['reset', '--hard', neu]);
      ctx.merge = neu;
      git(repo, ['update-ref', 'refs/remotes/origin/develop', neu]);
      if (old && fs.existsSync(qcFile(repo, old))) fs.rmSync(qcFile(repo, old));
      writeQc(repo, neu);
      writeUsed(receipts, neu, false);
      git(repo, ['branch', '-D', 'side3']);
    } else if (m === 'stages-out-of-order' || m === 'stages-loop-back') {
      const stages = m === 'stages-out-of-order'
        ? ['plan', 'plan-review', 'code-review', 'implement', 'verify', 'qc-gate', 'finish']
        : ['plan', 'plan-review', 'implement', 'verify', 'code-review', 'implement', 'code-review', 'qc-gate', 'finish'];
      fs.writeFileSync(path.join(receipts, 'task.json'), JSON.stringify({
        stages: stages.map((fine) => ({ stage: fine, fine })),
      }));
    } else throw new Error('unknown mutation ' + m);
  }

  const st = git(repo, ['status', '--porcelain']);
  if (st.trim()) throw new Error('dirty fixture\n' + st);

  const argv = ['--repo', repo, '--task', TASK, '--size', ctx.size, '--mode', ctx.mode || (sc.premerge ? 'pre-merge' : 'finish')];
  if (ctx.bug) argv.push('--bug');
  if (ctx.urgent) argv.push('--urgent');
  argv.push('--target', 'develop');
  if (sc.premerge || ctx.forceTip) argv.push('--tip', ctx.tipArg || ctx.tip);
  if (ctx.forceMerge) argv.push('--merge', ctx.mergeArg || ctx.merge);
  if (ctx.planMode === 'first') argv.push('--plan', 'plan-first');
  else if (ctx.planMode === 'sha' && ctx.includePlan) argv.push('--plan', `${ctx.planRel}@${ctx.planAt || ctx.tip}`);
  if (ctx.row) argv.push('--row', ctx.row);
  argv.push('--receipts', receipts, '--json');
  return { argv, env: {}, expect: spec.expect };
}

if (require.main === module) {
  const [name, outdir] = process.argv.slice(2);
  process.stdout.write(JSON.stringify(build(name, outdir)) + '\n');
}

module.exports = { build };
