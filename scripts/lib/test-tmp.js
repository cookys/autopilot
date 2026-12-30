'use strict';

// Shared test-temp allocation with exit-time cleanup.
//
// Tests that call fs.mkdtempSync directly leak one directory per run when an
// assertion throws or the process is killed before the manual rmSync at the
// end of the test (knowledge-attach-*, odfk-*, cn-limit-repo-*,
// seat-close-*, seat-fb-origin-* accumulated in the seat TMPDIR). mkTestTmp
// registers each directory and removes all of them on process exit, SIGINT
// and SIGTERM, so a test only has to allocate — cleanup survives failures
// and interrupts. SIGKILL cannot be trapped; that residue is reaped by the
// tmp-residue sweep, not by this helper.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const registry = new Set();
let installed = false;

function cleanupTestTmp() {
  for (const dir of [...registry]) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* already gone */ }
    registry.delete(dir);
  }
}

function install() {
  if (installed) return;
  installed = true;
  process.on('exit', cleanupTestTmp);
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      cleanupTestTmp();
      // Restore the default disposition and re-raise so the exit status
      // still names the signal (130 / 143), not a clean exit.
      process.removeAllListeners(signal);
      process.kill(process.pid, signal);
    });
  }
}

function mkTestTmp(prefix, base) {
  const dir = fs.mkdtempSync(path.join(base || os.tmpdir(), prefix));
  registry.add(dir);
  install();
  return dir;
}

module.exports = { mkTestTmp, cleanupTestTmp };
