#!/usr/bin/env node
'use strict';

// Fleet-Task 01MAHPMW90WMMF1HA1F2N3W4RA: clear the repo-selecting git env (GIT_DIR,
// GIT_WORK_TREE, ...) before any argument or git call. The real entry point of the
// engine is this file — the engine module is required below, so a caller's leaked
// GIT_DIR would otherwise steer every git decision of the run (implementation
// dispatch, prepare_review's diff) at the CALLER's repo. Main-program guard: a
// required module must not touch the importer's environment. Contract and
// rationale: scripts/lib/git-env-sanitize.js.
if (require.main === module) require('../scripts/lib/git-env-sanitize').gitEnvSanitize();

// `status events` fast path: handled before ensureTmpdir (which creates a missing TMPDIR) and before the eager requires below, so the
// real process has no side effects from those and starts fast. The command is read-only (operator console A1 E4).
if (process.argv[2] === 'status' && process.argv[3] === 'events') {
  process.exit(require('../src/status/events/cli').main(process.argv.slice(4)));
}
if (process.argv[2] === 'decision') {
  process.exit(require('../src/decision/cli').main(process.argv.slice(3)));
}
// `find` is a read-only table lookup: handled before the eager requires below.
if (process.argv[2] === 'find') {
  process.exit(require('../scripts/lib/cli-find').run(process.argv.slice(3)));
}

// BL-0336: a TMPDIR the user chose but that does not exist yet is made here before anything uses it (one stat when it
// exists); one that cannot be used is said once instead of surfacing as ENOENT from deep inside a run.
{
  const tmp = require('../scripts/lib/runtime-paths').ensureTmpdir(process.env);
  if (!tmp.ok) process.stderr.write(`autopilot: temp directory unusable: ${tmp.reason}\n`);
}

const fs = require('fs');
const path = require('path');
const { dispatchReview } = require('../src/runners/review');
const { resolveReviewLoop } = require('../src/engine/resolve-review-loop');
const { runHarnessCli } = require('../src/harness/cli');
const { runEndpointsCli } = require('../src/endpoints/cli');
const { runStatusCli } = require('../src/status/cli');
const { runCampaignCli } = require('../src/campaign/cli');
const { runMergeCli } = require('../src/merge/cli');
const {
  createStrictL5ProviderBootstrap,
} = require('../src/readiness/provider-bootstrap');
const {
  AutopilotEngine,
  compileCampaignDispositionPolicy,
  compileCampaignDispositionProvider,
  loadCampaignDispositionAuthority,
} = require('../src/engine');
const { formatCampaignAdvisories } = require('../src/engine/campaign-intake');
const {
  devFlowAdmissionRejection,
  validateManagedDevFlowAdmission,
  campaignCarriesMissionProjection,
} = require('../scripts/session-mode');

function printHelp() {
  process.stdout.write(`Usage:
  node bin/autopilot.js dispatch review [dispatch-review args...]
  node bin/autopilot.js engine review-loop [resolve-review-loop args...]
  node bin/autopilot.js engine implement-review --campaign-contract <file> [--campaign-seal <file>] [--campaign-ledger <file>] [--campaign-disposition-authority <file>|--campaign-disposition-policy deny-nonempty|acceptance-bound] [--lifecycle-receipt <file>] [--mission-prepared <receipt>] --prompt-file <file> --branch <branch> --base <sha> [--cwd <repo>] [--max-rounds N] [--verify-cmd <shell command>] [--no-verify-first] [--require-qualified-reviewer|--allow-unqualified-reviewer] [--no-review-spec] [--resume] [--prior-status none|no_verdict|ambiguous]
  node bin/autopilot.js engine review-candidate --campaign-contract <file> [--campaign-seal <file>] --spec-file <file> [--campaign-disposition-authority <file>|--campaign-disposition-policy deny-nonempty|acceptance-bound] [--campaign-continuation end|return|repair] [--cwd <repo>] [--resume]
  node bin/autopilot.js harness report [harness report args...]
  node bin/autopilot.js endpoints <init|list|which|set|doctor|test> [--json]
  node bin/autopilot.js status [quota|runs|roster|readiness|events] [--json] [--probe]  (--probe: bounded live spend: runs per-seat transport and live probes; quota --probe stays a no-spend safe probe)
  node bin/autopilot.js status task --root-run-id <id> [--json]
  node bin/autopilot.js decision list [--all] [--cwd <repo>] --json | show <id> --json | answer <id> (--option <label>|--free-text <text>) [--note <text>] --source console|pane --device <id> --json  (docs/dev/decision-cli.md)
  node bin/autopilot.js status events [--since <cursor|ISO-8601|0|->] [--limit N] [--kinds k1,k2] [--project <key>] [--review-ledger <dir>]... [--json]
  node bin/autopilot.js campaign <inspect|status|resume|terminalize> --campaign-id <id> [--ledger <file>]
  node bin/autopilot.js merge execute --request <file> [--json]
  node bin/autopilot.js mission <prepare|successor|init|grant|consume|withdraw|control|finalize-abort|check|receipt> [mission args...]

Commands:
  do                Thin wrapper around scripts/dispatch-hetero.sh (autopilot do --help).
  review            Thin wrapper around scripts/dispatch-review.sh (autopilot review --help).
  when              Run a command only once its conditions hold (autopilot when --help).
  find              Look up an existing command by what you want to do (autopilot find [關鍵字…]).
  handover          Cross-host bundle handover: send / take (autopilot handover --help).
  dispatch review   Delegate to the read-only heterogeneous review dispatcher.
  engine review-loop
                    Delegate to the review-loop roster resolver.
  engine implement-review
                    Run implementer -> review -> repair through AutopilotEngine.
                    Reviewer qualification is fail-closed by default; use
                    --allow-unqualified-reviewer only as an explicit escape hatch.
                    --resume re-enters the verify+review phase against an existing
                    ahead branch (impl already committed) instead of re-dispatching
                    implementation; fails closed (resume_invalid) on a missing /
                    not-ahead / non-ancestor branch and never moves any ref.
                    --campaign-contract is mandatory. --legacy-unmanaged is a
                    v2.34.0-only compatibility rail, rejected for L5/L6, and
                    emits a machine-readable deprecation disclosure.
                    Non-empty review findings require a separately supplied
                    depth-0 disposition authority; reviewer output cannot
                    self-authorize.
                    AUTOPILOT_LEVEL=l4|l5|l6 additionally requires the compiled,
                    host-owned exact-roster provider-readiness trust root
                    (l4 roster profile: implementer + reviewer required, VA
                    seat and QC panel optional; l5/l6 require both). At l4,
                    reviewer qualification is WAIVED only when that bootstrap
                    does not certify the reviewer seat (ledger records
                    reviewer_qualification: waived + reason) unless
                    --require-qualified-reviewer is passed. v2.36.8.
  engine review-candidate
                    Review an externally produced base..head range with no writer.
                    The sealed adoption contract is the only source of base, branch,
                    head and verify command: nothing about the range is passed on
                    the command line. The range is re-derived from the repository,
                    verified in a detached worktree, reviewed by the sealed panel,
                    and ends in a terminal campaign receipt. Zero implementer,
                    verification-author or repair model calls. --resume continues an
                    interrupted or parked review (the range is re-derived first; seats
                    that already reviewed are not asked again). A parked review is closed
                    with --campaign-continuation end (terminal not-ready, findings listed)
                    or return (a new head that descends from the reviewed head; the same campaign is re-reviewed),
                    or repair (close not-ready like end, and emit a seeded implement-review
                    contract + task file for the caller to seal and run: repair_handoff in the
                    result). The contract may preset the choice.
  harness report    Emit read-only harness capability state and stale flags.
  endpoints         Manage endpoint credentials (list/which/set/doctor/init/test; --json).
  status            State overview or task DONE/NOT DONE from authoritative receipts.
  campaign          Inspect/status durable campaign state or determine whether it is resumable.
  merge             Execute only an explicitly sealed merge request and emit a receipt.
  mission           Mission convergence control: prepare|successor|init|grant|consume|withdraw|control|
                    finalize-abort|check|receipt over the canonical Mission runtime/reducer
                    (no task DONE/closeout authority; tokens are never printed or read from argv).

Exit codes:
  Delegated commands preserve the wrapped command exit code.
  2 = usage error / unknown command
`);
}

// engine review-candidate: the range (base, branch, head, verify command) comes only from the
// sealed adoption contract. The CLI reads base and branch from it so the single binding check in
// campaign intake stays authoritative; it never accepts a diff, a file list or a test result.
function parseReviewCandidateArgs(rawArgs) {
  const output = {
    promptFile: null,
    branch: null,
    base: null,
    cwd: null,
    maxRounds: null,
    requireQualifiedReviewer: true,
    verifyCmd: null,
    noVerifyFirst: false,
    resume: false,
    campaignContract: null,
    campaignSeal: null,
    campaignLedger: null,
    campaignDispositionAuthority: null,
    campaignDispositionPolicy: null,
    campaignContinuation: null,
    campaignManaged: true,
    legacyUnmanaged: false,
    reviewCandidate: true,
    authorFamily: null,
    reviewerQualificationForced: false,
  };
  const valued = {
    '--campaign-contract': 'campaignContract',
    '--campaign-seal': 'campaignSeal',
    '--spec-file': 'promptFile',
    '--cwd': 'cwd',
    '--campaign-disposition-authority': 'campaignDispositionAuthority',
    '--campaign-disposition-policy': 'campaignDispositionPolicy',
    // The value is validated by the engine (named refusal), not here, so a bad choice is a
    // review_candidate_continuation_unknown refusal and not a generic usage error.
    '--campaign-continuation': 'campaignContinuation',
  };
  let i = 0;
  while (i < rawArgs.length) {
    const arg = rawArgs[i];
    if (Object.prototype.hasOwnProperty.call(valued, arg)) {
      const value = rawArgs[i + 1];
      if (!value) return { error: `${arg} requires a value` };
      output[valued[arg]] = value;
      i += 2;
      continue;
    }
    if (arg === '--resume') {
      output.resume = true;
      i += 1;
      continue;
    }
    return { error: `unknown engine review-candidate option: ${arg}` };
  }
  if (!output.campaignContract || !output.promptFile) {
    return { error: 'flags --campaign-contract and --spec-file are required' };
  }
  if (output.campaignDispositionAuthority && output.campaignDispositionPolicy) {
    return {
      error: '--campaign-disposition-authority and --campaign-disposition-policy cannot be combined',
    };
  }
  return output;
}

function parseImplementReviewArgs(rawArgs) {
  const output = {
    promptFile: null,
    priorStatus: null,
    branch: null,
    base: null,
    cwd: null,
    maxRounds: null,
    requireQualifiedReviewer: true,
    verifyCmd: null,
    noVerifyFirst: false,
    resume: false,
    campaignContract: null,
    campaignSeal: null,
    campaignLedger: null,
    campaignDispositionAuthority: null,
    campaignDispositionPolicy: null,
    lifecycleReceipt: null,
    missionPrepared: null,
    campaignManaged: true,
    legacyUnmanaged: false,
  };
  let sawRequireQualifiedReviewer = false;
  let sawAllowUnqualifiedReviewer = false;

  let i = 0;
  while (i < rawArgs.length) {
    const arg = rawArgs[i];
    if (arg === '--prompt-file') {
      const value = rawArgs[i + 1];
      if (!value) {
        return { error: '--prompt-file requires a value' };
      }
      output.promptFile = value;
      i += 2;
      continue;
    }
    if (arg === '--prior-status') {
      const value = rawArgs[i + 1];
      if (!value || !['none', 'no_verdict', 'ambiguous'].includes(value)) {
        return { error: '--prior-status must be none|no_verdict|ambiguous' };
      }
      output.priorStatus = value;
      i += 2;
      continue;
    }
    if (arg === '--campaign-contract') {
      const value = rawArgs[i + 1];
      if (!value) {
        return { error: '--campaign-contract requires a value' };
      }
      output.campaignContract = value;
      i += 2;
      continue;
    }
    if (arg === '--campaign-seal') {
      const value = rawArgs[i + 1];
      if (!value) {
        return { error: '--campaign-seal requires a value' };
      }
      output.campaignSeal = value;
      i += 2;
      continue;
    }
    if (arg === '--campaign-ledger') {
      const value = rawArgs[i + 1];
      if (!value) {
        return { error: '--campaign-ledger requires a value' };
      }
      output.campaignLedger = value;
      i += 2;
      continue;
    }
    if (arg === '--lifecycle-receipt') {
      const value = rawArgs[i + 1];
      if (!value) {
        return { error: '--lifecycle-receipt requires a value' };
      }
      output.lifecycleReceipt = value;
      i += 2;
      continue;
    }
    if (arg === '--mission-state') {
      return {
        error: '--mission-state is not accepted by the engine; use --mission-prepared',
      };
    }
    if (arg === '--mission-prepared') {
      const value = rawArgs[i + 1];
      if (!value) {
        return { error: '--mission-prepared requires a value' };
      }
      output.missionPrepared = value;
      i += 2;
      continue;
    }
    if (arg === '--campaign-disposition-authority') {
      const value = rawArgs[i + 1];
      if (!value) {
        return { error: '--campaign-disposition-authority requires a value' };
      }
      output.campaignDispositionAuthority = value;
      i += 2;
      continue;
    }
    if (arg === '--campaign-disposition-policy') {
      const value = rawArgs[i + 1];
      if (!value) {
        return { error: '--campaign-disposition-policy requires a value' };
      }
      output.campaignDispositionPolicy = value;
      i += 2;
      continue;
    }
    if (arg === '--legacy-unmanaged') {
      output.legacyUnmanaged = true;
      output.campaignManaged = false;
      i += 1;
      continue;
    }
    if (arg === '--branch') {
      const value = rawArgs[i + 1];
      if (!value) {
        return { error: '--branch requires a value' };
      }
      output.branch = value;
      i += 2;
      continue;
    }
    if (arg === '--base') {
      const value = rawArgs[i + 1];
      if (!value) {
        return { error: '--base requires a value' };
      }
      output.base = value;
      i += 2;
      continue;
    }
    if (arg === '--cwd') {
      const value = rawArgs[i + 1];
      if (!value) {
        return { error: '--cwd requires a value' };
      }
      output.cwd = value;
      i += 2;
      continue;
    }
    if (arg === '--max-rounds') {
      const value = rawArgs[i + 1];
      if (!value) {
        return { error: '--max-rounds requires a value' };
      }
      const n = Number(value);
      if (!Number.isInteger(n) || n < 1) {
        return { error: `invalid --max-rounds value: ${value}` };
      }
      output.maxRounds = n;
      i += 2;
      continue;
    }
    if (arg === '--verify-cmd') {
      const value = rawArgs[i + 1];
      if (!value) {
        return { error: '--verify-cmd requires a value' };
      }
      output.verifyCmd = value;
      i += 2;
      continue;
    }
    if (arg === '--no-verify-first') {
      output.noVerifyFirst = true;
      i += 1;
      continue;
    }
    if (arg === '--require-qualified-reviewer') {
      sawRequireQualifiedReviewer = true;
      output.requireQualifiedReviewer = true;
      i += 1;
      continue;
    }
    if (arg === '--allow-unqualified-reviewer') {
      sawAllowUnqualifiedReviewer = true;
      output.requireQualifiedReviewer = false;
      i += 1;
      continue;
    }
    if (arg === '--no-review-spec') {
      output.noReviewSpec = true;
      i += 1;
      continue;
    }
    if (arg === '--resume') {
      output.resume = true;
      i += 1;
      continue;
    }
    return { error: `unknown engine implement-review option: ${arg}` };
  }

  if (sawRequireQualifiedReviewer && sawAllowUnqualifiedReviewer) {
    return { error: 'flags --require-qualified-reviewer and --allow-unqualified-reviewer cannot be combined' };
  }
  output.reviewerQualificationForced = sawRequireQualifiedReviewer; // the only flag that keeps the l4 block

  if (!output.promptFile || !output.branch || !output.base) {
    return { error: 'flags --prompt-file, --branch, --base are required' };
  }
  if (output.legacyUnmanaged && output.campaignContract) {
    return { error: '--legacy-unmanaged cannot be combined with --campaign-contract' };
  }
  if (!output.legacyUnmanaged && !output.campaignContract) {
    return { error: '--campaign-contract is required; use --legacy-unmanaged only for compatibility' };
  }
  if (output.campaignDispositionAuthority && output.campaignDispositionPolicy) {
    return {
      error: '--campaign-disposition-authority and --campaign-disposition-policy cannot be combined',
    };
  }
  if (output.legacyUnmanaged
      && (output.campaignDispositionAuthority || output.campaignDispositionPolicy)) {
    return { error: 'campaign disposition controls require --campaign-contract' };
  }
  if (output.legacyUnmanaged && output.lifecycleReceipt) {
    return { error: '--lifecycle-receipt requires --campaign-contract' };
  }

  return output;
}

function failUsage(message = '') {
  if (message) {
    process.stderr.write(`ERROR: ${message}\n`);
  }
  printHelp();
  process.exit(2);
}

const args = process.argv.slice(2);
if (args.length === 0 || args[0] === '-h' || args[0] === '--help' || args[0] === 'help') {
  printHelp();
  process.exit(0);
}

if (args[0] === 'status') {
  // process.exit() truncates a pipe's stdout at ~64 KiB when written asynchronously; write the status
  // output with fs.writeSync (retrying EAGAIN on a non-blocking pipe) so it is complete before the exit below.
  const syncStdout = {
    isTTY: process.stdout.isTTY,
    columns: process.stdout.columns,
    write(text) {
      const buf = Buffer.from(String(text), 'utf8');
      let off = 0;
      while (off < buf.length) {
        try {
          off += fs.writeSync(1, buf, off, buf.length - off);
        } catch (error) {
          if (error && error.code === 'EAGAIN') { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1 + Math.floor(Math.random() * 10)); continue; }
          if (error && error.code === 'EPIPE') return true;
          throw error;
        }
      }
      return true;
    },
  };
  const statusRc = runStatusCli(args.slice(1), { cwd: process.cwd(), stdout: syncStdout });
  // null = a long-lived watcher (status runs --watch) that exits from its own signal handler;
  // return so the dispatch below does not run and fail the usage check.
  if (statusRc !== null) process.exit(statusRc);
  return;
}

if (args[0] === 'campaign') {
  process.exit(runCampaignCli(args.slice(1), { cwd: process.cwd() }));
}

if (args[0] === 'merge') {
  process.exit(runMergeCli(args.slice(1), {
    cwd: process.cwd(),
    stdout: process.stdout,
    stderr: process.stderr,
  }));
}

if (args[0] === 'mission') {
  // Deferred import: the Mission CLI module loads only when this subcommand is
  // invoked (plan P2 single root route to src/mission/cli.js).
  const { runMissionCli } = require('../src/mission/cli');
  process.exit(runMissionCli(args.slice(1), { cwd: process.cwd() }));
}

if (args[0] === 'handover') {
  process.exit(require('../scripts/lib/cli-handover').run(args.slice(1)));
}

if (args[0] === 'do' || args[0] === 'review') {
  // Thin unified wrappers over the dispatch rails (scripts/lib/cli-do-review.js).
  // Deferred require: the module is only needed on this subcommand.
  process.exit(require('../scripts/lib/cli-do-review').main(args, {
    stdout: process.stdout,
    stderr: process.stderr,
    env: process.env,
    cwd: process.cwd(),
  }));
}

if (args[0] === 'when') {
  // Deferred require: the module is only needed on this subcommand; it exits itself.
  require('../scripts/lib/cli-when').main(args.slice(1));
  return;
}

if (args[0] === 'dispatch') {
  if (args[1] !== 'review') {
    failUsage(`unknown dispatch subcommand: ${args.slice(1).join(' ') || '<missing>'}`);
  }
  const result = dispatchReview(args.slice(2), {
    stdio: 'inherit',
    env: process.env,
  });
  if (result.error) {
    process.stderr.write(`ERROR: ${result.error.message}\n`);
    process.exit(2);
  }
  if (result.signal) {
    process.stderr.write(`ERROR: dispatch review terminated by signal ${result.signal}\n`);
    process.exit(1);
  }
  process.exit(result.status === null ? 1 : result.status);
}

if (args[0] === 'engine') {
  if (args[1] !== 'review-loop') {
    if (args[1] === 'implement-review' || args[1] === 'review-candidate') {
      const reviewCandidateMode = args[1] === 'review-candidate';
      const parsed = reviewCandidateMode
        ? parseReviewCandidateArgs(args.slice(2))
        : parseImplementReviewArgs(args.slice(2));
      if (parsed.error) {
        failUsage(parsed.error);
      }
      if (reviewCandidateMode) {
        const refuse = (code, reason) => {
          process.stdout.write(`${JSON.stringify({
            status: 'blocked',
            phase: 'review_candidate',
            code,
            reason,
            dispatcher_called: false,
            model_calls: 0,
          })}\n`);
          process.exit(1);
        };
        let sealed;
        try {
          sealed = JSON.parse(fs.readFileSync(
            path.resolve(parsed.cwd || process.cwd(), parsed.campaignContract),
            'utf8',
          ));
        } catch (error) {
          refuse('campaign_contract_unreadable', error.message || String(error));
        }
        if (!sealed || typeof sealed.base_sha !== 'string' || typeof sealed.branch !== 'string'
            || !sealed.adoption || typeof sealed.adoption !== 'object') {
          refuse(
            'review_candidate_mode_mismatch',
            'engine review-candidate requires a sealed adoption contract',
          );
        }
        parsed.base = sealed.base_sha;
        parsed.branch = sealed.branch;
        parsed.authorFamily = typeof sealed.adoption.author_family === 'string'
          ? sealed.adoption.author_family : null;
      }
      const level = String(process.env.AUTOPILOT_LEVEL || '').toLowerCase();
      if (parsed.legacyUnmanaged && (level === 'l5' || level === 'l6')) {
        process.stdout.write(`${JSON.stringify({
          status: 'blocked',
          phase: 'campaign_contract',
          reason: '--legacy-unmanaged is prohibited for L5/L6',
          campaign_control: {
            status: 'legacy_unmanaged_rejected',
            deprecated: true,
            removal_release: 'v2.35.0',
            removal_deadline: '2026-08-31',
          },
        })}\n`);
        process.exit(1);
      }
      if (!parsed.legacyUnmanaged
          && campaignCarriesMissionProjection(
            parsed.campaignContract, parsed.cwd || process.cwd(),
          )) {
        const admission = validateManagedDevFlowAdmission({
          repoRoot: parsed.cwd || process.cwd(),
          effectiveLevel: level,
          campaignContract: parsed.campaignContract,
        });
        if (!admission.valid) {
          process.stdout.write(`${JSON.stringify(devFlowAdmissionRejection(admission.reason))}\n`);
          process.exit(1);
        }
      }
      // v2.36.7 (owner ruling 2026-09-06, cuda WIZHALL): under an l4 marker there is no strict
      // provider bootstrap, so `reviewer_qualified` can never be host-verified and the default
      // requireQualifiedReviewer=true blocked every l4 managed implement-review at
      // reviewer_qualification. The requirement is WAIVED at l4 (not satisfied): the reviewer
      // still runs, the ledger records `reviewer_qualification: waived` with this reason, and
      // an explicit --require-qualified-reviewer still forces the block. l5/l6 unchanged.
      // Applies whenever the requirement is not explicitly forced: the l4 default AND an
      // explicit --allow-unqualified-reviewer both get the recorded waiver (review 🟠: the
      // explicit allow used to be MORE restrictive than the default, because the final
      // review stage re-imposed the requirement when no waiver string was present).
      // v2.36.8: l4 now compiles the strict bootstrap below (l4 roster profile). When that
      // bootstrap's live readiness is consumed it certifies the reviewer seat and the engine
      // records NO waiver; the waiver string only lands in the ledger when the bootstrap does
      // not certify the reviewer (engine-side condition, KR4).
      if (level === 'l4' && !parsed.reviewerQualificationForced) {
        parsed.requireQualifiedReviewer = false;
        parsed.reviewerQualificationWaived = 'l4: the host provider bootstrap did not certify the reviewer seat for this run, so reviewer qualification is not host-verified; waived by recorded operator policy (owner ruling 2026-09-06) — pass --require-qualified-reviewer to force the block';
      }
      let strictL5Bootstrap = null;
      // v2.36.8: l4 joins l5/l6 — same live-probed, host-owned readiness bundle, with the l4
      // roster profile (implementer + reviewer required; VA seat and QC panel optional).
      if (level === 'l4' || level === 'l5' || level === 'l6') {
        try {
          strictL5Bootstrap = createStrictL5ProviderBootstrap({
            cwd: parsed.cwd || process.cwd(),
            level,
            // BL-0090 P3: review-only admission probes only the seats it uses.
            ...(reviewCandidateMode ? { reviewOnly: true } : {}),
          });
        } catch (error) {
          process.stdout.write(`${JSON.stringify({
            status: 'blocked',
            phase: 'provider_readiness',
            reason: error.message || String(error),
            rejection_code: error.code || 'strict_l5_provider_bootstrap_invalid',
            dispatcher_called: false,
            model_calls: 0,
          })}\n`);
          process.exit(1);
        }
      }
      let campaignDispositionProvider = null;
      try {
        if (parsed.campaignDispositionAuthority) {
          campaignDispositionProvider = compileCampaignDispositionProvider(
            loadCampaignDispositionAuthority(path.resolve(
              parsed.cwd || process.cwd(),
              parsed.campaignDispositionAuthority,
            )),
          );
        } else if (parsed.campaignDispositionPolicy) {
          campaignDispositionProvider = compileCampaignDispositionPolicy(
            parsed.campaignDispositionPolicy,
          );
        }
      } catch (error) {
        process.stdout.write(`${JSON.stringify({
          status: 'blocked',
          phase: 'campaign_disposition_authority',
          reason: error.message || String(error),
        })}\n`);
        process.exit(1);
      }
      // The prepared receipt is resolved through the Git common-dir Mission
      // registry. CLI callers cannot select an arbitrary Mission state path.
      const engineOptions = {
        cwd: parsed.cwd || process.cwd(),
        campaignDispositionProvider,
        ...(strictL5Bootstrap ? {
          providerReadinessAuthority: strictL5Bootstrap.providerReadinessAuthority,
          qualificationProvider: strictL5Bootstrap.qualificationProvider,
        } : {}),
      };
      if (parsed.missionPrepared) {
        engineOptions.missionPreparedReceiptPath = path.resolve(
          parsed.cwd || process.cwd(),
          parsed.missionPrepared,
        );
      }
      const { createEmitter } = require('../scripts/lib/agent-event-emit');
      const _aeeEmitter = createEmitter({ role: reviewCandidateMode ? 'reviewer' : 'implementer', runner: 'claude' });
      _aeeEmitter.accepted();
      const implementReviewEngine = new AutopilotEngine(engineOptions);
      const result = implementReviewEngine
        .runImplementationReviewLoop(strictL5Bootstrap
          ? { ...parsed, roster: strictL5Bootstrap.roster }
          : parsed);
      _aeeEmitter.ended(result.status === 'converged' ? 0 : 1, result.status || '');
      // Stage graph (plan §2.7 writers): the per-deliverable review converged = that unit's `verify`. Fail-open.
      if (!reviewCandidateMode) implementReviewEngine.stageVerifyOnConverge(result);
      for (const line of formatCampaignAdvisories(result.campaign_control)) process.stderr.write(`${line}\n`);
      const panelNotices = [];
      for (const panelObj of [result && result.review, result && result.final_panel]) {
        if (panelObj && Array.isArray(panelObj.panel_report)) {
          for (const line of panelObj.panel_report) {
            if (typeof line === 'string' && line && !panelNotices.includes(line)) {
              panelNotices.push(line);
            }
          }
        }
      }
      for (const line of panelNotices) process.stderr.write(`${line}\n`);
      process.stdout.write(`${JSON.stringify(result)}\n`);
      process.exit(result.status === 'converged' ? 0 : 1);
    }

    failUsage(`unknown engine subcommand: ${args.slice(1).join(' ') || '<missing>'}`);
  }
  const result = resolveReviewLoop(args.slice(2), {
    stdio: 'inherit',
    env: process.env,
  });
  if (result.error) {
    process.stderr.write(`ERROR: ${result.error.message}\n`);
    process.exit(2);
  }
  if (result.signal) {
    process.stderr.write(`ERROR: engine review-loop terminated by signal ${result.signal}\n`);
    process.exit(1);
  }
  process.exit(result.status === null ? 1 : result.status);
}

if (args[0] === 'harness') {
  const result = runHarnessCli(args.slice(1), {
    stdout: process.stdout,
    stderr: process.stderr,
  });
  process.exit(result.status);
}

if (args[0] === 'endpoints') {
  const result = runEndpointsCli(args.slice(1), {
    stdout: process.stdout,
    stderr: process.stderr,
    env: process.env,
    cwd: process.cwd(),
  });
  process.exit(result.status);
}

failUsage(`unknown command: ${args.join(' ')}`);
