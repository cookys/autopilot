'use strict';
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
const path = require('node:path');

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
