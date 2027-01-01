#!/usr/bin/env node
'use strict';
// branch-test-report.js — run the tests a delivered branch affects and say what really ran.
// Report only: it never blocks, merges or pushes (ticket-run --branch-only starts it detached,
// so the dispatch slot is free while the tests run).
//
// Usage: branch-test-report.js --repo <dir> --sha <commit> --base <ref> --log <file>
//          --suites <affected-suites.js> --isolate <isolated-run.sh> [--timeout <s>] [--list]
//          [--bare-suites] [--post <task-id> --branch <name>]
//
// The code under test is unreviewed. It runs in a throwaway `clone --shared` of the commit (never a
// linked worktree: that would hand it the repo's writable git metadata), inside isolated-run.sh with
// /fast hidden, homes empty, a private cargo/npm cache and a whitelisted environment. The host runs
// no git in a clone after code has run there. --bare-suites (test seam) runs the selector directly.
//
// Selection, by what the commit's own tree carries:
//   deploy/gate-select.sh + deploy/courier-test.sh (fleet): `gate-select.sh --files-from <diff> --list`
//     selects; only its courier-test gate runs, through courier-test.sh. Other gates are named as not run.
//     --files-from, not --base: a --base run writes and pushes a gate receipt.
//   bin/tests-affected.sh + bin/run-tests.sh (hangar): the repo's own selector.
//   anything else: `affected-suites.js --base <merge-base> --fast --run`.
// When something is red, the branch's red files (the ones the base tree carries) replay once on
// the merge base through the same selector runner (never a per-file bash/node reassembly) and
// only the difference is new; a base that cannot finish (timeout, build failure, partial, budget
// skip, all-SKIP) answers 沒驗到：底版跑不起來，分不出新增, never 新增紅. A timeout (rc 124/137)
// is unverified, never red — on the base it means the base did not finish, not a pre-existing red.
// A green run whose coverage (--json `unreferenced`) cannot be confirmed is 沒驗到：涵蓋範圍確認不到,
// not 測試過 (fail closed, not fail open).
//
// The line is one of: 測試過（N 題） / 只查了語法 / 沒驗到：原因 / 紅 … (never counted as passed).
// stdout: one JSON object {status:"passed"|"red"|"syntax_only"|"not_run", red, ran, failed, new_red,
// old_red, line, log, selected}. --list prints the selection and runs no test.
// Exit 0 whenever that object was printed; 2 on usage.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

function parseArgs(argv) {
  const a = { timeout: 2400 };
  const valued = ['--repo', '--sha', '--base', '--log', '--suites', '--isolate', '--timeout', '--post', '--branch'];
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (x === '--list') a.list = true;
    else if (x === '--bare-suites') a.bare = true;
    else if (valued.includes(x)) a[x.slice(2)] = argv[++i];
    else return null;
  }
  a.timeout = Number(a.timeout);
  if (!a.repo || !a.sha || !a.base || !a.log || !a.suites || !(a.timeout >= 1)) return null;
  return a;
}

// ---- parsers (pure) ----
function parsePlan(text) {
  const plan = [];
  let inPlan = false;
  for (const line of String(text).split('\n')) {
    if (line === 'gate-select: plan') { inPlan = true; continue; }
    if (!inPlan) continue;
    const m = /^ {2}([a-z][a-z0-9-]*)(?: (.*))?$/.exec(line);
    if (!m) break;
    plan.push({ name: m[1], args: (m[2] || '').trim() });
  }
  return plan;
}

// fleet courier-test.sh: the pooled runner's summary, or plain cargo output on a host without it.
// Red identity: pool mode keys are `binary::name` (comparable against a base run); plain cargo
// mode keeps the full test-name string but has no binary attribution, so comparable is false and
// a clean match over such reds may not be claimed as 沒有新增紅.
function parseCourier(text) {
  const s = String(text);
  const names = new Set();
  const pool = /^gate-fast: (\d+) binaries, (\d+) tests passed, (\d+) binaries failed/m.exec(s);
  let okCount = 0;
  if (pool) {
    okCount = Number(pool[2]);
    for (const m of s.matchAll(/^gate-fast: ---- (.+?) exit (-?\d+); failing: (.*)$/gm)) {
      const list = m[3] === '(no test names)' ? [`(exit ${m[2]})`] : m[3].split(', ');
      for (const n of list) names.add(`${m[1]}::${n}`);
    }
  } else {
    for (const m of s.matchAll(/^test result: \w+\. (\d+) passed; (\d+) failed;/gm)) okCount += Number(m[1]);
    for (const m of s.matchAll(/^test (\S+) \.\.\. FAILED$/gm)) names.add(m[1]);
  }
  return {
    passed: okCount,
    red: [...names],
    ran: okCount + names.size,
    complete: Boolean(pool) || /^test result: /m.test(s),
    buildFailed: /test BUILD FAIL|^error: could not compile /m.test(s),
    comparable: Boolean(pool),
  };
}

// bats TAP plus the standalone runners of hangar's run-tests.sh. A red case's identity is
// `file::name` using the current `# file` attribution (switches on each # file line), so a
// same-named test in another file cannot merge with it and mask a new red. A `not ok` before
// any # file line keeps the bare name and is counted in redUnattributed: a match over such a
// name may not be claimed as 沒有新增紅.
function parseTap(text) {
  const s = String(text);
  let okCount = 0;
  let skipped = 0;
  let file = '';
  const red = new Set();
  let redUnattributed = 0;
  for (const line of s.split('\n')) {
    let m = /^# file (\S+) elapsed /.exec(line);
    if (m) { file = m[1]; continue; }
    m = /^ok \d+ (.*)$/.exec(line);
    if (m) { if (/# skip\b/i.test(m[1])) skipped += 1; else okCount += 1; continue; }
    m = /^not ok \d+ (.*)$/.exec(line);
    if (m) {
      const name = m[1].trim();
      red.add(file ? `${file}::${name}` : name);
      if (!file) redUnattributed += 1;
    } else if (/^\s*SKIP\b/.test(line)) skipped += 1;
  }
  const files = [...s.matchAll(/^# file (\S+) elapsed /gm)].map((m) => m[1]);
  return { passed: okCount, skipped, red: [...red], redUnattributed, files };
}

// The selector's per-suite run: `rc=N <path>` per entry plus the summary. rc 124/137 is a
// timeout — unverified, listed in `timeout`, and excluded from `red` (a timeout is never a red,
// and a run carrying any timeout did not finish, so it cannot answer what was already red).
// `paths` is the actual executed list (red and green alike).
function parseSuites(text) {
  const s = String(text);
  const rows = new Map();
  for (const m of s.matchAll(/^rc=(\d+) (\S+)$/gm)) rows.set(m[2], Number(m[1]));
  const summary = /^summary: \d+ run, \d+ failed\b(.*)$/m.exec(s);
  const unverified = summary && /\d+ unverified: (.*)$/.exec(summary[1]);
  let skipped = 0;
  for (const p of unverified ? unverified[1].trim().split(/\s+/) : []) if (rows.get(p) === 0) { rows.delete(p); skipped += 1; }
  const budget = /^skipped_for_budget: (\d+)$/m.exec(s);
  return {
    ran: rows.size,
    skipped,
    red: [...rows].filter(([, rc]) => rc !== 0 && !timedOut(rc)).map(([p]) => p),
    timeout: [...rows].filter(([, rc]) => timedOut(rc)).map(([p]) => p),
    paths: [...rows.keys()],
    complete: Boolean(summary),
    budgetSkipped: budget ? Number(budget[1]) : 0,
    emptySelection: /^empty suites is not a pass/m.test(s),
  };
}

// ---- the sentence ----
const verdict = (status, line, extra = {}) => ({ status, red: status === 'red', ran: 0, failed: 0, line, ...extra });
const notRun = (why, extra = {}) => verdict('not_run', `沒驗到：${why}`, extra);

// reds: names on the branch. base: {red:[names]} when the same tests ran on the base, else {why}.
// noCompare: a red on EITHER side lacks a reliable identity (no file/binary attribution, or a
// plain-cargo run) — then the difference cannot be told at all: neither 新增紅 nor 沒有新增紅,
// whatever fresh contains.
function redVerdict(reds, ran, base, unit, note, extra = {}, noCompare = false) {
  const numbers = { ran, failed: reds.length, ...extra };
  if (!base || base.why) {
    return verdict('red', `紅 ${reds.length} ${unit}（共跑 ${ran}；沒驗到：底版跑不起來，${base ? base.why : '沒有底版'}，分不出新增）${note}`, numbers);
  }
  if (noCompare) {
    return verdict('red', `紅 ${reds.length} ${unit}（共跑 ${ran}，底版有跑但題名缺歸屬、分不出新增，不算測試過）${note}`, numbers);
  }
  const old = new Set(base.red);
  const fresh = reds.filter((n) => !old.has(n));
  const head = fresh.length ? `新增紅 ${fresh.length} ${unit}` : `沒有新增紅，底版本來就紅 ${reds.length} ${unit}`;
  const tail = fresh.length && reds.length > fresh.length ? `、底版本來就紅 ${reds.length - fresh.length} ${unit}` : '';
  return verdict('red', `${head}${tail}（共跑 ${ran}，不算測試過）${note}`, { ...numbers, new_red: fresh, old_red: reds.filter((n) => old.has(n)) });
}

// ---- execution ----
const timedOut = (rc) => rc === 124 || rc === 137;

function context(a) {
  const deadline = Date.now() + a.timeout * 1000;
  // left() is what the shared budget still has (may be <= 0). Every command that spends it —
  // git, clones, syntax checks, runs, base replays — starts with this cap and never starts
  // after it: one deadline for the whole report, not separate ones per step.
  const left = () => Math.floor((deadline - Date.now()) / 1000);
  const git = (args, dir = a.repo) => {
    if (left() <= 0) return { status: 124, stdout: '', stderr: 'deadline' };
    return spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', timeout: Math.max(1, left() * 1000), maxBuffer: 64 * 1024 * 1024 });
  };

  const user = os.userInfo().username;
  const fastTmp = `/fast/${user}/tmp`;
  const writable = (d) => { try { fs.accessSync(d, fs.constants.W_OK); return true; } catch { return false; } };
  const root = process.env.AUTOPILOT_BRANCH_TEST_SCRATCH || (writable(fastTmp) ? fastTmp : path.dirname(path.resolve(a.log)));
  // A killed run leaves its dir behind; no run lives a day. Only dirs we created carry the
  // marker written right after mkdtemp — a foreign file or dir that merely starts with
  // branch-tests- is not ours, and is kept.
  for (const name of fs.readdirSync(root)) {
    if (!name.startsWith('branch-tests-')) continue;
    const p = path.join(root, name);
    let st;
    try { st = fs.lstatSync(p); } catch { continue; }
    if (!st.isDirectory()) continue;
    // Age first: a dir no older than a day may belong to a live run — it is never chmodded or
    // removed here, whatever else it carries. (The finally cleanup still removes THIS run's
    // own scratch, which is younger.)
    if (Date.now() - st.mtimeMs <= 86400000) continue;
    let mark;
    try { mark = fs.readFileSync(path.join(p, '.branch-tests-owned'), 'utf8'); } catch { continue; }
    if (mark !== 'branch-tests-owned\n') continue;
    // A killed run may leave a 0500 dir behind: make it removable first, then remove —
    // best effort, all cleanup errors stay swallowed.
    try { spawnSync('chmod', ['-R', 'u+rwX', p], { stdio: 'ignore' }); } catch { /* already gone */ }
    try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* not ours to fix */ }
  }
  const scratch = fs.mkdtempSync(path.join(root, 'branch-tests-'));
  fs.writeFileSync(path.join(scratch, '.branch-tests-owned'), 'branch-tests-owned\n');

  // The clone borrows objects: every directory in the alternates chain must be readable inside.
  const objects = [];
  const common = git(['rev-parse', '--path-format=absolute', '--git-common-dir']).stdout.trim();
  for (let queue = common ? [path.join(common, 'objects')] : []; queue.length;) {
    const dir = queue.shift();
    if (objects.includes(dir) || !fs.existsSync(dir)) continue;
    objects.push(dir);
    let alternates = '';
    try { alternates = fs.readFileSync(path.join(dir, 'info', 'alternates'), 'utf8'); } catch { /* none */ }
    for (const line of alternates.split('\n')) if (line && !line.startsWith('#')) queue.push(path.resolve(dir, line));
  }

  const c = { a, left, git, scratch, objects };
  c.tree = (name, rev) => {
    const box = path.join(scratch, name);
    const dir = path.join(box, 'tree');
    for (const d of ['cargo-home', 'npm-cache', 'iso', 'in', 'target']) fs.mkdirSync(path.join(box, d), { recursive: true });
    if (left() <= 0) return null;
    const cloned = spawnSync('git', ['clone', '--quiet', '--shared', '--no-checkout', path.resolve(a.repo), dir], { encoding: 'utf8', timeout: Math.max(1, left() * 1000) });
    if (cloned.status !== 0) return null;
    return git(['checkout', '--quiet', '--detach', rev], dir).status === 0 ? { box, dir } : null;
  };
  // The branch's compile dir (the CARGO_TARGET_DIR c.sh gave it) goes before the base builds, so one
  // report never holds two full builds. The branch's code could write its box, so: only once its
  // result is on disk, only a real directory exactly where this run made it (no link anywhere on the
  // way), never a shared cargo slot. Anything else is kept, said in the log, and the run goes on.
  c.dropBranchTarget = (branch, result) => {
    const dir = path.join(branch.box, 'target', 'wt-tree');
    // Never throws: a line the log cannot take goes to stderr, and the caller learns of it.
    const say = (line) => {
      try { fs.appendFileSync(a.log, `${line}\n`); return true; } catch {
        try { process.stderr.write(`${line}\n`); } catch { /* nowhere left to say it */ }
        return false;
      }
    };
    const keep = (why) => say(`branch compile dir kept: ${why}`);
    const file = `${a.log}.branch.json`;
    try {
      fs.writeFileSync(`${file}.tmp`, `${JSON.stringify({ sha: a.sha, ...result })}\n`);
      fs.renameSync(`${file}.tmp`, file);
    } catch (e) { return keep(`the branch's result could not be written (${e.code})`); }
    if (!say(`branch result kept in ${file}`)) return keep('the log cannot be written, so the result is not safely kept');
    try {
      let st;
      try { st = fs.lstatSync(dir); } catch (e) {
        if (e.code === 'ENOENT') return; // nothing was compiled there
        throw e;
      }
      if (!st.isDirectory()) return keep('not a real directory');
      const real = fs.realpathSync(dir);
      if (real !== path.join(fs.realpathSync(scratch), 'branch', 'target', 'wt-tree')) return keep('not inside this run\'s own tree');
      const slotRoots = [process.env.SANDBOX_CARGO_SLOT_ROOT, `/fast/${user}/cargo-slots`].filter((r) => r && path.isAbsolute(r) && fs.existsSync(r));
      if (fs.existsSync(path.join(real, '.fleet-slot-owner')) || slotRoots.some((r) => `${real}${path.sep}`.startsWith(`${fs.realpathSync(r)}${path.sep}`))) return keep('a shared cargo slot');
      spawnSync('chmod', ['-R', 'u+rwX', real], { stdio: 'ignore' });
      fs.rmSync(real, { recursive: true, force: true });
      say('removed the branch compile dir before the base run');
    } catch (e) { keep(`removal failed (${e.code})`); }
  };
  // Run one command on a tree. Output goes to the log; the returned text is this command's slice.
  // The command gets whatever the shared deadline still has (capped per call via `cap`); an
  // exhausted budget never spawns — it answers rc 124 (timeout) with no output.
  c.sh = (t, args, extraEnv = {}, { bare = false, ro = [], cap } = {}) => {
    fs.appendFileSync(a.log, `$ ${args.join(' ')}\n`);
    const from = fs.statSync(a.log).size;
    let cmd = args;
    let env = process.env;
    if (!bare) {
      // Nothing of the seat's environment goes in but these names.
      env = {};
      for (const k of ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TERM']) if (process.env[k] !== undefined) env[k] = process.env[k];
      Object.assign(env, {
        RUSTUP_HOME: process.env.RUSTUP_HOME || path.join(os.userInfo().homedir, '.rustup'),
        CARGO_HOME: path.join(t.box, 'cargo-home'),
        CARGO_TARGET_DIR: path.join(t.box, 'target', 'wt-tree'),
        SANDBOX_CARGO_SLOT_ROOT: 'off',
        NPM_CONFIG_CACHE: path.join(t.box, 'npm-cache'),
        XDG_CACHE_HOME: path.join(t.box, 'target', 'cache'),
        AUTOPILOT_ISO_TMP_PARENT: path.join(t.box, 'iso'),
      }, extraEnv);
      const mounts = [];
      if (fs.existsSync('/fast')) mounts.push('--hide-root', '/fast');
      for (const d of [...objects, ...ro]) mounts.push('--ro', d);
      cmd = ['bash', a.isolate, '--workdir', t.dir, ...mounts, '--rw', t.box, '--', ...args];
    }
    const secs = cap != null ? Math.min(left(), cap) : left();
    if (secs <= 0) return { rc: 124, out: '' };
    const fd = fs.openSync(a.log, 'a');
    const r = spawnSync('timeout', ['--kill-after=20', String(Math.max(1, secs)), ...cmd], { cwd: t.dir, env, stdio: ['ignore', fd, fd] });
    fs.closeSync(fd);
    return { rc: r.status === null ? 137 : r.status, out: fs.readFileSync(a.log).subarray(from).toString('utf8') };
  };
  return c;
}

// Parse-only check of the changed shell and JavaScript files, read from the source repo. Runs no code of theirs.
// Each check is started only while the shared deadline still has seconds left; an exhausted
// budget — at the loop top, before a git read, or before spawning a check — answers 逾時
// (unverified), never a 只查了語法 built from a partial budget. A killed check (status null)
// is a timeout, not a syntax failure.
function syntax(c, changed, why, extra) {
  const dir = path.join(c.scratch, 'syntax');
  fs.mkdirSync(dir, { recursive: true });
  let checked = 0;
  let bad = 0;
  let timedOutFlag = false;
  for (const [i, f] of changed.entries()) {
    if (c.left() <= 0) { timedOutFlag = true; break; }
    const ext = path.extname(f);
    if (!['.sh', '.bash', '.js', '.cjs', '.mjs'].includes(ext)) continue;
    const blob = c.git(['cat-file', 'blob', `${c.a.sha}:${f}`]);
    // status 124 (deadline) or null (spawnSync timeout) is a timeout, not a deleted file.
    if (blob.status === null || blob.status === 124) { timedOutFlag = true; break; }
    if (blob.status !== 0) continue; // deleted
    const file = path.join(dir, `${i}${ext}`);
    fs.writeFileSync(file, blob.stdout);
    // The check may only start while the shared deadline still has seconds.
    if (c.left() <= 0) { timedOutFlag = true; break; }
    const checkTimeout = Math.min(30000, Math.max(1, c.left() * 1000));
    const r = ext === '.sh' || ext === '.bash'
      ? spawnSync('bash', ['-n', file], { encoding: 'utf8', timeout: checkTimeout })
      : spawnSync(process.execPath, ['--check', file], { encoding: 'utf8', timeout: checkTimeout });
    if (r.status === null) { timedOutFlag = true; break; } // killed by its cap: unverified, not bad
    checked += 1;
    if (r.status !== 0) { bad += 1; fs.appendFileSync(c.a.log, `syntax: ${f}\n${r.stderr}\n`); }
  }
  if (timedOutFlag) return notRun('逾時', extra);
  if (bad) return verdict('red', `紅：語法檢查 ${bad} 檔沒過（${why}）`, { failed: bad, ...extra });
  if (checked) return verdict('syntax_only', `只查了語法（${checked} 檔；${why}）`, extra);
  return notRun(why, extra);
}

function fleet(c, { changed, mergeBase }) {
  const branch = c.tree('branch', c.a.sha);
  if (!branch) return notRun(c.left() <= 0 ? '逾時' : '驗證用的副本開不出來');
  const list = path.join(branch.box, 'in', 'changed');
  fs.writeFileSync(list, `${changed.join('\n')}\n`);
  const sel = c.sh(branch, ['bash', 'deploy/gate-select.sh', '--files-from', list, '--list'], { FLEET_GATE_BUDGET_S: '0' });
  if (sel.rc !== 0) return notRun(timedOut(sel.rc) ? '逾時' : `repo 的選題工具失敗 (rc=${sel.rc})`);
  const plan = parsePlan(sel.out);
  const selected = plan.map((g) => (g.args ? `${g.name} ${g.args}` : g.name));
  const rust = plan.find((g) => g.name === 'courier-test');
  const others = plan.filter((g) => g !== rust).map((g) => g.name);
  const note = others.length ? `；另有選到但沒跑：${others.join('、')}` : '';
  const extra = { selected, not_run_parts: others };
  if (!rust) {
    if (!plan.length) return syntax(c, changed, '這次改動選不到任何測試', extra);
    return notRun(`選到的 ${others.join('、')} 這裡不跑`, extra);
  }
  const packages = rust.args === 'all' ? [] : ['-p', rust.args];
  if (c.a.list) return notRun(`只列選題，cargo 會跑 ${rust.args}${note}`, extra);

  const run = (t) => c.sh(t, ['bash', 'deploy/courier-test.sh', '--scope', 'affected', ...packages], {
    CARGO_BUILD_JOBS: process.env.CARGO_BUILD_JOBS || '8',
    RUST_TEST_THREADS: process.env.RUST_TEST_THREADS || '8',
    GATE_FAST_POOL: process.env.GATE_FAST_POOL || '8',
  });
  const why = (r, p) => (timedOut(r.rc) ? '逾時' : p.buildFailed ? '編不起來' : `courier-test 沒跑完 (rc=${r.rc})`);
  const first = run(branch);
  const got = parseCourier(first.out);
  if (!got.ran || !got.complete) return notRun(`${why(first, got)}${note}`, extra);
  if (!got.red.length) {
    if (first.rc !== 0) return notRun(`${got.ran} 題沒紅，但 ${why(first, got)}${note}`, extra);
    return verdict('passed', `測試過（${got.passed} 題）${note}`, { ran: got.ran, ...extra });
  }
  const baseTree = c.tree('base', mergeBase);
  let base = { why: c.left() <= 0 ? '逾時' : '副本開不出來' };
  let baseComparable = true;
  if (baseTree) {
    c.dropBranchTarget(branch, { ran: got.ran, red: got.red });
    const second = run(baseTree);
    const was = parseCourier(second.out);
    // Only a base run that fully finished and is recognizable — no timeout, no build failure,
    // a summary, work done — may answer what was already red; anything partial is 底版跑不起來
    // and never becomes 新增紅.
    if (!timedOut(second.rc) && !was.buildFailed && was.ran && was.complete) base = { red: was.red };
    else base = { why: why(second, was) };
    // Attribution reliability holds on BOTH sides: a pool-mode branch red matched against a
    // plain-cargo base (or vice versa) may not be claimed as 沒有新增紅.
    baseComparable = was.comparable;
  }
  return redVerdict(got.red, got.ran, base, '題', note, extra, !got.comparable || !baseComparable);
}

function hangar(c, { changed, mergeBase }) {
  const branch = c.tree('branch', c.a.sha);
  if (!branch) return notRun(c.left() <= 0 ? '逾時' : '驗證用的副本開不出來');
  const list = c.a.list ? ['--list'] : [];
  // hangar's runner opens its own bwrap, which cannot start inside ours. HANGAR_TESTS_ISOLATED is its
  // marker for "already isolated"; it still checks the pid namespace itself and refuses otherwise.
  // A user-local bats install keeps its programs in one of two directories, which empty homes hide:
  // bring back both, if present.
  const batsDirs = [
    path.join(os.userInfo().homedir, '.local', 'libexec', 'bats-core'),
    path.join(os.userInfo().homedir, '.local', 'lib', 'bats-core'),
  ];
  const tools = { ro: batsDirs.filter((d) => fs.existsSync(d)) };
  const inside = { HANGAR_TESTS_ISOLATED: '1' };
  const r = c.sh(branch, ['bash', 'bin/tests-affected.sh', '--base', mergeBase, ...list], inside, tools);
  const selected = [...r.out.matchAll(/^SELECT (\S+) <- /gm)].map((m) => m[1]);
  const unmapped = [...r.out.matchAll(/^挑不到: (\S+) /gm)].map((m) => m[1]);
  const extra = { selected };
  if (c.a.list) return notRun(`只列選題，選到 ${selected.length} 支${unmapped.length ? `、${unmapped.length} 檔挑不到` : ''}`, extra);
  if (timedOut(r.rc) || r.rc === 4) return notRun('逾時', extra);
  if (/missing-dependency: bats|bats-core\/bats'?: No such file|\bbats: (command )?not found/.test(r.out)) return notRun(`隔離環境裡沒有 bats（單 01MB6KY1），選到的 ${selected.length} 支沒跑`, extra);
  const t = parseTap(r.out);
  if (selected.length && !t.files.length && !t.passed && !t.red.length && /^bwrap: .*(namespace|not permitted)|^run-tests: isolation:/im.test(r.out)) {
    return notRun(`hangar 的測試要自己開隔離，這裡開不了（選到的 ${selected.length} 支沒跑）`, extra);
  }
  if (!selected.length) {
    if (r.rc === 0 && /^format check: no \[ERROR\]/m.test(r.out)) return verdict('syntax_only', '只查了語法（純文件，只過格式檢查）', extra);
    return syntax(c, changed, unmapped.length ? `${unmapped.length} 個改動檔挑不到測試` : `選題工具 rc=${r.rc}`, extra);
  }
  // A whole-SKIP run (rc 0, nothing passed) proves nothing: the file count counts only when
  // nothing was skipped. With some cases passed the SKIP count stays a note, not a pass.
  const count = t.passed || (r.rc === 0 && t.skipped === 0 ? t.files.length : 0);
  const unit = t.passed || t.red.length ? '題' : '支測試檔';
  const note = [unmapped.length && `${unmapped.length} 個改動檔挑不到測試`, t.skipped && `${t.skipped} 題 SKIP 不算過`].filter(Boolean).join('、');
  if (t.red.length) {
    const baseTree = c.tree('base', mergeBase);
    let base = { why: c.left() <= 0 ? '逾時' : '副本開不出來' };
    const there = [...new Set(baseTree ? selected.filter((f) => fs.existsSync(path.join(baseTree.dir, f))) : [])];
    if (baseTree && !there.length) base = { red: [] };
    if (baseTree && there.length) {
      c.dropBranchTarget(branch, { ran: t.passed + t.red.length, red: t.red });
      const second = c.sh(baseTree, ['bash', 'bin/run-tests.sh', '--only', ...there], inside, tools);
      const was = parseTap(second.out);
      // A complete base = no timeout, not rc 4 (hangar's not-finished), EVERY requested file
      // reported (identity, not a count), and at least one case passed or red: an all-SKIP
      // base proves nothing, so a SKIP count alone is not completeness; anything partial is
      // 底版跑不起來, never 新增紅.
      const complete = !timedOut(second.rc) && second.rc !== 4
        && there.every((f) => was.files.includes(f))
        && (was.passed > 0 || was.red.length > 0);
      if (complete) base = { red: was.red, unattributed: was.redUnattributed };
      else base = { why: timedOut(second.rc) ? '逾時' : `rc=${second.rc}` };
    }
    const noCompare = t.redUnattributed > 0 || (base.unattributed || 0) > 0;
    return redVerdict(t.red, t.passed + t.red.length, base, '題', note ? `；${note}` : '', extra, noCompare);
  }
  if (!count && r.rc !== 0) return notRun(`沒有任何一題跑起來 (rc=${r.rc})`, extra);
  if (r.rc !== 0 && r.rc !== 3 && !t.passed) return notRun(`選到的 ${selected.length} 支沒跑出題目 (rc=${r.rc})`, extra);
  if (r.rc !== 0 && r.rc !== 3) return verdict('red', `紅：選到的 ${selected.length} 支測試 rc=${r.rc}，不算測試過`, { failed: 1, ...extra });
  if (!count) return notRun(note || '沒有任何一題跑起來', extra);
  if (unmapped.length) return notRun(`${note}（其餘 ${count} ${unit}沒紅）`, { ran: count, ...extra });
  return verdict('passed', `測試過（${count} ${unit}）${note ? `；${note}` : ''}`, { ran: count, ...extra });
}

// The selector's --json document: `unreferenced` names the changed files no suite reaches.
// Any failure to confirm coverage — the --json call non-zero, no document, a parse error, a
// missing or non-array `unreferenced` — answers null (coverage unknown). Only a clean document
// gives the list; a green run over unknown coverage must not be reported as 測試過.
function unmappedFiles(text, rc) {
  if (rc !== 0) return null;
  const from = String(text).search(/^\{/m);
  if (from < 0) return null;
  try {
    const list = JSON.parse(text.slice(from)).unreferenced;
    return Array.isArray(list) ? list.filter((f) => !f.endsWith('.md')) : null;
  } catch { return null; }
}

function suites(c, { changed, mergeBase }) {
  const { a } = c;
  if (!fs.existsSync(a.suites)) return notRun('沒有選題工具');
  const branch = c.tree('branch', a.sha);
  if (!branch) return notRun(c.left() <= 0 ? '逾時' : '驗證用的副本開不出來');
  // Homes are empty inside isolation, and the selector usually lives under one: bring its own dir back.
  const opts = { bare: a.bare, ro: [path.dirname(path.resolve(a.suites))] };
  const sel = ['node', a.suites, '--root', branch.dir, '--base', mergeBase, '--fast'];
  if (a.list) return notRun('只列選題', { selected: c.sh(branch, sel, {}, opts).out.split('\n').filter(Boolean) });
  // The always-run suites are selected for any change, so a green run alone proves nothing about
  // a file no suite reaches. Coverage is the --json document; if it cannot be confirmed, a green
  // run must not be reported as 測試過 (fail closed).
  const cov = c.sh(branch, [...sel, '--json'], {}, opts);
  const unmapped = unmappedFiles(cov.out, cov.rc);
  const uncovered = unmapped === null ? '' : (unmapped.length ? `${unmapped.length} 個改動檔挑不到測試` : '');
  const r = c.sh(branch, [...sel, '--run'], {}, opts);
  const s = parseSuites(r.out);
  if (!s.ran) {
    if (timedOut(r.rc)) return notRun('逾時');
    if (r.rc === 97) return notRun('隔離環境起不來');
    return syntax(c, changed, s.emptySelection ? '這次改動選不到任何測試' : `沒有任何測試檔跑起來 (rc=${r.rc})`);
  }
  const partial = [];
  if (s.budgetSkipped) partial.push(`${s.budgetSkipped} 支超出時間沒跑`);
  if (s.skipped) partial.push(`${s.skipped} 支 SKIP`);
  if (s.timeout.length) partial.push(`${s.timeout.length} 支逾時未驗到`);
  if (!s.complete) partial.push(timedOut(r.rc) ? '逾時' : `中途被切斷 (rc=${r.rc})`);
  else if (r.rc !== 0 && !s.red.length) partial.push(`指令以 rc=${r.rc} 結束`);
  if (s.red.length) {
    const baseTree = c.tree('base', mergeBase);
    let base = { why: c.left() <= 0 ? '逾時' : '副本開不出來' };
    if (baseTree) {
      // Replay the branch's RED files through the same selector runner on the base tree —
      // never a per-file bash/node reassembly, which is a different execution. Only files the
      // base tree actually carries: a file the base never had cannot be a pre-existing red.
      const requested = s.red.filter((p) => fs.existsSync(path.join(baseTree.dir, p)));
      if (!requested.length) {
        base = { red: [] };
      } else {
        c.dropBranchTarget(branch, { ran: s.ran, red: s.red });
        // The runner's own per-suite caps already stay under 600 s; the call itself may spend
        // no more of the shared deadline than that. A base that cannot finish answers {why} —
        // never a 新增紅 built from a partial base: no timeout (a timed-out suite is
        // unverified, not a pre-existing red), work done, a summary, no budget skip, no SKIP,
        // and every requested file actually reported.
        const replay = c.sh(baseTree, ['node', a.suites, '--root', baseTree.dir, '--files', ...requested, '--fast', '--run'], {}, { ...opts, cap: 600 });
        const was = parseSuites(replay.out);
        const complete = !timedOut(replay.rc) && was.ran > 0 && was.complete
          && was.budgetSkipped === 0 && was.skipped === 0 && !was.timeout.length
          && requested.every((p) => was.paths.includes(p));
        if (complete) base = { red: was.red };
        else base = { why: (timedOut(replay.rc) || was.timeout.length > 0) ? '逾時' : `rc=${replay.rc}` };
      }
    }
    const notes = [uncovered, ...partial].filter(Boolean);
    return redVerdict(s.red, s.ran, base, '支測試檔', notes.length ? `；${notes.join('、')}` : '');
  }
  if (partial.length) return notRun(`${partial.join('、')}（跑完的 ${s.ran} 支沒紅）`, { ran: s.ran });
  if (unmapped === null) return notRun(`涵蓋範圍確認不到（其餘 ${s.ran} 支沒紅）`, { ran: s.ran });
  if (uncovered) {
    const code = changed.filter((f) => !f.endsWith('.md'));
    if (code.every((f) => unmapped.includes(f))) return syntax(c, changed, uncovered);
    return notRun(`${uncovered}（其餘 ${s.ran} 支沒紅）`, { ran: s.ran });
  }
  return verdict('passed', `測試過（${s.ran} 題，以測試檔計）`, { ran: s.ran });
}

// At most QUEUE_WIDTH reports build at once on this account; the lock drops with the process.
const QUEUE_WIDTH = 4;
function takeTurn(a) {
  const dir = path.dirname(path.resolve(a.log));
  const fds = Array.from({ length: QUEUE_WIDTH }, (_, i) => fs.openSync(path.join(dir, `turn-${i}.lock`), 'a'));
  const give = Date.now() + 3600000;
  for (;;) {
    for (const fd of fds) {
      if (spawnSync('flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] }).status === 0) return true;
    }
    if (Date.now() > give) return false;
    spawnSync('sleep', ['10']);
  }
}

function run(a) {
  fs.writeFileSync(a.log, '');
  if (!a.list && !takeTurn(a)) return notRun('逾時（排隊超過一小時）');
  let c = null;
  try {
    c = context(a);
    const mb = c.git(['merge-base', a.base, a.sha]);
    const mergeBase = mb.stdout.trim();
    const diff = c.git(['diff', '-z', '--no-renames', '--name-only', mergeBase, a.sha]);
    if (mb.status !== 0 || diff.status !== 0) return notRun('算不出改了哪些檔');
    const what = { mergeBase, changed: diff.stdout.split('\0').filter(Boolean) };
    const has = (p) => c.git(['cat-file', '-e', `${a.sha}:${p}`]).status === 0;
    const kind = has('deploy/gate-select.sh') && has('deploy/courier-test.sh') ? fleet
      : has('bin/tests-affected.sh') && has('bin/run-tests.sh') ? hangar : suites;
    if ((kind !== suites || !a.bare) && !a.isolate) return notRun('沒有隔離工具，不跑未審的程式');
    return kind(c, what);
  } finally {
    // Best effort, and it never clobbers the verdict: a test may leave a 0500 dir behind, so
    // chmod first (ignored when it fails) and swallow every cleanup error.
    try {
      if (c && c.scratch) {
        try { spawnSync('chmod', ['-R', 'u+rwX', c.scratch], { stdio: 'ignore' }); } catch { /* best effort */ }
        fs.rmSync(c.scratch, { recursive: true, force: true });
      }
    } catch { /* cleanup failure never changes the verdict */ }
  }
}

function post(a, line) {
  const { seatWrite } = require('./fleet-seat-write.js');
  const text = `[auto-refill] 分支 ${a.branch || '?'} ${a.sha.slice(0, 7)} 測試：${line}`;
  const res = seatWrite({ argv: ['task', 'comment', a.post, text], purpose: 'branch_tests' });
  if (!res.ok) process.stderr.write(`branch-test-report: comment failed (${res.error || res.status})\n`);
}

if (require.main === module) {
  const a = parseArgs(process.argv.slice(2));
  if (!a) {
    process.stderr.write('usage: branch-test-report.js --repo <dir> --sha <commit> --base <ref> --log <file> --suites <js> --isolate <sh> [--timeout <s>] [--list] [--bare-suites] [--post <task> --branch <name>]\n');
    process.exit(2);
  }
  let out;
  try {
    out = run(a);
  } catch (e) {
    out = notRun(`回報工具自己出錯 (${e.code || e.name})`);
    try { fs.appendFileSync(a.log, `${e.stack}\n`); } catch { /* log unwritable */ }
  }
  process.stdout.write(`${JSON.stringify({ ...out, log: a.log })}\n`);
  if (a.post) post(a, out.line);
}

module.exports = { parsePlan, parseCourier, parseTap, parseSuites, redVerdict };
