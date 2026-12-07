#!/usr/bin/env node
/**
 * subagent-gate-guard — PreToolUse/Bash (default-on)
 *
 * A subagent (payload has a non-empty agent_id) must not run the full gate itself:
 * `make gate`, `deploy/gate-select.sh` or `courier-test.sh` with no filter argument.
 * wt-merge runs the full gate once at merge; running it twice fills the shared cargo slots.
 * Depth-0 (no agent_id) is always allowed. Other commands are untouched.
 *
 * Opt-out: AUTOPILOT_ALLOW_SUBAGENT_GATE=1 allows the command and logs one hook-log line.
 */
'use strict';

require('./_shared/hook-log.js').armStats('subagent-gate-guard', module);

const fs = require('fs');
const { record, callFields } = require('./_shared/hook-log.js');

const REASON = '全套 gate 只在 wt-merge 跑一次，subagent 不要自己跑 `make gate` / `deploy/gate-select.sh` / 無過濾的 `courier-test.sh`'
  + '（跑兩次會佔滿共用的 cargo 槽）。請改跑受影響的測試，例如 `sandbox-cargo.sh test -p <crate>` 或帶過濾條件的 courier-test.sh。';

const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const WRAPPERS = new Set(['nohup', 'env', 'time', 'exec', 'command', 'nice', 'stdbuf']);
const SHELLS = new Set(['bash', 'sh', 'zsh']);

function splitSegments(cmd) {
  const out = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (ch === '\\' && quote !== "'" && i + 1 < cmd.length) { cur += ch + cmd[++i]; continue; }
    if (quote) { cur += ch; if (ch === quote) quote = null; continue; }
    if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
    if ('\n\r;|&`(){}'.includes(ch) || (ch === '$' && cmd[i + 1] === '(')) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
      if (ch === '$') i++;
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function tokens(seg) {
  const words = seg.match(/(?:[^\s'"\\]+|\\.|'[^']*'|"(?:\\.|[^"\\])*")+/g) || [];
  return words.map((w) => w.replace(/'([^']*)'|"((?:\\.|[^"\\])*)"|\\(.)/g, (_, s, d, e) => s ?? d ?? e));
}

/** Drop env assignments, timeout/nice/env wrappers and a leading shell, so t[0] is the real program. */
function program(t) {
  let i = 0;
  while (i < t.length) {
    const base = t[i].split('/').pop();
    if (ENV_ASSIGN_RE.test(t[i])) { i++; continue; }
    if (base === 'timeout' || base === 'gtimeout') {
      i++;
      while (t[i] && t[i].startsWith('-')) { if (/^(?:-k|-s|--kill-after|--signal)$/.test(t[i])) i++; i++; }
      i++; // duration
      continue;
    }
    if (WRAPPERS.has(base)) {
      i++;
      while (t[i] && (t[i].startsWith('-') || ENV_ASSIGN_RE.test(t[i]))) i++;
      continue;
    }
    if (SHELLS.has(base) && t[i + 1] && !t[i + 1].startsWith('-')) { i++; continue; }
    break;
  }
  return t.slice(i);
}

function offendingSegment(command) {
  for (const seg of splitSegments(command)) {
    const t = tokens(seg);
    const shell = t.length > 2 && SHELLS.has(t[0].split('/').pop()) && t[1] === '-c';
    if (shell) {
      const inner = offendingSegment(t[2]);
      if (inner) return inner;
      continue;
    }
    const p = program(t);
    if (!p.length) continue;
    const base = p[0].split('/').pop();
    const args = p.slice(1).filter((a) => !a.startsWith('-'));
    if (base === 'make' && args.includes('gate')) return seg;
    if (base === 'gate-select.sh') return seg;
    if (base === 'courier-test.sh' && args.length === 0) return seg;
  }
  return null;
}

function main() {
  let input;
  try {
    const raw = fs.readFileSync(0, 'utf8');
    if (!raw.trim()) process.exit(0);
    input = JSON.parse(raw);
  } catch {
    process.exit(0);
  }
  if (typeof input.agent_id !== 'string' || input.agent_id === '') process.exit(0);
  if (input.tool_name && input.tool_name !== 'Bash') process.exit(0);
  const command = String((input.tool_input && input.tool_input.command) || '');
  const offending = offendingSegment(command);
  if (!offending) process.exit(0);

  if (process.env.AUTOPILOT_ALLOW_SUBAGENT_GATE === '1') {
    record({
      hook: 'subagent-gate-guard', rule: 'opt-out', decision: 'allow', intercepted: false, reason: offending, ...callFields(input),
    });
    process.exit(0);
  }
  record({
    hook: 'subagent-gate-guard', rule: 'full-gate', decision: 'block', intercepted: true, reason: offending, ...callFields(input),
  });
  process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: REASON } })}\n`);
  process.exit(0);
}

module.exports = { offendingSegment };

if (require.main === module) main();
