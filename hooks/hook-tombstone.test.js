'use strict';
// Tombstones for hooks deleted in the last 14 days: unreloaded seats still exec the
// old hooks.json command, so the path must load, drain stdin, exit 0, and print nothing.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const HOOKS_JSON = path.join(ROOT, 'hooks', 'hooks.json');
const TOMBSTONES = [
  'subagent-self-cap',
  'promise-needs-id-guard',
  'fleet-quota-wait-guard',
  'waiting-typed-guard',
  'fleet-dispatch-class',
  'lead-judge-prefilter',
  'pm-waive-receipt',
];
const MARK = '已刪 hook 的墓碑';
const PAYLOAD = JSON.stringify({
  session_id: 'old-seat',
  hook_event_name: 'PostToolUse',
  tool_name: 'Bash',
  tool_input: { command: 'true' },
});

test('tombstones stay off hooks.json and exit 0 with empty stdout/stderr', () => {
  const manifest = fs.readFileSync(HOOKS_JSON, 'utf8');
  for (const stem of TOMBSTONES) {
    assert.equal(manifest.includes(stem), false, `${stem} must not be re-registered`);
    const file = path.join(ROOT, 'hooks', `${stem}.js`);
    const src = fs.readFileSync(file, 'utf8');
    assert.equal(src.includes(MARK), true, `${stem} must carry the tombstone mark`);
    const r = spawnSync(process.execPath, [file], { input: PAYLOAD, encoding: 'utf8' });
    assert.equal(r.status, 0, `${stem} rc`);
    assert.equal(r.stdout, '', `${stem} stdout`);
    assert.equal(r.stderr, '', `${stem} stderr`);
  }
});

test('negative control: missing tombstone reproduces Cannot find module', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-tombstone-'));
  try {
    const missing = path.join(dir, 'subagent-self-cap.js');
    const r = spawnSync(process.execPath, [missing], { input: PAYLOAD, encoding: 'utf8' });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /Cannot find module/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('inventory --check is green with tombstones present and excluded from the tally', () => {
  const script = path.join(ROOT, 'scripts', 'check-hook-inventory.js');
  const green = spawnSync(process.execPath, [script, '--check'], { encoding: 'utf8', cwd: ROOT });
  assert.equal(green.status, 0, green.stderr || green.stdout);
  assert.match(green.stdout, /0 disabled/);
});
