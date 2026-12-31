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
    { hook: 'lease-progress-emit', decision: 'warn', intercepted: true }]);
  write('stop-aggregator-audit.jsonl', ['context-land-gate','per-turn-gate'].map(gate =>
    ({session:'abcdefgh-one', counter:1, gate, verdict:'block'})));
  const env = { HOME: home, AUTOPILOT_LIVE_DIR: path.join(home, 'live'), PATH: process.env.PATH, TMPDIR: os.tmpdir() };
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
  // Without user namespaces the members are not run and the report says why.
  if (report.probe_unavailable) assert.deepEqual(report.probe, []);
  else assert.ok(report.probe?.some(p => p.event === 'PostCompact' && Number.isInteger(p.context)));
  // No bwrap on PATH: never a direct run outside the sandbox.
  const bare = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, 'hook-member-stats.js'),
    '--days', '2', '--json', '--probe-injection'], { env: { ...env, PATH: path.join(home, 'no-bin') } }));
  assert.deepEqual(bare.probe, []);
  assert.match(bare.probe_unavailable, /^bwrap: ENOENT$/);
  assert.equal(get("branch-protection")?.activation, "opt-in 未開");
  assert.equal(get(hook).activation, "預設開");
  assert.deepEqual([row.calls, row.blocks, row.rewrites, row.medianSeconds, row.p95Seconds], [4, 1, 1, 1.5, 3]);
  assert.equal(row.hints, null); // warn also covers systemMessage
  assert.equal(get('lease-progress-emit').rewrites, 1);
  assert.equal(get('bash-workdir-prefix').hints, 1);
  assert.equal(get('context-land-gate').blocks, 1);
  assert.equal(get('context-land-gate').calls, null);
  // intent-capture is tombstoned (TOMBSTONED_MEMBERS, hooks/post-tool-chain-lib.js, 2026-12-25): it is no
  // longer a live chain member, so the inventory carries no row for it and it is not listed as missing
  // either (its silence is expected, and historical rows for it are skipped by consume()).
  assert.equal(get('intent-capture'), undefined);
  assert.ok(report.zero.includes('ask-decision'));
  assert.ok(!report.missing.includes('intent-capture'));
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

test('markdown zero-block grouping separates red-line defenses and opt-in 未開 from 其餘', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-md-group-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, '.local/state/autopilot');
  fs.mkdirSync(dir, { recursive: true });
  const at = new Date(Date.now() - 60000).toISOString();
  fs.writeFileSync(path.join(dir, 'guard-stats.jsonl'), [
    { at, hook: 'cn-cli-outbound-guard', result: 'allow' },
    { at, hook: 'pii-read-guard', result: 'allow' },
    { at, hook: 'commit-secret-scan', result: 'allow' },
    { at, hook: 'ask-decision', result: 'allow' }
  ].map(r => JSON.stringify(r)).join('\n'));
  const env = { HOME: home, AUTOPILOT_LIVE_DIR: path.join(home, 'live'), PATH: process.env.PATH };
  const md = execFileSync(process.execPath, [path.join(__dirname, 'hook-member-stats.js'), '--days', '2'], { env, encoding: 'utf8' });
  const section = md.split('## 攔下 0 次且有記錄（限已記錄的呼叫）')[1].split('## 無記錄')[0];
  const optInZeroLine = section.split('\n').find(l => l.startsWith('opt-in 未開（目前設定，有 0 攔下記錄）'));
  const defenseLine = section.split('\n').find(l => l.startsWith('低頻防線'));
  const restLine = section.split('\n').find(l => l.startsWith('其餘：'));
  assert.ok(optInZeroLine && optInZeroLine.includes('commit-secret-scan'), `expected commit-secret-scan in opt-in zero line, got: ${optInZeroLine}`);
  assert.ok(defenseLine && defenseLine.includes('cn-cli-outbound-guard') && defenseLine.includes('pii-read-guard'), `expected red-line guards in defense line, got: ${defenseLine}`);
  assert.ok(defenseLine.includes('tmux-server-guard') && defenseLine.includes('sendkeys-guard'), `expected tmux-server-guard and sendkeys-guard rationale in defense line, got: ${defenseLine}`);
  assert.ok(restLine && restLine.includes('ask-decision'), `expected ask-decision in 其餘, got: ${restLine}`);
  assert.ok(!restLine.includes('cn-cli-outbound-guard') && !restLine.includes('commit-secret-scan'), `misclassified member in 其餘: ${restLine}`);
  const { markdown } = require('./hook-member-stats.js');
  const synthetic = markdown({
    start: at, end: at, sources: [], host: { sessions: 0, seats: [] }, hourly: [],
    injection: {}, perTurn: { median: null, p95: null }, missing: [],
    members: [
      { member: 'tmux-server-guard', activation: '預設開', registrations: [], evidence: { runs: { rows: 1 } }, calls: 1, blocks: 0, rewrites: 0, hints: 0 },
      { member: 'sendkeys-guard', activation: '預設開', registrations: [], evidence: { runs: { rows: 1 } }, calls: 1, blocks: 0, rewrites: 0, hints: 0 },
      { member: 'ask-decision', activation: '預設開', registrations: [], evidence: { runs: { rows: 1 } }, calls: 1, blocks: 0, rewrites: 0, hints: 0 }
    ],
    zero: ['ask-decision', 'sendkeys-guard', 'tmux-server-guard']
  }, 2);
  const synSec = synthetic.split('## 攔下 0 次且有記錄（限已記錄的呼叫）')[1].split('## 無記錄')[0];
  const synDef = synSec.split('\n').find(l => l.startsWith('低頻防線'));
  const synRest = synSec.split('\n').find(l => l.startsWith('其餘：'));
  assert.ok(synDef.split('：').at(-1).includes('tmux-server-guard') && synDef.split('：').at(-1).includes('sendkeys-guard'));
  assert.ok(!synRest.includes('tmux-server-guard') && !synRest.includes('sendkeys-guard'));
});

test('includes pass-only stop-aggregator members in report.zero', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-stop-zero-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, '.local/state/autopilot');
  fs.mkdirSync(dir, { recursive: true });
  const at = new Date(Date.now() - 60000).toISOString();
  fs.writeFileSync(path.join(dir, 'stop-aggregator-audit.jsonl'), JSON.stringify({
    at, session: 'stop-only-sess', counter: 1, gate: 'askpm-remind', verdict: 'pass'
  }) + '\n');
  const env = { HOME: home, AUTOPILOT_LIVE_DIR: path.join(home, 'live'), PATH: process.env.PATH };
  const report = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, 'hook-member-stats.js'),
    '--days', '2', '--json'], { env }));
  const row = report.members.find(r => r.member === 'askpm-remind');
  assert.equal(row.calls, null);
  assert.equal(row.blocks, 0);
  assert.equal(row.rewrites, null);
  assert.ok(report.zero.includes('askpm-remind'), `expected askpm-remind in zero, got: ${JSON.stringify(report.zero)}`);
  assert.ok(!report.missing.includes('askpm-remind'));
});

test('prefers pairing source with fewest missing fields when block counts match', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-retry-src-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, '.local/state/autopilot');
  fs.mkdirSync(dir, { recursive: true });
  const base = Date.now() - 200000;
  const iso = offset => new Date(base + offset).toISOString();
  fs.writeFileSync(path.join(dir, 'guard-stats.jsonl'), [
    { at: iso(0), hook: 'exec-boundary', result: 'block' },
    { at: iso(70000), hook: 'exec-boundary', result: 'block' },
    { at: iso(0), hook: 'per-turn-gate', result: 'block' }
  ].map(r => JSON.stringify(r)).join('\n'));
  fs.writeFileSync(path.join(dir, 'hook-log.jsonl'), [
    { at: iso(0), hook: 'exec-boundary', session: 'dual-s1', tool: 'Bash', input_digest: 'd1', decision: 'block' },
    { at: iso(30000), hook: 'exec-boundary', session: 'dual-s1', tool: 'Bash', input_digest: 'd1', decision: 'allow' },
    { at: iso(70000), hook: 'exec-boundary', session: 'dual-s1', tool: 'Bash', input_digest: 'd1', decision: 'block' },
    { at: iso(130001), hook: 'exec-boundary', session: 'dual-s1', tool: 'Bash', input_digest: 'd1', decision: 'allow' }
  ].map(r => JSON.stringify(r)).join('\n'));
  fs.writeFileSync(path.join(dir, 'stop-aggregator-audit.jsonl'), JSON.stringify({
    at: iso(0), session: 'dual-s1', counter: 1, gate: 'per-turn-gate', verdict: 'block'
  }) + '\n');
  const env = { HOME: home, AUTOPILOT_LIVE_DIR: path.join(home, 'live'), PATH: process.env.PATH };
  const report = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, 'hook-member-stats.js'),
    '--days', '2', '--json'], { env }));
  const get = name => report.members.find(r => r.member === name);
  assert.deepEqual(get('exec-boundary').retry, { matched: 1, total: 2, ratio: 0.5 });
  assert.deepEqual(get('per-turn-gate').retry, { status: '無法估計：記錄缺配對欄位', missing: ['tool', 'digest'] });
});

test('perTurn counts injection bytes keyed by normalized session_id', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-perturn-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, '.local/state/autopilot');
  fs.mkdirSync(dir, { recursive: true });
  const at = new Date(Date.now() - 60000).toISOString();
  fs.writeFileSync(path.join(dir, 'hook-log.jsonl'), [
    { at, hook: 'lane-misroute-guard', decision: 'allow', event: 'UserPromptSubmit', session_id: 'sid-only', turn_id: 1, additionalContextBytes: 15 },
    { at, hook: 'session-mode-refresh', decision: 'allow', event: 'UserPromptSubmit', session_id: 'sid-only', turn_id: 1, systemMessageBytes: 5 }
  ].map(r => JSON.stringify(r)).join('\n'));
  const env = { HOME: home, AUTOPILOT_LIVE_DIR: path.join(home, 'live'), PATH: process.env.PATH };
  const report = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, 'hook-member-stats.js'),
    '--days', '2', '--json'], { env }));
  assert.deepEqual(report.perTurn, { median: 20, p95: 20 });
});

test('skips vanished or dangling fleet-identity-cache entry when safeTarget returns null', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-cache-null-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const live = path.join(home, 'live');
  const cache = path.join(live, 'fleet-identity-cache');
  fs.mkdirSync(cache, { recursive: true });
  fs.symlinkSync(path.join(home, 'nonexistent.json'), path.join(cache, '0123456789abcdef0123456789abcdef.json'));
  const env = { HOME: home, AUTOPILOT_LIVE_DIR: live, PATH: process.env.PATH };
  const report = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, 'hook-member-stats.js'),
    '--days', '2', '--json'], { env }));
  assert.equal(report.host.sessions, 0);
});

test('pairs new {session, tool, digest: {sha16, len}} rows within 60s across guard-stats and hook-log', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-digest-obj-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, '.local/state/autopilot');
  fs.mkdirSync(dir, { recursive: true });
  const base = Date.now() - 300000;
  const iso = offset => new Date(base + offset).toISOString();

  fs.writeFileSync(path.join(dir, 'guard-stats.jsonl'), [
    // 1) Matched: same session, tool, sha16, len within 30s
    { at: iso(0), hook: 'exec-boundary', result: 'block', session: 's1', tool: 'Bash', digest: { sha16: 'aaaaaaaaaaaaaaaa', len: 42 } },
    { at: iso(30000), hook: 'exec-boundary', result: 'allow', session: 's1', tool: 'Bash', digest: { sha16: 'aaaaaaaaaaaaaaaa', len: 42 } },
    // 2) Unmatched: different len
    { at: iso(70000), hook: 'exec-boundary', result: 'block', session: 's1', tool: 'Bash', digest: { sha16: 'bbbbbbbbbbbbbbbb', len: 10 } },
    { at: iso(90000), hook: 'exec-boundary', result: 'allow', session: 's1', tool: 'Bash', digest: { sha16: 'bbbbbbbbbbbbbbbb', len: 11 } },
    // 3) Unmatched: > 60s (60001ms)
    { at: iso(110000), hook: 'exec-boundary', result: 'block', session: 's1', tool: 'Bash', digest: { sha16: 'cccccccccccccccc', len: 20 } },
    { at: iso(170001), hook: 'exec-boundary', result: 'allow', session: 's1', tool: 'Bash', digest: { sha16: 'cccccccccccccccc', len: 20 } },
    // 4) Unmatched: different tool
    { at: iso(180000), hook: 'exec-boundary', result: 'block', session: 's1', tool: 'Bash', digest: { sha16: 'dddddddddddddddd', len: 20 } },
    { at: iso(195000), hook: 'exec-boundary', result: 'allow', session: 's1', tool: 'Read', digest: { sha16: 'dddddddddddddddd', len: 20 } },
    // 5) Unmatched: different session
    { at: iso(210000), hook: 'exec-boundary', result: 'block', session: 's1', tool: 'Bash', digest: { sha16: 'eeeeeeeeeeeeeeee', len: 20 } },
    { at: iso(225000), hook: 'exec-boundary', result: 'allow', session: 's2', tool: 'Bash', digest: { sha16: 'eeeeeeeeeeeeeeee', len: 20 } },
  ].map(r => JSON.stringify(r)).join('\n') + '\n');

  fs.writeFileSync(path.join(dir, 'hook-log.jsonl'), [
    // Exact 60s boundary match on hook-log.jsonl
    { at: iso(0), hook: 'commit-secret-scan', decision: 'block', intercepted: true, session: 's9', tool: 'Bash', digest: { sha16: '0123456789abcdef', len: 64 } },
    { at: iso(60000), hook: 'commit-secret-scan', decision: 'allow', intercepted: false, session: 's9', tool: 'Bash', digest: { sha16: '0123456789abcdef', len: 64 } },
  ].map(r => JSON.stringify(r)).join('\n') + '\n');

  const env = { HOME: home, AUTOPILOT_LIVE_DIR: path.join(home, 'live'), PATH: process.env.PATH };
  const report = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, 'hook-member-stats.js'),
    '--days', '2', '--json'], { env }));
  const get = name => report.members.find(r => r.member === name);
  assert.deepEqual(get('exec-boundary').retry, { matched: 1, total: 5, ratio: 0.2 });
  assert.deepEqual(get('commit-secret-scan').retry, { matched: 1, total: 1, ratio: 1 });

  const md = execFileSync(process.execPath, [path.join(__dirname, 'hook-member-stats.js'), '--days', '2'], { env, encoding: 'utf8' });
  assert.match(md, /exec-boundary：1\/5（20\.0%）/);
  assert.match(md, /commit-secret-scan：1\/1（100\.0%）/);
});

test('e2e: real guard-stats emitted by hook-log armStats pairs cleanly in hook-member-stats', t => {
  const { spawnSync } = require('node:child_process');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-e2e-pair-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, AUTOPILOT_LIVE_DIR: path.join(home, 'live'), PATH: process.env.PATH };
  const hook = path.join(__dirname, '..', 'hooks', 'branch-protection.js');
  const repo = path.join(home, 'repo');
  fs.mkdirSync(repo);
  const git = (args) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.email', 't@t']);
  git(['config', 'user.name', 't']);
  fs.writeFileSync(path.join(repo, 'f'), 'a\n');
  git(['add', 'f']);
  git(['commit', '-qm', 'init']);
  // The canary rides in the command text: guard-stats must never carry it (digest is sha16+len only).
  const payload = JSON.stringify({ session_id: 'e2e-pair-session', tool_name: 'Bash',
    tool_input: { command: 'git commit -m E2E_CANARY_NO_LEAK' } });
  const run = () => spawnSync(process.execPath, [hook],
    { input: payload, cwd: repo, env: { ...env, AUTOPILOT_HOOK_BRANCH_PROTECTION: '1' }, encoding: 'utf8', timeout: 30000 });
  // First call: commit on protected main -> blocked. Second: same commit on a feature branch -> allowed.
  const blocked = run();
  assert.equal(blocked.status, 2, blocked.stderr);
  git(['checkout', '-q', '-b', 'feature/x']);
  const allowed = run();
  assert.equal(allowed.status, 0, allowed.stderr);

  const statsRaw = fs.readFileSync(path.join(home, '.local/state/autopilot/guard-stats.jsonl'), 'utf8');
  assert.ok(!statsRaw.includes('E2E_CANARY_NO_LEAK'));

  const report = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, 'hook-member-stats.js'),
    '--days', '2', '--json'], { env, timeout: 30000 }));
  const row = report.members.find(r => r.member === 'branch-protection');
  assert.deepEqual(row.retry, { matched: 1, total: 1, ratio: 1 });
});
