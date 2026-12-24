'use strict';
// isolation-exempt: rolekit 驗收會自己探測並起 bwrap，隔離裡開不了第二層
require('../../../hooks/tests/isolate-self.js');
require('../../../scripts/lib/test-git-env.js');

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const TOOL = path.join(__dirname, 'select-topics.js');


const TMP_ROOT = process.env.TMPDIR || os.tmpdir();
const TASKS = {
  qualified: '01MADHSTJBG2Z3J70FP75NZASA',
  basePassed: '01MADHSTJBG2Z3J70FP75NZASB',
  solutionFailed: '01MADHSTJBG2Z3J70FP75NZASC',
  unstable: '01MADHSTJBG2Z3J70FP75NZASE',
  noBrief: '01MADHSTJBG2Z3J70FP75NZASF',
  docsOnly: '01MADHSTJBG2Z3J70FP75NZASG',
  testsOnly: '01MADHSTJBG2Z3J70FP75NZASH',
  fetchText: '01MADHSTJBG2Z3J70FP75NZASI',
  network: '01MADHSTJBG2Z3J70FP75NZASJ',
  mirrorLines: '01MADHSTJBG2Z3J70FP75NZASK',
  testHeavy: '01MADHSTJBG2Z3J70FP75NZASL',
  trunkDefault: '01MADHSTJBG2Z3J70FP75NZASM',
  trunkRelease: '01MADHSTJBG2Z3J70FP75NZASN',
  tooMany: '01MADHSTJBG2Z3J70FP75NZASO',
  envProbe: '01MADHSTJBG2Z3J70FP75NZASP',
  staleAttempt: '01MADHSTJBG2Z3J70FP75NZASQ',
};

function realBwrapUsable() {
  const probe = spawnSync('bwrap', [
    '--die-with-parent',
    '--unshare-net',
    '--ro-bind', '/', '/',
    '--dev', '/dev',
    '--proc', '/proc',
    '--', '/bin/true',
  ], { encoding: 'utf8', timeout: 10000 });
  return !probe.error && probe.status === 0;
}

const REAL_BWRAP = realBwrapUsable();
const FAKE_BIN = path.join(TMP_ROOT, `rolekit-fake-bwrap-${process.pid}`);
const FAKE_LOG = path.join(TMP_ROOT, `rolekit-fake-bwrap-${process.pid}.jsonl`);

function installFakeBwrap() {
  if (REAL_BWRAP) return;
  fs.mkdirSync(FAKE_BIN, { recursive: true });
  const shim = path.join(FAKE_BIN, 'bwrap');
  const script = `#!${process.execPath}
'use strict';
const fs = require('fs');
const { spawnSync } = require('child_process');
const raw = process.argv.slice(2);
const sep = raw.indexOf('--');
const opts = sep >= 0 ? raw.slice(0, sep) : raw;
const cmd = sep >= 0 ? raw.slice(sep + 1) : raw;
let cwd = null;
const env = {};
for (let i = 0; i < opts.length; i++) {
  if (opts[i] === '--chdir') cwd = opts[++i];
  else if (opts[i] === '--clearenv') { for (const k of Object.keys(env)) delete env[k]; }
  else if (opts[i] === '--setenv') { const k = opts[++i]; env[k] = opts[++i]; }
}
fs.appendFileSync(${JSON.stringify(FAKE_LOG)}, JSON.stringify({ raw, env }) + '\\n');
const res = spawnSync(cmd[0], cmd.slice(1), { cwd: cwd || undefined, env: Object.keys(env).length ? env : undefined, stdio: 'inherit' });
if (res.error) { process.stderr.write(String(res.error.message || res.error) + '\\n'); process.exit(127); }
process.exit(res.status === null ? 1 : res.status);
`;
  fs.writeFileSync(shim, script, { mode: 0o755 });
}

function gitEnv(home) {
  const env = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'rolekit-test',
    GIT_AUTHOR_EMAIL: 'rolekit-test@example.com',
    GIT_COMMITTER_NAME: 'rolekit-test',
    GIT_COMMITTER_EMAIL: 'rolekit-test@example.com',
  };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) {
    delete env[k];
  }
  return env;
}

function makeGit(home) {
  return (cwd, args) => {
    const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], {
      cwd,
      env: gitEnv(home),
      encoding: 'utf8',
    });
    assert.strictEqual(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
    return String(r.stdout || '').trim();
  };
}

function writeFile(dir, rel, content) {
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

function buildFixture(root, options = {}) {
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const git = makeGit(home);
  const repo = path.join(root, 'sample-repo');
  fs.mkdirSync(repo, { recursive: true });
  const gitIn = (args) => git(repo, args);
  gitIn(['init', '-q', '-b', 'main']);
  writeFile(repo, 'README.md', '# fixture\n');
  gitIn(['add', '-A']);
  gitIn(['commit', '-qm', 'initial']);
  gitIn(['config', 'user.name', 'rolekit-test']);
  gitIn(['config', 'user.email', 'rolekit-test@example.com']);

  const runs = path.join(root, 'runs');
  const briefs = path.join(root, 'briefs');
  fs.mkdirSync(runs, { recursive: true });
  fs.mkdirSync(briefs, { recursive: true });

  const meta = {};
  let runSeq = 0;

  function addManifest(id, name, baseSha, solutionSha) {
    runSeq += 1;
    const branch = `branch-${name}`;
    const runId = `run-${String(runSeq).padStart(3, '0')}`;
    const manifest = {
      schema: 1,
      run_id: runId,
      role: 'implementer',
      runner: 'local',
      model: 'fixture-model',
      branch,
      base: 'main',
      base_sha: baseSha,
      commit: solutionSha,
      final_status: 'verify_failed',
      fleet_task: id,
      started_at: `2026-01-01T00:00:${String(runSeq).padStart(2, '0')}Z`,
      ended_at: `2026-01-01T00:01:${String(runSeq).padStart(2, '0')}Z`,
    };
    fs.writeFileSync(path.join(runs, `${runId}.manifest.json`), `${JSON.stringify(manifest, null, 2)}\n`);
  }

  function commitTask(name, id, baseSetup, solutionFiles) {
    if (baseSetup) {
      baseSetup();
      gitIn(['add', '-A']);
      gitIn(['commit', '-qm', `base ${name}`]);
    }
    const baseSha = gitIn(['rev-parse', 'HEAD']);
    const branch = `branch-${name}`;
    gitIn(['checkout', '-q', '-b', branch]);
    for (const [rel, content] of Object.entries(solutionFiles)) {
      writeFile(repo, rel, content);
    }
    gitIn(['add', '-A']);
    gitIn(['commit', '-qm', `feat: ${name}`, '-m', `Fleet-Task: ${id}`]);
    const solutionSha = gitIn(['rev-parse', 'HEAD']);
    gitIn(['checkout', '-q', 'main']);
    gitIn(['merge', '-q', '--no-ff', '-m', `Merge ${name}`, '-m', `Fleet-Task: ${id}`, branch]);
    addManifest(id, name, baseSha, solutionSha);
    return { baseSha, solutionSha, branch };
  }

  const qualifiedTest = [
    "const test = require('node:test');",
    "const assert = require('node:assert');",
    "const { add } = require('../src/qualified.js');",
    "test('adds', () => { assert.strictEqual(add(2, 2), 4); });",
    '',
  ].join('\n');
  meta.qualified = commitTask('qualified', TASKS.qualified, () => {
    writeFile(repo, 'src/qualified.js', 'module.exports = { add: () => 0 };\n');
  }, {
    'src/qualified.js': 'module.exports = { add: (a, b) => a + b };\n',
    'test/qualified.test.js': qualifiedTest,
  });

  meta.basePassed = commitTask('base_passed', TASKS.basePassed, () => {
    writeFile(repo, 'src/base_passed.js', 'module.exports = { value: () => 7 };\n');
  }, {
    'src/base_passed.js': 'module.exports = { value: () => 7, extra: () => 1 };\n',
    'test/base_passed.test.js': [
      "const test = require('node:test');",
      "const assert = require('node:assert');",
      "const { value } = require('../src/base_passed.js');",
      "test('already true', () => { assert.strictEqual(value(), 7); });",
      '',
    ].join('\n'),
  });

  meta.solutionFailed = commitTask('solution_failed', TASKS.solutionFailed, () => {
    writeFile(repo, 'src/solution_failed.js', 'module.exports = { value: () => 0 };\n');
  }, {
    'src/solution_failed.js': 'module.exports = { value: () => 1 };\n',
    'test/solution_failed.test.js': [
      "const test = require('node:test');",
      "const assert = require('node:assert');",
      "const { value } = require('../src/solution_failed.js');",
      "test('wrong expectation', () => { assert.strictEqual(value(), 2); });",
      '',
    ].join('\n'),
  });

  meta.unstable = commitTask('unstable', TASKS.unstable, () => {
    writeFile(repo, 'src/unstable.js', 'module.exports = { value: () => 0 };\n');
  }, {
    'src/unstable.js': 'module.exports = { value: () => 1 };\n',
    'test/unstable.test.js': [
      "const fs = require('fs');",
      "const path = require('path');",
      "const test = require('node:test');",
      "const assert = require('node:assert');",
      "const { value } = require('../src/unstable.js');",
      "const marker = path.join(__dirname, '.flaky-marker');",
      "let second = false;",
      "try { fs.writeFileSync(marker, 'x', { flag: 'wx' }); } catch (_e) { second = true; }",
      "test('unstable', () => { assert.strictEqual(second, false); assert.strictEqual(value(), 1); });",
      '',
    ].join('\n'),
  });

  meta.noBrief = commitTask('no_brief', TASKS.noBrief, () => {
    writeFile(repo, 'src/no_brief.js', 'module.exports = { value: () => 0 };\n');
  }, {
    'src/no_brief.js': 'module.exports = { value: () => 1 };\n',
    'test/no_brief.test.js': [
      "const test = require('node:test');",
      "const assert = require('node:assert');",
      "const { value } = require('../src/no_brief.js');",
      "test('value', () => { assert.strictEqual(value(), 1); });",
      '',
    ].join('\n'),
  });

  meta.docsOnly = commitTask('docs_only', TASKS.docsOnly, null, {
    'docs/guide.md': '# guide\n',
  });

  meta.testsOnly = commitTask('tests_only', TASKS.testsOnly, null, {
    'test/only.test.js': "const test = require('node:test'); test('noop', () => {});\n",
  });

  function commitTaskToRef(name, id, baseSetup, solutionFiles, targetRef) {
    if (baseSetup) {
      baseSetup();
      gitIn(['add', '-A']);
      gitIn(['commit', '-qm', `base ${name}`]);
    }
    const baseSha = gitIn(['rev-parse', 'HEAD']);
    const branch = `branch-${name}`;
    gitIn(['checkout', '-q', '-b', branch]);
    for (const [rel, content] of Object.entries(solutionFiles)) {
      writeFile(repo, rel, content);
    }
    gitIn(['add', '-A']);
    gitIn(['commit', '-qm', `feat: ${name}`, '-m', `Fleet-Task: ${id}`]);
    const solutionSha = gitIn(['rev-parse', 'HEAD']);
    gitIn(['checkout', '-q', 'main']);
    const mergeBranch = `__merge_${name}`;
    gitIn(['checkout', '-q', '-B', mergeBranch, baseSha]);
    gitIn(['merge', '-q', '--no-ff', '-m', `Merge ${name}`, '-m', `Fleet-Task: ${id}`, branch]);
    const mergeSha = gitIn(['rev-parse', 'HEAD']);
    gitIn(['checkout', '-q', 'main']);
    gitIn(['update-ref', targetRef, mergeSha]);
    gitIn(['branch', '-D', mergeBranch]);
    addManifest(id, name, baseSha, solutionSha);
    return { baseSha, solutionSha, branch, mergeSha };
  }

  if (options.extended) {
    meta.fetchText = commitTask('fetch_text', TASKS.fetchText, () => {
      writeFile(repo, 'src/fetch_text.js', "module.exports = { label: () => '' };\n");
    }, {
      'src/fetch_text.js': "module.exports = { label: () => 'git fetch --all; curl https://example.invalid; API_KEY docs' };\n",
      'test/fetch_text.test.js': [
        "const test = require('node:test');",
        "const assert = require('node:assert');",
        "const { label } = require('../src/fetch_text.js');",
        "test('label', () => { assert.match(label(), /git fetch/); });",
        '',
      ].join('\n'),
    });

    const mirrorLines = Array.from({ length: 450 }, (_, i) => `// generated mirror line ${i + 1}`).join('\n') + '\n';
    meta.mirrorLines = commitTask('mirror_lines', TASKS.mirrorLines, () => {
      writeFile(repo, 'src/mirror.js', 'module.exports = { value: () => 0 };\n');
      writeFile(repo, 'platforms/codex/plugin/mirror.js', '// old mirror\n');
    }, {
      'src/mirror.js': 'module.exports = { value: () => 42 };\n',
      'platforms/codex/plugin/mirror.js': mirrorLines,
      'test/mirror.test.js': [
        "const test = require('node:test');",
        "const assert = require('node:assert');",
        "const { value } = require('../src/mirror.js');",
        "test('mirror', () => { assert.strictEqual(value(), 42); });",
        '',
      ].join('\n'),
    });

    const testPadding = Array.from({ length: 450 }, (_, i) => `// test padding ${i + 1}`).join('\n');
    meta.testHeavy = commitTask('test_heavy', TASKS.testHeavy, () => {
      writeFile(repo, 'src/test_heavy.js', 'module.exports = { value: () => 0 };\n');
    }, {
      'src/test_heavy.js': 'module.exports = { value: () => 9 };\n',
      'test/test_heavy.test.js': [
        "const test = require('node:test');",
        "const assert = require('node:assert');",
        "const { value } = require('../src/test_heavy.js');",
        testPadding,
        "test('heavy', () => { assert.strictEqual(value(), 9); });",
        '',
      ].join('\n'),
    });

    const tooManyLines = [
      'module.exports = {',
      '  value: () => 1,',
      ...Array.from({ length: 405 }, (_, i) => `  unused${i}: ${i},`),
      '};',
      '',
    ].join('\n');
    meta.tooMany = commitTask('too_many', TASKS.tooMany, () => {
      writeFile(repo, 'src/too_many.js', 'module.exports = { value: () => 0 };\n');
    }, {
      'src/too_many.js': tooManyLines,
      'test/too_many.test.js': [
        "const test = require('node:test');",
        "const assert = require('node:assert');",
        "const { value } = require('../src/too_many.js');",
        "test('too many', () => { assert.strictEqual(value(), 1); });",
        '',
      ].join('\n'),
    });

    meta.envProbe = commitTask('env_probe', TASKS.envProbe, () => {
      writeFile(repo, 'src/env_probe.js', 'module.exports = { ok: () => 0 };\n');
    }, {
      'src/env_probe.js': 'module.exports = { ok: () => 1 };\n',
      'test/env_probe.test.js': [
        "const test = require('node:test');",
        "const assert = require('node:assert');",
        "const { ok } = require('../src/env_probe.js');",
        "test('env whitelist', () => {",
        "  assert.strictEqual(ok(), 1);",
        "  for (const key of ['PATH', 'LANG', 'HOME', 'TMPDIR']) assert.ok(process.env[key], `${key} must be set`);",
        "  assert.strictEqual(process.env.ROLEKIT_SECRET_LEAK, undefined);",
        "  assert.strictEqual(process.env.GIT_DIR, undefined);",
        "  assert.strictEqual(process.env.AWS_SECRET_ACCESS_KEY, undefined);",
        "});",
        '',
      ].join('\n'),
    });

    if (options.networkPort) {
      const port = options.networkPort;
      meta.network = commitTask('network', TASKS.network, () => {
        writeFile(repo, 'src/network.js', "module.exports = { ping: async () => 'down' };\n");
      }, {
        'src/network.js': [
          "const http = require('node:http');",
          'module.exports = {',
          '  ping: (url) => new Promise((resolve, reject) => {',
          '    const req = http.get(url, (res) => {',
          "      let body = '';",
          "      res.on('data', (chunk) => { body += chunk; });",
          "      res.on('end', () => resolve(body));",
          '    });',
          "    req.on('error', reject);",
          "    req.setTimeout(2000, () => req.destroy(new Error('request timeout')));",
          '  }),',
          '};',
          '',
        ].join('\n'),
        'test/network.test.js': [
          "const test = require('node:test');",
          "const assert = require('node:assert');",
          "const { ping } = require('../src/network.js');",
          "test('local service', async () => {",
          `  const body = await ping('http://127.0.0.1:${port}/');`,
          "  assert.strictEqual(body, 'pong');",
          "});",
          '',
        ].join('\n'),
      });
    }

    meta.trunkDefault = commitTaskToRef('trunk_default', TASKS.trunkDefault, () => {
      writeFile(repo, 'src/trunk_default.js', 'module.exports = { value: () => 0 };\n');
    }, {
      'src/trunk_default.js': 'module.exports = { value: () => 11 };\n',
      'test/trunk_default.test.js': [
        "const test = require('node:test');",
        "const assert = require('node:assert');",
        "const { value } = require('../src/trunk_default.js');",
        "test('trunk default', () => { assert.strictEqual(value(), 11); });",
        '',
      ].join('\n'),
    }, 'refs/remotes/origin/develop');

    meta.trunkRelease = commitTaskToRef('trunk_release', TASKS.trunkRelease, () => {
      writeFile(repo, 'src/trunk_release.js', 'module.exports = { value: () => 0 };\n');
    }, {
      'src/trunk_release.js': 'module.exports = { value: () => 12 };\n',
      'test/trunk_release.test.js': [
        "const test = require('node:test');",
        "const assert = require('node:assert');",
        "const { value } = require('../src/trunk_release.js');",
        "test('trunk release', () => { assert.strictEqual(value(), 12); });",
        '',
      ].join('\n'),
    }, 'refs/heads/release');
  }

  if (options.staleAttempt) {
    writeFile(repo, 'src/stale_attempt.js', 'module.exports = { value: () => 0 };\n');
    gitIn(['add', '-A']);
    gitIn(['commit', '-qm', 'base stale_attempt']);
    const baseSha = gitIn(['rev-parse', 'HEAD']);
    const branch = 'branch-stale_attempt';
    gitIn(['checkout', '-q', '-b', branch]);
    writeFile(repo, 'src/stale_attempt.js', 'module.exports = { value: () => 1 };\n');
    writeFile(repo, 'test/stale_attempt.test.js', [
      "const test = require('node:test');",
      "const assert = require('node:assert');",
      "const { value } = require('../src/stale_attempt.js');",
      "test('follow-up fix reaches value 2', () => { assert.strictEqual(value(), 2); });",
      '',
    ].join('\n'));
    gitIn(['add', '-A']);
    gitIn(['commit', '-qm', 'feat: stale attempt c1', '-m', `Fleet-Task: ${TASKS.staleAttempt}`]);
    const c1Sha = gitIn(['rev-parse', 'HEAD']);
    writeFile(repo, 'src/stale_attempt.js', 'module.exports = { value: () => 2 };\n');
    gitIn(['add', '-A']);
    gitIn(['commit', '-qm', 'fix: stale attempt c2', '-m', `Fleet-Task: ${TASKS.staleAttempt}`]);
    const c2Sha = gitIn(['rev-parse', 'HEAD']);
    gitIn(['checkout', '-q', 'main']);
    gitIn(['merge', '-q', '--no-ff', '-m', 'Merge stale_attempt', '-m', `Fleet-Task: ${TASKS.staleAttempt}`, branch]);
    addManifest(TASKS.staleAttempt, 'stale_attempt', baseSha, c1Sha);
    meta.staleAttempt = { baseSha, c1Sha, c2Sha, branch };
  }

  const briefFiles = {};
  briefFiles.qualified = {
    name: 'qualified-brief.md',
    content: `Role: implementer\nFleet-Task: ${TASKS.qualified}\n\nFix qualified.\n`,
  };
  briefFiles.basePassed = {
    name: `${TASKS.basePassed}.md`,
    content: 'Role: implementer\n\nNo trailer line here; match by filename.\n',
  };
  briefFiles.solutionFailed = {
    name: `${TASKS.solutionFailed}.md`,
    content: `Fleet-Task: ${TASKS.solutionFailed}\n`,
  };
  briefFiles.unstable = {
    name: `${TASKS.unstable}.md`,
    content: `Fleet-Task: ${TASKS.unstable}\n`,
  };
  briefFiles.docsOnly = {
    name: `${TASKS.docsOnly}.md`,
    content: `Fleet-Task: ${TASKS.docsOnly}\n`,
  };
  briefFiles.testsOnly = {
    name: `${TASKS.testsOnly}.md`,
    content: `Fleet-Task: ${TASKS.testsOnly}\n`,
  };
  if (options.extended) {
    for (const id of [
      TASKS.fetchText, TASKS.network, TASKS.mirrorLines, TASKS.testHeavy,
      TASKS.trunkDefault, TASKS.trunkRelease, TASKS.tooMany, TASKS.envProbe,
    ]) {
      if (!id) continue;
      briefFiles[id] = { name: `${id}.md`, content: `Fleet-Task: ${id}\n` };
    }
  }
  if (options.staleAttempt) {
    briefFiles.staleAttempt = { name: `${TASKS.staleAttempt}.md`, content: `Fleet-Task: ${TASKS.staleAttempt}\n` };
  }
  for (const entry of Object.values(briefFiles)) {
    fs.writeFileSync(path.join(briefs, entry.name), entry.content);
  }

  return { root, repo, runs, briefs, meta, briefFiles };
}

function baseEnv() {
  if (REAL_BWRAP) return {};
  return { PATH: `${FAKE_BIN}:${process.env.PATH || ''}` };
}

function runTool(fixture, name, { count = 10, env = {}, args = [], tool = TOOL } = {}) {
  const out = path.join(fixture.root, `${name}.json`);
  const work = path.join(fixture.root, `work-${name}`);
  fs.mkdirSync(work, { recursive: true });
  const r = spawnSync(process.execPath, [
    tool,
    '--runs', fixture.runs,
    '--briefs', fixture.briefs,
    '--repo', fixture.repo,
    '--count', String(count),
    '--out', out,
    '--work', work,
    ...args,
  ], {
    encoding: 'utf8',
    env: { ...process.env, ...baseEnv(), ...env },
    timeout: 120000,
  });
  assert.ok(fs.existsSync(out), `output missing (status=${r.status}, stderr=${r.stderr})`);
  const raw = fs.readFileSync(out, 'utf8');
  const json = JSON.parse(raw);
  const residue = fs.readdirSync(work);
  return { status: r.status, stderr: r.stderr, raw, json, out, work, residue };
}

let fixture;
let extended;
let networkServer;
let networkPort;
let extraRoot;

test.before(async () => {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  installFakeBwrap();
  networkServer = spawn(process.execPath, ['-e', [
    "const http = require('http');",
    "const server = http.createServer((_req, res) => {",
    "  res.writeHead(200, { 'content-type': 'text/plain' });",
    "  res.end('pong');",
    '});',
    "server.listen(0, '127.0.0.1', () => process.stdout.write(`${server.address().port}\\n`));",
  ].join('\n')], { stdio: ['ignore', 'pipe', 'inherit'] });
  networkPort = await new Promise((resolve, reject) => {
    let buf = '';
    networkServer.once('error', reject);
    networkServer.stdout.setEncoding('utf8');
    networkServer.stdout.on('data', (chunk) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl >= 0) resolve(Number(buf.slice(0, nl)));
    });
    networkServer.once('exit', (code) => reject(new Error(`network server exited early (${code})`)));
  });
  const root = fs.mkdtempSync(path.join(TMP_ROOT, 'rolekit-topics-'));
  fixture = buildFixture(root);
  extraRoot = fs.mkdtempSync(path.join(TMP_ROOT, 'rolekit-topics-ext-'));
  extended = buildFixture(extraRoot, { extended: true, networkPort });
});

test.after(() => {
  if (networkServer) networkServer.kill('SIGTERM');
  if (fixture) fs.rmSync(fixture.root, { recursive: true, force: true });
  if (extended) fs.rmSync(extended.root, { recursive: true, force: true });
  if (!REAL_BWRAP) {
    fs.rmSync(FAKE_BIN, { recursive: true, force: true });
    try { fs.rmSync(FAKE_LOG, { force: true }); } catch (_e) { /* ignore */ }
  }
});

test('qualified topic is selected and each bad fixture is eliminated for its reason', () => {
  const run = runTool(fixture, 'main', { count: 10 });
  assert.strictEqual(run.status, 3, 'fewer candidates than --count must exit 3');
  assert.deepStrictEqual(run.residue, [], '--work must have no residue after a run');

  assert.strictEqual(run.json.topics.length, 1);
  const topic = run.json.topics[0];
  assert.strictEqual(topic.task_id, TASKS.qualified);
  assert.strictEqual(topic.id, `sample-repo:${TASKS.qualified}`);
  assert.strictEqual(topic.repo, 'sample-repo');
  assert.match(topic.base_sha, /^[0-9a-f]{40}$/);
  assert.strictEqual(topic.base_sha, fixture.meta.qualified.baseSha);
  assert.match(topic.solution_sha, /^[0-9a-f]{40}$/);
  assert.strictEqual(topic.solution_sha, fixture.meta.qualified.solutionSha);
  assert.deepStrictEqual(topic.test_files, ['test/qualified.test.js']);
  assert.deepStrictEqual(topic.acceptance, [['node', '--test', 'test/qualified.test.js']]);
  assert.strictEqual(topic.brief.path, 'qualified-brief.md');
  assert.strictEqual(
    topic.brief.sha256,
    crypto.createHash('sha256').update(fixture.briefFiles.qualified.content).digest('hex'),
  );
  assert.strictEqual(topic.changed_files, 2);
  assert.ok(topic.changed_lines > 0);
  assert.deepStrictEqual(topic.failure_kinds, ['verify_failed']);
  assert.deepStrictEqual(topic.exit_codes, { base: 1, solution: [0, 0] });

  assert.deepStrictEqual(run.json.elimination_stats, {
    base_passed: 1,
    docs_or_tests_only: 2,
    no_brief: 1,
    solution_failed: 1,
    solution_unstable: 1,
  });
  const reasons = Object.fromEntries(run.json.eliminated.map((e) => [e.task_id, e.reason]));
  assert.strictEqual(reasons[TASKS.basePassed], 'base_passed');
  assert.strictEqual(reasons[TASKS.solutionFailed], 'solution_failed');
  assert.strictEqual(reasons[TASKS.unstable], 'solution_unstable');
  assert.strictEqual(reasons[TASKS.noBrief], 'no_brief');
  assert.strictEqual(reasons[TASKS.docsOnly], 'docs_or_tests_only');
  assert.strictEqual(reasons[TASKS.testsOnly], 'docs_or_tests_only');
  assert.strictEqual(reasons[TASKS.qualified], undefined);
});

test('same input yields byte-identical output and leaves --work empty', () => {
  const a = runTool(fixture, 'det-a', { count: 10 });
  const b = runTool(fixture, 'det-b', { count: 10 });
  assert.strictEqual(a.status, 3);
  assert.strictEqual(b.status, 3);
  assert.strictEqual(a.raw, b.raw);
  assert.deepStrictEqual(a.residue, []);
  assert.deepStrictEqual(b.residue, []);
});

test('count is honored: one candidate exits 0, extra count exits 3', () => {
  const one = runTool(fixture, 'count-one', { count: 1 });
  assert.strictEqual(one.status, 0);
  assert.strictEqual(one.json.topics.length, 1);
  const two = runTool(fixture, 'count-two', { count: 2 });
  assert.strictEqual(two.status, 3);
  assert.deepStrictEqual(two.json.topics, one.json.topics);
});

test('negative control: turning off base-must-fail admits the base_passed fixture', () => {
  const normal = runTool(fixture, 'neg-normal', { count: 10 });
  assert.strictEqual(normal.status, 3);
  assert.ok(!normal.json.topics.some((t) => t.task_id === TASKS.basePassed));
  assert.strictEqual(normal.json.elimination_stats.base_passed, 1);

  const mutant = runTool(fixture, 'neg-mutant', {
    count: 10,
    env: { ROLEKIT_TOPICS_MUTANT_BASE_MUST_FAIL_OFF: '1' },
  });
  assert.ok(mutant.json.topics.some((t) => t.task_id === TASKS.basePassed));
  assert.ok(!mutant.json.eliminated.some((e) => e.task_id === TASKS.basePassed));
  assert.strictEqual(mutant.json.elimination_stats.base_passed, undefined);
});

test('early stop selects first N by task id and records unverified candidates', () => {
  const run = runTool(fixture, 'early-stop', { count: 1 });
  assert.strictEqual(run.status, 0);
  assert.strictEqual(run.json.topics.length, 1);
  assert.strictEqual(run.json.topics[0].task_id, TASKS.qualified);
  assert.ok(run.json.unverified_candidates > 0, 'stopped candidates must be counted');
  assert.strictEqual(run.json.stage_counts.input, 7);
  assert.strictEqual(run.json.stage_counts.processed, 1);
  assert.strictEqual(run.json.stage_counts.unverified, run.json.unverified_candidates);
});

test('extended topics: git fetch text is not scanned, mirrors/tests are excluded from lines, values are recorded', () => {
  const run = runTool(extended, 'extended', { count: 20, env: { ROLEKIT_SECRET_LEAK: 'must-not-leak' } });
  const selected = new Map(run.json.topics.map((t) => [t.task_id, t]));
  assert.ok(selected.has(TASKS.fetchText), 'git fetch text without network use must be selected');
  assert.ok(selected.has(TASKS.mirrorLines), 'large generated platforms mirror must not count toward product lines');
  assert.ok(selected.has(TASKS.testHeavy), 'large test files must not count toward product lines');
  assert.ok(selected.has(TASKS.envProbe), 'acceptance must run with only the allowed environment');

  const mirror = selected.get(TASKS.mirrorLines);
  assert.ok(mirror.changed_lines <= 400);
  assert.ok(mirror.total_changed_lines > 400);
  const heavy = selected.get(TASKS.testHeavy);
  assert.ok(heavy.changed_lines <= 400);
  assert.ok(heavy.total_changed_lines > 400);

  const tooMany = run.json.eliminated.find((e) => e.task_id === TASKS.tooMany);
  assert.ok(tooMany, 'product code over 400 lines must be eliminated');
  assert.strictEqual(tooMany.reason, 'too_many_lines');
  assert.ok(tooMany.changed_lines > 400);
  assert.ok(tooMany.total_changed_lines >= tooMany.changed_lines);
  assert.strictEqual(tooMany.limit, 400);

  const solutionFailed = run.json.eliminated.find((e) => e.task_id === TASKS.solutionFailed);
  assert.ok(solutionFailed.exit_codes, 'elimination records must carry exit codes');
  assert.ok(Array.isArray(solutionFailed.exit_codes.solution));
  assert.ok(run.json.stage_counts && typeof run.json.stage_counts === 'object');
  assert.strictEqual(run.json.unverified_candidates, 0);

  assert.ok(run.stderr.includes(TASKS.qualified), 'progress must be written to stderr per task');
  assert.ok(run.stderr.includes('evaluating'));
});

test('--trunk selects the requested trunk and default origin/develop is preferred over stale HEAD', () => {
  const forked = runTool(extended, 'trunk-release', { count: 20, args: ['--trunk', 'release'] });
  const releaseIds = new Set(forked.json.topics.map((t) => t.task_id));
  assert.ok(releaseIds.has(TASKS.trunkRelease), '--trunk release must find the solution merged there');
  assert.ok(!releaseIds.has(TASKS.trunkDefault), 'release does not contain the origin/develop task');

  const defaultRun = runTool(extended, 'trunk-default', { count: 20 });
  const defaultIds = new Set(defaultRun.json.topics.map((t) => t.task_id));
  assert.ok(defaultIds.has(TASKS.trunkDefault), 'default origin/develop must be used');
  assert.ok(!defaultIds.has(TASKS.trunkRelease));

  const fallback = runTool(extended, 'trunk-fallback', { count: 20, args: ['--trunk', 'refs/heads/does-not-exist'] });
  const fallbackIds = new Set(fallback.json.topics.map((t) => t.task_id));
  assert.ok(fallbackIds.has(TASKS.qualified), 'missing trunk ref must fall back to the existing order');
});

test('resume skips already judged tasks and does not re-evaluate them', () => {
  const root = fs.mkdtempSync(path.join(TMP_ROOT, 'rolekit-topics-resume-'));
  try {
    const fx = buildFixture(root);
    const first = runTool(fx, 'resume', { count: 10 });
    assert.strictEqual(first.status, 3);
    assert.ok(first.stderr.includes('evaluating'));
    const briefPath = path.join(fx.briefs, 'qualified-brief.md');
    fs.rmSync(briefPath);
    const second = runTool(fx, 'resume', { count: 10, args: ['--resume'] });
    assert.strictEqual(second.raw, first.raw, 'resuming a completed run must keep its decisions');
    assert.ok(second.json.topics.some((t) => t.task_id === TASKS.qualified));
    assert.ok(second.stderr.includes('skipped (resume)'));
    assert.ok(!second.stderr.includes('evaluating'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resume after a mid-run interruption skips already judged tasks', async () => {
  const root = fs.mkdtempSync(path.join(TMP_ROOT, 'rolekit-topics-partial-'));
  try {
    const fx = buildFixture(root);
    const out = path.join(root, 'partial.json');
    const work = path.join(root, 'work-partial');
    fs.mkdirSync(work, { recursive: true });
    const child = spawn(process.execPath, [
      TOOL,
      '--runs', fx.runs,
      '--briefs', fx.briefs,
      '--repo', fx.repo,
      '--count', '10',
      '--out', out,
      '--work', work,
    ], {
      env: { ...process.env, ...baseEnv() },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    let killed = false;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`timed out waiting for first judged task (stderr=${stderr})`));
      }, 60000);
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
        if (!killed && stderr.includes(`] ${TASKS.qualified} selected`)) {
          killed = true;
          child.kill('SIGTERM');
        }
      });
      child.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    assert.ok(killed, 'child should have been interrupted after the first judged task');
    assert.ok(fs.existsSync(out), 'checkpoint must be written after each judged task');
    const partial = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.ok(partial.topics.some((t) => t.task_id === TASKS.qualified));
    assert.ok(partial.unverified_candidates > 0, 'interrupted run must not have judged everything');

    fs.rmSync(path.join(fx.briefs, 'qualified-brief.md'));
    const resumed = runTool(fx, 'partial', { count: 10, args: ['--resume'] });
    assert.ok(resumed.stderr.includes(`${TASKS.qualified} skipped (resume)`));
    assert.ok(resumed.json.topics.some((t) => t.task_id === TASKS.qualified));
    assert.ok(!resumed.json.eliminated.some((e) => e.task_id === TASKS.qualified));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resume rejects prior output from another selection rule version and re-evaluates all tasks', () => {
  const root = fs.mkdtempSync(path.join(TMP_ROOT, 'rolekit-topics-version-'));
  try {
    const fx = buildFixture(root);
    const first = runTool(fx, 'version', { count: 10 });
    assert.strictEqual(first.status, 3);
    assert.strictEqual(typeof first.json.selection_rule_version, 'number');

    const unversioned = JSON.parse(first.raw);
    delete unversioned.selection_rule_version;
    fs.writeFileSync(first.out, `${JSON.stringify(unversioned, null, 2)}\n`);
    fs.rmSync(path.join(fx.briefs, 'qualified-brief.md'));
    const second = runTool(fx, 'version', { count: 10, args: ['--resume'] });
    assert.ok(second.stderr.includes('selection rule version'), 'version mismatch must be explained');
    assert.ok(second.stderr.includes('re-evaluating all tasks'));
    assert.ok(second.stderr.includes('evaluating'));
    assert.ok(!second.stderr.includes('skipped (resume)'));
    assert.strictEqual(second.json.selection_rule_version, first.json.selection_rule_version);
    const rec = second.json.eliminated.find((e) => e.task_id === TASKS.qualified);
    assert.ok(rec, 're-evaluated qualified task loses its brief');
    assert.strictEqual(rec.reason, 'no_brief');
    assert.ok(!second.json.topics.some((t) => t.task_id === TASKS.qualified));

    const wrongVersion = JSON.parse(second.raw);
    wrongVersion.selection_rule_version += 1;
    fs.writeFileSync(second.out, `${JSON.stringify(wrongVersion, null, 2)}\n`);
    const third = runTool(fx, 'version', { count: 10, args: ['--resume'] });
    assert.ok(third.stderr.includes('selection rule version'));
    assert.ok(third.stderr.includes('re-evaluating all tasks'));
    assert.ok(third.stderr.includes('evaluating'));
    assert.ok(!third.stderr.includes('skipped (resume)'));
    assert.strictEqual(third.json.selection_rule_version, first.json.selection_rule_version);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('stale attempt commit is not selected when a later merged trailer commit exists', () => {
  const root = fs.mkdtempSync(path.join(TMP_ROOT, 'rolekit-topics-stale-'));
  try {
    const fx = buildFixture(root, { staleAttempt: true });
    const normal = runTool(fx, 'stale-normal', { count: 20 });
    const topic = normal.json.topics.find((t) => t.task_id === TASKS.staleAttempt);
    assert.ok(topic, 'task with a follow-up Fleet-Task commit must be selected');
    assert.strictEqual(topic.solution_sha, fx.meta.staleAttempt.c2Sha);
    assert.notStrictEqual(topic.solution_sha, fx.meta.staleAttempt.c1Sha);

    const source = fs.readFileSync(TOOL, 'utf8');
    const needle = '    if (!isAncestor(repo, trailerSolution, full)) continue;\n';
    assert.ok(source.includes(needle), 'expected descendant guard line');
    const mutated = source.replace(needle, '');
    const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'rolekit-topics-stale-mutant-'));
    try {
      const mutantTool = path.join(dir, 'select-topics-old-solution.js');
      fs.writeFileSync(mutantTool, mutated);
      const mutant = runTool(fx, 'stale-mutant', { count: 20, tool: mutantTool });
      assert.ok(!mutant.json.topics.some((t) => t.task_id === TASKS.staleAttempt));
      const rec = mutant.json.eliminated.find((e) => e.task_id === TASKS.staleAttempt);
      assert.ok(rec, 'old selection must eliminate the stale attempt');
      assert.strictEqual(rec.reason, 'solution_failed');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('missing bwrap fails closed instead of running acceptance commands', () => {
  const emptyBin = fs.mkdtempSync(path.join(TMP_ROOT, 'rolekit-empty-bin-'));
  try {
    const out = path.join(fixture.root, 'no-bwrap.json');
    const work = path.join(fixture.root, 'work-no-bwrap');
    const r = spawnSync(process.execPath, [
      TOOL,
      '--runs', fixture.runs,
      '--briefs', fixture.briefs,
      '--repo', fixture.repo,
      '--count', '10',
      '--out', out,
      '--work', work,
    ], {
      encoding: 'utf8',
      env: { ...process.env, PATH: emptyBin },
      timeout: 30000,
    });
    assert.notStrictEqual(r.status, 0);
    assert.match(r.stderr, /bwrap/);
    assert.ok(!fs.existsSync(out), 'no output may be written when bwrap is unavailable');
  } finally {
    fs.rmSync(emptyBin, { recursive: true, force: true });
  }
});

test('network topics are eliminated as solution_red inside bwrap', { skip: !REAL_BWRAP }, () => {
  const run = runTool(extended, 'network-real', { count: 20 });
  assert.ok(!run.json.topics.some((t) => t.task_id === TASKS.network));
  const rec = run.json.eliminated.find((e) => e.task_id === TASKS.network);
  assert.ok(rec, 'network topic must be eliminated');
  assert.strictEqual(rec.reason, 'solution_red');
  assert.ok(rec.exit_codes && Array.isArray(rec.exit_codes.solution));
});

test('negative control: removing network isolation admits the network topic', { skip: !REAL_BWRAP }, () => {
  const source = fs.readFileSync(TOOL, 'utf8');
  const needle = "const BWRAP_NETWORK_ARGS = ['--unshare-net'];";
  assert.ok(source.includes(needle), 'expected network argument line');
  const mutated = source.replace(needle, 'const BWRAP_NETWORK_ARGS = [];');
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'rolekit-topics-mutant-'));
  try {
    const mutantTool = path.join(dir, 'select-topics-no-net-guard.js');
    fs.writeFileSync(mutantTool, mutated);
    const normal = runTool(extended, 'network-normal', { count: 20 });
    assert.ok(!normal.json.topics.some((t) => t.task_id === TASKS.network));
    const mutant = runTool(extended, 'network-mutant', { count: 20, tool: mutantTool });
    assert.ok(mutant.json.topics.some((t) => t.task_id === TASKS.network));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
