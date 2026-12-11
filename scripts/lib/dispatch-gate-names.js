'use strict';
// Maps a die_precondition message to a short gate name. Shared by the dispatch
// rails (refusal log) and scripts/dispatch-gate-stats.js.
const RULES = [
  ['cn_model_dispatch_barred', 'cn-gate'],
  ['umbrella_task', 'umbrella'],
  ['already_merged', 'already-merged'],
  ['branch already exists', 'branch-exists'],
  ['--model is required', 'model-required'],
  ['fast mode', 'codex-fast'],
  ['pace selection', 'pace'],
  ['supplier-preflight', 'supplier-preflight'],
  ['local_refused', 'local-refused'],
  ['出站掃描', 'outbound-scan'],
  ['outbound_secret', 'outbound-scan'],
  ['bwrap not found', 'bwrap-missing'],
];

function gateName(message) {
  const text = String(message == null ? '' : message);
  for (const [needle, name] of RULES) {
    if (text.includes(needle)) return name;
  }
  return 'other';
}

module.exports = { gateName, RULES };
