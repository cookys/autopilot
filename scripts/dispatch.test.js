'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { mkTestTmp } = require('./lib/test-tmp');
// Scripts under test keep their log directories under TMPDIR; give them one that goes away with this file.
process.env.TMPDIR = mkTestTmp('dispatch-test-tmp-');
const entry = path.join(__dirname, 'dispatch.js');
const id = '01MAZ2KH0M8PA7RWEECFH80R8E';
function redFileFor(f, commands) {
  const key = commands.length ? JSON.stringify(commands) : '';
  const hash = crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
  return path.join(f.env.XDG_STATE_HOME, 'autopilot', 'dispatch-red', `${id}-${hash}.json`);
}
// Rail that carries tip_verify command tails for verify_failed, so the red
// count's output field is non-empty and assertable.
const tailRail = `#!/bin/bash
echo "$*" >> "$CALLS"
while [ "$#" -gt 0 ]; do if [ "$1" = --prompt-file ]; then cat "$2" > "$PROMPT_CAPTURE"; break; fi; shift; done
n=$(wc -l < "$CALLS")
status=$(sed -n "\${n}p" "$STATUSES")
if [ "$status" = sleep ]; then sleep 5; fi
if [ "$status" = verify_failed ]; then
  printf '{"status":"verify_failed","error":"test reason","tip_verify":{"status":"fail","commit":"abc","source":"brief","commands":[{"cmd":"node --test","rc":1,"duration_s":1,"tail":"FAIL-OUTPUT-%s tail"}]}}\\n' "$n"
else
  printf '{"status":"%s","error":"test reason","tip_verify":{"status":"pass"}}\\n' "$status"
fi
`;
function fixture(t, statuses = ['committed']) {
  const root = mkTestTmp('entry-test-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => { const p = spawnSync('git', args, { cwd: root, encoding: 'utf8' }); assert.equal(p.status, 0, p.stderr); };
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.test');
  fs.writeFileSync(path.join(root, 'file.txt'), 'test\n'); git('add', 'file.txt'); git('commit', '-qm', 'initial');
  const brief = path.join(root, 'brief.md');
  fs.writeFileSync(brief, '修改 file.txt\n## Acceptance\n```bash\ntrue\n```\n');
  const rail = path.join(root, 'rail.sh');
  fs.writeFileSync(rail, `#!/bin/bash\necho "$*" >> "$CALLS"\nwhile [ "$#" -gt 0 ]; do if [ "$1" = --prompt-file ]; then cat "$2" > "$PROMPT_CAPTURE"; break; fi; shift; done\nn=$(wc -l < "$CALLS")\nstatus=$(sed -n "\${n}p" "$STATUSES")\nif [ "$status" = sleep ]; then sleep 5; fi\nprintf '{"status":"%s","error":"test reason","tip_verify":{"status":"pass"}}\\n' "$status"\n`);
  fs.writeFileSync(path.join(root, 'statuses'), statuses.join('\n') + '\n');
  const review = path.join(root, 'review.sh');
  fs.writeFileSync(review, `#!/bin/bash\necho "$*" >> "$REVIEW_CALLS"\nexit "\${REVIEW_EXIT:-0}"\n`);
  const env = { ...process.env, HOME: root, XDG_STATE_HOME: path.join(root, 'state'), DISPATCH_ENTRY_RAIL: rail, DISPATCH_ENTRY_PROBE: 'off', CALLS: path.join(root, 'calls'), STATUSES: path.join(root, 'statuses'), PROMPT_CAPTURE: path.join(root, 'capture'), DISPATCH_ENTRY_IDLE_MS: '200', DISPATCH_ENTRY_POLL_MS: '50', DISPATCH_ENTRY_REVIEW: review, REVIEW_CALLS: path.join(root, 'review-calls') };
  const run = (...args) => spawnSync(process.execPath, [entry, id, brief, 'S', '--repo', root, '--base', 'HEAD', ...args], { cwd: root, env, encoding: 'utf8', timeout: 15000 });
  const calls = () => fs.existsSync(env.CALLS) ? fs.readFileSync(env.CALLS, 'utf8').trim().split('\n') : [];
  const reviewCalls = () => fs.existsSync(env.REVIEW_CALLS) ? fs.readFileSync(env.REVIEW_CALLS, 'utf8').trim().split('\n') : [];
  return { root, brief, run, calls, reviewCalls, env };
}
test('an engine switched off in the table is refused by name, not sent through its endpoint', t => {
  const f = fixture(t); const r = f.run('--engine', 'inkling2');
  assert.match(r.stdout + r.stderr, /inkling2 已停用（long_term_off）/);
  assert.ok(!f.calls().some(c => c.includes('inkling2')));
});
test('missing file is rejected without dispatch', t => { const f = fixture(t); fs.writeFileSync(f.brief, '修改東西\n## Acceptance\n```bash\ntrue\n```\n'); const r = f.run(); assert.equal(r.status, 2); assert.match(r.stdout + r.stderr, /—/); assert.equal(f.calls().length, 0); });
const REMOTE = "echo 'dispatch-hetero: offload: dispatched to ns/build/seat as task 01REMOTE' >&2\n";
function remoteRail(t, body) { // first call runs `body` after the relay line, later calls commit
  const f = fixture(t); const rail = path.join(f.root, 'remote-rail.sh');
  fs.writeFileSync(rail, `#!/bin/bash\necho "$*" >> "$CALLS"\nif [ "$(wc -l < "$CALLS")" -gt 1 ]; then printf '{"status":"committed","tip_verify":{"status":"pass"}}\\n'; exit 0; fi\necho offloaded >> "$AUTOPILOT_ENTRY_STATE_FILE"\n${REMOTE}${body}\n`);
  f.env.DISPATCH_ENTRY_RAIL = rail; return f;
}
test('a relayed run past the idle limit is waited for, not redispatched', t => {
  const f = remoteRail(t, `sleep 2\nprintf '{"status":"committed","tip_verify":{"status":"pass"}}\\n'`);
  const r = f.run(); assert.equal(r.status, 0, r.stdout + r.stderr); assert.equal(f.calls().length, 1);
});
test('a relayed run that really failed still moves to the next engine', t => {
  const f = remoteRail(t, `sleep 1\nprintf '{"status":"failure","error":"remote failed"}\\n'`);
  const r = f.run(); assert.equal(r.status, 0, r.stdout + r.stderr); assert.equal(f.calls().length, 2);
});
test('a relay that lands just as the idle stop fires is not redispatched', t => {
  const f = fixture(t); const rail = path.join(f.root, 'race-rail.sh');
  fs.writeFileSync(rail, `#!/bin/bash\necho "$*" >> "$CALLS"\ntrap 'echo offloaded >> "$AUTOPILOT_ENTRY_STATE_FILE"; ${REMOTE.trim().replace(/'/g, '"')}; echo "{\\"status\\":\\"failure\\"}"; exit 1' TERM\nsleep 5 &\nwait\n`);
  f.env.DISPATCH_ENTRY_RAIL = rail; const r = f.run();
  assert.equal(r.status, 1, r.stdout + r.stderr); assert.equal(f.calls().length, 1); assert.match(r.stdout, /01REMOTE/);
});
for (const [what, body] of [['times out', `printf '{"status":"refused","reason":"offload_wait_timeout","error":"remote task 01REMOTE continues"}\\n'; exit 3`], ['leaves no result', 'exit 1']]) {
  test(`a relayed run whose wait ${what} is not redispatched`, t => {
    const f = remoteRail(t, body); const r = f.run();
    assert.equal(r.status, 1, r.stdout + r.stderr); assert.equal(f.calls().length, 1); assert.match(r.stdout, /01REMOTE/);
  });
}
test('missing acceptance is rejected', t => { const f = fixture(t); fs.writeFileSync(f.brief, '修改 file.txt\n'); assert.equal(f.run().status, 2); });
test('unavailable engine retries with new branch', t => { const f = fixture(t, ['engine_unavailable', 'committed']); const r = f.run('--name', 'case'); assert.equal(r.status, 0, r.stderr + r.stdout); assert.equal(f.calls().length, 2); assert.match(f.calls()[1], /--branch lane\/case-r2/); });
test('no op exhausts three attempts', t => { const f = fixture(t, ['no_op', 'no_op', 'no_op']); const r = f.run('--engine', 'codex:gpt-5.2-codex'); assert.equal(r.status, 1); assert.equal(f.calls().length, 3); assert.equal((r.stdout.match(/no_op/g) || []).length >= 3, true); });
test('question retries', t => { const f = fixture(t, ['question_suspected', 'committed']); assert.equal(f.run().status, 0); assert.equal(f.calls().length, 2); });
test('precondition failure retries on the next engine with the reason in the new question', t => { const f = fixture(t, ['precondition_failed', 'committed']); const r = f.run(); assert.equal(r.status, 0, r.stdout + r.stderr); assert.equal(f.calls().length, 2); const prompt = fs.readFileSync(f.env.PROMPT_CAPTURE, 'utf8'); assert.match(prompt, /## 上次失敗原因（換引擎重派）/); assert.match(prompt, /test reason/); });
test('boundary rejection retries on the next engine with the reason in the new question', t => { const f = fixture(t, ['boundary_rejected', 'committed']); const r = f.run(); assert.equal(r.status, 0, r.stdout + r.stderr); assert.equal(f.calls().length, 2); const prompt = fs.readFileSync(f.env.PROMPT_CAPTURE, 'utf8'); assert.match(prompt, /## 上次失敗原因（換引擎重派）/); assert.match(prompt, /test reason/); });
test('three precondition failures stop and print every attempt reason, not just paths', t => { const f = fixture(t, ['precondition_failed', 'precondition_failed', 'precondition_failed']); const r = f.run('--engine', 'codex:gpt-5.2-codex'); assert.equal(r.status, 1, r.stdout + r.stderr); assert.equal(f.calls().length, 3); assert.equal((r.stdout.match(/precondition_failed、test reason/g) || []).length, 3); });
test('reason falls back to the status string when the result carries no error', t => {
  const f = fixture(t, ['precondition_failed']);
  // Dedicated rail: a result JSON with NO error field and an empty stderr log — the
  // printed reason must fall back to the status string, never be empty (01MB34Q1 item 5).
  const rail = path.join(f.root, 'rail-no-error.sh');
  fs.writeFileSync(rail, '#!/bin/bash\necho "$*" >> "$CALLS"\nprintf \'{"status":"precondition_failed"}\\n\'\n');
  const r = spawnSync(process.execPath, [entry, id, f.brief, 'S', '--repo', f.root, '--base', 'HEAD', '--engine', 'codex:gpt-5.2-codex'], { cwd: f.root, env: { ...f.env, DISPATCH_ENTRY_RAIL: rail }, encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(f.calls().length, 3);
  assert.match(r.stdout, /precondition_failed、precondition_failed、/, 'reason must fall back to the status string, never empty');
});
test('dirty main checkout is reported and does not block dispatch', t => { const f = fixture(t, ['committed']); fs.writeFileSync(path.join(f.root, 'uncommitted.txt'), 'dirty\n'); const r = f.run(); assert.equal(r.status, 0, r.stdout + r.stderr); assert.match(r.stdout, /主 checkout 有未提交變更（\d+ 個路徑），靠 sparse 重試或 clone-pool 固定副本處理，不擋派工/); assert.equal(f.calls().length, 1); });
test('idle child is terminated and retried', t => { const f = fixture(t, ['sleep', 'committed']); const r = f.run(); assert.equal(r.status, 0, r.stdout + r.stderr); assert.equal(f.calls().length, 2); });
test('idle stop says so as the reason; cleanup notes are never the failure reason', t => {
  // Fleet-Task 01MB575KFNR1GPFP6HVDW5PNJT: the rail's lock cleanup prints last on stderr, and that line was
  // reported as why the attempt failed and handed to the next engine.
  const note = 'digest-lock: could not verify holder of digest:X; leaving lock untouched (list query failed or the row is not ours)';
  const run = (body) => {
    const f = fixture(t, ['sleep', 'committed']);
    const rail = path.join(f.root, 'rail-note.sh');
    fs.writeFileSync(rail, `#!/bin/bash\necho "$*" >> "$CALLS"\nwhile [ "$#" -gt 0 ]; do if [ "$1" = --prompt-file ]; then cat "$2" > "$PROMPT_CAPTURE"; break; fi; shift; done\n${body}\n`);
    const r = spawnSync(process.execPath, [entry, id, f.brief, 'S', '--repo', f.root, '--base', 'HEAD'], { cwd: f.root, env: { ...f.env, DISPATCH_ENTRY_RAIL: rail, DISPATCH_ENTRY_IDLE_MS: '1200' }, encoding: 'utf8', timeout: 15000 });
    return { r, prompt: fs.readFileSync(f.env.PROMPT_CAPTURE, 'utf8') };
  };
  const ok = `printf '{"status":"committed","tip_verify":{"status":"pass"}}\\n'`;
  const idle = run(`if [ "$(wc -l < "$CALLS")" = 1 ]; then trap 'echo "${note}" >&2; exit 143' TERM; sleep 8 & wait; fi\n${ok}`);
  assert.equal(idle.r.status, 0, idle.r.stdout + idle.r.stderr);
  assert.match(idle.prompt, /## 上次失敗原因（換引擎重派）\n0\.02 分鐘沒改動\n/);
  assert.doesNotMatch(idle.prompt, /digest-lock/);
  const died = run(`if [ "$(wc -l < "$CALLS")" = 1 ]; then echo 'engine exploded' >&2; echo '${note}' >&2; echo 'digest-lock: could not release digest:X; the TTL expires it' >&2; exit 1; fi\n${ok}`);
  assert.match(died.prompt, /## 上次失敗原因（換引擎重派）\nengine exploded\n/);
});
// Fleet-Task 01MB575KFNR1GPFP6HVDW5PNJT: the idle stop judges a local worktree. A forwarded run has none here,
// and a tip verify changes nothing in it, so neither may be stopped for being quiet.
function quietRail(t, body, idleMs = 1200) {
  const f = fixture(t, []);
  const rail = path.join(f.root, 'rail-quiet.sh');
  fs.writeFileSync(rail, `#!/bin/bash\necho "$*" >> "$CALLS"\nwhile [ "$#" -gt 0 ]; do if [ "$1" = --prompt-file ]; then cat "$2" > "$PROMPT_CAPTURE"; break; fi; shift; done\ndone_ok() { printf '{"status":"committed","tip_verify":{"status":"pass"}}\\n'; }\nif [ "$(wc -l < "$CALLS")" != 1 ]; then done_ok; exit 0; fi\nmark() { printf '%s\\n' "$1" > "$AUTOPILOT_ENTRY_STATE_FILE"; }\n${body}\n`);
  const r = spawnSync(process.execPath, [entry, id, f.brief, 'S', '--repo', f.root, '--base', 'HEAD'], { cwd: f.root, env: { ...f.env, DISPATCH_ENTRY_RAIL: rail, DISPATCH_ENTRY_IDLE_MS: String(idleMs) }, encoding: 'utf8', timeout: 30000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return f;
}
const stoppedAsIdle = f => { assert.equal(f.calls().length, 2); assert.match(fs.readFileSync(f.env.PROMPT_CAPTURE, 'utf8'), /上次失敗原因（換引擎重派）\n0\.0\d 分鐘沒改動\n/); };
test('a forwarded run is not stopped for having no local changes', t => {
  const f = quietRail(t, `mark offloaded\nsleep 3; done_ok`);
  assert.equal(f.calls().length, 1);
});
test('a local run in its tip verify is not idle', t => {
  const f = quietRail(t, `mark "verify_until=$(( $(date +%s) + 60 ))"\nsleep 3; done_ok`);
  assert.equal(f.calls().length, 1);
});
test('an offload line on stderr does not exempt a quiet run', t => {
  stoppedAsIdle(quietRail(t, `echo 'dispatch-hetero: offload: dispatched to ns/build/seat as task 01TASK' >&2\nsleep 8; done_ok`));
});
test('a verify mark that has expired does not exempt a quiet run', t => {
  // the manifest stamp is what an engine or a mark nobody cleared could leave behind
  stoppedAsIdle(quietRail(t, `mf="$PWD/.git/quiet.manifest.json"; printf '{"worktree":"%s","verify_started_epoch":1}\\n' "$PWD" > "$mf"; echo "dispatch-hetero: run_id=x manifest=$mf log=x" >&2\nmark verify_until=1\nsleep 8; done_ok`));
});
// two candidate worktrees, each with the manifest the rail would write for it
const trees = `w() { git init -q "$PWD/$1"; printf '{"worktree":"%s"}\\n' "$PWD/$1" > "$PWD/$1.manifest.json"; }\nat() { mark "manifest=$PWD/$1.manifest.json"; }\nbusy() { for i in $(seq 16); do echo $i > "$1/f$i"; sleep 0.3; done; }\n`;
test('a manifest line on stderr does not move the worktree the entry watches', t => {
  stoppedAsIdle(quietRail(t, `${trees}w real; w fake; at real\necho "dispatch-hetero: run_id=x manifest=$PWD/fake.manifest.json log=x" >&2\nbusy fake; done_ok`, 2000));
});
test('after the rail moves to another candidate the entry watches that worktree', t => {
  const f = quietRail(t, `${trees}w one; w two; at one\nsleep 0.5; at two\nbusy two; done_ok`, 2000);
  assert.equal(f.calls().length, 1);
});
test('prompt includes sandbox notice', t => { const f = fixture(t); assert.equal(f.run().status, 0); const prompt = fs.readFileSync(f.env.PROMPT_CAPTURE, 'utf8'); assert.match(prompt, /沙箱須知/); assert.match(prompt, /git fetch/); });
test('extra argument is rejected', t => { const f = fixture(t); assert.notEqual(f.run('extra').status, 0); });
test('committed with passing tip verification reports tested', t => { const f = fixture(t); assert.match(f.run().stdout, /測試通過（沙箱外補跑）/); });
test('target pre-commit failure retries', t => { const f = fixture(t, ['target_precommit_failed', 'committed']); assert.equal(f.run().status, 0); assert.equal(f.calls().length, 2); });
test('--repo works when started from an unrelated directory', t => {
  const f = fixture(t);
  const elsewhere = mkTestTmp('entry-elsewhere-');
  t.after(() => fs.rmSync(elsewhere, { recursive: true, force: true }));
  const r = spawnSync(process.execPath, [entry, id, path.relative(elsewhere, f.brief), 'S', '--repo', f.root, '--base', 'HEAD'], { cwd: elsewhere, env: f.env, encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(f.calls()[0], new RegExp(`--repo-root ${f.root} `));
});
test('unknown base is named with the repo', t => { const f = fixture(t); const r = spawnSync(process.execPath, [entry, id, f.brief, 'S', '--repo', f.root, '--base', 'no-such-ref'], { cwd: f.root, env: f.env, encoding: 'utf8', timeout: 15000 }); assert.equal(r.status, 2); assert.match(r.stdout, /找不到提交 no-such-ref/); assert.equal(f.calls().length, 0); });
test('the same engine is never tried twice', t => { const f = fixture(t, ['engine_unavailable', 'engine_unavailable', 'engine_unavailable']); const r = f.run('--engine', 'local:qwen4-a3b'); const summary = JSON.parse(r.stdout.trim().split('\n').at(-1)); const tried = summary.attempts.map(a => a.engine.replace(/^local:/, '')); assert.equal(new Set(tried).size, tried.length, tried.join()); });
// Fleet-Task 01MAEA6AGY0KW7Y5V3JM6HWT3K: the daily entry gives the four remote engines
// the same --sandbox bwrap the local seat carries; the rail's host-root arm then masks
// $HOME for them (sandbox_setup). One set check in attempt() covers all five runners.
test('the four remote engines ride --sandbox bwrap from the daily entry, local unchanged', t => {
  for (const [engine, runner] of [['codex:gpt-5.2-codex', 'codex'], ['grok:grok-4.5', 'grok'], ['agy:gemini-3.7-flash-high', 'agy'], ['cursor:cursor-grok-4.5-high', 'cursor'], ['local:qwen4-a3b', 'local']]) {
    const f = fixture(t);
    const r = f.run('--engine', engine);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(f.calls().length, 1, engine);
    const call = f.calls()[0];
    assert.ok(call.includes(`--runner ${runner} `), `${engine}: ${call}`);
    assert.ok(call.includes('--sandbox bwrap'), `${engine} must ride bwrap: ${call}`);
  }
});
test('cc-shim and opencode engines get no --sandbox flag from the daily entry', t => {
  for (const engine of ['cc-shim:some-model', 'opencode:opencode-go/some-model']) {
    const f = fixture(t);
    const r = f.run('--engine', engine);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(f.calls().length, 1, engine);
    assert.ok(!f.calls()[0].includes('--sandbox'), `${engine} must not carry --sandbox: ${f.calls()[0]}`);
  }
});
// The swap tests assert WHICH engine is left after two reds, so they bring their own roster: one local engine family
// plus one cloud seat. The live S chain (routing table, and the hub's model-pool dispatch_defaults) also holds other
// local families (the llmgw gateway), which the swap rule rightly treats as different engines.
function pinRoster(f) {
  const table = JSON.parse(fs.readFileSync(path.join(__dirname, 'lib', 'routing-table.json'), 'utf8'));
  table.local_first.switch_order = { S: ['qwen4_35b_local'] };
  table.local_first.size_model_order = { S: ['qwen4-a3b'] };
  table.implementer_order.tiers = [{ seats: [{ key: 'codex', runner: 'codex', model: 'gpt-6.1-terra', effort: 'medium' }] }];
  f.env.AUTOPILOT_ROUTING_TABLE_PATH = path.join(f.root, 'routing-table.json');
  fs.writeFileSync(f.env.AUTOPILOT_ROUTING_TABLE_PATH, JSON.stringify(table));
  // No model-pool feed or cache: its dispatch_defaults outrank the routing table.
  f.env.AUTOPILOT_HOME = path.join(f.root, '.autopilot');
  f.env.AUTOPILOT_FLEET_BIN = path.join(f.root, 'no-fleet');
}
test('two reds: third run swaps engine and brief carries both previous outputs', t => {
  const f = fixture(t, ['verify_failed', 'verify_failed', 'verify_failed']);
  pinRoster(f);
  fs.writeFileSync(f.env.DISPATCH_ENTRY_RAIL, tailRail);
  assert.equal(f.run('--engine', 'local:qwen4-a3b').status, 1);
  assert.equal(f.run('--engine', 'local:qwen4-a3b').status, 1);
  const r3 = f.run('--engine', 'local:qwen4-a3b');
  assert.equal(r3.status, 1, r3.stdout + r3.stderr);
  const calls = f.calls();
  assert.equal(calls.length, 3);
  assert.match(calls[0], /--runner local/);
  assert.match(calls[1], /--runner local/);
  assert.match(calls[2], /--runner codex/);
  const prompt = fs.readFileSync(f.env.PROMPT_CAPTURE, 'utf8');
  assert.match(prompt, /## 前兩次驗收失敗輸出/);
  assert.match(prompt, /FAIL-OUTPUT-1/);
  assert.match(prompt, /FAIL-OUTPUT-2/);
  assert.doesNotMatch(prompt, /FAIL-OUTPUT-3/);
  assert.match(r3.stdout, /驗收紅已 3 次（含換過引擎），停下回報：.*qwen4-a3b.*qwen4-a3b.*codex:gpt-6\.1-terra/);
  const reds = JSON.parse(fs.readFileSync(redFileFor(f, ['true']), 'utf8')).reds;
  assert.equal(reds.length, 3);
  assert.equal(reds.map(r => r.model).join(','), 'qwen4-a3b,qwen4-a3b,gpt-6.1-terra');
  const r4 = f.run('--engine', 'local:qwen4-a3b');
  assert.equal(r4.status, 1);
  assert.match(r4.stdout, /驗收紅已 3 次（含換過引擎），停下回報/);
  assert.equal(f.calls().length, 3);
});
test('green after reds clears the red count', t => {
  const f = fixture(t, ['verify_failed', 'committed']);
  const file = redFileFor(f, ['true']);
  assert.equal(f.run().status, 1);
  assert.ok(fs.existsSync(file), 'red count file missing after a red');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).reds.length, 1);
  const r2 = f.run();
  assert.equal(r2.status, 0, r2.stdout + r2.stderr);
  assert.ok(!fs.existsSync(file), 'red count file should be deleted on green');
});
test('different acceptance commands count separately', t => {
  const f = fixture(t, ['verify_failed', 'verify_failed', 'committed']);
  assert.equal(f.run('--engine', 'local:qwen4-a3b').status, 1);
  assert.equal(f.run('--engine', 'local:qwen4-a3b').status, 1);
  fs.writeFileSync(f.brief, '修改 file.txt\n## Acceptance\n```bash\nnode --version\n```\n');
  const r3 = f.run('--engine', 'local:qwen4-a3b');
  assert.equal(r3.status, 0, r3.stdout + r3.stderr);
  const calls = f.calls();
  assert.equal(calls.length, 3);
  assert.match(calls[2], /--runner local/);
  assert.doesNotMatch(fs.readFileSync(f.env.PROMPT_CAPTURE, 'utf8'), /前兩次驗收失敗輸出/);
  assert.ok(!fs.existsSync(redFileFor(f, ['node --version'])), 'new acceptance set must start at zero');
  assert.equal(JSON.parse(fs.readFileSync(redFileFor(f, ['true']), 'utf8')).reds.length, 2, 'old acceptance set keeps its reds');
});
test('two reds with every candidate used exits 2 without dispatching', t => {
  const f = fixture(t, ['verify_failed', 'verify_failed']);
  pinRoster(f);
  assert.equal(f.run('--engine', 'local:qwen4-a3b').status, 1);
  assert.equal(f.run('--engine', 'codex:gpt-6.1-terra').status, 1);
  const r3 = f.run('--engine', 'local:qwen4-a3b');
  assert.equal(r3.status, 2);
  assert.match(r3.stdout + r3.stderr, /沒有可換的引擎/);
  assert.equal(f.calls().length, 2);
});
test('corrupt red count file is treated as empty', t => {
  const f = fixture(t, ['verify_failed', 'committed']);
  const file = redFileFor(f, ['true']);
  assert.equal(f.run().status, 1);
  fs.writeFileSync(file, '{not json');
  const r2 = f.run();
  assert.equal(r2.status, 0, r2.stdout + r2.stderr);
  assert.ok(!fs.existsSync(file), 'corrupt file should be treated as empty, then cleared on green');
});
test('--check does not touch the red count file', t => {
  const f = fixture(t, []);
  const file = redFileFor(f, ['true']);
  assert.equal(f.run('--check').status, 0);
  assert.ok(!fs.existsSync(file), '--check must not create the red count file');
  const seed = JSON.stringify({ reds: [{ engine: 'seed', runner: 'local', model: 'qwen4-a3b', output: 'x', at: '2026-01-01T00:00:00Z' }] });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, seed);
  assert.equal(f.run('--check').status, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), seed, '--check must not rewrite the red count file');
});
// Round-2 review negative controls (01MAZ2KH0M8PA7RWEECFH80R8E findings
// concurrent-red-counts, red-count-write-failure, acceptance-key-collision).
test('concurrent runs serialize the red count so no red is lost', async t => {
  const f = fixture(t, ['verify_failed']);
  const file = redFileFor(f, ['true']);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const seed = { engine: 'seed', runner: 'local', model: 'm', output: 'TAIL-SEED', at: '2026-01-01T00:00:00Z' };
  fs.writeFileSync(file, JSON.stringify({ reds: [seed] }));
  const railA = path.join(f.root, 'rail-a.sh');
  fs.writeFileSync(railA, `#!/bin/bash\nsleep 6\nprintf '{"status":"verify_failed","error":"a","tip_verify":{"status":"fail","commands":[{"cmd":"true","rc":1,"duration_s":1,"tail":"TAIL-A"}]}}\\n'\n`);
  const railB = path.join(f.root, 'rail-b.sh');
  fs.writeFileSync(railB, `#!/bin/bash\nprintf '{"status":"verify_failed","error":"b","tip_verify":{"status":"fail","commands":[{"cmd":"true","rc":1,"duration_s":1,"tail":"TAIL-B"}]}}\\n'\n`);
  const envFor = rail => ({ ...f.env, DISPATCH_ENTRY_RAIL: rail, DISPATCH_ENTRY_IDLE_MS: '60000' });
  const args = [entry, id, f.brief, 'S', '--repo', f.root, '--base', 'HEAD'];
  // A loads the single seeded red and stalls in its rail; B loads the same red,
  // fails, and saves while A is still in flight. A must re-read under a lock
  // instead of overwriting B's red with its own stale snapshot.
  const aDone = new Promise(resolve => {
    const child = spawn(process.execPath, args, { cwd: f.root, env: envFor(railA), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { out += d; });
    const guard = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 25000);
    child.on('close', code => { clearTimeout(guard); resolve({ code, out }); });
  });
  await new Promise(r => setTimeout(r, 3000));
  const b = spawnSync(process.execPath, args, { cwd: f.root, env: envFor(railB), encoding: 'utf8', timeout: 15000 });
  const a = await aDone;
  assert.equal(b.status, 1, b.stdout + b.stderr);
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, /驗收紅已 3 次/);
  const reds = JSON.parse(fs.readFileSync(file, 'utf8')).reds;
  assert.equal(reds.length, 3, JSON.stringify(reds));
  assert.deepEqual(reds.map(r => r.output), ['TAIL-SEED', 'TAIL-B', 'TAIL-A']);
});
test('unwritable red-count directory stops the run before any engine is tried', t => {
  const f = fixture(t, ['verify_failed']);
  const dir = path.join(f.env.XDG_STATE_HOME, 'autopilot', 'dispatch-red');
  fs.mkdirSync(dir, { recursive: true });
  fs.chmodSync(dir, 0o500);
  try {
    const r = f.run();
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stdout + r.stderr, /不可寫/);
    assert.equal(f.calls().length, 0);
  } finally {
    fs.chmodSync(dir, 0o755);
  }
});
test('a red that cannot be persisted stops the run instead of warning and carrying on', t => {
  const f = fixture(t, ['verify_failed']);
  const file = redFileFor(f, ['true']);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.mkdirSync(file); // a directory on the count-file path: every write fails
  const r = f.run();
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /錯誤：驗收紅計數寫不進去/);
  assert.doesNotMatch(r.stdout, /log_dir/);
  assert.equal(f.calls().length, 1);
});
test('acceptance key does not collide when the same lines split across fences', t => {
  const f = fixture(t, ['verify_failed', 'verify_failed', 'verify_failed']);
  fs.writeFileSync(f.brief, '修改 file.txt\n## Acceptance\n```bash\necho a\necho b\n```\n');
  assert.equal(f.run('--engine', 'local:qwen4-a3b').status, 1);
  assert.equal(f.run('--engine', 'local:qwen4-a3b').status, 1);
  const fileA = redFileFor(f, ['echo a\necho b']);
  assert.equal(JSON.parse(fs.readFileSync(fileA, 'utf8')).reds.length, 2);
  // The same two lines in two fences: join('\n') keys collide (round-1 review
  // acceptance-key-collision); the JSON key must not, and run 3 starts fresh.
  fs.writeFileSync(f.brief, '修改 file.txt\n## Acceptance\n```bash\necho a\n```\n\n```bash\necho b\n```\n');
  const fileB = redFileFor(f, ['echo a', 'echo b']);
  assert.notEqual(fileA, fileB, 'the two acceptance sets must hash differently');
  const r3 = f.run('--engine', 'local:qwen4-a3b');
  assert.equal(r3.status, 1, r3.stdout + r3.stderr);
  const calls = f.calls();
  assert.equal(calls.length, 3);
  assert.match(calls[2], /--runner local/, 'run 3 must not inherit runs 1-2 reds and swap engine');
  assert.doesNotMatch(fs.readFileSync(f.env.PROMPT_CAPTURE, 'utf8'), /前兩次驗收失敗輸出/);
  assert.equal(JSON.parse(fs.readFileSync(fileB, 'utf8')).reds.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(fileA, 'utf8')).reds.length, 2);
});
// Fleet-Task 01MATM9N9QED9CK59VGQ7T1CK0: the entry owns the branch lifecycle, so it hands the
// rail the AUTOPILOT_ENTRY_AUTO_PUBLISH flag (which lets the rail auto-push a committed branch
// to origin). It must NOT pass --publish-branch: an explicit flag turns a failed push into a
// refused receipt, and the public-repo / strict-contract preflight refuses it outright.
test('dispatch entry sets AUTOPILOT_ENTRY_AUTO_PUBLISH=1 for the rail', t => {
  const f = fixture(t);
  // Dedicated rail: records the args AND the auto-publish flag it was spawned with, so the
  // assertion reads what the rail actually saw rather than what dispatch.js intended.
  const rail = path.join(f.root, 'rail-autopublish.sh');
  fs.writeFileSync(rail, '#!/bin/bash\nprintf \'%s\\n\' "AUTOPILOT_ENTRY_AUTO_PUBLISH=${AUTOPILOT_ENTRY_AUTO_PUBLISH:-<unset>}" >> "$CALLS"\necho "$*" >> "$CALLS"\nprintf \'{"status":"committed","commit":"0123456789abcdef0123456789abcdef01234567","tip_verify":{"status":"pass"}}\\n\'\n');
  const r = spawnSync(process.execPath, [entry, id, f.brief, 'S', '--repo', f.root, '--base', 'HEAD'], { cwd: f.root, env: { ...f.env, DISPATCH_ENTRY_RAIL: rail }, encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const calls = f.calls();
  assert.equal(calls.length, 2, `expected one flag line and one arg line\n${calls.join('\n')}`);
  assert.ok(calls[0] === 'AUTOPILOT_ENTRY_AUTO_PUBLISH=1', `the rail must be spawned with the flag set to 1, saw: ${calls[0]}`);
  assert.ok(!calls[1].includes('--publish-branch'), `the entry must not pass --publish-branch\n${calls[1]}`);
test('committed with passing tip_verify chains review once with branch and fleet-task', t => {
  const f = fixture(t, ['committed']);
  const r = f.run('--name', 'case');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(f.reviewCalls().length, 1);
  assert.match(f.reviewCalls()[0], /--from-branch lane\/case/);
  assert.match(f.reviewCalls()[0], new RegExp(`--fleet-task ${id}`));
  assert.match(f.reviewCalls()[0], /--branch lane\/case/);
  const summary = JSON.parse(r.stdout.trim().split('\n').at(-1));
  assert.equal(summary.review.status, 'ok');
  assert.equal(summary.review.exit, 0);
});
test('review stub exit 1 records failed, prints next line, dispatch still exits 0', t => {
  const f = fixture(t, ['committed']);
  const r = spawnSync(process.execPath, [entry, id, f.brief, 'S', '--repo', f.root, '--base', 'HEAD', '--name', 'case'], { cwd: f.root, env: { ...f.env, REVIEW_EXIT: '1' }, encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(f.reviewCalls().length, 1);
  const summary = JSON.parse(r.stdout.trim().split('\n').at(-1));
  assert.equal(summary.review.status, 'failed');
  assert.equal(summary.review.exit, 1);
  assert.match(r.stdout, /下一步（審查）：bash .*--branch '?lane\/case'?/);
});
test('DISPATCH_ENTRY_CHAIN_REVIEW=off skips review and prints next line', t => {
  const f = fixture(t, ['committed']);
  const r = spawnSync(process.execPath, [entry, id, f.brief, 'S', '--repo', f.root, '--base', 'HEAD', '--name', 'case'], { cwd: f.root, env: { ...f.env, DISPATCH_ENTRY_CHAIN_REVIEW: 'off' }, encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(f.reviewCalls().length, 0);
  const summary = JSON.parse(r.stdout.trim().split('\n').at(-1));
  assert.equal(summary.review.status, 'skipped');
  assert.equal(summary.review.exit, null);
  assert.match(r.stdout, /下一步（審查）：bash .*--branch '?lane\/case'?/);
});
test('verify_failed does not chain review', t => {
  const f = fixture(t, ['verify_failed']);
  const r = f.run();
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(f.reviewCalls().length, 0);
});
});
// Fleet-Task: dispatch-entry-auto-review — a committed-but-untested delivery still starts
// auto-review.js detached; passing tip_verify keeps the chained review path unchanged.
function autoReviewFixture(t) {
  const f = fixture(t);
  const untestedRail = path.join(f.root, 'rail-untested.sh');
  fs.writeFileSync(untestedRail, '#!/bin/bash\necho "$*" >> "$CALLS"\nprintf \'{"status":"committed","commit":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","tip_verify":{"status":"no_matching_test"}}\\n\'\n');
  const fakeAr = path.join(f.root, 'fake-auto-review.js');
  const callsFile = path.join(f.root, 'auto-review-calls');
  fs.writeFileSync(fakeAr, `require('node:fs').writeFileSync(${JSON.stringify(callsFile)}, process.argv.slice(2).join(' '));\n`);
  // The caller's own switches must not leak in (a lane started with chaining off would turn this red).
  delete f.env.DISPATCH_ENTRY_CHAIN_REVIEW; delete f.env.AUTOPILOT_AUTO_REVIEW;
  f.env.TICKET_RUN_AUTO_REVIEW = fakeAr;
  f.env.AUTOPILOT_AUTO_REVIEW_STATE_DIR = path.join(f.root, 'ar-state');
  return { f, untestedRail, callsFile };
}
const waitForFile = async (file, ms) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fs.existsSync(file)) return true;
    await new Promise(r => setTimeout(r, 50));
  }
  return fs.existsSync(file);
};
test('committed with no_matching_test starts auto-review once with task, head and runner', async t => {
  const { f, untestedRail, callsFile } = autoReviewFixture(t);
  f.env.DISPATCH_ENTRY_RAIL = untestedRail;
  const r = spawnSync(process.execPath, [entry, id, f.brief, 'S', '--repo', f.root, '--base', 'HEAD'], { cwd: f.root, env: f.env, encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(await waitForFile(callsFile, 5000), true, 'auto-review was not called');
  const args = fs.readFileSync(callsFile, 'utf8');
  assert.match(args, new RegExp(`--task ${id}`));
  assert.match(args, /--head a{40}/);
  assert.match(args, /--impl-runner /);
  assert.equal(f.reviewCalls().length, 0);
});
test('AUTOPILOT_AUTO_REVIEW=0 suppresses auto-review for an untested commit', async t => {
  const { f, untestedRail, callsFile } = autoReviewFixture(t);
  f.env.DISPATCH_ENTRY_RAIL = untestedRail;
  f.env.AUTOPILOT_AUTO_REVIEW = '0';
  const r = spawnSync(process.execPath, [entry, id, f.brief, 'S', '--repo', f.root, '--base', 'HEAD'], { cwd: f.root, env: f.env, encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  await new Promise(r => setTimeout(r, 500));
  assert.equal(fs.existsSync(callsFile), false, 'auto-review must not run when disabled');
});
test('committed with passing tip_verify chains review and never starts auto-review', async t => {
  const { f, callsFile } = autoReviewFixture(t);
  const r = spawnSync(process.execPath, [entry, id, f.brief, 'S', '--repo', f.root, '--base', 'HEAD'], { cwd: f.root, env: f.env, encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(f.reviewCalls().length, 1);
  await new Promise(r => setTimeout(r, 500));
  assert.equal(fs.existsSync(callsFile), false, 'auto-review must not run when tip_verify passed');
});
// 01MB00GJ5G8D285VQTNG9QSSMZ: three unready local seats used up all three attempts, so no cloud seat ran.
test('local seats whose endpoint cannot be made ready are dropped before the run; a cloud seat gets the work', t => {
  const f = fixture(t); delete f.env.DISPATCH_ENTRY_PROBE;
  for (const n of ['QWEN4_35B_LOCAL', 'LLMGW', 'GLM_LOCAL', 'QWEN_LOCAL']) f.env[`AUTOPILOT_ENDPOINT_${n}_URL`] = 'http://127.0.0.1:9';
  const r = f.run(); assert.equal(r.status, 0, r.stdout + r.stderr);
  // Without a gateway token the resolver answers 'endpoint not ready'; with one it is ready and the probe
  // itself is refused on port 9 ('unreachable'). Both drop the seat; the assertions below are the behaviour.
  assert.match(r.stdout, /不可用：(endpoint not ready|unreachable)/);
  assert.equal(f.calls().length, 1); assert.doesNotMatch(f.calls()[0], /--runner local|--endpoint \S*(local|llmgw)/);
});
// Scratch-residue tests: the entry allocates its scratch directory under lib/test-tmp's tmpBase(),
// which honours TMPDIR, so pointing TMPDIR at a directory this test owns makes every leak visible.
// The attempt logs must survive the scratch directory in the state tree, and an interrupt must not
// leave the scratch directory behind either.
const waitFor = async (fn, ms) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await new Promise(r => setTimeout(r, 50));
  }
  return fn();
};
function scratchFixture(t, statuses = ['committed']) {
  const f = fixture(t, statuses);
  const tmp = fs.mkdtempSync(path.join(f.root, 'scratch-'));
  f.env.TMPDIR = tmp;
  const leftovers = () => fs.readdirSync(tmp).filter(n => n.startsWith('dispatch-hetero-entry'));
  return { ...f, tmp, leftovers };
}
const summaryOf = out => JSON.parse(out.trim().split('\n').at(-1));
test('a finished dispatch leaves no scratch directory and keeps the attempt log', t => {
  const f = scratchFixture(t);
  // The attempt log is the rail's stderr, so give it something to say: an empty file would pass
  // an existence check without proving the copy carried anything across.
  const rail = path.join(f.root, 'rail-loud.sh');
  fs.writeFileSync(rail, '#!/bin/bash\necho "$*" >> "$CALLS"\necho "rail stderr line" >&2\nprintf \'{"status":"committed","tip_verify":{"status":"pass"}}\\n\'\n');
  f.env.DISPATCH_ENTRY_RAIL = rail;
  const r = f.run();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(f.leftovers(), [], 'scratch directory outlived the run');
  const logDir = summaryOf(r.stdout).log_dir;
  assert.ok(logDir.startsWith(path.join(f.env.XDG_STATE_HOME, 'autopilot', 'dispatch-entry-logs')), `log_dir outside the state tree: ${logDir}`);
  const kept = path.join(logDir, 'attempt-1.log');
  assert.ok(fs.existsSync(kept), `attempt log not retained in ${logDir}`);
  assert.match(fs.readFileSync(kept, 'utf8'), /rail stderr line/, 'retained attempt log lost its content');
});
test('a red dispatch and an all-engines-failed dispatch leave no scratch directory either', t => {
  const red = scratchFixture(t, ['verify_failed']);
  const rr = red.run();
  assert.equal(rr.status, 1, rr.stdout + rr.stderr);
  assert.deepEqual(red.leftovers(), [], 'scratch directory outlived a red run');
  assert.ok(fs.existsSync(path.join(summaryOf(rr.stdout).log_dir, 'attempt-1.log')), 'red run kept no attempt log');
  const dead = scratchFixture(t, ['no_op', 'no_op', 'no_op']);
  const dr = dead.run('--engine', 'codex:gpt-5.2-codex');
  assert.equal(dr.status, 1, dr.stdout + dr.stderr);
  assert.deepEqual(dead.leftovers(), [], 'scratch directory outlived an all-engines-failed run');
  const logDir = summaryOf(dr.stdout).log_dir;
  for (const n of [1, 2, 3]) assert.ok(fs.existsSync(path.join(logDir, `attempt-${n}.log`)), `attempt-${n}.log not retained`);
});
test('the red-count write failure names the retained log directory, not the removed scratch one', t => {
  const f = scratchFixture(t, ['verify_failed']);
  const file = redFileFor(f, ['true']);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.mkdirSync(file); // a directory on the count-file path: every write fails
  const r = f.run();
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.deepEqual(f.leftovers(), [], 'scratch directory outlived the fail-closed return');
  const named = /log：(.+)）/.exec(r.stdout);
  assert.ok(named, `no log path printed:\n${r.stdout}`);
  assert.ok(fs.existsSync(path.join(named[1], 'attempt-1.log')), `printed log path has no retained log: ${named[1]}`);
});
test('an interrupt mid-run removes the scratch directory', async t => {
  const f = scratchFixture(t, ['sleep']);
  const rail = path.join(f.root, 'rail-slow.sh');
  // Long enough to still be running when the signal lands; the idle stop is pushed out of the way.
  fs.writeFileSync(rail, '#!/bin/bash\necho "$*" >> "$CALLS"\nsleep 30\nprintf \'{"status":"committed"}\\n\'\n');
  const child = spawn(process.execPath, [entry, id, f.brief, 'S', '--repo', f.root, '--base', 'HEAD'], { cwd: f.root, env: { ...f.env, DISPATCH_ENTRY_RAIL: rail, DISPATCH_ENTRY_IDLE_MS: '60000' } });
  const exited = new Promise(resolve => child.on('close', resolve));
  const guard = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 20000);
  t.after(() => { clearTimeout(guard); try { child.kill('SIGKILL'); } catch {} });
  // Wait until the engine is actually in flight, so the signal is not a no-op before dispatch starts.
  const started = await waitFor(() => f.calls().length > 0 && f.leftovers().length > 0, 15000);
  assert.equal(started, true, 'the dispatch never reached the engine');
  child.kill('SIGTERM');
  await exited;
  assert.deepEqual(f.leftovers(), [], 'scratch directory outlived an interrupted run');
});
test('a hangup mid-attempt exits 129 and removes the scratch directory', async t => {
  const f = scratchFixture(t, ['sleep']);
  const rail = path.join(f.root, 'rail-slow.sh');
  fs.writeFileSync(rail, '#!/bin/bash\necho "$*" >> "$CALLS"\nsleep 30\nprintf \'{"status":"committed"}\\n\'\n');
  const child = spawn(process.execPath, [entry, id, f.brief, 'S', '--repo', f.root, '--base', 'HEAD'], { cwd: f.root, env: { ...f.env, DISPATCH_ENTRY_RAIL: rail, DISPATCH_ENTRY_IDLE_MS: '60000' } });
  const exited = new Promise(resolve => child.on('close', (code, signal) => resolve({ code, signal })));
  const guard = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 20000);
  t.after(() => { clearTimeout(guard); try { child.kill('SIGKILL'); } catch {} });
  const started = await waitFor(() => f.calls().length > 0 && f.leftovers().length > 0, 15000);
  assert.equal(started, true, 'the dispatch never reached the engine');
  child.kill('SIGHUP');
  const { code } = await exited;
  assert.equal(code, 129, 'SIGHUP during an attempt must exit 129, not the SIGTERM code');
  assert.deepEqual(f.leftovers(), [], 'scratch directory outlived a hangup');
});
test('a branch name with slashes keeps its logs as one direct child of the logs root', t => {
  const f = scratchFixture(t);
  const root = path.join(f.env.XDG_STATE_HOME, 'autopilot', 'dispatch-entry-logs');
  // Fifty newer runs plus an older hierarchical leftover under the same first segment: a nested
  // log directory would sit under `a`, whose mtime the run never touches, and be pruned at once.
  fs.mkdirSync(path.join(root, 'a', 'b', 'old'), { recursive: true });
  const old = new Date(Date.now() - 3600 * 1000);
  for (const p of ['a/b/old', 'a/b', 'a']) fs.utimesSync(path.join(root, p), old, old);
  for (let i = 0; i < 50; i++) fs.mkdirSync(path.join(root, `newer-${i}`));
  const r = f.run('--name', 'a/b/c');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const logDir = summaryOf(r.stdout).log_dir;
  assert.equal(path.dirname(logDir), root, `log_dir not a direct child of the logs root: ${logDir}`);
  assert.ok(fs.existsSync(path.join(logDir, 'attempt-1.log')), `retained log pruned away: ${logDir}`);
  assert.ok(fs.readdirSync(root).length <= 50, 'pruning kept more than 50 directories');
});
test('an interrupt during the sandbox acceptance probe stops the run and removes its worktree', async t => {
  const f = scratchFixture(t);
  // A stand-in bwrap that marks it has started, then hangs: the signal lands while the probe runs.
  const bin = path.join(f.root, 'bin');
  fs.mkdirSync(bin);
  const mark = path.join(f.root, 'probe-started');
  fs.writeFileSync(path.join(bin, 'bwrap'), `#!/bin/bash\ntouch '${mark}'\nsleep 30\n`, { mode: 0o755 });
  const child = spawn(process.execPath, [entry, id, f.brief, 'S', '--repo', f.root, '--base', 'HEAD'], { cwd: f.root, env: { ...f.env, PATH: `${bin}:${f.env.PATH}` } });
  const exited = new Promise(resolve => child.on('close', (code, signal) => resolve({ code, signal })));
  const guard = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 20000);
  t.after(() => { clearTimeout(guard); try { child.kill('SIGKILL'); } catch {} });
  assert.equal(await waitFor(() => fs.existsSync(mark), 15000), true, 'the sandbox probe never started');
  child.kill('SIGTERM');
  const { signal } = await exited;
  assert.equal(signal, 'SIGTERM', 'the entry must end on the signal, not carry on');
  assert.equal(f.calls().length, 0, 'an engine was launched after the interrupt');
  assert.deepEqual(f.leftovers(), [], 'sandbox scratch directory outlived the interrupt');
  const trees = spawnSync('git', ['-C', f.root, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' }).stdout;
  assert.doesNotMatch(trees, /dispatch-hetero-entry-check-/, 'sandbox worktree still registered');
});
test('retained attempt logs stay private to this user', t => {
  const f = scratchFixture(t);
  const r = f.run();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const logDir = summaryOf(r.stdout).log_dir;
  assert.equal(fs.statSync(logDir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(logDir, 'attempt-1.log')).mode & 0o777, 0o600);
});
test('logs that cannot be copied out stay in the scratch directory, and log_dir says so', t => {
  const f = scratchFixture(t);
  const root = path.join(f.env.XDG_STATE_HOME, 'autopilot', 'dispatch-entry-logs');
  fs.mkdirSync(path.dirname(root), { recursive: true });
  fs.writeFileSync(root, ''); // a file where the logs root belongs: mkdir fails
  const r = f.run();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const logDir = summaryOf(r.stdout).log_dir;
  assert.equal(path.dirname(logDir), f.tmp, `log_dir is not the kept scratch directory: ${logDir}`);
  assert.ok(fs.existsSync(path.join(logDir, 'attempt-1.log')), 'the only attempt log was deleted');
  assert.match(r.stderr, /紀錄搬不出去/);
});

// Fleet-Task 01MASSMV6GZ231ZP3GB69SF3RZ: the size may be left out — task book, then the
// ticket, else "unknown" with one line; never a reason not to dispatch.
for (const [name, header, ticket, want] of [
  ['the task book header', 'Engine: x | Size: m\n', 'exit 1', 'M'],
  ['the ticket', '', `printf '{\\n  "size": "L"\\n}\\n'`, 'L'],
  ['nothing', '', 'exit 1', null],
]) {
  test(`size left out is filled from ${name}`, t => {
    const f = fixture(t);
    fs.writeFileSync(f.brief, header + fs.readFileSync(f.brief, 'utf8'));
    const bin = path.join(f.root, 'fleet');
    fs.writeFileSync(bin, `#!/bin/bash\n${ticket}\n`, { mode: 0o755 });
    const r = spawnSync(process.execPath, [entry, id, f.brief, '--repo', f.root, '--base', 'HEAD'], { cwd: f.root, env: { ...f.env, FLEET_BIN: bin }, encoding: 'utf8', timeout: 15000 });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(f.calls().length, 1);
    if (want) assert.match(f.calls()[0], new RegExp(`--size ${want} `));
    else assert.doesNotMatch(f.calls()[0], /--size/);
    assert.equal(/記為 unknown/.test(r.stdout), want === null, r.stdout);
  });
}
// --help explains what a task book must carry, and the engine list repeats no name
// (deduped, with table-disabled engines out).
test('--help names the brief requirements and lists each engine once', t => {
  const r = spawnSync(process.execPath, [entry, '--help'], { encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /任務書要有/);
  assert.match(r.stdout, /引擎不用指定/);
  const lines = r.stdout.split('\n');
  const head = lines.indexOf('可用引擎（一行一個）：');
  assert.ok(head >= 0, r.stdout);
  const names = lines.slice(head + 1).filter(Boolean).map(l => l.trim().split('（')[0]);
  assert.equal(new Set(names).size, names.length, `duplicate engine names: ${names.join('、')}`);
  assert.ok(names.includes('glimmer-1.5'));
});
// First-time users cannot infer the defaults, the invocation shape, or what counts as delivered.
test('--help states the repo/base defaults, the example, and the committed-only meaning', t => {
  const r = spawnSync(process.execPath, [entry, '--help'], { encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /不給 --repo 就用目前目錄所在的 repo/);
  assert.match(r.stdout, /範例：/);
  assert.match(r.stdout, /status 是 committed 才算交件/);
});
// A cloud-stopped engine stays in the list (marked, last) and the entry never switches to it by itself.
test('a cloud-stopped engine is marked in the list and is never an automatic choice', t => {
  const f = fixture(t, ['engine_unavailable', 'committed']);
  pinRoster(f);
  const table = JSON.parse(fs.readFileSync(f.env.AUTOPILOT_ROUTING_TABLE_PATH, 'utf8'));
  table.implementer_order.tiers = [{ seats: [{ key: '[REDACTED]', runner: 'opencode', model: 'opencode-go/deepseek-v4.1-flash' }, { key: '[REDACTED]', runner: 'codex', model: 'gpt-6.1-terra', effort: 'medium' }] }];
  fs.writeFileSync(f.env.AUTOPILOT_ROUTING_TABLE_PATH, JSON.stringify(table));
  const help = spawnSync(process.execPath, [entry, '--help'], { env: f.env, encoding: 'utf8', timeout: 15000 });
  const helpLines = help.stdout.split('\n');
  const helpHead = helpLines.indexOf('可用引擎（一行一個）：');
  assert.ok(helpHead >= 0, help.stdout);
  const names = helpLines.slice(helpHead + 1).filter(Boolean);
  const marked = names.filter(n => n.endsWith('（停派中）'));
  assert.ok(marked.some(n => n.includes('opencode-deepseek-v4.1-flash')), help.stdout);
  assert.deepEqual(names.slice(-marked.length), marked, 'stopped engines come last');
  const r = f.run();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(f.calls().length, 2, r.stdout);
  assert.ok(!f.calls().some(c => /--runner opencode/.test(c)), f.calls().join('\n'));
  assert.match(r.stdout, /警告：1 個雲端引擎停派，已略過（清單見 --help）/);
  assert.doesNotMatch(r.stdout, /雲端停派：opencode/);
});
// Naming a stopped engine with --engine hands it to the rail only as the first attempt; behind
// another engine it would be an automatic switch target, so it is dropped.
test('a stopped engine named with --engine is never a switch target behind the table choice', t => {
  const f = fixture(t, ['engine_unavailable', 'committed']);
  pinRoster(f);
  const table = JSON.parse(fs.readFileSync(f.env.AUTOPILOT_ROUTING_TABLE_PATH, 'utf8'));
  table.implementer_order.tiers = [{ seats: [{ key: '[REDACTED]', runner: 'codex', model: 'gpt-6.1-terra', effort: 'medium' }] }];
  fs.writeFileSync(f.env.AUTOPILOT_ROUTING_TABLE_PATH, JSON.stringify(table));
  const script = `
    const rt = require(${JSON.stringify(path.join(__dirname, 'lib', 'route-table'))});
    rt.lookup = () => ({ source: 'override', engines: [{ runner: 'codex', model: 'gpt-5.2-codex' }] });
    rt.describe = () => 'test override';
    process.argv = [process.execPath, ${JSON.stringify(entry)}, ...process.argv.slice(1)];
    require('node:module').runMain();
  `;
  const r = spawnSync(process.execPath, ['-e', script, id, f.brief, 'S', '--repo', f.root, '--base', 'HEAD', '--engine', 'opencode:opencode-go/some-model'], { cwd: f.root, env: f.env, encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(f.calls().length, 2, r.stdout + r.stderr);
  assert.ok(!f.calls().some(c => /--runner opencode/.test(c)), f.calls().join('\n'));
  assert.match(f.calls()[0], /--model gpt-5\.2-codex /);
});

// A forwarded run leaves its commit only at refs/remotes/origin/<branch> (no such ref on origin).
function forwardedFixture(t) {
  const f = fixture(t);
  const git = (...args) => spawnSync('git', ['-C', f.root, ...args], { encoding: 'utf8' });
  const bare = path.join(f.root, 'origin.git');
  spawnSync('git', ['init', '-q', '--bare', bare]);
  git('remote', 'add', 'origin', bare);
  const rail = path.join(f.root, 'forwarded-rail.sh');
  fs.writeFileSync(rail, `#!/bin/bash
echo "$*" >> "$CALLS"
while [ "$#" -gt 0 ]; do case "$1" in --branch) b="$2" ;; --repo-root) r="$2" ;; esac; shift; done
sha=$(git -C "$r" commit-tree -m forwarded -p HEAD 'HEAD^{tree}')
git -C "$r" update-ref "refs/remotes/origin/$b" "$sha"
printf '{"status":"committed","commit":"%s","tip_verify":{"status":"pass"},"offload":{"target":"ns/build/seat"}}\\n' "$sha"
`);
  f.env.DISPATCH_ENTRY_RAIL = rail;
  f.env.FLEET_TRAIN_BUILD_HOST = 'ns/build/seat';
  delete f.env.DISPATCH_ENTRY_CHAIN_REVIEW;
  return { ...f, git };
}
test('a forwarded delivery says where it ran, gets a local branch and says origin lacks it', t => {
  const f = forwardedFixture(t);
  const r = f.run('--name', 'case');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const summary = JSON.parse(r.stdout.trim().split('\n').at(-1));
  assert.match(r.stdout, /這次引擎在 ns\/build\/seat 跑，不在本機：這台設了轉送目標（環境變數 FLEET_TRAIN_BUILD_HOST）/);
  assert.equal(f.git('rev-parse', 'refs/heads/lane/case').stdout.trim(), summary.commit);
  assert.match(r.stdout, new RegExp(`分支位置：主機 .*，庫 .*，分支 lane/case，提交 ${summary.commit}（在 ns/build/seat 跑`));
  assert.match(r.stdout, /推送：沒推。這是本機分支，遠端沒有這個提交。取用：git -C /);
  assert.match(r.stdout, /紀錄：.*（在本機 .*；引擎自己的紀錄在 ns\/build\/seat 那台）/);
});
// Fleet-Task 01MAZ2KH0M8PA7RWEECFH80R8E: a review stub that behaves like ticket-run — it leaves
// the receipt and the gate log the state points at, then prints the state JSON it would have
// written. `build.state(paths)` states ONE situation in the record itself, so each test below
// reads as the situation it names.
function reviewStateFixture(t, { receipt, gateLog, state, exit }) {
  const f = fixture(t, ['committed']);
  const paths = { root: f.root, receipt: path.join(f.root, 'review-receipt.json'), gateLog: path.join(f.root, 'gate.log') };
  fs.writeFileSync(paths.receipt, receipt);
  if (gateLog != null) fs.writeFileSync(paths.gateLog, gateLog);
  const stateFile = path.join(f.root, 'review-state.json');
  fs.writeFileSync(stateFile, JSON.stringify(state(paths), null, 2));
  fs.writeFileSync(f.env.DISPATCH_ENTRY_REVIEW, `#!/bin/bash\necho "$*" >> "$REVIEW_CALLS"\ncat '${stateFile}'\nexit ${exit}\n`);
  return { f, ...paths };
}
// The ticket's own situation: the review SHIPPED, and the gate that came after it came up red.
// The old wording folded both halves into one sentence that read as 「重派或改任務書」, which sent
// the chair to redo work that had already shipped.
test('a shipped review behind a red gate is reported as a gate problem, never as a reason to re-dispatch', t => {
  const { f, receipt, gateLog } = reviewStateFixture(t, {
    // The receipt carries the noise dispatch-review leaves around its JSON: the reader must
    // still find the verdict through it.
    receipt: 'sh: 0: getcwd() failed\n{"status":"reviewed","verdict":"SHIP-AS-IS"}\n',
    gateLog: 'rc=1 scripts/alpha.test.js\nFAIL scripts/alpha.test.js\n',
    state: p => ({
      task: id, branch: 'lane/case', base: 'HEAD', repo_root: p.root, terminal: 'red',
      steps: [{ step: 'review', status: 'ok', log: p.receipt }, { step: 'tests', status: 'fail', log: p.gateLog }],
      detail: { tests_log: p.gateLog },
      writeback: { review: `${p.receipt}:SHIP-AS-IS` },
    }),
    exit: 1,
  });
  const r = f.run('--name', 'case');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const lines = r.stdout.trim().split('\n');
  assert.ok(lines.includes('已交件，審查過（SHIP-AS-IS）；關卡紅：scripts/alpha.test.js，第一行錯誤：FAIL scripts/alpha.test.js（rc=1）'), r.stdout);
  assert.ok(lines.includes(`關卡紅：scripts/alpha.test.js；第一行錯誤：FAIL scripts/alpha.test.js；紀錄：${gateLog}`), r.stdout);
  assert.ok(lines.includes(`審查檔：${receipt}`), r.stdout);
  assert.ok(lines.includes(`下一步：審查已過，看關卡紀錄 ${gateLog}；不用重派`), r.stdout);
  // A red gate is not fixed by dispatching the branch again, so no rerun is offered.
  assert.ok(!lines.some(l => l.startsWith('補跑：')), `a red gate must not print a rerun command:\n${r.stdout}`);
  // The review concluded, so handing back the review rerun instruction would misread it.
  assert.ok(!lines.some(l => l.startsWith('下一步（審查）')), `a concluded review must not print the review rerun:\n${r.stdout}`);
  assert.ok(!/重派或改任務書/.test(r.stdout), r.stdout);
  const summary = JSON.parse(lines.at(-1));
  assert.equal(summary.report.review.status, 'pass');
  assert.equal(summary.report.review.verdict, 'SHIP-AS-IS');
  assert.equal(summary.report.gate.status, 'red');
  assert.equal(summary.report.gate.item, 'scripts/alpha.test.js');
  // The report rides BESIDE review, not inside it: one copy on the line.
  assert.equal(summary.review.report, undefined);
  assert.equal(summary.review.status, 'failed');
  assert.equal(summary.review.exit, 1);
});
// The other half of the split: the review never concluded, so here a rerun IS the answer.
test('a review that never concluded says so and hands back the rerun command', t => {
  const { f } = reviewStateFixture(t, {
    receipt: 'sh: 0: getcwd() failed\n',
    gateLog: null,
    state: p => ({
      task: id, branch: 'lane/case', base: 'HEAD', repo_root: p.root, terminal: 'no_verdict',
      steps: [{ step: 'review', status: 'fail', log: p.receipt }],
      detail: { reason: 'reviewer endpoint refused' },
      writeback: { review: `${p.receipt}:` },
    }),
    exit: 1,
  });
  const r = f.run('--name', 'case');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const lines = r.stdout.trim().split('\n');
  assert.ok(lines.includes('已交件，沒審成（審查檔裡沒有判定 JSON）；測試沒跑（流程沒走到關卡）（rc=1）'), r.stdout);
  assert.ok(lines.includes('下一步：沒審成，重送審查'), r.stdout);
  assert.ok(lines.some(l => /^補跑：bash .*--from-branch 'lane\/case'/.test(l)), r.stdout);
  // The review never concluded, so the review rerun instruction is still the answer.
  assert.ok(lines.some(l => l.startsWith('下一步（審查）：bash ')), r.stdout);
  const summary = JSON.parse(lines.at(-1));
  assert.equal(summary.report.review.status, 'none');
  assert.equal(summary.report.gate.status, 'not_run');
});
// The judgement is untouched: a review that stopped at a verdict keeps that terminal in the
// report's own reason, and the run still exits 0 with review.status failed as before.
test('a review that stopped at a verdict keeps that terminal in the report, not a bare failure', t => {
  const f = fixture(t, ['committed']);
  fs.writeFileSync(f.env.DISPATCH_ENTRY_REVIEW, '#!/bin/bash\nprintf \'{\\n  "terminal": "needs_fix"\\n}\\n\'\nexit 1\n');
  const r = f.run('--name', 'case');
  assert.match(r.stdout, /已交件，沒審成（審查檔讀不到：needs_fix）；測試沒跑（流程沒走到關卡）（rc=1）/);
  const summary = JSON.parse(r.stdout.trim().split('\n').at(-1));
  assert.equal(summary.review.terminal, 'needs_fix');
  assert.equal(summary.report.review.status, 'none');
  assert.equal(summary.report.gate.status, 'not_run');
});
// 「測試通過」 alone hides a run that never executed a single test; the delivery line now names
// what ran and how many it counted. The rail's JSON is built in JS and echoed with %s so the
// tails keep their real newlines instead of being eaten by printf's format string.
function countsRail(t, commands) {
  const f = fixture(t, ['committed']);
  const rail = path.join(f.root, 'rail-counts.sh');
  fs.writeFileSync(rail, `#!/bin/bash\necho "$*" >> "$CALLS"\nprintf '%s\\n' '${JSON.stringify({ status: 'committed', error: 'test reason', tip_verify: { status: 'pass', commands } })}'\n`);
  f.env.DISPATCH_ENTRY_RAIL = rail;
  return f;
}
test('the delivery line names what the acceptance ran, with its counts', t => {
  const f = countsRail(t, [
    { cmd: 'node --test', rc: 0, duration_s: 3, tail: '# pass 12\n# fail 0\n' },
    { cmd: 'cargo test', rc: 1, duration_s: 9, tail: 'test result: ok. 4 passed; 0 failed\ntest result: FAILED. 1 passed; 2 failed\n' },
  ]);
  const r = f.run();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /交件：committed；測試通過（沙箱外補跑）：跑了 node --test 12 過 0 紅、跑了 cargo test 5 過 2 紅/);
  assert.deepEqual(JSON.parse(r.stdout.trim().split('\n').at(-1)).tests, [
    { cmd: 'node --test', rc: 0, passed: 12, failed: 0 },
    { cmd: 'cargo test', rc: 1, passed: 5, failed: 2 },
  ]);
});
test('a green acceptance that ran nothing, or selected 0 tests, is not reported as passed', t => {
  for (const commands of ['[]', '[{"cmd":"node --test","rc":0,"tail":"ℹ pass 0\\nℹ fail 0"}]']) {
    const f = fixture(t, ['committed']);
    fs.writeFileSync(f.env.DISPATCH_ENTRY_RAIL, `#!/bin/bash\ncat <<'J'\n{"status":"committed","tip_verify":{"status":"pass","commands":${commands}}}\nJ\n`);
    const r = f.run();
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /交件：committed；測試沒跑（選到 0 支）/);
    assert.doesNotMatch(r.stdout, /測試通過/);
    assert.equal(JSON.parse(r.stdout.trim().split('\n').at(-1)).tested, '測試沒跑（選到 0 支）');
  }
});
test('a green verify that names no command list keeps its verdict and says the count is unreadable', t => {
  const f = fixture(t, ['committed']);
  const r = f.run();
  assert.match(r.stdout, /交件：committed；測試通過（沙箱外補跑）：題數讀不到/);
  assert.deepEqual(JSON.parse(r.stdout.trim().split('\n').at(-1)).tests, []);
});
test('a delivery whose acceptance output carries no counts says so instead of guessing', t => {
  const f = countsRail(t, [{ cmd: 'make test', rc: 0, duration_s: 4, tail: 'all good' }]);
  const r = f.run();
  assert.match(r.stdout, /交件：committed；測試通過（沙箱外補跑）：make test 題數讀不到（rc=0）/);
  assert.deepEqual(JSON.parse(r.stdout.trim().split('\n').at(-1)).tests, [{ cmd: 'make test', rc: 0, passed: null, failed: null }]);
});
test('--help says --check runs the acceptance commands on this host', t => {
  const r = spawnSync(process.execPath, [entry, '--help'], { env: fixture(t).env, encoding: 'utf8', timeout: 15000 });
  assert.match(r.stdout, /--check 會在本機真的執行 Acceptance 的指令/);
});
test('forwarded delivery without a review receipt is marked not mergeable', t => {
  const f = forwardedFixture(t);
  fs.writeFileSync(f.env.DISPATCH_ENTRY_REVIEW, '#!/bin/bash\nexit 2\n');
  const r = f.run('--name', 'case');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const lines = r.stdout.trim().split('\n');
  assert.match(lines.at(-2), /^沒審過、不可併/);
  const summary = JSON.parse(lines.at(-1));
  assert.equal(summary.reviewed, false);
  assert.equal(summary.mergeable, false);
});
// A fake bwrap records every acceptance trial, whatever the real sandbox on this host allows.
function trialSpy(f) {
  const log = path.join(f.root, 'trials');
  fs.mkdirSync(path.join(f.root, 'bin'));
  fs.writeFileSync(path.join(f.root, 'bin', 'bwrap'), `#!/bin/sh\necho "$*" >> '${log}'\n`, { mode: 0o755 });
  f.env.PATH = `${path.join(f.root, 'bin')}:${process.env.PATH}`;
  return () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
}
for (const mode of [['--check'], ['--name', 'case']]) test(`a forwarded dispatch (${mode[0]}) runs no acceptance command on this host`, t => {
  const f = forwardedFixture(t); const trials = trialSpy(f);
  const r = f.run(...mode);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(trials(), '');
  assert.match(r.stdout, /驗收指令沒有在這台跑，會在 ns\/build\/seat 跑/);
});
test('the host that takes the run has no forward target and still trials the acceptance command', t => {
  const f = fixture(t); const trials = trialSpy(f);
  delete f.env.FLEET_TRAIN_BUILD_HOST;
  const r = f.run('--check');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(trials(), /bash -c true/);
});
test('a malformed forward target stops before any acceptance command runs', t => {
  const f = fixture(t); const trials = trialSpy(f);
  f.env.FLEET_TRAIN_BUILD_HOST = 'not-a-seat';
  const r = f.run();
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.equal(trials(), '');
  assert.equal(f.calls().length, 0);
});
for (const stale of [false, true]) test(`a forwarded delivery is reviewed by sha and never chained to ticket-run here (stale local branch: ${stale})`, async t => {
  const f = forwardedFixture(t); const seen = path.join(f.root, 'auto-review-args');
  f.env.TICKET_RUN_AUTO_REVIEW = path.join(f.root, 'auto-review.js');
  fs.writeFileSync(f.env.TICKET_RUN_AUTO_REVIEW, `require('fs').writeFileSync(${JSON.stringify(seen)}, process.argv.slice(2).join(' '))`);
  delete f.env.AUTOPILOT_AUTO_REVIEW;
  if (stale) f.git('branch', 'lane/case');
  const r = f.run('--name', 'case');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const summary = JSON.parse(r.stdout.trim().split('\n').at(-1));
  assert.equal(f.reviewCalls().length, 0, r.stdout);
  assert.equal(summary.reviewed, false);
  for (let i = 0; i < 100 && !fs.existsSync(seen); i++) await new Promise(res => setTimeout(res, 50));
  assert.match(fs.readFileSync(seen, 'utf8'), new RegExp(`--head ${summary.commit} `));
  assert.equal(f.git('rev-parse', 'lane/case').stdout.trim() === summary.commit, !stale);
  assert.equal(/警告：本機分支 lane\/case 不是這次交回的提交/.test(r.stdout), stale, r.stdout);
});
test('forwarded --check still refuses a syntax error in acceptance', t => {
  const f = fixture(t);
  fs.writeFileSync(f.brief, '修改 file.txt\n## Acceptance\n```bash\nif then\n```\n');
  f.env.FLEET_TRAIN_BUILD_HOST = 'ns/build/seat';
  const r = f.run('--check');
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /驗收指令語法錯誤/);
});
