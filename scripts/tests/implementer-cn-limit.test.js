'use strict';
// PM 01MB05PFWH: MiniMax and Kimi take only pure-code work of the fleet and autopilot repos.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { mkTestTmp } = require('../lib/test-tmp');
const root = path.resolve(__dirname, '../..');
const ID = '01MB00GJ5G8D285VQTNG9QSSMZ';

function repoWith(slug) {
  const dir = mkTestTmp('cn-limit-repo-');
  const git = (...a) => assert.equal(spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8' }).status, 0, a.join(' '));
  git('init', '-q');
  fs.writeFileSync(path.join(dir, 'a.js'), '\n');
  git('add', 'a.js');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'a');
  git('remote', 'add', 'origin', `https://github.com/${slug}.git`);
  git('config', 'remote.origin.url', `https://github.com/${slug}.git`);
  return dir;
}
function hermetic() {
  const home = mkTestTmp('cn-limit-home-');
  return { ...process.env, HOME: home, AUTOPILOT_HOME: home, XDG_STATE_HOME: home, AUTOPILOT_FLEET_BIN: '/nonexistent',
    DISPATCH_ENTRY_PROBE: 'off', AUTOPILOT_LOCAL_FIRST: '0', AUTOPILOT_FLEET_QUOTA_JSON_FILE: path.join(home, 'none.json'),
    KIMI_BIN: process.execPath, CLAUDE_BIN: process.execPath };
}
const skipped = (out, model) => new RegExp(`不派.*${model}|${model}.*不派`).test(out);

for (const [label, slug, codeLine, allowed] of [
  ['autopilot code', 'cookys/autopilot', '任務類型：純程式碼', true],
  ['fleet code', 'cookys/fleet', '任務類型：純程式碼', true],
  ['other repo', 'cookys/twgameproject', '任務類型：純程式碼', false],
  ['not declared code', 'cookys/autopilot', '', false],
]) {
  test(`dispatch.js: minimax and kimi ${allowed ? 'pass' : 'are refused'} for ${label}`, () => {
    const repo = repoWith(slug);
    const brief = path.join(repo, 'brief.md');
    fs.writeFileSync(brief, `改 a.js\n${codeLine}\n\n## Acceptance\n\n\`\`\`bash\ntrue\n\`\`\`\n`);
    for (const [engine, model] of [['cc-shim:MiniMax-M4', 'MiniMax-M4'], ['kimi:kimi-code/k3.2-flash', 'k3.2-flash']]) {
      const p = spawnSync(process.execPath, [path.join(root, 'scripts/dispatch.js'), ID, brief, 'S', '--engine', engine, '--repo', repo, '--base', 'HEAD', '--check'], { env: hermetic(), encoding: 'utf8' });
      assert.equal(skipped(p.stdout, model), !allowed, p.stdout + p.stderr);
    }
  });
}

test('cn-limit: AUTOPILOT_TEST_CN_GATE_OFF sentinel bypasses the CN gate like cn-model-dispatch-gate', () => {
  const repo = repoWith('cookys/twgameproject');
  const brief = path.join(repo, 'brief.md');
  fs.writeFileSync(brief, 'say ok\n');
  const args = [path.join(root, 'scripts/lib/cn-limit.js'), 'check', '--runner', 'cc-shim', '--model', 'MiniMax-M3', '--cwd', repo, '--prompt-file', brief];
  assert.equal(spawnSync(process.execPath, args, { encoding: 'utf8', env: hermetic() }).status, 3);
  assert.equal(spawnSync(process.execPath, args, { encoding: 'utf8', env: { ...hermetic(), AUTOPILOT_TEST_CN_GATE_OFF: '1' } }).status, 0);
});

test('resolve: minimax only for declared code in an allowed repo, else claude', () => {
  const run = (slug, kind) => {
    const p = spawnSync(process.execPath, [path.join(root, 'scripts/lib/implementer-order.js'), 'resolve'], {
      cwd: repoWith(slug), encoding: 'utf8', env: { ...hermetic(), AUTOPILOT_IMPLEMENTER_SKIP: 'agy,codex,grok', AUTOPILOT_TASK_KIND: kind } });
    assert.equal(p.status, 0, p.stderr);
    return JSON.parse(p.stdout).model;
  };
  assert.equal(run('cookys/autopilot', 'code'), 'MiniMax-M4');
  assert.equal(run('cookys/autopilot', ''), 'claude-sonnet-5-6');
  assert.equal(run('cookys/twgameproject', 'code'), 'claude-sonnet-5-6');
});
