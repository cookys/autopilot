#!/usr/bin/env node
'use strict';
// Summarize local autopilot evidence without running hooks or opening transcripts.
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const manifest = require('../hooks/hooks.json');
const chain = require('../hooks/post-tool-chain-lib');
const stop = require('../hooks/stop-aggregator-lib');
const logs = require('../hooks/_shared/hook-log');

function inventory() {
  const members = new Map();
  for (const [event, groups] of Object.entries(manifest.hooks)) {
    for (const { hooks } of groups) for (const { command } of hooks) {
      const [, stem, tail] = command.match(/\/hooks\/([\w-]+)\.(?:js|sh)(.*)$/);
      const args = tail.trim().split(/\s+/).filter(Boolean);
      let dispatcher = '直接';
      let names = [stem];
      if (stem === 'fleet-hook-run') names = [args[0]];
      if (stem === 'post-tool-chain' || stem === 'stop-aggregator') {
        const mode = args[0]?.startsWith('--') ? args.shift() : '';
        dispatcher = [stem, mode].filter(Boolean).join(' ');
        const table = stem === 'stop-aggregator' ? stop.MEMBERS :
          mode === '--pre' ? chain.PRE_MEMBERS : mode === '--parallel' ? chain.PARALLEL_MEMBERS : chain.MEMBERS;
        names = args.length ? args : table;
        if (names.some(n => !table.includes(n))) throw Error('Unknown member in ' + command);
      }
      for (const member of names) {
        if (!members.has(member)) members.set(member, { member, registrations: [], evidence: {}, times: [] });
        const row = members.get(member);
        if (!row.registrations.some(r => r.event === event && r.dispatcher === dispatcher))
          row.registrations.push({ event, dispatcher });
      }
    }
  }
  return members;
}

const advisoryOwners = {
  'version-drift': 'version-drift-check', 'context-budget-t1': 'context-budget',
  'compact-summary-lost-state': 'state-checkpoint'
};

function safeTarget(file) {
  const forbidden = p => path.resolve(p).split(path.sep).includes('.claude');
  if (forbidden(file)) throw Error('Excluded source path');
  try {
    const target = fs.realpathSync(file);
    if (forbidden(target)) throw Error('Excluded source target');
    return target;
  } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}

async function consume(source, members, start, end) {
  if (!source.path) return;
  const file = safeTarget(source.path);
  if (!file) return;
  if (!fs.statSync(file).isFile()) throw Error('Expected a regular file');
  const input = fs.createReadStream(file, { encoding: 'utf8' });
  for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
    let r;
    try { r = JSON.parse(line); } catch { source.invalid++; continue; }
    const ts = Date.parse(r?.at ?? r?.ts);
    if (!Number.isFinite(ts)) { source.invalid++; continue; }
    if (source.first === null || ts < source.first) source.first = ts;
    if (source.last === null || ts > source.last) source.last = ts;
    if (ts < start || ts > end) continue;
    const member = source.member || (source.kind === 'advisories' ? advisoryOwners[r.kind] || r.kind : r.hook || r.gate);
    const row = members.get(member);
    if (!row) continue;
    const kind = source.kind;
    const result = kind === 'runs' ? r.result : kind === 'stop' ? r.verdict : r.decision;
    if (['runs', 'decisions', 'stop'].includes(kind) && (typeof result !== 'string' || result === 'override')) continue;
    const e = row.evidence[kind] ??= { rows: 0, blocks: 0, rewrites: 0, warnings: 0 };
    e.rows++;
    if (result === 'block' || result === 'deny') e.blocks++;
    else if (kind === 'autofill' || result === 'rewrite' || r.intercepted === true) e.rewrites++;
    else if (result === 'warn') e.warnings++;
    if (kind === 'runs' && Number.isFinite(r.seconds) && r.seconds >= 0) row.times.push(r.seconds);
  }
  for (const k of ['first', 'last']) if (source[k] !== null) source[k] = new Date(source[k]).toISOString();
}

function summarize(row) {
  const { runs, decisions, stop: audit } = row.evidence;
  row.calls = runs?.rows ?? null;
  // Decisions and Stop audits can overlap run rows. Never add their counts.
  row.blocks = Math.max(runs?.blocks || 0, decisions?.blocks || 0, audit?.blocks || 0);
  row.rewrites = Math.max(runs?.rewrites || 0, decisions?.rewrites || 0, row.evidence.autofill?.rows || 0);
  if (!runs && !decisions && !audit) row.blocks = null;
  if (!runs && !decisions && !row.evidence.autofill) row.rewrites = null;
  row.hints = runs && !runs.warnings && !decisions?.warnings &&
    !row.registrations.some(r => r.dispatcher === 'stop-aggregator') ? 0 : null;
  // This guard only writes additionalContext on the stdout path classified as warn.
  if (['no-op-rerun-guard', 'bash-workdir-prefix'].includes(row.member) && runs) row.hints = runs.warnings;
  const times = row.times.sort((a, b) => a - b);
  const n = times.length;
  row.timedCalls = n;
  row.medianSeconds = n ? (times[Math.floor((n - 1) / 2)] + times[Math.floor(n / 2)]) / 2 : null;
  row.p95Seconds = n ? times[Math.ceil(n * 0.95) - 1] : null;
  delete row.times;
  return row;
}

async function main() {
  const args = process.argv.slice(2);
  let days = 14, json = false;
  while (args.length) {
    const arg = args.shift();
    if (arg === '--json') json = true;
    else if (arg === '--days') days = Number(args.shift());
    else throw Error('usage: hook-member-stats.js [--days N] [--json]');
  }
  if (!Number.isSafeInteger(days) || days < 1) throw Error('Expected positive integer days');
  const end = Date.now(), start = end - days * 86400000;
  const members = inventory();
  const sources = [];
  const env = process.env;
  const home = require('node:os').homedir();
  const state = path.dirname(stop.auditPath({ HOME: home, XDG_STATE_HOME: env.XDG_STATE_HOME }));
  const inputs = [
    ['runs', logs.statsPath()], ['decisions', logs.logPath()], ['stop', stop.auditPath(env)],
    ['autofill', path.join(env.PM_INTAKE_AUDIT_DIR || path.join(home, '.autopilot/pm-intake-c'), 'autofill.jsonl'), 'pm-intake-c'],
    ['receipt', env.PLAN_RECEIPT_AUDIT || path.join(state, 'plan-receipt-audit.jsonl'), 'plan-receipt'],
    ['unresolved', env.PM_UNRESOLVED_BODY_LOG || path.join(state, 'unresolved-body.jsonl'), 'pm-intake-c'],
    ['dispatch', path.join(env.AUTOPILOT_STATE_DIR || path.join(home, '.local/state/autopilot'), 'brain-tier-dispatch.jsonl'), 'dispatch-model-guard']
  ];
  const liveRoots = env.AUTOPILOT_LIVE_DIR ? [env.AUTOPILOT_LIVE_DIR] : [
    path.join(env.XDG_RUNTIME_DIR || '/run/user/' + process.getuid?.(), 'autopilot'),
    '/dev/shm/autopilot-' + process.getuid?.(), '/tmp/autopilot-' + process.getuid?.(), path.join(home, '.autopilot')
  ];
  for (const root of liveRoots) {
    const dir = safeTarget(path.join(root, 'advisories'));
    if (dir) for (const name of fs.readdirSync(dir).sort()) {
      if (name.endsWith('.jsonl')) inputs.push(['advisories', path.join(dir, name)]);
    }
  }
  for (const [kind, file, member] of inputs) {
    const source = { kind, member, path: file && path.resolve(file), first: null, last: null, invalid: 0 };
    await consume(source, members, start, end);
    sources.push(source);
  }
  const rows = [...members.values()].map(summarize).sort((a,b) => a.member.localeCompare(b.member));
  const report = { start: new Date(start).toISOString(), end: new Date(end).toISOString(), sources, members: rows,
    zero: rows.filter(r => (r.calls || r.evidence.decisions) && r.blocks === 0 && r.rewrites === 0).map(r => r.member),
    missing: rows.filter(r => !Object.keys(r.evidence).length).map(r => r.member) };
  if (json) console.log(JSON.stringify(report, null, 2));
  else console.log(markdown(report, days));
}

function displayPath(file) {
  if (!file) return '停用';
  const roots = [[require('node:os').homedir(), '~'], [process.env.XDG_RUNTIME_DIR, '$XDG_RUNTIME_DIR']];
  for (const [root, alias] of roots) {
    if (root && file.startsWith(root + path.sep)) return alias + file.slice(root.length);
  }
  return file.replace(/^\/run\/user\/\d+\//, '/run/user/$UID/');
}

function markdown(r, days) {
  const lines = ['# 掛鉤成員量測', '', '指令：`node scripts/hook-member-stats.js --days ' + days + '`',
    '', r.start + ' 至 ' + r.end + '（UTC）；主機以外未計。', '',
    '僅計可觀測記錄。跨事件共用的成員合列。呼叫數是執行記錄筆數；若父子程序皆記錄，可能重複。擋停與改寫取各來源相應筆數最大值，單位為記錄；規則命中可能一呼叫多筆。Stop 成員回傳 block 後仍可能被匯總器放行。',
    'warn 混含 additionalContext 與 systemMessage，Stop 的 pass 亦未區分提示。無法辨別時標未知。advisory sink 記排隊文字，不能證明已注入。耗時單位為秒，p95 取最近秩。', '',
    '## 資料源', ''];
  for (const s of r.sources) lines.push('- ' + s.kind + '：' + displayPath(s.path) + '，' +
    (s.first ? s.first + ' 至 ' + s.last : '無日期記錄') + '，無效列 ' + s.invalid);
  lines.push('', '| 成員 | 事件 | 多工器 | 呼叫數 | 擋停數 | 改寫數 | 提示數 | 耗時中位數 | p95 | 資料源 |',
    '|---|---|---|---:|---:|---:|---:|---:|---:|---|');
  for (const m of r.members) {
    const fields = [m.member, ...['event', 'dispatcher'].map(k => m.registrations.map(x => x[k]).join('<br>')),
      m.calls, m.blocks, m.rewrites, m.hints, m.medianSeconds ?? '無耗時資料', m.p95Seconds ?? '無耗時資料',
      Object.keys(m.evidence).join(', ') || '無記錄，攔下次數未知'];
    lines.push('| ' + fields.map(x => x ?? '未知').join(' | ') + ' |');
  }
  lines.push('', '## 攔下 0 次且有記錄（限已記錄的呼叫）', '', r.zero.join('、') || '無',
    '', '## 無記錄', '', r.missing.join('、') || '無');
  return lines.join('\n');
}

main().catch(e => { console.error(e.message); process.exitCode = 1; });
