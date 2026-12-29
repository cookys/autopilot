'use strict';
// model-pool-monotonic.test.js — guard against merge conflict resolution
// silently dropping engines from BUILTIN_ROLE_POOLS (Fleet-Task
// 01MB00Q4N1XYQC8Z3HES2QKA5Y: frozen-branch merge 1bc7dd76d43 dropped the
// opencode-go/kimi-k3.2-flash, claude-sonnet-5-6, MiniMax-M4 and
// kimi-code/k3.2-flash registrations from both mirrored copies).
//
// Pure text parsing only: never require() the pool modules (load side
// effects). Engine identity is `runner:model` (e.g.
// `opencode:opencode-go/kimi-k3.2-flash`). Built-in modules only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const POOL_PATHS = [
  path.join(ROOT, 'scripts', 'lib', 'model-pool.js'),
  path.join(ROOT, 'platforms', 'codex', 'plugin', 'scripts', 'lib', 'model-pool.js'),
];
const POOL_REL_PATHS = [
  'scripts/lib/model-pool.js',
  'platforms/codex/plugin/scripts/lib/model-pool.js',
];

// The four registrations lost in the frozen-branch merge; both copies must
// carry them.
const REQUIRED_ENGINES = Object.freeze([
  'opencode:opencode-go/kimi-k3.2-flash',
  'claude-native:claude-sonnet-5-6',
  'cc-shim:MiniMax-M4',
  'kimi:kimi-code/k3.2-flash',
]);

function builtinSection(text) {
  const start = text.indexOf('const BUILTIN_ROLE_POOLS');
  assert.notEqual(start, -1, 'BUILTIN_ROLE_POOLS not found');
  const next = text.indexOf('\nconst ', start + 1);
  return next === -1 ? text.slice(start) : text.slice(start, next);
}

// Ordered, de-duplicated `runner:model` ids from `{ runner: '…', model: '…' }`
// entries inside BUILTIN_ROLE_POOLS.
// Drop whole-line `//` comments before scanning. A commented-out
// `{ runner: …, model: … }` registration is not a live engine: without
// this, commenting an engine out in both copies would still parse as
// present and pass the identical-set and monotonicity checks. Whole-line
// only (trimmed start), so a `//` inside a string on a code line is never
// cut. The builtin sections of both model-pool.js copies have no
// `/* */` blocks and no string literal containing `//`, so this suffices;
// ENGINE_REMOVED detection in missingEngines reads the raw text, not this.
function stripFullLineComments(text) {
  return text
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('//'))
    .join('\n');
}

function parseEngines(text) {
  const seen = new Set();
  const ids = [];
  const re = /\{\s*runner:\s*(['"])([^'"]+)\1\s*,\s*model:\s*(['"])([^'"]+)\3/g;
  for (const m of builtinSection(stripFullLineComments(text)).matchAll(re)) {
    const id = `${m[2]}:${m[4]}`;
    if (!seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

// Engines present in `baseText` but absent from `currentText`, excluding any
// id the current file explicitly retires with
// `// ENGINE_REMOVED: <runner>:<model>`.
function missingEngines(baseText, currentText) {
  const current = new Set(parseEngines(currentText));
  const removed = new Set(
    [...currentText.matchAll(/\/\/\s*ENGINE_REMOVED:\s*(\S+)/g)].map((m) => m[1]),
  );
  return parseEngines(baseText).filter((id) => !current.has(id) && !removed.has(id));
}

function readBaseText(ref, relPath) {
  const git = spawnSync('git', ['show', `${ref}:${relPath}`], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  if (git.status === 0 && typeof git.stdout === 'string') return git.stdout;
  // Local red-case evidence: a plain file path may be used as the base
  // instead of a git ref (the ref object may not exist in a shallow
  // worktree). Anything else that git cannot read is a skip, never green.
  if (fs.existsSync(ref)) return fs.readFileSync(ref, 'utf8');
  return null;
}

test('A: both model-pool.js copies carry the identical engine set', () => {
  const sets = POOL_PATHS.map((p) => {
    const ids = parseEngines(fs.readFileSync(p, 'utf8'));
    assert.ok(ids.length > 0, `no engines parsed from ${p}`);
    return ids;
  });
  assert.deepEqual(
    [...sets[1]].sort(),
    [...sets[0]].sort(),
    'mirrored model-pool.js engine sets differ',
  );
  for (const required of REQUIRED_ENGINES) {
    for (const ids of sets) {
      assert.ok(ids.includes(required), `missing required engine ${required}`);
    }
  }
});

test('B: engine set is monotonic against the previous version', (t) => {
  const ref = process.env.MODEL_POOL_BASE_REF || 'HEAD~1';
  const bases = POOL_REL_PATHS.map((rel) => readBaseText(ref, rel));
  if (bases.some((b) => b === null)) {
    t.skip(`cannot read base ${ref} (git show failed and not a local file); monotonicity not checked`);
    return;
  }
  POOL_PATHS.forEach((poolPath, i) => {
    const missing = missingEngines(bases[i], fs.readFileSync(poolPath, 'utf8'));
    assert.deepEqual(
      missing,
      [],
      `${poolPath} dropped engines vs ${ref} without an // ENGINE_REMOVED: note: ${missing.join(', ')}`,
    );
  });
});

test('C: monotonicity checker flags silent removal, allows noted removal and additions', () => {
  const base = [
    'const BUILTIN_ROLE_POOLS = { cloud: [',
    "  { runner: 'opencode', model: 'opencode-go/kimi-k3.2-flash' },",
    "  { runner: 'codex', model: 'gpt-6.1-terra' },",
    '] };',
  ].join('\n');

  // (1) Removal without a note must be reported.
  const dropped = [
    'const BUILTIN_ROLE_POOLS = { cloud: [',
    "  { runner: 'codex', model: 'gpt-6.1-terra' },",
    '] };',
  ].join('\n');
  assert.deepEqual(missingEngines(base, dropped), ['opencode:opencode-go/kimi-k3.2-flash']);

  // (2) The same removal with an explicit ENGINE_REMOVED note passes.
  const noted = `${dropped}\n// ENGINE_REMOVED: opencode:opencode-go/kimi-k3.2-flash\n`;
  assert.deepEqual(missingEngines(base, noted), []);

  // (3) Adding an engine passes.
  const added = [
    'const BUILTIN_ROLE_POOLS = { cloud: [',
    "  { runner: 'opencode', model: 'opencode-go/kimi-k3.2-flash' },",
    "  { runner: 'codex', model: 'gpt-6.1-terra' },",
    "  { runner: 'kimi', model: 'kimi-code/k3.2-flash' },",
    '] };',
  ].join('\n');
  assert.deepEqual(missingEngines(base, added), []);

  // (4) Commenting a live engine out (whole-line `//`) in the current
  // version is a removal, not a registration: it must be reported.
  const commentedOut = [
    'const BUILTIN_ROLE_POOLS = { cloud: [',
    "  // { runner: 'opencode', model: 'opencode-go/kimi-k3.2-flash' },",
    "  { runner: 'codex', model: 'gpt-6.1-terra' },",
    '] };',
  ].join('\n');
  assert.deepEqual(missingEngines(base, commentedOut), ['opencode:opencode-go/kimi-k3.2-flash']);
  // An engine already commented out in the base is not a baseline
  // registration, so its absence from the current version is not missing.
  const baseCommented = [
    'const BUILTIN_ROLE_POOLS = { cloud: [',
    "  // { runner: 'opencode', model: 'opencode-go/kimi-k3.2-flash' },",
    "  { runner: 'codex', model: 'gpt-6.1-terra' },",
    '] };',
  ].join('\n');
  assert.deepEqual(missingEngines(baseCommented, dropped), []);
});
