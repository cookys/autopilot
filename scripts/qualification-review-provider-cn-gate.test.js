#!/usr/bin/env node
'use strict';
require('../hooks/tests/isolate-self.js');
require('./lib/test-git-env'); // fixture repos must not run the account's global git config
// The HTTP/CLI adapter sends each case to a model operator, so the Chinese-model gate
// (01M83DHGJ4) must apply: restricted operator + unscanned/dirty payload is refused,
// and a payload with an internal marker never reaches the network.
const assert = require('assert');
const { spawnSync } = require('child_process');
const path = require('path');
const PROVIDER = path.join(__dirname, 'qualification-review-provider.js');

// The provider defaults the gate's source repo to this checkout; when its origin is on the repo allowlist (d-68d55b35)
// the gate waves MiniMax through and the provider would call the real endpoint. Pin a non-allowlisted source so the
// run is the same in any checkout and never touches the network.
const SRC = require('fs').mkdtempSync(path.join(require('os').tmpdir(), 'qrp-cn-run-src-'));
require('child_process').execFileSync('git', ['init', '-q', SRC]);
function run(env, content) {
  return spawnSync(process.execPath, [PROVIDER], {
    input: `${JSON.stringify({ role: 'reviewer', payload: { format: 'case_content', content } })}\n`,
    encoding: 'utf8',
    timeout: 30000,
    env: { PATH: process.env.PATH, HOME: process.env.HOME,  QRP_CN_SOURCE_REPO: SRC, QRP_TRANSPORT: 'http', QRP_PROMPT_MODE: 'reviewer', QRP_PROVIDER: 'zhipu', QRP_MODEL: 'glm-5.4', QRP_AUTH_TOKEN: 'x', AUTOPILOT_ACCOUNTS_DIR: path.join(require('os').tmpdir(), 'qrp-cn-gate-no-accounts'), ...env },
  });
}
const REMOTE = { QRP_BASE_URL: 'https://open.bigmodel.cn/api/anthropic' };
const LOCAL = { QRP_BASE_URL: 'http://127.0.0.1:9' };
const DIRTY = 'diff --git a/a.js b/a.js\n+// see /home/' + 'someone/projects/autopilot/secret and host <host>.internal\n';
let passed = 0;
function check(cond, msg) { assert.ok(cond, msg); passed += 1; }

const dirty = run({ ...REMOTE, QRP_CN_WORK_TIER: 'T1' }, DIRTY);
check(/cn_model_dispatch_barred zhipu restricted_operator_brief_scan/.test(dirty.stderr), `dirty payload to restricted operator is refused even when the tier is declared (got: ${dirty.stderr.slice(0, 200)})`);
const off = run({ ...REMOTE, AUTOPILOT_TEST_CN_GATE_OFF: '1', QRP_BASE_URL: 'http://127.0.0.1:9' }, DIRTY);
check(!/cn_model_dispatch_barred/.test(off.stderr), 'negative control: with the gate off the same payload is not refused (the pre-fix bypass)');
const local = run(LOCAL, DIRTY);
check(!/cn_model_dispatch_barred/.test(local.stderr), 'local gateway host stays allowed');
const clean = run(LOCAL, 'diff --git a/a.js b/a.js\n+const x = 1;\n');
check(!/cn_model_dispatch_barred/.test(clean.stderr), 'clean payload to a local gateway is not refused');
// Host-declared tier (PM 01M89N3DW6): clean payload to a restricted operator.
const CLEAN = 'diff --git a/a.js b/a.js\n+const x = 1;\n';
const noTier = run(REMOTE, CLEAN);
check(/cn_model_dispatch_barred/.test(noTier.stderr), `negative control: no QRP_CN_WORK_TIER is refused (got: ${noTier.stderr.slice(0, 160)})`);
// The provider declares its tier only through QRP_CN_WORK_TIER; an ambient
// AUTOPILOT_CN_WORK_TIER in a directly executed process must not authorize a
// cloud request (no QRP_ENDPOINT, no QRP_CN_WORK_TIER, cloud URL).
const ambientTierOnly = run({ ...REMOTE, AUTOPILOT_CN_WORK_TIER: 'T1' }, CLEAN);
check(/cn_model_dispatch_barred zhipu restricted_operator_not_public_source/.test(ambientTierOnly.stderr), `AUTOPILOT_CN_WORK_TIER without QRP_CN_WORK_TIER is still refused (got: ${ambientTierOnly.stderr.slice(0, 200)})`);
const t2 = run({ ...REMOTE, QRP_CN_WORK_TIER: 'T2' }, CLEAN);
check(/cn_model_dispatch_barred/.test(t2.stderr), 'negative control: T2 is refused');
const mmT1 = run({ QRP_BASE_URL: 'https://api.minimax.io/anthropic', QRP_PROVIDER: 'minimax', QRP_MODEL: 'MiniMax-M3', QRP_CN_WORK_TIER: 'T1' }, CLEAN);
check(/cn_model_dispatch_barred/.test(mmT1.stderr), `negative control: MiniMax with T1 is refused (got: ${mmT1.stderr.slice(0, 160)})`);
// The passing case is checked on the gate directly so the test never calls out to the network.
const fs = require('fs'); const os = require('os');
const gate = require('./lib/cn-model-dispatch-gate');
let rt, srcDir; const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'qrp-cn-test-'));
try {
  const TPL = 'Brief-Class: clean-sandbox\nTask: Review a small diff.\nInputs: None.\nOutput: Verdict.\nLimits: None.\n';
  srcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qrp-cn-src-')); const srcRepo = srcDir; require('child_process').execFileSync('git', ['init', '-q'], { cwd: srcRepo }); fs.writeFileSync(path.join(srcRepo, 'a.txt'), 'const peculiar = alpha beta gamma delta epsilon zeta eta theta iota kappa lambda;\n'); require('child_process').execFileSync('git', ['add', 'a.txt'], { cwd: srcRepo });
  rt = fs.mkdtempSync('/dev/shm/cn-gate-test-');
  const f = path.join(sandbox, 'case.txt'); fs.writeFileSync(f, TPL);
  const base = { runner: 'qrp-http', model: 'glm-5.4', endpoint: REMOTE.QRP_BASE_URL, cwd: sandbox, files: [f], sourceRepo: srcRepo, env: { XDG_RUNTIME_DIR: rt } };
  check(gate.check({ ...base, tier: 'T1' }).allowed === true, 'T1 declared by the host passes the gate for a clean payload');
  check(gate.check({ ...base, tier: '' }).allowed === false, 'negative control: an empty tier does not pass');
} finally { fs.rmSync(sandbox, { recursive: true, force: true }); if (rt) fs.rmSync(rt, { recursive: true, force: true }); if (srcDir) fs.rmSync(srcDir, { recursive: true, force: true }); }
// api.z.ai is Zhipu's international host: it must be classified as the restricted zhipu operator, not "unknown endpoint".
const zai = run({ QRP_BASE_URL: 'https://api.z.ai/api/anthropic', QRP_CN_WORK_TIER: 'T1' }, DIRTY);
check(/cn_model_dispatch_barred zhipu restricted_operator_brief_scan/.test(zai.stderr), `api.z.ai is a restricted zhipu endpoint and a dirty payload is scanned there (got: ${zai.stderr.slice(0, 160)})`);
const t1dirty = run({ ...REMOTE, QRP_CN_WORK_TIER: 'T1' }, DIRTY);
check(/cn_model_dispatch_barred/.test(t1dirty.stderr), 'T1 does not pass a payload with internal markers');

// ── QRP_ENDPOINT: named local endpoint exam ──────────────────────────────────
{
  const { spawn, execFileSync } = require('child_process');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qrp-endpoint-test-'));
  const serverFile = path.join(tmp, 'stub-server.js');
  const portFile = path.join(tmp, 'port');
  const reqFile = path.join(tmp, 'requests.jsonl');
  fs.writeFileSync(serverFile, `
const http = require('http');
const fs = require('fs');
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    fs.appendFileSync(process.env.QPR_STUB_REQ, body + '\\n');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      model: 'glm-5.4',
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: JSON.stringify({ verdict: 'pass', findings: [] }) }],
    }));
  });
});
server.listen(0, '127.0.0.1', () => fs.writeFileSync(process.env.QPR_STUB_PORT, String(server.address().port)));
`);
  const proc = spawn(process.execPath, [serverFile], {
    env: { ...process.env, QPR_STUB_PORT: portFile, QPR_STUB_REQ: reqFile },
    stdio: 'ignore',
  });
  try {
    for (let i = 0; i < 100 && !fs.existsSync(portFile); i += 1) {
      try { execFileSync('sleep', ['0.05']); } catch { /* keep polling */ }
    }
    const localUrl = `http://127.0.0.1:${fs.readFileSync(portFile, 'utf8').trim()}`;
    const ENDPOINT_DIFF = 'diff --git a/a.js b/a.js\n+const x = 1;\n';

    // Listed local name + private URL: request is sent, and the case body is raw
    // (no clean-sandbox wrapper) because the gate allows the local endpoint.
    const localOk = run({ QRP_BASE_URL: localUrl, QRP_ENDPOINT: 'glm_local' }, ENDPOINT_DIFF);
    check(localOk.status === 0, `local endpoint name + private URL is allowed (stderr: ${localOk.stderr.slice(0, 200)})`);
    check(fs.existsSync(reqFile) && fs.readFileSync(reqFile, 'utf8').includes('diff --git a/a.js b/a.js'), 'local endpoint request reached the local fake server');
    const sentBody = fs.readFileSync(reqFile, 'utf8');
    check(!sentBody.includes('Brief-Class: clean-sandbox'), 'local endpoint case is sent raw, without the clean-sandbox wrapper');
    const reqCountAfterLocal = sentBody.trim().split('\n').length;

    // Listed local name + cloud URL: refused by the gate even though the name is
    // listed, and no request reaches any server (ambient local endpoint URL is set
    // on purpose: the per-call URL binding must override it with the cloud URL).
    const cloudWithName = run({
      QRP_BASE_URL: REMOTE.QRP_BASE_URL,
      QRP_ENDPOINT: 'glm_local',
      AUTOPILOT_ENDPOINT_GLM_LOCAL_URL: localUrl,
    }, ENDPOINT_DIFF);
    check(cloudWithName.status !== 0 && /cn_model_dispatch_barred zhipu local_name_external_host/.test(cloudWithName.stderr),
      `local endpoint name + cloud URL is refused (stderr: ${cloudWithName.stderr.slice(0, 200)})`);
    const reqCountAfterCloud = fs.readFileSync(reqFile, 'utf8').trim().split('\n').length;
    check(reqCountAfterCloud === reqCountAfterLocal, 'refused local-name + cloud-URL case sends no request');

    // Negative control for the URL binding: without the per-call binding the same
    // listed name resolves the ambient local URL and gate.check allows it; with the
    // cloud URL bound for the call it refuses. Removing requirement 2 turns the
    // cloud-URL case above red.
    const gateBase = {
      runner: 'qrp-http', model: 'glm-5.4', endpoint: 'glm_local',
      cwd: os.tmpdir(), files: [],
      env: { ...process.env, AUTOPILOT_ENDPOINT_GLM_LOCAL_URL: localUrl },
    };
    check(gate.check(gateBase).allowed === true, 'negative control: without URL binding the ambient local URL would allow the name');
    const bound = gate.check({
      ...gateBase,
      env: { ...gateBase.env, AUTOPILOT_ENDPOINT_GLM_LOCAL_URL: REMOTE.QRP_BASE_URL },
    });
    check(bound.allowed === false && bound.cls === 'local_name_external_host', 'per-call cloud URL binding makes the listed name refuse');

    // Name not in localEndpoints: refused before any request.
    const unknownName = run({ QRP_BASE_URL: localUrl, QRP_ENDPOINT: 'not_a_local_endpoint' }, ENDPOINT_DIFF);
    check(unknownName.status !== 0 && /QRP_ENDPOINT 'not_a_local_endpoint' is not listed/.test(unknownName.stderr),
      `unlisted QRP_ENDPOINT is refused (stderr: ${unknownName.stderr.slice(0, 200)})`);
    const reqCountAfterUnknown = fs.readFileSync(reqFile, 'utf8').trim().split('\n').length;
    check(reqCountAfterUnknown === reqCountAfterLocal, 'unlisted endpoint name sends no request');

    // Only a cloud URL, no name: original gate refusal message is unchanged.
    const cloudOnly = run({ QRP_BASE_URL: REMOTE.QRP_BASE_URL }, ENDPOINT_DIFF);
    check(/cn_model_dispatch_barred zhipu restricted_operator_not_public_source/.test(cloudOnly.stderr),
      `cloud URL without QRP_ENDPOINT still returns the original refusal (stderr: ${cloudOnly.stderr.slice(0, 200)})`);

    // CLI transport: QRP_ENDPOINT only supports claude and requires ANTHROPIC_BASE_URL.
    const cliKind = run({
      QRP_TRANSPORT: 'cli', QRP_CLI_KIND: 'codex', QRP_CLI_BIN: '/bin/false',
      QRP_ENDPOINT: 'glm_local', ANTHROPIC_BASE_URL: localUrl,
    }, ENDPOINT_DIFF);
    check(cliKind.status !== 0 && /QRP_ENDPOINT applies to QRP_TRANSPORT=cli only with QRP_CLI_KIND=claude/.test(cliKind.stderr),
      `QRP_ENDPOINT cli refuses non-claude kinds (stderr: ${cliKind.stderr.slice(0, 200)})`);
    const cliMissingUrl = run({
      QRP_TRANSPORT: 'cli', QRP_CLI_KIND: 'claude', QRP_CLI_BIN: '/bin/false',
      QRP_ENDPOINT: 'glm_local', ANTHROPIC_BASE_URL: '',
    }, ENDPOINT_DIFF);
    check(cliMissingUrl.status !== 0 && /QRP_ENDPOINT with QRP_TRANSPORT=cli requires ANTHROPIC_BASE_URL/.test(cliMissingUrl.stderr),
      `QRP_ENDPOINT cli claude requires ANTHROPIC_BASE_URL (stderr: ${cliMissingUrl.stderr.slice(0, 200)})`);
  } finally {
    proc.kill();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
console.log(`PASS [qualification-review-provider-cn-gate] ${passed} assertions`);
