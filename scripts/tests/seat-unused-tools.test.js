#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { test } = require('node:test');

const SCRIPT = path.join(__dirname, '../seat-unused-tools.js');
const { bareSkillName, mcpServerFromToolName, applyToSettingsObject, disabledFromSettings, isAccountConfigPath } =
  require('../seat-unused-tools');

function run(args, overrides = {}) {
  const env = { ...process.env, ...overrides };
  if (env.CLAUDE_CONFIG_DIR === undefined) delete env.CLAUDE_CONFIG_DIR;
  try {
    return { rc: 0, out: execFileSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', timeout: 15000, env }) };
  } catch (err) {
    return { rc: err.status ?? 1, out: (err.stdout || '') + (err.stderr || '') };
  }
}

function mkFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-unused-'));
  const transcripts = path.join(root, 'transcripts');
  const skills = path.join(root, 'skills');
  fs.mkdirSync(path.join(transcripts, 'sub'), { recursive: true });
  for (const name of ['alpha', 'beta', 'gamma']) {
    fs.mkdirSync(path.join(skills, name), { recursive: true });
    fs.writeFileSync(path.join(skills, name, 'SKILL.md'), '# x\n');
  }
  fs.mkdirSync(path.join(skills, 'nodoc'), { recursive: true }); // no SKILL.md: not in universe
  const line = (ts, content) => JSON.stringify({ timestamp: ts, message: { content } });
  fs.writeFileSync(path.join(transcripts, 'a.jsonl'), [
    line('2026-12-29T10:00:00.000Z', [
      { type: 'tool_use', name: 'mcp__fleet__send', input: { text: 'secret content must not leak' } },
      { type: 'tool_use', name: 'Skill', input: { skill: 'autopilot:alpha' } },
    ]),
    // outside the 7-day window from --now 2026-12-30: beta must count as unused
    line('2026-12-20T10:00:00.000Z', [{ type: 'tool_use', name: 'Skill', input: { skill: 'beta' } }]),
    'not json',
  ].join('\n') + '\n');
  fs.writeFileSync(path.join(transcripts, 'sub', 'b.jsonl'),
    line('2026-12-29T11:00:00.000Z', [{ type: 'tool_use', name: 'mcp__grok__search', input: {} }]) + '\n');
  return { root, transcripts, skills };
}

test('TSV: one row, window cutoff, namespace normalization, subdir scan', () => {
  const { transcripts, skills } = mkFixture();
  const r = run(['--seat', 'test-seat', '--transcripts-dir', transcripts, '--skills-dir', skills,
    '--mcp-servers', 'fleet,grok,unused-one', '--days', '7', '--now', '2026-12-30T12:00:00.000Z']);
  assert.equal(r.rc, 0, r.out);
  assert.equal(r.out.trim(), 'test-seat\tunused-one\tbeta,gamma');
  assert.ok(!r.out.includes('secret'), 'transcript content must never leak');
});

test('--json reports used and unused', () => {
  const { transcripts, skills } = mkFixture();
  const r = run(['--seat', 's', '--transcripts-dir', transcripts, '--skills-dir', skills,
    '--mcp-servers', 'fleet', '--days', '7', '--now', '2026-12-30T12:00:00.000Z', '--json']);
  assert.equal(r.rc, 0, r.out);
  const j = JSON.parse(r.out);
  assert.deepEqual(j.used_mcp, ['fleet', 'grok']);
  assert.deepEqual(j.used_skills, ['alpha']);
  assert.deepEqual(j.unused_mcp, []);
  assert.deepEqual(j.unused_skills, ['beta', 'gamma']);
});

test('already-disabled items are excluded and --settings mcpServers joins the universe', () => {
  const { root, transcripts, skills } = mkFixture();
  const settings = path.join(root, 'settings.local.json');
  fs.writeFileSync(settings, JSON.stringify({
    mcpServers: { plug: {} },
    permissions: { deny: ['mcp__easel__*'] },
    skillOverrides: { gamma: 'off' },
  }));
  const r = run(['--seat', 's', '--transcripts-dir', transcripts, '--skills-dir', skills,
    '--mcp-servers', 'fleet,easel', '--settings', settings,
    '--days', '7', '--now', '2026-12-30T12:00:00.000Z']);
  assert.equal(r.rc, 0, r.out);
  assert.equal(r.out.trim(), 's\tplug\tbeta');
});

test('--apply writes deny + skillOverrides off, preserves other keys, idempotent', () => {
  const { root, transcripts, skills } = mkFixture();
  const settings = path.join(root, 'settings.local.json');
  fs.writeFileSync(settings, JSON.stringify({ env: { K: 'v' }, permissions: { deny: ['Bash'] }, skillOverrides: { keep: 'off' } }, null, 2));
  const args = ['--seat', 's', '--transcripts-dir', transcripts, '--skills-dir', skills,
    '--mcp-servers', 'fleet,unused-one', '--settings', settings,
    '--days', '7', '--now', '2026-12-30T12:00:00.000Z', '--account-base', path.join(root, 'account'), '--apply'];
  assert.equal(run(args).rc, 0);
  const first = fs.readFileSync(settings, 'utf8');
  assert.equal(run(args).rc, 0);
  assert.equal(fs.readFileSync(settings, 'utf8'), first, 'second --apply must be a no-op');
  const j = JSON.parse(first);
  assert.deepEqual(j.permissions.deny, ['Bash', 'mcp__unused-one__*']);
  assert.equal(j.skillOverrides.beta, 'off');
  assert.equal(j.skillOverrides.gamma, 'off');
  assert.equal(j.skillOverrides.keep, 'off');
  assert.deepEqual(j.env, { K: 'v' });
});

test('--apply refuses account-layer config paths', () => {
  const fakeHome = path.join(os.tmpdir(), 'fake-home-unused');
  const target = path.join(fakeHome, '.claude', 'settings.local.json');
  const r = run(['--seat', 's', '--transcripts-dir', fs.mkdtempSync(path.join(os.tmpdir(), 'seat-empty-')),
    '--apply', '--settings', target], { HOME: fakeHome, CLAUDE_CONFIG_DIR: path.dirname(target) });
  assert.equal(r.rc, 2);
  assert.match(r.out, /refusing to write account-layer config/);
  assert.equal(isAccountConfigPath(target, { home: fakeHome }), true);
  assert.equal(isAccountConfigPath(path.join(os.tmpdir(), 'proj', 'settings.local.json'), { home: fakeHome }), false);
});

test('account settings remain readable without --apply', () => {
  const { root, transcripts } = mkFixture();
  const settings = path.join(root, 'settings.local.json');
  const original = '{"mcpServers":{"example":{}}}';
  fs.writeFileSync(settings, original);
  const r = run(['--seat', 's', '--transcripts-dir', transcripts, '--settings', settings, '--json'],
    { CLAUDE_CONFIG_DIR: root });
  assert.equal(r.rc, 0, r.out);
  assert.deepEqual(JSON.parse(r.out).unused_mcp, ['example']);
  assert.equal(fs.readFileSync(settings, 'utf8'), original);
});

test('--apply requires a nonblank account directory', () => {
  const { root, transcripts } = mkFixture();
  const settings = path.join(root, 'settings.local.json');
  const args = ['--seat', 's', '--transcripts-dir', transcripts, '--settings', settings, '--apply'];
  for (const configDir of [undefined, '', '   ']) {
    const r = run(args, { CLAUDE_CONFIG_DIR: configDir });
    assert.equal(r.rc, 2);
    assert.match(r.out, /--account-base.*CLAUDE_CONFIG_DIR/);
    assert.equal(fs.existsSync(settings), false);
  }
});

test('--account-base rejects blank values even with a config directory', () => {
  const { root, transcripts } = mkFixture();
  for (const value of ['', '   ']) {
    const r = run(['--seat', 's', '--transcripts-dir', transcripts, '--account-base', value],
      { CLAUDE_CONFIG_DIR: root });
    assert.equal(r.rc, 2);
    assert.match(r.out, /--account-base/);
  }
});

test('--account-base blocks a symlink to an account but permits project writes', () => {
  const { root, transcripts } = mkFixture();
  const base = path.join(root, 'account');
  const alias = path.join(root, 'alias');
  fs.mkdirSync(base);
  fs.symlinkSync(base, alias);
  const args = ['--seat', 's', '--transcripts-dir', transcripts, '--apply', '--account-base', base,
    '--mcp-servers', 'example', '--settings'];
  const env = { CLAUDE_CONFIG_DIR: undefined };
  const blocked = run([...args, path.join(alias, 'settings.local.json')], env);
  assert.equal(blocked.rc, 2);
  assert.match(blocked.out, /refusing to write account-layer config/);
  assert.equal(fs.existsSync(path.join(base, 'settings.local.json')), false);
  const project = path.join(root, 'settings.local.json');
  const allowed = run([...args, project], env);
  assert.equal(allowed.rc, 0, allowed.out);
  assert.deepEqual(JSON.parse(fs.readFileSync(project, 'utf8')).permissions.deny, ['mcp__example__*']);
});

test('--apply protects every --account-base and CLAUDE_CONFIG_DIR', () => {
  const { root, transcripts } = mkFixture();
  const bases = ['first', 'second', 'config'].map(name => path.join(root, name));
  for (const base of bases) {
    const target = path.join(base, 'sub', 'settings.local.json');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const r = run(['--seat', 's', '--transcripts-dir', transcripts, '--apply', '--settings', target,
      '--account-base', bases[0], '--account-base', bases[1]], { CLAUDE_CONFIG_DIR: bases[2] });
    assert.equal(r.rc, 2, base);
    assert.match(r.out, /refusing to write account-layer config/);
    assert.equal(fs.existsSync(target), false);
  }
});

test('isAccountConfigPath combines explicit bases, configDir and home and ignores blanks', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-base-'));
  const base = path.join(root, 'account');
  const configDir = path.join(root, 'config');
  const opts = { accountBases: [base], configDir, home: root };
  for (const dir of [base, configDir, path.join(root, '.claude'), path.join(root, '.claude-profiles')]) {
    assert.equal(isAccountConfigPath(path.join(dir, 'settings.local.json'), opts), true, dir);
  }
  assert.equal(isAccountConfigPath(configDir, { accountBases: [], configDir }), true);
  assert.equal(isAccountConfigPath(path.join(root, 'account-other'), opts), false);
  for (const blank of ['', '   ']) {
    assert.equal(isAccountConfigPath(path.resolve(blank), { accountBases: [blank], configDir: blank }), false);
  }
});

test('without explicit home, HOME does not add account bases', (t) => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-home-'));
  const prev = process.env.HOME;
  t.after(() => {
    if (prev === undefined) delete process.env.HOME;
    else process.env.HOME = prev;
  });
  process.env.HOME = fakeHome;
  const target = path.join(fakeHome, '.claude', 'settings.local.json');
  assert.equal(isAccountConfigPath(target, { configDir: null }), false);
  assert.equal(isAccountConfigPath(target, { configDir: path.dirname(target) }), true);
});

test('pure helpers', () => {
  assert.equal(bareSkillName('autopilot:handoff'), 'handoff');
  assert.equal(bareSkillName('plain'), 'plain');
  assert.equal(mcpServerFromToolName('mcp__claude-artifacts__*'), 'claude-artifacts');
  assert.equal(mcpServerFromToolName('Bash'), null);
  assert.deepEqual(disabledFromSettings({ permissions: { deny: ['mcp__easel__*'] }, skillOverrides: { x: 'off', y: 'name-only' } }),
    { mcp: new Set(['easel']), skills: new Set(['x']) });
  const src = { permissions: { deny: [] }, skillOverrides: {} };
  const out = applyToSettingsObject(src, { unusedMcp: ['a'], unusedSkills: ['s1'] });
  assert.deepEqual(src.permissions.deny, [], 'input must not be mutated');
  assert.deepEqual(out.permissions.deny, ['mcp__a__*']);
  assert.equal(out.skillOverrides.s1, 'off');
});

test('>512MiB sparse file does not blow the string limit and still lists unused', () => {
  const { transcripts, skills } = mkFixture();
  const big = path.join(transcripts, 'big.jsonl');
  const fd = fs.openSync(big, 'w');
  fs.writeSync(fd, JSON.stringify({ timestamp: '2026-12-29T10:00:00.000Z', message: { content: [] } }) + '\n');
  // 稀疏擴充到 520MiB：整份讀成字串會撞 V8 上限，流式讀不受影響。
  fs.ftruncateSync(fd, 520 * 1024 * 1024);
  fs.writeSync(fd, '\n' + JSON.stringify({ timestamp: '2026-12-29T12:00:00.000Z', message: { content: [{ type: 'tool_use', name: 'mcp__late__ping', input: {} }] } }) + '\n', 520 * 1024 * 1024);
  fs.closeSync(fd);
  const r = run(['--seat', 's', '--transcripts-dir', transcripts, '--skills-dir', skills,
    '--mcp-servers', 'fleet,late,never', '--days', '7', '--now', '2026-12-30T12:00:00.000Z', '--json']);
  assert.equal(r.rc, 0, r.out);
  const j = JSON.parse(r.out);
  assert.deepEqual(j.used_mcp, ['fleet', 'grok', 'late']);
  assert.deepEqual(j.unused_mcp, ['never']);
});

test('single-tool deny does not count as server disabled; future and null records handled', () => {
  const { root, transcripts, skills } = mkFixture();
  const settings = path.join(root, 'settings.local.json');
  fs.writeFileSync(settings, JSON.stringify({ permissions: { deny: ['mcp__easel__delete'] } }));
  fs.appendFileSync(path.join(transcripts, 'a.jsonl'),
    'null\n' +
    JSON.stringify({ timestamp: '2027-01-01T00:00:00.000Z', message: { content: [{ type: 'tool_use', name: 'mcp__future__ping', input: {} }] } }) + '\n');
  const r = run(['--seat', 's', '--transcripts-dir', transcripts, '--skills-dir', skills,
    '--mcp-servers', 'easel,future', '--settings', settings,
    '--days', '7', '--now', '2026-12-30T12:00:00.000Z', '--json']);
  assert.equal(r.rc, 0, r.out);
  const j = JSON.parse(r.out);
  assert.deepEqual(j.unused_mcp, ['easel', 'future']);
  assert.deepEqual(disabledFromSettings({ permissions: { deny: ['mcp__easel__delete', 'mcp__grok__*'] } }).mcp, new Set(['grok']));
});

test('--apply preserves existing file mode and refuses symlinked account path', () => {
  const { root, transcripts, skills } = mkFixture();
  const settings = path.join(root, 'settings.local.json');
  fs.writeFileSync(settings, JSON.stringify({}));
  fs.chmodSync(settings, 0o600);
  const r = run(['--seat', 's', '--transcripts-dir', transcripts, '--skills-dir', skills,
    '--mcp-servers', 'unused-one', '--settings', settings,
    '--days', '7', '--now', '2026-12-30T12:00:00.000Z', '--account-base', path.join(root, 'account'), '--apply']);
  assert.equal(r.rc, 0, r.out);
  assert.equal(fs.statSync(settings).mode & 0o777, 0o600);

  const fakeHome = path.join(os.tmpdir(), 'fake-home-symlink-unused');
  fs.rmSync(fakeHome, { recursive: true, force: true });
  fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
  const alias = path.join(fakeHome, 'alias');
  fs.symlinkSync(path.join(fakeHome, '.claude'), alias);
  assert.equal(isAccountConfigPath(path.join(alias, 'settings.local.json'), { home: fakeHome }), true);
  assert.equal(isAccountConfigPath(path.join(fakeHome, '.claude-profiles', 'work', 'settings.local.json'), { home: fakeHome }), true);
  // 帳號層的 symlink 指向專案外檔：父目錄仍在帳號層，要擋。
  const outside = path.join(fakeHome, 'outside-settings.local.json');
  fs.writeFileSync(outside, '{}');
  fs.symlinkSync(outside, path.join(fakeHome, '.claude', 'link.local.json'));
  assert.equal(isAccountConfigPath(path.join(fakeHome, '.claude', 'link.local.json'), { home: fakeHome }), true);
  assert.equal(isAccountConfigPath(outside, { home: fakeHome }), false);
  const { applySettings } = require('../seat-unused-tools');
  assert.throws(() => applySettings(path.join(root, 'settings.json'), { unusedMcp: [], unusedSkills: [] }), /settings\.local\.json/);
});

test('line limit is in bytes: multi-byte line over 32MiB bytes is dropped', () => {
  const { transcripts, skills } = mkFixture();
  const big = path.join(transcripts, 'mb.jsonl');
  const fd = fs.openSync(big, 'w');
  // 12M × 3 bytes = 36MiB bytes, but only 12M UTF-16 units — char-length check would keep it.
  fs.writeSync(fd, Buffer.from('{"timestamp":"2026-12-29T10:00:00.000Z","message":{"content":[{"type":"tool_use","name":"mcp__mb__ping","input":{"x":"' + '€'.repeat(12 * 1024 * 1024) + '"}}]}}\n'));
  fs.writeSync(fd, JSON.stringify({ timestamp: '2026-12-29T10:00:00.000Z', message: { content: [{ type: 'tool_use', name: 'mcp__after__ping', input: {} }] } }) + '\n');
  fs.closeSync(fd);
  const r = run(['--seat', 's', '--transcripts-dir', transcripts, '--skills-dir', skills,
    '--mcp-servers', 'mb,after', '--days', '7', '--now', '2026-12-30T12:00:00.000Z', '--json']);
  assert.equal(r.rc, 0, r.out);
  const j = JSON.parse(r.out);
  assert.deepEqual(j.used_mcp, ['after', 'fleet', 'grok']);
});

test('server names containing __, symlinked skill dirs, --apply initializes missing settings', () => {
  const { root, transcripts, skills } = mkFixture();
  fs.appendFileSync(path.join(transcripts, 'a.jsonl'),
    JSON.stringify({ timestamp: '2026-12-29T10:00:00.000Z', message: { content: [{ type: 'tool_use', name: 'mcp__data__warehouse__query', input: {} }] } }) + '\n');
  const shared = path.join(root, 'shared-skill');
  fs.mkdirSync(shared, { recursive: true });
  fs.writeFileSync(path.join(shared, 'SKILL.md'), '# x\n');
  fs.symlinkSync(shared, path.join(skills, 'linked-skill'));
  const settings = path.join(root, 'settings.local.json'); // intentionally missing
  const r = run(['--seat', 's', '--transcripts-dir', transcripts, '--skills-dir', skills,
    '--mcp-servers', 'data__warehouse,other', '--settings', settings,
    '--days', '7', '--now', '2026-12-30T12:00:00.000Z', '--account-base', path.join(root, 'account'), '--apply', '--json']);
  assert.equal(r.rc, 0, r.out);
  const j = JSON.parse(r.out);
  assert.deepEqual(j.used_mcp, ['data__warehouse', 'fleet', 'grok']);
  assert.deepEqual(j.unused_mcp, ['other']);
  assert.ok(j.unused_skills.includes('linked-skill'), 'symlinked skill dir counts');
  const written = JSON.parse(fs.readFileSync(settings, 'utf8'));
  assert.deepEqual(written.permissions.deny, ['mcp__other__*']);

  // 歧義前綴 foo / foo__bar：mcp__foo__bar__query 保守算兩者都用過。
  fs.appendFileSync(path.join(transcripts, 'a.jsonl'),
    JSON.stringify({ timestamp: '2026-12-29T10:00:00.000Z', message: { content: [{ type: 'tool_use', name: 'mcp__foo__bar__query', input: {} }] } }) + '\n');
  const amb = run(['--seat', 's', '--transcripts-dir', transcripts, '--skills-dir', skills,
    '--mcp-servers', 'foo,foo__bar', '--days', '7', '--now', '2026-12-30T12:00:00.000Z', '--json']);
  assert.equal(amb.rc, 0, amb.out);
  assert.deepEqual(JSON.parse(amb.out).unused_mcp, []);
});

test('missing transcripts-dir exits 2', () => {
  const r = run(['--seat', 's', '--transcripts-dir', '/definitely/not/here']);
  assert.equal(r.rc, 2);
});

test('default 30 days, last-used dates incl subdir, and short record reports actual days', () => {
  const { transcripts, skills } = mkFixture();
  const r = run(['--seat', 's', '--transcripts-dir', transcripts, '--skills-dir', skills,
    '--mcp-servers', 'fleet,grok,unused-one', '--now', '2026-12-30T12:00:00.000Z', '--json']);
  assert.equal(r.rc, 0, r.out);
  const j = JSON.parse(r.out);
  assert.equal(j.days, 30, 'default lookback is 30 days');
  assert.equal(j.record_days, 11, 'earliest record 2026-12-20 -> now 2026-12-30');
  assert.equal(j.effective_days, 11, 'insufficient history reports actual days, not 30');
  assert.equal(j.earliest_record, '2026-12-20T10:00:00.000Z');
  assert.deepEqual(j.last_used_mcp, { fleet: '2026-12-29', grok: '2026-12-29' }, 'subdir/subagent call counted');
  assert.deepEqual(j.last_used_skills, { alpha: '2026-12-29', beta: '2026-12-20' });
  assert.deepEqual(j.unused_mcp, ['unused-one']);
  assert.deepEqual(j.unused_skills, ['gamma'], 'beta within default 30-day window');
  assert.ok(!r.out.includes('secret'));
});

test('last-used date is the latest, not first, occurrence', () => {
  const { root, transcripts, skills } = mkFixture();
  const line = (ts, content) => JSON.stringify({ timestamp: ts, message: { content } });
  fs.appendFileSync(path.join(transcripts, 'a.jsonl'),
    line('2026-12-28T09:00:00.000Z', [{ type: 'tool_use', name: 'mcp__fleet__again', input: {} }]) + '\n');
  const r = run(['--seat', 's', '--transcripts-dir', transcripts, '--skills-dir', skills,
    '--mcp-servers', 'fleet', '--days', '30', '--now', '2026-12-30T12:00:00.000Z', '--json']);
  assert.equal(r.rc, 0, r.out);
  assert.equal(JSON.parse(r.out).last_used_mcp.fleet, '2026-12-29');
});

test('kept: mandatory fleet/autopilot + handoff/closing/review, and source-referenced items with source', () => {
  const { root, transcripts, skills } = mkFixture();
  for (const name of ['handoff', 'finish-flow', 'hetero-review']) {
    fs.mkdirSync(path.join(skills, name), { recursive: true });
    fs.writeFileSync(path.join(skills, name, 'SKILL.md'), '# x\n');
  }
  const refs = path.join(root, 'refs');
  fs.mkdirSync(path.join(refs, 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(refs, 'hooks', 'hook.js'), '// calls mcp__referenced__ping\n');
  fs.writeFileSync(path.join(refs, 'rule.md'), '交接用 skills/gamma/ 與 autopilot:beta\n');
  const r = run(['--seat', 's', '--transcripts-dir', transcripts, '--skills-dir', skills,
    '--mcp-servers', 'fleet,autopilot,referenced,unused-one', '--days', '7',
    '--now', '2026-12-30T12:00:00.000Z', '--keep-source-dir', refs, '--json']);
  assert.equal(r.rc, 0, r.out);
  const j = JSON.parse(r.out);
  assert.deepEqual(j.unused_mcp, ['unused-one']);
  assert.deepEqual(j.unused_skills, [], 'all skills used/kept');
  assert.ok(j.kept_mcp.includes('fleet') && j.kept_mcp.includes('autopilot') && j.kept_mcp.includes('referenced'));
  assert.ok(j.kept_skills.includes('handoff') && j.kept_skills.includes('finish-flow') && j.kept_skills.includes('hetero-review'));
  assert.ok(j.kept_skills.includes('gamma') && j.kept_skills.includes('beta'));
  assert.match(j.kept.mcp.referenced, /hooks[\\/]hook\.js/);
  assert.match(j.kept.skills.gamma, /rule\.md/);
  assert.equal(j.kept.mcp.fleet, 'built-in:must-keep-mcp');
  // --apply must not disable kept items
  const settings = path.join(root, 'settings.local.json');
  fs.writeFileSync(settings, '{}');
  const a = run(['--seat', 's', '--transcripts-dir', transcripts, '--skills-dir', skills,
    '--mcp-servers', 'fleet,autopilot,referenced,unused-one', '--days', '7',
    '--now', '2026-12-30T12:00:00.000Z', '--keep-source-dir', refs, '--settings', settings,
    '--account-base', path.join(root, 'account'), '--apply']);
  assert.equal(a.rc, 0, a.out);
  const written = JSON.parse(fs.readFileSync(settings, 'utf8'));
  assert.deepEqual(written.permissions.deny, ['mcp__unused-one__*']);
  assert.deepEqual(written.skillOverrides, {});
});

test('--apply backs up old file, prints restore command, and restore works', () => {
  const { root, transcripts, skills } = mkFixture();
  const settings = path.join(root, 'settings.local.json');
  const original = JSON.stringify({ env: { K: 'v' } }, null, 2) + '\n';
  fs.writeFileSync(settings, original);
  // run() only captures stdout on success; spawnSync captures stderr too.
  const cp = spawnSync(process.execPath, [SCRIPT, '--seat', 's', '--transcripts-dir', transcripts, '--skills-dir', skills,
    '--mcp-servers', 'unused-one', '--settings', settings, '--days', '7',
    '--now', '2026-12-30T12:00:00.000Z', '--account-base', path.join(root, 'account'), '--apply'],
    { encoding: 'utf8', timeout: 15000, env: { ...process.env, CLAUDE_CONFIG_DIR: undefined } });
  const r = { rc: cp.status ?? 1, out: (cp.stdout || '') + (cp.stderr || '') };
  assert.equal(r.rc, 0, r.out);
  const backups = fs.readdirSync(root).filter((n) => n.startsWith('settings.local.json.bak-'));
  assert.equal(backups.length, 1);
  const backupPath = path.join(root, backups[0]);
  assert.equal(fs.readFileSync(backupPath, 'utf8'), original, 'backup holds pre-apply bytes');
  assert.match(r.out, new RegExp(`restore: cp '${backupPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}' '${settings.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'`));
  // Run the printed restore command verbatim.
  const restoreLine = r.out.split('\n').find((l) => l.startsWith('restore: ')).slice('restore: '.length);
  execFileSync('sh', ['-c', restoreLine], { encoding: 'utf8' });
  assert.equal(fs.readFileSync(settings, 'utf8'), original);
});

test('--snippet and --json settings_snippet carry only unused items', () => {
  const { transcripts, skills } = mkFixture();
  const base = ['--seat', 's', '--transcripts-dir', transcripts, '--skills-dir', skills,
    '--mcp-servers', 'fleet,unused-one', '--days', '7', '--now', '2026-12-30T12:00:00.000Z'];
  const s = run([...base, '--snippet']);
  assert.equal(s.rc, 0, s.out);
  assert.deepEqual(JSON.parse(s.out), {
    permissions: { deny: ['mcp__unused-one__*'] },
    skillOverrides: { beta: 'off', gamma: 'off' },
  });
  const j = run([...base, '--json']);
  assert.deepEqual(JSON.parse(j.out).settings_snippet, JSON.parse(s.out));
});

// stamp is derived from --now, so the first-choice backup name is predictable.
const STAMP = '2026-12-30T12-00-00-000Z';

function mkApplyFixture() {
  const fx = mkFixture();
  const settings = path.join(fx.root, 'settings.local.json');
  const original = JSON.stringify({ env: { K: 'v' } }, null, 2) + '\n';
  fs.writeFileSync(settings, original);
  return { ...fx, settings, original };
}

function runApply(fx) {
  const cp = spawnSync(process.execPath, [SCRIPT, '--seat', 's', '--transcripts-dir', fx.transcripts,
    '--skills-dir', fx.skills, '--mcp-servers', 'unused-one', '--settings', fx.settings, '--days', '7',
    '--now', '2026-12-30T12:00:00.000Z', '--account-base', path.join(fx.root, 'account'), '--apply'],
    { encoding: 'utf8', timeout: 15000, env: { ...process.env, CLAUDE_CONFIG_DIR: undefined } });
  return { rc: cp.status ?? 1, out: (cp.stdout || '') + (cp.stderr || '') };
}

function backupsIn(dir) {
  return fs.readdirSync(dir).filter((n) => n.startsWith('settings.local.json.bak-')).map((n) => path.join(dir, n)).sort();
}

test('backup path collision: an existing backup or planted symlink is never overwritten', () => {
  // (a) first-choice backup name already taken by a real file.
  const a = mkApplyFixture();
  const taken = `${a.settings}.bak-${STAMP}`;
  fs.writeFileSync(taken, 'sentinel: do not clobber\n');
  const ra = runApply(a);
  assert.equal(ra.rc, 0, ra.out);
  assert.equal(fs.readFileSync(taken, 'utf8'), 'sentinel: do not clobber\n', 'existing backup must not be overwritten');
  const freshA = backupsIn(a.root).filter((p) => p !== taken);
  assert.equal(freshA.length, 1, `retry must pick a unique name, saw: ${backupsIn(a.root).join(', ')}`);
  assert.equal(fs.readFileSync(freshA[0], 'utf8'), a.original, 'the new backup holds the pre-apply bytes');
  assert.ok(ra.out.includes(`restore: cp '${freshA[0]}' `), `restore command must name the backup actually written: ${ra.out}`);
  assert.deepEqual(JSON.parse(fs.readFileSync(a.settings, 'utf8')).permissions.deny, ['mcp__unused-one__*']);

  // (b) first-choice backup name is a symlink: the link target must stay untouched.
  const b = mkApplyFixture();
  const victim = path.join(b.root, 'victim.txt');
  fs.writeFileSync(victim, 'victim bytes\n');
  const link = `${b.settings}.bak-${STAMP}`;
  fs.symlinkSync(victim, link);
  const rb = runApply(b);
  assert.equal(rb.rc, 0, rb.out);
  assert.equal(fs.readFileSync(victim, 'utf8'), 'victim bytes\n', 'symlink target must not be written through');
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true, 'the planted symlink must survive as a symlink');
  const freshB = backupsIn(b.root).filter((p) => p !== link);
  assert.equal(freshB.length, 1, `expected one real backup besides the symlink, saw: ${backupsIn(b.root).join(', ')}`);
  assert.equal(fs.lstatSync(freshB[0]).isFile(), true);
  assert.equal(fs.readFileSync(freshB[0], 'utf8'), b.original);
});

test('restore command shell-escapes both paths (single quote in a legal path)', () => {
  const fx = mkApplyFixture();
  const quotedDir = path.join(fx.root, "it's a dir");
  fs.mkdirSync(quotedDir);
  const settings = path.join(quotedDir, 'settings.local.json');
  const original = JSON.stringify({ env: { K: 'v' } }, null, 2) + '\n';
  fs.writeFileSync(settings, original);
  const r = runApply({ ...fx, settings });
  assert.equal(r.rc, 0, r.out);
  const restoreLine = r.out.split('\n').find((l) => l.startsWith('restore: ')).slice('restore: '.length);
  assert.ok(restoreLine.includes(`'\\''`), `single quotes must be escaped, got: ${restoreLine}`);
  const backup = backupsIn(quotedDir)[0];
  assert.ok(backup, 'backup must exist next to the settings file');
  // The raw path contains a quote, so it appears in escaped form, not verbatim.
  const esc = (p) => `'${p.replace(/'/g, `'\\''`)}'`;
  assert.ok(restoreLine.includes(esc(backup)), `restore command must name the escaped backup path: ${restoreLine}`);
  assert.ok(restoreLine.includes(esc(settings)), `restore command must name the escaped target path: ${restoreLine}`);
  // Run the printed command verbatim: it must restore the pre-apply bytes.
  fs.writeFileSync(settings, '{"tampered":true}\n');
  execFileSync('sh', ['-c', restoreLine], { encoding: 'utf8' });
  assert.equal(fs.readFileSync(settings, 'utf8'), original);
});

test('unreadable keep-source aborts before --apply instead of counting as no reference', () => {
  const { scanKeepSources } = require('../seat-unused-tools');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-unused-'));
  const refs = path.join(root, 'refs');
  fs.mkdirSync(refs);
  const target = path.join(refs, 'rule.md');
  fs.writeFileSync(target, '交接用 skills/gamma/\n');

  // Deterministic fault injection (holds even for a uid that can read 0o000):
  // make the read of this one file fail with EACCES; the scan must throw.
  const realRead = fs.readFileSync;
  fs.readFileSync = function patched(p, ...rest) {
    if (String(p) === target) { const e = new Error(`synthetic eaccES: ${target}`); e.code = 'EACCES'; throw e; }
    return realRead.call(fs, p, ...rest);
  };
  let thrown = null;
  try {
    scanKeepSources([refs], { mcpUniverse: new Set(['referenced']), skillUniverse: new Set(['gamma']) });
  } catch (err) { thrown = err; } finally { fs.readFileSync = realRead; }
  assert.ok(thrown, 'a failed keep-source read must throw, not be swallowed');
  assert.match(thrown.message, /keep-source read failed/);
  assert.ok(thrown.message.includes('rule.md'), `error must name the file: ${thrown.message}`);

  // End to end: a genuinely unreadable file stops --apply with exit 2 and
  // leaves settings and backups untouched. Skipped when uid can read 0o000.
  const unreadable = path.join(refs, 'hook.js');
  fs.writeFileSync(unreadable, '// calls mcp__referenced__ping\n');
  fs.chmodSync(unreadable, 0o000);
  let readable = true;
  try { realRead.call(fs, unreadable, 'utf8'); } catch { readable = false; }
  if (!readable) {
    const fx = mkFixture();
    const settings = path.join(fx.root, 'settings.local.json');
    fs.writeFileSync(settings, '{}');
    const r = run(['--seat', 's', '--transcripts-dir', fx.transcripts, '--skills-dir', fx.skills,
      '--mcp-servers', 'fleet,referenced,unused-one', '--days', '7', '--now', '2026-12-30T12:00:00.000Z',
      '--keep-source-dir', refs, '--settings', settings, '--account-base', path.join(fx.root, 'account'), '--apply']);
    assert.equal(r.rc, 2, r.out);
    assert.match(r.out, /keep-source read failed/);
    assert.equal(fs.readFileSync(settings, 'utf8'), '{}', 'settings must not be written when the keep scan failed');
    assert.deepEqual(backupsIn(fx.root), [], 'no backup may be created either');
  }
  fs.chmodSync(unreadable, 0o644);
});
