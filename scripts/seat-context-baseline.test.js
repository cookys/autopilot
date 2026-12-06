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

// filters: seat, pool, since/until
const run = (...a) => spawnSync('node', [path.join(__dirname, 'seat-context-baseline.js'), '--ledger', path.join(dir, 'l.jsonl'), '--tasks-dir', tdir, '--now', '2026-12-06T00:00:00Z', ...a], { encoding: 'utf8' });
assert.strictEqual(JSON.parse(run('--seat', 'nobody').stdout).overall.n_tasks, 0);
assert.strictEqual(JSON.parse(run('--seat', 'autopilot--claude').stdout).overall.n_tasks, 2);
assert.strictEqual(JSON.parse(run('--pool', 'p1').stdout).overall.n_tasks, 0); // rows carry no pool
assert.strictEqual(JSON.parse(run('--since', '2026-12-05T09:30:00Z').stdout).overall.n_tasks, 0); // created_at 09:00 excluded
assert.strictEqual(JSON.parse(run('--until', '2026-12-05T09:30:00Z').stdout).overall.n_tasks, 0); // ledger ts 10:00 excluded
assert.strictEqual(JSON.parse(run('--since', '2026-12-05T08:00:00Z', '--until', '2026-12-05T12:00:00Z', '--class', 'xs-s').stdout).overall.n_tasks, 2);
assert.notStrictEqual(run('--class', 'm').status, 0);

// --compare stop-loss rules
const rcpt = (o) => ({ overall: { n_tasks: o.n ?? 30, first_pass_rate: { rate: o.fp ?? 0.9, n: o.done ?? o.n ?? 30 }, cache_hit_rate: { rate: o.cache ?? 0.8 }, tokens_per_task: { mean_io: o.io ?? 1000, mean_total: 5000 } } });
const wr = (n, o) => { const f = path.join(dir, n + '.json'); fs.writeFileSync(f, JSON.stringify(rcpt(o))); return f; };
const cmp = (a, b) => spawnSync('node', [path.join(__dirname, 'seat-context-baseline.js'), '--compare', wr('a', a), wr('b', b)], { encoding: 'utf8' });
const verdict = (r) => JSON.parse(r.stdout.slice(r.stdout.indexOf('\n{') + 1)).verdict;
const good = { io: 600 }; // -40% io, others equal
let c = cmp({}, good);
assert.strictEqual(c.status, 0, c.stdout); assert.strictEqual(verdict(c), 'CONTINUE');
c = cmp({}, { io: 600, fp: 0.84 }); // first-pass -6pp
assert.strictEqual(c.status, 3); assert.strictEqual(verdict(c), 'STOP'); assert.match(c.stdout, /first-pass down/);
c = cmp({}, { io: 600, done: 27 }); // completion 100% -> 90% = -10pp
assert.strictEqual(c.status, 3); assert.match(c.stdout, /completion down/);
c = cmp({}, { io: 600, cache: 0.64 }); // cache -16pp
assert.strictEqual(c.status, 3); assert.match(c.stdout, /cache hit down/);
c = cmp({}, { io: 600, cache: 0.66 }); // cache -14pp: not a stop
assert.strictEqual(c.status, 0);
c = cmp({}, { io: 1200 }); // +20% io
assert.strictEqual(c.status, 3); assert.match(c.stdout, /up 20\.0%/);
c = cmp({}, { io: 900 }); // -10%: not down 30%
assert.strictEqual(c.status, 3); assert.match(c.stdout, /not down >=30%/);
c = cmp({}, { io: 700 }); // exactly -30%
assert.strictEqual(c.status, 0);
c = cmp({ n: 20, done: 19 }, { n: 20, done: 18, io: 600 }); // completion exactly -5pp (float: -4.999999999999993)
assert.strictEqual(c.status, 3); assert.match(c.stdout, /completion down/);
c = cmp({ cache: 0.7 }, { cache: 0.55, io: 600 }); // cache exactly -15pp (float: -14.999999999999991)
assert.strictEqual(c.status, 3); assert.match(c.stdout, /cache hit down/);
c = cmp({}, { n: 19, io: 1200 }); // would STOP but N<20
assert.strictEqual(c.status, 4); assert.strictEqual(verdict(c), 'INSUFFICIENT_N');
c = cmp({ n: 5 }, good);
assert.strictEqual(c.status, 4);
fs.rmSync(dir, { recursive: true });
console.log('seat-context-baseline: ok');
