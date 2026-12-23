'use strict';
// Socket relocation: when the socket path exceeds the 107-char cap, both
// seal setups move to a short root and must rmdir the now-empty original
// socket dir first (rmdir only deletes an empty dir, never a populated one).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

for (const rel of ['scripts/dispatch-hetero.sh', 'platforms/codex/plugin/scripts/dispatch-hetero.sh']) {
  test(`${rel}: both setups rmdir the original socket dir before relocating`, () => {
    const source = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    for (const fn of ['opencode_seal_setup', 'ccshim_exam_seal_setup']) {
      const start = source.indexOf(`${fn}() {`);
      assert.ok(start >= 0, `${fn} found`);
      const end = source.indexOf('\n}\n', start);
      const body = source.slice(start, end);
      const relocAt = body.indexOf('if [ "${#sock}" -gt 107 ]; then');
      assert.ok(relocAt >= 0, `${fn} has the 107-char relocation branch`);
      const branch = body.slice(relocAt, relocAt + 1200);
      assert.ok(/rmdir -- "\$EXAM_KEY_PROXY_SOCK_DIR"/.test(branch),
        `${fn} rmdirs the original (still-empty) socket dir before relocating`);
      assert.ok(branch.indexOf('rmdir') < branch.indexOf('mktemp -d -t qrp-exam-sock-'),
        `${fn} rmdirs before creating the relocated dir`);
    }
  });
}
