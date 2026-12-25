#!/usr/bin/env node
// isolation-exempt: 會起派工沙箱，隔離裡開不了第二層 bwrap
'use strict';
require('../hooks/tests/isolate-self.js');
require('./lib/test-git-env'); // drop ambient GIT_DIR & co and the account's global git config so fixture git cannot write into the launching repo or run its hooks
// G37 L12 / P6: the total test over every wired claude caller (plan 6 N9, 5.9, 7). Tempdir only, FAKE- tokens, Node shim only;
// nothing here reads a real ~/.claude, a credentials file or ~/.config/autopilot (every env sets AUTOPILOT_ACCOUNTS_DIR).
//
// The caller list is NOT kept here. scripts/lib/claude-spawn-sites.json is the one list: every `wired` site names the suites
// (covered_by) that drive it with the shim, and this file
//   1. checks each covering suite still has the three N9 parts (a good-registry case, a broken-registry case that spawns 0,
//      a mutation case), so deleting one cannot go unnoticed;
//   2. holds the one env-check reading rule against all four readers (account-state.sh, account-rail.js, eval-account.js, eval-account.sh);
//   3. asserts that a claude child does not outlive an outer `timeout` (TERM, and -k KILL) - the dispatch-review.sh TERM comparison counts real claude processes only (wrapper residual documented below),
//      and that a TERM aimed at a rail itself (4b) leaves no claude behind, with the cc-shim exit codes (0, N, 124/137) carried through;
//   5. proves the test/registry isolation: hooks/tests/lib.sh, run.sh and affected-suites.js pin AUTOPILOT_ACCOUNTS_DIR to a path
//      that does not exist, and a broken registry pointed at a real suite goes red only when the isolation is switched off.
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
require('./lib/test-reaper.js').installReaper(); // no child outlives this file: reaped on exit and on TERM/INT/HUP
const { makeFixture } = require('./lib/account-fixtures/shim-install.js');

const REPO = path.resolve(__dirname, '..');
const REG = JSON.parse(fs.readFileSync(path.join(REPO, 'scripts', 'lib', 'claude-spawn-sites.json'), 'utf8'));
const read = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');
const SELF = 'scripts/account-rails.test.js';

// ---------------------------------------------------------------- 1 + 2: the caller list and its suites

const PRELOAD_SRC = [
  "const os = require('os');",
  'const orig = os.userInfo;',
  "os.userInfo = function (o) { return Object.assign({}, orig.call(os, o), { homedir: process.env.G37_TEST_REAL_HOME }); };",
].join('\n');

// Test double for bwrap: this host has no user namespaces, so the real bwrap cannot start. The rail's
// claude-native precheck (cnative_bwrap_setup, scripts/dispatch-hetero.sh:11339; probe at :11352,
// fail-closed refusal at :11383) is fail-closed, so the fixture ships a bwrap double: the probe form
// (no `--`) runs its final token, a real wrap execs the command after `--` directly on the host. TERM
// cleanup stays the rail's own job; the double is unchanged.
const FAKE_BWRAP = [
  '#!/usr/bin/env bash',
  '# test double for bwrap (no user namespaces on this host): pass the probe, exec the wrapped command',
  'args=("$@")',
  'for i in "${!args[@]}"; do',
  '  if [ "${args[$i]}" = "--" ]; then exec "${args[@]:$((i+1))}"; fi',
  'done',
  'exec "${args[${#args[@]}-1]}"',
  '',
].join('\n');

const wired = REG.sites.filter((s) => s.status === 'wired');
const railSites = wired.filter((s) => s.group !== 'account-layer');
const suitesOf = (sites) => [...new Set(sites.flatMap((s) => s.covered_by || []))].filter((p) => p !== SELF).sort();
const RAIL_SUITES = suitesOf(railSites);

/** The suite text without comments: a part that is only described in a comment is not a part. */
function codeOnly(text, rel) {
  let t = text;
  if (/\.(js|cjs|mjs)$/.test(rel)) t = t.replace(/\/\*[\s\S]*?\*\//g, '');
  return t.split('\n').filter((l) => {
    const x = l.trimStart();
    return !(x === '' || x.startsWith('#') || x.startsWith('//') || x.startsWith('*'));
  }).join('\n');
}

/**
 * The executable CASES of a suite: JS test()/it() lines (title included) and shell assertion lines (their message is the case
 * name). Only these count as parts; prose, comments and helper names do not.
 */
function caseLines(text, rel) {
  const code = codeOnly(text, rel);
  const re = /\.(js|cjs|mjs)$/.test(rel) ? /^\s*(test|it)\s*\(/ : /^\s*(assert_\w+|check_\w+|pass|fail|ok)\b/;
  return code.split('\n').filter((l) => re.test(l));
}

/** What every rail suite must keep, found among its EXECUTABLE cases: a good-registry case, a broken-registry case that asserts
 *  zero spawns, and a mutation (or negative-control) case. A deleted case whose comment survives is a problem. */
function suiteProblems(text, rel) {
  const cases = caseLines(text, rel || 'x.js');
  const p = [];
  // each part is recognised ONLY by its fixed case-name prefix (right after the opening quote of the case name), so one case
  // can never be good and broken at once and a loose word ("account", "token", "active") in a name proves nothing
  const part = (kind) => cases.filter((l) => new RegExp('[\'"`]N9 ' + kind + ':').test(l));
  if (!part('good').length) p.push('no good-registry case (alias / token fingerprint at the shim)');
  const broken = part('broken');
  if (!broken.length) p.push('no broken-registry case');
  else if (!broken.some((l) => /spawn|zero|nothing|\b0\b|not started|decoy/i.test(l))) p.push('the broken-registry case does not assert zero spawns');
  if (!part('mutation').length) p.push('no mutation case');
  return p;
}

/** Each wired rail caller must be driven by a covering suite whose EXECUTABLE code names it (a comment naming it is not a driver). */
function callerProblems(site) {
  const out = [];
  for (const c of site.covered_by || []) {
    if (c === SELF || c === 'scripts/lane-reopen.test.js') continue;
    const code = codeOnly(read(c), c);
    if (!code.includes(path.basename(site.file)) && !code.includes(path.basename(site.file).replace(/\.(js|sh)$/, ''))) out.push(`${site.file}: ${c} names it only in comments`);
    for (const x of suiteProblems(read(c), c)) out.push(`${site.file} / ${c}: ${x}`);
  }
  return out;
}

test('N9 list: the wired rails are the registry list, every one is covered by a suite that exists', () => {
  assert.ok(railSites.length >= 20, `only ${railSites.length} wired rail sites registered`);
  for (const s of railSites) {
    assert.ok(Array.isArray(s.covered_by) && s.covered_by.length > 0, `${s.file} has no covered_by`);
    for (const c of s.covered_by) assert.ok(fs.existsSync(path.join(REPO, c)), `${s.file}: covering suite ${c} is missing`);
  }
  // the groups the plan names: A1-A10 and A12 are all present
  const groups = new Set(railSites.map((s) => s.group));
  for (const g of ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'A9', 'A10', 'A12', 'P4']) assert.ok(groups.has(g), `no wired site in group ${g}`);
});

test('N9 shape: every covering suite still holds the good / broken (spawn 0) / mutation parts', () => {
  for (const suite of RAIL_SUITES) {
    if (suite === 'scripts/lane-reopen.test.js') continue; // P4 has its own N11 shape (fake tmux), not the spawn counter
    assert.deepStrictEqual(suiteProblems(read(suite), suite), [], `${suite}`);
  }
  // per caller: every wired rail site is named by the executable code of each of its covering suites
  assert.deepStrictEqual(railSites.flatMap(callerProblems), []);
});

test('N9 shape: the check itself rejects a suite that lost one of the parts (negative control)', () => {
  const rel = 'scripts/account-rails-w4.test.js';
  const good = read(rel);
  assert.deepStrictEqual(suiteProblems(good, rel), []);
  // removing the word everywhere (the old whole-file keyword test) still turns it red
  assert.ok(suiteProblems(good.replace(/mutation/gi, 'm'), rel).some((x) => /mutation/.test(x)));
  assert.ok(suiteProblems(good.replace(/broken|invalid|unusable/gi, 'x'), rel).some((x) => /broken-registry case$/.test(x)));
  assert.ok(suiteProblems('test("x", () => {});', rel).length >= 3);
  // DELETE the real mutation cases but keep a comment that describes them: must be red (comments are not cases)
  const noMut = good.split('\n').filter((l) => !(/^\s*test\(/.test(l) && /mutation/i.test(l))).join('\n') + '\n// mutation: remove the wiring and the good run goes red\n';
  assert.ok(/mutation/i.test(noMut), 'the decoy comment is there');
  assert.ok(suiteProblems(noMut, rel).some((x) => /mutation/.test(x)), 'a comment must not stand in for a mutation case');
  // the same for the broken-registry case in a shell suite
  const sh = 'hooks/tests/dispatch-review-account-rail.test.sh';
  const shGood = read(sh);
  assert.deepStrictEqual(suiteProblems(shGood, sh), []);
  const shNoBroken = shGood.split('\n').filter((l) => !(/^\s*assert_\w+/.test(l) && /broken|invalid|unusable|unrecogni|garbage/i.test(l))).join('\n');
  assert.ok(suiteProblems(shNoBroken, sh).some((x) => /broken-registry case/.test(x)), 'comments left behind must not count');
  // 6581ff26 / 10c4807b: the good-registry part is the fixed "N9 good:" prefix; deleting the good cases must be reported even though
  // broken / mutation names still carry words like "registry", "token", "active" or "account"
  const noGoodJs = good.split('\n').filter((l) => !(/^\s*test\(/.test(l) && /N9 good:/.test(l))).join('\n');
  assert.ok(noGoodJs !== good, 'the js good cases were found to delete');
  assert.ok(suiteProblems(noGoodJs, rel).some((x) => /no good-registry case/.test(x)), 'w4: no good case must be reported');
  const noGoodSh = shGood.split('\n').filter((l) => !(/^\s*assert_\w+/.test(l) && /N9 good:/.test(l))).join('\n');
  assert.ok(noGoodSh !== shGood, 'the shell good case was found to delete');
  assert.ok(suiteProblems(noGoodSh, sh).some((x) => /no good-registry case/.test(x)), 'review rail: no good case must be reported');
  // a broken-registry case whose name merely says "good" or "account" is not a good-registry case
  assert.ok(suiteProblems('test("N9 broken: account token active good registry present, spawn 0", () => {});\ntest("N9 mutation: x", () => {});', rel).some((x) => /no good-registry case/.test(x)));
  // a caller that is named only in a comment of its covering suite is reported
  const site = { file: 'scripts/zz-not-driven.sh', covered_by: [rel] };
  assert.ok(callerProblems(site).some((x) => /only in comments/.test(x)));
});

// ---------------------------------------------------------------- 2b: run-d0gate-v2-campaign.js (A12): refuses, never falls back

test('A12 run-d0gate-v2-campaign.js: a registry (usable or broken) refuses the real run with exit 2 before any claude is started', { timeout: 120000 }, () => {
  for (const mode of ['active', 'broken']) {
    const fx = makeFixture({ aliases: [{ alias: 'a' }] });
    try {
      if (mode === 'broken') fs.chmodSync(fx.regFile, 0o644);
      const pre = path.join(fx.root, 'pre.js');
      fs.writeFileSync(pre, PRELOAD_SRC);
      const env = Object.assign({}, fx.env, { NODE_OPTIONS: `--require ${pre}`, G37_TEST_REAL_HOME: fx.realHome });
      delete env.AUTOPILOT_SESSION_ID;
      const r = spawnSync(process.execPath, [path.join(REPO, 'evals', 'skill-onoff', 'run-d0gate-v2-campaign.js'), '--runner', 'cc', '--pilot', '--results', path.join(fx.root, 'res.jsonl')], { env, encoding: 'utf8', timeout: 60000 });
      assert.strictEqual(r.status, 2, `${mode}: ${r.stderr}`);
      assert.strictEqual(fx.shim.spawns(), 0, `${mode}: a claude was started`);
      assert.match(r.stderr, mode === 'active' ? /account registry is configured/ : /account registry is unusable/);
      assert.ok(!fs.existsSync(path.join(fx.root, 'res.jsonl')), `${mode}: a results row was written`);
    } finally { fx.cleanup(); }
  }
});

test('A12 run-d0gate-v2-campaign.js mutation: with the gate call neutralised the same active registry no longer stops the run', { timeout: 120000 }, () => {
  // a REAL mutation of the object under test (the previous string-order check proved only that a swap changes a string):
  // a copy of the campaign script whose gate() answers "legacy" and whose relative requires point back at the repo
  const src = read('evals/skill-onoff/run-d0gate-v2-campaign.js');
  const call = "require('../../scripts/lib/eval-account.js').gate('run-d0gate-v2-campaign')";
  assert.ok(src.includes(call), 'the gate call moved; update this mutation');
  const dir = path.join(REPO, 'evals', 'skill-onoff');
  const mutated = src.replace(call, "({ state: 'legacy' })")
    .replace('const HERE = __dirname;', `const HERE = ${JSON.stringify(dir)};`)
    .replace(/require\('\.\.\/\.\.\//g, `require('${REPO}/`)
    .replace(/require\('\.\//g, `require('${dir}/`);
  const fx = makeFixture({ aliases: [{ alias: 'a' }] });
  try {
    const mut = path.join(fx.root, 'mutated-campaign.js');
    fs.writeFileSync(mut, mutated);
    const pre = path.join(fx.root, 'pre.js');
    fs.writeFileSync(pre, PRELOAD_SRC);
    const env = Object.assign({}, fx.env, { NODE_OPTIONS: `--require ${pre}`, G37_TEST_REAL_HOME: fx.realHome });
    delete env.AUTOPILOT_SESSION_ID;
    const run1 = (script) => spawnSync(process.execPath, [script, '--runner', 'cc', '--pilot', '--results', path.join(fx.root, 'res.jsonl')], { env, encoding: 'utf8', timeout: 60000 });
    const real = run1(path.join(dir, 'run-d0gate-v2-campaign.js'));
    assert.match(real.stderr, /account registry is configured/);
    // the original never reaches the post-gate checkpoint: it exited 2 on the gate with the shim untouched
    assert.strictEqual(real.status, 2, `the original script did not refuse at the gate: ${real.stderr}`);
    assert.strictEqual(fx.shim.spawns(), 0, 'the original script started a claude');
    const m = run1(mut);
    // an execution error must not count as "passed the gate": no timeout / signal, no crash, no missing module
    assert.strictEqual(m.error, undefined, `the mutated run did not finish: ${m.error && m.error.message}`);
    assert.strictEqual(m.signal, null, `the mutated run was killed by ${m.signal}`);
    assert.doesNotMatch(m.stderr, /Error:|Cannot find module|SyntaxError/, `the mutated run crashed: ${m.stderr.slice(0, 300)}`);
    assert.doesNotMatch(m.stderr, /account registry is configured/, `the mutated script still refused: ${m.stderr.slice(0, 300)}`);
    // the deterministic after-the-gate checkpoints: the shim was called (claude --version) and the script reached its owner-confirmation stop (exit 3)
    assert.ok(fx.shim.spawns() >= 1, 'the shim was never called: the mutated script did not get past the gate');
    assert.strictEqual(m.status, 3, `the mutated script did not reach its post-gate stop (rc ${m.status}): ${m.stderr.slice(0, 300)}`);
    assert.match(m.stderr, /claude-native implementer is not confirmed by the owner/);
  } finally { fx.cleanup(); }
});

// ---------------------------------------------------------------- 3: the one env-check reading rule

const ROWS = [
  [0, 'unconfigured\n', 'legacy'], [0, 'mode_off\n', 'legacy'], [0, 'ok alias=a\n', 'active'], [0, 'unconfigured\nok\n', 'legacy'],
  [0, '', 'invalid'], [0, 'garbage', 'invalid'], [0, 'Unconfigured', 'invalid'], [0, 'okay', 'invalid'], [0, ' ok alias=a', 'invalid'],
  [2, '', 'invalid'], [2, 'unconfigured', 'invalid'], [3, 'ok alias=a', 'invalid'],
];

/** A copy of the four readers beside a stub claude-account.js whose env-check prints G37_STUB_OUT and exits G37_STUB_RC. */
function readerTree(mutate) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'g37-readers-'));
  fs.mkdirSync(path.join(root, 'scripts', 'lib'), { recursive: true });
  for (const f of ['account-rail.js', 'eval-account.js', 'eval-account.sh', 'account-state.sh']) {
    let t = read(`scripts/lib/${f}`);
    if (mutate && mutate[f]) t = mutate[f](t);
    fs.writeFileSync(path.join(root, 'scripts', 'lib', f), t);
  }
  fs.writeFileSync(path.join(root, 'scripts', 'claude-account.js'), [
    "const fs = require('fs');",
    "if (process.argv[2] === 'env-check') {",
    "  fs.appendFileSync(process.env.G37_STUB_LOG, process.argv.slice(2).join(' ') + '\\n');",
    "  process.stdout.write(process.env.G37_STUB_OUT || ''); process.exit(Number(process.env.G37_STUB_RC || 0));",
    '}',
    'process.exit(9);',
  ].join('\n'));
  return root;
}

/** -> { 'account-state.sh': word, 'account-rail.js': word, 'eval-account.js': word, 'eval-account.sh': word } for one stub answer. */
function readAll(root, rc, out) {
  const log = path.join(root, 'stub.log');
  fs.rmSync(log, { force: true });
  const env = { PATH: process.env.PATH, HOME: root, G37_STUB_RC: String(rc), G37_STUB_OUT: out, G37_STUB_LOG: log, AUTOPILOT_ACCOUNTS_DIR: path.join(root, 'none') };
  const lib = path.join(root, 'scripts', 'lib');
  const cli = path.join(root, 'scripts', 'claude-account.js');
  const sh = (code) => spawnSync('bash', ['-c', code, 'x', lib, cli], { env, encoding: 'utf8', cwd: root });
  const res = {};
  res['account-state.sh'] = sh('. "$1/account-state.sh"; account_layer_state "$2" t').stdout.trim();
  res['account-rail.js'] = JSON.parse(spawnSync(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(require(process.argv[1]).layerState({ purpose: "t" })))', path.join(lib, 'account-rail.js')], { env, encoding: 'utf8' }).stdout).state;
  const p = JSON.parse(spawnSync(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(require(process.argv[1]).probe()))', path.join(lib, 'eval-account.js')], { env, encoding: 'utf8' }).stdout);
  res['eval-account.js'] = p.state === 'broken' ? 'invalid' : p.state;
  const e = sh('. "$1/eval-account.sh"; eval_account_probe t; echo "rc=$? active=${EVAL_ACCOUNT_ACTIVE:-}"').stdout;
  const m = /rc=(\d+) active=(\d*)/.exec(e);
  res['eval-account.sh'] = !m || m[1] !== '0' ? 'invalid' : (m[2] === '1' ? 'active' : 'legacy');
  res.asked = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];
  return res;
}

test('env-check reading rule: all four readers give the same verdict for every stub answer, always asking with --any', () => {
  const root = readerTree();
  try {
    for (const [rc, out, want] of ROWS) {
      const r = readAll(root, rc, out);
      for (const k of ['account-state.sh', 'account-rail.js', 'eval-account.js', 'eval-account.sh']) {
        assert.strictEqual(r[k], want, `${k}: rc=${rc} out=${JSON.stringify(out)} -> ${r[k]}, want ${want}`);
      }
      assert.strictEqual(r.asked.length, 4, `each reader asks env-check once (got ${r.asked.length})`);
      for (const line of r.asked) assert.match(line, /env-check\b.*--any\b/, `reader did not pass --any: ${line}`);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('env-check reading rule mutation: eval-account.sh failing open on unrecognised output turns the table red', () => {
  const root = readerTree({ 'eval-account.sh': (t) => t.replace(/return 2/g, 'return 0') });
  try {
    const r = readAll(root, 0, 'garbage');
    assert.strictEqual(r['eval-account.sh'], 'legacy', 'the mutated reader should have failed open');
    assert.notStrictEqual(r['eval-account.sh'], 'invalid');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('env-check reading rule mutation: eval-account.js reading invalid as legacy turns the table red', () => {
  const root = readerTree({ 'eval-account.js': (t) => t.replace("r.state === 'invalid'", 'false').replace('return { state: r.state };', "return { state: r.state === 'invalid' ? 'legacy' : r.state };") });
  try {
    assert.strictEqual(readAll(root, 0, 'garbage')['eval-account.js'], 'legacy');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('env-check reading rule mutation: a reader that drops --any is caught', () => {
  const root = readerTree({ 'account-state.sh': (t) => t.replace('env-check --any', 'env-check') });
  try {
    const r = readAll(root, 0, 'ok alias=a');
    assert.ok(r.asked.some((l) => !/--any/.test(l)), 'the mutated reader should have asked without --any');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- 4: grandchild cleanup under an outer timeout


/** pids of live processes whose command line holds `marker` and that run the fixture's claude (the shim), not an account wrapper. */
function claudeChildren(marker, binDir) {
  const out = [];
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    let c;
    try { c = fs.readFileSync(`/proc/${d}/cmdline`, 'utf8').split('\0').join(' '); } catch (_) { continue; }
    if (c.includes(binDir) && (c.includes(marker) || c.includes('claude'))) out.push({ pid: Number(d), cmd: c.slice(0, 120), argv: c.split(' ') });
  }
  return out;
}
const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Runs `timeout [flags] <seconds> <cmd>` against a hanging claude and returns the claude processes still alive 6 s later (they are killed
 * by pid afterwards). tool: path of the timeout binary. deaf: the claude double ignores SIGTERM.
 * The rail must actually start the double before the outer timeout fires. Author now spends about 4s
 * on the Fleet-Task and CN gates, so 3s killed the rail first and the cleanup case proved nothing.
 */
function orphanRun(tool, flags, kind, deaf, legacy, forkExtra) {
  const fx = makeFixture({ aliases: [{ alias: 'a' }] });
  if (legacy) fs.rmSync(fx.regFile); // no registry: the rail keeps its pre-G37 seeded path
  const marker = `G37-MARK-${process.pid}-${Date.now()}`;
  try {
    fx.shim.setControl({ default: { exit: 0, stdout: '{}\n', hangMs: 60000 } });
    const started = path.join(fx.root, 'started');
    // The shim answers at once when it can reach an ambient credential (the legacy seeded path hands it one), so the legacy
    // comparison uses a plain hanging claude double that records its start; `deaf` also ignores SIGTERM.
    // forkExtra (negative control only): the double also starts a detached second claude-named process that outlives it.
    const forkSrc = forkExtra ? "if (process.argv[2] !== 'grandchild') require('child_process').spawn(process.argv[0], [process.argv[1], 'grandchild'], { detached: true, stdio: 'ignore' }).unref();\n" : '';
    if (deaf || legacy || forkExtra) fs.writeFileSync(path.join(fx.shim.binDir, 'claude'), `#!/usr/bin/env node\n${forkSrc}require('fs').appendFileSync(${JSON.stringify(started)}, 'x');\n${deaf ? "process.on('SIGTERM', () => {});" : ''}setInterval(() => {}, 1000);\n`, { mode: 0o755 });
    const pre = path.join(fx.root, 'pre.js');
    fs.writeFileSync(pre, PRELOAD_SRC);
    const env = Object.assign({}, fx.env, { NODE_OPTIONS: `--require ${pre}`, G37_TEST_REAL_HOME: fx.realHome, AUTOPILOT_SETTLE_MS: '0', DISPATCH_QUIET: '1', AUTOPILOT_DISPATCH_RUNS_DIR: path.join(fx.root, 'runs') });
    fs.mkdirSync(env.AUTOPILOT_DISPATCH_RUNS_DIR, { recursive: true });
    delete env.AUTOPILOT_SESSION_ID;
    if (legacy) { // the seeded path needs a (fake) credentials file in the config dir it copies from
      const cfg = path.join(fx.root, 'realcfg');
      fs.mkdirSync(cfg, { recursive: true });
      // The login-copy expiry gate (lib/login-copy.js) refuses a claudeAiOauth file with no readable
      // expiresAt, so the fake carries one a few days out; otherwise the rail refuses pre-spawn and the
      // claude double never starts (the case proves nothing).
      fs.writeFileSync(path.join(cfg, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'FAKE-stub', expiresAt: Date.now() + 3 * 86400 * 1000 } }));
      env.CLAUDE_CONFIG_DIR = cfg;
    }
    let cmd;
    if (kind === 'run') cmd = [process.execPath, path.join(REPO, 'scripts', 'claude-account.js'), 'run', '--purpose', 't', '--', 'claude', '-p', marker];
    else if (kind === 'author') {
      const prompt = path.join(fx.root, 'prompt.txt');
      fs.writeFileSync(prompt, 'Return a small JSON object.\n');
      cmd = ['bash', path.join(REPO, 'scripts', 'dispatch-author.sh'), '--runner', 'claude-native', '--model', 'claude-fable-5', '--prompt-file', prompt, '--bin', path.join(fx.shim.binDir, 'claude'), '--timeout', '120s'];
    } else {
      const diff = path.join(fx.root, 'd.diff');
      fs.writeFileSync(diff, 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-x\n+y\n');
      cmd = ['bash', path.join(REPO, 'scripts', 'dispatch-review.sh'), '--runner', 'claude-native', '--model', 'haiku', '--diff-file', diff, '--bin', path.join(fx.shim.binDir, 'claude'), '--timeout', '120s'];
    }
    const t0 = Date.now();
    const r = spawnSync(tool, [...flags, '12', ...cmd], { env, encoding: 'utf8', timeout: 30000, killSignal: 'SIGKILL', stdio: 'ignore' });
    assert.ok(Date.now() - t0 < 29000, 'the outer timeout did not return (the wrapper never exited)');
    // the claude double was really started (a registry-present run) before the signal
    assert.ok(fx.shim.calls().length >= 1 || fs.existsSync(started), 'the claude double was never started: the case proves nothing');
    let alive = claudeChildren(marker, fx.shim.binDir);
    for (let i = 0; i < 12 && alive.length; i++) { sleepMs(500); alive = claudeChildren(marker, fx.shim.binDir); }
    for (const x of alive) { try { process.kill(x.pid, 'SIGKILL'); } catch (_) { /* gone */ } }
    const bin = path.join(fx.shim.binDir, 'claude');
    // real = the claude binary itself (the process that spends quota): argv[0] or argv[1] (shebang exec) is the claude path;
    // the claude-account.js wrapper only carries that path further down its own argv.
    const real = alive.filter((x) => x.argv.slice(0, 2).includes(bin));
    return { rc: r.status, alive, real };
  } finally {
    // an assertion above may have thrown before the survivor sweep: sweep again, by the marker this run put on its claude argv
    try { for (const x of claudeChildren(marker, fx.shim.binDir)) { try { process.kill(x.pid, 'SIGKILL'); } catch (_) { /* gone */ } } } catch (_) { /* listing failed: nothing to sweep */ }
    fx.cleanup();
  }
}

const HAVE_GNU = fs.existsSync('/usr/bin/gnutimeout');
const TIMEOUTS = [['host timeout', 'timeout']].concat(HAVE_GNU ? [['GNU timeout', '/usr/bin/gnutimeout']] : []);
// The host `timeout` is uutils 0.8.0 (memory host-timeout-is-uutils): it signals only the child it started, not the process
// group, so a claude grandchild survives a KILL of its parent. GNU timeout signals the group. Both are exercised.
for (const [label, tool] of TIMEOUTS) {
  test(`grandchild cleanup (${label}): claude-account.js run, SIGTERM -> the claude child does not survive`, () => {
    const r = orphanRun(tool, ['-s', 'TERM'], 'run', false);
    assert.deepStrictEqual(r.alive, [], `rc=${r.rc} left ${JSON.stringify(r.alive)}`);
  });
}
test('grandchild cleanup (GNU timeout): claude-account.js run, SIGKILL and TERM-then-KILL with a claude that ignores TERM -> nothing survives', { skip: !HAVE_GNU }, () => {
  assert.deepStrictEqual(orphanRun('/usr/bin/gnutimeout', ['-s', 'KILL'], 'run', false).alive, []);
  assert.deepStrictEqual(orphanRun('/usr/bin/gnutimeout', ['-k', '1', '-s', 'TERM'], 'run', true).alive, []);
});
// Fixed in claude-account.js (installSignalForwarding / TERM_GRACE_MS / setpriv --pdeathsig KILL; see claude-account-signals.test.js):
//  (a) TERM is forwarded to the child and escalates to SIGKILL; with the host (uutils) timeout `-k 1` and a claude that
//      ignores TERM, the claude child must still die (the wrapper is KILLed by timeout, the kernel kills the child);
//  (b) SIGKILL of the wrapper itself (uutils signals only its direct child): the child dies with it via pdeathsig;
//      both need setpriv and are skipped where it is missing.
//  (c) dispatch-review.sh TERM leaves orphans, but that is PRE-G37 behaviour (the rail does not trap INT/TERM,
//      dispatch-review.sh:1094; the legacy path leaks the same way). The assertion is "the account path is no worse than legacy".
const HAS_SETPRIV = ['/usr/bin/setpriv', '/bin/setpriv'].some((f) => fs.existsSync(f));
const NO_SETPRIV = HAS_SETPRIV ? false : 'no setpriv --pdeathsig on this platform';
test('grandchild cleanup (host timeout): run, TERM-then-KILL with a claude that ignores TERM -> nothing survives', { skip: NO_SETPRIV }, () => {
  const r = orphanRun('timeout', ['-k', '1', '-s', 'TERM'], 'run', true);
  assert.deepStrictEqual(r.alive, [], `rc=${r.rc} left ${JSON.stringify(r.alive)}`);
});
test('grandchild cleanup (host timeout): run, plain TERM (no -k) with a claude that ignores TERM -> the wrapper escalates to SIGKILL itself', () => {
  // no outer KILL and no pdeathsig help here: only the wrapper's own TERM_GRACE_MS escalation can end the child
  const r = orphanRun('timeout', ['-s', 'TERM'], 'run', true);
  assert.deepStrictEqual(r.alive, [], `rc=${r.rc} left ${JSON.stringify(r.alive)}`);
});
test('grandchild cleanup (host timeout): run, SIGKILL of claude-account.js -> the child dies with it', { skip: NO_SETPRIV }, () => {
  const r = orphanRun('timeout', ['-s', 'KILL'], 'run', false);
  assert.deepStrictEqual(r.alive, [], `rc=${r.rc} left ${JSON.stringify(r.alive)}`);
});
// dispatch-review.sh under a registry, SIGTERM. The comparison counts only the real claude processes (the ones that spend quota):
// account-path claude survivors <= legacy-path claude survivors. RESIDUAL RISK, not asserted: the claude-account.js wrapper itself
// is one extra surviving process on the account path, because dispatch-review.sh traps no TERM (pre-G37, listed as a follow-up);
// it holds no quota and exits when its claude child ends.
for (const [label, tool] of TIMEOUTS) {
  test(`grandchild cleanup (${label}): dispatch-review.sh under a registry, SIGTERM - no more real claude processes than the legacy path`, () => {
    const legacy = orphanRun(tool, ['-s', 'TERM'], 'review', false, true);
    const account = orphanRun(tool, ['-s', 'TERM'], 'review', false, false);
    assert.ok(account.real.length <= legacy.real.length,
      `account path left more claude processes than legacy (legacy ${legacy.real.length}, account ${JSON.stringify(account.real)})`);
  });
  test(`grandchild cleanup (${label}): dispatch-author.sh under a registry, SIGTERM - no more real claude processes than the legacy path`, () => {
    const legacy = orphanRun(tool, ['-s', 'TERM'], 'author', false, true);
    const account = orphanRun(tool, ['-s', 'TERM'], 'author', false, false);
    assert.ok(account.real.length <= legacy.real.length,
      `author account path left more claude processes than legacy (legacy ${legacy.real.length}, account ${JSON.stringify(account.real)})`);
  });
  test(`grandchild cleanup (${label}) negative control: an extra surviving claude on the account path turns the comparison red`, () => {
    const legacy = orphanRun(tool, ['-s', 'TERM'], 'review', false, true);
    const account = orphanRun(tool, ['-s', 'TERM'], 'review', false, false, true);
    assert.ok(account.real.length > legacy.real.length, `the control was not caught (legacy ${legacy.real.length}, account ${account.real.length})`);
  });
}

// ---------------------------------------------------------------- 4b: SIGTERM aimed at the rail itself (BL-0420)
// orphanRun above signals through an outer `timeout`. These cases send TERM straight to the rail process (no outer timeout) while
// the claude double is running, wait for the rail to end, and count the claude doubles that are still alive. Four rail arms that
// had no such case: dispatch-review.sh cc-shim, dispatch-author.sh cc-shim, dispatch-hetero.sh claude-native (account path and
// legacy seeded path). The double is always the test's own fake claude (the sentinel PATH is on top of the shim bin dir).
// fork: negative control, the double also starts a detached second claude-named process that outlives any signal to the rail.
function termRun(arm, fork, deaf) {
  const fx = makeFixture({ aliases: [{ alias: 'a' }] });
  const legacy = arm === 'hetero-legacy';
  if (legacy) fs.rmSync(fx.regFile);
  try {
    const started = path.join(fx.root, 'started');
    const forkSrc = fork ? "if (process.argv[2] !== 'grandchild') require('child_process').spawn(process.argv[0], [process.argv[1], 'grandchild'], { detached: true, stdio: 'ignore' }).unref();\n" : '';
    fs.writeFileSync(path.join(fx.shim.binDir, 'claude'), `#!/usr/bin/env node\nrequire('fs').appendFileSync(${JSON.stringify(started)}, 'x');\n${forkSrc}${deaf ? "process.on('SIGTERM', () => {});" : ''}setInterval(() => {}, 1000);\n`, { mode: 0o755 });
    const pre = path.join(fx.root, 'pre.js');
    fs.writeFileSync(pre, PRELOAD_SRC);
    const env = Object.assign({}, fx.env, { AUTOPILOT_TEST_CN_GATE_OFF: '1', NODE_OPTIONS: `--require ${pre}`, G37_TEST_REAL_HOME: fx.realHome, AUTOPILOT_SETTLE_MS: '0', DISPATCH_QUIET: '1', AUTOPILOT_DISPATCH_RUNS_DIR: path.join(fx.root, 'runs'), AUTOPILOT_TICKET_LOCK_DIR: path.join(fx.root, 'ticket-locks') });
    fs.mkdirSync(env.AUTOPILOT_DISPATCH_RUNS_DIR, { recursive: true });
    for (const k of ['AUTOPILOT_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'CHILD_SESSION_ID']) delete env[k];
    const marker = path.join(fx.shim.binDir, 'claude');
    let cmd; let cwd = REPO;
    if (arm === 'review-ccshim') {
      const diff = path.join(fx.root, 'd.diff');
      fs.writeFileSync(diff, 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-x\n+y\n');
      Object.assign(env, { AUTOPILOT_ENDPOINT_PREPROBE: 'off', AUTOPILOT_ENDPOINT_TT_URL: 'http://127.0.0.1:9/anthropic', AUTOPILOT_ENDPOINT_TT_TOKEN: 'FAKE-token-ccshim' });
      cmd = ['bash', path.join(REPO, 'scripts', 'dispatch-review.sh'), '--runner', 'cc-shim', '--endpoint', 'tt', '--model', 'haiku', '--diff-file', diff, '--bin', marker, '--timeout', '120s'];
    } else if (arm === 'author-ccshim') {
      const prompt = path.join(fx.root, 'prompt.txt');
      fs.writeFileSync(prompt, 'Return a small JSON object.\n');
      Object.assign(env, { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9/anthropic', ANTHROPIC_AUTH_TOKEN: 'FAKE-token-ccshim' });
      cmd = ['bash', path.join(REPO, 'scripts', 'dispatch-author.sh'), '--runner', 'cc-shim', '--model', 'MiniMax-M3', '--prompt-file', prompt, '--bin', marker, '--timeout', '120s'];
    } else {
      const gitq = (a) => spawnSync('git', ['-c', 'user.email=fixture', '-c', 'user.name=t', ...a], { cwd: cwd, stdio: 'ignore' });
      cwd = path.join(fx.root, 'repo');
      fs.mkdirSync(cwd);
      gitq(['init', '-q', '-b', 'develop']);
      fs.writeFileSync(path.join(cwd, 'a.txt'), 'x\n');
      gitq(['add', '-A']);
      gitq(['commit', '-q', '-m', 'base']);
      const prompt = path.join(fx.root, 'prompt.txt');
      fs.writeFileSync(prompt, 'do work\n');
      const fleetStub = path.join(fx.root, 'fleet-stub'); fs.writeFileSync(fleetStub, '#!/bin/sh\necho \'{"status":"open"}\'\n', { mode: 0o755 });
      Object.assign(env, { AUTOPILOT_FLEET_TASK: '01M8F07XTZQTASV1TWZYKN9P3D', FLEET_BIN: fleetStub, AUTOPILOT_CONFIG_FILE: fx.configFile, AUTOPILOT_DISPATCH_RUNS_DIR: path.join(fx.root, 'runs'), GIT_CONFIG_NOSYSTEM: '1' });
      fs.mkdirSync(env.AUTOPILOT_DISPATCH_RUNS_DIR, { recursive: true });
      spawnSync('node', [path.join(REPO, 'scripts', 'run-approval.js'), 'confirm-claude-native'], { env, stdio: 'ignore' });
      // claude-native prechecks the fixture must satisfy (see FAKE_BWRAP above): a working bwrap on PATH,
      // and a worktree placement the fast-root guard accepts — with the fixture HOME under /tmp,
      // scripts/resolve-repo-placement.js:98 exits 3 when /fast/<user> is writable; 'off' keeps the
      // worktree inside the fixture repo.
      fs.writeFileSync(path.join(fx.shim.binDir, 'bwrap'), FAKE_BWRAP, { mode: 0o755 });
      env.AUTOPILOT_FAST_ROOT = 'off';
      // the legacy seeded path seeds the child's config from the seat's pool dir (seed-claude-config.js
      // --check behind scripts/dispatch-hetero.sh:11199); a token seat skips the source file entirely
      // (scripts/lib/seed-claude-config.js:223) so no real login is ever read
      if (legacy) env.CLAUDE_CODE_OAUTH_TOKEN = 'FAKE-token-term-legacy';
      cmd = ['bash', path.join(REPO, 'scripts', 'dispatch-hetero.sh'), '--runner', 'claude-native', '--model', 'claude-sonnet-4-6', '--prompt-file', prompt,
        '--context-window', 'off', '--branch', 'feat/term-' + Math.random().toString(36).slice(2, 8)];
    }
    const child = spawn(cmd[0], cmd.slice(1), { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let exited = false; let rc = null; let outTxt = '';
    child.stdout.on('data', (d) => { outTxt += d; }); child.stderr.on('data', (d) => { outTxt += d; });
    child.on('exit', (c, s) => { exited = true; rc = c === null ? s : c; });
    const waitFor = (pred, ms) => { const t0 = Date.now(); return new Promise((res) => { const iv = setInterval(() => { if (pred() || Date.now() - t0 > ms) { clearInterval(iv); res(pred()); } }, 100); }); };
    return (async () => {
      const up = await waitFor(() => fs.existsSync(started) || exited, 40000);
      assert.ok(up && fs.existsSync(started), `the claude double was never started (rail exited=${exited} rc=${rc}): the case proves nothing; output: ${outTxt.slice(0, 600)}`);
      child.kill('SIGTERM');
      await waitFor(() => exited, 20000);
      const railExited = exited;
      let alive = claudeChildren(marker, fx.shim.binDir);
      for (let i = 0; i < 12 && alive.length; i++) { await waitFor(() => false, 500); alive = claudeChildren(marker, fx.shim.binDir); }
      for (const x of alive) { try { process.kill(x.pid, 'SIGKILL'); } catch (_) { /* gone */ } }
      if (!railExited) child.kill('SIGKILL');
      const real = alive.filter((x) => x.argv.slice(0, 2).includes(marker));
      return { railExited, rc, alive, real, out: outTxt };
    })().finally(() => fx.cleanup());
  } catch (e) { fx.cleanup(); throw e; }
}

const TERM_ARMS = [
  ['review-ccshim', 'dispatch-review.sh cc-shim'],
  ['author-ccshim', 'dispatch-author.sh cc-shim'],
  ['hetero-account', 'dispatch-hetero.sh claude-native, account path'],
  ['hetero-legacy', 'dispatch-hetero.sh claude-native, legacy seeded path'],
];
for (const [arm, label] of TERM_ARMS) {
  test(`rail TERM (${label}): SIGTERM to the rail leaves no claude process behind`, { timeout: 120000 }, async () => {
    const r = await termRun(arm, false, false);
    assert.ok(r.railExited, 'the rail did not end after TERM');
    assert.deepStrictEqual(r.real, [], `rail rc=${r.rc} left ${JSON.stringify(r.alive.map((x) => ({ pid: x.pid, a: x.argv.slice(0, 3) })))} real=${r.real.length} out=${r.out.slice(0, 400)}`);
  });
  // dispatch-author.sh runs the claude double under lib/idle-watch.js, which tracks and kills every descendant on TERM, detached ones
  // included: the rail itself reaps the forked survivor, so this control cannot turn red for that arm (the case above still guards it).
  const ctlSkip = arm === 'author-ccshim' ? 'idle-watch.js reaps detached descendants on TERM, the survivor control cannot be observed' : false;
  test(`rail TERM (${label}) negative control: a surviving claude-named process turns the check red`, { timeout: 120000, skip: ctlSkip }, async () => {
    const r = await termRun(arm, true, false);
    assert.ok(r.alive.length > 0, 'the control was not caught: a detached claude survivor was not counted');
  });
}

// BL-0420 fix: the cc-shim claude line is now backgrounded and waited on; its exit code must still reach CCSHIM_RC / RUNNER_EXIT unchanged.
// The double exits 0, exits 3, or hangs past a 2s --timeout (timeout's 124, or 137 after the author kill grace remap).
function exitRun(arm, mode) {
  const fx = makeFixture({ aliases: [{ alias: 'a' }] });
  try {
    const body = mode === 'ok' ? "process.stdout.write('hello\\n');" : mode === 'fail' ? 'process.exit(3);' : 'setInterval(() => {}, 1000);';
    fs.writeFileSync(path.join(fx.shim.binDir, 'claude'), `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
    const marker = path.join(fx.shim.binDir, 'claude');
    const env = Object.assign({}, fx.env, { AUTOPILOT_TEST_CN_GATE_OFF: '1', AUTOPILOT_SETTLE_MS: '0', DISPATCH_QUIET: '1', AUTOPILOT_DISPATCH_RUNS_DIR: path.join(fx.root, 'runs'), AUTOPILOT_ENDPOINT_PREPROBE: 'off', AUTOPILOT_ENDPOINT_TT_URL: 'http://127.0.0.1:9/anthropic', AUTOPILOT_ENDPOINT_TT_TOKEN: 'FAKE-token-ccshim', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9/anthropic', ANTHROPIC_AUTH_TOKEN: 'FAKE-token-ccshim' });
    fs.mkdirSync(env.AUTOPILOT_DISPATCH_RUNS_DIR, { recursive: true });
    for (const k of ['AUTOPILOT_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'CHILD_SESSION_ID']) delete env[k];
    const tmo = mode === 'hang' ? '2s' : '60s';
    let cmd;
    if (arm === 'review') {
      const diff = path.join(fx.root, 'd.diff');
      fs.writeFileSync(diff, 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-x\n+y\n');
      cmd = ['bash', path.join(REPO, 'scripts', 'dispatch-review.sh'), '--runner', 'cc-shim', '--endpoint', 'tt', '--model', 'haiku', '--diff-file', diff, '--bin', marker, '--timeout', tmo];
    } else {
      const prompt = path.join(fx.root, 'prompt.txt');
      fs.writeFileSync(prompt, 'Return a small JSON object.\n');
      cmd = ['bash', path.join(REPO, 'scripts', 'dispatch-author.sh'), '--runner', 'cc-shim', '--model', 'MiniMax-M3', '--prompt-file', prompt, '--bin', marker, '--timeout', tmo];
    }
    const r = spawnSync(cmd[0], cmd.slice(1), { cwd: REPO, env, encoding: 'utf8', timeout: 90000, stdio: ['ignore', 'pipe', 'pipe'] });
    return { rc: r.status, out: (r.stdout || '') + (r.stderr || '') };
  } finally { fx.cleanup(); }
}
for (const arm of ['review', 'author']) {
  test(`cc-shim exit code (${arm}): a claude that exits 0 is not reported as a non-zero exit`, { timeout: 120000 }, () => {
    const r = exitRun(arm, 'ok');
    assert.ok(!/exited non-zero|runner (failed|exited)|rc=\d+/.test(r.out.replace(/rc=0/g, '')), `rc=0 case reported a failure: ${r.out.slice(0, 500)}`);
  });
  test(`cc-shim exit code (${arm}): a claude that exits 3 reports exit 3`, { timeout: 120000 }, () => {
    const r = exitRun(arm, 'fail');
    assert.ok(/(rc=|exit[ _]code"?[:= ]+|exit(ed)? )3\b/.test(r.out), `exit 3 was not carried through: ${r.out.slice(0, 500)}`);
  });
  test(`cc-shim exit code (${arm}): a claude past --timeout reports 124 (or 137)`, { timeout: 120000 }, () => {
    const r = exitRun(arm, 'hang');
    assert.ok(/(rc=|exit[ _]code"?[:= ]+|exit(ed)? )(124|137)\b/.test(r.out), `timeout code was not carried through: ${r.out.slice(0, 500)}`);
  });
}

// ---------------------------------------------------------------- 5: test / registry isolation

const SUITE_FOR_ISOLATION = 'hooks/tests/agy-remaining-stdin.test.sh'; // a short real suite that runs a wired caller

function brokenRegistryDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'g37-iso-'));
  const acc = path.join(d, 'acc');
  fs.mkdirSync(acc, { mode: 0o700 });
  fs.chmodSync(acc, 0o700);
  fs.writeFileSync(path.join(acc, 'registry.json'), JSON.stringify({ schema: 'autopilot.accounts/1', accounts: [{ alias: 'a', enabled: true, priority: 1 }] }), { mode: 0o644 });
  fs.chmodSync(path.join(acc, 'registry.json'), 0o644); // not 0600: the registry is broken on purpose
  return { d, acc };
}
function runIsolationSuite(extraEnv) {
  const { d, acc } = brokenRegistryDir();
  try {
    const env = Object.assign({}, process.env, { AUTOPILOT_ACCOUNTS_DIR: acc, ENGINE_CAPABILITY_DIR: path.join(d, 'cap'), AUTOPILOT_STRIKE_WRITER: 'off' }, extraEnv);
    delete env.AUTOPILOT_SESSION_ID;
    return spawnSync('bash', [path.join(REPO, SUITE_FOR_ISOLATION)], { cwd: REPO, env, encoding: 'utf8', timeout: 300000, stdio: ['ignore', 'pipe', 'pipe'] });
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
}

function runLibProbe(probe, env) {
  // The probe lives in the system temp dir, not the source tree: the isolation
  // entry carries a repo-external entry script into the namespace as a single
  // read-only file, so the probe no longer needs to sit inside the repo.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'account-rails-probe-'));
  const script = path.join(dir, 'probe.sh');
  try {
    fs.writeFileSync(script, `${probe}\n`);
    return spawnSync('bash', [script, REPO], { env, encoding: 'utf8' });
  } finally {
    fs.unlinkSync(script);
    fs.rmdirSync(dir);
  }
}

test('isolation: hooks/tests/lib.sh replaces the caller\'s registry dir with one that does not exist', () => {
  const probe = [
    // Entry first with stdout open: when isolation engages, the whole probe
    // is re-executed inside this source, so the inner run's stdout (the
    // assertions below read it) only survives if this line does not redirect.
    // Only the lib.sh source that follows suppresses its own noise (>&2 keeps
    // the KEEP=1 warning readable on stderr).
    '. "$1/hooks/tests/isolate-entry.sh"',
    '. "$1/hooks/tests/lib.sh" >&2',
    'printf "%s\\n" "$AUTOPILOT_ACCOUNTS_DIR"',
    'if [ -e "$AUTOPILOT_ACCOUNTS_DIR" ]; then echo EXISTS; else echo MISSING; fi',
    'case "$AUTOPILOT_ACCOUNTS_DIR" in "$TEST_TMP"/*) echo UNDER_TEST_TMP ;; esac',
  ].join('\n');
  const { d, acc } = brokenRegistryDir();
  try {
    const r = runLibProbe(probe, Object.assign({}, process.env, { AUTOPILOT_ACCOUNTS_DIR: acc }));
    const lines = r.stdout.trim().split('\n');
    assert.ok(!lines[0].startsWith(acc), `the caller's registry dir leaked through: ${lines[0]}`);
    assert.ok(lines.includes('MISSING') && lines.includes('UNDER_TEST_TMP'), r.stdout + r.stderr);
    // KEEP=1 is the only way to keep the caller's value
    const k = runLibProbe(probe, Object.assign({}, process.env, { AUTOPILOT_ACCOUNTS_DIR: acc, AUTOPILOT_TEST_KEEP_ACCOUNTS_DIR: '1' }));
    assert.strictEqual(k.stdout.split('\n')[0], acc);
    // 417c1248: the KEEP=1 warning is printed readable (a '\'' pasted into a double-quoted echo comes out literally)
    assert.match(k.stderr, /WARNING: AUTOPILOT_TEST_KEEP_ACCOUNTS_DIR=1: the caller's AUTOPILOT_ACCOUNTS_DIR is kept; a wired claude caller may read the operator's REAL account registry \(WARNING\)/);
    assert.ok(!k.stderr.includes("'\\''"), 'the warning carries a literal quote-escape');
    for (const f of ['hooks/tests/lib.sh', 'hooks/tests/run.sh']) {
      const w = read(f).split('\n').filter((l) => /echo "WARNING: AUTOPILOT_TEST_KEEP_ACCOUNTS_DIR/.test(l));
      assert.ok(w.length === 1 && !w[0].includes("'\\''"), `${f}: the KEEP warning line has a literal quote-escape or is missing`);
    }
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('isolation negative control: a broken registry reaches a real suite only when the isolation is off', { timeout: 300000 }, () => {
  const isolated = runIsolationSuite({});
  assert.strictEqual(isolated.status, 0, `with the isolation on the suite must ignore the registry:\n${(isolated.stdout || '').split('\n').slice(-15).join('\n')}`);
  const kept = runIsolationSuite({ AUTOPILOT_TEST_KEEP_ACCOUNTS_DIR: '1' });
  assert.notStrictEqual(kept.status, 0, 'with the isolation off the broken registry should break the suite (it did not: the case proves nothing)');
});

test('isolation: run.sh, lib.sh and affected-suites.js really replace the caller\'s registry dir; with the pin line deleted it leaks', () => {
  const CALLER = '/caller/real-accounts';
  for (const rel of ['hooks/tests/run.sh', 'hooks/tests/lib.sh']) {
    const lines = read(rel).split('\n');
    const i = lines.findIndex((l) => /^if \[ "\$\{AUTOPILOT_TEST_KEEP_ACCOUNTS_DIR:-\}" != 1 \]; then export AUTOPILOT_ACCOUNTS_DIR=/.test(l));
    assert.ok(i >= 0, `${rel}: the pin line is gone`);
    const val = (stmt) => spawnSync('bash', ['-c', `TEST_TMP=/t/x; ${stmt}; printf %s "$AUTOPILOT_ACCOUNTS_DIR"`], { env: { PATH: process.env.PATH, AUTOPILOT_ACCOUNTS_DIR: CALLER }, encoding: 'utf8' }).stdout;
    assert.notStrictEqual(val(lines[i]), CALLER, `${rel}: the pin line did not replace the caller's dir`);
    assert.strictEqual(val(':'), CALLER, `${rel}: with the pin line deleted the caller's dir should leak (it did not: the case proves nothing)`);
  }
  const jl = read('scripts/affected-suites.js').split('\n');
  const j = jl.findIndex((l) => /KEEP_ACCOUNTS_DIR !== '1'\) process\.env\.AUTOPILOT_ACCOUNTS_DIR\s*=/.test(l));
  assert.ok(j >= 0, 'scripts/affected-suites.js: the pin line is gone');
  const jval = (stmt) => {
    const env = { AUTOPILOT_ACCOUNTS_DIR: CALLER };
    new Function('process', 'os', 'path', stmt)({ env, pid: 1 }, os, path);
    return env.AUTOPILOT_ACCOUNTS_DIR;
  };
  assert.notStrictEqual(jval(jl[j]), CALLER);
  assert.strictEqual(jval(''), CALLER);
  // AUTOPILOT_TEST_KEEP_ACCOUNTS_DIR=1 keeps the caller's value and says so on stderr (b15b20ed)
  const kept = runLibProbe('. "$1/hooks/tests/isolate-entry.sh"; . "$1/hooks/tests/lib.sh" >&2; printf %s "$AUTOPILOT_ACCOUNTS_DIR"', { PATH: process.env.PATH, HOME: '/nonexistent/account-rails-probe', AUTOPILOT_ACCOUNTS_DIR: CALLER, AUTOPILOT_TEST_KEEP_ACCOUNTS_DIR: '1' });
  assert.strictEqual(kept.stdout.split('\n')[0], CALLER);
  assert.match(kept.stderr, /AUTOPILOT_TEST_KEEP_ACCOUNTS_DIR=1.*real|WARNING.*AUTOPILOT_TEST_KEEP_ACCOUNTS_DIR/);
});

test('isolation: a suite that mentions a wired caller either reaches hooks/tests/lib.sh (directly or via a hooks/tests/lib prelude) or never runs the rail', () => {
  const names = railSites.filter((s) => !s.file.startsWith('evals/') && !s.file.startsWith('scripts/lib/')).map((s) => path.basename(s.file));
  // Covered = the registry stays isolated when the suite is run by hand: it names lib.sh itself,
  // pins AUTOPILOT_ACCOUNTS_DIR itself, or sources a shared prelude under hooks/tests/lib/ that
  // itself sources lib.sh (the prelude does the pinning on the suite's behalf). A suite with no
  // source statements at all never pulls rail code into a process; it counts as covered only
  // while it also never invokes a wired caller outside comments and assignments (static guards).
  const covered = (t) => {
    if (/lib\.sh/.test(t) || /AUTOPILOT_ACCOUNTS_DIR/.test(t)) return true;
    const srcLines = t.match(/^\s*\.\s+.*(?:hooks\/tests\/)?(lib\/[A-Za-z0-9._/-]+\.sh)/gm) || [];
    if (srcLines.length > 0) {
      return srcLines.some((line) => {
        const rel = line.match(/(?:hooks\/tests\/)?(lib\/[A-Za-z0-9._/-]+\.sh)/)[1];
        try { return /lib\.sh/.test(read(`hooks/tests/${rel}`)); } catch { return false; }
      });
    }
    const runsACaller = t.split('\n').some((l) => {
      if (/^\s*#/.test(l) || /^\s*[A-Za-z_][A-Za-z0-9_]*=/.test(l)) return false;
      return names.some((n) => l.includes(n));
    });
    return !runsACaller;
  };
  const looseOf = (entries) => entries
    .filter((e) => names.some((n) => e.t.includes(n)) && !covered(e.t))
    .map((e) => e.name);
  const suites = fs.readdirSync(path.join(REPO, 'hooks', 'tests'))
    .filter((f) => f.endsWith('.test.sh'))
    .map((f) => ({ name: f, t: read(`hooks/tests/${f}`) }));
  assert.deepStrictEqual(looseOf(suites), [], 'these suites can reach the operator\'s real account registry when run by hand');
  // Negative control: a suite that mentions a wired caller, sources nothing and RUNS the caller
  // must be flagged, or the empty list above proves nothing.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'g37-isolation-negctl-'));
  try {
    const fakeCaller = names[0];
    const fakeSite = railSites.find((s) => path.basename(s.file) === fakeCaller).file;
    const fakeFile = path.join(root, 'zz-fake-uncovered.test.sh');
    fs.writeFileSync(fakeFile, [
      '#!/usr/bin/env bash',
      `# drives ${fakeCaller} by hand, no isolation anywhere`,
      `bash "$(dirname "$0")/../../${fakeSite}" --seat x`,
    ].join('\n'));
    const flagged = looseOf([{ name: 'zz-fake-uncovered.test.sh', t: fs.readFileSync(fakeFile, 'utf8') }]);
    assert.deepStrictEqual(flagged, ['zz-fake-uncovered.test.sh'], 'the check should flag a suite that runs a wired caller without any isolation (it did not: the case proves nothing)');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
