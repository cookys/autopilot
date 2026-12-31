#!/usr/bin/env node
/**
 * depth0-delegate-gate — PreToolUse Bash
 * (default-on; BL-0019 bash-launch guard, matcher narrowed to Bash on 2026-12-23)
 *
 * ONE job: the Bash-launch guard, run at EVERY depth (subagents included) before anything
 * else in the post-tool-chain. scripts/lib/bash-launch-rules.js defines the rules:
 *   - secret-print (2f): BLOCK Docker/env/config-file/Kubernetes/systemd unit/drop-in dumps.
 *            Knob: depth0_delegate_gate.secret_print or AUTOPILOT_BASH_GUARD_SECRET_MODE =
 *            block|warn|off (default block; invalid env ⇒ block). Use node scripts/safe-inspect.js
 *            for masked inspection; docs/guide/safe-inspect.md.
 *   - tmux-server-guard: only the DEFAULT server's kill-server, or a destructive subcommand
 *            without -L/-S (hooks/lib/gate-mode.js judgeTmux; gate-mode table id tmux-server-guard).
 *   - recursive rm (scripts/lib/recursive-rm-rules.js, every depth, subagents included): only the two
 *            cases that can wipe a home or the disk. rm-var-target: the path may be empty (a variable or
 *            $(…) the same command does not prove non-empty). rm-home-root: the path is home, /, a parent
 *            of home, everything directly in them, or ""; no knob, no expiry. rm-wrapped: the first question, asked inside
 *            sh -c / heredoc / loop / xargs / find. A written-out path, ${X:?}, and a variable set just
 *            before to a fixed path or a checked mktemp pass. Knobs: depth0_delegate_gate.rm_var_target /
 *            rm_wrapped or AUTOPILOT_BASH_GUARD_RMVAR_MODE / _RM_WRAPPED_MODE = off|warn|deny (default
 *            deny; garbage ⇒ deny).
 *
 * Registry (hooks/gates-registry.tsv): this hook is registered as FOUR rows. `depth0-delegate-gate`
 * is only a carrier row (hard_exempt=1): it exists so the executor keeps invoking this hook forever;
 * whether each rule family still judges is decided by its own category row — `depth0-secret-print`,
 * `depth0-tmux-server`, `depth0-recursive-delete` — each with its own 14-day expiry and prune
 * (scripts/gate-prune.js). A category whose row resolves to skipped_expired or skipped_disabled is
 * not judged and never blocks; a broken or unreadable registry, or a missing row, keeps judging
 * (prefer blocking). The registry is read once per call.
 *
 * Removed on 2026-12-23 (PM ruling: keep only evidenced rules): the depth-0 read-burst counter
 * (and its state file, lock and block mode), the foreground-wait advisory, and the zsh rules
 * (zsh-only-syntax, zsh-expansion and the bash-rewrite auto-rewrite) — hence the Bash-only matcher.
 * Each remaining rule carries its own knob; there is no gate-level mode any more. Fail-open:
 * any internal error ⇒ exit 0.
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { configPath } = require('../scripts/lib/config-path.js');
const { gateHint } = require('./lib/gate-hint.js');
const { record, callFields, recordGate: recordGateEvent } = require('./_shared/hook-log');
const { registry } = require('./_shared/gate-registry.js');
const { dedupe } = require('./_shared/hook-output.js');
const guardProgress = require('./_shared/guard-progress.js');
// Set where the payload is parsed so record sites (including ones not edited at the call) keep tool/recipient.
let hookLogPayload = null;
// Bash-launch hazards (BL-0019): secret-print, recursive rm.
const { detectSecretPrint } = require('../scripts/lib/bash-launch-rules.js');
const { detectRecursiveRm } = require('../scripts/lib/recursive-rm-rules.js');

if (require.main === module) require('./_shared/seat-cap.js').capSelf(__filename);
require('./_shared/hook-log.js').armStats('depth0-delegate-gate', module);
const { observeOnly, recordObserve } = require('./_shared/seat-cap.js');
// Observe-only run (foundation seat inside the post-tool-chain): every blocking, warning or
// printing exit records one seat-cap-observe.jsonl row instead — no block, no output, same codes.
let observe = false;
// The recursive-delete family blocks on a foundation seat too (PM ruling 2026-12-25); the other families only record there.
const DELETE_CATEGORY = 'depth0-recursive-delete';
// 是否子代理：non-empty payload.agent_id.
const subOf = (p) => !!(p && typeof p.agent_id === 'string' && p.agent_id);

function loadConfig() {
  const cfg = {
    rmVarMode: 'deny',
    rmWrappedMode: 'deny',
    secretMode: 'block',
  };
  try {
    const file = configPath();
    if (fs.existsSync(file)) {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      const g = j && j.depth0_delegate_gate;
      if (g && typeof g === 'object') {
        if (['off', 'warn', 'deny'].includes(g.rm_var_target)) cfg.rmVarMode = g.rm_var_target;
        if (['off', 'warn', 'deny'].includes(g.rm_wrapped)) cfg.rmWrappedMode = g.rm_wrapped;
        if (['block', 'warn', 'off'].includes(g.secret_print)) cfg.secretMode = g.secret_print;
      }
    }
  } catch { /* defaults */ }
  // Env wins over config; unset/empty leaves config alone, a garbage value maps to the rule's safe default.
  const envRv = process.env.AUTOPILOT_BASH_GUARD_RMVAR_MODE;
  if (envRv !== undefined && envRv !== '') cfg.rmVarMode = ['off', 'warn', 'deny'].includes(envRv) ? envRv : 'deny';
  const envRw = process.env.AUTOPILOT_BASH_GUARD_RM_WRAPPED_MODE;
  if (envRw !== undefined && envRw !== '') cfg.rmWrappedMode = ['off', 'warn', 'deny'].includes(envRw) ? envRw : 'deny';
  const envSecret = process.env.AUTOPILOT_BASH_GUARD_SECRET_MODE;
  if (envSecret !== undefined && envSecret !== '') cfg.secretMode = ['block', 'warn', 'off'].includes(envSecret) ? envSecret : 'block';
  return cfg;
}

// Rule id from a reason/advisory line: "bash-launch-guard (<rule>...)" or the gate's own.
function ruleOfText(text) {
  const m = /^bash-launch-guard \(([\w-]+)/.exec(text);
  if (m) return `bash-launch-guard:${m[1]}`;
  const s = /\(([a-z][\w-]*)\)/.exec(text);
  return s ? s[1] : 'secret-print';
}

// Category event into the class event file (recordGate from _shared/hook-log): the same fields as
// the other gate events (at, seat, tool, digest) keyed by the category id. The digest is a one-way
// hash of the tool input — the command text itself is never stored.
//
// The three rule classes write their own file (gate-class-events.jsonl beside the main
// gate-events.jsonl) so a 14-day-old deny survives the main file's ~9.5 h rotation; the carrier
// row (depth0-delegate-gate, written by fleet-hook-run.sh) stays in the original file. Same
// recordGate writer, env pointed at the class file; AUTOPILOT_GATE_EVENTS=off keeps it off.
function classEventsEnv(env) {
  const override = env.AUTOPILOT_GATE_EVENTS;
  if (override === 'off') return env;
  const dir = override
    ? path.dirname(override)
    : path.join(env.XDG_STATE_HOME || path.join(env.HOME || os.homedir(), '.local', 'state'), 'autopilot');
  return { ...env, AUTOPILOT_GATE_EVENTS: path.join(dir, 'gate-class-events.jsonl') };
}

function categoryEvent(category, result) {
  // Observe mode: deny/warn events are replaced by the seat-cap-observe.jsonl row the caller writes.
  if (observe && result !== 'allow' && !(category === DELETE_CATEGORY && result === 'deny')) return;
  if (!category || !hookLogPayload) return;
  try { recordGateEvent(category, result, process.uptime() * 1000, JSON.stringify(hookLogPayload), classEventsEnv(process.env)); } catch { /* telemetry only */ }
}

function emitDeny(reason, category) {
  if (observe) {
    recordObserve({ hook: 'depth0-delegate-gate', rule: ruleOfText(reason), would: 'deny', sub: subOf(hookLogPayload) });
    if (category !== DELETE_CATEGORY) return;
  }
  record({ hook: 'depth0-delegate-gate', rule: ruleOfText(reason), decision: 'block', intercepted: true, outcome: 'block', ...callFields(hookLogPayload) });
  categoryEvent(category, 'deny');
  process.stdout.write(`${JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  })}\n`);
}

// Text-only class matchers for the allow event: a command of the SAME class that PASSED (a later
// rewrite-and-resend makes it a false block, scripts/gate-prune.js's `rewritten`). Deliberately not
// a re-run of the rule detectors — the command text alone decides, split on shell separators so a
// flag never leaks across commands. Events carry only the digest, never the command text.
const CLASS_IDS = ['depth0-secret-print', 'depth0-tmux-server', 'depth0-recursive-delete'];

function classAllows(category, cmd) {
  for (const seg of String(cmd).split(/[;|&\n]+/)) {
    const t = seg.trim().split(/\s+/).filter(Boolean);
    for (let i = 0; i < t.length; i++) {
      const base = t[i].split('/').pop();
      if (base === 'rm' && t.slice(i + 1).some(w => /^-[a-z0-9]*[rR]/i.test(w) || w === '--recursive')
        && category === 'depth0-recursive-delete') return true;
      if (base === 'tmux' && t.slice(i + 1).some(w => w.startsWith('kill-'))
        && category === 'depth0-tmux-server') return true;
      if ((base === 'grep' && t.slice(i + 1).some(w => /^-[a-z]*[cl][a-z]*$/.test(w))
          || base.includes('safe-inspect')) && category === 'depth0-secret-print') return true;
    }
  }
  return false;
}

(function main() {
  let unsettled = false;
  try {
    const cfg = loadConfig();
    observe = observeOnly('depth0-delegate-gate');

    let raw = '';
    try { raw = fs.readFileSync(0, 'utf8'); } catch { raw = ''; }
    let payload = {};
    try { payload = raw.trim() ? JSON.parse(raw) : {}; } catch { process.exit(0); }
    hookLogPayload = payload;
    if (!payload || typeof payload !== 'object') process.exit(0);
    if (payload.tool_name !== 'Bash' || !payload.tool_input || typeof payload.tool_input.command !== 'string') process.exit(0);
    const cmd = payload.tool_input.command;
    let hits = [];
    try { hits = detectRecursiveRm(cmd, { cwd: typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd() }); } catch { /* the rules below still run */ }
    const denyDelete = (h) => {
      emitDeny(`bash-launch-guard (${h.rule}): ${h.why}` + gateHint('先展開變數確認範圍，再對顯式路徑執行 rm -r', 'hooks/README.md') + `\n改寫後的指令（直接照抄）：${h.rewrite}`, DELETE_CATEGORY);
      process.exit(0);
    };
    // First and unconditional: before the registry, the knobs and the observe-only exits below.
    const homeHit = hits.find((h) => h.rule === 'rm-home-root');
    if (homeHit) denyDelete(homeHit);
    unsettled = true;
    // One registry read per call. Only skipped_expired/skipped_disabled retires a category; a broken
    // or unreadable table, or a missing row, keeps judging (prefer blocking).
    let lookup = () => 'run';
    try { lookup = registry(process.env.AUTOPILOT_GATE_REGISTRY_DIR || __dirname); } catch { /* prefer blocking */ }
    const categoryActive = (id) => {
      const status = lookup(id);
      return status !== 'skipped_expired' && status !== 'skipped_disabled';
    };
    const launchWarns = [];
    const modeOf = (rule) => (rule === 'rm-home-root' ? 'deny' : rule === 'rm-wrapped' ? cfg.rmWrappedMode : cfg.rmVarMode);
    const deleteHit = categoryActive(DELETE_CATEGORY) ? hits.find((h) => modeOf(h.rule) === 'deny') : null;
    // A foundation seat is blocked by these for real; judged here because an observe-only hit below ends the run.
    if (observe && deleteHit) denyDelete(deleteHit);
    if (categoryActive('depth0-live-checkout') && /\bgit\b/.test(cmd)) {
      try {
        const lc = require('../scripts/lib/live-checkout.js');
        const hit = lc.liveGitHit(cmd, { cwd: typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd(), roots: lc.liveRoots({ pluginRoot: path.resolve(__dirname, '..'), env: process.env }) });
        if (hit) {
          emitDeny(`depth0-live-checkout (${hit.verb}): ${lc.hint(hit.dir)}`, 'depth0-live-checkout');
          process.exit(0);
        }
      } catch { /* fail open: never wedge the call on this check */ }
    }
    if (categoryActive('depth0-secret-print')) {
      const secret = cfg.secretMode === 'off' ? null : detectSecretPrint(cmd, {
        cwd: typeof payload.cwd === 'string' ? payload.cwd : '',
        strict: true,
      });
      const secretReason = secret && `${secret.why} (${secret.rule})`;
      if (secret && cfg.secretMode === 'block') {
        // secret-print deny tally: one row each in gate-deny.jsonl (recordDeny, hit fingerprinted,
        // no text) and gate-deny-commands/<UTC date>.jsonl (recordDenyCommand, command masked first).
        // Same try/catch shape as claude-home-read-guard's recordDenyRow: a logging failure never
        // changes the verdict, and the deny text below stays byte-identical. 'secret-print' is not a
        // gate-modes.json id, so gateMode() defaults to block and the rows are kept. Only this rule logs.
        try {
          const gm = require('./lib/gate-mode.js');
          const spRule = secret.rule || 'secret-print';
          gm.recordDeny('secret-print', { rule: spRule, hit: cmd });
          gm.recordDenyCommand('secret-print', {
            rule: spRule,
            tool: payload.tool_name,
            command: cmd,
            cwd: typeof payload.cwd === 'string' ? payload.cwd : '',
          });
        } catch { /* logging must never change the verdict */ }
        emitDeny(secretReason + gateHint('改用 node scripts/safe-inspect.js 看秘密（自動遮罩），或 grep -c / -l 只數不讀', 'docs/guide/safe-inspect.md'), 'depth0-secret-print');
        process.exit(0);
      }
      if (secret) {
        categoryEvent('depth0-secret-print', 'warn');
        launchWarns.push(secretReason);
      }
    }
    // The rules below may fail open; only the part above must finish.
    unsettled = false;
    guardProgress.report({ settled: true });
    const { gateMode, recordGate, withPassLine, judgeTmux } = require('./lib/gate-mode.js');
    if (categoryActive('depth0-tmux-server')) {
      const tmuxHit = judgeTmux(cmd);
      if (tmuxHit.block && gateMode('tmux-server-guard') === 'block') {
        emitDeny(withPassLine(`tmux-server-guard (${tmuxHit.rule}): 只擋預設 server 的 kill-server，或沒有 -L/-S 的破壞性子命令。`, tmuxHit.passLine), 'depth0-tmux-server');
        process.exit(0);
      }
      if (tmuxHit.block) {
        recordGate('tmux-server-guard', tmuxHit.rule);
        categoryEvent('depth0-tmux-server', 'warn');
      }
    }
    if (categoryActive(DELETE_CATEGORY)) {
      if (deleteHit) denyDelete(deleteHit);
      for (const h of hits.filter((x) => modeOf(x.rule) === 'warn')) {
        categoryEvent('depth0-recursive-delete', 'warn');
        launchWarns.push(`bash-launch-guard (${h.rule}): ${h.why}\n改寫後的指令（直接照抄）：${h.rewrite}`);
      }
    }
    if (launchWarns.length) {
      if (observe) {
        // Observe mode: the warns are judged and counted, never printed and never logged as rows.
        for (const l of launchWarns) recordObserve({ hook: 'depth0-delegate-gate', rule: ruleOfText(l), would: 'warn', sub: subOf(payload) });
      } else {
        for (const l of launchWarns) record({ hook: 'depth0-delegate-gate', rule: ruleOfText(l), decision: 'warn', intercepted: false, outcome: 'warn', ...callFields(payload) });
        const advisory = launchWarns.join('\n');
        if (advisory) process.stderr.write(`${advisory}\n`);
        const kept = [];
        for (const l of launchWarns) {
          const one = dedupe(payload, `depth0-delegate-gate:${ruleOfText(l)}`, l);
          if (one) kept.push(one);
        }
        // A PM-seat repeat drops the text and still ships the envelope.
        const hookSpecificOutput = { hookEventName: 'PreToolUse' };
        const shown = kept.join('\n');
        if (shown) hookSpecificOutput.additionalContext = shown;
        process.stdout.write(`${JSON.stringify({ hookSpecificOutput })}\n`);
      }
    }
    // Not blocked and not warned: a same-class action that PASSED records an allow for its own
    // category (registry-disabled categories record nothing). A warned command records no allow —
    // the pass then carries an advisory, not a clean same-class pass.
    if (!launchWarns.length) {
      for (const id of CLASS_IDS) {
        if (categoryActive(id) && classAllows(id, cmd)) categoryEvent(id, 'allow');
      }
    }
    process.exit(0);
  } catch (e) {
    // In the chain process.exit is swapped for a throw that ends only this member: it is the
    // exit itself, not an internal error — re-throw it instead of recording an incomplete row
    // (and exiting a second time inside this catch). The class carries no name override, so
    // the check goes by the constructor.
    if (e && e.constructor && e.constructor.name === 'MemberExit') throw e;
    if (unsettled) {
      if (observe) recordObserve({ hook: 'depth0-delegate-gate', rule: 'incomplete', would: 'deny', sub: subOf(hookLogPayload) });
      else emitDeny(guardProgress.INCOMPLETE_REASON);
    }
    process.exit(0); // fail-open: a nudge must never wedge a tool call by crashing
  }
})();
