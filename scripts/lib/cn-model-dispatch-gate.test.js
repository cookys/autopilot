'use strict';
require('./test-git-env'); // fixture repos must not run the account's global git config
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const gate = require('./cn-model-dispatch-gate');
const { normalizeOriginSlug } = gate;
const legacy = require('./fixtures/cn-gate-legacy.js');

const clean = 'Brief-Class: clean-sandbox\nTask: Compose a cheerful summary.\nInputs: Public observations.\nOutput: A short overview.\nLimits: Keep it concise.\n';
function fixture(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cn-gate-test-'));
  try {
    const runtime = fs.mkdtempSync('/dev/shm/cn-gate-test-');
    try {
      const repo = path.join(root, 'repo'), sandbox = path.join(root, 'sandbox');
      fs.mkdirSync(repo); fs.mkdirSync(sandbox);
      execFileSync('git', ['init', '-q', repo]);
      fs.writeFileSync(path.join(repo, 'source.js'), 'const peculiar = alpha beta gamma delta epsilon zeta eta theta iota kappa lambda;\n');
      execFileSync('git', ['-C', repo, 'add', 'source.js']);
      const brief = path.join(sandbox, 'brief');
      const opts = { runner: 'kimi', endpoint: 'https://api.moonshot.cn/v1', tier: 'T0', cwd: sandbox, files: [brief], sourceRepo: repo, env: { XDG_RUNTIME_DIR: runtime } };
      const check = (text, overrides = {}) => { fs.writeFileSync(brief, text); return gate.check({ ...opts, ...overrides }); };
      fn({ root, runtime, repo, sandbox, brief, opts, check });
    } finally { fs.rmSync(runtime, { recursive: true, force: true }); }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
test('(a) clean template is allowed', () => fixture(({ check }) => {
  assert.equal(check(clean).allowed, true);
}));
// The frozen fixture lives one directory below its original inventory; redirect
// only its inventory reads so that the original decision logic remains intact.
function legacyCheck(opts) {
  const read = fs.readFileSync;
  fs.readFileSync = function (file, ...args) {
    if (typeof file === 'string' && path.dirname(file) === path.join(__dirname, 'fixtures') && ['cloud-operators.json', 'local-sandbox-endpoints.json', 'leak-guard-hosts.example.json'].includes(path.basename(file))) file = path.join(__dirname, path.basename(file));
    return read.call(this, file, ...args);
  };
  try { return legacy.check(opts); } finally { fs.readFileSync = read; }
}
const functionLines = Array.from({ length: 20 }, (_, i) => `value_${i} = calculate_unique_${i}(alpha_${i}, beta_${i}, gamma_${i});`).join('\n');
const withInputs = (s) => clean.replace('Inputs: Public observations.', `Inputs: Public observations.\n${s}`);
test('(b) legacy permits copied function and oversized block; new layers reject', () => fixture(({ repo, brief, opts, check }) => {
  fs.writeFileSync(path.join(repo, 'source.js'), functionLines);
  const copied = withInputs(functionLines);
  assert.equal(check(copied).cls, 'restricted_operator_brief_shingle');
  assert.equal(legacyCheck(opts).allowed, true);
  const block = withInputs('```\n' + Array.from({ length: 50 }, (_, i) => `line_${i}`).join('\n') + '\n```');
  assert.equal(check(block).cls, 'restricted_operator_brief_template');
  assert.equal(legacyCheck(opts).allowed, true);
}));
test('(c) template fields, fences, indentation and paths', () => fixture(({ check }) => {
  const bad = [
    clean.replace('Inputs: Public observations.\n', ''),
    clean.replace('Inputs:', 'Task: Duplicate\nInputs:'),
    clean.replace('Inputs: Public observations.', 'Inputs:'),
    clean.replace('Inputs: Public observations.\nOutput: A short overview.', 'Output: A short overview.\nInputs: Public observations.'),
    withInputs('```\n' + Array(41).fill('item').join('\n')),
    withInputs('~~~\n' + Array(41).fill('item').join('\n') + '\n~~~'),
    withInputs(Array(41).fill('    item').join('\n')),
    ...['a/b.js', './x', '~/x', 'path:12'].map(p => withInputs(p)),
  ];
  for (const text of bad) assert.equal(check(text).cls, 'restricted_operator_brief_template', text);
  assert.equal(check(withInputs(Array(20).fill('    item').join('\n'))).allowed, true);
}));
test('(d) source, runtime, field limits, cache and large sources', () => fixture(({ root, runtime, repo, check }) => {
  for (const override of [{ sourceRepo: undefined }, { sourceRepo: '' }, { sourceRepo: root }, { sourceRepos: [repo, repo] }])
    assert.equal(check(clean, override).cls, 'restricted_operator_shingle_source_missing');
  assert.equal(check(clean, { env: {} }).cls, 'restricted_operator_shingle_unavailable');
  for (const field of ['Output', 'Limits']) {
    assert.equal(check(clean.replace(`${field}:`, `${field}: ./secret`)).cls, 'restricted_operator_brief_template');
    assert.equal(check(clean.replace(`${field}:`, `${field}: ${'x'.repeat(2050)}`)).cls, 'restricted_operator_brief_template');
  }
  fs.writeFileSync(path.join(repo, 'source.js'), functionLines);
  fs.writeFileSync(path.join(repo, 'second.js'), functionLines);
  execFileSync('git', ['-C', repo, 'add', 'second.js']);
  assert.equal(check(withInputs(functionLines)).cls, 'restricted_operator_brief_shingle');
  const cache = path.join(runtime, 'autopilot', 'cn-shingle');
  for (const file of fs.readdirSync(cache)) fs.writeFileSync(path.join(cache, file), 'truncated');
  assert.equal(check(withInputs(functionLines)).cls, 'restricted_operator_brief_shingle');
  assert.equal(check(clean).allowed, true);
  fs.writeFileSync(path.join(repo, 'source.js'), 'other unique source words alpha bravo charlie delta echo foxtrot golf hotel');
  fs.writeFileSync(path.join(repo, 'second.js'), 'different unique source words alpha bravo charlie delta echo foxtrot golf hotel');
  fs.writeFileSync(path.join(repo, 'large.js'), 'padding '.repeat(140000) + '\n' + functionLines);
  assert.equal(check(withInputs(functionLines)).cls, 'restricted_operator_brief_shingle');
  // Permission-denied reads cannot be reliably induced when the test runs as root.
}));
test('(e) a common isolated eight-token sentence does not block', () => fixture(({ repo, check }) => {
  const common = 'bright birds gather near quiet gardens during spring';
  for (let i = 0; i < 21; i++) fs.writeFileSync(path.join(repo, `common${i}.txt`), `${common}\nunique${i} extra words for distinct source windows here\n`);
  assert.equal(check(withInputs(common)).allowed, true);
}));
test('(f) raw loopback no longer exempts kimi/minimax; non-restricted operator bypasses both layers; Kimi remains paused', () => {
  const poison = { runner: 'kimi', cwd: '/nonexistent', files: ['/nonexistent'], sourceRepo: '/nonexistent', env: {} };
  // Review 01M9CMG9C1: a raw loopback URL is not 'local' for moonshot/minimax (a tunnel can reach the cloud);
  // only a name in local-sandbox-endpoints.json counts.
  for (const u of ['http://127.0.0.1:1234', 'http://localhost:1', 'http://[::1]:1']) {
    assert.equal(gate.check({ ...poison, endpoint: u }).allowed, false, u);
    assert.equal(gate.check({ ...poison, runner: 'minimax', endpoint: u }).allowed, false, 'minimax ' + u);
  }
  assert.equal(gate.check({ ...poison, endpoint: 'https://openrouter.ai/api' }).allowed, true);
  assert.equal(require('./kimi-local-stop').isStopped({}), true);
  // Kimi pause is a separate exported guard, not a path inside check().
});
test('(g) refusal output contains neither brief nor source path', () => fixture(({ repo, check }) => {
  fs.writeFileSync(path.join(repo, 'source.js'), functionLines);
  const brief = withInputs(functionLines), result = check(brief);
  assert.equal(result.cls, 'restricted_operator_brief_shingle');
  assert.ok(!result.line.includes(brief));
  assert.ok(!result.line.includes(functionLines.split('\n')[0]));
  assert.ok(!result.line.includes(repo));
}));
test('(h) working tree content, punctuation and Chinese comments are detected', () => fixture(({ repo, check }) => {
  const tracked = path.join(repo, 'source.js');
  fs.writeFileSync(tracked, functionLines);
  assert.equal(check(withInputs(functionLines)).cls, 'restricted_operator_brief_shingle');
  fs.writeFileSync(tracked, 'const unrelated = one two three four five six seven eight nine ten;\n');
  fs.writeFileSync(path.join(repo, 'untracked.js'), functionLines);
  assert.equal(check(withInputs(functionLines)).cls, 'restricted_operator_brief_shingle');
  assert.equal(check(withInputs(functionLines.replace(/[=(),;]/g, ' '))).cls, 'restricted_operator_brief_shingle');
  const chinese = '這是一段私有註解用來描述特殊資料處理流程以及驗證結果';
  fs.writeFileSync(path.join(repo, 'untracked.js'), `// ${chinese}\n`);
  assert.equal(check(withInputs(chinese)).cls, 'restricted_operator_brief_shingle');
}));
test('(h2) repeated function, extra header text and contaminated git environment', () => fixture(({ repo, opts, check }) => {
  for (let i = 0; i < 21; i++) fs.writeFileSync(path.join(repo, `copy${i}.js`), functionLines);
  const copied = withInputs(functionLines);
  assert.equal(check(copied).cls, 'restricted_operator_brief_shingle');
  assert.equal(legacyCheck(opts).allowed, true);
  assert.equal(check(clean.replace('Brief-Class: clean-sandbox\n', 'Brief-Class: clean-sandbox\nextra\n')).cls, 'restricted_operator_brief_template');
  const keys = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY'];
  const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  try {
    for (const key of keys) process.env[key] = '/nonexistent';
    assert.equal(check(copied).cls, 'restricted_operator_brief_shingle');
  } finally {
    for (const key of keys) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
  }
}));

// PM ruling 01M8JPXD5Y: the dispatch path refuses the same three host-fact classes as the direct-CLI hook.
// Fake facts are assembled at run time so this file holds no address, key path or serial.
test('(i) internal address, key path and host serial each block a restricted-operator brief; a clean one passes', () => fixture(({ check }) => {
  const facts = [
    ['ssh to ' + ['10', '20', '30', '40'].join('.')],
    ['key at ' + ['', 'home', 'seat', '.ssh', 'id_ed25519'].join('/')],
    ['Serial Number: ' + 'ABC' + '1234567'],
  ];
  assert.equal(check(withInputs('split the module in two')).allowed, true);
  for (const [fact] of facts) assert.equal(check(withInputs(fact)).allowed, false, 'a brief carrying a host fact must be refused');
}));
const CASE_ID = 'C3_contradictory_primary_artifacts-t0-c0';
const B64 = 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo0MTIzNDU2Nzg5';
test('(j) a whole-string harness case id skips the base64 rule; real base64 and case id plus payload do not (PM 01M8YNKNRS)', () => fixture(({ check }) => {
  assert.equal(check(withInputs(`{"case_id":"${CASE_ID}"}`)).allowed, true, 'a whole quoted case id is a label');
  assert.equal(check(withInputs(`{"blob":"${B64}"}`)).cls, 'restricted_operator_brief_scan', 'real base64 is still refused');
  assert.equal(check(withInputs(`{"case_id":"${CASE_ID}","blob":"${B64}"}`)).cls, 'restricted_operator_brief_scan', 'base64 next to a case id is still refused');
  assert.equal(check(withInputs(`{"case_id":"${CASE_ID}${B64}"}`)).cls, 'restricted_operator_brief_scan', 'a case-id lookalike with a payload appended is refused');
  assert.equal(check(withInputs(`{"case_id":"x${CASE_ID}"}`)).cls, 'restricted_operator_brief_scan', 'a prefix before the case id is refused');
}));
test('normalizeOriginSlug accepts scp host:owner/repo without user@ and still rejects file/local paths', () => {
  assert.equal(normalizeOriginSlug('host-alias:cookys/autopilot.git'), 'cookys/autopilot');
  assert.equal(normalizeOriginSlug('github-autopilot:cookys/fleet.git'), 'cookys/fleet');
  assert.equal(normalizeOriginSlug(['git', 'github-autopilot:cookys/autopilot.git'].join('@')), 'cookys/autopilot');
  assert.equal(normalizeOriginSlug('https://github.com/cookys/autopilot.git'), 'cookys/autopilot');
  assert.equal(normalizeOriginSlug('file:///tmp/cookys/autopilot.git'), '');
  assert.equal(normalizeOriginSlug('/tmp/cookys/autopilot.git'), '');
  assert.equal(normalizeOriginSlug('cookys/autopilot'), '');
});
test('(k) a placeholder source repo is taken only with the exam flag (PM 01M8YNKNRS)', () => fixture(({ root, check }) => {
  const ph = path.join(root, 'placeholder'); fs.mkdirSync(ph); execFileSync('git', ['init', '-q', ph]);
  fs.writeFileSync(path.join(ph, 'a.txt'), 'synthetic exam placeholder with a few distinct words only here\n');
  fs.writeFileSync(path.join(ph, '.cn-gate-placeholder-source'), 'placeholder\n');
  execFileSync('git', ['-C', ph, 'add', 'a.txt', '.cn-gate-placeholder-source']);
  assert.equal(check(clean, { sourceRepo: ph }).cls, 'restricted_operator_placeholder_source', 'no exam flag: a placeholder source is refused');
  assert.equal(check(clean, { sourceRepo: ph, exam: false }).cls, 'restricted_operator_placeholder_source');
  assert.equal(check(clean, { sourceRepo: ph, exam: 'true' }).cls, 'restricted_operator_placeholder_source', 'only the boolean true counts');
  assert.equal(check(clean, { sourceRepo: ph, exam: true }).allowed, true, 'exam flag: the placeholder is taken');
  assert.equal(check(clean, { exam: true }).allowed, true, 'a real source is unaffected by the flag');
}));
// 01MADDVVQ2YC0F4RJGKK11Z9QA: an explicit --endpoint must stand on its own — it may not borrow the
// model-derived operator to reach the private-code exception. This test pins the five outcomes: an
// unlisted URL and an unregistered name refuse as restricted_operator_unknown_endpoint, no endpoint
// keeps the previous fallback behaviour, and a listed vendor endpoint stays refused even under
// --runner opencode. The pool doc (config/fleet.model-pool.example.json) is served from a sandbox
// AUTOPILOT_HOME; AUTOPILOT_FLEET_BIN=false keeps the feed read from ever running.
// The cwd must sit outside every git work tree, or the vendor case lands on the repo_allowlist
// branch instead of the operator refusal this test observes. os.tmpdir() alone is not enough when
// the suite runs inside a checkout (TMPDIR pointing into it): a fresh dir there inherits the
// checkout's allowlisted origin. Probe it, and when the probe lands inside a repo fall back to
// /dev/shm, the tmpfs every fixture already uses for its runtime dir — no work tree above it.
const OC_KIMI_MODEL = 'opencode-go/kimi-k3';
const OC_CLEAN = 'Brief-Class: clean-sandbox\nTask: Add a pure function that adds two integers.\nInputs: None.\nOutput: One file.\nLimits: None.\n';
function nonRepoDir() {
  for (const base of [os.tmpdir(), '/dev/shm']) {
    let dir;
    try { dir = fs.mkdtempSync(path.join(base, 'cn-gate-cwd-')); } catch { continue; }
    if (!gate.repoRootOf(dir)) return dir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
  throw new Error('cn-gate: no writable directory outside a git work tree');
}
test('(l) a caller-supplied endpoint that the inventory cannot resolve cannot borrow the model-derived operator for the private-code exception (01MADDVVQ2YC0F4RJGKK11Z9QA)', () => fixture(({ runtime, check }) => {
  const pool = fs.mkdtempSync(path.join(os.tmpdir(), 'cn-gate-pool-'));
  const cwd = nonRepoDir();
  try {
    fs.copyFileSync(path.join(__dirname, '..', '..', 'config', 'fleet.model-pool.example.json'), path.join(pool, 'model-pool.cache.json'));
    // runner=opencode, model=opencode-go/kimi-k3, clean brief, no source repo: check() judges the
    // operator of the endpoint only. cwd is a sandbox with no git ancestor and no source repo is
    // declared, so the repo_allowlist branch cannot fire from an inherited checkout origin;
    // endpoint/tier are pinned empty so this test decides both itself and the fixture's defaults
    // cannot leak in.
    const base = { runner: 'opencode', model: OC_KIMI_MODEL, endpoint: '', tier: '', cwd, env: { XDG_RUNTIME_DIR: runtime, AUTOPILOT_HOME: pool, AUTOPILOT_FLEET_BIN: 'false' } };
    const run = (overrides) => check(OC_CLEAN, { ...base, ...overrides });
    const unlisted = run({ endpoint: 'https://unlisted-cn-proxy.example/v1' });
    assert.equal(unlisted.allowed, false);
    assert.equal(unlisted.cls, 'restricted_operator_unknown_endpoint', 'an explicit unlisted URL may not borrow the model-derived opencode operator');
    const mystery = run({ endpoint: 'mystery' });
    assert.equal(mystery.allowed, false);
    assert.equal(mystery.cls, 'restricted_operator_unknown_endpoint', 'an unregistered name is refused the same way');
    const bare = run({});
    assert.equal(bare.allowed, true, 'without an explicit endpoint the behaviour is unchanged');
    assert.equal(bare.cls, 'model_pool_private_code');
    const named = run({ endpoint: 'opencode' });
    assert.equal(named.allowed, true);
    assert.equal(named.cls, 'model_pool_private_code');
    const vendor = run({ endpoint: 'moonshot' });
    assert.equal(vendor.allowed, false, 'vendor-direct stays refused even with --runner opencode');
    assert.notEqual(vendor.cls, 'model_pool_private_code');
  } finally { fs.rmSync(pool, { recursive: true, force: true }); fs.rmSync(cwd, { recursive: true, force: true }); }
}));
// Fleet-Task 01MB0MQNVDX8DP426Y0H8AJ656: the repo-allowlist branch covers the subscribed
// CN families (minimax, moonshot) on fleet/autopilot origins; the brief scans still bite
// and a folder name never counts as the judgment. The gate reads the slug list from the
// same data file as the lane gate (cn-repo-allowlist-families.json via model-pool).
function originRepo(root, name, url) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  if (url) execFileSync('git', ['config', 'remote.origin.url', url], { cwd: dir });
  return dir;
}
function raEnv(sandbox, name) {
  const env = { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || '/dev/shm', AUTOPILOT_HOME: path.join(sandbox, `auto-${name}`), AUTOPILOT_FLEET_BIN: 'false' };
  fs.mkdirSync(env.AUTOPILOT_HOME, { recursive: true });
  return env;
}
test('(ra-mm) minimax and kimi on allowlisted origins are repo_allowlist; a worktree counts', () => fixture(({ root, sandbox }) => {
  const fleet = originRepo(root, 'fleet', 'github-autopilot:cookys/fleet.git');
  const auto = originRepo(root, 'autopilot', 'https://github.com/cookys/autopilot.git');
  const briefFile = path.join(sandbox, 'brief-ra');
  fs.writeFileSync(briefFile, OC_CLEAN);
  const env = raEnv(sandbox, 'ra');
  const run = (cwd, overrides) => gate.check({ runner: '', model: '', endpoint: '', cwd, files: [briefFile], env, ...overrides });
  const mm = run(fleet, { runner: 'cc-shim', model: 'minimax-m4', endpoint: 'minimax' });
  assert.equal(mm.allowed, true, JSON.stringify(mm));
  assert.equal(mm.cls, 'repo_allowlist');
  const kimi = run(auto, { runner: 'kimi', model: 'kimi-code/kimi-k3', endpoint: 'kimi' });
  assert.equal(kimi.allowed, true, JSON.stringify(kimi));
  assert.equal(kimi.cls, 'repo_allowlist');
  const omm = run(fleet, { runner: 'opencode', model: 'opencode-go/minimax-m4' });
  assert.equal(omm.allowed, true, JSON.stringify(omm));
  assert.equal(omm.cls, 'repo_allowlist');
  // A linked worktree of the fleet repo shares the repo origin.
  execFileSync('git', ['-C', fleet, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'base']);
  const wt = path.join(root, 'fleet-wt');
  execFileSync('git', ['-C', fleet, 'worktree', 'add', '-q', wt, '-b', 'wt-ra']);
  const wtm = run(wt, { runner: 'cc-shim', model: 'minimax-m4', endpoint: 'minimax' });
  assert.equal(wtm.allowed, true, JSON.stringify(wtm));
  assert.equal(wtm.cls, 'repo_allowlist');
}));
test('(ra-hostfact) an allowlisted repo with a host-fact brief stays blocked (outbound scans untouched)', () => fixture(({ root, sandbox }) => {
  const fleet = originRepo(root, 'fleet', 'github-autopilot:cookys/fleet.git');
  const bad = path.join(sandbox, 'bad-ra');
  // Assembled from octets so this file carries no literal IPv4 address. The brief content is
  // unchanged, so the gate's ipv4 finding (and this test's expectation) is unchanged.
  const ip = [10, 20, 30, 40].join('.');
  fs.writeFileSync(bad, `ssh to ${ip}\n`);
  const env = raEnv(sandbox, 'ra2');
  const got = gate.check({ runner: 'cc-shim', model: 'minimax-m4', endpoint: 'minimax', cwd: fleet, files: [bad], env });
  assert.equal(got.allowed, false);
  assert.equal(got.cls, 'restricted_operator_brief_scan');
}));
test('(ra-spoof) a folder named fleet with a foreign origin is not repo_allowlist', () => fixture(({ root, sandbox }) => {
  const spoof = originRepo(root, 'fleet', 'https://github.com/other/fleet.git');
  const briefFile = path.join(sandbox, 'brief-ra3');
  fs.writeFileSync(briefFile, OC_CLEAN);
  const env = raEnv(sandbox, 'ra3');
  const got = gate.check({ runner: 'cc-shim', model: 'minimax-m4', endpoint: 'minimax', cwd: spoof, files: [briefFile], env });
  assert.equal(got.allowed, false);
  assert.notEqual(got.cls, 'repo_allowlist');
}));
// Codex review round 3 (origin-multiple-urls): git fetches the FIRST origin URL while
// `git config --get remote.origin.url` returns the LAST. The judgment must follow the
// primary fetch URL (`git remote get-url origin`), so appending an allowlisted slug after
// a foreign URL does not open the repo — and an allowlisted first URL passes even when a
// foreign URL is appended.
test('(ra-multi-origin) the judgment follows the first (fetch) origin URL, not the last', () => fixture(({ root, sandbox }) => {
  const foreignFirst = originRepo(root, 'mixed-foreign-first', 'https://github.com/other/fleet.git');
  execFileSync('git', ['config', '--add', 'remote.origin.url', 'github-autopilot:cookys/fleet.git'], { cwd: foreignFirst });
  const allowFirst = originRepo(root, 'mixed-allow-first', 'github-autopilot:cookys/fleet.git');
  execFileSync('git', ['config', '--add', 'remote.origin.url', 'https://github.com/other/fleet.git'], { cwd: allowFirst });
  const briefFile = path.join(sandbox, 'brief-ra-multi');
  fs.writeFileSync(briefFile, OC_CLEAN);
  const env = raEnv(sandbox, 'ra-multi');
  const run = (cwd) => gate.check({ runner: 'cc-shim', model: 'minimax-m4', endpoint: 'minimax', cwd, files: [briefFile], env });
  const barred = run(foreignFirst);
  assert.equal(barred.allowed, false, 'a foreign fetch URL with an appended allowlisted slug must stay barred');
  assert.notEqual(barred.cls, 'repo_allowlist');
  const allowed = run(allowFirst);
  assert.equal(allowed.allowed, true, JSON.stringify(allowed));
  assert.equal(allowed.cls, 'repo_allowlist');
}));

// Legacy override (only repo_allowlist_families, no repo_allowlist_slugs key) falls back
// to model-pool for the slug list; an explicit empty array is kept as-is.
test('(ra-legacy-slugs) legacy override without slugs falls back to model-pool; explicit [] stays empty', () => fixture(({ root, sandbox }) => {
  const fleet = originRepo(root, 'fleet', 'github-autopilot:cookys/fleet.git');
  const briefFile = path.join(sandbox, 'brief-ra-legacy');
  fs.writeFileSync(briefFile, OC_CLEAN);
  const env = raEnv(sandbox, 'ra-legacy');

  // The override env var must be on process.env: originAllowlisted() builds its own
  // env from process.env, so a test-only env object is never seen by repoAllowlistSlugs().
  const savedOverride = process.env.AUTOPILOT_CN_REPO_ALLOWLIST_FAMILIES_FILE;
  try {
    // Case 1: legacy override JSON with only repo_allowlist_families (no slugs key).
    const legacyFile = path.join(sandbox, 'legacy-families.json');
    fs.writeFileSync(legacyFile, JSON.stringify({ repo_allowlist_families: ['minimax', 'moonshot'] }));
    process.env.AUTOPILOT_CN_REPO_ALLOWLIST_FAMILIES_FILE = legacyFile;

    // With fallback to model-pool, the slug list includes cookys/fleet, so the check passes.
    const legacyResult = gate.check({ runner: 'cc-shim', model: 'minimax-m4', endpoint: 'minimax', cwd: fleet, files: [briefFile], env });
    assert.equal(legacyResult.allowed, true, 'legacy override falls back to model-pool slugs');
    assert.equal(legacyResult.cls, 'repo_allowlist');

    // Case 2: override with explicit empty repo_allowlist_slugs: [] — no fallback, stays empty.
    const emptyFile = path.join(sandbox, 'empty-slugs.json');
    fs.writeFileSync(emptyFile, JSON.stringify({ repo_allowlist_families: ['minimax', 'moonshot'], repo_allowlist_slugs: [] }));
    process.env.AUTOPILOT_CN_REPO_ALLOWLIST_FAMILIES_FILE = emptyFile;

    const emptyResult = gate.check({ runner: 'cc-shim', model: 'minimax-m4', endpoint: 'minimax', cwd: fleet, files: [briefFile], env });
    assert.equal(emptyResult.allowed, false, 'explicit empty slug list is not overridden by fallback');
    assert.notEqual(emptyResult.cls, 'repo_allowlist');
  } finally {
    if (savedOverride === undefined) delete process.env.AUTOPILOT_CN_REPO_ALLOWLIST_FAMILIES_FILE;
    else process.env.AUTOPILOT_CN_REPO_ALLOWLIST_FAMILIES_FILE = savedOverride;
  }
}));

// Fleet-Task 01MB0MQNVDX8DP426Y0H8AJ656 (slug-policy-env): originAllowlisted() resolves
// slugs through the caller's policy environment (opts.env), not the git-subprocess env.
// These tests pass the override via opts.env only — process.env is never touched.
test('(ra-env-slugs) env-only override with empty slugs blocks allowlisted repo via opts.env', () => fixture(({ root, sandbox }) => {
  const fleet = originRepo(root, 'fleet', 'github-autopilot:cookys/fleet.git');
  const briefFile = path.join(sandbox, 'brief-ra-env-slugs');
  fs.writeFileSync(briefFile, OC_CLEAN);
  const env = raEnv(sandbox, 'ra-env-slugs');

  // Override file: families include minimax, but slugs is explicitly empty.
  const overrideFile = path.join(sandbox, 'env-empty-slugs.json');
  fs.writeFileSync(overrideFile, JSON.stringify({ repo_allowlist_families: ['minimax'], repo_allowlist_slugs: [] }));

  // Pass the override via opts.env only; process.env is NOT modified.
  const envWithOverride = { ...env, AUTOPILOT_CN_REPO_ALLOWLIST_FAMILIES_FILE: overrideFile };
  const result = gate.check({ runner: 'cc-shim', model: 'minimax-m4', endpoint: 'minimax', cwd: fleet, files: [briefFile], env: envWithOverride });
  assert.equal(result.allowed, false, 'env-only override with empty slugs blocks the repo');
  assert.notEqual(result.cls, 'repo_allowlist', 'must not reach the repo_allowlist branch');
}));

test('(ra-env-legacy) env-only override with families only falls back to model-pool slugs via opts.env', () => fixture(({ root, sandbox }) => {
  const fleet = originRepo(root, 'fleet', 'github-autopilot:cookys/fleet.git');
  const briefFile = path.join(sandbox, 'brief-ra-env-legacy');
  fs.writeFileSync(briefFile, OC_CLEAN);
  const env = raEnv(sandbox, 'ra-env-legacy');

  // Override file: families only, no slugs key — should fall back to model-pool.
  const overrideFile = path.join(sandbox, 'env-legacy-families.json');
  fs.writeFileSync(overrideFile, JSON.stringify({ repo_allowlist_families: ['minimax'] }));

  // Pass the override via opts.env only; process.env is NOT modified.
  const envWithOverride = { ...env, AUTOPILOT_CN_REPO_ALLOWLIST_FAMILIES_FILE: overrideFile };
  const result = gate.check({ runner: 'cc-shim', model: 'minimax-m4', endpoint: 'minimax', cwd: fleet, files: [briefFile], env: envWithOverride });
  assert.equal(result.allowed, true, 'env-only legacy override falls back to model-pool slugs');
  assert.equal(result.cls, 'repo_allowlist');
}));

// Fleet-Task 01MB5T3JKXD0ECQ6XB0R6RP4X1: the paced cloud fallback behind a gate refusal.
// pace-select puts every candidate seat through the gate's check(), the routing table's
// local implementer engines included. A local seat's real verdict follows the host's
// endpoint configuration, and the pace-select / dispatch suites switch the gate off
// (AUTOPILOT_TEST_CN_GATE_OFF=1), so the refusal cannot be produced through the gate there:
// the verdict for the local seats is injected at the gate's exported check() and the gate
// file itself is untouched. A seat on a roster local endpoint gets the refusal a local name
// that resolves to an external host really gets (or, for the control, the release a local
// name gets); every other seat is still judged by the real gate.
const PACE_NOW = new Date('2026-12-31T00:00:00Z');
const PACE_CLOUD_ROW = { pool: 'grok-cli', class: 'other', status: 'ok', stale: false, used_pct: 30, expected_pct: 40, hours_to_reset: 24, reset_at: '2027-01-01T00:00:00Z' };
// No live read may reach the selection: the quota observers, the brokers, the grok probe,
// the dispatch records and the model pool all get a path or a switch inside the fixture's
// own runtime dir.
function paceEnv(runtime) {
  return {
    HOME: path.join(runtime, 'pace-home'),
    AUTOPILOT_HOME: path.join(runtime, 'pace-home', '.autopilot'),
    AUTOPILOT_LIVE_DIR: path.join(runtime, 'pace-live'),
    AUTOPILOT_DISPATCH_RUNS_DIR: path.join(runtime, 'pace-runs'),
    AUTOPILOT_CURSOR_BROKER_SOCK: path.join(runtime, 'absent-cursor.sock'),
    AUTOPILOT_KIMI_BROKER_SOCK: path.join(runtime, 'absent-kimi.sock'),
    AUTOPILOT_CURSOR_BROKER_AUDIT: path.join(runtime, 'absent-cursor.tsv'),
    AUTOPILOT_KIMI_BROKER_AUDIT: path.join(runtime, 'absent-kimi.tsv'),
    AUTOPILOT_GROK_PROBE: 'off',
    AUTOPILOT_FLEET_BIN: 'false',
  };
}
// One implementer selection with the local seats' gate verdict pinned. The cloud side is a
// single pool (grok) so the pace row decides the pick; the local engines come from the real
// routing table, the way pace-select reads them.
function selectWithLocalVerdict({ pace, env, cwd, files, allowed }) {
  const roster = new Set(gate.localEndpoints().map((name) => name.toLowerCase()));
  const real = gate.check;
  const judged = [];
  gate.check = (opts = {}) => {
    const endpoint = String(opts.endpoint || '').toLowerCase();
    if (!roster.has(endpoint)) return real(opts);
    const family = gate.familyOf(opts.runner, opts.model, opts.endpoint);
    const cls = 'local_name_external_host';
    judged.push({ endpoint, family });
    return allowed ? { allowed: true, family } : { allowed: false, family, cls, line: gate.refusalLine(family, cls) };
  };
  try {
    const result = require('../pace-select').selectEngine({
      pace,
      pools: { 'grok-cli': { key: 'grok', runner: 'grok', model: 'grok-4.7' } },
      roles: { implementer: ['grok'], reviewer: ['grok'], author: ['grok'], priority: { implementer: ['grok'] } },
      role: 'implementer',
      checkEndpoint: () => true,
      paidSubs: { caps: new Map(), engines: new Map(), running: {}, refusals: new Map() },
      files,
      env,
      now: PACE_NOW,
      cwd,
    });
    return { result, judged };
  } finally {
    gate.check = real;
  }
}
function localEngineKeys() {
  const routing = require('./routing-table');
  return Object.values(routing.implementerEngines()).filter((e) => e && e.local === true).map((e) => e.key);
}
// With a pace reading the quota route never prefers a local engine, so this case pins the
// selection (the pace row's cloud seat, no local seat offered, every local seat put to the
// gate); the refusal's own effect is what the negative control below pins.
test('(pace-fallback) a local seat the gate bars never surfaces; the pace file hands the dispatch the cloud seat', () => fixture(({ root, runtime, sandbox, brief }) => {
  const paceFile = path.join(root, 'pace.v1.json');
  fs.writeFileSync(paceFile, JSON.stringify({ schema: 'capacity.pace/1', generated_at: '2026-12-31T00:00:00Z', rows: [PACE_CLOUD_ROW] }));
  const env = paceEnv(runtime);
  const read = require('../pace-select').readPaceFile(paceFile, env);
  assert.equal(read.ok, true, 'the dispatch carries a pace file');
  fs.writeFileSync(brief, 'Task: split the module in two\n');
  const { result, judged } = selectWithLocalVerdict({ pace: read.pace, env, cwd: sandbox, files: [brief], allowed: false });
  assert.ok(judged.length > 0, 'pace-select puts the local seats through the gate');
  assert.equal(result.engine, 'grok');
  assert.equal(result.runner, 'grok');
  assert.equal(result.model, 'grok-4.7');
  assert.equal(result.pool, 'grok-cli');
  assert.equal(result.reason, 'quota_score');
  const localKeys = localEngineKeys();
  assert.ok(localKeys.length > 0, 'the routing table has local implementer engines');
  const offered = [result.engine, ...result.candidates.map((c) => c.engine)];
  for (const key of localKeys) assert.ok(!offered.includes(key), `a barred local seat surfaced: ${key}`);
  const roster = new Set(gate.localEndpoints().map((name) => name.toLowerCase()));
  assert.ok(result.ranked_candidates.every((c) => !roster.has(String(c.endpoint || '').toLowerCase())), 'no local endpoint is ranked');
}));
test('(pace-fallback-neg) the same barred verdict without a pace file selects nothing (pace_unknown); only the released verdict falls back to a local seat', () => fixture(({ root, runtime, sandbox, brief }) => {
  const env = paceEnv(runtime);
  const missing = require('../pace-select').readPaceFile(path.join(root, 'absent-pace.json'), env);
  assert.equal(missing.ok, false);
  assert.equal(missing.status, 'missing');
  // What pace-select's main() hands selectEngine when the pace file is missing: an empty reading set.
  const noPace = { schema: 'capacity.pace/1', generated_at: null, rows: [] };
  fs.writeFileSync(brief, 'Task: split the module in two\n');
  const localKeys = localEngineKeys();
  const barred = selectWithLocalVerdict({ pace: noPace, env, cwd: sandbox, files: [brief], allowed: false });
  assert.ok(barred.judged.length > 0, 'the local seats were put to the gate');
  assert.equal(barred.result.engine, null, 'a barred local seat is never the fallback');
  assert.equal(barred.result.reason, 'pace_unknown', 'no pace reading: the rail keeps its existing default');
  for (const key of localKeys) assert.ok(!barred.result.candidates.some((c) => c.engine === key), `a barred local seat is listed: ${key}`);
  // Control: the same selection with the gate releasing the local seats still lands on one
  // (the existing local_fallback assertion), so the refusal above is what withholds it.
  const released = selectWithLocalVerdict({ pace: noPace, env, cwd: sandbox, files: [brief], allowed: true });
  assert.equal(released.result.reason, 'local_fallback');
  assert.ok(localKeys.includes(released.result.engine), `a local seat is expected, got ${released.result.engine}`);
}));
