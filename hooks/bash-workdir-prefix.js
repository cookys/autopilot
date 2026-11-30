#!/usr/bin/env node
/**
 * bash-workdir-prefix — PreToolUse/Bash (default-on, inert until a workdir is configured)
 *
 * The Bash tool resets cwd to the session's primary dir after every call, so a seat that works in
 * another checkout types `cd <workdir> && ...` on every call (AR finding c01). This hook prepends
 * that `cd` itself and says so once per session, so the model stops typing it.
 *
 * Workdir: env AUTOPILOT_BASH_WORKDIR, else config.json `bash_workdir` {<session cwd realpath>: <workdir>}.
 * Rewrites only when the workdir exists, differs from the session cwd and the command does not already
 * start with `cd`. Opt-out: AUTOPILOT_BASH_WORKDIR_PREFIX=0. Fail-open: any error -> one stderr line, exit 0.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { configPath } = require('../scripts/lib/config-path.js');

function shQuote(s) { return `'${String(s).replace(/'/g, `'\\''`)}'`; }
function startsWithCd(command) { return /^\s*cd(\s|$)/.test(command); }
function real(p) { try { return fs.realpathSync(p); } catch { return null; } }

function configuredWorkdir(cwd, env) {
  if (env.AUTOPILOT_BASH_WORKDIR) return env.AUTOPILOT_BASH_WORKDIR;
  try {
    const file = configPath({ env });
    if (!fs.existsSync(file)) return null;
    const map = JSON.parse(fs.readFileSync(file, 'utf8')).bash_workdir;
    if (!map || typeof map !== 'object') return null;
    const key = real(cwd);
    return (key && typeof map[key] === 'string') ? map[key] : null;
  } catch { return null; }
}

function decide(input, env) {
  const command = input && input.tool_input && input.tool_input.command;
  if (typeof command !== 'string' || !command.trim()) return null;
  if (startsWithCd(command)) return null;
  const cwd = input.cwd || process.cwd();
  const work = configuredWorkdir(cwd, env);
  const workReal = work && real(work);
  if (!workReal || !fs.statSync(workReal).isDirectory()) return null;
  if (workReal === real(cwd)) return null;
  return { workReal, command: `cd ${shQuote(workReal)} && ${command}` };
}

function firstCallInSession(sessionId, env) {
  if (!sessionId) return false;
  const base = env.XDG_RUNTIME_DIR || require('os').tmpdir();
  const dir = path.join(base, 'autopilot', 'bash-workdir-prefix');
  const safe = String(sessionId).replace(/[^A-Za-z0-9_.-]/g, '_');
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, safe), '', { flag: 'wx', mode: 0o600 });
    return true;
  } catch { return false; }
}

function main() {
  const env = process.env;
  if (env.AUTOPILOT_BASH_WORKDIR_PREFIX === '0') return;
  let input;
  try { input = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { return; }
  const d = decide(input, env);
  if (!d) return;
  const out = {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      updatedInput: { ...input.tool_input, command: d.command },
    },
  };
  if (firstCallInSession(input.session_id, env)) {
    out.hookSpecificOutput.additionalContext = `Bash 已自動在 ${d.workReal} 執行，不必再手打 cd。`;
  }
  process.stdout.write(JSON.stringify(out));
}

if (require.main === module) {
  try { main(); } catch (e) { process.stderr.write(`bash-workdir-prefix: ${e.message}\n`); }
}

module.exports = { decide, startsWithCd, shQuote };
