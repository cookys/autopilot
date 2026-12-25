'use strict';
// L1 unit tests for cost-tracker-lib.js — pure transcript→usage aggregation +
// per-session cursor delta + cache-aware pricing. Fixtures mirror the real
// Claude Code transcript JSONL shape (message.model + message.usage) captured
// 2026-06-24 (`message.usage`: input_tokens / output_tokens /
// cache_read_input_tokens / cache_creation_input_tokens).

const { test } = require('node:test');
const assert = require('node:assert');

const {
  parseAssistantTurns, aggregateSince, costOf, getRate, hasPriceRow, PRICING,
  CACHE_WRITE_MULT,
} = require('./cost-tracker-lib.js');

// Real-shape assistant turn line.
const asst = (model, usage) => JSON.stringify({
  type: 'assistant',
  message: { role: 'assistant', model, usage },
});
const u = (input, output, cacheRead = 0, cacheWrite = 0) => ({
  input_tokens: input,
  output_tokens: output,
  cache_read_input_tokens: cacheRead,
  cache_creation_input_tokens: cacheWrite,
});
const noise = () => JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } });

test('parseAssistantTurns: extracts model+usage in file order, skips non-assistant', () => {
  const jsonl = [
    noise(),
    asst('claude-opus-4-8', u(100, 50, 1000, 200)),
    noise(),
    asst('claude-haiku-4-5', u(10, 5)),
  ].join('\n');
  const turns = parseAssistantTurns(jsonl);
  assert.equal(turns.length, 2);
  assert.deepEqual(turns[0], { model: 'claude-opus-4-8', input: 100, output: 50, cacheRead: 1000, cacheWrite: 200, sidechain: false, agentId: null });
  assert.deepEqual(turns[1], { model: 'claude-haiku-4-5', input: 10, output: 5, cacheRead: 0, cacheWrite: 0, sidechain: false, agentId: null });
});

test('parseAssistantTurns: malformed lines / empty / missing usage are skipped, never throw', () => {
  assert.deepEqual(parseAssistantTurns(''), []);
  assert.deepEqual(parseAssistantTurns('not json\n{bad'), []);
  // assistant with no usage block → skipped
  const jsonl = [JSON.stringify({ type: 'assistant', message: { role: 'assistant', model: 'x' } })].join('\n');
  assert.deepEqual(parseAssistantTurns(jsonl), []);
});

test('parseAssistantTurns: missing model defaults to sonnet', () => {
  const jsonl = JSON.stringify({ type: 'assistant', message: { role: 'assistant', usage: u(1, 1) } });
  assert.equal(parseAssistantTurns(jsonl)[0].model, 'sonnet');
});

test('getRate: exact per-model-id rows; unknown falls back to sonnet-5-5 without a price row', () => {
  assert.deepEqual(getRate('claude-opus-4-8'), PRICING['claude-opus-4-8']);
  assert.deepEqual(getRate('claude-haiku-4-5'), PRICING['claude-haiku-4-5']);
  assert.deepEqual(getRate('claude-sonnet-4-6'), PRICING['claude-sonnet-4-6']);
  assert.deepEqual(getRate('claude-fable-5-1'), PRICING['claude-fable-5-1']);
  assert.notDeepEqual(getRate('claude-fable-5-1'), PRICING['claude-sonnet-5-5']); // fable no longer sonnet
  assert.deepEqual(getRate('claude-future-9'), PRICING['claude-sonnet-5-5']); // unknown -> fallback
  assert.deepEqual(getRate(undefined), PRICING['claude-sonnet-5-5']);
});

test('getRate: claude-opus-5-5 and claude-opus-5 are distinct rows (longest match)', () => {
  assert.deepEqual(getRate('claude-opus-5-5'), { input: 4, output: 20, cacheRead: 0.2 });
  assert.deepEqual(getRate('claude-opus-5'), { input: 5, output: 25, cacheRead: 0.5 });
  assert.notDeepEqual(getRate('claude-opus-5-5'), getRate('claude-opus-5'));
  assert.deepEqual(getRate('claude-fable-5-1'), PRICING['claude-fable-5-1']);
  assert.deepEqual(getRate('claude-fable-5'), PRICING['claude-fable-5']);
});

test('getRate: suffixed ids normalise ([1m], -YYYYMMDD, provider prefix)', () => {
  assert.deepEqual(getRate('claude-opus-4-8[1m]'), PRICING['claude-opus-4-8']);
  assert.deepEqual(getRate('claude-haiku-4-5-20251001'), PRICING['claude-haiku-4-5']);
  assert.deepEqual(getRate('us.anthropic.claude-sonnet-4-6'), PRICING['claude-sonnet-4-6']);
  assert.deepEqual(getRate('Anthropic.claude-opus-5-5-20260101[1m]'), PRICING['claude-opus-5-5']);
  assert.ok(hasPriceRow('claude-opus-4-8[1m]'));
  assert.ok(hasPriceRow('claude-haiku-4-5-20251001'));
});

test('hasPriceRow: true only for ids with their own row; bare "sonnet" default stays priced', () => {
  assert.equal(hasPriceRow('claude-fable-5-1'), true);
  assert.equal(hasPriceRow('sonnet'), true); // parseAssistantTurns default
  assert.equal(hasPriceRow('claude-unknown-9'), false);
  assert.equal(hasPriceRow('opus'), false);
  assert.equal(hasPriceRow(undefined), false);
});

test('costOf: exact dollars per 5.5 id (absolute cache-read, write = 1.25x input)', () => {
  const mk = (model) => ({ model, input: 1e6, output: 1e6, cacheRead: 1e6, cacheWrite: 1e6 });
  // input + output + cacheRead + 1.25*input
  assert.equal(costOf(mk('claude-fable-5-1')), 10 + 50 + 0.25 + 12.5);   // 72.75
  assert.equal(costOf(mk('claude-opus-5-5')), 4 + 20 + 0.2 + 5);        // 29.2
  assert.equal(costOf(mk('claude-sonnet-5-5')), 2 + 10 + 0.2 + 2.5);    // 14.7
  assert.equal(costOf(mk('claude-haiku-5-5')), 0.1 + 0.5 + 0.01 + 0.125); // 0.735
  assert.equal(costOf(mk('claude-fable-5')), 10 + 50 + 1 + 12.5);       // 73.5
  assert.ok(CACHE_WRITE_MULT > 1);
});

test('aggregateSince: from 0 sums all turns, groups by model, sets cursor to total', () => {
  const turns = parseAssistantTurns([
    asst('claude-opus-4-8', u(100, 50)),
    asst('claude-opus-4-8', u(200, 60)),
    asst('claude-haiku-4-5', u(10, 5)),
  ].join('\n'));
  const { totalTurns, deltas } = aggregateSince(turns, 0);
  assert.equal(totalTurns, 3);
  const opus = deltas.find((d) => d.model === 'claude-opus-4-8');
  const haiku = deltas.find((d) => d.model === 'claude-haiku-4-5');
  assert.equal(opus.input, 300);
  assert.equal(opus.output, 110);
  assert.equal(opus.turns, 2);
  assert.equal(haiku.turns, 1);
});

test('aggregateSince: cursor delta — only NEW turns after a prior Stop are counted', () => {
  const turns = parseAssistantTurns([
    asst('opus', u(100, 50)),   // already logged
    asst('opus', u(200, 60)),   // already logged
    asst('opus', u(7, 3)),      // new
  ].join('\n'));
  const { totalTurns, deltas } = aggregateSince(turns, 2);
  assert.equal(totalTurns, 3);
  assert.equal(deltas.length, 1);
  assert.equal(deltas[0].input, 7);
  assert.equal(deltas[0].output, 3);
  assert.equal(deltas[0].turns, 1);
});

test('aggregateSince: no new turns → empty deltas, cursor unchanged at total', () => {
  const turns = parseAssistantTurns([asst('opus', u(1, 1)), asst('opus', u(1, 1))].join('\n'));
  const { totalTurns, deltas } = aggregateSince(turns, 2);
  assert.equal(totalTurns, 2);
  assert.deepEqual(deltas, []);
});

test('aggregateSince: transcript shrank (cursor > total) → re-baseline, emit nothing (no double-count)', () => {
  const turns = parseAssistantTurns([asst('opus', u(5, 5))].join('\n')); // only 1 turn now
  const { totalTurns, deltas } = aggregateSince(turns, 9); // cursor claims 9 already logged
  assert.equal(totalTurns, 1);       // re-baseline to current length
  assert.deepEqual(deltas, []);      // do not re-log the shorter file
});

test('integration: per-Stop deltas reproduce the one-shot total — token fields EXACT, cost within rounding tolerance', () => {
  const all = [
    asst('opus', u(100, 50, 1000, 200)),
    asst('opus', u(200, 60, 2000, 0)),
    asst('haiku', u(10, 5)),
    asst('opus', u(30, 15, 500, 0)),
  ];
  const sumTokens = (deltas) => deltas.reduce((a, d) => ({
    input: a.input + d.input, output: a.output + d.output,
    cacheRead: a.cacheRead + d.cacheRead, cacheWrite: a.cacheWrite + d.cacheWrite,
    cost: a.cost + d.cost_usd,
  }), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 });

  const oneShot = sumTokens(aggregateSince(parseAssistantTurns(all.join('\n')), 0).deltas);

  // Simulate three Stops firing as turns accrue: [0..2), [2..3), [3..4)
  let cursor = 0;
  const acc = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
  for (const upto of [2, 3, 4]) {
    const turns = parseAssistantTurns(all.slice(0, upto).join('\n'));
    const { totalTurns, deltas } = aggregateSince(turns, cursor);
    const s = sumTokens(deltas);
    acc.input += s.input; acc.output += s.output;
    acc.cacheRead += s.cacheRead; acc.cacheWrite += s.cacheWrite; acc.cost += s.cost;
    cursor = totalTurns;
  }

  // Token counts are the real no-double-count guarantee → must be EXACTLY equal.
  assert.equal(acc.input, oneShot.input);
  assert.equal(acc.output, oneShot.output);
  assert.equal(acc.cacheRead, oneShot.cacheRead);
  assert.equal(acc.cacheWrite, oneShot.cacheWrite);
  // cost_usd rounds per delta-group per Stop, so splitting across Stops can drift
  // by up to ~(#Stops)×1e-6 USD vs one grouped round — sub-micro-dollar, not a
  // double-count. Assert within tolerance, not exact equality.
  assert.ok(Math.abs(acc.cost - oneShot.cost) < 1e-5, `cost drift ${Math.abs(acc.cost - oneShot.cost)}`);
});

test('parseAssistantTurns: adds ts (epoch ms) only when the record timestamp parses', () => {
  const mk = (extra) => JSON.stringify({ type: 'assistant', ...extra, message: { model: 'claude-opus-4-8', usage: { input_tokens: 1, output_tokens: 1 } } });
  const turns = parseAssistantTurns([
    mk({ timestamp: '2026-10-18T00:00:00.000Z' }),
    mk({ timestamp: 'not a date' }),
    mk({}),
  ].join('\n'));
  assert.equal(turns[0].ts, Date.parse('2026-10-18T00:00:00.000Z'));
  assert.equal('ts' in turns[1], false);
  assert.equal('ts' in turns[2], false);
});

// ── scanSince / the hook itself: reading only what was appended gives the rows a full re-read gives ──
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { spawn, spawnSync } = require('node:child_process');
const { scanSince, seal, intact, tryLock, unlock, runExclusive } = require('./cost-tracker-lib.js');

const HOOK = path.join(__dirname, 'cost-tracker.js');
const LIB = path.join(__dirname, 'cost-tracker-lib.js');
const tmpDir = (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'autopilot-test-cost-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};
const keyed = (id, usage, text = '') => JSON.stringify({
  type: 'assistant', requestId: `req-${id}`, message: { id: `msg-${id}`, model: 'claude-opus-4-8', content: text, usage },
});
const user = (text) => JSON.stringify({ type: 'user', message: { role: 'user', content: text } });
// The reference: read everything, then skip the turns already counted.
const fullRead = (file, count) => aggregateSince(parseAssistantTurns(fs.readFileSync(file, 'utf8')), count);
// Bytes read through fs.readSync while fn runs.
function bytesRead(fn) {
  const real = fs.readSync;
  let bytes = 0;
  fs.readSync = (...a) => { const n = real(...a); bytes += n; return n; };
  try { return { value: fn(), bytes }; } finally { fs.readSync = real; }
}
// The library with one source fragment replaced (negative controls).
function mutatedLib(from, to) {
  const src = fs.readFileSync(LIB, 'utf8');
  assert.equal(src.split(from).length, 2, `mutation target must occur once: ${from}`);
  const m = new Module(LIB, module);
  m.filename = LIB;
  m.paths = module.paths;
  m._compile(src.replace(from, () => to), LIB);
  return m.exports;
}

// One response split over two lines, an id-less line, multi-byte text, and byte cuts inside each of them.
function segmentedTranscript(tag) {
  const lines = [
    user('開始'), keyed(`${tag}1`, u(10, 1, 100, 5), '第一段'), keyed(`${tag}1`, u(10, 9, 100, 5), '第二段'),
    asst('claude-haiku-4-5', u(3, 2)), user('工具輸出'.repeat(50)),
    keyed(`${tag}2`, u(20, 4, 200), '多位元組'), keyed(`${tag}3`, u(30, 5, 300)), keyed(`${tag}2`, u(20, 8, 200)),
    asst('claude-haiku-4-5', u(4, 1)),
  ];
  const bytes = Buffer.from(`${lines.join('\n')}\n`);
  const at = (s) => { const i = bytes.indexOf(s); assert.ok(i > 0, s); return i; };
  const cuts = [
    at('第一段') + 1,                 // inside a multi-byte character
    at('第二段') - 40,                // the response's second line is half written
    at('claude-haiku-4-5'),           // middle of an id-less line
    at('多位元組') + 4,
    at(`msg-${tag}3`),
    bytes.lastIndexOf(`msg-${tag}2`), // between the split response's lines, the second one half written
    bytes.length - 1,                 // everything but the last newline
    bytes.length,
  ];
  assert.deepEqual([...cuts].sort((a, b) => a - b), cuts);
  return { bytes, cuts };
}

test('scanSince: segment by segment equals a full re-read at every cut', (t) => {
  const file = path.join(tmpDir(t), 't.jsonl');
  const { bytes, cuts } = segmentedTranscript('a');
  let saved = null;
  let count = 0;
  for (const cut of cuts) {
    fs.writeFileSync(file, bytes.subarray(0, cut));
    const want = fullRead(file, count);
    const got = scanSince(file, saved, count);
    assert.deepEqual({ totalTurns: got.totalTurns, deltas: got.deltas }, want, `cut ${cut}`);
    saved = JSON.parse(JSON.stringify(got.cursor));
    count = got.totalTurns;
  }
  assert.equal(count, 5);
});

test('scanSince: a second run reads the appended bytes plus the fixed anchors; ignoring the offset is caught', (t) => {
  const file = path.join(tmpDir(t), 't.jsonl');
  fs.writeFileSync(file, `${[asst('claude-opus-4-8', u(1, 1)), user('x'.repeat(200000)), keyed('1', u(1, 1))].join('\n')}\n`);
  const first = scanSince(file, null, 0);
  const added = `${keyed('2', u(2, 2))}\n`;
  fs.appendFileSync(file, added);
  const limit = Buffer.byteLength(added) + 4 * 4096; // two anchors (check, save), each first + last 4096 bytes
  const good = bytesRead(() => scanSince(file, first.cursor, 2));
  assert.equal(good.value.totalTurns, 3);
  assert.ok(good.bytes <= limit, `${good.bytes} > ${limit}`);
  const bad = bytesRead(() => mutatedLib('{ offset: saved.offset, keys:', '{ offset: 0, keys:').scanSince(file, first.cursor, 2));
  assert.ok(bad.bytes > limit, 'control: reading from 0 exceeds the limit');
  assert.notEqual(bad.value.totalTurns, 3, 'control: reading from 0 counts the id-less turn again');
});

test('scanSince: shorter file, new inode, rewritten head, broken or old cursor all fall back to the full read', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 't.jsonl');
  const base = `${[keyed('1', u(1, 1)), user('y'.repeat(100000)), keyed('2', u(2, 2)), keyed('3', u(3, 3))].join('\n')}\n`;
  const reset = () => { fs.writeFileSync(file, base); return scanSince(file, null, 0).cursor; };
  const check = (label, saved, count = 3) => {
    const want = fullRead(file, count);
    const size = fs.statSync(file).size;
    const got = bytesRead(() => scanSince(file, saved, count));
    assert.deepEqual({ totalTurns: got.value.totalTurns, deltas: got.value.deltas }, want, label);
    assert.ok(got.bytes >= size, `${label}: whole file read`);
    return want;
  };
  const more = `${keyed('4', u(4, 4))}\n`;

  let saved = reset();
  fs.writeFileSync(file, `${keyed('9', u(9, 9))}\n`);
  check('shorter', saved);

  saved = reset();
  fs.writeFileSync(path.join(dir, 'next'), base + more);
  fs.renameSync(path.join(dir, 'next'), file);
  assert.equal(check('new inode', saved).deltas[0].turns, 1);

  saved = reset();
  const rewritten = base.replace('msg-1', 'msg-7').replace('req-1', 'req-7');
  assert.equal(rewritten.length, base.length);
  fs.writeFileSync(file, rewritten);
  check('same size, other head', saved);
  fs.appendFileSync(file, more); // grown as well: only the anchor tells
  check('grown, other head', saved);
  const noAnchor = mutatedLib('prefixAnchor(fd, saved.offset) === saved.anchor', 'true');
  assert.ok(bytesRead(() => noAnchor.scanSince(file, saved, 3)).bytes < base.length, 'control: without the anchor check the rewritten file is resumed');

  saved = reset();
  fs.appendFileSync(file, more);
  for (const [label, cursor] of Object.entries({
    'old entry without a position': { size: 1, mtimeMs: 1 },
    'other version': { ...saved, v: 0 },
    'bad offset': { ...saved, offset: '12' },
    'negative offset': { ...saved, offset: -1 },
    'bad keys': { ...saved, keys: saved.keys.slice(1) },
    'keys missing': { ...saved, keys: undefined },
    'other count': { ...saved, turns: 2 },
    'not an object': 'x',
    'null': null,
  })) assert.equal(check(label, cursor).deltas[0].turns, 1, label);
});

// A private HOME, state, runtime dir, ledger and fleet for the real hook. The fake fleet sleeps, so a Stop stays
// between its cursor read and its cursor write for that long.
function hookSandbox(t, fleetSleep = 0) {
  const dir = tmpDir(t);
  for (const d of ['home', 'state', 'run', 't/subagents']) fs.mkdirSync(path.join(dir, d), { recursive: true, mode: 0o700 });
  const fleet = path.join(dir, 'fleet');
  fs.writeFileSync(fleet, `#!/bin/sh\n: > '${dir}/fleet-called'\nsleep ${fleetSleep}\nexit 1\n`, { mode: 0o755 });
  const ledger = path.join(dir, 'costs.jsonl');
  const env = {
    PATH: '/usr/bin:/bin', HOME: path.join(dir, 'home'), XDG_STATE_HOME: path.join(dir, 'state'),
    XDG_RUNTIME_DIR: path.join(dir, 'run'), TMPDIR: dir, FLEET_BIN: fleet, AUTOPILOT_COSTS_FILE: ledger,
  };
  const main = path.join(dir, 't.jsonl');
  const input = JSON.stringify({ session_id: 'ct-unit', transcript_path: main, hook_event_name: 'Stop', cwd: dir });
  const rows = () => (fs.existsSync(ledger) ? fs.readFileSync(ledger, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return {
    dir, env, main, input, rows,
    agent: (id) => path.join(dir, 't', 'subagents', `agent-${id}.jsonl`),
    cursorDir: path.join(dir, 'home', '.claude', 'metrics', '.cursors'),
    stop() {
      const r = spawnSync(process.execPath, [HOOK], { env, input, encoding: 'utf8' });
      assert.equal(r.status, 0);
      assert.equal(r.stderr, '');
    },
    stopAsync: (nodeArgs = [], stdin = input) => new Promise((resolve, reject) => {
      const p = spawn(process.execPath, [...nodeArgs, HOOK], { env, stdio: ['pipe', 'ignore', 'ignore'] });
      p.on('error', reject);
      p.on('exit', resolve);
      p.stdin.end(stdin);
    }),
    // SubagentStop helpers: the payload the way Claude Code sends it (hook_event_name + transcript_path,
    // which may be the main transcript or the ended agent's own file under <main minus .jsonl>/subagents/).
    subInput: (over = {}) => JSON.stringify({ session_id: 'ct-unit', hook_event_name: 'SubagentStop', cwd: dir, transcript_path: main, ...over }),
    substop: (stdin) => {
      const r = spawnSync(process.execPath, [HOOK], { env, input: stdin, encoding: 'utf8' });
      assert.equal(r.status, 0);
      return r;
    },
    // Like stop() but without asserting on stderr (for the cache-read warning cases).
    raw: (stdin = input) => spawnSync(process.execPath, [HOOK], { env, input: stdin, encoding: 'utf8' }),
  };
}
const rowOf = (r) => ({
  agent: r.agent_id || null, model: r.model, input: r.input_tokens, output: r.output_tokens,
  cacheRead: r.cache_read_tokens, cacheWrite: r.cache_write_tokens, turns: r.turns, cost_usd: r.cost_usd,
});

test('hook: main and subagent rows of every Stop equal a full re-read of both files', (t) => {
  const sb = hookSandbox(t);
  const files = [[null, sb.main, segmentedTranscript('m')], ['a1', sb.agent('a1'), segmentedTranscript('s')]];
  const counts = {};
  for (let i = 0; i < files[0][2].cuts.length; i++) {
    const want = [];
    for (const [agent, file, seg] of files) {
      fs.writeFileSync(file, seg.bytes.subarray(0, seg.cuts[i]));
      const agg = fullRead(file, counts[agent] || 0);
      counts[agent] = agg.totalTurns;
      for (const d of agg.deltas) {
        want.push({ agent, model: d.model, input: d.input, output: d.output, cacheRead: d.cacheRead, cacheWrite: d.cacheWrite, turns: d.turns, cost_usd: d.cost_usd });
      }
    }
    const before = sb.rows().length;
    sb.stop();
    // A main transcript without a single complete turn ends the Stop before the subagents are read.
    if (counts.null === 0) { assert.equal(sb.rows().length, before); counts.a1 = 0; continue; }
    assert.deepEqual(sb.rows().slice(before).map(rowOf), want, `stop ${i}`);
  }
  assert.equal(sb.rows().filter((r) => r.agent_id === 'a1').reduce((a, r) => a + r.turns, 0), 5);
  assert.deepEqual(fs.readdirSync(sb.cursorDir).filter((n) => n.startsWith('ct-unit')), ['ct-unit.json'], 'no lock or tmp file left');
  assert.equal(fs.statSync(path.join(sb.cursorDir, 'ct-unit.json')).mode & 0o777, 0o600);
});

test('hook: two Stops at once log each turn once; without the lock they log it twice', async (t) => {
  const turnsAfterRace = async (nodeArgs, sb) => {
    fs.writeFileSync(sb.main, `${keyed('1', u(1, 1))}\n`);
    fs.writeFileSync(sb.agent('a1'), `${keyed('2', u(2, 2))}\n`);
    await Promise.all([sb.stopAsync(nodeArgs), sb.stopAsync(nodeArgs)]);
    return sb.rows().reduce((a, r) => a + r.turns, 0);
  };
  assert.equal(await turnsAfterRace([], hookSandbox(t, 0.5)), 2);
  const open = hookSandbox(t, 0.5);
  const noLock = path.join(open.dir, 'no-lock.js');
  fs.writeFileSync(noLock, "const fs = require('fs'); const { linkSync } = fs;\nfs.linkSync = (a, b) => (b.endsWith('.json.lock') ? undefined : linkSync(a, b));\n");
  assert.equal(await turnsAfterRace(['--require', noLock], open), 4, 'control: the race is really exercised');
});

test('hook: a lock left by a killed Stop is taken over', (t) => {
  const sb = hookSandbox(t);
  fs.writeFileSync(sb.main, `${keyed('1', u(1, 1))}\n`);
  fs.mkdirSync(sb.cursorDir, { recursive: true });
  fs.writeFileSync(path.join(sb.cursorDir, 'ct-unit.json.lock'), String(spawnSync('/bin/true').pid));
  sb.stop();
  assert.equal(sb.rows().length, 1);
});

test('hook: a lock whose pid now belongs to another process is taken over', (t) => {
  const sb = hookSandbox(t);
  fs.writeFileSync(sb.main, `${keyed('1', u(1, 1))}\n`);
  fs.mkdirSync(sb.cursorDir, { recursive: true });
  // This test process is alive, but it did not start at tick 1.
  fs.writeFileSync(path.join(sb.cursorDir, 'ct-unit.json.lock'), `${process.pid} 1`);
  sb.stop();
  assert.equal(sb.rows().length, 1);
});

test('hook: a Stop that finds the lock held does not wait, and the holder logs its turns', async (t) => {
  const sb = hookSandbox(t, 0.6);
  fs.writeFileSync(sb.main, `${keyed('1', u(1, 1))}\n`);
  let done = false;
  const holder = sb.stopAsync().then(() => { done = true; });
  const flag = path.join(sb.dir, 'fleet-called');
  while (!fs.existsSync(flag) && !done) await new Promise((r) => setTimeout(r, 5));
  // The holder has scanned the transcript and waits for the fleet; this is the session's last Stop.
  fs.appendFileSync(sb.main, `${keyed('2', u(2, 2))}\n`);
  await sb.stopAsync();
  assert.equal(done, false, 'the second Stop ended while the holder was still running');
  await holder;
  assert.deepEqual(sb.rows().map((r) => r.input_tokens), [1, 2]);
  assert.deepEqual(fs.readdirSync(sb.cursorDir).filter((n) => n.startsWith('ct-unit')), ['ct-unit.json']);
});

test('hook: the Stop that finds the lock held has another transcript of the session, and that one is logged too', async (t) => {
  const sb = hookSandbox(t, 0.6);
  const moved = path.join(sb.dir, 'moved.jsonl');
  fs.writeFileSync(sb.main, `${keyed('1', u(1, 1))}\n`);
  let done = false;
  const holder = sb.stopAsync().then(() => { done = true; });
  while (!fs.existsSync(path.join(sb.dir, 'fleet-called')) && !done) await new Promise((r) => setTimeout(r, 5));
  fs.writeFileSync(moved, `${keyed('1', u(1, 1))}\n${keyed('2', u(2, 2))}\n`);
  await sb.stopAsync([], JSON.stringify({ ...JSON.parse(sb.input), transcript_path: moved }));
  assert.equal(done, false);
  await holder;
  assert.deepEqual(sb.rows().map((r) => r.input_tokens), [1, 2]);
});

test('runExclusive: no request is lost between marker and lock, and no marker is left without a holder', (t) => {
  const base = path.join(tmpDir(t), 'c.json');
  const request = (file = 't', at = '1') => fs.writeFileSync(`${base}.again.${file}`, JSON.stringify({ session: 's', at, file }));
  const markers = () => fs.readdirSync(path.dirname(base)).filter((n) => n.includes('.again.')).map((n) => path.join(path.dirname(base), n));
  const patched = (name, fn, run) => {
    const real = fs[name];
    fs[name] = (...a) => fn(real, ...a);
    try { return run(); } finally { fs[name] = real; }
  };
  let runs = 0;
  const pass = () => { runs++; };

  // A request that arrives right after the holder unlocked.
  let armed = true;
  patched('unlinkSync', (real, p) => { real(p); if (p === `${base}.lock` && armed) { armed = false; request(); } }, () => runExclusive(base, 's', 't', pass));
  assert.equal(runs, 2);

  // The holder unlocks between the caller's failed try and its marker.
  runs = 0;
  const held = tryLock(`${base}.lock`);
  assert.ok(held);
  const ran = patched('renameSync', (real, a, b) => { if (b.startsWith(`${base}.again.`)) unlock(held); return real(a, b); }, () => runExclusive(base, 's', 't', pass));
  assert.equal(ran, true);
  assert.equal(runs, 1);

  // Held all along: nothing runs, the marker holds only session, time and transcript path.
  runs = 0;
  const other = tryLock(`${base}.lock`);
  assert.equal(runExclusive(base, 's', 't', pass), false);
  assert.equal(runs, 0);
  assert.deepEqual(markers().map((m) => Object.keys(JSON.parse(fs.readFileSync(m, 'utf8')))), [['session', 'at', 'file']]);
  unlock(other);

  // A request during every one of the first five passes: all are served, then lock and markers are gone.
  runExclusive(base, 's', 't', () => { runs++; if (runs <= 5) request(); });
  assert.equal(runs, 6);
  assert.deepEqual(markers(), []);

  // Each transcript is scanned: left over from earlier Stops first, then the caller's own, then those asked for meanwhile.
  const seen = [];
  request('t', '1');
  request('later', '3');
  request('earlier', '2');
  runExclusive(base, 's', 'own', (f) => { seen.push(f); if (f === 'own') { request('x', '5'); request('w', '4'); } });
  assert.deepEqual(seen, ['t', 'earlier', 'later', 'own', 'w', 'x']);
  assert.deepEqual(markers(), []);
  assert.equal(fs.existsSync(`${base}.lock`), false);
});

test('hook: same size and mtime is skipped only for the same inode and an intact cursor of this version', (t) => {
  const before = `${keyed('1', u(1, 1))}\n${keyed('1', u(1, 1))}\n`;
  const after = `${keyed('1', u(1, 1))}\n${keyed('2', u(1, 1))}\n`;
  assert.equal(before.length, after.length);
  const when = new Date(1700000000000);
  const agentTurnsAfter = (change) => {
    const sb = hookSandbox(t);
    const file = sb.agent('a1');
    fs.writeFileSync(sb.main, `${keyed('m', u(1, 1))}\n`);
    fs.writeFileSync(file, before);
    fs.utimesSync(file, when, when);
    sb.stop();
    change(file, path.join(sb.cursorDir, 'ct-unit.json'));
    fs.utimesSync(file, when, when);
    sb.stop();
    return sb.rows().filter((r) => r.agent_id === 'a1').reduce((a, r) => a + r.turns, 0);
  };
  assert.equal(agentTurnsAfter((file) => fs.writeFileSync(file, after)), 1, 'control: same inode and version is skipped');
  assert.equal(agentTurnsAfter((file) => { fs.writeFileSync(`${file}.next`, after); fs.renameSync(`${file}.next`, file); }), 2, 'new inode');
  const withEntry = (edit) => (file, cursorFile) => {
    fs.writeFileSync(file, after);
    const c = JSON.parse(fs.readFileSync(cursorFile, 'utf8'));
    c.agent_files.a1 = edit(c.agent_files.a1);
    fs.writeFileSync(cursorFile, JSON.stringify(c));
  };
  assert.equal(agentTurnsAfter(withEntry((e) => seal({ ...intact(e), v: 0 }))), 2, 'other version');
  assert.equal(agentTurnsAfter(withEntry((e) => ({ ...e, keys: 'x'.repeat(12) }))), 2, 'checksum does not match');
});

test('tryLock: many processes taking over one dead lock, exactly one gets it', async (t) => {
  const dir = tmpDir(t);
  const child = `const fs = require('fs'); const [lib, lock, go] = process.argv.slice(1);
    const { tryLock } = require(lib); fs.writeSync(1, 'r');
    while (!fs.existsSync(go)); fs.writeSync(1, tryLock(lock) ? '1' : '0'); process.stdin.resume();`;
  for (let round = 0; round < 5; round++) {
    const lock = path.join(dir, `l${round}`);
    const go = path.join(dir, `go${round}`);
    fs.writeFileSync(lock, `${process.pid} 1 dead`);
    const procs = Array.from({ length: 8 }, () => {
      const p = spawn(process.execPath, ['-e', child, LIB, lock, go], { stdio: ['pipe', 'pipe', 'inherit'] });
      p.out = '';
      p.stdout.on('data', (d) => { p.out += d; });
      return p;
    });
    const until = async (n) => { while (procs.some((p) => p.out.length < n && p.exitCode === null)) await new Promise((r) => setTimeout(r, 5)); };
    await until(1);
    fs.writeFileSync(go, '');
    await until(2); // every process stays alive until all have tried
    assert.deepEqual(procs.map((p) => p.out).sort(), [...Array(7).fill('r0'), 'r1'], `round ${round}`);
    await Promise.all(procs.map((p) => new Promise((r) => { p.on('exit', r); p.stdin.end(); })));
  }
});

test('tryLock: a slow taker never displaces a newer holder; a dead taker is succeeded', (t) => {
  const dir = tmpDir(t);
  const lock = path.join(dir, 'l');
  const dead = `${process.pid} 1 dead`;
  // Runs meanwhile() after the taker judged the holder dead and before it links its own claim.
  const slowTaker = (meanwhile) => {
    const real = fs.linkSync;
    fs.linkSync = (...a) => { fs.linkSync = real; meanwhile(); return real(...a); };
    try { return tryLock(lock); } finally { fs.linkSync = real; }
  };
  let holder;
  fs.writeFileSync(lock, dead);
  assert.equal(slowTaker(() => { holder = tryLock(lock); }), null, 'another taker was first');
  assert.ok(holder);
  unlock(holder);

  fs.writeFileSync(lock, dead);
  assert.equal(slowTaker(() => { unlock(tryLock(lock)); holder = tryLock(lock); }), null, 'taken over, released and taken again');
  assert.ok(holder);
  assert.equal(tryLock(lock), null);
  unlock(holder);
  assert.deepEqual(fs.readdirSync(dir), []);

  fs.writeFileSync(lock, dead);
  const claim = tryLock(lock);
  fs.writeFileSync(claim[claim.length - 1], `${process.pid} 1 also-dead`);
  const next = tryLock(lock);
  assert.ok(next, 'the taker died while holding');
  assert.equal(tryLock(lock), null);
  unlock(next);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('hook: same size with a new mtime is read whole, main transcript and subagent alike', (t) => {
  // The rewritten line sits outside both anchors, so only size and mtime tell.
  const text = (id) => [user('x'.repeat(9000)), keyed('1', u(1, 1)), keyed(id, u(1, 1)), user('y'.repeat(9000))].join('\n') + '\n';
  assert.equal(text('1').length, text('2').length);
  const sb = hookSandbox(t);
  const files = [sb.main, sb.agent('a1')];
  for (const f of files) { fs.writeFileSync(f, text('1')); fs.utimesSync(f, 1700000000, 1700000000); }
  sb.stop();
  for (const f of files) { fs.writeFileSync(f, text('2')); fs.utimesSync(f, 1700000001, 1700000001); }
  sb.stop();
  assert.deepEqual(sb.rows().map((r) => [r.agent_id || null, r.turns]), [[null, 1], ['a1', 1], [null, 1], ['a1', 1]]);
});

// ── subcost1: SubagentStop books the ended agent's usage immediately ──

test('subcost1: hooks.json wires cost-tracker.js for SubagentStop (red on the base)', () => {
  const hooksJson = JSON.parse(fs.readFileSync(path.join(__dirname, 'hooks.json'), 'utf8'));
  const groups = hooksJson.hooks.SubagentStop || [];
  const entry = groups.flatMap((g) => g.hooks || []).find((h) => /hooks\/cost-tracker\.js/.test(h.command || ''));
  assert.ok(entry, 'SubagentStop must run hooks/cost-tracker.js');
  assert.match(entry.command, /--require=.*proc-preload\.js/, 'same proc-preload form as the Stop entry');
  assert.equal(entry.timeout, 5);
  assert.equal(entry.onFailure, 'continue');
});

test('subcost1: the main never Stops; each of two subagents finishing in turn books its own usage exactly once', (t) => {
  const sb = hookSandbox(t);
  const a = keyed('sa', u(11, 2, 111, 3));
  const b = keyed('sb', u(22, 4, 222, 6));
  fs.writeFileSync(sb.main, `${keyed('m1', u(5, 1, 55))}\n`); // present, but the main never Stops
  fs.writeFileSync(sb.agent('a'), `${a}\n`);
  const r1 = sb.substop(sb.subInput({ transcript_path: sb.agent('a') }));
  assert.equal(r1.stderr, '');
  let rows = sb.rows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].agent_id, 'a');
  assert.equal(rows[0].sidechain, true);
  assert.equal(rows[0].input_tokens, 11);
  assert.equal(rows[0].output_tokens, 2);
  assert.equal(rows[0].cache_read_tokens, 111);
  assert.equal(rows[0].cache_write_tokens, 3);
  assert.equal(rows[0].cost_usd, costOf({ model: 'claude-opus-4-8', input: 11, output: 2, cacheRead: 111, cacheWrite: 3 }));
  // B's file appears when B finishes; its stop books exactly B's usage, no re-booking of A.
  fs.writeFileSync(sb.agent('b'), `${b}\n`);
  const r2 = sb.substop(sb.subInput({ transcript_path: sb.agent('b') }));
  assert.equal(r2.stderr, '');
  rows = sb.rows();
  assert.equal(rows.length, 2);
  assert.equal(rows[1].agent_id, 'b');
  assert.equal(rows[1].input_tokens, 22);
  // The main's turns stay with the mainline: no unattributed rows until the main Stops.
  assert.ok(rows.every((x) => x.agent_id));
});

test('subcost1: after the subagent stops, the main Stop books the main turns; nothing is double-counted, a second Stop adds nothing', (t) => {
  const sb = hookSandbox(t);
  const a = keyed('sa', u(11, 2, 111, 3));
  const b = keyed('sb', u(22, 4, 222, 6));
  fs.writeFileSync(sb.main, `${keyed('m1', u(5, 1, 55))}\n`);
  fs.writeFileSync(sb.agent('a'), `${a}\n`);
  sb.substop(sb.subInput({ transcript_path: sb.agent('a') }));
  fs.writeFileSync(sb.agent('b'), `${b}\n`);
  sb.substop(sb.subInput({ transcript_path: sb.agent('b') }));
  fs.appendFileSync(sb.main, `${keyed('m2', u(30, 6, 333, 9))}\n`);
  sb.stop();
  let rows = sb.rows();
  // Per-item sum: A and B from the two SubagentStops, the main turns from the Stop (grouped by model).
  assert.deepEqual(rows.map((r) => r.agent_id || null), ['a', 'b', null]);
  assert.equal(rows.reduce((s, r) => s + r.turns, 0), 4);
  assert.equal(rows.reduce((s, r) => s + r.input_tokens, 0), 5 + 11 + 22 + 30);
  assert.equal(rows.reduce((s, r) => s + r.cache_read_tokens, 0), 55 + 111 + 222 + 333);
  const n = rows.length;
  sb.stop();
  assert.equal(sb.rows().length, n, 'a second Stop adds nothing');
  // The total equals a one-shot full re-read of all three files, split over the real event order.
  const oneShot = [sb.main, sb.agent('a'), sb.agent('b')].reduce((s, f) => {
    const agg = aggregateSince(parseAssistantTurns(fs.readFileSync(f, 'utf8')), 0);
    return s + agg.deltas.reduce((x, d) => x + d.input, 0);
  }, 0);
  assert.equal(rows.reduce((s, r) => s + r.input_tokens, 0), oneShot);
});

test('subcost1: two SubagentStops running at once double-count nothing and drop nothing (final total checked)', async (t) => {
  const sb = hookSandbox(t, 0.5);
  const a = keyed('sa', u(11, 2, 111, 3));
  const b = keyed('sb', u(22, 4, 222, 6));
  fs.writeFileSync(sb.main, `${keyed('m1', u(5, 1, 55))}\n`);
  fs.writeFileSync(sb.agent('a'), `${a}\n`);
  fs.writeFileSync(sb.agent('b'), `${b}\n`);
  const stdinA = sb.subInput({ transcript_path: sb.agent('a') });
  const stdinB = sb.subInput({ transcript_path: sb.agent('b') });
  await Promise.all([sb.stopAsync([], stdinA), sb.stopAsync([], stdinB)]);
  let rows = sb.rows();
  assert.equal(rows.reduce((s, r) => s + r.turns, 0), 2);
  assert.equal(rows.reduce((s, r) => s + r.input_tokens, 0), 33);
  assert.deepEqual(rows.map((r) => r.agent_id).sort(), ['a', 'b']);
  // A late third stop adds nothing: whatever the race left was picked up, not re-added.
  sb.substop(sb.subInput({ transcript_path: sb.agent('b') }));
  rows = sb.rows();
  assert.equal(rows.reduce((s, r) => s + r.input_tokens, 0), 33);
  assert.equal(rows.reduce((s, r) => s + r.turns, 0), 2);
});

test('subcost1: a SubagentStop whose subagent path has no mainline transcript writes nothing', (t) => {
  const sb = hookSandbox(t);
  const orphanDir = path.join(sb.dir, 'orphan.jsonl', 'subagents');
  fs.mkdirSync(orphanDir, { recursive: true });
  const orphan = path.join(orphanDir, 'agent-x.jsonl');
  fs.writeFileSync(orphan, `${keyed('sx', u(10, 1, 100))}\n`);
  const r = sb.substop(sb.subInput({ transcript_path: orphan }));
  assert.equal(r.stderr, '');
  assert.equal(sb.rows().length, 0);
  assert.ok(!fs.existsSync(path.join(sb.cursorDir, 'ct-unit.json')), 'no cursor is written');
});

test('subcost1: SubagentStop prints no cache-read warning and moves no cache_read_warned; the next Stop does', (t) => {
  const sb = hookSandbox(t);
  sb.env.AUTOPILOT_COST_TRACKER_CACHE_READ_WARN = '1000000';
  const cursorFile = path.join(sb.cursorDir, 'ct-unit.json');
  // A main turn under the threshold, booked by an ordinary Stop (quiet).
  fs.writeFileSync(sb.main, `${keyed('m1', u(5, 1, 100))}\n`);
  let r = sb.raw();
  assert.equal(r.status, 0);
  assert.equal(r.stderr, '');
  // The subagent's cumulative read crosses the threshold: its stop books it, stays quiet, moves no threshold.
  fs.writeFileSync(sb.agent('a'), `${keyed('sa', u(11, 2, 5000000, 3))}\n`);
  r = sb.substop(sb.subInput({ transcript_path: sb.agent('a') }));
  assert.equal(r.stderr, '', 'SubagentStop prints no warning');
  const cursorMid = JSON.parse(fs.readFileSync(cursorFile, 'utf8'));
  assert.equal(cursorMid.cache_read_warned, undefined, 'the warned threshold is left for the next Stop');
  // The next Stop (a new main turn) warns as usual and records the doubled threshold.
  fs.appendFileSync(sb.main, `${keyed('m2', u(30, 6, 50))}\n`);
  r = sb.raw();
  assert.equal(r.status, 0);
  assert.match(r.stderr, /cost-tracker: session ct-unit has read 5,000,150 cache tokens/);
  const cursorAfter = JSON.parse(fs.readFileSync(cursorFile, 'utf8'));
  assert.equal(cursorAfter.cache_read_warned, 4000000, 'warned at the threshold, doubled while the sum keeps passing');
});

test('subcost1: an unfinished final line of the subagent file is not counted this time; the next stop picks it up once', (t) => {
  const sb = hookSandbox(t);
  fs.writeFileSync(sb.main, `${keyed('m1', u(5, 1, 55))}\n`);
  const l1 = keyed('sa1', u(10, 1, 100));
  const l2 = keyed('sa2', u(20, 2, 200));
  const cut = l2.length - 12;
  fs.writeFileSync(sb.agent('a'), `${l1}\n${l2.slice(0, cut)}`); // last line half written, no trailing newline
  sb.substop(sb.subInput({ transcript_path: sb.agent('a') }));
  let rows = sb.rows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].input_tokens, 10, 'the unfinished line is not counted yet');
  fs.appendFileSync(sb.agent('a'), `${l2.slice(cut)}\n`);
  sb.substop(sb.subInput({ transcript_path: sb.agent('a') }));
  rows = sb.rows();
  assert.equal(rows.length, 2);
  assert.equal(rows[1].input_tokens, 20, 'the completed line is picked up');
  assert.equal(rows.reduce((s, x) => s + x.turns, 0), 2, 'and exactly once');
});
