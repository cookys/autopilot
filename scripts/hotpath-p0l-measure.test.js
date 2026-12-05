'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, 'hotpath-p0l-measure.sh');
const run = (args, opts = {}) => spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf8', timeout: 120000, ...opts });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'p0l-test-'));
const row = (hook, at, u, s, rss) => JSON.stringify({ hook, result: 'allow', seconds: 0.1, at, cpu_user_s: u, cpu_sys_s: s, max_rss_kb: rss });

test('--dry-run exits 0 and writes nothing', () => {
  const d = tmp();
  try {
    const out = path.join(d, 'o.json'); const raw = path.join(d, 'raw.txt');
    for (const args of [['--step', 'nonroot', '--dry-run', '--out', out], ['--step', 'root', '--dry-run', '--raw-out', raw, '--out', out]]) {
      const r = run(args);
      assert.strictEqual(r.status, 0, r.stderr);
      assert.match(r.stdout, /\[dry-run\]/);
    }
    assert.deepStrictEqual(fs.readdirSync(d), []);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('--step root without root exits 77', { skip: process.getuid && process.getuid() === 0 }, () => {
  const r = run(['--step', 'root', '--raw-out', path.join(os.tmpdir(), 'never-written.txt')]);
  assert.strictEqual(r.status, 77);
  assert.match(r.stderr, /needs root/);
});

test('missing values and unknown arguments exit 64', () => {
  for (const args of [['--step'], ['--step', 'nonroot', '--runs'], ['--step', 'nonroot', '--stats-file'], ['--step', 'nonroot', '--bogus'], [], ['--step', 'nonroot', '--runs', 'x'], ['--step', 'other']]) {
    assert.strictEqual(run(args).status, 64, JSON.stringify(args));
  }
});

test('nonroot computes cpu_s/hour and max RSS from a synthetic stats file', () => {
  const d = tmp();
  try {
    const f = path.join(d, 'stats.jsonl');
    fs.writeFileSync(f, [
      row('alpha', '2026-12-01T00:00:00.000Z', 0.5, 0.25, 40000),
      row('alpha', '2026-12-01T01:00:00.000Z', 1.0, 0.25, 90000),
      row('beta', '2026-12-01T00:30:00.000Z', 0.1, 0.1, 30000),
    ].join('\n') + '\n');
    const r = run(['--step', 'nonroot', '--runs', '1', '--stats-file', f]);
    assert.strictEqual(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.strictEqual(j.stats.status, 'ok');
    assert.strictEqual(j.stats.window_hours, 1);
    const a = j.stats.hooks.find((h) => h.hook === 'alpha');
    assert.strictEqual(a.runs, 2); assert.strictEqual(a.cpu_s_per_hour, 2); assert.strictEqual(a.max_rss_kb, 90000);
    assert.strictEqual(j.stats.hooks.find((h) => h.hook === 'beta').cpu_s_per_hour, 0.2);
    assert.strictEqual(j.latency.length, 4);
    for (const l of j.latency) { assert.strictEqual(l.n, 1); assert.ok(l.p50_ms > 0 && l.p95_ms >= l.p50_ms); }
    assert.ok(!r.stdout.includes(os.hostname()) || os.hostname().length < 4);
    assert.ok(!r.stdout.includes(os.homedir()));
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('missing stats file reports no data, not zero', () => {
  const r = run(['--step', 'nonroot', '--runs', '1', '--stats-file', path.join(os.tmpdir(), 'p0l-does-not-exist.jsonl')]);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stderr, /無資料/);
  const j = JSON.parse(r.stdout);
  assert.strictEqual(j.stats.status, 'no_data');
  assert.strictEqual(j.stats.hooks, undefined);
});

test('negative control: malformed stats lines are skipped and counted, never turned into zero', () => {
  const d = tmp();
  try {
    const f = path.join(d, 'bad.jsonl');
    fs.writeFileSync(f, ['{not json', JSON.stringify({ hook: 'x' }), JSON.stringify({ hook: 'x', at: 'garbage', cpu_user_s: 1, cpu_sys_s: 1, max_rss_kb: 1 }),
      JSON.stringify({ hook: 'old', at: '2026-12-01T00:00:00.000Z', seconds: 1 })].join('\n') + '\n');
    let r = run(['--step', 'nonroot', '--runs', '1', '--stats-file', f]);
    let j = JSON.parse(r.stdout);
    assert.strictEqual(j.stats.status, 'no_data', 'all-bad input must not look like a measurement');
    assert.strictEqual(j.stats.skipped_malformed, 3);
    assert.strictEqual(j.stats.skipped_no_resource_fields, 1);
    fs.appendFileSync(f, row('good', '2026-12-01T00:00:00.000Z', 2, 0, 5000) + '\n' + row('good', '2026-12-01T02:00:00.000Z', 2, 0, 7000) + '\n');
    r = run(['--step', 'nonroot', '--runs', '1', '--stats-file', f]);
    j = JSON.parse(r.stdout);
    assert.strictEqual(j.stats.status, 'ok');
    assert.strictEqual(j.stats.skipped_malformed, 3);
    assert.strictEqual(j.stats.hooks.length, 1);
    assert.strictEqual(j.stats.hooks[0].cpu_s_per_hour, 2);
    assert.match(r.stderr, /skipped 3 malformed/);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('root analysis groups execs by parent comm and applies the 90% bar (no root needed with --analyze-only)', () => {
  const d = tmp();
  try {
    const f = path.join(d, 'raw.txt');
    const lines = ['TIME(s) PCOMM            PID    PPID   RET ARGS',
      '12:00:00 bash 100 1 0 /bin/bash -c x'];
    for (let i = 0; i < 9; i++) lines.push(`12:00:${String(i + 2).padStart(2, "0")} fleet-cli ${200 + i} 100 0 fleet whoami`);
    lines.push('12:00:09 fleet-cli 300 999999991 0 fleet whoami');
    fs.writeFileSync(f, lines.join('\n') + '\n');
    let r = run(['--step', 'root', '--analyze-only', f]);
    const j = JSON.parse(r.stdout);
    assert.strictEqual(j.focus.execs, 10);
    assert.strictEqual(j.focus.by_parent.find((p) => p.parent_comm === 'bash').count, 9);
    assert.strictEqual(j.focus.named_share_pct, 90);
    assert.strictEqual(r.status, 0);
    // negative control: only half the fleet-cli execs have a resolvable parent -> must fail the bar
    const half = ['0.001 bash 100 1 0 x'];
    for (let i = 0; i < 5; i++) half.push(`0.1 fleet-cli ${200 + i} 100 0 fleet`);
    for (let i = 0; i < 5; i++) half.push(`0.2 fleet-cli ${300 + i} 999999991 0 fleet`);
    fs.writeFileSync(f, half.join('\n') + '\n');
    r = run(['--step', 'root', '--analyze-only', f]);
    assert.strictEqual(r.status, 1);
    assert.strictEqual(JSON.parse(r.stdout).pass, false);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('unrounded 90% bar: 8999 of 10000 named fails; unwritable --out and bad stat timestamp are handled', () => {
  const d = tmp();
  try {
    const f = path.join(d, 'raw.txt');
    const lines = ['12:00:00 bash 100 1 0 x'];
    for (let i = 0; i < 8999; i++) lines.push(`12:00:01 fleet-cli ${1000 + i} 100 0 fleet`);
    for (let i = 0; i < 1001; i++) lines.push(`12:00:02 fleet-cli ${20000 + i} 999999991 0 fleet`);
    fs.writeFileSync(f, lines.join('\n') + '\n');
    let r = run(['--step', 'root', '--analyze-only', f]);
    assert.strictEqual(JSON.parse(r.stdout).pass, false);
    assert.strictEqual(r.status, 1);
    r = run(['--step', 'root', '--analyze-only', f, '--out', path.join(d, 'no-such-dir', 'o.json')]);
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /cannot write summary/);
    const s = path.join(d, 'stats.jsonl');
    fs.writeFileSync(s, JSON.stringify({ at: { toString: null }, hook: 'x', cpu_user_s: 1, cpu_sys_s: 0, max_rss_kb: 1 }) + '\n');
    r = run(['--step', 'nonroot', '--runs', '1', '--stats-file', s]);
    assert.strictEqual(JSON.parse(r.stdout).stats.skipped_malformed, 1);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('offline analysis never resolves parents through /proc; an empty --focus is no data, not a fallback to all execs', () => {
  const d = tmp();
  try {
    const f = path.join(d, 'raw.txt');
    // ppid is this very process: /proc would name it, a capture-only analysis must call it unresolved
    const lines = []; for (let i = 0; i < 10; i++) lines.push(`12:00:0${i} fleet-cli ${5000 + i} ${process.pid} 0 fleet`);
    fs.writeFileSync(f, lines.join('\n') + '\n');
    let r = run(['--step', 'root', '--analyze-only', f]);
    assert.strictEqual(JSON.parse(r.stdout).named_share_pct, 0);
    assert.strictEqual(r.status, 1);
    r = run(['--step', 'root', '--analyze-only', f, '--focus', 'no-such-comm']);
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /focus matched no execs/);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});
