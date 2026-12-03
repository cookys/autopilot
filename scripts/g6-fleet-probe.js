#!/usr/bin/env node
'use strict';
/**
 * g6-fleet-probe — P0 field probe for the G6 leak gates (plan project/plans/2026-12-04-g6-leak-gates.md).
 * Read-only: runs `fleet task show <id> --json` and `fleet tasks --all --json` (binary: $FLEET_BIN or `fleet`)
 * and checks the fields scripts/lib/g6-fleet-fields.js claims. Never writes to fleet.
 *
 *   node scripts/g6-fleet-probe.js --probe-fields [--task <26-char id>]   read back fields; exit 1 on a mismatch
 *   node scripts/g6-fleet-probe.js --fixtures                              print the fixtures the tests build
 *
 * Without --task the first open row of `fleet tasks --all --json` is shown. stderr: findings; exit 0 ok, 1 mismatch, 2 usage / fleet unreadable.
 */
const { spawnSync } = require('child_process');
const F = require('./lib/g6-fleet-fields.js');

function fleetJson(args, env) {
  const r = spawnSync(env.FLEET_BIN || 'fleet', args, { env, encoding: 'utf8', timeout: 60000, maxBuffer: 64 * 1024 * 1024 });
  if (r.error || r.status !== 0) return { error: `fleet ${args.join(' ')} failed: ${r.error ? r.error.message : `exit ${r.status}`}` };
  try { return { value: JSON.parse(r.stdout) }; } catch (e) { return { error: `fleet ${args.join(' ')} gave non-JSON output` }; }
}

// Pure: returns { problems: string[], notes: string[] } for a show object and a tasks list.
function checkFields(show, tasks) {
  const problems = [];
  const notes = [];
  for (const k of F.SHOW_REQUIRED) if (!(k in show)) problems.push(`show 缺欄位 ${k}`);
  const total = show.done_when && show.done_when.total;
  if (total > 0 && !Array.isArray(show.done_when_items)) problems.push('show.done_when.total > 0 但 done_when_items 不是陣列');
  else for (const it of F.itemsOf(show)) {
    if (typeof it.text !== 'string') problems.push('done_when item 缺 text');
    if ('ref' in it) problems.push('done_when item 出現 ref 欄位：計畫的 ref 以 evidence 為準，欄位已變，請重跑探針並更新 g6-fleet-fields.js');
  }
  if ('children' in show) notes.push('show 出現 children 欄位：可改用，並更新 g6-fleet-fields.js');
  if (!Array.isArray(tasks)) problems.push('fleet tasks --all --json 不是陣列');
  else {
    for (const k of F.TASKS_ROW_REQUIRED) if (tasks.length && !(k in tasks[0])) problems.push(`tasks 列缺欄位 ${k}`);
    const states = new Set(tasks.map((t) => t.state));
    const unknown = [...states].filter((s) => !F.OBSERVED_STATES.includes(s) && !F.TERMINAL_STATES.has(s));
    if (unknown.length) problems.push(`出現未登記的 state：${unknown.join(',')}`);
  }
  const withRef = F.itemsOf(show).filter(F.hasRef).length;
  notes.push(`done_when_items=${F.itemsOf(show).length} 其中有 evidence ref=${withRef}`);
  return { problems, notes };
}

function probeFields(argv, env, out, err) {
  const ti = argv.indexOf('--task');
  const tasks = fleetJson(['tasks', '--all', '--json'], env);
  if (tasks.error) { err(tasks.error); return 2; }
  let id = ti >= 0 ? argv[ti + 1] : null;
  if (!id) {
    const row = (Array.isArray(tasks.value) ? tasks.value : []).find((t) => t.state && !F.TERMINAL_STATES.has(t.state)) || (tasks.value || [])[0];
    id = row && row.task_id;
  }
  if (!id) { err('沒有可探測的單'); return 2; }
  const show = fleetJson(['task', 'show', id, '--json'], env);
  if (show.error) { err(show.error); return 2; }
  const { problems, notes } = checkFields(show.value, tasks.value);
  out(`probe task=${id} state=${show.value.state} show_keys=${Object.keys(show.value).length} tasks_rows=${Array.isArray(tasks.value) ? tasks.value.length : '?'}`);
  for (const n of notes) out(`note: ${n}`);
  for (const p of problems) err(`MISMATCH: ${p}`);
  out(problems.length ? '探針：欄位不符' : '探針：欄位吻合');
  return problems.length ? 1 : 0;
}

function main(argv = process.argv.slice(2), env = process.env, out = (s) => process.stdout.write(`${s}\n`), err = (s) => process.stderr.write(`${s}\n`)) {
  if (argv.includes('--probe-fields')) return probeFields(argv, env, out, err);
  if (argv.includes('--fixtures')) {
    const a = F.fakeId(1);
    out(JSON.stringify({ show: F.showFixture({ task_id: a, done_when_items: [F.doneWhenItem('a', 'sha'), F.doneWhenItem('b')] }), tasks: [F.tasksRow(F.fakeId(2), 'running', a)] }, null, 2));
    return 0;
  }
  err('usage: g6-fleet-probe.js --probe-fields [--task <id>] | --fixtures');
  return 2;
}

if (require.main === module) process.exitCode = main();
module.exports = { main, checkFields };
