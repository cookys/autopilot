#!/usr/bin/env node
/**
 * branch-protection — PreToolUse/Bash
 * Blocks force push and direct commits on protected branches.
 *
 * Ship A C1 fix: anchored whole-ref match (not substring).
 * Default protected: main, master only.
 * Override: env AUTOPILOT_PROTECTED_BRANCHES (settings.json `env` block works; there is no `autopilot.protectedBranches` setting).
 */

'use strict';
require('./_shared/hook-log.js').armStats('branch-protection', module);

const fs = require('fs');
const { spawnSync } = require('child_process');
const { isEnabled } = require('./_shared/opt-in');

if (!isEnabled('branch-protection')) process.exit(0);

const { gateHint } = require('./lib/gate-hint.js');

const DEFAULT_PROTECTED = /^(main|master)$/;

function getProtectedRegex() {
  // Priority: env var > default
  const envVal = process.env.AUTOPILOT_PROTECTED_BRANCHES;
  if (envVal) {
    return new RegExp(`^(${envVal})$`);
  }
  return DEFAULT_PROTECTED;
}

function getCurrentBranch() {
  const r = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
    timeout: 5000,
    encoding: 'utf8',
  });
  return (r.stdout || '').trim();
}

try {
  // Read fd 0 directly — opening the '/dev/stdin' PATH throws ENXIO in the
  // Bun-spawned hook environment (verified 2.1.186), but fd 0 carries the payload.
  // Same fallback chain as failure-escalation.js. #6305.
  let raw;
  try { raw = fs.readFileSync(0, 'utf8'); }
  catch { raw = fs.readFileSync('/dev/stdin', 'utf8'); }
  const input = JSON.parse(raw);
  const toolInput = input.tool_input || {};
  const command = String(toolInput.command || '');

  // Only check git commands
  if (!/\bgit\b/.test(command)) process.exit(0);

  const protectedRegex = getProtectedRegex();
  const branch = getCurrentBranch();

  if (!protectedRegex.test(branch)) {
    // Not on a protected branch — also check push targets
    const pushMatch = command.match(/\bgit\s+push\b.*?\s+([\w./-]+)\s+([\w./-]+)/);
    if (pushMatch) {
      const targetBranch = pushMatch[2];
      if (protectedRegex.test(targetBranch) && /--force\b|-f\b|--force-with-lease\b/.test(command)) {
        process.stderr.write(
          `BLOCKED: Force push to protected branch '${targetBranch}' is not allowed.\n` +
          `Create a feature branch: git checkout -b feature/your-change and push that branch instead.\n` +
          gateHint('改在 feature 分支上改完再推；保護分支不接受 force-push', 'CLAUDE.md') + '\n'
        );
        process.exit(2);
      }
    }
    process.exit(0);
  }

  // On a protected branch — check for dangerous operations
  const isCommit = /\bgit\s+commit\b/.test(command) && !/--amend\s+--no-edit/.test(command);
  const isForcePush = /\bgit\s+push\b/.test(command) && /--force\b|-f\b|--force-with-lease\b/.test(command);

  if (isForcePush) {
    process.stderr.write(
      `BLOCKED: Force push on protected branch '${branch}' is not allowed.\n` +
      `Create a feature branch: git checkout -b feature/your-change\n` +
      gateHint('改在 feature 分支上改完再推；保護分支不接受 force-push', 'CLAUDE.md') + '\n'
    );
    process.exit(2);
  }

  if (isCommit) {
    process.stderr.write(
      `BLOCKED: Direct commit on protected branch '${branch}' is not allowed.\n` +
      `Create a feature branch: git checkout -b feature/your-change\n` +
      gateHint('改在 feature 分支上改完再 commit；保護分支不接受直接 commit', 'CLAUDE.md') + '\n'
    );
    process.exit(2);
  }

  // Warn on other mutations (merge, rebase, reset, cherry-pick)
  if (/\bgit\s+(merge|rebase|reset|cherry-pick|revert)\b/.test(command)) {
    const text = `WARNING: Mutation on protected branch '${branch}'. Proceed with caution.\n`;
    process.stderr.write(text);
    process.stdout.write(`${JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: text.replace(/\n$/, ''),
      },
    })}\n`);
  }

  process.exit(0);
} catch (e) {
  process.stderr.write(`branch-protection error: ${e.message}\n`);
  process.exit(0);
}
