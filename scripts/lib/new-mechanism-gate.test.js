'use strict';
require('../../hooks/tests/isolate-self.js');
// M6 merge gate tests: temp git repos, temp HOME, stub fleet binary; never touches the real fleet or the real Claude config dir.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const CLI = path.resolve(__dirname, '..', 'check-phase-review-receipt.js');
const CFG = fs.readFileSync(path.join(__dirname, 'managed-paths.json'), 'utf8');
const lib = require('./new-mechanism-gate');
const { classifyRelocation } = lib;

// Every temp dir this file makes is removed when the process exits, pass or fail.
const _tmps = [];
function mkTmp(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  _tmps.push(d);
  return d;
}
process.on('exit', () => { for (const d of _tmps) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } } });

const sh = (cwd, args, input) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', input, env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_GLOBAL: '/dev/null' } });
  assert.strictEqual(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const put = (root, f, text) => { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), text); };
const commit = (root, msg) => { sh(root, ['add', '-A']); sh(root, ['commit', '-q', '-m', msg]); return sh(root, ['rev-parse', 'HEAD']); };

const PLAN_PREFIX = '# plan\nbody text\n\n';
const scopeText = (items) => `\`\`\`yaml\nscope:\n  items:\n${items.map((i) => `    - {id: ${i.id}, repo: ${i.repo}, paths: [${i.paths.join(', ')}]}`).join('\n')}\n\`\`\`\n`;

function mk(opts = {}) {
  const d = mkTmp('m6-');
  const root = path.join(d, 'repo'); const planRepo = path.join(d, 'pm'); const home = path.join(d, 'home');
  fs.mkdirSync(root); fs.mkdirSync(planRepo); fs.mkdirSync(home);
  sh(root, ['init', '-q', '-b', 'develop']); sh(planRepo, ['init', '-q', '-b', 'main']);
  const cfgText = opts.repo ? CFG.replace('"repo": "autopilot"', `"repo": ${JSON.stringify(opts.repo)}`) : CFG;
  put(root, 'scripts/lib/managed-paths.json', cfgText);
  put(root, 'hooks/old.js', 'process.exit(0);\n');
  put(root, 'scripts/old.js', 'console.log(1);\n');
  put(root, 'tests/t.js', 'x\n');
  const base = commit(root, 'base');
  const planA = opts.planA || PLAN_PREFIX + scopeText([{ id: 'M6', repo: 'autopilot', paths: ['scripts/', 'hooks/'] }, { id: 'M7', repo: 'autopilot', paths: ['scripts/'] }]);
  put(planRepo, 'plan.md', planA);
  const A = commit(planRepo, 'plan A');
  const art = path.join(d, 'trio.json');
  fs.writeFileSync(art, JSON.stringify({ plan_sha256: crypto.createHash('sha256').update(planA).digest('hex') }));
  const fleet = path.join(d, 'fleet');
  fs.writeFileSync(fleet, '#!/bin/sh\necho "$@" >> "$FLEET_LOG"\ncase "$1 $2" in\n  "task show") if [ "$3" = "01M8THE1CXV4798T0C2AKNJ1GY" ]; then exit 0; fi; printf "%s\\n" "no task \'$3\' in this courier\'s table or at the hub" "finished tasks older than 3 days are archived: add --archive to search them" >&2; exit 1;;\n  "task open") echo 01M8ZZZZZZZZZZZZZZZZZZZZZZ; exit 0;;\nesac\nexit 0\n', { mode: 0o755 });
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: path.join(home, 's'), AUTOPILOT_STOP_AUDIT: path.join(d, 'audit.jsonl'), AUTOPILOT_PATROL_NOTICES: path.join(d, 'patrol.jsonl'), AUTOPILOT_PATROL_ROLLUP_STATE: path.join(d, 'rollup.json'), FLEET_BIN: fleet, FLEET_LOG: path.join(d, 'fleet.log'), AUTOPILOT_CONFIG_FILE: path.join(d, 'no-such-autopilot-config.json') };
  return { d, root, planRepo, env, base, A, art, planA };
}

// receipt for the current tip of root vs base, built from git itself
function receiptFor(ctx, tip, planRaw, extra = {}) {
  const files = lib.changedFiles(ctx.root, ctx.base, tip).filter((f) => lib.DEFAULT_CONFIG.managed.some((p) => f.path.startsWith(p)) && !/(^|\/)tests?\/|\.test\./.test(f.path));
  const r = { plan: planRaw, plan_base_sha: ctx.A, trio_artifact: ctx.art, impl_review: { reviewer: 'astra', verdict: 'implements', mechanism_id: 'M6' }, files: files.map((f) => ({ path: f.path, mode: f.mode, before: f.before, after: f.after })), ...extra };
  const file = path.join(ctx.d, 'receipt.json');
  fs.writeFileSync(file, JSON.stringify(r));
  return file;
}

function gate(ctx, { tip, receipt, planRepo = ctx.planRepo, env = ctx.env, extra = [], push = false }) {
  const args = [CLI, '--mech-gate', '--repo-root', ctx.root, '--base', ctx.base, '--tip', tip, ...extra];
  if (push) args.push('--push');
  if (planRepo) args.push('--plan-repo-root', planRepo);
  if (receipt) args.push('--receipt', receipt);
  const r = spawnSync('node', args, { encoding: 'utf8', env });
  let out = null; try { out = JSON.parse(r.stdout.trim().split('\n').pop()); } catch { /* keep null */ }
  return { code: r.status, out, stderr: r.stderr };
}
const planRef = (ctx, id = 'M6') => `pm:plan.md@${ctx.A}#${id}`;
const withMsg = (ctx, msg) => { const f = path.join(ctx.d, 'msg.txt'); fs.writeFileSync(f, msg); return ['--message-file', f]; };

test('warn-pass: new hooks file without Plan', () => {
  const c = mk(); put(c.root, 'hooks/new-gate.js', 'x\n'); const tip = commit(c.root, 'add gate');
  const r = gate(c, { tip });
  assert.strictEqual(r.code, 0); assert.strictEqual(r.out.result, 'pass'); assert.strictEqual(r.out.reason, 'no_plan_warn'); assert.match(r.stderr, /no_plan/); assert.deepStrictEqual(r.out.files, ['hooks/new-gate.js']);
  const audit = fs.readFileSync(c.env.AUTOPILOT_STOP_AUDIT, 'utf8');
  assert.match(audit, /"gate":"m6-merge-gate"/); assert.match(audit, /hooks\/new-gate\.js/);
});

test('no_plan_warn positive: missing Plan trailer passes with one stderr warning naming the flagged file', () => {
  const c = mk(); put(c.root, 'hooks/new-gate.js', 'x\n'); const tip = commit(c.root, 'add gate');
  const r = gate(c, { tip });
  assert.strictEqual(r.code, 0); assert.strictEqual(r.out.result, 'pass'); assert.strictEqual(r.out.reason, 'no_plan_warn');
  assert.match(r.stderr, /no_plan/); assert.match(r.stderr, /hooks\/new-gate\.js/);
});

test('M6-2: a missing --message-file (git has no MERGE_MSG at pre-merge-commit time) is an empty message, so the gate warns and passes, never fail-open', () => {
  const c = mk(); put(c.root, 'hooks/new-gate.js', 'x\n'); const tip = commit(c.root, 'add gate');
  const r = gate(c, { tip, extra: ['--message-file', path.join(c.d, 'no-such-MERGE_MSG')] });
  assert.strictEqual(r.code, 0); assert.strictEqual(r.out.result, 'pass'); assert.strictEqual(r.out.reason, 'no_plan_warn');
  const ok = gate(c, { tip, extra: withMsg(c, 'merge\n\nPlan: ' + planRef(c) + '\n') });
  assert.notStrictEqual(ok.out.reason, 'gate_error');
});

test('warn-pass: new blocking branch / new auto action in an existing file without Plan', () => {
  const c = mk(); put(c.root, 'hooks/old.js', 'process.exit(0);\nif (bad) process.exit(2);\n'); const tip = commit(c.root, 'b');
  assert.strictEqual(gate(c, { tip }).out.reason, 'no_plan_warn');
  const c2 = mk(); put(c2.root, 'scripts/old.js', 'console.log(1);\nrun("fleet task open x");\n'); const tip2 = commit(c2.root, 'c');
  const r = gate(c2, { tip: tip2 }); assert.strictEqual(r.out.reason, 'no_plan_warn'); assert.ok(r.out.kinds.c);
});

test('pass: unchanged-count edit, comment-only exit mention, and non-managed tests/ change', () => {
  const c = mk(); put(c.root, 'scripts/old.js', 'console.log(2);\n// process.exit(1) is documented here\n'); put(c.root, 'tests/t.js', 'y\n'); put(c.root, 'docs/a.md', 'd\n'); put(c.root, 'scripts/foo.test.js', 'process.exit(1);\n');
  const tip = commit(c.root, 'plain');
  const r = gate(c, { tip }); assert.strictEqual(r.code, 0); assert.strictEqual(r.out.reason, 'no_new_mechanism');
});

test('warn-pass: deleting one line of the managed-path config (d), judged by the pre-merge config', () => {
  const c = mk(); put(c.root, 'scripts/lib/managed-paths.json', CFG.replace('"hooks/", ', '')); const tip = commit(c.root, 'drop hooks');
  const r = gate(c, { tip }); assert.strictEqual(r.code, 0); assert.strictEqual(r.out.reason, 'no_plan_warn'); assert.deepStrictEqual(r.out.kinds.d, ['scripts/lib/managed-paths.json']);
  // a later file under hooks/ is still judged by the base config, which still manages hooks/ (kind a, no_plan_warn)
  put(c.root, 'hooks/sneak.js', 'x\n'); const tip2 = commit(c.root, 'sneak');
  assert.strictEqual(gate(c, { tip: tip2 }).code, 0); assert.strictEqual(gate(c, { tip: tip2 }).out.reason, 'no_plan_warn');
});

test('pass: Plan + lineage + per-file receipt', () => {
  const c = mk(); put(c.root, 'hooks/new-gate.js', 'process.exit(2);\n'); put(c.root, 'tests/new.test.js', 't\n'); const tip = commit(c.root, 'add');
  const ref = planRef(c); const receipt = receiptFor(c, tip, ref);
  const r = gate(c, { tip, receipt, extra: withMsg(c, `feat\n\nPlan: ${ref}\n`) });
  assert.strictEqual(r.code, 0, JSON.stringify(r)); assert.strictEqual(r.out.reason, 'plan_receipt_ok');
});

const ADJ_PM = '01M8Y7V847CK81GC5CR79ZXMW5';
const ADJ_FOLLOWS = '01M90P27MG6F5FSGVVGADXYGSM';
function adjudicatedReview(over = {}) {
  return {
    reviewer: 'astra', verdict: 'FIX', basis: 'pm_adjudicated', mechanism_id: 'M6',
    policy_version: 2, generation: lib.GENERATION_CAP, generation_cap: lib.GENERATION_CAP, pm_msg: ADJ_PM, follows_task: ADJ_FOLLOWS,
    ...over,
  };
}
function adjudicatedGate(over) {
  const c = mk(); put(c.root, 'hooks/new-gate.js', 'x\n'); const tip = commit(c.root, 'add'); const ref = planRef(c);
  return gate(c, { tip, receipt: receiptFor(c, tip, ref, { impl_review: adjudicatedReview(over) }), extra: withMsg(c, `Plan: ${ref}\n`) });
}

test('pass: pm_adjudicated at the generation cap counts as implements and keeps the review verdict', () => {
  const r = adjudicatedGate();
  assert.strictEqual(r.code, 0, JSON.stringify(r)); assert.strictEqual(r.out.reason, 'plan_receipt_ok');
});

test('pass: code review_kind stays at the code cap when a plan cap is higher', () => {
  const rr = require('./repair-recheck');
  // M1b: code cap 2, plan cap 4 — the code receipt is judged at the code cap, never the plan one.
  assert.strictEqual(rr.generationCapFor(2, 'code'), rr.GENERATION_CAP);
  assert.ok(rr.generationCapFor(2, 'plan') > rr.GENERATION_CAP);
  const r = adjudicatedGate({ review_kind: 'code', generation: rr.GENERATION_CAP, generation_cap: rr.GENERATION_CAP });
  assert.strictEqual(r.code, 0, JSON.stringify(r));
});

test('block: plan review_kind below the plan cap', () => {
  const rr = require('./repair-recheck');
  const planCap = rr.generationCapFor(2, 'plan');
  const r = adjudicatedGate({ review_kind: 'plan', generation: planCap - 1, generation_cap: planCap });
  assert.strictEqual(r.code, 1);
  assert.strictEqual(r.out.reason, 'pm_adjudication_generation_not_at_cap');
});

test('block: pm_adjudicated below the generation cap', () => {
  const r = adjudicatedGate({ generation: lib.GENERATION_CAP - 1 });
  assert.strictEqual(r.code, 1); assert.strictEqual(r.out.reason, 'pm_adjudication_generation_not_at_cap');
});

test('pass: version-1 (absent policy_version) pm_adjudicated at generation 2 keeps cap-2 semantics (D9)', () => {
  const r = adjudicatedGate({ policy_version: undefined, generation: 2, generation_cap: 2 });
  assert.strictEqual(r.code, 0, JSON.stringify(r)); assert.strictEqual(r.out.reason, 'plan_receipt_ok');
});

test('block: version 2 pm_adjudicated at generation 2 without a re-derived handoff (NC4)', () => {
  // M1b: the code cap is 2, so atCap holds by generation alone; the gate still requires a
  // re-derivable cap handoff. A hand-edited outcome (diverging, but the cap re-derives cap)
  // fails the re-derivation before the adjudication can stand.
  const r = adjudicatedGate({ generation: 2, convergence: codeDivergingBlock({ outcome: 'diverging', handoff_reason: null }) });
  assert.strictEqual(r.code, 1); assert.strictEqual(r.out.reason, 'pm_adjudication_convergence_mismatch');
});

test('pass: a code loop past the cap is adjudicated with its real generation (rounds before M1b)', () => {
  const rr = require('./repair-recheck');
  const cap = rr.generationCapFor(2, 'code');
  const r = adjudicatedGate({ generation: 5, generation_cap: cap });
  assert.strictEqual(r.code, 0, JSON.stringify(r)); assert.strictEqual(r.out.reason, 'plan_receipt_ok');
});

test('block: a first-generation pm_adjudicated receipt stays below the cap', () => {
  const rr = require('./repair-recheck');
  const r = adjudicatedGate({ generation: 1, generation_cap: rr.generationCapFor(2, 'code') });
  assert.strictEqual(r.code, 1); assert.strictEqual(r.out.reason, 'pm_adjudication_generation_not_at_cap');
});

function divergingBlock(over = {}) {
  const L = 'locus-a';
  return {
    policy_version: 2, generation: 3,
    prior_blockers: [{ id: 'b1', locus_key: L, kind: 'accepted', status: 'open' }],
    findings: [], changed_loci: [], prior_checks: [{ id: 'b1', status: 'not_fixed' }],
    digest_unchanged: false, new_rejected_ids: [], open_history: [1, 1, 1],
    open: { items: [{ id: 'b1', kind: 'accepted', reason: 'not_fixed' }], count: 1 },
    handoff_reason: null, outcome: 'diverging', ...over,
  };
}

// M1b: the code cap is 2, so a code-loop divergence block lives at generation 2, not 3 (the old
// g3 early-handoff escape only existed while the code cap was 5).
function codeDivergingBlock(over = {}) {
  return divergingBlock({ generation: 2, open_history: [1, 1], ...over });
}

test('conv-wire F2b: a pm_adjudicated receipt with a convergence block and policy_version deleted is judged as v2', () => {
  // read as v1 the cap is 2 and generation 3 is refused; as v2 the re-derived diverging block is an early handoff.
  // (The plan loop keeps cap 4 and generation_cap must equal it, so the plan g3 early handoff carries cap 4.)
  const r = adjudicatedGate({ review_kind: 'plan', policy_version: undefined, generation: 3, generation_cap: 4, convergence: divergingBlock() });
  assert.strictEqual(r.code, 0, JSON.stringify(r)); assert.strictEqual(r.out.reason, 'plan_receipt_ok');
});

test('pass: version 2 early handoff accepted when the re-derived outcome is diverging (D8, plan loop)', () => {
  const r = adjudicatedGate({ review_kind: 'plan', generation: 3, generation_cap: 4, convergence: divergingBlock() });
  assert.strictEqual(r.code, 0, JSON.stringify(r)); assert.strictEqual(r.out.reason, 'plan_receipt_ok');
});

test('block: version 2 code adjudication past the cap is still held to its re-derived convergence block', () => {
  // A g3 receipt is at-or-past the code cap now (PM ruling 01M9R13PXH), but a convergence block that
  // does not re-derive still blocks it.
  const r = adjudicatedGate({ generation: 3, convergence: divergingBlock() });
  assert.strictEqual(r.code, 1); assert.strictEqual(r.out.reason, 'pm_adjudication_convergence_mismatch');
});

test('block: version 2 self-declared caller_generation_cap at generation 2 is not an early handoff', () => {
  // M1b: generation 2 IS the code cap now, so atCap holds by generation; the claim still fails
  // because a caller_generation_cap handoff cannot be re-derived on a not_fixed prior check
  // (the derived handoff stays null, the recorded one does not).
  const r = adjudicatedGate({ generation: 2, convergence: codeDivergingBlock({ handoff_reason: 'caller_generation_cap', outcome: 'cap', handoff_threshold: { max_generations: 2 } }) });
  assert.strictEqual(r.code, 1); assert.strictEqual(r.out.reason, 'pm_adjudication_convergence_mismatch');
});

test('block: a caller_generation_cap claim without a reached recorded ceiling fails the re-derivation (#9)', () => {
  const r = adjudicatedGate({ generation: 2, convergence: divergingBlock({ generation: 2, open_history: [1, 1], handoff_reason: 'caller_generation_cap', outcome: 'cap' }) });
  assert.strictEqual(r.code, 1); assert.strictEqual(r.out.reason, 'pm_adjudication_convergence_mismatch');
});

test('block: version 2 at the cap with a hand-edited convergence block is still re-derived', () => {
  // at the code cap (2, M1b) a hand-edited "converged" block is re-derived and refused.
  const r = adjudicatedGate({ generation: 2, convergence: codeDivergingBlock({ open: { items: [], count: 0 }, outcome: 'converged', handoff_reason: null }) });
  assert.strictEqual(r.code, 1); assert.strictEqual(r.out.reason, 'pm_adjudication_convergence_mismatch');
});

test('block: version 2 early handoff with a hand-edited outcome (NC6 at the gate)', () => {
  const r = adjudicatedGate({ generation: 3, review_kind: 'plan', convergence: divergingBlock({ open: { items: [], count: 0 }, outcome: 'converged' }) });
  assert.strictEqual(r.code, 1); assert.strictEqual(r.out.reason, 'pm_adjudication_convergence_mismatch');
});

test('block: pm_adjudicated without a ruling ULID', () => {
  const r = adjudicatedGate({ pm_msg: '' });
  assert.strictEqual(r.code, 1); assert.strictEqual(r.out.reason, 'pm_adjudication_no_ruling');
});

test('block: pm_adjudicated without a follows ULID', () => {
  const r = adjudicatedGate({ follows_task: 'not-a-task' });
  assert.strictEqual(r.code, 1); assert.strictEqual(r.out.reason, 'pm_adjudication_no_follows');
});

test('block: a FIX verdict without basis pm_adjudicated is still not implements', () => {
  const c = mk(); put(c.root, 'hooks/new-gate.js', 'x\n'); const tip = commit(c.root, 'add'); const ref = planRef(c);
  const r = gate(c, { tip, receipt: receiptFor(c, tip, ref, { impl_review: { reviewer: 'astra', verdict: 'FIX', mechanism_id: 'M6' } }), extra: withMsg(c, `Plan: ${ref}\n`) });
  assert.strictEqual(r.code, 1); assert.strictEqual(r.out.reason, 'receipt_no_impl_review');
});

test('pass: B after A that only adds scope paths and has a single-family review; ledger commits in between are ignored', () => {
  const c = mk(); put(c.root, 'hooks/new-gate.js', 'x\n'); const tip = commit(c.root, 'add');
  put(c.planRepo, 'ledger.txt', 'l\n'); commit(c.planRepo, 'ledger');
  put(c.planRepo, 'plan.md', c.planA.replace('paths: [scripts/]}', 'paths: [scripts/, tools/]}'));
  const B = commit(c.planRepo, 'scope add');
  const ref = `pm:plan.md@${B}#M6`;
  const base = receiptFor(c, tip, ref);
  const noReview = gate(c, { tip, receipt: base, extra: withMsg(c, `Plan: ${ref}\n`) });
  assert.strictEqual(noReview.out.reason, 'lineage_no_single_review');
  const withReview = receiptFor(c, tip, ref, { single_review: { sha: B, reviewer: 'fable', verdict: 'SHIP' } });
  assert.strictEqual(gate(c, { tip, receipt: withReview, extra: withMsg(c, `Plan: ${ref}\n`) }).code, 0);
});

test('block: B adds a mechanism id, or edits the plan outside the scope block', () => {
  const c = mk(); put(c.root, 'hooks/new-gate.js', 'x\n'); const tip = commit(c.root, 'add');
  put(c.planRepo, 'plan.md', c.planA.replace('M7, repo', 'M7, repo') + scopeText([{ id: 'M99', repo: 'autopilot', paths: ['hooks/'] }]).replace('scope:', 'scope:'));
  // append an M99 row to the existing block instead of a second block
  put(c.planRepo, 'plan.md', c.planA.replace('\n```\n', '\n    - {id: M99, repo: autopilot, paths: [hooks/]}\n```\n'));
  const B = commit(c.planRepo, 'new id'); const ref = `pm:plan.md@${B}#M99`;
  const rc = receiptFor(c, tip, ref, { single_review: { sha: B, reviewer: 'fable', verdict: 'SHIP' }, impl_review: { reviewer: 'astra', verdict: 'implements', mechanism_id: 'M99' } });
  assert.strictEqual(gate(c, { tip, receipt: rc, extra: withMsg(c, `Plan: ${ref}\n`) }).out.reason, 'lineage_new_id');
  put(c.planRepo, 'plan.md', c.planA.replace('body text', 'body changed'));
  const B2 = commit(c.planRepo, 'edit body'); const ref2 = `pm:plan.md@${B2}#M6`;
  const rc2 = receiptFor(c, tip, ref2, { single_review: { sha: B2, reviewer: 'fable', verdict: 'SHIP' } });
  assert.strictEqual(gate(c, { tip, receipt: rc2, extra: withMsg(c, `Plan: ${ref2}\n`) }).out.reason, 'lineage_outside_scope');
});

test('block: lineage mismatch (trio artifact is for another plan text)', () => {
  const c = mk(); put(c.root, 'hooks/new-gate.js', 'x\n'); const tip = commit(c.root, 'add');
  fs.writeFileSync(c.art, JSON.stringify({ plan_sha256: 'deadbeef' }));
  const ref = planRef(c);
  assert.strictEqual(gate(c, { tip, receipt: receiptFor(c, tip, ref), extra: withMsg(c, `Plan: ${ref}\n`) }).out.reason, 'lineage_trio_mismatch');
});

test('block: plan-first, malformed Plan, unknown mechanism id, path not covered by scope', () => {
  const c = mk(); put(c.root, 'hooks/new-gate.js', 'x\n'); const tip = commit(c.root, 'add');
  assert.strictEqual(gate(c, { tip, extra: withMsg(c, 'Plan: plan-first\n') }).out.reason, 'plan_first');
  assert.strictEqual(gate(c, { tip, extra: withMsg(c, 'Plan: somewhere\n') }).out.reason, 'plan_malformed');
  const refX = planRef(c, 'M42');
  assert.strictEqual(gate(c, { tip, receipt: receiptFor(c, tip, refX), extra: withMsg(c, `Plan: ${refX}\n`) }).out.reason, 'plan_id_unknown');
  const c2 = mk(); put(c2.root, 'hooks/new-gate.js', 'x\n'); const tip2 = commit(c2.root, 'add'); // M7 only covers scripts/
  const ref7 = planRef(c2, 'M7');
  assert.strictEqual(gate(c2, { tip: tip2, receipt: receiptFor(c2, tip2, ref7, { impl_review: { reviewer: 'a', verdict: 'implements', mechanism_id: 'M7' } }), extra: withMsg(c2, `Plan: ${ref7}\n`) }).out.reason, 'scope_not_covered');
});

test('block: receipt of another change (file list / blob mismatch), and edit after the receipt', () => {
  const c = mk(); put(c.root, 'hooks/new-gate.js', 'x\n'); const tip = commit(c.root, 'add'); const ref = planRef(c);
  const rcOld = receiptFor(c, tip, ref);
  put(c.root, 'hooks/new-gate.js', 'x\nprocess.exit(3);\n'); const tip2 = commit(c.root, 'edit after receipt');
  assert.strictEqual(gate(c, { tip: tip2, receipt: rcOld, extra: withMsg(c, `Plan: ${ref}\n`) }).out.reason, 'receipt_blob_mismatch');
  put(c.root, 'scripts/extra.js', 'z\n'); const tip3 = commit(c.root, 'more');
  assert.strictEqual(gate(c, { tip: tip3, receipt: receiptFor(c, tip2, ref), extra: withMsg(c, `Plan: ${ref}\n`) }).out.reason, 'receipt_files_mismatch');
});

test('block: receipt mode mismatch and wrong Plan reference', () => {
  const c = mk(); put(c.root, 'hooks/new-gate.js', 'x\n'); const tip = commit(c.root, 'add'); const ref = planRef(c);
  const f = receiptFor(c, tip, ref); const j = JSON.parse(fs.readFileSync(f, 'utf8')); j.files[0].mode = '100755'; fs.writeFileSync(f, JSON.stringify(j));
  assert.strictEqual(gate(c, { tip, receipt: f, extra: withMsg(c, `Plan: ${ref}\n`) }).out.reason, 'receipt_mode_mismatch');
  const g = receiptFor(c, tip, planRef(c, 'M7'));
  assert.strictEqual(gate(c, { tip, receipt: g, extra: withMsg(c, `Plan: ${ref}\n`) }).out.reason, 'receipt_plan_mismatch');
});

test('pass: rebase keeps blobs, so the receipt still holds', () => {
  const c = mk(); put(c.root, 'hooks/new-gate.js', 'x\n'); const tip = commit(c.root, 'add'); const ref = planRef(c);
  const receipt = receiptFor(c, tip, ref);
  // base moves on (unrelated change), the change is replayed on top: same blobs after, before blobs of the touched files unchanged
  sh(c.root, ['checkout', '-q', '-b', 'feat', c.base]); put(c.root, 'docs/n.md', 'n\n'); const nb = commit(c.root, 'other');
  put(c.root, 'hooks/new-gate.js', 'x\n'); const tip2 = commit(c.root, 'replayed add');
  const ctx = { ...c, base: nb };
  const r = gate(ctx, { tip: tip2, receipt, extra: withMsg(c, `Plan: ${ref}\n`) });
  assert.strictEqual(r.code, 0, JSON.stringify(r));
});

test('Fix-of: existing task passes (urgent for a kind b/c/d change); nonexistent or malformed target blocks', () => {
  const c = mk(); put(c.root, 'hooks/new-gate.js', 'process.exit(2);\n'); const tip = commit(c.root, 'hotfix');
  const id = '01M8THE1CXV4798T0C2AKNJ1GY';
  const r = gate(c, { tip, extra: withMsg(c, `fix\n\nFix-of: ${id}\n`) });
  assert.strictEqual(r.code, 0, JSON.stringify(r)); assert.strictEqual(r.out.reason, 'fix_of');
  assert.strictEqual(r.out.urgent, true);
  assert.strictEqual(gate(c, { tip, extra: withMsg(c, 'fix\n\nFix-of: 01M8NOSUCHTASK00000000000A\n') }).out.reason, 'fix_of_unknown');
  assert.strictEqual(gate(c, { tip, extra: withMsg(c, 'fix\n\nFix-of: 1234567abc\n') }).out.reason, 'fix_of_unknown');
});

test('Fix-of: a legit Fix-of pass makes no task open call on the fleet at all', () => {
  const c = mk(); put(c.root, 'hooks/new-gate.js', 'process.exit(2);\n'); const tip = commit(c.root, 'hotfix');
  const r = gate(c, { tip, extra: withMsg(c, 'fix\n\nFix-of: 01M8THE1CXV4798T0C2AKNJ1GY\n') });
  assert.strictEqual(r.code, 0, JSON.stringify(r)); assert.strictEqual(r.out.reason, 'fix_of');
  assert.ok(!fs.existsSync(c.env.FLEET_LOG) || !/task open/.test(fs.readFileSync(c.env.FLEET_LOG, 'utf8')));
});

test('Fix-of: fleet SIGTERM is unknown, not a missing task and not a pass', () => {
  const c = mk();
  const fleet = path.join(c.d, 'fleet-term');
  fs.writeFileSync(fleet, '#!/bin/sh\nkill -TERM $$\n', { mode: 0o755 });
  put(c.root, 'hooks/new-gate.js', 'process.exit(2);\n');
  const tip = commit(c.root, 'hotfix');
  const r = gate({ ...c, env: { ...c.env, FLEET_BIN: fleet } }, { tip, extra: withMsg(c, 'fix\n\nFix-of: 01M8THE1CXV4798T0C2AKNJ1GY\n') });
  assert.strictEqual(r.out && r.out.result, 'block');
  assert.strictEqual(r.out.reason, 'fix_of_unknown');
  assert.match(r.out.detail, /狀態未知/);
  assert.doesNotMatch(r.out.detail, /does not exist/);
});

test('Fix-of: fleet exit 3 is unknown, not a missing task and not a pass', () => {
  const c = mk();
  const fleet = path.join(c.d, 'fleet3');
  fs.writeFileSync(fleet, '#!/bin/sh\necho truncated-show >&2\nexit 3\n', { mode: 0o755 });
  put(c.root, 'hooks/new-gate.js', 'process.exit(2);\n');
  const tip = commit(c.root, 'hotfix');
  const r = gate({ ...c, env: { ...c.env, FLEET_BIN: fleet } }, { tip, extra: withMsg(c, 'fix\n\nFix-of: 01M8THE1CXV4798T0C2AKNJ1GY\n') });
  assert.strictEqual(r.out && r.out.result, 'block');
  assert.strictEqual(r.out.reason, 'fix_of_unknown');
  assert.match(r.out.detail, /狀態未知/);
  assert.doesNotMatch(r.out.detail, /does not exist/);
});

test('Fix-of with a gate-config change (d) is urgent; a new-file-only fix is not', () => {
  const c = mk(); put(c.root, 'scripts/lib/managed-paths.json', CFG.replace('"hooks/", ', '')); const tip = commit(c.root, 'cfg');
  const r = gate(c, { tip, extra: withMsg(c, 'Fix-of: 01M8THE1CXV4798T0C2AKNJ1GY\n') }); assert.strictEqual(r.out.urgent, true);
  const c2 = mk(); put(c2.root, 'scripts/helper.js', 'module.exports = 1;\n'); const tip2 = commit(c2.root, 'helper');
  const r2 = gate(c2, { tip: tip2, extra: withMsg(c2, 'Fix-of: 01M8THE1CXV4798T0C2AKNJ1GY\n') }); assert.strictEqual(r2.out.urgent, false);
});

test('pass: a pure revert', () => {
  const c = mk(); put(c.root, 'hooks/back.js', 'x\n'); const tip = commit(c.root, 'Revert "removed thing"');
  // a mixed range (one revert, one plain commit) is not a revert
  put(c.root, 'hooks/other.js', 'y\n'); const tip2 = commit(c.root, 'plain add');
  assert.strictEqual(gate(c, { tip: tip2 }).code, 0); assert.strictEqual(gate(c, { tip: tip2 }).out.reason, 'no_plan_warn');
  const r = gate(c, { tip }); assert.strictEqual(r.code, 0); assert.strictEqual(r.out.reason, 'revert');
});

test('fail-open (C1): a broken repo makes the gate pass, write a patrol notice and say fail_open', () => {
  const c = mk();
  const r = spawnSync('node', [CLI, '--mech-gate', '--repo-root', c.root, '--base', 'no-such-rev', '--tip', 'HEAD'], { encoding: 'utf8', env: c.env });
  assert.strictEqual(r.status, 0);
  assert.strictEqual(JSON.parse(r.stdout.trim()).result, 'fail_open');
  assert.match(fs.readFileSync(c.env.AUTOPILOT_PATROL_NOTICES, 'utf8'), /"gate":"m6-merge-gate".*gate_error/);
});

test('fail-open: a --base that does not resolve in this repo is reported as base_ref_missing, with the ref named in the detail', () => {
  const c = mk();
  const r = spawnSync('node', [CLI, '--mech-gate', '--repo-root', c.root, '--base', 'origin/develop', '--tip', 'HEAD'], { encoding: 'utf8', env: c.env });
  assert.strictEqual(r.status, 0);
  const out = JSON.parse(r.stdout.trim());
  assert.strictEqual(out.result, 'fail_open');
  assert.strictEqual(out.reason, 'base_ref_missing');
  assert.match(out.detail, /origin\/develop/);
  assert.match(fs.readFileSync(c.env.AUTOPILOT_PATROL_NOTICES, 'utf8'), /base ref origin\/develop not found in this repo/);
});

test('base_ref_missing reverse: the empty tree (pre-push base of a root commit) still runs the gate, not fail_open', () => {
  const c = mk(); put(c.root, 'hooks/new-gate.js', 'process.exit(2);\n'); commit(c.root, 'add');
  const empty = spawnSync('git', ['-C', c.root, 'hash-object', '-t', 'tree', '/dev/null'], { encoding: 'utf8' }).stdout.trim();
  const r = spawnSync('node', [CLI, '--mech-gate', '--repo-root', c.root, '--base', empty, '--tip', 'HEAD'], { encoding: 'utf8', env: c.env });
  const out = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.strictEqual(out.gate, 'm6-merge-gate');
  assert.notStrictEqual(out.reason, 'base_ref_missing');
  assert.notStrictEqual(out.result, 'fail_open');
});

test('trunk resolution: repo with only origin/main (no origin/develop) is checked and warns on new mechanism without Plan', () => {
  const c = mk();
  const base = sh(c.root, ['rev-parse', 'HEAD']).trim();
  sh(c.root, ['update-ref', 'refs/remotes/origin/main', base]);
  put(c.root, 'hooks/new-gate.js', 'process.exit(2);\n');
  commit(c.root, 'add hook');
  const r = spawnSync('node', [CLI, '--mech-gate', '--repo-root', c.root, '--tip', 'HEAD'], { encoding: 'utf8', env: c.env });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  const out = JSON.parse(r.stdout.trim());
  assert.strictEqual(out.result, 'pass');
  assert.strictEqual(out.reason, 'no_plan_warn');
});

test('trunk resolution: repo with no trunk refs falls back to fail_open and records notice + audit', () => {
  const c = mk();
  put(c.root, 'hooks/new-gate.js', 'process.exit(2);\n');
  commit(c.root, 'add hook');
  const r = spawnSync('node', [CLI, '--mech-gate', '--repo-root', c.root, '--tip', 'HEAD'], { encoding: 'utf8', env: c.env });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  const out = JSON.parse(r.stdout.trim());
  assert.strictEqual(out.result, 'fail_open');
  assert.strictEqual(out.reason, 'base_ref_missing');
  assert.match(fs.readFileSync(c.env.AUTOPILOT_PATROL_NOTICES, 'utf8'), /trunk base ref not found/);
  const audit = fs.readFileSync(c.env.AUTOPILOT_STOP_AUDIT, 'utf8');
  assert.match(audit, /"gate":"m6-merge-gate"/);
  assert.match(audit, /"reason":"base_ref_missing"/);
});

test('trunk resolution: legacy --base origin/develop caller falls back to origin/main on a main-only repo and still reads --message-file', () => {
  const c = mk();
  const base = sh(c.root, ['rev-parse', 'HEAD']).trim();
  sh(c.root, ['update-ref', 'refs/remotes/origin/main', base]);
  put(c.root, 'hooks/new-gate.js', 'process.exit(2);\n');
  const tip = commit(c.root, 'add hook');
  const blocked = spawnSync('node', [CLI, '--mech-gate', '--repo-root', c.root, '--base', 'origin/develop', '--tip', tip], { encoding: 'utf8', env: c.env });
  assert.strictEqual(blocked.status, 0, blocked.stdout + blocked.stderr);
  const bOut = JSON.parse(blocked.stdout.trim());
  assert.strictEqual(bOut.result, 'pass');
  assert.strictEqual(bOut.reason, 'no_plan_warn');

  // With valid Plan + receipt via --message-file, message-file is still read after fallback and gate passes
  const ref = planRef(c);
  const receipt = receiptFor(c, tip, ref);
  const ok = spawnSync('node', [CLI, '--mech-gate', '--repo-root', c.root, '--base', 'origin/develop', '--tip', tip, '--plan-repo-root', c.planRepo, '--receipt', receipt, ...withMsg(c, `feat\n\nPlan: ${ref}\n`)], { encoding: 'utf8', env: c.env });
  assert.strictEqual(ok.status, 0, ok.stdout + ok.stderr);
  assert.strictEqual(JSON.parse(ok.stdout.trim()).reason, 'plan_receipt_ok');

  // Explicit non-trunk bogus --base must NOT silently fall back to origin/main
  const bogus = spawnSync('node', [CLI, '--mech-gate', '--repo-root', c.root, '--base', 'no-such-rev', '--tip', tip], { encoding: 'utf8', env: c.env });
  assert.strictEqual(bogus.status, 0, bogus.stdout + bogus.stderr);
  const bogusOut = JSON.parse(bogus.stdout.trim());
  assert.strictEqual(bogusOut.result, 'fail_open');
  assert.strictEqual(bogusOut.reason, 'base_ref_missing');
});

test('trunk resolution: 4-step precedence (autopilot.trunk > origin/HEAD > origin/develop > origin/main) and broken repo stays gate_error', () => {
  const c = mk();
  const base = sh(c.root, ['rev-parse', 'HEAD']).trim();
  sh(c.root, ['update-ref', 'refs/remotes/origin/main', base]);
  sh(c.root, ['update-ref', 'refs/remotes/origin/develop', base]);
  sh(c.root, ['update-ref', 'refs/remotes/origin/sym-trunk', base]);
  sh(c.root, ['update-ref', 'refs/remotes/origin/cfg-trunk', base]);
  sh(c.root, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/sym-trunk']);
  sh(c.root, ['config', 'autopilot.trunk', 'refs/remotes/origin/cfg-trunk']);

  // 1. autopilot.trunk wins over all
  assert.strictEqual(lib.resolveTrunkRef(c.root), 'refs/remotes/origin/cfg-trunk');
  // Unresolvable autopilot.trunk falls through to 2. origin/HEAD
  sh(c.root, ['config', 'autopilot.trunk', 'refs/remotes/origin/does-not-exist']);
  assert.strictEqual(lib.resolveTrunkRef(c.root), 'refs/remotes/origin/sym-trunk');
  // 2. origin/HEAD wins over origin/develop and origin/main
  sh(c.root, ['config', '--unset', 'autopilot.trunk']);
  assert.strictEqual(lib.resolveTrunkRef(c.root), 'refs/remotes/origin/sym-trunk');
  // 3. origin/develop wins over origin/main when origin/HEAD absent
  sh(c.root, ['symbolic-ref', '-d', 'refs/remotes/origin/HEAD']);
  assert.strictEqual(lib.resolveTrunkRef(c.root), 'refs/remotes/origin/develop');
  // 4. origin/main used when origin/develop absent
  sh(c.root, ['update-ref', '-d', 'refs/remotes/origin/develop']);
  assert.strictEqual(lib.resolveTrunkRef(c.root), 'refs/remotes/origin/main');
  // All 4 absent -> null
  sh(c.root, ['update-ref', '-d', 'refs/remotes/origin/main']);
  assert.strictEqual(lib.resolveTrunkRef(c.root), null);

  // Broken / non-git repo with omitted --base must classify as gate_error, not base_ref_missing
  const nonGit = mkTmp('m6-nongit-');
  const broken = spawnSync('node', [CLI, '--mech-gate', '--repo-root', nonGit, '--tip', 'HEAD'], { encoding: 'utf8', env: c.env });
  assert.strictEqual(broken.status, 0, broken.stdout + broken.stderr);
  const brokenOut = JSON.parse(broken.stdout.trim());
  assert.strictEqual(brokenOut.result, 'fail_open');
  assert.strictEqual(brokenOut.reason, 'gate_error');
});

test('BL-0562 reverse: trailer prefix autopilot: ignores a configured plan repo named pm-fleet', () => {
  const c = mk(); put(c.root, 'hooks/new-gate.js', 'process.exit(2);\n'); const tip = commit(c.root, 'add');
  const pmFleet = path.join(c.d, 'pm-fleet');
  fs.mkdirSync(pmFleet); sh(pmFleet, ['init', '-q', '-b', 'main']);
  put(pmFleet, 'plan.md', c.planA); const A = commit(pmFleet, 'plan A');
  const ref = `autopilot:plan.md@${A}#M6`;
  const receipt = receiptFor(c, tip, ref);
  const rec = JSON.parse(fs.readFileSync(receipt, 'utf8')); rec.plan_base_sha = A; fs.writeFileSync(receipt, JSON.stringify(rec));
  const r = gate(c, { tip, receipt, planRepo: pmFleet, extra: withMsg(c, `feat\n\nPlan: ${ref}\n`) });
  assert.strictEqual(r.code, 1, JSON.stringify(r));
  assert.strictEqual(r.out.result, 'block');
  assert.strictEqual(r.out.reason, 'plan_repo_unreadable');
});

test('PM ruling M6-1: a registered repo blocks when the plan repo is unreadable; a missing Plan warns and passes', () => {
  const c = mk(); put(c.root, 'hooks/new-gate.js', 'process.exit(2);\n'); const tip = commit(c.root, 'add');
  const ref = planRef(c); const receipt = receiptFor(c, tip, ref);
  const missing = path.join(c.d, 'no-such-plan-repo');
  const r = gate(c, { tip, receipt, planRepo: missing, extra: withMsg(c, `feat\n\nPlan: ${ref}\n`) });
  assert.strictEqual(r.code, 1, JSON.stringify(r)); assert.strictEqual(r.out.result, 'block'); assert.strictEqual(r.out.reason, 'plan_repo_unreadable');
  assert.match(r.out.detail, /pm/); assert.match(r.out.detail, /no-such-plan-repo/);
  const r2 = gate(c, { tip, receipt, planRepo: missing, extra: withMsg(c, 'feat: no plan line\n') });
  assert.strictEqual(r2.code, 0, JSON.stringify(r2)); assert.strictEqual(r2.out.reason, 'no_plan_warn');
});

test('autopilot: prefix with the plan inside the gated repo resolves from the root', () => {
  const c = mk();
  put(c.root, 'plan.md', c.planA); const A = commit(c.root, 'plan in root');
  put(c.root, 'hooks/new-gate.js', 'process.exit(2);\n'); const tip = commit(c.root, 'add');
  const ref = `autopilot:plan.md@${A}#M6`;
  const receipt = receiptFor(c, tip, ref);
  const rec = JSON.parse(fs.readFileSync(receipt, 'utf8')); rec.plan_base_sha = A; fs.writeFileSync(receipt, JSON.stringify(rec));
  const pmFleet = path.join(c.d, 'pm-fleet'); fs.mkdirSync(pmFleet);
  const r = gate(c, { tip, receipt, planRepo: pmFleet, extra: withMsg(c, `feat\n\nPlan: ${ref}\n`) });
  assert.strictEqual(r.code, 0, JSON.stringify(r)); assert.strictEqual(r.out.reason, 'plan_receipt_ok');
});

const PLAN_REPO_HINT = 'Set AUTOPILOT_PLAN_REPO to a local clone of the plan repo: export AUTOPILOT_PLAN_REPO="<path-to-plan-repo-clone>", or set {"m6":{"plan_repo":"<path-to-plan-repo-clone>"}} in ~/.autopilot/config.json';

test('plan_repo_unreadable detail keeps the cause and names AUTOPILOT_PLAN_REPO and m6.plan_repo', () => {
  const c = mk(); put(c.root, 'hooks/new-gate.js', 'x\n'); const tip = commit(c.root, 'add');
  const ref = 'pm:plan.md@deadbeef1#M6'; const receipt = receiptFor(c, tip, ref);
  const r = gate(c, { tip, receipt, planRepo: null, env: envUnsetPlan(c), extra: withMsg(c, `feat\n\nPlan: ${ref}\n`) });
  assert.strictEqual(r.code, 1, JSON.stringify(r));
  assert.strictEqual(r.out.result, 'block');
  assert.strictEqual(r.out.reason, 'plan_repo_unreadable');
  assert.match(r.out.detail, /plan repo prefix pm does not match configured path/);
  assert.ok(r.out.detail.endsWith(PLAN_REPO_HINT), r.out.detail);
});

test('m6.plan_repo is used when AUTOPILOT_PLAN_REPO is unset', () => {
  const c = mk(); put(c.root, 'hooks/new-gate.js', 'process.exit(2);\n'); const tip = commit(c.root, 'add');
  const ref = planRef(c); const receipt = receiptFor(c, tip, ref);
  const env = envUnsetPlan(c);
  const file = path.join(c.d, 'seat-config.json');
  fs.writeFileSync(file, JSON.stringify({ m6: { plan_repo: c.planRepo } }));
  env.AUTOPILOT_CONFIG_FILE = file;
  const r = gate(c, { tip, receipt, planRepo: null, env, extra: withMsg(c, `feat\n\nPlan: ${ref}\n`) });
  assert.strictEqual(r.code, 0, JSON.stringify(r));
  assert.strictEqual(r.out.reason, 'plan_receipt_ok');
});

test('AUTOPILOT_PLAN_REPO beats m6.plan_repo', () => {
  const c = mk(); put(c.root, 'hooks/new-gate.js', 'process.exit(2);\n'); const tip = commit(c.root, 'add');
  const ref = planRef(c); const receipt = receiptFor(c, tip, ref);
  const wrong = path.join(c.d, 'not-the-plan');
  fs.mkdirSync(wrong);
  const env = envUnsetPlan(c);
  const file = path.join(c.d, 'seat-config.json');
  fs.writeFileSync(file, JSON.stringify({ m6: { plan_repo: wrong } }));
  env.AUTOPILOT_CONFIG_FILE = file;
  env.AUTOPILOT_PLAN_REPO = c.planRepo;
  const r = gate(c, { tip, receipt, planRepo: null, env, extra: withMsg(c, `feat\n\nPlan: ${ref}\n`) });
  assert.strictEqual(r.code, 0, JSON.stringify(r));
  assert.strictEqual(r.out.reason, 'plan_receipt_ok');
});

test('invalid config JSON is not configured and still blocks, never gate_error', () => {
  const c = mk(); put(c.root, 'hooks/new-gate.js', 'x\n'); const tip = commit(c.root, 'add');
  const ref = planRef(c); const receipt = receiptFor(c, tip, ref);
  const env = envUnsetPlan(c);
  const file = path.join(c.d, 'seat-config.json');
  fs.writeFileSync(file, '{');
  env.AUTOPILOT_CONFIG_FILE = file;
  const r = gate(c, { tip, receipt, planRepo: null, env, extra: withMsg(c, `feat\n\nPlan: ${ref}\n`) });
  assert.strictEqual(r.code, 1, JSON.stringify(r));
  assert.strictEqual(r.out.result, 'block');
  assert.strictEqual(r.out.reason, 'plan_repo_unreadable');
  assert.notStrictEqual(r.out.reason, 'gate_error');
});

test('unconfigured pm: prefix blocks in merge mode for a registered repo', () => {
  const c = mk(); put(c.root, 'hooks/new-gate.js', 'x\n'); const tip = commit(c.root, 'add');
  const ref = 'pm:plan.md@deadbeef1#M6'; const receipt = receiptFor(c, tip, ref);
  const r = gate(c, { tip, receipt, planRepo: null, env: envUnsetPlan(c), extra: withMsg(c, `feat\n\nPlan: ${ref}\n`) });
  assert.strictEqual(r.code, 1, JSON.stringify(r));
  assert.strictEqual(r.out.result, 'block');
  assert.strictEqual(r.out.reason, 'plan_repo_unreadable');
  assert.match(r.out.detail, /prefix pm/);
});

// Env for the push-mode holes: the host may have AUTOPILOT_PLAN_REPO set. Drop it.
function envUnsetPlan(ctx) {
  const env = { ...ctx.env };
  delete env.AUTOPILOT_PLAN_REPO;
  return env;
}
function writeRawReceipt(ctx, text) {
  const file = path.join(ctx.d, 'receipt.json');
  fs.writeFileSync(file, text);
  return file;
}
function lastAudit(ctx) {
  const lines = fs.readFileSync(ctx.env.AUTOPILOT_STOP_AUDIT, 'utf8').trim().split('\n');
  return JSON.parse(lines[lines.length - 1]);
}

test('push mode, registered repo, AUTOPILOT_PLAN_REPO unset: a made-up Plan plus {} is blocked', () => {
  const c = mk(); put(c.root, 'hooks/new-gate.js', 'x\n'); const tip = commit(c.root, 'add');
  const receipt = writeRawReceipt(c, '{}');
  const r = gate(c, { tip, receipt, planRepo: null, env: envUnsetPlan(c), push: true, extra: withMsg(c, 'feat\n\nPlan: pm:plan.md@deadbeef1#M6\n') });
  assert.strictEqual(r.code, 1, JSON.stringify(r));
  assert.strictEqual(r.out.result, 'block');
  assert.strictEqual(r.out.reason, 'receipt_invalid');
});

test('reverse of M6-1: registered repo, variable unset, --push blocks plan_repo_unreadable', () => {
  const c = mk(); put(c.root, 'hooks/new-gate.js', 'x\n'); const tip = commit(c.root, 'add');
  const ref = planRef(c); const receipt = receiptFor(c, tip, ref);
  const r = gate(c, { tip, receipt, planRepo: null, env: envUnsetPlan(c), push: true, extra: withMsg(c, `feat\n\nPlan: ${ref}\n`) });
  assert.strictEqual(r.code, 1, JSON.stringify(r));
  assert.strictEqual(r.out.result, 'block');
  assert.strictEqual(r.out.reason, 'plan_repo_unreadable');
});

test('receipt null is a block (receipt_invalid), never gate_error', () => {
  const c = mk(); put(c.root, 'hooks/new-gate.js', 'x\n'); const tip = commit(c.root, 'add');
  const ref = planRef(c); const receipt = writeRawReceipt(c, 'null');
  const r = gate(c, { tip, receipt, extra: withMsg(c, `feat\n\nPlan: ${ref}\n`) });
  assert.strictEqual(r.code, 1, JSON.stringify(r));
  assert.strictEqual(r.out.result, 'block');
  assert.strictEqual(r.out.reason, 'receipt_invalid');
});

test('unregistered repo, unreadable plan repo: fail-open in both modes and the audit row has repo and sha', () => {
  for (const push of [false, true]) {
    const c = mk({ repo: 'side-project' }); put(c.root, 'hooks/new-gate.js', 'x\n'); const tip = commit(c.root, 'add');
    const ref = planRef(c); const receipt = receiptFor(c, tip, ref);
    const r = gate(c, { tip, receipt, planRepo: null, env: envUnsetPlan(c), push, extra: withMsg(c, `feat\n\nPlan: ${ref}\n`) });
    assert.strictEqual(r.code, 0, JSON.stringify(r));
    assert.strictEqual(r.out.result, 'fail_open');
    assert.strictEqual(r.out.reason, 'plan_repo_unreadable');
    const row = lastAudit(c);
    assert.strictEqual(row.repo, 'side-project');
    assert.strictEqual(row.sha, tip);
  }
});

const SRC_ROOT = path.resolve(__dirname, '..', '..');
const GATE_COPY = [
  '.githooks/pre-push',
  'scripts/check-phase-review-receipt.js',
  'scripts/lib/review-chain-derive.js',
  'scripts/lib/exclude-allowlist.js',
  'scripts/lib/repo-layout.js',
  'scripts/lib/review-packets.js',
  'scripts/lib/review-family-gate.js',
  'scripts/lib/stage-write.js',
  'scripts/lib/new-mechanism-gate.js',
  'scripts/lib/pm-readback.js',
  'scripts/lib/live-state-dir.js',
  'scripts/lib/repair-recheck.js',
  'scripts/lib/loop-convergence.js',
  'scripts/lib/finding-class.js', // required by loop-convergence.js
  'scripts/lib/plan-convergence.js',
  'scripts/lib/fold-upstream.js', // required by check-phase-review-receipt.js once develop's fold-upstream lands
  'scripts/lib/config-path.js',
  'scripts/lib/managed-paths.json',
  'hooks/stop-aggregator-lib.js',
  'hooks/_shared/gate-registry.js',
  'hooks/_shared/guard-progress.js',
  'hooks/_shared/hook-log.js',
  'hooks/_shared/retired-hooks.js',
];
function copyGateTree(root) {
  for (const f of GATE_COPY) {
    if (!fs.existsSync(path.join(SRC_ROOT, f))) continue;
    const dest = path.join(root, f);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(SRC_ROOT, f), dest);
  }
  fs.chmodSync(path.join(root, '.githooks/pre-push'), 0o755);
}
function gitRaw(cwd, args, env) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_GLOBAL: '/dev/null' } });
}

// Real fast-forward: pre-merge-commit does not run. pre-push must not refuse a new mechanism.
function ffPush(change, after, hooksPath = '.githooks') {
  const d = mkTmp('m6-push-');
  const root = path.join(d, 'repo'); const bare = path.join(d, 'bare.git'); const home = path.join(d, 'home');
  fs.mkdirSync(root); fs.mkdirSync(bare); fs.mkdirSync(home);
  const env = { HOME: home, XDG_STATE_HOME: path.join(home, 's'), AUTOPILOT_CONFIG_FILE: path.join(d, 'no-such-autopilot-config.json') };
  delete env.AUTOPILOT_PLAN_REPO;
  sh(root, ['init', '-q', '-b', 'develop']);
  put(root, 'scripts/lib/managed-paths.json', CFG);
  put(root, 'hooks/old.js', 'process.exit(0);\n');
  put(root, 'scripts/validate.sh', '#!/bin/bash\nexit 0\n');
  commit(root, 'base');
  sh(bare, ['init', '-q', '--bare']);
  sh(root, ['remote', 'add', 'origin', bare]);
  const seed = gitRaw(root, ['push', '-q', 'origin', 'develop'], env);
  assert.strictEqual(seed.status, 0, seed.stderr);
  sh(root, ['checkout', '-q', '-b', 'feature']);
  change(root);
  sh(root, ['checkout', '-q', 'develop']);
  const merged = gitRaw(root, ['merge', '--ff-only', 'feature'], env);
  assert.strictEqual(merged.status, 0, merged.stderr);
  if (after) after(root, env);
  copyGateTree(root);
  // hooksPath is local to this temp repo (never this worktree).
  sh(root, ['config', 'core.hooksPath', hooksPath]);
  return gitRaw(root, ['push', 'origin', 'develop'], env);
}

test('fast-forward onto develop with a fake Plan is not blocked by M6 at push', () => {
  const pushed = ffPush((root) => {
    put(root, 'hooks/x.js', 'x\n');
    commit(root, 'add x\n\nPlan: pm:plan.md@deadbeef1#M6\n');
  });
  assert.strictEqual(pushed.status, 0, `${pushed.stderr}\n${pushed.stdout}`);
  assert.doesNotMatch(`${pushed.stderr}\n${pushed.stdout}`, /m6-merge-gate/);
});

test('negative control: a push with no new mechanism still succeeds', () => {
  const pushed = ffPush((root) => {
    put(root, 'docs/note.md', 'note\n');
    commit(root, 'docs only');
  });
  assert.strictEqual(pushed.status, 0, `${pushed.stderr}\n${pushed.stdout}`);
});

test('a sync merge of the remote branch is not re-judged at push', () => {
  const pushed = ffPush((root) => {
    put(root, 'docs/local.md', 'l\n'); commit(root, 'local docs');
  }, (root, env) => {
    // the remote moves on with a managed file, then local develop merges it in
    const local = sh(root, ['rev-parse', 'HEAD']);
    sh(root, ['checkout', '-q', '-b', 'other', 'origin/develop']);
    put(root, 'hooks/theirs.js', 'x\n'); commit(root, 'theirs');
    assert.strictEqual(gitRaw(root, ['push', '-q', '--no-verify', 'origin', 'other:develop'], env).status, 0);
    sh(root, ['checkout', '-q', 'develop']);
    assert.strictEqual(sh(root, ['rev-parse', 'HEAD']), local);
    sh(root, ['merge', '-q', '--no-ff', '-m', 'Merge origin/develop', 'origin/develop']);
  });
  assert.strictEqual(pushed.status, 0, `${pushed.stderr}\n${pushed.stdout}`);
});

test('a sync merge that adds a mechanism in the merge itself is not blocked by M6 at push', () => {
  const pushed = ffPush((root) => {
    put(root, 'docs/local.md', 'l\n'); commit(root, 'local docs');
  }, (root, env) => {
    sh(root, ['checkout', '-q', '-b', 'other', 'origin/develop']);
    put(root, 'docs/theirs.md', 't\n'); commit(root, 'theirs');
    assert.strictEqual(gitRaw(root, ['push', '-q', '--no-verify', 'origin', 'other:develop'], env).status, 0);
    sh(root, ['checkout', '-q', 'develop']);
    sh(root, ['merge', '-q', '--no-ff', '--no-commit', 'origin/develop']);
    put(root, 'hooks/smuggled.js', 'x\n'); commit(root, 'Merge origin/develop');
  });
  assert.strictEqual(pushed.status, 0, `${pushed.stderr}\n${pushed.stdout}`);
  assert.doesNotMatch(`${pushed.stderr}\n${pushed.stdout}`, /m6-merge-gate/);
});

test('creating main from a commit already on another remote branch is not blocked by M6 at push', () => {
  let state;
  ffPush((root) => { put(root, 'docs/n.md', 'n\n'); commit(root, 'docs'); }, (root, env) => { state = { root, env }; });
  const { root, env } = state;
  put(root, 'hooks/side.js', 'x\n');
  sh(root, ['add', 'hooks/side.js']); sh(root, ['commit', '-q', '-m', 'side']);
  assert.strictEqual(gitRaw(root, ['push', '-q', '--no-verify', 'origin', 'HEAD:side'], env).status, 0);
  const pushed = gitRaw(root, ['push', 'origin', 'HEAD:main'], env);
  assert.strictEqual(pushed.status, 0, `${pushed.stderr}\n${pushed.stdout}`);
  assert.doesNotMatch(`${pushed.stderr}\n${pushed.stdout}`, /m6-merge-gate/);
});

test('a root commit with a new hook is not blocked by M6 at push', () => {
  let state;
  ffPush((root) => { put(root, 'docs/n.md', 'n\n'); commit(root, 'docs'); }, (root, env) => { state = { root, env }; });
  const { root, env } = state;
  const rootPush = (file) => {
    const blob = sh(root, ['hash-object', '-w', '--stdin'], 'x\n');
    const [dir, name] = file.split('/');
    const sub = sh(root, ['mktree'], `100644 blob ${blob}\t${name}\n`);
    const vblob = sh(root, ['hash-object', '-w', '--stdin'], '#!/bin/bash\nexit 0\n');
    const vsub = sh(root, ['mktree'], `100755 blob ${vblob}\tvalidate.sh\n`);
    const tree = sh(root, ['mktree'], `040000 tree ${sub}\t${dir}\n040000 tree ${vsub}\tscripts\n`);
    const c = sh(root, ['commit-tree', tree, '-m', 'root']);
    const bare = mkTmp('m6-root-');
    sh(bare, ['init', '-q', '--bare']);
    return gitRaw(root, ['push', bare, `${c}:refs/heads/main`], env);
  };
  const ok = rootPush('docs/a.md');
  assert.strictEqual(ok.status, 0, ok.stderr);
  const hook = rootPush('hooks/a.js');
  assert.strictEqual(hook.status, 0, `${hook.stderr}\n${hook.stdout}`);
  assert.doesNotMatch(`${hook.stderr}\n${hook.stdout}`, /m6-merge-gate/);
});

test('pushing a develop merge with a managed-path new mechanism and no Plan trailer is not blocked by M6', () => {
  const pushed = ffPush((root) => {
    put(root, 'docs/local.md', 'l\n'); commit(root, 'local docs');
  }, (root, env) => {
    sh(root, ['checkout', '-q', '-b', 'mech']);
    put(root, 'hooks/new-gate.js', 'process.exit(2);\n');
    commit(root, 'add managed mechanism, no Plan trailer');
    sh(root, ['checkout', '-q', 'develop']);
    const merged = gitRaw(root, ['merge', '--no-ff', '--no-verify', '-m', 'Merge mech', 'mech'], env);
    assert.strictEqual(merged.status, 0, merged.stderr);
  });
  assert.strictEqual(pushed.status, 0, `${pushed.stderr}\n${pushed.stdout}`);
  assert.doesNotMatch(`${pushed.stderr}\n${pushed.stdout}`, /m6-merge-gate/);
});

// ---- negative controls: break a detector and the matching positive test must turn red ----
function withBrokenConfig(mutate, scenario) {
  const saved = JSON.stringify(lib.DEFAULT_CONFIG);
  const c = scenario.setup();
  const cfgPath = path.join(c.root, 'scripts/lib/managed-paths.json');
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); mutate(cfg);
  fs.writeFileSync(cfgPath, JSON.stringify(cfg)); sh(c.root, ['add', '-A']); sh(c.root, ['commit', '-q', '-m', 'broken cfg']);
  c.base = sh(c.root, ['rev-parse', 'HEAD']);
  const tip = scenario.change(c);
  assert.strictEqual(saved, JSON.stringify(lib.DEFAULT_CONFIG));
  return gate(c, { tip });
}
test('negative control 1: detector (a) emptied -> a new hooks file is no longer caught', () => {
  const r = withBrokenConfig((cfg) => { cfg.managed = []; }, { setup: mk, change: (c) => { put(c.root, 'hooks/new-gate.js', 'x\n'); return commit(c.root, 'add'); } });
  assert.strictEqual(r.code, 0); assert.strictEqual(r.out.reason, 'no_new_mechanism'); // the control: the real config blocks (see test 1)
});
test('negative control 2: detector (b) emptied -> a new exit branch is no longer caught', () => {
  const r = withBrokenConfig((cfg) => { cfg.block_branch_patterns = []; }, { setup: mk, change: (c) => { put(c.root, 'hooks/old.js', 'process.exit(0);\nif (bad) process.exit(2);\n'); return commit(c.root, 'b'); } });
  assert.strictEqual(r.out.reason, 'no_new_mechanism');
});
test('negative control 3: detector (c) emptied -> a new auto action is no longer caught', () => {
  const r = withBrokenConfig((cfg) => { cfg.auto_action_patterns = []; }, { setup: mk, change: (c) => { put(c.root, 'scripts/old.js', 'console.log(1);\nrun("fleet task open x");\n'); return commit(c.root, 'c'); } });
  assert.strictEqual(r.out.reason, 'no_new_mechanism');
});
test('negative control 4: config_file pointed elsewhere -> (d) is no longer caught by the config', () => {
  const r = withBrokenConfig((cfg) => { cfg.config_file = 'scripts/lib/other.json'; cfg.managed = ['scripts/lib/other-dir/']; }, { setup: mk, change: (c) => { put(c.root, 'scripts/lib/managed-paths.json', '{"gate":"x"}'); return commit(c.root, 'edit cfg'); } });
  assert.strictEqual(r.out.reason, 'no_new_mechanism');
});
test('negative control 5: pass-through gate (receipt check removed) would accept a stale receipt; the real gate rejects it', () => {
  const c = mk(); put(c.root, 'hooks/new-gate.js', 'x\n'); const tip = commit(c.root, 'add'); const ref = planRef(c);
  const rc = receiptFor(c, tip, ref); const j = JSON.parse(fs.readFileSync(rc, 'utf8')); j.files[0].after = 'f'.repeat(40); fs.writeFileSync(rc, JSON.stringify(j));
  const r = gate(c, { tip, receipt: rc, extra: withMsg(c, `Plan: ${ref}\n`) });
  assert.strictEqual(r.code, 1); assert.strictEqual(r.out.reason, 'receipt_blob_mismatch');
});

test('Fix-of with PM-Cap-Ruling (26-char fleet message id) passes and records the ruling; a bogus target still blocks', () => {
  const c = mk(); put(c.root, 'hooks/new-gate.js', 'process.exit(2);\n'); const tip = commit(c.root, 'hotfix');
  const ruling = '01M8WDFTBA1WBNH40XZSE5XEMA';
  const r = gate(c, { tip, extra: withMsg(c, `fix\n\nFix-of: 01M8THE1CXV4798T0C2AKNJ1GY\nPM-Cap-Ruling: ${ruling}\n`) });
  assert.strictEqual(r.code, 0, JSON.stringify(r)); assert.strictEqual(r.out.reason, 'fix_of');
  assert.strictEqual(r.out.pm_cap_ruling, ruling);
  assert.ok(!fs.existsSync(c.env.FLEET_LOG) || !/task (open|evidence|priority)/.test(fs.readFileSync(c.env.FLEET_LOG, 'utf8')));
  assert.ok(fs.readFileSync(c.env.AUTOPILOT_STOP_AUDIT, 'utf8').includes(`"pm_cap_ruling":"${ruling}"`));
  // the ruling does not excuse a bogus Fix-of target
  assert.strictEqual(gate(c, { tip, extra: withMsg(c, `fix\n\nFix-of: 01M8NOSUCHTASK00000000000A\nPM-Cap-Ruling: ${ruling}\n`) }).out.reason, 'fix_of_unknown');
});

test('git() ignores a hook-style GIT_DIR and finds a commit in an external plan repo', () => {
  const c = mk(); put(c.planRepo, 'p.md', 'x\n'); const sha = commit(c.planRepo, 'plan');
  const saved = {}; const keys = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE'];
  for (const k of keys) saved[k] = process.env[k];
  process.env.GIT_DIR = path.join(c.root, '.git'); process.env.GIT_WORK_TREE = c.root; process.env.GIT_INDEX_FILE = path.join(c.root, '.git', 'index');
  try {
    const r = lib.git(c.planRepo, ['rev-parse', '--verify', `${sha}^{commit}`]);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(r.stdout.trim(), sha);
  } finally {
    for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
});

test('git() does not expose the pushing repo objects (GIT_OBJECT_DIRECTORY / GIT_ALTERNATE_OBJECT_DIRECTORIES) to an external plan repo', () => {
  const c = mk(); put(c.root, 'only-here.txt', 'x\n'); const sha = commit(c.root, 'pusher-only');
  const objs = path.join(c.root, '.git', 'objects');
  for (const k of ['GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) {
    const saved = process.env[k]; process.env[k] = objs;
    try {
      const r = lib.git(c.planRepo, ['rev-parse', '--verify', `${sha}^{commit}`]);
      assert.notStrictEqual(r.status, 0, `${k}: pusher-only commit must not resolve in the plan repo`);
    } finally { if (saved === undefined) delete process.env[k]; else process.env[k] = saved; }
  }
});

// ---- relocation exemption (PM 01MA60HG5T: three false no_plan blocks) ----
const LIB_BODY = ['function a() {', '  return readKey(x);', '}', 'function b() {', '  return writeKey(y);', '}'];
const OLD_SRC = ['const k = 1;', ...LIB_BODY, 'run();'].join('\n') + '\n';

test('relocation: extract-to-lib is log-only (pass, rc 0)', () => {
  const c = mk(); put(c.root, 'scripts/ticket.js', OLD_SRC); commit(c.root, 'seed');
  const base = sh(c.root, ['rev-parse', 'HEAD']);
  put(c.root, 'scripts/ticket.js', "const k = 1;\nconst lib = require('./lib/claim-key');\nrun();\n");
  put(c.root, 'scripts/lib/claim-key.js', LIB_BODY.join('\n') + '\nmodule.exports = { a, b };\n');
  const tip = commit(c.root, 'extract lib');
  const r = gate(c, { tip, extra: ['--base', base] });
  assert.strictEqual(r.code, 0, r.stderr); assert.strictEqual(r.out.reason, 'm6_log_only_relocation');
  assert.match(r.stderr, /m6 log-only/);
});

test('relocation: moving a file (low-similarity rename) is log-only', () => {
  const c = mk(); put(c.root, 'scripts/wrap.js', LIB_BODY.join('\n') + '\n' + Array.from({ length: 14 }, (_, i) => `// other ${i}\nconst o${i} = ${i};`).join('\n') + '\n'); commit(c.root, 'seed');
  const base = sh(c.root, ['rev-parse', 'HEAD']);
  fs.unlinkSync(path.join(c.root, 'scripts/wrap.js'));
  put(c.root, 'scripts/lib/wrap.js', LIB_BODY.join('\n') + '\nmodule.exports = {};\n');
  const tip = commit(c.root, 'move');
  const r = gate(c, { tip, extra: ['--base', base] });
  assert.strictEqual(r.code, 0, r.stderr); assert.strictEqual(r.out.reason, 'm6_log_only_relocation');
});

test('relocation negative control: extract plus a new deny/exit branch is not log-only (no_plan_warn)', () => {
  const c = mk(); put(c.root, 'scripts/ticket.js', OLD_SRC); commit(c.root, 'seed');
  const base = sh(c.root, ['rev-parse', 'HEAD']);
  put(c.root, 'scripts/ticket.js', "const k = 1;\nrun();\n");
  put(c.root, 'scripts/lib/claim-key.js', LIB_BODY.join('\n') + "\nif (bad) process.exit(2);\nmodule.exports = { a, b };\n");
  const tip = commit(c.root, 'extract lib with deny');
  const r = gate(c, { tip, extra: ['--base', base] });
  assert.strictEqual(r.code, 0); assert.strictEqual(r.out.result, 'pass'); assert.strictEqual(r.out.reason, 'no_plan_warn'); assert.match(r.stderr, /no_plan/);
});

test('relocation negative control: a genuinely new file (no deleted source) is not log-only (no_plan_warn)', () => {
  const c = mk(); put(c.root, 'scripts/lib/fresh.js', LIB_BODY.join('\n') + '\n'); const tip = commit(c.root, 'fresh');
  assert.strictEqual(gate(c, { tip }).out.reason, 'no_plan_warn');
});

test('classifyRelocation: pure function verdicts', () => {
  const kinds = { a: ['n.js'], b: [], c: [], d: [] };
  const mv = classifyRelocation({ newFiles: ['n.js'], kinds, added: { 'n.js': ['a', 'b', 'c'] }, removed: ['a', 'b', 'c'] });
  assert.deepStrictEqual(mv, { logOnly: true, reason: 'relocation_no_new_block_path' });
  assert.strictEqual(classifyRelocation({ newFiles: ['n.js'], kinds, added: { 'n.js': ['a', 'b', 'c'] }, removed: ['a'] }).reason, 'not_relocation');
  assert.strictEqual(classifyRelocation({ newFiles: ['n.js'], kinds, added: { 'n.js': ['a', 'b', 'deny(x)'] }, removed: ['a', 'b'] }).reason, 'new_block_path');
  assert.strictEqual(classifyRelocation({ newFiles: ['n.js'], kinds: { ...kinds, d: ['cfg'] }, added: { 'n.js': ['a'] }, removed: ['a'] }).reason, 'config_changed');
  // a moved line that already contained exit 1 is not a NEW block path
  assert.strictEqual(classifyRelocation({ newFiles: ['n.js'], kinds, added: { 'n.js': ['exit 1', 'a'] }, removed: ['exit 1', 'a'] }).logOnly, true);
});

test('relocation negative control: an added "++ x;" line before process.exit(2) is not log-only (no_plan_warn)', () => {
  const c = mk(); put(c.root, 'scripts/ticket.js', OLD_SRC); commit(c.root, 'seed');
  const base = sh(c.root, ['rev-parse', 'HEAD']);
  put(c.root, 'scripts/ticket.js', "const k = 1;\nrun();\n");
  put(c.root, 'scripts/lib/claim-key.js', LIB_BODY.join('\n') + "\n++ x;\nprocess.exit(2);\nmodule.exports = { a, b };\n");
  const tip = commit(c.root, 'extract lib with ++ line then exit');
  const r = gate(c, { tip, extra: ['--base', base] });
  assert.strictEqual(r.code, 0); assert.strictEqual(r.out.result, 'pass'); assert.strictEqual(r.out.reason, 'no_plan_warn'); assert.match(r.stderr, /no_plan/);
});

test('parseDiffLines: content lines that look like ++/-- headers stay content', () => {
  const d = ['diff --git a/n.js b/n.js', 'new file mode 100644', '--- /dev/null', '+++ b/n.js', '@@ -0,0 +3 @@',
    '+a', '+++ x;', '+++ b/other.js', '@@ -5 +6 @@', '--- y', '-- z'].join('\n');
  const { added, removed } = lib.parseDiffLines(d);
  assert.deepStrictEqual(Object.keys(added), ['n.js']);
  assert.deepStrictEqual(added['n.js'], ['a', '++ x;', '++ b/other.js']);
  assert.deepStrictEqual(removed, ['-- y', '- z']);
});

// ---- test-only exemption (PM 01MA63E4GQ: fifth false no_plan block, scripts/test-lane-config-example.sh) ----
test('test-only: a new scripts/test-*.sh not called by anything is log-only (pass)', () => {
  const c = mk(); put(c.root, 'scripts/test-lane-config-example.sh', '#!/usr/bin/env bash\nset -e\nexit 1\n'); const tip = commit(c.root, 'add example test');
  const r = gate(c, { tip });
  assert.strictEqual(r.code, 0, r.stderr); assert.strictEqual(r.out.reason, 'm6_log_only_test_only');
  assert.match(r.stderr, /source=test-only/);
});

test('test-only negative control: a new scripts/check-*.sh blocking script is kind a, not test-only (no_plan_warn, not log-only)', () => {
  const c = mk(); put(c.root, 'scripts/check-thing.sh', '#!/usr/bin/env bash\nexit 1\n'); const tip = commit(c.root, 'add check');
  const r = gate(c, { tip });
  assert.strictEqual(r.code, 0); assert.strictEqual(r.out.result, 'pass'); assert.strictEqual(r.out.reason, 'no_plan_warn'); assert.match(r.stderr, /no_plan/);
});

test('test-only negative control: a test file that a hook/gate script calls is not test-only (no_plan_warn)', () => {
  const c = mk(); put(c.root, 'scripts/test-called.sh', '#!/usr/bin/env bash\nexit 1\n');
  put(c.root, 'hooks/pre.sh', '#!/usr/bin/env bash\nbash scripts/test-called.sh\n'); const tip = commit(c.root, 'test wired into hook');
  const r = gate(c, { tip });
  assert.strictEqual(r.code, 0); assert.strictEqual(r.out.result, 'pass'); assert.strictEqual(r.out.reason, 'no_plan_warn'); assert.match(r.stderr, /no_plan/);
});

test('classifyTestOnly: pure function verdicts', () => {
  const k = (a) => ({ a, b: [], c: [], d: [] });
  assert.strictEqual(lib.classifyTestOnly({ kinds: k(['scripts/test-x.sh', 'scripts/y.test.js', 'hooks/tests/z.sh']) }).logOnly, true);
  assert.strictEqual(lib.classifyTestOnly({ kinds: k(['scripts/test-x.sh', 'scripts/check-y.sh']) }).reason, 'non_test_file');
  assert.strictEqual(lib.classifyTestOnly({ kinds: k(['scripts/test-x.sh']), referenced: () => true }).reason, 'test_referenced_by_gate');
  assert.strictEqual(lib.classifyTestOnly({ kinds: { ...k(['scripts/test-x.sh']), d: ['cfg'] } }).reason, 'config_changed');
});

// ---- M6 fix round (findings-m6fptest): extensionless require, per-file removals, null status, upstream merge delta ----
test('test-only negative control: extensionless require() of a *.test.js / hooks/tests module is referenced, not test_only_not_called', () => {
  // unit level: the default managed config already excludes *.test.js, so feed kinds directly (as a stricter config would)
  for (const [testFile, req] of [['scripts/foo.test.js', './foo.test'], ['hooks/tests/helper.js', './tests/helper'], ['hooks/tests/sub/index.js', './tests/sub']]) {
    const c = mk(); put(c.root, testFile, 'process.exit(1);\n');
    put(c.root, 'hooks/old.js', `process.exit(0);\nrequire(${JSON.stringify(req)});\n`); const tip = commit(c.root, 'wire');
    const r = lib.testOnlyVerdict({ root: c.root, tip, det: { kinds: { a: [testFile], b: [], c: [], d: [] } } });
    assert.deepStrictEqual(r, { logOnly: false, reason: 'test_referenced_by_gate' }, testFile);
  }
  const c = mk(); put(c.root, 'scripts/foo.test.js', 'x\n'); const tip = commit(c.root, 'alone');
  assert.strictEqual(lib.testOnlyVerdict({ root: c.root, tip, det: { kinds: { a: ['scripts/foo.test.js'], b: [], c: [], d: [] } } }).logOnly, true);
});

test('test-only: git grep failure (status null / error) is test_only_check_error, never log-only', () => {
  const kinds = { a: ['scripts/test-x.sh'], b: [], c: [], d: [] };
  const c = mk();
  const r = lib.testOnlyVerdict({ root: path.join(c.d, 'does-not-exist'), tip: 'HEAD', det: { kinds } });
  assert.deepStrictEqual(r, { logOnly: false, reason: 'test_only_check_error' });
});

test('relocation negative control: lines deleted from a test script / doc do not make a new blocking script a relocation (no_plan_warn)', () => {
  const c = mk();
  put(c.root, 'scripts/test-old.sh', '#!/bin/sh\nexit 1\nif bad; then exit 1; fi\necho a\necho b\n');
  put(c.root, 'docs/x.md', 'echo c\necho d\n'); commit(c.root, 'seed');
  const base = sh(c.root, ['rev-parse', 'HEAD']);
  put(c.root, 'scripts/test-old.sh', '#!/bin/sh\n'); put(c.root, 'docs/x.md', '');
  put(c.root, 'scripts/check-new.sh', '#!/bin/sh\nexit 1\nif bad; then exit 1; fi\necho a\necho b\n');
  const tip = commit(c.root, 'new blocker, deletions from test/doc');
  const r = gate(c, { tip, extra: ['--base', base] });
  assert.strictEqual(r.code, 0, r.stderr); assert.strictEqual(r.out.result, 'pass'); assert.strictEqual(r.out.reason, 'no_plan_warn'); assert.match(r.stderr, /no_plan/);
});

test('parseDiffLines: removedByFile attributes deleted lines to their source file', () => {
  const d = ['diff --git a/a.sh b/a.sh', '--- a/a.sh', '+++ b/a.sh', '@@ -1 +0,0 @@', '-x', 'diff --git a/b.md b/b.md', '--- a/b.md', '+++ b/b.md', '@@ -1 +0,0 @@', '-y'].join('\n');
  assert.deepStrictEqual(lib.parseDiffLines(d).removedByFile, { 'a.sh': ['x'], 'b.md': ['y'] });
});

function upstreamMerge(branchChange, upstreamChange, mergeStep, message = 'Merge origin/develop into branch') {
  const d = mkTmp('m6-um-');
  const root = path.join(d, 'repo'); const home = path.join(d, 'home'); fs.mkdirSync(root); fs.mkdirSync(home);
  const env = { HOME: home, XDG_STATE_HOME: path.join(home, 's'), AUTOPILOT_CONFIG_FILE: path.join(d, 'none.json') };
  sh(root, ['init', '-q', '-b', 'develop']);
  put(root, 'scripts/lib/managed-paths.json', CFG); put(root, 'hooks/old.js', 'process.exit(0);\n'); commit(root, 'base');
  sh(root, ['checkout', '-q', '-b', 'feature']); branchChange(root);
  sh(root, ['checkout', '-q', 'develop']); upstreamChange(root);
  sh(root, ['checkout', '-q', 'feature']);
  copyGateTree(root);
  // only the M6 step is under test: leak-guard / backlog gates are stubbed, the test-identity lib is absent (hook skips it)
  fs.mkdirSync(path.join(root, '.githooks'), { recursive: true });
  fs.copyFileSync(path.join(SRC_ROOT, '.githooks/pre-merge-commit'), path.join(root, '.githooks/pre-merge-commit'));
  for (const f of ['scripts/leak-guard.js', 'scripts/check-backlog-single-writer.js']) put(root, f, '');
  fs.chmodSync(path.join(root, '.githooks/pre-merge-commit'), 0o755);
  sh(root, ['config', 'core.hooksPath', '.githooks']);
  sh(root, ['config', 'autopilot.trunk', 'develop']); // no remote in the sandbox: pin the trunk the hook resolves
  const r = mergeStep(root, env, message);
  return r;
}
const mergeUp = (root, env, msg) => gitRaw(root, ['merge', '--no-ff', '-m', msg, 'develop'], env);
const gateRan = (r) => /new-mechanism gate \(M6\) blocked/.test(`${r.stderr}${r.stdout}`);

test('merge of upstream into a branch: files brought in by upstream are not judged as new mechanisms', () => {
  const r = upstreamMerge((root) => { put(root, 'docs/mine.md', 'm\n'); commit(root, 'mine'); },
    (root) => { put(root, 'hooks/upstream-new.js', 'process.exit(2);\n'); commit(root, 'upstream adds a hook'); }, mergeUp);
  assert.ok(!gateRan(r), `${r.stderr}${r.stdout}`);
});

test('merge of upstream negative control: the branch own new mechanism now warns and passes (no_plan_warn)', () => {
  const r = upstreamMerge((root) => { put(root, 'hooks/mine.js', 'process.exit(2);\n'); commit(root, 'mine'); },
    (root) => { put(root, 'docs/up.md', 'u\n'); commit(root, 'upstream docs'); }, mergeUp);
  assert.ok(!gateRan(r), `${r.stderr}${r.stdout}`); assert.strictEqual(r.status, 0, `${r.stderr}${r.stdout}`);
});

test('merge of upstream negative control: a mechanism smuggled into the merge itself now warns and passes (no_plan_warn)', () => {
  const r = upstreamMerge((root) => { put(root, 'docs/mine.md', 'm\n'); commit(root, 'mine'); },
    (root) => { put(root, 'docs/up.md', 'u\n'); commit(root, 'upstream docs'); },
    (root, env, msg) => {
      const e = env;
      gitRaw(root, ['merge', '--no-ff', '--no-commit', 'develop'], e);
      put(root, 'hooks/smuggled.js', 'process.exit(2);\n'); sh(root, ['add', '-A']);
      // git commit does not run pre-merge-commit while MERGE_HEAD exists in every flow; run the hook as git does for the pending merge.
      fs.writeFileSync(path.join(root, '.git', 'MERGE_MSG'), msg);
      return spawnSync(path.join(root, '.githooks/pre-merge-commit'), [], { cwd: root, encoding: 'utf8', env: { ...process.env, ...e } });
    });
  assert.ok(!gateRan(r), `${r.stderr}${r.stdout}`); assert.strictEqual(r.status, 0, `${r.stderr}${r.stdout}`);
});

test('M6 trunk-gated upstream path: feature branch with a new blocking script merged INTO develop now warns and passes (no_plan_warn)', () => {
  const r = upstreamMerge((root) => { put(root, 'hooks/mine.js', 'process.exit(2);\n'); commit(root, 'mine'); },
    (root) => { put(root, 'docs/up.md', 'u\n'); commit(root, 'upstream docs'); },
    (root, env, msg) => { sh(root, ['checkout', '-q', 'develop']); return gitRaw(root, ['merge', '--no-ff', '-m', msg, 'feature'], env); });
  assert.ok(!gateRan(r), `${r.stderr}${r.stdout}`); assert.strictEqual(r.status, 0, `${r.stderr}${r.stdout}`);
});

test('M6 trunk-gated upstream path: git merge develop inside a feature branch still passes upstream-brought files', () => {
  const r = upstreamMerge((root) => { put(root, 'docs/mine.md', 'm\n'); commit(root, 'mine'); },
    (root) => { put(root, 'hooks/upstream-new.js', 'process.exit(2);\n'); commit(root, 'upstream adds a hook'); }, mergeUp);
  assert.ok(!gateRan(r), `${r.stderr}${r.stdout}`);
});

test('M6 trunk-gated upstream path: feature merged into another feature (not trunk) takes the strict path, now warns and passes (no_plan_warn)', () => {
  const r = upstreamMerge((root) => { put(root, 'hooks/mine.js', 'process.exit(2);\n'); commit(root, 'mine'); },
    (root) => { put(root, 'docs/up.md', 'u\n'); commit(root, 'upstream docs'); },
    (root, env, msg) => {
      sh(root, ['checkout', '-q', '-b', 'feature2', 'develop']); put(root, 'docs/f2.md', 'x\n'); commit(root, 'f2');
      return gitRaw(root, ['merge', '--no-ff', '-m', msg, 'feature'], env);
    });
  assert.ok(!gateRan(r), `${r.stderr}${r.stdout}`); assert.strictEqual(r.status, 0, `${r.stderr}${r.stdout}`);
});

test('M6 trunk-gated upstream path: unresolvable trunk takes the strict path, now warns and passes (no_plan_warn)', () => {
  const r = upstreamMerge((root) => { put(root, 'docs/mine.md', 'm\n'); commit(root, 'mine'); },
    (root) => { put(root, 'hooks/upstream-new.js', 'process.exit(2);\n'); commit(root, 'upstream adds a hook'); },
    (root, env, msg) => { sh(root, ['config', '--unset', 'autopilot.trunk']); return mergeUp(root, env, msg); });
  assert.ok(!gateRan(r), `${r.stderr}${r.stdout}`); assert.strictEqual(r.status, 0, `${r.stderr}${r.stdout}`);
});

// ---- fx5: relocation cross-file bypass, unfiltered added, merge-tree exit status ----
test('classifyRelocation: blocking line on an existing (non-new) file rejects the relocation', () => {
  const kinds = { a: ['n.js'], b: ['old-hook.js'], c: [], d: [] };
  const r = classifyRelocation({ newFiles: ['n.js'], kinds, added: { 'n.js': ['a', 'b'], 'old-hook.js': ['process.exit(2);'] }, removed: ['a', 'b', 'process.exit(2);'] });
  assert.strictEqual(r.logOnly, false); assert.strictEqual(r.reason, 'existing_file_blocking');
  // added lines of a non-new file never consume deleted lines
  const r2 = classifyRelocation({ newFiles: ['n.js'], kinds: { a: ['n.js'], b: [], c: [], d: [] }, added: { 'aaa.txt': ['a', 'b'], 'n.js': ['a', 'b'] }, removed: ['a', 'b'] });
  assert.strictEqual(r2.logOnly, true);
});

test('relocation negative control: delete process.exit(2) from one script, add it to an existing hook, extract a lib -> not log-only (no_plan_warn)', () => {
  const c = mk(); put(c.root, 'scripts/ticket.js', OLD_SRC + 'if (bad) process.exit(2);\n'); put(c.root, 'hooks/old-hook.js', 'run();\n'); commit(c.root, 'seed');
  const base = sh(c.root, ['rev-parse', 'HEAD']);
  put(c.root, 'scripts/ticket.js', "const k = 1;\nrun();\n");
  put(c.root, 'hooks/old-hook.js', 'run();\nif (bad) process.exit(2);\n');
  put(c.root, 'scripts/lib/claim-key.js', LIB_BODY.join('\n') + '\nmodule.exports = { a, b };\n');
  const tip = commit(c.root, 'sneak');
  const r = gate(c, { tip, extra: ['--base', base] });
  assert.strictEqual(r.code, 0, r.stderr); assert.strictEqual(r.out.result, 'pass'); assert.strictEqual(r.out.reason, 'no_plan_warn'); assert.match(r.stderr, /no_plan/);
});

test('relocation: extract lib + docs mentioning block + a new test is still log-only', () => {
  const c = mk(); put(c.root, 'scripts/ticket.js', OLD_SRC); put(c.root, 'docs/scripts-inventory.md', 'x\n'); commit(c.root, 'seed');
  const base = sh(c.root, ['rev-parse', 'HEAD']);
  put(c.root, 'scripts/ticket.js', "const k = 1;\nrun();\n");
  put(c.root, 'scripts/lib/claim-key.js', LIB_BODY.join('\n') + '\nmodule.exports = { a, b };\n');
  put(c.root, 'docs/scripts-inventory.md', 'x\nclaim-key: does not block or deny anything\n');
  put(c.root, 'scripts/lib/claim-key.test.js', "assert(require('./claim-key'));\nprocess.exit(1);\n");
  const tip = commit(c.root, 'extract lib + docs + test');
  const r = gate(c, { tip, extra: ['--base', base] });
  assert.strictEqual(r.code, 0, r.stderr); assert.strictEqual(r.out.reason, 'm6_log_only_relocation');
});

test('M6 merge-tree rc!=0 (conflict, hand-resolved) in a branch merging develop: no set -e abort, strict path, no new mechanism passes', () => {
  const r = upstreamMerge((root) => { put(root, 'docs/c.md', 'branch\n'); commit(root, 'mine'); },
    (root) => { put(root, 'docs/c.md', 'upstream\n'); commit(root, 'upstream'); },
    (root, env, msg) => {
      commit(root, 'gate tree fixture'); // strict path judges the whole tree: keep the fixture files out of the merge delta
      const m = gitRaw(root, ['merge', '--no-ff', '--no-commit', 'develop'], env);
      assert.notStrictEqual(m.status, 0, 'merge must conflict');
      put(root, 'docs/c.md', 'resolved\n'); sh(root, ['add', '-A']);
      fs.writeFileSync(path.join(root, '.git', 'MERGE_MSG'), msg);
      return spawnSync(path.join(root, '.githooks/pre-merge-commit'), [], { cwd: root, encoding: 'utf8', env: { ...process.env, ...env } });
    });
  assert.strictEqual(r.status, 0, `${r.stderr}${r.stdout}`);
  assert.ok(!gateRan(r), `${r.stderr}${r.stdout}`);
});

test('M6 merge-tree rc!=0 negative control: conflict-resolved merge smuggling a new mechanism is blocked on the strict path', () => {
  const r = upstreamMerge((root) => { put(root, 'docs/c.md', 'branch\n'); commit(root, 'mine'); },
    (root) => { put(root, 'docs/c.md', 'upstream\n'); commit(root, 'upstream'); },
    (root, env, msg) => {
      gitRaw(root, ['merge', '--no-ff', '--no-commit', 'develop'], env);
      put(root, 'docs/c.md', 'resolved\n'); put(root, 'hooks/smuggled.js', 'process.exit(2);\n'); sh(root, ['add', '-A']);
      fs.writeFileSync(path.join(root, '.git', 'MERGE_MSG'), msg);
      return spawnSync(path.join(root, '.githooks/pre-merge-commit'), [], { cwd: root, encoding: 'utf8', env: { ...process.env, ...env } });
    });
  assert.ok(!gateRan(r), `${r.stderr}${r.stdout}`); assert.strictEqual(r.status, 0, `${r.stderr}${r.stdout}`);
});

// ---- Fix-of a task that already has a Plan receipt (fix_of_planned) ----
const PLANNED_ID = '01MA0PRANNEDTASK0000000001';
// Real receipt shape (m6-receipt.sh): no fleet_task; `plan` points at a plan file carrying a Fleet-Task trailer.
function fixOfCtx(planTask, { legacyFleetTask, planLine } = {}) {
  const c = mk();
  const led = path.join(c.d, 'ledger'); fs.mkdirSync(led);
  if (planTask || legacyFleetTask) {
    let ref = 'pm:plan.md@abc1234#M6';
    if (planTask) {
      put(c.planRepo, 'fix-plan.md', `# plan\n\nFleet-Task: ${planLine || planTask}\n`);
      ref = `pm:fix-plan.md@${commit(c.planRepo, 'fix plan')}#M6`;
    }
    const rec = { plan: ref, plan_base_sha: c.A, trio_artifact: 'trio-M6.json', files: [] };
    if (legacyFleetTask) rec.fleet_task = legacyFleetTask;
    fs.writeFileSync(path.join(led, 'mech-receipt-x.json'), JSON.stringify(rec));
  }
  put(c.root, 'scripts/check-new-block.sh', '#!/bin/sh\nexit 1\n'); const tip = commit(c.root, 'fix: new blocking script');
  return { c, tip, extra: (id) => [...withMsg(c, `fix\n\nFix-of: ${id}\n`), '--ledger', led, '--plan-repo-root', c.planRepo] };
}

test('fix_of_planned (1): kind b/a file + Fix-of to a task with a Plan receipt passes, no review ticket', () => {
  const { c, tip, extra } = fixOfCtx(PLANNED_ID);
  const r = gate(c, { tip, extra: extra(PLANNED_ID) });
  assert.strictEqual(r.code, 0, JSON.stringify(r)); assert.strictEqual(r.out.reason, 'fix_of_planned');
  assert.ok(!fs.existsSync(c.env.FLEET_LOG) || !/task open/.test(fs.readFileSync(c.env.FLEET_LOG, 'utf8')));
});

test('fix_of_planned (2): Fix-of to a task WITHOUT a receipt is not fix_of_planned (falls to the old Fix-of path: unknown task blocks)', () => {
  const { c, tip, extra } = fixOfCtx(PLANNED_ID);
  const r = gate(c, { tip, extra: extra('01M8NOSUCHTASK00000000000A') });
  assert.strictEqual(r.code, 1, JSON.stringify(r)); assert.notStrictEqual(r.out.reason, 'fix_of_planned'); assert.strictEqual(r.out.reason, 'fix_of_unknown');
});

test('fix_of_planned (2b): receipt whose plan file names a DIFFERENT task is not fix_of_planned', () => {
  const { c, tip, extra } = fixOfCtx('01MA0OTHERTASK00000000000B');
  const r = gate(c, { tip, extra: extra(PLANNED_ID) });
  assert.strictEqual(r.code, 1, JSON.stringify(r)); assert.notStrictEqual(r.out.reason, 'fix_of_planned');
});

test('fix_of_planned (2d): plan line "Fleet-Task: <id> · note" still passes (leading ULID only)', () => {
  const { c, tip, extra } = fixOfCtx(PLANNED_ID, { planLine: `${PLANNED_ID} · 01MA0PRANNEDTASK0000000002（PM note）` });
  const r = gate(c, { tip, extra: extra(PLANNED_ID) });
  assert.strictEqual(r.code, 0, JSON.stringify(r)); assert.strictEqual(r.out.reason, 'fix_of_planned');
});

test('fix_of_planned (2e): Fix-of id only in the suffix of the plan line is not fix_of_planned', () => {
  const { c, tip, extra } = fixOfCtx(PLANNED_ID, { planLine: `01MA0PRANNEDTASK0000000002 · ${PLANNED_ID}` });
  const r = gate(c, { tip, extra: extra(PLANNED_ID) });
  assert.strictEqual(r.code, 1, JSON.stringify(r)); assert.notStrictEqual(r.out.reason, 'fix_of_planned');
});

test('fix_of_planned (2c): optional receipt.fleet_task still matches', () => {
  const { c, tip, extra } = fixOfCtx(null, { legacyFleetTask: PLANNED_ID });
  const r = gate(c, { tip, extra: extra(PLANNED_ID) });
  assert.strictEqual(r.code, 0, JSON.stringify(r)); assert.strictEqual(r.out.reason, 'fix_of_planned');
});

test('fix_of_planned (3): no Fix-of on a new blocking script is not fix_of_planned (no_plan_warn)', () => {
  const { c, tip } = fixOfCtx(PLANNED_ID);
  const r = gate(c, { tip, extra: ['--ledger', path.join(c.d, 'ledger')] });
  assert.strictEqual(r.code, 0); assert.strictEqual(r.out.result, 'pass'); assert.strictEqual(r.out.reason, 'no_plan_warn'); assert.match(r.stderr, /no_plan/);
});

test('fix_of_planned (4): malformed Fix-of (not 26 chars) never matches a receipt', () => {
  const { c, tip, extra } = fixOfCtx('SHORT');
  const r = gate(c, { tip, extra: extra('SHORT') });
  assert.strictEqual(r.code, 1, JSON.stringify(r)); assert.notStrictEqual(r.out.reason, 'fix_of_planned');
});

// ---- Plan-Ref: cross-repo plan trailer (plan_ref_external) ----
function planRefCtx(trailerLine) {
  const c = mk();
  put(c.root, 'scripts/check-new-block.sh', '#!/bin/sh\nexit 1\n'); const tip = commit(c.root, 'feat: new blocking script');
  const extra = withMsg(c, `feat\n\n${trailerLine === null ? '' : trailerLine + '\n'}`);
  return { c, tip, extra: [...extra, '--ledger', path.join(c.d, 'ledger')] };
}

test('plan_ref_external (1): valid Plan-Ref passes a kind a/b change and echoes plan_ref', () => {
  const ref = 'fleet/docs/plans/2026-12-17-fleet-views-resume.md@cd43e4a7cb';
  const { c, tip, extra } = planRefCtx(`Plan-Ref: ${ref}`);
  const r = gate(c, { tip, extra });
  assert.strictEqual(r.code, 0, JSON.stringify(r)); assert.strictEqual(r.out.reason, 'plan_ref_external'); assert.strictEqual(r.out.plan_ref, ref);
});

for (const [name, line] of [
  ['bad sha shape', 'Plan-Ref: fleet/docs/p.md@xyz123'],
  ['short sha', 'Plan-Ref: fleet/docs/p.md@abc12'],
  ['missing path', 'Plan-Ref: fleet@cd43e4a7cb'],
  ['missing @', 'Plan-Ref: fleet/docs/p.md'],
  ['unknown repo', 'Plan-Ref: x/docs/plans/p.md@0123456'],
  ['path outside plan dirs', 'Plan-Ref: fleet/src/p.md@0123456'],
  ['dotdot path', 'Plan-Ref: fleet/docs/plans/../../src/p.md@0123456'],
]) {
  test(`plan_ref_external (2) negative: ${name} is not plan_ref_external (no_plan_warn)`, () => {
    const { c, tip, extra } = planRefCtx(line);
    const r = gate(c, { tip, extra });
    assert.strictEqual(r.code, 0, JSON.stringify(r)); assert.strictEqual(r.out.result, 'pass'); assert.strictEqual(r.out.reason, 'no_plan_warn');
  });
}

test('plan_ref_external (3): no trailer is no_plan_warn', () => {
  const { c, tip, extra } = planRefCtx(null);
  const r = gate(c, { tip, extra });
  assert.strictEqual(r.code, 0, JSON.stringify(r)); assert.strictEqual(r.out.result, 'pass'); assert.strictEqual(r.out.reason, 'no_plan_warn');
});

// ---- BL-0599 follow-up: a blank Plan: line is judged before the Plan-Ref / Fix-of early returns ----
const PLAN_REF_OK = 'fleet/docs/plans/2026-12-17-fleet-views-resume.md@cd43e4a7cb';
test('blank Plan: + valid Plan-Ref: blocked as plan_malformed, never plan_ref_external', () => {
  for (const line of [
    `Plan:\nPlan-Ref: ${PLAN_REF_OK}`,
    `Plan-Ref: ${PLAN_REF_OK}\nPlan:`,
    // a Plan: line that carries a value but is malformed was already blocked (it never reaches the early return)
    `Plan: not-a-ref\nPlan-Ref: ${PLAN_REF_OK}`,
  ]) {
    const { c, tip, extra } = planRefCtx(line);
    const r = gate(c, { tip, extra });
    assert.strictEqual(r.code, 1, `${JSON.stringify(line)} ${JSON.stringify(r)}`); assert.strictEqual(r.out.reason, 'plan_malformed');
  }
});

test('blank Plan: + valid Fix-of: blocked as plan_malformed, no review ticket opened', () => {
  // Fix-of to a task that already has a Plan receipt (the fix_of_planned early return)
  const { c, tip } = fixOfCtx(PLANNED_ID);
  const r = gate(c, { tip, extra: [...withMsg(c, `fix\n\nPlan:\nFix-of: ${PLANNED_ID}\n`), '--ledger', path.join(c.d, 'ledger'), '--plan-repo-root', c.planRepo] });
  assert.strictEqual(r.code, 1, JSON.stringify(r)); assert.strictEqual(r.out.reason, 'plan_malformed');
  assert.ok(!fs.existsSync(c.env.FLEET_LOG) || !/task open/.test(fs.readFileSync(c.env.FLEET_LOG, 'utf8')));
  // Fix-of to an ordinary existing task (the fix_of early return)
  const o = fixOfCtx(null);
  const r2 = gate(o.c, { tip: o.tip, extra: [...withMsg(o.c, 'fix\n\nPlan:\nFix-of: 01M8THE1CXV4798T0C2AKNJ1GY\n'), '--ledger', path.join(o.c.d, 'ledger')] });
  assert.strictEqual(r2.code, 1, JSON.stringify(r2)); assert.strictEqual(r2.out.reason, 'plan_malformed');
});

test('no Plan: line + valid Plan-Ref: still passes as plan_ref_external (unchanged)', () => {
  const { c, tip, extra } = planRefCtx(`Plan-Ref: ${PLAN_REF_OK}`);
  const r = gate(c, { tip, extra });
  assert.strictEqual(r.code, 0, JSON.stringify(r)); assert.strictEqual(r.out.reason, 'plan_ref_external'); assert.strictEqual(r.out.plan_ref, PLAN_REF_OK);
});

test('blank Plan: on a change that is not a new mechanism is untouched (no_new_mechanism)', () => {
  const c = mk(); put(c.root, 'docs/a.md', 'd\n'); const tip = commit(c.root, 'docs');
  const r = gate(c, { tip, extra: withMsg(c, `docs\n\nPlan:\nPlan-Ref: ${PLAN_REF_OK}\n`) });
  assert.strictEqual(r.code, 0, JSON.stringify(r)); assert.strictEqual(r.out.reason, 'no_new_mechanism');
});

// ---- BL-0599: one merge may hang several plan ids (M1/M2/M3 of one plan on one branch) ----
const TRIO = [
  { id: 'M1', repo: 'autopilot', paths: ['hooks/m1/'] },
  { id: 'M2', repo: 'autopilot', paths: ['scripts/m2/'] },
  { id: 'M3', repo: 'autopilot', paths: ['scripts/m3/'] },
];
const TRIO_FILES = ['hooks/m1/a.js', 'scripts/m2/b.js', 'scripts/m3/c.js'];
// One plan with M1/M2/M3, a change with one file per id, and one receipt per id in a ledger.
function trioCtx() {
  const c = mk({ planA: PLAN_PREFIX + scopeText(TRIO) });
  for (const f of TRIO_FILES) put(c.root, f, 'x\n');
  const tip = commit(c.root, 'trio');
  const ledger = path.join(c.d, 'ledger'); fs.mkdirSync(ledger);
  const files = lib.changedFiles(c.root, c.base, tip).map((f) => ({ path: f.path, mode: f.mode, before: f.before, after: f.after }));
  const refs = {};
  for (const { id } of TRIO) {
    refs[id] = `pm:plan.md@${c.A}#${id}`;
    fs.writeFileSync(path.join(ledger, `mech-receipt-${id}.json`), JSON.stringify({ plan: refs[id], plan_base_sha: c.A, trio_artifact: c.art, impl_review: { reviewer: 'astra', verdict: 'implements', mechanism_id: id }, files }));
  }
  const run = (msg, over = {}) => gate(c, { tip, extra: [...withMsg(c, msg), '--ledger', ledger], ...over });
  const lines = (...ids) => `feat\n\n${ids.map((id) => `Plan: ${refs[id]}`).join('\n')}\n`;
  return { c, tip, ledger, refs, run, lines };
}

test('multi-plan (1): three Plan: lines for M1/M2/M3 of one plan, one file each, pass', () => {
  const t = trioCtx();
  const r = t.run(t.lines('M1', 'M2', 'M3'));
  assert.strictEqual(r.code, 0, JSON.stringify(r)); assert.strictEqual(r.out.reason, 'plan_receipt_ok');
  assert.deepStrictEqual(r.out.plans, ['M1', 'M2', 'M3'].map((id) => t.refs[id]));
  assert.deepStrictEqual(r.out.files, TRIO_FILES);
});

test('multi-plan (2): comma-separated refs on one Plan: line pass', () => {
  const t = trioCtx();
  const r = t.run(`feat\n\nPlan: ${t.refs.M1}, ${t.refs.M2},${t.refs.M3}\n`);
  assert.strictEqual(r.code, 0, JSON.stringify(r)); assert.strictEqual(r.out.reason, 'plan_receipt_ok');
  assert.deepStrictEqual(r.out.plans, ['M1', 'M2', 'M3'].map((id) => t.refs[id]));
});

test('multi-plan (3) negative: one id left off, its file is blocked and named', () => {
  const t = trioCtx();
  const r = t.run(t.lines('M1', 'M2'));
  assert.strictEqual(r.code, 1, JSON.stringify(r)); assert.strictEqual(r.out.reason, 'scope_not_covered');
  assert.match(r.out.detail, /scripts\/m3\/c\.js/);
  assert.doesNotMatch(r.out.detail, /scripts\/m2\/b\.js|hooks\/m1\/a\.js/);
  // comma form, same reverse
  const r2 = t.run(`feat\n\nPlan: ${t.refs.M1}, ${t.refs.M3}\n`);
  assert.strictEqual(r2.code, 1, JSON.stringify(r2)); assert.strictEqual(r2.out.reason, 'scope_not_covered');
  assert.match(r2.out.detail, /scripts\/m2\/b\.js/);
});

test('multi-plan (4) negative: one id not approved (FIX verdict, no pm_adjudicated) is blocked and the id is named', () => {
  const t = trioCtx();
  const f = path.join(t.ledger, 'mech-receipt-M2.json');
  const j = JSON.parse(fs.readFileSync(f, 'utf8')); j.impl_review.verdict = 'FIX'; fs.writeFileSync(f, JSON.stringify(j));
  const r = t.run(t.lines('M1', 'M2', 'M3'));
  assert.strictEqual(r.code, 1, JSON.stringify(r)); assert.strictEqual(r.out.reason, 'receipt_no_impl_review');
  assert.match(r.out.detail, /M2/); assert.doesNotMatch(r.out.detail, /M1|M3/);
  // the same merge with only the two approved ids hangs nothing on M2: its file is then uncovered
  const r2 = t.run(t.lines('M1', 'M3'));
  assert.strictEqual(r2.out.reason, 'scope_not_covered'); assert.match(r2.out.detail, /scripts\/m2\/b\.js/);
});

test('multi-plan (5): a repeated ref counts once', () => {
  const t = trioCtx();
  const r = t.run(`feat\n\nPlan: ${t.refs.M1}, ${t.refs.M2}, ${t.refs.M3}\nPlan: ${t.refs.M2}\nPlan: ${t.refs.M1}\n`);
  assert.strictEqual(r.code, 0, JSON.stringify(r)); assert.strictEqual(r.out.reason, 'plan_receipt_ok');
  assert.deepStrictEqual(r.out.plans, ['M1', 'M2', 'M3'].map((id) => t.refs[id]));
});

test('multi-plan (6) negative: an empty or malformed id blocks, never ignored', () => {
  const t = trioCtx();
  const cases = [
    `feat\n\nPlan: ${t.refs.M1},\nPlan: ${t.refs.M2}\n`,
    `feat\n\nPlan: ${t.refs.M1}, ${t.refs.M2}, \n`,
    `feat\n\nPlan: ${t.refs.M1}\nPlan:\n`,
    `feat\n\nPlan: ${t.refs.M1}, M2\n`,
    `feat\n\nPlan: ${t.refs.M1}, pm:plan.md@${t.c.A}#\n`,
    `feat\n\nPlan: ${t.refs.M1}, plan-first\n`,
  ];
  // a single ref whose path contains a comma is still one id, exactly as before, not a list
  const c = mk();
  put(c.planRepo, 'pl,an.md', c.planA); const A2 = commit(c.planRepo, 'plan at comma path');
  const art2 = path.join(c.d, 'trio2.json');
  fs.writeFileSync(art2, JSON.stringify({ plan_sha256: crypto.createHash('sha256').update(c.planA).digest('hex') }));
  put(c.root, 'hooks/a.js', 'x\n'); const tip = commit(c.root, 'one');
  const ref = `pm:pl,an.md@${A2}#M6`;
  const one = gate(c, { tip, receipt: receiptFor(c, tip, ref, { plan_base_sha: A2, trio_artifact: art2 }), extra: withMsg(c, `feat\n\nPlan: ${ref}\n`) });
  assert.strictEqual(one.code, 0, JSON.stringify(one)); assert.strictEqual(one.out.reason, 'plan_receipt_ok');
  for (const msg of cases) {
    const r = t.run(msg);
    assert.strictEqual(r.code, 1, `${JSON.stringify(msg)} ${JSON.stringify(r)}`);
    assert.ok(['plan_malformed', 'plan_first'].includes(r.out.reason), `${JSON.stringify(msg)} ${JSON.stringify(r)}`);
  }
});

test('multi-plan (7) negative: an id outside the plan scope block, or without a receipt, is blocked and named', () => {
  const t = trioCtx();
  // M9 has a well-formed receipt but is not in the plan's scope block
  fs.copyFileSync(path.join(t.ledger, 'mech-receipt-M1.json'), path.join(t.ledger, 'mech-receipt-M9.json'));
  const unknown = t.run(`feat\n\nPlan: ${t.refs.M1}, ${t.refs.M2}, pm:plan.md@${t.c.A}#M9\n`);
  assert.strictEqual(unknown.code, 1, JSON.stringify(unknown)); assert.strictEqual(unknown.out.reason, 'plan_id_unknown');
  assert.match(unknown.out.detail, /M9/);
  fs.rmSync(path.join(t.ledger, 'mech-receipt-M3.json'));
  const missing = t.run(t.lines('M1', 'M2', 'M3'));
  assert.strictEqual(missing.code, 1, JSON.stringify(missing)); assert.strictEqual(missing.out.reason, 'receipt_missing');
  assert.match(missing.out.detail, /M3/);
});

test('multi-plan (8) negative: one explicit --receipt cannot serve several ids', () => {
  const t = trioCtx();
  const r = t.run(t.lines('M1', 'M2'), { receipt: path.join(t.ledger, 'mech-receipt-M1.json') });
  assert.strictEqual(r.code, 1, JSON.stringify(r)); assert.strictEqual(r.out.reason, 'receipt_ambiguous');
});

// ---- Plan: <task id> (PM ruling 01MAZJYBR1BK0DGWA8433NCS1A) ----
// The Plan trailer may be a 26-char task id when the task itself states a goal (目標/Goal line),
// a scope (範圍/Scope line) and an executable (cmd) done_when item. The gate re-reads the task with
// fleet task show --json; the receipt mech-receipt-<id>.json is still required. No plan repo.
const TASK_PLAN_ID = '01M8THE1CXV4798T0C2AKNJ1GY'; // 26-char ULID; the fake fleet serves its show --json
function taskShowJson(over = {}) {
  return {
    task_id: TASK_PLAN_ID, state: 'running', title: 'M6 接受單號為 Plan',
    body: '## 目標\n讓 M6 合併門接受 26 碼單號為 Plan\n\n## 範圍\n只改 scripts/lib/new-mechanism-gate.js\n',
    done_when: { total: 2, checked: 0 },
    done_when_items: [{ text: 'cmd node --test scripts/lib/new-mechanism-gate.test.js =~ fail 0' }, { text: '反向對照先紅後綠' }],
    comments: [],
    ...over,
  };
}
// A fleet that serves show --json for one task (FLEET_BIN swap, same as the Fix-of unknown tests).
function taskFleet(ctx, task, mode = 'ok') {
  const fleet = path.join(ctx.d, 'fleet-task');
  const json = path.join(ctx.d, 'task.json');
  fs.writeFileSync(json, task == null ? 'null' : JSON.stringify(task));
  const body = mode === 'ok' ? `cat "${json}"`
    : mode === 'exit3' ? 'printf "truncated-show" >&2; exit 3'
    : mode === 'term' ? 'kill -TERM $$'
    : `printf "no task '$3' in this courier's table or at the hub" >&2; exit 1`;
  fs.writeFileSync(fleet, `#!/bin/sh\necho "$@" >> "$FLEET_LOG"\ncase "$1 $2" in\n  "task show") ${body};;\nesac\nexit 0\n`, { mode: 0o755 });
  return { ...ctx, env: { ...ctx.env, FLEET_BIN: fleet } };
}
// One repo with a new hook, a ledger, and a task receipt on demand (mech-receipt-<task id>.json).
function taskCtx(task = taskShowJson(), { mode = 'ok' } = {}) {
  const c = taskFleet(mk(), task, mode);
  put(c.root, 'hooks/new-gate.js', 'x\n');
  c.tip = commit(c.root, 'add');
  c.ledger = path.join(c.d, 'ledger');
  fs.mkdirSync(c.ledger);
  c.files = lib.changedFiles(c.root, c.base, c.tip).map((f) => ({ path: f.path, mode: f.mode, before: f.before, after: f.after }));
  c.receipt = (over = {}) => {
    const f = path.join(c.ledger, `mech-receipt-${TASK_PLAN_ID}.json`);
    fs.writeFileSync(f, JSON.stringify({ plan: TASK_PLAN_ID, impl_review: { reviewer: 'astra', verdict: 'implements', mechanism_id: TASK_PLAN_ID }, files: c.files, ...over }));
    return f;
  };
  c.run = (msg, over = {}) => gate(c, { tip: c.tip, extra: [...withMsg(c, msg), '--ledger', c.ledger], ...over });
  return c;
}

test('plan task (1): goal + scope + cmd done_when + receipt for the task id passes (ledger and --receipt)', () => {
  const c = taskCtx();
  c.receipt();
  let r = c.run(`feat\n\nPlan: ${TASK_PLAN_ID}\n`);
  assert.strictEqual(r.code, 0, JSON.stringify(r)); assert.strictEqual(r.out.reason, 'plan_receipt_ok');
  assert.strictEqual(r.out.plan, TASK_PLAN_ID);
  // the same merge also passes with an explicit --receipt
  fs.rmSync(path.join(c.ledger, `mech-receipt-${TASK_PLAN_ID}.json`));
  const explicit = path.join(c.d, 'receipt.json');
  fs.writeFileSync(explicit, JSON.stringify({ plan: TASK_PLAN_ID, impl_review: { reviewer: 'astra', verdict: 'implements', mechanism_id: TASK_PLAN_ID }, files: c.files }));
  r = c.run(`feat\n\nPlan: ${TASK_PLAN_ID}\n`, { receipt: explicit });
  assert.strictEqual(r.code, 0, JSON.stringify(r)); assert.strictEqual(r.out.reason, 'plan_receipt_ok');
});

test('plan task (2) negative: a gate that skipped the task checks would pass these — the real gate names the missing condition', () => {
  const one = (task) => {
    const c = taskCtx(task);
    c.receipt();
    const r = c.run(`feat\n\nPlan: ${TASK_PLAN_ID}\n`);
    assert.strictEqual(r.code, 1, JSON.stringify(r));
    assert.strictEqual(r.out.reason, 'task_plan_incomplete');
    return r.out.detail;
  };
  assert.match(one(taskShowJson({ body: '沒有任何標題行\n' })), /目標\/Goal/);
  assert.match(one(taskShowJson({ body: '## 目標\nG\n' })), /範圍\/Scope/);
  assert.match(one(taskShowJson({ done_when: { total: 0, checked: 0 }, done_when_items: [] })), /done_when/);
  assert.match(one(taskShowJson({ done_when_items: [{ text: '人工確認測試全綠' }] })), /done_when/);
  // prose that merely starts with a word, or a bare command without =~, is not cmd-type
  assert.match(one(taskShowJson({ done_when_items: [{ text: 'CI green on develop' }] })), /done_when/);
  assert.match(one(taskShowJson({ done_when_items: [{ text: 'node --test scripts/lib/new-mechanism-gate.test.js' }] })), /done_when/);
});

test('plan task (3) negative: a failed or truncated task read is 狀態未知, never a pass and never "does not exist"', () => {
  for (const mode of ['exit3', 'term']) {
    const c = taskCtx(taskShowJson(), { mode });
    c.receipt();
    const r = c.run(`feat\n\nPlan: ${TASK_PLAN_ID}\n`);
    assert.strictEqual(r.code, 1, JSON.stringify(r));
    assert.strictEqual(r.out.reason, 'task_plan_unknown');
    assert.match(r.out.detail, /狀態未知/);
    assert.doesNotMatch(r.out.detail, /does not exist/);
  }
});

test('plan task (4) negative: an absent task blocks; a payload with another task_id is 狀態未知', () => {
  const c = taskCtx(null, { mode: 'absent' });
  c.receipt();
  const r = c.run(`feat\n\nPlan: ${TASK_PLAN_ID}\n`);
  assert.strictEqual(r.code, 1, JSON.stringify(r));
  assert.strictEqual(r.out.reason, 'task_plan_unknown');
  assert.match(r.out.detail, /does not exist/);
  const c2 = taskCtx(taskShowJson({ task_id: '01M8ANOTHERVALID0000000001' }));
  c2.receipt();
  const r2 = c2.run(`feat\n\nPlan: ${TASK_PLAN_ID}\n`);
  assert.strictEqual(r2.out.reason, 'task_plan_unknown');
  assert.match(r2.out.detail, /狀態未知/);
});

test('plan task (5) negative: no receipt → receipt_missing and names the task', () => {
  const c = taskCtx();
  const r = c.run(`feat\n\nPlan: ${TASK_PLAN_ID}\n`);
  assert.strictEqual(r.code, 1, JSON.stringify(r));
  assert.strictEqual(r.out.reason, 'receipt_missing');
  assert.match(r.out.detail, new RegExp(TASK_PLAN_ID));
});

test('plan task (6) negative: receipt missing one file, or impl_review verdict not implements → block', () => {
  const c = taskCtx();
  put(c.root, 'scripts/extra-gate.js', 'z\n');
  c.tip = commit(c.root, 'more');
  c.files = lib.changedFiles(c.root, c.base, c.tip).map((f) => ({ path: f.path, mode: f.mode, before: f.before, after: f.after }));
  c.receipt({ files: c.files.slice(0, -1) });
  let r = c.run(`feat\n\nPlan: ${TASK_PLAN_ID}\n`);
  assert.strictEqual(r.code, 1, JSON.stringify(r));
  assert.strictEqual(r.out.reason, 'receipt_files_mismatch');
  assert.match(r.out.detail, /scripts\/extra-gate\.js/);
  c.receipt({ impl_review: { reviewer: 'astra', verdict: 'FIX', mechanism_id: TASK_PLAN_ID } });
  r = c.run(`feat\n\nPlan: ${TASK_PLAN_ID}\n`);
  assert.strictEqual(r.code, 1, JSON.stringify(r));
  assert.strictEqual(r.out.reason, 'receipt_no_impl_review');
});

test('plan task (7) negative: a receipt whose plan is not the task id → receipt_plan_mismatch', () => {
  const c = taskCtx();
  c.receipt({ plan: 'pm:plan.md@deadbeef1#M6' });
  const r = c.run(`feat\n\nPlan: ${TASK_PLAN_ID}\n`);
  assert.strictEqual(r.code, 1, JSON.stringify(r));
  assert.strictEqual(r.out.reason, 'receipt_plan_mismatch');
});

test('plan task (8): a task id and a full plan ref on one message pass together; a failing task names the id', () => {
  const planReceipt = (c2) => fs.writeFileSync(path.join(c2.ledger, 'mech-receipt-M6.json'), JSON.stringify({ plan: planRef(c2, 'M6'), plan_base_sha: c2.A, trio_artifact: c2.art, impl_review: { reviewer: 'astra', verdict: 'implements', mechanism_id: 'M6' }, files: c2.files }));
  const c = taskCtx();
  c.receipt(); planReceipt(c);
  const ref = planRef(c, 'M6');
  const r = c.run(`feat\n\nPlan: ${TASK_PLAN_ID}\nPlan: ${ref}\n`);
  assert.strictEqual(r.code, 0, JSON.stringify(r)); assert.strictEqual(r.out.reason, 'plan_receipt_ok');
  assert.deepStrictEqual(r.out.plans, [TASK_PLAN_ID, ref]);
  // reverse: the task is incomplete and the other id is fine — the block names the task id
  const c2 = taskCtx(taskShowJson({ body: '沒有條件\n' }));
  c2.receipt(); planReceipt(c2);
  const r2 = c2.run(`feat\n\nPlan: ${TASK_PLAN_ID}\nPlan: ${planRef(c2, 'M6')}\n`);
  assert.strictEqual(r2.code, 1, JSON.stringify(r2));
  assert.strictEqual(r2.out.reason, 'task_plan_incomplete');
  assert.match(r2.out.detail, new RegExp(`^${TASK_PLAN_ID}: `));
});

test('plan task (9) negative: a 25-char id, an O-bearing id, or an id with a suffix is still plan_malformed', () => {
  const c = taskCtx();
  for (const raw of [TASK_PLAN_ID.slice(0, 25), `${TASK_PLAN_ID.slice(0, 25)}O`, `${TASK_PLAN_ID}-extra`]) {
    const r = c.run(`feat\n\nPlan: ${raw}\n`);
    assert.strictEqual(r.code, 1, JSON.stringify(r));
    assert.strictEqual(r.out.reason, 'plan_malformed');
  }
});
