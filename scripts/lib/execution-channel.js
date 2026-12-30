'use strict';
// execution-channel.js — predicate for the hub-side count / patrol exclusion
// (Fleet-Task 01MB00HT0CS4ETQY28QCA86QNG r2, condition 2).
//
// The execution-channel child tasks dispatch-hetero.sh opens — the `--parent`
// offload child and the `--root new` ctl-gate child — are CHANNELS, not work
// tickets: the rail answers and closes them itself at every terminal shape
// (offload_close_child in dispatch-hetero.sh). The hub's `fleet task count` is
// hub logic this repo cannot change, so the exclusion is shipped as the
// "existing marker" predicate the hub applies to the rows it counts: a row
// whose title carries one of the channel prefixes below is never counted as an
// open work item and never chased by the patrol.
//
// The prefixes are the child-task titles dispatch-hetero.sh ALREADY gives its
// channels (no new marker is introduced):
//   "hetero offload: <branch>"   — offload child (opened with --parent <original>)
//   "hetero ctl gate: <branch>"  — ctl-gate child (opened with --root new)
//
// Anything else — an ordinary work ticket, a title-less row, a non-object row —
// is NOT an execution channel. The predicate is pure (row in, boolean out),
// reads no file, and takes the row shape `fleet tasks --json` yields (an object
// with a `title` string when present).
function isExecutionChannelTask(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
  const title = typeof row.title === 'string' ? row.title : '';
  return title.startsWith('hetero offload:') || title.startsWith('hetero ctl gate:');
}

module.exports = { isExecutionChannelTask };
