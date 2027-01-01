'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const { isolateTmp } = require('../scripts/lib/test-tmp');
isolateTmp('xp-');

const CLI = path.resolve(__dirname, '../tools/release/export-public.js');
const { classify } = require(CLI);
const { mkTestTmp } = require('../scripts/lib/test-tmp');

function run(args) {
  const r = spawnSync('node', [CLI, ...args], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function walk(dir, base = dir, acc = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, base, acc); else acc.push(path.relative(base, p));
  }
  return acc.sort();
}

function fixture() {
  const root = mkTestTmp('xp-fix-');
  const repo = path.join(root, 'repo');
  const files = {
    'README.md': 'r', 'LICENSE': 'l', 'plugin.json': '{}', 'CHANGELOG.md': 'c',
    'skills/a/SKILL.md': 's', 'hooks/h.sh': '#!/bin/sh\n', 'docs/guide/g.md': 'g', 'docs/dev/d.md': 'd',
    // tracked but must never be exported
    'tests/t.test.js': 't', 'evals/e.json': 'e', 'evidence/x.md': 'x', 'project/p.md': 'p', '.claude/settings.json': '{}',
    'hooks/tests/ht.sh': 'ht', 'skills/a/fixtures/f.txt': 'f', 'skills/a/run.jsonl': 'j', 'scripts/.env': 'SECRET=1',
    'docs/plans/private.md': 'priv', 'unlisted.txt': 'u', 'CLAUDE.md': 'cm',
    // ruled not exported
    '.hippo/r.md': 'h', '.qc/v.json': '{}', 'tools/t.js': 't', 'skill-creator-workspace/s.json': '{}', 'website/index.md': 'w',
    'AGENTS.md': 'am', '.mailmap': 'mm', '.github/workflows/w.yml': 'w', 'docs/mission-x.json': '{}',
    '.autopilot/mech-receipts/r.json': '{}', '.gitleaksignore': 'g',
    // ruled exported
    '.githooks/pre-commit': 'p', 'config/c.json': '{}', 'docs/README.md': 'dr', 'docs/assets/a.svg': 'a',
    'docs/metrics/m.json': '{}', 'docs/scripts-inventory.md': 'si', 'tsconfig.json': '{}', '.gitignore': 'nothing-here',
    '.gitattributes': '', 'settings.example.json': '{}',
  };
  fs.mkdirSync(repo, { recursive: true });
  const g = (...a) => execFileSync('git', ['-C', repo, ...a], { stdio: 'pipe' });
  g('init', '-q');
  for (const [p, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true });
    fs.writeFileSync(path.join(repo, p), c);
  }
  fs.chmodSync(path.join(repo, 'hooks/h.sh'), 0o755);
  fs.symlinkSync('../../skills', path.join(repo, 'docs/guide/skills-link'));
  g('add', '-A');
  g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'fixture');
  // untracked files, in an allowlisted dir and at the root
  fs.writeFileSync(path.join(repo, 'skills/a/untracked.md'), 'u');
  fs.writeFileSync(path.join(repo, 'README-untracked.md'), 'u');
  return { root, repo };
}

const ALLOWED = ['.gitattributes', '.githooks/pre-commit', '.gitignore', 'CHANGELOG.md', 'LICENSE', 'README.md', 'config/c.json',
  'docs/README.md', 'docs/assets/a.svg', 'docs/dev/d.md', 'docs/guide/g.md', 'docs/guide/skills-link', 'docs/metrics/m.json',
  'docs/scripts-inventory.md', 'hooks/h.sh', 'plugin.json', 'settings.example.json', 'skills/a/SKILL.md', 'tsconfig.json'].sort();

test('.hippo stores are excluded at any depth', () => {
  for (const p of ['.hippo/r.md', 'skills/a/.hippo/r.md', 'docs/dev/.hippo/r.md',
    'src/.hippo/bodies/x.md', 'skills/.hippo/r.md', 'lib/.hippo/r.md']) {
    assert.equal(classify(p), 'excluded', p);
  }
  // exact segment only: a similarly named directory is not a .hippo store
  assert.equal(classify('skills/a/.hippofriend/r.md'), 'allowed');
  assert.equal(classify('skills/a/SKILL.md'), 'allowed');
});

test('write: allowlisted tracked files appear, nothing else does (negative control)', () => {
  const { root, repo } = fixture();
  const target = path.join(root, 'out');
  const r = run([target, '--write', '--repo', repo]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(walk(target), ALLOWED);
  // negative control: tracked-but-not-allowlisted and untracked files are absent
  for (const bad of ['tests/t.test.js', 'evals/e.json', 'evidence/x.md', 'project/p.md', '.claude/settings.json',
    'hooks/tests/ht.sh', 'skills/a/fixtures/f.txt', 'skills/a/run.jsonl', 'scripts/.env', 'docs/plans/private.md',
    'unlisted.txt', 'CLAUDE.md', '.hippo/r.md', '.qc/v.json', 'tools/t.js', 'skill-creator-workspace/s.json',
    'website/index.md', 'AGENTS.md', '.mailmap', '.github/workflows/w.yml', 'docs/mission-x.json', 'skills/a/untracked.md', 'README-untracked.md']) {
    assert.ok(!fs.existsSync(path.join(target, bad)), `${bad} must not be exported`);
  }
  assert.equal(fs.readlinkSync(path.join(target, 'docs/guide/skills-link')), '../../skills');
  assert.ok(fs.statSync(path.join(target, 'hooks/h.sh')).mode & 0o100, 'exec bit kept');
});

test('dry-run is the default and writes nothing', () => {
  const { root, repo } = fixture();
  const target = path.join(root, 'out');
  const r = run([target, '--repo', repo]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /dry-run/);
  assert.ok(r.out.includes('skills/a/SKILL.md'));
  assert.ok(!r.out.includes('tests/t.test.js') && !r.out.includes('untracked.md'));
  assert.ok(!fs.existsSync(target));
});

test('refuses a target inside the repo, and the repo itself', () => {
  const { repo } = fixture();
  for (const t of [path.join(repo, 'out'), repo, path.join(repo, 'skills')]) {
    const r = run([t, '--write', '--repo', repo]);
    assert.equal(r.code, 1);
    assert.match(r.err, /inside the repo/);
  }
  assert.ok(!fs.existsSync(path.join(repo, 'out')));
});

test('refuses a target reached through a symlink into the repo', () => {
  const { root, repo } = fixture();
  const link = path.join(root, 'lnk');
  fs.symlinkSync(repo, link);
  const r = run([path.join(link, 'out'), '--write', '--repo', repo]);
  assert.equal(r.code, 1);
  assert.match(r.err, /inside the repo/);
});

test('refuses a non-empty target, accepts an empty existing one', () => {
  const { root, repo } = fixture();
  const full = path.join(root, 'full');
  fs.mkdirSync(full);
  fs.writeFileSync(path.join(full, 'x'), 'x');
  const r = run([full, '--write', '--repo', repo]);
  assert.equal(r.code, 1);
  assert.match(r.err, /not empty/);
  assert.deepEqual(fs.readdirSync(full), ['x']);
  const empty = path.join(root, 'empty');
  fs.mkdirSync(empty);
  assert.equal(run([empty, '--write', '--repo', repo]).code, 0);
  assert.deepEqual(walk(empty), ALLOWED);
});

test('--strict fails on unregistered top-level paths', () => {
  const { root, repo } = fixture();
  const r = run([path.join(root, 'out'), '--strict', '--repo', repo]);
  assert.equal(r.code, 1);
  // only the unruled path counts: ignored entries are 'excluded', not 'unregistered'
  assert.match(r.out, /unregistered: 1\n/);
  assert.match(r.out, /unregistered top-level \(not exported\): unlisted\.txt\(1\)$/m);
});

test('a symlink leaving the allowlist fails the export', () => {
  const { root, repo } = fixture();
  fs.symlinkSync('../../tests', path.join(repo, 'docs/guide/bad-link'));
  execFileSync('git', ['-C', repo, 'add', '-A']);
  execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'bad']);
  const target = path.join(root, 'out');
  const r = run([target, '--write', '--repo', repo]);
  assert.equal(r.code, 1);
  assert.match(r.err, /leaves the allowlist/);
  assert.ok(!fs.existsSync(target));
});

function commitExtra(repo, files) {
  for (const [p, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true });
    fs.writeFileSync(path.join(repo, p), c);
  }
  execFileSync('git', ['-C', repo, 'add', '-A']);
  execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'extra']);
}

test('*.test.* files at several depths are absent from a written export', () => {
  const { root, repo } = fixture();
  const extras = [
    'skills/a/a.test.js',
    'skills/a/nested/x.test.sh',
    'hooks/y.test.ts',
    'mods/deep/dir/z.test.mjs',
    'mods/tux/index.js',
    'mods/live/run-tests.sh',
  ];
  commitExtra(repo, Object.fromEntries(extras.map((p) => [p, 'x'])));
  const target = path.join(root, 'out');
  const r = run([target, '--write', '--repo', repo]);
  assert.equal(r.code, 0, r.err + r.out);
  for (const p of extras) assert.ok(!fs.existsSync(path.join(target, p)), `${p} must not be exported`);
  assert.ok(fs.existsSync(path.join(target, 'skills/a/SKILL.md')));
});

test('a require of an excluded *.test.js aborts before writing', () => {
  const { root, repo } = fixture();
  commitExtra(repo, {
    'skills/a/a.test.js': 'module.exports = 1;\n',
    'skills/a/uses.js': "const t = require('./a.test.js');\n",
  });
  const target = path.join(root, 'out');
  for (const args of [[target, '--write', '--repo', repo], [target, '--repo', repo]]) {
    const r = run(args);
    assert.equal(r.code, 1, r.out);
    assert.match(r.err + r.out, /broken reference \(test file\): skills\/a\/uses\.js -> skills\/a\/a\.test\.js/);
    assert.ok(!fs.existsSync(target));
  }
});

test('a require of an excluded non-test file is listed and the run still exits 0', () => {
  const { root, repo } = fixture();
  commitExtra(repo, {
    'skills/a/uses-tool.js': "module.exports = require('../../tools/t.js');\n",
  });
  const target = path.join(root, 'out');
  const r = run([target, '--write', '--repo', repo]);
  assert.equal(r.code, 0, r.err + r.out);
  assert.match(r.out, /dangling reference: skills\/a\/uses-tool\.js -> tools\/t\.js/);
  assert.match(r.out, /dangling references: 1\n/);
  assert.ok(fs.existsSync(path.join(target, 'skills/a/uses-tool.js')));
  assert.ok(!fs.existsSync(path.join(target, 'tools/t.js')));
});

test('a commented-out require is not reported', () => {
  const { root, repo } = fixture();
  commitExtra(repo, {
    'skills/a/a.test.js': 'module.exports = 1;\n',
    'skills/a/commented.js': "// require('./a.test.js')\n/*\n * require('../../tools/t.js')\n */\nmodule.exports = 1;\n",
  });
  const target = path.join(root, 'out');
  const r = run([target, '--write', '--repo', repo]);
  assert.equal(r.code, 0, r.err + r.out);
  assert.doesNotMatch(r.out + r.err, /broken reference/);
  assert.doesNotMatch(r.out, /dangling reference: /);
  assert.match(r.out, /dangling references: 0\n/);
  assert.ok(fs.existsSync(path.join(target, 'skills/a/commented.js')));
});

test('a require split across lines is still caught', () => {
  const { root, repo } = fixture();
  commitExtra(repo, { 'skills/a/a.test.js': 'x', 'skills/a/multi.js': "const r = /['\"]/;\nrequire(\n  './a.test.js'\n);\n" });
  const target = path.join(root, 'out');
  const r = run([target, '--write', '--repo', repo]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.err, /skills\/a\/multi\.js -> skills\/a\/a\.test\.js/);
  assert.ok(!fs.existsSync(target));
});

test('references inside trailing comments, block comments and strings are ignored', () => {
  const { root, repo } = fixture();
  commitExtra(repo, {
    'skills/a/a.test.js': 'x',
    'skills/a/inert.js': "const x = 1; // require('./a.test.js')\n/*\n require('./a.test.js') */\nconst s = \"require('./a.test.js')\";\nconst t = `import './a.test.js'`;\n",
  });
  const r = run([path.join(root, 'out'), '--write', '--repo', repo]);
  assert.equal(r.code, 0, r.err + r.out);
  assert.match(r.out, /dangling references: 0\n/);
});

test('a require path with JavaScript string escapes is decoded before resolving', () => {
  const { root, repo } = fixture();
  commitExtra(repo, {
    'skills/a/a.test.js': 'x',
    'skills/a/hex.js': "require('./a\\x2etest.js');\n",
    'skills/a/uni.js': "require('./a\\u002etest.js');\n",
    'skills/a/ident.js': "require('./\\a.test.js');\n",
  });
  const target = path.join(root, 'out');
  const r = run([target, '--write', '--repo', repo]);
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.err, /skills\/a\/hex\.js -> skills\/a\/a\.test\.js/);
  assert.match(r.err, /skills\/a\/uni\.js -> skills\/a\/a\.test\.js/);
  assert.match(r.err, /skills\/a\/ident\.js -> skills\/a\/a\.test\.js/);
  assert.ok(!fs.existsSync(target));
});

test('a shell source or dot with a trailing comment or command still aborts', () => {
  const { root, repo } = fixture();
  commitExtra(repo, {
    'skills/a/a.test.sh': 'echo t\n',
    'skills/a/trail-hash.sh': 'source ./a.test.sh # comment\n',
    'skills/a/trail-semi.sh': '. ./a.test.sh; echo hi\n',
    'skills/a/trail-and.sh': 'source ./a.test.sh && echo hi\n',
    'skills/a/trail-quoted.sh': 'source "./a.test.sh" && echo hi\n',
  });
  const target = path.join(root, 'out');
  const r = run([target, '--write', '--repo', repo]);
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.err, /skills\/a\/trail-hash\.sh -> skills\/a\/a\.test\.sh/);
  assert.match(r.err, /skills\/a\/trail-semi\.sh -> skills\/a\/a\.test\.sh/);
  assert.match(r.err, /skills\/a\/trail-and\.sh -> skills\/a\/a\.test\.sh/);
  assert.match(r.err, /skills\/a\/trail-quoted\.sh -> skills\/a\/a\.test\.sh/);
  assert.ok(!fs.existsSync(target));
});

test('a fully commented shell source line is ignored', () => {
  const { root, repo } = fixture();
  commitExtra(repo, {
    'skills/a/a.test.sh': 'echo t\n',
    'skills/a/commented.sh': '# source ./a.test.sh\n# . ./a.test.sh && echo hi\n',
  });
  const target = path.join(root, 'out');
  const r = run([target, '--write', '--repo', repo]);
  assert.equal(r.code, 0, r.err + r.out);
  assert.doesNotMatch(r.err + r.out, /broken reference/);
  assert.match(r.out, /dangling references: 0\n/);
  assert.ok(fs.existsSync(path.join(target, 'skills/a/commented.sh')));
});

test('a line comment inside a template interpolation ends at CR, U+2028 and U+2029', () => {
  const cases = [
    ['cr.js', '\r'],
    ['ls.js', '\u2028'],
    ['ps.js', '\u2029'],
  ];
  for (const [name, eol] of cases) {
    const { root, repo } = fixture();
    commitExtra(repo, {
      'skills/a/a.test.js': 'x',
      [`skills/a/${name}`]: 'const s = `${ 1 // c' + eol + " + require('./a.test.js') }`;\n",
    });
    const target = path.join(root, 'out');
    const r = run([target, '--write', '--repo', repo]);
    assert.equal(r.code, 1, name + '\n' + r.out + r.err);
    assert.match(r.err, new RegExp(`skills/a/${name.replace(/\./g, '\\.')} -> skills/a/a\\.test\\.js`));
    assert.ok(!fs.existsSync(target), name);
  }
});

test('a require inside a template interpolation aborts, including nested braces and templates', () => {
  const { root, repo } = fixture();
  commitExtra(repo, {
    'skills/a/a.test.js': 'x',
    'skills/a/tpl.js': 'const s = `x ${require(\'./a.test.js\')} y`;\n',
    'skills/a/nested.js': 'const s = `head ${ foo({ a: require(`./a.test.js`) }) } tail`;\n',
    'skills/a/outside.js': 'const s = `require(\'./a.test.js\') ${1}`;\n',
  });
  const target = path.join(root, 'out');
  const r = run([target, '--write', '--repo', repo]);
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.err, /skills\/a\/tpl\.js -> skills\/a\/a\.test\.js/);
  assert.match(r.err, /skills\/a\/nested\.js -> skills\/a\/a\.test\.js/);
  assert.doesNotMatch(r.err + r.out, /outside\.js -> /);
  assert.ok(!fs.existsSync(target));
});

test('a # inside a shell word and a two-digit octal escape are still caught', () => {
  const { root, repo } = fixture();
  commitExtra(repo, {
    'skills/a/a#b.test.sh': 'echo t\n',
    'skills/a/hashword.sh': 'source ./a#b.test.sh\n',
    'skills/a/ 0.test.js': 'x',
    'skills/a/oct.js': "require('./\\400.test.js');\n",
  });
  const r = run([path.join(root, 'out'), '--write', '--repo', repo]);
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.err, /skills\/a\/hashword\.sh -> skills\/a\/a#b\.test\.sh/);
  assert.match(r.err, /skills\/a\/oct\.js -> skills\/a\/ 0\.test\.js/);
});

test('interpolation boundaries, regex context and shell word ends do not invent references', () => {
  const { root, repo } = fixture();
  commitExtra(repo, {
    'skills/a/a.test.js': 'x',
    'skills/a/a.test.sh': 'echo t\n',
    'skills/a/bound.js': "const s = `${from}${'./a.test.js'}`;\n",
    'skills/a/arrow.js': "const f = () => /require('.\\/a.test.js')/;\n",
    'skills/a/after-comment.js': "const r = ( /* c */ /require('.\\/a.test.js')/);\n",
    'skills/a/suffix.sh': 'source "./a.test.sh".bak\n',
  });
  const r = run([path.join(root, 'out'), '--write', '--repo', repo]);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /dangling references: 0\n/);
});

test('CRLF and U+2028 line continuations inside a module path are still caught', () => {
  const { root, repo } = fixture();
  commitExtra(repo, {
    'skills/a/a.test.js': 'x',
    'skills/a/crlf.js': "require('./a.te\\\r\nst.js');\n",
    'skills/a/ls.js': "require('./a.te\\ st.js');\n",
  });
  const r = run([path.join(root, 'out'), '--write', '--repo', repo]);
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.err, /skills\/a\/crlf\.js -> skills\/a\/a\.test\.js/);
  assert.match(r.err, /skills\/a\/ls\.js -> skills\/a\/a\.test\.js/);
});

test('a redirection glued to a bare source path does not hide the reference', () => {
  const { root, repo } = fixture();
  commitExtra(repo, {
    'skills/a/a.test.sh': 'echo t\n',
    'skills/a/out.sh': 'source ./a.test.sh>/dev/null; echo hi\n',
    'skills/a/in.sh': '. ./a.test.sh</dev/null\n',
  });
  const r = run([path.join(root, 'out'), '--write', '--repo', repo]);
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.err, /skills\/a\/out\.sh -> skills\/a\/a\.test\.sh/);
  assert.match(r.err, /skills\/a\/in\.sh -> skills\/a\/a\.test\.sh/);
});

test('a braced unicode escape with leading zeros still names an excluded test file', () => {
  const { root, repo } = fixture();
  commitExtra(repo, {
    'skills/a/a.test.js': 'x',
    'skills/a/zeros.js': "require('./\\u{0000061}.test.js');\n",
  });
  const target = path.join(root, 'out');
  const r = run([target, '--write', '--repo', repo]);
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.err + r.out, /skills\/a\/zeros\.js -> skills\/a\/a\.test\.js/);
  assert.ok(!fs.existsSync(target));
});

test('private qualification tools are not exported and Markdown mentions say so', () => {
  const { root, repo } = fixture();
  const priv = ['engine-qualify.js', 'engine-qualify.sh', 'qualification-review-provider.js',
    'measure-streamjson-equivalence.js', 'qualification-sweep.sh', 'test-grok-effort.sh'];
  const extra = { 'evals/gen.js': 'x', 'scripts/keep.js': '1;\n', 'skills/dev-flow/SKILL.md': 'run engine-qualify.js\n',
    'references/r.md': 'run `node scripts/engine-qualify.js x` then qualification-sweep.sh\nkeep.js only\n' };
  for (const d of ['scripts/', 'platforms/codex/plugin/scripts/']) for (const n of priv) extra[d + n] = "require('../evals/gen');\n";
  commitExtra(repo, extra);
  const target = path.join(root, 'out');
  const r = run([target, '--write', '--repo', repo]);
  assert.equal(r.code, 0, r.err + r.out);
  assert.match(r.out, /dangling references: 0\n/);
  for (const d of ['scripts/', 'platforms/codex/plugin/scripts/']) for (const n of priv) assert.ok(!fs.existsSync(path.join(target, d + n)), d + n);
  assert.ok(fs.existsSync(path.join(target, 'scripts/keep.js')));
  assert.equal(fs.readFileSync(path.join(target, 'references/r.md'), 'utf8'),
    'run `node scripts/engine-qualify.js x` then qualification-sweep.sh（不公開：engine-qualify.js、qualification-sweep.sh）\nkeep.js only\n');
  // hash-pinned skill text is copied byte for byte
  assert.equal(fs.readFileSync(path.join(target, 'skills/dev-flow/SKILL.md'), 'utf8'), 'run engine-qualify.js\n');
});

test('a regex after throw and other expression-start keywords is not scanned as code', () => {
  const { root, repo } = fixture();
  const re = "/require('.\\/a.test.js')/";
  const extra = { 'skills/a/a.test.js': 'x' };
  for (const kw of ['throw', 'typeof', 'void', 'delete', 'case', 'else', 'do', 'in', 'instanceof', 'new']) {
    extra[`skills/a/kw-${kw}.js`] = `${kw} ${re};\n`;
  }
  commitExtra(repo, extra);
  const r = run([path.join(root, 'out'), '--write', '--repo', repo]);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /dangling references: 0\n/);
});

test('division after a property named like a keyword does not hide a require', () => {
  const { root, repo } = fixture();
  const req = "require('./a.test.js')";
  const files = {
    'skills/a/a.test.js': 'x',
    'skills/a/prop.js': `const v = o.throw / ${req} / 2;\n`,
    'skills/a/dot-space.js': `const v = o. throw / ${req} / 2;\n`,
    'skills/a/dot-nl.js': `const v = o.\nthrow / ${req} / 2;\n`,
    'skills/a/await-id.js': `var await = 4; await / ${req} / 2;\n`,
    'skills/a/yield-id.js': `var yield = 4; yield / ${req} / 2;\n`,
    'skills/a/unicode-id.js': `const v = πthrow / ${req} / 2;\n`,
    'skills/a/private-in.js': `const v = this.#in / ${req} / 2;\n`,
    'skills/a/brace-escape.js': `const v = foo\\u{61}throw / ${req} / 2;\n`,
  };
  commitExtra(repo, files);
  const r = run([path.join(root, 'out'), '--write', '--repo', repo]);
  const reported = r.out + r.err;
  assert.notEqual(r.code, 0, reported);
  for (const name of ['prop.js', 'dot-space.js', 'dot-nl.js', 'await-id.js', 'yield-id.js', 'unicode-id.js', 'private-in.js', 'brace-escape.js']) {
    assert.match(reported, new RegExp(`broken reference \\(test file\\): skills/a/${name} -> `));
  }
});

const THREE_MIB = 3 * 1024 * 1024;

function snapshot(dir) {
  const out = {};
  for (const n of walk(dir)) {
    const abs = path.join(dir, n);
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink()) out[n] = { link: fs.readlinkSync(abs), mode: st.mode };
    else out[n] = { data: fs.readFileSync(abs), mode: st.mode & 0o777 };
  }
  return out;
}

test('a blob of exactly 3 MiB is exported', () => {
  const { root, repo } = fixture();
  commitExtra(repo, { 'skills/a/exact.bin': Buffer.alloc(THREE_MIB, 0x61) });
  const target = path.join(root, 'out');
  const r = run([target, '--write', '--repo', repo]);
  assert.equal(r.code, 0, r.err);
  assert.equal(fs.statSync(path.join(target, 'skills/a/exact.bin')).size, THREE_MIB);
});

test('a blob of 3 MiB + 1 byte is refused and names the path and size', () => {
  const { root, repo } = fixture();
  const size = THREE_MIB + 1;
  commitExtra(repo, { 'skills/a/over.bin': Buffer.alloc(size, 0x61) });
  const target = path.join(root, 'out');
  const r = run([target, '--write', '--repo', repo]);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /skills\/a\/over\.bin/);
  assert.match(r.err, new RegExp(String(size)));
  assert.equal(fs.existsSync(target), false);
});

test('an oversized blob under an excluded path does not fail the export', () => {
  const { root, repo } = fixture();
  commitExtra(repo, { 'tests/huge.bin': Buffer.alloc(THREE_MIB + 1, 0x61) });
  const target = path.join(root, 'out');
  const r = run([target, '--write', '--repo', repo]);
  assert.equal(r.code, 0, r.err);
  assert.equal(fs.existsSync(path.join(target, 'tests/huge.bin')), false);
});

test('a NUL byte in an allowed binary extension is exported', () => {
  const { root, repo } = fixture();
  commitExtra(repo, { 'skills/a/pic.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0a]) });
  const r = run([path.join(root, 'out'), '--write', '--repo', repo]);
  assert.equal(r.code, 0, r.err);
});

test('a NUL byte in a .txt blob is refused and names the path', () => {
  const { root, repo } = fixture();
  commitExtra(repo, { 'skills/a/bad.txt': Buffer.from('hi\0there') });
  const target = path.join(root, 'out');
  const r = run([target, '--write', '--repo', repo]);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /skills\/a\/bad\.txt/);
  assert.equal(fs.existsSync(target), false);
});

test('plain text without a NUL is exported', () => {
  const { root, repo } = fixture();
  commitExtra(repo, { 'skills/a/ok.txt': 'hello\n' });
  const target = path.join(root, 'out');
  const r = run([target, '--write', '--repo', repo]);
  assert.equal(r.code, 0, r.err);
  assert.equal(fs.readFileSync(path.join(target, 'skills/a/ok.txt'), 'utf8'), 'hello\n');
});

test('hooks.json ${CLAUDE_PLUGIN_ROOT} paths that are exported are accepted', () => {
  const { root, repo } = fixture();
  commitExtra(repo, {
    'hooks/hooks.json': JSON.stringify({ hooks: { Stop: [{ command: 'node ${CLAUDE_PLUGIN_ROOT}/hooks/h.sh' }] } }),
  });
  const r = run([path.join(root, 'out'), '--write', '--repo', repo]);
  assert.equal(r.code, 0, r.err);
});

test('hooks.json pointing at a path that is not exported is refused and lists it', () => {
  const { root, repo } = fixture();
  commitExtra(repo, {
    'hooks/hooks.json': JSON.stringify({ command: 'node ${CLAUDE_PLUGIN_ROOT}/hooks/missing.js --flag' }),
  });
  const target = path.join(root, 'out');
  const r = run([target, '--write', '--repo', repo]);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /hooks\/missing\.js/);
  assert.equal(fs.existsSync(target), false);
});

test('hooks.json pointing at an excluded tests file is refused', () => {
  const { root, repo } = fixture();
  commitExtra(repo, {
    'hooks/hooks.json': JSON.stringify({ command: 'bash ${CLAUDE_PLUGIN_ROOT}/hooks/tests/ht.sh' }),
  });
  const r = run([path.join(root, 'out'), '--write', '--repo', repo]);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /hooks\/tests\/ht\.sh/);
});

test('hooks.json that is not valid JSON is refused', () => {
  const { root, repo } = fixture();
  commitExtra(repo, { 'hooks/hooks.json': '{ not json' });
  const r = run([path.join(root, 'out'), '--write', '--repo', repo]);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /hooks\.json/);
});

test('--verify-bin runs bin/autopilot.js --help after write and accepts exit 0', () => {
  const { root, repo } = fixture();
  commitExtra(repo, { 'bin/autopilot.js': 'console.log("usage");\n' });
  const r = run([path.join(root, 'out'), '--write', '--verify-bin', '--repo', repo]);
  assert.equal(r.code, 0, r.err);
});

test('--verify-bin refuses when bin/autopilot.js --help exits 1', () => {
  const { root, repo } = fixture();
  commitExtra(repo, { 'bin/autopilot.js': 'process.exit(1);\n' });
  const r = run([path.join(root, 'out'), '--write', '--verify-bin', '--repo', repo]);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /autopilot\.js/);
});

test('--verify-bin skips when the export has no bin/autopilot.js', () => {
  const { root, repo } = fixture();
  const r = run([path.join(root, 'out'), '--write', '--verify-bin', '--repo', repo]);
  assert.equal(r.code, 0, r.err);
});

test('--verify-bin without --write is a usage error', () => {
  const { root, repo } = fixture();
  const r = run([path.join(root, 'out'), '--verify-bin', '--repo', repo]);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /usage/);
  assert.match(r.err, /verify-bin/);
});

test('the same ref writes identical paths, bytes and modes to two empty targets', () => {
  const { root, repo } = fixture();
  const a = path.join(root, 'a');
  const b = path.join(root, 'b');
  assert.equal(run([a, '--write', '--repo', repo]).code, 0);
  assert.equal(run([b, '--write', '--repo', repo]).code, 0);
  assert.deepEqual(snapshot(a), snapshot(b));
  assert.equal(walk(a).length, ALLOWED.length);
});
