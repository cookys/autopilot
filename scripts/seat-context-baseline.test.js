#!/usr/bin/env node
'use strict';
// Fixture test for seat-context-baseline.js (negative control: host/account must not leak).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { percentile, compute } = require('./seat-context-baseline.js');

assert.strictEqual(percentile([1, 2, 3, 4], 50), 2);
assert.strictEqual(percentile([1, 2, 3, 4], 95), 4);
assert.strictEqual(percentile([], 50), null);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scb-test-'));
const tdir = path.join(dir, 'tasks');
fs.mkdirSync(tdir);
const A = '01AAAAAAAAAAAAAAAAAAAAAAAA', B = '01BBBBBBBBBBBBBBBBBBBBBBBB', C = '01CCCCCCCCCCCCCCCCCCCCCCCC';
const mem = 'ns/secrethost-secretacct/autopilot--claude';
const row = (t, i, o, cr, cw) => ({ ts: '2026-12-05T10:00:00Z', member: mem, fleet_task: t, input_tokens: i, output_tokens: o, cache_read_tokens: cr, cache_write_tokens: cw });
fs.writeFileSync(path.join(dir, 'l.jsonl'), [row(A, 10, 100, 800, 90), row(A, 0, 0, 0, 0), row(B, 10, 50, 100, 40), row(C, 5, 5, 5, 5), 'garbage'].map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n'));
const T = (o) => JSON.stringify(Object.assign({ state: 'done', size: 'S', created_at: '2026-12-05T09:00:00Z', first_progress_at: '2026-12-05T09:01:00Z', accepted_at: '2026-12-05T09:10:00Z', journal: [] }, o));
fs.writeFileSync(path.join(tdir, A + '.json'), T({ accepted_at: '2026-12-05T09:00:05Z', done_at_ms: Date.parse('2026-12-05T09:40:00Z'), journal: [{ kind: 'result', at_ms: Date.parse('2026-12-05T09:10:00Z') }] }));
fs.writeFileSync(path.join(tdir, B + '.json'), T({ size: 'XS', first_progress_at: '2026-12-05T09:03:00Z', journal: [{ kind: 'reject' }, { kind: 'result', at_ms: Date.parse('2026-12-05T09:20:00Z') }, { kind: 'accept', at_ms: Date.parse('2026-12-05T09:30:00Z') }] }));
fs.writeFileSync(path.join(tdir, C + '.json'), T({ size: 'M' }));

const tr = path.join(dir, 'proj', 'hostacct-dir');
fs.mkdirSync(tr, { recursive: true });
fs.writeFileSync(path.join(tr, 's.jsonl'), [
  { timestamp: '2026-12-05T10:00:00Z', message: { model: 'm', content: 'SECRETTEXT', usage: { input_tokens: 10, output_tokens: 7, cache_read_input_tokens: 80, cache_creation_input_tokens: 10 } } },
  { timestamp: '2026-12-05T11:00:00Z', message: { content: 'SECRETTEXT' } },
].map((x) => JSON.stringify(x)).join('\n'));
const out = path.join(dir, 'o.json');
const r = spawnSync('node', [path.join(__dirname, 'seat-context-baseline.js'), '--ledger', path.join(dir, 'l.jsonl'), '--tasks-dir', tdir, '--now', '2026-12-06T00:00:00Z', '--transcripts-root', path.join(dir, 'proj'), '--out', out], { encoding: 'utf8' });
assert.strictEqual(r.status, 0, r.stderr);
const txt = fs.readFileSync(out, 'utf8');
const j = JSON.parse(txt);
assert.strictEqual(j.overall.n_tasks, 2); // M task excluded
assert.strictEqual(j.overall.dispatch_to_first_done_result_ms.p50, 600000);
assert.strictEqual(j.overall.dispatch_to_first_done_result_ms.p95, 1200000);
assert.strictEqual(j.overall.dispatch_to_requester_accept_ms.p50, 1800000);
assert.strictEqual(j.overall.dispatch_to_requester_accept_ms.p95, 2400000);
const ts = j.transcript_series;
assert.strictEqual(ts.rows, 1);
const only = Object.values(ts.per_seat_per_day)[0][0];
assert.strictEqual(only.output_tokens, 7);
assert.strictEqual(only.cache_hit_rate, 0.8);
assert.ok(!/hostacct|SECRETTEXT/.test(txt), 'transcript leak');
assert.strictEqual(j.overall.dispatch_to_first_progress_ms.p50, 60000);
assert.strictEqual(j.overall.dispatch_to_first_progress_ms.p95, 180000);
assert.strictEqual(j.overall.first_pass_rate.first_pass, 1);
assert.strictEqual(j.overall.first_pass_rate.n, 2);
assert.strictEqual(j.overall.reopen_rate.reopened, 1);
assert.strictEqual(j.overall.tokens_per_task.mean_output, 75);
assert.strictEqual(j.overall.cache_hit_rate.rate, 900 / (900 + 130 + 20));
assert.deepStrictEqual(Object.keys(j.per_seat), ['autopilot--claude']);
assert.ok(!/secret|\/home|\/tmp|ns\/|hostacct/.test(txt), 'receipt leaks host/account/path');
const e = compute([], new Map(), { nowMs: 0 });
assert.ok(e.not_derivable.length >= 4);
fs.rmSync(dir, { recursive: true });
console.log('seat-context-baseline: ok');
