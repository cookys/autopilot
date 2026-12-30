'use strict';
/**
 * new-mechanism-gate.js — M6 merge gate: a NEW MECHANISM in a managed path needs a review.
 * A missing Plan: trailer alone only warns (no_plan_warn, PM ruling 01MB45ZRDN3CM84Y7Z7XDV6Z7F);
 * Mode E of scripts/check-phase-review-receipt.js (`--mech-gate`). Plan: pm knowledge/plans/2026-12-02-mechanize-backlog-gates.md#M6.
 *
 * Managed paths come from the gate's own fixed config (scripts/lib/managed-paths.json, read from the BASE side so a
 * change cannot widen its own exemption). New mechanism = in a managed non-test file: (a) a new file, (b) a net-new
 * blocking branch, (c) a net-new automatic action call, (d) any change to the config file itself (even one deleted line).
 * Then the merge needs `Plan: <repo>:<path>@<sha>#<id>` and a receipt (lineage + per-file path/mode/before/after blob),
 * or `Fix-of:` (C5: the target task/commit must exist — a missing target blocks; the gate opens no follow-up
 * ticket and only reports `urgent` for (b)/(c)/(d)).
 * The Plan trailer may also be a 26-char task id (PM ruling 01MAZJYBR1BK0DGWA8433NCS1A): when the ticket itself
 * states a goal (a body line starting 目標/Goal), a scope (a body line starting 範圍/Scope, # / - / blank allowed
 * at line start) and at least one executable (cmd) done_when item, the merge passes without a plan page. The gate
 * re-reads the task with `fleet task show <id> --json` at merge time (a failed or truncated read, an absent task,
 * or a payload that is not that task's JSON blocks); each missing condition blocks and names what is missing.
 * No plan repo, no lineage, no scope coverage; the receipt mech-receipt-<id>.json is still required and judged as
 * before (impl_review names the task id as mechanism id, files match the change). A full ref and a task id may
 * hang on the same message; each id is checked on its own.
 * One merge may hang several ids: more `Plan:` lines, or comma-separated full refs on one line. Each id is checked
 * on its own (own receipt mech-receipt-<id>.json in the ledger, own lineage, own approval) and the changed files must
 * be covered by the union of the ids' scopes. A block names the id; an empty or malformed ref blocks; a repeated ref
 * counts once; an explicit --receipt serves one id only.
 * impl_review.basis "pm_adjudicated" counts as "implements" only when generation is an integer >= the
 * hetero-loops generation cap (repair-recheck GENERATION_CAP; the receipt's generation_cap must equal it),
 * pm_msg is a 26-char ULID and follows_task is a 26-char ULID. Shortfalls are
 * pm_adjudication_generation_not_at_cap, pm_adjudication_no_ruling, pm_adjudication_no_follows.
 * Any other basis still needs verdict "implements".
 * A same-message `PM-Cap-Ruling:` of a 26-char ULID is echoed in the result and the audit row.
 * The gate's own failure is fail-open (C1): exit 0 and a patrol notice.
 * The plan repo comes from the Plan trailer's <repo> prefix. When the prefix equals gateCfg.repo, that repo
 * is the gated repo root (--repo-root), whatever the configured path says. Any other prefix uses the
 * configured path only when its directory name matches: basename with a trailing ".git" removed, and for
 * a path ending in /.git the parent name, same rule. Prefix "pm" also matches "pm-fleet"
 * (PLAN_REPO_NAME_ALIASES). The configured path is, in order, --plan-repo-root, then AUTOPILOT_PLAN_REPO,
 * then the string m6.plan_repo in the operator config (configPath({ env, home })). No match, or no
 * configured path, is plan_repo_unreadable; the detail names the prefix and the configured path, then
 * says how to set AUTOPILOT_PLAN_REPO or m6.plan_repo. A missing config file, invalid JSON, or a
 * non-string or empty m6.plan_repo is "not configured", never a gate_error.
 * PM ruling M6-1 stays for a repo that is not in this file's plan_registered_repos: plan_repo_unreadable
 * fails open and the audit row records repo and sha. A registered repo (config `repo` listed in
 * DEFAULT_CONFIG.plan_registered_repos, not in the pushed copy) blocks on plan_repo_unreadable in every
 * mode, not only --push. A receipt that is not a plain object with an array `files` is receipt_invalid
 * in every mode.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const stopLib = require('../../hooks/stop-aggregator-lib');
const { classifyFleetRead } = require('./pm-readback');
const { configPath } = require('./config-path');
const { GENERATION_CAP, generationCapFor } = require('./repair-recheck');
const { verifyConvergenceBlock } = require('./loop-convergence');

// Appended to every plan_repo_unreadable detail. Placeholders only; never a real local path.
const PLAN_REPO_HINT = 'Set AUTOPILOT_PLAN_REPO to a local clone of the plan repo: export AUTOPILOT_PLAN_REPO="<path-to-plan-repo-clone>", or set {"m6":{"plan_repo":"<path-to-plan-repo-clone>"}} in ~/.autopilot/config.json';

const GATE = 'm6-merge-gate';
const ZERO = /^0+$/;
// Directory-name alias for a Plan trailer prefix. Not managed-paths.json: that file is itself a gated mechanism.
const PLAN_REPO_NAME_ALIASES = { pm: 'pm-fleet' };
const ULID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const DEFAULT_CONFIG = JSON.parse(fs.readFileSync(path.join(__dirname, 'managed-paths.json'), 'utf8'));

class Block extends Error { constructor(reason, detail) { super(detail || reason); this.reason = reason; this.detail = detail || ''; } }

// A git hook runs with GIT_DIR (and friends) pointing at the pushing repo; `git -C <other>` would still use it.
// Every variable that picks the repository location or its object/ref sources (incl. the push quarantine).
const GIT_REPO_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX',
  'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_QUARANTINE_PATH', 'GIT_NAMESPACE',
  'GIT_CEILING_DIRECTORIES', 'GIT_SHALLOW_FILE', 'GIT_GRAFT_FILE', 'GIT_REPLACE_REF_BASE', 'GIT_NO_REPLACE_OBJECTS'];
function cleanGitEnv(env) {
  const e = { ...env };
  for (const k of GIT_REPO_ENV) delete e[k];
  return e;
}
function git(root, args, opts = {}) {
  const r = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts, env: cleanGitEnv(opts.env || process.env) });
  if (r.error) throw r.error;
  return r;
}
function gitOk(root, args) {
  const r = git(root, args);
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${(r.stderr || '').trim().slice(0, 200)}`);
  return r.stdout;
}

function loadConfig(root, base) {
  const r = git(root, ['show', `${base}:${DEFAULT_CONFIG.config_file}`]);
  if (r.status !== 0) return DEFAULT_CONFIG; // bootstrap: the change that introduces the config
  return JSON.parse(r.stdout);
}

const isManaged = (gateCfg, f) => gateCfg.managed.some((p) => f.startsWith(p)) && !gateCfg.non_managed_patterns.some((re) => new RegExp(re).test(f));

// Changed files base..tip: [{path, status, mode, before, after}] (before/after null when absent).
function changedFiles(root, base, tip) {
  const out = gitOk(root, ['diff', '--raw', '--no-abbrev', '-z', '-M', base, tip]);
  const parts = out.split('\0');
  const files = [];
  for (let i = 0; i < parts.length && parts[i]; i++) {
    const m = /^:(\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])(\d*)$/.exec(parts[i]);
    if (!m) throw new Error(`unparseable git diff --raw row: ${parts[i]}`);
    const status = m[5];
    const p1 = parts[++i];
    const p2 = (status === 'R' || status === 'C') ? parts[++i] : p1;
    files.push({ path: p2, oldPath: p1, status, mode: ZERO.test(m[4]) ? m[1] : m[2], before: ZERO.test(m[3]) ? null : m[3], after: ZERO.test(m[4]) ? null : m[4], similar100: m[6] === '100' });
  }
  return files;
}

const COMMENT = /^\s*(\/\/|#|\*|\/\*)/;
function matchCount(lines, res) {
  return lines.filter((l) => !COMMENT.test(l) && res.some((re) => re.test(l))).length;
}
// Net-new count of lines matching the patterns in one file's patch (added minus removed).
function netNew(root, base, tip, f, patterns) {
  const res = patterns.map((p) => new RegExp(p));
  const diff = gitOk(root, ['diff', '-U0', '--no-color', base, tip, '--', f.oldPath, f.path]);
  const added = []; const removed = [];
  for (const l of diff.split('\n')) {
    if (l.startsWith('+++') || l.startsWith('---')) continue;
    if (l.startsWith('+')) added.push(l.slice(1)); else if (l.startsWith('-')) removed.push(l.slice(1));
  }
  return matchCount(added, res) - matchCount(removed, res);
}

// Pure-ish detector: which new-mechanism forms appear in this change. Returns {kinds:{a,b,c,d}, files, managed}.
function detect(root, base, tip, gateCfg) {
  const all = changedFiles(root, base, tip);
  const files = all.filter((f) => isManaged(gateCfg, f.path) || f.path === gateCfg.config_file);
  const kinds = { a: [], b: [], c: [], d: [] };
  for (const f of files) {
    if (f.path === gateCfg.config_file || f.oldPath === gateCfg.config_file) { kinds.d.push(f.path); continue; }
    if (f.status === 'A' || f.status === 'C') kinds.a.push(f.path); // a new file is also scanned for (b)/(c): they decide urgency
    if (f.status === 'R' && f.similar100) continue;
    if (f.status === 'D') continue;
    if (netNew(root, base, tip, f, gateCfg.block_branch_patterns) > 0) kinds.b.push(f.path);
    if (netNew(root, base, tip, f, gateCfg.auto_action_patterns) > 0) kinds.c.push(f.path);
  }
  const isNew = Object.values(kinds).some((v) => v.length);
  return { kinds, files, isNew };
}


// ---- relocation (extract-to-lib / file move) exemption ----
// A kind-a new file whose content mostly comes from lines the same diff deletes (extract a lib, move a file)
// and whose diff adds no new blocking path is log-only, not a no_plan block (PM rulings 01MA5WY6ES, 01MA5Y4G43, 01MA60H8R4).
const RELOCATION_MIN_RATIO = 0.5;
const BLOCK_PATH_RE = [/\bexit\s+[1-9]/, /process\.exit\(\s*[1-9]/, /\bdeny\b/i, /\bblock\b/i];

// Pure: diff text (`git diff -U0 --no-renames`) -> {added: {path: [lines]}, removed: [lines], removedByFile: {path: [lines]}}.
function parseDiffLines(diffText) {
  const added = {}; const removed = []; const removedByFile = {}; let cur = null; let old = null; let inHunk = false;
  for (const l of String(diffText).split('\n')) {
    if (l.startsWith('diff --git ')) { cur = null; old = null; inHunk = false; continue; }
    if (l.startsWith('@@ ')) { inHunk = true; continue; }
    if (!inHunk) {
      if (l.startsWith('--- ')) { const m = /^--- a\/(.*)$/.exec(l); old = m ? m[1] : null; if (old && !removedByFile[old]) removedByFile[old] = []; continue; }
      if (l.startsWith('+++ ')) { const m = /^\+\+\+ b\/(.*)$/.exec(l); cur = m ? m[1] : null; if (cur && !added[cur]) added[cur] = []; }
      continue; // file header lines (---, +++, index, mode, ...) are never content
    }
    if (l.startsWith('+') && cur) added[cur].push(l.slice(1));
    else if (l.startsWith('-')) { removed.push(l.slice(1)); if (old) removedByFile[old].push(l.slice(1)); }
  }
  return { added, removed, removedByFile };
}

// Pure: is this change a relocation? Returns {logOnly, reason}.
//   newFiles: kind-a paths; kinds: detect().kinds; cfgPatterns: extra regexes (gate block/auto-action patterns).
function classifyRelocation({ newFiles, kinds, added, removed, cfgPatterns = [] }) {
  const no = (reason) => ({ logOnly: false, reason });
  if (!newFiles || !newFiles.length) return no('no_new_file');
  if (kinds && kinds.d && kinds.d.length) return no('config_changed');
  // Blocking-path additions on an existing file cannot be a relocation: only new files may be flagged.
  const nf = new Set(newFiles);
  if (kinds && [...(kinds.b || []), ...(kinds.c || [])].some((f) => !nf.has(f))) return no('existing_file_blocking');
  const left = new Map();
  for (const l of removed) { const t = l.trim(); if (t) left.set(t, (left.get(t) || 0) + 1); }
  const fresh = []; // added lines with no deleted twin in the diff
  let ratioOk = true;
  // New files first; only new files may consume deleted lines, every other added line is fresh.
  const entries = Object.entries(added).sort(([a], [b]) => (nf.has(b) ? 1 : 0) - (nf.has(a) ? 1 : 0));
  for (const [f, lines] of entries) {
    let total = 0; let moved = 0;
    for (const l of lines) {
      const t = l.trim(); if (!t) continue;
      total++;
      if (nf.has(f) && left.get(t) > 0) { left.set(t, left.get(t) - 1); moved++; } else fresh.push(l);
    }
    if (newFiles.includes(f) && !(total > 0 && moved / total > RELOCATION_MIN_RATIO)) ratioOk = false;
  }
  for (const f of newFiles) if (!added[f]) ratioOk = false;
  if (!ratioOk) return no('not_relocation');
  const res = [...BLOCK_PATH_RE, ...cfgPatterns];
  if (fresh.some((l) => !COMMENT.test(l) && res.some((re) => re.test(l)))) return no('new_block_path');
  return { logOnly: true, reason: 'relocation_no_new_block_path' };
}

// ---- test-only exemption ----
// A change whose every flagged file is a pure test file (test-*.sh, *.test.sh, *.test.js, under hooks/tests/) that no
// non-test file references (no hook/gate/script calls it) is not a new mechanism (PM ruling 01MA63E4GQ). Log-only.
const TEST_FILE_RE = [/(^|\/)test-[^/]*\.sh$/, /\.test\.(sh|js)$/, /(^|\/)hooks\/tests\//];
const isTestFile = (f) => TEST_FILE_RE.some((re) => re.test(f));

// A product path can reach the live binary: not a test file, not prose (*.md, docs/), not
// agent-local state (.autopilot/). Shared with lib/stage-event.js — a merge whose every
// changed path is test/docs parks no release wait and auto-closes (obsnorel-1224); the M6
// relocation verdict uses the same predicate, so there is exactly one copy of the list.
const isProductPath = (p) => !isTestFile(p) && !/\.md$/.test(p) && !/^docs\//.test(p) && !/^\.autopilot\//.test(p);

// Pure: kinds -> {logOnly, reason}; `referenced(path)` says whether a non-test file calls it.
function classifyTestOnly({ kinds, referenced = () => false }) {
  const no = (reason) => ({ logOnly: false, reason });
  if (!kinds || (kinds.d && kinds.d.length)) return no('config_changed');
  const flagged = [...new Set([...(kinds.a || []), ...(kinds.b || []), ...(kinds.c || [])])];
  if (!flagged.length) return no('no_flagged_file');
  if (!flagged.every(isTestFile)) return no('non_test_file');
  if (flagged.some((f) => referenced(f))) return no('test_referenced_by_gate');
  return { logOnly: true, reason: 'test_only_not_called' };
}

function testOnlyVerdict({ root, tip, det }) {
  try {
    const referenced = (f) => {
      const base = f.split('/').pop();
      // Also the extensionless forms node resolves: require('./tests/helper'), require('./foo.test'), require('./tests/sub') for sub/index.js.
      const tokens = new Set([base]);
      if (/\.js$/.test(base)) {
        const stem = base.replace(/\.js$/, ''); tokens.add(stem);
        const dir = f.split('/').slice(0, -1);
        if (stem === 'index' && dir.length) { tokens.add(dir[dir.length - 1]); }
        const ti = f.indexOf('tests/');
        if (ti >= 0) tokens.add(f.slice(ti).replace(/\.js$/, ''));
      }
      const r = git(root, ['grep', '-lF', ...[...tokens].flatMap((t) => ['-e', t]), tip, '--']);
      if (r.error || (r.status !== 0 && r.status !== 1)) throw new Error('git grep failed');
      return r.stdout.split('\n').filter(Boolean).map((l) => l.slice(l.indexOf(':') + 1))
        .some((p) => p !== f && !isTestFile(p) && !/\.md$/.test(p) && !/^docs\//.test(p) && !/^\.autopilot\//.test(p));
    };
    return classifyTestOnly({ kinds: det.kinds, referenced });
  } catch (e) { return { logOnly: false, reason: 'test_only_check_error' }; }
}

// ---- trailers ----
function trailer(msg, key) {
  const m = new RegExp(`^${key}:[ \\t]*(.+?)[ \\t]*$`, 'mi').exec(msg || '');
  return m ? m[1] : null;
}
// Every `Plan:` line of a message, in order. `raws` are the comma-separated refs of the lines that
// carry a value (same line shape as trailer()); `empty` is true when some `Plan:` line has nothing after the colon.
// An empty line beside a real ref is never dropped: the caller blocks on it.
function planTrailers(msg) {
  const re = new RegExp('^Plan:[ \\t]*(.+?)[ \\t]*$', 'gmi');
  const raws = []; let empty = false; let m;
  // A line that is one ref already (a path may contain a comma), or has no comma at all, stays one raw
  // value, byte for byte as trailer() returns it; anything else with a comma is a list of full refs.
  while ((m = re.exec(msg || ''))) raws.push(...(PLAN_RE.test(m[1]) || !m[1].includes(',') ? [m[1]] : m[1].split(',').map((s) => s.trim())));
  if (/^Plan:$/mi.test(msg || '')) empty = true;
  return { raws, empty };
}
// A Block raised while checking one of several plan ids names that id. A single id is untouched.
function withPlanTag(multi, id, fn) {
  try { return fn(); } catch (e) {
    if (multi && e instanceof Block) e.detail = `${id}: ${e.detail}`;
    throw e;
  }
}
// Cross-repo plan reference: `Plan-Ref: <repo>/<path>@<sha>` (repo name, repo-relative path, 7-40 hex sha).
const PLAN_REF_RE = /^[A-Za-z0-9._-]+\/[^@\s#]+@[0-9a-f]{7,40}$/;
// Known plan repos; Plan-Ref only passes for these repos and a path under docs/plans/ or project/plans/ (no `..`).
const PLAN_REF_REPOS = new Set(['fleet', 'hangar', 'autopilot', 'hippo', 'codeforge', 'alfred', 'lab']);
function planRefOk(ref) {
  if (!ref || !PLAN_REF_RE.test(ref)) return false;
  const body = ref.slice(0, ref.lastIndexOf('@'));
  const i = body.indexOf('/');
  const repo = body.slice(0, i), rel = body.slice(i + 1);
  if (!PLAN_REF_REPOS.has(repo)) return false;
  if (rel.split('/').includes('..')) return false;
  return /^(docs|project)\/plans\/[^/]/.test(rel);
}
const PLAN_RE = /^([A-Za-z0-9._-]+):([^@\s#]+)@([0-9a-f]{7,40})#([A-Za-z0-9_-]+)$/;

// ---- plan scope block ----
function scopeBlock(text) {
  const re = /```ya?ml\n([\s\S]*?)```/g; let m;
  while ((m = re.exec(text))) if (/^scope:/m.test(m[1])) return { start: m.index, end: m.index + m[0].length, body: m[1] };
  return null;
}
function parseScope(text) {
  const b = scopeBlock(text); const items = [];
  if (!b) return items;
  for (const l of b.body.split('\n')) {
    const m = /^\s*-\s*\{\s*id:\s*([\w-]+)\s*,\s*repo:\s*([\w-]+)\s*,\s*paths:\s*\[([^\]]*)\]\s*\}/.exec(l);
    if (m) items.push({ id: m[1], repo: m[2], paths: m[3].split(',').map((s) => s.trim()).filter(Boolean) });
  }
  return items;
}
const withoutScope = (text) => { const b = scopeBlock(text); return b ? text.slice(0, b.start) + text.slice(b.end) : text; };

function readReceipt(file) {
  let receipt;
  try { receipt = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { throw new Block('receipt_missing', `${file}: ${e.code || e.message}`); }
  if (receipt === null || typeof receipt !== 'object' || Array.isArray(receipt) || !Array.isArray(receipt.files)) {
    throw new Block('receipt_invalid', 'receipt must be a plain object with an array files');
  }
  return receipt;
}

function planRepoBasename(p) {
  const resolved = path.resolve(p);
  const base = path.basename(resolved);
  const named = base === '.git' ? path.basename(path.dirname(resolved)) : base;
  return named.replace(/\.git$/, '');
}

// Trailer prefix picks the plan repo. gateCfg.repo (autopilot) is always the gated root.
// Seat default after the flag and AUTOPILOT_PLAN_REPO. Missing file, bad JSON, or a non-string/empty
// m6.plan_repo means not configured. Never throws: a throw here would become gate_error (fail-open).
function planRepoFromConfig(env) {
  try {
    const opts = { env };
    if (env.HOME) opts.home = env.HOME;
    const parsed = JSON.parse(fs.readFileSync(configPath(opts), 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const c = parsed.m6;
    if (!c || typeof c !== 'object' || Array.isArray(c)) return null;
    if (typeof c.plan_repo !== 'string' || c.plan_repo === '') return null;
    return c.plan_repo;
  } catch {
    return null;
  }
}

function configuredPlanRepo(flags, env) {
  if (flags['plan-repo-root']) return flags['plan-repo-root'];
  if (env.AUTOPILOT_PLAN_REPO) return env.AUTOPILOT_PLAN_REPO;
  return planRepoFromConfig(env);
}

function resolvePlanRepo(prefix, gateCfg, root, configured) {
  if (prefix === gateCfg.repo) return root;
  const name = configured ? planRepoBasename(configured) : '';
  const alias = PLAN_REPO_NAME_ALIASES[prefix];
  if (configured && (name === prefix || (alias !== undefined && name === alias))) return configured;
  throw new Block('plan_repo_unreadable', `plan repo prefix ${prefix} does not match configured path ${configured == null ? '' : configured}`);
}

function checkLineage({ plan, planRepo, receipt, ledger }) {
  if (!planRepo) throw new Block('plan_repo_unreadable', 'no --plan-repo-root / AUTOPILOT_PLAN_REPO given; plan lineage cannot be re-derived');
  const B = git(planRepo, ['rev-parse', '--verify', `${plan.sha}^{commit}`]);
  if (B.status !== 0) throw new Block('plan_repo_unreadable', `plan sha ${plan.sha} not found in ${planRepo}`);
  const Bsha = B.stdout.trim();
  if (!receipt.plan_base_sha) throw new Block('lineage_no_base', 'receipt has no plan_base_sha (trio-converged base A)');
  const Ar = git(planRepo, ['rev-parse', '--verify', `${receipt.plan_base_sha}^{commit}`]);
  if (Ar.status !== 0) throw new Block('lineage_base_unknown', `plan_base_sha ${receipt.plan_base_sha} not in plan repo`);
  const Asha = Ar.stdout.trim();
  if (git(planRepo, ['merge-base', '--is-ancestor', Asha, Bsha]).status !== 0) throw new Block('lineage_not_descendant', 'plan sha B does not descend from trio base A');
  const show = (sha) => { const r = git(planRepo, ['show', `${sha}:${plan.path}`]); if (r.status !== 0) throw new Block('plan_repo_unreadable', `${plan.path} missing at ${sha}`); return r.stdout; };
  const textA = show(Asha); const textB = show(Bsha);
  // trio record: the converged plan-artifact for A must hash-match the plan at A
  if (!receipt.trio_artifact) throw new Block('lineage_no_trio', 'receipt has no trio_artifact');
  let art; try { art = JSON.parse(fs.readFileSync(path.resolve(ledger, receipt.trio_artifact), 'utf8')); } catch (e) { throw new Block('lineage_no_trio', `trio_artifact unreadable: ${e.code || e.message}`); }
  if (art.plan_sha256 !== crypto.createHash('sha256').update(textA).digest('hex')) throw new Block('lineage_trio_mismatch', 'trio artifact plan_sha256 is not the plan at base A');
  if (Asha !== Bsha) {
    if (withoutScope(textA) !== withoutScope(textB)) throw new Block('lineage_outside_scope', 'A..B changes the plan outside its scope block');
    const sa = parseScope(textA); const sb = parseScope(textB);
    const idsA = new Set(sa.map((i) => i.id));
    for (const it of sb) if (!idsA.has(it.id)) throw new Block('lineage_new_id', `B adds mechanism id ${it.id}`);
    for (const it of sa) {
      const now = sb.filter((j) => j.id === it.id && j.repo === it.repo).flatMap((j) => j.paths);
      const lost = it.paths.filter((p) => !now.includes(p));
      if (lost.length) throw new Block('lineage_paths_removed', `B drops ${it.id}/${it.repo} paths ${lost.join(',')}`);
    }
    const r = receipt.single_review;
    if (!r || !r.reviewer || !/^(SHIP|SHIP-AS-IS|pass)$/.test(r.verdict || '') || !r.sha || !Bsha.startsWith(r.sha)) throw new Block('lineage_no_single_review', 'plan B has no single-family review receipt for exactly that sha');
  }
  return parseScope(textB);
}

function ulidOk(value) {
  return typeof value === 'string' && ULID_RE.test(value);
}

// PM adjudication at the generation cap stands in for verdict "implements". A non-adjudicated review is unchanged.
function implReviewAccepted(ir) {
  if (ir.basis !== 'pm_adjudicated') {
    if (ir.verdict !== 'implements') throw new Block('receipt_no_impl_review', 'impl_review must name a reviewer, verdict "implements" and this mechanism id');
    return;
  }
  // D9: policy_version absent = 1 (cap 2). Version 2 uses cap 5 and, per D8, also accepts an integer generation >= 2
  // whose RE-DERIVED outcome is `diverging` or a handoff `cap` (never a recorded claim alone).
  const version = ir.policy_version === undefined ? (ir.convergence ? 2 : 1) : ir.policy_version;
  if (version !== 1 && version !== 2) throw new Block('pm_adjudication_policy_version', `policy_version must be 1 or 2, got ${JSON.stringify(version)}`);
  const kind = ir.review_kind === 'plan' ? 'plan' : 'code';
  const cap = generationCapFor(version, kind);
  // A loop that ran past the cap (rounds before M1b lowered the code cap to 2) is adjudicated with its
  // real generation: at or past the cap stands, below it does not (PM ruling 01M9R13PXH).
  let atCap = Number.isInteger(ir.generation) && ir.generation_cap === cap && ir.generation >= cap;
  // A version-2 receipt that carries a convergence block always has it re-derived, at the cap or not.
  let derived = null;
  if (version === 2 && ir.convergence) {
    const checked = verifyConvergenceBlock(ir.convergence, { loopKind: kind });
    if (!checked.ok) throw new Block('pm_adjudication_convergence_mismatch', checked.mismatches.join('; '));
    if (ir.convergence.generation !== ir.generation) throw new Block('pm_adjudication_convergence_mismatch', `convergence block generation ${ir.convergence.generation} != receipt generation ${ir.generation}`);
    derived = checked.derived;
  }
  // Early handoff: only a re-derived diverging, or a cap whose re-derived reason is an unanswered / failed prior check.
  // A recorded caller_generation_cap or plan_growth_hard_stop is a claim, not evidence.
  if (!atCap && derived && Number.isInteger(ir.generation) && ir.generation >= 2 && ir.generation_cap === cap) {
    atCap = derived.outcome === 'diverging'
      || (derived.outcome === 'cap' && ['prior_checks_unanswered', 'refutation_fails'].includes(derived.handoff_reason));
  }
  if (!atCap) throw new Block('pm_adjudication_generation_not_at_cap', `pm_adjudicated needs generation >= ${cap} and generation_cap ${cap} (policy_version ${version})`);
  if (!ulidOk(ir.pm_msg)) throw new Block('pm_adjudication_no_ruling', 'pm_adjudicated needs pm_msg as a 26-char ULID');
  if (!ulidOk(ir.follows_task)) throw new Block('pm_adjudication_no_follows', 'pm_adjudicated needs follows_task as a 26-char ULID');
}

function checkReceipt({ receipt, planRaw, plan, gateCfg, files }) {
  if (receipt.plan !== planRaw) throw new Block('receipt_plan_mismatch', `receipt plan ${receipt.plan} != trailer ${planRaw}`);
  const ir = receipt.impl_review;
  if (!ir || !ir.reviewer || ir.mechanism_id !== plan.id) throw new Block('receipt_no_impl_review', 'impl_review must name a reviewer, verdict "implements" and this mechanism id');
  implReviewAccepted(ir);
  const want = new Map(files.map((f) => [f.path, f]));
  const have = new Map((receipt.files || []).map((f) => [f.path, f]));
  for (const p of want.keys()) if (!have.has(p)) throw new Block('receipt_files_mismatch', `changed managed file ${p} is not in the receipt`);
  for (const p of have.keys()) if (!want.has(p)) throw new Block('receipt_files_mismatch', `receipt lists ${p}, which this change does not touch`);
  for (const [p, f] of want) {
    const h = have.get(p);
    if (h.mode !== f.mode) throw new Block('receipt_mode_mismatch', `${p}: mode ${h.mode} != ${f.mode}`);
    if ((h.before || null) !== f.before) throw new Block('receipt_blob_mismatch', `${p}: before blob differs`);
    if ((h.after || null) !== f.after) throw new Block('receipt_blob_mismatch', `${p}: after blob differs`);
  }
}

function fleetRun(env, args) {
  const r = spawnSync(env.FLEET_BIN || 'fleet', args, { env, encoding: 'utf8', timeout: 30000, maxBuffer: 8 * 1024 * 1024 });
  const kind = classifyFleetRead(r);
  return {
    ok: kind.kind === 'ok',
    status: r.status,
    unknown: kind.kind === 'unknown',
    out: `${r.stdout || ''}`,
    err: `${r.stderr || ''}${r.signal ? ` signal ${r.signal}` : ''}`,
  };
}

// Fix-of a task that already has a Plan receipt in the ledger. The real receipt (m6-receipt.sh) has no fleet_task
// field: its `plan` (<repo>:<path>@<sha>#<id>) points at a plan file whose Fleet-Task trailer names the task.
// Load that plan file from the plan repo and compare; receipt.fleet_task (string or array) is an optional extra.
// Never guesses from paths.
function plannedFixOf(value, ledger, ctx) {
  if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(value || '') || !ledger) return null;
  let names; try { names = fs.readdirSync(ledger); } catch (e) { return null; }
  for (const n of names.filter((x) => /^mech-receipt-.*\.json$/.test(x)).sort()) {
    try {
      const r = JSON.parse(fs.readFileSync(path.join(ledger, n), 'utf8'));
      if (!r || typeof r.plan !== 'string') continue;
      if ([].concat(r.fleet_task || []).includes(value)) return { receipt: n, plan: r.plan };
      const m = PLAN_RE.exec(r.plan);
      if (!m || !ctx) continue;
      const planRepo = resolvePlanRepo(m[1], ctx.gateCfg, ctx.root, ctx.planRepo);
      const shown = git(planRepo, ['show', `${m[3]}:${m[2]}`]);
      if (shown.status === 0 && (/^Fleet-Task:[ \t]*([0-9A-HJKMNP-TV-Z]{26})\b/m.exec(shown.stdout) || [])[1] === value) return { receipt: n, plan: r.plan };
    } catch (e) { /* unreadable receipt or plan does not count */ }
  }
  return null;
}

function checkFixOf(value, root, env) {
  if (/^[0-9A-HJKMNP-TV-Z]{26}$/.test(value)) {
    const shown = fleetRun(env, ['task', 'show', value, '--json']);
    if (shown.unknown) {
      const tail = shown.err.trim().split('\n').pop() || '';
      throw new Block('fix_of_unknown', `狀態未知：Fix-of task ${value} 讀失敗或截斷${shown.status != null ? ` exit ${shown.status}` : ''}${tail ? `（${tail}）` : ''}。補救：重跑 fleet task show，或查 counts。`);
    }
    if (!shown.ok) throw new Block('fix_of_unknown', `Fix-of task ${value} does not exist`);
  } else if (/^[0-9a-f]{7,40}$/.test(value)) {
    if (git(root, ['cat-file', '-e', `${value}^{commit}`]).status !== 0) throw new Block('fix_of_unknown', `Fix-of commit ${value} does not exist`);
  } else throw new Block('fix_of_unknown', 'Fix-of must be a 26-char task id or a commit sha');
}

// ---- Plan: <task id> (PM ruling 01MAZJYBR1BK0DGWA8433NCS1A) ----
// A 26-char task id in the Plan trailer stands for a plan page when the ticket itself states a goal,
// a scope and an executable done_when. Everything is re-derived from the fleet at merge time; nothing
// on the merge message is trusted. No plan repo, no lineage, no scope coverage — but the receipt is
// still required and judged (impl_review names the task id as mechanism id, files match the change).
// Line start allows #, - and blank (markdown headings and bullets: "## 目標", "- 範圍：…").
const GOAL_LINE_RE = /^[ \t#-]*(目標|Goal)/;
const SCOPE_LINE_RE = /^[ \t#-]*(範圍|Scope)/;
// cmd-type = the machine-checkable `cmd <command> =~ <needle>` done_when shape (land-fields.js, the
// one refill-optin and the landing readback use). A free-text item that merely starts with a word is not one.
const DONE_WHEN_CMD_RE = /^cmd\s+(\S.*?)\s+=~\s*(\S.*?)\s*$/;
function isCmdLine(t) {
  return DONE_WHEN_CMD_RE.test(String(t || '').trim());
}
// Item texts of the real show shape (done_when is the counts object {total,checked}; the texts live in
// done_when_items as {text} objects or strings) and of the older shapes (done_when as an array or {items}).
function doneWhenItemTexts(task) {
  const of = (it) => (it && typeof it === 'object' ? String(it.text ?? '') : String(it ?? ''));
  const items = (v) => (Array.isArray(v) ? v : (v && typeof v === 'object' && Array.isArray(v.items) ? v.items : null));
  const out = [];
  for (const v of [task.done_when, task.done_when_items]) for (const it of items(v) || []) out.push(of(it));
  return out;
}
// fleet may print warning lines before the JSON: cut from the first { to the last, then check the
// payload is this task's object (same task_id check as pm-readback's showTask).
function taskShowTask(shown, id) {
  const s = String(shown.out || '');
  const i = s.indexOf('{'); const j = s.lastIndexOf('}');
  if (i < 0 || j <= i) return null;
  try {
    const t = JSON.parse(s.slice(i, j + 1));
    return t && typeof t === 'object' && !Array.isArray(t) && t.task_id === id ? t : null;
  } catch { return null; }
}
// Reads the task behind a `Plan: <task id>` trailer. Blocks (task_plan_unknown) on a failed or
// truncated read, an absent task, or an unparseable / mismatched payload; blocks (task_plan_incomplete)
// naming every missing condition: 目標/Goal line, 範圍/Scope line, executable (cmd) done_when item.
function loadTaskPlan(raw, env) {
  const shown = fleetRun(env, ['task', 'show', raw, '--json']);
  if (shown.unknown) {
    const tail = shown.err.trim().split('\n').pop() || '';
    throw new Block('task_plan_unknown', `狀態未知：Plan task ${raw} 讀失敗或截斷${shown.status != null ? ` exit ${shown.status}` : ''}${tail ? `（${tail}）` : ''}。補救：重跑 fleet task show，或查 counts。`);
  }
  if (!shown.ok) throw new Block('task_plan_unknown', `Plan task ${raw} does not exist`);
  const task = taskShowTask(shown, raw);
  if (!task) throw new Block('task_plan_unknown', `狀態未知：Plan task ${raw} 的 task show 輸出不是該單的 JSON（截斷或 task_id 不符）。補救：重跑 fleet task show。`);
  const missing = [];
  const lines = String(task.body || '').split('\n');
  if (!lines.some((l) => GOAL_LINE_RE.test(l))) missing.push('目標/Goal 行');
  if (!lines.some((l) => SCOPE_LINE_RE.test(l))) missing.push('範圍/Scope 行');
  if (!doneWhenItemTexts(task).some(isCmdLine)) missing.push('可執行（cmd）型 done_when 條件');
  if (missing.length) throw new Block('task_plan_incomplete', `Plan task ${raw} 缺：${missing.join('、')}`);
  return task;
}

function evaluate(opts, env) {
  const { root, base, tip } = opts;
  const gateCfg = loadConfig(root, base);
  const det = detect(root, base, tip, gateCfg);
  const files = det.files.filter((f) => f.path !== undefined);
  const result = { gate: GATE, kinds: Object.fromEntries(Object.entries(det.kinds).filter(([, v]) => v.length)), files: files.map((f) => f.path) };
  if (!det.isNew) return { ...result, result: 'pass', reason: 'no_new_mechanism' };
  try { return judge({ ...opts, gateCfg, det, files, result }, env); } catch (e) {
    if (e instanceof Block) e.result = result;
    e.repoName = gateCfg.repo;
    throw e;
  }
}

function registeredRepo(name) {
  return Array.isArray(DEFAULT_CONFIG.plan_registered_repos) && DEFAULT_CONFIG.plan_registered_repos.includes(name);
}

function tipSha(root, tip) {
  const r = git(root, ['rev-parse', '--verify', `${tip}^{commit}`]);
  return r.status === 0 ? r.stdout.trim() : String(tip);
}

function relocationVerdict({ root, base, tip, gateCfg, det }) {
  try {
    const { added, removedByFile } = parseDiffLines(gitOk(root, ['diff', '-U0', '--no-color', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/', base, tip]));
    const cfgPatterns = [...(gateCfg.block_branch_patterns || []), ...(gateCfg.auto_action_patterns || [])].map((p) => new RegExp(p));
    // Deleted lines only count as a relocation source when they come from product code: removals in tests, docs or
    // evidence cannot make a new production file look moved, nor cancel its new block-path lines.
    const removed = Object.entries(removedByFile).filter(([p]) => isProductPath(p)).flatMap(([, v]) => v);
    const addedProd = Object.fromEntries(Object.entries(added).filter(([p]) => det.kinds.a.includes(p) || isProductPath(p)));
    return classifyRelocation({ newFiles: det.kinds.a, kinds: det.kinds, added: addedProd, removed, cfgPatterns });
  } catch (e) { return { logOnly: false, reason: 'relocation_check_error' }; }
}

function judge({ root, base, tip, gateCfg, det, files, result, ...opts }, env) {
  const msg = opts.message || '';
  const subjects = isCommit(root, tip) && isAncestor(root, base, tip) ? gitOk(root, ['log', '--format=%s', `${base}..${tip}`]).split('\n').filter(Boolean) : [msg.split('\n')[0]];
  if (subjects.length && subjects.every((s) => /^Revert\b/.test(s))) return { ...result, result: 'pass', reason: 'revert' };
  const fixOf = trailer(msg, 'Fix-of');
  const { raws: planRaws, empty: planEmpty } = planTrailers(msg);
  const planRaw = planRaws.length ? planRaws[0] : null;
  const planRef = trailer(msg, 'Plan-Ref');
  // A blank `Plan:` line is malformed whichever way the message would otherwise pass, so it is judged here,
  // before the Plan-Ref / Fix-of early returns (those only apply to a message with no Plan: line that carries a value).
  if (planEmpty) throw new Block('plan_malformed', 'Plan must be <repo>:<path>@<sha>#<id> or a 26-char task id, got (empty Plan: line)');
  if (planRef && !planRaw && planRefOk(planRef)) return { ...result, result: 'pass', reason: 'plan_ref_external', plan_ref: planRef };
  if (fixOf && !planRaw) {
    const planned = plannedFixOf(fixOf, opts.receipt ? path.dirname(opts.receipt) : opts.ledger, { root, gateCfg, planRepo: opts.planRepo });
    if (planned) return { ...result, result: 'pass', reason: 'fix_of_planned', fix_of: fixOf, plan: planned.plan, receipt: planned.receipt };
    checkFixOf(fixOf, root, env);
    const urgent = det.kinds.b.length + det.kinds.c.length + det.kinds.d.length > 0;
    const ruling = trailer(msg, 'PM-Cap-Ruling');
    const base = { ...result, result: 'pass', reason: 'fix_of', fix_of: fixOf, urgent };
    if (ruling && /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(ruling)) {
      return { ...base, pm_cap_ruling: ruling };
    }
    return base;
  }
  if (!planRaw) {
    const reloc = relocationVerdict({ root, base, tip, gateCfg, det });
    if (reloc.logOnly) {
      process.stderr.write(`m6 log-only: ${reloc.reason} (new file mostly relocated from deleted lines, no new block path): ${det.kinds.a.join(', ')}\n`);
      return { ...result, result: 'pass', reason: 'm6_log_only_relocation', detail: reloc.reason };
    }
  }
  if (!planRaw) {
    const t = testOnlyVerdict({ root, tip, det });
    if (t.logOnly) {
      process.stderr.write(`m6 log-only: ${t.reason} (pure test file, not called by any hook/gate; source=test-only): ${[...det.kinds.a, ...det.kinds.b, ...det.kinds.c].join(', ')}\n`);
      return { ...result, result: 'pass', reason: 'm6_log_only_test_only', detail: t.reason };
    }
  }
  if (!planRaw) {
    // Missing Plan trailer alone no longer blocks (PM ruling 01MB45ZRDN3CM84Y7Z7XDV6Z7F):
    // a reviewed, test-green merge passes with a stderr warning naming the flagged files.
    // Plan trailer checks that do run (plan_malformed, plan_first, scope, receipt) are untouched.
    const flagged = [...new Set([...(det.kinds.a || []), ...(det.kinds.b || []), ...(det.kinds.c || []), ...(det.kinds.d || [])])];
    process.stderr.write(`m6 warning: no_plan (new mechanism without Plan: trailer): ${flagged.join(', ')}\n`);
    return { ...result, result: 'pass', reason: 'no_plan_warn' };
  }
  // One merge may hang several plan ids: several `Plan:` lines, or comma-separated refs on one line.
  // Every ref is a full <repo>:<path>@<sha>#<id> or a 26-char task id; an empty or malformed one
  // blocks, a repeated one counts once.
  const entries = [];
  for (const raw of planRaws) {
    if (/^plan-first$/i.test(raw)) throw new Block('plan_first', '"Plan: plan-first" does not count for a new mechanism');
    if (ULID_RE.test(raw)) {
      if (!entries.some((e) => e.raw === raw)) entries.push({ raw, task: raw });
      continue;
    }
    const m = PLAN_RE.exec(raw);
    if (!m) throw new Block('plan_malformed', `Plan must be <repo>:<path>@<sha>#<id> or a 26-char task id, got ${raw}`);
    if (!entries.some((e) => e.raw === raw)) entries.push({ raw, plan: { repo: m[1], path: m[2], sha: m[3], id: m[4] } });
  }
  const multi = entries.length > 1;
  // --receipt names one receipt file, so it can only serve one id; several ids read mech-receipt-<id>.json from the ledger.
  if (multi && opts.receipt) throw new Block('receipt_ambiguous', `--receipt names one receipt file; a merge with ${entries.length} plan ids reads mech-receipt-<id>.json from --ledger`);
  // Each id is validated on its own (plan ref: plan exists, lineage, id in scope; task id: the task
  // states goal/scope/cmd-done_when). Any failure blocks and names the id. A task id skips the plan
  // repo, lineage and scope coverage, but still needs its own receipt (mech-receipt-<id>.json).
  const loaded = entries.map((e) => withPlanTag(multi, e.plan ? e.plan.id : e.task, () => {
    const receiptFile = (!multi && opts.receipt) || path.join(opts.ledger, `mech-receipt-${e.plan ? e.plan.id : e.task}.json`);
    const receipt = readReceipt(receiptFile);
    if (e.task) {
      loadTaskPlan(e.task, env);
      return { ...e, receipt };
    }
    const planRepo = resolvePlanRepo(e.plan.repo, gateCfg, root, opts.planRepo);
    const scopeB = checkLineage({ plan: e.plan, planRepo, receipt, ledger: path.dirname(receiptFile) });
    if (!scopeB.some((i) => i.id === e.plan.id)) throw new Block('plan_id_unknown', `mechanism id ${e.plan.id} is not in the plan scope block`);
    return { ...e, receipt, scopeB };
  }));
  // A task id has no scope block: it covers the whole change its receipt was written for (everything here).
  const covers = (f, l) => l.task || l.scopeB.some((i) => i.id === l.plan.id && i.repo === gateCfg.repo && i.paths.some((p) => f.path === p || f.path.startsWith(p)));
  const uncovered = files.filter((f) => !loaded.some((l) => covers(f, l)));
  if (uncovered.length) {
    if (!multi) throw new Block('scope_not_covered', `${uncovered[0].path} is not covered by scope ${entries[0].plan.id}/${gateCfg.repo}`);
    throw new Block('scope_not_covered', `${uncovered.map((f) => f.path).join(', ')} not covered by any of scope ${entries.map((e) => e.plan.id).join(', ')}/${gateCfg.repo}`);
  }
  for (const l of loaded) withPlanTag(multi, l.plan ? l.plan.id : l.task, () => checkReceipt({ receipt: l.receipt, planRaw: l.raw, plan: l.plan || { id: l.task }, gateCfg, files }));
  return { ...result, result: 'pass', reason: 'plan_receipt_ok', plan: entries[0].raw, ...(multi ? { plans: entries.map((e) => e.raw) } : {}) };
}

const isCommit = (root, rev) => git(root, ['cat-file', '-t', rev]).stdout.trim() === 'commit';
const isAncestor = (root, a, b) => git(root, ['merge-base', '--is-ancestor', a, b]).status === 0;

function resolveTrunkRef(root) {
  const cfg = git(root, ['config', '--get', 'autopilot.trunk']);
  if (cfg.status === 0 && cfg.stdout.trim()) {
    const val = cfg.stdout.trim();
    if (git(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${val}^{commit}`]).status === 0) return val;
  }
  const sym = git(root, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']);
  if (sym.status === 0 && sym.stdout.trim()) {
    const ref = sym.stdout.trim();
    if (git(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]).status === 0) return ref;
  }
  for (const ref of ['refs/remotes/origin/develop', 'refs/remotes/origin/main']) {
    if (git(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]).status === 0) return ref;
  }
  return null;
}

// Entry used by check-phase-review-receipt.js. Returns the exit code; prints one JSON line.
function run(flags, env = process.env) {
  const root = path.resolve(flags['repo-root'] || process.cwd());
  const opts = {
    root, base: flags.base, tip: flags.tip || 'HEAD',
    receipt: flags.receipt, ledger: flags.ledger || path.join(root, '.autopilot', 'mech-receipts'),
    planRepo: configuredPlanRepo(flags, env),
    message: '',
  };
  let res;
  try {
    if (!opts.base) {
      if (git(root, ['rev-parse', '--git-dir']).status !== 0) {
        throw new Error(`not a git repository: ${root}`);
      }
      opts.base = resolveTrunkRef(root);
      if (!opts.base) {
        const detail = 'trunk base ref not found in this repo (checked autopilot.trunk, origin/HEAD, origin/develop, origin/main)';
        stopLib.notifyPatrol(env, GATE, `gate_error: ${detail}`);
        res = { gate: GATE, result: 'fail_open', reason: 'base_ref_missing', detail };
      }
    } else if (git(root, ['rev-parse', '--verify', '--quiet', `${opts.base}^{tree}`]).status === 1) {
      // A base that does not resolve here (e.g. a clone without origin/develop) is classified up front, before
      // any git diff, instead of dying in the generic gate_error path below. Legacy callers that still pass
      // --base origin/develop fall back to the repo's resolved trunk (autopilot.trunk -> origin/HEAD ->
      // origin/develop -> origin/main) before failing open with base_ref_missing.
      // ^{tree}, not ^{commit}: pre-push passes the empty tree as the base of a root commit.
      // Only exit 1 (ref does not resolve in a valid repo); a broken repo or spawn error stays gate_error.
      const fallback = (opts.base === 'origin/develop' || opts.base === 'refs/remotes/origin/develop') ? resolveTrunkRef(root) : null;
      if (fallback) {
        opts.base = fallback;
      } else {
        const detail = `base ref ${opts.base} not found in this repo (fetch the remote or pass a sha)`;
        stopLib.notifyPatrol(env, GATE, `gate_error: ${detail}`);
        res = { gate: GATE, result: 'fail_open', reason: 'base_ref_missing', detail };
      }
    }
    if (!res) {
      if (flags['message-file']) {
        try { opts.message = fs.readFileSync(flags['message-file'], 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; opts.message = ''; }
      } else if (isCommit(root, opts.tip)) {
        opts.message = gitOk(root, ['log', '-1', '--format=%B', opts.tip]);
      }
      res = evaluate(opts, env);
    }
  } catch (e) {
    // Registered repos block on plan_repo_unreadable in every mode. Unregistered repos stay fail-open (M6-1).
    if (e instanceof Block && e.reason === 'plan_repo_unreadable') {
      const repo = e.repoName || DEFAULT_CONFIG.repo;
      const sha = tipSha(root, opts.tip);
      const closed = registeredRepo(repo);
      if (!closed) stopLib.notifyPatrol(env, GATE, `plan_repo_unreadable: ${e.detail}`);
      const cause = (e.detail || '').trim();
      const detail = cause ? `${cause} ${PLAN_REPO_HINT}` : PLAN_REPO_HINT;
      res = { ...(e.result || {}), gate: GATE, result: closed ? 'block' : 'fail_open', reason: 'plan_repo_unreadable', detail, repo, sha };
    } else if (e instanceof Block) res = { ...(e.result || {}), gate: GATE, result: 'block', reason: e.reason, detail: e.detail };
    else { // C1: the gate itself broke -> pass and tell patrol
      stopLib.notifyPatrol(env, GATE, `gate_error: ${e && e.message}`);
      res = { gate: GATE, result: 'fail_open', reason: 'gate_error', detail: String(e && e.message).slice(0, 300) };
    }
  }
  try {
    const row = { at: new Date().toISOString(), gate: GATE, verdict: res.result === 'block' ? 'block' : 'pass', reason: res.reason, result: res.result, files: res.files || [], kinds: res.kinds || {}, tip: opts.tip };
    if (res.reason === 'plan_repo_unreadable' && !registeredRepo(res.repo)) { row.repo = res.repo; row.sha = res.sha; }
    if (res.pm_cap_ruling) row.pm_cap_ruling = res.pm_cap_ruling;
    stopLib.appendRow(stopLib.auditPath(env), row);
  } catch (e) { stopLib.notifyPatrol(env, GATE, `audit_write_failed: ${e.message}`); }
  process.stdout.write(`${JSON.stringify(res)}\n`);
  if (res.result === 'block') process.stderr.write(`${GATE}: blocked (${res.reason}) ${res.detail || ''}\n`);
  return res.result === 'block' ? 1 : 0;
}

module.exports = { git, run, evaluate, detect, loadConfig, parseScope, withoutScope, trailer, PLAN_RE, changedFiles, DEFAULT_CONFIG, GATE, PLAN_REPO_NAME_ALIASES, GENERATION_CAP, resolveTrunkRef, classifyRelocation, parseDiffLines, classifyTestOnly, testOnlyVerdict, isProductPath };
