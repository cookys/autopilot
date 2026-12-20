'use strict';
// fleet-views-resume 1A-2: PreCompact snapshot + compact SessionStart refill.
// Fake fleet CLI, sandbox HOME/TMPDIR, never a live fleet or live ~/.autopilot.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO = path.resolve(__dirname, '..', '..');
const PRE = path.join(REPO, 'hooks', 'state-checkpoint.js');
const SS = path.join(REPO, 'hooks', 'session-start.js');
const SESSION = 'fvr1b-sess';
const SEAT = 'member--claude';
const ADDR = `ns/crt/${SEAT}`;
const ID = (i) => `01FAKEMSG0000000000000${String(i).padStart(4, '0')}`;
const TAIL_MARK = 'TAIL_FYI_ONCE_MARK_9C2';

function tmpRoot() {
  return fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'fvr1b-'));
}

function msg(seq, o = {}) {
  return {
    message_id: ID(seq),
    seq,
    from: 'ns/crt/other--claude',
    kind: o.kind || 'chat',
    priority: 'normal',
    fyi: !!o.fyi,
    task_id: null,
    delivered_at: '2026-12-21T00:00:00Z',
    receipt: o.receipt != null ? o.receipt : (o.unread ? 'unread' : 'read'),
    content: o.content != null ? o.content : `FAKE body ${seq}`,
    sub: null,
    answered: o.answered != null ? o.answered : !o.unread,
    content_truncated: !!o.truncated,
  };
}

function page(messages, o = {}) {
  return {
    member: SEAT,
    truncated: false,
    messages,
    since_found: true,
    before_found: true,
    cut: false,
    evicted: false,
    cursor_evicted: false,
    generation: 'g1',
    high_water: messages.length ? Math.max(...messages.map((m) => m.seq)) : 0,
    ...o,
  };
}

function writeFleet(home, spec) {
  const bin = path.join(home, 'fleet');
  const specFile = path.join(home, 'fleet-spec.json');
  fs.writeFileSync(specFile, JSON.stringify(spec));
  fs.writeFileSync(bin, `#!/usr/bin/env node
'use strict';
const fs = require('fs');
const spec = JSON.parse(fs.readFileSync(${JSON.stringify(specFile)}, 'utf8'));
const args = process.argv.slice(2);
if (spec.fail) { process.stderr.write(spec.failReason || 'fleet down'); process.exit(1); }
if (args[0] === 'pm') { process.stdout.write((spec.pmResume || 'IN_FLIGHT 0 張') + '\\n'); process.exit(0); }
  if (args[0] === 'recent') {
  if (spec.recentDelayMs) {
    const start = Date.now();
    while (Date.now() - start < spec.recentDelayMs) { /* busy wait */ }
  }
  const unseen = args.includes('--unseen');
  const since = args.includes('--since');
  const before = args.includes('--before');
  let page = spec.page;
  if (unseen && spec.unseen) page = spec.unseen;
  else if (since && spec.since) page = spec.since;
  if (before && spec.before) page = spec.before;
  process.stdout.write(JSON.stringify(page));
  process.exit(0);
}
process.exit(0);
`, { mode: 0o755 });
  return bin;
}

function fatCompactState() {
  return [
    '# checkpoint',
    'branch: ' + 'b'.repeat(180),
    'HEAD: ' + 'c'.repeat(180),
    'session: ' + 's'.repeat(180),
    'stage: ' + 't'.repeat(180),
    'task: ' + 'k'.repeat(180),
    'Failure counter: 0 ' + 'f'.repeat(80),
  ].join('\n');
}

function fatResumeBody() {
  return [
    'IN_FLIGHT 4 張',
    ...Array.from({ length: 4 }, (_, i) => `01FAKETASK00000000000000${i} 在途 ${'工'.repeat(20)}`),
  ].join('\n');
}

function sandbox(spec) {
  const root = tmpRoot();
  const home = path.join(root, 'home');
  const repo = path.join(home, 'repo');
  const tmp = path.join(root, 'tmp');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(tmp, { recursive: true });
  const transcript = path.join(home, 'transcript.jsonl');
  fs.writeFileSync(transcript, JSON.stringify({
    type: 'user', timestamp: 'T1', message: { role: 'user', content: 'hello compact' },
  }) + '\n');
  const fleet = writeFleet(home, spec);
  const live = path.join(home, 'live');
  fs.mkdirSync(live, { recursive: true, mode: 0o700 });
  fs.chmodSync(live, 0o700);
  const env = {
    ...process.env,
    HOME: home,
    XDG_RUNTIME_DIR: home,
    TMPDIR: tmp,
    AUTOPILOT_LIVE_DIR: live,
    AUTOPILOT_HANDOFF_ROOT: path.join(home, '.local', 'state', 'autopilot', 'handoff'),
    FLEET_BIN: fleet,
    AUTOPILOT_FLEET_BIN: fleet,
    FLEET_ADDRESS: ADDR,
    AUTOPILOT_FLEET_ADDRESS: ADDR,
    AUTOPILOT_HANDOFF_READER: 'legacy',
    AUTOPILOT_PRICES_FETCH: '0',
    AUTOPILOT_UPDATE_CHECK: '0',
    AUTOPILOT_ONBOARD_HINT: '0',
    AUTOPILOT_CHECKPOINT_FLEET: 'off',
    CLAUDE_PLUGIN_ROOT: REPO,
  };
  return { root, home, repo, transcript, env, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

function runPre(sb) {
  return spawnSync(process.execPath, [PRE], {
    input: JSON.stringify({
      hook_event_name: 'PreCompact', trigger: 'auto', session_id: SESSION,
      transcript_path: sb.transcript, cwd: sb.repo,
    }),
    encoding: 'utf8', env: sb.env, timeout: 30000,
  });
}

function runSs(sb) {
  const r = spawnSync(process.execPath, [SS], {
    input: JSON.stringify({
      hook_event_name: 'SessionStart', source: 'compact', session_id: SESSION,
      transcript_path: sb.transcript, cwd: sb.repo,
    }),
    encoding: 'utf8', env: sb.env, timeout: 30000,
  });
  let ctx = '';
  try {
    const json = JSON.parse(r.stdout);
    ctx = (json.hookSpecificOutput && json.hookSpecificOutput.additionalContext) || json.additional_context || '';
  } catch { ctx = r.stdout; }
  return { ...r, ctx };
}

function snapPath(sb) {
  return path.join(sb.home, '.autopilot', `recent-fill-${SESSION}.json`);
}

function countMark(text, mark) {
  return String(text).split(mark).length - 1;
}

test('e2e two rounds: compact resume injects tail FYI once; second compact does not repeat it', () => {
  const tail = msg(3, { fyi: true, content: TAIL_MARK });
  const sb = sandbox({ page: page([msg(1), msg(2), tail]), since: page([tail, msg(4)]), unseen: page([tail]) });
  try {
    const pre1 = runPre(sb);
    assert.strictEqual(pre1.status, 0, pre1.stderr);
    assert.ok(fs.existsSync(snapPath(sb)), 'PreCompact must write the recent-fill snapshot');
    const ss1 = runSs(sb);
    assert.strictEqual(ss1.status, 0, ss1.stderr);
    assert.strictEqual(countMark(ss1.ctx, TAIL_MARK), 1, ss1.ctx);
    const afterFill = JSON.parse(fs.readFileSync(snapPath(sb), 'utf8'));
    assert.strictEqual(afterFill.ids[ID(3)], 'injected_unverified');

    const pre2 = runPre(sb);
    assert.strictEqual(pre2.status, 0, pre2.stderr);
    const afterSave = JSON.parse(fs.readFileSync(snapPath(sb), 'utf8'));
    assert.strictEqual(afterSave.ids[ID(3)], 'in_context');
    const ss2 = runSs(sb);
    assert.strictEqual(ss2.status, 0, ss2.stderr);
    assert.strictEqual(countMark(ss2.ctx, TAIL_MARK), 0, ss2.ctx);
  } finally { sb.cleanup(); }
});

test('second compact SessionStart after a kept refill does not repeat the tail FYI', () => {
  const tail = msg(3, { fyi: true, content: TAIL_MARK });
  const sb = sandbox({ page: page([msg(1), tail]), since: page([tail]), unseen: page([tail]) });
  try {
    assert.strictEqual(runPre(sb).status, 0);
    const ss1 = runSs(sb);
    assert.strictEqual(countMark(ss1.ctx, TAIL_MARK), 1, ss1.ctx);
    const afterFill = JSON.parse(fs.readFileSync(snapPath(sb), 'utf8'));
    assert.strictEqual(afterFill.ids[ID(3)], 'injected_unverified');
    const ssRetry = runSs(sb);
    assert.strictEqual(ssRetry.status, 0, ssRetry.stderr);
    assert.strictEqual(countMark(ssRetry.ctx, TAIL_MARK), 0, ssRetry.ctx);
  } finally { sb.cleanup(); }
});

test('negative control: resume that does not write ids back lets the same tail FYI reappear', () => {
  const tail = msg(3, { fyi: true, content: TAIL_MARK });
  const sb = sandbox({ page: page([msg(1), tail]), since: page([tail]), unseen: page([tail]) });
  try {
    assert.strictEqual(runPre(sb).status, 0);
    const ss1 = runSs(sb);
    assert.strictEqual(countMark(ss1.ctx, TAIL_MARK), 1, ss1.ctx);
    const snap = JSON.parse(fs.readFileSync(snapPath(sb), 'utf8'));
    snap.ids = {};
    fs.writeFileSync(snapPath(sb), JSON.stringify(snap));
    const ssBroken = runSs(sb);
    assert.ok(countMark(ssBroken.ctx, TAIL_MARK) >= 1, 'cleared ids must make the FYI visible again');
  } finally { sb.cleanup(); }
});

test('49 unanswered non-FYI + read FYI + ordinary: resume lists FYI eviction gap and keeps the cursor', () => {
  const sample = [];
  for (let s = 12; s <= 62; s++) {
    if (s === 30) sample.push(msg(s, { fyi: true, answered: true, receipt: 'read', content: 'READ FYI' }));
    else if (s === 45) sample.push(msg(s, { answered: true, receipt: 'read', content: 'ORDINARY' }));
    else sample.push(msg(s, { kind: 'dispatch', unread: true, answered: false, receipt: 'unread' }));
  }
  assert.strictEqual(sample.filter((m) => m.answered === false && !m.fyi).length, 49);
  const sb = sandbox({
    page: page([msg(10)]),
    since: page(sample, { since_found: true, cursor_evicted: false, high_water: 62 }),
    unseen: page(sample.filter((m) => m.answered === false), { high_water: 62 }),
  });
  try {
    assert.strictEqual(runPre(sb).status, 0);
    const snap = JSON.parse(fs.readFileSync(snapPath(sb), 'utf8'));
    assert.strictEqual(snap.tail_id, ID(10));
    assert.strictEqual(snap.high_seq, 10);
    const ss = runSs(sb);
    assert.strictEqual(ss.status, 0, ss.stderr);
    assert.match(ss.ctx, /FYI 淘汰缺口/);
    const after = JSON.parse(fs.readFileSync(snapPath(sb), 'utf8'));
    assert.strictEqual(after.tail_id, ID(10), 'cursor/tail_id must survive refill');
  } finally { sb.cleanup(); }
});

test('9KB FYI: injection or local file keeps first 8192B plus limit line; missing original is an id gap', () => {
  const big = 'x'.repeat(9 * 1024);
  const sb = sandbox({
    page: page([msg(1)]),
    since: page([msg(2, { fyi: true, content: big })], { high_water: 2 }),
    unseen: page([]),
  });
  try {
    assert.strictEqual(runPre(sb).status, 0);
    const ss = runSs(sb);
    assert.strictEqual(ss.status, 0, ss.stderr);
    const overflow = path.join(sb.home, '.autopilot', `recent-fill-${SESSION}.txt`);
    const fileText = fs.existsSync(overflow) ? fs.readFileSync(overflow, 'utf8') : '';
    const blob = `${ss.ctx}\n${fileText}`;
    assert.ok(blob.includes('限制：原文 9216 位元組，只取前 8192'), blob.slice(0, 400));
    const xs = (fileText.match(/x/g) || ss.ctx.match(/x/g) || []).length;
    assert.ok(xs >= 8192, `expected 8192 x bytes in inject or file, got ${xs}`);
    assert.ok(Buffer.byteLength('x'.repeat(8192), 'utf8') === 8192);
  } finally { sb.cleanup(); }

  const lost = sandbox({
    page: page([msg(1)]),
    since: page([msg(2, { fyi: true, truncated: true, content: 'cut…' })], { high_water: 2 }),
    unseen: page([]),
  });
  try {
    assert.strictEqual(runPre(lost).status, 0);
    const ss = runSs(lost);
    assert.strictEqual(ss.status, 0, ss.stderr);
    assert.match(ss.ctx, /該 ID 缺口/);
    assert.ok(ss.ctx.includes(ID(2)), ss.ctx);
    assert.ok(!ss.ctx.includes('cut…'));
  } finally { lost.cleanup(); }
});

test('fleet failure: PreCompact still exits 0, compaction is not blocked, no corrupt snapshot', () => {
  const sb = sandbox({ fail: true, failReason: 'timeout' });
  try {
    const pre = runPre(sb);
    assert.strictEqual(pre.status, 0, pre.stderr);
    assert.match(pre.stderr, /recent-fill|fleet|timeout|snapshot/i);
    const file = snapPath(sb);
    if (fs.existsSync(file)) {
      const raw = fs.readFileSync(file, 'utf8');
      assert.doesNotThrow(() => JSON.parse(raw));
      assert.fail('failed fleet must not write a snapshot file');
    }
    const state = path.join(sb.home, '.autopilot', `compaction-state-${SESSION}.md`);
    assert.ok(fs.existsSync(state), 'checkpoint write must still happen');
  } finally { sb.cleanup(); }
});

test('dropped recent-fill does not commit ids; next compact still injects the FYI original', () => {
  const mark = 'TAIL_FYI_DROP_RETRY_MARK';
  const tail = msg(3, { fyi: true, content: `${mark} ${'Z'.repeat(400)}` });
  const sb = sandbox({
    page: page([msg(1), tail]),
    since: page([tail]),
    unseen: page([tail]),
    pmResume: fatResumeBody(),
  });
  try {
    assert.strictEqual(runPre(sb).status, 0);
    const stateFile = path.join(sb.home, '.autopilot', `compaction-state-${SESSION}.md`);
    fs.writeFileSync(stateFile, fatCompactState());
    const ss1 = runSs(sb);
    assert.strictEqual(ss1.status, 0, ss1.stderr);
    assert.match(ss1.ctx, /\[略\] recent-fill/, ss1.ctx);
    assert.ok(!ss1.ctx.includes(mark), 'dropped refill must not show the FYI original');
    const afterDrop = JSON.parse(fs.readFileSync(snapPath(sb), 'utf8'));
    assert.notStrictEqual(afterDrop.ids && afterDrop.ids[ID(3)], 'injected_unverified',
      'ids must stay uncommitted when recent-fill is omitted from additionalContext');
    assert.notStrictEqual(afterDrop.ids && afterDrop.ids[ID(3)], 'in_context');

    // Free the byte budget so the retry can actually inject the refill block.
    fs.writeFileSync(stateFile, 'branch: retry\nHEAD: retry\nFailure counter: 0\n');
    const specFile = path.join(sb.home, 'fleet-spec.json');
    const spec = JSON.parse(fs.readFileSync(specFile, 'utf8'));
    spec.pmResume = 'IN_FLIGHT 0 張';
    fs.writeFileSync(specFile, JSON.stringify(spec));

    const ssRetry = runSs(sb);
    assert.strictEqual(ssRetry.status, 0, ssRetry.stderr);
    assert.ok(ssRetry.ctx.includes(mark), ssRetry.ctx);
    const afterRetry = JSON.parse(fs.readFileSync(snapPath(sb), 'utf8'));
    assert.strictEqual(afterRetry.ids[ID(3)], 'injected_unverified');
  } finally { sb.cleanup(); }
});

test('negative control: committing ids after a dropped refill loses the FYI on the next compact', () => {
  const mark = 'TAIL_FYI_DROP_NEG_MARK';
  const tail = msg(3, { fyi: true, content: `${mark} ${'Z'.repeat(400)}` });
  const sb = sandbox({
    page: page([msg(1), tail]),
    since: page([tail]),
    unseen: page([tail]),
    pmResume: fatResumeBody(),
  });
  try {
    assert.strictEqual(runPre(sb).status, 0);
    const stateFile = path.join(sb.home, '.autopilot', `compaction-state-${SESSION}.md`);
    fs.writeFileSync(stateFile, fatCompactState());
    const ss1 = runSs(sb);
    assert.match(ss1.ctx, /\[略\] recent-fill/, ss1.ctx);
    const snap = JSON.parse(fs.readFileSync(snapPath(sb), 'utf8'));
    snap.ids = { ...(snap.ids || {}), [ID(3)]: 'injected_unverified' };
    fs.writeFileSync(snapPath(sb), JSON.stringify(snap));
    assert.strictEqual(runPre(sb).status, 0);
    const afterSave = JSON.parse(fs.readFileSync(snapPath(sb), 'utf8'));
    assert.strictEqual(afterSave.ids[ID(3)], 'in_context');
    fs.writeFileSync(stateFile, 'branch: retry\nHEAD: retry\nFailure counter: 0\n');
    const specFile = path.join(sb.home, 'fleet-spec.json');
    const spec = JSON.parse(fs.readFileSync(specFile, 'utf8'));
    spec.pmResume = 'IN_FLIGHT 0 張';
    fs.writeFileSync(specFile, JSON.stringify(spec));
    const ss2 = runSs(sb);
    assert.ok(!ss2.ctx.includes(mark), 'premature id commit must hide the never-shown FYI');
  } finally { sb.cleanup(); }
});

test('compact refill shares one total fleet timeout across paged recent calls', () => {
  const tail = msg(10, { fyi: true, content: 'TAIL FYI TIMEOUT KEEP' });
  const sb = sandbox({
    page: page([msg(9), tail]),
    since: page([tail, msg(11), msg(12)], { cut: true, high_water: 12 }),
    before: page([msg(7, { fyi: true, content: 'READ FYI PAGE2' }), msg(8)], { cut: true, high_water: 12 }),
    unseen: page([tail], { cut: true, high_water: 12 }),
    recentDelayMs: 1200,
  });
  try {
    assert.strictEqual(runPre(sb).status, 0);
    const t0 = Date.now();
    const ss = runSs(sb);
    const elapsed = Date.now() - t0;
    assert.strictEqual(ss.status, 0, ss.stderr);
    assert.ok(elapsed < 4500, `SessionStart refill took ${elapsed}ms; total timeout must bound paged recent calls`);
    assert.match(ss.ctx, /來源缺口|timeout|補讀/, ss.ctx);
  } finally { sb.cleanup(); }
});

test('expired recent-fill snapshot is swept with compaction-state TTL', () => {
  const sb = sandbox({ page: page([msg(1)]) });
  try {
    fs.mkdirSync(path.join(sb.home, '.autopilot'), { recursive: true });
    const stale = snapPath(sb);
    fs.writeFileSync(stale, '{"member":"x"}\n');
    const past = new Date(Date.now() - 5 * 3600 * 1000);
    fs.utimesSync(stale, past, past);
    const ss = runSs(sb);
    assert.strictEqual(ss.status, 0, ss.stderr);
    assert.ok(!fs.existsSync(stale), 'TTL sweep must remove the stale snapshot');
  } finally { sb.cleanup(); }
});
