#!/usr/bin/env node
/**
 * decision-unbound-stop — Stop
 * (default-on, inert until config `decision_unbound_stop` is true or AUTOPILOT_DECISION_UNBOUND_STOP=1)
 *
 * D3: list decisions logged this turn that are not bound to a task. The hook does no text matching.
 * It runs the PM script and obeys its exit code.
 *
 * Config keys (config.json):
 *   decision_unbound_stop         true turns the hook on (env AUTOPILOT_DECISION_UNBOUND_STOP=1 on, =0 forces off)
 *   decision_unbound_script       path of the PM unbound script (lives in the pm repo; not in this repo)
 *   decision_unbound_notice_file  spool file the patrol reads for fail-open notices
 *
 * Run: `python3 <decision_unbound_script> unbound --transcript <path>`, 2 s timeout (child killed).
 *   transcript path comes from the Stop payload `transcript_path`.
 *   exit 0 -> allow.  exit 3 -> block Stop; the message carries the first 5 stderr lines
 *   (each `UNBOUND<TAB><ISO ts><TAB><excerpt>`).
 *   exit 2 (bad args) and any other exit -> fail-open.
 *
 * A payload with `stop_hook_active: true` allows without running the script (no Stop loop).
 *
 * Fail-open (script missing, spawn error, timeout, exit 2, odd exit, unreadable config) -> exit 0 AND one spool line
 * appended to decision_unbound_notice_file (falls back to stderr if the file is not writable):
 *     <ISO time>\tdecision-unbound-stop\tfail-open\t<reason>\n
 *
 * Opt-out: AUTOPILOT_DECISION_UNBOUND_STOP=0.
 */
'use strict';
require('./_shared/hook-log.js').armStats('decision-unbound-stop', module);

const fs = require('fs');
const { spawnSync } = require('child_process');
const { configPath } = require('../scripts/lib/config-path.js');

const TIMEOUT_MS = 2000;
const HOOK = 'decision-unbound-stop';

function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }

function notice(env, reason) {
  const line = `${new Date().toISOString()}\t${HOOK}\tfail-open\t${String(reason).replace(/[\t\r\n]+/g, ' ')}\n`;
  try {
    const file = readJson(configPath({ env })).decision_unbound_notice_file;
    if (!file) throw new Error('no notice file');
    fs.appendFileSync(file, line);
  } catch { process.stderr.write(line); }
}

function stderrLines(text) {
  const parts = String(text || '').split('\n');
  if (parts.length && parts[parts.length - 1] === '') parts.pop();
  return parts;
}

// -> {allow:true} | {allow:true, failOpen:reason} | {allow:false, lines}
function judge(transcriptPath, script) {
  if (!script || !fs.existsSync(script)) return { allow: true, failOpen: `script missing: ${script || '(decision_unbound_script unset)'}` };
  const r = spawnSync('python3', [script, 'unbound', '--transcript', transcriptPath], {
    encoding: 'utf8', timeout: TIMEOUT_MS, killSignal: 'SIGKILL',
  });
  if (r.error) return { allow: true, failOpen: r.error.code === 'ETIMEDOUT' ? `timeout > ${TIMEOUT_MS}ms` : `spawn failed: ${r.error.message}` };
  if (r.status === 0) return { allow: true };
  if (r.status === 3) return { allow: false, lines: stderrLines(r.stderr).slice(0, 5) };
  if (r.status === 2) return { allow: true, failOpen: 'parameter error (exit 2)' };
  return { allow: true, failOpen: `unexpected exit ${r.status === null ? `signal ${r.signal}` : r.status}` };
}

function enabled(env) {
  if (env.AUTOPILOT_DECISION_UNBOUND_STOP === '0') return false;
  if (env.AUTOPILOT_DECISION_UNBOUND_STOP === '1') return true;
  try {
    const file = configPath({ env });
    return fs.existsSync(file) && readJson(file).decision_unbound_stop === true;
  } catch { return false; }
}

function main() {
  const env = process.env;
  if (!enabled(env)) return;
  let input;
  try { input = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { return; }
  if (input && input.stop_hook_active === true) return;
  const transcript = input && input.transcript_path;
  if (typeof transcript !== 'string' || !transcript) {
    notice(env, 'transcript_path missing');
    return;
  }
  let script = null;
  try { script = readJson(configPath({ env })).decision_unbound_script; } catch { /* reported as missing script */ }
  const shadowMode = require('./_shared/shadow-mode.js');
  const mode = shadowMode.resolveMode(HOOK, env);
  if (mode === 'off') return;
  const v = judge(transcript, script);
  if (v.failOpen) { notice(env, v.failOpen); return; }
  if (!v.allow) {
    const body = (v.lines && v.lines.length) ? v.lines.join('\n') : 'exit 3';
    if (mode === 'shadow') {
      shadowMode.recordWouldBlock(HOOK, 'decision_unbound', input, body, env);
      return;
    }
    const reason = `BLOCKED: 本回合已登錄卻未綁單的決定：\n${body}`;
    process.stderr.write(`${reason}\n`);
    process.stdout.write(`${JSON.stringify({ decision: 'block', reason })}\n`);
    process.exit(2);
  }
}

if (require.main === module) {
  try { main(); } catch (e) { process.stderr.write(`${HOOK}: ${e.message}\n`); }
}

module.exports = { judge, enabled };
