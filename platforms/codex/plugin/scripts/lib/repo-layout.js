#!/usr/bin/env node
'use strict';
/**
 * repo-layout.js - the one registry of where things live in this repo (3.0.0 relayout, section 2).
 *
 * Node API and shell CLI, built-ins only. The registry holds: the current stage, named paths, the
 * placement decision table, the top-level and root-file allowlists, and per-file exceptions.
 *
 * Stages run bootstrap -> P1 -> P2 -> P3 -> P4 -> P5. Each relayout generator moves files and then
 * advances `stage`; a placement rule is enforced only from its `active_from` stage on. There is exactly
 * one layout in force per merge and NO path aliases: a reader asks `path(key)` and gets the path that
 * is valid at the current stage.
 *
 * API:  stage()  path(key)  (derived keys: backlog_dir, guide_dir)  pathFor(repoRoot, key)  isThisProject(repoRoot)  rules({activeOnly})  allowlists()  exceptions()  validate(data)  load()
 *       manifestBase(repoRoot, manifestFile)            the directory a sources manifest's plan_path/rubric_path
 *                                                       are relative to ({base, source: 'exception'|'registry'|'manifest-dir'})
 *       containedPath(base, rel)                        the single containment check (literal + realpath) both of them use
 *       resolveManifestPath(repoRoot, manifestFile, rel) absolute path of one plan_path/rubric_path; throws
 *                                                       (code MANIFEST_PATH_ESCAPE) unless it stays inside that base
 * CLI:  node scripts/lib/repo-layout.js stage            print the stage
 *       node scripts/lib/repo-layout.js path <key>       print one path (exit 2 on unknown key)
 *       node scripts/lib/repo-layout.js --json           print the whole registry
 *       node scripts/lib/repo-layout.js rules [--active] | allowlists | exceptions
 *       node scripts/lib/repo-layout.js manifest-base <manifest-file> [--repo-root DIR]
 *       node scripts/lib/repo-layout.js manifest-path <manifest-file> <rel-path> [--repo-root DIR]   (exit 2 on escape)
 * Manifest base (D9.2): a sources manifest resolves its plan_path / rubric_path against
 * `paths.manifest_plan_base` (docs at bootstrap, project from P1). An exception that carries `plan_base`
 * declares its own base for that one manifest (a manifest left in docs/ keeps docs/). The repo root is always
 * given by the caller (CLI: --repo-root, default cwd); a manifest outside it is refused (MANIFEST_OUTSIDE_REPO).
 * Test override: env REPO_LAYOUT_REGISTRY=<json file> (or `--registry <file>`) replaces the whole
 * registry with that JSON, so tests never touch the real one.
 *
 * Placement rules are checked by scripts/layout-lint.js. A rule's `match` is
 * {include:[regex], exclude:[regex]} over repo-relative posix paths and describes a MISPLACED file; a
 * rule with `match: null` is declared but has no checker yet, and layout-lint refuses (exit 2) to run
 * once such a rule is active, so a rule can never be switched on without a checker.
 */

const fs = require('fs');
const path = require('path');

const STAGES = ['bootstrap', 'P1', 'P2', 'P3', 'P4', 'P5'];

const DEFAULT_REGISTRY = {
  version: 1,
  stage: 'P2',

  // Named paths. Value = the path at the CURRENT stage; generators rewrite these when they move files.
  paths: {
    docs_dir: 'docs',
    plans_dir: 'project/plans',
    plans_archive_dir: 'project/plans/_archive',
    plans_evidence_dir: 'evidence',
    projects_dir: 'project/projects',
    projects_index: 'project/projects/INDEX.md',
    projects_archive_dir: 'project/projects/_archive',
    backlog_file: 'project/backlog/BACKLOG.md',
    missions_dir: 'project/missions',
    manifest_plan_base: 'project',
    metrics_dir: 'docs/metrics',
    surface_lines_baseline: 'docs/metrics/surface-lines.json',
    settings_reference: 'docs/guide/settings-reference.md',
    hook_harness_matrix_doc: 'docs/dev/hook-harness-matrix.md',
    scripts_inventory_doc: 'docs/scripts-inventory.md',
    events_contract_doc: 'docs/dev/events-contract.md',
    schemas_dir: 'schemas',
    events_schema: 'schemas/events.schema.json',
    events_baseline: 'schemas/events.baseline.json',
    hooks_dir: 'hooks',
    hooks_shared_dir: 'hooks/_shared',
    hooks_json: 'hooks/hooks.json',
    opt_in_manifest: 'hooks/opt-in-manifest.json',
    hooks_readme: 'hooks/README.md',
    hook_harness_evidence: 'hooks/harness-support-evidence.json',
    post_tool_chain_lib: 'hooks/post-tool-chain-lib.js',
    stop_aggregator_lib: 'hooks/stop-aggregator-lib.js',
    subagent_start_chain: 'hooks/subagent-start-chain.js',
    hook_tests_dir: 'hooks/tests',
    suite_runner: 'hooks/tests/run.sh',
    serial_suites: 'hooks/tests/lib/serial-suites.txt',
    scripts_dir: 'scripts',
    scripts_lib_dir: 'scripts/lib',
    config_keys: 'scripts/lib/config-keys.json',
    sync_manifest: 'scripts/sync-manifest.json',
    leak_guard_registry: 'scripts/leak-guard-registry.json',
    codex_platform_dir: 'platforms/codex',
    codex_plugin_dir: 'platforms/codex/plugin',
    codex_hooks_dir: 'platforms/codex/hooks',
    codex_hooks_json: 'platforms/codex/hooks/hooks.json',
    opencode_plugin_dir: 'platforms/opencode/plugin',
    claude_dir: '.claude',
    mission_routing_config: '.claude/mission-routing-config.json',
    owner_kernel_governance: '.claude/owner-kernel-governance.json',
    evals_dir: 'evals',
    skill_onoff_pack_manifest: 'evals/skill-onoff/packs/manifest.json',
  },

  // Placement decision table (plan section 1 with the F2 correction: work records before docs).
  // layout-lint applies it in order, first hit wins. A file claimed by a rule that is not yet active is
  // left alone (it is waiting for that stage), it does not fall through to a later rule.
  rules: [
    {
      id: 1, name: 'tests',
      condition: 'test files (*.test.*) and fixtures used by tests',
      destination: 'tests/unit/<tested source path>, or tests/integration/ when a test covers two or more modules',
      active_from: 'P3',
      match: {
        include: ['\\.test\\.(js|cjs|mjs|ts|tsx|sh|py)$', '^hooks/tests/', '^scripts/tests/'],
        exclude: ['^tests/', '^mods/', '^website/', '^platforms/', '^\\.opencode/', '^evals/', '^skill-creator-workspace/', '^docs/plans/evidence/', '^evidence/'],
      },
    },
    {
      id: 2, name: 'hook-main-file',
      condition: 'a file registered as a hook',
      destination: 'hooks/default/ or hooks/opt-in/, by whether hooks.json or opt-in-manifest.json lists it',
      active_from: 'P4', match: null,
    },
    {
      id: 3, name: 'shared-module',
      condition: 'a module required from two or more top-level directories',
      destination: 'lib/ (hooks/lib/ when only hooks use it)',
      active_from: 'P4', match: null,
    },
    {
      id: 4, name: 'runtime-script',
      condition: 'run by skills, hooks, agents, src, mods, user settings or a session',
      destination: 'scripts/<domain>/ (dispatch, review, mission, worktree, config, engine, scan, install); when also manual, this rule wins over #5',
      active_from: 'P4', match: null,
    },
    {
      id: 5, name: 'dev-tool',
      condition: 'runs only in release, CI, pre-commit/pre-push or manual maintenance',
      destination: 'tools/gates/ (checks), tools/sync/ (mirrors and sync), tools/evals/ (evaluation and benchmarks), tools/migrate/ (one-off migrations)',
      active_from: 'P4', match: null,
    },
    {
      id: 6, name: 'work-records',
      condition: 'plans, projects, backlog, missions, handoff',
      destination: 'project/',
      active_from: 'P1',
      match: {
        include: ['^docs/(plans|projects|missions|handoff|backlog)/', '^docs/BACKLOG\\.md$', '^docs/mission-[^/]+\\.json$', '^docs/[^/]*(HANDOFF|handoff)[^/]*$'],
        exclude: ['^docs/plans/evidence/', '^evidence/', '^docs/(plans|projects)/_archive/.+/evidence/'],
      },
    },
    {
      id: 7, name: 'reader-docs',
      condition: 'markdown that users or contributors read',
      destination: 'docs/guide/ (users) or docs/dev/ (contributors); docs/README.md and docs/assets/ stay',
      active_from: 'P1',
      match: {
        include: ['^docs/.+\\.md$'],
        exclude: ['^docs/(guide|dev)/', '^docs/README\\.md$', '^docs/assets/', '^docs/plans/evidence/', '^evidence/', '^docs/(plans|projects)/_archive/.+/evidence/'],
      },
    },
    {
      id: 8, name: 'machine-records',
      condition: 'machine-written records (jsonl, raw logs, screenshots, evaluation evidence)',
      destination: 'evidence/',
      active_from: 'P2',
      match: { include: ['^docs/plans/evidence/', '^docs/(plans|projects)/_archive/.+/evidence/'], exclude: [] },
    },
  ],

  allowlists: {
    // Every entry says what it is for. `since` (default bootstrap) lets a later stage add a directory.
    // The public export list is not this allowlist. It is the C2 publish set in
    // project/plans/2026-10-31-repo-relayout-3-0-0.md (tools/release/export-public.js): an explicit
    // include list that does not name `.hippo/`. Names below only let layout-lint
    // accept the tracked internal store; they do not publish it. `.gitattributes` is exported, including
    // its hippo lines, which match nothing in the exported tree.
    top_dirs: [
      { name: '.agents', purpose: 'Codex/agents marketplace manifest and skills link' },
      { name: '.autopilot', purpose: 'two tracked benchmark evidence files that plans and missions cite' },
      { name: '.claude', purpose: 'this repo\'s own dogfood config, knowledge index and project skills' },
      { name: '.claude-plugin', purpose: 'Claude Code plugin and marketplace manifests' },
      { name: '.githooks', purpose: 'git hooks installed by install-hooks.sh (pre-commit, pre-push, ...)' },
      { name: '.github', purpose: 'CI workflows' },
      { name: '.hippo', purpose: 'this dev repo\'s internal hippo store (backlog trial only; not on the public export list)' },
      { name: '.opencode', purpose: 'opencode plugin package and agent bodies' },
      { name: '.qc', purpose: 'QC verdict files read by the pre-push qc gate' },
      { name: 'agents', purpose: 'methodology agent prompts' },
      { name: 'bin', purpose: 'autopilot CLI entry' },
      { name: 'config', purpose: 'pinned runner versions and static operational tables' },
      { name: 'docs', purpose: 'documentation, plans, projects, backlog, evidence (split up from P1 on)' },
      { name: 'evidence', purpose: 'machine-written records (rule 8 destination; moved out of docs/ by P2)', since: 'P2' },
      { name: 'evals', purpose: 'evaluation harness and preregistered corpora' },
      { name: 'hooks', purpose: 'hook main files, hooks.json, opt-in manifest and the hook test suite' },
      { name: 'mods', purpose: 'Claude Code mod surface (live pane, band)' },
      { name: 'platforms', purpose: 'generated mirrors for other platforms (codex)' },
      { name: 'pm-skills', purpose: 'PM-seat-only skills; packed by scripts/pm-plugin-source.sh, never loaded by the general plugin' },
      { name: 'profiles', purpose: 'execution profiles and their hash chain' },
      { name: 'project-config-template', purpose: 'config templates written into consuming projects' },
      { name: 'project', purpose: 'work records: plans, projects, backlog, missions, handoff (moved out of docs/ by P1)', since: 'P1' },
      { name: 'references', purpose: 'cross-skill reference documents' },
      { name: 'schemas', purpose: 'JSON schemas' },
      { name: 'scripts', purpose: 'deterministic tooling (runtime and dev, split up in P4)' },
      { name: 'skill-creator-workspace', purpose: 'baseline skill-eval definitions and results (May 2026)' },
      { name: 'skills', purpose: 'skills' },
      { name: 'src', purpose: 'engine and runners' },
      { name: 'tests', purpose: 'test tree; rule 1 destination tests/unit/ (populated ahead of the P3 activation)' },
      { name: 'tools', purpose: 'developer-only tooling; only the subdirectories listed in tools_subdirs' },
      { name: 'website', purpose: 'product site source' },
    ],
    // F2: tools/ starts with migrate/ only; later stages add gates/, sync/, evals/.
    tools_subdirs: [
      { name: 'migrate', purpose: 'one-off relayout generators and the suite baseline' },
      { name: 'release', purpose: 'public export tool (C2 allowlist export, dry-run by default)', since: 'P2' },
    ],
    root_files: [
      { name: '.gitattributes', purpose: 'merge and eol attributes; the hippo lines are internal and are not on the public export list' },
      { name: '.gitleaksignore', purpose: 'gitleaks exact-fingerprint exemptions' },
      { name: '.gitignore', purpose: 'git ignore rules' },
      { name: '.mailmap', purpose: 'author identity mapping' },
      { name: 'AGENTS.md', purpose: 'agents.md readme for non-Claude-Code agents' },
      { name: 'CHANGELOG.md', purpose: 'release notes' },
      { name: 'CLAUDE.md', purpose: 'project conventions for Claude Code sessions' },
      { name: 'LICENSE', purpose: 'license' },
      { name: 'plugin.json', purpose: 'plugin manifest at the root' },
      { name: 'README.md', purpose: 'project readme' },
      { name: 'README.zh-TW.md', purpose: 'Traditional Chinese readme' },
      { name: 'SECURITY.md', purpose: 'security policy and leak-guard exemption record' },
      { name: 'settings.example.json', purpose: 'example Claude Code settings referenced by the install docs' },
      { name: 'tsconfig.json', purpose: 'root TypeScript config extending the plugin types config' },
      { name: 'lane-refill.py', purpose: 'lane refill entry point merged into develop 1dffe235146; root-file allowlist omission fixed here' },
      { name: 'lane-refill-review.md', purpose: 'lane refill review note merged into develop 1dffe235146; root-file allowlist omission fixed here' },
      { name: 'test_lane_refill.py', purpose: 'lane refill test merged into develop 1dffe235146; root-file allowlist omission fixed here' },
      { name: 'lane-refill-fix.md', purpose: 'lane refill fix note merged into develop 1dffe235146; root-file allowlist omission fixed here' },
    ],
  },

  // Per-file exceptions only: an exact tracked file, the rule it escapes, and why. No globs, no directories.
  exceptions: [
    {
      path: 'docs/scripts-inventory.md',
      rule: 7,
      reason: 'F5: pinned in place until P4 moves it together with check-claude-md-inventory.js, which reads it',
    },
    {
      path: 'docs/mission-routing-successor-2026-11-03-execution-graph.json',
      rule: 6,
      reason: 'D9.5: mission-routing-successor-2026-11-03 is still named by .claude/mission-routing-config.json (active mission, frozen source sha); stays in docs/ until the mission retires',
    },
    {
      path: 'docs/mission-routing-successor-2026-11-03-sources.json',
      rule: 6,
      reason: 'D9.5: mission-routing-successor-2026-11-03 is still named by .claude/mission-routing-config.json (active mission, frozen source sha); stays in docs/ until the mission retires',
      plan_base: 'docs',
    },
    {
      path: 'docs/plans/2026-11-03-routing-successor.md',
      rule: 6,
      reason: 'D9.5: mission-routing-successor-2026-11-03 is still named by .claude/mission-routing-config.json (active mission, frozen source sha); stays in docs/ until the mission retires',
    },
    {
      path: 'docs/plans/2026-11-03-routing-successor.rubric.md',
      rule: 6,
      reason: 'D9.5: mission-routing-successor-2026-11-03 is still named by .claude/mission-routing-config.json (active mission, frozen source sha); stays in docs/ until the mission retires',
    },
    {
      path: 'docs/metrics/surface-lines.json',
      rule: 7,
      reason: 'D10.1: release-gate baseline read through paths.surface_lines_baseline (repo-layout.js, preflight-release.sh); not markdown, stays in docs/metrics/',
    },
    {
      path: 'docs/projects/_archive/2026/08/2026-08-04-platform-capability-trigger-activation/evidence/platform-capabilities.json',
      rule: 6,
      reason: 'D10.4 / D9.7: dispatch-hetero.sh:2125, dispatch-review.sh:299 and sync-codex-plugin-skills.sh:102 hard-code this path; the C2 lane (D9.7, a or b) decides its future, so it stays and those three scripts are not changed',
    },
    {
      path: 'docs/projects/_archive/2026/08/2026-08-04-platform-capability-trigger-activation/evidence/platform-capabilities.json',
      rule: 8,
      reason: 'same file as the rule 6 exception above: its signed binary_realpath makes 8 tests red if it moves or is edited, so P2 leaves it in place until the C2 lane decides (D9.7)',
    },
    {
      path: 'docs/plans/2026-11-21-wasted-turns.md',
      rule: 6,
      reason: 'landed on develop 2026-11-21 and is cross-referenced by project/projects/INDEX.md, docs/scripts-inventory.md and docs/dev/harness-acp-landscape.md; move to project/plans/ waits for those references to be repointed together',
    },
    {
      path: 'docs/plans/2026-11-21-wasted-turns.rubric.md',
      rule: 6,
      reason: 'frozen rubric of docs/plans/2026-11-21-wasted-turns.md; moves together with it',
    },
    {
      path: 'docs/plans/2026-11-23-tool-small-model-exam.md',
      rule: 6,
      reason: 'landed on develop 2026-11-23 and cross-references docs/plans/2026-11-21-wasted-turns.md; moves together with it',
    },
    {
      path: 'docs/plans/2026-12-01-seat-handoff-files.md',
      rule: 6,
      reason: 'PM-ruled plan doc landed on develop (ccfaf6a5b) before this branch carried it; move to project/plans/ waits for cross-references to be repointed together',
    },
  ],
};

function clone(x) { return JSON.parse(JSON.stringify(x)); }

function registryFile(opts) {
  if (opts && opts.registry) return opts.registry;
  return process.env.REPO_LAYOUT_REGISTRY || '';
}

/** Load the registry: the override file when given, else the built-in one. Returns a fresh copy. */
function load(opts) {
  const f = registryFile(opts);
  if (!f) return clone(DEFAULT_REGISTRY);
  return JSON.parse(fs.readFileSync(f, 'utf8'));
}

function stageIndex(s) { return STAGES.indexOf(s); }

const GLOB_CHARS = /[*?[\]{}]/;
const isStr = (v) => typeof v === 'string' && v.trim() !== '';

/** Structural check of a registry. Returns a list of error strings (empty = sound). */
function validate(d) {
  const errs = [];
  if (!d || typeof d !== 'object') return ['registry is not an object'];
  if (d.version !== 1) errs.push(`version must be 1, got ${JSON.stringify(d.version)}`);
  if (stageIndex(d.stage) < 0) errs.push(`stage ${JSON.stringify(d.stage)} is not one of ${STAGES.join(', ')}`);
  if (!d.paths || typeof d.paths !== 'object' || Array.isArray(d.paths)) errs.push('paths must be an object');
  else {
    for (const [k, v] of Object.entries(d.paths)) {
      if (!isStr(v)) errs.push(`paths.${k}: value must be a non-empty string`);
      else if (v.startsWith('/') || v.split('/').includes('..') || GLOB_CHARS.test(v)) errs.push(`paths.${k}: ${JSON.stringify(v)} must be a plain repo-relative path`);
    }
  }
  const ruleIds = new Set();
  if (!Array.isArray(d.rules)) errs.push('rules must be an array');
  else {
    for (const r of d.rules) {
      const tag = `rules[id=${r && r.id}]`;
      if (!r || !Number.isInteger(r.id)) { errs.push(`${tag}: id must be an integer`); continue; }
      if (ruleIds.has(r.id)) errs.push(`${tag}: duplicate rule id`);
      ruleIds.add(r.id);
      if (!isStr(r.condition)) errs.push(`${tag}: condition missing`);
      if (!isStr(r.destination)) errs.push(`${tag}: destination missing`);
      if (stageIndex(r.active_from) < 0) errs.push(`${tag}: active_from ${JSON.stringify(r.active_from)} is not a stage`);
      if (r.match !== null && r.match !== undefined) {
        for (const part of ['include', 'exclude']) {
          const list = r.match[part];
          if (!Array.isArray(list)) { errs.push(`${tag}: match.${part} must be an array`); continue; }
          for (const p of list) {
            try { new RegExp(p); } catch (e) { errs.push(`${tag}: match.${part} regex ${JSON.stringify(p)} does not compile`); }
          }
        }
      }
      if ((r.match === null || r.match === undefined) && stageIndex(d.stage) >= 0 && stageIndex(r.active_from) >= 0
          && stageIndex(r.active_from) <= stageIndex(d.stage)) {
        errs.push(`${tag}: active at stage ${d.stage} but has no checker (match is null)`);
      }
    }
  }
  const al = d.allowlists;
  if (!al || typeof al !== 'object') errs.push('allowlists must be an object');
  else {
    for (const part of ['top_dirs', 'tools_subdirs', 'root_files']) {
      if (!Array.isArray(al[part])) { errs.push(`allowlists.${part} must be an array`); continue; }
      const seen = new Set();
      for (const e of al[part]) {
        if (!e || !isStr(e.name) || e.name.includes('/') || GLOB_CHARS.test(e.name)) errs.push(`allowlists.${part}: entry name ${JSON.stringify(e && e.name)} must be a plain single name`);
        else if (seen.has(e.name)) errs.push(`allowlists.${part}: duplicate ${e.name}`);
        else seen.add(e.name);
        if (!e || !isStr(e.purpose)) errs.push(`allowlists.${part}: ${JSON.stringify(e && e.name)} has no purpose`);
        if (e && e.since !== undefined && stageIndex(e.since) < 0) errs.push(`allowlists.${part}: ${e.name} since ${JSON.stringify(e.since)} is not a stage`);
      }
    }
  }
  if (!Array.isArray(d.exceptions)) errs.push('exceptions must be an array');
  else {
    const seen = new Set();
    for (const e of d.exceptions) {
      const tag = `exceptions[${JSON.stringify(e && e.path)}]`;
      if (!e || typeof e !== 'object') { errs.push('exceptions: entry is not an object'); continue; }
      const extra = Object.keys(e).filter((k) => !['path', 'rule', 'reason', 'plan_base'].includes(k));
      if (extra.length) errs.push(`${tag}: unknown field(s) ${extra.join(', ')}`);
      if (!isStr(e.path)) { errs.push(`${tag}: path missing`); continue; }
      if (GLOB_CHARS.test(e.path)) errs.push(`${tag}: path is a glob; exceptions are per exact file`);
      if (e.path.endsWith('/')) errs.push(`${tag}: path is a directory; exceptions are per exact file`);
      if (e.path.startsWith('/') || e.path.split('/').includes('..')) errs.push(`${tag}: path must be repo-relative`);
      if (!Number.isInteger(e.rule) || !ruleIds.has(e.rule)) errs.push(`${tag}: rule ${JSON.stringify(e.rule)} is not a defined rule id`);
      if (!isStr(e.reason)) errs.push(`${tag}: reason missing`);
      if (e.plan_base !== undefined
          && (!isStr(e.plan_base) || literalProblem(e.plan_base) || GLOB_CHARS.test(e.plan_base))) {
        errs.push(`${tag}: plan_base ${JSON.stringify(e.plan_base)} must be a plain repo-relative path`);
      }
      if (seen.has(e.path + '#' + e.rule)) errs.push(`${tag}: duplicate exception`);
      seen.add(e.path + '#' + e.rule);
    }
  }
  return errs;
}

function checked(opts) {
  const d = load(opts);
  const errs = validate(d);
  if (errs.length) {
    const e = new Error('repo-layout registry is invalid:\n  ' + errs.join('\n  '));
    e.registryErrors = errs;
    throw e;
  }
  return d;
}

function stage(opts) { return checked(opts).stage; }

// Derived keys are not stored: they are computed from stored ones, so a generator that moves the stored key moves them too.
//   backlog_dir  the directory of the per-entry backlog note files: the directory that holds backlog_file when it is
//                named backlog (project/backlog/), else a backlog/ sibling of it (docs/backlog/ beside docs/BACKLOG.md).
//   guide_dir    the directory of the user-reader docs: the one that holds the settings reference (docs/, docs/guide/ from P1).
const DERIVED_PATHS = {
  guide_dir: (paths) => path.posix.dirname(paths.settings_reference),
  backlog_dir: (paths) => {
    const dir = path.posix.dirname(paths.backlog_file);
    return path.posix.basename(dir) === 'backlog' ? dir : (dir === '.' ? 'backlog' : dir + '/backlog');
  },
};

function pathOf(key, opts) {
  const d = checked(opts);
  if (Object.prototype.hasOwnProperty.call(DERIVED_PATHS, key)) return DERIVED_PATHS[key](d.paths);
  if (!Object.prototype.hasOwnProperty.call(d.paths, key)) {
    throw new Error(`repo-layout: unknown path key ${JSON.stringify(key)} (known: ${Object.keys(d.paths).join(', ')})`);
  }
  return d.paths[key];
}

// ---- Which project does a registry path apply to? ----
// The registry describes THIS project (the plugin that holds this file). A reader that runs on another repo (a hook in a
// consuming project, a script given --repo-root / --target / a cwd) must not look for this project's work records there: such
// a repo keeps them under docs/ by convention. isThisProject() decides, pathFor() applies it.
//   isThisProject(root)  true when root carries this project's identity, judged by CONTENT, never by git: root has
//                        .claude-plugin/plugin.json (or the codex mirror's .codex-plugin/plugin.json) whose "name" equals the name in this plugin's own plugin.json, AND root has
//                        scripts/lib/repo-layout.js. So a worktree, an independent git clone, a non-git copy (a review rail's
//                        scratch cwd) and a marketplace-cache install all count; an ordinary repo, or one whose plugin.json
//                        names another plugin, does not. An unreadable or unparsable file means false. This only chooses a path
//                        (nothing of root is executed), which is why a content test is enough here.
//                        Known limit: a root at another stage than this plugin (an old bootstrap clone read by a P1 plugin) is
//                        still treated as this project, so it gets THIS plugin's registry.
//   pathFor(root, key)   the registry path when root is this project (or root is empty: the caller is this project's own tool),
//                        else the consuming-project docs/ convention for that key.
// The consumer names are built from parts on purpose: a relayout generator rewrites this repo's own docs/ paths and must
// not reach a convention that belongs to other repos.
const CONSUMER_DOCS = 'docs';
const CONSUMER_PATHS = {
  docs_dir: CONSUMER_DOCS,
  plans_dir: [CONSUMER_DOCS, 'plans'].join('/'),
  plans_archive_dir: [CONSUMER_DOCS, 'plans', '_archive'].join('/'),
  plans_evidence_dir: [CONSUMER_DOCS, 'plans', 'evidence'].join('/'),
  projects_dir: [CONSUMER_DOCS, 'projects'].join('/'),
  projects_index: [CONSUMER_DOCS, 'projects', 'INDEX.md'].join('/'),
  projects_archive_dir: [CONSUMER_DOCS, 'projects', '_archive'].join('/'),
  backlog_file: [CONSUMER_DOCS, 'BACKLOG.md'].join('/'),
  backlog_dir: [CONSUMER_DOCS, 'backlog'].join('/'),
};

const SELF_ROOT = path.resolve(__dirname, '..', '..');
// The identity file is .claude-plugin/plugin.json; the codex mirror of the plugin ships the same manifest as .codex-plugin/plugin.json.
// The root under test is someone else's repo, so its files are read defensively: only a regular file (lstat: a symlink, FIFO or
// device is never followed or opened for reading) of at most IDENTITY_MAX_BYTES, opened with O_NOFOLLOW|O_NONBLOCK and checked
// again with fstat on the descriptor (the entry may be swapped after the lstat). Anything else reads as nothing.
const IDENTITY_MAX_BYTES = 64 * 1024;
function readSmallRegularFile(file) {
  let fd = -1;
  try {
    const before = fs.lstatSync(file);
    if (!before.isFile() || before.size > IDENTITY_MAX_BYTES) return null;
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > IDENTITY_MAX_BYTES) return null;
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const n = fs.readSync(fd, buf, off, st.size - off, off);
      if (n <= 0) break;
      off += n;
    }
    return buf.toString('utf8', 0, off);
  } catch { return null; } finally { if (fd >= 0) { try { fs.closeSync(fd); } catch { /* already closed */ } } }
}
function pluginName(root) {
  for (const dir of ['.claude-plugin', '.codex-plugin']) {
    const text = readSmallRegularFile(path.join(root, dir, 'plugin.json'));
    if (text === null) continue;
    try {
      const j = JSON.parse(text);
      if (j && typeof j.name === 'string' && j.name !== '') return j.name;
    } catch { /* try the next manifest */ }
  }
  return null;
}
const identityCache = new Map();
function isThisProject(repoRoot) {
  if (typeof repoRoot !== 'string' || repoRoot === '') return false;
  const key = path.resolve(repoRoot);
  if (identityCache.has(key)) return identityCache.get(key);
  const mine = pluginName(SELF_ROOT);
  let same = false;
  if (mine !== null && pluginName(key) === mine) {
    try { same = fs.lstatSync(path.join(key, 'scripts', 'lib', 'repo-layout.js')).isFile(); } catch { same = false; } // lstat: a symlink is not the lib
  }
  identityCache.set(key, same);
  return same;
}

function pathFor(repoRoot, key, opts) {
  if (!repoRoot || isThisProject(repoRoot)) return pathOf(key, opts);
  if (!Object.prototype.hasOwnProperty.call(CONSUMER_PATHS, key)) {
    throw new Error(`repo-layout: no consuming-project convention for path key ${JSON.stringify(key)}`);
  }
  return CONSUMER_PATHS[key];
}

function realOrResolved(p) {
  try { return fs.realpathSync(p); } catch { /* not there yet: fall through */ }
  let dir = path.dirname(p);
  try { dir = fs.realpathSync(dir); } catch { /* keep the lexical dir */ }
  return path.join(dir, path.basename(p));
}

function isInside(base, target) {
  const rel = path.relative(base, target);
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

/** The ONE literal rule for a relative path inside a manifest base (plan_path, rubric_path, plan_base). Returns a reason or null. */
function literalProblem(rel) {
  if (typeof rel !== 'string' || rel.trim() === '') return 'must be a non-empty string';
  if (rel.includes('\\')) return 'must not contain a backslash';
  if (/^[A-Za-z]:/.test(rel)) return 'must not start with a drive letter';
  if (rel.startsWith('//')) return 'must not be a UNC path';
  if (rel.startsWith('/') || path.isAbsolute(rel)) return 'must be relative';
  if (rel.split('/').includes('..')) return 'must not contain a ".." segment';
  return null;
}

function containmentError(message, kind) {
  const e = new Error(message);
  e.code = 'MANIFEST_PATH_ESCAPE';
  e.kind = kind;
  return e;
}

/**
 * The single containment check: `rel` must name a place inside `base`, literally and physically.
 * Literal first (literalProblem), then physical: the longest existing prefix of the target and the base are both
 * realpath'd and compared, so a symlink inside the base that points outside is refused. A dangling symlink on
 * the way is refused as well. Returns the absolute path under the base (not realpath'd). Throws MANIFEST_PATH_ESCAPE
 * (kind 'literal' | 'symlink').
 */
function containedPath(base, rel) {
  const bad = literalProblem(rel);
  if (bad) throw containmentError(`manifest path ${JSON.stringify(rel)} ${bad}`, 'literal');
  const baseReal = realOrResolved(path.resolve(base));
  let baseIsDir = false;
  try { baseIsDir = fs.statSync(baseReal).isDirectory(); } catch { /* reported below */ }
  if (!baseIsDir) {
    const e = new Error(`manifest base ${baseReal} does not exist or is not a directory (needed to resolve ${JSON.stringify(rel)})`);
    e.code = 'MANIFEST_BASE_INVALID';
    throw e;
  }
  const target = path.resolve(baseReal, rel);
  if (!isInside(baseReal, target)) throw containmentError(`manifest path ${JSON.stringify(rel)} must stay under the manifest base ${baseReal}`, 'literal');
  let probe = target;
  for (;;) {
    try {
      const real = fs.realpathSync(probe);
      if (real !== baseReal && !isInside(baseReal, real)) {
        throw containmentError(`manifest path ${JSON.stringify(rel)} resolves outside the manifest base ${baseReal} (symlink)`, 'symlink');
      }
      break;
    } catch (e) {
      if (e && e.code === 'MANIFEST_PATH_ESCAPE') throw e;
      let dangling = false;
      try { fs.lstatSync(probe); dangling = true; } catch { /* really absent */ }
      if (dangling) throw containmentError(`manifest path ${JSON.stringify(rel)} runs through a dangling symlink`, 'symlink');
      const up = path.dirname(probe);
      if (up === probe || !isInside(baseReal, up)) break; // nothing between here and the base exists
      probe = up;
    }
  }
  return target;
}

/**
 * Which directory a sources manifest's plan_path/rubric_path are relative to.
 * `repoRoot` is REQUIRED and always comes from the caller: nothing is inferred from the manifest (no .git walk,
 * no git process), so a forged .git cannot move a manifest into another "repo". The registry and its per-file
 * exceptions are loaded for that repoRoot only. The manifest must lie inside repoRoot, literally and after
 * realpath, else MANIFEST_OUTSIDE_REPO.
 */
function manifestBase(repoRoot, manifestFile, opts) {
  if (typeof repoRoot !== 'string' || repoRoot === '') {
    const e = new Error('repo-layout: repoRoot is required (the caller names the repo; it is never inferred from the manifest)');
    e.code = 'MANIFEST_REPO_ROOT_REQUIRED';
    throw e;
  }
  const d = checked(opts);
  const callerLex = path.resolve(repoRoot);
  const callerReal = realOrResolved(callerLex);
  const lexical = path.resolve(callerLex, manifestFile);
  const manifestReal = realOrResolved(lexical);
  const outside = (why) => {
    const e = new Error(`manifest ${JSON.stringify(String(manifestFile))} ${why} (repo root ${callerReal})`);
    e.code = 'MANIFEST_OUTSIDE_REPO';
    return e;
  };
  if (!isInside(callerLex, lexical) && !isInside(callerReal, lexical)) throw outside('is not inside the repo root');
  if (!isInside(callerReal, manifestReal)) throw outside('resolves outside the repo root');
  const repoReal = callerReal;
  const rel = path.relative(repoReal, manifestReal).split(path.sep).join('/');
  const ex = d.exceptions.find((e) => e.path === rel && e.plan_base !== undefined);
  if (ex) {
    const bad = literalProblem(ex.plan_base);
    const base = path.join(repoReal, ex.plan_base);
    let ok = !bad;
    if (ok) {
      try { const real = fs.realpathSync(base); ok = fs.statSync(real).isDirectory() && (real === repoReal || isInside(repoReal, real)); } catch { ok = false; }
    }
    if (!ok) {
      const e = new Error(`exception for ${rel}: plan_base ${JSON.stringify(ex.plan_base)} is not an existing directory inside the repo${bad ? ` (${bad})` : ''}`);
      e.code = 'MANIFEST_BASE_INVALID';
      throw e;
    }
    return { base, source: 'exception', rule: ex.rule, reason: ex.reason };
  }
  const regBase = path.join(repoReal, d.paths.manifest_plan_base);
  let regReal = null;
  try { regReal = fs.realpathSync(regBase); } catch { /* absent: containedPath names it */ }
  if (regReal !== null && regReal !== repoReal && !isInside(repoReal, regReal)) {
    const e = new Error(`manifest base ${regBase} resolves outside the repo (${regReal})`);
    e.code = 'MANIFEST_BASE_INVALID';
    throw e;
  }
  return { base: regBase, source: 'registry' };
}

/** Absolute path of one plan_path/rubric_path of a manifest; throws MANIFEST_PATH_ESCAPE when it leaves the base. */
function resolveManifestPath(repoRoot, manifestFile, relPath, opts) {
  return containedPath(manifestBase(repoRoot, manifestFile, opts).base, relPath);
}

function isActive(rule, st) { return stageIndex(rule.active_from) <= stageIndex(st); }

function rules(opts) {
  const d = checked(opts);
  const all = d.rules.map((r) => Object.assign({}, r, { active: isActive(r, d.stage) }));
  return opts && opts.activeOnly ? all.filter((r) => r.active) : all;
}

function allowlists(opts) {
  const d = checked(opts);
  const live = (list) => list.filter((e) => stageIndex(e.since || 'bootstrap') <= stageIndex(d.stage));
  return {
    top_dirs: live(d.allowlists.top_dirs),
    tools_subdirs: live(d.allowlists.tools_subdirs),
    root_files: live(d.allowlists.root_files),
  };
}

function exceptions(opts) { return checked(opts).exceptions.map((e) => Object.assign({}, e)); }

module.exports = { STAGES, DEFAULT_REGISTRY, load, validate, stage, path: pathOf, pathFor, isThisProject, rules, allowlists, exceptions, manifestBase, resolveManifestPath, containedPath, literalProblem, isActive, stageIndex };

if (require.main === module) {
  const argv = process.argv.slice(2);
  let registry = '';
  let repoRootArg = '';
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--registry') registry = argv[++i] || '';
    else if (argv[i] === '--repo-root') repoRootArg = argv[++i] || '';
    else rest.push(argv[i]);
  }
  const opts = registry ? { registry } : {};
  const out = (v) => process.stdout.write((typeof v === 'string' ? v : JSON.stringify(v, null, 2)) + '\n');
  try {
    const cmd = rest[0];
    if (cmd === '--json') {
      const d = checked(opts);
      out(Object.assign({}, d, { stages: STAGES }));
    } else if (cmd === 'stage') out(stage(opts));
    else if (cmd === 'path') {
      if (!rest[1]) { process.stderr.write('usage: repo-layout.js path <key>\n'); process.exit(2); }
      out(pathOf(rest[1], opts));
    } else if (cmd === 'rules') out(rules({ ...opts, activeOnly: rest.includes('--active') }));
    else if (cmd === 'allowlists') out(allowlists(opts));
    else if (cmd === 'exceptions') out(exceptions(opts));
    else if (cmd === 'manifest-base') {
      if (!rest[1]) { process.stderr.write('usage: repo-layout.js manifest-base <manifest-file> [--repo-root DIR]\n'); process.exit(2); }
      out(manifestBase(repoRootArg || process.cwd(), rest[1], opts));
    } else if (cmd === 'manifest-path') {
      if (!rest[1] || rest[2] === undefined) { process.stderr.write('usage: repo-layout.js manifest-path <manifest-file> <rel-path> [--repo-root DIR]\n'); process.exit(2); }
      out(resolveManifestPath(repoRootArg || process.cwd(), rest[1], rest[2], opts));
    }
    else {
      process.stderr.write('usage: repo-layout.js stage | path <key> | rules [--active] | allowlists | exceptions | manifest-base | manifest-path | --json  [--registry FILE]\n');
      process.exit(2);
    }
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exit(2);
  }
}
