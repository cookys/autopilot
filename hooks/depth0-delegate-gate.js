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
 *   - rm-var-target (2c): DENY a recursive rm whose target word expands at run time ($VAR, ${VAR},
 *            $(…), backtick); literal targets, non-recursive rm and quoted data pass. Knob:
 *            depth0_delegate_gate.rm_var_target or env AUTOPILOT_BASH_GUARD_RMVAR_MODE =
 *            off|warn|deny (default deny). Runs at every depth, subagents included.
 *   - subagent-rm-outside-scratch (2d): DENY (subagents only: non-empty payload.agent_id) a
 *            recursive rm whose literal target resolves outside the session scratchpad
 *            (<tmp-root>/claude-<uid>/<project>/<session_id>/, tmp-root = CLAUDE_CODE_TMPDIR ||
 *            TMPDIR || system temp dir). Knob: depth0_delegate_gate.subagent_rm or env
 *            AUTOPILOT_BASH_GUARD_SUBAGENT_RM_MODE = off|warn|deny (default deny; garbage ⇒ deny).
 *   - rm-shared-dir (2e): WARN (every session, main or subagent) a recursive rm whose literal
 *            non-glob target exists outside the session scratchpad and is a group/world-writable
 *            directory (mode & 0o022) or owned by another uid. Knob: depth0_delegate_gate.shared_rm
 *            or env AUTOPILOT_BASH_GUARD_SHARED_RM_MODE = off|warn|deny (default warn; garbage ⇒
 *            warn). Rule 2d's deny wins when both apply.
 *   - rm-wrapped (2g): DENY `rm` wrapped in `sh -c` / `bash -c` / `zsh -c` (including standalone
 *            `rm` prose inside a heredoc inside `-c`), in an executed heredoc (`bash <<EOF`,
 *            `cat > f <<EOF && bash f`), in a `for`/`while` loop, or via `xargs rm` / `find -exec rm` /
 *            `find -delete`. Rule: "To delete files, use one standalone rm command whose targets are
 *            literal paths under the scratchpad or $TMPDIR. Never put rm inside sh -c / bash -c /
 *            zsh -c, a heredoc, or a for/while loop. Write briefs and other text files with the Write
 *            tool, not a heredoc inside bash -c." Knob: depth0_delegate_gate.rm_wrapped or env
 *            AUTOPILOT_BASH_GUARD_RM_WRAPPED_MODE = off|warn|deny (default deny; garbage ⇒ deny).
 *            Runs at every depth, subagents included.
 *
 * Removed on 2026-12-23 (PM ruling: keep only evidenced rules): the depth-0 read-burst counter
 * (and its state file, lock and block mode), the foreground-wait advisory, and the zsh rules
 * (zsh-only-syntax, zsh-expansion and the bash-rewrite auto-rewrite) — hence the Bash-only matcher.
 * Each remaining rule carries its own knob; there is no gate-level mode any more. Fail-open:
 * any internal error ⇒ exit 0.
 */
'use strict';
const fs = require('fs');
const { configPath } = require('../scripts/lib/config-path.js');
const { gateHint } = require('./lib/gate-hint.js');
const { record, callFields } = require('./_shared/hook-log');
const { dedupe } = require('./_shared/hook-output.js');
// Set where the payload is parsed so record sites (including ones not edited at the call) keep tool/recipient.
let hookLogPayload = null;
// Bash-launch hazards (BL-0019): recursive rm guards, secret-print.
const {
  detectRecursiveRmVar, detectSubagentRmOutsideScratch, detectRmSharedDir,
  detectSecretPrint, detectWrappedRm,
} = require('../scripts/lib/bash-launch-rules.js');

if (require.main === module) require('./_shared/seat-cap.js').capSelf(__filename);
require('./_shared/hook-log.js').armStats('depth0-delegate-gate', module);

function loadConfig() {
  const cfg = {
    rmVarMode: 'deny',
    subagentRmMode: 'deny',
    sharedRmMode: 'warn',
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
        if (['off', 'warn', 'deny'].includes(g.subagent_rm)) cfg.subagentRmMode = g.subagent_rm;
        if (['off', 'warn', 'deny'].includes(g.shared_rm)) cfg.sharedRmMode = g.shared_rm;
        if (['off', 'warn', 'deny'].includes(g.rm_wrapped)) cfg.rmWrappedMode = g.rm_wrapped;
        if (['block', 'warn', 'off'].includes(g.secret_print)) cfg.secretMode = g.secret_print;
      }
    }
  } catch { /* defaults */ }
  // Env wins over config; unset/empty leaves config alone, a garbage value maps to the rule's safe default.
  const envRv = process.env.AUTOPILOT_BASH_GUARD_RMVAR_MODE;
  if (envRv !== undefined && envRv !== '') cfg.rmVarMode = ['off', 'warn', 'deny'].includes(envRv) ? envRv : 'deny';
  const envSr = process.env.AUTOPILOT_BASH_GUARD_SUBAGENT_RM_MODE;
  if (envSr !== undefined && envSr !== '') cfg.subagentRmMode = ['off', 'warn', 'deny'].includes(envSr) ? envSr : 'deny';
  const envSh = process.env.AUTOPILOT_BASH_GUARD_SHARED_RM_MODE;
  if (envSh !== undefined && envSh !== '') cfg.sharedRmMode = ['off', 'warn', 'deny'].includes(envSh) ? envSh : 'warn';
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

(function main() {
  try {
    const cfg = loadConfig();

    let raw = '';
    try { raw = fs.readFileSync(0, 'utf8'); } catch { raw = ''; }
    let payload = {};
    try { payload = raw.trim() ? JSON.parse(raw) : {}; } catch { process.exit(0); }
    hookLogPayload = payload;
    if (!payload || typeof payload !== 'object') process.exit(0);
    if (payload.tool_name !== 'Bash' || !payload.tool_input || typeof payload.tool_input.command !== 'string') process.exit(0);
    const cmd = payload.tool_input.command;
    const launchWarns = [];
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
    if (launchWarns.length) {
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
    process.exit(0);
  } catch {
    process.exit(0); // fail-open: a nudge must never wedge a tool call by crashing
  }
})();
