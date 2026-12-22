'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const crypto = require('crypto');

const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const tmpDir = (prefix = 'rkab-') => {
  const base = os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, prefix));
};
const rm = (d) => fs.rmSync(d, { recursive: true, force: true });

const GIT_ENV = {
  GIT_AUTHOR_NAME: 'rkab-test',
  GIT_AUTHOR_EMAIL: ['rkab-test', 'x.invalid'].join('@'),
  GIT_COMMITTER_NAME: 'rkab-test',
  GIT_COMMITTER_EMAIL: ['rkab-test', 'x.invalid'].join('@'),
};

const FAKE_DISPATCH = `#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const crypto = require('crypto');
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const args = process.argv.slice(2);
const opt = {};
for (let i = 0; i < args.length; i += 1) {
  const a = args[i];
  if (a === '--no-verify-tip') { opt[a] = true; continue; }
  if (a.startsWith('--')) { opt[a] = args[i + 1]; i += 1; }
}
const cwd = process.cwd();
const promptFile = opt['--prompt-file'];
const prompt = fs.readFileSync(promptFile, 'utf8');
const promptSha = sha(Buffer.from(prompt));
const m = prompt.match(/^topic_id:\\s*(\\S+)/m);
const topic = m ? m[1] : 'unknown';
const rk = opt['--role-kit'] || null;
let group = 'none';
if (rk) {
  if (rk === process.env.FAKE_KIT_DIR) group = 'kit';
  else if (rk === process.env.FAKE_PLACEBO_DIR) group = 'placebo';
  else group = 'other';
}
const logFile = process.env.FAKE_DISPATCH_LOG;
if (logFile) fs.appendFileSync(logFile, JSON.stringify({ argv: args, cwd, prompt_sha: promptSha, topic, group, role_kit_arg: rk }) + '\\n');
let scenario = {};
if (process.env.FAKE_DISPATCH_SCENARIO) {
  try {
    const doc = JSON.parse(fs.readFileSync(process.env.FAKE_DISPATCH_SCENARIO, 'utf8'));
    const cells = doc.cells || {};
    scenario = cells[topic + '|' + group] || cells[topic] || cells['*'] || doc.default || {};
  } catch (e) { scenario = {}; }
}
const status = scenario.status || 'committed';
const fix = scenario.fix !== undefined ? scenario.fix : true;
const corruptTests = scenario.corruptTests === true;
const timedOut = scenario.timedOut === true;
const noManifest = scenario.noManifest === true;
const usage = scenario.usage !== undefined ? scenario.usage : { input_tokens: 10, output_tokens: 5, total_tokens: 15 };
let commit = null;
if (status === 'committed') {
  fs.writeFileSync(path.join(cwd, 'app.js'), fix ? 'module.exports = () => 2;\\n' : 'module.exports = () => 0;\\n');
  if (corruptTests) fs.writeFileSync(path.join(cwd, 'test.js'), 'process.exit(0);\\n');
  const env = { ...process.env, GIT_AUTHOR_NAME: 'fake', GIT_AUTHOR_EMAIL: ['fake', 'x.invalid'].join('@'), GIT_COMMITTER_NAME: 'fake', GIT_COMMITTER_EMAIL: ['fake', 'x.invalid'].join('@') };
  cp.spawnSync('git', ['-C', cwd, 'add', '-A'], { env, stdio: 'ignore' });
  const c = cp.spawnSync('git', ['-C', cwd, '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', 'commit', '-m', 'engine'], { env, encoding: 'utf8' });
  if (c.status === 0) {
    const r = cp.spawnSync('git', ['-C', cwd, 'rev-parse', 'HEAD'], { env, encoding: 'utf8' });
    if (r.status === 0) commit = r.stdout.trim();
  }
}
const runId = 'fake-' + process.pid + '-' + Date.now() + '-' + Math.floor(Math.random() * 1e9).toString(16);
const manifest = {
  schema: 1,
  run_id: runId,
  role: 'implementer',
  runner: opt['--runner'] || null,
  model: opt['--model'] || null,
  branch: opt['--branch'] || null,
  base: opt['--base'] || null,
  final_status: status,
  usage: usage === null ? null : usage,
  timed_out: timedOut,
  error: scenario.error !== undefined ? scenario.error : null,
};
if (rk) {
  const kitMode = scenario.kit || 'normal';
  if (kitMode !== 'missing') {
    const roleSha = kitMode === 'mismatch' ? '0'.repeat(64) : sha(fs.readFileSync(path.join(rk, 'role.md')));
    manifest.role_kit = { path: rk, role_md_sha256: roleSha, tools_sha256: sha(fs.readFileSync(path.join(rk, 'tools'))), tools: fs.readFileSync(path.join(rk, 'tools'), 'utf8').trim(), plugin: false };
  }
}
const runsDir = process.env.AUTOPILOT_DISPATCH_RUNS_DIR;
if (runsDir && !noManifest) {
  fs.mkdirSync(runsDir, { recursive: true });
  const safe = runId.replace(/[^A-Za-z0-9._-]/g, '-');
  fs.writeFileSync(path.join(runsDir, safe + '.manifest.json'), JSON.stringify(manifest) + '\\n');
}
const result = {
  status,
  runner: opt['--runner'] || null,
  model: opt['--model'] || null,
  branch: opt['--branch'] || null,
  base: opt['--base'] || null,
  commit,
  run_id: runId,
  usage: usage === null ? null : usage,
  timed_out: timedOut,
  error: scenario.error !== undefined ? scenario.error : null,
};
process.stdout.write(JSON.stringify(result) + '\\n');
if (scenario.stderr) process.stderr.write(String(scenario.stderr) + '\\n');
process.exit(status === 'committed' ? 0 : 1);
`;

const FAKE_BWRAP = `#!/usr/bin/env node
'use strict';
const fs = require('fs');
const cp = require('child_process');
const args = process.argv.slice(2);
const log = process.env.FAKE_BWRAP_LOG;
if (log) fs.appendFileSync(log, JSON.stringify(args) + '\\n');
const take = new Set(['--ro-bind', '--bind', '--dev', '--proc', '--ro-bind-try', '--bind-try']);
let chdir = null;
let cmd = null;
let clear = false;
const env = {};
for (let i = 0; i < args.length; i += 1) {
  const a = args[i];
  if (a === '--') { cmd = args.slice(i + 1); break; }
  if (a === '--clearenv') { clear = true; continue; }
  if (a === '--chdir') { chdir = args[i + 1]; i += 1; continue; }
  if (a === '--setenv') { const k = args[i + 1]; const v = args[i + 2]; env[k] = v; i += 2; continue; }
  if (take.has(a)) {
    i += 2;
    continue;
  }
}
if (!cmd || !cmd.length) process.exit(98);
const childEnv = clear ? { ...env } : { ...process.env, ...env };
const r = cp.spawnSync(cmd[0], cmd.slice(1), { cwd: chdir || process.cwd(), env: childEnv, stdio: 'inherit' });
process.exit(r.status === null ? 1 : r.status);
`;

function writeExec(file, content) {
  fs.writeFileSync(file, content, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
}

function git(args, cwd) {
  const r = cp.spawnSync('git', ['-C', cwd, '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], {
    env: { ...process.env, ...GIT_ENV }, encoding: 'utf8',
  });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function makeRepo(dir, opts = {}) {
  fs.mkdirSync(dir, { recursive: true });
  git(['init', '-q', '-b', 'main'], dir);
  fs.writeFileSync(path.join(dir, 'app.js'), 'module.exports = () => 1;\n');
  fs.writeFileSync(path.join(dir, 'test.js'), "const assert = require('assert');\nconst value = require('./app.js');\nassert.strictEqual(value(), 2);\nconsole.log('ok');\n");
  git(['add', '-A'], dir);
  git(['commit', '-q', '-m', 'base'], dir);
  const baseSha = git(['rev-parse', 'HEAD'], dir);
  fs.writeFileSync(path.join(dir, 'app.js'), 'module.exports = () => 2;\n');
  if (opts.solutionTest) fs.writeFileSync(path.join(dir, 'test.js'), opts.solutionTest);
  git(['add', '-A'], dir);
  git(['commit', '-q', '-m', 'solution'], dir);
  const solutionSha = git(['rev-parse', 'HEAD'], dir);
  return { baseSha, solutionSha };
}

function makeKit(dir, text) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'role.md'), text);
  fs.writeFileSync(path.join(dir, 'tools'), 'Read\n');
  return sha256(fs.readFileSync(path.join(dir, 'role.md')));
}

function makeFixture(opts = {}) {
  const root = tmpDir('rkab-');
  const repoDir = path.join(root, 'repo');
  const repoInfo = makeRepo(repoDir, opts);
  const briefsDir = path.join(root, 'briefs');
  fs.mkdirSync(briefsDir, { recursive: true });
  const kitDir = path.join(root, 'kit');
  const placeboDir = path.join(root, 'placebo');
  const kitRoleSha = makeKit(kitDir, 'A9: test kit role card\n');
  const placeboSha = makeKit(placeboDir, 'A9: test placebo role card\n');
  const dispatch = path.join(root, 'dispatch.js');
  const bwrap = path.join(root, 'fake-bwrap.js');
  writeExec(dispatch, FAKE_DISPATCH);
  writeExec(bwrap, FAKE_BWRAP);
  const topicIds = opts.topicIds || ['t1', 't2', 't3'];
  const topics = [];
  for (const id of topicIds) {
    const briefRel = `${id}.md`;
    const briefPath = path.join(briefsDir, briefRel);
    const text = `topic_id: ${id}\nFix the bug in the repo.\n`;
    fs.writeFileSync(briefPath, text);
    topics.push({
      id,
      task_id: `${id}-task`,
      repo: 'r',
      base_sha: repoInfo.baseSha,
      solution_sha: repoInfo.solutionSha,
      test_files: ['test.js'],
      acceptance: ['node test.js'],
      brief: briefRel,
      brief_sha256: sha256(Buffer.from(text)),
    });
  }
  const topicsFile = path.join(root, 'topics.json');
  fs.writeFileSync(topicsFile, JSON.stringify({ topics }, null, 2));
  const scenarioFile = path.join(root, 'scenario.json');
  fs.writeFileSync(scenarioFile, JSON.stringify({ cells: {}, default: {} }));
  const logFile = path.join(root, 'dispatch.jsonl');
  const bwrapLog = path.join(root, 'bwrap.jsonl');
  const env = {
    ...process.env,
    FAKE_DISPATCH_LOG: logFile,
    FAKE_BWRAP_LOG: bwrapLog,
    FAKE_DISPATCH_SCENARIO: scenarioFile,
    FAKE_KIT_DIR: kitDir,
    FAKE_PLACEBO_DIR: placeboDir,
    ROLEKIT_AB_BWRAP: bwrap,
  };
  return {
    root, repoDir, repoInfo, briefsDir, kitDir, placeboDir, kitRoleSha, placeboSha,
    dispatch, bwrap, topicsFile, scenarioFile, logFile, bwrapLog, env, topics, topicIds,
    out: path.join(root, 'out'),
    setScenario(scenario) { fs.writeFileSync(scenarioFile, JSON.stringify(scenario, null, 2)); },
    readDispatchLog() {
      if (!fs.existsSync(logFile)) return [];
      return fs.readFileSync(logFile, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
    },
    readBwrapLog() {
      if (!fs.existsSync(bwrapLog)) return [];
      return fs.readFileSync(bwrapLog, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
    },
    readCells() {
      const dir = path.join(this.out, 'cells');
      if (!fs.existsSync(dir)) return [];
      return fs.readdirSync(dir).filter((n) => n.endsWith('.json') && !n.startsWith('.')).sort()
        .map((n) => ({ file: n, ...JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')) }));
    },
    opts(extra = {}) {
      return {
        topics: topicsFile,
        repos: { r: repoDir },
        briefs: briefsDir,
        dispatch,
        model: 'qwen4-a3b',
        runner: 'local',
        kit: kitDir,
        placebo: placeboDir,
        reps: 2,
        parallel: 1,
        out: this.out,
        ...extra,
      };
    },
  };
}

function writeCell(out, rec) {
  const dir = path.join(out, 'cells');
  fs.mkdirSync(dir, { recursive: true });
  const attempt = rec.attempt === undefined ? 1 : rec.attempt;
  const name = `${String(rec.cell_id).replace(/[^A-Za-z0-9._-]/g, '_')}.a${attempt}.json`;
  fs.writeFileSync(path.join(dir, name), JSON.stringify(rec, null, 2));
}

module.exports = { sha256, tmpDir, rm, makeFixture, makeRepo, makeKit, writeCell, writeExec };
