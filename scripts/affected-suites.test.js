'use strict';
require('../hooks/tests/isolate-self.js');
require('./lib/test-git-env'); // drop ambient GIT_DIR & co so fixture git cannot write into the launching repo
// node --test scripts/affected-suites.test.js
// fast-gate: full-only (133 tests, over 1400 s in total: real-tree scans of 50-77 s each; runs in post-merge-suite, deferred by affected-suites --fast; the fast path stays covered by affected-suites-fast.test.js)
// Builds a throwaway git repo with a fixed layout and checks what the selector picks for a diff.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const SEL = process.env.AFFECTED_SUITES_BIN || path.join(__dirname, 'affected-suites.js'); // env: negative control runs the pre-fix selector

// The suite builds every fixture under os.tmpdir(). On a host whose /tmp is read-only (the dispatch
// verification command runs `env -u TMPDIR node --test ...`), os.tmpdir() resolves to /tmp and every
// mkdtemp dies with EROFS. When os.tmpdir() is not writable, repoint TMPDIR at lib/big-tmp.js's root
// ($AUTOPILOT_BIG_TMP, else /fast/<user>/autopilot-tmp); when even that resolves to the unwritable
// os.tmpdir() (a host where the whole fast tree is read-only), fall back to a scratch dir under the
// worktree, removed at exit. On a writable host this whole block is a no-op.
{
  let writable = false;
  try { fs.accessSync(os.tmpdir(), fs.constants.W_OK); writable = true; } catch { /* EROFS/EACCES */ }
  if (!writable) {
    const { bigTmpRoot } = require('./lib/big-tmp.js');
    let root = bigTmpRoot();
    if (root === os.tmpdir()) { // big-tmp fell through to the unwritable os.tmpdir()
      root = fs.mkdtempSync(path.join(__dirname, '..', '.affected-suites-scratch-'));
      process.on('exit', () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } });
    }
    process.env.TMPDIR = root;
  }
}

function makeRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'affected-suites-test-'));
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, stdio: 'pipe' }).toString().trim();
  git('init', '-q');
  const write = (m) => {
    for (const [p, body] of Object.entries(m)) {
      const full = path.join(dir, p);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      if (body === null) fs.rmSync(full, { force: true }); else fs.writeFileSync(full, body);
    }
  };
  write(files);
  git('add', '-A'); git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  return {
    dir, base,
    change(m) { write(m); git('add', '-A'); git('commit', '-qm', 'change'); return git('rev-parse', 'HEAD'); },
    select(head, extra = []) {
      const out = execFileSync('node', [SEL, '--root', dir, '--base', base, '--head', head, '--json', ...extra], { stdio: 'pipe' }).toString();
      return JSON.parse(out);
    },
    cleanup() { fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

const LAYOUT = {
  'scripts/lib/core.js': 'module.exports = 1;\n',
  'scripts/tool.js': "const core = require('./lib/core.js');\nconsole.log(core);\n",
  'scripts/other.js': 'console.log("other");\n',
  'hooks/tests/tool.test.sh': '#!/usr/bin/env bash\nnode "$ROOT/scripts/tool.js"\n',
  'hooks/tests/other.test.sh': '#!/usr/bin/env bash\nnode "$ROOT/scripts/other.js"\n',
  'hooks/tests/lone.test.sh': '#!/usr/bin/env bash\necho nothing\n',
  'hooks/hooks.json': '{}\n',
  'docs/note.md': 'text\n',
};

test('direct reference: a test that names the changed script is selected, others are not', () => {
  const r = makeRepo(LAYOUT);
  try {
    const head = r.change({ 'scripts/other.js': 'console.log("changed");\n' });
    const out = r.select(head);
    assert.strictEqual(out.mode, 'selective');
    assert.deepStrictEqual(out.suites, ['hooks/tests/other.test.sh']);
    assert.strictEqual(out.schema, 1);
  } finally { r.cleanup(); }
});

test('two-layer chain: shared lib -> script -> test', () => {
  const r = makeRepo(LAYOUT);
  try {
    const head = r.change({ 'scripts/lib/core.js': 'module.exports = 2;\n' });
    const out = r.select(head);
    assert.deepStrictEqual(out.suites, ['hooks/tests/tool.test.sh']);
    assert.deepStrictEqual(out.chains['hooks/tests/tool.test.sh'],
      ['hooks/tests/tool.test.sh', 'scripts/tool.js', 'scripts/lib/core.js']);
  } finally { r.cleanup(); }
});

test('a changed test selects itself', () => {
  const r = makeRepo(LAYOUT);
  try {
    const head = r.change({ 'hooks/tests/lone.test.sh': '#!/usr/bin/env bash\necho changed\n' });
    assert.deepStrictEqual(r.select(head).suites, ['hooks/tests/lone.test.sh']);
  } finally { r.cleanup(); }
});

test('a deleted script still selects the tests that named it', () => {
  const r = makeRepo(LAYOUT);
  try {
    const head = r.change({ 'scripts/other.js': null });
    assert.deepStrictEqual(r.select(head).suites, ['hooks/tests/other.test.sh']);
  } finally { r.cleanup(); }
});

test('unjudgeable change (hooks.json) => full suite, no guessing', () => {
  const r = makeRepo(LAYOUT);
  try {
    const head = r.change({ 'hooks/hooks.json': '{"a":1}\n' });
    const out = r.select(head);
    assert.strictEqual(out.mode, 'full');
    assert.deepStrictEqual(out.suites, []);
    assert.match(out.full_reasons[0], /^unjudgeable change: hooks\/hooks\.json/);
    const plain = execFileSync('node', [SEL, '--root', r.dir, '--base', r.base, '--head', head], { stdio: 'pipe' }).toString();
    assert.strictEqual(plain.trim(), 'FULL');
  } finally { r.cleanup(); }
});

test('a directory glob in a test selects it when any file in that directory changes', () => {
  const r = makeRepo({ ...LAYOUT, 'hooks/tests/sweep.test.sh': '#!/usr/bin/env bash\nfor f in scripts/*.js; do node --check "$f"; done\n' });
  try {
    const head = r.change({ 'scripts/other.js': 'console.log("changed");\n' });
    const out = r.select(head);
    assert.ok(out.suites.includes('hooks/tests/sweep.test.sh'));
    assert.ok(out.suites.includes('hooks/tests/other.test.sh'));
  } finally { r.cleanup(); }
});

test('a mention only in a comment is not a dependency', () => {
  const r = makeRepo({ ...LAYOUT, 'hooks/tests/lone.test.sh': '#!/usr/bin/env bash\n# see scripts/other.js\necho nothing\n' });
  try {
    const head = r.change({ 'scripts/other.js': 'console.log("changed");\n' });
    assert.ok(!r.select(head).suites.includes('hooks/tests/lone.test.sh'));
  } finally { r.cleanup(); }
});

test('docs-only change selects nothing and is not full', () => {
  const r = makeRepo(LAYOUT);
  try {
    const out = r.select(r.change({ 'docs/note.md': 'more text\n' }));
    assert.strictEqual(out.mode, 'selective');
    assert.deepStrictEqual(out.suites, []);
  } finally { r.cleanup(); }
});

test('suite scope: eval, skill-onoff, and foreman exams stay out of ordinary merge selection', () => {
  const r = makeRepo({
    ...LAYOUT,
    'scripts/lib/x.js': 'module.exports = 1;\n',
    'scripts/skill-onoff-probe.test.js': 'require("./lib/x.js");\n',
    'scripts/foreman-sitting.test.js': 'require("./lib/x.js");\n',
    'evals/ordinary.test.js': 'require("../scripts/lib/x.js");\n',
    'hooks/tests/skill-onoff-probe.test.sh': '#!/usr/bin/env bash\nnode scripts/lib/x.js\n',
    'scripts/foreman-stub-fidelity.test.js': 'require("./lib/x.js");\n',
  });
  try {
    const out = r.select(r.change({ 'scripts/lib/x.js': 'module.exports = 2;\n' }));
    assert.ok(!out.suites.includes('evals/ordinary.test.js'));
    assert.ok(!out.suites.some((s) => s.includes('skill-onoff')));
    assert.ok(!out.suites.some((s) => s.includes('foreman')));
    const evalDiff = r.select(r.change({ 'evals/ordinary.test.js': 'require("../scripts/lib/x.js"); // changed\n' }));
    assert.ok(evalDiff.suites.includes('evals/ordinary.test.js'));
    const evalRun = r.select(r.change({ 'evals/ordinary.test.js': 'require("../scripts/lib/x.js"); // glob\n' }), ['--only-glob', 'evals/**']);
    assert.deepStrictEqual(evalRun.suites, ['evals/ordinary.test.js']);
  } finally { r.cleanup(); }
});

test('suite scope: foreman eval path selects foreman exams; release selects skill-onoff; orphaned runners are directly selectable', () => {
  const r = makeRepo({
    ...LAYOUT,
    'evals/foreman-x/case.json': '{}\n',
    'scripts/foreman-sitting.js': 'module.exports = true;\n',
    'scripts/foreman-sitting.test.js': 'require("./foreman-sitting.js"); const fixture = "evals/foreman-x/case.json";\n',
    'hooks/tests/skill-onoff-probe.test.sh': '#!/usr/bin/env bash\necho release\n',
    'scripts/lib/account-fixtures/shim-install.test.js': 'require("./shim-install.js");\n',
    'mods/tux/palette.test.js': 'console.log("tux");\n',
  });
  try {
    const foreman = r.select(r.change({ 'evals/foreman-x/case.json': '{"x":1}\n' }));
    assert.ok(foreman.suites.includes('scripts/foreman-sitting.test.js'));
    const release = r.select(r.change({ 'docs/note.md': 'release\n' }), ['--release']);
    assert.ok(release.suites.includes('hooks/tests/skill-onoff-probe.test.sh'));
    const shim = r.select(r.change({ 'scripts/lib/account-fixtures/shim-install.test.js': 'require("./shim-install.js"); // changed\n' }));
    assert.ok(shim.suites.includes('scripts/lib/account-fixtures/shim-install.test.js'));
    const tux = r.select(r.change({ 'mods/tux/palette.test.js': 'console.log("changed");\n' }));
    assert.ok(tux.suites.includes('mods/tux/palette.test.js'));
    const tuxScope = r.select(r.change({ 'mods/tux/format.ts': 'export const changed = true;\n' }));
    assert.ok(tuxScope.suites.includes('mods/tux/palette.test.js'));
  } finally { r.cleanup(); }
  const own = makeRepo({ ...LAYOUT, 'scripts/foreman-sitting.js': 'module.exports = 1;\n', 'scripts/foreman-sitting.test.js': 'require("./foreman-sitting.js");\n' });
  try {
    assert.ok(own.select(own.change({ 'scripts/foreman-sitting.js': 'module.exports = 2;\n' })).suites.includes('scripts/foreman-sitting.test.js'));
  } finally { own.cleanup(); }
});

test('changed code that no suite reaches is reported as unreferenced and forces the full suite', () => {
  const r = makeRepo({ ...LAYOUT, 'scripts/orphan.js': 'x\n' });
  try {
    const out = r.select(r.change({ 'scripts/orphan.js': 'y\n' }));
    assert.deepStrictEqual(out.unreferenced, ['scripts/orphan.js']);
    assert.strictEqual(out.mode, 'full');
    assert.ok(out.full_reasons.some((x) => x.includes('scripts/orphan.js')));
  } finally { r.cleanup(); }
});

test('a data file is reached through the directory its tests name', () => {
  const r = makeRepo({ ...LAYOUT, 'hooks/tests/fixtures/marker/ok.json': '{}\n', 'hooks/tests/marker.test.sh': '#!/usr/bin/env bash\nFX="$ROOT/hooks/tests/fixtures"\nfor f in "$FX"/marker/$NAME; do cat "$f"; done\n' });
  try {
    const out = r.select(r.change({ 'hooks/tests/fixtures/marker/ok.json': '{"a":1}\n' }));
    assert.strictEqual(out.mode, 'selective');
    assert.deepStrictEqual(out.suites, ['hooks/tests/marker.test.sh']);
  } finally { r.cleanup(); }
});

test('same basename in two directories: the memo does not let the read one vouch for the unread one', () => {
  const files = {
    ...LAYOUT,
    'hooks/tests/fixtures/alpha/x.json': '{}\n',
    'hooks/tests/fixtures/beta/x.json': '{}\n',
    'hooks/tests/alpha.test.sh': '#!/usr/bin/env bash\nFX="$ROOT/hooks/tests/fixtures"\nfor f in "$FX"/alpha/*; do cat "$f"; done\n',
  };
  const one = makeRepo(files);
  try {
    const both = one.select(one.change({ 'hooks/tests/fixtures/alpha/x.json': '{"a":1}\n', 'hooks/tests/fixtures/beta/x.json': '{"b":1}\n' }));
    assert.deepStrictEqual(both.unreferenced, ['hooks/tests/fixtures/beta/x.json']);
    assert.strictEqual(both.mode, 'full');
  } finally { one.cleanup(); }
  const two = makeRepo(files);
  try {
    const alpha = two.select(two.change({ 'hooks/tests/fixtures/alpha/x.json': '{"a":2}\n' }));
    assert.strictEqual(alpha.mode, 'selective');
    assert.deepStrictEqual(alpha.suites, ['hooks/tests/alpha.test.sh']);
  } finally { two.cleanup(); }
});

test('a data file nobody names forces the full suite instead of an empty list', () => {
  const r = makeRepo({ ...LAYOUT, 'hooks/tests/fixtures/stray/x.json': '{}\n' });
  try {
    const out = r.select(r.change({ 'hooks/tests/fixtures/stray/x.json': '{"a":1}\n' }));
    assert.strictEqual(out.mode, 'full');
  } finally { r.cleanup(); }
});

test('content-scanning suites always run on a selective result, but not on a docs-only change', () => {
  const scan = 'hooks/tests/check-js-syntax.test.sh';
  const r = makeRepo({ ...LAYOUT, [scan]: '#!/usr/bin/env bash\necho scan\n' });
  try {
    const out = r.select(r.change({ 'scripts/other.js': 'console.log("changed");\n' }));
    assert.ok(out.suites.includes(scan));
    assert.deepStrictEqual(out.always_run, [scan]);
  } finally { r.cleanup(); }
  const d = makeRepo({ ...LAYOUT, [scan]: '#!/usr/bin/env bash\necho scan\n' });
  try {
    const out = d.select(d.change({ 'docs/note.md': 'more\n' }));
    assert.deepStrictEqual(out.suites, []);
  } finally { d.cleanup(); }
});

test('glob spelled with a quoted or bare variable prefix still means the repo directory', () => {
  for (const spelling of ['"$REPO_ROOT"/scripts/*', '$REPO_ROOT/scripts/*.js', '${ROOT}/scripts/*']) {
    const r = makeRepo({ ...LAYOUT, 'hooks/tests/sweep.test.sh': `#!/usr/bin/env bash\nfor f in ${spelling}; do node --check "$f"; done\n` });
    try {
      const out = r.select(r.change({ 'scripts/other.js': 'console.log("changed");\n' }));
      assert.ok(out.suites.includes('hooks/tests/sweep.test.sh'), spelling);
    } finally { r.cleanup(); }
  }
});

test('--files mode reads the working tree', () => {
  const r = makeRepo(LAYOUT);
  try {
    const out = JSON.parse(execFileSync('node', [SEL, '--root', r.dir, '--files', 'scripts/lib/core.js', '--json'], { stdio: 'pipe' }).toString());
    assert.deepStrictEqual(out.suites, ['hooks/tests/tool.test.sh']);
  } finally { r.cleanup(); }
});

// The real repo root; negative controls run a mutated copy elsewhere and point this at the repo.
const REAL_ROOT = process.env.AFFECTED_SUITES_REAL_ROOT || path.join(__dirname, '..');

test('real tree: files scanned by content-grepping suites select those suites (reviewer repros)', () => {
  const cases = [
    ['src/hooks/handlers/session-start.js', 'hooks/tests/p6d-gates-repair-ladder.test.sh'],
    ['src/hooks/handlers/intent-capture.js', 'hooks/tests/qualify-scorecard-vocabulary.test.sh'],
    ['platforms/codex/plugin/mods/x.js', 'hooks/tests/check-hook-inventory.test.sh'],
    ['skills/zz-new/SKILL.md', 'hooks/tests/skill-count-metadata.test.sh'],
    ['evidence/x/administration/y/run.sh', 'hooks/tests/qualify-recipe-credential-staging.test.sh'],
  ];
  for (const [file, suite] of cases) {
    const out = JSON.parse(execFileSync('node', [SEL, '--root', REAL_ROOT, '--files', file, '--allow-missing', '--json'], { stdio: 'pipe' }).toString());
    assert.strictEqual(out.mode, 'selective', `${file}: expected a selective result`);
    assert.ok(out.always_run.includes(suite), `${file} must run ${suite}`);
  }
  const release = JSON.parse(execFileSync('node', [SEL, '--root', REAL_ROOT, '--files', 'scripts/probe-unknown.js', '--allow-missing', '--release', '--json'], { stdio: 'pipe' }).toString());
  assert.ok(release.suites.includes('hooks/tests/skill-onoff-stage-graph.test.sh'));
});

test('real tree: every suite run.sh discovers is a known suite path', () => {
  const root = REAL_ROOT;
  const out = execFileSync('node', [SEL, '--root', root, '--list-all'], { stdio: 'pipe' }).toString().trim().split('\n');
  assert.ok(out.length > 100);
  assert.ok(out.every((p) => /\.test\.(sh|js)$/.test(p)));
});

// BL-0001 phase 2: mods/live has its own entry (mods/live/run-tests.sh) that run.sh never runs.
const CORE_RUNNER = 'mods/core/run-tests.sh';
const LIVE_RUNNER = 'mods/live/run-tests.sh';
const VIEWER_RUNNER = 'mods/viewer/run-tests.sh'; // the viewer mod shares files with the live mod: a change under either runs both
const RT_RUNNER = 'mods/roundtable/run-tests.sh';
const MOD_RUNNERS = [CORE_RUNNER, LIVE_RUNNER, VIEWER_RUNNER, RT_RUNNER];
const LIVE_FILES = ['mods/live/ui.ts', 'mods/live/band.tsx', 'mods/live/locales/en.json', 'mods/live/locales/zh-TW.json',
  'mods/live/gen-locales.js', 'mods/live/run-tests.sh', 'mods/live/ui.test.ts', 'mods/live/ui-lint.test.js'];

test('mods/live: every kind of file under it adds mods/live/run-tests.sh to extra_runners (real tree, --files)', () => {
  for (const f of LIVE_FILES) {
    const out = JSON.parse(execFileSync('node', [SEL, '--root', REAL_ROOT, '--files', f, '--json'], { stdio: 'pipe' }).toString());
    assert.ok(Array.isArray(out.extra_runners) && out.extra_runners.includes(LIVE_RUNNER), `${f}: extra_runners must name ${LIVE_RUNNER}`);
    assert.ok(out.extra_runners.includes(CORE_RUNNER), `${f}: extra_runners must name ${CORE_RUNNER}`);
    assert.ok(out.extra_runners.includes(VIEWER_RUNNER), `${f}: extra_runners must name ${VIEWER_RUNNER}`);
    assert.ok(out.extra_runners.includes(RT_RUNNER), `${f}: extra_runners must name ${RT_RUNNER}`);
    assert.ok(!out.suites.includes(LIVE_RUNNER), `${f}: run.sh suites stay run.sh suites`);
  }
  const text = execFileSync('node', [SEL, '--root', REAL_ROOT, '--files', 'mods/live/ui.ts'], { stdio: 'pipe' }).toString().trim().split('\n');
  assert.deepStrictEqual(text.slice(-4), MOD_RUNNERS, 'text output ends with the runner lines');
});

test('mods/live: runner is present in selective and in full mode; absent for other diffs', () => {
  const r = makeRepo({ ...LAYOUT, 'mods/live/ui.ts': 'export const a = 1;\n', 'mods/live/run-tests.sh': '#!/usr/bin/env bash\n' });
  try {
    const sel = r.select(r.change({ 'mods/live/ui.ts': 'export const a = 2;\n' }));
    assert.deepStrictEqual(sel.extra_runners, MOD_RUNNERS);
    const full = r.select(r.change({ 'mods/live/ui.ts': 'export const a = 3;\n', 'hooks/hooks.json': '{"x":1}\n' }));
    assert.strictEqual(full.mode, 'full');
    assert.deepStrictEqual(full.extra_runners, MOD_RUNNERS);
  } finally { r.cleanup(); }
  const r2 = makeRepo({ ...LAYOUT, 'mods/live/ui.ts': 'export const a = 1;\n' });
  try {
    const plain = r2.select(r2.change({ 'scripts/other.js': 'console.log("c");\n' }));
    assert.deepStrictEqual(plain.extra_runners, []);
  } finally { r2.cleanup(); }
});

test('mods/viewer and mods/register.ts: a change there adds both mod runners (negative control: a script change adds neither)', () => {
  for (const f of ['mods/core/register.ts', 'mods/core/run-tests.sh', 'mods/viewer/show.ts', 'mods/viewer/pane.tsx', 'mods/viewer/model.test.js', 'mods/viewer/run-tests.sh', 'mods/register.ts']) {
    const out = JSON.parse(execFileSync('node', [SEL, '--root', REAL_ROOT, '--files', f, '--json'], { stdio: 'pipe' }).toString());
    assert.deepStrictEqual(out.extra_runners, MOD_RUNNERS, f);
  }
  const none = JSON.parse(execFileSync('node', [SEL, '--root', REAL_ROOT, '--files', 'scripts/affected-suites.js', '--json'], { stdio: 'pipe' }).toString());
  assert.deepStrictEqual(none.extra_runners, []);
});

// RED at 8c6ebb6de: --run unknown (exit 2); selective ENOENT order; full mode order ''; docs-only 2 !== 0.
function pinSerial(args) {
  if (!args.includes('--run')) return args;
  if (['--jobs', '--serial', '--fast', '--dry-run'].some((f) => args.includes(f))) return args;
  return ['--serial', ...args];
}
function runCli(dir, args) {
  // A nested `node --test` inherits NODE_TEST_CONTEXT and skips the file (no append, rc 0).
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  delete env.NODE_TEST_WORKER_ID
  return spawnSync('node', [SEL, '--root', dir, ...pinSerial(args)], { encoding: 'utf8', env });
}

test('--run selective: suites then extra_runners, every entry runs after a failure, .test.js uses node --test, .sh uses bash', () => {
  const r = makeRepo({
    ...LAYOUT,
    'hooks/tests/bad.test.sh': '#!/usr/bin/env bash\nprintf bad >> order\nexit 3\n',
    'hooks/tests/ok.test.sh': '#!/usr/bin/env bash\nprintf ok >> order\nexit 0\n',
    'hooks/tests/mentions.test.sh': '#!/usr/bin/env bash\necho mods/live/x.js\nexit 0\n',
    'scripts/unit.test.js': "const fs = require('fs');\nfs.appendFileSync('order', 'js:' + process.execArgv.join(' ') + '\\n');\nconst test = require('node:test');\nconst assert = require('node:assert');\ntest('no', () => assert.strictEqual(1, 2));\n",
    'mods/live/x.js': 'module.exports = 1;\n',
    'mods/core/run-tests.sh': '#!/usr/bin/env bash\nprintf core >> order\nexit 0\n',
    'mods/live/run-tests.sh': '#!/usr/bin/env bash\nprintf live >> order\nexit 0\n',
    'mods/viewer/run-tests.sh': '#!/usr/bin/env bash\nprintf view >> order\nexit 0\n',
    'mods/roundtable/run-tests.sh': '#!/usr/bin/env bash\nprintf rt >> order\nexit 0\n',
  });
  try {
    const ran = runCli(r.dir, ['--run', '--files', 'hooks/tests/bad.test.sh', 'hooks/tests/ok.test.sh', 'scripts/unit.test.js', 'mods/live/x.js']);
    assert.notStrictEqual(ran.status, 0);
    const order = fs.readFileSync(path.join(r.dir, 'order'), 'utf8');
    assert.match(order, /bad/);
    assert.match(order, /ok/);
    assert.match(order, /js:--test/);
    assert.match(order, /core/);
    assert.match(order, /live/);
    assert.match(order, /view/);
    assert.ok(order.indexOf('bad') < order.indexOf('ok'));
    assert.ok(order.indexOf('ok') < order.indexOf('js:'));
    assert.ok(order.indexOf('js:') < order.indexOf('core'));
    assert.ok(order.indexOf('core') < order.indexOf('live'));
    assert.ok(order.indexOf('live') < order.indexOf('view'));
    assert.match(ran.stdout, /rc=3 hooks\/tests\/bad\.test\.sh/);
    assert.match(ran.stdout, /rc=0 hooks\/tests\/ok\.test\.sh/);
    assert.match(ran.stdout, /rc=0 mods\/core\/run-tests\.sh/);
    assert.match(ran.stdout, /rc=0 mods\/live\/run-tests\.sh/);
    assert.match(ran.stdout, /rc=0 mods\/viewer\/run-tests\.sh/);
    assert.match(ran.stdout, /summary:/);
  } finally { r.cleanup(); }
});

test('--run full mode never executes hooks/tests/run.sh; it prints full_reasons and the defer line and runs always_run plus extra_runners', () => {
  const r = makeRepo({
    ...LAYOUT,
    'hooks/tests/run.sh': '#!/usr/bin/env bash\nprintf UMBRELLA >> order\n',
    'hooks/tests/ok.test.sh': '#!/usr/bin/env bash\nprintf SUITE >> order\n',
    'hooks/tests/check-js-syntax.test.sh': '#!/usr/bin/env bash\nprintf ALWAYS >> order\nexit 0\n',
    'hooks/hooks.json': '{}\n',
    'mods/live/x.js': 'module.exports = 1;\n',
    'mods/core/run-tests.sh': '#!/usr/bin/env bash\nprintf CORE >> order\nexit 0\n',
    'mods/live/run-tests.sh': '#!/usr/bin/env bash\nprintf LIVE >> order\nexit 0\n',
    'mods/viewer/run-tests.sh': '#!/usr/bin/env bash\nprintf VIEW >> order\nexit 0\n',
    'mods/roundtable/run-tests.sh': '#!/usr/bin/env bash\nprintf RT >> order\nexit 0\n',
  });
  try {
    const head = r.change({ 'hooks/hooks.json': '{"a":1}\n', 'mods/live/x.js': 'module.exports = 2;\n' });
    const ran = runCli(r.dir, ['--run', '--base', r.base, '--head', head]);
    const order = fs.existsSync(path.join(r.dir, 'order')) ? fs.readFileSync(path.join(r.dir, 'order'), 'utf8') : '';
    assert.ok(!order.includes('UMBRELLA'), order);
    assert.ok(!order.includes('SUITE'), order);
    assert.match(order, /ALWAYS/);
    assert.match(order, /CORE/);
    assert.match(order, /LIVE/);
    assert.match(order, /VIEW/);
    assert.match(ran.stdout, /unjudgeable change: hooks\/hooks\.json/);
    assert.match(ran.stdout, /whole suite deferred to the pre-merge run \(CLAUDE\.md Mission graph verification\)/);
    assert.strictEqual(ran.status, 0);
  } finally { r.cleanup(); }
});

test('--run empty suites: docs-only exits 0; a non-doc empty selection exits non-zero', () => {
  const docs = makeRepo(LAYOUT);
  try {
    const ran = runCli(docs.dir, ['--run', '--files', 'docs/note.md']);
    assert.strictEqual(ran.status, 0, ran.stdout + ran.stderr);
  } finally { docs.cleanup(); }
  const mirror = makeRepo({ ...LAYOUT, 'platforms/codex/plugin/only.js': 'module.exports = 1;\n' });
  try {
    const ran = runCli(mirror.dir, ['--run', '--files', 'platforms/codex/plugin/only.js']);
    assert.notStrictEqual(ran.status, 0, ran.stdout);
    assert.match(ran.stdout + ran.stderr, /not every changed file is documentation|empty suites/);
  } finally { mirror.cleanup(); }
});

// RED at 143fdd764: 3 fail — mirror pair unreferenced ['scripts/x.sh']; shared referrer unreferenced ['scripts/b.js']; deleted suite unreferenced ['hooks/tests/lone.test.sh'] (each forces full). Orphan case stayed green.
function filesSelect(dir, files) {
  return JSON.parse(execFileSync('node', [SEL, '--root', dir, '--files', ...files, '--json'], { stdio: 'pipe' }).toString());
}

test('a script and its codex mirror changed together are both reached', () => {
  const r = makeRepo({
    ...LAYOUT,
    'scripts/x.sh': 'echo x\n',
    'platforms/codex/plugin/scripts/x.sh': 'echo x\n',
    'hooks/tests/x.test.sh': '#!/usr/bin/env bash\nbash "$ROOT/scripts/x.sh"\n',
  });
  try {
    const out = r.select(r.change({
      'scripts/x.sh': 'echo y\n',
      'platforms/codex/plugin/scripts/x.sh': 'echo y\n',
    }));
    assert.deepStrictEqual(out.unreferenced, []);
    assert.notStrictEqual(out.mode, 'full');
    const script = filesSelect(r.dir, ['scripts/x.sh']);
    const mirror = filesSelect(r.dir, ['platforms/codex/plugin/scripts/x.sh']);
    const both = filesSelect(r.dir, ['scripts/x.sh', 'platforms/codex/plugin/scripts/x.sh']);
    const union = [...new Set([...script.suites, ...mirror.suites])].sort();
    assert.deepStrictEqual(both.suites, union);
  } finally { r.cleanup(); }
});

test('two seeds that share one referrer suite are both reached', () => {
  const r = makeRepo({
    ...LAYOUT,
    'scripts/a.js': 'module.exports = 1;\n',
    'scripts/b.js': 'module.exports = 2;\n',
    'hooks/tests/ab.test.sh': '#!/usr/bin/env bash\nnode "$ROOT/scripts/a.js"\nnode "$ROOT/scripts/b.js"\n',
  });
  try {
    const out = r.select(r.change({
      'scripts/a.js': 'module.exports = 3;\n',
      'scripts/b.js': 'module.exports = 4;\n',
    }));
    assert.deepStrictEqual(out.unreferenced, []);
    assert.notStrictEqual(out.mode, 'full');
    assert.ok(out.suites.includes('hooks/tests/ab.test.sh'));
  } finally { r.cleanup(); }
});

test('a deleted suite file is not unreferenced and does not force full', () => {
  const r = makeRepo(LAYOUT);
  try {
    const out = r.select(r.change({ 'hooks/tests/lone.test.sh': null }));
    assert.deepStrictEqual(out.unreferenced, []);
    assert.notStrictEqual(out.mode, 'full');
  } finally { r.cleanup(); }
});

// RED at 30454e703: --record unknown (exit 2, stderr "unknown argument: --record"); shape 2!==0; rc record ENOENT; no-run stderr lacks --run.
function gitSha(dir, ref) {
  return execFileSync('git', ['rev-parse', ref], { cwd: dir, stdio: 'pipe' }).toString().trim();
}

test('--record shape: schema 1, full shas, mode selective, suites are the executed {path, rc, seconds} list', () => {
  const r = makeRepo({
    ...LAYOUT,
    'scripts/rec-ok.js': 'console.log("ok");\n',
    'hooks/tests/rec-ok.test.sh': '#!/usr/bin/env bash\necho scripts/rec-ok.js >/dev/null\nexit 0\n',
  });
  try {
    const head = r.change({ 'scripts/rec-ok.js': 'console.log("changed");\n' });
    const rec = path.join(r.dir, 'qc-record.json');
    const ran = runCli(r.dir, ['--base', r.base, '--head', head, '--run', '--record', rec]);
    assert.strictEqual(ran.status, 0, ran.stdout + ran.stderr);
    const doc = JSON.parse(fs.readFileSync(rec, 'utf8'));
    assert.strictEqual(doc.schema, 1);
    assert.strictEqual(doc.head, gitSha(r.dir, head));
    assert.strictEqual(doc.base, gitSha(r.dir, r.base));
    assert.strictEqual(doc.mode, 'selective');
    assert.deepStrictEqual(doc.suites.map((s) => [s.path, s.rc, typeof s.seconds]), [['hooks/tests/rec-ok.test.sh', 0, 'number']]);
    assert.match(ran.stdout, /summary: 1 run, 0 failed\nrecord: /);
  } finally { r.cleanup(); }
});

test('--record captures rc: a suite that exits 1 is rc 1 and the command is non-zero; a passing suite is rc 0', () => {
  const r = makeRepo({
    ...LAYOUT,
    'scripts/rc-target.js': 'console.log(1);\n',
    'hooks/tests/rc-fail.test.sh': '#!/usr/bin/env bash\necho scripts/rc-target.js >/dev/null\nexit 1\n',
    'hooks/tests/rc-pass.test.sh': '#!/usr/bin/env bash\necho scripts/rc-target.js >/dev/null\nexit 0\n',
  });
  try {
    const head = r.change({ 'scripts/rc-target.js': 'console.log(2);\n' });
    const rec = path.join(r.dir, 'qc-rc.json');
    const ran = runCli(r.dir, ['--base', r.base, '--head', head, '--run', '--record', rec]);
    assert.notStrictEqual(ran.status, 0);
    const doc = JSON.parse(fs.readFileSync(rec, 'utf8'));
    assert.deepStrictEqual(doc.suites.map((s) => [s.path, s.rc]), [['hooks/tests/rc-fail.test.sh', 1], ['hooks/tests/rc-pass.test.sh', 0]]);
  } finally { r.cleanup(); }
});

test('--record without --run exits 2, names --run, writes nothing; default path is git-common-dir/autopilot/qc-runs/<full sha>.json', () => {
  const r = makeRepo({
    ...LAYOUT,
    'scripts/def-rec.js': 'console.log(1);\n',
    'hooks/tests/def-rec.test.sh': '#!/usr/bin/env bash\necho scripts/def-rec.js >/dev/null\nexit 0\n',
  });
  try {
    const missing = path.join(r.dir, 'should-not-exist.json');
    const bad = runCli(r.dir, ['--record', missing]);
    assert.strictEqual(bad.status, 2);
    assert.match(bad.stderr, /--run/);
    assert.strictEqual(fs.existsSync(missing), false);
    const head = r.change({ 'scripts/def-rec.js': 'console.log(2);\n' });
    const ok = runCli(r.dir, ['--base', r.base, '--head', head, '--run', '--record']);
    assert.strictEqual(ok.status, 0, ok.stdout + ok.stderr);
    const sha = gitSha(r.dir, head);
    let common = execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd: r.dir, stdio: 'pipe' }).toString().trim();
    if (!path.isAbsolute(common)) common = path.resolve(r.dir, common);
    const rec = path.join(common, 'autopilot', 'qc-runs', `${sha}.json`);
    const doc = JSON.parse(fs.readFileSync(rec, 'utf8'));
    assert.strictEqual(doc.schema, 1);
    assert.strictEqual(doc.head, sha);
    assert.deepStrictEqual(doc.suites.map((s) => [s.path, s.rc]), [['hooks/tests/def-rec.test.sh', 0]]);
    assert.match(ok.stdout, new RegExp(`record: ${rec.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&')}`));
  } finally { r.cleanup(); }
});

// # RED at 06bfd321a: 4 fail — helper glob still selects b.test.sh; mirror seed still selects engine.test.sh; prose plans/evidence still selects plans-loop.test.sh; real tree dev-setup selected 545.
test('BL-0213 helper extensionless directory glob does not select every suite that sources the helper', () => {
  const r = makeRepo({
    ...LAYOUT,
    'hooks/tests/lib.sh': '#!/usr/bin/env bash\nfor f in "$REPO_ROOT"/scripts/*; do ln -s "$f" "$DEST/"; done\n',
    'hooks/tests/a.test.sh': '#!/usr/bin/env bash\nsource "$ROOT/hooks/tests/lib.sh"\nbash "$ROOT/scripts/x.sh"\n',
    'hooks/tests/b.test.sh': '#!/usr/bin/env bash\nsource "$ROOT/hooks/tests/lib.sh"\n',
    'scripts/x.sh': 'echo x\n',
    'scripts/y.sh': 'echo y\n',
    'hooks/tests/y.test.sh': '#!/usr/bin/env bash\nbash "$ROOT/scripts/y.sh"\n',
  });
  try {
    const x = r.select(r.change({ 'scripts/x.sh': 'echo x2\n' }));
    assert.ok(x.suites.includes('hooks/tests/a.test.sh'));
    assert.ok(!x.suites.includes('hooks/tests/b.test.sh'));
    const lib = filesSelect(r.dir, ['hooks/tests/lib.sh']);
    assert.ok(lib.suites.includes('hooks/tests/a.test.sh'));
    assert.ok(lib.suites.includes('hooks/tests/b.test.sh'));
  } finally { r.cleanup(); }
});

test('BL-0213 a suite own extensionless directory glob still selects that suite', () => {
  const r = makeRepo({
    ...LAYOUT,
    'hooks/tests/suite-glob.test.sh': '#!/usr/bin/env bash\nfor f in "$ROOT"/scripts/*; do bash "$f"; done\n',
    'scripts/z.sh': 'echo z\n',
  });
  try {
    const out = r.select(r.change({ 'scripts/z.sh': 'echo z2\n' }));
    assert.ok(out.suites.includes('hooks/tests/suite-glob.test.sh'));
  } finally { r.cleanup(); }
});

test('BL-0213 helper glob with an extension still selects a suite that sources the helper', () => {
  const r = makeRepo({
    ...LAYOUT,
    'hooks/tests/lib.sh': '#!/usr/bin/env bash\nfor f in "$REPO_ROOT"/scripts/*.sh; do bash "$f"; done\n',
    'hooks/tests/helper-ext.test.sh': '#!/usr/bin/env bash\nsource "$ROOT/hooks/tests/lib.sh"\n',
    'scripts/w.sh': 'echo w\n',
  });
  try {
    const out = r.select(r.change({ 'scripts/w.sh': 'echo w2\n' }));
    assert.ok(out.suites.includes('hooks/tests/helper-ext.test.sh'));
  } finally { r.cleanup(); }
});

test('BL-0213 a platforms mirror seed matches only a literal repo-relative path', () => {
  const mirror = 'platforms/codex/plugin/src/engine/res.js';
  const r = makeRepo({
    ...LAYOUT,
    'src/engine/res.js': 'module.exports = 1;\n',
    [mirror]: 'module.exports = 1;\n',
    'src/engine/engine.js': "const res = require('./res');\nmodule.exports = res;\n",
    'hooks/tests/engine.test.sh': '#!/usr/bin/env bash\nnode "$ROOT/src/engine/engine.js"\n',
    'hooks/tests/mirror-path.test.sh': `#!/usr/bin/env bash\necho ${mirror}\n`,
  });
  try {
    const onlyMirror = filesSelect(r.dir, [mirror]);
    assert.ok(!onlyMirror.suites.includes('hooks/tests/engine.test.sh'));
    assert.ok(onlyMirror.suites.includes('hooks/tests/mirror-path.test.sh'));
    const source = filesSelect(r.dir, ['src/engine/res.js']);
    assert.ok(source.suites.includes('hooks/tests/engine.test.sh'));
  } finally { r.cleanup(); }
});

test('BL-0213 prose category directory names do not select a suite that only names the category', () => {
  const r = makeRepo({
    ...LAYOUT,
    'docs/plans/p.md': '# plan\n',
    'hooks/tests/plans-loop.test.sh': '#!/usr/bin/env bash\nfor f in evidence/; do echo "$f"; done\n',
  });
  try {
    const out = r.select(r.change({
      'docs/plans/p.md': '# edited\n',
      'scripts/other.js': 'console.log("changed");\n',
    }));
    assert.ok(!out.suites.includes('hooks/tests/plans-loop.test.sh'));
    assert.ok(out.suites.includes('hooks/tests/other.test.sh'));
  } finally { r.cleanup(); }
});

test('BL-0213 a suite that names a prose file by basename is still selected', () => {
  const r = makeRepo({
    ...LAYOUT,
    'docs/plans/p.md': '# plan\n',
    'hooks/tests/plan-name.test.sh': '#!/usr/bin/env bash\ncat "$ROOT/docs/plans/p.md"\n',
  });
  try {
    const out = r.select(r.change({ 'docs/plans/p.md': '# edited\n', 'scripts/other.js': 'console.log("c");\n' }));
    assert.ok(out.suites.includes('hooks/tests/plan-name.test.sh'));
  } finally { r.cleanup(); }
});

test('BL-0213 a dated evidence directory still selects the suite that names it', () => {
  const note = 'evidence/2026-01-01-x/note.md';
  const r = makeRepo({
    ...LAYOUT,
    [note]: '# note\n',
    'hooks/tests/dated-evidence.test.sh': '#!/usr/bin/env bash\nfor f in evidence/2026-01-01-x/; do cat "$f"; done\n',
  });
  try {
    const out = r.select(r.change({ [note]: '# edited\n', 'scripts/other.js': 'console.log("c");\n' }));
    assert.ok(out.suites.includes('hooks/tests/dated-evidence.test.sh'));
  } finally { r.cleanup(); }
});

test('BL-0213 a prose category name outside docs/ still selects the suite that names it', () => {
  const note = 'website/plans/p.md';
  const r = makeRepo({
    ...LAYOUT,
    [note]: '# p\n',
    'hooks/tests/site-plan.test.sh': '#!/usr/bin/env bash\ncat "$ROOT/plans/p.md"\n',
  });
  try {
    const out = r.select(r.change({ [note]: '# edited\n', 'scripts/other.js': 'console.log("c");\n' }));
    assert.ok(out.suites.includes('hooks/tests/site-plan.test.sh'));
  } finally { r.cleanup(); }
});

// # RED at 78a293f6a: generic-stem "index" still selected word-index.test.sh; b8bdd61f3 file list selected 461.
test('BL-0213 a suite that shells out to a uniquely named extensionless script is still selected', () => {
  const r = makeRepo({
    ...LAYOUT,
    'scripts/only-once.sh': 'echo once\n',
    'hooks/tests/only-once.test.sh': '#!/usr/bin/env bash\nbash "only-once"\n',
  });
  try {
    const out = r.select(r.change({ 'scripts/only-once.sh': 'echo twice\n' }));
    assert.ok(out.suites.includes('hooks/tests/only-once.test.sh'));
  } finally { r.cleanup(); }
});

test('BL-0213 a suite that requires a same-stem file with a path is still selected', () => {
  const r = makeRepo({
    ...LAYOUT,
    'src/a/index.js': 'module.exports = 1;\n',
    'src/b/index.js': 'module.exports = 2;\n',
    'hooks/tests/path-index.test.sh': '#!/usr/bin/env bash\nnode "$ROOT/src/a/index"\n',
  });
  try {
    const out = r.select(r.change({ 'src/a/index.js': 'module.exports = 3;\n' }));
    assert.ok(out.suites.includes('hooks/tests/path-index.test.sh'));
  } finally { r.cleanup(); }
});

test('BL-0213 a generic stem mention alone does not select a suite', () => {
  const r = makeRepo({
    ...LAYOUT,
    'src/a/index.js': 'module.exports = 1;\n',
    'src/b/index.js': 'module.exports = 2;\n',
    'hooks/tests/word-index.test.sh': '#!/usr/bin/env bash\necho "index"\n',
  });
  try {
    const out = r.select(r.change({ 'src/a/index.js': 'module.exports = 3;\n' }));
    assert.ok(!out.suites.includes('hooks/tests/word-index.test.sh'));
  } finally { r.cleanup(); }
});

// # RED at 2536401a2: comment-only.test.sh still selected; b8bdd61f3 selected 228 (bound 120).
test('BL-0213 a name only in a star-comment line or a block comment does not create an edge', () => {
  const r = makeRepo({
    ...LAYOUT,
    'scripts/target.js': 'module.exports = 1;\n',
    'scripts/comment-only.js': '/**\n * see scripts/target.js in a star line\n */\nconst x = 1;\n/* block scripts/target.js */\n',
    'scripts/real-user.js': "const t = require('./target.js');\n",
    'hooks/tests/comment-only.test.sh': '#!/usr/bin/env bash\nnode "$ROOT/scripts/comment-only.js"\n',
    'hooks/tests/real-user.test.sh': '#!/usr/bin/env bash\nnode "$ROOT/scripts/real-user.js"\n',
  });
  try {
    const out = r.select(r.change({ 'scripts/target.js': 'module.exports = 2;\n' }));
    assert.ok(!out.suites.includes('hooks/tests/comment-only.test.sh'));
    assert.ok(out.suites.includes('hooks/tests/real-user.test.sh'));
  } finally { r.cleanup(); }
});

test('BL-0213 a helper call that reads a named file as data still creates a weak edge', () => {
  const r = makeRepo({
    ...LAYOUT,
    'scripts/target.js': 'module.exports = 1;\n',
    'scripts/reader.js': "function fileContains(rel, needle) { return false; }\nif (fileContains('scripts/target.js', 'marker')) console.log(1);\n",
    'hooks/tests/reader.test.sh': '#!/usr/bin/env bash\nnode "$ROOT/scripts/reader.js"\n',
  });
  try {
    const out = r.select(r.change({ 'scripts/target.js': 'module.exports = 2;\n' }));
    assert.ok(out.suites.includes('hooks/tests/reader.test.sh'));
  } finally { r.cleanup(); }
});

test('BL-0213 real tree: dev-setup, mirror, plan, and the three merges stay under per-revision bounds', () => {
  // --files on this tree: dev-setup.sh measured 171 of 1353 suites (12.6%) at 6a5e2ce577 (2026-12-12),
  // bound 216 = 0.16 * total_suites (headroom +45 above the measurement; below 300 until >1875 suites).
  // The old cap 150 was pinned 2026-10-20 when the measurement was 39; the selector and dev-setup.sh
  // are unchanged since (zero diff a9352b212f..HEAD), the growth is the repo's (39 -> 171), and the
  // bound keeps its intent: headroom above the measurement, red well before "nearly every suite".
  // review-resolution mirror measured 22, bound 80; docs plan measured 12, bound 60.
  // Merges use --base <rev>^1 --head <rev> (the mode that produced the counts below), each
  // bound a fraction of stats.total_suites so it grows with the repo.
  // d997355a9 measured 102, bound 0.25 * total_suites (~156). Headroom is for a few restored
  // requires; a slip back toward 300 fails this bound.
  // b8bdd61f3 measured 269, bound 0.5 * total_suites (~312). This merge touches engine core,
  // so half the list is the ceiling; it still rejects "nearly every suite".
  // 3765302f3 measured 83, bound 0.2 * total_suites (~125). A small diff; 0.2 turns red well
  // before the old shared 0.5 cap, where a regression to 300 would have stayed green.
  const run = (files) => JSON.parse(execFileSync('node', [SEL, '--root', REAL_ROOT, '--files', ...files, '--allow-missing', '--json'], { stdio: 'pipe' }).toString());
  const dev = run(['scripts/dev-setup.sh']);
  const devCap = dev.stats.total_suites * 0.16;
  assert.ok(dev.suites.length < devCap, `dev-setup selected ${dev.suites.length} of ${dev.stats.total_suites} (cap ${devCap})`);
  assert.ok(dev.suites.includes('hooks/tests/dev-setup.test.sh'));
  const mirror = run(['platforms/codex/plugin/src/engine/review-resolution.js']);
  assert.ok(mirror.suites.length < 80, `mirror selected ${mirror.suites.length}`);
  const plan = run(['docs/plans/2026-10-17-review-only-campaign-fix-increment.md']);
  assert.ok(plan.suites.length < 60, `plan selected ${plan.suites.length}`);
  const bounds = { d997355a9: 0.25, b8bdd61f3: 0.5, '3765302f3': 0.2 };
  for (const [rev, fraction] of Object.entries(bounds)) {
    const out = JSON.parse(execFileSync('node', [SEL, '--root', REAL_ROOT, '--base', `${rev}^1`, '--head', rev, '--json'], { stdio: 'pipe' }).toString());
    const cap = out.stats.total_suites * fraction;
    assert.ok(out.stats.selected < cap, `${rev} selected ${out.stats.selected} of ${out.stats.total_suites} (cap ${cap})`);
  }
});

// # RED at 966a3c917: string slash-star wipes the later require; mirror stem count drops the bare name; docs/plans/*.md is skipped as a category glob; dated evidence uses a json seed.
test('BL-0213 a slash-star inside a JS string does not erase a later require', () => {
  const r = makeRepo({
    ...LAYOUT,
    'scripts/needed.js': 'module.exports = 1;\n',
    'scripts/holder.js': "const g = 'scripts/*';\nconst h = dir + '/*';\nconst t = require('./needed.js');\nconst glob = 'docs/**/*.md';\nconst later = 'hooks/tests/**/*.test.sh';\n",
    'hooks/tests/holder.test.sh': '#!/usr/bin/env bash\nnode "$ROOT/scripts/holder.js"\n',
  });
  try {
    const out = r.select(r.change({ 'scripts/needed.js': 'module.exports = 2;\n' }));
    assert.ok(out.suites.includes('hooks/tests/holder.test.sh'));
  } finally { r.cleanup(); }
});

test('BL-0213 a bare name still selects when the only duplicate stem is a platforms mirror', () => {
  const r = makeRepo({
    ...LAYOUT,
    'src/engine/review-resolution.js': 'module.exports = 1;\n',
    'platforms/codex/plugin/src/engine/review-resolution.js': 'module.exports = 1;\n',
    'hooks/tests/review-resolution.test.sh': '#!/usr/bin/env bash\nfor m in "review-resolution"; do node "$ROOT/src/engine/$m.js"; done\n',
  });
  try {
    const out = r.select(r.change({ 'src/engine/review-resolution.js': 'module.exports = 2;\n' }));
    assert.ok(out.suites.includes('hooks/tests/review-resolution.test.sh'));
  } finally { r.cleanup(); }
});

test('BL-0213 a docs plan glob with an extension still selects the suite that lints it', () => {
  const r = makeRepo({
    ...LAYOUT,
    'docs/plans/p.md': '# plan\n',
    'hooks/tests/plan-glob.test.sh': '#!/usr/bin/env bash\nfor f in docs/plans/*.md; do bash "$ROOT/scripts/lint-plan.sh" "$f"; done\n',
  });
  try {
    const out = r.select(r.change({ 'docs/plans/p.md': '# edited\n', 'scripts/other.js': 'console.log("c");\n' }));
    assert.ok(out.suites.includes('hooks/tests/plan-glob.test.sh'));
  } finally { r.cleanup(); }
});

test('BL-0213 a star line outside a block comment still creates an edge', () => {
  const r = makeRepo({
    ...LAYOUT,
    'scripts/target.js': 'module.exports = 1;\n',
    'scripts/star-line.js': 'const x = 1;\n * scripts/target.js\n',
    'hooks/tests/star-line.test.sh': '#!/usr/bin/env bash\nnode "$ROOT/scripts/star-line.js"\n',
  });
  try {
    const out = r.select(r.change({ 'scripts/target.js': 'module.exports = 2;\n' }));
    assert.ok(out.suites.includes('hooks/tests/star-line.test.sh'));
  } finally { r.cleanup(); }
});

// # RED at f46f0a761: regexp slash-star drops the later require (splitter.test.sh absent); trailing // see /* does the same (noted.test.sh absent). Line-leading JSDoc already created no edge.
test('BL-0213 a slash-star inside a regexp literal does not erase a later require', () => {
  const r = makeRepo({
    ...LAYOUT,
    'scripts/needed.js': 'module.exports = 1;\n',
    'scripts/splitter.js': "const parts = split(/[/*]/);\nconst t = require('./needed.js');\n*/\n",
    'hooks/tests/splitter.test.sh': '#!/usr/bin/env bash\nnode "$ROOT/scripts/splitter.js"\n',
  });
  try {
    const out = r.select(r.change({ 'scripts/needed.js': 'module.exports = 2;\n' }));
    assert.ok(out.suites.includes('hooks/tests/splitter.test.sh'));
  } finally { r.cleanup(); }
});

test('BL-0213 a slash-star inside a trailing line comment does not erase a later require', () => {
  const r = makeRepo({
    ...LAYOUT,
    'scripts/needed.js': 'module.exports = 1;\n',
    'scripts/noted.js': "const x = 1; // see /*\nconst t = require('./needed.js');\n*/\n",
    'hooks/tests/noted.test.sh': '#!/usr/bin/env bash\nnode "$ROOT/scripts/noted.js"\n',
  });
  try {
    const out = r.select(r.change({ 'scripts/needed.js': 'module.exports = 2;\n' }));
    assert.ok(out.suites.includes('hooks/tests/noted.test.sh'));
  } finally { r.cleanup(); }
});

test('BL-0213 a name mentioned only inside a line-leading JSDoc block creates no edge', () => {
  const r = makeRepo({
    ...LAYOUT,
    'scripts/target.js': 'module.exports = 1;\n',
    'scripts/documented.js': '/**\n * see scripts/target.js\n */\nconst x = 1;\n',
    'hooks/tests/documented.test.sh': '#!/usr/bin/env bash\nnode "$ROOT/scripts/documented.js"\n',
  });
  try {
    const out = r.select(r.change({ 'scripts/target.js': 'module.exports = 2;\n' }));
    assert.ok(!out.suites.includes('hooks/tests/documented.test.sh'));
  } finally { r.cleanup(); }
});

// RED at e6fa3b6d7: --budget-seconds unknown (exit 2, stderr "unknown argument: --budget-seconds"), so every budget case below fails.
// BL-0213 time budget: --budget-seconds changes only the run order and when to stop, never which suites are selected.
const BUDGET_LAYOUT = {
  'scripts/lib/a.js': 'module.exports = 1;\n',
  'scripts/b.js': "require('./lib/a.js');\n",
  // Name order is the reverse of distance order: the near suite sorts last.
  'hooks/tests/a-far.test.sh': '#!/usr/bin/env bash\nprintf far1 >> order\nsleep 1\necho scripts/b.js >/dev/null\n',
  'hooks/tests/c-far.test.sh': '#!/usr/bin/env bash\nprintf far2 >> order\nsleep 1\necho scripts/b.js >/dev/null\n',
  'hooks/tests/z-near.test.sh': '#!/usr/bin/env bash\nprintf near >> order\nsleep 1\necho scripts/lib/a.js >/dev/null\n',
};
const BUDGET_ARGS = ['--run', '--files', 'scripts/lib/a.js'];
const readOrder = (dir) => { try { return fs.readFileSync(path.join(dir, 'order'), 'utf8'); } catch { return ''; } };

test('budget: the suite that names the changed file runs first, then farther ones', () => {
  const r = makeRepo(BUDGET_LAYOUT);
  try {
    const ran = runCli(r.dir, [...BUDGET_ARGS, '--budget-seconds', '600']);
    assert.strictEqual(ran.status, 0, ran.stdout + ran.stderr);
    assert.strictEqual(readOrder(r.dir), 'nearfar1far2');
  } finally { r.cleanup(); }
});

test('budget: after the budget runs out no new suite starts and the skipped ones are listed; exit 3', () => {
  const r = makeRepo(BUDGET_LAYOUT);
  try {
    const ran = runCli(r.dir, [...BUDGET_ARGS, '--budget-seconds', '1']);
    assert.strictEqual(ran.status, 3, ran.stdout + ran.stderr);
    assert.strictEqual(readOrder(r.dir), 'near');
    assert.match(ran.stdout, /rc=0 hooks\/tests\/z-near\.test\.sh/);
    assert.doesNotMatch(ran.stdout, /rc=\d+ hooks\/tests\/a-far/);
    assert.match(ran.stdout, /skipped_for_budget: 2/);
    assert.match(ran.stdout, /not run \(budget\): hooks\/tests\/a-far\.test\.sh/);
    assert.match(ran.stdout, /not run \(budget\): hooks\/tests\/c-far\.test\.sh/);
  } finally { r.cleanup(); }
});

test('budget: a red suite among the executed ones still exits 1, not 3', () => {
  const r = makeRepo({ ...BUDGET_LAYOUT, 'hooks/tests/z-near.test.sh': '#!/usr/bin/env bash\necho scripts/lib/a.js >/dev/null\nsleep 1\nexit 4\n' });
  try {
    const ran = runCli(r.dir, [...BUDGET_ARGS, '--budget-seconds', '1']);
    assert.strictEqual(ran.status, 1, ran.stdout + ran.stderr);
    assert.match(ran.stdout, /skipped_for_budget: 2/);
  } finally { r.cleanup(); }
});

test('budget: when everything finishes inside the budget the exit code is the ordinary 0', () => {
  const r = makeRepo(BUDGET_LAYOUT);
  try {
    const ran = runCli(r.dir, [...BUDGET_ARGS, '--budget-seconds', '600']);
    assert.strictEqual(ran.status, 0);
    assert.match(ran.stdout, /skipped_for_budget: 0/);
  } finally { r.cleanup(); }
});

test('budget: without --budget-seconds the run is the base behaviour (name order, no budget lines)', () => {
  const r = makeRepo(BUDGET_LAYOUT);
  try {
    const ran = runCli(r.dir, BUDGET_ARGS);
    assert.strictEqual(ran.status, 0, ran.stdout + ran.stderr);
    assert.strictEqual(readOrder(r.dir), 'far1far2near');
    assert.doesNotMatch(ran.stdout, /budget/);
    assert.match(ran.stdout, /summary: 3 run, 0 failed/);
  } finally { r.cleanup(); }
});

test('budget: selection is unchanged and --budget-seconds without --run or with a bad value is a usage error', () => {
  const r = makeRepo(BUDGET_LAYOUT);
  try {
    const plain = runCli(r.dir, ['--files', 'scripts/lib/a.js', '--json']);
    assert.deepStrictEqual(JSON.parse(plain.stdout).suites, ['hooks/tests/a-far.test.sh', 'hooks/tests/c-far.test.sh', 'hooks/tests/z-near.test.sh']);
    const noRun = runCli(r.dir, ['--files', 'scripts/lib/a.js', '--budget-seconds', '5']);
    assert.strictEqual(noRun.status, 2);
    assert.match(noRun.stderr, /--run/);
    for (const bad of ['0', '-3', 'abc', '']) {
      const x = runCli(r.dir, [...BUDGET_ARGS, '--budget-seconds', bad]);
      assert.strictEqual(x.status, 2, `value ${JSON.stringify(bad)}: ${x.stdout}${x.stderr}`);
    }
  } finally { r.cleanup(); }
});

test('budget: --json prints budget, executed and skipped_for_budget; --record stores the same', () => {
  const r = makeRepo(BUDGET_LAYOUT);
  try {
    const head = r.change({ 'scripts/lib/a.js': 'module.exports = 2;\n' });
    const rec = path.join(r.dir, 'qc-record.json');
    const ran = runCli(r.dir, ['--base', r.base, '--head', head, '--run', '--json', '--record', rec, '--budget-seconds', '1']);
    assert.strictEqual(ran.status, 3, ran.stdout + ran.stderr);
    const jsonStart = ran.stdout.lastIndexOf('\n{');
    const out = JSON.parse(ran.stdout.slice(jsonStart + 1, ran.stdout.indexOf('\nrecord: ')));
    assert.strictEqual(out.budget, 1);
    assert.deepStrictEqual(out.executed, ['hooks/tests/z-near.test.sh']);
    assert.deepStrictEqual(out.skipped_for_budget, ['hooks/tests/a-far.test.sh', 'hooks/tests/c-far.test.sh']);
    const doc = JSON.parse(fs.readFileSync(rec, 'utf8'));
    assert.strictEqual(doc.budget, 1);
    assert.deepStrictEqual(doc.executed, ['hooks/tests/z-near.test.sh']);
    assert.deepStrictEqual(doc.skipped_for_budget, ['hooks/tests/a-far.test.sh', 'hooks/tests/c-far.test.sh']);
    assert.deepStrictEqual(doc.suites.map((s) => [s.path, s.rc]), [['hooks/tests/z-near.test.sh', 0]]);
    // Without a budget the record keeps the schema-1 shape: no budget keys.
    const rec2 = path.join(r.dir, 'qc-record2.json');
    runCli(r.dir, ['--base', r.base, '--head', head, '--run', '--record', rec2]);
    const plain = JSON.parse(fs.readFileSync(rec2, 'utf8'));
    assert.deepStrictEqual(Object.keys(plain), ['schema', 'head', 'base', 'mode', 'suites']);
  } finally { r.cleanup(); }
});

test('budget: at equal distance a suite with a shorter recorded time runs first', () => {
  const r = makeRepo({
    'scripts/lib/a.js': 'module.exports = 1;\n',
    'hooks/tests/a-slow.test.sh': '#!/usr/bin/env bash\nprintf slow >> order\necho scripts/lib/a.js >/dev/null\n',
    'hooks/tests/b-fast.test.sh': '#!/usr/bin/env bash\nprintf fast >> order\necho scripts/lib/a.js >/dev/null\n',
  });
  try {
    const head = r.change({ 'scripts/lib/a.js': 'module.exports = 2;\n' });
    const hist = path.join(r.dir, '.git', 'autopilot', 'qc-runs');
    fs.mkdirSync(hist, { recursive: true });
    fs.writeFileSync(path.join(hist, 'old.json'), JSON.stringify({ schema: 1, head: 'x', base: 'y', mode: 'selective', suites: [{ path: 'hooks/tests/a-slow.test.sh', rc: 0, seconds: 90 }, { path: 'hooks/tests/b-fast.test.sh', rc: 0, seconds: 2 }] }));
    const ran = runCli(r.dir, ['--base', r.base, '--head', head, '--run', '--budget-seconds', '600']);
    assert.strictEqual(ran.status, 0, ran.stdout + ran.stderr);
    assert.strictEqual(readOrder(r.dir), 'fastslow');
  } finally { r.cleanup(); }
});

// RED at 6ef5351df: AssertionError "direct reference must run first" (a-indirect ran before z-direct; both were ranked distance 2 from the selector chain).
test('budget: a direct reference runs before an indirect one even when the selector chain for the direct suite is longer', () => {
  // z-direct names seed.js in text (weak) and also requires bridge.js -> seed.js; the selector keeps the
  // cheaper-cost chain through bridge (2 hops), hiding the direct reference. a-indirect only reaches seed via other.js.
  const r = makeRepo({
    'scripts/seed.js': 'module.exports = 1;\n',
    'scripts/bridge.js': "require('./seed.js');\n",
    'scripts/other.js': "require('./seed.js');\n",
    'scripts/z-direct.test.js': 'console.log("scripts/seed.js"); require("./bridge.js");\n',
    'scripts/a-indirect.test.js': 'require("./other.js");\n',
  });
  try {
    const ran = runCli(r.dir, ['--run', '--files', 'scripts/seed.js', '--budget-seconds', '600']);
    assert.strictEqual(ran.status, 0, ran.stdout + ran.stderr);
    const z = ran.stdout.indexOf('rc=0 scripts/z-direct.test.js');
    const a = ran.stdout.indexOf('rc=0 scripts/a-indirect.test.js');
    assert.ok(z >= 0 && a >= 0, ran.stdout);
    assert.ok(z < a, 'direct reference must run first:\n' + ran.stdout);
    // The selected set is unchanged by the ordering.
    const sel = JSON.parse(runCli(r.dir, ['--files', 'scripts/seed.js', '--json']).stdout);
    assert.deepStrictEqual(sel.suites, ['scripts/a-indirect.test.js', 'scripts/z-direct.test.js']);
  } finally { r.cleanup(); }
});

// ---- --entry-timeout / --attribute ----
function runSel(r, args, opts = {}) {
  return spawnSync('node', [SEL, '--root', r.dir, ...pinSerial(args)], { encoding: 'utf8', ...opts });
}
function worktreeLeft(r) {
  return execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: r.dir }).toString().split('\n').filter((l) => l.startsWith('worktree ')).length;
}
const GREEN = '#!/usr/bin/env bash\nexit 0\n';
const RED = '#!/usr/bin/env bash\nexit 1\n';
const TLAYOUT = (a, b) => ({ 'scripts/tool.js': 'x\n', 'hooks/tests/a.test.sh': a, 'hooks/tests/b.test.sh': b });
function touch(r) {
  return r.change({ 'scripts/tool.js': 'y\n', 'hooks/tests/a.test.sh': fs.readFileSync(path.join(r.dir, 'hooks/tests/a.test.sh'), 'utf8') + 'echo scripts/tool.js\n', 'hooks/tests/b.test.sh': fs.readFileSync(path.join(r.dir, 'hooks/tests/b.test.sh'), 'utf8') + 'echo scripts/tool.js\n' });
}

test('--entry-timeout kills a sleeping suite, rc 124, marked timeout', () => {
  const r = makeRepo(TLAYOUT('#!/usr/bin/env bash\nsleep 1000\n', GREEN));
  try {
    const head = touch(r);
    const t0 = Date.now();
    const p = runSel(r, ['--base', r.base, '--head', head, '--run', '--entry-timeout', '1']);
    assert.ok(Date.now() - t0 < 20000);
    assert.match(p.stdout, /rc=124 hooks\/tests\/a\.test\.sh/);
    assert.match(p.stdout, /\(timeout: hooks\/tests\/a\.test\.sh\)/);
    assert.strictEqual(p.status, 1);
  } finally { r.cleanup(); }
});

test('--attribute: red at head and base is preexisting, exit 0, worktree gone, base_rc recorded', () => {
  const r = makeRepo(TLAYOUT(RED, GREEN));
  try {
    const head = touch(r);
    const rec = path.join(r.dir, 'rec.json');
    const p = runSel(r, ['--base', r.base, '--head', head, '--run', '--attribute', '--record', rec]);
    assert.strictEqual(p.status, 0, p.stdout + p.stderr);
    assert.match(p.stdout, /attribution: preexisting 1: hooks\/tests\/a\.test\.sh/);
    assert.match(p.stdout, /attribution: new 0/);
    assert.strictEqual(worktreeLeft(r), 1);
    const j = JSON.parse(fs.readFileSync(rec, 'utf8'));
    assert.deepStrictEqual(Object.keys(j), ['schema', 'head', 'base', 'mode', 'suites']);
    const sa = j.suites.find((s) => s.path === 'hooks/tests/a.test.sh');
    assert.deepStrictEqual(Object.keys(sa), ['path', 'rc', 'seconds', 'base_rc']);
    assert.strictEqual(sa.base_rc, 1);
    assert.deepStrictEqual(Object.keys(j.suites.find((s) => s.path === 'hooks/tests/b.test.sh')), ['path', 'rc', 'seconds']);
  } finally { r.cleanup(); }
});

test('--attribute: red only at head is new, exit non-zero', () => {
  const r = makeRepo(TLAYOUT(GREEN, GREEN));
  try {
    const head = r.change({ 'scripts/tool.js': 'y\n', 'hooks/tests/a.test.sh': '#!/usr/bin/env bash\necho scripts/tool.js\nexit 1\n', 'hooks/tests/b.test.sh': GREEN + 'echo scripts/tool.js\n' });
    const p = runSel(r, ['--base', r.base, '--head', head, '--run', '--attribute']);
    assert.strictEqual(p.status, 1);
    assert.match(p.stdout, /attribution: new 1: hooks\/tests\/a\.test\.sh/);
    assert.strictEqual(worktreeLeft(r), 1);
  } finally { r.cleanup(); }
});

test('--attribute: base timeout is unattributed, not preexisting, exit non-zero', () => {
  const r = makeRepo(TLAYOUT('#!/usr/bin/env bash\nsleep 1000\n', GREEN));
  try {
    const head = r.change({ 'scripts/tool.js': 'y\n', 'hooks/tests/a.test.sh': '#!/usr/bin/env bash\necho scripts/tool.js\nexit 1\n', 'hooks/tests/b.test.sh': GREEN + 'echo scripts/tool.js\n' });
    const p = runSel(r, ['--base', r.base, '--head', head, '--run', '--attribute', '--entry-timeout', '1']);
    assert.strictEqual(p.status, 1, p.stdout + p.stderr);
    assert.match(p.stdout, /attribution: preexisting 0/);
    assert.match(p.stdout, /attribution: unattributed 1: hooks\/tests\/a\.test\.sh/);
    assert.strictEqual(worktreeLeft(r), 1);
  } finally { r.cleanup(); }
});

test('--attribute: base exits 124 on its own (no --entry-timeout) is unattributed, not preexisting, exit 1', () => {
  const r = makeRepo(TLAYOUT('#!/usr/bin/env bash\nexit 124\n', GREEN));
  try {
    const head = r.change({ 'scripts/tool.js': 'y\n', 'hooks/tests/a.test.sh': '#!/usr/bin/env bash\necho scripts/tool.js\nexit 1\n', 'hooks/tests/b.test.sh': GREEN + 'echo scripts/tool.js\n' });
    const p = runSel(r, ['--base', r.base, '--head', head, '--run', '--attribute']);
    assert.strictEqual(p.status, 1, p.stdout + p.stderr);
    assert.match(p.stdout, /attribution: preexisting 0/);
    assert.match(p.stdout, /attribution: unattributed 1: hooks\/tests\/a\.test\.sh/);
  } finally { r.cleanup(); }
});

test('--attribute: usage errors without --run / --base', () => {
  const r = makeRepo(TLAYOUT(GREEN, GREEN));
  try {
    assert.strictEqual(runSel(r, ['--base', r.base, '--attribute']).status, 2);
    assert.strictEqual(runSel(r, ['--files', 'scripts/tool.js', '--run', '--attribute']).status, 2);
  } finally { r.cleanup(); }
});

test('--attribute: TERM during the base re-run removes the base worktree', async () => {
  const r = makeRepo(TLAYOUT(RED, GREEN));
  try {
    // sleeps at base only when the marker exists: first run (head) red fast, base re-run hangs
    const slow = '#!/usr/bin/env bash\nif [ -e "$(dirname "$0")/../../.git" ] && [ -f "$(dirname "$0")/../../.git" ]; then sleep 1000; fi\nexit 1\n';
    const base2 = r.change({ 'hooks/tests/a.test.sh': slow }); // new base
    const head = r.change({ 'scripts/tool.js': 'y\n', 'hooks/tests/b.test.sh': GREEN + 'echo scripts/tool.js\n', 'hooks/tests/a.test.sh': slow + 'echo scripts/tool.js\n' });
    const { spawn } = require('child_process');
    const c = spawn('node', [SEL, '--root', r.dir, '--base', base2, '--head', head, '--run', '--attribute'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    c.stdout.on('data', (d) => { out += d; });
    const deadline = Date.now() + 20000;
    while (worktreeLeft(r) < 2 && Date.now() < deadline) await new Promise((x) => setTimeout(x, 100));
    assert.strictEqual(worktreeLeft(r), 2, 'worktree should exist mid-run: ' + out);
    c.kill('SIGTERM');
    await new Promise((x) => c.on('close', x));
    assert.strictEqual(worktreeLeft(r), 1);
  } finally { r.cleanup(); }
});

test('--attribute + --budget-seconds: preexisting-only failures with a suite skipped for budget exit 3, not 0', () => {
  // a is red at head and base (preexisting) and outlasts the 1s budget, so b never starts.
  const redSlow = '#!/usr/bin/env bash\nsleep 1\nexit 1\n';
  const r = makeRepo(TLAYOUT(redSlow, GREEN));
  try {
    const head = r.change({ 'scripts/tool.js': 'y\n', 'hooks/tests/a.test.sh': redSlow + 'echo scripts/tool.js\n', 'hooks/tests/b.test.sh': GREEN + 'echo scripts/tool.js\n' });
    const p = runSel(r, ['--base', r.base, '--head', head, '--run', '--attribute', '--budget-seconds', '1']);
    assert.match(p.stdout, /skipped_for_budget: 1/, p.stdout + p.stderr);
    assert.match(p.stdout, /attribution: preexisting 1/);
    assert.match(p.stdout, /attribution: new 0/);
    assert.strictEqual(p.status, 3, p.stdout + p.stderr);
  } finally { r.cleanup(); }
});

test('--entry-timeout: TERM during the head phase kills the running suite process group', async () => {
  const pidfile = (r) => path.join(r.dir, 'child.pid');
  const hang = '#!/usr/bin/env bash\nsleep 1000 &\necho $! > "$(dirname "$0")/../../child.pid"\nwait\n';
  const r = makeRepo(TLAYOUT(hang, GREEN));
  try {
    const head = touch(r);
    const { spawn } = require('child_process');
    const c = spawn('node', [SEL, '--root', r.dir, '--base', r.base, '--head', head, '--run', '--entry-timeout', '1000'], { stdio: 'ignore' });
    const deadline = Date.now() + 20000;
    while (!fs.existsSync(pidfile(r)) && Date.now() < deadline) await new Promise((x) => setTimeout(x, 100));
    await new Promise((x) => setTimeout(x, 200));
    const pid = Number(fs.readFileSync(pidfile(r), 'utf8').trim());
    assert.ok(pid > 0);
    c.kill('SIGTERM');
    const code = await new Promise((x) => c.on('exit', x));
    assert.strictEqual(code, 143);
    await new Promise((x) => setTimeout(x, 300));
    let alive = true;
    try { process.kill(pid, 0); } catch { alive = false; }
    if (alive) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    assert.strictEqual(alive, false, 'suite child must not outlive the TERM');
  } finally { r.cleanup(); }
});

test('negative control: without the new flags no attribution output, no base_rc, usual record keys', () => {
  const r = makeRepo(TLAYOUT(RED, GREEN));
  try {
    const head = touch(r);
    const rec = path.join(r.dir, 'rec.json');
    const p = runSel(r, ['--base', r.base, '--head', head, '--run', '--record', rec]);
    assert.strictEqual(p.status, 1);
    assert.doesNotMatch(p.stdout, /attribution|timeout/);
    assert.match(p.stdout, /summary: 2 run, 1 failed\n/);
    assert.strictEqual(fs.readFileSync(rec, 'utf8').includes('base_rc'), false);
  } finally { r.cleanup(); }
});

// ---- BL-0332: lazy require marker and pseudo-edges ----------------------------------------------
// A mutant is the real selector with one rule switched off; it must select MORE than the real one
// on the same fixture, which is what shows the case can go red.
// A mutant copy lives outside scripts/, so every ./lib require must point back at the real
// files. Rewrite them all by pattern, never a hand-kept list: a new lib require added to
// affected-suites.js then cannot leave a copy crashing with MODULE_NOT_FOUND.
function rebaseLibRequires(src, libDir) {
  return src.replace(/require\((['"])\.\/lib\//g, (_m, q) => `require(${q}${libDir}/`);
}
function mutant(replacements) {
  let src = fs.readFileSync(path.join(__dirname, 'affected-suites.js'), 'utf8');
  for (const [from, to] of replacements) {
    assert.ok(src.includes(from), `mutation anchor missing: ${from}`);
    src = src.replace(from, to);
  }
  const md = fs.mkdtempSync(path.join(os.tmpdir(), 'affected-suites-mutant-'));
  MUTANT_DIRS.push(md);
  const f = path.join(md, 'affected-suites.js');
  fs.writeFileSync(f, rebaseLibRequires(src, path.join(__dirname, 'lib')));
  return f;
}
const MUTANT_DIRS = [];
test.after(() => { for (const d of MUTANT_DIRS) fs.rmSync(d, { recursive: true, force: true }); });
// A mutant must RUN: a crash would turn a case red without showing that the rule's absence over-selects.
function selectWith(bin, r, head) {
  const p = spawnSync('node', [bin, '--root', r.dir, '--base', r.base, '--head', head, '--json'], { stdio: 'pipe' });
  assert.strictEqual(p.status, 0, `mutant crashed: ${p.stderr}`);
  return JSON.parse(p.stdout.toString());
}
const LAZY_LAYOUT = {
  'scripts/lib/watcher.js': 'module.exports = 1;\n',
  'scripts/gate.js': "const on = process.env.GATE_ON;\nfunction start() {\n  if (!on) return;\n  const w = require('./lib/watcher.js'); // affected-suites: lazy\n  return w;\n}\nstart();\nmodule.exports = { start };\n",
  'scripts/eager.js': "function run() {\n  const w = require('./lib/watcher.js');\n  return w;\n}\nrun();\nmodule.exports = { run };\n",
  'hooks/tests/gate.test.sh': '#!/usr/bin/env bash\nnode "$ROOT/scripts/gate.js"\n',
  'hooks/tests/eager.test.sh': '#!/usr/bin/env bash\nnode "$ROOT/scripts/eager.js"\n',
  'hooks/tests/watcher.test.sh': '#!/usr/bin/env bash\nnode "$ROOT/scripts/lib/watcher.js"\n',
};

test('lazy require marker: a marked require makes no edge, an unmarked indented one stays strong', () => {
  const r = makeRepo(LAZY_LAYOUT);
  try {
    const head = r.change({ 'scripts/lib/watcher.js': 'module.exports = 2;\n' });
    const out = r.select(head);
    assert.ok(out.suites.includes('hooks/tests/watcher.test.sh'), 'a suite that names the target itself is still selected');
    assert.ok(out.suites.includes('hooks/tests/eager.test.sh'), 'unmarked in-function require keeps its strong edge');
    assert.ok(!out.suites.includes('hooks/tests/gate.test.sh'), 'marked lazy require does not pull in the gate suite');
  } finally { r.cleanup(); }
});

test('negative control: a top-level require is strong even next to the marker text elsewhere', () => {
  const r = makeRepo({ ...LAZY_LAYOUT, 'scripts/top.js': "const w = require('./lib/watcher.js');\nmodule.exports = w;\n", 'hooks/tests/top.test.sh': '#!/usr/bin/env bash\nnode "$ROOT/scripts/top.js"\n' });
  try {
    const head = r.change({ 'scripts/lib/watcher.js': 'module.exports = 3;\n' });
    assert.ok(r.select(head).suites.includes('hooks/tests/top.test.sh'));
  } finally { r.cleanup(); }
});

test('negative control: with the marker rule off the gate suite is selected again (case turns red)', () => {
  const r = makeRepo(LAZY_LAYOUT);
  const bin = mutant([["if (!/\\.(js|mjs|cjs)$/.test(file) || !LAZY_MARK.test(raw)) return raw;", 'return raw;']]);
  try {
    const head = r.change({ 'scripts/lib/watcher.js': 'module.exports = 4;\n' });
    assert.ok(!selectWith(SEL, r, head).suites.includes('hooks/tests/gate.test.sh'));
    assert.ok(selectWith(bin, r, head).suites.includes('hooks/tests/gate.test.sh'), 'the mutant must over-select, else the case proves nothing');
  } finally { r.cleanup(); }
});

const VARDIR_LAYOUT = {
  'scripts/gate.js': 'module.exports = 1;\n',
  'hooks/tests/lib.sh': '#!/usr/bin/env bash\nexport GATE_DIR="$TEST_TMP/gate"\n',
  'hooks/tests/uses-lib.test.sh': '#!/usr/bin/env bash\nsource "$HERE/lib.sh"\necho hi\n',
  'hooks/tests/gate.test.sh': '#!/usr/bin/env bash\nnode "$ROOT/scripts/gate.js"\n',
};

test('pseudo-edge: "$VAR/name" is a directory under a runtime root, not a mention of name.js', () => {
  const r = makeRepo(VARDIR_LAYOUT);
  try {
    const head = r.change({ 'scripts/gate.js': 'module.exports = 2;\n' });
    assert.deepStrictEqual(r.select(head).suites, ['hooks/tests/gate.test.sh']);
  } finally { r.cleanup(); }
});

test('negative control: with the variable-directory rule off the helper pulls in its sourcing suite', () => {
  const r = makeRepo(VARDIR_LAYOUT);
  const bin = mutant([['if (VAR_DIR_BEFORE.test(', 'if (false && VAR_DIR_BEFORE.test(']]);
  try {
    const head = r.change({ 'scripts/gate.js': 'module.exports = 2;\n' });
    assert.ok(selectWith(bin, r, head).suites.includes('hooks/tests/uses-lib.test.sh'));
  } finally { r.cleanup(); }
});

const HELPER_LAYOUT = {
  'hooks/README.md': 'a\n',
  'hooks/tests/lib.sh': '#!/usr/bin/env bash\ncp "$REPO_ROOT/hooks/README.md" "$sandbox/hooks/README.md"\n',
  'hooks/tests/via-lib.test.sh': '#!/usr/bin/env bash\nsource "$HERE/lib.sh"\necho hi\n',
  'hooks/tests/direct.test.sh': '#!/usr/bin/env bash\ncat "$ROOT/hooks/README.md"\n',
};

test('rule 11: a prose file copied by the shared test helper selects the direct reader, not every sourcing suite', () => {
  const r = makeRepo(HELPER_LAYOUT);
  const bin = mutant([["if (/^(md|txt)$/.test(extOf(p)) && isSharedTestHelper(f)) continue;", '']]);
  try {
    const head = r.change({ 'hooks/README.md': 'b\n' });
    const out = r.select(head);
    assert.strictEqual(out.mode, 'selective');
    assert.ok(out.suites.includes('hooks/tests/direct.test.sh'));
    assert.ok(!out.suites.includes('hooks/tests/via-lib.test.sh'));
    assert.ok(selectWith(bin, r, head).suites.includes('hooks/tests/via-lib.test.sh'), 'rule-11 mutant must over-select');
  } finally { r.cleanup(); }
});

test('marker on a split require() is not recognised: the edge stays strong', () => {
  const r = makeRepo({ ...LAZY_LAYOUT, 'scripts/split.js': "function f() {\n  const w = require(\n    './lib/watcher.js'); // affected-suites: lazy\n  return w;\n}\nmodule.exports = f;\n", 'hooks/tests/split.test.sh': '#!/usr/bin/env bash\nnode "$ROOT/scripts/split.js"\n' });
  try {
    const head = r.change({ 'scripts/lib/watcher.js': 'module.exports = 9;\n' });
    assert.ok(r.select(head).suites.includes('hooks/tests/split.test.sh'));
  } finally { r.cleanup(); }
});

// Real repo: every suite that really runs or names runs-watch must stay selected for a change to it.
const REPO = path.join(__dirname, '..');
const ROOTS = ['hooks', 'scripts', 'mods', 'src'];
// Every test file under the four roots that runs or names runs-watch (git grep, not a hand list).
function textTests(re) {
  const out = spawnSync('git', ['grep', '-lE', re, '--', ...ROOTS], { cwd: REPO, stdio: 'pipe' }).stdout.toString();
  return out.split('\n').filter((f) => /\.test\.(js|ts|sh)$/.test(f) && fs.existsSync(path.join(REPO, f)));
}
// A mods/ test that only RENDERS the repair command text `autopilot status runs --watch` (the live pane's band and pages) neither runs nor
// loads runs-watch.js: the mods runners pick it up through the mods tree, not through src/status. Only the run/load patterns count there.
function runsWatchSuites() {
  const all = textTests('AUTOPILOT_RUNS_WATCH_AUTOSTART=1|status runs --watch|startWatcherDetached|runs-watch([^-A-Za-z0-9_]|$)');
  const strict = new Set(textTests('AUTOPILOT_RUNS_WATCH_AUTOSTART=1|startWatcherDetached|runs-watch([^-A-Za-z0-9_]|$)'));
  return all.filter((f) => !f.startsWith('mods/') || strict.has(f));
}
function missingRunsWatch(bin, seed) {
  const p = spawnSync('node', [bin, '--root', REPO, '--files', seed, '--json'], { stdio: 'pipe', maxBuffer: 1 << 28 });
  assert.strictEqual(p.status, 0, String(p.stderr));
  const out = JSON.parse(p.stdout.toString());
  const sel = new Set(out.suites);
  const runners = out.extra_runners || [];
  return runsWatchSuites().filter((f) => !sel.has(f) && !runners.some((r) => f.startsWith(r.replace(/\/[^/]+$/, '/'))));
}
const RW_SEEDS = ['src/status/runs-watch.js', 'src/status/git-env.js', 'src/status/residue.js'];

test('regression: a change to runs-watch.js, git-env.js or residue.js selects every suite that runs or names runs-watch', () => {
  const want = runsWatchSuites();
  assert.ok(want.includes('hooks/tests/session-mode-watcher.test.sh'), 'derivation must find the watcher suite');
  assert.ok(want.includes('hooks/tests/runs-watch-lock.test.sh') && want.includes('hooks/tests/review-server.test.sh'), 'derivation must find the suites that run `status runs --watch`');
  assert.ok(want.filter((f) => /runs-watch-/.test(f)).length >= 3, 'derivation must find the runs-watch-* suites');
  for (const seed of RW_SEEDS) assert.deepStrictEqual(missingRunsWatch(SEL, seed), [], seed);
});

test('negative control: with every require edge weakened the runs-watch regression goes red for each seed', () => {
  const bin = mutant([["? 'strong' : 'weak');", "? 'weak' : 'weak');"]]);
  for (const seed of RW_SEEDS) assert.ok(missingRunsWatch(bin, seed).length > 0, seed);
});



// Rule 12 removal: a real read of a README or CHANGELOG reaches the suite through its own mention.
function suitesWithText(re) { return textTests(re); }
function missingFor(bin, seed, wanted) {
  const p = spawnSync('node', [bin, '--root', REPO, '--files', seed, '--json'], { stdio: 'pipe', maxBuffer: 1 << 28 });
  assert.strictEqual(p.status, 0, String(p.stderr));
  const sel = new Set(JSON.parse(p.stdout.toString()).suites);
  return wanted.filter((f) => !sel.has(f));
}
test('regression: suites that read a README or CHANGELOG, or load a module by path.join, stay selected', () => {
  const readers = suitesWithText("'hooks', 'README\\.md'");
  assert.ok(readers.includes('hooks/hookq.test.js'), 'derivation must find hookq');
  assert.deepStrictEqual(missingFor(SEL, 'hooks/README.md', readers), []);
  const loaders = suitesWithText("'src', 'runners', 'review'");
  assert.ok(loaders.includes('hooks/tests/autopilot-cli.test.sh'), 'derivation must find autopilot-cli');
  assert.deepStrictEqual(missingFor(SEL, 'src/runners/review.js', loaders), []);
  assert.deepStrictEqual(missingFor(SEL, 'README.md', ['hooks/tests/check-readme-parity.test.sh', ...suitesWithText('setup_sync_version_sandbox')]), []);
  assert.deepStrictEqual(missingFor(SEL, 'CHANGELOG.md', ['hooks/tests/check-plan-graduation.test.sh']), []);
});

// Root README readers, in the two shapes the review found: path.join(__dirname, '..', 'README.md') and path.join(ROOT, 'README.md').
test('fixture: a suite that reads the root README by either path.join shape is selected when README.md changes', () => {
  const r = makeRepo({
    'README.md': 'root\n', 'hooks/README.md': 'hooks\n',
    'hooks/dotdot.test.js': "const fs = require('fs'); const path = require('path');\nfs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');\n",
    'hooks/rootish.test.js': "const fs = require('fs'); const path = require('path');\nfs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');\n",
    'hooks/hooksish.test.js': "const fs = require('fs'); const path = require('path');\nfs.readFileSync(path.join(ROOT, 'hooks', 'README.md'), 'utf8');\n",
  });
  try {
    const out = r.select(r.change({ 'README.md': 'root2\n' }));
    assert.strictEqual(out.mode, 'selective');
    assert.ok(out.suites.includes('hooks/dotdot.test.js') && out.suites.includes('hooks/rootish.test.js'));
  } finally { r.cleanup(); }
});

// The real repo no longer carries a suite that is reachable ONLY by naming runs-watch.js in text: hooks/runs-watch-hotpath.test.js, the
// last such witness, now also sits behind a require chain (runs-watch.js -> src/status/card-visibility.js -> hooks/runs-watch-autostart.js),
// because the autostart hook really depends on it. So the control runs on a fixture where the mention is the ONLY edge, one suite per seed;
// it must be selected by the real selector and lost by the mutant that drops the suites' file-name mention edges.
test('negative control: dropping the suites\' file-name mention edges turns the runs-watch regression red', () => {
  const bin = mutant([['for (const f of graph.byExt.get(b) || []) {', 'for (const f of [...(graph.byExt.get(b) || [])].filter((x) => !isSuite(x))) {']]);
  const files = {};
  RW_SEEDS.forEach((seed, i) => {
    files[seed] = 'module.exports = 1;\n';
    files[`hooks/tests/mention-only-${i}.test.sh`] = `#!/usr/bin/env bash\n# status runs --watch: only names ${seed}, requires nothing\necho ${seed}\n`;
  });
  const r = makeRepo(files);
  try {
    const head = r.change(Object.fromEntries(RW_SEEDS.map((seed) => [seed, 'module.exports = 2;\n'])));
    const run = (b, seed) => JSON.parse(execFileSync('node', [b, '--root', r.dir, '--base', r.base, '--head', head, '--files', seed, '--json'], { stdio: 'pipe' }).toString()).suites;
    RW_SEEDS.forEach((seed, i) => {
      const suite = `hooks/tests/mention-only-${i}.test.sh`;
      assert.ok(run(SEL, seed).includes(suite), `the real selector keeps the mention-only suite for ${seed}`);
      assert.ok(!run(bin, seed).includes(suite), `without file-name mention edges it is lost for ${seed}`);
    });
  } finally { r.cleanup(); }
});

test('negative control: dropping the hooks/README.md mention edge loses hookq', () => {
  const bin = mutant([['for (const f of graph.byExt.get(b) || []) {', 'for (const f of []) {']]);
  assert.ok(missingFor(bin, 'hooks/README.md', ['hooks/hookq.test.js']).length > 0);
});

// ---- relay2 g1: the selector takes scripts_dir / docs_dir from the layout registry ---------------
function withRegistry(edit, fn) {
  const reg = JSON.parse(JSON.stringify(require('./lib/repo-layout.js').DEFAULT_REGISTRY));
  edit(reg.paths);
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'affected-suites-reg-')), 'registry.json');
  fs.writeFileSync(f, JSON.stringify(reg));
  const prev = process.env.REPO_LAYOUT_REGISTRY;
  process.env.REPO_LAYOUT_REGISTRY = f;
  try { return fn(); } finally {
    if (prev === undefined) delete process.env.REPO_LAYOUT_REGISTRY; else process.env.REPO_LAYOUT_REGISTRY = prev;
    fs.rmSync(path.dirname(f), { recursive: true, force: true });
  }
}

test('layout: a *.test.js directly under the registry scripts_dir is a suite, under the literal scripts/ it is not', () => {
  const files = { ...LAYOUT, 'tooling/x.test.js': 'console.log(1);\n' };
  const moved = withRegistry((p) => { p.scripts_dir = 'tooling'; }, () => {
    const r = makeRepo(files);
    try { return r.select(r.change({ 'tooling/x.test.js': 'console.log(2);\n' })); } finally { r.cleanup(); }
  });
  assert.ok(moved.suites.includes('tooling/x.test.js'), `moved scripts_dir: ${JSON.stringify(moved.suites)}`);
  // negative control: the default registry keeps scripts/ as the suite directory, tooling/ is not one
  const r2 = makeRepo(files);
  try {
    const out = r2.select(r2.change({ 'tooling/x.test.js': 'console.log(2);\n' }));
    assert.ok(!out.suites.includes('tooling/x.test.js'), `default scripts_dir: ${JSON.stringify(out.suites)}`);
  } finally { r2.cleanup(); }
});

test('layout: prose under the registry docs_dir skips category names, a literal docs/ no longer decides', () => {
  const files = {
    ...LAYOUT,
    'manuals/plans/p.md': '# plan\n',
    'hooks/tests/plans-loop.test.sh': '#!/usr/bin/env bash\nfor f in manuals/plans/evidence/; do echo "$f"; done\n',
  };
  const edit = (p) => { p.docs_dir = 'manuals'; p.plans_dir = 'manuals/plans'; p.plans_evidence_dir = 'manuals/plans/evidence'; };
  const out = withRegistry(edit, () => {
    const r = makeRepo(files);
    try { return r.select(r.change({ 'manuals/plans/p.md': '# edited\n', 'scripts/other.js': 'console.log("changed");\n' })); } finally { r.cleanup(); }
  });
  assert.ok(!out.suites.includes('hooks/tests/plans-loop.test.sh'), `docs_dir=manuals: ${JSON.stringify(out.suites)}`);
  assert.ok(out.suites.includes('hooks/tests/other.test.sh'));
  // negative control: with docs_dir left at docs, manuals/ is not a docs tree and the category-only suite is selected
  const r2 = makeRepo(files);
  try {
    const out2 = r2.select(r2.change({ 'manuals/plans/p.md': '# edited\n', 'scripts/other.js': 'console.log("changed");\n' }));
    assert.ok(out2.suites.includes('hooks/tests/plans-loop.test.sh'), `default docs_dir: ${JSON.stringify(out2.suites)}`);
  } finally { r2.cleanup(); }
});

// A file an evaluation pack copies is compared against the repo by the pack's content suite, which never
// names it in source (the pack manifest is the only link). Changing it must select that suite.
test('a file copied by a bpack pack selects bpack-content; the mapping is what selects it (negative control)', () => {
  const manifest = JSON.stringify({ packs: {
    'bpack-files-change': { 'bpack-files-change/references/packed.md': 'x' },
    'ceo-agent-bpack-change': { 'ceo-agent-bpack-change/references/card.md': 'x' },
    'other-pack': { 'other-pack/references/elsewhere.md': 'x' },
  } });
  const r = makeRepo({
    ...LAYOUT,
    'evals/skill-onoff/packs/manifest.json': manifest,
    'hooks/tests/bpack-content.test.sh': '#!/usr/bin/env bash\ntrue\n',
    'references/packed.md': 'a\n', 'references/elsewhere.md': 'a\n', 'references/plain.md': 'a\n',
    'skills/ceo-agent/references/card.md': 'a\n', 'skills/other/references/card.md': 'a\n',
  });
  const BP = 'hooks/tests/bpack-content.test.sh';
  const sel = (m) => r.select(r.change(m));
  try {
    { const o = sel({ 'references/packed.md': 'b\n' }); assert.ok(o.suites.includes(BP), 'repo path packed whole ' + JSON.stringify(o)); }
    assert.ok(sel({ 'skills/ceo-agent/references/card.md': 'b\n' }).suites.includes(BP), 'skill-relative pack path');
    assert.ok(!sel({ 'skills/other/references/card.md': 'b\n' }).suites.includes(BP), 'same relative path under another skill is not packed');
    assert.ok(!sel({ 'references/elsewhere.md': 'b\n' }).suites.includes(BP), 'a non-bpack pack does not select the bpack suite');
    assert.ok(!sel({ 'references/plain.md': 'b\n' }).suites.includes(BP), 'an unpacked file does not select it');
    // Negative control: a selector copy with the mapping removed must NOT select it, so this test is red without the mapping.
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'affected-suites-mut-'));
    try {
      fs.cpSync(path.join(__dirname), path.join(copy, 'scripts'), { recursive: true });
      const f = path.join(copy, 'scripts', 'affected-suites.js');
      const src = fs.readFileSync(f, 'utf8');
      const mut = src.replace(/const PACK_CONTENT_SUITES = \[.*\];/, 'const PACK_CONTENT_SUITES = [];');
      assert.notStrictEqual(mut, src, 'mutation applied');
      fs.writeFileSync(f, mut);
      const head = r.change({ 'references/packed.md': 'c\n' });
      const out = JSON.parse(execFileSync('node', [f, '--root', r.dir, '--base', r.base, '--head', head, '--json'], { stdio: 'pipe' }).toString());
      assert.ok(!out.suites.includes(BP), 'without the mapping the pack suite is not selected');
    } finally { fs.rmSync(copy, { recursive: true, force: true }); }
  } finally { r.cleanup(); }
});

// bpackfix g1: skill packs match only under skills/<name>/, the longest skill prefix wins, and a manifest whose
// bpack entries do not parse warns on stderr.
const packFx = () => {
  const BP = 'hooks/tests/bpack-content.test.sh';
  const man = (packs) => JSON.stringify({ packs });
  const run = (extraFiles, change) => {
    const r = makeRepo({ ...LAYOUT, 'hooks/tests/bpack-content.test.sh': '#!/usr/bin/env bash\ntrue\n', ...extraFiles });
    try {
      const head = r.change(change);
      const res = require('child_process').spawnSync('node', [SEL, '--root', r.dir, '--base', r.base, '--head', head, '--json'], { encoding: 'utf8' });
      return { out: JSON.parse(res.stdout), err: res.stderr };
    } finally { r.cleanup(); }
  };
  return { BP, man, run, M: 'evals/skill-onoff/packs/manifest.json' };
};
test('pack matching 1: a root file sharing a relative path with a skill pack is not packed', () => {
  const { BP, man, run, M } = packFx();
  // a root file that only shares a relative path with a skill pack is not packed and keeps the unreferenced -> full verdict
  const a = run({ [M]: man({ 'ceo-agent-bpack-change': { 'ceo-agent-bpack-change/references/card.md': 'x' } }), 'skills/ceo-agent/references/card.md': 'a\n', 'references/card.md': 'a\n' }, { 'references/card.md': 'b\n' });
  assert.ok(!a.out.suites.includes(BP), 'root file named like a skill-pack path must not select bpack-content');
  assert.strictEqual(a.out.mode, 'full');
  assert.ok(a.out.unreferenced.includes('references/card.md'));
});
test('pack matching 2: longest skill prefix wins', () => {
  const { BP, man, run, M } = packFx();
  // skills `ceo` and `ceo-agent` both exist: ceo-agent-bpack-x belongs to ceo-agent only
  const files2 = { [M]: man({ 'ceo-agent-bpack-x': { 'ceo-agent-bpack-x/references/c.md': 'x' } }), 'skills/ceo/references/c.md': 'a\n', 'skills/ceo-agent/references/c.md': 'a\n' };
  const b1 = run(files2, { 'skills/ceo/references/c.md': 'b\n' });
  assert.ok(!b1.out.suites.includes(BP), 'skill ceo must not claim the ceo-agent pack');
  const b2 = run(files2, { 'skills/ceo-agent/references/c.md': 'b\n' });
  assert.ok(b2.out.suites.includes(BP), 'skill ceo-agent owns its pack');
});
test('pack matching 3: unparsable bpack manifest entries warn on stderr', () => {
  const { man, run, M } = packFx();
  // a manifest with bpack packs but no parsable entry warns; a good manifest does not
  const c = run({ [M]: man({ 'bpack-files-change': { 'references/x.md': 'x' } }), 'references/x.md': 'a\n' }, { 'references/x.md': 'b\n' });
  assert.match(c.err, /no entry parsed/);
  const d = run({ [M]: man({ 'bpack-files-change': { 'bpack-files-change/references/x.md': 'x' } }), 'references/x.md': 'a\n' }, { 'references/x.md': 'b\n' });
  assert.doesNotMatch(d.err, /no entry parsed/);
});

// bpackfix g2: skill ownership comes from the pack id, so deleting or renaming a skill's only file, or the whole skill
// directory, still selects bpack-content for skills/<name>/<rel> and never falls back to root-path matching.
const g2Manifest = (packFx_) => packFx_.man({ 'ceo-agent-bpack-change': { 'ceo-agent-bpack-change/references/card.md': 'x' } });
test('pack matching g2-1: deleting a skill pack file selects bpack-content', () => {
  const fx = packFx();
  const r = fx.run({ [fx.M]: g2Manifest(fx), 'skills/ceo-agent/references/card.md': 'a\n' }, { 'skills/ceo-agent/references/card.md': null });
  assert.ok(r.out.suites.includes(fx.BP));
});
test('pack matching g2-2: renaming the only file of a skill (new skill dir) selects bpack-content', () => {
  const fx = packFx();
  // the new name is referenced by an unrelated suite so the rename is not judged unreferenced (full) for that reason
  const r = fx.run({ [fx.M]: g2Manifest(fx), 'skills/ceo-agent/references/card.md': 'a\n', 'hooks/tests/ref.test.sh': '#!/usr/bin/env bash\ncat skills/ceo-core/references/card.md\n' },
    { 'skills/ceo-agent/references/card.md': null, 'skills/ceo-core/references/card.md': 'a\n' });
  assert.ok(r.out.suites.includes(fx.BP));
});
test('pack matching g2-3: with the skill directory gone from both trees the pack stays a skill pack (same-named root file is not selected)', () => {
  const fx = packFx();
  const r = fx.run({ [fx.M]: g2Manifest(fx), 'references/card.md': 'a\n' }, { 'references/card.md': 'b\n' });
  assert.ok(!r.out.suites.includes(fx.BP), 'root references/card.md must not select the skill pack suite');
  assert.strictEqual(r.out.mode, 'full');
  assert.ok(r.out.unreferenced.includes('references/card.md'));
});

// selgap (2026-11-04): a changed script's own same-name suite is chosen by name, never by the reference graph, so no
// weak-edge bound or narrowing can drop it. Each test below is RED on the pre-fix selector
// (AFFECTED_SUITES_BIN=<old copy>) and green after.
const SELGAP_ROOT = {
  ...LAYOUT,
  'scripts/foo.js': 'console.log("foo");\n',
  'scripts/lib/baz.js': 'module.exports = 1;\n',
  'platforms/codex/plugin/scripts/foo.js': 'console.log("foo");\n',
  'hooks/tests/foo.test.sh': '#!/usr/bin/env bash\necho "checks something else, never names its script"\n',
  'scripts/lib/baz.test.js': 'require("node:test");\n',
  'hooks/tests/baz.test.sh': '#!/usr/bin/env bash\necho nothing\n',
  'scripts/sib.js': 'console.log("sib");\n',
  'scripts/sib.test.js': 'require("node:test");\n',
  // a second suite names every script, so the change stays selective instead of "unreferenced => full"
  'hooks/tests/names-all.test.sh': '#!/usr/bin/env bash\nnode "$ROOT/scripts/foo.js"\nnode "$ROOT/scripts/lib/baz.js"\nnode "$ROOT/scripts/sib.js"\n',
};

test('selgap (b): a changed script selects its same-name hooks/tests suite even when that suite never names it', () => {
  const r = makeRepo(SELGAP_ROOT);
  try {
    const out = r.select(r.change({ 'scripts/foo.js': 'console.log("changed");\n' }));
    assert.strictEqual(out.mode, 'selective');
    assert.ok(out.suites.includes('hooks/tests/names-all.test.sh'), 'the graph edge still selects its referrer');
    assert.ok(out.suites.includes('hooks/tests/foo.test.sh'), 'same-name suite must be selected');
  } finally { r.cleanup(); }
});

test('selgap (b): scripts/lib/X.js selects scripts/lib/X.test.js and hooks/tests/X.test.sh; scripts/X.js selects scripts/X.test.js', () => {
  const r = makeRepo(SELGAP_ROOT);
  try {
    const lib = filesSelect(r.dir, ['scripts/lib/baz.js']);
    assert.ok(lib.suites.includes('scripts/lib/baz.test.js'), 'scripts/lib/baz.test.js');
    assert.ok(lib.suites.includes('hooks/tests/baz.test.sh'), 'hooks/tests/baz.test.sh');
    const sib = filesSelect(r.dir, ['scripts/sib.js']);
    assert.ok(sib.suites.includes('scripts/sib.test.js'), 'scripts/sib.test.js');
  } finally { r.cleanup(); }
});

test('selgap (b): a codex mirror of a script selects the source script own suite', () => {
  const r = makeRepo(SELGAP_ROOT);
  try {
    const out = filesSelect(r.dir, ['platforms/codex/plugin/scripts/foo.js']);
    assert.ok(out.suites.includes('hooks/tests/foo.test.sh'));
  } finally { r.cleanup(); }
});

test('selgap (a): a changed codex mirror of a suite selects the source suite', () => {
  const r = makeRepo({ ...SELGAP_ROOT, 'platforms/codex/plugin/hooks/tests/foo.test.sh': '#!/usr/bin/env bash\n' });
  try {
    const out = filesSelect(r.dir, ['platforms/codex/plugin/hooks/tests/foo.test.sh']);
    assert.ok(out.suites.includes('hooks/tests/foo.test.sh'));
  } finally { r.cleanup(); }
});

test('selgap: forced suites only add (negative control: an unrelated stem is not forced)', () => {
  const r = makeRepo(SELGAP_ROOT);
  try {
    const out = r.select(r.change({ 'scripts/foo.js': 'console.log("changed");\n' }));
    assert.ok(!out.suites.includes('hooks/tests/baz.test.sh'));
    assert.ok(!out.suites.includes('scripts/sib.test.js'));
    const base = filesSelect(r.dir, ['scripts/foo.js']);
    assert.ok(base.suites.includes('hooks/tests/names-all.test.sh'));
  } finally { r.cleanup(); }
});

test('selgap real tree: the 2026-11-04 plancwd replay (test + codex mirrors + plan-loop) selects both dispatch-plan-review.test.sh and plan-review-plan-path.test.sh', () => {
  const files = [
    'hooks/tests/plan-review-plan-path.test.sh',
    'platforms/codex/plugin/schemas/plan-review-artifact.schema.json',
    'platforms/codex/plugin/scripts/dispatch-plan-review.js',
    'platforms/codex/plugin/scripts/lib/config-keys.json',
    'platforms/codex/plugin/skills/hetero-review/references/plan-loop.md',
    'skills/hetero-review/references/plan-loop.md',
  ];
  const out = JSON.parse(execFileSync('node', [SEL, '--root', REAL_ROOT, '--files', ...files, '--json'], { stdio: 'pipe' }).toString());
  assert.strictEqual(out.mode, 'selective');
  assert.ok(out.suites.includes('hooks/tests/dispatch-plan-review.test.sh'), 'dispatch-plan-review.test.sh missing');
  assert.ok(out.suites.includes('hooks/tests/plan-review-plan-path.test.sh'), 'plan-review-plan-path.test.sh missing');
});

// selgap #2 (2026-11-04): --files must refuse an input it cannot trust. The real incident: zsh did not split `--files $F`,
// the nine paths reached the selector as ONE argument naming no file, and it answered mode selective with 21 suites, no warning.
function filesRun(dir, files) {
  const r = spawnSync('node', [SEL, '--root', dir, '--files', ...files, '--json'], { encoding: 'utf8' });
  let doc = null;
  try { doc = JSON.parse(r.stdout); } catch { /* not json: an error exit */ }
  return { rc: r.status, stderr: r.stderr, doc };
}

test('selgap --files: a caller that joins several paths into ONE space-separated argument exits 2 and selects nothing', () => {
  const r = makeRepo(SELGAP_ROOT);
  try {
    const joined = ['scripts/foo.js', 'scripts/sib.js', 'scripts/lib/baz.js'].join(' ') + ' ';
    const out = filesRun(r.dir, [joined]);
    assert.strictEqual(out.rc, 2, out.stderr);
    assert.strictEqual(out.doc, null, 'no selection document may be printed');
    assert.match(out.stderr, /whitespace/);
    assert.match(out.stderr, /split/);
  } finally { r.cleanup(); }
});

test('selgap --files: a newline-joined argument exits 2', () => {
  const r = makeRepo(SELGAP_ROOT);
  try {
    assert.strictEqual(filesRun(r.dir, ['scripts/foo.js\nscripts/sib.js']).rc, 2);
  } finally { r.cleanup(); }
});

test('selgap --files: a path that exists neither on disk nor in HEAD exits 2 and is listed', () => {
  const r = makeRepo(SELGAP_ROOT);
  try {
    const out = filesRun(r.dir, ['scripts/foo.js', 'no/such/file.js']);
    assert.strictEqual(out.rc, 2);
    assert.strictEqual(out.doc, null);
    assert.match(out.stderr, /no\/such\/file\.js/);
  } finally { r.cleanup(); }
});

test('selgap --files: a file deleted from the tree but present in HEAD is still a legitimate input', () => {
  const r = makeRepo(SELGAP_ROOT);
  try {
    fs.rmSync(path.join(r.dir, 'scripts/other.js'));
    const out = filesRun(r.dir, ['scripts/other.js']);
    assert.strictEqual(out.rc, 0, out.stderr);
    assert.deepStrictEqual(out.doc.changed, ['scripts/other.js']);
  } finally { r.cleanup(); }
});

test('selgap --files: an absolute path inside --root selects exactly what the relative path selects', () => {
  const r = makeRepo(SELGAP_ROOT);
  try {
    const rel = filesRun(r.dir, ['scripts/foo.js']);
    const abs = filesRun(r.dir, [path.join(r.dir, 'scripts/foo.js')]);
    assert.strictEqual(abs.rc, 0, abs.stderr);
    assert.deepStrictEqual(abs.doc.changed, ['scripts/foo.js']);
    assert.deepStrictEqual(abs.doc.suites, rel.doc.suites);
    assert.strictEqual(abs.doc.mode, rel.doc.mode);
  } finally { r.cleanup(); }
});

test('selgap --files: an absolute path outside --root, or a ../ climb, exits 2', () => {
  const r = makeRepo(SELGAP_ROOT);
  try {
    const out = filesRun(r.dir, ['/etc/hostname']);
    assert.strictEqual(out.rc, 2);
    assert.match(out.stderr, /outside --root/);
    assert.strictEqual(filesRun(r.dir, ['../elsewhere.js']).rc, 2);
  } finally { r.cleanup(); }
});

test('selgap --files: a directory exits 2 and --base/--head mode is untouched', () => {
  const r = makeRepo(SELGAP_ROOT);
  try {
    assert.strictEqual(filesRun(r.dir, ['scripts']).rc, 2);
    const head = r.change({ 'scripts/other.js': 'console.log("c");\n' });
    assert.deepStrictEqual(r.select(head).suites, ['hooks/tests/other.test.sh']);
  } finally { r.cleanup(); }
});

// selgap #3: lstat, not stat. A symlink inside --root that resolves outside it must not be accepted or read.
function symRepo() {
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'affected-suites-outside-'));
  fs.writeFileSync(path.join(outsideDir, 'secret.js'), 'SECRET_OUTSIDE_CONTENT\n');
  const r = makeRepo({ ...SELGAP_ROOT, 'skills/x/SKILL.md': 'x\n' });
  fs.symlinkSync(path.join(outsideDir, 'secret.js'), path.join(r.dir, 'scripts/escape.js'));
  fs.mkdirSync(path.join(r.dir, '.agents'));
  fs.symlinkSync('../skills', path.join(r.dir, '.agents/skills'));
  fs.symlinkSync('foo.js', path.join(r.dir, 'scripts/alias.js'));
  const cleanup = r.cleanup;
  r.cleanup = () => { cleanup(); fs.rmSync(outsideDir, { recursive: true, force: true }); };
  return r;
}

test('selgap symlink: a link inside root pointing at a file outside root exits 2, with or without --allow-missing, and nothing is read from it', () => {
  const r = symRepo();
  try {
    for (const extra of [[], ['--allow-missing']]) {
      const out = filesRun(r.dir, ['scripts/escape.js', ...extra]);
      assert.strictEqual(out.rc, 2, out.stderr);
      assert.strictEqual(out.doc, null);
      assert.match(out.stderr, /crosses a symlink that leaves --root or cannot be resolved/);
      assert.ok(!out.stderr.includes('SECRET_OUTSIDE_CONTENT'));
    }
  } finally { r.cleanup(); }
});

test('selgap symlink: a link inside root pointing at a directory inside root is accepted as a file entry', () => {
  const r = symRepo();
  try {
    const out = filesRun(r.dir, ['.agents/skills']);
    assert.strictEqual(out.rc, 0, out.stderr);
    assert.deepStrictEqual(out.doc.changed, ['.agents/skills']);
    assert.strictEqual(filesRun(r.dir, ['skills']).rc, 2, 'a real directory is still refused');
  } finally { r.cleanup(); }
});

test('selgap symlink: a link inside root pointing at a file inside root is accepted', () => {
  const r = symRepo();
  try {
    const out = filesRun(r.dir, ['scripts/alias.js']);
    assert.strictEqual(out.rc, 0, out.stderr);
    assert.deepStrictEqual(out.doc.changed, ['scripts/alias.js']);
  } finally { r.cleanup(); }
});

// selgap #4: a symlinked PARENT that resolves outside --root is an escape whether or not the leaf exists.
function parentSymRepo() {
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'affected-suites-outside-'));
  fs.writeFileSync(path.join(outsideDir, 'exists.js'), 'SECRET_OUTSIDE_CONTENT\n');
  const r = makeRepo({ ...SELGAP_ROOT, 'inner/keep.js': 'x\n' });
  fs.symlinkSync(outsideDir, path.join(r.dir, 'a'));
  fs.symlinkSync('inner', path.join(r.dir, 'b'));
  const cleanup = r.cleanup;
  r.cleanup = () => { cleanup(); fs.rmSync(outsideDir, { recursive: true, force: true }); };
  return r;
}

test('selgap parent symlink: a/missing.js with --allow-missing, under a link to an outside directory, exits 2', () => {
  const r = parentSymRepo();
  try {
    const out = filesRun(r.dir, ['a/missing.js', '--allow-missing']);
    assert.strictEqual(out.rc, 2, out.stderr);
    assert.strictEqual(out.doc, null);
    assert.match(out.stderr, /crosses a symlink that leaves --root or cannot be resolved/);
  } finally { r.cleanup(); }
});

test('selgap parent symlink: without the flag the escape message is not replaced by the missing-path message', () => {
  const r = parentSymRepo();
  try {
    const out = filesRun(r.dir, ['a/missing.js']);
    assert.strictEqual(out.rc, 2);
    assert.match(out.stderr, /crosses a symlink/);
    assert.ok(!/neither in the working tree/.test(out.stderr), out.stderr);
  } finally { r.cleanup(); }
});

test('selgap parent symlink: an existing file under a link to an outside directory exits 2 and its content is not read', () => {
  const r = parentSymRepo();
  try {
    const out = filesRun(r.dir, ['a/exists.js']);
    assert.strictEqual(out.rc, 2, out.stderr);
    assert.strictEqual(out.doc, null);
    assert.ok(!out.stderr.includes('SECRET_OUTSIDE_CONTENT'));
  } finally { r.cleanup(); }
});

test('selgap parent symlink: a link to a directory inside root keeps b/missing.js with --allow-missing acceptable', () => {
  const r = parentSymRepo();
  try {
    const out = filesRun(r.dir, ['b/missing.js', '--allow-missing']);
    assert.strictEqual(out.rc, 0, out.stderr);
    assert.deepStrictEqual(out.doc.changed, ['b/missing.js']);
  } finally { r.cleanup(); }
});

// selgap #5: every symlink on the path is walked with lstat/readlink; outside, dangling or looping targets are exit 2.
function chainRepo() {
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'affected-suites-outside-'));
  const r = makeRepo({ ...SELGAP_ROOT, 'inner/keep.js': 'x\n' });
  const ln = (target, name) => fs.symlinkSync(target, path.join(r.dir, name));
  ln(path.join(outsideDir, 'nonexistent'), 'dangle-out');
  ln('inner/nonexistent', 'dangle-in');
  ln('b2', 'a2'); ln(outsideDir, 'b2');
  ln('loop', 'loop');
  ln('inner', 'ok');
  fs.mkdirSync(path.join(r.dir, '.agents')); ln('../skills', '.agents/skills');
  fs.mkdirSync(path.join(r.dir, 'skills'), { recursive: true }); fs.writeFileSync(path.join(r.dir, 'skills/s.md'), 's\n');
  const cleanup = r.cleanup;
  r.cleanup = () => { cleanup(); fs.rmSync(outsideDir, { recursive: true, force: true }); };
  return r;
}
for (const [name, args, rc] of [
  ['link to a nonexistent outside target, a/f.js with --allow-missing', ['dangle-out/f.js', '--allow-missing'], 2],
  ['a chain a2 -> b2 -> outside directory', ['a2/f.js', '--allow-missing'], 2],
  ['a self-loop link', ['loop/f.js', '--allow-missing'], 2],
  ['a self-loop link as the leaf', ['loop'], 2],
  ['a link to a nonexistent target inside root, with --allow-missing', ['dangle-in/f.js', '--allow-missing'], 2],
  ['a dangling leaf link inside root', ['dangle-in', '--allow-missing'], 2],
  ['regression: .agents/skills style directory link', ['.agents/skills'], 0],
  ['regression: missing file below a link to a root directory, with --allow-missing', ['ok/missing.js', '--allow-missing'], 0],
]) {
  test(`selgap chain: ${name} exits ${rc}`, () => {
    const r = chainRepo();
    try {
      const out = filesRun(r.dir, args);
      assert.strictEqual(out.rc, rc, out.stderr);
      if (rc === 2) { assert.strictEqual(out.doc, null); assert.match(out.stderr, /crosses a symlink that leaves --root or cannot be resolved/); }
    } finally { r.cleanup(); }
  });
}

// selgap #5 over-rejection guard: the per-segment symlink walk must accept every symlink the real repo tracks.
test('selgap real tree: every tracked symlink (git mode 120000) is accepted by --files', () => {
  const listed = execFileSync('git', ['ls-files', '-s', '-z'], { cwd: REAL_ROOT, stdio: 'pipe', maxBuffer: 1 << 28 }).toString('utf8')
    .split('\0').filter((l) => l.startsWith('120000 ')).map((l) => l.slice(l.indexOf('\t') + 1));
  assert.ok(listed.length >= 1, 'the repo must track at least one symlink, or this test proves nothing');
  const rejected = [];
  for (const rel of listed) {
    const r = spawnSync('node', [SEL, '--root', REAL_ROOT, '--files', rel, '--json'], { encoding: 'utf8' });
    if (r.status === 2) rejected.push(`${rel}: ${r.stderr.trim()}`);
  }
  assert.deepStrictEqual(rejected, [], `tracked symlinks refused (${listed.length} listed: ${listed.join(', ')})`);
});

// BL-0434: a suite that prints `SKIP [` and exits 0 must not read as a green pass.
// run.sh collect_skips keeps lines matching ^SKIP \[ (stdout and stderr, sort -u).
// A suite whose every non-empty line is such a line asserted nothing: unverified, exit 1.
// RED before the fix: the whole-run case exited 0 and the summary was `1 run, 0 failed`
// with no skip count and no name. The mutant at the bottom deletes the detector and
// that same fixture is green again.
const VAC_SH = (body) => `#!/usr/bin/env bash\n${body}`;

test('BL-0434 whole-run skip is unverified, named, and not a pass', () => {
  const r = makeRepo({
    ...LAYOUT,
    'hooks/tests/vac.test.sh': VAC_SH("printf '%s\\n' 'SKIP [vac] VACUOUS RUN'\nexit 0\n"),
  });
  try {
    const ran = runCli(r.dir, ['--run', '--files', 'hooks/tests/vac.test.sh']);
    assert.match(ran.stdout, /rc=0 hooks\/tests\/vac\.test\.sh/, ran.stdout);
    assert.strictEqual(ran.status, 1, `whole-run skip must not be green:\n${ran.stdout}`);
    assert.match(ran.stdout, /summary: 1 run, 0 failed, 1 skipped: hooks\/tests\/vac\.test\.sh, 1 unverified: hooks\/tests\/vac\.test\.sh\n/);
    assert.match(ran.stdout, /skipped: hooks\/tests\/vac\.test\.sh: SKIP \[vac\] VACUOUS RUN\n/);
  } finally { r.cleanup(); }
});

test('BL-0434 skip lines are the run.sh set: unique, sorted, and stderr counts', () => {
  const r = makeRepo({
    ...LAYOUT,
    'hooks/tests/vac.test.sh': VAC_SH("printf '%s\\n' 'SKIP [vac] B' 'SKIP [vac] A' 'SKIP [vac] A'\nprintf '%s\\n' 'SKIP [vac] B' >&2\nexit 0\n"),
    'hooks/tests/err.test.sh': VAC_SH("printf '%s\\n' 'SKIP [err] VACUOUS RUN' >&2\nexit 0\n"),
  });
  try {
    const both = runCli(r.dir, ['--run', '--files', 'hooks/tests/vac.test.sh']);
    assert.strictEqual(both.status, 1, both.stdout + both.stderr);
    assert.match(both.stdout, /skipped: hooks\/tests\/vac\.test\.sh: SKIP \[vac\] A\nskipped: hooks\/tests\/vac\.test\.sh: SKIP \[vac\] B\n/);
    assert.doesNotMatch(both.stdout, /SKIP \[vac\] A\nskipped: hooks\/tests\/vac\.test\.sh: SKIP \[vac\] A/);
    const err = runCli(r.dir, ['--run', '--files', 'hooks/tests/err.test.sh']);
    assert.strictEqual(err.status, 1, err.stdout + err.stderr);
    assert.match(err.stdout, /1 unverified: hooks\/tests\/err\.test\.sh/);
    assert.match(err.stdout, /skipped: hooks\/tests\/err\.test\.sh: SKIP \[err\] VACUOUS RUN\n/);
  } finally { r.cleanup(); }
});

test('BL-0434 a SKIP line beside other output is reported and the suite can still pass', () => {
  const r = makeRepo({
    ...LAYOUT,
    'hooks/tests/part.test.sh': VAC_SH("printf '%s\\n' 'PASS: asserted' 'SKIP [part] one case'\nexit 0\n"),
    'hooks/tests/bad.test.sh': VAC_SH("printf '%s\\n' 'SKIP [bad] still failed'\nexit 1\n"),
  });
  try {
    const part = runCli(r.dir, ['--run', '--files', 'hooks/tests/part.test.sh']);
    assert.strictEqual(part.status, 0, part.stdout + part.stderr);
    assert.match(part.stdout, /summary: 1 run, 0 failed, 1 skipped: hooks\/tests\/part\.test\.sh\n/);
    assert.match(part.stdout, /skipped: hooks\/tests\/part\.test\.sh: SKIP \[part\] one case\n/);
    assert.doesNotMatch(part.stdout, /unverified/);
    const bad = runCli(r.dir, ['--run', '--files', 'hooks/tests/bad.test.sh']);
    assert.strictEqual(bad.status, 1, bad.stdout + bad.stderr);
    assert.match(bad.stdout, /summary: 1 run, 1 failed\n/);
    assert.doesNotMatch(bad.stdout, /unverified|skipped:/);
  } finally { r.cleanup(); }
});

test('BL-0434 a pass and a whole-run skip: the skip is not counted as failed or as a pass', () => {
  const r = makeRepo({
    ...LAYOUT,
    'hooks/tests/ok.test.sh': VAC_SH("printf '%s\\n' 'PASS: real'\nexit 0\n"),
    'hooks/tests/vac.test.sh': VAC_SH("printf '%s\\n' 'SKIP [vac] VACUOUS RUN'\nexit 0\n"),
  });
  try {
    const ran = runCli(r.dir, ['--run', '--files', 'hooks/tests/ok.test.sh', 'hooks/tests/vac.test.sh']);
    assert.strictEqual(ran.status, 1, ran.stdout + ran.stderr);
    assert.match(ran.stdout, /summary: 2 run, 0 failed, 1 skipped: hooks\/tests\/vac\.test\.sh, 1 unverified: hooks\/tests\/vac\.test\.sh\n/);
  } finally { r.cleanup(); }
});

test('BL-0434 negative control: no SKIP marker means no skip report and exit 0', () => {
  const r = makeRepo({
    ...LAYOUT,
    'hooks/tests/plain.test.sh': VAC_SH("printf '%s\\n' 'PASS: real assertion'\nexit 0\n"),
    'hooks/tests/word.test.sh': VAC_SH("printf '%s\\n' 'SKIPPED: not a marker' '  SKIPPER indented is not a marker'\nexit 0\n"),
  });
  try {
    for (const rel of ['hooks/tests/plain.test.sh', 'hooks/tests/word.test.sh']) {
      const ran = runCli(r.dir, ['--run', '--files', rel]);
      assert.strictEqual(ran.status, 0, `${rel}\n${ran.stdout}${ran.stderr}`);
      assert.match(ran.stdout, /summary: 1 run, 0 failed\n/);
      assert.doesNotMatch(ran.stdout, /skipped:|unverified/);
    }
  } finally { r.cleanup(); }
});

test('BL-0434 indented SKIP [ line counts: a whole-run skip behind whitespace is unverified, not a pass', () => {
  const r = makeRepo({
    ...LAYOUT,
    'hooks/tests/indented.test.sh': VAC_SH("printf '%s\\n' '  SKIP [indented] VACUOUS RUN'\nexit 0\n"),
  });
  try {
    const ran = runCli(r.dir, ['--run', '--files', 'hooks/tests/indented.test.sh']);
    assert.strictEqual(ran.status, 1, `indented whole-run skip must not be green:\n${ran.stdout}`);
    assert.match(ran.stdout, /summary: 1 run, 0 failed, 1 skipped: hooks\/tests\/indented\.test\.sh, 1 unverified: hooks\/tests\/indented\.test\.sh\n/);
    assert.match(ran.stdout, /skipped: hooks\/tests\/indented\.test\.sh: SKIP \[indented\] VACUOUS RUN\n/);
  } finally { r.cleanup(); }
});

test('BL-0434 SKIP without brackets counts, and node --test reporter lines do not hide a whole-file skip', () => {
  const r = makeRepo({
    ...LAYOUT,
    'scripts/indented-skip.test.js': "'use strict';\nprocess.stdout.write('  SKIP indented-skip.test.js: sandbox unavailable on this host\\n');\n",
  });
  try {
    const ran = runCli(r.dir, ['--run', '--files', 'scripts/indented-skip.test.js']);
    assert.strictEqual(ran.status, 1, `whole-file skip under node --test must not be green:\n${ran.stdout}${ran.stderr}`);
    assert.match(ran.stdout, /1 unverified: scripts\/indented-skip\.test\.js/);
    assert.match(ran.stdout, /skipped: scripts\/indented-skip\.test\.js: SKIP indented-skip\.test\.js: sandbox unavailable on this host\n/);
  } finally { r.cleanup(); }
});

test('BL-0434 TAP-prefixed # SKIP counts, and TAP reporter noise does not hide a whole-run skip', () => {
  const r = makeRepo({
    ...LAYOUT,
    'hooks/tests/tap.test.sh': VAC_SH("printf '%s\\n' 'TAP version 13' '# Subtest: tap' 'ok 1 - tap' '# tests 1' '# pass 1' '# fail 0' '#   SKIP [tap] VACUOUS RUN'\nexit 0\n"),
  });
  try {
    const ran = runCli(r.dir, ['--run', '--files', 'hooks/tests/tap.test.sh']);
    assert.strictEqual(ran.status, 1, `TAP-prefixed whole-run skip must not be green:\n${ran.stdout}${ran.stderr}`);
    assert.match(ran.stdout, /summary: 1 run, 0 failed, 1 skipped: hooks\/tests\/tap\.test\.sh, 1 unverified: hooks\/tests\/tap\.test\.sh\n/);
    assert.match(ran.stdout, /skipped: hooks\/tests\/tap\.test\.sh: #   SKIP \[tap\] VACUOUS RUN\n/);
  } finally { r.cleanup(); }
});

test('BL-0434 TAP-prefixed # SKIP beside other substantive output is reported but not unverified', () => {
  const r = makeRepo({
    ...LAYOUT,
    'hooks/tests/tap-part.test.sh': VAC_SH("printf '%s\\n' '#   SKIP [tap-part] one case' 'PASS: asserted'\nexit 0\n"),
  });
  try {
    const ran = runCli(r.dir, ['--run', '--files', 'hooks/tests/tap-part.test.sh']);
    assert.strictEqual(ran.status, 0, ran.stdout + ran.stderr);
    assert.match(ran.stdout, /summary: 1 run, 0 failed, 1 skipped: hooks\/tests\/tap-part\.test\.sh\n/);
    assert.match(ran.stdout, /skipped: hooks\/tests\/tap-part\.test\.sh: #   SKIP \[tap-part\] one case\n/);
    assert.doesNotMatch(ran.stdout, /unverified/);
  } finally { r.cleanup(); }
});

test('BL-0434 --jobs reports a whole-run skip the same way, and --record keeps rc 0 plus unverified', () => {
  const r = makeRepo({
    ...LAYOUT,
    'scripts/skip-target.js': 'console.log(1);\n',
    'hooks/tests/vac.test.sh': VAC_SH("echo scripts/skip-target.js >/dev/null\nprintf '%s\\n' 'SKIP [vac] VACUOUS RUN'\nexit 0\n"),
  });
  try {
    const jobs = runCli(r.dir, ['--run', '--jobs', '2', '--files', 'hooks/tests/vac.test.sh']);
    assert.strictEqual(jobs.status, 1, jobs.stdout + jobs.stderr);
    assert.match(jobs.stdout, /1 unverified: hooks\/tests\/vac\.test\.sh/);
    const head = r.change({ 'scripts/skip-target.js': 'console.log(2);\n' });
    const rec = path.join(r.dir, 'qc-skip.json');
    const recorded = runCli(r.dir, ['--base', r.base, '--head', head, '--run', '--record', rec, '--attribute']);
    assert.strictEqual(recorded.status, 1, recorded.stdout + recorded.stderr);
    assert.match(recorded.stdout, /attribution: new 0/);
    const doc = JSON.parse(fs.readFileSync(rec, 'utf8'));
    const row = doc.suites.find((s) => s.path === 'hooks/tests/vac.test.sh');
    assert.ok(row, JSON.stringify(doc.suites));
    assert.strictEqual(row.rc, 0);
    assert.strictEqual(row.unverified, true);
  } finally { r.cleanup(); }
});

test('BL-0434 negative control: a runner whose skip detector returns nothing counts the whole-run skip green', () => {
  const r = makeRepo({
    ...LAYOUT,
    'hooks/tests/vac.test.sh': VAC_SH("printf '%s\\n' 'SKIP [vac] VACUOUS RUN'\nexit 0\n"),
  });
  try {
    const src = fs.readFileSync(path.join(__dirname, 'affected-suites.js'), 'utf8');
    const anchor = 'function skipLinesOf(chunks) {\n';
    assert.ok(src.includes(anchor), 'mutation anchor drifted');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'affected-suites-skip-mut-'));
    const bin = path.join(dir, 'affected-suites.js');
    const mutated = rebaseLibRequires(src.replace(anchor, 'function skipLinesOf(chunks) {\n  return [];\n'), path.join(__dirname, 'lib'));
    assert.notStrictEqual(mutated, src);
    fs.writeFileSync(bin, mutated);
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    delete env.NODE_TEST_WORKER_ID;
    // Per-entry TMPDIRs go to asjParent: /fast/<user>/t when writable, else /tmp. On a read-only
    // /tmp host both are unusable for mkdtemp, so point the selector at a writable short parent
    // (/dev/shm) when one exists; without one the entry cannot run at all, so skip.
    if (!env.AUTOPILOT_ASJ_DIR) {
      try { fs.accessSync('/dev/shm', fs.constants.W_OK); env.AUTOPILOT_ASJ_DIR = '/dev/shm'; }
      catch { /* no short writable parent */ }
    }
    const p = spawnSync('node', [bin, '--root', r.dir, '--run', '--files', 'hooks/tests/vac.test.sh'], { encoding: 'utf8', env });
    assert.strictEqual(p.status, 0, p.stdout + p.stderr);
    assert.match(p.stdout, /summary: 1 run, 0 failed\n/);
    assert.doesNotMatch(p.stdout, /unverified|skipped:/);
    fs.rmSync(dir, { recursive: true, force: true });
  } finally { r.cleanup(); }
});

test('BL-0467: >50% selection prints warning to stderr and sets over_half/widened_by in --json; <=50% does not', () => {
  const r = makeRepo({
    ...LAYOUT,
    'scripts/wide.js': 'console.log("wide");\n',
    'hooks/tests/tool.test.sh': '#!/usr/bin/env bash\nnode "$ROOT/scripts/tool.js"\nnode "$ROOT/scripts/wide.js"\n',
    'hooks/tests/other.test.sh': '#!/usr/bin/env bash\nnode "$ROOT/scripts/other.js"\nnode "$ROOT/scripts/wide.js"\n',
  });
  try {
    // >50%: 2 of 3 suites
    const headOver = r.change({ 'scripts/wide.js': 'console.log("wide2");\n' });
    const plain = spawnSync('node', [SEL, '--root', r.dir, '--base', r.base, '--head', headOver], { encoding: 'utf8' });
    assert.strictEqual(plain.status, 0, plain.stderr);
    assert.strictEqual(plain.stdout, 'hooks/tests/other.test.sh\nhooks/tests/tool.test.sh\n');
    assert.match(plain.stderr, /^affected-suites: WARNING selected 2\/3 \(67%\) — widened by: scripts\/wide\.js \(2 suites\)\n$/);

    const jsonRes = spawnSync('node', [SEL, '--root', r.dir, '--base', r.base, '--head', headOver, '--json'], { encoding: 'utf8' });
    assert.strictEqual(jsonRes.status, 0, jsonRes.stderr);
    const doc = JSON.parse(jsonRes.stdout);
    assert.strictEqual(doc.over_half, true);
    assert.deepStrictEqual(doc.widened_by, [{ path: 'scripts/wide.js', suites: 2 }]);

    // <=50%: 1 of 3 suites
    const headUnder = r.change({ 'hooks/tests/lone.test.sh': '#!/usr/bin/env bash\necho lone2\n' });
    // Note: diff from headOver to headUnder only touches lone.test.sh
    const underPlain = spawnSync('node', [SEL, '--root', r.dir, '--base', headOver, '--head', headUnder], { encoding: 'utf8' });
    assert.strictEqual(underPlain.status, 0, underPlain.stderr);
    assert.strictEqual(underPlain.stderr, '');
    const underJson = JSON.parse(execFileSync('node', [SEL, '--root', r.dir, '--base', headOver, '--head', headUnder, '--json'], { encoding: 'utf8' }));
    assert.strictEqual(underJson.over_half, undefined);
    assert.strictEqual(underJson.widened_by, undefined);
  } finally { r.cleanup(); }
});

test('BL-0467 negative control: threshold 1.01 suppresses the >50% warning', () => {
  const r = makeRepo({
    ...LAYOUT,
    'scripts/wide.js': 'console.log("wide");\n',
    'hooks/tests/tool.test.sh': '#!/usr/bin/env bash\nnode "$ROOT/scripts/tool.js"\nnode "$ROOT/scripts/wide.js"\n',
    'hooks/tests/other.test.sh': '#!/usr/bin/env bash\nnode "$ROOT/scripts/other.js"\nnode "$ROOT/scripts/wide.js"\n',
  });
  try {
    const headOver = r.change({ 'scripts/wide.js': 'console.log("wide2");\n' });
    const env = { ...process.env, AFFECTED_SUITES_OVER_HALF_THRESHOLD: '1.01' };
    const plain = spawnSync('node', [SEL, '--root', r.dir, '--base', r.base, '--head', headOver], { encoding: 'utf8', env });
    assert.strictEqual(plain.status, 0, plain.stderr);
    assert.strictEqual(plain.stderr, '');
    const jsonRes = spawnSync('node', [SEL, '--root', r.dir, '--base', r.base, '--head', headOver, '--json'], { encoding: 'utf8', env });
    assert.strictEqual(jsonRes.status, 0, jsonRes.stderr);
    const doc = JSON.parse(jsonRes.stdout);
    assert.strictEqual(doc.over_half, undefined);
  } finally { r.cleanup(); }
});

const SOURCED_HELPER_LAYOUT = {
  ...LAYOUT,
  'scripts/lib/common.sh': '#!/usr/bin/env bash\necho "see other-tool.sh for the sibling"\n',
  'scripts/other-tool.sh': 'echo tool\n',
  'hooks/tests/uses-common.test.sh': '#!/usr/bin/env bash\nsource "$ROOT/scripts/lib/common.sh"\necho hi\n',
  'hooks/tests/other-tool.test.sh': '#!/usr/bin/env bash\nbash "$ROOT/scripts/other-tool.sh"\n',
};

test('a shell suite that sources a shared helper depends on the helper file, not on the helper\'s incidental mentions', () => {
  const r = makeRepo(SOURCED_HELPER_LAYOUT);
  const bin = mutant([["if (graph.sourcedHelpers.has(f) && kind(f) === 'weak') continue;", '']]);
  try {
    const mention = r.change({ 'scripts/other-tool.sh': 'echo tool2\n' });
    const out = r.select(mention);
    assert.ok(out.suites.includes('hooks/tests/other-tool.test.sh'));
    assert.ok(!out.suites.includes('hooks/tests/uses-common.test.sh'));
    assert.ok(selectWith(bin, r, mention).suites.includes('hooks/tests/uses-common.test.sh'), 'negative control: without the rule the sourcing suite is over-selected');
    // the helper itself still reaches the suites that source it
    const own = r.select(r.change({ 'scripts/lib/common.sh': '#!/usr/bin/env bash\necho changed\n' }));
    assert.ok(own.suites.includes('hooks/tests/uses-common.test.sh'));
  } finally { r.cleanup(); }
});

test('lazy function require does not select an unrelated suite', () => {
  const r = makeRepo({ ...LAYOUT,
    'scripts/lib/lazy-target.js': 'module.exports = 1;\n',
    'scripts/lazy-user.js': "function later() { return require('./lib/lazy-target.js'); }\nmodule.exports = later;\n",
    'hooks/tests/lazy-user.test.sh': 'node scripts/lazy-user.js\n',
    'hooks/tests/lazy-target.test.sh': 'node scripts/lib/lazy-target.js\n',
  });
  try {
    const out = r.select(r.change({ 'scripts/lib/lazy-target.js': 'module.exports = 2;\n' }));
    assert.ok(out.suites.includes('hooks/tests/lazy-target.test.sh'));
    assert.ok(!out.suites.includes('hooks/tests/lazy-user.test.sh'));
  } finally { r.cleanup(); }
});

test('edge reasons retain overlapping producers and explain per changed file', () => {
  const r = makeRepo({
    'scripts/target.js': 'module.exports = 1;\n',
    'scripts/helper.sh': 'echo helper\n',
    'scripts/require-user.test.js': "require('./target.js');\nconst files = 'scripts/*.js';\n",
    'hooks/tests/source-user.test.sh': 'source "$ROOT/scripts/helper.sh"\n',
    'hooks/tests/weak-user.test.sh': 'echo target.js\n',
    'hooks/tests/path-user.test.sh': 'echo scripts/target.js\n',
  });
  try {
    const { select, diskTree, reasonsFor } = require('./affected-suites.js');
    const selected = select(['scripts/target.js', 'scripts/helper.sh'], diskTree(r.dir));
    assert.deepStrictEqual(reasonsFor('scripts/require-user.test.js', 'scripts/target.js', selected), ['glob', 'require_top', 'weak_mention']);
    assert.deepStrictEqual(reasonsFor('hooks/tests/source-user.test.sh', 'scripts/helper.sh', selected), ['path_string', 'source', 'weak_mention']);
    assert.deepStrictEqual(reasonsFor('hooks/tests/weak-user.test.sh', 'scripts/target.js', selected), ['weak_mention']);
    assert.deepStrictEqual(reasonsFor('hooks/tests/path-user.test.sh', 'scripts/target.js', selected), ['path_string', 'weak_mention']);
    const explained = spawnSync('node', [SEL, '--root', r.dir, '--files', 'scripts/target.js', '--explain'], { encoding: 'utf8' });
    assert.strictEqual(explained.status, 0, explained.stderr);
    assert.match(explained.stdout, /scripts\/require-user\.test\.js: scripts\/target\.js: glob, require_top, weak_mention/);
  } finally { r.cleanup(); }
});

test('real-tree golden: suite output matches origin/develop for twelve file sets', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'affected-suites-golden-'));
  try {
    const original = path.join(dir, 'affected-suites.js');
    const source = execFileSync('git', ['show', 'origin/develop:scripts/affected-suites.js'], { cwd: REAL_ROOT, encoding: 'utf8' });
    // the copy lives outside scripts/, so every ./lib require must point back at the real files
    fs.writeFileSync(original, rebaseLibRequires(source, path.join(REAL_ROOT, 'scripts', 'lib')));
    const inputs = [
      ['scripts/lib/jsonl-store.js'], ['scripts/project-record.js'], ['hooks/tests/lib.sh'],
      ['skills/dev-flow/SKILL.md'], ['docs/dev/architecture.md'], ['scripts/lib/config-keys.json'],
      ['scripts/affected-suites.js'], ['hooks/hooks.json'], ['scripts/lib/repo-layout.js'],
      ['scripts/validate.sh'], ['hooks/tests/check-config-docs.test.sh'],
      ['scripts/lib/jsonl-store.js', 'scripts/project-record.js'],
    ];
    for (const files of inputs) {
      const run = (bin) => spawnSync('node', [bin, '--root', REAL_ROOT, '--files', ...files], { encoding: 'utf8', maxBuffer: 1 << 24 });
      const before = run(original), after = run(SEL);
      assert.strictEqual(before.status, 0, `${files}: ${before.stderr}`);
      assert.strictEqual(after.status, 0, `${files}: ${after.stderr}`);
      assert.strictEqual(after.stdout, before.stdout, files.join(', '));
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('dep-cache pruning: sound removal, fail-closed guards, CLI/env flags, and explain output', () => {
  const r = makeRepo({
    'scripts/lib/unused.js': 'module.exports = 1;\n',
    'scripts/lib/used.js': 'module.exports = 2;\n',
    'scripts/app.test.js': "const u = require('./lib/used.js');\nif (process.env.NEVER_SET) { require('./lib/unused.js'); }\nconsole.log(u);\n",
    'scripts/mixed.test.js': "if (process.env.NEVER_SET) { require('./lib/unused.js'); }\nconst p = 'scripts/lib/unused.js';\n",
    'scripts/other1.test.js': 'console.log(1);\n',
    'scripts/other2.test.js': 'console.log(2);\n',
  });
  try {
    const cacheDir = path.join(r.dir, '.git', 'autopilot');
    fs.mkdirSync(cacheDir, { recursive: true });
    const defaultCache = path.join(cacheDir, 'dep-cache.json');
    const writeCache = (obj, p = defaultCache) => fs.writeFileSync(p, JSON.stringify(obj, null, 2));

    // (a) suite selected only via require edge of a changed helper that cached trace never executed => pruned
    const head1 = r.change({ 'scripts/lib/unused.js': 'module.exports = 10;\n' });
    writeCache({
      schema: 'dep-cache/1',
      base_sha: r.base,
      built_at_utc: new Date().toISOString(),
      suites: {
        'scripts/app.test.js': { files: ['scripts/lib/used.js'], rc: 0, traced: true },
        'scripts/mixed.test.js': { files: ['scripts/lib/used.js'], rc: 0, traced: true },
      },
    });
    const resA = spawnSync('node', [SEL, '--root', r.dir, '--base', r.base, '--head', head1], { encoding: 'utf8' });
    assert.strictEqual(resA.status, 0, resA.stderr);
    assert.strictEqual(resA.stdout, 'scripts/mixed.test.js\n');
    assert.strictEqual(resA.stderr, 'dep-cache: pruned 1 suites\n');

    // --explain prints pruned line
    const resExplain = spawnSync('node', [SEL, '--root', r.dir, '--base', r.base, '--head', head1, '--explain'], { encoding: 'utf8' });
    assert.strictEqual(resExplain.status, 0, resExplain.stderr);
    assert.match(resExplain.stdout, /pruned: scripts\/app\.test\.js \(cache traced, scripts\/lib\/unused\.js not executed\)/);

    // (h) --no-dep-cache and AUTOPILOT_DEP_CACHE=0 => nothing pruned
    const resNoFlag = spawnSync('node', [SEL, '--root', r.dir, '--base', r.base, '--head', head1, '--no-dep-cache'], { encoding: 'utf8' });
    assert.strictEqual(resNoFlag.status, 0, resNoFlag.stderr);
    assert.strictEqual(resNoFlag.stdout, 'scripts/app.test.js\nscripts/mixed.test.js\n');
    assert.strictEqual(resNoFlag.stderr, '');

    const resEnv0 = spawnSync('node', [SEL, '--root', r.dir, '--base', r.base, '--head', head1], { encoding: 'utf8', env: { ...process.env, AUTOPILOT_DEP_CACHE: '0' } });
    assert.strictEqual(resEnv0.status, 0, resEnv0.stderr);
    assert.strictEqual(resEnv0.stdout, resNoFlag.stdout);
    assert.strictEqual(resEnv0.stderr, '');

    // (b) changed file IS in cached files => kept
    writeCache({
      schema: 'dep-cache/1',
      base_sha: r.base,
      built_at_utc: new Date().toISOString(),
      suites: {
        'scripts/app.test.js': { files: ['scripts/lib/unused.js', 'scripts/lib/used.js'], rc: 0, traced: true },
      },
    });
    const resB = spawnSync('node', [SEL, '--root', r.dir, '--base', r.base, '--head', head1], { encoding: 'utf8' });
    assert.strictEqual(resB.stdout, resNoFlag.stdout);
    assert.strictEqual(resB.stderr, '');

    // (c) second reason kind present (path_string / weak_mention) => kept (mixed.test.js was kept in resA above)
    // (d) traced false / rc 1 => kept
    writeCache({
      schema: 'dep-cache/1',
      base_sha: r.base,
      built_at_utc: new Date().toISOString(),
      suites: {
        'scripts/app.test.js': { files: ['scripts/lib/used.js'], rc: 0, traced: false },
      },
    });
    assert.strictEqual(spawnSync('node', [SEL, '--root', r.dir, '--base', r.base, '--head', head1], { encoding: 'utf8' }).stdout, resNoFlag.stdout);
    writeCache({
      schema: 'dep-cache/1',
      base_sha: r.base,
      built_at_utc: new Date().toISOString(),
      suites: {
        'scripts/app.test.js': { files: ['scripts/lib/used.js'], rc: 1, traced: true },
      },
    });
    assert.strictEqual(spawnSync('node', [SEL, '--root', r.dir, '--base', r.base, '--head', head1], { encoding: 'utf8' }).stdout, resNoFlag.stdout);

    // (e) base_sha not an ancestor => kept
    writeCache({
      schema: 'dep-cache/1',
      base_sha: '0000000000000000000000000000000000000000',
      built_at_utc: new Date().toISOString(),
      suites: {
        'scripts/app.test.js': { files: ['scripts/lib/used.js'], rc: 0, traced: true },
      },
    });
    assert.strictEqual(spawnSync('node', [SEL, '--root', r.dir, '--base', r.base, '--head', head1], { encoding: 'utf8' }).stdout, resNoFlag.stdout);

    // (f) corrupt JSON and missing file => output byte-identical to --no-dep-cache
    fs.writeFileSync(defaultCache, '{corrupt json');
    const resCorrupt = spawnSync('node', [SEL, '--root', r.dir, '--base', r.base, '--head', head1], { encoding: 'utf8' });
    assert.strictEqual(resCorrupt.stdout, resNoFlag.stdout);
    assert.strictEqual(resCorrupt.stderr, '');
    const resMissing = spawnSync('node', [SEL, '--root', r.dir, '--base', r.base, '--head', head1, '--dep-cache', path.join(r.dir, 'no-such.json')], { encoding: 'utf8' });
    assert.strictEqual(resMissing.stdout, resNoFlag.stdout);
    assert.strictEqual(resMissing.stderr, '');

    // (g) S itself changed => kept
    const head2 = r.change({ 'scripts/app.test.js': "const u = require('./lib/used.js');\n// changed\n" });
    writeCache({
      schema: 'dep-cache/1',
      base_sha: head1,
      built_at_utc: new Date().toISOString(),
      suites: {
        'scripts/app.test.js': { files: ['scripts/lib/used.js'], rc: 0, traced: true },
      },
    });
    const resG = spawnSync('node', [SEL, '--root', r.dir, '--base', head1, '--head', head2], { encoding: 'utf8' });
    assert.strictEqual(resG.stdout, 'scripts/app.test.js\n');
    assert.strictEqual(resG.stderr, '');
  } finally { r.cleanup(); }
});

test('dep-cache pruning: weak_mention/path_string outside requires, shell source, and unreadable text', () => {
  const r = makeRepo({
    'scripts/lib/unused.js': 'module.exports = 1;\n',
    'scripts/lib/x.sh': 'echo x\n',
    'scripts/req-only.test.js': "if (process.env.NEVER_SET) { require('./lib/unused.js'); }\n",
    'scripts/echo-mention.test.js': "if (process.env.NEVER_SET) { require('./lib/unused.js'); }\nconst arr = ['unused.js'];\n",
    'scripts/stem-mention.test.js': "if (process.env.NEVER_SET) { require('./lib/unused.js'); }\nconsole.log('unused');\n",
    'hooks/tests/source-only.test.sh': '#!/usr/bin/env bash\nsource "$ROOT/scripts/lib/x.sh"\n',
    'hooks/tests/source-and-bash.test.sh': '#!/usr/bin/env bash\nsource "$ROOT/scripts/lib/x.sh"\nbash scripts/lib/x.sh\n',
  });
  try {
    const cacheDir = path.join(r.dir, '.git', 'autopilot');
    fs.mkdirSync(cacheDir, { recursive: true });
    const defaultCache = path.join(cacheDir, 'dep-cache.json');
    const writeCache = (obj) => fs.writeFileSync(defaultCache, JSON.stringify(obj, null, 2));

    const head1 = r.change({ 'scripts/lib/unused.js': 'module.exports = 2;\n' });
    writeCache({
      schema: 'dep-cache/1',
      base_sha: r.base,
      built_at_utc: new Date().toISOString(),
      suites: {
        'scripts/req-only.test.js': { files: [], rc: 0, traced: true },
        'scripts/echo-mention.test.js': { files: [], rc: 0, traced: true },
        'scripts/stem-mention.test.js': { files: [], rc: 0, traced: true },
      },
    });
    const resJs = spawnSync('node', [SEL, '--root', r.dir, '--base', r.base, '--head', head1], { encoding: 'utf8' });
    assert.strictEqual(resJs.status, 0, resJs.stderr);
    // a bare-name (stem) mention outside requires also keeps the suite: edges are built on stems, not on file names
    assert.strictEqual(resJs.stdout, 'scripts/echo-mention.test.js\nscripts/stem-mention.test.js\n');

    const head2 = r.change({ 'scripts/lib/x.sh': 'echo x2\n' });
    writeCache({
      schema: 'dep-cache/1',
      base_sha: head1,
      built_at_utc: new Date().toISOString(),
      suites: {
        'hooks/tests/source-only.test.sh': { files: [], rc: 0, traced: true },
        'hooks/tests/source-and-bash.test.sh': { files: [], rc: 0, traced: true },
      },
    });
    const resSh = spawnSync('node', [SEL, '--root', r.dir, '--base', head1, '--head', head2], { encoding: 'utf8' });
    assert.strictEqual(resSh.status, 0, resSh.stderr);
    assert.strictEqual(resSh.stdout, 'hooks/tests/source-and-bash.test.sh\n');

    // (4) unreadable suite text => kept (fail closed). A suite too large to read is not even selected statically,
    // so this is checked on the helper itself.
    const { mentionsOutsideRequires } = require('./affected-suites.js');
    assert.strictEqual(mentionsOutsideRequires(null, 'scripts/lib/unused.js'), true);
    assert.strictEqual(mentionsOutsideRequires(undefined, 'scripts/lib/unused.js'), true);
    assert.strictEqual(mentionsOutsideRequires("require('./lib/unused.js');\n", 'scripts/lib/unused.js'), false);
    assert.strictEqual(mentionsOutsideRequires("require('./lib/unused.js');\nconsole.log('unused');\n", 'scripts/lib/unused.js'), true);
  } finally { r.cleanup(); }
});

test('contrib (BL-0333): --json reports per changed file the suites pulled in and pulled in only by it', () => {
  const r = makeRepo(LAYOUT);
  try {
    const head = r.change({ 'scripts/other.js': 'console.log("changed");\n' });
    const one = r.select(head);
    assert.deepStrictEqual(one.contrib, { 'scripts/other.js': { pulled: 1, sole: 1 } });
    // two files reaching one shared suite plus one own suite: the shared suite is nobody's sole
    const head2 = r.change({ 'scripts/lib/core.js': 'module.exports = 2;\n', 'scripts/tool.js': "const core = require('./lib/core.js');\nconsole.log(core, 2);\n" });
    const two = r.select(head2);
    assert.deepStrictEqual(two.contrib['scripts/lib/core.js'], { pulled: 1, sole: 0 });
    assert.deepStrictEqual(two.contrib['scripts/tool.js'], { pulled: 1, sole: 0 });
    assert.deepStrictEqual(two.contrib['scripts/other.js'], { pulled: 1, sole: 1 });
  } finally { r.cleanup(); }
});

test('contrib (BL-0333): --only-glob attributes the reported suites a changed file pulled in', () => {
  const r = makeRepo({
    ...LAYOUT,
    'scripts/lib/x.js': 'module.exports = 1;\n',
    'evals/ordinary.test.js': 'require("../scripts/lib/x.js");\n',
    'evals/untouched.test.js': 'require("../scripts/other.js");\n',
  });
  try {
    const head = r.change({ 'evals/ordinary.test.js': 'require("../scripts/lib/x.js"); // changed\n' });
    const out = r.select(head, ['--only-glob', 'evals/**']);
    assert.ok(out.suites.includes('evals/ordinary.test.js'));
    assert.ok(out.suites.includes('evals/untouched.test.js'));
    // counted over the suites this mode reports: the changed eval pulls itself, not the other glob match
    assert.deepStrictEqual(out.contrib['evals/ordinary.test.js'], { pulled: 1, sole: 1 });
  } finally { r.cleanup(); }
});

test('contrib (BL-0333): a changed file named __proto__ is not dropped', () => {
  const files = Object.create(null);
  Object.assign(files, LAYOUT);
  files['__proto__'] = 'console.log(1);\n';
  const r = makeRepo(files);
  try {
    const delta = Object.create(null);
    delta['__proto__'] = 'console.log(2);\n';
    const head = r.change(delta);
    const out = r.select(head);
    assert.deepStrictEqual(out.contrib['__proto__'], { pulled: 0, sole: 0 });
  } finally { r.cleanup(); }
});

// --- must-run map (mustrun): the dispatch rails -> dispatch-detach-functions.test.sh ---------
// A change to scripts/dispatch-hetero.sh (or its platforms/ mirror, or a scripts/lib/*.sh it
// sources) must select hooks/tests/dispatch-detach-functions.test.sh in every mode, and --fast
// may not defer it: neither the `fast-gate: full-only` marker nor the per-suite seconds cap.
const DETACH_SUITE = 'hooks/tests/dispatch-detach-functions.test.sh';
const MSTRUN_FIXTURE = {
  'scripts/dispatch-hetero.sh': '#!/usr/bin/env bash\n. "$SELF_DIR/lib/account-state.sh"\nrun_dispatch\n',
  'scripts/lib/account-state.sh': '# sourced by dispatch-hetero.sh\n:\n',
  'scripts/lib/idle-watch.sh': '# NOT sourced by dispatch-hetero.sh\n:\n',
  // every changed source keeps a graph-referencing suite, so the fixture stays selective
  'hooks/tests/dispatch-hetero.test.sh': '#!/usr/bin/env bash\nsource scripts/dispatch-hetero.sh\n',
  'hooks/tests/idle-watch.test.sh': '#!/usr/bin/env bash\nsource scripts/lib/idle-watch.sh\n',
  [DETACH_SUITE]: '# fast-gate: full-only\n#!/usr/bin/env bash\necho detach\n',
};

test('mustrun: changing dispatch-hetero.sh selects dispatch-detach-functions.test.sh', () => {
  const r = makeRepo(MSTRUN_FIXTURE);
  try {
    const head = r.change({ 'scripts/dispatch-hetero.sh': '#!/usr/bin/env bash\n. "$SELF_DIR/lib/account-state.sh"\nrun_dispatch_v2\n' });
    const out = r.select(head);
    assert.strictEqual(out.mode, 'selective', JSON.stringify(out.full_reasons || out.unreferenced));
    assert.ok(out.suites.includes(DETACH_SUITE), `suites: ${out.suites}`);
  } finally { r.cleanup(); }
});

test('mustrun: a sourced scripts/lib module selects dispatch-detach-functions.test.sh too', () => {
  const r = makeRepo(MSTRUN_FIXTURE);
  try {
    const head = r.change({ 'scripts/lib/account-state.sh': '# changed, still sourced\n:\n' });
    const out = r.select(head);
    assert.strictEqual(out.mode, 'selective', JSON.stringify(out.full_reasons || out.unreferenced));
    assert.ok(out.suites.includes(DETACH_SUITE), `suites: ${out.suites}`);
  } finally { r.cleanup(); }
});

test('mustrun: without a dispatch-rails change dispatch-detach-functions.test.sh stays unselected', () => {
  const r = makeRepo(MSTRUN_FIXTURE);
  try {
    const docHead = r.change({ 'docs/note.md': 'more\n' });
    let out = r.select(docHead);
    assert.ok(!out.suites.includes(DETACH_SUITE), `suites: ${out.suites}`);
    // a scripts/lib module dispatch-hetero.sh does NOT source must not pull it in either
    const libHead = r.change({ 'scripts/lib/idle-watch.sh': '# changed, still not sourced\n:\n' });
    out = r.select(libHead);
    assert.strictEqual(out.mode, 'selective', JSON.stringify(out.full_reasons || out.unreferenced));
    assert.ok(!out.suites.includes(DETACH_SUITE), `suites: ${out.suites}`);
  } finally { r.cleanup(); }
});

function mustrunRunSel(dir, args, env = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mustrun-home-'));
  const e = { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  delete e.NODE_TEST_CONTEXT;
  delete e.NODE_TEST_WORKER_ID;
  delete e.AUTOPILOT_TEST_DURATIONS_FILE; // an ambient durations file would make the cap cases flaky
  Object.assign(e, env);
  try {
    return spawnSync('node', [SEL, '--root', dir, ...args], { encoding: 'utf8', env: e });
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}

test('mustrun: --fast keeps dispatch-detach-functions.test.sh despite the full-only marker', () => {
  const r = makeRepo(MSTRUN_FIXTURE);
  try {
    const res = mustrunRunSel(r.dir, ['--files', 'scripts/dispatch-hetero.sh', '--fast', '--jobs', '2']);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.ok(res.stdout.split('\n').includes(DETACH_SUITE), `stdout: ${res.stdout}`);
    assert.doesNotMatch(res.stdout, new RegExp(`^deferred-to-post-merge: ${DETACH_SUITE}$`, 'm'));
  } finally { r.cleanup(); }
});

test('mustrun: --fast with a tiny per-suite cap still runs dispatch-detach-functions.test.sh', () => {
  const r = makeRepo(MSTRUN_FIXTURE);
  try {
    const tsv = path.join(r.dir, 'durs.tsv');
    fs.writeFileSync(tsv, `${DETACH_SUITE}\t999\nhooks/tests/idle-watch.test.sh\t999\n`);
    const res = mustrunRunSel(r.dir,
      ['--files', 'scripts/dispatch-hetero.sh', '--files', 'scripts/lib/idle-watch.sh', '--fast', '--jobs', '2', '--fast-max-suite-seconds', '1'],
      { AUTOPILOT_TEST_DURATIONS_FILE: tsv });
    assert.strictEqual(res.status, 0, res.stderr);
    // the cap still defers an ordinary heavy suite...
    assert.match(res.stdout, /^deferred-to-post-merge: hooks\/tests\/idle-watch\.test\.sh 999s$/m);
    // ...but never the must-run suite, despite the same 999 s record
    assert.ok(res.stdout.split('\n').includes(DETACH_SUITE), `stdout: ${res.stdout}`);
    assert.doesNotMatch(res.stdout, new RegExp(`^deferred-to-post-merge: ${DETACH_SUITE}$`, 'm'));
  } finally { r.cleanup(); }
});
