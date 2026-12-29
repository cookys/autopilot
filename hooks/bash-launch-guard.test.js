/**
 * Tests for the Bash-launch guard inside depth0-delegate-gate.js (BL-0019), rules in
 * scripts/lib/bash-launch-rules.js and recursive-rm-rules.js. Black-box: spawns the real hook.
 *
 * Run: node --test hooks/bash-launch-guard.test.js
 */
'use strict';
require('./tests/isolate-self.js');
process.env.AUTOPILOT_GATE_ASSUME_BLOCK = '1';

// Tests never write the real state dir: the decision log is off unless a test sets its own path.
process.env.AUTOPILOT_HOOK_LOG = process.env.AUTOPILOT_HOOK_LOG || 'off';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const HOOK = path.join(__dirname, 'depth0-delegate-gate.js');

// Every temp dir this file creates is removed when the file ends (pass or fail) — never leave blg-* behind.
const made = [];
function mk(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(d);
  return d;
}
function rmAll() { for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true }); }
test.after(rmAll);
process.on('exit', rmAll);

// Every run points the hook at a fake registry: without it the hook reads the repo's live
// hooks/gates-registry.tsv, whose class dates move on every version bump — past 2027-01-07 the
// classes expire and every deny in this file goes silent. The fake is the repo table copied per
// column with only the expires cell pushed far out, so a schema change still shows up here.
let fakeRegistry = null;
function fakeRegistryDir() {
  if (fakeRegistry) return fakeRegistry;
  const dir = mk('blg-reg-');
  const src = fs.readFileSync(path.join(__dirname, 'gates-registry.tsv'), 'utf8').trim().split('\n');
  const header = src[0].split('\t');
  const atExpires = header.indexOf('expires');
  fs.writeFileSync(path.join(dir, 'gates-registry.tsv'), [src[0], ...src.slice(1).map((line) => {
    const cols = line.split('\t');
    cols[atExpires] = '2099-01-01';
    return cols.join('\t');
  })].join('\n') + '\n');
  fakeRegistry = dir;
  return dir;
}

function run(cmd, { extra = {}, env = {}, repo, hook = HOOK, home = mk('blg-home-') } = {}) {
  const live = mk('blg-live-');
  // An ambient knob must not leak in: only the `env` argument may set it.
  const baseEnv = { ...process.env };
  delete baseEnv.AUTOPILOT_BASH_GUARD_RMVAR_MODE;
  delete baseEnv.AUTOPILOT_BASH_GUARD_RM_WRAPPED_MODE;
  delete baseEnv.AUTOPILOT_BASH_GUARD_SECRET_MODE;
  delete baseEnv.AUTOPILOT_CONFIG_FILE;
  delete baseEnv.CLAUDE_CODE_TMPDIR;
  const r = spawnSync('node', [hook], {
    input: JSON.stringify({
      tool_name: 'Bash', session_id: 'blg', hook_event_name: 'PreToolUse', cwd: home,
      tool_input: { command: cmd }, ...extra,
    }),
    encoding: 'utf8',
    cwd: repo,
    env: {
      ...baseEnv, HOME: home, AUTOPILOT_LIVE_DIR: live, AUTOPILOT_GATE_REGISTRY_DIR: fakeRegistryDir(), ...env,
    },
  });
  let out = null;
  try { out = r.stdout.trim() ? JSON.parse(r.stdout) : null; } catch { /* leave null */ }
  const h = out && out.hookSpecificOutput;
  return {
    deny: !!(h && h.permissionDecision === 'deny'),
    decision: (h && h.permissionDecision) || '',
    updatedInput: (h && h.updatedInput) || null,
    ctx: (h && h.additionalContext) || '',
    reason: (h && h.permissionDecisionReason) || '',
    status: r.status,
    stdout: r.stdout,
    stderr: r.stderr,
  };
}

// ---- `$(…)` with parens / backticks / nesting in a heredoc body (commit & PR messages) ----
// (the zsh-expansion rewrite assertions that shared these shapes are gone with that rule;
//  what stays is the rm-var rule: a heredoc/commit-message body is DATA, a real recursive rm
//  in a substitution still denies)
const MSG2 = [
  "git commit -m \"$(cat <<'EOF'\nfix: avoid `rm -rf $D` (note)\nEOF\n)\"",
  "git commit -m \"$(cat <<'EOF'\nsubject\n\nrm -rf $D (see (a) and (b))\nEOF\n)\"",
  "git commit -m \"$(cat <<'EOF'\nunbalanced ( paren and ) another ) )\n`rm -rf $D`\nEOF\n)\"",
  "git commit -m \"$(cat <<'EOF'\nopen ( only\n$(rm -rf $D)\nEOF\n)\"",
  "gh pr create --body \"$(cat <<'EOF'\n- item (one)\n- `rm -rf $D`\nEOF\n)\"",
  "git commit -m \"$(cat <<-'EOF'\n\trm -rf $D (y\n\tEOF\n)\"",
];
for (const cmd of MSG2) {
  test(`parens/backticks in a heredoc inside $(…) are data: ${JSON.stringify(cmd).slice(0, 60)}`, () => {
    const r = run(cmd);
    assert.strictEqual(r.deny, false);
  });
}
test('a REAL rm-var match inside a substitution is still denied', () => {
  const r = run('echo "$(rm -rf $D)"');
  assert.strictEqual(r.deny, true);
  assert.match(r.reason, /rm-var-target/);
});
test('nested $( $( ) ) with a real rm-var match inside is still denied', () => {
  assert.strictEqual(run('echo "$(echo $(rm -rf $D))"').deny, true);
  assert.strictEqual(run('echo "$(echo "$(printf \'(\'; rm -rf $D)")"').deny, true);
});
test('nested $( $( ) ) around a heredoc is data', () => {
  assert.strictEqual(run("echo \"$(echo \"$(cat <<'EOF'\nrm -rf $D & (y\nEOF\n)\")\")\"").deny, false);
});
test('a quoted paren inside $(…) does not end it early', () => {
  assert.strictEqual(run("echo \"$(printf ')' ; rm -rf $D)\"").deny, true);
});
const { findSubstitutions } = require('../scripts/lib/bash-launch-rules.js');
test('findSubstitutions: depth-aware, skips quotes and heredocs', () => {
  assert.deepStrictEqual(findSubstitutions('a $(b $(c) d) e'), ['b $(c) d']);
  assert.deepStrictEqual(findSubstitutions("x \"$(cat <<'E'\n) ( \nE\n)\" y"), ["cat <<'E'\n) ( \nE\n"]);
  assert.deepStrictEqual(findSubstitutions("echo '$(no)' `yes`"), ['yes']);
  assert.deepStrictEqual(findSubstitutions('echo $(unclosed ('), ['unclosed (']);
});

// Cost-bound tests come in two forms. The default form is load-proof: it compares the time at size n with
// the time at 16n (best of several runs, same process), so a loaded host scales both sides alike. Linear work
// gives a ratio near 16, quadratic work near 256; the ceiling is 64. The absolute wall-clock ceilings
// (100 ms per hook call, 150 ms per rm-var preprocessing call) stay available as an opt-in variant: BLG_SLOW_TIMING=1.
const SLOW_TIMING = process.env.BLG_SLOW_TIMING === '1';
const slowTest = (name, fn) => (SLOW_TIMING ? test(`@slow ${name}`, fn) : test.skip(`@slow ${name} (set BLG_SLOW_TIMING=1)`, () => {}));
function bestMs(fn, reps = 9, iters = 1) {
  let best = Infinity;
  for (let i = 0; i < reps; i += 1) {
    const t0 = process.hrtime.bigint();
    for (let k = 0; k < iters; k += 1) fn();
    best = Math.min(best, Number(process.hrtime.bigint() - t0) / 1e6);
  }
  return best;
}
const GROWTH_FACTOR = 16;
const GROWTH_CEILING = 64; // linear ~16x for a 16x input, quadratic ~256x
function growthRatio(fn, build, n, iters = 1) {
  const small = build(n);
  const large = build(GROWTH_FACTOR * n);
  fn(small); // warm up the JIT before measuring
  return bestMs(() => fn(large), 5, iters) / Math.max(bestMs(() => fn(small), 5, iters), 0.05);
}


function wallMs(cmd) { // whole hook call, measured OUTSIDE the process
  const t0 = process.hrtime.bigint();
  const r = run(cmd);
  return { ms: Number(process.hrtime.bigint() - t0) / 1e6, r };
}
function bestWall(cmd, reps = 5) { return Math.min(...Array.from({ length: reps }, () => wallMs(cmd).ms)); }
// ---- hard cost bounds (item: single glob lookups and crafted input) ----
test('segments()/expandSegments() grow linearly: 16x the input costs < 64x the time (load-proof, deterministic)', () => {
  const { segments, expandSegments } = require('../scripts/lib/bash-launch-rules.js');
  for (const [name, unit, n] of [['} & ', '} & ', 250], ['fi & ', 'fi & ', 200], ['done & ', 'done & ', 145]]) {
    // 16n of every unit stays <= SEG_MAX_TEXT (16384 chars): both sizes take the structural path. Past that the
    // `big` flag skips it, and a quadratic regression in it would hide behind the cheaper path.
    for (const [fname, fn] of [['segments', segments], ['expandSegments', expandSegments]]) {
      const ratio = growthRatio((c) => { try { fn(c); } catch (_e) { /* fail-open is fine; cost is what is measured */ } }, (k) => unit.repeat(k), n, 20);
      assert.ok(unit.repeat(GROWTH_FACTOR * n).length <= 16384, `${name}: 16n is past SEG_MAX_TEXT`);
      assert.ok(ratio < GROWTH_CEILING, `${fname}(${name} x n) grew ${ratio.toFixed(1)}x for 16x input`);
    }
  }
});
// BL-0370: `$(` x n was superlinear past SEG_MAX_TEXT (a per-character cur.trim() flattened the growing string), so
// both sizes here are measured across that boundary: 8 000 chars against 128 000 chars.
test('segments()/expandSegments() grow linearly on long `$(` runs past SEG_MAX_TEXT', () => {
  const { segments, expandSegments } = require('../scripts/lib/bash-launch-rules.js');
  for (const [fname, fn] of [['segments', segments], ['expandSegments', expandSegments]]) {
    const ratio = growthRatio(fn, (k) => '$('.repeat(k), 4000);
    assert.ok(ratio < GROWTH_CEILING, `${fname}($( x n) grew ${ratio.toFixed(1)}x for 16x input`);
  }
});
// Negative control for the growth measure itself: a deliberately quadratic function must be flagged.
test('growth measure flags a quadratic function (negative control)', () => {
  const quadratic = (c) => { let acc = 0; for (let i = 0; i < c.length; i += 1) acc += c.indexOf('~', i); return acc; };
  const ratio = growthRatio(quadratic, (k) => '} & '.repeat(k), 1000);
  assert.ok(ratio >= GROWTH_CEILING, `quadratic stand-in grew only ${ratio.toFixed(1)}x; the ceiling would not catch it`);
});
slowTest('segments() stays linear-ish: `} & ` x 4000 and a 64 KB input are each < 100 ms through the real hook', () => {
  for (const cmd of ['} & '.repeat(4000), 'fi & '.repeat(13000), 'done & '.repeat(9300), '$('.repeat(32000)]) {
    const best = Math.min(...[1, 2, 3].map(() => wallMs(cmd).ms));
    assert.ok(best < 100, `${cmd.length} chars took ${best.toFixed(0)} ms`);
  }
});
test('oversized input: an active blocking rule still runs', () => {
  assert.strictEqual(run(`${'a;'.repeat(9000)} rm -rf "$D"`).deny, true);
  assert.strictEqual(run(`${'a;'.repeat(9000)} rm -rf /tmp/blg-literal-dir`).deny, false);
});
// Cost bound: the hook runs on every Bash call, so crafted unclosed `[a` / `a=(` runs must stay linear.
for (const [name, unit] of [['[a', '[a'], ['a=(', 'a=('], ['"((', '"(('], ['((', '(('], ['<(', '<('], ['>', '>']]) {
  test(`rm-var preprocessing grows linearly on ${name} runs: 16x the input costs < 64x the time (load-proof)`, () => {
    const { detectRecursiveRm } = require('../scripts/lib/recursive-rm-rules.js');
    for (const prefix of ['echo rm -rf $D ', 'echo rm -rf $D ls ']) {
      const ratio = growthRatio((c) => detectRecursiveRm(c), (k) => `${prefix}${unit.repeat(k)}`, 1500);
      assert.ok(ratio < GROWTH_CEILING, `${prefix.trim()} ${name}: grew ${ratio.toFixed(1)}x for 16x input`);
    }
  });
  slowTest(`rm-var preprocessing stays fast on 25000 x ${name}`, () => {
    const { detectRecursiveRm } = require('../scripts/lib/recursive-rm-rules.js');
    for (const prefix of ['echo rm -rf $D ', 'echo rm -rf $D ls ']) {
      const cmd = `${prefix}${unit.repeat(25000)}`;
      const t0 = process.hrtime.bigint();
      detectRecursiveRm(cmd);
      const ms = Number(process.hrtime.bigint() - t0) / 1e6;
      assert.ok(ms < 150, `${ms} ms for ${cmd.slice(0, 12)}`);
    }
  });
}

// ---- Rule 5: recursive rm with an expanding target => deny (every depth) ----
const RMVAR_DENY = [
  'rm -rf "$D"',
  'rm -rf $D',
  'rm -rf ${D}/x',
  'rm -rf "${D}/x"',
  'rm -fr -- "$(mktemp -d)"',
  'rm -r $D',
  'rm -R "$D"',
  'rm --recursive "$D"',
  'rm -Rf "$D"',
  'rm -fR "$D"',
  'rm -rf -- "$D"',
  'rm "$D" -rf',
  'rm -r -f "$D"',
  'rm -rf `mktemp -d`',
  'cd x && rm -rf $D',
  'cd x; rm -rf "$D"/sub',
  'true\nrm -rf "$D"\ntrue',
  'echo hi\nrm -rf \\\n  "$D"',
  'sudo rm -rf "$D"',
  'env A=1 rm -rf "$D"',
  'nice -n 10 rm -rf "$D"',
  '/bin/rm -rf "$D"',
  'FOO=1 rm -rf "$D"',
  'if true; then rm -rf "$D"; fi',
  'rm -rf literal "$D"',
  'bash -c \'rm -rf "$D"\'',
  'echo $(rm -rf "$D")',
  'x=$(rm -rf "$D")',
  'rm -rf ~/"$D"',
  'rm -rf "$D" > log',
  'rm -rf "$D" 2>&1',
  'eval "rm -rf $D"',
  "eval 'rm -rf $D'",
  'bash <<\'EOF\'\nrm -rf "$D"\nEOF',
  'command rm -rf "$D"',
  'timeout 5 rm -rf "$D"',
  'nohup rm -rf "$D"',
  'exec rm -rf "$D"',
];
for (const cmd of RMVAR_DENY) {
  test(`rule5 denies: ${JSON.stringify(cmd)}`, () => {
    const r = run(cmd);
    assert.strictEqual(r.deny, true, r.reason);
    assert.match(r.reason, /rm-(?:var-target|wrapped)/);
  });
}

const RMVAR_PASS = [
  'rm -rf /tmp/blg-literal-dir',
  'rm -rf ./build dist',
  'rm -rf -- literal',
  'rm $F',
  'rm -f "$F"',
  'rm "$F" "$G"',
  "rm -rf '$D'",
  "rm -rf '$(mktemp -d)'",
  'rm -rf \\$D',
  "rm -rf $'$D'",
  'echo "rm -rf $D"',
  "echo 'rm -rf $D'",
  'echo rm -rf $D',
  '# rm -rf $D\ntrue',
  "cat <<'EOF'\nrm -rf $D\nEOF",
  'git commit -m "$(cat <<\'EOF\'\nnote: rm -rf $D is denied\nEOF\n)"',
  'mv "$D" "$Q/trash/"',
  'ls -r "$D"',
  'grep -r foo "$D"',
  'cp -r "$A" "$B"',
  'git rm -r "$D"',
  'for d in a b; do echo "$d"; done',
  'echo $D | xargs echo rm -rf',
  'rm -rf build > "$LOG"',
  'rm -rf build 2>"$ERR"',
  'rm -rf build &>"$L"',
  'rm -rf build >>"$L" 2>&1',
  'rm -rf build < "$IN"',
];
for (const cmd of RMVAR_PASS) {
  test(`rule5 passes: ${JSON.stringify(cmd)}`, () => {
    const r = run(cmd);
    assert.strictEqual(r.deny, false, r.reason);
    assert.doesNotMatch(r.ctx, /rm-var-target/);
  });
}

const RM_PARSE_DENY = [
  `rm -rf "$D"`,
  `rm -rf "$D" -la /tmp`,
  `cd /repo && rm -rf "$D"`,
  `echo hi; rm -rf "$D" docs`,
  `false || rm -rf "$D"`,
  `cat x | rm -rf "$D"`,
  `echo $(rm -rf "$D")`,
  "echo `rm -rf $D`",
  `FOO=1 rm -rf "$D"`,
  `time rm -rf "$D"`,
  `time -p rm -rf "$D"`,
  `time -- rm -rf "$D"`,
  `time -p -- rm -rf "$D"`,
  `! rm -rf "$D"`,
  `time ! rm -rf "$D"`,
  `a=( "(" ); rm -rf "$D"`,
  `a=( \\( ); rm -rf "$D"`,
  `a=( ')' ); rm -rf "$D"`,
  `a=( ")" ); rm -rf "$D"`,
  `a=( $( echo ")" ) ); rm -rf "$D"`,
  `a=(\n"(" \n)\nrm -rf "$D"`,
  `a=( "a\\"b)" ); rm -rf "$D"`,
  "a=( `echo \")\"` ); rm -rf \"$D\"",
  `a=( "$(rm -rf $D)" )`,
  `a=( x ) y=1; rm -rf "$D"`,
  `opts=( -a ) F=1 rm -rf "$D"`,
  `cat <(rm -rf "$D")`,
  `echo "(("; rm -rf "$D"`,
  `printf "%s" "(("; rm -rf "$D"`,
  `echo '(('; rm -rf "$D"`,
  `a=( "(()" ); rm -rf "$D"`,
  `echo "a=(" ; rm -rf "$D"`,
  `echo "x a=(" ; rm -rf "$D"`,
  `grep "((" Makefile; rm -rf "$D"`,
  `echo "(( "; rm -rf "$D"`,
  `(( 1 + ; rm -rf "$D"`,
  `echo '<(' ; rm -rf "$D"`,
  `echo "\\$((" ; rm -rf "$D"`,
  `echo "x" "((" ; rm -rf "$D"`,
  `( rm -rf "$D" )`,
  `( (rm -rf "$D") )`,
  `(( rm -rf "$D" = 1 )); rm -rf "$D"`,
  `echo $(( $(rm -rf "$D") + 1 ))`,
  "echo $(( `rm -rf $D` + 1 ))",
  `for (( i=0; i<1; i++ )); do rm -rf "$D"; done`,
  "echo \"`echo \\`x\\`; rm -rf $D`\"",
  "echo \"`echo \\`rm -rf $D\\``\"",
  "echo `echo \\`x\\`; rm -rf $D`",
  "a=( `echo \\`x\\`; rm -rf $D` )",
  "echo \"`cat <(rm -rf $D)`\"",
  `echo "$(rm -rf $D)"`,
  `echo "a $(cat <(rm -rf $D)) b"`,
  `cat <(rm -rf "$D") <(command rm -rf "$D")`,
  `tee >(rm -rf "$D")`,
  `coproc rm -rf "$D"`,
  `coproc NAME { rm -rf "$D"; }`,
  `a=( $(rm -rf "$D") )`,
  "a=( `rm -rf $D` )",
  `a=( x <(rm -rf "$D") )`,
  `case $x in\n a) rm -rf "$D";;\nesac`,
  `case $x in a|b) rm -rf "$D" ;; *) echo n ;; esac`,
  `case $x in a) echo y;; b) rm -rf "$D";; esac`,
  `case $x in a) rm -rf "$D";; esac`,
  `if rm -rf "$D"; then echo y; fi`,
  `rm -rf "$D" -la | head`,
  `cat <(command rm -rf "$D")`,
  "echo \"`command rm -rf $D`\"",
  `a=( $(command rm -rf "$D") )`,
  `> /tmp/x rm -rf "$D"`,
  `2>/dev/null rm -rf "$D"`,
  `2> /dev/null rm -rf "$D"`,
  `<f rm -rf "$D"`,
  `>>x rm -rf "$D"`,
  `&>x rm -rf "$D"`,
  `FOO=1 >x rm -rf "$D"`,
  `a[1]=x rm -rf "$D"`,
  `a[1]=( x ) rm -rf "$D"`,
  `>|x rm -rf "$D"`,
  `<<<x rm -rf "$D"`,
  `<<< x rm -rf "$D"`,
  `&>>x rm -rf "$D"`,
];
for (const cmd of RM_PARSE_DENY) {
  test(`rm-parse denies: ${JSON.stringify(cmd)}`, () => {
    const r = run(cmd);
    assert.strictEqual(r.deny, true, r.reason);
    // The sandbox home may sit in /tmp; naming /tmp itself is then refused as a parent of home, which is reported first.
    assert.match(r.reason, / \/tmp$/.test(cmd) ? /rm-(?:var-target|home-root)/ : /rm-(?:var-target|wrapped)/);
  });
}

const RM_PARSE_ALLOW = [
  `(( rm -rf "$D" = 1 )); printf "%s\\n" "$ls"`,
  `(( rm -rf "$D" > 0 ))`,
  `(( (rm -rf "$D") ))`,
  `x=$(( rm -rf "$D" + 1 )); echo $x`,
  `for (( rm -rf "$D"=0; rm -rf "$D"<3; rm -rf "$D"++ )); do :; done`,
  `echo $(( rm -rf "$D" + 1 ))`,
  "echo \"\\`rm -rf $D\\`\"",
  "echo \\`rm -rf $D\\`",
  `a=( \\)\nrm -rf "$D"\n)`,
  `a=( ')'\nrm -rf "$D"\n)`,
  `a=( "x)"\nrm -rf "$D"\n)`,
  `a=( '$(rm -rf "$D")' )`,
  `a[${'x'.repeat(300)}]=( rm -rf "$D" )`,
  `a[${'x'.repeat(300)}]=(\nrm -rf "$D"\n)`,
  `declare -a v[${'x'.repeat(300)}]=( rm -rf "$D" )`,
  `echo "<(rm -rf $D)"`,
  `printf "%s\\n" "<(rm -rf $D)"`,
  `echo "x >(rm -rf $D) y"`,
  `echo \\<\\(rm -rf "$D"\\)`,
  `echo '<(rm -rf "$D")'`,
  `commands=( rm -rf "$D" -la )`,
  `commands=(\nrm -rf "$D"\n)`,
  `declare -a c=( rm -rf "$D" x )`,
  `echo x > rm`,
  `echo "2>/dev/null rm -rf $D"`,
  `cat <<'EOF'\nrm -rf $D\nEOF`,
  `grep "2>/dev/null rm -rf" foo`,
  `cat <f`,
  `echo hi >rm`,
  `> rm echo hi`,
];
for (const cmd of RM_PARSE_ALLOW) {
  test(`rm-parse allows: ${JSON.stringify(cmd)}`, () => {
    const r = run(cmd);
    assert.strictEqual(r.deny, false, r.reason);
  });
}

test('rule5 also denies inside a subagent call (agent_id present)', () => {
  const r = run('rm -rf "$D"', { extra: { agent_id: 'sub-1', agent_type: 'general-purpose' } });
  assert.strictEqual(r.deny, true, r.reason);
  assert.match(r.reason, /rm-var-target/);
});

test('rule5 knob: off passes, warn advises without denying, garbage stays deny', () => {
  const off = run('rm -rf "$D"', { env: { AUTOPILOT_BASH_GUARD_RMVAR_MODE: 'off' } });
  assert.strictEqual(off.deny, false);
  assert.doesNotMatch(off.ctx, /rm-var-target/);
  const warn = run('rm -rf "$D"', { env: { AUTOPILOT_BASH_GUARD_RMVAR_MODE: 'warn' } });
  assert.strictEqual(warn.deny, false);
  assert.match(warn.ctx, /rm-var-target/);
  assert.strictEqual(run('rm -rf "$D"', { env: { AUTOPILOT_BASH_GUARD_RMVAR_MODE: 'bogus' } }).deny, true);
});

test('recursive rm never throws on deeply nested quote/substitution input', () => {
  const { detectRecursiveRm } = require('../scripts/lib/recursive-rm-rules.js');
  for (const unit of ['a=( "$(', 'x="$(', '"`', '"((', "'((", '"<(', '"a=(']) {
    assert.doesNotThrow(() => detectRecursiveRm(`echo rm ${unit.repeat(25000)}`));
  }
});

test('recursive rm never throws on 25000 repeated redirection operators', () => {
  const { detectRecursiveRm } = require('../scripts/lib/recursive-rm-rules.js');
  for (const cmd of [`${'>'.repeat(25000)} rm -rf "$D"`, `echo rm ${'>'.repeat(25000)}`]) {
    assert.doesNotThrow(() => detectRecursiveRm(cmd));
  }
});

test('secret-print allows a tracked repo masker on the whole stream and keeps search patterns off the file list', () => {
  const mask = path.join(process.cwd(), 'scripts/lib/mask-secrets.js');
  const allow = [
    `cat .env 2>&1 | ${mask}`,
    `cat .env |& ${mask}`,
    `cat .env 2>/dev/null | ${mask}`,
    `${mask} < .env`,
    'awk -v x=1 \'/.env/\' readme',
    'awk -F : \'/id_ed25519/\' readme',
    'grep --regexp=\'.env\' readme',
    'rg -e id_ed25519 readme',
    'git grep -e \'.env\' -- readme',
    'sed -n \'/.env/p\' readme',
  ];
  for (const cmd of allow) {
    const r = run(cmd);
    assert.strictEqual(r.deny, false, `${cmd} -> ${r.reason}`);
  }
  const deny = [
    'cat .env | ' + mask,
    `cat .env | tee /tmp/x | ${mask}`,
    `cat .env 2>&1 | ${path.join(os.tmpdir(), 'mask-secrets.js')}`,
    'grep --file=.env readme',
    'sed -n -f .env readme',
    'awk -f .env readme',
    'grep pattern -- .env',
    'awk \'{print}\' .env',
  ];
  for (const cmd of deny) assert.strictEqual(run(cmd).deny, true, cmd);
  // The modified-file case runs in its own throwaway repo; the checkout under test is never written.
  const repo = fs.realpathSync(mk('blg-maskrepo-'));
  const own = path.join(repo, 'scripts/lib/mask-secrets.js');
  fs.mkdirSync(path.dirname(own), { recursive: true });
  fs.copyFileSync(mask, own);
  const git = (...a) => assert.strictEqual(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-C', repo, ...a]).status, 0, a.join(' '));
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'x');
  assert.strictEqual(run(`cat .env 2>&1 | ${own}`, { repo }).deny, false);
  fs.appendFileSync(own, '\n');
  assert.strictEqual(run(`cat .env 2>&1 | ${own}`, { repo }).deny, true, 'modified tracked masker');
});

test('守門修正: mask coverage, relative mask paths, and awk/sed clusters', () => {
  const mask = path.join(process.cwd(), 'scripts/lib/mask-secrets.js');
  const allow = [
    `cat .env |& ${mask}`,
    `cat .env 2>&1 | ${mask}`,
    `cat .env 2>/dev/null | ${mask}`,
    "awk -Ff.env '{print $1}' readme",
    "awk -F : '{print $1}' readme",
  ];
  for (const cmd of allow) assert.strictEqual(run(cmd).deny, false, cmd);
  const sub = path.join(process.cwd(), 'subdir');
  const deny = [
    `cat .env > raw.log |& ${mask}`,
    `cat .env > raw.log |& ./scripts/lib/mask-secrets.js`,
    `cd ${sub} && cat .env 2>&1 | ./scripts/lib/mask-secrets.js`,
    `cd subdir && cat .env 2>&1 | ./scripts/lib/mask-secrets.js`,
    'awk -f.env x',
    'sed -nf .env x',
    'awk -f .env readme',
  ];
  for (const cmd of deny) assert.strictEqual(run(cmd).deny, true, cmd);
});

// Rule 8: never print secrets into a Bash transcript. Commands are hook input only; never executed.
const secretDenial = '這個指令會印出秘密。要檢查設定，請用 safe-inspect（自動遮罩），或用 grep -c / -l 只看有沒有、在哪一行。整行指令一起判斷：同一行若也在建檔或寫檔，請把建檔和讀取拆成兩次執行。 (secret-print)';
// block-mode denial additionally carries the fix+doc tail (hooks/lib/gate-hint.js,
// Fleet-Task 01M803Z0SF3MQG07WYWH3TH25T); the warn-mode advisory does not.
const secretDenialBlocked = secretDenial.replace(' (secret-print)', '（觸發段：第 1 段） (secret-print)') + '修正：改用 node scripts/safe-inspect.js 看秘密（自動遮罩），或 grep -c / -l 只數不讀 參閱：docs/guide/safe-inspect.md';
const secretDenialSeg = (n) => secretDenialBlocked.replace('（觸發段：第 1 段）', `（觸發段：第 ${n} 段）`);
const secretDenialWarn = secretDenial.replace(' (secret-print)', '（觸發段：第 1 段） (secret-print)');
const secretDenied = [
  'docker inspect web', 'docker container inspect web',
  "docker inspect --format '{{.Config.Env}}' web",
  "docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' web",
  "docker inspect --format='{{json .Config}}' web",
  "docker inspect -f '{{json .}}' web",
  "docker inspect -f '{{ .Config }}' web",
  'docker --context prod inspect web',
  'docker exec web env', 'docker exec -it web printenv PASSWORD',
  'docker exec --user root web /usr/bin/env',
  "docker exec web sh -c 'printenv'",
  'docker compose config', 'docker compose -f compose.yml config --services',
  'docker-compose config', 'docker-compose --project-name app config',
  'env', 'env FOO=1', 'env -i FOO=1', 'env -u FOO', 'printenv', 'printenv NAME',
  'set', 'export -p', 'export -np',
  'sudo -u nobody timeout 5 env', 'timeout 5 sudo cat .env',
  'env FOO=1 cat app.env', 'true && cat .env.local; echo done',
  '> /tmp/blg-out.log cat .env',
  'cat .env | wc -l', "bash -c 'cat .env'", "sudo bash -c 'cat .env'",
  'echo $(cat .env)', 'cat < .env',
  "sed -n '1,8p' config_main.php", "awk '{print}' dbdef.h",
  'less tls.pem', 'more tls.key', 'head id_ed25519', 'tail auth.json',
  'bat credentials.local', 'grep PASSWORD app-secret.yml',
  'rg PASSWORD access.token', 'ugrep PASSWORD .netrc', 'cat .pgpass', 'cat my.cnf',
  "cat '/tmp/service secret.txt'", 'cat config/*.env',
  // readhole1b: 版本物件裡的憑證類檔案
  'git show HEAD:.env', 'git show HEAD:.env | wc -l', 'git show v3:config/auth.json',
  'git cat-file -p HEAD:credentials.local', 'git cat-file -p HEAD:sub/deploy.token',
  'kubectl get secret db -o yaml', 'kubectl get secrets -ojson',
  "kubectl -n prod get secret db --output=jsonpath='{.data}'",
  "kubectl get secrets -o go-template='{{.data}}'", 'kubectl describe secret db',
  'kubectl describe secrets', 'kubectl --context prod describe secret db',
  "grep -n 'secret' docker-compose.yml",
];
for (const cmd of secretDenied) {
  test(`secret-print denies: ${cmd}`, () => {
    const r = run(cmd);
    assert.strictEqual(r.status, 0, 'same exit status as existing guard denials');
    assert.strictEqual(r.deny, true);
    assert.strictEqual(r.reason, cmd.startsWith('true && cat .env') ? secretDenialSeg(2) : secretDenialBlocked, 'one line, without echoing command contents');
  });
}
for (const cmd of [
  'grep -c PASSWORD .env', 'grep -l DB_PASS -r config/', 'rg -l PASSWORD .env',
  'ugrep -ic PASSWORD .env', 'grep -L PASSWORD .env', 'rg -q PASSWORD .env',
  'grep --files-with-matches PASSWORD .env', 'rg --count PASSWORD .env',
  'env FOO=1 node x.js', 'env -i FOO=1 node x.js', 'set -e', 'export FOO=1',
  "docker inspect -f '{{.State.Status}}' web", "docker inspect --format='{{json .State}}' web",
  'docker exec web env FOO=1 node x.js',
  'cat README.md', 'cat id_rsa.pub', 'cat /tmp/id_ed25519.pub',
  'echo "cat .env"', "cat <<'EOF'\ncat .env\nEOF", '# cat .env\necho ok',
  'kubectl get secrets', 'kubectl get pods -o yaml', 'docker compose ps',
  // readhole1b: 一般路徑與純 metadata 照舊放行
  'git show HEAD:README.md', 'git show HEAD:src/a.js', 'git show --stat HEAD',
]) {
  test(`secret-print allows: ${cmd}`, () => assert.strictEqual(run(cmd).deny, false));
}

for (const cmd of [
  'grep -n PASSWORD .env', 'grep -n PASSWORD config.yml',
  'rg -t yaml PASSWORD config/', "rg -g '*.yml' PASSWORD config/",
  'git grep --no-index --max-depth 2 DB_PASSWORD', 'grep -T -n PASSWORD .env',
  'rg -T json PASSWORD config/', 'rg -d 2 PASSWORD config/',
  'rg --max-depth 2 PASSWORD config/', 'rg -M 80 PASSWORD config/',
  'rg --max-columns 80 PASSWORD config/',
  "rg -i 'api_key|secret' config/", "grep -E 'TOKEN' a.yml", 'git grep -n --no-index DB_PASSWORD',
  'egrep -n passwd config.yml', 'grep -P PRIVATE_KEY config.yml',
  'grep -e MODE -e DB_PASSWORD config.yml', 'grep -nEe DB_PASSWORD config.yml',
  'grep -ePASSWORD config.yml', 'rg --regexp=api_key config/',
  'git -C src grep -n --untracked DB_PASSWORD', 'grep -- DB_PASSWORD config.yml',
  "grep -e '-q|TOKEN' config.yml", "rg -e '-c|SECRET' config.yml",
  'grep -n KEY config.yml', 'grep -n KEY_ID config.yml', 'rg encryption_key config/',
  'grep -n PASSWORD config.yml; mask-secrets',
  'grep -n PASSWORD config.yml || mask-secrets',
  'grep -n PASSWORD config.yml | tee /dev/stderr | mask-secrets',
  'echo mask-secrets; grep -n PASSWORD config.yml',
]) {
  test(`secret-print grep pattern denies: ${cmd}`, () => {
    const r = run(cmd);
    assert.strictEqual(r.status, 0);
    assert.strictEqual(r.deny, true);
    assert.strictEqual(r.reason, cmd.startsWith('echo mask-secrets') ? secretDenialSeg(2) : secretDenialBlocked);
  });
}
// guardmsg4b: a recursive key-name search over the whole current dir gets one extra sentence
// pointing at a content-free way to search. The verdict is unchanged; the sentence appears in
// this case only — every other secret-print denial keeps the plain message above.
const keyWalkHint = '搜原始碼用 git grep，或加 --include 指定副檔名。';
const keyWalkDenialBlocked = secretDenial.replace(' (secret-print)', `${keyWalkHint}（觸發段：第 1 段） (secret-print)`) + secretDenialBlocked.slice(secretDenialBlocked.indexOf('修正：'));
test('secret-print: a recursive key-name walk of the whole current dir adds the git-grep hint', () => {
  for (const cmd of ['rg TOKEN', 'grep -rn TOKEN .', 'grep -Rn TOKEN .']) {
    const r = run(cmd);
    assert.strictEqual(r.status, 0, cmd);
    assert.strictEqual(r.deny, true, cmd);
    assert.strictEqual(r.reason, keyWalkDenialBlocked, cmd);
  }
  // same key name, not a whole-dir walk: the plain message stays
  for (const cmd of ['grep -n TOKEN app.yaml', 'grep -rn TOKEN src', 'rg TOKEN src', 'rg -t yaml PASSWORD config/']) {
    const r = run(cmd);
    assert.strictEqual(r.deny, true, cmd);
    assert.strictEqual(r.reason, secretDenialBlocked, cmd);
  }
});
for (const cmd of [
  'grep -c PASSWORD .env', 'grep -l SECRET -r config', 'rg -q TOKEN x',
  'egrep -L SECRET config.yml', 'git grep -l DB_PASSWORD',
  'grep --count PASSWORD .env', 'grep --files-with-matches SECRET config.yml',
  'grep --files-without-match TOKEN config.yml', 'rg --quiet TOKEN x',
  'grep --silent PASSWORD .env', 'grep -ne PASSWORD -c .env',
  'grep -n PASSWORD .env | mask-secrets',
  'grep -n PASSWORD .env | safe-inspect',
  'rg TOKEN config/ | node scripts/safe-inspect.js',
  'git grep DB_PASSWORD | ./mask-secrets',
  "rg -g '!*secret*' mode src", 'rg --files src/secret',
  'rg -t secret mode src', 'rg -T secret mode src',
  'grep -n image: docker-compose.yml', 'grep -rn keyboard src', 'grep -n MonkeyPatch x',
  "grep -e mode --include='*secret*' src", 'git log --grep=SECRET',
  // MYSQL_ROOT alone has no secret key-name word. The real incident is caught
  // by output redaction (layer 1), rather than the pattern guard (layer 2).
  "grep -nE 'percona|my.cnf|custom.cnf|MYSQL_ROOT|image:' docker-compose.yml",
]) {
  test(`secret-print grep pattern allows: ${cmd}`, () => assert.strictEqual(run(cmd).deny, false));
}

// Fleet-Task 01MAHJ9DHE0ZHNA2NJV09P8M1R: a key-name search over source, documents or names passes; credential files,
// settings, logs and anything the rule cannot read off the command stay denied.
const RULES_FILE = path.join(__dirname, '../scripts/lib/bash-launch-rules.js');
const secretHit = (rules, cmd) => !!rules.detectSecretPrint(cmd, { strict: true });
const searchAllowed = [
  // named source files and documents
  "grep -n 'secret' README.md", "grep -nE 'startRound|PRIMARY KEY' server/src/round.ts",
  'grep -n TOKEN a.js b.py c.rs', 'grep a.js -e TOKEN b.js', 'grep -nEe TOKEN a.go', 'grep -n TOKEN $D/a.js', 'grep -n TOKEN src/*.ts',
  'grep -n TOKEN src/*.{js,ts}', 'grep -n TOKEN < a.js', "grep -n 'lane_key=\\|LANE_KEY=' bin/a.sh bin/b.sh | cat -A | cut -c1-160",
  "grep -rn 'key\"s\"' $H/bin | cut -c1-120", "bash -c 'grep -n TOKEN a.js'", 'env LC_ALL=C grep -n TOKEN a.js',
  // tracked files
  'git grep -n "secret-print" -- hooks scripts', 'git grep -n DB_PASSWORD', 'git -C src grep -n DB_PASSWORD', 'git grep --max-depth 2 DB_PASSWORD',
  "git grep -n -E 'pool_account|token_account_mismatch' $S -- src hub | cut -c42-",
  // a walk limited to source
  "grep -rn --include='*.js' TOKEN src", 'grep -rn --include=*.js --include=*.md TOKEN .', "rg -g '*.ts' TOKEN src", 'rg -t rust TOKEN', 'rg --type=py TOKEN src',
  // piped names or source
  'ls tools/briefs | grep -iE "secret|redact"', "find . -name '*.js' | grep -i token", 'git ls-files | grep -i key', 'git log --oneline -20 | grep -i token',
  'git diff HEAD~1 | grep -n TOKEN', 'git show HEAD | grep -n TOKEN', 'git diff HEAD~1 -- src a.js | grep TOKEN', 'git grep -n foo | grep -i token',
  "git show $S:$c/$f.rs 2>/dev/null | awk '/^#\\[cfg\\(test\\)\\]/{exit}{print NR\":\"$0}' | grep -E '\\.pool\\b|\\.pool_key' | head -25",
  'for f in a b; do git show $S:src/$f.rs | grep pool_key; done', 'cat a.js | grep TOKEN', 'head -n 20 a.js | grep TOKEN', 'tail -20 a.md | grep TOKEN',
  "sed -n '1,40p' a.ts | grep TOKEN", 'ls | grep -v old | grep token',
];
const namedAllowed = [ // the word is only part of a source or document name
  'cat hooks/secret-output-redact.js', 'git show HEAD:hooks/secret-output-redact.js', "sed -n '1,60p' client/scenes/SecretDoorScene.ts",
  "sed -n '1,40p' scripts/lib/mask-secrets.js test/mask-secrets.test.js", 'cat docs/credentials-howto.md', 'cat secrets.test.js', 'cat secrets.prod.py', 'grep -n TOKEN secrets.prod.py',
  'grep -n "tokenize" a.test.js', 'cat docs/guide/safe-inspect.md', 'node scripts/safe-inspect.js --help', "git show HEAD:src/token_bucket.rs | sed -n '1,40p'",
  "ls server/src/login; grep -l 'token' server/src/login/*.ts",
];
const searchDenied = [ // unknown or value-bearing input: only the default keeps these denied
  'grep -n TOKEN app.yaml', 'grep -n TOKEN app.conf', 'grep -n TOKEN run.log', 'grep -n TOKEN out.jsonl', 'grep -n TOKEN notes.txt', 'grep -n TOKEN config',
  'grep -n TOKEN a.js.bak', 'grep -n TOKEN a.js~', 'grep -n TOKEN a.js app.yaml', 'grep app.yaml -e TOKEN', 'grep -e TOKEN app.yaml', 'grep -n TOKEN $F',
  'F=.env; grep -n TOKEN $F', 'grep -n TOKEN "$(ls -t | head -1).js"', 'grep -n TOKEN .env*.js', 'grep -n TOKEN {.env,a.js}', 'grep -n TOKEN',
  'grep -rn TOKEN src', 'grep -rn TOKEN .', 'grep -Rn TOKEN', 'rg TOKEN', 'rg TOKEN src', 'rg -t sh TOKEN', 'rg -t java TOKEN', "rg -g '!*.js' TOKEN",
  "grep -rn --include='*.js' --include='*.yaml' TOKEN src", "grep -rn --include='*' TOKEN src", "grep -rn --include='*.js' TOKEN src app.yaml",
  'git grep --no-index TOKEN', 'git grep --untracked TOKEN', 'grep --unknown-flag TOKEN a.js',
  // looking for the value itself
  'grep -no TOKEN a.js', "grep --only-matching 'TOKEN.*' a.js", "git grep -ho 'TOKEN.*'", "grep -n 'TOKEN=.*' a.js", "grep -nE 'api_key: *\\S+' a.md",
  "grep -nP '(?:token|key)\\s*[=:]\\s*\\S+' a.js", "git grep -nE 'TOKEN=[A-Za-z0-9]+'", "grep -n '\\(token\\|name\\)=.*' a.js", "grep -rnE '\"api_key\"*' src",
  // pipelines
  'my-tool | sort | grep TOKEN', 'my-tool | cat | grep TOKEN', '(my-tool) | grep TOKEN', '{ my-tool; ls; } | grep TOKEN', 'my-tool | (cat | grep TOKEN)',
  'curl -s http://localhost/x | grep token', 'ssh host cat a.js | grep TOKEN', 'docker logs web | grep TOKEN', 'my-tool | grep TOKEN', 'cat run.log | grep TOKEN',
  'cat app.yaml | grep TOKEN', 'cat a.js app.yaml | grep TOKEN', 'cat | grep TOKEN', 'cat < app.yaml | grep TOKEN', 'cat <(my-tool) | grep TOKEN', 'echo "$X" | grep TOKEN',
  'ls | xargs grep TOKEN', 'ls | xargs cat | grep TOKEN', 'ls | xargs grep TOKEN a.js', 'find . -type f -exec cat {} + | grep TOKEN',
  "awk 'BEGIN{for(k in ENVIRON)print k,ENVIRON[k]}' a.js | grep TOKEN", "awk '{while((getline l < \"x\")>0)print l}' a.js | grep TOKEN",
  "sed -n '1r app.yaml' a.js | grep TOKEN", "sed 's/x/y/e' a.js | grep TOKEN",
  'git show HEAD:app.yaml | grep TOKEN', 'git diff -- app.yaml | grep TOKEN', 'git log -p app.yaml | grep TOKEN', 'git diff --no-index /dev/null conf | grep TOKEN',
  'git log -p -- .env | grep TOKEN', 'git -c diff.external=x diff | grep TOKEN', 'git cat-file -p abc123 | grep TOKEN', 'GIT_EXTERNAL_DIFF=x git diff | grep TOKEN',
];
// 01MB0758: downstream field-cut (file:line only) and key-word phrases pass; dropping the cut or
// widening it to a range / char cut stays denied.
const trimmedAllowed = [
  "grep -rnIiE '(PASSWORD|SECRET|TOKEN|KEY)' hooks scripts | awk -F: '{print $1\":\"$2}' | head -30",
  "grep -rnIiE 'PASSWORD|SECRET|TOKEN|KEY' hooks/_shared hooks/_shared/secret-patterns.js | cut -d: -f1,2 | head -40",
  "grep -rn 'TOKEN' hooks | cut -d: -f1 | head",
  "grep -rn 'TOKEN' hooks | cut -d : -f 1,2",
  "grep -rn 'TOKEN' hooks | awk -F: '{print $1, $2}'",
  "grep -nH 'TOKEN' a.js | cut -d: -f1,2 | head",
  "grep -Hn 'PASSWD' work.txt | cut -d: -f1,2 | head",
  "git grep -nH 'TOKEN' -- app.yaml | cut -d: -f1,2 | head",
  "rg -nH 'TOKEN' hooks | cut -d: -f1,2 | head",
  "grep -n 'Secret 章節' a.js | head",
  "grep -rn --include='*.js' 'Token 紀律' src | head",
];
const trimmedDenied = [
  "grep -rnIiE '(PASSWORD|SECRET|TOKEN|KEY)' hooks scripts | head -30",
  "grep -rnIiE 'PASSWORD|SECRET|TOKEN|KEY' hooks/_shared hooks/_shared/secret-patterns.js | cut -d: -f1-3 | head -40",
  "grep -rnIiE 'PASSWORD|SECRET|TOKEN|KEY' hooks/_shared hooks/_shared/secret-patterns.js | head -40",
  "grep -rn 'TOKEN' hooks | cut -d: -f3 | head",
  "grep -rn 'TOKEN' hooks | cut -c1-90 | head",
  "grep -rn 'TOKEN' hooks | awk -F: '{print $0}' | head",
  "grep -rn 'TOKEN' hooks | awk '{print $1\":\"$2}' | head",
  "grep -rn 'TOKEN' hooks | cut -f1,2 | head",
  "grep -rn 'TOKEN' hooks",
  "grep -rn 'TOKEN' hooks | tee out.txt | cut -d: -f1,2",
  "grep -n 'TOKEN' app.yaml | cut -d: -f1,2 | head",
  "grep -rn -A1 'TOKEN' hooks | cut -d: -f1,2 | head",
  "grep -rn -B1 'TOKEN' hooks | cut -d: -f1,2 | head",
  "grep -rn -C 1 'TOKEN' hooks | cut -d: -f1,2 | head",
  "grep -Hn -1 'PASSWD' work.txt | cut -d: -f1,2 | head",
  "grep -Hn -2 'SECRET' work.txt | cut -d: -f1,2 | head",
  "grep -r 'PASSWD 紀律' .",
  "grep -rn 'Secret 章節' docs | head",
  "grep -rn 'Token 紀律' docs memory | head",
  "grep -rn 'key: prod' docs | head",
  "grep -rnE 'Token 紀律|Secret 章節' docs | head",
  "grep -rnE '(Token 紀律|Secret 章節)' docs | head",
  "grep -rnE 'TOKEN|Token 紀律' docs | head",
  "grep -rnE 'TOKEN|Secret 章節' docs | head",
  "grep -r 'TOKEN' hooks | cut -d: -f1,2 | head",
  "grep -rn --after-context=1 'TOKEN' hooks | cut -d: -f1,2 | head",
  "grep -H 'TOKEN' app.yaml | cut -d: -f1,2 | head",
  "grep -rnE 'Token 紀律|.*' docs | head",
  "grep -rnE '(TOKEN|Token 紀律)' docs | head",
  "grep -rnHh 'TOKEN' hooks | cut -d: -f1,2 | head",
  "grep -rnZ 'TOKEN' hooks | cut -d: -f1,2 | head",
  "rg 'TOKEN' app.yaml | cut -d: -f1,2 | head",
  "rg -0 'TOKEN' hooks | cut -d: -f1,2 | head",
  "rg -H -N 'TOKEN' hooks | cut -d: -f1,2 | head",
  "rg -H 'TOKEN' hooks | cut -d: -f1,2 | head",
  "grep -rnz 'TOKEN' hooks | cut -d: -f1,2 | head",
  "grep -rn 'TOKEN' hooks | tail -c100 | cut -d: -f1,2 | head",
  "grep -rn 'TOKEN' hooks > /dev/stderr | cut -d: -f1,2 | head",
  "grep -rn 'TOKEN' hooks 1> out.txt | cut -d: -f1,2 | head",
  "grep -rn --null 'TOKEN' hooks | cut -d: -f1,2 | head",
  "rg --null 'TOKEN' hooks | cut -d: -f1,2 | head",
  "rg -nH -p 'TOKEN' hooks | cut -d: -f1,2 | head",
  "grep -rn -C 100 'key: prod' app.yaml | head",
  "grep -rnz 'Token 紀律' app.yaml | head",
  "grep -rn 'TOKEN\nSECRET' app.yaml | head",
  "grep -rn 'TOKEN' app.yaml | cut -d: -f1,2 | head",
  "rg -nHI 'TOKEN' app.yaml | cut -d: -f1,2 | head",
  "grep -rn 'TOKEN' hooks 1<>/dev/stderr | cut -d: -f1,2 | head",
  "grep -rn 'TOKEN' hooks | awk -F: \"{print $1}\" | head",
  "grep -rn 'TOKEN' hooks | awk -F: \"{print $1\\\":\\\"$2}\" | head",
  "grep -rnE \"Token 紀律`id`\" app.yaml | head",
  "grep -rn ' TOKEN' app.yaml | head",
  "grep -rn 'TOKEN' app.yam* | cut -d: -f1,2 | head",
  "F=.env; grep -rn 'TOKEN' \"$F\" | cut -d: -f1,2 | head",
  "> /dev/stderr grep -rn 'TOKEN' hooks | cut -d: -f1,2 | head",
  "grep -rn 'TOKEN' hooks | > /dev/stderr head | cut -d: -f1,2 | head",
  "grep -rnE 'TOKEN( 紀律)?' docs | head",
  "grep -rnv 'Token 紀律' docs | head",
  "grep -rn -e 'Token 紀律' -e '.*' docs | head",
];
test('secret-print: downstream file:line cut and key-word phrases allow, widening stays denied', () => {
  const rules = require(RULES_FILE);
  for (const cmd of trimmedAllowed) assert.strictEqual(secretHit(rules, cmd), false, cmd);
  for (const cmd of trimmedDenied) assert.strictEqual(secretHit(rules, cmd), true, cmd);
});
test('secret-print: denial names the triggering segment', () => {
  const rules = require(RULES_FILE);
  const hit = rules.detectSecretPrint("echo ok; grep -rn 'TOKEN' hooks | head", { strict: true, cwd: __dirname });
  assert.strictEqual(hit.why.endsWith('（觸發段：第 2 段）'), true);
});
const credentialDenied = [ // credential files, whatever the search
  'grep -n TOKEN .env', 'grep -n TOKEN a.js .env b.js', 'grep a.js -e TOKEN .env', 'grep -e TOKEN -f .env a.js', 'grep -n -eTOKEN .env', 'grep -n TOKEN secrets.py',
  'cat secrets.py', 'cat secrets.prod.yaml', 'cat credentials.prod.json', 'cat credential.py', 'cat credentials.md', 'cat credentials.json', 'cat my-secret', 'cat app-secret.yaml', 'cat app-secret.js.bak',
  'cat secret.env', 'grep TOKEN credentials.json', 'grep TOKEN tls.pem', 'grep TOKEN x.service.d/secret-a.sh', 'git show HEAD:config/.env', 'git show HEAD:secrets.py',
  "git show HEAD:.env | sed -n '1,40p'", 'git grep TOKEN -- .env', "git grep TOKEN -- '.env*'", 'git grep TOKEN HEAD:.env', 'git grep TOKEN -- secrets.py',
  'env | grep TOKEN', 'env | cat | grep TOKEN',
  "bash -c 'grep -n TOKEN .env'", "bash -c 'env | grep TOKEN'", "bash -c 'cat a.js .env'",
];
const splitWordDenied = [ // a key word followed by a quote is still a key name outside a code directory
  "grep -n 'TOKEN\"prod' app.yaml", "grep -rn 'TOKEN\"prod' config", "grep -rn 'TOKEN\"prod' .", "grep -rn 'TOKEN|key\"s\"' src", "grep -rn --include='*.yaml' 'key\"s\"' src",
  "my-tool | grep 'TOKEN\"prod'",
];
const hiddenSeparatorDenied = [ // the separator is written so that it is not a plain = or :
  "grep -nP 'TOKEN\\x3d\\S+' a.js", "grep -nP 'TOKEN\\u003d\\w+' a.js", "grep -nP 'TOKEN\\075\\w+' a.js", "grep -nE 'TOKEN[=]\\w+' a.js", "grep -nE 'TOKEN[:=]\\w+' a.js",
  "grep -nE 'TOKEN[^a-z]\\w+' a.js", "grep -nE 'TOKEN[0-z]\\w+' a.js", "grep -nP 'TOKEN\\W\\w+' a.js", "grep -n 'TOKEN.*' a.js", "grep -nE 'TOKEN.[a-z]+' a.js",
  "grep -nP 'TOKEN(?==)' a.js", "grep -nP 'TOKEN\\p{P}\\w+' a.js", "grep -nP 'TOKEN\\=\\w+' a.js", "grep -nE '(token\\)|name).+' a.js", "grep -nE '([)]token|name).+' a.js",
  'grep -n "TOKEN$X" a.js', "grep -n -F -E 'TOKEN=.*' a.js", "git grep -nP 'TOKEN\\x3d\\S+'", "grep -nE 'TOKEN=\\w+' a.js", 'grep -n -e TOKEN -f pats.js a.js',
];
test('secret-print: a quoted split word and a hidden separator do not hide a value search', () => {
  const rules = require(RULES_FILE);
  for (const cmd of [...splitWordDenied, ...hiddenSeparatorDenied]) assert.strictEqual(secretHit(rules, cmd), true, cmd);
  for (const cmd of ["grep -n 'TOKEN=' a.js", "grep -nE '^(a_key|b_key)\\(\\)' a.sh", "grep -nE '\\btoken\\b\\s*' a.js", "grep -nE 'key_[a-z]+$' a.js", "grep -n 'key: prod' a.md",
    "grep -rnF 'key\"s\".' src"]) assert.strictEqual(secretHit(rules, cmd), false, cmd);
});
// Ways to route a value through something that looks like source.
const borrowedDenied = [
  "grep -rE 'key\"s\"|.*' src", "grep -rE 'key\"s\"|x' src", "grep -r -e 'key\"s\"' -e x src", "grep -rn 'key\"s\".' src",
  "awk -v k=\"$API_KEY\" '{print k}' a.js | grep TOKEN", "awk -v k=`id` '{print k}' a.js | grep TOKEN", "awk '{print ENVIRON[\"X\"]}' a.js | grep TOKEN",
  'awk "{print \\"$X\\"}" a.js | grep TOKEN', "awk -F\"$X\" '{print FS}' a.js | grep TOKEN", "awk '{print x}' x=$X.js a.js | grep TOKEN", "awk '{print SYMTAB[\"X\"]}' a.js | grep TOKEN",
  'cp app.yaml a.md; grep TOKEN a.md', 'ln -s app.yaml ./a.md && grep TOKEN a.md', 'my-tool > a.md; grep TOKEN a.md', 'my-tool >a.md; cat a.md | grep TOKEN', 'my-tool | tee a.md; grep TOKEN a.md',
  'curl -so a.js http://localhost/x; grep TOKEN a.js',
  'git log --format="$X" | grep TOKEN', 'find . -printf "$X" | grep TOKEN', 'git rev-parse $X | grep TOKEN', 'ls $(my-tool) | grep TOKEN', 'ls `my-tool` | grep TOKEN',
  'ls(){ my-tool; }; ls | grep TOKEN', './ls | grep TOKEN', "git grep TOKEN -- ':(icase)id_rsa'", 'bash -c "grep -rn TOKEN a.js"', 'docker exec web grep -rn TOKEN a.js',
];
test('secret-print: values routed through source-looking input stay denied', () => {
  const rules = require(RULES_FILE);
  for (const cmd of borrowedDenied) assert.strictEqual(secretHit(rules, cmd), true, cmd);
});
test('secret-print: a recursive search proves its x.js operand is a file', () => {
  const rules = require(RULES_FILE);
  const dir = mk('blg-kind-');
  const hit = (cmd) => !!rules.detectSecretPrint(cmd, { strict: true, cwd: dir });
  fs.writeFileSync(path.join(dir, 'a.js'), 'x\n');
  fs.writeFileSync(path.join(dir, 'app.yaml'), 'x\n');
  fs.writeFileSync(path.join(dir, 'config'), 'x\n');
  fs.symlinkSync('app.yaml', path.join(dir, 'link.js'));
  fs.mkdirSync(path.join(dir, 'd.js'));
  fs.writeFileSync(path.join(dir, 'd.js', 'b.js'), 'x\n');
  for (const cmd of ['grep -rn TOKEN a.js', 'rg TOKEN a.js', `cd / && grep -rn TOKEN ${dir}/a.js`, `cd ${dir}/d.js && grep -Rn TOKEN b.js`, 'grep -n TOKEN gone.js']) assert.strictEqual(hit(cmd), false, cmd);
  for (const cmd of ['grep -rn TOKEN d.js', 'grep -Rn TOKEN a.js d.js', 'rg TOKEN d.js', 'grep -n TOKEN d.js', 'grep -rn TOKEN gone.js', 'grep -rn TOKEN *.js', 'cd "$X" && grep -rn TOKEN a.js',
    'cd d.js; grep -rn TOKEN a.js', 'env -C d.js grep -rn TOKEN a.js', 'grep -n TOKEN link.js', 'cat link.js | grep TOKEN', "rg -g '*.js' TOKEN config"]) assert.strictEqual(hit(cmd), true, cmd);
});
// PM ruling 01MAN8CR9GZ9C22GR4PV1A3M1S: a credential file named in the command is never searched or printed.
const namedFiles = ['secrets.js', 'src/secrets.js', 'secrets.yaml', 'secrets.json', '.env', 'config/.env.local', 'prod.env', 'tls.pem', 'id_rsa', '~/.ssh/id_ed25519'];
const namedReads = [
  (f) => `grep -n TOKEN ${f}`, (f) => `grep -rn TOKEN ${f}`, (f) => `grep -n mode a.js ${f}`, (f) => `grep -rn --include='*.js' TOKEN ${f}`, (f) => `grep -nF TOKEN ${f}`,
  (f) => `rg TOKEN ${f}`, (f) => `rg -L TOKEN ${f}`, (f) => `rg -rl TOKEN ${f}`, (f) => `rg -tcpp TOKEN ${f}`, (f) => `rg -t js mode ${f}`,
  (f) => `cat ${f}`, (f) => `cat a.js ${f}`, (f) => `cat ${f} | grep TOKEN`, (f) => `cat < ${f}`, (f) => `head -5 ${f}`,
  (f) => `sed -n '1,5p' ${f}`, (f) => `sed 's/a/b/' ${f}`, (f) => `sed 5q ${f}`, (f) => `sed -n '1,5p' ${f} | grep TOKEN`, (f) => `awk '{print}' ${f}`,
  (f) => `bash -c "cat ${f}"`,
];
const namedSettings = [ // an ordinary settings file: searching it for a key name
  'grep -n TOKEN app.yaml', 'rg TOKEN app.yml', 'cat app.yaml | grep TOKEN', "sed -n '1,5p' app.yaml | grep TOKEN", "sed 's/a/b/' app.yaml | grep TOKEN", 'git show HEAD:app.yaml | grep TOKEN',
];
test('secret-print: a credential or settings file named in the command stays denied', () => {
  const rules = require(RULES_FILE);
  for (const f of namedFiles) for (const read of namedReads) assert.strictEqual(secretHit(rules, read(f)), true, read(f));
  for (const f of ['secrets.js', 'secrets.yaml', '.env', 'tls.pem', 'id_rsa']) {
    for (const cmd of [`git show HEAD:${f}`, `git show :${f}`, `git show :0:${f}`, `git grep TOKEN -- ${f}`]) assert.strictEqual(secretHit(rules, cmd), true, cmd);
  }
  for (const cmd of namedSettings) assert.strictEqual(secretHit(rules, cmd), true, cmd);
  for (const cmd of ["sed -i 's/a/b/' .env", "sed 's/a/b/' README.md", 'rg -L mode src', 'grep -L TOKEN .env', 'rg -il TOKEN .env']) assert.strictEqual(secretHit(rules, cmd), false, cmd);
});
// A search over source stays denied when the same call names a credential file anywhere.
const namedElsewhere = [
  'cp .env /tmp/a.js; cd /tmp; grep -n TOKEN a.js', 'cp .env /tmp/b/; grep -n TOKEN a.js', 'ln -s tls.pem /tmp/a.js; cd /tmp; grep -n TOKEN a.js',
  'cat .env > /tmp/a.js; cd /tmp; grep -n TOKEN a.js', 'curl -so /tmp/a.js file:///srv/app/.env; cd /tmp; grep -n TOKEN a.js',
  "cp .env /tmp/a.js; bash -c 'cd /tmp; grep -n TOKEN a.js'", "bash -c 'cp secrets.yaml /tmp/a.js'; cd /tmp; grep -n TOKEN a.js",
  "python3 -c \"import shutil; shutil.copy('.env', '/tmp/a.js')\"; cd /tmp; grep -n TOKEN a.js", 'F=id_rsa; dd if=$F of=/tmp/a.js; cd /tmp; git grep -n TOKEN',
  'tr a b < .env > /tmp/a.js; cd /tmp; cat a.js | grep TOKEN', 'bash <<E\ncp .env /tmp/a.js\nE\ncd /tmp; grep -n TOKEN a.js',
];
const namedNowhere = [
  'cp b.js /tmp/c.js; cd /tmp; grep -n TOKEN a.js', 'cat b.js > /tmp/c.js; cd /tmp; grep -n TOKEN a.js', "bash -c 'cd /tmp; grep -n TOKEN a.js'",
  "bash -c 'grep -n secret-print a.js'", 'cd /srv/fix-secret-print && grep -n TOKEN a.js', 'cp .env /tmp/a.js; cat a.js',
];
test('secret-print: a credential file named elsewhere in the call keeps the search denied', () => {
  const rules = require(RULES_FILE);
  for (const cmd of namedElsewhere) assert.strictEqual(secretHit(rules, cmd), true, cmd);
  for (const cmd of namedNowhere) assert.strictEqual(secretHit(rules, cmd), false, cmd);
  assert.strictEqual(secretHit(rules, 'cp app.yaml /tmp/a.js; cd /tmp; grep -n TOKEN a.js'), true, 'a settings file copied to a source name');
  // Negative control: without this check the first sample passes (the copy check is off too, it also looks at the name).
  const src = fs.readFileSync(RULES_FILE, 'utf8');
  const changed = src.replaceAll('(ctx.named && ctx.named())', 'false').replaceAll('(ctx.rewritten && ctx.rewritten())', 'false');
  assert.ok(!changed.includes('ctx.named()') && !changed.includes('ctx.rewritten()'), 'mutation anchor not found');
  const Module = require('module');
  const m = new Module(RULES_FILE, module);
  m.filename = RULES_FILE;
  m.paths = module.paths;
  m._compile(changed, RULES_FILE);
  assert.strictEqual(secretHit(m.exports, namedElsewhere[0]), false);
  // Only this check, not the copy check, catches a copy into a directory.
  const onlyNamed = new Module(RULES_FILE, module);
  onlyNamed.filename = RULES_FILE;
  onlyNamed.paths = module.paths;
  onlyNamed._compile(src.replaceAll('(ctx.named && ctx.named())', 'false'), RULES_FILE);
  assert.strictEqual(secretHit(onlyNamed.exports, namedElsewhere[1]), false);
});
test('secret-print: source searches pass, credential files and unknown input stay denied', () => {
  const rules = require(RULES_FILE);
  for (const cmd of [...searchAllowed, ...namedAllowed]) assert.strictEqual(secretHit(rules, cmd), false, cmd);
  for (const cmd of [...searchDenied, ...credentialDenied]) assert.strictEqual(secretHit(rules, cmd), true, cmd);
  // the same verdicts through the real hook
  assert.strictEqual(run('ls briefs | grep -iE "secret|redact"').deny, false);
  assert.strictEqual(run('grep -n TOKEN a.js app.yaml').reason, secretDenialBlocked);
});
// Negative control: drop the new allow path and every search sample goes red; drop the deny default (what the rule cannot
// read passes) and every search-denied sample goes red.
test('secret-print negative control: without the allow path, and without the deny default, the samples go red', () => {
  const src = fs.readFileSync(RULES_FILE, 'utf8');
  const load = (body) => {
    const from = 'function searchIsSafe(name, args, ctx) {\n';
    const changed = src.replace(from, `${from}  ${body}\n`);
    assert.notStrictEqual(changed, src, 'mutation anchor not found');
    const Module = require('module');
    const m = new Module(RULES_FILE, module);
    m.filename = RULES_FILE;
    m.paths = module.paths;
    m._compile(changed, RULES_FILE);
    return m.exports;
  };
  const noAllow = load('return false;');
  for (const cmd of searchAllowed) assert.strictEqual(secretHit(noAllow, cmd), true, cmd);
  const noDefault = load('return true;');
  for (const cmd of searchDenied) assert.strictEqual(secretHit(noDefault, cmd), false, cmd);
});

// Fleet-Task 01MAHN0K14S49S765F8TDK8YC8: a literal-remote `git ls-remote` prints <sha>\t<refname>
// lines — names, not values — so a grep/cut/head/tail/sort/wc filter chain over it is a name search.
// (`--heads origin 2>&1 | grep -c` was already allowed on the base: -c counts, it never needed the feed.)
const lsRemoteAllowed = [
  'git ls-remote origin | grep exam-token',
  'git ls-remote --heads origin | grep exam-token',
  'git ls-remote --heads origin 2>&1 | grep -c token',
  "git -C /tmp/x ls-remote origin 'refs/heads/*' | grep exam-token | cut -f2 | sort | head -5",
  // the filter stages on the other side of the grep
  'git ls-remote origin | cut -f2 | grep exam-token', 'git ls-remote origin | sort | grep exam-token',
  'git ls-remote origin | tail | grep exam-token', 'git ls-remote origin | grep exam-token | head -5', 'git ls-remote origin | wc -l',
  // the listed option forms of the cut/sort/wc filter stages
  'git ls-remote origin | cut -c1-40 | grep exam-token', 'git ls-remote origin | cut -d / -f3 | grep exam-token',
  'git ls-remote origin | sort -k2 | grep exam-token', 'git ls-remote origin | sort -u -t / -k3 | grep exam-token',
  // stderr sinks after the cut/sort/wc stage: 2>&1 and 2>/dev/null still pass
  'git ls-remote origin | cut -f2 2>&1 | grep exam-token', 'git ls-remote origin | cut -f2 2>/dev/null | grep exam-token',
  'git ls-remote origin | sort 2>&1 | grep exam-token', 'git ls-remote origin | sort 2>/dev/null | grep exam-token',
  'git ls-remote origin | wc -l 2>&1', 'git ls-remote origin | wc -l 2>/dev/null',
];
const lsRemoteDenied = [
  'git remote -v | grep token',
  'git config --list | grep token',
  'git ls-remote 2>&1 | grep token',
  'git ls-remote --get-url origin | grep token',
  'git ls-remote "$URL" | grep token',
  'git ls-remote https://h/x.git 2>&1 | grep token',
  'git ls-remote origin | grep token .env',
  'git ls-remote origin | grep x; cat .env | grep token',
  'git ls-remote origin | grep x && env | grep token',
  // a cut/sort/wc stage that names another file or an unlisted option is not a filter: the feed is judged dirty
  'git ls-remote origin | sort --files0-from=list | grep token', 'git ls-remote origin | sort --files0=list | grep token',
  'git ls-remote origin | sort -oout | grep token', 'git ls-remote origin | sort --out=out | grep token',
  'git ls-remote origin | wc --files0-from=list | grep token', 'git ls-remote origin | cut -f1 list | grep token',
  'git ls-remote origin | sort -- list | grep token', 'git ls-remote origin | sort < list | grep token',
  // one unlisted option per tool that the old deny-list judge let through (red before the allow list)
  'git ls-remote origin | cut -n | grep token', 'git ls-remote origin | wc --total-lines | grep token',
  // uniq was never a recognized filter stage: no new exception
  'git ls-remote origin | sort | uniq | grep token',
  // an option value (glued or separated) or a redirection target that expands at run time: $ or a backtick
  // (single-quoted so it evades the top-level $( / backtick check; the per-word check is what must catch it)
  'git ls-remote origin | cut --output-delimiter=$X | grep token', 'git ls-remote origin | cut -f $X 2>&1 | grep token',
  'git ls-remote origin | sort -k $X 2>&1 | grep token', 'git ls-remote origin | sort -S $X 2>&1 | grep token',
  'git ls-remote origin | sort -t $X 2>&1 | grep token',
  "git ls-remote origin | cut -d '`cmd`' | grep token", "git ls-remote origin | cut -d '$(cmd)' | grep token",
  // only 2>&1 and 2>/dev/null are allowed: any other redirection (output, append, 2>, input) is not a filter
  'git ls-remote origin | sort >out | grep token', 'git ls-remote origin | cut -f2 >>out | grep token',
  'git ls-remote origin | sort 2>err | grep token',
  // closed form: an option value that the shell expands into several words (brace / glob) no longer matches
  'git ls-remote origin | sort -k {1,list} | grep token', 'git ls-remote origin | cut -f {1,list} | grep token',
  'git ls-remote origin | cut -f [1l]* | grep token', 'git ls-remote origin | sort -k{1,list} | grep token',
  // closed form: a redirection or process substitution glued onto an option no longer matches
  'git ls-remote origin | cut -f1<list | grep token', 'git ls-remote origin | sort -k1>out | grep token',
  'git ls-remote origin | sort -t :<list | grep token', 'git ls-remote origin | cut --output-delimiter=>(export) -f1 | grep token',
  // closed form: a delimiter / separator outside the one-character set, and a value that is a file operand
  "git ls-remote origin | cut -d'{' | grep token", "git ls-remote origin | sort -t '*' | grep token",
  'git ls-remote origin | sort -k 1 list | grep token', 'git ls-remote origin | cut -f 1 list | grep token',
];
test('secret-print: a literal-remote ls-remote is a name list; the rest of the line is judged as before', () => {
  const rules = require(RULES_FILE);
  for (const cmd of lsRemoteAllowed) assert.strictEqual(secretHit(rules, cmd), false, cmd);
  for (const cmd of lsRemoteDenied) assert.strictEqual(secretHit(rules, cmd), true, cmd);
  // the same verdicts through the real hook
  assert.strictEqual(run('git ls-remote origin | grep exam-token').deny, false);
  assert.strictEqual(run("git -C /tmp/x ls-remote origin 'refs/heads/*' | grep exam-token | cut -f2 | sort | head -5").deny, false);
  assert.strictEqual(run('git ls-remote origin | sort -u -t / -k3 | grep exam-token').deny, false);
  for (const cmd of lsRemoteDenied) {
    const r = run(cmd);
    assert.strictEqual(r.status, 0, cmd);
    assert.strictEqual(r.deny, true, cmd);
    assert.match(r.reason, /（觸發段：第 \d+ 段） \(secret-print\)/, cmd);
  }
});
test('secret-print negative control: the ls-remote exception taken out turns the allow samples red', () => {
  const src = fs.readFileSync(RULES_FILE, 'utf8');
  for (const [name, anchor, without, cmd] of [
    ['lsremote', "if (args[i] === 'ls-remote') return lsRemoteStage(args);", 'if (false) return lsRemoteStage(args);', 'git ls-remote origin | grep exam-token'],
    ['lsremote-flags', '--heads|-h|--tags|-t|--refs|-q|--quiet|--exit-code|--symref|--sort=', 'never-matches-flags', 'git ls-remote --heads origin | grep exam-token'],
    ['stdin-tools', "if (['cut', 'sort', 'wc'].includes(name)) {", 'if (false) {', 'git ls-remote origin | cut -f2 | grep exam-token'],
  ]) {
    assert.strictEqual(src.split(anchor).length, 2, `${name}: mutation anchor not found once`);
    const lib = path.join(__dirname, '..', 'scripts', 'lib');
    const copy = path.join(lib, `bash-launch-rules.${name}-negcopy.js`);
    fs.writeFileSync(copy, src.replace(anchor, () => without));
    try {
      const { detectSecretPrint } = require(copy);
      assert.strictEqual(!!detectSecretPrint(cmd, { cwd: '/nonexistent/work', strict: true }), true, `${name}: ${cmd}`);
    } finally { fs.rmSync(copy, { force: true }); }
  }
});

test('secret-print mode config, env precedence, defaults and every-depth enforcement', () => {
  for (const mode of ['block', 'garbage']) {
    assert.strictEqual(run('printenv NAME', { env: { AUTOPILOT_BASH_GUARD_SECRET_MODE: mode } }).deny, true);
  }
  const warning = run('cat .env', { env: { AUTOPILOT_BASH_GUARD_SECRET_MODE: 'warn' } });
  assert.strictEqual(warning.deny, false);
  assert.match(warning.ctx, /secret-print/);
  assert.strictEqual(run('cat .env', { env: { AUTOPILOT_BASH_GUARD_SECRET_MODE: 'off' } }).ctx, '');
  assert.strictEqual(run('cat .env', { extra: { agent_id: 'child' } }).deny, true);
  const cfgFile = path.join(mk('blg-secret-config-'), 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ depth0_delegate_gate: { secret_print: 'off' } }));
  assert.strictEqual(run('cat .env', { env: { AUTOPILOT_CONFIG_FILE: cfgFile } }).deny, false);
  assert.strictEqual(run('cat .env', { env: {
    AUTOPILOT_CONFIG_FILE: cfgFile, AUTOPILOT_BASH_GUARD_SECRET_MODE: 'block',
  } }).deny, true);
  fs.writeFileSync(cfgFile, JSON.stringify({ depth0_delegate_gate: { secret_print: 'warn' } }));
  assert.match(run('cat .env', { env: { AUTOPILOT_CONFIG_FILE: cfgFile } }).ctx, /secret-print/);
});

for (const cmd of [
  'env FOO=1 sudo -u nobody cat .env', 'docker exec web timeout 5 env',
  'kubectl get -n prod secrets -o yaml', 'kubectl get --namespace=prod secret db -o json',
  "grep -e '-q' .env", "rg -e '-c' .env", "grep -- '-q' .env",
]) {
  test(`secret-print prefix/option regression: ${cmd}`, () => assert.strictEqual(run(cmd).deny, true));
}

for (const cmd of ['cat <.env', 'kubectl get -o yaml secret db']) {
  test(`secret-print redirection/output placement: ${cmd}`, () => assert.strictEqual(run(cmd).deny, true));
}
for (const cmd of ['cat README.md > .env', 'kubectl get secret json']) {
  test(`secret-print output path/name allowed: ${cmd}`, () => assert.strictEqual(run(cmd).deny, false));
}

for (const cmd of ['env -- FOO=1', 'env FOO=1 > /tmp/output', 'env -S FOO=1']) {
  test(`secret-print env without command: ${cmd}`, () => assert.strictEqual(run(cmd).deny, true));
}
for (const cmd of ["docker inspect -f '{{.Config.Image}}' web", "docker inspect -f '{{.Config.WorkingDir}}' web"]) {
  test(`secret-print safe Config scalar: ${cmd}`, () => assert.strictEqual(run(cmd).deny, false));
}

// Systemd fixtures are command text only: never invoke systemctl or open a unit/drop-in.
for (const cmd of [
  'systemctl cat x', 'systemctl cat x y', 'systemctl --user cat x',
  'systemctl cat --user x', 'systemctl --no-pager cat --user x',
  'sudo systemctl cat x', 'SYSTEMD_PAGER= systemctl --user cat x',
  "bash -c 'systemctl --user cat x'", 'true; systemctl cat x',
  'true && systemctl cat x', 'systemctl cat x | cat',
  'true | systemctl --user cat x', 'systemctl --host fake-host cat x',
]) {
  test(`secret-print systemd cat denies: ${cmd}`, () => {
    const r = run(cmd);
    assert.strictEqual(r.status, 0);
    assert.strictEqual(r.deny, true);
    assert.strictEqual(r.reason, cmd.startsWith('true') ? secretDenialSeg(2) : secretDenialBlocked);
  });
}
for (const cmd of [
  'systemctl --user status x', 'systemctl is-active x',
  'systemctl --user restart x', 'systemctl --user daemon-reload',
  'systemctl list-units', 'systemctl --user edit x',
  'systemctl --host cat status x', 'echo "systemctl cat x"',
  "cat <<'EOF'\nsystemctl cat x\nEOF",
]) {
  test(`secret-print systemd cat allows: ${cmd}`, () => assert.strictEqual(run(cmd).deny, false));
}

for (const cmd of [
  'systemctl show -p Environment x', 'systemctl show -pEnvironment x',
  'systemctl show --property=Environment x', 'systemctl show --property Environment x',
  'systemctl show -p Environment,ActiveState x',
  'systemctl show -p ActiveState,EnvironmentFiles x',
  'systemctl --user show x --property=EnvironmentFiles',
  'systemctl --property Environment show x', 'systemctl show x',
  'systemctl --user show x', 'systemctl show -p ActiveState -p Environment x',
  'systemctl show -P Environment x', 'systemctl show -PEnvironmentFiles x',
  'systemctl show --property= x',
  "sudo bash -c 'systemctl --user show x --property Environment'",
]) {
  test(`secret-print systemd show denies: ${cmd}`, () => {
    const r = run(cmd);
    assert.strictEqual(r.status, 0);
    assert.strictEqual(r.deny, true);
    assert.strictEqual(r.reason, secretDenialBlocked);
  });
}
for (const cmd of [
  'systemctl show -p ActiveState x', 'systemctl show -p MainPID,SubState x',
  'systemctl --user show x --property=ActiveState',
  'systemctl --property ActiveState --user show x',
  'systemctl show -pActiveState x', 'systemctl show x -p MainPID -p SubState',
  'systemctl --user show x --property ActiveState',
  'systemctl show --property=MainPID,SubState x',
]) {
  test(`secret-print systemd show allows: ${cmd}`, () => assert.strictEqual(run(cmd).deny, false));
}

for (const cmd of [
  'cat x.service.d/a.conf', 'cat x.service.d/override',
  'cat ~/.config/systemd/user/*.conf', 'cat /etc/systemd/system/*.conf',
  'cat *.service.d/*', 'cat */systemd/*/*.conf',
  'less x.service.d/a.conf', 'more x.service.d/a.conf',
  'head x.service.d/a.conf', 'tail x.service.d/a.conf', 'bat x.service.d/a.conf',
  'xargs cat x.service.d/a.conf', 'grep Environment x.service.d/a.conf',
  'grep -n TOKEN ~/.config/systemd/user/x.conf',
  "sed -n '1,8p' x.service.d/a.conf", "awk '{print}' x.service.d/a.conf",
  'rg TOKEN x.service.d/a.conf', 'ugrep TOKEN x.service.d/a.conf',
  'cat < x.service.d/a.conf', "cat 'fake path/x.service.d/a.conf'",
]) {
  test(`secret-print systemd files denies: ${cmd}`, () => {
    const r = run(cmd);
    assert.strictEqual(r.status, 0);
    assert.strictEqual(r.deny, true);
    assert.strictEqual(r.reason, secretDenialBlocked);
  });
}
for (const cmd of [
  'cat x.service', 'grep -c Environment x.service.d/a.conf',
  'grep -l TOKEN -r ~/.config/systemd', 'grep -q Environment x.service.d/a.conf',
  'ls x.service.d/', 'cat x.service.docs/a.conf', 'cat docs/a.conf',
  'cat README.md > x.service.d/a.conf', 'grep --count TOKEN x.service.d/a.conf',
]) {
  test(`secret-print systemd files allows: ${cmd}`, () => assert.strictEqual(run(cmd).deny, false));
}

for (const cmd of ['systemctl --user cat x', 'systemctl show -p Environment x', 'cat x.service.d/a.conf']) {
  test(`secret-print systemd modes and depths: ${cmd}`, () => {
    const warning = run(cmd, { env: { AUTOPILOT_BASH_GUARD_SECRET_MODE: 'warn' } });
    assert.strictEqual(warning.deny, false);
    assert.strictEqual(warning.ctx, secretDenialWarn);
    const off = run(cmd, { env: { AUTOPILOT_BASH_GUARD_SECRET_MODE: 'off' } });
    assert.strictEqual(off.deny, false);
    assert.strictEqual(off.ctx, '');
    assert.strictEqual(run(cmd, { env: { AUTOPILOT_BASH_GUARD_SECRET_MODE: 'invalid' } }).deny, true);
    assert.strictEqual(run(cmd, { extra: { agent_id: 'fake-child' } }).deny, true);
    const cfgFile = path.join(mk('blg-systemd-config-'), 'config.json');
    fs.writeFileSync(cfgFile, JSON.stringify({ depth0_delegate_gate: { secret_print: 'off' } }));
    assert.strictEqual(run(cmd, { env: { AUTOPILOT_CONFIG_FILE: cfgFile } }).deny, false);
    assert.strictEqual(run(cmd, { env: {
      AUTOPILOT_CONFIG_FILE: cfgFile, AUTOPILOT_BASH_GUARD_SECRET_MODE: 'block',
    } }).deny, true);
    fs.writeFileSync(cfgFile, JSON.stringify({ depth0_delegate_gate: { secret_print: 'warn' } }));
    assert.strictEqual(run(cmd, { env: { AUTOPILOT_CONFIG_FILE: cfgFile } }).ctx, secretDenialWarn);
  });
}

// ---- Recursive rm: only a possibly empty path, and the home or root directory (operator ruling 2026-12-25) ----
const RULE = { empty: /\(rm-var-target\)/, home: /\(rm-home-root\)/, wrapped: /\(rm-wrapped\)/ };
const RM_DENY = {
  empty: [
    // options that cannot be read
    `rm "$FLAGS" "$X"`,
    `rm "$FLAGS" "$X/sub"`,
    `rm $FLAGS "$X/sub"`,
    `rm -f $FLAGS "$X/sub"`,
    `rm "$X/sub" $OPTS`,
    `rm -$F "$X/sub"`,
    `rm -f"$F" "$X/sub"`,
    `rm --$F "$X/sub"`,
    `rm $(cat flags) "$X/sub"`,
    `rm -f \${R:+-r} "$X/sub"`,
    `rm "\${FLAGS:?}" "$X/sub"`,
    `FLAGS=-rf; rm "$FLAGS" "$X/sub"`,
    `f() { rm "$@"; }; f "$FLAGS" "$X/sub"`,
    // a glob directly in root or home
    `cd "$X"; rm -rf {a..z}*`,
    // a failed mktemp, with more path after the variable
    `T=$(mktemp -d); trap 'rm -rf "$T"/build' EXIT`,
    `T=$(mktemp -d); trap 'rm -rf "$T"/*' EXIT`,
    `T=$(mktemp -d); trap 'rm -rf $T/x' EXIT`,
    `T=$(mktemp -d); trap 'rm -rf "$T/"' EXIT`,
    `T=$(mktemp -d); trap 'cd "$T"; rm -rf ./*' EXIT`,
    `T=$(mktemp -d); trap "rm -rf $T/x" EXIT`,
    `T=$(mktemp -d); c() { rm -rf "$T"/build; }; trap c EXIT`,
    `T=$(mktemp -d); rm -rf "$T"/build`,
    `T=$(mktemp -d); rm -rf "$T"/*`,
    `T=$(mktemp -d); rm -rf $T/x`,
    // find output, -execdir, functions judged at the call
    'f() { rm -rf "$1"; }; f',
    'f() { rm -rf "$1"; }; f ""',
    'f() { rm -rf "$1"/*; }; f ""',
    'f() { rm -rf "$1"; }; f "$X"',
    'f() { rm -rf "$1"; }; f /tmp/a; f',
    'f() { rm -rf "$2"; }; f /tmp/a',
    'f() { rm -rf "$1"; }; "$C" /tmp/a',
    'f() { rm -rf "$1"; }; eval "$C"',
    'f() { rm -rf "$1"; }; . ./lib.sh',
    'f() { rm -rf "$1"; }; export -f f; ./run.sh',
    'f() { rm -rf "$1"; }; trap f EXIT',
    'X=/tmp/a; f() { rm -rf "$X"/*; }; X= f',
    `f() { trap 'rm -rf "$D"/*' EXIT; }; D=/tmp/a; f; D=`,
    'g() { printf -v "$1" %s ""; }; D=/tmp/a; g D; rm -rf "$D"/*',
    'rm -rf $X/*',
    'rm -rf "${X?}"',
    'rm -rf "${X:-/tmp/a}"',
    'rm -rf /tmp/a "$X"',
    'X= ; rm -rf "$X"/sub',
    'unset HOME; rm -rf "$HOME/x"',
    'read -r HOME < f; rm -rf "$HOME/x"',
    'env HOME=/tmp/h make; rm -rf "$HOME/x"',
    'eval "unset HOME"; rm -rf "$HOME/x"',
    'X=/tmp/a; (( X=0 )); rm -rf "$X"', 'X=/tmp/a; let X=0; rm -rf "$X"', 'X=/tmp/a; let "X += 1"; rm -rf "$X"', 'X=/tmp/a; echo $((X=0)); rm -rf "$X"', 'X=/tmp/a; ((X++)); rm -rf "$X"', 'X=/tmp/a; for ((X=0;X<2;X++)); do :; done; rm -rf "$X"',
    'rm -rf "$HOME/x"; export HOME=/tmp/h; rm -rf "$HOME/y"', 'f() { rm -rf "$HOME/x"; export HOME=/tmp/h; }; f', "trap 'rm -rf \"$HOME/x\"' EXIT; export HOME=/tmp/h", '((HOME=0)); rm -rf "$HOME/x"',
    'n=HOME; eval "export $n=/tmp"; rm -rf "$HOME/x"',
    '$(echo rm) -r -f "$X"',
    'do_rm() { command rm "$@"; }; do_rm -rf "$X"',
    'cd "$X"; rm -rf /proc/self/cwd/*',
    // too many names, or an end that is not known
    'rm -rf /tmp/a{1..999}',
    'rm -rf /tmp/{1..$N}',
    // a trap: unset, set later, changed later, or more path after a value that may be empty
    "trap 'rm -rf \"$X\"' EXIT",
    "trap 'rm -rf \"$X\"' EXIT; X=$(mktemp -d)",
    "X=/tmp/a; trap 'rm -rf \"$X\"' EXIT; X=$(foo)",
    "X=$(mktemp -d); trap 'rm -rf \"$X\"' EXIT; . ./env.sh",
    "X=$(mktemp -d); trap 'rm -rf \"$X\"/*' EXIT",
    "if [ -d a ]; then X=/tmp/a; fi; trap 'rm -rf \"$X\"' EXIT",
    'trap "rm -rf $X" EXIT',
    "f() { X=; }; X=/tmp/a; trap 'rm -rf \"$X\"/*' EXIT; f",
    'rm -f "$X"/*',
    'X=$(mktemp -d); rm -f "$X"/*',
    'cd "$X"; rm -f *',
    'HOME=/tmp/h cmd && rm -rf "$HOME/x"',
    'export HOME=/tmp/h; rm -rf "${HOME:?}/x"',
    'export HOME=/tmp/h; rm -rf ~/x',
    'cd "$X" && rm -rf *',
    // set, but not certainly, or changed afterwards
    'X=$(mktemp -d); rm -rf "$X"/a',
    'X=$(mktemp -d) && echo ok; rm -rf "$X"/a',
    'export X=$(mktemp -d) && rm -rf "$X"/a',
    'X=$(mktemp -d | head -1) && rm -rf "$X"',
    'X=$(mktemp -d)/s; rm -rf "$X"',
    'X=$(mktemp -d) || true; rm -rf "$X"/a',
    'X=$(mktemp -d); set -e; rm -rf "$X"/a',
    'set -e; X=$(mktemp -d) && true; rm -rf "$X"/a',
    'if [ -d a ]; then X=/tmp/a; fi; rm -rf "$X"',
    '( X=/tmp/a ); rm -rf "$X"',
    'true || X=/tmp/a; rm -rf "$X"',
    'f() { X=/tmp/a; }; f; rm -rf "$X"',
    'cd /tmp && X=/tmp/a; rm -rf "$X"',
    'X=/tmp/a & rm -rf "$X"',
    'X=/tmp/a rm -rf "$X"',
    'X=/tmp/a; X=$(foo); rm -rf "$X"',
    'X=/tmp/a; read X; rm -rf "$X"',
    'X=/tmp/a; unset X; rm -rf "$X"',
    'X=/tmp/a; . ./env.sh; rm -rf "$X"',
    // unreadable syntax
    'rm -rf /tmp/a(',
    'rm -rf *(/)',
  ],
  home: [
    // options that cannot be read
    `rm "$FLAGS" /a*`,
    `rm -$F ~/a*`,
    // a glob directly in root or home
    `rm -rf /{a..z}*`,
    `rm -rf /a*`,
    `rm -rf /[a-z]*`,
    `rm -rf /?in`,
    `rm -rf /{bin,etc}*`,
    `rm -rf /tmp*`,
    `rm -rf /b*/`,
    `rm -rf /b*/*`,
    `cd / && rm -rf a*`,
    `cd /; rm -rf ./[a-z]*`,
    `sh -c 'rm -rf /a*'`,
    `for d in /a*; do rm -rf "$d"; done`,
    `rm -rf /"\${X:?}"*`,
    `find /a* -delete`,
    `echo /a* | xargs rm -rf`,
    `echo /* | xargs rm -rf`,
    `printf "%s\\n" ~/* | xargs rm -rf`,
    `rm -rf ~/a*`,
    `rm -rf ~/.*`,
    `rm -rf ~/{a..z}*`,
    `rm -rf ~/??*`,
    `rm -rf ~/[]a-z]*`,
    `rm -rf ~/[[:alpha:]]*`,
    `rm -rf ~/*a`,
    `rm -rf ~/a*/*`,
    `rm -rf "$HOME"/a*`,
    `rm -rf $HOME/.*`,
    `rm -rf "$HOME"/{a..z}*`,
    `rm -rf $HOME/??*`,
    `rm -rf <HOME>/a*`,
    `rm -rf <HOME>/.*`,
    `rm -rf <HOME>/{a..z}*`,
    `rm -rf <HOME>/??*`,
    `cd ~ && rm -rf a*`,
    `cd; rm -rf .*`,
    `cd "$HOME" && rm -rf {a..z}*`,
    `cd <HOME>; rm -rf ??*`,
    'rm -rf ""', "rm -rf ''", 'rm -rf /tmp/a ""',
    // find output, -execdir, functions judged at the call
    'a() { rm "$@"; }; b() { a -r "$1"; }; b /',
    `find /tmp/a -maxdepth 0 -printf '<HOME>\\0' | xargs -0 rm -rf`,
    `find /tmp/a -printf '%p\\n<HOME>\\n' | xargs rm -rf`,
    `find /tmp/a -maxdepth 0 -printf '\\057\\n' | xargs rm -rf`,
    `find <HOME>/x -maxdepth 0 -printf '%h\\n' | xargs rm -rf`,
    `find /tmp/a -printf '<HOME>/%P\\n' | xargs rm -rf`,
    `find /tmp/a -fprintf /dev/stdout '<HOME>\\n' | xargs rm -rf`,
    'find /tmp/a -exec echo <HOME> \\; | xargs rm -rf',
    `find /tmp/a -printf 'rm -rf <HOME>\\n' | sh`,
    `echo "'<HOME>'" | xargs rm -rf`,
    'echo ~ | xargs rm -rf',
    `printf '%s' "$HOME" | xargs rm -rf`,
    'printf / | xargs rm -rf',
    `find /tmp/a -maxdepth 0 -execdir sh -c 'rm -rf ../*' \\;`,
    `find <HOME>/x -execdir sh -c 'rm -rf ./*' \\;`,
    `find <HOME> -name x -execdir sh -c 'rm -rf *' \\;`,
    'find <HOME>/x -maxdepth 0 -okdir rm -rf . \\;',
    'f() { rm -rf "$1"; }; f <HOME>',
    'f() { rm -rf "$1"; }; C=f; $C /',
    'f() { rm -rf ~; }',
    'f() { for d; do rm -rf "$d"; done; }; f /tmp/a /',
    'rm -rf ~bob',
    'rm -rf ~bob/',
    `sh -c 'rm -rf ~bob/'`,
    'echo ~bob | xargs rm -rf',
    'rm -rf ~root', 'rm -rf "$HOME"/', 'rm -rf $HOME/.', 'rm -rf $HOME/*', 'rm -rf $HOME/..', 'rm -rf $HOME/x/..', 'rm -f $HOME/*', 'rm -f /*', 'rm -f ~/*',
    'rm -rf ~', 'rm -rf ~/', 'rm -rf ~/*', 'rm -rf $HOME', 'rm -rf "${HOME}"', 'rm -rf "${HOME:?}"',
    'rm -rf /', 'rm -rf /*', 'rm -rf //', 'rm -rf /.', 'rm -rf /tmp/..', 'rm -r -f -- /', 'sudo rm -rf /', '\\rm -rf /',
    'rm -rf <HOME>', 'rm -rf <HOME>/x/..', 'rm -rf <HOME>/../<HOMEBASE>', 'rm -rf ~/x/..',
    'rm -rf /home', 'rm -rf /{home,tmp}', 'rm -rf /proc/self/root/',
    'cd ~ && rm -rf *', 'cd / && rm -rf ./*', 'cd ~/x && rm -rf ..',
    'X=~; rm -rf "$X"', 'X=/; rm -rf "${X:?}"', 'X="/tmp/a /"; rm -rf $X',
    "sh -c 'rm -rf ~'", "bash -c \"sh -c 'rm -rf /'\"", "env -S 'rm -rf /'", "printf '%s\\n' / | xargs rm -rf",
    'echo a | xargs -I{} rm -rf /{}/..', 'for d in /tmp/a /; do rm -rf "$d"; done', "cat <<'EOF' | sh\nrm -rf ~/\nEOF",
    "cat > c.sh <<'EOF'\nrm -rf /\nEOF\nbash c.sh", 'sh <<< "rm -rf /"', 'find ~ -delete', 'find / -name x -exec rm -rf {} +',
    // from the codeforge corpus: ~ first, only slashes, home written out, `..` that ends at root or home
    'rm -rf ~//', 'rm -rf ~/.', 'rm -rf ~/..', 'rm -rf ~/x/../.', 'rm -rf ///', 'rm -rf /./', 'rm -rf /../../..',
    'rm -rf <HOME>//', 'rm -rf <HOME>/.', 'rm -rf /.<HOME>', 'rm -rf <HOME>/x/y/../..',
    'rm -rf /x/..', 'rm -rf /x/../..', 'rm -rf /x/y/../../', 'rm -rf ..', 'rm -rf ../..', 'rm -rf x/../../..', 'rm -rf ..<HOME>',
    '$(echo rm) -r -f /', '$(echo rm) --recursive ~', '$(echo rm) -R -- /', '$(echo find) / -delete', 'rm -f a; "${RM:?}" -r /',
    'do_rm() { command rm "$@"; }; do_rm -rf /', 'run() { "$@"; }; run rm -rf ~', 'run() { eval "$*"; }; run rm -rf /', 'f() { shift; rm "$@"; }; f x -rf /',
    "f() { rm \"$@\"; }; trap 'f -rf ~' EXIT",
    'cd ~ && rm -rf /proc/self/cwd/*', 'cd / && rm -rf /proc/$$/cwd/*', 'cd ~/x && rm -rf /proc/self/cwd/..', 'cd ~ && cd /proc/self/cwd && rm -rf ./*', 'rm -rf /proc/$$/root/*',
    "trap 'rm -rf ~' EXIT", 'rm -rf /{a..z}*', 'rm -rf /tmp/{1..3}/../..',
  ],
  wrapped: [
    // options that cannot be read
    `sh -c 'rm $FLAGS "$X/sub"'`,
    // find output, -execdir, functions judged at the call
    `find /tmp/a -printf '%s\\n' | xargs rm -rf`,
    `find /tmp/a -printf '%p' | xargs rm -rf`,
    'find /tmp/a -exec ./list.sh {} \\; | xargs rm -rf',
    'find /tmp/a -ls | xargs rm -rf',
    'echo <HOME> > l; find /tmp/a | cat - l | xargs rm -rf',
    `echo -e '/tmp/a\\n/' | xargs rm -rf`,
    'echo <HOME>,/tmp/a | xargs -d, rm -rf',
    'find "$X" -name y -execdir rm -rf ./build \\;',
    '$(echo find) "$X" -delete', 'f() { rm "$@"; f "$@"; }; f -r /tmp/a',
    "env -i sh -c 'rm -rf \"$HOME/x\"'", "env -u HOME sh -c 'rm -rf \"$HOME/x\"'", 'for HOME in /tmp/h; do rm -rf "$HOME/x"; done', 'for i in a b; do rm -rf "$HOME/x"; export HOME=/tmp/h; done', 'export HOME=/tmp/h; sh -c \'rm -rf "$HOME/x"\'', "bash -c 'trap \"rm -rf \\$X\" EXIT'",
    "bash -c 'rm -rf \"$X\"'", 'bash -c "rm -rf $X/sub"', "X=/tmp/a; bash -c 'rm -rf \"$X\"'",
    'cat list | xargs rm -rf', 'cat list | xargs rm -f', 'cat list | xargs sh -c \'rm -f "$@"\' _', 'for d in a b; do rm -f "$X"/*; done', 'for d in a b; do rm -rf "$X/$d"; done', 'while read -r d; do rm -rf "$d"; done < list',
    "bash <<'EOF'\nrm -rf \"$X\"\nEOF", 'bash <<EOF\nrm -rf $X/sub\nEOF',
    'find "$X" -exec rm -rf {} \\;', 'find "$X" -name y | xargs rm -rf', 'find "$X" -delete', "find /tmp/a -exec sh -c 'rm -rf \"$X\"' \\;",
  ],
};
const RM_ALLOW = [
  // unread words that are files, options with a known value, or written-out paths
  `rm $FILES`,
  `rm "$FILE"`,
  `rm -f "$LOCK" "$X/pid"`,
  `rm -f "$TMP/a" "$TMP/b"`,
  `rm "$TMP/a" "$TMP/b"`,
  `rm "$FLAGS" /tmp/a`,
  `rm -$F /tmp/a`,
  `FLAGS=-f; rm "$FLAGS" "$X/sub"`,
  `FLAGS=; rm $FLAGS "$X/sub"`,
  `FLAGS=-rf; rm $FLAGS /tmp/a`,
  `rm -- "$FLAGS" "$X/sub"`,
  `rm "$FLAGS" "\${X:?}/sub"`,
  // a glob with a fixed part, or not directly in root or home
  `rm -f ~/a*`,
  `rm -rf ~/build*`,
  `rm -rf ~/tmp-*`,
  `rm -rf "$HOME"/build*`,
  `rm -rf <HOME>/build*`,
  `cd ~ && rm -rf build*`,
  `cd "$HOME" && rm -rf tmp-*`,
  `rm -rf ~/ab*`,
  `rm -rf ~/proj/a*`,
  `rm -rf /tmp/a*`,
  `rm -rf /tmp/{a..c}*`,
  `cd /tmp && rm -rf a*`,
  `rm -rf ~/'a*'`,
  `rm -rf ./a*`,
  `echo /tmp/a* | xargs rm -rf`,
  // the mktemp variable is the whole target, or a failed mktemp cannot get there
  `T=$(mktemp -d); trap 'rm -rf "$T"' EXIT`,
  `set -e; T=$(mktemp -d); trap 'rm -rf "$T"/build' EXIT`,
  `T=$(mktemp -d) && trap 'rm -rf "$T"/build' EXIT`,
  `T=$(mktemp -d); trap 'rm -rf "\${T:?}"/build' EXIT`,
  `set -e; T=$(mktemp -d); rm -rf "$T"/build`,
  `T=$(mktemp -d) && rm -rf "$T"/build`,
  `T=$(mktemp -d); rm -rf "\${T:?}"/build`,
  'X=$(mktemp -d); rm -rf "$X"',
  'X=$(mktemp -d) && echo ok; rm -rf "$X"',
  'export X=$(mktemp -d) && rm -rf "$X"',
  'X=$(mktemp -d) || true; rm -rf "$X"',
  'X=$(mktemp -d); set -e; rm -rf "$X"',
  'set -e; X=$(mktemp -d) && true; rm -rf "$X"',
  // find output, -execdir, functions judged at the call
  `find /tmp/a -name x -printf '%p\\0' | xargs -0 rm -rf`,
  `find /tmp/a -name '*.o' -printf '%h\\n' | xargs rm -rf`,
  `find /tmp/a -maxdepth 0 -printf '/tmp/b' | xargs rm -rf`,
  `find /tmp/a -mindepth 1 -printf '/srv/x/%P\\n' | xargs rm -rf`,
  'find /tmp/a -type f -exec grep -q foo {} \\; -print | xargs rm -rf',
  'find . -name "*.js" -exec grep -l foo {} + | xargs rm -f',
  `echo '/tmp/a' | xargs -d '\\n' rm -rf`,
  'find . -name node_modules -execdir rm -rf {} \\;',
  'find /tmp/a -mindepth 1 -execdir rm -rf ./build \\;',
  `find /srv/x/y -maxdepth 0 -execdir sh -c 'rm -rf ./*.o' \\;`,
  'f() { rm -rf "$1"; }; f /tmp/a',
  'f() { rm -rf "$1"; }; f /tmp/a; f /tmp/b',
  'f() { rm -rf "$1"; }',
  'f() { local d="$1"; echo "$d"; rm -rf "$d/build"; }; f /tmp/a',
  'log() { echo "$1"; }; f() { log x; rm -rf "$1"; }; f /tmp/a',
  'f() { for d in "$@"; do rm -rf "$d"; done; }; f /tmp/a /tmp/b',
  'f() { for d; do rm -rf "$d"; done; }; f /tmp/a /tmp/b',
  'f() { rm -rf "$1"; }; D=/tmp/a; f "$D/x"; f "$D/y"',
  'f() { rm -rf "$1"; }; C=f; $C /tmp/a',
  'f() { rm -rf "$D"; }; D=/tmp/a; f',
  'f() { rm -rf "$1"; }; "$BIN/tool" x; f /tmp/a',
  'X=$(mktemp -d) && rm -rf "$X"', 'X=$(mktemp -d) && cd "$X" && make; rm -rf "${X:?}"', 'set -euo pipefail\nX=$(mktemp -d)\nrm -rf "$X"',
  'X="$(mktemp -d /tmp/a.XXXXXX)" && echo hi && rm -rf "$X"/sub', 'X=$(mktemp -d) && (rm -rf "$X")',
  'X=/tmp/a; rm -rf "$X"', 'X=/tmp/a && rm -rf "$X/sub"', 'export X=/tmp/a; rm -rf "$X"', 'X=~/p/build; rm -rf "$X"',
  'if [ -d a ]; then X=/tmp/a; rm -rf "$X"; fi',
  'rm -rf "${X:?}"', 'rm -rf "${X:?沒有設定}"', 'rm -rf ${X:?}/sub', 'rm -rf "${X:?}"/*', 'rm -rf "${HOME:?}/x"',
  'rm -rf "$HOME/x"', 'rm -rf $HOME/x/*', 'X="$HOME/x"; rm -rf "$X"', 'rm -f "$F"', 'rm -f "$X/a.txt"', 'rm -f /tmp/a/*', 'for f in a b; do rm -f "$f"; done',
  'echo HOME=x; rm -rf "$HOME/x"', 'git commit -m "unset HOME"; rm -rf "$HOME/x"', 'env -i sh -c true; rm -rf "$HOME/x"', 'env FOO=1 ssh -i k h; rm -rf "$HOME/x"', 'export HOME; rm -rf "$HOME/x"',
  'X=/tmp/a; i=0; (( i=1 )); rm -rf "$X"', 'X=/tmp/a; let i=0; rm -rf "$X"', 'X=/tmp/a; echo $((i=2)); rm -rf "$X"', 'X=/tmp/a; i=1; (( X == 1 || i <= 2 )); rm -rf "$X"',
  'rm -rf "$HOME/x"; export HOME=/tmp/h', 'rm -rf ~/x; unset HOME', 'rm -rf "$HOME/x" && HOME=/tmp/h make', '( export HOME=/tmp/h; make ); rm -rf "$HOME/x"',
  'echo "HOME=/tmp"; rm -rf "$HOME/x"', '# HOME=/tmp\nrm -rf "$HOME/x"', "cat > n.md <<'EOF'\nHOME=/tmp\nEOF\nrm -rf \"$HOME/x\"",
  '$(echo rm) -r -f /tmp/a', '$(echo rm) --recursive ./build', '$(echo find) /tmp/a -delete', 'rm -f a; "$LS" -l /', 'rm -f a; "$FIND" / -print',
  'do_rm() { command rm "$@"; }; do_rm -rf /tmp/a', 'run() { "$@"; }; run rm -rf /tmp/a', 'run() { "$@"; }; run rm -f "$F"', 'rm() { command rm -v "$@"; }; rm -rf /tmp/a',
  'cd /tmp/a && rm -rf /proc/self/cwd/*', 'cd ~ && rm -rf /proc/self/cwd/x', 'X=$(mktemp -d) && for d in a b; do rm -rf "$X/$d"; done',
  'rm -rf /tmp/a{1..3}', 'rm -rf /tmp/{a..e}/x', 'rm -rf /tmp/{01..10}',
  "T=$(mktemp -d); trap 'rm -rf \"$T\"' EXIT", "T=$(mktemp -d); trap 'rm -rf \"$T\"' EXIT; cd \"$T\"; make", "T=/tmp/a; trap 'rm -rf \"$T/x\"' EXIT INT; U=1", "T=$(mktemp -d) && trap 'rm -rf \"$T\"/*' EXIT",
  "f() { make; }; T=$(mktemp -d); trap 'rm -rf \"$T\"' EXIT; f", 'T=$(mktemp -d); trap "rm -rf \'$T\'" EXIT', "trap 'rm -rf \"${X:?}\"' EXIT",
  'rm -rf /tmp/a', 'rm -rf ~/x', 'rm -rf <HOME>/x/y', 'rm -rf /tmp/a/*', 'rm -rf /tmp/a/../b', 'rm -rf /tmp/{a,b}', 'rm -f ""',
  // `..` in a relative path is read from the call's directory (/usr here), not from an empty stack
  'rm -rf .', 'rm -rf x/..', 'rm -rf ../tmp/a', 'rm -rf ./x/../y', 'rm -rf ~/x/../y', 'rm -rf /x/~',
  'cd /tmp/a && rm -rf *', 'rm -rf /tmp/a.$$',
  "sh -c 'rm -rf /tmp/a'", "bash -c 'rm -rf \"${X:?}\"'", 'X=/tmp/a; bash -c "rm -rf $X"', "sh -c 'rm -rf \"$1\"' _ /tmp/a",
  "printf '%s\\n' /tmp/a /tmp/b | xargs rm -rf", 'echo a | xargs -I{} rm -rf /tmp/{}',
  'for d in a b; do rm -rf "$d"; done', 'for d in /tmp/a/*; do rm -rf "$d"; done',
  "bash <<'EOF'\nrm -rf /tmp/a\nEOF", "cat > c.sh <<'EOF'\nrm -rf /tmp/a\nEOF\nbash c.sh",
  'find /tmp/a -name x -delete', 'find /tmp/a -name x -exec rm -rf {} +', 'find /tmp/a -print0 | xargs -0 rm -rf',
  "find /tmp/a -exec sh -c 'rm -rf \"$1\"' _ {} \\;",
];
function rmRun(cmd, extra = {}, home = mk('blg-rmhome-')) { // <HOME> stands for the sandbox home of this run
  const text = cmd.replaceAll('<HOMEBASE>', path.basename(home)).replaceAll('<HOME>', home);
  return run(text, { extra: { cwd: '/usr', ...extra }, env: { HOME: home } });
}
for (const [kind, cmds] of Object.entries(RM_DENY)) {
  for (const cmd of cmds) {
    test(`recursive rm denies (${kind}): ${JSON.stringify(cmd)}`, () => {
      const r = rmRun(cmd);
      assert.strictEqual(r.deny, true, r.stderr);
      assert.match(r.reason, RULE[kind]);
      assert.match(r.reason, /刪除 .+：.+/s); // which target, and why
      assert.match(r.reason, /改寫後的指令（直接照抄）：\S/);
    });
  }
}
// The samples name paths in /tmp. A sandbox home made in /tmp would turn /tmp into a parent of home, so whether they pass
// would depend on TMPDIR: use a home elsewhere, as on a real host. It does not have to exist.
const HOME_ELSEWHERE = '/srv/fake-home';
for (const cmd of RM_ALLOW) {
  test(`recursive rm allows: ${JSON.stringify(cmd)}`, () => {
    for (const extra of [{}, { agent_id: 'sub-1' }]) { // a subagent is judged the same way
      const r = rmRun(cmd, extra, HOME_ELSEWHERE);
      assert.strictEqual(r.deny, false, r.reason);
      assert.strictEqual(r.ctx, '');
    }
  });
}

test('recursive rm: paths in /tmp pass unless home itself is in /tmp', () => {
  const { detectRecursiveRm } = require('../scripts/lib/recursive-rm-rules.js');
  const rules = (cmd, homedir) => detectRecursiveRm(cmd, { cwd: '/usr', homedir }).map((h) => h.rule);
  const glob = 'rm -rf /tmp/{a..c}*';
  const above = (from) => `find ${from} -name '*.o' -printf '%h\\n' | xargs rm -rf`;
  assert.deepStrictEqual(rules(glob, HOME_ELSEWHERE), []);
  assert.deepStrictEqual(rules(above('/tmp/a'), HOME_ELSEWHERE), []);
  assert.deepStrictEqual(rules(glob, '/tmp/blg-home'), ['rm-home-root']);
  assert.deepStrictEqual(rules(above('/tmp/a'), '/tmp/blg-home'), ['rm-home-root']);
  for (const from of ['~', '/', '"$X"']) assert.strictEqual(rules(above(from), HOME_ELSEWHERE).length, 1, from);
});

test('recursive rm negative control: with one check taken out, its sample is no longer caught', () => {
  const lib = path.join(__dirname, '..', 'scripts', 'lib');
  const source = fs.readFileSync(path.join(lib, 'recursive-rm-rules.js'), 'utf8');
  const load = (from, to) => {
    const dir = mk('blg-rmneg-');
    for (const f of ['bash-launch-rules.js', 'bash-wait-rules.js']) fs.copyFileSync(path.join(lib, f), path.join(dir, f));
    assert.strictEqual(source.split(from).length, 2, `anchor: ${from}`);
    fs.writeFileSync(path.join(dir, 'recursive-rm-rules.js'), source.replace(from, () => to));
    return require(path.join(dir, 'recursive-rm-rules.js')).detectRecursiveRm;
  };
  const { detectRecursiveRm } = require('../scripts/lib/recursive-rm-rules.js');
  const opts = { cwd: '/usr', homedir: '/srv/fake-home' };
  for (const [from, to, cmd] of [
    ['if (/[\\uE010\\uE014]/.test(value)) return', 'if (/[\\uE010\\uE014]/.test(value)) return null; if (false) return', 'rm -rf "$X"'],
    ['if (value.includes(M)) return', 'if (value.includes(M)) return null; if (false) return', 'X=$(mktemp -d); rm -rf "$X"/a'],
    ['else this.plain(targets, st, src);', '', 'rm -f "$X"/*'],
    ['if (bad(lex.comps)) return why;', 'return null;', 'rm -rf /'],
    ["if (strs.some((a) => /^-[dfiIrRv]*[rR]", "if (false && strs.some((a) => /^-[dfiIrRv]*[rR]", '$(echo rm) -r -f /'],
    ['if (strs.some((a) => /^-(?:delete|', 'if (false && strs.some((a) => /^-(?:delete|', '$(echo find) / -delete'],
    ['this.unordered(() => this.command(body, inner, stdin));', '', 'do_rm() { command rm "$@"; }; do_rm -rf /'],
    ["if (mayDelete(this.funcText)) this.hit('rm-wrapped', name", "if (false) this.hit('rm-wrapped', name", 'f() { rm "$@"; f "$@"; }; f -r /tmp/a'],
    ['const link = procLink(value);', 'const link = null;', 'cd ~ && rm -rf /proc/self/cwd/*'],
    ['const link = procLink(v);', 'const link = null;', 'cd ~ && cd /proc/self/cwd && rm -rf ./*'],
    ['if (acts.every((x) => x.print)) return', 'if (true) return', "find /tmp/a -maxdepth 0 -printf '/\\0' | xargs -0 rm -rf"],
    ['if (dir) { // runs in', 'if (false) { // runs in', "find /srv -maxdepth 0 -execdir sh -c 'rm -rf ./*' \\;"],
    ['if (this.blind.has(name) &&', 'if (false &&', 'f() { rm -rf "$1"; }; "$C" /tmp/a'],
    ["v === '' ? recursive && { home: true, why: '路徑是空的' }", "v === '' ? null", 'rm -rf ""'],
    ['if (!w.touched) break;', 'break;', 'for i in a b; do rm -rf "$HOME/x"; export HOME=/tmp/h; done'],
    ['return this.homeTouched || st.homeChanged;', 'return this.homeTouched;', 'export HOME=/tmp/h; rm -rf ~/x'],
    ['      st.set(m[1] || m[2], [U]);', '', 'X=/tmp/a; (( X=0 )); rm -rf "$X"'],
    ['st.homeGone = true;', '', "env -i sh -c 'rm -rf \"$HOME/x\"'"],
    ['const names = braceRange(run[1]);', "const names = ['x'];", 'rm -rf /{a..z}rv/fake-home'],
    ['if (hidden.size) {', 'if (false) {', 'rm "$FLAGS" "$X/sub"'],
    ['const wide = recursive && broad(comps);', 'const wide = null;', 'rm -rf /a*'],
    ['if (!names) return [U];', "if (!names) return ['/x'];", 'rm -rf /tmp/a{1..999}'],
    ['      this.atTrap(t);\n      st.traps', '      st.traps', "trap 'rm -rf \"$X\"' EXIT"],
    ['if (t.all || t.changed.size) this.atTrap(t);', ';', "X=/tmp/a; trap 'rm -rf \"$X\"' EXIT; X=$(foo)"],
    ['if (SHELLS.has(base)) return', 'if (SHELLS.has(base)) return null; if (false) return', "sh -c 'rm -rf /'"],
    ["if (base === 'xargs' || base === 'parallel') return", "if (base === 'xargs') return null; if (false) return", 'cat list | xargs rm -rf'],
    ["if (base === 'find') return", "if (base === 'find') return null; if (false) return", 'find / -delete'],
    ['this.list(c.body, run);', '', 'for d in /; do rm -rf "$d"; done'],
    ['if (looksRecursive(raw)) w.hits.push', 'if (false) w.hits.push', 'rm -rf /tmp/a('],
  ]) {
    assert.ok(detectRecursiveRm(cmd, opts).length > 0, cmd);
    assert.strictEqual(load(from, to)(cmd, opts).length, 0, `still caught without the check: ${cmd}`);
  }
});

test('recursive rm knobs: warn advises, off passes, garbage stays deny; home and root have no knob', () => {
  const wrapped = "bash -c 'rm -rf \"$X\"'";
  const mode = (cmd, value, name = 'RM_WRAPPED') => run(cmd, { env: { [`AUTOPILOT_BASH_GUARD_${name}_MODE`]: value } });
  assert.strictEqual(mode(wrapped, 'off').deny, false);
  assert.strictEqual(mode(wrapped, 'warn').deny, false);
  assert.match(mode(wrapped, 'warn').ctx, /rm-wrapped/);
  assert.strictEqual(mode(wrapped, 'bogus').deny, true);
  assert.strictEqual(mode(wrapped, 'off', 'RMVAR').deny, true);
  assert.strictEqual(mode('rm -rf /', 'off', 'RMVAR').deny, true);
  assert.strictEqual(mode("sh -c 'rm -rf /'", 'off').deny, true);
  const cfgFile = path.join(mk('blg-rm-cfg-'), 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ depth0_delegate_gate: { rm_wrapped: 'off', subagent_rm: 'deny', shared_rm: 'deny' } }));
  assert.strictEqual(run(wrapped, { env: { AUTOPILOT_CONFIG_FILE: cfgFile } }).deny, false);
  // The two removed keys left in a config file change nothing.
  assert.strictEqual(run('rm -rf /tmp/blg-a', { extra: { agent_id: 'sub-1' }, env: { AUTOPILOT_CONFIG_FILE: cfgFile } }).deny, false);
});

test('recursive rm: every suggested command runs as written, with nothing left to fill in', () => {
  const { detectRecursiveRm } = require('../scripts/lib/recursive-rm-rules.js');
  const opts = { cwd: '/usr', homedir: '/srv/fake-home' };
  for (const cmd of Object.values(RM_DENY).flat()) {
    for (const h of detectRecursiveRm(cmd.replaceAll('<HOMEBASE>', 'fake-home').replaceAll('<HOME>', '/srv/fake-home'), opts)) {
      assert.match(h.rewrite, /^(?:rm -r?f |ls -)[^<>…\n]+$/, cmd);
      assert.deepStrictEqual(detectRecursiveRm(h.rewrite, opts), [], h.rewrite);
      assert.strictEqual(require('child_process').spawnSync('bash', ['-n', '-c', h.rewrite]).status, 0, h.rewrite);
    }
  }
});

test('recursive rm rewrite line passes the guard itself', () => {
  for (const cmd of ['rm -rf "$X"', 'rm -rf $X/sub', 'rm -f "$X"/*']) {
    const m = /\n改寫後的指令（直接照抄）：([^\n]+)$/.exec(run(cmd).reason);
    assert.ok(m, cmd);
    assert.strictEqual(run(m[1]).deny, false, m[1]);
  }
});

const RM_WRAPPED_ALLOW = [
  // Standalone rm with literal paths
  'rm -f /abs/scratch/a.txt /abs/scratch/b.txt',
  'rm /abs/scratch/a.txt',
  // Top-level echo / printf / grep mentioning rm (not inside sh -c)
  'echo "rm -f /abs/scratch/a.txt"',
  "printf '%s\\n' 'rm /abs/scratch/a.txt'",
  "grep 'rm -rf' hooks/depth0-delegate-gate.js",
  // git rm across contexts
  'git rm a.txt',
  "bash -c 'git rm -f a.txt'",
  'for f in a.txt b.txt; do git rm "$f"; done',
  "bash <<'EOF'\ngit rm a.txt\nEOF",
  "git ls-files -z '*.old' | xargs -0 git rm",
  "find . -name '*.old' -exec git rm {} +",
  // Words that merely contain "rm" + out-of-scope rmdir
  'terraform plan',
  "bash -c 'terraform plan && git log --format=%H && chmod 600 perm'",
  'for x in a b; do terraform validate --format=json; done',
  'rmdir /abs/scratch/empty',
  "bash -c 'rmdir /abs/scratch/empty'",
  'for d in /abs/scratch/d1 /abs/scratch/d2; do rmdir "$d"; done',
  "bash <<'EOF'\nrmdir /abs/scratch/empty\nEOF",
  'find /abs/scratch -type d -empty -exec rmdir {} +',
  'find /abs/scratch -name -delete',
  'find . -name x -print',
  'grep -- -delete f',
  "printf '%s\\n' a b | xargs echo rm",
  'while read -r f; do echo "$f"; done < /abs/scratch/list.txt && rm -f /abs/scratch/list.txt',
  // Top-level heredoc writing a text file whose body mentions rm without executing it
  "cat > /tmp/blg-brief.md <<'EOF'\nTo delete files, use standalone rm /abs/scratch/a.txt, never bash -c 'rm /abs/scratch/a.txt'.\nEOF",
  "cat <<'EOF' > /tmp/blg-brief.md\nrm -rf /abs/scratch/a.txt\nEOF",
  "tee /tmp/blg-brief.md <<'EOF' >/dev/null\nUse rm on literal paths.\nEOF",
  "git commit -m \"$(cat <<'EOF'\ndeny rm wrapped in bash -c / heredoc / loop\nEOF\n)\"",
  'echo "v $(bash --version)" <<\'EOF\'\nrm -f /abs/scratch/a.txt\nEOF',
  'echo $(bash --version) <<\'EOF\'\nrm -f /abs/scratch/a.txt\nEOF',
  "echo 'x; bash' <<'EOF'\nrm -f /abs/scratch/a.txt\nEOF",
  'echo "a | bash" <<\'EOF\'\nrm -f /abs/scratch/a.txt\nEOF',
];
for (const cmd of RM_WRAPPED_ALLOW) {
  test(`mentions of rm pass: ${JSON.stringify(cmd)}`, () => {
    const r = run(cmd);
    assert.strictEqual(r.deny, false, r.reason);
    assert.doesNotMatch(r.ctx, /rm-wrapped/);
  });
}

test('removed launch rules allow pkill, bare ls, and busy loop with empty output', () => {
  for (const cmd of ['pkill -f foo', 'ls -la', 'while true; do : >/dev/null; done']) {
    for (const extra of [{}, { agent_id: 'a1' }]) {
      const r = run(cmd, { extra });
      assert.strictEqual(r.deny, false, cmd);
      assert.strictEqual(r.stdout, '', cmd);
      assert.strictEqual(r.stderr, '', cmd);
      assert.strictEqual(r.updatedInput, null, cmd);
      assert.strictEqual(r.ctx, '', cmd);
      assert.strictEqual(r.reason, '', cmd);
      assert.strictEqual(r.status, 0, cmd);
    }
  }
});

test('守門修正 gf6-f', () => {
  const repo = fs.realpathSync(mk('blg-maskrel-'));
  const own = path.join(repo, 'scripts/lib/mask-secrets.js');
  fs.mkdirSync(path.dirname(own), { recursive: true });
  fs.copyFileSync(path.join(process.cwd(), 'scripts/lib/mask-secrets.js'), own);
  const git = (...a) => assert.strictEqual(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-C', repo, ...a]).status, 0, a.join(' '));
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'x');
  const cmd = 'cat .env 2>&1 | ./scripts/lib/mask-secrets.js';
  const at = (command, cwd) => run(command, { extra: { cwd }, repo });
  const ok = at(cmd, repo);
  assert.strictEqual(ok.deny, false, ok.reason);
  const r = at(cmd, undefined);
  assert.strictEqual(r.deny, true, r.reason);
  for (const moved of [`true; ${cmd}`, 'cat .env 2>&1 | env -C scripts ./scripts/lib/mask-secrets.js']) {
    assert.strictEqual(at(moved, repo).deny, true, moved);
  }
});

test('守門修正 gf6-f-tail', () => {
  const root = path.resolve(__dirname, '..');
  const r = run('cat .env 2>&1 | ./scripts/lib/mask-secrets.js; true', { extra: { cwd: root }, repo: root });
  assert.strictEqual(r.deny, true, r.reason);
});

test('守門修正 gf6-f-root', () => {
  const root = path.resolve(__dirname, '..');
  const cmd = 'cat .env 2>&1 | ./scripts/lib/mask-secrets.js';
  assert.strictEqual(run(cmd, { extra: { cwd: root }, repo: root }).deny, false);
  const r = run(cmd, { extra: { cwd: undefined }, repo: root });
  assert.strictEqual(r.deny, true, r.reason);
});

test('E class: rm-var still denies when bash-launch-guard is off (rm rules ignore the mode table)', () => {
  const r = run('rm -rf "$D"', { env: { AUTOPILOT_GATE_MODE_BASH_LAUNCH_GUARD: 'off' } });
  assert.strictEqual(r.deny, true, r.reason);
  assert.match(r.reason, /rm-var-target/);
});

// ---- rm-home-root and the foundation-seat rm-var-target block (Fleet-Task 01MAKP7V4X40WFAHKSXPHECZT1) ----
// Commands are hook input only, never executed. Every list runs through the real PreToolUse chain as all four identities.
const RM_IDENTITIES = [
  { name: 'lane main', seat: 'autopilot--claude', extra: {} },
  { name: 'lane subagent', seat: 'autopilot--claude', extra: { agent_id: 'a1' } },
  { name: 'foundation main', seat: 'pm--claude', extra: {}, foundation: true },
  { name: 'foundation subagent', seat: 'pm--claude', extra: { agent_id: 'a1' }, foundation: true },
];
function rmChain(command, { seat, extra }, home, cwd = home) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(AUTOPILOT_|FLEET_|CLAUDE_)/.test(k)));
  Object.assign(env, { HOME: home, XDG_STATE_HOME: path.join(home, 'state'), AUTOPILOT_GATE_REGISTRY_DIR: fakeRegistryDir(), FLEET_ADDRESS: `ns/host/${seat}` });
  const r = spawnSync('node', [path.join(__dirname, 'post-tool-chain.js'), '--pre', 'depth0-delegate-gate'], {
    input: JSON.stringify({ tool_name: 'Bash', session_id: 'blg', hook_event_name: 'PreToolUse', cwd, tool_input: { command }, ...extra }), encoding: 'utf8', env, cwd: home,
  });
  assert.strictEqual(r.status, 0, `${command}: ${r.stderr}`);
  const h = r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput || {} : {};
  return h.permissionDecision === 'deny' ? h.permissionDecisionReason : '';
}
const homeRootDenied = (home) => [
  'rm -rf ~', 'rm -rf ~/', `rm -rf ${home}`, `rm -rf ${home}/`, `rm -rf "${home}"`, 'rm -rf /', 'rm -rf //', `rm -rf ${home}/proj/..`, 'rm -rf /tmp/..',
  'rm -rf ~/x/..', 'rm -rf ""', "rm -rf ''", 'rm -r -f ~', 'rm --recursive /', 'rm ~ -R', 'sudo rm -rf /', 'env A=1 rm -rf ~', 'command rm -rf /', '/bin/rm -rf ~',
  'rm -rf .', 'rm -rf ./x/..', 'cd /tmp && rm -rf ..', 'cd / ; rm -rf .', 'ls; rm -rf /tmp/x ~', 'rm -rf -- /',
];
const varTargetDenied = ['rm -rf "$X"/build', 'cd "$X"; rm -rf .'];
// Written-out paths, and commands that delete nothing recursively: these pass for every identity.
const recursiveSame = (home) => ['rm -rf ~/x', `rm -rf ${home}/x`, 'rm -rf /tmp/x', 'rm -rf /srv/build/out', 'rm -rf x', "rm -rf '~'"];
const otherSame = ['rmdir ~', 'echo "rm -rf ~"', 'ls /', 'git rm -rf .'];
// Home, root and everything in them through a glob, a pipe or another user's ~name; and a plain rm that names them.
const homeRootFull = ['rm -rf "$HOME"', 'rm -rf ~/*', 'rm -rf /*', 'rm -rf ~bob', 'rm -rf ~bob/', 'echo ~ | xargs rm -rf', `printf '%s' "$HOME" | xargs rm -rf`, 'printf / | xargs rm -rf', 'rm ~', 'rm -f /'];
for (const who of RM_IDENTITIES) {
  test(`rm-home-root: the whole deny and allow lists as ${who.name}`, () => {
    const home = mk('blg-hr-');
    for (const cmd of [...homeRootDenied(home), ...homeRootFull]) assert.match(rmChain(cmd, who, home), /rm-home-root/, cmd);
    for (const cmd of varTargetDenied) assert.match(rmChain(cmd, who, home), /rm-var-target/, cmd);
    for (const cmd of recursiveSame(home)) assert.strictEqual(rmChain(cmd, who, home), '', cmd);
    for (const cmd of otherSame) assert.strictEqual(rmChain(cmd, who, home), '', cmd);
    if (who.foundation) {
      // An observe-only hit earlier in the command does not hide the delete, and the other rules stay observe-only.
      assert.match(rmChain('tmux kill-server; rm -rf "$X"', who, home), /rm-var-target/);
      for (const cmd of ["bash -c 'rm -rf /srv/build/out'", 'tmux kill-server']) assert.strictEqual(rmChain(cmd, who, home), '', cmd);
    }
  });
}
test('rm-home-root: no knob turns it off', () => {
  const off = { AUTOPILOT_BASH_GUARD_RMVAR_MODE: 'off', AUTOPILOT_BASH_GUARD_SUBAGENT_RM_MODE: 'off', AUTOPILOT_BASH_GUARD_SHARED_RM_MODE: 'off', AUTOPILOT_BASH_GUARD_RM_WRAPPED_MODE: 'off' };
  assert.match(run('rm -rf ~', { env: off }).reason, /rm-home-root/);
});
test('rm-home-root negative control: a hook copy without the check lets the main seat through', () => {
  const src = fs.readFileSync(HOOK, 'utf8');
  const mutated = src.replace('    if (homeHit) denyDelete(homeHit);', '').replace("(rule === 'rm-home-root' ? 'deny'", "(rule === 'rm-home-root' ? 'off'");
  assert.notStrictEqual(mutated, src, 'mutation anchor not found');
  const copy = path.join(__dirname, 'depth0-delegate-gate.homeroot-negcopy.js');
  fs.writeFileSync(copy, mutated);
  try {
    const home = mk('blg-hrn-');
    for (const cmd of ['rm -rf ~', 'rm -rf ""']) assert.strictEqual(run(cmd, { home, hook: copy }).deny, false, cmd);
  } finally { fs.rmSync(copy, { force: true }); }
});

// ---- files picked by a credential-like name and then printed (Fleet-Task 01MAHJ9DHE0ZHNA2NJV09P8M1R) ----
// Commands are judged as text only, never executed.
const PICKED_DENIED = [
  "git ls-files | grep -i key | xargs cat",
  "git ls-files | grep -i secret | xargs cat",
  "git ls-files | grep -i token | xargs head -50",
  "ls | grep -i key | xargs cat",
  "for f in $(git ls-files | grep -i key); do cat \"$f\"; done",
  "git ls-files | grep -i secret | while read f; do cat \"$f\"; done",
  "git ls-files | grep env | xargs cat",
  "git ls-files | grep pem | xargs cat",
  "git ls-files | grep '\\.env' | xargs cat",
  "find . -name '*key*' | xargs cat",
  "git ls-files -z | grep -zi key | xargs -0 cat",
  "git ls-files | grep -i key | xargs -I{} cat {}",
  "git ls-files | grep -i key | xargs -I % sed -n '1,20p' %",
  "git ls-files | grep -i key | xargs -n1 tail -5",
  "git ls-files | grep -i key | xargs -n 1 tail -5",
  "find . -name '*secret*' -exec cat {} \\;",
  "find . -type f -iname '*token*' -exec head -20 {} +",
  "git ls-files | grep -i token | while IFS= read -r f; do echo \"== $f\"; sed -n '1,5p' \"$f\"; done",
  "while read -r f; do cat \"$f\"; done < <(git ls-files | grep -i key)",
  "cat $(git ls-files | grep -i key)",
  "cat `git ls-files | grep -i secret`",
  "files=$(git ls-files | grep -i key); cat $files",
  "files=$(git ls-files | grep -i key); for f in $files; do head -3 \"$f\"; done",
  "git ls-files | grep -iE 'key|token|secret' | sort | head -5 | xargs cat",
  "git ls-files | grep -i key | xargs grep -n 'x'",
  "git ls-files | grep -i key | xargs sh -c 'cat \"$@\"' _",
  "find . -name '*key*' -exec sh -c 'cat \"$1\"' _ {} \\;",
  "git ls-files '*key*' | xargs cat",
  "git ls-files | grep -i key | grep -v test | xargs cat",
  "git ls-files | awk '/key/' | xargs cat",
  "git ls-files | grep 'ke[y]' | xargs cat",
  "git ls-files | grep deploy_key | xargs cat",
  "bash -c 'git ls-files | grep -i key | xargs cat'",
  "git ls-files | grep -i key | xargs -I{} git show HEAD:{}",
  "cd sub && git ls-files | grep -i key | sudo xargs cat",
  "git ls-files | grep -i secret | grep '\\.py$' | xargs cat",
  "mapfile -t a < <(git ls-files | grep -i key); cat \"${a[@]}\"",
  "files=$(ls | grep -i key); echo \"$files\" | xargs cat",
  "rg --files | rg -i key | xargs cat",
  "(git ls-files | grep -i key) | xargs cat",
  "git ls-files | grep -i key | while read f; do echo \"== $f\"; cat \"$f\"; done | head -100",
  "find . \\( -name '*key*' -o -name '*.pem' \\) -print0 | xargs -0 cat",
  "git ls-files | grep -i 'key\\|token' | xargs cat",
  "git ls-files | egrep '(key|token)' | xargs cat",
  "git ls-files | grep -e key -e token | xargs cat",
  "git ls-files | grep -i key | xargs --max-args 1 cat",
  "git ls-files | grep -i key | xargs -r -d '\\n' cat",
  "git ls-files | grep -i key | xargs -r cat 2>/dev/null",
  "git ls-files | grep -i key 2>/dev/null | xargs cat",
  "git -C /srv/x ls-files | grep -i key | xargs cat",
  "for f in $(find . -name '*token*'); do echo $f; head -5 $f; done",
  "for f in `ls | grep pem`; do cat $f; done",
  "git ls-files | grep -i key | while read f\ndo\n  cat \"$f\"\ndone",
  "for f in $(git ls-files | grep -i key)\ndo\n  if [ -f \"$f\" ]; then cat \"$f\"; fi\ndone",
  "git ls-files | grep -i key |\n  xargs cat",
  "git ls-files | grep -i key | tee /tmp/l | xargs cat",
  "git ls-files | grep -i key | xargs bash -c 'for f in \"$@\"; do cat \"$f\"; done' _",
  "git ls-files | grep -i key | xargs awk '{print}'",
  "git ls-files | grep '\\.key$' | xargs cat",
  "find . -name '*.pem' -exec grep -H . {} \\;",
  "find . -type f | grep -i secret | xargs cat",
  "git ls-files | grep -i key | while read -r f; do cat < \"$f\"; done",
  "git ls-files | grep -i key | xargs cat | head -20",
  "git ls-files | grep -i key | parallel cat {}",
  "while read f; do cat \"$f\"; done <<< \"$(git ls-files | grep -i key)\"",
  "xargs cat < <(git ls-files | grep -i key)",
  "ls -a | grep '^\\.env' | xargs cat",
  "files=($(git ls-files | grep -i key)); cat \"${files[@]}\"",
  "for f in $(git ls-files | grep -i key); do while read -r l; do echo $l; done < x; cat \"$f\"; done",
  "git ls-files | grep client_secret | xargs cat",
  "git ls-files | grep secrets.py | xargs cat",
  "git ls-files | grep client-secret | xargs cat",
  "git ls-files '*.ts' | grep -i client_secret | xargs cat",
  "find . -name '*_credentials*.py' | xargs cat",
  "git ls-files | grep -iE 'token|secret' | grep '\\.ts$' | xargs cat",
  "find . -name '*.md' -o -name '*key*' -exec cat {} \\;",
  "find . \\( -name '*key*' -o -name '*.md' \\) -exec cat {} \\;",
  "find . -name '*key*' -exec cat {} \\; -o -name '*.md' -print",
  "find . -name '*.md' -o -type f -name '*key*' -exec cat {} +",
  "find . -name '*key*' -o -name '*.md' | xargs cat",
  "find . ! -name '*key*' -o -exec cat {} \\;",
  "find . -type f \\( -name '*.md' -o \\( -name '*key*' \\) \\) -exec cat {} \\;",
  "find . \\( -name '*key*' -o -name '*.md' -exec cat {} \\;",
  "find . ! ! -name '*key*' -exec cat {} \\;",
  "find . ! \\( ! -name '*key*' \\) -exec cat {} \\;",
  "find . -name '*key*' , -name '*.pem' -exec cat {} \\;",
  "find . \\( -name '*.key' -or -name '*.md' \\) -a -type f -print0 | xargs -0 cat",
  "git ls-files \\\n  | grep -i key \\\n  | xargs cat",
  "x=$(git ls-files |\n grep -i key |\n xargs cat)",
  "git ls-files | grep secret_config | xargs cat",
  "git ls-files | grep -i credentials_backup | xargs head -5",
  "git ls-files | grep secret-config | xargs cat",
  "find . -name '*secret_config*' -exec cat {} \\;",
  "git ls-files '*.ts' | grep secret_config | xargs cat",
  "git ls-files | grep -E '(key|pem)+$' | xargs cat",
  "find . -regex '.*\\(key\\)+' -exec cat {} \\;",
  "git ls-files | grep -E '(.*/)?api_key(\\.txt)?$' | xargs cat",
  "git ls-files | grep key | grep '\\.ts' | xargs cat",
  "git ls-files | grep key | grep -E '\\.(ts|js)' | xargs cat",
  "git ls-files | grep -i token | grep -F .ts | xargs cat",
  "git ls-files | grep key | grep '.ts$' | xargs cat",
  "git ls-files | grep key | grep '\\.ts\\$' | xargs cat",
  "git ls-files | grep 'key.*\\.ts' | xargs cat",
  "git ls-files | grep 'key.*\\.ts$' | xargs cat",
  "git ls-files | grep key | grep -E 'foo|\\.ts$' | xargs cat",
  "find . -name '*key*' -name '*.ts*' -exec cat {} \\;",
  "git ls-files | grep key | awk '/\\.ts/' | xargs cat",
  "git ls-files | awk '/key/ || /\\.ts$/' | xargs cat",
  "git ls-files | grep key | awk '/\\.ts$/{next} 1' | xargs cat",
  "git ls-files | grep key | sed -n '/\\.ts/p' | xargs cat",
  "git ls-files | grep key | sed '/\\.ts$/d' | xargs cat",
  "git ls-files | sed -n '/key/p' | xargs cat",
  "fd 'key.*\\.ts' | xargs cat",
  "fd -t f key | xargs cat",
  "find . -regex '.*key.*\\.ts.*' | xargs cat",
  "for f in $(git ls-files | grep key; true); do cat \"$f\"; done",
  "cat $(git ls-files | grep key && true)",
  "{ git ls-files | grep key; echo done; } | xargs cat",
  "(git ls-files | grep key; true) | xargs cat",
  "pick() { git ls-files | grep key; }; pick | xargs cat",
  "show() { cat \"$1\"; }; for f in $(git ls-files | grep key); do show \"$f\"; done",
  "pick() ( git ls-files | grep key ); cat $(pick)",
  "git ls-files | grep key |\n\n  xargs cat",
  "git ls-files |\n  \n\t\n# only the keys\n  grep key |\n\n\n  xargs cat",
  "while read f; do cat \"$f\"; done <    <(git ls-files | grep key)",
  "xargs cat <\t<(git ls-files | grep key)",
  "xargs cat <<<\"$(git ls-files | grep key)\"",
  "while read f; do cat \"$f\"; done <<<\"$(git ls-files | grep key; true)\"",
  "{ xargs cat; } <  <(git ls-files | grep key)",
  "(xargs cat) < <(git ls-files | grep key)",
  "git ls-files | grep key | (cd sub && xargs cat)",
  "git ls-files | grep key | { echo list; while read f; do cat \"$f\"; done; }",
  "for f in $(git ls-files | grep key); do (cd sub; cat \"$f\"); done",
  "for f in $(git ls-files | grep key); do echo \"$f\"; done | xargs cat",
  "git ls-files | grep key | bash -c 'xargs cat'",
  "git grep -l foo | grep key | xargs cat",
  "sort <(git ls-files | grep key) | xargs cat",
  "show() { cat \"$1\"; }; for f in $(git ls-files | grep pem); do show \"$f\"; done",
  "pick() { git ls-files | grep pem; }; pick | xargs cat",
  "{ git ls-files | grep pem; true; } | xargs cat",
];
const PICKED_ALLOWED = [
  "git ls-files | grep -i key",
  "find . -name '*key*'",
  "git ls-files | grep -i key | wc -l",
  "git ls-files | grep -i secret | sort",
  "git ls-files | grep -i token | head -20",
  "git ls-files | grep -i key | xargs ls -la",
  "git ls-files | grep -i key | xargs wc -l",
  "git ls-files | grep -i key | xargs grep -l foo",
  "for f in $(git ls-files | grep -i key); do echo \"$f\"; done",
  "git ls-files | grep -i secret | while read f; do git log -1 --format=%h -- \"$f\"; done",
  "git ls-files | grep keyboard | xargs cat",
  "git ls-files | grep tokenizer | xargs head -50",
  "git ls-files | grep SecretRoomScene | xargs sed -n '1,60p'",
  "git ls-files '*.ts' | grep -i token | xargs head -50",
  "find src -name '*key*.js' | xargs cat",
  "git ls-files | grep -v secret | grep src/ | xargs head -5",
  "git ls-files | grep '\\.json$' | xargs cat",
  "find . -name '*key*' -exec ls -l {} \\;",
  "for f in $(git ls-files | grep -i key); do echo $f; done; for f in a.md b.md; do cat $f; done",
  "n=$(git ls-files | grep -i key | wc -l); head -n $n README.md",
  "files=$(git ls-files | grep -i key); echo \"$files\" | head -3; cat README.md",
  "find . -name .env -prune -o -name '*.md' -print | xargs cat",
  "files=$(git ls-files | grep -i key); grep -c js <<< \"$files\"",
  "git ls-files | grep -i key | sed 's/^/- /'",
  "git status --short; git ls-files | grep src | xargs cat",
  "git ls-files | grep -i key | xargs -n1 basename",
  "git ls-files | grep -i key | xargs git log --oneline -3 --",
  "git ls-files | grep -i key | xargs stat -c '%n %s'",
  "git ls-files | grep -i key | xargs sed -i 's/a/b/'",
  "git ls-files | grep -i key | xargs -I{} grep -n {} README.md",
  "git ls-files | grep -E 'hooks/.*\\.js$' | xargs cat",
  "git ls-files | grep _ | xargs cat",
  "git ls-files | grep environment | xargs cat",
  "git ls-files | grep -vE 'key|secret|\\.env' | xargs cat",
  "find . -type f ! -name '*.key' | xargs cat",
  "find . -name '*.md' -exec cat {} +",
  "for f in $(git ls-files | grep -i key); do if grep -q foo \"$f\"; then echo \"$f\"; fi; done; cat notes.md",
  "for f in $(ls hooks/*.js); do head -5 $f; done",
  "git ls-files | grep monkey | xargs cat",
  "cat README.md | while read l; do echo $l; done; git ls-files | grep key",
  "git log --oneline | grep -i key | while read h m; do git show --stat $h; done",
  "git ls-files | grep -i key | xargs ls -la | awk '{print $5}'",
  "git ls-files | grep -i key > list.txt; cat README.md",
  "git ls-files | grep nonsecret | xargs cat",
  "git ls-files | grep mytokens | xargs cat",
  "git ls-files | grep -i secretary | xargs cat",
  "find . -name '*SecretRoom*' | xargs head -20",
  "git ls-files '*.ts' | grep -i api_token | xargs cat",
  "git ls-files '*.ts' | grep SecretRoomScene | xargs cat",
  "find . -name '*key*' -o -name '*.md' -exec cat {} \\;",
  "find . -name '*key*' -print -o -name '*.md' -exec cat {} \\;",
  "find . \\( -name '*key*' -print \\) -o \\( -name '*.md' -exec cat {} \\; \\)",
  "find . -name '*key*' -o -name '*.md' -print | xargs cat",
  "find . ! \\( -name '*key*' -o -name '*.pem' \\) -type f -exec cat {} \\;",
  "find . -name .git -prune -o -name '*.md' -exec cat {} \\;",
  "find . -name '*.key' -o -name '*.md' -exec cat {} \\; -exec echo {} \\;",
  "git ls-files | grep -i key\nls | xargs cat",
  "git ls-files | grep -i key ||\n  ls | xargs cat",
  "git ls-files | grep -i key | xargs bash -c 'for f in \"$@\"; do echo \"$f\"; done' _",
  "xargs ls -l < <(git ls-files | grep -i key)",
  "files=($(git ls-files | grep -i key)); echo \"${#files[@]}\"; cat README.md",
  "git ls-files | grep token_count | xargs cat",
  "git ls-files | grep key_file | xargs cat",
  "git ls-files | grep key_map | xargs cat",
  "git ls-files | grep SecretRoomScene | xargs cat",
  "git ls-files | grep -E '(.*){100}X' | xargs cat",
  "git ls-files | grep -E '(a+)+$' | xargs cat",
  "git ls-files | grep -E '(.)(.)\\1\\2X' | xargs cat",
  "git ls-files | grep '\\(.*\\)\\{100\\}X' | xargs cat",
  "git ls-files | grep '.*.*.*.*.*.*.*.*.*.*.*.*.*.*.*.*.*.*.*.*.*.*.*.*.*.*.*.*.*.*X' | xargs cat",
  "git ls-files | grep -E '.?.?.?.?.?.?.?.?.?.?.?.?.?.?.?.?.?.?.?.?.?.?.?.?.?.?.?.?.?.?X' | xargs cat",
  "git ls-files | grep -E '(.|.|.|.)(.|.|.|.)(.|.|.|.)(.|.|.|.)(.|.|.|.)(.|.|.|.)(.|.|.|.)(.|.|.|.)(.|.|.|.)(.|.|.|.)(.|.|.|.)(.|.|.|.)(.|.|.|.)X' | xargs cat",
  "find . -regex '\\(.*\\)*X' -exec cat {} \\;",
  "find . -regextype posix-extended -regex '(.*){100}X' | xargs cat",
  "find . -name '*?*?*?*?*?*?*?*?*?*?*?*?*?*?*?*?*X' | xargs cat",
  "git ls-files '*?*?*?*?*?*?*?*?*?*?*?*?*?*?*?*?*X' | xargs cat",
  "git ls-files | awk '/(.*)(.*)(.*)(.*)(.*)(.*)(.*)(.*)(.*)(.*)(.*)(.*)(.*)(.*)(.*)(.*)X/' | xargs cat",
  "fd '(a+)+$' | xargs cat",
  "git ls-files | grep key | grep '\\.ts$' | xargs cat",
  "git ls-files | grep key | grep -E '\\.(ts|js)$' | xargs cat",
  "git ls-files | grep key | grep '\\.\\(ts\\|js\\)$' | xargs cat",
  "git ls-files | grep '\\.ts' | xargs cat",
  "git ls-files | grep src/ | grep -E '\\.(ts|js)' | xargs head -20",
  "git ls-files '*.ts' | grep key | xargs cat",
  "find . -name '*.ts' | grep key | xargs cat",
  "rg --files -g '*.ts' | grep '\\.ts$' | xargs head -3",
  "find . -name '*key*' -name '*.ts' -exec cat {} \\;",
  "git ls-files | grep key | awk '/\\.ts$/' | xargs cat",
  "git ls-files | awk '/key/ && /\\.ts$/ {print}' | xargs cat",
  "git ls-files | grep key | sed -n '/\\.ts$/p' | xargs cat",
  "git ls-files | sed '/key/d' | xargs cat",
  "fd 'key.*\\.ts$' | xargs cat",
  "fd -e ts key | xargs cat",
  "find . -regex '.*key.*\\.ts' | xargs cat",
  "find . -regex '.*key.*\\.\\(ts\\|js\\)' | xargs cat",
  "for f in $(git ls-files | grep src/; true); do cat \"$f\"; done",
  "{ git ls-files | grep src/; true; } | xargs cat",
  "pick() { git ls-files | grep src/; }; pick | xargs cat",
  "show() { echo \"$1\"; }; for f in $(git ls-files | grep pem); do show \"$f\"; done",
  "git ls-files | grep src/ |\n\n  # show them\n  xargs cat",
  "while read f; do cat \"$f\"; done <   <(git ls-files | grep src/)",
  "xargs cat <<<\"$(git ls-files | grep src/)\"",
  "(git ls-files | grep key); (ls *.md | xargs cat)",
  "git ls-files | grep key > list.txt; ls *.md | xargs cat",
  "{ git ls-files | grep key; } | wc -l; git ls-files | grep src/ | xargs cat",
  "for f in $(git ls-files | grep key); do while read -r l; do cat \"$l\"; done < notes.txt; done",
  "git ls-files | grep key | while read f; do git log -1 --format=%s -- \"$f\"; done | sort | head",
  "n=$(git ls-files | grep key | wc -l; true); head -n $n README.md",
  "if git ls-files | grep -q key; then cat README.md; fi",
  "{ git ls-files | grep pem; true; } | xargs ls -l",
];
// No name filter at all: not ruled on, so the verdict stays what it was.
const PICKED_UNRULED = [
  "git ls-files | xargs cat",
  "git grep -l TOKEN | xargs cat",
  "grep -rl TOKEN src | xargs cat",
];
const PICKED_ALREADY_DENIED = [
  "cat .env",
  "find . -type f | xargs cat .env",
  "git ls-files | xargs grep -n TOKEN",
];
test('picked by name, then printed: denied; lists of names and unrelated picks pass', () => {
  const { detectSecretPrint } = require(path.join(__dirname, '..', 'scripts', 'lib', 'bash-launch-rules.js'));
  const hit = (cmd) => !!detectSecretPrint(cmd, { cwd: '/nonexistent/work', strict: true });
  for (const cmd of [...PICKED_DENIED, ...PICKED_ALREADY_DENIED]) assert.strictEqual(hit(cmd), true, cmd);
  for (const cmd of [...PICKED_ALLOWED, ...PICKED_UNRULED]) assert.strictEqual(hit(cmd), false, cmd);
  // Through the hook as well: one denied, one allowed.
  assert.match(run(PICKED_DENIED[0]).reason, /secret-print/);
  assert.strictEqual(run(PICKED_ALLOWED[0]).deny, false);
});
test('picked by name: a pattern that backtracks without end is never run, and is judged within 50 ms', () => {
  const { detectSecretPrint } = require(path.join(__dirname, '..', 'scripts', 'lib', 'bash-launch-rules.js'));
  const judge = (cmd) => !!detectSecretPrint(cmd, { cwd: '/nonexistent/work', strict: true });
  judge(PICKED_DENIED[0]); // load and warm up
  for (const [pattern, want] of [['(.*){100}X', false], ['(a+)+$', false], ['(key|pem)+$', true]]) {
    const cmd = `git ls-files | grep -E '${pattern}' | xargs cat`;
    let best = Infinity; // the fastest of three: a busy host must not turn this red
    for (let i = 0; i < 3 && best >= 50; i += 1) {
      const t = process.hrtime.bigint();
      assert.strictEqual(judge(cmd), want, cmd);
      best = Math.min(best, Number(process.hrtime.bigint() - t) / 1e6);
    }
    assert.ok(best < 50, `${pattern}: ${best} ms`);
  }
});
test('picked by name negative control: a rules copy without the check lets the picked reads through', () => {
  const lib = path.join(__dirname, '..', 'scripts', 'lib');
  const src = fs.readFileSync(path.join(lib, 'bash-launch-rules.js'), 'utf8');
  const mutated = src.replace('if (picked && picked.has(i)) return topIndex(segs, i);', '');
  assert.notStrictEqual(mutated, src, 'mutation anchor not found');
  const copy = path.join(lib, 'bash-launch-rules.picked-negcopy.js');
  fs.writeFileSync(copy, mutated);
  try {
    const { detectSecretPrint } = require(copy);
    // These were denied before this check for another reason (a key-word search with no known input).
    const before = PICKED_DENIED.filter((cmd) => detectSecretPrint(cmd, { cwd: '/nonexistent/work', strict: true }));
    assert.deepStrictEqual(before, [
      "cat `git ls-files | grep -i secret`",
      "rg --files | rg -i key | xargs cat",
      "git ls-files \\\n  | grep -i key \\\n  | xargs cat",
      "x=$(git ls-files |\n grep -i key |\n xargs cat)",
      "git ls-files | grep -E '(key|pem)+$' | xargs cat",
      "git ls-files | grep 'key.*\\.ts' | xargs cat",
      "git ls-files | grep 'key.*\\.ts$' | xargs cat",
      "pick() { git ls-files | grep key; }; pick | xargs cat",
      "show() { cat \"$1\"; }; for f in $(git ls-files | grep key); do show \"$f\"; done",
      "git ls-files |\n  \n\t\n# only the keys\n  grep key |\n\n\n  xargs cat",
    ]);
  } finally { fs.rmSync(copy, { force: true }); }
});

// ---- the same commands in other shapes: a command added at the end, other white space and line breaks, subshells, groups, functions ----
// [the list, the command that receives it]; every shape means the same as `list | reader`.
function pickedShapes(list, reader) {
  return [
    `${list} | ${reader}; true`, `( ${list} | ${reader} )`, `if true; then ${list} | ${reader}; fi`,
    `( ${list}; true ) | ${reader}`, `{ ${list}; true; } | ${reader}`, `{ ${list} && true; } | ${reader}`, `if true; then ${list}; fi | ${reader}`,
    `g() { ${list}; }; g | ${reader}`, `g() {\n  ${list}\n  true\n}\ng | ${reader}`, `g() ( ${list}; true ); g | ${reader}`, `bash -c "${list}" | ${reader}`,
    `${list} |\n${reader}`, `${list} |\n\n\n  ${reader}`, `${list} |\n   \n\t${reader}`, `${list} |\n# note\n\n  # more\n  ${reader}`, `${list} \\\n  | ${reader}`,
    `${list} | (cd sub && ${reader})`, `${list} | { echo x; ${reader}; }`, `h() { ${reader}; }; ${list} | h`, `${list} | bash -c '${reader}'`,
    `${reader} < <(${list})`, `${reader} <\t<(${list})`, `${reader} <    <(${list})`, `${reader} <<<"$(${list})"`, `${reader} <<< "$(${list}; true)"`, `( ${reader} ) < <(${list})`,
    `${reader.replace(/^xargs /, '')} $(${list}; true)`, `${reader.replace(/^xargs /, '')} $(${list} && true)`,
    `for f in $(${list}; true); do ${reader.replace(/^xargs /, '')} "$f"; done`, `while read -r f; do ${reader.replace(/^xargs /, '')} "$f"; done <  <(${list}; true)`,
  ];
}
const PICKED_SHAPES = [
  ['git ls-files | grep pem', 'xargs cat', true], ["git ls-files | grep '\\.env'", 'xargs head -5', true], ["find . -name '*secret*'", 'xargs cat', true],
  ["ls | grep -i 'pem$'", 'xargs tail -3', true],
  ['git ls-files | grep src/', 'xargs cat', false], ['git ls-files | grep keyboard', 'xargs head -5', false], ['git ls-files | grep pem', 'xargs ls -l', false],
];
const shapeCases = PICKED_SHAPES.flatMap(([list, reader, denied]) => pickedShapes(list, reader).map((cmd) => [cmd, denied]));
test('picked by name: every shape of the same command gets the same verdict', () => {
  const { detectSecretPrint } = require(path.join(__dirname, '..', 'scripts', 'lib', 'bash-launch-rules.js'));
  for (const [cmd, denied] of shapeCases) assert.strictEqual(!!detectSecretPrint(cmd, { cwd: '/nonexistent/work', strict: true }), denied, cmd);
});
test('picked by name negative controls: each of the three shape fixes taken out lets a picked read through', () => {
  const lib = path.join(__dirname, '..', 'scripts', 'lib');
  const src = fs.readFileSync(path.join(lib, 'bash-launch-rules.js'), 'utf8');
  for (const [name, anchor, without, cmd] of [
    ['tail', 'state: anyPicks(first.frames[0].out)', 'state: first.frames[0].out[first.frames[0].out.length - 1]', 'for f in $(git ls-files | grep pem; true); do cat "$f"; done'],
    ['group', 'state: frame.func ? null : anyPicks(frame.out)', 'state: frame.func ? null : frame.out[frame.out.length - 1]', '{ git ls-files | grep pem; true; } | xargs cat'],
    ['lines', String.raw`(\|&?)(\s+)/g`, String.raw`(\|&?)([ \t]*\n[ \t]*(?=\S))/g`, 'git ls-files | grep pem |\n\n  xargs cat'],
    ['space', String.raw`0?<(?![<&>(])\s*/`, '0?<(?![<&>(]) {2}(?! )/', 'xargs cat <    <(git ls-files | grep pem)'],
  ]) {
    assert.strictEqual(src.split(anchor).length, 2, `${name}: mutation anchor not found once`);
    const copy = path.join(lib, `bash-launch-rules.${name}-negcopy.js`);
    fs.writeFileSync(copy, src.replace(anchor, () => without));
    try {
      const { detectSecretPrint } = require(copy);
      assert.strictEqual(!!detectSecretPrint(cmd, { cwd: '/nonexistent/work', strict: true }), false, `${name}: ${cmd}`);
    } finally { fs.rmSync(copy, { force: true }); }
  }
});

// ---- a redirection sign that is only text (quoted or escaped) does not replace the piped input, nor name a file ----
const QUOTED_SIGN_DENIED = [
  "git ls-files | grep pem | xargs grep -n '<<<<<<<'",
  'git ls-files | grep pem | xargs grep -n "<<<<<<<"',
  "git ls-files | grep pem | xargs grep -n \\<\\<\\<",
  "git ls-files | grep pem | xargs grep -n \\<",
  "git ls-files | grep pem | xargs grep -n -e '<<<<<<<' -e '>>>>>>>'",
  "git ls-files | grep pem | xargs grep -n '>>>>>>>'",
  "git ls-files | grep pem | xargs grep -n '>'",
  "git ls-files | grep pem | parallel grep -n '<<<<<<<'",
  "git ls-files | grep pem | xargs -I{} grep -n '<<<<<<<' {}",
  "for f in $(git ls-files | grep pem); do grep -n '<<<<<<<' \"$f\"; done",
  "find . -name '*secret*' | xargs grep -n '<<< HEAD'",
];
const REAL_SIGN_ALLOWED = [
  "git ls-files | grep pem | xargs cat <<< README.md",
  "git ls-files | grep pem | xargs cat < list.txt",
  "git ls-files | grep pem | xargs grep -n '<<<<<<<' < list.txt",
  "git ls-files | grep src/ | xargs grep -n '<<<<<<<'",
  "git ls-files | grep pem | xargs ls -l '<<<'",
  "git ls-files | grep pem | xargs grep -c '<<<<<<<'",
];
test('picked by name: a quoted or escaped redirection sign is ordinary text; a real one still replaces the input', () => {
  const { detectSecretPrint } = require(path.join(__dirname, '..', 'scripts', 'lib', 'bash-launch-rules.js'));
  const hit = (cmd) => !!detectSecretPrint(cmd, { cwd: '/nonexistent/work', strict: true });
  for (const cmd of QUOTED_SIGN_DENIED) assert.strictEqual(hit(cmd), true, cmd);
  for (const cmd of REAL_SIGN_ALLOWED) assert.strictEqual(hit(cmd), false, cmd);
});
test('picked by name negative control: reading quoted signs as redirections again lets the picked reads through', () => {
  const lib = path.join(__dirname, '..', 'scripts', 'lib');
  const src = fs.readFileSync(path.join(lib, 'bash-launch-rules.js'), 'utf8');
  for (const [name, anchor, without, cmd] of [
    ['herestring', "const at = syntaxOnly(text).indexOf('<<<');", "const at = text.indexOf('<<<');", "git ls-files | grep pem | xargs grep -n '<<<<<<<'"],
    ['escaped', '.exec(syntaxOnly(text));', '.exec(maskQuotes(text));', 'git ls-files | grep pem | xargs grep -n \\<'],
    ['words', 'const literal = literalWords(spelled);', 'const literal = spelled;', "git ls-files | grep pem | xargs grep -n '>'"],
  ]) {
    assert.strictEqual(src.split(anchor).length, 2, `${name}: mutation anchor not found once`);
    const copy = path.join(lib, `bash-launch-rules.${name}-negcopy.js`);
    fs.writeFileSync(copy, src.replace(anchor, () => without));
    try {
      const { detectSecretPrint } = require(copy);
      assert.strictEqual(!!detectSecretPrint(cmd, { cwd: '/nonexistent/work', strict: true }), false, `${name}: ${cmd}`);
    } finally { fs.rmSync(copy, { force: true }); }
  }
});

// The two rule files share helpers. One taken out while the other still used it (Fleet-Task 01MAKP7V4X40WFAHKSXPHECZT1)
// showed up only as "judging timed out" or as a silent pass, so every sample above is judged here with nothing swallowed.
const EVERY_SAMPLE = [
  MSG2, RMVAR_DENY, RMVAR_PASS, RM_PARSE_DENY, RM_PARSE_ALLOW, RM_WRAPPED_ALLOW, Object.values(RM_DENY).flat(), RM_ALLOW,
  secretDenied, searchAllowed, namedAllowed, searchDenied, credentialDenied, splitWordDenied, hiddenSeparatorDenied, borrowedDenied,
  lsRemoteAllowed, lsRemoteDenied,
  namedReads, namedSettings, namedElsewhere, namedNowhere, PICKED_DENIED, PICKED_ALLOWED, PICKED_UNRULED, PICKED_ALREADY_DENIED,
  shapeCases.map(([cmd]) => cmd), QUOTED_SIGN_DENIED, REAL_SIGN_ALLOWED,
  // a script file written and then run, and programs started from an interpreter
  "cat > job <<'EOF'\nls\nEOF\nbash job; grep -n TOKEN a.js",
  `python3 -c "import subprocess; p = subprocess.Popen(['ls', 'a']); p.wait()"`,
  `node -e "require('child_process').spawn('ls', ['a']).unref()"`,
].flat().filter((cmd) => typeof cmd === 'string');
// Judge samples with a copy of the rule files in which an error of the code itself is thrown instead of read as odd syntax.
function judgeStrictly(edit = (text) => text) {
  const lib = path.join(__dirname, '..', 'scripts', 'lib');
  const dir = mk('blg-strict-');
  const swallow = 'if (looksRecursive(raw)) w.hits.push(';
  for (const name of ['bash-wait-rules.js', 'bash-launch-rules.js', 'recursive-rm-rules.js']) {
    const text = fs.readFileSync(path.join(lib, name), 'utf8');
    if (name === 'recursive-rm-rules.js') assert.strictEqual(text.split(swallow).length, 2, 'anchor');
    fs.writeFileSync(path.join(dir, name), edit(text.replace(swallow, () => `if (e instanceof ReferenceError || e instanceof TypeError) throw e; ${swallow}`), name));
  }
  const { detectSecretPrint } = require(path.join(dir, 'bash-launch-rules.js'));
  const { detectRecursiveRm } = require(path.join(dir, 'recursive-rm-rules.js'));
  return (cmd) => {
    detectSecretPrint(cmd, { cwd: '/nonexistent/work', strict: true });
    detectRecursiveRm(cmd, { cwd: '/usr', homedir: HOME_ELSEWHERE });
  };
}
test('both rule files: no sample reaches a name that is not defined', () => {
  const judge = judgeStrictly();
  for (const cmd of EVERY_SAMPLE) assert.doesNotThrow(() => judge(cmd), cmd);
});
test('both rule files negative control: a shared helper taken out turns the check above red', () => {
  for (const [file, from] of [
    ['bash-launch-rules.js', 'function runHeredocBodies('],
    ['bash-launch-rules.js', 'function executesFile('],
    ['bash-launch-rules.js', 'const RM_SHELL_NAMES ='],
    ['recursive-rm-rules.js', 'function procLink('],
    ['recursive-rm-rules.js', 'function findFormat('],
  ]) {
    const judge = judgeStrictly((text, name) => {
      if (name !== file) return text;
      assert.strictEqual(text.split(from).length, 2, `anchor: ${from}`);
      return text.replace(from, () => from.replace(/(\w+)(\(| =)$/, 'gone_$1$2'));
    });
    assert.throws(() => EVERY_SAMPLE.forEach(judge), ReferenceError, from);
  }
});
