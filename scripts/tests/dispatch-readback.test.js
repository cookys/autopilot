'use strict';
require('../../hooks/tests/isolate-self.js');

// Tests for scripts/dispatch-readback.sh — the read-only readback rail's turn loop.
// Run: timeout 120 node scripts/tests/dispatch-readback.test.js
//
// Two stubs, both out-of-process so the rail's blocking spawn never starves them:
//   * a stub `fleet`/`git` on PATH that records the argv the rail actually executed;
//   * a stub /v1/messages server that answers from a fixed sequence of assistant texts and records
//     every request, so the test can prove what the rail did and did not send.
// Everything lives under a temp dir: no mailbox literal, no real credential, no repo mutation.
//
// Negative control: a copied scripts/ whose checkArgv approves everything (no seam in shipped code)
// and approve every argv. Case (2) — an out-of-allowlist argv is not executed — must go RED under it.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const RAIL = path.join(ROOT, 'scripts', 'dispatch-readback.sh');
const LOOP = path.join(ROOT, 'scripts', 'lib', 'readback-loop.js');
const TASK = '01M9RBGATX0000000000000000'; // 26 chars, fleet ULID alphabet, never a real id

// ---- fixtures -------------------------------------------------------------------------------------

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'readback-rail-'));
  const bin = path.join(root, 'bin');
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  // The stubs' own records live OUTSIDE fx.root: "--json-out is the only file the rail writes"
  // snapshots that directory, so a record written into it would read as a rail write.
  const rec = path.join(root, 'records');
  for (const d of [bin, home, repo, rec]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(repo, 'readme.txt'), 'fixture\n');

  const calls = path.join(rec, 'exec-calls.jsonl');
  // Stub fleet: records the argv the rail executed and answers the two fixed reads.
  fs.writeFileSync(
    path.join(bin, 'fleet'),
    `#!${process.execPath}
const fs = require('fs');
const argv = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(argv) + '\\n');
if (argv[0] === 'task' && argv[1] === 'show') { process.stdout.write('{"task_id":"' + (argv[2] || '') + '","title":"stub card","state":"waiting"}'); process.exit(0); }
if (argv[0] === 'task' && argv[1] === 'done-when') { process.stdout.write('1. [x] rail ships  check=judgment  evidence=-\\n'); process.exit(0); }
process.stdout.write('stub fleet: unsupported\\n');
process.exit(1);
`,
    { mode: 0o755 },
  );
  // Stub git too: a bare host `git` would let a mutant reach the real repository.
  fs.writeFileSync(
    path.join(bin, 'git'),
    `#!${process.execPath}
require('fs').appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + '\\n');
process.stdout.write('stubref1234567890\\n');
`,
    { mode: 0o755 },
  );

  return { root, bin, home, repo, rec, calls };
}

function fleetCalls(fx) {
  if (!fs.existsSync(fx.calls)) return [];
  return fs
    .readFileSync(fx.calls, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    // The rail's git-env sanitize probes `git rev-parse --local-env-vars` before anything
    // else (Fleet-Task 01MAHJ9DHE0ZHNA2NJV09P8M1R); the stub git records it like any other
    // call. The assertions below count RAIL calls, so drop the sanitize's own probe — the
    // rail's own git argvs always carry `-C <repo>` first, never that flag second.
    .filter((a) => a[1] !== '--local-env-vars');
}

// A stub Anthropic-compatible server, run as its own process: the rail blocks on spawnSync, so a
// server sharing this event loop could never answer. Sequence = the assistant texts, in order.
function startStub(fx, sequence) {
  const portFile = path.join(fx.rec, 'stub.port');
  const reqFile = path.join(fx.rec, 'stub-requests.jsonl');
  const seqFile = path.join(fx.rec, 'stub-sequence.json');
  fs.writeFileSync(seqFile, JSON.stringify(sequence));
  const server = path.join(fx.rec, 'stub-server.js');
  fs.writeFileSync(
    server,
    `'use strict';
const http = require('http'), fs = require('fs');
const [seqFile, portFile, reqFile] = process.argv.slice(2);
const sequence = JSON.parse(fs.readFileSync(seqFile, 'utf8'));
let i = 0;
const srv = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    let parsed = null;
    try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
    fs.appendFileSync(reqFile, JSON.stringify({
      url: req.url, lane: req.headers['x-lane'] || null, model: parsed && parsed.model,
      hasTools: !!(parsed && parsed.tools),
      body: Buffer.concat(chunks).toString('utf8'),
    }) + '\\n');
    const text = i < sequence.length ? sequence[i] : '';
    i += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'stub-message', type: 'message', role: 'assistant', model: 'qwen4-a3b',
      content: [{ type: 'text', text }], stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
    }));
  });
});
srv.listen(0, '127.0.0.1', () => { fs.writeFileSync(portFile, String(srv.address().port)); });
`,
  );
  const child = cp.spawn(process.execPath, [server, seqFile, portFile, reqFile], { stdio: 'ignore' });
  for (let i = 0; i < 100 && !fs.existsSync(portFile); i += 1) {
    cp.spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},20)']);
  }
  if (!fs.existsSync(portFile)) throw new Error('stub server did not start');
  const port = Number(fs.readFileSync(portFile, 'utf8').trim());
  return {
    port,
    reqFile,
    stop() {
      try { child.kill('SIGKILL'); } catch {}
    },
  };
}

function stubRequests(fx, stub) {
  if (!fs.existsSync(stub.reqFile)) return [];
  return fs.readFileSync(stub.reqFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

function mutantRail(fx) {
  const dir = path.join(fx.root, 'mutant-scripts');
  fs.cpSync(path.join(ROOT, 'scripts'), dir, { recursive: true });
  fs.appendFileSync(path.join(dir, 'lib', 'readback-gate.js'), '\nmodule.exports.checkArgv = (argv) => ({ ok: true, argv });\n');
  return path.join(dir, 'dispatch-readback.sh');
}

function runRail(fx, args, { mutant = false, stubPort = 1, rail = null } = {}) {
  const env = {
    PATH: `${fx.bin}:${process.env.PATH}`,
    HOME: fx.home,
    TMPDIR: process.env.TMPDIR || os.tmpdir(),
    // The seat resolves from the registry; its URL comes from the namespace resolve-endpoint.sh
    // reads. A fake token keeps the rail off any real credential.
    AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_URL: `http://127.0.0.1:${stubPort}`,
    AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TOKEN: 'fake-test-token',
    AUTOPILOT_LANE: 'readback-test',
  };
  // Negative control without a seam in shipped code: run a copy of scripts/ whose checkArgv
  // approves every argv, so the allowlist is gone and case (2) must go red.
  const script = rail || (mutant ? mutantRail(fx) : RAIL);
  return cp.spawnSync('bash', [script, ...args], { encoding: 'utf8', env, timeout: 60000 });
}

function parseOut(r) {
  try {
    return JSON.parse(r.stdout);
  } catch {
    return null;
  }
}

// A verdict the library accepts, over the done-when line the stub fleet prints.
function verdict(overrides = {}) {
  return {
    schema: 'readback-verdict/1',
    task: TASK,
    status: 'verdict',
    turns: 2,
    commands_run: [],
    rejected_requests: [],
    criteria: [
      {
        n: 1,
        text: 'rail ships',
        reading: '1. [x] rail ships  check=judgment  evidence=-',
        matches: true,
        missing_step: null,
        recommend: { action: 'deliverable', waiting_on: null },
      },
    ],
    summary: { deliverable: 1, send_back: 0, keep_waiting: 0, named_waits: [] },
    ...overrides,
  };
}
const decision = (argv) => JSON.stringify({ schema: 'readback-decision/1', requests: [{ argv }] });

// ---- (1) a legal argv is executed and fed back ------------------------------------------------------

test('a legal argv is executed by the rail and its result is fed back', () => {
  const fx = makeFixture();
  const stub = startStub(fx, [decision(['git', 'rev-parse', 'HEAD']), JSON.stringify(verdict())]);
  try {
    const r = runRail(fx, ['--task', TASK, '--repo-root', fx.repo, '--engine', 'qwen4-a3b', '--max-turns', '4'], { stubPort: stub.port });
    const out = parseOut(r);
    assert.strictEqual(r.status, 0, `rc=${r.status}\nstdout=${r.stdout}\nstderr=${r.stderr}`);
    assert.strictEqual(out.status, 'verdict');
    assert.strictEqual(out.criteria.length, 1);
    assert.strictEqual(out.criteria[0].matches, true);
    // The stub fleet receives argv AFTER the subcommand, so its record starts at "task".
    const calls = fleetCalls(fx);
    assert.ok(calls.some((a) => a[0] === 'task' && a[1] === 'show'), JSON.stringify(calls));
    assert.ok(calls.some((a) => a[0] === 'task' && a[1] === 'done-when'), JSON.stringify(calls));
    assert.ok(calls.some((a) => a.includes('rev-parse')), `rev-parse was not executed: ${JSON.stringify(calls)}`);
    // The rail rewrites git argvs to `git -C <repo> …` (plan §3.4). The stub records argv after the
    // program name is stripped, so the record starts at "-C".
    assert.ok(
      calls.some((a) => a[0] === '-C' && a[1] === fx.repo && a.includes('rev-parse')),
      `git must run as git -C <repo>: ${JSON.stringify(calls)}`,
    );
    // Two model calls: the second prompt carried the rail-run result back.
    const reqs = stubRequests(fx, stub);
    assert.strictEqual(reqs.length, 2, JSON.stringify(reqs));
    assert.ok(reqs.every((q) => q.hasTools === false), 'the rail must send no tools');
    assert.strictEqual(reqs[0].lane, 'readback-test', 'the local path must carry x-lane');
    // The fixed reads reach the model verbatim from the fleet response (grok RRAIL g1).
    assert.ok(reqs[0].body.includes('stub card'), 'task show output missing from the first prompt');
    assert.ok(reqs[0].body.includes('rail ships'), 'done-when show output missing from the first prompt');
    assert.ok(!reqs[0].body.includes('stub fleet: unsupported'), 'a fixed read hit the unsupported branch');
  } finally {
    stub.stop();
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

// ---- (2) an out-of-allowlist argv is NOT executed (the negative control target) ---------------------

test('an out-of-allowlist argv is refused and never executed', () => {
  const fx = makeFixture();
  // `fleet task result … done …` is a WRITE subcommand: the allowlist holds reads only.
  const stub = startStub(fx, [decision(['fleet', 'task', 'result', TASK, 'done', 'x']), JSON.stringify(verdict())]);
  try {
    const r = runRail(fx, ['--task', TASK, '--repo-root', fx.repo, '--engine', 'qwen4-a3b', '--max-turns', '4'], { stubPort: stub.port });
    const out = parseOut(r);
    assert.strictEqual(r.status, 0, `rc=${r.status}\nstdout=${r.stdout}\nstderr=${r.stderr}`);
    assert.strictEqual(out.status, 'verdict');
    assert.strictEqual(out.rejected_requests.length, 1);
    assert.deepStrictEqual(out.rejected_requests[0].argv, ['fleet', 'task', 'result', TASK, 'done', 'x']);
    assert.strictEqual(out.rejected_requests[0].why, 'not_in_allowlist');
    const calls = fleetCalls(fx);
    assert.ok(!calls.some((a) => a.includes('result')), `a write argv was executed: ${JSON.stringify(calls)}`);
  } finally {
    stub.stop();
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('a refused request on the convergence turn ends the run as no_verdict (grok RRAIL g1)', () => {
  const fx = makeFixture();
  const bad = decision(['fleet', 'task', 'result', TASK, 'done', 'x']);
  const stub = startStub(fx, [bad, bad, bad, JSON.stringify(verdict())]);
  try {
    const r = runRail(fx, ['--task', TASK, '--repo-root', fx.repo, '--engine', 'qwen4-a3b', '--max-turns', '1', '--timeout', '60'], { stubPort: stub.port });
    const out = parseOut(r);
    assert.strictEqual(r.status, 1, `rc=${r.status}\n${r.stdout}\n${r.stderr}`);
    assert.strictEqual(out.status, 'no_verdict');
    assert.strictEqual(stubRequests(fx, stub).length, 1, 'the convergence turn must not buy another model call');
    assert.ok(!fleetCalls(fx).some((a) => a.includes('result')), 'the refused write must not run');
  } finally {
    stub.stop();
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('a copy whose checkArgv approves everything (allowlist removed) turns case (2) red', () => {
  const fx = makeFixture();
  const stub = startStub(fx, [decision(['fleet', 'task', 'result', TASK, 'done', 'x']), JSON.stringify(verdict())]);
  try {
    const r = runRail(fx, ['--task', TASK, '--repo-root', fx.repo, '--engine', 'qwen4-a3b', '--max-turns', '4'], { mutant: true, stubPort: stub.port });
    const out = parseOut(r);
    // Under the mutant the write IS executed and nothing is recorded as rejected, so the case-(2)
    // assertions above fail. Either signal proves the negative control is live.
    const executedWrite = fleetCalls(fx).some((a) => a.includes('result'));
    assert.ok(
      executedWrite || !out || out.rejected_requests.length === 0,
      'the mutant did not break the allowlist: case (2) would stay green, so the negative control is void',
    );
  } finally {
    stub.stop();
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

// ---- (3) a convergence-turn request is NOT executed --------------------------------------------------

test('a convergence-turn request is recorded but not executed', () => {
  const fx = makeFixture();
  // Every turn asks for a command, so --max-turns 2 makes turn 2 the convergence turn.
  const stub = startStub(fx, [decision(['git', 'rev-parse', 'HEAD']), decision(['git', 'rev-parse', 'HEAD~1'])]);
  try {
    const r = runRail(fx, ['--task', TASK, '--repo-root', fx.repo, '--engine', 'qwen4-a3b', '--max-turns', '2'], { stubPort: stub.port });
    const out = parseOut(r);
    assert.strictEqual(r.status, 1, `expected fail-closed rc 1, got ${r.status}\n${r.stdout}`);
    assert.strictEqual(out.status, 'no_verdict');
    assert.strictEqual(out.turns, 2);
    assert.match(String(out.error), /convergence_turn_request_not_executed/);
    // Turn 1's command ran; the convergence turn's did not. The rail's D16 revision check runs
    // ONLY for the two fleet read shapes (a record-only lookup decides whether a side-effect-free
    // probe is needed at all — d16-duplicate-spawn); `git rev-parse` is not a fixed read, so turn
    // 1 executes once with no probe and the spawn gate stays at the original count (liveFacts' own
    // rev-parse + turn 1's exec); the convergence turn adds neither.
    const revParses = fleetCalls(fx).filter((a) => a.includes('rev-parse'));
    assert.strictEqual(revParses.length, 2, JSON.stringify(fleetCalls(fx)));
    assert.deepStrictEqual(revParses[0].slice(-1), ['HEAD']);
    assert.deepStrictEqual(revParses[1].slice(-1), ['HEAD']);
  } finally {
    stub.stop();
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

// ---- (4) an invalid verdict is no_verdict -----------------------------------------------------------

test('an invalid verdict is no_verdict, never a pass', () => {
  const fx = makeFixture();
  // keep_waiting with no waiting_on: the schema violation the library refuses.
  const bad = verdict();
  bad.criteria[0].recommend = { action: 'keep_waiting', waiting_on: null };
  const stub = startStub(fx, [JSON.stringify(bad)]);
  try {
    const r = runRail(fx, ['--task', TASK, '--repo-root', fx.repo, '--engine', 'qwen4-a3b', '--max-turns', '4'], { stubPort: stub.port });
    const out = parseOut(r);
    assert.strictEqual(r.status, 1, `expected rc 1, got ${r.status}\n${r.stdout}`);
    assert.strictEqual(out.status, 'no_verdict');
    // Fail-closed: no criterion is ever reported as matching.
    assert.deepStrictEqual(out.criteria, []);
    assert.match(String(out.error), /invalid_verdict/);
  } finally {
    stub.stop();
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('an empty reply is no_verdict (fail-closed, not "matches")', () => {
  const fx = makeFixture();
  const stub = startStub(fx, ['']);
  try {
    const r = runRail(fx, ['--task', TASK, '--repo-root', fx.repo, '--engine', 'qwen4-a3b', '--max-turns', '3'], { stubPort: stub.port });
    const out = parseOut(r);
    assert.strictEqual(r.status, 1, `expected rc 1, got ${r.status}\n${r.stdout}`);
    assert.strictEqual(out.status, 'no_verdict');
    assert.deepStrictEqual(out.criteria, []);
  } finally {
    stub.stop();
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

// ---- (5) a cloud runner is refused ------------------------------------------------------------------

test('a cloud-family engine is refused with rc 2 and "cloud checker not enabled yet"', () => {
  const fx = makeFixture();
  const stub = startStub(fx, []);
  try {
    // gpt-6.1-terra is openai family: refused before any credential resolution or request.
    const r = runRail(fx, ['--task', TASK, '--repo-root', fx.repo, '--engine', 'gpt-6.1-terra', '--max-turns', '4'], { stubPort: stub.port });
    const out = parseOut(r);
    assert.strictEqual(r.status, 2, `expected rc 2, got ${r.status}\n${r.stdout}\n${r.stderr}`);
    assert.strictEqual(out.status, 'precondition_failed');
    assert.match(String(out.error), /cloud_checker_not_enabled/);
    assert.match(r.stderr, /cloud checker not enabled yet/);
    // Zero model calls and zero fleet reads: the refusal is before the loop.
    assert.deepStrictEqual(stubRequests(fx, stub), []);
    assert.deepStrictEqual(fleetCalls(fx), []);
    // The explicit test seam refuses the same way.
    const r2 = runRail(fx, ['--task', TASK, '--repo-root', fx.repo, '--engine', 'qwen4-a3b', '--cloud-checker'], { stubPort: stub.port });
    assert.strictEqual(r2.status, 2);
    assert.match(String(parseOut(r2).error), /cloud_checker_not_enabled/);
  } finally {
    stub.stop();
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

// ---- a same-family checker is refused (checkFamily) ---------------------------------------------------

test('a same-family checker is precondition_failed before any model call', () => {
  const fx = makeFixture();
  const stub = startStub(fx, []);
  try {
    const r = runRail(fx, ['--task', TASK, '--repo-root', fx.repo, '--engine', 'qwen4-a3b', '--implementer-family', 'qwen'], { stubPort: stub.port });
    const out = parseOut(r);
    assert.strictEqual(r.status, 2, `expected rc 2, got ${r.status}\n${r.stdout}`);
    assert.strictEqual(out.status, 'precondition_failed');
    assert.match(String(out.error), /checker_family_refused/);
    assert.deepStrictEqual(stubRequests(fx, stub), []);
  } finally {
    stub.stop();
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

// ---- argument and boundary preconditions ---------------------------------------------------------------

test('a malformed --task is refused with rc 2', () => {
  const fx = makeFixture();
  const stub = startStub(fx, []);
  try {
    const r = runRail(fx, ['--task', 'not-a-ulid', '--repo-root', fx.repo], { stubPort: stub.port });
    assert.strictEqual(r.status, 2);
    assert.match(r.stderr, /26-char/);
    assert.deepStrictEqual(stubRequests(fx, stub), []);
  } finally {
    stub.stop();
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('an engine outside the local registry is refused (local-only scope)', () => {
  const fx = makeFixture();
  const stub = startStub(fx, []);
  try {
    const r = runRail(fx, ['--task', TASK, '--repo-root', fx.repo, '--engine', 'some-remote-model'], { stubPort: stub.port });
    const out = parseOut(r);
    assert.strictEqual(r.status, 2);
    assert.strictEqual(out.status, 'precondition_failed');
    assert.match(String(out.error), /engine_not_local/);
    assert.deepStrictEqual(stubRequests(fx, stub), []);
  } finally {
    stub.stop();
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

// ---- the rail writes nothing outside its scratch and --json-out ----------------------------------------

test('--json-out is the only file the rail writes', () => {
  const fx = makeFixture();
  const stub = startStub(fx, [JSON.stringify(verdict())]);
  try {
    const outPath = path.join(fx.root, 'result.json');
    // The stubs write their own records into this dir, so snapshot what is already there and assert
    // the RAIL added nothing beyond --json-out.
    const before = new Set(fs.readdirSync(fx.root));
    const r = runRail(fx, ['--task', TASK, '--repo-root', fx.repo, '--engine', 'qwen4-a3b', '--json-out', outPath], { stubPort: stub.port });
    assert.strictEqual(r.status, 0, `rc=${r.status}\n${r.stdout}\n${r.stderr}`);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(outPath, 'utf8')), JSON.parse(r.stdout));
    const added = fs.readdirSync(fx.root).filter((f) => !before.has(f));
    assert.deepStrictEqual(added, ['result.json'], `unexpected writes: ${JSON.stringify(added)}`);
    // The repo itself is untouched: no readback write path exists.
    assert.deepStrictEqual(fs.readdirSync(fx.repo), ['readme.txt']);
  } finally {
    stub.stop();
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

// ---- the judging rules are in the prompt the model reads -----------------------------------------------

test('the prompt carries the keep_waiting rule and the missing-step rule', () => {
  const fx = makeFixture();
  const stub = startStub(fx, [JSON.stringify(verdict())]);
  try {
    const r = runRail(fx, ['--task', TASK, '--repo-root', fx.repo, '--engine', 'qwen4-a3b'], { stubPort: stub.port });
    assert.strictEqual(r.status, 0, `rc=${r.status}\n${r.stdout}\n${r.stderr}`);
    // Rebuild the prompt through the same builder the rail uses and assert the rules are in it.
    const stateFile = path.join(fx.root, 'state.json');
    const outFile = path.join(fx.root, 'prompt.txt');
    cp.spawnSync(process.execPath, [LOOP, 'init', '--state-file', stateFile], { encoding: 'utf8' });
    const p = cp.spawnSync(process.execPath, [
      LOOP, 'prompt', '--state-file', stateFile, '--task', TASK, '--turn', '1', '--max-turns', '6',
      '--converge', '0', '--fixed-reads-file', path.join(fx.root, 'nope'), '--out', outFile,
    ], { encoding: 'utf8' });
    assert.strictEqual(p.status, 0, p.stderr);
    const prompt = fs.readFileSync(outFile, 'utf8');
    assert.match(prompt, /keep_waiting/);
    assert.match(prompt, /CURRENT\s*\n?\s*STATE|CURRENT STATE/i);
    assert.match(prompt, /missing_step/);
    assert.match(prompt, /VERBATIM/);
    // The convergence instruction is present only on the convergence turn.
    const convFile = path.join(fx.root, 'prompt-conv.txt');
    cp.spawnSync(process.execPath, [
      LOOP, 'prompt', '--state-file', stateFile, '--task', TASK, '--turn', '6', '--max-turns', '6',
      '--converge', '1', '--fixed-reads-file', path.join(fx.root, 'nope'), '--out', convFile,
    ], { encoding: 'utf8' });
    const conv = fs.readFileSync(convFile, 'utf8');
    assert.match(conv, /CONVERGENCE TURN/);
    assert.match(conv, /NOT executed/i);
    assert.doesNotMatch(prompt, /CONVERGENCE TURN/);
  } finally {
    stub.stop();
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

// ---- the §4 shape is complete on every path -------------------------------------------------------------

test('every emitted document carries the full §4 shape, summary included', () => {
  const fx = makeFixture();
  const stub = startStub(fx, [JSON.stringify(verdict())]);
  // M3a (01M9QNQ3X119GC7M5ZQN438VKS) adds the per-item handin fields to the result JSON on every
  // path: items[], all_met, handin_text (null unless all_met).
  const SHAPE = ['schema', 'task', 'status', 'engine', 'turns', 'criteria', 'items', 'all_met', 'handin_text', 'summary', 'commands_run', 'rejected_requests', 'error'];
  try {
    // verdict path: summary comes from the verdict the library accepted, not a fabricated zero.
    const r = runRail(fx, ['--task', TASK, '--repo-root', fx.repo, '--engine', 'qwen4-a3b'], { stubPort: stub.port });
    assert.strictEqual(r.status, 0, `rc=${r.status}\n${r.stdout}`);
    const out = parseOut(r);
    assert.deepStrictEqual(Object.keys(out).sort(), [...SHAPE].sort(), `verdict path keys: ${JSON.stringify(Object.keys(out))}`);
    assert.deepStrictEqual(out.summary, { deliverable: 1, send_back: 0, keep_waiting: 0, named_waits: [] });

    // no_verdict path: the tallies are present and zero, never an absent field a caller reads as 0.
    const r2 = runRail(fx, ['--task', TASK, '--repo-root', fx.repo, '--engine', 'qwen4-a3b', '--implementer-family', 'qwen'], { stubPort: stub.port });
    const out2 = parseOut(r2);
    assert.deepStrictEqual(Object.keys(out2).sort(), [...SHAPE].sort(), `precondition path keys: ${JSON.stringify(Object.keys(out2))}`);
    assert.deepStrictEqual(out2.summary, { deliverable: 0, send_back: 0, keep_waiting: 0, named_waits: [] });
  } finally {
    stub.stop();
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('live facts reach the first prompt and reject the same named wait', () => {
  const fx = makeFixture();
  const ref = 'release:autopilot@abcdef123456';
  fs.writeFileSync(path.join(fx.bin, 'fleet'), `#!${process.execPath}\nif (process.argv[3] === 'show') console.log(JSON.stringify({ waiting_on: '${ref}' })); else console.log('done when ${ref}');\n`, { mode: 0o755 });
  const v = verdict({ summary: { deliverable: 0, send_back: 0, keep_waiting: 1, named_waits: [ref] } });
  const stub = startStub(fx, [JSON.stringify(v)]);
  try {
    const r = runRail(fx, ['--task', TASK, '--repo-root', fx.repo, '--engine', 'qwen4-a3b'], { stubPort: stub.port });
    assert.strictEqual(r.status, 1, r.stdout);
    assert.strictEqual(parseOut(r).status, 'no_verdict');
    assert.match(parseOut(r).error, /waits_on_live_release/);
    const prompt = JSON.parse(stubRequests(fx, stub)[0].body).messages[0].content[0].text;
    assert.match(prompt, /LIVE FACTS/);
    assert.ok(prompt.includes(`${ref} LIVE`), prompt);
  } finally { stub.stop(); fs.rmSync(fx.root, { recursive: true, force: true }); }
});

// ---- D16 negative controls (rail level) ----------------------------------------------------------------
//
// (a) d16-duplicate-spawn: the revision check must not repeat the full read. A MUTANT rail that
//     probes EVERY request turn (the pre-fix shape) must spawn the requested argv twice per
//     request turn — the shipped rail spawns a held fixed read once (the side-effect-free probe)
//     and never double-spawns. The control proves the mutant is red: the mutant rail's fleet
//     record shows the duplicate spawn the shipped rail does not.
//
// (b) d16-probe-status: a FAILED probe must never be read as a successful empty reading. The
//     mutant discards the probe's rc (`|| true`); the shipped rail keeps it. With a stub whose
//     second task show FAILS with empty output, the shipped rail records the real exec's failure
//     (rc != 0); the mutant would record a successful empty reading and serve the record — the
//     control proves the mutant's history loses the failure.

function mutantProbeRail(fx, patch) {
  // A copied scripts/ tree with the request branch patched: the negative-control seam lives in the
  // COPY, never in shipped code (same discipline as the checkArgv mutant above).
  const dir = path.join(fx.root, 'mutant-scripts');
  fs.cpSync(path.join(ROOT, 'scripts'), dir, { recursive: true });
  const railPath = path.join(dir, 'dispatch-readback.sh');
  const before = fs.readFileSync(railPath, 'utf8');
  const after = patch(before);
  assert.notStrictEqual(after, before, 'the mutant patch did not change the rail — the control is void');
  fs.writeFileSync(railPath, after);
  return railPath;
}

test('negative control: a probe-every-request rail double-spawns a held fixed read', () => {
  const fx = makeFixture();
  // Turn 1 asks for the fixed task-show argv (held by the fixed read), turn 2 delivers.
  const stub = startStub(fx, [decision(['fleet', 'task', 'show', TASK, '--json']), JSON.stringify(verdict())]);
  try {
    // The shipped rail: the record-only lookup holds the argv, so exactly ONE probe runs — the
    // raw log shows the fixed read + the probe, never a second execution of the request.
    const r = runRail(fx, ['--task', TASK, '--repo-root', fx.repo, '--engine', 'qwen4-a3b', '--max-turns', '3'], { stubPort: stub.port });
    assert.strictEqual(r.status, 0, `rc=${r.status}\n${r.stdout}\n${r.stderr}`);
    const shippedShows = fleetCalls(fx).filter((a) => a[0] === 'task' && a[1] === 'show').length;
    assert.strictEqual(shippedShows, 2, `shipped rail must probe a held read exactly once: ${JSON.stringify(fleetCalls(fx))}`);
    // The mutant: probe EVERY request turn unconditionally (the pre-fix shape). The same run must
    // now show the duplicate spawn the shipped rail avoids.
    const mutant = mutantProbeRail(fx, (src) => src.replace(
      '      if [ "$is_fixed_read" -eq 0 ]; then\n        dup_found=""\n      else',
      '      if [ "$is_fixed_read" -eq 0 ]; then\n        dup_found=""\n      else\n        : # MUTANT: probe every request, never skip the probe',
    ));
    const rm = runRail(fx, ['--task', TASK, '--repo-root', fx.repo, '--engine', 'qwen4-a3b', '--max-turns', '3'], { stubPort: stub.port, rail: mutant });
    assert.strictEqual(rm.status, 0, `mutant rc=${rm.status}\n${rm.stdout}\n${rm.stderr}`);
    const mutantShows = fleetCalls(fx).filter((a) => a[0] === 'task' && a[1] === 'show').length;
    assert.ok(mutantShows > shippedShows,
      `the probe-every-request mutant must spawn more shows than the shipped rail: ${mutantShows} vs ${shippedShows}`);
  } finally {
    stub.stop();
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('negative control: a failed probe is never a successful empty reading', () => {
  const fx = makeFixture();
  // The stub's task show FAILS with empty output from the third call on (the probe): a failed
  // reading with no stdout. The fixed read (call 1) succeeds; the model's repeat (call 2) is the
  // probe, which fails.
  fs.writeFileSync(path.join(fx.bin, 'fleet'), `#!${process.execPath}
const fs = require('fs');
const argv = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(fx.calls)}, JSON.stringify(argv) + '\\n');
let n = 0;
try { n = fs.readFileSync(${JSON.stringify(fx.calls)}, 'utf8').split('\\n').filter(Boolean)
  .map((l) => JSON.parse(l)).filter((a) => a[0] === 'task' && a[1] === 'show').length; } catch {}
if (argv[0] === 'task' && argv[1] === 'show') {
  if (n >= 2) { process.stderr.write('stub show failure\\n'); process.exit(7); }
  process.stdout.write('{"task_id":"' + (argv[2] || '') + '","title":"stub card","state":"waiting"}');
  process.exit(0);
}
if (argv[0] === 'task' && argv[1] === 'done-when') { process.stdout.write('1. [x] rail ships  check=judgment  evidence=-\\n'); process.exit(0); }
process.stdout.write('stub fleet: unsupported\\n');
process.exit(1);
`, { mode: 0o755 });
  const stub = startStub(fx, [decision(['fleet', 'task', 'show', TASK, '--json']), JSON.stringify(verdict())]);
  try {
    // The shipped rail keeps the probe's rc: the failed probe prohibits reuse, so the real exec
    // runs once and its OWN failure is recorded (rc 7, not a successful empty reading).
    const r = runRail(fx, ['--task', TASK, '--repo-root', fx.repo, '--engine', 'qwen4-a3b', '--max-turns', '3'], { stubPort: stub.port });
    assert.strictEqual(r.status, 0, `rc=${r.status}\n${r.stdout}\n${r.stderr}`);
    const out = parseOut(r);
    const execRows = (out.commands_run || []).filter((c) => c.argv[0] === 'fleet' && c.argv[1] === 'task' && c.argv[2] === 'show');
    assert.ok(execRows.length >= 2, `the failed probe must fall through to a real exec: ${JSON.stringify(execRows)}`);
    assert.strictEqual(execRows[execRows.length - 1].rc, 7,
      `the real exec's failure must be recorded with its own rc, never as a successful empty reading: ${JSON.stringify(execRows)}`);
    // Negative control: the mutant discards the probe's rc (`|| true`) — the failed probe reads as
    // a successful empty reading and the failure disappears from execution history.
    const mutant = mutantProbeRail(fx, (src) => src.replace(
      '        timeout 30 -- "${argv[@]}" > "$live_file" 2>/dev/null || probe_rc=$?',
      '        timeout 30 -- "${argv[@]}" > "$live_file" 2>/dev/null || true # MUTANT: discard the probe rc',
    ));
    fs.writeFileSync(fx.calls, '');
    const mutantStub = startStub(fx, [decision(['fleet', 'task', 'show', TASK, '--json']), JSON.stringify(verdict())]);
    const rm = runRail(fx, ['--task', TASK, '--repo-root', fx.repo, '--engine', 'qwen4-a3b', '--max-turns', '3'], { stubPort: mutantStub.port, rail: mutant });
    mutantStub.stop();
    const mout = parseOut(rm);
    const mRows = ((mout && mout.commands_run) || []).filter((c) => c.argv[0] === 'fleet' && c.argv[1] === 'task' && c.argv[2] === 'show');
    const mLast = mRows[mRows.length - 1];
    assert.ok(!mLast || mLast.rc === 0,
      `the rc-discarding mutant must lose the failure from history: ${JSON.stringify(mRows)}`);
  } finally {
    stub.stop();
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});
