#!/usr/bin/env node
'use strict';

// Receive locally, then explicitly publish a single UTC week's three tables.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { parseArgs } = require('node:util');
const { stateDir } = require('./lib/state-dir');
const { SCHEMA, validHost, weekStart, windowFor, transcriptKeys, cell } = require('./usage-week-collect');

function fail(message) { throw new Error(message); }
function mkdir(dir) { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); }

function fleet(args) {
  const p = spawnSync(process.env.FLEET_BIN || 'fleet', args, { stdio: 'ignore', timeout: 60000 });
  if (p.status !== 0) fail('fleet ' + args[0] + ' failed');
}

function locked(dir, fn) {
  mkdir(dir);
  const fd = fs.openSync(path.join(dir, '.lock'), 'a', 0o600);
  try {
    // flock locks the inherited open file description. Closing our fd releases it, including on exit.
    const lock = spawnSync('flock', ['-x', '-w', '90', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] });
    if (lock.status !== 0) fail('inbox lock unavailable');
    return fn();
  } finally { fs.closeSync(fd); }
}

function atomic(file, text, mode) {
  const tmp = path.join(path.dirname(file), '.' + randomUUID());
  try {
    fs.writeFileSync(tmp, text, { flag: 'wx', mode });
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
}

// The JSON attachment goes to another seat. Validate the count-only wire schema before storing or forwarding it.
const record = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const keysOnly = (v, keys) => record(v) && Object.keys(v).every(k => keys.includes(k));
const valuesMeet = (v, check) => record(v) && Object.values(v).every(check);
const flag = v => v === 'measured' || v === 'unavailable';
const isCell = c => keysOnly(c, ['value', 'flag', 'partial']) && (c.partial === undefined || c.partial === true) &&
  (c.flag === 'measured' ? Number.isSafeInteger(c.value) && c.value >= 0 : c.flag === 'unavailable' && c.value === null);
const countMap = m => valuesMeet(m, isCell);
const ledgerKeys = [...transcriptKeys, 'reasoning_tokens'];
const iso = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v) && Number.isFinite(Date.parse(v));
const tokenMap = m => keysOnly(m, ledgerKeys) && countMap(m);

function validSeat(s) {
  if (!keysOnly(s, ['skills', 'nodes', 'tokens_by_model', 'flags'])) return false;
  const f = s.flags;
  return countMap(s.skills) && countMap(s.nodes) && valuesMeet(s.tokens_by_model, tokenMap) &&
    keysOnly(f, ['transcript', 'attribution', 'unavailable_nodes', 'synthetic', 'missing_usage']) &&
    flag(f.transcript) && flag(f.attribution) && [f.unavailable_nodes, f.synthetic, f.missing_usage].every(isCell);
}

function validGroup(g) {
  if (!record(g)) return false;
  const { by_seat, ...usage } = g;
  return tokenMap(usage) && valuesMeet(by_seat, tokenMap);
}

function validBundle(b) {
  if (!keysOnly(b, ['schema', 'week', 'host', 'exported_at', 'seats', 'gates', 'dispatch', 'diagnostics', 'period']) ||
      b.schema !== SCHEMA || !validHost(b.host) || !iso(b.exported_at) || !valuesMeet(b.seats, validSeat)) return false;
  const g = b.gates, d = b.dispatch, p = b.period;
  return keysOnly(g, ['by_hook', 'flag']) && flag(g.flag) && countMap(g.by_hook) &&
    keysOnly(d, ['by_engine', 'unattributed', 'flag']) && flag(d.flag) &&
    valuesMeet(d.by_engine, models => valuesMeet(models, validGroup)) &&
    valuesMeet(d.unattributed, models => valuesMeet(models, tokenMap)) &&
    (!p || (keysOnly(p, ['start', 'end', 'sample']) && iso(p.start) && iso(p.end) && typeof p.sample === 'boolean')) &&
    (!b.diagnostics || valuesMeet(b.diagnostics, countMap));
}

function readBundle(file, expected) {
  const b = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!validBundle(b)) fail('invalid bundle');
  weekStart(b.week);
  if (expected && expected !== b.week) fail('bundle week mismatch');
  return b;
}

function add(root, args) {
  if (!/^[a-f0-9]{64}$/i.test(args.ref || '')) fail('invalid attachment reference');
  mkdir(root);
  let tmp;
  try {
    tmp = fs.mkdtempSync(path.join(root, '.incoming-'));
    const file = path.join(tmp, 'bundle.json');
    fleet(['fetch', args.ref, file]);
    const b = readBundle(file, args.week);
    if (b.period?.sample) fail('rolling sample in official inbox');
    const inbox = path.join(root, b.week);
    locked(inbox, () => {
      const dest = path.join(inbox, b.host + '.json');
      if (fs.existsSync(dest) && Date.parse(readBundle(dest, b.week).exported_at) >= Date.parse(b.exported_at)) return;
      fs.chmodSync(file, 0o600);
      fs.renameSync(file, dest);
    });
  } finally {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function missingHosts(hosts) {
  const names = (process.env.AUTOPILOT_USAGE_ROSTER || '').split(/[\s,]+/).filter(Boolean);
  if (!names.every(validHost)) fail('invalid roster');
  return [...new Set(names)].filter(n => !hosts.has(n)).sort();
}

function freshest(bundles) {
  const byHost = new Map();
  for (const b of bundles) {
    const old = byHost.get(b.host);
    if (!old || Date.parse(b.exported_at) > Date.parse(old.exported_at)) byHost.set(b.host, b);
  }
  return [...byHost.values()].sort((a, b) => a.host.localeCompare(b.host));
}

function sum(cells) {
  let known = null, partial = false;
  for (const c of cells) {
    if (c?.flag === 'measured' && Number.isSafeInteger(c.value) && c.value >= 0) known = (known ?? 0) + c.value;
    else partial = true;
    if (c?.partial) partial = true;
  }
  const result = cell(known);
  if (known !== null && partial) result.partial = true;
  return result;
}

const show = c => c?.flag === 'measured' ? c.value + ' 實測' + (c.partial ? ' + 數不到' : '') : '數不到';
const empty = flag => cell(flag === 'measured' ? 0 : null);
const esc = name => String(name).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  .replaceAll('|', '&#124;').replace(/[\r\n]/g, ' ');

function counts(map, flag) {
  const entries = Object.entries(map).sort(([a], [b]) => a.localeCompare(b));
  if (!entries.length) return show(empty(flag));
  const groups = new Map();
  for (const [name, c] of entries) {
    const label = show(c);
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(esc(name));
  }
  return [...groups].map(([label, names]) => names.join('、') + ' ' + label).join('<br>');
}

function render(week, bundles, sample) {
  const missing = missingHosts(new Set(bundles.map(b => b.host)));
  const parts = { skills: [], nodes: [], tokens: [], gates: [] };
  const activity = [], tokens = [], guards = [];
  function tokenRow(host, seat, runner, model, data, keys) {
    const values = keys.map(k => data[k]);
    // Reasoning, when separately available, is a detail of output and is not summed a second time.
    const subtotal = sum(transcriptKeys.map(k => data[k]));
    parts.tokens.push(subtotal);
    tokens.push([host, seat, runner, model, ...values.map(show), ...(keys.length === 4 ? ['—'] : []), show(subtotal)]);
  }
  for (const b of bundles) {
    const host = esc(b.host);
    for (const [seat, s] of Object.entries(b.seats)) {
      const owner = esc(seat) + (s.flags.attribution === 'measured' ? '（已歸席）' : '（歸席數不到）');
      const flag = s.flags.transcript;
      for (const field of ['skills', 'nodes']) parts[field].push(sum([empty(flag), ...Object.values(s[field])]));
      if (s.flags.unavailable_nodes?.value) parts.nodes.push(cell());
      activity.push([host, owner, counts(s.skills, flag), counts(s.nodes, flag), show(s.flags.unavailable_nodes)]);
      for (const [model, data] of Object.entries(s.tokens_by_model)) tokenRow(host, owner, 'claude', esc(model), data, transcriptKeys);
      if (!Object.keys(s.tokens_by_model).length || s.flags.missing_usage?.value) {
        const subtotal = s.flags.missing_usage?.value ? cell() : empty(flag);
        parts.tokens.push(subtotal);
        tokens.push([host, owner, 'claude', '—', '—', '—', '—', '—', '—', show(subtotal)]);
      }
      if (s.flags.synthetic?.value || s.flags.missing_usage?.value) {
        tokens.push([host, owner, 'claude', '排除筆數', '合成 ' + show(s.flags.synthetic),
          '缺 usage ' + show(s.flags.missing_usage), '—', '—', '—', '—']);
      }
    }
    for (const [runner, models] of Object.entries(b.dispatch.by_engine)) {
      for (const [model, group] of Object.entries(models)) {
        for (const [seat, data] of Object.entries(group.by_seat)) tokenRow(host, esc(seat), esc(runner), esc(model), data, ledgerKeys);
        const unassigned = Object.hasOwn(b.dispatch.unattributed, runner) && b.dispatch.unattributed[runner][model];
        if (unassigned) tokenRow(host, '未歸席', esc(runner), esc(model), unassigned, ledgerKeys);
      }
    }
    if (!Object.keys(b.dispatch.by_engine).length || b.dispatch.flag === 'unavailable') {
      const subtotal = empty(b.dispatch.flag);
      tokens.push([host, '派工帳本', '—', '—', '—', '—', '—', '—', '—', show(subtotal)]);
      parts.tokens.push(subtotal);
    }
    const g = b.gates;
    const gateTotal = sum([empty(g.flag), ...Object.values(g.by_hook)]);
    parts.gates.push(gateTotal);
    guards.push([host, counts(g.by_hook, g.flag), show(gateTotal)]);
  }
  for (const host of missing) {
    activity.push([host, '缺件', '數不到', '數不到', '數不到']);
    tokens.push([host, '缺件', '—', '—', '數不到', '數不到', '數不到', '數不到', '數不到', '數不到']);
    guards.push([host, '缺件', '數不到']);
    for (const values of Object.values(parts)) values.push(cell());
  }
  const totals = Object.fromEntries(Object.entries(parts).map(([k, cells]) => [k, sum(cells)]));
  const summary = '技能 ' + show(totals.skills) + '、節點 ' + show(totals.nodes) + '、token ' + show(totals.tokens) +
    '、閘門 ' + show(totals.gates) + '。缺件 ' + (missing.join('、') || '無');
  const row = fields => '| ' + fields.join(' | ') + ' |';
  function table(title, headers, rows) {
    return ['## ' + title, '', row(headers), row(headers.map(() => '---')), ...rows.map(row), ''].join('\n');
  }
  const markdown = ['# ' + week + ' 用量週報' + (sample ? '（樣張）' : ''), '', summary, '',
    table('技能與節點', ['主機', '席', '技能次數', '轉入節點次數', '節點數不到筆數'], activity),
    table('Token', ['主機', '席', '引擎', '模型', '輸入', '輸出', '快取讀', '快取寫', '推理', '合計'], tokens),
    table('閘門', ['主機', '各 hook 擋下次數', '合計'], guards)].join('\n');
  return { markdown, summary, json: { schema: 'usage-week-report/1', week, sample, missing, totals, bundles } };
}

function main() {
  const [cmd, ...argv] = process.argv.slice(2);
  const options = { week: { type: 'string' }, 'state-dir': { type: 'string' }, ref: { type: 'string' },
    send: { type: 'boolean' }, sample: { type: 'boolean' }, bundle: { type: 'string', multiple: true } };
  const args = parseArgs({ args: argv, options }).values;
  const root = path.resolve(args['state-dir'] || stateDir(), 'usage-week');
  if (args.week !== undefined) weekStart(args.week);
  if (cmd === 'add' && !args.send && !args.sample && !args.bundle) return add(root, args);
  if (!['missing', 'build'].includes(cmd) || args.ref || (cmd === 'missing' && (args.send || args.sample || args.bundle)) ||
      (!!args.sample !== !!args.bundle) || (args.sample && args.send)) fail('invalid command options');
  const samples = args.bundle?.map(file => readBundle(file, args.week));
  const week = args.week || samples?.[0].week || windowFor({}).week;
  if (samples?.some(b => b.week !== week)) fail('sample week mismatch');
  const inbox = path.join(root, week);
  locked(inbox, () => {
    const files = fs.readdirSync(inbox).filter(f => f.endsWith('.json'));
    if (cmd === 'missing') {
      for (const name of missingHosts(new Set(files.map(f => f.slice(0, -5))))) console.log(name);
      return;
    }
    const marker = path.join(inbox, 'sent');
    const pending = path.join(inbox, '.sending');
    if (args.send && fs.existsSync(marker)) return;
    if (args.send && fs.existsSync(pending)) fail('unconfirmed delivery; reconcile before retry');
    const bundles = freshest(samples || files.map(f => readBundle(path.join(inbox, f), week)));
    const report = render(week, bundles, !!args.sample);
    const out = path.join(inbox, args.sample ? 'sample' : 'output');
    mkdir(out);
    const md = path.join(out, 'usage-week.md'), json = path.join(out, 'usage-week.json');
    atomic(md, report.markdown, 0o644);
    atomic(json, JSON.stringify(report.json) + '\n', 0o644);
    if (args.send) {
      const to = process.env.AUTOPILOT_USAGE_PM_TO || '';
      if (!/^[a-z0-9][a-z0-9_.-]*(\/[a-z0-9][a-z0-9_.-]*){2}$/i.test(to)) fail('invalid AUTOPILOT_USAGE_PM_TO');
      if (/[a-f0-9]{64}/i.test(report.summary)) fail('invalid summary');
      // A crash after courier acceptance cannot safely be retried automatically.
      atomic(pending, new Date().toISOString() + '\n', 0o600);
      fleet(['send', to, report.summary, '--attach', md, '--attach', json]);
      fs.renameSync(pending, marker);
    }
    process.stdout.write(report.markdown);
  });
}

try { main(); }
catch (e) {
  // Input files and command output can contain private data. Print only our fixed diagnostics.
  const known = ['invalid attachment reference', 'invalid bundle', 'invalid week', 'bundle week mismatch',
    'rolling sample in official inbox', 'invalid roster', 'sample week mismatch', 'inbox lock unavailable',
    'unconfirmed delivery; reconcile before retry', 'invalid AUTOPILOT_USAGE_PM_TO', 'fleet fetch failed', 'fleet send failed'];
  console.error('usage-week-report: ' + (known.includes(e.message) ? e.message : 'invalid arguments, bundle, or I/O failure'));
  process.exitCode = 1;
}
