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

// Paths may contain a slash or a later dash, but must not look like an option.
const PATH_SAFE = /^[A-Za-z0-9._\/][A-Za-z0-9._\/-]*$/;
// Branch, runner, endpoint, and model tokens must start with an alphanumeric.
const BRANCH_SAFE = /^[A-Za-z0-9][A-Za-z0-9._\/-]*$/;
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._\/-]*$/;

function allowToken(label, value, re) {
  if (value == null || value === '') return '';
  if (typeof value !== 'string' || !re.test(value)) throw new Error(`unsafe ${label}`);
  return value;
}

function branchExists(repo, name) {
  const r = cp.spawnSync('git', ['-C', repo, 'show-ref', '--verify', '--quiet', `refs/heads/${name}`]);
  return r.status === 0;
}

function pickBranch(repo, requested, role) {
  let base = requested || `feat/${role || 'impl'}-dispatch`;
  if (!BRANCH_SAFE.test(base)) throw new Error(`unsafe branch name: ${base}`);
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
    if (typeof promptFile !== 'string' || !PATH_SAFE.test(promptFile)) throw new Error('unsafe prompt file path');
    args.push('--prompt-file', promptFile);
  }
  const runner = allowToken('runner', r.runner, TOKEN);
  const endpoint = allowToken('endpoint', r.endpoint, TOKEN);
  const model = allowToken('model', r.model, MODEL);
  if (runner) args.push('--runner', runner);
  if (endpoint) args.push('--endpoint', endpoint);
  // Operator ruling (fleet 01M9FH07YQ): no list-membership match on the endpoint name —
  // a local cc-shim route keeps --sandbox bwrap for any registered endpoint name.
  if ((runner === 'cc-shim' || runner === 'local') && r.local === true && endpoint) args.push('--sandbox', 'bwrap');
  if (model) args.push('--model', model);
  return { command: args.join(' '), warnings };
}

const FLAGS = new Set(['--json', '--prompt-file', '--branch', '--repo-dir']);

function main(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    if (!FLAGS.has(flag) || i + 1 >= argv.length) {
      process.stderr.write(`dispatch-command: bad argument ${flag}\n`);
      return 2;
    }
    o[flag.slice(2)] = argv[i + 1];
  }
  if (!o.json) { process.stderr.write('dispatch-command: missing --json\n'); return 2; }
  const out = build({ json: o.json, promptFile: o['prompt-file'], branch: o.branch, repoDir: o['repo-dir'] });
  for (const w of out.warnings) process.stderr.write(`warning: ${w}\n`);
  process.stdout.write(out.command + '\n');
  return 0;
}

module.exports = { build, pickBranch, main };
if (require.main === module) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (e) { process.stderr.write(`${e.message}\n`); process.exitCode = 2; }
}
