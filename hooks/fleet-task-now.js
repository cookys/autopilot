#!/usr/bin/env node
/**
 * fleet-task-now — PreToolUse/Bash (default-on; opt-out AUTOPILOT_FLEET_TASK_NOW=0)
 *
 * A bare `fleet task show <26-char id>` dumps the whole task (every comment, long) into context. When the
 * local fleet binary supports `--now`, this rewrites that one command to print a one-line hint first and then
 * run `fleet task show <id> --now` (current state only; add `--full` for the whole text).
 *
 * A REWRITE, never a gate: it never blocks, never asks for a retype, and a command that is not exactly the
 * bare form (pipe, redirect, `&&`, extra options, variable, cd prefix, wrong id length) runs untouched.
 *
 * Capability probe: `fleet task show --help` is run ONCE per fleet binary version — arg array, no shell, 2 s
 * timeout — against the real path found in PATH. The verdict counts only a STANDALONE `--now` in the output
 * and is cached in the autopilot state dir (`<XDG_STATE_HOME or ~/.local/state>/autopilot/fleet-task-now.json`)
 * keyed by real path + mtime + size (temp file then rename); later calls only compare. Timeout, failed run,
 * or missing fleet: no rewrite this time and nothing recorded. An unwritable state dir never blocks a
 * rewrite the probe earned (the cache just misses). Always exit 0, silent on failure.
 *
 * Coexistence: `bash-workdir-prefix` sits earlier in the same `post-tool-chain --pre` list and the merge
 * keeps the first `updatedInput`. When it will rewrite this same command (configured workdir != cwd), this
 * hook yields — no output — so the cd-prefix stands alone. Never two rewrites, never a composed wrong command.
 *
 * Fail-open: any error -> silent exit 0, the original command runs.
 */
'use strict';
require('./_shared/hook-log.js').armStats('fleet-task-now', module);

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const optIn = require('./_shared/opt-in.js');
const { stateDirOf } = require('../scripts/lib/config-path.js');
const { decide: workdirDecide } = require('./bash-workdir-prefix.js');

// The ONLY rewritten form: bare `fleet task show <26-char id>`, the id optionally quoted with the SAME quote.
const BARE_SHOW = /^\s*fleet[ \t]+task[ \t]+show[ \t]+(['"]?)([0-9A-Za-z]{26})\1[ \t]*$/;
const HINT = '只印現況，要全文加 --full';
const STATE_NAME = 'fleet-task-now.json';
const PROBE_TIMEOUT_MS = 2000;

// STANDALONE `--now`: a whitespace-delimited token that is exactly `--now` (surrounding punctuation allowed),
// so `--nowhere` or `--now-verbose` never counts.
function hasStandaloneNow(output) {
  return String(output).split(/\s+/).some((tok) =>
    tok.replace(/^[([{'"<]+/, '').replace(/[)\]}'".,;:]+$/, '') === '--now');
}

function findFleetRealPath(env) {
  const dirs = String(env.PATH || '').split(path.delimiter).filter((d) => d && path.isAbsolute(d));
  for (const dir of dirs) {
    const cand = path.join(dir, 'fleet');
    try {
      if (!fs.statSync(cand).isFile()) continue;
      fs.accessSync(cand, fs.constants.X_OK);
      return fs.realpathSync(cand);
    } catch { /* keep looking */ }
  }
  return null;
}

// Returns { supports: boolean } or null (= could not decide: no rewrite this time, nothing recorded).
function capability(env) {
  const realPath = findFleetRealPath(env);
  if (!realPath) return null;
  let st;
  try { st = fs.statSync(realPath); } catch { return null; }
  const key = `${realPath}|${st.mtimeMs}|${st.size}`;
  const stateFile = path.join(stateDirOf({ env }), STATE_NAME);
  try {
    const cached = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (cached && cached.key === key && typeof cached.supports_now === 'boolean') return { supports: cached.supports_now };
  } catch { /* absent or corrupt: re-probe */ }
  const r = spawnSync(realPath, ['task', 'show', '--help'], {
    env,
    timeout: PROBE_TIMEOUT_MS,
    encoding: 'utf8',
    maxBuffer: 1024 * 1024,
  });
  if (r.error || r.signal || r.status !== 0) return null; // timeout / killed / nonzero: no record
  const supports = hasStandaloneNow(`${r.stdout || ''}\n${r.stderr || ''}`);
  try { // best effort: the verdict still applies to THIS call when the cache cannot be written
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    const tmp = `${stateFile}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify({ key, supports_now: supports })}\n`);
    fs.renameSync(tmp, stateFile);
  } catch { /* unwritable state dir: fail open, never block */ }
  return { supports };
}

// bash-workdir-prefix is registered before us in the same --pre chain and the merge keeps the FIRST
// updatedInput: when it will prefix this same command with `cd <workdir> &&`, we yield (no output) so its
// rewrite stands alone. Mirrors its own main() gates exactly; its `advise` path (no rewrite) is not a conflict.
function workdirWillRewrite(input, env) {
  try {
    if (env.AUTOPILOT_BASH_WORKDIR_PREFIX === '0') return false;
    if (!optIn.isEnabled('bash-workdir-prefix', { env })) return false;
    const d = workdirDecide(input, env);
    return !!(d && d.command);
  } catch { return false; }
}

function main() {
  const env = process.env;
  if (env.AUTOPILOT_FLEET_TASK_NOW === '0') return;
  let input;
  try { input = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { return; }
  const toolInput = input && input.tool_input;
  const command = toolInput && toolInput.command;
  if (typeof command !== 'string') return;
  const m = BARE_SHOW.exec(command);
  if (!m) return; // not the bare form: do not even touch PATH
  if (workdirWillRewrite(input, env)) return; // yield to the cd-prefix rewrite
  const cap = capability(env);
  if (!cap || !cap.supports) return;
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      updatedInput: { ...toolInput, command: `echo '${HINT}'; fleet task show ${m[2]} --now` },
    },
  }));
}

if (require.main === module) {
  try { main(); } catch { /* fail-open: silent exit 0, the original command runs */ }
}

module.exports = { BARE_SHOW, HINT, hasStandaloneNow, findFleetRealPath, capability, workdirWillRewrite, main };
