#!/usr/bin/env node
'use strict';
/**
 * handoff-write: the one writer of a seat handoff (plan docs/plans/2026-12-01-seat-handoff-files.md, P1).
 *   node scripts/handoff-write.js --seat <name> --role <pm|worker> --trigger <precompact|stop|seat-close|manual>
 *        [--session-id ID] [--model-note-file F] [--expected-prev-seq N] [--event-id ID] [--source-timeout-ms N]
 * Machine section comes from a role profile (scripts/lib/handoff-profiles/<role>.js); each source has its own
 * timeout and degrades to `status: unavailable`. precompact/stop/seat-close without --model-note-file carry the
 * model section of LATEST_WITH_NOTE (model_note: carried) or mark it missing. last_operator and the model section
 * are scanned by handoff-scrub; a hit rejects the whole handoff (exit 2, nothing written, hit positions on stderr).
 * Exit: 0 written (stdout: JSON result) / 1 store refused / 2 scrub reject / 3 usage.
 */
const fs = require('fs');
const store = require('./lib/handoff-store.js');
const scrub = require('./lib/handoff-scrub.js');

const SCHEMA_VERSION = 1;
const NOTE_HEAD = '## 模型段';
const CARRY_TRIGGERS = new Set(['precompact', 'stop', 'seat-close']);

function parseArgs(argv) {
  const o = {};
  const map = { '--seat': 'seat', '--role': 'role', '--trigger': 'trigger', '--session-id': 'session_id', '--model-note-file': 'noteFile', '--expected-prev-seq': 'expected_prev_seq', '--event-id': 'event_id', '--source-timeout-ms': 'timeoutMs', '--cwd': 'cwd' };
  for (let i = 0; i < argv.length; i++) {
    const k = map[argv[i]];
    if (!k) return { error: `unknown argument ${argv[i]}` };
    o[k] = argv[++i];
  }
  return o;
}

function noteBody(text) {
  const i = text.indexOf(`\n${NOTE_HEAD}\n`);
  return i < 0 ? null : text.slice(i + NOTE_HEAD.length + 2).replace(/\s+$/, '');
}

function write(opts) {
  const env = opts.env || process.env;
  const { seat, role, trigger } = opts;
  if (!store.validSeat(seat)) return { exit: 3, error: 'invalid --seat' };
  if (!['pm', 'worker'].includes(role)) return { exit: 3, error: '--role must be pm or worker' };
  if (!store.TRIGGERS.has(trigger)) return { exit: 3, error: 'bad --trigger' };
  const timeoutMs = Number(opts.timeoutMs || env.AUTOPILOT_HANDOFF_SOURCE_TIMEOUT_MS || 3000);
  const profile = require(`./lib/handoff-profiles/${role}.js`).collect({ seat, timeoutMs, cwd: opts.cwd || process.cwd(), env });

  let noteText = null;
  if (opts.noteFile) noteText = fs.readFileSync(opts.noteFile, 'utf8').replace(/\s+$/, '');
  const hits = scrub.scan(profile.last_operator, 'last_operator', env).concat(noteText ? scrub.scan(noteText, 'model_note', env) : []);
  if (hits.length) return { exit: 2, error: `scrub rejected:\n${scrub.format(hits)}` };

  const res = store.commit({
    seat, trigger, session_id: opts.session_id, expected_prev_seq: opts.expected_prev_seq, event_id: opts.event_id, env, now: opts.now,
    build(ctx) {
      let status = 'missing';
      let body = null;
      let carriedFrom = null;
      if (noteText) { status = 'present'; body = noteText; }
      else if (CARRY_TRIGGERS.has(trigger) && ctx.latestWithNote) {
        body = noteBody(ctx.latestWithNote.text);
        if (body !== null) { status = 'carried'; carriedFrom = ctx.latestWithNote.seq; }
      }
      const fm = [
        '---', `schema_version: ${SCHEMA_VERSION}`, `seat: ${seat}`, `role: ${role}`, `session_id: ${opts.session_id || ''}`,
        `seq: ${ctx.seq}`, `ts: ${ctx.ts}`, `trigger: ${trigger}`, `prev_file: ${ctx.prev ? ctx.prev.file : ''}`,
        `prev_sha16: ${ctx.prev ? ctx.prev.sha16 : ''}`, `model_note: ${status}`, `carried_from: ${carriedFrom === null ? '' : carriedFrom}`,
        `hub_truncated: ${profile.hub_truncated}`, '---', '',
      ];
      const mech = ['## 機械段'];
      for (const [name, data] of Object.entries(profile.sources)) mech.push(`### ${name} (status: ${data.status})`, JSON.stringify(data));
      const text = fm.concat(mech, body === null ? [] : ['', NOTE_HEAD, body], ['']).join('\n');
      return { text, has_model_note: body !== null, open_ids: profile.open_ids, summary: profile.summary };
    },
  });
  return res.ok ? { exit: 0, result: res } : { exit: 1, error: res.error, result: res };
}

module.exports = { write, parseArgs };

if (require.main === module) {
  const a = parseArgs(process.argv.slice(2));
  if (a.error || !a.seat || !a.role || !a.trigger) { process.stderr.write(`${a.error || 'usage: --seat --role --trigger required'}\n`); process.exit(3); }
  const r = write(a);
  if (r.error) process.stderr.write(`${r.error}\n`);
  if (r.result) process.stdout.write(`${JSON.stringify(r.result)}\n`);
  process.exit(r.exit);
}
