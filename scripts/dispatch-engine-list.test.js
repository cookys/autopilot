'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { mkTestTmp } = require('./lib/test-tmp');
process.env.TMPDIR = mkTestTmp('dispatch-engine-list-tmp-');
const entry = path.join(__dirname, 'dispatch.js');
const id = '01MAZ2KH0M8PA7RWEECFH80R8E';
const NOW = Date.now();
const RAIL = `#!/bin/bash
echo "$*" >> "$CALLS"
n=$(wc -l < "$CALLS")
status=$(sed -n "\${n}p" "$STATUSES")
printf '{"status":"%s","error":"test reason","tip_verify":{"status":"pass"}}\\n' "$status"
`;

function fixture(t, configValue) {
  const root = mkTestTmp('dispatch-engine-list-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => { const p = spawnSync('git', args, { cwd: root, encoding: 'utf8' }); assert.equal(p.status, 0, p.stderr); };
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 't@e.test');
  fs.writeFileSync(path.join(root, 'file.txt'), 'test\n'); git('add', 'file.txt'); git('commit', '-qm', 'initial');
  const brief = path.join(root, 'brief.md');
  fs.writeFileSync(brief, '修改 file.txt\n## Acceptance\n```bash\ntrue\n```\n');
  const rail = path.join(root, 'rail.sh');
  fs.writeFileSync(rail, RAIL);
  fs.writeFileSync(path.join(root, 'statuses'), 'committed\n');
  if (configValue) {
    const cfgDir = path.join(root, '.autopilot', 'dispatch-config');
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(path.join(cfgDir, 'autopilot-test.json'), JSON.stringify({ items: { 'engine_by_size.S': { value: configValue, until: new Date(NOW + 3600e3).toISOString() } } }));
  }
  const env = { ...process.env, HOME: root, XDG_STATE_HOME: path.join(root, 'state'), AUTOPILOT_FLEET_ADDRESS: 'autopilot-test', DISPATCH_ENTRY_RAIL: rail, DISPATCH_ENTRY_PROBE: 'off', DISPATCH_ENTRY_IDLE_MS: '200', DISPATCH_ENTRY_POLL_MS: '50', CALLS: path.join(root, 'calls'), STATUSES: path.join(root, 'statuses') };
  const run = (...args) => spawnSync(process.execPath, [entry, id, brief, 'S', '--repo', root, '--base', 'HEAD', ...args], { cwd: root, env, encoding: 'utf8', timeout: 60000 });
  return { root, env, run };
}

test('--help lists one line per engine, aliases folded in, retired names absent', () => {
  const r = spawnSync(process.execPath, [entry, '--help'], { cwd: __dirname, encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.split('\n');
  const head = lines.indexOf('可用引擎（一行一個）：');
  assert.ok(head >= 0);
  const list = lines.slice(head + 1).filter(Boolean);
  assert.ok(list.every(l => l.startsWith('  ')), list.join('\n'));
  assert.ok(!/GLM-5\.3-Flash|glm_local/i.test(r.stdout), 'retired names must not be listed');
  const glimmer = list.find(l => l.startsWith('  glimmer-1.5'));
  assert.ok(glimmer, list.join('\n'));
  assert.match(glimmer, /別名：.*muse-glimmer-1\.5/);
  assert.ok(list.includes('  gpt-*') && list.includes('  runner:model'));
  const stopped = list.filter(l => l.includes('（停派中）'));
  assert.ok(stopped.length, 'a stopped engine stays listed');
  assert.ok(list.indexOf('  gpt-*') < list.indexOf(stopped[0]), 'stopped engines stay last');
});

for (const name of ['GLM-5.3-Flash', 'glm_local', 'GLM-5.3-Flash-NVFP4', 'local:GLM-5.3-Flash', 'local:glm_local', 'cc-shim:GLM-5.3-Flash-NVFP4', 'glm-5.3-flash']) {
  test(`--engine ${name} is refused before dispatch`, t => {
    const f = fixture(t);
    const r = f.run('--engine', name);
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stdout + r.stderr, /已撤名，改用 glimmer-1\.5/);
  });
}

test('a retired name in the configured chain does not fail the run', t => {
  const f = fixture(t, ['glm_local', 'qwen4-a3b']);
  const r = f.run();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const result = JSON.parse(r.stdout.trim().split('\n').at(-1));
  assert.equal(result.attempts[0].engine, 'qwen4-a3b');
});

test('a retired table engine is skipped with the retired warning', t => {
  const f = fixture(t);
  const tableFile = path.join(f.env.XDG_STATE_HOME, 'fleet', 'route-table.json');
  fs.mkdirSync(path.dirname(tableFile), { recursive: true });
  fs.writeFileSync(tableFile, JSON.stringify({ schema: 'route.v1', defaults: { 'impl-S': [{ runner: 'local', model: 'glm_local', class: 'local' }] }, overrides: [] }));
  const r = f.run();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /警告：改派引擎 local:glm_local 跳過：引擎 glm_local 已撤名，改用 glimmer-1\.5/);
  const result = JSON.parse(r.stdout.trim().split('\n').at(-1));
  assert.equal(result.attempts[0].engine, 'qwen4-a3b');
});

test('routing-table switch_order and the default switch chain carry no glm_local', () => {
  const table = require('./lib/routing-table').load();
  for (const [size, chain] of Object.entries(table.local_first.switch_order)) {
    if (!Array.isArray(chain)) continue;
    assert.ok(!chain.includes('glm_local'), `${size}: ${chain.join(',')}`);
  }
  assert.ok(!JSON.stringify(table.local_first.switch_order._why).includes('GLM'));
  const { switchChainForSize } = require('./lib/local-impl-slot');
  assert.ok(!switchChainForSize('S', {}).includes('glm_local'));
  assert.ok(!switchChainForSize('M', {}).includes('glm_local'));
});
