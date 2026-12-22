'use strict';
// callCliOnce settle order: a host key proxy that dies mid-exam voids the
// answer as an infrastructure failure FIRST — before timeout, exit-code and
// containment handling — so a dead proxy is never reported as a model answer
// or a violation. A proxy we stop ourselves in cleanup() is not a death.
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
    const proxyAt = body.indexOf('if (proxyDied)');
    assert.ok(proxyAt > 0, 'proxyDied check exists');
    const firstBranch = body.slice(0, proxyAt);
    assert.ok(!/if \(timedOut\)/.test(firstBranch), 'proxyDied precedes the timeout branch');
    assert.ok(!/if \(signal \|\| status !== 0\)/.test(firstBranch), 'proxyDied precedes the child exit-status branch');
    assert.ok(!/if \(kind === 'opencode'\)/.test(firstBranch), 'proxyDied precedes containment audit');
    const proxyBranch = body.slice(proxyAt, body.indexOf('finish(', proxyAt) + 200);
    assert.ok(/proxy.*(exited|died)/i.test(proxyBranch) || /infrastructure failure/.test(proxyBranch), 'proxy death is an infrastructure failure');
    // The child exit status is part of the judgment: a proxy that died while
    // the child also failed is still the infrastructure failure, not the
    // child's exit error (covered by ordering above), and the flag is set
    // only while cleanup has not run.
    const watchAt = source.indexOf("proxy.child.on('exit'");
    assert.ok(watchAt > 0, 'proxy exit watch exists');
    assert.ok(/if \(!cleanupDone\) proxyDied = true/.test(source.slice(watchAt, watchAt + 200)),
      'proxy exit only counts as a death before cleanup stops it');
  });
}
