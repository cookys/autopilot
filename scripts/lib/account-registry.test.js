#!/usr/bin/env node
'use strict';
// G37 P1 tests: N2 (token checks), N3 (alias grammar), N3b (--alias), N4 (credentials in config dir),
// N13 (registry file checks), N13b (probe error is not absence), N17 (realpath isolation).
// Tempdir only, FAKE- tokens, no real home, no network.

const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const R = require('./account-registry.js');
const { mkTestTmp } = require('./test-tmp');

const LIB = path.join(__dirname, 'account-registry.js');

function mk() {
  const root = mkTestTmp('acct-reg-');
  const home = path.join(root, 'fakehome');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  const dir = path.join(home, '.config', 'autopilot', 'accounts');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  return { root, home, dir };
}
function writeReg(f, accounts, extra) {
  const p = path.join(f.dir, 'registry.json');
  fs.writeFileSync(p, JSON.stringify(Object.assign({ schema: R.SCHEMA, accounts }, extra || {})), { mode: 0o600 });
  fs.chmodSync(p, 0o600);
  return p;
}
function mkAlias(f, alias, token) {
  const d = path.join(f.dir, alias);
  fs.mkdirSync(path.join(d, 'claude'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(d, 'home'), { recursive: true, mode: 0o700 });
  const t = path.join(d, 'token');
  fs.writeFileSync(t, token === undefined ? 'FAKE-token-' + alias : token, { mode: 0o600 });
  fs.chmodSync(t, 0o600);
  return d;
}
function good(f) {
  writeReg(f, [{ alias: 'main', enabled: true, priority: 10 }]);
  return mkAlias(f, 'main');
}
const opts = (f, extra) => Object.assign({ realHome: f.home, accountsDir: f.dir, env: {} }, extra || {});
function reason(fn) {
  try { fn(); } catch (e) { return e.reason || 'other:' + e.message; }
  return null;
}
const chk = (f, extra) => reason(() => R.checkRegistry(opts(f, extra)));

test('fixture ok; ENOENT registry means unconfigured', () => {
  const f = mk();
  assert.strictEqual(R.checkRegistry(opts(f)).configured, false);
  good(f);
  const r = R.checkRegistry(opts(f));
  assert.strictEqual(r.configured, true);
  assert.strictEqual(r.enabled[0].alias, 'main');
});

test('N2 token file checks', () => {
  const cases = [
    ['mode 0644', (f, d) => fs.chmodSync(path.join(d, 'token'), 0o644), 'token_mode_too_open'],
    ['symlink', (f, d) => { const t = path.join(d, 'token'); fs.unlinkSync(t); fs.writeFileSync(path.join(f.root, 'real'), 'FAKE-x', { mode: 0o600 }); fs.symlinkSync(path.join(f.root, 'real'), t); }, 'token_is_symlink'],
    ['whitespace', (f, d) => fs.writeFileSync(path.join(d, 'token'), 'FAKE a b'), 'token_whitespace'],
    ['empty', (f, d) => fs.writeFileSync(path.join(d, 'token'), ''), 'token_size_out_of_range'],
    ['newline only', (f, d) => fs.writeFileSync(path.join(d, 'token'), '\n'), 'token_empty'],
    ['too big', (f, d) => fs.writeFileSync(path.join(d, 'token'), 'F'.repeat(5000)), 'token_size_out_of_range'],
    ['missing', (f, d) => fs.unlinkSync(path.join(d, 'token')), 'token_missing'],
  ];
  for (const [name, mut, want] of cases) {
    const f = mk(); const d = good(f);
    mut(f, d);
    assert.strictEqual(chk(f), want, name);
  }
  // wrong owner via injected uid
  const f = mk(); good(f);
  assert.strictEqual(chk(f, { uid: process.getuid() + 1 }), 'registry_foreign_owner');
  // trailing newline accepted
  const g = mk(); const d = good(g);
  fs.writeFileSync(path.join(d, 'token'), 'FAKE-ok\n');
  assert.strictEqual(chk(g), null);
  // token content never appears in the error text
  const h = mk(); const hd = good(h);
  fs.writeFileSync(path.join(hd, 'token'), 'FAKE-SECRET a');
  try { R.checkRegistry(opts(h)); assert.fail(); } catch (e) { assert.ok(!/SECRET/.test(e.message)); }
});

test('N2 token owner check on token file alone', () => {
  // registry owner check runs first (1st fstat); bump the uid on the 2nd fstat (the token fd)
  const f = mk(); good(f);
  const real = fs.fstatSync;
  let n = 0;
  fs.fstatSync = (fd, ...a) => { const s = real(fd, ...a); n += 1; return n === 2 ? Object.assign(Object.create(Object.getPrototypeOf(s)), s, { uid: s.uid + 1 }) : s; };
  try { assert.strictEqual(chk(f), 'token_foreign_owner'); } finally { fs.fstatSync = real; }
});

test('N2b one broken enabled alias fails the whole check (never skipped)', () => {
  const f = mk();
  writeReg(f, [{ alias: 'a', enabled: true, priority: 1 }, { alias: 'b', enabled: true, priority: 2 }]);
  const da = mkAlias(f, 'a'); mkAlias(f, 'b');
  fs.chmodSync(path.join(da, 'token'), 0o644);
  assert.strictEqual(chk(f), 'token_mode_too_open');
  // a disabled broken alias is parked, not checked
  const g = mk();
  writeReg(g, [{ alias: 'a', enabled: false }, { alias: 'b', enabled: true }]);
  mkAlias(g, 'b');
  assert.strictEqual(chk(g), null);
});

test('N3 reserved/invalid alias', () => {
  const bad = ['Acct-1', 'acct-1a2b3c4d', 'codex-1a2b3c4d', 'a'.repeat(25), '../x', ''];
  for (const a of bad) {
    const f = mk(); writeReg(f, [{ alias: a, enabled: false }]);
    assert.ok(/^alias_(invalid|reserved)$/.test(chk(f)), 'rejects ' + JSON.stringify(a));
  }
  for (const a of ['acct-1a2b3c4', 'acct-1a2b3c4d5', 'a'.repeat(24)]) {
    const f = mk(); writeReg(f, [{ alias: a, enabled: false }]);
    assert.strictEqual(chk(f), null, 'accepts ' + a);
  }
  const f = mk(); writeReg(f, [{ alias: 'x', enabled: false }, { alias: 'x', enabled: false }]);
  assert.strictEqual(chk(f), 'alias_duplicate');
  // reserved applies to disabled rows too
  const g = mk(); writeReg(g, [{ alias: 'codex-1a2b3c4d', enabled: false }]);
  assert.strictEqual(chk(g), 'alias_reserved');
});

test('N3b --alias must be an enabled registered row, never a path', () => {
  const f = mk();
  writeReg(f, [{ alias: 'on', enabled: true }, { alias: 'off', enabled: false }]);
  mkAlias(f, 'on'); mkAlias(f, 'off'); mkAlias(f, 'ghost'); // ghost exists on disk, unregistered
  const reg = R.loadRegistry(opts(f));
  assert.strictEqual(R.requireAlias(reg, 'on').alias, 'on');
  assert.strictEqual(reason(() => R.requireAlias(reg, '../x')), 'alias_invalid');
  assert.strictEqual(reason(() => R.requireAlias(reg, 'off')), 'alias_disabled');
  assert.strictEqual(reason(() => R.requireAlias(reg, 'ghost')), 'alias_not_registered');
  assert.strictEqual(reason(() => R.requireAlias(reg, undefined)), 'alias_invalid');
});

test('N4 config dir with credentials', () => {
  const f = mk(); const d = good(f);
  fs.writeFileSync(path.join(d, 'claude', '.credentials.json'), '{"FAKE":1}');
  assert.strictEqual(chk(f), 'config_dir_has_credentials');
});

test('N13 registry file checks', () => {
  let f = mk(); good(f);
  fs.chmodSync(path.join(f.dir, 'registry.json'), 0o644);
  assert.strictEqual(chk(f), 'registry_mode_too_open');
  f = mk(); good(f);
  const p = path.join(f.dir, 'registry.json');
  fs.renameSync(p, path.join(f.root, 'r.json'));
  fs.symlinkSync(path.join(f.root, 'r.json'), p);
  assert.strictEqual(chk(f), 'registry_is_symlink');
  f = mk(); good(f);
  assert.strictEqual(chk(f, { uid: process.getuid() + 1 }), 'registry_foreign_owner');
  f = mk(); writeReg(f, [{ alias: 'a', enabled: false }], { extra: 1 });
  assert.strictEqual(chk(f), 'registry_unknown_key');
  f = mk(); writeReg(f, [{ alias: 'a', enabled: false, path: '/x' }]);
  assert.strictEqual(chk(f), 'registry_unknown_key');
  f = mk(); writeReg(f, [{ alias: 'a', enabled: 'yes' }]);
  assert.strictEqual(chk(f), 'enabled_not_boolean');
  f = mk(); writeReg(f, [], { schema: 'x' });
  fs.writeFileSync(path.join(f.dir, 'registry.json'), JSON.stringify({ schema: 'other', accounts: [] }), { mode: 0o600 });
  assert.strictEqual(chk(f), 'registry_schema_unsupported');
  f = mk(); fs.writeFileSync(path.join(f.dir, 'registry.json'), '{nope', { mode: 0o600 });
  assert.strictEqual(chk(f), 'registry_not_json');
  f = mk(); good(f); fs.chmodSync(f.dir, 0o755);
  assert.strictEqual(chk(f), 'accounts_dir_mode_too_open');
});

test('N13b probe error is not absence', { skip: process.getuid() === 0 }, () => {
  const f = mk(); good(f);
  fs.mkdirSync(path.join(f.home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(f.home, '.claude', '.credentials.json'), '{"FAKE":1}');
  fs.chmodSync(f.dir, 0o000);
  try {
    assert.strictEqual(chk(f), 'registry_probe_error');
  } finally { fs.chmodSync(f.dir, 0o700); }
  // dangling symlink registry
  const g = mk();
  fs.symlinkSync(path.join(g.root, 'nowhere'), path.join(g.dir, 'registry.json'));
  assert.strictEqual(chk(g), 'registry_is_symlink');
  // ELOOP-style: registry is a directory path component that is a file
  const h = mk();
  fs.writeFileSync(path.join(h.root, 'file'), 'x');
  assert.strictEqual(reason(() => R.loadRegistry(opts(h, { accountsDir: path.join(h.root, 'file') }))), 'registry_probe_error');
});

test('N17 realpath isolation', () => {
  // home symlinked to the fake real home
  let f = mk(); let d = good(f);
  fs.rmSync(path.join(d, 'home'), { recursive: true });
  fs.symlinkSync(f.home, path.join(d, 'home'));
  assert.strictEqual(chk(f), 'path_escapes_isolation');
  // home and claude symlinked to an unrelated outside dir
  for (const sub of ['home', 'claude']) {
    f = mk(); d = good(f);
    fs.mkdirSync(path.join(f.root, 'elsewhere'));
    fs.rmSync(path.join(d, sub), { recursive: true });
    fs.symlinkSync(path.join(f.root, 'elsewhere'), path.join(d, sub));
    assert.strictEqual(chk(f), 'path_escapes_isolation', sub);
  }
  // claude/ symlinked to fake ~/.claude
  f = mk(); d = good(f);
  fs.rmSync(path.join(d, 'claude'), { recursive: true });
  fs.symlinkSync(path.join(f.home, '.claude'), path.join(d, 'claude'));
  assert.strictEqual(chk(f), 'path_escapes_isolation');
  // alias dir itself symlinked
  f = mk(); good(f);
  fs.renameSync(path.join(f.dir, 'main'), path.join(f.root, 'moved'));
  fs.symlinkSync(path.join(f.root, 'moved'), path.join(f.dir, 'main'));
  assert.strictEqual(chk(f), 'path_escapes_isolation');
  // home/.claude/.credentials.json populated
  f = mk(); d = good(f);
  fs.mkdirSync(path.join(d, 'home', '.claude'));
  fs.writeFileSync(path.join(d, 'home', '.claude', '.credentials.json'), '{"FAKE":1}');
  assert.strictEqual(chk(f), 'path_escapes_isolation');
  // home/.claude is a link
  f = mk(); d = good(f);
  fs.symlinkSync(path.join(f.home, '.claude'), path.join(d, 'home', '.claude'));
  assert.strictEqual(chk(f), 'path_escapes_isolation');
  // accounts dir inside real ~/.claude is refused
  f = mk();
  const inner = path.join(f.home, '.claude', 'accts');
  fs.mkdirSync(inner, { recursive: true, mode: 0o700 });
  const f2 = { root: f.root, home: f.home, dir: inner };
  good(f2);
  assert.strictEqual(chk(f2), 'path_escapes_isolation');
  // passwd home injected as the alias home dir itself (home equals real home)
  f = mk(); d = good(f);
  assert.strictEqual(chk(f, { realHome: path.join(d, 'home') }), 'path_escapes_isolation');
  // plain accounts dir under the fake home passes
  f = mk(); good(f);
  assert.strictEqual(chk(f), null);
  // missing claude/ home/ are created 0700 (not tokens)
  f = mk(); d = good(f);
  fs.rmSync(path.join(d, 'home'), { recursive: true });
  assert.strictEqual(chk(f), null);
  assert.ok(fs.statSync(path.join(d, 'home')).isDirectory());
});

test('check never creates a token file', () => {
  const f = mk();
  writeReg(f, [{ alias: 'a', enabled: true }]);
  fs.mkdirSync(path.join(f.dir, 'a'), { mode: 0o700 });
  assert.strictEqual(chk(f), 'token_missing');
  assert.ok(!fs.existsSync(path.join(f.dir, 'a', 'token')));
});

test('CLI: check prints ok, list shows no secret, invalid exits 2', () => {
  const f = mk(); const d = good(f);
  fs.writeFileSync(path.join(d, 'token'), 'FAKE-CLI-SECRET');
  const env = { PATH: process.env.PATH, AUTOPILOT_ACCOUNTS_DIR: f.dir, HOME: f.home };
  let r = spawnSync(process.execPath, [LIB, 'check'], { env, encoding: 'utf8', input: '' });
  assert.strictEqual(r.stdout.trim(), 'ok');
  assert.strictEqual(r.status, 0);
  r = spawnSync(process.execPath, [LIB, 'list'], { env, encoding: 'utf8', input: '' });
  assert.ok(/^main\tenabled\t10/.test(r.stdout));
  assert.ok(!/SECRET/.test(r.stdout + r.stderr));
  fs.chmodSync(path.join(d, 'token'), 0o644);
  r = spawnSync(process.execPath, [LIB, 'check'], { env, encoding: 'utf8', input: '' });
  assert.strictEqual(r.status, 2);
  assert.ok(/token_mode_too_open/.test(r.stderr));
  assert.ok(!/SECRET/.test(r.stdout + r.stderr));
  const empty = mk();
  r = spawnSync(process.execPath, [LIB, 'check'], { env: Object.assign({}, env, { AUTOPILOT_ACCOUNTS_DIR: empty.dir }), encoding: 'utf8', input: '' });
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stdout.trim(), 'unconfigured');
});

// ---- round 2 ----
const SECRET = ['sk', 'ant', 'oat01', 'FAKEFAKEFAKEFAKEFAKE'].join('-');
function noEcho(text, label) {
  for (let i = 0; i + 8 <= SECRET.length; i++) assert.ok(!text.includes(SECRET.slice(i, i + 8)), label + ' leaked ' + SECRET.slice(i, i + 8));
}

test('A: unvalidated strings are never echoed (alias, key, --alias)', () => {
  const texts = [];
  let f = mk(); writeReg(f, [{ alias: SECRET, enabled: false }]);
  try { R.checkRegistry(opts(f)); assert.fail(); } catch (e) { assert.strictEqual(e.reason, 'alias_invalid'); texts.push(e.message); }
  f = mk(); writeReg(f, [{ alias: 'a', enabled: false, [SECRET]: 1 }]);
  try { R.checkRegistry(opts(f)); assert.fail(); } catch (e) { assert.strictEqual(e.reason, 'registry_unknown_key'); texts.push(e.message); }
  f = mk(); writeReg(f, [], { [SECRET]: 1 });
  try { R.checkRegistry(opts(f)); assert.fail(); } catch (e) { assert.strictEqual(e.reason, 'registry_unknown_key'); texts.push(e.message); }
  f = mk(); writeReg(f, [{ alias: 'a', enabled: false }]);
  const reg = R.loadRegistry(opts(f));
  try { R.requireAlias(reg, SECRET); assert.fail(); } catch (e) { assert.strictEqual(e.reason, 'alias_invalid'); texts.push(e.message); }
  for (const t of texts) noEcho(t, 'lib');
  // CLI stderr
  for (const body of [{ schema: R.SCHEMA, accounts: [{ alias: SECRET, enabled: false }] }, { schema: R.SCHEMA, accounts: [], [SECRET]: 1 }]) {
    const g = mk();
    fs.writeFileSync(path.join(g.dir, 'registry.json'), JSON.stringify(body), { mode: 0o600 });
    const r = spawnSync(process.execPath, [LIB, 'check'], { env: { PATH: process.env.PATH, AUTOPILOT_ACCOUNTS_DIR: g.dir, HOME: g.home }, encoding: 'utf8', input: '' });
    assert.strictEqual(r.status, 2);
    noEcho(r.stdout + r.stderr, 'cli');
  }
  // a validated alias may still be shown
  f = mk(); writeReg(f, [{ alias: 'ok', enabled: true }]); mkAlias(f, 'ok'); fs.chmodSync(path.join(f.dir, 'ok', 'token'), 0o644);
  try { R.checkRegistry(opts(f)); } catch (e) { assert.ok(e.message.startsWith('ok: ')); }
});

test('B: dash-only aliases are reserved (audit sentinel)', () => {
  for (const a of ['-', '--', '---']) {
    const f = mk(); writeReg(f, [{ alias: a, enabled: false }]);
    assert.strictEqual(chk(f), 'alias_reserved', a);
    const reg = { accounts: [{ alias: a, enabled: true }] };
    assert.strictEqual(reason(() => R.requireAlias(reg, a)), 'alias_reserved', 'requireAlias ' + a);
  }
  const f = mk(); writeReg(f, [{ alias: '-a', enabled: false }, { alias: 'a-', enabled: false }]);
  assert.strictEqual(chk(f), null);
});

test('C: credential probe failure is fail-closed', { skip: process.getuid() === 0 ? 'running as root: chmod 000 does not block access' : false }, () => {
  let f = mk(); let d = good(f);
  fs.mkdirSync(path.join(d, 'home', '.claude'));
  fs.chmodSync(path.join(d, 'home', '.claude'), 0o000);
  try { assert.strictEqual(chk(f), 'credentials_probe_error'); } finally { fs.chmodSync(path.join(d, 'home', '.claude'), 0o700); }
  f = mk(); d = good(f);
  fs.chmodSync(path.join(d, 'home'), 0o000);
  try { assert.strictEqual(chk(f), 'credentials_probe_error'); } finally { fs.chmodSync(path.join(d, 'home'), 0o700); }
  f = mk(); d = good(f);
  fs.chmodSync(path.join(d, 'claude'), 0o000);
  try { assert.strictEqual(chk(f), 'credentials_probe_error'); } finally { fs.chmodSync(path.join(d, 'claude'), 0o700); }
});

test('C: credentials entry that is an unreadable directory counts as present', () => {
  const f = mk(); const d = good(f);
  const c = path.join(d, 'claude', '.credentials.json');
  fs.mkdirSync(c);
  if (process.getuid() !== 0) fs.chmodSync(c, 0o000);
  try { assert.strictEqual(chk(f), 'config_dir_has_credentials'); } finally { fs.chmodSync(c, 0o700); }
});

test('D: swap to a symlink between check and open is refused (token and registry)', () => {
  let f = mk(); let d = good(f);
  fs.writeFileSync(path.join(f.root, 'other'), 'FAKE-other', { mode: 0o600 });
  const swap = (target) => (file, what) => {
    if (file === target) { fs.unlinkSync(file); fs.symlinkSync(path.join(f.root, 'other'), file); }
  };
  assert.strictEqual(chk(f, { beforeOpen: swap(path.join(d, 'token')) }), 'token_is_symlink');
  f = mk(); d = good(f);
  fs.copyFileSync(path.join(f.dir, 'registry.json'), path.join(f.root, 'other'));
  assert.strictEqual(chk(f, { beforeOpen: swap(path.join(f.dir, 'registry.json')) }), 'registry_is_symlink');
});

// ---- round 3 ----
test('1: FIFO at token / registry path is refused promptly (no open hang)', () => {
  const script = `
    const fs=require('fs'),path=require('path'),os=require('os'),cp=require('child_process');
    const R=require(${JSON.stringify(LIB)});
    const which=process.argv[1];
    const root=process.argv[2];
    const home=path.join(root,'h');fs.mkdirSync(path.join(home,'.claude'),{recursive:true});
    const dir=path.join(root,'accts');fs.mkdirSync(dir,{mode:0o700});
    const reg=path.join(dir,'registry.json');
    if(which==='registry'){cp.execFileSync('mkfifo',[reg]);}
    else{fs.writeFileSync(reg,JSON.stringify({schema:R.SCHEMA,accounts:[{alias:'a',enabled:true}]}),{mode:0o600});
      for(const d of ['a','a/claude','a/home'])fs.mkdirSync(path.join(dir,d),{mode:0o700});
      cp.execFileSync('mkfifo',[path.join(dir,'a','token')]);}
    try{R.checkRegistry({realHome:home,accountsDir:dir,env:{}});console.log('NOERR');}catch(e){console.log(e.reason);}
  `;
  for (const [which, want] of [['token', 'token_not_regular_file'], ['registry', 'registry_not_regular_file']]) {
    const r = spawnSync(process.execPath, ['-e', script, which, mkTestTmp('acct-fifo-')], { encoding: 'utf8', timeout: 5000, input: '' });
    assert.strictEqual(r.error, undefined, which + ' hung (timeout)');
    assert.strictEqual(r.stdout.trim(), want, which);
  }
});

test('2: size cap holds when the file grows after fstat', () => {
  let f = mk(); let d = good(f);
  const grow = (target) => (file) => { if (file === target) fs.appendFileSync(file, 'F'.repeat(6000)); };
  assert.strictEqual(chk(f, { afterFstat: grow(path.join(d, 'token')) }), 'token_size_out_of_range');
  f = mk(); d = good(f);
  const regp = path.join(f.dir, 'registry.json');
  const big = (file) => { if (file === regp) fs.appendFileSync(file, ' '.repeat((1 << 20) + 10)); };
  assert.strictEqual(chk(f, { afterFstat: big }), 'registry_size_out_of_range');
});

test('3: no fingerprint of rejected strings in any output', () => {
  const texts = [];
  let f = mk(); writeReg(f, [{ alias: SECRET, enabled: false }]);
  try { R.checkRegistry(opts(f)); } catch (e) { texts.push(e.message); }
  f = mk(); writeReg(f, [{ alias: 'a', enabled: false, [SECRET]: 1 }]);
  try { R.checkRegistry(opts(f)); } catch (e) { texts.push(e.message); }
  f = mk(); writeReg(f, [], { [SECRET]: 1 });
  try { R.checkRegistry(opts(f)); } catch (e) { texts.push(e.message); }
  f = mk(); writeReg(f, [{ alias: 'a', enabled: false }]);
  try { R.requireAlias(R.loadRegistry(opts(f)), SECRET); } catch (e) { texts.push(e.message); }
  assert.strictEqual(texts.length, 4);
  for (const t of texts) {
    assert.ok(!/fp:/.test(t), t);
    assert.ok(!/\b[0-9a-f]{8}\b/.test(t), t);
    noEcho(t, 'msg');
  }
});

// --- org identity (alias = account + org): token-meta, label hygiene, duplicate org ------------------------------
const AT = '@'; // addresses are assembled so the leak guard sees none in this file
test('orgLabelProblem: plain labels pass; email-shaped, control and over-long labels are refused', () => {
  assert.strictEqual(R.orgLabelProblem('Acme Team'), null);
  assert.strictEqual(R.orgLabelProblem('個人訂閱'), null);
  assert.strictEqual(R.orgLabelProblem(`user${AT}example.invalid`), 'org_label_email_shaped');
  assert.strictEqual(R.orgLabelProblem(`user${AT}example.invalid's Organization`), 'org_label_email_shaped');
  assert.strictEqual(R.orgLabelProblem('a@b'), 'org_label_email_shaped');
  assert.strictEqual(R.orgLabelProblem(`bob${AT}corp.invalid`), 'org_label_email_shaped');
  assert.strictEqual(R.orgLabelProblem('x\ny'), 'org_label_control_chars');
  assert.strictEqual(R.orgLabelProblem(' padded'), 'org_label_untrimmed');
  assert.strictEqual(R.orgLabelProblem(''), 'org_label_length');
  assert.strictEqual(R.orgLabelProblem('x'.repeat(65)), 'org_label_length');
  assert.strictEqual(R.orgLabelProblem(42), 'org_label_length');
});

test('token-meta: write merges and keeps other keys, 0600, never an email key; read is tolerant', () => {
  const f = mk();
  mkAlias(f, 'main');
  assert.strictEqual(R.readTokenMeta(f.dir, 'main', opts(f)), null);
  R.writeTokenMeta(f.dir, 'main', { issued_at: '2026-11-05T00:00:00.000Z' });
  R.writeTokenMeta(f.dir, 'main', { org_id: 'FAKE-ORG-1', org_label: 'Acme' });
  const m = R.readTokenMeta(f.dir, 'main', opts(f));
  assert.deepStrictEqual(m, { issued_at: '2026-11-05T00:00:00.000Z', org_id: 'fake-org-1', org_label: 'Acme', schema: R.TOKEN_META_SCHEMA, alias: 'main' });
  assert.strictEqual(fs.statSync(path.join(f.dir, 'main', 'token-meta.json')).mode & 0o777, 0o600);
  fs.chmodSync(path.join(f.dir, 'main', 'token-meta.json'), 0o644);
  assert.strictEqual(R.readTokenMeta(f.dir, 'main', opts(f)), null, 'a loose-mode file is not trusted');
});

test('token-meta: a symlink at the meta path is refused', () => {
  const f = mk();
  mkAlias(f, 'main');
  fs.writeFileSync(path.join(f.root, 'decoy'), 'KEEP');
  fs.symlinkSync(path.join(f.root, 'decoy'), path.join(f.dir, 'main', 'token-meta.json'));
  assert.strictEqual(reason(() => R.writeTokenMeta(f.dir, 'main', { org_label: 'Acme' })), 'meta_is_symlink');
  assert.strictEqual(fs.readFileSync(path.join(f.root, 'decoy'), 'utf8'), 'KEEP');
});

test('findKeyHolder: same org + different member is not a holder; same key is; bad key shape finds nothing', () => {
  const f = mk();
  mkAlias(f, 'main'); mkAlias(f, 'spare');
  R.writeTokenMeta(f.dir, 'main', { org_id: 'FAKE-ORG-1', org_label: 'Acme', account_key: 'acct-0123abcd' });
  R.writeTokenMeta(f.dir, 'spare', { org_id: 'FAKE-ORG-1', org_label: 'Other', account_key: 'acct-89abcdef' });
  assert.strictEqual(R.findKeyHolder(f.dir, 'acct-0123abcd', 'spare'), 'main');
  assert.strictEqual(R.findKeyHolder(f.dir, 'acct-0123abcd', 'main'), null);
  assert.strictEqual(R.findKeyHolder(f.dir, 'acct-ffffffff', 'spare'), null);
  assert.strictEqual(R.findKeyHolder(f.dir, null, 'spare'), null);
  assert.strictEqual(R.findKeyHolder(f.dir, 'not-a-key', 'spare'), null);
});

test('findOrgOwner: names the other alias holding the org id; ignores itself and unknown ids', () => {
  const f = mk();
  mkAlias(f, 'main'); mkAlias(f, 'spare');
  R.writeTokenMeta(f.dir, 'main', { org_id: 'FAKE-ORG-1', org_label: 'Acme' });
  R.writeTokenMeta(f.dir, 'spare', { org_id: null, org_label: 'Other' });
  assert.strictEqual(R.findOrgOwner(f.dir, 'FAKE-ORG-1', 'spare'), 'main');
  assert.strictEqual(R.findOrgOwner(f.dir, 'FAKE-ORG-1', 'main'), null);
  assert.strictEqual(R.findOrgOwner(f.dir, 'FAKE-ORG-2', 'spare'), null);
  assert.strictEqual(R.findOrgOwner(path.join(f.root, 'nope'), 'FAKE-ORG-1', 'x'), null);
});

test('C: a pre-placed temp-file symlink is never followed (exclusive create, unpredictable name)', () => {
  const f = mk();
  mkAlias(f, 'main');
  fs.writeFileSync(path.join(f.root, 'victim'), 'KEEP', { mode: 0o644 });
  const metaFile = path.join(f.dir, 'main', 'token-meta.json');
  fs.symlinkSync(path.join(f.root, 'victim'), `${metaFile}.tmp-${process.pid}`); // the name the old code would use
  R.writeTokenMeta(f.dir, 'main', { org_label: 'Acme' });
  assert.strictEqual(fs.readFileSync(path.join(f.root, 'victim'), 'utf8'), 'KEEP');
  assert.strictEqual(fs.statSync(path.join(f.root, 'victim')).mode & 0o777, 0o644);
  assert.strictEqual(R.readTokenMeta(f.dir, 'main', opts(f)).org_label, 'Acme');
});

test('C: an unreadable existing token-meta is refused (meta_unreadable), never overwritten as empty', () => {
  const cases = {
    loose_mode: (file) => { fs.writeFileSync(file, '{"issued_at":"2026-11-05T00:00:00.000Z"}', { mode: 0o644 }); fs.chmodSync(file, 0o644); },
    too_big: (file) => { fs.writeFileSync(file, JSON.stringify({ issued_at: 'x'.repeat(5000) }), { mode: 0o600 }); },
    bad_json: (file) => { fs.writeFileSync(file, '{not json', { mode: 0o600 }); },
    not_object: (file) => { fs.writeFileSync(file, '[1]', { mode: 0o600 }); },
  };
  for (const [name, setup] of Object.entries(cases)) {
    const f = mk();
    mkAlias(f, 'main');
    const file = path.join(f.dir, 'main', 'token-meta.json');
    setup(file);
    const before = fs.readFileSync(file);
    assert.strictEqual(reason(() => R.writeTokenMeta(f.dir, 'main', { org_label: 'Acme' }, opts(f))), 'meta_unreadable', name);
    assert.ok(before.equals(fs.readFileSync(file)), `${name}: file unchanged`);
  }
});

test('E: org ids compare case-insensitively; a double quote is not allowed in a label', () => {
  const f = mk();
  mkAlias(f, 'main'); mkAlias(f, 'spare');
  R.writeTokenMeta(f.dir, 'main', { org_id: 'fake-org-1', org_label: 'Acme' });
  assert.strictEqual(R.findOrgOwner(f.dir, 'FAKE-ORG-1', 'spare'), 'main');
  R.writeTokenMeta(f.dir, 'spare', { org_id: 'FAKE-ORG-2', org_label: 'Other' }); // a legacy mixed-case record
  assert.strictEqual(R.findOrgOwner(f.dir, 'fake-org-2', 'main'), 'spare');
  assert.strictEqual(R.orgLabelProblem('Ac"me'), 'org_label_quote');
});
