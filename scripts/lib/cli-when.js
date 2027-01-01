'use strict';
// autopilot when: run a command only once all conditions hold.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync, spawnSync } = require('node:child_process');

const HELP = `Usage: autopilot when [--after <time>] [--before <time>] [--disk <path>:<GiB>]
                      [--mem-free <GiB>] [--until '<check>'] [--floor <path>:<GiB>]
                      [--lock <file>] [--wait <duration>] [--max <duration>]
                      [--grace <duration>] [--result <file>] [--detach <result-file>]
                      -- <command> [args...]
  --after <time>       HH:MM (local; past times are already true) or ISO-8601 with timezone
  --before <time>      same format; if passed before starting, exit 75 without running
  --disk <path>:<GiB>  available space at <path> >= <GiB> (repeatable, byte-exact)
  --mem-free <GiB>     MemAvailable >= <GiB>
  --until '<check>'    sh -c check exits 0 (repeatable; max 30s each, output discarded)
  --floor <path>:<GiB> stop the running command with 76 if space falls below (repeatable)
  --lock <file>        wait for exclusive flock on <file>; released when command ends
  --wait <duration>    max wait (default 2h); --max <duration> max runtime (default: none)
  --grace <duration>   SIGTERM to SIGKILL delay (default 10s)
  --result <file>      atomically write result JSON (state, code, started_at, ended_at, reason)
  --detach <file>      run detached (systemd-run --user, else setsid); result in <file>, log in <file>.log
Exit codes: 75 not-started, 124 timed-out, 76 stopped by --floor, or the command's own code.
Durations: 30s, 10m, 2h. Polls every 5s. Other env vars are not passed to a systemd --detach.
Example: autopilot when --detach /tmp/job.json --wait 1h -- node job.js
To limit a command's memory, write it as: heavy-run -m 8G -- <command>`;

const SIG_NUM = {};
for (const [name, num] of Object.entries(os.constants.signals)) SIG_NUM[name] = num;

function err(msg) { process.stderr.write(`when: ${msg}\n`); }
function fail2(msg) { err(msg); process.exit(2); }
function envMs(name, fallback) {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : fallback;
}
function parseDuration(v, name) {
  const m = /^([0-9]+)(s|m|h)$/.exec(v || '');
  if (!m) fail2(`invalid --${name} duration: ${v || ''} (expected e.g. 30s, 10m, 2h)`);
  return Number(m[1]) * ({ s: 1000, m: 60000, h: 3600000 }[m[2]]);
}
function parseGiB(v, name) {
  if (v === undefined || v === '' || !Number.isFinite(Number(v)) || Number(v) < 0) {
    fail2(`invalid --${name} value: ${v || ''} (expected a non-negative number of GiB)`);
  }
  return Number(v);
}
function parseTime(v, name) {
  const m = /^([01][0-9]|2[0-3]):([0-5][0-9])$/.exec(v);
  if (m) {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), now.getDate(), Number(m[1]), Number(m[2])).getTime();
  }
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.test(v)) {
    fail2(`invalid --${name} time: ${v} (expected HH:MM or ISO-8601 with timezone)`);
  }
  const t = Date.parse(v);
  if (!Number.isFinite(t)) fail2(`invalid --${name} time: ${v}`);
  return t;
}
function parsePathGiB(v, name) {
  const idx = v.lastIndexOf(':');
  if (idx <= 0 || idx === v.length - 1) fail2(`invalid --${name} value: ${v} (expected <path>:<GiB>)`);
  return { path: v.slice(0, idx), gib: parseGiB(v.slice(idx + 1), name) };
}
function parseArgs(argv) {
  const opts = { disks: [], floors: [], untils: [], waitMs: 2 * 3600000, maxMs: null, graceMs: 10000,
    afterMs: null, beforeMs: null, beforeRaw: null, memGiB: null, lock: null, result: null, detach: null, detachChild: false };
  const take = (i, name) => { if (i + 1 >= argv.length) fail2(`--${name} requires a value`); return argv[i + 1]; };
  let i = 0;
  for (; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { i++; break; }
    if (a === '--after') { opts.afterMs = parseTime(take(i, 'after'), 'after'); i++; }
    else if (a === '--before') { opts.beforeRaw = take(i, 'before'); opts.beforeMs = parseTime(opts.beforeRaw, 'before'); i++; }
    else if (a === '--disk') { opts.disks.push(parsePathGiB(take(i, 'disk'), 'disk')); i++; }
    else if (a === '--floor') { opts.floors.push(parsePathGiB(take(i, 'floor'), 'floor')); i++; }
    else if (a === '--mem-free') { opts.memGiB = parseGiB(take(i, 'mem-free'), 'mem-free'); i++; }
    else if (a === '--until') { opts.untils.push(take(i, 'until')); i++; }
    else if (a === '--lock') { opts.lock = take(i, 'lock'); i++; }
    else if (a === '--wait') { opts.waitMs = parseDuration(take(i, 'wait'), 'wait'); i++; }
    else if (a === '--max') { opts.maxMs = parseDuration(take(i, 'max'), 'max'); i++; }
    else if (a === '--grace') { opts.graceMs = parseDuration(take(i, 'grace'), 'grace'); i++; }
    else if (a === '--result') { opts.result = take(i, 'result'); i++; }
    else if (a === '--detach') { opts.detach = take(i, 'detach'); i++; }
    else if (a === '--detach-child') { opts.detachChild = true; }
    else fail2(`unknown option: ${a}`);
  }
  if (i >= argv.length || argv.length - i === 0) fail2('missing -- <command>');
  opts.commandStart = i;
  opts.command = argv.slice(i);
  return opts;
}

function untilOk(cmd) {
  return new Promise((resolve) => {
    let done = false;
    const child = spawn('sh', ['-c', cmd], { detached: true, stdio: 'ignore' });
    const settle = (v) => { if (!done) { done = true; clearTimeout(timer); resolve(v); } };
    const timer = setTimeout(() => { settle(false); killGroup(child.pid, 'SIGKILL'); }, envMs('AUTOPILOT_WHEN_UNTIL_TIMEOUT_MS', 30000));
    child.on('error', () => settle(false));
    child.on('close', (code) => settle(code === 0));
  });
}
// Async: returns pending [{kind, detail}] or null when all conditions hold. Throws {fatal} for unreadable inputs.
async function checkConditions(opts) {
  const now = Date.now();
  const pending = [];
  if (opts.afterMs !== null && now < opts.afterMs) {
    pending.push({ kind: 'after', detail: `after not reached (need ${new Date(opts.afterMs).toISOString()}, now ${new Date(now).toISOString()})` });
  }
  if (opts.beforeMs !== null && now >= opts.beforeMs) {
    pending.push({ kind: 'before', detail: `past --before ${opts.beforeRaw}` });
  }
  for (const d of opts.disks) {
    let st;
    try { st = fs.statfsSync(d.path); } catch (e) { throw { fatal: `cannot statfs ${d.path}: ${e.code || e.message}` }; }
    const availBytes = st.bavail * st.bsize;
    if (availBytes < d.gib * 1024 ** 3) {
      pending.push({ kind: `disk:${d.path}`, detail: `disk ${d.path} available ${(availBytes / 1024 ** 3).toFixed(2)}GiB < ${d.gib}GiB` });
    }
  }
  if (opts.memGiB !== null) {
    let text;
    try { text = fs.readFileSync('/proc/meminfo', 'utf8'); } catch (e) { throw { fatal: `cannot read /proc/meminfo: ${e.code || e.message}` }; }
    const m = /^MemAvailable:\s+(\d+)\s*kB/m.exec(text);
    if (!m) throw { fatal: 'MemAvailable not found in /proc/meminfo' };
    const availBytes = Number(m[1]) * 1024;
    if (availBytes < opts.memGiB * 1024 ** 3) {
      pending.push({ kind: 'mem', detail: `mem-free available ${(availBytes / 1024 ** 3).toFixed(2)}GiB < ${opts.memGiB}GiB` });
    }
  }
  for (const cmd of opts.untils) {
    if (!(await untilOk(cmd))) pending.push({ kind: 'until', detail: `until check not satisfied: ${cmd}` });
  }
  return pending.length ? pending : null;
}
function hasFlock() {
  try { execFileSync('flock', ['--version'], { stdio: 'ignore' }); return true; }
  catch { return false; }
}
function killGroup(pid, sig) {
  if (!pid) return;
  try { process.kill(-pid, sig); } catch { try { process.kill(pid, sig); } catch {} }
}
function groupAlive(pid) {
  if (!pid) return false;
  try { process.kill(-pid, 0); return true; } catch (e) { return e && e.code === 'EPERM'; }
}
function effectiveCommand(command) {
  if (command[0] === 'heavy-run') {
    const idx = command.indexOf('--');
    if (idx >= 0) return command.slice(idx + 1);
  }
  return command;
}
function warnDocker(opts) {
  const c = effectiveCommand(opts.command);
  if ((c[0] === 'docker' || c[0] === 'podman') && c[1] === 'run'
    && !c.slice(2).some(a => a === '-m' || a === '--memory' || a.startsWith('--memory='))) {
    err('warning: container memory is not limited by heavy-run; add --memory');
  }
}
function floorBelow(f) {
  let st;
  try { st = fs.statfsSync(f.path); } catch { return true; }
  return st.bavail * st.bsize < f.gib * 1024 ** 3;
}

// Returns {code, state, reason, startedAt} or {code:'lock-busy'|'recheck'} or {fatal}.
function runCommand(opts) {
  return new Promise((resolve) => {
    const useLock = Boolean(opts.lock);
    const child = useLock
      ? spawn('flock', ['-n', '-o', '-E', '75', opts.lock, 'sh', '-c',
          'printf r >&3; exec 3>&-; IFS= read -r ans <&4; exec 4<&-; if [ "$ans" = g ]; then exec "$@"; else exit 75; fi',
          'sh', ...opts.command],
          { detached: true, stdio: ['inherit', 'inherit', 'inherit', 'pipe', 'pipe'] })
      : spawn(opts.command[0], opts.command.slice(1), { detached: true, stdio: 'inherit' });
    const startTime = Date.now();
    let started = false, startedAt = null, timedOut = false, stoppedFloor = null, killedSig = null, recheckFailed = false, recheckPending = null, closed = false;
    let maxTimer = null, graceTimer = null, floorTimer = null, graceDeadline = null;
    const armGrace = () => {
      if (graceTimer) return;
      graceDeadline = Date.now() + opts.graceMs;
      graceTimer = setTimeout(() => killGroup(child.pid, 'SIGKILL'), opts.graceMs);
    };
    const onSignal = (sig) => { killedSig = sig; killGroup(child.pid, sig); armGrace(); };
    const handlers = { SIGINT: () => onSignal('SIGINT'), SIGTERM: () => onSignal('SIGTERM'), SIGHUP: () => onSignal('SIGHUP') };
    for (const s of Object.keys(handlers)) process.once(s, handlers[s]);
    const finish = (res) => {
      closed = true;
      if (maxTimer) clearTimeout(maxTimer);
      if (graceTimer) clearTimeout(graceTimer);
      if (floorTimer) clearInterval(floorTimer);
      for (const s of Object.keys(handlers)) process.removeListener(s, handlers[s]);
      resolve(res);
    };
    const markStarted = () => {
      if (started) return;
      started = true; startedAt = Date.now();
      warnDocker(opts);
      err(`started ${new Date(startedAt).toISOString()} after ${Math.round((startedAt - startTime) / 1000)}s pid ${child.pid}`);
      if (opts.maxMs !== null) maxTimer = setTimeout(() => {
        timedOut = true; killGroup(child.pid, 'SIGTERM'); armGrace();
      }, opts.maxMs);
      if (opts.floors.length) floorTimer = setInterval(() => {
        for (const f of opts.floors) {
          if (floorBelow(f)) {
            stoppedFloor = f;
            if (floorTimer) { clearInterval(floorTimer); floorTimer = null; }
            killGroup(child.pid, 'SIGTERM'); armGrace();
            return;
          }
        }
      }, Math.min(Math.max(20, envMs('AUTOPILOT_WHEN_POLL_MS', 5000)), 250));
    };
    if (useLock && child.stdio && child.stdio[3]) {
      if (child.stdio[4]) child.stdio[4].on('error', () => {});
      child.stdio[3].once('data', async () => {
        let pending = null;
        try { pending = await checkConditions(opts); }
        catch (e) { if (closed || killedSig) return; if (e && e.fatal) { try { child.stdio[4].end('x\n'); } catch {} recheckFailed = true; finish({ fatal: e.fatal }); return; } throw e; }
        if (closed || killedSig) return;
        if (pending) {
          recheckFailed = true; recheckPending = pending;
          try { child.stdio[4].end('x\n'); } catch {}
        } else {
          try { child.stdio[4].end('g\n'); } catch {}
          if (closed || killedSig) return;
          markStarted();
        }
      });
    } else markStarted();
    child.on('error', (e) => {
      if (useLock && !started) { finish({ code: 'lock-busy' }); return; }
      err('exit 127'); finish({ code: 127, state: 'exit', reason: `spawn failed: ${e.message}`, startedAt });
    });
    child.on('close', (code, signal) => {
      closed = true;
      if (killedSig && !started) { err(`not-started: interrupted by ${killedSig}`); finish({ code: 128 + (SIG_NUM[killedSig] || 0), state: 'not-started', reason: `interrupted by ${killedSig}`, startedAt: null }); return; }
      if (recheckFailed) { finish({ code: 'recheck', pending: recheckPending }); return; }
      if (useLock && !started) { finish({ code: 'lock-busy' }); return; }
      let res;
      if (timedOut) { err(`timed-out after ${Math.round((Date.now() - startTime) / 1000)}s`); res = { code: 124, state: 'timed-out', reason: `--max ${opts.maxMs}ms exceeded`, startedAt }; }
      else if (stoppedFloor) {
        err(`stopped: ${stoppedFloor.path} below ${stoppedFloor.gib} GiB`);
        res = { code: 76, state: 'stopped', reason: `${stoppedFloor.path} below ${stoppedFloor.gib} GiB`, startedAt };
      } else if (signal || killedSig) {
        const sig = signal || killedSig;
        err(`killed by ${sig}`); res = { code: 128 + (SIG_NUM[sig] || 0), state: 'killed', reason: `killed by ${sig}`, startedAt };
      } else {
        err(`exit ${code}`); res = { code: code ?? 1, state: 'exit', reason: null, startedAt };
      }
      // We stopped this group: the leader may be gone while a TERM-ignoring
      // descendant still lives. Poll until the group is empty, or past the
      // grace deadline send KILL to the whole group, then finish. A command
      // that exited on its own is left alone.
      if (!(timedOut || stoppedFloor || killedSig) || !groupAlive(child.pid)) { finish(res); return; }
      const killAt = graceDeadline !== null ? graceDeadline : Date.now() + opts.graceMs;
      const poll = () => {
        if (!groupAlive(child.pid)) { finish(res); return; }
        if (Date.now() >= killAt) {
          killGroup(child.pid, 'SIGKILL');
          // Re-poll briefly so the KILL actually lands before finishing.
          const recheck = () => {
            if (!groupAlive(child.pid)) { finish(res); return; }
            if (Date.now() >= killAt + 2000) { finish(res); return; }
            setTimeout(recheck, 100);
          };
          setTimeout(recheck, 100); return;
        }
        setTimeout(poll, 100);
      };
      poll();
    });
  });
}
function writeResult(opts, res) {
  if (!opts.result) return;
  const data = {
    state: res.state, code: res.code,
    started_at: res.startedAt ? new Date(res.startedAt).toISOString() : null,
    ended_at: new Date().toISOString(), reason: res.reason ?? null,
  };
  const tmp = `${opts.result}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data) + '\n');
  fs.renameSync(tmp, opts.result);
}
function childArgsForDetach(argv, opts) {
  const head = argv.slice(0, opts.commandStart - 1);
  const tail = argv.slice(opts.commandStart);
  const valueOpts = new Set(['--after', '--before', '--disk', '--floor', '--mem-free', '--until', '--lock', '--wait', '--max', '--grace', '--result', '--detach']);
  const out = [];
  for (let i = 0; i < head.length; i++) {
    if (head[i] === '--detach') { i++; continue; }
    out.push(head[i]);
    if (valueOpts.has(head[i])) { out.push(head[i + 1]); i++; }
  }
  out.push('--detach-child', '--result', path.resolve(opts.detach), '--', ...tail);
  return out;
}
function spawnDetach(argv, opts) {
  const log = path.resolve(`${opts.detach}.log`);
  const resultPath = path.resolve(opts.detach);
  try { fs.writeFileSync(log, '', { flag: 'a' }); } catch (e) { fail2(`cannot create log file: ${log}: ${e.message}`); }
  const childArgs = childArgsForDetach(argv, opts);
  const mode = process.env.AUTOPILOT_WHEN_DETACH_MODE || 'auto';
  if (mode !== 'setsid') {
    const unit = `autopilot-when-${process.pid}-${Date.now()}`;
    const envArgs = [];
    for (const k of ['PATH', 'HOME', 'LANG', 'TMPDIR']) if (process.env[k]) envArgs.push(`--setenv=${k}=${process.env[k]}`);
    const r = spawnSync('systemd-run', ['--user', `--unit=${unit}`, '--collect',
      `--working-directory=${process.cwd()}`, `--property=StandardOutput=append:${log}`,
      `--property=StandardError=append:${log}`, ...envArgs, '--', process.execPath, __filename, ...childArgs],
      { encoding: 'utf8', timeout: 10000 });
    if (r.status === 0) { err(`detached via systemd pid/unit ${unit} result ${resultPath}`); return; }
    if (mode === 'systemd') fail2(`systemd-run --user failed: ${(r.stderr || r.error?.message || '').trim()}`);
  }
  const fd = fs.openSync(log, 'a');
  // Detached child leaves the caller session tree: scrub caller identity so
  // any fleet call from the detached command signs as its own process.
  const childEnv = { ...process.env };
  for (const k of ['CLAUDE_PID', 'CLAUDECODE', 'CLAUDE_CODE_SESSION_ID']) delete childEnv[k];
  const child = spawn('setsid', [process.execPath, __filename, ...childArgs],
    { detached: true, stdio: ['ignore', fd, fd], env: childEnv });
  fs.closeSync(fd);
  child.unref();
  err(`detached via setsid pid/unit ${child.pid} result ${resultPath}`);
}
async function runWhen(opts) {
  const start = Date.now();
  const deadline = start + opts.waitMs;
  let lastKey = null, interrupted = null, wakeSleep = null;
  const onWait = (sig) => { interrupted = sig; if (wakeSleep) { const w = wakeSleep; wakeSleep = null; w(); } };
  const waitHandlers = { SIGINT: () => onWait('SIGINT'), SIGTERM: () => onWait('SIGTERM'), SIGHUP: () => onWait('SIGHUP') };
  for (const s of Object.keys(waitHandlers)) process.once(s, waitHandlers[s]);
  const cleanup = () => { for (const s of Object.keys(waitHandlers)) process.removeListener(s, waitHandlers[s]); };
  const printWaiting = (pending) => {
    const key = pending.map(p => p.kind).sort().join(',');
    if (key !== lastKey) { err(`waiting: ${pending.map(p => p.detail).join('; ')}`); lastKey = key; }
  };
  const interruptedResult = () => {
    err(`not-started: interrupted by ${interrupted}`);
    return { code: 128 + (SIG_NUM[interrupted] || 0), state: 'not-started', reason: `interrupted by ${interrupted}`, startedAt: null };
  };
  const sleep = async () => {
    const ms = Math.min(envMs('AUTOPILOT_WHEN_POLL_MS', 5000), Math.max(0, deadline - Date.now()));
    if (ms <= 0) return;
    await new Promise((resolve) => {
      const timer = setTimeout(() => { if (wakeSleep === wake) wakeSleep = null; resolve(); }, ms);
      const wake = () => { clearTimeout(timer); resolve(); };
      wakeSleep = wake;
    });
  };
  try {
  while (true) {
    if (interrupted) return interruptedResult();
    let pending;
    try { pending = await checkConditions(opts); }
    catch (e) {
      if (interrupted) return interruptedResult();
      if (e && e.fatal) { err(e.fatal); return { code: 2, state: 'not-started', reason: e.fatal, startedAt: null }; }
      throw e;
    }
    if (interrupted) return interruptedResult();
    if (pending && pending.some(p => p.kind === 'before')) {
      err(`not-started: past --before ${opts.beforeRaw}`);
      return { code: 75, state: 'not-started', reason: `past --before ${opts.beforeRaw}`, startedAt: null };
    }
    if (pending) printWaiting(pending);
    if (!pending) {
      const res = await runCommand(opts);
      if (res.fatal) { if (interrupted) return interruptedResult(); err(res.fatal); return { code: 2, state: 'not-started', reason: res.fatal, startedAt: null }; }
      if (res.code === 'lock-busy') {
        if (interrupted) return interruptedResult();
        printWaiting([{ kind: 'lock', detail: `lock ${opts.lock} held by another process` }]);
        if (Date.now() >= deadline) {
          err(`not-started: lock ${opts.lock} still held after ${Math.round(opts.waitMs / 1000)}s`);
          return { code: 75, state: 'not-started', reason: `lock ${opts.lock} still held`, startedAt: null };
        }
        await sleep(); continue;
      }
      if (res.code === 'recheck') {
        if (interrupted) return interruptedResult();
        if (res.pending) printWaiting(res.pending);
        if (Date.now() >= deadline) {
          const reason = res.pending ? res.pending.map(p => p.detail).join('; ') : 'conditions not met';
          err(`not-started: ${reason}`);
          return { code: 75, state: 'not-started', reason, startedAt: null };
        }
        await sleep(); continue;
      }
      return res;
    }
    if (Date.now() >= deadline) {
      err(`not-started: conditions not met after ${Math.round(opts.waitMs / 1000)}s`);
      return { code: 75, state: 'not-started', reason: 'conditions not met', startedAt: null };
    }
    await sleep();
  }
  } finally {
    cleanup();
  }
}

async function main(argv) {
  const sep = argv.indexOf('--');
  const head = sep === -1 ? argv : argv.slice(0, sep);
  if (head.includes('--help') || head.includes('-h')) { process.stderr.write(HELP + '\n'); process.exit(0); }
  const opts = parseArgs(argv);
  if (opts.detach && opts.result) fail2('--detach and --result are mutually exclusive');
  if (opts.detach && fs.existsSync(opts.detach)) fail2(`result file already exists: ${opts.detach}`);
  if (opts.lock && !hasFlock()) fail2('flock not found (required by --lock)');
  if (opts.detach) { spawnDetach(argv, opts); process.exit(0); }
  const res = await runWhen(opts);
  try { writeResult(opts, res); } catch (e) { fail2(`cannot write result file: ${e.message}`); }
  process.exit(res.code);
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { HELP, main };
