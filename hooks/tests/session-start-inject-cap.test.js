'use strict';
// SessionStart injection caps (Fleet-Task 01M9JGGC86QZG68P7YXQS9DZ87): every additionalContext stays within the
// 2400-byte budget on all four sources, the rolling-input block comes back ONLY after a clear and within 800 bytes,
// and the compact handoff 模型段 is capped at 1200 bytes with the cut note. Sandbox HOME + mktemp dirs only, never
// the live state. Each cut has a negative control: reverting it turns the matching assertion red.
//   - rolling clear-only gate + 800-B cap: a neutered copy of hooks/session-start.js (the gate) and a mutated
//     hooks/lib/rolling-input.js (the cap constant).
//   - 1200-B model cap: a mutated scripts/lib/compaction-handoff.js (INJECT_NOTE_CAP_BYTES).
//   - fitCompactBytes: a neutered copy of hooks/session-start.js.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO = path.resolve(__dirname, '..', '..');
const SEAT = 'worker--claude';
const ADDR = `ns/crt/${SEAT}`;
const SESSION = 'injcap-sess';
const ROLLING_TAG = '<autopilot-rolling-input>';
const CAP_NOTE = '[模型段已截';
const STEP30 = '合成場景合成第30步';

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'injcap-'));
  const home = path.join(root, 'home');
  const cwd = path.join(root, 'cwd');
  const tmp = path.join(root, 'tmp');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(tmp, { recursive: true });
  return { root, home, cwd, tmp };
}

// A fleet stub: `pm resume` answers with a small IN_FLIGHT section, everything else exits 0 quietly.
function fleetStub(home, binName = 'fleet') {
  const bin = path.join(home, binName);
  fs.writeFileSync(bin, '#!/bin/sh\ncase "$*" in *resume*) printf "IN_FLIGHT 1 張\\n01M9JGGC86QZG68P7YXQS9DZ87 合成單在途\\n";; *) exit 0;; esac\n', { mode: 0o755 });
  return bin;
}

// Seed the seat's rolling file: 40 human prompt sentences, each long enough that 800 bytes cannot hold them all.
function seedRolling(sb) {
  const dir = path.join(sb.home, '.autopilot', 'rolling');
  fs.mkdirSync(dir, { recursive: true });
  const rows = [];
  for (let i = 1; i <= 40; i++) {
    rows.push({ ts: Date.now() - (41 - i) * 60000, text: `第${i}句：這是要帶回脈絡的操作員原話內容補述${'字'.repeat(40)}` });
  }
  fs.writeFileSync(path.join(dir, `${SEAT}.jsonl`), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

// The seeded note body: 30 steps, well over the 1200-B cap. Shared by the store file and the state file.
function seededNoteLines() {
  const noteLines = ['### next_steps'];
  for (let i = 1; i <= 30; i++) noteLines.push(`- {"kind":"act","text":"合成場景合成第${i}步：把交接讀回來並繼續推进${i}","ref":"01M9JGGC86QZG68P7YXQS9DZ87"}`);
  noteLines.push('### decisions');
  noteLines.push('### traps');
  return noteLines;
}

// Seed the seat's handoff store: one stop file whose 模型段 body is well over 1200 B.
function seedHandoff(sb) {
  const dir = path.join(sb.home, '.local', 'state', 'autopilot', 'handoff', SEAT);
  fs.mkdirSync(dir, { recursive: true });
  const ts = new Date(Date.now() - 60000).toISOString();
  const stamp = ts.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const file = `000001-${stamp}-stop.md`;
  const noteLines = seededNoteLines();
  const noteBytes = Buffer.byteLength(noteLines.join('\n'));
  assert.ok(noteBytes >= 1400, `seeded note body must be ~1500 B, got ${noteBytes}`);
  const body = `## 機械段\n### fleet_resume (status: ok)\n{}\n### operator (status: ok)\n{}\n\n## 模型段\n${noteLines.join('\n')}\n`;
  fs.writeFileSync(path.join(dir, file), `---\nschema_version: 1\nseat: ${SEAT}\nrole: worker\nsession_id: ${SESSION}\nseq: 1\nts: ${ts}\ntrigger: stop\nmodel_note: present\n---\n\n${body}`);
  fs.writeFileSync(path.join(dir, 'index.jsonl'), JSON.stringify({ file, ts, seq: 1, trigger: 'stop', session_id: SESSION, seat_lease_id: null, work_cursor: '', sha16: 'x', bytes: Buffer.byteLength(body), has_model_note: true, open_ids: [], summary: '' }) + '\n');
  fs.writeFileSync(path.join(dir, 'LATEST'), `${file}\n`);
}

// Seed the compaction-state file the PreCompact hook would have written: an over-cap 模型段 (the capCompactInjection
// target), a Session Marker with an expired [stale] review line, and a handoff 索引 section.
function seedState(sb) {
  const noteLines = seededNoteLines();
  fs.writeFileSync(path.join(sb.home, '.autopilot', `compaction-state-${SESSION}.md`),
    `# Autopilot Compaction Checkpoint\n\n## Session Marker\ncode review: 合成 verdict [stale]\nbranch: feat/x\nHEAD: abc1234\nfailure counter: 0\n\n## 模型段\n${noteLines.join('\n')}\n\n## 索引（含模型段，最新 5 筆）\n- 序號 1 ${new Date().toISOString()} stop 000001-x-stop.md — 合成索引列\n`);
}

function envOf(sb, extra = {}) {
  const live = path.join(sb.home, 'live');
  fs.mkdirSync(live, { recursive: true, mode: 0o700 });
  fs.chmodSync(live, 0o700);
  return {
    ...process.env,
    HOME: sb.home,
    XDG_RUNTIME_DIR: sb.home,
    TMPDIR: sb.tmp,
    AUTOPILOT_LIVE_DIR: live,
    AUTOPILOT_HANDOFF_ROOT: path.join(sb.home, '.local', 'state', 'autopilot', 'handoff'),
    FLEET_BIN: fleetStub(sb.home),
    FLEET_ADDRESS: ADDR,
    AUTOPILOT_FLEET_ADDRESS: ADDR,
    AUTOPILOT_PRICES_FETCH: '0',
    AUTOPILOT_UPDATE_CHECK: '0',
    AUTOPILOT_ONBOARD_HINT: '0',
    CLAUDE_PLUGIN_ROOT: REPO,
    ...extra,
  };
}

// A preload that redirects every require resolving under scripts/lib or hooks/lib to a mutated copy in dir.
function mutantPreload(dir) {
  const file = path.join(dir, 'preload.js');
  fs.writeFileSync(file, `const path = require('path');
const fs = require('fs');
const Module = require('module');
const orig = Module._load;
const MUT = ${JSON.stringify(dir)};
const LIBS = [${JSON.stringify(path.join(REPO, 'scripts', 'lib'))}, ${JSON.stringify(path.join(REPO, 'hooks', 'lib'))}];
Module._load = function (request, parent, isMain) {
  if (typeof request === 'string') {
    let resolved = null;
    try { resolved = Module._resolveFilename(request, parent); } catch { resolved = null; }
    if (resolved && LIBS.some((l) => resolved.startsWith(l))) {
      const mut = path.join(MUT, path.basename(resolved));
      if (fs.existsSync(mut)) request = mut;
    }
  }
  return orig.call(this, request, parent, isMain);
};
`);
  return file;
}

// Copy the two lib dirs the hook requires at call time into one mutant dir, then apply the mutation.
function mutantLibs(mutate) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'injcap-mut-'));
  for (const src of [path.join(REPO, 'scripts', 'lib'), path.join(REPO, 'hooks', 'lib')]) {
    for (const f of fs.readdirSync(src)) {
      if (f.endsWith('.js')) fs.copyFileSync(path.join(src, f), path.join(dir, f));
    }
  }
  mutate(dir);
  return dir;
}

function mutateFile(dir, name, from, to) {
  const p = path.join(dir, name);
  const src = fs.readFileSync(p, 'utf8');
  assert.ok(src.includes(from), `needle located in ${name}`);
  assert.notStrictEqual(src.replace(from, to), src, 'mutant must differ');
  fs.writeFileSync(p, src.replace(from, to));
}

// A mutated copy of hooks/session-start.js, written inside hooks/ so its relative requires still resolve.
function mutantHook(dir, name, from, to) {
  fs.mkdirSync(dir, { recursive: true });
  const src = fs.readFileSync(path.join(REPO, 'hooks', 'session-start.js'), 'utf8');
  assert.ok(src.includes(from), 'hook needle located');
  fs.writeFileSync(path.join(dir, 'session-start.js'), src.replace(from, to));
  return path.join(dir, 'session-start.js');
}

function freshSeeded() {
  const sb = sandbox();
  seedRolling(sb);
  seedHandoff(sb);
  return sb;
}

// One SessionStart run; libDir swaps the mutated libs in, hookPath runs a mutated hook copy.
function runSs(sb, source, { libDir = null, hookPath = path.join(REPO, 'hooks', 'session-start.js'), extraEnv = null } = {}) {
  const extra = libDir ? ['--require', mutantPreload(libDir)] : [];
  const payload = JSON.stringify({ hook_event_name: 'SessionStart', source, session_id: SESSION, cwd: sb.cwd });
  const env = extraEnv ? envOf(sb, extraEnv) : envOf(sb);
  const r = spawnSync(process.execPath, [...extra, hookPath], { input: payload, encoding: 'utf8', env, timeout: 30000 });
  assert.strictEqual(r.status, 0, `SessionStart(${source}) failed: ${r.stderr}`);
  const json = JSON.parse(r.stdout);
  return (json.hookSpecificOutput && json.hookSpecificOutput.additionalContext) || json.additional_context || '';
}

function rollingBlockOf(ctx) {
  const from = ctx.indexOf(`\n${ROLLING_TAG}`);
  const to = ctx.indexOf('</autopilot-rolling-input>', from);
  if (from < 0 || to < from) return null;
  const block = ctx.slice(from, to + '</autopilot-rolling-input>'.length);
  return { block, bytes: Buffer.byteLength(block, 'utf8') };
}

test('all four sources: additionalContext <= 2400 UTF-8 bytes', () => {
  const sb = freshSeeded();
  try {
    seedState(sb);
    for (const source of ['startup', 'resume', 'compact', 'clear']) {
      const ctx = runSs(sb, source);
      const bytes = Buffer.byteLength(ctx, 'utf8');
      console.log(`${source}: ${bytes} bytes`);
      assert.ok(bytes <= 2400, `${source} injection ${bytes} B > 2400 B`);
    }
  } finally { fs.rmSync(sb.root, { recursive: true, force: true }); }
});

test('rolling-input: only the clear source carries the block, within 800 B, newest first with the 餘 N 句略 note', () => {
  const sb = freshSeeded();
  try {
    for (const source of ['startup', 'resume', 'compact']) {
      const ctx = runSs(sb, source);
      assert.ok(!ctx.includes(ROLLING_TAG), `${source} must not carry the rolling-input block`);
    }
    const ctx = runSs(sb, 'clear');
    assert.ok(ctx.includes(ROLLING_TAG), 'clear must carry the rolling-input block');
    const rb = rollingBlockOf(ctx);
    assert.ok(rb && rb.bytes <= 800, `rolling block ${rb && rb.bytes} B > 800 B`);
    assert.ok(/餘 \d+ 句略/.test(ctx), 'the tail note must count the omitted sentences (餘 N 句略)');
    assert.ok(ctx.indexOf('第40句') < ctx.indexOf('第1句'), 'the newest sentence must come first');
  } finally { fs.rmSync(sb.root, { recursive: true, force: true }); }
});

test('compact: the 模型段 is capped at 1200 B with the cut note, the 索引 section dropped, no expired [stale] line', () => {
  const sb = freshSeeded();
  try {
    seedState(sb);
    const ctx = runSs(sb, 'compact');
    assert.ok(ctx.includes(STEP30), 'the seeded 模型段 must ride the compact injection');
    assert.ok(ctx.includes(CAP_NOTE), 'an over-cap 模型段 must come back with the cut note');
    assert.ok(!ctx.includes('合成索引列'), 'the handoff 索引 section must be dropped from the injection');
    assert.ok(!ctx.includes('[stale]'), 'an expired [stale] code review line must not be injected');
  } finally { fs.rmSync(sb.root, { recursive: true, force: true }); }
});

test('negative control: reverting the 800-B rolling cap lets the clear block blow past it (red)', () => {
  const sb = freshSeeded();
  try {
    const dir = mutantLibs((d) => mutateFile(d, 'rolling-input.js', 'const BLOCK_MAX_BYTES = 800;', 'const BLOCK_MAX_BYTES = 100000;'));
    const ctx = runSs(sb, 'clear', { libDir: dir });
    const rb = rollingBlockOf(ctx);
    assert.ok(rb && rb.bytes > 800, `without the cap the block must exceed 800 B, got ${rb && rb.bytes}`);
    fs.rmSync(dir, { recursive: true, force: true });
  } finally { fs.rmSync(sb.root, { recursive: true, force: true }); }
});

test('negative control: reverting the clear-only rolling gate makes startup carry the block (red)', () => {
  const sb = freshSeeded();
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'injcap-hookmut-'));
    const hook = mutantHook(dir, 'session-start-gateopen.js', "if (source === 'clear') {", 'if (true) {');
    const ctx = runSs(sb, 'startup', { hookPath: hook });
    assert.ok(ctx.includes(ROLLING_TAG), 'with the gate reverted, startup must carry the rolling block');
    fs.rmSync(dir, { recursive: true, force: true });
  } finally { fs.rmSync(sb.root, { recursive: true, force: true }); }
});

test('negative control: reverting the 1200-B model cap removes the cut note and keeps the whole 模型段 (red)', () => {
  const sb = freshSeeded();
  try {
    seedState(sb);
    const dir = mutantLibs((d) => mutateFile(d, 'compaction-handoff.js', 'const INJECT_NOTE_CAP_BYTES = 1200;', 'const INJECT_NOTE_CAP_BYTES = 1000000;'));
    const ctx = runSs(sb, 'compact', { libDir: dir });
    assert.ok(ctx.includes(STEP30), 'the 模型段 must ride the compact injection');
    assert.ok(!ctx.includes(CAP_NOTE), 'without the cap the cut note must be absent');
    fs.rmSync(dir, { recursive: true, force: true });
  } finally { fs.rmSync(sb.root, { recursive: true, force: true }); }
});

test('negative control: reverting fitCompactBytes lets the compact injection cross 2400 B (red)', () => {
  const sb = freshSeeded();
  try {
    seedState(sb);
    // An oversized resume answer makes composed+resume cross the budget: the fixed hook trims the composed side,
    // a hook copy with fitCompactBytes neutered keeps it whole.
    const rows = Array.from({ length: 40 }, (_, i) => `IN_FLIGHT_${i} 01M9JGGC86QZG68P7YXQS9DZ8${i % 10} 合成單${i} ${'內'.repeat(60)}`).join('\n');
    const bigBin = path.join(sb.home, 'fleet-big');
    fs.writeFileSync(bigBin, '#!/bin/sh\ncase "$*" in *resume*) cat <<EOF\n' + rows + '\nEOF\nexit 0;; *) exit 0;; esac\n', { mode: 0o755 });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'injcap-hookmut2-'));
    const hook = mutantHook(dir, 'session-start-nocap.js',
      "if (source !== 'compact' || Buffer.byteLength(s, 'utf8') <= COMPACT_INJECT_MAX_BYTES) return s;", 'return s;');
    const ctx = runSs(sb, 'compact', { hookPath: hook, extraEnv: { FLEET_BIN: bigBin } });
    const bytes = Buffer.byteLength(ctx, 'utf8');
    assert.ok(bytes > 2400, `without fitCompactBytes the injection must cross 2400 B, got ${bytes}`);
    fs.rmSync(dir, { recursive: true, force: true });
  } finally { fs.rmSync(sb.root, { recursive: true, force: true }); }
});