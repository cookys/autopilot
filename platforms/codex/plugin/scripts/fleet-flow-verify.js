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
  code_review_receipt_missing: 'attach one code-review receipt ledger',
  code_review_ambiguous: 'leave exactly one receipt-*.json',
  entry_stage_skipped: 'record the variant walk in task.json stages',
  diagnose_skipped: 'record a diagnose stage',
  merge_not_found: 'put one Fleet-Task merge on the target first-parent history',
  merge_not_on_target: 'advance refs/remotes/origin/<target> to the merge',
  merge_ambiguous: 'keep a single merge commit for the task',
  merge_not_reviewed_tip: 'merge the reviewed tip as the second parent',
  qc_outcome_refused: 'record a passing qc run for the selected suites',
  qc_trailer_missing: 'add a QC-Verdict: PASS trailer or a .qc verdict artifact',
  urgent_review_missing: 'record code-review and a chain whose base is merge-base of the merge parents',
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
  return true;
}

function main() {
  const flags = parseArgs(process.argv.slice(2));
  const out = {
    schema: SCHEMA,
    task: flags.task || null,
    size: flags.size || null,
    mode: flags.merge ? 'finish' : 'pre-merge',
    allowed: false,
    plan_blob: null,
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

  if (flags._bad || !flags.repo || !flags.task || !flags.size || !flags.target || !flags.tip || !flags.receipts) {
    die('usage: fleet-flow-verify --repo --task --size --target --tip --receipts [--plan] [--merge] [--row]');
  }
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

  const tip = rev(repo, flags.tip);
  const target = rev(repo, flags.target);
  const merge = flags.merge ? rev(repo, flags.merge) : null;
  if (!tip || !target || (flags.merge && !merge)) die('unresolvable ref');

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

  let phaseBaseMemo;
  function phaseBase() {
    if (phaseBaseMemo !== undefined) return phaseBaseMemo;
    if (!merge) {
      const b = git(repo, ['merge-base', target, tip]);
      phaseBaseMemo = b.status === 0 ? b.stdout.trim() : null;
    } else {
      const ps = git(repo, ['log', '-1', '--format=%P', merge]);
      const parents = ps.status === 0 ? ps.stdout.trim().split(/\s+/).filter(Boolean) : [];
      if (parents.length >= 2) {
        const b = git(repo, ['merge-base', parents[0], tip]);
        phaseBaseMemo = b.status === 0 ? b.stdout.trim() : null;
      } else phaseBaseMemo = parents[0] || null;
    }
    if (!phaseBaseMemo) die('no phase base');
    return phaseBaseMemo;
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
      return { blob, fail: null };
    }
    const at = flags.plan.lastIndexOf('@');
    if (at <= 0) die('bad --plan');
    const rel = flags.plan.slice(0, at);
    const sha = flags.plan.slice(at + 1);
    if (!validRel(rel) || !/^[0-9a-fA-F]{7,40}$/.test(sha)) die('bad --plan');
    const blob = blobHash(sha, rel);
    if (!blob) return { blob: null, fail: ['plan_blob_missing', rel] };
    return { blob, fail: null };
  }

  function readTaskResult() {
    try { return fs.readFileSync(path.join(receipts, 'task_result.txt'), 'utf8'); }
    catch { return ''; }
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
  if (plan.blob) out.plan_blob = plan.blob;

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
    if (blocked) {
      const ruling = /^Ruling:[ \t]*\S+/m.test(readTaskResult());
      if (out.plan_blob && artifact.plan_sha256 && out.plan_blob !== artifact.plan_sha256 && ruling) {
        return ['pass', 'ok', 'ok'];
      }
      return ['fail', 'plan_review_unrepaired', 'accepted_blocker'];
    }
    if ((artifact.verdict === 'READY' || artifact.verdict === 'CONDITIONAL') && artifact.plan_sha256 === out.plan_blob) {
      return ['pass', 'ok', 'ok'];
    }
    return ['fail', 'plan_review_required', `verdict ${artifact.verdict}`];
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
    const args = [
      path.join(SCRIPT_DIR, 'check-phase-review-receipt.js'),
      '--ledger', dir,
      '--branch', tip,
      '--phase-base', phaseBase(),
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
        args.push('--post-head-ledger', ph, '--post-head-target', flags.target);
        let ruling;
        try { ruling = JSON.parse(fs.readFileSync(ph, 'utf8')).ruling; }
        catch (e) { return ['fail', 'code_review_receipt_missing', e.message]; }
        if (typeof ruling !== 'string' || !ruling || !readTaskResult().includes(ruling)) {
          return ['fail', 'code_review_receipt_missing', 'ruling'];
        }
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
    const logArgs = ['log', '--first-parent', target];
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
    const originName = (flags.target.startsWith('refs/remotes/') || flags.target.startsWith('origin/'))
      ? flags.target
      : `refs/remotes/origin/${flags.target}`;
    const originSha = rev(repo, originName);
    const trailersOf = (sha) => {
      const r = git(repo, ['log', '-1', '--format=%(trailers:key=Fleet-Task,valueonly,separator=%x2C)', sha]);
      if (r.status !== 0) return [];
      return r.stdout.trim().split(',').map((s) => s.trim()).filter(Boolean);
    };
    const onTarget = originSha && git(repo, ['merge-base', '--is-ancestor', merge, originSha]).status === 0;
    if (found.length === 0) {
      const has = trailersOf(merge).includes(flags.task);
      if (has && !onTarget) row5 = { status: 'fail', code: 'merge_not_on_target', detail: originName, event: ev };
      else row5 = { status: 'fail', code: 'merge_not_found', detail: 'no discovery', event: ev };
    } else if (found.length > 1) {
      row5 = { status: 'fail', code: 'merge_ambiguous', detail: found.join(','), event: ev };
    } else if (found[0] !== merge) {
      row5 = { status: 'fail', code: 'merge_not_found', detail: found[0], event: ev };
    } else if (!onTarget) {
      row5 = { status: 'fail', code: 'merge_not_on_target', detail: originName, event: ev };
    } else if (big(size) && !urgent) {
      const ps = git(repo, ['log', '-1', '--format=%P', merge]);
      const parents = ps.status === 0 ? ps.stdout.trim().split(/\s+/).filter(Boolean) : [];
      const p2 = parents[1];
      if (p2 !== tip) row5 = { status: 'fail', code: 'merge_not_reviewed_tip', detail: 'second parent', event: ev };
      else {
        const reviewed = linesOf(git(repo, ['rev-list', '--no-merges', `${parents[0]}..${p2}`]));
        const span = linesOf(git(repo, ['rev-list', `${phaseBase()}..${tip}`]));
        if (!reviewed || !span) die('rev-list failed');
        const have = new Set(span);
        if (reviewed.some((s) => !have.has(s))) row5 = { status: 'fail', code: 'merge_not_reviewed_tip', detail: 'unreviewed commit', event: ev };
        else row5 = { status: 'pass', code: 'ok', detail: 'ok', event: ev };
      }
    } else row5 = { status: 'pass', code: 'ok', detail: 'ok', event: ev };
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
    else if (ensureRow5().status !== 'pass') add(6, 'skip', 'skip', 'no merge selected', ev);
    else add(6, ...row6(), ev);
  }

  function row6() {
    const args = [
      path.join(SCRIPT_DIR, 'check-test-outcome.js'),
      '--root', repo,
      '--range', `${phaseBase()}..${merge}`,
      '--head', merge,
      '--rerun', 'sample',
    ];
    if (process.env.FLEET_FLOW_BUDGET_S) args.push('--budget-s', process.env.FLEET_FLOW_BUDGET_S);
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
    const names = linesOf(git(repo, ['diff', '--name-only', `${phaseBase()}..${merge}`]));
    if (!names) die('git diff failed');
    const prefixes = protectedPaths.split(',').map((s) => s.trim()).filter(Boolean);
    const touches = prefixes.length > 0 && names.some((f) => prefixes.some((p) => f.startsWith(p)));
    if (!touches) return ['pass', 'ok', 'ok'];
    const msg = git(repo, ['log', '-1', '--format=%B', merge]);
    if (msg.status !== 0) die('git log failed');
    const trailerOk = /^\s*QC-Verdict:\s*PASS/mi.test(msg.stdout);
    let artifactOk = false;
    if (evidence === 'artifact' || evidence === 'either') {
      const shas = linesOf(git(repo, ['rev-list', `${phaseBase()}..${merge}`]));
      if (!shas) die('rev-list failed');
      artifactOk = shas.some((s) => fs.existsSync(path.join(repo, '.qc', `${s}.verdict.json`)));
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
    else {
      const list = fines() || [];
      const ps = git(repo, ['log', '-1', '--format=%P', merge]);
      const parents = ps.status === 0 ? ps.stdout.trim().split(/\s+/).filter(Boolean) : [];
      let baseOk = false;
      if (parents.length >= 2 && list.includes('code-review')) {
        const mb = git(repo, ['merge-base', parents[0], parents[1]]);
        const want = mb.status === 0 ? mb.stdout.trim() : '';
        const dir = path.join(receipts, 'code-review');
        if (want && fs.existsSync(dir)) {
          for (const n of fs.readdirSync(dir)) {
            if (!n.startsWith('review-')) continue;
            const cj = path.join(dir, n, 'chain.json');
            if (!fs.existsSync(cj)) continue;
            try {
              const arr = JSON.parse(fs.readFileSync(cj, 'utf8'));
              if (Array.isArray(arr) && arr[0] && arr[0].base === want) baseOk = true;
            } catch { /* untrusted ledger */ }
          }
        }
      }
      if (baseOk) add(7, 'pass', 'ok', 'ok', ev);
      else add(7, 'warn', 'urgent_review_missing', 'code-review chain', ev);
    }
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
