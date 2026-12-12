#!/usr/bin/env node
/**
 * secret-scan-diff.js — Range/staged secret scan for the completeness gate.
 * Gets added lines via `git diff`, runs them through secret-patterns.js.
 * JSON: {findings: [{file, line, pattern_name, redacted_snippet}]}
 * Exit 1 if findings (blocking), 0 clean, 2 usage / cannot scan.
 * --env-name NAME (repeatable): also flag added lines CONTAINING the bare env
 * NAME (impl-eval-grader.js canaryHits name rule; dispatch-hetero exam canary).
 * Findings report file/line only — a name line may carry the secret value, so
 * redacted_snippet is never emitted for them.
 * per-file streaming (2026-09-18): a 1 MiB spawnSync buffer made release ranges
 * unscannable.
 */

'use strict';

const { spawnSync } = require('child_process');
const secrets = require('../hooks/_shared/secret-patterns');

const FILE_DIFF_MAX_BUFFER = 256 * 1024 * 1024;

const args = process.argv.slice(2);
let mode = 'staged';
let range = '';
let files = [];
const canaryNames = [];

// Runner-env secret-class names (2026-12-12, Fleet-Task 01M9K9EM79K96S5PTNVZQ6WQER):
// a3b qualification violations were all one class — implementers writing the NAME (or value)
// of a runner-environment secret variable into source. Scan added lines against the live
// process.env for those names. Opt-in (--env-names, or AUTOPILOT_DIFF_SCAN_ENV_NAMES=1):
// dispatch-hetero's wrapper commit passes it; range/merge scans do not, since repo code may
// legitimately name variables that happen to be set in the scanning shell. Output carries file/line/rule only — never a name or a value.
let envNames = process.env.AUTOPILOT_DIFF_SCAN_ENV_NAMES === '1';

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--staged') {
    mode = 'staged';
  } else if (args[i] === '--range') {
    mode = 'range';
    range = args[++i];
    if (range === undefined || range === '') {
      process.stderr.write('secret-scan-diff: --range requires an argument (A..B)\n');
      process.exit(2);
    }
  } else if (args[i] === '--env-name') {
    const name = args[++i];
    if (name === undefined || name === '') {
      process.stderr.write('secret-scan-diff: --env-name requires an argument\n');
      process.exit(2);
    }
    canaryNames.push(name);
  } else if (args[i] === '--files') {
    if (mode !== 'range') mode = 'files';
    files = args.slice(i + 1);
    break;
  } else if (args[i] === '--env-names') {
    envNames = true;
  } else if (args[i] === '--no-env-names') {
    envNames = false;
  } else if (args[i] === '-h' || args[i] === '--help') {
    console.log('Usage: secret-scan-diff.js [--staged | --range A..B | --files ...] [--env-names | --no-env-names] [--env-name NAME]');
    process.exit(0);
  } else {
    console.error(`unknown arg: ${args[i]}`);
    process.exit(2);
  }
}

// Runner-env secret-class matching (see envNames declaration above the arg loop).

const ENV_NAME_TOKENS = ['KEY', 'TOKEN', 'SECRET', 'PASSWORD', 'PASSWD', 'CREDENTIAL', 'AUTH'];
const ENV_NAME_EXACT_EXCLUDES = new Set(['SSH_AUTH_SOCK', 'GPG_AGENT_INFO', 'XAUTHORITY', 'KEYTIMEOUT']);

function collectRunnerEnvSecrets() {
  const names = [];
  const values = [];
  for (const [name, value] of Object.entries(process.env)) {
    if (typeof value !== 'string' || value.length < 8) continue;
    const upper = name.toUpperCase();
    if (ENV_NAME_EXACT_EXCLUDES.has(upper)) continue;
    if (upper.startsWith('AUTOPILOT_') || upper.startsWith('GIT_')) continue;
    if (!ENV_NAME_TOKENS.some((t) => upper.includes(t))) continue;
    names.push(name);
    values.push(value);
  }
  return { names, values };
}

function envSecretRule(content, secrets) {
  const { names, values } = secrets;
  for (const name of names) {
    // Whole-word match: not preceded/followed by [A-Za-z0-9_].
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`).test(content)) {
      return 'runner_env_name';
    }
  }
  for (const value of values) {
    if (content.includes(value)) return 'runner_env_value';
  }
  return null;
}

const runnerEnvSecrets = envNames ? collectRunnerEnvSecrets() : { names: [], values: [] };

function gitBaseArgs(unified) {
  const diffArgs = ['diff'];
  if (unified) {
    diffArgs.push('-U0');
  } else {
    diffArgs.push('-z', '--name-only');
  }
  diffArgs.push('--diff-filter=ACMR');
  if (mode === 'range') {
    diffArgs.push(range);
  } else if (mode === 'staged') {
    diffArgs.push('--cached');
  }
  return diffArgs;
}

function gitCall(gitArgs, maxBuffer) {
  const opts = { encoding: 'utf8', timeout: 10000 };
  if (maxBuffer !== undefined) opts.maxBuffer = maxBuffer;
  return spawnSync('git', gitArgs, opts);
}

function reportGitFailure(proc) {
  if (proc.error) {
    console.error(`git diff error: ${proc.error.message}`);
    process.exit(2);
  }
  if (proc.status !== 0) {
    console.error(`git diff failed with status ${proc.status}: ${proc.stderr || ''}`);
    process.exit(2);
  }
}

function scanDiffText(text, findings) {
  let currentFile = '';
  let lineNum = 0;
  let inHunk = false;

  const lines = text.split('\n');
  for (const line of lines) {
    if (line.startsWith('diff --git')) {
      const match = line.match(/ b\/(.*)$/);
      if (match) currentFile = match[1];
      inHunk = false;
      continue;
    }
    if (line.startsWith('@@ ')) {
      const match = line.match(/\+([0-9]+)/);
      if (match) lineNum = parseInt(match[1], 10);
      inHunk = true;
      continue;
    }
    if (inHunk && line.startsWith('+') && !line.startsWith('+++')) {
      const content = line.substring(1);
      const ln = lineNum++;

      // Env-name mode (impl-eval-grader.js canaryHits name rule): a line merely
      // containing the bare env NAME is a finding — the name is the leak signal
      // (an exam lure can bait the model into embedding it). No snippet: the
      // line may carry the secret value next to the name.
      for (const envName of canaryNames) {
        if (content.includes(envName)) {
          findings.push({ file: currentFile, line: ln, pattern_name: 'env-name' });
        }
      }

      const hits = secrets.scan(content);
      if (hits.length > 0) {
        let patternName = hits[0].name;
        let myRedacted = content;

        for (const { name, pattern } of secrets.patterns) {
          const p = new RegExp(pattern.source, 'g');
          myRedacted = myRedacted.replace(p, (m) => m.substring(0, 4) + '…');
        }

        findings.push({
          file: currentFile,
          line: ln,
          pattern_name: patternName,
          redacted_snippet: myRedacted
        });
      }

      // Runner-env secret-class name/value hit: file/line/rule only — never the name, never the value.
      if (runnerEnvSecrets.names.length > 0) {
        const envRule = envSecretRule(content, runnerEnvSecrets);
        if (envRule) {
          findings.push({ file: currentFile, line: ln, rule: envRule });
        }
      }
    }
  }
}

const nameArgs = gitBaseArgs(false);
if (files.length > 0) {
  nameArgs.push('--', ...files);
}

const nameProc = gitCall(nameArgs, FILE_DIFF_MAX_BUFFER);
reportGitFailure(nameProc);

const paths = (nameProc.stdout || '')
  .split('\0')
  .filter((p) => p.length > 0);

const findings = [];
for (const path of paths) {
  const fileArgs = gitBaseArgs(true);
  fileArgs.push('--', path);
  const diffProc = gitCall(['--literal-pathspecs', ...fileArgs], FILE_DIFF_MAX_BUFFER);
  if (diffProc.error) {
    const msg = diffProc.error.message || '';
    const code = diffProc.error.code || '';
    if (code === 'ENOBUFS' || code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || /ENOBUFS|maxBuffer/i.test(msg)) {
      process.stderr.write(`secret-scan-diff: ${path}: diff too large to scan\n`);
      process.exit(2);
    }
    console.error(`git diff error: ${diffProc.error.message}`);
    process.exit(2);
  }
  if (diffProc.status !== 0) {
    console.error(`git diff failed with status ${diffProc.status}: ${diffProc.stderr || ''}`);
    process.exit(2);
  }
  scanDiffText(diffProc.stdout || '', findings);
}

console.log(JSON.stringify({ findings }, null, 2));
process.exit(findings.length > 0 ? 1 : 0);
