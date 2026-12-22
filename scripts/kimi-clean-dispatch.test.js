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

test('private lanes are refused at entry: a registered private lane, an unregistered lane, and the infra lanes', () => world(async (w) => {
  // The six formerly listed private lanes are now unregistered, so they refuse the same way as any other
  // unregistered name (fake names here; the shape is what is pinned, not the list).
  for (const lane of ['private-demo', 'no-such-lane', 'PRIVATE-DEMO', 'hangar']) {
    await refused(w, w.good().map((x, i, a) => (a[i - 1] === '--lane' ? lane : x)), {}, /kimi_clean_refused private_lane/);
  }
  // Negative control: a registered private lane still refuses, via a lanes override file.
  const lanes = path.join(w.root, 'lanes.json');
  fs.writeFileSync(lanes, JSON.stringify({ lanes: { 'private-demo': { data_class: 'private', origin: 'test' } } }));
  await refused(w, w.good().map((x, i, a) => (a[i - 1] === '--lane' ? 'private-demo' : x)), { AUTOPILOT_DATA_CLASS_LANES_PATH: lanes }, /kimi_clean_refused private_lane/);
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
    'path': TEMPLATE.replace('One file.', 'Write ' + ['', 'home', 'someone', 'x.js'].join('/') + '.'),
    'not a template': 'Please fix the bug in our repo.\n',
    'secret': TEMPLATE.replace('None.\nOutput', 'Use key sk-' + 'a'.repeat(20) + '.\nOutput'),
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
  // An unregistered non-race name is private by default and fails the scratch-pattern check, so it refuses
  // as lane_not_scratch; a registered-private name refuses as private_lane before the pattern check.
  for (const lane of ['private-demo', 'no-such-lane', 'PRIVATE-DEMO']) await refused(w, scratchArgs(w, { '--lane': lane }), ON, /kimi_clean_refused lane_not_scratch/);
  const lanes = path.join(w.root, 'lanes.json');
  fs.writeFileSync(lanes, JSON.stringify({ lanes: { 'aaa-race-secret': { data_class: 'private', origin: 'test' } } }));
  await refused(w, scratchArgs(w, { '--lane': 'aaa-race-secret' }), { ...ON, AUTOPILOT_DATA_CLASS_LANES_PATH: lanes }, /kimi_clean_refused private_lane/);
}));
// An unregistered lane that matches the scratch pattern is still admitted (the preserved use); proven at
// entry-check level, because a full dispatch needs a usable sandbox parent this sandbox cannot provide.
test('from-scratch: an unregistered race-pattern lane passes the entry checks; registered private refuses first', () => {
  const mod = require('./kimi-clean-dispatch.js');
  const a = { engine: 'kimi', lane: 'aaa-race-demo', role: 'implementer', tier: 'T0', 'from-scratch': true, 'no-private-data': true };
  assert.doesNotThrow(() => mod.entryChecks(a, { ...ON }));
  assert.throws(() => mod.entryChecks({ ...a, lane: 'private-demo' }, { ...ON }), /lane_not_scratch/);
});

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

// ---- pi-minimax engine (--engine pi-minimax): from-scratch only, tier T0, fake pi, no broker ----
const PI_ARGS = ['--engine', 'pi-minimax'];
// Fake pi RPC server: records argv/cwd/flag, creates a file in cwd on the prompt, then ends the agent turn (or exits 1 with FAKE_PI_FAIL).
function fakePi(w) {
  const bin = path.join(w.root, 'fake-pi');
  fs.writeFileSync(bin, `#!/usr/bin/env bash
echo "$*" >> "$FAKE_PI_LOG"; pwd >> "$FAKE_PI_LOG"; touch "$FAKE_PI_FLAG"
while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in *'"type":"prompt"'*)
    printf '%s\\n' '{"id":"prompt-1","type":"response","command":"prompt","success":true}'
    echo 'fake pi output' > made-by-pi.txt
    [ -n "$FAKE_PI_FAIL" ] && exit 1
    printf '%s\\n' '{"type":"agent_end","messages":[],"stopReason":"stop"}';;
  esac
done
`, { mode: 0o755 });
  const log = path.join(w.root, 'fake-pi.log'); const flag = path.join(w.root, 'fake-pi.flag');
  return { bin, log, flag, env: { ...ON, FAKE_PI_LOG: log, FAKE_PI_FLAG: flag } };
}
const piArgs = (w, f, over = {}) => [...scratchArgs(w, over), ...PI_ARGS, '--pi-bin', f.bin];
const piRefused = async (w, f, args, extraEnv, pattern) => {
  const r = await w.run(args, { ...f.env, ...extraEnv });
  assert.equal(r.code, 2, r.stderr); assert.match(r.stderr, pattern);
  assert.equal(fs.existsSync(f.flag), false, 'fake pi was never run');
  assert.equal(w.requests.length, 0, 'no broker traffic');
  assert.equal(r.result, null);
  return r;
};
const leftovers = (w) => fs.readdirSync(w.env.XDG_RUNTIME_DIR).filter((n) => /^pi-(scratch|before|session)-/.test(n));

test('pi-minimax: race lane + implementer + T0 + public brief runs fake pi in an empty sandbox; patch has the new file; sandbox deleted', () => world(async (w) => {
  const f = fakePi(w); const patch = path.join(w.root, 'pi.patch');
  const r = await w.run([...piArgs(w, f), '--patch-out', patch, '--run-id', 'kc-pi-1'], f.env);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.result.engine, { runner: 'pi', model: 'MiniMax-M3', endpoint: 'minimax' });
  assert.equal(r.result.entry, 'from-scratch'); assert.equal(r.result.needs_non_cn_review, true); assert.equal(r.result.auto_merge, false);
  assert.equal(r.result.ok, true); assert.equal(r.result.verdict, 'done'); assert.equal(r.result.run_id, 'kc-pi-1');
  assert.match(r.result.review_note, /MiniMax/); assert.match(r.result.review_note, /game lead/);
  assert.equal(r.result.gate_readback.sets_equal, true); assert.equal(r.result.gate_readback.family, 'minimax');
  assert.deepEqual(r.result.gate_readback.files_gated.map((x) => x.file), ['brief.md']);
  assert.deepEqual(r.result.changed_files, ['made-by-pi.txt']);
  const p = fs.readFileSync(patch, 'utf8');
  assert.match(p, /^diff --git a\/made-by-pi\.txt b\/made-by-pi\.txt$/m); assert.match(p, /\+fake pi output/); assert.doesNotMatch(p, /brief\.md/);
  assert.equal(fs.statSync(patch).mode & 0o777, 0o600);
  assert.equal(r.result.patch_sha256, crypto.createHash('sha256').update(p).digest('hex'));
  const [argv, cwd] = fs.readFileSync(f.log, 'utf8').trim().split('\n');
  assert.match(argv, /--provider minimax/); assert.match(argv, /--model MiniMax-M3/);
  assert.match(path.basename(cwd), /^pi-scratch-/); assert.equal(fs.existsSync(cwd), false, 'sandbox deleted');
  assert.deepEqual(leftovers(w), []);
  assert.equal(w.requests.length, 0, 'no broker');
}));

test('pi-minimax: --check-only gates and reads back without running pi', () => world(async (w) => {
  const f = fakePi(w);
  const r = await w.run([...piArgs(w, f), '--check-only'], f.env);
  assert.equal(r.code, 0, r.stderr); assert.equal(r.result.mode, 'check-only'); assert.equal(r.result.sent, false);
  assert.equal(fs.existsSync(f.flag), false); assert.deepEqual(leftovers(w), []);
}));

test('pi-minimax: a failing pi exits 1, stays flagged for non-CN review, sandbox deleted', () => world(async (w) => {
  const f = fakePi(w);
  const r = await w.run(piArgs(w, f), { ...f.env, FAKE_PI_FAIL: '1' });
  assert.equal(r.code, 1, r.stderr); assert.equal(r.result.ok, false); assert.equal(r.result.needs_non_cn_review, true);
  assert.deepEqual(leftovers(w), []);
}));

test('pi-minimax negative: the unchanged gate still blocks non-public briefs (host, LAN address, secret, path, non-template), pi never runs', () => world(async (w) => {
  const f = fakePi(w);
  const bad = {
    host: TEMPLATE.replace('None.\nOutput', 'Call build01.internal for data.\nOutput'),
    lan: TEMPLATE.replace('None.\nOutput', 'Fetch from ' + ['192', '168', '0', '1'].join('.') + '.\nOutput'),
    secret: TEMPLATE.replace('None.\nOutput', 'Use key sk-' + 'a'.repeat(20) + '.\nOutput'),
    path: TEMPLATE.replace('One file.', 'Write ' + ['', 'home', 'someone', 'x.js'].join('/') + '.'),
    nontemplate: 'Please fix the bug in our repo.\n',
  };
  for (const text of Object.values(bad)) {
    const args = piArgs(w, f); args[args.indexOf('--brief') + 1] = w.brief(text);
    await piRefused(w, f, args, {}, /kimi_clean_refused cn_gate: cn_model_dispatch_barred minimax restricted_operator_/);
  }
  assert.deepEqual(leftovers(w), []);
}));

test('pi-minimax negative: shingle copy of the source repo, missing --source-repo', () => world(async (w) => {
  const f = fakePi(w);
  const args = piArgs(w, f); args[args.indexOf('--brief') + 1] = w.brief(TEMPLATE.replace('Inputs: None.', 'Inputs: const peculiar = alpha beta gamma delta epsilon zeta eta theta iota kappa lambda;'));
  await piRefused(w, f, args, {}, /restricted_operator_brief_shingle/);
  const noSrc = piArgs(w, f); noSrc.splice(noSrc.indexOf('--source-repo'), 2);
  const r = await w.run(noSrc, f.env);
  assert.equal(r.code, 64, r.stderr); assert.match(r.stderr, /missing --source-repo/); assert.equal(fs.existsSync(f.flag), false);
}));

test('pi-minimax negative: tier T1 and T2 are refused at entry', () => world(async (w) => {
  const f = fakePi(w);
  await piRefused(w, f, piArgs(w, f).map((x, i, a) => (a[i - 1] === '--tier' ? 'T1' : x)), {}, /kimi_clean_refused tier/);
  await piRefused(w, f, piArgs(w, f).map((x, i, a) => (a[i - 1] === '--tier' ? 'T2' : x)), {}, /kimi_clean_refused tier/);
}));

test('pi-minimax negative: without --from-scratch, non-race lane, private lanes, default-off, gate-off are refused', () => world(async (w) => {
  const f = fakePi(w);
  await piRefused(w, f, piArgs(w, f).filter((x) => x !== '--from-scratch'), {}, /engine_needs_scratch/);
  await piRefused(w, f, piArgs(w, f, { '--lane': 'autopilot' }), {}, /lane_not_scratch/);
  // Unregistered non-race names refuse as lane_not_scratch; a registered-private race-shaped name
  // refuses as private_lane before the pattern check.
  for (const lane of ['private-demo', 'PRIVATE-DEMO']) await piRefused(w, f, piArgs(w, f, { '--lane': lane }), {}, /lane_not_scratch/);
  const lanes = path.join(w.root, 'lanes.json');
  fs.writeFileSync(lanes, JSON.stringify({ lanes: { 'aaa-race-secret': { data_class: 'private', origin: 'test' } } }));
  await piRefused(w, f, piArgs(w, f, { '--lane': 'aaa-race-secret' }), { ...f.env, AUTOPILOT_DATA_CLASS_LANES_PATH: lanes }, /private_lane/);
  await piRefused(w, f, piArgs(w, f, { '--lane': 'no-such-lane' }), {}, /lane_not_scratch/);
  await piRefused(w, f, piArgs(w, f), { AUTOPILOT_KIMI_SCRATCH: '' }, /scratch_disabled/);
  await piRefused(w, f, piArgs(w, f), { AUTOPILOT_TEST_CN_GATE_OFF: '1' }, /gate_off/);
}));

test('pi-minimax negative: a sandbox under a git work tree is refused and cleaned', () => world(async (w) => {
  const f = fakePi(w);
  fs.writeFileSync(path.join(w.env.XDG_RUNTIME_DIR, '.git'), 'gitdir: /nowhere\n');
  await piRefused(w, f, piArgs(w, f), {}, /kimi_clean_refused sandbox_git/);
  assert.deepEqual(leftovers(w), []);
}));

test('pi-minimax: an unknown --engine is a usage error; the default engine is still kimi', () => world(async (w) => {
  const r = await w.run([...w.good(), '--engine', 'bogus', '--check-only']);
  assert.equal(r.code, 64); assert.match(r.stderr, /unknown --engine/);
  const k = await w.run([...w.good(), '--engine', 'kimi', '--check-only']);
  assert.equal(k.code, 0, k.stderr); assert.equal(k.result.engine.runner, 'kimi');
}));

const endpointArgs = (w, endpoint, tier) => [...scratchArgs(w, { '--tier': tier }), '--engine', 'endpoint', '--endpoint', endpoint];
function fakeEndpoint(w, endpoint) {
  const file = path.join(w.root, 'endpoints.env');
  const prefix = 'AUTOPILOT_ENDPOINT_' + endpoint.toUpperCase();
  fs.writeFileSync(file, prefix + '_URL=https://provider.invalid\n' + prefix + '_TOKEN=fixture-secret\n', { mode: 0o600 });
  fs.writeFileSync(path.join(w.root, 'claude'), `#!/bin/sh
set -eu
test "$ANTHROPIC_BASE_URL" = https://provider.invalid
test "$ANTHROPIC_AUTH_TOKEN" = fixture-secret
test "$(ls -A)" = brief.md
cmp - brief.md
printf '%s\\n' "$PWD" "$@" > "$(dirname "$0")/call"
echo hello > made.txt
echo amended >> brief.md
echo '{"num_turns":3,"is_error":false}'
`, { mode: 0o755 });
  return { ...ON, PATH: w.root + ':' + w.env.PATH, AUTOPILOT_ENDPOINTS_ENV: file };
}
test('endpoint: public brief runs in clean cwd and produces a reviewed patch', () => world(async (w) => {
  for (const [name, tier, model] of [['glm', 'T1', 'glm-4.6'], ['minimax', 'T0', 'MiniMax-M2']]) {
    const r = await w.run(endpointArgs(w, name, tier), fakeEndpoint(w, name));
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(r.result.engine, { runner: 'cc-shim', model, endpoint: name });
    assert.equal(r.result.rounds, 3); assert.ok(r.result.duration_s >= 0);
    assert.equal(r.result.needs_non_cn_review, true); assert.equal(r.result.auto_merge, false);
    const call = fs.readFileSync(path.join(w.root, 'call'), 'utf8').trim().split('\n');
    assert.ok(call.includes(model)); assert.equal(fs.existsSync(call[0]), false);
    assert.doesNotMatch(JSON.stringify([r, call]), /fixture-secret/);
    const value = flag => call[call.indexOf(flag) + 1];
    assert.deepEqual(value('--tools').split(',').sort(), ['Edit', 'Read', 'Write']);
    assert.deepEqual(value('--allowedTools').split(',').sort(), ['Edit(./**)', 'Read(./**)', 'Write(./**)']);
    assert.ok(call.includes('--restricted'));
    assert.equal(value('--permission-mode'), 'dontAsk');
    const patch = fs.readFileSync(r.result.patch, 'utf8');
    assert.match(patch, /--- a\/brief\.md\n\+\+\+ b\/brief\.md\n@@[^@]*@@[^\n]*\n(?: [^\n]*\n)*\+amended\n/);
    assert.match(patch, /\+hello/);
  }
}));
test('endpoint: gate refuses MiniMax T1 before dispatch', () => world(async (w) => {
  await refused(w, endpointArgs(w, 'minimax', 'T1'), fakeEndpoint(w, 'minimax'), /restricted_operator_not_public_source/);
  assert.equal(fs.existsSync(path.join(w.root, 'call')), false);
}));
test('endpoint: sandbox under git is refused before dispatch', () => world(async (w) => {
  fs.mkdirSync(path.join(w.env.XDG_RUNTIME_DIR, '.git'));
  await refused(w, endpointArgs(w, 'glm', 'T0'), fakeEndpoint(w, 'glm'), /sandbox_git/);
  assert.deepEqual(leftovers(w), []);
}));
