'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

function setup(lastContext, cb) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'tbc-'));
  const stDir = path.join(dir, 'state');
  fs.mkdirSync(stDir, { recursive: true });
  fs.mkdirSync(path.join(dir, '.autopilot'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.autopilot', 'config.json'), JSON.stringify({ context_budget: { auto_restart: true, ...cb } }));
  fs.writeFileSync(path.join(stDir, 'sid1.json'), JSON.stringify({ lastContext }));
  const log = path.join(dir, 'argv.log');
  const bin = path.join(dir, 'fleet');
  fs.writeFileSync(bin, `#!/usr/bin/env node\nrequire('fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n');\n`, { mode: 0o755 });
  const run = (result) => spawnSync('node', [path.join(__dirname, 'task-boundary-clear.js')], {
    input: JSON.stringify({ session_id: 'sid1', tool_name: 'mcp__fleet__task_result', tool_input: { result } }),
    encoding: 'utf8',
    env: { ...process.env, HOME: dir, CLAUDE_CONFIG_DIR: dir, AUTOPILOT_CONTEXT_BUDGET_DIR: stDir, FLEET_BIN: bin, FLEET_ADDRESS: 'cookys/h/worker--claude', CLAUDE_CODE_SESSION_ID: 'sid1' },
  });
  const argv = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  return { dir, run, argv };
}

test('done at >= 120k clears; at < 120k does not (negative control)', () => {
  const hi = setup(130_000, {});
  const lo = setup(100_000, {});
  try {
    assert.equal(hi.run('done').status, 0);
    assert.equal(hi.argv().length, 1);
    assert.equal(hi.argv()[0][1], 'clear');
    assert.equal(lo.run('done').status, 0);
    assert.deepEqual(lo.argv(), []);
  } finally { fs.rmSync(hi.dir, { recursive: true, force: true }); fs.rmSync(lo.dir, { recursive: true, force: true }); }
});

test('only result done counts; threshold is tunable; whitelist gates it', () => {
  const a = setup(130_000, {});
  const b = setup(130_000, { boundary_clear_min: 200_000 });
  const c = setup(130_000, { auto_restart_include: ['other--claude'] });
  try {
    a.run('in_progress'); a.run('failed');
    assert.deepEqual(a.argv(), []);
    b.run('done');
    assert.deepEqual(b.argv(), []);
    c.run('done');
    assert.deepEqual(c.argv(), []);
  } finally { for (const x of [a, b, c]) fs.rmSync(x.dir, { recursive: true, force: true }); }
});
