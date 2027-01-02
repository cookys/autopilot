// fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
'use strict';
require('./tests/isolate-self.js');
// Unit tests for hooks/post-tool-chain-lib.js (BL-0241 guard-port Phase 1). The byte-for-byte comparison with
// the separate-process observers lives in hooks/tests/post-tool-chain-differential.test.sh; this file covers the
// chain mechanics with fake members: failure isolation, exit handling, output flush order, large output, TERM.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const HOOKS = __dirname;
// PTC_LIB: the differential shell test points this at a deliberately broken copy (negative controls).
const LIB = process.env.PTC_LIB || path.join(HOOKS, 'post-tool-chain-lib.js');
const { MEMBERS, runChain, capture } = require(LIB);

const fake = (impl) => ({ runHook: impl });
function run(members, mods, stdin = 'IN') {
  const out = [], err = [];
  const code = runChain({
    stdin, members, load: (s) => mods[s],
    writeOut: (b) => out.push(b), writeErr: (b) => err.push(b),
  });
  return { code, out: Buffer.concat(out).toString(), err: Buffer.concat(err).toString() };
}

test('members are forwarded in order, per stream, and every member sees the same stdin text', () => {
  const seen = [];
  const mods = {
    a: fake((t) => { seen.push(t); process.stdout.write('A-out;'); process.stderr.write('A-err;'); return 0; }),
    b: fake((t) => { seen.push(t); process.stdout.write('B-out;'); return 0; }),
    c: fake((t) => { seen.push(t); process.stderr.write('C-err;'); return 0; }),
  };
  const r = run(['a', 'b', 'c'], mods, 'PAYLOAD');
  assert.strictEqual(r.out, 'A-out;B-out;');
  assert.strictEqual(r.err, 'A-err;C-err;');
  assert.deepStrictEqual(seen, ['PAYLOAD', 'PAYLOAD', 'PAYLOAD']);
  assert.strictEqual(r.code, 0);
});

// BL-0304: the host parses stdout only when it is ONE JSON object. Pure additionalContext objects are held and merged.
const ctxObj = (event, text) => `${JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } })}\n`;
test('two pure additionalContext outputs become ONE JSON object (texts joined by newline, registration order)', () => {
  const mods = {
    a: fake(() => { process.stdout.write(ctxObj('PostToolUse', 'first')); return 0; }),
    quiet: fake(() => 0),
    b: fake(() => { process.stdout.write(ctxObj('PostToolUse', 'second')); return 0; }),
  };
  const r = run(['a', 'quiet', 'b'], mods);
  assert.strictEqual(r.out, ctxObj('PostToolUse', 'first\nsecond'));
  assert.doesNotThrow(() => JSON.parse(r.out), 'the whole stdout parses as one object');
});

test('a single pure additionalContext output is written byte-for-byte; other stdout is forwarded at once and in order', () => {
  const one = ctxObj('PostToolUse', 'only');
  const mods = {
    a: fake(() => { process.stdout.write(one); return 0; }),
    b: fake(() => { process.stdout.write('plain;'); return 0; }),
  };
  const r = run(['a', 'b'], mods);
  assert.strictEqual(r.out, `plain;${one}`);
  const r2 = run(['a'], mods);
  assert.strictEqual(r2.out, one);
});

test('an object with a permissionDecision, extra keys or a different event is never merged', () => {
  const dec = `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'x' } })}\n`;
  const mods = {
    a: fake(() => { process.stdout.write(dec); return 0; }),
    b: fake(() => { process.stdout.write(ctxObj('PostToolUse', 'ctx')); return 0; }),
    c: fake(() => { process.stdout.write(ctxObj('PreToolUse', 'other')); return 0; }),
  };
  assert.strictEqual(run(['a', 'b'], mods).out, dec + ctxObj('PostToolUse', 'ctx'));
  assert.strictEqual(run(['b', 'c'], mods).out, ctxObj('PostToolUse', 'ctx') + ctxObj('PreToolUse', 'other'));
});

test('a member that throws fails open: one note on stderr, the others still run, status 0', () => {
  const mods = {
    a: fake(() => { process.stdout.write('A;'); return 0; }),
    boom: fake(() => { throw new Error('kaput'); }),
    c: fake(() => { process.stdout.write('C;'); return 0; }),
  };
  const r = run(['a', 'boom', 'c'], mods);
  assert.strictEqual(r.out, 'A;C;');
  assert.strictEqual(r.err, 'post-tool-chain: member fail-open: kaput\n');
  assert.strictEqual(r.code, 0);
});

test('a member that cannot be loaded or exports no runHook fails open the same way', () => {
  const mods = { a: fake(() => 0), nofn: {} };
  const r = run(['missing', 'nofn', 'a'], mods);
  assert.match(r.err, /member fail-open: .*\n.*exports no runHook/s);
  assert.strictEqual(r.code, 0);
});

test('chain exits with the highest member status; a direct process.exit ends only that member', () => {
  const mods = {
    a: fake(() => 0),
    b: fake(() => { process.stdout.write('B;'); process.exit(2); }),
    c: fake(() => { process.stdout.write('C;'); return 1; }),
  };
  const r = run(['a', 'b', 'c'], mods);
  assert.strictEqual(r.code, 2);
  assert.strictEqual(r.out, 'B;C;');
});

test('stdout/stderr/exit are restored after every member, including a throwing one', () => {
  const w = process.stdout.write, e = process.stderr.write, x = process.exit;
  run(['boom', 'ok'], { boom: fake(() => { throw new Error('x'); }), ok: fake(() => { process.exit(0); }) });
  assert.strictEqual(process.stdout.write, w);
  assert.strictEqual(process.stderr.write, e);
  assert.strictEqual(process.exit, x);
  const c = capture(() => 7);
  assert.strictEqual(c.code, 7);
  assert.strictEqual(process.stdout.write, w);
});

test('a member that writes nothing emits nothing (empty output stays empty)', () => {
  const calls = [];
  const out = [];
  runChain({ stdin: '', members: ['a'], load: () => fake(() => 0), writeOut: (b) => { calls.push('o'); out.push(b); }, writeErr: () => calls.push('e') });
  assert.deepStrictEqual(calls, []);
});

test('non-JSON, binary and multi-byte output is forwarded byte for byte', () => {
  const bytes = Buffer.from([0x00, 0xff, 0xfe, 0x0a, 0xe2, 0x80, 0x94]);
  const mods = { a: fake(() => { process.stdout.write(bytes); process.stdout.write('—', 'utf8'); return 0; }) };
  const out = [];
  runChain({ stdin: '', members: ['a'], load: (s) => mods[s], writeOut: (b) => out.push(b), writeErr: () => {} });
  assert.ok(Buffer.concat(out).equals(Buffer.concat([bytes, Buffer.from('—')])));
});

test('exit statuses are normalised the way a separate process would exit (-1 -> 255, 256 -> 0, "3" -> 3)', () => {
  const st = (v) => run(['a'], { a: fake(() => v) }).code;
  assert.strictEqual(st(-1), 255);
  assert.strictEqual(st(256), 0);
  assert.strictEqual(st(257), 1);
  assert.strictEqual(st('3'), 3);
  assert.strictEqual(st(undefined), 0);
  // process.exit(-1) inside a member counts as 255 and beats a later 1
  const r = run(['a', 'b'], { a: fake(() => { process.exit(-1); }), b: fake(() => 1) });
  assert.strictEqual(r.code, 255);
  // anything Node would reject (non-integer, NaN, boolean, non-numeric string) fails that member open, status 0
  for (const bad of [1.5, NaN, true, 'abc']) {
    const rr = run(['a'], { a: fake(() => bad) });
    assert.strictEqual(rr.code, 0, `status for ${String(bad)}`);
    assert.match(rr.err, /member fail-open: The (value of )?"code"/);
  }
  const rp = run(['a'], { a: fake(() => { process.exit(1.5); }) });
  assert.match(rp.err, /member fail-open/);
});

// Exit-code semantics are Node's own: the chain hands the value to process.exitCode (Node's setter validates and converts) and
// the expected result is what the hook gets as its OWN process (`node -e` running the same statements). Valid values must give
// the identical exit code; values Node rejects make the standalone process die with status 1 and Node's error, which in the
// chain is a fail-open member (status 0) carrying the SAME Node error text.
const CODE_VALUES = ['"3.0"', '"3e0"', '"0x03"', '"0b11"', '"0o3"', '"-1.0"', '" 3 "', '"7"', '3', '-1', '255', '256', '257', 'undefined', 'null',
  '"abc"', '""', '3.5', '1e30', '"1e30"', 'NaN', 'Infinity', 'true', '{}'];
const standalone = (stmt) => {
  const r = spawnSync(process.execPath, ['-e', stmt], { encoding: 'utf8' });
  return { code: r.status, err: r.stderr };
};
const nodeMsg = (stderr) => { const m = /^(?:Uncaught )?(?:RangeError|TypeError)[^\n]*?: (.+)$/m.exec(stderr) || /(The "code" argument[^\n]*)/.exec(stderr); return m ? m[1].replace(/ \[ERR_[A-Z_]+\]$/, '') : null; };
for (const style of ['return', 'exit']) {
  test(`exit code semantics equal the hook running alone (${style} style, every value)`, () => {
    for (const v of CODE_VALUES) {
      const alone = standalone(style === 'return' ? `process.exit((() => (${v}))())` : `process.exit(${v})`);
      const impl = style === 'return' ? new Function(`return (${v});`) : new Function(`process.exit(${v});`);
      const r = run(['a'], { a: fake(impl) });
      if (alone.code === 1 && /ERR_(INVALID_ARG_TYPE|OUT_OF_RANGE)/.test(alone.err)) {
        assert.strictEqual(r.code, 0, `${v}: rejected by Node -> fail-open status`);
        const msg = nodeMsg(alone.err);
        assert.ok(msg && r.err.includes(msg), `${v}: chain diagnostic carries Node's error text (${msg}) got ${r.err}`);
      } else {
        assert.strictEqual(r.code, alone.code, `${v}: chain status equals the standalone status`);
        assert.strictEqual(r.err, '', `${v}: no diagnostic`);
      }
    }
  });
}
test('process.exit() with no argument takes the exitCode the member set; process.exit(undefined) clears it (as alone)', () => {
  const alone = standalone('process.exitCode = 7; process.exit()');
  assert.strictEqual(alone.code, 7);
  assert.strictEqual(run(['a'], { a: fake(() => { process.exitCode = 7; process.exit(); }) }).code, 7);
  const alone2 = standalone('process.exitCode = 7; process.exit(undefined)');
  assert.strictEqual(run(['a'], { a: fake(() => { process.exitCode = 7; process.exit(undefined); }) }).code, alone2.code);
  // and a member returning normally after setting exitCode: alone it is process.exit(<return value>) -> the return value wins
  const alone3 = standalone('process.exitCode = 7; process.exit((() => 0)())');
  assert.strictEqual(run(['a'], { a: fake(() => { process.exitCode = 7; return 0; }) }).code, alone3.code);
  // the member's exitCode does not leak into the next member
  assert.strictEqual(run(['a', 'b'], { a: fake(() => { process.exitCode = 9; return 0; }), b: fake(() => { process.exit(); }) }).code, 0);
});

// --- isolation between members (same process): env, exitCode, listeners, module state ---
test('a member cannot leak process.env into the next one', () => {
  const seen = [];
  run(['a', 'b'], {
    a: fake(() => { process.env.PTC_LEAK = 'x'; delete process.env.PATH_PTC_NONE; process.env.HOME_PTC_CHANGED = 'new'; return 0; }),
    b: fake(() => { seen.push(process.env.PTC_LEAK, process.env.HOME_PTC_CHANGED); return 0; }),
  });
  assert.deepStrictEqual(seen, [undefined, undefined]);
  assert.strictEqual(process.env.PTC_LEAK, undefined);
});

test('a member that changes or deletes an existing env var gets it back', () => {
  process.env.PTC_KEEP = 'orig';
  const seen = [];
  try {
    run(['a', 'b'], {
      a: fake(() => { process.env.PTC_KEEP = 'changed'; return 0; }),
      b: fake(() => { seen.push(process.env.PTC_KEEP); delete process.env.PTC_KEEP; return 0; }),
    });
    assert.deepStrictEqual(seen, ['orig']);
    assert.strictEqual(process.env.PTC_KEEP, 'orig');
  } finally { delete process.env.PTC_KEEP; }
});

test('a member cannot leak process.exitCode', () => {
  const before = process.exitCode;
  const seen = [];
  const r = run(['a', 'b'], {
    a: fake(() => { process.exitCode = 9; return 0; }),
    b: fake(() => { seen.push(process.exitCode); return 0; }),
  });
  assert.deepStrictEqual(seen, [before]);
  assert.strictEqual(process.exitCode, before);
  assert.strictEqual(r.code, 0);
});

test('a member cannot leave process event listeners behind (added ones removed, removed ones restored)', () => {
  const keep = () => {};
  process.on('ptc-test-event', keep);
  try {
    const counts = [];
    run(['a', 'b', 'c'], {
      a: fake(() => { process.on('ptc-test-event', () => {}); process.on('ptc-other-event', () => {}); return 0; }),
      b: fake(() => { counts.push([process.listenerCount('ptc-test-event'), process.listenerCount('ptc-other-event')]); process.removeAllListeners('ptc-test-event'); return 0; }),
      c: fake(() => { counts.push([process.listenerCount('ptc-test-event'), process.listenerCount('ptc-other-event')]); return 0; }),
    });
    assert.deepStrictEqual(counts, [[1, 0], [1, 0]]);
    assert.deepStrictEqual(process.listeners('ptc-test-event'), [keep]);
  } finally { process.removeAllListeners('ptc-test-event'); }
});

test('a once() listener stays once after a member touches the listeners of that event', () => {
  let calls = 0;
  process.once('ptc-once-event', () => { calls++; });
  try {
    run(['a'], { a: fake(() => { process.on('ptc-once-event', () => {}); return 0; }) });
    process.emit('ptc-once-event');
    process.emit('ptc-once-event');
    assert.strictEqual(calls, 1);
  } finally { process.removeAllListeners('ptc-once-event'); }
});

test('a once() listener fired by one member can fire again for the next member (a separate process starts with a fresh one)', () => {
  let calls = 0;
  process.once('ptc-once-fire', () => { calls++; });
  try {
    run(['a', 'b'], {
      a: fake(() => { process.emit('ptc-once-fire'); return 0; }),
      b: fake(() => { process.emit('ptc-once-fire'); return 0; }),
    });
    assert.strictEqual(calls, 2, 'fired once per member');
    // and it is still a once listener afterwards: one more emit fires it, the next does not
    process.emit('ptc-once-fire');
    process.emit('ptc-once-fire');
    assert.strictEqual(calls, 3);
  } finally { process.removeAllListeners('ptc-once-fire'); }
});

test('a shared module PRELOADED before the chain started is fresh for every member', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptc-pre-'));
  try {
    const lib = path.join(dir, 'preloaded-lib.js');
    fs.writeFileSync(lib, "'use strict'; let hits = 0; module.exports = { TAIL: 256, bump() { return ++hits; } };\n");
    const pre = require(lib); // loaded before runChain, as an embedder or an earlier step could have
    assert.strictEqual(pre.TAIL, 256);
    const seen = [];
    const mods = {
      a: fake(() => { const l = require(lib); seen.push([l.TAIL, l.bump()]); l.TAIL = 123; l.bump(); return 0; }),
      b: fake(() => { const l = require(lib); seen.push([l.TAIL, l.bump()]); return 0; }),
    };
    run(['a', 'b'], mods);
    assert.deepStrictEqual(seen, [[256, 1], [256, 1]]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('module-level state a member mutates (a shared lib, like transcript-reader-lib TAIL_WINDOW_BYTES) starts fresh for the next member', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptc-mod-'));
  try {
    const lib = path.join(dir, 'shared-lib.js');
    fs.writeFileSync(lib, "'use strict'; let hits = 0; module.exports = { TAIL: 256, bump() { return ++hits; } };\n");
    const seen = [];
    const mods = {
      a: fake(() => { const l = require(lib); l.TAIL = 200; l.bump(); l.bump(); return 0; }),
      b: fake(() => { const l = require(lib); seen.push([l.TAIL, l.bump()]); return 0; }),
    };
    run(['a', 'b'], mods);
    assert.deepStrictEqual(seen, [[256, 1]]);
    assert.ok(!(lib in require.cache), 'module loaded by a member is not left in the cache');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the real hook modules can run in reverse order: each member behaves the same wherever it sits', () => {
  // members are independent: reversing the list only reverses the per-stream concatenation
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ptc-rev-'));
  try {
    const script = path.join(tmpHome, 'drive.js');
    fs.writeFileSync(script, `const { runChain, MEMBERS } = require(${JSON.stringify(LIB)});
const payload = JSON.stringify({ hook_event_name: 'PostToolUse', session_id: 's', tool_name: 'Bash', tool_input: { command: 'false' }, exit_code: 1, tool_response: 'x' });
const go = (members) => { const o = []; const e = []; const code = runChain({ stdin: payload, members, writeOut: (b) => o.push(String(b)), writeErr: (b) => e.push(String(b)) }); return { code, o, e }; };
const fwd = go(MEMBERS);
const rev = go(MEMBERS.slice().reverse());
const all = go(MEMBERS); // third run: failure counter is now 3
console.log(JSON.stringify({ fwd, rev, all }));`);
    const env = { PATH: process.env.PATH, HOME: path.join(tmpHome, 'home'), TMPDIR: tmpHome, AUTOPILOT_LIVE_DIR: path.join(tmpHome, 'live') };
    fs.mkdirSync(env.HOME);
    const r = spawnSync(process.execPath, [script], { cwd: tmpHome, env, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.strictEqual(j.fwd.code, 0);
    assert.strictEqual(j.rev.code, 0);
    // forward run was the 1st failure (silent), reverse the 2nd (L1 text), third the 3rd (L2 text): the counter
    // advanced identically no matter where failure-escalation sat in the list
    assert.strictEqual(j.fwd.o.join(''), '');
    assert.match(j.rev.o.join(''), /Failure Escalation — L1/);
    assert.match(j.all.o.join(''), /Failure Escalation — L2/);
  } finally { fs.rmSync(tmpHome, { recursive: true, force: true }); }
});

// --- real process tests: large output through a slow pipe, TERM, no residue ---
function childScript(dir, body) {
  const f = path.join(dir, 'child.js');
  fs.writeFileSync(f, `'use strict';\nconst { runChain } = require(${JSON.stringify(LIB)});\n${body}\n`);
  return f;
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ptc-unit-'));

test('a 3 MB output through a slowly-read pipe arrives complete, in order, and the chain exits 0', async () => {
  const dir = tmp();
  try {
    const f = childScript(dir, `
const big = Buffer.alloc(3 * 1024 * 1024, 'x'); big[0] = 0x41; big[big.length - 1] = 0x5a;
const mods = { a: { runHook() { process.stdout.write(big); return 0; } }, b: { runHook() { process.stdout.write('TAIL'); return 0; } } };
process.exit(runChain({ stdin: '', members: ['a', 'b'], load: (s) => mods[s] }));`);
    const c = spawn(process.execPath, [f], { stdio: ['ignore', 'pipe', 'inherit'] });
    const chunks = [];
    c.stdout.pause();
    await new Promise((r) => setTimeout(r, 300)); // let the pipe fill so the child hits EAGAIN / blocking
    c.stdout.on('data', (d) => chunks.push(d));
    c.stdout.resume();
    const code = await new Promise((r) => c.on('close', r));
    const all = Buffer.concat(chunks);
    assert.strictEqual(code, 0);
    assert.strictEqual(all.length, 3 * 1024 * 1024 + 4);
    assert.strictEqual(all[0], 0x41);
    assert.strictEqual(all.subarray(all.length - 5).toString(), 'ZTAIL');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('SIGTERM during a later member: earlier member bytes were already flushed, the chain dies, nothing is left behind', async () => {
  const dir = tmp();
  try {
    const f = childScript(dir, `
const mods = {
  a: { runHook() { process.stdout.write('FIRST-DONE\\n'); return 0; } },
  hang: { runHook() { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000); return 0; } },
  never: { runHook() { process.stdout.write('SHOULD-NOT-RUN\\n'); return 0; } },
};
process.exit(runChain({ stdin: '', members: ['a', 'hang', 'never'], load: (s) => mods[s] }));`);
    const before = fs.readdirSync(dir).sort();
    const c = spawn(process.execPath, [f], { stdio: ['ignore', 'pipe', 'pipe'] });
    let got = '';
    await new Promise((res) => c.stdout.on('data', (d) => { got += d; if (got.includes('FIRST-DONE')) res(); }));
    process.kill(c.pid, 'SIGTERM');
    const [code, sig] = await new Promise((r) => c.on('close', (cd, sg) => r([cd, sg])));
    assert.strictEqual(sig, 'SIGTERM');
    assert.strictEqual(code, null);
    assert.ok(!got.includes('SHOULD-NOT-RUN'));
    assert.deepStrictEqual(fs.readdirSync(dir).sort(), before, 'no temp files left in the working dir');
    assert.ok(!fs.existsSync(`/proc/${c.pid}`), 'no orphan process');
    // the sequential chain starts no child processes of its own: nothing could have been orphaned
    assert.ok(!/spawn|exec/.test(runChain.toString()), 'runChain spawns nothing');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('EPIPE on the host side does not stop the remaining members from running', async () => {
  const dir = tmp();
  try {
    const marker = path.join(dir, 'ran-b');
    const f = childScript(dir, `
const fs = require('fs');
const mods = {
  a: { runHook() { process.stdout.write('x'.repeat(200000)); return 0; } },
  b: { runHook() { fs.writeFileSync(${JSON.stringify(marker)}, '1'); return 0; } },
};
process.exit(runChain({ stdin: '', members: ['a', 'b'], load: (s) => mods[s] }));`);
    const c = spawn(process.execPath, [f], { stdio: ['ignore', 'pipe', 'ignore'] });
    c.stdout.destroy(); // reader goes away immediately
    const code = await new Promise((r) => c.on('close', r));
    assert.strictEqual(code, 0);
    assert.ok(fs.existsSync(marker), 'member b still ran after the host closed the pipe');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('CLI: unknown member names fail open (exit 0, one stderr line) and run nothing', () => {
  const r = spawnSync(process.execPath, [path.join(HOOKS, 'post-tool-chain.js'), 'rm-rf'], { input: '{}', encoding: 'utf8' });
  assert.strictEqual(r.status, 0);
  assert.match(r.stderr, /unknown member\(s\): rm-rf/);
  assert.strictEqual(r.stdout, '');
});

// A tombstoned name (log-error, removed 2026-12-25) is dropped silently; an unknown name is warned about and
// skipped; a known neighbour still runs. All-unknown does not fall back to the default set.
test('CLI: one unknown sequential name is skipped and the known member still runs', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ptc-skip-seq-'));
  const payload = JSON.stringify({
    hook_event_name: 'PostToolUse', tool_name: 'Bash', cwd: home,
    tool_input: { command: 'echo boom' }, tool_response: 'fatal error from the tool', is_error: true, exit_code: 1,
  });
  const r = spawnSync(process.execPath, [path.join(HOOKS, 'post-tool-chain.js'), 'rm-rf', 'failure-escalation'], {
    input: payload, encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home },
  });
  try {
    assert.strictEqual(r.status, 0);
    assert.match(r.stderr, /unknown member\(s\): rm-rf/);
    assert.strictEqual(fs.readdirSync(path.join(home, '.autopilot')).filter((f) => f.startsWith('.failure_count_')).length, 1, 'failure-escalation still ran');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('CLI: the tombstoned log-error and intent-capture names are accepted without an unknown-member line and run nothing', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ptc-tombstone-seq-'));
  const payload = JSON.stringify({
    hook_event_name: 'PostToolUse', tool_name: 'Bash', cwd: home,
    tool_input: { command: 'echo boom' }, tool_response: 'fatal error from the tool', is_error: true,
  });
  const r = spawnSync(process.execPath, [path.join(HOOKS, 'post-tool-chain.js'), 'audit-log', 'log-error', 'intent-capture'], {
    input: payload, encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home },
  });
  try {
    assert.strictEqual(r.status, 0);
    assert.doesNotMatch(r.stderr, /unknown member/);
    assert.equal(fs.existsSync(path.join(home, '.claude', 'bash-commands.log')), false, 'audit-log writes no command log');
    assert.equal(fs.existsSync(path.join(home, '.claude', 'error-log.md')), false, 'log-error writes no error log');
    assert.equal(fs.existsSync(path.join(home, '.autopilot', 'intent')), false, 'intent-capture writes no intent dir');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('CLI: one unknown --parallel name is skipped and the known member still runs', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ptc-skip-par-'));
  const payload = JSON.stringify({
    hook_event_name: 'PostToolUse', tool_name: 'Bash', cwd: home,
    tool_input: { command: 'echo boom' }, tool_response: 'fatal error from the tool', is_error: true, exit_code: 1,
  });
  const r = spawnSync(process.execPath, [path.join(HOOKS, 'post-tool-chain.js'), '--parallel', 'not-a-member', 'failure-escalation'], {
    input: payload, encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home },
  });
  try {
    assert.strictEqual(r.status, 0);
    assert.match(r.stderr, /unknown member\(s\): not-a-member/);
    assert.strictEqual(fs.readdirSync(path.join(home, '.autopilot')).filter((f) => f.startsWith('.failure_count_')).length, 1, 'failure-escalation still ran');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('CLI: --parallel names that are all unknown run nothing and do not fall back to the default set', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ptc-skip-none-'));
  const payload = JSON.stringify({
    hook_event_name: 'PostToolUse', tool_name: 'Bash', cwd: home,
    tool_input: { command: 'echo boom' }, tool_response: 'fatal error from the tool', is_error: true,
  });
  const r = spawnSync(process.execPath, [path.join(HOOKS, 'post-tool-chain.js'), '--parallel', 'rm-rf', 'also-gone'], {
    input: payload, encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home },
  });
  try {
    assert.strictEqual(r.status, 0);
    assert.match(r.stderr, /unknown member\(s\): rm-rf, also-gone/);
    assert.strictEqual(r.stdout, '');
    assert.equal(fs.existsSync(path.join(home, '.claude', 'error-log.md')), false);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

// --- wiring tripwires ---
// One `.*` PostToolUse registration runs every chain member; none of them is also registered directly, except a
// FOLDED_MEMBERS command behind the switch that makes it exit while the chain runs the member.
const FOLD_GUARD = '[ "${AUTOPILOT_HOOK_FOLD:-1}" = 0 ] || [ "${AUTOPILOT_HOOK_CHAIN:-}" = 0 ] || exit 0; exec ';
function wiringOk(members, hooksJson) {
  const { unwrapHookCommand } = require(path.join(HOOKS, '..', 'scripts', 'lib', 'chain-command.js'));
  const cmds = hooksJson.hooks.PostToolUse.flatMap((m) => m.hooks.map((h) => h.command));
  const star = hooksJson.hooks.PostToolUse.filter((m) => m.matcher === '.*').flatMap((m) => m.hooks.map((h) => h.command));
  const chain = star.filter((c) => c.includes('post-tool-chain'));
  if (chain.length !== 1) return false;
  const argv = unwrapHookCommand(chain[0]).replace(/^.*post-tool-chain\.js/, '').trim().split(/\s+/).filter(Boolean);
  if (JSON.stringify(argv) !== JSON.stringify(['--parallel', ...members])) return false;
  const folded = require(LIB).FOLDED_MEMBERS;
  return !cmds.some((c) => members.some((m) => new RegExp(`hooks/${m}\\.js`).test(c)
    && !(folded.includes(m) && c.startsWith(FOLD_GUARD))));
}

test('hooks.json registers one parallel chain for every PARALLEL_MEMBERS hook', () => {
  const hooksJson = JSON.parse(fs.readFileSync(path.join(HOOKS, 'hooks.json'), 'utf8'));
  const members = require(LIB).PARALLEL_MEMBERS;
  assert.ok(wiringOk(members, hooksJson));
  // reload-watch registers on its own via fleet-hook-run.sh (fleet-hookq), so it is no longer a chain member
  for (const m of MEMBERS.filter((x) => x !== 'reload-watch')) assert.ok(members.includes(m), `${m} is still wired`);
  // negative controls: dropping a member, or registering one directly as well, is detected
  assert.ok(!wiringOk(members.slice(1), hooksJson));
  const dup = JSON.parse(JSON.stringify(hooksJson));
  dup.hooks.PostToolUse[0].hooks.push({ type: 'command', command: 'node ${CLAUDE_PLUGIN_ROOT}/hooks/audit-log.js' });
  assert.ok(!wiringOk(members, dup));
  // a folded member's own command without the switch would run it twice
  const unguarded = JSON.parse(JSON.stringify(hooksJson).split(JSON.stringify(FOLD_GUARD).slice(1, -1)).join(''));
  assert.ok(!wiringOk(members, unguarded));
});

// --- parallel mode: one process per tool call, each hook in its own worker (the hooks.json registration) ---
const { PARALLEL_MEMBERS, PARALLEL_SPEC } = require(LIB);

const parTmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
function parEnv(extra = {}) {
  const d = parTmp('ptc-par-');
  for (const k of ['home', 'tmp', 'state', 'config', 'run', 'work']) fs.mkdirSync(path.join(d, k), { mode: 0o700 });
  return {
    work: path.join(d, 'work'),
    env: {
      PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, LANG: 'C', HOME: path.join(d, 'home'), TMPDIR: path.join(d, 'tmp'),
      XDG_STATE_HOME: path.join(d, 'state'), XDG_CONFIG_HOME: path.join(d, 'config'), XDG_RUNTIME_DIR: path.join(d, 'run'),
      AUTOPILOT_GUARD_STATS: 'off', AUTOPILOT_TEST_RUN_GUARD: '1', ...extra,
    },
  };
}
// The old configuration: one process per registration whose matcher hits the tool (three observers shared one).
const hit = (stem, tool) => new RegExp(`^(?:${PARALLEL_SPEC[stem].matcher})$`).test(tool);
const OBSERVERS = ['audit-log', 'failure-escalation'];
function runOld(dir, members, input, env, killMs = 20000) {
  const tool = JSON.parse(input).tool_name;
  const units = [];
  // the real observers share one chain process in the old shape; stand-in scripts in a fake dir run one process each
  const obs = dir === HOOKS ? members.filter((s) => OBSERVERS.includes(s)) : [];
  if (obs.length) units.push({ stem: obs[0], argv: [path.join(HOOKS, 'post-tool-chain.js'), ...obs] });
  for (const s of members) {
    if ((dir === HOOKS && OBSERVERS.includes(s)) || !hit(s, tool)) continue;
    units.push({ stem: s, argv: [path.join(dir, `${s}.js`), ...PARALLEL_SPEC[s].args] });
  }
  return units.map(({ stem, argv }) => {
    const r = spawnSync(process.execPath, argv, { input, env, cwd: env.PTC_CWD, encoding: 'utf8', timeout: killMs, killSignal: 'SIGKILL' });
    const timedOut = r.status === null;
    return { stem, code: timedOut ? 0 : r.status, out: timedOut ? '' : r.stdout, err: r.stderr };
  });
}
function runNew(members, input, env, script = path.join(HOOKS, 'post-tool-chain.js')) {
  return spawnSync(process.execPath, [script, '--parallel', ...members], { input, env, cwd: env.PTC_CWD, encoding: 'utf8', timeout: 20000, killSignal: 'SIGKILL' });
}
// What the host would take from a set of per-hook results.
function effects(results) {
  const e = { context: [], updated: [], blocked: [] };
  for (const r of results) {
    if (r.code === 2) e.blocked.push(r.err.trim());
    if (r.code !== 0 || !r.out.trim()) continue;
    let o; try { o = JSON.parse(r.out); } catch { continue; }
    const h = o.hookSpecificOutput || {};
    if (h.additionalContext) e.context.push(h.additionalContext);
    if (h.updatedToolOutput) e.updated.push(h.updatedToolOutput);
    if (o.decision === 'block') e.blocked.push(String(o.reason || '').trim());
  }
  return { context: e.context.join('\n'), updated: e.updated, blocked: e.blocked.join('\n') };
}
const chainEffects = (r) => effects([{ code: r.status, out: r.stdout, err: r.stderr }]);

test('parallel: real hooks, old per-hook registrations and the chain give the same context, rewritten output, block and exit', () => {
  const payload = (tool, i) => ({
    session_id: 'ptc-par-1', hook_event_name: 'PostToolUse', tool_name: tool, tool_use_id: `t${i}`,
    tool_input: tool === 'Bash' ? { command: 'false' } : { file_path: '/nonexistent/a.txt', old_string: 'a', new_string: 'b' },
    tool_response: tool === 'Bash' ? { stdout: `contact someone${'@'}fixture.test`, stderr: 'boom', exit_code: 1, interrupted: false } : { success: true },
    ...(tool === 'Bash' ? { exit_code: 1 } : {}),
  });
  const knobs = { AUTOPILOT_ADVISORY_BRIDGE_SUGGEST_COMPACT: 'inject', COMPACT_THRESHOLD: '2' };
  const old = parEnv(knobs); const neu = parEnv(knobs);
  let sawContext = false; let sawUpdate = false;
  ['Bash', 'Bash', 'Bash', 'Edit', 'Edit', 'mcp__fleet__send'].forEach((tool, i) => {
    const input = JSON.stringify({ ...payload(tool, i), cwd: '/' });
    const a = runOld(HOOKS, PARALLEL_MEMBERS.filter((s) => s !== 'opt-in-multiplexer'), input, old.env);
    const b = runNew(PARALLEL_MEMBERS, input, neu.env);
    assert.strictEqual(b.status, Math.max(...a.map((r) => r.code)), `${tool}#${i} exit: ${b.stderr}`);
    assert.deepStrictEqual(chainEffects(b), effects(a), `${tool}#${i}`);
    assert.doesNotMatch(b.stderr, /timed out|Error:/, `${tool}#${i}`);
    sawContext = sawContext || !!chainEffects(b).context;
    sawUpdate = sawUpdate || chainEffects(b).updated.length > 0;
  });
  assert.ok(sawContext && sawUpdate, `the corpus exercises context (${sawContext}) and output rewrite (${sawUpdate})`);
});

// Tombstone contract (log-error and intent-capture removed 2026-12-25): a seat that has not reloaded still passes the
// OLD registration argv, both tombstoned names included. The chain must take the same bytes and exit code as the new
// list, redact as before, keep every other member running and write none of the removed hooks' files (error-log.md,
// bash-commands.log, intent/<sha1>.json). Negative control: without the tombstone acceptance in post-tool-chain.js
// (isKnown), the "unknown member(s)" line comes back and this test goes red.
test('parallel: the old registration argv (with log-error and intent-capture) gives the same bytes, redaction and exit as the new list', () => {
  const payload = (i) => JSON.stringify({
    session_id: 'ptc-tombstone', hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: `t${i}`,
    tool_input: { command: 'false' }, cwd: '/',
    tool_response: { stdout: `contact someone${'@'}fixture.test`, stderr: 'boom', exit_code: 1, interrupted: false },
    exit_code: 1,
  });
  const OLD_LIST = ['intent-capture', 'audit-log', 'log-error', 'failure-escalation', 'opt-in-multiplexer', 'secret-output-redact', 'suggest-compact', 'pm-output-cap'];
  const TOMBSTONED = (s) => s === 'log-error' || s === 'intent-capture' || s === 'suggest-compact';
  const oldEnv = parEnv(); const newEnv = parEnv();
  const withTomb = runNew(OLD_LIST, payload(1), oldEnv.env);
  const withoutTomb = runNew(OLD_LIST.filter((s) => !TOMBSTONED(s)), payload(1), newEnv.env);
  assert.strictEqual(withTomb.status, withoutTomb.status, `exit: ${withTomb.stderr}`);
  assert.strictEqual(withTomb.stdout.toString(), withoutTomb.stdout.toString(), 'stdout bytes');
  assert.doesNotMatch(withTomb.stderr, /unknown member/);
  // secret-output-redact still ran: the email came back masked as an updatedToolOutput, not verbatim
  const out = JSON.parse(withTomb.stdout);
  const updated = out.hookSpecificOutput && out.hookSpecificOutput.updatedToolOutput;
  const text = typeof updated === 'string' ? updated : JSON.stringify(updated);
  assert.ok(updated && /PII:email|masked|REDACTED/.test(text) && !text.includes('someone@fixture.test'), `redaction: ${text}`);
  // failure-escalation still ran in the same process: its counter file exists for the failed Bash call
  const home = oldEnv.env.HOME;
  assert.strictEqual(fs.readdirSync(path.join(home, '.autopilot')).filter((f) => f.startsWith('.failure_count_')).length, 1, 'failure-escalation still ran');
  // none of the three removed-log files come back
  assert.equal(fs.existsSync(path.join(home, '.claude', 'error-log.md')), false, 'no error log is written');
  assert.equal(fs.existsSync(path.join(home, '.claude', 'bash-commands.log')), false, 'no bash-commands.log is written');
  assert.equal(fs.existsSync(path.join(home, '.autopilot', 'intent')), false, 'no intent dir is written');
});

const ctxScript = (text) => `process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:'PostToolUse',additionalContext:${JSON.stringify(text)}}}));`;
function fakeDir(scripts) {
  const d = parTmp('ptc-fake-');
  for (const [stem, body] of Object.entries(scripts)) fs.writeFileSync(path.join(d, `${stem}.js`), `const fs=require('fs');\n${body}\n`);
  return d;
}
const FAKES = {
  'audit-log': `const p=JSON.parse(fs.readFileSync(0,'utf8'));${ctxScript('first').replace('"first"', '"first "+p.tool_name')}process.exit(0);`,
  'failure-escalation': 'process.stdout.write("half");throw new Error("kaput");',
  'secret-output-redact': 'process.stdout.write("never");for(;;);',
  'opt-in-multiplexer': `module.exports={hasEnabled:()=>true};if(require.main===module){fs.writeSync(2,"BLOCKED: no\\n");process.exit(2);}`,
  'pm-output-cap': `process.on('exit',()=>{});if(require.main===module){${ctxScript('last')}}`,
};
const BASH = JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: {}, session_id: 's' });

function fakeRun(scripts, script) {
  const dir = fakeDir(scripts);
  const { env } = parEnv({ AUTOPILOT_PTC_DIR: dir, AUTOPILOT_PTC_TIMEOUT_MS: '1500', AUTOPILOT_HOOK_PM_OUTPUT_CAP: '1' });
  const members = PARALLEL_MEMBERS.filter((s) => s in scripts);
  return { old: runOld(dir, members, BASH, env, 1500), neu: runNew(members, BASH, env, script) };
}
function assertSame({ old, neu }) {
  assert.strictEqual(neu.signal, null, 'the chain ends by itself');
  assert.deepStrictEqual(chainEffects(neu), effects(old));
}

test('parallel: a throwing member and a hung member (busy loop) do not affect the others', () => {
  const { 'opt-in-multiplexer': _drop, ...rest } = FAKES;
  const r = fakeRun(rest);
  assertSame(r);
  assert.strictEqual(r.neu.status, 0);
  assert.strictEqual(chainEffects(r.neu).context, 'first Bash\nlast');
  assert.match(r.neu.stderr, /kaput/);
  assert.match(r.neu.stderr, /secret-output-redact timed out/);
  assert.doesNotMatch(r.neu.stdout, /never|half/);
});

test('parallel: exit 2 alone stays exit 2 with that stderr; beside JSON output it becomes decision:block and nothing is lost', () => {
  const alone = fakeRun({ 'opt-in-multiplexer': FAKES['opt-in-multiplexer'], 'failure-escalation': 'process.stderr.write("noise\\n");' });
  assert.strictEqual(alone.neu.status, 2);
  assert.strictEqual(alone.neu.stderr, 'BLOCKED: no\n');
  assert.strictEqual(alone.neu.stdout, '');
  const mixed = fakeRun(FAKES);
  assertSame(mixed);
  assert.strictEqual(mixed.neu.status, 0);
  assert.strictEqual(chainEffects(mixed.neu).blocked, 'BLOCKED: no');
  assert.strictEqual(chainEffects(mixed.neu).context, 'first Bash\nlast');
});

test('parallel: negative controls, a chain without the time cap or without context merging is caught', () => {
  const mutant = (from, to) => {
    const d = parTmp('ptc-mut-');
    const src = fs.readFileSync(path.join(HOOKS, 'post-tool-chain-lib.js'), 'utf8');
    assert.ok(src.includes(from), `anchor: ${from}`);
    fs.writeFileSync(path.join(d, 'post-tool-chain-lib.js'), src.replace(from, to));
    fs.copyFileSync(path.join(HOOKS, 'post-tool-chain.js'), path.join(d, 'post-tool-chain.js'));
    fs.symlinkSync(path.join(HOOKS, '_shared'), path.join(d, '_shared'));
    return path.join(d, 'post-tool-chain.js');
  };
  const noCap = mutant('if (options.capMs) runMemberWithinCap(memberBody, options.capMs);\n    else memberBody();', 'memberBody();');
  assert.throws(() => assertSame(fakeRun({ 'audit-log': FAKES['audit-log'], 'secret-output-redact': FAKES['secret-output-redact'] }, noCap)));
  // the executor must continue after a stuck member: stopping the loop drops the later member
  const noResume = mutant('        continue;\n      }\n      results[unit.index] = guards.settle(unit.stem, {\n        stem: unit.stem,\n        ms: Date.now() - start,', '        return;\n      }\n      results[unit.index] = guards.settle(unit.stem, {\n        stem: unit.stem,\n        ms: Date.now() - start,');
  assert.throws(() => assertSame(fakeRun({ 'secret-output-redact': FAKES['secret-output-redact'], 'pm-output-cap': FAKES['pm-output-cap'] }, noResume)));
  const noMerge = mutant("join(merged[key], hookKey, hookValue)", 'void 0');
  assert.throws(() => assertSame(fakeRun({ 'audit-log': FAKES['audit-log'], 'pm-output-cap': FAKES['pm-output-cap'] }, noMerge)));
});

test('parallel: when both rewrite the Bash output, truncation and redaction both survive', () => {
  const { mergeResults } = require(LIB);
  const mail = `someone${'@'}fixture.test`;
  const res = (stem, stdout) => ({ stem, code: 0, err: Buffer.alloc(0), out: Buffer.from(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: { stdout, stderr: '' } } })) });
  for (const order of [[0, 1], [1, 0]]) {
    const both = [res('secret-output-redact', 'long [masked]'), res('pm-output-cap', `cut ${mail}`)];
    const got = JSON.parse(mergeResults(order.map((i) => both[i])).out).hookSpecificOutput.updatedToolOutput.stdout;
    assert.ok(got.startsWith('cut ') && !got.includes(mail), got);
  }
});

// --- review class 1: work that is still pending when a script returns ---
const STANDALONE = ['subagent-refill', 'native-msg-flush', 'work-order-adopt'];
// Runs every hooks.json PostToolUse registration for `tool`, with the hook scripts replaced by the fakes in `dir`.
function runWiring(scripts, tool = 'Bash') {
  const input = JSON.stringify({ ...JSON.parse(BASH), tool_name: tool });
  const dir = fakeDir(scripts);
  const { env } = parEnv({ AUTOPILOT_PTC_DIR: dir, AUTOPILOT_PTC_TIMEOUT_MS: '1500' });
  const { parseChainCommand, unwrapHookCommand } = require('../scripts/lib/chain-command.js');
  const results = [];
  for (const g of require('./hooks.json').hooks.PostToolUse) {
    if (!new RegExp(`^(?:${g.matcher})$`).test(tool)) continue;
    for (const h of g.hooks) {
      // Wrapped forms (`sh <p>hooks/fleet-hook-run.sh post-tool-chain ...`) unwrap first: the wrapper's node
      // fallback runs hooks/<name>.js, so the chain the registration hosts is the unwrapped command's chain.
      const chain = parseChainCommand(unwrapHookCommand(h.command));
      if (chain) {
        const members = chain.members.filter((s) => s in scripts);
        if (!members.length) continue;
        const r = runNew(members, BASH, env);
        results.push({ code: r.status, out: r.stdout, err: r.stderr });
        continue;
      }
      const stem = /hooks\/([\w-]+)\.js/.exec(h.command)?.[1];
      if (!(stem in scripts) || h.command.startsWith(FOLD_GUARD)) continue; // unset switch: it exits before node
      const r = spawnSync(process.execPath, [path.join(dir, `${stem}.js`)], { input, env, encoding: 'utf8', timeout: 20000 });
      results.push({ code: r.status, out: r.stdout, err: r.stderr });
    }
  }
  return effects(results);
}

test('parallel: delayed output (pending timer / async I/O after load) is not lost for the hooks that do async work', () => {
  const later = (t) => `setTimeout(()=>{${ctxScript(t)}},50);`;
  const tool = 'mcp__fleet__send';
  assert.strictEqual(runWiring({ 'native-msg-flush': later('late-timer') }, tool).context, 'late-timer');
  assert.strictEqual(runWiring({ 'native-msg-flush': `fs.readFile(__filename,()=>{${ctxScript('late-io')}});` }, tool).context, 'late-io');
});

// A chain script member (the observers are the pre-existing runHook chain) must hold no async or exit-listener code.
const ASYNC_RE = /\b(setTimeout|setInterval|setImmediate|nextTick|queueMicrotask)\s*\(|\basync\b|\bawait\b|\.then\(|new Promise|(?<![.\w])(spawn|exec|execFile|fork)\(|fs\.promises|process\.(on|once|prependListener)\(/;
function asyncHits(stem, root = HOOKS) {
  const seen = new Set(); const todo = [path.join(root, `${stem}.js`)]; const hits = [];
  while (todo.length) {
    const f = todo.pop();
    if (seen.has(f) || f.endsWith(path.join('_shared', 'hook-log.js'))) continue; // its exit listener records stats
    seen.add(f);
    for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue;
      if (ASYNC_RE.test(line)) hits.push(`${path.basename(f)}: ${line.trim()}`);
      for (const m of line.matchAll(/require\(\s*['"](\.[^'"]+)['"]\s*\)/g)) {
        // Scan every require that may execute, indented (conditional/lazy) sites
        // included: an indented require still loads its module when its branch
        // runs, so skipping it let async code behind it pass as synchronous.
        // Libraries with async code on paths a member never takes are judged
        // behaviourally instead — those members are in FOLDED_MEMBERS below.
        // evals/impl-eval-generator.js carries exam-repo files as string templates; their unresolved
        // requires name files of the materialized exam repo, not ours.
        // Only that one file's requires that resolve nowhere are skipped; any other file still throws.
        let t;
        try {
          t = require.resolve(path.resolve(path.dirname(f), m[1]));
        } catch (err) {
          if (err && err.code === 'MODULE_NOT_FOUND' && path.relative(path.dirname(root), f) === path.join('evals', 'impl-eval-generator.js')) continue;
          throw err;
        }
        if (t.endsWith('.js')) todo.push(t);
      }
    }
  }
  return hits;
}

test('parallel: asyncHits follows indented (conditional) requires, not only column-0 ones', () => {
  // red009 regression: an indented require was skipped, so async code in the
  // lazily-loaded helper was invisible and the member looked synchronous.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autopilot-async-hits-'));
  try {
    fs.writeFileSync(path.join(dir, 'entry.js'), "if (flag) {\n  require('./helper.js');\n}\n");
    fs.writeFileSync(path.join(dir, 'helper.js'), 'setTimeout(() => {}, 1);\n');
    const hits = asyncHits('entry', dir);
    assert.ok(hits.some((h) => h.startsWith('helper.js:')), `indented require followed: ${JSON.stringify(hits)}`);
    fs.writeFileSync(path.join(dir, 'clean.js'), "if (flag) {\n  require('./pure.js');\n}\n");
    fs.writeFileSync(path.join(dir, 'pure.js'), 'module.exports = 1;\n');
    assert.deepStrictEqual(asyncHits('clean', dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parallel: every chain script member is synchronous; the others keep their own registration', () => {
  // FOLDED_MEMBERS require libraries that hold async code on paths they do not take, so the closure scan cannot
  // judge them: their own file is scanned here, their behaviour in post-tool-chain-fold.test.js.
  // LAZY_ASYNC_MEMBERS are the same shape, reached only through indented (conditional) requires:
  // asyncHits now follows those, so their closure hits are libraries whose async code is on
  // paths the member does not take (detached outbox drainer / runs-watch spawns). Their own
  // file is scanned here; a new async hit in their own file still fails this test.
  const LAZY_ASYNC_MEMBERS = ['opt-in-multiplexer', 'suggest-compact', 'pm-output-cap'];
  const { FOLDED_MEMBERS } = require(LIB);
  const chained = PARALLEL_MEMBERS.filter((s) => !OBSERVERS.includes(s) && !FOLDED_MEMBERS.includes(s) && !LAZY_ASYNC_MEMBERS.includes(s));
  for (const stem of chained) assert.deepStrictEqual(asyncHits(stem), [], stem);
  const own = (stem) => fs.readFileSync(path.join(HOOKS, `${stem}.js`), 'utf8').split('\n')
    .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l) && ASYNC_RE.test(l)).map((l) => l.trim());
  assert.deepStrictEqual(own('lease-progress-emit'), []);
  assert.deepStrictEqual(own('context-budget'), ["process.on('exit', releaseLock);"]);
  for (const stem of LAZY_ASYNC_MEMBERS) assert.deepStrictEqual(own(stem), [], `${stem} own file is synchronous`);
  for (const stem of STANDALONE) assert.ok(!PARALLEL_MEMBERS.includes(stem), `${stem} is not chained`);
  assert.ok(asyncHits('context-budget').length, 'negative control: the scan sees an exit listener');
});

// --- review class 2: what 'exit' listeners and a caught process.exit do to the result ---
test('parallel: exit listeners and try/catch around process.exit keep the standalone status and output', () => {
  const cases = {
    'listener sets exitCode': 'process.on("exit",()=>{process.exitCode=2;process.stderr.write("L\\n")});',
    'listener calls exit': 'process.on("exit",()=>{process.stderr.write("L\\n");process.exit(2)});',
    'listener throws inside exit(0)': 'process.on("exit",()=>{throw new Error("boom")});process.exit(0);',
    'listener throws inside exit(2)': 'process.on("exit",()=>{throw new Error("boom")});process.exit(2);',
    'listener throws on a natural end': 'process.on("exit",()=>{throw new Error("boom")});',
    'caught exit(2) then exit(0)': 'try{process.stderr.write("no\\n");process.exit(2)}catch(e){process.stderr.write("junk\\n");process.exit(0)}',
    'uncaught error, listener blocks': 'process.on("exit",()=>{process.exitCode=2});throw new Error("x");',
  };
  for (const [name, body] of Object.entries(cases)) {
    const r = fakeRun({ 'failure-escalation': body });
    assert.strictEqual(r.neu.status, r.old[0].code, `${name}: ${r.neu.stderr}`);
    if (!/throw/.test(body)) assert.strictEqual(r.neu.stderr, r.old[0].err, name);
  }
});

// --- review class 3: the multiplexer's time cap when its process group is already gone ---
test('parallel: a timeout whose process group already exited does not take the chain down', () => {
  const r = fakeRun({
    'audit-log': FAKES['audit-log'],
    'opt-in-multiplexer': `module.exports={hasEnabled:()=>true};if(require.main===module){require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},5000)'],{detached:true,stdio:'inherit'}).unref();}`,
  });
  assert.strictEqual(r.neu.status, 0, r.neu.stderr);
  assert.strictEqual(chainEffects(r.neu).context, 'first Bash');
  assert.match(r.neu.stderr, /opt-in-multiplexer timed out/);
});

test('parallel: a busy-loop member times out with the same message, and the members before and after still emit', () => {
  const r = fakeRun({
    'audit-log': FAKES['audit-log'],
    'secret-output-redact': FAKES['secret-output-redact'],
    'pm-output-cap': FAKES['pm-output-cap'],
  });
  assert.strictEqual(r.neu.signal, null, r.neu.stderr);
  assert.strictEqual(r.neu.status, 0, r.neu.stderr);
  assert.strictEqual(chainEffects(r.neu).context, 'first Bash\nlast');
  assert.strictEqual(r.neu.stderr, 'post-tool-chain: secret-output-redact timed out after 1500ms\n');
});

test('parallel: a timed-out member does not leave env, listeners, or process.exit behind', () => {
  const r = fakeRun({
    'audit-log': `const n=process.listeners('exit').length; process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:'PostToolUse',additionalContext:'exits '+n}}));`,
    'secret-output-redact': `process.env.PTC_HP5_POISON='1'; process.on('exit',()=>{process.stderr.write('LEAK\\n')}); process.exit=()=>{process.stderr.write('HIJACK\\n')}; for(;;);`,
    'pm-output-cap': `const n=process.listeners('exit').length; if(process.env.PTC_HP5_POISON) process.stderr.write('poisoned\\n'); process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:'PostToolUse',additionalContext:'exits '+n}})); process.exit(0);`,
  });
  assert.strictEqual(r.neu.signal, null, r.neu.stderr);
  assert.strictEqual(r.neu.status, 0, r.neu.stderr);
  assert.doesNotMatch(r.neu.stderr, /LEAK|HIJACK|poisoned/);
  assert.match(r.neu.stderr, /post-tool-chain: secret-output-redact timed out after 1500ms\n/);
  const parts = chainEffects(r.neu).context.split('\n');
  assert.strictEqual(parts.length, 2, chainEffects(r.neu).context);
  assert.strictEqual(parts[0], parts[1]);
});

function preRun(scripts, capMs = '1500') {
  const dir = fakeDir(scripts);
  const { env } = parEnv({ AUTOPILOT_PTC_DIR: dir, AUTOPILOT_PTC_TIMEOUT_MS: capMs });
  const input = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'true' }, session_id: 's' });
  const members = ['opt-in-multiplexer', 'claude-home-read-guard'].filter((stem) => stem in scripts);
  return spawnSync(process.execPath, [path.join(HOOKS, 'post-tool-chain.js'), '--pre', ...members], {
    input, env, encoding: 'utf8', timeout: 20000,
  });
}

test('parallel: an opt-in child that already denied is kept when another member burns its cap', () => {
  const r = preRun({
    'opt-in-multiplexer': `module.exports={hasEnabled:()=>true}; if (require.main===module) { process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:'blocked-by-opt'}})); }`,
    'claude-home-read-guard': 'for(;;);',
  });
  assert.strictEqual(r.signal, null, r.stderr);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /"permissionDecision":"deny"/);
  assert.match(r.stdout, /blocked-by-opt/);
  assert.match(r.stderr, /claude-home-read-guard timed out after 1500ms/);
});

test('parallel: an opt-in child that never exits still times out and allows', () => {
  const r = preRun({
    'opt-in-multiplexer': 'module.exports={hasEnabled:()=>true}; if (require.main===module) { for(;;); }',
  });
  assert.strictEqual(r.signal, null, r.stderr);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout, '');
  assert.match(r.stderr, /opt-in-multiplexer timed out after 1500ms/);
});

test('parallel: spawnSync with no timeout is cut by the member cap and the next member still runs', () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ptc-sleep-'));
  const pidFile = path.join(scratch, 'pid');
  const dir = fakeDir({
    'secret-output-redact': `const { spawnSync } = require('child_process'); spawnSync(process.execPath, ['-e', 'require("fs").writeFileSync(process.argv[1], String(process.pid)); setTimeout(()=>{}, 30000)', ${JSON.stringify(pidFile)}]);`,
    'pm-output-cap': `if (require.main===module) { ${ctxScript('last')} }`,
  });
  const { env } = parEnv({ AUTOPILOT_PTC_DIR: dir, AUTOPILOT_PTC_TIMEOUT_MS: '500', AUTOPILOT_HOOK_PM_OUTPUT_CAP: '1' });
  const started = Date.now();
  const r = spawnSync(process.execPath, [path.join(HOOKS, 'post-tool-chain.js'), '--parallel', 'secret-output-redact', 'pm-output-cap'], {
    input: BASH, env, encoding: 'utf8', timeout: 3000, killSignal: 'SIGKILL',
  });
  assert.ok(Date.now() - started < 3000, `chain took ${Date.now() - started}ms`);
  assert.strictEqual(r.signal, null, r.stderr);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stderr, /post-tool-chain: secret-output-redact timed out after 500ms\n/);
  assert.strictEqual(chainEffects(r).context, 'last');
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  let alive = true;
  try { process.kill(pid, 0); } catch (e) { alive = e.code !== 'ESRCH'; }
  assert.strictEqual(alive, false, `child ${pid} still running`);
});

test('parallel: spawnSync(file, args, undefined) is cut by the member cap', () => {
  const dir = fakeDir({
    'secret-output-redact': `const { spawnSync } = require('child_process'); spawnSync(process.execPath, ['-e', 'setTimeout(()=>{}, 30000)'], undefined);`,
    'pm-output-cap': `if (require.main===module) { ${ctxScript('last')} }`,
  });
  const { env } = parEnv({ AUTOPILOT_PTC_DIR: dir, AUTOPILOT_PTC_TIMEOUT_MS: '500', AUTOPILOT_HOOK_PM_OUTPUT_CAP: '1' });
  const started = Date.now();
  const r = spawnSync(process.execPath, [path.join(HOOKS, 'post-tool-chain.js'), '--parallel', 'secret-output-redact', 'pm-output-cap'], {
    input: BASH, env, encoding: 'utf8', timeout: 3000, killSignal: 'SIGKILL',
  });
  assert.ok(Date.now() - started < 3000, `chain took ${Date.now() - started}ms`);
  assert.strictEqual(r.signal, null, r.stderr);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stderr, /post-tool-chain: secret-output-redact timed out after 500ms\n/);
  assert.strictEqual(chainEffects(r).context, 'last');
});

test('parallel: execFileSync(file, args, undefined) is cut by the member cap', () => {
  const dir = fakeDir({
    'secret-output-redact': `const { execFileSync } = require('child_process'); execFileSync(process.execPath, ['-e', 'setTimeout(()=>{}, 30000)'], undefined);`,
    'pm-output-cap': `if (require.main===module) { ${ctxScript('last')} }`,
  });
  const { env } = parEnv({ AUTOPILOT_PTC_DIR: dir, AUTOPILOT_PTC_TIMEOUT_MS: '500', AUTOPILOT_HOOK_PM_OUTPUT_CAP: '1' });
  const started = Date.now();
  const r = spawnSync(process.execPath, [path.join(HOOKS, 'post-tool-chain.js'), '--parallel', 'secret-output-redact', 'pm-output-cap'], {
    input: BASH, env, encoding: 'utf8', timeout: 3000, killSignal: 'SIGKILL',
  });
  assert.ok(Date.now() - started < 3000, `chain took ${Date.now() - started}ms`);
  assert.strictEqual(r.signal, null, r.stderr);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stderr, /post-tool-chain: secret-output-redact timed out after 500ms\n/);
  assert.strictEqual(chainEffects(r).context, 'last');
});

test('parallel: execSync(command, undefined) is cut by the member cap', () => {
  const cmd = `${process.execPath} -e ${JSON.stringify('setTimeout(()=>{}, 30000)')}`;
  const dir = fakeDir({
    'secret-output-redact': `const { execSync } = require('child_process'); execSync(${JSON.stringify(cmd)}, undefined);`,
    'pm-output-cap': `if (require.main===module) { ${ctxScript('last')} }`,
  });
  const { env } = parEnv({ AUTOPILOT_PTC_DIR: dir, AUTOPILOT_PTC_TIMEOUT_MS: '500', AUTOPILOT_HOOK_PM_OUTPUT_CAP: '1' });
  const started = Date.now();
  const r = spawnSync(process.execPath, [path.join(HOOKS, 'post-tool-chain.js'), '--parallel', 'secret-output-redact', 'pm-output-cap'], {
    input: BASH, env, encoding: 'utf8', timeout: 3000, killSignal: 'SIGKILL',
  });
  assert.ok(Date.now() - started < 3000, `chain took ${Date.now() - started}ms`);
  assert.strictEqual(r.signal, null, r.stderr);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stderr, /post-tool-chain: secret-output-redact timed out after 500ms\n/);
  assert.strictEqual(chainEffects(r).context, 'last');
});

for (const api of ['spawnSync', 'execFileSync']) {
  test(`parallel: ${api}(file, options, undefined) is cut by the member cap`, () => {
    const dir = fakeDir({
      'secret-output-redact': `require('child_process').${api}(process.execPath, { input: 'setTimeout(()=>{}, 30000)' }, undefined);`,
      'pm-output-cap': `if (require.main===module) { ${ctxScript('last')} }`,
    });
    const { env } = parEnv({ AUTOPILOT_PTC_DIR: dir, AUTOPILOT_PTC_TIMEOUT_MS: '500', AUTOPILOT_HOOK_PM_OUTPUT_CAP: '1' });
    const r = spawnSync(process.execPath, [path.join(HOOKS, 'post-tool-chain.js'), '--parallel', 'secret-output-redact', 'pm-output-cap'], {
      input: BASH, env, encoding: 'utf8', timeout: 3000, killSignal: 'SIGKILL',
    });
    assert.strictEqual(r.signal, null, r.stderr);
    assert.match(r.stderr, /post-tool-chain: secret-output-redact timed out after 500ms\n/);
    assert.strictEqual(chainEffects(r).context, 'last');
  });
}

test('parallel: opt-in-multiplexer alone keeps its own timeout, not a 1s floor', () => {
  const dir = fakeDir({
    'opt-in-multiplexer': `module.exports={hasEnabled:()=>true}; if (require.main===module) { setTimeout(() => { process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:'PostToolUse',permissionDecision:'deny',permissionDecisionReason:'late-deny'}})); }, 750); }`,
  });
  const { env } = parEnv({ AUTOPILOT_PTC_DIR: dir, AUTOPILOT_PTC_TIMEOUT_MS: '500' });
  const r = spawnSync(process.execPath, [path.join(HOOKS, 'post-tool-chain.js'), '--parallel', 'opt-in-multiplexer'], {
    input: BASH, env, encoding: 'utf8', timeout: 3000, killSignal: 'SIGKILL',
  });
  assert.strictEqual(r.signal, null, r.stderr);
  assert.match(r.stderr, /post-tool-chain: opt-in-multiplexer timed out after 500ms\n/);
  assert.doesNotMatch(r.stdout, /late-deny/);
});

test('parallel: HOOK_CHAIN=0 times the child from spawn with timeoutMs, not a 1s floor', () => {
  const dir = fakeDir({
    'secret-output-redact': `setTimeout(() => { process.stdout.write(${JSON.stringify(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', permissionDecision: 'deny', permissionDecisionReason: 'late-deny' } }))}); process.exit(0); }, 750);`,
  });
  const { env } = parEnv({ AUTOPILOT_PTC_DIR: dir, AUTOPILOT_PTC_TIMEOUT_MS: '500', AUTOPILOT_HOOK_CHAIN: '0' });
  const started = Date.now();
  const r = spawnSync(process.execPath, [path.join(HOOKS, 'post-tool-chain.js'), '--parallel', 'secret-output-redact'], {
    input: BASH, env, encoding: 'utf8', timeout: 3000, killSignal: 'SIGKILL',
  });
  assert.ok(Date.now() - started < 3000, `chain took ${Date.now() - started}ms`);
  assert.strictEqual(r.signal, null, r.stderr);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stderr, /post-tool-chain: secret-output-redact timed out after 500ms\n/);
  assert.doesNotMatch(r.stdout, /late-deny/);
});

test('parallel: a sync child inside an exit listener that burns the cap is a timeout', () => {
  const dir = fakeDir({
    'secret-output-redact': `process.on('exit', () => { try { require('child_process').spawnSync(process.execPath, ['-e', 'setTimeout(()=>{}, 30000)']); } catch (e) {} }); ${ctxScript('should-drop')}`,
    'pm-output-cap': `if (require.main===module) { ${ctxScript('last')} }`,
  });
  const { env } = parEnv({ AUTOPILOT_PTC_DIR: dir, AUTOPILOT_PTC_TIMEOUT_MS: '500', AUTOPILOT_HOOK_PM_OUTPUT_CAP: '1' });
  const started = Date.now();
  const r = spawnSync(process.execPath, [path.join(HOOKS, 'post-tool-chain.js'), '--parallel', 'secret-output-redact', 'pm-output-cap'], {
    input: BASH, env, encoding: 'utf8', timeout: 3000, killSignal: 'SIGKILL',
  });
  assert.ok(Date.now() - started < 3000, `chain took ${Date.now() - started}ms`);
  assert.strictEqual(r.signal, null, r.stderr);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stderr, /post-tool-chain: secret-output-redact timed out after 500ms\n/);
  assert.doesNotMatch(r.stdout, /should-drop/);
  assert.strictEqual(chainEffects(r).context, 'last');
});

test('parallel: a member timeout of 200ms is kept and is not lengthened to the cap', () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ptc-own-to-'));
  const mark = path.join(scratch, 'ms');
  const dir = fakeDir({
    'secret-output-redact': `const { spawnSync } = require('child_process'); const t = Date.now(); spawnSync(process.execPath, ['-e', 'setTimeout(()=>{}, 30000)'], { timeout: 200 }); fs.writeFileSync(${JSON.stringify(mark)}, String(Date.now() - t));`,
    'pm-output-cap': `if (require.main===module) { ${ctxScript('last')} }`,
  });
  const { env } = parEnv({ AUTOPILOT_PTC_DIR: dir, AUTOPILOT_PTC_TIMEOUT_MS: '1500', AUTOPILOT_HOOK_PM_OUTPUT_CAP: '1' });
  const r = spawnSync(process.execPath, [path.join(HOOKS, 'post-tool-chain.js'), '--parallel', 'secret-output-redact', 'pm-output-cap'], {
    input: BASH, env, encoding: 'utf8', timeout: 3000, killSignal: 'SIGKILL',
  });
  assert.strictEqual(r.signal, null, r.stderr);
  assert.doesNotMatch(r.stderr, /timed out/);
  assert.strictEqual(chainEffects(r).context, 'last');
  const ms = Number(fs.readFileSync(mark, 'utf8'));
  assert.ok(ms < 400, `member timeout ran for ${ms}ms`);
});

test('parallel: sync child_process functions are the original references after a member and after a throw', () => {
  const cp = require('child_process');
  const orig = { spawnSync: cp.spawnSync, execFileSync: cp.execFileSync, execSync: cp.execSync };
  let seen;
  const ran = capture(() => {
    seen = require('child_process');
    const { spawnSync, execFileSync, execSync } = seen;
    assert.notStrictEqual(spawnSync, orig.spawnSync);
    assert.notStrictEqual(execFileSync, orig.execFileSync);
    assert.notStrictEqual(execSync, orig.execSync);
    spawnSync(process.execPath, ['-e', 'process.exit(0)']);
    return 0;
  }, { script: true, capMs: 2000 });
  assert.strictEqual(ran.timedOut, false);
  assert.strictEqual(seen.spawnSync, orig.spawnSync);
  assert.strictEqual(seen.execFileSync, orig.execFileSync);
  assert.strictEqual(seen.execSync, orig.execSync);
  let seenThrow;
  const thrown = capture(() => {
    seenThrow = require('child_process');
    throw new Error('kaput');
  }, { script: true, capMs: 500 });
  assert.strictEqual(thrown.code, 1);
  assert.match(thrown.err.toString(), /kaput/);
  assert.strictEqual(seenThrow.spawnSync, orig.spawnSync);
  assert.strictEqual(seenThrow.execFileSync, orig.execFileSync);
  assert.strictEqual(seenThrow.execSync, orig.execSync);
});

test('CLI: an unknown pre member is skipped and a denying member still blocks', () => {
  const dir = fakeDir({
    'bash-workdir-prefix': `process.stdout.write(${JSON.stringify(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } }))});`,
    'claude-home-read-guard': `process.stdout.write(${JSON.stringify(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'blocked' } }))});`,
  });
  const { env } = parEnv({ AUTOPILOT_PTC_DIR: dir, AUTOPILOT_PTC_TIMEOUT_MS: '1500' });
  const input = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'true' }, session_id: 's' });
  const r = spawnSync(process.execPath, [path.join(HOOKS, 'post-tool-chain.js'), '--pre', 'removed-member', 'bash-workdir-prefix', 'claude-home-read-guard'], {
    input, env, encoding: 'utf8', timeout: 20000,
  });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stderr, /unknown member\(s\): removed-member/);
  assert.match(r.stdout, /"permissionDecision":"deny"/);
  assert.match(r.stdout, /blocked/);
});
