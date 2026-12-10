#!/usr/bin/env node
'use strict';

// Receive locally, then explicitly publish a single UTC week's three tables.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { parseArgs } = require('node:util');
const { stateDir } = require('./lib/state-dir');
const { SCHEMA, validHost, validSeatName, name, weekStart, windowFor, transcriptKeys, cell, fillSkillRows, commandKeys } = require('./usage-week-collect');

function fail(message) { throw new Error(message); }
function mkdir(dir) { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); }

function fleet(args) {
  const p = spawnSync(process.env.FLEET_BIN || 'fleet', args, { stdio: 'ignore', timeout: 60000 });
  if (p.status !== 0) throw new Error('fleet ' + args[0] + ' failed', { cause: p.error });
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
const namedMap = (v, check, validKey = name) =>
  record(v) && Object.entries(v).every(([key, value]) => validKey(key) && check(value));
const flag = v => v === 'measured' || v === 'unavailable';
const isCell = c => keysOnly(c, ['value', 'flag', 'partial']) && (c.partial === undefined || c.partial === true) &&
  (c.flag === 'measured' ? Number.isSafeInteger(c.value) && c.value >= 0 : c.flag === 'unavailable' && c.value === null);
const countMap = m => namedMap(m, isCell);
const ledgerKeys = [...transcriptKeys, 'reasoning_tokens'];
const tokenMap = m => keysOnly(m, ledgerKeys) && countMap(m);

function iso(v) {
  if (typeof v !== 'string') return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3}0*)?)?(?:Z|[+-]\d{2}:?\d{2})$/.exec(v);
  if (!match) return false;
  const month = Number(match[2]) - 1, day = Number(match[3]);
  const date = new Date(0);
  date.setUTCFullYear(Number(match[1]), month, day);
  return date.getUTCMonth() === month && date.getUTCDate() === day && Number.isFinite(Date.parse(v));
}

function validSeat(s) {
  if (!keysOnly(s, ['skills', 'nodes', 'commands', 'tokens_by_model', 'flags'])) return false;
  const f = s.flags;
  if (s.commands !== undefined && !(keysOnly(s.commands, commandKeys) && commandKeys.every(k => isCell(s.commands[k])))) return false;
  return countMap(s.skills) && countMap(s.nodes) && namedMap(s.tokens_by_model, tokenMap) &&
    keysOnly(f, ['transcript', 'attribution', 'unavailable_nodes', 'synthetic', 'missing_usage']) &&
    flag(f.transcript) && flag(f.attribution) && [f.unavailable_nodes, f.synthetic, f.missing_usage].every(isCell);
}

function validGroup(g) {
  if (!record(g)) return false;
  const { by_seat, ...usage } = g;
  return tokenMap(usage) && namedMap(by_seat, tokenMap, validSeatName);
}

function validBundle(b) {
  if (!keysOnly(b, ['schema', 'week', 'host', 'exported_at', 'seats', 'gates', 'dispatch', 'diagnostics', 'period', 'waive']) ||
      b.schema !== SCHEMA || !validHost(b.host) || !iso(b.exported_at) || !namedMap(b.seats, validSeat, validSeatName)) return false;
  const g = b.gates, d = b.dispatch, p = b.period;
  return keysOnly(g, ['by_hook', 'flag']) && flag(g.flag) && countMap(g.by_hook) &&
    keysOnly(d, ['by_engine', 'unattributed', 'flag']) && flag(d.flag) &&
    namedMap(d.by_engine, models => namedMap(models, validGroup)) &&
    namedMap(d.unattributed, models => namedMap(models, tokenMap)) &&
    (p === undefined || (keysOnly(p, ['start', 'end', 'sample']) && iso(p.start) && iso(p.end) && typeof p.sample === 'boolean')) &&
    (b.waive === undefined || (keysOnly(b.waive, ['by_seat', 'flag']) && flag(b.waive.flag) &&
      namedMap(b.waive.by_seat, isCell, validSeatName))) &&
    (b.diagnostics === undefined || (keysOnly(b.diagnostics, ['transcript', 'dispatch', 'gates']) &&
      Object.values(b.diagnostics).every(d => keysOnly(d, ['missing_time', 'malformed']) && countMap(d))));
}

function parseBundle(text, expected) {
  const b = JSON.parse(text);
  if (!validBundle(b)) fail('invalid bundle');
  const start = weekStart(b.week);
  if (b.period && !b.period.sample &&
      (Date.parse(b.period.start) !== start || Date.parse(b.period.end) !== start + 7 * 86400000)) {
    fail('bundle week mismatch');
  }
  if (expected && expected !== b.week) fail('bundle week mismatch');
  return b;
}

function readBundle(file, expected) {
  return parseBundle(fs.readFileSync(file, 'utf8'), expected);
}

function readStoredBundle(file, week) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  try {
    const b = parseBundle(text, week);
    return !b.period?.sample && path.basename(file) === b.host + '.json' ? b : null;
  } catch {
    return null;
  }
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
      const stored = readStoredBundle(dest, b.week);
      if (stored && Date.parse(stored.exported_at) >= Date.parse(b.exported_at)) return;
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
const countLabel = c => c?.flag === 'measured' ? c.value + (c.partial ? ' + 數不到' : '') : '數不到';
const empty = flag => cell(flag === 'measured' ? 0 : null);
const esc = name => String(name).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  .replaceAll('|', '&#124;').replace(/[\r\n]/g, ' ');

function skillCounts(map, flag) {
  const entries = Object.entries(map);
  if (!entries.length) return show(empty(flag));
  if (entries.every(([, c]) => c?.flag !== 'measured')) return '數不到';
  const positive = entries.filter(([, c]) => c?.flag === 'measured' && c.value > 0)
    .sort(([a, ca], [b, cb]) => cb.value - ca.value || a.localeCompare(b))
    .map(([name, c]) => esc(name) + ' ' + countLabel(c));
  const zeroEntries = entries.filter(([, c]) => c?.flag === 'measured' && c.value === 0);
  const unavailable = entries.filter(([, c]) => c?.flag !== 'measured').length;
  const parts = [];
  if (positive.length) parts.push(positive.join('、'));
  if (zeroEntries.length) {
    parts.push('另 ' + zeroEntries.length + ' 個為 0' + (zeroEntries.some(([, c]) => c.partial) ? ' + 數不到' : ''));
  }
  if (unavailable) parts.push('另 ' + unavailable + ' 個數不到');
  return parts.join('；');
}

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

// Per-seat waive counts: one row per seat, unlike counts()'s grouping of equal values — a waive
// count is read as "which seat waived how many times", so seats never merge into one value row.
function seatCounts(map, flag) {
  const entries = Object.entries(map).sort(([a], [b]) => a.localeCompare(b));
  return entries.length ? entries.map(([seat, c]) => esc(seat) + ' ' + show(c)).join('<br>') : show(empty(flag));
}

function render(week, bundles, sample) {
  const missing = missingHosts(new Set(bundles.map(b => b.host)));
  fillSkillRows(bundles.flatMap(b => Object.values(b.seats)));
  const parts = { skills: [], nodes: [], tokens: [], gates: [], waives: [] };
  const activity = [], commands = [], tokens = [], guards = [], highlights = [], tokenNotes = [];
  for (const b of bundles) {
    const host = esc(b.host);
    const tokenGroups = new Map();
    function addTokens(seat, runner, model, data) {
      const key = JSON.stringify([seat, runner, model]);
      if (!tokenGroups.has(key)) tokenGroups.set(key, { seat, runner, model, sources: [] });
      tokenGroups.get(key).sources.push(data);
    }
    function seatLabel(seat) {
      if (seat === null) return '未歸席';
      if (!Object.hasOwn(b.seats, seat)) return esc(seat);
      return esc(seat) + (b.seats[seat].flags.attribution === 'measured' ? '（已歸席）' : '（歸席數不到）');
    }
    for (const [seat, s] of Object.entries(b.seats)) {
      const owner = seatLabel(seat);
      const flag = s.flags.transcript;
      const skillTotal = sum([empty(flag), ...Object.values(s.skills)]);
      parts.skills.push(skillTotal);
      parts.nodes.push(sum([empty(flag), ...Object.values(s.nodes)]));
      const cmdCells = commandKeys.map(key => s.commands?.[key]);
      if (skillTotal.flag === 'measured' && !skillTotal.partial &&
          cmdCells.every(c => c?.flag === 'measured' && !c.partial)) {
        const cmdTotal = cmdCells.reduce((acc, c) => acc + c.value, 0);
        if (skillTotal.value * 10 < cmdTotal) {
          highlights.push(owner + '：技能 ' + skillTotal.value + ' 次，直接指令 ' + cmdTotal + ' 次，流程大多繞過技能直接叫腳本');
        }
      }
      if (s.flags.unavailable_nodes?.value) parts.nodes.push(cell());
      activity.push([host, owner, skillCounts(s.skills, flag), counts(s.nodes, flag), show(s.flags.unavailable_nodes)]);
      commands.push([host, owner, ...commandKeys.map(key => show(s.commands?.[key]))]);
      for (const [model, data] of Object.entries(s.tokens_by_model)) addTokens(seat, 'claude', model, data);
      if (!Object.keys(s.tokens_by_model).length || s.flags.missing_usage?.value) {
        const subtotal = s.flags.missing_usage?.value ? cell() : empty(flag);
        parts.tokens.push(subtotal);
        tokens.push([host, owner, 'claude', '—', '—', '—', '—', '—', '—', show(subtotal)]);
      }
      tokenNotes.push(owner + ' 排除：合成 ' + countLabel(s.flags.synthetic) +
        '、缺 usage ' + countLabel(s.flags.missing_usage));
    }
    for (const [runner, models] of Object.entries(b.dispatch.by_engine)) {
      for (const [model, group] of Object.entries(models)) {
        for (const [seat, data] of Object.entries(group.by_seat)) addTokens(seat, runner, model, data);
        const unattributed = Object.hasOwn(b.dispatch.unattributed, runner) && b.dispatch.unattributed[runner];
        const unassigned = unattributed && Object.hasOwn(unattributed, model) && unattributed[model];
        if (unassigned) addTokens(null, runner, model, unassigned);
      }
    }
    for (const { seat, runner, model, sources } of tokenGroups.values()) {
      const values = transcriptKeys.map(k => sum(sources.map(data => data[k])));
      const subtotal = sum(values);
      const reasoning = sources.some(data => Object.hasOwn(data, 'reasoning_tokens'))
        ? show(sum(sources.map(data => data.reasoning_tokens))) : '—';
      tokens.push([host, seatLabel(seat), esc(runner), esc(model), ...values.map(show), reasoning, show(subtotal)]);
      parts.tokens.push(subtotal);
    }
    if (!Object.keys(b.dispatch.by_engine).length || b.dispatch.flag === 'unavailable') {
      const subtotal = empty(b.dispatch.flag);
      tokens.push([host, '派工帳本', '—', '—', '—', '—', '—', '—', '—', b.dispatch.flag === 'unavailable' ? '數不到（缺檔）' : show(subtotal)]);
      parts.tokens.push(subtotal);
    }
    const g = b.gates;
    const gateTotal = sum([empty(g.flag), ...Object.values(g.by_hook)]);
    parts.gates.push(gateTotal);
    const w = b.waive ?? { by_seat: Object.create(null), flag: 'unavailable' };
    parts.waives.push(sum([empty(w.flag), ...Object.values(w.by_seat)]));
    guards.push([host, counts(g.by_hook, g.flag), seatCounts(w.by_seat, w.flag), show(gateTotal)]);
  }
  for (const host of missing) {
    activity.push([host, '缺件', '數不到', '數不到', '數不到']);
    commands.push([host, '缺件', ...commandKeys.map(() => '數不到')]);
    tokens.push([host, '缺件', '—', '—', '數不到', '數不到', '數不到', '數不到', '數不到', '數不到']);
    guards.push([host, '缺件', '數不到', '數不到']);
    for (const values of Object.values(parts)) values.push(cell());
  }
  const totals = Object.fromEntries(Object.entries(parts).map(([k, cells]) => [k, sum(cells)]));
  const summary = '技能 ' + show(totals.skills) + '、節點 ' + show(totals.nodes) + '、token ' + show(totals.tokens) +
    '、閘門 ' + show(totals.gates) + '。缺件 ' + (missing.join('、') || '無');
  const row = fields => '| ' + fields.join(' | ') + ' |';
  function table(title, headers, rows, heading = '##') {
    return [heading + ' ' + title, '', row(headers), row(headers.map(() => '---')), ...rows.map(row), ''].join('\n');
  }
  const markdown = ['# ' + week + ' 用量週報' + (sample ? '（樣張）' : ''), '', summary, '',
    ...(highlights.length ? ['重點：', ...highlights.map(h => '- ' + h), ''] : []),
    table('技能與節點', ['主機', '席', '技能次數', '轉入節點次數', '節點數不到筆數'], activity),
    table('直接指令', ['主機', '席', ...commandKeys], commands, '###'),
    table('Token', ['主機', '席', '引擎', '模型', '輸入', '輸出', '快取讀', '快取寫', '推理', '合計'], tokens),
    ...(tokenNotes.length ? [tokenNotes.join('  \n'), ''] : []),
    table('閘門', ['主機', '各 hook 擋下次數', 'waive 放行', '合計'], guards)].join('\n');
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
    const marker = path.join(inbox, 'sent');
    const pending = path.join(inbox, '.sending');
    if (args.send && fs.existsSync(marker)) return;
    if (args.send && fs.existsSync(pending)) fail('unconfirmed delivery; reconcile before retry');
    const bundles = samples || fs.readdirSync(inbox).filter(f => f.endsWith('.json'))
      .map(f => readStoredBundle(path.join(inbox, f), week)).filter(Boolean);
    if (cmd === 'missing') {
      for (const name of missingHosts(new Set(bundles.map(b => b.host)))) console.log(name);
      return;
    }
    const report = render(week, freshest(bundles), !!args.sample);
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
      try {
        fleet(['send', to, report.summary, '--attach', md, '--attach', json]);
      } catch (err) {
        if (['ENOENT', 'EACCES'].includes(err.cause?.code)) fs.unlinkSync(pending);
        throw err;
      }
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
