#!/usr/bin/env node
/**
 * class-close-guard — PreToolUse, matcher Bash|mcp__fleet__task_result (default-on)
 *
 * Class escalation (plan 2026-12-07-class-escalation §6): closing an escalated (class_ticket) task as done needs a
 * fault class on the ticket or in the close text, so a non-code lane cannot close a recurring-patch ticket without
 * naming its class. This is the one rule that outlived close-dangling-guard: that hook's own rule (a done close whose
 * text says 建議 / 下一步 / 後續 needs a follow-up task) was retired in hook-slim C4 (PM ruling 01M99DS50K point 5),
 * and its file and registration are gone. The class check was hosted there and is kept here unchanged.
 *
 * Triggers: MCP task_result whose `result ?? status` is `done`; Bash `fleet task result <id> done ...` and
 * `fleet task close <id> ...`. MCP text = `content ?? text`; id = `task_id ?? message_id`. Bash text = every word after
 * the id (minus the status word) plus heredoc bodies. Only a literal 26-char id is checked.
 *
 * Read: one `fleet task show <id> --json` from the local fleet-read cache only (peekEntry). A cache miss never
 * starts a hub read. Class: action-guard. A close target that is not a literal 26-character id, or whose show is
 * missing, unreadable or not in that cache, allows this close and logs the reason and id.
 * It never blocks a Stop. An unrelated internal error still fail-opens (docs/dev/hook-gate-classes.md).
 * Opt-out: AUTOPILOT_CLASS_CLOSE_GUARD=off|0|false|no (the skip writes an audit row).
 * Internal errors: one stderr line, one audit row, exit 0.
 */
'use strict';
require('./_shared/hook-log.js').armStats('class-close-guard', module);

const fs = require('fs');
const path = require('path');
const { logTarget } = require('./_shared/hook-log.js');
const { lex, normalize, stripHeredocs, shellScriptBody } = require('./lib/bash-lexer.js');
const classEscalation = require('../scripts/lib/class-escalation.js');

const HOOK = 'class-close-guard';
const ID26 = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const HEREDOC = /<<-?[ \t]*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1[^\n]*\n([\s\S]*?)\n[ \t]*\2(?=\n|$)/g;
const CARRIER = /^\$\(\s*cat\s*<<-?\s*['"]?[A-Za-z_]/;

function audit(rule, decision, intercepted, env) {
  try {
    const t = logTarget(env);
    if (!t) return;
    if (t.dflt) fs.mkdirSync(path.dirname(t.file), { recursive: true, mode: 0o700 });
    fs.appendFileSync(t.file, `${JSON.stringify({ hook: HOOK, rule, decision, intercepted, at: new Date().toISOString() })}\n`, { mode: 0o600 });
  } catch (e) { process.stderr.write(`${HOOK}: audit failed: ${e.message}\n`); }
}

function off(env) { return /^(off|0|false|no)$/i.test(String(env.AUTOPILOT_CLASS_CLOSE_GUARD || '').trim()); }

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

function unresolved(reason) {
  return `結案目標無法確認（${reason}）。請改用完整 26 碼單號再試`;
}

// Local cache only. The same 60 s window as hooks/lib/tri-state.js FRESH_MS. A miss returns
// not-ok and never falls through to a hub spawn.
function showCachedOnly(id, env) {
  const frc = require('../scripts/lib/fleet-read-cache.js');
  const argv = ['task', 'show', String(id), '--json'];
  let extra = [];
  try { extra = [require('../scripts/lib/fleet-task.js').bin(env)]; } catch { extra = []; }
  const bins = [...new Set([env.FLEET_BIN, ...extra, 'fleet', 'task-show'].filter(Boolean))];
  const envs = env.FLEET_ADDRESS ? [env, { ...env, FLEET_ADDRESS: '' }] : [env];
  const ttlMs = 60000;
  let hit = null;
  for (const e of envs) {
    for (const bin of bins) {
      const opts = { env: e, bin, ttlMs };
      if (bin === 'task-show') opts.binPath = String(env.FLEET_BIN || 'fleet');
      hit = frc.peekEntry(argv, opts);
      if (hit) break;
    }
    if (hit) break;
  }
  if (!hit || hit.status !== 0 || typeof hit.stdout !== 'string') {
    return { ok: false, why: !hit ? '本機快取沒有這張單' : `cached task show exit ${hit.status}` };
  }
  try {
    const task = JSON.parse(hit.stdout);
    if (!task || typeof task !== 'object' || Array.isArray(task)) return { ok: false, why: 'not a task' };
    const tid = String(task.task_id || task.id || '');
    if (tid && tid !== String(id)) return { ok: false, why: 'task_id mismatch' };
    return { ok: true, task };
  } catch (err) { return { ok: false, why: `bad json: ${err.message}` }; }
}

// A nonliteral or incomplete id refuses this close; unreadable state fails open. Only the show call is caught here;
// anything else still reaches main()'s fail-open path.
function classCloseProblem({ id, idLiteral, text, unreadable }, deps) {
  if (unreadable) return '結案文字含變數或命令替換，無法讀取；請使用字面文字';
  if (!idLiteral) return unresolved('單號不是字面值');
  if (!ID26.test(id)) return unresolved(`單號「${id || '（空）'}」不是完整 26 碼`);
  const failOpen = (why) => { process.stderr.write(`${HOOK}: ${id}: ${why}\n`); return null; };
  if (typeof deps.show !== 'function') return failOpen('沒有可用的本機讀取');
  let s;
  try { s = deps.show(id); } catch (e) { return failOpen(`本機快取讀取失敗：${(e && e.message) || e}`); }
  if (!s || s.ok !== true || !s.task) {
    const why = (s && (s.why || s.reason)) || '本機快取沒有這張單';
    return failOpen(String(why));
  }
  const task = s.task;
  const withText = Object.assign({}, task, { body: `${task.body || ''}\n${text || ''}` });
  if (!classEscalation.readEscalation(withText).escalated && !(task.escalation && task.escalation.level === classEscalation.INTERFACE.ESCALATION_LEVEL_ON)) return null;
  const gate = classEscalation.closeClassGate(withText);
  return gate.ok ? null : `升級單（反覆補丁）結案前必須寫明故障類別：${gate.reason}`;
}

function decide(input, env, deps = {}) {
  if (input && input.hook_event_name === 'Stop') return null;
  const tool = input && input.tool_name;
  const ti = (input && input.tool_input) || {};
  const calls = [];
  if (tool === 'mcp__fleet__task_result') {
    const result = String(ti.result ?? ti.status ?? '');
    if (result !== 'done') return null;
    calls.push({ id: String(ti.task_id ?? ti.message_id ?? ''), idLiteral: true, text: String(ti.content ?? ti.text ?? '') });
  } else if (tool === 'Bash' && typeof ti.command === 'string') {
    if (!/fleet/.test(ti.command) || !/\b(result|close)\b/.test(ti.command)) return null;
    bashCalls(ti.command, calls);
    if (!calls.length) return null;
    const bodies = heredocBodies(ti.command).join('\n');
    for (const c of calls) c.text = [c.text, bodies].filter(Boolean).join('\n');
  } else return null;
  const dep = {
    show: deps.show || ((x) => showCachedOnly(String(x), env)),
  };
  const problems = [];
  for (const c of calls) {
    const p = classCloseProblem(c, dep);
    if (p) problems.push(p);
  }
  return problems.length ? [...new Set(problems)] : null;
}

function main() {
  const env = process.env;
  let input;
  try { input = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { return; }
  const tool = input && input.tool_name;
  const cmd = input && input.tool_input && input.tool_input.command;
  const candidate = tool === 'mcp__fleet__task_result'
    || (tool === 'Bash' && typeof cmd === 'string' && /fleet/.test(cmd) && /\b(result|close)\b/.test(cmd));
  if (!candidate) return;
  const shadowMode = require('./_shared/shadow-mode.js');
  const mode = shadowMode.resolveMode(HOOK, env);
  if (off(env) || mode === 'off') {
    audit('off', 'allow', false, env);
    return;
  }
  let problems;
  try { problems = decide(input, env); } catch (e) {
    process.stderr.write(`${HOOK}: ${e.message}\n`);
    audit('fail-open', 'allow', false, env);
    return;
  }
  if (!problems) return;
  if (mode === 'shadow') {
    shadowMode.recordWouldBlock(HOOK, 'class_close', input, problems.join('；'), env);
    return;
  }
  audit('class_close', 'block', true, env);
  process.stderr.write(`BLOCKED: ${problems.join('；')}。\n`);
  process.exit(2);
}

if (require.main === module) {
  try { main(); } catch (e) { process.stderr.write(`${HOOK}: ${e.message}\n`); }
}

module.exports = { decide, bashCalls };
