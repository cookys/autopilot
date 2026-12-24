#!/usr/bin/env node
/**
 * decision-recall-guard — PreToolUse/Bash `fleet send|reply ...`, mcp__fleet__send, mcp__fleet__reply (default-on)
 *
 * Fleet-Task 01M8Q2XXP4P106403D9QWCFW8X. The failure it blocks: a lane or PM sends a `[操作員決定]` message that asks
 * the operator a question the operator already answered (card d-3f8dd50f answered; the same question was opened again as
 * d-1ced5a06). Only a message whose first line (leading whitespace ignored) starts with `[操作員決定]` is judged.
 * The body is compared with answered cards / ledger / records by scripts/lib/decision-recall.js; a similar answered
 * question -> exit 2, stderr names the card, answer_id and the answer.
 * Pass: add a line `[not-answered-before: <why this differs>]` (non-empty reason) to the body.
 * Off: AUTOPILOT_DECISION_RECALL=off skips the similarity check.
 * Fail-open: any error exits 0 with no stdout.
 * Removed in 01MAAYRZQ01EM3ZDA3YKX3DQ5V: the `替代路徑已試:` / `舊卡查詢:` evidence-line requirement
 * (no incident; the accident this hook exists for is a repeated answered question).
 * Bash bodies: `fleet send <address> <text...>` / `fleet reply <message_id> <text...>` (inline, or -f/--file; --stdin not visible).
 */
'use strict';

const fs = require('fs');

if (require.main === module) require('./_shared/seat-cap.js').capSelf(__filename);
require('./_shared/hook-log.js').armStats('decision-recall-guard', module);

const { observeOnly, recordObserve } = require('./_shared/seat-cap.js');

const HEADER = /^\s*\[操作員決定\]/;
const MARK = /\[not-answered-before:\s*([^\]]*\S[^\]]*)\]/;

// Words of every simple command, quotes honoured, separators ; & | newline (same shape as decision-gate-guard.js).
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

function bashBodies(command) {
  if (!/fleet/.test(command) || !/(send|reply)/.test(command)) return [];
  const bodies = [];
  for (const w of commands(command)) {
    const at = w.findIndex((x) => x === 'fleet' || x.endsWith('/fleet'));
    if (at < 0 || (w[at + 1] !== 'send' && w[at + 1] !== 'reply')) continue;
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

function bodiesOf(input) {
  const tool = input && input.tool_name;
  const ti = (input && input.tool_input) || {};
  if (tool === 'mcp__fleet__send' || tool === 'mcp__fleet__reply') return typeof ti.content === 'string' && ti.content.trim() ? [ti.content] : [];
  if (tool === 'Bash' && typeof ti.command === 'string') return bashBodies(ti.command);
  return [];
}

// -> { block: false } | { block: true, message }
function judge(body, recall) {
  if (!HEADER.test(body)) return { block: false };
  if (MARK.test(body)) return { block: false };
  const r = recall(body);
  if (!r.hits.length) return { block: false };
  const h = r.hits[0];
  const dr = require('../scripts/lib/decision-recall.js');
  return { block: true, message: `BLOCKED: ${dr.describe(h)}。照它執行；若真的不同，在內文加一行 [not-answered-before: <為何不同>] 再送\n` };
}

function main() {
  const dr = require('../scripts/lib/decision-recall.js');
  const on = dr.enabled(process.env);
  let input;
  try { input = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { return; }
  // Observe-only run (foundation seat inside the post-tool-chain): judge, count, never block
  // and never print. rule is the guard's fixed rule name; the message text is not recorded.
  const observe = observeOnly('decision-recall-guard');
  const sub = !!(input && typeof input.agent_id === 'string' && input.agent_id);
  let warned = false;
  for (const body of bodiesOf(input)) {
    const v = judge(body, (text) => {
      if (!on) return { hits: [] };
      const r = dr.recall(text.replace(HEADER, ''), { env: process.env });
      const ws = dr.warnings(r.notes);
      if (observe && ws.length) warned = true;
      for (const w of ws) if (!observe) process.stderr.write(`decision-recall-guard: ${w}\n`);
      return r;
    });
    if (v.block) {
      if (observe) {
        // One deny row per call, then stop — the standalone run above leaves on its first block too.
        recordObserve({ hook: 'decision-recall-guard', rule: 'decision-recall', would: 'deny', sub });
        break;
      }
      process.stderr.write(v.message); process.exit(2);
    }
  }
  // The warnings an observe run swallowed: one row per call, whatever the warning count.
  if (observe && warned) recordObserve({ hook: 'decision-recall-guard', rule: 'decision-recall', would: 'warn', sub });
}

if (require.main === module) {
  try { main(); } catch (e) { process.stderr.write(`decision-recall-guard: ${e.message}\n`); }
}

module.exports = { bodiesOf, bashBodies, judge, HEADER, MARK };
