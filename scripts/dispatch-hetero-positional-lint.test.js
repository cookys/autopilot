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
