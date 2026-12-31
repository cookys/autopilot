'use strict';
// runtime-paths.test.js -- trust rules of scripts/lib/runtime-paths.js (BL-0336 U1, plan F1/F6).
//
// Every fixture lives under a mktemp directory; nothing here touches /tmp/autopilot-dispatch-runs or chmods a
// real shared directory. "Owned by somebody else" cannot be made by switching uid, so the tests wrap the real fs:
// the wrapper reports a different uid/gid/mode for chosen paths through lstatSync/statSync (see `overlay`), and the
// module under test receives that wrapper as `deps.fs`. The module also accepts `deps.uid`, `deps.gid`, `deps.home`.
// RUNTIME_PATHS_MODULE points the same tests at a mutated copy (runtime-paths.neg.test.js: negative controls).

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const MODULE = process.env.RUNTIME_PATHS_MODULE || path.join(__dirname, 'runtime-paths.js');
const rp = require(MODULE);
const { mkTestTmp } = require('./test-tmp');
const ME = process.getuid();
const MYGID = process.getgid();
const OTHER = ME === 12345 ? 12346 : 12345;

function fixture() {
  const root = mkTestTmp('rtp-');
  fs.chmodSync(root, 0o700);
  return fs.realpathSync(root);
}

// fs wrapper: stat results of `over[path]` ({uid,gid,mode}) are reported instead of the real values; every
// mkdir/chmod is recorded in `calls`.
function overlay(over = {}) {
  const calls = { mkdir: [], chmod: [] };
  const patch = (p, st) => {
    const o = over[p];
    if (!o) return st;
    const view = Object.create(st);
    for (const k of Object.keys(o)) Object.defineProperty(view, k, { value: o[k] });
    return view;
  };
  const wrapped = Object.assign(Object.create(fs), {
    lstatSync: (p) => patch(p, fs.lstatSync(p)),
    statSync: (p) => patch(p, fs.statSync(p)),
    mkdirSync: (p, o) => { calls.mkdir.push(p); return fs.mkdirSync(p, o); },
    chmodSync: (p, m) => { calls.chmod.push(p); return fs.chmodSync(p, m); },
  });
  return { fs: wrapped, calls };
}
const modeOf = (p) => fs.statSync(p).mode & 0o7777;
const depsFor = (extra = {}) => ({ home: '/nonexistent-home', ...extra });

test('runsDir precedence: AUTOPILOT_DISPATCH_RUNS_DIR, then a private TMPDIR, then the per-user base', () => {
  const noRam = { uid: 4242, fs: dirsFs([]) };
  assert.strictEqual(rp.runsDir({ AUTOPILOT_DISPATCH_RUNS_DIR: '/x/y', TMPDIR: '/t' }), '/x/y');
  assert.strictEqual(rp.runsDir({ TMPDIR: '/t' }), path.join('/t', rp.RUNS_DIR_NAME));
  assert.strictEqual(rp.runsDir({}, noRam), path.join('/tmp/autopilot-4242', rp.RUNS_DIR_NAME));
});

// fs that reports only the named paths as directories. Injected through deps.fs (BL-0485).
function dirsFs(present) {
  const set = new Set(present);
  return {
    lstatSync: (p) => {
      if (!set.has(p)) {
        const error = new Error(`ENOENT ${p}`);
        error.code = 'ENOENT';
        throw error;
      }
      return { isDirectory: () => true, isSymbolicLink: () => false, isFile: () => false };
    },
  };
}

test('runsDir default is RAM-backed: XDG, else existing /run/user/<uid>, else /dev/shm, else /tmp (BL-0485)', () => {
  const name = rp.RUNS_DIR_NAME;
  const bare = { uid: 4242, fs: dirsFs([]) };
  assert.strictEqual(rp.runsDir({ AUTOPILOT_DISPATCH_RUNS_DIR: '/x/y', XDG_RUNTIME_DIR: '/xdg' }, bare), '/x/y');
  assert.strictEqual(rp.runsDir({ TMPDIR: '/private/t', XDG_RUNTIME_DIR: '/xdg' }, bare), path.join('/private/t', name));
  assert.strictEqual(rp.runsDir({ XDG_RUNTIME_DIR: '/xdg', TMPDIR: '/tmp' }, bare), path.join('/xdg', 'autopilot', name));
  assert.strictEqual(rp.runsDir({ XDG_RUNTIME_DIR: '', TMPDIR: '/tmp/' }, { uid: 4242, fs: dirsFs([path.join('/run/user', '4242')]) }), path.join('/run/user', '4242', 'autopilot', name));
  assert.strictEqual(rp.runsDir({}, { uid: 4242, fs: dirsFs(['/dev/shm']) }), path.join('/dev/shm', 'autopilot-4242', name));
  assert.strictEqual(rp.runsDir({ TMPDIR: '/tmp' }, bare), path.join('/tmp', 'autopilot-4242', name));
});

// ---- railRunsDir: the directory the DISPATCH RAILS write to (01M9PJ17: fast-tmp default applied) ----
// Fake env only: HOME and AUTOPILOT_FAST_ROOT point at mktemp directories, TMPDIR unset (the live bug).
// os.homedir() reads $HOME on POSIX, so a fake HOME redirects the ~/.config/autopilot/fast-root lookup too.
function railFixture() {
  const root = fixture();
  const home = path.join(root, 'home');
  const fast = path.join(root, 'fast');
  fs.mkdirSync(home, { mode: 0o700 });
  fs.mkdirSync(fast, { mode: 0o700 });
  return { root, home, fast };
}

test('railRunsDir: with TMPDIR unset the fast root becomes <root>/tmp; AUTOPILOT_DISPATCH_RUNS_DIR wins; off degrades to runsDir', () => {
  const { home, fast } = railFixture();
  const env = { HOME: home, AUTOPILOT_FAST_ROOT: fast }; // TMPDIR deliberately unset
  const rail = rp.railRunsDir(env);
  assert.strictEqual(rail, path.join(fast, 'tmp', rp.RUNS_DIR_NAME));
  assert.strictEqual(fs.existsSync(path.join(fast, 'tmp')), true, '<root>/tmp is made, like autopilot_fast_tmp_default');
  // An explicit runs dir wins over everything.
  assert.strictEqual(rp.railRunsDir({ ...env, AUTOPILOT_DISPATCH_RUNS_DIR: '/x/y' }), '/x/y');
  // "off" disables the default: the plain runsDir chain answers (same env => same result as runsDir).
  const off = { ...env, AUTOPILOT_FAST_ROOT: 'off' };
  assert.strictEqual(rp.railRunsDir(off), rp.runsDir(off));
  // An explicit private TMPDIR is never touched, fast root or not.
  assert.strictEqual(rp.railRunsDir({ ...env, TMPDIR: '/t' }), path.join('/t', rp.RUNS_DIR_NAME));
});

test('railRunsDir: the host config file ~/.config/autopilot/fast-root is the second source', () => {
  const { home, fast } = railFixture();
  fs.mkdirSync(path.join(home, '.config', 'autopilot'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(home, '.config', 'autopilot', 'fast-root'), `${fast}\nsecond line ignored\n`);
  assert.strictEqual(rp.railRunsDir({ HOME: home }), path.join(fast, 'tmp', rp.RUNS_DIR_NAME));
});

test('railRunsDir agrees with disk-refused-dispatches and wait-dispatch-results on the same fake env', () => {
  const { home, fast } = railFixture();
  const dr = require('./disk-refused-dispatches');
  const env = { HOME: home, AUTOPILOT_FAST_ROOT: fast }; // TMPDIR unset, no runs-dir override, no MANIFEST_DIR_PATH
  const expected = path.join(fast, 'tmp', rp.RUNS_DIR_NAME);
  assert.strictEqual(rp.railRunsDir(env), expected);
  assert.strictEqual(dr.resolveRunsDir(env), expected);
  // wait-dispatch-results.js has no exported resolver; pin its default through the CLI instead.
  const results = path.join(fast, 'results');
  fs.mkdirSync(results, { mode: 0o700 });
  fs.writeFileSync(path.join(results, 'h1.impl.result.json'), '{}');
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'wait-dispatch-results.js'), '--readout', '--results-dir', results], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home, AUTOPILOT_FAST_ROOT: fast } });
  assert.strictEqual(r.status, 0, r.stderr);
  // The count reads the rail dir: no manifests there => 0. (The duplicate-count path is pinned in
  // scripts/wait-dispatch-results.test.js; here the point is that the default dir IS <fast>/tmp/…:
  // a manifest planted there is seen.)
  fs.mkdirSync(expected, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(expected, 'a.manifest.json'), JSON.stringify({ fleet_task: 'T1', prompt_file: '/p', started_epoch: 100, ended_epoch: 200 }));
  fs.writeFileSync(path.join(expected, 'b.manifest.json'), JSON.stringify({ fleet_task: 'T1', prompt_file: '/p', started_epoch: 150, ended_epoch: 250 }));
  const r2 = spawnSync(process.execPath, [path.join(__dirname, '..', 'wait-dispatch-results.js'), '--readout', '--results-dir', results], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home, AUTOPILOT_FAST_ROOT: fast } });
  assert.strictEqual(r2.status, 0, r2.stderr);
  assert.ok(r2.stdout.includes('重複派工=1'), `the default dir is <fast>/tmp/${rp.RUNS_DIR_NAME}: ${r2.stdout.trim()}`);
});

// ---- per-user runtime dir: never the shared /tmp root (PM task 01M7J92W) ----
test('per-user runs dir: a writable XDG_RUNTIME_DIR wins', () => {
  const xdg = fixture();
  assert.strictEqual(rp.runsDir({ XDG_RUNTIME_DIR: xdg }), path.join(xdg, 'autopilot', rp.RUNS_DIR_NAME));
  assert.strictEqual(rp.userRuntimeBase({ XDG_RUNTIME_DIR: xdg }), path.join(xdg, 'autopilot'));
});

test('per-user runs dir: no RAM candidate gives /tmp/autopilot-<uid>, TMPDIR=/tmp is not honoured', () => {
  const noRam = { uid: 4242, fs: dirsFs([]) };
  assert.strictEqual(rp.runsDir({}, noRam), path.join('/tmp/autopilot-4242', rp.RUNS_DIR_NAME));
  assert.strictEqual(rp.runsDir({ TMPDIR: '/tmp/' }, noRam), path.join('/tmp/autopilot-4242', rp.RUNS_DIR_NAME));
  // A set XDG is the runs base even before that directory exists. userRuntimeBase still requires it writable.
  assert.strictEqual(rp.runsDir({ XDG_RUNTIME_DIR: '/nonexistent-xdg-dir' }, noRam), path.join('/nonexistent-xdg-dir', 'autopilot', rp.RUNS_DIR_NAME));
  assert.strictEqual(rp.userRuntimeBase({ XDG_RUNTIME_DIR: '/nonexistent-xdg-dir' }, { uid: 4242 }), path.join('/tmp', 'autopilot-4242'));
});

test('per-user runs dir: /tmp/autopilot-<uid> already owned by another uid is refused, naming path and owner', () => {
  const base = `/tmp/autopilot-${ME}`;
  const stat = Object.assign(Object.create(fs.statSync('/tmp')), {});
  const fake = { isDirectory: () => true, isSymbolicLink: () => false, isFile: () => false, uid: OTHER, gid: OTHER, mode: 0o40700 };
  const hidden = new Set(['/dev/shm', `/run/user/${ME}`]);
  const miss = () => { const error = new Error('ENOENT'); error.code = 'ENOENT'; throw error; };
  const w = Object.assign(Object.create(fs), {
    lstatSync: (p) => (hidden.has(p) ? miss() : p === base ? fake : fs.lstatSync(p)),
    statSync: (p) => (p === base ? fake : fs.statSync(p)),
  });
  void stat;
  const r = rp.evaluateRunsDir({}, depsFor({ fs: w }));
  assert.strictEqual(r.decision, 'refuse');
  assert.ok(r.reason.includes(base), r.reason);
  assert.match(r.reason, new RegExp(`uid ${OTHER}`));
});

test('leaf symlink is refused', () => {
  const root = fixture();
  const real = path.join(root, 'real');
  fs.mkdirSync(real, { mode: 0o700 });
  const leaf = path.join(root, 'runs');
  fs.symlinkSync(real, leaf);
  // home = the fixture: a link below the home directory is followable, so only the leaf rule can refuse it
  const r = rp.ensurePrivateDir(leaf, { home: root });
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, /symbolic link/);
  assert.match(r.reason, new RegExp(leaf.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('symlink in a middle layer outside the home directory is refused', () => {
  const root = fixture();
  const real = path.join(root, 'real');
  fs.mkdirSync(real, { mode: 0o700 });
  fs.symlinkSync(real, path.join(root, 'link'));
  const r = rp.ensurePrivateDir(path.join(root, 'link', 'runs'), depsFor());
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, /symbolic link/);
  assert.strictEqual(fs.existsSync(path.join(real, 'runs')), false, 'nothing may be created through the link');
});

test('symlink below the home directory is followed when the target is ours', () => {
  const root = fixture();
  const home = path.join(root, 'home');
  const data = path.join(root, 'data');
  fs.mkdirSync(home, { mode: 0o700 });
  fs.mkdirSync(data, { mode: 0o700 });
  fs.symlinkSync(data, path.join(home, '.autopilot'));
  const r = rp.ensurePrivateDir(path.join(home, '.autopilot', 'review', 'live'), { home });
  assert.strictEqual(r.ok, true, r.reason);
  assert.ok(fs.existsSync(path.join(data, 'review', 'live')));
});

test('symlink below the home directory is refused when its target is not ours', () => {
  const root = fixture();
  const home = path.join(root, 'home');
  const data = path.join(root, 'data');
  fs.mkdirSync(home, { mode: 0o700 });
  fs.mkdirSync(data, { mode: 0o700 });
  fs.symlinkSync(data, path.join(home, '.autopilot'));
  const o = overlay({ [data]: { uid: OTHER } });
  const r = rp.ensurePrivateDir(path.join(home, '.autopilot', 'x'), { home, fs: o.fs });
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, /not a directory owned by this user/);
});

test('a middle layer owned by another user is refused even when it is not writable', () => {
  const root = fixture();
  const mid = path.join(root, 'mid');
  fs.mkdirSync(mid, { mode: 0o755 });
  const o = overlay({ [mid]: { uid: OTHER } });
  const r = rp.ensurePrivateDir(path.join(mid, 'runs'), depsFor({ fs: o.fs }));
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, new RegExp(`uid ${OTHER}`));
  assert.ok(r.reason.includes(mid), 'reason names the path');
  assert.deepStrictEqual(o.calls.mkdir, []);
});

test('a world-writable parent without the sticky bit is refused', () => {
  const root = fixture();
  const shared = path.join(root, 'shared');
  fs.mkdirSync(shared);
  fs.chmodSync(shared, 0o777);
  const r = rp.ensurePrivateDir(path.join(shared, 'runs'), depsFor());
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, /writable by other users/);
  assert.strictEqual(fs.existsSync(path.join(shared, 'runs')), false);
  // root-owned with the sticky bit (a /tmp-like shared root) is accepted
  fs.chmodSync(shared, 0o1777);
  const o = overlay({ [shared]: { uid: 0 } });
  const ok = rp.ensurePrivateDir(path.join(shared, 'runs'), depsFor({ fs: o.fs }));
  assert.strictEqual(ok.ok, true, ok.reason);
  assert.strictEqual(modeOf(path.join(shared, 'runs')), 0o700);
});

test('a leaf that was once writable by others is refused and not chmod-ed', () => {
  const root = fixture();
  const leaf = path.join(root, 'runs');
  fs.mkdirSync(leaf);
  fs.chmodSync(leaf, 0o777);
  const o = overlay();
  const r = rp.ensurePrivateDir(leaf, depsFor({ fs: o.fs }));
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, /writable by other users/);
  assert.strictEqual(modeOf(leaf), 0o777, 'mode untouched');
  assert.deepStrictEqual(o.calls.chmod, []);
});

test('a leaf owned by another user is refused', () => {
  const root = fixture();
  const leaf = path.join(root, 'runs');
  fs.mkdirSync(leaf, { mode: 0o700 });
  const o = overlay({ [leaf]: { uid: OTHER } });
  const r = rp.ensurePrivateDir(leaf, depsFor({ fs: o.fs }));
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, new RegExp(`uid ${OTHER}`));
});

test('an own 0755 leaf is tightened to 0700', () => {
  const root = fixture();
  const leaf = path.join(root, 'runs');
  fs.mkdirSync(leaf);
  fs.chmodSync(leaf, 0o755);
  const r = rp.ensurePrivateDir(leaf, depsFor());
  assert.strictEqual(r.ok, true, r.reason);
  assert.strictEqual(modeOf(leaf), 0o700);
});

test('missing layers are created one at a time with mode 0700', () => {
  const root = fixture();
  const leaf = path.join(root, 'a', 'b', 'c', 'runs');
  const o = overlay();
  const r = rp.ensurePrivateDir(leaf, depsFor({ fs: o.fs }));
  assert.strictEqual(r.ok, true, r.reason);
  for (const p of ['a', 'a/b', 'a/b/c', 'a/b/c/runs']) assert.strictEqual(modeOf(path.join(root, p)), 0o700, p);
  assert.strictEqual(o.calls.mkdir.length, 4);
});

test('a shared system root is never chmod-ed; only the private subdirectory is made', () => {
  const root = fixture();
  const shared = path.join(root, 'shared');
  fs.mkdirSync(shared);
  fs.chmodSync(shared, 0o1777);
  const o = overlay({ [shared]: { uid: 0 } });
  const r = rp.ensureRunsDir({ TMPDIR: shared }, depsFor({ fs: o.fs }));
  assert.strictEqual(r.ok, true, r.reason);
  assert.strictEqual(modeOf(shared), 0o1777);
  assert.deepStrictEqual(o.calls.chmod, []);
  assert.strictEqual(modeOf(r.path), 0o700);
});

test('evaluate* is pure: no mkdir, no chmod', () => {
  const root = fixture();
  const o = overlay();
  const a = rp.evaluateRunsDir({ TMPDIR: path.join(root, 'nope') }, depsFor({ fs: o.fs }));
  assert.strictEqual(a.decision, 'create');
  assert.ok(a.would_create.length >= 2);
  const leaf = path.join(root, 'tight');
  fs.mkdirSync(leaf);
  fs.chmodSync(leaf, 0o755);
  const b = rp.evaluatePrivateDir(leaf, depsFor({ fs: o.fs }));
  assert.strictEqual(b.decision, 'tighten');
  const c = rp.evaluateTmpdir({ TMPDIR: path.join(root, 'nope2') }, depsFor({ fs: o.fs }));
  assert.strictEqual(c.decision, 'create');
  assert.deepStrictEqual(o.calls, { mkdir: [], chmod: [] });
  assert.strictEqual(fs.existsSync(path.join(root, 'nope')), false);
  assert.strictEqual(modeOf(leaf), 0o755);
});

test('ensureTmpdir: an existing empty TMPDIR is accepted and left alone', () => {
  const root = fixture();
  const t = path.join(root, 'tmp');
  fs.mkdirSync(t);
  fs.chmodSync(t, 0o755);
  const r = rp.ensureTmpdir({ TMPDIR: t }, depsFor());
  assert.strictEqual(r.ok, true, r.reason);
  assert.strictEqual(modeOf(t), 0o755, 'an existing TMPDIR is checked, never modified');
});

test('ensureTmpdir: a TMPDIR that does not exist is created (0700), including missing parents', () => {
  const root = fixture();
  const t = path.join(root, 'x', 'y', 'tmp');
  const r = rp.ensureTmpdir({ TMPDIR: t }, depsFor());
  assert.strictEqual(r.ok, true, r.reason);
  assert.strictEqual(modeOf(t), 0o700);
});

test('ensureTmpdir: an existing TMPDIR of another user is refused unless it is a root-owned sticky root', () => {
  const root = fixture();
  const t = path.join(root, 'tmp');
  fs.mkdirSync(t);
  const o = overlay({ [t]: { uid: OTHER } });
  const bad = rp.ensureTmpdir({ TMPDIR: t }, depsFor({ fs: o.fs }));
  assert.strictEqual(bad.ok, false);
  assert.match(bad.reason, new RegExp(`uid ${OTHER}`));
  fs.chmodSync(t, 0o1777);
  const o2 = overlay({ [t]: { uid: 0 } });
  assert.strictEqual(rp.ensureTmpdir({ TMPDIR: t }, depsFor({ fs: o2.fs })).ok, true);
});

test('ensureTmpdir: TMPDIR that is a file is refused with a reason', () => {
  const root = fixture();
  const t = path.join(root, 'file');
  fs.writeFileSync(t, 'x');
  const r = rp.ensureTmpdir({ TMPDIR: t }, depsFor());
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, /not a directory/);
});

test('CLI: runs-dir --ensure prints the path (exit 0); a refusal prints the reason on stderr (exit 1)', () => {
  const root = fixture();
  const cli = (env) => spawnSync(process.execPath, [MODULE, 'runs-dir', '--ensure'], { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });
  const good = cli({ TMPDIR: path.join(root, 'fresh') });
  assert.strictEqual(good.status, 0, good.stderr);
  assert.strictEqual(good.stdout.trim(), path.join(root, 'fresh', rp.RUNS_DIR_NAME));
  assert.strictEqual(modeOf(good.stdout.trim()), 0o700);
  const bad = path.join(root, 'bad');
  fs.mkdirSync(bad);
  fs.chmodSync(bad, 0o777);
  const refused = cli({ AUTOPILOT_DISPATCH_RUNS_DIR: bad });
  assert.strictEqual(refused.status, 1);
  assert.strictEqual(refused.stdout, '');
  assert.match(refused.stderr, /writable by other users/);
  assert.strictEqual(modeOf(bad), 0o777);
});

test('gid rule: g+w with our own primary group does not count as other users', () => {
  const root = fixture();
  const mid = path.join(root, 'mid');
  fs.mkdirSync(mid);
  fs.chmodSync(mid, 0o775);
  assert.strictEqual(rp.ensurePrivateDir(path.join(mid, 'runs'), depsFor({ username: 'me', etc: { group: `me:x:${MYGID}:\n`, passwd: '' } })).ok, true);
  const mid2 = path.join(root, 'mid2');
  fs.mkdirSync(mid2);
  fs.chmodSync(mid2, 0o775);
  const o = overlay({ [mid2]: { gid: MYGID + 1 } });
  const r = rp.ensurePrivateDir(path.join(mid2, 'runs'), depsFor({ fs: o.fs, username: 'me', etc: { group: `me:x:${MYGID}:\n`, passwd: '' } }));
  assert.strictEqual(r.ok, false);
});

// ---- review round 1: g+w only with a user-private primary group ----
test('g+w with a shared primary group (users) is writable by others; a user-private group is not; unreadable is shared', () => {
  const root = fixture();
  const mid = path.join(root, 'mid');
  fs.mkdirSync(mid);
  fs.chmodSync(mid, 0o775);
  const gid = MYGID;
  const privateEtc = { group: `me:x:${gid}:\n`, passwd: `me:x:${ME}:${gid}::$HOME:/bin/sh\n` };
  const namedEtc = { group: `me:x:${gid}:\n`, passwd: '' };
  const sharedByMember = { group: `users:x:${gid}:alice,bob\n`, passwd: `me:x:${ME}:${gid}::/h:/bin/sh\n` };
  const sharedByPasswd = { group: `users:x:${gid}:\n`, passwd: `me:x:${ME}:${gid}::/h:/bin/sh\nalice:x:2000:${gid}::/h:/bin/sh\n` };
  const soleMember = { group: `grp:x:${gid}:me\n`, passwd: `me:x:${ME}:${gid}::/h:/bin/sh\n` };
  const ok = (etc, username = 'me') => rp.ensurePrivateDir(path.join(mid, `runs-${Math.random().toString(36).slice(2)}`), depsFor({ username, etc })).ok;
  assert.strictEqual(ok(privateEtc), true, 'group named after the user');
  assert.strictEqual(ok(namedEtc), true);
  assert.strictEqual(ok(soleMember), true, 'a group whose only member is the user and that no other account uses as primary');
  assert.strictEqual(ok(sharedByMember), false, 'another member listed in /etc/group');
  assert.strictEqual(ok(sharedByPasswd), false, 'another account has it as its primary group');
  assert.strictEqual(ok({ group: null, passwd: null }), false, 'unreadable /etc/group: shared');
  // the group NAME proves nothing: a group called after the user can still have other members or other accounts using it
  const sameNameMember = { group: `me:x:${gid}:alice\n`, passwd: `me:x:${ME}:${gid}::/h:/bin/sh\n` };
  const sameNamePasswd = { group: `me:x:${gid}:\n`, passwd: `me:x:${ME}:${gid}::/h:/bin/sh\nalice:x:12345:${gid}::/h:/bin/sh\n` };
  assert.strictEqual(ok(sameNameMember), false, 'same name as the user, but /etc/group lists another member');
  assert.strictEqual(ok(sameNamePasswd), false, 'same name as the user, but another account has it as its primary gid');
});

// ---- review round 1: an EXISTING TMPDIR is judged like a private directory (lstat, ancestors, writable leaf) ----
test('existing TMPDIR: a link as the leaf, an unsafe ancestor and a leaf others could write are refused; a root-owned sticky root is taken as found', () => {
  const root = fixture();
  const real = path.join(root, 'real');
  fs.mkdirSync(real, { mode: 0o700 });
  const link = path.join(root, 'tmplink');
  fs.symlinkSync(real, link);
  const l = rp.ensureTmpdir({ TMPDIR: link }, depsFor());
  assert.strictEqual(l.ok, false);
  assert.match(l.reason, /symbolic link/);
  const open = path.join(root, 'open');
  fs.mkdirSync(open);
  fs.chmodSync(open, 0o777);
  const unsafeAncestor = path.join(open, 'tmp');
  fs.mkdirSync(unsafeAncestor, { mode: 0o700 });
  const a = rp.ensureTmpdir({ TMPDIR: unsafeAncestor }, depsFor());
  assert.strictEqual(a.ok, false);
  assert.match(a.reason, /writable by other users/);
  const wleaf = path.join(root, 'wleaf');
  fs.mkdirSync(wleaf);
  fs.chmodSync(wleaf, 0o777);
  const w = rp.ensureTmpdir({ TMPDIR: wleaf }, depsFor());
  assert.strictEqual(w.ok, false);
  assert.strictEqual(modeOf(wleaf), 0o777, 'checked, not modified');
  const shared = path.join(root, 'shared');
  fs.mkdirSync(shared);
  fs.chmodSync(shared, 0o1777);
  const o = overlay({ [shared]: { uid: 0 } });
  assert.strictEqual(rp.ensureTmpdir({ TMPDIR: shared }, depsFor({ fs: o.fs })).ok, true);
  assert.strictEqual(modeOf(shared), 0o1777);
  assert.deepStrictEqual(o.calls.chmod, []);
});

// Native Windows: a drive-letter path must keep its root. path.win32 is injected as deps.path (the host platform cannot change);
// the fake fs reports every layer missing, so the verdict is the list of layers that would be created.
test('win32 drive-letter path keeps its root (never \\C:)', () => {
  const missing = { lstatSync() { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; } };
  const deps = { fs: missing, path: path.win32, uid: 0, gid: 0, home: 'C:\\Users\\x' };
  const env = { AUTOPILOT_DISPATCH_RUNS_DIR: 'C:\\Users\\x\\.autopilot\\runs' };
  const v = rp.evaluateRunsDir(env, deps);
  assert.strictEqual(v.decision, 'create');
  assert.strictEqual(v.path, 'C:\\Users\\x\\.autopilot\\runs');
  assert.deepStrictEqual(v.would_create, ['C:\\Users', 'C:\\Users\\x', 'C:\\Users\\x\\.autopilot', 'C:\\Users\\x\\.autopilot\\runs']);
  for (const p of v.would_create) assert.ok(p.startsWith('C:\\') && !p.startsWith('\\C:'), p);
  const t = rp.evaluatePrivateDir('C:\\Users\\x\\.claude\\plugins\\cache', deps);
  assert.ok(t.would_create[0].startsWith('C:\\'), t.would_create[0]);
});

test('posix path verdict is unchanged by the root handling', () => {
  const missing = { lstatSync() { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; } };
  const v = rp.evaluatePrivateDir('/nope/a/b', { fs: missing, uid: 0, gid: 0, home: '/h' });
  assert.deepStrictEqual(v.would_create, ['/nope', '/nope/a', '/nope/a/b']);
});

// In-memory fs: `tree` maps an absolute path to { uid, gid, mode } (all dirs);
// lstat/stat consult the map (missing -> ENOENT), mkdirSync records and adds an
// entry owned by the injected uid. Lets a test report a foreign-owned PARENT of a
// real fast root without changing uid (the BL-0336 overlay pattern, full-map form).
function memFs(entries, uid) {
  const tree = new Map();
  for (const [p, st] of Object.entries(entries)) tree.set(p, { isDir: true, ...st });
  const calls = { mkdir: [], chmod: [] };
  const enoent = (p) => { const error = new Error(`ENOENT: no such file or directory, lstat '${p}'`); error.code = 'ENOENT'; throw error; };
  const wrap = (st) => ({
    isDirectory: () => st.isDir,
    isSymbolicLink: () => false,
    isFile: () => !st.isDir,
    uid: st.uid, gid: st.gid, mode: st.mode,
  });
  return {
    fs: {
      lstatSync: (p) => { const st = tree.get(p); if (!st) enoent(p); return wrap(st); },
      statSync: (p) => { const st = tree.get(p); if (!st) enoent(p); return wrap(st); },
      realpathSync: (p) => p,
      accessSync: () => {},
      mkdirSync: (p) => { calls.mkdir.push(p); if (!tree.has(p)) tree.set(p, { isDir: true, uid, gid: MYGID, mode: 0o40700 }); },
      chmodSync: (p) => { calls.chmod.push(p); },
    },
    calls, tree,
  };
}
const memDeps = (mem) => ({ fs: mem.fs, uid: ME, gid: MYGID, home: '/nonexistent-home', username: 'me', etc: { group: '', passwd: '' } });

// A real fast root (fastRootRaw reads the real fs) whose PARENT the injected fs
// reports as owned by another uid: the live bug shape (fast-root=/data/worktrees,
// /data owned by uid 1001).
function foreignParentFixture() {
  const root = fixture();
  const fast = path.join(root, 'fast');
  fs.mkdirSync(fast, { mode: 0o700 });
  const mem = memFs({
    '/': { uid: 0, gid: 0, mode: 0o1755 },
    '/tmp': { uid: 0, gid: 0, mode: 0o1777 },
    [root]: { uid: OTHER, gid: OTHER, mode: 0o40755 },
  }, ME);
  return { root, fast, mem };
}

test('ensureRailRunsDir: a fast root under a parent owned by another user falls back to the home-private runs dir', () => {
  const { fast, mem } = foreignParentFixture();
  const env = { HOME: '/nonexistent-home', AUTOPILOT_FAST_ROOT: fast, TMPDIR: path.join(fast, 'tmp'), AUTOPILOT_FAST_TMPDIR: path.join(fast, 'tmp') };
  const r = rp.ensureRailRunsDir(env, memDeps(mem));
  assert.strictEqual(r.ok, true, r.reason);
  assert.strictEqual(r.path, path.join('/nonexistent-home', '.autopilot', 'dispatch-runs'), 'the fallback is the home-private runs dir, not the fast root');
  assert.strictEqual(r.fallback.from, path.join(fast, 'tmp'));
  assert.match(r.fallback.why, new RegExp(`uid ${OTHER}`), 'the fallback names why the fast candidate was refused');
  assert.ok(!mem.calls.mkdir.some((p) => p.startsWith(fast)), 'nothing is created under the foreign parent');
  // Worktrees still go to the fast root: the fallback touches only records/temp.
  assert.strictEqual(rp.fastRootRaw(env), fast);
});

test('ensureRailTmpdir: TMPDIR on the fast candidate under a foreign parent falls back to the home-private tmp', () => {
  const { fast, mem } = foreignParentFixture();
  const env = { HOME: '/nonexistent-home', AUTOPILOT_FAST_ROOT: fast, TMPDIR: path.join(fast, 'tmp'), AUTOPILOT_FAST_TMPDIR: path.join(fast, 'tmp') };
  const r = rp.ensureRailTmpdir(env, memDeps(mem));
  assert.strictEqual(r.ok, true, r.reason);
  assert.strictEqual(r.path, path.join('/nonexistent-home', '.autopilot', 'tmp'));
  assert.strictEqual(r.fallback.from, path.join(fast, 'tmp'));
  assert.match(r.fallback.why, new RegExp(`uid ${OTHER}`));
});

test('ensureRailTmpdir: a user-chosen TMPDIR that fails the private walk for another reason than parent ownership is refused, never moved', () => {
  const root = fixture();
  const chosen = path.join(root, 'chosen');
  const mem = memFs({
    '/': { uid: 0, gid: 0, mode: 0o1755 },
    '/tmp': { uid: 0, gid: 0, mode: 0o1777 },
    [root]: { uid: ME, gid: OTHER, mode: 0o40777 },
  }, ME);
  const r = rp.ensureRailTmpdir({ TMPDIR: chosen }, memDeps(mem));
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, /writable by other users/);
  assert.strictEqual(r.fallback, undefined);
});

// A TMPDIR the user chose under a parent owned by another user (/data owned by uid 1001): tmp and
// the records go home-private, and every resolution names that one directory.
test('chosen TMPDIR under a foreign parent: tmp and runs dir fall back home-private, reader and writer agree', () => {
  const { root, mem } = foreignParentFixture();
  const chosen = path.join(root, 'seat-tmp', 'me');
  const env = { HOME: '/nonexistent-home', AUTOPILOT_FAST_ROOT: 'off', TMPDIR: chosen };
  const deps = memDeps(mem);
  const runs = path.join('/nonexistent-home', '.autopilot', 'dispatch-runs');
  const tmp = path.join('/nonexistent-home', '.autopilot', 'tmp');
  const t = rp.ensureRailTmpdir(env, deps);
  assert.strictEqual(t.ok, true, t.reason);
  assert.strictEqual(t.path, tmp);
  assert.strictEqual(t.fallback.from, chosen);
  assert.match(t.fallback.why, new RegExp(`uid ${OTHER}`));
  const w = rp.ensureRailRunsDir(env, deps);
  assert.strictEqual(w.ok, true, w.reason);
  assert.strictEqual(w.path, runs);
  assert.strictEqual(w.fallback.from, chosen);
  assert.strictEqual(rp.runsDir(env, deps), runs, 'plain reader');
  assert.strictEqual(rp.railRunsDir(env, deps), runs, 'rail reader');
  assert.strictEqual(rp.ensureRunsDir(env, deps).path, runs, 'dispatch-status reader');
  // After the shell exported the fallback TMPDIR, children still name the same runs dir.
  assert.strictEqual(rp.runsDir({ ...env, TMPDIR: tmp }, deps), runs);
  assert.strictEqual(rp.ensureRailRunsDir({ ...env, TMPDIR: tmp }, deps).path, runs);
  assert.ok(!mem.calls.mkdir.some((p) => p.startsWith(root)), 'nothing is created under the foreign parent');
  // The ownership rule itself is unchanged.
  assert.strictEqual(rp.evaluateTmpdir(env, deps).decision, 'refuse');
  assert.strictEqual(rp.evaluatePrivateDir(path.join(chosen, 'x'), deps).decision, 'refuse');
});

test('chosen TMPDIR under a foreign parent with an unusable home tmp: caller and child of the exported /tmp name one runs dir', () => {
  const { root, mem } = foreignParentFixture();
  mem.tree.set('/nonexistent-home', { isDir: true, uid: ME, gid: MYGID, mode: 0o40700 });
  mem.tree.set('/nonexistent-home/.autopilot', { isDir: true, uid: ME, gid: MYGID, mode: 0o40700 });
  mem.tree.set('/nonexistent-home/.autopilot/tmp', { isDir: true, uid: OTHER, gid: OTHER, mode: 0o40700 });
  const env = { HOME: '/nonexistent-home', AUTOPILOT_FAST_ROOT: 'off', TMPDIR: path.join(root, 'seat-tmp') };
  const deps = memDeps(mem);
  const child = { ...env, TMPDIR: rp.ensureRailTmpdir(env, deps).path };
  assert.strictEqual(child.TMPDIR, '/tmp');
  assert.strictEqual(rp.runsDir(env, deps), rp.runsDir(child, deps));
});

test('ensureRailRunsDir: a usable fast root still wins (ensure, not just print)', () => {
  const { home, fast } = railFixture();
  const env = { HOME: home, AUTOPILOT_FAST_ROOT: fast, TMPDIR: path.join(fast, 'tmp') };
  const r = rp.ensureRailRunsDir(env);
  assert.strictEqual(r.ok, true, r.reason);
  assert.strictEqual(r.path, path.join(fast, 'tmp', rp.RUNS_DIR_NAME));
  assert.strictEqual(r.fallback, undefined);
  assert.strictEqual(modeOf(r.path), 0o700);
});

// An explicit TMPDIR that happens to equal <root>/tmp is the USER'S choice, not a rail
// assignment: the rail must check it, never silently move it to a fallback. Only a
// rail-assigned value (AUTOPILOT_FAST_TMPDIR marker, set by fast-tmp.sh / the broken-TMPDIR
// pick) may be fallen back from.
test('ensureRailRunsDir: a user-selected TMPDIR equal to <root>/tmp under a foreign parent is reported as TMPDIR, not as the fast-root candidate', () => {
  const { fast, mem } = foreignParentFixture();
  const env = { HOME: '/nonexistent-home', AUTOPILOT_FAST_ROOT: fast, TMPDIR: path.join(fast, 'tmp') };
  const r = rp.ensureRailRunsDir(env, memDeps(mem));
  assert.strictEqual(r.ok, true, r.reason);
  assert.strictEqual(r.path, path.join('/nonexistent-home', '.autopilot', 'dispatch-runs'));
  assert.strictEqual(r.fallback.what, 'TMPDIR');
  assert.strictEqual(r.fallback.from, env.TMPDIR);
});

test('ensureRailTmpdir: a user-selected TMPDIR equal to <root>/tmp under a foreign parent is reported as TMPDIR, not as the fast-root candidate', () => {
  const { fast, mem } = foreignParentFixture();
  const env = { HOME: '/nonexistent-home', AUTOPILOT_FAST_ROOT: fast, TMPDIR: path.join(fast, 'tmp') };
  const r = rp.ensureRailTmpdir(env, memDeps(mem));
  assert.strictEqual(r.ok, true, r.reason);
  assert.strictEqual(r.path, path.join('/nonexistent-home', '.autopilot', 'tmp'));
  assert.strictEqual(r.fallback.what, 'TMPDIR');
  assert.strictEqual(r.fallback.from, env.TMPDIR);
});

test('ensureRailRunsDir: a rail-assigned fast TMPDIR (marker set) still falls back on refusal', () => {
  const { fast, mem } = foreignParentFixture();
  const env = { HOME: '/nonexistent-home', AUTOPILOT_FAST_ROOT: fast, TMPDIR: path.join(fast, 'tmp'), AUTOPILOT_FAST_TMPDIR: path.join(fast, 'tmp') };
  const r = rp.ensureRailRunsDir(env, memDeps(mem));
  assert.strictEqual(r.ok, true, r.reason);
  assert.strictEqual(r.path, path.join('/nonexistent-home', '.autopilot', 'dispatch-runs'), 'the fallback is the home-private runs dir');
  assert.strictEqual(r.fallback.from, path.join(fast, 'tmp'));
});

test('ensureRailTmpdir: a rail-assigned fast TMPDIR (marker set) still falls back on refusal', () => {
  const { fast, mem } = foreignParentFixture();
  const env = { HOME: '/nonexistent-home', AUTOPILOT_FAST_ROOT: fast, TMPDIR: path.join(fast, 'tmp'), AUTOPILOT_FAST_TMPDIR: path.join(fast, 'tmp') };
  const r = rp.ensureRailTmpdir(env, memDeps(mem));
  assert.strictEqual(r.ok, true, r.reason);
  assert.strictEqual(r.path, path.join('/nonexistent-home', '.autopilot', 'tmp'));
  assert.strictEqual(r.fallback.from, path.join(fast, 'tmp'));
});

test('ensureRailRunsDir: a rail-assigned TMPDIR that was later changed counts as the user TMPDIR', () => {
  const { fast, mem } = foreignParentFixture();
  const env = { HOME: '/nonexistent-home', AUTOPILOT_FAST_ROOT: fast, TMPDIR: path.join(fast, 'tmp'), AUTOPILOT_FAST_TMPDIR: '/some/other/dir' };
  const r = rp.ensureRailRunsDir(env, memDeps(mem));
  assert.strictEqual(r.ok, true, r.reason);
  assert.strictEqual(r.fallback.what, 'TMPDIR', 'the marker names a different dir: current TMPDIR is not rail-assigned');
});

test('railRunsDir: a fast root under a parent owned by another user degrades without creating <root>/tmp', () => {
  const { home, fast } = railFixture();
  const o = overlay({ [home]: { uid: OTHER } }); // the fixture root's parent chain reports foreign
  const root = path.dirname(home);
  const o2 = overlay({ [root]: { uid: OTHER } });
  const r = rp.railRunsDir({ HOME: home, AUTOPILOT_FAST_ROOT: fast }, { fs: o2.fs, home });
  assert.strictEqual(r, rp.runsDir({ TMPDIR: '/tmp' }, { fs: o2.fs, uid: ME }), 'plain chain, not <root>/tmp');
  assert.strictEqual(fs.existsSync(path.join(fast, 'tmp')), false, 'no mkdir under the refused parent');
  void o;
});

test('railRunsDir: a writable symlink at <root>/tmp degrades to the home-private runs dir (the writer refuses the leaf link)', () => {
  const { home, fast } = railFixture();
  const real = path.join(home, 'real-tmp');
  fs.mkdirSync(real, { mode: 0o700 });
  fs.symlinkSync(real, path.join(fast, 'tmp'));
  const env = { HOME: home, AUTOPILOT_FAST_ROOT: fast };
  const r = rp.railRunsDir(env);
  assert.strictEqual(r, path.join(home, '.autopilot', 'dispatch-runs'));
  const w = rp.ensureRailRunsDir(env);
  assert.strictEqual(w.ok, true, w.reason);
  assert.strictEqual(w.path, r, 'reader and writer agree on the fallback');
  assert.strictEqual(w.fallback.from, path.join(fast, 'tmp'));
  assert.match(w.fallback.why, /symbolic link/);
});

test('railRunsDir: a foreign-owned writable fast root degrades to the home-private runs dir, matching the writer refusal', () => {
  const { home, fast } = railFixture();
  const o = overlay({ [fast]: { uid: OTHER, mode: 0o40777 } });
  const env = { HOME: home, AUTOPILOT_FAST_ROOT: fast };
  const r = rp.railRunsDir(env, { fs: o.fs, home });
  assert.strictEqual(r, path.join(home, '.autopilot', 'dispatch-runs'));
  assert.strictEqual(fs.existsSync(path.join(fast, 'tmp')), false, 'no mkdir under the refused root');
  const w = rp.ensureRailRunsDir(env, { fs: o.fs, home });
  assert.strictEqual(w.ok, true, w.reason);
  assert.strictEqual(w.path, r, 'reader and writer agree on the fallback');
});

// ---- review round 1 MUST-FIX: the reader must apply the WRITER's decisions, not its own ----
// marked-reader-mismatch: a rail-assigned fast TMPDIR (AUTOPILOT_FAST_TMPDIR marker) under a
// foreign parent makes ensureRailRunsDir fall back to the plain chain; the old reader treated
// every non-/tmp TMPDIR as user-selected and returned the refused fast path.
test('railRunsDir: a rail-assigned fast TMPDIR under a foreign parent degrades to the plain chain, like the writer', () => {
  const { root, home, fast } = railFixture();
  const o = overlay({ [root]: { uid: OTHER } }); // the fast root's parent reports foreign
  const env = { HOME: home, AUTOPILOT_FAST_ROOT: fast, TMPDIR: path.join(fast, 'tmp'), AUTOPILOT_FAST_TMPDIR: path.join(fast, 'tmp') };
  const r = rp.railRunsDir(env, { fs: o.fs, home });
  const w = rp.ensureRailRunsDir(env, { fs: o.fs, home });
  assert.strictEqual(w.ok, true, w.reason);
  assert.strictEqual(r, w.path, 'reader and writer land on the same runs directory');
  assert.strictEqual(w.fallback.what, undefined, 'the marked TMPDIR is the rail candidate, not a user TMPDIR');
  assert.notStrictEqual(r, path.join(fast, 'tmp', rp.RUNS_DIR_NAME), 'not the refused fast path');
  assert.strictEqual(r, rp.runsDir({ TMPDIR: '/tmp' }, { fs: o.fs, uid: ME }), 'the fallback is the plain chain');
  assert.ok(!o.calls.mkdir.some((p) => p.startsWith(fast)), 'nothing is created under the refused fast root');
  // Without the marker the same path is the user's own TMPDIR under a foreign parent; this home sits
  // under that parent too, so it is unusable as well and reader and writer take the plain chain.
  const userEnv = { ...env, AUTOPILOT_FAST_TMPDIR: '' };
  const user = rp.railRunsDir(userEnv, { fs: o.fs, home });
  assert.strictEqual(user, rp.ensureRailRunsDir(userEnv, { fs: o.fs, home }).path);
  assert.ok(!user.startsWith(root), 'nothing under the foreign parent is named');
});

// runs-leaf-reader-mismatch: the writer's verdict targets the RESOLVED RUNS DIRECTORY
// (ensureRunsDir's <TMPDIR>/<RUNS_DIR_NAME>): a refused leaf there (an existing symbolic
// link) under a usable fast tmp falls the writer back to the plain chain; the old reader
// judged only <root>/tmp and returned the refused leaf.
test('railRunsDir: a refused runs-directory leaf under a usable fast tmp degrades to the home-private runs dir, like the writer', () => {
  const { home, fast } = railFixture();
  const real = path.join(home, 'real-runs');
  fs.mkdirSync(real, { mode: 0o700 });
  fs.mkdirSync(path.join(fast, 'tmp'), { mode: 0o700 });
  fs.symlinkSync(real, path.join(fast, 'tmp', rp.RUNS_DIR_NAME));
  const env = { HOME: home, AUTOPILOT_FAST_ROOT: fast }; // TMPDIR unset: the rail's own default case
  const r = rp.railRunsDir(env);
  const w = rp.ensureRailRunsDir(env);
  assert.strictEqual(w.ok, true, w.reason);
  assert.strictEqual(r, w.path, 'reader and writer land on the same runs directory');
  assert.match(w.fallback.why, /symbolic link/, 'the writer refused the runs-directory leaf');
});

test('CLI: tmpdir --check evaluates only (exit 0 usable, exit 1 with a reason on refusal, nothing created)', () => {
  const root = fixture();
  const good = path.join(root, 'tmp');
  const r0 = spawnSync(process.execPath, [MODULE, 'tmpdir', '--check'], { encoding: 'utf8', env: { PATH: process.env.PATH, TMPDIR: good } });
  assert.strictEqual(r0.status, 0, r0.stderr);
  assert.strictEqual(fs.existsSync(good), false, '--check never creates');
  const leaf = path.join(root, 'link');
  fs.symlinkSync(root, leaf);
  const r1 = spawnSync(process.execPath, [MODULE, 'tmpdir', '--check'], { encoding: 'utf8', env: { PATH: process.env.PATH, TMPDIR: leaf } });
  assert.strictEqual(r1.status, 1);
  assert.match(r1.stderr, /symbolic link/);
  const r2 = spawnSync(process.execPath, [MODULE, 'runs-dir', '--check'], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  assert.strictEqual(r2.status, 2, 'only tmpdir takes --check');
});

test('rail-runs-dir CLI is print-only: --ensure exits 2 instead of ensuring the tmpdir', () => {
  const cli = path.join(__dirname, 'runtime-paths.js');
  const r = spawnSync(process.execPath, [cli, 'rail-runs-dir', '--ensure'], { encoding: 'utf8', env: { PATH: process.env.PATH, AUTOPILOT_DISPATCH_RUNS_DIR: '/nonexistent/runs' } });
  assert.strictEqual(r.status, 2, r.stdout);
  assert.strictEqual(r.stdout, '');
  const p = spawnSync(process.execPath, [cli, 'rail-runs-dir'], { encoding: 'utf8', env: { PATH: process.env.PATH, AUTOPILOT_DISPATCH_RUNS_DIR: '/nonexistent/runs' } });
  assert.strictEqual(p.status, 0);
  assert.strictEqual(p.stdout.trim(), '/nonexistent/runs');
});

// ---- 01MAXC1BQV50RAR62NZK2FKSQ0: foreign-owned fast root -> home-private records/temp ----
test('home-private fallback: manifest is created under home when the fast parent is foreign-owned; fast root still reported for worktrees', () => {
  const { fast } = railFixture();
  const home = fixture(); // separate from the fast root's (foreign) parent
  const o = overlay({ [path.dirname(fast)]: { uid: OTHER } });
  const env = { HOME: home, AUTOPILOT_FAST_ROOT: fast };
  const w = rp.ensureRailRunsDir(env, { fs: o.fs, home });
  assert.strictEqual(w.ok, true, w.reason);
  assert.strictEqual(w.path, path.join(home, '.autopilot', 'dispatch-runs'));
  assert.strictEqual(modeOf(w.path), 0o700);
  assert.strictEqual(rp.railRunsDir(env, { fs: o.fs, home }), w.path, 'reader agrees with writer');
  assert.strictEqual(rp.fastRootRaw(env), fast, 'worktrees/sandbox still use the fast root');
  assert.strictEqual(fs.existsSync(path.join(fast, 'tmp')), false, 'nothing created under the foreign parent');
  const t = rp.ensureRailTmpdir(env, { fs: o.fs, home });
  assert.strictEqual(t.ok, true, t.reason);
  assert.strictEqual(t.path, path.join(home, '.autopilot', 'tmp'));
});

// A fake /proc tree the reaper reads through deps.procDir: `refs` maps a pid to what that
// process holds: `cwd` / `root` as symlink targets, `fds` as { <n>: <target> } symlink
// targets, and `mountinfo` / `cmdline` / `environ` / `unix` as raw kernel text (the unix
// table is the pid's net/unix). The shapes are the real Linux /proc spellings, so a test that
// passes here passes on a host's real /proc. No test depends on the host's real /proc, so the
// fail-closed rule can be exercised on a host whose /proc is masked.
function fakeProc(dir, refs) {
  fs.mkdirSync(dir, { mode: 0o700 });
  for (const [pid, ref] of Object.entries(refs)) {
    const base = path.join(dir, pid);
    fs.mkdirSync(base, { mode: 0o700 });
    if (ref.cwd) fs.symlinkSync(ref.cwd, path.join(base, 'cwd'));
    if (ref.root) fs.symlinkSync(ref.root, path.join(base, 'root'));
    for (const [name, text] of Object.entries({ mountinfo: ref.mountinfo, cmdline: ref.cmdline, environ: ref.environ })) {
      if (text !== undefined) fs.writeFileSync(path.join(base, name), text);
    }
    for (const [fd, target] of Object.entries(ref.fds || {})) {
      fs.mkdirSync(path.join(base, 'fd'), { mode: 0o700 });
      fs.symlinkSync(target, path.join(base, 'fd', fd));
    }
    if (ref.unix !== undefined) {
      fs.mkdirSync(path.join(base, 'net'), { mode: 0o700 });
      fs.writeFileSync(path.join(base, 'net', 'unix'), ref.unix);
    }
  }
  return dir;
}

// Fixtures are made just now; these cases are about ownership and liveness, not age.
const reapAnyAge = (root, deps) => rp.reapStaleSandboxTmpdirs(root, { minAgeMs: 0, ...deps });

test('reapStaleSandboxTmpdirs: a directory made moments ago is kept even when no process names it yet', () => {
  const root = fixture();
  const dir = path.join(root, 'dispatch-hetero-examseal-sock-ABC123');
  fs.mkdirSync(dir, { mode: 0o700 });
  const proc = fakeProc(path.join(root, 'proc'), { '4242': { cwd: root } });
  const r = rp.reapStaleSandboxTmpdirs(root, { procDir: proc });
  assert.deepStrictEqual(r.removed, []);
  assert.strictEqual(fs.existsSync(dir), true);
  assert.match(r.skipped[0].reason, /starting dispatch/);
  assert.deepStrictEqual(reapAnyAge(root, { procDir: proc }).removed, [dir]);
});

test('reapStaleSandboxTmpdirs: removes only own, unused dispatch-hetero sandbox dirs', () => {
  const root = fixture();
  const stale = path.join(root, 'dispatch-hetero-sandbox-ABC123');
  const busy = path.join(root, 'dispatch-hetero-examseal-BUSY');
  const foreign = path.join(root, 'dispatch-hetero-ocseal-FOREIGN');
  const other = path.join(root, 'unrelated-XYZ');
  for (const d of [stale, busy, foreign, other]) fs.mkdirSync(d, { mode: 0o700 });
  const o = overlay({ [foreign]: { uid: OTHER } });
  const proc = fakeProc(path.join(root, 'proc'), { '4242': { cwd: busy } });
  const r = reapAnyAge(root, { fs: o.fs, procDir: proc });
  assert.deepStrictEqual(r.removed, [stale]);
  assert.strictEqual(fs.existsSync(stale), false);
  assert.ok(fs.existsSync(busy) && fs.existsSync(foreign) && fs.existsSync(other), 'in-use, foreign, and non-matching dirs stay');
  assert.deepStrictEqual(r.skipped.map((s) => s.path).sort(), [busy, foreign].sort(), 'every kept candidate is named');
});

// ---- review round 2 MUST-FIX: active-sandbox-reaped ----
// Liveness that cannot be read is NOT "nobody is using it": the sweep fails closed.
test('reapStaleSandboxTmpdirs: /proc unreadable means unknown liveness — the directory is kept and the reason recorded', () => {
  const root = fixture();
  const dir = path.join(root, 'dispatch-hetero-sandbox-ABC123');
  fs.mkdirSync(dir, { mode: 0o700 });
  const r = reapAnyAge(root, { procDir: path.join(root, 'no-proc') }); // readdir throws ENOENT
  assert.deepStrictEqual(r.removed, [], 'fail closed: nothing is removed');
  assert.strictEqual(fs.existsSync(dir), true, 'the directory stays');
  assert.strictEqual(r.skipped.length, 1);
  assert.match(r.skipped[0].reason, /proc/i, r.skipped[0].reason);
  // An empty /proc is just as much a verdict nobody can read: no process listed, no process ruled out.
  const empty = fakeProc(path.join(root, 'proc-empty'), {});
  const r2 = reapAnyAge(root, { procDir: empty });
  assert.deepStrictEqual(r2.removed, []);
  assert.strictEqual(fs.existsSync(dir), true);
  assert.match(r2.skipped[0].reason, /no process/i, r2.skipped[0].reason);
  // With a readable /proc that lists a process, the very same directory IS reaped.
  const seen = fakeProc(path.join(root, 'proc-seen'), { '4242': { cwd: root } });
  const r3 = reapAnyAge(root, { procDir: seen });
  assert.deepStrictEqual(r3.removed, [dir]);
});

// ---- review round 3 MUST-FIX: proc-liveness-incomplete ----
// (Round 2's descriptor case, kept with a possible fixture: an ordinary open file inside the
// directory — the fd target is a real path the kernel resolves, not a socket spelling.)
test('reapStaleSandboxTmpdirs: a live process holding a descriptor inside the directory keeps it even when its cwd is elsewhere', () => {
  const root = fixture();
  const busy = path.join(root, 'dispatch-hetero-ocseal-BUSY');
  const payload = path.join(busy, 'state', 'work.state');
  fs.mkdirSync(busy, { mode: 0o700 });
  fs.mkdirSync(path.dirname(payload), { mode: 0o700 });
  fs.writeFileSync(payload, '');
  const proc = fakeProc(path.join(root, 'proc'), { '4242': { cwd: root, fds: { 7: payload } } });
  const r = reapAnyAge(root, { procDir: proc });
  assert.deepStrictEqual(r.removed, [], 'a descriptor inside the directory is ownership, not just cwd');
  assert.strictEqual(fs.existsSync(busy), true);
  assert.match(r.skipped[0].reason, /4242/, r.skipped[0].reason);
  assert.match(r.skipped[0].reason, /descriptor/, r.skipped[0].reason);
});

// A live bwrap arm stands with its cwd in the worktree and opens NO ordinary descriptor in its
// scratch: it holds the scratch through the bind mount its namespace carries and through the
// proxy socket it listens on. A cwd+fd-path scan sees neither and reaped the live directory.
test('reapStaleSandboxTmpdirs: a live bwrap arm holding its scratch by bind mount and bound socket keeps it', () => {
  const root = fixture();
  const busy = path.join(root, 'dispatch-hetero-sandbox-ARM1');
  const busy2 = path.join(root, 'dispatch-hetero-ocseal-ARM2');
  const worktree = path.join(root, 'worktree');
  for (const d of [busy, busy2, worktree]) fs.mkdirSync(d, { mode: 0o700 });
  const sock = path.join(busy2, 'proxy.sock');
  fs.writeFileSync(sock, ''); // a bound socket leaves its path entry in the directory
  // The arm: cwd is the worktree; its mount namespace bind-mounts its scratch (mountinfo
  // field 4 is the mount root, field 5 the mount point — the ` - ` separator bounds fields
  // 1..5, the optional fields 6.. follow it).
  const arm = {
    cwd: worktree,
    mountinfo: `28 25 8:17 ${busy} ${busy} rw,relatime - ext4 /dev/nvme0n1p1 rw\n`,
  };
  // The proxy: no mount of its own and no descriptor inside the scratch — it listens on the
  // socket, whose fd carries only the inode; the bound path lives in its unix table.
  const proxy = {
    cwd: worktree,
    fds: { 3: 'socket:[7331]' },
    unix: `Num       RefCount Protocol Flags    Type St Inode Path\n0000000000000000: 00000002 00000000 00000000 0001 03 7331 ${sock}\n`,
  };
  const proc = fakeProc(path.join(root, 'proc'), { '4242': arm, '4243': proxy });
  const r = reapAnyAge(root, { procDir: proc });
  assert.deepStrictEqual(r.removed, [], 'a bind mount and a bound socket are references, with no ordinary fd in the scratch');
  assert.deepStrictEqual(r.skipped.map((s) => s.path).sort(), [busy, busy2].sort(), 'both live directories are named');
  assert.match(r.skipped.find((s) => s.path === busy).reason, /mount/, r.skipped.find((s) => s.path === busy).reason);
  assert.match(r.skipped.find((s) => s.path === busy2).reason, /socket/, r.skipped.find((s) => s.path === busy2).reason);
});

// The negative of the same shape: a process whose mount and socket live OUTSIDE the candidate
// holds nothing in it — references must name the candidate, not merely exist.
test('reapStaleSandboxTmpdirs: an arm whose mount and socket live elsewhere does not hold a foreign candidate', () => {
  const root = fixture();
  const stale = path.join(root, 'dispatch-hetero-sandbox-DEAD');
  const worktree = path.join(root, 'worktree');
  const outside = path.join(root, 'outside');
  for (const d of [stale, worktree, outside]) fs.mkdirSync(d, { mode: 0o700 });
  const sock = path.join(outside, 'proxy.sock');
  fs.writeFileSync(sock, '');
  const arm = {
    cwd: worktree,
    mountinfo: `28 25 8:17 ${worktree} ${worktree} rw,relatime - ext4 /dev/nvme0n1p1 rw\n`,
    fds: { 3: 'socket:[7331]' },
    unix: `Num       RefCount Protocol Flags    Type St Inode Path\n0000000000000000: 00000002 00000000 00000000 0001 03 7331 ${sock}\n`,
  };
  const proc = fakeProc(path.join(root, 'proc'), { '4242': arm });
  const r = reapAnyAge(root, { procDir: proc });
  assert.deepStrictEqual(r.removed, [stale], 'a mount or socket outside the candidate is no reference to it');
  assert.deepStrictEqual(r.skipped, []);
});

// The launcher's command line names the bind source and the arm's environment names its
// scratch TMPDIR: both are text fields compared by spelling, raw or canonical.
test('reapStaleSandboxTmpdirs: a directory spelled in a pid\'s cmdline or environ is referenced', () => {
  const root = fixture();
  const byCmd = path.join(root, 'dispatch-hetero-sandbox-CMD1');
  const byEnv = path.join(root, 'dispatch-hetero-sandbox-ENV1');
  fs.mkdirSync(byCmd, { mode: 0o700 });
  fs.mkdirSync(byEnv, { mode: 0o700 });
  const proc = fakeProc(path.join(root, 'proc'), {
    '4242': { cwd: root, cmdline: `bwrap\0--bind\0${byCmd}\0${byCmd}\0--chdir\0/scratch\0sh\0-c\0arm\0` },
    '4243': { cwd: root, environ: `PATH=/usr/bin\0TMPDIR=${byEnv}\0TERM=xterm\0` },
  });
  const r = reapAnyAge(root, { procDir: proc });
  assert.deepStrictEqual(r.removed, [], 'the directory spelled in cmdline or environ is referenced');
  assert.deepStrictEqual(r.skipped.map((s) => s.path).sort(), [byCmd, byEnv].sort());
  assert.match(r.skipped.find((s) => s.path === byCmd).reason, /command line/);
  assert.match(r.skipped.find((s) => s.path === byEnv).reason, /environment/);
});

// ---- review round b9 MUST-FIX: named-all-hits ----
// ONE text field can name MORE THAN ONE live sandbox candidate (a cmdline that binds two
// scratch dirs, an environ that carries two): the old first-hit scan recorded only the first
// and the sweep reaped the second, still live, directory from under its process.
test('reapStaleSandboxTmpdirs: a cmdline that names two candidates keeps both, each named by the pid', () => {
  const root = fixture();
  const byCmd1 = path.join(root, 'dispatch-hetero-sandbox-CMD1');
  const byCmd2 = path.join(root, 'dispatch-hetero-sandbox-CMD2');
  fs.mkdirSync(byCmd1, { mode: 0o700 });
  fs.mkdirSync(byCmd2, { mode: 0o700 });
  const proc = fakeProc(path.join(root, 'proc'), {
    '4242': { cwd: root, cmdline: `bwrap\0--bind\0${byCmd1}\0${byCmd1}\0--bind\0${byCmd2}\0${byCmd2}\0--chdir\0/scratch\0sh\0-c\0arm\0` },
  });
  const r = reapAnyAge(root, { procDir: proc });
  assert.deepStrictEqual(r.removed, [], 'both directories spelled in the one cmdline are referenced');
  assert.deepStrictEqual(r.skipped.map((s) => s.path).sort(), [byCmd1, byCmd2].sort());
  for (const s of r.skipped) {
    assert.match(s.reason, /4242/, s.reason);
    assert.match(s.reason, /command line/, s.reason);
  }
});

test('reapStaleSandboxTmpdirs: an environ that names two candidates keeps both, each named by the pid', () => {
  const root = fixture();
  const byEnv1 = path.join(root, 'dispatch-hetero-examseal-ENV1');
  const byEnv2 = path.join(root, 'dispatch-hetero-examseal-ENV2');
  fs.mkdirSync(byEnv1, { mode: 0o700 });
  fs.mkdirSync(byEnv2, { mode: 0o700 });
  const proc = fakeProc(path.join(root, 'proc'), {
    '4243': { cwd: root, environ: `PATH=/usr/bin\0TMPDIR=${byEnv1}\0EXTRA=${byEnv2}\0TERM=xterm\0` },
  });
  const r = reapAnyAge(root, { procDir: proc });
  assert.deepStrictEqual(r.removed, [], 'both directories spelled in the one environ are referenced');
  assert.deepStrictEqual(r.skipped.map((s) => s.path).sort(), [byEnv1, byEnv2].sort());
  for (const s of r.skipped) {
    assert.match(s.reason, /4243/, s.reason);
    assert.match(s.reason, /environment/, s.reason);
  }
});

// The negative of the same shape: naming one candidate must not shield a sibling.
test('reapStaleSandboxTmpdirs: a cmdline that names one candidate reaps the other unnamed one', () => {
  const root = fixture();
  const byCmd = path.join(root, 'dispatch-hetero-sandbox-CMD1');
  const stale = path.join(root, 'dispatch-hetero-sandbox-DEAD');
  fs.mkdirSync(byCmd, { mode: 0o700 });
  fs.mkdirSync(stale, { mode: 0o700 });
  const proc = fakeProc(path.join(root, 'proc'), {
    '4242': { cwd: root, cmdline: `bwrap\0--bind\0${byCmd}\0${byCmd}\0--chdir\0/scratch\0sh\0-c\0arm\0` },
  });
  const r = reapAnyAge(root, { procDir: proc });
  assert.deepStrictEqual(r.removed, [stale], 'the candidate the cmdline does not spell is not referenced');
  assert.strictEqual(fs.existsSync(byCmd), true);
  assert.deepStrictEqual(r.skipped.map((s) => s.path), [byCmd]);
  assert.match(r.skipped[0].reason, /4242/, r.skipped[0].reason);
});

// ---- review round 3 MUST-FIX: proc-self-masks-eperm ----
// The reaper's own pid is always readable, so `inspected` is always >= 1 and a same-uid peer
// whose cwd/fd an LSM or container policy hides (EACCES/EPERM) read as inspected-and-idle:
// the sweep reaped the very directory the policy was hiding. A same-uid peer that cannot be
// read fails closed; a root or foreign daemon that cannot be read is ignored.
test('reapStaleSandboxTmpdirs: an EACCES same-uid peer fails closed even when the reaper\'s own pid is readable', () => {
  const root = fixture();
  const dir = path.join(root, 'dispatch-hetero-sandbox-ABC123');
  fs.mkdirSync(dir, { mode: 0o700 });
  const proc = fakeProc(path.join(root, 'proc'), {});
  const self = String(process.pid); // the reaper's own pid is always readable
  fs.mkdirSync(path.join(proc, self), { mode: 0o700 });
  fs.symlinkSync(root, path.join(proc, self, 'cwd'));
  const peer = path.join(proc, '999999'); // a same-uid peer the policy hides
  fs.mkdirSync(peer, { mode: 0o700 });
  const denied = new Error(`EACCES: permission denied, readlink '${path.join(peer, 'cwd')}'`);
  denied.code = 'EACCES';
  const masked = Object.assign(Object.create(fs), {
    readlinkSync: (p) => { if (p === path.join(peer, 'cwd')) throw denied; return fs.readlinkSync(p); },
  });
  const r = reapAnyAge(root, { fs: masked, procDir: proc });
  assert.deepStrictEqual(r.removed, [], 'a masked same-uid peer is not "nobody is using it"');
  assert.strictEqual(fs.existsSync(dir), true, 'the directory stays');
  assert.strictEqual(r.skipped.length, 1);
  assert.match(r.skipped[0].reason, /999999/, r.skipped[0].reason);
  assert.match(r.skipped[0].reason, /liveness is unknown/, r.skipped[0].reason);
});

test('reapStaleSandboxTmpdirs: an EACCES foreign-uid daemon is ignored (not ours to read, rules nothing)', () => {
  const root = fixture();
  const dir = path.join(root, 'dispatch-hetero-sandbox-ABC123');
  fs.mkdirSync(dir, { mode: 0o700 });
  const proc = fakeProc(path.join(root, 'proc'), { '4242': { cwd: root } });
  const daemon = path.join(proc, '1');
  fs.mkdirSync(daemon, { mode: 0o700 });
  const denied = new Error(`EACCES: permission denied, readlink '${path.join(daemon, 'cwd')}'`);
  denied.code = 'EACCES';
  const o = overlay({ [daemon]: { uid: OTHER } }); // a foreign daemon: OTHER is never this process's uid, root or not
  const masked = Object.assign(Object.create(o.fs), {
    readlinkSync: (p) => { if (p === path.join(daemon, 'cwd')) throw denied; return o.fs.readlinkSync(p); },
  });
  const r = reapAnyAge(root, { fs: masked, procDir: proc });
  assert.deepStrictEqual(r.removed, [dir], 'a daemon we cannot read is ignored, not fail-closed');
});

// The candidate is spelled through a symlinked root while /proc answers the canonical path:
// comparing the raw strings would read a live process as idle and reap its directory.
test('reapStaleSandboxTmpdirs: a symlinked root spelling still matches the canonical /proc reference', () => {
  const realRoot = fixture();
  const dir = path.join(realRoot, 'dispatch-hetero-sandbox-ABC123');
  fs.mkdirSync(dir, { mode: 0o700 });
  const aliasRoot = path.join(realRoot, 'alias-root');
  fs.symlinkSync(realRoot, aliasRoot); // the same directory, spelled through a link
  const proc = fakeProc(path.join(realRoot, 'proc'), { '4242': { cwd: dir } }); // kernel-resolved spelling
  const r = reapAnyAge(aliasRoot, { procDir: proc });
  assert.deepStrictEqual(r.removed, [], 'the live process keeps the directory however the root is spelled');
  assert.strictEqual(fs.existsSync(dir), true);
  assert.match(r.skipped[0].reason, /4242/);
});

// ---- review round b7 MUST-FIX: mount-root-device ----
// The mount root (field 4) is the candidate's address INSIDE its filesystem, not a host
// path: the host mounts the device at <root>, so the candidate <root>/dispatch-hetero-
// sandbox-ARM1 sits at /dispatch-hetero-sandbox-ARM1 on that device; the arm's namespace
// carries the very same directory at /scratch. Comparing the raw mount root with the host
// path sees no overlap and reaped the live directory.
test('reapStaleSandboxTmpdirs: a peer mount on the same device whose root is the candidate inside its filesystem keeps it', () => {
  const root = fixture();
  const busy = path.join(root, 'dispatch-hetero-sandbox-ARM1');
  const worktree = path.join(root, 'worktree');
  fs.mkdirSync(busy, { mode: 0o700 });
  fs.mkdirSync(worktree, { mode: 0o700 });
  const arm = {
    cwd: worktree,
    // No host path here names the candidate: only the device-relative address does.
    mountinfo: `28 25 8:17 /dispatch-hetero-sandbox-ARM1 /scratch rw,relatime - ext4 /dev/nvme0n1p1 rw\n`,
  };
  const proc = fakeProc(path.join(root, 'proc'), { '4242': arm });
  // The reaper's own table (the host's namespace): device 8:17 mounted at <root> with
  // mount root / — so the candidate is /dispatch-hetero-sandbox-ARM1 on that device.
  fs.mkdirSync(path.join(proc, 'self'));
  fs.writeFileSync(path.join(proc, 'self', 'mountinfo'), `12 0 8:17 / ${root} rw,relatime - ext4 /dev/nvme0n1p1 rw\n`);
  const r = reapAnyAge(root, { procDir: proc });
  assert.deepStrictEqual(r.removed, [], 'the host mount point and the sandbox mount point differ; the same device still holds the candidate');
  assert.strictEqual(fs.existsSync(busy), true);
  assert.match(r.skipped[0].reason, /mount root/, r.skipped[0].reason);
});

test('reapStaleSandboxTmpdirs: a mount root on another device is a different directory and is reaped', () => {
  const root = fixture();
  const stale = path.join(root, 'dispatch-hetero-sandbox-DEV2');
  const worktree = path.join(root, 'worktree');
  fs.mkdirSync(stale, { mode: 0o700 });
  fs.mkdirSync(worktree, { mode: 0o700 });
  const arm = {
    cwd: worktree,
    mountinfo: `28 25 9:9 /dispatch-hetero-sandbox-DEV2 /scratch rw,relatime - ext4 /dev/nvme0n1p1 rw\n`,
  };
  const proc = fakeProc(path.join(root, 'proc'), { '4242': arm });
  fs.mkdirSync(path.join(proc, 'self'));
  fs.writeFileSync(path.join(proc, 'self', 'mountinfo'), `12 0 8:17 / ${root} rw,relatime - ext4 /dev/nvme0n1p1 rw\n`);
  const r = reapAnyAge(root, { procDir: proc });
  assert.deepStrictEqual(r.removed, [stale], 'the major:minor is part of the address: same root, other device, other directory');
});

test('reapStaleSandboxTmpdirs: a same-device mount root INSIDE the candidate keeps it', () => {
  const root = fixture();
  const busy = path.join(root, 'dispatch-hetero-sandbox-ARM1');
  const worktree = path.join(root, 'worktree');
  fs.mkdirSync(busy, { mode: 0o700 });
  fs.mkdirSync(worktree, { mode: 0o700 });
  const arm = {
    cwd: worktree,
    mountinfo: `28 25 8:17 /dispatch-hetero-sandbox-ARM1/sub /scratch rw,relatime - ext4 /dev/nvme0n1p1 rw\n`,
  };
  const proc = fakeProc(path.join(root, 'proc'), { '4242': arm });
  fs.mkdirSync(path.join(proc, 'self'));
  fs.writeFileSync(path.join(proc, 'self', 'mountinfo'), `12 0 8:17 / ${root} rw,relatime - ext4 /dev/nvme0n1p1 rw\n`);
  const r = reapAnyAge(root, { procDir: proc });
  assert.deepStrictEqual(r.removed, [], 'holding a subdirectory of the candidate is holding the candidate');
});

// ---- review round b7 MUST-FIX: mount-point-fields ----
// The mount point is field 5 ALONE; gluing field 6 (the options) on to it made the exact
// path comparison miss the candidate. A candidate referenced only through the mount point
// — the mount root naming an unrelated directory — is in use.
test('reapStaleSandboxTmpdirs: a candidate referenced only by the mount point is kept when the mount root is unrelated', () => {
  const root = fixture();
  const busy = path.join(root, 'dispatch-hetero-sandbox-ARM1');
  const worktree = path.join(root, 'worktree');
  fs.mkdirSync(busy, { mode: 0o700 });
  fs.mkdirSync(worktree, { mode: 0o700 });
  const arm = {
    cwd: worktree,
    mountinfo: `28 25 8:17 /unrelated-root ${busy} rw,relatime - ext4 /dev/nvme0n1p1 rw\n`,
  };
  const proc = fakeProc(path.join(root, 'proc'), { '4242': arm });
  const r = reapAnyAge(root, { procDir: proc });
  assert.deepStrictEqual(r.removed, [], 'the mount point alone names the candidate');
  assert.strictEqual(fs.existsSync(busy), true);
  assert.match(r.skipped[0].reason, /mount point/, r.skipped[0].reason);
});

// ---- review round 2 MUST-FIX: fallback-reader-mismatch ----
// The reader must apply the WRITER's home-fallback judgment, including whether the directory
// can be created at all. A read-only home makes the writer's mkdir fail and the writer falls
// to the plain chain; a reader that judged by the private verdict alone ('create' — the
// records directory does not exist yet) would keep naming a home path nothing was written to.
test('home fallback: a home the writer cannot create in is named by neither side (the records directory does not exist yet)', () => {
  const { fast } = railFixture();
  const root = fixture();
  const ro = path.join(root, 'readonly-home');
  fs.mkdirSync(ro, { mode: 0o500 }); // readable and traversable, not writable
  const xdg = path.join(root, 'xdg');
  fs.mkdirSync(xdg, { mode: 0o700 });
  const o = overlay({ [path.dirname(fast)]: { uid: OTHER } }); // the fast root's parent is foreign: the writer refuses it
  // The writer's mkdir under the read-only home fails. Injected through the fs so the case
  // does not depend on the host running a non-root uid.
  const denied = new Error(`EACCES: permission denied, mkdir '${ro}'`);
  denied.code = 'EACCES';
  const fsRo = Object.assign(Object.create(o.fs), {
    mkdirSync: (p, opts) => { o.calls.mkdir.push(p); if (p.startsWith(ro)) throw denied; return o.fs.mkdirSync(p, opts); },
  });
  const env = { HOME: ro, AUTOPILOT_FAST_ROOT: fast, XDG_RUNTIME_DIR: xdg };
  const w = rp.ensureRailRunsDir(env, { fs: fsRo, home: ro });
  assert.strictEqual(w.ok, true, w.reason);
  assert.notStrictEqual(w.path, path.join(ro, '.autopilot', 'dispatch-runs'), 'the writer cannot use the home path');
  assert.strictEqual(rp.railRunsDir(env, { fs: fsRo, home: ro }), w.path, 'reader and writer name the SAME directory');
  assert.strictEqual(fs.existsSync(path.join(ro, '.autopilot')), false, 'nothing was created under the read-only home');
});
