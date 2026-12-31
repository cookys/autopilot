#!/usr/bin/env node
'use strict';
require('./lib/test-git-env');
// implementer-ctx-stats: percentiles, engine classification, transcript/ledger collection, concurrency, and the
// numbers-only guarantee. Synthetic fixtures in a mktemp dir; the real home and real state are never read.
//   1 percentile: nearest-rank on known arrays, empty -> null
//   2 classifyEngine: the six engines of the brief plus other:*
//   3 concurrency: overlapping intervals give the right peak and time-weighted typical level
//   4 buildStats: ledger + manifest + result merge per engine; sonnet transcripts matched on toolUseId only
//   5 numbers only (negative control): sentinel strings planted in content / prompt / description never reach json or md output,
//     and every json leaf is a number, null or a key from a fixed label set
//   6 negative control: a transcript whose toolUseId is not an implementer run_id is NOT counted
//   7 negative control: hostile runner strings ('|', newline, >24 chars) never become engine labels
//   8 dist max: a 200k-sample array must not overflow the stack; max comes from a sort, not a spread
//   9 negative control: transcript data (ts) suppresses num_turns_missing / reasoning_tokens_missing
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const M = require('./implementer-ctx-stats');
const { mkTestTmp } = require('./lib/test-tmp');

const SENT = 'SENTINEL_SECRET_TEXT_9f3a';
const NOW = 1800000000;

function fixture() {
  const root = mkTestTmp('ctxstat-');
  const runs = path.join(root, 'runs'); const state = path.join(root, 'state'); const proj = path.join(root, 'proj');
  const results = path.join(root, 'results');
  for (const d of [runs, state, results]) fs.mkdirSync(d, { recursive: true });
  const w = (f, o) => fs.writeFileSync(f, typeof o === 'string' ? o : JSON.stringify(o));
  // manifests: two glm runs (overlap), one grok run with prompt text
  w(path.join(runs, 'a.manifest.json'), { run_id: 'r-glm1', role: 'implementer', runner: 'local', model: 'GLM-5.3-Flash-NVFP4', started_epoch: NOW - 1000, ended_epoch: NOW - 500, prompt_file: SENT, effort: 'SENTINEL free text' });
  w(path.join(runs, 'b.manifest.json'), { run_id: 'r-glm2', role: 'implementer', runner: 'local', model: 'GLM-5.3-Flash-NVFP4', started_epoch: NOW - 800, ended_epoch: NOW - 300, final_status: 'truncated', effort: 'high' });
  w(path.join(runs, 'c.manifest.json'), { run_id: 'r-grok1', role: 'implementer', runner: 'grok', model: 'grok-4.7', started_epoch: NOW - 900, ended_epoch: NOW - 100 });
  w(path.join(runs, 'd.manifest.json'), { run_id: 'r-rev1', role: 'reviewer', runner: 'codex', model: 'gpt-6.3-astra', started_epoch: NOW - 900, ended_epoch: NOW - 100 });
  w(path.join(runs, 'e.manifest.json'), { run_id: 'r-old', role: 'implementer', runner: 'codex', model: 'gpt-6.3-astra', started_epoch: NOW - 30 * 86400, ended_epoch: NOW - 30 * 86400 + 10 });
  const row = (o) => JSON.stringify(Object.assign({ role: 'implementer' }, o)) + '\n';
  fs.writeFileSync(path.join(state, 'dispatch-usage-202612.jsonl'),
    row({ run_id: 'r-glm1', runner: 'local', model: 'GLM-5.3-Flash-NVFP4', status: 'running', started_at: NOW - 1000, usage: {} }) +
    row({ run_id: 'r-glm1', runner: 'local', model: 'GLM-5.3-Flash-NVFP4', status: 'committed', started_at: NOW - 1000, ended_at: NOW - 500, wall_secs: 500, usage: { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 3000, reasoning_tokens: null }, note: SENT }) +
    row({ run_id: 'r-glm2', runner: 'local', model: 'GLM-5.3-Flash-NVFP4', status: 'truncated', started_at: NOW - 800, ended_at: NOW - 300, usage: { input_tokens: 2000, output_tokens: 300, cache_read_input_tokens: 2000 } }) +
    row({ run_id: 'toolu_impl1', runner: 'claude-native', model: 'sonnet', status: 'running', started_at: NOW - 600 }) +
    row({ run_id: 'toolu_impl2', runner: 'claude-native', model: 'sonnet', status: 'running', started_at: NOW - 600 }));
  w(path.join(results, 'result-x.json'), { run_id: 'r-glm1', num_turns: 10, usage: { input_tokens: 1, output_tokens: 1 }, text: SENT });
  // transcripts
  const sd = path.join(proj, 'p1', 'ses1', 'subagents'); fs.mkdirSync(sd, { recursive: true });
  const asst = (id, ts, usage, content) => JSON.stringify({ type: 'assistant', timestamp: new Date(ts * 1000).toISOString(), message: { id, model: 'claude-sonnet-5-5', role: 'assistant', content, stop_reason: 'end_turn', usage } }) + '\n';
  const tr = (name, toolUseId, wt) => {
    w(path.join(sd, 'agent-' + name + '.meta.json'), { agentType: 'general-purpose', toolUseId, spawnedWithWorktree: wt, description: SENT });
    fs.writeFileSync(path.join(sd, 'agent-' + name + '.jsonl'),
      JSON.stringify({ type: 'api-request', params: { thinking: { type: 'adaptive' } } }) + '\n' +
      JSON.stringify({ type: 'user', timestamp: new Date((NOW - 600) * 1000).toISOString(), message: { role: 'user', content: SENT } }) + '\n' +
      asst('m1', NOW - 590, { input_tokens: 2, cache_creation_input_tokens: 1000, cache_read_input_tokens: 0, output_tokens: 100, output_tokens_details: { thinking_tokens: 40 } }, [{ type: 'thinking', thinking: SENT }, { type: 'tool_use', name: 'Bash', input: { command: SENT } }]) +
      asst('m1', NOW - 589, { input_tokens: 2, cache_creation_input_tokens: 1000, cache_read_input_tokens: 0, output_tokens: 100, output_tokens_details: { thinking_tokens: 40 } }, [{ type: 'tool_use', name: 'Read', input: {} }]) +
      asst('m2', NOW - 300, { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 2000, output_tokens: 300, output_tokens_details: { thinking_tokens: 0 } }, [{ type: 'text', text: SENT }]));
  };
  tr('i1', 'toolu_impl1', true); tr('i2', 'toolu_impl2', false); tr('x1', 'toolu_not_impl', true);
  return { root, runs, state, proj, results };
}
const opts = (f) => ({ now: NOW, days: 7, runsDir: f.runs, stateDirPath: f.state, resultsDir: f.results, projectsDir: f.proj });

test('1 percentile nearest-rank', () => {
  assert.strictEqual(M.percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 50), 5);
  assert.strictEqual(M.percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 90), 9);
  assert.strictEqual(M.percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 99), 10);
  assert.strictEqual(M.percentile([7], 99), 7);
  assert.strictEqual(M.percentile([], 50), null);
  assert.deepStrictEqual(M.dist([3, 1, 2], [50]), { n: 3, p50: 2, max: 3 });
});

test('2 engine classification', () => {
  assert.strictEqual(M.classifyEngine('local', 'GLM-5.3-Flash-NVFP4'), 'local-glm');
  assert.strictEqual(M.classifyEngine('local', 'Qwen3-27B'), 'local-27b');
  assert.strictEqual(M.classifyEngine('grok', 'grok-4.7'), 'grok');
  assert.strictEqual(M.classifyEngine('agy', 'gemini-4-neon-high'), 'neon');
  assert.strictEqual(M.classifyEngine('agy', 'gemini-4-carbon-high'), 'other:agy');
  assert.strictEqual(M.classifyEngine('codex', 'gpt-6.3-astra'), 'astra');
  assert.strictEqual(M.classifyEngine('claude-native', 'sonnet'), 'sonnet-subagent');
  assert.strictEqual(M.classifyEngine('claude-native', 'claude-fable-5-2'), 'other:claude-native');
});

test('3 concurrency sweep', () => {
  const c = M.concurrency([{ start: 0, end: 10 }, { start: 5, end: 15 }, { start: 20, end: 21 }]);
  assert.strictEqual(c.peak, 2);
  assert.strictEqual(c.typical, 1); // 1 for 11s, 2 for 5s -> median level 1
  assert.deepStrictEqual(M.concurrency([]), { intervals: 0, typical: null, peak: null });
});

test('4 buildStats merges ledger, manifest, result and matched transcripts', () => {
  const f = fixture();
  const r = M.buildStats(opts(f));
  const g = r.engines['local-glm'];
  assert.strictEqual(g.n_runs, 2);
  assert.strictEqual(g.per_run.n_with_usage, 2);
  assert.strictEqual(g.per_run.input_tokens.max, 2000);
  assert.strictEqual(g.per_run.turns.p50, 10);
  assert.strictEqual(g.status_truncated, 1);
  assert.deepStrictEqual(g.effort_counts, { high: 1 });
  assert.strictEqual(g.concurrency.peak, 2);
  assert.ok(Math.abs(g.per_run.cache_hit_ratio - 5000 / 8000) < 1e-9);
  const k = r.engines.grok; assert.strictEqual(k.n_runs, 1); assert.ok(k.missing.includes('per_run_usage_tokens_missing'));
  assert.strictEqual(r.engines.astra.n_runs, 0); // reviewer role and 30-day-old run excluded
  const s = r.engines['sonnet-subagent'];
  assert.strictEqual(s.n_transcripts, 2);
  assert.strictEqual(s.per_request.n, 4); // m1 deduped across its two stream lines: 2 agents x (m1, m2)
  assert.deepStrictEqual([s.per_request.input_len.max, s.per_request.input_len.p50], [2110, 1002]);
  assert.strictEqual(s.per_task.tool_calls.max, 2);
  assert.strictEqual(s.per_task.turns.p50, 2);
  assert.ok(Math.abs(s.per_request.thinking_tokens_share_of_output - 80 / 800) < 1e-9);
  assert.strictEqual(r.engines['sonnet-subagent-wt'].n_transcripts, 1);
});

test('5 numbers only: sentinels never reach json or md, leaves are numbers or fixed labels', () => {
  const f = fixture();
  const r = M.buildStats(opts(f));
  const js = JSON.stringify(r); const md = M.renderMd(r);
  assert.ok(!js.includes(SENT) && !md.includes(SENT));
  assert.ok(!/toolu_|r-glm|SENTINEL/.test(js + md));
  assert.ok(!/free text/.test(js + md));
  const allowedKeysWithStrings = new Set(['missing']);
  const walk = (o, key) => {
    if (o === null || typeof o === 'number') return;
    if (Array.isArray(o)) { assert.ok(allowedKeysWithStrings.has(key), 'array only under missing: ' + key); o.forEach((x) => assert.match(x, /^[a-z_0-9]+$/)); return; }
    assert.strictEqual(typeof o, 'object', 'leaf under ' + key + ' is ' + typeof o);
    for (const [k, v] of Object.entries(o)) walk(v, k);
  };
  walk(r.engines, 'engines');
  // end to end through the CLI too
  const out = execFileSync(process.execPath, [path.join(__dirname, 'implementer-ctx-stats.js'), '--days', '7', '--json', '--now', String(NOW), '--runs-dir', f.runs, '--state-dir', f.state, '--results-dir', f.results, '--projects-dir', f.proj], { encoding: 'utf8', env: Object.assign({}, process.env, { HOME: f.root }) });
  assert.ok(!out.includes(SENT));
  assert.ok(JSON.parse(out).engines['local-glm']);
});

test('6 negative control: transcript not tied to an implementer run_id is not counted', () => {
  const f = fixture();
  const r = M.buildStats(opts(f));
  assert.strictEqual(r.engines['sonnet-subagent'].n_transcripts, 2); // x1 (toolu_not_impl) dropped
  const ids = M.collectTranscripts({ projectsDir: f.proj, since: 0 }).map((t) => t.toolUseId).sort();
  assert.deepStrictEqual(ids, ['toolu_impl1', 'toolu_impl2', 'toolu_not_impl']);
});

test('7 negative control: hostile runner strings never reach engine keys, json or md', () => {
  // strict identifier allowlist: only [a-z0-9_-]{1,24} (after lowercasing) may become a label
  assert.strictEqual(M.classifyEngine('ev|il', 'x'), 'other:unknown');
  assert.strictEqual(M.classifyEngine('bad\nrunner', 'x'), 'other:unknown');
  assert.strictEqual(M.classifyEngine('a'.repeat(25), 'x'), 'other:unknown');
  assert.strictEqual(M.classifyEngine('UPPER', 'x'), 'other:upper'); // lowercased, <=24 chars: allowed
  assert.strictEqual(M.classifyEngine('', 'x'), 'other:unknown');
  // end to end: '|' and newline runners from the manifest must not leak into keys or table cells
  const f = fixture();
  const w = (name, o) => fs.writeFileSync(path.join(f.runs, name), JSON.stringify(o));
  w('z1.manifest.json', { run_id: 'r-pipe', role: 'implementer', runner: 'ev|il', model: 'm', started_epoch: NOW - 100, ended_epoch: NOW - 90, final_status: 'committed' });
  w('z2.manifest.json', { run_id: 'r-nl', role: 'implementer', runner: 'ev\nil', model: 'm', started_epoch: NOW - 80, ended_epoch: NOW - 70, final_status: 'committed' });
  const r = M.buildStats(opts(f));
  const keys = Object.keys(r.engines).join(',');
  const js = JSON.stringify(r.engines); const md = M.renderMd(r);
  assert.ok(!keys.includes('|') && !keys.includes('\n'), 'engine keys contain raw runner text: ' + keys);
  assert.ok(!js.includes('ev|il') && !js.includes('ev\nil'));
  assert.ok(!md.includes('ev|il') && !md.includes('ev\nil'));
  assert.ok(r.engines['other:unknown'].n_runs >= 2); // both hostile runs land in the fixed bucket
});

test('8 dist max: 200k samples must not overflow the stack, empty stays null', () => {
  const n = 200000;
  const big = Array.from({ length: n }, (_, i) => (i % 1000) + 1);
  let d;
  assert.doesNotThrow(() => { d = M.dist(big, [50]); });
  assert.strictEqual(d.n, n);
  assert.strictEqual(d.max, 1000);
  assert.deepStrictEqual(M.dist([], [50]), { n: 0, p50: null, max: null });
});

test('10 zero-length intervals count as concurrency 1; markdown has no raw null', () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.runs, 'z0.manifest.json'), JSON.stringify({
    run_id: 'r-qwen0', role: 'implementer', runner: 'local', model: 'Qwen3-27B',
    started_epoch: NOW - 50, ended_epoch: NOW - 50, final_status: 'committed',
  }));
  const r = M.buildStats(opts(f));
  const c = r.engines['local-27b'].concurrency;
  assert.strictEqual(c.intervals, 1);
  assert.strictEqual(c.peak, 1);
  assert.strictEqual(c.typical, null);
  const md = M.renderMd(r);
  assert.ok(!md.includes('null'), md);
  assert.ok(md.includes('—/1'));
});

test('11 ledger per_request_tokens feeds per_request_receipt and leaves per_run unchanged', () => {
  const f = fixture();
  const row = (o) => JSON.stringify(Object.assign({ role: 'implementer' }, o)) + '\n';
  fs.appendFileSync(path.join(f.state, 'dispatch-usage-202612.jsonl'),
    row({
      run_id: 'r-glm1', runner: 'local', model: 'GLM-5.3-Flash-NVFP4', status: 'committed',
      started_at: NOW - 1000, ended_at: NOW - 500, wall_secs: 500,
      usage: { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 3000 },
      per_request_tokens: [
        { model: 'glm', ts: NOW - 800, input_tokens: 100, cached_input_tokens: 40, output_tokens: 10, stream: true },
        { model: null, ts: null, input_tokens: null, cached_input_tokens: null, output_tokens: null, stream: true },
      ],
    }));
  const before = M.buildStats(opts(fixture()));
  const r = M.buildStats(opts(f));
  const g = r.engines['local-glm'];
  assert.strictEqual(g.per_request_receipt.n, 2);
  assert.strictEqual(g.per_request_receipt.n_usage_null, 1);
  assert.strictEqual(g.per_request_receipt.n_runs_with_receipt, 1);
  assert.strictEqual(g.per_request_receipt.input_tokens.n, 1);
  assert.strictEqual(g.per_request_receipt.input_tokens.p50, 100);
  assert.strictEqual(g.per_request_receipt.input_tokens.p90, 100);
  assert.strictEqual(g.per_request_receipt.input_tokens.max, 100);
  assert.strictEqual(g.per_request_receipt.cached_input_tokens.max, 40);
  assert.strictEqual(g.per_request_receipt.output_tokens.max, 10);
  assert.deepStrictEqual(g.per_run, before.engines['local-glm'].per_run);
  assert.ok(g.missing.includes('per_request_receipt_missing') === false);
  assert.ok(r.engines.grok.missing.includes('per_request_receipt_missing'));
});

test('9 negative control: transcript data suppresses sonnet missing codes', () => {
  const f = fixture();
  const r = M.buildStats(opts(f));
  const s = r.engines['sonnet-subagent'];
  assert.ok(s.n_transcripts > 0); // ts has turns and thinking tokens
  assert.ok(!s.missing.includes('num_turns_missing'), 'missing=' + s.missing.join(','));
  assert.ok(!s.missing.includes('reasoning_tokens_missing'), 'missing=' + s.missing.join(','));
  assert.ok(s.missing.includes('per_run_usage_tokens_missing')); // ledger really has no usage rows
  assert.ok(r.engines.grok.missing.includes('num_turns_missing')); // no transcripts there: still flagged
});

// ---- size grouping, per-call / per-task grouping (BL: manifest-size) ----
// RED on the base: no by_size / group keys, manifest size ignored, receipt calls of heterogeneous engines not in a distribution.
function sizeFixture() {
  const f = fixture();
  const w = (n, o) => fs.writeFileSync(path.join(f.runs, n), JSON.stringify(o));
  // size from manifest top-level, from brief_header, invalid value, absent
  w('s1.manifest.json', { run_id: 'r-s1', role: 'implementer', runner: 'grok', model: 'grok-4.7', started_epoch: NOW - 900, ended_epoch: NOW - 800, size: 'M' });
  w('s2.manifest.json', { run_id: 'r-s2', role: 'implementer', runner: 'grok', model: 'grok-4.7', started_epoch: NOW - 900, ended_epoch: NOW - 800, brief_header: { size: 'S' } });
  w('s3.manifest.json', { run_id: 'r-s3', role: 'implementer', runner: 'grok', model: 'grok-4.7', started_epoch: NOW - 900, ended_epoch: NOW - 800, size: 'HUGE' });
  w('s4.manifest.json', { run_id: 'r-s4', role: 'implementer', runner: 'codex', model: 'gpt-6.2-terra', started_epoch: NOW - 900, ended_epoch: NOW - 800 });
  // the sonnet transcripts' run rows: toolu_impl1 is size M via the ledger row
  const lf = path.join(f.state, 'dispatch-usage-202612.jsonl');
  const rq = (i, c, o) => ({ input_tokens: i, cached_input_tokens: c, output_tokens: o });
  const row = (o) => JSON.stringify(Object.assign({ role: 'implementer' }, o)) + '\n';
  fs.appendFileSync(lf,
    row({ run_id: 'toolu_impl1', runner: 'claude-native', model: 'sonnet', status: 'committed', started_at: NOW - 600, size: 'M' }) +
    row({ run_id: 'r-s1', runner: 'grok', model: 'grok-4.7', status: 'committed', started_at: NOW - 900, per_request_tokens: [rq(100, 50, 10), rq(300, 100, 20), { }] }) +
    row({ run_id: 'r-s4', runner: 'codex', model: 'gpt-6.2-terra', status: 'committed', started_at: NOW - 900, per_request_tokens: [rq(1000, 0, 5)] }));
  return f;
}

test('10 size: manifest size, brief_header size and ledger size are read; invalid or absent -> 未標 group', () => {
  const r = M.buildStats(opts(sizeFixture()));
  const g = r.engines.grok.by_size;
  assert.deepStrictEqual(Object.keys(g).sort(), ['M', 'S', M.UNLABELED].sort());
  assert.strictEqual(g.M.n_runs, 1); assert.strictEqual(g.S.n_runs, 1);
  assert.strictEqual(g[M.UNLABELED].n_runs, 2); // r-grok1 (no size) + HUGE, never guessed into a size
  assert.strictEqual(r.engines['codex-terra'].by_size[M.UNLABELED].n_runs, 1);
  assert.deepStrictEqual(Object.keys(r.by_size).sort(), ['M', 'S', M.UNLABELED].sort());
  assert.strictEqual(M.SIZES.join(), 'XS,S,M,L,XL');
});

test('11 grouping: receipt calls of heterogeneous engines feed the per-call distribution; per-task peak, cumulative, reqs', () => {
  const r = M.buildStats(opts(sizeFixture()));
  const m = r.engines.grok.by_size.M; // one run, receipt (grok: input includes cached): 100, 300, and one usage-less row
  assert.strictEqual(m.call_input.n, 2); assert.strictEqual(m.call_input.max, 300); assert.strictEqual(m.call_input.p50, 100);
  assert.strictEqual(m.n_usage_null, 1);
  assert.strictEqual(m.task_peak_input.max, 300); assert.strictEqual(m.task_cum_input.max, 400); assert.strictEqual(m.task_reqs.max, 2);
  assert.strictEqual(r.engines['codex-terra'].group.task_cum_input.max, 1000);
  // transcripts: size M comes from the ledger row of toolu_impl1; the other agent stays unlabeled
  const sm = r.engines['sonnet-subagent'].by_size;
  assert.strictEqual(sm.M.n_transcripts, 1); assert.strictEqual(sm[M.UNLABELED].n_transcripts, 1);
  assert.strictEqual(sm.M.task_peak_input.max, 2110); assert.strictEqual(sm.M.task_cum_input.max, 1002 + 2110); assert.strictEqual(sm.M.task_reqs.max, 2);
  assert.strictEqual(sm.M.call_input.n, 2);
  // whole-engine group equals the sum of its size groups
  assert.strictEqual(r.engines['sonnet-subagent'].group.call_input.n, 4);
  // overall by_size M = grok M run + sonnet M transcript
  assert.strictEqual(r.by_size.M.n_runs + r.by_size.M.n_transcripts, r.engines.grok.by_size.M.n_runs + r.engines['sonnet-subagent'].by_size.M.n_runs + 1);
});

test('12 md and json outputs carry the size groups; numbers only still holds', () => {
  const r = M.buildStats(opts(sizeFixture()));
  const md = M.renderMd(r);
  assert.ok(md.includes('依大小（全引擎）') && md.includes('- M: runs=') && md.includes('- ' + M.UNLABELED + ': runs='));
  assert.ok(md.includes('- grok / M: '));
  assert.ok(!/r-s1|toolu_/.test(md + JSON.stringify(r)));
});

// ---- grok g1 fixes: per-runner cache semantics, one count per task across buckets ----
test('13 receipt and run input follow the runner family: OpenAI-style input already includes cached, Anthropic adds cache', () => {
  // RED on the previous version: every runner got input + cached (grok 150 -> 200 would read 250)
  const rq = (i, c) => ({ input_tokens: i, cached_input_tokens: c, output_tokens: 1 });
  const g = M.groupMetrics([{ id: 'a', runner: 'grok', receiptReqs: [rq(200, 150)] }, { id: 'b', runner: 'codex', receiptReqs: [rq(300, 100)] }], []);
  assert.strictEqual(g.call_input.max, 300); assert.strictEqual(g.call_input.p50, 200);
  assert.strictEqual(g.task_cum_input.max, 300);
  const cl = M.groupMetrics([{ id: 'c', runner: 'claude-native', receiptReqs: [rq(10, 90)] }], []);
  assert.strictEqual(cl.call_input.max, 100); // Anthropic: input excludes cache, so add
  // cached only (no input_tokens) is used as is for an OpenAI-style runner
  assert.strictEqual(M.groupMetrics([{ id: 'd', runner: 'grok', receiptReqs: [{ cached_input_tokens: 70 }] }], []).call_input.max, 70);
  // run totals: grok input 1000 with cache_read 800 stays 1000; claude-native input 10 + 800 + 5
  const run = M.groupMetrics([{ id: 'e', runner: 'grok', input: 1000, cacheRead: 800 }, { id: 'f', runner: 'claude-native', input: 10, cacheRead: 800, cacheCreate: 5 }], []);
  assert.strictEqual(run.run_input.max, 1000); assert.strictEqual(run.run_input.p50, 815);
});

test('14 a run with a matched transcript is counted once even when run and transcript fall in different engine buckets, and overall', () => {
  const f = fixture();
  // a claude-native run whose model is not sonnet lands in other:claude-native, its transcript in sonnet-subagent
  fs.writeFileSync(path.join(f.runs, 'fb.manifest.json'), JSON.stringify({ run_id: 'toolu_impl1', role: 'implementer', runner: 'claude-native', model: 'fable', started_epoch: NOW - 600 }));
  const lf = path.join(f.state, 'dispatch-usage-202612.jsonl');
  fs.appendFileSync(lf, JSON.stringify({ role: 'implementer', run_id: 'toolu_impl1', runner: 'claude-native', model: 'fable', status: 'committed', started_at: NOW - 600, size: 'S', per_request_tokens: [{ input_tokens: 5, cached_input_tokens: 5, output_tokens: 5 }] }) + '\n');
  const r = M.buildStats(opts(f));
  const total = r.by_size.S; // the run is size S; its receipt (one request) must not add to the transcript's two requests
  assert.strictEqual(total.call_input.n, 2);
  const eng = Object.values(r.engines).filter((o, i) => !/-wt$/.test(Object.keys(r.engines)[i])).reduce((s, o) => s + (o.by_size.S ? o.by_size.S.call_input.n : 0), 0);
  assert.strictEqual(eng, 2); // per-engine buckets add up to the same number, no second copy
  // the transcript inherits the run's size even though the engine label differs
  assert.strictEqual(r.engines['sonnet-subagent'].by_size.S.n_transcripts, 1);
});

test('15 a transcript whose toolUseId matches no ledger implementer run is not counted (test 6 filter); a matched run without a size is a null-size row in 未標 and inherits nothing', () => {
  const r = M.buildStats(opts(sizeFixture()));
  const sm = r.engines['sonnet-subagent'];
  assert.strictEqual(sm.n_transcripts, 2); // x1 (toolu_not_impl) matches no run: dropped before grouping, so it cannot inflate any group
  assert.strictEqual(sm.by_size[M.UNLABELED].n_transcripts, 1); // toolu_impl2: a run with no size -> size null, 未標
  assert.strictEqual(sm.by_size.M.n_transcripts, 1); // only toolu_impl1 (size M); the sizeless one did not take M
  assert.strictEqual(r.by_size[M.UNLABELED].n_transcripts, 1);
});

test('16 join key: a claude-native run_id is the Agent tool_use id, which is also the transcript toolUseId', () => {
  const g = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'dispatch-model-guard.js'), 'utf8');
  assert.ok(/const runId = String\(input\.tool_use_id/.test(g) && /run_id: runId,/.test(g)); // the writer of the ledger run_id
  const f = sizeFixture();
  const r = M.buildStats(opts(f));
  assert.strictEqual(r.engines['sonnet-subagent'].by_size.M.n_transcripts, 1); // toolUseId === run id => the transcript took the run's size
});

test('17 a worktree transcript is counted in sonnet-subagent (only the -wt bucket is a duplicate view): its parent receipt counts once, the -wt bucket adds nothing to totals', () => {
  const f = fixture(); // toolu_impl1 transcript is a worktree one
  fs.appendFileSync(path.join(f.state, 'dispatch-usage-202612.jsonl'), JSON.stringify({ role: 'implementer', run_id: 'toolu_impl1', runner: 'claude-native', model: 'sonnet', status: 'committed', started_at: NOW - 600, size: 'S', per_request_tokens: [{ input_tokens: 5, cached_input_tokens: 5, output_tokens: 5 }] }) + '\n');
  const r = M.buildStats(opts(f));
  assert.strictEqual(r.engines['sonnet-subagent-wt'].n_transcripts, 1);
  assert.strictEqual(r.by_size.S.n_transcripts, 1); // not 2: the -wt copy is excluded from totals
  assert.strictEqual(r.by_size.S.call_input.n, 2); // transcript's 2 requests only; the receipt row is not a third
});

test('18 a request with a missing cache field counts as 0 and never turns the distributions into NaN', () => {
  const g = M.groupMetrics([], [{ toolUseId: 'x', reqs: [{ in: 5, out: 1 }, { in: 7, cr: 3, cc: 2, out: 1 }] }]);
  assert.strictEqual(g.call_input.max, 12); assert.strictEqual(g.call_input.p50, 5);
  assert.strictEqual(g.task_cum_input.max, 17);
});

test('19 explicit top-level size:null in a new manifest lands in 未標 even when brief_header.size is present', () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.runs, 'sn.manifest.json'), JSON.stringify({
    run_id: 'r-explicit-null', role: 'implementer', runner: 'grok', model: 'grok-4.7',
    started_epoch: NOW - 200, ended_epoch: NOW - 150, size: null, brief_header: { size: 'S' },
  }));
  const r = M.buildStats(opts(f));
  assert.strictEqual(r.engines.grok.by_size.S, undefined);
  assert.strictEqual(r.engines.grok.by_size[M.UNLABELED].n_runs, 2); // r-grok1 + r-explicit-null
});
