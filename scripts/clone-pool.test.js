'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clone-pool-test-'));
  const query = path.join(dir, 'root-query.js');
  fs.writeFileSync(query, `#!/usr/bin/env node
const fs = require('fs');
for (const p of fs.readFileSync(0, 'utf8').split('\\0').filter(Boolean)) console.log(JSON.stringify({v: 1, path: p, state: 'clear'}));
`, { mode: 0o755 });
  fs.mkdirSync(path.join(dir, '.autopilot'));
  fs.writeFileSync(path.join(dir, '.autopilot', 'config.json'), JSON.stringify({ safe_delete: { root_query_command: query } }));
  return dir;
}

function fixture() {
  const dir = sandbox();
  const env = { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
  const git = (...args) => { const r = spawnSync('git', args, { cwd: dir, env, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  git('init', '--bare', 'remote.git');
  git('init', '-b', 'develop', 'source');
  fs.writeFileSync(path.join(dir, 'source', 'a'), 'initial');
  git('-C', 'source', 'add', 'a');
  git('-C', 'source', 'commit', '-m', 'initial');
  git('-C', 'source', 'push', path.join(dir, 'remote.git'), 'develop');
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ pools: { job: { root: dir, size: 1, source: path.join(dir, 'remote.git'), trunk: 'origin/develop' } } }));
  const acquire = (extraEnv = {}) => spawnSync(process.execPath, [path.join(__dirname, 'clone-pool.js'), 'acquire', '--config', config, '--name', 'job', '--', process.execPath, '-e', ''], { cwd: dir, env: { ...env, ...extraEnv }, encoding: 'utf8' });
  assert.equal(acquire().status, 0);
  return { dir, env, git, acquire, clone: path.join(dir, 'job-1'), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function mutantScript(f, replacements) {
  let source = fs.readFileSync(path.join(__dirname, 'clone-pool.js'), 'utf8');
  for (const [before, after] of replacements) {
    assert.ok(source.includes(before), `mutation anchor missing: ${before}`);
    source = source.replaceAll(before, after);
  }
  const script = path.join(f.dir, 'mutant.js');
  fs.writeFileSync(script, source);
  const link = path.join(f.dir, 'lib');
  if (!fs.existsSync(link)) fs.symlinkSync(path.join(__dirname, 'lib'), link, 'dir');
  return script;
}

function mutant(f, replacements, extraEnv = {}, code = '') {
  return spawnSync(process.execPath, [mutantScript(f, replacements), 'acquire', '--config', path.join(f.dir, 'config.json'), '--name', 'job', '--', process.execPath, '-e', code], { cwd: f.dir, env: { ...f.env, ...extraEnv }, encoding: 'utf8' });
}

const bypassReasons = ["if (reasons.length) return reasons.join(',');", "if (false) return reasons.join(',');"];
const bypassTips = ["if (!tip || !remoteTargets.some((target) => git(dir, ['merge-base', '--is-ancestor', tip, target]).status === 0)) return 'unmerged';", "if (false) return 'unmerged';"];
const bypassStash = ["if (stash.status !== 0 || stash.stdout.trim()) return 'stash';", "if (false) return 'stash';"];

for (const branch of ['current', 'other']) {
  test(`negative control: removing commit checks reuses unpublished ${branch} branch`, () => {
    const f = fixture();
    try {
      f.git('-C', f.clone, 'checkout', '-b', 'private');
      fs.writeFileSync(path.join(f.clone, 'a'), 'private');
      f.git('-C', f.clone, 'commit', '-am', 'private');
      if (branch === 'other') f.git('-C', f.clone, 'checkout', '--detach', 'origin/develop');
      const result = mutant(f, [bypassReasons, bypassTips]);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, 'clone-pool.log'), 'utf8').trim().split('\n')[1]).action, 'reused');
    } finally { f.cleanup(); }
  });
}

for (const kind of ['modified', 'untracked', 'stash']) {
  test(`negative control: removing ${kind} protection causes reuse`, () => {
    const f = fixture();
    try {
      fs.writeFileSync(path.join(f.clone, kind === 'untracked' ? 'private' : 'a'), 'protected');
      if (kind === 'stash') f.git('-C', f.clone, 'stash', 'push');
      const result = mutant(f, [bypassReasons, bypassStash]);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, 'clone-pool.log'), 'utf8').trim().split('\n')[1]).action, 'reused');
    } finally { f.cleanup(); }
  });
}

test('ignored non-build file prevents reuse, with a negative control', () => {
  const f = fixture();
  try {
    fs.appendFileSync(path.join(f.clone, '.git', 'info', 'exclude'), '\n/private-ignored\n');
    const file = path.join(f.clone, 'private-ignored');
    fs.writeFileSync(file, Buffer.from([1, 0, 255]));
    const result = f.acquire();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /跳過 1：.*dirty_ignored/);
    assert.deepEqual(fs.readFileSync(file), Buffer.from([1, 0, 255]));
    const unsafe = mutant(f, [bypassReasons]);
    assert.equal(unsafe.status, 0, unsafe.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, 'clone-pool.log'), 'utf8').trim().split('\n').at(-1)).action, 'reused');
  } finally { f.cleanup(); }
});

test('process scan failure keeps the existing slot', () => {
  const f = fixture();
  try {
    const preload = path.join(f.dir, 'proc-error.cjs');
    fs.writeFileSync(preload, "const fs = require('fs'); const old = fs.readdirSync; fs.readdirSync = function(p, ...a) { if (p === '/proc') { const e = new Error('injected'); e.code = 'EACCES'; throw e; } return old.call(this, p, ...a); };\n");
    const result = f.acquire({ NODE_OPTIONS: `--require=${preload}` });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /跳過 1：.*use_unknown/);
    const unsafe = mutant(f, [bypassReasons], { NODE_OPTIONS: `--require=${preload}` });
    assert.equal(unsafe.status, 0, unsafe.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, 'clone-pool.log'), 'utf8').trim().split('\n').at(-1)).action, 'reused', unsafe.stderr);
  } finally { f.cleanup(); }
});

test('another process with cwd in slot prevents reuse', async () => {
  const f = fixture();
  let child;
  try {
    const ready = path.join(f.dir, 'ready');
    child = spawn(process.execPath, ['-e', 'require("fs").writeFileSync(process.argv[1], "ok"); setInterval(() => {}, 1000)', ready], { cwd: f.clone, env: f.env });
    for (let n = 0; n < 100 && !fs.existsSync(ready); n++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(fs.existsSync(ready));
    const result = f.acquire();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /跳過 1：.*in_use/);
    const unsafe = mutant(f, [bypassReasons]);
    assert.equal(unsafe.status, 0, unsafe.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, 'clone-pool.log'), 'utf8').trim().split('\n').at(-1)).action, 'reused');
  } finally {
    if (child) { child.kill('SIGTERM'); await new Promise((resolve) => child.once('exit', resolve)); }
    f.cleanup();
  }
});

test('a held lock prevents reuse', async () => {
  const f = fixture();
  let child;
  try {
    const ready = path.join(f.dir, 'lock-ready');
    child = spawn('flock', ['-F', '-n', path.join(f.clone, '.autopilot-worktree.lock'), process.execPath, '-e', 'require("fs").writeFileSync(process.argv[1], "ok"); setInterval(() => {}, 1000)', ready], { cwd: f.dir, env: f.env });
    for (let n = 0; n < 100 && !fs.existsSync(ready); n++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(fs.existsSync(ready));
    const result = f.acquire();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /跳過 1：lock unavailable/);
    const unsafe = mutant(f, [bypassReasons, ["if (result.status !== 0) { fs.closeSync(fd); return null; }", "if (false) { fs.closeSync(fd); return null; }"]]);
    assert.equal(unsafe.status, 0, unsafe.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, 'clone-pool.log'), 'utf8').trim().split('\n').at(-1)).action, 'reused');
  } finally {
    if (child) { child.kill('SIGTERM'); await new Promise((resolve) => child.once('exit', resolve)); }
    f.cleanup();
  }
});

test('two concurrent jobs receive different slots', async () => {
  const f = fixture();
  const children = [];
  try {
    const config = path.join(f.dir, 'config.json');
    const doc = JSON.parse(fs.readFileSync(config)); doc.pools.job.size = 2; fs.writeFileSync(config, JSON.stringify(doc));
    for (let i = 0; i < 2; i++) {
      const ready = path.join(f.dir, `ready-${i}`);
      const code = 'require("fs").writeFileSync(process.argv[1], process.env.CLONE); setInterval(() => {}, 1000)';
      const child = spawn(process.execPath, [path.join(__dirname, 'clone-pool.js'), 'acquire', '--config', config, '--name', 'job', '--', process.execPath, '-e', code, ready], { cwd: f.dir, env: f.env, stdio: 'ignore' });
      children.push(child);
      for (let n = 0; n < 200 && !fs.existsSync(ready); n++) await new Promise((resolve) => setTimeout(resolve, 20));
      assert.ok(fs.existsSync(ready));
    }
    assert.notEqual(fs.readFileSync(path.join(f.dir, 'ready-0'), 'utf8'), fs.readFileSync(path.join(f.dir, 'ready-1'), 'utf8'));
    const unsafe = mutant(f, [bypassReasons, ["if (result.status !== 0) { fs.closeSync(fd); return null; }", "if (false) { fs.closeSync(fd); return null; }"]]);
    assert.equal(unsafe.status, 0, unsafe.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, 'clone-pool.log'), 'utf8').trim().split('\n').at(-1)).action, 'reused');
  } finally {
    await Promise.all(children.map((child) => new Promise((resolve) => { child.once('exit', resolve); child.kill('SIGTERM'); })));
    f.cleanup();
  }
});

test('lock remains held during job and is released on SIGTERM', async () => {
  const f = fixture();
  let child;
  try {
    const ready = path.join(f.dir, 'term-ready');
    const code = 'require("fs").writeFileSync(process.argv[1], "ok"); setInterval(() => {}, 1000)';
    child = spawn(process.execPath, [path.join(__dirname, 'clone-pool.js'), 'acquire', '--config', path.join(f.dir, 'config.json'), '--name', 'job', '--', process.execPath, '-e', code, ready], { cwd: f.dir, env: f.env, stdio: 'ignore' });
    for (let n = 0; n < 200 && !fs.existsSync(ready); n++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(fs.existsSync(ready));
    const lockfile = path.join(f.clone, '.autopilot-worktree.lock');
    assert.notEqual(spawnSync('flock', ['-n', lockfile, 'true']).status, 0);
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    assert.equal(await exited, 143);
    child = null;
    assert.equal(spawnSync('flock', ['-n', lockfile, 'true']).status, 0);
    const script = mutantScript(f, [["const result = await runJob(dir, job);", "fs.closeSync(held.fd); const result = await runJob(dir, job);"]]);
    fs.unlinkSync(ready);
    child = spawn(process.execPath, [script, 'acquire', '--config', path.join(f.dir, 'config.json'), '--name', 'job', '--', process.execPath, '-e', code, ready], { cwd: f.dir, env: f.env, stdio: 'ignore' });
    for (let n = 0; n < 200 && !fs.existsSync(ready); n++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(fs.existsSync(ready));
    assert.equal(spawnSync('flock', ['-n', lockfile, 'true']).status, 0, 'mutant releases lock before job ends');
    const mutantExit = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM'); await mutantExit; child = null;
  } finally { if (child) child.kill('SIGTERM'); f.cleanup(); }
});

test('replacement after locking is detected', () => {
  const f = fixture();
  try {
    const preload = path.join(f.dir, 'replace.cjs');
    fs.writeFileSync(preload, `const cp = require('child_process'), fs = require('fs'); const old = cp.spawnSync; let swapped = false; cp.spawnSync = function(cmd, args, opts) { const r = old.call(this, cmd, args, opts); if (!swapped && cmd === 'git' && args.includes('fetch') && args.includes(${JSON.stringify(f.clone)})) { swapped = true; fs.renameSync(${JSON.stringify(f.clone)}, ${JSON.stringify(f.clone + '-original')}); fs.mkdirSync(${JSON.stringify(f.clone)}); fs.writeFileSync(${JSON.stringify(path.join(f.clone, '.autopilot-worktree.lock'))}, ''); } return r; };`);
    const result = f.acquire({ NODE_OPTIONS: `--require=${preload}` });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /跳過 1：identity changed/);
    assert.equal(fs.readFileSync(path.join(f.clone + '-original', 'a'), 'utf8'), 'initial');
  } finally { f.cleanup(); }
});

test('negative control: removing inode checks accepts replacement', () => {
  const f = fixture();
  try {
    const alt = path.join(f.dir, 'alternate');
    fs.cpSync(f.clone, alt, { recursive: true });
    const preload = path.join(f.dir, 'replace.cjs');
    fs.writeFileSync(preload, `const cp = require('child_process'), fs = require('fs'); const old = cp.spawnSync; let swapped = false; cp.spawnSync = function(cmd, args, opts) { const r = old.call(this, cmd, args, opts); if (!swapped && cmd === 'git' && args.includes('fetch') && args.includes(${JSON.stringify(f.clone)})) { swapped = true; fs.renameSync(${JSON.stringify(f.clone)}, ${JSON.stringify(f.clone + '-original')}); fs.renameSync(${JSON.stringify(alt)}, ${JSON.stringify(f.clone)}); } return r; };`);
    const unsafe = mutant(f, [bypassReasons, ["if (!sameIdentity(dir, held)) return 'identity changed';", "if (false) return 'identity changed';"], ["if (reason || !sameIdentity(dir, held))", "if (reason)"]], { NODE_OPTIONS: `--require=${preload}` });
    assert.equal(unsafe.status, 0, unsafe.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, 'clone-pool.log'), 'utf8').trim().split('\n').at(-1)).action, 'reused');
  } finally { f.cleanup(); }
});

test('fetch failure keeps slot and uses overflow', () => {
  const f = fixture();
  try {
    f.git('-C', f.clone, 'remote', 'set-url', 'origin', path.join(f.dir, 'missing.git'));
    const old = f.git('-C', f.clone, 'rev-parse', 'HEAD');
    const result = f.acquire();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /跳過 1：fetch failed/);
    assert.equal(f.git('-C', f.clone, 'rev-parse', 'HEAD'), old);
    const unsafe = mutant(f, [bypassReasons, ["if (git(dir, ['fetch', '--prune', 'origin']).status !== 0) return 'fetch failed';", "git(dir, ['fetch', '--prune', 'origin']);"], ["if (remote.status !== 0 || remote.stdout.trim() !== `${trunk.stdout.trim()}\\trefs/heads/${branch}`) return null;", "if (false) return null;"], ["const remoteTargets = remoteHeadTargets(dir);", "const remoteTargets = [trunk];"]]);
    assert.equal(unsafe.status, 0, unsafe.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, 'clone-pool.log'), 'utf8').trim().split('\n').at(-1)).action, 'reused', unsafe.stderr);
  } finally { f.cleanup(); }
});

test('configuration size takes effect on next acquisition', () => {
  const f = fixture();
  try {
    fs.writeFileSync(path.join(f.clone, 'a'), 'dirty');
    const config = path.join(f.dir, 'config.json');
    const doc = JSON.parse(fs.readFileSync(config)); doc.pools.job.size = 2; fs.writeFileSync(config, JSON.stringify(doc));
    const result = f.acquire();
    assert.equal(result.status, 0, result.stderr);
    const row = JSON.parse(fs.readFileSync(path.join(f.dir, 'clone-pool.log'), 'utf8').trim().split('\n')[1]);
    assert.equal(row.action, 'created'); assert.equal(row.sequence, 2);
    const unsafe = mutant(f, [["i <= pool.size", "i <= Math.min(pool.size, 1)"]]);
    assert.equal(unsafe.status, 0, unsafe.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, 'clone-pool.log'), 'utf8').trim().split('\n').at(-1)).action, 'overflow');
  } finally { f.cleanup(); }
});

test('configured custom trunk is reused and retains its own safety checks', () => {
  const f = fixture();
  try {
    f.git('-C', 'source', 'checkout', '-b', 'release');
    fs.writeFileSync(path.join(f.dir, 'source', 'a'), 'release');
    f.git('-C', 'source', 'commit', '-am', 'release');
    f.git('-C', 'source', 'push', path.join(f.dir, 'remote.git'), 'release');
    f.git('-C', f.clone, 'fetch', 'origin');
    f.git('-C', f.clone, 'checkout', '--detach', 'origin/release');
    const config = path.join(f.dir, 'config.json');
    const doc = JSON.parse(fs.readFileSync(config)); doc.pools.job.trunk = 'origin/release'; fs.writeFileSync(config, JSON.stringify(doc));
    const legacy = mutant(f, [["ctx.remoteCache.set(path.resolve(dir), { ok: true, targets: remoteTargets, partialUnknown: false, reason: null });", "// omitted custom trunk cache"]]);
    assert.equal(legacy.status, 0, legacy.stderr);
    assert.match(legacy.stderr, /跳過 1：.*not_merged/);
    const good = f.acquire();
    assert.equal(good.status, 0, good.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, 'clone-pool.log'), 'utf8').trim().split('\n').at(-1)).action, 'reused');
    f.git('-C', f.clone, 'checkout', '-b', 'private');
    fs.writeFileSync(path.join(f.clone, 'a'), 'unpublished');
    f.git('-C', f.clone, 'commit', '-am', 'private');
    const privateSha = f.git('-C', f.clone, 'rev-parse', 'HEAD');
    const blocked = f.acquire();
    assert.equal(blocked.status, 0, blocked.stderr);
    assert.match(blocked.stderr, /跳過 1：/);
    assert.equal(f.git('-C', f.clone, 'rev-parse', 'private'), privateSha);
    const unsafe = mutant(f, [bypassReasons, bypassTips]);
    assert.equal(unsafe.status, 0, unsafe.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, 'clone-pool.log'), 'utf8').trim().split('\n').at(-1)).action, 'reused');
  } finally { f.cleanup(); }
});

test('shallow clone is skipped, and bypassing the shallow check would reuse it', () => {
  const f = fixture();
  try {
    f.git('-C', f.clone, 'fetch', '--depth=1', 'origin', 'develop');
    assert.equal(f.git('-C', f.clone, 'rev-parse', '--is-shallow-repository'), 'true');
    const result = f.acquire();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /跳過 1：refs unknown/);
    const unsafe = mutant(f, [["shallow.status !== 0 || shallow.stdout.trim() !== 'false' || ", ""]]);
    assert.equal(unsafe.status, 0, unsafe.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, 'clone-pool.log'), 'utf8').trim().split('\n').at(-1)).action, 'reused');
  } finally { f.cleanup(); }
});

test('a local branch cannot be used as the remote trunk', () => {
  const f = fixture();
  try {
    f.git('-C', f.clone, 'checkout', '-b', 'private');
    fs.writeFileSync(path.join(f.clone, 'a'), 'unpublished');
    f.git('-C', f.clone, 'commit', '-am', 'private');
    const sha = f.git('-C', f.clone, 'rev-parse', 'private');
    const config = path.join(f.dir, 'config.json');
    const doc = JSON.parse(fs.readFileSync(config)); doc.pools.job.trunk = 'private'; fs.writeFileSync(config, JSON.stringify(doc));
    const result = f.acquire();
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /跳過 1：refs unknown/);
    assert.equal(f.git('-C', f.clone, 'rev-parse', 'private'), sha);
    const unsafe = mutant(f, [[" || remoteRef.status !== 0 || !remoteRef.stdout.startsWith('refs/remotes/origin/')", ""], ["if (remote.status !== 0 || remote.stdout.trim() !== `${trunk.stdout.trim()}\\trefs/heads/${branch}`) return null;", "if (false) return null;"], ["targets: remoteTargets", "targets: [trunk]"], bypassTips]);
    assert.equal(unsafe.status, 0, unsafe.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, 'clone-pool.log'), 'utf8').trim().split('\n').at(-1)).action, 'reused');
  } finally { f.cleanup(); }
});

test('a new clone refuses a raw commit as its configured trunk', () => {
  const f = fixture();
  try {
    const sha = f.git('-C', f.clone, 'rev-parse', 'HEAD');
    const config = path.join(f.dir, 'config.json');
    const doc = JSON.parse(fs.readFileSync(config));
    doc.pools.job.root = path.join(f.dir, 'new-root'); doc.pools.job.trunk = sha;
    fs.writeFileSync(config, JSON.stringify(doc));
    const result = f.acquire();
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /跳過 1：refs unknown/);
    const unsafe = mutant(f, [[" || remoteRef.status !== 0 || !remoteRef.stdout.startsWith('refs/remotes/origin/')", ""], ["if (remote.status !== 0 || remote.stdout.trim() !== `${trunk.stdout.trim()}\\trefs/heads/${branch}`) return null;", "if (false) return null;"]]);
    assert.equal(unsafe.status, 0, unsafe.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(doc.pools.job.root, 'clone-pool.log'), 'utf8').trim().split('\n').at(-1)).action, 'overflow');
  } finally { f.cleanup(); }
});

test('incomplete slot is skipped even if it contains a git repository', () => {
  const f = fixture();
  try {
    fs.unlinkSync(path.join(f.clone, '.git', 'autopilot-clone-pool-ready'));
    const result = f.acquire();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /跳過 1：incomplete/);
    const unsafe = mutant(f, [["if (!fs.existsSync(path.join(dir, '.git', 'autopilot-clone-pool-ready'))) return 'incomplete';", "if (false) return 'incomplete';"]]);
    assert.equal(unsafe.status, 0, unsafe.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, 'clone-pool.log'), 'utf8').trim().split('\n').at(-1)).action, 'reused');
  } finally { f.cleanup(); }
});

test('slot inspection I/O error skips the slot and proceeds to overflow', () => {
  const f = fixture();
  try {
    const preload = path.join(f.dir, 'io-error.cjs');
    const target = path.join(f.clone, '.git', 'info', 'exclude');
    fs.writeFileSync(preload, `const fs = require('fs'); const old = fs.readFileSync; fs.readFileSync = function(p, ...a) { if (p === ${JSON.stringify(target)}) { const e = new Error('injected'); e.code = 'EACCES'; throw e; } return old.call(this, p, ...a); };`);
    const result = f.acquire({ NODE_OPTIONS: `--require=${preload}` });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /跳過 1：inspection failed: EACCES/);
    const unsafe = mutant(f, [["try { reason = fresh ? create(dir, pool, held) : reusable(dir, pool, held); }\n      catch (error) { reason = `inspection failed: ${error.code || error.message}`; }", "reason = fresh ? create(dir, pool, held) : reusable(dir, pool, held);"]], { NODE_OPTIONS: `--require=${preload}` });
    assert.equal(unsafe.status, 2, unsafe.stderr);
  } finally { f.cleanup(); }
});

test('slot mkdir error skips the slot and proceeds to overflow', () => {
  const f = fixture();
  try {
    const preload = path.join(f.dir, 'mkdir-error.cjs');
    fs.writeFileSync(preload, `const fs = require('fs'); const old = fs.mkdirSync; fs.mkdirSync = function(p, ...a) { if (p === ${JSON.stringify(f.clone)}) { const e = new Error('injected'); e.code = 'EACCES'; throw e; } return old.call(this, p, ...a); };`);
    const result = f.acquire({ NODE_OPTIONS: `--require=${preload}` });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /跳過 1：mkdir failed: EACCES/);
    const unsafe = mutant(f, [["if (error.code !== 'EEXIST') { const reason = `mkdir failed: ${error.code || error.message}`; skipped.push({ sequence: i, reason }); console.error(`跳過 ${i}：${reason}`); continue; }", "if (error.code !== 'EEXIST') throw error;"]], { NODE_OPTIONS: `--require=${preload}` });
    assert.equal(unsafe.status, 2, unsafe.stderr);
  } finally { f.cleanup(); }
});

test('failed overflow is logged without deleting the incomplete slot', () => {
  const f = fixture();
  try {
    fs.writeFileSync(path.join(f.clone, 'a'), 'dirty');
    const config = path.join(f.dir, 'config.json');
    const doc = JSON.parse(fs.readFileSync(config)); doc.pools.job.source = path.join(f.dir, 'missing'); fs.writeFileSync(config, JSON.stringify(doc));
    const result = f.acquire();
    assert.equal(result.status, 2);
    const row = JSON.parse(fs.readFileSync(path.join(f.dir, 'clone-pool.log'), 'utf8').trim().split('\n').at(-1));
    assert.equal(row.action, 'overflow'); assert.match(row.error, /fetch failed/); assert.ok(row.skipped.length);
    assert.ok(fs.readdirSync(f.dir).some((name) => name.startsWith('job-x-')));
  } finally { f.cleanup(); }
});

test('log write failure does not replace the job exit status', () => {
  const f = fixture();
  try {
    const preload = path.join(f.dir, 'log-error.cjs');
    const target = path.join(f.dir, 'clone-pool.log');
    fs.writeFileSync(preload, `const fs = require('fs'); const old = fs.appendFileSync; fs.appendFileSync = function(p, ...a) { if (p === ${JSON.stringify(target)}) { const e = new Error('injected'); e.code = 'EACCES'; throw e; } return old.call(this, p, ...a); };`);
    const result = spawnSync(process.execPath, [path.join(__dirname, 'clone-pool.js'), 'acquire', '--config', path.join(f.dir, 'config.json'), '--name', 'job', '--', process.execPath, '-e', 'process.exit(7)'], { cwd: f.dir, env: { ...f.env, NODE_OPTIONS: `--require=${preload}` }, encoding: 'utf8' });
    assert.equal(result.status, 7, result.stderr);
    assert.match(result.stderr, /clone-pool log:/);
  } finally { f.cleanup(); }
});

test('missing pool setting exits 2 and identifies field', () => {
  const dir = sandbox();
  try {
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(file, JSON.stringify({ pools: { job: { root: dir, source: '/example', trunk: 'origin/develop' } } }));
    const result = spawnSync(process.execPath, [path.join(__dirname, 'clone-pool.js'), 'stats', '--config', file, '--name', 'job', '--hours', '24'], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir } });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /missing size/);
    const src = fs.readFileSync(path.join(__dirname, 'clone-pool.js'), 'utf8').replace("for (const key of ['root', 'size', 'source', 'trunk'])", "pool.size ||= 1; for (const key of ['root', 'size', 'source', 'trunk'])");
    const script = path.join(dir, 'mutant.js'); fs.writeFileSync(script, src); fs.symlinkSync(path.join(__dirname, 'lib'), path.join(dir, 'lib'), 'dir');
    const unsafe = spawnSync(process.execPath, [script, 'stats', '--config', file, '--name', 'job', '--hours', '24'], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir } });
    assert.equal(unsafe.status, 0, unsafe.stderr);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

for (const key of ['root', 'source', 'trunk']) {
  test(`missing ${key} exits 2, with a default-value negative control`, () => {
    const dir = sandbox();
    try {
      const pool = { root: dir, size: 1, source: '/example', trunk: 'origin/develop' };
      delete pool[key];
      const file = path.join(dir, 'config.json');
      fs.writeFileSync(file, JSON.stringify({ pools: { job: pool } }));
      const env = { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
      const args = ['stats', '--config', file, '--name', 'job', '--hours', '24'];
      const result = spawnSync(process.execPath, [path.join(__dirname, 'clone-pool.js'), ...args], { env, encoding: 'utf8' });
      assert.equal(result.status, 2); assert.match(result.stderr, new RegExp(`missing ${key}`));
      const defaultValue = key === 'root' ? dir : 'fake';
      const src = fs.readFileSync(path.join(__dirname, 'clone-pool.js'), 'utf8').replace("for (const key of ['root', 'size', 'source', 'trunk'])", `pool.${key} ||= ${JSON.stringify(defaultValue)}; for (const key of ['root', 'size', 'source', 'trunk'])`);
      const script = path.join(dir, 'mutant.js'); fs.writeFileSync(script, src); fs.symlinkSync(path.join(__dirname, 'lib'), path.join(dir, 'lib'), 'dir');
      const unsafe = spawnSync(process.execPath, [script, ...args], { env, encoding: 'utf8' });
      assert.equal(unsafe.status, 0, unsafe.stderr);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
}

test('stats counts recent pool records and reports disk use', () => {
  const dir = sandbox();
  try {
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(file, JSON.stringify({ pools: { job: { root: dir, size: 1, source: '/example', trunk: 'origin/develop' } } }));
    fs.mkdirSync(path.join(dir, 'job-1'));
    fs.writeFileSync(path.join(dir, 'clone-pool.log'), JSON.stringify({ time: new Date().toISOString(), pool: 'job', action: 'reused' }) + '\n');
    const result = spawnSync(process.execPath, [path.join(__dirname, 'clone-pool.js'), 'stats', '--config', file, '--name', 'job', '--hours', '24'], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir } });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /reused=1 created=0 overflow=0/);
    assert.match(result.stdout, /1 \d+\ntotal \d+/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('creates a locked pool clone and runs the command in it', () => {
  const dir = sandbox();
  const env = { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
  const run = (cmd, args) => { const r = spawnSync(cmd, args, { cwd: dir, env, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); };
  try {
    run('git', ['init', '--bare', 'remote.git']);
    run('git', ['init', '-b', 'develop', 'source']);
    fs.writeFileSync(path.join(dir, 'source', 'a'), 'a');
    run('git', ['-C', 'source', 'add', 'a']);
    run('git', ['-C', 'source', 'commit', '-m', 'initial']);
    run('git', ['-C', 'source', 'push', path.join(dir, 'remote.git'), 'develop']);
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(file, JSON.stringify({ pools: { job: { root: dir, size: 1, source: path.join(dir, 'remote.git'), trunk: 'origin/develop' } } }));
    const result = spawnSync(process.execPath, [path.join(__dirname, 'clone-pool.js'), 'acquire', '--config', file, '--name', 'job', '--', process.execPath, '-e', 'require("fs").writeFileSync(process.env.CLONE + "/output", "ok")'], { encoding: 'utf8', env });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.readFileSync(path.join(dir, 'job-1', 'output'), 'utf8'), 'ok');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'clone-pool.log'), 'utf8')).action, 'created');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('clean clone is reused at the latest remote commit', () => {
  const dir = sandbox();
  const preload = path.join(dir, 'unreadable.cjs');
  fs.writeFileSync(preload, `const safe = require(${JSON.stringify(path.join(__dirname, 'lib', 'safe-delete.js'))}); const original = safe.createContext; safe.createContext = (...args) => { const ctx = original(...args); ctx.procSnapshot = { unknown: false, processes: [{pid: process.pid, uids: {real: 0, eff: 0}, unreadable: true, paths: []}] }; return ctx; };`);
  const env = { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
  env.NODE_OPTIONS = `--require=${preload}`;
  const run = (cmd, args) => { const r = spawnSync(cmd, args, { cwd: dir, env, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  try {
    run('git', ['init', '--bare', 'remote.git']);
    run('git', ['init', '-b', 'develop', 'source']);
    fs.writeFileSync(path.join(dir, 'source', 'a'), 'a');
    run('git', ['-C', 'source', 'add', 'a']);
    run('git', ['-C', 'source', 'commit', '-m', 'initial']);
    run('git', ['-C', 'source', 'push', path.join(dir, 'remote.git'), 'develop']);
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(file, JSON.stringify({ pools: { job: { root: dir, size: 1, source: path.join(dir, 'remote.git'), trunk: 'origin/develop' } } }));
    const args = [path.join(__dirname, 'clone-pool.js'), 'acquire', '--config', file, '--name', 'job', '--', process.execPath, '-e', ''];
    run(process.execPath, args);
    fs.writeFileSync(path.join(dir, 'source', 'a'), 'new');
    run('git', ['-C', 'source', 'commit', '-am', 'new']);
    run('git', ['-C', 'source', 'push', path.join(dir, 'remote.git'), 'develop']);
    const expected = run('git', ['-C', 'source', 'rev-parse', 'HEAD']);
    const fake = { dir, env };
    const unsafe = mutant(fake, [["if (git(dir, ['checkout', '--detach', trunk]).status !== 0) return 'checkout failed';", "if (false) return 'checkout failed';"]]);
    assert.equal(unsafe.status, 0, unsafe.stderr);
    assert.notEqual(run('git', ['-C', 'job-1', 'rev-parse', 'HEAD']), expected);
    run(process.execPath, args);
    assert.equal(run('git', ['-C', 'job-1', 'rev-parse', 'HEAD']), expected);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'clone-pool.log'), 'utf8').trim().split('\n').at(-1)).action, 'reused');
    fs.writeFileSync(path.join(dir, 'root-query.js'), `#!/usr/bin/env node\nconst fs = require('fs'); for (const p of fs.readFileSync(0, 'utf8').split('\\0').filter(Boolean)) console.log(JSON.stringify({v:1,path:p,state:'in_use',users:[{pid:123,comm:'test'}]}));\n`, { mode: 0o755 });
    const blocked = spawnSync(process.execPath, args, { cwd: dir, env, encoding: 'utf8' });
    assert.equal(blocked.status, 0, blocked.stderr);
    assert.match(blocked.stderr, /in_use/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'clone-pool.log'), 'utf8').trim().split('\n').at(-1)).action, 'overflow');
    assert.equal(run('git', ['-C', 'job-1', 'rev-parse', 'HEAD']), expected);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('dirty slot remains untouched and overflow passes the command exit status', () => {
  const dir = sandbox();
  const env = { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
  const run = (cmd, args) => { const r = spawnSync(cmd, args, { cwd: dir, env, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); };
  try {
    run('git', ['init', '--bare', 'remote.git']);
    run('git', ['init', '-b', 'develop', 'source']);
    fs.writeFileSync(path.join(dir, 'source', 'a'), 'initial');
    run('git', ['-C', 'source', 'add', 'a']);
    run('git', ['-C', 'source', 'commit', '-m', 'initial']);
    run('git', ['-C', 'source', 'push', path.join(dir, 'remote.git'), 'develop']);
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(file, JSON.stringify({ pools: { job: { root: dir, size: 1, source: path.join(dir, 'remote.git'), trunk: 'origin/develop' } } }));
    const args = [path.join(__dirname, 'clone-pool.js'), 'acquire', '--config', file, '--name', 'job', '--', process.execPath, '-e'];
    run(process.execPath, [...args, '']);
    fs.writeFileSync(path.join(dir, 'job-1', 'a'), 'unchanged dirty bytes');
    const result = spawnSync(process.execPath, [...args, 'process.exit(7)'], { cwd: dir, env, encoding: 'utf8' });
    assert.equal(result.status, 7, result.stderr);
    assert.equal(fs.readFileSync(path.join(dir, 'job-1', 'a'), 'utf8'), 'unchanged dirty bytes');
    assert.match(result.stderr, /跳過 1：/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'clone-pool.log'), 'utf8').trim().split('\n')[1]).action, 'overflow');
    const overflow = fs.readdirSync(dir).find((entry) => entry.startsWith('job-x-'));
    assert.equal(spawnSync('flock', ['-n', path.join(dir, overflow, '.autopilot-worktree.lock'), 'true']).status, 0);
    const unsafe = mutant({ dir, env }, [["return result;", "return 0;"]], {}, 'process.exit(7)');
    assert.equal(unsafe.status, 0, unsafe.stderr);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

for (const branch of ['current', 'other']) {
  test(`unpublished commit on ${branch} branch is preserved`, () => {
    const f = fixture();
    try {
      f.git('-C', f.clone, 'checkout', '-b', 'local');
      fs.writeFileSync(path.join(f.clone, 'a'), 'private commit');
      f.git('-C', f.clone, 'commit', '-am', 'private');
      const sha = f.git('-C', f.clone, 'rev-parse', 'HEAD');
      if (branch === 'other') f.git('-C', f.clone, 'checkout', '--detach', 'origin/develop');
      const result = f.acquire();
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stderr, /跳過 1：/);
      assert.equal(f.git('-C', f.clone, 'rev-parse', 'local'), sha);
      assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, 'clone-pool.log'), 'utf8').trim().split('\n')[1]).action, 'overflow');
    } finally { f.cleanup(); }
  });
}

test('pushed but unmerged branch on a remote branch reuses the same slot', () => {
  const f = fixture();
  try {
    f.git('-C', f.clone, 'checkout', '-b', 'private');
    fs.writeFileSync(path.join(f.clone, 'a'), 'pushed');
    f.git('-C', f.clone, 'commit', '-am', 'pushed');
    const sha = f.git('-C', f.clone, 'rev-parse', 'HEAD');
    f.git('-C', f.clone, 'push', 'origin', 'private');
    const result = f.acquire();
    assert.equal(result.status, 0, result.stderr);
    const row = JSON.parse(fs.readFileSync(path.join(f.dir, 'clone-pool.log'), 'utf8').trim().split('\n').at(-1));
    assert.equal(row.action, 'reused');
    assert.equal(row.sequence, 1);
    assert.equal(f.git('-C', f.clone, 'rev-parse', 'private'), sha);
  } finally { f.cleanup(); }
});

test('unpushed branch commit is not reused, with a negative control', () => {
  const f = fixture();
  try {
    f.git('-C', f.clone, 'checkout', '-b', 'private');
    fs.writeFileSync(path.join(f.clone, 'a'), 'unpushed');
    f.git('-C', f.clone, 'commit', '-am', 'unpushed');
    const sha = f.git('-C', f.clone, 'rev-parse', 'HEAD');
    const result = f.acquire();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /跳過 1：.*(unmerged|not_merged)/);
    assert.equal(f.git('-C', f.clone, 'rev-parse', 'private'), sha);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, 'clone-pool.log'), 'utf8').trim().split('\n').at(-1)).action, 'overflow');
    // 反向驗證：把新判法改成一律視為遠端已有（繞過 judgeWorktree 與末端檢查），此題會變紅。
    const unsafe = mutant(f, [bypassReasons, bypassTips]);
    assert.equal(unsafe.status, 0, unsafe.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, 'clone-pool.log'), 'utf8').trim().split('\n').at(-1)).action, 'reused');
  } finally { f.cleanup(); }
});

test('branch deleted on the remote after push is not reused', () => {
  const f = fixture();
  try {
    f.git('-C', f.clone, 'checkout', '-b', 'private');
    fs.writeFileSync(path.join(f.clone, 'a'), 'pushed then deleted');
    f.git('-C', f.clone, 'commit', '-am', 'pushed then deleted');
    const sha = f.git('-C', f.clone, 'rev-parse', 'HEAD');
    f.git('-C', f.clone, 'push', 'origin', 'private');
    f.git('-C', f.clone, 'push', 'origin', ':private');
    const result = f.acquire();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /跳過 1：.*(unmerged|not_merged)/);
    assert.equal(f.git('-C', f.clone, 'rev-parse', 'private'), sha);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, 'clone-pool.log'), 'utf8').trim().split('\n').at(-1)).action, 'overflow');
  } finally { f.cleanup(); }
});

for (const kind of ['modified', 'untracked', 'stash']) {
  test(`${kind} content is preserved byte for byte`, () => {
    const f = fixture();
    try {
      const file = path.join(f.clone, kind === 'untracked' ? 'private' : 'a');
      const bytes = Buffer.from([0, 255, 42, 10]);
      fs.writeFileSync(file, bytes);
      let stash;
      if (kind === 'stash') { f.git('-C', f.clone, 'stash', 'push'); stash = f.git('-C', f.clone, 'rev-parse', 'refs/stash'); }
      const result = f.acquire();
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stderr, /跳過 1：/);
      if (stash) {
        assert.equal(f.git('-C', f.clone, 'rev-parse', 'refs/stash'), stash);
        const object = spawnSync('git', ['-C', f.clone, 'show', 'refs/stash:a'], { cwd: f.dir, env: f.env });
        assert.equal(object.status, 0); assert.deepEqual(object.stdout, bytes);
      } else assert.deepEqual(fs.readFileSync(file), bytes);
    } finally { f.cleanup(); }
  });
}


test('foreign git environment cannot change another repository', () => {
  const f = fixture();
  try {
    const foreign = path.join(f.dir, 'source');
    fs.writeFileSync(path.join(foreign, 'a'), 'foreign dirty');
    const head = f.git('-C', foreign, 'rev-parse', 'HEAD');
    const index = fs.readFileSync(path.join(foreign, '.git', 'index'));
    const result = f.acquire({ GIT_DIR: path.join(foreign, '.git'), GIT_WORK_TREE: foreign, GIT_INDEX_FILE: path.join(foreign, '.git', 'index') });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(f.git('-C', foreign, 'rev-parse', 'HEAD'), head);
    assert.equal(fs.readFileSync(path.join(foreign, 'a'), 'utf8'), 'foreign dirty');
    assert.deepEqual(fs.readFileSync(path.join(foreign, '.git', 'index')), index);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, 'clone-pool.log'), 'utf8').trim().split('\n').at(-1)).action, 'reused');
  } finally { f.cleanup(); }
});

for (const fresh of [false, true]) {
  test(`replacement after fetch leaves the foreign repository untouched (${fresh ? 'create' : 'reuse'})`, () => {
    const f = fixture();
    try {
      if (fresh) fs.rmSync(f.clone, { recursive: true });
      const foreign = path.join(f.dir, 'source');
      const head = f.git('-C', foreign, 'rev-parse', 'HEAD');
      const preload = path.join(f.dir, 'swap.cjs');
      fs.writeFileSync(preload, `const cp = require('child_process'), fs = require('fs'); const old = cp.spawnSync; cp.spawnSync = function(cmd, args, opts) { const r = old.apply(this, arguments); if (cmd === 'git' && args[1] === 'core.hooksPath=/dev/null' && args.includes(${JSON.stringify(fresh ? 'ls-remote' : 'merge-base')}) && args.includes(${JSON.stringify(f.clone)}) && !fs.existsSync(${JSON.stringify(path.join(f.dir, 'swapped'))})) { fs.renameSync(${JSON.stringify(f.clone)}, ${JSON.stringify(path.join(f.dir, 'old-slot'))}); fs.cpSync(${JSON.stringify(foreign)}, ${JSON.stringify(f.clone)}, {recursive:true}); fs.writeFileSync(${JSON.stringify(path.join(f.dir, 'swapped'))}, 'yes'); } return r; };`);
      const result = f.acquire({ NODE_OPTIONS: `--require=${preload}` });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stderr, /identity changed/);
      assert.equal(f.git('-C', f.clone, 'rev-parse', 'HEAD'), head);
      assert.equal(fs.readFileSync(path.join(f.clone, 'a'), 'utf8'), 'initial');
    } finally { f.cleanup(); }
  });
}


test('job handling TERM and exiting 7 returns 7', async () => {
  const f = fixture();
  let child;
  try {
    const ready = path.join(f.dir, 'term-ready');
    const code = 'process.on("SIGTERM", () => process.exit(7)); require("fs").writeFileSync(process.argv[1], "ready"); setInterval(() => {}, 1000)';
    child = spawn(process.execPath, [path.join(__dirname, 'clone-pool.js'), 'acquire', '--config', path.join(f.dir, 'config.json'), '--name', 'job', '--', process.execPath, '-e', code, ready], { cwd: f.dir, env: f.env });
    const exited = new Promise((resolve) => child.once('exit', (status, signal) => resolve({ status, signal })));
    for (let n = 0; n < 200 && !fs.existsSync(ready); n++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(fs.existsSync(ready));
    child.kill('SIGTERM');
    assert.deepEqual(await exited, { status: 7, signal: null });
    child = null;
  } finally { if (child) child.kill('SIGKILL'); f.cleanup(); }
});

for (const mode of ['in_use', 'unset']) {
  test(`unreadable root process ${mode === 'in_use' ? 'blocks reuse' : 'does not block reuse'} when root query is ${mode}`, () => {
    const f = fixture();
    try {
      const config = path.join(f.dir, '.autopilot', 'config.json');
      if (mode === 'unset') fs.unlinkSync(config);
      else {
        const query = path.join(f.dir, 'root-query.js');
        fs.writeFileSync(query, `#!/usr/bin/env node\nconst fs = require('fs'); for (const p of fs.readFileSync(0, 'utf8').split('\\0').filter(Boolean)) console.log(JSON.stringify({v:1,path:p,state:'in_use',users:[{pid:123,comm:'test'}]}));\n`, {mode:0o755});
      }
      const preload = path.join(f.dir, 'unreadable.cjs');
      fs.writeFileSync(preload, `const safe = require(${JSON.stringify(path.join(__dirname, 'lib', 'safe-delete.js'))}); const original = safe.createContext; safe.createContext = (...args) => { const ctx = original(...args); ctx.procSnapshot = { unknown: false, processes: [{pid: process.pid, uids: {real: 0, eff: 0}, unreadable: true, paths: []}] }; return ctx; };`);
      const head = f.git('-C', f.clone, 'rev-parse', 'HEAD');
      const bytes = fs.readFileSync(path.join(f.clone, 'a'));
      const result = f.acquire({ NODE_OPTIONS: `--require=${preload}` });
      assert.equal(result.status, 0, result.stderr);
      if (mode === 'in_use') {
        assert.match(result.stderr, /in_use/);
        assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, 'clone-pool.log'), 'utf8').trim().split('\n').at(-1)).action, 'overflow');
      } else {
        assert.match(result.stderr, /不擋重用/);
        const row = JSON.parse(fs.readFileSync(path.join(f.dir, 'clone-pool.log'), 'utf8').trim().split('\n').at(-1));
        assert.equal(row.action, 'reused');
        assert.equal(row.unseen_processes, 1);
      }
      assert.equal(f.git('-C', f.clone, 'rev-parse', 'HEAD'), head);
      assert.deepEqual(fs.readFileSync(path.join(f.clone, 'a')), bytes);
    } finally { f.cleanup(); }
  });
}

test('previous job background process blocks reuse, with a negative control', async () => {
  const f = fixture();
  try {
    const pidfile = path.join(f.dir, 'sleep-pid');
    const code = 'const cp = require("child_process"); const c = cp.spawn("sleep", ["30"], {stdio: "ignore"}); c.unref(); require("fs").writeFileSync(process.argv[1], String(c.pid));';
    const acquireWithJob = (script) => spawnSync(process.execPath, [script, 'acquire', '--config', path.join(f.dir, 'config.json'), '--name', 'job', '--', process.execPath, '-e', code, pidfile], { cwd: f.dir, env: f.env, encoding: 'utf8' });
    const first = acquireWithJob(path.join(__dirname, 'clone-pool.js'));
    assert.equal(first.status, 0, first.stderr);
    const sleepPid = Number(fs.readFileSync(pidfile, 'utf8'));
    assert.ok(fs.existsSync(`/proc/${sleepPid}`), 'background sleep is running');
    const blocked = f.acquire();
    assert.equal(blocked.status, 0, blocked.stderr);
    assert.match(blocked.stderr, /跳過 1：previous job alive/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, 'clone-pool.log'), 'utf8').trim().split('\n').at(-1)).action, 'overflow');
    const unsafe = mutant(f, [["const previous = previousJobAlive(dir);", "const previous = null;"]]);
    assert.equal(unsafe.status, 0, unsafe.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, 'clone-pool.log'), 'utf8').trim().split('\n').at(-1)).action, 'reused');
    process.kill(sleepPid, 'SIGTERM');
    for (let n = 0; n < 100 && fs.existsSync(`/proc/${sleepPid}`); n++) await new Promise((resolve) => setTimeout(resolve, 20));
    const reused = f.acquire();
    assert.equal(reused.status, 0, reused.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, 'clone-pool.log'), 'utf8').trim().split('\n').at(-1)).action, 'reused');
  } finally { f.cleanup(); }
});

test('background process left by a job does not hold the tool open', async () => {
  const f = fixture();
  try {
    const started = Date.now();
    const first = spawnSync(process.execPath, [path.join(__dirname, 'clone-pool.js'), 'acquire', '--config', path.join(f.dir, 'config.json'), '--name', 'job', '--', 'sh', '-c', 'cd /; sleep 20 >/dev/null 2>&1 & exit 5'], { cwd: f.dir, env: f.env, encoding: 'utf8', timeout: 5000 });
    assert.ok(!first.error, first.error && first.error.message);
    assert.ok(Date.now() - started < 5000, `tool took ${Date.now() - started}ms`);
    assert.equal(first.status, 5, first.stderr);
    const second = f.acquire();
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stderr, /跳過 1：previous job alive/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, 'clone-pool.log'), 'utf8').trim().split('\n').at(-1)).action, 'overflow');
  } finally {
    for (const name of fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n))) {
      try { if (fs.readFileSync(`/proc/${name}/cmdline`, 'utf8') === 'sleep\x0020\x00') process.kill(Number(name), 'SIGTERM'); } catch { /* gone */ }
    }
    f.cleanup();
  }
});

test('work command does not see fd 3', () => {
  const f = fixture();
  try {
    const result = spawnSync(process.execPath, [path.join(__dirname, 'clone-pool.js'), 'acquire', '--config', path.join(f.dir, 'config.json'), '--name', 'job', '--', 'sh', '-c', 'test ! -e /proc/self/fd/3'], { cwd: f.dir, env: f.env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  } finally { f.cleanup(); }
});

test('broken job record prevents reuse, with a negative control', () => {
  const f = fixture();
  try {
    fs.writeFileSync(path.join(f.clone, '.git', 'autopilot-clone-pool-job'), 'not json');
    const result = f.acquire();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /跳過 1：job record unknown/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, 'clone-pool.log'), 'utf8').trim().split('\n').at(-1)).action, 'overflow');
    const unsafe = mutant(f, [["return 'job record unknown';", "return null;"]]);
    assert.equal(unsafe.status, 0, unsafe.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, 'clone-pool.log'), 'utf8').trim().split('\n').at(-1)).action, 'reused');
  } finally { f.cleanup(); }
});

test('ready clone with no job record is not reused, with a negative control', () => {
  const f = fixture();
  try {
    fs.unlinkSync(path.join(f.clone, '.git', 'autopilot-clone-pool-job'));
    assert.ok(fs.existsSync(path.join(f.clone, '.git', 'autopilot-clone-pool-ready')));
    const result = f.acquire();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /跳過 1：job record unknown/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, 'clone-pool.log'), 'utf8').trim().split('\n').at(-1)).action, 'overflow');
    const unsafe = mutant(f, [["    return 'job record unknown';\n  }", "    return null;\n  }"]]);
    assert.equal(unsafe.status, 0, unsafe.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, 'clone-pool.log'), 'utf8').trim().split('\n').at(-1)).action, 'reused');
  } finally { f.cleanup(); }
});

test('stale local remote ref for a branch deleted on origin is not reused', () => {
  const f = fixture();
  try {
    f.git('-C', f.clone, 'checkout', '-b', 'private');
    fs.writeFileSync(path.join(f.clone, 'a'), 'pushed then deleted');
    f.git('-C', f.clone, 'commit', '-am', 'pushed then deleted');
    const sha = f.git('-C', f.clone, 'rev-parse', 'HEAD');
    f.git('-C', f.clone, 'push', 'origin', 'private');
    assert.equal(f.git('-C', f.clone, 'rev-parse', '--verify', 'refs/remotes/origin/private'), sha);
    f.git('-C', f.clone, 'config', 'remote.origin.fetch', '+refs/heads/develop:refs/remotes/origin/develop');
    f.git('-C', f.clone, 'push', 'origin', ':private');
    const result = f.acquire();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /跳過 1：.*(unmerged|not_merged)/);
    assert.equal(f.git('-C', f.clone, 'rev-parse', 'private'), sha);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, 'clone-pool.log'), 'utf8').trim().split('\n').at(-1)).action, 'overflow');
    const localRefs = "const remoteTargets = (() => { const r = git(dir, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/remotes/origin/']); if (r.status !== 0) return null; return [...new Set(r.stdout.trim().split('\\n').filter(Boolean).map((line) => { const [ref, sha] = line.trim().split(/\\s+/); return ref === 'refs/remotes/origin/HEAD' ? null : sha; }).filter(Boolean))]; })();";
    const unsafe = mutant(f, [['const remoteTargets = remoteHeadTargets(dir);', localRefs]]);
    assert.equal(unsafe.status, 0, unsafe.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, 'clone-pool.log'), 'utf8').trim().split('\n').at(-1)).action, 'reused');
  } finally { f.cleanup(); }
});

// --- namespace ancestor mounts (reuse is not deletion) -----------------------

// Mutation anchors over the reuse-level recheck in clone-pool.js.
const disableRecount = ['const recount = reuseAncestorOnly(dir, ctx);', 'const recount = null;'];
const dropInsideMountCheck = ['if (underOrEqual(row.root, target.root)) return null;', 'if (false) return null;'];
const dropCategoryGate = ["if (verdict.category !== 'namespace' || verdict.alsoUnknown) return null;", 'if (false) return null;'];

const bwrapSkip = (() => {
  // Probe with the same bind shape startSandbox uses: a real source bound
  // onto a fresh, user-writable mount point. A probe without --bind would
  // pass on hosts where /mnt/outer cannot be created.
  const source = fs.mkdtempSync(path.join(os.tmpdir(), 'clone-pool-bwrap-probe-src-'));
  const mountPoint = fs.mkdtempSync(path.join(os.tmpdir(), 'clone-pool-bwrap-probe-mnt-'));
  let probe;
  try {
    probe = spawnSync('bwrap', ['--dev-bind', '/', '/', '--proc', '/proc', '--dev', '/dev', '--bind', source, mountPoint, 'true'], { encoding: 'utf8', timeout: 15000 });
  } finally {
    fs.rmSync(source, { recursive: true, force: true });
    fs.rmSync(mountPoint, { recursive: true, force: true });
  }
  if (probe.status === 0) return null;
  return `bwrap unavailable: ${probe.error ? (probe.error.code || probe.error.message) : `exit ${probe.status}${probe.stderr ? ` (${probe.stderr.trim()})` : ''}`}`;
})();

// A background bwrap sandbox that bind-mounts bindTarget at a fresh
// user-writable mount point (never under f.dir or the clone) and stays up
// until the ready file is removed.
async function startSandbox(f, label, bindTarget, cwd) {
  const ready = path.join(f.dir, `sandbox-ready-${label}`);
  const mountPoint = fs.mkdtempSync(path.join(os.tmpdir(), 'clone-pool-bwrap-mnt-'));
  const child = spawn('bwrap', ['--dev-bind', '/', '/', '--proc', '/proc', '--dev', '/dev', '--bind', bindTarget, mountPoint, process.execPath, '-e', 'const fs = require("fs"); fs.writeFileSync(process.argv[1], "ok"); const t = setInterval(() => { if (!fs.existsSync(process.argv[1])) process.exit(0); }, 50);', ready], { cwd, env: f.env, stdio: 'ignore' });
  for (let n = 0; n < 150 && !fs.existsSync(ready); n++) await new Promise((resolve) => setTimeout(resolve, 20));
  return { child, ready, mountPoint, started: fs.existsSync(ready) };
}

async function stopSandbox(sandbox) {
  if (!sandbox) return;
  try { fs.rmSync(sandbox.ready, { force: true }); } catch { /* already gone */ }
  if (sandbox.child.exitCode !== null || sandbox.child.signalCode !== null) {
    // Already exited (e.g. bwrap failed to start): waiting on 'exit' again
    // would hang forever.
  } else {
    await new Promise((resolve) => { sandbox.child.once('exit', resolve); sandbox.child.kill('SIGTERM'); });
  }
  if (sandbox.mountPoint) fs.rmSync(sandbox.mountPoint, { recursive: true, force: true });
}

function lastLogRow(f) {
  return JSON.parse(fs.readFileSync(path.join(f.dir, 'clone-pool.log'), 'utf8').trim().split('\n').at(-1));
}

for (const [name, bind, cwdInClone] of [['parent of the clone', 'ancestor', false], ['clone itself', 'clone', false], ['parent with cwd inside the clone', 'ancestor', true]]) {
  test(`bwrap sandbox mounting the ${name} is judged at reuse`, { skip: bwrapSkip || false }, async () => {
    const f = fixture();
    let sandbox;
    try {
      sandbox = await startSandbox(f, String(cwdInClone) + bind, bind === 'clone' ? f.clone : f.dir, cwdInClone ? f.clone : f.dir);
      assert.ok(sandbox.started, 'bwrap sandbox did not start');
      if (cwdInClone) {
        // 3: an ancestor is mounted but the cwd sits inside the clone —
        // reuse stays blocked.
        const result = f.acquire();
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stderr, /跳過 1：.*in_use/);
        assert.equal(lastLogRow(f).action, 'overflow');
        // 反向控制：拿掉類別關卡，cwd 在副本裡的行程被重算略過。
        const unsafe = mutant(f, [dropCategoryGate]);
        assert.equal(unsafe.status, 0, unsafe.stderr);
        assert.equal(lastLogRow(f).action, 'reused');
      } else if (bind === 'clone') {
        // 2: the clone itself is mounted elsewhere — reuse stays blocked.
        const result = f.acquire();
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stderr, /跳過 1：.*in_use/);
        assert.equal(lastLogRow(f).action, 'overflow');
        // 反向控制：拿掉「來源在副本裡」的判斷就會錯誤重用。
        const unsafe = mutant(f, [dropInsideMountCheck]);
        assert.equal(unsafe.status, 0, unsafe.stderr);
        assert.equal(lastLogRow(f).action, 'reused');
      } else {
        // 1: only an ancestor of the clone is mounted — the clone is reused
        // and the ancestor mounts are counted.
        const result = f.acquire();
        assert.equal(result.status, 0, result.stderr);
        const row = lastLogRow(f);
        assert.equal(row.action, 'reused');
        assert.ok(row.ancestor_mounts >= 1, `ancestor_mounts missing: ${row.ancestor_mounts}`);
        // 反向控制：拿掉重算，上層掛載又擋回來。
        const unsafe = mutant(f, [disableRecount]);
        assert.equal(unsafe.status, 0, unsafe.stderr);
        assert.match(unsafe.stderr, /跳過 1：.*in_use/);
        assert.equal(lastLogRow(f).action, 'overflow');
      }
    } finally {
      await stopSandbox(sandbox);
      f.cleanup();
    }
  });
}

// A fake proc root in the shape safe-delete.test.js uses: self/ carries the
// own mountinfo and namespace identity, 4242/ carries the judged process's
// mountinfo. The own view is one root row on device 0:42, so the clone maps
// to its realpath minus the leading slash as the filesystem-internal root.
function fakeProcRoot(f, procMountinfo) {
  const root = path.join(f.dir, 'proc-fake');
  fs.mkdirSync(path.join(root, 'self', 'ns'), { recursive: true });
  fs.writeFileSync(path.join(root, 'self', 'ns', 'mnt'), '');
  fs.writeFileSync(path.join(root, 'self', 'mountinfo'), '36 35 0:42 / / rw - ext4 /dev/sda1 rw\n');
  fs.mkdirSync(path.join(root, '4242'), { recursive: true });
  fs.writeFileSync(path.join(root, '4242', 'mountinfo'), procMountinfo);
  return root;
}

function fakeProcPreload(root) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  return `const safe = require(${JSON.stringify(path.join(__dirname, 'lib', 'safe-delete.js'))}); const original = safe.createContext; safe.createContext = (...args) => { const ctx = original(...args); ctx.procRoot = ${JSON.stringify(root)}; ctx.procSnapshot = { unknown: false, processes: [{ pid: 4242, paths: [], unreadable: null, uids: { real: ${uid}, eff: ${uid} }, nsId: 'ns-fake-4242' }] }; return ctx; };`;
}

for (const [kind, expected] of [['ancestor-only mount', 'reused'], ['mount of the clone itself', 'overflow']]) {
  test(`fake proc: a ${kind} of another namespace is ${expected === 'reused' ? 'not blocking reuse and counted' : 'blocking reuse'}`, () => {
    const f = fixture();
    try {
      // The own view is one root row on device 0:42 with mountPoint '/', so
      // a filesystem-internal root is the realpath itself (leading slash).
      const targetRoot = fs.realpathSync(f.clone);
      const source = expected === 'reused' ? path.posix.dirname(targetRoot) : targetRoot;
      const root = fakeProcRoot(f, `37 36 0:42 ${source} /mnt/outer rw - ext4 /dev/sda1 rw\n`);
      const preload = path.join(f.dir, 'fake-proc.cjs');
      fs.writeFileSync(preload, fakeProcPreload(root));
      const env = { NODE_OPTIONS: `--require=${preload}` };
      const result = f.acquire(env);
      assert.equal(result.status, 0, result.stderr);
      if (expected === 'reused') {
        const row = lastLogRow(f);
        assert.equal(row.action, 'reused');
        assert.ok(row.ancestor_mounts >= 1, `ancestor_mounts missing: ${row.ancestor_mounts}`);
        // 反向控制：拿掉重算，上層掛載又擋回來。
        const unsafe = mutant(f, [disableRecount], env);
        assert.equal(unsafe.status, 0, unsafe.stderr);
        assert.match(unsafe.stderr, /跳過 1：.*in_use/);
        assert.equal(lastLogRow(f).action, 'overflow');
      } else {
        assert.match(result.stderr, /跳過 1：.*in_use/);
        assert.equal(lastLogRow(f).action, 'overflow');
        // 反向控制：拿掉「來源在副本裡」的判斷就會錯誤重用。
        const unsafe = mutant(f, [dropInsideMountCheck], env);
        assert.equal(unsafe.status, 0, unsafe.stderr);
        assert.equal(lastLogRow(f).action, 'reused');
      }
    } finally { f.cleanup(); }
  });
}

test('gate closed without the go line leaves the command unexecuted', () => {
  const f = fixture();
  try {
    const marker = path.join(f.dir, 'ran');
    const code = `require("fs").writeFileSync(${JSON.stringify(marker)}, "ok")`;
    const brokenGate = ["gate.write('go\\n');", "gate.destroy();"];
    const broken = mutant(f, [brokenGate], {}, code);
    assert.equal(broken.status, 1, broken.stderr);
    assert.ok(!fs.existsSync(marker), 'command must not run when the gate closes unwritten');
    // 反向控制：把 && 拿掉，管線關閉後指令照跑。
    const unsafe = mutant(f, [brokenGate, ['read -r _ <&3 && exec', 'read -r _ <&3; exec']], {}, code);
    assert.equal(unsafe.status, 0, unsafe.stderr);
    assert.ok(fs.existsSync(marker), 'without the fix the command runs anyway');
  } finally { f.cleanup(); }
});
