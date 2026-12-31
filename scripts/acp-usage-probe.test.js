'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  parseJsonRpcStream,
  extractAcpUsage,
  extractRunJsonUsage,
  evaluateGate,
} = require('./acp-usage-probe.js');

test('extractAcpUsage returns absent when stream has no usage fields', () => {
  const stream = [
    JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'OK' },
        },
      },
    }),
    JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      result: { stopReason: 'end_turn' },
    }),
  ].join('\n');

  const { messages, errors } = parseJsonRpcStream(stream);
  assert.equal(errors.length, 0);

  const acpUsage = extractAcpUsage(messages);
  assert.equal(acpUsage.found, false);
  assert.equal(acpUsage.usage, null);

  const verdict = evaluateGate(acpUsage, {
    found: true,
    usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, total: 12 },
  });
  assert.equal(verdict.gate, 'absent');
});

test('extractAcpUsage and evaluateGate return exact when ACP usage matches CLI run usage', () => {
  const acpStream = [
    JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-1',
        update: {
          sessionUpdate: 'usage_update',
          usage: {
            inputTokens: 120,
            outputTokens: 5,
            cacheReadTokens: 80,
            cacheWriteTokens: 0,
            totalTokens: 205,
          },
        },
      },
    }),
    JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      result: { stopReason: 'end_turn' },
    }),
  ].join('\n');

  const cliStream = JSON.stringify({
    type: 'step_finish',
    part: {
      tokens: {
        input: 120,
        output: 5,
        cacheRead: 80,
        cacheWrite: 0,
        total: 205,
      },
    },
  });

  const { messages } = parseJsonRpcStream(acpStream);
  const acpUsage = extractAcpUsage(messages);
  const runUsage = extractRunJsonUsage(cliStream);

  assert.equal(acpUsage.found, true);
  assert.deepEqual(acpUsage.usage, {
    input: 120,
    output: 5,
    cacheRead: 80,
    cacheWrite: 0,
    total: 205,
  });

  const verdict = evaluateGate(acpUsage, runUsage);
  assert.equal(verdict.gate, 'exact');
});

// ── per-run data home (Fleet-Task 01MABH0WT8971NYHZPV4TY36HK) ─────────────────
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const FAKE_OPENCODE = `#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
const argv = process.argv.slice(2);
if (argv[0] === '--version') { console.log('1.19.6'); process.exit(0); }
const data = process.env.XDG_DATA_HOME || path.join(process.env.HOME, '.local', 'share');
fs.mkdirSync(path.join(data, 'opencode'), { recursive: true });
fs.writeFileSync(path.join(data, 'opencode', 'opencode.db'), 'fake');
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ cmd: argv[0], pid: process.pid, data,
  auth: fs.existsSync(path.join(data, 'opencode', 'auth.json')) }) + '\\n');
const usage = { input: 1, output: 1 };
if (argv[0] === 'run') { console.log(JSON.stringify({ usage })); process.exit(0); }
if (process.env.FAKE_MODE === 'fail') process.exit(3);
if (process.env.FAKE_MODE === 'timeout') setInterval(() => {}, 1000);
else if (process.env.FAKE_MODE === 'term') {
  // An orphan's parent is the user's systemd: signal only a parent that is the probe itself.
  const parent = process.ppid;
  if (!fs.readFileSync('/proc/' + parent + '/cmdline', 'utf8').includes('acp-usage-probe')) process.exit(9);
  process.kill(parent, 'SIGTERM'); setInterval(() => {}, 1000);
}
else require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method } = JSON.parse(line);
  const result = method === 'session/new' ? { sessionId: 's' } : method === 'session/prompt' ? { usage } : {};
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
});
`;

function alive(pid) {
  // a zombie awaiting its reaper counts as gone
  try { return !/\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return false; }
}

// 'term' signals its parent: run it only where this account's systemd is out of sight
// (scripts/isolated-run.sh: own pid namespace), so a wrong parent can never be the account.
const SYSTEMD_VISIBLE = fs.readdirSync('/proc').some((d) => {
  try { return /^\d+$/.test(d) && fs.statSync(`/proc/${d}`).uid === process.getuid() && fs.readFileSync(`/proc/${d}/comm`, 'utf8') === 'systemd\n'; } catch { return false; }
});

for (const [mode, status] of [['ok', 0], ['fail', 1], ['timeout', 1], ['term', 143]]) {
  test(`probe runs opencode in a per-run data home and removes it (${mode})`, { skip: mode === 'term' && SYSTEMD_VISIBLE ? 'needs scripts/isolated-run.sh' : false }, (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-usage-probe-test-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const home = path.join(tmp, 'home');
    const scratch = path.join(tmp, 'scratch');
    const bin = path.join(tmp, 'bin');
    const realData = path.join(home, '.local', 'share', 'opencode');
    for (const dir of [scratch, bin, realData]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(realData, 'auth.json'),
      JSON.stringify({ 'opencode-go': { type: 'api', key: `fake-${Date.now()}` } }));
    fs.writeFileSync(path.join(bin, 'opencode'), FAKE_OPENCODE, { mode: 0o755 });
    const log = path.join(tmp, 'log');

    const run = spawnSync(process.execPath, ['-e',
      `require(${JSON.stringify(require.resolve('./acp-usage-probe.js'))})`
      + `.main(['--out', ${JSON.stringify(path.join(tmp, 'out.json'))}], { timeoutMs: 3000 })`
      + '.catch(() => process.exit(1))'], {
      encoding: 'utf8',
      timeout: 30000,
      env: {
        PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: home, TMPDIR: scratch,
        FAKE_LOG: log, FAKE_MODE: mode,
      },
    });
    assert.equal(run.status, status, run.stderr);

    const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(calls.map((c) => c.cmd), mode === 'ok' ? ['acp', 'run'] : ['acp']);
    for (const call of calls) {
      assert.ok(call.data.startsWith(scratch + path.sep), `data home is not temporary: ${call.data}`);
      assert.equal(call.auth, true);
      assert.equal(fs.existsSync(call.data), false, 'data home still present');
      assert.equal(alive(call.pid), false, 'engine still running');
    }
    assert.deepEqual(fs.readdirSync(scratch), []);
    assert.equal(fs.existsSync(path.join(realData, 'opencode.db')), false);
  });
}
