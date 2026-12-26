'use strict';

// cli-do-review — the thin unified entry points `autopilot do` and `autopilot review`
// (Fleet-Task 01MAQ031YN7KN6CV80WHQQY7DN). They wrap the existing dispatch rails —
// scripts/dispatch-hetero.sh and scripts/dispatch-review.sh — without reimplementing
// any dispatch or review logic: argument mapping, the rail's one-JSON-line stdout
// contract turned into a few readable `field:` lines, and a stable exit code.
//
// Exit codes (`do`):      0 committed; 75 lane_busy; 1 no parseable result / rail rc 0
//                         without a commit; the rail's own non-zero code otherwise; 2 usage.
// Exit codes (`review`):  0 SHIP-AS-IS (a non-zero rail rc wins over the verdict, with a
//                         next: note on the disagreement); 3 a verdict that asks for
//                         changes; 2 usage / nothing to review / no base ref; the rail's
//                         non-zero code when no verdict was parsed, else 1.
// `--json` prints only the rail's result object; the exit rules are unchanged.
//
// Review record: a review that reached a verdict leaves two files in the git directory every
// worktree of the repo shares (`git rev-parse --path-format=absolute --git-common-dir`), under
// `autopilot/reviews/<encodeURIComponent(branch)>/`:
//   <head sha>-r<generation>.result.json  the rail's result JSON line, verbatim; one file per
//                                          round, kept
//   <head sha>.json                       the record the merge step reads; re-reviewing the same
//                                          commit overwrites it with the newest round
// Record fields: schema (`autopilot-review-record/1`), branch (the short name
// `git rev-parse --abbrev-ref` gives, so `refs/heads/x` and `x` share one directory),
// head_sha, base_sha, verdict, reviewer (`<runner>/<model>`), generation (the largest N in an
// existing `<sha>-r<N>.result.json` of that branch directory plus one, starting at 1),
// result_file (absolute path of this round's result file), rail_rc, reviewed_at (UTC ISO).
// Files are 0600 and the directory 0700; each file is written through a temp file in the same
// directory and renamed, so a reader never sees a half-written one. No verdict writes nothing.
// An input that does not name a branch (a commit id) and a record that cannot be written each
// say so on stderr (`autopilot review: no review record written: <reason>`) and change neither
// the verdict, the output nor the exit code. The short output prints `record: <path>` (or
// `record: none`) before `must-fix:`; `--json` stdout stays the result object alone.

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
// an unknown option before `--` is a usage error that names the option. Both
// wrappers take at most one positional: a second one is a usage error that names
// it (`do a.md b.md` used to drop b.md silently).
function parseArgs(rawArgs, valuedFlags) {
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
    if (out.positional.length) {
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
// The line itself is returned too: the review record keeps what the rail printed.
function lastStatusJsonLine(stdout) {
  const lines = String(stdout || '').split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === 'object' && !Array.isArray(obj) && typeof obj.status === 'string') {
        return { obj, line };
      }
    } catch { /* not this line; keep scanning backwards */ }
  }
  return null;
}

function lastStatusJson(stdout) {
  const hit = lastStatusJsonLine(stdout);
  return hit ? hit.obj : null;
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
  });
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
    maxBuffer: 256 * 1024 * 1024, // the default 1 MB truncates ordinary git diffs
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
      cwd: io.cwd, env: io.env, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 256 * 1024 * 1024,
    });
    if (probe.status !== 0) continue;
    const mb = spawnSync('git', ['merge-base', branch, ref], {
      cwd: io.cwd, env: io.env, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024,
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
    maxBuffer: 256 * 1024 * 1024, // the default 1 MB truncates ordinary git diffs
  });
}

// ---- review record ----

const REVIEW_RECORD_SCHEMA = 'autopilot-review-record/1';

// The short branch name behind the input (`refs/heads/x` and `x` both answer `x`), or a
// reason when the input names no branch: a commit id answers nothing, a tag answers a name
// that is not a branch. A record is never keyed by something that is not a local branch
// pointing at the reviewed commit.
function resolveReviewedBranch(branch, headSha, io) {
  const named = git(['rev-parse', '--abbrev-ref', branch], io, true);
  const name = named.status === 0 ? named.stdout.toString().trim() : '';
  if (!name || name === 'HEAD') return { reason: `${branch} is not a branch name` };
  const ref = git(['rev-parse', '--verify', '--quiet', `refs/heads/${name}^{commit}`], io);
  if (ref.status !== 0 || ref.stdout.toString().trim() !== headSha) {
    return { reason: `${branch} does not name a local branch at the reviewed commit` };
  }
  return { name };
}

// The next round of this branch: the largest N in an existing `<sha>-r<N>.result.json` plus
// one. The rounds themselves are the count; there is no counter file.
function nextGeneration(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 1; // no directory yet (or nothing readable in it): the first round
  }
  let max = 0;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const hit = /-r(\d+)\.result\.json$/.exec(entry.name);
    if (!hit) continue;
    const round = Number(hit[1]);
    if (Number.isSafeInteger(round) && round > max) max = round;
  }
  return max + 1;
}

// Same-directory temp file, then rename: a reader never sees a half-written file.
// 0600 file, 0700 directory. Throws whatever went wrong; the caller reports it.
function writeFileAtomic(file, content) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now().toString(36)}.tmp`);
  try {
    fs.writeFileSync(tmp, content, { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* the reason the caller prints is what matters */ }
    throw err;
  }
}

// This round's result file plus the record the merge step reads. Returns
// { recordPath } or { reason }; it never throws, so a record that cannot be written can
// never eat the verdict or change the exit code.
function writeReviewRecord({ resultLine, result, verdict, railRc, baseSha, headSha, branch, io }) {
  const named = resolveReviewedBranch(branch, headSha, io);
  if (!named.name) return { reason: named.reason };
  const common = git(['rev-parse', '--path-format=absolute', '--git-common-dir'], io, true);
  const commonDir = common.status === 0 ? common.stdout.toString().trim() : '';
  if (!commonDir) return { reason: 'the shared git directory could not be read' };

  const dir = path.join(commonDir, 'autopilot', 'reviews', encodeURIComponent(named.name));
  const generation = nextGeneration(dir);
  const resultFile = path.join(dir, `${headSha}-r${generation}.result.json`);
  const recordFile = path.join(dir, `${headSha}.json`);
  try {
    writeFileAtomic(resultFile, `${resultLine}\n`);
  } catch (err) {
    return { reason: `cannot write ${resultFile}: ${err.message}` };
  }
  const record = {
    schema: REVIEW_RECORD_SCHEMA,
    branch: named.name,
    head_sha: headSha,
    base_sha: baseSha,
    verdict,
    reviewer: `${display(result && result.runner)}/${display(result && result.model)}`,
    generation,
    result_file: resultFile,
    rail_rc: railRc,
    reviewed_at: new Date().toISOString(),
  };
  try {
    writeFileAtomic(recordFile, `${JSON.stringify(record, null, 2)}\n`);
  } catch (err) {
    return { reason: `cannot write ${recordFile}: ${err.message}` };
  }
  return { recordPath: recordFile };
}

function runReview(rawArgs, io) {
  const parsed = parseArgs(rawArgs, {
    '--base': 'base',
    '--spec': 'spec',
    '--task': 'task',
    '--runner': 'runner',
    '--model': 'model',
    '--timeout': 'timeout',
  });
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
  // The allocation is the first statement of the try and the finally removes the
  // variable, so check-tmp-residue-registry reads it as guaranteed cleanup.
  let tmpDir = null;
  try {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autopilot-review-'), { mode: 0o700 });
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
      maxBuffer: 256 * 1024 * 1024, // the default 1 MB truncates ordinary git diffs
    });
    if (run.error) {
      io.stderr.write(`ERROR: cannot run ${rail}: ${run.error.message}\n`);
      return 2;
    }
    const railRc = run.status === null ? 1 : run.status;
    const hit = lastStatusJsonLine(run.stdout);
    const result = hit ? hit.obj : null;
    return emitReview(result, railRc, {
      json: parsed.json,
      baseSha,
      headSha,
      branch,
      resultLine: hit ? hit.line : '',
      io,
    });
  } finally {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function reviewNextHint(result, verdict, branch, railRc) {
  if (verdict === 'SHIP-AS-IS') {
    if (railRc) {
      return `verdict is SHIP-AS-IS but the rail exited ${railRc}: the verdict and the exit code disagree; read the stderr above before merging`;
    }
    return `verdict is SHIP-AS-IS: ${branch} can ship (merge it)`;
  }
  if (verdict) {
    return `fix the must-fix lines above, then re-run autopilot review ${branch}`;
  }
  return `no verdict was parsed; see status: and error: ${display(result && result.error)} or the reviewer log (raw_log: ${display(result && result.raw_log)})`;
}

function emitReview(result, railRc, { json, baseSha, headSha, branch, resultLine, io }) {
  const verdict = result && typeof result.verdict === 'string' && result.verdict.trim()
    ? result.verdict.trim()
    : null;
  const status = result ? result.status : 'no_result';

  // The record is written before anything is printed, and only for a verdict. A record
  // that cannot be written says why on stderr and changes nothing else: the verdict, the
  // output and the exit code stay exactly what the rail produced.
  let recordPath = null;
  if (verdict) {
    const written = writeReviewRecord({
      resultLine, result, verdict, railRc, baseSha, headSha, branch, io,
    });
    if (written.recordPath) {
      recordPath = written.recordPath;
    } else {
      io.stderr.write(`autopilot review: no review record written: ${firstLine(written.reason)}\n`);
    }
  }

  if (json) {
    if (result) io.stdout.write(`${JSON.stringify(result)}\n`);
    else io.stderr.write('autopilot review: the rail printed no result JSON\n');
  } else {
    const findingsText = reviewFindingsText(result);
    const mustFixCount = reviewMustFixCount(result);
    io.stdout.write(`status: ${status}\n`);
    io.stdout.write(`verdict: ${verdict || 'none'}\n`);
    io.stdout.write(`reviewer: ${display(result && result.runner)}/${display(result && result.model)}\n`);
    io.stdout.write(`range: ${shortSha(baseSha)}..${shortSha(headSha)}\n`);
    io.stdout.write(`record: ${recordPath || 'none'}\n`);
    io.stdout.write(`must-fix: ${mustFixCount}\n`);
    if (findingsText) io.stdout.write(`${findingsText}${findingsText.endsWith('\n') ? '' : '\n'}`);
    io.stdout.write(`next: ${reviewNextHint(result, verdict, branch, railRc)}\n`);
  }

  if (verdict === 'SHIP-AS-IS') {
    // A SHIP-AS-IS on top of a failed rail is not a pass: the rail's own non-zero
    // code wins, and the next: line above flags the disagreement.
    if (railRc !== 0) return railRc;
    return 0;
  }
  if (verdict) return 3; // FIX-THEN-SHIP and every other explicit verdict asks for changes
  // Fail-closed: no verdict must never read as a pass. --json keeps its stdout
  // pure (only the result object), so the explicit marker goes to stderr there.
  if (json) io.stderr.write('autopilot review: verdict: none\n');
  if (railRc !== 0) return railRc;
  return 1;
}

// One object finding renders as a single line from the fields it has: severity,
// file:line, summary. An object with none of them falls back to its JSON, so a
// finding never prints as `[object Object]`.
function findingLine(item) {
  const severity = item.severity === undefined || item.severity === null ? '' : String(item.severity);
  const file = item.file === undefined || item.file === null ? '' : String(item.file);
  const line = item.line === undefined || item.line === null ? '' : String(item.line);
  const summary = item.summary === undefined || item.summary === null ? '' : String(item.summary);
  const where = file && line ? `${file}:${line}` : file;
  const parts = [severity, where, summary].filter((part) => part !== '');
  return parts.length ? parts.join(' ') : JSON.stringify(item);
}

// `findings` is a string (print as-is) or an array (one finding per element: a
// string prints verbatim, an object renders one line via findingLine). Anything
// else reads as no findings.
function reviewFindingsText(result) {
  if (!result) return '';
  if (typeof result.findings === 'string') return result.findings;
  if (Array.isArray(result.findings)) {
    return result.findings
      .filter((f) => f !== null && f !== undefined && f !== '')
      .map((f) => (f && typeof f === 'object' ? findingLine(f) : String(f)))
      .join('\n');
  }
  return '';
}

// must-fix count: a string finding contributes its MUST-FIX lines (unchanged); an
// object finding contributes one when its severity reads critical or major (case
// insensitive, or the 🔴/🟠 marks). Each finding counts at most once, so an object
// whose rendered line also says MUST-FIX is not counted twice.
function findingIsMustFix(item) {
  const severity = typeof item.severity === 'string' ? item.severity : '';
  return /critical|major/i.test(severity) || severity.includes('🔴') || severity.includes('🟠');
}

function reviewMustFixCount(result) {
  const findings = result && result.findings;
  if (typeof findings === 'string') {
    return findings.split('\n').filter((line) => line.includes('MUST-FIX')).length;
  }
  if (Array.isArray(findings)) {
    return findings.reduce((n, item) => {
      if (typeof item === 'string') return n + item.split('\n').filter((l) => l.includes('MUST-FIX')).length;
      if (item && typeof item === 'object') return n + (findingIsMustFix(item) ? 1 : 0);
      return n;
    }, 0);
  }
  return 0;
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
