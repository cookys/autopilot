'use strict';
// cache-ttl-scan.test.js — synthetic transcripts only; never reads a live config dir.
// Run: timeout 300 env -u TMPDIR node --test scripts/cache-ttl-scan.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, 'cache-ttl-scan.js');
const MARKER = 'CACHE-TTL-CONTENT-MUST-NOT-LEAK-9f3a';

// env -u TMPDIR makes os.tmpdir() fall back to /tmp, which can be read-only in the
// dispatch sandbox. Prefer a worktree .scratch dir, then walk up to a writable ancestor.
function tmpRoot() {
  const scratch = path.join(__dirname, '..', '.scratch');
  try {
    fs.mkdirSync(scratch, { recursive: true });
    const probe = fs.mkdtempSync(path.join(scratch, 'cts-probe-'));
    fs.rmSync(probe, { recursive: true, force: true });
    return scratch;
  } catch { /* fall through */ }
  let dir = __dirname;
  for (;;) {
    try {
      const probe = fs.mkdtempSync(path.join(dir, 'cts-probe-'));
      fs.rmSync(probe, { recursive: true, force: true });
      return dir;
    } catch { /* not writable here */ }
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('no writable root found above ' + __dirname);
    dir = parent;
  }
}

function assistantRow({ ts, sessionId, agentId, sidechain, five, one, content }) {
  const row = {
    type: 'assistant',
    timestamp: ts || '2026-12-20T04:00:00.000Z',
    sessionId: sessionId || 'sess-main',
    message: {
      role: 'assistant',
      model: 'claude-fixture',
      usage: {
        cache_creation: {
          ephemeral_5m_input_tokens: five,
          ephemeral_1h_input_tokens: one,
        },
      },
      content: [{ type: 'text', text: content || MARKER }],
    },
  };
  if (sidechain) row.isSidechain = true;
  if (agentId) row.agentId = agentId;
  return JSON.stringify(row);
}

function writeJsonl(file, lines) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.join('\n') + '\n');
}

function run(script, args) {
  return spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
}

function parseJson(stdout) {
  return JSON.parse(stdout);
}

test('main all-1h + subagent all-5m: only the subagent is a hit', (t) => {
  const root = fs.mkdtempSync(path.join(tmpRoot(), 'cts-mix-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeJsonl(path.join(root, 'sess-main.jsonl'), [
    assistantRow({ sessionId: 'sess-main', five: 0, one: 2000 }),
  ]);
  writeJsonl(path.join(root, 'sess-main', 'subagents', 'agent-5m.jsonl'), [
    assistantRow({ sessionId: 'sess-main', agentId: 'agent-5m', sidechain: true, five: 2000, one: 0 }),
  ]);
  const r = run(SCRIPT, ['--dir', root, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const out = parseJson(r.stdout);
  assert.equal(out.hits.length, 1);
  assert.equal(out.hits[0].kind, 'subagent');
  assert.equal(out.hits[0].group, 'agent-5m');
  assert.equal(out.hits[0].five_m, 2000);
  assert.equal(out.hits[0].one_h, 0);
  assert.ok(out.hits[0].ratio_1h < 0.5);
  assert.equal(out.totals.hits, 1);
  assert.ok(!r.stdout.includes(MARKER));
  assert.ok(!r.stderr.includes(MARKER));
});

test('all groups 1h: no hits', (t) => {
  const root = fs.mkdtempSync(path.join(tmpRoot(), 'cts-1h-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeJsonl(path.join(root, 'sess-main.jsonl'), [
    assistantRow({ sessionId: 'sess-main', five: 0, one: 4000 }),
  ]);
  writeJsonl(path.join(root, 'sess-main', 'subagents', 'agent-1h.jsonl'), [
    assistantRow({ sessionId: 'sess-main', agentId: 'agent-1h', sidechain: true, five: 0, one: 4000 }),
  ]);
  const r = run(SCRIPT, ['--dir', root, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const out = parseJson(r.stdout);
  assert.deepEqual(out.hits, []);
  assert.equal(out.totals.hits, 0);
  assert.ok(!r.stdout.includes(MARKER));
});

test('output never contains fixture message content', (t) => {
  const root = fs.mkdtempSync(path.join(tmpRoot(), 'cts-leak-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeJsonl(path.join(root, 'sess-main.jsonl'), [
    assistantRow({ sessionId: 'sess-main', five: 0, one: 1500, content: MARKER }),
  ]);
  const r = run(SCRIPT, ['--dir', root, '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.includes(MARKER), false);
  assert.equal(r.stderr.includes(MARKER), false);
});

test('--fail-on-hit exits 3 when a hit exists; hits alone stay 0', (t) => {
  const root = fs.mkdtempSync(path.join(tmpRoot(), 'cts-fail-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeJsonl(path.join(root, 'sess-main', 'subagents', 'agent-5m.jsonl'), [
    assistantRow({ sessionId: 'sess-main', agentId: 'agent-5m', five: 2000, one: 0 }),
  ]);
  const ok = run(SCRIPT, ['--dir', root, '--json']);
  assert.equal(ok.status, 0);
  assert.equal(parseJson(ok.stdout).hits.length, 1);
  const fail = run(SCRIPT, ['--dir', root, '--json', '--fail-on-hit']);
  assert.equal(fail.status, 3);
});

test('--since drops rows before the cutoff', (t) => {
  const root = fs.mkdtempSync(path.join(tmpRoot(), 'cts-since-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeJsonl(path.join(root, 'sess-main', 'subagents', 'agent-5m.jsonl'), [
    assistantRow({ ts: '2026-12-01T00:00:00.000Z', agentId: 'agent-5m', five: 5000, one: 0 }),
    assistantRow({ ts: '2026-12-20T00:00:00.000Z', agentId: 'agent-5m', five: 2000, one: 0 }),
  ]);
  const r = run(SCRIPT, ['--dir', root, '--json', '--since', '2026-12-10T00:00:00.000Z']);
  assert.equal(r.status, 0, r.stderr);
  const out = parseJson(r.stdout);
  assert.equal(out.hits.length, 1);
  assert.equal(out.hits[0].five_m, 2000);
});

test('unreadable subdirectory fails exit 2 instead of a silent zero-hit scan', (t) => {
  if (process.getuid && process.getuid() === 0) return t.skip('permissions cannot block root');
  const root = fs.mkdtempSync(path.join(tmpRoot(), 'cts-ioreaddir-'));
  t.after(() => {
    try { fs.chmodSync(path.join(root, 'blocked'), 0o755); } catch { /* already gone */ }
    fs.rmSync(root, { recursive: true, force: true });
  });
  writeJsonl(path.join(root, 'sess-main.jsonl'), [
    assistantRow({ sessionId: 'sess-main', five: 2000, one: 0 }),
  ]);
  const blocked = path.join(root, 'blocked');
  fs.mkdirSync(blocked);
  fs.chmodSync(blocked, 0o000);
  const r = run(SCRIPT, ['--dir', root, '--json']);
  assert.equal(r.status, 2, r.stderr);
  assert.ok(r.stderr.includes('cache-ttl-scan:'));
  assert.equal(r.stdout.includes(MARKER), false);
  assert.equal(r.stderr.includes(MARKER), false);
});

test('unreadable transcript file fails exit 2 instead of a silent skip', (t) => {
  if (process.getuid && process.getuid() === 0) return t.skip('permissions cannot block root');
  const root = fs.mkdtempSync(path.join(tmpRoot(), 'cts-ioread-'));
  t.after(() => {
    try { fs.chmodSync(path.join(root, 'blocked.jsonl'), 0o644); } catch { /* already gone */ }
    fs.rmSync(root, { recursive: true, force: true });
  });
  writeJsonl(path.join(root, 'sess-main.jsonl'), [
    assistantRow({ sessionId: 'sess-main', five: 2000, one: 0 }),
  ]);
  const blocked = path.join(root, 'blocked.jsonl');
  fs.writeFileSync(blocked, '{"type":"assistant"}\n');
  fs.chmodSync(blocked, 0o000);
  const r = run(SCRIPT, ['--dir', root, '--json']);
  assert.equal(r.status, 2, r.stderr);
  assert.ok(r.stderr.includes('cache-ttl-scan:'));
  assert.equal(r.stdout.includes(MARKER), false);
  assert.equal(r.stderr.includes(MARKER), false);
});

test('--fail-on-hit keeps the full report on a pipe: no truncation at exit 3', (t) => {
  const root = fs.mkdtempSync(path.join(tmpRoot(), 'cts-bigpipe-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const rows = [];
  for (let i = 0; i < 10000; i++) {
    rows.push(assistantRow({ sessionId: `sess-${String(i).padStart(5, '0')}`, five: 2000, one: 0 }));
  }
  writeJsonl(path.join(root, 'sess-main.jsonl'), rows);
  const outFile = path.join(root, 'piped-out.json');
  // Consumer delays reading past the producer's exit so any buffered-but-unflushed
  // stdout is lost if the script hard-exits instead of draining. outFile is absolute
  // because the sh child does not inherit this process's cwd.
  const cmd = [
    JSON.stringify(process.execPath), JSON.stringify(SCRIPT),
    '--dir', JSON.stringify(root), '--json', '--fail-on-hit',
    `| { sleep 1; cat > ${JSON.stringify(path.resolve(outFile))}; }`,
  ].join(' ');
  const r = spawnSync('sh', ['-c', cmd], { encoding: 'utf8', timeout: 120000 });
  assert.equal(r.status, 0, r.stderr);
  const got = fs.readFileSync(outFile, 'utf8');
  const out = JSON.parse(got); // throws on truncated JSON
  assert.equal(out.totals.hits, 10000);
  assert.equal(out.hits.length, 10000);
});

test('64-byte read chunks still parse JSON lines that span chunks', (t) => {
  const root = fs.mkdtempSync(path.join(tmpRoot(), 'cts-chunk-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const mainLine = assistantRow({ sessionId: 'sess-main', five: 0, one: 2000 });
  const subLine = assistantRow({
    sessionId: 'sess-main', agentId: 'agent-5m', sidechain: true, five: 2000, one: 0,
  });
  assert.ok(Buffer.byteLength(mainLine) > 64, 'fixture line must exceed the 64-byte chunk');
  assert.ok(Buffer.byteLength(subLine) > 64, 'fixture line must exceed the 64-byte chunk');
  writeJsonl(path.join(root, 'sess-main.jsonl'), [mainLine]);
  writeJsonl(path.join(root, 'sess-main', 'subagents', 'agent-5m.jsonl'), [subLine]);
  const baseline = run(SCRIPT, ['--dir', root, '--json']);
  assert.equal(baseline.status, 0, baseline.stderr);
  const chunked = spawnSync(process.execPath, [SCRIPT, '--dir', root, '--json'], {
    encoding: 'utf8',
    env: { ...process.env, CACHE_TTL_SCAN_READ_CHUNK: '64' },
  });
  assert.equal(chunked.status, 0, chunked.stderr);
  const a = parseJson(baseline.stdout);
  const b = parseJson(chunked.stdout);
  assert.deepEqual(b.totals, a.totals);
  assert.deepEqual(b.hits, a.hits);
  assert.equal(b.hits.length, 1);
  assert.equal(b.hits[0].kind, 'subagent');
  assert.equal(b.hits[0].group, 'agent-5m');
  assert.equal(b.hits[0].five_m, 2000);
  assert.equal(b.hits[0].one_h, 0);
  assert.equal(b.totals.five_m, 2000);
  assert.equal(b.totals.one_h, 2000);
  assert.ok(!chunked.stdout.includes(MARKER));
  assert.ok(!chunked.stderr.includes(MARKER));
});

test('negative control: reversing the 1h-ratio comparison drops the 5m hit', (t) => {
  const root = fs.mkdtempSync(path.join(tmpRoot(), 'cts-neg-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeJsonl(path.join(root, 'sess-main.jsonl'), [
    assistantRow({ sessionId: 'sess-main', five: 0, one: 2000 }),
  ]);
  writeJsonl(path.join(root, 'sess-main', 'subagents', 'agent-5m.jsonl'), [
    assistantRow({ sessionId: 'sess-main', agentId: 'agent-5m', sidechain: true, five: 2000, one: 0 }),
  ]);
  const src = fs.readFileSync(SCRIPT, 'utf8');
  const needle = 'ratio_1h < RATIO_1H_MAX';
  assert.ok(src.includes(needle), 'scanner must contain the hit comparison');
  const broken = src.replace(needle, 'ratio_1h >= RATIO_1H_MAX');
  assert.notEqual(broken, src);
  const brokenPath = path.join(root, 'cache-ttl-scan-reversed.js');
  fs.writeFileSync(brokenPath, broken);
  const r = run(brokenPath, ['--dir', root, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const out = parseJson(r.stdout);
  const subHits = out.hits.filter((h) => h.kind === 'subagent' && h.group === 'agent-5m');
  assert.equal(subHits.length, 0, 'reversed comparison must not flag the 5m subagent');
});
