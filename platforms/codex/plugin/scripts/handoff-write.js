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
 * A structured note (opts.noteObj, from handoff-note.js) is validated (schema, then scrub, then live references and
 * the delta rule) and rendered as the model section; precompact never takes a new note. --no-carry (the Stop gate's
 * give-up write) records model_note: missing even when an older section exists.
 * Exit: 0 written (stdout: JSON result) / 1 store refused / 2 scrub or note validation reject / 3 usage.
 */
const fs = require('fs');
const store = require('./lib/handoff-store.js');
const scrub = require('./lib/handoff-scrub.js');
const nv = require('./lib/handoff-note-validate.js');

const SCHEMA_VERSION = 1;
const NOTE_HEAD = '## 模型段';
const CARRY_TRIGGERS = new Set(['precompact', 'stop', 'seat-close']);

function parseArgs(argv) {
  const o = {};
  const map = { '--seat': 'seat', '--role': 'role', '--trigger': 'trigger', '--session-id': 'session_id', '--transcript-path': 'transcriptPath', '--seat-lease-id': 'seat_lease_id', '--model-note-file': 'noteFile', '--expected-prev-seq': 'expected_prev_seq', '--event-id': 'event_id', '--source-timeout-ms': 'timeoutMs', '--cwd': 'cwd' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--no-carry') { o.noCarry = true; continue; }
    const k = map[argv[i]];
    if (!k) return { error: `unknown argument ${argv[i]}` };
    o[k] = argv[++i];
  }
  return o;
}

const fmt = (list) => list.map((e) => `  ${e.field}: ${e.reason}`).join('\n');

// Prefer a timestamp the source already carries. Otherwise the handoff generation time.
function sourceObservedAt(data, generatedAt) {
  const keys = ['observed_at', 'pinned_at', 'as_of', 'collected_at', 'updated_at', 'ts'];
  if (data && typeof data === 'object') {
    for (const key of keys) {
      const value = data[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
  }
  return generatedAt;
}

function noteBody(text) {
  const i = text.indexOf(`\n${NOTE_HEAD}\n`);
  return i < 0 ? null : text.slice(i + NOTE_HEAD.length + 2).replace(/\s+$/, '');
}

// `--seat` accepts a short member name or a full ns/courier/member address. Storage always uses the short
// member name, so a full address lands in the same directory as `--seat <member>`.
function parseSeat(raw) {
  if (store.validSeat(raw)) return { seat: raw, address: null };
  const addr = store.normAddress(raw);
  if (!addr) return null;
  const parts = addr.split('/');
  if (!parts.every((p) => store.validSeat(p))) return null;
  return { seat: parts[2], address: addr };
}

function write(opts) {
  const env = opts.env || process.env;
  const { role, trigger } = opts;
  const parsedSeat = parseSeat(opts.seat);
  if (!parsedSeat) return { exit: 3, error: 'invalid --seat' };
  const seat = parsedSeat.seat;
  const profileSeat = parsedSeat.address || seat;
  if (!['pm', 'worker'].includes(role)) return { exit: 3, error: '--role must be pm or worker' };
  if (!store.TRIGGERS.has(trigger)) return { exit: 3, error: 'bad --trigger' };
  const timeoutMs = Number(opts.timeoutMs || env.AUTOPILOT_HANDOFF_SOURCE_TIMEOUT_MS || 3000);
  const profile = require(`./lib/handoff-profiles/${role}.js`).collect({ seat: profileSeat, timeoutMs, resumeTimeoutMs: Number(opts.timeoutMs || env.AUTOPILOT_HANDOFF_SOURCE_TIMEOUT_MS || 15000), cwd: opts.cwd || process.cwd(), env, sessionId: opts.session_id, transcriptPath: opts.transcriptPath });

  // A supplied transcript that yielded no operator line is an error, not an
  // empty field: refuse loudly instead of writing a handoff with no operator.
  if (typeof opts.transcriptPath === 'string' && opts.transcriptPath && profile.last_operator_error) {
    return { exit: 2, error: `last_operator unavailable: ${profile.last_operator_error}` };
  }

  if (trigger === 'precompact' && (opts.noteFile || opts.noteObj)) return { exit: 3, error: 'precompact never writes a new model section (it carries the previous one)' };
  let noteText = null;
  if (opts.noteFile) noteText = fs.readFileSync(opts.noteFile, 'utf8').replace(/\s+$/, '');
  if (opts.noteObj) {
    const bad = nv.validateSchema(opts.noteObj, role);
    if (bad.length) return { exit: 2, error: `note rejected:\n${fmt(bad)}` };
    noteText = nv.render(opts.noteObj);
  }
  const hits = scrub.scan(profile.last_operator, 'last_operator', env).concat(noteText ? scrub.scan(noteText, 'model_note', env) : []);
  if (hits.length) return { exit: 2, error: `scrub rejected:\n${scrub.format(hits)}` };
  let warnings = [];
  if (opts.noteObj) {
    const dir = store.resolveDir(seat, undefined, env);
    const rows = store.readIndex(dir).sort((a, b) => a.seq - b.seq);
    const prev = rows.length ? rows[rows.length - 1] : null;
    const pn = store.readPointer(dir, 'LATEST_WITH_NOTE');
    let prevBody = null;
    if (pn) { try { prevBody = nv.noteBody(fs.readFileSync(`${dir}/${pn}`, 'utf8')); } catch { prevBody = null; } }
    // No hub verifyOpen here: the writer stays offline-checked (profile vs note only). Hub verdicts
    // belong to the read side (handoff-read conflicts / pm-resume), where a false "查無" misleads.
    const live = nv.validateLive(opts.noteObj, { profile, prevOpenIds: prev ? prev.open_ids || [] : null, prevBody, body: noteText });
    if (live.errors.length) return { exit: 2, error: `note rejected:\n${fmt(live.errors)}` };
    warnings = live.warnings;
  }

  const res = store.commit({
    seat, trigger, session_id: opts.session_id, seat_lease_id: opts.seat_lease_id || null, expected_prev_seq: opts.expected_prev_seq, event_id: opts.event_id, env, now: opts.now,
    build(ctx) {
      let status = 'missing';
      let body = null;
      let carriedFrom = null;
      if (noteText) { status = 'present'; body = noteText; }
      else if (CARRY_TRIGGERS.has(trigger) && !opts.noCarry && ctx.latestWithNote) {
        body = noteBody(ctx.latestWithNote.text);
        if (body !== null) { status = 'carried'; carriedFrom = ctx.latestWithNote.seq; }
      }
      const fm = [
        '---', `schema_version: ${SCHEMA_VERSION}`, `seat: ${seat}`, `role: ${role}`, `session_id: ${opts.session_id || ''}`,
        `seat_lease_id: ${opts.seat_lease_id || 'null'}`, `work_cursor: ${profile.work_cursor || ''}`,
        `seq: ${ctx.seq}`, `ts: ${ctx.ts}`, `trigger: ${trigger}`, `prev_file: ${ctx.prev ? ctx.prev.file : ''}`,
        `prev_sha16: ${ctx.prev ? ctx.prev.sha16 : ''}`, `model_note: ${status}`, `carried_from: ${carriedFrom === null ? '' : carriedFrom}`,
        `hub_truncated: ${profile.hub_truncated}`, `last_operator: ${JSON.stringify(profile.last_operator || '')}`, '---', '',
      ];
      const mech = ['## 機械段'];
      for (const [name, data] of Object.entries(profile.sources)) {
        const observed = sourceObservedAt(data, ctx.ts);
        mech.push(`### ${name} (status: ${data.status}, observed_at: ${observed})`, JSON.stringify(data));
      }
      const text = fm.concat(mech, body === null ? [] : ['', NOTE_HEAD, body], ['']).join('\n');
      return { text, has_model_note: body !== null, open_ids: profile.open_ids, work_cursor: profile.work_cursor || '', summary: profile.summary };
    },
  });
  if (res.ok && warnings.length) res.warnings = warnings;
  return res.ok ? { exit: 0, result: res } : { exit: 1, error: res.error, result: res };
}

module.exports = { write, parseArgs, sourceObservedAt };

if (require.main === module) {
  const a = parseArgs(process.argv.slice(2));
  if (a.error || !a.seat || !a.role || !a.trigger) { process.stderr.write(`${a.error || 'usage: --seat --role --trigger required'}\n`); process.exit(3); }
  const r = write(a);
  if (r.error) process.stderr.write(`${r.error}\n`);
  if (r.result) process.stdout.write(`${JSON.stringify(r.result)}\n`);
  process.exit(r.exit);
}
