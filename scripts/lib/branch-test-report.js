#!/usr/bin/env node
'use strict';
// branch-test-report.js — run the tests a delivered branch affects and say what really ran.
// Report only: it never blocks, merges or pushes (ticket-run --branch-only calls it).
//
// Usage: branch-test-report.js --repo <dir> --sha <commit> --base <ref> --log <file>
//          --suites <affected-suites.js> [--isolate <isolated-run.sh>] [--timeout <s>] [--list]
//
// Selection, by what the commit's own tree carries:
//   deploy/gate-select.sh + deploy/sandbox-cargo.sh (fleet): `gate-select.sh --files-from <diff> --list`
//     selects; only its courier-test gate (Rust) runs, through sandbox-cargo.sh. Every other selected
//     gate is named as not run. --files-from, not --base: a --base run writes and pushes a gate receipt.
//   anything else: `affected-suites.js --base <base> --fast --run`, inside <isolate> when given.
// --list prints the selection and runs no test.
//
// stdout: one JSON object {status:"ran"|"not_run", red, ran, failed, not_run_parts, line, log, selected}.
// status is "ran" only when at least one test really executed. `line` is the sentence for the ticket.
// Exit 0 whenever that object was printed; 2 on usage.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

function parseArgs(argv) {
  const a = { timeout: 1500 };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (x === '--list') a.list = true;
    else if (['--repo', '--sha', '--base', '--log', '--suites', '--isolate', '--timeout'].includes(x)) a[x.slice(2)] = argv[++i];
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

function parseCargo(text) {
  let passed = 0;
  let failed = 0;
  for (const m of String(text).matchAll(/^test result: \w+\. (\d+) passed; (\d+) failed;/gm)) {
    passed += Number(m[1]);
    failed += Number(m[2]);
  }
  return { ran: passed + failed, failed };
}

function parseSuites(text) {
  const s = String(text);
  const rows = new Map();
  for (const m of s.matchAll(/^rc=(\d+) (\S+)$/gm)) rows.set(m[2], Number(m[1]));
  const summary = /^summary: \d+ run, \d+ failed\b(.*)$/m.exec(s);
  const unverified = summary && /\d+ unverified: (.*)$/.exec(summary[1]);
  for (const p of unverified ? unverified[1].trim().split(/\s+/) : []) if (rows.get(p) === 0) rows.delete(p);
  const budget = /^skipped_for_budget: (\d+)$/m.exec(s);
  let cases = 0;
  let casesFailed = 0;
  for (const m of s.matchAll(/^(?:#|ℹ) tests (\d+)$/gm)) cases += Number(m[1]);
  for (const m of s.matchAll(/^(?:#|ℹ) fail (\d+)$/gm)) casesFailed += Number(m[1]);
  return {
    ran: rows.size,
    failed: [...rows.values()].filter((rc) => rc !== 0).length,
    redPaths: [...rows].filter(([, rc]) => rc !== 0).map(([p]) => p),
    complete: Boolean(summary),
    budgetSkipped: budget ? Number(budget[1]) : 0,
    emptySelection: /^empty suites is not a pass/m.test(s),
    cases,
    casesFailed,
  };
}

const notRun = (why, extra = {}) => ({ status: 'not_run', red: false, ran: 0, failed: 0, line: `沒跑到測試：${why}`, ...extra });

// ---- execution ----
function run(a) {
  const deadline = Date.now() + a.timeout * 1000;
  const left = () => Math.max(1, Math.floor((deadline - Date.now()) / 1000));
  fs.writeFileSync(a.log, '');
  const git = (args) => spawnSync('git', ['-C', a.repo, ...args], { encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 * 1024 });

  const scratch = fs.mkdtempSync(path.join(path.dirname(path.resolve(a.log)), 'ticket-run-wt-'));
  const wt = path.join(scratch, 'tree');
  // Output of the child goes to the log; the returned text is this command's own slice of it.
  const sh = (cmd, args, cwd, env) => {
    fs.appendFileSync(a.log, `$ ${cmd} ${args.join(' ')}\n`);
    const from = fs.statSync(a.log).size;
    const fd = fs.openSync(a.log, 'a');
    const r = spawnSync('timeout', ['--kill-after=20', String(left()), cmd, ...args], { cwd, env: env || process.env, stdio: ['ignore', fd, fd] });
    fs.closeSync(fd);
    return { rc: r.status === null ? 137 : r.status, out: fs.readFileSync(a.log).subarray(from).toString('utf8') };
  };
  try {
    const added = git(['worktree', 'add', '--quiet', '--detach', wt, a.sha]);
    if (added.status !== 0) return notRun('驗證用的工作樹開不出來');
    const has = (p) => fs.existsSync(path.join(wt, p));
    if (has('deploy/gate-select.sh') && has('deploy/sandbox-cargo.sh')) return fleet(a, { wt, scratch, sh, git, left });
    return suites(a, { wt, scratch, sh });
  } finally {
    git(['worktree', 'remove', '--force', wt]);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

function fleet(a, { wt, scratch, sh, git, left }) {
  const diff = git(['diff', '--name-only', `${a.base}...${a.sha}`]);
  if (diff.status !== 0) return notRun('算不出改了哪些檔');
  const files = path.join(scratch, 'changed');
  fs.writeFileSync(files, diff.stdout);
  const sel = sh('bash', ['deploy/gate-select.sh', '--files-from', files, '--list'], wt, { ...process.env, FLEET_GATE_BUDGET_S: '0' });
  if (sel.rc !== 0) return notRun(`repo 的選題工具失敗 (rc=${sel.rc})`);
  const plan = parsePlan(sel.out);
  const selected = plan.map((g) => (g.args ? `${g.name} ${g.args}` : g.name));
  const rust = plan.find((g) => g.name === 'courier-test');
  const others = plan.filter((g) => g !== rust).map((g) => g.name);
  const tail = others.length ? `；另有選到但沒跑：${others.join('、')}` : '';
  const extra = { selected, not_run_parts: others };
  if (!rust) return notRun(plan.length ? `選到的 ${others.join('、')} 這裡不跑` : '這次改動選不到任何測試', extra);
  const scope = rust.args === 'all' ? ['--workspace'] : rust.args.split(',').flatMap((c) => ['-p', c]);
  const label = rust.args === 'all' ? 'workspace' : rust.args;
  if (a.list) return notRun(`只列選題，cargo 會跑 ${label}${tail}`, extra);

  const env = {
    ...process.env,
    XDG_CACHE_HOME: path.join(scratch, 'cache'), // the per-worktree sandbox HOME goes with the scratch dir
    CARGO_BUILD_JOBS: process.env.CARGO_BUILD_JOBS || '4',
    RUST_TEST_THREADS: process.env.RUST_TEST_THREADS || '8',
    SANDBOX_CARGO_LOCK_WAIT: String(Math.min(600, left())),
    SANDBOX_CARGO_TIMEOUT: String(left()),
  };
  // Same scrub as fleet's deploy/courier-test.sh: a seat's identity variables turn its tests red.
  for (const k of ['FLEET_SEAT', 'FLEET_MEMBER', 'FLEET_COURIER_NAME', 'FLEET_NAMESPACE', 'FLEET_ADDRESS']) delete env[k];
  const build = sh('bash', ['deploy/sandbox-cargo.sh', 'build', '--workspace', '--bins'], wt, env);
  if (build.rc !== 0) return notRun(`cargo 沒編起來或等不到 (rc=${build.rc})${tail}`, extra);
  const test = sh('bash', ['deploy/sandbox-cargo.sh', 'test', ...scope, '--no-fail-fast', '--', '--skip', 'full_only__'], wt, env);
  const c = parseCargo(test.out);
  if (!c.ran) return notRun(`cargo test 沒有跑出任何一題 (rc=${test.rc})${tail}`, extra);
  const cut = test.rc !== 0 && !c.failed ? `；指令以 rc=${test.rc} 中斷，沒跑完` : '';
  return {
    status: 'ran',
    red: test.rc !== 0 || c.failed > 0,
    ran: c.ran,
    failed: c.failed,
    ...extra,
    line: `受影響測試跑了 ${c.ran} 題、紅 ${c.failed} 題（cargo ${label}，未比底版）${cut}${tail}`,
  };
}

function suites(a, { wt, scratch, sh }) {
  if (!fs.existsSync(a.suites)) return notRun('沒有選題工具');
  const sel = ['--root', wt, '--base', a.base, '--fast'];
  if (!a.list) sel.push('--run');
  const home = path.join(scratch, 'home');
  fs.mkdirSync(home);
  const inner = ['node', a.suites, ...sel];
  // Homes are empty inside isolate, and the selector usually lives under one: bring its own dir back.
  const cmd = a.isolate ? ['bash', a.isolate, '--workdir', wt, '--ro', path.dirname(path.resolve(a.suites)), '--', ...inner] : inner;
  const r = sh(cmd[0], cmd.slice(1), wt, { ...process.env, HOME: home });
  if (a.list) return notRun('只列選題', { selected: r.out.split('\n').filter(Boolean) });
  const s = parseSuites(r.out);
  if (!s.ran) {
    if (s.emptySelection) return notRun('這次改動選不到任何測試');
    return notRun(`沒有任何測試檔跑起來 (rc=${r.rc})`);
  }
  const bits = [];
  if (s.cases) bits.push(`其中 node 題目 ${s.cases} 題、紅 ${s.casesFailed} 題`);
  if (s.budgetSkipped) bits.push(`另有 ${s.budgetSkipped} 支超出時間沒跑`);
  if (!s.complete) bits.push(`中途被切斷 (rc=${r.rc})，沒跑完`);
  else if (r.rc !== 0 && !s.failed) bits.push(`指令以 rc=${r.rc} 結束，有部分沒驗到`);
  return {
    status: 'ran',
    red: r.rc !== 0 || s.failed > 0,
    ran: s.ran,
    failed: s.failed,
    red_paths: s.redPaths,
    line: `受影響測試跑了 ${s.ran} 支測試檔、紅 ${s.failed} 支（未比底版）${bits.length ? `；${bits.join('；')}` : ''}`,
  };
}

if (require.main === module) {
  const a = parseArgs(process.argv.slice(2));
  if (!a) {
    process.stderr.write('usage: branch-test-report.js --repo <dir> --sha <commit> --base <ref> --log <file> --suites <js> [--isolate <sh>] [--timeout <s>] [--list]\n');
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
}

module.exports = { parsePlan, parseCargo, parseSuites };
