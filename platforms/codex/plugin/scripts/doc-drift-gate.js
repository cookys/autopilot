#!/usr/bin/env node
/**
 * Generic deterministic doc-drift gate (Layer 1 baseline) for autopilot:doc-sync.
 * Ported from scripts/doc-drift-gate.py.
 *
 * Nested-worktree rule: any subdirectory that is itself a git worktree/repo root
 * (carries its own `.git` file or dir) is skipped entirely, for every check below —
 * they all consume the single `files` list produced by getMdFiles(), so the skip is
 * enforced at one choke point. Rationale: a nested worktree (e.g. .claude/worktrees/
 * agent-*, a live background-agent checkout) is a DIFFERENT repository; its docs'
 * relative links/script-refs resolve against ITS OWN root, not this scan's
 * AUDIT_ROOT/cwd — scanning it produces false drift. `.claude/worktrees` in
 * DEFAULT_EXCLUDES is a fast path in front of this; isNestedGitRoot() below is the
 * general rule and catches any other nested repo/worktree regardless of location.
 */

const fs = require('fs');
const path = require('path');
// Paths come from the layout registry (scripts/lib/repo-layout.js), never from literals here.
const LAYOUT = require('./lib/repo-layout.js');
// Autopilot-only frozen consult transcripts in DEFAULT_EXCLUDES. This stays the registry
// path for this plugin (LAYOUT.path at load), not the audited repo: those three files do
// not exist in a consumer. Script-ref exemptions are resolved per AUDIT_ROOT inside
// isScriptRefExemptDoc — AUDIT_ROOT is assigned in main(), after this module loads.
const PLANS_EVIDENCE_DIR = LAYOUT.path('plans_evidence_dir');
const HOOK_TESTS_DIR = LAYOUT.path('hook_tests_dir');
const CODEX_PLUGIN_DIR = LAYOUT.path('codex_plugin_dir');
const EVALS_DIR = LAYOUT.path('evals_dir');
const SCRIPTS_DIR = LAYOUT.path('scripts_dir');
const CLAUDE_DIR = LAYOUT.path('claude_dir');
// Guarded: a vendored copy of this gate without scripts/lib/ degrades to "nothing sealed".
let sealedDocFiles = () => new Set();
try {
  ({ sealedDocFiles } = require('./lib/sealed-docs.js'));
} catch (e) {
  // Only an absent lib degrades to "nothing sealed"; any other failure (syntax error, throw at
  // load) would silently un-seal every file, so say so.
  if (!e || e.code !== 'MODULE_NOT_FOUND') {
    process.stderr.write(`doc-drift-gate: WARNING sealed-docs.js failed to load (${e && e.message}); sealed files are NOT skipped\n`);
  }
}

const DEFAULT_EXCLUDES = [
  ".git",
  "target",
  "node_modules",
  "_archive",
  ".venv",
  ".opencode",
  "_bodies",
  // hippo store: tracked, tool-written body copies whose relative links dangle from .hippo/bodies/; the store owns them.
  ".hippo",
  CODEX_PLUGIN_DIR,
  // Byte-frozen eval fixtures (digest-pinned byte-copies of live skills; their relative
  // links intentionally dangle from the pack location — rewriting them would break the
  // byte-identity the skill-onoff arm-parity tests assert).
  `${EVALS_DIR}/skill-onoff/packs`,
  // Role-kit pilot fixtures (digest-stamped by evals/rolekit/stamp-rolekit.js): the skill copies under kits/ and placebo/
  // keep their original relative links, which dangle from the eval location; rewriting them would break the stamp.
  `${EVALS_DIR}/skill-onoff/step7-usage-ab`, // frozen A/B arm copies of live skills; links dangle from the arm dir
  "tests/fixtures/plan-tracking-resume-v3.md", // frozen plan-tracking fixture; its script names are the fixture's own
  `${EVALS_DIR}/rolekit/kits`,
  `${EVALS_DIR}/rolekit/placebo`,
  // Findings-batch cell fixtures: the READMEs/task.md under here are what the eval agent reads inside its own cell repo,
  // where `scripts/merge-lane.sh` etc. are the fixture's stubs (cc/stubs/scripts), not this repo's scripts/.
  `${EVALS_DIR}/skill-onoff/fbatch/cc`,
  `${EVALS_DIR}/skill-onoff/fbatch/cc-v2`, // findings-batch-v2 copy of the same fixtures
  `${EVALS_DIR}/skill-onoff/fbatch/cc-v3`, // findings-batch-v3 copy of the same fixtures
  // Digest-pinned byte-copy fixture (frozen 2026-08-28) of .claude/review-loop-config.md;
  // its relative links intentionally dangle from hooks/tests/fixtures/ — rewriting them
  // would break the byte identity that hooks/tests/*.sh pin against.
  `${HOOK_TESTS_DIR}/fixtures/pre-consult-discuss-review-loop-config.md`,
  // Frozen pre-SSOT roster (2026-11-06): the old built-in seat defaults as a roster file, used by the resolver suites
  // through resolve-legacy-fixture.sh. Its relative links dangle from hooks/tests/fixtures/ for the same reason.
  `${HOOK_TESTS_DIR}/fixtures/review-loop-roster.pre-ssot-2026-11-06.md`,
  // PM-intake fixture: a copy of the PM repo's constraints.md; it names the PM repo's scripts/ledger.sh, which this repo does not have.
  'hooks/fixtures/pm-intake/constraints.md',
  // Fast path in front of the general nested-git-root rule below (isNestedGitRoot):
  // live background-agent worktrees under .claude/worktrees/ are separate git repos
  // whose scripts/... references resolve against THEIR OWN root, not this scan's
  // AUDIT_ROOT — scanning them here produces false drift for whichever repo isn't
  // the one currently checked out there.
  `${CLAUDE_DIR}/worktrees`,
  // Verbatim consult transcripts quoting ANOTHER machine's absolute paths (frozen evidence:
  // rewriting them would falsify the record). Listed file by file on purpose — the rest of
  // evidence/ is live (new evidence lands there) and stays scanned.
  `${PLANS_EVIDENCE_DIR}/2026-09-16-blind-review-redesign/consult-gpt-6-astra.md`,
  `${PLANS_EVIDENCE_DIR}/2026-09-16-red-verification-repair/consult-codex-answer.md`,
  `${PLANS_EVIDENCE_DIR}/2026-09-21-foreman-exam-design-consult/gpt-6-astra-via-codex.md`
];

// Regex configuration
const FILE_EXT = /\.[A-Za-z0-9]{1,8}$/;
const GH_REL = /(^|\/)(commit|commits|issues|pull|releases|blob|tree|compare|wiki)(\/|$)/;

/**
 * Normalizes text/markdown files only before any checks, using extension/UTF-8 checks.
 * Normalize CRLF to LF. Keep generated output strings LF only.
 */
function readTextFileNormalized(filePath) {
  if (!filePath.endsWith('.md')) {
    return null;
  }
  let buffer;
  try {
    buffer = fs.readFileSync(filePath);
  } catch (err) {
    console.error(`Error reading file ${filePath} (repository root: ${AUDIT_ROOT}):`, err.message);
    process.exit(1); // Fail closed on file read exception
  }

  // Simple UTF-8 validation
  const text = buffer.toString('utf8');
  if (text.includes('\uFFFD') || text.includes('\u0000')) {
    // Binary or invalid UTF-8: skip, but DISCLOSE it (no-silent-caps) — a non-UTF-8
    // .md with a broken link would otherwise pass the gate unchecked.
    console.error(`[WARN] doc-drift-gate: skipped non-UTF-8 .md (unchecked): ${filePath}`);
    return null;
  }
  // Normalize CRLF to LF
  return text.replace(/\r\n/g, '\n');
}

// General rule (the fast-path .claude/worktrees exclude above is a shortcut in front
// of this, not a replacement for it): a subdirectory that is itself a git worktree or
// repo root — i.e. carries its own `.git` (dir for a normal repo, file for a linked
// worktree's gitdir pointer) — is a DIFFERENT repository than the one being scanned.
// Its markdown's scripts/... references, relative links, etc. resolve against ITS OWN
// root, not this scan's AUDIT_ROOT/cwd, so descending into it produces false drift.
// Only checked on subdirectories encountered during the walk, never on the scan roots
// themselves (which legitimately carry `.git`) — see call site below.
function isNestedGitRoot(dirpath) {
  try {
    fs.lstatSync(path.join(dirpath, '.git'));
    return true;
  } catch {
    return false;
  }
}

/**
 * Traverse the directories recursively (using built-in fs synchronous APIs to replicate the behavior of os.walk).
 */
// An exclude containing "/" is a path PREFIX, matched on whole segments ("docs/plans/x"
// never hides "docs/plans/xy"), and is tried against the path relative to the scan root AND
// the path relative to the audited repo root (AUDIT_ROOT) - so a default like
// "platforms/codex/plugin" still applies when the scan root is a subdirectory such as "docs".
// An exclude without "/" is a directory/file NAME matched as a whole segment at any depth
// (".git", "_archive", ...) - not a substring, so ".git" does not hide ".github".
function isExcluded(fullPath, scanRoot, excludes) {
  const norm = rel => rel.split(path.sep).join('/');
  const fromScan = norm(path.relative(scanRoot, fullPath));
  const rels = [fromScan, norm(path.relative(AUDIT_ROOT, fullPath))]
    .filter(r => r !== '' && r !== '.');
  if (!rels.length) return false;
  const segs = fromScan.split('/');
  return excludes.some(x => {
    const e = x.replace(/\/+$/, '');
    if (e.includes('/')) return rels.some(r => r === e || r.startsWith(e + '/'));
    return segs.includes(e);
  });
}

function getMdFiles(roots, excludes) {
  const out = new Set();
  // Sealed docs (a digest pins their bytes — see lib/sealed-docs.js) are frozen records, like
  // the file-by-file frozen transcripts in DEFAULT_EXCLUDES: judged by no check, because the only "fix" is a byte edit that breaks
  // the seal (13976b30 did exactly that to a plan locked by a mission sources manifest).
  const sealed = sealedDocFiles(AUDIT_ROOT);
  let scanRoot = '.';

  function walk(dirpath) {
    if (isExcluded(dirpath, scanRoot, excludes)) {
      return;
    }
    let entries;
    try {
      entries = fs.readdirSync(dirpath, { withFileTypes: true });
    } catch (err) {
      console.error(`Error reading directory ${dirpath} (repository root: ${AUDIT_ROOT}):`, err.message);
      process.exit(1); // Fail closed
    }

    for (const entry of entries) {
      const fullPath = path.join(dirpath, entry.name);
      if (isExcluded(fullPath, scanRoot, excludes)) {
        continue;
      }

      let isFile = entry.isFile();
      let isDirectory = entry.isDirectory();
      if (entry.isSymbolicLink()) {
        try {
          const targetStat = fs.statSync(fullPath);
          isFile = targetStat.isFile();
          isDirectory = targetStat.isDirectory();
        } catch (err) {
          // Broken symlink, ignore
          continue;
        }
      }

      if (isDirectory && !entry.isSymbolicLink()) {
        if (isNestedGitRoot(fullPath)) {
          continue; // nested worktree/repo root — see isNestedGitRoot doc comment
        }
        walk(fullPath);
      } else if (isFile && entry.name.endsWith('.md')) {
        if (sealed.has(path.relative(AUDIT_ROOT, path.resolve(fullPath)).split(path.sep).join('/'))) continue;
        out.add(fullPath);
      }
    }
  }

  for (const root of roots) {
    let stat;
    try {
      stat = fs.statSync(root);
    } catch (err) {
      console.error(`Error stating root path ${root} (repository root: ${AUDIT_ROOT}):`, err.message);
      process.exit(2); // Exit with code 2 for usage/CLI errors (invalid root path)
    }

    if (stat.isDirectory()) {
      scanRoot = root;
      walk(root);
    }
  }

  return Array.from(out).sort();
}

function checkLinks(files) {
  const bad = [];
  for (const md of files) {
    const text = readTextFileNormalized(md);
    if (text === null) {
      continue;
    }
    const base = path.dirname(md);
    const relMd = path.relative(process.cwd(), md);

    const regex = /\]\(([^)]+)\)/g;
    let match;
    while ((match = regex.exec(text)) !== null) {
      const link = match[1];
      if (link.startsWith("http://") || link.startsWith("https://") || link.startsWith("#") || link.startsWith("mailto:")) {
        continue;
      }
      if (/[<>{}|]/.test(link)) {
        continue;
      }
      const linkPath = link.split("#")[0];
      if (!linkPath || GH_REL.test(linkPath)) {
        continue;
      }
      // only judge links that clearly target a file (has extension) or a dir
      if (!(linkPath.endsWith("/") || FILE_EXT.test(linkPath))) {
        continue;
      }
      const targetPath = path.normalize(path.join(base, linkPath));
      if (!fs.existsSync(targetPath)) {
        bad.push(`${relMd}: ${link}`);
      }
    }
  }
  return { name: "links", ok: bad.length === 0, details: bad };
}

function checkFences(files) {
  const bad = [];
  for (const md of files) {
    const text = readTextFileNormalized(md);
    if (text === null) {
      continue;
    }
    const lines = text.split('\n');
    let n = 0;
    for (const line of lines) {
      if (line.trimStart().startsWith('```')) {
        n++;
      }
    }
    if (n % 2 !== 0) {
      const relMd = path.relative(process.cwd(), md);
      bad.push(`${relMd}: ${n} fence lines (odd → unbalanced)`);
    }
  }
  return { name: "fences", ok: bad.length === 0, details: bad };
}

// The repository being audited, not the repository that installed this gate.
// main() sets this from --repo-root or the git top-level of the caller's cwd before checks run.
function gitToplevel(dir) {
  try {
    return require('child_process').execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

let AUDIT_ROOT = gitToplevel(process.cwd()) || process.cwd();

// Known executable-script extensions a `scripts/...` reference can carry.
const SCRIPT_EXT_RE = /\.(sh|bash|js|mjs|cjs|ts|py|ps1)$/;
// Captures REPO-ROOT-relative script references like `scripts/foo.sh` in backticks
// or prose. The negative lookbehind anchors `scripts/` to the autopilot repo root:
// it rejects `.claude/scripts/...` (a consuming project's own script), `../x/scripts/...`
// (another repo), and `myscripts/...`. Relative-path *markdown links* to scripts
// (`[x](../scripts/foo.sh)`) are validated by checkLinks instead, so anchoring here
// loses no coverage. Stops at the extension (excludes a `:line@sha` evidence suffix);
// glob/placeholder refs are filtered out below.
const SCRIPT_REF_RE = new RegExp(`(?<![\\w./-])(?:\\.\\/)?${SCRIPTS_DIR.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\/[A-Za-z0-9_./-]+\\.(?:sh|bash|js|mjs|cjs|ts|py|ps1)\\b`, 'g');
// Backticked BARE basename like `tree.sh` (no path). Only flagged when scripts/ holds
// that stem under a DIFFERENT extension (a rename) — so `jest.config.js` or a consumer
// script name never trips it, but `tree.sh` (→ scripts/tree.js) does. Non-backticked
// prose mentions are intentionally NOT gated (unbounded false-positive risk).
const BARE_SCRIPT_RE = /`([A-Za-z0-9_-]+\.(?:sh|bash|js|mjs|cjs|ts|py|ps1))`/g;

// The script-ref existence check applies to ACTIVE operational docs of the audited repo only.
// Exempt:
//   - the plans dir, the plans evidence dir and the projects dir — period-accurate
//     history/tracking (named scripts as they were at the time, e.g. tree.sh before
//     the Node port). The evidence dir needs its own entry: it used to sit under the
//     plans dir, and stopped being covered when the layout registry moved plans out.
//     Resolved with pathFor(AUDIT_ROOT) at call time: main() assigns AUDIT_ROOT after
//     load, and a consumer keeps these under docs/ while this plugin's registry does not.
//   - CHANGELOG.md — immutable release history (same period-accuracy rationale)
//   - project-config-template/ — templates describe a CONSUMING project's own
//     scripts (e.g. `scripts/check-doc-drift.py`), not autopilot's
function isScriptRefExemptDoc(relPath) {
  const p = relPath.replace(/\\/g, '/');
  const plansDir = LAYOUT.pathFor(AUDIT_ROOT, 'plans_dir');
  const plansEvidenceDir = LAYOUT.pathFor(AUDIT_ROOT, 'plans_evidence_dir');
  const projectsDir = LAYOUT.pathFor(AUDIT_ROOT, 'projects_dir');
  return p.startsWith(`${plansDir}/`)
    || p.startsWith(`${plansEvidenceDir}/`)
    || p.startsWith(`${projectsDir}/`)
    || p.startsWith('docs/plans/') // stragglers written under the pre-relayout plans dir: period-accurate, same rationale
    || p.startsWith('project-config-template/')
    || p === 'CHANGELOG.md';
}

// checkScriptRefs — a referenced scripts/<name>.<ext> that does not exist is
// drift (an operational command a future agent will try to run). Mechanizes the
// finding class where docs kept naming tree.sh/qc-panel.sh/risk-counter.sh after
// they became .js. When the exact file is missing but a sibling with a different
// known extension exists, the message points at the likely rename.
// Shallow search (depth ≤ 3) for `base` under `dir` — used to clear bare script
// refs that point at files living beside/under the doc (eval fixtures etc.).
function existsNearDoc(dir, base, depth = 3) {
  if (fs.existsSync(path.join(dir, base))) return true;
  if (depth <= 0) return false;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const e of entries) {
    if (!e.isDirectory() || e.name === 'node_modules' || e.name.startsWith('.')) continue;
    if (existsNearDoc(path.join(dir, e.name), base, depth - 1)) return true;
  }
  return false;
}

// A `scripts/...` reference resolves against the referencing doc's OWN directory
// first (a subproject README describing its own scripts/ subtree, e.g. viewer/
// README.md's `scripts/test-*.mjs` meaning viewer/scripts/test-*.mjs), falling
// back to AUDIT_ROOT (the repo-root convention used by autopilot's own docs).
// A reference counts as present if either resolution exists.
function scriptRefExists(md, ref) {
  if (fs.existsSync(path.join(AUDIT_ROOT, ref))) return true;
  if (fs.existsSync(path.join(path.dirname(md), ref))) return true;
  return false;
}

function checkScriptRefs(files) {
  const bad = [];
  // Inventory of scripts/ stems → filenames, to catch BARE backticked renamed refs
  // (`tree.sh` when only scripts/tree.js exists). Built once; absent dir → bare check
  // is a no-op.
  const scriptStems = new Map();
  try {
    for (const f of fs.readdirSync(path.join(AUDIT_ROOT, SCRIPTS_DIR))) {
      if (!SCRIPT_EXT_RE.test(f)) continue;
      const stem = f.replace(SCRIPT_EXT_RE, '');
      if (!scriptStems.has(stem)) scriptStems.set(stem, new Set());
      scriptStems.get(stem).add(f);
    }
  } catch { /* no scripts/ dir → skip bare check */ }
  for (const md of files) {
    const relMd = path.relative(process.cwd(), md);
    if (isScriptRefExemptDoc(path.relative(AUDIT_ROOT, md))) {
      continue;
    }
    const text = readTextFileNormalized(md);
    if (text === null) {
      continue;
    }
    const seen = new Set();
    let m;
    SCRIPT_REF_RE.lastIndex = 0;
    while ((m = SCRIPT_REF_RE.exec(text)) !== null) {
      const ref = m[0];
      if (ref.includes('*') || ref.includes('?') || ref.includes('{') || ref.includes('<')) {
        continue; // glob / placeholder, not a concrete path
      }
      if (seen.has(ref)) {
        continue;
      }
      seen.add(ref);
      if (scriptRefExists(md, ref)) {
        continue;
      }
      // Missing — does a sibling with a different known extension exist?
      const stem = ref.replace(SCRIPT_EXT_RE, '');
      let hint = 'no such file';
      try {
        const dir = path.dirname(path.join(AUDIT_ROOT, stem));
        const base = path.basename(stem);
        const sibling = fs.readdirSync(dir).find(
          f => f.replace(SCRIPT_EXT_RE, '') === base && SCRIPT_EXT_RE.test(f)
        );
        if (sibling) {
          hint = `did you mean ${SCRIPTS_DIR}/${sibling}? (renamed)`;
        }
      } catch { /* dir unreadable → keep generic hint */ }
      bad.push(`${relMd}: \`${ref}\` — ${hint}`);
    }
    // Bare backticked basenames: `tree.sh` etc. Flag only when the exact file is
    // absent from scripts/ but the stem exists under another extension (a rename).
    let bm;
    BARE_SCRIPT_RE.lastIndex = 0;
    while ((bm = BARE_SCRIPT_RE.exec(text)) !== null) {
      const base = bm[1];
      if (seen.has(base)) continue;
      if (fs.existsSync(path.join(AUDIT_ROOT, SCRIPTS_DIR, base))) continue; // real bare script ref
      // A doc may describe a file that lives beside/under it (eval fixtures,
      // project-local scripts) — local existence beats the repo-scripts rename
      // heuristic. Shallow walk, only runs when a finding is about to be raised.
      if (existsNearDoc(path.dirname(md), base)) continue;
      const siblings = scriptStems.get(base.replace(SCRIPT_EXT_RE, ''));
      if (siblings && siblings.size > 0) {
        seen.add(base);
        bad.push(`${relMd}: \`${base}\` — did you mean ${SCRIPTS_DIR}/${[...siblings][0]}? (renamed; bare ref)`);
      }
      // else: not a known autopilot script stem → not flagged (avoid prose false positives)
    }
  }
  return { name: "script-refs", ok: bad.length === 0, details: bad };
}

const HELP = `doc-drift-gate.js — deterministic doc-drift gate (links + fences + script refs).

Usage:
  scripts/doc-drift-gate.js [root ...] [--repo-root <path>] [--exclude <name|path-prefix> ...]

  root        one or more paths to scan for .md files (default: ".")
  --repo-root repository against which repo-relative scripts/... refs resolve
              (default: git top-level of the current directory, falling back to cwd)
  --exclude   add a skip entry (repeatable): a bare name matches a whole path segment at any depth; an entry with "/" is a path prefix relative to the scan root or the repo root

Checks:
  links        intra-repo markdown links resolve
  fences       code-fence balance
  script-refs  scripts/<name>.<ext> and ./scripts/... refs exist, resolved against
               either --repo-root or the referencing doc's own directory (a
               subproject README's scripts/... is read relative to itself first),
               plus backticked BARE renamed refs (\`tree.sh\` when only
               scripts/tree.js exists).
               Active docs only (docs/plans, docs/projects, CHANGELOG.md,
               project-config-template/ are period-accurate / consumer-scoped, skipped).
               Non-backticked prose mentions are not gated (false-positive risk).

Exit codes:
  0  no drift found
  1  drift found (broken intra-repo link / unbalanced fence / stale script ref) / read error
  2  usage error
`;

function main(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(HELP);
    process.exit(0);
  }
  const roots = [];
  const excludes = [...DEFAULT_EXCLUDES];
  let auditRoot = gitToplevel(process.cwd()) || process.cwd();
  let i = 0;
  while (i < argv.length) {
    if (argv[i] === "--repo-root") {
      if (i + 1 >= argv.length) {
        console.error(`Error: --repo-root requires an argument (repository root: ${auditRoot}).`);
        process.exit(2);
      }
      auditRoot = path.resolve(argv[i + 1]);
      i += 2;
    } else if (argv[i] === "--exclude") {
      if (i + 1 >= argv.length) {
        console.error(`Error: --exclude requires an argument (repository root: ${auditRoot}).`);
        process.exit(2);
      }
      excludes.push(argv[i + 1]);
      i += 2;
    } else {
      roots.push(argv[i]);
      i += 1;
    }
  }
  if (roots.length === 0) {
    roots.push(".");
  }

  try {
    if (!fs.statSync(auditRoot).isDirectory()) throw new Error('not a directory');
  } catch (err) {
    console.error(`Error stating repository root ${auditRoot}:`, err.message);
    process.exit(2);
  }
  AUDIT_ROOT = auditRoot;

  const files = getMdFiles(roots, excludes);

  let out = `doc-drift gate (baseline: links + fences + script-refs) — ${files.length} md files\n`;
  out += "========================================\n";

  let failed = 0;
  const checks = [checkLinks(files), checkFences(files), checkScriptRefs(files)];
  for (const check of checks) {
    const status = check.ok ? "PASS" : "FAIL";
    out += `[${status}] ${check.name}\n`;
    for (const detail of check.details) {
      out += `       - ${detail}\n`;
    }
    if (!check.ok) {
      failed += 1;
    }
  }
  out += "========================================\n";
  if (failed > 0) {
    out += `${failed} check(s) FAILED\n`;
    out += `repository root: ${AUDIT_ROOT} (--repo-root overrides it)\n`;
    process.stdout.write(out);
    process.exit(1);
  }
  out += "baseline doc-drift checks green\n";
  process.stdout.write(out);
  process.exit(0);
}

// Trap any unexpected error to Fail Closed
process.on('uncaughtException', (err) => {
  console.error(`CRITICAL: Unexpected exception in doc-drift-gate (repository root: ${AUDIT_ROOT}):`, err);
  process.exit(1);
});

if (require.main === module) {
  main(process.argv.slice(2));
}
