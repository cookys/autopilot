'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.resolve(__dirname, '../scripts/compaction-cost.js');

function assistantLine(model, input, cacheRead, cacheCreate, extraContent) {
  const obj = {
    type: 'assistant',
    timestamp: '2026-12-10T00:00:00Z',
    message: {
      model,
      usage: {
        input_tokens: input,
        cache_read_input_tokens: cacheRead,
        cache_creation_input_tokens: cacheCreate,
        output_tokens: 50,
      },
    },
  };
  if (extraContent !== undefined) {
    obj.message.content = extraContent;
  }
  return JSON.stringify(obj);
}

function boundaryLine() {
  return JSON.stringify({
    type: 'system',
    subtype: 'compact_boundary',
    timestamp: '2026-12-10T00:01:00Z',
  });
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'compaction-cost-test-'));

try {
  // 1. Known numbers:
  // Event 1 (model-a): before = 5 * 100 = 500; after = 5 * 200 = 1000 => cost = 500
  // Event 2 (model-b): before = 5 * 100 = 500; after = 5 * 400 = 2000 => cost = 1500
  // Event 3 (model-a): before = 5 * 100 = 500; after = 5 * 160 = 800 => cost = 300
  // Sorted costs: [300, 500, 1500] => median = 500, p25 = 400, p75 = 1000
  // byModel: model-a = 400 (median of [300, 500]), model-b = 1500
  const dir1 = path.join(tmp, 'known');
  fs.mkdirSync(dir1);

  const secretSentinel = 'SECRET_TRANSCRIPT_CONTENT_DO_NOT_LEAK_98765';
  fs.writeFileSync(
    path.join(dir1, 'a.jsonl'),
    [
      ...Array(5).fill(assistantLine('model-a', 50, 30, 20, secretSentinel)),
      boundaryLine(),
      ...Array(5).fill(assistantLine('model-a', 100, 60, 40, secretSentinel)),
    ].join('\n')
  );

  fs.writeFileSync(
    path.join(dir1, 'b.jsonl'),
    [
      ...Array(5).fill(assistantLine('model-b', 50, 30, 20)),
      boundaryLine(),
      ...Array(5).fill(assistantLine('model-b', 200, 100, 100)),
    ].join('\n')
  );

  fs.writeFileSync(
    path.join(dir1, 'c.jsonl'),
    [
      ...Array(5).fill(assistantLine('model-a', 50, 30, 20)),
      boundaryLine(),
      ...Array(5).fill(assistantLine('model-a', 80, 40, 40)),
    ].join('\n')
  );

  // 2. Event with <5 turns on either side is skipped
  fs.writeFileSync(
    path.join(dir1, 'skipped.jsonl'),
    [
      ...Array(4).fill(assistantLine('model-a', 10, 0, 0)),
      boundaryLine(),
      ...Array(5).fill(assistantLine('model-a', 20, 0, 0)),
    ].join('\n')
  );

  // Nested dir should be ignored without --recursive
  const subDir = path.join(dir1, 'nested');
  fs.mkdirSync(subDir);
  fs.writeFileSync(
    path.join(subDir, 'd.jsonl'),
    [
      ...Array(5).fill(assistantLine('model-c', 10, 0, 0)),
      boundaryLine(),
      ...Array(5).fill(assistantLine('model-c', 50, 0, 0)),
    ].join('\n')
  );

  const resJson = spawnSync(process.execPath, [SCRIPT, '--dir', dir1, '--json'], { encoding: 'utf8' });
  assert.strictEqual(resJson.status, 0, `stderr: ${resJson.stderr}`);
  const parsed = JSON.parse(resJson.stdout);
  assert.strictEqual(parsed.events, 3);
  assert.strictEqual(parsed.skipped, 1);
  assert.strictEqual(parsed.median, 500);
  assert.strictEqual(parsed.p25, 400);
  assert.strictEqual(parsed.p75, 1000);
  assert.deepStrictEqual(parsed.byModel, { 'model-a': 400, 'model-b': 1500 });

  // 3. Privacy: secretSentinel and file names must NEVER appear in output
  assert.strictEqual(resJson.stdout.includes(secretSentinel), false);
  assert.strictEqual(resJson.stdout.includes('a.jsonl'), false);

  const resHuman = spawnSync(process.execPath, [SCRIPT, '--dir', dir1], { encoding: 'utf8' });
  assert.strictEqual(resHuman.status, 0, `stderr: ${resHuman.stderr}`);
  assert.strictEqual(resHuman.stdout.includes(secretSentinel), false);
  assert.strictEqual(resHuman.stdout.includes('a.jsonl'), false);
  assert.ok(resHuman.stdout.includes('events: 3'));
  assert.ok(resHuman.stdout.includes('skipped: 1'));
  assert.ok(resHuman.stdout.includes('median: 500'));

  // Negative control: a version that echoes content would be caught red
  const leakyOutput = `events: 3\n${secretSentinel}\n`;
  assert.throws(() => {
    assert.strictEqual(leakyOutput.includes(secretSentinel), false);
  }, /AssertionError/);

  // 4. --recursive includes nested/d.jsonl
  const resRec = spawnSync(process.execPath, [SCRIPT, '--dir', dir1, '--recursive', '--json'], { encoding: 'utf8' });
  assert.strictEqual(resRec.status, 0);
  const parsedRec = JSON.parse(resRec.stdout);
  assert.strictEqual(parsedRec.events, 4);
  assert.strictEqual(parsedRec.byModel['model-c'], 200);

  // 5. Two compactions with only 2 assistant turns between them: both skipped.
  // Enough turns outside the pair so a scan that crosses the neighbor boundary would count both.
  const dirGap = path.join(tmp, 'gap2');
  fs.mkdirSync(dirGap);
  fs.writeFileSync(
    path.join(dirGap, 'gap.jsonl'),
    [
      ...Array(5).fill(assistantLine('model-a', 50, 30, 20)),
      boundaryLine(),
      ...Array(2).fill(assistantLine('model-a', 100, 60, 40)),
      boundaryLine(),
      ...Array(5).fill(assistantLine('model-a', 80, 40, 40)),
    ].join('\n')
  );
  const resGap = spawnSync(process.execPath, [SCRIPT, '--dir', dirGap, '--json'], { encoding: 'utf8' });
  assert.strictEqual(resGap.status, 0, `stderr: ${resGap.stderr}`);
  const parsedGap = JSON.parse(resGap.stdout);
  assert.strictEqual(parsedGap.events, 0);
  assert.strictEqual(parsedGap.skipped, 2);

  // 6. Consecutive boundaries (0 assistant turns between): both skipped.
  const dirAdj = path.join(tmp, 'adjacent');
  fs.mkdirSync(dirAdj);
  fs.writeFileSync(
    path.join(dirAdj, 'adjacent.jsonl'),
    [
      ...Array(5).fill(assistantLine('model-b', 50, 30, 20)),
      boundaryLine(),
      boundaryLine(),
      ...Array(5).fill(assistantLine('model-b', 200, 100, 100)),
    ].join('\n')
  );
  const resAdj = spawnSync(process.execPath, [SCRIPT, '--dir', dirAdj, '--json'], { encoding: 'utf8' });
  assert.strictEqual(resAdj.status, 0, `stderr: ${resAdj.stderr}`);
  const parsedAdj = JSON.parse(resAdj.stdout);
  assert.strictEqual(parsedAdj.events, 0);
  assert.strictEqual(parsedAdj.skipped, 2);

  // 7. Multi-block file: a line ends exactly on a 1MB boundary, a longer line
  // spans the next block, and a non-JSON line spans another block. Counts match
  // a whole-file read of the same records (one event, cost 500).
  const CHUNK = 1024 * 1024;
  const dirBig = path.join(tmp, 'multiblock');
  fs.mkdirSync(dirBig);
  const bigPath = path.join(dirBig, 'span.jsonl');
  const bigFd = fs.openSync(bigPath, 'w');
  const writeChunk = (text) => fs.writeSync(bigFd, text);
  const exactHead = '{"type":"user","pad":"';
  const exactTail = '"}\n';
  const exactBody = CHUNK - Buffer.byteLength(exactHead) - Buffer.byteLength(exactTail);
  assert.ok(exactBody > 0);
  writeChunk(exactHead + 'e'.repeat(exactBody) + exactTail);
  assert.strictEqual(fs.statSync(bigPath).size, CHUNK);
  writeChunk('{"type":"user","pad":"' + 's'.repeat(CHUNK + 64) + '"}\n');
  writeChunk(
    [
      ...Array(5).fill(assistantLine('model-a', 50, 30, 20)),
      boundaryLine(),
      ...Array(5).fill(assistantLine('model-a', 100, 60, 40)),
    ].join('\n') + '\n'
  );
  writeChunk('{"broken":' + 'z'.repeat(CHUNK + 32) + '\n');
  writeChunk('{"type":"user"}\n');
  fs.closeSync(bigFd);
  assert.ok(fs.statSync(bigPath).size > 3 * CHUNK);

  const resBig = spawnSync(process.execPath, [SCRIPT, '--dir', dirBig, '--json'], { encoding: 'utf8' });
  assert.strictEqual(resBig.status, 0, `stderr: ${resBig.stderr}`);
  const parsedBig = JSON.parse(resBig.stdout);
  assert.strictEqual(parsedBig.events, 1);
  assert.strictEqual(parsedBig.skipped, 0);
  assert.strictEqual(parsedBig.median, 500);
  assert.strictEqual(parsedBig.p25, 500);
  assert.strictEqual(parsedBig.p75, 500);
  assert.deepStrictEqual(parsedBig.byModel, { 'model-a': 500 });

  // Constant windows: preSize 100, postBase values 200/400/160, growth 0.
  assert.strictEqual(parsed.preSizeMedian, 100);
  assert.strictEqual(parsed.postBaseMedian, 200);
  assert.strictEqual(parsed.growthMedian, 0);
  assert.strictEqual(parsed.syntheticExcluded, 0);
  assert.strictEqual(Object.hasOwn(parsed, 'curve'), false);
  assert.ok(resHuman.stdout.includes('preSizeMedian: 100'));
  assert.ok(resHuman.stdout.includes('postBaseMedian: 200'));
  assert.ok(resHuman.stdout.includes('growthMedian: 0'));
  assert.ok(resHuman.stdout.includes('syntheticExcluded: 0'));

  // g = 0 => --curve emits null and names insufficient_growth. No filenames or content.
  const resFlatZero = spawnSync(process.execPath, [SCRIPT, '--dir', dir1, '--json', '--curve'], { encoding: 'utf8' });
  assert.strictEqual(resFlatZero.status, 0, `stderr: ${resFlatZero.stderr}`);
  const zeroCurve = JSON.parse(resFlatZero.stdout);
  assert.strictEqual(zeroCurve.curve, null);
  assert.strictEqual(zeroCurve.note, 'insufficient_growth');
  assert.strictEqual(resFlatZero.stdout.includes(secretSentinel), false);
  assert.strictEqual(resFlatZero.stdout.includes('a.jsonl'), false);

  // f(T) = (B+T)/2 + g*T/(T-B). Minimum at T* = B + sqrt(2gB), snapped to the 10_000 grid.
  function perTurnCost(T, B, g) {
    return (B + T) / 2 + (g * T) / (T - B);
  }
  function expectCurve(B, g) {
    const curve = [];
    for (let T = 150000; T <= 450000; T += 10000) {
      if (T <= B) continue;
      curve.push({ T, perTurn: perTurnCost(T, B, g) });
    }
    let minIdx = 0;
    for (let i = 1; i < curve.length; i++) {
      if (curve[i].perTurn < curve[minIdx].perTurn) minIdx = i;
    }
    const minPerTurn = curve[minIdx].perTurn;
    const limit = minPerTurn * 1.05;
    let from = minIdx;
    let to = minIdx;
    while (from > 0 && curve[from - 1].perTurn <= limit) from--;
    while (to + 1 < curve.length && curve[to + 1].perTurn <= limit) to++;
    const left = perTurnCost(283000, B, g);
    const right = perTurnCost(400000, B, g);
    const gap = Math.abs(right - left) / Math.min(left, right);
    const tStar = B + Math.sqrt(2 * g * B);
    const nearest = 150000 + Math.round((tStar - 150000) / 10000) * 10000;
    return {
      curve,
      minT: curve[minIdx].T,
      minPerTurn,
      flat: { from: curve[from].T, to: curve[to].T },
      gap283to400: gap,
      verdict: gap < 0.05 ? '差不多，維持現值' : '有差',
      nearest,
    };
  }

  // Rising toward the boundary so a reversed growth formula clamps to 0.
  // Chronological pre inputs differ by g; post inputs are B.
  // "<synthetic>" sits inside both windows and must not take a slot.
  // A second file has only 4 real pre turns plus one synthetic: that event stays skipped.
  function ramp(base, step, n) {
    const values = [];
    for (let i = 0; i < n; i++) values.push(base + step * i);
    return values;
  }
  function writeCurveDir(name, B, g, withSynthetic) {
    const dir = path.join(tmp, name);
    fs.mkdirSync(dir);
    const pre = ramp(1000, g, 5);
    const post = Array(5).fill(B);
    const preLines = pre.map((v) => assistantLine('model-a', v, 0, 0));
    const postLines = post.map((v) => assistantLine('model-a', v, 0, 0));
    if (withSynthetic) {
      preLines.splice(1, 0, assistantLine('<synthetic>', 999999, 0, 0));
      preLines.splice(5, 0, assistantLine('<synthetic>', 1, 0, 0));
      postLines.splice(1, 0, assistantLine('<synthetic>', 500000, 0, 0));
    }
    fs.writeFileSync(
      path.join(dir, 'curve.jsonl'),
      [...preLines, boundaryLine(), ...postLines].join('\n')
    );
    if (withSynthetic) {
      fs.writeFileSync(
        path.join(dir, 'short.jsonl'),
        [
          ...Array(4).fill(assistantLine('model-a', 10, 0, 0)),
          assistantLine('<synthetic>', 10, 0, 0),
          boundaryLine(),
          ...Array(5).fill(assistantLine('model-a', 10, 0, 0)),
        ].join('\n')
      );
    }
    return dir;
  }

  // B=80000, g=250000 => T* = 280000 on a grid point; gap(283k, 400k) < 0.05.
  const flatDir = writeCurveDir('curve-flat', 80000, 250000, true);
  const flatExpect = expectCurve(80000, 250000);
  assert.strictEqual(flatExpect.nearest, 280000);
  assert.strictEqual(flatExpect.verdict, '差不多，維持現值');
  const resFlat = spawnSync(process.execPath, [SCRIPT, '--dir', flatDir, '--json', '--curve'], { encoding: 'utf8' });
  assert.strictEqual(resFlat.status, 0, `stderr: ${resFlat.stderr}`);
  const flat = JSON.parse(resFlat.stdout);
  assert.strictEqual(flat.events, 1);
  assert.strictEqual(flat.skipped, 1);
  assert.strictEqual(flat.syntheticExcluded, 4);
  assert.strictEqual(flat.preSizeMedian, 501000);
  assert.strictEqual(flat.postBaseMedian, 80000);
  assert.strictEqual(flat.growthMedian, 250000);
  assert.strictEqual(flat.minT, flatExpect.minT);
  assert.strictEqual(flat.minPerTurn, flatExpect.minPerTurn);
  assert.deepStrictEqual(flat.flat, flatExpect.flat);
  assert.strictEqual(flat.gap283to400, flatExpect.gap283to400);
  assert.strictEqual(flat.verdict, flatExpect.verdict);
  assert.strictEqual(flat.curve.length, flatExpect.curve.length);
  assert.strictEqual(flat.curve[0].T, 150000);
  assert.strictEqual(flat.curve[flat.curve.length - 1].T, 450000);
  assert.ok(Math.abs(flat.curve.find((p) => p.T === 280000).perTurn - 530000) < 1e-6);
  assert.strictEqual(resFlat.stdout.includes('curve.jsonl'), false);
  assert.strictEqual(resFlat.stdout.includes('999999'), false);

  // B=40000, g=245000 => T* = 180000; gap >= 0.05 => 有差.
  const gapDir = writeCurveDir('curve-gap', 40000, 245000, false);
  const gapExpect = expectCurve(40000, 245000);
  assert.strictEqual(gapExpect.nearest, 180000);
  assert.strictEqual(gapExpect.verdict, '有差');
  const resGapCurve = spawnSync(process.execPath, [SCRIPT, '--dir', gapDir, '--json', '--curve'], { encoding: 'utf8' });
  assert.strictEqual(resGapCurve.status, 0, `stderr: ${resGapCurve.stderr}`);
  const gapCurve = JSON.parse(resGapCurve.stdout);
  assert.strictEqual(gapCurve.events, 1);
  assert.strictEqual(gapCurve.syntheticExcluded, 0);
  assert.strictEqual(gapCurve.postBaseMedian, 40000);
  assert.strictEqual(gapCurve.growthMedian, 245000);
  assert.strictEqual(gapCurve.minT, gapExpect.minT);
  assert.deepStrictEqual(gapCurve.flat, gapExpect.flat);
  assert.strictEqual(gapCurve.verdict, '有差');
  assert.ok(gapCurve.gap283to400 >= 0.05);

  // B at or above 283k: perTurnCost(283k) would divide by zero or go negative.
  const { buildCurve: bc } = require(path.join(__dirname, '..', 'scripts', 'compaction-cost.js'));
  for (const B of [283000, 300000, 400000]) {
    const r = bc(B, 1000);
    assert.strictEqual(r.gap283to400, null, `B=${B} gap must be null`);
    assert.strictEqual(r.verdict, 'insufficient_base', `B=${B}`);
    assert.ok(r.curve.every((pt) => Number.isFinite(pt.perTurn) && pt.T > B));
  }

  console.log('PASS: all compaction-cost tests passed');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
