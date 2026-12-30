#!/usr/bin/env node
'use strict';
/**
 * decision-claim.js — the live pane claims one decision card's answer with the fleet courier and prints the result as JSON.
 * Thin wrapper over scripts/lib/fleet-decision.js claim()/show(); the pane (mods/live/register.ts, CLAIM_SCRIPTS) runs it by argument vector in the background when the card's undo window
 * ends and the answer really goes out (PM 2026-12-23, 01MAHJ9DP4NJ91ZB3VJ0AG12VJ: nothing is registered inside the window).
 *
 *   node scripts/decision-claim.js <card_id> --option <label>      # the picked option's label
 *   node scripts/decision-claim.js <card_id> --free-text <text>    # a typed answer
 *   node scripts/decision-claim.js <card_id> --option <label> --free-text <note>   # an option plus a note (補充); stdout adds note_dropped_by_courier:true when an old courier kept only the option
 *   node scripts/decision-claim.js <card_id> --query               # read-only: what the courier has registered for the card, no claim
 * (the same pair as mods/live/model.ts decideAnswer: {option} | {freeText}.)
 *
 * stdout, one JSON line, exit 0 whenever it answered: { "ok": boolean, "answer_id": string|null, "reason": string|null }
 *   claimed                        -> ok true,  answer_id <id>,  reason null
 *   no courier that speaks `fleet decision` (probe 'unsupported') -> ok true, answer_id null: the pane sends the line without an id and the hook does not close the card (today's behaviour)
 *   probe failed / already answered / unknown card / card closed / courier unreachable / any other failure -> ok false, answer_id null, reason <short text>
 *   already answered (exit 3)      -> stdout also carries `answered`: the registered answer the courier rejected with ({option}/{free_text}), read from the rejection
 *                                     response when it carries one, else from the read-only `fleet decision show` — the pane names what the OTHER side answered
 *                                     (undokey1224 必修2), it never fills the owner's own pick. Unreadable -> answered null.
 *   --query                        -> ok true with `answered` (and answer_id when the record carries one); ok false + reason when the read-only show fails. Never claims.
 * Bad arguments exit 2 with {ok:false,...}. Node built-ins only. AUTOPILOT_FLEET_BIN, AUTOPILOT_CLAIM_RETRIES and AUTOPILOT_CLAIM_RETRY_MS are read by fleet-decision.js.
 */
const fd = require('./lib/fleet-decision');

// BL-0423: the pane runs this under an 8 s process limit (mods/live/register.ts CLAIM_MS), but
// fleet-decision.js defaults to a 10 s sleep between exit-9 retries — a dead courier would be
// killed mid-retry and never report. The pane claim keeps the same bounded attempts, with a
// short default delay so all of them fit inside its limit; an explicit AUTOPILOT_CLAIM_RETRY_MS
// (tests, callers) still wins, and the CLI paths that call claim() directly keep the 10 s default.
if (process.env.AUTOPILOT_CLAIM_RETRY_MS === undefined) process.env.AUTOPILOT_CLAIM_RETRY_MS = '1000';

const REASON = {
  already_answered: 'already answered',
  unknown: 'unknown card',
  card_closed: 'card closed',
  unreachable: 'courier unreachable',
};
const out = (o, rc) => { require('fs').writeSync(1, JSON.stringify(o) + '\n'); process.exit(rc); };

// the registered answer's content in a claim/show JSON: the courier's own `option` / `free_text` fields (the shape
// the courier prints for a claim), with a fallback to the wrapper shapes a courier may use. null = no readable content.
function answerOf(j) {
  if (j === null || typeof j !== 'object') return null;
  for (const o of [j, j.answer, j.decision, j.claim]) {
    if (o === null || typeof o !== 'object') continue;
    const option = typeof o.option === 'string' && o.option !== '' ? o.option : undefined;
    const free = [o.free_text, o.freeText].find((x) => typeof x === 'string' && x !== '');
    if (option !== undefined || free !== undefined) return { ...(option !== undefined ? { option } : {}), ...(free !== undefined ? { free_text: free } : {}) };
  }
  return null;
}

// the read-only fallback: what the courier has registered for the card (nothing is claimed or written)
function readRegistered(card) {
  const s = fd.show(card);
  return s.ok ? answerOf(s.json) : null;
}

function main(argv) {
  const [card, flag, value, ...rest] = argv;
  if (!card) return out({ ok: false, answer_id: null, reason: 'usage: decision-claim.js <card_id> --option <label> [--free-text <note>] | --free-text <text> | --query' }, 2);
  if (flag === '--query') {
    if (value !== undefined) return out({ ok: false, answer_id: null, reason: 'usage: decision-claim.js <card_id> --query' }, 2);
    const state = fd.probe();
    if (state === 'unsupported') return out({ ok: true, answer_id: null, answered: null, reason: null }, 0);
    if (state !== 'supported') return out({ ok: false, answer_id: null, answered: null, reason: 'courier probe failed' }, 0);
    const s = fd.show(card);
    return out({
      ok: s.ok,
      answer_id: s.json !== null && typeof s.json.answer_id === 'string' ? s.json.answer_id : null,
      answered: s.ok ? answerOf(s.json) : null,
      reason: s.ok ? null : 'show failed',
    }, 0);
  }
  const both = flag === '--option' && rest.length === 2 && rest[0] === '--free-text' && rest[1] !== undefined;
  if ((rest.length && !both) || value === undefined || (flag !== '--option' && flag !== '--free-text')) {
    return out({ ok: false, answer_id: null, reason: 'usage: decision-claim.js <card_id> --option <label> [--free-text <note>] | --free-text <text> | --query' }, 2);
  }
  const state = fd.probe();
  if (state === 'unsupported') return out({ ok: true, answer_id: null, reason: null }, 0);
  if (state !== 'supported') return out({ ok: false, answer_id: null, reason: 'courier probe failed' }, 0);
  const r = fd.claim(card, flag === '--option' ? (both ? { option: value, freeText: rest[1] } : { option: value }) : { freeText: value });
  if (r.outcome === 'claimed') return out({ ok: true, answer_id: r.answer_id, reason: null, ...(r.note_dropped_by_courier ? { note_dropped_by_courier: true } : {}) }, 0);
  const reason = REASON[r.outcome] || (r.detail ? r.detail.split('\n')[0].slice(0, 120) : 'claim failed');
  if (r.outcome === 'already_answered') return out({ ok: false, answer_id: null, reason, answered: answerOf(r.json) ?? readRegistered(card) }, 0);
  return out({ ok: false, answer_id: null, reason }, 0);
}

main(process.argv.slice(2));
