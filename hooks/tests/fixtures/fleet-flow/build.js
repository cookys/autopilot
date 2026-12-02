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

function writePlanReview(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const planPath = path.join(dir, '2026-01-01-x.md');
  const rubricPath = path.join(dir, 'rubric.md');
  fs.writeFileSync(planPath, PLAN);
  fs.writeFileSync(rubricPath, RUBRIC);
  const artifact = {
    artifact_type: 'plan_review_artifact',
    logical_plan_id: '2026-01-01-x',
    generation: 1,
    plan_sha256: sha(PLAN),
    rubric_sha256: sha(RUBRIC),
    verdict: 'READY',
    findings: [],
    reviewer_verdicts: [
      { runner: 'claude', model: 'claude-sonnet-5', status: 'reviewed', verdict: 'READY' },
      { runner: 'codex', model: 'gpt-5', status: 'reviewed', verdict: 'READY' },
    ],
  };
  fs.writeFileSync(path.join(dir, 'g1.json'), JSON.stringify(artifact));
  fs.writeFileSync(path.join(dir, 'g1-disp.json'), JSON.stringify({
    logical_plan_id: '2026-01-01-x', generation: 1, findings: [],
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
  if (sc.plan !== 'none') {
    const abs = path.join(repo, ...planRel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, PLAN);
    git(repo, ['add', planRel]);
    git(repo, ['commit', '-m', 'add plan']);
  }
  fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'hooks', 'tests'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'scripts', 'a.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(repo, 'hooks', 'tests', 'a.test.sh'), '#!/bin/sh\nnode scripts/a.js\n');
  git(repo, ['add', 'scripts/a.js', 'hooks/tests/a.test.sh']);
  git(repo, ['commit', '-m', 'code']);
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
    repo, receipts, size: sc.size, urgent: sc.urgent, tip, merge, planRel,
    planMode: sc.plan, includePlan: sc.plan === 'sha', noUsed: false, qc: !!merge,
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
    } else throw new Error('unknown mutation ' + m);
  }

  const st = git(repo, ['status', '--porcelain']);
  if (st.trim()) throw new Error('dirty fixture\n' + st);

  const argv = ['--repo', repo, '--task', TASK, '--size', ctx.size];
  if (ctx.urgent) argv.push('--urgent');
  argv.push('--target', 'develop', '--tip', ctx.tip);
  if (ctx.merge) argv.push('--merge', ctx.merge);
  if (ctx.planMode === 'first') argv.push('--plan', 'plan-first');
  else if (ctx.planMode === 'sha' && ctx.includePlan) argv.push('--plan', `${ctx.planRel}@${ctx.tip}`);
  argv.push('--receipts', receipts, '--json');
  return { argv, env: {}, expect: spec.expect };
}

if (require.main === module) {
  const [name, outdir] = process.argv.slice(2);
  process.stdout.write(JSON.stringify(build(name, outdir)) + '\n');
}

module.exports = { build };
