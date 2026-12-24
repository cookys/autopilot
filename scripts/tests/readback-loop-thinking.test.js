'use strict';
require('../../hooks/tests/isolate-self.js');

// Tests for the thinking-model truncation path in scripts/lib/readback-loop.js (call-model) and the
// terminal error it drives in scripts/dispatch-readback.sh — Fleet-Task
// 01M9QYW4XSG9YYVZ8RDM9Q79Y0.
//
// The bug: postMessages sent max_tokens 4096; a thinking model (qwen 27b) spent the whole budget on
// thinking blocks and answered stop_reason=max_tokens with a thinking-only content. extractText
// returned '' and the rail labelled the run unparseable_reply — the model DID answer, the reply was
// truncated, and the label sent the reader at the wrong fault.
//
// Pinned here:
//   (1) the request's max_tokens defaults to 16384 (AUTOPILOT_READBACK_MAX_TOKENS unset);
//   (2) call-model exits NON-ZERO on a thinking-only stop_reason=max_tokens reply, stderr names
//       reply_truncated_in_thinking with the usage output_tokens, and the --out reply file is NOT
//       written (the rail must not read an empty file back as unparseable);
//   (3) the rail turns that stderr into a terminal no_verdict error naming reply_truncated_in_thinking
//       — never unparseable_reply.
//
// Negative control (N1): revert the call-model guard (write extractText(body) unconditionally, the
// pre-fix shape) — case (2) must go red: rc 0 and an empty reply file instead of the named failure.
// The mutant is built here by textual revert against the pristine source; no seam in shipped code.
// Negative control (N2): revert the qwen-local request parameters to the old defaults; the
// gateway rejects the resulting excessive max_tokens and the qwen-local request case fails.
//
// Run: timeout 120 node scripts/tests/readback-loop-thinking.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const LOOP = path.join(ROOT, 'scripts', 'lib', 'readback-loop.js');
const RAIL = path.join(ROOT, 'scripts', 'dispatch-readback.sh');
const TASK = '01M9RBGATX0000000000000000'; // 26 chars, fleet ULID alphabet, never a real id
const DEFAULT_MAX_TOKENS = 16384;

// ---- a stub /v1/messages server (own process: the rail blocks on spawnSync) ------------------------

// reply = the assistant message body the server answers with (verbatim JSON). Every request is
// recorded so the test can assert what the rail SENT (max_tokens) as well as what came back.
function startStub(fx, reply, mode = '') {
  const portFile = path.join(fx.rec, 'stub.port');
  const reqFile = path.join(fx.rec, 'stub-requests.jsonl');
  const replyFile = path.join(fx.rec, 'stub-reply.json');
  fs.rmSync(portFile, { force: true }); // a second stub on one fixture must not read the first one's port
  fs.writeFileSync(replyFile, JSON.stringify(reply));
  const server = path.join(fx.rec, 'stub-server.js');
  fs.writeFileSync(
    server,
    `'use strict';
const http = require('http'), fs = require('fs');
const [replyFile, portFile, reqFile, mode] = process.argv.slice(2);
const reply = JSON.parse(fs.readFileSync(replyFile, 'utf8'));
const srv = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    let parsed = null;
    try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
    fs.appendFileSync(reqFile, JSON.stringify({
      url: req.url, lane: req.headers['x-lane'] || null, model: parsed && parsed.model,
      max_tokens: parsed && parsed.max_tokens, output_config: parsed && parsed.output_config,
    }) + '\\n');
    if (mode === 'boundary') { res.writeHead(400); return res.end(reply.error); }
    if (mode === 'error' || (mode === 'limits' &&
        (parsed.max_tokens > 8192 || parsed.output_config?.effort !== 'medium'))) {
      res.writeHead(400, { 'content-type': 'text/plain' });
      return res.end('backend rejected request: sk-secret123\\nsecond line');
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(reply));
  });
});
srv.listen(0, '127.0.0.1', () => { fs.writeFileSync(portFile, String(srv.address().port)); });
`,
  );
  const child = cp.spawn(process.execPath, [server, replyFile, portFile, reqFile, mode], {
    stdio: 'ignore',
    timeout: 30000,
  });
  for (let i = 0; i < 100 && !fs.existsSync(portFile); i += 1) {
    cp.spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},20)'], { timeout: 5000 });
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

// ---- fixtures -------------------------------------------------------------------------------------

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'readback-thinking-'));
  const bin = path.join(root, 'bin');
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  // The stubs' own records live OUTSIDE fx.root so a "--json-out is the only file the rail writes"
  // snapshot of fx.root is not polluted by them.
  const rec = path.join(root, 'records');
  for (const d of [bin, home, repo, rec]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(repo, 'readme.txt'), 'fixture\n');

  const calls = path.join(rec, 'exec-calls.jsonl');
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

function railEnv(fx, stubPort, envExtra = {}) {
  return {
    PATH: `${fx.bin}:${process.env.PATH}`,
    HOME: fx.home,
    TMPDIR: process.env.TMPDIR || os.tmpdir(),
    // The seat resolves from the registry; its URL comes from the namespace resolve-endpoint.sh
    // reads. A fake token keeps the rail off any real credential.
    AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_URL: `http://127.0.0.1:${stubPort}`,
    AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TOKEN: 'fake-test-token',
    AUTOPILOT_LANE: 'readback-thinking-test',
    ...envExtra,
  };
}

function parseOut(r) {
  try {
    return JSON.parse(r.stdout);
  } catch {
    return null;
  }
}

// The reply shape a thinking model returns when it truncates inside its thinking blocks:
// stop_reason=max_tokens, content carries ONLY thinking blocks, usage.output_tokens == the budget.
function thinkingTruncationReply({ budget }) {
  return {
    id: 'stub-message',
    type: 'message',
    role: 'assistant',
    model: 'qwen4-a3b',
    content: [{ type: 'thinking', thinking: 'Let me think about the done-when items…' }],
    stop_reason: 'max_tokens',
    usage: { input_tokens: 1200, output_tokens: budget },
  };
}

test('qwen-local uses gateway-compatible effort and token budget', () => {
  const fx = makeFixture();
  const promptFile = path.join(fx.root, 'prompt.txt');
  fs.writeFileSync(promptFile, 'check');
  const stub = startStub(fx, { content: [{ type: 'text', text: 'ok' }] }, 'limits');
  try {
    const r = cp.spawnSync(process.execPath, [LOOP, 'call-model', '--state-file', path.join(fx.root, 'state'),
      '--base-url', `http://127.0.0.1:${stub.port}`, '--model', 'qwen-local',
      '--prompt-file', promptFile, '--out', path.join(fx.root, 'reply')],
    { encoding: 'utf8', env: railEnv(fx, stub.port), timeout: 30000 });
    assert.strictEqual(r.status, 0, r.stderr);
    const request = stubRequests(fx, stub)[0];
    assert.strictEqual(request.max_tokens, 8192);
    assert.strictEqual(request.output_config.effort, 'medium');
  } finally { stub.stop(); fs.rmSync(fx.root, { recursive: true, force: true }); }
});

test('negative control: old qwen-local parameters are rejected by the gateway', () => {
  const fx = makeFixture();
  const src = fs.readFileSync(LOOP, 'utf8');
  const oldFallback = "const fallback = model === 'qwen-local' ? 8192 : DEFAULT_MAX_TOKENS;";
  const oldConfig = "    ...(model === 'qwen-local' ? { output_config: { effort: 'medium' } } : {}),\n";
  assert.ok(src.includes(oldFallback) && src.includes(oldConfig), 'N2 injection points missing');
  const mutant = src.replace(oldFallback, 'const fallback = DEFAULT_MAX_TOKENS;').replace(oldConfig, '');
  const mutLoop = path.join(fx.root, 'mutant.js');
  fs.writeFileSync(mutLoop, mutant);
  const promptFile = path.join(fx.root, 'prompt.txt');
  fs.writeFileSync(promptFile, 'check');
  const stub = startStub(fx, {}, 'limits');
  try {
    const r = cp.spawnSync(process.execPath, [mutLoop, 'call-model', '--state-file', path.join(fx.root, 'state'),
      '--base-url', `http://127.0.0.1:${stub.port}`, '--model', 'qwen-local',
      '--prompt-file', promptFile, '--out', path.join(fx.root, 'reply')],
    { encoding: 'utf8', env: railEnv(fx, stub.port), timeout: 30000 });
    const request = stubRequests(fx, stub)[0];
    assert.strictEqual(request.max_tokens, DEFAULT_MAX_TOKENS);
    assert.strictEqual(request.output_config, undefined);
    assert.notStrictEqual(r.status, 0);
    assert.match(r.stderr, /HTTP 400/);
  } finally { stub.stop(); fs.rmSync(fx.root, { recursive: true, force: true }); }
});

test('gateway errors include status and redacted first response line', () => {
  const fx = makeFixture();
  const promptFile = path.join(fx.root, 'prompt.txt');
  fs.writeFileSync(promptFile, 'check');
  const stub = startStub(fx, {}, 'error');
  try {
    const r = cp.spawnSync(process.execPath, [LOOP, 'call-model', '--state-file', path.join(fx.root, 'state'),
      '--base-url', `http://127.0.0.1:${stub.port}`, '--model', 'qwen-local',
      '--prompt-file', promptFile, '--out', path.join(fx.root, 'reply')],
    { encoding: 'utf8', env: railEnv(fx, stub.port), timeout: 30000 });
    assert.notStrictEqual(r.status, 0);
    assert.match(r.stderr, /HTTP 400: backend rejected request: \[REDACTED\]/);
    assert.doesNotMatch(r.stderr, /sk-secret123|second line/);
  } finally { stub.stop(); fs.rmSync(fx.root, { recursive: true, force: true }); }
});

test('gateway error redacts a token crossing the 1024 character boundary', () => {
  const fx = makeFixture();
  const token = 'boundary-sensitive-token';
  const promptFile = path.join(fx.root, 'prompt.txt');
  fs.writeFileSync(promptFile, 'check');
  const stub = startStub(fx, { error: 'x'.repeat(1018) + token + ' suffix' }, 'boundary');
  try {
    const r = cp.spawnSync(process.execPath, [LOOP, 'call-model', '--state-file', path.join(fx.root, 'state'),
      '--base-url', `http://127.0.0.1:${stub.port}`, '--model', 'qwen-local', '--token-env', 'TEST_BOUNDARY_TOKEN',
      '--prompt-file', promptFile, '--out', path.join(fx.root, 'reply')],
    { encoding: 'utf8', env: railEnv(fx, stub.port, { TEST_BOUNDARY_TOKEN: token }), timeout: 30000 });
    assert.notStrictEqual(r.status, 0);
    assert.match(r.stderr, /HTTP 400/);
    assert.ok(!r.stderr.includes(token.slice(0, 6)), 'partial token leaked');
  } finally { stub.stop(); fs.rmSync(fx.root, { recursive: true, force: true }); }
});

// ---- (1) the request's max_tokens defaults to 16384 ------------------------------------------------

test('call-model sends max_tokens 16384 by default and honours AUTOPILOT_READBACK_MAX_TOKENS', () => {
  const fx = makeFixture();
  const stateFile = path.join(fx.root, 'state.json');
  const promptFile = path.join(fx.root, 'prompt.txt');
  fs.writeFileSync(promptFile, 'reply with one JSON object\n');
  cp.spawnSync(process.execPath, [LOOP, 'init', '--state-file', stateFile], { timeout: 10000 });
  // A plain end_turn text reply: case (1) is about the SENT request shape, not the failure path
  // (that is case (2)); the call must succeed so the recorded request is the only subject.
  const okReply = {
    id: 'stub-message', type: 'message', role: 'assistant', model: 'qwen4-a3b',
    content: [{ type: 'text', text: '{"schema":"readback-decision/1","requests":[{"argv":["git","rev-parse","HEAD"]}]}' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 1200, output_tokens: 64 },
  };
  try {
    // Default: the recorded request carries 16384.
    const stub = startStub(fx, okReply);
    try {
      const out = path.join(fx.root, 'reply-default.txt');
      const r = cp.spawnSync(
        process.execPath,
        [LOOP, 'call-model', '--state-file', stateFile, '--base-url', `http://127.0.0.1:${stub.port}`,
         '--model', 'qwen4-a3b', '--lane', 'readback-thinking-test', '--task', TASK, '--turn', '1',
         '--token-env', '', '--prompt-file', promptFile, '--out', out],
        { encoding: 'utf8', env: railEnv(fx, stub.port), timeout: 30000 },
      );
      assert.strictEqual(r.status, 0, `rc=${r.status}\nstderr=${r.stderr}`);
      const reqs = stubRequests(fx, stub);
      assert.strictEqual(reqs.length, 1, JSON.stringify(reqs));
      assert.strictEqual(reqs[0].max_tokens, DEFAULT_MAX_TOKENS, `default max_tokens: ${JSON.stringify(reqs[0])}`);
    } finally {
      stub.stop();
    }

    // Override: AUTOPILOT_READBACK_MAX_TOKENS reaches the request. A second stub on the same fixture
    // appends to stub-requests.jsonl; the LAST recorded request is this run's.
    const stub2 = startStub(fx, okReply);
    try {
      const out2 = path.join(fx.root, 'reply-override.txt');
      const r2 = cp.spawnSync(
        process.execPath,
        [LOOP, 'call-model', '--state-file', stateFile, '--base-url', `http://127.0.0.1:${stub2.port}`,
         '--model', 'qwen4-a3b', '--lane', 'readback-thinking-test', '--task', TASK, '--turn', '1',
         '--token-env', '', '--prompt-file', promptFile, '--out', out2],
        { encoding: 'utf8', env: railEnv(fx, stub2.port, { AUTOPILOT_READBACK_MAX_TOKENS: '32000' }), timeout: 30000 },
      );
      assert.strictEqual(r2.status, 0, `override rc=${r2.status}\nstderr=${r2.stderr}`);
      const reqs = stubRequests(fx, stub2);
      assert.strictEqual(reqs[reqs.length - 1].max_tokens, 32000, 'the env override must reach the request');
    } finally {
      stub2.stop();
    }
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

// ---- (2) call-model fails non-zero with the named reason --------------------------------------------

test('a thinking-only stop_reason=max_tokens reply fails call-model with reply_truncated_in_thinking', () => {
  const fx = makeFixture();
  const stateFile = path.join(fx.root, 'state.json');
  const promptFile = path.join(fx.root, 'prompt.txt');
  fs.writeFileSync(promptFile, 'reply with one JSON object\n');
  cp.spawnSync(process.execPath, [LOOP, 'init', '--state-file', stateFile], { timeout: 10000 });
  const replyFile = path.join(fx.root, 'reply.txt');
  const stub = startStub(fx, thinkingTruncationReply({ budget: 4096 }));
  try {
    const r = cp.spawnSync(
      process.execPath,
      [LOOP, 'call-model', '--state-file', stateFile, '--base-url', `http://127.0.0.1:${stub.port}`,
       '--model', 'qwen4-a3b', '--lane', 'readback-thinking-test', '--task', TASK, '--turn', '1',
       '--token-env', '', '--prompt-file', promptFile, '--out', replyFile],
      { encoding: 'utf8', env: railEnv(fx, stub.port), timeout: 30000 },
    );
    assert.notStrictEqual(r.status, 0, `call-model must fail non-zero on a truncated-in-thinking reply; rc=${r.status}\nstdout=${r.stdout}\nstderr=${r.stderr}`);
    assert.match(r.stderr, /reply_truncated_in_thinking/);
    // The reason carries the usage numbers so an operator can see the budget was consumed by thinking.
    assert.match(r.stderr, /output_tokens=4096/);
    assert.match(r.stderr, /budget=16384/);
    // No empty reply file: the decide step must never read '' back as unparseable_reply.
    assert.ok(!fs.existsSync(replyFile), 'the truncated reply must not be written as an empty --out file');
  } finally {
    stub.stop();
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('a text-bearing reply still succeeds even when stop_reason is max_tokens (no false failure)', () => {
  // The guard fires ONLY when there is no text: a model that emitted text and then hit the cap is
  // still answered (the rail's decide step judges the text; a truncated verdict fails as invalid,
  // never as truncated-in-thinking).
  const fx = makeFixture();
  const stateFile = path.join(fx.root, 'state.json');
  const promptFile = path.join(fx.root, 'prompt.txt');
  fs.writeFileSync(promptFile, 'reply with one JSON object\n');
  cp.spawnSync(process.execPath, [LOOP, 'init', '--state-file', stateFile], { timeout: 10000 });
  const replyFile = path.join(fx.root, 'reply.txt');
  const stub = startStub(fx, {
    id: 'stub-message', type: 'message', role: 'assistant', model: 'qwen4-a3b',
    content: [{ type: 'text', text: '{"schema":"readback-decision/1","requests":[{"argv":["git","rev-parse","HEAD"]}]}' }],
    stop_reason: 'max_tokens',
    usage: { input_tokens: 1200, output_tokens: 4096 },
  });
  try {
    const r = cp.spawnSync(
      process.execPath,
      [LOOP, 'call-model', '--state-file', stateFile, '--base-url', `http://127.0.0.1:${stub.port}`,
       '--model', 'qwen4-a3b', '--lane', 'readback-thinking-test', '--task', TASK, '--turn', '1',
       '--token-env', '', '--prompt-file', promptFile, '--out', replyFile],
      { encoding: 'utf8', env: railEnv(fx, stub.port), timeout: 30000 },
    );
    assert.strictEqual(r.status, 0, `rc=${r.status}\nstderr=${r.stderr}`);
    assert.ok(fs.existsSync(replyFile), 'the text reply must be written');
    assert.match(fs.readFileSync(replyFile, 'utf8'), /readback-decision\/1/);
  } finally {
    stub.stop();
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

// ---- (3) the rail's terminal error names the truncation, never unparseable_reply --------------------

test('the rail ends no_verdict with reply_truncated_in_thinking, not unparseable_reply', () => {
  const fx = makeFixture();
  const stub = startStub(fx, thinkingTruncationReply({ budget: 4096 }));
  try {
    const r = cp.spawnSync(
      'bash',
      [RAIL, '--task', TASK, '--repo-root', fx.repo, '--engine', 'qwen4-a3b', '--max-turns', '3', '--timeout', '60'],
      { encoding: 'utf8', env: railEnv(fx, stub.port), timeout: 90000 },
    );
    const out = parseOut(r);
    assert.strictEqual(r.status, 1, `expected fail-closed rc 1, got ${r.status}\nstdout=${r.stdout}\nstderr=${r.stderr}`);
    assert.strictEqual(out.status, 'no_verdict');
    // The named reason is the terminal error. unparseable_reply was the pre-fix label for this
    // exact reply shape (empty text) and must not come back.
    assert.match(String(out.error), /reply_truncated_in_thinking/, `error: ${out && out.error}`);
    assert.doesNotMatch(String(out.error), /unparseable_reply/, `error mislabelled: ${out && out.error}`);
    assert.match(String(out.error), /output_tokens=4096/, `error must carry the usage: ${out && out.error}`);
    // Exactly one model call: the truncated turn ends the run, it does not buy another turn.
    assert.strictEqual(stubRequests(fx, stub).length, 1, JSON.stringify(stubRequests(fx, stub)));
  } finally {
    stub.stop();
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

// ---- negative control (N1): the pre-fix call-model shape turns case (2) red --------------------------

test('negative control: reverting the truncation guard makes case (2) red (rc 0 + empty reply)', () => {
  const fx = makeFixture();
  // Textual revert of the guard against the pristine source: the .then body writes extractText(body)
  // unconditionally again (the pre-fix shape). The injection point is asserted, so a refactor that
  // moves the guard turns THIS test red instead of silently voiding the control.
  const src = fs.readFileSync(LOOP, 'utf8');
  const guardStart = src.indexOf('      const text = extractText(body);');
  const guardEnd = src.indexOf('      fs.writeFileSync(argFile(argv, \'out\'), text);');
  assert.ok(guardStart !== -1 && guardEnd !== -1 && guardEnd > guardStart, 'call-model guard injection point missing');
  const reverted = `${src.slice(0, guardStart)}      fs.writeFileSync(argFile(argv, 'out'), extractText(body));\n${src.slice(guardEnd + '      fs.writeFileSync(argFile(argv, \'out\'), text);'.length)}`;
  assert.ok(!reverted.includes('reply_truncated_in_thinking'), 'the revert did not remove the guard');
  const mutDir = path.join(fx.root, 'mutant-lib');
  fs.mkdirSync(mutDir, { recursive: true });
  const mutLoop = path.join(mutDir, 'readback-loop.js');
  fs.writeFileSync(mutLoop, reverted);

  const stateFile = path.join(fx.root, 'state.json');
  const promptFile = path.join(fx.root, 'prompt.txt');
  fs.writeFileSync(promptFile, 'reply with one JSON object\n');
  cp.spawnSync(process.execPath, [LOOP, 'init', '--state-file', stateFile], { timeout: 10000 });
  const replyFile = path.join(fx.root, 'reply.txt');
  const stub = startStub(fx, thinkingTruncationReply({ budget: 4096 }));
  try {
    const r = cp.spawnSync(
      process.execPath,
      [mutLoop, 'call-model', '--state-file', stateFile, '--base-url', `http://127.0.0.1:${stub.port}`,
       '--model', 'qwen4-a3b', '--lane', 'readback-thinking-test', '--task', TASK, '--turn', '1',
       '--token-env', '', '--prompt-file', promptFile, '--out', replyFile],
      { encoding: 'utf8', env: railEnv(fx, stub.port), timeout: 30000 },
    );
    // Under the mutant the case-(2) assertions FAIL: rc 0 and an empty reply file the decide step
    // would read back as unparseable. Either signal proves the guard is what makes case (2) pass.
    const case2WouldFail = r.status === 0 || fs.existsSync(replyFile);
    assert.ok(
      case2WouldFail,
      `the mutant did not break the guard: case (2) would stay green, so the negative control is void (rc=${r.status}, replyFile=${fs.existsSync(replyFile)})`,
    );
  } finally {
    stub.stop();
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});
