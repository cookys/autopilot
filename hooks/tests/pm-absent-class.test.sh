#!/usr/bin/env bash
# pm-absent-class.test.sh — task absence is only a task-specific fleet line, in both classifiers.
. "$(dirname "$0")/lib.sh"
ID='01M8THE1CXV4798T0C2AKNJ1GY'
node --check "$REPO_ROOT/scripts/lib/pm-readback.js"
node --check "$REPO_ROOT/hooks/pm-terminal-call-guard.js"
out=$(node - "$REPO_ROOT" "$ID" <<'JS'
'use strict';
const path = require('path');
const root = process.argv[2];
const id = process.argv[3];
const { classifyFleetRead } = require(path.join(root, 'scripts/lib/pm-readback.js'));
const { readKind } = require(path.join(root, 'hooks/pm-terminal-call-guard.js'));
const cases = [
  ['source', 1, 'source not found', 'unknown'],
  ['archive', 1, 'finished tasks older than 3 days are archived', 'unknown'],
  ['absent', 1, `no task '${id}' in this courier's table or at the hub`, 'absent'],
];
const bad = [];
for (const [name, status, stderr, want] of cases) {
  const a = classifyFleetRead({ status, stderr, signal: null });
  const b = readKind({ status, why: stderr });
  if (a.kind !== want) bad.push(`classifyFleetRead ${name}: ${a.kind}`);
  if (b !== want) bad.push(`readKind ${name}: ${b}`);
}
if (bad.length) { console.error(bad.join('\n')); process.exit(1); }
console.log('ok');
JS
)
assert_eq "$out" "ok" "both classifiers: generic not-found and a lone archive hint are unknown; a real no-task line is absent"
finalize_test
