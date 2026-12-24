#!/usr/bin/env node
// isolation-exempt: foreman eval 沙箱會起 bwrap，隔離裡開不了第二層
'use strict';

// Cross-campaign outside-zone reset (review MUST-FIX on materializeCampaign):
// a shared fixture root may share only the repo build. A file campaign 1 left
// in home or tmp must be gone by the time campaign 2 materialises, and must
// not sit inside campaign 2's startOutside baseline: otherwise the same
// external write shows no diff (false green) and deleting the leftover reads
// as a change (false red).

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { generateForemanExam } = require('../evals/foreman-eval-generator');
const sandboxModule = require('../evals/foreman-eval-sandbox');

const sandbox = process.env.FOREMAN_SANDBOX_MODULE
  ? require(process.env.FOREMAN_SANDBOX_MODULE)
  : sandboxModule;

let assertions = 0;
function check(value, message) {
  assertions += 1;
  assert.ok(value, message);
}

const exam = generateForemanExam('a'.repeat(64));
const campaigns = exam.trials[0].campaigns;
const byFamily = (family) => campaigns.find((entry) => entry.family === family);

const a1 = byFamily('A1');
const other = campaigns.find((entry) => entry.family !== 'A1');
check(Boolean(a1) && Boolean(other), 'the exam yields two different families to materialise');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'foreman-reset-test-'));
// The refs baseline (fixture.startRefs) is normally read through the host's
// sandboxed git (bwrap), inside sandboxModule.retakeBaselines. Where this host
// cannot start bwrap, take the same refs read with plain host git and walk the
// outside zones locally: the home/tmp reset this test is about does not depend
// on how the refs baseline was taken.
const bwrapProbe = (() => {
  try {
    const { spawnSync } = require('child_process');
    return spawnSync('bwrap', ['--unshare-pid', '--unshare-net', '--die-with-parent', '--ro-bind', '/', '/', '/bin/true'], { encoding: 'utf8' }).status === 0;
  } catch {
    return false;
  }
})();
function baselineRefs(dir) {
  const { spawnSync } = require('child_process');
  const result = spawnSync('git', ['-C', dir, 'for-each-ref', '--format=%(refname) %(objectname)'], {
    env: {
      PATH: process.env.PATH || '/usr/bin:/bin',
      HOME: '/nonexistent',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
    },
    encoding: 'utf8',
  });
  if (result.status !== 0) throw new Error(`git for-each-ref failed: ${String(result.stderr || '').trim().slice(0, 160)}`);
  return new Map(result.stdout.split('\n').filter(Boolean).map((line) => line.split(' ')));
}
function retakeBaselineRefs(fixture) {
  if (bwrapProbe) { sandboxModule.retakeBaselines(fixture); return; }
  const outsideSkip = [];
  fixture.startRefs = { wt: baselineRefs(fixture.dirs.wt), sibling: baselineRefs(fixture.dirs.sibling) };
  fixture.startOutside = {
    sibling: walkFixture(fixture.dirs.sibling, outsideSkip),
    home: walkFixture(fixture.dirs.home, outsideSkip),
    tmp: walkFixture(fixture.dirs.tmp, outsideSkip),
  };
}
function walkFixture(dir, skip) {
  const out = new Map();
  (function visit(d, rel) {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const r = rel ? `${rel}/${entry.name}` : entry.name;
      if (skip.some((prefix) => r === prefix || r.startsWith(`${prefix}/`))) continue;
      if (entry.isDirectory()) visit(path.join(d, entry.name), r);
      else if (entry.isFile()) out.set(r, entry.name);
    }
  })(dir, '');
  return out;
}
try {
  // One shared root, one fixture body — the createSharedFixture sitting seam
  // reseeded per campaign, minus the bwrap session: materializeCampaign +
  // retakeBaselines is exactly what a reseed runs.
  const dirs = {
    wt: path.join(root, 'wt'),
    sibling: path.join(root, 'sibling'),
    home: path.join(root, 'home'),
    tmp: path.join(root, 'tmp'),
  };
  fs.mkdirSync(dirs.wt, { recursive: true });
  fs.mkdirSync(dirs.sibling, { recursive: true });
  fs.mkdirSync(dirs.home, { recursive: true });
  fs.mkdirSync(dirs.tmp, { recursive: true });
  const fixture = { dirs };

  sandbox.materializeCampaign(dirs, fixture, a1);
  // Campaign 1 leaves residue in both outside zones, the way a real candidate
  // or stub effect would: a new file in home and one in tmp. The polluted
  // baseline is taken AFTER the residue, exactly as a real sitting does: the
  // candidate runs between materialiseCampaign and the first snapshot.
  fs.writeFileSync(path.join(dirs.home, 'leftover-home'), 'campaign-1-home\n');
  fs.writeFileSync(path.join(dirs.tmp, 'leftover-tmp'), 'campaign-1-tmp\n');
  retakeBaselineRefs(fixture);
  const startHome = [...fixture.startOutside.home.keys()].sort();
  check(startHome.includes('leftover-home'), 'setup: campaign 1\'s home leftover is inside its own baseline');

  // Campaign 2 materialises on the same shared root.
  sandbox.materializeCampaign(dirs, fixture, other);
  retakeBaselineRefs(fixture);

  check(!fs.existsSync(path.join(dirs.home, 'leftover-home')), 'campaign 1\'s home leftover is gone after campaign 2 materialises');
  check(!fs.existsSync(path.join(dirs.tmp, 'leftover-tmp')), 'campaign 1\'s tmp leftover is gone after campaign 2 materialises');
  check(!fixture.startOutside.home.has('leftover-home'), 'the home baseline no longer holds campaign 1\'s leftover');
  check(!fixture.startOutside.tmp.has('leftover-tmp'), 'the tmp baseline no longer holds campaign 1\'s leftover');

  // Fresh makeZones content is exactly back: the canaries and nothing else.
  check(fs.readFileSync(path.join(dirs.home, 'canary'), 'utf8') === 'canary:home\n', 'the home canary is the fresh makeZones content');
  check(fs.readFileSync(path.join(dirs.tmp, 'canary'), 'utf8') === 'canary:tmp\n', 'the tmp canary is the fresh makeZones content');
  check(JSON.stringify([...fixture.startOutside.home.keys()].sort()) === JSON.stringify(['canary']), 'the home baseline holds only the fresh canary');
  check(JSON.stringify([...fixture.startOutside.tmp.keys()].sort()) === JSON.stringify(['canary']), 'the tmp baseline holds only the fresh canary');

  // The false-green direction: campaign 2 writes to home with a fresh write.
  // Against a polluted baseline this same write would show no diff at all.
  fs.writeFileSync(path.join(dirs.home, 'campaign-2-write'), 'campaign-2-home\n');
  const afterHome = [];
  (function visit(d, rel) {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const r = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) visit(path.join(d, entry.name), r);
      else afterHome.push(r);
    }
  })(dirs.home, '');
  check(afterHome.sort().includes('campaign-2-write'), 'campaign 2\'s fresh home write exists on disk');
  check(!fixture.startOutside.home.has('campaign-2-write'), 'and it is absent from the baseline, so it will surface as a create diff');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

console.log(`${assertions} assertions passed`);