#!/usr/bin/env bash
# RED at 895b778d3: extra hooks/lib file made --check exit 1 with no "drift:" line; removing a missing brief-head.js left --check exit 0 (sandbox lib file is payload.txt). 133 passed, 3 failed.
# RED at f52f04b9256a4403b90dc4aba306c0871d335cc3: FAIL requiring mirrored session-start.js succeeds (expected 0, got 1); Cannot find module '../../../hooks/lib/brief-header-template.js'
# RED at 0dd55318e: scratch copy of sync-codex-plugin-skills.sh with LC_ALL=C removed from both comm calls, GNU comm shim, LC_ALL=en_US.utf8: FAIL UTF-8 --check has no extra drift line for brief-header-template.js: unexpected 'brief-header-template.js' in output; FAIL UTF-8 --check does not warn that comm input is unsorted: unexpected 'not in sorted order' in output. 139 passed, 2 failed.
. "$(dirname "$0")/lib.sh"
# A linked plan doc is packaged at the path it has in this repo: the registry archive dir (docs/ at bootstrap, project/ from P1).
export CODEX_LINKED_DOC="$(layout_path plans_archive_dir)/2026/06/2026-06-26-trust-tiered-review-policy.md"

PLUGIN_DIR="$REPO_ROOT/platforms/codex/plugin"
MARKETPLACE_ROOT="$REPO_ROOT/platforms/codex"
MARKETPLACE="$MARKETPLACE_ROOT/.agents/plugins/marketplace.json"

MIRROR_SESSION_START="$(cd "$REPO_ROOT" && node -e "require('./platforms/codex/plugin/src/hooks/handlers/session-start.js'); process.stdout.write('mirrored_session_start_ok')" 2>&1)"
MIRROR_SESSION_START_EXIT=$?
assert_eq "$MIRROR_SESSION_START_EXIT" "0" "requiring mirrored session-start.js succeeds"
assert_eq "$MIRROR_SESSION_START" "mirrored_session_start_ok" "mirrored session-start.js loads brief-header-template"

assert_file_exists "$PLUGIN_DIR/.codex-plugin/plugin.json" "Codex plugin manifest exists"
assert_file_exists "$MARKETPLACE" "Codex local marketplace exists"
assert_file_exists "$PLUGIN_DIR/skills" "Codex plugin generated skills copy exists"

DIFF_OUT="$(node - "$REPO_ROOT/skills" "$PLUGIN_DIR/skills" \
  "$REPO_ROOT/platforms/codex/skill-adapters/lifecycle.md" <<'NODE'
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');

const [sourceRoot, copyRoot, adapterPath] = process.argv.slice(2);
const failures = [];
const projected = new Set(['dev-flow', 'ceo-agent', 'l3', 'l4', 'l5', 'l6', 'finish-flow']);
const marker = 'AUTOPILOT_CODEX_LIFECYCLE_ADAPTER_V1';
const adapter = fs.readFileSync(adapterPath, 'utf8');
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

function listFiles(root, dir = '') {
  const absolute = path.join(root, dir);
  const entries = fs.readdirSync(absolute, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const relative = path.join(dir, entry.name);
    const full = path.join(root, relative);
    const stat = fs.statSync(full);
    if (stat.isDirectory()) {
      files.push(...listFiles(root, relative));
    } else if (stat.isFile()) {
      files.push(relative);
    }
  }
  return files.sort();
}

// BL-0383: skills/CLAUDE.md and skills/AGENTS.md are directory entry docs, left out of the package.
const sourceFiles = listFiles(sourceRoot).filter((f) => f !== 'CLAUDE.md' && f !== 'AGENTS.md');
const copyFiles = listFiles(copyRoot);
const sourceSet = new Set(sourceFiles);
const copySet = new Set(copyFiles);

for (const file of sourceFiles) {
  if (!copySet.has(file)) failures.push(`missing ${file}`);
}
for (const file of copyFiles) {
  if (!sourceSet.has(file)) failures.push(`extra ${file}`);
}
for (const file of sourceFiles) {
  if (!copySet.has(file)) continue;
  const source = fs.readFileSync(path.join(sourceRoot, file), 'utf8');
  const copy = fs.readFileSync(path.join(copyRoot, file), 'utf8');
  const skill = file.split(path.sep)[0];
  if (projected.has(skill) && file === path.join(skill, 'SKILL.md')) {
    const close = source.indexOf('\n---\n', 4);
    if (!source.startsWith('---\n') || close === -1) {
      failures.push(`frontmatter ${file}`);
      continue;
    }
    const split = close + '\n---\n'.length;
    const expected = `${source.slice(0, split)}\n${adapter}${source.slice(split)}`;
    if (copy !== expected) failures.push(`projection ${file}`);
    if ((copy.match(new RegExp(marker, 'gu')) || []).length !== 1) {
      failures.push(`marker ${file}`);
    }
    const adapterStart = copy.indexOf(`<!-- ${marker} -->`);
    const tailStart = adapterStart + adapter.length;
    if (sha256(copy.slice(adapterStart, tailStart)) !== sha256(adapter)) {
      failures.push(`adapter digest ${file}`);
    }
    if (sha256(copy.slice(tailStart)) !== sha256(source.slice(split))) {
      failures.push(`canonical tail digest ${file}`);
    }
  } else if (copy !== source) {
    failures.push(`content ${file}`);
  }
}

if (failures.length > 0) {
  console.log(failures.join('\n'));
  process.exit(1);
}
console.log('skills_projection_in_sync');
NODE
)"
EXIT=$?
assert_eq "$EXIT" "0" "Codex plugin generated skills copy drift check exits 0"
assert_eq "$DIFF_OUT" "skills_projection_in_sync" "Codex plugin lifecycle projections preserve exact adapter and canonical tails"

SUPPORT_DIFF_OUT="$(node - "$REPO_ROOT" "$PLUGIN_DIR" <<'NODE'
const fs = require('fs');
const path = require('path');

const [root, pluginDir] = process.argv.slice(2);
const failures = [];

function listFiles(rootDir, dir = '') {
  const absolute = path.join(rootDir, dir);
  const entries = fs.readdirSync(absolute, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const relative = path.join(dir, entry.name);
    const full = path.join(rootDir, relative);
    const stat = fs.statSync(full);
    if (stat.isDirectory()) {
      files.push(...listFiles(rootDir, relative));
    } else if (stat.isFile()) {
      files.push(relative);
    }
  }
  return files.sort();
}

function compareTree(rel) {
  const sourceRoot = path.join(root, rel);
  const copyRoot = path.join(pluginDir, rel);
  const sourceFiles = listFiles(sourceRoot);
  const copyFiles = listFiles(copyRoot);
  const sourceSet = new Set(sourceFiles);
  const copySet = new Set(copyFiles);

  // Mirror sync-codex-plugin-skills.sh SCRIPT_EXCLUDES: the Codex payload
  // deliberately omits the OpenCode installer scripts.
  // BL-0383: the directory entry docs (CLAUDE.md, AGENTS.md) are left out of scripts/ and references/.
  // tests/ is a SCRIPT_EXCLUDES directory entry: the whole dir stays out of the package.
  const scriptExcludes = new Set(['install-opencode.sh', 'sync-opencode-plugin.sh', 'CLAUDE.md', 'AGENTS.md', 'tests',
    // Claude-only tools the sync leaves out (SCRIPT_EXCLUDES in sync-codex-plugin-skills.sh, 1c86d4f10); matched by basename.
    'ansi-to-html-grid.js', 'pm-auto-handoff.js', 'ticket-claude-usage.js', 'wasted-turns-report.js', 'wasted-turns-classify.js',
    'hook-member-stats.js', 'seat-closeout-counts.js', 'gate-block-stats.js', 'usage-week-collect.js', 'usage-week-export.sh', 'usage-week-report.js']);
  // tests are not shipped in the package; PM 01M7XRRV
  const shippedTest = (file) => /\.test\.(js|sh|mjs)$/.test(file);
  const excluded = (file) => (
    (rel === 'scripts' && (scriptExcludes.has(file.split('/')[0]) || scriptExcludes.has(path.basename(file)) || shippedTest(file)))
    || (rel === 'references' && (file === 'CLAUDE.md' || file === 'AGENTS.md'))
    || (rel === 'profiles' && file.startsWith('baselines/'))
  );

  for (const file of sourceFiles) {
    if (excluded(file)) continue;
    if (!copySet.has(file)) failures.push(`missing ${rel}/${file}`);
  }
  for (const file of copyFiles) {
    if (excluded(file)) continue;
    if (!sourceSet.has(file)) failures.push(`extra ${rel}/${file}`);
  }
  for (const file of sourceFiles) {
    if (excluded(file) || !copySet.has(file)) continue;
    const source = fs.readFileSync(path.join(sourceRoot, file));
    const copy = fs.readFileSync(path.join(copyRoot, file));
    if (!source.equals(copy)) failures.push(`content ${rel}/${file}`);
  }
}

function compareFile(rel) {
  const sourcePath = path.join(root, rel);
  const copyPath = path.join(pluginDir, rel);
  if (!fs.existsSync(copyPath)) {
    failures.push(`missing ${rel}`);
    return;
  }
  const source = fs.readFileSync(sourcePath);
  const copy = fs.readFileSync(copyPath);
  if (!source.equals(copy)) failures.push(`content ${rel}`);
}

for (const rel of [
  'bin',
  'src',
  'profiles',
  'schemas',
  'evals/clean',
  'evals/known-bad',
  'hooks/_shared',
  'hooks/lib',
  'references',
  'scripts',
  'project-config-template',
]) {
  compareTree(rel);
}
for (const rel of [
  'scripts/native-msg-outbox.js',
  'evals/capability-evidence-corpus.json',
  'evals/owner-capability-evidence-corpus.json',
  'evals/owner-eval-generator.js',
  'evals/reviewer-eval-generator.js',
  'evals/brain-eval-generator.js',
  'evals/brain-eval-grader.js',
  'evals/brain-campaign-state.js',
  'evals/brain-capability-evidence-corpus.json',
  'evals/va-eval-generator.js',
  'evals/va-eval-grader.js',
  'evals/va-capability-evidence-corpus.json',
  'project/plans/_archive/2026/06/2026-06-04-distill-consolidate.md',
  'project/plans/_archive/2026/06/2026-06-22-ceo-fleet-autonomy.md',
  'project/plans/_archive/2026/06/2026-06-26-trust-tiered-review-policy.md',
  'docs/projects/_archive/2026/08/2026-08-04-platform-capability-trigger-activation/evidence/platform-capabilities.json',
  'project/projects/_archive/2026/07/2026-07-26-capability-adaptive-profiles/p0-context-baseline.json',
  'project/projects/_archive/2026/06/2026-06-26-test-integrity-l1/design-spec.md',
]) {
  compareFile(rel);
}
for (const [sourceRel, destinationRel] of [
  ['platforms/codex/hooks/hooks.json', 'hooks/hooks.json'],
  ['platforms/codex/hooks/pre-effect.js', 'hooks/pre-effect.js'],
  ['platforms/codex/hooks/post-compact.js', 'hooks/post-compact.js'],
  ['hooks/orchestrator-edit-gate-lib.js', 'hooks/orchestrator-edit-gate-lib.js'],
  ['hooks/dirty-protected-paths.js', 'hooks/dirty-protected-paths.js'],
  ['hooks/live-session-lib.js', 'hooks/live-session-lib.js'],
  ['hooks/permission-block-lib.js', 'hooks/permission-block-lib.js'],
  ['hooks/ask-decision.js', 'hooks/ask-decision.js'],
  ['hooks/owner-question-guard.js', 'hooks/owner-question-guard.js'],
  ['hooks/askpm-log.js', 'hooks/askpm-log.js'],
  ['hooks/native-msg-record.js', 'hooks/native-msg-record.js'],
  ['hooks/native-msg-flush.js', 'hooks/native-msg-flush.js'],
  ['hooks/pm-own-fault-gate.js', 'hooks/pm-own-fault-gate.js'],
  ['hooks/redo-on-reject.js', 'hooks/redo-on-reject.js'],
  ['hooks/stop-aggregator-lib.js', 'hooks/stop-aggregator-lib.js'],
  ['hooks/lane-rule-landing-guard.js', 'hooks/lane-rule-landing-guard.js'],
  ['hooks/transcript-reader-lib.js', 'hooks/transcript-reader-lib.js'],
  ['hooks/state-checkpoint-lib.js', 'hooks/state-checkpoint-lib.js'],
  ['hooks/subagent-fleet-task.js', 'hooks/subagent-fleet-task.js'],
  ['hooks/subagent-budget.js', 'hooks/subagent-budget.js'],
  ['hooks/cost-tracker-lib.js', 'hooks/cost-tracker-lib.js'],
  ['hooks/subagent-refill.js', 'hooks/subagent-refill.js'],
  ['hooks/context-budget-lib.js', 'hooks/context-budget-lib.js'],
  ['platforms/codex/skill-adapters/lifecycle.md', 'skill-adapters/lifecycle.md'],
]) {
  const sourcePath = path.join(root, sourceRel);
  const copyPath = path.join(pluginDir, destinationRel);
  if (!fs.existsSync(sourcePath)) failures.push(`missing canonical ${sourceRel}`);
  if (!fs.existsSync(copyPath)) failures.push(`missing ${destinationRel}`);
  if (fs.existsSync(sourcePath) && fs.existsSync(copyPath)
      && !fs.readFileSync(sourcePath).equals(fs.readFileSync(copyPath))) {
    failures.push(`content ${destinationRel}`);
  }
}
const hookSource = path.join(root, 'hooks', 'hooks.json');
const hookBaseline = path.join(pluginDir, 'profiles', 'baselines', 'claude-hooks.json');
if (!fs.existsSync(hookBaseline)) {
  failures.push('missing profiles/baselines/claude-hooks.json');
} else {
  // The baseline is hooks/hooks.json minus the Claude-only top-level `modules` key (P1d).
  const src = fs.readFileSync(hookSource, 'utf8');
  const parsed = JSON.parse(src);
  const expected = Object.prototype.hasOwnProperty.call(parsed, 'modules')
    ? (delete parsed.modules, JSON.stringify(parsed, null, 2) + '\n') : src;
  if (expected !== fs.readFileSync(hookBaseline, 'utf8')) {
    failures.push('content profiles/baselines/claude-hooks.json');
  }
}
const hookEntries = fs.existsSync(path.join(pluginDir, 'hooks'))
  ? fs.readdirSync(path.join(pluginDir, 'hooks')).sort() : [];
if (JSON.stringify(hookEntries) !== JSON.stringify([
  '_shared', 'ask-decision.js', 'askpm-log.js', 'context-budget-lib.js', 'cost-tracker-lib.js', 'dirty-protected-paths.js', 'gates-nongate.txt', 'gates-registry.tsv', 'hooks.json', 'lane-rule-landing-guard.js', 'lib', 'live-session-lib.js', 'native-msg-flush.js', 'native-msg-record.js', 'orchestrator-edit-gate-lib.js',
  'owner-question-guard.js', 'permission-block-lib.js', 'pm-own-fault-gate.js', 'post-compact.js', 'pre-effect.js', 'redo-on-reject.js',
  'state-checkpoint-lib.js', 'stop-aggregator-lib.js', 'subagent-budget.js', 'subagent-fleet-task.js', 'subagent-refill.js', 'transcript-reader-lib.js',
])) {
  failures.push(`hooks entries ${hookEntries.join(',')}`);
}

if (failures.length > 0) {
  console.log(failures.join('\n'));
  process.exit(1);
}
console.log('support_payload_in_sync');
NODE
)"
EXIT=$?
assert_eq "$EXIT" "0" "Codex plugin support payload drift check exits 0"
assert_eq "$SUPPORT_DIFF_OUT" "support_payload_in_sync" "Codex plugin support payload has no file drift"

# Negative control for the scripts mirror: *.test.* is source-only.
# Red while the mirror still contains them; green after sync excludes them.
MIRROR_TEST_HITS="$(find "$PLUGIN_DIR/scripts" -type f \( -name '*.test.js' -o -name '*.test.sh' -o -name '*.test.mjs' \) | wc -l | tr -d ' ')"
assert_eq "$MIRROR_TEST_HITS" "0" "codex scripts mirror ships no *.test.* files after sync"

OUT="$(bash "$REPO_ROOT/scripts/sync-codex-plugin-skills.sh" --check 2>&1)"; EXIT=$?
assert_eq "$EXIT" "0" "sync-codex-plugin-skills --check exits 0 on clean payload"
assert_contains "$OUT" "Codex plugin payload in sync" "sync-codex-plugin-skills --check reports clean payload"

# D6 mirror parity, made concrete: the schema<->shell enum reconciliation AND the
# properties/x-field-order/required three-way equality run FROM INSIDE the
# generated package, against its own mirrored schema/shell — not just diffed
# byte-for-byte against canonical above. A drift here would mean the mirror's
# check-contract-schema.js and its mirrored schema/shell disagree with each
# other even while every file is byte-identical to canonical individually
# (e.g. a partial hand-edit inside the package only).
MIRROR_CONTRACT_OUT="$(node "$PLUGIN_DIR/scripts/check-contract-schema.js" 2>&1)"; EXIT=$?
assert_eq "$EXIT" "0" "Codex plugin mirrored check-contract-schema.js exits 0 from inside the generated package"
assert_contains "$MIRROR_CONTRACT_OUT" "contract-schema-ok" "Codex plugin mirrored contract-schema gate reports ok"
assert_contains "$MIRROR_CONTRACT_OUT" "three-way equality" "Codex plugin mirrored contract-schema gate runs the three-way equality check"

PROFILE_CATALOG_OUT="$(node "$PLUGIN_DIR/scripts/build-profile-payload.js" catalog \
  --check --repo "$PLUGIN_DIR" 2>&1)"; EXIT=$?
assert_eq "$EXIT" "0" "Codex package validates its profile catalog from its own root"
assert_contains "$PROFILE_CATALOG_OUT" '"canonical_rules": 625' \
  "Codex package includes the immutable baseline needed by profile validation"

STANDALONE_PLUGIN="$TEST_TMP/standalone-codex-plugin"
cp -R "$PLUGIN_DIR" "$STANDALONE_PLUGIN"
STANDALONE_CATALOG_OUT="$(GIT_CEILING_DIRECTORIES="$TEST_TMP" \
  node "$STANDALONE_PLUGIN/scripts/build-profile-payload.js" catalog \
  --check --repo "$STANDALONE_PLUGIN" 2>&1)"; EXIT=$?
assert_eq "$EXIT" "0" "standalone Codex package validates without parent Git discovery"
assert_contains "$STANDALONE_CATALOG_OUT" '"canonical_rules": 625' \
  "standalone catalog uses packaged immutable baseline snapshots"
STANDALONE_BUILD_OUT="$(GIT_CEILING_DIRECTORIES="$TEST_TMP" \
  node "$STANDALONE_PLUGIN/scripts/build-profile-payload.js" build \
  --profile guided --out "$TEST_TMP/standalone-guided-bundle" \
  --repo "$STANDALONE_PLUGIN" 2>&1)"; EXIT=$?
assert_eq "$EXIT" "0" "standalone Codex package builds a guided payload"
assert_contains "$STANDALONE_BUILD_OUT" '"effective_profile": "guided"' \
  "standalone payload build resolves the packaged hook manifest"
STANDALONE_CORPUS_OUT="$(GIT_CEILING_DIRECTORIES="$TEST_TMP" \
  node - "$STANDALONE_PLUGIN" <<'NODE'
const path = require('path');
const [root] = process.argv.slice(2);
const { verifyEvaluationCorpus } = require(path.join(root, 'src', 'engine'));
const result = verifyEvaluationCorpus({
  root,
  manifest_path: path.join(root, 'evals', 'capability-evidence-corpus.json'),
  mutation_control: true,
});
process.stdout.write(JSON.stringify(result));
NODE
)"; EXIT=$?
assert_eq "$EXIT" "0" "standalone Codex package verifies its pinned qualification corpus"
assert_contains "$STANDALONE_CORPUS_OUT" '"expected_original_verdict":"fail"' \
  "standalone Codex package pins the original defect verdict"
assert_contains "$STANDALONE_CORPUS_OUT" '"expected_mutated_verdict":"pass"' \
  "standalone Codex package includes a fail-to-pass defect reversal control"
# engine-qualify.js hardcodes /usr/bin/bwrap for its reviewer sandbox; on a host where bwrap
# cannot start a namespace (kernel.apparmor_restrict_unprivileged_userns=1) the isolation probe
# fails closed and the qualifier exits 2 at the precondition before any case runs. That is a host
# restriction, not a wrong package state, so these two assertions SKIP on that sysctl only —
# same guard shape as nonclaude-home-deny.test.sh / campaign-dispatch-projection.test.sh. On a
# bwrap-capable host the assertions run unchanged.
# Skip only on the named host restriction (sysctl reads 1); any other bwrap failure stays red.
if [[ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null)" == "1" ]] \
  && ! bwrap --die-with-parent --unshare-pid --ro-bind /usr /usr --symlink usr/bin /bin \
    --symlink usr/lib /lib --symlink usr/lib64 /lib64 --proc /proc --dev /dev /bin/true >/dev/null 2>&1; then
  echo "SKIP [codex-plugin-package] bwrap cannot create a namespace on this host (standalone qualifier precondition)"
else
  STANDALONE_QUALIFY_OUT="$(AUTOPILOT_QUALIFY_NOW="2026-07-26T00:00:00.000Z" \
    ENGINE_CAPABILITY_DIR="$TEST_TMP/standalone-capability" \
    node "$STANDALONE_PLUGIN/scripts/engine-qualify.js" reviewer \
    --engine standalone-review --model standalone-review-exact \
    --model-version 2026-07-26 --runner standalone-runner --runner-version 1.0.0 \
    --family test --harness-version standalone-harness-v1 --effort high \
    --prompt-config-hash aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa \
    --semantic-fingerprint bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb \
    --containment-fingerprint cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc \
    --task-class code_review --domain repository --language en --tool diff_read \
    --panel-cmd "/usr/bin/printf '%s\\n' '{\"verdict\":\"pass\",\"findings\":[]}'" \
    2>&1)"; EXIT=$?
  assert_eq "$EXIT" "1" \
    "standalone Codex qualifier executes generated cases and rejects an all-pass panel"
  assert_contains "$STANDALONE_QUALIFY_OUT" '"evaluation_passed":false' \
    "standalone Codex qualifier preserves the strict panel protocol"
fi

# The codex-payload change-scope triggers moved from a bespoke CODEX_PAYLOAD_TRIGGER_RE
# in .githooks/pre-commit into the sync-codex-plugin-skills row of scripts/sync-manifest.json
# (consumed by scripts/sync-all.sh, which pre-commit delegates to). The invariant is
# unchanged: every doc the generator copies must be covered by that ritual's triggers, so
# editing one still fires the mirror check. Assert it at the new location.
MANIFEST_TRIGGER_OUT="$(node - "$REPO_ROOT/scripts/sync-manifest.json" <<'NODE'
const fs = require('fs');
const [manifestPath] = process.argv.slice(2);
const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const row = (m.rituals || []).find((r) => r.id === 'sync-codex-plugin-skills');
if (!row) { console.log('missing sync-codex-plugin-skills ritual'); process.exit(1); }
const triggers = row.trigger || [];
// same match semantics as scripts/sync-all.sh: entry ending '/' = dir prefix,
// entry starting '*' = suffix, else exact path.
const covers = (f) => triggers.some((e) =>
  e.endsWith('/') ? f.startsWith(e) : e.startsWith('*') ? f.endsWith(e.slice(1)) : f === e);
const docFiles = [
  'project/plans/_archive/2026/06/2026-06-04-distill-consolidate.md',
  'project/plans/_archive/2026/06/2026-06-22-ceo-fleet-autonomy.md',
  'project/plans/_archive/2026/06/2026-06-26-trust-tiered-review-policy.md',
  'project/projects/_archive/2026/07/2026-07-26-capability-adaptive-profiles/p0-context-baseline.json',
  'project/projects/_archive/2026/06/2026-06-26-test-integrity-l1/design-spec.md',
];
const misses = docFiles.filter((rel) => !covers(rel));
if (misses.length > 0) { console.log(misses.join('\n')); process.exit(1); }
console.log('manifest_codex_doc_triggers_in_sync');
NODE
)"
EXIT=$?
assert_eq "$EXIT" "0" "Codex payload docs trigger manifest mirror check"
assert_eq "$MANIFEST_TRIGGER_OUT" "manifest_codex_doc_triggers_in_sync" "Codex payload doc triggers cover generator docs (sync-manifest.json)"

SYNC_SANDBOX="$TEST_TMP/codex-sync-sandbox"
mkdir -p "$SYNC_SANDBOX/scripts" "$SYNC_SANDBOX/platforms/codex/plugin/.codex-plugin"
cp "$REPO_ROOT/scripts/sync-codex-plugin-skills.sh" "$SYNC_SANDBOX/scripts/sync-codex-plugin-skills.sh"
printf '%s\n' '{"description":"one production PostCompact recovery hook; no Codex-thread-bound direct-mutation enforcement is shipped","hooks":"./hooks/hooks.json","interface":{"longDescription":"one production PostCompact recovery hook; no Codex-thread-bound direct-mutation enforcement is shipped"}}' \
  > "$SYNC_SANDBOX/platforms/codex/plugin/.codex-plugin/plugin.json"
for rel in skills bin src profiles schemas evals/clean evals/known-bad hooks/_shared hooks/lib references scripts project-config-template; do
  mkdir -p "$SYNC_SANDBOX/$rel" "$SYNC_SANDBOX/platforms/codex/plugin/$rel"
  printf 'payload %s\n' "$rel" > "$SYNC_SANDBOX/$rel/payload.txt"
  cp "$SYNC_SANDBOX/$rel/payload.txt" "$SYNC_SANDBOX/platforms/codex/plugin/$rel/payload.txt"
done
mkdir -p "$SYNC_SANDBOX/evals" "$SYNC_SANDBOX/platforms/codex/plugin/evals"
# Derive the eval/support asset fixture list FROM the sync script's own
# SUPPORT_FILES array (scripts/sync-codex-plugin-skills.sh) instead of
# hand-listing it a second time here — a hand-list silently rots every time a
# new asset group (e.g. the D4 consult/discuss twelve) joins the manifest.
SUPPORT_FILES_LIST="$(node - "$REPO_ROOT/scripts/sync-codex-plugin-skills.sh" <<'NODE'
const fs = require('fs');
const src = fs.readFileSync(process.argv[2], 'utf8');
const m = src.match(/\nSUPPORT_FILES=\(\n([\s\S]*?)\n\)\n/);
if (!m) { console.error('SUPPORT_FILES array not found'); process.exit(1); }
const files = m[1]
  .split('\n')
  .map((line) => line.trim())
  .filter((line) => line && !line.startsWith('#'))
  .map((line) => {
    const mm = line.match(/^"([^"]+)"$/);
    if (!mm) { console.error(`unparsable SUPPORT_FILES entry: ${line}`); process.exit(1); }
    return mm[1];
  });
process.stdout.write(files.join('\n'));
NODE
)"
[ -n "$SUPPORT_FILES_LIST" ] || fail "SUPPORT_FILES_LIST derivation produced no assets"

seed_support_asset() {
  local rel="$1"
  mkdir -p "$SYNC_SANDBOX/$(dirname "$rel")" "$SYNC_SANDBOX/platforms/codex/plugin/$(dirname "$rel")"
  case "$rel" in
    *.json) printf '{"schema_version":1}\n' > "$SYNC_SANDBOX/$rel" ;;
    *.md) printf '# fixture\n' > "$SYNC_SANDBOX/$rel" ;;
    *) printf "'use strict';\n" > "$SYNC_SANDBOX/$rel" ;;
  esac
  cp "$SYNC_SANDBOX/$rel" "$SYNC_SANDBOX/platforms/codex/plugin/$rel"
}

while IFS= read -r support_rel; do
  [ -n "$support_rel" ] || continue
  seed_support_asset "$support_rel"
done <<< "$SUPPORT_FILES_LIST"

NEGATIVE_CONTROL_ASSET="evals/consult-eval-rubric.seal.json"
if ! grep -qxF "$NEGATIVE_CONTROL_ASSET" <<< "$SUPPORT_FILES_LIST"; then
  fail "negative control asset $NEGATIVE_CONTROL_ASSET is not in the derived SUPPORT_FILES list"
fi

mkdir -p "$SYNC_SANDBOX/skills/example" "$SYNC_SANDBOX/platforms/codex/plugin/skills/example" \
  "$SYNC_SANDBOX/platforms/codex/skill-adapters"
printf -- '---\nname: example\ndescription: sandbox skill\n---\n# Example\n' > "$SYNC_SANDBOX/skills/example/SKILL.md"
cp "$SYNC_SANDBOX/skills/example/SKILL.md" "$SYNC_SANDBOX/platforms/codex/plugin/skills/example/SKILL.md"
cp "$REPO_ROOT/platforms/codex/skill-adapters/lifecycle.md" \
  "$SYNC_SANDBOX/platforms/codex/skill-adapters/lifecycle.md"
for skill in dev-flow ceo-agent l3 l4 l5 l6 finish-flow; do
  mkdir -p "$SYNC_SANDBOX/skills/$skill"
  printf -- '---\nname: %s\ndescription: sandbox projected skill\n---\n# %s\n' \
    "$skill" "$skill" > "$SYNC_SANDBOX/skills/$skill/SKILL.md"
done
cp "$SYNC_SANDBOX/scripts/sync-codex-plugin-skills.sh" "$SYNC_SANDBOX/platforms/codex/plugin/scripts/sync-codex-plugin-skills.sh"
printf "'use strict';\n" > "$SYNC_SANDBOX/scripts/native-msg-outbox.js"
cp "$SYNC_SANDBOX/scripts/native-msg-outbox.js" "$SYNC_SANDBOX/platforms/codex/plugin/scripts/native-msg-outbox.js"
for rel in \
  project/plans/_archive/2026/06/2026-06-04-distill-consolidate.md \
  project/plans/_archive/2026/06/2026-06-22-ceo-fleet-autonomy.md \
  project/plans/_archive/2026/06/2026-06-26-trust-tiered-review-policy.md \
  docs/projects/_archive/2026/08/2026-08-04-platform-capability-trigger-activation/evidence/platform-capabilities.json \
  project/projects/_archive/2026/07/2026-07-26-capability-adaptive-profiles/p0-context-baseline.json \
  project/projects/_archive/2026/06/2026-06-26-test-integrity-l1/design-spec.md \
  docs/examples/lane-launch.autopilot--claude.config.json
do
  mkdir -p "$SYNC_SANDBOX/$(dirname "$rel")" "$SYNC_SANDBOX/platforms/codex/plugin/$(dirname "$rel")"
  printf 'doc %s\n' "$rel" > "$SYNC_SANDBOX/$rel"
  cp "$SYNC_SANDBOX/$rel" "$SYNC_SANDBOX/platforms/codex/plugin/$rel"
done
printf '{"hooks":{}}\n' > "$SYNC_SANDBOX/hooks/hooks.json"
mkdir -p "$SYNC_SANDBOX/platforms/codex/hooks"
printf '{"hooks":{"PostCompact":[]}}\n' > "$SYNC_SANDBOX/platforms/codex/hooks/hooks.json"
printf "'use strict';\n" > "$SYNC_SANDBOX/platforms/codex/hooks/pre-effect.js"
printf "'use strict';\n" > "$SYNC_SANDBOX/platforms/codex/hooks/post-compact.js"
printf "'use strict';\n" > "$SYNC_SANDBOX/hooks/orchestrator-edit-gate-lib.js"
printf "'use strict';\n" > "$SYNC_SANDBOX/hooks/dirty-protected-paths.js"
for hook_lib in transcript-reader-lib.js state-checkpoint-lib.js live-session-lib.js permission-block-lib.js ask-decision.js owner-question-guard.js askpm-log.js native-msg-record.js native-msg-flush.js pm-own-fault-gate.js stop-aggregator-lib.js lane-rule-landing-guard.js redo-on-reject.js subagent-fleet-task.js subagent-budget.js cost-tracker-lib.js subagent-refill.js context-budget-lib.js gates-registry.tsv gates-nongate.txt; do
  printf "'use strict';\n" > "$SYNC_SANDBOX/hooks/$hook_lib"
  cp "$SYNC_SANDBOX/hooks/$hook_lib" "$SYNC_SANDBOX/platforms/codex/plugin/hooks/$hook_lib"
done
mkdir -p "$SYNC_SANDBOX/platforms/codex/plugin/profiles/baselines"
cp "$SYNC_SANDBOX/hooks/hooks.json" \
  "$SYNC_SANDBOX/platforms/codex/plugin/profiles/baselines/claude-hooks.json"
cp "$SYNC_SANDBOX/platforms/codex/hooks/hooks.json" \
  "$SYNC_SANDBOX/platforms/codex/plugin/hooks/hooks.json"
cp "$SYNC_SANDBOX/platforms/codex/hooks/pre-effect.js" \
  "$SYNC_SANDBOX/platforms/codex/plugin/hooks/pre-effect.js"
cp "$SYNC_SANDBOX/platforms/codex/hooks/post-compact.js" \
  "$SYNC_SANDBOX/platforms/codex/plugin/hooks/post-compact.js"
cp "$SYNC_SANDBOX/hooks/orchestrator-edit-gate-lib.js" \
  "$SYNC_SANDBOX/platforms/codex/plugin/hooks/orchestrator-edit-gate-lib.js"
cp "$SYNC_SANDBOX/hooks/dirty-protected-paths.js" \
  "$SYNC_SANDBOX/platforms/codex/plugin/hooks/dirty-protected-paths.js"
bash "$SYNC_SANDBOX/scripts/sync-codex-plugin-skills.sh" >/dev/null

OUT="$(bash "$SYNC_SANDBOX/scripts/sync-codex-plugin-skills.sh" --check 2>&1)"; EXIT=$?
assert_eq "$EXIT" "0" "sync-codex-plugin-skills --check exits 0 in sandbox"
assert_contains "$OUT" "Codex plugin payload in sync" "sync-codex-plugin-skills --check sandbox clean report"

# Negative control: remove one manifest-listed asset (from D4's consult/discuss
# twelve) from the sandbox's GENERATED copy and confirm --check goes red
# naming exactly that asset — proves this fixture is actually manifest-driven
# rather than a second hand-list that merely happens to be long enough today.
rm "$SYNC_SANDBOX/platforms/codex/plugin/$NEGATIVE_CONTROL_ASSET"
NEGATIVE_CONTROL_OUT="$(bash "$SYNC_SANDBOX/scripts/sync-codex-plugin-skills.sh" --check 2>&1)"
NEGATIVE_CONTROL_EXIT=$?
assert_eq "$NEGATIVE_CONTROL_EXIT" "1" "sync-codex-plugin-skills --check rejects a manifest asset removed from the generated copy"
assert_contains "$NEGATIVE_CONTROL_OUT" "$NEGATIVE_CONTROL_ASSET" "sync-codex-plugin-skills --check names the missing manifest asset"
cp "$SYNC_SANDBOX/$NEGATIVE_CONTROL_ASSET" "$SYNC_SANDBOX/platforms/codex/plugin/$NEGATIVE_CONTROL_ASSET"
OUT="$(bash "$SYNC_SANDBOX/scripts/sync-codex-plugin-skills.sh" --check 2>&1)"; EXIT=$?
assert_eq "$EXIT" "0" "sync-codex-plugin-skills --check exits 0 after negative-control asset is restored"

# P1d D1: a top-level `modules` array in hooks/hooks.json is ignored by the codex hook
# baseline (stripped from the mirror, never a --check drift), and mods/ is never copied.
cp "$SYNC_SANDBOX/hooks/hooks.json" "$SYNC_SANDBOX/hooks.json.orig"
mkdir -p "$SYNC_SANDBOX/mods/live"; : > "$SYNC_SANDBOX/mods/live/register.ts"
printf '{"hooks":{},"modules":["../mods/live/register.ts"]}\n' > "$SYNC_SANDBOX/hooks/hooks.json"
OUT="$(bash "$SYNC_SANDBOX/scripts/sync-codex-plugin-skills.sh" --check 2>&1)"; EXIT=$?
assert_eq "$EXIT" "0" "codex --check ignores a modules key on the source hooks.json"
bash "$SYNC_SANDBOX/scripts/sync-codex-plugin-skills.sh" >/dev/null
assert_eq "$(grep -c modules "$SYNC_SANDBOX/platforms/codex/plugin/profiles/baselines/claude-hooks.json")" "0" \
  "codex hook baseline mirror has the modules key stripped"
assert_eq "$(find "$SYNC_SANDBOX/platforms/codex/plugin" -name mods | wc -l)" "0" "codex mirror contains no mods/"
OUT="$(bash "$SYNC_SANDBOX/scripts/sync-codex-plugin-skills.sh" --check 2>&1)"; EXIT=$?
assert_eq "$EXIT" "0" "codex --check green after syncing a source with modules"
printf '{"hooks":{"Stop":[]},"modules":["../mods/live/register.ts"]}\n' > "$SYNC_SANDBOX/hooks/hooks.json"
OUT="$(bash "$SYNC_SANDBOX/scripts/sync-codex-plugin-skills.sh" --check 2>&1)"; EXIT=$?
assert_eq "$EXIT" "1" "codex --check still flags a real classic-hooks change beside modules"
cp "$SYNC_SANDBOX/hooks.json.orig" "$SYNC_SANDBOX/hooks/hooks.json"
bash "$SYNC_SANDBOX/scripts/sync-codex-plugin-skills.sh" >/dev/null
rm -rf "$SYNC_SANDBOX/mods" "$SYNC_SANDBOX/hooks.json.orig"

rm "$SYNC_SANDBOX/platforms/codex/plugin/hooks/hooks.json" \
  "$SYNC_SANDBOX/platforms/codex/plugin/hooks/pre-effect.js" \
  "$SYNC_SANDBOX/platforms/codex/plugin/hooks/post-compact.js" \
  "$SYNC_SANDBOX/platforms/codex/plugin/hooks/orchestrator-edit-gate-lib.js"
OUT="$(bash "$SYNC_SANDBOX/scripts/sync-codex-plugin-skills.sh" --check 2>&1)"; EXIT=$?
assert_eq "$EXIT" "1" "sync-codex-plugin-skills --check rejects missing generated hook files"
assert_contains "$OUT" "hooks/hooks.json" "sync-codex-plugin-skills --check names missing generated hook manifest"
assert_contains "$OUT" "hooks/pre-effect.js" "sync-codex-plugin-skills --check names missing generated pre-effect adapter"
assert_contains "$OUT" "hooks/post-compact.js" "sync-codex-plugin-skills --check names missing generated hook adapter"
assert_contains "$OUT" "hooks/orchestrator-edit-gate-lib.js" "sync-codex-plugin-skills --check names missing shared edit-gate core"
bash "$SYNC_SANDBOX/scripts/sync-codex-plugin-skills.sh" >/dev/null
assert_eq "$(cmp -s "$SYNC_SANDBOX/platforms/codex/hooks/hooks.json" \
  "$SYNC_SANDBOX/platforms/codex/plugin/hooks/hooks.json"; echo $?)" "0" \
  "sync-codex-plugin-skills regenerates the hook manifest byte-for-byte"
assert_eq "$(cmp -s "$SYNC_SANDBOX/platforms/codex/hooks/pre-effect.js" \
  "$SYNC_SANDBOX/platforms/codex/plugin/hooks/pre-effect.js"; echo $?)" "0" \
  "sync-codex-plugin-skills regenerates the pre-effect adapter byte-for-byte"
assert_eq "$(cmp -s "$SYNC_SANDBOX/platforms/codex/hooks/post-compact.js" \
  "$SYNC_SANDBOX/platforms/codex/plugin/hooks/post-compact.js"; echo $?)" "0" \
  "sync-codex-plugin-skills regenerates the hook adapter byte-for-byte"
assert_eq "$(cmp -s "$SYNC_SANDBOX/hooks/orchestrator-edit-gate-lib.js" \
  "$SYNC_SANDBOX/platforms/codex/plugin/hooks/orchestrator-edit-gate-lib.js"; echo $?)" "0" \
  "sync-codex-plugin-skills regenerates the shared edit-gate core byte-for-byte"

printf '\nmanifest drift\n' >> "$SYNC_SANDBOX/platforms/codex/plugin/hooks/hooks.json"
OUT="$(bash "$SYNC_SANDBOX/scripts/sync-codex-plugin-skills.sh" --check 2>&1)"; EXIT=$?
assert_eq "$EXIT" "1" "sync-codex-plugin-skills --check rejects generated hook manifest drift"
assert_contains "$OUT" "hooks/hooks.json" "sync-codex-plugin-skills --check names drifted generated hook manifest"
bash "$SYNC_SANDBOX/scripts/sync-codex-plugin-skills.sh" >/dev/null
printf '\nadapter drift\n' >> "$SYNC_SANDBOX/platforms/codex/plugin/hooks/post-compact.js"
OUT="$(bash "$SYNC_SANDBOX/scripts/sync-codex-plugin-skills.sh" --check 2>&1)"; EXIT=$?
assert_eq "$EXIT" "1" "sync-codex-plugin-skills --check rejects generated hook adapter drift"
assert_contains "$OUT" "hooks/post-compact.js" "sync-codex-plugin-skills --check names drifted generated hook adapter"
bash "$SYNC_SANDBOX/scripts/sync-codex-plugin-skills.sh" >/dev/null
printf '\npre-effect drift\n' >> "$SYNC_SANDBOX/platforms/codex/plugin/hooks/pre-effect.js"
OUT="$(bash "$SYNC_SANDBOX/scripts/sync-codex-plugin-skills.sh" --check 2>&1)"; EXIT=$?
assert_eq "$EXIT" "1" "sync-codex-plugin-skills --check rejects generated pre-effect adapter drift"
assert_contains "$OUT" "hooks/pre-effect.js" "sync-codex-plugin-skills --check names drifted pre-effect adapter"
bash "$SYNC_SANDBOX/scripts/sync-codex-plugin-skills.sh" >/dev/null

printf '\ncanonical manifest change\n' >> "$SYNC_SANDBOX/platforms/codex/hooks/hooks.json"
bash "$SYNC_SANDBOX/scripts/sync-codex-plugin-skills.sh" >/dev/null
assert_eq "$(cmp -s "$SYNC_SANDBOX/platforms/codex/hooks/hooks.json" \
  "$SYNC_SANDBOX/platforms/codex/plugin/hooks/hooks.json"; echo $?)" "0" \
  "canonical hook manifest changes regenerate the package mirror"
printf '\ncanonical adapter change\n' >> "$SYNC_SANDBOX/platforms/codex/hooks/post-compact.js"
bash "$SYNC_SANDBOX/scripts/sync-codex-plugin-skills.sh" >/dev/null
assert_eq "$(cmp -s "$SYNC_SANDBOX/platforms/codex/hooks/post-compact.js" \
  "$SYNC_SANDBOX/platforms/codex/plugin/hooks/post-compact.js"; echo $?)" "0" \
  "canonical hook adapter changes regenerate the package mirror"
printf '\ncanonical pre-effect change\n' >> "$SYNC_SANDBOX/platforms/codex/hooks/pre-effect.js"
bash "$SYNC_SANDBOX/scripts/sync-codex-plugin-skills.sh" >/dev/null
assert_eq "$(cmp -s "$SYNC_SANDBOX/platforms/codex/hooks/pre-effect.js" \
  "$SYNC_SANDBOX/platforms/codex/plugin/hooks/pre-effect.js"; echo $?)" "0" \
  "canonical pre-effect changes regenerate the package mirror"

printf 'stale baseline\n' \
  > "$SYNC_SANDBOX/platforms/codex/plugin/profiles/baselines/stale.json"
OUT="$(bash "$SYNC_SANDBOX/scripts/sync-codex-plugin-skills.sh" --check 2>&1)"; EXIT=$?
assert_eq "$EXIT" "1" "sync-codex-plugin-skills --check rejects an extra baseline"
assert_contains "$OUT" "profiles/baselines/stale.json" \
  "sync-codex-plugin-skills --check names the extra baseline"
rm "$SYNC_SANDBOX/platforms/codex/plugin/profiles/baselines/stale.json"

printf 'extra lib\n' > "$SYNC_SANDBOX/platforms/codex/plugin/hooks/lib/extra-not-in-source.js"
OUT="$(bash "$SYNC_SANDBOX/scripts/sync-codex-plugin-skills.sh" --check 2>&1)"; EXIT=$?
assert_eq "$EXIT" "1" "sync-codex-plugin-skills --check rejects an extra hooks/lib file"
assert_contains "$OUT" "drift:" "sync-codex-plugin-skills --check prints drift: for an extra hooks/lib file"
rm -f "$SYNC_SANDBOX/platforms/codex/plugin/hooks/lib/extra-not-in-source.js"
rm -f "$SYNC_SANDBOX/platforms/codex/plugin/hooks/lib/payload.txt"
OUT="$(bash "$SYNC_SANDBOX/scripts/sync-codex-plugin-skills.sh" --check 2>&1)"; EXIT=$?
assert_eq "$EXIT" "1" "sync-codex-plugin-skills --check rejects a missing hooks/lib file"
assert_contains "$OUT" "drift:" "sync-codex-plugin-skills --check prints drift: for a missing hooks/lib file"
cp "$SYNC_SANDBOX/hooks/lib/payload.txt" "$SYNC_SANDBOX/platforms/codex/plugin/hooks/lib/payload.txt"

# Shim that puts GNU comm on PATH. dash executes this file itself, so the
# path is single-quoted. An embedded single quote is the four characters '\'' .
# bash printf %q is not used: on older bash it emits $'...' which dash cannot read.
write_gnu_comm_shim() {
  local dest="$1" gnu="$2" quoted
  quoted=${gnu//\'/\'\\\'\'}
  {
    printf '%s\n' '#!/bin/sh'
    printf "exec '%s' \"\$@\"\n" "$quoted"
  } > "$dest"
  chmod +x "$dest"
}

# brief-head.js vs brief-header-template.js: LC_ALL=C sort order is not the
# en_US.UTF-8 collation order. Both files live in the sandbox source and mirror
# so the only drift is the removed mirror copy of brief-head.js.
for lib_base in brief-head.js brief-header-template.js; do
  printf "'use strict';\n// %s\n" "$lib_base" > "$SYNC_SANDBOX/hooks/lib/$lib_base"
  cp "$SYNC_SANDBOX/hooks/lib/$lib_base" "$SYNC_SANDBOX/platforms/codex/plugin/hooks/lib/$lib_base"
done
test -f "$SYNC_SANDBOX/hooks/lib/brief-head.js" || fail "sandbox source hooks/lib has brief-head.js"
test -f "$SYNC_SANDBOX/hooks/lib/brief-header-template.js" || fail "sandbox source hooks/lib has brief-header-template.js"
test -f "$SYNC_SANDBOX/platforms/codex/plugin/hooks/lib/brief-head.js" || fail "sandbox mirror hooks/lib has brief-head.js"
test -f "$SYNC_SANDBOX/platforms/codex/plugin/hooks/lib/brief-header-template.js" || fail "sandbox mirror hooks/lib has brief-header-template.js"
rm -f "$SYNC_SANDBOX/platforms/codex/plugin/hooks/lib/brief-head.js"
# First locale -a line matching ^en_US.utf-?8$ (case-insensitive). Never fall
# back to C/C.utf8: those collate like byte order and hide a missing LC_ALL=C.
COMM_LOCALE="$(locale -a | grep -Ei '^en_US\.utf-?8$' | head -n 1)"
GNU_COMM=""
if [ -n "$COMM_LOCALE" ]; then
  _comm_ifs="${IFS-}"
  IFS=:
  for _comm_dir in $PATH; do
    [ -n "$_comm_dir" ] || continue
    if [ -x "$_comm_dir/comm" ] && "$_comm_dir/comm" --version 2>&1 | grep -q "GNU coreutils"; then
      GNU_COMM="$_comm_dir/comm"
      break
    fi
  done
  IFS="$_comm_ifs"
  if [ -z "$GNU_COMM" ] && [ -x /usr/bin/gnucomm ]; then
    GNU_COMM="/usr/bin/gnucomm"
  fi
fi
if [ -z "$COMM_LOCALE" ]; then
  echo "SKIP brief-head locale check: locale -a has no line matching ^en_US.utf-?8$"
elif [ -z "$GNU_COMM" ]; then
  echo "SKIP brief-head locale check: no GNU coreutils comm in PATH and /usr/bin/gnucomm is not executable"
else
  COMM_SHIM_DIR="$(mktemp -d "$TEST_TMP/comm-shim-XXXXXX")"
  write_gnu_comm_shim "$COMM_SHIM_DIR/comm" "$GNU_COMM"
  SHIM_VER="$(PATH="$COMM_SHIM_DIR:$PATH" comm --version 2>&1)"
  assert_contains "$SHIM_VER" "GNU" "locale comm shim --version contains GNU"
  OUT="$(PATH="$COMM_SHIM_DIR:$PATH" LANG="$COMM_LOCALE" LC_ALL="$COMM_LOCALE" bash "$SYNC_SANDBOX/scripts/sync-codex-plugin-skills.sh" --check 2>&1)"; EXIT=$?
  assert_eq "$EXIT" "1" "UTF-8 --check rejects brief-head.js missing from the mirror"
  assert_contains "$OUT" "brief-head.js" "UTF-8 --check names missing brief-head.js"
  assert_not_contains "$OUT" "brief-header-template.js" "UTF-8 --check has no extra drift line for brief-header-template.js"
  assert_not_contains "$OUT" "not in sorted order" "UTF-8 --check does not warn that comm input is unsorted"
fi
cp "$SYNC_SANDBOX/hooks/lib/brief-head.js" "$SYNC_SANDBOX/platforms/codex/plugin/hooks/lib/brief-head.js"

# RED at 25f202794: write_gnu_comm_shim restored to base ba068e478 printf %q; directory "comm odd'name" plus a tab makes %q emit comm\ odd\'name$'\t' and dash reports exec: comm odd'name$\t/comm: not found. FAIL dash runs the comm shim when the GNU comm path has a space, a single quote, and a tab: 'GNU' not found in output. 141 passed, 1 failed.
# dash executes the shim file, so the shebang is not what runs. A path with a
# space, a single quote, and a tab must survive that.
DASH_GNU_COMM=""
_dash_comm_ifs="${IFS-}"
IFS=:
for _dash_comm_dir in $PATH; do
  [ -n "$_dash_comm_dir" ] || continue
  if [ -x "$_dash_comm_dir/comm" ] && "$_dash_comm_dir/comm" --version 2>&1 | grep -q "GNU coreutils"; then
    DASH_GNU_COMM="$_dash_comm_dir/comm"
    break
  fi
done
IFS="$_dash_comm_ifs"
if [ -z "$DASH_GNU_COMM" ] && [ -x /usr/bin/gnucomm ]; then
  DASH_GNU_COMM="/usr/bin/gnucomm"
fi
if [ -z "$DASH_GNU_COMM" ]; then
  echo "SKIP dash comm shim: no GNU coreutils comm in PATH and /usr/bin/gnucomm is not executable"
else
  DASH_BIN="$(command -v dash || true)"
  if [ -z "$DASH_BIN" ]; then
    echo "SKIP dash comm shim: dash is not installed"
  else
    # Space, single quote, and a tab. bash 5.3 printf %q still emits $'...' for the tab.
    DASH_ODD="$TEST_TMP/comm odd'name"$'\t'
    mkdir -p "$DASH_ODD"
    ln -s "$DASH_GNU_COMM" "$DASH_ODD/comm"
    DASH_SHIM_DIR="$(mktemp -d "$TEST_TMP/comm-shim-dash-XXXXXX")"
    write_gnu_comm_shim "$DASH_SHIM_DIR/comm" "$DASH_ODD/comm"
    DASH_VER="$("$DASH_BIN" "$DASH_SHIM_DIR/comm" --version 2>&1)" || true
    assert_contains "$DASH_VER" "GNU" "dash runs the comm shim when the GNU comm path has a space, a single quote, and a tab"
  fi
fi

printf 'stale hook\n' > "$SYNC_SANDBOX/platforms/codex/plugin/hooks/stale.js"
OUT="$(bash "$SYNC_SANDBOX/scripts/sync-codex-plugin-skills.sh" --check 2>&1)"; EXIT=$?
assert_eq "$EXIT" "1" "sync-codex-plugin-skills --check rejects an extra Codex hook payload"
assert_contains "$OUT" "hooks/stale.js" \
  "sync-codex-plugin-skills --check names the extra Codex hook payload"
bash "$SYNC_SANDBOX/scripts/sync-codex-plugin-skills.sh" >/dev/null
assert_file_absent "$SYNC_SANDBOX/platforms/codex/plugin/hooks/stale.js" \
  "sync-codex-plugin-skills removes stale Codex hook payloads"
OUT="$(bash "$SYNC_SANDBOX/scripts/sync-codex-plugin-skills.sh" --check 2>&1)"; EXIT=$?
assert_eq "$EXIT" "0" "sync-codex-plugin-skills restores exact generated package parity"

rm "$SYNC_SANDBOX/platforms/codex/plugin/evals/reviewer-eval-generator.js"
OUT="$(bash "$SYNC_SANDBOX/scripts/sync-codex-plugin-skills.sh" --check 2>&1)"; EXIT=$?
assert_eq "$EXIT" "1" "sync-codex-plugin-skills --check rejects a missing generator mirror"
assert_contains "$OUT" "evals/reviewer-eval-generator.js" \
  "sync-codex-plugin-skills --check names the missing generator"
cp "$SYNC_SANDBOX/evals/reviewer-eval-generator.js" \
  "$SYNC_SANDBOX/platforms/codex/plugin/evals/reviewer-eval-generator.js"
printf '// drift\n' >> "$SYNC_SANDBOX/evals/reviewer-eval-generator.js"
OUT="$(bash "$SYNC_SANDBOX/scripts/sync-codex-plugin-skills.sh" --check 2>&1)"; EXIT=$?
assert_eq "$EXIT" "1" "sync-codex-plugin-skills --check rejects generator source drift"
assert_contains "$OUT" "evals/reviewer-eval-generator.js" \
  "sync-codex-plugin-skills --check names the drifted generator"
cp "$SYNC_SANDBOX/platforms/codex/plugin/evals/reviewer-eval-generator.js" \
  "$SYNC_SANDBOX/evals/reviewer-eval-generator.js"

printf 'drift\n' >> "$SYNC_SANDBOX/skills/example/SKILL.md"
OUT="$(bash "$SYNC_SANDBOX/scripts/sync-codex-plugin-skills.sh" --check 2>&1)"; EXIT=$?
assert_eq "$EXIT" "1" "sync-codex-plugin-skills --check exits 1 on source drift"
assert_contains "$OUT" "skills/example/SKILL.md" "sync-codex-plugin-skills --check names drifted path"

cp "$SYNC_SANDBOX/platforms/codex/plugin/skills/example/SKILL.md" \
  "$SYNC_SANDBOX/skills/example/SKILL.md"
printf 'script drift\n' >> "$SYNC_SANDBOX/scripts/payload.txt"
OUT="$(bash "$SYNC_SANDBOX/scripts/sync-codex-plugin-skills.sh" --check 2>&1)"; EXIT=$?
assert_eq "$EXIT" "1" "sync-codex-plugin-skills --check preserves script diff failure"
assert_contains "$OUT" "scripts/payload.txt" \
  "sync-codex-plugin-skills --check names a drifted script"

LINK_CHECK_OUT="$(node - "$PLUGIN_DIR/skills" <<'NODE'
const fs = require('fs');
const path = require('path');

const [root] = process.argv.slice(2);
const fileExt = /\.[A-Za-z0-9]{1,8}$/;
const ghRel = /(^|\/)(commit|commits|issues|pull|releases|blob|tree|compare|wiki)(\/|$)/;
const failures = [];

function listMarkdown(dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listMarkdown(full));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      files.push(full);
    }
  }
  return files;
}

for (const file of listMarkdown(root)) {
  const text = fs.readFileSync(file, 'utf8');
  const base = path.dirname(file);
  const regex = /\]\(([^)]+)\)/g;
  let match;
  while ((match = regex.exec(text)) !== null) {
    const link = match[1];
    if (link.startsWith('http://') || link.startsWith('https://') || link.startsWith('#') || link.startsWith('mailto:')) continue;
    if (/[<>{}|]/.test(link)) continue;
    const linkPath = link.split('#')[0];
    if (!linkPath || ghRel.test(linkPath)) continue;
    if (!(linkPath.endsWith('/') || fileExt.test(linkPath))) continue;
    const target = path.normalize(path.join(base, linkPath));
    if (!fs.existsSync(target)) {
      failures.push(`${path.relative(root, file)}: ${link}`);
    }
  }
}

if (failures.length > 0) {
  console.log(failures.join('\n'));
  process.exit(1);
}
console.log('package_skill_links_resolve');
NODE
)"
EXIT=$?
assert_eq "$EXIT" "0" "Codex plugin package skill-link check exits 0"
assert_eq "$LINK_CHECK_OUT" "package_skill_links_resolve" "Codex plugin package skill links resolve inside payload"

OUT="$(node "$PLUGIN_DIR/bin/autopilot.js" --help 2>&1)"; EXIT=$?
assert_eq "$EXIT" "0" "Codex plugin packaged engine CLI help exits 0"
assert_contains "$OUT" "engine implement-review" "Codex plugin packaged engine CLI can load support modules"

OUT="$(node - "$REPO_ROOT" "$PLUGIN_DIR" "$MARKETPLACE" "$MARKETPLACE_ROOT" <<'NODE'
const fs = require('fs');
const path = require('path');

const [root, pluginDir, marketplacePath, marketplaceRoot] = process.argv.slice(2);
const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, '.codex-plugin', 'plugin.json'), 'utf8'));
const productionHooks = JSON.parse(fs.readFileSync(path.join(pluginDir, 'hooks', 'hooks.json'), 'utf8'));
const marketplace = JSON.parse(fs.readFileSync(marketplacePath, 'utf8'));
const canonical = JSON.parse(fs.readFileSync(path.join(root, '.claude-plugin', 'plugin.json'), 'utf8'));
const { resolveProductionVerdict } = require(path.join(
  root, 'platforms', 'codex', 'hook-probe', 'pre-effect-contract-probe.js',
));

function print(key, value) {
  console.log(`${key}=${value}`);
}

print('manifest_name', manifest.name);
print('manifest_version_matches', manifest.version === canonical.version);
print('manifest_description_mentions_support', /support CLI\/scripts/.test(manifest.description));
print('manifest_description_production_hooks', /one production PostCompact recovery hook/.test(manifest.description) && !/production PreToolUse/.test(manifest.description));
print('manifest_long_description_mentions_payload', /package payload bundles support CLI/.test(manifest.interface && manifest.interface.longDescription || ''));
print('skills_path', manifest.skills);
print('hooks_path', manifest.hooks);
const postCompactGroup = productionHooks.hooks?.PostCompact?.[0];
const postCompactHook = postCompactGroup?.hooks?.[0];
// v2.36.11: the production manifest registers PostCompact (fail-closed reconciliation) plus the
// advisory dirty-protected-paths reminder on Stop + SessionEnd — still no PreToolUse.
const PRODUCTION_EVENTS = ['PostCompact', 'SessionEnd', 'Stop'];
print('production_pretooluse_absent',
  !Object.prototype.hasOwnProperty.call(productionHooks.hooks || {}, 'PreToolUse')
  && JSON.stringify(Object.keys(productionHooks.hooks || {}).sort()) === JSON.stringify(PRODUCTION_EVENTS));
const dirtyCmd = 'node "${PLUGIN_ROOT}/hooks/dirty-protected-paths.js"';
print('production_dirty_tree_exact',
  ['Stop', 'SessionEnd'].every((ev) => productionHooks.hooks?.[ev]?.length === 1
    && productionHooks.hooks[ev][0].matcher === ''
    && productionHooks.hooks[ev][0].hooks?.length === 1
    && productionHooks.hooks[ev][0].hooks[0].type === 'command'
    && productionHooks.hooks[ev][0].hooks[0].command === dirtyCmd));
print('production_postcompact_exact',
  productionHooks.hooks?.PostCompact?.length === 1
  && JSON.stringify(Object.keys(productionHooks.hooks).sort()) === JSON.stringify(PRODUCTION_EVENTS)
  && postCompactGroup?.matcher === 'manual|auto'
  && postCompactGroup?.hooks?.length === 1
  && postCompactHook?.type === 'command'
  && postCompactHook?.command === 'node "${PLUGIN_ROOT}/hooks/post-compact.js"');
const forcedProbeNoShip = resolveProductionVerdict({
  productionHookRegistered: false,
  hookControlsReady: true,
  managedDispatcherReady: true,
});
print('probe_driver_forces_no_ship',
  forcedProbeNoShip.verdict === 'NOT_READY'
  && forcedProbeNoShip.d4_verdict === 'NOT_READY'
  && forcedProbeNoShip.ship_status === 'NO_SHIP'
  && forcedProbeNoShip.direct_mutation_enforcement === 'NOT_SHIPPED');
print('has_hooks_field', Object.prototype.hasOwnProperty.call(manifest, 'hooks'));
print('has_apps_field', Object.prototype.hasOwnProperty.call(manifest, 'apps'));
print('has_mcp_field', Object.prototype.hasOwnProperty.call(manifest, 'mcpServers'));
print('interface_category', manifest.interface && manifest.interface.category);
print('default_prompt_count', Array.isArray(manifest.interface.defaultPrompt) ? manifest.interface.defaultPrompt.length : 'bad');

const skillsPath = path.join(pluginDir, 'skills');
print('skills_is_symlink', fs.lstatSync(skillsPath).isSymbolicLink());
print('skills_is_directory', fs.statSync(skillsPath).isDirectory());
print('skill_dev_flow_exists', fs.existsSync(path.join(pluginDir, 'skills', 'dev-flow', 'SKILL.md')));
print('skill_harness_maintenance_exists', fs.existsSync(path.join(pluginDir, 'skills', 'harness-maintenance', 'SKILL.md')));
print('support_reference_exists', fs.existsSync(path.join(pluginDir, 'references', 'model-routing.md')));
print('support_script_exists', fs.existsSync(path.join(pluginDir, 'scripts', 'dispatch-review.sh')));
print('support_template_exists', fs.existsSync(path.join(pluginDir, 'project-config-template', 'review-loop-config.md')));
print('support_doc_exists', fs.existsSync(path.join(pluginDir, process.env.CODEX_LINKED_DOC)));

const pluginReal = fs.realpathSync(pluginDir);

print('marketplace_name', marketplace.name);
print('marketplace_plugins', Array.isArray(marketplace.plugins) ? marketplace.plugins.length : 'bad');
const entry = marketplace.plugins.find((plugin) => plugin && plugin.name === 'autopilot');
print('marketplace_entry_exists', Boolean(entry));
print('marketplace_path', entry && entry.source && entry.source.path);
print('marketplace_version_matches', entry && entry.version === canonical.version);
if (entry && entry.source && entry.source.path) {
  const resolvedMarketplacePath = fs.realpathSync(path.join(marketplaceRoot, entry.source.path));
  print('marketplace_path_points_to_plugin', resolvedMarketplacePath === pluginReal);
}
print('marketplace_installation', entry && entry.policy && entry.policy.installation);
print('marketplace_authentication', entry && entry.policy && entry.policy.authentication);
print('marketplace_category', entry && entry.category);
NODE
)"
EXIT=$?
assert_eq "$EXIT" "0" "Codex plugin JSON inspection exits 0"
assert_contains "$OUT" "manifest_name=autopilot" "Codex plugin manifest uses autopilot name"
assert_contains "$OUT" "manifest_version_matches=true" "Codex plugin version follows canonical manifest"
assert_contains "$OUT" "manifest_description_mentions_support=true" "Codex plugin manifest describes bundled support payload"
assert_contains "$OUT" "manifest_description_production_hooks=true" "Codex plugin manifest describes the sole production hook and no direct-mutation boundary"
assert_contains "$OUT" "manifest_long_description_mentions_payload=true" "Codex plugin long description explains support payload"
assert_contains "$OUT" "skills_path=./skills/" "Codex plugin skills path is relative"
assert_contains "$OUT" "hooks_path=./hooks/hooks.json" "Codex plugin hooks path is relative"
assert_contains "$OUT" "production_pretooluse_absent=true" "Codex production manifest leaves the PreToolUse probe unregistered"
assert_contains "$OUT" "production_postcompact_exact=true" "Codex production manifest declares one exact manual|auto PostCompact adapter"
assert_contains "$OUT" "production_dirty_tree_exact=true" "Codex production manifest registers the advisory dirty-protected-paths reminder on Stop + SessionEnd (v2.36.11)"
assert_contains "$OUT" "probe_driver_forces_no_ship=true" "Codex probe driver cannot promote an unregistered hook to D4 READY"
assert_contains "$OUT" "has_hooks_field=true" "Codex plugin declares production hooks"
assert_contains "$OUT" "has_apps_field=false" "Codex plugin does not declare apps"
assert_contains "$OUT" "has_mcp_field=false" "Codex plugin does not declare MCP servers"
assert_contains "$OUT" "interface_category=Developer Tools" "Codex plugin interface category is present"
assert_contains "$OUT" "default_prompt_count=3" "Codex plugin keeps default prompts bounded"
assert_contains "$OUT" "skills_is_symlink=false" "Codex plugin skills payload is a real directory"
assert_contains "$OUT" "skills_is_directory=true" "Codex plugin skills payload is a directory"
assert_contains "$OUT" "skill_dev_flow_exists=true" "Codex plugin exposes dev-flow skill"
assert_contains "$OUT" "skill_harness_maintenance_exists=true" "Codex plugin exposes harness-maintenance skill"
assert_contains "$OUT" "support_reference_exists=true" "Codex plugin packages linked references"
assert_contains "$OUT" "support_script_exists=true" "Codex plugin packages linked scripts"
assert_contains "$OUT" "support_template_exists=true" "Codex plugin packages linked project config templates"
assert_contains "$OUT" "support_doc_exists=true" "Codex plugin packages linked docs"
assert_contains "$OUT" "marketplace_name=autopilot-local" "Codex marketplace has stable local name"
assert_contains "$OUT" "marketplace_plugins=1" "Codex marketplace contains one plugin"
assert_contains "$OUT" "marketplace_entry_exists=true" "Codex marketplace contains autopilot entry"
assert_contains "$OUT" "marketplace_path=./plugin" "Codex marketplace points directly to plugin root"
assert_contains "$OUT" "marketplace_version_matches=true" "Codex marketplace version follows canonical manifest"
assert_contains "$OUT" "marketplace_path_points_to_plugin=true" "Codex marketplace path resolves to plugin root"
assert_contains "$OUT" "marketplace_installation=AVAILABLE" "Codex marketplace install policy is explicit"
assert_contains "$OUT" "marketplace_authentication=ON_INSTALL" "Codex marketplace auth policy is explicit"
assert_contains "$OUT" "marketplace_category=Developer Tools" "Codex marketplace category is explicit"

if command -v codex >/dev/null 2>&1; then
  CODEX_HOME_DIR="$TEST_TMP/codex-home"
  mkdir -p "$CODEX_HOME_DIR/.codex"
  ADD_STDERR="$TEST_TMP/codex-marketplace-add.stderr"
  ADD_OUT="$(HOME="$CODEX_HOME_DIR" CODEX_HOME="$CODEX_HOME_DIR/.codex" codex plugin marketplace add "$MARKETPLACE_ROOT" --json 2>"$ADD_STDERR")"
  EXIT=$?
  assert_eq "$EXIT" "0" "Codex CLI can add the local marketplace in a sandboxed home"
  assert_contains "$ADD_OUT" "autopilot-local" "Codex marketplace add output includes local marketplace"

  LIST_STDERR="$TEST_TMP/codex-list-before-install.stderr"
  LIST_OUT="$(HOME="$CODEX_HOME_DIR" CODEX_HOME="$CODEX_HOME_DIR/.codex" codex plugin list --marketplace autopilot-local --available --json 2>"$LIST_STDERR")"
  EXIT=$?
  assert_eq "$EXIT" "0" "Codex CLI can list the local marketplace in a sandboxed home"
  assert_contains "$LIST_OUT" "\"pluginId\": \"autopilot@autopilot-local\"" "Codex CLI discovers autopilot plugin"
  assert_contains "$LIST_OUT" "\"installed\": false" "Codex CLI reports autopilot before install"

  ADD_PLUGIN_STDERR="$TEST_TMP/codex-plugin-add.stderr"
  ADD_PLUGIN_OUT="$(HOME="$CODEX_HOME_DIR" CODEX_HOME="$CODEX_HOME_DIR/.codex" codex plugin add autopilot@autopilot-local --json 2>"$ADD_PLUGIN_STDERR")"
  EXIT=$?
  assert_eq "$EXIT" "0" "Codex CLI can install the local autopilot plugin in a sandboxed home"
  assert_contains "$ADD_PLUGIN_OUT" "\"pluginId\": \"autopilot@autopilot-local\"" "Codex plugin add reports installed autopilot"

  INSTALLED_CACHE_OUT="$(ADD_PLUGIN_JSON="$ADD_PLUGIN_OUT" node - <<'NODE'
const fs = require('fs');
const payload = JSON.parse(process.env.ADD_PLUGIN_JSON);
const installedPath = payload.installedPath;
console.log(`installed_path=${installedPath || 'missing'}`);
console.log(`installed_dev_flow=${Boolean(installedPath) && fs.existsSync(`${installedPath}/skills/dev-flow/SKILL.md`)}`);
console.log(`installed_harness_maintenance=${Boolean(installedPath) && fs.existsSync(`${installedPath}/skills/harness-maintenance/SKILL.md`)}`);
console.log(`installed_reference=${Boolean(installedPath) && fs.existsSync(`${installedPath}/references/model-routing.md`)}`);
console.log(`installed_script=${Boolean(installedPath) && fs.existsSync(`${installedPath}/scripts/dispatch-review.sh`)}`);
console.log(`installed_template=${Boolean(installedPath) && fs.existsSync(`${installedPath}/project-config-template/review-loop-config.md`)}`);
console.log(`installed_doc=${Boolean(installedPath) && fs.existsSync(`${installedPath}/${process.env.CODEX_LINKED_DOC}`)}`);
NODE
)"
  assert_contains "$INSTALLED_CACHE_OUT" "installed_dev_flow=true" "Installed Codex plugin cache contains dev-flow skill"
  assert_contains "$INSTALLED_CACHE_OUT" "installed_harness_maintenance=true" "Installed Codex plugin cache contains harness-maintenance skill"
  assert_contains "$INSTALLED_CACHE_OUT" "installed_reference=true" "Installed Codex plugin cache contains linked references"
  assert_contains "$INSTALLED_CACHE_OUT" "installed_script=true" "Installed Codex plugin cache contains linked scripts"
  assert_contains "$INSTALLED_CACHE_OUT" "installed_template=true" "Installed Codex plugin cache contains linked templates"
  assert_contains "$INSTALLED_CACHE_OUT" "installed_doc=true" "Installed Codex plugin cache contains linked docs"

  INSTALLED_STDERR="$TEST_TMP/codex-installed.stderr"
  INSTALLED_OUT="$(HOME="$CODEX_HOME_DIR" CODEX_HOME="$CODEX_HOME_DIR/.codex" codex plugin list --json 2>"$INSTALLED_STDERR")"
  EXIT=$?
  assert_eq "$EXIT" "0" "Codex CLI can list installed plugins in a sandboxed home"
  assert_contains "$INSTALLED_OUT" "\"pluginId\": \"autopilot@autopilot-local\"" "Codex CLI lists installed autopilot"
  assert_contains "$INSTALLED_OUT" "\"installed\": true" "Codex CLI reports autopilot installed"

  NON_REPO_CWD="$TEST_TMP/non-repo"
  mkdir -p "$NON_REPO_CWD"
  PROMPT_STDERR="$TEST_TMP/codex-prompt-input.stderr"
  PROMPT_OUT="$(cd "$NON_REPO_CWD" && HOME="$CODEX_HOME_DIR" CODEX_HOME="$CODEX_HOME_DIR/.codex" codex debug prompt-input "autopilot skill visibility smoke" 2>"$PROMPT_STDERR")"
  EXIT=$?
  assert_eq "$EXIT" "0" "Codex prompt-input debug works from a non-repo cwd"
  assert_contains "$PROMPT_OUT" "autopilot:dev-flow" "Installed Codex plugin exposes dev-flow to model-visible prompt input"
  assert_contains "$PROMPT_OUT" "autopilot:harness-maintenance" "Installed Codex plugin exposes harness-maintenance to model-visible prompt input"

  # Cache-replacement fact the dev-setup live-session guard relies on (2026-09-07): an in-place
  # `plugin add` upgrade DELETES the previous version directory — a running session whose
  # PLUGIN_ROOT points there loses its hooks. Pinned in a separate sandbox with a mutable
  # marketplace copy so the repo payload is never touched.
  UPG_HOME="$TEST_TMP/codex-upgrade-home"
  UPG_MK="$TEST_TMP/codex-upgrade-mk"
  mkdir -p "$UPG_HOME/.codex"
  cp -r "$MARKETPLACE_ROOT/." "$UPG_MK/"
  HOME="$UPG_HOME" CODEX_HOME="$UPG_HOME/.codex" codex plugin marketplace add "$UPG_MK" >/dev/null 2>&1
  HOME="$UPG_HOME" CODEX_HOME="$UPG_HOME/.codex" codex plugin add autopilot@autopilot-local >/dev/null 2>&1
  UPG_CACHE="$UPG_HOME/.codex/plugins/cache/autopilot-local/autopilot"
  UPG_V1="$(ls "$UPG_CACHE" 2>/dev/null | head -1)"
  node -e 'const fs=require("fs");const p=process.argv[1];const j=JSON.parse(fs.readFileSync(p,"utf8"));j.version="9.9.9";fs.writeFileSync(p,JSON.stringify(j,null,2)+"\n")' "$UPG_MK/plugin/.codex-plugin/plugin.json"
  HOME="$UPG_HOME" CODEX_HOME="$UPG_HOME/.codex" codex plugin add autopilot@autopilot-local >/dev/null 2>&1
  UPG_AFTER="$(ls "$UPG_CACHE" 2>/dev/null | tr '\n' ' ')"
  assert_contains "$UPG_AFTER" "9.9.9" "in-place plugin add installs the new version directory"
  assert_not_contains "$UPG_AFTER" "$UPG_V1" "in-place plugin add deletes the previous version directory (live sessions lose PLUGIN_ROOT — dev-setup guards this)"
  assert_file_absent "$UPG_CACHE/$UPG_V1/hooks/post-compact.js" "previous version's post-compact.js is gone after upgrade (the MODULE_NOT_FOUND site)"
fi

# --mirror-roots-json names the projected skills mirrors (RED at base 11018b67: dirs ended at
# project-config-template; a skills/l5/references output lost a hand commit at the boundary gate).
MIRROR_JSON="$(bash "$REPO_ROOT/scripts/sync-codex-plugin-skills.sh" --mirror-roots-json)"
assert_contains "$MIRROR_JSON" '"skills/l5"' "mirror-roots-json lists skills/l5"
assert_contains "$MIRROR_JSON" '"skills/dev-flow"' "mirror-roots-json lists skills/dev-flow"
assert_contains "$MIRROR_JSON" '"scripts"' "mirror-roots-json still lists scripts (preservation guard, green at base)"

finalize_test
