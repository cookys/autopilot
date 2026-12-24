'use strict';
require('../tests/isolate-self.js');
// hooks/lib/tri-state.js: freshness boundary, total gate, evidence line, hint dedupe. Temp live dir only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const SB = fs.mkdtempSync(path.join(os.tmpdir(), 'tri-state-'));
process.on('exit', () => fs.rmSync(SB, { recursive: true, force: true }));
process.env.AUTOPILOT_LIVE_DIR = path.join(SB, 'live');
fs.mkdirSync(process.env.AUTOPILOT_LIVE_DIR, { mode: 0o700 });
const tri = require('./tri-state.js');
const NOW = 1796688000000;
function hintRows(session) {
  const dir = path.join(process.env.AUTOPILOT_LIVE_DIR, 'advisory-queue');
  try {
    return fs.readdirSync(dir).filter((name) => name.startsWith(`${session}.`) && /\.\d+\.[0-9a-f]{12}\.jsonl$/.test(name))
      .flatMap((name) => fs.readFileSync(path.join(dir, name), 'utf8').trim().split('\n').map(JSON.parse))
      .sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
  } catch { return []; }
}

test('fresh: 60 s is the limit; a read from the future is not evidence', () => {
  assert.equal(tri.fresh(NOW - 60000, NOW), true);
  assert.equal(tri.fresh(NOW - 60001, NOW), false);
  assert.equal(tri.fresh(NOW + 5000, NOW), false);
  assert.equal(tri.fresh(undefined, NOW), false);
  assert.equal(tri.fresh(NaN, NOW), false);
});

test('judgeBlock: unknown wins; evidence must be fresh when given or required', () => {
  assert.equal(tri.judgeBlock({ unknown: true, evidence_at_ms: NOW }, NOW).verdict, 'unknown');
  assert.equal(tri.judgeBlock({ evidence_at_ms: NOW - 1000 }, NOW).verdict, 'block');
  assert.equal(tri.judgeBlock({ evidence_at_ms: NOW - 90000 }, NOW).verdict, 'unknown');
  assert.equal(tri.judgeBlock({}, NOW).verdict, 'block');
  assert.equal(tri.judgeBlock({ requireEvidence: true }, NOW).verdict, 'unknown');
  assert.equal(tri.judgeBlock({ requireEvidence: true, evidence_at_ms: NOW - 1000 }, NOW).verdict, 'block');
});

test('evidenceLine names the source, the wall time and the age', () => {
  assert.match(tri.evidenceLine('tasks.json', NOW - 42000, NOW), /^依據：tasks\.json 產生於 \d\d:\d\d:\d\d（42 秒前）$/);
});

test('hint: queued once per 10 minutes per session and content; another session or content is queued', () => {
  const q = hintRows;
  assert.equal(tri.hint(process.env, { session: 's1', gate: 'g', text: 'A', nowMs: NOW }), 'queued');
  assert.equal(tri.hint(process.env, { session: 's1', gate: 'g', text: 'A', nowMs: NOW + 9 * 60000 }), 'deduped');
  assert.equal(tri.hint(process.env, { session: 's1', gate: 'g', text: 'B', nowMs: NOW + 1 }), 'queued');
  assert.equal(tri.hint(process.env, { session: 's2', gate: 'g', text: 'A', nowMs: NOW }), 'queued');
  assert.equal(tri.hint(process.env, { session: 's1', gate: 'g', text: 'A', nowMs: NOW + 10 * 60000 }), 'queued');
  assert.equal(tri.hint(process.env, { session: '', gate: 'g', text: 'A' }), 'skipped');
  assert.deepEqual(q('s1').map((r) => r.text), ['A', 'B', 'A']);
  assert.equal(q('s1')[0].source, 'g');
  assert.ok(Number.isFinite(Date.parse(q('s1')[0].ts)), 'advisory-relay drops rows without a parseable ts');
  assert.equal(q('s2').length, 1);
});

test('hint: backlog cap removes only oldest finished files for this session', () => {
  const session = 'cap-session';
  const dir = path.join(process.env.AUTOPILOT_LIVE_DIR, 'advisory-queue');
  fs.mkdirSync(dir, { recursive: true });
  const protectedNames = [`${session}.7.abcdefabcdef.tmp`, `${session}.7.abcdefabcdef.jsonl.drain.1`, `${session}.jsonl`];
  for (const other of [`${session}.123`, 'unrelated']) {
    for (let i = 0; i < 210; i++) protectedNames.push(`${other}.${i + 1}.${i.toString(16).padStart(12, '0')}.jsonl`);
  }
  for (const name of protectedNames) fs.writeFileSync(path.join(dir, name), 'protected');
  const originalRead = fs.readdirSync;
  const originalStderr = process.stderr.write;
  const messages = [];
  const written = [];
  process.stderr.write = (chunk) => { messages.push(String(chunk)); return true; };
  try {
    for (let i = 0; i < 205; i++) {
      // Simulate an accumulated backlog without letting previous writers trim it.
      if (i < 204) fs.readdirSync = function(p, ...args) { return p === dir ? [] : originalRead.call(this, p, ...args); };
      else fs.readdirSync = originalRead;
      assert.equal(tri.hint(process.env, { session, gate: 'g', text: `cap-${i}` }), 'queued');
      const names = originalRead(dir).filter((name) => /^cap-session\.\d+\.[0-9a-f]{12}\.jsonl$/.test(name));
      const name = names.find((n) => !written.includes(n));
      assert.ok(name, `new row ${i}`);
      written.push(name);
      if (i < 204) { const old = new Date(1000000000000 + i * 1000); fs.utimesSync(path.join(dir, name), old, old); }
    }
  } finally { fs.readdirSync = originalRead; process.stderr.write = originalStderr; }
  const remaining = originalRead(dir);
  assert.equal(remaining.filter((name) => /^cap-session\.\d+\.[0-9a-f]{12}\.jsonl$/.test(name)).length, 200);
  for (const name of written.slice(0, 5)) assert.ok(!remaining.includes(name), `oldest removed: ${name}`);
  for (const name of written.slice(5)) assert.ok(remaining.includes(name), `newer retained: ${name}`);
  for (const name of protectedNames) assert.equal(fs.readFileSync(path.join(dir, name), 'utf8'), 'protected');
  assert.deepEqual(messages, [`tri-state: debug dropped 5 advisory-queue files over backlog cap ${session}\n`]);
});

test('hint: below cap retains rows, and cleanup failures do not lose new hints', () => {
  const session = 'cap-under';
  const dir = path.join(process.env.AUTOPILOT_LIVE_DIR, 'advisory-queue');
  const messages = [];
  const stderr = process.stderr.write;
  process.stderr.write = (chunk) => { messages.push(String(chunk)); return true; };
  try {
    assert.equal(tri.hint(process.env, { session, gate: 'g', text: 'first' }), 'queued');
    assert.equal(tri.hint(process.env, { session, gate: 'g', text: 'second' }), 'queued');
    assert.deepEqual(hintRows(session).map((r) => r.text).sort(), ['first', 'second']);
    const read = fs.readdirSync;
    fs.readdirSync = function(p, ...args) { if (p === dir) throw new Error('cleanup failed'); return read.call(this, p, ...args); };
    try { assert.equal(tri.hint(process.env, { session, gate: 'g', text: 'third' }), 'queued'); }
    finally { fs.readdirSync = read; }
    assert.deepEqual(hintRows(session).map((r) => r.text).sort(), ['first', 'second', 'third']);
    assert.deepEqual(messages, []);
  } finally { process.stderr.write = stderr; }
});

test('hint: retry the same row after publication fails', () => {
  const args = { session: 'retry-publish', gate: 'retry-gate', text: 'retry text', nowMs: Date.now() };
  const write = fs.writeFileSync;
  fs.writeFileSync = function(file, ...rest) {
    if (String(file).endsWith('.tmp') && String(file).includes('advisory-queue')) throw Object.assign(new Error('unwritable queue'), { code: 'EACCES' });
    return write.call(this, file, ...rest);
  };
  try { assert.equal(tri.hint(process.env, args), 'skipped'); } finally { fs.writeFileSync = write; }
  assert.deepEqual(fs.readdirSync(path.join(process.env.AUTOPILOT_LIVE_DIR, 'gate-hints')).filter((n) => n.startsWith(`${args.session}.seen.`)), []);
  assert.equal(tri.hint(process.env, args), 'queued');
  const relay = spawnSync(process.execPath, [path.join(process.cwd(), 'hooks/advisory-relay.js')], {
    input: JSON.stringify({ session_id: args.session }), encoding: 'utf8', env: { ...process.env, HOME: SB },
  });
  assert.equal(relay.status, 0, relay.stderr);
  assert.match(JSON.parse(relay.stdout).hookSpecificOutput.additionalContext, /retry text/);
});

test('hint: failed rename removes its temp and preserves the expired marker', () => {
  const args = { session: 'retry-rename', gate: 'rename-gate', text: 'rename text', nowMs: Date.now() };
  assert.equal(tri.hint(process.env, args), 'queued');
  assert.equal(tri.hint(process.env, args), 'deduped');
  const rename = fs.renameSync;
  fs.renameSync = function(from, ...rest) {
    if (String(from).endsWith('.tmp') && String(from).includes('advisory-queue')) throw Object.assign(new Error('rename failed'), { code: 'EEXIST' });
    return rename.call(this, from, ...rest);
  };
  const markerDir = path.join(process.env.AUTOPILOT_LIVE_DIR, 'gate-hints');
  const marker = path.join(markerDir, fs.readdirSync(markerDir).find((n) => n.startsWith(`${args.session}.seen.`)));
  const previousMtime = fs.statSync(marker).mtimeMs;
  const expired = { ...args, nowMs: args.nowMs + tri.HINT_DEDUPE_MS };
  try { assert.equal(tri.hint(process.env, expired), 'skipped'); } finally { fs.renameSync = rename; }
  const dir = path.join(process.env.AUTOPILOT_LIVE_DIR, 'advisory-queue');
  assert.equal(fs.statSync(marker).mtimeMs, previousMtime);
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.startsWith(`${args.session}.`) && name.endsWith('.tmp')), []);
  assert.equal(tri.hint(process.env, expired), 'queued');
  assert.equal(hintRows(args.session).length, 2);
});

test('hint: two processes for one session both keep a row', async () => {
  const driver = path.join(SB, 'hint-race.js');
  fs.writeFileSync(driver, `'use strict';
const tri = require(${JSON.stringify(path.join(__dirname, 'tri-state.js'))});
const start = Number(process.env.RACE_AT);
while (Date.now() < start) {}
process.stdout.write(tri.hint(process.env, {
  session: process.env.RACE_SESSION,
  gate: process.env.RACE_GATE,
  text: process.env.RACE_TEXT,
  nowMs: Number(process.env.RACE_NOW),
}));
`);
  const textsOf = (session) => hintRows(session).map((row) => row.text);
  const N = 40;
  for (let i = 0; i < N; i++) {
    const session = `conc${i}`;
    const startAt = Date.now() + 30;
    const outs = await new Promise((resolve, reject) => {
      let pending = 2;
      const got = [];
      const timer = setTimeout(() => reject(new Error(`race children hung at ${i}`)), 8000);
      for (const [gate, text] of [['gateA', `A${i}`], ['gateB', `B${i}`]]) {
        const c = spawn(process.execPath, [driver], {
          env: {
            ...process.env,
            HOME: SB,
            RACE_AT: String(startAt),
            RACE_SESSION: session,
            RACE_NOW: String(NOW),
            RACE_GATE: gate,
            RACE_TEXT: text,
          },
          timeout: 5000,
        });
        let buf = '';
        c.stdout.on('data', (d) => { buf += d; });
        c.on('close', () => {
          got.push(buf.trim());
          if (--pending === 0) { clearTimeout(timer); resolve(got); }
        });
      }
    });
    assert.deepEqual(outs.sort(), ['queued', 'queued'], `iteration ${i} statuses ${outs.join(',')}`);
    assert.deepEqual(textsOf(session).sort(), [`A${i}`, `B${i}`], `lost update on iteration ${i}`);
  }
});

test('hint: 45 concurrent processes for one session keep every row', async () => {
  const driver = path.join(SB, 'hint-burst.js');
  fs.writeFileSync(driver, `'use strict';
const fs = require('node:fs');
const tri = require(${JSON.stringify(path.join(__dirname, 'tri-state.js'))});
fs.writeFileSync(process.env.RACE_READY, '1');
const deadline = Date.now() + 2000;
const nap = () => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2); } catch { /* ignore */ } };
while (!fs.existsSync(process.env.RACE_GO) && Date.now() < deadline) nap();
process.stdout.write(tri.hint(process.env, {
  session: process.env.RACE_SESSION,
  gate: process.env.RACE_GATE,
  text: process.env.RACE_TEXT,
  nowMs: Number(process.env.RACE_NOW),
}));
`);
  const rowsOf = (session) => {
    const dir = path.join(process.env.AUTOPILOT_LIVE_DIR, 'advisory-queue');
    assert.equal(fs.readdirSync(dir).filter((name) => new RegExp(`^${session}\\.\\d+\\.[0-9a-f]{12}\\.jsonl$`).test(name)).length, 45);
    const relay = spawnSync(process.execPath, [path.join(process.cwd(), 'hooks/advisory-relay.js')], {
      input: JSON.stringify({ session_id: session }), encoding: 'utf8', env: { ...process.env, HOME: SB },
    });
    assert.equal(relay.status, 0, relay.stderr);
    const context = JSON.parse(relay.stdout).hookSpecificOutput.additionalContext;
    return context.split('\n').filter((text) => /^t\d+$/.test(text)).map((text) => ({ source: `g${text.slice(1)}` }));
  };
  const N = 45;
  const rounds = 2;
  const started = Date.now();
  for (let round = 0; round < rounds; round++) {
    const session = `burst${round}`;
    const readyDir = path.join(SB, `ready-${round}`);
    const goFile = path.join(SB, `go-${round}`);
    const roundStart = Date.now();
    fs.mkdirSync(readyDir);
    const outs = await new Promise((resolve, reject) => {
      let pending = N;
      const got = [];
      const timer = setTimeout(() => reject(new Error(`burst ${round} hung`)), 8000);
      for (let i = 0; i < N; i++) {
        const c = spawn(process.execPath, [driver], {
          env: {
            ...process.env,
            HOME: SB,
            RACE_READY: path.join(readyDir, String(i)),
            RACE_GO: goFile,
            RACE_SESSION: session,
            RACE_NOW: String(Date.now()),
            RACE_GATE: `g${i}`,
            RACE_TEXT: `t${i}`,
          },
          timeout: 5000,
        });
        let buf = '';
        c.stdout.on('data', (d) => { buf += d; });
        c.on('close', () => {
          got.push(buf.trim());
          if (--pending === 0) { clearTimeout(timer); resolve(got); }
        });
      }
      const waitReady = () => {
        let n = 0;
        try { n = fs.readdirSync(readyDir).length; } catch { n = 0; }
        if (n >= N) { fs.writeFileSync(goFile, '1'); return; }
        if (Date.now() - roundStart > 2000) { fs.writeFileSync(goFile, '1'); return; }
        setTimeout(waitReady, 5);
      };
      waitReady();
    });
    assert.equal(outs.filter((s) => s === 'queued').length, N, `round ${round} statuses ${outs.join(',')}`);
    const rows = rowsOf(session);
    assert.equal(rows.length, N, `round ${round} kept ${rows.length} of ${N}`);
    assert.deepEqual(rows.map((r) => r.source).sort(), Array.from({ length: N }, (_, i) => `g${i}`).sort());
  }
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 3000, `45-way hint race took ${elapsed}ms`);
});

test('auditUnknownAllow writes one unknown_allow row', () => {
  const audit = path.join(SB, 'audit.jsonl');
  assert.equal(tri.auditUnknownAllow({ AUTOPILOT_STOP_AUDIT: audit }, 'some-gate', 'timeout', { age_ms: 75000 }), true);
  const row = JSON.parse(fs.readFileSync(audit, 'utf8').trim());
  assert.equal(row.verdict, 'unknown_allow');
  assert.equal(row.gate, 'some-gate');
  assert.equal(row.age_ms, 75000);
  assert.match(row.reason, /^unknown_allow: timeout$/);
});

test('shared Stop reminder cold-read budget: defaults to STOP_REMINDER_BUDGET_MS and honours an existing deadline', () => {
  assert.equal(tri.stopReminderDeadline({}, NOW), NOW + tri.STOP_REMINDER_BUDGET_MS);
  assert.equal(tri.stopReminderLeftMs({}, NOW), tri.STOP_REMINDER_BUDGET_MS);
  assert.equal(tri.stopReminderDeadline({ [tri.STOP_REMINDER_DEADLINE_ENV]: String(NOW + 75) }, NOW), NOW + 75);
  assert.equal(tri.stopReminderLeftMs({ [tri.STOP_REMINDER_DEADLINE_ENV]: String(NOW + 75) }, NOW), 75);
  assert.equal(tri.stopReminderLeftMs({ [tri.STOP_REMINDER_DEADLINE_ENV]: String(NOW - 50) }, NOW), 0);
});

test('hint: exclusive marker deduplicates and expires per gate', () => {
  const session = 'marker-expiry';
  const hint = (gate) => tri.hint(process.env, { session, gate, text: 'same text' });
  assert.equal(hint('first'), 'queued');
  assert.equal(hint('first'), 'deduped');
  const dir = path.join(process.env.AUTOPILOT_LIVE_DIR, 'gate-hints');
  const markers = fs.readdirSync(dir).filter((name) => /^marker-expiry\.seen\.[0-9a-f]{24}$/.test(name));
  assert.equal(markers.length, 1);
  const old = new Date(Date.now() - 11 * 60000);
  fs.utimesSync(path.join(dir, markers[0]), old, old);
  assert.equal(hint('first'), 'queued');
  assert.equal(hint('second'), 'queued');
});


test('hint: concurrent identical writers retain one or two rows through drain', async () => {
  const session = 'identical-race';
  const driver = path.join(SB, 'identical-race.js');
  fs.writeFileSync(driver, `const fs = require('fs');
const rename = fs.renameSync;
fs.renameSync = (...args) => {
  if (/\\.\\d+\\.[0-9a-f]{12}\\.tmp$/.test(args[0])) {
    fs.writeFileSync(process.env.READY, 'ready');
    while (!fs.existsSync(process.env.GO)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
  }
  return rename(...args);
};
process.stdout.write(require(${JSON.stringify(path.join(__dirname, 'tri-state.js'))}).hint(process.env, {session: '${session}', gate: 'same', text: 'race text'}));
`);
  const go = path.join(SB, 'race-go');
  const children = [0, 1].map((i) => {
    const ready = path.join(SB, `race-ready-${i}`);
    const child = spawn(process.execPath, [driver], { env: { ...process.env, HOME: SB, READY: ready, GO: go } });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    return { child, ready, done: new Promise((resolve) => child.on('close', (code) => resolve({ code, out }))) };
  });
  try {
    for (let i = 0; i < 500 && !children.every((c) => fs.existsSync(c.ready) || c.child.exitCode !== null); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    fs.writeFileSync(go, 'go');
    const results = await Promise.all(children.map((c) => c.done));
    assert.ok(results.every((r) => r.code === 0 && ['queued', 'deduped'].includes(r.out)), JSON.stringify(results));
    const relay = spawnSync(process.execPath, [path.join(process.cwd(), 'hooks/advisory-relay.js')], {
      input: JSON.stringify({ session_id: session }), encoding: 'utf8', env: { ...process.env, HOME: SB },
    });
    assert.equal(relay.status, 0, relay.stderr);
    const rows = JSON.parse(relay.stdout).hookSpecificOutput.additionalContext.split('\n').filter((x) => x === 'race text');
    assert.ok(rows.length >= 1 && rows.length <= 2, `drained ${rows.length} rows`);
  } finally { for (const { child } of children) if (child.exitCode === null) child.kill('SIGKILL'); }
});

test('hint: killed writer leaves a young temp ignored, old temp cleaned', async () => {
  const session = 'killed-writer';
  const driver = path.join(SB, 'killed-writer.js');
  fs.writeFileSync(driver, `const fs = require('fs');
const rename = fs.renameSync;
fs.renameSync = (...args) => {
  if (/\\.\\d+\\.[0-9a-f]{12}\\.tmp$/.test(args[0])) {
    fs.writeFileSync(process.env.READY, args[0]);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000);
  }
  return rename(...args);
};
require(${JSON.stringify(path.join(__dirname, 'tri-state.js'))}).hint(process.env, {session: '${session}', gate: 'dead', text: 'partial'});
`);
  const ready = path.join(SB, 'killed-ready');
  const child = spawn(process.execPath, [driver], { env: { ...process.env, HOME: SB, READY: ready } });
  const exited = new Promise((resolve) => child.on('close', resolve));
  for (let i = 0; i < 100 && !fs.existsSync(ready) && child.exitCode === null; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  const present = fs.existsSync(ready);
  child.kill('SIGKILL');
  await exited;
  assert.ok(present, 'writer reached temp-before-rename seam');
  const temp = fs.readFileSync(ready, 'utf8');
  const markers = fs.readdirSync(path.join(process.env.AUTOPILOT_LIVE_DIR, 'gate-hints')).filter((n) => n.startsWith(`${session}.seen.`));
  assert.deepEqual(markers, []);
  assert.deepEqual(hintRows(session), []);
  assert.equal(tri.hint(process.env, { session, gate: 'dead', text: 'partial' }), 'queued');
  assert.equal(tri.hint(process.env, { session, gate: 'live', text: 'complete' }), 'queued');
  const drain = () => spawnSync(process.execPath, [path.join(process.cwd(), 'hooks/advisory-relay.js')], {
    input: JSON.stringify({ session_id: session }), encoding: 'utf8', env: { ...process.env, HOME: SB },
  });
  const first = drain();
  assert.equal(first.status, 0);
  assert.match(JSON.parse(first.stdout).hookSpecificOutput.additionalContext, /complete/);
  assert.ok(fs.existsSync(temp), 'young temp survives');
  const old = new Date(Date.now() - 2 * 3600000);
  fs.utimesSync(temp, old, old);
  assert.equal(drain().status, 0);
  assert.ok(!fs.existsSync(temp), 'old temp removed');
});

test('relay: isolates sessions, preserves post-listing arrivals and caps newest 50', () => {
  const dir = path.join(process.env.AUTOPILOT_LIVE_DIR, 'advisory-queue');
  fs.mkdirSync(dir, { recursive: true });
  const session = 'reader-session';
  const row = (i) => JSON.stringify({ ts: new Date(Date.now() - (60 - i) * 1000).toISOString(), text: `row-${i}` }) + '\n';
  for (let i = 0; i < 52; i++) fs.writeFileSync(path.join(dir, `${session}.${i + 1}.${i.toString(16).padStart(12, '0')}.jsonl`), row(i));
  const foreign = path.join(dir, `${session}-other.1.abcdefabcdef.jsonl`);
  fs.writeFileSync(foreign, row(55));
  const late = path.join(dir, `${session}.999.abcdefabcdef.jsonl`);
  const shim = path.join(SB, 'relay-list-shim.js');
  fs.writeFileSync(shim, `const fs = require('fs'); const original = fs.readdirSync;
fs.readdirSync = function(p, ...args) { const entries = original.call(this, p, ...args); if (p === ${JSON.stringify(dir)}) fs.writeFileSync(${JSON.stringify(late)}, ${JSON.stringify(row(59))}); return entries; };`);
  const run = (env) => spawnSync(process.execPath, [path.join(process.cwd(), 'hooks/advisory-relay.js')], {
    input: JSON.stringify({ session_id: session }), encoding: 'utf8', env: { ...process.env, HOME: SB, ...env },
  });
  const first = run({ NODE_OPTIONS: `--require=${shim}` });
  assert.equal(first.status, 0, first.stderr);
  assert.ok(first.stdout, 'relay returned this session’s rows');
  const texts = JSON.parse(first.stdout).hookSpecificOutput.additionalContext.split('\n').filter((x) => /^row-\d+$/.test(x));
  assert.deepEqual(texts, Array.from({ length: 50 }, (_, i) => `row-${i + 2}`));
  assert.ok(fs.existsSync(foreign));
  assert.ok(fs.existsSync(late));
  const second = run({ NODE_OPTIONS: '' });
  assert.match(JSON.parse(second.stdout).hookSpecificOutput.additionalContext, /row-59/);
  assert.ok(fs.existsSync(foreign));
});

test('hint: unavailable marker directory does not lose a writable hint', () => {
  const live = path.join(SB, 'unavailable-marker');
  fs.mkdirSync(live);
  fs.writeFileSync(path.join(live, 'gate-hints'), 'not a directory');
  const previous = process.env.AUTOPILOT_LIVE_DIR;
  process.env.AUTOPILOT_LIVE_DIR = live;
  try {
    assert.equal(tri.hint(process.env, { session: 'marker-unavailable', gate: 'g', text: 'kept' }), 'queued');
    assert.equal(hintRows('marker-unavailable')[0].text, 'kept');
  } finally { process.env.AUTOPILOT_LIVE_DIR = previous; }
});
