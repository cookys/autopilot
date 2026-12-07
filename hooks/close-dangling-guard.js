#!/usr/bin/env node
/**
 * close-dangling-guard — PreToolUse, matcher Bash|mcp__fleet__task_result (G6 樣本 2, assignee 側)
 *
 * Failure it blocks: an assignee closes a task as done with text that says 「建議／下一步／後續／follow-up／next step」
 * but leaves no live child task and no `後續: task:<26 碼>` line, so the follow-up is lost.
 * The judgement is scripts/lib/dangling-close.js (G6 P0); this hook only extracts the close text and the task id and
 * re-derives the facts from `fleet tasks --root <id> --json` (never from the author's say-so).
 *
 * Triggers: MCP task_result whose `result ?? status` is `done` (accepted and progress never trigger); Bash
 * `fleet task result <id> done ...` and `fleet task close <id> ...` (close is a closing write too).
 * MCP text = `content ?? text`; id = `task_id ?? message_id`. Bash text = every word after the id (minus the status word)
 * plus heredoc bodies. A heredoc body made of variables / command substitution, or a text word that is a variable or a
 * command substitution (other than the `$(cat <<'EOF'` heredoc carrier), cannot be read statically: blocked, write it literally.
 *
 * Child lookup: `fleet task show --json` has no children and no relates, so children and successor rows come from
 * `fleet tasks --root <id> --json` by `parent_task_id`. A `後續: task:` target that is only `relate`d to this task is not
 * visible and is refused; open the follow-up as a child of this task.
 *
 * SUNSET: removed together with the fleet writer's own dangling-close check (plan §8 #2).
 * Opt-out: AUTOPILOT_CLOSE_DANGLING_GUARD=off|0|false|no (the skip writes an audit row).
 * Tree read failure/truncation/unparseable text: degrade to a single-task judgement from `fleet task show <id> --json` (audit row
 * `tree-degraded-single`); only when the single read fails too is it blocked. Fleet read failure, exit 3 (incomplete) or exit 4 (source unreadable): action-type block (exit 2) naming 狀態未知.
 * Other internal errors: one stderr line, one audit row, exit 0.
 */
'use strict';
require('./_shared/hook-log.js').armStats('close-dangling-guard', module);

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { classifyFleetRead, parseRootTree, showTask, hubSpawn } = require('../scripts/lib/pm-readback.js');
const { logTarget } = require('./_shared/hook-log.js');
const { lex, normalize, stripHeredocs, shellScriptBody } = require('./lib/bash-lexer.js');
const dangling = require('../scripts/lib/dangling-close.js');
const classEscalation = require('../scripts/lib/class-escalation.js');

const HOOK = 'close-dangling-guard';
const ID26 = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const HEREDOC = /<<-?[ \t]*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1[^\n]*\n([\s\S]*?)\n[ \t]*\2(?=\n|$)/g;
const CARRIER = /^\$\(\s*cat\s*<<-?\s*['"]?[A-Za-z_]/;
const RELATES_HINT = 'fleet task show 讀不到 relates，只認 parent_task_id 鏈：後續單要是本單的子單或祖先（fleet task open --parent <本單>，或 後續: 指向父單）';

function audit(rule, decision, intercepted, env) {
  try {
    const t = logTarget(env);
    if (!t) return;
    if (t.dflt) fs.mkdirSync(path.dirname(t.file), { recursive: true, mode: 0o700 });
    fs.appendFileSync(t.file, `${JSON.stringify({ hook: HOOK, rule, decision, intercepted, at: new Date().toISOString() })}\n`, { mode: 0o600 });
  } catch (e) { process.stderr.write(`${HOOK}: audit failed: ${e.message}\n`); }
}

function off(env) { return /^(off|0|false|no)$/i.test(String(env.AUTOPILOT_CLOSE_DANGLING_GUARD || '').trim()); }

function heredocBodies(command) {
  const out = [];
  const re = new RegExp(HEREDOC.source, 'g');
  let m;
  while ((m = re.exec(command))) out.push(m[3]);
  return out;
}

// Closing calls in a Bash command: { id, idLiteral, text, unreadable }.
function bashCalls(command, out) {
  const { segs, subs } = lex(stripHeredocs(command));
  for (const s of segs) {
    const w = normalize(s.words);
    if (w.length) {
      const head = w[0].text.split('/').pop();
      let k = 1;
      while (head === 'fleet' && k < w.length && w[k].text.startsWith('-')) k += 1;
      if (head === 'fleet' && w[k] && w[k].text === 'task' && w[k + 1] && (w[k + 1].text === 'result' || w[k + 1].text === 'close')) {
        const verb = w[k + 1].text;
        const rest = w.slice(k + 2);
        const idIdx = rest.findIndex((x) => !x.text.startsWith('-'));
        const idWord = idIdx >= 0 ? rest[idIdx] : null;
        const after = rest.filter((_, i) => i !== idIdx);
        let isDone = verb === 'close';
        const words = [];
        let unreadable = false;
        let statusSeen = false;
        for (const x of after) {
          if (x.text.startsWith('-')) {
            const eq = x.text.indexOf('=');
            if (eq > 0) words.push({ text: x.text.slice(eq + 1), dyn: x.dyn });
            continue;
          }
          if (verb === 'result' && !statusSeen) {
            statusSeen = true;
            if (x.text === 'done') isDone = true;
            continue;
          }
          words.push(x);
        }
        if (isDone) {
          for (const x of words) if (x.dyn && !CARRIER.test(x.text)) unreadable = true;
          out.push({ id: idWord ? idWord.text : '', idLiteral: !!idWord && !idWord.dyn, text: words.filter((x) => !(x.dyn && CARRIER.test(x.text))).map((x) => x.text).join('\n'), unreadable });
        }
      }
    }
    const body = shellScriptBody(s.words);
    if (body !== null) bashCalls(body, out);
  }
  for (const inner of subs) bashCalls(inner, out);
}

function fleetUnknown(why) {
  const e = new Error(why);
  e.fleetUnknown = true;
  return e;
}

function fleetTasks(env, id, run = spawnSync) {
  // 即時，因為結案當下要看子單是否還開著；讀舊的 tasks 全表會把剛開的後續單判成不存在而誤擋。
  const r = hubSpawn(env.FLEET_BIN || 'fleet', ['tasks', '--root', String(id)], { encoding: 'utf8', timeout: 3500, env, maxBuffer: 64 * 1024 * 1024 }, run);
  const tail = String(r.stderr || '').trim().split('\n').pop() || '';
  let why = '';
  if (classifyFleetRead(r).kind !== 'ok') why = (r.error && r.error.message) || tail || `exit ${r.status}`;
  else {
    // --root prints a text tree even with --json, so the text is parsed.
    const rows = parseRootTree(r.stdout);
    if (rows) return rows;
    why = 'unparseable --root output';
  }
  // 子樹讀不到：降級成單張判定（fleet task show <id> --json，沿用同一份判定，只是沒有子單資料）；單張也讀不到才擋。
  const bin = env.FLEET_BIN || 'fleet';
  const show = (x) => showTask(String(x), { run: (_c, args, o) => hubSpawn(bin, args, o, run), env, timeout: 3500 });
  const own = show(id);
  if (!own.ok) throw fleetUnknown(`fleet tasks failed: ${why}; single fallback failed: ${own.why}`);
  audit('tree-degraded-single', 'degrade', false, env);
  const rows = [];
  rows.single = (x) => {
    const s = show(x);
    if (s.ok) return s.task;
    if (s.absent) return null;
    throw fleetUnknown(`fleet task show failed: ${s.why}`);
  };
  rows.ancestors = dangling.lazyAncestors(id, (x) => show(x));
  return rows;
}

// Class escalation (plan 2026-12-07-class-escalation §6): closing an escalated (class_ticket) task as done needs a fault
// class on the ticket or in the close text, so a non-code lane cannot close a recurring-patch ticket without naming its class.
// A failed hub read skips this check (the dangling check below still blocks on its own reads).
function classCloseProblem({ id, idLiteral, text }, deps) {
  if (!idLiteral || !ID26.test(id) || typeof deps.show !== 'function') return null;
  let task;
  try {
    const s = deps.show(id);
    task = s && s.ok === true ? s.task : null;
  } catch { return null; }
  if (!task) return null;
  const withText = Object.assign({}, task, { body: `${task.body || ''}\n${text || ''}` });
  if (!classEscalation.readEscalation(withText).escalated && !(task.escalation && task.escalation.level === classEscalation.INTERFACE.ESCALATION_LEVEL_ON)) return null;
  const gate = classEscalation.closeClassGate(withText);
  return gate.ok ? null : `升級單（反覆補丁）結案前必須寫明故障類別：${gate.reason}`;
}

// -> null (allow) or [reasons]
function judge({ id, idLiteral, text, unreadable }, deps) {
  if (unreadable) return ['結案文字由變數或命令替換組成，讀不到內容；請改成字面文字（heredoc 用 <<\'EOF\' 帶引號）'];
  const classProblem = classCloseProblem({ id, idLiteral, text }, deps);
  if (classProblem) return [classProblem];
  if (!dangling.mentionsFollowup(text)) return null;
  if (!idLiteral || !ID26.test(id)) return [`結案提到後續，但單號不是逐字 26 碼（「${id || '（空）'}」），無法驗證子單`];
  const rows = deps.tasks(id);
  const children = rows.filter((r) => r && (r.parent_task_id === id || r.parent_id === id));
  const ancestors = rows.ancestors || dangling.lazyAncestors(id, deps.show);
  // A --root tree holds only the descendants; an ancestor named as the follow-up is read with its own show.
  const treeLookup = (x) => rows.find((r) => r && r.task_id === x) || (ancestors.has(x) ? ((s) => (s && s.ok === true ? s.task : null))(deps.show(x)) : null);
  const res = dangling.checkDangling({ text, taskId: id, children, ancestors, lookup: rows.single || treeLookup });
  if (res.ok) return null;
  return [...res.reasons, RELATES_HINT];
}

function decide(input, env, deps = {}) {
  const tool = input && input.tool_name;
  const ti = (input && input.tool_input) || {};
  const calls = [];
  if (tool === 'mcp__fleet__task_result') {
    const result = String(ti.result ?? ti.status ?? '');
    if (result !== 'done') return null;
    calls.push({ id: String(ti.task_id ?? ti.message_id ?? ''), idLiteral: true, text: String(ti.content ?? ti.text ?? ''), unreadable: false });
  } else if (tool === 'Bash' && typeof ti.command === 'string') {
    if (!/fleet/.test(ti.command) || !/\b(result|close)\b/.test(ti.command)) return null;
    bashCalls(ti.command, calls);
    if (!calls.length) return null;
    const unreadableDoc = dangling.unreadableHeredoc(ti.command);
    const bodies = heredocBodies(ti.command).join('\n');
    for (const c of calls) {
      c.text = [c.text, bodies].filter(Boolean).join('\n');
      if (unreadableDoc) c.unreadable = true;
    }
  } else return null;
  const dep = {
    tasks: deps.tasks || ((id) => fleetTasks(env, id)),
    show: deps.show || ((x) => showTask(String(x), { run: (_c, args, o) => hubSpawn(env.FLEET_BIN || 'fleet', args, o), env, timeout: 3500, cache: true })),
  };
  const problems = [];
  for (const c of calls) {
    const p = judge(c, dep);
    if (p) problems.push(...p);
  }
  return problems.length ? [...new Set(problems)] : null;
}

function main() {
  const env = process.env;
  let input;
  try { input = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { return; }
  if (off(env)) {
    const tool = input && input.tool_name;
    const cmd = input && input.tool_input && input.tool_input.command;
    if (tool === 'mcp__fleet__task_result' || (tool === 'Bash' && typeof cmd === 'string' && /fleet/.test(cmd))) audit('off', 'allow', false, env);
    return;
  }
  let problems;
  try { problems = decide(input, env); } catch (e) {
    if (e && e.fleetUnknown) {
      process.stderr.write(`BLOCKED: 狀態未知（${e.message}）。請重讀 fleet tasks 或查 counts。\n`);
      audit('unknown', 'block', true, env);
      process.exit(2);
    }
    process.stderr.write(`${HOOK}: ${e.message}\n`);
    audit('fail-open', 'allow', false, env);
    return;
  }
  if (!problems) return;
  audit('dangling_close', 'block', true, env);
  process.stderr.write(`BLOCKED: 結案（done）寫了「建議／下一步／後續」卻沒有可驗證的後續單：${problems.join('；')}。\n`);
  process.exit(2);
}

if (require.main === module) {
  try { main(); } catch (e) { process.stderr.write(`${HOOK}: ${e.message}\n`); }
}

module.exports = { decide, bashCalls, judge };
