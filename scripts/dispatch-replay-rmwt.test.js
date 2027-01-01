'use strict';
// Replays the seven recorded dispatch failures (rmwt2…rmwt8) through the entry with a fake
// relay (DISPATCH_ENTRY_RAIL), DISPATCH_ENTRY_PROBE=off, and a throwaway repo, following the
// fixture() style of scripts/dispatch.test.js. The first relay call reproduces the recorded
// outcome (run id cited in each case); the second returns a clean commit. Every case must end
// exit 0 with exactly two relay calls: the entry switches to another engine on its own and the
// second call rides branch -r2. No real engine is ever invoked and nothing touches the network.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { mkTestTmp } = require('./lib/test-tmp');
// The entry keeps its scratch and state under TMPDIR/XDG_STATE_HOME; give it directories that go away with this file.
process.env.TMPDIR = mkTestTmp('dispatch-test-tmp-');
const entry = path.join(__dirname, 'dispatch.js');
const id = '01MBRMWT000000000000000000';
// One fixture per case: temp repo, brief, fake rail, review stub, and a pinned follow-up chain
// (like dispatch.test.js's pinRoster) so the second engine is the same on every host.
function replayFixture(t, firstCall) {
  const root = mkTestTmp('entry-test-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => { const p = spawnSync('git', args, { cwd: root, encoding: 'utf8' }); assert.equal(p.status, 0, p.stderr); };
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.test');
  fs.writeFileSync(path.join(root, 'file.txt'), 'test\n'); git('add', 'file.txt'); git('commit', '-qm', 'initial');
  const brief = path.join(root, 'brief.md');
  fs.writeFileSync(brief, '修改 file.txt\n## Acceptance\n```bash\ntrue\n```\n');
  // First call: the recorded failure body (which itself ends the script). Second call: clean commit.
  const rail = path.join(root, 'rail.sh');
  fs.writeFileSync(rail, `#!/bin/bash\necho "$*" >> "$CALLS"\nn=$(wc -l < "$CALLS")\nif [ "$n" = 1 ]; then\n${firstCall}\nfi\nprintf '{"status":"committed","tip_verify":{"status":"pass"}}\\n'\nexit 0\n`);
  const review = path.join(root, 'review.sh');
  fs.writeFileSync(review, `#!/bin/bash\necho "$*" >> "$REVIEW_CALLS"\nexit "\${REVIEW_EXIT:-0}"\n`);
  // One local family first, then one cloud seat: the follow-up chain is then [local:qwen4-a3b,
  // codex:gpt-6.1-terra] whatever the live model pool says. No model-pool feed or cache, no fleet.
  const table = JSON.parse(fs.readFileSync(path.join(__dirname, 'lib', 'routing-table.json'), 'utf8'));
  table.local_first.switch_order = { S: ['qwen4_35b_local'] };
  table.local_first.size_model_order = { S: ['qwen4-a3b'] };
  table.implementer_order.tiers = [{ seats: [{ key: 'codex', runner: 'codex', model: 'gpt-6.1-terra', effort: 'medium' }] }];
  const tablePath = path.join(root, 'routing-table.json');
  fs.writeFileSync(tablePath, JSON.stringify(table));
  const env = { ...process.env, HOME: root, XDG_STATE_HOME: path.join(root, 'state'), AUTOPILOT_ROUTING_TABLE_PATH: tablePath, AUTOPILOT_HOME: path.join(root, '.autopilot'), AUTOPILOT_FLEET_BIN: path.join(root, 'no-fleet'), DISPATCH_ENTRY_RAIL: rail, DISPATCH_ENTRY_PROBE: 'off', CALLS: path.join(root, 'calls'), DISPATCH_ENTRY_IDLE_MS: '60000', DISPATCH_ENTRY_POLL_MS: '100', DISPATCH_ENTRY_REVIEW: review, REVIEW_CALLS: path.join(root, 'review-calls') };
  const run = (...args) => spawnSync(process.execPath, [entry, id, brief, 'S', '--repo', root, '--base', 'HEAD', ...args], { cwd: root, env, encoding: 'utf8', timeout: 30000 });
  const calls = () => fs.existsSync(env.CALLS) ? fs.readFileSync(env.CALLS, 'utf8').trim().split('\n') : [];
  return { root, brief, run, calls, env };
}
const argOf = (line, name) => { const m = new RegExp(`(?:^|\\s)${name} (\\S+)`).exec(line); return m ? m[1] : ''; };
// The recorded result JSON with its error text, then the recorded agent exit code.
const recordedCall = (status, error, code) => `printf '%s\\n' '${JSON.stringify({ status, error })}'\nexit ${code}`;
function replayCase(t, tag, engine, firstRunner, firstModel, firstCall, recordLine) {
  const f = replayFixture(t, firstCall);
  const r = f.run('--name', `rmwt${tag}`, '--engine', engine);
  const c = f.calls();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(c.length, 2, `expected 2 relay calls:\n${c.join('\n')}`);
  const branch = c.map(l => argOf(l, '--branch'));
  assert.equal(branch[0], `lane/rmwt${tag}`, c[0]);
  assert.equal(branch[1], `lane/rmwt${tag}-r2`, c[1]);
  assert.equal(argOf(c[0], '--runner'), firstRunner, c[0]);
  assert.equal(argOf(c[0], '--model'), firstModel, c[0]);
  const r2 = argOf(c[1], '--runner'), m2 = argOf(c[1], '--model');
  assert.ok(r2 !== firstRunner || m2 !== firstModel, `the second call must switch engine: ${c[1]}`);
  t.diagnostic(`rmwt${tag} | ${recordLine} | 現在：失敗列在重派清單，入口自動換 ${r2}/${m2}、分支 ${branch[1]} 重派，committed 後 exit 0`);
}
// run hetero-1798474860-2137594-5d57: local/Qwen3.8-27B-QUASAR-NVFP4, status question_suspected,
// error "agent produced no commit and ended abnormally (agent exit 1) — likely paused on a
// clarifying question or stalled; worktree kept"（引擎紀錄末行 API Error timeout_stream_idle，跑了 5932 秒）。
test('rmwt2: question_suspected（clarifying question stall）換引擎重派成功', t => {
  replayCase(t, '2', 'local:Qwen3.8-27B-QUASAR-NVFP4', 'local', 'Qwen3.8-27B-QUASAR-NVFP4',
    recordedCall('question_suspected', 'agent produced no commit and ended abnormally (agent exit 1) — likely paused on a clarifying question or stalled; worktree kept', 1),
    'local/Qwen3.8-27B-QUASAR-NVFP4 question_suspected（agent exit 1，末行 API Error timeout_stream_idle，跑了 5932 秒；run hetero-1798474860-2137594-5d57）');
});
// run hetero-1798484633-92670-ccbd: codex/gpt-6.1-terra, status no_op, error "agent exited
// cleanly with no commit — judged nothing was needed (agent exit 0); worktree kept".
test('rmwt3: no_op（agent exit 0，判定不需要做事）換引擎重派成功', t => {
  replayCase(t, '3', 'codex:gpt-6.1-terra', 'codex', 'gpt-6.1-terra',
    recordedCall('no_op', 'agent exited cleanly with no commit — judged nothing was needed (agent exit 0); worktree kept', 0),
    'codex/gpt-6.1-terra no_op（agent exit 0；run hetero-1798484633-92670-ccbd）');
});
// run hetero-1798484715-1259017-648a: 同 rmwt3。
test('rmwt4: no_op（同 rmwt3）換引擎重派成功', t => {
  replayCase(t, '4', 'codex:gpt-6.1-terra', 'codex', 'gpt-6.1-terra',
    recordedCall('no_op', 'agent exited cleanly with no commit — judged nothing was needed (agent exit 0); worktree kept', 0),
    'codex/gpt-6.1-terra no_op（agent exit 0，同 rmwt3；run hetero-1798484715-1259017-648a）');
});
// run hetero-1798484821-2638456-ffd2: 當時沙箱裡驗收整支跳過，引擎回 NO_OP，交出來的提交有
// 84 個檔，其中只有 1 行是真的改動，其餘是 .tmp/ 下的測試殘留。兩段斷言：(a) 驗收輸出 SKIP 時
// 入口在呼叫接力之前印出「整支跳過」（--check 跑，接力 0 次）；(b) dispatch-hetero.sh 的
// core.excludesFile 樣式清單讓 .tmp/ 進不了 git add -A（只重放殘留排除，不重放引擎）。
test('rmwt5: 驗收整支跳過時交件混入 .tmp/ 殘留 — 跳過告示與殘留排除', async t => {
  await t.test('(a) SKIP 的驗收在呼叫接力前印出整支跳過', t2 => {
    // The acceptance sandbox needs a bwrap that can actually start; without one there is nothing
    // to announce, so skip this part and say why.
    const probe = spawnSync('bwrap', ['--die-with-parent', '--unshare-pid', '--unshare-net', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', 'bash', '-c', 'true'], { encoding: 'utf8', timeout: 15000 });
    if (probe.status !== 0) { t2.skip(`本機沒有可用 bwrap（${(probe.stderr || probe.stdout || '').trim().split('\n')[0] || '未知錯誤'}），驗收沙箱起不來，跳過 (a)`); return; }
    const f = replayFixture(t2, '');
    fs.writeFileSync(f.brief, '修改 file.txt\n## Acceptance\n```bash\necho SKIP\n```\n');
    const r = f.run('--check');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /整支跳過/);
    assert.equal(f.calls().length, 0, 'the relay must not be called under --check');
    t2.diagnostic('rmwt5 | 沙箱驗收整支跳過時照樣交件，84 個檔裡只有 1 行真改動（其餘 .tmp/ 殘留；run hetero-1798484821-2638456-ffd2）| 現在：--check 在呼叫接力之前印「整支跳過」，接力 0 次');
  });
  await t.test('(b) rail 的 excludesFile 樣式把 .tmp/ 排除在 git add -A 外', t2 => {
    const f = replayFixture(t2, '');
    // The pattern list lives in one line of the rail; extract it, never copy it by hand.
    const sh = fs.readFileSync(path.join(__dirname, 'dispatch-hetero.sh'), 'utf8');
    const line = sh.split('\n').find(l => /^ *for pattern in .*; do$/.test(l));
    assert.ok(line, 'the pattern line is missing from scripts/dispatch-hetero.sh');
    const patterns = [...line.matchAll(/'([^']*)'/g)].map(m => m[1]);
    assert.ok(patterns.length >= 3, line);
    assert.ok(patterns.includes('.tmp/'), `the recorded residue pattern left the rail: ${patterns.join(' ')}`);
    // Same list, written as an excludesFile of the throwaway repo (the rail keeps it under the
    // worktree's own gitdir, so the shared repo's exclude is untouched).
    const excludesFile = path.join(f.root, '.git', 'autopilot-build-junk-exclude');
    fs.writeFileSync(excludesFile, patterns.join('\n') + '\n');
    fs.mkdirSync(path.join(f.root, '.tmp', 'x'), { recursive: true });
    fs.writeFileSync(path.join(f.root, '.tmp', 'x', 'junk'), 'residue\n');
    fs.appendFileSync(path.join(f.root, 'file.txt'), 'real change\n');
    const git = (args) => { const p = spawnSync('git', args, { cwd: f.root, encoding: 'utf8' }); assert.equal(p.status, 0, p.stderr); return p.stdout; };
    git(['config', 'core.excludesFile', excludesFile]);
    git(['add', '-A']);
    const names = git(['diff', '--cached', '--name-only']).trim().split('\n').filter(Boolean);
    assert.ok(names.includes('file.txt'), `the real change must be staged: ${names.join(' ')}`);
    assert.ok(!names.some(n => n.startsWith('.tmp/')), `.tmp/ residue must not be staged: ${names.join(' ')}`);
    t2.diagnostic('rmwt5 | 當時交件 84 個檔（只有 1 行真改動＋.tmp/ 測試殘留；run hetero-1798484821-2638456-ffd2）| 現在：只重放殘留排除，不重放引擎——excludesFile 樣式讓 .tmp/x/junk 進不了 git add -A，真改動照收');
  });
});
// run hetero-1798485313-822563-abb4: local/Qwen3.8-27B-QUASAR-NVFP4, 起跑 25 秒後被 TERM，
// 沒有任何結果 JSON。假接力第一次直接 kill -TERM $$。
test('rmwt6: 起跑即被 TERM、沒有結果 JSON，換引擎重派成功', t => {
  replayCase(t, '6', 'local:Qwen3.8-27B-QUASAR-NVFP4', 'local', 'Qwen3.8-27B-QUASAR-NVFP4',
    'kill -TERM $$',
    'local/Qwen3.8-27B-QUASAR-NVFP4 起跑 25 秒後被 TERM，沒有結果 JSON（run hetero-1798485313-822563-abb4）');
});
// run hetero-1798485354-1409502-be11: cursor/grok-4.7-low, status engine_unavailable, error
// "engine unavailable (quota_exhausted): worker exited non-zero (agent exit 1); worktree kept".
test('rmwt7: engine_unavailable（quota_exhausted）換引擎重派成功', t => {
  replayCase(t, '7', 'cursor:grok-4.7-low', 'cursor', 'grok-4.7-low',
    recordedCall('engine_unavailable', 'engine unavailable (quota_exhausted): worker exited non-zero (agent exit 1); worktree kept', 1),
    'cursor/grok-4.7-low engine_unavailable（quota_exhausted，agent exit 1；run hetero-1798485354-1409502-be11）');
});
// run hetero-1798485431-2424178-d20c: codex/gpt-6.1-terra, status target_precommit_failed,
// error "target pre-commit hook fail (rc=1); captured commit kept for review".
test('rmwt8: target_precommit_failed 換引擎重派成功', t => {
  replayCase(t, '8', 'codex:gpt-6.1-terra', 'codex', 'gpt-6.1-terra',
    recordedCall('target_precommit_failed', 'target pre-commit hook fail (rc=1); captured commit kept for review', 1),
    'codex/gpt-6.1-terra target_precommit_failed（hook rc=1，commit 留存待查；run hetero-1798485431-2424178-d20c）');
});
