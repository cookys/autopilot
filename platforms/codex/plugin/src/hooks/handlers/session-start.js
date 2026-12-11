'use strict';

const BASE_AUTOPILOT_CONTEXT = `You have **Autopilot** lifecycle skills. Invoke the skill that applies.`;

const path = require('path');
const { sessionStartBriefHeaderLine } = require('../../../hooks/lib/brief-header-template.js');
const OPEN_DECISION_JS = path.join(__dirname, '..', '..', '..', 'scripts', 'open-decision.js');
function shellQuotePath(p) {
  if (/^[A-Za-z0-9_/.:@%+=,-]+$/.test(p)) return p;
  return `'${String(p).replace(/'/g, `'\\''`)}'`;
}
const OPEN_DECISION_CMD = shellQuotePath(OPEN_DECISION_JS);
const openCardLine = (cmd) => `open a card: node ${cmd} open --category <money|identity|presence|goal|public-release|unbackable-loss|authority> --executor <a> --question <q> --option <l>::<d> --recommendation <l> --why <w> --not-authorized <b>. Card id d-+8 hex.`;
const OPEN_CARD_LINE = openCardLine(OPEN_DECISION_CMD);

function teamRole() {
  try { return require('../../../scripts/lib/team.js').resolve().role; } catch { return 'lane'; }
}

function ownerQuestionLine(slim) {
  const role = teamRole();
  if (role === 'solo' || role === 'pm') return slim ? openCardLine('${CLAUDE_PLUGIN_ROOT}/scripts/open-decision.js') : OPEN_CARD_LINE;
  // slim: a literal, worktree- and pin-independent path, so two sessions of one seat get the same bytes.
  const req = slim ? '${CLAUDE_PLUGIN_ROOT}/scripts/request-decision.js' : shellQuotePath(path.join(__dirname, '..', '..', '..', 'scripts', 'request-decision.js'));
  return `node ${req} send --question <q> --option <l>::<d> --recommendation <l> --boundary <b>. Request id (r- + 8 hex).`;
}
// A user-reader doc: it sits in the layout registry's guide dir (docs/ at bootstrap, docs/guide/ from P1).
const TOKEN_DISCIPLINE_DOC = path.join(__dirname, '..', '..', '..', ...require('../../../scripts/lib/repo-layout.js').path('guide_dir').split('/'), 'token-discipline.md');
const DECISION_SCHEMA = 'autopilot.decision/2';

// The live cards of the project, split by state the way scripts/open-decision.js show does: { open, awaiting_operator_action, pending_dispatch } (closed
// cards are records and are not returned). Only `open` is a pending question. Read failure => all empty.
function decisionEntriesByState(cwd) {
  const by = { open: [], awaiting_operator_action: [], pending_dispatch: [] };
  try {
    const fs = require('fs');
    const { scopeFromCwd } = require('../../status/project-key');
    const { commonDirOf, listScopeFiles, readScopeFile, cardState } = require('../../status/scope-key');
    const scope = scopeFromCwd(path.resolve(cwd || process.cwd()));
    const commonDir = commonDirOf(scope.repo_identity);
    if (!scope.project_key || !commonDir) return by;
    const dir = path.join(commonDir, 'autopilot', 'decisions');
    for (const file of listScopeFiles(dir, scope.project_key)) {
      if (!readScopeFile(file, { schema: DECISION_SCHEMA, projectKey: scope.project_key, identity: scope.repo_identity })) continue;
      let decisions = [];
      try {
        const v = JSON.parse(fs.readFileSync(file, 'utf8'));
        decisions = v && v.schema === DECISION_SCHEMA && Array.isArray(v.decisions) ? v.decisions : [];
      } catch { decisions = []; }
      for (const e of decisions) {
        if (e && typeof e.id === 'string' && e.id && typeof e.question === 'string' && e.question && by[cardState(e)]) by[cardState(e)].push(e);
      }
    }
    for (const k of Object.keys(by)) by[k].sort((a, b) => (Date.parse(a.opened_at) || 0) - (Date.parse(b.opened_at) || 0) || String(a.id).localeCompare(String(b.id)));
    return by;
  } catch {
    return { open: [], awaiting_operator_action: [], pending_dispatch: [] };
  }
}

// Open cards = pending questions only (awaiting_operator_action and pending_dispatch are not questions).
function openDecisionEntries(cwd) {
  return decisionEntriesByState(cwd).open;
}

function openDecisionCardLine(cwd) {
  const by = decisionEntriesByState(cwd);
  const ids = (a) => a.map((e) => e.id).join(', ');
  return (by.open.length ? `\nOpen decision cards (${by.open.length}): ${ids(by.open)}` : '')
    + (by.awaiting_operator_action.length ? `\nAnswered, waiting for the operator's own step (${by.awaiting_operator_action.length}): ${ids(by.awaiting_operator_action)}` : '')
    + (by.pending_dispatch.length ? `\nAnswered, not dispatched yet (${by.pending_dispatch.length}): ${ids(by.pending_dispatch)}` : '');
}

// PM seat only: open tasks stuck on the operator with no live decision card (scripts/operator-stuck-no-card.js, PM ruling 01M8AEPWKZ).
// Fail-open: any error, a missing script or a slow fleet gives ''. The list is advisory data for the PM, never an instruction.
function stuckNoCardLines() {
  try {
    const { resolveFleetSeat } = require('../../../hooks/_shared/fleet-seat.js');
    if (resolveFleetSeat({}) !== 'pm') return '';
    const { collectRows } = require('../../../scripts/operator-stuck-no-card.js');
    const rows = collectRows(process.env.OPERATOR_STUCK_FLEET_BIN || 'fleet');
    if (!rows.length) return '';
    const cmd = shellQuotePath(path.join(__dirname, '..', '..', '..', 'scripts', 'operator-stuck-no-card.js'));
    return `\nOperator-blocked tasks without a live decision card (${rows.length})\nnode ${cmd}`;
  } catch { return ''; }
}

// F4 landing-file pickup (fleet plan oc-f4 R4.1): <git-common-dir>/fleet/decision-answers/<card_id>.json, schema fleet.decision-answer/1, written by
// the card's courier for a console answer. The file is a pickup hint, not a credential: it is acted on only after `fleet decision verify
// <card_id> <answer_id> --content-sha256 <content_sha256>` exits 0, and then the line carries the STORED answer verify printed, never the file's
// own fields. No courier speaking `decision` on this host -> nothing is read or shown. A failed verify is shown as unverified and not acted on.
const LANDING_SCHEMA_MAJOR = 'fleet.decision-answer/';
function landedAnswerLines(cwd) {
  try {
    const fs = require('fs');
    const fd = require('../../../scripts/lib/fleet-decision.js');
    const { scopeFromCwd } = require('../../status/project-key');
    const { commonDirOf } = require('../../status/scope-key');
    const scope = scopeFromCwd(path.resolve(cwd || process.cwd()));
    const commonDir = commonDirOf(scope.repo_identity);
    if (!commonDir) return '';
    const dir = path.join(commonDir, 'fleet', 'decision-answers');
    let names;
    // Filter BEFORE the cap: only a landing file whose card is still open in the ledger is pending (the courier closes the ledger entry, or
    // the session does, once an answer is handled). Stale files of closed cards must never crowd out a newer answer.
    const openIds = new Set(openDecisionEntries(cwd).map((e) => e.id));
    let all;
    try { all = fs.readdirSync(dir).filter((n) => /^d-[0-9a-f]{8}\.json$/.test(n)).sort(); } catch { return ''; }
    names = all.filter((n) => openIds.has(n.slice(0, -5)));
    if (names.length === 0) return '';
    const state = fd.probe();
    if (state === 'unsupported') return '';
    if (state === 'probe_error') return `\nConsole answers may be waiting (${names.length} landing file(s)) but the fleet courier probe failed, so none is verified or acted on`;
    const more = names.length > 5 ? names.length - 5 : 0;
    names = names.slice(0, 5);
    const out = [];
    for (const n of names) {
      const card = n.slice(0, -5);
      let f;
      try { f = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')); } catch { out.push(`${card} (unreadable landing file; not acted on)`); continue; }
      if (!f || typeof f.schema !== 'string' || !f.schema.startsWith(LANDING_SCHEMA_MAJOR) || f.schema !== 'fleet.decision-answer/1' || f.card_id !== card
        || typeof f.answer_id !== 'string' || typeof f.content_sha256 !== 'string' || !f.content_sha256) { out.push(`${card} (unverified: unknown landing schema or missing fields; not acted on)`); continue; }
      const v = fd.verifyOnce(card, f.answer_id, f.content_sha256);
      const a = v.ok ? v.answer : null;
      if (!a || a.card_id !== card || a.answer_id !== f.answer_id) { out.push(`${card} (unverified: ${v.outcome}; not acted on)`); continue; }
      out.push(`${card} -> ${a.option !== null && a.option !== undefined ? `option ${JSON.stringify(a.option)}` : `free text ${JSON.stringify(a.free_text)}`} (answered on the console, verified; answer_id ${a.answer_id})`);
    }
    return `\nConsole answers waiting for you (act only on the verified ones, then tell the owner): ${out.join('; ')}${more ? `; and ${more} more` : ''}`;
  } catch {
    return '';
  }
}

const SLIM_TOKEN_DISCIPLINE_DOC = '${CLAUDE_PLUGIN_ROOT}/' + require('../../../scripts/lib/repo-layout.js').path('guide_dir') + '/token-discipline.md';

// The per-session lines of the base context (open cards, console answers, PM stuck list): moved to the first prompt in slim mode.
function volatileBaseLines(cwd = process.cwd()) {
  return `${openDecisionCardLine(cwd)}${landedAnswerLines(cwd)}${stuckNoCardLines()}`;
}

// source=compact already carried these rules before the summary. One pointer each, not the full template.
const COMPACT_RULE_POINTERS = 'After compact the standing rules are pointers: open a card with scripts/open-decision.js; a line starting [待決回覆] closes cards; token rules are docs/guide/token-discipline.md; agent brief fields are hooks/lib/brief-header-template.js.';

function buildBaseContext(cwd = process.cwd(), { slim = false, layered = null, compact = false } = {}) {
  if (compact && !(layered && typeof layered.text === 'string' && layered.text)) {
    return `${BASE_AUTOPILOT_CONTEXT}\n${COMPACT_RULE_POINTERS}${slim ? '' : volatileBaseLines(cwd)}`;
  }
  if (layered && typeof layered.text === 'string' && layered.text) {
    if (slim) {
      return `${BASE_AUTOPILOT_CONTEXT}\n${layered.text}`;
    }
    return `${BASE_AUTOPILOT_CONTEXT}\n${layered.text}${openDecisionCardLine(cwd)}${landedAnswerLines(cwd)}${stuckNoCardLines()}`;
  }
  if (slim) {
    return `${BASE_AUTOPILOT_CONTEXT}
${ownerQuestionLine(true)}
[待決回覆]: act; cards close. use the show tool.
Token discipline: ${SLIM_TOKEN_DISCIPLINE_DOC}
${sessionStartBriefHeaderLine()}`;
  }
  return `${BASE_AUTOPILOT_CONTEXT}
${ownerQuestionLine()}
[待決回覆]: act; cards close. use the show tool.
Token discipline: ${TOKEN_DISCIPLINE_DOC}
${sessionStartBriefHeaderLine()}${openDecisionCardLine(cwd)}${landedAnswerLines(cwd)}${stuckNoCardLines()}`;
}

// Appended to a trimmed recovery body. Counted inside the room left for that body.
const RECOVERY_CUT_LINE = '\n[...cut to fit the injection limit]';

function isRecoveryParts(value) {
  return Boolean(value)
    && typeof value === 'object'
    && !Array.isArray(value)
    && typeof value.head === 'string'
    && typeof value.body === 'string'
    && typeof value.tail === 'string';
}

function splitBodyChunks(body) {
  const starts = [];
  const re = /^## [^\n]*/gm;
  let m;
  while ((m = re.exec(body)) !== null) starts.push(m.index);
  if (!starts.length) return [{ text: body, reserved: false }];
  const chunks = [];
  if (starts[0] > 0) chunks.push({ text: body.slice(0, starts[0]), reserved: false });
  for (let i = 0; i < starts.length; i += 1) {
    const end = i + 1 < starts.length ? starts[i + 1] : body.length;
    const text = body.slice(starts[i], end);
    const nl = text.indexOf('\n');
    const header = nl < 0 ? text : text.slice(0, nl);
    chunks.push({ text, reserved: /\(reserved, never cut\b/.test(header) });
  }
  return chunks;
}

function fitBodyToRoom(body, room) {
  if (room <= 0) return '';
  if (body.length <= room) return body;
  const marker = RECOVERY_CUT_LINE;
  if (!/^## [^\n]*\(reserved, never cut\b/m.test(body)) {
    if (room >= marker.length) return body.slice(0, room - marker.length) + marker;
    return marker.slice(0, room);
  }
  const chunks = splitBodyChunks(body);
  const reservedLen = chunks.filter((c) => c.reserved).reduce((n, c) => n + c.text.length, 0);
  if (reservedLen <= room) {
    const optBudget = room - reservedLen;
    const useMarker = optBudget >= marker.length ? marker : '';
    let availOpt = optBudget - useMarker.length;
    let markerPlaced = !useMarker;
    const out = [];
    for (const c of chunks) {
      if (c.reserved) {
        out.push(c.text);
        continue;
      }
      if (availOpt >= c.text.length) {
        out.push(c.text);
        availOpt -= c.text.length;
      } else if (!markerPlaced) {
        const nl = availOpt > 0 ? '\n' : '';
        const sliceLen = Math.max(0, availOpt - nl.length);
        out.push(c.text.slice(0, sliceLen) + useMarker + nl);
        availOpt = 0;
        markerPlaced = true;
      }
    }
    const res = out.join('');
    return res.length <= room ? res : res.slice(0, room);
  }
  let onlyReserved = chunks.filter((c) => c.reserved).map((c) => c.text).join('');
  if (onlyReserved.length > room) {
    onlyReserved = onlyReserved.replace(/^### (?![^\n]*(?:reserved, never cut|red never cut))[^\n]*\n(?:(?!^### |^## )[\s\S])*/gm, '');
  }
  if (onlyReserved.length <= room) return onlyReserved;
  if (room >= marker.length) return onlyReserved.slice(0, room - marker.length) + marker;
  return marker.slice(0, room);
}

// head+tail fit in keep, but base + later blocks + head + tail do not, so the
// body room is negative. An empty body plus slice(0, keep) would cut the tail.
// Keep the full head (it carries the DATA sentence) and the full tail (closing
// wrapper tag), then the cut notice, then as much of the front of the base as
// still fits. The tail sits at the end; a length guard drops the front. Never throws.
function negativeRoomFallback(base, head, tail, keep) {
  const core = head + tail;
  let spare = keep - core.length;
  let notice = '';
  if (spare > 0) {
    notice = RECOVERY_CUT_LINE.slice(0, Math.min(RECOVERY_CUT_LINE.length, spare));
    spare -= notice.length;
  }
  const front = spare > 0 ? String(base).slice(0, spare) : '';
  let out = front + head + notice + tail;
  if (out.length > keep) out = out.slice(out.length - keep);
  return out;
}

// Last-resort length guard. Drop from the front so a tail that fits in keep
// is never the part that gets cut.
function guardKeepTail(context, tail, keep) {
  if (tail.length >= keep) return tail.slice(tail.length - keep);
  if (context.length <= keep && context.endsWith(tail)) return context;
  const roomForFront = keep - tail.length;
  const front = context.endsWith(tail)
    ? context.slice(0, context.length - tail.length).slice(-roomForFront)
    : context.slice(0, roomForFront);
  const out = front + tail;
  return out.length > keep ? out.slice(out.length - keep) : out;
}

// Object form reserves head and tail. A plain string stays on the original path.
function composeWithRecoveryObject({
  compactionRecovery,
  handoffInjected = '',
  intentHint = '',
  disableWarning = '',
  budgetWarning = '',
  updateNotice = '',
  injectHandoffSection,
  limit = 10000,
  keep = 9999,
  cwd,
  slim = false,
  layered = null,
  compact = false,
}) {
  const head = compactionRecovery.head;
  const body = compactionRecovery.body;
  const tail = compactionRecovery.tail;
  const base = buildBaseContext(cwd, { slim, layered, compact });

  const applySections = (recoveryText) => {
    let context = base;
    if (recoveryText) context += recoveryText;
    if (!handoffInjected && intentHint) context += intentHint;
    if (handoffInjected && typeof injectHandoffSection === 'function') {
      context = injectHandoffSection(context, handoffInjected);
    }
    if (disableWarning) context += disableWarning;
    if (budgetWarning) {
      const budgetBlock = `\n\n${budgetWarning}`;
      if (context.length + budgetBlock.length < limit) context += budgetBlock;
    }
    if (updateNotice) {
      const updateNoticeBlock = `\n\n${updateNotice}`;
      if (context.length + updateNoticeBlock.length < limit) context += updateNoticeBlock;
    }
    return context;
  };

  const fullRecovery = head + body + tail;
  const full = applySections(fullRecovery);
  // Under the limit, head+body+tail is the old string and nothing was trimmed.
  if (full.length < limit) return full;

  // Degenerate: head+tail alone exceed keep. The base, the body, and every
  // later block cannot all stay. Emit only the tail plus the one-line cut
  // notice, then truncate that to keep as a last resort. Never throws.
  if (head.length + tail.length > keep) {
    let out = tail + RECOVERY_CUT_LINE;
    if (out.length > keep) out = out.slice(0, keep);
    return out;
  }

  let context;
  if (full.startsWith(base + fullRecovery)) {
    // Later pieces were decided against the full recovery (same limit checks
    // as the string path) and are a pure suffix. Room for the body is
    // keep minus that suffix-and-base length, minus head, minus tail.
    const later = full.slice((base + fullRecovery).length);
    const othersLen = base.length + later.length;
    const room = keep - othersLen - head.length - tail.length;
    if (room < 0) return negativeRoomFallback(base, head, tail, keep);
    let fitted = fitBodyToRoom(body, room);
    context = base + head + fitted + tail + later;
    if (context.length >= limit) {
      const overflow = context.length - keep;
      fitted = fitted.slice(0, Math.max(0, fitted.length - overflow));
      context = base + head + fitted + tail + later;
    }
  } else {
    // A later rewriter (handoff spare <= 0 slices to keep) already cut the
    // full string. Measure the assembly with an empty body, which still
    // runs the same section order, and size the body from that.
    const emptyBody = applySections(head + tail);
    let othersLen = Math.max(0, emptyBody.length - head.length - tail.length);
    const afterHead = base.length + head.length;
    if (emptyBody.startsWith(base + head) && emptyBody.slice(afterHead).startsWith(tail)) {
      const later = emptyBody.slice(afterHead + tail.length);
      othersLen = base.length + later.length;
    }
    const room = keep - othersLen - head.length - tail.length;
    if (room < 0) return negativeRoomFallback(base, head, tail, keep);
    let fitted = fitBodyToRoom(body, room);
    context = applySections(head + fitted + tail);
    if (context.length >= limit) {
      const overflow = context.length - keep;
      const start = context.indexOf(head);
      const tailAt = start >= 0 ? context.indexOf(tail, start + head.length) : -1;
      if (start >= 0 && tailAt >= 0) {
        const prefix = context.slice(0, start + head.length);
        const mid = context.slice(start + head.length, tailAt);
        const suffix = context.slice(tailAt);
        context = prefix + mid.slice(0, Math.max(0, mid.length - overflow)) + suffix;
      }
    }
  }
  if (context.length >= limit) context = guardKeepTail(context, tail, keep);
  return context;
}

function composeSessionStartContext({
  compactionRecovery = '',
  handoffInjected = '',
  intentHint = '',
  disableWarning = '',
  budgetWarning = '',
  updateNotice = '',
  injectHandoffSection,
  limit = 10000,
  keep = 9999,
  cwd,
  slim = false,
  layered = null,
  compact = false,
}) {
  if (isRecoveryParts(compactionRecovery)) {
    return composeWithRecoveryObject({
      compactionRecovery,
      handoffInjected,
      intentHint,
      disableWarning,
      budgetWarning,
      updateNotice,
      injectHandoffSection,
      limit,
      keep,
      cwd,
      slim,
      layered,
      compact,
    });
  }

  let context = buildBaseContext(cwd, { slim, layered, compact });

  if (compactionRecovery) {
    context += compactionRecovery;
  }
  if (!handoffInjected && intentHint) {
    context += intentHint;
  }
  if (handoffInjected && typeof injectHandoffSection === 'function') {
    context = injectHandoffSection(context, handoffInjected);
  }
  if (disableWarning) {
    context += disableWarning;
  }
  if (budgetWarning) {
    const budgetBlock = `\n\n${budgetWarning}`;
    if (context.length + budgetBlock.length < limit) {
      context += budgetBlock;
    }
  }
  if (updateNotice) {
    const updateNoticeBlock = `\n\n${updateNotice}`;
    if (context.length + updateNoticeBlock.length < limit) {
      context += updateNoticeBlock;
    }
  }
  if (context.length >= limit) {
    context = context.slice(0, keep);
  }
  return context;
}

function buildSessionStartOutput({ context, claudePluginRoot }) {
  if (claudePluginRoot) {
    return {
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext: context,
      },
    };
  }
  return {
    additional_context: context,
  };
}

module.exports = {
  BASE_AUTOPILOT_CONTEXT,
  buildBaseContext,
  volatileBaseLines,
  composeSessionStartContext,
  buildSessionStartOutput,
  openDecisionEntries,
  openDecisionCardLine,
  stuckNoCardLines,
};
