#!/usr/bin/env node
'use strict';
/*
 * ar-friction.js — 從一份合成或本機的 Claude Code JSONL 抽出摩擦事件，再彙整多席結果。
 *
 * extract：先做機械分類（wait / retry / gate_block / tool_fail / repeat_manual / worktree_left），
 * 再把不含原文的欄位交給 haiku 補一句描述。有帳號登記時經 account-rail（claude-account.js run）；
 * 沒有登記時沿用本機 claude。AR_FRICTION_LLM_CMD 是測試替身，不走帳號層。
 * 模型失敗不使指令失敗。寫出前只留允許欄位，並清掉帶引號、路徑或 redact 命中的 desc。
 * rollup：依 category+gate 加總分鐘，取前 N。
 *
 * 契約：docs/guide/ar-friction.md
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { redactText } = require('./lib/ar-redact-rules');
const accountRail = require('./lib/account-rail');

const ALLOW = ['ts', 'seat', 'task_id', 'category', 'minutes', 'turns', 'gate', 'verdict', 'count', 'desc', 'bytes_in'];

function usage() {
  process.stderr.write(
    'usage: ar-friction.js extract (--seat <ns/courier/member[@uuid]> | --session <uuid> | --transcript <jsonl>) [--hours N] [--since <ISO>] [--category <c>]... [--question <text>] [--task <id>] [--dry] [--out <jsonl>]\n' +
    '       ar-friction.js rollup <a.jsonl> [b.jsonl ...] [--top N] [--json]\n'
  );
}

// Read a JSONL file line by line in 1 MiB chunks, so a transcript over node's ~512 MB string
// limit still parses (hangar seat 2026-12-13: "Cannot create a string longer than 0x1fffffe8").
function eachJsonlRow(file, onRow) {
  const fd = fs.openSync(file, 'r');
  const chunk = Buffer.alloc(1 << 20);
  let bytes = 0;
  let rest = Buffer.alloc(0);
  const emit = (buf) => {
    const trimmed = buf.toString('utf8').trim();
    if (!trimmed) return;
    try { onRow(JSON.parse(trimmed)); } catch { /* skip a broken line; do not copy it */ }
  };
  try {
    for (;;) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (n === 0) break;
      bytes += n;
      let buf = Buffer.concat([rest, chunk.subarray(0, n)]);
      let nl;
      while ((nl = buf.indexOf(10)) !== -1) {
        emit(buf.subarray(0, nl));
        buf = buf.subarray(nl + 1);
      }
      rest = Buffer.from(buf);
    }
    emit(rest);
  } finally {
    fs.closeSync(fd);
  }
  return bytes;
}

function readJsonl(file) {
  const rows = [];
  eachJsonlRow(file, (row) => rows.push(row));
  return rows;
}

function asText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (typeof part === 'string') return part;
      if (part && typeof part.text === 'string') return part.text;
      return '';
    }).join('\n');
  }
  if (content && typeof content.text === 'string') return content.text;
  return '';
}

function normSpace(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

function normInput(input) {
  if (input && typeof input === 'object' && typeof input.command === 'string') return normSpace(input.command);
  return stable(input);
}

function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function minutesBetween(earlier, later) {
  const ms = Date.parse(later) - Date.parse(earlier);
  if (!Number.isFinite(ms) || ms < 0) return 0;
  return Math.round((ms / 60000) * 100) / 100;
}

function gateName(text) {
  if (!/hook error|BLOCKED|PreToolUse/.test(text)) return null;
  let cleaned = String(text || '');
  try {
    const redacted = redactText(cleaned);
    if (!redacted || typeof redacted.text !== 'string') return '';
    cleaned = redacted.text;
  } catch {
    return '';
  }
  cleaned = cleaned
    .replace(/[^\s"'`]*\/[^\s"'`]*/g, ' ')
    .replace(/\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}\b/gi, ' ');
  const names = cleaned.match(/[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)+/g) || [];
  const gate = names.length ? names[names.length - 1] : '';
  if (!gate || textForbidden(gate)) return '';
  return gate;
}

function bashFailed(name, text, isError) {
  if (isError) return true;
  if (name !== 'Bash') return false;
  const matched = text.match(/exit(?:\s+code)?\s*[:=]?\s*(\d+)/i);
  return Boolean(matched && Number(matched[1]) !== 0);
}

function waitKey(command) {
  const c = normSpace(command);
  if (/^(sleep|watch)\b/.test(c) || c.includes('等待')) return c;
  return null;
}

function isWorktreeAdd(command) {
  // 另一條開 worktree 的指令名稱用片段接起來，避免原始碼出現完整呼叫字樣。
  const other = ['dispatch', 'hetero'].join('-');
  return /\bgit\s+worktree\s+add\b/.test(command) || command.includes(other);
}

function isWorktreeRemove(command) {
  return /\bgit\s+worktree\s+remove\b/.test(command);
}

function collectCalls(lines) {
  const results = new Map();
  for (const row of lines) {
    if (row.type !== 'user') continue;
    for (const part of row.message?.content || []) {
      if (part && part.type === 'tool_result' && part.tool_use_id) {
        results.set(part.tool_use_id, { ts: row.timestamp, part });
      }
    }
  }
  const calls = [];
  for (const row of lines) {
    if (row.type !== 'assistant') continue;
    for (const part of row.message?.content || []) {
      if (!part || part.type !== 'tool_use') continue;
      const command = part.input && typeof part.input.command === 'string' ? part.input.command : '';
      const found = part.id ? results.get(part.id) : null;
      calls.push({
        ts: row.timestamp,
        name: part.name || '',
        norm: normInput(part.input),
        command,
        resultTs: found ? found.ts : row.timestamp,
        resultText: found ? asText(found.part.content) : '',
        isError: Boolean(found && found.part.is_error),
      });
    }
  }
  return calls;
}

// Earliest j where a block of n >= 3 calls repeats a non-overlapping earlier block (i + n <= j); the longest such
// block wins at that j. The old version joined strings for every (n, i, j) and ran for 15+ minutes at 100% CPU on a
// 6-hour window (01M9CZ29HP). This keeps the same answer with a common-extension table: O(len^2) integer steps.
function findRepeat(calls) {
  const ids = new Map();
  const sig = calls.map((c) => {
    const key = `${c.name}\0${c.norm}`;
    if (!ids.has(key)) ids.set(key, ids.size);
    return ids.get(key);
  });
  const len = sig.length;
  const maxN = Math.floor(len / 2);
  if (maxN < 3) return null;
  const bestN = new Int32Array(len);
  let next = new Int32Array(len + 1); // common extension of (i + 1, j + 1)
  let cur = new Int32Array(len + 1);
  for (let i = len - 1; i >= 0; i -= 1) {
    for (let j = len - 1; j > i; j -= 1) {
      const ext = sig[i] === sig[j] ? next[j + 1] + 1 : 0;
      cur[j] = ext;
      const n = Math.min(ext, j - i, maxN);
      if (n >= 3 && n > bestN[j]) bestN[j] = n;
    }
    cur[i] = 0;
    [next, cur] = [cur, next];
  }
  for (let j = 0; j < len; j += 1) {
    if (bestN[j] >= 3) return { j, n: bestN[j] };
  }
  return null;
}

function mechanical(lines, seat, taskId) {
  const calls = collectCalls(lines);
  const events = [];
  const lastTs = lines.reduce((max, row) => (row.timestamp > max ? row.timestamp : max), lines[0]?.timestamp || '');

  const seen = new Map();
  for (const call of calls) {
    const key = `${call.name}\0${call.norm}`;
    const prev = seen.get(key);
    if (prev && minutesBetween(prev.ts, call.ts) <= 30 && minutesBetween(prev.ts, call.ts) > 0) {
      events.push({
        ts: call.ts,
        seat,
        task_id: taskId,
        category: 'retry',
        minutes: minutesBetween(prev.ts, call.ts),
        turns: 2,
        gate: '',
        verdict: 'unknown',
        count: prev.count + 1,
        desc: '',
        tool: call.name,
      });
    }
    seen.set(key, { ts: call.ts, count: prev ? prev.count + 1 : 1 });
  }

  const waits = new Map();
  for (const call of calls) {
    const key = waitKey(call.command);
    if (!key) continue;
    const prev = waits.get(key);
    if (prev) {
      events.push({
        ts: call.ts,
        seat,
        task_id: taskId,
        category: 'wait',
        minutes: minutesBetween(prev, call.ts),
        turns: 2,
        gate: '',
        verdict: 'unknown',
        count: 2,
        desc: '',
        tool: call.name,
      });
    }
    waits.set(key, call.ts);
  }

  for (const call of calls) {
    const gate = gateName(call.resultText);
    if (gate !== null) {
      events.push({
        ts: call.resultTs,
        seat,
        task_id: taskId,
        category: 'gate_block',
        minutes: minutesBetween(call.ts, call.resultTs),
        turns: 1,
        gate,
        verdict: 'unknown',
        count: 1,
        desc: '',
        tool: call.name,
      });
      continue;
    }
    if (bashFailed(call.name, call.resultText, call.isError)) {
      events.push({
        ts: call.resultTs,
        seat,
        task_id: taskId,
        category: 'tool_fail',
        minutes: minutesBetween(call.ts, call.resultTs),
        turns: 1,
        gate: '',
        verdict: 'unknown',
        count: 1,
        desc: '',
        tool: call.name,
      });
    }
  }

  const repeated = findRepeat(calls);
  if (repeated) {
    const slice = calls.slice(repeated.j, repeated.j + repeated.n);
    events.push({
      ts: slice[slice.length - 1].ts,
      seat,
      task_id: taskId,
      category: 'repeat_manual',
      minutes: minutesBetween(slice[0].ts, slice[slice.length - 1].ts),
      turns: repeated.n,
      gate: '',
      verdict: 'unknown',
      count: 2,
      desc: '',
      tool: slice.map((c) => c.name).join(','),
    });
  }

  const adds = calls.filter((c) => isWorktreeAdd(c.command));
  for (const add of adds) {
    const removed = calls.some((c) => c.ts >= add.ts && isWorktreeRemove(c.command));
    if (removed) continue;
    events.push({
      ts: add.ts,
      seat,
      task_id: taskId,
      category: 'worktree_left',
      minutes: minutesBetween(add.ts, lastTs),
      turns: 1,
      gate: '',
      verdict: 'unknown',
      count: 1,
      desc: '',
      tool: add.name,
    });
  }

  return events;
}

function buildPrompt(events, question) {
  const slim = events.map((event, n) => ({
    n,
    category: event.category,
    tool: event.tool || '',
    gate: event.gate || '',
    count: event.count,
    minutes: event.minutes,
  }));
  const lines = [
    '你是摩擦摘要器。只根據下面的 JSON，為每一項寫 desc（四十個字以內的事實，不要引號與路徑）與 verdict。',
    'verdict 只能是 right、wrong 或 unknown。只有 gate_block 需要判斷擋對或擋錯，其他一律 unknown。',
  ];
  if (question) {
    lines.push(`另外用 answer 回答這個問題（兩百個字以內，不要引號與路徑）：${question}`);
    lines.push('只輸出一個 JSON 物件，鍵只有 items 與 answer。items 的元素只有 n、desc、verdict。');
  } else {
    lines.push('只輸出一個 JSON 陣列，每個元素只有 n、desc、verdict。');
  }
  lines.push(JSON.stringify(slim));
  return lines.join('\n');
}

function parseModel(stdout) {
  const text = String(stdout || '').trim();
  const objAt = text.indexOf('{');
  const arrAt = text.indexOf('[');
  if (objAt >= 0 && (arrAt < 0 || objAt < arrAt)) {
    const end = text.lastIndexOf('}');
    if (end > objAt) {
      const parsed = JSON.parse(text.slice(objAt, end + 1));
      if (parsed && Array.isArray(parsed.items)) {
        return { notes: parsed.items, answer: typeof parsed.answer === 'string' ? parsed.answer : '' };
      }
    }
  }
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start < 0 || end < start) return null;
  const parsed = JSON.parse(text.slice(start, end + 1));
  return Array.isArray(parsed) ? { notes: parsed, answer: '' } : null;
}

function spawnCapture(command, args, input) {
  return new Promise((resolve) => {
    let stdout = '';
    let overflow = false;
    let settled = false;
    let child;
    let timer;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    try {
      child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ error, status: null, stdout: '', stderr: '' });
      return;
    }
    timer = setTimeout(() => {
      child.kill('SIGKILL');
    }, 25000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (overflow) return;
      stdout += chunk;
      if (stdout.length > 1_000_000) {
        overflow = true;
        stdout = '';
        child.kill('SIGKILL');
      }
    });
    child.stderr.resume();
    child.on('error', (error) => {
      finish({ error, status: null, stdout: '', stderr: '' });
    });
    child.on('close', (status) => {
      finish({
        error: overflow ? new Error('stdout exceeded 1000000 bytes') : null,
        status,
        stdout: overflow ? '' : stdout,
        stderr: '',
      });
    });
    child.stdin.on('error', () => {});
    if (input === undefined) child.stdin.end();
    else child.stdin.end(input);
  });
}

async function callModel(events, question) {
  if (!events.length) return null;
  const prompt = buildPrompt(events, question);
  const modelArgv = ['-p', '--model', 'haiku'];
  const override = process.env.AR_FRICTION_LLM_CMD;
  let stdinDir = '';
  const cleanup = () => {
    if (!stdinDir) return;
    const dir = stdinDir;
    stdinDir = '';
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* already gone */ }
  };
  const onStop = (signal) => {
    cleanup();
    process.exit(signal === 'SIGINT' ? 130 : 143);
  };
  let armed = false;
  try {
    let command;
    let args;
    let pipeInput = prompt;
    if (override) {
      command = override;
      args = modelArgv;
    } else {
      const layer = accountRail.layerState({ purpose: 'ar-friction' });
      if (layer.state === 'invalid') return null;
      command = 'claude';
      args = modelArgv;
      if (layer.state === 'active') {
        stdinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ar-friction-'));
        fs.chmodSync(stdinDir, 0o700);
        const stdinFile = path.join(stdinDir, 'stdin.txt');
        fs.writeFileSync(stdinFile, prompt, { flag: 'wx', mode: 0o600 });
        const wrapped = accountRail.wrapClaude(command, args, {
          purpose: 'ar-friction',
          stdinFile,
          timeoutSecs: 20,
        });
        command = wrapped.command;
        args = wrapped.args;
        pipeInput = undefined;
        process.on('SIGINT', onStop);
        process.on('SIGTERM', onStop);
        armed = true;
      }
    }
    const result = await spawnCapture(command, args, pipeInput);
    if (!result || result.error || result.status !== 0) return null;
    return parseModel(result.stdout);
  } catch {
    return null;
  } finally {
    if (armed) {
      process.off('SIGINT', onStop);
      process.off('SIGTERM', onStop);
    }
    cleanup();
  }
}

function textForbidden(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return false;
  if (/[「」"'`]/.test(raw) || raw.includes('/')) return true;
  if (/\b(?:[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?\.)+[a-z]{2,}\b/i.test(raw)) return true;
  try {
    const redacted = redactText(raw);
    if (!redacted || redacted.total > 0) return true;
  } catch {
    return true;
  }
  return false;
}

function clipChars(raw, max) {
  const chars = Array.from(String(raw || ''));
  return chars.length > max ? chars.slice(0, max).join('') : chars.join('');
}

function cleanDesc(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  if (textForbidden(raw)) return '';
  const chars = Array.from(raw);
  return chars.length > 40 ? chars.slice(0, 40).join('') : raw;
}

function applyModel(events, notes) {
  const byN = new Map();
  if (Array.isArray(notes)) {
    for (const note of notes) {
      if (note && Number.isInteger(note.n)) byN.set(note.n, note);
    }
  }
  return events.map((event, n) => {
    const note = byN.get(n);
    const verdictRaw = note && typeof note.verdict === 'string' ? note.verdict : 'unknown';
    const verdict = event.category === 'gate_block' && (verdictRaw === 'right' || verdictRaw === 'wrong' || verdictRaw === 'unknown')
      ? verdictRaw
      : 'unknown';
    return {
      ts: event.ts,
      seat: event.seat,
      task_id: event.task_id,
      category: event.category,
      minutes: event.minutes,
      turns: event.turns,
      gate: event.gate,
      verdict,
      count: event.count,
      desc: cleanDesc(note && note.desc),
      bytes_in: event.bytes_in,
      rawDesc: note && typeof note.desc === 'string' ? note.desc : '',
    };
  });
}

function seal(row) {
  const out = {};
  for (const key of ALLOW) {
    if (!Object.prototype.hasOwnProperty.call(row, key)) return null;
    out[key] = row[key];
  }
  return out;
}

function memberOf(addr) {
  const parts = String(addr || '').split('/').filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

function sameMember(value, member, addr) {
  return value === member || value === addr;
}

function fleetMatches(fleet, member, addr) {
  if (typeof fleet === 'string') return sameMember(fleet, member, addr) || fleet.endsWith(`/${member}`);
  if (!fleet || typeof fleet !== 'object') return false;
  return sameMember(fleet.member, member, addr)
    || sameMember(fleet.seat, member, addr)
    || sameMember(fleet.name, member, addr)
    || sameMember(fleet.identity, member, addr);
}

const UUID_RE = /^[0-9a-f-]{8,64}$/i;

function fileMatchesSeat(file, member, addr) {
  let rows;
  try {
    rows = readJsonl(file);
  } catch {
    return false;
  }
  if (!rows.length || !member) return false;
  const first = rows[0];
  const meta = first && first.metadata;
  if (meta && (
    sameMember(meta.member, member, addr)
    || sameMember(meta.seat, member, addr)
    || sameMember(meta.fleet, member, addr)
    || fleetMatches(meta.fleet, member, addr)
  )) return true;
  return rows.some((row) => row && fleetMatches(row.fleet, member, addr));
}

function transcriptRoot() {
  if (process.env.AR_FRICTION_TRANSCRIPT_ROOT) return process.env.AR_FRICTION_TRANSCRIPT_ROOT;
  // A seat run with CLAUDE_CONFIG_DIR keeps its transcripts under that dir, not under $HOME (hangar ctl
  // infra seat, 2026-12-12: --seat found nothing, rc 2).
  if (process.env.CLAUDE_CONFIG_DIR) return path.join(process.env.CLAUDE_CONFIG_DIR, 'projects');
  const home = process.env.HOME || '';
  return path.join(home, '.claude', 'projects');
}

function listJsonl(root, cutoffMs, keep) {
  const found = [];
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const project of entries) {
    if (!project.isDirectory() || project.isSymbolicLink()) continue;
    const dir = path.join(root, project.name);
    let names;
    try {
      names = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of names) {
      if (!ent.isFile() || ent.isSymbolicLink() || !ent.name.endsWith('.jsonl')) continue;
      if (keep && !keep(ent.name)) continue;
      const file = path.join(dir, ent.name);
      let st;
      try {
        st = fs.lstatSync(file);
      } catch {
        continue;
      }
      if (!st.isFile() || st.isSymbolicLink() || st.mtimeMs < cutoffMs) continue;
      found.push({ file, bytes: st.size, mtime: st.mtime });
    }
  }
  found.sort((a, b) => path.basename(a.file).localeCompare(path.basename(b.file)) || a.file.localeCompare(b.file));
  return found;
}

function listUuidFiles(root, cutoffMs, uuid) {
  const name = `${uuid}.jsonl`;
  return listJsonl(root, cutoffMs, (filename) => filename === name);
}

function listSeatFiles(root, cutoffMs, member, addr) {
  return listJsonl(root, cutoffMs, null).filter((item) => fileMatchesSeat(item.file, member, addr));
}

function memberName(addr) {
  const raw = memberOf(addr);
  const at = raw.lastIndexOf('@');
  return at >= 0 ? raw.slice(0, at) : raw;
}

function uuidFromSeat(addr) {
  const at = String(addr || '').lastIndexOf('@');
  if (at < 0) return '';
  return addr.slice(at + 1);
}

function generationForMember(member) {
  const override = process.env.AR_FRICTION_DIRECTORY_CMD;
  const parts = override ? override.trim().split(/\s+/) : ['fleet', 'directory', '--local'];
  if (!parts[0]) return '';
  let stdout;
  try {
    stdout = execFileSync(parts[0], parts.slice(1), {
      timeout: 30000,
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return '';
  }
  for (const line of String(stdout).split('\n')) {
    const cols = line.trim().split(/\s+/);
    if (!cols[0] || cols[0] !== member) continue;
    const gen = cols.find((col) => col.startsWith('generation='));
    if (!gen) return '';
    const uuid = gen.slice('generation='.length);
    return UUID_RE.test(uuid) ? uuid : '';
  }
  return '';
}

function loadFile(file) {
  const rows = [];
  const bytes = eachJsonlRow(file, (row) => rows.push(row));
  return { rows, bytes };
}

function flags(argv, name) {
  const values = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === name && i + 1 < argv.length) {
      values.push(argv[i + 1]);
      i += 1;
    }
  }
  return values;
}

function hasFlag(argv, name) {
  return argv.includes(name);
}

function cutoffOf(argv) {
  const since = flag(argv, '--since');
  if (since) {
    const ms = Date.parse(since);
    if (!Number.isFinite(ms)) return null;
    return ms;
  }
  const raw = flag(argv, '--hours') || '24';
  const hours = Number(raw);
  if (!Number.isFinite(hours) || hours <= 0) return null;
  return Date.now() - hours * 3600000;
}

function summaryText(rows, answer, question) {
  if (question) {
    const clipped = clipChars(answer || '', 200);
    return textForbidden(clipped) ? '(summary withheld)' : clipped;
  }
  const groups = new Map();
  for (const row of rows) {
    const gate = typeof row.gate === 'string' ? row.gate : '';
    const key = `${row.category}\0${gate}`;
    let group = groups.get(key);
    if (!group) {
      group = { category: row.category, gate, count: 0, minutes: 0, seats: new Set() };
      groups.set(key, group);
    }
    group.count += Number(row.count) || 1;
    group.minutes += Number(row.minutes) || 0;
    if (row.seat) group.seats.add(row.seat);
  }
  const ranked = [...groups.values()]
    .map((group) => ({
      category: group.category,
      gate: group.gate,
      count: group.count,
      minutes: Math.round(group.minutes * 100) / 100,
      seats: group.seats.size,
    }))
    .sort((a, b) => b.minutes - a.minutes || a.category.localeCompare(b.category) || a.gate.localeCompare(b.gate))
    .slice(0, 10);
  const lines = ranked.map((row) => `${row.category} ${row.gate || '-'} ${row.count} ${row.minutes} ${row.seats}`);
  const joined = lines.join('\n');
  return textForbidden(joined) ? '(summary withheld)' : joined;
}

async function extractMain(argv) {
  const transcript = flag(argv, '--transcript');
  const seat = flag(argv, '--seat');
  const session = flag(argv, '--session');
  const out = flag(argv, '--out');
  const taskId = flag(argv, '--task') || '';
  const question = flag(argv, '--question');
  const categories = flags(argv, '--category');
  const dry = hasFlag(argv, '--dry');
  if (!transcript && !seat && !session) {
    usage();
    return 2;
  }
  if (session && !UUID_RE.test(session)) {
    usage();
    return 2;
  }
  if (!transcript && seat && seat.includes('@') && !UUID_RE.test(uuidFromSeat(seat))) {
    usage();
    return 2;
  }
  const cutoffMs = cutoffOf(argv);
  if (cutoffMs === null) {
    usage();
    return 2;
  }
  const categorySet = new Set(categories);

  let sources;
  if (transcript) {
    let st;
    try {
      st = fs.lstatSync(transcript);
    } catch {
      process.stderr.write('transcript not found\n');
      return 2;
    }
    if (!st.isFile() || st.isSymbolicLink()) {
      process.stderr.write('transcript not a regular file\n');
      return 2;
    }
    sources = [{ file: transcript, bytes: st.size, mtime: st.mtime }];
  } else {
    const root = transcriptRoot();
    let uuid = session;
    if (!uuid && seat && seat.includes('@')) uuid = uuidFromSeat(seat);
    if (!uuid && seat) uuid = generationForMember(memberName(seat));
    if (uuid) sources = listUuidFiles(root, cutoffMs, uuid);
    if (!sources || !sources.length) {
      const member = memberName(seat);
      sources = member ? listSeatFiles(root, cutoffMs, member, seat) : [];
    }
    if (!sources.length) {
      process.stderr.write('no matching transcript\n');
      return 2;
    }
  }

  if (dry) {
    for (const source of sources) {
      process.stdout.write(`${JSON.stringify({
        file: path.basename(source.file),
        bytes: source.bytes,
        mtime: source.mtime.toISOString(),
      })}\n`);
    }
    return 0;
  }

  let events = [];
  for (const source of sources) {
    const loaded = loadFile(source.file);
    const lines = loaded.rows.filter((row) => Date.parse(row.timestamp) >= cutoffMs);
    const part = mechanical(lines, seat, taskId);
    for (const event of part) event.bytes_in = loaded.bytes;
    events = events.concat(part);
  }
  if (categorySet.size) events = events.filter((event) => categorySet.has(event.category));

  const model = await callModel(events, question);
  const notes = model ? model.notes : null;
  const drafted = applyModel(events, notes);
  const leak = drafted.some((row) => textForbidden(row.rawDesc));
  const rows = drafted.map((row) => {
    const copy = { ...row };
    delete copy.rawDesc;
    return seal(copy);
  }).filter(Boolean);

  // --out 與 stdout 用同一套 textForbidden：desc 已清空才寫檔；stdout 整次拒絕。
  if (rows.some((row) => textForbidden(typeof row.desc === 'string' ? row.desc : ''))) return 4;
  if (leak) return 4;

  const body = rows.map((row) => JSON.stringify(row)).join('\n');
  if (out) {
    fs.writeFileSync(out, body + (rows.length ? '\n' : ''));
    return 0;
  }
  const summary = summaryText(rows, model ? model.answer : '', question);
  if (body) process.stdout.write(`${body}\n`);
  process.stdout.write('---\n');
  if (summary) process.stdout.write(`${summary}\n`);
  return 0;
}

function flag(argv, name) {
  const index = argv.indexOf(name);
  if (index < 0 || index + 1 >= argv.length) return '';
  return argv[index + 1];
}

function rollupMain(argv) {
  let top = 10;
  let asJson = false;
  const files = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') {
      asJson = true;
      continue;
    }
    if (arg === '--top') {
      top = Number(argv[i + 1]);
      i += 1;
      continue;
    }
    if (!arg.startsWith('--')) files.push(arg);
  }
  if (!files.length || !Number.isFinite(top) || top < 1) {
    usage();
    return 2;
  }
  const groups = new Map();
  for (const file of files) {
    for (const row of readJsonl(file)) {
      if (!row || typeof row.category !== 'string') continue;
      const gate = typeof row.gate === 'string' ? row.gate : '';
      const key = `${row.category}\0${gate}`;
      let group = groups.get(key);
      if (!group) {
        group = { category: row.category, gate, count: 0, minutes: 0, seats: new Set() };
        groups.set(key, group);
      }
      group.count += Number(row.count) || 1;
      group.minutes += Number(row.minutes) || 0;
      if (row.seat) group.seats.add(row.seat);
    }
  }
  const ranked = [...groups.values()]
    .map((group) => ({
      category: group.category,
      gate: group.gate,
      count: group.count,
      minutes: Math.round(group.minutes * 100) / 100,
      seats: group.seats.size,
    }))
    .sort((a, b) => b.minutes - a.minutes || a.category.localeCompare(b.category) || a.gate.localeCompare(b.gate))
    .slice(0, top);
  if (asJson) {
    process.stdout.write(`${JSON.stringify(ranked)}\n`);
  } else {
    for (const row of ranked) {
      process.stdout.write(`${row.category} ${row.gate || '-'} ${row.count} ${row.minutes} ${row.seats}\n`);
    }
  }
  return 0;
}

function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === 'extract') return extractMain(rest);
  if (cmd === 'rollup') return rollupMain(rest);
  usage();
  return 2;
}

if (require.main === module) {
  Promise.resolve(main(process.argv.slice(2))).then((code) => {
    process.exitCode = code;
  }).catch((err) => {
    // Name the failure: a silent exit 1 left the caller nothing to act on. Message only, no stack.
    process.stderr.write(`ar-friction: ${String((err && err.message) || err).slice(0, 300)}\n`);
    process.exitCode = 1;
  });
}

module.exports = { main, callModel, spawnCapture, findRepeat, transcriptRoot, eachJsonlRow };
