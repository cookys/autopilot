#!/usr/bin/env node
/**
 * seat-test-direct-log — PreToolUse/Bash (default-on, audit-only, never blocks)
 *
 * On build hosts — the ones that ship /etc/hangar/gate-exec-tools.tsv — records
 * when a seat runs a test suite directly in a Bash tool call instead of through
 * the gate. Log-only: every path exits 0 and the hook never emits a deny. No
 * hostname check: the tsv file is the single activation signal (env
 * AUTOPILOT_GATE_EXEC_TOOLS_TSV overrides the path, for tests). Absent tsv is a
 * complete no-op — nothing is written and nothing is spawned.
 *
 * A hit is a simple command (including each command after &&, ||, ;, |) whose
 * first word, after dropping leading VAR=val env prefixes and wrapper words
 * (env, command, time, nice, timeout <n>, …), is `bats`, or `cargo` followed by
 * `test`, or npm/pnpm/yarn followed by `test` (or `run test`). Commands that
 * start `sudo -n gate-exec` or `gate-run` are the sanctioned path and never
 * log. Only the simple command's first word is consulted (via
 * hooks/lib/bash-lexer.js), so words inside string arguments — echo "bats x",
 * grep bats f — never hit, while a quoted "bats" as the command does.
 *
 * Hit → one JSON line {at, seat, cwd, argv} in <autopilot state dir>/seat-test-direct.jsonl
 * (stateDir from scripts/lib/state-dir.js; seat via hooks/lib/ask-guard.js
 * seatAddressOf, null when unresolvable; argv is the hit segment with env
 * prefix values masked (NAME=value → NAME=***), first 200 chars). A write
 * failure — or any internal error — still exits 0: an audit row must never
 * block a tool call.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { lex, normalize, WRAPPERS, WRAPPER_VALUE, CONTROL } = require('./lib/bash-lexer.js');
const { stateDir } = require('../scripts/lib/state-dir.js');

const TSV_DEFAULT = '/etc/hangar/gate-exec-tools.tsv';
const ARGV_SUMMARY_MAX = 200;
const RECORD_FILE = 'seat-test-direct.jsonl';
const NPM_FAMILY = new Set(['npm', 'pnpm', 'yarn']);

// The gate-tools tsv path. The env override exists for tests; the file's mere
// presence is the only activation signal (never a hostname check).
function gateExecToolsTsv(env) {
  const over = env.AUTOPILOT_GATE_EXEC_TOOLS_TSV;
  return typeof over === 'string' && over ? over : TSV_DEFAULT;
}

function isActive(env) {
  try { return fs.existsSync(gateExecToolsTsv(env)); } catch { return false; }
}

// The sanctioned gate paths never log: `gate-run …` and `sudo -n gate-exec …`
// (checked on the raw words, before normalize would drop the sudo wrapper).
function isGateInvocation(words) {
  if (!words.length) return false;
  const head = words[0].text.split('/').pop();
  if (head === 'gate-run') return true;
  if (head === 'sudo' || head === 'doas') {
    let k = 1;
    while (k < words.length && words[k].text.startsWith('-')) k += 1;
    return k < words.length && words[k].text.split('/').pop() === 'gate-exec';
  }
  return false;
}

function segText(words) {
  return words.map((w) => w.text).join(' ');
}

const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;

// The summary must not carry env values: every word normalize would drop as an
// env prefix (leading, and after wrappers like `env`) is rewritten NAME=***.
// The walk mirrors normalize's prefix loop so the masked words are exactly its
// dropped words.
function maskEnvSummary(words) {
  const masked = new Array(words.length).fill(false);
  let k = 0;
  for (;;) {
    while (k < words.length && (CONTROL.has(words[k].text) || /\)$/.test(words[k].text) || words[k].text === 'function')) k += 1;
    if (k < words.length && words[k].text === 'case') {
      const e = words.findIndex((x, ix) => ix > k && /\)$/.test(x.text));
      if (e > k) k = e + 1;
    }
    while (k < words.length && ENV_ASSIGN.test(words[k].text)) { masked[k] = true; k += 1; }
    if (k < words.length && WRAPPERS.has(words[k].text)) {
      k += 1;
      while (k < words.length && (words[k].text.startsWith('-') || /^[0-9.]+[smhd]?$/.test(words[k].text))) {
        k += WRAPPER_VALUE.has(words[k].text) ? 2 : 1;
      }
      continue;
    }
    break;
  }
  return words
    .map((w, ix) => (masked[ix] ? `${w.text.slice(0, w.text.indexOf('=') + 1)}***` : w.text))
    .join(' ');
}

// The first simple command that is a direct test run (the lex seg), or null.
function findDirectTestSeg(command) {
  let segs = [];
  try { segs = lex(String(command || '')).segs; } catch { return null; }
  for (const seg of segs) {
    const words = seg.words;
    if (!words.length || words[0].dyn) continue;
    if (isGateInvocation(words)) continue;
    const norm = normalize(words);
    if (!norm.length || norm[0].dyn) continue;
    const cmd = norm[0].text.split('/').pop();
    const next = norm.length > 1 ? norm[1].text : '';
    const next2 = norm.length > 2 ? norm[2].text : '';
    const hit = cmd === 'bats'
      || (cmd === 'cargo' && next === 'test')
      || (NPM_FAMILY.has(cmd) && (next === 'test' || (next === 'run' && next2 === 'test')));
    if (hit) return seg;
  }
  return null;
}

// The seat address via the shared helper, or null when unresolvable (never throws).
function seatOrNone(env) {
  try {
    return require('./lib/ask-guard.js').seatAddressOf(env) || null;
  } catch { return null; }
}

// One JSON line under the autopilot state dir. Returns true when the row landed.
function recordDirect(env, cwd, seg) {
  try {
    const dir = stateDir(env);
    const row = {
      at: new Date().toISOString(),
      seat: seatOrNone(env),
      cwd: typeof cwd === 'string' && cwd ? cwd : null,
      argv: maskEnvSummary(seg.words).slice(0, ARGV_SUMMARY_MAX),
    };
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, RECORD_FILE), `${JSON.stringify(row)}\n`);
    return true;
  } catch { return false; }
}

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    try { return fs.readFileSync('/dev/stdin', 'utf8'); } catch { return ''; }
  }
}

function main() {
  let input;
  try {
    const raw = readStdin();
    if (!raw.trim()) return;
    input = JSON.parse(raw);
  } catch { return; }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return;
  if (input.tool_name && input.tool_name !== 'Bash') return;
  const command = input.tool_input && input.tool_input.command;
  if (typeof command !== 'string') return;
  if (!command.trim()) return;
  try {
    if (!isActive(process.env)) return; // absent tsv → complete no-op
    const seg = findDirectTestSeg(command);
    if (seg) {
      const cwd = (typeof input.cwd === 'string' && input.cwd) ? input.cwd : process.cwd();
      recordDirect(process.env, cwd, seg);
    }
  } catch { /* audit must never block a tool call */ }
}

module.exports = { TSV_DEFAULT, gateExecToolsTsv, isActive, isGateInvocation, findDirectTestSeg, segText, maskEnvSummary, seatOrNone, recordDirect };

if (require.main === module) main();
