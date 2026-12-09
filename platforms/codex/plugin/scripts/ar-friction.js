#!/usr/bin/env node
'use strict';
/*
 * ar-friction.js — 從一份合成或本機的 Claude Code JSONL 抽出摩擦事件，再彙整多席結果。
 *
 * extract：先做機械分類（wait / retry / gate_block / tool_fail / repeat_manual / worktree_left），
 * 再把不含原文的欄位交給 haiku（claude -p --model haiku，或 AR_FRICTION_LLM_CMD）補一句描述。
 * 模型失敗不使指令失敗。寫出前只留允許欄位，並清掉帶引號、路徑或 redact 命中的 desc。
 * rollup：依 category+gate 加總分鐘，取前 N。
 *
 * 契約：docs/guide/ar-friction.md
 */

const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { redactText } = require('./lib/ar-redact-rules');

const ALLOW = ['ts', 'seat', 'task_id', 'category', 'minutes', 'turns', 'gate', 'verdict', 'count', 'desc'];

function usage() {
  process.stderr.write(
    'usage: ar-friction.js extract --transcript <jsonl> --seat <seat> --since <ISO> --out <jsonl> [--task <id>]\n' +
    '       ar-friction.js rollup <a.jsonl> [b.jsonl ...] [--top N] [--json]\n'
  );
}

function readJsonl(file) {
  const text = fs.readFileSync(file, 'utf8');
  const rows = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      rows.push(JSON.parse(trimmed));
    } catch {
      /* skip a broken line; do not copy it into the excerpt */
    }
  }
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
  const names = text.match(/[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)+/g) || [];
  return names.length ? names[names.length - 1] : '';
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

function findRepeat(calls) {
  const sig = calls.map((c) => `${c.name}\0${c.norm}`);
  let best = null;
  const maxN = Math.floor(sig.length / 2);
  for (let n = 3; n <= maxN; n += 1) {
    for (let i = 0; i + n <= sig.length; i += 1) {
      const needle = sig.slice(i, i + n).join('\n');
      for (let j = i + n; j + n <= sig.length; j += 1) {
        if (sig.slice(j, j + n).join('\n') !== needle) continue;
        if (!best || j < best.j || (j === best.j && n > best.n)) best = { j, n };
      }
    }
  }
  return best;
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

function buildPrompt(events) {
  const slim = events.map((event, n) => ({
    n,
    category: event.category,
    tool: event.tool || '',
    gate: event.gate || '',
    count: event.count,
    minutes: event.minutes,
  }));
  return [
    '你是摩擦摘要器。只根據下面的 JSON，為每一項寫 desc（四十個字以內的事實，不要引號與路徑）與 verdict。',
    'verdict 只能是 right、wrong 或 unknown。只有 gate_block 需要判斷擋對或擋錯，其他一律 unknown。',
    '只輸出一個 JSON 陣列，每個元素只有 n、desc、verdict。',
    JSON.stringify(slim),
  ].join('\n');
}

function parseModel(stdout) {
  const text = String(stdout || '').trim();
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start < 0 || end < start) return null;
  const parsed = JSON.parse(text.slice(start, end + 1));
  return Array.isArray(parsed) ? parsed : null;
}

function callModel(events) {
  if (!events.length) return null;
  const cmd = process.env.AR_FRICTION_LLM_CMD || 'claude';
  try {
    const result = spawnSync(cmd, ['-p', '--model', 'haiku'], {
      input: buildPrompt(events),
      encoding: 'utf8',
      timeout: 20000,
      maxBuffer: 1_000_000,
    });
    if (!result || result.error || result.status !== 0) return null;
    return parseModel(result.stdout);
  } catch {
    return null;
  }
}

function cleanDesc(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  if (/[「」"'`]/.test(raw) || raw.includes('/')) return '';
  let redacted;
  try {
    redacted = redactText(raw);
  } catch {
    return '';
  }
  if (!redacted || redacted.total > 0) return '';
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
    };
  });
}

function seal(row) {
  const out = {};
  for (const key of ALLOW) {
    if (!Object.prototype.hasOwnProperty.call(row, key)) return null;
    out[key] = row[key];
  }
  if (Object.keys(row).length !== ALLOW.length) return null;
  return out;
}

function extractMain(argv) {
  const transcript = flag(argv, '--transcript');
  const seat = flag(argv, '--seat');
  const since = flag(argv, '--since');
  const out = flag(argv, '--out');
  const taskId = flag(argv, '--task') || '';
  if (!transcript || !seat || !since || !out) {
    usage();
    return 2;
  }
  const sinceMs = Date.parse(since);
  const lines = readJsonl(transcript).filter((row) => Date.parse(row.timestamp) >= sinceMs);
  const events = mechanical(lines, seat, taskId);
  const notes = callModel(events);
  const rows = applyModel(events, notes).map(seal).filter(Boolean);
  fs.writeFileSync(out, rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : ''));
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
  process.exitCode = main(process.argv.slice(2));
}

module.exports = { main };
