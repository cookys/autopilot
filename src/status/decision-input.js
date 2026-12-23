'use strict';

// src/status/decision-input.js — the open owner questions of a watcher scope (mods P1W W2a-m).
// File: <git-common-dir>/autopilot/decisions/<scope_key>.json, schema autopilot.decision/2 (written by
// scripts/open-decision.js): one file per scope holding EVERY open question in `decisions`. Present = at least one open
// question; answered / withdrawn = the helper keeps the entry with status 'closed' (+ closed_at, answer), and this reader skips it.
// status 'awaiting_operator_action' = answered, but the operator must still do one step: listed, with status/answer/awaiting_operator, and the
// consumers draw it differently from a question. status 'pending_dispatch' = answered with an executor, dispatch not confirmed yet (close --dispatched ends it): listed, not a question either.
// Every scope file of the project counts (unbound + each root; see readDecision). A file counts only when every binding matches:
// schema, project_key, repo_identity and root_run_id agreeing with its own file name (null for the unbound file). Inside it an entry counts when it has a string id, a string question and a parseable opened_at that is
// not from the future (beyond a small slack); the others are ignored.
// Age never hides a question (expiry warns, never blocks): older than STALE_MS only sets `stale: true`; `age_s` is always given.
// Only `open-decision.js close --id` / `done --id` ends a question. Anything else is ignored.
// Orphan (BL-0163): a question the ask-decision hook opened (`origin: ask_user_question`, `turn_tracked: true` = the asker's turn file existed at open time;
// turn tracking has its own knob, so without the flag a missing file proves nothing) whose asking session left no turn file under
// <liveBase>/turn/ is `orphaned: true` — SessionEnd removes that file and answers close the entry, so an entry that outlived both
// was left by a session that died without a clean end (or by a wiped live dir). Derived from the session's own artefact, never from age.
// It only labels: the entry stays listed until `open-decision.js close --id`. Not judged (false) when no entry names a session, the entry is
// hand-opened (no origin), or the live dir itself is unavailable. A session killed hard with its live dir intact still has its turn file: not detected.
// Returns { value, sha256, file } where value is the list shaped for the renderer, oldest first:
//   [{ id, question, background, options: [{label, description}], recommendation, why, blocks, not_authorized, source, opened_at, stale, age_s, orphaned, status, answer, awaiting_operator, executor, asker, [kind], [due_at, due_state] }]
// or null when no entry counts and no picked file is damaged. kind is present only when stored; due_at + due_state only on a dated card (open --due): due_state is scope-key.js dueState at nowMs ('not_due' | 'due'); a 'due' card is listed
// first and a 'not_due' card last (scope-key.js dueRank), oldest first inside each group. A consumer that counts pending questions leaves 'not_due' cards out.
// When every picked file is damaged the shape is the same with `value: []` (`file: null`, `damaged` naming the files): damage must stay visible to the pane, and an
// empty value is "no card to show", never "there are cards".

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { scopeKeyOf, listScopeFiles, scanScopeFile, isClosedEntry, cardState, pickCards, dueState, dueRank } = require('./scope-key');
const { cleanLookTarget } = require('./look-target');

const STALE_MS = 7 * 86400 * 1000;
const FUTURE_SLACK_MS = 5 * 60 * 1000;

function decisionFile(commonDir, key, root) {
  return path.join(commonDir, 'autopilot', 'decisions', `${scopeKeyOf(key, root)}.json`);
}

const str = (v) => (typeof v === 'string' && v.trim() ? v : null);
const TITLE_CONTROL = require('../../scripts/lib/card-notice.js').CONTROL;

const ASK_ORIGIN = 'ask_user_question';

// True when the hook-opened entry's asking session has no turn file under <liveBase>/turn (see header). Fail-safe: false when it cannot be judged.
function sessionGone(e, liveBase) {
  if (e.origin !== ASK_ORIGIN || e.turn_tracked !== true || typeof e.opened_by_session !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(e.opened_by_session)) return false;
  if (typeof liveBase !== 'string' || !liveBase) return false;
  try {
    if (!fs.statSync(liveBase).isDirectory()) return false;
    return !fs.existsSync(path.join(liveBase, 'turn', `${e.opened_by_session}.json`));
  } catch (_error) {
    return false;
  }
}

function cleanAttachments(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.filter((x) => typeof x === 'string' && x.trim() && !TITLE_CONTROL.test(x)).map((x) => x.trim());
}

function viewOf(e, nowMs, liveBase) {
  if (!e || typeof e !== 'object' || typeof e.id !== 'string' || !e.id || typeof e.question !== 'string' || !e.question) return null;
  if (isClosedEntry(e)) return null; // a kept closed card is a record, not an open card
  const opened = Date.parse(e.opened_at);
  if (!Number.isFinite(opened) || opened - nowMs > FUTURE_SLACK_MS) return null;
  const options = (Array.isArray(e.options) ? e.options : []).filter((o) => o && typeof o === 'object' && typeof o.label === 'string' && o.label)
    .map((o) => ({ label: o.label, description: typeof o.description === 'string' ? o.description : '' }));
  return {
    id: e.id, title: str(e.title) && !TITLE_CONTROL.test(str(e.title)) ? str(e.title) : null, question: e.question, background: str(e.background), options, recommendation: str(e.recommendation), why: str(e.why),
    blocks: str(e.blocks), not_authorized: str(e.not_authorized), source: str(e.source), opened_at: new Date(opened).toISOString(),
    stale: nowMs - opened > STALE_MS, age_s: Math.max(0, Math.floor((nowMs - opened) / 1000)),
    orphaned: sessionGone(e, liveBase), origin: str(e.origin), kind: str(e.kind),
    attachments: cleanAttachments(e.attachments), look_target: cleanLookTarget(e.look_target),
    status: cardState(e),
    answer: str(e.answer), awaiting_operator: str(e.awaiting_operator), executor: str(e.executor), asker: str(e.asker), pending_dispatch_at: str(e.pending_dispatch_at),
    // additive, and only on a card that has them: an ordinary card's view stays byte-identical
    ...(str(e.kind) ? { kind: str(e.kind) } : {}),
    ...(dueState(e, nowMs) !== 'none' ? { due_at: new Date(Date.parse(e.due_at)).toISOString(), due_state: dueState(e, nowMs) } : {}),
  };
}

// The card's short title: an explicit `title` (written by scripts/open-decision.js --title) wins verbatim; otherwise derive one from
// the question — newline runs to single spaces, the trailing （共 N 題） dropped — capped at 20 code points: Array.from counts an emoji
// (a surrogate pair) as 1, and a unit count would split it at the cut.
function cardTitle(entry) {
  if (entry && typeof entry.title === 'string' && entry.title !== '' && !TITLE_CONTROL.test(entry.title)) return entry.title;
  const q = (entry && typeof entry.question === 'string' ? entry.question : '').replace(/[\r\n]+/g, ' ').trim().replace(/（共\s*\d+\s*題）$/, '').trim();
  if (Array.from(q).length <= 20) return q;
  return Array.from(q).slice(0, 20).join('') + '…';
}

// Every scope file of the project counts (the unbound one and every root's), not only the watcher scope's own: a session whose root
// changed mid-way (compaction, /reload-plugins) leaves its cards in several files, and the owner must see all of them. Each file is
// still bound to itself (schema, project_key, repo_identity, and root_run_id agreeing with its own file name). The same card shown on
// the pages of several roots is merged by id in the pane. `root` only keeps the signature of the call; it no longer narrows the read.
function readDecision({ commonDir, key, identity, nowMs, liveBase }) {
  try {
    if (!commonDir || !key) return null;
    const dir = path.dirname(decisionFile(commonDir, key, null));
    const value = [];
    const hashes = [];
    let first = null;
    let damaged = null; // only set when a picked file is damaged; absent (not []) when none, so a clean read is byte-identical
    // One card id, one state (pickCards in scope-key.js): the same id kept in several scope files shows once, in its most advanced state
    // (closed > awaiting_operator_action / pending_dispatch > open); equal rank: newest stamp, then first scope-file name.
    const sfs = [];
    for (const file of listScopeFiles(dir, key)) {
      const scanned = scanScopeFile(file, { schema: 'autopilot.decision/2', projectKey: key, identity });
      if (scanned && scanned.damaged) { (damaged || (damaged = [])).push({ file: scanned.file, error: scanned.error }); continue; }
      if (scanned && scanned.ok) sfs.push({ file, sf: scanned });
    }
    const winners = pickCards(sfs.flatMap(({ file, sf }) => sf.value.decisions.map((e) => ({ file, e }))));
    for (const { file, sf } of sfs) {
      const { raw } = sf;
      const views = winners.filter((w) => w.file === file).map((w) => viewOf(w.e, nowMs, liveBase)).filter(Boolean);
      if (views.length === 0) continue;
      value.push(...views);
      hashes.push(crypto.createHash('sha256').update(raw).digest('hex'));
      if (!first) first = file;
    }
    if (value.length === 0 && !damaged) return null; // no card anywhere: unchanged
    value.sort((a, b) => dueRank(a, nowMs) - dueRank(b, nowMs) || Date.parse(a.opened_at) - Date.parse(b.opened_at) || (a.id < b.id ? -1 : 1));
    return { value, sha256: hashes.length === 1 ? hashes[0] : crypto.createHash('sha256').update(hashes.join('\n')).digest('hex'), file: first, ...(damaged ? { damaged } : {}) };
  } catch (_error) {
    return null;
  }
}

// Does this project hold at least one VISIBLE card (open, awaiting_operator_action or pending_dispatch; any scope file)? The same read as the pane's data source, so "open" means the same thing
// to the opt-in rule of hooks/runs-watch-autostart.js, the unbound job page of the watcher and `open-decision.js` (BL cardvis).
function hasOpenDecision({ identity, key, nowMs = Date.now() }) {
  const commonDir = typeof identity === 'string' ? (/^git-common-dir:(.+)$/.exec(identity) || [])[1] : null;
  const read = readDecision({ commonDir, key, identity, nowMs, liveBase: null });
  // Damaged files only (value []) count as no card: an unreadable store must not read as "has cards" (autostart, the unbound job page).
  return read !== null && read.value.length > 0;
}

module.exports = { readDecision, hasOpenDecision, decisionFile, sessionGone, cardTitle, cleanLookTarget, STALE_MS };
