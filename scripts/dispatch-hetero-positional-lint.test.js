'use strict';
// Regression (fleet 01M9HS36B8): inside dispatch-hetero.sh's worker `bash -c` body, "$14" expands as $1 followed by "4",
// so --autocompact received the worktree path and every local-engine dispatch exited before its first request.
// Multi-digit positional parameters must be written ${NN}.
const fs = require('fs');
const path = require('path');
const assert = require('assert');
for (const rel of ['scripts/dispatch-hetero.sh', 'platforms/codex/plugin/scripts/dispatch-hetero.sh']) {
  const file = path.join(__dirname, '..', rel);
  if (!fs.existsSync(file)) continue;
  const bad = [];
  fs.readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
    if (/^\s*#/.test(line)) return;
    if (/(^|[^\\$])\$[1-9][0-9]/.test(line)) bad.push(`${rel}:${i + 1}: ${line.trim().slice(0, 120)}`);
  });
  assert.deepStrictEqual(bad, [], `unbraced multi-digit positional parameter:\n${bad.join('\n')}`);
}
console.log('PASS [dispatch-hetero-positional-lint]');

// Exercise the actual guarded close commands in a subshell with both FDs open.
const { spawnSync } = require('child_process');
for (const rel of ['scripts/dispatch-hetero.sh', 'scripts/lib/agent-event-emit.sh']) {
  const lines = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8').split('\n');
  const closes = lines.filter(line => /\[ -z "\$\{_ticket_(?:lock|meta)_fd:-\}" \] \|\|/.test(line));
  assert.ok(closes.length >= 2, `${rel}: guarded closes missing`);
  for (const close of closes) {
    const probe = `set -eu\nd=$(mktemp -d)\ntrap 'rm -rf "$d"' EXIT\nexec {_ticket_lock_fd}>"$d/lock"\nexec {_ticket_meta_fd}>"$d/meta"\n( ${close.trim()}\n printf 'stderr survives\\n' >&2 )\n`;
    const result = spawnSync('bash', ['-c', probe], { encoding: 'utf8', timeout: 5000 });
    assert.strictEqual(result.status, 0, `${rel}: ${close}`);
    assert.strictEqual(result.stderr, 'stderr survives\n', `${rel}: ${close}`);
  }
}
