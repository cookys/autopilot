#!/usr/bin/env node
'use strict';

// m6-autoplan.js — automatic M6 plan + receipt helper (any implementer engine; family derived from dispatch manifests).
//
// Does NOT modify or relax M6 (scripts/lib/new-mechanism-gate.js, managed-paths.json,
// scripts/m6-receipt.sh, .githooks/*). Reuses detect/parseScope/loadConfig from
// scripts/lib/new-mechanism-gate.js, familyOfEngine from scripts/lib/stage-write.js,
// and calls scripts/m6-receipt.sh + scripts/check-phase-review-receipt.js --mech-gate directly.
//
// Subcommands:
//   plan:
//     node scripts/m6-autoplan.js plan --brief-file <file> --id <slug> --base <ref>
//       [--fleet-task <26-char ULID>] [--size S] [--impl-engine <engine>]
//       [--file <path>]... [--files <a,b>] [--seed-ref <ref>] [--date YYYY-MM-DD]
//       [--repo-root <dir>] [--config <file>] [--counter-file <file>]
//
//   receipt:
//     node scripts/m6-autoplan.js receipt --branch <branch> --plan <path>@<sha> --id <slug>
//       --review-json <file> --body-file <file> --out-body <file>
//       [--base <ref>] [--fleet-task <26-char ULID>] [--size S] [--impl-engine <engine>]
//       [--brief-file <file>] [--clean-seed-ref <ref>]
//       [--repo-root <dir>] [--config <file>] [--counter-file <file>]
//
// Guards (PM ruling 01MAX1NVKCQS3N9JK7ET64NEJD):
//   - Config scripts/lib/m6-autoplan-config.json must have enabled=true and a 26-char ULID
//     pm_ruling_msg (never fabricated by this script).
//   - Implementer families are derived from dispatch manifests only (never --impl-engine
//     or plan self-claims); a code commit without an implementer manifest only
//     warns (no_impl_manifest) and impl_family falls back to the family derived
//     from the review JSON (an underivable review-JSON family still blocks).
//     A reviewer manifest (same runner/model/read_sha/log_path/verdict) is required and
//     the reviewer family must differ from every implementer family.
//   - Plan scope accepts exact repo-relative file paths only (no trailing '/', globs, '..', abs paths).
//   - Receipt refuses with exit 3 (scope_gap) if ANY diff file falls outside the plan scope
//     (other than the plan file itself and this id's own receipt files on re-run).
//   - Review JSON must have verdict === "SHIP-AS-IS" and a known reviewer model family
//     strictly different from the implementer's model family.
//   - Both plan and receipt mark "工頭自動產生" and the source brief's SHA-256.
//   - Every run appends one JSON line {ts, cmd, result: "generated"|"stopped", reason, branch}
//     to the counter file (<stateDir>/m6-autoplan-runs.jsonl or --counter-file).
//
// Exit codes:
//   0 = generated (or not_needed)
//   1 = merge conflict or M6 dry-run gate blocked
//   2 = usage / config disabled / invalid input / policy refusal (manifests, verdict, family, pm_msg)
//   3 = scope_gap (diff touched a file outside plan scope; nothing written)

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const gate = require('./lib/new-mechanism-gate');
const { familyOfEngine } = require('./lib/stage-write');
const { stateDir } = require('./lib/state-dir');
const manifestsLib = require('./lib/dispatch-runs-manifests');

const DEFAULT_CONFIG_PATH = path.join(__dirname, 'lib', 'm6-autoplan-config.json');
const LOCAL_ENDPOINTS_PATH = path.join(__dirname, 'lib', 'local-sandbox-endpoints.json');
const ROUTING_TABLE_PATH = path.join(__dirname, 'lib', 'routing-table.json');
const M6_RECEIPT_SH = path.join(__dirname, 'm6-receipt.sh');
const CHECK_RECEIPT_JS = path.join(__dirname, 'check-phase-review-receipt.js');

const ULID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const ID_RE = /^[A-Za-z0-9_-]+$/;
const PLAN_ARG_RE = /^([^@\s#]+)@([0-9a-f]{7,40})$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SAFE_PATH_RE = /^[A-Za-z0-9._/@+-]+$/;

// Temp worktrees live under os.tmpdir(); remove them on every exit path, including a signal
// (a `finally` block does not run when SIGINT/SIGTERM kills the process).
const _liveWt = new Map();
function _cleanupWt(dir) {
  const root = _liveWt.get(dir);
  _liveWt.delete(dir);
  try { if (root) gate.git(root, ['worktree', 'remove', '--force', dir]); } catch { /* best effort */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
}
function _trackWt(dir, root) { _liveWt.set(dir, root); return dir; }
function _cleanupAllWt() { for (const d of [..._liveWt.keys()]) _cleanupWt(d); }
process.on('exit', _cleanupAllWt);
for (const [sig, n] of [['SIGINT', 2], ['SIGTERM', 15], ['SIGHUP', 1]]) {
  process.on(sig, () => { _cleanupAllWt(); process.exit(128 + n); });
}

function usage(stream = process.stdout) {
  stream.write(
    'Usage:\n' +
    '  node scripts/m6-autoplan.js plan --brief-file <file> --id <slug> --base <ref> [options]\n' +
    '  node scripts/m6-autoplan.js receipt --branch <branch> --plan <path>@<sha> --id <slug> --review-json <file> --body-file <file> --out-body <file> [options]\n',
  );
}

function defaultCounterPath(env = process.env) {
  return path.join(stateDir(env), 'm6-autoplan-runs.jsonl');
}

function appendCounter(counterPath, row) {
  try {
    const dir = path.dirname(counterPath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.appendFileSync(counterPath, `${JSON.stringify(row)}\n`, 'utf8');
  } catch (err) {
    process.stderr.write(`m6-autoplan: warning: failed to append counter ${counterPath}: ${err.message}\n`);
  }
}

function parseFlags(argv) {
  const flags = { file: [], 'impl-run': [] };
  const multi = new Set(['file', 'impl-run']);
  const valued = new Set([
    'brief-file', 'id', 'fleet-task', 'base', 'seed-ref', 'size', 'impl-engine',
    'files', 'file', 'date', 'repo-root', 'config', 'counter-file',
    'branch', 'plan', 'review-json', 'body-file', 'out-body', 'clean-seed-ref', 'impl-run', 'runs-dir',
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') return { help: true };
    if (!arg || !arg.startsWith('--')) throw new Error(`unknown argument: ${arg || '<missing>'}`);
    const key = arg.slice(2);
    if (!valued.has(key)) throw new Error(`unknown argument: ${arg}`);
    const val = argv[i + 1];
    if (val === undefined || val.startsWith('--')) throw new Error(`${arg} requires a value`);
    if (multi.has(key)) flags[key].push(val);
    else flags[key] = val;
    i += 1;
  }
  return flags;
}

function loadAutoplanConfig(configFile) {
  const file = configFile || DEFAULT_CONFIG_PATH;
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return { ok: false, reason: 'invalid_config', detail: `cannot read config ${file}: ${err.code || err.message}` };
  }
  let cfg;
  try {
    cfg = JSON.parse(raw);
  } catch (err) {
    return { ok: false, reason: 'invalid_config', detail: `malformed config JSON ${file}: ${err.message}` };
  }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
    return { ok: false, reason: 'invalid_config', detail: `config ${file} must be a JSON object` };
  }
  if (cfg.enabled !== true) {
    return { ok: false, reason: 'disabled', detail: `m6-autoplan is disabled in ${file}` };
  }
  if (typeof cfg.pm_ruling_msg !== 'string' || !ULID_RE.test(cfg.pm_ruling_msg)) {
    return { ok: false, reason: 'missing_pm_msg', detail: `config ${file} lacks a valid 26-char ULID pm_ruling_msg` };
  }
  return { ok: true, config: cfg, path: file };
}

function loadLocalImplementerCatalog() {
  const endpoints = new Set();
  const aliasToFamily = new Map();
  try {
    const epDoc = JSON.parse(fs.readFileSync(LOCAL_ENDPOINTS_PATH, 'utf8'));
    for (const ep of epDoc.local_sandbox_endpoints || []) {
      const k = String(ep || '').trim().toLowerCase();
      if (k) endpoints.add(k);
    }
  } catch { /* fall back to routing table */ }
  try {
    const rtDoc = JSON.parse(fs.readFileSync(ROUTING_TABLE_PATH, 'utf8'));
    const engines = (rtDoc && rtDoc.implementer_engines && typeof rtDoc.implementer_engines === 'object')
      ? rtDoc.implementer_engines
      : {};
    for (const [name, entry] of Object.entries(engines)) {
      if (!entry || entry.local !== true) continue;
      const fam = typeof entry.family === 'string' && entry.family ? entry.family.toLowerCase() : familyOfEngine(name);
      const keys = [name, entry.key, entry.model, entry.endpoint, ...(Array.isArray(entry.aliases) ? entry.aliases : [])];
      for (const item of keys) {
        const k = String(item || '').trim().toLowerCase();
        if (k) {
          endpoints.add(k);
          if (fam && fam !== 'unknown') aliasToFamily.set(k, fam);
        }
      }
    }
  } catch { /* keep endpoints from local-sandbox-endpoints */ }
  return { endpoints, aliasToFamily };
}

function classifyLocalImplementer(rawEngine) {
  const raw = String(rawEngine || '').trim();
  if (!raw) return { local: false, family: 'unknown' };
  const lower = raw.toLowerCase();
  const { endpoints, aliasToFamily } = loadLocalImplementerCatalog();
  const tokens = lower.split(/[/@\s]+/).filter(Boolean);

  let isLocal = false;
  let family = 'unknown';

  if (endpoints.has(lower)) {
    isLocal = true;
    family = aliasToFamily.get(lower) || familyOfEngine(lower);
  }
  for (const tok of tokens) {
    if (tok === 'local' || endpoints.has(tok)) {
      isLocal = true;
    }
    if (family === 'unknown' && aliasToFamily.has(tok)) {
      family = aliasToFamily.get(tok);
    }
  }
  if (family === 'unknown') {
    for (const tok of tokens) {
      const f = familyOfEngine(tok);
      if (f !== 'unknown') {
        family = f;
        break;
      }
    }
  }
  if (family === 'unknown') family = familyOfEngine(lower);
  return { local: isLocal, family };
}

function resolveReviewerFamily(rv) {
  if (!rv || typeof rv !== 'object') return 'unknown';
  const { aliasToFamily } = loadLocalImplementerCatalog();
  for (const field of [rv.model, rv.runner, rv.endpoint]) {
    const val = String(field || '').trim();
    if (!val) continue;
    const lower = val.toLowerCase();
    if (aliasToFamily.has(lower)) return aliasToFamily.get(lower);
    const derived = familyOfEngine(lower);
    if (derived !== 'unknown') return derived;
  }
  return 'unknown';
}

function manifestFamily(m) {
  for (const v of [m.runner, m.model]) {
    const f = familyOfEngine(String(v || '').toLowerCase());
    if (f !== 'unknown') return f;
  }
  return 'unknown';
}

function loadRunsManifests(flags) {
  const explicit = new Set();
  let dirs;
  if (flags['runs-dir']) { dirs = [flags['runs-dir']]; explicit.add(flags['runs-dir']); }
  else dirs = manifestsLib.defaultRunsDirs(process.env);
  dirs = manifestsLib.dedupeDirs(dirs);
  return manifestsLib.readManifests(dirs, explicit);
}

function commitChangedFiles(repoRoot, sha) {
  // -m diffs a merge against every parent (a plain diff-tree returns nothing
  // for merges); --root covers a root commit. Dedupe: -m repeats a file once
  // per parent.
  const r = gate.git(repoRoot, ['diff-tree', '-m', '-r', '--root', '--no-commit-id', '--name-only', sha]);
  if (r.status !== 0) return null;
  return [...new Set(r.stdout.split('\n').map((s) => s.trim()).filter(Boolean))];
}

function validateScopePath(rawPath, gateCfg) {
  if (typeof rawPath !== 'string') return { ok: false, reason: 'path must be a string' };
  const p = rawPath.trim();
  if (!p) return { ok: false, reason: 'empty scope path' };
  if (p.startsWith('/') || p.startsWith('~') || p.startsWith('./')) {
    return { ok: false, reason: `scope path must be repo-relative without leading slash or ./: ${p}` };
  }
  if (p.endsWith('/')) {
    return { ok: false, reason: `directory prefix is forbidden in scope: ${p}` };
  }
  if (/[*?[\]{}\\]/.test(p)) {
    return { ok: false, reason: `wildcard or glob is forbidden in scope: ${p}` };
  }
  if (/\s/.test(p) || p.includes('//') || !SAFE_PATH_RE.test(p)) {
    return { ok: false, reason: `illegal characters in scope path: ${p}` };
  }
  const segs = p.split('/');
  if (segs.some((s) => !s || s === '.' || s === '..')) {
    return { ok: false, reason: `path traversal or empty segment is forbidden in scope: ${p}` };
  }
  const managedRoots = (gateCfg && Array.isArray(gateCfg.managed) ? gateCfg.managed : ['hooks/', 'scripts/'])
    .map((m) => String(m).replace(/\/+$/, ''));
  if (managedRoots.includes(p)) {
    return { ok: false, reason: `bare managed directory is forbidden in scope: ${p}` };
  }
  return { ok: true, path: p };
}

function extractBulletPath(line) {
  let s = line.trim();
  if (!s || s.startsWith('```') || s.startsWith('#')) return null;
  const bullet = /^(?:[-*+]|\d+[.)])\s+(.+)$/.exec(s);
  if (bullet) s = bullet[1].trim();
  else return null;
  const backtick = /^`([^`]+)`/.exec(s);
  if (backtick) return backtick[1].trim();
  const sep = /^([^\s（(—–:]+)(?:\s*(?:[—–(（]|:\s|\s-\s).*)?$/.exec(s);
  return sep ? sep[1].trim() : s;
}

function parseBrief(text) {
  const norm = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const headerVal = (re) => {
    const m = re.exec(norm);
    return m ? m[1].trim() : null;
  };
  const size = headerVal(/^Size:[ \t]*(.+?)[ \t]*$/mi);
  const engine = headerVal(/^(?:Impl-Engine|Engine):[ \t]*(.+?)[ \t]*$/mi);
  const fleetTaskMatch = /^Fleet-Task:[ \t]*([0-7][0-9A-HJKMNP-TV-Z]{25})\b/mi.exec(norm);
  const fleetTask = fleetTaskMatch ? fleetTaskMatch[1] : null;

  const files = [];
  const pushFile = (p) => {
    const t = String(p || '').trim().replace(/^`|`$/g, '');
    if (t && !files.includes(t)) files.push(t);
  };

  // Inline header: Scope: a, b  or  Files: a, b
  const inlineScope = /^(?:Scope|Files|檔案|修改檔案):[ \t]*(.+?)[ \t]*$/mi.exec(norm);
  if (inlineScope && inlineScope[1]) {
    for (const part of inlineScope[1].split(/[,，]+/)) {
      const cleaned = part.trim().replace(/^`|`$/g, '');
      if (cleaned) pushFile(cleaned);
    }
  }

  // Markdown sections
  const sections = {};
  const lines = norm.split('\n');
  let curHeading = null;
  let curLines = [];
  const flushSection = () => {
    if (curHeading !== null) {
      sections[curHeading] = curLines.join('\n').trim();
    }
  };
  for (const line of lines) {
    const hm = /^##+\s+(.+?)\s*$/.exec(line);
    if (hm) {
      flushSection();
      curHeading = hm[1].trim();
      curLines = [];
    } else if (curHeading !== null) {
      curLines.push(line);
    }
  }
  flushSection();

  for (const [heading, body] of Object.entries(sections)) {
    if (/^(?:scope|files|檔案|檔案清單|修改檔案|目標檔案)\b/i.test(heading)) {
      for (const l of body.split('\n')) {
        const extracted = extractBulletPath(l);
        if (extracted) pushFile(extracted);
      }
    }
  }

  return { size, engine, fleetTask, files, sections, norm };
}

function pickSection(sections, patterns, fallback) {
  for (const [heading, body] of Object.entries(sections || {})) {
    if (patterns.some((re) => re.test(heading)) && body.trim()) {
      return body.trim();
    }
  }
  return fallback;
}

function isManagedFile(gateCfg, f) {
  if (f === gateCfg.config_file) return true;
  return gateCfg.managed.some((p) => f.startsWith(p))
    && !gateCfg.non_managed_patterns.some((re) => new RegExp(re).test(f));
}

function todayIsoDate() {
  return new Date().toISOString().slice(0, 10);
}

function resolveRepoRoot(flagRoot) {
  if (flagRoot) return path.resolve(flagRoot);
  const r = gate.git(process.cwd(), ['rev-parse', '--show-toplevel']);
  if (r.status !== 0 || !r.stdout.trim()) throw new Error('not inside a git repository');
  return path.resolve(r.stdout.trim());
}

function resolveCommit(repoRoot, ref) {
  const r = gate.git(repoRoot, ['rev-parse', '--verify', `${ref}^{commit}`]);
  return r.status === 0 ? r.stdout.trim() : null;
}

function resolveBaseRef(repoRoot, flagBase) {
  if (flagBase) return flagBase;
  const trunk = gate.resolveTrunkRef(repoRoot);
  if (trunk) return trunk;
  for (const fb of ['develop', 'main']) {
    if (resolveCommit(repoRoot, fb)) return fb;
  }
  return null;
}

function buildPlanMarkdown({ id, repo, fleetTask, briefSha256, implEngine, size, files, brief }) {
  const summaryLines = brief.norm
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('```'))
    .slice(0, 6);
  const summary = summaryLines.join('\n') || '(見來源 brief)';

  const problem = pickSection(brief.sections, [/^問題/i, /^problem/i, /^背景/i, /^context/i], summary);
  const approach = pickSection(brief.sections, [/^做法/i, /^approach/i, /^實作/i, /^implementation/i, /^變更/i], `依來源 brief（sha256: ${briefSha256}）修改 scope 列出的檔案。`);
  const nonGoals = pickSection(brief.sections, [/^不做/i, /^non-?goals?/i, /^out of scope/i, /^限制/i], '不修改 scope 以外的檔案；不改動 M6 閘門規則。');
  const acceptance = pickSection(brief.sections, [/^驗收/i, /^acceptance/i, /^測試/i, /^verify/i], '相關測試通過，並通過異質審查（SHIP-AS-IS）與 M6 閘門檢查。');
  const rollback = pickSection(brief.sections, [/^撤銷/i, /^rollback/i, /^revert/i], '撤銷：revert 該分支合併 commit。');

  // The plan is committed to a public repo: brief text gets the same placeholders as the receipt.
  // Only the narrative is scrubbed; the scope block is read back by the gate and stays verbatim.
  const { redact, scrubInternal } = require('./lib/personal-data-patterns');
  const scrub = (t) => redact(scrubInternal(t)).text.replace(/\/fast\/seats-[A-Za-z0-9_-]+/g, '/fast/seats-user');

  const lines = [
    `# ${id}（工頭自動產生 M6 計畫）`,
    '',
    `Fleet-Task: ${fleetTask}`,
    '來源：工頭自動產生（m6-autoplan）',
    `Brief-SHA256: ${briefSha256}`,
    `Size: ${size || 'S'}`,
    `Impl-Engine: ${implEngine}`,
    '',
    '## 問題',
    scrub(problem),
    '',
    '## 做法',
    scrub(approach),
    '',
    '## 不做',
    scrub(nonGoals),
    '',
    '## 驗收',
    scrub(acceptance),
    '',
    '## 撤銷',
    scrub(rollback),
    '',
    '```yaml',
    'scope:',
    `  - { id: ${id}, repo: ${repo}, paths: [${files.join(', ')}] }`,
    '```',
    '',
    '## Review log',
    `- 工頭自動產生（來源 brief sha256: ${briefSha256}），scope 僅含 brief 指名檔案。`,
    '',
  ];
  return lines.join('\n');
}

function parseReviewJson(reviewFile) {
  let raw;
  try {
    raw = fs.readFileSync(reviewFile, 'utf8');
  } catch (err) {
    return { ok: false, detail: `review json unreadable: ${err.code || err.message}` };
  }
  const trimmed = raw.trim();
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { ok: true, rv: parsed };
  } catch { /* fall through to JSON-line extraction like m6-receipt.sh */ }
  try {
    const filtered = raw.split('\n').filter((l) => l.trim().startsWith('{')).join('\n');
    const parsed = JSON.parse(filtered);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { ok: true, rv: parsed };
  } catch (err) {
    return { ok: false, detail: `review json parse error: ${err.message}` };
  }
  return { ok: false, detail: 'review json must be a JSON object' };
}

function parsePlanMetadata(planText) {
  const get = (re) => {
    const m = re.exec(planText || '');
    return m ? m[1].trim() : null;
  };
  const briefShaMatch = /^Brief-SHA256:[ \t]*([0-9a-f]{64})[ \t]*$/mi.exec(planText || '');
  const fleetMatch = /^Fleet-Task:[ \t]*([0-7][0-9A-HJKMNP-TV-Z]{25})\b/mi.exec(planText || '');
  return {
    size: get(/^Size:[ \t]*(.+?)[ \t]*$/mi),
    implEngine: get(/^Impl-Engine:[ \t]*(.+?)[ \t]*$/mi),
    briefSha256: briefShaMatch ? briefShaMatch[1].toLowerCase() : null,
    fleetTask: fleetMatch ? fleetMatch[1] : null,
    autoGenerated: /工頭自動產生/.test(planText || ''),
  };
}

function normalizeSeedRef(ref, id) {
  const raw = ref || `refs/heads/m6seed/${id}`;
  return raw.startsWith('refs/') ? raw : `refs/heads/${raw}`;
}

function normalizeBranchRef(branch) {
  if (branch.startsWith('refs/heads/')) return { full: branch, short: branch.slice('refs/heads/'.length) };
  return { full: `refs/heads/${branch}`, short: branch };
}

function runPlan(flags, counterPath) {
  const branchLabel = flags['seed-ref'] || (flags.id ? `refs/heads/m6seed/${flags.id}` : '');
  const stop = (code, reason, detail, extra = {}) => {
    appendCounter(counterPath, { ts: new Date().toISOString(), cmd: 'plan', result: 'stopped', reason, branch: branchLabel });
    if (detail) process.stderr.write(`m6-autoplan plan: ${reason}: ${detail}\n`);
    process.stdout.write(`${JSON.stringify({ m6: 'stopped', reason, detail: detail || undefined, ...extra })}\n`);
    return code;
  };

  const cfgRes = loadAutoplanConfig(flags.config);
  if (!cfgRes.ok) return stop(2, cfgRes.reason, cfgRes.detail);

  if (!flags['brief-file']) return stop(2, 'usage', '--brief-file is required');
  if (!flags.id || !ID_RE.test(flags.id)) return stop(2, 'usage', '--id is required and must match [A-Za-z0-9_-]+');
  if (flags.date && !DATE_RE.test(flags.date)) return stop(2, 'usage', '--date must be YYYY-MM-DD');

  let briefBytes;
  try {
    briefBytes = fs.readFileSync(flags['brief-file']);
  } catch (err) {
    return stop(2, 'usage', `cannot read --brief-file: ${err.code || err.message}`);
  }
  const briefSha256 = crypto.createHash('sha256').update(briefBytes).digest('hex');
  const brief = parseBrief(briefBytes.toString('utf8'));

  if (flags.size && brief.size && flags.size !== brief.size) {
    return stop(2, 'size_mismatch', `--size ${flags.size} differs from brief Size: ${brief.size}`);
  }
  const size = flags.size || brief.size || 'S';
  const implEngine = flags['impl-engine'] || brief.engine || 'unknown';

  // Fleet-Task ULID
  const fleetTask = flags['fleet-task'] || brief.fleetTask;
  if (!fleetTask || !ULID_RE.test(fleetTask)) {
    return stop(2, 'usage', '--fleet-task (or brief Fleet-Task:) must be a 26-char ULID');
  }

  let repoRoot;
  try {
    repoRoot = resolveRepoRoot(flags['repo-root']);
  } catch (err) {
    return stop(2, 'usage', err.message);
  }
  const baseRef = resolveBaseRef(repoRoot, flags.base);
  if (!baseRef) return stop(2, 'usage', 'cannot resolve --base ref');
  const baseSha = resolveCommit(repoRoot, baseRef);
  if (!baseSha) return stop(2, 'usage', `--base ${baseRef} does not resolve to a commit`);

  const gateCfg = gate.loadConfig(repoRoot, baseSha);

  // Collect & strictly validate scope file list
  const rawFiles = [...brief.files];
  if (flags.files) {
    for (const part of flags.files.split(',')) {
      const t = part.trim();
      if (t) rawFiles.push(t);
    }
  }
  for (const f of flags.file || []) {
    const t = String(f || '').trim();
    if (t) rawFiles.push(t);
  }
  if (rawFiles.length === 0) {
    return stop(2, 'empty_scope', 'brief lists no target files for scope');
  }

  const validFiles = [];
  for (const raw of rawFiles) {
    const v = validateScopePath(raw, gateCfg);
    if (!v.ok) return stop(2, 'invalid_scope_path', v.reason, { invalid_path: raw });
    if (!validFiles.includes(v.path)) validFiles.push(v.path);
  }

  // Check if any target file is M6-managed
  const managedFiles = validFiles.filter((f) => isManagedFile(gateCfg, f));
  if (managedFiles.length === 0) {
    appendCounter(counterPath, { ts: new Date().toISOString(), cmd: 'plan', result: 'stopped', reason: 'not_needed', branch: branchLabel });
    process.stdout.write(`${JSON.stringify({ m6: 'not_needed', reason: 'no_managed_files', files: validFiles, brief_sha256: briefSha256 })}\n`);
    return 0;
  }

  const seedRef = normalizeSeedRef(flags['seed-ref'], flags.id);
  const dateStr = flags.date || todayIsoDate();
  const planPath = `project/plans/${dateStr}-${flags.id}.md`;
  const planMd = buildPlanMarkdown({
    id: flags.id,
    repo: gateCfg.repo,
    fleetTask,
    briefSha256,
    implEngine,
    size,
    files: validFiles,
    brief,
  });

  let planSha;
  let wtDir;
  try {
    wtDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm6-autoplan-plan-'));
    _trackWt(wtDir, repoRoot);
    const addWt = gate.git(repoRoot, ['worktree', 'add', '--detach', wtDir, baseSha]);
    if (addWt.status !== 0) {
      return stop(1, 'worktree_failed', (addWt.stderr || addWt.stdout || '').trim());
    }
    const planAbs = path.join(wtDir, planPath);
    fs.mkdirSync(path.dirname(planAbs), { recursive: true });
    fs.writeFileSync(planAbs, planMd, 'utf8');

    const added = gate.git(wtDir, ['add', '--', planPath]);
    if (added.status !== 0) {
      return stop(1, 'git_add_failed', (added.stderr || added.stdout || '').trim());
    }
    const commitMsg = [
      `[plan] ${flags.id} 自動計畫（scope 區塊）`,
      '',
      `工頭自動產生（brief sha256: ${briefSha256}）。`,
      '',
      `Fleet-Task: ${fleetTask}`,
    ].join('\n');
    const committed = gate.git(wtDir, ['commit', '-m', commitMsg]);
    if (committed.status !== 0) {
      return stop(1, 'git_commit_failed', (committed.stderr || committed.stdout || '').trim());
    }
    planSha = resolveCommit(wtDir, 'HEAD');
    if (!planSha) return stop(1, 'git_commit_failed', 'cannot resolve committed plan sha');

    const upd = gate.git(repoRoot, ['update-ref', seedRef, planSha]);
    if (upd.status !== 0) {
      return stop(1, 'update_ref_failed', (upd.stderr || upd.stdout || '').trim());
    }
  } finally {
    if (wtDir) _cleanupWt(wtDir);
  }

  appendCounter(counterPath, { ts: new Date().toISOString(), cmd: 'plan', result: 'generated', reason: 'plan_generated', branch: seedRef });
  process.stdout.write(`${JSON.stringify({
    m6: 'generated',
    plan_path: planPath,
    plan_sha: planSha,
    plan_id: flags.id,
    seed_ref: seedRef,
    brief_sha256: briefSha256,
    files: validFiles,
  })}\n`);
  return 0;
}

function runReceipt(flags, counterPath) {
  const branchLabel = flags.branch || '';
  const stop = (code, reason, detail, extra = {}) => {
    appendCounter(counterPath, { ts: new Date().toISOString(), cmd: 'receipt', result: 'stopped', reason, branch: branchLabel });
    if (detail) process.stderr.write(`m6-autoplan receipt: ${reason}: ${detail}\n`);
    process.stdout.write(`${JSON.stringify({ m6: 'stopped', reason, detail: detail || undefined, branch: branchLabel, ...extra })}\n`);
    return code;
  };

  const cfgRes = loadAutoplanConfig(flags.config);
  if (!cfgRes.ok) return stop(2, cfgRes.reason, cfgRes.detail);
  const pmMsg = cfgRes.config.pm_ruling_msg;

  if (!flags.branch) return stop(2, 'usage', '--branch is required');
  if (!flags.plan || !PLAN_ARG_RE.test(flags.plan)) return stop(2, 'usage', '--plan must be <path>@<sha>');
  if (!flags.id || !ID_RE.test(flags.id)) return stop(2, 'usage', '--id is required and must match [A-Za-z0-9_-]+');
  if (!flags['review-json']) return stop(2, 'usage', '--review-json is required');
  if (!flags['body-file']) return stop(2, 'usage', '--body-file is required');
  if (!flags['out-body']) return stop(2, 'usage', '--out-body is required');

  const [, planPath, planShaRaw] = PLAN_ARG_RE.exec(flags.plan);

  let bodyText;
  try {
    bodyText = fs.readFileSync(flags['body-file'], 'utf8');
  } catch (err) {
    return stop(2, 'usage', `cannot read --body-file: ${err.code || err.message}`);
  }

  let repoRoot;
  try {
    repoRoot = resolveRepoRoot(flags['repo-root']);
  } catch (err) {
    return stop(2, 'usage', err.message);
  }
  const baseRef = resolveBaseRef(repoRoot, flags.base);
  if (!baseRef) return stop(2, 'usage', 'cannot resolve --base ref');
  const baseSha = resolveCommit(repoRoot, baseRef);
  if (!baseSha) return stop(2, 'usage', `--base ${baseRef} does not resolve to a commit`);

  const branchRef = normalizeBranchRef(flags.branch);
  const branchTip = resolveCommit(repoRoot, branchRef.full) || resolveCommit(repoRoot, flags.branch);
  if (!branchTip) return stop(2, 'usage', `branch ${flags.branch} does not resolve to a commit`);
  const hasLocalBranchRef = gate.git(repoRoot, ['show-ref', '--verify', '--quiet', branchRef.full]).status === 0;
  if (!hasLocalBranchRef) {
    return stop(2, 'usage', `local branch ref ${branchRef.full} does not exist`);
  }

  const planSha = resolveCommit(repoRoot, planShaRaw);
  if (!planSha) return stop(2, 'plan_not_found', `plan sha ${planShaRaw} not found in ${repoRoot}`);
  const showPlan = gate.git(repoRoot, ['show', `${planSha}:${planPath}`]);
  if (showPlan.status !== 0) {
    return stop(2, 'plan_not_found', `${planPath} missing at ${planSha}`);
  }
  const planText = showPlan.stdout;
  const planMeta = parsePlanMetadata(planText);

  if (flags.size && planMeta.size && flags.size !== planMeta.size) {
    return stop(2, 'size_mismatch', `--size ${flags.size} differs from plan Size: ${planMeta.size}`);
  }
  const implEngine = flags['impl-engine'] || planMeta.implEngine || 'unknown';
  let implFamilies = [];
  let implFamily = 'unknown';

  // Brief SHA-256 provenance (PM condition 3)
  let briefSha256 = planMeta.briefSha256;
  if (flags['brief-file']) {
    let briefBytes;
    try {
      briefBytes = fs.readFileSync(flags['brief-file']);
    } catch (err) {
      return stop(2, 'usage', `cannot read --brief-file: ${err.code || err.message}`);
    }
    const fileSha = crypto.createHash('sha256').update(briefBytes).digest('hex');
    if (briefSha256 && briefSha256 !== fileSha) {
      return stop(2, 'brief_sha256_mismatch', `plan Brief-SHA256 (${briefSha256}) != --brief-file (${fileSha})`);
    }
    briefSha256 = fileSha;
  }
  if (!briefSha256 || !SHA256_RE.test(briefSha256)) {
    return stop(2, 'missing_brief_sha256', 'plan lacks valid Brief-SHA256 and no --brief-file was provided');
  }

  // Validate plan scope block
  const gateCfg = gate.loadConfig(repoRoot, baseSha);
  const scopeItems = gate.parseScope(planText).filter((it) => it.id === flags.id && it.repo === gateCfg.repo);
  if (scopeItems.length === 0) {
    return stop(2, 'plan_id_unknown', `id ${flags.id} for repo ${gateCfg.repo} is not in ${planPath}@${planSha}`);
  }
  const scopeSet = new Set();
  for (const item of scopeItems) {
    for (const p of item.paths) {
      const v = validateScopePath(p, gateCfg);
      if (!v.ok) return stop(2, 'invalid_scope_path', v.reason, { invalid_path: p });
      scopeSet.add(v.path);
    }
  }

  // Merge-tree & M6 new-mechanism precheck
  const mt = gate.git(repoRoot, ['merge-tree', '--write-tree', baseSha, branchTip]);
  if (mt.status !== 0) {
    return stop(1, 'merge_conflict', `${flags.branch} does not merge cleanly into ${baseRef}`);
  }
  const mergedTree = mt.stdout.split('\n')[0].trim();
  const det = gate.detect(repoRoot, baseSha, mergedTree, gateCfg);
  if (!det.isNew) {
    fs.mkdirSync(path.dirname(path.resolve(flags['out-body'])), { recursive: true });
    fs.writeFileSync(flags['out-body'], bodyText, 'utf8');
    appendCounter(counterPath, { ts: new Date().toISOString(), cmd: 'receipt', result: 'stopped', reason: 'not_needed', branch: branchLabel });
    process.stdout.write(`${JSON.stringify({
      m6: 'not_needed',
      reason: 'no_new_mechanism',
      branch: flags.branch,
      out_body: flags['out-body'],
    })}\n`);
    return 0;
  }

  // PM condition 1: ANY diff file outside plan scope -> exit 3 (scope_gap), nothing written
  const receiptRel = `.autopilot/mech-receipts/mech-receipt-${flags.id}.json`;
  const trioRel = `.autopilot/mech-receipts/trio-${flags.id}.json`;
  const autoplanOwned = new Set([planPath, receiptRel, trioRel]);
  const allChanged = gate.changedFiles(repoRoot, baseSha, mergedTree);
  const outOfScope = allChanged
    .map((f) => f.path)
    .filter((p) => !scopeSet.has(p) && !autoplanOwned.has(p));
  if (outOfScope.length > 0) {
    return stop(3, 'scope_gap', `diff touched file(s) outside plan scope: ${outOfScope.join(', ')}`, { out_of_scope: outOfScope });
  }

  // PM condition 2: strict SHIP-AS-IS verdict + cross-family reviewer + head_sha ancestor
  const rvParsed = parseReviewJson(flags['review-json']);
  if (!rvParsed.ok) return stop(2, 'invalid_review_json', rvParsed.detail);
  const rv = rvParsed.rv;
  for (const reqKey of ['runner', 'model', 'verdict', 'head_sha']) {
    if (typeof rv[reqKey] !== 'string' || !rv[reqKey].trim()) {
      return stop(2, 'invalid_review_json', `review json lacks ${reqKey}`);
    }
  }
  if (rv.verdict !== 'SHIP-AS-IS') {
    return stop(2, 'review_not_ship', `review verdict must be SHIP-AS-IS (got ${JSON.stringify(rv.verdict)})`);
  }
  const reviewerFamily = resolveReviewerFamily(rv);
  if (reviewerFamily === 'unknown') {
    return stop(2, 'unknown_reviewer_family', `cannot derive reviewer model family from ${rv.runner}/${rv.model}`);
  }
  // Implementer manifests: every code commit on base..branch needs a matching
  // implementer manifest; families come from manifests, never flags/plan text.
  const runs = loadRunsManifests(flags);
  if (flags['runs-dir'] && runs.explicitMissing && runs.explicitMissing.length) {
    return stop(2, 'runs_dir_missing', `--runs-dir not found: ${runs.explicitMissing.join(', ')}`);
  }
  const implRuns = flags['impl-run'] && flags['impl-run'].length ? new Set(flags['impl-run']) : null;
  const implMansAll = runs.manifests.filter(({ obj: m }) => m && m.role === 'implementer' && m.final_status === 'committed'
    && typeof m.commit === 'string' && /^[0-9a-f]{40}$/i.test(m.commit));
  // --impl-run pins commits, not run_ids: every implementer manifest for a
  // pinned commit must count, or a same-commit manifest in the reviewer
  // family could be hidden by naming only one run.
  const implMans = implRuns
    ? implMansAll.filter(({ obj: m }) => implMansAll.some(({ obj: p }) => implRuns.has(p.run_id)
      && p.commit.toLowerCase() === m.commit.toLowerCase()))
    : implMansAll;
  const commitFam = new Map();
  const revList = gate.git(repoRoot, ['rev-list', `${baseSha}..${branchTip}`]);
  if (revList.status !== 0) return stop(2, 'usage', 'cannot list branch commits');
  const codeCommits = [];
  for (const sha of revList.stdout.split('\n').map((s) => s.trim()).filter(Boolean)) {
    const changed = commitChangedFiles(repoRoot, sha);
    if (changed === null) return stop(2, 'usage', `cannot diff commit ${sha}`);
    const isCode = changed.some((f) => !/^project\/plans\/.+\.md$/.test(f) && !f.startsWith('.autopilot/mech-receipts/'));
    if (isCode) codeCommits.push(sha);
  }
  if (!codeCommits.length) {
    // No implementer manifest to attribute: warn and continue (PM ruling
    // 01MB45ZRDN3CM84Y7Z7XDV6Z7F). impl_family falls back to the family
    // derived from the review JSON above (already blocked if underivable).
    process.stderr.write(`m6-autoplan receipt: warning: no_impl_manifest: branch has no code commit with an implementer manifest; continuing with impl_family derived from review json (${reviewerFamily})\n`);
  }
  // Only manifests for this branch's code commits are in scope: unrelated
  // historical manifests in a shared runs dir must not abort the receipt.
  const codeSet = new Set(codeCommits.map((s) => s.toLowerCase()));
  for (const { obj: m } of implMans) {
    if (!codeSet.has(m.commit.toLowerCase())) continue;
    const fam = manifestFamily(m);
    if (fam === 'unknown') return stop(2, 'unknown_impl_family', `cannot derive family for implementer manifest ${m.run_id} (${m.runner}/${m.model})`);
    const key = m.commit.toLowerCase();
    if (!commitFam.has(key)) commitFam.set(key, new Set());
    commitFam.get(key).add(fam);
  }
  const missingImpl = codeCommits.filter((sha) => !commitFam.has(sha.toLowerCase()));
  if (missingImpl.length) {
    // Missing implementer manifest no longer blocks: warn and continue.
    // Known manifest families still count; with none, impl_family falls
    // back to the family derived from the review JSON (already blocked
    // above if that derivation is underivable — never fabricate one).
    process.stderr.write(`m6-autoplan receipt: warning: no_impl_manifest: code commit(s) without implementer manifest: ${missingImpl.join(', ')}; continuing with impl_family derived from review json (${reviewerFamily})\n`);
  }
  implFamilies = [...new Set(codeCommits.flatMap((sha) => [...(commitFam.get(sha.toLowerCase()) || [])]))];
  if (implFamilies.length) {
    implFamily = implFamilies.length === 1 ? implFamilies[0] : implFamilies.join(',');
  } else if (missingImpl.length || !codeCommits.length) {
    implFamily = reviewerFamily;
  }
  // Reviewer manifest: same runner/model/read_sha/log_path/verdict as review JSON.
  if (typeof rv.raw_log !== 'string' || !rv.raw_log.trim()) {
    return stop(2, 'no_review_manifest', 'review json lacks raw_log to match a reviewer manifest');
  }
  const headForMatch = String(rv.head_sha || '').toLowerCase();
  const revMan = runs.manifests.find(({ obj: m }) => m && m.role === 'reviewer' && m.final_status === 'reviewed'
    && m.runner === rv.runner && m.model === rv.model && String(m.read_sha || '').toLowerCase() === headForMatch
    && m.log_path === rv.raw_log && m.verdict === rv.verdict);
  if (!revMan) {
    return stop(2, 'no_review_manifest', `no reviewer manifest matches runner=${rv.runner} model=${rv.model} read_sha=${rv.head_sha} log_path=${rv.raw_log}`);
  }
  if (implFamilies.includes(reviewerFamily)) {
    return stop(2, 'same_family_review', `reviewer family (${reviewerFamily}) matches implementer family (${implFamily})`, { impl_family: implFamily, reviewer_family: reviewerFamily });
  }
  const headSha = resolveCommit(repoRoot, rv.head_sha);
  if (!headSha || gate.git(repoRoot, ['merge-base', '--is-ancestor', headSha, branchTip]).status !== 0) {
    return stop(2, 'review_head_not_ancestor', `review head_sha ${rv.head_sha} is not an ancestor of ${flags.branch} (${branchTip})`);
  }
  if (headSha !== branchTip) {
    // Only tool-owned files (this plan / this id's receipt+trio) may follow
    // the review head: the plan is added only, while receipt+trio may be
    // added or modified (a rerun receipt rewrites them in place); any other
    // status or path is unreviewed drift.
    const drift = gate.git(repoRoot, ['diff', '--name-status', '-z', headSha, branchTip]);
    const bad = [];
    if (drift.status !== 0) bad.push('<diff failed>');
    else {
      const parts = String(drift.stdout || '').split('\0').filter(Boolean);
      for (let i = 0; i < parts.length; i += 1) {
        const status = parts[i];
        if (status.startsWith('R') || status.startsWith('C')) {
          const f = parts[i + 2];
          bad.push(f || parts[i + 1] || '<missing-path>');
          i += 2;
          continue;
        }
        const f = parts[i + 1];
        const allowed = f && ((f === planPath && status === 'A')
          || ((f === receiptRel || f === trioRel) && (status === 'A' || status === 'M')));
        if (!allowed) bad.push(f || '<missing-path>');
        i += 1;
      }
    }
    if (bad.length) return stop(2, 'code_changed_after_review', `code changed after review head: ${bad.join(', ')}`, { changed: bad });
  }

  const fleetTask = flags['fleet-task'] || planMeta.fleetTask;
  if (fleetTask && !ULID_RE.test(fleetTask)) {
    return stop(2, 'usage', '--fleet-task must be a 26-char ULID');
  }

  const planTrailer = `Plan: ${gateCfg.repo}:${planPath}@${planSha}#${flags.id}`;
  const outBodyText = buildOutBody(bodyText, planTrailer);
  const reviewJsonAbs = path.resolve(flags['review-json']);
  const note = `工頭自動產生（m6-autoplan）；brief_sha256=${briefSha256}；PM ruling ${pmMsg}；impl=${implFamily}；reviewer=${rv.runner}/${rv.model}（${reviewerFamily}）`;

  let newTip;
  let wtDir;
  try {
    wtDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm6-autoplan-rcpt-'));
    _trackWt(wtDir, repoRoot);
    const addWt = gate.git(repoRoot, ['worktree', 'add', '--detach', wtDir, branchTip]);
    if (addWt.status !== 0) {
      return stop(1, 'worktree_failed', (addWt.stderr || addWt.stdout || '').trim());
    }

    const outDir = path.join(wtDir, '.autopilot', 'mech-receipts');
    const rcptRun = spawnSync('bash', [
      M6_RECEIPT_SH,
      '--plan', `${planPath}@${planSha}`,
      '--id', flags.id,
      '--impl-branch', branchTip,
      '--review-json', reviewJsonAbs,
      '--pm-msg', pmMsg,
      '--base', baseSha,
      '--repo-root', repoRoot,
      '--out-dir', outDir,
      '--note', note,
    ], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 120000 });
    if (rcptRun.status !== 0) {
      return stop(2, 'm6_receipt_failed', (rcptRun.stderr || rcptRun.stdout || '').trim());
    }

    const added = gate.git(wtDir, ['add', '-f', '--', receiptRel, trioRel]);
    if (added.status !== 0) {
      return stop(1, 'git_add_failed', (added.stderr || added.stdout || '').trim());
    }
    const diffCached = gate.git(wtDir, ['diff', '--cached', '--quiet']);
    if (diffCached.status === 0) {
      newTip = branchTip;
    } else {
      const commitLines = [
        `[m6] ${flags.id} 機制收據（Plan ${planSha.slice(0, 10)}，PM ${pmMsg.slice(0, 10)}）`,
        '',
        `工頭自動產生（brief sha256: ${briefSha256}）。`,
      ];
      if (fleetTask) commitLines.push('', `Fleet-Task: ${fleetTask}`);
      const committed = gate.git(wtDir, ['commit', '-m', commitLines.join('\n')]);
      if (committed.status !== 0) {
        return stop(1, 'git_commit_failed', (committed.stderr || committed.stdout || '').trim());
      }
      newTip = resolveCommit(wtDir, 'HEAD');
      if (!newTip) return stop(1, 'git_commit_failed', 'cannot resolve receipt commit sha');
    }

    // Dry-run the real M6 gate BEFORE advancing the branch ref or writing --out-body
    const newMt = gate.git(wtDir, ['merge-tree', '--write-tree', baseSha, newTip]);
    if (newMt.status !== 0) {
      return stop(1, 'merge_conflict', 'receipt commit does not merge cleanly into base');
    }
    const newMergedTree = newMt.stdout.split('\n')[0].trim();
    const tmpMsgFile = path.join(wtDir, '.git-m6-dryrun-msg.txt');
    fs.writeFileSync(tmpMsgFile, outBodyText, 'utf8');
    const gateRun = spawnSync(process.execPath, [
      CHECK_RECEIPT_JS,
      '--mech-gate',
      '--repo-root', wtDir,
      '--base', baseSha,
      '--tip', newMergedTree,
      '--message-file', tmpMsgFile,
      '--ledger', outDir,
    ], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 120000 });
    fs.rmSync(tmpMsgFile, { force: true });

    let gateJson = null;
    try {
      const lines = (gateRun.stdout || '').trim().split('\n').filter(Boolean);
      gateJson = lines.length ? JSON.parse(lines[lines.length - 1]) : null;
    } catch { gateJson = null; }

    if (gateRun.status !== 0 || !gateJson || gateJson.result !== 'pass' || gateJson.reason !== 'plan_receipt_ok') {
      const why = (gateJson && gateJson.reason) || (gateRun.stderr || gateRun.stdout || '').trim() || `exit ${gateRun.status}`;
      return stop(1, 'gate_blocked', why, { gate: gateJson || undefined });
    }

    // Advance branch ref atomically (CAS)
    if (newTip !== branchTip) {
      const upd = gate.git(repoRoot, ['update-ref', branchRef.full, newTip, branchTip]);
      if (upd.status !== 0) {
        return stop(1, 'update_ref_failed', (upd.stderr || upd.stdout || '').trim());
      }
    }

    if (flags['clean-seed-ref']) {
      const cleanRef = normalizeSeedRef(flags['clean-seed-ref'], flags.id);
      if (cleanRef.startsWith('refs/heads/m6seed/')) {
        gate.git(repoRoot, ['update-ref', '-d', cleanRef]);
      }
    }
  } finally {
    if (wtDir) _cleanupWt(wtDir);
  }

  fs.mkdirSync(path.dirname(path.resolve(flags['out-body'])), { recursive: true });
  fs.writeFileSync(flags['out-body'], outBodyText, 'utf8');

  appendCounter(counterPath, { ts: new Date().toISOString(), cmd: 'receipt', result: 'generated', reason: 'receipt_generated', branch: branchLabel });
  process.stdout.write(`${JSON.stringify({
    m6: 'generated',
    branch: flags.branch,
    receipt_commit: newTip,
    plan: `${gateCfg.repo}:${planPath}@${planSha}#${flags.id}`,
    receipt_path: receiptRel,
    trio_path: trioRel,
    brief_sha256: briefSha256,
    pm_ruling: pmMsg,
    impl_family: implFamily,
    reviewer_family: reviewerFamily,
    gate_reason: 'plan_receipt_ok',
    out_body: flags['out-body'],
  })}\n`);
  return 0;
}

function buildOutBody(bodyText, planTrailer) {
  const norm = String(bodyText || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const trimmed = norm.replace(/\s+$/, '');
  const hasSame = trimmed.split('\n').some((l) => l.trim() === planTrailer);
  if (hasSame) return `${trimmed}\n`;
  if (!trimmed) return `${planTrailer}\n`;
  return `${trimmed}\n\n${planTrailer}\n`;
}

function main(argv = process.argv.slice(2)) {
  const cmd = argv[0];
  if (!cmd || cmd === '-h' || cmd === '--help') {
    usage(process.stdout);
    return 0;
  }
  if (cmd !== 'plan' && cmd !== 'receipt') {
    process.stderr.write(`m6-autoplan: unknown subcommand: ${cmd}\n`);
    usage(process.stderr);
    return 2;
  }
  let flags;
  try {
    flags = parseFlags(argv.slice(1));
  } catch (err) {
    const counterPath = defaultCounterPath(process.env);
    appendCounter(counterPath, { ts: new Date().toISOString(), cmd, result: 'stopped', reason: 'usage', branch: '' });
    process.stderr.write(`m6-autoplan ${cmd}: ${err.message}\n`);
    process.stdout.write(`${JSON.stringify({ m6: 'stopped', reason: 'usage', detail: err.message })}\n`);
    return 2;
  }
  if (flags.help) {
    usage(process.stdout);
    return 0;
  }
  const counterPath = flags['counter-file'] || defaultCounterPath(process.env);
  if (cmd === 'plan') return runPlan(flags, counterPath);
  return runReceipt(flags, counterPath);
}

if (require.main === module) {
  process.exit(main());
}

module.exports = {
  main,
  _trackWt,
  parseBrief,
  validateScopePath,
  classifyLocalImplementer,
  resolveReviewerFamily,
  loadAutoplanConfig,
  parsePlanMetadata,
};
