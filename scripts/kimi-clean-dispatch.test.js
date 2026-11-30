'use strict';
// scripts/kimi-clean-dispatch.js: private lanes refused at entry, every file gated, output flagged for non-CN review.
// No real Kimi: a stub Unix-socket broker and a group-wrapper stub stand in for the broker seam.
// Run: timeout 300 nice node --test scripts/kimi-clean-dispatch.test.js < /dev/null
require('./lib/test-git-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, 'kimi-clean-dispatch.js');
const TEMPLATE = 'Brief-Class: clean-sandbox\nTask: Implement a small standalone utility.\nInputs: None.\nOutput: One file.\nLimits: None.\n';
const DIFF = 'diff --git a/broker-created.txt b/broker-created.txt\nnew file mode 100644\nindex 0000000..ce01362\n--- /dev/null\n+++ b/broker-created.txt\n@@ -0,0 +1 @@\n+hello\n';

async function world(fn, verdict = 'done') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kcd-'));
  const rt = fs.mkdtempSync('/dev/shm/kcd-rt-');
  const sock = path.join(rt, 'b.sock');
  const work = path.join(root, 'shared'); fs.mkdirSync(work);
  const src = path.join(root, 'srcrepo'); fs.mkdirSync(src);
  execFileSync('git', ['init', '-q'], { cwd: src });
  fs.writeFileSync(path.join(src, 'tracked.txt'), 'const peculiar = alpha beta gamma delta epsilon zeta eta theta iota kappa lambda;\n');
  execFileSync('git', ['add', 'tracked.txt'], { cwd: src });
  const wrapper = path.join(root, 'group-wrapper');
  fs.writeFileSync(wrapper, '#!/usr/bin/env bash\n[ "$1" = lanegit ] && [ "$2" = -c ] || exit 99\necho group >> "$KCD_ROOT/group-calls"\nexec bash -c "$3"\n', { mode: 0o755 });
  const requests = [];
  const server = net.createServer((s) => {
    let text = '';
    s.on('data', (c) => {
      text += c; if (!text.includes('\n')) return;
      const req = JSON.parse(text.slice(0, text.indexOf('\n'))); requests.push(req);
      s.end(`${JSON.stringify({ ok: verdict === 'done', verdict, reason: `fixture ${verdict}`, rc: 0, diff: DIFF, log: 'stub log\n', run_id: `stub-${verdict}` })}\n`);
    });
  });
  await new Promise((r) => server.listen(sock, r));
  const env = {
    PATH: process.env.PATH, HOME: path.join(root, 'home'), XDG_RUNTIME_DIR: rt, TMPDIR: root, KCD_ROOT: root,
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: '1',
    AUTOPILOT_LIVE_DIR: path.join(root, 'live'), AUTOPILOT_KIMI_BROKER_SOCK: sock, AUTOPILOT_KIMI_BROKER_WORK_ROOT: work,
    AUTOPILOT_KIMI_GROUP_WRAPPER: wrapper,
  };
  fs.mkdirSync(env.HOME); fs.mkdirSync(env.AUTOPILOT_LIVE_DIR);
  const w = { root, env, src, work, requests, brief: (text = TEMPLATE) => { const f = path.join(root, 'brief-in.md'); fs.writeFileSync(f, text); return f; } };
  w.run = (args, extraEnv = {}) => new Promise((resolve) => {
    const out = path.join(root, 'result.json');
    const child = spawn(process.execPath, [SCRIPT, ...args, '--out', out], { env: { ...env, ...extraEnv } });
    let stdout = '', stderr = ''; child.stdout.on('data', (d) => { stdout += d; }); child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => resolve({ code, stdout, stderr, result: fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) : null }));
  });
  const good = (over = {}) => ['--brief', w.brief(), '--lane', 'autopilot', '--role', 'hands', '--tier', 'T0', '--source-repo', src, '--no-private-data', ...[].concat(over.extra || [])];
  w.good = good;
  try { await fn(w); } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(rt, { recursive: true, force: true });
  }
}

test('check-only: gate passes, every file read back with equal sha, nothing sent', () => world(async (w) => {
  const r = await w.run([...w.good(), '--check-only']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.result.needs_non_cn_review, true);
  assert.equal(r.result.sent, false);
  const g = r.result.gate_readback;
  assert.equal(g.allowed, true); assert.equal(g.sets_equal, true); assert.equal(g.family, 'moonshot');
  assert.deepEqual(g.files_gated.map((f) => f.file), ['brief.md']);
  assert.equal(g.files_gated[0].sha256, crypto.createHash('sha256').update(TEMPLATE).digest('hex'));
  assert.deepEqual(g.files_gated, g.files_sent);
  assert.equal(w.requests.length, 0);
}));

test('dispatch: broker gets the clone of the gated send repo; result flagged, patch written, never merged', () => world(async (w) => {
  const patch = path.join(w.root, 'out.patch');
  const r = await w.run([...w.good(), '--patch-out', patch, '--run-id', 'kc-test-1']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.result.ok, true); assert.equal(r.result.verdict, 'done'); assert.equal(r.result.broker_run_id, 'stub-done');
  assert.equal(r.result.needs_non_cn_review, true); assert.equal(r.result.auto_merge, false);
  assert.match(r.result.review_note, /non-CN engine/); assert.match(r.stderr, /non-CN engine/);
  assert.equal(w.requests.length, 1);
  assert.deepEqual(Object.keys(w.requests[0]).sort(), ['model', 'prompt', 'timeout_s', 'worktree']);
  assert.equal(w.requests[0].worktree, path.join(fs.realpathSync(w.work), 'kc-test-1'));
  assert.equal(w.requests[0].model, 'kimi-code/kimi-for-coding');
  assert.ok(w.requests[0].prompt.endsWith(TEMPLATE));
  assert.deepEqual(r.result.changed_files, ['broker-created.txt']);
  assert.match(fs.readFileSync(patch, 'utf8'), /\+hello/);
  assert.equal(r.result.patch_sha256, crypto.createHash('sha256').update(fs.readFileSync(patch)).digest('hex'));
  assert.equal(fs.existsSync(path.join(w.work, 'kc-test-1')), false, 'clone removed');
  assert.match(fs.readFileSync(path.join(w.root, 'group-calls'), 'utf8'), /group/);
  assert.equal(execFileSync('git', ['-C', w.src, 'status', '--porcelain'], { encoding: 'utf8' }).trim(), 'A  tracked.txt', 'source repo untouched');
}));

test('dispatch: a non-done broker verdict exits 1 and is still flagged for non-CN review', () => world(async (w) => {
  const r = await w.run(w.good());
  assert.equal(r.code, 1); assert.equal(r.result.ok, false); assert.equal(r.result.verdict, 'agent_failed');
  assert.equal(r.result.needs_non_cn_review, true);
}, 'agent_failed'));

// ---- negative controls: each refusal sends nothing (no broker connection, no result file) ----
async function refused(w, args, extraEnv, pattern) {
  const r = await w.run(args, extraEnv);
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.stderr, pattern);
  assert.equal(w.requests.length, 0, 'nothing sent to the broker');
  assert.equal(r.result, null);
  assert.deepEqual(fs.readdirSync(w.work), [], 'nothing in the shared work root');
}

test('private lanes are refused at entry: 308 mple2 msn thinksmart alfred, and an unregistered lane', () => world(async (w) => {
  for (const lane of ['308', 'mple2', 'msn', 'thinksmart', 'alfred', 'no-such-lane', 'ALFRED']) {
    await refused(w, w.good().map((x, i, a) => (a[i - 1] === '--lane' ? lane : x)), {}, /kimi_clean_refused private_lane/);
  }
}));

test('a non-mechanical role, a missing private-data attestation and a gate switched off are refused', () => world(async (w) => {
  await refused(w, w.good().map((x, i, a) => (a[i - 1] === '--role' ? 'implementer' : x)), {}, /role_not_mechanical/);
  await refused(w, w.good().filter((x) => x !== '--no-private-data'), {}, /private_data_unattested/);
  await refused(w, w.good(), { AUTOPILOT_TEST_CN_GATE_OFF: '1' }, /gate_off/);
  await refused(w, w.good().map((x, i, a) => (a[i - 1] === '--tier' ? 'T2' : x)), {}, /tier/);
}));

test('the unchanged CN gate still blocks: host names, LAN addresses, accounts, paths, non-template briefs', () => world(async (w) => {
  const bad = {
    'host name': TEMPLATE.replace('None.\nOutput', 'Call build01.internal for data.\nOutput'),
    'path': TEMPLATE.replace('One file.', 'Write /home/team/x.js.'),
    'not a template': 'Please fix the bug in our repo.\n',
    'secret': TEMPLATE.replace('None.\nOutput', 'Use key sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA.\nOutput'),
  };
  for (const [name, text] of Object.entries(bad)) {
    const args = w.good(); args[args.indexOf('--brief') + 1] = w.brief(text);
    await refused(w, args, {}, /kimi_clean_refused cn_gate: cn_model_dispatch_barred moonshot restricted_operator_/);
  }
}));

test('shingle check: a brief copied from the source repo is blocked', () => world(async (w) => {
  const args = w.good(); args[args.indexOf('--brief') + 1] = w.brief(TEMPLATE.replace('Inputs: None.', 'Inputs: const peculiar = alpha beta gamma delta epsilon zeta eta theta iota kappa lambda;'));
  await refused(w, args, {}, /restricted_operator_brief_shingle/);
}));

test('send-set guard: an extra or altered file in the send repo does not equal the gated set', () => {
  const mod = require('./kimi-clean-dispatch.js');
  const a = new Map([['brief.md', { bytes: 3, sha256: 'x' }]]);
  assert.equal(mod.sameMap(a, new Map(a)), true);
  assert.equal(mod.sameMap(a, new Map([...a, ['extra.txt', { bytes: 1, sha256: 'y' }]])), false);
  assert.equal(mod.sameMap(a, new Map([['brief.md', { bytes: 3, sha256: 'z' }]])), false);
});

// ---- from-scratch entry (--from-scratch): race lanes only, implementer allowed on this entry only ----
const ON = { AUTOPILOT_KIMI_SCRATCH: '1' };
const scratchArgs = (w, over = {}) => {
  const m = { '--lane': 'aaa-race-demo', '--role': 'implementer', ...over };
  const args = w.good();
  for (const [k, v] of Object.entries(m)) args[args.indexOf(k) + 1] = v;
  return [...args, '--from-scratch'];
};

test('from-scratch: race lane + implementer passes the unchanged gate in an empty dir under the work root; result flagged', () => world(async (w) => {
  const patch = path.join(w.root, 'out.patch');
  const r = await w.run([...scratchArgs(w), '--patch-out', patch, '--run-id', 'kc-scratch-1'], ON);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.result.entry, 'from-scratch'); assert.equal(r.result.role, 'implementer');
  assert.equal(r.result.needs_non_cn_review, true); assert.equal(r.result.auto_merge, false);
  assert.match(r.result.review_note, /game lead/); assert.match(r.result.review_note, /race repo/);
  assert.deepEqual(r.result.gate_readback.files_gated.map((f) => f.file), ['brief.md']);
  assert.equal(r.result.gate_readback.sets_equal, true);
  assert.equal(w.requests.length, 1);
  assert.equal(w.requests[0].worktree, path.join(fs.realpathSync(w.work), 'kc-scratch-1'));
  assert.deepEqual(fs.readdirSync(w.work), [], 'sandbox and clone removed from the work root');
  assert.match(fs.readFileSync(patch, 'utf8'), /\+hello/);
  assert.equal(execFileSync('git', ['-C', w.src, 'status', '--porcelain'], { encoding: 'utf8' }).trim(), 'A  tracked.txt', 'race repo untouched');
}));

test('from-scratch: the source-repo shingle check still blocks (gate not skipped)', () => world(async (w) => {
  const args = scratchArgs(w); args[args.indexOf('--brief') + 1] = w.brief(TEMPLATE.replace('Inputs: None.', 'Inputs: const peculiar = alpha beta gamma delta epsilon zeta eta theta iota kappa lambda;'));
  await refused(w, args, ON, /restricted_operator_brief_shingle/);
}));

test('from-scratch negative: private lanes are refused first, even one matching the allowlist pattern', () => world(async (w) => {
  for (const lane of ['308', 'mple2', 'msn', 'thinksmart', 'alfred', 'ALFRED']) await refused(w, scratchArgs(w, { '--lane': lane }), ON, /kimi_clean_refused private_lane/);
  const lanes = path.join(w.root, 'lanes.json');
  fs.writeFileSync(lanes, JSON.stringify({ lanes: { 'aaa-race-secret': { data_class: 'private', origin: 'test' } } }));
  await refused(w, scratchArgs(w, { '--lane': 'aaa-race-secret' }), { ...ON, AUTOPILOT_DATA_CLASS_LANES_PATH: lanes }, /kimi_clean_refused private_lane/);
}));

test('from-scratch negative: a non-race lane with implementer is refused; the old entry still refuses implementer', () => world(async (w) => {
  await refused(w, scratchArgs(w, { '--lane': 'autopilot' }), ON, /kimi_clean_refused lane_not_scratch/);
  await refused(w, scratchArgs(w, { '--lane': 'aaa-race' }), ON, /lane_not_scratch/);
  await refused(w, w.good().map((x, i, a) => (a[i - 1] === '--role' ? 'implementer' : x)), ON, /role_not_mechanical/);
}));

test('from-scratch negative: a .git at or above the sandbox is refused (entry), and the gate refuses it too', () => world(async (w) => {
  execFileSync('git', ['init', '-q'], { cwd: w.work });
  const r = await w.run(scratchArgs(w), ON);
  assert.equal(r.code, 2, r.stderr); assert.match(r.stderr, /kimi_clean_refused sandbox_git/);
  assert.equal(w.requests.length, 0); assert.equal(r.result, null);
  assert.deepEqual(fs.readdirSync(w.work), ['.git'], 'only the planted .git remains; sandbox removed');
  const gate = require('./lib/cn-model-dispatch-gate');
  const sb = fs.mkdtempSync(path.join(w.root, 'sb-'));
  const brief = path.join(sb, 'brief.md'); fs.writeFileSync(brief, TEMPLATE);
  const call = () => gate.check({ runner: 'kimi', model: 'kimi-code/kimi-for-coding', endpoint: 'kimi', cwd: sb, files: [brief], tier: 'T0', sourceRepo: w.src, env: w.env });
  assert.equal(call().allowed, true, 'control: same sandbox without .git is allowed');
  fs.writeFileSync(path.join(sb, '.git'), 'gitdir: /nowhere\n');
  const v = call();
  assert.equal(v.allowed, false); assert.match(v.line, /restricted_operator_private_workdir/);
}));

test('from-scratch negative: missing --source-repo, off by default, and gate-off are refused', () => world(async (w) => {
  const args = scratchArgs(w); const i = args.indexOf('--source-repo'); args.splice(i, 2);
  const r = await w.run(args, ON);
  assert.equal(r.code, 64, r.stderr); assert.match(r.stderr, /missing --source-repo/); assert.equal(w.requests.length, 0);
  await refused(w, scratchArgs(w), {}, /scratch_disabled/);
  await refused(w, scratchArgs(w), { AUTOPILOT_KIMI_SCRATCH: '0' }, /scratch_disabled/);
  await refused(w, scratchArgs(w), { ...ON, AUTOPILOT_TEST_CN_GATE_OFF: '1' }, /gate_off/);
  const cfg = path.join(w.root, 'cfg.json'); fs.writeFileSync(cfg, JSON.stringify({ kimi_scratch_entry: true }));
  const ok = await w.run([...scratchArgs(w), '--check-only'], { AUTOPILOT_CONFIG_FILE: cfg });
  assert.equal(ok.code, 0, ok.stderr);
}));
