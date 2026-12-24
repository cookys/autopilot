'use strict';
/**
 * hooks/tests/isolate-self.js — node-test entry into the shared process-space
 * isolation (scripts/isolated-run.sh).
 *
 * Requiring this module from a node test re-executes the current node process
 * through scripts/isolated-run.sh when the shared verifier
 * (hooks/tests/lib/iso-verified.sh) does not confirm isolation — a bare
 * AUTOPILOT_ISOLATED=1 left over outside isolation does not count. Inside the
 * namespace the verifier passes, so the module is a no-op and the test runs
 * exactly once. Exit code, stdout and stderr are inherited unchanged.
 *
 * If isolation cannot start (isolated-run.sh exit 97), a test that loaded this
 * module is one that sends process signals or touches tmux: it must not run on
 * the host. hooks/tests/isolation-fallback.sh decides: inside the engine
 * sandbox (pid 1 bwrap, no tmux socket, no session bus) the test runs without
 * the isolation layer; on a real host it prints one greppable line and exits
 * 97 — never a re-run, never a SKIP. A test's OWN exit 97 (the isolation did
 * start and the inner side wrote AUTOPILOT_ISO_RUN_MARKER) is passed through
 * unchanged. A second attempt (AUTOPILOT_ISO_SELF_REEXEC=1 without verified
 * isolation) prints one SKIP line and exits 97 instead of looping forever. A
 * test may opt out with a `#` or `//` isolation-exempt: <reason> line in its
 * first 40 lines (isolation-tool tests only).
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function repoRoot() {
  return path.resolve(__dirname, '..', '..');
}

function currentTestFile() {
  const p = process.argv[1];
  return p ? path.resolve(p) : '';
}

function isExempt(file) {
  try {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    for (let i = 0; i < Math.min(lines.length, 40); i += 1) {
      if (/^#\s*isolation-exempt:\s*\S/.test(lines[i])) return true;
      if (/^\/\/\s*isolation-exempt:\s*\S/.test(lines[i])) return true;
    }
  } catch (_) {
    /* unreadable file: not exempt */
  }
  return false;
}

function isVerified() {
  // Shared verifier with hooks/tests/lib.sh: marker file + token + different
  // PID namespace, not AUTOPILOT_ISOLATED=1 alone. A stale flag outside
  // isolation must not skip the re-exec, so drop the whole iso env when
  // verification fails. A missing/unreadable verifier fails closed (not
  // verified) rather than trusting the flag.
  try {
    const r = spawnSync('bash', [path.join(__dirname, 'lib', 'iso-verified.sh')], {
      stdio: 'ignore',
      timeout: 10000,
    });
    if (r.status === 0) return true;
  } catch (_) {
    /* fall through: not verified */
  }
  for (const k of ['AUTOPILOT_ISOLATED', 'AUTOPILOT_ISO_MARKER', 'AUTOPILOT_ISO_TOKEN', 'AUTOPILOT_ISO_OUTER_PIDNS']) {
    delete process.env[k];
  }
  return false;
}

function skip(file, why) {
  // Fail closed like the shell entry (isolate-entry.sh): reaching this means
  // the isolation layer could not be entered, so the test must not run on the
  // host — print the SKIP line for the log, but exit 97, never 0.
  const name = path.basename(file).replace(/\.test\.js$/, '');
  process.stdout.write(`SKIP [${name}] ${why}\n`);
  process.exit(97);
}

function applyIsolatedEnv() {
  // Only once the shared verifier confirms real isolation: the inner /tmp
  // is private and disappears with the namespace, and nested bwrap is
  // usually blocked, so dispatch-hetero tests would otherwise stop at
  // precondition_failed. Probe for a nested sandbox only when the caller
  // did not set the switch; never touch either variable when unverified.
  // process.env assignments propagate to children spawned after this.
  if (!isVerified()) return;
  // Inner side of the run-marker contract (isolation-fallback.sh and its
  // callers): tell the outer side the isolation started, so a test's own
  // exit 97 is passed through instead of being read as "isolation could not
  // start" and run a second time. Best effort only.
  if (process.env.AUTOPILOT_ISO_RUN_MARKER) {
    try {
      fs.writeFileSync(process.env.AUTOPILOT_ISO_RUN_MARKER, 'started\n');
    } catch (_) {
      /* a missing marker only re-enables the outer fallback check */
    }
  }
  process.env.TMPDIR = '/tmp';
  if (process.env.AUTOPILOT_NONCLAUDE_HOME_DENY === undefined) {
    try {
      const probe = spawnSync('bwrap', ['--ro-bind', '/', '/', '--unshare-pid', 'true'], { stdio: 'ignore', timeout: 5000 });
      if (probe.status !== 0) process.env.AUTOPILOT_NONCLAUDE_HOME_DENY = '0';
    } catch (_) {
      process.env.AUTOPILOT_NONCLAUDE_HOME_DENY = '0';
    }
  }
}

if (!isVerified()) {
  const file = currentTestFile();
  if (file && fs.existsSync(file) && !isExempt(file)) {
    const root = repoRoot();
    const runner = process.env.AUTOPILOT_TEST_ISO_RUNNER || path.join(root, 'scripts', 'isolated-run.sh');
    if (process.env.AUTOPILOT_ISO_SELF_REEXEC !== '1' && fs.existsSync(runner)) {
      // Run-marker directory (isolation-fallback.sh contract). It lives under
      // TMPDIR — never the repo root, where a leftover dir turns every test of
      // a copied repo red — and is bound --rw into the namespace, so the same
      // path is visible on both sides. The inner side writes the marker once
      // the isolation is up; the outer side then knows an exit 97 came from
      // the test itself and passes it through — never a re-run.
      let runDir = '';
      try {
        runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autopilot-test-iso-run-'));
      } catch (_) {
        runDir = '';
      }
      const marker = runDir ? path.join(runDir, 'inner-started') : '';
      const env = { ...process.env, AUTOPILOT_ISO_SELF_REEXEC: '1' };
      if (marker) env.AUTOPILOT_ISO_RUN_MARKER = marker;
      const runnerArgs = [runner, '--workdir', root];
      if (runDir) runnerArgs.push('--rw', runDir);
      runnerArgs.push('--', process.execPath, ...process.execArgv, ...process.argv.slice(1));
      const r = spawnSync(
        process.env.BASH || 'bash',
        runnerArgs,
        { stdio: 'inherit', env },
      );
      let started = false;
      if (marker) {
        try {
          started = fs.existsSync(marker);
        } catch (_) {
          started = false;
        }
      }
      if (runDir) {
        try {
          fs.rmSync(runDir, { recursive: true, force: true });
        } catch (_) {
          /* residue is reaped by the suite's autopilot-test-* convention */
        }
      }
      if (r.error) {
        process.stderr.write(`isolate-self: ${r.error.message}\n`);
        process.exit(1);
      }
      if (r.status === 97) {
        if (started) {
          // The isolation started and the test itself exited 97: pass the
          // code through unchanged — never re-run, never SKIP.
          process.exit(97);
        }
        // Exit 97 with no run marker: the isolation never started. Inside
        // the engine sandbox (isolation-fallback.sh: pid 1 bwrap, no tmux
        // socket, no session bus) running without the isolation layer is
        // acceptable; on a real host fail closed with 97.
        const fb = spawnSync('bash', [path.join(__dirname, 'isolation-fallback.sh')], { stdio: 'inherit' });
        if (!fb.error && fb.status === 0) {
          process.stderr.write('isolate-self: isolation unavailable (exit 97); already inside the engine sandbox; running without isolation\n');
          // fall through: the test body runs below, without the layer
        } else {
          process.stderr.write('隔離起不來，這支測試不在主機上直接跑\n');
          process.exit(97);
        }
      } else if (r.signal) {
        const signals = os.constants && os.constants.signals ? os.constants.signals : {};
        process.exit(128 + (signals[r.signal] || 1));
      } else {
        // The re-exec already ran the test to completion; the outer process
        // must not run it a second time.
        process.exit(r.status === null ? 1 : r.status);
      }
    } else {
      // Second entry (AUTOPILOT_ISO_SELF_REEXEC=1) still unverified: ask
      // isolation-fallback.sh exactly like the shell entry (isolate-entry.sh)
      // does — inside the engine sandbox (pid 1 bwrap, no tmux socket, no
      // session bus) the test still runs without the layer; on a real host
      // fail closed with the SKIP convention, never a re-run.
      const fb = spawnSync('bash', [path.join(__dirname, 'isolation-fallback.sh')], { stdio: 'inherit' });
      if (!fb.error && fb.status === 0) {
        process.stderr.write('isolate-self: isolation unavailable (exit 97); already inside the engine sandbox; running without isolation\n');
        // fall through: the test body runs below, without the layer
      } else {
        skip(file, 'isolation unavailable; re-exec did not enter isolation');
      }
    }
  }
}
applyIsolatedEnv();

module.exports = { repoRoot, currentTestFile, isExempt, isVerified };
