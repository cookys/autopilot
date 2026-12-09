'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

test('windowed member counts, registrations, timing and missing evidence', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-members-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, '.local/state/autopilot');
  fs.mkdirSync(dir, { recursive: true });
  const at = new Date(Date.now() - 60000).toISOString();
  const hook = 'depth0-delegate-gate';
  function write(file, rows) {
    fs.writeFileSync(path.join(dir, file), rows.map(r => JSON.stringify({ at, ...r })).join('\n'));
  }
  write('guard-stats.jsonl', [
    ...['allow', 'rewrite', 'block', 'warn'].map((result, i) => ({ hook, result, seconds: i })),
    { hook, result: 'block', at: new Date(Date.now() - 3 * 86400000).toISOString() },
    { hook: 'ask-decision', result: 'allow' },
    { hook: 'bash-workdir-prefix', result: 'warn' }
  ]);
  write('hook-log.jsonl', [...['block','allow','block','allow'].map((decision,i) => ({
    hook:'pii-read-guard', session:'retry-session', tool:'Read', input_digest:'same', decision,
    at:new Date(Date.parse(at) - 200000 + [0,60000,70000,130001][i]).toISOString()
  })), { hook, decision: 'block', intercepted: true, event: 'UserPromptSubmit', additionalContextBytes: 12 },
    { hook: 'pm-intake-c', decision: 'warn', intercepted: true }]);
  write('stop-aggregator-audit.jsonl', ['context-land-gate','pm-intake-b'].map(gate =>
    ({session:'abcdefgh-one', counter:1, gate, verdict:'block'})));
  const env = { HOME: home, AUTOPILOT_LIVE_DIR: path.join(home, 'live'), PATH: process.env.PATH };
  const report = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, 'hook-member-stats.js'),
    '--days', '2', '--json', '--probe-injection'], { env }));
  const get = name => report.members.find(r => r.member === name);
  assert.equal(report.hourly?.[0]?.max, 1);
  assert.equal(report.hourly[0].seat, 'abcdefgh');
  assert.equal(report.hourly[0].gates['context-land-gate'].median, 1);
  const filtered = JSON.parse(execFileSync(process.execPath, [path.join(__dirname,'hook-member-stats.js'),
    '--json','--seat','other'], {env}));
  assert.deepEqual(filtered.hourly, []);
  assert.equal(get('context-land-gate').retry?.status, '無法估計：記錄缺配對欄位');
  assert.equal(get('pii-read-guard').retry?.ratio, 0.5);
  assert.equal(report.host?.sessions, 2);
  assert.deepEqual(report.host.seats, []);
  const row = get(hook);
  assert.equal(report.injection?.UserPromptSubmit?.median, 12);
  assert.ok(report.probe?.some(p => p.event === 'PostCompact' && Number.isInteger(p.context)));
  assert.equal(get("branch-protection")?.activation, "opt-in 未開");
  assert.equal(get(hook).activation, "預設開");
  assert.deepEqual([row.calls, row.blocks, row.rewrites, row.medianSeconds, row.p95Seconds], [4, 1, 1, 1.5, 3]);
  assert.equal(row.hints, null); // warn also covers systemMessage
  assert.equal(get('pm-intake-c').rewrites, 1);
  assert.equal(get('bash-workdir-prefix').hints, 1);
  assert.equal(get('context-land-gate').blocks, 1);
  assert.equal(get('context-land-gate').calls, null);
  assert.equal(get('intent-capture').blocks, null);
  assert.ok(get('intent-capture').registrations.some(r => r.dispatcher === 'post-tool-chain --parallel'));
  assert.ok(report.zero.includes('ask-decision'));
  assert.ok(report.missing.includes('intent-capture'));
});

test('rejects a source redirected into .claude before reading records', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-boundary-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const excluded = path.join(home, '.claude');
  fs.mkdirSync(excluded);
  fs.writeFileSync(path.join(excluded, 'guard-stats.jsonl'), '');
  const file = path.join(home, 'stats');
  fs.symlinkSync(path.join(excluded, 'guard-stats.jsonl'), file);
  const run = require('node:child_process').spawnSync(process.execPath,
    [path.join(__dirname, 'hook-member-stats.js'), '--json'], {
      encoding: 'utf8', env: { HOME: home, AUTOPILOT_LIVE_DIR: home, AUTOPILOT_GUARD_STATS: file }
    });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Excluded source target/);
});
