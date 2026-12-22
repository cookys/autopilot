#!/usr/bin/env node
'use strict';

// select-topics — select exercised implementer tasks from real dispatch records
// (manifests + git history + briefs) for a local-engine A/B/C exam.
//
// usage: node evals/rolekit/ab/select-topics.js --runs <dir> --briefs <dir>
//          --repo <git-dir> [--repo <git-dir>] [--count 30] [--trunk origin/develop]
//          [--resume] --out <file> --work <dir>
//
// exit: 0 enough topics written; 3 fewer than --count candidates written honestly;
//       2 usage / unusable input directory.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const MANIFEST_SUFFIX = '.manifest.json';
const FAILURE_STATUSES = new Set(['verify_failed', 'no_op', 'failure', 'dirty', 'boundary_rejected']);
const TEST_FILE_RE = /\.test\.(?:sh|js)$/;
const TIMEOUT_MS = 300000;
const MAX_CHANGED_LINES = 400;
const SELECTION_RULE_VERSION = 2;
const BWRAP_ENV_KEYS = ['PATH', 'LANG', 'HOME', 'TMPDIR'];
const BWRAP_NETWORK_ARGS = ['--unshare-net'];
const NETWORK_RED_RE = /fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT|ESOCKETTIMEDOUT|request timeout|connect timeout|socket hang up|getaddrinfo|failed to connect|connection refused|could not resolve|network is unreachable|unauthorized|authentication|credential|api[_-]?key|access[_-]?token|secret[_-]?key|password|\.aws\/|\.ssh\/|\.netrc/i;

function usageError(msg) {
  process.stderr.write(`select-topics: ${msg}\n`);
  process.stderr.write('usage: select-topics.js --runs <dir> --briefs <dir> --repo <git-dir> [--repo ...] [--count 30] [--trunk origin/develop] [--resume] --out <file> --work <dir>\n');
  process.exit(2);
}

function parseArgs(argv) {
  const opts = { runs: null, briefs: null, repos: [], count: 30, out: null, work: null, trunk: null, resume: false };
  const flags = new Map([['--runs', 'runs'], ['--briefs', 'briefs'], ['--repo', 'repo'], ['--count', 'count'], ['--out', 'out'], ['--work', 'work'], ['--trunk', 'trunk']]);
  for (let i = 0; i < argv.length; i++) {
    let arg = argv[i];
    let inline = null;
    const eq = arg.indexOf('=');
    if (arg.startsWith('--') && eq > 0) {
      inline = arg.slice(eq + 1);
      arg = arg.slice(0, eq);
    }
    if (arg === '--resume') {
      if (inline !== null) usageError('--resume does not take a value');
      opts.resume = true;
      continue;
    }
    const key = flags.get(arg);
    if (!key) usageError(`unknown argument: ${arg}`);
    let val = inline;
    if (val === null) {
      if (i + 1 >= argv.length) usageError(`${arg} needs a value`);
      val = argv[++i];
    }
    if (key === 'repo') {
      opts.repos.push(val);
    } else if (key === 'count') {
      if (!/^[1-9][0-9]*$/.test(val)) usageError(`--count needs a positive integer, got: ${val}`);
      opts.count = Number(val);
    } else {
      if (opts[key] !== null) usageError(`${arg} was given more than once`);
      opts[key] = val;
    }
  }
  if (!opts.runs) usageError('--runs is required');
  if (!opts.briefs) usageError('--briefs is required');
  if (opts.repos.length === 0) usageError('at least one --repo is required');
  if (!opts.out) usageError('--out is required');
  if (!opts.work) usageError('--work is required');
  if (opts.trunk === null) opts.trunk = 'origin/develop';
  if (!opts.trunk.trim()) usageError('--trunk needs a non-empty ref');
  return opts;
}

function git(repo, args, extra = {}) {
  const r = spawnSync('git', ['-C', repo, ...args], {
    encoding: extra.encoding === undefined ? 'utf8' : extra.encoding,
    maxBuffer: 256 * 1024 * 1024,
    input: extra.input,
  });
  return r;
}

function gitOut(repo, args) {
  const r = git(repo, args);
  if (r.error || r.status !== 0) return null;
  return String(r.stdout || '').trim();
}

function resolveCommit(repo, ref) {
  if (typeof ref !== 'string' || !ref.trim() || ref.trim().startsWith('-')) return null;
  const out = gitOut(repo, ['rev-parse', '--verify', '--quiet', `${ref.trim()}^{commit}`]);
  return /^[0-9a-f]{40,64}$/i.test(out || '') ? out : null;
}

function isAncestor(repo, ancestor, descendant) {
  const r = git(repo, ['merge-base', '--is-ancestor', ancestor, descendant]);
  return r.status === 0;
}

function repoIdentity(dir) {
  const common = gitOut(dir, ['rev-parse', '--git-common-dir']);
  if (!common) return null;
  let abs = path.resolve(dir, common);
  try { abs = fs.realpathSync(abs); } catch (_e) { /* keep resolved path */ }
  return `git-common-dir:${abs}`;
}

function readManifests(runsDir) {
  const groups = new Map();
  let entries = [];
  try {
    entries = fs.readdirSync(runsDir).filter((f) => f.endsWith(MANIFEST_SUFFIX)).sort();
  } catch (_e) {
    usageError(`--runs is not a readable directory: ${runsDir}`);
  }
  for (const name of entries) {
    let obj;
    try {
      obj = JSON.parse(fs.readFileSync(path.join(runsDir, name), 'utf8'));
    } catch (_e) { continue; }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
    if (obj.artifact_type === 'plan_review_panel_manifest') continue;
    if (typeof obj.fleet_task !== 'string' || !obj.fleet_task.trim()) continue;
    const taskId = obj.fleet_task.trim();
    if (!groups.has(taskId)) groups.set(taskId, []);
    groups.get(taskId).push({
      ...obj,
      _file: name,
      _sortKey: [String(obj.started_at || ''), Number.isFinite(Number(obj.started_epoch)) ? String(Number(obj.started_epoch)).padStart(15, '0') : '', String(obj.run_id || ''), name],
    });
  }
  for (const attempts of groups.values()) {
    attempts.sort((a, b) => {
      for (let i = 0; i < a._sortKey.length; i++) {
        const c = a._sortKey[i].localeCompare(b._sortKey[i]);
        if (c !== 0) return c;
      }
      return 0;
    });
  }
  return groups;
}

function hasCommitField(m) {
  return typeof m.commit === 'string' && /^[0-9a-f]{7,64}$/i.test(m.commit.trim());
}

function failureInfo(attempts) {
  const kinds = [...new Set(attempts.map((m) => m.final_status).filter((s) => FAILURE_STATUSES.has(s)))].sort();
  let rework = false;
  for (let i = 1; i < attempts.length; i++) {
    if (hasCommitField(attempts[i])) { rework = true; break; }
  }
  if (rework) kinds.push('rework');
  return { kinds, eligible: kinds.length > 0 };
}

function resolveTrunk(repo, attempts, preferredRef) {
  const cands = [];
  if (typeof preferredRef === 'string' && preferredRef.trim() && !preferredRef.trim().startsWith('-')) cands.push(preferredRef.trim());
  for (const m of attempts) {
    if (typeof m.base === 'string' && m.base.trim() && !m.base.trim().startsWith('-')) cands.push(m.base.trim());
  }
  cands.push('HEAD', 'refs/heads/develop', 'refs/heads/main', 'refs/heads/master');
  const seen = new Set();
  for (const c of cands) {
    if (seen.has(c)) continue;
    seen.add(c);
    const sha = resolveCommit(repo, c);
    if (sha) return { ref: c, sha };
  }
  return null;
}

function hasTaskTrailer(body, taskId) {
  for (const rawLine of String(body || '').split(/\r?\n/)) {
    for (const segment of rawLine.split('|')) {
      const trimmed = segment.trim();
      if (!trimmed.startsWith('Fleet-Task:')) continue;
      if (trimmed.slice('Fleet-Task:'.length).trim() === taskId) return true;
    }
  }
  return false;
}

function trailerCommits(repo, trunkSha, taskId) {
  const r = git(repo, ['log', '--topo-order', trunkSha, '--format=%H%x00%ct%x00%P%x00%B%x01', '--fixed-strings', `--grep=Fleet-Task: ${taskId}`]);
  if (r.error || r.status !== 0) return [];
  const out = [];
  for (const raw of String(r.stdout || '').split('\x01')) {
    const rec = raw.replace(/^\r?\n/, '');
    if (!rec) continue;
    const parts = rec.split('\x00');
    if (parts.length < 4) continue;
    const sha = parts[0].trim();
    const parents = parts[2].trim() ? parts[2].trim().split(/\s+/) : [];
    const body = parts.slice(3).join('\x00');
    if (!/^[0-9a-f]{40,64}$/i.test(sha)) continue;
    if (!hasTaskTrailer(body, taskId)) continue;
    out.push({ sha, timestamp: Number(parts[1]) || 0, parents });
  }
  return out;
}

function findSolution(repo, attempts, trunkSha, taskId) {
  const trailers = trailerCommits(repo, trunkSha, taskId);
  if (trailers.length === 0) return { reason: 'no_merged_solution' };
  const latest = trailers[0];
  const trailerSolution = latest.parents.length >= 2 ? latest.parents[1] : latest.sha;
  for (let i = attempts.length - 1; i >= 0; i--) {
    if (!hasCommitField(attempts[i])) continue;
    const full = resolveCommit(repo, attempts[i].commit);
    if (!full) continue;
    if (!isAncestor(repo, trailerSolution, full)) continue;
    if (isAncestor(repo, full, trunkSha)) return { solution: full, trailers };
  }
  return { solution: trailerSolution, trailers };
}

function findFork(repo, solution, trunkSha, attempts) {
  const rev = git(repo, ['rev-list', '--ancestry-path', '--merges', '--reverse', `${solution}..${trunkSha}`]);
  if (rev.status === 0) {
    for (const mergeSha of String(rev.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
      const firstParent = resolveCommit(repo, `${mergeSha}^1`);
      if (!firstParent) continue;
      const mb = gitOut(repo, ['merge-base', solution, firstParent]);
      if (mb && /^[0-9a-f]{40,64}$/i.test(mb) && mb !== solution) return mb;
    }
  }
  for (let i = attempts.length - 1; i >= 0; i--) {
    const raw = attempts[i].base_sha;
    if (typeof raw !== 'string' || !/^[0-9a-f]{7,64}$/i.test(raw.trim())) continue;
    const full = resolveCommit(repo, raw.trim());
    if (full && full !== solution && isAncestor(repo, full, solution)) return full;
  }
  const parent = resolveCommit(repo, `${solution}^1`);
  return parent && parent !== solution ? parent : null;
}

function isMirrorPath(file) {
  return file === 'platforms' || file.startsWith('platforms/');
}

function numstatDiff(repo, base, solution) {
  const r = git(repo, ['diff', '--numstat', '--no-renames', base, solution]);
  if (r.error || r.status !== 0) return null;
  const files = [];
  let lines = 0;
  let productLines = 0;
  for (const line of String(r.stdout || '').split(/\r?\n/)) {
    if (!line) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const add = parts[0] === '-' ? 0 : Number(parts[0]);
    const del = parts[1] === '-' ? 0 : Number(parts[1]);
    const file = parts.slice(2).join('\t');
    files.push(file);
    const changed = (Number.isFinite(add) ? add : 0) + (Number.isFinite(del) ? del : 0);
    lines += changed;
    if (!isTestPath(file) && !isMirrorPath(file) && !isDocPath(file)) productLines += changed;
  }
  return { files, lines, productLines };
}

function changedTestFiles(repo, base, solution) {
  const r = git(repo, ['diff', '--name-status', '--no-renames', '--diff-filter=AM', base, solution]);
  if (r.error || r.status !== 0) return [];
  const out = [];
  for (const line of String(r.stdout || '').split(/\r?\n/)) {
    if (!line) continue;
    const parts = line.split('\t');
    const file = parts.length >= 2 ? parts.slice(1).join('\t') : '';
    if (file && TEST_FILE_RE.test(path.posix.basename(file))) out.push(file);
  }
  return [...new Set(out)].sort();
}

function isTestPath(file) {
  if (TEST_FILE_RE.test(path.posix.basename(file))) return true;
  return /(^|\/)(tests?|__tests__)\//.test(file);
}

function isDocPath(file) {
  if (/\.(?:md|mdx|markdown|rst|txt)$/i.test(file)) return true;
  if (/(^|\/)docs?\//.test(file)) return true;
  return /^(?:CHANGELOG|CHANGES|LICENSE|README|CONTRIBUTING)(?:\.|$)/i.test(path.posix.basename(file));
}

function walkFiles(root) {
  const out = [];
  function visit(dir, rel) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_e) { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const abs = path.join(dir, ent.name);
      const r = rel ? path.posix.join(rel, ent.name) : ent.name;
      if (ent.isDirectory()) visit(abs, r);
      else if (ent.isFile()) out.push({ abs, rel: r });
    }
  }
  visit(root, '');
  return out;
}

function parseBriefTaskIds(text) {
  const ids = new Set();
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    for (const segment of rawLine.split('|')) {
      const trimmed = segment.trim();
      if (!trimmed.startsWith('Fleet-Task:')) continue;
      const id = trimmed.slice('Fleet-Task:'.length).trim();
      if (id) ids.add(id);
    }
  }
  return ids;
}

function loadBriefs(briefsDir) {
  let stat;
  try { stat = fs.statSync(briefsDir); } catch (_e) { usageError(`--briefs is not a readable directory: ${briefsDir}`); }
  if (!stat.isDirectory()) usageError(`--briefs is not a directory: ${briefsDir}`);
  return walkFiles(briefsDir).map(({ abs, rel }) => {
    const buf = fs.readFileSync(abs);
    return {
      rel,
      sha256: crypto.createHash('sha256').update(buf).digest('hex'),
      taskIds: parseBriefTaskIds(buf.toString('utf8')),
    };
  });
}

function findBrief(briefs, taskId) {
  for (const b of briefs) {
    if (b.taskIds.has(taskId) || b.rel.includes(taskId)) return { path: b.rel, sha256: b.sha256 };
  }
  return null;
}

function safeJoin(root, rel) {
  const target = path.resolve(root, rel);
  const base = path.resolve(root);
  if (target !== base && !target.startsWith(base + path.sep)) throw new Error(`unsafe path: ${rel}`);
  return target;
}

function exportCommit(repo, sha, dest) {
  fs.mkdirSync(dest, { recursive: true });
  const archive = spawnSync('git', ['-C', repo, 'archive', '--format=tar', sha], { maxBuffer: 512 * 1024 * 1024 });
  if (archive.error || archive.status !== 0 || !archive.stdout) {
    throw new Error('git archive failed');
  }
  const extract = spawnSync('tar', ['-xf', '-', '-C', dest], { input: archive.stdout, maxBuffer: 64 * 1024 * 1024 });
  if (extract.error || extract.status !== 0) throw new Error('tar extract failed');
}

function overlayTests(repo, solution, dest, testFiles) {
  for (const file of testFiles) {
    const r = git(repo, ['show', `${solution}:${file}`], { encoding: 'buffer' });
    if (r.error || r.status !== 0) throw new Error(`cannot read solution test file ${file}`);
    const target = safeJoin(dest, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, r.stdout);
  }
}

function bwrapProbe() {
  const r = spawnSync('bwrap', [
    '--die-with-parent',
    '--new-session',
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    ...BWRAP_NETWORK_ARGS,
    '--ro-bind', '/', '/',
    '--dev', '/dev',
    '--proc', '/proc',
    '--', '/bin/true',
  ], { encoding: 'utf8', timeout: 10000 });
  if (r.error) {
    if (r.error.code === 'ENOENT') return 'bwrap not found on PATH';
    return `bwrap probe failed: ${r.error.message}`;
  }
  if (r.status !== 0) {
    const msg = String(r.stderr || '').trim();
    return `bwrap probe failed (rc=${r.status})${msg ? `: ${msg}` : ''}`;
  }
  return null;
}

function childEnv(envDir) {
  const home = path.join(envDir, 'home');
  const tmp = path.join(envDir, 'tmp');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(tmp, { recursive: true });
  return {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    LANG: process.env.LANG || 'C.UTF-8',
    HOME: home,
    TMPDIR: tmp,
  };
}

function sandboxArgs(cmd, cwd, env) {
  const args = [
    '--die-with-parent',
    '--new-session',
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    ...BWRAP_NETWORK_ARGS,
    '--ro-bind', '/', '/',
    '--dev', '/dev',
    '--proc', '/proc',
    '--bind', cwd, cwd,
    '--bind', env.HOME, env.HOME,
    '--bind', env.TMPDIR, env.TMPDIR,
    '--chdir', cwd,
    '--clearenv',
  ];
  for (const key of BWRAP_ENV_KEYS) {
    if (typeof env[key] === 'string') args.push('--setenv', key, env[key]);
  }
  args.push('--', ...cmd);
  return args;
}

function runCommand(cmd, cwd, env, timeoutMs) {
  const r = spawnSync('bwrap', sandboxArgs(cmd, cwd, env), {
    env: { PATH: env.PATH },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
    maxBuffer: 16 * 1024 * 1024,
  });
  const output = `${r.stdout || ''}\n${r.stderr || ''}`;
  if (r.error && (r.error.code === 'ETIMEDOUT' || r.signal)) return { rc: 124, timedOut: true, output };
  if (r.error) return { rc: 127, timedOut: false, output: output || String(r.error.message || '') };
  if (r.signal) return { rc: 124, timedOut: true, output };
  return { rc: typeof r.status === 'number' ? r.status : 1, timedOut: false, output };
}

function runAcceptance(commands, cwd, topicDir, label) {
  const deadline = Date.now() + TIMEOUT_MS;
  let aggregate = 0;
  let timedOut = false;
  const exitCodes = [];
  let output = '';
  for (let i = 0; i < commands.length; i++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) { timedOut = true; aggregate = 124; exitCodes.push(124); break; }
    const envDir = path.join(topicDir, 'env', `${label}-${i}`);
    const res = runCommand(commands[i], cwd, childEnv(envDir), remaining);
    exitCodes.push(res.rc);
    output = res.output || '';
    if (res.timedOut) timedOut = true;
    if (res.rc !== 0) { aggregate = res.rc; break; }
  }
  return { rc: aggregate, timedOut, exitCodes, output };
}

function acceptanceCommands(testFiles) {
  return testFiles.map((file) => (file.endsWith('.test.sh') ? ['bash', file] : ['node', '--test', file]));
}

function isNetworkRed(output) {
  return NETWORK_RED_RE.test(String(output || ''));
}

function verifyTopic(repo, baseSha, solutionSha, testFiles, commands, workDir, taskId, repoId) {
  const topicDir = fs.mkdtempSync(path.join(workDir, `topic-${repoId}-${taskId}-`));
  try {
    const baseDir = path.join(topicDir, 'base');
    const solutionDir = path.join(topicDir, 'solution');
    exportCommit(repo, baseSha, baseDir);
    overlayTests(repo, solutionSha, baseDir, testFiles);
    exportCommit(repo, solutionSha, solutionDir);

    let baseRc = 0;
    if (process.env.ROLEKIT_TOPICS_MUTANT_BASE_MUST_FAIL_OFF === '1') {
      baseRc = 0;
    } else {
      const baseRun = runAcceptance(commands, baseDir, topicDir, 'base');
      if (baseRun.timedOut) {
        return { reason: 'acceptance_timeout', exitCodes: { base: baseRun.exitCodes, solution: null } };
      }
      baseRc = baseRun.rc;
      if (baseRc === 0) {
        return { reason: 'base_passed', exitCodes: { base: 0, solution: null } };
      }
    }

    const sol1 = runAcceptance(commands, solutionDir, topicDir, 'solution1');
    if (sol1.timedOut) {
      return { reason: 'acceptance_timeout', exitCodes: { base: baseRc, solution: sol1.exitCodes } };
    }
    if (sol1.rc !== 0) {
      return {
        reason: isNetworkRed(sol1.output) ? 'solution_red' : 'solution_failed',
        exitCodes: { base: baseRc, solution: sol1.exitCodes },
      };
    }
    const sol2 = runAcceptance(commands, solutionDir, topicDir, 'solution2');
    if (sol2.timedOut) {
      return { reason: 'acceptance_timeout', exitCodes: { base: baseRc, solution: [sol1.rc, ...sol2.exitCodes] } };
    }
    if (sol2.rc !== 0) {
      return {
        reason: 'solution_unstable',
        exitCodes: { base: baseRc, solution: [sol1.rc, sol2.rc] },
      };
    }

    return {
      ok: true,
      exitCodes: { base: baseRc, solution: [sol1.rc, sol2.rc] },
    };
  } finally {
    fs.rmSync(topicDir, { recursive: true, force: true });
  }
}

const STAGE_DROP_RANK = {
  no_failure_or_rework: 0,
  no_merged_solution: 1,
  no_merge_base: 2,
  no_changes: 3,
  docs_or_tests_only: 3,
  too_many_lines: 4,
  no_test_files: 5,
  no_brief: 6,
  verification_error: 7,
  acceptance_timeout: 7,
  base_passed: 7,
  solution_failed: 7,
  solution_red: 7,
  solution_unstable: 7,
};

function stageRankForReason(reason) {
  return Object.prototype.hasOwnProperty.call(STAGE_DROP_RANK, reason) ? STAGE_DROP_RANK[reason] : 7;
}

function buildStageCounts(taskIds, eliminated, eligible, unverifiedCandidates) {
  const counts = {
    input: taskIds.length,
    processed: eliminated.length + eligible.length,
    failure_eligible: 0,
    has_solution: 0,
    has_merge_base: 0,
    has_changes: 0,
    within_line_limit: 0,
    has_test_files: 0,
    has_brief: 0,
    verified: eligible.length,
    unverified: unverifiedCandidates,
  };
  const bump = (rank) => {
    if (rank >= 1) counts.failure_eligible += 1;
    if (rank >= 2) counts.has_solution += 1;
    if (rank >= 3) counts.has_merge_base += 1;
    if (rank >= 4) counts.has_changes += 1;
    if (rank >= 5) counts.within_line_limit += 1;
    if (rank >= 6) counts.has_test_files += 1;
    if (rank >= 7) counts.has_brief += 1;
  };
  for (const record of eliminated) bump(stageRankForReason(record.reason));
  for (let i = 0; i < eligible.length; i++) bump(8);
  return counts;
}

function buildOutput(taskIds, eliminated, eligible, judged, count) {
  const sortedEligible = [...eligible].sort((a, b) => {
    const c = a.task_id.localeCompare(b.task_id);
    return c !== 0 ? c : a.repo.localeCompare(b.repo);
  });
  const topics = sortedEligible.slice(0, count);
  const stats = {};
  const eliminatedCounts = new Map();
  for (const rec of eliminated) {
    eliminatedCounts.set(rec.reason, (eliminatedCounts.get(rec.reason) || 0) + 1);
  }
  for (const reason of [...eliminatedCounts.keys()].sort()) stats[reason] = eliminatedCounts.get(reason);
  const sortedEliminated = [...eliminated].sort((a, b) => {
    const c = a.task_id.localeCompare(b.task_id);
    return c !== 0 ? c : a.reason.localeCompare(b.reason);
  });
  const unverifiedCandidates = taskIds.filter((id) => !judged.has(id)).length;
  return {
    selection_rule_version: SELECTION_RULE_VERSION,
    topics,
    eliminated: sortedEliminated,
    elimination_stats: stats,
    stage_counts: buildStageCounts(taskIds, sortedEliminated, sortedEligible, unverifiedCandidates),
    unverified_candidates: unverifiedCandidates,
  };
}

function writeOutput(outPath, output) {
  const resolved = path.resolve(outPath);
  const outDir = path.dirname(resolved);
  fs.mkdirSync(outDir, { recursive: true });
  const tmp = path.join(
    outDir,
    `.${path.basename(resolved)}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`,
  );
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(output, null, 2)}\n`);
    fs.renameSync(tmp, resolved);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch (_e) { /* ignore cleanup failure */ }
    throw error;
  }
}

function loadResumeState(outPath, taskIds) {
  let prior;
  try {
    prior = JSON.parse(fs.readFileSync(outPath, 'utf8'));
  } catch (_e) {
    return null;
  }
  if (!prior || typeof prior !== 'object' || Array.isArray(prior)) return null;
  if (prior.selection_rule_version !== SELECTION_RULE_VERSION) {
    return { versionMismatch: true, priorVersion: prior.selection_rule_version };
  }
  const known = new Set(taskIds);
  const eliminated = [];
  const topics = [];
  const seen = new Set();
  if (Array.isArray(prior.eliminated)) {
    for (const rec of prior.eliminated) {
      if (!rec || typeof rec !== 'object') continue;
      if (typeof rec.task_id !== 'string' || typeof rec.reason !== 'string') continue;
      if (!known.has(rec.task_id) || seen.has(rec.task_id)) continue;
      seen.add(rec.task_id);
      eliminated.push(rec);
    }
  }
  if (Array.isArray(prior.topics)) {
    for (const topic of prior.topics) {
      if (!topic || typeof topic !== 'object') continue;
      if (typeof topic.task_id !== 'string') continue;
      if (!known.has(topic.task_id) || seen.has(topic.task_id)) continue;
      seen.add(topic.task_id);
      topics.push(topic);
    }
  }
  return { versionMismatch: false, eliminated, topics };
}

function progress(index, total, taskId, status) {
  process.stderr.write(`select-topics: [${index + 1}/${total}] ${taskId} ${status}\n`);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const bwrapError = bwrapProbe();
  if (bwrapError) {
    process.stderr.write(`select-topics: ${bwrapError}\n`);
    process.exit(2);
  }

  const groups = readManifests(opts.runs);
  const briefs = loadBriefs(opts.briefs);

  const repos = [];
  const seenRepoIds = new Map();
  for (const raw of opts.repos) {
    const dir = path.resolve(raw);
    if (!resolveCommit(dir, 'HEAD')) usageError(`--repo is not a usable git repository: ${raw}`);
    let id = path.basename(dir);
    if (seenRepoIds.has(id)) {
      let n = seenRepoIds.get(id) + 1;
      while ([...seenRepoIds.keys()].includes(`${id}#${n}`)) n++;
      seenRepoIds.set(id, n);
      id = `${id}#${n}`;
    } else {
      seenRepoIds.set(id, 0);
    }
    repos.push({ dir, id, identity: repoIdentity(dir) });
  }
  repos.sort((a, b) => a.id.localeCompare(b.id));

  const workExisted = fs.existsSync(opts.work);
  fs.mkdirSync(opts.work, { recursive: true });
  const workDir = path.resolve(opts.work);

  const taskIds = [...groups.keys()].sort();
  const eliminated = [];
  const eligible = [];
  const judged = new Set();
  if (opts.resume) {
    const prior = loadResumeState(opts.out, taskIds);
    if (prior && prior.versionMismatch) {
      const shown = prior.priorVersion === undefined ? 'unversioned' : String(prior.priorVersion);
      process.stderr.write(`select-topics: output selection rule version mismatch (prior ${shown}, current ${SELECTION_RULE_VERSION}); re-evaluating all tasks\n`);
    }
    if (prior && !prior.versionMismatch) {
      for (const rec of prior.eliminated) {
        eliminated.push(rec);
        judged.add(rec.task_id);
      }
      for (const topic of prior.topics) {
        eligible.push(topic);
        judged.add(topic.task_id);
      }
    }
  }

  const writeCheckpoint = () => {
    writeOutput(opts.out, buildOutput(taskIds, eliminated, eligible, judged, opts.count));
  };

  const recordElimination = (taskId, reason, values = {}) => {
    eliminated.push({ task_id: taskId, reason, ...values });
    judged.add(taskId);
    writeCheckpoint();
  };

  try {
    for (let index = 0; index < taskIds.length; index++) {
      const taskId = taskIds[index];
      if (judged.has(taskId)) {
        progress(index, taskIds.length, taskId, 'skipped (resume)');
        continue;
      }
      if (eligible.length >= opts.count) break;
      progress(index, taskIds.length, taskId, 'evaluating');

      const attempts = groups.get(taskId);
      const fail = failureInfo(attempts);
      if (!fail.eligible) {
        recordElimination(taskId, 'no_failure_or_rework', { failure_kinds: fail.kinds });
        progress(index, taskIds.length, taskId, 'eliminated no_failure_or_rework');
        continue;
      }

      const identities = new Set(attempts.map((m) => m.repo_identity).filter((x) => typeof x === 'string'));
      const orderedRepos = [...repos].sort((a, b) => {
        const am = a.identity && identities.has(a.identity) ? 0 : 1;
        const bm = b.identity && identities.has(b.identity) ? 0 : 1;
        if (am !== bm) return am - bm;
        return a.id.localeCompare(b.id);
      });

      let chosen = null;
      for (const repo of orderedRepos) {
        const trunk = resolveTrunk(repo.dir, attempts, opts.trunk);
        if (!trunk) continue;
        const sol = findSolution(repo.dir, attempts, trunk.sha, taskId);
        if (!sol.solution) continue;
        chosen = { repo, trunk, solution: sol.solution };
        break;
      }
      if (!chosen) {
        recordElimination(taskId, 'no_merged_solution');
        progress(index, taskIds.length, taskId, 'eliminated no_merged_solution');
        continue;
      }

      const { repo, trunk, solution } = chosen;
      const baseSha = findFork(repo.dir, solution, trunk.sha, attempts);
      if (!baseSha) {
        recordElimination(taskId, 'no_merge_base', { solution_sha: solution });
        progress(index, taskIds.length, taskId, 'eliminated no_merge_base');
        continue;
      }

      const diff = numstatDiff(repo.dir, baseSha, solution);
      if (!diff) {
        recordElimination(taskId, 'no_merge_base', { solution_sha: solution });
        progress(index, taskIds.length, taskId, 'eliminated no_merge_base');
        continue;
      }
      const diffValues = {
        changed_files: diff.files.length,
        changed_lines: diff.productLines,
        total_changed_lines: diff.lines,
      };
      if (diff.files.length === 0) {
        recordElimination(taskId, 'no_changes', diffValues);
        progress(index, taskIds.length, taskId, 'eliminated no_changes');
        continue;
      }
      if (diff.files.every((f) => isDocPath(f) || isTestPath(f))) {
        recordElimination(taskId, 'docs_or_tests_only', diffValues);
        progress(index, taskIds.length, taskId, 'eliminated docs_or_tests_only');
        continue;
      }
      if (diff.productLines > MAX_CHANGED_LINES) {
        recordElimination(taskId, 'too_many_lines', { ...diffValues, limit: MAX_CHANGED_LINES });
        progress(index, taskIds.length, taskId, `eliminated too_many_lines lines=${diff.productLines} total=${diff.lines}`);
        continue;
      }

      const testFiles = changedTestFiles(repo.dir, baseSha, solution);
      if (testFiles.length === 0) {
        recordElimination(taskId, 'no_test_files', diffValues);
        progress(index, taskIds.length, taskId, 'eliminated no_test_files');
        continue;
      }

      const brief = findBrief(briefs, taskId);
      if (!brief) {
        recordElimination(taskId, 'no_brief', diffValues);
        progress(index, taskIds.length, taskId, 'eliminated no_brief');
        continue;
      }

      const commands = acceptanceCommands(testFiles);
      let verified;
      try {
        verified = verifyTopic(repo.dir, baseSha, solution, testFiles, commands, workDir, taskId, repo.id);
      } catch (error) {
        recordElimination(taskId, 'verification_error', {
          ...diffValues,
          error: String(error && error.message ? error.message : error),
        });
        progress(index, taskIds.length, taskId, 'eliminated verification_error');
        continue;
      }
      if (!verified.ok) {
        recordElimination(taskId, verified.reason, {
          ...diffValues,
          exit_codes: verified.exitCodes,
        });
        progress(index, taskIds.length, taskId, `eliminated ${verified.reason}`);
        continue;
      }

      eligible.push({
        id: `${repo.id}:${taskId}`,
        task_id: taskId,
        repo: repo.id,
        base_sha: baseSha,
        solution_sha: solution,
        test_files: testFiles,
        acceptance: commands,
        brief: { path: brief.path, sha256: brief.sha256 },
        changed_files: diff.files.length,
        changed_lines: diff.productLines,
        total_changed_lines: diff.lines,
        failure_kinds: fail.kinds,
        exit_codes: verified.exitCodes,
      });
      judged.add(taskId);
      writeCheckpoint();
      progress(index, taskIds.length, taskId, `selected lines=${diff.productLines} total=${diff.lines}`);
    }
  } finally {
    if (!workExisted) {
      try { fs.rmdirSync(workDir); } catch (_e) { /* leave if caller populated it */ }
    }
  }

  const output = buildOutput(taskIds, eliminated, eligible, judged, opts.count);
  writeOutput(opts.out, output);
  process.exit(output.topics.length < opts.count ? 3 : 0);
}

main();
