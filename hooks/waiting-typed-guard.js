#!/usr/bin/env node
/**
 * waiting-typed-guard — PreToolUse, matcher Bash|mcp__fleet__task_progress|mcp__fleet__task_result (G6 樣本 5b, assignee 側)
 *
 * Failure it blocks: an assignee parks a task as `waiting` with no `waiting_on`, or with a free-text one, so nothing
 * will ever wake it and the task silently stalls. A waiting write must name a typed event that fires by itself.
 *
 * Blocks:
 *  - Bash `fleet task progress <id> waiting` without `--waiting-on <typed>` (typed = task:|card:|msg:|message:|release:<component>@<hex>|go:<task id>|external:|
 *    person:|operator:|host:|time:|resource: followed by a value; a variable value cannot be read and is refused);
 *  - Bash `fleet task waiting-on <id> none` (clears the wait) or an untyped target;
 *  - MCP task_progress with state `waiting` and an empty or untyped `waiting_on`;
 *  - MCP task_result whose `result ?? status` is `progress` and carries state `waiting` without a typed `waiting_on`.
 * Not checked here: a future `next_evidence_due` for external:/resource: waits (no CLI flag sets it with the progress
 * write; the Stop-gate `wait_untyped` RED, P3, reads it from `fleet pm status`).
 *
 * SUNSET: removed when the fleet writer rejects `progress waiting` without a typed target (plan §8 #5).
 * Opt-out: AUTOPILOT_WAITING_TYPED_GUARD=off|0|false|no (the skip writes an audit row).
 * Fail-open: any internal error -> one stderr line, one audit row, exit 0.
 */
'use strict';
require('./_shared/hook-log.js').armStats('waiting-typed-guard', module);

const fs = require('fs');
const path = require('path');
const { logTarget } = require('./_shared/hook-log.js');
const { lex, normalize, stripHeredocs, shellScriptBody } = require('./lib/bash-lexer.js');

const HOOK = 'waiting-typed-guard';
// release:<component>@<7-40 hex> (fleet release-wait, any component) and go:<26-char task id> follow the courier's wait_on.rs check_write_gate.
const TYPED_WAIT = /^((task|card|msg|message|external|person|operator|host|time|resource):\S|release:[a-z][a-z0-9_-]*@[0-9a-f]{7,40}$|go:[0-9A-HJKMNP-TV-Z]{26}$)/;
const FLAG_VALUE = new Set(['--waiting-on', '--blocked-on', '--card', '--state', '--note']);

function audit(rule, decision, intercepted, env) {
  try {
    const t = logTarget(env);
    if (!t) return;
    if (t.dflt) fs.mkdirSync(path.dirname(t.file), { recursive: true, mode: 0o700 });
    fs.appendFileSync(t.file, `${JSON.stringify({ hook: HOOK, rule, decision, intercepted, at: new Date().toISOString() })}\n`, { mode: 0o600 });
  } catch (e) { process.stderr.write(`${HOOK}: audit failed: ${e.message}\n`); }
}

function off(env) { return /^(off|0|false|no)$/i.test(String(env.AUTOPILOT_WAITING_TYPED_GUARD || '').trim()); }

const typed = (v) => typeof v === 'string' && TYPED_WAIT.test(v.trim());

function bashProblems(command, out) {
  const { segs, subs } = lex(stripHeredocs(command));
  for (const s of segs) {
    const w = normalize(s.words);
    if (w.length && w[0].text.split('/').pop() === 'fleet') {
      let k = 1;
      while (k < w.length && w[k].text.startsWith('-')) k += 1;
      const verb = w[k + 1] && w[k] && w[k].text === 'task' ? w[k + 1].text : '';
      const rest = w.slice(k + 2);
      if (verb === 'progress') {
        let waiting = false;
        let waitingOn = null;
        let seen = 0;
        for (let m = 0; m < rest.length; m += 1) {
          const t = rest[m].text;
          if (t === '--waiting-on') { waitingOn = rest[m + 1] || { text: '', dyn: false }; m += 1; continue; }
          if (t.startsWith('--waiting-on=')) { waitingOn = { text: t.slice(13), dyn: rest[m].dyn }; continue; }
          if (t === '--state' && rest[m + 1] && rest[m + 1].text === 'waiting') { waiting = true; m += 1; continue; }
          if (t === '--state=waiting') { waiting = true; continue; }
          if (FLAG_VALUE.has(t)) { m += 1; continue; }
          if (t.startsWith('-')) continue;
          seen += 1;
          if (seen === 2 && t === 'waiting') waiting = true;
        }
        if (waiting) {
          if (!waitingOn || !waitingOn.text.trim()) out.push('fleet task progress waiting 缺 --waiting-on <typed>（task:/card:/msg:/person:/external:… 之一）');
          else if (waitingOn.dyn) out.push('--waiting-on 的值是變數或命令替換，讀不到；請逐字寫出 typed 目標');
          else if (!typed(waitingOn.text)) out.push(`--waiting-on「${waitingOn.text}」不是 typed 目標（task:/card:/msg:/person:/external:… 之一）`);
        }
      } else if (verb === 'waiting-on') {
        const target = rest.filter((x) => !x.text.startsWith('-'))[1];
        if (target && target.text === 'none') out.push('fleet task waiting-on <id> none 會清掉等待目標；等待中的單不能留空，改設 typed 目標或離開 waiting');
        else if (target && !target.dyn && !typed(target.text)) out.push(`waiting-on「${target.text}」不是 typed 目標`);
      }
    }
    const body = shellScriptBody(s.words);
    if (body !== null) bashProblems(body, out);
  }
  for (const inner of subs) bashProblems(inner, out);
}

function decide(input) {
  const tool = input && input.tool_name;
  const ti = (input && input.tool_input) || {};
  const out = [];
  if (tool === 'mcp__fleet__task_progress') {
    if (ti.state === 'waiting' && !typed(ti.waiting_on)) out.push(`task_progress state=waiting 的 waiting_on 缺或不是 typed 目標（現為「${ti.waiting_on ?? ''}」）`);
  } else if (tool === 'mcp__fleet__task_result') {
    if (String(ti.result ?? ti.status ?? '') === 'progress' && ti.state === 'waiting' && !typed(ti.waiting_on)) out.push(`task_result progress state=waiting 的 waiting_on 缺或不是 typed 目標（現為「${ti.waiting_on ?? ''}」）`);
  } else if (tool === 'Bash' && typeof ti.command === 'string') {
    if (!/fleet/.test(ti.command) || !/\b(progress|waiting-on)\b/.test(ti.command)) return null;
    bashProblems(ti.command, out);
  } else return null;
  return out.length ? [...new Set(out)] : null;
}

function relevant(input) {
  const tool = input && input.tool_name;
  const cmd = input && input.tool_input && input.tool_input.command;
  return tool === 'mcp__fleet__task_progress' || tool === 'mcp__fleet__task_result' || (tool === 'Bash' && typeof cmd === 'string' && /fleet/.test(cmd));
}

function main() {
  const env = process.env;
  let input;
  try { input = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { return; }
  if (off(env)) { if (relevant(input)) audit('off', 'allow', false, env); return; }
  let problems;
  try { problems = decide(input); } catch (e) {
    process.stderr.write(`${HOOK}: ${e.message}\n`);
    audit('fail-open', 'allow', false, env);
    return;
  }
  if (!problems) return;
  audit('wait_untyped', 'block', true, env);
  process.stderr.write(`BLOCKED: waiting 必須指向會自己觸發的事件：${problems.join('；')}。例：fleet task progress <id> waiting --waiting-on task:<26碼> 說明。\n`);
  process.exit(2);
}

if (require.main === module) {
  try { main(); } catch (e) { process.stderr.write(`${HOOK}: ${e.message}\n`); }
}

module.exports = { decide, bashProblems };
