#!/usr/bin/env node
'use strict';

// Read-only usage-week-bundle/1. Only names and numeric observations leave this process.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { execFileSync } = require('node:child_process');
const { parseArgs } = require('node:util');
const { lex, normalize } = require('../hooks/lib/bash-lexer');
const { statsPath, logPath } = require('../hooks/_shared/hook-log');
const { parsePeers } = require('./lib/fleet-peers');
const { USAGE_KEYS } = require('./lib/dispatch-usage');
const { stateDir } = require('./lib/state-dir');

const SCHEMA = 'usage-week-bundle/1';
const DAY = 86400000;
const repo = path.resolve(__dirname, '..');
const dict = () => Object.create(null);
const cell = (value = null) => ({ value, flag: value === null ? 'unavailable' : 'measured' });
const numeric = v => Number.isSafeInteger(v) && v >= 0;
const name = v => typeof v === 'string' && /^[\p{L}\p{N}_][\p{L}\p{N}_.:/@+-]{0,254}$/u.test(v);
const validHost = v => typeof v === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,252}$/.test(v);
// Project directory names are single filesystem components; the host prefix has its own limit.
const projectName = v => typeof v === 'string' && /^[\p{L}\p{N}_.:@+-]{1,255}$/u.test(v);
function validSeatName(key) {
  const slash = key.indexOf('/');
  return name(key) || (slash > 0 && validHost(key.slice(0, slash)) && projectName(key.slice(slash + 1)));
}
const monday = t => Math.floor(t / DAY) * DAY - ((new Date(t).getUTCDay() + 6) % 7) * DAY;
const firstMonday = year => monday(Date.parse(year + '-01-04T00:00:00Z'));

function weekOf(t) {
  const mon = monday(t);
  const year = new Date(mon + 3 * DAY).getUTCFullYear();
  return year + '-W' + String(1 + (mon - firstMonday(year)) / (7 * DAY)).padStart(2, '0');
}

function weekStart(week) {
  if (!/^\d{4}-W\d{2}$/.test(week)) throw Error('invalid week');
  const start = firstMonday(week.slice(0, 4)) + (Number(week.slice(6)) - 1) * 7 * DAY;
  if (weekOf(start) !== week) throw Error('invalid week');
  return start;
}

function windowFor(args) {
  const now = args.now === undefined ? Date.now() : Date.parse(args.now);
  if (!Number.isFinite(now)) throw Error('invalid now');
  const week = args.week ?? weekOf(monday(now) - DAY);
  let start = weekStart(week);
  let end = start + 7 * DAY;
  if (args.days !== undefined) {
    const days = Number(args.days);
    if (args.week || !Number.isSafeInteger(days) || days < 1 || !Number.isFinite(new Date(now - days * DAY).getTime())) throw Error('invalid days');
    start = now - days * DAY;
    end = now;
  }
  return { start, end, week: args.days ? weekOf(end - 1) : week, now };
}

function increment(map, key, amount = 1) {
  map[key] = cell((map[key]?.value ?? 0) + amount);
}

function counters(keys, value) {
  const out = dict();
  for (const key of keys) out[key] = cell(value);
  return out;
}

function fillSkillRows(seats) {
  const skills = new Set(seats.flatMap(s => Object.keys(s.skills)));
  for (const s of seats) {
    s.skills = Object.fromEntries(Array.from(skills, key => [key, Object.hasOwn(s.skills, key)
      ? s.skills[key] : cell(s.flags.transcript === 'measured' ? 0 : null)]));
  }
}

function addUsage(group, usage, keys) {
  for (const k of keys) {
    const prev = group[k];
    const v = usage?.[k];
    if (numeric(v)) {
      group[k] = cell((prev?.value ?? 0) + v);
      if (prev && (prev.partial || prev.value === null)) group[k].partial = true;
    } else if (prev?.value != null) {
      prev.partial = true;
    } else {
      group[k] = cell();
    }
  }
}

function list(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); }
  catch { return null; }
}

// Stream one transcript at a time. Never copy a bad line or an I/O error into the report.
async function readRows(file, diagnostic, visit) {
  if (!file) return false;
  const input = fs.createReadStream(file, { encoding: 'utf8' });
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { /* count malformed rows below */ }
      if (!row || typeof row !== 'object' || Array.isArray(row)) increment(diagnostic, 'malformed');
      else visit(row);
    }
    return true;
  } catch (err) {
    if (!err.code) throw err;
    return false;
  } finally {
    lines.close();
    input.destroy();
  }
}

function inWindow(time, window, diag) {
  if (!Number.isFinite(time)) increment(diag, 'missing_time');
  return time >= window.start && time < window.end;
}

function lookup(file, argv) {
  try {
    if (file) return fs.readFileSync(file, 'utf8');
    return execFileSync(process.env.FLEET_BIN || 'fleet', argv, {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15000, maxBuffer: 16 * 1024 * 1024,
    });
  } catch { return ''; }
}

function addMember(map, key, member) {
  if (!map.has(key)) map.set(key, new Set());
  map.get(key).add(member);
}
function only(set) { return set?.size === 1 ? set.values().next().value : null; }

function seatDirectory(args) {
  const sessions = new Map();
  const projects = new Map();
  const text = lookup(args['directory-text'], ['directory', '--local']);
  for (const line of text.split('\n')) {
    const member = line.trim().split(/\s+/)[0].split('/').pop();
    // project precedes the optional quoted, free-text summary in the local directory.
    const project = /(?:^|\s)project=(\S+)/.exec(line.split(' summary=')[0])?.[1];
    if (name(member) && project) addMember(projects, project.replaceAll('/', '-'), member);
  }
  const peers = parsePeers(lookup(args['peers-json'], ['peers', '--json'])) || [];
  let courier = process.env.AUTOPILOT_USAGE_COURIER;
  if (!courier && peers.some(p => p?.courier) && !args['peers-json']) {
    const identity = lookup(null, ['whoami']);
    const ns = /^namespace:\s*(\S+)/m.exec(identity)?.[1];
    const id = /^courier:\s*(\S+)/m.exec(identity)?.[1];
    if (ns && id) courier = ns + '/' + id;
  }
  for (const p of peers) {
    if (!name(p?.member) || !p.sub) continue;
    if (p.courier && courier !== p.courier && courier !== p.namespace + '/' + p.courier) continue;
    addMember(sessions, p.sub, p.member);
  }
  return { sessions, projects };
}

async function readLedger(dir, window, diag) {
  const last = new Map();
  const files = list(dir)?.filter(f => f.isFile() && /^dispatch-usage-\d{6}\.jsonl$/.test(f.name)) || [];
  const readable = new Set();
  for (const f of files) {
    const ok = await readRows(path.join(dir, f.name), diag, row => {
      if (typeof row.run_id === 'string' && row.run_id) last.set(row.run_id, row);
    });
    if (ok) readable.add(f.name);
  }
  let complete = true;
  const month = new Date(window.start);
  month.setUTCDate(1);
  month.setUTCHours(0, 0, 0, 0);
  while (complete && month.getTime() < window.end) {
    const key = month.toISOString().slice(0, 7).replace('-', '');
    complete = readable.has('dispatch-usage-' + key + '.jsonl');
    month.setUTCMonth(month.getUTCMonth() + 1);
  }
  const finalRows = [...last.values()];
  const providerIds = new Set(finalRows.filter(r => hasUsage(r.usage, USAGE_KEYS)).map(r => r.provider_session_id));
  const rows = finalRows.filter(row => {
    const epoch = typeof row.started_at === 'number' ? row.started_at : row.ended_at;
    return inWindow(typeof epoch === 'number' ? epoch * 1000 : NaN, window, diag);
  });
  return { rows, providerIds, flag: complete ? 'measured' : 'unavailable' };
}

const commandRules = {
  dispatch_hetero: /dispatch-hetero/,
  dispatch_author: /dispatch-author/,
  dispatch_review: /dispatch-review/,
};
const commandKeys = Object.keys(commandRules);
const transcriptKeys = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'];
const hasUsage = (usage, keys) => keys.some(k => numeric(usage?.[k]));
function isStageCommand(command) {
  if (!command.includes('stage-advance.js')) return false;
  return lex(command).segs.some(({ words }) => {
    const argv = normalize(words).map(word => word.text);
    const script = path.basename(argv[0] || '') === 'node' ? 1 : 0;
    return path.basename(argv[script] || '') === 'stage-advance.js' &&
      !argv.slice(script + 1).some(arg => /^--(?:coarse|resume-from)(?:=|$)/.test(arg));
  });
}

function transition(block) {
  const content = block.content;
  const text = Array.isArray(content) ? content.filter(c => c?.type === 'text').map(c => c.text).join('\n') : content;
  try {
    if (typeof text !== 'string' || !text.trimStart().startsWith('{')) return null;
    const result = JSON.parse(text);
    if (result?.allowed === false) return false;
    if (!block.is_error && result?.allowed === true && Object.hasOwn(result, 'from') && name(result.to)) {
      return result.from === result.to ? false : result.to;
    }
  } catch { /* missing, failed and unparseable calls have a separate count */ }
  return null;
}

async function collect(args) {
  const window = windowFor(args);
  const host = process.env.AUTOPILOT_USAGE_HOST ?? os.hostname();
  if (!validHost(host)) throw Error('invalid host');
  const skillsDir = args['skills-dir'] || path.join(repo, 'skills');
  const skills = fs.readdirSync(skillsDir, { withFileTypes: true })
    .filter(e => e.isDirectory() && name(e.name) && fs.existsSync(path.join(skillsDir, e.name, 'SKILL.md'))).map(e => e.name);
  const nodes = JSON.parse(fs.readFileSync(path.join(repo, 'references/stage-graph.json'), 'utf8')).node_ids;
  const state = args['state-dir'] || stateDir();
  const projectsDir = args['projects-dir'] || path.join(os.homedir(), '.claude', 'projects');
  const diagnostics = dict();
  for (const source of ['transcript', 'dispatch', 'gates']) diagnostics[source] = counters(['missing_time', 'malformed'], 0);
  const defaultLedger = !process.env.AUTOPILOT_STATE_DIR && process.env.AUTOPILOT_LIVE_DIR || state;
  const ledger = await readLedger(args['ledger-dir'] || args['state-dir'] || defaultLedger, window, diagnostics.dispatch);
  const measuredSessions = new Set();
  const directory = seatDirectory(args);
  const seats = dict();
  let readableTranscripts = false;
  const incomplete = new Set();
  const messages = new Map();
  const coveredMessageIds = new Set();
  const assigned = new Map();
  const calls = new Map();
  const results = new Map();
  const seenTools = new Set();

  function firstToolUse(messageId, toolId) {
    if (!toolId) return true;
    const key = JSON.stringify([messageId, toolId]);
    if (seenTools.has(key)) return false;
    seenTools.add(key);
    return true;
  }
  const projectSeat = project => host + '/' + (projectName(project) ? project : '未歸席');
  function seat(key, attributed) {
    return seats[key] ||= {
      skills: counters(skills, null), nodes: counters(nodes, null), commands: counters(commandKeys, null), tokens_by_model: dict(),
      flags: { attribution: attributed ? 'measured' : 'unavailable', transcript: 'unavailable',
        ...counters(['unavailable_nodes', 'synthetic', 'missing_usage'], null) },
    };
  }
  function markReadable(s) {
    if (s.flags.transcript === 'measured') return;
    s.flags.transcript = 'measured';
    for (const map of [s.skills, s.nodes, s.commands, s.flags]) {
      for (const value of Object.values(map)) if (value?.value === null) Object.assign(value, cell(0));
    }
  }

  async function walk(dir, project) {
    const entries = list(dir);
    if (!entries) {
      incomplete.add(seat(projectSeat(project), false));
      return false;
    }
    let found = false;
    for (const f of entries) {
      const file = path.join(dir, f.name);
      if (f.isDirectory()) {
        if (await walk(file, project)) found = true;
        continue;
      }
      if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
      found = true;
      const sid = path.basename(dir) === 'subagents' && /^agent-/.test(f.name)
        ? path.basename(path.dirname(dir)) : f.name.slice(0, -6);
      const temp = /^-tmp(?:-|$)|^-fast-.*-wt-/.test(project);
      const projectName = /^-home-.+?-projects-(.+)$/.exec(project)?.[1];
      const member = !temp && (only(directory.sessions.get(sid)) ||
        only(directory.projects.get(project) || directory.projects.get(projectName)));
      const key = member || projectSeat(temp ? '派工暫存' : project);
      const s = seat(key, member);
      const coveredSession = ledger.providerIds.has(sid);
      if (member) addMember(assigned, sid, member);
      const ok = await readRows(file, diagnostics.transcript, row => {
        const time = Date.parse(row.timestamp);
        const dated = Number.isFinite(time);
        const within = inWindow(time, window, diagnostics.transcript);
        if (coveredSession && row.type === 'assistant' && row.message?.id) coveredMessageIds.add(row.message.id);
        if (row.type === 'assistant' && dated && row.message?.model !== '<synthetic>' &&
            hasUsage(row.message?.usage, transcriptKeys)) measuredSessions.add(sid);
        if (!row.message) return;
        const msg = row.message;
        const blocks = Array.isArray(msg.content) ? msg.content : [];
        for (const block of blocks) {
          if (!block) continue;
          if (row.type === 'user' && block.type === 'tool_result' && block.tool_use_id) {
            const to = transition(block);
            const known = results.get(block.tool_use_id)?.to != null;
            // Keep an undated decoded outcome until a dated decoded copy is available.
            if (!dated && (to === null || known)) continue;
            if (to !== null || !known) {
              results.set(block.tool_use_id, { to, within });
            }
          }
          if (row.type !== 'assistant' || block.type !== 'tool_use') continue;
          if (within && block.name === 'Skill' && name(block.input?.skill)) {
            const skill = block.input.skill.replace(/^[^:]+:/, '');
            if (name(skill) && firstToolUse(msg.id, block.id)) increment(s.skills, skill);
          }
          if (block.name === 'Bash' && typeof block.input?.command === 'string') {
            const command = block.input.command;
            const direct = within ? commandKeys.filter(key => commandRules[key].test(command)) : [];
            if (direct.length && firstToolUse(msg.id, block.id)) {
              for (const key of direct) increment(s.commands, key);
            }
            if ((block.id || within) && isStageCommand(command)) {
              const key = block.id ? JSON.stringify([msg.id, block.id]) : Symbol();
              const previous = calls.get(key);
              if (!previous || (!previous.dated && dated)) calls.set(key, { id: block.id, s, within, dated });
            }
          }
        }
        if (!within || row.type !== 'assistant' || coveredSession) return;
        // Keep only the projected token fields. A later measured copy can fill a streaming placeholder.
        const id = msg.id || Symbol();
        if (messages.has(id) && !hasUsage(msg.usage, transcriptKeys)) return;
        const model = msg.model === '<synthetic>' ? msg.model : name(msg.model) ? msg.model : 'unknown';
        const usage = Object.fromEntries(transcriptKeys.filter(k => numeric(msg.usage?.[k])).map(k => [k, msg.usage[k]]));
        messages.set(id, { s, model, usage });
      });
      if (ok) { markReadable(s); readableTranscripts = true; }
      else incomplete.add(s);
    }
    return found;
  }
  for (const f of list(projectsDir) || []) {
    if (f.isDirectory() && !await walk(path.join(projectsDir, f.name), f.name)) seat(projectSeat(f.name), false);
  }
  for (const members of [...directory.sessions.values(), ...directory.projects.values()]) {
    for (const member of members) seat(member, true);
  }
  if (!Object.keys(seats).length) seat(host + '/未歸席', false);

  for (const { id, s, within } of calls.values()) {
    const result = results.get(id);
    if (!(result ? result.within : within)) continue;
    if (result?.to) increment(s.nodes, result.to);
    else if (result?.to !== false) increment(s.flags, 'unavailable_nodes');
  }
  for (const [id, { s, model, usage }] of messages) {
    if (coveredMessageIds.has(id)) continue;
    if (model === '<synthetic>') increment(s.flags, 'synthetic');
    else if (!hasUsage(usage, transcriptKeys)) increment(s.flags, 'missing_usage');
    else {
      addUsage(s.tokens_by_model[model] ||= dict(), usage, transcriptKeys);
    }
  }
  for (const s of incomplete) {
    s.flags.transcript = 'unavailable';
    for (const map of [s.skills, s.nodes, s.commands, s.flags, ...Object.values(s.tokens_by_model)]) {
      for (const c of Object.values(map)) if (c?.flag === 'measured') c.partial = true;
    }
  }
  fillSkillRows(Object.values(seats));
  const dispatch = { by_engine: dict(), unattributed: dict(), flag: ledger.flag };
  for (const r of ledger.rows) {
    if (!hasUsage(r.usage, USAGE_KEYS) && measuredSessions.has(r.provider_session_id)) continue;
    const runner = r.served_by?.runner || r.runner;
    const model = r.served_by?.model || r.model;
    const engineKey = name(runner) ? runner : 'unknown';
    const modelKey = name(model) ? model : 'unknown';
    const models = dispatch.by_engine[engineKey] ||= dict();
    const group = models[modelKey] ||= { by_seat: dict() };
    addUsage(group, r.usage, USAGE_KEYS);
    const sid = r.requester?.session_id;
    const owner = only(assigned.get(sid)) || only(directory.sessions.get(sid));
    if (owner) addUsage(group.by_seat[owner] ||= dict(), r.usage, USAGE_KEYS);
    else {
      const unknown = dispatch.unattributed[engineKey] ||= dict();
      addUsage(unknown[modelKey] ||= dict(), r.usage, USAGE_KEYS);
    }
  }
  const gates = { by_hook: dict(), flag: 'unavailable' };
  const file = args['state-dir'] ? path.join(state, 'guard-stats.jsonl') : statsPath();
  if (await readRows(file, diagnostics.gates, row => {
    if (row.kind === 'proc') return; // a process measurement, not a guard run
    if (inWindow(Date.parse(row.at), window, diagnostics.gates) && row.result === 'block' && name(row.hook)) increment(gates.by_hook, row.hook);
  })) gates.flag = 'measured';
  // Waive audit (PM ruling A): one allow row with rule `waive_accept` in the pm-terminal-call-guard
  // decision log is one server-side waive the guard let through. One waive also writes a
  // `waive_followup`/`waive_followup_missing` receipt row for the same waive — counting every
  // waive_* rule would count it twice. Counted per seat (the audit row's `seat` field; log rows
  // from before that field existed, or with a junk seat, land on `unknown`). Same read pattern as
  // the gates.
  const waive = { by_seat: dict(), flag: 'unavailable' };
  const hookLog = args['state-dir'] ? path.join(state, 'hook-log.jsonl') : logPath();
  if (await readRows(hookLog, diagnostics.gates, row => {
    if (inWindow(Date.parse(row.at), window, diagnostics.gates) && row.hook === 'pm-terminal-call-guard' &&
        row.decision === 'allow' && row.rule === 'waive_accept') {
      increment(waive.by_seat, (typeof row.seat === 'string' && validSeatName(row.seat)) ? row.seat : 'unknown');
    }
  })) waive.flag = 'measured';
  for (const [key, absent] of [['dispatch', ledger.flag === 'unavailable'], ['transcript', !readableTranscripts], ['gates', gates.flag === 'unavailable']]) {
    if (absent) for (const k of Object.keys(diagnostics[key])) if (!diagnostics[key][k].value) diagnostics[key][k] = cell();
  }
  return { schema: SCHEMA, host, week: window.week, exported_at: new Date(window.now).toISOString(),
    period: { start: new Date(window.start).toISOString(), end: new Date(window.end).toISOString(), sample: !!args.days },
    seats, dispatch, gates, waive, diagnostics };
}

if (require.main === module) {
  const options = Object.fromEntries(['week', 'days', 'now', 'projects-dir', 'skills-dir', 'state-dir', 'ledger-dir',
    'peers-json', 'directory-text'].map(key => [key, { type: 'string' }]));
  Promise.resolve().then(() => collect(parseArgs({ options }).values)).then(b => console.log(JSON.stringify(b)))
    .catch(() => { console.error('usage-week-collect: invalid options or unreadable configuration'); process.exitCode = 1; });
}
module.exports = { SCHEMA, weekStart, windowFor, validHost, validSeatName, name, transcriptKeys, cell, fillSkillRows, commandKeys };
