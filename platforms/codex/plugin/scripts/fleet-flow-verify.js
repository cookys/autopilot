'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const SCRIPT_DIR = __dirname;
const SCHEMA = 'autopilot.fleet-flow-verdict/1';
const EVENTS = {
  1: 'leaving:plan',
  2: 'leaving:plan-review',
  3: 'leaving:code-review',
  4: 'leaving:qc-gate',
  5: 'finish:merge_sha',
  6: 'finish:qc_receipt',
  7: 'finish:urgent-low',
  8: 'finish:used',
};
const SUGGEST = {
  plan_receipt_required: 'pass --plan <path>@<sha> or plan-first',
  plan_blob_missing: 'commit the plan blob named by --plan',
  plan_not_first: 'add the plan commit before changes outside the plans dirs',
  plan_review_required: 'attach a plan-review bundle whose artifact matches the plan blob',
  plan_review_unrepaired: 'change the plan blob and add a Ruling line',
  plan_review_ruling_unresolvable: 'point Ruling at a PM Authorize line for this task and the repaired blob',
  code_review_receipt_missing: 'attach one code-review receipt ledger',
  code_review_ambiguous: 'leave exactly one receipt-*.json',
  code_review_ruling_unresolvable: 'point Ruling at a PM Authorize line for this task and the post-head target',
  entry_stage_skipped: 'record the variant walk in task.json stages',
  diagnose_skipped: 'record a diagnose stage',
  merge_not_found: 'put one Fleet-Task merge on the target first-parent history',
  merge_not_on_target: 'advance refs/remotes/origin/<target> to the merge',
  merge_ambiguous: 'keep a single merge commit for the task',
  merge_not_reviewed_tip: 'merge the reviewed tip as the second parent',
  qc_outcome_refused: 'record a passing qc run for the selected suites',
  qc_trailer_missing: 'add a QC-Verdict: PASS trailer or a .qc verdict artifact',
  urgent_review_missing: 'record code-review and a chain whose base is merge-base of the merge parents',
  urgent_review_invalid: 'finish the post-finish review on the merged head with one completed reviewer',
  used_evidence_unresolvable: 'add one Used: line with a resolvable token',
  used_na_not_allowed: 'include "no user can run it yet" and an E2E: line',
  checker_failed: 'rerun the child checker',
};

function gitEnv(extra) {
  const e = { ...process.env, ...extra };
  delete e.GIT_DIR;
  delete e.GIT_WORK_TREE;
  delete e.GIT_INDEX_FILE;
  delete e.GIT_COMMON_DIR;
  return e;
}

function git(repo, args, encoding = 'utf8') {
  return spawnSync('git', args, { cwd: repo, env: gitEnv(), encoding, maxBuffer: 32 << 20 });
}

function rev(repo, ref) {
  const r = git(repo, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]);
  if (r.status !== 0) return null;
  return r.stdout.trim();
}

function linesOf(r) {
  if (!r || r.status !== 0) return null;
  return r.stdout.split('\n').filter(Boolean);
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function parseArgs(argv) {
  const o = { bug: false, urgent: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--bug') o.bug = true;
    else if (a === '--urgent') o.urgent = true;
    else if (a === '--json') o.json = true;
    else if (a.startsWith('--')) {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) o._bad = a;
      else { o[a.slice(2)] = v; i++; }
    } else o._bad = a;
  }
  return o;
}

function validRel(p) {
  if (!p || path.isAbsolute(p)) return false;
  return !p.split(/[\\/]/).includes('..');
}

function big(size) {
  return size === 'M' || size === 'L' || size === 'XL';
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
  let prev = -1;
  for (const n of walk) {
    if (n === 'research') continue;
    const i = fines.indexOf(n);
    if (i === -1) continue;
    if (i < prev) return false;
    prev = i;
  }
  return true;
}

function main() {
  const flags = parseArgs(process.argv.slice(2));
  const out = {
    schema: SCHEMA,
    task: flags.task || null,
    size: flags.size || null,
    mode: flags.mode || null,
    allowed: false,
    plan_blob: null,
    plan_sha256: null,
    rows: [],
    findings: [],
  };
  const rows = [];
  let fatal = null;

  function die(msg) {
    console.error(msg);
    out.rows = emitRows();
    out.findings = findingsOf(out.rows);
    out.allowed = false;
    process.stdout.write(JSON.stringify(strip(out)) + '\n');
    process.exit(2);
  }

  function emitRows() {
    if (!flags.row) return rows;
    const n = Number(flags.row);
    return rows.filter((r) => r.row === n);
  }

  function findingsOf(list) {
    const f = [];
    for (const r of list) {
      if (r.status !== 'fail' && r.status !== 'warn') continue;
      f.push({
        code: r.code,
        step: r.event,
        explanation: r.detail,
        suggested_change: SUGGEST[r.code] || '',
        severity: r.status === 'fail' ? 'error' : 'warn',
      });
    }
    return f;
  }

  function add(row, status, code, detail, event) {
    rows.push({ row, status, code, detail, event });
  }

  if (flags._bad || !flags.repo || !flags.task || !flags.size || !flags.target || !flags.receipts || !flags.mode) {
    die('usage: fleet-flow-verify --repo --task --size --mode pre-merge|finish --target --receipts [--tip] [--plan] [--merge] [--row]');
  }
  if (flags.mode !== 'pre-merge' && flags.mode !== 'finish') die('bad --mode');
  if (flags.mode === 'pre-merge' && !flags.tip) die('--tip is required in pre-merge');
  if (!/^(XS|S|M|L|XL)$/.test(flags.size)) die('bad --size');
  if (flags.row !== undefined && !/^[1-8]$/.test(flags.row)) die('bad --row');

  const repo = path.resolve(flags.repo);
  const receipts = path.resolve(flags.receipts);
  const size = flags.size;
  const urgent = flags.urgent;
  const bug = flags.bug;
  const mode = out.mode;
  const only = flags.row ? Number(flags.row) : 0;

  let graph;
  try {
    graph = JSON.parse(fs.readFileSync(path.join(SCRIPT_DIR, '../references/fleet-flow-graph.json'), 'utf8'));
  } catch (e) {
    die(`missing export: ${e.message}`);
  }
  if (!graph || graph.schema !== 'autopilot.fleet-flow/1' || !graph.sizes || !Array.isArray(graph.evidence)) {
    die('missing export');
  }

  const inside = git(repo, ['rev-parse', '--is-inside-work-tree']);
  if (inside.status !== 0 || inside.stdout.trim() !== 'true') die('repo unreadable');
  if (!fs.existsSync(receipts) || !fs.statSync(receipts).isDirectory()) die('receipts unreadable');

  const target = rev(repo, flags.target);
  if (!target) die('unresolvable ref');
  if (flags.tip && !rev(repo, flags.tip)) die('unresolvable ref');
  if (flags.merge && !rev(repo, flags.merge)) die('unresolvable ref');
  let tip = flags.mode === 'pre-merge' ? rev(repo, flags.tip) : null;
  let merge = null;

  function evidenceByRow(n) {
    const name = EVENTS[n];
    return graph.evidence.find((e) => e.event === name) || null;
  }

  function eventOf(n) {
    const ev = evidenceByRow(n);
    return (ev && ev.event) || EVENTS[n];
  }

  function policySkip(n) {
    if (n >= 5 && mode !== 'finish') return 'pre-merge';
    if (n === 7) {
      if (!(urgent && big(size))) return 'not urgent-low';
      return null;
    }
    const ev = evidenceByRow(n);
    if (ev && Array.isArray(ev.sizes) && !ev.sizes.includes(size)) return 'size';
    if (n === 3 && urgent && big(size)) return 'deferred: urgent-low';
    return null;
  }

  function emit(n) { return !only || only === n; }

  function parentsOf(sha) {
    const ps = git(repo, ['log', '-1', '--format=%P', sha]);
    if (ps.status !== 0) return [];
    return ps.stdout.trim().split(/\s+/).filter(Boolean);
  }

  function isAncestor(older, newer) {
    return git(repo, ['merge-base', '--is-ancestor', older, newer]).status === 0;
  }

  let phaseBaseMemo;
  function phaseBase() {
    if (phaseBaseMemo !== undefined) return phaseBaseMemo;
    if (mode === 'finish') {
      if (!merge) phaseBaseMemo = null;
      else {
        const parents = parentsOf(merge);
        if (parents.length >= 2) {
          const b = git(repo, ['merge-base', parents[0], parents[1]]);
          phaseBaseMemo = b.status === 0 ? b.stdout.trim() : null;
        } else phaseBaseMemo = parents[0] || null;
      }
    } else {
      const b = git(repo, ['merge-base', target, tip]);
      phaseBaseMemo = b.status === 0 ? b.stdout.trim() : null;
    }
    return phaseBaseMemo;
  }

  function scanTrailers(firstParent) {
    const logArgs = ['log', target];
    if (firstParent) logArgs.push('--first-parent');
    if (big(size)) logArgs.push('--merges');
    logArgs.push('--format=%H%x09%(trailers:key=Fleet-Task,valueonly,separator=%x2C)');
    const logged = git(repo, logArgs);
    if (logged.status !== 0) die('git log failed');
    const found = [];
    for (const line of logged.stdout.split('\n')) {
      if (!line.trim()) continue;
      const tab = line.indexOf('\t');
      const sha = (tab < 0 ? line : line.slice(0, tab)).trim();
      const trailer = tab < 0 ? '' : line.slice(tab + 1);
      const vals = trailer.split(',').map((s) => s.trim()).filter(Boolean);
      if (vals.includes(flags.task)) found.push(sha);
    }
    return found;
  }

  let row5Preset = null;
  if (mode === 'finish') {
    const found = scanTrailers(true);
    const reachable = scanTrailers(false);
    const ev = eventOf(5);
    const originName = (flags.target.startsWith('refs/remotes/') || flags.target.startsWith('origin/'))
      ? flags.target
      : `refs/remotes/origin/${flags.target}`;
    const originSha = rev(repo, originName);
    if (found.length === 0) {
      const passed = flags.merge ? rev(repo, flags.merge) : null;
      const onPassed = passed && originSha && isAncestor(passed, originSha);
      if (passed && !onPassed) row5Preset = { status: 'fail', code: 'merge_not_on_target', detail: originName, event: ev };
      else row5Preset = { status: 'fail', code: 'merge_not_found', detail: 'no discovery', event: ev };
    } else {
      const newest = found[0];
      const others = reachable.filter((s) => s !== newest);
      if (others.some((s) => !isAncestor(s, newest))) {
        row5Preset = { status: 'fail', code: 'merge_ambiguous', detail: reachable.join(','), event: ev };
      } else {
        merge = newest;
        const parents = parentsOf(merge);
        tip = parents.length >= 2 ? parents[1] : merge;
        const passedMerge = flags.merge ? rev(repo, flags.merge) : null;
        const onTarget = originSha && isAncestor(merge, originSha);
        if (passedMerge && passedMerge !== merge) {
          row5Preset = { status: 'fail', code: 'merge_not_found', detail: passedMerge, event: ev };
        } else if (!onTarget) {
          row5Preset = { status: 'fail', code: 'merge_not_on_target', detail: originName, event: ev };
        } else if (flags.tip && rev(repo, flags.tip) !== tip) {
          row5Preset = { status: 'fail', code: 'merge_not_reviewed_tip', detail: 'passed tip', event: ev };
        } else if (big(size) ? parents.length !== 2 : (parents.length !== 1 && parents.length !== 2)) {
          row5Preset = { status: 'fail', code: 'merge_not_reviewed_tip', detail: 'parent count', event: ev };
        } else if (big(size) && !urgent) {
          const p2 = parents[1];
          if (!p2 || p2 !== tip) row5Preset = { status: 'fail', code: 'merge_not_reviewed_tip', detail: 'second parent', event: ev };
          else {
            const reviewed = linesOf(git(repo, ['rev-list', '--no-merges', `${parents[0]}..${p2}`]));
            const span = linesOf(git(repo, ['rev-list', `${phaseBase()}..${tip}`]));
            if (!reviewed || !span) die('rev-list failed');
            const have = new Set(span);
            if (reviewed.some((s) => !have.has(s))) row5Preset = { status: 'fail', code: 'merge_not_reviewed_tip', detail: 'unreviewed commit', event: ev };
          }
        }
      }
    }
  }

  function relDir(key) {
    const layout = require('./lib/repo-layout');
    let p = layout.pathFor(repo, key);
    if (path.isAbsolute(p)) p = path.relative(repo, p);
    return p.split(path.sep).join('/').replace(/^\.\//, '').replace(/\/+$/, '');
  }

  function blobHash(sha, rel) {
    const e = git(repo, ['cat-file', '-e', `${sha}:${rel}`]);
    if (e.status !== 0) return null;
    const r = git(repo, ['cat-file', 'blob', `${sha}:${rel}`], 'buffer');
    if (r.status !== 0) return null;
    return sha256(r.stdout);
  }

  function computePlan() {
    if (!flags.plan) return { blob: null, fail: ['plan_receipt_required', 'missing --plan'] };
    const b = phaseBase();
    if (flags.plan === 'plan-first') {
      const b0 = phaseBase();
      if (!b0 || !tip) return { blob: null, fail: ['plan_receipt_required', 'no phase base'] };
      const plansDir = relDir('plans_dir');
      const evDir = relDir('plans_evidence_dir');
      const diff = linesOf(git(repo, ['diff', '--diff-filter=A', '--name-only', b, tip]));
      if (!diff) die('git diff failed');
      const added = diff.filter((file) => {
        const pre = plansDir + '/';
        if (!file.startsWith(pre)) return false;
        const rest = file.slice(pre.length);
        if (!rest || rest.includes('/')) return false;
        if (rest === 'INDEX.md' || rest.endsWith('explore-synthesis.md')) return false;
        return /^\d{4}-\d{2}-\d{2}-.+\.md$/.test(rest);
      });
      if (added.length === 0) return { blob: null, fail: ['plan_receipt_required', 'no plan added'] };
      if (added.length > 1) return { blob: null, fail: ['plan_not_first', 'multiple plans'] };
      const planRel = added[0];
      const commits = linesOf(git(repo, ['rev-list', '--reverse', '--topo-order', `${b}..${tip}`]));
      if (!commits) die('rev-list failed');
      const names = (c) => linesOf(git(repo, ['diff-tree', '-r', '--no-commit-id', '--name-only', '--root', c])) || [];
      const outside = (file) => {
        const base = file.split('/').pop();
        if (base === 'INDEX.md') return false;
        if (file === plansDir || file.startsWith(plansDir + '/')) return false;
        if (file === evDir || file.startsWith(evDir + '/')) return false;
        return true;
      };
      let firstOut = null;
      for (const c of commits) {
        if (names(c).some(outside)) { firstOut = c; break; }
      }
      const add = commits.find((c) => names(c).includes(planRel));
      if (!add) return { blob: null, fail: ['plan_not_first', 'adding commit not found'] };
      if (firstOut && add !== firstOut) {
        const anc = git(repo, ['merge-base', '--is-ancestor', add, firstOut]);
        if (anc.status !== 0) return { blob: null, fail: ['plan_not_first', 'plan commit is after other changes'] };
      }
      const blob = blobHash(tip, planRel);
      if (!blob) return { blob: null, fail: ['plan_blob_missing', planRel] };
      return { blob, rel: planRel, commit: tip, fail: null };
    }
    const at = flags.plan.lastIndexOf('@');
    if (at <= 0) die('bad --plan');
    const rel = flags.plan.slice(0, at);
    const sha = flags.plan.slice(at + 1);
    if (!validRel(rel) || !/^[0-9a-fA-F]{7,40}$/.test(sha)) die('bad --plan');
    const blob = blobHash(sha, rel);
    if (!blob) return { blob: null, fail: ['plan_blob_missing', rel] };
    return { blob, rel, commit: rev(repo, sha), fail: null };
  }

  function publishPlan(rel, commit, contentSha) {
    const full = commit ? rev(repo, commit) : null;
    if (!full || !rel || !contentSha) return;
    out.plan_blob = `${rel}@${full}`;
    out.plan_sha256 = contentSha;
  }

  function readTaskResult() {
    try { return fs.readFileSync(path.join(receipts, 'task_result.txt'), 'utf8'); }
    catch { return ''; }
  }

  function loadRulings() {
    const p = path.join(receipts, 'rulings.json');
    if (!fs.existsSync(p)) return null;
    try {
      const j = JSON.parse(fs.readFileSync(p, 'utf8'));
      return Array.isArray(j) ? j : null;
    } catch { return null; }
  }

  function authorizations(id) {
    const list = loadRulings();
    if (!list) return { code: 'missing' };
    const row = list.find((r) => r && r.id === id);
    if (!row) return { code: 'invented' };
    if (row.sender_is_pm !== true) return { code: 'sender' };
    const body = typeof row.body === 'string' ? row.body : '';
    const re = /^Authorize:[ \t]+(\S+)[ \t]+([0-9a-fA-F]{40,64})[ \t]*$/gm;
    const hexes = [];
    let sawTask = false;
    let sawOther = false;
    let m;
    while ((m = re.exec(body))) {
      if (m[1] !== flags.task) { sawOther = true; continue; }
      sawTask = true;
      hexes.push(m[2].toLowerCase());
    }
    if (!sawTask) return { code: sawOther ? 'task' : 'body' };
    return { hexes };
  }

  function rulingPointers() {
    return [...readTaskResult().matchAll(/^Ruling:[ \t]*(\S+)/gm)].map((m) => m[1]);
  }

  function fines() {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(receipts, 'task.json'), 'utf8'));
      if (!j || !Array.isArray(j.stages)) return [];
      return j.stages.map((s) => (s && typeof s.fine === 'string' ? s.fine : ''));
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      return [];
    }
  }

  function variants() {
    const all = graph.sizes[size] || [];
    let v = all.filter((x) => !!x.bug === bug && !!x.urgent_low === urgent);
    if ((size === 'XS' || size === 'S') && v.length === 0) v = all.filter((x) => !!x.bug === bug);
    return v;
  }

  function runNode(args, env) {
    return spawnSync(process.execPath, args, {
      cwd: repo,
      env: env || gitEnv(),
      encoding: 'utf8',
      maxBuffer: 32 << 20,
    });
  }

  const s1 = policySkip(1);
  const s2 = policySkip(2);
  let plan = { blob: null, fail: null };
  if ((emit(1) && !s1) || (emit(2) && !s2)) plan = computePlan();
  if (plan.blob) publishPlan(plan.rel, plan.commit, plan.blob);

  if (emit(1)) {
    const ev = eventOf(1);
    if (s1) add(1, 'skip', 'skip', s1, ev);
    else if (plan.fail) add(1, 'fail', plan.fail[0], plan.fail[1], ev);
    else add(1, 'pass', 'ok', 'ok', ev);
  }

  if (emit(2)) {
    const ev = eventOf(2);
    if (s2) add(2, 'skip', 'skip', s2, ev);
    else add(2, ...row2(ev), ev);
  }

  function row2(ev) {
    const dir = path.join(receipts, 'plan-review');
    if (!fs.existsSync(dir)) return ['fail', 'plan_review_required', 'no plan-review dir'];
    let names;
    try { names = fs.readdirSync(dir); }
    catch (e) { return ['fail', 'plan_review_required', e.message]; }
    let best = -1;
    for (const n of names) {
      const m = /^g(\d+)\.json$/.exec(n);
      if (!m) continue;
      const k = Number(m[1]);
      if (names.includes(`g${k}-disp.json`) && k > best) best = k;
    }
    if (best < 0) return ['fail', 'plan_review_required', 'no gN pair'];
    const artPath = path.join(dir, `g${best}.json`);
    const dispPath = path.join(dir, `g${best}-disp.json`);
    let artifact;
    let disp;
    try {
      artifact = JSON.parse(fs.readFileSync(artPath, 'utf8'));
      disp = JSON.parse(fs.readFileSync(dispPath, 'utf8'));
    } catch (e) {
      return ['fail', 'plan_review_required', e.message];
    }
    const skip = new Set([`g${best}.json`, `g${best}-disp.json`]);
    let planFile = null;
    let rubricFile = null;
    for (const n of names) {
      if (skip.has(n)) continue;
      const full = path.join(dir, n);
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      if (!st.isFile()) continue;
      const h = sha256(fs.readFileSync(full));
      if (h === artifact.plan_sha256) planFile = full;
      if (h === artifact.rubric_sha256) rubricFile = full;
    }
    if (!planFile || !rubricFile) return ['fail', 'plan_review_required', 'plan or rubric file missing'];
    const r = runNode([
      path.join(SCRIPT_DIR, 'check-phase-review-receipt.js'),
      '--plan-artifact', artPath,
      '--dispositions', dispPath,
      '--plan-file', planFile,
      '--rubric-file', rubricFile,
      '--repo-root', repo,
    ]);
    if (r.error || r.status === null) die(`plan review checker could not run: ${r.error ? r.error.message : 'no status'}`);
    if (r.status !== 0) return ['fail', 'plan_review_required', 'checker'];
    const blocked = Array.isArray(disp.findings) && disp.findings.some((f) => f && f.disposition === 'accepted_blocker');
    const planRel = planPath();
    if (blocked) {
      const ids = rulingPointers();
      if (ids.length === 0) return ['fail', 'plan_review_ruling_unresolvable', 'no Ruling pointer'];
      const reviewed = String(artifact.plan_sha256 || '').toLowerCase();
      const b = phaseBase();
      const candidates = [];
      if (flags.plan && flags.plan !== 'plan-first') {
        const at = flags.plan.lastIndexOf('@');
        if (at > 0) candidates.push(flags.plan.slice(at + 1));
      }
      if (b && tip) {
        const span = linesOf(git(repo, ['rev-list', `${b}..${tip}`])) || [];
        candidates.push(...span);
      }
      let unrepaired = false;
      let code = 'body';
      for (const id of ids) {
        const auth = authorizations(id);
        if (!auth.hexes) { code = auth.code; continue; }
        for (const hex of auth.hexes) {
          if (hex === reviewed) { unrepaired = true; continue; }
          if (!planRel) { code = 'no plan path'; continue; }
          const bound = candidates.find((c) => blobHash(c, planRel) === hex);
          if (!bound) { code = 'sha'; continue; }
          publishPlan(planRel, bound, hex);
          return ['pass', 'ok', 'ok'];
        }
      }
      if (unrepaired) return ['fail', 'plan_review_unrepaired', 'unchanged plan'];
      return ['fail', 'plan_review_ruling_unresolvable', code];
    }
    if (artifact.verdict !== 'READY' && artifact.verdict !== 'CONDITIONAL') {
      return ['fail', 'plan_review_required', `verdict ${artifact.verdict}`];
    }
    const reviewed = String(artifact.plan_sha256 || '').toLowerCase();
    if (!planRel) return ['fail', 'plan_review_required', 'no plan path'];
    if (flags.plan === 'plan-first') {
      const b = phaseBase();
      const span = b && tip ? (linesOf(git(repo, ['rev-list', `${b}..${tip}`])) || []) : [];
      const hit = span.find((c) => blobHash(c, planRel) === reviewed);
      if (!hit) return ['fail', 'plan_review_required', 'plan-first blob'];
      publishPlan(planRel, hit, reviewed);
      return ['pass', 'ok', 'ok'];
    }
    if (out.plan_sha256 === reviewed) return ['pass', 'ok', 'ok'];
    return ['fail', 'plan_review_required', `verdict ${artifact.verdict}`];
  }

  function planPath() {
    if (!flags.plan || flags.plan === 'plan-first') {
      if (!tip || !phaseBase()) return null;
      const plansDir = relDir('plans_dir');
      const diff = linesOf(git(repo, ['diff', '--diff-filter=A', '--name-only', phaseBase(), tip])) || [];
      const added = diff.filter((file) => {
        const pre = plansDir + '/';
        if (!file.startsWith(pre)) return false;
        const rest = file.slice(pre.length);
        return rest && !rest.includes('/') && /^\d{4}-\d{2}-\d{2}-.+\.md$/.test(rest);
      });
      return added.length === 1 ? added[0] : null;
    }
    const at = flags.plan.lastIndexOf('@');
    if (at <= 0) return null;
    return flags.plan.slice(0, at);
  }

  if (emit(3)) {
    const ev = eventOf(3);
    const sk = policySkip(3);
    if (sk) add(3, 'skip', 'skip', sk, ev);
    else add(3, ...row3(), ev);
  }

  function row3() {
    const dir = path.join(receipts, 'code-review');
    if (!fs.existsSync(dir)) return ['fail', 'code_review_receipt_missing', 'no code-review dir'];
    let names;
    try { names = fs.readdirSync(dir); }
    catch (e) { return ['fail', 'code_review_receipt_missing', e.message]; }
    const base = phaseBase();
    if (!base || !tip) return ['fail', 'code_review_receipt_missing', 'no phase base'];
    const args = [
      path.join(SCRIPT_DIR, 'check-phase-review-receipt.js'),
      '--ledger', dir,
      '--branch', tip,
      '--phase-base', base,
      '--repo-root', repo,
    ];
    if (names.includes('packets.json')) args.push('--packets', path.join(dir, 'packets.json'));
    if (!names.includes('packets.json') && names.includes('chain.txt')) {
      args.push('--chain', fs.readFileSync(path.join(dir, 'chain.txt'), 'utf8').trim());
    } else if (!names.includes('packets.json')) {
      const recs = names.filter((n) => /^receipt-.+\.json$/.test(n));
      if (recs.length === 0) return ['fail', 'code_review_receipt_missing', 'no receipt'];
      if (recs.length > 1) return ['fail', 'code_review_ambiguous', recs.join(',')];
      const phase = recs[0].replace(/^receipt-/, '').replace(/\.json$/, '');
      args.push('--phase', phase);
      if (names.includes('post-head-ledger.json')) {
        const ph = path.join(dir, 'post-head-ledger.json');
        let rulingId;
        try { rulingId = JSON.parse(fs.readFileSync(ph, 'utf8')).ruling; }
        catch (e) { return ['fail', 'code_review_receipt_missing', e.message]; }
        const pointed = rulingPointers();
        const id = typeof rulingId === 'string' ? rulingId : '';
        if (!id || !pointed.includes(id)) return ['fail', 'code_review_ruling_unresolvable', 'pointer'];
        const auth = authorizations(id);
        if (!auth.hexes) return ['fail', 'code_review_ruling_unresolvable', auth.code || 'ruling'];
        const history = linesOf(git(repo, ['rev-list', '--first-parent', target]));
        let pinned = null;
        if (history) {
          for (const hex of auth.hexes) {
            const full = rev(repo, hex);
            if (full && history.includes(full)) { pinned = full; break; }
          }
        }
        if (!pinned) return ['fail', 'code_review_ruling_unresolvable', 'sha'];
        args.push('--post-head-ledger', ph, '--post-head-target', pinned);
      }
    }
    const r = runNode(args);
    if (r.error || r.status === null) die(`code review checker could not run: ${r.error ? r.error.message : 'no status'}`);
    if (r.status !== 0) return ['fail', 'code_review_receipt_missing', 'checker'];
    return ['pass', 'ok', 'ok'];
  }

  if (emit(4)) {
    const ev = eventOf(4);
    const sk = policySkip(4);
    if (sk) add(4, 'skip', 'skip', sk, ev);
    else {
      const st = fines();
      const list = st || [];
      if (bug && !list.includes('diagnose')) add(4, 'warn', 'diagnose_skipped', 'no diagnose', ev);
      else if (st === null || list.length === 0 || !variants().some((v) => variantHolds(v, list))) {
        add(4, 'warn', 'entry_stage_skipped', 'walk', ev);
      } else add(4, 'pass', 'ok', 'ok', ev);
    }
  }

  let row5 = null;
  function ensureRow5() {
    if (row5) return row5;
    const ev = eventOf(5);
    const sk = policySkip(5);
    if (sk) {
      row5 = { status: 'skip', code: 'skip', detail: sk, event: ev };
      return row5;
    }
    if (row5Preset) row5 = row5Preset;
    else row5 = { status: 'pass', code: 'ok', detail: 'ok', event: ev };
    return row5;
  }

  if (emit(5) || emit(6) || (emit(7) && !policySkip(7))) ensureRow5();
  if (emit(5)) {
    const r = ensureRow5();
    add(5, r.status, r.code, r.detail, r.event);
  }

  if (emit(6)) {
    const ev = eventOf(6);
    const sk = policySkip(6);
    if (sk) add(6, 'skip', 'skip', sk, ev);
    else if (ensureRow5().status !== 'pass') add(6, 'fail', 'qc_outcome_refused', 'no merge selected', ev);
    else add(6, ...row6(), ev);
  }

  function verdictArtifactOk(sha) {
    let text;
    try { text = fs.readFileSync(path.join(repo, '.qc', `${sha}.verdict.json`), 'utf8'); }
    catch { return false; }
    let obj;
    try { obj = JSON.parse(text); } catch { return false; }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
    const hasV = Object.prototype.hasOwnProperty.call(obj, 'verdict');
    const hasT = Object.prototype.hasOwnProperty.call(obj, 'tree');
    if (!hasV && !hasT) return false;
    if (hasV && obj.verdict !== 'PASS') return false;
    if (hasT) {
      const tree = git(repo, ['rev-parse', `${sha}^{tree}`]);
      if (tree.status !== 0 || tree.stdout.trim() !== obj.tree) return false;
    }
    return true;
  }

  function row6() {
    const base = phaseBase();
    if (!base || !merge) return ['fail', 'qc_outcome_refused', 'no phase base'];
    const args = [
      path.join(SCRIPT_DIR, 'check-test-outcome.js'),
      '--root', repo,
      '--range', `${base}..${merge}`,
      '--head', merge,
      '--rerun', 'sample',
    ];
    if (process.env.FLEET_FLOW_BUDGET_S) args.push('--budget-s', process.env.FLEET_FLOW_BUDGET_S);
    const qcBundle = path.join(receipts, 'qc-record');
    if (fs.existsSync(qcBundle) && fs.statSync(qcBundle).isDirectory()) {
      args.push('--record-file', path.join(qcBundle, 'qc-runs', `${merge}.json`));
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-flow-'));
    const env = gitEnv();
    for (const k of ['CLAUDE_CODE_SESSION_ID', 'AUTOPILOT_SESSION_ID', 'FLEET_ADDRESS', 'AUTOPILOT_FLEET_ADDRESS', 'AUTOPILOT_PARENT_SESSION_ID']) delete env[k];
    env.AUTOPILOT_SESSION_MODE_DIR = tmp;
    env.FLEET_BIN = 'false';
    let r;
    try {
      r = runNode(args, env);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    if (r.error || r.status === null || r.status === 2) {
      fatal = (r.stderr || '').trim() || 'check-test-outcome could not check';
      console.error(fatal);
      return ['fail', 'checker_failed', fatal];
    }
    if (r.status === 1) {
      let code = 'refused';
      const line = (r.stdout || '').trim().split('\n').filter(Boolean).pop();
      if (line) {
        try { code = JSON.parse(line).code || code; } catch { /* untrusted checker line */ }
      }
      return ['fail', 'qc_outcome_refused', code];
    }
    if (r.status !== 0) {
      fatal = 'check-test-outcome status ' + r.status;
      console.error(fatal);
      return ['fail', 'checker_failed', fatal];
    }
    const field = (name) => {
      const g = spawnSync('bash', [path.join(SCRIPT_DIR, 'resolve-qc-gate.sh'), '--field', name], {
        cwd: repo, env: gitEnv(), encoding: 'utf8',
      });
      if (g.status !== 0) return null;
      return g.stdout.trim();
    };
    const protectedPaths = field('protected_paths');
    const evidence = field('evidence');
    if (protectedPaths === null || evidence === null) {
      fatal = 'resolve-qc-gate failed';
      console.error(fatal);
      return ['fail', 'checker_failed', fatal];
    }
    const names = linesOf(git(repo, ['diff', '--name-only', `${base}..${merge}`]));
    if (!names) die('git diff failed');
    const prefixes = protectedPaths.split(',').map((s) => s.trim()).filter(Boolean);
    const touches = prefixes.length > 0 && names.some((f) => prefixes.some((p) => f.startsWith(p)));
    if (!touches) return ['pass', 'ok', 'ok'];
    const msg = git(repo, ['log', '-1', '--format=%B', merge]);
    if (msg.status !== 0) die('git log failed');
    const trailerOk = /^\s*QC-Verdict:\s*PASS/mi.test(msg.stdout);
    let artifactOk = false;
    if (evidence === 'artifact' || evidence === 'either') {
      const shas = linesOf(git(repo, ['rev-list', `${base}..${merge}`]));
      if (!shas) die('rev-list failed');
      artifactOk = shas.some((s) => verdictArtifactOk(s));
    }
    let ok = trailerOk;
    if (evidence === 'artifact') ok = artifactOk;
    else if (evidence === 'either') ok = trailerOk || artifactOk;
    if (!ok) return ['fail', 'qc_trailer_missing', evidence];
    return ['pass', 'ok', 'ok'];
  }

  if (fatal) {
    out.rows = emitRows();
    out.findings = findingsOf(out.rows);
    out.allowed = false;
    process.stdout.write(JSON.stringify(strip(out)) + '\n');
    process.exit(2);
  }

  if (emit(7)) {
    const ev = eventOf(7);
    const sk = policySkip(7);
    if (sk) add(7, 'skip', 'skip', sk, ev);
    else add(7, ...row7(), ev);
  }

  function row7() {
    const list = fines() || [];
    if (!list.includes('code-review')) return ['warn', 'urgent_review_missing', 'stage'];
    const dir = path.join(receipts, 'code-review');
    if (!fs.existsSync(dir)) return ['warn', 'urgent_review_missing', 'bundle'];
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return ['warn', 'urgent_review_missing', 'bundle']; }
    if (names.length === 0) return ['warn', 'urgent_review_missing', 'empty'];
    if (!merge) return ['warn', 'urgent_review_missing', 'no merge'];
    const parents = parentsOf(merge);
    if (parents.length < 2) return ['warn', 'urgent_review_invalid', 'parents'];
    const mb = git(repo, ['merge-base', parents[0], parents[1]]);
    const base = mb.status === 0 ? mb.stdout.trim() : '';
    const head = parents[1];
    if (!base || !head) return ['warn', 'urgent_review_invalid', 'base'];
    const recs = names.filter((n) => /^receipt-.+\.json$/.test(n));
    if (recs.length !== 1) return ['warn', 'urgent_review_invalid', 'phase'];
    const phase = recs[0].replace(/^receipt-/, '').replace(/\.json$/, '');
    const args = [
      path.join(SCRIPT_DIR, 'check-phase-review-receipt.js'),
      '--post-finish',
      '--ledger', dir,
      '--phase', phase,
      '--branch', head,
      '--phase-base', base,
      '--repo-root', repo,
    ];
    const r = runNode(args);
    if (r.error || r.status === null) die(`code review checker could not run: ${r.error ? r.error.message : 'no status'}`);
    if (r.status === 0) return ['pass', 'ok', 'ok'];
    return ['warn', 'urgent_review_invalid', (r.stderr || '').trim().split('\n')[0] || 'checker'];
  }

  if (emit(8)) {
    const ev = eventOf(8);
    const sk = policySkip(8);
    if (sk) add(8, 'skip', 'skip', sk, ev);
    else add(8, ...row8(), ev);
  }

  function row8() {
    const text = readTaskResult();
    const ms = [...text.matchAll(/^Used:[ \t]*(user|e2e|n\/a)\b[ \t]*(.*)$/gm)];
    if (ms.length !== 1) return ['fail', 'used_evidence_unresolvable', 'Used line'];
    const kind = ms[0][1];
    const rest = ms[0][2];
    if (!rest || !rest.trim()) return ['fail', 'used_evidence_unresolvable', 'empty'];
    if (kind === 'n/a') {
      if (!big(size)) return ['pass', 'ok', 'ok'];
      if (rest.includes('no user can run it yet') && /^E2E:[ \t]*\S+/mi.test(text)) return ['pass', 'ok', 'ok'];
      return ['fail', 'used_na_not_allowed', rest];
    }
    const tokens = rest.split(/\s+/).filter(Boolean);
    const ok = tokens.some((t) => {
      if (/^https?:\/\//i.test(t)) {
        try {
          const u = new URL(t);
          return (u.protocol === 'http:' || u.protocol === 'https:') && !!u.host;
        } catch { return false; }
      }
      if (/^[0-9a-f]{7,40}$/i.test(t)) {
        if (git(repo, ['cat-file', '-e', `${t}^{commit}`]).status === 0) return true;
      }
      if (/^[0-9a-f]{16,64}$/i.test(t)) {
        const bin = process.env.FLEET_BIN || 'fleet';
        const tmp = path.join(os.tmpdir(), `ffv-${process.pid}-${Date.now()}`);
        const r = spawnSync(bin, ['fetch', t, tmp], { encoding: 'utf8' });
        if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
        if (r.error) die(`fleet fetch could not run: ${r.error.message}`);
        if (r.status === 0) return true;
      }
      return false;
    });
    if (!ok) return ['fail', 'used_evidence_unresolvable', 'no token'];
    return ['pass', 'ok', 'ok'];
  }

  out.rows = emitRows();
  out.findings = findingsOf(out.rows);
  out.allowed = out.rows.every((r) => r.status !== 'fail');
  process.stdout.write(JSON.stringify(strip(out)) + '\n');
  process.exit(out.allowed ? 0 : 1);
}

function strip(out) {
  out.rows = out.rows.map((r) => ({ row: r.row, status: r.status, code: r.code, detail: r.detail }));
  return out;
}

main();
