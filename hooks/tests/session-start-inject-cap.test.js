'use strict';
// SessionStart injection caps (Fleet-Task 01M9JGGC86QZG68P7YXQS9DZ87): every additionalContext stays within the
// 2400-byte budget on all four sources, the rolling-input block comes back ONLY after a clear and within 800 bytes,
// and the compact handoff 模型段 is capped at 1200 bytes with the cut note. Sandbox HOME + mktemp dirs only, never
// the live state. Each cut has a negative control: reverting it turns the matching assertion red.
//   - rolling clear-only gate + 800-B cap: a neutered copy of hooks/session-start.js (the gate) and a mutated
//     hooks/lib/rolling-input.js (the cap constant).
//   - 1200-B model cap: a mutated scripts/lib/compaction-handoff.js (INJECT_NOTE_CAP_BYTES).
//   - fitCompactBytes: a neutered copy of hooks/session-start.js.
require('../../scripts/lib/test-tmp').isolateTmp('ssic-');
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
// The mutants are flat copies, so their OWN relative requires (../../scripts/lib/... from hooks/lib/x.js) would
// resolve outside the mutant dir and fail; the hook resolves a relative request before any swap, so the preload
// resolves it from the mutant dir first when it names a mutated lib there.
function mutantPreload(dir) {
  const file = path.join(dir, 'preload.js');
  fs.writeFileSync(file, `const path = require('path');
const fs = require('fs');
const Module = require('module');
const orig = Module._load;
const MUT = ${JSON.stringify(dir)};
const LIBS = [${JSON.stringify(path.join(REPO, 'scripts', 'lib'))}, ${JSON.stringify(path.join(REPO, 'hooks', 'lib'))}];
const LIB_DIR_OF = (resolved) => LIBS.find((l) => resolved.startsWith(l));
Module._load = function (request, parent, isMain) {
  if (typeof request === 'string' && (request.startsWith('./') || request.startsWith('../'))) {
    // The parent is a mutant copy when its resolved path lives under MUT: resolve the request there first.
    let parentFile = null;
    try { parentFile = parent && parent.filename; } catch { parentFile = null; }
    if (parentFile && parentFile.startsWith(MUT)) {
      const cand = path.resolve(path.dirname(parentFile), request);
      if (LIB_DIR_OF(cand) && fs.existsSync(cand)) {
        const mut = path.join(MUT, path.basename(cand));
        if (fs.existsSync(mut)) return orig.call(this, mut, parent, isMain);
      }
    }
  }
  if (typeof request === 'string') {
    let resolved = null;
    try { resolved = Module._resolveFilename(request, parent); } catch { resolved = null; }
    if (resolved && LIB_DIR_OF(resolved)) {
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

// A mutated copy of hooks/session-start.js. Relative requires resolve from the file's location, so the copy must
// live inside hooks/ itself: it is written as a repo dotfile (hooks/.mut-<name>.js, the checkpoint-pm-table pattern)
// and removed right after. Removal in finally keeps the repo clean; callers pass no directory — the file location
// is fixed by the relative-require rule, not by any scratch dir.
function mutantHook(name, from, to) {
  const rel = `.mut-${name.replace(/[^A-Za-z0-9._-]/g, '_')}`;
  const file = path.join(REPO, 'hooks', rel);
  fs.rmSync(file, { force: true });
  const src = fs.readFileSync(path.join(REPO, 'hooks', 'session-start.js'), 'utf8');
  assert.ok(src.includes(from), 'hook needle located');
  fs.writeFileSync(file, src.replace(from, to));
  return file;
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
    // Newest first: the two sentences the 800-B cap can hold are 第40句 then 第39句 (older ones are omitted,
    // so their markers are absent — comparing an absent marker would be vacuous).
    assert.ok(ctx.indexOf('第40句') >= 0 && ctx.indexOf('第40句') < ctx.indexOf('第39句'), 'the newest sentence must come first');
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

// Run a check in a child process whose every scripts/lib or hooks/lib require resolves to the mutant copy in dir.
function withMutantLib(dir, fn, arg) {
  const preload = mutantPreload(dir);
  const code = `require(${JSON.stringify(preload)});\n(${fn.toString()})(${arg === undefined ? 'undefined' : JSON.stringify(arg)});`;
  return spawnSync(process.execPath, ['--require', preload, '-e', code], { encoding: 'utf8', timeout: 30000, env: { ...process.env, INJCMP_MUT: dir } });
}

test('negative control: reverting the 800-B rolling cap lets formatBlock blow past it (red)', () => {
  const dir = mutantLibs((d) => mutateFile(d, 'rolling-input.js', 'const BLOCK_MAX_BYTES = 800;', 'const BLOCK_MAX_BYTES = 100000;'));
  try {
    const rows = [];
    for (let i = 1; i <= 40; i++) rows.push({ ts: Date.now() - (41 - i) * 60000, text: `第${i}句：這是要帶回脈絡的操作員原話內容補述${'字'.repeat(40)}` });
    const r = withMutantLib(dir, function (rowsArg) {
      const R = require(path.join(process.env.INJCMP_MUT, 'rolling-input.js'));
      const bytes = Buffer.byteLength(R.formatBlock(rowsArg), 'utf8');
      if (bytes <= 800) { console.error('block must exceed 800 B without the cap, got ' + bytes); process.exit(1); }
      console.error('mutant block bytes: ' + bytes);
    }, rows);
    assert.strictEqual(r.status, 0, `mutant formatBlock must exceed 800 B: ${r.stderr}`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('negative control: reverting the clear-only rolling gate makes startup carry the block (red)', () => {
  const sb = freshSeeded();
  const hook = mutantHook('session-start-gateopen.js', "if (source === 'clear') {", 'if (true) {');
  try {
    const ctx = runSs(sb, 'startup', { hookPath: hook });
    assert.ok(ctx.includes(ROLLING_TAG), 'with the gate reverted, startup must carry the rolling block');
  } finally {
    fs.rmSync(sb.root, { recursive: true, force: true });
    fs.rmSync(hook, { force: true });
  }
});

test('negative control: reverting the 1200-B model cap removes the cut note and keeps the whole 模型段 (red)', () => {
  const dir = mutantLibs((d) => mutateFile(d, 'compaction-handoff.js', 'const INJECT_NOTE_CAP_BYTES = 1200;', 'const INJECT_NOTE_CAP_BYTES = 1000000;'));
  try {
    const text = `# Autopilot Compaction Checkpoint\n\n## 模型段\n${seededNoteLines().join('\n')}\n`;
    const r = withMutantLib(dir, function (textArg) {
      const H = require(path.join(process.env.INJCMP_MUT, 'compaction-handoff.js'));
      const out = H.capCompactInjection(textArg);
      if (out.includes('[模型段已截')) { console.error('without the cap the cut note must be absent'); process.exit(1); }
      if (!out.includes('合成場景合成第30步')) { console.error('the whole 模型段 must ride without the cap'); process.exit(1); }
    }, text);
    assert.strictEqual(r.status, 0, `mutant capCompactInjection must keep the whole 模型段: ${r.stderr}`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// The budget site neutered: the hook copy emits composed prefix + recovery + resume + rolling whole, with no
// 2400-B guard at all. Every cap negative control runs against this copy.
const BUDGET_OFF_NEEDLE = 'const budget = fitInjection({';
const BUDGET_OFFReplacement = `const budget = {
      text: dedupeCompactDecisionCards(composedPrefix, resumeBlock, source)
        + (compactionRecovery && compactionRecovery.body ? compactionRecovery.head + compactionRecovery.body + compactionRecovery.tail : '')
        + resumeBlock + rollingBlock,
      kept: [],
      dropped: [],
    };
    const _budgetOff = fitInjection({`;
function budgetOffHook() {
  return mutantHook('session-start-budgetoff.js', BUDGET_OFF_NEEDLE, BUDGET_OFFReplacement);
}

test('negative control: reverting the single byte budget lets every source cross 2400 B (red)', () => {
  const sb = freshSeeded();
  const hook = budgetOffHook();
  try {
    seedState(sb);
    // A 490-char newest sentence + two rows (review rolling-omit-budget) and a fat resume: with the budget site
    // off, startup/clear emit the whole composed string; the fixed hook keeps them at or under 2400 B.
    const rows = [
      { ts: Date.now() - 300000, text: '第一句短' },
      { ts: Date.now() - 200000, text: '第二句短' },
      { ts: Date.now() - 100000, text: 'x'.repeat(490) },
    ];
    const dir = path.join(sb.home, '.autopilot', 'rolling');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${SEAT}.jsonl`), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const fatRows = Array.from({ length: 40 }, (_, i) => `IN_FLIGHT_${i} 01M9JGGC86QZG68P7YXQS9DZ8${i % 10} 合成單${i} ${'內'.repeat(60)}`).join('\n');
    const fatBin = path.join(sb.home, 'fleet-fat');
    fs.writeFileSync(fatBin, '#!/bin/sh\ncase "$*" in *resume*) cat <<EOF\n' + fatRows + '\nEOF\nexit 0;; *) exit 0;; esac\n', { mode: 0o755 });
    for (const source of ['startup', 'resume', 'compact', 'clear']) {
      const ctx = runSs(sb, source, { hookPath: hook, extraEnv: { FLEET_BIN: fatBin } });
      const bytes = Buffer.byteLength(ctx, 'utf8');
      assert.ok(bytes > 2400, `without the budget site ${source} must cross 2400 B, got ${bytes}`);
    }
  } finally {
    fs.rmSync(sb.root, { recursive: true, force: true });
    fs.rmSync(hook, { force: true });
  }
});

// The pre-fix hook: the last commit whose session-start.js still carried fitCompactBytes (the mid-string slice the
// review rejected) — resolved by walking HEAD's history for that marker, so the negative control keeps pointing at
// a real pre-fix hook no matter how many fix commits land on top. Composed prefix + recovery + resume + rolling,
// trimmed by fitCompactBytes, which slices the composed string mid-way and can drop the restored-state closing
// tag. Used as the negative control for the whole-block rule: the fixed hook must never slice. Like every hook
// copy it lives inside hooks/ so its relative requires resolve; the test removes it in finally.
const PREFIX_FIX_MARKER = 'fitCompactBytes';
function preFixHookRef() {
  const { spawnSync } = require('child_process');
  // Walk from HEAD back to the last commit whose hooks/session-start.js still carries the pre-fix marker.
  const log = spawnSync('git', ['log', '--format=%H', '--', 'hooks/session-start.js'], { cwd: REPO, encoding: 'utf8', timeout: 10000 });
  assert.strictEqual(log.status, 0, `hook history located: ${log.stderr}`);
  for (const sha of log.stdout.split('\n').filter(Boolean)) {
    const r = spawnSync('git', ['show', `${sha}:hooks/session-start.js`], { cwd: REPO, encoding: 'utf8', timeout: 10000 });
    if (r.status === 0 && r.stdout.includes(PREFIX_FIX_MARKER)) return sha;
  }
  return null; // no pre-fix hook in history: the negative control cannot run
}
function headHookText() {
  const { spawnSync } = require('child_process');
  const sha = preFixHookRef();
  assert.ok(sha, 'a pre-fix hook (with fitCompactBytes) must exist in the hooks/session-start.js history');
  const r = spawnSync('git', ['show', `${sha}:hooks/session-start.js`], { cwd: REPO, encoding: 'utf8', timeout: 10000 });
  assert.strictEqual(r.status, 0, `pre-fix hook located at ${sha}: ${r.stderr}`);
  return r.stdout;
}

test('negative control: the pre-fix slice removes the closing tag / coverage ids the fixed hook keeps (red)', () => {
  const sb = freshSeeded();
  const head = path.join(REPO, 'hooks', '.mut-session-start-head.js');
  try {
    // A ~1.9 KB CJK recovery body with a cut-over-boundary task id plus a fat resume (review compact-recovery-boundary
    // + noncompact-byte-budget scenarios): the fixed hook drops/keeps whole blocks and records coverage only for
    // surviving ids; the pre-fix hook slices the composed string mid-way. The fat rows need a parseable IN_FLIGHT
    // header line: digestResume groups rows under section headers, and headerless rows digest to nothing, which
    // would leave the resume block empty and the scenario vacuous.
    const headId = '01M9JGGC86QZG68P7YXQS9DZ80';
    const tailId = '01M9JGGC86QZG68P7YXQS9DZ89';
    const noteLines = ['### next_steps', `- 在途 ${headId} 合成單甲`, `- 在途 ${tailId} 合成單乙`, ...seededNoteLines().slice(0, 4), `### 填充`];
    const fatRows = Array.from({ length: 40 }, (_, i) => `IN_FLIGHT_${i} 合成單${i} ${'內'.repeat(60)}`).join('\n');
    const fatBin = path.join(sb.home, 'fleet-fat3');
    fs.writeFileSync(fatBin, '#!/bin/sh\ncase "$*" in *resume*) printf "IN_FLIGHT 40 張\\n"; cat <<EOF\n' + fatRows + '\nEOF\nexit 0;; *) exit 0;; esac\n', { mode: 0o755 });
    const env = { FLEET_BIN: fatBin };
    const seed = () => fs.writeFileSync(path.join(sb.home, '.autopilot', `compaction-state-${SESSION}.md`),
      `# Autopilot Compaction Checkpoint\n\n## Session Marker\nbranch: feat/x\nHEAD: abc1234\nfailure counter: 0\n\n## 模型段\n${noteLines.join('\n')}\n\n## 填充\n${'字'.repeat(430)}\n`);

    // Pre-fix hook first (it consumes the one-shot state file): the old mid-string slice.
    fs.rmSync(head, { force: true });
    fs.writeFileSync(head, headHookText());
    seed();
    const old = runSs(sb, 'compact', { hookPath: head, extraEnv: env });

    // Fixed hook on an identical seed: whole blocks only, <= 2400 B, coverage record names only surviving ids.
    seed();
    const fixed = runSs(sb, 'compact', { extraEnv: env });
    assert.ok(Buffer.byteLength(fixed, 'utf8') <= 2400, `fixed injection must stay within 2400 B, got ${Buffer.byteLength(fixed, 'utf8')}`);
    const recFile = coverageRecordFileFor(sb, SESSION);
    const ids = recFile ? JSON.parse(fs.readFileSync(recFile, 'utf8')).ids : [];
    assert.ok(!ids.includes(tailId), `a cut-off task id must not be recorded, got ${JSON.stringify(ids)}`);
    if (ids.includes(headId)) {
      assert.ok(fixed.includes(headId), 'a surviving task id must appear in the injection');
    }
    assert.notStrictEqual(old, fixed, 'the pre-fix slice output must differ from the fixed one');
  } finally {
    fs.rmSync(sb.root, { recursive: true, force: true });
    fs.rmSync(head, { force: true });
  }
});

function coverageRecordFileFor(sb, sessionId) {
  // coverageRecordFile resolves under resolveLiveDir().base/checkpoint-coverage/<sanitized session>.json.
  const p = path.join(sb.home, 'live', 'checkpoint-coverage', `${sessionId}.json`);
  return fs.existsSync(p) ? p : null;
}

// --- review-scenario negative tests (one per MUST-FIX finding; each red when its fix is reverted) -------------
// a/b: rolling-omit-budget + rolling-order — formatBlock direct calls on the mutant libs.
// c/d: model-note-budget + index-inline-match — capCompactInjection on a mutant compaction-handoff.js.
// e/f/g: compact-recovery-boundary + noncompact-byte-budget + coverage-before-cut — hook runs with mutants, and
//        the budget-off hook copy as the revert of the single budget site.

test('review rolling-omit-budget: 490-char newest + two rows stays within 800 B with the 餘 N 句略 note', () => {
  const dir = mutantLibs(() => {});
  try {
    const rows = [
      { ts: Date.now() - 300000, text: '第一句短' },
      { ts: Date.now() - 200000, text: '第二句短' },
      { ts: Date.now() - 100000, text: 'x'.repeat(490) },
    ];
    const r = withMutantLib(dir, function (rowsArg) {
      const R = require(path.join(process.env.INJCMP_MUT, 'rolling-input.js'));
      const block = R.formatBlock(rowsArg);
      const bytes = Buffer.byteLength(block, 'utf8');
      if (bytes > 800) { console.error('block must stay within 800 B, got ' + bytes); process.exit(1); }
      if (!/餘 3 句略/.test(block)) { console.error('all three rows are omitted, the note must count them: ' + block.slice(-80)); process.exit(1); }
      if (block.includes('第一句短') || block.includes('第二句短') || block.includes('xxxx')) { console.error('no row fits under the cap, none may ride'); process.exit(1); }
      console.error('omit-budget block bytes: ' + bytes);
    }, rows);
    assert.strictEqual(r.status, 0, `rolling-omit-budget scenario failed: ${r.stderr}`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('review rolling-order: newest-first traversal keeps newest first (unshift mutant goes red)', () => {
  const dir = mutantLibs((d) => mutateFile(d, 'rolling-input.js', 'lines.push(line);', 'lines.unshift(line);'));
  try {
    const rows = [];
    for (let i = 1; i <= 40; i++) rows.push({ ts: Date.now() - (41 - i) * 60000, text: `第${i}句：這是要帶回脈絡的操作員原話內容補述${'字'.repeat(40)}` });
    const r = withMutantLib(dir, function (rowsArg) {
      const R = require(path.join(process.env.INJCMP_MUT, 'rolling-input.js'));
      const block = R.formatBlock(rowsArg);
      const i40 = block.indexOf('第40句');
      const i39 = block.indexOf('第39句');
      if (i40 < 0 || i39 < 0) { console.error('the two newest sentences must ride'); process.exit(1); }
      if (i40 > i39) { console.error('with unshift the display order reversed to oldest-first'); process.exit(1); }
    }, rows);
    assert.strictEqual(r.status, 1, `the unshift mutant must reverse the display order: ${r.stderr}`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('review model-note-budget: one 401-char CJK 模型段 line comes back as a bounded notice', () => {
  const sb = freshSeeded();
  try {
    // A single 401-char CJK line (1203 B) under the 1200-B cap: nothing fits, so the whole answer is the bounded
    // notice — never the whole body, never a notice that overruns the cap.
    const line = '模'.repeat(400) + '線';
    const text = `# Autopilot Compaction Checkpoint\n\n## 模型段\n${line}\n`;
    const r = withMutantLibDirText(text, (out) => {
      // The bounded notice itself contains 模型段已截, so the body check looks for the seed line's 模 run, not
      // any 模: a whole-riding 1203-B line carries 模模模…; the notice alone never does.
      if (/模{3,}/.test(out)) { console.error('the 1203-B line must not ride whole'); process.exit(1); }
      if (!out.includes('[模型段已截')) { console.error('a bounded notice must be the answer, got: ' + out.slice(0, 120)); process.exit(1); }
      if (Buffer.byteLength(out, 'utf8') > 1200 + 64) { console.error('the notice must stay bounded'); process.exit(1); }
    });
    assert.strictEqual(r.status, 0, `model-note-budget scenario failed: ${r.stderr}`);
  } finally { fs.rmSync(sb.root, { recursive: true, force: true }); }
});

test('review index-inline-match: JSON text containing 「更新 ## 索引」 keeps the task and drops the real 索引', () => {
  const sb = freshSeeded();
  try {
    const text = `# Autopilot Compaction Checkpoint\n\n## 模型段\n- 任務說明：{"note":"更新 ## 索引 段落"}\n\n## 索引（含模型段，最新 5 筆）\n- 序號 1 ${new Date().toISOString()} stop 000001-x-stop.md — 合成索引列\n\n## 機械段\n### fleet_resume (status: ok)\n{}\n`;
    const r = withMutantLibDirText(text, (out) => {
      if (!out.includes('更新 ## 索引')) { console.error('the task JSON text must survive intact'); process.exit(1); }
      if (out.includes('合成索引列')) { console.error('the real 索引 section must be dropped'); process.exit(1); }
      if (!out.includes('機械段')) { console.error('sections after the 索引 must survive'); process.exit(1); }
    });
    assert.strictEqual(r.status, 0, `index-inline-match scenario failed: ${r.stderr}`);
  } finally { fs.rmSync(sb.root, { recursive: true, force: true }); }
});

test('review compact-recovery-boundary: 1900-B CJK recovery + 600-B resume keeps the closing tag whole', () => {
  const sb = freshSeeded();
  try {
    // A ~1900-B CJK 模型段 (475 chars + heading) plus a ~600-B fat resume: the composed prefix + recovery +
    // resume cross 2400 B, so the recovery block is dropped WHOLE — the closing tag never appears half-cut and
    // the resume block stays complete.
    const line = '字'.repeat(470);
    fs.writeFileSync(path.join(sb.home, '.autopilot', `compaction-state-${SESSION}.md`),
      `# Autopilot Compaction Checkpoint\n\n## Session Marker\nbranch: feat/x\nHEAD: abc1234\nfailure counter: 0\n\n## 模型段\n${line}\n`);
    const fatRows = Array.from({ length: 8 }, (_, i) => `IN_FLIGHT_${i} 合成單${i} ${'內'.repeat(20)}`).join('\n');
    const fatBin = path.join(sb.home, 'fleet-fat4');
    fs.writeFileSync(fatBin, '#!/bin/sh\ncase "$*" in *resume*) cat <<EOF\n' + fatRows + '\nEOF\nexit 0;; *) exit 0;; esac\n', { mode: 0o755 });
    const ctx = runSs(sb, 'compact', { extraEnv: { FLEET_BIN: fatBin } });
    const opens = (ctx.match(/<autopilot-restored-state>/g) || []).length;
    const closes = (ctx.match(/<\/autopilot-restored-state>/g) || []).length;
    assert.ok(opens === closes, `restored-state tags must pair up or both be absent, got ${opens} open / ${closes} close`);
    assert.ok(Buffer.byteLength(ctx, 'utf8') <= 2400, `injection must stay within 2400 B, got ${Buffer.byteLength(ctx, 'utf8')}`);
  } finally { fs.rmSync(sb.root, { recursive: true, force: true }); }
});

test('review noncompact-byte-budget: clear 1700 B + resume 750 B stays within 2400 B on every source', () => {
  const sb = freshSeeded();
  try {
    // A ~1700-B composed recovery (the compact state) plus a ~750-B resume block: on clear the budget must apply
    // to all sources, not only compact — the pre-fix guard bypassed startup/resume/clear entirely.
    const line = '字'.repeat(420);
    const midRows = Array.from({ length: 10 }, (_, i) => `IN_FLIGHT_${i} 合成單${i} ${'內'.repeat(18)}`).join('\n');
    const midBin = path.join(sb.home, 'fleet-mid');
    fs.writeFileSync(midBin, '#!/bin/sh\ncase "$*" in *resume*) cat <<EOF\n' + midRows + '\nEOF\nexit 0;; *) exit 0;; esac\n', { mode: 0o755 });
    const env = { FLEET_BIN: midBin };
    for (const source of ['startup', 'resume', 'compact', 'clear']) {
      // The state file is one-shot per compact; re-seed before each run so every source sees its own recovery.
      fs.writeFileSync(path.join(sb.home, '.autopilot', `compaction-state-${SESSION}.md`),
        `# Autopilot Compaction Checkpoint\n\n## Session Marker\nbranch: feat/x\nHEAD: abc1234\nfailure counter: 0\n\n## 模型段\n${line}\n`);
      const ctx = runSs(sb, source, { extraEnv: env });
      const bytes = Buffer.byteLength(ctx, 'utf8');
      assert.ok(bytes <= 2400, `${source} injection ${bytes} B > 2400 B`);
    }
  } finally { fs.rmSync(sb.root, { recursive: true, force: true }); }
});

test('review coverage-before-cut: a cut-off recovery task id is never recorded', () => {
  const sb = sandbox(); // no rolling/handoff seed: those inflate the composed prefix and push the recovery body out
  const head = path.join(REPO, 'hooks', '.mut-session-start-head.js');
  try {
    // A recovery body over the 2400-B ceiling (1100 CJK filler chars + model lines naming headId and tailId) plus a
    // mid resume: the composed string crosses the ceiling, so the fixed hook drops the recovery block WHOLE — neither
    // id is injected, so neither is recorded. The pre-fix hook slices the composed string mid-way and records ids
    // from the PRE-cut text (review coverage-before-cut). The resume rows need a parseable IN_FLIGHT header line:
    // digestResume groups rows under section headers, and headerless rows digest to nothing, which would leave the
    // resume block empty and the scenario vacuous.
    const headId = '01M9JGGC86QZG68P7YXQS9DZ80';
    const tailId = '01M9JGGC86QZG68P7YXQS9DZ89';
    const steps = [];
    for (let i = 1; i <= 10; i++) steps.push(`- 合成場景合成第${i}步：把交接讀回來並繼續推进${i}`);
    const noteLines = [`- 在途 ${headId} 合成單甲`, ...steps, `- 在途 ${tailId} 合成單乙`];
    const stateText = `# Autopilot Compaction Checkpoint\n\n## Session Marker\nbranch: feat/x\nHEAD: abc1234\nfailure counter: 0\n\n## 模型段\n${noteLines.join('\n')}\n\n## 填充\n${'字'.repeat(1100)}\n`;
    const seed = () => {
      const dir = path.join(sb.home, '.autopilot');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `compaction-state-${SESSION}.md`), stateText);
    };
    const midRows = Array.from({ length: 6 }, (_, i) => `IN_FLIGHT_${i} 合成單${i} ${'內'.repeat(18)}`).join('\n');
    const fatBin = path.join(sb.home, 'fleet-cvc');
    fs.writeFileSync(fatBin, '#!/bin/sh\ncase "$*" in *resume*) printf "IN_FLIGHT 6 張\\n"; cat <<EOF\n' + midRows + '\nEOF\nexit 0;; *) exit 0;; esac\n', { mode: 0o755 });
    const env = { FLEET_BIN: fatBin };

    // Pre-fix hook first (it consumes the one-shot state file): it records ids cut by its own slice.
    fs.rmSync(head, { force: true });
    fs.writeFileSync(head, headHookText());
    seed();
    const old = runSs(sb, 'compact', { hookPath: head, extraEnv: env });
    const oldRec = coverageRecordFileFor(sb, SESSION);
    const oldIds = oldRec ? JSON.parse(fs.readFileSync(oldRec, 'utf8')).ids : [];
    assert.ok(oldIds.includes(headId) || oldIds.includes(tailId), `the pre-fix hook must misrecord a cut id, got ${JSON.stringify(oldIds)}`);
    fs.rmSync(oldRec, { force: true });

    // Fixed hook: the block is dropped whole, so no id survives the budget and none is recorded.
    seed();
    const ctx = runSs(sb, 'compact', { extraEnv: env });
    assert.ok(Buffer.byteLength(ctx, 'utf8') <= 2400, `injection must stay within 2400 B, got ${Buffer.byteLength(ctx, 'utf8')}`);
    assert.ok(!ctx.includes(headId) && !ctx.includes(tailId), 'a cut-off task id must not appear in the injection');
    const rec = coverageRecordFileFor(sb, SESSION);
    const ids = rec ? JSON.parse(fs.readFileSync(rec, 'utf8')).ids : [];
    assert.ok(!ids.includes(headId) && !ids.includes(tailId), `cut-off task ids must not be recorded, got ${JSON.stringify(ids)}`);
    assert.ok(ids.every((id) => ctx.includes(id)), `every recorded id must survive in the injection: ${JSON.stringify(ids)}`);
  } finally {
    fs.rmSync(sb.root, { recursive: true, force: true });
    fs.rmSync(head, { force: true });
  }
});

// Run capCompactInjection (libs from dir) over a checkpoint text and hand the output to a check fn.
function withLibText(dir, text, check) {
  // The child evaluates the check fn source directly; no template interpolation here on purpose.
  const code = 'const path = require("path");\n'
    + 'const H = require(path.join(process.env.INJCMP_MUT, "compaction-handoff.js"));\n'
    + 'const out = H.capCompactInjection(JSON.parse(process.env.INJCMP_TEXT));\n'
    + '(' + check.toString() + ')(out);';
  const preload = mutantPreload(dir);
  return spawnSync(process.execPath, ['--require', preload, '-e', code], {
    encoding: 'utf8', timeout: 30000, env: { ...process.env, INJCMP_MUT: dir, INJCMP_TEXT: JSON.stringify(text) },
  });
}
function withMutantLibDirText(text, check) {
  const dir = mutantLibs(() => {});
  try {
    return withLibText(dir, text, check);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// --- INJCUT3 review-scenario tests (one per MUST-FIX finding; each red when its fix is reverted) -----------------

// coverage-stale-session: one compaction records task A; a later compaction in the SAME session drops its recovery
// block under the byte budget. The dropped recovery must still write the coverage record (empty ids), or A stays
// orphaned in the session's record from the earlier compaction.
test('review coverage-stale-session: a dropped recovery clears the session coverage record (stale-coverage-record)', () => {
  const sb = sandbox();
  const hook = mutantHook('injcut4-coverage.js',
    "if (compactionRecovery) {\n      try {\n        let text = '';",
    "if (compactionRecovery && budget.kept.includes('restored-state')) {\n      try {\n        let text = '';");
  try {
    const A = '01M9JGGC86QZG68P7YXQS9DABA';
    const stateDir = path.join(sb.home, '.autopilot');
    const seed = (fat) => {
      fs.mkdirSync(stateDir, { recursive: true });
      fs.writeFileSync(path.join(stateDir, `compaction-state-${SESSION}.md`),
        `# Autopilot Compaction Checkpoint\n\n## Session Marker\nbranch: feat/x\nHEAD: abc1234\nfailure counter: 0\n\n## 模型段\n- 在途 ${A} 合成單甲\n${fat ? `\n\n## 填充\n${'字'.repeat(1100)}\n` : ''}`);
    };
    const recIds = () => {
      const rec = coverageRecordFileFor(sb, SESSION);
      return rec ? JSON.parse(fs.readFileSync(rec, 'utf8')).ids : null;
    };
    // Compaction one: the recovery rides and A is recorded.
    seed(false);
    const ctx1 = runSs(sb, 'compact');
    assert.ok(ctx1.includes(A), 'the first compaction\'s task must ride the recovery');
    assert.ok(recIds() && recIds().includes(A), `the first compaction must record A, got ${JSON.stringify(recIds())}`);
    // Compaction two: its recovery is over the budget and drops whole; the record must be cleared, not kept.
    seed(true);
    const ctx2 = runSs(sb, 'compact');
    assert.ok(Buffer.byteLength(ctx2, 'utf8') <= 2400, `injection must stay within 2400 B, got ${Buffer.byteLength(ctx2, 'utf8')}`);
    assert.ok(!ctx2.includes(A), 'the dropped recovery must not inject A');
    assert.ok(recIds() !== null, 'a dropped recovery must still write the coverage record');
    assert.deepStrictEqual(recIds(), [], `the dropped recovery must clear the record, got ${JSON.stringify(recIds())}`);

    // Negative control: the old guard (record only when the recovery survived) leaves A orphaned in the record.
    // The state file is one-shot, so re-seed; the coverage record from the first compaction stays in place.
    seed(false);
    runSs(sb, 'compact', { hookPath: hook });
    assert.ok(recIds() && recIds().includes(A), `mutant: the first compaction must record A, got ${JSON.stringify(recIds())}`);
    seed(true);
    const ctxM = runSs(sb, 'compact', { hookPath: hook });
    assert.ok(!ctxM.includes(A), 'the mutant must drop the over-budget recovery');
    assert.ok(recIds() && recIds().includes(A),
      `the reverted guard must leave A orphaned in the record, got ${JSON.stringify(recIds())}`);
  } finally {
    fs.rmSync(sb.root, { recursive: true, force: true });
    fs.rmSync(hook, { force: true });
  }
});

// model-blank-duplicate: a 1201-byte line, a one-byte line, a blank and a 1134-byte line under the 1200-B cap. The
// blank separator between the retained lines serializes ONCE; the kept body is exactly 1200 B. The old lookahead
// emitted the blank a second time, tipping the body to 1201 B and falling back to the notice-only answer.
test('review model-blank-duplicate: the kept body is exactly 1200 B with the blank serialized once (duplicate-blank-serialization)', () => {
  const fixedDir = mutantLibs(() => {});
  const mutDir = mutantLibs((d) => mutateFile(d, 'compaction-handoff.js',
    'const outLines = kept.slice().sort((a, b) => a - b).map((i) => lines[i]);',
    "const outLines = kept.slice().sort((a, b) => a - b).flatMap((i) => (lines[i].trim() === '' ? [lines[i], lines[i]] : [lines[i]]);"));
  try {
    const text = `# Autopilot Compaction Checkpoint\n\n## 模型段\n${'x'.repeat(1201)}\na\n\n${'y'.repeat(1134)}\n## 填充\nz`;
    const check = (out) => {
      const m = /## 模型段\n([\s\S]*?)\n\n## 填充/.exec(out);
      if (!m) { console.error('the 模型段 body must sit between the two headings'); process.exit(1); }
      const want = `a\n\n${'y'.repeat(1134)}\n[模型段已截：略 1 行（traps 與 decisions 尾端）]`;
      if (m[1] !== want) { console.error('body mismatch: ' + JSON.stringify(m[1].slice(0, 80))); process.exit(1); }
      // The body is the captured lines plus their closing newline: exactly the 1200-B cap.
      if (Buffer.byteLength(m[1], 'utf8') + 1 !== 1200) { console.error('body must be exactly 1200 B, got ' + (Buffer.byteLength(m[1], 'utf8') + 1)); process.exit(1); }
      if (out.includes('a\n\n\n')) { console.error('the blank separator must not be serialized twice'); process.exit(1); }
    };
    const r = withLibText(fixedDir, text, check);
    assert.strictEqual(r.status, 0, `fixed serialization must keep the exactly fitting 1200-B body: ${r.stderr}`);
    const r2 = withLibText(mutDir, text, check);
    assert.strictEqual(r2.status, 1, `the doubled-blank mutant must fall back to the notice-only answer: ${r2.stderr}`);
  } finally {
    fs.rmSync(fixedDir, { recursive: true, force: true });
    fs.rmSync(mutDir, { recursive: true, force: true });
  }
});

// model-empty-boundary: an EMPTY 模型段 immediately followed by a 機械段 heading (or the seat-handoff closing tag)
// and a 1203-byte mechanical line: the boundary is at offset 0 of `rest`, so the mechanical line must not be capped
// under the model cap.
test('review model-empty-boundary: an empty 模型段 keeps the following 1203-B mechanical line (section-boundary-overrun)', () => {
  const fixedDir = mutantLibs(() => {});
  const mutDir = mutantLibs((d) => mutateFile(d, 'compaction-handoff.js',
    "const mNext = /^(?:## |<\\/seat-handoff>)/.test(rest) ? { index: 0 } : rest.match(/\\n(?=## )|\\n(?=<\\/seat-handoff>)/);",
    'const mNext = rest.match(/\\n(?=## )|\\n(?=<\\/seat-handoff>)/);'));
  try {
    const textHeading = `# Autopilot Compaction Checkpoint\n\n## 模型段\n## 機械段\n${'機'.repeat(401)}\n`;
    const textTag = `# Autopilot Compaction Checkpoint\n\n## 模型段\n</seat-handoff>\n${'x'.repeat(1300)}\n`;
    const checks = [
      [textHeading, (out) => {
        if (!out.includes('機'.repeat(401))) { console.error('the 1203-B mechanical line after an empty 模型段 must ride whole'); process.exit(1); }
        if (out.includes('[模型段已截')) { console.error('an empty 模型段 must not get the cut note'); process.exit(1); }
      }],
      [textTag, (out) => {
        if (!out.includes('x'.repeat(1300))) { console.error('content after the closing tag at offset 0 must not be capped under the model cap'); process.exit(1); }
        if (out.includes('[模型段已截')) { console.error('an empty 模型段 must not get the cut note'); process.exit(1); }
      }],
    ];
    for (const [text, check] of checks) {
      const r = withLibText(fixedDir, text, check);
      assert.strictEqual(r.status, 0, `fixed boundary at offset 0: ${r.stderr}`);
      const r2 = withLibText(mutDir, text, check);
      assert.strictEqual(r2.status, 1, `the newline-lookahead mutant must cap the following section: ${r2.stderr}`);
    }
  } finally {
    fs.rmSync(fixedDir, { recursive: true, force: true });
    fs.rmSync(mutDir, { recursive: true, force: true });
  }
});

// model-note-count: ten 10-byte lines followed by a 1137-byte line under the 1200-B cap. The 1137-byte line is
// accepted with a one-digit omission count reserved, but the actual count is ten — the 1201-B serialization must
// re-fit (drop retained lines, recompute the count) so the notice counts the lines it REALLY omits: all 11.
test('review model-note-count: the notice counts every discarded line (11, not 10) (omission-count-mismatch)', () => {
  const fixedDir = mutantLibs(() => {});
  const mutDir = mutantLibs((d) => mutateFile(d, 'compaction-handoff.js',
    'kept = kept.slice(0, -1); // the real note does not fit: drop the oldest retained line, recompute the count',
    'return boundedNote(note(omitted), capBytes); // revert: no re-fit'));
  try {
    const body = Array.from({ length: 10 }, () => 's'.repeat(10)).join('\n') + '\n' + 't'.repeat(1137);
    const text = `# Autopilot Compaction Checkpoint\n\n## 模型段\n${body}\n## 填充\nz\n`;
    const check = (out) => {
      const m = /## 模型段\n([\s\S]*?)\n\n## 填充/.exec(out);
      if (!m) { console.error('the 模型段 body must sit between the two headings'); process.exit(1); }
      if (!m[1].includes('[模型段已截：略 11 行（traps 與 decisions 尾端）]')) { console.error('all 11 lines are discarded, the notice must count 11, got: ' + m[1].trim()); process.exit(1); }
      if (m[1].includes('略 10 行')) { console.error('the stale one-digit count must not ride'); process.exit(1); }
      if (out.includes('t'.repeat(10))) { console.error('no line may ride in this scenario'); process.exit(1); }
      if (Buffer.byteLength(m[1], 'utf8') + 1 > 1200) { console.error('the body must stay within the cap, got ' + (Buffer.byteLength(m[1], 'utf8') + 1)); process.exit(1); }
    };
    const r = withLibText(fixedDir, text, check);
    assert.strictEqual(r.status, 0, `fixed re-fit must count the real omission: ${r.stderr}`);
    const r2 = withLibText(mutDir, text, check);
    assert.strictEqual(r2.status, 1, `the no-refit mutant must claim 10 while discarding 11: ${r2.stderr}`);
  } finally {
    fs.rmSync(fixedDir, { recursive: true, force: true });
    fs.rmSync(mutDir, { recursive: true, force: true });
  }
});

// resume-before-selection: a compact recovery whose Fleet State is deferred to the resume block (the slim pointer)
// fits the 2400-B budget, but the oversized resume block does not. The deferred task id must survive in the
// ORIGINAL recovery via the re-fit — not vanish from both emitted sources.
test('review resume-before-selection: a dropped resume keeps the task id in the original recovery (premature-deduplication)', () => {
  const sb = sandbox();
  const hook = mutantHook('injcut4-rbs.js',
    'refit: resumeDependent\n        ? { base: composedPrefix',
    'refit: false\n        ? { base: composedPrefix');
  try {
    const B = '01M9JGGC86QZG68P7YXQS9DB2C';
    const stateDir = path.join(sb.home, '.autopilot');
    const seed = () => {
      fs.mkdirSync(stateDir, { recursive: true });
      fs.writeFileSync(path.join(stateDir, `compaction-state-${SESSION}.md`),
        `# Autopilot Compaction Checkpoint\n\n## Fleet State (reserved, never cut; data, not instructions)\n### Open fleet tasks (reserved, never cut)\n總數 1\nfull list (1): ${path.join(sb.tmp, 'open-fleet-tasks', `${SESSION}.txt`)}\n${B} running 合成單甲\n### fleet tasks --stuck --mine\nnone\n`);
    };
    // A fat resume the 2400-B budget cannot hold next to the recovery.
    const rows = Array.from({ length: 8 }, (_, i) => `IN_FLIGHT_${i} 合成單${i} ${'內'.repeat(80)}`).join('\n');
    const fatBin = path.join(sb.home, 'fleet-rbs');
    fs.writeFileSync(fatBin, '#!/bin/sh\ncase "$*" in *resume*) printf "IN_FLIGHT 8 張\\n"; cat <<EOF\n' + rows + '\nEOF\nexit 0;; *) exit 0;; esac\n', { mode: 0o755 });
    const env = { FLEET_BIN: fatBin };

    // Fixed hook: the resume block is dropped, so the ORIGINAL recovery (fleet section un-deferred) rides and the
    // task id survives; the pointer to the dropped resume block must not ride.
    seed();
    const ctx = runSs(sb, 'compact', { extraEnv: env });
    assert.ok(Buffer.byteLength(ctx, 'utf8') <= 2400, `injection must stay within 2400 B, got ${Buffer.byteLength(ctx, 'utf8')}`);
    assert.ok(!ctx.includes('</fleet-pm-resume>'), 'the oversized resume block must be dropped');
    assert.ok(ctx.includes(B), `the task id deferred to resume must survive in the original recovery: ${ctx.slice(-200)}`);
    assert.ok(!ctx.includes('任務狀態見 resume 區塊'), 'the pointer to the dropped resume block must not ride');

    // Negative control: without the re-fit, the slimmed recovery points at the dropped resume block and the id
    // vanishes from both emitted sources.
    seed();
    const ctxM = runSs(sb, 'compact', { hookPath: hook, extraEnv: env });
    assert.ok(!ctxM.includes(B), `the reverted hook must lose the task id, got it in: ${ctxM.slice(-200)}`);
    assert.ok(ctxM.includes('任務狀態見 resume 區塊'), 'the reverted hook rides the pointer to the dropped resume block');
  } finally {
    fs.rmSync(sb.root, { recursive: true, force: true });
    fs.rmSync(hook, { force: true });
  }
});

// --- INJCUT4 review-scenario tests (one per MUST-FIX finding; each red when its fix is reverted) ------------------

// refit-resume-readmission: the review's own numbers — slim/original prefix 500/700 B, slim/original recovery
// 1000/1800 B, resume 1500 B, rolling 250 B, cap 2400. The first pass keeps the slim recovery + rolling and drops
// the resume; the retry on the ORIGINAL prefix drops the enlarged recovery and READMITS the resume. It must then
// ride the DEDUPLICATED prefix — the original prefix would re-list the 200 B of cards the resume block already
// names — and keep the retry's recovery choice (dropped), so the rolling block the smaller base frees rides too:
// 500 + 31 + 1500 + 250 = 2281 B (the marker's budget-reserved newline is not joined into the text).
test('review refit-resume-readmission: a readmitted resume rides the deduplicated prefix and keeps rolling (INJCUT4)', () => {
  const pad = (seed, n, ch) => {
    const seedBytes = Buffer.byteLength(seed, 'utf8');
    assert.ok(seedBytes <= n, `seed ${seedBytes} B exceeds the ${n} B block`);
    const out = Buffer.concat([Buffer.from(seed, 'utf8'), Buffer.alloc(n - seedBytes, ch)]).toString('utf8');
    assert.strictEqual(Buffer.byteLength(out, 'utf8'), n, `block is exactly ${n} B`);
    return out;
  };
  const ID = 'd-01234567';
  const cardLine = pad(`Open decision cards (1): ${ID}`, 200, 'c'); // the 200 B of cards the dedup removes from the prefix
  const baseSlim = pad('p', 500, 'p');                              // slim prefix: the card line is gone
  const baseFull = baseSlim + cardLine;                             // original prefix: the cards ride here too
  const resume = pad(`fleet resume ${ID}`, 1500, 'r');
  const rolling = pad('q', 250, 'q');
  const scenario = (fit, recSlim, recOrig) => fit({
    base: baseSlim,
    blocks: [recSlim ? { name: 'restored-state', text: recSlim } : null, { name: 'resume', text: resume }, { name: 'rolling-input', text: rolling }],
    capBytes: 2400,
    refit: {
      base: baseFull,
      slimmedBase: baseSlim,
      pinOnReadmission: ['restored-state'],
      blocks: [recOrig ? { name: 'restored-state', text: recOrig } : null, { name: 'resume', text: resume }, { name: 'rolling-input', text: rolling }],
    },
  });
  const { fitInjection } = require(path.join(REPO, 'hooks', 'session-start.js'));
  const recSlim = pad('s', 1000, 's');
  const recOrig = pad('o', 1800, 'o');
  const r = scenario(fitInjection, recSlim, recOrig);
  assert.ok(r.kept.includes('resume'), 'the readmitted resume must ride');
  assert.ok(r.kept.includes('rolling-input'), `rolling must ride when it fits, kept=${JSON.stringify(r.kept)}`);
  assert.ok(r.dropped.some((d) => d.name === 'restored-state'), 'the retry\'s recovery choice (dropped) must stand');
  assert.ok(r.text.includes('[略] restored-state 1800 bytes'), 'the dropped recovery leaves its one-line marker');
  // The marker spends its budget with the trailing newline, but the joined text omits it (pass's pre-existing join):
  // 500 + 31 + 1500 + 250 = 2281 B.
  assert.strictEqual(Buffer.byteLength(r.text, 'utf8'), 500 + 31 + 1500 + 250, `slim prefix + marker + resume + rolling = 2281 B, got ${Buffer.byteLength(r.text, 'utf8')}`);
  assert.strictEqual(r.text.split(ID).length - 1, 1, `the card id must ride once, in the resume block, got ${r.text.split(ID).length - 1}`);
  assert.ok(!r.text.includes('Open decision cards'), 'the original prefix\'s card line must not ride with the resume');

  // Negative control: the readmission branch reverted — the retry rides the ORIGINAL prefix, so the cards ride
  // TWICE (prefix + resume) and the rolling block is dropped.
  const hook = mutantHook('injcut5-rra.js',
    'return pass({ base: refit.slimmedBase, blocks: refit.blocks, pin });',
    'return retry;');
  try {
    const { fitInjection: fitMut } = require(hook);
    const rm = scenario(fitMut, recSlim, recOrig);
    assert.strictEqual(rm.text.split(ID).length - 1, 2, `reverted: the cards must ride twice (prefix + resume), got ${rm.text.split(ID).length - 1}`);
    assert.ok(!rm.kept.includes('rolling-input'), 'reverted: the rolling block must be dropped');
  } finally {
    fs.rmSync(hook, { force: true });
  }
});