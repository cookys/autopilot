#!/usr/bin/env node
'use strict';
// dispatch-command.js - turn a resolve-dispatch JSON into the canonical dispatch-hetero.sh command line, so the
// three manual pre-steps stop being manual (fleet 01M99NQP8Z2JJ1959P3G58A98J):
//   1. --no-campaign: always present (ordinary backlog work; Mission enforce refuses a dispatch without it or a sealed campaign).
//   2. branch: the dispatcher creates its own branch. A requested name that already exists locally gets a unique suffix.
//   3. lane: a brief with no Lane header is judged private. Warn when neither the brief nor the repo origin
//      (autopilot / fleet only) gives a lane. The gate itself is untouched.
// Usage: dispatch-command.js --json '<resolve json>' --prompt-file F [--branch NAME] [--repo-dir D]
const fs = require('node:fs');
const cp = require('node:child_process');
const { laneFromPromptFile, laneFromRepo } = require('./data-class-policy.js');

const SAFE = /^[A-Za-z0-9._\/-]+$/;

function branchExists(repo, name) {
  const r = cp.spawnSync('git', ['-C', repo, 'show-ref', '--verify', '--quiet', `refs/heads/${name}`]);
  return r.status === 0;
}

function pickBranch(repo, requested, role) {
  let base = requested || `feat/${role || 'impl'}-dispatch`;
  if (!SAFE.test(base)) throw new Error(`unsafe branch name: ${base}`);
  if (!branchExists(repo, base)) return base;
  const suffix = Date.now().toString(36);
  let n = `${base}-${suffix}`;
  for (let i = 2; branchExists(repo, n); i++) n = `${base}-${suffix}${i}`;
  return n;
}

function build({ json, promptFile, branch, repoDir }) {
  const r = JSON.parse(json);
  const repo = repoDir || process.cwd();
  const warnings = [];
  const lane = (promptFile ? laneFromPromptFile(promptFile) : '') || laneFromRepo(repo);
  if (!lane) warnings.push('no Lane header in the brief and the repo origin is not autopilot/fleet: the lane gate will treat this dispatch as private');
  const args = ['scripts/dispatch-hetero.sh', '--branch', pickBranch(repo, branch, r.role), '--no-campaign'];
  if (promptFile) {
    if (!SAFE.test(promptFile)) throw new Error('unsafe prompt file path');
    args.push('--prompt-file', promptFile);
  }
  if (r.runner && /^[A-Za-z0-9._-]+$/.test(r.runner)) args.push('--runner', r.runner);
  if (r.endpoint && /^[A-Za-z0-9._-]+$/.test(r.endpoint)) args.push('--endpoint', r.endpoint);
  // Operator ruling (fleet 01M9FH07YQ): no list-membership match on the endpoint name —
  // a local cc-shim route keeps --sandbox bwrap for any registered endpoint name; the
  // token check below mirrors the --endpoint push above.
  const ep = String(r.endpoint || '');
  if (r.runner === 'cc-shim' && r.local === true && /^[A-Za-z0-9._-]+$/.test(ep)) {
    args.push('--sandbox', 'bwrap');
  }
  if (r.model && /^[A-Za-z0-9._\/-]+$/.test(r.model)) args.push('--model', r.model);
  return { command: args.join(' '), warnings };
}

function main(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i += 2) o[argv[i].replace(/^--/, '')] = argv[i + 1];
  if (!o.json) { process.stderr.write('dispatch-command: missing --json\n'); return 2; }
  const out = build({ json: o.json, promptFile: o['prompt-file'], branch: o.branch, repoDir: o['repo-dir'] });
  for (const w of out.warnings) process.stderr.write(`warning: ${w}\n`);
  process.stdout.write(out.command + '\n');
  return 0;
}

module.exports = { build, pickBranch };
if (require.main === module) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (e) { process.stderr.write(`${e.message}\n`); process.exitCode = 2; }
}
