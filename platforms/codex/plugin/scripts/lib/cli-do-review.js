'use strict';

// cli-do-review — the thin unified entry points `autopilot do` and `autopilot review`
// (Fleet-Task 01MAQ031YN7KN6CV80WHQQY7DN). They wrap the existing dispatch rails —
// scripts/dispatch-hetero.sh and scripts/dispatch-review.sh — without reimplementing
// any dispatch or review logic: argument mapping, the rail's one-JSON-line stdout
// contract turned into a few readable `field:` lines, and a stable exit code.
//
// Exit codes (`do`):      0 committed; 75 lane_busy; 1 no parseable result / rail rc 0
//                         without a commit; the rail's own non-zero code otherwise; 2 usage.
// Exit codes (`review`):  0 SHIP-AS-IS; 3 a verdict that asks for changes; 2 usage /
//                         nothing to review / no base ref; the rail's non-zero code when
//                         no verdict was parsed, else 1.
// `--json` prints only the rail's result object; the exit rules are unchanged.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const PACKAGE_ROOT = path.resolve(__dirname, '..', '..');

// Test seams registered in scripts/lib/config-keys.json: a run points the wrapper at
// a fake rail instead of the real one. Relative values resolve against the package root.
function railPath(envValue, defaultRelative) {
  if (!envValue) return path.join(PACKAGE_ROOT, defaultRelative);
  return path.isAbsolute(envValue) ? envValue : path.join(PACKAGE_ROOT, envValue);
}

// Parse wrapper args up to `--`. Everything after `--` is passed through verbatim;
// an unknown option before `--` is a usage error that names the option.
function parseArgs(rawArgs, valuedFlags, { firstPositional }) {
  const out = {
    positional: [],
    passthrough: [],
    json: false,
    help: false,
    branch: null, base: null, task: null, runner: null, model: null,
    writeOnly: null, spec: null, timeout: null,
  };
  const valued = {};
  for (const [flag, key] of Object.entries(valuedFlags)) valued[flag] = key;
  let pass = false;
  let i = 0;
  while (i < rawArgs.length) {
    const arg = rawArgs[i];
    if (pass) {
      out.passthrough.push(arg);
      i += 1;
      continue;
    }
    if (arg === '--') {
      pass = true;
      i += 1;
      continue;
    }
    if (arg === '-h' || arg === '--help') {
      out.help = true;
      i += 1;
      continue;
    }
    if (arg === '--json') {
      out.json = true;
      i += 1;
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(valued, arg)) {
      const value = rawArgs[i + 1];
      if (value === undefined) return { error: `${arg} requires a value` };
      out[valued[arg]] = value;
      i += 2;
      continue;
    }
    if (arg.startsWith('-')) return { error: `unknown option: ${arg}` };
    if (out.positional.length && !firstPositional) {
      return { error: `unexpected extra argument: ${arg}` };
    }
    out.positional.push(arg);
    i += 1;
  }
  return out;
}

// The rails print one result JSON object on stdout (junk lines can precede it).
// Scan from the back and take the LAST line that parses to an object with a
// string `status`; a trailing partial line never masks a good earlier one.
function lastStatusJson(stdout) {
  const lines = String(stdout || '').split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === 'object' && !Array.isArray(obj) && typeof obj.status === 'string') {
        return obj;
      }
    } catch { /* not this line; keep scanning backwards */ }
  }
  return null;
}

function display(value) {
  if (value === null || value === undefined || value === '') return '-';
  return String(value);
}

// `error:` shows the first line only, capped at 300 chars.
function firstLine(value, max = 300) {
  if (value === null || value === undefined || value === '') return '-';
  const line = String(value).split('\n', 1)[0];
  return line.length > max ? line.slice(0, max) : line;
}

function shortSha(sha) {
  return String(sha || '').slice(0, 12);
}

// ---- autopilot do ----

function doHelp(io) {
  io.stdout.write(`Usage:
  autopilot do <task-file> [--branch <name>] [--base <sha>] [--task <id>]
               [--runner <r>] [--model <m>] [--write-only <reason>] [--json]
               [-- <args passed to the rail verbatim>]

  Thin wrapper around scripts/dispatch-hetero.sh --prompt-file <task-file>.
  --task becomes --fleet-task; --write-only becomes --no-verify-tip plus
  --no-verify-reason. With no --branch, lane/<task-file basename without
  extension> is used. --runner and --model are passed only when given.

  Exit codes: 0 committed; 75 lane_busy (wait for the running dispatch);
  1 no result JSON / rail rc 0 without a commit; the rail's own non-zero
  code otherwise; 2 usage error. Other arguments go after -- and are
  passed to the rail verbatim.
`);
}

function doNextHint(result, branch) {
  const status = result ? result.status : 'no_result';
  if (status === 'committed') {
    return `autopilot review ${result.branch || branch}`;
  }
  if (status === 'lane_busy') {
    return 'the same ticket or repo already has a dispatch running (its per-ticket lock is held); wait for it to finish, then send again';
  }
  if (status === 'no_result') {
    return 'the rail printed no result JSON; read its stderr above and the rail log it names';
  }
  return `see the error: field and the agent log (agent_log: ${display(result && result.agent_log)})`;
}

function runDo(rawArgs, io) {
  const parsed = parseArgs(rawArgs, {
    '--branch': 'branch',
    '--base': 'base',
    '--task': 'task',
    '--runner': 'runner',
    '--model': 'model',
    '--write-only': 'writeOnly',
  }, { firstPositional: true });
  if (parsed.error) {
    io.stderr.write(`ERROR: ${parsed.error}\nRun autopilot do --help for usage.\n`);
    return 2;
  }
  if (parsed.help) {
    doHelp(io);
    return 0;
  }
  const promptFile = parsed.positional[0];
  if (!promptFile) {
    io.stderr.write('ERROR: a task file is required: autopilot do <task-file>\n');
    return 2;
  }

  const branch = parsed.branch
    || `lane/${path.basename(promptFile).replace(/\.[^.]+$/, '')}`;
  const railArgs = ['--prompt-file', promptFile, '--branch', branch];
  if (parsed.base) railArgs.push('--base', parsed.base);
  if (parsed.task) railArgs.push('--fleet-task', parsed.task);
  if (parsed.runner) railArgs.push('--runner', parsed.runner);
  if (parsed.model) railArgs.push('--model', parsed.model);
  if (parsed.writeOnly) railArgs.push('--no-verify-tip', '--no-verify-reason', parsed.writeOnly);
  railArgs.push(...parsed.passthrough);

  const rail = railPath(io.env.AUTOPILOT_DO_RAIL, path.join('scripts', 'dispatch-hetero.sh'));
  const run = spawnSync(rail, railArgs, {
    cwd: io.cwd,
    env: io.env,
    stdio: ['ignore', 'pipe', 'inherit'], // stderr passes through live, untouched
  });
  if (run.error) {
    io.stderr.write(`ERROR: cannot run ${rail}: ${run.error.message}\n`);
    return 2;
  }
  const railRc = run.status === null ? 1 : run.status;
  const result = lastStatusJson(run.stdout);
  const status = result ? result.status : 'no_result';

  if (parsed.json) {
    if (result) io.stdout.write(`${JSON.stringify(result)}\n`);
    else io.stderr.write('autopilot do: the rail printed no result JSON\n');
  } else {
    io.stdout.write(`status: ${status}\n`);
    io.stdout.write(`branch: ${display(result && result.branch)}\n`);
    io.stdout.write(`commit: ${display(result && result.commit)}\n`);
    io.stdout.write(`files: ${display(result && result.files_changed)}\n`);
    io.stdout.write(`error: ${firstLine(result && result.error)}\n`);
    io.stdout.write(`next: ${doNextHint(result, branch)}\n`);
  }

  if (status === 'committed' && railRc === 0) return 0;
  if (status === 'lane_busy') return 75;
  if (railRc !== 0) return railRc;
  return 1;
}

// ---- autopilot review ----

function reviewHelp(io) {
  io.stdout.write(`Usage:
  autopilot review <branch> [--base <sha>] [--spec <file>] [--task <id>]
                  [--runner <r>] [--model <m>] [--timeout <t>] [--json]
                  [-- <args passed to the rail verbatim>]

  Thin wrapper around scripts/dispatch-review.sh: the diff <base>..<branch>
  is written to a private temp file and reviewed. --base defaults to the
  merge-base with origin/develop, then origin/main, origin/master, then the
  local develop, main, master; none of them means pass --base. --spec becomes
  --spec-file, --task becomes --fleet-task.

  Exit codes: 0 SHIP-AS-IS; 3 a verdict that asks for changes (FIX-THEN-SHIP
  and the like); 1 no verdict (verdict: none is printed); the rail's own
  non-zero code when it has no verdict; 2 usage error or nothing to review.
  Other arguments go after -- and are passed to the rail verbatim.
`);
}

// First base ref that yields a merge-base with <branch>; the checked list is the
// documented fallback chain. Returns { base, mergeBase } or null.
function resolveBase(branch, io) {
  for (const ref of ['origin/develop', 'origin/main', 'origin/master', 'develop', 'main', 'master']) {
    const probe = spawnSync('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], {
      cwd: io.cwd, env: io.env, stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (probe.status !== 0) continue;
    const mb = spawnSync('git', ['merge-base', branch, ref], {
      cwd: io.cwd, env: io.env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (mb.status === 0) {
      return { base: ref, mergeBase: mb.stdout.toString().trim() };
    }
  }
  return null;
}

function git(args, io, capture) {
  return spawnSync('git', args, {
    cwd: io.cwd,
    env: io.env,
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'pipe', 'ignore'],
  });
}

function runReview(rawArgs, io) {
  const parsed = parseArgs(rawArgs, {
    '--base': 'base',
    '--spec': 'spec',
    '--task': 'task',
    '--runner': 'runner',
    '--model': 'model',
    '--timeout': 'timeout',
  }, { firstPositional: true });
  if (parsed.error) {
    io.stderr.write(`ERROR: ${parsed.error}\nRun autopilot review --help for usage.\n`);
    return 2;
  }
  if (parsed.help) {
    reviewHelp(io);
    return 0;
  }
  const branch = parsed.positional[0];
  if (!branch) {
    io.stderr.write('ERROR: a branch is required: autopilot review <branch>\n');
    return 2;
  }

  const headRun = git(['rev-parse', '--verify', `${branch}^{commit}`], io);
  if (headRun.status !== 0) {
    io.stderr.write(`ERROR: branch does not resolve: ${branch}\n`);
    return 2;
  }
  const headSha = headRun.stdout.toString().trim();

  let baseSha;
  if (parsed.base) {
    const mb = git(['merge-base', branch, parsed.base], io);
    if (mb.status !== 0) {
      io.stderr.write(`ERROR: no merge-base between ${branch} and ${parsed.base}\n`);
      return 2;
    }
    baseSha = mb.stdout.toString().trim();
  } else {
    const resolved = resolveBase(branch, io);
    if (!resolved) {
      io.stderr.write(`ERROR: no base ref found for ${branch} (origin/develop, origin/main, origin/master, develop, main, master); pass --base\n`);
      return 2;
    }
    baseSha = resolved.mergeBase;
  }

  const diffRun = git(['diff', '--no-ext-diff', `${baseSha}..${headSha}`], io, true);
  if (diffRun.status !== 0) {
    io.stderr.write(`ERROR: git diff ${baseSha}..${headSha} failed\n${diffRun.stderr.toString()}`);
    return 2;
  }
  const diffText = diffRun.stdout.toString();
  if (!diffText.trim()) {
    io.stderr.write(`ERROR: nothing to review: ${baseSha}..${headSha} is an empty diff\n`);
    return 2;
  }

  // Private staging file: a 0700 mkdtemp outside the repo, removed afterwards.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autopilot-review-'), { mode: 0o700 });
  try {
    const diffFile = path.join(tmpDir, 'review.diff');
    fs.writeFileSync(diffFile, diffText, { mode: 0o600 });
    const railArgs = ['--diff-file', diffFile, '--head-sha', headSha];
    if (parsed.spec) railArgs.push('--spec-file', parsed.spec);
    if (parsed.task) railArgs.push('--fleet-task', parsed.task);
    if (parsed.runner) railArgs.push('--runner', parsed.runner);
    if (parsed.model) railArgs.push('--model', parsed.model);
    if (parsed.timeout) railArgs.push('--timeout', parsed.timeout);
    railArgs.push(...parsed.passthrough);

    const rail = railPath(io.env.AUTOPILOT_REVIEW_RAIL, path.join('scripts', 'dispatch-review.sh'));
    const run = spawnSync(rail, railArgs, {
      cwd: io.cwd,
      env: io.env,
      stdio: ['ignore', 'pipe', 'inherit'], // stderr passes through live, untouched
    });
    if (run.error) {
      io.stderr.write(`ERROR: cannot run ${rail}: ${run.error.message}\n`);
      return 2;
    }
    const railRc = run.status === null ? 1 : run.status;
    const result = lastStatusJson(run.stdout);
    return emitReview(result, railRc, {
      json: parsed.json,
      baseSha,
      headSha,
      branch,
      io,
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function reviewNextHint(result, verdict, branch) {
  if (verdict === 'SHIP-AS-IS') {
    return `verdict is SHIP-AS-IS: ${branch} can ship (merge it)`;
  }
  if (verdict) {
    return `fix the must-fix lines above, then re-run autopilot review ${branch}`;
  }
  return `no verdict was parsed; see status: and error: ${display(result && result.error)} or the reviewer log (raw_log: ${display(result && result.raw_log)})`;
}

function emitReview(result, railRc, { json, baseSha, headSha, branch, io }) {
  const verdict = result && typeof result.verdict === 'string' && result.verdict.trim()
    ? result.verdict.trim()
    : null;
  const status = result ? result.status : 'no_result';

  if (json) {
    if (result) io.stdout.write(`${JSON.stringify(result)}\n`);
    else io.stderr.write('autopilot review: the rail printed no result JSON\n');
  } else {
    const findingsText = reviewFindingsText(result);
    const mustFixCount = findingsText.split('\n')
      .filter((line) => line.includes('MUST-FIX')).length;
    io.stdout.write(`status: ${status}\n`);
    io.stdout.write(`verdict: ${verdict || 'none'}\n`);
    io.stdout.write(`reviewer: ${display(result && result.runner)}/${display(result && result.model)}\n`);
    io.stdout.write(`range: ${shortSha(baseSha)}..${shortSha(headSha)}\n`);
    io.stdout.write(`must-fix: ${mustFixCount}\n`);
    if (findingsText) io.stdout.write(`${findingsText}${findingsText.endsWith('\n') ? '' : '\n'}`);
    io.stdout.write(`next: ${reviewNextHint(result, verdict, branch)}\n`);
  }

  if (verdict === 'SHIP-AS-IS') return 0;
  if (verdict) return 3; // FIX-THEN-SHIP and every other explicit verdict asks for changes
  // Fail-closed: no verdict must never read as a pass. --json keeps its stdout
  // pure (only the result object), so the explicit marker goes to stderr there.
  if (json) io.stderr.write('autopilot review: verdict: none\n');
  if (railRc !== 0) return railRc;
  return 1;
}

// `findings` is a string (print as-is) or an array (one finding per element,
// each element printed verbatim). Anything else reads as no findings.
function reviewFindingsText(result) {
  if (!result) return '';
  if (typeof result.findings === 'string') return result.findings;
  if (Array.isArray(result.findings)) {
    return result.findings.filter((f) => f !== null && f !== undefined && f !== '')
      .join('\n');
  }
  return '';
}

// ---- entry ----

function main(argv, ioOverrides) {
  const io = {
    stdout: process.stdout,
    stderr: process.stderr,
    env: process.env,
    cwd: process.cwd(),
    ...(ioOverrides || {}),
  };
  const command = argv[0];
  const rest = argv.slice(1);
  if (command === 'do') return runDo(rest, io);
  if (command === 'review') return runReview(rest, io);
  io.stderr.write(`ERROR: unknown subcommand: ${command}\n`);
  return 2;
}

module.exports = { main, lastStatusJson, parseArgs, reviewFindingsText };

if (require.main === module) {
  const command = process.argv[2];
  if (command !== 'do' && command !== 'review') {
    process.stderr.write(`ERROR: usage: autopilot do|review ...\n`);
    process.exit(2);
  }
  process.exit(main(process.argv.slice(2)));
}
