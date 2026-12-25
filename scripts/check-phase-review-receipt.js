#!/usr/bin/env node
/**
 * check-phase-review-receipt.js — validate review phase receipts or plan-artifact dispositions.
 *
 * Mode A: receipt validation
 *   Flags: --ledger <dir> --phase <id> --branch <b> [--repo-root <r>]
 *   Validates <ledger>/receipt-<phase>.json against git history and review artifacts.
 *   Optional --post-head-ledger <file>: declared-and-re-derived check of head..tip past the generation cap (see checkPostHeadLedger).
 *
 * Mode C: review packet set (a range too big for one packet, split by path)
 *   Flags: --packets <packets.json> --ledger <dir> --branch <b> --phase-base <sha> [--repo-root <r>]
 *   Every packet phase `<set>-<id>` must pass Mode A (SHIP-AS-IS), the packets must cover the reviewed range
 *   exactly once, and no packet file may have changed since its packet's last reviewed head. A packet
 *   receipt alone is refused by Mode A. Exit 0 only when the whole set holds. Plan:
 *   project/plans/_archive/2026/10/2026-10-11-review-packet-mode.md. Shared rules: scripts/lib/review-packets.js.
 *
 * Mode D: review chain (sets A,B,... reviewing one contiguous base..tip; see validateReviewChain)
 *   Flags: --chain <A,B[,C...]> --ledger <dir> --branch <b> --phase-base <sha> [--repo-root <r>]
 *   Packets members are not supported yet: validate those with --packets, separately.
 *
 * Mode E: new-mechanism merge gate (M6; rules in scripts/lib/new-mechanism-gate.js, managed paths in scripts/lib/managed-paths.json)
 *   Flags: --mech-gate [--push] [--base <rev>] [--tip <rev|tree>] [--message-file <f>] [--plan-repo-root <dir>] [--ledger <dir> | --receipt <file>] [--repo-root <r>]
 *   Prints one JSON line {gate,result,reason,...}; exit 1 only on result=block; the gate's own failure passes (fail_open) with a patrol notice.
 *
 * Mode B: plan-artifact / dispositions validation
 *   Flags: --plan-artifact <gN.json> --dispositions <gN-disposition.json>
 *          [--plan-file <p>] [--rubric-file <r>] [--min-families <n>]
 *          [--seat-verdicts <file>[,<file>...]] (repeatable)
 *          [--pm-freeze <pm-message-id>:<plan-sha256> [--receipt-out <file>]]
 *   Validates that every finding has a disposition in the dispositions file, judged finding by
 *   finding. A generation-cap policy_reason (generation_cap_with_accepted_blockers or
 *   generation_cap_requires_depth_0_adjudication) does not auto-accept a candidate blocker.
 *   --min-families is a trusted CLI count, never read from the artifact: reviewer_verdicts must
 *   cover at least n distinct families and one family other than Claude's. Absent, the check stays
 *   the cross-family rule (one non-Claude seat, or a sourced same_family_exception).
 *   --seat-verdicts supplies verdicts that ran on another seat; they merge with the artifact's
 *   reviewer_verdicts before that rule. A delivered plan artifact also contributes findings and
 *   may be Claude-only when the primary artifact already has a non-Claude reviewer. Other seat
 *   files must themselves include a non-Claude reviewer. --pm-freeze also accepts a passed
 *   generation-2 repair recheck, with every finding dispositioned and the frozen sha equal to the
 *   artifact and the plan file; --receipt-out
 *   writes the plan_depth0_freeze receipt.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const deriveReceiptState = require('./lib/review-chain-derive');
const { majorDispositionError, downgradeMisuseError, enforcedBySchema } = deriveReceiptState;

const { EXCLUDE_ALLOWLIST, isPathspecAllowed, loadConsumerExcludeAllowlist } = require('./lib/exclude-allowlist');
const reviewPackets = require('./lib/review-packets');
const foldUpstream = require('./lib/fold-upstream');
const familyGate = require('./lib/review-family-gate');
const loopConvergence = require('./lib/loop-convergence');
const planConvergence = require('./lib/plan-convergence');
const repairRecheck = require('./lib/repair-recheck');
const LAYOUT = require('./lib/repo-layout.js');
// Plans sit where the layout registry puts them (docs/plans at bootstrap, project/plans from P1) when the repo is this one,
// and under the docs/plans convention in any other repo (LAYOUT.pathFor decides per repo root).
const planDirsAbs = (repoRoot) => [path.join(repoRoot, LAYOUT.pathFor(repoRoot, 'plans_dir'))];
const inPlanDirs = (repoRoot, name) => planDirsAbs(repoRoot).map((d) => path.join(d, name));

function sha256Utf8(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

// Fingerprint diff. abbrev null is --full-index (what new receipts store). A number is
// `git -c core.abbrev=N diff` without --full-index, for a receipt written before that pin.
function gitDiffForFingerprint(repoRoot, diffArgs, abbrev) {
  const args = [];
  if (abbrev != null) args.push('-c', `core.abbrev=${String(abbrev)}`);
  args.push('diff');
  if (abbrev == null) args.push('--full-index');
  args.push(...diffArgs);
  return spawnSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

// One stdout serves every field taken from that diff (diff_sha256 and diff_bytes). Abbrev
// retries run only after --full-index mismatches, each generation on its own.
function matchDiffFingerprint({ run, expected, generation, gitFailLabel, field }) {
  const exec = (abbrev) => {
    let res;
    try {
      res = run(abbrev);
    } catch (err) {
      if (err instanceof ExitSignal) throw err;
      console.error(`${gitFailLabel} for generation ${generation}: ${err.message}`);
      process.exit(1);
    }
    if (!res || res.status !== 0) {
      console.error(`${gitFailLabel} for generation ${generation}: ${(res && res.stderr) || 'unknown error'}`);
      process.exit(1);
    }
    return res.stdout;
  };
  const fullText = exec(null);
  const computed = sha256Utf8(fullText);
  if (computed === expected) return { text: fullText, abbrev: null };
  for (let abbrev = 7; abbrev <= 12; abbrev++) {
    const text = exec(abbrev);
    if (sha256Utf8(text) === expected) {
      console.error(`${field} for generation ${generation} matched with core.abbrev ${abbrev}`);
      return { text, abbrev };
    }
  }
  console.error(`${field} mismatch for generation ${generation}: expected '${expected}', computed '${computed}'`);
  process.exit(1);
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }
  if (Array.isArray(a) !== Array.isArray(b)) {
    return false;
  }
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    if (!deepEqual(a[key], b[key])) return false;
  }
  return true;
}

function printUsage() {
  console.log(`Usage:
  Mode A (Receipt validation):
    node scripts/check-phase-review-receipt.js --ledger <dir> --phase <id> --branch <b> --phase-base <sha> [--repo-root <r>] [--post-head-ledger <file> --post-head-target <ref>]

  Mode E (New-mechanism merge gate, M6):
    node scripts/check-phase-review-receipt.js --mech-gate [--push] [--base <rev>] [--tip <rev|tree>] [--message-file <f>] [--plan-repo-root <dir>] [--ledger <dir> | --receipt <file>] [--repo-root <r>]

  Mode C (Review packet set — a range too big for one packet, split by path):
    node scripts/check-phase-review-receipt.js --packets <packets.json> --ledger <dir> --branch <b> --phase-base <sha> [--repo-root <r>]

  Mode D (Review chain — several review sets that together review one contiguous base..tip):
    node scripts/check-phase-review-receipt.js --chain <A,B[,C...]> --ledger <dir> --branch <b> --phase-base <sha> [--repo-root <r>]

  Mode B (Plan-artifact / dispositions validation):
    node scripts/check-phase-review-receipt.js --plan-artifact <gN.json> --dispositions <gN-disp.json> [--plan-file <p>] [--rubric-file <r>] [--min-families <n>] [--seat-verdicts <file>[,<file>...]] [--pm-freeze <pm-message-id>:<plan-sha256> [--receipt-out <file>]]

Flags:
  --ledger <dir>                    Ledger directory containing receipts
  --phase <id>                      Phase identifier
  --chain <A,B[,C...]>              Review sets in review order (Mode A phase ids in one --ledger); each must pass Mode A
                                    (SHIP-AS-IS), set k must start at set k-1's last reviewed head, and every changed path
                                    must be in the range of some set. Packets members are not supported yet: validate those
                                    with --packets, separately.
  --branch <b>                      Git branch name
  --post-head-ledger <file>         Mode A only. Replaces "branch head must equal the last reviewed head" with a re-derived
                                    check of the own commits past the head, for work past the generation cap (BL-0377).
                                    Needs --post-head-target. The file is JSON:
                                    {"schema":"post-head-ledger/1","phase":"<id>","reviewed_head":"<full sha>",
                                     "ruling":"<PM ruling id or text>",
                                     "commits":[{"sha":"<full sha>","paths":["..."],"verification":"<how depth-0 verified it>"}]}
                                    Passes only when reviewed_head is the last finalized head and an ancestor of the tip,
                                    phase equals --phase, every non-merge commit of git rev-list --no-merges head..tip ^target
                                    (the branch's own commits) is listed exactly once (no extras, no duplicates, no abbreviated
                                    shas), each commit's real paths (git diff-tree -r --no-renames --name-only) are a subset of
                                    its listed paths, and every verification is non-empty. A merge commit M in that range whose
                                    tree differs from git's own re-merge of its two parents (git diff-tree --remerge-diff:
                                    conflict resolution, evil merge, taking one side whole, -X, -s ours) must be listed under
                                    its own sha with paths covering that difference; a clean merge needs no entry; a merge with
                                    more than two parents fails closed. Commits that came in from the target are not listed.
                                    Not supported with --chain, --packets or Mode B (refused).
  --post-head-target <ref>          Required with --post-head-ledger (and refused without it): the line the branch merges into
                                    (normally origin/develop) as it was before this work. Resolved to a sha once. It must descend
                                    from --phase-base and must NOT contain the last reviewed head (so not the tip, the branch, or
                                    a line that already took the work) and must lie on the first-parent history of the resolved mainline
                                    (autopilot.trunk -> origin/HEAD -> origin/develop -> origin/main; not a flag; fetch first; a side branch is refused). Own commits are head..tip
                                    minus what that sha reaches.
  --phase-base <sha>                Expected phase base commit sha (mandatory for review mode)
  --repo-root <r>                   Path to repository root (defaults to cwd)
  --plan-artifact <gN.json>         Plan artifact JSON file
  --dispositions <gN-disp.json>     Dispositions JSON file
  --plan-file <file>                Plan markdown file (optional, resolved automatically if omitted)
  --rubric-file <file>              Rubric markdown file (optional, resolved automatically if omitted)
  --min-families <n>                Mode B only. Trusted CLI flag (never read from the artifact): a canonical
                                    positive integer. reviewer_verdicts must cover at least n distinct families
                                    and at least one family other than Claude's. Absent: the cross-family rule
                                    below is unchanged.
  --seat-verdicts <file>            Mode B only. Repeatable, or a comma-separated list. JSON array, or an object
                                    with reviewer_verdicts, of seats that reviewed this plan on another seat.
                                    Each entry needs runner, model, status "reviewed", plan_sha256 equal to the
                                    artifact, and a non-empty source (fleet message id or task id, 26-char ULID).
                                    A consult result is refused. Each file must itself include a reviewed seat
                                    of a known family other than Claude's (a Claude-only file is refused, not
                                    dropped). A matching complete plan_review_artifact may also be supplied;
                                    its findings require dispositions, and it may be Claude-only if the primary
                                    artifact already has a non-Claude reviewer. Verdicts merge before the family
                                    rule and --min-families.
  --pm-freeze <id>:<sha256>         Mode B only. <id> is a 26-char ULID (the PM message); <sha256> is the frozen
                                    plan. Allowed for generation-cap adjudication or a passed generation-2
                                    repair recheck, when every finding has a valid disposition. The sha must
                                    equal the artifact plan_sha256 and the plan file.
  --receipt-out <file>              Mode B only, with --pm-freeze. Writes
                                    {receipt_type:"plan_depth0_freeze", pm_message_id, frozen_plan_sha256,
                                    logical_plan_id, generation}.
  --min-reviewed-seats <n>          Minimum reviewed seats required per generation
  --help, -h                        Show this help message and exit 0

Merge gate: always run on the tip. Below the generation cap a product-code delta after the last reviewed
head needs one more single-seat delta review (so the receipt itself passes on the tip); at the cap use
--post-head-ledger together with the PM ruling.

Cross-family rule (Mode A, no flag or env var turns it off): the converged generation needs a reviewed seat
whose model family differs from the implementer's, both re-derived from the ledger. The one exception is a
same_family_exception recorded by hetero-review-loop.js finalize --same-family-exception "<source>: <reason>".

Cross-family rule (Mode B, same): the plan-artifact's reviewer_verdicts (runner/model), plus any
--seat-verdicts, need a reviewed seat whose family is not Claude's; the one exception is a
same_family_exception recorded by dispatch-plan-review.js --same-family-exception "<source>: <reason>".
Each --seat-verdicts file must include a known non-Claude family, except a delivered plan artifact
when the primary artifact already has one.
--min-families <n> adds a trusted count of distinct families and still requires one non-Claude family
(the exception does not satisfy the flag). A generation-cap policy_reason never skips disposition checks.

Chain rules (Mode A): every chain entry must be 'finalized' except an 'aborted' one (hetero-review-loop
wrote it when the branch moved during collection, a seat's findings failed to parse, or a seat gap
left the generation without a usable review: reasons seat_gap, seat_gap_below_min). An aborted entry
is accepted only as a recorded non-review: it must not be the last entry, it carries no head, the next
generation continues from its base, and its range.json (if present) names that base. It contributes no
findings and closes none (review-chain-derive skips it). v2.36.3.
`);
}

function parseArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      flags.help = true;
    } else if (arg.startsWith('--')) {
      const key = arg.slice(2);
      if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        const value = argv[i + 1];
        i++;
        if (key === 'seat-verdicts') {
          const parts = value.split(',').map((s) => s.trim()).filter(Boolean);
          if (!Array.isArray(flags[key])) flags[key] = [];
          flags[key].push(...parts);
        } else {
          flags[key] = value;
        }
      } else {
        flags[key] = true;
      }
    }
  }
  return flags;
}

function runResolverField(resolverPath, repoRoot, fieldName) {
  try {
    const args = ['--field', fieldName];
    if (repoRoot) {
      args.push('--repo-root', repoRoot);
    }
    const res = spawnSync(resolverPath, args, {
      encoding: 'utf8',
      cwd: repoRoot || process.cwd(),
      env: { ...process.env },
    });
    if (res.status === 0 && res.stdout) {
      return res.stdout.trim();
    }
    return '';
  } catch (_e) {
    return '';
  }
}

function resolvePlanFile(flags, planArtifact, dispositions, planArtifactPath, dispositionsPath, repoRoot) {
  const explicit = flags['plan-file'] || flags['plan_file'] || flags.plan || flags['plan-path'] || flags['plan_path']
    || planArtifact.plan_path || planArtifact.plan_file || planArtifact.planFile
    || dispositions.plan_path || dispositions.plan_file || dispositions.planFile;
  if (explicit) {
    const resolved = path.isAbsolute(explicit) ? explicit : path.resolve(repoRoot, explicit);
    if (fs.existsSync(resolved)) return resolved;
  }
  const id = planArtifact.logical_plan_id;
  if (id) {
    const candidates = [
      ...inPlanDirs(repoRoot, `${id}.md`),
      path.join(repoRoot, `${id}.md`),
      path.join(path.dirname(planArtifactPath), `${id}.md`),
      path.join(path.dirname(planArtifactPath), 'plan.md'),
      path.join(path.dirname(dispositionsPath), `${id}.md`),
      path.join(path.dirname(dispositionsPath), 'plan.md'),
    ];
    const mSuff = id.match(/^(.+)-(\d{4}-\d{2}-\d{2})$/);
    if (mSuff) {
      candidates.push(...inPlanDirs(repoRoot, `${mSuff[2]}-${mSuff[1]}.md`));
      candidates.push(path.join(path.dirname(planArtifactPath), `${mSuff[2]}-${mSuff[1]}.md`));
      candidates.push(path.join(path.dirname(dispositionsPath), `${mSuff[2]}-${mSuff[1]}.md`));
    }
    const mPref = id.match(/^(\d{4}-\d{2}-\d{2})-(.+)$/);
    if (mPref) {
      candidates.push(...inPlanDirs(repoRoot, `${mPref[2]}-${mPref[1]}.md`));
      candidates.push(path.join(path.dirname(planArtifactPath), `${mPref[2]}-${mPref[1]}.md`));
      candidates.push(path.join(path.dirname(dispositionsPath), `${mPref[2]}-${mPref[1]}.md`));
    }
    for (const cand of candidates) {
      if (fs.existsSync(cand)) return cand;
    }
  }
  if (planArtifact.plan_sha256) {
    const searchDirs = [path.dirname(planArtifactPath), path.dirname(dispositionsPath), ...planDirsAbs(repoRoot)];
    for (const d of searchDirs) {
      try {
        if (!fs.existsSync(d)) continue;
        const files = fs.readdirSync(d);
        for (const file of files) {
          if (file.endsWith('.md') && !file.endsWith('.rubric.md')) {
            const full = path.join(d, file);
            const bytes = fs.readFileSync(full);
            if (crypto.createHash('sha256').update(bytes).digest('hex') === planArtifact.plan_sha256) {
              return full;
            }
          }
        }
      } catch (_e) {}
    }
  }
  return null;
}

function resolveRubricFile(flags, planArtifact, dispositions, planArtifactPath, dispositionsPath, planFilePath, repoRoot) {
  const explicit = flags['rubric-file'] || flags['rubric_file'] || flags.rubric || flags['rubric-path'] || flags['rubric_path']
    || planArtifact.rubric_path || planArtifact.rubric_file || planArtifact.rubricFile
    || dispositions.rubric_path || dispositions.rubric_file || dispositions.rubricFile;
  if (explicit) {
    const resolved = path.isAbsolute(explicit) ? explicit : path.resolve(repoRoot, explicit);
    if (fs.existsSync(resolved)) return resolved;
  }
  if (planFilePath) {
    const parsed = path.parse(planFilePath);
    const cand = path.join(parsed.dir, `${parsed.name}.rubric.md`);
    if (fs.existsSync(cand)) return cand;
  }
  const id = planArtifact.logical_plan_id;
  if (id) {
    const candidates = [
      ...inPlanDirs(repoRoot, `${id}.rubric.md`),
      path.join(repoRoot, `${id}.rubric.md`),
      path.join(path.dirname(planArtifactPath), `${id}.rubric.md`),
      path.join(path.dirname(planArtifactPath), 'rubric.md'),
      path.join(path.dirname(dispositionsPath), `${id}.rubric.md`),
      path.join(path.dirname(dispositionsPath), 'rubric.md'),
    ];
    const mSuff = id.match(/^(.+)-(\d{4}-\d{2}-\d{2})$/);
    if (mSuff) {
      candidates.push(...inPlanDirs(repoRoot, `${mSuff[2]}-${mSuff[1]}.rubric.md`));
      candidates.push(path.join(path.dirname(planArtifactPath), `${mSuff[2]}-${mSuff[1]}.rubric.md`));
      candidates.push(path.join(path.dirname(dispositionsPath), `${mSuff[2]}-${mSuff[1]}.rubric.md`));
    }
    const mPref = id.match(/^(\d{4}-\d{2}-\d{2})-(.+)$/);
    if (mPref) {
      candidates.push(...inPlanDirs(repoRoot, `${mPref[2]}-${mPref[1]}.rubric.md`));
      candidates.push(path.join(path.dirname(planArtifactPath), `${mPref[2]}-${mPref[1]}.rubric.md`));
      candidates.push(path.join(path.dirname(dispositionsPath), `${mPref[2]}-${mPref[1]}.rubric.md`));
    }
    for (const cand of candidates) {
      if (fs.existsSync(cand)) return cand;
    }
  }
  if (planArtifact.rubric_sha256) {
    const searchDirs = [path.dirname(planArtifactPath), path.dirname(dispositionsPath), ...planDirsAbs(repoRoot), path.join(repoRoot, 'evals')];
    for (const d of searchDirs) {
      try {
        if (!fs.existsSync(d)) continue;
        const files = fs.readdirSync(d);
        for (const file of files) {
          if (file.endsWith('.md')) {
            const full = path.join(d, file);
            const bytes = fs.readFileSync(full);
            if (crypto.createHash('sha256').update(bytes).digest('hex') === planArtifact.rubric_sha256) {
              return full;
            }
          }
        }
      } catch (_e) {}
    }
  }
  return null;
}

function validateModeB(flags) {
  const planArtifactPath = flags['plan-artifact'];
  const dispositionsPath = flags.dispositions;
  const repoRoot = flags['repo-root'] ? path.resolve(flags['repo-root']) : process.cwd();

  let planArtifact;
  try {
    const content = fs.readFileSync(planArtifactPath, 'utf8');
    planArtifact = JSON.parse(content);
  } catch (err) {
    console.error(`Failed to read or parse plan-artifact: ${err.message}`);
    process.exit(1);
  }

  let dispositions;
  try {
    const content = fs.readFileSync(dispositionsPath, 'utf8');
    dispositions = JSON.parse(content);
  } catch (err) {
    console.error(`Failed to read or parse dispositions: ${err.message}`);
    process.exit(1);
  }

  if (!planArtifact || typeof planArtifact !== 'object' || Array.isArray(planArtifact)) {
    console.error('Plan artifact must parse as a JSON object');
    process.exit(1);
  }

  if (!dispositions || typeof dispositions !== 'object' || Array.isArray(dispositions)) {
    console.error('Dispositions must parse as a JSON object');
    process.exit(1);
  }

  // Canonical plan_review_artifact shape:
  // artifact_type, logical_plan_id, generation, plan_sha256, rubric_sha256
  if (planArtifact.artifact_type !== 'plan_review_artifact') {
    console.error(`Invalid or missing artifact_type in plan-artifact: expected 'plan_review_artifact', got '${planArtifact.artifact_type}'`);
    process.exit(1);
  }

  if (typeof planArtifact.logical_plan_id !== 'string' || planArtifact.logical_plan_id.trim().length === 0) {
    console.error('Missing or invalid logical_plan_id in plan-artifact');
    process.exit(1);
  }

  if (typeof planArtifact.generation !== 'number' || !Number.isInteger(planArtifact.generation)) {
    console.error('Missing or invalid generation in plan-artifact');
    process.exit(1);
  }

  const sha256Regex = /^[0-9a-f]{64}$/i;
  if (typeof planArtifact.plan_sha256 !== 'string' || !sha256Regex.test(planArtifact.plan_sha256)) {
    console.error('Missing or invalid plan_sha256 in plan-artifact');
    process.exit(1);
  }

  if (typeof planArtifact.rubric_sha256 !== 'string' || !sha256Regex.test(planArtifact.rubric_sha256)) {
    console.error('Missing or invalid rubric_sha256 in plan-artifact');
    process.exit(1);
  }

  if (!Array.isArray(planArtifact.findings)) {
    console.error('Plan artifact must contain a findings array');
    process.exit(1);
  }

  // Dispositions file identity match:
  // logical_plan_id and generation must match artifact
  if (typeof dispositions.logical_plan_id !== 'string' || dispositions.logical_plan_id !== planArtifact.logical_plan_id) {
    console.error(`Dispositions logical_plan_id mismatch: expected '${planArtifact.logical_plan_id}', got '${dispositions.logical_plan_id}'`);
    process.exit(1);
  }

  if (dispositions.generation !== planArtifact.generation) {
    console.error(`Dispositions generation mismatch: expected ${planArtifact.generation}, got ${dispositions.generation}`);
    process.exit(1);
  }

  if (!Array.isArray(dispositions.findings)) {
    console.error('Dispositions must contain a findings array');
    process.exit(1);
  }

  // Verify actual plan file and rubric file on disk
  const planFile = resolvePlanFile(flags, planArtifact, dispositions, planArtifactPath, dispositionsPath, repoRoot);
  if (!planFile || !fs.existsSync(planFile)) {
    console.error(`Cannot find plan file on disk for logical_plan_id '${planArtifact.logical_plan_id}'`);
    process.exit(1);
  }

  let planBytes;
  try {
    planBytes = fs.readFileSync(planFile);
  } catch (err) {
    console.error(`Failed to read plan file at ${planFile}: ${err.message}`);
    process.exit(1);
  }
  const computedPlanSha = crypto.createHash('sha256').update(planBytes).digest('hex');
  if (computedPlanSha !== planArtifact.plan_sha256) {
    console.error(`Plan file sha256 mismatch: expected '${planArtifact.plan_sha256}', computed '${computedPlanSha}'`);
    process.exit(1);
  }

  const rubricFile = resolveRubricFile(flags, planArtifact, dispositions, planArtifactPath, dispositionsPath, planFile, repoRoot);
  if (!rubricFile || !fs.existsSync(rubricFile)) {
    console.error(`Cannot find rubric file on disk for logical_plan_id '${planArtifact.logical_plan_id}'`);
    process.exit(1);
  }

  let rubricBytes;
  try {
    rubricBytes = fs.readFileSync(rubricFile);
  } catch (err) {
    console.error(`Failed to read rubric file at ${rubricFile}: ${err.message}`);
    process.exit(1);
  }
  const computedRubricSha = crypto.createHash('sha256').update(rubricBytes).digest('hex');
  if (computedRubricSha !== planArtifact.rubric_sha256) {
    console.error(`Rubric file sha256 mismatch: expected '${planArtifact.rubric_sha256}', computed '${computedRubricSha}'`);
    process.exit(1);
  }

  const allowedDispositions = new Set([
    'accepted_blocker',
    'accepted_nonblocking',
    'rejected',
    'duplicate',
    'deferred',
    'verified',
    'refuted',
  ]);

  function validateFindingObj(f, sourceName) {
    if (!f || typeof f !== 'object' || Array.isArray(f)) {
      console.error(`Finding in ${sourceName} is not an object`);
      process.exit(1);
    }
    const idVal = f.fingerprint !== undefined ? f.fingerprint : f.id;
    if (typeof idVal !== 'string' || idVal.trim().length === 0) {
      console.error(`Finding in ${sourceName} missing valid string id/fingerprint`);
      process.exit(1);
    }
    if (sourceName === 'plan artifact' && typeof f.candidate_blocker !== 'boolean') {
      console.error(`Finding '${idVal}' in ${sourceName} candidate_blocker is mandatory and must be a boolean`);
      process.exit(1);
    }
    // The controller (dispatch-plan-review.js) writes every terminal artifact with
    // `disposition: null` on its findings — depth-0's adjudication lives in the
    // separate dispositions file this checker overlays below. So `null` is the
    // artifact's normal shape, not a defect; every artifact on record before this
    // change carried it, which meant no plan receipt had ever validated. A string
    // on the artifact side is still checked when present; the dispositions side
    // must always carry one.
    const nullAllowed = sourceName === 'plan artifact' && (f.disposition === null || f.disposition === undefined);
    if (!nullAllowed && (typeof f.disposition !== 'string' || !allowedDispositions.has(f.disposition))) {
      console.error(`Finding '${idVal}' in ${sourceName} invalid disposition '${f.disposition}'`);
      process.exit(1);
    }
    return idVal;
  }

  // Validate each finding object in planArtifact & check duplicates
  const artifactFindingMap = new Map();
  for (const f of planArtifact.findings) {
    const id = validateFindingObj(f, 'plan artifact');
    if (artifactFindingMap.has(id)) {
      console.error(`Duplicate finding id in plan-artifact: '${id}'`);
      process.exit(1);
    }
    artifactFindingMap.set(id, f);
  }

  const own = Array.isArray(planArtifact.reviewer_verdicts) ? planArtifact.reviewer_verdicts : [];
  const seatFiles = loadSeatVerdictFiles(flags, planArtifact, own);
  for (const findings of seatFiles.findings) {
    const seen = new Set();
    for (const f of findings) {
      const id = validateFindingObj(f, 'plan artifact');
      if (seen.has(id)) {
        console.error(`Duplicate finding id in plan-artifact: '${id}'`);
        process.exit(1);
      }
      seen.add(id);
      const previous = artifactFindingMap.get(id);
      artifactFindingMap.set(id, previous
        ? { ...previous, candidate_blocker: previous.candidate_blocker || f.candidate_blocker }
        : { ...f });
    }
  }

  // Validate each finding object in dispositions & check duplicates
  const dispMap = new Map();
  for (const f of dispositions.findings) {
    const id = validateFindingObj(f, 'dispositions');
    if (dispMap.has(id)) {
      console.error(`Duplicate finding id in dispositions: '${id}'`);
      process.exit(1);
    }
    dispMap.set(id, f);
  }

  // Require exact one-to-one disposition coverage: every finding id in the artifact
  // has exactly one disposition, no extras, no duplicates
  for (const id of artifactFindingMap.keys()) {
    if (!dispMap.has(id)) {
      console.error(`Finding '${id}' in plan-artifact missing in dispositions`);
      process.exit(1);
    }
  }

  for (const id of dispMap.keys()) {
    if (!artifactFindingMap.has(id)) {
      console.error(`Dispositions contains unexpected finding id '${id}' not in plan-artifact`);
      process.exit(1);
    }
  }

  // 'rejected' is a valid disposition for both blocker and non-blocker findings — only
  // 'accepted_blocker' is exclusive to candidate_blocker=true findings.
  const blockerValidDispositions = new Set(['accepted_blocker', 'rejected']);
  const blockerExclusiveDispositions = new Set(['accepted_blocker']);
  const rationaleRequiredDispositions = new Set(['accepted_blocker', 'rejected']);
  const failingFindings = [];

  for (const finding of artifactFindingMap.values()) {
    if (!finding) {
      continue;
    }
    const id = finding.fingerprint !== undefined ? finding.fingerprint : finding.id;
    const disp = dispMap.get(id);
    if (!disp) {
      failingFindings.push(`Finding '${id}': missing in dispositions`);
      continue;
    }
    const disposition = disp.disposition;

    if (finding.candidate_blocker === true) {
      if (!blockerValidDispositions.has(disposition)) {
        failingFindings.push(
          `Finding '${id}': invalid disposition '${disposition}' (candidate_blocker=true requires 'accepted_blocker' or 'rejected')`
        );
        continue;
      }
    } else {
      // d2-plan-candidate-blocker-fail-open: a non-blocker finding's disposition class must
      // match — it must NOT be disposed with a blocker-exclusive disposition, which would let a
      // finding evade the blocker-specific checks above by simply mislabelling itself.
      // 'rejected' is NOT blocker-exclusive: a non-blocker finding may legitimately be rejected.
      if (blockerExclusiveDispositions.has(disposition)) {
        failingFindings.push(
          `Finding '${id}': disposition '${disposition}' is blocker-exclusive but candidate_blocker=false`
        );
        continue;
      }
    }

    if (rationaleRequiredDispositions.has(disposition)) {
      const rationale = typeof disp.rationale === 'string' ? disp.rationale.trim() : '';
      if (!rationale) {
        failingFindings.push(`Finding '${id}': rationale must be a non-empty string`);
        continue;
      }
    }
  }

  if (failingFindings.length > 0) {
    for (const failMsg of failingFindings) {
      console.error(failMsg);
    }
    process.exit(1);
  }

  // policy_reason never stands in for a disposition. generation_cap_with_accepted_blockers and
  // generation_cap_requires_depth_0_adjudication are labels on the artifact; the dispositions file
  // above is still judged finding by finding. A candidate is not an accepted blocker until that file says so.

  // Cross-family rule for plan review (same rule as Mode A, re-derived from runner/model, never from a
  // stored family). --seat-verdicts (other seats) merge first. At least one reviewed seat outside Claude's
  // family, unless the artifact records a sourced same_family_exception. --min-families, when set, also
  // requires that many distinct known families and does not accept the exception in place of a non-Claude seat.
  {
    if (own.some((v) => familyGate.isConsultResult(v))) {
      console.error('Cross-family rule: plan-artifact reviewer_verdicts holds a consult result (role consult / same_family_opinion), not a review: a consult opinion is advice and never counts as a reviewed seat');
      process.exit(1);
    }
    const reviewed = own.concat(seatFiles.verdicts);
    const fam = familyGate.evaluatePlan(reviewed);
    const minFamilies = resolveMinFamilies(flags);
    if (minFamilies !== null) {
      const distinct = fam.seat_families.filter((f) => f !== 'unknown');
      if (distinct.length < minFamilies || !fam.cross_family) {
        console.error(`--min-families ${minFamilies}: reviewed seats cover ${distinct.length} distinct families [${distinct.join(', ')}]; need at least ${minFamilies}, including one family other than ${fam.depth0_family}`);
        process.exit(1);
      }
    } else if (!fam.cross_family) {
      if (planArtifact.same_family_exception === undefined) {
        console.error(`Cross-family rule: plan-artifact has no reviewed seat of a family other than ${fam.depth0_family} (reviewed seat families [${fam.seat_families.join(', ')}]); review it with a seat of another family, or run dispatch-plan-review.js with --same-family-exception "<d-xxxxxxxx|fleet message id>: <reason>"`);
        process.exit(1);
      }
      if (!familyGate.validRecordedException(planArtifact.same_family_exception)) {
        console.error('Cross-family rule: same_family_exception in plan-artifact is malformed (needs source = decision card id d-xxxxxxxx or fleet message id ULID, and a non-empty reason)');
        process.exit(1);
      }
    }
  }

  // loop-convergence rule 7 / D6: a recorded convergence block is recomputed from its own inputs with the same
  // library the loops use; a hand-edited class, open[] or outcome fails here (NC6).
  // #11: the policy_stop / transport_exhausted exemption never covers a v2 artifact that claims READY / converged.
  const claimsReady = planArtifact.verdict === 'READY' || planArtifact.policy_reason === 'converged_no_open_blockers';
  const planPolicyVersion = planArtifact.policy_version === undefined ? (planArtifact.convergence ? 2 : 1) : planArtifact.policy_version;
  const planCap = repairRecheck.generationCapFor(planPolicyVersion, 'plan');
  if (planPolicyVersion === 2 && Number.isInteger(planArtifact.generation) && planArtifact.generation > planCap) {
    console.error(`plan receipt generation ${planArtifact.generation} exceeds the plan cap ${planCap}`);
    process.exit(1);
  }
  if (planPolicyVersion === 2 && Number.isInteger(planArtifact.generation) && planArtifact.generation >= 3) {
    if (seatFiles.verdicts.length > 0) {
      console.error(`plan generation ${planArtifact.generation} reviews one seat; --seat-verdicts adds more`);
      process.exit(1);
    }
    const seatError = planConvergence.verifySeatSelection(planArtifact, { depth0Family: familyGate.DEPTH0_FAMILY });
    if (seatError) {
      console.error(`seat_selection: ${seatError}`);
      process.exit(1);
    }
  }
  if (planArtifact.policy_version === 2 && planArtifact.convergence === undefined
      && (claimsReady || !['policy_stop', 'transport_exhausted'].includes(planArtifact.transport_status))) {
    console.error('rederive_input_missing: a policy_version 2 plan artifact must carry its convergence block');
    process.exit(1);
  }
  if (planArtifact.convergence !== undefined) {
    const block = planArtifact.convergence;
    if (!block || typeof block !== 'object' || Array.isArray(block)) {
      console.error('convergence block must be a JSON object');
      process.exit(1);
    }
    if (block.generation !== planArtifact.generation) {
      console.error(`convergence block generation ${block.generation} != artifact generation ${planArtifact.generation}`);
      process.exit(1);
    }
    const checkedConvergence = loopConvergence.verifyConvergenceBlock(block, { loopKind: 'plan' });
    if (!checkedConvergence.ok) {
      console.error(`convergence block does not re-derive (rederive_mismatch): ${checkedConvergence.mismatches.join('; ')}`);
      process.exit(1);
    }
    // The block's inputs must reconcile with the artifact's findings and the dispositions file, or a recorded block
    // could drop a rejected candidate and still re-derive cleanly from its own (self-attested) inputs.
    {
      const blockIds = new Set((block.findings || []).map((row) => row.id));
      const artifactIds = new Set(artifactFindingMap.keys());
      const fail = (why) => {
        console.error(`rederive_mismatch: convergence block does not reconcile with the plan artifact and dispositions: ${why}`);
        process.exit(1);
      };
      for (const id of artifactIds) if (!blockIds.has(id)) fail(`finding ${id} is missing from the block`);
      for (const id of blockIds) if (!artifactIds.has(id)) fail(`block row ${id} is not a finding of the artifact`);
      const rejected = new Set(block.new_rejected_ids || []);
      const pending = new Set(block.pending_ids || []);
      const openIds = new Set(((block.open || {}).items || []).map((item) => item.id));
      const blockRowById = new Map((block.findings || []).map((row) => [row.id, row]));
      for (const row of block.findings || []) {
        const ruled = (dispMap.get(row.id) || {}).disposition;
        if (row.disposition && row.disposition !== ruled) fail(`block row ${row.id} records disposition ${row.disposition}, dispositions say ${ruled}`);
      }
      for (const id of rejected) {
        const finding = artifactFindingMap.get(id);
        if (!finding || finding.candidate_blocker !== true || (dispMap.get(id) || {}).disposition !== 'rejected') {
          fail(`new_rejected_id ${id} is not a candidate blocker rejected in the dispositions`);
        }
      }
      for (const [id, finding] of artifactFindingMap) {
        if (finding.candidate_blocker !== true) continue;
        const ruled = (dispMap.get(id) || {}).disposition;
        if (ruled === 'rejected' && !rejected.has(id) && !pending.has(id)) fail(`rejected candidate ${id} is in neither new_rejected_ids nor pending_ids`);
        if (ruled === 'accepted_blocker' && !pending.has(id)) {
          const row = blockRowById.get(id) || {};
          if (row.severity !== 'blocking') fail(`accepted candidate ${id} is not marked blocking in the block (severity ${row.severity})`);
          const placed = (row.class === 'new' && openIds.has(id))
            || (row.class === 're_raised' && row.joins !== undefined && openIds.has(row.joins))
            || row.class === 'out_of_scope';
          if (!placed) fail(`accepted candidate ${id} is neither open nor pending in the block`);
        }
      }
    }
    // A v2 artifact that claims READY (or the converged reason) must carry a block that re-derives to converged.
    // #12: a block with the outer policy_version removed is judged as v2.
    if ((planArtifact.policy_version === undefined ? (planArtifact.convergence ? 2 : 1) : planArtifact.policy_version) === 2
        && (planArtifact.verdict === 'READY' || planArtifact.policy_reason === 'converged_no_open_blockers')
        && checkedConvergence.derived.outcome !== 'converged') {
      console.error(`rederive_mismatch: policy_version 2 artifact claims ${planArtifact.verdict} / ${planArtifact.policy_reason} but its convergence block re-derives to outcome '${checkedConvergence.derived.outcome}', not converged`);
      process.exit(1);
    }
    // The prior checks the block recomputes from must come from recorded evidence (answering seat, snapshot, raw answer),
    // not from the block's own say-so.
    if (block.generation >= 2 && Array.isArray(block.prior_blockers) && block.prior_blockers.length > 0 && block.prior_checks != null) {
      if (!block.prior_check_evidence) {
        console.error('rederive_input_missing: convergence block has prior_checks but no prior_check_evidence (seat, snapshot, raw answer)');
        process.exit(1);
      }
      const evidence = planConvergence.validatePriorChecks(block.prior_check_evidence, {
        planSha256: planArtifact.plan_sha256,
        priorBlockers: block.prior_blockers,
        depth0Family: familyGate.DEPTH0_FAMILY,
      });
      if (!evidence.results) {
        console.error(`rederive_mismatch: prior_check_evidence is invalid: ${evidence.error}`);
        process.exit(1);
      }
      const answered = new Map(evidence.results.map((row) => [row.id, row.status]));
      const seenIds = new Set();
      for (const row of block.prior_checks) {
        if (seenIds.has(row.id)) {
          console.error(`rederive_mismatch: prior check ${row.id} appears more than once in the convergence block`);
          process.exit(1);
        }
        seenIds.add(row.id);
        const raw = answered.get(row.id);
        if (raw !== row.status && !(raw === 'fixed' && row.status === 'not_fixed')) {
          console.error(`rederive_mismatch: prior check ${row.id} recorded ${row.status}, the recorded raw answer says ${raw}`);
          process.exit(1);
        }
      }
      if (seenIds.size !== answered.size) {
        console.error(`rederive_mismatch: convergence block prior_checks cover ${seenIds.size} of the ${answered.size} blockers in the recorded raw answer`);
        process.exit(1);
      }
      // #10: prior_checks must cover every prior blocker, not only what the raw answer happens to list.
      for (const pb of block.prior_blockers) {
        if (!seenIds.has(pb.id)) {
          console.error(`rederive_mismatch: convergence block prior_checks omit prior blocker ${pb.id}`);
          process.exit(1);
        }
      }
    }
  }

  if (flags['pm-freeze'] !== undefined || flags['receipt-out'] !== undefined) {
    writePmFreezeReceipt(flags, planArtifact, computedPlanSha);
  }

  process.exit(0);
}

const CAP_POLICY_REASONS = new Set([
  'generation_cap_with_accepted_blockers',
  'generation_cap_requires_depth_0_adjudication',
]);

// --min-families is trusted configuration only (the CLI flag). The artifact cannot name its own bar.
function resolveMinFamilies(flags) {
  if (flags['min-families'] === undefined) return null;
  const raw = flags['min-families'];
  const str = typeof raw === 'string' ? raw : String(raw);
  if (!CANONICAL_POSITIVE_INT_RE.test(str)) {
    console.error(`Invalid --min-families value '${raw}': must be a canonical positive integer (e.g. '1', '2', '3'; no zero, negatives, signs, decimals, or trailing characters)`);
    process.exit(1);
  }
  return parseInt(str, 10);
}

// Verdicts produced on another seat. Each entry is a trust-boundary record: runner, model, status
// "reviewed", plan_sha256 equal to this artifact, source a fleet message id or task id (ULID).
function loadSeatVerdictFiles(flags, planArtifact, own) {
  if (flags['seat-verdicts'] === undefined) return { verdicts: [], findings: [] };
  const planSha = planArtifact.plan_sha256;
  const paths = flags['seat-verdicts'];
  if (!Array.isArray(paths) || paths.length === 0) {
    console.error('--seat-verdicts needs a file path (repeat the flag or pass a comma-separated list)');
    process.exit(1);
  }
  const merged = [];
  const findings = [];
  for (const file of paths) {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      console.error(`Failed to read or parse --seat-verdicts '${file}': ${err.message}`);
      process.exit(1);
    }
    const delivered = parsed && parsed.artifact_type === 'plan_review_artifact';
    if (delivered) {
      for (const field of ['logical_plan_id', 'plan_sha256', 'rubric_sha256']) {
        if (parsed[field] !== planArtifact[field]) {
          console.error(`--seat-verdicts '${file}': ${field} does not match the primary artifact`);
          process.exit(1);
        }
      }
      if (parsed.transport_status !== 'complete') {
        console.error(`--seat-verdicts '${file}': transport_status must be complete`);
        process.exit(1);
      }
      if (!Array.isArray(parsed.findings)) {
        console.error(`--seat-verdicts '${file}': findings must be an array`);
        process.exit(1);
      }
      if (!Array.isArray(parsed.reviewer_verdicts) || parsed.reviewer_verdicts.length === 0) {
        console.error(`--seat-verdicts '${file}': reviewer_verdicts must be a non-empty array`);
        process.exit(1);
      }
      findings.push(parsed.findings);
    }
    const list = Array.isArray(parsed) ? parsed
      : (parsed && typeof parsed === 'object' && Array.isArray(parsed.reviewer_verdicts) ? parsed.reviewer_verdicts : null);
    if (!list) {
      console.error(`--seat-verdicts '${file}' must be a JSON array or an object with a reviewer_verdicts array`);
      process.exit(1);
    }
    for (const entry of list) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        console.error(`--seat-verdicts '${file}': an entry is not an object`);
        process.exit(1);
      }
      if (familyGate.isConsultResult(entry)) {
        console.error(`--seat-verdicts '${file}': consult result (role consult / same_family_opinion) is not a reviewed seat`);
        process.exit(1);
      }
      if ((!delivered || entry.status !== undefined) && entry.status !== 'reviewed') {
        console.error(`--seat-verdicts '${file}': status must be "reviewed" (got '${entry.status}')`);
        process.exit(1);
      }
      if (typeof entry.runner !== 'string' || entry.runner.trim() === '' || typeof entry.model !== 'string' || entry.model.trim() === '') {
        console.error(`--seat-verdicts '${file}': each entry needs a non-empty runner and model`);
        process.exit(1);
      }
      if ((!delivered || entry.plan_sha256 !== undefined) && entry.plan_sha256 !== planSha) {
        console.error(`--seat-verdicts '${file}': plan_sha256 '${entry.plan_sha256}' does not match the artifact plan_sha256 '${planSha}'`);
        process.exit(1);
      }
      if (!delivered && (typeof entry.source !== 'string' || !familyGate.FLEET_MESSAGE_ULID.test(entry.source))) {
        console.error(`--seat-verdicts '${file}': source must be a non-empty fleet message id or task id (26-char ULID)`);
        process.exit(1);
      }
    }
    // Per file, before merge. The artifact's own non-Claude seat must not launder a Claude-only file.
    if (!familyGate.seatFileEstablishesNonClaude(list)
        && !(delivered && familyGate.evaluatePlan(own).cross_family)) {
      console.error(`--seat-verdicts '${file}': each seat file must itself include a reviewed seat of a known non-Claude family (got only [${familyGate.evaluatePlan(list).seat_families.join(', ')}]); a Claude-only file is refused and is not merged`);
      process.exit(1);
    }
    merged.push(...list);
  }
  return { verdicts: merged, findings };
}

function writePmFreezeReceipt(flags, planArtifact, computedPlanSha) {
  if (flags['receipt-out'] !== undefined && flags['pm-freeze'] === undefined) {
    console.error('--receipt-out is only valid with --pm-freeze');
    process.exit(1);
  }
  const raw = flags['pm-freeze'];
  if (typeof raw !== 'string') {
    console.error('--pm-freeze needs <pm-message-id>:<plan-sha256>');
    process.exit(1);
  }
  const idx = raw.indexOf(':');
  const messageId = idx === -1 ? '' : raw.slice(0, idx);
  const frozenSha = idx === -1 ? '' : raw.slice(idx + 1);
  if (!familyGate.FLEET_MESSAGE_ULID.test(messageId)) {
    console.error(`--pm-freeze message id '${messageId}' is not a 26-char ULID`);
    process.exit(1);
  }
  if (frozenSha !== planArtifact.plan_sha256 || frozenSha !== computedPlanSha) {
    console.error(`--pm-freeze plan_sha256 '${frozenSha}' does not match the artifact plan_sha256 '${planArtifact.plan_sha256}'`);
    process.exit(1);
  }
  // Branch on the frozen policy version. Version 1 (historical, no policy_version): cap reasons or a passed repair
  // recheck at generation 2. Version 2: the re-derived outcome, generation and reason must agree exactly.
  // #12: a v1 artifact never carries a convergence block, so a block with the outer policy_version removed is judged as v2.
  const version = planArtifact.policy_version === undefined ? (planArtifact.convergence ? 2 : 1) : planArtifact.policy_version;
  let allowed = false;
  let capGateApplied = false;
  if (version === 1) {
    allowed = CAP_POLICY_REASONS.has(planArtifact.policy_reason)
      || (planArtifact.policy_reason === 'generation_cap_repair_recheck_passed'
        && Number.isInteger(planArtifact.generation) && planArtifact.generation === 2
        && planArtifact.recheck && planArtifact.recheck.status === 'passed');
  } else if (version === 2 && Number.isInteger(planArtifact.generation) && planArtifact.convergence) {
    const rederived = loopConvergence.verifyConvergenceBlock(planArtifact.convergence, { loopKind: 'plan' });
    if (rederived.ok && planArtifact.convergence.generation === planArtifact.generation) {
      const outcome = rederived.derived.outcome;
      const handoff = rederived.derived.handoff_reason;
      if (outcome === 'diverging') allowed = planArtifact.policy_reason === 'diverging' && planArtifact.generation >= 3;
      else if (outcome === 'cap' && handoff === 'caller_generation_cap') allowed = planArtifact.policy_reason === handoff || CAP_POLICY_REASONS.has(planArtifact.policy_reason);
      else if (outcome === 'cap' && handoff) allowed = planArtifact.policy_reason === handoff;
      else if (outcome === 'cap') {
        const planCap = repairRecheck.generationCapFor(2, 'plan');
        allowed = planArtifact.generation === planCap && CAP_POLICY_REASONS.has(planArtifact.policy_reason);
      }
    }
  }
  if (allowed && version === 2 && planArtifact.convergence) {
    const planCap = repairRecheck.generationCapFor(2, 'plan');
    const openCount = planArtifact.convergence.open && planArtifact.convergence.open.count;
    const handoff = planArtifact.convergence.handoff_reason;
    if (planArtifact.generation >= planCap && openCount > 0 && !handoff) {
      const action = planArtifact.cap_action || planArtifact.convergence.cap_action;
      const ruling = planArtifact.cap_ruling;
      if (action !== 'split_or_rewrite') {
        console.error('plan cap with open findings needs cap_action split_or_rewrite');
        process.exit(1);
      }
      if (!ruling || (ruling.action !== 'split_plan' && ruling.action !== 'rewrite_plan') || typeof ruling.reason !== 'string' || ruling.reason.trim() === '') {
        console.error('plan cap with open findings needs cap_ruling.action split_plan or rewrite_plan and a non-empty reason');
        process.exit(1);
      }
      capGateApplied = true;
    }
  }
  if (!allowed) {
    const planCap = repairRecheck.generationCapFor(version === 1 ? 1 : 2, 'plan');
    console.error(`--pm-freeze is only allowed at the frozen policy version's own handoff, such as the generation cap (version ${version}; version 1: generation_cap_with_accepted_blockers / generation_cap_requires_depth_0_adjudication or a passed repair recheck at generation 2; version 2: generation ${planCap} with re-derived outcome cap and a cap reason, outcome diverging at generation >= 3 with reason diverging, or a handoff_reason that the convergence block re-derives and the policy_reason repeats; got '${planArtifact.policy_reason}' at generation ${planArtifact.generation})`);
    process.exit(1);
  }
  if (flags['receipt-out'] !== undefined) {
    const outPath = flags['receipt-out'];
    if (typeof outPath !== 'string') {
      console.error('--receipt-out needs a file path');
      process.exit(1);
    }
    const body = {
      receipt_type: 'plan_depth0_freeze',
      pm_message_id: messageId,
      frozen_plan_sha256: frozenSha,
      logical_plan_id: planArtifact.logical_plan_id,
      generation: planArtifact.generation,
    };
    if (capGateApplied) {
      body.cap_action = planArtifact.cap_action || planArtifact.convergence.cap_action;
      body.cap_ruling = { action: planArtifact.cap_ruling.action, reason: planArtifact.cap_ruling.reason };
    }
    try {
      fs.writeFileSync(outPath, `${JSON.stringify(body, null, 2)}\n`);
    } catch (err) {
      console.error(`Failed to write --receipt-out '${outPath}': ${err.message}`);
      process.exit(1);
    }
  }
}

const CANONICAL_POSITIVE_INT_RE = /^[1-9][0-9]*$/;

// Item 2 / d2-seat-receipt-forgery: the minimum reviewed-seat count is taken ONLY from
// trusted configuration (a CLI flag or an environment variable) — never from the receipt
// under test, which would otherwise let a forger ship its own passing threshold alongside
// the forged evidence. With no configuration supplied, the default is "all seats".
// The configured value, when present, must be a canonical positive integer string
// (no leading zeros, no sign, no trailing junk) — parseInt() alone would silently accept
// '3x' as 3 or '-1' as -1, so this is validated up front, before any generation validation.
function resolveConfiguredMinSeats(flags) {
  let raw;
  let source;
  if (flags['min-reviewed-seats'] !== undefined) {
    raw = flags['min-reviewed-seats'];
    source = '--min-reviewed-seats';
  } else if (flags['min-seats'] !== undefined) {
    raw = flags['min-seats'];
    source = '--min-seats';
  } else if (flags['min_reviewed_seats'] !== undefined) {
    raw = flags['min_reviewed_seats'];
    source = '--min_reviewed_seats';
  } else if (process.env.AUTOPILOT_MIN_REVIEWED_SEATS !== undefined) {
    raw = process.env.AUTOPILOT_MIN_REVIEWED_SEATS;
    source = 'AUTOPILOT_MIN_REVIEWED_SEATS';
  } else {
    return null;
  }

  const str = typeof raw === 'string' ? raw : String(raw);
  if (!CANONICAL_POSITIVE_INT_RE.test(str)) {
    console.error(`Invalid ${source} value '${raw}': must be a canonical positive integer (e.g. '1', '2', '3'; no zero, negatives, signs, decimals, or trailing characters)`);
    process.exit(1);
  }
  return parseInt(str, 10);
}

// opts.packetSet ({ set, id, sha256, paths }) is passed only by the set check (validatePacketSet) — an
// in-process parameter, never a CLI flag. A receipt whose chain carries `packet` covers only that
// packet's files, so it must not pass as a whole-range receipt on its own.
// Thrown in place of process.exit while validatePacketSet runs a packet's Mode A in-process. Every catch
// inside validateModeA re-throws it, otherwise a catch that wraps a process.exit would swallow the exit and
// report a misleading second error. (Chosen over one child process per packet: the packet context stays an
// in-process parameter, not a CLI flag a caller could pass to a lone receipt.)
class ExitSignal { constructor(code) { this.code = code; } }

// The one rule for "the branch moved past the last reviewed head": the move is tolerated only when EVERY
// changed path is an allowlisted exclusion or a sidecar (CHANGELOG.md, projects index). Mode A step (5) and
// the --chain tail check both call this, so the two can never diverge.
function pathsMovedAfterHead(repoRoot, range, consumerAllowlist) {
  // --no-renames: a rename shows only its destination otherwise (and diff.renames in the user's git config
  // decides), so a reviewed product file moved onto an allowlisted path would list only the allowed path.
  const diffRes = spawnSync('git', ['diff', '--no-renames', '--name-only', range], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  const changedPaths = (diffRes.stdout || '')
    .split('\n')
    .map((p) => p.trim())
    .filter(Boolean);
  const sidecarAllowed = (p) => p === 'CHANGELOG.md' || p === LAYOUT.pathFor(repoRoot, 'projects_index');
  const blocked = changedPaths.filter((p) => !(isPathspecAllowed(p, consumerAllowlist, repoRoot) || sidecarAllowed(p)));
  return { changedPaths, blocked, allAllowed: diffRes.status === 0 && blocked.length === 0 };
}

// Post-head ledger (BL-0377). At the generation cap the branch tip may sit past the last reviewed head. The ledger
// DECLARES every own commit past the head, the paths it touched and how depth-0 verified it; this function
// re-derives the commit list and the paths with git and compares. Nothing in the ledger is trusted (ADR-0001):
// no hash, no signature, an unlisted commit or path is a failure.
// Scope ("the branch's own commits"): `git rev-list --no-merges <head>..<tip> ^<target>`, where <target> is what the
// branch merges into (--post-head-target, normally origin/develop). Commits that arrived by merging the target
// into the branch are reachable from the target and are not listed: another phase reviewed them.
// The target is the caller's choice, so it is not trusted: it is resolved to a sha once, and must be a line the
// branch grew from (phase-base is its ancestor) that does not yet contain the work (the last reviewed head is NOT
// its ancestor, which also rules out a target at or past the tip or any post-head commit). Otherwise `^target` would
// subtract the branch's own commits and an empty ledger would pass.
// A merge commit M in that range is listed only when it carries content of its own: the paths where M's tree
// differs from git's own automatic re-merge of M's two parents (`git diff-tree --remerge-diff`). That covers
// conflict resolutions, evil merges, taking one side whole (--ours/--theirs, -X, -s ours) and mixed hunks, none of
// which `--cc` lists when the result equals one parent. Then M must be listed under its own sha and its paths must
// cover that list. A clean merge (empty list) needs no entry. A merge with more than two parents fails closed.
// --remerge-diff (not `git merge-tree --write-tree`) because git runs it in a temporary object directory: the
// check leaves no objects in the repository it inspects.
const POST_HEAD_LEDGER_SCHEMA = 'post-head-ledger/1';
// The merge target's mainline is resolved from repo config / origin/HEAD / origin/develop / origin/main,
// never chosen by a CLI flag (a caller-chosen ref would let target=ref=side vouch for itself).
function resolveMainlineRef(git) {
  const cfg = git(['config', '--get', 'autopilot.trunk']);
  if (cfg.status === 0 && cfg.stdout.trim()) {
    const val = cfg.stdout.trim();
    if (git(['rev-parse', '--verify', '--quiet', '--end-of-options', `${val}^{commit}`]).status === 0) return val;
  }
  const sym = git(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']);
  if (sym.status === 0 && sym.stdout.trim()) {
    const ref = sym.stdout.trim();
    if (git(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]).status === 0) return ref;
  }
  for (const ref of ['refs/remotes/origin/develop', 'refs/remotes/origin/main']) {
    if (git(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]).status === 0) return ref;
  }
  return null;
}
function checkPostHeadLedger({ ledgerFile, repoRoot, phase, branch, head, tip, target, phaseBase }) {
  const problems = [];
  const git = (args) => spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8', maxBuffer: 1 << 28 });
  const nul = (r) => r.stdout.split('\0').filter(Boolean); // -z output: no C-quoting of unusual path names
  if (typeof target !== 'string' || !target) {
    return ['--post-head-target <ref> is required with --post-head-ledger (the merge target, normally origin/develop; own commits are head..tip not reachable from it)'];
  }
  const tg = git(['rev-parse', '--verify', '--end-of-options', `${target}^{commit}`]);
  if (tg.status !== 0) return [`--post-head-target '${target}' does not resolve to a commit`];
  const targetSha = tg.stdout.trim(); // every later git call uses the sha, never the movable name
  let ledger;
  try {
    ledger = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
  } catch (e) {
    return [`post-head ledger '${ledgerFile}' cannot be read or parsed: ${e.message}`];
  }
  if (!ledger || typeof ledger !== 'object' || Array.isArray(ledger)) return [`post-head ledger '${ledgerFile}' is not a JSON object`];
  if (ledger.schema !== POST_HEAD_LEDGER_SCHEMA) problems.push(`post-head ledger schema is '${ledger.schema}' (expected '${POST_HEAD_LEDGER_SCHEMA}')`);
  if (ledger.phase !== phase) problems.push(`post-head ledger phase '${ledger.phase}' does not match --phase '${phase}'`);
  if (ledger.reviewed_head !== head) problems.push(`post-head ledger reviewed_head '${ledger.reviewed_head}' is not the last finalized head '${head}'`);
  if (typeof ledger.ruling !== 'string' || !ledger.ruling.trim()) problems.push('post-head ledger ruling is missing or empty (the PM ruling id or text for exceeding the generation cap)');
  if (!Array.isArray(ledger.commits)) return problems.concat('post-head ledger commits is not an array');

  if (git(['merge-base', '--is-ancestor', '--end-of-options', head, tip]).status !== 0) {
    return problems.concat(`last reviewed head ${head} is not an ancestor of '${branch}' (${tip})`);
  }
  if (git(['merge-base', '--is-ancestor', '--end-of-options', head, targetSha]).status === 0) {
    return problems.concat(`--post-head-target '${target}' (${targetSha}) already contains the last reviewed head ${head}: it is the tip, the branch, or a line that took work from it, and would hide the branch's own commits; give the line the branch merges into as it was before this work`);
  }
  if (git(['merge-base', '--is-ancestor', '--end-of-options', phaseBase, targetSha]).status !== 0) {
    return problems.concat(`--post-head-target '${target}' (${targetSha}) does not descend from --phase-base ${phaseBase}: it is not the line the branch grew from`);
  }
  // The target must be on the merge target's mainline. A side branch cut from the phase base passes both rules above,
  // and `^side` would then subtract an unreviewed commit that was merged into the branch.
  const mainlineRef = resolveMainlineRef(git);
  if (!mainlineRef) return problems.concat('no mainline ref found (checked autopilot.trunk, origin/HEAD, origin/develop, origin/main): run git fetch origin first');
  const tr = git(['rev-parse', '--verify', '--end-of-options', `${mainlineRef}^{commit}`]);
  if (tr.status !== 0) return problems.concat(`${mainlineRef} does not resolve to a commit: run git fetch origin first`);
  const mainline = git(['rev-list', '--first-parent', '-z', tr.stdout.trim()]);
  if (mainline.status !== 0) return problems.concat(`git rev-list --first-parent ${mainlineRef} failed: ${mainline.stderr || 'unknown error'}`);
  if (!nul(mainline).includes(targetSha)) {
    return problems.concat(`--post-head-target '${target}' (${targetSha}) is not on the first-parent history of ${mainlineRef}: a side branch is not the line the branch merges into`);
  }
  const range = `${head}..${tip} ^${targetSha}`;
  const own = git(['rev-list', '--no-merges', '-z', `${head}..${tip}`, '--not', targetSha]);
  if (own.status !== 0) return problems.concat(`git rev-list --no-merges ${range} failed: ${own.stderr || 'unknown error'}`);
  const actual = nul(own);
  const mg = git(['rev-list', '--merges', '-z', `${head}..${tip}`, '--not', targetSha]);
  if (mg.status !== 0) return problems.concat(`git rev-list --merges ${range} failed: ${mg.stderr || 'unknown error'}`);
  // merge commits with content of their own: must be listed too
  const mergeOwn = new Map();
  for (const m of nul(mg)) {
    const pr = git(['rev-list', '--parents', '-n', '1', m]);
    if (pr.status !== 0) { problems.push(`git rev-list --parents ${m} failed: ${pr.stderr || 'unknown error'}`); continue; }
    const parents = pr.stdout.trim().split(/\s+/).slice(1);
    if (parents.length !== 2) { problems.push(`merge commit ${m} has ${parents.length} parents: the re-merge check supports exactly two (failing closed; split the merge or list the work in another way)`); continue; }
    const rm = git(['diff-tree', '--remerge-diff', '-z', '--no-renames', '--name-only', '--no-commit-id', '-r', m]);
    if (rm.status !== 0) { problems.push(`git diff-tree --remerge-diff ${m} failed (failing closed, not falling back to --cc; --remerge-diff needs git >= 2.36): ${rm.stderr || 'unknown error'}`); continue; }
    const ps = nul(rm);
    if (ps.length) mergeOwn.set(m, ps);
  }
  const expected = new Set([...actual, ...mergeOwn.keys()]);

  const seen = new Set();
  const byListed = new Map();
  ledger.commits.forEach((c, i) => {
    const at = `post-head ledger commits[${i}]`;
    if (!c || typeof c !== 'object' || typeof c.sha !== 'string') { problems.push(`${at} has no sha string`); return; }
    if (seen.has(c.sha)) { problems.push(`${at}: sha ${c.sha} is listed twice`); return; }
    seen.add(c.sha);
    if (!expected.has(c.sha)) problems.push(`${at}: sha ${c.sha} is not an own commit in ${range} (extra entry, abbreviated sha, a commit the target already has, or a merge that equals git's own re-merge)`);
    if (!Array.isArray(c.paths) || c.paths.some((p) => typeof p !== 'string' || !p)) { problems.push(`${at} (${c.sha}): paths is not an array of non-empty strings`); return; }
    if (typeof c.verification !== 'string' || !c.verification.trim()) problems.push(`${at} (${c.sha}): verification is empty (state how depth-0 verified it: red/green or mutation, with an evidence path)`);
    byListed.set(c.sha, c);
  });

  for (const sha of actual) {
    const entry = byListed.get(sha);
    if (!entry) { problems.push(`commit ${sha} is in ${range} but not in the post-head ledger (an unlisted post-head commit)`); continue; }
    const dt = git(['diff-tree', '--root', '-z', '--no-commit-id', '-r', '--no-renames', '--name-only', sha]);
    if (dt.status !== 0) { problems.push(`git diff-tree ${sha} failed: ${dt.stderr || 'unknown error'}`); continue; }
    const declared = new Set(entry.paths);
    for (const p of nul(dt)) {
      if (!declared.has(p)) problems.push(`commit ${sha} touched '${p}' which its ledger paths do not list`);
    }
  }
  for (const [m, ps] of mergeOwn) {
    const entry = byListed.get(m);
    if (!entry) { problems.push(`merge commit ${m} carries content of its own (conflict resolution or evil merge: ${ps.join(' ')}) but is not in the post-head ledger`); continue; }
    const declared = new Set(entry.paths);
    for (const p of ps) {
      if (!declared.has(p)) problems.push(`merge commit ${m} changed '${p}' on its own which its ledger paths do not list`);
    }
  }
  return problems;
}

function validateModeA(flags, opts = {}) {
  const packetSet = opts.packetSet || null;
  // Validated first, before any generation/chain validation runs — see resolveConfiguredMinSeats.
  const configuredMinSeats = resolveConfiguredMinSeats(flags);

  const ledgerDir = flags.ledger;
  const phase = flags.phase;
  const branch = flags.branch;
  const repoRoot = flags['repo-root'] ? path.resolve(flags['repo-root']) : process.cwd();
  const consumerAllowlist = loadConsumerExcludeAllowlist(repoRoot);

  if (!ledgerDir || !phase || !branch) {
    console.error('Mode A requires --ledger, --phase, and --branch');
    process.exit(1);
  }

  const receiptPath = path.join(ledgerDir, `receipt-${phase}.json`);
  let receipt;
  try {
    if (!fs.existsSync(receiptPath)) {
      console.error(`Receipt file not found: ${receiptPath}`);
      process.exit(1);
    }
    const content = fs.readFileSync(receiptPath, 'utf8');
    receipt = JSON.parse(content);
  } catch (err) {
    if (err instanceof ExitSignal) throw err; // in-process set check: an exit inside a try must reach runModeAInProcess
    console.error(`Failed to read or parse receipt file: ${err.message}`);
    process.exit(1);
  }

  if (!receipt || typeof receipt !== 'object') {
    console.error('Receipt content is not a valid object');
    process.exit(1);
  }

  if (receipt.kind === 'review') {
    const rawPhaseBase = typeof flags['phase-base'] === 'string' ? flags['phase-base'].trim() : '';
    if (!rawPhaseBase) {
      console.error('Review mode requires mandatory --phase-base <sha>');
      process.exit(1);
    }

    const reviewPhaseDir = path.join(ledgerDir, `review-${phase}`);
    const chainPath = path.join(reviewPhaseDir, 'chain.json');
    let chainOnDisk = [];
    try {
      if (!fs.existsSync(chainPath)) {
        console.error(`Chain file not found at ${chainPath}`);
        process.exit(1);
      }
      chainOnDisk = JSON.parse(fs.readFileSync(chainPath, 'utf8'));
    } catch (err) {
      if (err instanceof ExitSignal) throw err; // in-process set check: an exit inside a try must reach runModeAInProcess
      console.error(`Failed to read or parse ledger chain at ${chainPath}: ${err.message}`);
      process.exit(1);
    }

    if (!Array.isArray(chainOnDisk) || chainOnDisk.length === 0) {
      console.error('Ledger chain.json is empty or not an array');
      process.exit(1);
    }

    // Item 5: Deep chain equality with disk
    if (!Array.isArray(receipt.chain) || !deepEqual(receipt.chain, chainOnDisk)) {
      console.error('Receipt chain diverges from on-disk chain.json (different generations, dropped/reordered entries, or differing fields)');
      process.exit(1);
    }

    // Drive validation from disk: use chainOnDisk
    const chain = [...chainOnDisk];
    chain.sort((a, b) => (a.generation || 0) - (b.generation || 0));

    // Use stored phase base sha; if --phase-base is symbolic and resolves differently, error naming both shas.
    const firstEntryDisk = chain[0];
    const phaseBaseFile = path.join(ledgerDir, `phase-${phase}.base`);
    const storedBaseSha = fs.existsSync(phaseBaseFile)
      ? fs.readFileSync(phaseBaseFile, 'utf8').trim()
      : (firstEntryDisk && firstEntryDisk.base) || '';
    if (!/^[0-9a-f]{40}$/.test(rawPhaseBase)) {
      const revRes = spawnSync('git', ['rev-parse', '--verify', '--quiet', '--end-of-options', `${rawPhaseBase}^{commit}`], {
        cwd: repoRoot,
        encoding: 'utf8',
      });
      if (revRes.status !== 0 || !revRes.stdout.trim()) {
        console.error(`Failed to resolve --phase-base '${rawPhaseBase}' to a commit sha`);
        process.exit(1);
      }
      const resolvedBaseSha = revRes.stdout.trim();
      if (resolvedBaseSha !== storedBaseSha) {
        console.error(`--phase-base '${rawPhaseBase}' resolves to '${resolvedBaseSha}', which differs from stored phase base '${storedBaseSha}'`);
        process.exit(1);
      }
    } else if (rawPhaseBase !== storedBaseSha) {
      console.error(`Ledger chain first entry base '${storedBaseSha}' does not match expected phase-base '${rawPhaseBase}'`);
      process.exit(1);
    }
    const expectedBaseSha = storedBaseSha;
    if (!firstEntryDisk || firstEntryDisk.base !== expectedBaseSha) {
      console.error(`Ledger chain first entry base '${firstEntryDisk && firstEntryDisk.base}' does not match expected phase-base '${expectedBaseSha}'`);
      process.exit(1);
    }

    const packetEntries = chain.filter((e) => e && e.packet !== undefined);
    if (!packetSet && (receipt.packet !== undefined || packetEntries.length > 0)) {
      console.error(`Receipt for phase '${phase}' is a review-packet receipt: it covers only that packet's files, so it cannot stand for the whole range on its own — validate the set with --packets <packets.json>`);
      process.exit(1);
    }
    if (packetSet) {
      if (!receipt.packet || receipt.packet.set !== packetSet.set || receipt.packet.id !== packetSet.id) {
        console.error(`Receipt for phase '${phase}' does not name packet ${packetSet.set}/${packetSet.id} (receipt.packet: ${JSON.stringify(receipt.packet)})`);
        process.exit(1);
      }
    }

    const findingsByGeneration = new Map();
    const dispositionsByGeneration = new Map();
    // Seat ids whose sha-verified seat artifact says reviewed, per generation (cross-family rule input).
    const reviewedSeatIdsByGen = new Map();

    // Continuity is tracked against the last FINALIZED head, not the previous entry: an aborted
    // generation has no head (nothing advanced) and the loop continues the next generation from
    // the aborted one's base (hetero-review-loop.js collect, prevEntry.status === 'aborted').
    let expectedEntryBase = expectedBaseSha;

    for (let i = 0; i < chain.length; i++) {
      const entry = chain[i];
      if (entry.generation !== i + 1) {
        console.error(`Invalid generation order or gap in chain: expected generation ${i + 1}, got ${entry.generation}`);
        process.exit(1);
      }

      // first entry's base must equal expectedBaseSha, each later entry's base must equal the
      // last finalized head (== the aborted predecessor's base when the predecessor aborted)
      // BL-0389: an entry collected with --full-range records range_mode "full" and reviews the whole
      // phase range, so its base is the phase (generation 1) base, not the previous head. Absent
      // range_mode keeps the contiguity rule above. Any other range_mode value is not understood.
      if (entry.range_mode !== undefined && entry.range_mode !== 'full') {
        console.error(`Chain entry generation ${entry.generation} has unknown range_mode '${entry.range_mode}'`);
        process.exit(1);
      }
      const baseRuleExpected = (entry.range_mode === 'full' && i > 0) ? expectedBaseSha : expectedEntryBase;
      if (entry.base !== baseRuleExpected) {
        if (baseRuleExpected !== expectedEntryBase) {
          console.error(`Chain entry generation ${entry.generation} declares range_mode 'full' but base '${entry.base}' is not the phase base '${expectedBaseSha}'`);
        } else if (i === 0) {
          console.error(`First chain entry base '${entry.base}' does not match expected phase-base '${expectedBaseSha}'`);
        } else {
          console.error(`Chain broken at generation ${entry.generation}: base '${entry.base}' does not match previous head '${expectedEntryBase}'`);
        }
        process.exit(1);
      }

      // (3a) v2.36.3: an aborted generation is a recorded, non-reviewing attempt (<host> report:
      // a branch that moved during collection left the phase permanently un-receiptable). It is
      // accepted ONLY as evidence that nothing was reviewed: it must not be the last entry (the
      // phase needs a finalized generation after it — an abort can never stand in for a review),
      // it carries no head (checked above: the successor continues from the same base), and its
      // range.json, when present, must name the same base. No findings/dispositions/seats are
      // required or read, and review-chain-derive skips it (it closes nothing).
      if (entry.status === 'aborted') {
        if (i === chain.length - 1) {
          console.error(`Chain entry generation ${entry.generation} is 'aborted' and is the last entry: the phase has no finalized review after the abort`);
          process.exit(1);
        }
        if (Object.prototype.hasOwnProperty.call(entry, 'head')) { // any own head, even "" (review 🔵)
          console.error(`Chain entry generation ${entry.generation} is 'aborted' but carries a head '${entry.head}' (an aborted generation advances nothing)`);
          process.exit(1);
        }
        const abortedRangePath = path.join(reviewPhaseDir, `g${entry.generation}`, 'range.json');
        if (fs.existsSync(abortedRangePath)) {
          let abortedRange;
          try {
            abortedRange = JSON.parse(fs.readFileSync(abortedRangePath, 'utf8'));
          } catch (err) {
            if (err instanceof ExitSignal) throw err; // in-process set check: an exit inside a try must reach runModeAInProcess
            console.error(`Failed to read or parse range.json for aborted generation ${entry.generation}: ${err.message}`);
            process.exit(1);
          }
          if (abortedRange.base !== entry.base) {
            console.error(`range.json base mismatch for aborted generation ${entry.generation}`);
            process.exit(1);
          }
        }
        continue; // expectedEntryBase unchanged: the next generation continues from this base
      }

      // (3) every other entry's status must be "finalized"
      if (entry.status !== 'finalized') {
        console.error(`Chain entry generation ${entry.generation} status is '${entry.status}' (expected 'finalized')`);
        process.exit(1);
      }
      expectedEntryBase = entry.head;

      // Item 2 / d2-seat-receipt-forgery: seat coverage and the reviewed-seat count are
      // resolved further below, once the per-generation directory (gDir) is known and each
      // seat artifact can be read and sha-verified from disk — never trusted from chain-level
      // counts (reviewed_seats/total_seats) or from the receipt.

      const gDir = path.join(reviewPhaseDir, `g${entry.generation}`);

      // (4) read <ledger>/review-<phase>/g<generation>/range.json
      const rangePath = path.join(gDir, 'range.json');
      let rangeObj;
      try {
        if (!fs.existsSync(rangePath)) {
          console.error(`Missing range.json for generation ${entry.generation} at ${rangePath}`);
          process.exit(1);
        }
        rangeObj = JSON.parse(fs.readFileSync(rangePath, 'utf8'));
      } catch (err) {
        if (err instanceof ExitSignal) throw err; // in-process set check: an exit inside a try must reach runModeAInProcess
        console.error(`Failed to read or parse range.json for generation ${entry.generation}: ${err.message}`);
        process.exit(1);
      }

      if (rangeObj.base !== entry.base || rangeObj.head !== entry.head) {
        console.error(`range.json base/head mismatch for generation ${entry.generation}`);
        process.exit(1);
      }

      // A generation that folded a merged-in upstream reviewed <base tree>..head, not base..head: re-derive
      // that tree from the recorded upstream and use it as the diff base below.
      let diffBase = entry.base;
      if (rangeObj.folded_upstream !== undefined) {
        if (entry.range_mode === 'full') {
          console.error(`range.json of generation ${entry.generation} carries folded_upstream but the generation is range_mode 'full'`);
          process.exit(1);
        }
        const foldProblem = foldUpstream.verifyFold(repoRoot, entry.base, entry.head, rangeObj.folded_upstream);
        if (foldProblem) {
          console.error(`folded_upstream check failed for generation ${entry.generation}: ${foldProblem}`);
          process.exit(1);
        }
        diffBase = rangeObj.folded_upstream.base_tree;
      }

      // Packet generation: the packet record must be the one the set file defines, byte-pinned, and a
      // packet generation never carries exclusions (a packet slices by cover, not by leaving paths out).
      const hasExclusions = Array.isArray(rangeObj.excluded) && rangeObj.excluded.length > 0;
      if (packetSet) {
        const pk = entry.packet;
        if (!pk || pk.set !== packetSet.set || pk.id !== packetSet.id || pk.packets_sha256 !== packetSet.sha256 || !deepEqual(pk.paths, packetSet.paths)) {
          console.error(`Chain entry generation ${entry.generation} does not carry the packet record of ${packetSet.set}/${packetSet.id} as defined by the packets file`);
          process.exit(1);
        }
        if (!deepEqual(rangeObj.packet, pk)) {
          console.error(`range.json packet record differs from the chain entry for generation ${entry.generation}`);
          process.exit(1);
        }
        if (hasExclusions) {
          console.error(`Generation ${entry.generation} of packet ${packetSet.id} carries exclusions; a packet may not exclude paths`);
          process.exit(1);
        }
      }

      // Item 7: Exclusion allowlist enforcement
      if (hasExclusions || packetSet) {
        for (const pattern of (hasExclusions ? rangeObj.excluded : [])) {
          if (!isPathspecAllowed(pattern, consumerAllowlist, repoRoot)) {
            console.error(`ERROR: Exclude pathspec '${pattern}' is not permitted by allowlist`);
            process.exit(1);
          }
        }
        if (!rangeObj.full_range_sha256 || typeof rangeObj.full_range_sha256 !== 'string') {
          console.error(`Missing full_range_sha256 in range.json for generation ${entry.generation} with exclusions`);
          process.exit(1);
        }
        matchDiffFingerprint({
          run: (abbrev) => gitDiffForFingerprint(repoRoot, [`${diffBase}..${entry.head}`], abbrev),
          expected: rangeObj.full_range_sha256,
          generation: entry.generation,
          gitFailLabel: 'git diff (full range) failed',
          field: 'full_range_sha256',
        });
        if (entry.full_range_sha256 && entry.full_range_sha256 !== rangeObj.full_range_sha256) {
          console.error(`Chain entry full_range_sha256 mismatch for generation ${entry.generation}`);
          process.exit(1);
        }
      }

      // git diff <base>..<head> with maxBuffer 64MB and negative pathspecs if rangeObj.excluded exists.
      // --full-index first; core.abbrev 7..12 only when that fingerprint misses (old receipts).
      const diffTail = [`${diffBase}..${entry.head}`];
      if (hasExclusions) {
        diffTail.push('--');
        for (const pattern of rangeObj.excluded) {
          diffTail.push(`:!${pattern}`);
        }
      }
      const matchedDiff = matchDiffFingerprint({
        run: (abbrev) => {
          if (packetSet) {
            return { status: 0, stdout: reviewPackets.packetDiff(repoRoot, diffBase, entry.head, packetSet.paths, abbrev == null ? {} : { abbrev }) };
          }
          return gitDiffForFingerprint(repoRoot, diffTail, abbrev);
        },
        expected: rangeObj.diff_sha256,
        generation: entry.generation,
        gitFailLabel: 'git diff failed',
        field: 'diff_sha256',
      });
      if (typeof rangeObj.diff_bytes === 'number') {
        const gotBytes = Buffer.byteLength(matchedDiff.text, 'utf8');
        if (gotBytes !== rangeObj.diff_bytes) {
          console.error(`diff_bytes mismatch for generation ${entry.generation}: expected '${rangeObj.diff_bytes}', computed '${gotBytes}'`);
          process.exit(1);
        }
      }

      // Item 6: findings/seat sha verification
      const findingsPath = path.join(gDir, 'findings.json');
      const dispositionsPath = path.join(gDir, 'dispositions.json');

      if (!fs.existsSync(findingsPath)) {
        console.error(`Missing findings.json for finalized generation ${entry.generation} at ${findingsPath}`);
        process.exit(1);
      }
      if (!fs.existsSync(dispositionsPath)) {
        console.error(`Missing snapshotted dispositions.json for finalized generation ${entry.generation} at ${dispositionsPath}`);
        process.exit(1);
      }

      let findingsRaw;
      try {
        findingsRaw = fs.readFileSync(findingsPath);
      } catch (err) {
        if (err instanceof ExitSignal) throw err; // in-process set check: an exit inside a try must reach runModeAInProcess
        console.error(`Failed to read findings.json for generation ${entry.generation}: ${err.message}`);
        process.exit(1);
      }

      const computedFindingsSha = crypto.createHash('sha256').update(findingsRaw).digest('hex');
      if (!entry.findings_sha256 || computedFindingsSha !== entry.findings_sha256) {
        console.error(`findings_sha256 mismatch or missing for generation ${entry.generation}: expected '${entry.findings_sha256}', computed '${computedFindingsSha}'`);
        process.exit(1);
      }

      // Seat artifacts verification
      // Item 2 / d2-seat-receipt-forgery: exact seat-to-hash coverage for every seat listed in
      // this chain entry, reviewed status derived from each validated (sha-verified) seat
      // artifact on disk — never from chain-level counts or the receipt — and the minimum
      // reviewed-seat count enforced from trusted configuration only (default: all seats).
      if (!Array.isArray(entry.seats) || entry.seats.length === 0) {
        console.error(`Chain entry generation ${entry.generation} is missing a non-empty 'seats' array; cannot verify review coverage`);
        process.exit(1);
      }
      const entrySeatIds = entry.seats.map((s) => (s && typeof s === 'object' ? s.id : s));
      if (entrySeatIds.some((id) => typeof id !== 'string' || id.length === 0)) {
        console.error(`Chain entry generation ${entry.generation} has a seat with a missing or invalid id`);
        process.exit(1);
      }

      if (!entry.seat_artifact_sha256 || typeof entry.seat_artifact_sha256 !== 'object' || Array.isArray(entry.seat_artifact_sha256)) {
        console.error(`seat_artifact_sha256 missing or not an object for generation ${entry.generation}`);
        process.exit(1);
      }
      const shaKeys = Object.keys(entry.seat_artifact_sha256);
      if (shaKeys.length === 0) {
        console.error(`seat_artifact_sha256 is empty for generation ${entry.generation}; no seat evidence provided (forged empty-seat receipt)`);
        process.exit(1);
      }
      const sortedEntrySeatIds = [...entrySeatIds].sort();
      const sortedShaKeys = [...shaKeys].sort();
      const exactSeatCoverage = sortedEntrySeatIds.length === sortedShaKeys.length
        && sortedEntrySeatIds.every((id, idx) => id === sortedShaKeys[idx]);
      if (!exactSeatCoverage) {
        console.error(`seat_artifact_sha256 keys [${sortedShaKeys.join(', ')}] do not exactly match the seats [${sortedEntrySeatIds.join(', ')}] listed for generation ${entry.generation}`);
        process.exit(1);
      }

      let reviewedCount = 0;
      const reviewedIdSet = new Set();
      reviewedSeatIdsByGen.set(entry.generation, reviewedIdSet);
      for (const seatId of entrySeatIds) {
        const expectedSha = entry.seat_artifact_sha256[seatId];
        const seatFile = path.join(gDir, `seat-${seatId}.json`);
        if (!fs.existsSync(seatFile)) {
          console.error(`Missing seat artifact at ${seatFile} for generation ${entry.generation}`);
          process.exit(1);
        }
        const seatRaw = fs.readFileSync(seatFile);
        const computedSeatSha = crypto.createHash('sha256').update(seatRaw).digest('hex');
        if (computedSeatSha !== expectedSha) {
          console.error(`seat_artifact_sha256 mismatch for seat '${seatId}' in generation ${entry.generation}: expected '${expectedSha}', computed '${computedSeatSha}'`);
          process.exit(1);
        }
        let seatContent;
        try {
          seatContent = JSON.parse(seatRaw.toString('utf8'));
        } catch (err) {
          if (err instanceof ExitSignal) throw err; // in-process set check: an exit inside a try must reach runModeAInProcess
          console.error(`Failed to parse seat artifact ${seatFile} for generation ${entry.generation}: ${err.message}`);
          process.exit(1);
        }
        if (familyGate.isConsultResult(seatContent)) {
          console.error(`Seat artifact ${seatFile} for generation ${entry.generation} is a consult result (role consult / same_family_opinion), not a review: a consult opinion is advice and never counts as a reviewed seat`);
          process.exit(1);
        }
        if (seatContent && seatContent.status === 'reviewed') {
          reviewedCount++;
          reviewedIdSet.add(seatId);
        }
      }

      const requiredMinSeats = (configuredMinSeats !== null && !isNaN(configuredMinSeats))
        ? configuredMinSeats
        : entrySeatIds.length;
      if (reviewedCount < requiredMinSeats) {
        console.error(`Generation ${entry.generation} reviewed seats (${reviewedCount}) below minimum required (${requiredMinSeats})`);
        process.exit(1);
      }

      let dispBytes;
      try {
        dispBytes = fs.readFileSync(dispositionsPath);
      } catch (err) {
        if (err instanceof ExitSignal) throw err; // in-process set check: an exit inside a try must reach runModeAInProcess
        console.error(`Failed to read dispositions.json for generation ${entry.generation}: ${err.message}`);
        process.exit(1);
      }

      const dispSha256 = crypto.createHash('sha256').update(dispBytes).digest('hex');
      if (!entry.dispositions_sha256 || dispSha256 !== entry.dispositions_sha256) {
        console.error(`dispositions_sha256 mismatch for generation ${entry.generation}: expected '${entry.dispositions_sha256}', computed '${dispSha256}'`);
        process.exit(1);
      }

      // Item 4: Strict validation of findings.json and dispositions.json
      let findingsData;
      try {
        findingsData = JSON.parse(findingsRaw.toString('utf8'));
      } catch (err) {
        if (err instanceof ExitSignal) throw err; // in-process set check: an exit inside a try must reach runModeAInProcess
        console.error(`Failed to parse findings.json for generation ${entry.generation}: ${err.message}`);
        process.exit(1);
      }

      if (!findingsData || typeof findingsData !== 'object' || Array.isArray(findingsData) || !Array.isArray(findingsData.findings)) {
        console.error(`findings.json for generation ${entry.generation} must be a JSON object with a findings array`);
        process.exit(1);
      }

      const SEVERITY_WORDS = new Set(['Critical', 'Major', 'Minor', 'Suggestion']);
      const findingsList = findingsData.findings;
      const findingsMap = new Map();
      for (let j = 0; j < findingsList.length; j++) {
        const f = findingsList[j];
        if (!f || typeof f !== 'object' || Array.isArray(f)) {
          console.error(`Finding at index ${j} in generation ${entry.generation} is not an object`);
          process.exit(1);
        }
        if (typeof f.id !== 'string' || f.id.trim().length === 0) {
          console.error(`Finding at index ${j} in generation ${entry.generation} missing valid string id`);
          process.exit(1);
        }
        if (findingsMap.has(f.id)) {
          console.error(`Duplicate finding id '${f.id}' in generation ${entry.generation} findings.json`);
          process.exit(1);
        }
        if (!SEVERITY_WORDS.has(f.severity)) {
          console.error(`Finding '${f.id}' has invalid severity '${f.severity}' in generation ${entry.generation}`);
          process.exit(1);
        }
        findingsMap.set(f.id, f);
      }

      let dispData;
      try {
        dispData = JSON.parse(dispBytes.toString('utf8'));
      } catch (err) {
        if (err instanceof ExitSignal) throw err; // in-process set check: an exit inside a try must reach runModeAInProcess
        console.error(`Failed to parse dispositions.json for generation ${entry.generation}: ${err.message}`);
        process.exit(1);
      }

      if (!dispData || typeof dispData !== 'object' || Array.isArray(dispData) || !Array.isArray(dispData.findings)) {
        console.error(`dispositions.json for generation ${entry.generation} must be a JSON object with a findings array`);
        process.exit(1);
      }

      const allowedDispositions = new Set(['verified', 'refuted', 'deferred', 'downgraded']);
      const dispList = dispData.findings;
      const dispMap = new Map();
      for (let j = 0; j < dispList.length; j++) {
        const d = dispList[j];
        if (!d || typeof d !== 'object' || Array.isArray(d)) {
          console.error(`Disposition at index ${j} in generation ${entry.generation} is not an object`);
          process.exit(1);
        }
        if (typeof d.id !== 'string' || d.id.trim().length === 0) {
          console.error(`Disposition at index ${j} in generation ${entry.generation} missing valid string id`);
          process.exit(1);
        }
        if (dispMap.has(d.id)) {
          console.error(`Duplicate disposition id '${d.id}' in generation ${entry.generation} dispositions.json`);
          process.exit(1);
        }
        if (!allowedDispositions.has(d.disposition)) {
          console.error(`Disposition '${d.id}' has invalid disposition '${d.disposition}' in generation ${entry.generation}`);
          process.exit(1);
        }
        if (typeof d.rationale !== 'string' || d.rationale.trim().length === 0) {
          console.error(`Disposition '${d.id}' missing non-empty rationale string in generation ${entry.generation}`);
          process.exit(1);
        }
        dispMap.set(d.id, d);
      }

      // Gate rule A (G14): every Critical/Major finding of a generation whose chain entry carries disposition_schema 2 is verified,
      // refuted with kind + evidence, or downgraded with its fields. Earlier generations are not re-judged.
      if (enforcedBySchema(entry)) {
        for (const [fid, fnd] of findingsMap) {
          const d = dispMap.get(fid);
          const bad = d && (majorDispositionError(fnd, d) || downgradeMisuseError(fnd, d));
          if (bad) {
            console.error(`Generation ${entry.generation}: ${bad}`);
            process.exit(1);
          }
        }
      }

      // Check matching IDs: one entry per finding id, no extras, none missing
      for (const fid of findingsMap.keys()) {
        if (!dispMap.has(fid)) {
          console.error(`Dispositions missing finding id '${fid}' in generation ${entry.generation}`);
          process.exit(1);
        }
      }
      for (const did of dispMap.keys()) {
        if (!findingsMap.has(did)) {
          console.error(`Dispositions contains unexpected finding id '${did}' in generation ${entry.generation}`);
          process.exit(1);
        }
      }

      findingsByGeneration.set(entry.generation, findingsList);
      let resList = [];
      if (dispData.resolutions !== undefined) {
        if (!Array.isArray(dispData.resolutions)) {
          console.error(`dispositions.json resolutions for generation ${entry.generation} must be an array`);
          process.exit(1);
        }
        for (const r of dispData.resolutions) {
          if (!r || typeof r !== 'object' || Array.isArray(r) || typeof r.id !== 'string' || r.id.trim().length === 0
              || typeof r.rationale !== 'string' || r.rationale.trim().length === 0) {
            console.error(`Malformed resolution entry in generation ${entry.generation} dispositions.json (needs string id and non-empty rationale)`);
            process.exit(1);
          }
        }
        resList = dispData.resolutions;
      }
      dispositionsByGeneration.set(entry.generation, { findings: dispList, resolutions: resList });
    }

    // Item 4: Call shared review-chain-derive routine. It discards chain-entry closed_findings
    // stamps in place (they are its output, BL-0092), so the on-disk stamps are snapshotted first
    // for the aborted-attribution scan below.
    const stampsOnDisk = chainOnDisk.map((e) => (e && Array.isArray(e.closed_findings) ? e.closed_findings.map((cf) => ({ ...cf })) : []));
    // BL-0384 (b): a receipt that carries a resolutions addendum is re-derived with it, but only after the
    // file's sha pin and every item are verified here against the chain and git (never trusted).
    let addendumItems = [];
    let baseOpen = null;
    if (receipt.resolutions_addendum !== undefined) {
      baseOpen = deriveReceiptState(chain, findingsByGeneration, dispositionsByGeneration).open_findings;
      const ra = receipt.resolutions_addendum;
      const expectRel = `review-${phase}/resolutions-addendum.json`;
      if (!ra || typeof ra !== 'object' || ra.path !== expectRel || typeof ra.sha256 !== 'string') {
        console.error(`Receipt resolutions_addendum is malformed (needs path '${expectRel}' and a sha256)`);
        process.exit(1);
      }
      let addBytes;
      try {
        addBytes = fs.readFileSync(path.join(ledgerDir, expectRel));
      } catch (err) {
        if (err instanceof ExitSignal) throw err;
        console.error(`Cannot read resolutions addendum ${expectRel}: ${err.message}`);
        process.exit(1);
      }
      if (crypto.createHash('sha256').update(addBytes).digest('hex') !== ra.sha256) {
        console.error(`Resolutions addendum ${expectRel} does not match the sha256 pinned in the receipt`);
        process.exit(1);
      }
      try {
        addendumItems = JSON.parse(addBytes.toString('utf8'));
      } catch (err) {
        if (err instanceof ExitSignal) throw err;
        console.error(`Resolutions addendum is not valid JSON: ${err.message}`);
        process.exit(1);
      }
      if (!Array.isArray(addendumItems) || addendumItems.length === 0) {
        console.error('Resolutions addendum must be a non-empty array');
        process.exit(1);
      }
      const gitQ = (args) => spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8' });
      const seenIds = new Set();
      for (const it of addendumItems) {
        const bad = (why) => {
          console.error(`Resolutions addendum entry '${it && it.id}': ${why}`);
          process.exit(1);
        };
        if (!it || typeof it !== 'object' || Array.isArray(it)) bad('is not an object');
        for (const k of ['id', 'rationale', 'fix_sha', 'reviewed_head']) {
          if (typeof it[k] !== 'string' || it[k].trim().length === 0) bad(`needs a non-empty string '${k}'`);
        }
        if (it.fix_sha.startsWith('-') || it.reviewed_head.startsWith('-')) bad('fix_sha/reviewed_head must be commit ids');
        if (seenIds.has(it.id)) bad('is listed twice');
        seenIds.add(it.id);
        if (!baseOpen.some((f) => f && f.id === it.id)) bad('names no open verified finding of the chain');
        if (!chain.some((e) => e && e.status === 'finalized' && e.head === it.reviewed_head)) {
          bad(`reviewed_head ${it.reviewed_head} is not the head of a finalized generation`);
        }
        let findingGen = 0;
        for (const e of chain) {
          if (!e || e.status !== 'finalized') continue;
          const raisedHere = (findingsByGeneration.get(e.generation) || []).some((f) => f && f.id === it.id);
          const dsp = dispositionsByGeneration.get(e.generation);
          const verifiedHere = dsp && dsp.findings.some((d) => d && d.id === it.id && d.disposition === 'verified');
          if (raisedHere && verifiedHere) findingGen = e.generation;
        }
        const raisedEntry = chain.find((e) => e && e.generation === findingGen);
        if (!raisedEntry || !raisedEntry.head) bad('cannot locate the generation that raised the finding');
        const fixRes = gitQ(['rev-parse', '--verify', '--quiet', `${it.fix_sha}^{commit}`]);
        if (fixRes.status !== 0 || !fixRes.stdout.trim()) bad(`fix_sha ${it.fix_sha} is not a commit in this repository`);
        const fixFull = fixRes.stdout.trim();
        if (gitQ(['merge-base', '--is-ancestor', '--end-of-options', fixFull, it.reviewed_head]).status !== 0) {
          bad(`fix_sha ${fixFull} is not an ancestor of reviewed_head ${it.reviewed_head}`);
        }
        // The lower bound is the raising generation's head (the code flagged), not its base; it implies the base bound.
        if (fixFull === raisedEntry.head || gitQ(['merge-base', '--is-ancestor', '--end-of-options', raisedEntry.head, fixFull]).status !== 0) {
          bad(`fix_sha ${fixFull} is not a strict descendant of the head ${raisedEntry.head} of generation ${findingGen}`);
        }
      }
    }
    const derivedState = deriveReceiptState(chain, findingsByGeneration, dispositionsByGeneration, addendumItems);
    if (derivedState.unmatched_resolutions.length > 0) {
      const u = derivedState.unmatched_resolutions[0];
      console.error(`Resolution '${u.id}' in generation ${u.generation} names no open verified finding of an earlier generation`);
      process.exit(1);
    }

    // v2.36.3 (<host>): no closure may be attributed to an aborted generation — it produced no
    // findings, so "closed by absence in generation N" is meaningless for an aborted N. Checked
    // on the receipt's own closed_findings BEFORE the equality comparison below so a receipt
    // written by the pre-v2.36.3 finalize (which did exactly this) is refused with a named
    // reason and the remedy, not a bare mismatch. The re-derived state is asserted too, as a
    // self-check on the derive routine.
    const abortedGens = new Set(chain.filter((e) => e.status === 'aborted').map((e) => e.generation));
    const namesAborted = (list) => (Array.isArray(list) ? list : [])
      .find((cf) => cf && abortedGens.has(cf.closed_by_generation));
    // The loop's finalize writes the stamps onto chain ENTRIES (chain[i].closed_findings), not a
    // top-level receipt field — the <host> ledger carries `{id, closed_by_generation: 3}` on its
    // g2 entry with g3 aborted — so the on-disk chain entries are scanned as well.
    const badReceiptClosure = namesAborted(receipt.closed_findings)
      || stampsOnDisk.map((l) => namesAborted(l)).find(Boolean);
    if (badReceiptClosure) {
      console.error(`Receipt/chain closed_findings attributes '${badReceiptClosure.id}' to generation ${badReceiptClosure.closed_by_generation}, which is aborted — an aborted generation reviewed nothing and can close nothing (stamp written before v2.36.3; run hetero-review-loop.js refinalize --generation <last> to re-derive)`);
      process.exit(1);
    }
    const badDerivedClosure = namesAborted(derivedState.closed_findings);
    if (badDerivedClosure) {
      console.error(`Re-derived closed_findings attributes '${badDerivedClosure.id}' to aborted generation ${badDerivedClosure.closed_by_generation} (derive routine defect)`);
      process.exit(1);
    }

    // Generation-cap repair recheck (hetero-review-loop.js recheck): when the last generation is at or past
    // generation 2 and both the receipt and the re-derived state say FIX-THEN-SHIP, a passed recheck artifact
    // of that generation, re-checked here field by field, stands in for SHIP-AS-IS. Its seat must be outside
    // the implementer's families and its repaired head must be on the branch; a tip past the reviewed head still
    // needs the post-head ledger below.
    let recheckAdopted = false;
    if (receipt.verdict === 'FIX-THEN-SHIP' && derivedState.verdict === 'FIX-THEN-SHIP') {
      const lastE = chain[chain.length - 1];
      const lastGenN = lastE && lastE.generation;
      const rcPath = path.join(reviewPhaseDir, `recheck-g${lastGenN}.json`);
      if (Number.isInteger(lastGenN) && lastGenN >= 2 && fs.existsSync(rcPath)) {
        const rbad = (msg) => { console.error(`Repair recheck ${rcPath} not adoptable: ${msg}`); process.exit(1); };
        let rc;
        try { rc = JSON.parse(fs.readFileSync(rcPath, 'utf8')); } catch (err) {
          if (err instanceof ExitSignal) throw err;
          rbad(`unreadable (${err.message})`);
        }
        const r = rc && rc.recheck;
        if (!rc || rc.artifact_type !== 'code_review_recheck') rbad(`artifact_type is ${JSON.stringify(rc && rc.artifact_type)}`);
        if (rc.phase !== phase) rbad(`phase ${JSON.stringify(rc.phase)} != ${JSON.stringify(phase)}`);
        if (rc.generation !== lastGenN) rbad(`generation ${rc.generation} != last chain generation ${lastGenN}`);
        if (rc.verdict !== 'SHIP-AS-IS' || rc.policy_reason !== 'generation_cap_repair_recheck_passed') rbad(`verdict/policy_reason ${rc.verdict}/${rc.policy_reason}`);
        if (!r || r.status !== 'passed') rbad(`recheck.status is ${JSON.stringify(r && r.status)}`);
        if (rc.reviewed_head !== lastE.head) rbad(`reviewed_head ${rc.reviewed_head} != last generation head ${lastE.head}`);
        if (!Array.isArray(r.not_fixed_ids) || r.not_fixed_ids.length > 0) rbad('not_fixed_ids is not empty');
        if (!Array.isArray(r.refutation_failed_ids) || r.refutation_failed_ids.length > 0) rbad('refutation_failed_ids is not empty');
        const results = new Map();
        for (const x of (Array.isArray(r.results) ? r.results : [])) {
          if (!x || typeof x.id !== 'string' || results.has(x.id)) rbad(`results entry ${JSON.stringify(x && x.id)} is missing or duplicated`);
          if (x.status !== 'fixed' && x.status !== 'refutation_holds') rbad(`results entry ${x.id} is ${JSON.stringify(x.status)}, not fixed or refutation_holds`);
          results.set(x.id, x.status);
        }
        for (const f of derivedState.open_findings) {
          const st = results.get(f.id);
          if (st !== 'fixed' && st !== 'refutation_holds') rbad(`open finding ${f.id} is ${JSON.stringify(st)} in the recheck, not fixed or refutation_holds`);
        }
        const seat = r.seat || {};
        const seatFam = familyGate.seatFamily({ engine: String(seat.model || seat.runner || '') })  // the model decides; a runner name (codex) must not mask a claude model;
        const implFams = familyGate.familiesOfImplementer(familyGate.recordedImplementerEngines(chain).join(',')).families;
        if (seatFam === 'unknown' || implFams.length === 0 || implFams.includes(seatFam)) rbad(`recheck seat family ${seatFam} is not outside the implementer families ${JSON.stringify(implFams)}`);
        // The recheck must bind to the seat output it relies on: seat.artifact {path, sha256}, re-derived here.
        const art = seat.artifact;
        if (!art || typeof art.path !== 'string' || !art.path) rbad('seat artifact missing (recheck.seat.artifact.path)');
        const artPath = path.isAbsolute(art.path) ? art.path : path.join(ledgerDir, art.path);
        if (!fs.existsSync(artPath)) rbad(`seat artifact ${artPath} does not exist`);
        const artBuf = fs.readFileSync(artPath);
        const artSha = crypto.createHash('sha256').update(artBuf).digest('hex');
        if (typeof art.sha256 !== 'string' || art.sha256.toLowerCase() !== artSha) rbad(`seat artifact sha256 mismatch (recorded ${art.sha256}, actual ${artSha})`);
        let artJson = null;
        try { artJson = JSON.parse(artBuf.toString('utf8')); } catch (_e) { /* non-JSON artifact: sha binding only */ }
        const artList = artJson && (Array.isArray(artJson.results) ? artJson.results : Array.isArray(artJson.findings) ? artJson.findings : null);
        if (artList) {
          for (const x of artList) {
            const aid = typeof x === 'string' ? x : x && x.id;
            if (typeof aid === 'string' && !results.has(aid)) rbad(`seat artifact id ${aid} has no result entry in the recheck`);
          }
        }
        const tipRes = spawnSync('git', ['rev-parse', branch], { cwd: repoRoot, encoding: 'utf8' });
        const anc = spawnSync('git', ['merge-base', '--is-ancestor', '--end-of-options', String(rc.repaired_head || ''), tipRes.stdout.trim()], { cwd: repoRoot, encoding: 'utf8' });
        if (tipRes.status !== 0 || typeof rc.repaired_head !== 'string' || anc.status !== 0) rbad(`repaired_head ${rc.repaired_head} is not on ${branch}`);
        const fwd = spawnSync('git', ['merge-base', '--is-ancestor', '--end-of-options', String(lastE.head), rc.repaired_head], { cwd: repoRoot, encoding: 'utf8' });
        const same = spawnSync('git', ['rev-parse', '--verify', '--end-of-options', `${rc.repaired_head}^{commit}`], { cwd: repoRoot, encoding: 'utf8' });
        if (fwd.status !== 0 || same.status !== 0 || same.stdout.trim() === lastE.head) rbad(`repaired_head ${rc.repaired_head} is not a repair commit after the reviewed head ${lastE.head}`);
        recheckAdopted = true;
        console.log(`Repair recheck adopted: ${rcPath} (generation ${lastGenN}, seat family ${seatFam})`);
      }
    }

    // Item 1: Require both recorded and re-derived SHIP-AS-IS
    if (!recheckAdopted && (receipt.verdict !== 'SHIP-AS-IS' || derivedState.verdict !== 'SHIP-AS-IS')) {
      console.error(`Receipt verdict is not SHIP-AS-IS or re-derived verdict mismatch (receipt: '${receipt.verdict}', re-derived: '${derivedState.verdict}')`);
      process.exit(1);
    }

    // Cross-family rule (ADR-0001: re-derived from the ledger, never from the receipt's say-so): the converged
    // (last) generation needs a reviewed seat whose family differs from the implementer's. Only an exception
    // recorded by finalize --same-family-exception "<source>: <reason>" (decision card / fleet message id)
    // lifts it; AUTOPILOT_MIN_REVIEWED_SEATS and --allow-seat-gap do not.
    {
      const lastGate = chain[chain.length - 1];
      const fam = familyGate.evaluate(chain, lastGate, reviewedSeatIdsByGen.get(lastGate.generation) || new Set());
      if (!fam.ok) {
        console.error(`Cross-family rule: ${fam.error}`);
        process.exit(1);
      }
      if (!fam.cross_family) {
        if (lastGate.same_family_exception === undefined) {
          console.error(`Cross-family rule: generation ${lastGate.generation} has no reviewed seat of a family other than the implementer's (reviewed seat families [${fam.seat_families.join(', ')}], implementer families [${fam.implementer_families.join(', ')}]); review it with a seat of another family, or finalize with --same-family-exception "<d-xxxxxxxx|fleet message id>: <reason>"`);
          process.exit(1);
        }
        if (!familyGate.validRecordedException(lastGate.same_family_exception)) {
          console.error(`Cross-family rule: same_family_exception on generation ${lastGate.generation} is malformed (needs source = decision card id d-xxxxxxxx or fleet message id ULID, and a non-empty reason)`);
          process.exit(1);
        }
      }
    }

    // Item 8 / d2-open-findings-drift: the shared format requires verified Major/Minor findings
    // to populate the canonical open_findings array — a numeric count (or an absent field) would
    // let a forged receipt omit their actionable details while still passing. open_findings is
    // therefore mandatory whenever the chain re-derives to a non-empty set, and must deep-equal
    // the re-derived entries (id, severity, disposition) exactly, in order.
    if (!Array.isArray(receipt.open_findings)) {
      console.error(`Receipt open_findings must be the canonical array of re-derived open findings (got ${typeof receipt.open_findings})`);
      process.exit(1);
    }
    if (receipt.open_findings.length !== derivedState.open_findings.length) {
      console.error(`Receipt open_findings length mismatch: expected ${derivedState.open_findings.length}, got ${receipt.open_findings.length}`);
      process.exit(1);
    }
    for (let i = 0; i < derivedState.open_findings.length; i++) {
      const recF = receipt.open_findings[i];
      const derF = derivedState.open_findings[i];
      if (!recF || recF.id !== derF.id || recF.severity !== derF.severity || recF.disposition !== derF.disposition) {
        console.error(`Receipt open_findings mismatch at index ${i}: expected {id: '${derF.id}', severity: '${derF.severity}', disposition: '${derF.disposition}'}, got ${JSON.stringify(recF)}`);
        process.exit(1);
      }
    }

    // unresolved_allowed (finalize --allow-unresolved --reason): re-derived, never trusted. The ids must be exactly the
    // re-derived open findings the last generation did not raise itself, in order; the reason must be non-empty.
    if (receipt.unresolved_allowed !== undefined) {
      const ua = receipt.unresolved_allowed;
      if (!ua || typeof ua !== 'object' || Array.isArray(ua) || typeof ua.reason !== 'string' || ua.reason.trim().length === 0 || !Array.isArray(ua.ids)) {
        console.error('Receipt unresolved_allowed is malformed (needs a non-empty string reason and an ids array)');
        process.exit(1);
      }
      const lastGen = chain.reduce((m, e) => Math.max(m, e && Number.isInteger(e.generation) ? e.generation : 0), 0);
      const lastIds = new Set((findingsByGeneration.get(lastGen) || []).filter((f) => f && f.id).map((f) => f.id));
      const expectIds = derivedState.open_findings.filter((f) => !lastIds.has(f.id)).map((f) => f.id);
      if (expectIds.length === 0 || ua.ids.length !== expectIds.length || ua.ids.some((id, i) => id !== expectIds[i])) {
        console.error(`Receipt unresolved_allowed.ids mismatch: re-derived earlier-generation open findings are ${JSON.stringify(expectIds)}, receipt says ${JSON.stringify(ua.ids)}`);
        process.exit(1);
      }
    }

    // Check closed_findings if present on receipt
    if (receipt.closed_findings !== undefined) {
      if (Array.isArray(receipt.closed_findings)) {
        if (receipt.closed_findings.length !== derivedState.closed_findings.length) {
          console.error(`Receipt closed_findings length mismatch: expected ${derivedState.closed_findings.length}, got ${receipt.closed_findings.length}`);
          process.exit(1);
        }
        for (let i = 0; i < derivedState.closed_findings.length; i++) {
          const recF = receipt.closed_findings[i];
          const derF = derivedState.closed_findings[i];
          if (!recF || recF.id !== derF.id || recF.closed_by_generation !== derF.closed_by_generation) {
            console.error(`Receipt closed_findings mismatch at index ${i}`);
            process.exit(1);
          }
        }
      } else if (typeof receipt.closed_findings === 'number') {
        if (receipt.closed_findings !== derivedState.closed_findings.length) {
          console.error(`Receipt closed_findings count mismatch: expected ${derivedState.closed_findings.length}, got ${receipt.closed_findings}`);
          process.exit(1);
        }
      } else {
        console.error(`Receipt closed_findings is neither an array nor a number (got ${typeof receipt.closed_findings})`);
        process.exit(1);
      }
    }

    // Packet member: the set check owns the head rule (ancestor of the tip, no packet path changed
    // since this packet's last reviewed head) — a fix landed for ANOTHER packet moves the tip legitimately.
    // Chain member: the chain check owns the head rule (contiguity, tip ancestry, tail coverage).
    if (packetSet || opts.chainMember) process.exit(0);

    // (5) the last chain entry's head must equal current git rev-parse <branch> in repoRoot
    const lastEntry = chain[chain.length - 1];
    const revParseRes = spawnSync('git', ['rev-parse', branch], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    if (revParseRes.status !== 0) {
      console.error(`Failed to rev-parse branch '${branch}': ${revParseRes.stderr || 'unknown error'}`);
      process.exit(1);
    }
    const currentBranchHead = revParseRes.stdout.trim();
    if (flags['post-head-ledger'] !== undefined) {
      // BL-0377: the declared-and-re-derived ledger replaces the "head must equal the tip" rule.
      if (typeof flags['post-head-ledger'] !== 'string') {
        console.error('--post-head-ledger requires a file path');
        process.exit(1);
      }
      const problems = checkPostHeadLedger({
        ledgerFile: flags['post-head-ledger'], repoRoot, phase, branch, head: lastEntry.head, tip: currentBranchHead, target: flags['post-head-target'], phaseBase: expectedBaseSha,
      });
      if (problems.length) {
        console.error(`Post-head ledger does not cover '${branch}' (${currentBranchHead}) past last reviewed head ${lastEntry.head}:\n${problems.join('\n')}`);
        process.exit(1);
      }
      console.log(`Post-head ledger ok: ${lastEntry.head}..${currentBranchHead} (own commits vs ${flags['post-head-target']}) fully declared`);
      process.exit(0);
    }
    if (currentBranchHead !== lastEntry.head) {
      const range = `${lastEntry.head}..${currentBranchHead}`;
      const moved = pathsMovedAfterHead(repoRoot, range, consumerAllowlist);
      const changedPaths = moved.changedPaths;
      const allAllowed = moved.allAllowed;
      if (!allAllowed) {
        console.error(`Branch '${branch}' head has moved: expected '${lastEntry.head}', got '${currentBranchHead}'`);
        process.exit(1);
      }
      const countRes = spawnSync('git', ['rev-list', '--count', range], {
        cwd: repoRoot,
        encoding: 'utf8',
      });
      const n = (countRes.status === 0 && countRes.stdout.trim())
        ? countRes.stdout.trim()
        : String(changedPaths.length);
      console.log(`Head moved by ${n} allowlisted-only commit(s): ${changedPaths.join(' ')}`);
    }

    process.exit(0);
  } else if (receipt.kind === 'opt-out') {
    // (1) configured_value === "off"
    if (receipt.configured_value !== 'off') {
      console.error(`Invalid opt-out configured_value: expected 'off', got '${receipt.configured_value}'`);
      process.exit(1);
    }

    // (2) re-run resolver for --field <knob> and --field <knob>_resolved_from
    let resolverPath = process.env.AUTOPILOT_REVIEW_LOOP_RESOLVER;
    if (!resolverPath) {
      resolverPath = flags['repo-root']
        ? path.join(repoRoot, 'scripts', 'resolve-review-loop.sh')
        : path.join('scripts', 'resolve-review-loop.sh');
    }

    const knob = receipt.knob;
    const allowedKnobs = new Set(['plan_review', 'hetero_review']);
    if (!knob || !allowedKnobs.has(knob)) {
      console.error(`Invalid or missing knob '${knob}' (must be 'plan_review' or 'hetero_review')`);
      process.exit(1);
    }

    const resolvedKnob = runResolverField(resolverPath, flags['repo-root'] ? repoRoot : '', knob);
    const resolvedFrom = runResolverField(resolverPath, flags['repo-root'] ? repoRoot : '', `${knob}_resolved_from`);

    if (resolvedKnob !== 'off') {
      console.error(`Resolver field '${knob}' returned '${resolvedKnob}' (expected 'off')`);
      process.exit(1);
    }
    if (resolvedFrom !== receipt.resolved_from) {
      console.error(`Resolver field '${knob}_resolved_from' returned '${resolvedFrom}' (expected '${receipt.resolved_from}')`);
      process.exit(1);
    }

    // (3) recompute sha256 of the bytes at config_source.path
    if (!receipt.config_source || typeof receipt.config_source.path !== 'string') {
      console.error('Opt-out receipt missing or invalid config_source.path');
      process.exit(1);
    }

    if (!fs.existsSync(receipt.config_source.path)) {
      console.error(`Config source path does not exist: ${receipt.config_source.path}`);
      process.exit(1);
    }

    let configBytes;
    try {
      configBytes = fs.readFileSync(receipt.config_source.path);
    } catch (err) {
      if (err instanceof ExitSignal) throw err; // in-process set check: an exit inside a try must reach runModeAInProcess
      console.error(`Failed to read config source file: ${err.message}`);
      process.exit(1);
    }

    const computedSha = crypto.createHash('sha256').update(configBytes).digest('hex');
    if (computedSha !== receipt.config_source.sha256) {
      console.error(`Config source sha256 mismatch: expected '${receipt.config_source.sha256}', computed '${computedSha}'`);
      process.exit(1);
    }

    process.exit(0);
  } else {
    console.error(`Unsupported or unknown receipt kind: '${receipt.kind}'`);
    process.exit(1);
  }
}

// Run validateModeA in-process for one packet phase without letting its process.exit end this
// process: exit is turned into a thrown signal, console.error into a captured message list.
function runModeAInProcess(flags, opts) {
  const realExit = process.exit;
  const realErr = console.error;
  const realLog = console.log;
  const msgs = [];
  process.exit = (code) => { throw new ExitSignal(code === undefined ? 0 : code); };
  console.error = (...a) => { msgs.push(a.join(' ')); };
  console.log = () => {};
  let code;
  try {
    validateModeA(flags, opts);
    code = 0;
  } catch (e) {
    if (e instanceof ExitSignal) code = e.code;
    else { code = 1; msgs.push(String(e && e.stack || e)); }
  } finally {
    process.exit = realExit;
    console.error = realErr;
    console.log = realLog;
  }
  return { code, msgs };
}

// Mode C — review packet set. The packets file defines the cover; each packet is its own phase
// (`<set>-<id>`) validated by Mode A (so SHIP-AS-IS, reviewed-seat floor, packet diff re-derived);
// this function adds the set rules. Plan: project/plans/_archive/2026/10/2026-10-11-review-packet-mode.md §2.4.
function validatePacketSet(flags) {
  const fail = (msg) => { console.error(msg); process.exit(1); };
  const ledgerDir = flags.ledger;
  const branch = flags.branch;
  const base = flags['phase-base'];
  const repoRoot = flags['repo-root'] ? path.resolve(flags['repo-root']) : process.cwd();
  if (typeof flags.packets !== 'string' || !ledgerDir || !branch || typeof base !== 'string') {
    fail('Packet set check requires --packets <file>, --ledger, --branch and --phase-base');
  }
  const loaded = reviewPackets.loadPacketsFile(flags.packets);
  if (!loaded.ok) fail(`Invalid packets file: ${loaded.errors.join('; ')}`);
  const { set, packets, sha256 } = loaded;
  const ids = Object.keys(packets).sort();

  const tipRes = spawnSync('git', ['rev-parse', branch], { cwd: repoRoot, encoding: 'utf8' });
  if (tipRes.status !== 0) fail(`Failed to rev-parse branch '${branch}': ${tipRes.stderr || 'unknown error'}`);
  const tip = tipRes.stdout.trim();

  // Rule 2: every packet passes Mode A as a member of this set.
  const problems = [];
  const chains = {};
  for (const id of ids) {
    const phase = reviewPackets.packetPhase(set, id);
    const memberFlags = { ...flags, phase, branch, 'phase-base': base, 'repo-root': repoRoot };
    delete memberFlags.packets;
    const r = runModeAInProcess(memberFlags, { packetSet: { set, id, sha256, paths: packets[id] } });
    if (r.code !== 0) {
      problems.push(`packet '${id}' (phase ${phase}) did not pass: ${r.msgs.join(' | ') || `exit ${r.code}`}`);
      continue;
    }
    try {
      chains[id] = JSON.parse(fs.readFileSync(path.join(ledgerDir, `review-${phase}`, 'chain.json'), 'utf8'));
    } catch (e) {
      problems.push(`packet '${id}': cannot read chain.json: ${e.message}`);
    }
  }
  if (problems.length) fail(problems.join('\n'));

  // Rule 3: one pinned range h1 = the earliest first reviewed head; the cover equals h1's changed list exactly.
  // A packet may be first reviewed at a later head h2 only if none of its OWN paths changed between h1 and h2
  // (what it reviewed is then identical to what it would have seen at h1). BL-0118.
  const firstHead = {};
  const lastHead = {};
  for (const id of ids) {
    const finalized = chains[id].filter((e) => e && e.status === 'finalized');
    const first = finalized[0];
    const last = finalized[finalized.length - 1];
    if (!first || !first.head || !last || !last.head) { problems.push(`packet '${id}' has no finalized generation`); continue; }
    firstHead[id] = first.head;
    lastHead[id] = last.head;
  }
  if (problems.length) fail(problems.join('\n'));
  const isAncestor = (a, b) => spawnSync('git', ['merge-base', '--is-ancestor', '--end-of-options', a, b], { cwd: repoRoot, encoding: 'utf8' }).status === 0;
  const distinctHeads = [...new Set(Object.values(firstHead))];
  const h1 = distinctHeads.find((h) => distinctHeads.every((o) => o === h || isAncestor(h, o))) || firstHead[ids[0]];
  for (const id of ids) {
    if (firstHead[id] === h1) continue;
    const why = `packet '${id}' was first reviewed at a different head (${firstHead[id]}, not ${h1})`;
    if (!isAncestor(h1, firstHead[id])) { problems.push(`${why}: it is not a descendant of ${h1}, so the packets do not pin one range`); continue; }
    const own = new Set(packets[id]);
    const ownChanged = reviewPackets.rangeNames(repoRoot, h1, firstHead[id]).filter((n) => own.has(n));
    if (ownChanged.length) problems.push(`${why}: its own path(s) changed between them (${ownChanged.join(', ')}), so every packet must pin the same full range`);
  }
  if (problems.length) fail(problems.join('\n'));
  try {
    problems.push(...reviewPackets.coverErrors(reviewPackets.rangeNames(repoRoot, base, h1), packets, true));
  } catch (e) {
    problems.push(e.message);
  }
  if (problems.length) fail(`Packets do not cover the reviewed range ${base}..${h1} exactly once:\n${problems.join('\n')}`);

  // Rule 4: relative to the tip, nothing a packet reviewed has changed since its last reviewed head,
  // and nothing outside the cover has entered the range.
  try {
    problems.push(...reviewPackets.coverErrors(reviewPackets.rangeNames(repoRoot, base, tip), packets, false));
    for (const id of ids) {
      const anc = spawnSync('git', ['merge-base', '--is-ancestor', lastHead[id], tip], { cwd: repoRoot, encoding: 'utf8' });
      if (anc.status !== 0) { problems.push(`packet '${id}' last reviewed head ${lastHead[id]} is not an ancestor of '${branch}' (${tip})`); continue; }
      const own = new Set(packets[id]);
      for (const n of reviewPackets.rangeNames(repoRoot, lastHead[id], tip)) {
        if (own.has(n)) problems.push(`packet '${id}': '${n}' changed after its last reviewed head ${lastHead[id]}`);
      }
    }
  } catch (e) {
    problems.push(e.message);
  }
  if (problems.length) fail(`Packet set is stale against '${branch}':\n${problems.join('\n')}`);

  console.log(`Packet set '${set}' ok: ${ids.length} packet(s), ${reviewPackets.union(packets).size} path(s) covered exactly once at ${h1}, tip ${tip}`);
  process.exit(0);
}

// Review chain — several review sets, each its own Mode A phase, that together review one contiguous
// base..tip (e.g. set A frozen at x, new files added by the fix, set B reviewing x..tip). Every member
// passes Mode A unchanged (SHIP-AS-IS included) except the "branch head == last chain head" step, which this
// function replaces: set k must start where set k-1 ended (so the sets tile base..lastHead exactly), the last
// set's head must be an ancestor of the tip, and whatever lies between the last head and the tip must be
// tolerated by the same function Mode A uses past its head (pathsMovedAfterHead).
function validateReviewChain(flags) {
  const fail = (msg) => { console.error(msg); process.exit(1); };
  const ledgerDir = flags.ledger;
  const branch = flags.branch;
  const base = flags['phase-base'];
  const repoRoot = flags['repo-root'] ? path.resolve(flags['repo-root']) : process.cwd();
  if (typeof flags.chain !== 'string' || !ledgerDir || !branch || typeof base !== 'string') {
    fail('Review chain check requires --chain <A,B[,C...]>, --ledger, --branch and --phase-base');
  }
  if (flags.phase !== undefined || flags.packets !== undefined || flags['plan-artifact'] !== undefined || flags.dispositions !== undefined) {
    fail('--chain cannot be combined with --phase, --packets, --plan-artifact or --dispositions');
  }
  const names = flags.chain.split(',');
  if (names.some((n) => !reviewPackets.validId(n))) fail(`--chain names must be phase ids separated by commas (got '${flags.chain}')`);
  if (new Set(names).size !== names.length) fail(`--chain names a review set twice: '${flags.chain}'`);
  if (names.length < 2) fail(`--chain needs at least two review sets (got '${flags.chain}'); a single set is validated with --phase`);

  const git = (args) => spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8' });
  const isAncestor = (a, b) => git(['merge-base', '--is-ancestor', '--end-of-options', a, b]).status === 0;
  const tipRes = git(['rev-parse', branch]);
  if (tipRes.status !== 0) fail(`Failed to rev-parse branch '${branch}': ${tipRes.stderr || 'unknown error'}`);
  const tip = tipRes.stdout.trim();
  const consumerAllowlist = loadConsumerExcludeAllowlist(repoRoot);

  const problems = [];
  const sets = []; // { name, base, head } for members that passed Mode A
  for (const name of names) {
    let firstBase = base;
    try {
      const c = JSON.parse(fs.readFileSync(path.join(ledgerDir, `review-${name}`, 'chain.json'), 'utf8'));
      if (Array.isArray(c) && c[0] && typeof c[0].base === 'string') firstBase = c[0].base;
    } catch (_e) { /* Mode A reports the unreadable chain */ }
    const memberFlags = { ...flags, phase: name, branch, 'phase-base': firstBase, 'repo-root': repoRoot };
    delete memberFlags.chain;
    const r = runModeAInProcess(memberFlags, { chainMember: true });
    if (r.code) { problems.push(`chain member '${name}' did not pass: ${r.msgs.join(' | ') || `exit ${r.code}`}`); continue; }
    const chain = JSON.parse(fs.readFileSync(path.join(ledgerDir, `review-${name}`, 'chain.json'), 'utf8'));
    const finalized = chain.filter((e) => e && e.status === 'finalized');
    const last = finalized[finalized.length - 1];
    if (!last || !last.head) { problems.push(`chain member '${name}' has no finalized generation`); continue; }
    sets.push({ name, base: chain[0].base, head: last.head });
  }
  if (problems.length) fail(problems.join('\n'));

  // Contiguity: exact sha equality at every seam.
  for (let k = 0; k < sets.length; k++) {
    const cur = sets[k];
    const want = k === 0 ? base : sets[k - 1].head;
    const wantWhat = k === 0 ? `--phase-base ${base}` : `set '${sets[k - 1].name}' last reviewed head ${want}`;
    if (cur.base !== want) {
      let kind = 'the sets are not on one line';
      if (k > 0) {
        if (isAncestor(want, cur.base)) kind = `gap: commits ${want}..${cur.base} were reviewed by no set`;
        else if (isAncestor(cur.base, want)) kind = `overlap or out of order: set '${cur.name}' starts before ${wantWhat}`;
      } else if (isAncestor(base, cur.base)) kind = `gap: commits ${base}..${cur.base} were reviewed by no set`;
      problems.push(`chain contiguity: set '${cur.name}' base ${cur.base} is not ${wantWhat} (${kind})`);
    }
    if (cur.head === cur.base || !isAncestor(cur.base, cur.head)) {
      problems.push(`chain contiguity: set '${cur.name}' last reviewed head ${cur.head} is not a descendant of its base ${cur.base}`);
    }
  }
  const finalSet = sets[sets.length - 1];
  if (!isAncestor(finalSet.head, tip)) {
    problems.push(`chain head: set '${finalSet.name}' last reviewed head ${finalSet.head} is not an ancestor of '${branch}' (${tip})`);
  }
  if (problems.length) fail(`Review chain is not one contiguous range ${base}..${tip}:\n${problems.join('\n')}`);

  // Tail: past the last reviewed head the branch may only move the way Mode A tolerates (pathsMovedAfterHead,
  // the same function as Mode A step (5)). This also covers a path an earlier set reviewed and that changed
  // again after the last head, and a path put back to its base content (it would vanish from base..tip).
  // Base..lastHead needs no separate owner loop: the contiguity check above makes the sets tile it exactly.
  if (finalSet.head !== tip) {
    const moved = pathsMovedAfterHead(repoRoot, `${finalSet.head}..${tip}`, consumerAllowlist);
    for (const p of moved.blocked) {
      problems.push(`chain tail: '${p}' changed after set '${finalSet.name}' last reviewed head ${finalSet.head} (at '${branch}' ${tip}) and is not a path Mode A tolerates past the last head`);
    }
    if (!moved.allAllowed && moved.blocked.length === 0) problems.push(`chain tail: git diff ${finalSet.head}..${tip} failed`);
  }
  if (problems.length) fail(`Review chain does not cover '${branch}':\n${problems.join('\n')}`);

  let changed;
  try { changed = reviewPackets.rangeNames(repoRoot, base, tip); } catch (e) { fail(`Review chain: ${e.message}`); }
  console.log(`Review chain ${names.join(',')} ok: ${sets.length} set(s), ${changed.length} path(s), base ${base} .. tip ${tip}`);
  process.exit(0);
}

function main() {
  const flags = parseArgs(process.argv.slice(2));

  if (flags.help) {
    printUsage();
    process.exit(0);
  }
  if (flags['post-head-target-ref'] !== undefined) {
    console.error('--post-head-target-ref was removed: the mainline is resolved from autopilot.trunk / origin/HEAD / origin/develop / origin/main (run git fetch origin first); refusing instead of ignoring the flag');
    process.exit(1);
  }

  if ((flags['post-head-ledger'] !== undefined || flags['post-head-target'] !== undefined) && (flags.chain !== undefined || flags.packets !== undefined || flags['plan-artifact'] !== undefined || flags.dispositions !== undefined)) {
    console.error('--post-head-ledger and --post-head-target are supported in Mode A only (with --ledger/--phase/--branch); they cannot be combined with --chain, --packets, --plan-artifact or --dispositions yet');
    process.exit(1);
  }
  if (flags['post-head-target'] !== undefined && flags['post-head-ledger'] === undefined) {
    console.error('--post-head-target only means something with --post-head-ledger; refusing instead of ignoring it');
    process.exit(1);
  }
  const modeBOnly = ['min-families', 'seat-verdicts', 'pm-freeze', 'receipt-out'];
  if (modeBOnly.some((k) => flags[k] !== undefined) && !(flags['plan-artifact'] && flags.dispositions)) {
    console.error('--min-families, --seat-verdicts, --pm-freeze and --receipt-out are Mode B flags (need --plan-artifact and --dispositions)');
    process.exit(1);
  }

  if (flags['mech-gate'] !== undefined) {
    process.exit(require('./lib/new-mechanism-gate').run(flags)); // Mode E: new mechanism in a managed path needs Plan + receipt (M6)
  } else if (flags.chain !== undefined) {
    validateReviewChain(flags); // first: it refuses a mix with Mode B/C/A flags instead of silently dropping --chain
  } else if (flags['plan-artifact'] && flags.dispositions) {
    validateModeB(flags);
  } else if (flags.packets !== undefined) {
    validatePacketSet(flags);
  } else if (flags.ledger || flags.phase || flags.branch) {
    validateModeA(flags);
  } else {
    console.error('Invalid arguments: must provide Mode A (--ledger, --phase, --branch) or Mode B (--plan-artifact, --dispositions) flags');
    process.exit(1);
  }
}

main();
