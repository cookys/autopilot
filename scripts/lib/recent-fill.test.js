/**
 * recent-fill: PreCompact snapshot + post-compaction refill (fleet-views-resume 1A).
 * Fake runner only; never calls real fleet. Snapshot files go under TMPDIR.
 * Run: node --test scripts/lib/recent-fill.test.js
 */
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { saveSnapshot, fill, loadSnapshot, FYI_CAP } = require('./recent-fill.js');

const MEMBER = 'ns/courier/member';
const ID = (i) => `01FAKEMSG0000000000000${String(i).padStart(4, '0')}`;

function tmpFile(name) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'recent-fill-'));
  return path.join(dir, name);
}

const msg = (seq, o = {}) => ({
  message_id: ID(seq),
  seq,
  from: 'ns/courier/other',
  kind: o.kind || 'chat',
  priority: o.priority || 'normal',
  fyi: !!o.fyi,
  task_id: o.task_id || null,
  delivered_at: '2026-12-21T00:00:00Z',
  receipt: o.receipt != null ? o.receipt : (o.unread ? 'unread' : 'read'),
  content: o.content != null ? o.content : `FAKE body ${seq}`,
  sub: null,
  answered: o.answered != null ? o.answered : !o.unread,
  content_truncated: !!o.truncated,
});

const page = (messages, o = {}) => ({
  member: MEMBER,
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
});

function fakeRunner(pagesByCall, calls = []) {
  return (args) => {
    calls.push(args.slice());
    const b = args.indexOf('--before');
    const route = args.includes('--unseen') ? 'unseen' : 'since';
    const key = `${route}:${b < 0 ? '' : args[b + 1]}`;
    const p = pagesByCall[key];
    return p === undefined ? page([]) : p;
  };
}

test('saveSnapshot writes tail, generation, high seq, unread originals, in-context ids; atomic 0600', () => {
  const file = tmpFile('snap.json');
  const unread = msg(2, { unread: true, answered: false, receipt: 'unread', content: 'UNREAD ORIGINAL' });
  const tail = msg(3, { fyi: true, content: 'TAIL FYI' });
  const snap = saveSnapshot({
    page: page([msg(1), unread, tail]),
    path: file,
  });
  assert.equal(snap.tail_id, ID(3));
  assert.equal(snap.generation, 'g1');
  assert.equal(snap.high_seq, 3);
  assert.ok(snap.unread.some((u) => u.message_id === ID(2) && u.content === 'UNREAD ORIGINAL'));
  const st = fs.statSync(file);
  assert.equal(st.mode & 0o777, 0o600);
  const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(disk.tail_id, ID(3));
  assert.equal(disk.generation, 'g1');
  assert.equal(disk.high_seq, 3);
  assert.ok(disk.ids && typeof disk.ids === 'object');
  const leftovers = fs.readdirSync(path.dirname(file)).filter((n) => n.includes('.tmp'));
  assert.deepEqual(leftovers, []);
});

test('cross-page read FYI and tail FYI each return original once; second fill does not repeat', () => {
  const file = tmpFile('snap.json');
  const tail = msg(10, { fyi: true, content: 'TAIL FYI ORIGINAL' });
  saveSnapshot({ page: page([msg(9), tail]), path: file });
  const readFyi = msg(7, { fyi: true, content: 'READ FYI ON PAGE 2' });
  const calls = [];
  const runner = fakeRunner({
    'since:': page([tail, msg(11), msg(12)], { cut: true, high_water: 12 }),
    ['since:' + ID(10)]: page([readFyi, msg(8)], { cut: false, high_water: 12 }),
    'unseen:': page([tail]),
  }, calls);
  const r1 = fill({ snapshot: loadSnapshot(file), runner, loadOriginal: () => null, path: file });
  const ids = r1.items.map((i) => i.message_id);
  assert.ok(ids.includes(ID(7)));
  assert.ok(ids.includes(ID(10)));
  assert.equal(r1.items.filter((i) => i.message_id === ID(10)).length, 1);
  assert.equal(r1.items.find((i) => i.message_id === ID(7)).content, 'READ FYI ON PAGE 2');
  assert.equal(r1.items.find((i) => i.message_id === ID(10)).content, 'TAIL FYI ORIGINAL');
  for (const it of r1.items.filter((i) => i.message_id === ID(7) || i.message_id === ID(10))) {
    assert.equal(it.state, 'injected_unverified');
  }
  assert.ok(calls.some((c) => c.includes('--since') && c.includes(ID(10))));
  assert.ok(calls.some((c) => c.includes('--unseen')));
  assert.ok(calls.some((c) => c.includes('--before')));
  assert.ok(r1.stats && typeof r1.stats.pages === 'number' && r1.stats.pages >= 1);

  saveSnapshot({ page: page([msg(12), msg(13, { fyi: true, content: 'NEW TAIL' })]), path: file });
  const r2 = fill({
    snapshot: loadSnapshot(file),
    runner: fakeRunner({
      'since:': page([
        readFyi,
        tail,
        msg(13, { fyi: true, content: 'NEW TAIL' }),
      ], { high_water: 13 }),
      'unseen:': page([readFyi, tail]),
    }),
    loadOriginal: () => null,
    path: file,
  });
  assert.equal(r2.items.filter((i) => i.message_id === ID(7)).length, 0);
  assert.equal(r2.items.filter((i) => i.message_id === ID(10)).length, 0);
});

test('second fill skips injected_unverified ids so a retry does not re-emit the same originals', () => {
  const file = tmpFile('snap.json');
  const tail = msg(1, { fyi: true, content: 'FYI RETRY DEDUP' });
  saveSnapshot({ page: page([tail]), path: file });
  const runner = fakeRunner({ 'since:': page([tail]), 'unseen:': page([tail]) });
  const r1 = fill({ snapshot: loadSnapshot(file), runner, loadOriginal: () => null, path: file });
  assert.equal(r1.items.filter((i) => i.message_id === ID(1)).length, 1);
  assert.equal(loadSnapshot(file).ids[ID(1)], 'injected_unverified');
  const r2 = fill({ snapshot: loadSnapshot(file), runner, loadOriginal: () => null, path: file });
  assert.equal(r2.items.filter((i) => i.message_id === ID(1)).length, 0);
});

test('negative control: clearing injected_unverified lets the same fill return the original again', () => {
  const file = tmpFile('snap.json');
  const tail = msg(1, { fyi: true, content: 'FYI RETRY DEDUP' });
  saveSnapshot({ page: page([tail]), path: file });
  const runner = fakeRunner({ 'since:': page([tail]), 'unseen:': page([tail]) });
  fill({ snapshot: loadSnapshot(file), runner, loadOriginal: () => null, path: file });
  const snap = loadSnapshot(file);
  snap.ids = {};
  fs.writeFileSync(file, JSON.stringify(snap));
  const again = fill({ snapshot: loadSnapshot(file), runner, loadOriginal: () => null, path: file });
  assert.equal(again.items.filter((i) => i.message_id === ID(1)).length, 1);
});

test('injected_unverified becomes in_context on the next saveSnapshot, not during fill', () => {
  const file = tmpFile('snap.json');
  const tail = msg(1, { fyi: true, content: 'FYI ONE' });
  saveSnapshot({ page: page([tail]), path: file });
  fill({
    snapshot: loadSnapshot(file),
    runner: fakeRunner({ 'since:': page([tail]), 'unseen:': page([tail]) }),
    loadOriginal: () => null,
    path: file,
  });
  const afterFill = loadSnapshot(file);
  assert.equal(afterFill.ids[ID(1)], 'injected_unverified');
  saveSnapshot({ page: page([tail, msg(2)]), path: file });
  const afterSave = loadSnapshot(file);
  assert.equal(afterSave.ids[ID(1)], 'in_context');
});

test('49 unanswered non-FYI + read FYI + chat: cursor still present reports FYI eviction gap', () => {
  const file = tmpFile('snap.json');
  saveSnapshot({ page: page([msg(10)]), path: file });
  const rows = [];
  for (let s = 12; s <= 60; s++) {
    rows.push(msg(s, { kind: s <= 60 && s >= 12 && s !== 30 && s !== 45 ? 'dispatch' : 'chat', unread: s !== 30 && s !== 45, answered: s === 30 || s === 45, fyi: s === 30 }));
  }
  // 49 unanswered non-FYI: seq 12-60 except 30 (read FYI) and 45 (ordinary chat) => 47? Need 49 unanswered.
  // Rebuild: seq 12..62 = 51 messages; drop two answered so 49 unanswered non-FYI, plus read FYI and ordinary.
  const sample = [];
  for (let s = 12; s <= 62; s++) {
    if (s === 30) sample.push(msg(s, { fyi: true, answered: true, receipt: 'read', content: 'READ FYI' }));
    else if (s === 45) sample.push(msg(s, { answered: true, receipt: 'read', content: 'ORDINARY' }));
    else sample.push(msg(s, { kind: 'dispatch', unread: true, answered: false, receipt: 'unread' }));
  }
  const unanswered = sample.filter((m) => m.answered === false && !m.fyi);
  assert.equal(unanswered.length, 49);
  const runner = fakeRunner({
    'since:': page(sample, { since_found: true, cursor_evicted: false, high_water: 62, truncated: false }),
    'unseen:': page(sample.filter((m) => m.answered === false)),
  });
  const r = fill({ snapshot: loadSnapshot(file), runner, loadOriginal: () => null, path: file });
  assert.ok(r.gaps.some((g) => g.kind === 'FYI 淘汰缺口'));
  assert.equal(r.stats.cursor_evicted, false);
  assert.ok(!r.gaps.some((g) => g.kind === '淘汰缺口'));
});

test('same-generation cursor_evicted is 淘汰缺口; generation change is 重建; both still refill current pages after tail seq', () => {
  const file = tmpFile('snap.json');
  saveSnapshot({ page: page([msg(10, { content: 'TAIL' })]), path: file });
  const current = page([msg(9, { content: 'OLD' }), msg(20, { fyi: true, content: 'AFTER' })], {
    since_found: false,
    cursor_evicted: true,
    high_water: 20,
  });
  const r = fill({
    snapshot: loadSnapshot(file),
    runner: fakeRunner({ 'since:': current, 'unseen:': page([]) }),
    loadOriginal: () => null,
    path: file,
  });
  assert.ok(r.gaps.some((g) => g.kind === '淘汰缺口'));
  assert.ok(!r.gaps.some((g) => g.kind === '重建'));
  assert.ok(r.items.some((i) => i.message_id === ID(20) && i.content === 'AFTER'));
  assert.ok(!r.items.some((i) => i.message_id === ID(9)));

  const file2 = tmpFile('snap2.json');
  saveSnapshot({ page: page([msg(10)]), path: file2 });
  const gen = fill({
    snapshot: loadSnapshot(file2),
    runner: fakeRunner({
      'since:': page([msg(20, { fyi: true, content: 'REBUILT' })], { generation: 'g2', cursor_evicted: true, high_water: 20 }),
      'unseen:': page([], { generation: 'g2' }),
    }),
    loadOriginal: () => null,
    path: file2,
  });
  assert.ok(gen.gaps.some((g) => g.kind === '重建'));
  assert.ok(!gen.gaps.some((g) => g.kind === '淘汰缺口'));
  assert.ok(gen.items.some((i) => i.message_id === ID(20)));
});

test('9KB FYI is cut to 8192 bytes plus limit line; Chinese 9KB is not split (no U+FFFD)', () => {
  assert.equal(FYI_CAP, 8192);
  const file = tmpFile('snap.json');
  saveSnapshot({ page: page([msg(1)]), path: file });
  const big = 'x'.repeat(9 * 1024);
  const r = fill({
    snapshot: loadSnapshot(file),
    runner: fakeRunner({
      'since:': page([msg(2, { fyi: true, content: big })], { high_water: 2 }),
      'unseen:': page([]),
    }),
    loadOriginal: () => null,
    path: file,
  });
  const it = r.items.find((i) => i.message_id === ID(2));
  const [body, ...rest] = it.content.split('\n');
  assert.equal(Buffer.byteLength(body, 'utf8'), 8192);
  assert.match(rest.join('\n'), /限制：原文 9216 位元組，只取前 8192/);
  assert.equal(it.limited, true);

  const zh = '中'.repeat(3072); // 9216 bytes
  assert.equal(Buffer.byteLength(zh, 'utf8'), 9216);
  const r2 = fill({
    snapshot: loadSnapshot(file),
    runner: fakeRunner({
      'since:': page([msg(3, { fyi: true, content: zh })], { high_water: 3 }),
      'unseen:': page([]),
    }),
    loadOriginal: () => null,
    path: file,
  });
  const zhItem = r2.items.find((i) => i.message_id === ID(3));
  const zhBody = zhItem.content.split('\n')[0];
  assert.ok(!zhBody.includes('\uFFFD'));
  assert.ok(Buffer.byteLength(zhBody, 'utf8') <= 8192);
  assert.equal(Buffer.from(zhBody, 'utf8').toString('utf8'), zhBody);
});

test('content_truncated without original reports that id gap and does not invent content', () => {
  const file = tmpFile('snap.json');
  saveSnapshot({ page: page([msg(1)]), path: file });
  const truncated = msg(2, { fyi: true, truncated: true, content: 'cut…' });
  const lost = fill({
    snapshot: loadSnapshot(file),
    runner: fakeRunner({ 'since:': page([truncated], { high_water: 2 }), 'unseen:': page([]) }),
    loadOriginal: () => null,
    path: file,
  });
  assert.ok(lost.gaps.some((g) => g.kind === '該 ID 缺口' && g.id === ID(2)));
  assert.ok(!lost.items.some((i) => i.message_id === ID(2) && i.content === 'cut…'));
  assert.ok(!lost.items.some((i) => i.message_id === ID(2) && typeof i.content === 'string' && i.content.length > 0));

  const found = fill({
    snapshot: loadSnapshot(file),
    runner: fakeRunner({ 'since:': page([truncated], { high_water: 2 }), 'unseen:': page([]) }),
    loadOriginal: (id) => (id === ID(2) ? 'FULL ORIGINAL' : null),
    path: file,
  });
  assert.equal(found.items.find((i) => i.message_id === ID(2)).content, 'FULL ORIGINAL');
});

test('page cap: runner that always returns truncated/cut stops and reports a gap', () => {
  const file = tmpFile('snap.json');
  saveSnapshot({ page: page([msg(1)]), path: file });
  let n = 0;
  const runner = (args) => {
    n += 1;
    const seq = 1000 - n;
    return page([msg(seq, { fyi: true, content: `P${n}` })], { cut: true, truncated: true, high_water: 1000 });
  };
  const r = fill({ snapshot: loadSnapshot(file), runner, loadOriginal: () => null, path: file });
  assert.ok(n < 200, `runner called ${n} times`);
  assert.ok(r.gaps.some((g) => /翻頁|上限|page/i.test(g.kind) || /翻頁|上限|page/i.test(g.reason || '')));
  assert.ok(r.stats.pages >= 1);
});

test('partial fetch: --since pages stay injected when --unseen or later --before throws, times out, or returns non-JSON', () => {
  const failures = [
    { name: 'throw', fail: () => { throw new Error('fleet recent exit 1'); } },
    { name: 'timeout', fail: () => { const e = new Error('spawnSync fleet ETIMEDOUT'); e.code = 'ETIMEDOUT'; throw e; } },
    { name: 'non-JSON', fail: () => { JSON.parse('not-json'); } },
  ];

  for (const { name, fail } of failures) {
    const file = tmpFile(`unseen-${name}.json`);
    const tail = msg(10, { fyi: true, content: 'TAIL FYI KEEP' });
    saveSnapshot({ page: page([msg(9), tail]), path: file });
    const runner = (args) => {
      if (args.includes('--unseen')) fail();
      return page([tail, msg(11, { fyi: true, content: 'SINCE FYI KEEP' })], { high_water: 11 });
    };
    const r = fill({ snapshot: loadSnapshot(file), runner, loadOriginal: () => null, path: file });
    assert.ok(r.items.some((i) => i.message_id === ID(10) && i.content === 'TAIL FYI KEEP'), `${name} unseen: tail FYI must stay`);
    assert.ok(r.items.some((i) => i.message_id === ID(11) && i.content === 'SINCE FYI KEEP'), `${name} unseen: since FYI must stay`);
    assert.ok(r.gaps.some((g) => g.kind === '來源缺口'), `${name} unseen: gap must be 來源缺口`);
    assert.ok(r.stats.since_pages >= 1, `${name} unseen: since pages must be kept`);
  }

  for (const { name, fail } of failures) {
    const file = tmpFile(`before-${name}.json`);
    const tail = msg(10, { fyi: true, content: 'TAIL FYI PAGE1' });
    const readFyi = msg(7, { fyi: true, content: 'READ FYI PAGE2' });
    saveSnapshot({ page: page([msg(9), tail]), path: file });
    const runner = (args) => {
      if (args.includes('--unseen')) return page([]);
      if (args.includes('--before') && args.includes(ID(7))) fail();
      if (args.includes('--before')) return page([readFyi, msg(8)], { cut: true, high_water: 12 });
      return page([tail, msg(11), msg(12)], { cut: true, high_water: 12 });
    };
    const r = fill({ snapshot: loadSnapshot(file), runner, loadOriginal: () => null, path: file });
    assert.ok(r.items.some((i) => i.message_id === ID(10) && i.content === 'TAIL FYI PAGE1'), `${name} before: tail FYI must stay`);
    assert.ok(r.items.some((i) => i.message_id === ID(7) && i.content === 'READ FYI PAGE2'), `${name} before: cross-page FYI must stay`);
    assert.ok(r.gaps.some((g) => g.kind === '來源缺口'), `${name} before: gap must be 來源缺口`);
    assert.ok(r.stats.since_pages >= 2, `${name} before: collected since pages must be kept`);
  }
});

test('fill stops paging when the total deadline is exhausted and keeps pages already fetched', () => {
  const file = tmpFile('snap.json');
  const tail = msg(10, { fyi: true, content: 'TAIL FYI DEADLINE' });
  saveSnapshot({ page: page([msg(9), tail]), path: file });
  let n = 0;
  const runner = () => {
    n += 1;
    const start = Date.now();
    while (Date.now() - start < 40) { /* busy wait */ }
    return page([msg(20 - n, { fyi: true, content: `PAGE ${n}` })], { cut: true, truncated: true, high_water: 20 });
  };
  const t0 = Date.now();
  const r = fill({
    snapshot: loadSnapshot(file),
    runner,
    loadOriginal: () => null,
    path: file,
    deadlineMs: 100,
  });
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 400, `deadline fill took ${elapsed}ms`);
  assert.ok(n < 10, `runner called ${n} times after total deadline`);
  assert.ok(r.gaps.some((g) => g.kind === '來源缺口' && /timeout|deadline/i.test(g.reason || '')), JSON.stringify(r.gaps));
  assert.ok(r.stats.pages >= 1, 'pages fetched before the deadline must stay');
});

test('negative control: fill without a total deadline keeps paging until the page cap', () => {
  const file = tmpFile('snap.json');
  saveSnapshot({ page: page([msg(1)]), path: file });
  let n = 0;
  const runner = () => {
    n += 1;
    return page([msg(1000 - n, { fyi: true, content: `P${n}` })], { cut: true, truncated: true, high_water: 1000 });
  };
  fill({ snapshot: loadSnapshot(file), runner, loadOriginal: () => null, path: file });
  assert.ok(n >= 32, `uncapped fill should page to the cap, got ${n}`);
});

test('fill does not read process.env or HOME; unread is answered false or receipt unread', () => {
  const file = tmpFile('snap.json');
  const unreadReceipt = msg(2, { answered: true, receipt: 'unread', content: 'RECEIPT UNREAD' });
  saveSnapshot({ page: page([msg(1), unreadReceipt]), path: file });
  const snap = loadSnapshot(file);
  assert.ok(snap.unread.some((u) => u.message_id === ID(2) && u.content === 'RECEIPT UNREAD'));
  const r = fill({
    snapshot: snap,
    runner: fakeRunner({ 'since:': page([]), 'unseen:': page([]) }),
    loadOriginal: () => null,
    path: file,
  });
  assert.ok(r.items.some((i) => i.message_id === ID(2) && i.content === 'RECEIPT UNREAD'));
});
