#!/usr/bin/env node
'use strict';
/**
 * handoff-note: the model's entry to a seat handoff (plan docs/plans/2026-12-01-seat-handoff-files.md, P2).
 *   node scripts/handoff-note.js --seat <name> [--role pm|worker] [--trigger manual|stop|seat-close]
 *        [--json-file F] [--session-id ID] [--event-id ID] [--expected-prev-seq N] [--cwd DIR]
 * Reads one JSON object from --json-file, else stdin:
 *   { "intent": "...", "next_steps": [{"kind":"act|wait","text":"...","ref":"<ticket|sha|op:n>","who":"..."}],
 *     "decisions": [{"text":"...","ref":"..."}], "traps": ["..."], "open_questions": ["..."],
 *     "landing": ["<path>@<sha>" | "task:<26-char id>" | "drop:<reason>" | "none"] }
 * intent is required for --role pm (20-240 chars); the whole JSON is at most 1800 chars. Validation (schema,
 * placeholder blacklist, ticket refs against the live sections, no verbatim copy when open work changed) and the
 * scrub run inside handoff-write; on a reject nothing is written and stderr names each field and reason.
 * Exit: 0 written (stdout: JSON result, `warnings` when a ref may lie beyond a truncated hub list or the task
 * query came back unreadable (任務查詢失敗 / 快取過期 — accepted with a warning naming the reason)) / 1 store refused /
 * 2 invalid note or scrub hit / 3 usage.
 */
const fs = require('fs');
const { write } = require('./handoff-write.js');

function parse(argv) {
  const map = { '--seat': 'seat', '--role': 'role', '--trigger': 'trigger', '--json-file': 'jsonFile', '--session-id': 'session_id', '--event-id': 'event_id', '--expected-prev-seq': 'expected_prev_seq', '--cwd': 'cwd', '--source-timeout-ms': 'timeoutMs' };
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const k = map[argv[i]];
    if (!k) return { error: `unknown argument ${argv[i]}` };
    o[k] = argv[++i];
  }
  return o;
}

function main(argv) {
  const a = parse(argv);
  if (a.error || !a.seat) { process.stderr.write(`${a.error || 'usage: --seat required'}\n`); return 3; }
  const role = a.role || 'worker';
  const trigger = a.trigger || 'manual';
  if (!['manual', 'stop', 'seat-close'].includes(trigger)) { process.stderr.write('--trigger must be manual, stop or seat-close\n'); return 3; }
  let raw;
  try { raw = fs.readFileSync(a.jsonFile || 0, 'utf8'); } catch (e) { process.stderr.write(`cannot read input: ${e.code || e.message}\n`); return 3; }
  let noteObj;
  try { noteObj = JSON.parse(raw); } catch (e) { process.stderr.write(`note rejected:\n  input: not valid JSON (${e.message})\n`); return 2; }
  const r = write({ ...a, role, trigger, noteObj });
  if (r.error) process.stderr.write(`${r.error}\n`);
  if (r.result) process.stdout.write(`${JSON.stringify(r.result)}\n`);
  return r.exit;
}

module.exports = { main };

if (require.main === module) process.exit(main(process.argv.slice(2)));
