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
# 01M94P0FM2: a stderr warning with rc 0 and a whole JSON stdout is a successful read; a real timeout is not.
out=$(node - "$REPO_ROOT" "$ID" <<'JS'
'use strict';
const path = require('path');
const { classifyFleetRead, showTask } = require(path.join(process.argv[2], 'scripts/lib/pm-readback.js'));
const id = process.argv[3];
const warn = 'courier socket mismatch: using /run/user/UID/fleet.sock, ignoring ~/.local/state/fleet.sock (ENOENT, timed out)';
const json = JSON.stringify({ task_id: id, state: 'running' });
const bad = [];
const k = (r) => classifyFleetRead(r).kind;
if (k({ status: 0, stdout: json, stderr: warn, signal: null }) !== 'ok') bad.push('warn+rc0+json not ok');
if (k({ status: 124, stdout: '', stderr: 'timed out', signal: null }) !== 'unknown') bad.push('rc124 not unknown');
if (k({ status: 0, stdout: '', stderr: warn, signal: null }) !== 'unknown') bad.push('warn+rc0+empty stdout not unknown');
if (k({ status: 0, stdout: '{"task_id":', stderr: warn, signal: null }) !== 'unknown') bad.push('warn+rc0+truncated json not unknown');
if (k({ status: null, stdout: json, stderr: '', signal: null, error: { code: 'ETIMEDOUT' } }) !== 'unknown') bad.push('spawn ETIMEDOUT not unknown');
const shown = showTask(id, { run: () => ({ status: 0, stdout: json, stderr: warn, signal: null }) });
if (!shown.ok) bad.push(`showTask with warning not ok: ${shown.why}`);
if (bad.length) { console.error(bad.join('\n')); process.exit(1); }
console.log('ok');
JS
)
assert_eq "$out" "ok" "stderr warning with rc 0 and whole JSON passes; rc 124, empty or truncated stdout and spawn timeout stay unknown"
finalize_test
