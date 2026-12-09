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
require('./_shared/hook-log.js').armStats('bash-workdir-prefix', module);

const fs = require('fs');
const path = require('path');
const { dedupe } = require('./_shared/hook-output.js');
const optIn = require('./_shared/opt-in.js');
const { configPath } = require('../scripts/lib/config-path.js');

function shQuote(s) { return `'${String(s).replace(/'/g, `'\\''`)}'`; }
function startsWithCd(command) { return /^\s*cd(\s|$)/.test(command); }
// `cd <workdir> &&|;` typed by hand is what AR c01 counts: advise (never block, never rewrite).
function redundantCd(command, workReal) {
  const m = /^\s*cd\s+(?:'([^']*)'|"([^"]*)"|(\S+?))\s*(?:&&|;)/.exec(command);
  const target = m && (m[1] || m[2] || m[3]);
  return !!target && real(target) === workReal;
}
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
  const cwd = input.cwd || process.cwd();
  const work = configuredWorkdir(cwd, env);
  const workReal = work && real(work);
  if (!workReal || !fs.statSync(workReal).isDirectory()) return null;
  if (workReal === real(cwd)) return null;
  if (startsWithCd(command)) {
    if (command.startsWith(`cd ${shQuote(workReal)} && `)) return null; // the hook's own prefix
    return redundantCd(command, workReal) ? { advise: workReal } : null;
  }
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
  if (!optIn.isEnabled('bash-workdir-prefix', { env })) return;
  let input;
  try { input = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { return; }
  const d = decide(input, env);
  if (!d) return;
  if (d.advise) {
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: `不必再打 cd ${d.advise}：Bash 會自動在該目錄執行（AR c01）。` } }));
    return;
  }
  const out = {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      updatedInput: { ...input.tool_input, command: d.command },
    },
  };
  if (firstCallInSession(input.session_id, env)) {
    const note = `Bash 已自動在 ${d.workReal} 執行，不必再手打 cd。`;
    const shown = dedupe(input, 'bash-workdir-prefix', note);
    if (shown) out.hookSpecificOutput.additionalContext = shown;
  }
  process.stdout.write(JSON.stringify(out));
}

if (require.main === module) {
  try { main(); } catch (e) { process.stderr.write(`bash-workdir-prefix: ${e.message}\n`); }
}

module.exports = { decide, startsWithCd, shQuote, redundantCd };
