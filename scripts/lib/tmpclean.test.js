// fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
'use strict';
require('../../hooks/tests/isolate-self.js');
// Proof that the temp dirs these four spots create are gone after the run, on pass AND failure paths.
// Each case runs under its own fresh parent TMPDIR; the count of prefixed dirs left in it must be 0.
// Fleet task 01MA6NDP9PY1PKEK7229MJ809N.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const HCE = path.join(ROOT, 'scripts', 'lib', 'hetero-child-event.sh');

function parent() {
  const base = process.env.TMPDIR || os.tmpdir();
  return fs.mkdtempSync(path.join(base, 'tmpclean-parent-'));
}
const left = (dir, prefix) => fs.readdirSync(dir).filter((n) => n.startsWith(prefix));
const envFor = (dir, extra = {}) => ({ ...process.env, NODE_TEST_CONTEXT: undefined, TMPDIR: dir, LIVE_HOOKS_SHM_BASE: dir, ...extra });

test('hce: normal path (start, end) leaves no hce-* dir', () => {
  const p = parent();
  try {
    const r = spawnSync('bash', ['-c', `. "${HCE}"; hce_start grok t; hce_end 0; sleep 2`], { env: envFor(p, { AUTOPILOT_FLEET_BIN: '/bin/true', FLEET_ADDRESS: 'seat/tester' }), encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
    assert.deepStrictEqual(left(p, 'hce-'), []);
  } finally { fs.rmSync(p, { recursive: true, force: true }); }
});

test('hce: failure path (watcher SIGKILLed before hce_end) leaves no hce-* dir', () => {
  const p = parent();
  try {
    const script = `. "${HCE}"; hce_start grok t; kill -9 "$_HCE_WATCHER_PID"; sleep 0.5; hce_end 1`;
    const r = spawnSync('bash', ['-c', script], { env: envFor(p, { AUTOPILOT_FLEET_BIN: '/bin/true', FLEET_ADDRESS: 'seat/tester' }), encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
    assert.deepStrictEqual(left(p, 'hce-'), []);
  } finally { fs.rmSync(p, { recursive: true, force: true }); }
});

test('hce: watcher exiting on its own (no SIGKILL, no hce_end) leaves no hce-* dir (locks the EXIT trap)', () => {
  const p = parent();
  try {
    const script = `. "${HCE}"; _hce_watch() { exit 1; }; hce_start grok t; sleep 1`;
    const r = spawnSync('bash', ['-c', script], { env: envFor(p, { AUTOPILOT_FLEET_BIN: '/bin/true', FLEET_ADDRESS: 'seat/tester' }), encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
    assert.deepStrictEqual(left(p, 'hce-'), []);
  } finally { fs.rmSync(p, { recursive: true, force: true }); }
});

test('lsh: live-session-hooks tests leave no lsh-* dir (TMPDIR and shm base)', () => {
  const p = parent();
  try {
    const r = spawnSync(process.execPath, ['--test', path.join(ROOT, 'hooks', 'live-session-hooks.test.js')], { env: envFor(p), encoding: 'utf8' });
    assert.match(r.stdout, /ℹ tests \d+/, 'inner run must actually execute'); // pass/fail of the inner suite is not this test's concern
    assert.deepStrictEqual(left(p, 'lsh-'), []);
  } finally { fs.rmSync(p, { recursive: true, force: true }); }
});

test('m6: new-mechanism-gate tests leave no m6-* dir', () => {
  const p = parent();
  try {
    const r = spawnSync(process.execPath, ['--test', path.join(ROOT, 'scripts', 'lib', 'new-mechanism-gate.test.js')], { env: envFor(p), encoding: 'utf8', timeout: 240000 });
    assert.match(r.stdout, /ℹ tests \d+/, 'inner run must actually execute');
    assert.deepStrictEqual(left(p, 'm6-'), []);
  } finally { fs.rmSync(p, { recursive: true, force: true }); }
});

test('m6-autoplan: temp worktree dir is removed on SIGTERM and on normal exit', () => {
  for (const mode of ['sigterm', 'exit']) {
    const p = parent();
    try {
      const code = `
        const m = require(${JSON.stringify(path.join(ROOT, 'scripts', 'm6-autoplan.js'))});
        const fs = require('fs'), os = require('os'), path = require('path');
        m._trackWt(fs.mkdtempSync(path.join(os.tmpdir(), 'm6-autoplan-plan-')), os.tmpdir());
        ${mode === 'sigterm' ? "process.kill(process.pid, 'SIGTERM'); setTimeout(() => {}, 5000);" : ''}
      `;
      spawnSync(process.execPath, ['-e', code], { env: envFor(p), encoding: 'utf8' });
      assert.deepStrictEqual(left(p, 'm6-autoplan-'), [], mode);
    } finally { fs.rmSync(p, { recursive: true, force: true }); }
  }
});
