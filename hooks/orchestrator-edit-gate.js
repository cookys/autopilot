#!/usr/bin/env node
/**
 * orchestrator-edit-gate — PreToolUse Edit|Write|NotebookEdit (opt-in,
 * default-off; v2.32.27)
 *
 * A1 of the depth-0 economics plan: in /l4 /l5 /l6 sessions (marker set by
 * scripts/session-mode.js at level entry), depth-0 editing product files is a
 * protocol violation — deny (block mode) or warn (default) and redirect to
 * dispatch. Born of the 2026-07-14 transcript study: nominal /l5 sessions did
 * 48–54 inline depth-0 Edits, stuffing work products into the longest-lived,
 * most-reread context ("pure orchestration" existed only in prose).
 *
 * Identity: payload `agent_id` PRESENCE = subagent (SPIKE-1, CC 2.1.208) —
 * foremen/workers pass; depth-0 doesn't. Territory: realpath containment in
 * marker.repo_root, or a `.autopilot-worktree` marker above the target
 * (worktrees are WORKER territory — gated for depth-0, WHERE-not-WHO).
 * Exception (01M9ZJR3RAX0SF567MGW9FM3WD): a subagent dispatched with `Role: executor`
 * is read-only by its brief ("Do not modify repository files.") and is gated like
 * depth-0 on every path in the marker repo (the depth-0 allowlist does not apply to
 * it). The Role is resolved from the first user line of the subagent's own transcript
 * (<session>/subagents/agent-<id>.jsonl, the layout subagent-budget.js reads; agent_id
 * alone only says "subagent"); an unresolvable Role keeps the pass (fail-open).
 * The repo's main checkout counts as repo territory even when the marker's repo_root is a linked
 * worktree (BL-0005). Explicit release: --solo re-entry, mode off, or hooks.orchestrator-edit-gate=false.
 * Allowlist: docs/projects/, docs/plans/, .claude/, .autopilot/.
 *
 * Modes (env AUTOPILOT_ORCH_EDIT_GATE_MODE or ~/.autopilot/config.json
 * orchestrator_edit_gate.mode): warn (default) | block | off.
 * Declared limits: Bash-mediated writes are NOT caught (write-regex rejected
 * 3-for-3 by the design panel); backstop is the E1 post-hoc manifest gate
 * (BACKLOG). Enable: {"hooks":{"orchestrator-edit-gate":true}} or
 * AUTOPILOT_HOOK_ORCHESTRATOR_EDIT_GATE=1. Fail-open: any error ⇒ exit 0.
 */

'use strict';
require('./_shared/hook-log.js').armStats('orchestrator-edit-gate', module);

const fs = require('fs');
const os = require('os');
const { configPath } = require('../scripts/lib/config-path.js');
const path = require('path');
const { isEnabled } = require('./_shared/opt-in');
const { decide, isAllowlisted } = require('./orchestrator-edit-gate-lib.js');
const { readMarker } = require('../scripts/session-mode.js');
const { gateHint } = require('./lib/gate-hint.js');
const { mainCheckout } = require('../scripts/resolve-repo-placement.js');
// Executor identity (01M9ZJR3RAX0SF567MGW9FM3WD): the session's subagents dir and the
// content-text normaliser are the ones subagent-budget.js already reads in production.
const { resolveDir, contentText } = require('./subagent-budget.js');

function gateMode() {
  const env = process.env.AUTOPILOT_ORCH_EDIT_GATE_MODE;
  if (env === 'block' || env === 'warn' || env === 'off') return env;
  try {
    const cfg = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
    const m = cfg && cfg.orchestrator_edit_gate && cfg.orchestrator_edit_gate.mode;
    if (m === 'block' || m === 'warn' || m === 'off') return m;
  } catch { /* defaults */ }
  return 'warn';
}

function targetPath(payload) {
  const ti = payload.tool_input || {};
  return ti.file_path || ti.notebook_path || null;
}

// Realpath of the deepest EXISTING ancestor (the file itself may not exist yet
// for Write) — symlink-safe containment without requiring the target to exist.
function resolveReal(p) {
  let cur = path.resolve(p);
  const tail = [];
  for (;;) {
    try { return path.join(fs.realpathSync(cur), ...tail.reverse()); } catch { /* keep walking up */ }
    const parent = path.dirname(cur);
    if (parent === cur) return path.resolve(p);
    tail.push(path.basename(cur));
    cur = parent;
  }
}

function contains(root, target) {
  const rel = path.relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function hasWorktreeMarkerAbove(target) {
  let cur = path.dirname(target);
  for (let i = 0; i < 40; i++) {
    try { fs.accessSync(path.join(cur, '.autopilot-worktree')); return true; } catch { /* not here */ }
    const parent = path.dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
  return false;
}

function inMarkedNestedWorktree(repoRoot, target) {
  const parts = path.relative(path.join(repoRoot, '.claude', 'worktrees'), target).split(path.sep);
  if (parts.length < 2 || parts[0] === '' || parts[0] === '..' || path.isAbsolute(parts[0])) return false;
  try { fs.accessSync(path.join(repoRoot, '.claude', 'worktrees', parts[0], '.autopilot-worktree')); return true; } catch { return false; }
}

// ── executor identity (01M9ZJR3RAX0SF567MGW9FM3WD) ─────────────────────────────────────────
// The payload's agent_id marks a subagent, never its dispatch Role (SPIKE-1: agent_id/
// agent_type are the only identity fields the harness sends). The Role is a line of the
// dispatch brief, and the brief is the first line (type 'user', message.content) of the
// subagent's OWN transcript — <session>/subagents/agent-<agent_id>.jsonl, the layout
// resolveDir/firstUserMessage read. Live-verified on CC 2.1.340 (2026-12-17): that line
// carries agentId + the brief and exists before the subagent's first tool call, so it is
// present whenever this hook fires for that subagent. The Role scan mirrors
// dispatch-model-guard's briefRole (first 12 lines, same line shape) so the dispatch gate
// and this hook parse the same Role. Any miss returns '' and the subagent keeps today's
// pass — fail-open, like every other read in this hook.
const ROLE_LINE_RE = /(?:^|\|)\s*Role:\s*([A-Za-z][\w-]*)/i;
const ROLE_SCAN_LINES = 12;
const BRIEF_HEAD_BYTES = 512 * 1024; // a brief is a few KB; a head longer than this cannot be parsed and fails open

function firstJsonlLine(file) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return null; }
  try {
    const buf = Buffer.alloc(BRIEF_HEAD_BYTES);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    if (n <= 0) return null;
    const text = buf.toString('utf8', 0, n);
    const nl = text.indexOf('\n');
    return nl === -1 ? text : text.slice(0, nl);
  } catch { return null; }
  finally { try { fs.closeSync(fd); } catch { /* already gone */ } }
}

// 'executor' when the subagent named by payload.agent_id was dispatched with `Role: executor`;
// '' otherwise (also when the transcript cannot be located or parsed — fail-open pass).
function subagentBriefRole(payload) {
  const agentId = typeof payload.agent_id === 'string' ? payload.agent_id.trim() : '';
  if (!agentId) return '';
  let dir;
  try { dir = resolveDir(payload); } catch { return ''; }
  if (!dir) return '';
  const line = firstJsonlLine(path.join(dir, `agent-${agentId}.jsonl`));
  if (line === null || !line.trim()) return '';
  let rec;
  try { rec = JSON.parse(line); } catch { return ''; }
  if (!rec || rec.type !== 'user' || !rec.message) return '';
  const brief = contentText(rec.message.content);
  if (!brief) return '';
  for (const l of brief.split(/\r?\n/).slice(0, ROLE_SCAN_LINES)) {
    const m = ROLE_LINE_RE.exec(l);
    if (m) return m[1].toLowerCase();
  }
  return '';
}

(function main() {
  let exitCode = 0;
  try {
    if (!isEnabled('orchestrator-edit-gate')) process.exit(0);
    const mode = gateMode();
    if (mode === 'off') process.exit(0);

    let payload = {};
    // fd 0, not '/dev/stdin' (ENXIO under piped spawns, #6305).
    try { payload = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { process.exit(0); }

    const marker = readMarker(); // null when absent/expired/corrupt — fail-open
    if (!marker) process.exit(0);

    const rawTarget = targetPath(payload);
    if (!rawTarget) process.exit(0);
    const target = resolveReal(rawTarget);
    const repoRoot = resolveReal(marker.repo_root);
    let mainRoot = null;
    // A marked rail worktree under <repo>/.claude/worktrees/ is a dispatch worktree, not the repo
    // (the .claude/ allowlist would otherwise let depth-0 edit it). Unmarked ones stay repo paths.
    const inMarkerRoot = contains(repoRoot, target) && !inMarkedNestedWorktree(repoRoot, target);
    // BL-0005: once the marker follows the session into a linked worktree, the repo's main checkout
    // is still product territory (owner ruling 2026-10-17). Same rules as the marker root; marked
    // dispatch worktrees nested under it stay worker territory. Fail-open: unresolvable ⇒ not in it.
    let inMainCheckout = false;
    if (!inMarkerRoot) {
      try {
        const main = mainCheckout(repoRoot);
        if (main) {
          const mainReal = resolveReal(main);
          inMainCheckout = contains(mainReal, target) && !inMarkedNestedWorktree(mainReal, target);
          if (inMainCheckout) mainRoot = mainReal;
        }
      } catch { /* fail-open */ }
    }
    const inRepoRoot = inMarkerRoot || inMainCheckout;

    const isSubagent = Boolean(payload.agent_id); // SPIKE-1 identity
    // Only a subagent can be an executor; the brief read is skipped for depth-0 fires.
    const isExecutor = isSubagent && subagentBriefRole(payload) === 'executor';
    const d = decide({
      markerLevel: marker.level,
      isSubagent,
      isExecutor,
      inRepoRoot,
      inDispatchWorktree: !inRepoRoot && hasWorktreeMarkerAbove(target),
      allowlisted: inRepoRoot && isAllowlisted(path.relative(inMainCheckout ? mainRoot : repoRoot, target), inMainCheckout ? mainRoot : repoRoot),
    });

    if (d.action === 'gate') {
      if (mode === 'block') {
        const hint = isExecutor
          ? 'executor 派工禁止修改 repo 檔案：把需要的改動寫進最終回報交回派工方（確需改檔請改用可寫入的角色或 dispatch-hetero）'
          : '改派 dispatch（dispatch-hetero.sh / Agent tool）去改；要 depth-0 親自動手才用 --solo 進場';
        const text = `${d.reason}\n` + gateHint(hint, 'hooks/README.md') + '\n';
        process.stderr.write(text);
        exitCode = 2; // PreToolUse exit 2 ⇒ deny the tool call
      } else {
        const text = `[orchestrator-edit-gate warn] ${d.reason}\n`;
        process.stderr.write(text);
        process.stdout.write(`${JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            additionalContext: `[orchestrator-edit-gate warn] ${d.reason}`,
          },
        })}\n`);
      }
    }
  } catch (e) {
    try { process.stderr.write(`orchestrator-edit-gate error (fail-open): ${e.message}\n`); } catch { /* ignore */ }
    exitCode = 0;
  }
  process.exit(exitCode);
})();
