#!/usr/bin/env node
'use strict';
// usage-daily-report.js — one-page daily usage report (read only, no network, no ~/.claude).
//
//   node scripts/usage-daily-report.js [--dir <dir>]... [--skills-dir <dir>] [--json]
//
// Reads skill_usage/1 and dispatch_usage/1 rows (via usage-count.js collect: local state dir plus each --dir, the
// bundles dispatch-usage-push.sh sends) and hook-log*.jsonl from the same dirs (decision "block" rows, plain hook-log
// rows only; guard-stats is not read, it is millions of lines). With no --dir at all, every host subdirectory of the
// default usage inbox (usage-inbox-pull.js: <state dir>/usage-inbox/<host>/) is added automatically. Sections: last 24 h and last 7 days.
// Top three lines are fixed: 1 most blocked hooks, 2 skills never called, 3 three costliest skills (estimated load tokens).
// Skill calls count Skill-tool rows plus dispatch rows whose subagent_type names the skill (agent), once per run_id.
// Load tokens are an ESTIMATE: bytes of skills/<name>/SKILL.md / 4 * calls. Missing data is written "無資料", never invented.
// USAGE_REPORT_NOW (epoch ms) pins "now" for tests. Exit 0; bad arguments exit 2.
//
// Node >= 20.10, built-ins only.

const fs = require('fs');
const path = require('path');
const { stateDir } = require('./lib/state-dir');
const { collect, seatOf, engineOf } = require('./usage-count');

const HOUR = 3600000;
const DAY = 24 * HOUR;
const NO_DATA = '無資料';
const SUCCESS = new Set(['committed', 'reviewed', 'authored', 'advised']);
const RETRY_GAP_MS = 10 * 60000;

function parseArgs(argv) {
  const o = { dirs: [], json: false, skillsDir: path.join(__dirname, '..', 'skills') };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => { const v = argv[i + 1]; if (v === undefined || v.startsWith('--')) throw new RangeError(`${a} needs a value`); i += 1; return v; };
    if (a === '--dir') o.dirs.push(next());
    else if (a === '--skills-dir') o.skillsDir = next();
    else if (a === '--json') o.json = true;
    else throw new RangeError(`unknown argument ${a}`);
  }
  return o;
}

const bare = (s) => String(s).replace(/^.*:/, '');
const strOr = (v) => (typeof v === 'string' && v ? v : null);

// usage-count seatOf's last-resort bucket: a row written before dispatch-model-guard stamped seat/host/os_user.
// Labelled so the report tells pre-fix legacy rows apart from genuine unknowns (01M9DWW1Q36JCQ6TQKVRPDHSE2).
const seatLabel = (r) => { const s = seatOf(r); return s === '(unknown)' ? '(舊紀錄未歸戶)' : s; };

function listSkills(dir) {
  const out = new Map();
  let names;
  try { names = fs.readdirSync(dir); } catch (_) { return out; }
  for (const n of names) {
    try { out.set(n, fs.statSync(path.join(dir, n, 'SKILL.md')).size); } catch (_) { /* not a skill dir */ }
  }
  return out;
}

function hookRows(dirs) {
  const rows = [];
  for (const dir of dirs) {
    let names;
    try { names = fs.readdirSync(dir).filter((n) => /^hook-log.*\.jsonl$/.test(n)).sort(); } catch (_) { continue; }
    for (const n of names) {
      let text;
      try { text = fs.readFileSync(path.join(dir, n), 'utf8'); } catch (_) { continue; }
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        try {
          const r = JSON.parse(line);
          const t = Date.parse(r && r.at);
          if (r && typeof r === 'object' && Number.isFinite(t)) rows.push({ r, t });
        } catch (_) { /* torn line */ }
      }
    }
  }
  return rows;
}

const inc = (m, k, by = 1) => m.set(k, (m.get(k) || 0) + by);
const top = (m, n) => [...m.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, n);

// Blocks per hook, and retries: a block row followed by another row of the same session + tool + digest.sha16
// within RETRY_GAP_MS. Returns retries null when no block row carries session and digest (no data).
function hookStats(hooks, from, to) {
  const rows = hooks.filter((h) => h.t >= from && h.t <= to).sort((a, b) => a.t - b.t);
  const blocks = new Map();
  let keyed = 0;
  let retries = 0;
  const pending = new Map();
  for (const { r, t } of rows) {
    const key = r.session && r.digest && r.digest.sha16 ? `${r.session}\u0001${r.tool || ''}\u0001${r.digest.sha16}` : null;
    if (r.decision === 'block') {
      inc(blocks, strOr(r.hook) || '(unknown)');
      if (key) {
        keyed += 1;
        const prev = pending.get(key);
        if (prev !== undefined && t - prev <= RETRY_GAP_MS) retries += 1;
        pending.set(key, t);
      }
    }
  }
  const total = [...blocks.values()].reduce((a, b) => a + b, 0);
  return { total, retries: keyed ? retries : null, by_hook: Object.fromEntries(blocks) };
}

function build(dirs, skillsDir, now) {
  const all = collect(dirs, 36500, now);
  const sizes = listSkills(skillsDir);
  const hooks = hookRows(dirs);
  const called = new Set();
  const windows = {};
  const calls = []; // { t, seat, skill }
  for (const r of all.skills) { const t = Date.parse(r.ts); if (strOr(r.skill)) calls.push({ t, seat: seatLabel(r), skill: bare(r.skill) }); }
  for (const r of all.runs) {
    const st = strOr(r.subagent_type);
    if (!st) continue;
    const s = Number.isInteger(r.started_at) ? r.started_at : r.ended_at;
    calls.push({ t: s * 1000, seat: seatLabel(r), skill: bare(st) });
  }
  for (const c of calls) called.add(c.skill);
  for (const [label, span] of [['24h', DAY], ['7d', 7 * DAY]]) {
    const from = now - span;
    const perSeat = new Map(); const perSkill = new Map(); const tokSeat = new Map(); const tokSkill = new Map();
    for (const c of calls) {
      if (c.t < from || c.t > now) continue;
      inc(perSeat, `${c.seat}\u0001${c.skill}`);
      inc(perSkill, c.skill);
      const est = sizes.has(c.skill) ? Math.round(sizes.get(c.skill) / 4) : 0;
      inc(tokSeat, c.seat, est); inc(tokSkill, c.skill, est);
    }
    const eng = new Map();
    let running = 0;
    const agent = { done: 0, failed: 0, running: 0, fleet_task: 0, by_entry: new Map() };
    for (const r of all.runs) {
      const s = Number.isInteger(r.started_at) ? r.started_at : r.ended_at;
      if (s * 1000 < from || s * 1000 > now) continue;
      if (strOr(r.subagent_type) || strOr(r.entry)) {
        const bucket = r.status === 'done' || r.status === 'failed' || r.status === 'running' ? r.status : null;
        if (bucket) agent[bucket] += 1;
        if (strOr(r.fleet_task)) agent.fleet_task += 1;
        const entry = strOr(r.entry) || '(none)';
        const g = agent.by_entry.get(entry) || { entry, done: 0, failed: 0, running: 0, fleet_task: 0 };
        if (bucket) g[bucket] += 1;
        if (strOr(r.fleet_task)) g.fleet_task += 1;
        agent.by_entry.set(entry, g);
      }
      if (r.status === 'running') { running += 1; continue; }
      const e = eng.get(engineOf(r)) || { success: 0, failure: 0 };
      if (SUCCESS.has(r.status)) e.success += 1; else e.failure += 1;
      eng.set(engineOf(r), e);
    }
    windows[label] = {
      skill_calls: [...perSeat.entries()].map(([k, count]) => { const [seat, skill] = k.split('\u0001'); return { seat, skill, count }; })
        .sort((a, b) => (a.seat < b.seat ? -1 : a.seat > b.seat ? 1 : b.count - a.count || (a.skill < b.skill ? -1 : 1))),
      skill_total: top(perSkill, 1e9).map(([skill, count]) => ({ skill, count, est_load_tokens: tokSkill.get(skill) })),
      load_tokens_by_seat: top(tokSeat, 1e9).map(([seat, tokens]) => ({ seat, est_load_tokens: tokens })),
      hook_blocks: hookStats(hooks, from, now),
      dispatch_by_engine: [...eng.entries()].map(([engine, v]) => ({ engine, ...v })).sort((a, b) => (b.success + b.failure) - (a.success + a.failure) || (a.engine < b.engine ? -1 : 1)),
      dispatch_running: running,
      agent: {
        status: { done: agent.done, failed: agent.failed, running: agent.running },
        fleet_task: agent.fleet_task,
        by_entry: [...agent.by_entry.values()].sort((a, b) => (a.entry < b.entry ? -1 : 1)),
      },
    };
  }
  const never = [...sizes.keys()].filter((n) => !called.has(n)).sort();
  const w7 = windows['7d'];
  return { generated_at: new Date(now).toISOString(), skills_dir_count: sizes.size, never_called: never, windows };
}

function renderText(rep) {
  const w7 = rep.windows['7d'];
  const hb = top(new Map(Object.entries(w7.hook_blocks.by_hook)), 3);
  const costly = [...w7.skill_total].sort((a, b) => b.est_load_tokens - a.est_load_tokens || (a.skill < b.skill ? -1 : 1)).slice(0, 3).filter((x) => x.est_load_tokens > 0);
  const L = [];
  L.push(`1. 最常被擋(7天,hook): ${hb.length ? hb.map(([h, n]) => `${h} x${n}`).join(', ') : NO_DATA}`);
  L.push(`2. 零使用 skill(全部已讀紀錄): ${rep.never_called.length}/${rep.skills_dir_count} ${rep.never_called.length ? rep.never_called.join(', ') : '(無)'}`);
  L.push(`3. 最貴的三個(7天,skill 載入 token 估計): ${costly.length ? costly.map((x) => `${x.skill} ~${x.est_load_tokens}`).join(', ') : NO_DATA}`);
  for (const label of ['24h', '7d']) {
    const w = rep.windows[label];
    L.push('', `== 近 ${label === '24h' ? '24 小時' : '7 天'} ==`);
    L.push('-- 每席每個 skill 的呼叫次數 (Skill 工具列 + Agent subagent_type 列)');
    if (!w.skill_calls.length) L.push(`  ${NO_DATA}`);
    for (const g of w.skill_calls) L.push(`  ${g.seat}\t${g.skill}\t${g.count}`);
    L.push('-- 被 hook 擋下後重試');
    const hs = w.hook_blocks;
    L.push(`  擋下 ${hs.total} 次; 重試 ${hs.retries === null ? `${NO_DATA}(擋下列缺 session 或 digest.sha16 欄位)` : `${hs.retries} 次(同 session+tool+digest 在 10 分鐘內再被擋)`}`);
    for (const [h, n] of top(new Map(Object.entries(hs.by_hook)), 10)) L.push(`  ${h}\t${n}`);
    L.push('-- Agent 子代理 (entry / status / fleet_task)');
    const ag = w.agent;
    const agentN = ag.status.done + ag.status.failed + ag.status.running + ag.by_entry.length;
    if (!agentN) L.push(`  ${NO_DATA}`);
    else {
      L.push(`  status\tdone ${ag.status.done}\tfailed ${ag.status.failed}\trunning ${ag.status.running}`);
      L.push(`  fleet_task\t${ag.fleet_task}`);
      for (const g of ag.by_entry) L.push(`  entry\t${g.entry}\tdone ${g.done}\tfailed ${g.failed}\trunning ${g.running}\tfleet_task ${g.fleet_task}`);
    }
    L.push('-- 每席 skill 載入 token (估計 = SKILL.md 位元組/4 * 呼叫次數; 不是實測)');
    if (!w.load_tokens_by_seat.length) L.push(`  ${NO_DATA}`);
    for (const g of w.load_tokens_by_seat) L.push(`  ${g.seat}\t~${g.est_load_tokens}`);
    L.push(`-- 派工按引擎 (成功=${[...SUCCESS].join('/')}; 其餘結束狀態算失敗; 進行中 ${w.dispatch_running} 件不計)`);
    if (!w.dispatch_by_engine.length) L.push(`  ${NO_DATA}`);
    for (const g of w.dispatch_by_engine) L.push(`  ${g.engine}\t成功 ${g.success}\t失敗 ${g.failure}`);
  }
  return `${L.join('\n')}\n`;
}

function main(argv, env) {
  let o;
  try { o = parseArgs(argv); } catch (e) { process.stderr.write(`usage-daily-report: ${e.message}\n`); return 2; }
  const now = /^\d+$/.test(String(env.USAGE_REPORT_NOW || '')) ? Number(env.USAGE_REPORT_NOW) : Date.now();
  const inbox = path.join(stateDir(env), 'usage-inbox');
  // No --dir at all: read the usage-inbox-pull inbox (one subdirectory per host) as well.
  let inboxDirs = [];
  if (o.dirs.length === 0) {
    try { inboxDirs = fs.readdirSync(inbox).map((n) => path.join(inbox, n)).filter((d) => fs.statSync(d).isDirectory()); } catch (_) { /* no inbox yet */ }
  }
  const dirs = [...new Set([stateDir(env), ...o.dirs, ...inboxDirs])];
  const rep = build(dirs, o.skillsDir, now);
  process.stdout.write(o.json ? `${JSON.stringify(rep)}\n` : renderText(rep));
  return 0;
}

module.exports = { build, renderText, main, SUCCESS };

if (require.main === module) process.exitCode = main(process.argv.slice(2), process.env);
