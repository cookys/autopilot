#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test } = require('node:test');

const {
  loadGates,
  loadSkillSizes,
  computeRoleListing,
  measureAll,
  checkGates,
  isRealConfigPath,
  configDirs,
  splitLinkTarget,
} = require('../skill-gates');

const REPO_ROOT = path.resolve(__dirname, '../..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts/skill-gates.js');
const GATES_PATH = path.join(REPO_ROOT, 'config/skill-gates.json');

function run(args, env, cwd) {
  try {
    return { rc: 0, out: execFileSync(process.execPath, [SCRIPT_PATH, ...args], { encoding: 'utf8', timeout: 15000, env: env ? { ...process.env, ...env } : process.env, cwd }) };
  } catch (err) {
    return { rc: err.status ?? 1, out: (err.stdout || '') + (err.stderr || '') };
  }
}

test('measure: full listing is 33 skills / 7535 bytes; implementer saves all, main saves 9 skills', () => {
  const gates = loadGates(GATES_PATH);
  const report = measureAll(REPO_ROOT, gates);
  assert.equal(report.skill_count, 33);
  assert.equal(report.roles.foreman.listing_bytes, 7535);
  assert.equal(report.roles.foreman.saved_bytes, 0);
  assert.equal(report.roles.implementer.listing_bytes, 0);
  assert.equal(report.roles.implementer.saved_bytes, 7535);
  assert.equal(report.roles.implementer.on.length, 0);
  assert.equal(report.roles.implementer.off.length, 33);
  assert.equal(report.roles.main.off.length, 9);
  assert.equal(report.roles.main.listing_bytes, 5543);
  assert.equal(report.roles.main.listing_chars, 4961);
  assert.equal(report.roles.main.saved_bytes, 1992);
  assert.equal(report.roles.main.saved_chars, 1802);
});

test('main keeps PM boundary/PM-used skills on the listing (no override)', () => {
  const gates = loadGates(GATES_PATH);
  for (const skill of ['agent-call', 'lead-watch', 'next', 'learn', 'survey', 'think-tank', 'think-tank-dialectic', 'distill']) {
    assert.equal(
      gates.roles.main.overrides[skill], undefined,
      `main must not gate ${skill} (boundary / PM-used)`,
    );
  }
});

test('--measure CLI exits 0 and names every role', () => {
  const res = run(['--measure']);
  assert.equal(res.rc, 0, res.out);
  for (const role of ['foreman', 'implementer', 'main']) assert.ok(res.out.includes(role), res.out);
});

test('--check passes on the shipped defaults', () => {
  const res = run(['--check']);
  assert.equal(res.rc, 0, res.out);
  assert.equal(JSON.parse(res.out).ok, true);
});

test('reverse probe: unknown skill key in overrides fails --check', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-gates-'));
  try {
    const gates = JSON.parse(fs.readFileSync(GATES_PATH, 'utf8'));
    gates.roles.implementer.overrides['no-such-skill'] = 'user-invocable-only';
    const p = path.join(tmp, 'gates.json');
    fs.writeFileSync(p, JSON.stringify(gates), 'utf8');
    const res = run(['--check', '--gates', p]);
    assert.equal(res.rc, 1, res.out);
    assert.ok(res.out.includes('no-such-skill'), res.out);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('reverse probe: bad override value fails --check', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-gates-'));
  try {
    const gates = JSON.parse(fs.readFileSync(GATES_PATH, 'utf8'));
    gates.roles.main.overrides['dev-flow'] = 'invisible';
    const p = path.join(tmp, 'gates.json');
    fs.writeFileSync(p, JSON.stringify(gates), 'utf8');
    const res = run(['--check', '--gates', p]);
    assert.equal(res.rc, 1, res.out);
    assert.ok(res.out.includes('invisible'), res.out);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('reverse probe: "on" is not a legal override value and fails --check', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-gates-'));
  try {
    const gates = JSON.parse(fs.readFileSync(GATES_PATH, 'utf8'));
    gates.roles.main.overrides['dev-flow'] = 'on';
    const p = path.join(tmp, 'gates.json');
    fs.writeFileSync(p, JSON.stringify(gates), 'utf8');
    const res = run(['--check', '--gates', p]);
    assert.equal(res.rc, 1, res.out);
    assert.ok(res.out.includes('has invalid value'), res.out);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('reverse probe: deleting a required role fails --check', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-gates-'));
  try {
    const gates = JSON.parse(fs.readFileSync(GATES_PATH, 'utf8'));
    delete gates.roles.main;
    const p = path.join(tmp, 'gates.json');
    fs.writeFileSync(p, JSON.stringify(gates), 'utf8');
    const res = run(['--check', '--gates', p]);
    assert.equal(res.rc, 1, res.out);
    assert.ok(res.out.includes('missing required role: main'), res.out);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('--emit for implementer covers all 33 skills as user-invocable-only, never off', () => {
  const res = run(['--emit', '--role', 'implementer']);
  assert.equal(res.rc, 0, res.out);
  const parsed = JSON.parse(res.out);
  assert.deepEqual(Object.keys(parsed), ['skillOverrides']);
  assert.equal(Object.keys(parsed.skillOverrides).length, 33);
  assert.ok(Object.values(parsed.skillOverrides).every((v) => v === 'user-invocable-only'));
});

test('--emit foreman emits empty overrides (full listing)', () => {
  const res = run(['--emit', '--role', 'foreman']);
  assert.equal(res.rc, 0, res.out);
  assert.deepEqual(JSON.parse(res.out), { skillOverrides: {} });
});

test('--emit unknown role exits 2', () => {
  const res = run(['--emit', '--role', 'bogus']);
  assert.equal(res.rc, 2, res.out);
});

test('--emit --out under the real config dir is refused (exit 2)', () => {
  const real = path.join(os.homedir(), '.claude', 'skill-gates.json');
  const res = run(['--emit', '--role', 'main', '--out', real]);
  assert.equal(res.rc, 2, res.out);
  assert.ok(res.out.includes('real Claude config dir'), res.out);
});

test('--emit --out to a sandbox dir writes the settings file', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-gates-out-'));
  try {
    const out = path.join(tmp, 'settings.json');
    const res = run(['--emit', '--role', 'main', '--out', out]);
    assert.equal(res.rc, 0, res.out);
    const parsed = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.equal(Object.keys(parsed.skillOverrides).length, 9);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('isRealConfigPath matches the real config dir and its children only', () => {
  assert.equal(isRealConfigPath(path.join(os.homedir(), '.claude', 'x.json')), true);
  assert.equal(isRealConfigPath(path.join(os.homedir(), '.claude-other', 'x.json')), false);
  assert.equal(isRealConfigPath('/tmp/sandbox-settings.json'), false);
});

test('reverse probe: --emit --out into a nonexistent dir exits 2, not a crash', () => {
  // fs.writeFileSync throws ENOENT (string error.code); main() must map it to 2.
  const res = run(['--emit', '--role', 'main', '--out', '/nonexistent-dir-xyz/settings.json']);
  assert.equal(res.rc, 2, res.out);
  assert.ok(!res.out.includes('ERR_INVALID_ARG_TYPE'), res.out);
  assert.ok(res.out.includes('ENOENT'), res.out);
});

test('reverse probe: --emit with an unreadable --gates file exits 2, not a crash', () => {
  const res = run(['--emit', '--role', 'main', '--gates', '/nonexistent-dir-xyz/gates.json']);
  assert.equal(res.rc, 2, res.out);
  assert.ok(!res.out.includes('ERR_INVALID_ARG_TYPE'), res.out);
});

test('reverse probe: --measure with an unreadable --gates file exits 2, not a crash', () => {
  const res = run(['--measure', '--gates', '/nonexistent-dir-xyz/gates.json']);
  assert.equal(res.rc, 2, res.out);
  assert.ok(!res.out.includes('ERR_INVALID_ARG_TYPE'), res.out);
});

test('isRealConfigPath resolves a symlink into the real config dir (no lexical bypass)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-gates-link-'));
  try {
    const link = path.join(tmp, 'claude-link');
    fs.symlinkSync(path.join(os.homedir(), '.claude'), link, 'dir');
    assert.equal(isRealConfigPath(path.join(link, 'x.json')), true);
    assert.equal(isRealConfigPath(link), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('isRealConfigPath resolves a symlinked real config dir itself (profile dir target)', () => {
  // The real config dir -> profile dir; --out targeting the profile dir must be refused.
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-gates-home-'));
  const profile = path.join(fakeHome, 'profile');
  fs.mkdirSync(profile);
  try {
    fs.symlinkSync(profile, path.join(fakeHome, '.claude'), 'dir');
    // Point HOME at the fake home and ask the child CLI to refuse the profile path.
    const res = run(['--emit', '--role', 'main', '--out', path.join(profile, 'x.json')], { HOME: fakeHome });
    assert.equal(res.rc, 2, res.out);
    assert.ok(res.out.includes('real Claude config dir'), res.out);
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('--emit --out through a symlinked dir into the real config dir is refused (exit 2)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-gates-link-'));
  try {
    const link = path.join(tmp, 'claude-link');
    fs.symlinkSync(path.join(os.homedir(), '.claude'), link, 'dir');
    const res = run(['--emit', '--role', 'main', '--out', path.join(link, 'x.json')]);
    assert.equal(res.rc, 2, res.out);
    assert.ok(res.out.includes('real Claude config dir'), res.out);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('isRealConfigPath compares case-insensitively on darwin/win32 only', () => {
  const upper = path.join(os.homedir(), '.CLAUDE', 'x.json');
  const original = process.platform;
  try {
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    assert.equal(isRealConfigPath(upper), true);
    Object.defineProperty(process, 'platform', { value: 'linux' });
    assert.equal(isRealConfigPath(upper), false);
  } finally {
    Object.defineProperty(process, 'platform', { value: original });
  }
});

test('isRealConfigPath does not flag a symlink to a sibling sandbox dir', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-gates-safe-'));
  try {
    const real = path.join(tmp, 'sandbox');
    fs.mkdirSync(real);
    const link = path.join(tmp, 'sandbox-link');
    fs.symlinkSync(real, link, 'dir');
    assert.equal(isRealConfigPath(path.join(link, 'x.json')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('reverse probe: win32 link targets restart at their OWN root (cross-drive, UNC)', () => {
  // Review finding: resolving D:\alias\settings.json where D:\alias ->
  // C:\srv\u\.claude must restart at the TARGET's root C:\. Reusing the
  // output's root (D:\) or keeping the drive component as an ordinary segment
  // resolves the write outside the config dir and slips the guard.
  const pathWin32 = require('node:path/win32');
  const cross = splitLinkTarget('C:\\srv\\u\\.claude', pathWin32);
  assert.equal(cross.root, 'C:\\');
  assert.deepEqual(cross.parts, ['srv', 'u', '.claude']);
  // UNC share target: the root is the share itself, dropped from the segments.
  const unc = splitLinkTarget('\\\\files\\share\\.claude', pathWin32);
  assert.equal(unc.root, '\\\\files\\share\\');
  assert.deepEqual(unc.parts, ['.claude']);
  // win32 accepts either separator; relative targets append in place (root null).
  const rel = splitLinkTarget('sub\\deep/.claude', pathWin32);
  assert.equal(rel.root, null);
  assert.deepEqual(rel.parts, ['sub', 'deep', '.claude']);
  // POSIX default is unchanged: an absolute target restarts at /.
  const posix = splitLinkTarget('/srv/u/.claude');
  assert.equal(posix.root, '/');
  assert.deepEqual(posix.parts, ['srv', 'u', '.claude']);
  const posixRel = splitLinkTarget('rel/./x.json');
  assert.equal(posixRel.root, null);
  assert.deepEqual(posixRel.parts, ['rel', 'x.json']);
});

test('isRealConfigPath follows a symlink inside a dangling link target', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-gates-nested-'));
  try {
    const alias = path.join(tmp, 'alias');
    fs.symlinkSync(path.join(os.homedir(), '.claude'), alias, 'dir');
    const link = path.join(tmp, 'output');
    fs.symlinkSync(path.join(alias, 'skill-gates-nested-target.json'), link, 'file');
    assert.equal(isRealConfigPath(link), true);
    // `..` applies to where the alias points, not to the alias's own parent.
    const up = path.join(tmp, 'up');
    fs.symlinkSync(['alias', '..', '.claude', 'x.json'].join(path.sep), up, 'file');
    assert.equal(isRealConfigPath(up), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('isRealConfigPath resolves a dangling symlink into the real config dir (writeFileSync follows it)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-gates-dangle-'));
  try {
    const link = path.join(tmp, 'settings.json');
    const victim = path.join(os.homedir(), '.claude', 'skill-gates-dangling-target.json');
    fs.symlinkSync(victim, link, 'file');
    // Pure check — nothing is written; the link target does not exist yet.
    assert.equal(isRealConfigPath(link), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('reverse probe: --emit --out through a dangling symlink into the real config dir is refused (exit 2)', () => {
  // The link exists but its target does not; writeFileSync follows the link
  // and creates the target inside the config dir unless the guard resolves it.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-gates-dangle-'));
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-gates-dhome-'));
  const fakeClaude = path.join(fakeHome, '.claude');
  fs.mkdirSync(fakeClaude);
  try {
    const link = path.join(tmp, 'settings.json');
    const victim = path.join(fakeClaude, 'new-settings.json');
    fs.symlinkSync(victim, link, 'file');
    const res = run(['--emit', '--role', 'main', '--out', link], { HOME: fakeHome });
    assert.equal(res.rc, 2, res.out);
    assert.ok(res.out.includes('real Claude config dir'), res.out);
    assert.equal(fs.existsSync(victim), false, 'dangling link target must not be created inside the config dir');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('reverse probe: --emit --out with ".." after a symlinked dir into the real config dir is refused (exit 2)', () => {
  // Built by string concat on purpose: path.join would collapse the ".." and
  // hand the script an already-normalized path — that normalization IS the
  // bypass, since the write resolves the ".." after following the link.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-gates-dotdot-'));
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-gates-dothome-'));
  const fakeClaude = path.join(fakeHome, '.claude');
  fs.mkdirSync(fakeClaude, { recursive: true });
  try {
    const alias = path.join(tmp, 'alias');
    fs.symlinkSync(fakeClaude, alias, 'dir');
    const out = `${alias}${path.sep}..${path.sep}.claude${path.sep}settings.json`;
    const victim = path.join(fakeClaude, 'settings.json');
    const res = run(['--emit', '--role', 'main', '--out', out], { HOME: fakeHome });
    assert.equal(res.rc, 2, res.out);
    assert.ok(res.out.includes('real Claude config dir'), res.out);
    assert.equal(fs.existsSync(victim), false, 'the ".." path must not create a file inside the config dir');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('reverse probe: --emit --out through a hard link to an existing file is refused (exit 2)', () => {
  // A hard link is a second name for the same inode. No path comparison can
  // see it, and writeFileSync truncates through it — so the victim below stands
  // in for a config file and must survive untouched.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-gates-hardlink-'));
  try {
    const victim = path.join(tmp, 'victim-settings.json');
    fs.writeFileSync(victim, '{"keep":"me"}\n', 'utf8');
    const out = path.join(tmp, 'sandbox-settings.json');
    fs.linkSync(victim, out);
    const res = run(['--emit', '--role', 'main', '--out', out]);
    assert.equal(res.rc, 2, res.out);
    assert.ok(res.out.includes('hard link'), res.out);
    assert.equal(fs.readFileSync(victim, 'utf8'), '{"keep":"me"}\n', 'the linked file must be left untouched');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('reverse probe: --emit --out into a CLAUDE_CONFIG_DIR profile dir is refused (exit 2)', () => {
  // Review finding: the guard knew only the home config dir. A seat that selects
  // a profile dir with CLAUDE_CONFIG_DIR could point --out at that dir's
  // settings.json and truncate the settings a live session reads. The write must
  // be refused and the victim file must survive untouched.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-gates-cfgdir-'));
  try {
    const profile = path.join(tmp, 'profile');
    fs.mkdirSync(profile);
    const victim = path.join(profile, 'settings.json');
    fs.writeFileSync(victim, '{"keep":"me"}\n', 'utf8');
    const res = run(['--emit', '--role', 'main', '--out', victim], { CLAUDE_CONFIG_DIR: profile });
    assert.equal(res.rc, 2, res.out);
    assert.ok(res.out.includes('real Claude config dir'), res.out);
    assert.equal(fs.readFileSync(victim, 'utf8'), '{"keep":"me"}\n', 'the profile settings.json must be left untouched');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('isRealConfigPath protects the CLAUDE_CONFIG_DIR dir and still protects the home config dir', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-gates-cfgdir-pure-'));
  try {
    const profile = path.join(tmp, 'profile');
    fs.mkdirSync(profile);
    const env = { CLAUDE_CONFIG_DIR: profile };
    assert.equal(isRealConfigPath(path.join(profile, 'settings.json'), env), true);
    // The union, not either-or: selecting a profile dir must not unprotect the
    // home config dir.
    assert.equal(isRealConfigPath(path.join(os.homedir(), '.claude', 'x.json'), env), true);
    // A sandbox dir is still writable even with a profile dir selected.
    assert.equal(isRealConfigPath(path.join(tmp, 'sandbox', 'settings.json'), env), false);
    // An empty/whitespace override means "not set", per the autocompact-window precedence.
    assert.deepEqual(configDirs({ CLAUDE_CONFIG_DIR: '   ' }), [path.join(os.homedir(), '.claude')]);
    assert.deepEqual(configDirs({}), [path.join(os.homedir(), '.claude')]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('isRealConfigPath treats a filesystem-root CLAUDE_CONFIG_DIR as containing every absolute path', () => {
  const root = path.parse(path.join(os.tmpdir(), 'x')).root;
  const env = { CLAUDE_CONFIG_DIR: root };
  assert.equal(isRealConfigPath(root, env), true);
  assert.equal(isRealConfigPath(path.join(root, 'tmp', 'settings.json'), env), true);
  assert.equal(isRealConfigPath(path.join(os.homedir(), '.claude', 'x.json'), env), true);
});

test('reverse probe: relative CLAUDE_CONFIG_DIR with ".." through a symlink protects the filesystem-resolved profile dir (exit 2)', () => {
  // Review finding: configDirs trimmed the override and collapsed relative
  // paths (path.resolve) BEFORE symlinks were resolved, so
  // `alias/../profile` was named as <cwd>/profile while the kernel resolves
  // it to the alias target's parent — an --out to the REAL profile's
  // settings.json slipped through and truncated it. The value must be
  // preserved and resolved in filesystem order.
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-gates-norm-'));
  const cwdDir = path.join(base, 'cwd');
  const outside = path.join(base, 'outside');
  const realProfile = path.join(base, 'profile');
  fs.mkdirSync(cwdDir);
  fs.mkdirSync(outside);
  fs.mkdirSync(realProfile);
  const victim = path.join(realProfile, 'settings.json');
  fs.writeFileSync(victim, '{"keep":"me"}\n', 'utf8');
  fs.symlinkSync(outside, path.join(cwdDir, 'alias'), 'dir');
  try {
    // Filesystem order: cwd/alias -> outside, outside/.. -> base, so the
    // selected profile is base/profile — not the lexically collapsed
    // base/cwd/profile. Built by string concat on purpose: path.join would
    // collapse the ".." and normalize the bypass away.
    const relProfile = ['alias', '..', 'profile'].join(path.sep);
    const res = run(['--emit', '--role', 'main', '--out', victim], { CLAUDE_CONFIG_DIR: relProfile }, cwdDir);
    assert.equal(res.rc, 2, res.out);
    assert.ok(res.out.includes('real Claude config dir'), res.out);
    assert.equal(fs.readFileSync(victim, 'utf8'), '{"keep":"me"}\n', 'the profile settings.json must be left untouched');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('computeRoleListing: name-only keeps the skill discoverable; only user-invocable-only/off drop bytes', () => {
  const sizes = { a: { bytes: 10, chars: 9 }, b: { bytes: 20, chars: 18 } };
  const row = computeRoleListing(sizes, { a: 'name-only' });
  assert.deepEqual(row.on, ['a', 'b']);
  assert.deepEqual(row.off, []);
  assert.equal(row.listing_chars, 18);
  assert.equal(row.listing_bytes, 20);
  const row2 = computeRoleListing(sizes, { a: 'user-invocable-only' });
  assert.equal(row2.listing_bytes, 20);
  assert.equal(row2.saved_bytes, 10);
});

test('shipped gates cover exactly the skills on disk (no drift)', () => {
  const sizes = loadSkillSizes(REPO_ROOT);
  const gates = loadGates(GATES_PATH);
  assert.deepEqual(Object.keys(gates.roles).sort(), ['foreman', 'implementer', 'main']);
  for (const role of ['implementer', 'main']) {
    const keys = Object.keys(gates.roles[role].overrides).sort();
    const expected = role === 'implementer'
      ? Object.keys(sizes).sort()
      : keys; // main is a subset by design; unknown keys are caught by --check
    if (role === 'implementer') assert.deepEqual(keys, expected);
    else for (const k of keys) assert.ok(Object.prototype.hasOwnProperty.call(sizes, k), k);
  }
});
