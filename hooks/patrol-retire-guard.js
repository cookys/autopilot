#!/usr/bin/env node
/**
 * patrol-retire-guard — PreToolUse/Bash + CronDelete
 * (default-on, inert until config `patrol_retire_guard` is true or AUTOPILOT_PATROL_RETIRE_GUARD=1)
 *
 * PM tracking-loss plan v3, M8/B3 "合法退役" (Fleet-Task 01M8NBBPZ1E5H01C4AD0X41TD6). The failure it blocks: a patrol job
 * (cron job or systemd --user unit) that still covers a duty is stopped or deleted while nothing else covers it, or the
 * would-be replacement is itself dead, so the duty silently stops being patrolled (E53-class loss).
 *
 * Only a REGISTERED job that is not already retired is protected; every other job id / unit passes untouched.
 * Targets: Bash `systemctl --user disable|stop [--now] UNIT...` (each UNIT) and CronDelete's job id (id | job_id | cron_id).
 *
 * Registry (JSON file, path = config `patrol_registry`):
 *   {"jobs":[{"id":"<cron job id or unit name>","kind":"cron|systemd","covers":"<duty name>",
 *             "period_s":<seconds between runs>,"retired_by_operator":false}]}
 *   A systemd id matches with or without a `.service`/`.timer` suffix. `period_s` is read from the replacement.
 * Heartbeat (path = config `patrol_heartbeat_state`, the PM's log/s-events.state.json after B1):
 *   {"_runs":{"<id>":{"at":"<ISO>","exit":0,"rows":N,"err_rows":0}}}
 *
 * Allow when the target is `retired_by_operator:true`, or when ALL hold: another registered job (different id) has the
 * same `covers`, is not retired, has a positive `period_s`, and its `_runs` entry is within 2 x period_s with exit 0 and
 * err_rows 0. Otherwise block and name what is missing. Unreadable registry/input/config -> fail-open (one stderr line, exit 0);
 * a protected target with an unreadable heartbeat is NOT fail-open: no readback means no replacement proof.
 *
 * SUNSET: P2 — courier `heartbeat_stale` and the fleet scheduler registry take over; remove this copy then.
 * Opt-out: AUTOPILOT_PATROL_RETIRE_GUARD=0.
 */
'use strict';

const fs = require('fs');
const { configPath } = require('../scripts/lib/config-path.js');

const norm = (s) => String(s).replace(/\.(service|timer)$/, '');

// Words of every simple command, quotes honoured, separators ; & | newline.
function commands(command) {
  const out = [];
  let words = [];
  let cur = null;
  const push = () => { if (cur !== null) { words.push(cur); cur = null; } };
  const end = () => { push(); if (words.length) out.push(words); words = []; };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (c === "'" || c === '"') {
      const j = command.indexOf(c, i + 1);
      const stop = j < 0 ? command.length : j;
      cur = (cur || '') + command.slice(i + 1, stop);
      i = stop;
    } else if (c === '\\' && i + 1 < command.length) { cur = (cur || '') + command[++i];
    } else if (c === ';' || c === '&' || c === '|' || c === '\n') { end();
    } else if (c === ' ' || c === '\t') { push();
    } else cur = (cur || '') + c;
  }
  end();
  return out;
}

function systemdTargets(command) {
  if (!/systemctl/.test(command)) return [];
  const targets = [];
  for (const w of commands(command)) {
    const at = w.findIndex((x) => x === 'systemctl' || x.endsWith('/systemctl'));
    if (at < 0) continue;
    const rest = w.slice(at + 1);
    if (!rest.includes('--user')) continue;
    const vi = rest.findIndex((x) => x === 'disable' || x === 'stop');
    if (vi < 0) continue;
    for (const x of rest.slice(vi + 1)) if (!x.startsWith('-')) targets.push({ id: x, kind: 'systemd' });
  }
  return targets;
}

function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }

function problemsFor(target, jobs, runs, now) {
  const me = jobs.find((j) => j.kind === target.kind && norm(j.id) === norm(target.id));
  if (!me || me.retired_by_operator === true) return null; // unregistered or operator-retired: not protected
  const others = jobs.filter((j) => j !== me && norm(j.id) !== norm(me.id) && j.covers === me.covers);
  if (!others.length) return [`沒有另一個登記的排程覆蓋「${me.covers}」`];
  const why = [];
  for (const o of others) {
    if (o.retired_by_operator === true) { why.push(`${o.id} 已標為退役`); continue; }
    if (!(o.period_s > 0)) { why.push(`${o.id} 缺 period_s`); continue; }
    const r = runs && runs[o.id];
    if (!r) { why.push(`${o.id} 沒有可讀回的心跳`); continue; }
    const age = (now - Date.parse(r.at)) / 1000;
    if (!(age <= 2 * o.period_s)) { why.push(`${o.id} 心跳過期（距今 ${Math.round(age)} 秒，超過 2 個週期 ${2 * o.period_s} 秒）`); continue; }
    if (r.exit !== 0 || r.err_rows !== 0) { why.push(`${o.id} 最近一次不成功（exit=${r.exit}, err_rows=${r.err_rows}）`); continue; }
    return null; // a valid replacement exists
  }
  return [`「${me.covers}」沒有有效替代：${why.join('；')}`];
}

function decide(input, env, now = Date.now()) {
  const tool = input && input.tool_name;
  const ti = (input && input.tool_input) || {};
  let targets = [];
  if (tool === 'CronDelete') {
    const id = ti.id || ti.job_id || ti.cron_id;
    if (id) targets = [{ id: String(id), kind: 'cron' }];
  } else if (tool === 'Bash' && typeof ti.command === 'string') targets = systemdTargets(ti.command);
  if (!targets.length) return null;
  const cfg = readJson(configPath({ env }));
  const jobs = (readJson(cfg.patrol_registry).jobs) || [];
  let runs = null;
  try { runs = readJson(cfg.patrol_heartbeat_state)._runs || null; } catch { runs = null; }
  const problems = [];
  for (const t of targets) { const p = problemsFor(t, jobs, runs, now); if (p) problems.push(`${t.id}：${p.join('；')}`); }
  return problems.length ? problems : null;
}

function enabled(env) {
  if (env.AUTOPILOT_PATROL_RETIRE_GUARD === '0') return false;
  if (env.AUTOPILOT_PATROL_RETIRE_GUARD === '1') return true;
  try {
    const file = configPath({ env });
    return fs.existsSync(file) && readJson(file).patrol_retire_guard === true;
  } catch { return false; }
}

function main() {
  const env = process.env;
  if (!enabled(env)) return;
  let input;
  try { input = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { return; }
  const problems = decide(input, env);
  if (!problems) return;
  process.stderr.write(`BLOCKED: 巡查排程退役被擋（它仍負責覆蓋某條巡查）：${problems.join('；')}。先登記並啟用有效的替代排程（兩個週期內 exit=0、err_rows=0），或由操作員在登記檔標 retired_by_operator:true。\n`);
  process.exit(2);
}

if (require.main === module) {
  try { main(); } catch (e) { process.stderr.write(`patrol-retire-guard: ${e.message}\n`); }
}

module.exports = { decide, systemdTargets };
