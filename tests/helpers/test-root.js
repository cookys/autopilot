'use strict';
// tests/helpers/test-root.js — shared temp-dir allocation for JS tests.
//
// Every test-produced directory lives under the recognised test root
// ${TMPDIR:-/tmp}/autopilot-tests-<uid>/ (0700), matching hooks/tests/lib.sh.
// Each call allocates one short-named run dir under the root; the caller
// removes only that dir (rmSync recursive) — never the root itself.
//
// Registry: scripts/lib/tmp-residue-registry.json (autopilot-tests-*,
// test-lockgated). Prefixes passed to testRunDir keep their old short
// names (`od-forward-`, ...) so existing cleanup assertions still match.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function testRoot() {
  const base = process.env.TMPDIR || '/tmp';
  const root = path.join(base, `autopilot-tests-${process.getuid()}`);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(root, 0o700); } catch { /* best effort */ }
  return root;
}

// testRunDir(prefix): allocate <root>/run-<prefix><random> (0700) and
// return its absolute path. Falls back to os.tmpdir() when the root is
// not writable (read-only host /tmp), preserving the old behaviour.
function testRunDir(prefix = 'run-') {
  try {
    return fs.mkdtempSync(path.join(testRoot(), `run-${prefix}`));
  } catch {
    return fs.mkdtempSync(path.join(os.tmpdir(), `run-${prefix}`));
  }
}

module.exports = { testRoot, testRunDir };
