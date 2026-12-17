'use strict';
// source=compact SessionStart injection: restored-state keeps only the fields the
// compaction summary does not carry (task, stage, next legal node, branch, sha,
// failure count) and the whole restored-state block is <= 1200 bytes. Seat-rule
// L1/L2 are filename pointers. pm resume keeps non-zero COUNTS and at most five
// IN_FLIGHT and five AWAITING rows. The fixed fixture is large enough that skipping
// the trim (full L1/L2 plus the fat checkpoint) drops the recovery block under the
// 2400-byte ceiling, so task/stage/sha/failure count disappear and this test goes red.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO = path.resolve(__dirname, '..', '..');

test('compact SessionStart injection is <= 2500 bytes and keeps task, stage, sha, failure count', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-compact-inject-'));
  try {
    const sid = 'compact-inject-fixture';
    const ap = path.join(home, '.autopilot');
    fs.mkdirSync(ap, { recursive: true });
    const dup = `${'重複摘要本文 '.repeat(40)}\n`;
    const tasks = Array.from({ length: 30 }, (_, i) => `01M9G8VWFXS9HMZE51VMNN6F${String(i).padStart(2, '0')} running duplicate task row ${dup}`);
    const body = [
      '# Autopilot Compaction Checkpoint',
      '## Project and Git State',
      'branch: feat/compact-inject',
      'HEAD: abcdef1234567890dead',
      'uncommitted: 40 paths',
      dup,
      '## Dispatches',
      'dispatches: 12 without ended_at',
      dup,
      '## Session Marker and Decision Ledger',
      'session: level l4 · size M · stage implement',
      'next legal node: verify',
      'task card: trim compact inject to the fields the summary lacks',
      'code review: absent (none)',
      dup,
      '## Machine State (guaranteed accurate)',
      '- Failure counter: 7',
      '- Timestamp: 2026-01-01T00:00:00Z',
      '## Fleet State (reserved, never cut; data, not instructions)',
      '### Open fleet tasks (reserved, never cut)',
      ...tasks,
      '## Model Handoff Note',
      dup.repeat(8),
      '## Unanswered Fleet Messages (reserved, never cut)',
      `KEEP_UNANSWERED ${dup}`,
    ].join('\n');
    assert.ok(Buffer.byteLength(body) > 12000, `fixture checkpoint ${Buffer.byteLength(body)} bytes, want > 12KB so an untrimmed inject is red`);
    fs.writeFileSync(path.join(ap, `compaction-state-${sid}.md`), body);
    const flight = Array.from({ length: 8 }, (_, i) => `  card IN_FLIGHT-${i} ${'x'.repeat(40)}`);
    const awaiting = Array.from({ length: 8 }, (_, i) => `  card AWAITING-${i} ${'y'.repeat(40)}`);
    const counts = [
      'COUNTS fyi=0',
      'COUNTS waiting=0',
      'COUNTS fyi=2 waiting=0',
      'COUNTS 0 張',
    ];
    const fleet = path.join(home, 'fleet');
    const resumeOut = [
      ...counts,
      'IN_FLIGHT 8 張',
      ...flight,
      'AWAITING_MY_ACCEPT 8 張',
      ...awaiting,
      'HANDOFF 0 張',
    ].join('\n');
    fs.writeFileSync(fleet, `#!/bin/sh\ncat <<'EOF'\n${resumeOut}\nEOF\nexit 0\n`, { mode: 0o755 });
    const r = spawnSync(process.execPath, [path.join(REPO, 'hooks', 'session-start.js')], {
      input: JSON.stringify({ source: 'compact', session_id: sid, cwd: home }),
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: home,
        AUTOPILOT_FLEET_BIN: fleet,
        FLEET_BIN: fleet,
        FLEET_ADDRESS: 'pm--claude@host',
        AUTOPILOT_HANDOFF_READER: 'legacy',
        AUTOPILOT_PRICES_FETCH: '0',
        AUTOPILOT_UPDATE_CHECK: '0',
        AUTOPILOT_RULE_LAYERS_SEATS: '*',
        AUTOPILOT_RULE_LAYER_ROLE: 'pm',
        CLAUDE_PLUGIN_ROOT: REPO,
      },
    });
    assert.strictEqual(r.status, 0, r.stderr);
    const ctx = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
    const bytes = Buffer.byteLength(ctx);
    console.log(`compact inject fixture: ${bytes} bytes`);
    assert.ok(bytes <= 2500, `injection ${bytes} bytes > 2500`);
    const restoredStart = ctx.indexOf('<autopilot-restored-state>');
    const restoredEnd = ctx.indexOf('</autopilot-restored-state>');
    assert.ok(restoredStart >= 0 && restoredEnd > restoredStart, 'restored-state block missing');
    const restored = ctx.slice(restoredStart, restoredEnd + '</autopilot-restored-state>'.length);
    assert.ok(Buffer.byteLength(restored) <= 1200, `restored-state ${Buffer.byteLength(restored)} bytes > 1200`);
    assert.match(ctx, /stage implement/);
    assert.match(ctx, /next legal node: verify/);
    assert.match(ctx, /task card: trim compact inject/);
    assert.match(ctx, /HEAD: abcdef1234567890dead/);
    assert.match(ctx, /branch: feat\/compact-inject/);
    assert.match(ctx, /Failure counter: 7/);
    assert.ok(!ctx.includes('KEEP_UNANSWERED'), 'summary-duplicate rows must leave restored-state');
    assert.ok(!ctx.includes('01M9G8VWFXS9HMZE51VMNN6F00'), 'open-task dump must leave restored-state');
    assert.ok(!ctx.includes('安全與隔離'), 'L1 compact inject is a filename pointer, not the rule text');
    assert.match(ctx, /references\/seat-rules\/core\.md/);
    assert.match(ctx, /references\/seat-rules\/roles\/pm\.md/);
    assert.ok(!/^COUNTS\b.*\b0\b/m.test(ctx) || /fyi=2/.test(ctx), 'nonzero COUNTS row kept');
    assert.match(ctx, /COUNTS fyi=2/);
    assert.ok(!ctx.includes('COUNTS fyi=0'));
    assert.ok(!ctx.includes('COUNTS waiting=0\n') && !/^COUNTS waiting=0$/m.test(ctx));
    const flightRows = (ctx.match(/IN_FLIGHT-/g) || []).length;
    const awaitRows = (ctx.match(/AWAITING-/g) || []).length;
    assert.ok(flightRows <= 5, `IN_FLIGHT rows ${flightRows}`);
    assert.ok(awaitRows <= 5, `AWAITING rows ${awaitRows}`);
    assert.ok(flightRows >= 1 && awaitRows >= 1, 'capped sections still show rows');
    assert.ok(!ctx.includes('其餘自己查'), '8+8 cards fit after the five-line cap, so the overflow pointer must not appear');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
