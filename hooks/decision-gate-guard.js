#!/usr/bin/env node
/**
 * decision-gate-guard — PreToolUse/mcp__fleet__send + Bash `fleet send ...`
 * (default-on, inert until config `decision_gate_guard` is true or AUTOPILOT_DECISION_GATE_GUARD=1)
 *
 * PM tracking-loss plan v3, M3 D2 "send 的決定逐筆綁單" (Fleet-Task 01M8NBBPZ1E5H01C4AD0X41TD6). The failure it blocks: a send
 * that declares an explicit decision ([decision: <id>]) with no valid task / no-task binding, or carries an invalid
 * `[task: ..]` / `[no-task: ..]` declaration (e.g. `no-task:dispatched`), so a decision is announced as dispatched with no
 * live task behind it. The hook does NO text matching itself: it hands the message content (stdin) and meta to the PM's
 * decision_gate.py and obeys its exit code. Questions, quotes, negations and progress reports pass (judged by the script).
 *
 * Config keys (config.json):
 *   decision_gate_guard        true turns the hook on (env AUTOPILOT_DECISION_GATE_GUARD=1 on, =0 forces off)
 *   decision_gate_script       path of decision_gate.py (lives in the pm repo; not in this repo)
 *   decision_gate_notice_file  spool file the patrol reads for fail-open notices
 *
 * Run: `python3 <decision_gate_script> send --meta <json>`, content on stdin, 2 s timeout (child killed).
 *   exit 0 -> allow.  exit 3 -> this hook exits 2 and stderr carries the script's reason (missing decision keys / invalid declarations).
 *
 * meta (from tool_input, only fields decision_gate.check_send reads): {"decisions": tool_input.decisions, "bindings": tool_input.bindings}.
 * Task / no-task / decision markers travel inside content ([decision: id], [bind: id=value], [task: ..], [no-task: ..]).
 * Only a send with non-empty content is judged (to / fyi do not exempt: fyi=true sends are judged too).
 * Bash: `fleet send <address> <text...>` (inline text, or `-f/--file <file>`; `--stdin` bodies are not visible and pass).
 *
 * Fail-open (script missing, spawn error, timeout, unparsable/odd exit code, unreadable config) -> exit 0 AND one spool line
 * appended to decision_gate_notice_file (falls back to stderr if the file is not writable), for the patrol to read:
 *     <ISO time>\tdecision-gate-guard\tfail-open\t<reason>\n
 *
 * SUNSET: P1 — the fleet authoritative writer validates at the commit point; remove this copy then.
 * Opt-out: AUTOPILOT_DECISION_GATE_GUARD=0.
 */
'use strict';
require('./_shared/hook-log.js').armStats('decision-gate-guard', module);

const fs = require('fs');
const { spawnSync } = require('child_process');
const { configPath } = require('../scripts/lib/config-path.js');

const TIMEOUT_MS = 2000;

function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }

// Words of every simple command, quotes honoured, separators ; & | newline.
function commands(command) {
  const out = [];
  let words = [];
  let cur = null;
  const push = () => { if (cur !== null) { words.push(cur); cur = null; } };
  const end = () => { push(); if (words.length) out.push(words); words = []; };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (c === "'" || c === '"') {
      const j = command.indexOf(c, i + 1);
      const stop = j < 0 ? command.length : j;
      cur = (cur || '') + command.slice(i + 1, stop);
      i = stop;
    } else if (c === '\\' && i + 1 < command.length) { cur = (cur || '') + command[++i];
    } else if (c === ';' || c === '&' || c === '|' || c === '\n') { end();
    } else if (c === ' ' || c === '\t') { push();
    } else cur = (cur || '') + c;
  }
  end();
  return out;
}

const VALUE_FLAGS = new Set(['--priority', '--executors', '--attach']);

// Bodies of `fleet send <address> <text...>` calls in a Bash command.
function bashSendBodies(command) {
  if (!/fleet/.test(command) || !/send/.test(command)) return [];
  const bodies = [];
  for (const w of commands(command)) {
    const at = w.findIndex((x) => x === 'fleet' || x.endsWith('/fleet'));
    if (at < 0 || w[at + 1] !== 'send') continue;
    const rest = w.slice(at + 2);
    const pos = [];
    let file = null;
    let stdin = false;
    for (let i = 0; i < rest.length; i++) {
      const x = rest[i];
      if (x === '-f' || x === '--file') file = rest[++i];
      else if (x === '--stdin') stdin = true;
      else if (VALUE_FLAGS.has(x)) i++;
      else if (x.startsWith('-') && x.length > 1) continue;
      else pos.push(x);
    }
    if (stdin) continue;
    let body = pos.slice(1).join(' ');
    if (file) { try { body = fs.readFileSync(file, 'utf8'); } catch { continue; } }
    if (body.trim()) bodies.push(body);
  }
  return bodies;
}

// [{content, meta}] for every send this tool call would make.
function sends(input) {
  const tool = input && input.tool_name;
  const ti = (input && input.tool_input) || {};
  if (tool === 'mcp__fleet__send') {
    if (typeof ti.content !== 'string' || !ti.content.trim()) return [];
    const meta = {};
    if (Array.isArray(ti.decisions)) meta.decisions = ti.decisions;
    if (ti.bindings && typeof ti.bindings === 'object') meta.bindings = ti.bindings;
    return [{ content: ti.content, meta }];
  }
  if (tool === 'Bash' && typeof ti.command === 'string') return bashSendBodies(ti.command).map((content) => ({ content, meta: {} }));
  return [];
}

function notice(env, reason) {
  const line = `${new Date().toISOString()}\tdecision-gate-guard\tfail-open\t${String(reason).replace(/[\t\r\n]+/g, ' ')}\n`;
  try {
    const file = readJson(configPath({ env })).decision_gate_notice_file;
    if (!file) throw new Error('no notice file');
    fs.appendFileSync(file, line);
  } catch { process.stderr.write(line); }
}

// -> {allow:true} | {allow:true, failOpen:reason} | {allow:false, reason}
function judge(send, script) {
  if (!script || !fs.existsSync(script)) return { allow: true, failOpen: `script missing: ${script || '(decision_gate_script unset)'}` };
  const r = spawnSync('python3', [script, 'send', '--meta', JSON.stringify(send.meta)], {
    input: send.content, encoding: 'utf8', timeout: TIMEOUT_MS, killSignal: 'SIGKILL',
  });
  if (r.error) return { allow: true, failOpen: r.error.code === 'ETIMEDOUT' ? `timeout > ${TIMEOUT_MS}ms` : `spawn failed: ${r.error.message}` };
  if (r.status === 0) return { allow: true };
  if (r.status === 3) {
    const reason = String(r.stderr || '').trim();
    if (!reason) return { allow: true, failOpen: 'exit 3 with no reason (unparsable output)' };
    return { allow: false, reason };
  }
  return { allow: true, failOpen: `unexpected exit ${r.status === null ? `signal ${r.signal}` : r.status}` };
}

function enabled(env) {
  if (env.AUTOPILOT_DECISION_GATE_GUARD === '0') return false;
  if (env.AUTOPILOT_DECISION_GATE_GUARD === '1') return true;
  try {
    const file = configPath({ env });
    return fs.existsSync(file) && readJson(file).decision_gate_guard === true;
  } catch { return false; }
}

function main() {
  const env = process.env;
  if (!enabled(env)) return;
  let input;
  try { input = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { return; }
  const list = sends(input);
  if (!list.length) return;
  let script = null;
  try { script = readJson(configPath({ env })).decision_gate_script; } catch { /* reported as missing script */ }
  const shadowMode = require('./_shared/shadow-mode.js');
  const mode = shadowMode.resolveMode('decision-gate-guard', env);
  if (mode === 'off') return;
  for (const s of list) {
    const v = judge(s, script);
    if (v.failOpen) { notice(env, v.failOpen); continue; }
    if (!v.allow) {
      if (mode === 'shadow') {
        shadowMode.recordWouldBlock('decision-gate-guard', 'decision_gate', input, v.reason, env);
        continue;
      }
      process.stderr.write(`BLOCKED: send 的決定未逐筆綁單（decision_gate）：${v.reason}\n`);
      process.exit(2);
    }
  }
}

if (require.main === module) {
  try { main(); } catch (e) { process.stderr.write(`decision-gate-guard: ${e.message}\n`); }
}

module.exports = { sends, bashSendBodies, judge };
