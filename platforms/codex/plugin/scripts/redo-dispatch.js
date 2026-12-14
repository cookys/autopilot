#!/usr/bin/env node
// Re-dispatch a returned fleet task. FLEET_BIN, DISPATCH_HETERO and AUTOPILOT_LOCAL_SLOT_BIN allow
// isolated testing. A local-slot probe failure records one no_local_engine attempt instead of
// burning two dispatches; each attempt records exit_code, stderr head and a bounded reason.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

function parseJson(s) {
  const start = s.indexOf('{'), end = s.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error('missing JSON object');
  return JSON.parse(s.slice(start, end + 1));
}
function options(args) {
  const o = {};
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (key === '--detach') o.detach = true;
    else if (['--task', '--repo-root', '--base'].includes(key) && args[i + 1] && !args[i + 1].startsWith('--')) o[key.slice(2)] = args[++i];
    else throw new Error(`invalid argument: ${key}`);
  }
  if (!/^[0-9A-HJKMNP-TV-Z]{26}$/i.test(o.task || '') || !o['repo-root']) throw new Error('usage: --task <26-character ULID> --repo-root <clone> [--base <ref>] [--detach]');
  if (o.base && (!/^[A-Za-z0-9_]/.test(o.base) || o.base.includes('..'))) throw new Error('invalid base ref');
  return o;
}
function textOf(x) {
  if (typeof x === 'string') return x;
  if (!x || typeof x !== 'object') return '';
  return [x.note, x.text, x.content, x.output, x.failure_output].filter(v => typeof v === 'string').join('\n');
}
// A failure reason: the dispatch result's status when it is not a plain failure, then its
// reason / error_class / fell_back / fallback.reason / error, then the first token of stderr.
// Bounded to one token, never env values or secret values.
const REASON_TOKEN = /^[A-Za-z0-9_.-]{1,64}$/;
const STDERR_LIMIT = 300;
function reasonOf(result, run) {
  const status = typeof result.status === 'string' ? result.status.trim() : '';
  const candidates = [status && status !== 'failure' ? status : '',
    result.reason && typeof result.reason === 'object' ? result.reason.reason : result.reason,
    result.error_class, result.fell_back && result.fell_back.reason, result.fallback && result.fallback.reason,
    result.error, typeof run.stderr === 'string' ? run.stderr : ''];
  for (const c of candidates) {
    const s = typeof c === 'string' ? c.trim() : '';
    // A bounded token; a reason-like key/value pair ('no_free_slot', 'reason=engine_unavailable')
    // yields its value when one is present.
    const kv = s.match(/\breason=([A-Za-z0-9_.-]{1,64})/);
    if (kv && REASON_TOKEN.test(kv[1])) return kv[1];
    const m = s.match(/(?:^|[\s=:,])([A-Za-z0-9_.-]{1,64})(?:\s|=|:|,|$)/);
    if (m && REASON_TOKEN.test(m[1])) return m[1];
  }
  return 'dispatch_failed';
}
// The probe prints {choose,reason,detail}; its detail (endpoint_not_ready) or reason names the cause.
function probeReason(probe) {
  let doc = null; try { doc = parseJson(probe.stdout || ''); } catch (_) { doc = null; }
  const v = doc && (doc.detail || doc.reason);
  return typeof v === 'string' && REASON_TOKEN.test(v) ? v : reasonOf({ status: 'failure' }, probe);
}
function main() {
  const o = options(process.argv.slice(2));
  const start = Date.now();
  if (o.detach) {
    const dir = path.join(process.env.AUTOPILOT_STATE_DIR || path.join(os.homedir(), '.autopilot'), 'state', 'redo-dispatch');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const log = path.join(dir, `${o.task}-${start}.log`);
    const fd = fs.openSync(log, 'a', 0o600);
    const child = spawn(process.execPath, [__filename, ...process.argv.slice(2).filter(a => a !== '--detach')], { detached: true, stdio: ['ignore', fd, fd] });
    child.unref(); fs.closeSync(fd);
    console.log(JSON.stringify({ task: o.task, pid: child.pid, log, started_at_ms: start }));
    return;
  }
  const fleet = spawnSync(process.env.FLEET_BIN || 'fleet', ['task', 'show', o.task, '--json'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (fleet.error || fleet.status !== 0) throw new Error(`fleet task show failed: ${fleet.error?.message || fleet.status}`);
  const data = parseJson(fleet.stdout);
  const task = data.task && typeof data.task === 'object' ? data.task : data;
  const events = [...(Array.isArray(task.journal) ? task.journal : []), ...(Array.isArray(task.comments) ? task.comments : [])];
  const time = e => Date.parse(e.created_at || e.timestamp || e.at || e.updated_at || '') || 0;
  events.sort ( (a, b) => time(a) - time(b));
  const relevant = events.filter(e => /reopen|failed|ruling|result/i.test([e.type, e.event, e.action, e.result, e.status, e.tag, ...(Array.isArray(e.tags) ? e.tags : []), textOf(e)].join(' ')));
  const reason = relevant.length ? relevant[relevant.length - 1] : task.result;
  const all = [textOf(task.result), ...events.map(textOf)].filter(Boolean);
  let base = o.base;
  if (!base) {
    for (const s of all.slice().reverse()) {
      const match = s.match(/^Subject:\s*[^\s@]+@([0-9a-f]{7,40})\b/im);
      if (match) { base = match[1]; break; }
    }
  }
  if (!base) {
    for (const s of events.map(textOf).reverse()) {
      const match = s.match(/(?:branch|分支)\s*[:：]\s*[`"']?([A-Za-z0-9_][\w./-]*)/i);
      const candidate = match?.[1].replace(/\.+$/, '');
      if (candidate && !candidate.includes('..')) { base = candidate; break; }
    }
  }
  base ||= 'origin/develop';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redo-dispatch-'));
  const brief = path.join(dir, 'brief');
  fs.writeFileSync(brief, `Fleet-Task: ${o.task}\n\n${task.body || task.description || ''}\n\n退回原因與失敗輸出：\n${textOf(reason)}\n${textOf(task.result)}\n\n逐條修正；每條補上撤銷修正就會失敗的測試；不放寬閘門；最後一行 SCOPE: <改動檔>。\n禁止讀取使用者設定目錄、憑證、端點環境檔或轉錄。\n`, { mode: 0o600 });
  const branch = `redo/${o.task.slice(0, 10).toLowerCase()}-${Math.floor(start / 1000)}`;
  const attempts = [];
  // Preflight with the same local-slot probe resolve-dispatch.sh uses (scripts/lib/local-impl-slot.js
  // --probe-only --role implementer, which dispatch-hetero's local-first path consults). Not ready:
  // record no_local_engine once and do not burn two dispatch attempts on an unavailable engine.
  // AUTOPILOT_LOCAL_FIRST=0 skips the probe (dispatch-hetero then does not probe either).
  if ((process.env.AUTOPILOT_LOCAL_FIRST ?? '1') !== '0') {
    const slotBin = process.env.AUTOPILOT_LOCAL_SLOT_BIN || path.join(__dirname, 'lib', 'local-impl-slot.js');
    const probe = spawnSync(process.execPath, [slotBin, '--probe-only', '--role', 'implementer'],
      { encoding: 'utf8', timeout: 20000, maxBuffer: 4 * 1024 * 1024 });
    if (probe.status !== 0) {
      const probeErr = probe.error ? `spawn:${probe.error.code || 'error'}` : '';
      attempts.push({ model: null, status: 'no_local_engine', commit: null,
        exit_code: typeof probe.status === 'number' ? probe.status : null,
        stderr: (probeErr || String(probe.stderr ?? '')).slice(0, STDERR_LIMIT),
        reason: probeErr ? probeErr.split(':')[0] : probeReason(probe) });
      console.log(JSON.stringify({ task: o.task, attempts, branch, started_at_ms: start, ended_at_ms: Date.now() }));
      return;
    }
  }
  try {
    for (const model of ['qwen4-a3b', 'qwen-local']) {
      const args = ['--fleet-task', o.task, '--branch', branch, '--base', base, '--prompt-file', brief, '--repo-root', o['repo-root'], '--runner', 'local', '--model', model, '--timeout', '1800', '--no-campaign'];
      if (model === 'qwen-local') args.push('--effort', 'medium');
      const run = spawnSync(process.env.DISPATCH_HETERO || path.join(__dirname, 'dispatch-hetero.sh'), args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
      let result;
      // Parse stdout first: dispatch-hetero prints its result JSON even on a non-zero exit
      // (engine_unavailable etc.), and that JSON carries the reason. Only a crashed or non-JSON
      // run falls back to the plain-failure contract.
      try { result = parseJson(run.stdout || ''); } catch (_) { result = null; }
      if (run.error || !result || typeof result.status !== 'string') result = { status: 'failure', commit: null };
      // Only a committed attempt ends the chain: any other outcome, or a status that is not a
      // string, falls back to the next engine. Record why each attempt failed (exit code,
      // stderr head, parsed reason) so a redo failure is diagnosable from the result file alone.
      // committed counts only on a clean exit: a nonzero exit keeps its parsed details but falls back.
      const status = result.status === 'committed' && run.status !== 0 ? 'failure' : result.status;
      attempts.push({ model, status, commit: result.commit || null,
        exit_code: typeof run.status === 'number' ? run.status : null,
        stderr: (typeof run.stderr === 'string' ? run.stderr : String(run.stderr ?? '')).slice(0, STDERR_LIMIT),
        reason: reasonOf(status === result.status ? result : { ...result, status: 'failure' }, run) });
      if (status === 'committed') break;
    }
    console.log(JSON.stringify({ task: o.task, attempts, branch, started_at_ms: start, ended_at_ms: Date.now() }));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
try { main(); } catch (e) { console.error(`redo-dispatch: ${e.message}`); process.exitCode = 1; }
