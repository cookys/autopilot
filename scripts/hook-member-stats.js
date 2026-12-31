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
const { unwrapHookCommand } = require('./lib/chain-command.js');

function inventory() {
  const members = new Map();
  for (const [event, groups] of Object.entries(manifest.hooks)) {
    for (const { hooks } of groups) for (const { command } of hooks) {
      const [, stem, tail] = unwrapHookCommand(command).match(/\/hooks\/([\w-]+)\.(?:js|sh)(.*)$/);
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
  // The runtime does not export EVENT_TABLE. Read only its literal registrations.
  const mux = fs.readFileSync(require.resolve('../hooks/opt-in-multiplexer'), 'utf8')
    .split('const EVENT_TABLE = {')[1].split('\n};')[0];
  const nested = new Set();
  for (const [, event, entries] of mux.matchAll(/(\w+): \[\n([\s\S]*?)\n  \]/g)) {
    if (!members.get('opt-in-multiplexer').registrations.some(r => r.event === event)) continue;
    for (const [, member] of entries.matchAll(/stem: '([\w-]+)'/g)) {
      nested.add(member);
      if (!members.has(member)) members.set(member, { member, registrations: [], evidence: {}, times: [] });
      members.get(member).registrations.push({ event, dispatcher: 'opt-in-multiplexer' });
    }
  }
  const file = safeTarget(require('./lib/config-path').configPath());
  let config = {};
  try { if (file) config = JSON.parse(fs.readFileSync(file, 'utf8')).hooks || {}; }
  catch { config = null; }
  const opt = require('../hooks/opt-in-manifest.json').opt_in;
  for (const row of members.values()) {
    const name = row.member;
    const flag = process.env['AUTOPILOT_HOOK_' + name.toUpperCase().replaceAll('-', '_')];
    row.activation = '預設開';
    if (opt.includes(name)) {
      const enabled = nested.has(name)
        ? ['1','true'].includes(flag) || (!['0','false'].includes(flag) && config?.[name] === true)
        : require('../hooks/_shared/opt-in').isEnabled(name);
      row.activation = enabled ? 'opt-in 已開' : config === null ? '無法判定' : 'opt-in 未開';
    } else if (name === 'askpm-log' && (config?.[name] === false || /^(off|no|false|0)$/i.test(flag || ''))) {
      row.activation = '無法判定';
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

const events = ['SessionStart', 'UserPromptSubmit', 'PostCompact'];
function distribution(values) {
  const a = [...values].sort((a,b) => a-b), n = a.length;
  return { median: n ? (a[Math.floor((n-1)/2)] + a[Math.floor(n/2)]) / 2 : null,
    p95: n ? a[Math.ceil(n*0.95)-1] : null };
}

function probeInjection(members) {
  const root = path.resolve(__dirname, '..');
  const os = require('node:os');
  const spawn = require('node:child_process').spawnSync;
  const out = [];
  // Preflight once: a seat without user namespaces (or without bwrap at all) cannot build the
  // sandbox below, and the probe must not take the whole report down with it. When the namespace
  // is unavailable every member is measured with the same clean environment, run directly. A
  // member that fails in either shape is still a finding: the throw below is unchanged.
  const namespace = spawn('bwrap', ['--unshare-all', '--clearenv', 'true'], { timeout: 10000, encoding: 'utf8' });
  const namespaced = namespace.status === 0;
  for (const event of events) for (const row of members.values()) {
    if (!row.registrations.some(r => r.event === event)) continue;
    let run;
    if (namespaced) {
      // Fresh mount, network, PID and IPC namespaces per member. Expose source directories only.
      const args = ['--die-with-parent','--unshare-all','--clearenv','--ro-bind','/usr','/usr',
        '--symlink','usr/lib','/lib','--symlink','usr/lib64','/lib64','--symlink','usr/bin','/bin',
        '--ro-bind',process.execPath,'/runtime/node','--dev','/dev','--proc','/proc','--tmpfs','/tmp',
        '--dir','/probe-home','--dir','/workspace','--chdir','/workspace','--setenv','HOME','/probe-home',
        '--setenv','PATH','/runtime:/usr/bin','--setenv','CLAUDE_PLUGIN_ROOT','/plugin'];
      for (const dir of ['hooks','scripts','src','references','skills','.claude-plugin']) {
        args.push('--ro-bind',path.join(root,dir),'/plugin/'+dir);
      }
      args.push('/runtime/node','/plugin/hooks/'+row.member+'.js');
      run = spawn('bwrap', args, { timeout: 15000, encoding:'utf8',
        input: JSON.stringify({hook_event_name:event, source:'resume', session_id:'synthetic-session',
          cwd:'/workspace', prompt:'synthetic', trigger:'manual'}) });
    } else {
      // The same clean environment without the sandbox: one mkdtemp root holding a fresh empty
      // home and a real empty workspace in place of /workspace, which the payload points at so
      // members see the same shape. Removed in the finally; no scratch prefix escapes the run.
      let scratch;
      try {
        scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'autopilot-member-probe-'));
        const home = path.join(scratch, 'home');
        const work = path.join(scratch, 'workspace');
        const tmp = path.join(scratch, 'tmp');
        fs.mkdirSync(home);
        fs.mkdirSync(work);
        fs.mkdirSync(tmp);
        run = spawn(process.execPath, [path.join(root, 'hooks', row.member + '.js')], { timeout: 15000, encoding:'utf8', cwd: work,
          env: { HOME: home, TMPDIR: tmp, PATH: process.env.PATH || '/usr/bin', CLAUDE_PLUGIN_ROOT: root },
          input: JSON.stringify({hook_event_name:event, source:'resume', session_id:'synthetic-session',
            cwd: work, prompt:'synthetic', trigger:'manual'}) });
      } finally {
        if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
      }
    }
    if (run.status !== 0) throw Error('probe '+event+'/'+row.member+': '+(run.error?.code || run.stderr || run.status));
    const result = run.stdout.trim() ? JSON.parse(run.stdout) : {};
    out.push({event, member:row.member, context:Buffer.byteLength(result.hookSpecificOutput?.additionalContext || ''),
      system:Buffer.byteLength(result.systemMessage || '')});
  }
  return out;
}

function normalizeDigest(r) {
  const d = r && r.digest;
  if (d && typeof d === 'object' && typeof d.sha16 === 'string' && /^[0-9a-f]{16}$/i.test(d.sha16) && Number.isSafeInteger(d.len) && d.len >= 0) {
    return `${d.sha16.toLowerCase()}:${d.len}`;
  }
  if (typeof d === 'string' && d) return d;
  if (typeof r?.input_digest === 'string' && r.input_digest) return r.input_digest;
  if (typeof r?.input_hash === 'string' && r.input_hash) return r.input_hash;
  return undefined;
}

async function consume(source, members, start, end, stats) {
  if (!source.path) return;
  const file = safeTarget(source.path);
  if (!file) return;
  if (!fs.statSync(file).isFile()) throw Error('Expected a regular file');
  const input = fs.createReadStream(file, { encoding: 'utf8' });
  for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
    let r;
    try { r = JSON.parse(line); } catch { source.invalid++; continue; }
    if (r?.kind === 'proc') continue; // a process measurement, not a guard run
    const ts = Date.parse(r?.at ?? r?.ts);
    if (!Number.isFinite(ts)) { source.invalid++; continue; }
    if (source.first === null || ts < source.first) source.first = ts;
    if (source.last === null || ts > source.last) source.last = ts;
    if (ts < start || ts > end) continue;
    const session = r.session || r.session_id;
    const seat = typeof session === 'string' ? stats.names.get(session) || session.slice(0,8) : null;
    if (typeof session === 'string' && session) stats.sessions.add(session);
    if (stats.seat && seat !== stats.seat) continue;
    if (source.kind === 'stop' && seat) {
      const hour = Math.floor(ts/3600000);
      if (!stats.hours.has(seat)) stats.hours.set(seat,new Map());
      const hours = stats.hours.get(seat);
      if (!hours.has(hour)) hours.set(hour,{blocks:new Set(), gates:new Map()});
      if (r.verdict === 'block') {
        const h = hours.get(hour);
        const key = JSON.stringify([session,ts,r.counter,r.task,r.new_turn]);
        h.blocks.add(key);
        if (!h.gates.has(r.gate)) h.gates.set(r.gate,new Set());
        h.gates.get(r.gate).add(key);
      }
    }
    const event = r.event ?? r.hook_event_name;
    if (events.includes(event)) {
      const counts = [r.additionalContextBytes, r.systemMessageBytes].filter(n => Number.isSafeInteger(n) && n >= 0);
      if (counts.length) {
        const bytes = counts.reduce((a,b) => a+b);
        stats.samples[event].push(bytes);
        if (session && r.turn_id != null) {
          const key = JSON.stringify([session,r.turn_id]);
          stats.turns.set(key,(stats.turns.get(key) || 0)+bytes);
        }
      }
    }
    const member = source.member || (source.kind === 'advisories' ? advisoryOwners[r.kind] || r.kind : r.hook || r.gate);
    const row = members.get(member);
    if (!row) continue;
    const kind = source.kind;
    const result = kind === 'runs' ? r.result : kind === 'stop' ? r.verdict : r.decision;
    if (['runs', 'decisions', 'stop'].includes(kind) && (typeof result !== 'string' || result === 'override')) continue;
    const e = row.evidence[kind] ??= { rows: 0, blocks: 0, rewrites: 0, warnings: 0 };
    if (['allow','pass','block','deny'].includes(result)) {
      (row.pairs ??= {})[kind] ??= [];
      row.pairs[kind].push({ts,session,tool:r.tool || r.tool_name,digest:normalizeDigest(r),
        blocked:result === 'block' || result === 'deny'});
    }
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
  if (row.member === 'bash-workdir-prefix' && runs) row.hints = runs.warnings;
  const times = row.times.sort((a, b) => a - b);
  const n = times.length;
  row.timedCalls = n;
  row.medianSeconds = n ? (times[Math.floor((n - 1) / 2)] + times[Math.floor(n / 2)]) / 2 : null;
  row.p95Seconds = n ? times[Math.ceil(n * 0.95) - 1] : null;
  if (row.blocks > 0) {
    // Choose a single-source denominator matching the block column, preferring fewest missing pairing fields.
    const pairKeys = ['session', 'tool', 'digest'];
    const { records, missing } = Object.values(row.pairs || {})
      .filter(list => list.filter(x => x.blocked).length === row.blocks)
      .map(list => ({ records: list, missing: pairKeys.filter(k => list.some(x => typeof x[k] !== 'string' || !x[k])) }))
      .sort((a, b) => a.missing.length - b.missing.length)[0];
    if (missing.length) row.retry = {status:'無法估計：記錄缺配對欄位', missing};
    else {
      const pending = new Map();
      let matched = 0;
      for (const x of records.sort((a,b) => a.ts-b.ts)) {
        const key = JSON.stringify([x.session,x.tool,x.digest]);
        if (x.blocked) pending.set(key,x.ts);
        else if (pending.has(key) && x.ts - pending.get(key) <= 60000) {
          matched++;
          pending.delete(key);
        }
      }
      row.retry = {matched,total:row.blocks,ratio:matched/row.blocks};
    }
  }
  delete row.pairs;
  delete row.times;
  return row;
}

async function main() {
  const args = process.argv.slice(2);
  let days = 14, json = false, probe = false;
  const stats = {samples:Object.fromEntries(events.map(e => [e,[]])), turns:new Map(), hours:new Map(), names:new Map(), sessions:new Set()};
  while (args.length) {
    const arg = args.shift();
    if (arg === '--json') json = true;
    else if (arg === '--probe-injection') probe = true;
    else if (arg === '--seat') {
      stats.seat = args.shift();
      if (!stats.seat || stats.seat.startsWith('--')) throw Error('Expected seat name');
    }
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
    const cache = safeTarget(path.join(root,'fleet-identity-cache'));
    if (cache) for (const name of fs.readdirSync(cache)) {
      if (!/^[a-f0-9]{32}\.json$/.test(name)) continue;
      const file = safeTarget(path.join(cache,name));
      if (!file) continue;
      try {
        const entry = JSON.parse(fs.readFileSync(file));
        const seat = stop.seatOf({FLEET_ADDRESS:entry.address});
        if (entry.sid && seat) stats.names.set(entry.sid,seat);
      } catch (e) { if (!(e instanceof SyntaxError) && e.code !== 'ENOENT') throw e; }
    }
    const dir = safeTarget(path.join(root, 'advisories'));
    if (dir) for (const name of fs.readdirSync(dir).sort()) {
      if (name.endsWith('.jsonl')) inputs.push(['advisories', path.join(dir, name)]);
    }
  }
  for (const [kind, file, member] of inputs) {
    const source = { kind, member, path: file && path.resolve(file), first: null, last: null, invalid: 0 };
    await consume(source, members, start, end, stats);
    sources.push(source);
  }
  const rows = [...members.values()].map(summarize).sort((a,b) => a.member.localeCompare(b.member));
  const report = { start: new Date(start).toISOString(), end: new Date(end).toISOString(), sources, members: rows,
    zero: rows.filter(r => (r.calls || r.evidence.decisions || r.evidence.stop) && r.blocks === 0 && (r.rewrites === 0 || r.rewrites === null)).map(r => r.member),
    missing: rows.filter(r => !Object.keys(r.evidence).length).map(r => r.member) };
  report.host = {sessions:stats.sessions.size, seats:[...new Set([...stats.sessions].map(s => stats.names.get(s)).filter(Boolean))].sort()};
  report.seat = stats.seat;
  report.hourly = [...stats.hours].sort().map(([seat, hours]) => {
    const samples = [...hours.values()];
    const summary = counts => ({median:distribution(counts).median,max:Math.max(...counts)});
    const gates = [...new Set(samples.flatMap(h => [...h.gates.keys()]))].sort();
    return {seat,...summary(samples.map(h => h.blocks.size)), gates:Object.fromEntries(gates.map(g =>
      [g,summary(samples.map(h => h.gates.get(g)?.size || 0))]))};
  });
  report.injection = Object.fromEntries(events.map(event => [event, distribution(stats.samples[event])]));
  report.perTurn = distribution(stats.turns.values());
  if (probe) report.probe = probeInjection(members);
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

const DEFENSES = {
  'pii-read-guard': 'hooks/README.md 防個資讀取',
  'secret-output-redact': 'hooks/README.md 防機密與個資外流',
  'commit-secret-scan': 'hooks/README.md 防提交機密',
  'cn-cli-outbound-guard': 'hooks/README.md 防外送內網/金鑰給中國雲端 CLI',
  'claude-home-read-guard': 'hooks/README.md 防未授權存取 ~/.claude 紅線',
  'exec-boundary': 'hooks/README.md 防強推/遞迴 rm/DROP/sudo rm 不可逆邊界',
  'branch-protection': 'hooks/README.md 防受保護分支直接提交/強推',
  'tmux-server-guard': '依名稱判定：不可逆/紅線 tmux server 防護',
  'sendkeys-guard': '依名稱判定：不可逆/紅線送鍵防護'
};

function markdown(r, days) {
  const defenses = new Set(Object.keys(DEFENSES));
  const defenseNote = Object.entries(DEFENSES).map(([k, v]) => `${k}（${v}）`).join('、');
  const optInOff = new Set(r.members.filter(m => m.activation === 'opt-in 未開').map(m => m.member));
  const lines = ['# 掛鉤成員量測', '', '指令：`node scripts/hook-member-stats.js --days ' + days + (r.probe ? ' --probe-injection' : '') + (r.seat ? ' --seat '+r.seat : '') + '`',
    '', '## 這台主機有哪些席的記錄','', 'Session 數：'+r.host.sessions+'。席名：'+(r.host.seats.join('、') || '無可對應席名')+'。','', r.start + ' 至 ' + r.end + '（UTC）；主機以外未計。', '',
    '僅計可觀測記錄。跨事件共用的成員合列。呼叫數是執行記錄筆數；若父子程序皆記錄，可能重複。擋停與改寫取各來源相應筆數最大值，單位為記錄；規則命中可能一呼叫多筆。Stop 成員回傳 block 後仍可能被匯總器放行。',
    'warn 混含 additionalContext 與 systemMessage，Stop 的 pass 亦未區分提示。無法辨別時標未知。advisory sink 記排隊文字，不能證明已注入。耗時單位為秒，p95 取最近秩。', '',
    '## 資料源', ''];
  for (const s of r.sources) lines.push('- ' + s.kind + '：' + displayPath(s.path) + '，' +
    (s.first ? s.first + ' 至 ' + s.last : '無日期記錄') + '，無效列 ' + s.invalid);
  lines.push('', '| 成員 | 啟用狀態 | 事件 | 多工器 | 呼叫數 | 擋停數 | 改寫數 | 提示數 | 耗時中位數 | p95 | 資料源 |',
    '|---|---|---|---|---:|---:|---:|---:|---:|---:|---|');
  for (const m of r.members) {
    const fields = [m.member, m.activation, ...['event', 'dispatcher'].map(k => m.registrations.map(x => x[k]).join('<br>')),
      m.calls, m.blocks, m.rewrites, m.hints, m.medianSeconds ?? '無耗時資料', m.p95Seconds ?? '無耗時資料',
      Object.keys(m.evidence).join(', ') || '無記錄，攔下次數未知'];
    lines.push('| ' + fields.map(x => x ?? '未知').join(' | ') + ' |');
  }
  lines.push('', '## 攔下 0 次且有記錄（限已記錄的呼叫）', '',
    'opt-in 未開（目前設定，有 0 攔下記錄）：' + (r.zero.filter(n => optInOff.has(n)).join('、') || '無'),
    'opt-in 未開（目前設定，無執行記錄）：' + (r.members.filter(m => m.activation === 'opt-in 未開' && !Object.keys(m.evidence).length).map(m => m.member).join('、') || '無'),
    '低頻防線（' + defenseNote + '）：' + (r.zero.filter(n => !optInOff.has(n) && defenses.has(n)).join('、') || '無'),
    '其餘：' + (r.zero.filter(n => !optInOff.has(n) && !defenses.has(n)).join('、') || '無'),
    '', '## 無記錄', '', r.missing.join('、') || '無');
  lines.push('', '## 限制與重試近似', '',
    '以同一 session、同工具且輸入摘要相同作為近似相同的保守條件。每次放行只配對最近 60 秒內的一次 block；此比例不能判定真正的誤擋率。digest 指輸入摘要。','');
  for (const m of r.members.filter(m => m.retry)) {
    const v = m.retry;
    lines.push('- '+m.member+'：'+(v.status ? v.status+'（缺 '+v.missing.join('、')+'）' :
      v.matched+'/'+v.total+'（'+(100*v.ratio).toFixed(1)+'%）'));
  }
  lines.push('', '## 每席每小時擋停（UTC 有 Stop 記錄的小時，含零）','',
    '| 席 | gate | 中位數 | 最大值 |','|---|---|---:|---:|');
  for (const h of r.hourly) for (const [gate,d] of [['合計（同次 Stop 合併）',h],...Object.entries(h.gates)]) {
    lines.push('| '+[h.seat,gate,d.median,d.max].join(' | ')+' |');
  }
  lines.push('', '## 注入量（UTF-8 bytes）', '', '| 事件或回合 | 中位數 | p95 |','|---|---:|---:|');
  for (const [event, d] of Object.entries({...r.injection, '每回合合計（可配對記錄）':r.perTurn})) {
    lines.push('| '+event+' | '+(d.median ?? '無記錄')+' | '+(d.p95 ?? '無記錄')+' |');
  }
  if (r.probe) {
    lines.push('', '合成輸入，逐成員獨立空白 HOME；不代表實際每回合用量。','',
      '| 事件 | 成員 | additionalContext bytes | systemMessage bytes |','|---|---|---:|---:|');
    for (const p of r.probe) lines.push('| '+[p.event,p.member,p.context,p.system].join(' | ')+' |');
  }
  return lines.join('\n');
}

module.exports = { DEFENSES, markdown };

if (require.main === module) main().catch(e => { console.error(e.message); process.exitCode = 1; });
