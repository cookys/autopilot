#!/usr/bin/env node
'use strict';
// Dispatch entry: preflight, ordered engine fallback, and sandbox acceptance checks.
const fs = require('node:fs');
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const config = require('./lib/dispatch-config');
const { tmpBase } = require('./lib/test-tmp');
const { cnLimitReason, isCodeBrief } = require('./lib/implementer-order');
const routing = require('./lib/routing-table');
// The report reader and the test-count reader (Fleet-Task 01MAZ2KH0M8PA7RWEECFH80R8E): a
// chained review's conclusion and its gate result are said apart, so a red gate on a branch
// that already SHIPped never reads as a reason to re-dispatch.
const { report: readRunReport, testCounts } = require('./lib/run-report.js');
const endpoints = require('./lib/local-sandbox-endpoints.json').endpoints;
const usage = 'node scripts/dispatch.js <單號> <任務書> [大小]\n選填：--engine <名字>  --repo <目錄>  --base <ref>  --name <分支短名>  --check';
// The error message keeps only the two-line usage; the brief requirements below go to --help alone.
const help = `${usage}\n任務書要有：要改的檔（repo 裡現有的路徑，新增的在同一行寫「新增」）、怎麼改、「## Acceptance」段裡的 \`\`\`bash 驗收指令\n大小：XS S S_compile M L XL（不給就讀任務書開頭的 Size: 行或任務單）\n引擎不用指定，照表自動選；--check 只做開工前檢查、不花 token\n不給 --repo 就用目前目錄所在的 repo，不給 --base 就用 origin/develop（沒有就 origin/HEAD）；單號是 26 碼\n注意：一般情況下 --check 會在本機真的執行 Acceptance 的指令（拋棄式工作樹，bwrap 沙箱：檔案系統唯讀、沒網路、合計 20 秒；沒有 bwrap 就不跑）；不加 --check 的派工開工前也跑同一次。唯一例外是設了轉送目標（FLEET_TRAIN_BUILD_HOST 或 dispatch.train_build_host）：--check 和正式派工都只做語法和必填檢查、本機不執行，驗收指令會在轉送目標跑；轉派結果也不在本機跑 ticket-run\n沒有選項可以關掉它：不想在這台跑，就到別台下這個指令，也別把重的或有副作用的指令寫進 Acceptance\n設了轉送目標（FLEET_TRAIN_BUILD_HOST 或 dispatch.train_build_host）時，引擎在那台跑，開工會印一行\n給 --engine 時，指定的引擎若 15 分鐘沒有任何改動，會停掉它自動換下一個引擎\n範例：cd <你的 repo> && node <本工具路徑>/scripts/dispatch.js <26碼單號> /path/任務書.md S\n結果看最後一行 JSON：status 是 committed 才算交件（還沒併，照「下一步（審查）」那行做）；其他看上面的「補法」`;
const sizes = ['XS', 'S', 'S_compile', 'M', 'L', 'XL'];
// The interrupts this entry traps so its scratch directory does not outlive the run.
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
function run(cmd, args, opts = {}) { return spawnSync(cmd, args, { encoding: 'utf8', timeout: 5000, ...opts }); }
function git(repo, ...args) { return run('git', ['-C', repo, ...args]); }
function parse(args) {
  if (args.length === 1 && args[0] === '--help') { console.log(help); try { const list = engineList(); console.log('可用引擎（一行一個）：'); console.log(list); } catch {} process.exit(0); }
  const positional = [], options = {};
  while (args.length) {
    const a = args.shift();
    if (a === '--check') { if (options.check) throw Error('重複參數'); options.check = true; }
    else if (['--engine', '--repo', '--base', '--name'].includes(a)) {
      if (!args.length || args[0].startsWith('--') || options[a.slice(2)]) throw Error(`參數 ${a} 需要一個值`);
      options[a.slice(2)] = args.shift();
    } else if (a.startsWith('-')) throw Error(`未知參數 ${a}`);
    else positional.push(a);
  }
  if (positional.length < 2 || positional.length > 3) throw Error('需要單號、任務書，大小可省');
  return { id: positional[0], brief: positional[1], size: positional[2], ...options };
}
// No size given: the task book's header line ("Size: M", alone or in a "a | b" header),
// then the task ticket, else "unknown" with one line — never a reason not to dispatch.
function fillSize(id, text) {
  const head = text.split(/\r?\n/).slice(0, 8).join('\n');
  const named = head.match(/(?:^|\|)[ \t]*Size[ \t]*:[ \t]*(XS|S_compile|S|M|L|XL)[ \t]*(?:\||$)/im)?.[1].toUpperCase().replace('S_COMPILE', 'S_compile');
  if (named) return named;
  const r = run(process.execPath, [path.join(__dirname, 'lib', 'dispatch-task-size.js'), id], { timeout: 8000 });
  const ticket = r.status === 0 ? String(r.stdout || '').trim() : '';
  if (sizes.includes(ticket)) return ticket;
  console.log('提醒：任務書和任務單都沒寫大小，記為 unknown（選引擎當 S）');
  return 'unknown';
}
function acceptance(text) {
  const section = text.match(/^##\s+Acceptance\s*\r?\n([\s\S]*?)(?=^##\s|$(?![\s\S]))/im);
  return section ? [...section[1].matchAll(/```(?:bash|sh|shell)?\s*\n([\s\S]*?)```/gi)].map(m => m[1].trim()).filter(Boolean) : [];
}
// State root for this run's persistent records: XDG_STATE_HOME, else HOME/.local/state. Shared by
// the red tally and the retained attempt logs so both land under the same tree.
function stateDir(env = process.env) {
  return env.XDG_STATE_HOME || path.join(env.HOME || os.homedir(), '.local', 'state');
}
// Cross-run tally of acceptance reds per ticket + acceptance set
// (01MAZ2KH0M8PA7RWEECFH80R8E): a red is status verify_failed; two reds force
// the next run onto another engine; three reds stop the ticket.
function redStateFile(id, commands, env = process.env) {
  // JSON of the array, not join('\n'): ["a\nb"] and ["a","b"] must not share a
  // red count (round-1 review acceptance-key-collision). Empty set: empty string.
  const key = commands.length ? JSON.stringify(commands) : '';
  const hash = crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
  return path.join(stateDir(env), 'autopilot', 'dispatch-red', `${id}-${hash}.json`);
}
// How many retained attempt-log directories to keep. Older ones go: the record is for reading a
// recent run, not for archiving every dispatch this host ever made.
const ENTRY_LOG_KEEP = 50;
function entryLogRoot(env = process.env) { return path.join(stateDir(env), 'autopilot', 'dispatch-entry-logs'); }
// The scratch directory holds the prompt and the attempt log of every engine tried. The log is the
// only record of what an engine actually said, so it is copied out to the state tree before the
// scratch directory is removed, and the caller reports the retained path. Copy then remove rather
// than rename: the two roots are usually on different filesystems.
// A branch short name may contain `/` (lane/a/b/c is a valid ref); flattened so every retained
// directory is a direct child of the logs root, which is all the pruning below ever looks at.
function retainEntryLogs(dir, name, env = process.env) {
  const leaf = `${String(name).replace(/[\\/]+/g, '-')}-${process.pid}`;
  const keep = path.join(entryLogRoot(env), leaf);
  try {
    // Engine output was private while it sat in the 0700 scratch directory; keep it that way.
    fs.mkdirSync(keep, { recursive: true, mode: 0o700 });
    fs.chmodSync(keep, 0o700);
    for (const file of fs.readdirSync(dir)) {
      if (!/^attempt-\d+\.log$/.test(file)) continue;
      fs.copyFileSync(path.join(dir, file), path.join(keep, file));
      fs.chmodSync(path.join(keep, file), 0o600);
    }
  } catch (e) {
    // The scratch copy is then the only record: the caller must not delete it.
    console.error(`警告：紀錄搬不出去 — ${e.message} — 暫存目錄保留：${dir}`);
    return null;
  }
  pruneEntryLogs(env, leaf);
  return keep;
}
// Drop everything past the newest ENTRY_LOG_KEEP subdirectories of the logs root, oldest mtime
// first. Only subdirectories of that one root are ever removed, and never `current` (this run's
// own directory), whatever a coarse or skewed mtime says.
function pruneEntryLogs(env = process.env, current = '') {
  const root = entryLogRoot(env);
  let names;
  try { names = fs.readdirSync(root, { withFileTypes: true }); } catch { return; }
  const dirs = names.filter(e => e.isDirectory()).map(e => {
    let mtime = 0;
    try { mtime = fs.statSync(path.join(root, e.name)).mtimeMs; } catch {}
    return { name: e.name, mtime };
  });
  // This run's directory takes one of the slots, however its mtime sorts.
  const others = dirs.filter(d => d.name !== current);
  const room = ENTRY_LOG_KEEP - (dirs.length - others.length);
  if (others.length <= room) return;
  others.sort((a, b) => b.mtime - a.mtime);
  for (const { name } of others.slice(room)) {
    try { fs.rmSync(path.join(root, name), { recursive: true, force: true }); } catch {}
  }
}
function loadReds(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const reds = data && Array.isArray(data.reds) ? data.reds : [];
    return reds.filter(r => r && typeof r === 'object');
  } catch { return []; }
}
function saveReds(file, reds) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify({ reds }, null, 1)}\n`);
    fs.renameSync(tmp, file);
  } catch (e) { try { fs.rmSync(tmp, { force: true }); } catch {} throw e; }
}
// Every reader and writer of a tally holds one lock file, so concurrent runs
// cannot lose a red (round-1 review concurrent-red-counts). Holders keep it
// for milliseconds; dispatch-config reclaims a stale lock after 30s.
function withRedLock(file, fn) {
  const held = config.withLockPath(`${file}.lock`, fn, { timeoutMs: 10000 });
  if (!held.acquired) throw Error(`計數鎖取不到 ${file}.lock`);
  return held.result;
}
// Same engine = same runner; two local engines are one engine unless their
// model name prefix family (the leading letters) differs.
function modelFamily(model) {
  const m = /^[A-Za-z]+/.exec(String(model || ''));
  return (m ? m[0] : String(model || '')).toLowerCase();
}
function familyKey(e) {
  return e.runner === 'local' ? `local:${modelFamily(e.model)}` : e.runner;
}
const redStopLine = reds => `驗收紅已 3 次（含換過引擎），停下回報：${reds.slice(0, 3).map(r => r.engine || '?').join('、')}`;
// Last 4000 chars of the failed acceptance output: tip_verify command tails
// (dispatch-hetero.sh result JSON), else the tail of the attempt log.
function redOutput(result, logFile) {
  const tv = result && typeof result === 'object' ? result.tip_verify : null;
  const commands = tv && typeof tv === 'object' && Array.isArray(tv.commands) ? tv.commands : [];
  const tail = c => c && typeof c.tail === 'string' ? c.tail : '';
  const failed = commands.filter(c => c && Number(c.rc) !== 0);
  const pool = (failed.length ? failed : commands).map(tail).filter(Boolean).join('\n').trim();
  if (pool) return pool.slice(-4000);
  try { return fs.readFileSync(logFile, 'utf8').slice(-4000); } catch { return ''; }
}
function hasFile(text, repo, base) {
  for (const line of text.split(/\r?\n/)) {
    const candidates = line.match(/[\w.@-]+(?:\/[\w.@-]+)+(?:[\w.@-]*)|[\w@-]+\.[\w.-]+/g) || [];
    for (const file of candidates) {
      if (git(repo, 'cat-file', '-e', `${base}:${file}`).status === 0) return true;
      if (/新增|\bnew\b/i.test(line)) return true;
    }
  }
  return false;
}
// The stop list and the local-destination judgment live in lib/route-table; this only asks it.
const cloudStop = e => require('./lib/route-table').cloudStopReason(e);
// Retired engine names (case-insensitive): the bare name, or the model part of
// `runner:<name>`. Returns the retired token as supplied, else null.
const RETIRED_ENGINES = new Set(['glm-5.3-flash', 'glm_local', 'glm-5.3-flash-nvfp4']);
function retiredEngineName(name) {
  const token = typeof name === 'string' && name.includes(':') ? name.slice(name.indexOf(':') + 1) : name;
  return typeof token === 'string' && RETIRED_ENGINES.has(token.toLowerCase()) ? token : null;
}
function engineList() {
  // One line per engine (runner + model); every name resolving to it folds into
  // that line as an alias. A row switched off in the table is refused by
  // resolveEngine, so it is not listed. Retired names are never listed.
  // A cloud-stopped one stays listed, marked and last, so that nobody picks it without seeing why not.
  const engines = routing.implementerEngines();
  const off = new Set();
  for (const [name, row] of Object.entries(engines)) {
    if (routing.engineSelectable(row)) continue;
    off.add(name);
    for (const alias of row.aliases || []) off.add(alias);
  }
  const candidates = [];
  for (const [name, row] of Object.entries(engines)) {
    candidates.push(name, ...(row.aliases || []));
  }
  for (const row of Object.values(endpoints)) candidates.push(...(row.models || []), ...(row.aliases || []));
  const groups = new Map();
  for (const name of candidates) {
    if (!name || retiredEngineName(name) || off.has(name)) continue;
    // Group by the routing row's runner + model when there is one; the endpoint
    // fallthrough in resolveEngine maps every llmgw alias to its first model.
    const listed = routing.findImplementerEngine(name);
    let key;
    if (listed && routing.engineSelectable(listed)) key = `${listed.local ? 'local' : listed.runner}:${listed.model}`;
    else { let resolved; try { resolved = resolveEngine(name); } catch { continue; } key = `${resolved.runner}:${resolved.model}`; }
    let group = groups.get(key);
    if (!group) { group = { primary: name, aliases: [] }; groups.set(key, group); }
    if (name !== group.primary && !group.aliases.includes(name)) group.aliases.push(name);
  }
  const format = g => `  ${g.primary}${g.aliases.length ? `（別名：${g.aliases.join('、')}）` : ''}`;
  const active = [], stopped = [];
  for (const g of groups.values()) {
    let isStopped = false;
    try { isStopped = Boolean(cloudStop(resolveEngine(g.primary))); } catch {}
    (isStopped ? stopped : active).push(`${format(g)}${isStopped ? '（停派中）' : ''}`);
  }
  return [...active, '  gpt-*', '  runner:model', ...stopped].join('\n');
}
function resolveEngine(name) {
  const retired = retiredEngineName(name);
  if (retired) throw Error(`引擎 ${retired} 已撤名，改用 glimmer-1.5`);
  if (name.includes(':')) { const i = name.indexOf(':'); const runner = name.slice(0, i), model = name.slice(i + 1); if (!runner || !model) throw Error(`未知引擎 ${name}`); if (runner === 'local') { const resolved = resolveEngine(model); if (!resolved.local) throw Error(`找不到本機端點 ${model}`); return { ...resolved, name }; } const seat = require('./lib/implementer-order').readOrder().flatMap(t => t.seats).find(s => s.runner === runner && s.model === model); return { name, runner, model, ...(seat?.endpoint ? { endpoint: seat.endpoint } : {}), ...(seat?.effort ? { effort: seat.effort } : {}) }; }
  const listed = routing.findImplementerEngine(name);
  // A row switched off in the table must not fall through to the endpoint roster below.
  if (listed && !routing.engineSelectable(listed)) throw Error(`引擎 ${name} 已停用（${listed.status}）`);
  const row = routing.implementerEngine(name);
  if (row) return { name, runner: row.local ? 'local' : row.runner, model: row.model, endpoint: row.endpoint, local: row.local };
  for (const [endpoint, row] of Object.entries(endpoints)) {
    if ([endpoint, ...(row.models || []), ...(row.aliases || [])].includes(name)) return { name, runner: 'local', model: (row.models || []).includes(name) ? name : row.models[0], endpoint, local: true };
  }
  if (name.startsWith('gpt-')) return { name, runner: 'codex', model: name };
  throw Error(`未知引擎 ${name}；可用：${engineList()}`);
}
function engineNames(o, repo) {
  let poolDoc = {}; try { poolDoc = require('./lib/model-pool').loadModelPool({ env: process.env }).doc; } catch {}
  const repoName = config.resolveRepo(process.env, repo), seat = config.resolveSeat();
  const ctx = { seat, repo: repoName, poolDoc };
  const get = key => config.effectiveItem(key, ctx)?.value;
  const size = o.size === 'unknown' ? 'S' : o.size;
  let names = get(`engine_by_repo.${repoName}.${size}`) || get(`engine_by_size.${size}`);
  if (!names || !names.length) names = require('./lib/local-impl-slot').switchChainForSize(size, routing.load());
  names = Array.isArray(names) ? [...names] : [names];
  names.push(...require('./lib/implementer-order').orderedSeats().map(s => `${s.runner}:${s.model}`));
  // main orders this chain against the route table (routeChoice) and --engine.
  return names;
}
// The hub engine-reroute table's choice for this size: { engines, source: 'override'|'default'|'fallback', … }.
function routeChoice(o) {
  const rt = require('./lib/route-table');
  return rt.lookup(rt.implRole(o.size), { env: process.env });
}
// Two names can resolve to one engine; retrying it again is not a fallback.
function distinct(list) { return [...new Map(list.map(e => [`${e.runner}:${e.model}`, e])).values()]; }
function probe(e) {
  if (process.env.DISPATCH_ENTRY_PROBE === 'off') return true;
  const p = e.local ? run(process.execPath, [path.join(__dirname, 'lib/endpoint-probe.js'), '--endpoint', e.endpoint, '--model', e.model]) : run(process.execPath, [path.join(__dirname, 'lib/engine-preflight.js'), '--candidate', `${e.runner}:${e.model}`]);
  let data = {}; try { data = JSON.parse(p.stdout); } catch {}
  // A seat the resolver cannot make ready never starts; three of them used to spend every attempt
  // before the cloud seats got a turn (01MB00GJ5G8D285VQTNG9QSSMZ).
  const notReady = e.local && data.decision === 'skipped' && /^endpoint not ready/.test(data.reason || '');
  const unavailable = e.local ? notReady || ['unreachable', 'busy'].includes(data.decision) || data.class === 'endpoint_auth_refused' : p.status === 3;
  if (unavailable) console.log(`警告：${e.name} 不可用：${data.skipped?.[0]?.reason || (notReady && data.reason) || data.decision || data.class || 'preflight'}`);
  return !unavailable;
}
// One child in its own process group, awaited without blocking the event loop, so a trapped signal
// is delivered while it runs. `onChild` learns the live child (and null once it is gone) so the
// signal handler can relay to the group. A timeout kills the group and reports ETIMEDOUT.
function runAsync(cmd, args, { timeout, onChild = () => {} } = {}) {
  return new Promise(resolve => {
    let out = '', err = '', timedOut = false, settled = false, child, timer = null;
    const done = (status, signal, error) => {
      if (settled) return;
      settled = true; clearTimeout(timer); onChild(null);
      resolve({ status, signal, stdout: out, stderr: err, error: timedOut ? { code: 'ETIMEDOUT' } : error });
    };
    try { child = spawn(cmd, args, { detached: true, stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (e) { done(null, null, e); return; }
    timer = timeout ? setTimeout(() => { timedOut = true; try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, timeout) : null;
    onChild(child);
    child.stdout.setEncoding('utf8'); child.stdout.on('data', c => { out += c; });
    child.stderr.setEncoding('utf8'); child.stderr.on('data', c => { err += c; });
    child.on('error', e => done(null, null, e));
    child.on('close', (code, signal) => done(code, signal));
  });
}
async function sandbox(repo, base, commands) {
  if (!commands.length) return false;
  if (run('which', ['bwrap']).status !== 0) { console.log('沒有 bwrap，驗收沒試跑'); return false; }
  const temp = fs.mkdtempSync(path.join(tmpBase(), 'dispatch-hetero-entry-check-'));
  const wt = path.join(temp, 'tree');
  // The worktree and the scratch directory must not outlive this call. The finally covers a throw
  // and an interrupt; the exit hook covers an exit in the window around it. Every slow step runs
  // asynchronously, so a signal is actually seen: it is relayed to the running child's group,
  // remembered, and once that child is gone and the cleanup is done it is raised again on this
  // process, as attempt() and dispatch() do.
  let cleaned = false, caught = null, live = null;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try { git(repo, 'worktree', 'remove', '--force', wt); } catch {}
    try { fs.rmSync(temp, { recursive: true, force: true }); } catch {}
  };
  const onSignal = sig => { caught = caught || sig; if (live) { try { process.kill(-live.pid, sig); } catch {} } };
  const release = () => { process.off('exit', cleanup); for (const sig of SIGNALS) process.off(sig, onSignal); };
  process.on('exit', cleanup);
  for (const sig of SIGNALS) process.on(sig, onSignal);
  const step = (cmd, args, timeout) => runAsync(cmd, args, { timeout, onChild: c => { live = c; } });
  let fatal = false; const start = Date.now();
  try {
    const added = await step('git', ['-C', repo, 'worktree', 'add', '--detach', wt, base], 20000);
    if (caught) return false;
    if (added.status !== 0) { console.log('驗收工作樹建立失敗，沒試跑'); return false; }
    for (const cmd of commands) {
      const tests = cmd.match(/(?:[\w.-]+\/)*[\w.-]+\.(?:test|spec)\.[\w.-]+/g) || [];
      if (tests.some(f => git(repo, 'cat-file', '-e', `${base}:${f}`).status !== 0)) { console.log('驗收檔還不存在（本次要新增），沒試跑'); continue; }
      const left = 20000 - (Date.now() - start);
      if (left <= 0) { console.log('驗收 20 秒沒跑完，沙箱內能不能跑未確認'); break; }
      if (caught) break;
      const p = await step('bwrap', ['--die-with-parent', '--unshare-pid', '--unshare-net', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--bind', wt, wt, '--chdir', wt, '--setenv', 'TMPDIR', '/tmp', 'bash', '-c', cmd], left);
      if (caught) break;
      if (p.error?.code === 'ETIMEDOUT') { console.log('驗收 20 秒沒跑完，沙箱內能不能跑未確認'); break; }
      if ([126, 127].includes(p.status)) { console.log(`驗收指令跑不起來 rc=${p.status} — 修正指令或安裝所需程式`); fatal = true; }
      else if (/\b(?:SKIP|skipped)\b/i.test(p.stdout + p.stderr) && !/\b(?:PASS|passed|pass\s+[1-9])\b/i.test(p.stdout + p.stderr)) console.log(`驗收在沙箱裡整支跳過：${cmd}；引擎照樣交件，交件後在沙箱外補跑`);
      else if (p.status !== 0) console.log(`驗收在 base 上是紅的 rc=${p.status}`);
      else console.log('驗收在沙箱裡跑得起來');
    }
  } finally {
    cleanup();
    // Let a signal that arrived during the synchronous cleanup reach onSignal before the
    // listeners go: removing them first would drop it.
    await new Promise(resolve => setImmediate(resolve));
    release();
    // Raised again only now, with the child gone and nothing left behind; the listeners are off,
    // so the default action ends the process. The timer is a backstop should something else still
    // trap it.
    if (caught) {
      process.kill(process.pid, caught);
      await new Promise(() => setTimeout(() => process.exit(128 + (os.constants.signals[caught] || 15)), 1000));
    }
  }
  return fatal;
}
function fleet(action, engine, o, name, status) {
  const seat = config.resolveSeat(), sid = process.env.CLAUDE_CODE_SESSION_ID;
  if (process.env.DISPATCH_ENTRY_PROBE === 'off' || !seat || !sid) return;
  const args = ['child', action, '--seat', seat, '--session', sid, '--child', name, '--source', 'external', '--engine', engine.runner];
  if (action === 'start') args.push('--model', engine.model, '--task', o.id, '--pid', String(process.pid));
  else args.push('--task', o.id, '--status', status === 'committed' ? 'ok' : 'error', '--result', status);
  run('fleet', args, { timeout: 10000, stdio: 'ignore' });
}
function fingerprint(wt) {
  if (!wt) return '';
  const head = git(wt, 'rev-parse', 'HEAD').stdout || '';
  const status = run('git', ['-C', wt, 'status', '--porcelain', '-z', '--untracked-files=all'], { env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }).stdout || '';
  const files = status.split('\0').filter(Boolean).map(s => s.slice(3));
  return head + status + files.map(f => { try { return `${f}:${fs.statSync(path.join(wt, f)).mtimeMs}`; } catch { return f; } }).join('|');
}
// The rail prints this once the work is queued on another host; from then on it waits on that task itself.
const remoteTask = logText => (logText.match(/^dispatch-hetero: offload: dispatched to \S+ as task (\S+)/m) || [])[1] || '';
async function attempt(engine, o, repo, base, branch, prompt, log, childName) {
  const args = [process.env.DISPATCH_ENTRY_RAIL || path.join(__dirname, 'dispatch-hetero.sh'), '--runner', engine.runner];
  // One set check for every sandboxed seat (Fleet-Task 01MAEA6AGY0KW7Y5V3JM6HWT3K):
  // the local implementer seat plus the four remote engines. The rail's host-root
  // bwrap arm masks $HOME for codex/grok/agy/cursor; cc-shim seats carry their own.
  if (engine.local || ['codex', 'grok', 'agy', 'cursor'].includes(engine.runner)) args.push('--sandbox', 'bwrap');
  if (engine.endpoint) args.push('--endpoint', engine.endpoint);
  if (engine.effort) args.push('--effort', engine.effort);
  args.push('--model', engine.model, '--fleet-task', o.id, ...(o.size === 'unknown' ? [] : ['--size', o.size]), '--repo-root', repo, '--base', base, '--branch', branch, '--prompt-file', prompt, '--no-campaign', '--allow-merged', '--pin-reason', 'dispatch entry: engine table order', '--timeout', '60m', '--hard-timeout', '3h');
  fleet('start', engine, o, childName);
  // Private to this attempt (the log directory is a 0700 mkdtemp). Only the rail learns the path and
  // writes there which manifest is current and what the local worktree cannot show: the run was
  // forwarded, or a verify is running.
  const stateFile = `${log}.state`;
  fs.rmSync(stateFile, { force: true });
  const readState = () => { try { return fs.readFileSync(stateFile, 'utf8').split('\n'); } catch { return []; } };
  const manifestIn = lines => lines.find(l => l.startsWith('manifest='))?.slice('manifest='.length);
  const worktreeOf = file => JSON.parse(fs.readFileSync(file, 'utf8')).worktree;
  const fd = fs.openSync(log, 'w');
  // AUTOPILOT_ENTRY_AUTO_PUBLISH: the entry owns the branch lifecycle, so the rail may
  // auto-push a committed branch to origin (Fleet-Task 01MATM9N9QED9CK59VGQ7T1CK0). This is
  // the flag, NOT --publish-branch: an explicit --publish-branch makes a failed push a
  // refused receipt, while the auto path keeps `committed` and reports the unpublished sha.
  const child = spawn('bash', args, { cwd: repo, detached: true, stdio: ['ignore', 'pipe', fd], env: { ...process.env, AUTOPILOT_ENTRY_AUTO_PUBLISH: '1', AUTOPILOT_ENTRY_STATE_FILE: stateFile } });
  fs.closeSync(fd);
  let output = '', idle = false, remote = '', worktree = '', last = '', changed = Date.now(), killTimer, signal = null, startedAt = Date.now();
  child.stdout.setEncoding('utf8'); child.stdout.on('data', chunk => { output += chunk; });
  const send = sig => { try { process.kill(-child.pid, sig); } catch {} };
  // Every trapped interrupt is relayed to the child and remembered as this attempt's cause.
  const handlers = Object.fromEntries(SIGNALS.map(sig => [sig, () => { signal = sig; send(sig); }]));
  for (const sig of SIGNALS) process.on(sig, handlers[sig]);
  const poll = setInterval(() => {
    // Never from stderr: anything that reaches it could point the watch at another directory.
    const state = readState();
    try { const file = manifestIn(state); if (file) worktree = worktreeOf(file) || worktree; } catch {}
    const current = fingerprint(worktree);
    // The idle stop judges the local worktree. A forwarded run has none on this host (the rail's own
    // limits and bounded wait cover it); a verify changes nothing in it, and its mark expires, so a
    // mark nobody clears cannot switch the stop off. Unreadable or unknown content counts as no mark.
    const until = state.map(l => /^verify_until=(\d+)$/.exec(l)).find(Boolean);
    const elsewhere = state.includes('offloaded') || (until !== undefined && Date.now() < Number(until[1]) * 1000);
    if (current !== last || elsewhere) { changed = Date.now(); last = current; }
    if (!idle && Date.now() - changed >= Number(process.env.DISPATCH_ENTRY_IDLE_MS || 900000)) {
      idle = true; send('SIGTERM'); killTimer = setTimeout(() => send('SIGKILL'), 30000);
    }
  }, Number(process.env.DISPATCH_ENTRY_POLL_MS || 60000));
  // A heartbeat only: the idle stop above is untouched, and nothing here may fail the dispatch.
  const progress = setInterval(() => {
    try {
      const state = readState();
      try { const file = manifestIn(state); if (file) worktree = worktreeOf(file) || worktree; } catch {}
      const elapsed = Math.floor((Date.now() - startedAt) / 60000);
      let line;
      if (state.includes('offloaded')) line = `進行中：${engine.name} 已跑 ${elapsed} 分鐘，在遠端跑`;
      else if (!worktree) line = `進行中：${engine.name} 已跑 ${elapsed} 分鐘，工作樹還沒建好`;
      else {
        let count = 0;
        try { count = (run('git', ['-C', worktree, 'status', '--porcelain'], { env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }).stdout || '').split('\n').filter(Boolean).length; } catch {}
        line = `進行中：${engine.name} 已跑 ${elapsed} 分鐘，工作樹改了 ${count} 個檔，最近一次變化 ${Math.floor((Date.now() - changed) / 60000)} 分鐘前`;
      }
      const until = state.map(l => /^verify_until=(\d+)$/.exec(l)).find(Boolean);
      if (until && Date.now() < Number(until[1]) * 1000) line += '，驗收中';
      console.log(line);
    } catch {}
  }, Number(process.env.DISPATCH_ENTRY_PROGRESS_MS || 60000));
  await new Promise(resolve => { child.on('error', resolve); child.on('close', resolve); });
  clearInterval(poll); clearInterval(progress); clearTimeout(killTimer); for (const sig of SIGNALS) process.off(sig, handlers[sig]);
  const lines = output.trim().split('\n'); let result;
  for (const line of lines) { try { const obj = JSON.parse(line); if (obj && typeof obj === 'object' && !Array.isArray(obj)) result = obj; } catch {} }
  const logText = fs.readFileSync(log, 'utf8');
  // The stderr line is a fallback for the worktree path that is printed, nothing else: the idle stop
  // above never reads it.
  try { const file = manifestIn(readState()) || [...logText.matchAll(/\bmanifest=([^\s]+)/g)].at(-1)?.[1]; if (file) worktree = worktreeOf(file) || worktree; } catch {}
  // The rail's lock-release notes print on the way out, after whatever actually went wrong.
  const cleanupNote = /^digest-lock: (could not (verify holder|release) |\S+ is no longer held )/;
  const stderr = logText.trim().split('\n').filter(l => l && !cleanupNote.test(l)).at(-1) || '';
  // Only the rail's own mark says the run was relayed; the stderr line just supplies the task id.
  remote = readState().includes('offloaded') ? remoteTask(logText) || '（單號不明）' : '';
  // No verdict about the remote task means it may still be running: a second engine would double the work.
  const remoteOpen = remote && (idle || !result);
  const status = remoteOpen ? '遠端還沒有結果' : idle ? '15 分鐘沒改動' : result?.status || '沒有結果 JSON';
  worktree = result?.worktree || worktree;
  // The reason is NEVER empty (01MB34Q1 item 5): a result without `error` may still
  // carry `boundary_reason` (emit_result's boundary_rejected field); with neither and
  // an empty log the status string itself is the reason.
  // Stopped by this entry for idleness: that is the reason, whatever the dying rail printed.
  const idleMinutes = Number((Number(process.env.DISPATCH_ENTRY_IDLE_MS || 900000) / 60000).toFixed(2));
  const reason = remoteOpen ? `遠端單 ${remote} 沒有回結果，可能還在跑；先確認它已結束或取消，再重派` : idle ? `${idleMinutes} 分鐘沒改動` : result?.error || result?.boundary_reason || stderr || status;
  fleet('end', engine, o, childName, status);
  return { engine: engine.name, runner: engine.runner, model: engine.model, status, reason, worktree, result: result || {}, signal };
}
const shellQuote = s => `'${String(s).replace(/'/g, `'\\''`)}'`;
function reviewCommand(o, repo, base, usedBranch, briefPath) {
  const reviewScript = process.env.DISPATCH_ENTRY_REVIEW || path.join(__dirname, 'ticket-run.sh');
  return `bash ${shellQuote(reviewScript)} --brief ${shellQuote(briefPath)} --fleet-task ${shellQuote(o.id)} --branch ${shellQuote(usedBranch)} --repo-root ${shellQuote(repo)} --base ${shellQuote(base)} --from-branch ${shellQuote(usedBranch)}`;
}
// ticket-run prints its state JSON last on stdout; a run killed on the timeout printed nothing,
// so the --out file it writes after every step is the fallback. null when neither carries one.
// The LAST JSON object on stdout wins: a pretty-printed state record spans many lines, and any
// single-line JSON printed before it must not swallow the record.
function ticketRunState(stdoutText, outFile) {
  const text = String(stdoutText || '');
  const starts = [];
  text.split('\n').forEach((line, i) => { if (line.startsWith('{')) starts.push(i); });
  const lines = text.split('\n');
  for (let k = starts.length - 1; k >= 0; k -= 1) {
    try {
      const j = JSON.parse(lines.slice(starts[k]).join('\n'));
      if (j && typeof j === 'object' && !Array.isArray(j)) return j;
    } catch { /* not this one: try an earlier start */ }
  }
  try {
    const j = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    if (j && typeof j === 'object' && !Array.isArray(j)) return j;
  } catch { /* no --out file, or one still being written */ }
  return null;
}
// The report a chained review always carries. ticket-run's own when its record has one, else a
// reading of the record we did get, else the one line that says the review never concluded —
// with the run's own failure reason, so 「沒審成」 never hides WHY.
function reviewReport(state, reason) {
  if (state) return state.report || readRunReport(state);
  const why = oneLine(reason) || '沒有狀態紀錄';
  return {
    review: { status: 'none', verdict: '', file: '', reason: why },
    gate: { status: 'not_run', item: '', first_error: '', log: '', reason: '流程沒走到關卡' },
    summary: oneLine(`沒審成（${why}）；測試沒跑（流程沒走到關卡）`),
    next: '沒審成，重送審查',
  };
}
// Author engine for a fix commit: the impl* step whose sha is the commit, and the last
// single-line JSON in its log carrying string runner and model. Never git author.
function fixEngine(sha, steps) {
  const step = (Array.isArray(steps) ? steps : []).find(s => s && String(s.step || '').startsWith('impl') && s.sha === sha);
  if (!step || !step.log) return '不明';
  let text; try { text = fs.readFileSync(step.log, 'utf8'); } catch { return '不明'; }
  let engine = '不明';
  for (const line of text.split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    try { const j = JSON.parse(line); if (j && typeof j.runner === 'string' && typeof j.model === 'string' && j.runner && j.model) engine = `${j.runner}:${j.model}`; } catch {}
  }
  return engine;
}
// After a chained review the branch may have moved past the first delivered commit. Return
// { tip, fixes } only when a descendant tip is proven (branch ref, else last impl* step when
// the ref is gone); otherwise null and the original commit stands.
function reviewTip(repo, usedBranch, orig, steps) {
  if (!/^[0-9a-f]{40}$/.test(String(orig || ''))) return null;
  const isDescendant = sha => sha && sha !== orig && /^[0-9a-f]{40}$/.test(sha) && git(repo, 'merge-base', '--is-ancestor', orig, sha).status === 0;
  const ref = git(repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${usedBranch}^{commit}`);
  let tip = '';
  if (ref.status === 0) {
    const sha = ref.stdout.trim();
    if (isDescendant(sha)) tip = sha;
  } else {
    const candidates = (Array.isArray(steps) ? steps : []).filter(s => s && String(s.step || '').startsWith('impl') && /^[0-9a-f]{40}$/.test(String(s.sha || '')));
    const last = candidates.at(-1);
    if (last && isDescendant(last.sha)) tip = last.sha;
  }
  if (!tip) return null;
  const log = git(repo, 'log', '--reverse', '--format=%H%x00%s', `${orig}..${tip}`);
  if (log.status !== 0) return null;
  const fixes = log.stdout.split('\n').filter(Boolean).map(line => {
    const [sha, ...rest] = line.split('\x00');
    return { sha, subject: rest.join('\x00'), engine: fixEngine(sha, steps) };
  }).filter(f => /^[0-9a-f]{40}$/.test(f.sha));
  return fixes.length ? { tip, fixes } : null;
}
async function chainReview(o, repo, base, usedBranch, briefPath, last, logDir) {
  const reviewScript = process.env.DISPATCH_ENTRY_REVIEW || path.join(__dirname, 'ticket-run.sh');
  const command = reviewCommand(o, repo, base, usedBranch, briefPath);
  if (process.env.DISPATCH_ENTRY_CHAIN_REVIEW === 'off') return { status: 'skipped', exit: null, command };
  // --out is how a review killed on the timeout still leaves its record behind: ticket-run
  // writes it after every step. The PRINTED command stays without --out (it is the rerun
  // instruction for a person, and a stale --out path would mislead).
  const outFile = logDir ? path.join(logDir, 'ticket-run-state.json') : '';
  // Async like runAsync() (no maxBuffer cap: stdout is accumulated in full), so a trapped
  // signal is delivered while ticket-run runs and progress can print. The signal is relayed
  // to the child's process group and remembered; once the child is gone it is raised again
  // on this process, as sandbox() does, so dispatch()'s exit handler retains the log dir.
  // dispatch() holds inFlight for this call, so its own onSignal defers to this relay.
  let live = null, caught = null;
  const startedAt = Date.now();
  const onSignal = sig => { caught = caught || sig; if (live) { try { process.kill(-live.pid, sig); } catch {} } };
  for (const sig of SIGNALS) process.on(sig, onSignal);
  const progress = setInterval(() => {
    try { console.log(`進行中：審查與關卡 已跑 ${Math.floor((Date.now() - startedAt) / 60000)} 分鐘`); } catch {}
  }, Number(process.env.DISPATCH_ENTRY_PROGRESS_MS || 60000));
  const p = await runAsync('bash', [reviewScript, '--brief', briefPath, '--fleet-task', o.id, '--branch', usedBranch, '--repo-root', repo, '--base', base, '--from-branch', usedBranch, ...(outFile ? ['--out', outFile] : [])], { timeout: 3600000, onChild: c => { live = c; } });
  clearInterval(progress);
  for (const sig of SIGNALS) process.off(sig, onSignal);
  if (caught) {
    process.kill(process.pid, caught);
    await new Promise(resolve => setTimeout(() => process.exit(128 + (os.constants.signals[caught] || 15)), 1000));
  }
  if (p.error) {
    const reason = p.error.code === 'ETIMEDOUT' ? '超過一小時沒跑完' : oneLine(p.error.message);
    const state = ticketRunState(p.stdout, outFile);
    return { status: 'failed', exit: null, command, reason, ...(Array.isArray(state?.steps) ? { steps: state.steps } : {}), report: reviewReport(state, reason) };
  }
  if (p.status === 0) {
    const state = ticketRunState(p.stdout, outFile);
    return { status: 'ok', exit: 0, command, ...(Array.isArray(state?.steps) ? { steps: state.steps } : {}), report: reviewReport(state, '') };
  }
  // ticket-run prints its state JSON last when it got far enough to reach a verdict.
  const state = ticketRunState(p.stdout, outFile);
  const stopped = String(state?.terminal || '');
  const detail = state?.detail;
  const cause = oneLine(typeof detail === 'string' ? detail : detail?.impl_reason || detail?.reason || '') || '紀錄沒寫原因';
  const reason = oneLine(stopped ? `ticket-run 停在 ${stopped}：${cause}` : p.stderr || p.stdout || '沒有輸出');
  return { status: 'failed', exit: p.status, command, ...(Array.isArray(state?.steps) ? { steps: state.steps } : {}), ...(stopped ? { terminal: stopped } : {}), reason, report: reviewReport(state, reason) };
}
// Where this host forwards a run to. The rail makes the decision; this only says it up front.
function forwardTarget() {
  try { return require('./lib/offload-target').resolveTarget(); } catch (e) { return { target: null, source: null, error: oneLine(e.message) }; }
}
// One printable line out of another program's output: no control characters, no URL userinfo.
const oneLine = s => String(s || '').trim().split('\n').at(-1).replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\/\/[^\/\s]*@/g, '//').slice(0, 300);
// A forwarded run leaves the commit only at refs/remotes/origin/<branch>; review and the reader
// both go by the branch name, so give it a local branch. Never moves a branch that exists.
function localBranchForForwarded(repo, branch, result) {
  const sha = String(result?.commit || '');
  if (!result?.offload || !/^[0-9a-f]{40}$/.test(sha)) return;
  const local = git(repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`);
  if (local.status === 0) {
    if (local.stdout.trim() !== sha) console.log(`警告：本機分支 ${branch} 不是這次交回的提交（本機 ${local.stdout.trim()}，交回 ${sha}）；沒有移動它，審查以交回的提交為準`);
    return;
  }
  const p = git(repo, 'branch', '--no-track', branch, sha);
  if (p.status !== 0) console.log(`警告：本機分支 ${branch} 建不起來：${oneLine(p.stderr)}`);
}
// Where the delivered commit is and whether origin has it, asked of origin itself.
function whereLines(repo, branch, result) {
  const sha = String(result?.commit || '');
  if (!/^[0-9a-f]{40}$/.test(sha)) return;
  const at = ref => git(repo, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`).stdout?.trim() === sha;
  const ref = at(`refs/heads/${branch}`) ? branch : at(`refs/remotes/origin/${branch}`) ? `origin/${branch}` : '';
  const ran = result.offload?.target ? `在 ${result.offload.target} 跑，結果已取回本機` : '在本機跑';
  console.log(`分支位置：主機 ${os.hostname()}，庫 ${repo}，分支 ${branch}，提交 ${sha}（${ran}）`);
  if (!ref) { console.log(`警告：這個庫裡沒有指到該提交的分支；工作樹：${result.worktree || '（不明）'}`); return; }
  const take = `取用：git -C ${shellQuote(repo)} log ${shellQuote(ref)}`;
  if (git(repo, 'remote', 'get-url', 'origin').status !== 0) { console.log(`推送：沒推，這個庫沒有 origin，只在本機。${take}`); return; }
  const remote = run('git', ['-C', repo, 'ls-remote', '--heads', 'origin', `refs/heads/${branch}`], { timeout: 10000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  if (remote.status !== 0) console.log(`推送：遠端查不到，推了沒有沒驗到。${take}`);
  else if (remote.stdout.startsWith(sha)) console.log(`推送：已推到 origin 的 ${branch}`);
  else console.log(`推送：沒推。${ref.startsWith('origin/') ? `${ref} 是本機參照，遠端沒有` : '這是本機分支，遠端沒有這個提交'}。${take}；要給別台先 git -C ${shellQuote(repo)} push origin ${shellQuote(`${ref}:refs/heads/${branch}`)}`);
}
function reviewNextLine(o, repo, base, usedBranch, briefPath, last) {
  console.log(`下一步（審查）：${reviewCommand(o, repo, base, usedBranch, briefPath)}`);
  console.log(`審查對象：分支 ${usedBranch}，tip ${last.result?.commit || '（tip 未知）'}`);
}
// Committed but untested still needs a reviewer: hand it to auto-review.js detached. That script
// decides the switch, the fleet-only default and idempotency; it never merges. Never waits, never
// changes this run's exit code or stdout.
function startAutoReview(o, repo, base, usedBranch, last) {
  try {
    if (process.env.AUTOPILOT_AUTO_REVIEW === '0' || process.env.DISPATCH_ENTRY_CHAIN_REVIEW === 'off') return;
    const head = last.result?.commit;
    if (!/^[0-9a-f]{40}$/.test(String(head || ''))) return;
    const script = process.env.TICKET_RUN_AUTO_REVIEW || path.join(__dirname, 'auto-review.js');
    if (!fs.existsSync(script)) return;
    const dir = process.env.AUTOPILOT_AUTO_REVIEW_STATE_DIR || path.join(os.homedir(), '.local/state/autopilot/auto-review');
    fs.mkdirSync(dir, { recursive: true });
    const fd = fs.openSync(path.join(dir, 'run.log'), 'a');
    try {
      const child = spawn(process.execPath, [script, '--task', o.id, '--repo-root', repo, '--branch', usedBranch, '--head', head, '--base', base, '--impl-model', last.model || '', '--impl-runner', last.runner || ''], { detached: true, stdio: ['ignore', fd, fd] });
      child.on('error', () => {});
      child.unref();
    } finally {
      fs.closeSync(fd);
    }
  } catch {}
}
async function dispatch(o, repo, base, text, engines, redFile, briefPath, rtRes) {
  const now = new Date(), stamp = [now.getHours(), now.getMinutes(), now.getSeconds()].map(n => String(n).padStart(2, '0')).join('');
  const name = o.name || `${o.id.slice(-6).toLowerCase()}-${stamp}`;
  const branch = `lane/${name}`;
  if (git(repo, 'check-ref-format', '--branch', branch).status !== 0) { console.error('分支名稱無效 — 更換 --name'); return 2; }
  const dir = fs.mkdtempSync(path.join(tmpBase(), 'dispatch-hetero-entry-'));
  // The scratch directory holds this run's prompt and every attempt's log. The log is the only
  // record of what an engine said, so it is copied into the state tree and the directory is
  // removed — on the normal path, on the fail-closed return, and on an interrupt. `finish` is
  // re-entrant: whichever gets there first does the work, the rest are no-ops.
  let finished = false, logDir = dir, inFlight = false;
  const finish = () => {
    if (finished) return logDir;
    finished = true;
    const kept = retainEntryLogs(dir, name);
    if (!kept) return logDir;
    logDir = kept;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    return logDir;
  };
  const onSignal = sig => {
    // An attempt owns the signal while its child runs: attempt() forwards it and reports the
    // reason. Only between attempts is this entry free to clean up and pass the signal on.
    if (inFlight) return;
    finish(); release(); process.kill(process.pid, sig);
  };
  const release = () => { process.off('exit', finish); for (const sig of SIGNALS) process.off(sig, onSignal); };
  process.on('exit', finish);
  for (const sig of SIGNALS) process.on(sig, onSignal);
  // One prompt file per attempt (01MB34Q1 item 1): when the previous attempt failed
  // with a retryable status, the next engine's question carries the previous reason
  // verbatim, so the redispatch is not blind.
  const basePrompt = text + '\n\n## 沙箱須知（入口自動加）\n- 沙箱裡測試跑不了（整支跳過、沒網路、bwrap 起不來、目錄唯讀）不是停下理由：照樣改、照樣交件，最後寫一行「沒測到：<哪些>」。不要回 NO_OP。交件後入口會在沙箱外補跑驗收。\n- git 目錄唯讀、不能 git add / git commit 是正常的：改好檔就好，外面會代你提交。不要因此停下，分段提交的要求也一樣。\n- 任務書要求 git fetch、git pull 或其他要連網的更新，沙箱裡做不到就跳過：以工作樹目前的 HEAD 為底版照樣改、照樣交件，不要因此停下或回 NO_OP。\n- /tmp 可能唯讀；暫存放工作樹內的 .scratch/。編譯輸出、快取、任務範圍外的檔不要提交。\n- 你是被派出來的實作者，直接自己改檔，不要再委派。\n';
  const attempts = [];
  const retry = ['engine_unavailable', 'question_suspected', 'failure', 'no_op', 'target_precommit_failed', 'dirty', '15 分鐘沒改動', '沒有結果 JSON', 'precondition_failed', 'boundary_rejected'];
  const delivered = ['committed', 'verify_failed', 'verify_timeout', 'no_matching_test', 'verify_env_error', 'verify_inconclusive'];
  let last, usedBranch = branch;
  let counted = 0;
  try {
    for (let i = 0; i < Math.min(8, engines.length) && counted < 3; i++) {
      usedBranch = branch + (i ? `-r${i + 1}` : '');
      const logFile = path.join(dir, `attempt-${i + 1}.log`);
      const promptFile = path.join(dir, `prompt-${i + 1}.md`);
      const prev = attempts.at(-1);
      fs.writeFileSync(promptFile, prev && retry.includes(prev.status)
        ? basePrompt + `\n## 上次失敗原因（換引擎重派）\n${prev.reason}\n`
        : basePrompt);
      inFlight = true;
      try { last = await attempt(engines[i], o, repo, base, usedBranch, promptFile, logFile, `${name}-${i + 1}`); } finally { inFlight = false; }
      attempts.push({ engine: last.engine, status: last.status, reason: last.reason, worktree: last.worktree });
      if (last.status !== 'engine_unavailable') counted++;
      if (last.status === 'verify_failed') {
        const entry = { engine: last.engine, runner: last.runner, model: last.model, output: redOutput(last.result, logFile), at: new Date().toISOString() };
        let fresh;
        try {
          // Re-read under the lock and append: a concurrent run's red is never
          // overwritten by this run's stale snapshot.
          fresh = withRedLock(redFile, () => { const cur = loadReds(redFile); cur.push(entry); saveReds(redFile, cur); return cur; });
        } catch (e) {
          // Fail closed (round-1 review red-count-write-failure): an unrecorded
          // red would let every later run start from zero and never switch or stop.
          const log = finish();
          console.log(`錯誤：驗收紅計數寫不進去 — ${e.message} — 紅沒記上，計數不可信，停下（log：${log}）`);
          return 1;
        }
        if (fresh.length >= 3) console.log(redStopLine(fresh));
      } else if (last.status === 'committed' && last.result?.tip_verify?.status === 'pass') {
        try { withRedLock(redFile, () => { try { fs.unlinkSync(redFile); } catch {} }); } catch {}
      }
      if (last.signal || !retry.includes(last.status)) break;
    }
  } finally { finish(); release(); }
  // What the acceptance actually ran, with its counts: 「測試通過」 alone hides a run that never
  // executed a single test. tests[] is the same reading as JSON, nulls where the counts are not
  // readable. Nothing ran → 「沒跑」 and [].
  const cmds = Array.isArray(last.result?.tip_verify?.commands) ? last.result.tip_verify.commands : [];
  const counts = cmds.map(c => testCounts(c?.tail));
  // A green verify that ran nothing (no command, or every command selected 0 tests) is not 「測試通過」.
  const ranNone = Array.isArray(last.result?.tip_verify?.commands) && counts.every(c => c && c.passed + c.failed === 0);
  const tested = last.status === 'committed' && last.result.tip_verify?.status === 'pass' ? (ranNone ? '測試沒跑（選到 0 支）' : '測試通過（沙箱外補跑）') : last.status === 'verify_failed' ? '測試紅' : '沒測到';
  const tests = cmds.map((c, i) => ({ cmd: String(c?.cmd ?? ''), rc: c?.rc ?? null, passed: counts[i] ? counts[i].passed : null, failed: counts[i] ? counts[i].failed : null }));
  const shown = i => String(cmds[i]?.cmd ?? '').replace(/\s+/g, ' ').trim();
  const ranWhat = cmds.length ? cmds.map((c, i) => counts[i] ? `跑了 ${shown(i)} ${counts[i].passed} 過 ${counts[i].failed} 紅` : `${shown(i)} 題數讀不到（rc=${c?.rc}）`).join('、') : Array.isArray(last.result?.tip_verify?.commands) ? '沒跑' : '題數讀不到';
  if (delivered.includes(last.status)) console.log(`交件：${last.status}；${tested}：${ranWhat}`);
  else { for (const a of attempts) console.log(`${a.engine}、${a.status}、${a.reason}、${a.worktree}`); console.log('補法：檢查原因與工作樹，再修正後重試'); }
  // The rail reports a commit that never reached origin as publish_unpublished (the auto-push
  // path keeps status=committed, so the summary line alone would hide it).
  const publishUnpublished = last.result?.publish_unpublished === true;
  if (publishUnpublished) console.log(`警告：有提交未推（分支 ${usedBranch}）— 見單上留言`);
  localBranchForForwarded(repo, usedBranch, last.result);
  whereLines(repo, usedBranch, last.result);
  let review;
  let tipInfo = null;
  const forwarded = Boolean(last.result?.offload);
  if (!forwarded && last.status === 'committed' && last.result?.tip_verify?.status === 'pass') {
    inFlight = true;
    try { review = await chainReview(o, repo, base, usedBranch, briefPath || o.brief, last, logDir); } finally { inFlight = false; }
    tipInfo = review?.status !== 'skipped' ? reviewTip(repo, usedBranch, last.result.commit, review.steps) : null;
    if (tipInfo) {
      console.log(`審查後又有 ${tipInfo.fixes.length} 個修補提交，以尖端為準：${tipInfo.tip}`);
      for (const f of tipInfo.fixes) console.log(`  ${f.sha.slice(0, 12)} ${f.subject}（作者引擎：${f.engine}）`);
      whereLines(repo, usedBranch, { ...last.result, commit: tipInfo.tip });
    }
    // The report already says what to do next. 「下一步（審查）」 is the rerun instruction, and
    // after a chained review it is only the answer when the review never concluded at all —
    // printing it next to 「審查已過」 is what told a person to go re-dispatch a branch that had
    // already SHIPped. A skipped review is not a chained one and keeps printing it as before.
    if (review.status === 'skipped' || review.report?.review?.status === 'none') reviewNextLine(o, repo, base, usedBranch, briefPath || o.brief, tipInfo ? { ...last, result: { ...last.result, commit: tipInfo.tip } } : last);
  } else if (last.status === 'committed') {
    // Committed but tip_verify did not pass, or the run was forwarded: no chained review (ticket-run
    // runs the suites and merges on this host). auto-review.js reads the sha and never merges.
    if (forwarded) console.log('這次是轉派的：不在本機自動跑 ticket-run（它會在本機跑測試並合併），只交給自動審查（有開才會跑）；下一步那行要在能跑測試的主機下');
    reviewNextLine(o, repo, base, usedBranch, briefPath || o.brief, last);
    startAutoReview(o, repo, base, usedBranch, last);
  }
  // The ledger line: what the table said, except when the table pointed elsewhere and the run
  // landed on an engine the table never listed.
  const rt = require('./lib/route-table');
  let modelSource = rt.describe(rtRes || {});
  if (rtRes && rtRes.source !== 'fallback' && !(rtRes.keys || []).includes(`${last.runner}:${last.model}`)) modelSource = `模型來源=備援（改派引擎沒用上：實際 ${last.engine}）`;
  console.log(`紀錄：${logDir}（在本機 ${os.hostname()}${last.result.offload?.target ? `；引擎自己的紀錄在 ${last.result.offload.target} 那台` : ''}）`);
  // Last thing a person reads before the JSON line. The review's CONCLUSION and its GATE result
  // are said apart: a branch that already SHIPped and then stopped at a gate that selected zero
  // suites is not a reason to go re-dispatch it, and the old one-line 「自動審查沒跑成／決定重派
  // 或改任務書」 said exactly that. Nothing about the verdict, the exit code or the gate rules
  // changed — only how the same record is spoken.
  if (review && review.status !== 'skipped' && review.report) {
    const rep = review.report;
    console.log(`已交件，${rep.summary}${review.status === 'failed' && review.exit !== null ? `（rc=${review.exit}）` : ''}`);
    if (rep.gate.status === 'red') console.log(`關卡紅：${rep.gate.item}；第一行錯誤：${rep.gate.first_error}；紀錄：${rep.gate.log}`);
    if (rep.review.status === 'pass' || rep.review.status === 'fail') console.log(`審查檔：${rep.review.file}`);
    if (review.status === 'failed' && review.terminal) console.log(`停下原因：${review.reason}`);
    console.log(`下一步：${rep.next}`);
    // 補跑 re-sends the review, so it is only the answer when the review never concluded.
    // A failed review, a red gate and unrun tests each have their own next step above.
    if (rep.review.status === 'none') console.log(`補跑：${review.command}`);
  }
  const unreviewedForwarded = Boolean(last.result?.offload && last.result?.commit);
  if (unreviewedForwarded) console.log(`沒審過、不可併：轉派回來的提交 ${last.result.commit} 沒有審查收據`);
  // The report rides as its own field: leaving it inside `review` as well would print the same
  // object twice on one line. Every field `review` had before is still there.
  const reportOut = review?.report || null;
  const reviewOut = reportOut ? Object.fromEntries(Object.entries(review).filter(([k]) => k !== 'report' && k !== 'steps')) : review;
  console.log(JSON.stringify({ status: last.status, branch: usedBranch, commit: (tipInfo ? tipInfo.tip : last.result.commit) || null, engine: last.engine, ...(rtRes && rtRes.source !== 'fallback' && Array.isArray(rtRes.engines) && rtRes.engines.length > 0 ? { model_source: modelSource } : {}), ...(tipInfo ? { impl_commit: last.result.commit, fix_commits: tipInfo.fixes } : {}), tested, attempts, log_dir: logDir, ...(publishUnpublished ? { publish_unpublished: true } : {}), ...(reviewOut ? { review: reviewOut } : {}), ...(reportOut ? { report: reportOut } : {}), tests, ...(unreviewedForwarded ? { reviewed: false, mergeable: false } : {}) }));
  return last.signal ? ({ SIGINT: 130, SIGTERM: 143, SIGHUP: 129 }[last.signal] ?? 143) : delivered.includes(last.status) && last.status !== 'verify_failed' ? 0 : 1;
}
async function main() {
  let o; try { o = parse(process.argv.slice(2)); } catch (e) { console.error(`${e.message} — ${usage}`); return 2; }
  const problems = [];
  if (!/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(o.id)) problems.push('單號格式錯誤 — 使用 26 碼 ULID');
  if (o.size !== undefined && !sizes.includes(o.size)) problems.push('大小無效 — 使用 XS S S_compile M L XL');
  let text = ''; try { text = fs.readFileSync(path.resolve(o.brief), 'utf8'); } catch { problems.push('任務書讀不到 — 提供可讀檔案'); }
  const repo = path.resolve(o.repo || git(process.cwd(), 'rev-parse', '--show-toplevel').stdout?.trim() || process.cwd());
  if (git(repo, 'remote', 'get-url', 'origin').status === 0 && run('git', ['-C', repo, 'fetch', '-q', 'origin'], { timeout: 10000 }).status !== 0) console.log('警告：無法 fetch origin');
  const base = o.base || (git(repo, 'rev-parse', '--verify', 'origin/develop').status === 0 ? 'origin/develop' : 'origin/HEAD');
  if (git(repo, 'rev-parse', '--verify', `${base}^{commit}`).status !== 0) problems.push(`在 ${repo} 找不到提交 ${base} — 用 --repo 指到含它的 repo，或改 --base`);
  else if (text && !hasFile(text, repo, base)) problems.push('任務書沒寫檔案 — 寫明 base 中的路徑或同一行標記新增的路徑');
  if (text && !/改|加|刪|換|移|修|補|新增|實作|\b(?:add|change|replace|remove|delete|fix|rename|implement)\b/i.test(text)) problems.push('任務書沒寫怎麼改 — 描述修改動作');
  const forward = forwardTarget();
  if (o.engine && !forward.target) console.log(`提醒：指定的引擎 ${o.engine} 若 ${Number((Number(process.env.DISPATCH_ENTRY_IDLE_MS || 900000) / 60000).toFixed(2))} 分鐘沒有任何改動，會停掉它自動換下一個引擎`);
  if (forward.target) console.log(`這次引擎在 ${forward.target} 跑，不在本機：這台設了轉送目標（${forward.source === 'env' ? '環境變數 FLEET_TRAIN_BUILD_HOST' : '設定鍵 dispatch.train_build_host'}）；${'log 仍在本機'} ${os.hostname()}`);
  if (o.size === undefined) o.size = fillSize(o.id, text);
  const commands = acceptance(text);
  let gate = ''; try { gate = fs.readFileSync(path.join(repo, '.claude/quality-gate-config.md'), 'utf8'); } catch {}
  if (!commands.length && !/^##\s+Test Command\s*$/im.test(gate)) problems.push('沒有驗收指令 — 在 Acceptance 加 fenced 指令或設定 Test Command');
  const rt = require('./lib/route-table');
  const rtRes = routeChoice(o);
  if (rtRes.note !== '過期') (rtRes.source === 'fallback' ? console.error : console.log)(rt.describe(rtRes));
  let engines = [];
  try {
    const tableNames = rtRes.engines.map(e => `${e.runner}:${e.model}`);
    const isTable = new Set(tableNames);
    const chain = engineNames(o, repo);
    let names;
    if (rtRes.source === 'fallback') names = o.engine ? [o.engine, ...chain] : [...chain];
    else if (rtRes.source === 'default') names = [...(o.engine ? [o.engine] : []), ...tableNames, ...chain];
    else if (!o.engine) names = [...tableNames, ...chain];
    else {
      // A brief that argues for the chosen engine (Engine-Reason line) keeps --engine first;
      // otherwise the table wins and --engine backs it up.
      const line = text.split(/\r?\n/).find(l => /^Engine-Reason:\s*\S/.test(l));
      if (line) { console.log(`改派被 --engine 蓋過：${line}`); names = [o.engine, ...tableNames, ...chain]; }
      else names = [...tableNames, o.engine, ...chain];
    }
    // A table name that does not resolve (e.g. local:<model> without an endpoint) is skipped
    // with a warning and the run goes on; every other name keeps the fail-closed throw.
    const resolved = [], resolvedNames = [];
    for (const n of names) {
      try { resolved.push(resolveEngine(n)); resolvedNames.push(n); }
      catch (e) { if (retiredEngineName(n) && n !== o.engine) { console.log(`警告：改派引擎 ${n} 跳過：${e.message}`); continue; } if (!isTable.has(n)) throw e; console.log(`警告：改派引擎 ${n} 跳過：${e.message}`); }
    }
    rtRes.keys = resolved.filter((_, i) => isTable.has(resolvedNames[i])).map(e => `${e.runner}:${e.model}`);
    // A cloud-stopped engine is never a default or a switch target. One the caller named with
    // --engine is still handed to the rail, which refuses it with its own reason — but only as
    // the first attempt: further down the chain it would be an automatic switch target.
    let named = ''; if (o.engine) { const e = resolveEngine(o.engine); named = `${e.runner}:${e.model}`; }
    // Only an engine the caller named gets the full reason; the rest are counted in one line.
    let skipped = 0;
    const usable = (e, i) => { const reason = cloudStop(e); if (!reason) return true; if (`${e.runner}:${e.model}` !== named) { skipped++; return false; } console.log(`警告：${e.name} ${reason}`); return i === 0; };
    // Table engines still pass the same data-class filter and availability probe as the chain.
    const open = distinct(resolved).filter(usable);
    if (skipped) console.log(`警告：${skipped} 個雲端引擎停派，已略過（清單見 --help）`);
    engines = open.filter(e => { const reason = cnLimitReason(e, { cwd: repo, code: isCodeBrief(text) }); if (reason) { console.log(`警告：${e.name} 不派：${reason}`); return false; } return true; }).filter(probe);
  } catch (e) { problems.push(`${e.message} — 選擇可用引擎`); }
  if (!engines.length) problems.push('沒有可用引擎 — 設定或啟動引擎');
  if (forward.error) problems.push(`轉送目標設定無效 — ${forward.error}`);
  else if (forward.target) {
    // Forwarded: acceptance commands never run on this host; the host that takes the run does.
    for (const cmd of commands) if (run('bash', ['-n', '-c', cmd]).status !== 0) problems.push('驗收指令語法錯誤 — 修正命令');
    if (commands.length) console.log(`驗收指令沒有在這台跑，會在 ${forward.target} 跑`);
  } else if (await sandbox(repo, base, commands)) problems.push('驗收指令無法執行 — 修正命令');
  for (const p of problems) console.log(p);
  if (problems.length) return 2;
  if (o.check) { console.log('開工前檢查通過'); return 0; }
  const redFile = redStateFile(o.id, commands);
  // Fail closed before dispatching (round-1 review red-count-write-failure): a
  // tally that cannot be persisted would let every run start from zero.
  const redDir = path.dirname(redFile);
  try { fs.mkdirSync(redDir, { recursive: true }); fs.accessSync(redDir, fs.constants.W_OK); }
  catch (e) { console.log(`錯誤：驗收紅計數目錄不可寫 — ${redDir}（${e.message}）— 不派工`); return 2; }
  let reds;
  try { reds = withRedLock(redFile, () => loadReds(redFile)); }
  catch (e) { console.log(`錯誤：讀不到驗收紅計數 — ${e.message} — 不派工`); return 2; }
  if (reds.length >= 3) { console.log(redStopLine(reds)); return 1; }
  if (reds.length === 2) {
    const used = [...new Set(reds.map(familyKey))];
    engines = engines.filter(e => !used.includes(familyKey(e)));
    if (!engines.length) { console.log(`沒有可換的引擎：前兩次驗收失敗都用過 ${used.join('、')}，候選裡沒有別家`); return 2; }
    text += `\n\n## 前兩次驗收失敗輸出\n\n${reds.map((r, i) => `### ${i + 1}. ${r.engine}\n\n${r.output || '（無輸出紀錄）'}`).join('\n\n')}\n`;
  }
  // Dirty main checkout: print-only, never blocks (01MB34Q1 item 2). The churn is
  // absorbed by the sparse retry-once (lib/sparse-worktree.sh sparse_fp_stable_accept)
  // or by the clone-pool fixed copy; the dispatch proceeds either way and the exit
  // code is unchanged.
  const dirtyPaths = (git(repo, 'status', '--porcelain').stdout || '').split('\n').filter(Boolean).length;
  if (dirtyPaths) {
    console.log(`主 checkout 有未提交變更（${dirtyPaths} 個路徑），靠 sparse 重試或 clone-pool 固定副本處理，不擋派工`);
    if (process.env.AUTOPILOT_CLONE_POOL_CONFIG && process.env.AUTOPILOT_CLONE_POOL_NAME) console.log('clone-pool 已啟用（AUTOPILOT_CLONE_POOL_CONFIG＋AUTOPILOT_CLONE_POOL_NAME 皆設定）：派工借用固定副本');
  }
  return dispatch(o, repo, base, text, engines, redFile, path.resolve(o.brief), rtRes);
}
main().then(code => { process.exitCode = code; }).catch(e => { console.error(e.message); process.exitCode = 1; });
