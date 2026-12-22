/**
 * permission-block-lib — the BLOCKED_ON_PERMISSION leg shared by hooks/awaiting-owner.js (Notification permission_prompt)
 * and scripts/permission-prompt-watch.js (pane-text fallback). Not a hook (`-lib.js` suffix). Built-ins + repo libs only.
 *
 * A session stopped at a Claude Code permission dialog (even under bypass: "Dangerous rm operation on statically-unresolvable
 * target") waits for the operator's own answer. DETECTION ONLY: nothing here sends keys, answers a prompt or approves anything.
 * The state is carried by the session's attention entry (state: "BLOCKED_ON_PERMISSION", pane_id, cwd, summary = the command)
 * and by the watcher state record. A permission dialog is NOT an owner decision card: nothing here opens one.
 * Legacy cards opened by an older version (origin permission_prompt) are closed when the prompt ends: through the stored
 * pointer when the entry/state still carries decision_id, or — when the pointer is lost — on this session's Stop /
 * UserPromptSubmit / SessionEnd if no permission dialog is pending (closeOrphanCards).
 */
'use strict';

const STATE = 'BLOCKED_ON_PERMISSION';
const ORIGIN = 'permission_prompt'; // legacy cards only: cards with this origin and this session are the only ones closed here

const { sanitizeSessionId } = require('../scripts/lib/live-state-dir.js');

function closeBlockedCard(file, id, sessionId) {
  if (typeof file !== 'string' || typeof id !== 'string' || !file || !id) return;
  const session = sanitizeSessionId(sessionId);
  require('../scripts/open-decision.js').closeDecisionById(file, id, (v) => v.origin === ORIGIN && v.opened_by_session === session, { withdrawn: true, reason: 'permission prompt resolved', by: session });
}

// Close open legacy permission_prompt cards of this session in this cwd's scope files when their pointer is gone.
// No matching card -> no write. Other sessions and other origins are never touched.
function closeOrphanCards(cwd, sessionId) {
  if (typeof cwd !== 'string' || !cwd) return;
  const session = sanitizeSessionId(sessionId);
  const od = require('../scripts/open-decision.js');
  for (const file of od.projectScopeFiles(cwd)) {
    for (const e of od.readEntries(file)) {
      if (e.origin !== ORIGIN || e.opened_by_session !== session) continue;
      od.closeDecisionById(file, e.id, (v) => v.origin === ORIGIN && v.opened_by_session === session, { withdrawn: true, reason: 'permission prompt resolved', by: session });
    }
  }
}

module.exports = { STATE, ORIGIN, closeBlockedCard, closeOrphanCards };
