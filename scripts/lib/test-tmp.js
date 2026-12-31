'use strict';

// Shared test-temp allocation with exit-time cleanup.
//
// Tests that call fs.mkdtempSync directly leak one directory per run when an
// assertion throws or the process is killed before the manual rmSync at the
// end of the test (knowledge-attach-*, odfk-*, cn-limit-repo-*,
// seat-close-*, seat-fb-origin-* accumulated in the seat TMPDIR). mkTestTmp
// registers each directory and removes all of them on process exit, SIGINT,
// SIGTERM and SIGHUP, so a test only has to allocate — cleanup survives
// failures and interrupts. SIGKILL cannot be trapped; that residue is reaped
// by the tmp-residue sweep, not by this helper.

const fs = require('node:fs');
const path = require('node:path');
const { bigTmpRoot } = require('./big-tmp');

const registry = new Set();
let installed = false;
let isolatedDir = null;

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
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => {
      cleanupTestTmp();
      // Restore the default disposition and re-raise so the exit status
      // still names the signal (130 / 143 / 129), not a clean exit.
      process.removeAllListeners(signal);
      process.kill(process.pid, signal);
    });
  }
}

// Where test scratch lands: a TMPDIR the caller pointed somewhere that is not
// the system /tmp wins (a suite may need a short, socket-friendly place);
// otherwise the per-account big disk (lib/big-tmp.js).
function tmpBase() {
  const t = process.env.TMPDIR;
  if (t && t !== '/tmp' && t !== '/tmp/') return t;
  return bigTmpRoot();
}

function mkTestTmp(prefix, base) {
  const dir = fs.mkdtempSync(path.join(base || tmpBase(), prefix));
  registry.add(dir);
  install();
  return dir;
}

// Re-point TMPDIR at one fresh per-suite scratch dir: this process's raw
// os.tmpdir() calls, spawned children, and their mkdtemps all land under it,
// and it is removed once on every exit path. A second call returns the same
// dir. Keep prefixes short: some tests open unix sockets inside.
function isolateTmp(prefix) {
  if (isolatedDir) return isolatedDir;
  isolatedDir = mkTestTmp(prefix);
  process.env.TMPDIR = isolatedDir;
  return isolatedDir;
}

module.exports = { mkTestTmp, cleanupTestTmp, tmpBase, isolateTmp };
