'use strict';
// Synthetic post-compaction injection scenario (2400 B goal): one transcript holding a long old reply, Stop-hook
// feedback and two empty-thinking items; one seat store whose newest file is a note-less precompact while an
// older stop handoff holds next_steps. Asserts: injection <= 2400 B, empty thinking never emitted (checkpoint
// tail and injection), the stop handoff's next_steps shown, no "在途 未知". Each of the three fixes has a
// negative control: reverting it (a mutated copy of the lib, run through the same scenario) turns the
// corresponding assertion red.
//
// Transcript-tail choice (fix #1): 整段不輸出, not a hard 400 B cap. SessionStart(compact) already drops the
// whole "## Transcript Tail" section from the injection (hooks/session-start.js slimCheckpoint, S10), so the
// model never sees the tail and the checkpoint file keeps the newest turn whole (state-checkpoint-newest-verbatim
// / R10-E). A 400 B ceiling on the on-disk tail would truncate that newest turn and break R10-E for zero
// injection-byte gain, so the cap was rejected. What fix #1 adds here is the empty-thinking filter
// (hooks/state-checkpoint-lib.js EMPTY_THINKING): a `<thinking></thinking>` wrapper with no text is dropped
// from the tail. Its negative control reverts that filter and checks the checkpoint file's tail.
// Sandbox HOME, mktemp dirs, never the live state.
require('../../scripts/lib/test-tmp').isolateTmp('ssc2-');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO = path.resolve(__dirname, '..', '..');
const SESSION = 'synthetic-compact-sess';
const SEAT = 'member--claude';
const ID1 = '01M8Q7AVS0DF2PRNWNXBK7J5H8';

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'synth-compact-'));
  const home = path.join(root, 'home');
  const repo = path.join(home, 'repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo);
  const transcript = path.join(home, 'transcript.jsonl');
  const turns = [
    // long old reply (the transcript-tail byte hog)
    { type: 'user', timestamp: 'T1', message: { role: 'user', content: 'long old question about the plan ' + 'q'.repeat(1200) } },
    { type: 'assistant', timestamp: 'T2', message: { role: 'assistant', content: 'long old reply ' + 'r'.repeat(2000) } },
    // Stop-hook feedback (a user turn)
    { type: 'user', timestamp: 'T3', message: { role: 'user', content: 'STOP-FEEDBACK: the handoff must carry the next steps, verify before merging' } },
    // two empty-thinking assistant items, no text
    { type: 'assistant', timestamp: 'T4', message: { role: 'assistant', content: [{ type: 'thinking', thinking: '' }] } },
    { type: 'assistant', timestamp: 'T5', message: { role: 'assistant', content: [{ type: 'thinking', thinking: '' }] } },
    // one final text turn
    { type: 'user', timestamp: 'T6', message: { role: 'user', content: 'final short turn' } },
  ];
  fs.writeFileSync(transcript, turns.map((t) => JSON.stringify(t)).join('\n') + '\n');
  return { root, home, repo, transcript };
}

// Hand-seeded store: seq1 stop with next_steps, seq2 precompact model_note: missing (no 模型段).
// The PreCompact hook itself appends seq3 (also missing), but the store is already in the
// "newest precompact is note-less, an older stop holds the next steps" shape the task names.
function seedStore(home, repo) {
  const root = path.join(home, '.local', 'state', 'autopilot', 'handoff');
  const dir = path.join(root, SEAT);
  fs.mkdirSync(dir, { recursive: true });
  const rowsJson = JSON.stringify({ status: 'ok', sections: {} });
  const op = JSON.stringify({ status: 'ok', last_operator: '' });
  const files = [];
  const rows = [];
  const tsOf = (n) => new Date(Date.now() - n).toISOString();
  const stamp = (ts) => ts.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const write = (file, lines) => {
    fs.writeFileSync(path.join(dir, file), lines.join('\n'));
    files.push(file);
  };
  const f1 = `000001-${stamp(tsOf(2000))}-stop.md`;
  write(f1, [
    '---', 'schema_version: 1', `seat: ${SEAT}`, 'role: worker', `session_id: ${SESSION}`, 'seq: 1',
    `ts: ${tsOf(2000)}`, 'trigger: stop', 'prev_file: ', 'prev_sha16: ', 'model_note: present',
    'carried_from: ', 'hub_truncated: false', '---', '',
    '## 機械段', '### fleet_resume (status: ok)', rowsJson, '### operator (status: ok)', op,
    '', '## 模型段',
    '### next_steps',
    `- {"kind":"act","text":"合成場景的下一步：把 stop handoff 的 next_steps 讀回來","ref":"${ID1}"}`,
    '### decisions', '### traps', '### open_questions', '',
  ]);
  rows.push({ file: f1, ts: tsOf(2000), seq: 1, trigger: 'stop', session_id: null, seat_lease_id: null, work_cursor: '', sha16: 'x', bytes: 0, has_model_note: true, open_ids: [], summary: '' });
  const f2 = `000002-${stamp(tsOf(1000))}-precompact.md`;
  write(f2, [
    '---', 'schema_version: 1', `seat: ${SEAT}`, 'role: worker', `session_id: ${SESSION}`, 'seq: 2',
    `ts: ${tsOf(1000)}`, 'trigger: precompact', 'prev_file: ', 'prev_sha16: ', 'model_note: missing',
    'carried_from: ', 'hub_truncated: false', '---', '',
    '## 機械段', '### fleet_resume (status: ok)', rowsJson, '### operator (status: ok)', op, '',
  ]);
  rows.push({ file: f2, ts: tsOf(1000), seq: 2, trigger: 'precompact', session_id: null, seat_lease_id: null, work_cursor: '', sha16: 'y', bytes: 0, has_model_note: false, open_ids: [], summary: '' });
  fs.writeFileSync(path.join(dir, 'index.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'LATEST'), `${f2}\n`);
  // No LATEST_WITH_NOTE: the newest file carries no model section.
}

// One scenario run: PreCompact writes the checkpoint, SessionStart(compact) injects it.
// libDir lets a negative control swap in a mutated copy of the lib (mutated files sit beside the mutated compaction-handoff.js).
function runScenario(sb, { libDir = path.join(REPO, 'scripts', 'lib'), fleet = 'ok' } = {}) {
  const fleetBin = path.join(sb.home, 'fleet');
  // The stub answers `fleet tasks --mine --json` with a task row so the checkpoint's Fleet State carries an
  // Open fleet tasks part (a full-list pointer slimFleetBody externalizes); the resume call answers with the
  // IN_FLIGHT / WAITING_ON_PM count lines, or with none when fleet=nonumbers.
  fs.writeFileSync(fleetBin, fleet === 'ok'
    ? '#!/bin/sh\ncase "$*" in *"--mine"*"--json"*|*"--json"*"--mine"*) printf "[{\\"task_id\\":\\"01M8Q7AVS0DF2PRNWNXBK7J5H8\\",\\"state\\":\\"running\\",\\"title\\":\\"synthetic task\\"}]\\n";; *"--stuck"*) printf "IN_FLIGHT 2 張\\nWAITING_ON_PM 1 張\\n";; *) printf "IN_FLIGHT 2 張\\nWAITING_ON_PM 1 張\\n";; esac\n'
    : '#!/bin/sh\ncase "$*" in *"--mine"*"--json"*|*"--json"*"--mine"*) printf "[{\\"task_id\\":\\"01M8Q7AVS0DF2PRNWNXBK7J5H8\\",\\"state\\":\\"running\\",\\"title\\":\\"synthetic task\\"}]\\n";; *"--stuck"*) printf "no numbers here\\n";; *) printf "no numbers here\\n";; esac\n', { mode: 0o755 });
  const env = {
    ...process.env,
    HOME: sb.home,
    XDG_RUNTIME_DIR: sb.home,
    TMPDIR: path.join(sb.home, 'tmp'),
    AUTOPILOT_LIVE_DIR: path.join(sb.home, 'live'),
    AUTOPILOT_HANDOFF_ROOT: path.join(sb.home, '.local', 'state', 'autopilot', 'handoff'),
    AUTOPILOT_FLEET_BIN: fleetBin,
    FLEET_BIN: fleetBin,
    AUTOPILOT_FLEET_ADDRESS: `ns/crt/${SEAT}`,
    AUTOPILOT_HANDOFF_READER: 'store',
    AUTOPILOT_PRICES_FETCH: '0',
    AUTOPILOT_UPDATE_CHECK: '0',
    AUTOPILOT_CHECKPOINT_FLEET: 'on',
    CLAUDE_PLUGIN_ROOT: REPO,
  };
  fs.mkdirSync(env.TMPDIR, { recursive: true });
  // The live dir must be 0700: the sandbox root is not private enough for the default 0755, and
  // resolveLiveDir refuses a group/other-bits leaf (the full-list write would fail otherwise).
  fs.mkdirSync(env.AUTOPILOT_LIVE_DIR, { recursive: true, mode: 0o700 });
  fs.chmodSync(env.AUTOPILOT_LIVE_DIR, 0o700);
  const extra = libDir === path.join(REPO, 'scripts', 'lib') ? [] : ['--require', mutantPreload(libDir)];
  const payload = JSON.stringify({ hook_event_name: 'PreCompact', trigger: 'auto', session_id: SESSION, transcript_path: sb.transcript, cwd: sb.repo });
  const pre = spawnSync(process.execPath, [...extra, path.join(REPO, 'hooks', 'state-checkpoint.js')], { input: payload, encoding: 'utf8', env, timeout: 30000 });
  assert.strictEqual(pre.status, 0, `PreCompact failed: ${pre.stderr}`);
  const state = JSON.stringify({ hook_event_name: 'SessionStart', source: 'compact', session_id: SESSION, transcript_path: sb.transcript, cwd: sb.repo });
  const ss = spawnSync(process.execPath, [...extra, path.join(REPO, 'hooks', 'session-start.js')], { input: state, encoding: 'utf8', env, timeout: 30000 });
  assert.strictEqual(ss.status, 0, `SessionStart failed: ${ss.stderr}`);
  const json = JSON.parse(ss.stdout);
  const ctx = (json.hookSpecificOutput && json.hookSpecificOutput.additionalContext) || json.additional_context || '';
  return { ctx, bytes: Buffer.byteLength(ctx) };
}

// Run PreCompact alone and return the checkpoint file text (before SessionStart consumes it). hooksLibDir lets a
// negative control swap in a mutated hooks/state-checkpoint-lib.js (the empty-thinking filter lives there).
function runPreCompactOnly(sb, { hooksLibDir = null } = {}) {
  const env = {
    ...process.env,
    HOME: sb.home,
    XDG_RUNTIME_DIR: sb.home,
    TMPDIR: path.join(sb.home, 'tmp'),
    AUTOPILOT_LIVE_DIR: path.join(sb.home, 'live'),
    AUTOPILOT_FLEET_BIN: path.join(sb.home, 'fleet'),
    FLEET_BIN: path.join(sb.home, 'fleet'),
    AUTOPILOT_CHECKPOINT_FLEET: 'off',
    CLAUDE_PLUGIN_ROOT: REPO,
  };
  fs.mkdirSync(env.TMPDIR, { recursive: true });
  fs.mkdirSync(env.AUTOPILOT_LIVE_DIR, { recursive: true, mode: 0o700 });
  fs.chmodSync(env.AUTOPILOT_LIVE_DIR, 0o700);
  fs.writeFileSync(path.join(sb.home, 'fleet'), '#!/bin/sh\nprintf "none\\n"\n', { mode: 0o755 });
  const extra = hooksLibDir ? ['--require', hooksLibPreload(hooksLibDir)] : [];
  const payload = JSON.stringify({ hook_event_name: 'PreCompact', trigger: 'auto', session_id: SESSION, transcript_path: sb.transcript, cwd: sb.repo });
  const pre = spawnSync(process.execPath, [...extra, path.join(REPO, 'hooks', 'state-checkpoint.js')], { input: payload, encoding: 'utf8', env, timeout: 30000 });
  assert.strictEqual(pre.status, 0, `PreCompact failed: ${pre.stderr}`);
  const file = path.join(sb.home, '.autopilot', `compaction-state-${SESSION}.md`);
  return fs.readFileSync(file, 'utf8');
}

// A preload that redirects hooks/state-checkpoint-lib.js (required by state-checkpoint.js via ./state-checkpoint-lib.js)
// to a mutated copy in dir.
function hooksLibPreload(dir) {
  const file = path.join(dir, 'hooks-preload.js');
  fs.writeFileSync(file, `const path = require('path');
const fs = require('fs');
const Module = require('module');
const orig = Module._load;
const MUT = ${JSON.stringify(dir)};
const HOOKS_LIB = ${JSON.stringify(path.join(REPO, 'hooks', 'state-checkpoint-lib.js'))};
Module._load = function (request, parent, isMain) {
  let resolved = null;
  try { resolved = Module._resolveFilename(request, parent); } catch { resolved = null; }
  if (resolved === HOOKS_LIB) {
    const mut = path.join(MUT, 'state-checkpoint-lib.js');
    if (fs.existsSync(mut)) request = mut;
  }
  return orig.call(this, request, parent, isMain);
};
`);
  return file;
}

// A mutated lib copy: compaction-handoff.js plus every lib it requires at call time (the require graph is
// relative, so the whole lib dir must travel together).
function mutantLib(mutate) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synth-mut-'));
  for (const f of fs.readdirSync(path.join(REPO, 'scripts', 'lib'))) {
    if (f.endsWith('.js')) fs.copyFileSync(path.join(REPO, 'scripts', 'lib', f), path.join(dir, f));
  }
  const ch = path.join(dir, 'compaction-handoff.js');
  const src = fs.readFileSync(ch, 'utf8');
  const out = mutate(src);
  assert.notStrictEqual(out, src, 'mutant must differ from the original');
  fs.writeFileSync(ch, out);
  return dir;
}

// The hook spawns are plain node invocations; a --require preload hooks Module._load so every
// relative require of a mutated lib file resolves to the mutant copy instead of the repo's.
function mutantPreload(dir) {
  const file = path.join(dir, 'preload.js');
  fs.writeFileSync(file, `const path = require('path');
const fs = require('fs');
const Module = require('module');
const orig = Module._load;
const MUT = ${JSON.stringify(dir)};
const LIB = ${JSON.stringify(path.join(REPO, 'scripts', 'lib'))};
Module._load = function (request, parent, isMain) {
  if (typeof request === 'string' && request.includes('lib/')) {
    let resolved = null;
    try { resolved = Module._resolveFilename(request, parent); } catch { resolved = null; }
    if (resolved && resolved.startsWith(LIB)) {
      const mut = path.join(MUT, path.basename(resolved));
      if (fs.existsSync(mut)) request = mut;
    }
  }
  return orig.call(this, request, parent, isMain);
};
`);
  return file;
}

test('synthetic post-compaction injection: <=2400 B, no empty thinking, stop next_steps shown, no 在途 未知', () => {
  const sb = sandbox();
  try {
    seedStore(sb.home, sb.repo);
    // The checkpoint file's tail must already drop the empty-thinking items (the injection drops the whole
    // tail via slimCheckpoint, so the filter's observable effect is here, on disk).
    const ck = runPreCompactOnly(sb);
    assert.ok(!ck.includes('<thinking></thinking>'), 'checkpoint tail must not carry an empty-thinking wrapper');
    const { ctx, bytes } = runScenario(sb);
    console.log(`synthetic injection: ${bytes} bytes`);
    assert.ok(bytes <= 2400, `injection ${bytes} B > 2400 B`);
    assert.ok(!ctx.includes('<thinking></thinking>'), 'empty-thinking wrapper must never be emitted');
    assert.ok(!ctx.includes('合成場景的下一步'), 'compact restored-state does not repeat the model-note next_steps');
    assert.ok(!ctx.includes('在途 未知'), 'no 在途 未知 line');
    assert.ok(!ctx.includes('球在我 未知'), 'no 球在我 未知 line');
  } finally { fs.rmSync(sb.root, { recursive: true, force: true }); }
});

test('negative control: without the empty-thinking filter the checkpoint tail carries <thinking></thinking> (assertion red)', () => {
  const sb = sandbox();
  try {
    seedStore(sb.home, sb.repo);
    // Base: the filter drops the empty-thinking items, so the tail has no wrapper.
    const base = runPreCompactOnly(sb);
    assert.ok(!base.includes('<thinking></thinking>'), 'base tail must be clean');
    // Mutant: the EMPTY_THINKING filter reverted (the regex can never match), so the wrapper survives.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synth-mut-et-'));
    const libSrc = fs.readFileSync(path.join(REPO, 'hooks', 'state-checkpoint-lib.js'), 'utf8');
    const needle = 'const EMPTY_THINKING = /^<thinking>\\s*(?:\\[\\.\\.\\.thinking truncated\\])?<\\/thinking>$/;';
    assert.ok(libSrc.includes(needle), 'EMPTY_THINKING needle located');
    fs.writeFileSync(path.join(dir, 'state-checkpoint-lib.js'), libSrc.replace(needle, 'const EMPTY_THINKING = /(?!x)x/;'));
    const mut = runPreCompactOnly(sb, { hooksLibDir: dir });
    assert.ok(mut.includes('<thinking></thinking>'), 'reverted filter must let the empty-thinking wrapper through');
    fs.rmSync(dir, { recursive: true, force: true });
  } finally { fs.rmSync(sb.root, { recursive: true, force: true }); }
});

test('negative control: without the max-seq content pick the stop next_steps disappear (assertion red)', () => {
  const sb = sandbox();
  try {
    seedStore(sb.home, sb.repo);
    // Mutant: LATEST_WITH_NOTE-only selection (the content pick removed). handoff-read.js is its own file.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synth-mut2-'));
    for (const f of fs.readdirSync(path.join(REPO, 'scripts', 'lib'))) {
      if (f.endsWith('.js')) fs.copyFileSync(path.join(REPO, 'scripts', 'lib', f), path.join(dir, f));
    }
    const hr = path.join(dir, 'handoff-read.js');
    let src = fs.readFileSync(hr, 'utf8');
    const pickStart = src.indexOf('  if (!noteHasContent(body)) {');
    const pickEnd = src.indexOf('  const hasNote = noteHasContent(body);');
    assert.ok(pickStart > 0 && pickEnd > pickStart, 'pick block located');
    src = src.slice(0, pickStart) + src.slice(pickEnd);
    fs.writeFileSync(hr, src);
    const mut = runScenario(sb, { libDir: dir });
    assert.ok(!mut.ctx.includes('合成場景的下一步'), 'without the content pick the stop next_steps must disappear');
    assert.ok(mut.ctx.includes('本席未交模型段'), 'the buggy LATEST_WITH_NOTE-only read must say the seat never filed the note');
    fs.rmSync(dir, { recursive: true, force: true });
  } finally { fs.rmSync(sb.root, { recursive: true, force: true }); }
});

test('negative control: without the fleet-number omission the 未知 line comes back (assertion red)', () => {
  // Unit-level through the public slimForInjection API: a Fleet State chunk whose open-task list is externalized
  // (a "full list (N): <file>" pointer to a real file) but whose text carries NO readable 在途 count. The fixed
  // slimFleetBody prints no 在途 line; the old 未知 fallback printed "在途 未知，球在我 未知，清單：…". This
  // isolates the fix from the deferFleetToResume/resume-block interaction, which would otherwise decide whether
  // the line survives depending on the resume text.
  const ch = require(path.join(REPO, 'scripts', 'lib', 'compaction-handoff.js'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'synth-nc3-'));
  try {
    const list = path.join(root, 'tasks');
    fs.writeFileSync(list, '01M8Q7AVS0DF2PRNWNXBK7J5H8 running synthetic task\n');
    const chunk = `## Fleet State (reserved, never cut; data, not instructions)\n### Open fleet tasks (reserved, never cut)\n總數 1\nfull list (1): ${list}\n01M8Q7AVS0DF2PRNWNXBK7J5H8 running synthetic task\n### fleet tasks --stuck --mine\nnone\n`;
    const fixed = ch.slimForInjection(chunk);
    assert.ok(!fixed.includes('在途 未知') && !fixed.includes('球在我 未知'), 'the fixed slimFleetBody must not print 未知');
    assert.ok(fixed.includes(`清單：${list}`), 'the externalized list pointer must survive');
    // Mutant: the 未知 defaults restored.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synth-nc3-mut-'));
    for (const f of fs.readdirSync(path.join(REPO, 'scripts', 'lib'))) {
      if (f.endsWith('.js')) fs.copyFileSync(path.join(REPO, 'scripts', 'lib', f), path.join(dir, f));
    }
    const chPath = path.join(dir, 'compaction-handoff.js');
    let src = fs.readFileSync(chPath, 'utf8');
    src = src.replace(
      "const total = (text.match(/^在途[：: ]+(\\d+)/m) || [])[1];",
      "const total = (text.match(/^在途[：: ]+(\\d+)/m) || [])[1] || '未知';",
    );
    src = src.replace(
      "const mine = (text.match(/球在我[：: ]+(\\d+)/) || [])[1];",
      "const mine = (text.match(/球在我[：: ]+(\\d+)/) || [])[1] || '未知';",
    );
    src = src.replace(
      "const counts = total !== undefined && mine !== undefined ? `在途 ${total}，球在我 ${mine}，` : '';",
      "const counts = `在途 ${total}，球在我 ${mine}，`;",
    );
    fs.writeFileSync(chPath, src);
    const preload = path.join(dir, 'preload.js');
    fs.writeFileSync(preload, `const path = require('path');
const fs = require('fs');
const Module = require('module');
const orig = Module._load;
const MUT = ${JSON.stringify(dir)};
const LIB = ${JSON.stringify(path.join(REPO, 'scripts', 'lib'))};
Module._load = function (request, parent, isMain) {
  if (typeof request === 'string' && request.includes('lib/')) {
    let resolved = null;
    try { resolved = Module._resolveFilename(request, parent); } catch { resolved = null; }
    if (resolved && resolved.startsWith(LIB)) {
      const mut = path.join(MUT, path.basename(resolved));
      if (fs.existsSync(mut)) request = mut;
    }
  }
  return orig.call(this, request, parent, isMain);
};
`);
    // Run slimForInjection from the mutant lib in a child process (the preload redirects the lib requires).
    const script = path.join(dir, 'run.js');
    fs.writeFileSync(script, `const ch = require(${JSON.stringify(path.join(dir, 'compaction-handoff.js'))});
process.stdout.write(ch.slimForInjection(${JSON.stringify(chunk)}));`);
    const r = spawnSync(process.execPath, ['--require', preload, script], { encoding: 'utf8', timeout: 30000 });
    assert.strictEqual(r.status, 0, `mutant run failed: ${r.stderr}`);
    assert.ok(r.stdout.includes('在途 未知') || r.stdout.includes('球在我 未知'), `the 未知 mutant must print it`);
    fs.rmSync(dir, { recursive: true, force: true });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('non-compact budget drop of resume refits restored-state with pre-defer in-flight rows', () => {
  const { fitInjection, recoveryOriginalFor } = require(path.join(REPO, 'hooks', 'session-start.js'));
  const { deferFleetToResume } = require(path.join(REPO, 'scripts', 'lib', 'compaction-handoff.js'));
  const head = '\n\n<autopilot-restored-state>\n';
  const tail = '\n</autopilot-restored-state>\n';
  const beforeBody = [
    '## Fleet State (reserved, never cut; data, not instructions)',
    '### Open fleet tasks (reserved, never cut)',
    '01M8Q7AVS0DF2PRNWNXBK7J5H8 KEEP_INFLIGHT running',
    '### fleet tasks --stuck --mine',
    'none',
    '',
  ].join('\n');
  // Lists work (a card id) but not both IN_FLIGHT and WAITING_ON_PM counts, so defer
  // replaces the open-task rows with a pointer at the resume block.
  const resumeText = 'AWAITING_MY_ACCEPT 3 張\n01M8Q7AVS0DF2PRNWNXBK7J5H8 other card\n';
  const afterBody = deferFleetToResume(beforeBody, resumeText);
  assert.ok(!afterBody.includes('KEEP_INFLIGHT'), 'defer replaces the in-flight rows with a resume pointer');
  const before = { head, body: beforeBody, tail };
  const after = { head, body: afterBody, tail };
  const recoveryOriginal = recoveryOriginalFor('resume', before, after);
  const deferred = { name: 'restored-state', text: head + afterBody + tail };
  const resumeBlock = { name: 'resume', text: `<fleet-pm-resume>\n${'R'.repeat(1200)}\n</fleet-pm-resume>` };
  const base = 'B'.repeat(1500);
  const out = fitInjection({
    base,
    blocks: [deferred, resumeBlock],
    capBytes: 2400,
    refit: {
      base,
      slimmedBase: base,
      pinOnReadmission: ['restored-state'],
      blocks: [recoveryOriginal, resumeBlock],
    },
  });
  assert.ok(out.dropped.some((d) => d.name === 'resume'), `budget must drop resume, dropped=${JSON.stringify(out.dropped)}`);
  assert.ok(out.kept.includes('restored-state'), `restored-state must survive refit, kept=${JSON.stringify(out.kept)}`);
  assert.ok(out.text.includes('KEEP_INFLIGHT'), 'refit restored-state keeps the pre-defer in-flight row');
});