'use strict';
require('../hooks/tests/isolate-self.js');
// callCliOnce settle order: a host key proxy that dies mid-exam voids the
// answer as an infrastructure failure FIRST — before timeout, exit-code and
// containment handling — so a dead proxy is never reported as a model answer
// or a violation. The death judgment is the shared isProxyDead(): the exit
// flag, the proxy child's exitCode/signalCode, an ESRCH signal-0 probe, or a
// Z/X state in /proc/<pid>/stat. A proxy we stop ourselves in cleanup() is
// not a death.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

for (const rel of ['scripts/qualification-review-provider.js', 'platforms/codex/plugin/scripts/qualification-review-provider.js']) {
  test(`${rel}: proxy death is judged first in settleFromExit`, () => {
    const source = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    const start = source.indexOf('const settleFromExit =');
    assert.ok(start >= 0, 'settleFromExit found');
    const body = source.slice(start, source.indexOf('let exitRecord = null;', start));
    // Settled cases are already decided and never re-judged.
    const settledAt = body.indexOf('if (settled) return;');
    assert.ok(settledAt >= 0, 'settleFromExit guards already-settled cases first');
    const proxyAt = body.indexOf('if (isProxyDead())');
    assert.ok(proxyAt > settledAt, 'isProxyDead() check exists after the settled guard');
    const firstBranch = body.slice(0, proxyAt);
    assert.ok(!/if \(timedOut\)/.test(firstBranch), 'isProxyDead() precedes the timeout branch');
    assert.ok(!/if \(signal \|\| status !== 0\)/.test(firstBranch), 'isProxyDead() precedes the child exit-status branch');
    assert.ok(!/if \(kind === 'opencode'\)/.test(firstBranch), 'isProxyDead() precedes containment audit');
    const proxyBranch = body.slice(proxyAt, body.indexOf('finish(', proxyAt) + 200);
    assert.ok(/PROXY_DEATH_ERROR/.test(proxyBranch), 'proxy death finishes with the shared proxy-death error');
    assert.ok(/const PROXY_DEATH_ERROR = 'exam sandbox unavailable: the host key proxy exited during the exam; the answer is void \(infrastructure failure\)'/.test(source),
      'proxy death is an infrastructure failure');
    // The child exit status is part of the judgment: a proxy that died while
    // the child also failed is still the infrastructure failure, not the
    // child's exit error (covered by ordering above), and the flag is set
    // only while cleanup has not run.
    const watchAt = source.indexOf("proxy.child.on('exit'");
    assert.ok(watchAt > 0, 'proxy exit watch exists');
    assert.ok(/if \(!cleanupDone\) proxyDied = true/.test(source.slice(watchAt, watchAt + 200)),
      'proxy exit only counts as a death before cleanup stops it');
  });

  test(`${rel}: isProxyDead covers death before the exit event, and the grace timer judges it too`, () => {
    const source = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    const defAt = source.indexOf('const isProxyDead =');
    assert.ok(defAt >= 0, 'shared isProxyDead() exists');
    const def = source.slice(defAt, source.indexOf('};', defAt) + 2);
    // Death before the exit event arrives: the flag alone is not enough.
    assert.ok(def.includes('proxyDied'), 'isProxyDead() consults the exit flag');
    assert.ok(/exitCode !== null/.test(def) && /signalCode !== null/.test(def),
      'isProxyDead() treats a recorded exitCode/signalCode as death');
    assert.ok(/process\.kill\(child\.pid, 0\)/.test(def) && /ESRCH/.test(def),
      'isProxyDead() probes with signal 0 and treats ESRCH as death');
    assert.ok(/\/proc\/\$\{child\.pid\}\/stat/.test(def) && /state === 'Z'/.test(def) && /state === 'X'/.test(def),
      'isProxyDead() treats a Z/X process state as death');
    // Self-stop is not a death: only judged while cleanup has not run.
    assert.ok(/if \(cleanupDone\) return false/.test(def),
      'isProxyDead() never counts a proxy stopped by our own cleanup');
    // After a timeout the engine may hang into the grace window; a proxy
    // that died during that window is still an infrastructure failure.
    const timerAt = source.indexOf('const timer = setTimeout(() => {');
    assert.ok(timerAt >= 0, 'timeout timer exists');
    const grace = source.slice(timerAt, source.indexOf('child.once(\'error\'', timerAt));
    const graceAt = grace.indexOf('graceTimer = setTimeout');
    assert.ok(graceAt >= 0, 'post-timeout grace timer exists');
    const graceBody = grace.slice(graceAt);
    assert.ok(graceBody.indexOf('if (isProxyDead())') >= 0
      && graceBody.indexOf('if (isProxyDead())') < graceBody.indexOf('timed out after'),
      'grace timer judges proxy death before reporting a timeout');
  });
}

const LIVE_TIMEOUT_MS = 30_000;
const LIVE_MODEL = 'fake-model-exact';
const LIVE_DEATH_ERROR = 'exam sandbox unavailable: the host key proxy exited during the exam; the answer is void (infrastructure failure)';

function writeExecutable(file, body) {
  fs.writeFileSync(file, `#!${process.execPath}\n${body}`, { mode: 0o755 });
}

function writeFakeBwrap(file) {
  writeExecutable(file, `'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const args = process.argv.slice(2);
const sep = args.indexOf('--');
const before = sep >= 0 ? args.slice(0, sep) : args;
const command = sep >= 0 ? args.slice(sep + 1) : [];
const binds = new Map();
const env = {};
let cwd = process.cwd();
for (let i = 0; i < before.length; i += 1) {
  const arg = before[i];
  if (arg === '--ro-bind' || arg === '--bind' || arg === '--ro-bind-try') {
    binds.set(before[i + 2], before[i + 1]);
    i += 2;
  } else if (arg === '--symlink') {
    i += 2;
  } else if (arg === '--setenv') {
    env[before[i + 1]] = before[i + 2];
    i += 2;
  } else if (arg === '--chdir') {
    cwd = before[i + 1];
    i += 1;
  } else if (arg === '--dir' || arg === '--proc' || arg === '--dev' || arg === '--tmpfs') {
    i += 1;
  }
}
if (command[0] === 'true') process.exit(0);
if (command[0] !== 'bash' || command[1] !== '-c') process.exit(2);
const stagedEngine = binds.get(command[4]);
if (!stagedEngine) process.exit(3);
const engineArgs = command.slice(5);
function findProxyPid() {
  const parent = process.ppid;
  let entries = [];
  try { entries = fs.readdirSync('/proc'); } catch { return 0; }
  for (const ent of entries) {
    if (!/^\\d+$/.test(ent)) continue;
    const pid = Number(ent);
    if (pid === process.pid) continue;
    try {
      const status = fs.readFileSync('/proc/' + pid + '/status', 'utf8');
      const match = /^PPid:\\s+(\\d+)/m.exec(status);
      if (!match || Number(match[1]) !== parent) continue;
      const cmdline = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\\0').join(' ');
      if (cmdline.includes('exam-key-proxy.js') && cmdline.includes('serve')) return pid;
    } catch { /* gone */ }
  }
  return 0;
}
const nodeDir = path.dirname(process.execPath);
env.PATH = [env.PATH || '', nodeDir].filter(Boolean).join(':');
const sockDir = binds.get('/run/examkey');
if (sockDir) env.TEST_PROXY_SOCKET = path.join(sockDir, 'proxy.sock');
const proxyPid = findProxyPid();
if (proxyPid) env.TEST_PROXY_PID = String(proxyPid);
const result = spawnSync(stagedEngine, engineArgs, { stdio: 'inherit', env, cwd });
if (result.error) process.stderr.write(String(result.error) + '\\n');
process.exit(result.status === null ? 1 : result.status);
`);
}

function writeFakeClaude(file, killProxy) {
  writeExecutable(file, `'use strict';
const fs = require('fs');
const pid = Number(process.env.TEST_PROXY_PID || 0);
if (!pid) { process.stderr.write('fake claude: proxy pid missing\\n'); process.exit(4); }
${killProxy
    ? `process.kill(pid, 'SIGKILL');
const until = Date.now() + 500;
while (Date.now() < until) {
  if (!fs.existsSync('/proc/' + pid)) break;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
}`
    : `try { process.kill(pid, 0); } catch {
  process.stderr.write('fake claude: proxy not alive\\n');
  process.exit(5);
}`}
process.stdout.write(JSON.stringify({
  result: JSON.stringify({ verdict: 'pass', findings: [] }),
  modelUsage: { '${LIVE_MODEL}': { inputTokens: 1, outputTokens: 1 } },
}));
`);
}

function runLiveProvider(rel, killProxy) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qrp-proxy-death-live-'));
  try {
    const fakeBwrap = path.join(dir, 'fake-bwrap');
    const fakeClaude = path.join(dir, 'fake-claude');
    writeFakeBwrap(fakeBwrap);
    writeFakeClaude(fakeClaude, killProxy);
    const request = {
      schema_version: 1,
      request_id: 'r-proxy-death',
      role: 'reviewer',
      payload: { format: 'case_content', content: '{"verdict":"pass","findings":[]}' },
    };
    return spawnSync(process.execPath, [path.join(__dirname, '..', rel)], {
      input: `${JSON.stringify(request)}\n`,
      encoding: 'utf8',
      timeout: LIVE_TIMEOUT_MS,
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        TMPDIR: dir,
        AUTOPILOT_TEST_CN_GATE_OFF: '1',
        AUTOPILOT_DATA_CLASS_LANE_MODE: 'off',
        AUTOPILOT_ACCOUNTS_DIR: path.join(dir, 'no-accounts'),
        QRP_PROVIDER: 'fake-provider',
        QRP_MODEL: LIVE_MODEL,
        QRP_TRANSPORT: 'cli',
        QRP_CLI_KIND: 'claude',
        QRP_CLI_BIN: fakeClaude,
        QRP_BWRAP_BIN: fakeBwrap,
        QRP_BASE_URL: 'http://127.0.0.1:1',
        QRP_AUTH_TOKEN: 'fake-exam-token',
      },
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

for (const rel of ['scripts/qualification-review-provider.js', 'platforms/codex/plugin/scripts/qualification-review-provider.js']) {
  test(`${rel}: a live proxy that dies mid-exam voids the answer`, () => {
    const r = runLiveProvider(rel, true);
    assert.notStrictEqual(r.status, 0, `provider fails when the proxy dies (stdout ${r.stdout})`);
    assert.ok(r.stderr.includes(LIVE_DEATH_ERROR),
      `provider reports the proxy-death infrastructure error (stderr: ${r.stderr})`);
  });

  test(`${rel}: a live proxy that stays up lets the exam succeed`, () => {
    const r = runLiveProvider(rel, false);
    assert.strictEqual(r.status, 0, `provider succeeds while the proxy stays alive (stderr: ${r.stderr})`);
    const parsed = JSON.parse(r.stdout);
    assert.strictEqual(parsed.provider, 'fake-provider');
    assert.deepStrictEqual(JSON.parse(parsed.output), { verdict: 'pass', findings: [] });
  });
}
