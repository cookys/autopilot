#!/usr/bin/env node
'use strict';
// lane-pipe/readback.js — 24h Go/No-Go table (lane-pipe-cutover §5, unit u4 / S5).
//
// Pure read. Never writes the state directory, git, or fleet. Exit 0 prints GO when
// every row passes and the window has at least 5 terminal tickets. Exit 1 prints NO-GO.
// Exit 2 is usage. Each row is one line: <id> pass|fail <detail> evidence=<path>.
//
// --state <dir>   seat STATE (required)
// --runs-dir <dir>  AUTOPILOT_DISPATCH_RUNS_DIR when the usage ledger lives there
//
// Rows (plan §5, one source of truth; any fail is NO-GO):
//   cost             dispatch-usage ledger: call count ≤ 14 and median tokens ≤ 4_650_000
//                    (baseline 01M9JRP5TH85W6NATP2DBSAT2N). Files: <state>/dispatch-usage.jsonl,
//                    <state>/usage/dispatch-usage-*.jsonl, or --runs-dir the same names.
//                    Tokens are the sum of usage.input_tokens + usage.output_tokens
//                    (top-level input_tokens/output_tokens accepted). A row with no token
//                    numbers fails the row.
//   overage          <state>/refill-census.jsonl {at,target,active,reserved,eligible,started,reason}
//                    max(active+reserved) ≤ target on every row.
//   refill_converge  same census. eligible>0 and active+reserved<target requires started≥1
//                    on that row or the next. eligible=0 requires started=0.
//   redispatch       implement events for one (task, version). Count distinct ids from
//                    <state>/starts.jsonl, <state>/runs/**/*.child.json, and
//                    <state>/pipe.result lines `implement <task> <version> <id>`.
//                    redispatch_count = sum of max(0, n-1) must be 0. Missing all three fails.
//   orphan           <state>/git-task-refs.txt (one task id per line) against
//                    <state>/refill-claims/completion/<task>/*.json. A ref with no row,
//                    or a row whose stage is not merged|handed_in|readback, is an orphan.
//                    orphan_count must be 0. A missing refs file fails.
//   dual_run         <state>/process-audit.json {dual_run_process_count, sched_log_delta}
//                    both 0, AND <state>/rollback-order.jsonl mutual exclusion:
//                    a private_start is legal only after shared_stop, and a later
//                    shared_start is legal only after private_stop. Empty order file
//                    (shared-only window, no rollback) passes the order check.
//   repair           <state>/fixcap/*.json {rounds, cap, task}. rounds must be ≤ 2.
//                    rounds ≥ cap requires the ticket's <state>/outs/<task>.json waiting_on
//                    to be needs_review_escalation (or terminal escalated) and
//                    redispatch_after_escalation === 0. No fixcap file is legal (zero repairs).
//   restart          <state>/restart-audit.json {injected_crash_count, matched_rows,
//                    implement_redispatch}. matched_rows === injected_crash_count ≥ 1
//                    and implement_redispatch === 0. When refill-recover-order.jsonl
//                    exists, the first reconcile must precede the first archive.
//   readback         <state>/residue.json (repo-residue-sweep scan --json):
//                    needs_human_count === 0 (or needs_human length 0) and
//                    auto_closed / merged ≥ 0.8. Denominator is merged (fallback
//                    auto_closed+needs_human). Missing residue fails.
//   sample           unique tasks in <state>/outs/*.json whose terminal is set, ≥ 5.
//                    Printed after the nine rows. Below 5 forces NO-GO.
//
// Fleet-Task: 01MA5P35TD47ZYS64P6YQDVNYV

const fs = require('fs');
const path = require('path');

const CALL_CAP = 14;
const TOKEN_MEDIAN_CAP = 4650000;
const TERMINAL_STAGES = new Set(['merged', 'handed_in', 'readback']);
const SAMPLE_MIN = 5;

function usage() {
  process.stderr.write('usage: node scripts/lane-pipe/readback.js --state <dir> [--runs-dir <dir>]\n');
}

function parseArgs(argv) {
  const out = { state: '', runs: '' };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--state') out.state = argv[++i] || '';
    else if (a === '--runs-dir') out.runs = argv[++i] || '';
    else if (a === '--help' || a === '-h') { usage(); process.exit(0); }
    else { usage(); process.exit(2); }
  }
  if (!out.state) { usage(); process.exit(2); }
  return out;
}

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

function readJson(file) {
  const text = readText(file);
  if (text === null) return null;
  try { return JSON.parse(text); } catch { return null; }
}

function readJsonl(file) {
  const text = readText(file);
  if (text === null) return null;
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { rows.push(null); }
  }
  return rows;
}

function listFiles(dir, pred) {
  const out = [];
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return out; }
  for (const name of names) {
    const p = path.join(dir, name);
    let st;
    try { st = fs.statSync(p); } catch { continue; }
    if (st.isDirectory()) out.push(...listFiles(p, pred));
    else if (pred(name, p)) out.push(p);
  }
  return out;
}

function median(nums) {
  if (!nums.length) return null;
  const s = nums.slice().sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  if (s.length % 2) return s[mid];
  return (s[mid - 1] + s[mid]) / 2;
}

function rowTokens(row) {
  if (!row || typeof row !== 'object') return null;
  const usage = row.usage && typeof row.usage === 'object' ? row.usage : row;
  const inn = Number(usage.input_tokens);
  const out = Number(usage.output_tokens);
  if (!Number.isFinite(inn) || !Number.isFinite(out)) return null;
  return inn + out;
}

function usageFiles(state, runs) {
  const files = [];
  const direct = path.join(state, 'dispatch-usage.jsonl');
  if (fs.existsSync(direct)) files.push(direct);
  for (const dir of [path.join(state, 'usage'), runs].filter(Boolean)) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (name === 'dispatch-usage.jsonl' || /^dispatch-usage-\d{6}\.jsonl$/.test(name)) {
        files.push(path.join(dir, name));
      }
    }
  }
  return files;
}

function evalCost(state, runs) {
  const files = usageFiles(state, runs);
  if (!files.length) return { id: 'cost', ok: false, detail: 'missing usage ledger', evidence: path.join(state, 'dispatch-usage.jsonl') };
  const tokens = [];
  let calls = 0;
  for (const file of files) {
    const rows = readJsonl(file);
    if (!rows) return { id: 'cost', ok: false, detail: 'unreadable ' + file, evidence: file };
    for (const row of rows) {
      calls += 1;
      const t = rowTokens(row);
      if (t === null) return { id: 'cost', ok: false, detail: 'row missing tokens', evidence: file };
      tokens.push(t);
    }
  }
  const med = median(tokens);
  const ok = calls <= CALL_CAP && med !== null && med <= TOKEN_MEDIAN_CAP;
  return {
    id: 'cost', ok,
    detail: `calls=${calls} median_tokens=${med}`,
    evidence: files[0],
  };
}

function evalCensus(state) {
  const file = path.join(state, 'refill-census.jsonl');
  const rows = readJsonl(file);
  if (!rows || !rows.length) {
    return {
      overage: { id: 'overage', ok: false, detail: 'missing census', evidence: file },
      converge: { id: 'refill_converge', ok: false, detail: 'missing census', evidence: file },
    };
  }
  let maxWater = 0;
  let over = false;
  let convergeFail = '';
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!r || typeof r !== 'object') {
      over = true;
      convergeFail = 'bad census row';
      break;
    }
    const active = Number(r.active);
    const reserved = Number(r.reserved);
    const target = Number(r.target);
    const eligible = Number(r.eligible);
    const started = Number(r.started);
    if (![active, reserved, target, eligible, started].every(Number.isFinite)) {
      over = true;
      convergeFail = 'non-numeric census';
      break;
    }
    const water = active + reserved;
    if (water > maxWater) maxWater = water;
    if (water > target) over = true;
    if (eligible === 0) {
      if (started !== 0) convergeFail = `eligible=0 started=${started}`;
    } else if (water < target && started < 1) {
      const next = rows[i + 1];
      const nextStarted = next && Number(next.started);
      if (!(next && Number.isFinite(nextStarted) && nextStarted >= 1)) {
        convergeFail = 'eligible under target with started=0 and no next start';
      }
    }
  }
  return {
    overage: {
      id: 'overage', ok: !over,
      detail: `max_water=${maxWater}`,
      evidence: file,
    },
    converge: {
      id: 'refill_converge', ok: !convergeFail,
      detail: convergeFail || 'census converged',
      evidence: file,
    },
  };
}

function addImplement(map, task, version, id) {
  if (!task || version === undefined || version === null || version === '') return;
  const key = task + '\t' + String(version);
  if (!map.has(key)) map.set(key, new Set());
  map.get(key).add(String(id || key));
}

function evalRedispatch(state) {
  const starts = path.join(state, 'starts.jsonl');
  const pipe = path.join(state, 'pipe.result');
  const runs = path.join(state, 'runs');
  const map = new Map();
  let saw = false;
  const startRows = readJsonl(starts);
  if (startRows) {
    saw = true;
    startRows.forEach((r, i) => {
      if (!r) return;
      const phase = r.phase || r.role || 'implement';
      if (phase !== 'implement') return;
      addImplement(map, r.task, r.version, r.run_id || r.id || (r.at + '#' + i));
    });
  }
  for (const file of listFiles(runs, (name) => name.endsWith('.child.json') || name === 'child.json')) {
    const rec = readJson(file);
    if (!rec) continue;
    saw = true;
    const phase = rec.phase || rec.role || 'implement';
    if (phase !== 'implement') continue;
    addImplement(map, rec.task, rec.version, rec.run_id || rec.child || file);
  }
  const pipeText = readText(pipe);
  if (pipeText !== null) {
    saw = true;
    for (const line of pipeText.split('\n')) {
      const m = /^implement\s+(\S+)\s+(\S+)\s+(\S+)\s*$/.exec(line.trim());
      if (m) addImplement(map, m[1], m[2], m[3]);
    }
  }
  if (!saw) return { id: 'redispatch', ok: false, detail: 'missing implement ledger', evidence: starts };
  let extra = 0;
  for (const ids of map.values()) extra += Math.max(0, ids.size - 1);
  return { id: 'redispatch', ok: extra === 0, detail: `redispatch_count=${extra}`, evidence: fs.existsSync(starts) ? starts : pipe };
}

function completionStage(taskDir) {
  const files = listFiles(taskDir, (name) => name.endsWith('.json') && !name.endsWith('.journal.jsonl'));
  if (!files.length) return null;
  let stage = null;
  for (const file of files) {
    const row = readJson(file);
    if (!row || row.superseded_by) continue;
    stage = String(row.stage || '');
    if (!TERMINAL_STAGES.has(stage)) return stage || 'open';
  }
  return stage;
}

function evalOrphan(state) {
  const refs = path.join(state, 'git-task-refs.txt');
  const text = readText(refs);
  if (text === null) return { id: 'orphan', ok: false, detail: 'missing git-task-refs.txt', evidence: refs };
  let orphans = 0;
  const tasks = text.split('\n').map((l) => l.trim()).filter(Boolean);
  for (const task of tasks) {
    const stage = completionStage(path.join(state, 'refill-claims', 'completion', task));
    if (!stage || !TERMINAL_STAGES.has(stage)) orphans += 1;
  }
  return { id: 'orphan', ok: orphans === 0, detail: `orphan_count=${orphans}`, evidence: refs };
}

function evalRollback(file) {
  const rows = readJsonl(file);
  if (!rows) return 'missing rollback-order.jsonl';
  if (!rows.length) return '';
  let shared = false;
  let priv = false;
  for (const row of rows) {
    if (!row || typeof row.event !== 'string') return 'bad rollback event';
    if (row.event === 'shared_start') {
      if (priv) return 'shared started while private is up';
      shared = true;
    } else if (row.event === 'shared_stop') {
      shared = false;
    } else if (row.event === 'private_start') {
      if (shared) return 'private started before shared stop';
      priv = true;
    } else if (row.event === 'private_stop') {
      priv = false;
    } else return 'unknown rollback event ' + row.event;
  }
  return '';
}

function evalDual(state) {
  const audit = path.join(state, 'process-audit.json');
  const order = path.join(state, 'rollback-order.jsonl');
  const doc = readJson(audit);
  if (!doc) return { id: 'dual_run', ok: false, detail: 'missing process-audit.json', evidence: audit };
  const procs = Number(doc.dual_run_process_count);
  const delta = Number(doc.sched_log_delta);
  const orderErr = evalRollback(order);
  const ok = procs === 0 && delta === 0 && !orderErr;
  const detail = orderErr || `process_count=${procs} sched_log_delta=${delta}`;
  return { id: 'dual_run', ok, detail, evidence: orderErr ? order : audit };
}

function waitingOn(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') return String(value.kind || value.raw || '');
  return String(value);
}

function evalRepair(state) {
  const dir = path.join(state, 'fixcap');
  const files = listFiles(dir, (name) => name.endsWith('.json'));
  if (!files.length) return { id: 'repair', ok: true, detail: 'rounds=0', evidence: dir };
  for (const file of files) {
    const rec = readJson(file);
    if (!rec) return { id: 'repair', ok: false, detail: 'unreadable fixcap', evidence: file };
    const rounds = Number(rec.rounds);
    const cap = Number(rec.cap || 2);
    if (!Number.isFinite(rounds) || rounds > 2) {
      return { id: 'repair', ok: false, detail: `rounds=${rec.rounds}`, evidence: file };
    }
    if (Number.isFinite(cap) && rounds >= cap) {
      const task = rec.task || path.basename(file, '.json');
      const out = readJson(path.join(state, 'outs', task + '.json'));
      const wait = out ? waitingOn(out.waiting_on) : '';
      const terminal = out ? String(out.terminal || '') : '';
      const again = out ? Number(out.redispatch_after_escalation) : NaN;
      const escalated = wait === 'needs_review_escalation' || terminal === 'escalated';
      if (!escalated || again !== 0) {
        return { id: 'repair', ok: false, detail: 'cap without escalation stop', evidence: file };
      }
    }
  }
  return { id: 'repair', ok: true, detail: 'repair within cap', evidence: files[0] };
}

function evalRestart(state) {
  const file = path.join(state, 'restart-audit.json');
  const doc = readJson(file);
  if (!doc) return { id: 'restart', ok: false, detail: 'missing restart-audit.json', evidence: file };
  const injected = Number(doc.injected_crash_count);
  const matched = Number(doc.matched_rows);
  const again = Number(doc.implement_redispatch);
  let orderOk = true;
  const orderFile = path.join(state, 'refill-recover-order.jsonl');
  if (fs.existsSync(orderFile)) {
    const rows = readJsonl(orderFile) || [];
    const steps = rows.map((r) => r && r.step).filter(Boolean);
    const rec = steps.indexOf('reconcile');
    const arch = steps.indexOf('archive');
    orderOk = rec !== -1 && (arch === -1 || rec < arch);
  }
  const ok = injected >= 1 && matched === injected && again === 0 && orderOk;
  return {
    id: 'restart', ok,
    detail: `matched=${matched} injected=${injected} implement_redispatch=${again}`,
    evidence: file,
  };
}

function evalReadback(state) {
  const file = path.join(state, 'residue.json');
  const doc = readJson(file);
  if (!doc) return { id: 'readback', ok: false, detail: 'missing residue.json', evidence: file };
  const needs = Number.isFinite(Number(doc.needs_human_count))
    ? Number(doc.needs_human_count)
    : (Array.isArray(doc.needs_human) ? doc.needs_human.length : NaN);
  const merged = Number(doc.merged);
  const closed = Number(doc.auto_closed);
  const denom = Number.isFinite(merged) && merged > 0 ? merged : (Number.isFinite(closed) ? closed + (Number.isFinite(needs) ? needs : 0) : NaN);
  const rate = Number.isFinite(denom) && denom > 0 && Number.isFinite(closed) ? closed / denom : (Number.isFinite(doc.auto_close_rate) ? Number(doc.auto_close_rate) : NaN);
  const ok = needs === 0 && Number.isFinite(rate) && rate >= 0.8;
  return { id: 'readback', ok, detail: `needs_human=${needs} auto_close_rate=${rate}`, evidence: file };
}

function evalSample(state) {
  const dir = path.join(state, 'outs');
  const files = listFiles(dir, (name) => name.endsWith('.json'));
  const tasks = new Set();
  for (const file of files) {
    const rec = readJson(file);
    if (rec && rec.task && rec.terminal) tasks.add(rec.task);
  }
  const n = tasks.size;
  return { id: 'sample', ok: n >= SAMPLE_MIN, detail: `terminal=${n}`, evidence: dir };
}

function emit(r) {
  process.stdout.write(`${r.id} ${r.ok ? 'pass' : 'fail'} ${r.detail} evidence=${r.evidence}\n`);
}

function main() {
  const args = parseArgs(process.argv);
  const state = path.resolve(args.state);
  if (!fs.existsSync(state) || !fs.statSync(state).isDirectory()) {
    process.stderr.write(`readback: state dir missing: ${state}\n`);
    process.exit(2);
  }
  const census = evalCensus(state);
  const rows = [
    evalCost(state, args.runs),
    census.overage,
    census.converge,
    evalRedispatch(state),
    evalOrphan(state),
    evalDual(state),
    evalRepair(state),
    evalRestart(state),
    evalReadback(state),
  ];
  const sample = evalSample(state);
  for (const r of rows) emit(r);
  emit(sample);
  const go = rows.every((r) => r.ok) && sample.ok;
  process.stdout.write(go ? 'GO\n' : 'NO-GO\n');
  process.exit(go ? 0 : 1);
}

main();
