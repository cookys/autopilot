#!/usr/bin/env bash
# hotpath-p0l-measure.sh: rust-hotpath P0L live measurement (plan project/plans/2026-12-05-rust-hotpath.md, P0 / P0L).
# Two independent steps, run by ops on the live machine:
#   --step nonroot  (NO root, read-only)  per-hook latency p50/p95 on synthetic payloads in a sandbox, plus
#                                         cpu_s/hour and max RSS per hook from the guard-stats file (--stats-file).
#   --step root     (NEEDS root; run it with sudo yourself, this script never calls sudo)
#                                         execsnoop-bpfcc -T sampling, exec counts grouped by parent comm, named-parent share.
# Usage:
#   hotpath-p0l-measure.sh --step nonroot [--runs N] [--stats-file F] [--out F] [--dry-run]
#   sudo hotpath-p0l-measure.sh --step root --raw-out F [--duration S] [--out F] [--focus COMM] [--dry-run]
#   hotpath-p0l-measure.sh --step root --analyze-only RAWFILE [--out F] [--focus COMM]   (no root; re-analyse a capture)
# Exit: 0 ok, 64 usage, 77 root step without root, 1 measurement failed or bar not met (root step: named share < 90%).
set -u
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
usage() { echo "usage: hotpath-p0l-measure.sh --step nonroot|root [--runs N] [--stats-file F] [--duration S] [--raw-out F] [--analyze-only F] [--focus COMM] [--out F] [--dry-run]" >&2; exit 64; }
need() { [ "$1" -ge 2 ] || { echo "hotpath-p0l-measure: $2 needs a value" >&2; usage; }; }

step="" runs=20 stats="" out="" duration=1200 raw="" analyze="" focus="fleet" dry=0
while [ $# -gt 0 ]; do
  case "$1" in
    --step) need $# --step; step="$2"; shift 2 ;;
    --runs) need $# --runs; runs="$2"; shift 2 ;;
    --stats-file) need $# --stats-file; stats="$2"; shift 2 ;;
    --out) need $# --out; out="$2"; shift 2 ;;
    --duration) need $# --duration; duration="$2"; shift 2 ;;
    --raw-out) need $# --raw-out; raw="$2"; shift 2 ;;
    --analyze-only) need $# --analyze-only; analyze="$2"; shift 2 ;;
    --focus) need $# --focus; focus="$2"; shift 2 ;;
    --dry-run) dry=1; shift ;;
    *) echo "hotpath-p0l-measure: unknown argument" >&2; usage ;;
  esac
done
case "$step" in nonroot|root) ;; *) usage ;; esac
case "$runs" in ''|*[!0-9]*) usage ;; esac
case "$duration" in ''|*[!0-9]*) usage ;; esac
[ "$runs" -ge 1 ] && [ "$duration" -ge 1 ] || usage

# never print the home directory or the host name
redact() { sed -e "s|${HOME:-/nonexistent-home}|~|g"; }

if [ "$dry" = 1 ]; then
  if [ "$step" = nonroot ]; then
    echo "[dry-run] step nonroot (no root needed, read-only)"
    echo "[dry-run] latency: run each of Stop, PreToolUse, PostToolUse, UserPromptSubmit representative hooks $runs times on a synthetic payload in a sandbox"
    echo "[dry-run] stats: read ${stats:-<no --stats-file given: reported as no data>}" | redact
  else
    echo "[dry-run] step root (needs root; this script does not sudo)"
    if [ -n "$analyze" ]; then echo "[dry-run] analyse existing capture $analyze (focus comm: $focus)" | redact
    else echo "[dry-run] timeout $duration execsnoop-bpfcc -T > ${raw:-<--raw-out required>}" | redact; echo "[dry-run] group execs by parent comm, named share bar 90%, focus comm: $focus"; fi
  fi
  echo "[dry-run] summary output: ${out:-stdout}" | redact
  echo "[dry-run] nothing executed, nothing written"
  exit 0
fi

# Unset TMPDIR defaults to the fast data disk when the host has one (never the small root fs; lib/fast-tmp.sh).
[ -r "$ROOT/scripts/lib/fast-tmp.sh" ] && . "$ROOT/scripts/lib/fast-tmp.sh" && autopilot_fast_tmp_default || true

SB="$(mktemp -d "${TMPDIR:-/tmp}/bench-hotpath.XXXXXX")" || { echo "hotpath-p0l-measure: cannot create temp dir" >&2; exit 1; }
trap 'rm -rf "$SB"' EXIT

cat > "$SB/nonroot.js" <<'JS'
'use strict';
const fs = require('fs'); const os = require('os'); const path = require('path');
const { spawnSync } = require('child_process');
const [root, sb, runsArg, statsFile] = process.argv.slice(2);
const runs = Number(runsArg);
const pct = (sorted, p) => sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];
const round = (x) => Math.round(x * 1000) / 1000;

// one representative hook per event (first-class command of the event's registration in hooks/hooks.json)
const targets = [
  { event: 'Stop', rel: 'hooks/opt-in-multiplexer.js Stop' },
  { event: 'PreToolUse', rel: 'hooks/opt-in-multiplexer.js PreToolUse' },
  { event: 'PostToolUse', rel: 'hooks/post-tool-chain.js --parallel audit-log failure-escalation opt-in-multiplexer secret-output-redact suggest-compact pm-output-cap context-budget lease-progress-emit' },
  { event: 'UserPromptSubmit', rel: 'hooks/past-reference-recall.js' },
];
const work = path.join(sb, 'work'); fs.mkdirSync(work, { recursive: true });
const transcript = path.join(sb, 'transcript.jsonl');
fs.writeFileSync(transcript, [{ type: 'user', message: { role: 'user', content: 'hello' } }, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } }].map((l) => JSON.stringify(l)).join('\n') + '\n');
const env = { PATH: process.env.PATH, LANG: 'C', HOME: sb, XDG_STATE_HOME: path.join(sb, 'state'), XDG_CONFIG_HOME: path.join(sb, 'config'), XDG_RUNTIME_DIR: path.join(sb, 'run'), AUTOPILOT_GUARD_STATS: 'off', CLAUDE_PLUGIN_ROOT: root,
  AUTOPILOT_STOP_AUDIT: path.join(sb, 'stop-audit.jsonl'), AUTOPILOT_PATROL_NOTICES: path.join(sb, 'patrol-notices.jsonl'), AUTOPILOT_PATROL_ROLLUP_STATE: path.join(sb, 'patrol-rollup.json') };
for (const k of ['state', 'config', 'run']) fs.mkdirSync(path.join(sb, k), { recursive: true, mode: 0o700 });
const basePayload = { session_id: 'p0l-synthetic', transcript_path: transcript, cwd: work };
const payloads = {
  Stop: { ...basePayload, hook_event_name: 'Stop', stop_hook_active: false },
  PreToolUse: { ...basePayload, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } },
  PostToolUse: { ...basePayload, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'ls' }, tool_response: { stdout: '', stderr: '', interrupted: false } },
  UserPromptSubmit: { ...basePayload, hook_event_name: 'UserPromptSubmit', prompt: 'hello' },
};

const latency = [];
for (const t of targets) {
  const [hookRel, ...hookArgs] = t.rel.split(' ');
  const input = JSON.stringify(payloads[t.event]);
  const ms = []; let failed = 0; let nonzero = 0;
  for (let i = 0; i < runs; i++) {
    const t0 = process.hrtime.bigint();
    const r = spawnSync(process.execPath, [path.join(root, hookRel), ...hookArgs], { input, env, cwd: work, encoding: 'utf8', timeout: 60000 });
    const dt = Number(process.hrtime.bigint() - t0) / 1e6;
    if (r.error || r.signal || r.status === null) { failed++; continue; }
    if (r.status === 2) nonzero++; // hook denial (block) is a supported outcome
    else if (r.status !== 0) { failed++; continue; }
    ms.push(dt);
  }
  ms.sort((a, b) => a - b);
  latency.push({ event: t.event, hook: t.rel.split(' ')[0].replace(/^hooks\//, '').replace(/\.js$/, ''), n: ms.length, failed, nonzero_exit: nonzero,
    p50_ms: ms.length ? round(pct(ms, 0.5)) : null, p95_ms: ms.length ? round(pct(ms, 0.95)) : null });
}
const measureFailed = latency.some((l) => l.failed > 0 || l.n === 0);
if (measureFailed) process.stderr.write('measurement failed: spawn error, timeout, unexpected exit or no samples\n');

// guard-stats: rows written by hooks/_shared/hook-log.js recordStat
function aggregate(file) {
  if (!file) return { status: 'no_data', reason: 'no --stats-file given' };
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return { status: 'no_data', reason: 'stats file missing' };
    return { status: 'no_data', reason: `stats file unreadable (${e.code})` };
  }
  const by = new Map(); let skipped = 0; let skippedNoResource = 0; let tMin = Infinity; let tMax = -Infinity;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let r; try { r = JSON.parse(line); } catch { skipped++; continue; }
    if (!r || typeof r !== 'object' || typeof r.hook !== 'string' || !r.hook || typeof r.at !== 'string') { skipped++; continue; }
    // {"kind":"proc"} process rows (hooks/_shared/proc-row.js) are not guard runs; their CPU is
    // accounted by scripts/hook-cpu-window.sh and the rollup, not here.
    if (r.kind === 'proc') continue;
    const at = Date.parse(r.at);
    if (!Number.isFinite(at)) { skipped++; continue; }
    const u = r.cpu_user_s; const s = r.cpu_sys_s; const rss = r.max_rss_kb;
    if (![u, s, rss].every((x) => typeof x === 'number' && Number.isFinite(x) && x >= 0)) { skippedNoResource++; continue; }
    tMin = Math.min(tMin, at); tMax = Math.max(tMax, at);
    const e = by.get(r.hook) || by.set(r.hook, { runs: 0, cpu: 0, rss: 0 }).get(r.hook);
    e.runs++; e.cpu += u + s; e.rss = Math.max(e.rss, rss);
  }
  const valid = [...by.values()].reduce((a, e) => a + e.runs, 0);
  if (!valid) return { status: 'no_data', reason: 'no valid rows', skipped_malformed: skipped, skipped_no_resource_fields: skippedNoResource };
  const hours = (tMax - tMin) / 3.6e6;
  const hooks = [...by].sort((a, b) => b[1].cpu - a[1].cpu).map(([hook, e]) => ({ hook, runs: e.runs, cpu_s_total: round(e.cpu),
    cpu_s_per_hour: hours > 0 ? round(e.cpu / hours) : null, max_rss_kb: e.rss }));
  return { status: 'ok', rows: valid, skipped_malformed: skipped, skipped_no_resource_fields: skippedNoResource, window_hours: round(hours), hooks };
}
const stats = aggregate(statsFile || '');
if (stats.status === 'no_data') process.stderr.write(`無資料: ${stats.reason}\n`);
if (stats.skipped_malformed) process.stderr.write(`skipped ${stats.skipped_malformed} malformed stats line(s)\n`);
process.stdout.write(JSON.stringify({ step: 'nonroot', host_class: `${os.platform()}-${os.arch()}-${os.cpus().length}cpu`, at: new Date().toISOString(), runs, latency, stats }, null, 2) + '\n');
if (measureFailed) process.exitCode = 1;
JS

cat > "$SB/analyze.js" <<'JS'
'use strict';
// execsnoop-bpfcc -T columns: TIME (HH:MM:SS, or decimal seconds) PCOMM PID PPID RET ARGS ; group execs by the parent's comm.
const fs = require('fs'); const os = require('os');
const [rawFile, focus, live] = process.argv.slice(2);
const comm = new Map(); const counts = new Map(); const focusCounts = new Map();
let total = 0; let named = 0; let skipped = 0; let fTotal = 0; let fNamed = 0;
for (const line of fs.readFileSync(rawFile, 'utf8').split('\n')) {
  if (!line.trim() || /^\s*TIME/.test(line)) continue;
  const f = line.trim().split(/\s+/);
  const pid = Number(f[2]); const ppid = Number(f[3]);
  if (!/^(\d+(\.\d+)?|\d{2}:\d{2}:\d{2}(\.\d+)?)$/.test(f[0]) || !Number.isInteger(pid) || !Number.isInteger(ppid)) { skipped++; continue; }
  let parent = comm.get(ppid);
  // /proc names the parent as of NOW: only trusted when analysing right after a live capture on this host; an offline file counts unseen parents as unresolved
  if (!parent && live === '1') { try { parent = fs.readFileSync(`/proc/${ppid}/comm`, 'utf8').trim(); } catch { parent = null; } }
  comm.set(pid, f[1]);
  total++;
  const name = parent || '(unresolved)';
  counts.set(name, (counts.get(name) || 0) + 1);
  if (parent) named++;
  if (focus && f[1].includes(focus)) { fTotal++; if (parent) fNamed++; focusCounts.set(name, (focusCounts.get(name) || 0) + 1); }
}
const table = (m, n) => [...m].sort((a, b) => b[1] - a[1]).map(([parent_comm, count]) => ({ parent_comm, count, pct: n ? Math.round(count / n * 1000) / 10 : 0 }));
const share = (a, n) => (n ? Math.round(a / n * 1000) / 10 : null);
const res = { step: 'root', host_class: `${os.platform()}-${os.arch()}-${os.cpus().length}cpu`, at: new Date().toISOString(),
  execs: total, skipped_lines: skipped, by_parent: table(counts, total), named_share_pct: share(named, total),
  focus: { comm_contains: focus, execs: fTotal, by_parent: table(focusCounts, fTotal), named_share_pct: share(fNamed, fTotal) }, bar_pct: 90 };
const bN = focus ? fNamed : named; const bT = focus ? fTotal : total; // a given focus is authoritative: no fallback to all execs
res.pass = bT > 0 && bN * 100 >= 90 * bT; // unrounded counts; rounding is display only
process.stdout.write(JSON.stringify(res, null, 2) + '\n');
if (!total) { process.stderr.write('無資料: no exec lines parsed\n'); process.exit(1); }
if (focus && !fTotal) { process.stderr.write('無資料: --focus matched no execs\n'); process.exit(1); }
process.exit(res.pass ? 0 : 1);
JS

emit() { # $1 = json file
  if [ -n "$out" ]; then cp "$1" "$out" && echo "summary written to $out" | redact; else cat "$1"; fi
}

if [ "$step" = nonroot ]; then
  node "$SB/nonroot.js" "$ROOT" "$SB" "$runs" "$stats" > "$SB/result.json" || { echo "hotpath-p0l-measure: measurement failed" >&2; exit 1; }
  emit "$SB/result.json" || { echo "hotpath-p0l-measure: cannot write summary" >&2; exit 1; }
  exit 0
fi

# step root
if [ -n "$analyze" ]; then
  [ -r "$analyze" ] || { echo "hotpath-p0l-measure: capture file not readable" >&2; exit 64; }
  rawfile="$analyze"
else
  if [ "$(id -u)" -ne 0 ]; then echo "hotpath-p0l-measure: --step root needs root (run it with sudo); not attempting sudo" >&2; exit 77; fi
  [ -n "$raw" ] || { echo "hotpath-p0l-measure: --raw-out is required for capture" >&2; usage; }
  command -v execsnoop-bpfcc >/dev/null 2>&1 || { echo "hotpath-p0l-measure: execsnoop-bpfcc not installed" >&2; exit 1; }
  timeout "$duration" execsnoop-bpfcc -T > "$raw"
  rc=$?
  [ "$rc" = 0 ] || [ "$rc" = 124 ] || { echo "hotpath-p0l-measure: execsnoop-bpfcc failed (rc $rc)" >&2; exit 1; }
  rawfile="$raw"
fi
live=0; [ -z "$analyze" ] && live=1
node "$SB/analyze.js" "$rawfile" "$focus" "$live" > "$SB/result.json"; arc=$?
emit "$SB/result.json" || { echo "hotpath-p0l-measure: cannot write summary" >&2; exit 1; }
exit "$arc"
