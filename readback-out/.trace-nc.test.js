'use strict';

// Trace the negative-control test: dump the stub's reply files and the rail scratch on failure.
// This file is a COPY of scripts/tests/dispatch-readback.test.js with tracing added; it is run
// from readback-out/ and does not modify shipped code.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const ROOT = process.env.TRACE_ROOT || path.resolve(__dirname, '..', '..');
const RAIL = path.join(ROOT, 'scripts', 'dispatch-readback.sh');
const LOOP = path.join(ROOT, 'scripts', 'lib', 'readback-loop.js');
const TASK = '01M9RBGATX0000000000000000';

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'readback-rail-'));
  const bin = path.join(root, 'bin');
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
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

function fleetCalls(fx) {
  if (!fs.existsSync(fx.calls)) return [];
  return fs.readFileSync(fx.calls, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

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

const decision = (argv) => JSON.stringify({ schema: 'readback-decision/1', requests: [{ argv }] });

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
    error: null,
    ...overrides,
  };
}

function runRail(fx, args, { mutant = false, stubPort = 1, rail = null } = {}) {
  const env = {
    PATH: `${fx.bin}:${process.env.PATH}`,
    HOME: fx.home,
    TMPDIR: process.env.TMPDIR || os.tmpdir(),
    AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_URL: `http://127.0.0.1:${stubPort}`,
    AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TOKEN: 'fake-test-token',
    AUTOPILOT_LANE: 'readback-test',
  };
  const script = rail || RAIL;
  return cp.spawnSync('bash', [script, ...args], { encoding: 'utf8', env, timeout: 60000 });
}

function parseOut(r) {
  try {
    return JSON.parse(r.stdout);
  } catch {
    return null;
  }
}

test('trace: negative control env — turn1 held-read request, turn2 verdict', () => {
  const fx = makeFixture();
  const stub = startStub(fx, [decision(['fleet', 'task', 'show', TASK, '--json']), JSON.stringify(verdict())]);
  try {
    const r = runRail(fx, ['--task', TASK, '--repo-root', fx.repo, '--engine', 'qwen4-a3b', '--max-turns', '3'], { stubPort: stub.port });
    console.log('RAIL rc=' + r.status);
    console.log('RAIL stdout=' + r.stdout);
    console.log('RAIL stderr=' + r.stderr);
    const reqs = stubRequests(fx, stub);
    console.log('STUB request count=' + reqs.length);
    for (const q of reqs) console.log('REQ ' + JSON.stringify({ url: q.url, lane: q.lane, model: q.model, bodyLen: q.body.length }));
    const calls = fleetCalls(fx);
    console.log('EXEC calls=' + JSON.stringify(calls));
    // Also dump the rail scratch dir (reply files) — find it via the stub port? The scratch is a
    // mktemp dir; list recent dispatch-readback-* dirs instead.
    const tmp = process.env.TMPDIR || os.tmpdir();
    const dirs = fs.readdirSync(tmp).filter((d) => d.startsWith('dispatch-readback-'));
    for (const d of dirs.slice(-2)) {
      const scratch = path.join(tmp, d);
      try {
        const files = fs.readdirSync(scratch);
        console.log('SCRATCH ' + d + ' files=' + JSON.stringify(files));
        for (const f of files.filter((x) => x.startsWith('reply-'))) {
          console.log('REPLY ' + f + ' = ' + JSON.stringify(fs.readFileSync(path.join(scratch, f), 'utf8').slice(0, 300)));
        }
      } catch (e) {
        console.log('SCRATCH unreadable ' + d + ': ' + e.message);
      }
    }
    assert.strictEqual(r.status, 0, 'trace run');
  } finally {
    stub.stop();
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});