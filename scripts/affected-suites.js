#!/usr/bin/env node
'use strict';
// Edge reasons: require_top, source, weak_mention, path_string, glob, directory,
// whole_tree, eval_pack, same_name, self, foreman_exam, mods_tree. Strong: require_top, source.
// affected-suites.js — select the test files a diff can affect (BL-0001: the quality gate's test step runs it first).
//
// Usage:
//   node scripts/affected-suites.js --base <ref> [--head <ref>] [--json] [--run] [--record [path]]
//     [--entry-timeout <secs>] [--attribute] [--jobs <N>] [--serial] [--dry-run]
//   node scripts/affected-suites.js --files a.js b.sh [--json] [--run] [--allow-missing]   (paths relative to --root or absolute
//     inside it; whitespace in a path, a path outside --root, a directory, or a path in neither the tree nor HEAD is exit 2;
//     --allow-missing lets a hypothetical path through the existence check only)
//   Options: --root <dir> (default: the repo containing this script), --list-all (print every
//   suite run.sh would run), --only-glob <glob> (run matching eval suites), --release, --help.
//
// --run executes the selection in the foreground, one entry at a time, the same way
// hooks/tests/run.sh runs that kind of file: a .sh with bash, a .test.js with node --test.
// Selective mode runs suites then extra_runners, prints each rc, and exits non-zero if any rc
// is non-zero only after every entry has run. An empty selective list exits 0 only when every
// changed file is documentation. Full mode never executes hooks/tests/run.sh: it prints
// full_reasons and "whole suite deferred to the pre-merge run (CLAUDE.md Mission graph
// verification)", then runs only always_run plus extra_runners. Before the first entry starts, one
// `scheduled: <path>` line per entry that will be executed (the same set the run uses: suites then
// extra_runners when selective; always_run then extra_runners when full), then a `schedule-end`
// marker. A caller whose run is cut at a deadline reports the scheduled lines before the marker
// minus the rc lines as not finished (after the marker, suite output must not extend the list; a
// log without the marker is read as if every scheduled line counted).
// Both streams are piped (a serial run writes each chunk through as it arrives). A line matching
// A SKIP line (any indent; hooks/tests/run.sh collect_skips: both streams, unique, sorted) is reported. The summary
// stays `summary: N run, M failed` when no such line was printed (a timeout list still follows
// `failed` as before). Otherwise it appends `, K skipped: <paths>` and, when every non-empty line of
// an rc-0 suite is such a line, `, U unverified: <paths>`, then `skipped: <path>: <line>` before any
// budget, attribution or record line. A whole-run skip is unverified: not a pass and not a failure
// count, and the run exits 1. A SKIP line beside other output is named and the suite's own rc still
// decides. An rc other than 0 is a failure only (not also listed as skipped). With no SKIP line the
// summary text is unchanged. A pipe a suite leaves open is drained for 300 ms after exit, then cut off.
//
// --record writes one plain JSON run record after --run finishes (every entry has run, whatever
// its rc). Without --run it is a usage error (stderr, exit 2, nothing written). With --files
// (no head ref) it is a usage error (exit 2). The next argument is the output path unless it
// starts with --; otherwise the path is <git-common-dir>/autopilot/qc-runs/<full-head-sha>.json.
// The common dir is `git rev-parse --git-common-dir` inside --root, made absolute against --root
// when git prints a relative path; parent directories are created. base and head are full shas
// from git rev-parse (--head or HEAD). The file is written atomically (temp file beside it, then
// rename). A failed write prints to stderr and exits 2. After the summary line, stdout gets
// `record: <path>`. The command's exit code stays the run's (non-zero when any entry failed or a
// suite is unverified).
// Record schema 1, key order: {schema:1, head, base, mode:"selective"|"full",
//   suites:[{path, rc, seconds}, ...]} — one object per entry actually executed, in execution order
//   (suites then extra_runners when selective; always_run then extra_runners when full). rc is
//   the integer already printed as rc=N; seconds is that entry's wall time (BL-0330, additive: the
//   `rc=N <path>` output line is unchanged). A whole-run skip keeps that rc and adds `unverified: true`.
//   A --jobs pool failure that passed its serial rerun also
//   carries `flaky_under_parallel: true`.
//
// Durations (BL-0330): every --run also merges each entry's whole-second wall time into the file
// run.sh --parallel uses, ${AUTOPILOT_TEST_DURATIONS_FILE:-${XDG_CACHE_HOME:-~/.cache}/autopilot/test-durations.tsv}
// (rel<TAB>seconds; timed-out entries are not written). For a --root other than this script's own repo it
// is written only when AUTOPILOT_TEST_DURATIONS_FILE is set, so a fixture never pollutes the shared file.
//
// --jobs <N> (BL-0331; only with --run; default 2, AUTOPILOT_TEST_JOBS=N overrides; --serial or --jobs 1 is the
// one-at-a-time run, output byte-for-byte the same as each other;
// N>1 cannot be combined with --budget-seconds): suites not listed in hooks/tests/lib/serial-suites.txt (the
// single source run.sh also reads) go through a pool of N workers, slowest first by the durations file
// (no record = first, then name order); once the pool is empty the listed suites run one at a time, then
// extra_runners. Every entry, and every rerun, gets a NEW short TMPDIR (mkdtemp <asjParent>/asj.XXXXXX, 0700, fixed length whatever the entry count; all removed at the end with directory permissions restored first; the --fast worktrees and the attribute base worktree go to lib/big-tmp.js's root instead, /fast/<user>/autopilot-tmp when present). <asjParent> is $AUTOPILOT_ASJ_DIR when set and usable, else /fast/<user>/t when /fast/<user> is writable, else /tmp; parent + asj.XXXXXX must fit 40 characters. Each created directory carries a .autopilot-owner record (pid + start time); at startup dead-owner asj.* leftovers in the chosen parent are reaped only when residue.auto_reap is on (AUTOPILOT_RESIDUE_AUTO_REAP=1 or residue.auto_reap=true in config; default off, unreadable records are kept). Pool entries also get a private XDG_RUNTIME_DIR under a per-run 0700
// base under the caller's XDG_RUNTIME_DIR (else $HOME/.cache/autopilot-asj) whose ancestors are all non-group/world-writable and are checked before anything is created
// (none usable = not isolated, one stderr line). The serial part (listed suites, reruns, extra_runners) keeps the
// caller's XDG_RUNTIME_DIR, like a direct run (a per-entry one breaks dispatch-detach's no-setsid tuple lease). Path
// length and the other reasons: see the comment above jobEnv. When a --jobs entry finishes its process group gets
// SIGKILL and is then polled (20 ms steps, up to 5 s, AFFECTED_SUITES_GROUP_WAIT_MS) until it is gone (ESRCH; EPERM
// counts as gone); a group still alive then gets a stderr line, the entry's rc becomes 1 if it was 0 (a survivor can
// corrupt the next entry, so it must not pass silently) and the record row carries `lingering_group: true`. A process
// that left the group with setsid is outside any group and is NOT tracked (an escape, not a failure).
// AUTOPILOT_TEST_TIMING_FACTOR defaults to N for pool entries and 1 for the serial part (a value already in the environment wins). Output is buffered per
// entry and printed whole, followed by its `rc=N <path>`; the summary line is unchanged when no suite printed a SKIP line, and a
// `slowest: <path> <s>s, ...` line (top 10) is printed last, after any `attribution:` and `record:` lines
// (so a consumer that reads the summary-then-record sequence sees the same order as without --jobs).
// A pool entry that exits non-zero is re-run once, alone, after the pool drains: rc 0 prints
// `flaky-under-parallel: <path> (rc=<pool rc> in pool)` (`(timeout in pool)` when the pool run was killed by
// --entry-timeout) then `rc=0 <path>` and counts green; its record entry has `flaky_under_parallel: true`,
// `pool_rc` and, for a pool timeout, `pool_timed_out: true`. A second non-zero makes the RERUN final: its output,
// rc (124 when it timed out, listed in the summary's timeout list), record entry and --attribute input; the pool rc
// is not shown. Works with --entry-timeout, --attribute and --record. A serial-listed entry that exits
// non-zero is likewise re-run once, immediately and alone (BL-0392), with the same marker, final-rerun
// and record rules; a green serial entry is unchanged.
// Captured output: when an entry's process exits, its pipes get a 300 ms grace to drain; output a background
// grandchild writes later than that is cut off (the entry's group is then killed). Durations writes are
// serialised between affected-suites instances by <tsv>.lock (10 s cap, then a warning and no write); run.sh
// --parallel writes the same file with an atomic rename but does not take that lock.
//
// --entry-timeout <secs> (only with --run; overrides the per-suite wall cap): each executed entry runs
// in its own process group and is killed after that many seconds (TERM, KILL 5s later); its rc is 124
// and the summary line ends with `(timeout: <paths>)`. Without the flag every --run entry (pool and
// serial, --fast and full) uses cap = min(600, max(30, 3 x recorded seconds)) from the durations file,
// or 600 when that suite has no row. Expiry prints `timeout: <path> <cap>s`, records the suite red
// with reason timeout, and the run continues. A red suite (fail or timeout) appends one TSV row
// `<utc iso> TAB <path> TAB <fail|timeout> TAB <head sha>` to test-reds.tsv beside the durations file.
// --attribute (needs --run and --base; not --files): after the run, re-run ONLY the non-zero entries at
// the base commit in a temporary detached git worktree under the OS temp dir (always removed, also
// on failure or TERM/INT), same command, env and entry timeout. An entry non-zero at base is
// `preexisting`; zero at base, or absent at base, is `new`. A base re-run killed by the entry timeout, or one that exits 124 (timeout's exit code;
// it may be a timeout inside the suite itself, indistinguishable from outside) proves nothing, so that entry
// is `unattributed` (a failure, never preexisting; fail-closed: worst case is one more failure to look at). Prints `attribution: preexisting N: ...`,
// `attribution: new N: ...` and `attribution: unattributed N: ...`. Exit code with --attribute:
// non-zero (1) if any entry is `new` or `unattributed` or an unverified whole-run skip (or an empty selection is not a pass); 3 is
// kept for a budget stop (any suite skipped for budget, even when the executed failures are all
// preexisting) only when no executed suite is unverified; preexisting-only failures with nothing skipped (base finished normally, non-zero) exit 0.
// Order: new/unattributed -> 1; else budget stop -> 3; else 0. In every --run mode (with or without --entry-timeout),
// TERM/INT kills every running entry's process group (they run detached), confirms it ended, then removes the
// scratch directories this run created, and exits 143/130, in the head phase as well.
// Without --attribute the exit code is unchanged. --record adds, per re-run suite, an additive
// `base_rc` after the existing keys (schema 1 keys and order unchanged; consumers read path/rc only).
//
// --fast (selection mode; default mode stays byte-identical): keep (a) the changed file's own tests
// (same-name rule), (b) suites that reach a changed file by STRONG edges only, at most 2 hops
// (require/source; a weak name mention never counts), and (c) ALWAYS_RUN. Implies --jobs =
// 2 unless --jobs or AUTOPILOT_TEST_JOBS is given. Each child is `nice -n 19` (AUTOPILOT_SUITE_NICE)
// and `ionice -c 3` when ionice is on PATH, and `taskset -c <first N of Cpus_allowed_list>` on a hot host or when AUTOPILOT_SUITE_CPUS is set, taskset is on PATH and the list parses (default N 4).
// A long (non --fast) --run exits 2 on a host listed in config `hot_hosts` (AUTOPILOT_HOT_HOSTS overrides; AUTOPILOT_ALLOW_LONG_SUITE=1 bypasses). A node --test child also gets --test-concurrency
// (AUTOPILOT_SUITE_TEST_CONCURRENCY, default 1) so one suite does not fan out across every core,
// and UV_THREADPOOL_SIZE is set to that same number when the caller left it unset.
// Drops a selected suite whose recorded duration is
// above --fast-max-suite-seconds (default 10: every suite recorded above 10 s runs only in post-merge-suite), or that has no recorded duration and is listed in
// serial-suites.txt or carries a `# fast-gate: full-only` (or `// ...`) line in its first 40 lines, and then the slowest remaining suites until the estimate
// (sum of pool durations / jobs, plus the serial tail) fits --fast-budget-seconds (default 300).
// Each drop prints `deferred-to-post-merge: <path> <secs>s` and is not run (post-merge-suite.sh runs
// the full affected set). Deferral never exits 3. Prints `fast-gate: selected N of M (full mode would
// select K), deferred D` before the run, and at the end `fast-gate: wall <seconds>s` plus
// `fast-gate: slowest <path> <secs>s` for the 5 slowest suites actually run. When that measured wall
// exceeds --fast-budget-seconds the run exits 5 and prints
// `fast-gate: FAIL wall <s>s over budget <b>s`, even if every suite passed. Pool jobs also get a
// fresh HOME and AUTOPILOT_HOME. In --fast, the five serial suites that mutate $REPO_ROOT
// (context-window, session-mode, suite-residue-reaper, test-snapshot, check-phase-review-receipt)
// run in the pool, each in its own `git worktree add --detach` of HEAD. The five that scan the
// process table or assert wall clock stay serial after the pool. Not with --budget-seconds.
//
// --budget-seconds N (only with --run; N a positive number) changes the ORDER and the STOP point of
// the run, never which entries are selected. Order: a changed suite itself, then suites that name a
// changed file (distance 1), then by chain distance (nearest first); within one distance the shorter
// recorded time first (seconds from earlier --budget-seconds records in
// <git-common-dir>/autopilot/qc-runs/*.json, newest wins), then by name; extra_runners last.
// Once N seconds have passed no new entry starts (a running one finishes); the rest print as
// `not run (budget): <path>` plus `skipped_for_budget: <count>`. Exit 3 = budget ran out and every
// executed entry is green (a whole-run skip is unverified, so that run exits 1, not 3); a red executed entry still exits 1. With --json the run ends with a JSON
// document {budget, executed, skipped_for_budget}; --record adds the same three keys and a per-suite
// `seconds`. Without the flag nothing changes: name order, no budget keys.
//
// Output (default): one test path per line; the single line `FULL` when the diff cannot be judged.
// Output (--json): {schema:1, mode:"selective"|"full", base, head, changed:[], suites:[],
//   always_run:[], extra_runners:[], full_reasons:[], unreferenced:[], chains:{suite:[path...]}, stats:{},
//   contrib:{ "<changed file>": {pulled, sole} }}.
//   pulled = suites in `suites` that file pulled in; sole = those pulled in only by that file.
//   In mode "full", `suites` is empty, so every changed file is {pulled:0, sole:0}.
//   extra_runners = entry points outside run.sh that the diff needs (mods/core/**, mods/live/**, mods/viewer/**, mods/roundtable/**, mods/register.ts => the four mod run-tests.sh);
//   present in both modes. Text output prints them as extra lines after the suites (or after FULL).
//   mode "full" means: run the whole suite (hooks/tests/run.sh); `suites` is then empty.
// Every --run appends `<utc iso> TAB <wall s> TAB <fast|full|selective> TAB <head sha|->` to gate-runs.tsv beside the durations file (scripts/gate-time-watch.js reads it).
// Exit: 0 ok (selective or full; a whole-run skip is not ok), 1 a failed entry or an unverified whole-run skip, 2 usage/git error, 3 --budget-seconds ran out (executed entries green, none unverified), 5 --fast measured wall over --fast-budget-seconds.
//
// How it selects (static, conservative = over-select rather than miss):
//   1. Index every code file (js/mjs/cjs/sh/bash/zsh/py/ps1) in the head tree by the file names it
//      mentions: `name.ext` anywhere in the text, extensionless `name` of a code file when quoted or
//      after `/`, and directory globs (`scripts/*.sh`).
//   2. Seeds = changed files (added/modified/deleted). Walk the reverse graph: a code file that
//      mentions a changed file is affected, and is itself walked (shared lib -> script -> test).
//      Non-code files (docs, json, md) are seeds only, never intermediates.
//   3. The result is the affected files that run.sh runs as suites: hooks/*.test.js,
//      scripts/*.test.js, scripts/lib/*.test.js, hooks/tests/*.test.sh, scripts/*.test.sh.
//      A data file (fixture, golden) is reached through the non-generic directory names a test uses
//      to build its path.
//   4. Anything that cannot be judged statically (hooks/hooks.json, package files, run.sh, plugin
//      manifest, CI) => mode "full". So is any changed file that a bounded walk from that file
//      alone cannot connect to a present suite, and that is not prose (docs/, root *.md) or a
//      platforms/ mirror. Reach is per seed: the parent chain records one parent, so it is not
//      the reachability test. A suite path that the diff deletes is absent from the head tree
//      and does not force full. An empty list is never returned for a change that could matter.
//   5. A fixed always-run list (ALWAYS_RUN, with a reason each) is added to every selective result
//      that has a non-prose change: tests that scan the repo by content, which no graph can see.
//   6. An extensionless directory glob in a shared test helper (a non-suite .sh directly under
//      hooks/tests/) creates no glob edge; globs with an extension, and every glob in a suite, stay.
//      Known trade-off: a helper that executes files through such a glob (rather than symlinking
//      them) is missed; the suites that execute a script by explicit name stay covered.
//   7. A platforms/ mirror seed matches only a code file whose text contains that seed's full
//      repo-relative path; basename, bare-name, directory-segment and glob edges are not used.
//   8. For a prose seed whose path starts with docs/, the category directory names plans, evidence,
//      backlog, projects and adr are skipped like GENERIC_DIRS. Only an extensionless glob whose
//      directory has no more specific segment is skipped; a glob with an extension (docs/plans/*.md)
//      keeps its edge. A deeper specific directory name and a basename mention stay. The same
//      category names on a seed outside docs/ are not skipped.
//   9. A weak bare-name edge to a JavaScript file is not created when that stem is shared by two or
//      more code files and the mention has no slash (a backtick or quote around index, common, codex).
//      Stem counts ignore non-propagating paths (platforms/ mirrors, evals/, docs/, website/, and the
//      rest of NOT_PROPAGATING), so a codex mirror does not make a source file look generic.
//      A stem that names one propagating code file, a strong require or source, and any slash or
//      name.ext mention stay.
//  10. JavaScript comments are stripped by a string-aware scan: single-quoted, double-quoted and
//      template literals are copied through (backslash escapes honoured; ${} in a template is still
//      scanned). A // comment, line-leading or trailing, is removed through the end of its line
//      before any slash-star on that line is considered. A slash-star starts a block comment only
//      when it is the first non-blank character on its line (a line-leading JSDoc block still goes).
//      A slash-star later on the line, including inside split(/[/*]/), stays as text: over-selection
//      is safer than dropping a require. An unterminated line-leading block is removed only through
//      the closing marker, or, when none exists, only to the end of that line — never to end of file.
//      A line whose first non-blank character is * is a comment only while the scan is inside a block.
//      Shell and other non-JS files still drop full-line # and // comments only.
//  11. A shared test helper (a non-suite .sh directly under hooks/tests/) that names a prose file (.md or .txt:
//      `cp "$REPO_ROOT/hooks/README.md" ...`) creates no edge to it: it serves the few suites that call that
//      function, not every suite that sources the helper. Its callers (setup_sync_version_sandbox: the sync-version-*
//      and semver suites) are still reached through scripts/sync-version.js naming README.md.
//  12. A "$VAR/name" path (a variable expansion directly before the slash, name closed by a quote or token end,
//      "$TEST_TMP/session-mode") is a directory under a runtime root, not a mention of name.js: no slash-bare edge.
//  13. Lazy require marker (BL-0332): a JavaScript line carrying `// affected-suites: lazy` declares that its
//      require() sits behind a gate that does not open under test (an env switch, a CLI branch no suite takes).
//      The specifier on that line is blanked before the mention scan: no strong edge and no bare-name edge from
//      that file. A suite that names the target itself still reaches it by its own mention. Chosen over "every
//      indented require is lazy": 192 indented requires exist, most always run when their function runs, and a weak
//      edge still lets the strong edges behind it flood (tried: 678 -> 658); only a human who has checked the gate
//      can say it stays closed under test, so the claim is explicit and greppable.
//      Conditions of use: only on a require() behind a gate that is certain NOT to run under test; re-check every
//      marker when that gate's meaning changes; list them all with `git grep 'affected-suites: lazy'`.
//      The marker and the whole `require('./x')` call must be on ONE line: a require split over lines, or a marker
//      on the line above, is not recognised and the edge stays strong (the safe direction; nothing is dropped).
// Contract/evidence: skills/quality-pipeline/references/test-policy.md, evidence/2026-10-13-affected-suites/miss-check.md.

const { execFileSync, spawnSync, spawn } = require('child_process');
const os = require('os');
const fs = require('fs');
const path = require('path');
// Paths come from the layout registry (scripts/lib/repo-layout.js), never from literals here.
const LAYOUT = require('./lib/repo-layout.js');
const { bigTmpRoot } = require('./lib/big-tmp.js');
const { loadResidueConfig } = require('./lib/residue-config.js');
const HOOKS_DIR = LAYOUT.path('hooks_dir');
const HOOKS_JSON = LAYOUT.path('hooks_json');
const HOOK_TESTS_DIR = LAYOUT.path('hook_tests_dir');
const SUITE_RUNNER = LAYOUT.path('suite_runner');
const SERIAL_SUITES = LAYOUT.path('serial_suites');
const SCRIPTS_LIB_DIR = LAYOUT.path('scripts_lib_dir');
const EVALS_DIR = LAYOUT.path('evals_dir');
const PACK_MANIFEST = LAYOUT.path('skill_onoff_pack_manifest');
const SCRIPTS_DIR = LAYOUT.path('scripts_dir');
const DOCS_DIR = LAYOUT.path('docs_dir');
// Prose roots: docs/ plus the top directory of every work-record location the registry names (plans, projects, backlog,
// missions: docs/ at bootstrap, project/ from P1). A change under any of them is prose, never code.
const PROSE_ROOTS = [...new Set([DOCS_DIR, ...['plans_dir', 'projects_dir', 'backlog_file', 'missions_dir'].map((k) => LAYOUT.path(k))].map((d) => d.split('/')[0]))];
const underProseRoot = (p) => PROSE_ROOTS.some((r) => p.startsWith(`${r}/`));
const CLAUDE_DIR = LAYOUT.path('claude_dir');
const PLANS_DIR = LAYOUT.path('plans_dir');
const PLANS_EVIDENCE_DIR = LAYOUT.path('plans_evidence_dir');
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&');
const SUITE_IN_SCRIPTS_RE = new RegExp(`^${reEsc(SCRIPTS_DIR)}/[^/]+\\.test\\.(js|sh)$`);

const CODE_EXT = new Set(['js', 'mjs', 'cjs', 'sh', 'bash', 'zsh', 'py', 'ps1']);
const DEFAULT_MAX_WEAK = 2;
const MAX_BYTES = 1024 * 1024;

// Changes the static graph cannot judge: they alter how every hook / test / release is wired.
const FULL_TRIGGERS = [
  new RegExp(`^${reEsc(HOOKS_JSON)}$`),
  new RegExp(`^${reEsc(SUITE_RUNNER)}$`),
  /^package(-lock)?\.json$/,
  /^\.claude-plugin\//,
  /^\.github\//,
  /^\.githooks\//,
  new RegExp(`^${reEsc(CLAUDE_DIR)}/quality-gate-config\\.md$`),
];

// Entry points that run.sh does NOT run. Any changed path matching `re` adds `runner` to the result's
// extra_runners (selective AND full: a full run.sh still skips them). [re, runner]
// The live and viewer mods import each other's files (the viewer takes the live mod's locale choice and colour roles, the live mod's pressable file paths call the viewer's
// show.ts). The roundtable pane imports the same colour roles and is composed from mods/register.ts. Live, viewer and roundtable import mods/core, so a change under any of them runs all four runners.
const MODS_RE = /^mods\/(core|live|viewer|roundtable)\/|^mods\/register(-pm)?\.ts$/;
const EXTRA_RUNNERS = [
  [MODS_RE, 'mods/core/run-tests.sh'],
  [MODS_RE, 'mods/live/run-tests.sh'],
  [MODS_RE, 'mods/viewer/run-tests.sh'],
  [MODS_RE, 'mods/roundtable/run-tests.sh'],
];
function extraRunners(changed) {
  return EXTRA_RUNNERS.filter(([re]) => changed.some((p) => re.test(p))).map(([, r]) => r);
}

// Suites that read repo files by CONTENT or compare whole trees: no reference graph can see what
// breaks them (a new file anywhere can turn them red), so they run on every selective result.
// [path, why]
const ALWAYS_RUN = [
  [`${HOOK_TESTS_DIR}/resolve-review-loop-consult-discuss-switch.test.sh`, 'Population B scans every file under hooks/ for reviewer_engine lines'],
  [`${HOOK_TESTS_DIR}/check-js-syntax.test.sh`, 'syntax-checks every tracked JS file'],
  [`${HOOK_TESTS_DIR}/codex-plugin-package.test.sh`, 'codex mirror must equal its sources (source edit without mirror sync, or mirror-only edit)'],
  [`${HOOK_TESTS_DIR}/test-identity-guard.test.sh`, 'scans every *.test.sh for git identity writes'],
  [`${HOOK_TESTS_DIR}/test-suite-finalize-gate.test.sh`, 'scans every *.test.sh for the finalize counter'],
  [`${HOOK_TESTS_DIR}/check-test-integrity.test.sh`, 'real config must match every real suite file'],
  [`${HOOK_TESTS_DIR}/check-tmp-residue-registry.test.sh`, 'scans the git index for tmp residue'],
  [`${HOOK_TESTS_DIR}/check-claude-md-inventory.test.sh`, 'every shipped script must be named in scripts/CLAUDE.md'],
  [`${HOOK_TESTS_DIR}/check-hook-inventory.test.sh`, 'hook files vs hooks.json vs docs'],
  [`${HOOK_TESTS_DIR}/check-canonical-invariants.test.sh`, 'cross-file invariants over the real tree'],
  [`${HOOK_TESTS_DIR}/p6d-gates-repair-ladder.test.sh`, 'grep -rln repair_lock over all of src/'],
  [`${HOOK_TESTS_DIR}/qualify-scorecard-vocabulary.test.sh`, 'grep -rl a model-id charset over scripts/ and src/'],
  [`${HOOK_TESTS_DIR}/skill-count-metadata.test.sh`, 'counts the skills/ directories against the documented count (a new skill dir changes it)'],
  [`${HOOK_TESTS_DIR}/qualify-recipe-credential-staging.test.sh`, `greps every ${PLANS_EVIDENCE_DIR}/*/administration/*/run.sh for staging variables`],
  ['scripts/check-claude-spawn-sites.test.js', 'walks scripts/ src/ hooks/ bin/ evals/ for any new claude spawn (G37 N8): the changed file IS the spawn, so no reference graph reaches this suite'],
  ['scripts/check-hook-fleet-spawns.test.js', 'scans every hooks/ file for fleet spawn sites against an exact-count allowlist: a hook edit changes the count, and no reference graph reaches this suite'],
  ['scripts/check-test-cli-timeout.test.js', 'scans *.test.js and *.test.sh under hooks/ and scripts/ for missing timeouts'],
];
// A repo file that an evaluation pack copies (pack manifest entry `<pack id>/<relative path>`) is compared against the
// repo by the pack's content suite, and no source reference shows it. [pack id regex, suite]
const PACK_CONTENT_SUITES = [[/bpack/, `${HOOK_TESTS_DIR}/bpack-content.test.sh`]];
// The id test is "contains", on purpose: skill packs are named `<skill>-bpack-<arm>` (ceo-agent-bpack-change), so a prefix
// or exact match would miss them. Behaviour is fixed; do not narrow it.
// -> Map(content suite -> changed files) for the changed files that some pack's manifest entry copies.
// A skill pack (id `<skill>-bpack-...`) holds that skill's own
// relative paths, so it matches only `skills/<name>/<rel>`; any other pack holds repo paths whole and matches `<rel>`.
function packContentSuites(changed, headTree) {
  const out = new Map();
  let man;
  try { man = JSON.parse(headTree.read(PACK_MANIFEST)).packs; } catch { return out; }
  if (!man || typeof man !== 'object') return out;
  // Ownership comes from the pack id alone (`<skill>-bpack-...`), never from which skill directories exist in a tree:
  // a deleted or renamed skill file, or a deleted skill directory, must not turn a skill pack into a root-path pack.
  const skillOf = (id) => { const m = /^(.+?)-bpack-/.exec(id); return m ? m[1] : null; };
  let candidates = 0, parsed = 0;
  for (const [id, files] of Object.entries(man)) {
    const hit = PACK_CONTENT_SUITES.find(([re]) => re.test(id));
    if (!hit) continue;
    candidates++;
    if (!files || typeof files !== 'object') continue;
    const skill = skillOf(id);
    for (const entry of Object.keys(files)) {
      if (!entry.startsWith(id + '/')) continue;
      parsed++;
      const rel = entry.slice(id.length + 1);
      const want = skill ? `skills/${skill}/${rel}` : rel;
      if (changed.includes(want)) {
        if (!out.has(hit[1])) out.set(hit[1], new Set());
        out.get(hit[1]).add(want);
      }
    }
  }
  if (candidates > 0 && parsed === 0) process.stderr.write(`affected-suites: warning: ${PACK_MANIFEST} lists ${candidates} bpack pack(s) but no entry parsed as "<pack id>/<path>"; pack-content selection is inactive (manifest format drift?)\n`);
  return out;
}
// Prose cannot break a suite; mirrors are covered by the always-run codex-plugin-package suite.
const PURE_DOC = new RegExp(`^(${PROSE_ROOTS.map(reEsc).join('|')}|website|skill-creator-workspace)\\/|^[^/]+\\.(md|txt)$`);
const MIRROR = /^platforms\//;
// A script under docs/ is code, not prose (a suite may scan it).
const isProse = (p) => PURE_DOC.test(p) && !isCode(p);

const SUITE_RES = [
  new RegExp(`^${reEsc(HOOKS_DIR)}/[^/]+\\.test\\.js$`),
  new RegExp(`^${reEsc(SCRIPTS_LIB_DIR)}/[^/]+\\.test\\.js$`),
  new RegExp(`^${reEsc(HOOK_TESTS_DIR)}/[^/]+\\.test\\.sh$`),
  new RegExp(`^${reEsc(SCRIPTS_LIB_DIR)}/account-fixtures/[^/]+\\.test\\.js$`),
  /^mods\/tux\/[^/]+\.test\.js$/,
];
function isDiscoveredSuite(p) {
  return SUITE_RES.some((re) => re.test(p)) || SUITE_IN_SCRIPTS_RE.test(p) || /^evals\/.*\.test\.(js|sh)$/.test(p);
}
const isEvalSuite = (p) => /^evals\/.*\.test\.(js|sh)$/.test(p);
const isSkillOnOffSuite = (p) => /skill-onoff/.test(base(p));
function isSuite(p) { return isDiscoveredSuite(p) && !isSkillOnOffSuite(p) && !isForemanExamSuite(p) && !isEvalSuite(p); }
const isForemanExamSuite = (p) => /(?:^|\/)foreman-(?:eval-|.*sitting|stub-fidelity|seat-prompt-scan|instruction-gate|harness-conformance).*\.test\./.test(p);
function globRegex(glob) {
  return new RegExp(`^${glob.split('**').map((x) => x.split('*').map(reEsc).join('[^/]*')).join('.*')}$`);
}
const extOf = (p) => { const m = /\.([A-Za-z0-9]+)$/.exec(p); return m ? m[1] : ''; };
const isCode = (p) => CODE_EXT.has(extOf(p));
const base = (p) => p.slice(p.lastIndexOf('/') + 1);

// Every git call is bounded: a stalled git (index.lock holder, wedged disk) once held a gate for 15309 s. Default 600 s;
// AFFECTED_SUITES_GIT_TIMEOUT_SECS overrides it, 0 = unbounded. Expiry throws (ETIMEDOUT) like any git failure.
function gitTimeoutMs() {
  const n = Number(process.env.AFFECTED_SUITES_GIT_TIMEOUT_SECS);
  if (process.env.AFFECTED_SUITES_GIT_TIMEOUT_SECS === undefined || !Number.isFinite(n) || n < 0) return 600000;
  return n * 1000; // 0 = no timeout (execFileSync treats 0 as none)
}
function git(root, args, input) {
  return execFileSync('git', args, { cwd: root, input, maxBuffer: 1 << 30, stdio: ['pipe', 'pipe', 'pipe'], timeout: gitTimeoutMs(), killSignal: 'SIGKILL' });
}

// A tree = {files: [paths], read(path) -> string|null}
function gitTree(root, ref) {
  const out = git(root, ['ls-tree', '-r', '-z', ref]).toString('utf8').split('\0').filter(Boolean);
  const blobs = new Map();
  for (const line of out) {
    const m = /^(\d+) blob ([0-9a-f]+)\t(.*)$/.exec(line);
    if (m) blobs.set(m[3], m[2]);
  }
  let cache = null;
  function load() {
    cache = new Map();
    const want = [...blobs].filter(([p]) => isCode(p));
    if (!want.length) return;
    const buf = git(root, ['cat-file', '--batch'], want.map(([, sha]) => sha).join('\n') + '\n');
    let off = 0;
    for (const [p] of want) {
      const nl = buf.indexOf(10, off);
      const header = buf.slice(off, nl).toString('utf8').split(' ');
      const size = Number(header[2]);
      off = nl + 1;
      if (header[1] === 'blob' && size <= MAX_BYTES) cache.set(p, buf.slice(off, off + size).toString('utf8'));
      off += size + 1;
    }
  }
  return {
    files: [...blobs.keys()],
    read(p) {
      if (!cache) load();
      if (cache.has(p)) return cache.get(p);
      // Only code files are batch-loaded; a single data file (the pack manifest) is read on demand.
      if (!blobs.has(p) || isCode(p)) return null;
      try { const b = git(root, ['cat-file', 'blob', blobs.get(p)]); return b.length <= MAX_BYTES ? b.toString('utf8') : null; } catch { return null; }
    },
  };
}

function diskTree(root) {
  const files = git(root, ['ls-files', '-co', '--exclude-standard', '-z']).toString('utf8').split('\0').filter(Boolean)
    .filter((p) => fs.existsSync(path.join(root, p)));
  return {
    files,
    read(p) {
      try { const b = fs.readFileSync(path.join(root, p)); return b.length <= MAX_BYTES ? b.toString('utf8') : null; } catch { return null; }
    },
  };
}

// Tokens a text can use to refer to other files.
const RE_EXT = /[A-Za-z0-9_][A-Za-z0-9_.\-]*\.[A-Za-z0-9]{1,12}\b/g;
// A directory name used as a path segment ("$FX"/session-marker/...): a data file under that directory
// is referenced by any text that names the directory (tests build fixture paths from a dir variable).
const RE_SEG = /\/([A-Za-z0-9_][A-Za-z0-9_.\-]*)(?=[\/"'\s)}\]$]|$)/g;
const RE_BARE = /(?:^|[\/'"`])([A-Za-z0-9_][A-Za-z0-9_\-]*)(?=['"`)\/\s,;:]|$)/gm;
// A literal repo-relative platforms/ path. Used only when the seed is a mirror.
const RE_MIRROR_PATH = /platforms\/[A-Za-z0-9_./\-]+/g;
// "$REPO_ROOT"/scripts/* and $REPO_ROOT/scripts/*.sh both mean the repo-relative directory scripts.
const globDir = (d) => d.replace(/^"?\$\{?\w+\}?"?/, '').replace(/^\/+/, '').replace(/^\.\//, '');

// Strong edges: the text loads the file (require/import/source), so a change reaches it for sure.
const RE_REQ = /(?:require\(\s*|import\s+[^'"\n]*?from\s+|import\(\s*|import\s+)['"]([^'"\n]+)['"]/g;
const RE_SRC = /(?:^|[;&|(]|\bthen\b|\bdo\b)[ \t]*(?:source|\.)[ \t]+["']?([^\s"';)]+)/gm;

// A name directly after a shell/JS variable expansion and a slash, closed by a quote or the end of
// the token ("$TEST_TMP/session-mode"), names a directory under a runtime root, not a code file.
const VAR_DIR_BEFORE = /\$\{?[A-Za-z_]\w*\}?["']?$/;
// Lazy require (BL-0332): a JavaScript line that carries `// affected-suites: lazy` declares that its
// require is behind a gate that does not open under test (an env switch, a CLI branch no suite takes).
// The specifier on that line is blanked before the mention scan, so it makes no edge at all (strong or
// bare-name). A suite that names the target itself still reaches it by its own mention.
const LAZY_MARK = /\/\/\s*affected-suites:\s*lazy\b/;
const LAZY_REQ = /require\(\s*(['"])[^'"\n]+\1\s*\)/g;
function blankLazyRequires(raw, file) {
  if (!/\.(js|mjs|cjs)$/.test(file) || !LAZY_MARK.test(raw)) return raw;
  return raw.split('\n').map((l) => (LAZY_MARK.test(l) ? l.replace(LAZY_REQ, 'require(null)') : l)).join('\n');
}
// Function-body require (defect 1): a one-line require('./x') inside a NAMED function body that nothing calls from the module's top
// level (directly or through another live named function) is not loaded when the module loads, so it makes no edge. Anonymous
// functions, methods and arrow bodies without a name stay transparent (their requires keep their edge), and a require split over
// lines is left alone. Input is comment-stripped JavaScript.
const FN_HEAD = /(?:\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b\s*\*?\s*[A-Za-z_$]*[\w$]*\s*\(|(?:\([^()]*\)|[A-Za-z_$][\w$]*)\s*=>\s*\{)|\b(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\()/g;
const ONE_LINE_REQ = /require\([ \t]*(['"])[^'"\n]+\1[ \t]*\)/g;
function blankFunctionRequires(text, file, imported) {
  if (!/\.(js|mjs|cjs)$/.test(file) || !/\b(?:function|=>)/.test(text) || !ONE_LINE_REQ.test(text)) return text;
  ONE_LINE_REQ.lastIndex = 0;
  const n = text.length;
  // string/template skip map: positions inside strings are not code
  const code = new Uint8Array(n).fill(1);
  for (let i = 0; i < n; i++) {
    const c = text[i];
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < n && text[j] !== c && !(c !== '`' && text[j] === '\n')) j += text[j] === '\\' ? 2 : 1;
      for (let k = i; k <= j && k < n; k++) code[k] = 0;
      i = j;
    }
  }
  // body '{' index -> name, for named function heads
  const bodies = new Map();
  for (const m of text.matchAll(FN_HEAD)) {
    if (!code[m.index]) continue;
    const name = m[1] || m[2];
    let j = m.index + m[0].length;
    if (!m[0].endsWith('{')) { // skip the parameter list to its closing paren
      let depth = 1;
      while (j < n && depth > 0) { if (code[j]) { if (text[j] === '(') depth++; else if (text[j] === ')') depth--; } j++; }
      while (j < n && /\s/.test(text[j])) j++;
      if (text[j] !== '{') continue;
    } else j--;
    bodies.set(j, name);
  }
  if (bodies.size === 0) return text;
  // walk braces: every position gets its innermost named scope
  const fns = []; // {name, start, end}
  const stack = [];
  for (let i = 0; i < n; i++) {
    if (!code[i]) continue;
    if (text[i] === '{') stack.push(bodies.has(i) ? { name: bodies.get(i), start: i, end: n } : null);
    else if (text[i] === '}' && stack.length) { const t = stack.pop(); if (t) { t.end = i; fns.push(t); } }
  }
  for (const t of stack) if (t) fns.push(t);
  const scopeOf = (pos) => { let best = null; for (const t of fns) if (t.start < pos && pos < t.end && (!best || t.start > best.start)) best = t; return best; };
  const live = new Set();
  // An exported function of a module that another file requires is an entry point (the importer calls it): live.
  if (imported && imported.has(base(file).replace(/\.(js|mjs|cjs)$/, ''))) {
    for (const m of text.matchAll(/(?:module\.)?exports(?:\.[\w$]+)?\s*=\s*([^;]*)/g)) for (const id of m[1].match(/[A-Za-z_$][\w$]*/g) || []) live.add(id);
  }
  const calls = []; // [callerScopeName|null, callee]
  for (const m of text.matchAll(/(^|[^.\w$])([A-Za-z_$][\w$]*)\s*\(/g)) {
    const at = m.index + m[1].length;
    if (!code[at] || /\bfunction\s*\*?\s*$/.test(text.slice(Math.max(0, at - 20), at))) continue;
    const sc = scopeOf(at);
    calls.push([sc ? sc.name : null, m[2]]);
  }
  for (let grew = true; grew;) {
    grew = false;
    for (const [caller, callee] of calls) if ((caller === null || live.has(caller)) && !live.has(callee)) { live.add(callee); grew = true; }
  }
  let out = '', last = 0;
  for (const m of text.matchAll(ONE_LINE_REQ)) {
    if (!code[m.index]) continue;
    const sc = scopeOf(m.index);
    if (sc && !live.has(sc.name)) { out += text.slice(last, m.index) + 'require(null)'; last = m.index + m[0].length; }
  }
  return out + text.slice(last);
}
// Just the strong (require/source) stems, for buildGraph's first pass: it needs only
// whether a stem is imported anywhere, not the full mention indexes mentions() builds.
function strongStems(text) {
  const out = new Set();
  for (const m of text.matchAll(RE_REQ)) if (/^[.\/]/.test(m[1])) out.add(base(m[1]).replace(/\.(js|mjs|cjs|json)$/, ''));
  for (const m of text.matchAll(RE_SRC)) out.add(base(m[1]).replace(/\.(sh|bash|zsh)$/, ''));
  return out;
}
function mentions(text) {
  const exts = new Set(), bares = new Set(), slashBares = new Set(), globs = [], strong = new Set(), requires = new Set(), sources = new Set(), segs = new Set(), paths = new Set();
  for (const m of text.matchAll(RE_SEG)) segs.add(m[1]);
  for (const m of text.matchAll(RE_REQ)) if (/^[.\/]/.test(m[1])) { const stem = base(m[1]).replace(/\.(js|mjs|cjs|json)$/, ''); strong.add(stem); requires.add(stem); }
  for (const m of text.matchAll(RE_SRC)) { const stem = base(m[1]).replace(/\.(sh|bash|zsh)$/, ''); strong.add(stem); sources.add(stem); }
  // Extension tokens: scan maximal class runs and take the last dot whose following
  // alnum run is 1-12 chars at a word boundary. RE_EXT's greedy stem backtracked at
  // every start position of dot-heavy text; semantics verified by differential fuzz.
  for (const runM of text.matchAll(/[A-Za-z0-9_.\-]+/g)) {
    const run = runM[0], off = runM.index;
    let i = 0;
    while (i < run.length && !/[A-Za-z0-9_]/.test(run[i])) i++;
    if (i >= run.length) continue;
    for (let d = run.lastIndexOf('.'); d > i; d = run.lastIndexOf('.', d - 1)) {
      let k = d + 1;
      while (k < run.length && /[A-Za-z0-9]/.test(run[k])) k++;
      const after = off + k < text.length ? text[off + k] : '';
      if (k - d - 1 >= 1 && k - d - 1 <= 12 && !/[A-Za-z0-9_]/.test(after)) { exts.add(text.slice(off + i, off + k)); break; }
    }
  }
  for (const m of text.matchAll(RE_BARE)) {
    if (m[0].startsWith('/')) {
      if (VAR_DIR_BEFORE.test(text.slice(Math.max(0, m.index - 80), m.index))) continue;
      slashBares.add(m[1]);
    } else bares.add(m[1]);
  }
  // Globs: find each `/*` with indexOf, then take the longest (prefix)?(class*) suffix ending
  // just before it. The anchored suffix match is O(suffix) per `/*`; RE_GLOB's greedy class run
  // backtracked at every start position of every slash-heavy string (measured: ~1/3 of a
  // real-tree selection). Semantics verified against RE_GLOB by differential fuzz.
  for (let at = text.indexOf('/*'); at !== -1;) {
    let start = at;
    while (start > 0 && /[A-Za-z0-9_.\-\/]/.test(text[start - 1])) start--;
    // A `"?$VAR"?` / `"?${VAR}"?` prefix sits just before the class run; its name letters
    // are class chars, so the scan above may have consumed them. Parse it backwards.
    {
      // (b) a trailing '"' or '}' before the run: the name sits before it.
      if (start > 0 && (text[start - 1] === '"' || text[start - 1] === '}')) {
        let q = start;
        if (text[q - 1] === '"') q--;
        if (q > 0 && text[q - 1] === '}') q--;
        let r = q;
        while (r > 0 && /[A-Za-z0-9_]/.test(text[r - 1])) r--;
        if (r < q && /[A-Za-z_]/.test(text[r])) {
          let np;
          if (r > 0 && text[r - 1] === '$') np = r - 1;
          else if (r >= 2 && text[r - 1] === '{' && text[r - 2] === '$') np = r - 2;
          if (np !== undefined) { if (np > 0 && text[np - 1] === '"') np--; start = np; }
        }
      // (a) name is the first part of the run, '$' or '${' directly before it.
      } else if (start > 0 && /[A-Za-z_]/.test(text[start])) {
        let np;
        if (text[start - 1] === '$') np = start - 1;
        else if (start >= 2 && text[start - 1] === '{' && text[start - 2] === '$') np = start - 2;
        if (np !== undefined) { if (np > 0 && text[np - 1] === '"') np--; start = np; }
      }
    }
    let end = at + 2, ext = '';
    if (text[end] === '.') {
      let k = end + 1;
      while (k < text.length && /[A-Za-z0-9]/.test(text[k])) k++;
      if (k > end + 1) { ext = text.slice(end, k); end = k; }
    }
    globs.push({ dir: globDir(text.slice(start, at)), ext });
    at = text.indexOf('/*', end);
  }
  for (const m of text.matchAll(RE_MIRROR_PATH)) paths.add(m[0]);
  return { exts, bares, slashBares, globs, strong, requires, sources, segs, paths };
}

const GENERIC_DIRS = new Set(['fixtures', 'fixture', 'golden', 'data', 'lib', 'tests', 'scripts', 'hooks', 'src', 'bin', 'docs', 'evals', 'platforms', 'skills', 'agents', 'references', 'schemas', 'profiles', 'mods', 'plugin', 'codex', 'node_modules',
  // the registry's own top-level directory names, so a moved docs/scripts/hooks/evals tree stays generic
  ...[CLAUDE_DIR, DOCS_DIR, SCRIPTS_DIR, HOOKS_DIR, EVALS_DIR].map((d) => d.split('/')[0]), ...PROSE_ROOTS]);
// Category folders under docs/. Skipped only for a prose seed; other data files keep GENERIC_DIRS alone.
const PROSE_DIR_SKIP = new Set([path.posix.basename(PLANS_DIR), path.posix.basename(PLANS_EVIDENCE_DIR), 'backlog', 'projects', 'adr']);
// A non-suite .sh directly under hooks/tests/: shared helper, not a suite.
const isSharedTestHelper = (p) => new RegExp(`^${reEsc(HOOK_TESTS_DIR)}/[^/]+\\.sh$`).test(p) && !isSuite(p);
// Mirrors, eval fixtures and docs are copies or prose: they never propagate a change to a suite.
const NOT_PROPAGATING = new RegExp(`^(platforms|${reEsc(EVALS_DIR)}|${PROSE_ROOTS.map(reEsc).join('|')}|website|skill-creator-workspace|\\.opencode)/`);
// Full-line # and //, plus a trailing // through end of line, so a slash-star inside that comment
// is never a block start. A slash-star starts a block only when it is the first non-blank on its
// line. Anywhere else, including a regexp, it stays text. A star line is dropped only inside a block.
function stripJsComments(src) {
  const n = src.length;
  let i = 0;
  let out = '';
  let lineStart = true;
  function append(ch) {
    out += ch;
    if (ch === '\n') lineStart = true;
    else if (ch !== ' ' && ch !== '\t' && ch !== '\r') lineStart = false;
  }
  function scan(stop) {
    let brace = 0;
    while (i < n) {
      const c = src[i];
      if (stop === '}' && c === '}' && brace === 0) return;
      if (lineStart && (c === ' ' || c === '\t' || c === '\r')) { append(c); i++; continue; }
      if (lineStart && c === '#') {
        while (i < n && src[i] !== '\n') i++;
        continue;
      }
      if (c === '/' && src[i + 1] === '/') {
        while (i < n && src[i] !== '\n') i++;
        continue;
      }
      if (lineStart && c === '/' && src[i + 1] === '*') {
        const close = src.indexOf('*/', i + 2);
        if (close === -1) {
          while (i < n && src[i] !== '\n') i++;
          continue;
        }
        let sawNl = false;
        for (let k = i; k < close + 2; k++) if (src[k] === '\n') sawNl = true;
        i = close + 2;
        if (sawNl) lineStart = true;
        continue;
      }
      if (c === '\'' || c === '"') { copyQuoted(c); continue; }
      if (c === '`') { copyTemplate(); continue; }
      if (c === '{') { append(c); i++; brace++; continue; }
      if (c === '}') { append(c); i++; if (brace > 0) brace--; continue; }
      append(c); i++;
    }
  }
  function copyQuoted(quote) {
    append(quote); i++;
    while (i < n) {
      const c = src[i];
      if (c === '\\') {
        append(c); i++;
        if (i < n) { append(src[i]); i++; }
        continue;
      }
      append(c); i++;
      if (c === quote || c === '\n') return;
    }
  }
  function copyTemplate() {
    append('`'); i++;
    while (i < n) {
      const c = src[i];
      if (c === '\\') {
        append(c); i++;
        if (i < n) { append(src[i]); i++; }
        continue;
      }
      if (c === '`') { append(c); i++; return; }
      if (c === '$' && src[i + 1] === '{') {
        append('$'); append('{'); i += 2;
        scan('}');
        if (i < n && src[i] === '}') { append('}'); i++; }
        continue;
      }
      append(c); i++;
    }
  }
  scan(null);
  return out;
}
const stripComments = (t, file) => {
  const ext = String(file || '').split('.').pop();
  if (ext === 'js' || ext === 'mjs' || ext === 'cjs') return stripJsComments(t);
  return t.replace(/^[ \t]*(#|\/\/).*$/gm, '');
};

const graphCache = new WeakMap(); // buildGraph is a pure function of the tree object; --json used to rebuild it twice
function buildGraph(tree) {
  if (graphCache.has(tree)) return graphCache.get(tree);
  const graph = buildGraphUncached(tree);
  graphCache.set(tree, graph);
  return graph;
}
function buildGraphUncached(tree) {
  const codeFiles = tree.files.filter((f) => isCode(f) && (isSuite(f) || !NOT_PROPAGATING.test(f)));
  const refs = new Map(); // file -> mentions
  const stripped = new Map();
  const imported = new Set(); // stems that another code file requires or sources
  for (const f of codeFiles) {
    const t = tree.read(f);
    if (t == null) continue;
    const text = stripComments(blankLazyRequires(t, f), f);
    stripped.set(f, text);
    for (const stem of strongStems(text)) imported.add(stem);
  }
  for (const [f, text] of stripped) refs.set(f, { ...mentions(blankFunctionRequires(text, f, imported)), text });
  const byExt = new Map(), byBare = new Map(), bySlashBare = new Map(), bySeg = new Map(), byPath = new Map(); // token -> Set(referrer)
  const add = (m, k, f) => { if (!m.has(k)) m.set(k, new Set()); m.get(k).add(f); };
  for (const [f, r] of refs) {
    for (const t of r.exts) add(byExt, t, f);
    for (const t of r.bares) add(byBare, t, f);
    for (const t of r.slashBares) add(bySlashBare, t, f);
    for (const t of r.segs) add(bySeg, t, f);
    for (const t of r.paths) add(byPath, t, f);
  }
  // A stem that names two or more code files cannot be pinned to one JavaScript file by a bare word.
  const stemCount = new Map();
  for (const f of tree.files) {
    if (!isCode(f) || NOT_PROPAGATING.test(f)) continue;
    const stem = base(f).replace(/\.[^.]+$/, '');
    stemCount.set(stem, (stemCount.get(stem) || 0) + 1);
  }
  const genericStems = new Set([...stemCount].filter(([, n]) => n >= 2).map(([s]) => s));
  const globRefs = []; // {file, dir, ext}
  for (const [f, r] of refs) {
    for (const g of r.globs) {
      // A helper that iterates a whole extensionless directory does not depend on any one file in it.
      if (isSharedTestHelper(f) && !g.ext) continue;
      globRefs.push({ file: f, ...g });
    }
  }
  // A sourced helper (defect 2): a non-suite shell file outside the hook-tests directory that a shell file sources. Its incidental
  // name mentions are not what the sourcing suites depend on, so they make no edge (its own source/require and glob edges stay).
  const sourced = new Set();
  for (const [f, r] of refs) if (/\.(sh|bash|zsh)$/.test(f)) for (const stem of r.strong) sourced.add(stem);
  const sourcedHelpers = new Set(codeFiles.filter((f) => /\.(sh|bash|zsh)$/.test(f) && !isSuite(f) && !f.startsWith(HOOK_TESTS_DIR + '/') && sourced.has(base(f).replace(/\.(sh|bash|zsh)$/, ''))));
  return { refs, byExt, byBare, bySlashBare, bySeg, byPath, globRefs, genericStems, sourcedHelpers };
}

// -> Map(referrer -> Set(reason)); retain insertion order for the selector's walk.
// The whole result is memoized per path. It is the union of two parts, each memoized on the graph by what it depends on:
//   mentions          keyed by basename (files naming that basename / stem; every reason except path_string)
//   directory + glob  keyed by directory, prose flag, extension (not by basename)
// path_string is the one reason that depends on the whole path, so it is checked per call, over the mention files only.
// Key order is the same as an unmemoized walk: mentions, then directory, then glob. The returned Map and its reason Sets
// may be shared with the memo: callers read them, never mutate.
function referrersOf(graph, p) {
  const out = new Map();
  // A mirror is a byte copy. Match the full path only; the source file's basename is a different seed.
  if (MIRROR.test(p)) {
    for (const f of graph.byPath.get(p) || []) { if (!out.has(f)) out.set(f, new Set()); out.get(f).add('path_string'); }
    out.delete(p);
    return out;
  }
  const memo = graph.referrerMemo || (graph.referrerMemo = { full: new Map(), mentions: new Map(), base: new Map(), globsByDir: null });
  const done = memo.full.get(p); // the same code files are reached again from every seed and every walk
  if (done) return done;
  const b = base(p);
  let men = memo.mentions.get(b);
  if (!men) { men = mentionReferrers(graph, p, b); memo.mentions.set(b, men); }
  const dir = p.slice(0, Math.max(p.lastIndexOf('/'), 0));
  const prose = underProseRoot(p) && isProse(p);
  // directory + glob referrers: depend on p's directory, prose flag, extension (and code or not), not on its basename
  const key = `${dir}\0${prose}\0${extOf(p)}\0${isCode(p)}`;
  let rest = memo.base.get(key);
  if (!rest) { rest = directoryAndGlobReferrers(graph, memo, p, dir, prose); memo.base.set(key, rest); }
  let result;
  if (men.size === 0) {
    result = rest; // shared, read-only
  } else {
    result = new Map();
    for (const [f, reasons] of men) {
      if (graph.refs.get(f).text.includes(p)) { const w = new Set(reasons); w.add('path_string'); result.set(f, w); } else result.set(f, reasons);
    }
    for (const [f, reasons] of rest) {
      const have = result.get(f);
      if (!have) { result.set(f, reasons); continue; }
      const merged = new Set(have); // copy: both sides may be shared memo sets
      for (const r of reasons) merged.add(r);
      result.set(f, merged);
    }
  }
  if (result.has(p)) { result = new Map(result); result.delete(p); }
  memo.full.set(p, result);
  return result;
}

function directoryAndGlobReferrers(graph, memo, p, dir, prose) {
  const out = new Map();
  const add = (f, reason) => { if (!out.has(f)) out.set(f, new Set()); out.get(f).add(reason); };
  if (!isCode(p)) {
    // data file: any text naming one of its ancestor directories (except generic top-level ones) refers to it
    for (const c of p.split('/').slice(0, -1)) {
      if (GENERIC_DIRS.has(c)) continue;
      if (prose && PROSE_DIR_SKIP.has(c)) continue;
      for (const f of graph.bySeg.get(c) || []) add(f, 'directory');
    }
  }
  if (!memo.globsByDir) {
    memo.globsByDir = new Map();
    for (const g of graph.globRefs) if (g.dir) { if (!memo.globsByDir.has(g.dir)) memo.globsByDir.set(g.dir, []); memo.globsByDir.get(g.dir).push(g); }
  }
  for (const g of memo.globsByDir.get(dir) || []) {
    if (g.ext && !p.endsWith(g.ext)) continue;
    // docs/plans/* names the category, not one plan. A glob with an extension reads content and stays.
    // A glob that also names a specific directory stays. Category names apply only under docs/.
    if (prose && !g.ext && g.dir.split('/').every((c) => !c || GENERIC_DIRS.has(c) || PROSE_DIR_SKIP.has(c))) continue;
    add(g.file, 'glob');
  }
  return out;
}

// Files that mention p's basename or stem, with every reason except path_string. Depends on the basename only.
function mentionReferrers(graph, p, b) {
  const out = new Map();
  const add = (f, reason) => { if (!out.has(f)) out.set(f, new Set()); out.get(f).add(reason); };
  const bareP = b.replace(/\.[^.]+$/, '');
  const kind = (f) => (graph.refs.get(f).strong.has(bareP) ? 'strong' : 'weak');
  const addMention = (f) => {
    const refs = graph.refs.get(f);
    if (kind(f) === 'strong' && refs.requires.has(bareP)) add(f, 'require_top');
    if (kind(f) === 'strong' && refs.sources.has(bareP)) add(f, 'source');
    add(f, 'weak_mention');
  };
  for (const f of graph.byExt.get(b) || []) {
    // Rule 11: a shared test helper (hooks/tests/lib.sh) naming a prose file (cp README.md ...) serves a few of
    // the suites that source it, not all of them. Prose is a seed only; that mention makes no edge.
    if (/^(md|txt)$/.test(extOf(p)) && isSharedTestHelper(f)) continue;
    if (graph.sourcedHelpers.has(f) && kind(f) === 'weak') continue;
    addMention(f);
  }
  if (isCode(p)) {
    const bare = b.replace(/\.[^.]+$/, '');
    const jsTarget = extOf(p) === 'js' || extOf(p) === 'mjs' || extOf(p) === 'cjs';
    const generic = jsTarget && graph.genericStems.has(bare);
    for (const f of graph.byBare.get(bare) || []) {
      const k = kind(f);
      if (graph.sourcedHelpers.has(f) && k === 'weak') continue;
      if (generic && k !== 'strong') continue;
      addMention(f);
    }
    for (const f of graph.bySlashBare.get(bare) || []) if (!(graph.sourcedHelpers.has(f) && kind(f) === 'weak')) addMention(f);
  }
  return out;
}

const edgeKind = (reasons) => reasons.has('require_top') || reasons.has('source') ? 'strong' : 'weak';

// Same bounded reverse walk the selector uses. Cost = weak (mere mention) hops; strong
// (require/source) hops are free. One parent per node (first accepted cost wins) — that parent
// is only for chains, not for deciding which seeds were reached.
function walkParents(seeds, graph, maxWeak) {
  const parent = new Map(), cost = new Map();
  let level = [];
  for (const c of seeds) { parent.set(c, null); cost.set(c, 0); level.push(c); }
  for (let w = 0; w <= maxWeak && level.length; w++) {
    const next = [];
    const q = level.slice();
    while (q.length) {
      const cur = q.shift();
      if (!isCode(cur) && parent.get(cur) !== null) continue; // only code files propagate
      for (const [r, reasons] of referrersOf(graph, cur)) {
        const k = edgeKind(reasons);
        const nc = w + (k === 'weak' ? 1 : 0);
        if (nc > maxWeak || (cost.has(r) && cost.get(r) <= nc)) continue;
        cost.set(r, nc); parent.set(r, cur);
        if (k === 'strong') q.push(r); else next.push(r);
      }
    }
    level = next;
  }
  return parent;
}

// Strong edges only, at most maxHops (a weak name mention is not an edge). Hop 1 is a direct
// require/source of a seed; hop 2 is test -> script -> changed file.
function walkStrong(seeds, graph, maxHops) {
  const parent = new Map();
  const dist = new Map();
  let level = [];
  for (const c of seeds) { parent.set(c, null); dist.set(c, 0); level.push(c); }
  for (let h = 0; h < maxHops && level.length; h++) {
    const next = [];
    for (const cur of level) {
      if (!isCode(cur) && parent.get(cur) !== null) continue;
      for (const [r, reasons] of referrersOf(graph, cur)) {
        const k = edgeKind(reasons);
        if (k !== 'strong' || dist.has(r)) continue;
        dist.set(r, h + 1);
        parent.set(r, cur);
        next.push(r);
      }
    }
    level = next;
  }
  return parent;
}

// Serial suites that mutate the real repo (worktree, branch, local config). In --fast they run
// beside each other, each in a detached worktree of HEAD. Everyone else on the serial list stays
// serial, including the process-table and wall-clock suites below.
const FAST_WORKTREE = new Set([
  `${HOOK_TESTS_DIR}/context-window.test.sh`,
  `${HOOK_TESTS_DIR}/session-mode.test.sh`,
  `${HOOK_TESTS_DIR}/suite-residue-reaper.test.sh`,
  `${HOOK_TESTS_DIR}/test-snapshot.test.sh`,
  `${HOOK_TESTS_DIR}/check-phase-review-receipt.test.sh`,
]);
const FAST_STAY_SERIAL = new Set([
  `${HOOK_TESTS_DIR}/dispatch-hetero-wall-timeout.test.sh`,
  `${HOOK_TESTS_DIR}/paid-batch-auth-stop.test.sh`,
  `${HOOKS_DIR}/bash-launch-guard.test.js`,
  `${HOOK_TESTS_DIR}/dispatch-hetero-gate-rules.test.sh`,
  `${HOOK_TESTS_DIR}/dispatch-author-strict-roster.test.sh`,
]);

function fastJobsDefault() {
  // Host load cap: two suites at once. AUTOPILOT_TEST_JOBS overrides; --jobs still wins.
  const env = (process.env.AUTOPILOT_TEST_JOBS || '').trim();
  if (/^[1-9][0-9]*$/.test(env)) return Number(env);
  return 2;
}

function boundedInt(raw, fallback, max) {
  const s = raw == null ? '' : String(raw).trim();
  if (!/^(?:0|[1-9][0-9]*)$/.test(s)) return fallback;
  return Math.min(max, Number(s));
}

// niceness of every suite child. 19 is the conservative default; 0..19 accepted.
function suiteNice() {
  return boundedInt(process.env.AUTOPILOT_SUITE_NICE, 19, 19);
}

// Workers inside one `node --test` child. Default 1: the pool already runs two suites.
function suiteTestConcurrency() {
  const n = boundedInt(process.env.AUTOPILOT_SUITE_TEST_CONCURRENCY, 1, 64);
  return n < 1 ? 1 : n;
}

// CPUs a suite child is pinned to: the first AUTOPILOT_SUITE_CPUS (default 4) entries of Cpus_allowed_list in
// /proc/self/status (AUTOPILOT_CPUS_ALLOWED_FILE overrides the path). Unreadable or unparsable: null, so no taskset.
function allowedCpuList(text) {
  const m = /^Cpus_allowed_list:\s*(\S+)\s*$/m.exec(text);
  if (!m) return null;
  const cpus = [];
  for (const part of m[1].split(',')) {
    const r = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!r) return null;
    const lo = Number(r[1]);
    const hi = r[2] == null ? lo : Number(r[2]);
    if (hi < lo || hi - lo > 100000) return null;
    for (let c = lo; c <= hi && cpus.length < 4096; c++) cpus.push(c);
  }
  return cpus.length ? cpus : null;
}
function suiteCpuSet() {
  let cpus;
  try { cpus = allowedCpuList(fs.readFileSync(process.env.AUTOPILOT_CPUS_ALLOWED_FILE || '/proc/self/status', 'utf8')); } catch { return null; }
  if (!cpus) return null;
  const n = boundedInt(process.env.AUTOPILOT_SUITE_CPUS, 4, 4096);
  return cpus.slice(0, n < 1 ? 4 : n).join(',');
}

// Hosts that refuse a long (non --fast) --run: AUTOPILOT_HOT_HOSTS (comma list; empty = none) else `hot_hosts` (array) in the
// autopilot config. null = neither set (no host is hot). `--print-hot-hosts` prints the comma list: the dispatch rails export
// it as AUTOPILOT_HOT_HOSTS before a child starts under another HOME.
function configuredHotHosts() {
  const raw = process.env.AUTOPILOT_HOT_HOSTS;
  if (raw != null) return raw.split(',').map((x) => x.trim()).filter(Boolean);
  try {
    const cfg = JSON.parse(fs.readFileSync(require('./lib/config-path.js').configPath({ env: process.env }), 'utf8'));
    return Array.isArray(cfg.hot_hosts) ? cfg.hot_hosts.filter((x) => typeof x === 'string' && x) : null;
  } catch { return null; }
}
function hotHosts() {
  return configuredHotHosts() || [];
}
function isHotHost() {
  const host = (process.env.AUTOPILOT_HOSTNAME || os.hostname()).split('.')[0];
  return hotHosts().includes(host);
}

function onPath(name) {
  return (process.env.PATH || '').split(path.delimiter).some((dir) => {
    if (!dir) return false;
    try { fs.accessSync(path.join(dir, name), fs.constants.X_OK); return true; } catch { return false; }
  });
}

function calmChildEnv(base) {
  const env = { ...base };
  if (!env.UV_THREADPOOL_SIZE) env.UV_THREADPOOL_SIZE = String(suiteTestConcurrency());
  return env;
}

// --fast selection before the duration budget. fullCount is what the default selector would run
// (every suite when that selector says mode full).
function fastPick(changed, headTree) {
  const full = select(changed, headTree, DEFAULT_MAX_WEAK);
  const graph = buildGraph(headTree);
  const present = new Set(headTree.files);
  const parent = walkStrong(changed, graph, 2);
  const strongSuites = [...parent.keys()].filter((p) => isSuite(p) && present.has(p));
  const forced = forcedSuites(changed, present);
  const alwaysRun = changed.some((p) => !isProse(p)) ? ALWAYS_RUN.map(([f]) => f).filter((f) => present.has(f)) : [];
  // Eval and foreman mock-exam suites stay off the fast list unless select() itself kept them
  // (evals/ change, or a foreman path / the suite's own subject). Skill-onoff stays release-only.
  const gated = full.fullReasons.length ? [] : full.suites.filter((p) => isEvalSuite(p) || isForemanExamSuite(p));
  const mustRun = mustRunSuites(changed, headTree, present);
  const suites = [...new Set([...strongSuites, ...forced.keys(), ...mustRun, ...alwaysRun, ...gated])].sort();
  const total = allSuites(headTree).length;
  const fullCount = full.fullReasons.length > 0 ? total : full.suites.length;
  return { suites, alwaysRun, mustRun, total, fullCount };
}

// A suite whose first 40 lines carry `fast-gate: full-only` (as `#` or `//`, whichever its own syntax allows — see
// gate-time-watch.js fullOnlyLine) is a heavy part that runs only in post-merge-suite: --fast always defers it,
// read from the same head tree as the selection (recorded duration is kept in the report).
function fullOnlyHeader(tree, rel) {
  const text = tree.read(rel);
  return text != null && /^(?:#|\/\/) fast-gate: full-only\b/m.test(text.split('\n', 40).join('\n'));
}

// Drop suites over the per-suite cap, serial suites with no recorded duration, then the slowest
// remaining until sum(pool)/jobs + serial tail fits the budget. Missing duration counts as 0 in
// the estimate (only a serial suite with no record is dropped up front). A must-run suite is
// never deferred: not by the full-only marker, not by the cap, not by the budget drop — but its
// recorded duration still counts into the budget estimate.
function applyFastDeferral(root, tree, suites, jobs, maxSuite, budget, mustRun = []) {
  const must = new Set(mustRun);
  const serial = loadSerialSuites(root);
  const hist = durationsApply(root) ? readDurations(durationsFile()) : new Map();
  const deferred = [];
  const mustKeep = [];
  const keep = [];
  for (const s of suites) {
    if (must.has(s)) { mustKeep.push(s); continue; }
    const has = hist.has(s);
    const secs = has ? hist.get(s) : null;
    if (fullOnlyHeader(tree, s) || (has && secs > maxSuite)) { deferred.push({ path: s, secs }); continue; }
    if (!has && serial.has(s)) { deferred.push({ path: s, secs: null }); continue; }
    keep.push(s);
  }
  const dur = (s) => (hist.has(s) ? hist.get(s) : 0);
  const serialTail = (s) => (serial.has(s) || FAST_STAY_SERIAL.has(s)) && !FAST_WORKTREE.has(s);
  const estimate = (list) => {
    let pool = 0;
    let tail = 0;
    for (const s of list) { if (serialTail(s)) tail += dur(s); else pool += dur(s); }
    return pool / jobs + tail;
  };
  const ranked = keep.slice().sort((a, b) => dur(b) - dur(a) || (a < b ? -1 : a > b ? 1 : 0));
  const dropped = new Set();
  let live = keep.slice();
  while (live.length && estimate(live.concat(mustKeep)) > budget) {
    const next = ranked.find((s) => !dropped.has(s));
    if (!next) break;
    dropped.add(next);
    deferred.push({ path: next, secs: hist.has(next) ? hist.get(next) : null });
    live = live.filter((s) => !dropped.has(s));
  }
  return { run: mustKeep.concat(live).sort(), deferred };
}

function writeFastPlan(plan) {
  process.stdout.write(`fast-gate: selected ${plan.run.length} of ${plan.total} (full mode would select ${plan.fullCount}), deferred ${plan.deferred.length}\n`);
  for (const d of plan.deferred) process.stdout.write(`deferred-to-post-merge: ${d.path} ${d.secs == null ? '?' : d.secs}s\n`);
}

// Fewest referrer hops from any changed file, ignoring the weak-cost bound. Used only to order a
// budgeted run; the selector's own chain optimises weak-edge cost and may hide a direct reference.
function shortestHops(seeds, graph) {
  const hops = new Map(seeds.map((c) => [c, 0]));
  const q = seeds.slice();
  while (q.length) {
    const cur = q.shift();
    if (!isCode(cur) && hops.get(cur) !== 0) continue; // same rule as walkParents: only code propagates
    for (const [r] of referrersOf(graph, cur)) {
      if (hops.has(r)) continue;
      hops.set(r, hops.get(cur) + 1);
      q.push(r);
    }
  }
  return hops;
}

// Resolve `segs` below `start` (a real directory) without trusting realpath. A missing component ends the walk (the rest is kept
// literally) unless `strict`, which a symlink target always is: a dangling target is an error.
function walkUnderRoot(start, segs, strict, state, inRoot) {
  let cur = start;
  const rest = segs.slice();
  while (rest.length) {
    const seg = rest.shift();
    if (seg === '' || seg === '.') continue;
    if (seg === '..') { cur = path.dirname(cur); continue; }
    const next = path.join(cur, seg);
    let l = null;
    try { l = fs.lstatSync(next); } catch { /* missing */ }
    if (l === null) {
      if (strict) throw new Error(`dangling target ${next}`);
      return path.resolve(next, ...rest);
    }
    if (l.isSymbolicLink()) {
      if (++state.hops > 40) throw new Error('more than 40 symlink hops');
      const t = fs.readlinkSync(next);
      const real = walkUnderRoot(path.isAbsolute(t) ? path.parse(t).root : cur, t.split('/'), true, state, inRoot);
      if (inRoot(real) === null && real !== state.root) throw new Error(`${next} -> ${real}`);
      cur = real;
    } else cur = next;
  }
  return cur;
}

// --files input shapes (selgap scan table). Every path is checked before any selection; a bad one is exit 2,
// never a silent "selective" result (a zsh `--files $F` that does not split once produced 21 suites from one bogus path).
//   shape                                   | result
//   relative path, exists on disk           | kept as is ("./" prefix and "a/../b" folded away)
//   absolute path inside --root             | converted to root-relative
//   absolute path outside --root            | exit 2 (outside root)
//   relative path that climbs out (../x)    | exit 2 (outside root)
//   contains whitespace or a newline        | exit 2 (shell did not split the argument?)
//   empty string                            | exit 2
//   missing on disk, present in HEAD        | kept (a deleted file is a legitimate change)
//   missing on disk and in HEAD             | exit 2, listed
//   a directory                             | exit 2 (not a file)
//   symlink resolving outside --root        | exit 2 (also with --allow-missing)
//   missing path under a symlinked parent that resolves outside --root | exit 2, before the HEAD/--allow-missing rules
//   symlink resolving inside --root         | kept as a file entry, even when it points at a directory
//   dangling or looping symlink anywhere on the path (also a missing path below one) | exit 2 (path crosses a symlink that leaves --root or cannot be resolved)
//   --allow-missing                         | skips only the exists-on-disk-or-in-HEAD check (a hypothetical path)
//   --base/--head mode                      | not applicable, paths come from git diff
function normalizeFiles(root, files, allowMissing) {
  const errors = [], changed = [], missing = [];
  let realRoot = root;
  try { realRoot = fs.realpathSync(root); } catch { /* keep root */ }
  const inRoot = (abs) => {
    for (const r of [root, realRoot]) { const rel = path.relative(r, abs); if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel; }
    return null;
  };
  for (const raw of files) {
    if (raw === '') { errors.push('--files: empty path'); continue; }
    if (/\s/.test(raw)) { errors.push(`--files: path contains whitespace or a newline: ${JSON.stringify(raw)} (did the shell fail to split the argument? in zsh use "\${=VAR}" or an array)`); continue; }
    const abs = path.resolve(root, raw);
    const rel = inRoot(abs);
    if (rel === null) { errors.push(`--files: path is outside --root (${root}): ${raw}`); continue; }
    const p = rel.split(path.sep).join('/');
    // Walk the path from the root one segment at a time with lstat (statSync/realpathSync would follow a link or give up on a dangling one).
    // Every symlink on the way is resolved by hand (readlink; chains capped at 40 hops; a dangling or looping target is an error) and its
    // real target must stay inside root. This runs before --allow-missing and the HEAD rule, so neither can weaken it.
    try {
      const resolved = walkUnderRoot(realRoot, rel.split(path.sep), false, { hops: 0, root: realRoot }, inRoot);
      if (resolved !== realRoot && inRoot(resolved) === null) throw new Error(`resolves to ${resolved}`);
    } catch (e) { errors.push(`--files: path crosses a symlink that leaves --root or cannot be resolved (${root}): ${raw} (${e.message})`); continue; }
    let lst = null;
    try { lst = fs.lstatSync(abs); } catch { /* not on disk */ }
    // A symlink is a file entry even when it points at a directory (the tracked .agents/skills -> ../skills); a real directory is not.
    if (lst && lst.isDirectory()) { errors.push(`--files: a directory, not a file: ${raw}`); continue; }
    if (!lst && !allowMissing) {
      let inHead = false;
      try { git(root, ['cat-file', '-e', `HEAD:${p}`]); inHead = true; } catch { /* not in HEAD */ }
      if (!inHead) { missing.push(raw); continue; }
    }
    changed.push(p);
  }
  if (missing.length) errors.push(`--files: path exists neither in the working tree nor in HEAD (typo, or a shell variable that did not split?): ${missing.join(', ')}`);
  return { changed, errors };
}

// Same-name suites of a changed file (selgap). Rule (a): a changed suite is always selected. Rule (b): a changed
// X.js / X.sh / X.mjs / X.cjs / X.py selects hooks/tests/X.test.sh, scripts/X.test.js, scripts/lib/X.test.js,
// hooks/X.test.js and the X.test.js / X.test.sh beside it. A platforms/ mirror counts as its source path.
// -> Map(suite -> [changed file that forced it]).
function forcedSuites(changed, present) {
  const out = new Map();
  const add = (suite, why) => { if (present.has(suite) && isSuite(suite) && !out.has(suite)) out.set(suite, why); };
  for (const raw of changed) {
    const p = raw.replace(/^platforms\/[^/]+\/plugin\//, '');
    if (isSuite(p)) { add(p, []); add(raw, []); continue; }
    if (!isCode(p)) continue;
    const stem = base(p).replace(/\.[A-Za-z0-9]+$/, '');
    if (!stem) continue;
    const dir = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '.';
    const cands = [`${HOOK_TESTS_DIR}/${stem}.test.sh`, `${SCRIPTS_DIR}/${stem}.test.js`, `${SCRIPTS_LIB_DIR}/${stem}.test.js`, `${HOOKS_DIR}/${stem}.test.js`,
      `${dir}/${stem}.test.js`, `${dir}/${stem}.test.sh`];
    for (const c of cands) add(c, [raw]);
    if (p === `${SCRIPTS_DIR}/dispatch-refill.sh`) {
      add(`${HOOK_TESTS_DIR}/dispatch-refill-branch.test.sh`, [raw]);
      add(`${HOOK_TESTS_DIR}/dispatch-refill-admission.test.sh`, [raw]);
    }
  }
  return out;
}

// Must-run map (mustrun): source files -> suites that must run whenever one of the sources
// changes, in every mode. --fast may neither skip nor defer them: the `fast-gate: full-only`
// marker, the per-suite seconds cap and the budget drop do not apply to a must-run suite.
// Table, not flow: a source gains a dedicated guard suite -> add a row here; the selection
// flow only consults mustRunSuites(). The dispatch row covers dispatch-hetero.sh, its
// platforms/ mirrors (same prefix strip as forcedSuites) and the scripts/lib/*.sh modules it
// sources — the sourcing check reads dispatch-hetero.sh from the same head tree as the
// selection, so a newly sourced lib module is covered without editing the row.
const MUST_RUN_SUITES = [
  {
    sources(p, tree) {
      const n = p.replace(/^platforms\/[^/]+\/plugin\//, '');
      if (n === 'scripts/dispatch-hetero.sh') return true;
      if (n.startsWith('scripts/lib/') && n.endsWith('.sh')) {
        const text = dispatchHeteroText(tree);
        return text != null && text.includes(`$SELF_DIR/lib/${n.slice('scripts/lib/'.length)}`);
      }
      return false;
    },
    suites: [`${HOOK_TESTS_DIR}/dispatch-detach-functions.test.sh`],
  },
];

const mustRunTextCache = new WeakMap();
function dispatchHeteroText(tree) {
  if (tree == null || typeof tree.read !== 'function') return null;
  if (!mustRunTextCache.has(tree)) mustRunTextCache.set(tree, tree.read('scripts/dispatch-hetero.sh'));
  return mustRunTextCache.get(tree);
}

// Suites from MUST_RUN_SUITES that `changed` forces in (present-filtered, sorted, maybe empty).
function mustRunSuites(changed, tree, present) {
  const out = new Set();
  for (const row of MUST_RUN_SUITES) {
    if (!changed.some((p) => row.sources(p, tree))) continue;
    for (const s of row.suites) if (present.has(s)) out.add(s);
  }
  return [...out].sort();
}

function select(changed, headTree, maxWeak = DEFAULT_MAX_WEAK) {
  const fullReasons = changed.filter((p) => FULL_TRIGGERS.some((re) => re.test(p))).map((p) => `unjudgeable change: ${p}`);
  const graph = buildGraph(headTree);
  // Unbounded textual transitivity floods (a hub script naming 40 hooks drags in every suite).
  const parent = walkParents(changed, graph, maxWeak);
  const present = new Set(headTree.files);
  const evalChange = changed.some((p) => p.startsWith('evals/'));
  const foremanExamChange = changed.some((p) => /^evals\/foreman-/.test(p) || /^scripts\/engine-qualify/.test(p));
  const ownForemanExamChange = (p) => {
    const subjectFiles = [p.replace(/\.test\.(?:js|sh)$/, '.js')];
    if (p.startsWith(`${HOOK_TESTS_DIR}/`)) subjectFiles.push(`${SCRIPTS_DIR}/${base(p).replace(/\.test\.sh$/, '.test.js')}`);
    return changed.includes(p) || changed.some((c) => subjectFiles.includes(c));
  };
  const foremanExamSuites = foremanExamChange
    ? [...present].filter((p) => isDiscoveredSuite(p) && isForemanExamSuite(p))
    : [...present].filter((p) => isDiscoveredSuite(p) && isForemanExamSuite(p) && ownForemanExamChange(p));
  const evalSuites = evalChange
    ? [...parent.keys()].filter((p) => present.has(p) && isEvalSuite(p) && !isForemanExamSuite(p))
    : [];
  const suites = [...new Set([...parent.keys()].filter((p) => isSuite(p) && present.has(p)).concat(evalSuites, foremanExamSuites))].sort();
  const chains = {};
  for (const s of suites) {
    const chain = [];
    for (let c = s; c != null; c = parent.get(c)) chain.push(c);
    chains[s] = chain;
  }
  // Reach is per seed. The chain above records one parent, so a second seed that shares a
  // referrer is missing from `reached` even when its own walk hits a present suite.
  const reached = new Set(suites.flatMap((s) => chains[s]));
  const unreferenced = [];
  const hasTuxSuite = [...present].some((p) => /^mods\/tux\/[^/]+\.test\.js$/.test(p));
  const packed = packContentSuites(changed, headTree);
  const packedFiles = new Set([...packed].filter(([f]) => present.has(f)).flatMap(([, ps]) => [...ps]));
  for (const p of changed) {
    if (isProse(p) || MIRROR.test(p)) continue;
    if (p.startsWith('mods/') && hasTuxSuite) continue; // every mods change selects the tux regression suites below
    if (packedFiles.has(p)) continue; // a pack content suite checks this file
    if (isSkillOnOffSuite(p)) continue; // release-only; a change here does not widen the merge gate

    if (isSuite(p) && !present.has(p)) continue; // deleted suite: nothing left to run
    if (reached.has(p)) continue;
    const alone = walkParents([p], graph, maxWeak);
    // An archived or nightly suite still covers its subject, so the change stays selective
    // without putting that suite on the merge-gate list.
    const hits = [...alone.keys()].some((x) => present.has(x) && (
      isSuite(x) || isEvalSuite(x) || isSkillOnOffSuite(x) || isForemanExamSuite(x)
    ));
    if (!hits) unreferenced.push(p);
  }
  for (const p of unreferenced) fullReasons.push(`unreferenced change (no suite reaches it): ${p}`);
  // Content-scanning suites ride along with every selective result that has a non-prose change.
  const alwaysRun = changed.some((p) => !isProse(p)) ? ALWAYS_RUN.map(([f]) => f).filter((f) => present.has(f)) : [];
  for (const f of alwaysRun) if (!chains[f]) chains[f] = [f];
  const packSuites = [...packed.keys()].filter((f) => present.has(f));
  for (const f of packSuites) if (!chains[f]) chains[f] = [f];
  // Forced suites (selgap): chosen by name, never by the reference graph, so no weak-edge bound or BL-0213
  // narrowing can drop them. Added after the graph walk and never read by `unreferenced`, so they only add.
  const forced = forcedSuites(changed, present);
  for (const [f, why] of forced) if (!chains[f]) chains[f] = [f, ...why];
  const mustRun = mustRunSuites(changed, headTree, present);
  for (const f of mustRun) if (!chains[f]) chains[f] = [f];
  const forcedFiltered = [...forced.keys()].filter((p) => !isSkillOnOffSuite(p) && !isForemanExamSuite(p)
    && (!isEvalSuite(p) || evalChange)
    && (!isForemanExamSuite(p) || foremanExamChange || ownForemanExamChange(p)));
  const tuxSuites = changed.some((p) => p.startsWith('mods/'))
    ? [...present].filter((p) => /^mods\/tux\/[^/]+\.test\.js$/.test(p)) : [];
  const all = [...new Set([...suites, ...alwaysRun, ...packSuites, ...forcedFiltered, ...mustRun, ...tuxSuites])].sort();
  Object.defineProperty(chains, '__hops', { value: shortestHops(changed, graph), enumerable: false });
  const result = { suites: all, alwaysRun, chains, fullReasons, unreferenced, graphFiles: graph.refs.size };
  const walks = new Map();
  Object.defineProperty(result, 'reasonsFor', { value: (suite, file) => {
    if (!all.includes(suite) || !changed.includes(file)) return [];
    const reasons = new Set();
    if (!walks.has(file)) walks.set(file, walkParents([file], graph, maxWeak));
    const parents = walks.get(file);
    if (parents.has(suite)) {
      let current = suite;
      if (current === file) reasons.add('self');
      while (parents.get(current) != null) {
        const next = parents.get(current);
        for (const reason of referrersOf(graph, next).get(current) || []) reasons.add(reason);
        current = next;
      }
    }
    if (alwaysRun.includes(suite) && !isProse(file)) reasons.add('whole_tree');
    if (packed.get(suite)?.has(file)) reasons.add('eval_pack');
    if (forcedSuites([file], present).has(suite)) reasons.add(suite === file ? 'self' : 'same_name');
    if (mustRun.includes(suite)) reasons.add('must_run');
    if (foremanExamSuites.includes(suite) && (file.startsWith('evals/foreman-') || /^scripts\/engine-qualify/.test(file))) reasons.add('foreman_exam');
    if (tuxSuites.includes(suite) && file.startsWith('mods/')) reasons.add('mods_tree');
    return [...reasons].sort();
  }});
  return result;
}

function reasonsFor(suite, changedFile, selection) { return selection.reasonsFor(suite, changedFile); }

// BL-0333. Counts against the suites actually reported (after prune / --fast), not the pre-narrowing walk.
function contribFor(changed, suites, selection) {
  const owners = new Map(suites.map((s) => [s, 0]));
  const pulled = new Map();
  for (const file of changed) {
    const list = [];
    for (const suite of suites) {
      if (selection && selection.reasonsFor(suite, file).length) {
        list.push(suite);
        owners.set(suite, owners.get(suite) + 1);
      }
    }
    pulled.set(file, list);
  }
  const contrib = Object.create(null);
  for (const file of changed) {
    const list = pulled.get(file);
    let sole = 0;
    for (const suite of list) if (owners.get(suite) === 1) sole++;
    contrib[file] = { pulled: list.length, sole };
  }
  return contrib;
}

function allSuites(tree, release = false) { return tree.files.filter((p) => isDiscoveredSuite(p) && !isEvalSuite(p) && (release || !isSkillOnOffSuite(p))).sort(); }

// Same invocation run.sh uses for that kind of file: bash for a .sh, node --test for a .test.js.
// argv's last element is the repo-relative path; runEntry substitutes the absolute path.
function entryCommand(rel) {
  let cmd;
  let argv;
  if (rel.endsWith('.test.js')) {
    cmd = 'node';
    argv = ['--test', `--test-concurrency=${suiteTestConcurrency()}`, rel];
  } else if (rel.endsWith('.sh')) {
    cmd = 'bash';
    argv = [rel];
  } else return null;
  // Last argv element stays the suite path: runEntry rewrites it to an absolute path.
  const front = [];
  if (onPath('nice')) front.push('nice', '-n', String(suiteNice()));
  if (onPath('ionice')) front.push('ionice', '-c', '3');
  // pin only where a cap is wanted: a hot host, or an explicit AUTOPILOT_SUITE_CPUS; a big dev host keeps every core
  const cpuSet = onPath('taskset') && (isHotHost() || process.env.AUTOPILOT_SUITE_CPUS) ? suiteCpuSet() : null;
  if (cpuSet) front.push('taskset', '-c', cpuSet);
  if (!front.length) return { cmd, argv };
  return { cmd: front[0], argv: front.slice(1).concat(cmd, argv) };
}

// Process groups of entries currently running grouped (killed on TERM/INT too).
const ACTIVE = new Set();
// Signals the group only. No fallback to the positive pid: once the leader is gone its pid may belong to someone else.
function killGroup(pid, sig) { try { process.kill(-pid, sig); } catch { /* ESRCH: the group is already gone */ } }

// How long a --jobs entry's process group may outlive the entry after SIGKILL (AFFECTED_SUITES_GROUP_WAIT_MS, default 5000).
function groupWaitMs() { const n = Number(process.env.AFFECTED_SUITES_GROUP_WAIT_MS); return Number.isFinite(n) && n >= 0 && process.env.AFFECTED_SUITES_GROUP_WAIT_MS !== undefined ? n : 5000; }

// BL-0434. Same marker as hooks/tests/run.sh collect_skips, widened: a SKIP
// counts at any indent and as `SKIP [name]`, `SKIP name:` or `SKIP: ...`.
// A line-start-only `^SKIP \[` scan missed indented and bracketless skips
// (the four engine-qualify / foreman suites emit those), so a suite that
// ran nothing still read as a green pass. Node's TAP reporter also prefixes
// suite stdout with `# `, so a skip arrives as `#   SKIP ...`: the optional
// `#` prefix must count too, or a whole-run TAP skip reads as a pass.
const SKIP_LINE_RE = /^\s*(?:#\s*)?SKIP(?:\s*\[|\s|:)/u;
// node --test reporter noise around a suite's own stdout: it proves the
// runner ran, not that any check asserted, so it must not defeat wholeSkip.
const REPORTER_NOISE_RE = /^(?:[✔✖ℹ]\s|TAP version|# (?:Subtest|tests|suites|pass|fail|cancelled|skipped|todo|duration_ms|Subtest)|ok \d|not ok \d|1\.\.\d)/u;
function outputText(chunks) {
  return (chunks || []).map(([, b]) => (Buffer.isBuffer(b) ? b : Buffer.from(b)).toString('utf8')).join('');
}
function skipLinesOf(chunks) {
  const seen = new Set();
  const lines = [];
  for (const raw of outputText(chunks).split('\n')) {
    const line = raw.replace(/\r$/, '').trim();
    if (SKIP_LINE_RE.test(line) && !seen.has(line)) { seen.add(line); lines.push(line); }
  }
  lines.sort();
  return lines;
}
function wholeSkip(chunks) {
  const lines = outputText(chunks).split('\n').map((l) => l.replace(/\r$/, '')).filter((l) => l.trim() !== '' && !REPORTER_NOISE_RE.test(l.trim()));
  return lines.length > 0 && lines.every((l) => SKIP_LINE_RE.test(l));
}
function classifySkip(rel, chunks, rc) {
  if (rc !== 0) return null;
  const lines = skipLinesOf(chunks);
  if (!lines.length) return null;
  return { path: rel, lines, unverified: wholeSkip(chunks) };
}
function attachSkip(row, chunks) {
  const info = classifySkip(row.path, chunks, row.rc);
  if (info && info.unverified) row.unverified = true;
  return info;
}
function writeSkipSummary(n, failed, timedOut, infos) {
  const skipped = infos.filter(Boolean);
  const unverified = skipped.filter((s) => s.unverified);
  let line = `summary: ${n} run, ${failed} failed`;
  if (timedOut.length) line += ` (timeout: ${timedOut.join(' ')})`;
  if (skipped.length) line += `, ${skipped.length} skipped: ${skipped.map((s) => s.path).join(' ')}`;
  if (unverified.length) line += `, ${unverified.length} unverified: ${unverified.map((s) => s.path).join(' ')}`;
  process.stdout.write(`${line}\n`);
  for (const s of skipped) for (const ln of s.lines) process.stdout.write(`skipped: ${s.path}: ${ln}\n`);
  return unverified.length;
}

// Resolves {rc, timedOut, chunks}. With timeoutSecs the entry runs in its own process group; on expiry the
// group gets TERM, then KILL 5s later, and rc is 124. stdout and stderr are always piped so a SKIP line
// is visible. Without opts.capture each chunk is written through at once and the rc line is printed here.
// 'close' finishes a normal suite; 'exit' plus 300 ms finishes one whose pipe a leftover process keeps open.
function runEntry(root, rel, timeoutSecs, group, opts) {
  const capture = !!(opts && opts.capture); // --jobs: buffer output, the caller prints it with the rc line
  const env = calmChildEnv(opts && opts.env ? opts.env : process.env);
  const spec = entryCommand(rel);
  if (!spec) {
    const msg = `affected-suites: no runner for ${rel} (run.sh runs .sh with bash and .test.js with node --test)\n`;
    if (capture) return Promise.resolve({ rc: 1, timedOut: false, chunks: [['err', msg]] });
    process.stderr.write(msg);
    process.stdout.write(`rc=1 ${rel}\n`);
    return Promise.resolve({ rc: 1, timedOut: false, chunks: [['err', msg]] });
  }
  const argv = spec.argv.slice();
  argv[argv.length - 1] = path.join(root, rel);
  return new Promise((resolve) => {
    const child = spawn(spec.cmd, argv, { cwd: root, env, stdio: ['inherit', 'pipe', 'pipe'], detached: group || timeoutSecs != null });
    const chunks = [];
    const take = (kind) => (d) => {
      chunks.push([kind, d]);
      if (!capture) (kind === 'err' ? process.stderr : process.stdout).write(d);
    };
    child.stdout.on('data', take('out'));
    child.stderr.on('data', take('err'));
    let timedOut = false, killTimer = null, termTimer = null, graceTimer = null, hardTimer = null, done = false;
    const grouped = group || timeoutSecs != null;
    if (grouped) ACTIVE.add(child.pid);
    if (timeoutSecs != null) {
      termTimer = setTimeout(() => {
        timedOut = true;
        killGroup(child.pid, 'SIGTERM');
        killTimer = setTimeout(() => {
          killGroup(child.pid, 'SIGKILL');
          // Backstop: a child that never reports exit after SIGKILL (uninterruptible I/O) must not hold the gate; give up on it.
          hardTimer = setTimeout(() => finish(null), groupWaitMs());
        }, 5000);
      }, timeoutSecs * 1000);
    }
    const finish = (code) => {
      if (done) return;
      done = true;
      clearTimeout(termTimer);
      clearTimeout(killTimer);
      clearTimeout(graceTimer);
      clearTimeout(hardTimer);
      const pid = child.pid;
      if (pid && grouped) killGroup(pid, 'SIGKILL');
      const settle = (lingering) => {
        if (pid && grouped) ACTIVE.delete(pid);
        let rc = timedOut ? 124 : (code == null ? 1 : code);
        if (lingering) {
          process.stderr.write(`affected-suites: ${rel}: process group ${pid} still alive ${groupWaitMs()} ms after SIGKILL; entry marked failed\n`);
          if (rc === 0) rc = 1;
        }
        if (timedOut && !capture) process.stdout.write(`timeout: ${rel} ${timeoutSecs}s\n`);
        if (!capture) process.stdout.write(`rc=${rc} ${rel}\n`);
        resolve({ rc, timedOut, chunks, lingering: !!lingering, cap: timeoutSecs });
      };
      // --jobs only (opts.confirmGroup): wait, bounded, until the group is gone (ESRCH; EPERM = no longer ours = gone).
      // The pid is seconds old here, so it cannot have been recycled into someone else's group.
      if (pid && grouped && opts && opts.confirmGroup) {
        const t0 = Date.now();
        const poll = () => {
          let alive = true;
          try { process.kill(-pid, 0); } catch { alive = false; }
          if (!alive) settle(false);
          else if (Date.now() - t0 >= groupWaitMs()) settle(true);
          else setTimeout(poll, 20);
        };
        poll();
      } else settle(false);
    };
    child.on('error', () => finish(1));
    child.on('close', (code) => finish(code));
    // A suite that leaves a background process holding the pipe open would keep 'close' from firing.
    child.on('exit', (code) => { graceTimer = setTimeout(() => finish(code), 300); });
  });
}

// Distance of a suite from the change: 0 = the changed suite itself, n = hops in its chain, Infinity = unknown.
function suiteDistance(doc, rel) {
  if (doc.changed.includes(rel)) return 0;
  const hops = doc.chains && doc.chains.__hops;
  if (hops && hops.has(rel)) return hops.get(rel);
  const chain = doc.chains && doc.chains[rel];
  if (!chain || chain.length < 2) return Infinity;
  return chain.length - 1;
}

// seconds recorded by earlier budgeted runs: Map(path -> seconds), newest record wins.
function loadHistory(root) {
  const m = new Map();
  try {
    let common = git(root, ['rev-parse', '--git-common-dir']).toString('utf8').trim();
    if (!path.isAbsolute(common)) common = path.resolve(root, common);
    const dir = path.join(common, 'autopilot', 'qc-runs');
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs })).sort((x, y) => x.t - y.t);
    for (const { f } of files) {
      try {
        const rec = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        for (const s of rec.suites || []) if (s && typeof s.path === 'string' && typeof s.seconds === 'number') m.set(s.path, s.seconds);
      } catch { /* an unreadable record is no history */ }
    }
  } catch { /* no git or no records */ }
  return m;
}

function orderForBudget(root, doc, suites) {
  const hist = loadHistory(root);
  const key = (rel) => [suiteDistance(doc, rel), hist.has(rel) ? hist.get(rel) : Infinity];
  return suites.map((rel, i) => ({ rel, i, k: key(rel) })).sort((a, b) => {
    for (let n = 0; n < 2; n++) if (a.k[n] !== b.k[n]) return a.k[n] < b.k[n] ? -1 : 1;
    return a.i - b.i; // incoming order is already by name
  }).map((x) => x.rel);
}

// ---- --jobs N (BL-0331) ----

// hooks/tests/lib/serial-suites.txt: one repo-relative path per line, # comments. Missing file = no serial suites.
function loadSerialSuites(root) {
  const set = new Set();
  try {
    for (const line of fs.readFileSync(path.join(root, SERIAL_SUITES), 'utf8').split('\n')) {
      const t = line.replace(/#.*/, '').trim();
      if (t) set.add(t);
    }
  } catch { /* no list */ }
  return set;
}

// The durations file run.sh --parallel reads and writes: rel<TAB>integer seconds.
function durationsFile() {
  return process.env.AUTOPILOT_TEST_DURATIONS_FILE || path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'autopilot', 'test-durations.tsv');
}
function readDurations(file) {
  const m = new Map();
  try {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      const [rel, secs] = line.split('\t');
      if (rel && /^[0-9]+$/.test(secs || '')) m.set(rel, Number(secs));
    }
  } catch { /* no file = no history */ }
  return m;
}
// Wall cap for one suite. An explicit --entry-timeout wins. Otherwise min(600, max(30, 3 x recorded seconds)); no row = 600.
function capFor(hist, rel, explicit) {
  if (explicit != null) return explicit;
  if (!hist || !hist.has(rel)) return 600;
  return Math.min(600, Math.max(30, 3 * hist.get(rel)));
}
function loadRunHist(root) {
  return durationsApply(root) ? readDurations(durationsFile()) : new Map();
}
function redsFile() {
  return path.join(path.dirname(durationsFile()), 'test-reds.tsv');
}
function recordReds(root, results, timedOutPaths) {
  const rows = (results || []).filter((r) => r && r.rc !== 0);
  if (!rows.length || !durationsApply(root)) return;
  let sha = '-';
  try { sha = fullRef(root, 'HEAD'); } catch { /* no commit */ }
  const iso = new Date().toISOString();
  const timed = new Set(timedOutPaths || []);
  const body = rows.map((r) => `${iso}\t${r.path}\t${timed.has(r.path) ? 'timeout' : 'fail'}\t${sha}\n`).join('');
  try {
    const file = redsFile();
    lockedRun({ storeDir: path.dirname(file), lockFile: `${file}.lock`, name: 'reds', timeoutMs: 10000 }, () => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, body);
    });
  } catch (e) { process.stderr.write(`affected-suites: reds not recorded: ${e.message}\n`); }
}
// One row per --run: `<utc iso> TAB <wall seconds> TAB <fast|full|selective> TAB <head sha or ->` in gate-runs.tsv beside the durations file (read by gate-time-watch.js).
function recordGateRun(root, wallS, mode) {
  if (!durationsApply(root)) return;
  let sha = '-';
  try { sha = fullRef(root, 'HEAD'); } catch { /* no commit */ }
  try {
    const file = path.join(path.dirname(durationsFile()), 'gate-runs.tsv');
    lockedRun({ storeDir: path.dirname(file), lockFile: `${file}.lock`, name: 'gate-runs', timeoutMs: 10000 }, () => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, `${new Date().toISOString()}\t${wallS}\t${mode}\t${sha}\n`);
    });
  } catch (e) { process.stderr.write(`affected-suites: gate run not recorded: ${e.message}\n`); }
}
// Only the real repo (or an explicit AUTOPILOT_TEST_DURATIONS_FILE) feeds the shared history: a fixture --root must not write fixture paths into ~/.cache.
function durationsApply(root) {
  return !!process.env.AUTOPILOT_TEST_DURATIONS_FILE || path.resolve(root) === path.resolve(__dirname, '..');
}
// The read-merge-rename below runs under the pid-lock helper scripts/lib/jsonl-store.js (<file>.lock), so concurrent
// affected-suites runs keep each other's rows. run.sh --parallel writes the same file with its own atomic rename and no
// lock (a shell writer cannot take this pid-lock): it is not mutually excluded, only affected-suites instances are.
// A lock not obtained within 10 s skips the write with one warning on stderr; the run itself is never held up.
const lockedRun = (opts, fn) => require('./lib/jsonl-store.js').withWriteLock(opts, fn);
function recordDurations(root, results, timedOutPaths) {
  if (!durationsApply(root)) return;
  try {
    const file = durationsFile();
    lockedRun({ storeDir: path.dirname(file), lockFile: `${file}.lock`, name: 'durations', timeoutMs: 10000 }, () => {
      const merged = readDurations(file);
      for (const r of results) if (!timedOutPaths.includes(r.path) && typeof r.seconds === 'number') merged.set(r.path, Math.round(r.seconds));
      const tmp = `${file}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, [...merged.entries()].sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0)).map(([k, v]) => `${k}\t${v}\n`).join(''));
      fs.renameSync(tmp, file);
    });
  } catch (e) { process.stderr.write(`affected-suites: durations not recorded: ${e.message}\n`); }
}

const JOB_TMPS = new Set();
function emitChunks(chunks) {
  for (const [kind, d] of chunks || []) (kind === 'err' ? process.stderr : process.stdout).write(d);
}

// Every scratch directory this process creates is an exact asj.* path. Removal must not be swallowed:
// a suite (dispatch-wt-finalize) may chmod its TMPDIR to 0500, which used to make fs.rmSync throw into
// an empty catch and leave the directory forever. restoreDirPerms walks the literal tree with lstat
// (never following symlinks) and puts directory permissions back to writable before the delete.
function restoreDirPerms(dir) {
  let st;
  try { st = fs.lstatSync(dir); } catch { return; }
  if (st.isSymbolicLink() || !st.isDirectory()) return;
  try { fs.chmodSync(dir, (st.mode & 0o7777) | 0o700); } catch { /* reported by removeCreatedTree if deletion still fails */ }
  let names;
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const name of names) {
    const child = path.join(dir, name);
    let cst;
    try { cst = fs.lstatSync(child); } catch { continue; }
    if (!cst.isSymbolicLink() && cst.isDirectory()) restoreDirPerms(child);
  }
}

function removeCreatedTree(target) {
  if (!target) return true;
  restoreDirPerms(target);
  try {
    fs.rmSync(target, { recursive: true, force: true });
  } catch (e) {
    process.stderr.write(`affected-suites: could not remove ${target}: ${e && e.message ? e.message : e}\n`);
    return false;
  }
  let still = false;
  try { fs.lstatSync(target); still = true; } catch { /* gone */ }
  if (still) {
    process.stderr.write(`affected-suites: could not remove ${target}: path still exists\n`);
    return false;
  }
  return true;
}

// Owner record for SIGKILL residue: a small file inside each asj.* directory we create, holding the
// creator pid and its /proc start time (so a recycled pid is not mistaken for the owner). Same name
// and field shape as scripts/lib/tmp-residue.js's .autopilot-owner.
const OWNER_FILE = '.autopilot-owner';
function procStartTime(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const v = Number(rest[19]);
    return Number.isFinite(v) ? v : null;
  } catch { return null; }
}
function claimDirOwner(dir) {
  try {
    fs.writeFileSync(path.join(dir, OWNER_FILE), JSON.stringify({ pid: process.pid, start_time: procStartTime(process.pid) }) + '\n', { mode: 0o600 });
  } catch { /* an unreadable owner record keeps the directory on a later reap (safe) */ }
}
// 'dead' only when the record is readable and proves the recorded process is gone; everything else
// ('unknown', 'alive') keeps the directory.
function dirOwnerState(dir) {
  const marker = path.join(dir, OWNER_FILE);
  let mst;
  try { mst = fs.lstatSync(marker); } catch { return 'unknown'; }
  if (mst.isSymbolicLink() || !mst.isFile()) return 'unknown';
  let raw;
  try { raw = fs.readFileSync(marker, 'utf8'); } catch { return 'unknown'; }
  let o;
  try { o = JSON.parse(raw); } catch { return 'unknown'; }
  if (!o || !Number.isInteger(o.pid) || o.pid <= 0 || !Number.isFinite(o.start_time)) return 'unknown';
  let stat;
  try { stat = fs.readFileSync(`/proc/${o.pid}/stat`, 'utf8'); } catch (e) { return e && e.code === 'ENOENT' ? 'dead' : 'unknown'; }
  const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const start = Number(rest[19]);
  if (!Number.isFinite(start)) return 'unknown';
  return start === o.start_time ? 'alive' : 'dead';
}
// Startup reap of SIGKILL leftovers: direct children of our own chosen parent, owned by this user,
// named asj.*, with a readable owner record naming a process that is gone. Opt-in only: residue.auto_reap
// (lib/residue-config.js; AUTOPILOT_RESIDUE_AUTO_REAP=1 or residue.auto_reap=true in config) — default off,
// and a config load failure keeps everything (same switch as the repo residue reaper).
function reapDeadAsj(parent) {
  let cfg;
  try { cfg = loadResidueConfig(); } catch { return; }
  if (!cfg || cfg.auto_reap !== true) return;
  let names;
  try { names = fs.readdirSync(parent); } catch { return; }
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  for (const name of names) {
    if (!name.startsWith('asj.')) continue;
    const full = path.join(parent, name);
    let st;
    try { st = fs.lstatSync(full); } catch { continue; }
    if (st.isSymbolicLink() || !st.isDirectory()) continue;
    if (uid !== null && st.uid !== uid) continue;
    if (dirOwnerState(full) !== 'dead') continue;
    let again;
    try { again = fs.lstatSync(full); } catch { continue; }
    if (again.isSymbolicLink() || !again.isDirectory() || (uid !== null && again.uid !== uid)) continue;
    removeCreatedTree(full);
  }
}

// Per-entry env: every call (pool run or rerun) makes its own fresh directories with mkdtemp, so a name never depends
// on how many entries ran before (a counter in the path once pushed engine-qualify-a's socket past sun_path at entry 1000).
// - TMPDIR is <asjParent>/asj.XXXXXX (0700, new each time). asjParent is $AUTOPILOT_ASJ_DIR when that is set and a
//   writable directory, else /fast/<user>/t when /fast/<user> exists and is writable, else /tmp. The selected parent
//   plus "asj.XXXXXX" must stay within 40 characters (unix socket paths); a longer choice falls back to /tmp.
//   A small .autopilot-owner file in each created directory records the creator pid and start time; at startup
//   dead-owner asj.* children of the chosen parent (same uid, readable owner record) are reaped only
//   when residue.auto_reap is on (default off). Unreadable owner records are always kept.
// - The private XDG_RUNTIME_DIR of a pool entry is <xdgBase>/asj.XXXXXX (also mkdtemp, fixed length). xdgBase is a
//   per-run 0700 directory asj.XXXXXX, tried in this order: (a) under the caller's absolute XDG_RUNTIME_DIR, (b) only if
//   (a) is unusable, under $HOME/.cache/autopilot-asj. Ancestors are checked BEFORE anything is created (an unsafe place
//   gets no directory); every ancestor must be owned by us or root and not group/world writable, except a root-owned
//   sticky directory such as /tmp (1777), where others cannot rename or delete what we create. Note external-lifecycle-witness is stricter and refuses even
//   a sticky /tmp ancestor: with the pool XDG under /tmp it fails in the pool and passes its serial rerun (labelled
//   flaky), so prefer a caller XDG_RUNTIME_DIR or a HOME outside /tmp. None
//   usable = pool entries keep the caller's value and one stderr line says the pool is not isolated.
// - Serial entries and reruns keep the caller's XDG_RUNTIME_DIR, like a direct `bash hooks/tests/x.test.sh`
//   (dispatch-detach's no-setsid tuple lease fails with a per-entry one; nothing runs beside a serial entry).
// Every directory made here is in `made` and removed when the run ends (also on TERM/INT via JOB_TMPS).
// AUTOPILOT_TEST_TIMING_FACTOR defaults to N for pool entries (a caller value wins).
function jobEnv(parent, factor, xdgBase, made, isolateHome) {
  const dir = fs.mkdtempSync(path.join(parent, 'asj.'));
  made.add(dir); JOB_TMPS.add(dir);
  fs.chmodSync(dir, 0o700);
  claimDirOwner(dir);
  const env = { ...process.env, TMPDIR: dir };
  if (xdgBase) {
    const xdg = fs.mkdtempSync(path.join(xdgBase, 'asj.')); // inside xdgBase, removed with it
    fs.chmodSync(xdg, 0o700);
    env.XDG_RUNTIME_DIR = xdg;
  }
  // --fast pool jobs: a fresh HOME and AUTOPILOT_HOME, recorded as the literal mkdtemp path and removed with `made`.
  if (isolateHome) {
    const home = fs.mkdtempSync(path.join(parent, 'asj.'));
    fs.chmodSync(home, 0o700);
    claimDirOwner(home);
    made.add(home); JOB_TMPS.add(home);
    env.HOME = home;
    const ap = fs.mkdtempSync(path.join(parent, 'asj.'));
    fs.chmodSync(ap, 0o700);
    claimDirOwner(ap);
    made.add(ap); JOB_TMPS.add(ap);
    env.AUTOPILOT_HOME = ap;
  }
  if (env.AUTOPILOT_TEST_TIMING_FACTOR === undefined) env.AUTOPILOT_TEST_TIMING_FACTOR = String(factor);
  return env;
}

// A root-owned directory with the sticky bit (/tmp, mode 1777) may be group/world writable: others can add entries but
// cannot rename or delete ours, which is the usual way a shared temp root is used.
const stickyRootDir = (st) => st.uid === 0 && (st.mode & 0o1000) !== 0;

// true when every level from `dir` up to / is a real directory owned by us or root, and either not group/world writable
// or a root-owned sticky directory. (Final directories we create are 0700 and ours.)
function ancestorsSafe(dir) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  for (let d = dir; ; d = path.dirname(d)) {
    let st;
    try { st = fs.lstatSync(d); } catch { return false; }
    if (!st.isDirectory() || (uid !== null && st.uid !== uid && st.uid !== 0)) return false;
    if ((st.mode & 0o022) !== 0 && !stickyRootDir(st)) return false;
    if (path.dirname(d) === d) return true;
  }
}

// Per-run private base for the pool's XDG_RUNTIME_DIRs; null (and one stderr line) when no safe place exists.
function makeXdgBase() {
  // (a) the caller's absolute XDG_RUNTIME_DIR, (b) $HOME/.cache/autopilot-asj; only when no earlier one is usable.
  const cands = [];
  const x = process.env.XDG_RUNTIME_DIR;
  if (x && path.isAbsolute(x)) cands.push(x);
  if (process.env.HOME && path.isAbsolute(process.env.HOME)) cands.push(path.join(process.env.HOME, '.cache', 'autopilot-asj'));
  for (const parent of cands) {
    try {
      // Safety first, creation second: the nearest existing ancestor (and everything above it) must be safe, so
      // nothing is created in an unsafe place. Directories made below it are 0700.
      let e = parent;
      while (!fs.existsSync(e)) e = path.dirname(e);
      if (!ancestorsSafe(e)) continue;
      fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
      if (!ancestorsSafe(parent)) continue;
      const b = fs.mkdtempSync(path.join(parent, 'asj.'));
      fs.chmodSync(b, 0o700);
      return b;
    } catch { /* next candidate */ }
  }
  process.stderr.write('affected-suites: no safe directory for private XDG_RUNTIME_DIRs (every ancestor must be non-group/world-writable); pool entries are not XDG-isolated\n');
  return null;
}

function usableParent(dir) {
  try {
    const st = fs.statSync(dir);
    if (!st.isDirectory()) return false;
    fs.accessSync(dir, fs.constants.W_OK | fs.constants.X_OK);
    return true;
  } catch { return false; }
}
const asjPathFits = (parent) => parent.length + '/asj.XXXXXX'.length <= 40;

// Parent of the per-entry TMPDIR base (short path):
//   1. $AUTOPILOT_ASJ_DIR when set and a writable directory;
//   2. /fast/<user>/t when /fast/<user> exists and is writable (user from os.userInfo, never hardcoded);
//   3. /tmp.
// The selected parent + "/asj.XXXXXX" must not exceed 40 characters (unix socket paths); an over-long
// choice falls back to /tmp. Dead-owner asj.* leftovers of a previous SIGKILLed run in the chosen
// parent are reaped at startup (see reapDeadAsj).
function tmpParent() {
  let selected = null;
  const envDir = process.env.AUTOPILOT_ASJ_DIR;
  if (envDir) {
    const p = path.resolve(envDir);
    if (usableParent(p)) {
      if (asjPathFits(p)) selected = p;
      else {
        process.stderr.write(`affected-suites: AUTOPILOT_ASJ_DIR ${p} is too long for asj.XXXXXX (limit 40 characters); per-entry TMPDIRs go under /tmp\n`);
        selected = '/tmp';
      }
    } else {
      process.stderr.write(`affected-suites: AUTOPILOT_ASJ_DIR ${p} is not a writable directory; falling back\n`);
    }
  }
  if (!selected) {
    let user = '';
    try { user = os.userInfo().username || ''; } catch { /* no passwd entry */ }
    if (user) {
      const fastHome = path.join('/fast', user);
      if (usableParent(fastHome)) {
        const t = path.join(fastHome, 't');
        try { fs.mkdirSync(t, { mode: 0o700 }); } catch (e) { if (!e || e.code !== 'EEXIST') { /* checked below */ } }
        if (usableParent(t)) {
          if (asjPathFits(t)) selected = t;
          else {
            process.stderr.write(`affected-suites: ${t} is too long for asj.XXXXXX (limit 40 characters); per-entry TMPDIRs go under /tmp\n`);
            selected = '/tmp';
          }
        }
      }
    }
  }
  if (!selected) selected = '/tmp';
  reapDeadAsj(selected);
  return selected;
}

const FAST_WTS = []; // {root, wt} detached worktrees this run created; removed by literal path

function removeFastWorktree(root, wt) {
  try { execFileSync('git', ['worktree', 'remove', '--force', wt], { cwd: root, stdio: 'pipe' }); } catch { /* already gone */ }
  // The worktree sits in its own asw-XXXXXX dir under the big-scratch root (lib/big-tmp.js); remove that too.
  const parent = path.dirname(wt);
  if (path.basename(parent).startsWith('asw-')) removeCreatedTree(parent);
}

// Worktrees (about 200 MB each, up to 8 at once) go to the big-scratch disk, not the root partition's /tmp
// (fleet 01M97NTZ8X: the root filled to 100%). Removed after each entry, and on TERM/INT through FAST_WTS.
const bigScratchRoot = () => bigTmpRoot();

async function runPool(root, doc, alwaysRun, jobs, entryTimeout, fast) {
  if (doc.mode === 'full') {
    for (const reason of doc.full_reasons) process.stdout.write(`${reason}\n`);
    process.stdout.write('whole suite deferred to the pre-merge run (CLAUDE.md Mission graph verification)\n');
  }
  const main = doc.mode === 'full' ? [...alwaysRun] : [...doc.suites];
  const serialSet = loadSerialSuites(root);
  const hist = durationsApply(root) ? readDurations(durationsFile()) : new Map();
  // Slowest first; no record = first (unknown may be slow), ties keep name order (run.sh rule).
  // --fast: repo-mutating serial suites join the pool (each in its own worktree). The rest of the
  // serial list, including FAST_STAY_SERIAL, stays a serial tail. Default mode is unchanged.
  const staysSerial = (r) => (serialSet.has(r) || (fast && FAST_STAY_SERIAL.has(r))) && !(fast && FAST_WORKTREE.has(r));
  const poolSrc = main.filter((r) => !staysSerial(r));
  const poolList = poolSrc
    .map((rel, i) => ({ rel, i, s: hist.has(rel) ? hist.get(rel) : Infinity }))
    .sort((a, b) => (a.s !== b.s ? (a.s > b.s ? -1 : 1) : a.i - b.i)).map((x) => x.rel);
  const serialList = main.filter((r) => staysSerial(r));
  let tmpRoot = null;
  let xdgBase = null;
  const made = new Set();
  const results = [];
  const timedOut = [];
  const skipInfos = [];
  let failed = 0;
  const callerFactor = process.env.AUTOPILOT_TEST_TIMING_FACTOR;
  if (!SIG_INSTALLED) installSignalKill();
  const exec = async (rel, factor, isolateXdg) => {
    const t0 = Date.now();
    const cap = capFor(hist, rel, entryTimeout);
    const env = jobEnv(tmpRoot, factor, isolateXdg ? xdgBase : null, made, !!(fast && isolateXdg));
    let cwd = root;
    let wt = null;
    if (fast && FAST_WORKTREE.has(rel)) {
      try {
        wt = path.join(fs.mkdtempSync(path.join(bigScratchRoot(), 'asw-')), 'wt');
        execFileSync('git', ['worktree', 'add', '--detach', wt, 'HEAD'], { cwd: root, stdio: 'pipe', timeout: gitTimeoutMs(), killSignal: 'SIGKILL' });
        FAST_WTS.push({ root, wt });
        cwd = wt;
      } catch (e) {
        if (wt) removeFastWorktree(root, wt);
        return { rc: 1, timedOut: false, chunks: [['err', Buffer.from(`affected-suites: worktree add failed for ${rel}: ${e.message}\n`)]], seconds: Math.round(Date.now() - t0) / 1000 };
      }
    }
    try {
      const r = await runEntry(cwd, rel, cap, true, { capture: true, env, confirmGroup: true });
      return { ...r, seconds: Math.round(Date.now() - t0) / 1000, cap };
    } finally {
      if (wt) {
        removeFastWorktree(root, wt);
        const i = FAST_WTS.findIndex((w) => w.wt === wt);
        if (i >= 0) FAST_WTS.splice(i, 1);
      }
    }
  };
  const emit = (rel, r, extraLine) => {
    emitChunks(r.chunks);
    if (extraLine) process.stdout.write(extraLine);
    if (r.timedOut) process.stdout.write(`timeout: ${rel} ${r.cap}s\n`);
    process.stdout.write(`rc=${r.rc} ${rel}\n`);
  };
  const finalize = (rel, r, flaky) => {
    if (r.timedOut) timedOut.push(rel);
    const row = { path: rel, rc: r.rc, seconds: r.seconds };
    if (r.lingering) row.lingering_group = true;
    if (flaky && flaky.pool_lingering) row.lingering_group = true;
    if (flaky) { row.flaky_under_parallel = true; row.pool_rc = flaky.pool_rc; if (flaky.pool_timed_out) row.pool_timed_out = true; }
    results.push(row);
    if (r.rc !== 0) failed++;
    const info = attachSkip(row, r.chunks);
    if (info) skipInfos.push(info);
  };
  try {
    tmpRoot = tmpParent();
    xdgBase = makeXdgBase();
    if (xdgBase) JOB_TMPS.add(xdgBase);
    const held = []; // non-zero pool results wait for their serial rerun before printing
    let next = 0;
    const worker = async () => {
      while (next < poolList.length) {
        const rel = poolList[next++];
        const r = await exec(rel, callerFactor === undefined ? jobs : callerFactor, true);
        if (r.rc === 0) { emit(rel, r); finalize(rel, r, null); } else held.push({ rel, r });
      }
    };
    await Promise.all(Array.from({ length: Math.min(jobs, poolList.length) }, worker));
    // Serial rerun of every pool failure (BL-0331): green alone = flaky-under-parallel; still red = the RERUN's output,
    // rc, timeout state and record entry are final (the pool rc is not reported then).
    for (const { rel, r } of held) {
      const again = await exec(rel, 1, false);
      if (again.rc === 0) {
        emitChunks(again.chunks);
        process.stdout.write(`flaky-under-parallel: ${rel} (${r.timedOut ? 'timeout' : `rc=${r.rc}`} in pool)\n`);
        process.stdout.write(`rc=0 ${rel}\n`);
        finalize(rel, again, { pool_rc: r.rc, pool_timed_out: r.timedOut, pool_lingering: !!r.lingering });
      } else {
        emit(rel, again);
        finalize(rel, again, null);
      }
    }
    // BL-0392: a red serial-listed suite is rerun once, alone, the same way as a pool
    // failure (still nothing else running): green alone = flaky-under-parallel; still
    // red = the rerun is final. The marker keeps the "in pool" shape suite-baseline
    // uses for serial suites, so record/parsers need no second form.
    for (const rel of serialList) {
      const r = await exec(rel, 1, false);
      if (r.rc === 0) { emit(rel, r); finalize(rel, r, null); continue; }
      const again = await exec(rel, 1, false);
      if (again.rc === 0) {
        emitChunks(again.chunks);
        process.stdout.write(`flaky-under-parallel: ${rel} (${r.timedOut ? 'timeout' : `rc=${r.rc}`} in pool)\n`);
        process.stdout.write(`rc=0 ${rel}\n`);
        finalize(rel, again, { pool_rc: r.rc, pool_timed_out: r.timedOut, pool_lingering: !!r.lingering });
      } else {
        emit(rel, again);
        finalize(rel, again, null);
      }
    }
    for (const rel of doc.extra_runners) {
      const r = await exec(rel, 1, false);
      emit(rel, r);
      finalize(rel, r, null);
    }
  } finally {
    for (const d of [...made, xdgBase]) {
      if (!d) continue;
      JOB_TMPS.delete(d);
      removeCreatedTree(d);
    }
  }
  let emptyFail = false;
  if (doc.mode === 'selective' && doc.suites.length === 0 && !doc.quarantined && !doc.changed.every(isProse)) {
    process.stdout.write('empty suites is not a pass: not every changed file is documentation\n');
    failed++;
    emptyFail = true;
  }
  const unverifiedCount = writeSkipSummary(results.length, failed, timedOut, skipInfos);
  const slow = results.slice().sort((a, b) => b.seconds - a.seconds).slice(0, 10).map((r) => `${r.path} ${r.seconds}s`);
  return { code: failed === 0 && unverifiedCount === 0 ? 0 : 1, results, budgetDoc: null, emptyFail, timedOutPaths: timedOut, slowest: slow.length ? `slowest: ${slow.join(', ')}\n` : '', unverifiedCount };
}

// hooks/tests/lib/quarantine-suites.txt (same format as the serial list): printed, never run.
function dropQuarantined(root, doc, alwaysRun) {
  if (process.env.AUTOPILOT_RUN_QUARANTINED === '1') return { doc, alwaysRun };
  const set = new Set();
  try {
    for (const line of fs.readFileSync(path.join(root, path.dirname(SERIAL_SUITES), 'quarantine-suites.txt'), 'utf8').split('\n')) {
      const t = line.replace(/#.*/, '').trim();
      if (t) set.add(t);
    }
  } catch { /* no list */ }
  const hit = new Set([...(doc.suites || []), ...alwaysRun].filter((s) => set.has(s)));
  if (!hit.size) return { doc, alwaysRun };
  for (const s of hit) process.stdout.write(`quarantined: ${s}\n`);
  const keep = (list) => list.filter((s) => !hit.has(s));
  return { doc: { ...doc, suites: keep(doc.suites || []), quarantined: (doc.suites || []).filter((s) => hit.has(s)).length }, alwaysRun: keep(alwaysRun) };
}

async function runSelected(root, docIn, alwaysIn, budget, entryTimeout, jobs, fast) {
  const { doc, alwaysRun } = dropQuarantined(root, docIn, alwaysIn);
  // The entries this run will actually execute, before any of them starts: a run cut at the caller's
  // deadline (post-merge-suite.sh) reports these minus the entries that printed an rc line as not
  // finished, instead of re-reading the selection (slow, and listless in full mode).
  const scheduled = [...new Set((doc.mode === 'full' ? [...alwaysRun] : [...doc.suites]).concat(doc.extra_runners))];
  for (const p of scheduled) process.stdout.write(`scheduled: ${p}\n`);
  // End-of-schedule marker, before the first entry starts: serial runs stream each suite's stdout
  // into the same log, so a suite that prints its own `scheduled:` line must not extend the list.
  // Callers (post-merge-suite.sh) count only the scheduled lines before this marker; a log without
  // the marker (an older affected-suites) is read as if every scheduled line counted.
  process.stdout.write('schedule-end\n');
  if (jobs > 1 || fast) return runPool(root, doc, alwaysRun, jobs, entryTimeout, !!fast);
  if (doc.mode === 'full') {
    for (const reason of doc.full_reasons) process.stdout.write(`${reason}\n`);
    process.stdout.write('whole suite deferred to the pre-merge run (CLAUDE.md Mission graph verification)\n');
  }
  let entries = doc.mode === 'full' ? [...alwaysRun, ...doc.extra_runners] : [...doc.suites, ...doc.extra_runners];
  const budgeted = budget != null;
  if (budgeted) {
    const first = doc.mode === 'full' ? alwaysRun : doc.suites;
    entries = [...orderForBudget(root, doc, first), ...doc.extra_runners];
  }
  const results = [];
  const skipped = [];
  const skipInfos = [];
  let failed = 0;
  const timedOut = [];
  let emptyFail = false;
  const started = Date.now();
  const hist = loadRunHist(root);
  for (const rel of entries) {
    if (budgeted && (Date.now() - started) / 1000 >= budget) { skipped.push(rel); continue; }
    const t0 = Date.now();
    const cap = capFor(hist, rel, entryTimeout);
    const { rc, timedOut: to, chunks } = await runEntry(root, rel, cap);
    if (to) timedOut.push(rel);
    const row = { path: rel, rc, seconds: Math.round(Date.now() - t0) / 1000 };
    results.push(row);
    if (rc !== 0) failed++;
    const info = attachSkip(row, chunks);
    if (info) skipInfos.push(info);
  }
  if (doc.mode === 'selective' && doc.suites.length === 0 && !doc.quarantined && !doc.changed.every(isProse)) {
    process.stdout.write('empty suites is not a pass: not every changed file is documentation\n');
    failed++;
    emptyFail = true;
  }
  const unverifiedCount = writeSkipSummary(results.length, failed, timedOut, skipInfos);
  let code = failed === 0 && unverifiedCount === 0 ? 0 : 1;
  let budgetDoc = null;
  if (budgeted) {
    for (const rel of skipped) process.stdout.write(`not run (budget): ${rel}\n`);
    process.stdout.write(`skipped_for_budget: ${skipped.length}\n`);
    if (code === 0 && skipped.length > 0) code = 3;
    budgetDoc = { budget, executed: results.map((x) => x.path), skipped_for_budget: skipped };
  }
  return { code, results, budgetDoc, emptyFail, timedOutPaths: timedOut, unverifiedCount };
}

// --attribute: re-run only the non-zero entries at the base commit in a temporary detached worktree
// (always removed, also on TERM/INT), then label each preexisting (non-zero at base, finished normally), new, or unattributed (base timed out or exited 124,
// which may be a timeout inside the suite; fail-closed, never washed into preexisting).
function removeWorktree(root, tmp, wt) {
  try {
    execFileSync('git', ['worktree', 'remove', '--force', wt], { cwd: root, stdio: ['ignore', 'ignore', 'pipe'] });
  } catch (err) {
    if (fs.existsSync(wt)) {
      const detail = err && err.stderr ? String(err.stderr).trim() : (err && err.message ? err.message : 'unknown error');
      process.stderr.write(`warning: worktree not removed, kept at ${wt}: ${detail}\n`);
      return;
    }
  }
  removeCreatedTree(tmp);
}

// True when any process still in the group is alive (a zombie has already exited and holds nothing).
function groupHasLiveMember(pgid) {
  try { process.kill(-pgid, 0); } catch { return false; }
  let names = null;
  try { names = fs.readdirSync('/proc'); } catch { return true; }
  for (const name of names) {
    if (!/^[0-9]+$/.test(name)) continue;
    let raw;
    try { raw = fs.readFileSync(`/proc/${name}/stat`, 'utf8'); } catch { continue; }
    const rest = raw.slice(raw.lastIndexOf(')') + 2).split(' ');
    if (Number(rest[2]) !== pgid) continue;
    if (rest[0] !== 'Z' && rest[0] !== 'X') return true;
  }
  return false;
}
function stopActiveGroupsAndWait() {
  const pids = [...ACTIVE];
  for (const pid of pids) killGroup(pid, 'SIGKILL');
  const deadline = Date.now() + groupWaitMs();
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  while (pids.some((pid) => groupHasLiveMember(pid)) && Date.now() < deadline) {
    try { Atomics.wait(sleeper, 0, 0, 20); } catch { /* fall through to busy poll */ }
  }
}

// Installed once per process for every --run mode that creates asj.* directories: entries run in
// their own process group, so an outer TERM/INT stops the groups, confirms they are gone, then removes
// the exact scratch paths this run created (chmod-back + report on failure, see removeCreatedTree).
// `cleanup` is the attribute worktree removal.
let SIG_CLEANUP = null;
let SIG_INSTALLED = false;
function installSignalKill() {
  if (SIG_INSTALLED) return;
  SIG_INSTALLED = true;
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, () => {
      stopActiveGroupsAndWait();
      for (const w of FAST_WTS.splice(0)) removeFastWorktree(w.root, w.wt);
      for (const d of [...JOB_TMPS]) { JOB_TMPS.delete(d); removeCreatedTree(d); }
      if (SIG_CLEANUP) { try { SIG_CLEANUP(); } catch { /* reported by callee */ } }
      process.exit(sig === 'SIGINT' ? 130 : 143);
    });
  }
}

async function attribute(root, baseSha, results, entryTimeout) {
  const failing = results.filter((r) => r.rc !== 0);
  const groups = { preexisting: [], new: [], unattributed: [] };
  if (failing.length === 0) return groups;
  let tmp = null;
  let wt = null;
  if (!SIG_INSTALLED) installSignalKill();
  SIG_CLEANUP = () => { if (tmp) removeWorktree(root, tmp, wt); };
  try {
    tmp = fs.mkdtempSync(path.join(bigScratchRoot(), 'affected-suites-base-'));
    wt = path.join(tmp, 'base');
    execFileSync('git', ['worktree', 'add', '--detach', wt, baseSha], { cwd: root, stdio: 'pipe', timeout: gitTimeoutMs(), killSignal: 'SIGKILL' });
    for (const r of failing) {
      if (!fs.existsSync(path.join(wt, r.path))) { groups.new.push(r.path); continue; } // absent at base: cannot be preexisting
      const cap = capFor(loadRunHist(root), r.path, entryTimeout);
      const { rc, timedOut: to } = await runEntry(wt, r.path, cap, true);
      r.base_rc = rc;
      // Only a base run that finished normally and was non-zero is evidence of a preexisting failure;
      // a base run killed by the entry timeout, or exiting 124 (possibly the suite's own timeout), proves nothing.
      if (to || rc === 124) groups.unattributed.push(r.path);
      else (rc !== 0 ? groups.preexisting : groups.new).push(r.path);
    }
  } finally {
    SIG_CLEANUP = null;
    if (tmp) removeWorktree(root, tmp, wt);
  }
  return groups;
}

// The document main prints for `--base <base> [--head <head>]` (head defaults to HEAD).
// `runAlways` is the always-run list a full-mode --run still executes; it is not part of the document.
function computeDoc(root, base, head) {
  const headRef = head || 'HEAD';
  const tree = gitTree(root, headRef);
  const changed = git(root, ['diff', '--name-only', '--no-renames', '-z', base, headRef]).toString('utf8').split('\0').filter(Boolean);
  const r = select(changed, tree, DEFAULT_MAX_WEAK);
  const full = r.fullReasons.length > 0;
  const doc = {
    schema: 1, mode: full ? 'full' : 'selective', base, head: headRef, changed: changed.slice().sort(),
    suites: full ? [] : r.suites, always_run: full ? [] : r.alwaysRun, extra_runners: extraRunners(changed), full_reasons: r.fullReasons, unreferenced: r.unreferenced,
    chains: full ? {} : r.chains, stats: { changed: changed.length, selected: full ? null : r.suites.length, total_suites: allSuites(tree).length, graph_files: r.graphFiles },
  };
  Object.defineProperty(doc, 'runAlways', { value: r.alwaysRun, enumerable: false });
  Object.defineProperty(doc, 'selection', { value: r, enumerable: false }); // DEFAULT_MAX_WEAK only; main reuses it for --json contrib
  return doc;
}

function fullRef(root, ref) {
  return git(root, ['rev-parse', ref]).toString('utf8').trim();
}

function recordPathFor(root, given, headSha) {
  if (given) return path.resolve(given);
  let common = git(root, ['rev-parse', '--git-common-dir']).toString('utf8').trim();
  if (!path.isAbsolute(common)) common = path.resolve(root, common);
  return path.join(common, 'autopilot', 'qc-runs', `${headSha}.json`);
}

function writeRecord(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(obj) + '\n');
  fs.renameSync(tmp, file);
}

function parseArgs(argv) {
  const a = { files: [], json: false };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (x === '--base') a.base = argv[++i];
    else if (x === '--head') a.head = argv[++i];
    else if (x === '--root') a.root = argv[++i];
    else if (x === '--allow-missing') a.allowMissing = true;
    else if (x === '--json') a.json = true;
    else if (x === '--explain') a.explain = true;
    else if (x === '--max-weak') a.maxWeak = Number(argv[++i]);
    else if (x === '--list-all') a.listAll = true;
    else if (x === '--release') a.release = true;
    else if (x === '--only-glob') {
      a.onlyGlob = argv[++i];
      if (!a.onlyGlob) throw new Error('--only-glob needs a glob');
    }
    else if (x === '--run') a.run = true;
    else if (x === '--budget-seconds') {
      const v = argv[++i];
      a.budget = v !== undefined && v.trim() !== '' ? Number(v) : NaN;
      if (!(a.budget > 0) || !Number.isFinite(a.budget)) throw new Error(`--budget-seconds needs a positive number, got ${JSON.stringify(v)}`);
    }
    else if (x === '--attribute') a.attribute = true;
    else if (x === '--jobs') {
      const v = argv[++i];
      a.jobs = v !== undefined && /^[1-9][0-9]*$/.test(v.trim()) ? Number(v) : NaN;
      if (!Number.isInteger(a.jobs)) throw new Error(`--jobs needs a positive integer, got ${JSON.stringify(v)}`);
    }
    else if (x === '--serial') a.serial = true;
    else if (x === '--dry-run') a.dryRun = true;
    else if (x === '--fast') a.fast = true;
    else if (x === '--fast-max-suite-seconds') {
      const v = argv[++i];
      a.fastMax = v !== undefined && v.trim() !== '' ? Number(v) : NaN;
      if (!(a.fastMax > 0) || !Number.isFinite(a.fastMax)) throw new Error(`--fast-max-suite-seconds needs a positive number, got ${JSON.stringify(v)}`);
    }
    else if (x === '--fast-budget-seconds') {
      const v = argv[++i];
      a.fastBudget = v !== undefined && v.trim() !== '' ? Number(v) : NaN;
      if (!(a.fastBudget > 0) || !Number.isFinite(a.fastBudget)) throw new Error(`--fast-budget-seconds needs a positive number, got ${JSON.stringify(v)}`);
    }
    else if (x === '--entry-timeout') {
      const v = argv[++i];
      a.entryTimeout = v !== undefined && v.trim() !== '' ? Number(v) : NaN;
      if (!(a.entryTimeout > 0) || !Number.isFinite(a.entryTimeout)) throw new Error(`--entry-timeout needs a positive number, got ${JSON.stringify(v)}`);
    }
    else if (x === '--record') {
      a.record = true;
      if (argv[i + 1] && !argv[i + 1].startsWith('--')) a.recordPath = argv[++i];
    }
    else if (x === '--dep-cache') {
      const v = argv[++i];
      if (!v) throw new Error('--dep-cache needs a path');
      a.depCache = v;
    }
    else if (x === '--no-dep-cache') a.noDepCache = true;
    else if (x === '--files') { while (argv[i + 1] && !argv[i + 1].startsWith('--')) a.files.push(argv[++i]); a.useFiles = true; }
    else if (x === '--help' || x === '-h') a.help = true;
    else throw new Error(`unknown argument: ${x}`);
  }
  return a;
}

const OVER_HALF_THRESHOLD = process.env.AFFECTED_SUITES_OVER_HALF_THRESHOLD != null
  ? Number(process.env.AFFECTED_SUITES_OVER_HALF_THRESHOLD)
  : 0.5;

const REQUIRE_REASONS = new Set(['require_top', 'source', 'require_exported']);
const SOFT_MENTION_REASONS = new Set(['weak_mention', 'path_string']);

function mentionsOutsideRequires(text, changedFile) {
  if (typeof text !== 'string') return true;
  const cleaned = text
    .replace(/\brequire\(\s*(['"])[^'"\n]*\1\s*\)/g, '')
    .replace(/\bimport\s+[^'"\n]*?\bfrom\s+(['"])[^'"\n]*\1/g, '')
    .replace(/\bimport\(\s*(['"])[^'"\n]*\1\s*\)/g, '')
    .replace(/(^|[;&|(]|\bthen\b|\bdo\b)([ \t]*(?:source|\.)[ \t]+["']?[^\s"';)]+["']?)/gm, '$1');
  // Edges are built on stems (no extension), so a bare-name mention outside a require must keep the suite too.
  const stem = base(changedFile).replace(/\.[^.]+$/, '');
  return (stem !== '' && cleaned.includes(stem)) || cleaned.includes(base(changedFile)) || cleaned.includes(changedFile);
}

function defaultDepCachePath(root) {
  let common = git(root, ['rev-parse', '--git-common-dir']).toString('utf8').trim();
  if (!path.isAbsolute(common)) common = path.resolve(root, common);
  return path.join(common, 'autopilot', 'dep-cache.json');
}

function loadDepCache(root, depCacheArg) {
  const file = depCacheArg ? path.resolve(depCacheArg) : defaultDepCachePath(root);
  if (!fs.existsSync(file)) return null;
  const raw = fs.readFileSync(file, 'utf8');
  const cache = JSON.parse(raw);
  if (!cache || typeof cache !== 'object' || cache.schema !== 'dep-cache/1' || typeof cache.base_sha !== 'string' || !cache.base_sha || !cache.suites || typeof cache.suites !== 'object') return null;
  return cache;
}

function pruneWithDepCache(root, doc, selection, headRef, depCacheArg, tree) {
  const pruned = [];
  try {
    const cache = loadDepCache(root, depCacheArg);
    if (!cache) return pruned;
    const targetHead = headRef || 'HEAD';
    git(root, ['merge-base', '--is-ancestor', cache.base_sha, targetHead]);
    const diffFiles = git(root, ['diff', '--name-only', '--no-renames', '-z', cache.base_sha]).toString('utf8').split('\0').filter(Boolean);
    const untracked = git(root, ['ls-files', '--others', '--exclude-standard', '-z']).toString('utf8').split('\0').filter(Boolean);
    const dirtySet = new Set([...diffFiles, ...untracked]);
    const kept = [];
    for (const suite of doc.suites) {
      const entry = cache.suites[suite];
      if (!entry || typeof entry !== 'object' || entry.traced !== true || entry.rc !== 0 || !Array.isArray(entry.files)) {
        kept.push(suite);
        continue;
      }
      if (dirtySet.has(suite) || entry.files.some((f) => dirtySet.has(f))) {
        kept.push(suite);
        continue;
      }
      const cachedFiles = new Set(entry.files);
      const causingFiles = [];
      let canPrune = true;
      let suiteText;
      for (const file of doc.changed) {
        const reasons = reasonsFor(suite, file, selection);
        if (reasons.length === 0) continue;
        causingFiles.push(file);
        if (cachedFiles.has(file)) {
          canPrune = false;
          break;
        }
        const hasHardOther = reasons.some((r) => !REQUIRE_REASONS.has(r) && !SOFT_MENTION_REASONS.has(r));
        if (hasHardOther) {
          canPrune = false;
          break;
        }
        if (reasons.some((r) => SOFT_MENTION_REASONS.has(r))) {
          if (suiteText === undefined) suiteText = tree ? tree.read(suite) : null;
          if (mentionsOutsideRequires(suiteText, file)) {
            canPrune = false;
            break;
          }
        }
      }
      if (canPrune && causingFiles.length > 0) {
        pruned.push({ suite, files: causingFiles });
      } else {
        kept.push(suite);
      }
    }
    if (pruned.length > 0) {
      doc.suites = kept;
      doc.stats.selected = kept.length;
    }
  } catch {
    return [];
  }
  return pruned;
}

async function main(argv) {
  if (argv[0] === '--print-hot-hosts') { process.stdout.write(hotHosts().join(',')); return 0; }
  let a;
  try { a = parseArgs(argv); } catch (e) { process.stderr.write(e.message + '\n'); return 2; }
  if (a.help) {
    const lines = fs.readFileSync(__filename, 'utf8').split('\n');
    const end = lines.findIndex((l, i) => i > 2 && l.startsWith('// Exit:'));
    process.stdout.write(lines.slice(2, end + 1).map((l) => l.replace(/^\/\/ ?/, '')).join('\n') + '\n');
    return 0;
  }
  if (a.budget != null && !a.run) {
    process.stderr.write('affected-suites: --budget-seconds requires --run\n');
    return 2;
  }
  if (a.run && !a.fast && process.env.AUTOPILOT_ALLOW_LONG_SUITE !== '1' && isHotHost()) {
    process.stderr.write('affected-suites: this host is on the hot-host list (config hot_hosts, AUTOPILOT_HOT_HOSTS); a long suite run is refused here. Run it on the dev host, or use --fast (<= 5 min).\n');
    return 2;
  }
  if (a.run && !a.fast && configuredHotHosts() === null) {
    process.stderr.write('affected-suites: no hot-host list set (config hot_hosts or AUTOPILOT_HOT_HOSTS); no host refuses a long suite run.\n');
  }
  if (a.serial && a.jobs == null) a.jobs = 1;
  if (a.fast && a.jobs == null) a.jobs = fastJobsDefault();
  if ((a.run || a.dryRun) && a.jobs == null && a.budget == null && !a.serial) a.jobs = fastJobsDefault();
  if (a.dryRun) {
    const jobs = a.jobs || 1;
    process.stdout.write(`mode: ${jobs > 1 ? 'parallel' : 'serial'}\njobs: ${jobs}\n`);
    return 0;
  }
  if ((a.fastMax != null || a.fastBudget != null) && !a.fast) {
    process.stderr.write('affected-suites: --fast-max-suite-seconds and --fast-budget-seconds require --fast\n');
    return 2;
  }
  if (a.fast && a.budget != null) {
    process.stderr.write('affected-suites: --fast cannot be combined with --budget-seconds\n');
    return 2;
  }
  if (a.jobs != null && !a.run && !a.fast) {
    process.stderr.write('affected-suites: --jobs requires --run\n');
    return 2;
  }
  if (a.jobs > 1 && a.budget != null) {
    process.stderr.write('affected-suites: --jobs N (N>1) cannot be combined with --budget-seconds\n');
    return 2;
  }
  if (a.attribute && (!a.run || !a.base || a.useFiles)) {
    process.stderr.write('affected-suites: --attribute requires --run and --base\n');
    return 2;
  }
  if (a.entryTimeout != null && !a.run) {
    process.stderr.write('affected-suites: --entry-timeout requires --run\n');
    return 2;
  }
  if (a.record && !a.run) {
    process.stderr.write('affected-suites: --record requires --run\n');
    return 2;
  }
  if (a.record && a.useFiles) {
    process.stderr.write('affected-suites: --record needs a head ref (--base [--head]); --files has none\n');
    return 2;
  }
  const root = path.resolve(a.root || path.join(__dirname, '..'));
  try {
    let tree, changed, baseRef = a.base || null, headRef = a.head || null;
    if (a.useFiles) {
      tree = diskTree(root);
      const norm = normalizeFiles(root, a.files, a.allowMissing);
      if (norm.errors.length) { for (const e of norm.errors) process.stderr.write(`affected-suites: ${e}\n`); return 2; }
      changed = norm.changed;
      baseRef = headRef = null;
    } else if (a.listAll || a.onlyGlob) {
      tree = a.head ? gitTree(root, a.head) : diskTree(root);
      changed = [];
    } else {
      if (!a.base) { process.stderr.write('need --base <ref> or --files\n'); return 2; }
      headRef = a.head || 'HEAD';
      baseRef = a.base;
    }
    if (a.listAll) { process.stdout.write(allSuites(tree, a.release).join('\n') + '\n'); return 0; }
    let doc;
    let runAlways;
    if (a.onlyGlob) {
      const re = globRegex(a.onlyGlob);
      let globChanged = [];
      if (a.useFiles) globChanged = (changed || []).slice().sort();
      else if (a.base) {
        const diffDoc = computeDoc(root, a.base, a.head || null);
        globChanged = diffDoc.changed;
        baseRef = diffDoc.base;
        headRef = diffDoc.head;
      }
      const suites = tree.files.filter((p) => isEvalSuite(p) && re.test(p)).sort();
      doc = { schema: 1, mode: 'selective', base: a.base ? baseRef : null, head: a.base ? headRef : null, changed: globChanged, suites, always_run: [], extra_runners: [], full_reasons: [], unreferenced: [], chains: {}, stats: { changed: globChanged.length, selected: suites.length, total_suites: suites.length, graph_files: 0 } };
      runAlways = [];
    } else if (!a.useFiles && !a.listAll) {
      doc = computeDoc(root, a.base, a.head || null);
      if (a.maxWeak != null) {
        tree = gitTree(root, doc.head);
        changed = doc.changed;
        const r = select(changed, tree, a.maxWeak);
        const full = r.fullReasons.length > 0;
        doc = {
          schema: 1, mode: full ? 'full' : 'selective', base: baseRef, head: headRef, changed: changed.slice().sort(),
          suites: full ? [] : r.suites, always_run: full ? [] : r.alwaysRun, extra_runners: extraRunners(changed), full_reasons: r.fullReasons, unreferenced: r.unreferenced,
          chains: full ? {} : r.chains, stats: { changed: changed.length, selected: full ? null : r.suites.length, total_suites: allSuites(tree).length, graph_files: r.graphFiles },
        };
        runAlways = r.alwaysRun;
      } else {
        runAlways = doc.runAlways;
      }
    } else {
      const r = select(changed, tree, a.maxWeak == null ? DEFAULT_MAX_WEAK : a.maxWeak);
      const full = r.fullReasons.length > 0;
      doc = {
        schema: 1, mode: full ? 'full' : 'selective', base: baseRef, head: headRef, changed: changed.slice().sort(),
        suites: full ? [] : r.suites, always_run: full ? [] : r.alwaysRun, extra_runners: extraRunners(changed), full_reasons: r.fullReasons, unreferenced: r.unreferenced,
        chains: full ? {} : r.chains, stats: { changed: changed.length, selected: full ? null : r.suites.length, total_suites: allSuites(tree).length, graph_files: r.graphFiles },
      };
      runAlways = r.alwaysRun;
    }
    if (a.release && !a.onlyGlob) {
      if (!tree) tree = gitTree(root, doc.head);
      const releaseSuites = tree.files.filter((p) => isDiscoveredSuite(p) && isSkillOnOffSuite(p)).sort();
      doc.suites = [...new Set([...doc.suites, ...releaseSuites])].sort();
      doc.stats.selected = doc.suites.length;
    }
    let fastPlan = null;
    if (a.fast) {
      if (!tree) tree = gitTree(root, doc.head);
      if (!changed) changed = doc.changed;
      const picked = fastPick(changed, tree);
      const deferred = applyFastDeferral(root, tree, picked.suites, a.jobs, a.fastMax == null ? 10 : a.fastMax, a.fastBudget == null ? 300 : a.fastBudget, picked.mustRun);
      fastPlan = { ...deferred, total: picked.total, fullCount: picked.fullCount };
      const alwaysSet = new Set(picked.alwaysRun);
      doc.mode = 'selective';
      doc.suites = fastPlan.run;
      doc.always_run = fastPlan.run.filter((s) => alwaysSet.has(s));
      doc.stats.selected = fastPlan.run.length;
      runAlways = doc.always_run;
      writeFastPlan(fastPlan);
    }
    const maxWeak = a.maxWeak == null ? DEFAULT_MAX_WEAK : a.maxWeak;
    const preCount = doc.suites.length; // the over-half guard below measures the static selection, never the pruned one
    let pruned = [];
    if (!a.noDepCache && process.env.AUTOPILOT_DEP_CACHE !== '0' && doc.mode === 'selective' && doc.suites.length > 0 && !a.onlyGlob) {
      let hasCache = false;
      try { hasCache = !!loadDepCache(root, a.depCache); } catch { hasCache = false; }
      if (hasCache) {
        if (!tree) tree = gitTree(root, doc.head || 'HEAD');
        const selection = select(doc.changed, tree, maxWeak);
        pruned = pruneWithDepCache(root, doc, selection, headRef, a.depCache, tree);
        if (pruned.length > 0) process.stderr.write(`dep-cache: pruned ${pruned.length} suites\n`);
      }
    }
    if (doc.mode === 'selective' && doc.stats.total_suites > 0 && (preCount / doc.stats.total_suites) > OVER_HALF_THRESHOLD) {
      if (!tree) tree = gitTree(root, doc.head);
      const widenedBy = doc.changed
        .map((p) => ({ path: p, suites: select([p], tree, maxWeak).suites.length }))
        .filter((w) => w.suites > 0)
        .sort((x, y) => y.suites - x.suites || x.path.localeCompare(y.path))
        .slice(0, 5);
      const n = preCount;
      const total = doc.stats.total_suites;
      const pct = Math.round((n / total) * 100);
      const summary = widenedBy.map((w) => `${w.path} (${w.suites} suites)`).join(', ');
      process.stderr.write(`affected-suites: WARNING selected ${n}/${total} (${pct}%) — widened by: ${summary}\n`);
      doc.over_half = true;
      doc.widened_by = widenedBy;
    }
    if (a.run) {
      // G37: no entry may see the operator's real account registry (hooks/tests/lib.sh does the same for bash suites; Node suites
      // only get it here). A path that does not exist, so a wired caller runs its no-registry path. Inherited by every entry,
      // pool and rerun alike. AUTOPILOT_TEST_KEEP_ACCOUNTS_DIR=1 keeps the caller's value.
      if (process.env.AUTOPILOT_TEST_KEEP_ACCOUNTS_DIR !== '1') process.env.AUTOPILOT_ACCOUNTS_DIR = path.join(os.tmpdir(), `autopilot-no-accounts-${process.pid}`, 'accounts');
      else process.stderr.write(`WARNING: AUTOPILOT_TEST_KEEP_ACCOUNTS_DIR=1: the caller's AUTOPILOT_ACCOUNTS_DIR is kept; a wired claude caller may read the operator's REAL account registry (WARNING)\n`);
      process.env.AUTOPILOT_GUARD_STATS ||= 'off'; // suite runs must not count as real guard runs
      if (!SIG_INSTALLED) installSignalKill();
      const runT0 = Date.now();
      const ran = await runSelected(root, doc, doc.mode === 'full' ? runAlways : doc.always_run, a.budget, a.entryTimeout, a.jobs || 1, !!a.fast);
      const fastWall = Math.round((Date.now() - runT0) / 1000);
      recordDurations(root, ran.results, ran.timedOutPaths || []);
      recordReds(root, ran.results, ran.timedOutPaths || []);
      recordGateRun(root, fastWall, a.fast ? 'fast' : (doc.mode === 'full' ? 'full' : 'selective'));
      let attrCode = null;
      if (a.attribute) {
        const baseSha = fullRef(root, baseRef);
        const g = await attribute(root, baseSha, ran.results, a.entryTimeout);
        process.stdout.write(`attribution: preexisting ${g.preexisting.length}${g.preexisting.length ? ': ' + g.preexisting.join(' ') : ''}\n`);
        process.stdout.write(`attribution: new ${g.new.length}${g.new.length ? ': ' + g.new.join(' ') : ''}\n`);
        process.stdout.write(`attribution: unattributed ${g.unattributed.length}${g.unattributed.length ? ': ' + g.unattributed.join(' ') : ''}\n`);
        const budgetStop = ran.code === 3 || (ran.budgetDoc != null && ran.budgetDoc.skipped_for_budget.length > 0);
        attrCode = g.new.length > 0 || g.unattributed.length > 0 || ran.emptyFail || ran.unverifiedCount ? 1 : (budgetStop ? 3 : 0);
      }
      if (a.json && ran.budgetDoc) process.stdout.write(JSON.stringify(ran.budgetDoc, null, 2) + '\n');
      if (a.record) {
        try {
          const headSha = fullRef(root, headRef);
          const baseSha = fullRef(root, baseRef);
          const file = recordPathFor(root, a.recordPath, headSha);
          writeRecord(file, { schema: 1, head: headSha, base: baseSha, mode: doc.mode, suites: ran.results, ...(ran.budgetDoc || {}) });
          process.stdout.write(`record: ${file}\n`);
        } catch (e) {
          process.stderr.write(`affected-suites: record write failed: ${e.message}\n`);
          return 2;
        }
      }
      if (ran.slowest) process.stdout.write(ran.slowest);
      let code = attrCode != null ? attrCode : ran.code;
      if (a.fast) {
        const budget = a.fastBudget == null ? 300 : a.fastBudget;
        process.stdout.write(`fast-gate: wall ${fastWall}s\n`);
        const slow5 = ran.results.slice().sort((x, y) => y.seconds - x.seconds || (x.path < y.path ? -1 : 1)).slice(0, 5);
        for (const r of slow5) process.stdout.write(`fast-gate: slowest ${r.path} ${r.seconds}s\n`);
        if (fastWall > budget) {
          process.stdout.write(`fast-gate: FAIL wall ${fastWall}s over budget ${budget}s\n`);
          if (code === 0) code = 5;
        }
      }
      return code;
    }
    if (a.explain && doc.mode === 'selective') {
      if (!tree) tree = gitTree(root, doc.head || 'HEAD');
      const selection = select(doc.changed, tree, maxWeak);
      for (const suite of doc.suites) for (const file of doc.changed) {
        const reasons = reasonsFor(suite, file, selection);
        if (reasons.length) process.stdout.write(`${suite}: ${file}: ${reasons.join(', ')}\n`);
      }
      for (const p of pruned) {
        process.stdout.write(`pruned: ${p.suite} (cache traced, ${p.files.join(', ')} not executed)\n`);
      }
      return 0;
    }
    if (a.json) {
      let selection = null;
      if (doc.mode === 'selective' && (doc.changed || []).length) {
        if (doc.selection && maxWeak === DEFAULT_MAX_WEAK) selection = doc.selection;
        else {
          if (!tree) tree = (a.useFiles || !doc.head) ? diskTree(root) : gitTree(root, doc.head);
          selection = select(doc.changed, tree, maxWeak);
        }
      }
      doc.contrib = contribFor(doc.changed || [], doc.suites, selection);
    }
    const extra = doc.extra_runners.map((x) => x + '\n').join('');
    const full = doc.mode === 'full';
    process.stdout.write(a.json ? JSON.stringify(doc, null, 2) + '\n' : (full ? 'FULL\n' : doc.suites.join('\n') + (doc.suites.length ? '\n' : '')) + extra);
    return 0;
  } catch (e) {
    process.stderr.write(`affected-suites: ${e.message}\n`);
    return 2;
  }
}

module.exports = { mentionsOutsideRequires, reasonsFor, ancestorsSafe, extraRunners, select, mentions, buildGraph, isSuite, isProse, entryCommand, computeDoc, FULL_TRIGGERS, gitTree, diskTree };
if (require.main === module) main(process.argv.slice(2)).then((c) => { process.exitCode = c; });
