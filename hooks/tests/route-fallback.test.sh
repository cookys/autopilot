#!/usr/bin/env bash
# route-fallback.js: local down falls through to sonnet with Route-Fallback; local up stays local.
. "$(dirname "$0")/lib.sh"
export REPO_ROOT

node <<'JS'
const assert = require('assert');
const { spawn } = require('child_process');
const {
  pick, CHAINS, parseHarnessQuota, harnessAvailable, probeLocal, escalationDecision, briefFacts, advise,
} = require(process.env.REPO_ROOT + '/scripts/lib/route-fallback.js');

const down = { glm: false, local: false, sonnet: true, astra: true, neon: true };
const up = { glm: true, local: true, sonnet: true, astra: true, neon: true };
const fell = pick(CHAINS.implementation, (engine) => down[engine]);
assert.notStrictEqual(fell.engine, 'glm', 'negative: local down must not keep glm');
assert.strictEqual(fell.engine, 'sonnet');
assert.match(fell.line, /^Route-Fallback: glm unavailable; using sonnet$/);

const stayed = pick(CHAINS.implementation, (engine) => up[engine]);
assert.strictEqual(stayed.engine, 'glm');
assert.strictEqual(stayed.line, null);

const boom = pick(CHAINS.research, () => { throw new Error('probe down'); });
assert.strictEqual(boom.engine, null);
assert.ok(boom.error);

const text = [
  'MEMBER  x',
  'HARNESS  ALIAS  POOL  COURIER  5H  7D RESET  AGE/STATUS',
  'agy agy-example gemini example-host/seat 15% 40% 1h 10s',
  'codex codex-example - example-host/seat - 90% 6d 10s STALE',
  'agyclaude agyclaude-example claude_gpt example-host/seat 10% 5% - 10s',
  '',
].join('\n');
const rows = parseHarnessQuota(text);
assert.strictEqual(harnessAvailable(rows, 'agy'), true);
assert.strictEqual(harnessAvailable(rows, 'codex'), false);
assert.strictEqual(harnessAvailable(rows, 'claude'), true);

const weekFull = parseHarnessQuota([
  'HARNESS  ALIAS  POOL  COURIER  5H  7D RESET  AGE/STATUS',
  'agy agy-example gemini example-host/seat 10% 100% 1h 10s',
  '',
].join('\n'));
assert.strictEqual(harnessAvailable(weekFull, 'agy'), false, 'negative: 7D exhausted is unavailable even when 5H has room');

const dashFive = parseHarnessQuota([
  'HARNESS  ALIAS  POOL  COURIER  5H  7D RESET  AGE/STATUS',
  'codex codex-example - example-host/seat - 40% 6d 10s',
  '',
].join('\n'));
assert.strictEqual(harnessAvailable(dashFive, 'codex'), true, '5H missing still falls back to 7D');

const blankEscalation = 'Type: review\nEscalation:\nDo the review.';
assert.strictEqual(escalationDecision(blankEscalation, 'astra').needed, true, 'negative: empty Escalation line is not a signal');
const sameLine = 'Type: review\nEscalation: permissions gate\nDo the review.';
assert.strictEqual(escalationDecision(sameLine, 'astra').needed, false);

assert.strictEqual(briefFacts('Type: operations\nDo the patrol.').typeId, 'ops');
assert.strictEqual(escalationDecision('Type: operations\nDo the patrol.', 'astra').needed, true, 'negative: operations above sonnet needs Escalation');

const serverSrc = [
  "const http=require('http');",
  "const s=http.createServer((req,res)=>{res.writeHead(req.url==='/v1/models'?200:404);res.end('{}');});",
  "s.listen(0,'127.0.0.1',()=>process.stdout.write(String(s.address().port)+'\\n'));",
].join('');
(async () => {
  const child = spawn(process.execPath, ['-e', serverSrc], { stdio: ['ignore', 'pipe', 'inherit'] });
  const port = await new Promise((resolve, reject) => {
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      const line = buf.split('\n')[0];
      if (/^\d+$/.test(line)) resolve(Number(line));
    });
    child.on('exit', () => reject(new Error('local models server exited before listening')));
  });
  try {
    const live = probeLocal({ AUTOPILOT_LOCAL_LLM_BASES: `http://127.0.0.1:${port}` }, 2000);
    assert.strictEqual(live, true, 'unstubbed probe sees a local /v1/models');
    const closed = probeLocal({ AUTOPILOT_LOCAL_LLM_BASES: 'http://127.0.0.1:9' }, 2000);
    assert.strictEqual(closed, false, 'negative: closed port is unavailable');

    const glmDownSrc = [
      "const http=require('http');",
      "const s=http.createServer((req,res)=>{res.writeHead(503);res.end('down');});",
      "s.listen(0,'127.0.0.1',()=>process.stdout.write(String(s.address().port)+'\\n'));",
    ].join('');
    const glmChild = spawn(process.execPath, ['-e', glmDownSrc], { stdio: ['ignore', 'pipe', 'inherit'] });
    const glmPort = await new Promise((resolve, reject) => {
      let buf = '';
      glmChild.stdout.on('data', (chunk) => {
        buf += chunk;
        const line = buf.split('\n')[0];
        if (/^\d+$/.test(line)) resolve(Number(line));
      });
      glmChild.on('exit', () => reject(new Error('glm stub exited before listening')));
    });
    try {
      const quota = [
        'HARNESS  ALIAS  POOL  COURIER  5H  7D RESET  AGE/STATUS',
        'agyclaude agyclaude-example claude_gpt example-host/seat 10% 5% - 10s',
        '',
      ].join('\n');
      const routed = advise('Type: implementation\nDo the work.', {
        AUTOPILOT_ENDPOINT_GLM_LOCAL_URL: `http://127.0.0.1:${glmPort}`,
        AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL: `http://127.0.0.1:${port}`,
      }, quota);
      assert.strictEqual(routed.engine, 'sonnet', 'negative: qwen up must not keep glm');
      assert.match(routed.line, /^Route-Fallback: glm unavailable; using sonnet$/);
    } finally {
      glmChild.kill();
    }
  } finally {
    child.kill();
  }
  // The advised fallback engine is not itself blocked by the escalation gate.
  assert.strictEqual(escalationDecision('Role: test-runner\nRun the tests.', 'sonnet').needed, true, 'control: sonnet above the glm default needs Escalation');
  assert.strictEqual(escalationDecision('Role: test-runner\nRun the tests.', 'sonnet', 'sonnet').needed, false, 'negative: advised fallback sonnet must pass the gate');
  assert.strictEqual(escalationDecision('Role: test-runner\nRun the tests.', 'astra', 'sonnet').needed, true, 'negative: astra stays above the advised sonnet');
  console.log('route-fallback unit ok');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
JS
node_rc=$?

assert_eq "$node_rc" 0 "route-fallback-node"

finalize_test
