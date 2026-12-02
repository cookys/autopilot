'use strict';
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

const sh = (cwd, args, input) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', input, env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_GLOBAL: '/dev/null' } });
  assert.strictEqual(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const put = (root, f, text) => { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), text); };
const commit = (root, msg) => { sh(root, ['add', '-A']); sh(root, ['commit', '-q', '-m', msg]); return sh(root, ['rev-parse', 'HEAD']); };

const PLAN_PREFIX = '# plan\nbody text\n\n';
const scopeText = (items) => `\`\`\`yaml\nscope:\n  items:\n${items.map((i) => `    - {id: ${i.id}, repo: ${i.repo}, paths: [${i.paths.join(', ')}]}`).join('\n')}\n\`\`\`\n`;

function mk() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'm6-'));
  const root = path.join(d, 'repo'); const planRepo = path.join(d, 'plan'); const home = path.join(d, 'home');
  fs.mkdirSync(root); fs.mkdirSync(planRepo); fs.mkdirSync(home);
  sh(root, ['init', '-q', '-b', 'develop']); sh(planRepo, ['init', '-q', '-b', 'main']);
  put(root, 'scripts/lib/managed-paths.json', CFG);
  put(root, 'hooks/old.js', 'process.exit(0);\n');
  put(root, 'scripts/old.js', 'console.log(1);\n');
  put(root, 'tests/t.js', 'x\n');
  const base = commit(root, 'base');
  const planA = PLAN_PREFIX + scopeText([{ id: 'M6', repo: 'autopilot', paths: ['scripts/', 'hooks/'] }, { id: 'M7', repo: 'autopilot', paths: ['scripts/'] }]);
  put(planRepo, 'plan.md', planA);
  const A = commit(planRepo, 'plan A');
  const art = path.join(d, 'trio.json');
  fs.writeFileSync(art, JSON.stringify({ plan_sha256: crypto.createHash('sha256').update(planA).digest('hex') }));
  const fleet = path.join(d, 'fleet');
  fs.writeFileSync(fleet, '#!/bin/sh\necho "$@" >> "$FLEET_LOG"\ncase "$1 $2" in\n  "task show") [ "$3" = "01M8THE1CXV4798T0C2AKNJ1GY" ] && exit 0 || exit 1;;\n  "task open") echo 01M8ZZZZZZZZZZZZZZZZZZZZZZ; exit 0;;\nesac\nexit 0\n', { mode: 0o755 });
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: path.join(home, 's'), AUTOPILOT_STOP_AUDIT: path.join(d, 'audit.jsonl'), AUTOPILOT_PATROL_NOTICES: path.join(d, 'patrol.jsonl'), FLEET_BIN: fleet, FLEET_LOG: path.join(d, 'fleet.log') };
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

function gate(ctx, { tip, receipt, planRepo = ctx.planRepo, env = ctx.env, extra = [] }) {
  const args = [CLI, '--mech-gate', '--repo-root', ctx.root, '--base', ctx.base, '--tip', tip, '--plan-repo-root', planRepo, ...extra];
  if (receipt) args.push('--receipt', receipt);
  const r = spawnSync('node', args, { encoding: 'utf8', env });
  let out = null; try { out = JSON.parse(r.stdout.trim().split('\n').pop()); } catch { /* keep null */ }
  return { code: r.status, out, stderr: r.stderr };
}
const planRef = (ctx, id = 'M6') => `pm:plan.md@${ctx.A}#${id}`;
const withMsg = (ctx, msg) => { const f = path.join(ctx.d, 'msg.txt'); fs.writeFileSync(f, msg); return ['--message-file', f]; };

test('block: new hooks file without Plan', () => {
  const c = mk(); put(c.root, 'hooks/new-gate.js', 'x\n'); const tip = commit(c.root, 'add gate');
  const r = gate(c, { tip });
  assert.strictEqual(r.code, 1); assert.strictEqual(r.out.reason, 'no_plan'); assert.deepStrictEqual(r.out.files, ['hooks/new-gate.js']);
  const audit = fs.readFileSync(c.env.AUTOPILOT_STOP_AUDIT, 'utf8');
  assert.match(audit, /"gate":"m6-merge-gate"/); assert.match(audit, /hooks\/new-gate\.js/);
});

test('M6-2: a missing --message-file (git has no MERGE_MSG at pre-merge-commit time) is an empty message, so the gate still blocks, never fail-open', () => {
  const c = mk(); put(c.root, 'hooks/new-gate.js', 'x\n'); const tip = commit(c.root, 'add gate');
  const r = gate(c, { tip, extra: ['--message-file', path.join(c.d, 'no-such-MERGE_MSG')] });
  assert.strictEqual(r.code, 1); assert.strictEqual(r.out.result, 'block'); assert.strictEqual(r.out.reason, 'no_plan');
  const ok = gate(c, { tip, extra: withMsg(c, 'merge\n\nPlan: ' + planRef(c) + '\n') });
  assert.notStrictEqual(ok.out.reason, 'gate_error');
});

test('block: new blocking branch / new auto action in an existing file', () => {
  const c = mk(); put(c.root, 'hooks/old.js', 'process.exit(0);\nif (bad) process.exit(2);\n'); const tip = commit(c.root, 'b');
  assert.strictEqual(gate(c, { tip }).out.reason, 'no_plan');
  const c2 = mk(); put(c2.root, 'scripts/old.js', 'console.log(1);\nrun("fleet task open x");\n'); const tip2 = commit(c2.root, 'c');
  const r = gate(c2, { tip: tip2 }); assert.strictEqual(r.out.reason, 'no_plan'); assert.ok(r.out.kinds.c);
});

test('pass: unchanged-count edit, comment-only exit mention, and non-managed tests/ change', () => {
  const c = mk(); put(c.root, 'scripts/old.js', 'console.log(2);\n// process.exit(1) is documented here\n'); put(c.root, 'tests/t.js', 'y\n'); put(c.root, 'docs/a.md', 'd\n'); put(c.root, 'scripts/foo.test.js', 'process.exit(1);\n');
  const tip = commit(c.root, 'plain');
  const r = gate(c, { tip }); assert.strictEqual(r.code, 0); assert.strictEqual(r.out.reason, 'no_new_mechanism');
});

test('block: deleting one line of the managed-path config (d), judged by the pre-merge config', () => {
  const c = mk(); put(c.root, 'scripts/lib/managed-paths.json', CFG.replace('"hooks/", ', '')); const tip = commit(c.root, 'drop hooks');
  const r = gate(c, { tip }); assert.strictEqual(r.code, 1); assert.deepStrictEqual(r.out.kinds.d, ['scripts/lib/managed-paths.json']);
  // a later file under hooks/ is still judged by the base config, which still manages hooks/
  put(c.root, 'hooks/sneak.js', 'x\n'); const tip2 = commit(c.root, 'sneak');
  assert.strictEqual(gate(c, { tip: tip2 }).code, 1);
});

test('pass: Plan + lineage + per-file receipt', () => {
  const c = mk(); put(c.root, 'hooks/new-gate.js', 'process.exit(2);\n'); put(c.root, 'tests/new.test.js', 't\n'); const tip = commit(c.root, 'add');
  const ref = planRef(c); const receipt = receiptFor(c, tip, ref);
  const r = gate(c, { tip, receipt, extra: withMsg(c, `feat\n\nPlan: ${ref}\n`) });
  assert.strictEqual(r.code, 0, JSON.stringify(r)); assert.strictEqual(r.out.reason, 'plan_receipt_ok');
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

test('Fix-of: existing task passes and opens an urgent review ticket; nonexistent block; second run opens no second ticket', () => {
  const c = mk(); put(c.root, 'hooks/new-gate.js', 'process.exit(2);\n'); const tip = commit(c.root, 'hotfix');
  const id = '01M8THE1CXV4798T0C2AKNJ1GY';
  const r = gate(c, { tip, extra: withMsg(c, `fix\n\nFix-of: ${id}\n`) });
  assert.strictEqual(r.code, 0, JSON.stringify(r)); assert.strictEqual(r.out.reason, 'fix_of');
  const log = fs.readFileSync(c.env.FLEET_LOG, 'utf8');
  assert.match(log, /task open .*--kind review/); assert.match(log, /task priority 01M8ZZZZZZZZZZZZZZZZZZZZZZ P0/); assert.match(log, /task evidence .* --due 24h/);
  assert.strictEqual(r.out.urgent, true);
  gate(c, { tip, extra: withMsg(c, `fix\n\nFix-of: ${id}\n`) });
  assert.strictEqual((fs.readFileSync(c.env.FLEET_LOG, 'utf8').match(/task open/g) || []).length, 1);
  assert.strictEqual(gate(c, { tip, extra: withMsg(c, 'fix\n\nFix-of: 01M8NOSUCHTASK00000000000A\n') }).out.reason, 'fix_of_unknown');
  assert.strictEqual(gate(c, { tip, extra: withMsg(c, 'fix\n\nFix-of: 1234567abc\n') }).out.reason, 'fix_of_unknown');
});

test('Fix-of with a gate-config change (d) is urgent; a new-file-only fix is not', () => {
  const c = mk(); put(c.root, 'scripts/lib/managed-paths.json', CFG.replace('"hooks/", ', '')); const tip = commit(c.root, 'cfg');
  const r = gate(c, { tip, extra: withMsg(c, 'Fix-of: 01M8THE1CXV4798T0C2AKNJ1GY\n') }); assert.strictEqual(r.out.urgent, true);
  const c2 = mk(); put(c2.root, 'scripts/helper.js', 'module.exports = 1;\n'); const tip2 = commit(c2.root, 'helper');
  const r2 = gate(c2, { tip: tip2, extra: withMsg(c2, 'Fix-of: 01M8THE1CXV4798T0C2AKNJ1GY\n') }); assert.strictEqual(r2.out.urgent, false);
  assert.doesNotMatch(fs.readFileSync(c2.env.FLEET_LOG, 'utf8'), /priority/);
});

test('pass: a pure revert', () => {
  const c = mk(); put(c.root, 'hooks/back.js', 'x\n'); const tip = commit(c.root, 'Revert "removed thing"');
  // a mixed range (one revert, one plain commit) is not a revert
  put(c.root, 'hooks/other.js', 'y\n'); const tip2 = commit(c.root, 'plain add');
  assert.strictEqual(gate(c, { tip: tip2 }).code, 1);
  const r = gate(c, { tip }); assert.strictEqual(r.code, 0); assert.strictEqual(r.out.reason, 'revert');
});

test('fail-open (C1): a broken repo makes the gate pass, write a patrol notice and say fail_open', () => {
  const c = mk();
  const r = spawnSync('node', [CLI, '--mech-gate', '--repo-root', c.root, '--base', 'no-such-rev', '--tip', 'HEAD'], { encoding: 'utf8', env: c.env });
  assert.strictEqual(r.status, 0);
  assert.strictEqual(JSON.parse(r.stdout.trim()).result, 'fail_open');
  assert.match(fs.readFileSync(c.env.AUTOPILOT_PATROL_NOTICES, 'utf8'), /"gate":"m6-merge-gate".*gate_error/);
});

test('PM ruling M6-1: an unreadable plan repo fails open with a patrol notice; a missing Plan still blocks', () => {
  const c = mk(); put(c.root, 'hooks/new-gate.js', 'process.exit(2);\n'); const tip = commit(c.root, 'add');
  const ref = planRef(c); const receipt = receiptFor(c, tip, ref);
  const r = gate(c, { tip, receipt, planRepo: path.join(c.d, 'no-such-plan-repo'), extra: withMsg(c, `feat\n\nPlan: ${ref}\n`) });
  assert.strictEqual(r.code, 0, JSON.stringify(r)); assert.strictEqual(r.out.result, 'fail_open'); assert.strictEqual(r.out.reason, 'plan_repo_unreadable');
  assert.match(fs.readFileSync(c.env.AUTOPILOT_PATROL_NOTICES, 'utf8'), /plan_repo_unreadable/);
  const r2 = gate(c, { tip, receipt, planRepo: path.join(c.d, 'no-such-plan-repo'), extra: withMsg(c, 'feat: no plan line\n') });
  assert.strictEqual(r2.code, 1, JSON.stringify(r2));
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

test('Fix-of with PM-Cap-Ruling (26-char fleet message id) passes without opening a review ticket', () => {
  const c = mk(); put(c.root, 'hooks/new-gate.js', 'process.exit(2);\n'); const tip = commit(c.root, 'hotfix');
  const ruling = '01M8WDFTBA1WBNH40XZSE5XEMA';
  const r = gate(c, { tip, extra: withMsg(c, `fix\n\nFix-of: 01M8THE1CXV4798T0C2AKNJ1GY\nPM-Cap-Ruling: ${ruling}\n`) });
  assert.strictEqual(r.code, 0, JSON.stringify(r)); assert.strictEqual(r.out.reason, 'fix_of');
  assert.strictEqual(r.out.review_ticket, 'skipped_pm_cap_ruling'); assert.strictEqual(r.out.pm_cap_ruling, ruling);
  assert.ok(!fs.existsSync(c.env.FLEET_LOG) || !/task (open|evidence|priority)/.test(fs.readFileSync(c.env.FLEET_LOG, 'utf8')));
  assert.ok(fs.readFileSync(c.env.AUTOPILOT_STOP_AUDIT, 'utf8').includes(`"pm_cap_ruling":"${ruling}"`));
  // the ruling does not excuse a bogus Fix-of target
  assert.strictEqual(gate(c, { tip, extra: withMsg(c, `fix\n\nFix-of: 01M8NOSUCHTASK00000000000A\nPM-Cap-Ruling: ${ruling}\n`) }).out.reason, 'fix_of_unknown');
});

test('Fix-of without a well-formed PM-Cap-Ruling still opens the review ticket', () => {
  for (const line of ['', 'PM-Cap-Ruling:\n', 'PM-Cap-Ruling: yes\n', 'PM-Cap-Ruling: ZZZZZZZZZZZZZZZZZZZZZZZZZZ\n', 'PM-Cap-Ruling: 01M8WDFTBA\n', 'PM-Cap-Ruling: 01M8WDFTBA1WBNH40XZSE5XEMAX\n', 'PM-Cap-Ruling: 01M8WDFTBA1WBNH40XZSE5XEMA ok\n', 'PM-Cap-Ruling: 01M8WDFTBA1WBNH40XZSE5XEMU\n', 'PM-Cap-Ruling:\n01M8WDFTBA1WBNH40XZSE5XEMA\n']) {
    const c = mk(); put(c.root, 'hooks/new-gate.js', 'process.exit(2);\n'); const tip = commit(c.root, 'hotfix');
    const r = gate(c, { tip, extra: withMsg(c, `fix\n\nFix-of: 01M8THE1CXV4798T0C2AKNJ1GY\n${line}`) });
    assert.strictEqual(r.out.review_ticket, '01M8ZZZZZZZZZZZZZZZZZZZZZZ', `${JSON.stringify(line)} ${JSON.stringify(r)}`);
    assert.match(fs.readFileSync(c.env.FLEET_LOG, 'utf8'), /task open .*--kind review/);
  }
});
