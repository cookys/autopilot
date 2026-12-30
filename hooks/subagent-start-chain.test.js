/**
 * subagent-start-chain tests: the folded SubagentStart chain behaves like the three
 * former separate registrations, and one member throwing does not stop the others.
 * Run: node --test hooks/subagent-start-chain.test.js
 */
'use strict';

const test = require('node:test');
const { afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const HOOKS = path.join(ROOT, 'hooks');
const dirs = [];
function mk() {
  const live = fs.mkdtempSync(path.join('/dev/shm', 'sstart-chain-live-')); fs.chmodSync(live, 0o700);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sstart-chain-home-'));
  dirs.push(live, home);
  return { live, env: { ...process.env, HOME: home, AUTOPILOT_LIVE_DIR: live, AUTOPILOT_RUNS_WATCH_AUTOSTART: '0', AUTOPILOT_WRITE_OUTBOX: '0' } };
}
afterEach(() => { while (dirs.length) fs.rmSync(dirs.pop(), { recursive: true, force: true }); });
const payload = (over = {}) => ({ session_id: 'chain-session-1', transcript_path: '/x/t.jsonl', cwd: os.tmpdir(), hook_event_name: 'SubagentStart', agent_id: 'agent-c1', agent_type: 'general-purpose', ...over });
const runScript = (script, env) => spawnSync('node', [script], { input: JSON.stringify(payload()), encoding: 'utf8', env });

test('chain produces the same stdout and side effects as the three hooks run separately', () => {
  const a = mk();
  const alone = ['awaiting-owner.js', 'subagent-refill.js', 'lease-progress-emit.js']
    .map((h) => runScript(path.join(HOOKS, h), a.env));
  for (const r of alone) assert.strictEqual(r.status, 0, r.stderr);
  const stampAlone = fs.readFileSync(path.join(a.live, 'agents', 'chain-session-1', 'agent-c1.json'), 'utf8');
  assert.ok(fs.existsSync(path.join(a.live, 'subagent-refill', 'chain-session-1', 'agent-start', 'agent-c1')));

  const b = mk();
  const chained = runScript(path.join(HOOKS, 'subagent-start-chain.js'), b.env);
  assert.strictEqual(chained.status, 0, chained.stderr);
  assert.strictEqual(chained.stdout, alone.map((r) => r.stdout).join(''));
  const stampChained = JSON.parse(fs.readFileSync(path.join(b.live, 'agents', 'chain-session-1', 'agent-c1.json'), 'utf8'));
  assert.strictEqual(stampChained.agent_id, 'agent-c1');
  assert.strictEqual(stampChained.agent_type, 'general-purpose');
  assert.strictEqual('ended_at' in stampChained, false);
  assert.ok(fs.existsSync(path.join(b.live, 'subagent-refill', 'chain-session-1', 'agent-start', 'agent-c1')));
  assert.ok(stampAlone.length > 0);
});

test('a member over its own cap is killed and dropped; the members after it still run', () => {
  const { runSubagentStart, MEMBERS } = require('./subagent-start-chain.js');
  assert.deepStrictEqual(MEMBERS.map((m) => [m.stem, m.capMs]),
    [['awaiting-owner', 60000], ['subagent-refill', 5000], ['lease-progress-emit', 10000], ['knowledge-start', 5000]]);
  const { spawnSync } = require('child_process');
  // Real child processes out of a stub hooks dir (runMemberChild honours opts.dir/opts.caps):
  // awaiting-owner prints a partial line, then hangs 20 s — well past its shortened 1500 ms cap —
  // so the chain's real spawnSync `timeout` has to actually kill it. Remove `timeout: capMs` from
  // subagent-start-chain.js and this test goes red: the child runs to completion, so no ETIMEDOUT
  // and the whole call takes ~20 s instead of returning right after the cap.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sstart-chain-hang-'));
  dirs.push(dir);
  fs.writeFileSync(path.join(dir, 'awaiting-owner.js'), "process.stdout.write('PARTIAL\\n'); setTimeout(() => process.exit(0), 20000);\n");
  fs.writeFileSync(path.join(dir, 'subagent-refill.js'), "process.stdout.write('SECOND\\n');\n");
  fs.writeFileSync(path.join(dir, 'lease-progress-emit.js'), "process.stdout.write('THIRD\\n');\n");
  const caps = { 'awaiting-owner': 1500, 'subagent-refill': 5000, 'lease-progress-emit': 5000 };
  const started = Date.now();
  const { code, out, err } = runSubagentStart(JSON.stringify(payload()), undefined, undefined, { dir, caps });
  const elapsedMs = Date.now() - started;
  assert.strictEqual(code, 0);
  assert.strictEqual(out.toString(), 'PARTIAL\nSECOND\nTHIRD\n');
  assert.match(err.toString(), /awaiting-owner timed out after 1500ms/);
  assert.ok(elapsedMs < 10000, `chain must return soon after the 1500ms cap, not after the 20s hang; took ${elapsedMs}ms`);
});

test('one member throwing does not stop the others, and additionalContext merges in registration order', () => {
  const { runSubagentStart } = require('./subagent-start-chain.js');
  const ctx = (text) => process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: text } }));
  const load = (stem) => {
    if (stem === 'subagent-refill') return { runHook() { throw new Error('boom'); } };
    if (stem === 'awaiting-owner') return { runHook() { ctx('first'); return 0; } };
    return { runHook() { ctx('third'); return 0; } };
  };
  const { code, out } = runSubagentStart(JSON.stringify(payload()), load);
  assert.strictEqual(code, 0);
  assert.strictEqual(JSON.parse(out.toString()).hookSpecificOutput.additionalContext, 'first\nthird');
});

// knowledge-start (01MB001WDZ2GFREYMG8AYNV0H9): SubagentStart queries the repo's own
// knowledge-lookup.py via the shared knowledge-attach.js and delivers ≤3 entries /
// ≤600 chars with source; no hit, absent and failure never block the start and each
// leaves a distinct row in <state>/knowledge-lookup.jsonl.
function mkKnowledgeRepo(body) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'kstart-repo-'));
  dirs.push(repo);
  const { execFileSync } = require('child_process');
  execFileSync('git', ['init', '-q'], { cwd: repo });
  if (body !== null) {
    fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'scripts', 'knowledge-lookup.py'), body, { mode: 0o755 });
    execFileSync('git', ['add', 'scripts/knowledge-lookup.py'], { cwd: repo });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'lookup'], { cwd: repo });
  }
  const transcript = path.join(repo, 'transcript.jsonl');
  fs.writeFileSync(transcript, JSON.stringify({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', name: 'Agent', input: { prompt: '修好派工的查詢紀錄' } }] },
  }) + '\n');
  return { repo, transcript };
}
function runKnowledge(repo, transcript, stateDir) {
  const p = { session_id: 'kstart-1', transcript_path: transcript, cwd: repo, hook_event_name: 'SubagentStart', agent_id: 'agent-k1', agent_type: 'general-purpose' };
  const r = spawnSync('node', [path.join(HOOKS, 'subagent-start-chain.js'), 'knowledge-start'],
    { input: JSON.stringify(p), encoding: 'utf8', env: { ...process.env, HOME: stateDir, AUTOPILOT_STATE_DIR: stateDir } });
  assert.strictEqual(r.status, 0, r.stderr);
  const records = fs.existsSync(path.join(stateDir, 'knowledge-lookup.jsonl'))
    ? fs.readFileSync(path.join(stateDir, 'knowledge-lookup.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  return { stdout: r.stdout, records };
}
function stateTmp() { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'kstart-state-')); dirs.push(d); return d; }

test('knowledge-start hit: ≤3 entries, ≤600 chars, source, recorded attached', () => {
  const { repo, transcript } = mkKnowledgeRepo('import sys\nsys.stdout.write("## 相關舊做法\\n\\n- 一\\n- 二\\n- 三\\n- 四\\n- 五\\n")\n');
  const { stdout, records } = runKnowledge(repo, transcript, stateTmp());
  const ctx = JSON.parse(stdout).hookSpecificOutput.additionalContext;
  assert.ok(ctx.length <= 600, `ctx ${ctx.length} <= 600`);
  assert.ok(!ctx.includes('- 四') && !ctx.includes('- 五'));
  assert.ok(ctx.endsWith('來源：scripts/knowledge-lookup.py'));
  assert.strictEqual(records.at(-1).result, 'attached');
  assert.strictEqual(records.at(-1).agent_id, 'agent-k1');
});

test('knowledge-start no hit: no stdout, recorded empty, start unblocked', () => {
  const { repo, transcript } = mkKnowledgeRepo('import sys\nsys.stdout.write("沒有找到相關筆記。\\n")\n');
  const { stdout, records } = runKnowledge(repo, transcript, stateTmp());
  assert.strictEqual(stdout, '');
  assert.strictEqual(records.at(-1).result, 'empty');
});

test('knowledge-start absent script: no stdout, recorded absent/missing', () => {
  const { repo, transcript } = mkKnowledgeRepo(null);
  const { stdout, records } = runKnowledge(repo, transcript, stateTmp());
  assert.strictEqual(stdout, '');
  assert.strictEqual(records.at(-1).result, 'absent');
  assert.strictEqual(records.at(-1).reason, 'missing');
});

test('knowledge-start lookup failure: no stdout, recorded error, start unblocked', () => {
  const { repo, transcript } = mkKnowledgeRepo('import sys\nsys.exit(3)\n');
  const { stdout, records } = runKnowledge(repo, transcript, stateTmp());
  assert.strictEqual(stdout, '');
  assert.strictEqual(records.at(-1).result, 'error');
});

test('knowledge-start parallel dispatches in one message: ambiguous, skipped, no cross-binding', () => {
  // Lookup echoes the brief it was given, so a wrong binding would be visible.
  const { repo, transcript } = mkKnowledgeRepo('import sys\nsys.stdout.write("- " + open(sys.argv[1]).read().strip() + "\\n")\n');
  fs.writeFileSync(transcript, JSON.stringify({
    type: 'assistant',
    message: { content: [
      { type: 'tool_use', name: 'Agent', input: { prompt: '第一個 agent 的查詢' } },
      { type: 'tool_use', name: 'Agent', input: { prompt: '第二個 agent 的查詢' } },
    ] },
  }) + '\n');
  const { stdout, records } = runKnowledge(repo, transcript, stateTmp());
  assert.strictEqual(stdout, '');
  assert.strictEqual(records.at(-1).result, 'skipped');
  assert.strictEqual(records.at(-1).reason, 'ambiguous_prompt');
});

test('knowledge-start parallel with one empty prompt: still ambiguous, not bound to the nonempty one', () => {
  const { repo, transcript } = mkKnowledgeRepo('import sys\nsys.stdout.write("- " + open(sys.argv[1]).read().strip() + "\\n")\n');
  fs.writeFileSync(transcript, JSON.stringify({
    type: 'assistant',
    message: { content: [
      { type: 'tool_use', name: 'Agent', input: { prompt: '' } },
      { type: 'tool_use', name: 'Agent', input: { prompt: '第二個 agent 的查詢' } },
    ] },
  }) + '\n');
  const { stdout, records } = runKnowledge(repo, transcript, stateTmp());
  assert.strictEqual(stdout, '');
  assert.strictEqual(records.at(-1).result, 'skipped');
  assert.strictEqual(records.at(-1).reason, 'ambiguous_prompt');
});

test('knowledge-start last assistant message without dispatch: stale prompt not reused', () => {
  const { repo, transcript } = mkKnowledgeRepo('import sys\nsys.stdout.write("- " + open(sys.argv[1]).read().strip() + "\\n")\n');
  fs.writeFileSync(transcript,
    JSON.stringify({ type: 'assistant', message: { content: [
      { type: 'tool_use', name: 'Agent', input: { prompt: '舊的 agent 查詢' } } ] } }) + '\n' +
    JSON.stringify({ type: 'assistant', message: { content: [
      { type: 'text', text: '稍等，改個方向' } ] } }) + '\n');
  const { stdout, records } = runKnowledge(repo, transcript, stateTmp());
  assert.strictEqual(stdout, '');
  assert.strictEqual(records.at(-1).result, 'skipped');
  assert.strictEqual(records.at(-1).reason, 'no_prompt');
});

test('knowledge-start no prompt in transcript: no stdout, recorded no_prompt', () => {
  const { repo } = mkKnowledgeRepo('print("x")\n');
  const transcript = path.join(repo, 'empty.jsonl');
  fs.writeFileSync(transcript, '{"type":"user","message":{"content":"hi"}}\n');
  const { stdout, records } = runKnowledge(repo, transcript, stateTmp());
  assert.strictEqual(stdout, '');
  assert.strictEqual(records.at(-1).result, 'skipped');
  assert.strictEqual(records.at(-1).reason, 'no_prompt');
});
