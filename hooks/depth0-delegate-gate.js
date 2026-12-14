#!/usr/bin/env node
/**
 * depth0-delegate-gate — PreToolUse WebFetch|WebSearch|Read|Grep|Glob|Bash|Agent|Task|Skill
 * (default-on, v2.36.1 P3; foreground-wait advisory added later)
 *
 * Nudges DEPTH-0 (the read-burst and wait nudges skip subagents — payload carries `agent_id`, SPIKE-1;
 * the Bash-launch guard below is the exception and runs at every depth)
 * away from doing its own long read bursts instead of delegating to an Explore/survey
 * subagent. Companion to foreman-guard.js (which governs depth-1 foremen/workers); this one
 * governs the orchestrator itself and is deliberately NOT bound to the l3-l6 session marker
 * — a plain session doing 30 sequential Reads is exactly the pattern this nudges.
 *
 * TOOL CLASSES:
 *   - read-class: WebFetch, WebSearch, Read, Grep, Glob, plus a Bash call whose EXECUTABLE
 *     TEXT (heredoc bodies and `#` comments stripped, same lexer as foreman-guard.js) starts
 *     with `grep `, `rg `, `find `, `cat `, `sed -n`, `head `, or `tail `. Increments the
 *     per-session `reads` counter.
 *   - delegation: Agent, Task, Skill — resets `reads` to 0 (the read burst was handed off).
 *   - anything else (e.g. Bash `npm test`, Edit, Write): no-op, counter untouched.
 *
 * Accepted for v2.36.1 as an expansion over the frozen plan matcher in
 * project/plans/_archive/2026/09/2026-09-05-statusline-live-context-feed.md §4 P3.1 (which listed
 * WebFetch|WebSearch|Read|Grep|Glob|Agent|Skill|Task only) — Bash was added so read-shaped Bash calls
 * (grep/cat/find/etc.) are not a silent bypass of the read-burst counter; recorded here so the delta
 * from the frozen plan is explicit.
 *
 * READ-COUNTER WARNING: removed. The per-session counter still increments and still resets
 * on delegation, because block mode reads it. No stderr nudge is emitted at `threshold`.
 *
 * BLOCK: only when the CURRENT model is fresh (statusline live main file, schema_version 1,
 * written_at within 120s) and its family (scripts/lib/live-state-dir.js modelFamily) is in
 * `guarded_models`, deny at `reads >= 2*threshold` (every call past that point) with the
 * same JSON shape foreman-guard.js emits. Without a live file the model is `unknown` and
 * the call is allowed.
 *
 * FOREGROUND-WAIT ADVISORY (advice-only): independent of the read counter, a depth-0 Bash call
 * that is NOT `run_in_background` and (a) runs `sleep` >= 20 s, (b) is a `while`/`until` loop whose
 * body sleeps or spins, or (c) is `tail -f`/`-F`/`--follow`, gets one additionalContext line
 * recommending run_in_background + completion notification, Monitor, or a background `until` loop.
 * The match rules are the SAME ones foreman-guard.js denies on (scripts/lib/bash-wait-rules.js,
 * shared; the 20 s floor is this gate's, foreman-guard denies any sleep). Throttle: the 1st hit per
 * session and every `wait_advice_every`-th (default 5) hit after it; counter `waitHits` in the
 * session state file. This rule supports `off` and `warn` only: in `block` mode it STILL only
 * advises, because the foreground-wait guidance text (dev-flow SKILL.md) is still awaiting its
 * eval and an unevidenced deny would enforce guidance nobody has measured. Mode `off` silences it.
 *
 * BASH-LAUNCH GUARD (BL-0019; applies at EVERY depth, subagents included, and runs before the
 * depth-0-only skip; scripts/lib/bash-launch-rules.js defines the rules):
 *   1. DENY  trailing `&` or `setsid -f` launching a dispatch rail entrypoint (see bash-launch-rules.js)
 *            with no wake-up in the same command (wait-dispatch-results / `wait`) — use the Bash
 *            tool's run_in_background. Non-rail detaches (`setsid nohup bash x.sh`) are untouched.
 *            Exception: a `setsid -f` review/author/hetero/foreman launch carrying every ledger arg
 *            (--ledger --run-id [--stage]) is allowed — its <ledger>.results/<id>.<stage>.exit file is
 *            the wake-up source for the next call (foreman --resume and DISPATCH_DETACH=0 excluded).
 *   2. DENY  (BL-0148; was WARN) `pkill -f` / `pgrep -f` whose pattern has no `[x]` self-exclusion bracket —
 *            the pattern matches the Bash tool's own command line, so the call can kill its own shell.
 *            Knob (independent of the gate mode): ~/.autopilot/config.json depth0_delegate_gate.pkill_self_match
 *            or env AUTOPILOT_BASH_GUARD_PKILL_MODE = off|warn|deny (default deny; garbage ⇒ deny). Only the
 *            Bash TOOL call text is judged — scripts that use pgrep -f internally are never run through this hook.
 *   2b. DENY (BL-0300) a bare `ls` in command position (alias/function wrapper hangs the call); `command ls`, `/bin/ls`
 *            pass. Knob: depth0_delegate_gate.bare_ls or env AUTOPILOT_BASH_GUARD_LS_MODE = off|warn|deny (default deny).
 *   2c. DENY a recursive rm (-r/-R/-rf/-fr/--recursive) whose target word expands at run time ($VAR, ${VAR}, $(…),
 *            backtick); literal targets, non-recursive rm and quoted data pass. Knob: depth0_delegate_gate.rm_var_target
 *            or env AUTOPILOT_BASH_GUARD_RMVAR_MODE = off|warn|deny (default deny). Runs at every depth, subagents included.
 *   2d. DENY (subagents only: non-empty payload.agent_id) a recursive rm whose literal target resolves outside the
 *            session scratchpad (<tmp-root>/claude-<uid>/<project>/<session_id>/, tmp-root = CLAUDE_CODE_TMPDIR || TMPDIR ||
 *            system temp dir). Knob: depth0_delegate_gate.subagent_rm or env AUTOPILOT_BASH_GUARD_SUBAGENT_RM_MODE =
 *            off|warn|deny (default deny; garbage ⇒ deny).
 *   2e. WARN (every session, main or subagent) a recursive rm whose literal non-glob target exists outside the session
 *            scratchpad and is a group/world-writable directory (mode & 0o022) or owned by another uid. Knob:
 *            depth0_delegate_gate.shared_rm or env AUTOPILOT_BASH_GUARD_SHARED_RM_MODE = off|warn|deny (default warn;
 *            garbage ⇒ warn). Rule 2d's deny wins when both apply.
 *   2f. BLOCK secret-print: Docker/env/config-file/Kubernetes/systemd unit/drop-in dumps. Knob: depth0_delegate_gate.secret_print
 *            or AUTOPILOT_BASH_GUARD_SECRET_MODE = block|warn|off (default block; invalid env ⇒ block).
 *            Use node scripts/safe-inspect.js for masked inspection; docs/guide/safe-inspect.md.
 *   2g. DENY `rm` wrapped in `sh -c` / `bash -c` / `zsh -c` (including standalone `rm` prose inside a heredoc inside `-c`),
 *            in an executed heredoc (`bash <<EOF`, `cat > f <<EOF && bash f`), in a `for`/`while` loop, or via `xargs rm` /
 *            `find -exec rm` / `find -delete`. Rule: "To delete files, use one standalone rm command whose targets are literal
 *            paths under the scratchpad or $TMPDIR. Never put rm inside sh -c / bash -c / zsh -c, a heredoc, or a for/while
 *            loop. Write briefs and other text files with the Write tool, not a heredoc inside bash -c." Knob:
 *            depth0_delegate_gate.rm_wrapped or env AUTOPILOT_BASH_GUARD_RM_WRAPPED_MODE = off|warn|deny (default deny;
 *            garbage ⇒ deny). Runs at every depth, subagents included.
 *   2h. DENY zsh-only syntax (rule `zsh-only-syntax`): parameter flags `${(...)}`, glob qualifiers such as `*(.)`, and
 *            temp-file process substitution `=(...)` outside single- or double-quoted text (parameter flags also count
 *            inside double quotes, where zsh still expands them) — Claude Code cannot parse these and would
 *            hold the call on a permission prompt that auto-denies. Knob: depth0_delegate_gate.zsh_syntax or
 *            AUTOPILOT_BASH_GUARD_ZSH_MODE = off|warn|deny (default deny; garbage ⇒ deny). Rewrite in POSIX/Bash syntax
 *            or use bash -c with a single-quoted command.
 *   3. WARN  (only when the shell is zsh; never a deny, by owner ruling) a word starting with `=`
 *            or an unquoted glob that matches nothing — zsh aborts the whole line.
 * Gate mode `off` silences all rules. Per-rule blocks apply in both gate `warn` and `block` modes.
 *
 * MODES: ~/.autopilot/config.json {"depth0_delegate_gate": {"mode": "off"|"warn"|"block",
 * "threshold": 8, "guarded_models": ["fable","opus"], "wait_advice_every": 5}} or
 * AUTOPILOT_DEPTH0_DELEGATE_GATE_MODE / AUTOPILOT_DEPTH0_WAIT_ADVICE_EVERY.
 * Garbage/unrecognised mode ⇒ warn (the default). Fail-open: any internal error ⇒ exit 0.
 * State: `<live-dir>/depth0-gate/<sid>.json` (+ AUTOPILOT_DEPTH0_GATE_DIR override), same
 * live-dir resolution as every other v2.36.1 consumer (scripts/lib/live-state-dir.js).
 */
'use strict';
const fs = require('fs');
const os = require('os');
const { configPath } = require('../scripts/lib/config-path.js');
const path = require('path');
const { resolveLiveDir, sanitizeSessionId, readLive, modelFamily } = require('../scripts/lib/live-state-dir.js');
// Executable-text lexer + foreground-wait rules are shared with foreman-guard.js.
const { executableText, detectForegroundWait } = require('../scripts/lib/bash-wait-rules.js');
const { gateHint } = require('./lib/gate-hint.js');
const { record, callFields } = require('./_shared/hook-log');
const { dedupe } = require('./_shared/hook-output.js');
// Set where the payload is parsed so record sites (including ones not edited at the call) keep tool/recipient.
let hookLogPayload = null;
// Bash-launch hazards (BL-0019): detach-without-wake, pkill -f self-match, bare ls, recursive rm guards, zsh syntax.
const {
  detectDetachNoWake, detectPkillSelfMatch, detectZshExpansion, detectZshSyntax,
  detectBareLs, detectRecursiveRmVar, detectSubagentRmOutsideScratch, detectRmSharedDir,
  detectSecretPrint, detectWrappedRm,
} = require('../scripts/lib/bash-launch-rules.js');

if (require.main === module) require('./_shared/seat-cap.js').capSelf(__filename);
require('./_shared/hook-log.js').armStats('depth0-delegate-gate', module);

const DEFAULT_THRESHOLD = 8;
const DEFAULT_GUARDED = ['fable', 'opus'];
const READ_CLASS_TOOLS = new Set(['WebFetch', 'WebSearch', 'Read', 'Grep', 'Glob']);
const DELEGATION_TOOLS = new Set(['Agent', 'Task', 'Skill']);
const DEFAULT_WAIT_ADVICE_EVERY = 5;
const WAIT_MIN_SLEEP_SECONDS = 20;
// Executable-text prefixes (post-strip, trimmed) that make a Bash call read-class.
const BASH_READ_PREFIXES = ['grep ', 'rg ', 'find ', 'cat ', 'sed -n', 'head ', 'tail '];

// Mask quoted data while retaining empty strings used as grep patterns. Shell -c
// bodies are scanned separately because they are executable scripts.
function detectBusyLoop(cmd, depth = 0) {
  if (depth > 5) return false;
  const text = executableText(cmd);
  let masked = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\' && i + 1 < text.length) { masked += '  '; i++; continue; }
    if (c !== "'" && c !== '"') { masked += c; continue; }
    let end = i + 1;
    while (end < text.length && text[end] !== c) {
      if (c === '"' && text[end] === '\\') end++;
      end++;
    }
    const body = text.slice(i + 1, end);
    if (/(?:^|[;&|\s])(?:bash|sh)\s+-c\s*$/.test(masked) && detectBusyLoop(body, depth + 1)) return true;
    masked += body === '' ? c + c : ' '.repeat(end - i + 1);
    i = end;
  }
  const loop = /\b(while|until)\b([\s\S]*?)(?:;|\n)\s*do\b([\s\S]*?)\bdone\b/g;
  let m;
  while ((m = loop.exec(masked))) {
    if (/^\s*(?:(?::|true)\s*;?)?\s*;?\s*$/.test(m[3])) return true;
    if (m[1] === 'until' && /(?:^|[\s;&])grep\s+-q\s+(?:''|"")\s+\/dev\/null(?:\s|$)/.test(m[2]) && !/\bsleep\s+\d/.test(m[3])) return true;
  }
  return false;
}

function isBashReadClass(cmd) {
  const text = executableText(typeof cmd === 'string' ? cmd : '').trim();
  return BASH_READ_PREFIXES.some((p) => text.startsWith(p));
}

function loadConfig() {
  const cfg = {
    mode: 'warn',
    pkillMode: 'deny',
    lsMode: 'deny',
    busyLoopMode: 'deny',
    rmVarMode: 'deny',
    subagentRmMode: 'deny',
    sharedRmMode: 'warn',
    rmWrappedMode: 'deny',
    zshSyntaxMode: 'deny',
    secretMode: 'block',
    threshold: DEFAULT_THRESHOLD,
    guardedModels: DEFAULT_GUARDED,
    waitAdviceEvery: DEFAULT_WAIT_ADVICE_EVERY,
  };
  try {
    const file = configPath();
    if (fs.existsSync(file)) {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      const g = j && j.depth0_delegate_gate;
      if (g && typeof g === 'object') {
        if (['off', 'warn', 'block'].includes(g.mode)) cfg.mode = g.mode;
        if (['off', 'warn', 'deny'].includes(g.pkill_self_match)) cfg.pkillMode = g.pkill_self_match;
        if (['off', 'warn', 'deny'].includes(g.bare_ls)) cfg.lsMode = g.bare_ls;
        if (['off', 'warn', 'deny'].includes(g.busy_loop)) cfg.busyLoopMode = g.busy_loop;
        if (['off', 'warn', 'deny'].includes(g.rm_var_target)) cfg.rmVarMode = g.rm_var_target;
        if (['off', 'warn', 'deny'].includes(g.subagent_rm)) cfg.subagentRmMode = g.subagent_rm;
        if (['off', 'warn', 'deny'].includes(g.shared_rm)) cfg.sharedRmMode = g.shared_rm;
        if (['off', 'warn', 'deny'].includes(g.rm_wrapped)) cfg.rmWrappedMode = g.rm_wrapped;
        if (['off', 'warn', 'deny'].includes(g.zsh_syntax)) cfg.zshSyntaxMode = g.zsh_syntax;
        if (['block', 'warn', 'off'].includes(g.secret_print)) cfg.secretMode = g.secret_print;
        if (Number.isInteger(g.threshold) && g.threshold > 0) cfg.threshold = g.threshold;
        if (Number.isInteger(g.wait_advice_every) && g.wait_advice_every > 0) cfg.waitAdviceEvery = g.wait_advice_every;
        if (Array.isArray(g.guarded_models) && g.guarded_models.every((m) => typeof m === 'string')) {
          cfg.guardedModels = g.guarded_models;
        }
      }
    }
  } catch { /* defaults */ }
  const envMode = process.env.AUTOPILOT_DEPTH0_DELEGATE_GATE_MODE;
  if (envMode !== undefined) {
    // An explicit env override wins over config; a garbage value maps to warn (never leaves block armed).
    cfg.mode = ['off', 'warn', 'block'].includes(envMode) ? envMode : 'warn';
  }
  // Env wins over config; unset/empty leaves config alone, a garbage value maps to the rule's safe default.
  const envPk = process.env.AUTOPILOT_BASH_GUARD_PKILL_MODE;
  if (envPk !== undefined && envPk !== '') cfg.pkillMode = ['off', 'warn', 'deny'].includes(envPk) ? envPk : 'deny';
  const envBusy = process.env.AUTOPILOT_BASH_GUARD_BUSY_LOOP_MODE;
  if (envBusy !== undefined && envBusy !== '') cfg.busyLoopMode = ['off', 'warn', 'deny'].includes(envBusy) ? envBusy : 'deny';
  const envLs = process.env.AUTOPILOT_BASH_GUARD_LS_MODE;
  if (envLs !== undefined && envLs !== '') cfg.lsMode = ['off', 'warn', 'deny'].includes(envLs) ? envLs : 'deny';
  const envRv = process.env.AUTOPILOT_BASH_GUARD_RMVAR_MODE;
  if (envRv !== undefined && envRv !== '') cfg.rmVarMode = ['off', 'warn', 'deny'].includes(envRv) ? envRv : 'deny';
  const envSr = process.env.AUTOPILOT_BASH_GUARD_SUBAGENT_RM_MODE;
  if (envSr !== undefined && envSr !== '') cfg.subagentRmMode = ['off', 'warn', 'deny'].includes(envSr) ? envSr : 'deny';
  const envSh = process.env.AUTOPILOT_BASH_GUARD_SHARED_RM_MODE;
  if (envSh !== undefined && envSh !== '') cfg.sharedRmMode = ['off', 'warn', 'deny'].includes(envSh) ? envSh : 'warn';
  const envRw = process.env.AUTOPILOT_BASH_GUARD_RM_WRAPPED_MODE;
  if (envRw !== undefined && envRw !== '') cfg.rmWrappedMode = ['off', 'warn', 'deny'].includes(envRw) ? envRw : 'deny';
  const envZsh = process.env.AUTOPILOT_BASH_GUARD_ZSH_MODE;
  if (envZsh !== undefined && envZsh !== '') cfg.zshSyntaxMode = ['off', 'warn', 'deny'].includes(envZsh) ? envZsh : 'deny';
  const envEvery = process.env.AUTOPILOT_DEPTH0_WAIT_ADVICE_EVERY;
  const envSecret = process.env.AUTOPILOT_BASH_GUARD_SECRET_MODE;
  if (envSecret !== undefined && envSecret !== '') cfg.secretMode = ['block', 'warn', 'off'].includes(envSecret) ? envSecret : 'block';
  if (envEvery !== undefined && /^\d+$/.test(envEvery.trim()) && Number(envEvery) > 0) cfg.waitAdviceEvery = Number(envEvery);
  return cfg;
}

function getSessionId(payload) {
  const raw = (payload && typeof payload.session_id === 'string' && payload.session_id)
    || process.env.CLAUDE_CODE_SESSION_ID
    || process.env.CLAUDE_SESSION_ID
    || process.cwd();
  return sanitizeSessionId(raw);
}

function stateDir(live) {
  return process.env.AUTOPILOT_DEPTH0_GATE_DIR || path.join(live.base, 'depth0-gate');
}

function loadState(file) {
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (s && typeof s === 'object' && Number.isInteger(s.reads)) {
      if (!Number.isInteger(s.waitHits)) s.waitHits = 0;
      return s;
    }
  } catch { /* fresh */ }
  return { reads: 0, lastFireAt: null, waitHits: 0 };
}

function saveState(file, st) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${Math.random().toString(16).slice(2)}`;
  fs.writeFileSync(tmp, JSON.stringify(st));
  fs.renameSync(tmp, file);
}

// Exclusive-create lock around load→modify→save so parallel PreToolUse invocations (a
// depth-0 burst of parallel Reads/Greps) never lose an increment — 24 concurrent fires
// counted 22–23 unlocked (v2.36.1 pre-merge review). Same shape as foreman-guard.js's
// withLock; duplicated on purpose (single-crash isolation between the two hooks, like
// executableText above). Stale locks (>5 s) are broken; a nudge must never wedge on its state.
// BL-0137: synchronous sleep for withLock's retry gap. Atomics.wait parks the thread on a
// private cell that nothing notifies, so it waits the full timeout without burning CPU.
const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms) { Atomics.wait(SLEEP_CELL, 0, 0, ms); }

function withLock(file, fn) {
  const lock = `${file}.lock`;
  const deadline = Date.now() + 2000;
  for (;;) {
    let fd = null;
    try {
      fd = fs.openSync(lock, 'wx');
      try { return fn(); } finally { fs.closeSync(fd); try { fs.unlinkSync(lock); } catch { /* gone */ } }
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
      try {
        const age = Date.now() - fs.statSync(lock).mtimeMs;
        if (age > 5000) { fs.unlinkSync(lock); continue; }
      } catch { /* vanished */ }
      if (Date.now() > deadline) return fn(); // fail-open: count without the lock rather than block
      sleepSync(15); // synchronous sleep (BL-0137): no CPU burn while the holder finishes
    }
  }
}

// Rule id from a reason/advisory line: "bash-launch-guard (<rule>...)" or the gate's own.
function ruleOfText(text) {
  const m = /^bash-launch-guard \(([\w-]+)/.exec(text);
  if (m) return `bash-launch-guard:${m[1]}`;
  if (/^depth0-delegate-gate: foreground wait/.test(text)) return 'foreground-wait';
  if (/^depth0-delegate-gate:/.test(text)) return 'read-counter';
  if (text === rewriteNote()) return 'bash-rewrite';
  const s = /\(([a-z][\w-]*)\)/.exec(text);
  return s ? s[1] : 'secret-print';
}

function emitDeny(reason) {
  record({ hook: 'depth0-delegate-gate', rule: ruleOfText(reason), decision: 'block', intercepted: true, outcome: 'block', ...callFields(hookLogPayload) });
  process.stdout.write(`${JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  })}\n`);
}

// The rewritten command is supplied through updatedInput.
function rewriteNote() {
  return '';
}

function classify(tool, input) {
  if (DELEGATION_TOOLS.has(tool)) return 'delegation';
  if (READ_CLASS_TOOLS.has(tool)) return 'read';
  if (tool === 'Bash' && isBashReadClass(input && input.command)) return 'read';
  return 'other';
}

(function main() {
  try {
    const cfg = loadConfig();
    if (cfg.mode === 'off') process.exit(0);

    let raw = '';
    try { raw = fs.readFileSync(0, 'utf8'); } catch { raw = ''; }
    let payload = {};
    try { payload = raw.trim() ? JSON.parse(raw) : {}; } catch { process.exit(0); }
    hookLogPayload = payload;
    if (!payload || typeof payload !== 'object') process.exit(0);
    // BASH-LAUNCH GUARD (all depths — runs BEFORE the depth-0-only skip below). See header.
    // Rule 1 denies here; rules 2/3 only collect warnings, which ride along with whatever the
    // rest of this hook emits (the read counter and the wait advisory still run).
    const launchWarns = [];
    let rewrittenInput = null;
    if (payload.tool_name === 'Bash' && payload.tool_input && typeof payload.tool_input.command === 'string') {
      const origCmd = payload.tool_input.command;
      let cmd = origCmd;
      const secret = cfg.secretMode === 'off' ? null : detectSecretPrint(cmd);
      const secretReason = secret && `${secret.why} (${secret.rule})`;
      if (secret && cfg.secretMode === 'block') {
        emitDeny(secretReason + gateHint('改用 node scripts/safe-inspect.js 看秘密（自動遮罩），或 grep -c / -l 只數不讀', 'docs/guide/safe-inspect.md'));
        process.exit(0);
      }
      if (secret) launchWarns.push(secretReason);
      const { gateMode, recordGate, withPassLine, judgeTmux } = require('./lib/gate-mode.js');
      const tmuxHit = judgeTmux(cmd);
      if (tmuxHit.block && gateMode('tmux-server-guard') === 'block') {
        emitDeny(withPassLine(`tmux-server-guard (${tmuxHit.rule}): 只擋預設 server 的 kill-server，或沒有 -L/-S 的破壞性子命令。`, tmuxHit.passLine));
        process.exit(0);
      }
      if (tmuxHit.block) recordGate('tmux-server-guard', tmuxHit.rule);
      const launchOff = gateMode('bash-launch-guard') === 'off';
      if (launchOff) {
        cfg.pkillMode = 'off';
        cfg.busyLoopMode = 'off';
        cfg.lsMode = 'off';
        // E class (PM 01M9FWHVGD): rm-var / subagent-rm / rm-wrapped / shared-rm are not read from the mode table;
        // they keep their own cfg modes (deny) whatever bash-launch-guard says.
      }
      const detach = launchOff ? null : detectDetachNoWake(cmd);
      if (detach) {
        const detachRewrite = detach.rewrite ? `\n改寫後的指令（直接照抄）：${detach.rewrite}` : '';
        emitDeny(`bash-launch-guard (${detach.rule}): ${detach.why}. ${detach.advice}` + gateHint('用 run_in_background 啟動並等完成通知（或 Monitor 觀測），不要 detach 後沒人等', 'hooks/README.md') + detachRewrite);
        process.exit(0);
      }
      const pk = cfg.pkillMode === 'off' ? null : detectPkillSelfMatch(cmd);
      const pkRewrite = pk && pk.rewrite ? `\n改寫後的指令（直接照抄）：${pk.rewrite}` : '';
      if (pk && cfg.pkillMode === 'deny') {
        emitDeny(`bash-launch-guard (${pk.rule}): ${pk.why}. Set AUTOPILOT_BASH_GUARD_PKILL_MODE=warn|off `
          + '(or depth0_delegate_gate.pkill_self_match in ~/.autopilot/config.json) to relax.'
          + gateHint('要殺流程改用 pidfile 或直接 PID；放寬此規則才設 AUTOPILOT_BASH_GUARD_PKILL_MODE=warn', 'hooks/README.md')
          + pkRewrite);
        process.exit(0);
      }
      if (pk) launchWarns.push(`bash-launch-guard (${pk.rule}): ${pk.why}${pkRewrite}`);
      const busy = cfg.busyLoopMode !== 'off' && detectBusyLoop(cmd);
      if (busy && cfg.busyLoopMode === 'deny') {
        emitDeny('bash-launch-guard (busy-loop): loop can spin continuously.' + gateHint('Wait with run_in_background plus the completion notification, or fleet watch --until-file / --pid', 'docs/dev/ironlaw-to-gate-map.md'));
        process.exit(0);
      }
      if (busy) launchWarns.push('bash-launch-guard (busy-loop): loop can spin continuously');
      const ls = cfg.lsMode === 'off' ? null : detectBareLs(cmd);
      const lsRewrite = ls && ls.rewrite !== null
        ? `\n改寫後的指令（直接照抄）：${ls.rewrite}`
        : '';
      if (ls && cfg.lsMode === 'deny') {
        if (ls.rewrite && ls.rewrite !== cmd && !detectBareLs(ls.rewrite)) {
          cmd = ls.rewrite;
        } else {
          emitDeny(`bash-launch-guard (bare-ls): 裸 ls 會卡住。改 command ls。AUTOPILOT_BASH_GUARD_LS_MODE=warn|off。`
            + gateHint('改 command ls 或 Glob/Read', 'hooks/README.md'));
          process.exit(0);
        }
      } else if (ls) {
        launchWarns.push(`bash-launch-guard (${ls.rule}): ${ls.why}${lsRewrite}`);
      }
      const rv = cfg.rmVarMode === 'off' ? null : detectRecursiveRmVar(cmd);
      const rvRewrite = rv && rv.rewrite ? `\n改寫後的指令（直接照抄）：${rv.rewrite}` : '';
      if (rv && cfg.rmVarMode === 'deny') {
        emitDeny(`bash-launch-guard (${rv.rule}): ${rv.why}` + gateHint('先展開變數確認範圍，再對顯式路徑執行 rm -r', 'hooks/README.md') + rvRewrite);
        process.exit(0);
      }
      if (rv) launchWarns.push(`bash-launch-guard (${rv.rule}): ${rv.why}${rvRewrite}`);
      const rmOpts = {
        agentId: typeof payload.agent_id === 'string' ? payload.agent_id : '',
        sessionId: typeof payload.session_id === 'string' ? payload.session_id : '',
        cwd: typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd(),
      };
      const sr = cfg.subagentRmMode === 'off' ? null : detectSubagentRmOutsideScratch(cmd, rmOpts);
      const srRewrite = sr && sr.rewrite ? `\n改寫後的指令（直接照抄）：${sr.rewrite}` : '';
      if (sr && cfg.subagentRmMode === 'deny') {
        emitDeny(`bash-launch-guard (${sr.rule}): ${sr.why}` + gateHint('要刪的目錄先建在 session scratchpad（$TMPDIR/claude-*/<sid>/）內再刪', 'hooks/README.md') + srRewrite);
        process.exit(0);
      }
      if (sr) launchWarns.push(`bash-launch-guard (${sr.rule}): ${sr.why}${srRewrite}`);
      const sh = cfg.sharedRmMode === 'off' ? null : detectRmSharedDir(cmd, rmOpts);
      const shRewrite = sh && sh.rewrite ? `\n改寫後的指令（直接照抄）：${sh.rewrite}` : '';
      if (sh && cfg.sharedRmMode === 'deny') {
        emitDeny(`bash-launch-guard (${sh.rule}): ${sh.why}` + gateHint('只刪自己擁有且非 world-writable 的目錄；共用目錄先回報操作員', 'hooks/README.md') + shRewrite);
        process.exit(0);
      }
      if (sh) launchWarns.push(`bash-launch-guard (${sh.rule}): ${sh.why}${shRewrite}`);
      const rw = cfg.rmWrappedMode === 'off' ? null : detectWrappedRm(cmd);
      if (rw && cfg.rmWrappedMode === 'deny') {
        emitDeny(`bash-launch-guard (${rw.rule}): ${rw.why}` + gateHint('把 rm -r 從 sh -c / heredoc / 迴圈 / xargs 拉出來，用顯式路徑單獨執行', 'hooks/README.md'));
        process.exit(0);
      }
      if (rw) launchWarns.push(`bash-launch-guard (${rw.rule}): ${rw.why}`);
      const zs = cfg.zshSyntaxMode === 'off' ? null : detectZshSyntax(cmd);
      const zsRewrite = zs && zs.rewrite ? `\n改寫後的指令（直接照抄）：${zs.rewrite}` : '';
      if (zs && cfg.zshSyntaxMode === 'deny') {
        const foot = gateMode('bash-footgun-guard');
        const reason = `bash-footgun-guard (${zs.rule}): ${zs.why}` + gateHint('改用 bash 可解析的語法（zsh 的 = 開頭字元和裸 glob 不支援）', 'hooks/README.md') + zsRewrite;
        if (foot === 'block') {
          emitDeny(withPassLine(reason, zs.rewrite || 'bash -c <posix command>'));
          process.exit(0);
        }
        if (foot !== 'off' && zs.rewrite && zs.rewrite !== cmd && !detectZshSyntax(zs.rewrite)) {
          cmd = zs.rewrite;
          recordGate('bash-footgun-guard', 'rewritten');
        } else if (foot !== 'off') {
          launchWarns.push(reason);
          recordGate('bash-footgun-guard', 'warn');
        }
      } else if (zs) launchWarns.push(`bash-launch-guard (${zs.rule}): ${zs.why}${zsRewrite}`);
      const shellName = path.basename(process.env.AUTOPILOT_BASH_GUARD_SHELL || process.env.SHELL || '');
      if (shellName === 'zsh') {
        const zshCwd = typeof payload.cwd === 'string' ? payload.cwd : process.cwd();
        const z = detectZshExpansion(cmd, zshCwd);
        if (z) {
          if (z.rewrite && z.rewrite !== cmd && !detectZshExpansion(z.rewrite, zshCwd)) {
            cmd = z.rewrite;
          } else {
            const zRewrite = z.rewrite ? `\n改寫後的指令（直接照抄）：${z.rewrite}` : '';
            launchWarns.push(`bash-launch-guard (${z.rule}, warn only): ${z.why}${zRewrite}`);
          }
        }
      }
      if (cmd !== origCmd) {
        rewrittenInput = { ...payload.tool_input, command: cmd };
      }
    }
    const emitAdvisory = (lines) => {
      for (const l of lines) record({ hook: 'depth0-delegate-gate', rule: ruleOfText(l), decision: 'warn', intercepted: Boolean(rewrittenInput), outcome: 'warn', ...callFields(payload) });
      // outcome 'override': the hook rewrote the command itself (decision stays allow); a false-block
      // ruling reads override+rewrite against warn. 'appeal' is a vocabulary slot no runtime emits yet.
      // Recorded whenever a rewrite exists — advisory lines do not hide it (rewrite-outcome-loss).
      if (rewrittenInput) record({ hook: 'depth0-delegate-gate', rule: 'bash-rewrite', decision: 'allow', intercepted: true, outcome: 'override', ...callFields(payload) });
      const advisory = lines.join('\n');
      if (advisory) process.stderr.write(`${advisory}\n`);
      const kept = [];
      for (const l of lines) {
        const one = dedupe(payload, `depth0-delegate-gate:${ruleOfText(l)}`, l);
        if (one) kept.push(one);
      }
      const shown = kept.join('\n');
      const hookSpecificOutput = {
        hookEventName: 'PreToolUse',
        ...(rewrittenInput ? { updatedInput: rewrittenInput } : {}),
      };
      // Non-PM (and a first emit) keeps additionalContext, including '' when there was no line.
      // A PM repeat drops the text and still ships updatedInput.
      if (shown || (!advisory && !rewrittenInput)) hookSpecificOutput.additionalContext = shown;
      process.stdout.write(`${JSON.stringify({ hookSpecificOutput })}\n`);
    };
    // Presence, not truthiness: an empty/null agent_id still marks a subagent fire (review 🟠 agent-id-presence).
    if (Object.prototype.hasOwnProperty.call(payload, 'agent_id')) { // depth-1+: foreman-guard's territory
      if (launchWarns.length || rewrittenInput) emitAdvisory(launchWarns);
      process.exit(0);
    }

    const tool = payload.tool_name || '';
    const effectiveInput = rewrittenInput || payload.tool_input;
    const kind = classify(tool, effectiveInput);
    // Foreground-wait advisory (advice-only, never a deny): a depth-0 Bash that sleeps >=20 s,
    // loops on sleep, or follows a log in the foreground. Independent of the read counter.
    const waitRule = tool === 'Bash' && effectiveInput
      ? detectForegroundWait(effectiveInput.command, effectiveInput.run_in_background, WAIT_MIN_SLEEP_SECONDS)
      : null;
    if (kind === 'other' && !waitRule) { // no-op: counter untouched
      if (launchWarns.length || rewrittenInput) emitAdvisory(launchWarns);
      process.exit(0);
    }

    const live = resolveLiveDir();
    const sid = getSessionId(payload);
    const dir = stateDir(live);
    const file = path.join(dir, `${sid}.json`);
    fs.mkdirSync(dir, { recursive: true });

    // v2.36.2: the whole load→modify→save runs under the per-session lock; the verdict
    // (deny / nudge / silent) is computed inside and acted on outside, so the live-file read
    // for `block` mode — its own I/O — never holds the lock.
    const verdict = withLock(file, () => {
      const st = loadState(file);
      // Throttle: first hit, then every `waitAdviceEvery`-th hit after it (hits 1, 1+N, 1+2N, ...).
      let waitNudge = false;
      if (waitRule) {
        st.waitHits += 1;
        waitNudge = (st.waitHits - 1) % cfg.waitAdviceEvery === 0;
      }
      if (kind === 'other') {
        saveState(file, st);
        return { action: 'silent', waitNudge };
      }
      if (kind === 'delegation') {
        st.reads = 0;
        saveState(file, st);
        return { action: 'silent', waitNudge };
      }
      // kind === 'read'
      st.reads += 1;
      const reads = st.reads;
      const threshold = cfg.threshold;
      const action = cfg.mode === 'block' && reads >= 2 * threshold ? 'maybe-block' : 'silent';
      saveState(file, st);
      return { action, reads, waitNudge };
    });

    if (verdict.action === 'maybe-block') {
      const liveMain = readLive(live.base, sid, { kind: 'main' });
      const modelId = liveMain && liveMain.model && typeof liveMain.model.id === 'string' ? liveMain.model.id : null;
      const family = modelId ? modelFamily(modelId) : 'unknown';
      if (modelId && family !== 'unknown' && cfg.guardedModels.includes(family)) {
        emitDeny(`depth0-delegate-gate: ${verdict.reads} consecutive read-class calls at depth-0 on a `
          + `guarded model (family "${family}") — delegate to an Explore/survey subagent (model: sonnet) `
          + 'and read only its conclusion.'
          + gateHint('改派 Explore/survey subagent（model: sonnet）做大量閱讀，本席只讀其結論', 'hooks/README.md'));
        process.exit(0);
      }
      // unguarded / unknown model past 2x: only the periodic nudge rule applies
    }

    const advisories = [...launchWarns];
    if (verdict.waitNudge) {
      advisories.push(`depth0-delegate-gate: foreground wait at depth-0 (${waitRule}) — prefer run_in_background `
        + 'with a completion notification, the Monitor tool, or an `until` loop run in the background, '
        + 'instead of holding the turn with sleep/tail polling');
    }
    if (advisories.length || rewrittenInput) {
      emitAdvisory(advisories);
    }
    process.exit(0);
  } catch {
    process.exit(0); // fail-open: a nudge must never wedge a tool call by crashing
  }
})();
