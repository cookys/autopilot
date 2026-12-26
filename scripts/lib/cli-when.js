'use strict';
// autopilot when: run a command only once all conditions hold.
const fs = require('node:fs');
const os = require('node:os');
const { spawn, execFileSync } = require('node:child_process');

const HELP = `Usage: autopilot when [--after <time>] [--disk <path>:<GiB>] [--mem-free <GiB>]
                      [--lock <file>] [--wait <duration>] [--max <duration>] -- <command> [args...]
  --after <time>     HH:MM (local; past times are already true) or ISO-8601 with timezone
  --disk <path>:<GiB>  available space at <path> >= <GiB> (repeatable)
  --mem-free <GiB>   MemAvailable >= <GiB>
  --lock <file>      wait for exclusive flock on <file>; released when command ends
  --wait <duration>  max wait (default 2h)
  --max <duration>   max command runtime (default: no limit)
Durations: 30s, 10m, 2h. Polls every 5s (AUTOPILOT_WHEN_POLL_MS).
To limit a command's memory, write it as: heavy-run -m 8G -- <command>`;

const SIG_NUM = {};
for (const [name, num] of Object.entries(os.constants.signals)) SIG_NUM[name] = num;

function err(msg) { process.stderr.write(`when: ${msg}\n`); }
function fail2(msg) { err(msg); process.exit(2); }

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
function parseAfter(v) {
  const m = /^([01][0-9]|2[0-3]):([0-5][0-9])$/.exec(v);
  if (m) {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), now.getDate(), Number(m[1]), Number(m[2])).getTime();
  }
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.test(v)) {
    fail2(`invalid --after time: ${v} (expected HH:MM or ISO-8601 with timezone)`);
  }
  const t = Date.parse(v);
  if (!Number.isFinite(t)) fail2(`invalid --after time: ${v}`);
  return t;
}

function parseArgs(argv) {
  const opts = { disks: [], waitMs: 2 * 3600000, maxMs: null, afterMs: null, memGiB: null, lock: null };
  const take = (i, name) => { if (i + 1 >= argv.length) fail2(`--${name} requires a value`); return argv[i + 1]; };
  let i = 0;
  for (; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { i++; break; }
    if (a === '--after') { opts.afterMs = parseAfter(take(i, 'after')); i++; }
    else if (a === '--disk') {
      const v = take(i, 'disk'); i++;
      const idx = v.lastIndexOf(':');
      if (idx <= 0 || idx === v.length - 1) fail2(`invalid --disk value: ${v} (expected <path>:<GiB>)`);
      opts.disks.push({ path: v.slice(0, idx), gib: parseGiB(v.slice(idx + 1), 'disk') });
    }
    else if (a === '--mem-free') { opts.memGiB = parseGiB(take(i, 'mem-free'), 'mem-free'); i++; }
    else if (a === '--lock') { opts.lock = take(i, 'lock'); i++; }
    else if (a === '--wait') { opts.waitMs = parseDuration(take(i, 'wait'), 'wait'); i++; }
    else if (a === '--max') { opts.maxMs = parseDuration(take(i, 'max'), 'max'); i++; }
    else fail2(`unknown option: ${a}`);
  }
  if (i >= argv.length || argv.length - i === 0) fail2('missing -- <command>');
  opts.command = argv.slice(i);
  return opts;
}

function envMs(name, fallback) {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : fallback;
}
// Returns pending [{kind, detail}] or null when all conditions hold. Throws {fatal} for unreadable inputs.
function checkConditions(opts) {
  const now = Date.now();
  const pending = [];
  if (opts.afterMs !== null && now < opts.afterMs) {
    pending.push({ kind: 'after', detail: `after not reached (need ${new Date(opts.afterMs).toISOString()}, now ${new Date(now).toISOString()})` });
  }
  for (const d of opts.disks) {
    let st;
    try { st = fs.statfsSync(d.path); }
    catch (e) { throw { fatal: `cannot statfs ${d.path}: ${e.code || e.message}` }; }
    const avail = (st.bavail * st.bsize) / 1024 ** 3;
    if (avail < d.gib) pending.push({ kind: `disk:${d.path}`, detail: `disk ${d.path} available ${avail.toFixed(2)}GiB < ${d.gib}GiB` });
  }
  if (opts.memGiB !== null) {
    let text;
    try { text = fs.readFileSync('/proc/meminfo', 'utf8'); }
    catch (e) { throw { fatal: `cannot read /proc/meminfo: ${e.code || e.message}` }; }
    const m = /^MemAvailable:\s+(\d+)\s*kB/m.exec(text);
    if (!m) throw { fatal: 'MemAvailable not found in /proc/meminfo' };
    const avail = Number(m[1]) / 1024 / 1024;
    if (avail < opts.memGiB) pending.push({ kind: 'mem', detail: `mem-free available ${avail.toFixed(2)}GiB < ${opts.memGiB}GiB` });
  }
  return pending.length ? pending : null;
}
function hasFlock() {
  try { execFileSync('flock', ['--version'], { stdio: 'ignore' }); return true; }
  catch { return false; }
}
function killGroup(pid, sig) {
  try { process.kill(-pid, sig); } catch { try { process.kill(pid, sig); } catch {} }
}

// Resolves to an exit code, or 'lock-busy' when flock -n refused (no started marker seen).
function runCommand(opts) {
  return new Promise((resolve) => {
    const useLock = Boolean(opts.lock);
    const child = useLock
      ? spawn('flock', ['-n', '-o', '-E', '75', opts.lock, 'sh', '-c',
          'printf r >&3; exec 3>&-; exec "$@"', 'sh', ...opts.command],
          { detached: true, stdio: ['inherit', 'inherit', 'inherit', 'pipe'] })
      : spawn(opts.command[0], opts.command.slice(1), { detached: true, stdio: 'inherit' });
    const startTime = Date.now();
    let started = false, timedOut = false, maxTimer = null, graceTimer = null;
    const onSignal = (sig) => killGroup(child.pid, sig);
    const handlers = { SIGINT: () => onSignal('SIGINT'), SIGTERM: () => onSignal('SIGTERM'), SIGHUP: () => onSignal('SIGHUP') };
    for (const s of Object.keys(handlers)) process.once(s, handlers[s]);
    const finish = (code) => {
      if (maxTimer) clearTimeout(maxTimer);
      if (graceTimer) clearTimeout(graceTimer);
      for (const s of Object.keys(handlers)) process.removeListener(s, handlers[s]);
      resolve(code);
    };
    const markStarted = () => {
      if (started) return;
      started = true;
      err(`started ${new Date().toISOString()} after ${Math.round((Date.now() - startTime) / 1000)}s pid ${child.pid}`);
      if (opts.maxMs !== null) {
        maxTimer = setTimeout(() => {
          timedOut = true; killGroup(child.pid, 'SIGTERM');
          graceTimer = setTimeout(() => killGroup(child.pid, 'SIGKILL'), envMs('AUTOPILOT_WHEN_KILL_GRACE_MS', 10000));
        }, opts.maxMs);
      }
    };
    if (useLock && child.stdio && child.stdio[3]) child.stdio[3].once('data', markStarted);
    else markStarted();
    child.on('error', (e) => {
      if (useLock && !started) { finish('lock-busy'); return; }
      err('exit 127'); finish(127);
    });
    child.on('close', (code, signal) => {
      if (useLock && !started) { finish('lock-busy'); return; }
      if (timedOut) { err(`timed-out after ${Math.round((Date.now() - startTime) / 1000)}s`); finish(124); return; }
      if (signal) { err(`killed by ${signal}`); finish(128 + (SIG_NUM[signal] || 0)); return; }
      err(`exit ${code}`); finish(code ?? 1);
    });
  });
}

async function main(argv) {
  const sep = argv.indexOf('--');
  const head = sep === -1 ? argv : argv.slice(0, sep);
  if (head.includes('--help') || head.includes('-h')) { process.stderr.write(HELP + '\n'); process.exit(0); }
  const opts = parseArgs(argv);
  if (opts.lock && !hasFlock()) fail2('flock not found (required by --lock)');
  const start = Date.now();
  const deadline = start + opts.waitMs;
  let lastKey = null, interrupted = null;
  const onWait = (sig) => { interrupted = sig; };
  const waitHandlers = { SIGINT: () => onWait('SIGINT'), SIGTERM: () => onWait('SIGTERM'), SIGHUP: () => onWait('SIGHUP') };
  for (const s of Object.keys(waitHandlers)) process.once(s, waitHandlers[s]);
  const printWaiting = (pending) => {
    const key = pending.map(p => p.kind).sort().join(',');
    if (key !== lastKey) { err(`waiting: ${pending.map(p => p.detail).join('; ')}`); lastKey = key; }
  };
  while (true) {
    if (interrupted) { err(`not-started: interrupted by ${interrupted}`); process.exit(128 + (SIG_NUM[interrupted] || 0)); }
    let pending;
    try { pending = checkConditions(opts); }
    catch (e) { if (e && e.fatal) fail2(e.fatal); throw e; }
    if (pending) printWaiting(pending);
    if (!pending) {
      if (opts.lock) {
        const code = await runCommand(opts);
        if (code === 'lock-busy') {
          printWaiting([{ kind: 'lock', detail: `lock ${opts.lock} held by another process` }]);
          if (Date.now() >= deadline) { err(`not-started: lock ${opts.lock} still held after ${Math.round(opts.waitMs / 1000)}s`); process.exit(75); }
          await new Promise(r => setTimeout(r, Math.min(envMs('AUTOPILOT_WHEN_POLL_MS', 5000), Math.max(0, deadline - Date.now()))));
          continue;
        }
        for (const s of Object.keys(waitHandlers)) process.removeListener(s, waitHandlers[s]);
        process.exit(code);
      }
      for (const s of Object.keys(waitHandlers)) process.removeListener(s, waitHandlers[s]);
      process.exit(await runCommand(opts));
    }
    if (Date.now() >= deadline) { err(`not-started: conditions not met after ${Math.round(opts.waitMs / 1000)}s`); process.exit(75); }
    await new Promise(r => setTimeout(r, Math.min(envMs('AUTOPILOT_WHEN_POLL_MS', 5000), Math.max(0, deadline - Date.now()))));
  }
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { HELP, main };
