'use strict';
/**
 * g6-fleet-fields — fleet field names the G6 leak gates rely on, as CONFIRMED by the P0 probe against the real
 * read-only `fleet task show <id> --json` / `fleet tasks --all --json` output and the fleet MCP tool schemas
 * (plan project/plans/2026-12-04-g6-leak-gates.md §4 P0). Every G6 test builds its fake fleet output from the
 * builders here; nothing hand-edits a fixture. Re-run `node scripts/g6-fleet-probe.js --probe-fields` to re-check.
 *
 * Differences from the plan text (plan §9: follow the probe):
 *  - A done_when item's ref is `evidence` (string; `evidence_by_assignee` boolean), not `ref`. There is no per-item
 *    `checked` field; the checked count is only `done_when.checked` (summary {total, checked}).
 *  - `fleet task show --json` has NO `children` and NO relations. Children come from `fleet tasks --all --json`
 *    rows whose `parent_task_id` (alias `parent_id`) equals the task id. relate links are not readable from show.
 *  - Observed states: cancelled, waiting, running, lost, done, result_reported, open, failed, suspect, task_accepted.
 *    `task_accepted` is the assignee having accepted a dispatch: NOT terminal. A requester accept ends as `done`.
 *  - MCP: `task_result` takes message_id (the dispatch message id), result|status, content|text; `task_progress`
 *    takes task_id, state (blocked_human|running|blocked|waiting), waiting_on, note; `task_accept` takes task_id,
 *    accept, waive, scope_complete; `task_cancel` takes task_id, note, successor, drop_reason.
 */

const TERMINAL_STATES = new Set(['done', 'accepted', 'cancelled', 'rejected', 'failed', 'declined']);
const OBSERVED_STATES = ['cancelled', 'waiting', 'running', 'lost', 'done', 'result_reported', 'open', 'failed', 'suspect', 'task_accepted'];

// Keys a `task show --json` object must carry for the G6 gates (value null allowed where noted by the probe).
const SHOW_REQUIRED = ['task_id', 'state', 'requester', 'assignee', 'waiting_on', 'next_evidence_due', 'parent_task_id', 'done_when'];
// Present only when non-empty (probe: a task with no checklist / not cancelled / no result omits them).
const SHOW_CONDITIONAL = { done_when_items: 'done_when.total > 0', cancel_note: 'state cancelled', cancel_successor: 'state cancelled', result: 'a result was reported' };
const DONE_WHEN_ITEM_KEYS = ['text', 'evidence', 'evidence_by_assignee', 'updated_ms', 'updated_by'];
const TASKS_ROW_REQUIRED = ['task_id', 'state', 'parent_task_id'];

const MCP_FIELDS = {
  task_result: { id: 'message_id', result: ['result', 'status'], text: ['content', 'text'] },
  task_progress: { id: 'task_id', state: 'state', waiting_on: 'waiting_on', note: 'note' },
  task_accept: { id: 'task_id', accept: 'accept', waive: 'waive', scope_complete: 'scope_complete' },
  task_cancel: { id: 'task_id', note: 'note', successor: 'successor', drop_reason: 'drop_reason' },
};

const ID_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
function fakeId(n) {
  let out = '';
  let v = n + 1;
  while (out.length < 26) { out = ID_ALPHABET[v % 32] + out; v = Math.floor(v / 32) + 7; }
  return out.slice(-26);
}

// Fixture builders: the shape the probe confirmed.
function showFixture(over = {}) {
  const items = over.done_when_items || [];
  return {
    task_id: fakeId(1), state: 'running', title: 'fixture', requester: 'pm--claude', assignee: 'lane--claude',
    requester_addr: 'ns/courier/pm--claude', assignee_addr: 'ns/courier/lane--claude',
    waiting_on: null, next_evidence_due: null, parent_task_id: null, root_task_id: over.task_id || fakeId(1),
    done_when: { total: items.length, checked: 0 }, done_when_items: items,
    cancel_note: null, cancel_successor: null, cancel_drop_reason: null, result: null, comments: [],
    ...over,
  };
}
function doneWhenItem(text, evidence) {
  return evidence ? { text, evidence, evidence_by_assignee: true, updated_ms: 1, updated_by: 'assignee' } : { text };
}
function tasksRow(taskId, state, parentTaskId) {
  return { task_id: taskId, state, parent_task_id: parentTaskId || null, parent_id: parentTaskId || null };
}

// What the real `fleet tasks --root <id>` prints (text, also with --json): the root row, then descendants
// indented two spaces per level. For test fakes that must not hand the guards JSON the live CLI never gives.
function rootTreeText(rows, rootId) {
  const out = [];
  const walk = (id, depth) => {
    const r = rows.find((x) => x.task_id === id) || { state: 'running' }; // the root row is always printed
    out.push(`${'  '.repeat(depth)}${id} fake--claude  ${r.state}  title`);
    for (const c of rows.filter((x) => (x.parent_task_id || x.parent_id) === id)) walk(c.task_id, depth + 1);
  };
  walk(rootId, 0);
  return out.join('\n') + '\n';
}

const itemsOf = (show) => (Array.isArray(show.done_when_items) ? show.done_when_items : []);
const hasRef = (item) => typeof item.evidence === 'string' && item.evidence.trim() !== '';

module.exports = { TERMINAL_STATES, OBSERVED_STATES, SHOW_REQUIRED, SHOW_CONDITIONAL, itemsOf, DONE_WHEN_ITEM_KEYS, TASKS_ROW_REQUIRED, MCP_FIELDS, fakeId, showFixture, doneWhenItem, tasksRow, rootTreeText, hasRef };
