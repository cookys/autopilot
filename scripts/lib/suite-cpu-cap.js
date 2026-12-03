'use strict';
// suite-cpu-cap.js — mechanical CPU cap for the test suites on a Strix host (PM ruling 01M8Y1A7YM).
// Why: a full suite run pinned a Strix host's CPU (95C, :8099 inference throughput down 46%).
// Rules, applied by scripts/affected-suites.js (--run), scripts/post-merge-suite.sh and hooks/tests/run.sh:
//   1. On a Strix host (hostname in suite-cpu-cap.json "strix_hosts", or AUTOPILOT_SUITE_CAP_HOSTS=a,b) the
//      script re-execs itself under `nice -n 19 taskset -c 0-(N-1)`, N = floor(cpus/2) (AUTOPILOT_SUITE_CAP_CPUS=N
//      overrides). Not repeated when AUTOPILOT_SUITE_CAPPED=1 or the process is already niced to 19 with <= N cpus.
//   2. A full run (hooks/tests/run.sh without a filter) is refused there: "請改到別台（4124gs 或 ctl）跑".
//      Override: AUTOPILOT_SUITE_FULL_OVERRIDE=<reason>; the reason is appended to the audit log.
//   3. A full run stops itself after AUTOPILOT_SUITE_FULL_MAX_S seconds (default 600). This PM ruling wins over any
//      longer timeout rule elsewhere.
// Test seams: AUTOPILOT_SUITE_CAP_HOSTNAME replaces the hostname; AUTOPILOT_SUITE_CAP_LOG replaces the audit log path.
// CLI (for bash): `node suite-cpu-cap.js prefix` prints the exec prefix or nothing;
//   `full-guard` exits 0 (allowed) or 2 (refused, message on stderr); `max-s` prints the full-run limit.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const LOG_PATH = () => process.env.AUTOPILOT_SUITE_CAP_LOG || path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'autopilot', 'suite-cpu-cap.log');

function hostName() { return process.env.AUTOPILOT_SUITE_CAP_HOSTNAME || os.hostname(); }

function strixHosts() {
  const env = (process.env.AUTOPILOT_SUITE_CAP_HOSTS || '').trim();
  if (env) return env.split(',').map((s) => s.trim()).filter(Boolean);
  const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'suite-cpu-cap.json'), 'utf8'));
  return cfg.strix_hosts;
}

function isStrix() { return strixHosts().includes(hostName()); }

function capCpus() {
  const v = (process.env.AUTOPILOT_SUITE_CAP_CPUS || '').trim();
  if (/^[1-9][0-9]*$/.test(v)) return Number(v);
  return Math.max(1, Math.floor(os.cpus().length / 2));
}

function alreadyCapped() {
  if (process.env.AUTOPILOT_SUITE_CAPPED === '1') return true;
  const avail = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  return os.getPriority(0) >= 19 && avail <= capCpus();
}

// Exec prefix words, or [] when no cap applies (not a Strix host, or already capped).
function prefix() {
  if (!isStrix() || alreadyCapped()) return [];
  const words = ['nice', '-n', '19'];
  if (spawnSync('taskset', ['--version'], { stdio: 'ignore' }).status === 0) words.push('taskset', '-c', `0-${capCpus() - 1}`);
  return words;
}

// Re-run the current node script under the cap (affected-suites.js). Returns only when no cap applies.
function reexecIfNeeded() {
  const p = prefix();
  if (!p.length) return;
  const r = spawnSync(p[0], [...p.slice(1), process.execPath, ...process.argv.slice(1)], {
    stdio: 'inherit', env: { ...process.env, AUTOPILOT_SUITE_CAPPED: '1' },
  });
  process.exit(r.status === null ? 1 : r.status);
}

function audit(event, detail) {
  const f = LOG_PATH();
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.appendFileSync(f, `${new Date().toISOString()} host=${hostName()} ${event} ${detail}\n`);
}

// { ok:true } or { ok:false, message }.
function fullGuard() {
  if (!isStrix()) return { ok: true };
  const reason = (process.env.AUTOPILOT_SUITE_FULL_OVERRIDE || '').trim();
  if (reason) { audit('full-override', reason); return { ok: true }; }
  return { ok: false, message: '請改到別台（4124gs 或 ctl）跑：Strix 主機不跑全量套件，只跑 affected 範圍（affected-suites.js --jobs 2）。確需例外時設 AUTOPILOT_SUITE_FULL_OVERRIDE=<原因>（會寫稽核紀錄）。' };
}

function fullMaxSeconds() {
  const v = (process.env.AUTOPILOT_SUITE_FULL_MAX_S || '').trim();
  return /^[1-9][0-9]*$/.test(v) ? Number(v) : 600;
}

module.exports = { isStrix, capCpus, prefix, reexecIfNeeded, fullGuard, fullMaxSeconds, audit };

if (require.main === module) {
  const cmd = process.argv[2];
  if (cmd === 'prefix') process.stdout.write(prefix().join(' '));
  else if (cmd === 'full-guard') {
    const g = fullGuard();
    if (!g.ok) { process.stderr.write(`${g.message}\n`); process.exit(2); }
  } else if (cmd === 'max-s') process.stdout.write(String(fullMaxSeconds()));
  else { process.stderr.write('usage: suite-cpu-cap.js prefix|full-guard|max-s\n'); process.exit(2); }
}
