#!/usr/bin/env node
/**
 * pm-terminal-call-guard — PreToolUse/Bash + mcp__fleet__task_(cancel|accept|reject)
 * (default-on since G6 P1; off with config `pm_terminal_guard` false or AUTOPILOT_PM_TERMINAL_GUARD=off)
 *
 * PM tracking-loss plan v3, M1 "P0 入口" (Fleet-Task 01M8NBBPZ1E5H01C4AD0X41TD6). The failure it blocks: a seat
 * cancels, accepts or rejects tasks in a loop, through `$t`, a command substitution, a pipe/xargs, a `bash -c`
 * string or a short id, so a terminal state lands on the wrong task and its open items are lost (E01-E05).
 *
 * Bash: the command is lexed statically (never executed, never expanded, no file read). A terminal call is a simple
 * command `fleet task cancel|accept|reject <id> ...`. The whole command is refused (zero writes) when a terminal call
 * sits in a loop / `$(...)` / backticks / a `bash -c` or `eval` string / either side of a pipe or under xargs, when
 * its id is a variable, or when the command holds more than one terminal call. One literal call, queries and text that
 * merely quotes the words all pass.
 *
 * Task id (hook-slim C4, PM ruling 01M99DS50K point 7): a full 26-char id passes as before. A shorter id is a prefix:
 * it is matched ONLY against the local read cache (`tasks --all --json`, fresh <= 60 s, status 0) and never starts a
 * hub read (`fleet tasks` or `fleet task show`) for a short id. Exactly one task -> allowed, and the checks below use
 * the full id. No task or two or more tasks refuses the write; an unreadable id list allows and logs the reason.
 *
 * Removed in C4 (format rules, 224 of 331 blocks in the PM audit): the 26-char requirement, the mandatory
 * `殘餘:` destination line of a cancel note and its one-destination / successor-format rules, and the refusal of an
 * accept whose closing text contains 建議 / 下一步 / 後續 without a follow-up task (false block 01M9673ZNBAV9Y1YJDVM5ATQRZ).
 * Kept: a `--successor` or MCP `successor` is upper-cased and must already be the full 26 characters (a short
 * value refuses this one call and is not prefix-resolved). A successor named that way, or by a `殘餘: successor:`
 * line, must not be the cancelled task itself, and the show-based checks: cancel `併入 <id>` / `merge into <id>` /
 * successor targets must exist and not be terminal; an
 * accept's done_when items need refs. Class: action-guard (docs/dev/hook-gate-classes.md): an unreadable `task show` in
 * those checks allows this call and logs the id and reason.
 *
 * SUNSET: P1 — the fleet authoritative writer validates ids and dispositions at the commit point; remove this copy then.
 * Opt-out: AUTOPILOT_PM_TERMINAL_GUARD=off|0|false|no (writes an audit row). Fail-open: any internal error -> one stderr line, exit 0.
 *
 * Waive (PM ruling A, 01M9CY737K7T7JEJ22JJXY1KHC): the server-side M9 waive channel takes `waive:
 * ["<n>:<reason>", ...]` on task_accept (Bash: `--waive "<n>:<reason>"`, repeatable); n is the 1-based
 * done_when item number (F.itemsOf order) and a non-blank reason exempts that item from the ref check.
 * A malformed entry, a blank reason, an out-of-range n or a variable value refuses the call and names
 * the entry. A passed waive writes one `waive_accept` audit row.
 *
 * Post mode (`--post`): the server receipt of a waive accept (PM ruling A condition 1). The same file
 * is registered as a post-tool-chain --parallel member (PARALLEL_SPEC, matcher mcp__fleet__task_accept);
 * the chain runs it with argv `--post` AFTER the call, so one file fills both slots and the wired-hook
 * tally gains nothing. PostToolUse cannot undo the call, so the post side never blocks and always runs
 * (the pre opt-out does not gate it): a successful tool_response is scanned for the follow-up task id
 * the M9 server opened (a 26-char id that is not the accepted task itself) — found: one `waive_followup`
 * audit row, silent; missing: one stderr warning plus a `waive_followup_missing` audit row. The rows
 * carry this hook's id, so `scripts/usage-week-collect.js` counts pre and post rows from one source.
 */
'use strict';
require('./_shared/hook-log.js').armStats('pm-terminal-call-guard', module);

const fs = require('fs');
const { configPath } = require('../scripts/lib/config-path.js');
const readback = require('../scripts/lib/pm-readback.js');
const { classifyFleetRead } = readback;
const F = require('../scripts/lib/g6-fleet-fields.js');
const { lex, normalize, stripHeredocs, commandText, stdoutDiverted, shellScriptBody, matchParen, SHELLS } = require('./lib/bash-lexer.js');
const pmForce = require('./lib/pm-force.js');
const pmSeat = require('./lib/pm-seat.js');

const VERBS = new Set(['cancel', 'accept', 'reject']);
const ID26 = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const VALUE_FLAGS = new Set(['--note', '--reason', '--at', '--due', '--until', '-m', '--by', '--ask', '--successor', '--drop-reason']);
const LOOP_OPEN = new Set(['for', 'while', 'until']);
const CALL_TEXT = /fleet\s+(?:--?\S+\s+)*task\s+(cancel|accept|reject)\b/;

// A terminal call: { verb, id, idDyn, note } or null.
function terminalCall(words) {
  const w = normalize(words);
  if (!w.length) return null;
  const base = w[0].text.split('/').pop();
  if (base !== 'fleet' && !w[0].dyn) return null;
  let k = 1;
  while (k < w.length && w[k].text.startsWith('-')) k += 1;
  let verb;
  let dynSub = false;
  if (w[k] && w[k].text === 'task' && w[k + 1] && (VERBS.has(w[k + 1].text) || w[k + 1].dyn)) { verb = VERBS.has(w[k + 1].text) ? w[k + 1].text : '?'; }
  else if (base === 'fleet' && w[k] && w[k].dyn && w[k + 1] && VERBS.has(w[k + 1].text)) { verb = w[k + 1].text; dynSub = true; }
  else return null;
  let id = null;
  let note = null;
  let successor;
  let dropReason;
  let waive;
  for (let m = k + 2; m < w.length; m += 1) {
    const t = w[m].text;
    if (t === '--note' && w[m + 1]) { note = w[m + 1].text; m += 1; continue; }
    if (t.startsWith('--note=')) { note = t.slice(7); continue; }
    if (t === '--successor' || t.startsWith('--successor=')) {
      successor = t.startsWith('--successor=') ? t.slice('--successor='.length) : (w[m + 1] ? w[m + 1].text : '');
      if (t === '--successor') m += 1;
      continue;
    }
    if (t === '--drop-reason' || t.startsWith('--drop-reason=')) {
      dropReason = t.startsWith('--drop-reason=') ? t.slice('--drop-reason='.length) : (w[m + 1] ? w[m + 1].text : '');
      if (t === '--drop-reason') m += 1;
      continue;
    }
    // PM ruling A: `--waive "<n>:<reason>"`, repeatable. The value word is kept raw; dyn marks a
    // variable/substitution value the guard cannot read statically.
    if (t === '--waive' || t.startsWith('--waive=')) {
      const glued = t.startsWith('--waive=');
      const word = glued ? w[m] : w[m + 1];
      waive = waive || [];
      waive.push({
        text: glued ? t.slice('--waive='.length) : (word ? word.text : ''),
        dyn: glued ? Boolean(word.dyn) : Boolean(word && word.dyn),
      });
      if (!glued) m += 1;
      continue;
    }
    if (VALUE_FLAGS.has(t)) { m += 1; continue; }
    if (/^[0-9&]*[<>]/.test(t)) { if (/^[0-9&]*(>>?|<)$/.test(t)) m += 1; continue; }
    if (t.startsWith('-')) continue;
    if (id === null) id = w[m];
  }
  return {
    verb, id: id ? id.text : '', idDyn: id ? id.dyn : false, note, successor, dropReason,
    waive: (waive || []).map((v) => v.text), waiveDyn: (waive || []).some((v) => v.dyn),
    dynVerb: verb === '?' || dynSub,
  };
}

function scan(command, ctx, found) {
  const { segs, subs } = lex(stripHeredocs(command));
  let loop = 0;
  for (const s of segs) {
    const first = s.words[0].text;
    if (LOOP_OPEN.has(first)) loop += 1;
    const w = normalize(s.words);
    const head = w[0] ? w[0].text : '';
    const text = s.words.map((x) => x.text).join(' ');
    const call = terminalCall(s.words);
    const piped = s.before === '|' || s.after === '|';
    if (call) {
      found.push({ ...call, why: loop > 0 ? 'loop' : (ctx.sub ? 'sub' : (piped ? 'pipe' : (call.dynVerb ? 'dynverb' : null))) });
    } else if ((head === 'xargs' || head === 'parallel') && CALL_TEXT.test(text)) {
      found.push({ verb: '?', id: '', idDyn: true, note: null, why: 'xargs' });
    } else if ((SHELLS.has(head) && w.some((x) => x.text === '-c' || /^-[a-z]*c$/.test(x.text))) || head === 'eval') {
      const body = w.slice(1).map((x) => x.text).join(' ');
      if (CALL_TEXT.test(body)) found.push({ verb: '?', id: '', idDyn: true, note: null, why: 'string' });
    }
    if (first === 'done') loop = Math.max(0, loop - 1);
  }
  for (const inner of subs) scan(inner, { sub: true }, found);
}

// Text piped or here-stringed into a shell: the call is invisible to the lexer.
const SHELL_READER = /\|\s*(?:sudo\s+)?(?:bash|sh|zsh|dash)\b|\b(?:bash|sh|zsh|dash)\b[^\n|;&]*<<</;

const WHY = {
  loop: '終態呼叫在 for/while/until 迴圈裡',
  sub: '終態呼叫在命令替換（$(...) 或反引號）裡',
  pipe: '終態呼叫在管線的一側',
  xargs: '終態呼叫經 xargs 組出',
  string: '終態呼叫藏在 bash -c / eval 字串或餵給 shell 的文字裡',
  dynverb: '終態動詞是變數，無法靜態確認',
};

let ctxRaw = '';

// A required destination starts its own line. A successor id is exactly 26 chars and then ends
// (end, whitespace, or ; , ； ， 。). A longer token is not a destination.
const DEST_LINE = /(?:^|\n)[ \t]*殘餘:[ \t]*(successor:([0-9A-HJKMNP-TV-Za-hjkmnp-tv-z]{26})(?=$|[\s;,；，。])|done_elsewhere:\S+|obsolete:\S+)/g;

function destinations(text) {
  const out = [];
  const re = new RegExp(DEST_LINE.source, 'g');
  let m;
  while ((m = re.exec(text || ''))) {
    if (m[2]) out.push({ kind: 'successor', id: m[2].toUpperCase() });
    else if (m[1].startsWith('done_elsewhere:')) out.push({ kind: 'done_elsewhere' });
    else out.push({ kind: 'obsolete' });
  }
  return out;
}

// A heredoc note is stripped before lexing; the body still sits in the raw command.
function cancelNote(note) {
  const n = note || '';
  if (destinations(n).length || !/<</.test(n)) return n;
  return ctxRaw || n;
}

// A successor flag or MCP field is not a prefix. Upper-case it and require the full 26 characters.
// A short value is refused; it is not resolved from the cache. Empty is left for the caller to skip.
function canonicalSuccessor(raw) {
  const shown = String(raw).trim();
  const id = shown.toUpperCase();
  if (!ID26.test(id)) return { refuse: `successor「${shown || '（空）'}」不是完整 26 碼單號。請改用完整 26 碼單號再試` };
  return { id };
}

// The `殘餘:` line is optional (C4). When a successor is named, by flag / MCP field or by that line, it must not be the
// cancelled task itself; nothing else about the note's form is checked. Both ids are full 26-character upper-case
// by the time this runs (the cancelled id may have been prefix-resolved; the successor is never prefix-resolved).
function checkDisposition(c, problems) {
  const dests = destinations(cancelNote(c.note));
  const succ = c.successor !== undefined && c.successor !== null ? String(c.successor).trim().toUpperCase() : '';
  if ((succ && succ === c.id) || dests.some((d) => d.kind === 'successor' && d.id === c.id)) problems.push('successor 不能等於被取消的單號');
}

const ID_PREFIX = /^[0-9A-HJKMNP-TV-Z]{1,25}$/;

// Task ids from the local read cache only (no fleet / hub process).
// Only a fresh (<= FRESH_MS), complete (status === 0) cached `tasks --all --json` entry is accepted;
// a missing, stale, truncated (rc 3) or unparseable cache returns { ok: false, why }.
function listAllDefault(env) {
  const frc = require('../scripts/lib/fleet-read-cache.js');
  const { FRESH_MS } = require('./lib/tri-state.js');
  const argv = ['tasks', '--all', '--json'];
  const bins = [...new Set([env.FLEET_BIN, require('../scripts/lib/fleet-task.js').bin(env), 'fleet'].filter(Boolean))];
  const envs = env.FLEET_ADDRESS ? [env, { ...env, FLEET_ADDRESS: '' }] : [env];
  let hit = null;
  for (const e of envs) {
    for (const bin of bins) {
      hit = frc.peekEntry(argv, { env: e, bin, ttlMs: FRESH_MS });
      if (hit) break;
    }
    if (hit) break;
  }
  if (!hit) return { ok: false, why: '本機任務清單快取不存在或已過期' };
  if (hit.status !== 0) return { ok: false, why: `cached tasks exit ${hit.status}` };
  try {
    const doc = JSON.parse(hit.stdout);
    const rows = Array.isArray(doc) ? doc : (doc && Array.isArray(doc.tasks) ? doc.tasks : null);
    if (!rows) return { ok: false, why: 'not a task list' };
    return { ok: true, ids: rows.map((t) => String((t && (t.id || t.task_id)) || '')).filter(Boolean) };
  } catch { return { ok: false, why: 'unparseable JSON' }; }
}

// A shorter id is a prefix resolved ONLY from the local id list (never starts a hub read).
// Returns { id } (unique 26-char id) or { refuse: text, unknown?: boolean } (not found / ambiguous / list unreadable).
function resolvePrefix(prefix, env, deps) {
  const p = String(prefix || '').toUpperCase();
  if (!ID_PREFIX.test(p)) return { refuse: `單號「${prefix || '（空）'}」查不到（不是單號或單號前綴）` };
  let listed;
  try { listed = (deps.listAll || listAllDefault)(env); } catch (e) { listed = { ok: false, why: e && e.message }; }
  if (!listed || listed.ok !== true) {
    const why = (listed && listed.why) || 'list unreadable';
    return { unknown: true, refuse: `狀態未知：無法讀取本機任務清單（${why}），不能解析單號前綴「${prefix}」。請改寫完整 26 碼單號再試` };
  }
  const hits = [...new Set(listed.ids.filter((id) => id.toUpperCase().startsWith(p)))];
  if (hits.length === 1) {
    return ID26.test(hits[0]) ? { id: hits[0] } : { unknown: true, refuse: `狀態未知：單號前綴「${prefix}」對應到無效單號「${hits[0]}」，請改寫完整 26 碼單號再試` };
  }
  if (hits.length > 1) return { refuse: `單號前綴「${prefix}」不唯一，有 ${hits.length} 張：${hits.slice(0, 8).join('、')}${hits.length > 8 ? ' …' : ''}。寫長一點再試` };
  return { refuse: `單號前綴「${prefix}」查不到任何單（未啟動 hub 查詢）；請改寫完整 26 碼單號再試` };
}

// A full 26-char id is already canonical. Anything shorter is a prefix of a task id and must
// become that full id before equality and show checks, or stay unresolved and be refused.
function applyResolvedId(raw, assign, problems, env, deps) {
  const s = String(raw);
  if (ID26.test(s)) return;
  const r = resolvePrefix(s, env, deps);
  if (r.refuse) {
    if (r.unknown) {
      audit('prefix-unknown', 'allow', false, env);
      logUnreadable(s, r.refuse);
      try { require('./lib/gate-mode.js').recordGate('pm-terminal-call-guard', r.refuse); } catch { /* log is best-effort */ }
    } else problems.push(r.refuse);
  } else if (r.id) {
    assign(r.id);
  }
}

function checkCall(c, problems, env, deps = {}) {
  if (c.why === 'pipe' && require('./lib/gate-mode.js').gateMode('pm-terminal-call-guard') !== 'block') {
    require('./lib/gate-mode.js').recordGate('pm-terminal-call-guard', WHY.pipe);
  } else if (c.why) problems.push(WHY[c.why]);
  if (c.verb !== '?') {
    if (c.idDyn) problems.push(`單號是變數或命令替換，無法靜態確認，現為「${c.id || '（空）'}」`);
    else applyResolvedId(c.id, (id) => { c.id = id; }, problems, env, deps);
    // The successor is not a prefix. Leave an empty one alone. A short or non-26 value is
    // refused with a retry; it is not resolved, so it cannot escape the self-successor check
    // by failing to equal the cancelled task's full id.
    if (c.verb === 'cancel' && c.successor !== undefined && c.successor !== null && String(c.successor).trim() !== '') {
      const n = canonicalSuccessor(c.successor);
      if (n.refuse) {
        problems.push(n.refuse);
        c.successor = undefined;
      } else c.successor = n.id;
    }
  }
  if (c.verb === 'cancel') checkDisposition(c, problems);
}

function isReadbackScript(text) {
  return /(^|\/)pm-task-readback\.js$/.test(text);
}

// Case-insensitive spellings. A hit anywhere in node -e/-p source, including inside a string,
// means the source can alias or invoke a loader (const r=require; eval("require")(...)).
// Built from strings so the bare word is not a `process` identifier. The env scan does not lex regexes;
// a literal /...process.../ is counted as a hand-over of the account token.
// writefile covers writeFile and writeFileSync. readline is not a read-only core module.
// `fs` stays in the spelling scan (pre-branch): require("fs") is never stripped, so
// unlinkSync, appendFileSync and any other method stay denied with the word `fs`.
const EVAL_FORBIDDEN = new RegExp(
  'require|import|eval|function|pro' + 'cess|child_process|spawn|exec|globalthis|constructor|fs|readfilesync|writefile',
  'i',
);
// Exact require("name") / require("node:name") of modules that cannot write or spawn.
// fs is absent on purpose. Anything else (readline, net, http, child_process, a bare require alias) stays forbidden.
const READONLY_CORE_MODULES = 'path|os|util|crypto|url|querystring|assert|events|string_decoder|zlib|buffer';
const ALLOW_REQUIRE = new RegExp(
  `\\brequire\\s*\\(\\s*['"](?:node:)?(?:${READONLY_CORE_MODULES})['"]\\s*\\)`,
  'gi',
);
// Allow-list charset. Plus, backslash, backtick, $, %, # and slash are absent so concatenation,
// escapes and paths cannot hide a loader. Prefer a false block over a miss.
const EVAL_CHARSET = /^[A-Za-z0-9\s.,;:(){}\[\]=<>!&|_'"-]*$/;

function evalCanLoad(source) {
  ALLOW_REQUIRE.lastIndex = 0;
  // Bracket or computed access on an allowlisted require: require("crypto")["x"]
  // or require("crypto")[["write","FileSync"].join("")]. Stripping the call would
  // erase `require` and leave the call. A `[` in that source is refused first.
  if (ALLOW_REQUIRE.test(source) && /\[/.test(source)) return true;
  ALLOW_REQUIRE.lastIndex = 0;
  return EVAL_FORBIDDEN.test(source.replace(ALLOW_REQUIRE, ''));
}

// True only when every node arg is a plain eval flag or data: no loader/preload, and no long
// option other than --eval. -r / --require / --import / --loader / --experimental-loader never pass.
function nodeArgsAllowPlainEval(args) {
  for (const a of args) {
    const t = a.text;
    if (t.startsWith('--') && !/^--eval(?:=|$)/.test(t)) return false;
    if (t === '-r' || t.startsWith('-r')) return false;
  }
  const source = evalSource(args);
  return EVAL_CHARSET.test(source) && !evalCanLoad(source);
}

// `node -e scripts/pm-task-readback.js` evaluates that path as source text. It does not run the file.
// True only when every eval/print payload is exactly that path and no loader flag is present.
function evalPayloadsOnlyScriptPath(args) {
  for (const a of args) {
    const t = a.text;
    if (t.startsWith('--') && !/^--(?:eval|print)(?:=|$)/.test(t)) return false;
    if (t === '-r' || t.startsWith('-r')) return false;
  }
  const flag = /^(?:--eval|--print|-pe|-p|-e)$/;
  const attached = /^(?:--eval|--print|-pe|-p|-e)=(.*)$/s;
  const glued = /^-(?:pe|p|e)(.+)$/s;
  const payloads = [];
  for (let i = 0; i < args.length; i++) {
    const t = args[i].text;
    const eq = attached.exec(t);
    if (eq) { payloads.push(eq[1]); continue; }
    if (flag.test(t)) {
      if (!args[i + 1]) return false;
      payloads.push(args[i + 1].text);
      i += 1;
      continue;
    }
    const g = glued.exec(t);
    if (g) payloads.push(g[1]);
  }
  return payloads.length > 0 && payloads.every((p) => /^[A-Za-z0-9_.\/-]*pm-task-readback\.js$/.test(p) && isReadbackScript(p)) && !evalCanLoad(payloads.join('\n'));
}

// The flag name (--eval, -e) is not source. Only the program text is.
function evalSource(words) {
  const parts = [];
  const flag = /^(?:--eval|--print|-pe|-p|-e)$/;
  const attached = /^(?:--eval|--print|-pe|-p|-e)=(.*)$/s;
  const glued = /^-(?:pe|p|e)(.+)$/s;
  for (let i = 0; i < words.length; i++) {
    const t = words[i].text;
    const eq = attached.exec(t);
    if (eq) { parts.push(eq[1]); continue; }
    if (flag.test(t)) {
      if (words[i + 1]) parts.push(words[i + 1].text);
      i += 1;
      continue;
    }
    const g = glued.exec(t);
    if (g) parts.push(g[1]);
  }
  return parts.join('\n');
}

function isReadbackInvocation(words) {
  const w = normalize(words);
  if (!w.length) return false;
  const head = w[0].text.split('/').pop();
  const idx = w.findIndex((x) => isReadbackScript(x.text));
  const mentions = idx >= 0 || w.some((x) => x.text.includes('pm-task-readback.js'));
  if (!mentions) return false;
  if (idx === 0) return true;
  if (head !== 'node') return false;
  const args = w.slice(1);
  const evalAt = args.findIndex((x) => /^(?:-pe?|-e|--eval|--print)(?:=|$)/.test(x.text) || /^-(?:pe|e).+$/.test(x.text));
  if (evalAt < 0) return true;
  if (evalPayloadsOnlyScriptPath(args)) return false;
  // The script name is only data when it is its own argument after plain -e/-p/--eval source.
  // A name before the flag is the program node runs. A name buried in the source, a loader flag,
  // or any other long option keeps the block.
  if (idx < 0 || idx - 1 < evalAt) return true;
  return !nodeArgsAllowPlainEval(args);
}

const READBACK_LOST = 'pm-task-readback.js 的標準輸出被導走（>、>>、&>、管線或 $(...)／反引號擷取），內容沒有進到這個 session。請直接跑 node scripts/pm-task-readback.js <ids...>；單獨的 2>&1 可以。';

// The script text really runs the read-back (not merely names the file), at any shell -c depth.
function runsReadback(command) {
  const { segs, subs } = lex(commandText(command));
  return segs.some((s) => {
    const body = shellScriptBody(s.words);
    return isReadbackInvocation(s.words) || (body !== null && runsReadback(body));
  }) || subs.some(runsReadback);
}

// Redirects and pipes that follow a just-closed compound, up to the next command terminator.
// `2>&1` and a stderr-only redirect do not divert stdout. A pipe does.
function followingDiverts(command, i) {
  let j = i;
  let quote = null;
  while (j < command.length) {
    const c = command[j];
    if (quote) {
      if (quote === '"' && c === '\\') { j += 2; continue; }
      if (c === quote) quote = null;
      j += 1;
      continue;
    }
    if (c === '\\' && command[j + 1] === '\n') { j += 2; continue; }
    if (c === "'" || c === '"') { quote = c; j += 1; continue; }
    if (c === '\n' || c === ';') break;
    if (c === '&' && command[j + 1] === '&') break;
    if (c === '|' && command[j + 1] === '|') break;
    if (c === '|') return true;
    if (c === '&' && command[j + 1] !== '>' && command[j - 1] !== '>' && command[j - 1] !== '<') break;
    j += 1;
  }
  const { segs } = lex(command.slice(i, j));
  for (const seg of segs) if (stdoutDiverted(seg.words)) return true;
  return false;
}

// `<(read-back)` captures that command's stdout into a pipe. A `{ ... }`, `( ... )`, `if ... fi`, `case ... esac`, or
// `for`/`while`/`until ... done` applies a trailing `>`/`>>`/`&>` or pipe to every command
// inside it, including the read-back. Quoted mentions of these forms are not commands.
function readbackGroupLost(command) {
  const n = command.length;
  let i = 0;
  let quote = null;
  let cmdPos = true;
  const stack = [];
  const hidden = (text) => runsReadback(text) || readbackGroupLost(text) !== null;
  const opens = { if: 'if', for: 'loop', while: 'loop', until: 'loop', case: 'case' };
  const closes = { fi: 'if', done: 'loop', esac: 'case' };
  while (i < n) {
    const c = command[i];
    if (quote) {
      if (quote === '"' && c === '\\' && i + 1 < n) { i += 2; continue; }
      if (c === quote) quote = null;
      i += 1;
      continue;
    }
    if (c === '\\' && i + 1 < n) { i += 2; continue; }
    if (c === "'" || c === '"') { quote = c; cmdPos = false; i += 1; continue; }
    if (c === ' ' || c === '\t') { i += 1; continue; }
    if (c === '\n' || c === ';') { cmdPos = true; i += 1; continue; }
    if (c === '&' && command[i + 1] === '&') { cmdPos = true; i += 2; continue; }
    if (c === '|' && (command[i + 1] === '|' || command[i + 1] === '&')) { cmdPos = true; i += 2; continue; }
    if (c === '|') { cmdPos = true; i += 1; continue; }
    if (c === '&' && command[i + 1] !== '>') { cmdPos = true; i += 1; continue; }
    if (c === '<' && command[i + 1] === '(') {
      const close = matchParen(command, i + 1);
      if (close < 0) { i += 2; continue; }
      if (hidden(command.slice(i + 2, close))) return READBACK_LOST;
      cmdPos = false;
      i = close + 1;
      continue;
    }
    if (c === '{' && cmdPos) { stack.push({ kind: 'brace', bodyStart: i + 1 }); i += 1; continue; }
    if (c === '}' && cmdPos && stack.length && stack[stack.length - 1].kind === 'brace') {
      const top = stack.pop();
      if (hidden(command.slice(top.bodyStart, i)) && followingDiverts(command, i + 1)) return READBACK_LOST;
      cmdPos = false;
      i += 1;
      continue;
    }
    // A `( ... )` subshell takes a trailing redirect or pipe like any other compound.
    if (c === '(' && cmdPos) { stack.push({ kind: 'paren', bodyStart: i + 1 }); i += 1; continue; }
    if (c === ')' && stack.length && stack[stack.length - 1].kind === 'paren') {
      const top = stack.pop();
      if (hidden(command.slice(top.bodyStart, i)) && followingDiverts(command, i + 1)) return READBACK_LOST;
      cmdPos = stack.length > 0 && stack[stack.length - 1].kind === 'case'; // `(pattern)` of a case arm
      i += 1;
      continue;
    }
    // The `)` that ends a case pattern starts a command.
    if (c === ')' && stack.length && stack[stack.length - 1].kind === 'case') { cmdPos = true; i += 1; continue; }
    if (c === '{' || c === '}' || c === '(' || c === ')' || c === '<' || c === '>') { i += 1; continue; }
    const start = i;
    let w = '';
    while (i < n) {
      const d = command[i];
      if (d === '\\' && i + 1 < n) { w += command[i + 1]; i += 2; continue; }
      if (d === "'" || d === '"' || d === ' ' || d === '\t' || d === '\n' || d === ';' || d === '|' || d === '&' || d === '{' || d === '}' || d === '(' || d === ')' || d === '<' || d === '>') break;
      w += d;
      i += 1;
    }
    if (i === start) { i += 1; continue; }
    if (cmdPos && opens[w]) { stack.push({ kind: opens[w], bodyStart: w === 'case' ? start : i }); continue; }
    if (cmdPos && closes[w] && stack.length && stack[stack.length - 1].kind === closes[w]) {
      const top = stack.pop();
      if (hidden(command.slice(top.bodyStart, start)) && followingDiverts(command, i)) return READBACK_LOST;
      cmdPos = false;
      continue;
    }
    if (cmdPos && (w === 'then' || w === 'do' || w === 'else' || w === 'elif')) continue;
    if (!/^(?:&>>?|[0-9]*>>?|[0-9]*<|[0-9]*<>|<<<?)$/.test(w)) cmdPos = false;
  }
  return null;
}

// stdout of the read-back must land in the session. `2>&1` alone is not a diversion; a leading pipe is stdin.
// A bash/sh/zsh/dash -c string or an eval body is scanned the same way. Redirecting or piping that outer
// command diverts the read-back too. A shell -c of the read-back with no redirect still passes.
// A process substitution or a redirected/piped compound (`{...}`, `if/fi`, `for`/`while`/`until ... done`)
// diverts it even when the redirect is not on the read-back word itself.
function readbackDiversion(command, seen = new Set()) {
  if (seen.has(command)) return null;
  seen.add(command);
  const text = commandText(command);
  const grouped = readbackGroupLost(text);
  if (grouped) return grouped;
  const { segs, subs } = lex(text);
  for (const s of segs) {
    if (isReadbackInvocation(s.words)) {
      const readbackStdoutPiped = s.after === '|';
      if (readbackStdoutPiped || stdoutDiverted(s.words)) return READBACK_LOST;
    }
    const body = shellScriptBody(s.words);
    if (body && runsReadback(body)) {
      const shellStdoutPiped = s.after === '|';
      if (shellStdoutPiped || stdoutDiverted(s.words)) return READBACK_LOST;
      const inner = readbackDiversion(body, seen);
      if (inner) return inner;
    }
  }
  // A command substitution captures stdout, so a read-back inside one never reaches the session.
  if (subs.some(runsReadback)) return READBACK_LOST;
  return null;
}

// M2/C1: a literal-id terminal call needs a same-epoch read-back credential whose version still matches the live task.
// Shared per-show cap (SHOW_CAP_MS). The action gate and the read-back check use the same cap so a slow
// show is 狀態未知 inside the decision budget, and a second show is not issued for an id already marked unknown.
// 01M94P0FM2 (PM 01M94W47RR): hub show latency is 3s+ (cross-courier slower), so the cap is 10s, not 3.5s.
function showForGuard(id, deps) {
  if (!deps._shown) deps._shown = new Map();
  if (deps._shown.has(id)) return deps._shown.get(id);
  if (!checkDeadline) checkDeadline = Date.now() + CHECK_BUDGET_MS;
  const left = checkDeadline - Date.now();
  if (left < 300) {
    const shown = { ok: false, status: null, error: 'ETIMEDOUT', why: 'ETIMEDOUT budget exhausted' };
    deps._shown.set(id, shown);
    return shown;
  }
  let shown;
  // SHOW_CAP_MS is the per-show cap. `left` is the shared decision budget, so a second hang cannot start another full cap.
  try { shown = (deps.showTask || readback.showTask)(id, { timeout: Math.min(SHOW_CAP_MS, left) }); }
  catch (e) {
    const code = (e && e.code) || 'ETIMEDOUT';
    shown = { ok: false, status: null, error: code, why: `${code}: ${e && e.message || e}` };
  }
  deps._shown.set(id, shown);
  return shown;
}

function readbackProblems(ids, sid, env, problems, deps) {
  if (!sid) return; // no session id: a credential cannot be bound to it, so do not guess (fail-open, M2 is advisory until P1)
  const fresh = [];
  for (const id of new Set(ids)) {
    if (!ID26.test(id)) continue;
    let held = null;
    try { held = readback.hasCred(sid, id, env); } catch { continue; }
    if (held === null) { fresh.push(id); continue; }
    if (problems.some((p) => p.includes(id) && p.includes('狀態未知'))) continue;
    const shown = showForGuard(id, deps);
    const showFailed = !shown || shown.ok !== true;
    if (showFailed) {
      // The action gate checks successor targets and drops the source id, so a source
      // whose show is exit 3/4 never gets an unknown line there. Record it here.
      // The 狀態未知 dedup above already skips an id that was reported.
      if (readKind(shown) === 'unknown') {
        logUnreadable(id, shown && shown.why || 'task show unreadable');
        continue;
      }
      problems.push(`有讀回憑據，但 fleet task show 失敗（${id}）。先跑 node scripts/pm-task-readback.js ${id}`);
      continue;
    }
    if (readback.version(shown.task) !== held) fresh.push(id);
  }
  if (fresh.length) {
    problems.push(`壓縮後尚未讀回當前版本（或讀回後單已變動）：${fresh.join('、')}。先跑 node scripts/pm-task-readback.js ${fresh.slice(0, readback.MAX_BATCH).join(' ')}（一次最多 8 張，只讀不寫）`);
  }
}

function readbackEnabled(env) {
  if (env.AUTOPILOT_PM_READBACK === '0') return false;
  if (env.AUTOPILOT_PM_READBACK === '1') return true;
  try {
    const file = configPath({ env });
    return fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8')).pm_readback_required === true;
  } catch { return false; }
}

// G6 P1 (plan project/plans/2026-12-04-g6-leak-gates.md, samples 2-accept / 3 / 4): checks that read the live task
// through `fleet task show --json`. They do not depend on readbackEnabled.
// Absent (exit is not 3/4, stderr is a task-specific absence: `no task '<id>'`, `task_unknown`,
// or `task <id> not found`) keeps the old result: cancel refuses 不存在, accept fails open.
// Unknown (exit 3 or 4, timeout, unparseable output, generic "source not found", or a standalone
// archive hint) allows and logs the unreadable state.
// All show/list calls of one decision share CHECK_BUDGET_MS (each gets what is left, min 300ms); one show is at most SHOW_CAP_MS.
// The PreToolUse chain entry has no timeout of its own (the harness default applies), so 20s is the slowest terminal call.
const CHECK_BUDGET_MS = 20000;
const SHOW_CAP_MS = 10000;
let checkDeadline = 0;
const MERGE_INTO = /(?:併入|[Mm]erge into)[ \t:：]*([0-9A-HJKMNP-TV-Z]{26})(?![0-9A-Za-z])/g;
// Real fleet absence: "no task '<id>' in this courier's table or at the hub".
// The archive hint that sometimes follows it is not itself absence; only the task-specific lines count.
const NOT_FOUND = /no task '[0-9A-HJKMNP-TV-Z]{26}'|task_unknown|\btask [0-9A-HJKMNP-TV-Z]{26} not found\b/i;

// ok | absent | unknown. An unsuccessful read is unknown unless it proves the task is absent.
// Exit 1 with a not-found line (the archive hint is the last line fleet prints) is absent.
// A spawn error (ENOENT, ENOBUFS, timeout) stays unknown even when stderr also matches that hint.
function readKind(r) {
  if (r && r.ok === true) return 'ok';
  if (r && r.unknown === true) return 'unknown';
  if (r && r.absent === true) return 'absent';
  if (r && r.signal) return 'unknown';
  const status = r && r.status;
  const why = String((r && r.why) || '');
  const spawnErr = r && r.error;
  const provenAbsent = Boolean(r) && !spawnErr && status !== 3 && status !== 4 && status !== null && status !== undefined
    && NOT_FOUND.test(why)
    && !/ETIMEDOUT|timed out|ENOBUFS|ENOENT|EAGAIN|EMFILE|maxBuffer|bad json|task_id mismatch|spawn/i.test(why);
  if (provenAbsent) return 'absent';
  return 'unknown';
}

// One decision-log row in hook-log's format. Written directly: hooks/gates.tsv registration of this hook is P5's.
// `extra` adds rule-specific fields (e.g. the waive audit's task_id / waived / followup) before `at`.
// Waive rows also carry the seat (FLEET_MEMBER, else AUTOPILOT_SEAT, else `unknown`) so the weekly
// waive count can split per seat; single-key reads only, never the whole env.
function audit(rule, decision, intercepted, env, extra) {
  try {
    const t = require('./_shared/hook-log.js').logTarget(env);
    if (!t) return;
    if (t.dflt) fs.mkdirSync(require('path').dirname(t.file), { recursive: true, mode: 0o700 });
    const seat = rule.startsWith('waive_') ? (env.FLEET_MEMBER || env.AUTOPILOT_SEAT || 'unknown') : undefined;
    fs.appendFileSync(t.file, `${JSON.stringify({ hook: 'pm-terminal-call-guard', rule, decision, intercepted, ...(seat !== undefined && { seat }), ...extra, at: new Date().toISOString() })}\n`, { mode: 0o600 });
  } catch { /* audit is best effort; the guard itself must not fail */ }
}

function mergeTargets(note) {
  const out = [];
  const re = new RegExp(MERGE_INTO.source, 'g');
  let m;
  while ((m = re.exec(note || ''))) out.push(m[1]);
  return out;
}

let unreadableLogged = new Set();
// The waive pass of this decision (PM ruling A): { task_id, waived: [n...] }, set by showCheckProblems
// and audited at the end of decide() when the whole call passes.
let waivePass = null;
function logUnreadable(id, why) {
  if (unreadableLogged.has(id)) return;
  unreadableLogged.add(id);
  process.stderr.write(`pm-terminal-call-guard: ${id}: ${why}\n`);
}

function unknownProblem(what, id, why) {
  const tail = why ? `（${String(why).replace(/\s+/g, ' ').slice(0, 180)}）` : '';
  const who = id ? `${what} ${id}` : what;
  return `狀態未知：${who} 讀失敗或截斷${tail}。補救：重跑同一條 fleet 讀取，或查 fleet tasks 的 counts。`;
}

// PM ruling A: one waive entry is "<n>:<reason>" — n is the 1-based done_when item number (the
// F.itemsOf order) and the reason must be non-blank after trimming. Valid entries come back as a
// Map<n, reason>; every malformed or out-of-range entry pushes one problem naming that entry.
function parseWaive(raw, itemCount, problems) {
  const map = new Map();
  if (!Array.isArray(raw)) return map;
  raw.forEach((entry, i) => {
    const shown = typeof entry === 'string' ? entry : JSON.stringify(entry);
    const label = `waive 第 ${i + 1} 條「${shown}」`;
    const text = typeof entry === 'string' ? entry : '';
    const at = text.indexOf(':');
    const num = at > 0 ? text.slice(0, at) : '';
    const reason = at > 0 ? text.slice(at + 1).trim() : '';
    if (!/^\d+$/.test(num) || !reason) {
      problems.push(`${label}不是「<項目編號>:<非空白理由>」`);
      return;
    }
    const n = Number(num);
    if (n < 1 || n > itemCount) {
      problems.push(`${label}的項目編號 ${n} 超出 done_when 範圍（共 ${itemCount} 項）`);
      return;
    }
    map.set(n, reason);
  });
  return map;
}

// IMP-160: an item text is quoted inside one problem line, so newlines/tabs collapse to spaces the
// way unknownProblem's tail does; a long text is clipped so one item cannot bury the rest.
const TEXT_CLIP = 80;
function oneLine(text) {
  if (typeof text !== 'string') return '';
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > TEXT_CLIP ? `${flat.slice(0, TEXT_CLIP)}…` : flat;
}

// IMP-160: the ref slot left in the copy-paste command. The hook reads only `task show`, which
// carries no delivery record, so it cannot know a real ref — it substitutes the item number (the
// part the reader used to have to recount) and leaves the ref itself to be filled in.
const REF_PLACEHOLDER = '<ref：sha 或證據檔路徑>';

function showCheckProblems(c, env, deps, problems) {
  if (!checkDeadline) checkDeadline = Date.now() + CHECK_BUDGET_MS;
  const show = (id) => showForGuard(id, deps);
  if (c.verb === 'cancel') {
    const note = cancelNote(c.note);
    const ids = new Set(mergeTargets(note));
    for (const d of destinations(note)) if (d.kind === 'successor') ids.add(d.id);
    const succNorm = c.successor !== undefined && c.successor !== null ? String(c.successor).trim().toUpperCase() : '';
    if (succNorm && ID26.test(succNorm)) ids.add(succNorm);
    ids.delete(c.id);
    for (const id of ids) {
      const r = show(id);
      if (readKind(r) === 'unknown') logUnreadable(id, r && r.why || 'task show unreadable');
      else if (r && NOT_FOUND.test(r.why || '')) problems.push(`併入／successor 的目標 ${id} 不存在`);
      else if (r && r.ok === true && F.TERMINAL_STATES.has(r.task.state)) {
        problems.push(`併入／successor 的目標 ${id} 已是終態 ${r.task.state}，不能當去向`);
      }
    }
  } else if (c.verb === 'accept') {
    const r = show(c.id);
    if (!r || r.ok !== true) {
      if (readKind(r) === 'unknown') logUnreadable(c.id, r && r.why || 'task show unreadable');
      return;
    }
    // PM ruling A: a waive entry "<n>:<reason>" exempts done_when item n from the ref check. A
    // variable value on Bash cannot be read statically and refuses the call. Everything not waived
    // still needs a ref.
    if (c.waiveDyn) problems.push('waive 的理由是變數或命令替換，無法靜態確認');
    const items = F.itemsOf(r.task);
    const waived = parseWaive(Array.isArray(c.waive) ? c.waive : [], items.length, problems);
    const missing = items.map((it, i) => ({ it, n: i + 1 })).filter(({ it, n }) => !F.hasRef(it) && !waived.has(n));
    if (missing.length) {
      // IMP-160: name WHICH items are missing (1-based done_when number + verbatim text) and give one
      // attach command per item that can be copied as written. The literal `<n>`/`<ref>` placeholders
      // are what made the old message unreadable to act on: the number and the text were both there,
      // but nothing tied them together, so the reader had to count items again to build the command.
      const rows = missing.map(({ it, n }) => {
        const text = oneLine(it.text) || JSON.stringify(it);
        return `第 ${n} 項「${text}」`;
      });
      const cmds = missing.map(({ n }) => `fleet task done-when ${c.id} attach ${n} ${REF_PLACEHOLDER}`);
      problems.push(`done_when 有 ${missing.length} 項沒有 ref：${rows.join('；')}。補救：把每條指令最後的 ${REF_PLACEHOLDER} 換成實際 ref 後照抄執行：${cmds.join('；')}`);
    }
    if (waived.size) waivePass = { task_id: c.id, waived: [...waived.keys()] };
  }
}

function decide(input, env, deps = {}) {
  unreadableLogged = new Set();
  waivePass = null;
  checkDeadline = Date.now() + CHECK_BUDGET_MS;
  const tool = input && input.tool_name;
  const ti = (input && input.tool_input) || {};
  const problems = [];
  if (typeof tool === 'string' && /^mcp__fleet__task_(cancel|accept|reject)$/.test(tool)) {
    const verb = tool.slice('mcp__fleet__task_'.length);
    ctxRaw = '';
    const call = {
      verb, id: String(ti.task_id || ''), idDyn: false, note: ti.note ? String(ti.note) : '',
      successor: ti.successor, dropReason: ti.drop_reason, why: null,
    };
    checkCall(call, problems, env, deps);
    // accept:false is a send-back, not an accept. accept with waive is still an accept: the plan (§2 sample 4) has no waive exit.
    const sendBack = verb === 'accept' && ti.accept === false;
    // reopen:true puts the task back to running: not a terminal call, so no done_when / follow-up check.
    const reopen = verb === 'accept' && ti.reopen === true;
    if (!problems.length && !sendBack && !reopen && ID26.test(call.id)) {
      showCheckProblems({ verb, id: call.id, note: call.note, successor: call.successor, waive: ti.waive }, env, deps, problems);
    }
    if (readbackEnabled(env)) readbackProblems([call.id], input.session_id, env, problems, deps);
  } else if (tool === 'Bash' && typeof ti.command === 'string') {
    if (readbackEnabled(env)) {
      const lost = readbackDiversion(ti.command);
      if (lost) problems.push(lost);
    }
    if (!/fleet/.test(ti.command) || !/(cancel|accept|reject|\$)/.test(ti.command)) {
      return problems.length ? [...new Set(problems)] : null;
    }
    const found = [];
    scan(ti.command, {}, found);
    if (CALL_TEXT.test(ti.command) && SHELL_READER.test(ti.command)) found.push({ verb: '?', id: '', idDyn: true, note: null, why: 'string' });
    ctxRaw = ti.command;
    if (found.length > 1) problems.push(`一個指令內有 ${found.length} 個終態呼叫，只能一次一筆`);
    for (const c of found) checkCall(c, problems, env, deps);
    if (!problems.length) for (const c of found) if (c.verb !== '?' && ID26.test(c.id)) showCheckProblems(c, env, deps, problems);
    if (readbackEnabled(env)) readbackProblems(found.map((c) => c.id), input.session_id, env, problems, deps);
  } else return null;
  if (!problems.length && waivePass) audit('waive_accept', 'allow', false, env, waivePass);
  if (!problems.length) return null;
  return [...new Set(problems)];
}

function enabled(env) {
  if (/^(?:off|0|false|no)$/i.test(env.AUTOPILOT_PM_TERMINAL_GUARD || '')) { audit('guard-off', 'allow', false, env); return false; }
  if (env.AUTOPILOT_PM_TERMINAL_GUARD === '1') return true;
  try {
    const file = configPath({ env });
    return !(fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8')).pm_terminal_guard === false);
  } catch { return true; }
}

// --- Post mode (--post): the server receipt of a waive accept (PM ruling A condition 1) ---
// Known limitation: the post phase runs only for the MCP `mcp__fleet__task_accept` tool (the
// post-tool-chain matcher). A Bash `fleet task accept --waive ...` call is checked in pre mode
// only — its response is not scanned, so no waive_followup(_missing) receipt row is written for it.

// Unanchored variant of ID26 for the receipt scan: ID26 above is anchored to the whole string,
// while a tool_response embeds the id in free text.
const ID26_SCAN = /[0-9A-HJKMNP-TV-Z]{26}/g;

// A successful response only: an error, an interruption or a non-zero exit code has no receipt to
// check (the server did not accept the waive, so it opened no follow-up).
function responded(resp) {
  if (!resp || typeof resp !== 'object') return true;
  if (resp.is_error === true || resp.interrupted === true) return false;
  for (const k of ['exit_code', 'exitCode', 'returncode', 'status_code']) {
    if (typeof resp[k] === 'number' && resp[k] !== 0) return false;
  }
  return true;
}

// The M9 task_accept response can name the follow-up task it opened in a structured field
// (follow_up / followup_task_id / waive.follow_up — read leniently: the server is external to this
// repo). Preferred over the free-text scan below; unknown shapes fall through to the scan.
const ID26_ONE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
function structuredFollowup(resp) {
  if (!resp || typeof resp !== 'object') return null;
  for (const v of [resp.follow_up, resp.followup_task_id, resp.waive && resp.waive.follow_up]) {
    if (typeof v === 'string' && ID26_ONE.test(v)) return v;
  }
  return null;
}

// The waived item numbers, leniently: the pre gate already validated the entries; here they only
// label the audit row.
function waivedNumbers(rawWaive) {
  const out = [];
  for (const w of rawWaive) {
    const s = String(w);
    const at = s.indexOf(':');
    if (at > 0 && /^\d+$/.test(s.slice(0, at))) out.push(Number(s.slice(0, at)));
  }
  return out;
}

function postDecide(input, env) {
  const ti = (input && input.tool_input) || {};
  if (!Array.isArray(ti.waive) || !ti.waive.length) return;
  if (!responded(input.tool_response)) return;
  const resp = input.tool_response;
  const text = typeof resp === 'string' ? resp : (resp === undefined || resp === null ? '' : JSON.stringify(resp));
  const self = String(ti.task_id || '').toUpperCase();
  // Prefer the structured follow-up field when the response carries one. Only without it, fall back
  // to the first 26-char id in the text that is not the accepted task itself — a guess and a known
  // limitation: an unrelated id earlier in the text can be picked over the real follow-up.
  let followup = structuredFollowup(resp);
  if (!followup) {
    const re = new RegExp(ID26_SCAN.source, 'g');
    let m;
    while ((m = re.exec(text))) {
      if (m[0] !== self) { followup = m[0]; break; }
    }
  }
  const base = { task_id: String(ti.task_id || ''), waived: waivedNumbers(ti.waive) };
  if (followup) audit('waive_followup', 'allow', false, env, { ...base, followup });
  // The live task_accept response carries no follow-up id yet (fleet c39480bd: {task_id, state, note?}),
  // so a stderr warning here fired on every waive. Record only, until the server returns followups.
  else audit('waive_followup_missing', 'allow', false, env, base);
}

function mainPost() {
  const env = process.env;
  let input;
  try { input = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { return; }
  try { postDecide(input, env); } catch (e) {
    process.stderr.write(`pm-terminal-call-guard: ${e && e.message ? e.message : e}\n`);
  }
}

function main() {
  const env = process.env;
  if (!enabled(env)) return;
  let input;
  try { input = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { return; }
  const problems = decide(input, env);
  if (!problems) return;
  const pf = pmForce.decision(input.tool_name, input.tool_input, env);
  if (pf.bypass) {
    pmForce.audit({
      op: input.tool_name || '',
      target: pf.target,
      skipped: ['pm-terminal-call-guard'],
      reason: pf.reason,
    }, env);
    process.stderr.write(`pm-terminal-call-guard: pm-force 放行（${pf.reason}），已寫稽核。\n`);
    return;
  }
  const np = pmSeat.notePass({
    toolName: input.tool_name,
    toolInput: input.tool_input,
    hook: 'pm-terminal-call-guard',
    rule: 'terminal-call',
    env,
  });
  if (np.ok) {
    process.stderr.write(`pm-terminal-call-guard: PM 席帶 note 放行（${np.record.reason}），稽核 ${np.file}。\n`);
    return;
  }
  const shown = pf.notPm ? [...problems, pmForce.NOT_PM_TAG] : problems;
  process.stderr.write(
    `BLOCKED: fleet 終態呼叫（cancel／accept／reject）被擋，整批零筆寫入：${shown.join('；')}。`
    + '改成一次一筆的 CLI 或 MCP 呼叫，單號寫字面值（完整單號或唯一前綴）。'
    + '可先跑 node scripts/pm-task-readback.js <ids...>。'
    + 'PM 席要強制放行時，照 CLI 能跑的寫法加 --force --reason "<單行理由>"（例：fleet task accept <單號> --force --reason "readback probe"）。\n'
  );
  process.exit(2);
}

if (require.main === module) {
  try {
    if (process.argv.includes('--post')) mainPost();
    else main();
  } catch (e) { process.stderr.write(`pm-terminal-call-guard: ${e.message}\n`); }
}

module.exports = { decide, lex, terminalCall, readKind, postDecide };
