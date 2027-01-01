#!/usr/bin/env node
'use strict';

// hetero-review-loop.js — multi-seat review loop driver: collect / finalize / opt-out (see --help).
// Stage event: `[stage:review/genN] <verdict>` when a generation is finalized (scripts/lib/stage-event.js).
// Packet mode (--packets <file> --packet <id>) carries a range too big for one review packet by
// splitting it BY PATH into per-packet phases that a set check proves cover the range exactly once
// (check-phase-review-receipt.js --packets); it never excludes a path. Without those flags every
// behavior is unchanged. Plan: project/plans/_archive/2026/10/2026-10-11-review-packet-mode.md.

const fs = require('fs');
const path = require('path');
const process = require('process');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const deriveReceiptState = require('./lib/review-chain-derive');
const { majorDispositionError, downgradeMisuseError } = deriveReceiptState;
const { isSafeSeatId } = require('./lib/seat-id-guard');
const { stageWrite, familyOfEngine } = require('./lib/stage-write');
const familyGate = require('./lib/review-family-gate');
const { invalidSeatModels } = require('./lib/seat-model-id');
const { portableRawLogInPlace } = require('./lib/raw-log-path');
const codexFallback = require('./lib/qc-panel-codex-fallback');
const findingClass = require('./lib/finding-class');
const repairRecheck = require('./lib/repair-recheck');
// Fleet-Task 01MAHPMW90WMMF1HA1F2N3W4RA: a caller's GIT_DIR (git hook, `!` alias,
// `rebase --exec`) would redirect the git calls below to the launching repo while cwd
// judges public — private content then reaches the restricted engine. Clear the
// repo-selecting GIT_* set before any argument or git call — main program only: a
// required instance must not touch the importer's environment.
// Contract and rationale: lib/git-env-sanitize.js.
if (require.main === module) require('./lib/git-env-sanitize').gitEnvSanitize();

function assertSafeSeatId(id) {
  if (!isSafeSeatId(id)) {
    console.error(`ERROR: Unsafe seat id '${id}'`);
    process.exit(1);
  }
}

function writeFileSyncAtomic(targetPath, content) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpName = `.tmp-${Date.now()}-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const tmpPath = path.join(dir, tmpName);
  try {
    fs.writeFileSync(tmpPath, content);
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch (_e) {}
    throw err;
  }
}

// Exclusive lock around a chain.json read-modify-write. mkdir is atomic, so the lock directory
// <chain>.lock is the mutex. The holder writes a pid+random token file inside it and release() removes
// the lock only while that token is still there, so a holder whose lock was broken as stale can never
// delete its successor's lock. A stale lock (crashed holder) is broken by atomically renaming the
// directory to a unique tombstone (only one waiter's rename can succeed) and re-checking the
// tombstone's age before discarding it. Waiting is bounded: past the timeout the caller gets a loud
// error instead of a lost or interleaved update. A process.on('exit') hook releases the lock on any
// process.exit inside the locked region.
function acquireChainLock(chainPath) {
  const lockPath = `${chainPath}.lock`;
  const timeoutMs = Number(process.env.AUTOPILOT_CHAIN_LOCK_TIMEOUT_MS) > 0 ? Number(process.env.AUTOPILOT_CHAIN_LOCK_TIMEOUT_MS) : 15000;
  const staleMs = Number(process.env.AUTOPILOT_CHAIN_LOCK_STALE_MS) > 0 ? Number(process.env.AUTOPILOT_CHAIN_LOCK_STALE_MS) : 30000;
  const ownerFile = path.join(lockPath, 'owner');
  const token = `${process.pid}-${crypto.randomBytes(8).toString('hex')}`;
  fs.mkdirSync(path.dirname(chainPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      fs.mkdirSync(lockPath);
      try { fs.writeFileSync(ownerFile, token); } catch (_e) { /* a breaker may already have taken the dir; release() re-checks */ }
      break;
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
      let ageMs;
      try { ageMs = Date.now() - fs.statSync(lockPath).mtimeMs; } catch (_e) { continue; } // released meanwhile: retry
      if (ageMs > staleMs) {
        const tomb = `${lockPath}.dead-${token}`;
        try { fs.renameSync(lockPath, tomb); } catch (_e) { continue; } // another waiter won the break
        let tombAge = Infinity;
        try { tombAge = Date.now() - fs.statSync(tomb).mtimeMs; } catch (_e) { /* gone */ }
        if (tombAge <= staleMs) {
          // The lock was replaced by a fresh holder between our stat and rename: put it back.
          try { fs.renameSync(tomb, lockPath); continue; } catch (_e) { /* fall through to discard */ }
        }
        try { fs.rmSync(tomb, { recursive: true, force: true }); } catch (_e) { /* best effort */ }
        continue;
      }
      if (Date.now() >= deadline) {
        console.error(`ERROR: Timed out after ${timeoutMs}ms waiting for the chain.json lock ${lockPath} (another collect/finalize holds it; remove it if none is running)`);
        process.exit(1);
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    process.removeListener('exit', release);
    try {
      if (fs.readFileSync(ownerFile, 'utf8') !== token) return; // not ours any more
      fs.rmSync(lockPath, { recursive: true, force: true });
    } catch (_e) { /* already gone */ }
  };
  process.on('exit', release);
  return release;
}

// Events feed (autopilot.events/1, src/status/events/sources/review.js): remember where this repo's ledgers live.
// One O_APPEND write of one short line to <git-common-dir>/autopilot/review-ledgers.txt, called with the chain lock
// held. Fail-open and silent: a feed pointer never changes a review's output or exit code. Readers dedupe and trim
// lines, so a lost race only duplicates a line.
function recordLedgerPointer(ledgerDir, repoRoot) {
  try {
    const cwd = repoRoot || process.cwd();
    const res = spawnSync('git', ['rev-parse', '--git-common-dir'], { encoding: 'utf8', cwd });
    if (res.status !== 0 || !res.stdout) return;
    const commonDir = fs.realpathSync(path.resolve(cwd, res.stdout.trim()));
    const line = `${path.resolve(ledgerDir)}\n`;
    if (Buffer.byteLength(line) > 4000) return;
    const pointer = path.join(commonDir, 'autopilot', 'review-ledgers.txt');
    fs.mkdirSync(path.dirname(pointer), { recursive: true });
    try {
      if (fs.readFileSync(pointer, 'utf8').split('\n').some((l) => l.trim() === path.resolve(ledgerDir))) return;
    } catch (_e) { /* no pointer file yet */ }
    const fd = fs.openSync(pointer, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT, 0o644);
    try { fs.writeSync(fd, line); } finally { fs.closeSync(fd); }
  } catch (_e) { /* fail-open */ }
}

// Fixed default ledger when --ledger is omitted (PM ruling, usage/duration + repair recheck work):
// ${AUTOPILOT_STATE_DIR:-$HOME/.autopilot}/review-ledgers/<repo-basename>/<branch-slug>/ so every review of a
// branch lands in one place a later `recheck` or the events feed can find without anyone remembering a path.
function ledgerDefaultDir(flags) {
  const repoRoot = flags['repo-root'] ? path.resolve(flags['repo-root']) : process.cwd();
  const git = (args) => {
    const res = spawnSync('git', args, { encoding: 'utf8', cwd: repoRoot });
    return res.status === 0 ? res.stdout.trim() : '';
  };
  const common = git(['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const top = git(['rev-parse', '--show-toplevel']);
  const repoDir = common && path.basename(common) === '.git' ? path.dirname(common) : (top || repoRoot);
  const branch = typeof flags.branch === 'string' && flags.branch ? flags.branch : (git(['rev-parse', '--abbrev-ref', 'HEAD']) || 'HEAD');
  const slug = (value) => String(value).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^\.+/, '_') || '_';
  const stateDir = process.env.AUTOPILOT_STATE_DIR || path.join(process.env.HOME || '', '.autopilot');
  return path.join(stateDir, 'review-ledgers', slug(path.basename(repoDir)), slug(branch));
}

function resolveLedgerDir(flags) {
  return path.resolve(typeof flags.ledger === 'string' && flags.ledger ? flags.ledger : ledgerDefaultDir(flags));
}

function withChainLock(chainPath, fn) {
  const release = acquireChainLock(chainPath);
  try {
    return fn();
  } finally {
    release();
  }
}

// Trusted floor for reviewed seats — the SAME sources check-phase-review-receipt.js honours
// (--min-reviewed-seats flag, else AUTOPILOT_MIN_REVIEWED_SEATS, else all seats), same grammar.
const CANONICAL_POSITIVE_INT_RE = /^[1-9][0-9]*$/;
function resolveMinReviewedSeats(flags, totalSeats) {
  let raw; let source;
  if (flags['min-reviewed-seats'] !== undefined) { raw = flags['min-reviewed-seats']; source = '--min-reviewed-seats'; }
  else if (flags['min-seats'] !== undefined) { raw = flags['min-seats']; source = '--min-seats'; }
  else if (flags['min_reviewed_seats'] !== undefined) { raw = flags['min_reviewed_seats']; source = '--min_reviewed_seats'; }
  else if (process.env.AUTOPILOT_MIN_REVIEWED_SEATS !== undefined) { raw = process.env.AUTOPILOT_MIN_REVIEWED_SEATS; source = 'AUTOPILOT_MIN_REVIEWED_SEATS'; }
  else return { value: totalSeats === null ? null : totalSeats, source: 'default: all seats' };
  const str = String(raw);
  if (!CANONICAL_POSITIVE_INT_RE.test(str)) {
    console.error(`ERROR: Invalid ${source} value '${raw}': must be a canonical positive integer`);
    process.exit(1);
  }
  return { value: parseInt(str, 10), source };
}

const { EXCLUDE_ALLOWLIST, isPathspecAllowed, loadConsumerExcludeAllowlist } = require('./lib/exclude-allowlist');
const reviewPackets = require('./lib/review-packets');
const foldUpstream = require('./lib/fold-upstream');
const { fromEnv: attributionFromEnv } = require('./lib/event-attribution');

// Packet mode (collect/finalize): --packets <packets.json> --packet <id> makes this call one packet of a
// packet set — its own phase `<set>-<id>`, reviewing only that packet's files of the full range. Returns
// null when neither flag is given (the unchanged, whole-range path). Plan: project/plans/_archive/2026/10/2026-10-11-review-packet-mode.md.
function resolvePacketFlags(flags) {
  if (flags.packets === undefined && flags.packet === undefined) return null;
  if (typeof flags.packets !== 'string' || typeof flags.packet !== 'string') {
    console.error('ERROR: --packets <packets.json> and --packet <id> must be given together');
    process.exit(2);
  }
  if (flags.exclude !== undefined) {
    console.error('ERROR: --exclude cannot be combined with --packets: a packet set covers every changed path, it never leaves one out');
    process.exit(2);
  }
  const loaded = reviewPackets.loadPacketsFile(path.resolve(flags.packets));
  if (!loaded.ok) {
    console.error(`ERROR: Invalid packets file: ${loaded.errors.join('; ')}`);
    process.exit(1);
  }
  if (!Object.prototype.hasOwnProperty.call(loaded.packets, flags.packet)) {
    console.error(`ERROR: Unknown packet '${flags.packet}' (the set '${loaded.set}' has: ${Object.keys(loaded.packets).join(', ')})`);
    process.exit(2);
  }
  const phase = reviewPackets.packetPhase(loaded.set, flags.packet);
  if (flags.phase !== undefined && flags.phase !== phase) {
    console.error(`ERROR: --phase '${flags.phase}' conflicts with the packet phase '${phase}' (derived as <set>-<packet>); omit --phase`);
    process.exit(2);
  }
  return {
    set: loaded.set,
    id: flags.packet,
    phase,
    packets: loaded.packets,
    paths: loaded.packets[flags.packet],
    sha256: loaded.sha256,
    file: path.resolve(flags.packets),
  };
}

function showHelp() {
  console.log(`Usage: node scripts/hetero-review-loop.js <subcommand> [flags]

Subcommands:
  collect     Collect reviews across seat panel for a generation
  finalize    Finalize review generation, aggregate verdict, and write receipt
  refinalize  Re-derive chain stamps, verdict and receipt of an already finalized chain (--generation = last entry);
              refuses when any finalized generation's findings/dispositions no longer match their recorded sha256
              --add-resolutions <file> [--repo-root <path>]: file = [{ id, rationale, fix_sha, reviewed_head }];
              closes open verified findings after the fact through review-<phase>/resolutions-addendum.json
              (pinned in the receipt as resolutions_addendum). Verified against the chain and git, else exit 1.
  opt-out     Record opt-out receipt for review loop
  recheck     Generation-cap repair recheck: after the diff is repaired, ONE cheap seat of a family other than the
              implementer's answers fixed | not_fixed per unresolved verified Critical/Major finding across generations
              1..--generation (each carrying from_generation, from_head, and fix_range), against the hunks of its
              originating generation head..repaired head that touch that finding's file:line. It cannot raise findings.
              Writes review-<phase>/recheck-g<N>.json (all fixed: SHIP-AS-IS / generation_cap_repair_recheck_passed;
              any not_fixed: FIX-THEN-SHIP listing ONLY those, generation_cap_requires_depth_0_adjudication).
              --phase <id> --generation <n> [--ledger <dir>] [--branch <b>] [--repaired-head <rev>] [--seats <specs>]
              [--repo-root <path>] [--timeout <d>]. The chain and receipt are not modified. Exit 0 passed or failed, 5 otherwise.
  fix-round   Admit an implementer fix report against a review JSON (fixture or ledger).
              Rejects a report that omits class_scan for a class the review gave.
              From generation 2, a class that also appeared in the previous round is
              same_class_repeat:<class>: the previous round was incomplete, and the
              class is escalated to another implementer engine (or the lane seat),
              never sent back to the same engine.

Common flags:
  --repo-root <path>    Path to target git repository
  --ledger <dir>        Path to ledger directory (default: \${AUTOPILOT_STATE_DIR:-$HOME/.autopilot}/review-ledgers/<repo>/<branch-slug>/)
  --phase <id>          Phase identifier
  --help, -h            Show this help message

Packet mode (collect and finalize): a range too big for one review packet is split BY PATH, never by
exclusion:
  --packets <file>      packets.json (autopilot.review-packets/1): { set, packets: { <id>: [exact file paths] } }
  --packet <id>         Review only this packet's files; the phase is derived as <set>-<id> (omit --phase)
                        Generation 1 requires the packets to cover every changed path exactly once;
                        --exclude is refused. The whole set is gated by
                        check-phase-review-receipt.js --packets <file> (a lone packet receipt is refused).

Collect flags:
  --generation <n>      Generation number (integer >= 1)
  --branch <b>          Target git branch
  --phase-base <sha>    Base commit sha (required for generation 1)
  --seats <specs>       Comma-separated list of seats (engine/effort@runner[:endpoint])
  --implementer-engine <id[,id]>  Engine(s) that wrote the diff. Required at generation 1 (recorded in the
                        chain; a later generation reads it back). Its family must be known. finalize
                        will not return SHIP-AS-IS unless a reviewed seat is of another family.
  --spec-file <file>    Task specification file to pass to reviewer
  --exclude <specs>     Comma-separated git pathspecs to exclude from diff
  --expect-range <r>    full | delta | <base>..<head>: the range the reviewers are expected to cover.
                        Overrides a 'Range:' line in the first paragraph of the spec file. collect
                        warns when it differs from the base..head actually collected; nothing declared,
                        nothing checked.
  --strict-range        Turn the range warning into an error raised before g<N>/ exists
  --allow-same-family   Allow two seats from the same model family (downgrades same_family_vote refusal to a warning)
  --full-range          Generation > 1 only: review <generation 1 base>..<head> instead of the delta from
                        the previous head. Opt-in; the chain entry and range.json gain range_mode: "full",
                        which only a checker from this version accepts.
  --merge-target <ref>  Generation > 1 delta only: when the branch merged <ref> (default origin/develop)
                        after the previous head, review from that upstream folded into the previous head
                        (git merge-tree) so the diff holds the branch's own changes only; refused if the
                        fold conflicts. range.json records folded_upstream.
  --timeout <duration>  Timeout for dispatch (default: 20m)
  --allow-seat-gap      Allow generation to proceed even if some seats return no_verdict — but only
                        down to the receipt floor (--min-reviewed-seats <n> / AUTOPILOT_MIN_REVIEWED_SEATS,
                        default: all seats). Below it the generation is recorded aborted
                        (seat_gap_below_min) instead of a pending entry the checker would refuse forever.
  --min-reviewed-seats <n>  Reviewed-seat floor (aliases --min-seats, --min_reviewed_seats, env
                        AUTOPILOT_MIN_REVIEWED_SEATS — the checker's own spellings). Applied to
                        every generation, gap or not; validated before any seat is dispatched.
                        Pass the same value to check-phase-review-receipt.js.

Generation numbers are never reused. If a generation is aborted (e.g. the target branch
moved during collection, or a seat's findings failed to parse), its evidence directory is
left untouched on disk and stays referenced from chain.json; collect the next generation
number instead — it continues from the aborted generation's base. An aborted generation
contributes nothing to finalize (it closes no earlier finding) and check-phase-review-receipt
accepts it only when a finalized generation follows it (v2.36.3).

Finalize flags:
  --generation <n>      Generation number (integer >= 1)
  --dispositions <file> Path to dispositions JSON file
  --branch <b>          Target git branch (optional)
  --controller-notes <file>  Depth-0 authored free text. Appended to hands-brief.md
                        under "Controller notes:" and scanned with the other
                        controller-written lines (engine, branch, base, head).
                        Verbatim finding text, finding ids, and seat names are
                        not scanned. Must be a readable regular file.

  --allow-unresolved    finalize refuses by default (exit 1, nothing written) when the verdict is
                        SHIP-AS-IS but verified findings of earlier generations remain open with no
                        resolution. Resolve them (a "resolutions" entry in the dispositions file) or
                        pass --allow-unresolved --reason "<text>" to leave them open on purpose; the
                        receipt then records unresolved_allowed { reason, ids }.
  --reason <text>       Required, non-empty, with --allow-unresolved (refused without it).
  --same-family-exception "<source>: <reason>"
                        Cross-family rule: SHIP-AS-IS needs a reviewed seat whose family differs from the
                        implementer's (capability_warnings no_cross_family_seat otherwise, verdict
                        FIX-THEN-SHIP). Only this flag lifts it, and only with a source: a decision card
                        id (d-xxxxxxxx) or a fleet message id (26-char ULID). Recorded in the chain
                        entry; the checker accepts only that recorded form. No env var or other flag
                        (--allow-seat-gap, AUTOPILOT_MIN_REVIEWED_SEATS) skips it.

Opt-out flags:
  --knob <knob>         Review knob to opt out (plan_review|hetero_review)

Environment overrides:
  AUTOPILOT_DISPATCH_REVIEW_SCRIPT  Path to reviewer dispatcher script (overrides default dispatch-review.sh)
  AUTOPILOT_REVIEW_LOOP_RESOLVER    Path to review-loop resolver script (overrides default resolve-review-loop.sh)
  AUTOPILOT_CHECK_REDISPATCH_PROMPT_SCRIPT Path to check-redispatch-prompt script (overrides default check-redispatch-prompt.sh)
  AUTOPILOT_FLEET_BIN      Fleet binary for the cap follow-up ticket dispatch (default: fleet; tests use a stub)
`);
}

function parseArgv(argv) {
  const flags = {};
  const positional = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      flags.help = true;
    } else if (arg.startsWith('--')) {
      const key = arg.slice(2);
      if (key === 'allow-seat-gap' || key === 'allow-unresolved' || key === 'strict-range' || key === 'full-range') {
        flags[key] = true;
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        flags[key] = argv[i + 1];
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }

  return { positional, flags };
}

function getResolverPath(_repoRoot) {
  if (process.env.AUTOPILOT_REVIEW_LOOP_RESOLVER) {
    return process.env.AUTOPILOT_REVIEW_LOOP_RESOLVER;
  }
  return path.join(__dirname, 'resolve-review-loop.sh');
}

function runResolver(resolverPath, repoRoot, fieldName) {
  const args = fieldName ? ['--field', fieldName] : [];
  const res = spawnSync(resolverPath, args, {
    encoding: 'utf8',
    cwd: repoRoot || process.cwd(),
    env: { ...process.env },
  });
  if (res.error) {
    const errDetail = res.error.message || String(res.error);
    console.error(`ERROR: Failed to run review-loop resolver (${resolverPath}): ${errDetail}`);
    process.exit(2);
  }
  if (res.status !== 0) {
    const errDetail = (res.stderr || '').trim() || (res.stdout || '').trim() || `exit code ${res.status}`;
    console.error(`ERROR: Review-loop resolver failed: ${errDetail}`);
    process.exit(2);
  }
  return (res.stdout || '').trim();
}

function resolveConfig(resolverPath, repoRoot) {
  const stdout = runResolver(resolverPath, repoRoot);
  try {
    return JSON.parse(stdout);
  } catch (e) {
    console.error(`ERROR: Failed to parse review-loop resolver JSON: ${e.message}`);
    process.exit(2);
  }
}

function resolveField(resolverPath, repoRoot, name) {
  return runResolver(resolverPath, repoRoot, name);
}

function parseSeatSpec(spec, id) {
  let seatStr = spec.trim();
  let endpoint = '';
  const colonIdx = seatStr.indexOf(':');
  if (colonIdx !== -1) {
    endpoint = seatStr.slice(colonIdx + 1);
    seatStr = seatStr.slice(0, colonIdx);
  }

  const atIdx = seatStr.indexOf('@');
  if (atIdx === -1) {
    throw new Error(`Invalid seat specification: ${spec}`);
  }
  const runner = seatStr.slice(atIdx + 1);
  const engineEffort = seatStr.slice(0, atIdx);

  const slashIdx = engineEffort.indexOf('/');
  if (slashIdx === -1) {
    throw new Error(`Invalid seat engine/effort in spec: ${spec}`);
  }
  const engine = engineEffort.slice(0, slashIdx);
  const effort = engineEffort.slice(slashIdx + 1);

  return {
    id,
    runner,
    engine,
    effort,
    endpoint: endpoint || undefined,
  };
}

// True only when resolve-endpoint.sh reports the endpoint with no URL and no token at all.
// Any other outcome (ready, half-configured, invalid name, resolver error) is left to dispatch.
function endpointNotConfigured(name) {
  const res = spawnSync(path.join(__dirname, 'resolve-endpoint.sh'), [name], { encoding: 'utf8' });
  if (res.status !== 1) return false;
  try {
    const j = JSON.parse(res.stdout);
    return j.ready === false && !j.token_present && !j.base_url;
  } catch (_e) {
    return false;
  }
}

// Quota status the account's capability store holds for this exact seat tuple (runner, model,
// effort, endpoint), as maintained by dispatch-review.sh passive capture and by operator
// `engine-capability-state.js record`. Returns the reset_at of an unexpired `exhausted` row,
// else null; any other state (available, limited, unknown, no row, read error) leaves the
// seat to dispatch.
function seatQuotaExhausted(seat) {
  const args = [path.join(__dirname, 'engine-capability-state.js'), 'current',
    '--runner', seat.runner, '--model', seat.engine, '--role', 'reviewer',
    '--endpoint', seat.endpoint || '@none'];
  if (seat.effort) args.push('--effort', seat.effort);
  const res = spawnSync(process.execPath, args, { encoding: 'utf8' });
  if (res.status !== 0) return null;
  try {
    const q = JSON.parse(res.stdout).capability.quota;
    return q && q.status === 'exhausted' ? { reset_at: q.reset_at || null } : null;
  } catch (_e) {
    return null;
  }
}

function checkSameFamilyVote(seats, allowSameFamily) {
  const collision = familyGate.findSameFamilyVote(
    seats,
    (s) => (s && s.family && s.family !== 'unknown' ? s.family : familyOfEngine(s && s.engine)),
  );
  if (!collision) return;
  const label = (s) => (s && s.runner ? `${s.engine}@${s.runner}` : (s && (s.engine || s.id)) || 'unknown');
  const message = `same_family_vote: ${label(collision.first)} and ${label(collision.second)} (${collision.family})`;
  if (!allowSameFamily) {
    console.error(`ERROR: ${message}`);
    process.exit(2);
  }
  console.error(`hetero-review-loop: warning: ${message}`);
}

function resolveSeatsWithPolicy(seatsArg, repoRoot, options = {}) {
  const allowSameFamily = Boolean(options && options.allowSameFamily);
  if (seatsArg) {
    const specs = seatsArg.split(',').map((s) => s.trim()).filter(Boolean);
    const seats = specs.map((spec, idx) => {
      const id = `s${idx}`;
      assertSafeSeatId(id);
      return parseSeatSpec(spec, id);
    });
    checkSameFamilyVote(seats, allowSameFamily);
    return {
      seats,
      policy: {
        crossFamilyRequired: true,
        requiredReviewFamilies: seats.length > 1 ? 2 : 1,
      },
    };
  }

  const resolver = getResolverPath(repoRoot);
  const fullJson = resolveConfig(resolver, repoRoot);

  const qcComplete = fullJson && fullJson.qc_panel_seats_complete;
  const qcSeats = fullJson && fullJson.qc_panel_seats;

  if (qcComplete !== true || !Array.isArray(qcSeats) || qcSeats.length === 0) {
    const cfgSource = (fullJson && (fullJson.config_source || fullJson.config_path)) || '';
    if (cfgSource) {
      console.error(`ERROR: Resolved qc panel is incomplete (${cfgSource})`);
    } else {
      console.error('ERROR: Resolved qc panel is incomplete');
    }
    process.exit(2);
  }

  const exclusion = require('./lib/local-reviewer-exclusion');
  const implSeat = exclusion.reviewedImplementer(process.env, {
    runner: fullJson.implementer_runner,
    endpoint: fullJson.implementer_endpoint,
    model: fullJson.implementer_engine,
  });
  const filteredPanel = exclusion.filterReviewers(qcSeats, implSeat);
  if (exclusion.implementerIsLocalQwen(implSeat) && filteredPanel.empty) {
    console.error(exclusion.REFUSAL);
    process.exit(2);
  }
  const qcKept = filteredPanel.seats;
  const seats = qcKept.map((seatObj, idx) => {
    let endpoint = seatObj.endpoint;
    if (endpoint === null || endpoint === undefined || endpoint === '' || endpoint === '@none') {
      endpoint = undefined;
    }
    const id = `s${idx}`;
    assertSafeSeatId(id);
    return {
      id,
      runner: seatObj.runner || '',
      engine: seatObj.model || '',
      effort: seatObj.effort || '',
      endpoint,
      family: typeof seatObj.family === 'string' && seatObj.family && seatObj.family !== 'unknown' ? seatObj.family : undefined,
    };
  });
  checkSameFamilyVote(seats, allowSameFamily);
  return {
    seats,
    policy: {
      crossFamilyRequired: !(fullJson && fullJson.cross_family_required === false),
      requiredReviewFamilies: fullJson && Number.isSafeInteger(fullJson.required_review_families)
        ? fullJson.required_review_families
        : (seats.length > 1 ? 2 : 1),
    },
  };
}

function resolveSeats(seatsArg, repoRoot) {
  return resolveSeatsWithPolicy(seatsArg, repoRoot).seats;
}

const SEVERITY_WORDS = new Set(['Critical', 'Major', 'Minor', 'Suggestion']);
const EMOJI_TO_WORD = {
  '🔴': 'Critical',
  '🟠': 'Major',
  '🟡': 'Minor',
  '🔵': 'Suggestion',
};

// depth0-R (PM ruling 01M9SS39Q6 item 3): at the generation cap the remaining blockers that are
// only test-coverage shaped, or that name no reachable scenario, are auto-demoted to notes and a
// follow-up ticket draft is written — the merge is not held for them. Only a blocking finding with
// a written reachable scenario (a product defect) still blocks. Shared with the convergence
// arithmetic (scripts/lib/loop-convergence.js) through finding-class.js.
const CAP_DEMOTE_REASONS = new Set(['no_reachable_scenario', 'coverage_class']);
const CAP_FOLLOWUP_DRAFT = 'cap-followup-draft.json';

// One finding of the finalized generation at the cap, already admitted: the demotion decision plus
// the fields the follow-up draft needs. A finding demoted AT ADMISSION (demoted_to_note, severity
// already Minor — M1a) is demoted again here with the same reason, so the cap judgment records every
// note the ruling covers; anything still blocking (a product defect with a written reachable
// scenario) returns { demoted: false } and keeps blocking. Returns { demoted: false } for anything
// that is not a demotion candidate, so the verdict logic never sees a demoted blocker as blocking.
//
// review astra D0R legacy-scenario-loss: a generation collected BEFORE the failure_scenario field
// was persisted (pre-depth0-R) can lack the field even though admission verified a reachable
// defect. A missing failure_scenario is therefore NOT evidence for demotion here — only the
// admission stamp (demoted_to_note) or a recognized coverage class demotes. Such a legacy finding
// keeps blocking; the fix is to recollect the generation so the scenario is persisted.
//
// ticket 01M9T2T5ZT cap-stale-demotion-stamp (astra item 1): the stamp is only evidence while its
// severity is still on the finding. demoteNoScenario rewrites the severity to Minor whenever it
// stamps, so a demoted_to_note on a CURRENTLY blocking severity (Critical/Major) is stale — an
// earlier decision the finding has since outgrown (e.g. the severity was re-raised, or a legacy
// writer stamped without demoting). The CURRENT severity is judged first: a blocking severity is
// blocking regardless of the stamp (the cap must not demote it — the probe's stale=false), and the
// finding falls through to the coverage branch below, so depth0-R is untouched: a coverage-class
// blocker with a written reachable scenario still auto-demotes at the cap even when it carries
// such a stale stamp. Only a stamp consistent with the current severity (non-blocking) keeps the
// old demotion and its recorded reason.
function capDemoteDecision(finding) {
  if (finding && finding.demoted_to_note === true && !findingClass.isBlockingSeverity(finding.severity)) {
    // review astra D0R cap-stamp-precedence: the admission stamp can predate the cap — admission
    // records no_reachable_scenario for a scenario-less finding WITHOUT demoting coverage early
    // (premature-coverage-demotion), so a coverage-class blocker carries that stamp into the cap
    // judgment. At the cap the shared precedence rule applies to stamped findings too: coverage
    // precedence outranks the stamped reason, so the reason is coverage_class for a coverage class
    // and the cap draft agrees with the convergence arithmetic (loop-convergence classifyFindings,
    // which assigns coverage_class to the same input). A non-coverage stamp keeps its recorded
    // reason (legacy-scenario-loss stamps are never rewritten).
    const reason = findingClass.isCoverageClass(finding.class)
      ? 'coverage_class'
      : (CAP_DEMOTE_REASONS.has(finding.demotion_reason) ? finding.demotion_reason : 'no_reachable_scenario');
    return {
      demoted: true,
      id: finding.id,
      severity: finding.severity,
      klass: finding.class,
      text: finding.text,
      seat: finding.seat,
      reason,
      failure_scenario: typeof finding.failure_scenario === 'string' ? finding.failure_scenario.trim() : '',
    };
  }
  // Coverage class at the cap: demote even with a scenario written (the ruling's OR), and even
  // when a stale demoted_to_note stamp is on it (ticket 01M9T2T5ZT: the stamp does not make a
  // blocking coverage blocker a note — the coverage branch decides). A blocking severity with a
  // missing failure_scenario is NOT demoted — a legacy generation cannot tell an unattached
  // blocker from one whose scenario was never persisted (legacy-scenario-loss).
  const coverage = findingClass.isCoverageClass(finding && finding.class)
    && findingClass.isBlockingSeverity(finding && finding.severity);
  if (!coverage) return { demoted: false };
  return {
    demoted: true,
    id: finding.id,
    severity: finding.severity,
    klass: finding.class,
    text: finding.text,
    seat: finding.seat,
    reason: 'coverage_class',
    failure_scenario: typeof finding.failure_scenario === 'string' ? finding.failure_scenario.trim() : '',
  };
}

// The follow-up ticket draft JSON: one entry per auto-demoted blocker. The draft is written under the
// review phase dir and the receipt pins its path + sha256; openCapFollowupTicket records the demotions
// on the original fleet task (PM ruling 01MB00HT0CS4ETQY28QCA86QNG) or, only when no original task
// exists, turns the draft into a real fleet ticket (ticket 01M9SS60WJ).
function capFollowupDraftDocument(phase, generation, decisions) {
  return {
    schema_version: 1,
    artifact_type: 'cap_followup_ticket_draft',
    phase,
    generation,
    policy_reason: 'generation_cap_auto_demoted',
    demotions: decisions.map((d) => ({
      id: d.id,
      severity: d.severity,
      class: d.klass,
      text: d.text,
      seat: d.seat,
      reason: d.reason,
      failure_scenario: d.failure_scenario || null,
    })),
    written_at: new Date().toISOString(),
  };
}

// Fleet binary: AUTOPILOT_FLEET_BIN overrides it, else `fleet` on PATH (tests point it at a stub;
// the real fleet is never called from a test).
function capFollowupFleetBin() {
  return String(process.env.AUTOPILOT_FLEET_BIN || 'fleet').trim() || 'fleet';
}

// This seat's address — the follow-up ticket is dispatched to this seat (本席): AUTOPILOT_FLEET_ADDRESS
// first, else FLEET_ADDRESS (the @suffix dropped), else the session's owner address (the same chain
// dispatch-hetero.sh and followup-list.js resolve it in). '' when unresolvable — the open then fails
// with a recorded error instead of guessing a seat.
function capFollowupSeatAddress() {
  const from = (raw) => {
    const v = String(raw || '').trim().replace(/@.*$/, '');
    return v || '';
  };
  const viaEnv = from(process.env.AUTOPILOT_FLEET_ADDRESS) || from(process.env.FLEET_ADDRESS);
  if (viaEnv) return viaEnv;
  try {
    return from(require('./lib/fleet-task.js').ownerAddress());
  } catch (_e) {
    return '';
  }
}

// The 26-char fleet task id the follow-up is parented to: --fleet-task first, then AUTOPILOT_FLEET_TASK
// (the collect side stamps it from the PM gate), else AUTOPILOT_UPSTREAM_TASK_ID. '' when unknown —
// the open then fails with a recorded error instead of guessing a parent.
function capFollowupParentTaskId(flags) {
  const cli = typeof flags['fleet-task'] === 'string' ? flags['fleet-task'].trim() : '';
  if (/^[0-9A-HJKMNP-TV-Z]{26}$/.test(cli)) return cli;
  const envTask = String(process.env.AUTOPILOT_FLEET_TASK || '').trim();
  if (/^[0-9A-HJKMNP-TV-Z]{26}$/.test(envTask)) return envTask;
  const upstream = String(process.env.AUTOPILOT_UPSTREAM_TASK_ID || '').trim();
  if (/^[0-9A-HJKMNP-TV-Z]{26}$/.test(upstream)) return upstream;
  return '';
}

// Ticket 01M9SS60WJ + PM ruling 01MB00HT0CS4ETQY28QCA86QNG (stopgap B): when the cap demotes blockers,
// the run is recorded on the ORIGINAL fleet task, never as a child of it. The parent is resolved
// FIRST via capFollowupParentTaskId(flags):
//   - parent found: ONE `fleet task progress <parent> running "[run-record] ..."` record (spawnSync
//     argv array, never a shell string). A failed progress write surfaces as { error } — it never
//     falls back to opening a child task; the record-only path owns the failure.
//   - no parent found: a new ticket is opened as today (`fleet dispatch`, to=本席, size=S) but WITHOUT
//     the --parent flag, and one reason line goes to stderr. The seat address is required only on
//     this path.
// The dispatch path stays fail-open by contract: any failure (no seat address, nonzero exit,
// unparseable output) returns { error } and never changes the review result — only the receipt
// records cap_followup_error. The created-task id is read from the success JSON's message_id field
// ONLY (the 26-char id fleet returns for the new task; any other ULID in stdout — e.g. a task id
// echoed in a log line — is never the result).
function openCapFollowupTicket({ phase, generation, decisions, flags }) {
  const parent = capFollowupParentTaskId(flags);
  if (parent) {
    const note = `[run-record] engine=hetero-review-loop run=${phase}-g${generation} result=cap_followup_recorded commit=- demoted=${decisions.length}`;
    let res;
    try {
      res = spawnSync(capFollowupFleetBin(), ['task', 'progress', parent, 'running', note], {
        encoding: 'utf8',
        timeout: 30000,
        maxBuffer: 4 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      return { error: `fleet task progress threw: ${e && e.message ? e.message : String(e)}` };
    }
    if (res.error) {
      return { error: `fleet task progress failed: ${res.error.message || String(res.error)}` };
    }
    if (res.status !== 0) {
      const detail = spawnFailureDetail(res);
      return { error: `fleet task progress exited ${res.status}${detail ? `: ${detail.split('\n')[0].slice(0, 300)}` : ''}` };
    }
    process.stderr.write(`run-record: wrote task_progress on original task ${parent}; no child task opened\n`);
    return { recordedOn: parent };
  }
  // No original task: open a new one. The seat address is required only on this path.
  const seat = capFollowupSeatAddress();
  if (!seat) {
    return { error: 'no seat address: set AUTOPILOT_FLEET_ADDRESS or FLEET_ADDRESS for the follow-up ticket' };
  }
  process.stderr.write('run-record: no original task found (--fleet-task / AUTOPILOT_FLEET_TASK / AUTOPILOT_UPSTREAM_TASK_ID all unset); opening a new task\n');
  const bodyLines = [
    `Follow-up for ${phase} g${generation}: the generation cap auto-demoted ${decisions.length} blocker(s) to notes (PM ruling 01M9SS60WJ item 3 — coverage-shaped or scenario-less blockers do not hold the merge).`,
    'Address each demoted blocker below; the demoted original text is verbatim from the review.',
  ];
  for (const d of decisions) {
    bodyLines.push('');
    bodyLines.push(`- [${d.id}] ${d.severity} ${d.klass || 'unclassified'} (seat ${d.seat || 'unknown'}, reason ${d.reason}):`);
    bodyLines.push(`  ${String(d.text || '').trim() || '(no text recorded)'}`);
    if (d.failure_scenario) bodyLines.push(`  scenario: ${d.failure_scenario}`);
  }
  const task = `cap follow-up ${phase} g${generation}: ${decisions.length} auto-demoted blocker(s) at the review generation cap\n\n${bodyLines.join('\n')}`;
  // No --parent: this path runs only when no original task exists, so there is nothing to parent to.
  const args = ['dispatch', seat, '--size', 'S', task];
  let res;
  try {
    res = spawnSync(capFollowupFleetBin(), args, {
      encoding: 'utf8',
      timeout: 30000,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e) {
    return { error: `fleet dispatch threw: ${e && e.message ? e.message : String(e)}` };
  }
  if (res.error) {
    return { error: `fleet dispatch failed: ${res.error.message || String(res.error)}` };
  }
  if (res.status !== 0) {
    const detail = spawnFailureDetail(res);
    return { error: `fleet dispatch exited ${res.status}${detail ? `: ${detail.split('\n')[0].slice(0, 300)}` : ''}` };
  }
  const out = String(res.stdout || '').trim();
  // The created-task identifier, read from the success JSON (ok:true) message_id field ONLY. The
  // success object is located by scanning stdout lines for a JSON object with ok === true AND a
  // message_id key (the fleet may print progress lines around it, including a progress JSON line
  // carrying a message_id — never the result); no other ULID in stdout is ever the result. A
  // non-26-char message_id (e.g. T-42) is not a fleet task id and fails.
  let createdId = '';
  for (const line of out.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('{') || !t.endsWith('}')) continue;
    let j;
    try { j = JSON.parse(t); } catch (_e) { continue; }
    if (j && j.ok === true && typeof j.message_id === 'string' && j.message_id.trim()) {
      createdId = j.message_id.trim();
      break;
    }
  }
  if (!createdId) {
    return { error: `fleet dispatch output has no message_id: ${out.slice(0, 200)}` };
  }
  if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(createdId)) {
    return { error: `fleet dispatch message_id is not a 26-char task id: ${createdId.slice(0, 60)}` };
  }
  return { ticketId: createdId };
}

// A seat may head a finding with a coloured-marker glyph outside the four-level vocabulary (a GLM seat
// used the green circle on 2026-11-03, which aborted the whole round). That finding is kept, never
// dropped: it is filed at the conservative level (Major, so depth-0 has to judge it, never silently
// demoted) and flagged `severity_unrecognised` with the original glyph. No fifth level is added.
const UNRECOGNISED_SEVERITY_GLYPH = /^(?:[-*#>\s\d.)]*)(🟢|🟣|🟤|⚫|⚪|🟥|🟧|🟨|🟩|🟦|🟪|🟫|⬛|⬜)/u;
const UNRECOGNISED_SEVERITY_FALLBACK = 'Major';

function dedupeFindingId(baseId, seenFindingIds) {
  let id = baseId;
  let suffix = 2;
  while (seenFindingIds.has(id)) {
    id = `${baseId}-${suffix}`;
    suffix += 1;
  }
  seenFindingIds.add(id);
  return id;
}

function deriveStructuredFindingId(seatId, finding, seenFindingIds) {
  const selfId = typeof finding.id === 'string' && finding.id.trim() ? finding.id.trim() : '';
  let baseId = selfId;
  if (!baseId) {
    // The hash input carries the finding text/body/title with whitespace normalized
    // (same normalization as the plain-text review path) so two findings that share
    // class and class_sites but differ in title or body still get distinct ids.
    const rawBody = [finding.text, finding.body, finding.title]
      .find((v) => typeof v === 'string' && v.trim().length > 0) || '';
    const bodyText = rawBody.trim().replace(/\s+/g, ' ');
    baseId = crypto
      .createHash('sha256')
      .update(`${seatId}|${finding.class}|${(finding.class_sites || []).join(',')}|${bodyText}`, 'utf8')
      .digest('hex');
  }
  return dedupeFindingId(baseId, seenFindingIds);
}

function extractFindings(seatId, findingsText, seenFindingIds = new Set()) {
  if (!findingsText || typeof findingsText !== 'string') return [];
  const lines = findingsText.split(/\r?\n/);
  const findings = [];

  function parseSeverityFromLine(line) {
    const trimmed = line.trim();
    // Recognise four line shapes:
    // 1. A severity glyph alone at start of line
    // 2. A severity glyph followed by the plain severity word
    // 3. The plain severity word alone with no glyph
    // 4. A severity glyph immediately followed by a bracketed id (glyph then whitespace then open bracket)
    const unknown = trimmed.match(UNRECOGNISED_SEVERITY_GLYPH);
    if (unknown) return { word: UNRECOGNISED_SEVERITY_FALLBACK, glyph: unknown[1] };
    const match = trimmed.match(/^(?:[-*#>\s\d.)]*)(?:(🔴|🟠|🟡|🔵)(?:\s*\[|\s+(Critical|Major|Minor|Suggestion)\b|\s*$|\s+)|(Critical|Major|Minor|Suggestion)\b)/i);
    if (!match) return null;
    if (match[1]) {
      const word = EMOJI_TO_WORD[match[1]];
      if (word) return { word };
    }
    const rawWord = match[2] || match[3];
    if (rawWord) {
      const lower = rawWord.toLowerCase();
      for (const w of SEVERITY_WORDS) {
        if (w.toLowerCase() === lower) return { word: w };
      }
    }
    return null;
  }

  let currentFinding = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const sev = parseSeverityFromLine(line);
    if (sev) {
      if (currentFinding) {
        findings.push(currentFinding);
      }
      currentFinding = {
        severity: sev.word,
        unrecognisedGlyph: sev.glyph,
        lines: [line],
      };
      if (sev.glyph) {
        console.error(`WARN: seat ${seatId} used severity symbol ${sev.glyph} outside the four-level vocabulary; kept as ${sev.word} with severity_unrecognised for depth-0 judgement`);
      }
    } else {
      if (currentFinding) {
        currentFinding.lines.push(line);
      }
    }
  }
  if (currentFinding) {
    findings.push(currentFinding);
  }

  return findings.map((f) => {
    const text = f.lines.join('\n');
    const firstLine = f.lines[0] || '';
    const normalizedFirstLine = firstLine.trim().replace(/\s+/g, ' ');
    const idInput = `${seatId}|${f.severity}|${normalizedFirstLine}`;
    const baseId = crypto.createHash('sha256').update(idInput, 'utf8').digest('hex');
    const id = dedupeFindingId(baseId, seenFindingIds);
    const out = {
      id,
      severity: f.severity,
      seat: seatId,
      text,
    };
    if (f.unrecognisedGlyph) {
      out.severity_unrecognised = true;
      out.original_severity_symbol = f.unrecognisedGlyph;
    }
    return out;
  });
}

// One short line describing a failed spawnSync result, for error messages. On ENOBUFS (output
// over maxBuffer) the child is killed with status null, stderr empty, and stdout holding the whole
// overflow — echoing stdout is how a 67 MB record file happened. So: the spawn error's code and
// message, then the first 500 chars of trimmed stderr, then the exit code or signal. Never stdout.
function spawnFailureDetail(res) {
  const r = res || {};
  const parts = [];
  if (r.error) {
    const code = r.error.code ? `${r.error.code}: ` : '';
    parts.push(`${code}${r.error.message || String(r.error)}`);
  }
  const stderr = String(r.stderr == null ? '' : r.stderr).trim();
  if (stderr) parts.push(stderr.slice(0, 500));
  if (parts.length === 0) {
    parts.push(r.status != null ? `exit code ${r.status}` : (r.signal ? `signal ${r.signal}` : 'spawn failed with no detail'));
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

function runGitRevParse(branch, repoRoot) {
  const res = spawnSync('git', ['rev-parse', branch], {
    encoding: 'utf8',
    cwd: repoRoot || process.cwd(),
  });
  if (res.status !== 0 || !res.stdout) {
    throw new Error(`git rev-parse ${branch} failed: ${spawnFailureDetail(res)}`);
  }
  return res.stdout.trim();
}

function runGitDiff(base, head, repoRoot, excludes = []) {
  const args = ['diff', '--full-index', `${base}..${head}`];
  if (Array.isArray(excludes) && excludes.length > 0) {
    args.push('--');
    for (const pattern of excludes) {
      args.push(`:!${pattern}`);
    }
  }
  const res = spawnSync('git', args, {
    encoding: 'utf8',
    cwd: repoRoot || process.cwd(),
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.status !== 0) {
    throw new Error(`git diff ${base}..${head} failed: ${spawnFailureDetail(res)}`);
  }
  return res.stdout;
}

// BL-0197: one seat answered but broke an output rule (dispatch-review marks that
// `format_reject`; transport / timeout / rc failures never carry it). Re-ask THAT seat once, same
// diff and same spec, with a one-line notice of what was wrong. The rules are unchanged; a second
// failure is recorded exactly as before. Every other seat is untouched. The attempt is recorded
// on the seat artifact as `format_retry` and on stderr.
const FORMAT_RETRY_LIMIT = 1;
async function runSeatDispatch(seat, repoRoot, ledgerPhaseGDir, specFile, timeout, implementerFamily, rawAnswer = false) {
  // A restricted cloud operator cannot receive this repository review payload.
  // d-1dfcf757 also gates the diff transcript for marked tasks.
  const tfg = require('./lib/cn-model-dispatch-gate').check({ runner: seat.runner, model: seat.engine, endpoint: seat.endpoint || seat.runner, role: 'reviewer', files: [specFile], diffFiles: [path.join(ledgerPhaseGDir, 'diff.txt')], cwd: repoRoot });
  if (!tfg.allowed) {
    console.error(`INFO: seat ${seat.id} skipped: ${tfg.line}`);
    return { seat, status: 'no_verdict', exitCode: null, stderr: tfg.line, rawOutput: { status: 'no_verdict', error: tfg.line }, attempts: [], usage: null, duration_ms: 0 };
  }
  const attemptLog = [];
  const logAttempt = (r) => attemptLog.push({
    attempt: attemptLog.length + 1,
    usage: repairRecheck.normalizeUsage(r.rawOutput && r.rawOutput.usage),
    duration_ms: Number.isFinite(r.duration_ms) ? r.duration_ms : 0,
  });
  let result = await runSeatDispatchOnce(seat, repoRoot, ledgerPhaseGDir, specFile, timeout, '', implementerFamily, rawAnswer);
  logAttempt(result);
  const isFormatReject = (r) => r.status === 'no_verdict'
    && r.rawOutput && r.rawOutput.format_reject === true
    && typeof r.rawOutput.error === 'string' && r.rawOutput.error.length > 0;
  let attempts = 0;
  const history = [];
  while (attempts < FORMAT_RETRY_LIMIT && isFormatReject(result)) {
    attempts += 1;
    const reason = typeof result.rawOutput.reject_reason === 'string' && result.rawOutput.reject_reason ? result.rawOutput.reject_reason : result.rawOutput.error;
    console.error(`INFO: seat ${seat.id} answer rejected for format (${reason}); re-asking this seat once (format retry ${attempts}/${FORMAT_RETRY_LIMIT})`);
    history.push({ attempt: attempts, reason, raw_log: result.rawOutput.raw_log || null, usage: result.rawOutput.usage === undefined ? null : result.rawOutput.usage });
    result = await runSeatDispatchOnce(seat, repoRoot, ledgerPhaseGDir, specFile, timeout, reason, implementerFamily, rawAnswer);
    logAttempt(result);
    if (result.rawOutput && typeof result.rawOutput === 'object') {
      result.rawOutput.format_retry = {
        attempts,
        first_reason: history[0].reason,
        first_raw_log: history[0].raw_log,
        first_usage: history[0].usage,
        outcome: result.status === 'reviewed' ? 'reviewed' : 'still_rejected',
      };
    }
    console.error(`INFO: seat ${seat.id} format retry ${attempts}/${FORMAT_RETRY_LIMIT} outcome: ${result.status === 'reviewed' ? 'reviewed' : 'still rejected'}`);
  }
  result.attempts = attemptLog;
  result.usage = repairRecheck.sumUsage(attemptLog.map((a) => a.usage));
  result.duration_ms = repairRecheck.sumDuration(attemptLog);
  return result;
}

async function runSeatDispatchOnce(...args) {
  const startedMs = Date.now();
  const result = await runSeatDispatchOnceRaw(...args);
  result.duration_ms = Date.now() - startedMs;
  return result;
}

function runSeatDispatchOnceRaw(seat, repoRoot, ledgerPhaseGDir, specFile, timeout, retryNote, implementerFamily, rawAnswer = false) {
  return new Promise((resolve) => {
    let dispatchScript = process.env.AUTOPILOT_DISPATCH_REVIEW_SCRIPT;
    if (!dispatchScript) {
      dispatchScript = path.join(__dirname, 'dispatch-review.sh');
    }

    const diffFile = path.join(ledgerPhaseGDir, 'diff.txt');

    const args = [
      '--runner', seat.runner,
      '--model', seat.engine,
      '--effort', seat.effort,
      '--diff-file', diffFile,
      '--timeout', timeout || '20m',
    ];
    if (rawAnswer) args.push('--raw-answer');
    if (seat.endpoint) {
      args.push('--endpoint', seat.endpoint);
    }
    if (specFile) {
      args.push('--spec-file', specFile);
    }
    if (typeof implementerFamily === 'string' && implementerFamily.length > 0) {
      args.push('--implementer-family', implementerFamily);
    }

    const childEnv = { ...process.env };
    // This loop owns the single format re-ask (FORMAT_RETRY_LIMIT=1); disable
    // dispatch-review.sh's outer self-retry so the two layers never stack into
    // two retry rounds for the same seat.
    childEnv.AUTOPILOT_REVIEW_SELF_RETRY = '0';
    if (retryNote) {
      childEnv.AUTOPILOT_REVIEW_RETRY_NOTE = retryNote;
    } else {
      delete childEnv.AUTOPILOT_REVIEW_RETRY_NOTE;
    }
    if (process.env.AUTOPILOT_DISPATCH_REVIEW_SCRIPT) {
      childEnv.STUB_SEAT_ID = seat.id;
    }
    const child = spawn(dispatchScript, args, {
      cwd: repoRoot || process.cwd(),
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });

    child.on('error', (err) => {
      resolve({
        seat,
        status: 'no_verdict',
        exitCode: null,
        stderr,
        rawOutput: { status: 'no_verdict', error: err.message },
      });
    });

    child.on('close', (exitCode) => {
      let parsed = null;
      try {
        parsed = JSON.parse(stdout.trim());
      } catch (_e) {
        parsed = null;
      }

      const validVerdict = parsed && (parsed.verdict === 'SHIP-AS-IS' || parsed.verdict === 'FIX-THEN-SHIP' || parsed.verdict === null || parsed.verdict === 'no_verdict');
      const validShape = parsed && typeof parsed === 'object' && typeof parsed.status === 'string'
        && (rawAnswer ? typeof parsed.answer === 'string' : validVerdict);

      if (exitCode !== 0 || !validShape) {
        const errorMsg = exitCode !== 0
          ? `dispatch-review exited with status ${exitCode}`
          : 'Invalid or non-matching output shape from dispatch-review';
        const fallbackRaw = (parsed && typeof parsed === 'object') ? parsed : { raw: stdout };
        resolve({
          seat,
          status: 'no_verdict',
          exitCode,
          stderr,
          rawOutput: {
            ...fallbackRaw,
            status: 'no_verdict',
            verdict: 'no_verdict',
            error: errorMsg,
            // The runner's own reason (the exit-code message above hides it); the format retry quotes it.
            ...(parsed && typeof parsed === 'object' && typeof parsed.error === 'string' ? { reject_reason: parsed.error } : {}),
          },
        });
        return;
      }

      const status = parsed.status === 'reviewed' ? 'reviewed' : 'no_verdict';
      resolve({
        seat,
        status,
        exitCode,
        stderr,
        rawOutput: parsed,
      });
    });
  });
}

// P7d (stage-graph, plan Owner addendum A1): publish a small round summary for the status band / Review tab.
// Additive and fail-open: lives in the live dir (`<live>/review-rounds/<project_key>.json`, one file per repo, the
// latest round overwrites), never touches the ledger, chain.json or any receipt. Reader: src/status/review-input.js.
function publishRoundSummary({ repoRoot, phase, generation, base, head, seatResults, converged }) {
  try {
    const { scopeFromCwd } = require('../src/status/project-key');
    const { resolveLiveDir } = require('./lib/live-state-dir');
    const { project_key: key } = scopeFromCwd(repoRoot || process.cwd());
    if (!key) return;
    const dir = path.join(resolveLiveDir({ warn: () => {} }).base, 'review-rounds');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const summary = {
      schema: 'autopilot.review-round/1',
      project_key: key,
      phase,
      generation,
      base,
      head,
      seats: seatResults.map((r) => ({
        id: r.seat.id,
        family: r.seat.family || familyOfEngine(r.seat.engine),
        status: r.status === 'reviewed' ? 'reviewed' : 'no_verdict',
        verdict: r.rawOutput && typeof r.rawOutput.verdict === 'string' ? r.rawOutput.verdict : null,
      })),
      converged,
      at: new Date().toISOString(),
    };
    writeFileSyncAtomic(path.join(dir, `${key}.json`), JSON.stringify(summary, null, 2) + '\n');
  } catch (_e) { /* fail-open: a status summary never changes the review result */ }
}

// BL-0389: a spec may declare which range its reviewers are expected to cover. Only the first
// paragraph of the file is searched and only the first `Range:` line counts. Returns null when
// nothing is declared (no check, no warning).
function canonicalizeRangeKeyword(value) {
  const t = String(value || '').trim();
  return /^(full|delta)$/i.test(t) ? t.toLowerCase() : t;
}

function parseSpecRange(specText) {
  const lines = String(specText || '').split(/\r?\n/);
  let i = 0;
  while (i < lines.length && lines[i].trim() === '') i++;
  for (; i < lines.length && lines[i].trim() !== ''; i++) {
    const m = /^\s*Range:\s*(\S.*?)\s*$/i.exec(lines[i]);
    if (m) return canonicalizeRangeKeyword(m[1].replace(/\s+#.*$/, '').trim());
  }
  return null;
}

function resolveFullSha(rev, repoRoot) {
  const res = spawnSync('git', ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], {
    encoding: 'utf8',
    cwd: repoRoot || process.cwd(),
  });
  return res.status === 0 && res.stdout.trim() ? res.stdout.trim() : '';
}

// Compare a declared range with the base..head that collect is about to use. Returns an array of
// warning strings (empty when it matches). Pure comparison plus read-only git rev-parse.
function rangeMismatches(declared, ctx) {
  declared = canonicalizeRangeKeyword(declared);
  const { generation, base, head, chain, flagPhaseBase, repoRoot } = ctx;
  const out = [];
  if (declared === 'delta') {
    if (generation > 1) {
      const prev = chain.find((c) => c && c.generation === generation - 1);
      const expected = prev ? (prev.status === 'finalized' ? prev.head : prev.base) : '';
      if (expected && expected !== base) {
        out.push(`spec declares Range: delta but generation ${generation} collects ${base}..${head}, not from the generation ${generation - 1} head ${expected}`);
      }
    }
  } else if (declared === 'full') {
    if (generation > 1) {
      const g1 = chain.find((c) => c && c.generation === 1);
      const fullBase = (g1 && g1.base) || (typeof flagPhaseBase === 'string' ? flagPhaseBase.trim() : '');
      if (fullBase && fullBase !== base) {
        out.push(`spec declares Range: full but generation ${generation} collects ${base}..${head} (a delta from the previous generation); the phase base is ${fullBase}, so files unchanged since then are not in this diff. Declare Range: delta, or review the full range in a separate phase`);
      }
    }
  } else {
    const m = /^(\S+?)\.\.(\S+)$/.exec(declared);
    if (!m) {
      out.push(`unrecognised Range declaration '${declared}' (expected full, delta or <base>..<head>)`);
    } else {
      const wantBase = resolveFullSha(m[1], repoRoot);
      const wantHead = resolveFullSha(m[2], repoRoot);
      const gotBase = resolveFullSha(base, repoRoot) || base;
      const gotHead = resolveFullSha(head, repoRoot) || head;
      if (!wantBase || !wantHead) {
        out.push(`declared Range '${declared}' does not resolve to two commits in this repository`);
      } else if (wantBase !== gotBase || wantHead !== gotHead) {
        out.push(`spec declares Range: ${declared} (${wantBase}..${wantHead}) but generation ${generation} collects ${gotBase}..${gotHead}`);
      }
    }
  }
  return out;
}

// Admit the next generation only when the implementer report covers every class
// the previous round named. Shared by collect and finalize so the normal loop
// cannot continue past a missing or malformed class_scan. Writes nothing else.
function gateClassScan(reviewPhaseDir, generation, reportFlag) {
  if (!(generation > 1)) return null;
  const prevFindingsPath = path.join(reviewPhaseDir, `g${generation - 1}`, 'findings.json');
  if (!fs.existsSync(prevFindingsPath)) return null;
  let prevFindings = null;
  try {
    prevFindings = JSON.parse(fs.readFileSync(prevFindingsPath, 'utf8'));
  } catch (_err) {
    return null;
  }
  const givenClasses = findingClass.classesOf(prevFindings);
  if (givenClasses.length === 0) return null;
  const reportPath = reportFlag
    ? path.resolve(reportFlag)
    : path.join(reviewPhaseDir, 'class-scan.json');
  let report = null;
  if (fs.existsSync(reportPath)) {
    try {
      report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    } catch (_err) {
      report = null;
    }
  }
  const missing = findingClass.missingClassScan(report, givenClasses);
  if (!missing) return null;
  fs.mkdirSync(reviewPhaseDir, { recursive: true });
  const state = {
    status: 'rejected',
    merged: false,
    missing_class: missing,
    reason: `missing class_scan for ${missing}`,
  };
  writeFileSyncAtomic(path.join(reviewPhaseDir, 'class-gate.json'), `${JSON.stringify(state, null, 2)}\n`);
  console.error(`ERROR: missing class_scan for ${missing}`);
  return missing;
}

async function handleCollect(flags) {
  // v2.36.5: validate the reviewed-seat floor FIRST — before any generation directory or seat
  // dispatch exists — so a garbage value costs nothing and cannot leave g<N>/ without a chain
  // entry (review 🟠). The value is re-resolved after the seats are known (default: all seats).
  resolveMinReviewedSeats(flags, null);
  const generation = parseInt(flags.generation, 10);
  if (!flags.generation || isNaN(generation) || generation < 1) {
    console.error('ERROR: --generation <n> must be an integer >= 1');
    process.exit(2);
  }

  const branch = flags.branch;
  if (!branch) {
    console.error('ERROR: --branch <b> is required');
    process.exit(2);
  }

  const repoRoot = flags['repo-root'] ? path.resolve(flags['repo-root']) : '';
  const ledgerDir = resolveLedgerDir(flags);
  const packetCtx = resolvePacketFlags(flags);
  const phase = packetCtx ? packetCtx.phase : flags.phase;

  if (!ledgerDir || !phase) {
    console.error('ERROR: --phase <id> is required');
    process.exit(2);
  }

  const reviewPhaseDir = path.join(ledgerDir, `review-${phase}`);
  const chainPath = path.join(reviewPhaseDir, 'chain.json');

  let chain = [];
  if (fs.existsSync(chainPath)) {
    try {
      chain = JSON.parse(fs.readFileSync(chainPath, 'utf8'));
    } catch (_e) {
      console.error(`ERROR: Failed to parse chain.json at ${chainPath}`);
      process.exit(1);
    }
    if (!Array.isArray(chain)) {
      console.error(`ERROR: Malformed chain.json at ${chainPath}: expected array`);
      process.exit(1);
    }
  }

  const existingGenEntry = chain.find((c) => c && c.generation === generation);
  if (existingGenEntry) {
    console.error(`ERROR: Generation ${generation} already exists with status '${existingGenEntry.status}'; generation numbers are never reused (including aborted ones) — collect the next generation number instead`);
    process.exit(1);
  }

  const gDir = path.join(reviewPhaseDir, `g${generation}`);
  if (fs.existsSync(gDir)) {
    console.error(`ERROR: Generation directory ${gDir} already exists; refusing to reuse`);
    process.exit(1);
  }

  // Implementer family (cross-family rule): required at generation 1, read back from the chain later.
  // Resolved before any directory or seat dispatch so a refusal consumes no generation.
  const recordedImpl = familyGate.recordedImplementerEngines(chain);
  const flagImpl = typeof flags['implementer-engine'] === 'string' ? flags['implementer-engine'].trim() : '';
  if (flags['implementer-engine'] !== undefined && !flagImpl) {
    console.error('ERROR: --implementer-engine needs an engine id (comma-separated for several)');
    process.exit(2);
  }
  if (!flagImpl && recordedImpl.length === 0) {
    console.error(`ERROR: --implementer-engine <id> is required${generation === 1 ? ' for generation 1' : ' (the chain records none)'}: name the engine that wrote the diff, so finalize can require a reviewer of another family`);
    process.exit(2);
  }
  const implFlagInfo = familyGate.familiesOfImplementer(flagImpl);
  if (implFlagInfo.unknown.length > 0) {
    console.error(`ERROR: --implementer-engine ${implFlagInfo.unknown.join(', ')} maps to no known model family; use the real engine/model id`);
    process.exit(2);
  }
  if (flagImpl && recordedImpl.length > 0
      && [...new Set(implFlagInfo.engines)].sort().join(',') !== [...recordedImpl].sort().join(',')) {
    console.error(`ERROR: --implementer-engine '${flagImpl}' differs from the implementer recorded in the chain ('${recordedImpl.join(',')}'); the implementer is fixed at generation 1`);
    process.exit(2);
  }
  const implementerEngine = recordedImpl.length > 0 ? recordedImpl.join(',') : implFlagInfo.engines.join(',');

  let base = '';
  // BL-0389: opt-in --full-range at generation > 1 reviews chain[0].base..head instead of the delta.
  let fullRange = false;
  if (flags['full-range']) {
    if (generation === 1) {
      console.error('ERROR: --full-range only applies at generation > 1 (generation 1 already reviews the whole phase range)');
      process.exit(2);
    }
    fullRange = true;
  }
  if (generation === 1) {
    if (!flags['phase-base']) {
      console.error('ERROR: --phase-base <sha> is required for generation 1');
      process.exit(2);
    }
    const rawBase = flags['phase-base'].trim();
    base = resolveFullSha(rawBase, repoRoot);
    if (!base) {
      console.error(`ERROR: Failed to resolve --phase-base '${rawBase}' to a commit sha`);
      process.exit(1);
    }
  } else {
    // generation > 1
    const prevEntry = chain.find((c) => c && c.generation === generation - 1);
    if (!prevEntry) {
      console.error(`ERROR: Contiguous chain broken: missing generation ${generation - 1} in ${chainPath}`);
      process.exit(1);
    }
    if (prevEntry.status === 'finalized') {
      base = prevEntry.head;
    } else if (prevEntry.status === 'aborted') {
      // The aborted generation never produced a reviewable result, so nothing advanced;
      // continue from the same base it was attempted against. Its evidence directory is
      // preserved on disk and remains referenced from this chain.json entry.
      base = prevEntry.base;
      // An aborted full-range attempt continues as full range (its base is the phase base).
      if (prevEntry.range_mode === 'full') fullRange = true;
    } else {
      console.error(`ERROR: Cannot collect generation ${generation}: generation ${generation - 1} is not finalized (status is '${prevEntry.status}')`);
      process.exit(1);
    }
  }

  if (generation > 1) {
    const g1Entry = chain.find((c) => c && c.generation === 1);
    const g1Base = g1Entry && g1Entry.base;
    if (fullRange) {
      if (!g1Base) {
        console.error('ERROR: --full-range needs generation 1 in chain.json to name the phase base');
        process.exit(1);
      }
      base = g1Base;
    }
    // BL-0389 (R7): --phase-base is read at generation 1 only; say so instead of ignoring it silently.
    if (typeof flags['phase-base'] === 'string' && g1Base) {
      const given = flags['phase-base'].trim();
      const same = given === g1Base || (resolveFullSha(given, repoRoot) || given) === (resolveFullSha(g1Base, repoRoot) || g1Base);
      if (!same) console.error('WARNING: --phase-base ignored at generation > 1; use --full-range');
    }
  }

  // Persist phase base for generation 1 at the documented ledger-root path
  // (<ledger>/phase-<phase>.base) — this is what skills/dev-flow/SKILL.md and
  // skills/dev-flow/references/hetero-loops.md `cat` to build --phase-base.
  if (generation === 1) {
    fs.mkdirSync(ledgerDir, { recursive: true });
    const phaseBaseFile = path.join(ledgerDir, `phase-${phase}.base`);
    writeFileSyncAtomic(phaseBaseFile, base + '\n');
  }

  let head = '';
  try {
    head = runGitRevParse(branch, repoRoot);
  } catch (e) {
    console.error(`ERROR: Failed to resolve branch '${branch}': ${e.message}`);
    process.exit(1);
  }

  // Generation >= 2 delta: fold a merged-in upstream (develop) into the base so the diff is the
  // branch's own work. diffBase is a tree-ish; range.json base stays the previous head.
  let diffBase = base;
  let foldedUpstream = null;
  if (generation > 1 && !fullRange) {
    try {
      foldedUpstream = foldUpstream.computeFold(repoRoot, base, head, typeof flags['merge-target'] === 'string' ? flags['merge-target'] : '');
    } catch (e) {
      console.error(`ERROR: ${e.message}`);
      process.exit(1);
    }
    if (foldedUpstream) diffBase = foldedUpstream.base_tree;
  }

  // Packet mode: the cover must hold BEFORE any seat is dispatched or any evidence directory exists.
  // Generation 1 reviews the whole range, so the packets' union must equal the changed list exactly;
  // a later generation reviews a fix on top, which may only touch covered files.
  if (packetCtx) {
    let names;
    try {
      names = reviewPackets.rangeNames(repoRoot, diffBase, head);
    } catch (e) {
      console.error(`ERROR: Failed to list changed paths: ${e.message}`);
      process.exit(1);
    }
    const coverProblems = reviewPackets.coverErrors(names, packetCtx.packets, generation === 1);
    if (coverProblems.length > 0) {
      console.error(`ERROR: packets '${packetCtx.set}' do not cover ${base}..${head}${generation === 1 ? ' exactly once' : ''}:\n${coverProblems.join('\n')}`);
      process.exit(1);
    }
    if (generation > 1 && !names.some((n) => packetCtx.paths.includes(n))) {
      console.error(`ERROR: nothing in packet '${packetCtx.id}' changed in ${base}..${head}; there is nothing for its seats to review (the set check already requires its files to be unchanged since its last reviewed head)`);
      process.exit(1);
    }
    const pinPath = path.join(ledgerDir, `packets-${packetCtx.set}.json`);
    if (fs.existsSync(pinPath)) {
      const pinned = crypto.createHash('sha256').update(fs.readFileSync(pinPath)).digest('hex');
      if (pinned !== packetCtx.sha256) {
        console.error(`ERROR: ${pinPath} already pins different packets bytes for set '${packetCtx.set}'; a set's packets file is frozen once its first packet is collected`);
        process.exit(1);
      }
    }
  }

  // Resolve seats
  let seats = [];
  let panelPolicy = { crossFamilyRequired: true, requiredReviewFamilies: 1 };
  try {
    const resolvedSeats = resolveSeatsWithPolicy(flags.seats, repoRoot, {
      allowSameFamily: Boolean(flags['allow-same-family']),
    });
    seats = resolvedSeats.seats;
    panelPolicy = resolvedSeats.policy;
  } catch (e) {
    console.error(`ERROR: Seat resolution failed: ${e.message}`);
    process.exit(1);
  }

  if (!seats.length) {
    console.error('ERROR: No seats configured or resolved');
    process.exit(1);
  }

  // A seat whose named endpoint has neither a URL nor a token on this account is not a seat gap:
  // it is skipped and recorded (reason endpoint_not_configured). A half-configured or configured
  // endpoint that then fails at run time stays a normal seat failure.
  const skippedSeats = [];
  seats = seats.filter((seat) => {
    if (seat.endpoint && endpointNotConfigured(seat.endpoint)) {
      skippedSeats.push({ id: seat.id, engine: seat.engine, endpoint: seat.endpoint, status: 'skipped', reason: 'endpoint_not_configured' });
      console.error(`INFO: seat ${seat.id} (${seat.engine}) skipped: endpoint '${seat.endpoint}' is not configured on this account (endpoint_not_configured)`);
      return false;
    }
    return true;
  });
  // A seat whose quota is recorded exhausted (unexpired) would only come back no_verdict and turn
  // the generation into a seat gap: skip it with the reason instead, like an unconfigured endpoint.
  seats = seats.filter((seat) => {
    const q = seatQuotaExhausted(seat);
    if (!q) return true;
    skippedSeats.push({ id: seat.id, engine: seat.engine, runner: seat.runner, status: 'skipped', reason: 'quota_exhausted', ...(q.reset_at ? { reset_at: q.reset_at } : {}) });
    console.error(`INFO: seat ${seat.id} (${seat.engine}@${seat.runner}) skipped: quota recorded exhausted${q.reset_at ? ` until ${q.reset_at}` : ''} (quota_exhausted)`);
    return false;
  });
  if (!seats.length) {
    console.error('ERROR: every seat was skipped (endpoint_not_configured / quota_exhausted); nothing to review');
    process.exit(1);
  }

  for (let idx = 0; idx < seats.length; idx++) {
    const seat = seats[idx];
    if (!seat.runner) {
      console.error(`ERROR: Seat ${seat.id || `s${idx}`} missing runner`);
      process.exit(2);
    }
    if (!seat.engine) {
      console.error(`ERROR: Seat ${seat.id || `s${idx}`} missing engine`);
      process.exit(2);
    }
  }

  // BL-0364: refuse a seat whose model the runner's CLI would reject at startup, before any
  // dispatch and before g<N>/ exists — such a seat would otherwise burn the generation as a seat_gap.
  const badModels = invalidSeatModels(seats);
  if (badModels.length) {
    for (const b of badModels) console.error(`ERROR: ${b.message}`);
    console.error('ERROR: no seat was dispatched and generation ' + generation + ' was not consumed; fix the seat model and collect again');
    process.exit(2);
  }

  // Read the caller's spec BEFORE g<N>/ exists: exiting after the mkdir strands the generation
  // (dir present, no chain entry), the same shape as the seat-gap exit.
  let specText = '';
  if (flags['spec-file']) {
    try {
      specText = fs.readFileSync(path.resolve(flags['spec-file']), 'utf8');
    } catch (e) {
      console.error(`ERROR: Failed to read spec-file: ${e.message}`);
      process.exit(1);
    }
  }

  // BL-0389: compare the range a caller declared (spec header `Range:` or --expect-range) with the
  // range about to be collected. Before g<N>/ exists, so --strict-range consumes no generation.
  // Nothing declared: no check, no output.
  {
    if (flags['expect-range'] === true || (typeof flags['expect-range'] === 'string' && flags['expect-range'].trim() === '')) {
      console.error('ERROR: --expect-range requires a value (full, delta or <base>..<head>)');
      process.exit(1);
    }
    const flagRange = canonicalizeRangeKeyword(typeof flags['expect-range'] === 'string' ? flags['expect-range'].trim() : '');
    const headerRange = parseSpecRange(specText);
    let declaredRange = headerRange;
    if (flagRange) {
      if (headerRange) console.error(`NOTE: --expect-range '${flagRange}' overrides the spec header 'Range: ${headerRange}'`);
      declaredRange = flagRange;
    }
    if (declaredRange) {
      const problems = rangeMismatches(declaredRange, { generation, base, head, chain, flagPhaseBase: flags['phase-base'], repoRoot });
      for (const w of problems) console.error(`WARNING: ${w}`);
      if (problems.length > 0 && flags['strict-range']) {
        console.error(`ERROR: --strict-range: declared range does not match; no seat was dispatched and generation ${generation} was not consumed`);
        process.exit(1);
      }
    }
  }

  // The PM Console Fleet-Task admission gate (resolvePmGate) was removed on PM ruling 2026-12-19
  // (01MA7Q5280E081C83MCY7SBA7E): it only blocked. The parent-id resolution below is untouched.

  // Fix acceptance for a later generation: the previous round's classes must be
  // covered before this generation is collected. Before g<N>/ exists.
  if (gateClassScan(reviewPhaseDir, generation, flags.report)) process.exit(1);

  // Range and diff
  fs.mkdirSync(reviewPhaseDir, { recursive: true });
  try {
    fs.mkdirSync(gDir);
  } catch (err) {
    if (err.code === 'EEXIST') {
      console.error(`ERROR: Generation directory ${gDir} already exists; refusing to overwrite`);
      process.exit(1);
    }
    throw err;
  }

  const excludedList = typeof flags.exclude === 'string'
    ? flags.exclude.split(',').map((p) => p.trim()).filter(Boolean)
    : [];

  const consumerAllowlist = loadConsumerExcludeAllowlist(repoRoot);
  for (const pattern of excludedList) {
    if (!isPathspecAllowed(pattern, consumerAllowlist, repoRoot)) {
      console.error(`ERROR: Exclude pathspec '${pattern}' is not permitted by allowlist`);
      process.exit(1);
    }
  }

  if (packetCtx) {
    const pinPath = path.join(ledgerDir, `packets-${packetCtx.set}.json`);
    if (!fs.existsSync(pinPath)) writeFileSyncAtomic(pinPath, fs.readFileSync(packetCtx.file));
  }

  let diffText = '';
  try {
    diffText = packetCtx
      ? reviewPackets.packetDiff(repoRoot, diffBase, head, packetCtx.paths)
      : runGitDiff(diffBase, head, repoRoot, excludedList);
  } catch (e) {
    console.error(`ERROR: Failed to generate diff: ${e.message}`);
    process.exit(1);
  }

  const diffBytes = Buffer.byteLength(diffText, 'utf8');
  // An empty diff (base == head, no commits, or every changed path excluded) would be reviewed and
  // recorded like a normal one. Fail closed, and remove the still-empty generation directory so the
  // same generation number can be collected once the range has content.
  if (diffBytes === 0) {
    try { fs.rmdirSync(gDir); } catch (_) { /* best effort */ }
    console.error(`ERROR: empty review range: ${base}..${head} has no diff${excludedList.length ? ` after --exclude ${excludedList.join(',')}` : ''}${packetCtx ? ` for packet '${packetCtx.id}'` : ''}; nothing to review. A cherry-pick that conflicted and produced no commit leaves this shape; fix the range or --phase-base and collect again`);
    process.exit(1);
  }
  const diffSha256 = crypto.createHash('sha256').update(diffText, 'utf8').digest('hex');

  let fullRangeSha256 = diffSha256;
  if (excludedList.length > 0 || packetCtx) {
    try {
      const fullRangeDiffText = runGitDiff(diffBase, head, repoRoot, []);
      fullRangeSha256 = crypto.createHash('sha256').update(fullRangeDiffText, 'utf8').digest('hex');
    } catch (e) {
      console.error(`ERROR: Failed to generate unfiltered diff: ${e.message}`);
      process.exit(1);
    }
  }

  const rangeJson = {
    base,
    head,
    diff_sha256: diffSha256,
    full_range_sha256: fullRangeSha256,
    excluded: excludedList,
    diff_bytes: diffBytes,
    ...(fullRange ? { range_mode: 'full' } : {}),
    ...(foldedUpstream ? { folded_upstream: foldedUpstream } : {}),
  };
  const packetRecord = packetCtx
    ? { set: packetCtx.set, id: packetCtx.id, packets_sha256: packetCtx.sha256, paths: packetCtx.paths }
    : null;
  if (packetRecord) rangeJson.packet = packetRecord;
  writeFileSyncAtomic(path.join(gDir, 'range.json'), JSON.stringify(rangeJson, null, 2) + '\n');
  writeFileSyncAtomic(path.join(gDir, 'diff.txt'), diffText);

  // Before dispatching, if diff exceeds 400000 bytes, print warning
  if (diffBytes > 400000 && packetCtx) {
    console.warn(`WARNING: Packet diff size (${diffBytes} bytes) exceeds 400000 bytes; split packet '${packetCtx.id}' into smaller packets (every changed path must stay in exactly one packet)`);
  } else if (diffBytes > 400000) {
    console.warn(`WARNING: Diff size (${diffBytes} bytes) exceeds 400000 bytes; consider using --exclude <pathspec,...>`);
  }

  // Dispatch all seats concurrently
  const timeout = flags.timeout || '20m';
  let specFile = flags['spec-file'] ? path.resolve(flags['spec-file']) : '';

  // Packet mode: each seat sees only its own packet's diff, so a spec that names files in
  // sibling packets reads as "unimplemented". Tell the seat which paths belong to the other
  // packets (reviewed separately, out of this packet's scope). The caller's spec, if any, is
  // kept verbatim ahead of the scope section; the combined text is written next to the diff.
  if (packetCtx) {
    const siblings = Object.entries(packetCtx.packets).filter(([id]) => id !== packetCtx.id);
    if (siblings.length > 0) {
      const lines = [];
      if (specFile) {
        lines.push(specText.replace(/\s+$/, ''), '');
      }
      lines.push(
        `Packet scope: you are reviewing packet '${packetCtx.id}' of review set '${packetCtx.set}'.`,
        'Your diff contains only the files of this packet. Files listed below are owned by sibling packets,',
        'which are reviewed separately, and are out of this packet\'s scope. A file or change that the',
        'spec names and that is listed below is delivered in its own packet, not missing or unimplemented.',
        ''
      );
      for (const [id, paths] of siblings) {
        lines.push(`Sibling packet '${id}':`);
        for (const sp of paths) lines.push(`- ${sp}`);
        lines.push('');
      }
      const scopeFile = path.join(gDir, 'packet-scope.md');
      writeFileSyncAtomic(scopeFile, lines.join('\n'));
      specFile = scopeFile;
    }
  }

  // Stage graph (plan §2.7 writers): a review round starts here (collect only; finalize/opt-out never write). Fail-open.
  stageWrite({ to: 'code-review' });
  const implementerFamilyArg = [...new Set(
    familyGate.familiesOfImplementer(implementerEngine).families.filter((f) => f && f !== 'unknown'),
  )].join(',');
  const generationStartedMs = Date.now();
  const seatPromises = seats.map((seat) => runSeatDispatch(seat, repoRoot, gDir, specFile, timeout, implementerFamilyArg));
  const seatResults = await Promise.all(seatPromises);

  // Runtime seat-gap fallback: when any seat returns no_verdict (quota, 429, 401,
  // empty output, timeout; CN-gate refusal excluded), walk qc_panel.codex_quota_substitutes
  // in order (default grok-4.7/high@grok, then gpt-6.1-terra/high@codex) until one reviews.
  const substitutedSeats = [];
  for (let i = 0; i < seatResults.length; i += 1) {
    const res = seatResults[i];
    if (!res || !res.seat || res.status === 'reviewed') {
      continue;
    }
    const raw = res.rawOutput && typeof res.rawOutput === 'object' ? res.rawOutput : {};
    const gapFailure = codexFallback.classifySeatGapFailure({
      runner: res.seat.runner,
      exitCode: Number.isInteger(raw.exit_code) ? raw.exit_code : res.exitCode,
      texts: [raw.reject_reason, raw.error, raw.stderr_tail, res.stderr],
      rawLogPath: typeof raw.raw_log === 'string' ? raw.raw_log : null,
      cwd: repoRoot || process.cwd(),
    });
    if (!gapFailure) continue;

    const activePanelSeats = seatResults.map((r) => r.seat);
    const candidates = codexFallback.listCodexQuotaSubstitutes({
      failedSeat: res.seat,
      failedIndex: i,
      panelSeats: activePanelSeats,
      implementerEngine,
      crossFamilyRequired: panelPolicy.crossFamilyRequired,
      requiredReviewFamilies: panelPolicy.requiredReviewFamilies,
      allowSameFamily: Boolean(flags['allow-same-family']),
    });
    if (!candidates.length) continue;

    const attempts = [];
    let lastRes = res;
    let reviewedRecord = null;
    for (const sub of candidates) {
      const subSeat = {
        id: res.seat.id,
        runner: sub.runner,
        engine: sub.engine,
        effort: sub.effort,
        ...(sub.endpoint ? { endpoint: sub.endpoint } : {}),
        family: sub.family,
      };
      if (invalidSeatModels([subSeat]).length > 0) {
        attempts.push({
          engine: sub.engine,
          runner: sub.runner,
          reason: gapFailure.reason,
          status: 'skipped_invalid_model',
        });
        continue;
      }

      const subRecord = codexFallback.buildSubstitutionRecord({
        originalSeat: res.seat,
        substitute: sub,
        reason: gapFailure.reason,
        attempts,
      });
      console.error(subRecord.notice);

      const subRes = await runSeatDispatch(subSeat, repoRoot, gDir, specFile, timeout, implementerFamilyArg);
      attempts.push({
        engine: sub.engine,
        runner: sub.runner,
        reason: gapFailure.reason,
        status: subRes.status,
      });
      subRecord.attempts = attempts.slice();
      subRes.substitution = subRecord;
      if (subRes.rawOutput && typeof subRes.rawOutput === 'object') {
        subRes.rawOutput.substitution = subRecord;
      }
      lastRes = subRes;
      if (subRes.status === 'reviewed') {
        reviewedRecord = subRecord;
        break;
      }
    }
    if (attempts.length) {
      if (!lastRes.substitution) {
        lastRes.substitution = { attempts: attempts.slice() };
      } else {
        lastRes.substitution.attempts = attempts.slice();
      }
      if (lastRes.rawOutput && typeof lastRes.rawOutput === 'object') {
        lastRes.rawOutput.substitution = lastRes.substitution;
        // Keep the original seat's format-retry evidence when every substitute also fails.
        if (lastRes.status !== 'reviewed' && raw.format_retry) {
          lastRes.rawOutput.format_retry = raw.format_retry;
        }
        if (lastRes.status !== 'reviewed' && raw.format_reject) {
          lastRes.rawOutput.format_reject = raw.format_reject;
        }
      }
      seatResults[i] = lastRes;
      if (reviewedRecord) substitutedSeats.push(reviewedRecord);
    }
  }

  // Write per-seat JSON files and compute hashes
  const seatArtifactSha256 = {};
  for (const res of seatResults) {
    assertSafeSeatId(res.seat.id);
    const seatPath = path.join(gDir, `seat-${res.seat.id}.json`);
    portableRawLogInPlace(res.rawOutput, gDir);
    const seatContent = JSON.stringify(res.rawOutput, null, 2) + '\n';
    writeFileSyncAtomic(seatPath, seatContent);
    seatArtifactSha256[res.seat.id] = crypto.createHash('sha256').update(seatContent, 'utf8').digest('hex');
  }

  function saveChainEntry(newEntry, opts) {
    withChainLock(chainPath, () => {
      saveChainEntryLocked(newEntry);
      if (opts && opts.recordPointer) recordLedgerPointer(ledgerDir, repoRoot);
    });
  }
  function saveChainEntryLocked(entryIn) {
    // BL-0389: additive, only when --full-range was used (absent = delta, the default)
    const withRange = fullRange ? { ...entryIn, range_mode: 'full' } : entryIn;
    const newEntry = { ...withRange, implementer_engine: implementerEngine };
    let currentChain = [];
    if (fs.existsSync(chainPath)) {
      try {
        currentChain = JSON.parse(fs.readFileSync(chainPath, 'utf8'));
      } catch (_e) {
        currentChain = [];
      }
      if (!Array.isArray(currentChain)) {
        currentChain = [];
      }
    }
    const existingIdx = currentChain.findIndex((c) => c && c.generation === generation);
    if (existingIdx !== -1) {
      currentChain[existingIdx] = newEntry;
    } else {
      currentChain.push(newEntry);
    }
    writeFileSyncAtomic(chainPath, JSON.stringify(currentChain, null, 2) + '\n');
  }

  // Check head again
  let postHead = '';
  try {
    postHead = runGitRevParse(branch, repoRoot);
  } catch (e) {
    console.error(`ERROR: Failed to re-check branch '${branch}': ${e.message}`);
    process.exit(1);
  }

  if (postHead !== head) {
    // Head moved during dispatch
    saveChainEntry({
      generation,
      base,
      status: 'aborted',
    });
    console.error(`ERROR: Branch '${branch}' moved from ${head} to ${postHead} during review collection`);
    process.exit(1);
  }

  // Parse findings per seat and handle placeholders / parse failures
  const seatFindingMap = new Map();
  // Generated finding ids seen this round; a repeat gets a -2/-3... suffix by
  // order of appearance so finalize never sees a duplicate id within a round.
  const seenFindingIds = new Set();
  for (const res of seatResults) {
    const raw = res.rawOutput || {};
    const findingsStr = typeof raw.findings === 'string' ? raw.findings : '';
    const trimmedFindings = findingsStr.trim();
    const lowerFindings = trimmedFindings.toLowerCase();
    const isPlaceholder = lowerFindings === 'none' || lowerFindings === 'n/a' || lowerFindings === 'no findings';
    // review astra D0R premature-coverage-demotion: admission never demotes a coverage class —
    // even at the cap generation the collected snapshot keeps the finding as the seat wrote it
    // (Major), and the cap judgment (finalize, generation >= CODE_CAP) is the only place a
    // coverage blocker becomes a note. The no-reachable-scenario demotion is unchanged at every
    // admission. generationAtCap stays false here so the shared helper's coverage branch cannot
    // fire at admission on any generation.
    const classCheck = findingClass.validateReviewText(findingsStr, { generationAtCap: false });
    if (classCheck.json && !classCheck.ok) {
      saveChainEntry({
        generation,
        base,
        status: 'aborted',
        reason: 'invalid_review',
      });
      console.error(`ERROR: ${classCheck.reason}`);
      process.exit(1);
    }
    const extracted = classCheck.json
      ? classCheck.findings.map((f) => {
        const text = typeof f.text === 'string'
          ? f.text
          : (typeof f.title === 'string' && f.title.trim()
            ? f.title.trim()
            : `${f.class} ${(f.class_sites || []).join(' ')}`);
        const id = deriveStructuredFindingId(res.seat.id, f, seenFindingIds);
        // Rule 1 (review convergence guards): a blocking severity (Critical/Major) whose
        // failure_scenario field is present and judged unreachable is demoted to a note AT
        // ADMISSION (scripts/lib/finding-class.js demoteNoScenario — idempotent: validateReviewText
        // may already have demoted it). A missing field is not unreachability: the original
        // severity stays, scenario_missing is recorded, and the chair judges.
        // The default severity is resolved FIRST: a missing or non-canonical severity defaults to
        // the conservative Major, so a finding that omits it or misspells it is judged by the same
        // gate as an explicit Major — not coerced to Major after demotion already ran and skipped
        // it, which would file an unattached blocker and trigger a fix round.
        const effectiveSeverity = SEVERITY_WORDS.has(f.severity) ? f.severity : 'Major';
        // Admission demotes only the no-reachable-scenario case (generationAtCap stays false: a
        // coverage class is never demoted at admission, review astra D0R).
        const { finding: admitted } = findingClass.demoteNoScenario({ ...f, severity: effectiveSeverity }, { generationAtCap: false });
        return {
          id,
          severity: SEVERITY_WORDS.has(admitted.severity) ? admitted.severity : 'Major',
          seat: res.seat.id,
          text,
          class: admitted.class,
          class_sites: admitted.class_sites,
          // depth0-R: the scenario travels with the finding into the ledger. The cap judgment
          // (finalize, generation >= CODE_CAP) reads it back to tell a demotion candidate from a
          // product defect that still blocks; without it every persisted blocker looks unattached.
          ...(typeof admitted.failure_scenario === 'string' && admitted.failure_scenario.trim()
            ? { failure_scenario: admitted.failure_scenario.trim() }
            : {}),
          ...(admitted.demoted_to_note ? {
            demoted_to_note: true,
            demotion_reason: admitted.demotion_reason,
          } : {}),
          ...(admitted.scenario_missing === true ? { scenario_missing: true } : {}),
        };
      })
      : extractFindings(res.seat.id, findingsStr, seenFindingIds);
    seatFindingMap.set(res.seat.id, extracted);

    // If findingsStr is non-empty and nothing parses out of it and the text is not a placeholder token,
    // that seat's collection aborts with a parse-failure result, regardless of verdict.
    if (trimmedFindings.length > 0 && extracted.length === 0 && !isPlaceholder) {
      saveChainEntry({
        generation,
        base,
        status: 'aborted',
        reason: 'parse_failed',
      });
      console.error(`ERROR: Failed to parse non-empty findings for seat ${res.seat.id}`);
      process.exit(1);
    }

    const verdict = raw.verdict;
    const proof = (typeof raw.no_finding_proof === 'string') ? raw.no_finding_proof.trim() : '';

    if (verdict === 'FIX-THEN-SHIP') {
      if (extracted.length === 0) {
        // FIX-THEN-SHIP with empty findings is no_verdict
        res.status = 'no_verdict';
        raw.status = 'no_verdict';
        raw.verdict = 'no_verdict';
      } else if (raw.status === 'reviewed') {
        res.status = 'reviewed';
      } else {
        res.status = 'no_verdict';
      }
    } else if (verdict === 'SHIP-AS-IS') {
      if (extracted.length === 0) {
        if (!proof) {
          res.status = 'no_verdict';
          raw.status = 'no_verdict';
        } else if (raw.status === 'reviewed') {
          res.status = 'reviewed';
        } else {
          res.status = 'no_verdict';
        }
      } else if (raw.status === 'reviewed') {
        res.status = 'reviewed';
      } else {
        res.status = 'no_verdict';
      }
    } else {
      // verdict null, missing, or any other verdict
      // A seat whose verdict is null or missing is never counted as reviewed; treat it as a gap (no_verdict)
      // unless real findings parsed out of it.
      if (extracted.length > 0) {
        res.status = 'reviewed';
      } else {
        res.status = 'no_verdict';
        raw.status = 'no_verdict';
        raw.verdict = 'no_verdict';
      }
    }
  }

  // Same-node update: ONLY families of seats whose review completed (status reviewed after the verdict parse
  // above). Seats that failed / had no verdict contribute nothing; planned families are written nowhere. Fail-open.
  stageWrite({
    to: 'code-review',
    families: seatResults.filter((r) => r.status === 'reviewed').map((r) => r.seat.family || familyOfEngine(r.seat.engine)),
  });

  // Extract findings
  const allFindings = [];
  let hasGap = false;
  const seatIds = seats.map((s) => s.id);

  for (const res of seatResults) {
    if (res.status === 'reviewed') {
      const seatFindings = seatFindingMap.get(res.seat.id) || [];
      allFindings.push(...seatFindings);
    } else {
      hasGap = true;
    }
  }

  const allowSeatGap = Boolean(flags['allow-seat-gap']);

  if (hasGap && !allowSeatGap) {
    const gapSeats = seatResults.filter((r) => r.status !== 'reviewed').map((r) => r.seat.id);
    // Record the generation aborted: g<N>/ is already on disk, so without a chain entry it
    // can neither be re-collected (dir exists) nor continued (g<N+1> fails "Contiguous chain
    // broken"). An aborted entry lets the next generation continue from this base.
    saveChainEntry({
      generation,
      base,
      status: 'aborted',
      reason: 'seat_gap',
    });
    console.error(`ERROR: Review seat gap detected on seat(s): ${gapSeats.join(', ')}; generation ${generation} recorded as aborted (seat_gap) — collect generation ${generation + 1} from the same base`);
    process.exit(1);
  }

  // v2.36.5 (<host>, plan 066): --allow-seat-gap used to write a pending-with-gap entry no
  // matter how many seats were lost, while check-phase-review-receipt requires reviewed seats
  // >= its trusted floor (--min-reviewed-seats / AUTOPILOT_MIN_REVIEWED_SEATS, default ALL
  // seats of the entry). A finalized generation below that floor is a historical fact the
  // checker refuses forever and no later generation can repair. The gap is therefore
  // tolerated only down to the SAME floor, resolved here from the same trusted sources; below
  // it the generation is recorded `aborted` (reason seat_gap_below_min — a recorded
  // non-review, v2.36.3 semantics) so the next generation continues from this base.
  // The floor applies whether or not there was a gap (review 🟠): a configured floor above the
  // seat count with every seat reviewed would otherwise still write a pending entry the checker
  // refuses forever.
  {
    const reviewedNow = seatResults.filter((r) => r.status === 'reviewed').length;
    const floor = resolveMinReviewedSeats(flags, seatResults.length);
    if (reviewedNow < floor.value) {
      saveChainEntry({
        generation,
        base,
        status: 'aborted',
        reason: 'seat_gap_below_min',
        reviewed_seats: reviewedNow,
        total_seats: seatResults.length,
        min_reviewed_seats: floor.value,
        min_reviewed_seats_source: floor.source,
      });
      console.error(`ERROR: only ${reviewedNow} of ${seatResults.length} seats reviewed, below the receipt floor of ${floor.value} (${floor.source}); generation ${generation} recorded as aborted (seat_gap_below_min) — check-phase-review-receipt would refuse it forever. Collect generation ${generation + 1} from the same base (fix the failing seat, shrink the diff with --exclude, or lower the floor for BOTH collect and the checker — same flag/env spellings on both).`);
      process.exit(1);
    }
    if (hasGap) {
      console.error(`WARN: --allow-seat-gap: ${reviewedNow} of ${seatResults.length} seats reviewed; the receipt floor is ${floor.value} (${floor.source}) — pass the same floor to check-phase-review-receipt.`);
    }
  }

  // From round 2, a class that already appeared in the previous round means that
  // round did not list the whole class. Do not send it back to the same implementer.
  let sameClassEscalation = null;
  if (generation >= 2) {
    const prevPath = path.join(reviewPhaseDir, `g${generation - 1}`, 'findings.json');
    if (fs.existsSync(prevPath)) {
      try {
        const prevFindings = JSON.parse(fs.readFileSync(prevPath, 'utf8'));
        const repeated = findingClass.repeatedClass(prevFindings, { findings: allFindings });
        if (repeated) {
          const ladder = [];
          const topologyPath = process.env.AUTOPILOT_TOPOLOGY_FILE || path.join(process.env.HOME || '', '.autopilot', 'topology.json');
          if (fs.existsSync(topologyPath)) {
            try {
              const topData = JSON.parse(fs.readFileSync(topologyPath, 'utf8'));
              if (Array.isArray(topData.implementer_ladder)) {
                for (const rung of topData.implementer_ladder) {
                  if (rung && rung.engine) ladder.push(rung.engine);
                }
              }
            } catch (_err) { /* no ladder: escalate to the lane seat */ }
          }
          const to = findingClass.escalateTarget(implementerEngine, ladder);
          sameClassEscalation = {
            reason: `same_class_repeat:${repeated}`,
            from: implementerEngine,
            to,
          };
          console.error(`WARN: ${sameClassEscalation.reason}: previous round incomplete; escalating from ${implementerEngine} to ${to}`);
          writeFileSyncAtomic(path.join(reviewPhaseDir, 'class-gate.json'), `${JSON.stringify({
            status: 'escalated',
            merged: false,
            reason: sameClassEscalation.reason,
            from: sameClassEscalation.from,
            to: sameClassEscalation.to,
          }, null, 2)}\n`);
        }
      } catch (_e) { /* a missing or unreadable previous findings file is not a repeat */ }
    }
  }

  // Write findings.json
  const findingsJson = {
    findings: allFindings,
  };
  const findingsContent = JSON.stringify(findingsJson, null, 2) + '\n';
  writeFileSyncAtomic(path.join(gDir, 'findings.json'), findingsContent);
  const findingsSha256 = crypto.createHash('sha256').update(findingsContent, 'utf8').digest('hex');

  // Seat gap status and counts for chain entry
  const seatRecords = seatResults.map((res) => ({
    id: res.seat.id,
    status: res.status === 'reviewed' ? 'reviewed' : 'no_verdict',
    engine: res.seat.engine,
    family: res.seat.family || familyOfEngine(res.seat.engine),
    usage: res.usage === undefined ? null : res.usage,
    duration_ms: Number.isFinite(res.duration_ms) ? res.duration_ms : 0,
    attempts: Array.isArray(res.attempts) ? res.attempts : [],
    ...(res.substitution ? {
      original_seat: res.substitution.original_seat,
      substitute: res.substitution.substitute,
      substitution_reason: res.substitution.reason,
      substitution_notice: res.substitution.notice,
    } : {}),
  }));
  const reviewedSeatsCount = seatResults.filter((r) => r.status === 'reviewed').length;
  const totalSeatsCount = seatResults.length;

  // Update chain.json
  const genStatus = hasGap ? 'pending-with-gap' : 'pending';
  saveChainEntry({
    generation,
    base,
    head,
    seats: seatRecords,
    reviewed_seats: reviewedSeatsCount,
    total_seats: totalSeatsCount,
    reviewed_seats_count: reviewedSeatsCount,
    total_seats_count: totalSeatsCount,
    status: genStatus,
    usage: repairRecheck.sumUsage(seatRecords.map((r) => r.usage)),
    duration_ms: Date.now() - generationStartedMs,
    diff_sha256: diffSha256,
    full_range_sha256: fullRangeSha256,
    findings_sha256: findingsSha256,
    seat_artifact_sha256: seatArtifactSha256,
    ...(skippedSeats.length ? { skipped_seats: skippedSeats } : {}),
    ...(substitutedSeats.length ? {
      substituted_seats: substitutedSeats,
      panel_report: substitutedSeats.map((s) => s.notice),
    } : {}),
    ...(packetRecord ? { packet: packetRecord } : {}),
    ...(sameClassEscalation ? { same_class_escalation: sameClassEscalation } : {}),
    collected_at: new Date().toISOString(),
    fleet_task: attributionFromEnv(process.env).fleet_task,
  }, { recordPointer: true });

  publishRoundSummary({
    repoRoot, phase, generation, base, head, seatResults,
    converged: !hasGap && allFindings.length === 0,
  });

  const seatSummaries = {};
  for (const res of seatResults) {
    const extracted = seatFindingMap.get(res.seat.id) || [];
    const proof = (res.rawOutput && typeof res.rawOutput.no_finding_proof === 'string')
      ? res.rawOutput.no_finding_proof.trim()
      : '';
    seatSummaries[res.seat.id] = {
      findings_count: extracted.length,
      proof_present: proof.length > 0,
      ...(res.substitution ? { substitution: res.substitution } : {}),
    };
  }

  // Output summary JSON
  const summary = {
    phase,
    generation,
    base,
    head,
    seats: seatIds,
    findings_count: allFindings.length,
    status: genStatus,
    seat_summaries: seatSummaries,
    ...(skippedSeats.length ? { skipped_seats: skippedSeats } : {}),
    ...(substitutedSeats.length ? {
      substituted_seats: substitutedSeats,
      panel_report: substitutedSeats.map((s) => s.notice),
    } : {}),
    ...(sameClassEscalation ? { same_class_escalation: sameClassEscalation } : {}),
  };
  console.log(JSON.stringify(summary, null, 2));
  process.exit(0);
}

async function handleFinalize(flags) {
  const repoRoot = flags['repo-root'] ? path.resolve(flags['repo-root']) : '';
  const ledgerDir = resolveLedgerDir(flags);
  const packetCtx = resolvePacketFlags(flags);
  const phase = packetCtx ? packetCtx.phase : flags.phase;
  const generationRaw = flags.generation;
  const dispositionsFile = flags.dispositions ? path.resolve(flags.dispositions) : '';
  const branch = flags.branch || '';

  if (!ledgerDir || !phase || !generationRaw || !dispositionsFile) {
    console.error('ERROR: --phase <id>, --generation <n>, and --dispositions <file> are required for finalize');
    process.exit(2);
  }

  let controllerNotes = '';
  if (flags['controller-notes']) {
    const notesPath = path.resolve(String(flags['controller-notes']));
    let notesStat = null;
    try {
      notesStat = fs.statSync(notesPath);
    } catch (_e) {
      notesStat = null;
    }
    if (!notesStat || !notesStat.isFile()) {
      console.error(`ERROR: --controller-notes is not a readable regular file: ${notesPath}`);
      process.exit(1);
    }
    try {
      fs.accessSync(notesPath, fs.constants.R_OK);
      controllerNotes = fs.readFileSync(notesPath, 'utf8');
    } catch (_e) {
      console.error(`ERROR: --controller-notes is not a readable regular file: ${notesPath}`);
      process.exit(1);
    }
  }

  const generation = parseInt(generationRaw, 10);
  if (isNaN(generation) || generation < 1) {
    console.error(`ERROR: Invalid --generation: '${generationRaw}' (must be integer >= 1)`);
    process.exit(2);
  }

  const reviewPhaseDir = path.join(ledgerDir, `review-${phase}`);
  const gDir = path.join(reviewPhaseDir, `g${generation}`);
  const findingsPath = path.join(gDir, 'findings.json');
  // Same fix-acceptance gate as collect: finalizing the next generation does
  // not proceed when the implementer report omits a class.
  if (gateClassScan(reviewPhaseDir, generation, flags.report)) process.exit(1);
  const rangePath = path.join(gDir, 'range.json');

  // Require readable range.json file for that generation
  if (!fs.existsSync(rangePath)) {
    console.error(`ERROR: Missing or unreadable range.json at ${rangePath}`);
    process.exit(1);
  }
  let rangeObj;
  try {
    rangeObj = JSON.parse(fs.readFileSync(rangePath, 'utf8'));
    if (!rangeObj || typeof rangeObj !== 'object') {
      console.error(`ERROR: Invalid range.json at ${rangePath}`);
      process.exit(1);
    }
  } catch (e) {
    console.error(`ERROR: Failed to parse range.json at ${rangePath}: ${e.message}`);
    process.exit(1);
  }

  // Chain entry validation. finalize reads, mutates and rewrites chain.json, so it holds the chain
  // lock from before the read until the process exits (every path ends in process.exit).
  const chainPath = path.join(reviewPhaseDir, 'chain.json');
  if (fs.existsSync(reviewPhaseDir)) {
    acquireChainLock(chainPath); // released by its own exit hook
  }
  let chain = [];
  if (!fs.existsSync(chainPath)) {
    console.error(`ERROR: Missing chain.json at ${chainPath}`);
    process.exit(1);
  }
  try {
    chain = JSON.parse(fs.readFileSync(chainPath, 'utf8'));
  } catch (e) {
    console.error(`ERROR: Failed to parse chain.json at ${chainPath}: ${e.message}`);
    process.exit(1);
  }
  if (!Array.isArray(chain)) {
    console.error(`ERROR: Malformed chain.json at ${chainPath}: expected array`);
    process.exit(1);
  }

  // When more than one chain entry exists for the same generation, select the last one in the chain array
  let targetChainIdx = -1;
  for (let i = chain.length - 1; i >= 0; i--) {
    if (chain[i] && chain[i].generation === generation) {
      targetChainIdx = i;
      break;
    }
  }

  if (targetChainIdx === -1) {
    console.error(`ERROR: No chain entry found for generation ${generation}`);
    process.exit(1);
  }

  const targetChainEntry = chain[targetChainIdx];
  // --allow-unresolved needs a written reason; checked before any write. --reason alone is a misuse, not a no-op.
  if (flags['allow-unresolved'] && (typeof flags.reason !== 'string' || flags.reason.trim().length === 0)) {
    console.error('ERROR: --allow-unresolved requires a non-empty --reason "<text>"; nothing was written');
    process.exit(1);
  }
  if (!flags['allow-unresolved'] && flags.reason !== undefined) {
    console.error('ERROR: --reason is only meaningful with --allow-unresolved; nothing was written');
    process.exit(1);
  }
  // --same-family-exception: source + reason validated before any write.
  let sameFamilyException;
  if (flags['same-family-exception'] !== undefined) {
    const parsed = familyGate.parseException(flags['same-family-exception']);
    if (parsed.error) {
      console.error(`ERROR: --same-family-exception ${parsed.error}; nothing was written`);
      process.exit(1);
    }
    sameFamilyException = { source: parsed.source, reason: parsed.reason };
  }
  const allowedPendingStatuses = new Set(['pending', 'pending-with-gap']);
  if (!allowedPendingStatuses.has(targetChainEntry.status)) {
    console.error(`ERROR: Chain entry for generation ${generation} is not pending (got '${targetChainEntry.status}')`);
    process.exit(1);
  }

  // Never fabricate or default a chain entry with a blank base or head field if the real entry is missing fields
  if (!targetChainEntry.base || typeof targetChainEntry.base !== 'string' || !targetChainEntry.base.trim() ||
      !targetChainEntry.head || typeof targetChainEntry.head !== 'string' || !targetChainEntry.head.trim()) {
    console.error(`ERROR: Chain entry for generation ${generation} is missing base or head field`);
    process.exit(1);
  }

  // Validate findings.json
  if (!fs.existsSync(findingsPath)) {
    console.error(`ERROR: Missing findings.json at ${findingsPath}`);
    process.exit(1);
  }

  let findingsData;
  try {
    findingsData = JSON.parse(fs.readFileSync(findingsPath, 'utf8'));
  } catch (e) {
    console.error(`ERROR: Failed to parse ${findingsPath}: ${e.message}`);
    process.exit(1);
  }

  if (!findingsData || typeof findingsData !== 'object' || Array.isArray(findingsData) || !Array.isArray(findingsData.findings)) {
    console.error(`ERROR: findings.json must be a JSON object holding a findings array`);
    process.exit(1);
  }

  const findingsList = findingsData.findings;
  const findingsMap = new Map();
  for (let i = 0; i < findingsList.length; i++) {
    const f = findingsList[i];
    if (!f || typeof f !== 'object') {
      console.error(`ERROR: Finding entry at index ${i} is not an object`);
      process.exit(1);
    }
    if (typeof f.id !== 'string' || f.id.trim().length === 0) {
      console.error(`ERROR: Finding entry at index ${i} has empty or non-string id`);
      process.exit(1);
    }
    if (findingsMap.has(f.id)) {
      console.error(`ERROR: Duplicate finding id in findings.json: ${f.id}`);
      process.exit(1);
    }
    if (!SEVERITY_WORDS.has(f.severity)) {
      console.error(`ERROR: Finding ${f.id} has invalid severity '${f.severity}' (must be Critical, Major, Minor, or Suggestion)`);
      process.exit(1);
    }
    findingsMap.set(f.id, f);
  }

  // Validate dispositions file
  if (!fs.existsSync(dispositionsFile)) {
    console.error(`ERROR: Missing dispositions file at ${dispositionsFile}`);
    process.exit(1);
  }

  let dispData;
  try {
    dispData = JSON.parse(fs.readFileSync(dispositionsFile, 'utf8'));
  } catch (e) {
    console.error(`ERROR: Failed to parse dispositions file ${dispositionsFile}: ${e.message}`);
    process.exit(1);
  }

  if (!dispData || typeof dispData !== 'object' || Array.isArray(dispData) || !Array.isArray(dispData.findings)) {
    console.error(`ERROR: Dispositions file must be a JSON object holding a findings array`);
    process.exit(1);
  }

  if (dispData.schema_version !== 1) {
    console.error(`ERROR: Schema version mismatch in dispositions file: expected 1, got ${dispData.schema_version}`);
    process.exit(1);
  }

  if (dispData.phase !== phase || dispData.generation !== generation) {
    console.error(`ERROR: Phase or generation mismatch in dispositions file: expected phase '${phase}' generation ${generation}, got phase '${dispData.phase}' generation ${dispData.generation}`);
    process.exit(1);
  }

  const allowedDispositions = new Set(['verified', 'refuted', 'deferred', 'downgraded']);
  const dispFindings = dispData.findings;
  const dispMap = new Map();
  for (let i = 0; i < dispFindings.length; i++) {
    const df = dispFindings[i];
    if (!df || typeof df !== 'object') {
      console.error(`ERROR: Dispositions entry at index ${i} is not an object`);
      process.exit(1);
    }
    if (typeof df.id !== 'string' || df.id.trim().length === 0) {
      console.error(`ERROR: Dispositions entry at index ${i} has empty or non-string id`);
      process.exit(1);
    }
    if (dispMap.has(df.id)) {
      console.error(`ERROR: Duplicate finding id in dispositions file: ${df.id}`);
      process.exit(1);
    }
    if (!allowedDispositions.has(df.disposition)) {
      console.error(`ERROR: Finding ${df.id} has invalid disposition '${df.disposition}' (must be verified, refuted, deferred, or downgraded)`);
      process.exit(1);
    }
    if (typeof df.rationale !== 'string' || df.rationale.trim().length === 0) {
      console.error(`ERROR: Finding ${df.id} missing non-empty rationale string`);
      process.exit(1);
    }
    dispMap.set(df.id, df);
  }
  // Gate rule A (G14): a Critical/Major finding is verified, refuted as false (kind + evidence) or downgraded (to + kind + evidence).
  for (const df of dispFindings) {
    const fnd = findingsMap.get(df.id);
    const bad = fnd && (majorDispositionError(fnd, df) || downgradeMisuseError(fnd, df));
    if (bad) {
      console.error(`ERROR: ${bad}. Refusing to finalize; nothing was written.`);
      process.exit(1);
    }
  }

  // Optional explicit re-verification of EARLIER verified findings (BL-0032): the only way a later
  // generation closes one; absence from this generation's findings never does.
  let dispResolutions = [];
  if (dispData.resolutions !== undefined) {
    if (!Array.isArray(dispData.resolutions)) {
      console.error('ERROR: Dispositions "resolutions" must be an array of { id, rationale }');
      process.exit(1);
    }
    const seenRes = new Set();
    for (let i = 0; i < dispData.resolutions.length; i++) {
      const r = dispData.resolutions[i];
      if (!r || typeof r !== 'object' || Array.isArray(r) || typeof r.id !== 'string' || r.id.trim().length === 0) {
        console.error(`ERROR: Dispositions resolutions entry at index ${i} needs a non-empty string id`);
        process.exit(1);
      }
      if (typeof r.rationale !== 'string' || r.rationale.trim().length === 0) {
        console.error(`ERROR: Resolution ${r.id} missing non-empty rationale string`);
        process.exit(1);
      }
      if (seenRes.has(r.id) || findingsMap.has(r.id)) {
        console.error(`ERROR: Resolution ${r.id} is duplicated or names a finding of this same generation`);
        process.exit(1);
      }
      seenRes.add(r.id);
    }
    dispResolutions = dispData.resolutions;
  }

  // Check matching IDs: one entry per finding id, no extras, none missing
  for (const fid of findingsMap.keys()) {
    if (!dispMap.has(fid)) {
      console.error(`ERROR: Dispositions file missing finding id: ${fid}`);
      process.exit(1);
    }
  }
  for (const did of dispMap.keys()) {
    if (!findingsMap.has(did)) {
      console.error(`ERROR: Dispositions file contains unexpected finding id: ${did}`);
      process.exit(1);
    }
  }

  // Resolve provenance before any finalize-side write: the resolver exits the process on
  // failure, and a failure after the chain is marked finalized would strand the phase
  // (finalized chain, no receipt, re-run refused as "not pending").
  const resolverPath = getResolverPath(repoRoot);
  let resolvedFrom = resolveField(resolverPath, repoRoot, 'hetero_review_resolved_from');
  if (!resolvedFrom) {
    resolvedFrom = 'unknown';
  }
  // review_fresh_context (BL-0111): resolved with the other provenance, before any write. Only a
  // literal "off" is stamped; anything else (on, empty from a stub resolver) leaves the receipt as it was.
  const freshContext = resolveField(resolverPath, repoRoot, 'review_fresh_context') === 'off' ? 'off' : 'on';

  // Snapshot dispositions file into the generation's ledger directory as dispositions.json
  const snapshotRelPath = path.join(`review-${phase}`, `g${generation}`, 'dispositions.json');
  const snapshotAbsPath = path.join(gDir, 'dispositions.json');
  const dispRawBytes = fs.readFileSync(dispositionsFile);
  const dispSha256 = crypto.createHash('sha256').update(dispRawBytes).digest('hex');
  // (written below, after the unresolved-findings refusal point: a refusal must leave the ledger untouched)

  // Load findings and dispositions across generations in the chain
  const findingsByGeneration = new Map();
  const dispositionsByGeneration = new Map();

  for (const entry of chain) {
    const g = entry.generation;
    if (g === generation) {
      findingsByGeneration.set(g, findingsList);
      dispositionsByGeneration.set(g, { findings: dispFindings, resolutions: dispResolutions });
    } else if (entry.status === 'finalized' && entry.dispositions_path) {
      const earlierGDir = path.join(reviewPhaseDir, `g${g}`);
      const earlierFindingsPath = path.join(earlierGDir, 'findings.json');
      let earlierDispPath = entry.dispositions_path;
      if (!path.isAbsolute(earlierDispPath)) {
        earlierDispPath = path.join(ledgerDir, earlierDispPath);
      }
      let earlierFindings = [];
      let earlierDisps = [];
      let edResolutions;
      // v2.36.3: disk evidence is the ONLY closure input (review-chain-derive no longer honours
      // chain-entry stamps), so an unreadable earlier generation must fail closed — defaulting
      // to [] would read as "that generation reported nothing" and close every open finding.
      try {
        const efData = JSON.parse(fs.readFileSync(earlierFindingsPath, 'utf8'));
        earlierFindings = Array.isArray(efData.findings) ? efData.findings : [];
      } catch (e) {
        console.error(`ERROR: Cannot read findings.json of finalized generation ${g} at ${earlierFindingsPath}: ${e.message}`);
        process.exit(1);
      }
      try {
        const edData = JSON.parse(fs.readFileSync(earlierDispPath, 'utf8'));
        earlierDisps = Array.isArray(edData.findings) ? edData.findings : [];
        edResolutions = edData.resolutions;
      } catch (e) {
        console.error(`ERROR: Cannot read dispositions of finalized generation ${g} at ${earlierDispPath}: ${e.message}`);
        process.exit(1);
      }
      findingsByGeneration.set(g, earlierFindings);
      dispositionsByGeneration.set(g, { findings: earlierDisps, resolutions: Array.isArray(edResolutions) ? edResolutions : [] });
    }
  }

  // depth0-R (PM ruling 01M9SS39Q6 item 3): at the generation cap the remaining blockers that are
  // only test-coverage shaped, or that name no reachable scenario, are auto-demoted to notes and a
  // follow-up ticket draft is written — the merge is not held for them. Only a blocking finding with
  // a written reachable scenario (a product defect) still blocks. Runs before the verdict derive so
  // the demoted findings leave the blocking set; the on-disk findings snapshot is rewritten with the
  // demoted severities and the chain entry's findings_sha256 recomputed, so the checker's
  // re-derivation (which reads the same file and sha) sees notes, never blockers.
  let capDemotions = [];
  if (generation >= repairRecheck.CODE_CAP) {
    const genFindings = findingsByGeneration.get(generation) || [];
    for (const f of genFindings) {
      if (!f || typeof f !== 'object') continue;
      const decision = capDemoteDecision(f);
      if (decision.demoted) capDemotions.push(decision);
    }
    if (capDemotions.length > 0) {
      const demotedIds = new Set(capDemotions.map((d) => d.id));
      const rewritten = genFindings.map((f) => {
        if (!f || typeof f !== 'object') return f;
        // Rewrite only the findings capDemoteDecision demoted: the admission-stamped notes and the
        // coverage-class blockers. A legacy blocker whose failure_scenario was never persisted is
        // NOT rewritten (legacy-scenario-loss: a missing field is not evidence for demotion).
        if (!demotedIds.has(f.id)) return f;
        const decision = capDemoteDecision(f);
        return {
          ...f,
          severity: 'Minor',
          demoted_to_note: true,
          demotion_reason: decision.reason,
        };
      });
      findingsByGeneration.set(generation, rewritten);
      const rewrittenJson = `${JSON.stringify({ findings: rewritten }, null, 2)}\n`;
      writeFileSyncAtomic(findingsPath, rewrittenJson);
      targetChainEntry.findings_sha256 = crypto.createHash('sha256').update(rewrittenJson).digest('hex');
      const draftPath = path.join(reviewPhaseDir, CAP_FOLLOWUP_DRAFT);
      const draft = capFollowupDraftDocument(phase, generation, capDemotions);
      writeFileSyncAtomic(draftPath, `${JSON.stringify(draft, null, 2)}\n`);
      targetChainEntry.cap_demoted = capDemotions.map((d) => ({ id: d.id, reason: d.reason }));
      // Ticket 01M9SS60WJ + PM ruling 01MB00HT0CS4ETQY28QCA86QNG (stopgap B): the draft is not the
      // end — the run is recorded on the original task (task_progress), or, only when no original
      // task exists, a new follow-up ticket is opened. A failed record/open never changes the review
      // result; only cap_followup_error is recorded.
      const followup = openCapFollowupTicket({ phase, generation, decisions: capDemotions, flags });
      if (followup.recordedOn) {
        targetChainEntry.cap_followup_recorded_on = followup.recordedOn;
        console.error(`INFO: cap follow-up recorded on original task ${followup.recordedOn} for the ${capDemotions.length} auto-demoted blocker(s); no child task opened`);
      } else if (followup.ticketId) {
        targetChainEntry.cap_followup_ticket_id = followup.ticketId;
        console.error(`INFO: cap follow-up ticket ${followup.ticketId} opened for the ${capDemotions.length} auto-demoted blocker(s)`);
      } else {
        targetChainEntry.cap_followup_error = followup.error;
        console.error(`WARN: cap follow-up ticket not opened (${followup.error}); the draft at ${draftPath} still holds the demoted blockers`);
      }
      console.error(`WARN: generation ${generation} is at the cap (${repairRecheck.CODE_CAP}): ${capDemotions.length} blocker(s) auto-demoted to notes (coverage-class or no reachable scenario); follow-up ticket draft at ${draftPath}. Only a blocker with a written reachable scenario still blocks the merge.`);
    }
  }

  // Derive final verdict, open findings, and closed findings using shared routine
  const derived = deriveReceiptState(chain, findingsByGeneration, dispositionsByGeneration);
  if (derived.unmatched_resolutions.length > 0) {
    const u = derived.unmatched_resolutions[0];
    console.error(`ERROR: Resolution '${u.id}' (generation ${u.generation}) names no open verified finding of an earlier generation`);
    process.exit(1);
  }
  let verdict = derived.verdict;
  const openFindings = derived.open_findings || derived.openFindings;

  // BL-0384: a converged verdict (no verified Critical or Major) can still carry verified Minor findings
  // of EARLIER generations that no resolution closed -- absence closes nothing. Refuse by default before
  // any write; --allow-unresolved --reason records the choice in the receipt (unresolved_allowed).
  let unresolvedAllowed;
  if (verdict === 'SHIP-AS-IS') {
    const unresolved = openFindings.filter((f) => f && !findingsMap.has(f.id));
    if (unresolved.length > 0) {
      if (flags['allow-unresolved']) {
        unresolvedAllowed = { reason: String(flags.reason).trim(), ids: unresolved.map((f) => f.id) };
      } else {
        const ids = unresolved.map((f) => String(f.id).slice(0, 8)).join(', ');
        console.error(`ERROR: verdict is SHIP-AS-IS but ${unresolved.length} verified finding(s) from earlier generations stay open with no resolution: ${ids}`);
        console.error(`ERROR: add a { "id": "<finding id>", "rationale": "..." } entry to "resolutions" in generation ${generation}'s dispositions file for each one that is now fixed, or pass --allow-unresolved --reason "<text>" to leave them open on purpose. Refusing to finalize; nothing was written.`);
        process.exit(1);
      }
    }
  }
  // Cross-family rule: a converged generation needs a reviewed seat of a family other than the implementer's.
  // Without one the verdict is not SHIP-AS-IS (FIX-THEN-SHIP, no hands-brief: nothing to fix) and the
  // generation record carries a capability_warnings entry. Only a sourced --same-family-exception lifts it.
  let familyWarnings;
  if (verdict === 'SHIP-AS-IS') {
    const reviewedIds = new Set((targetChainEntry.seats || []).filter((s) => s && typeof s === 'object' && s.status === 'reviewed').map((s) => s.id));
    const fam = familyGate.evaluate(chain, targetChainEntry, reviewedIds);
    if (!fam.ok) {
      console.error(`ERROR: ${fam.error}; nothing was written`);
      process.exit(1);
    }
    if (!fam.cross_family) {
      familyWarnings = [familyGate.warningFor(fam)];
      if (!sameFamilyException) {
        verdict = 'FIX-THEN-SHIP';
        console.error(`WARN: no_cross_family_seat: reviewed seat families [${fam.seat_families.join(', ')}] include none other than the implementer's [${fam.implementer_families.join(', ')}]; verdict is FIX-THEN-SHIP, not SHIP-AS-IS. Collect another generation with a seat of a different family, or pass --same-family-exception "<d-xxxxxxxx|fleet message id>: <reason>".`);
      }
    }
  }
  writeFileSyncAtomic(snapshotAbsPath, dispRawBytes);

  // If FIX-THEN-SHIP, write hands-brief.md and run check-redispatch-prompt.sh
  const briefPath = path.join(gDir, 'hands-brief.md');
  if (verdict === 'FIX-THEN-SHIP' && !(familyWarnings && !sameFamilyException)) {
    let engineLine = 'Engine: sonnet@claude-native effort=high';
    if (targetChainEntry.same_class_escalation && targetChainEntry.same_class_escalation.to
      && targetChainEntry.same_class_escalation.to !== targetChainEntry.same_class_escalation.from) {
      engineLine = `Engine: ${targetChainEntry.same_class_escalation.to}`;
    }
    const topologyPath = process.env.AUTOPILOT_TOPOLOGY_FILE || path.join(process.env.HOME || '', '.autopilot', 'topology.json');
    if (fs.existsSync(topologyPath)) {
      try {
        const topData = JSON.parse(fs.readFileSync(topologyPath, 'utf8'));
        if (Array.isArray(topData.implementer_ladder) && topData.implementer_ladder.length > 0) {
          const first = topData.implementer_ladder[0];
          const eng = first.engine || '';
          const run = first.runner || '';
          const eff = first.effort || '';
          if (eng && run && eff) {
            engineLine = `Engine: ${eng}@${run} effort=${eff}`;
          }
        }
      } catch (_e) {
        engineLine = 'Engine: sonnet@claude-native effort=high';
      }
    }

    const briefLines = [engineLine];
    // Controller-written lines only. Verbatim finding text, finding ids, and
    // seat names stay out so the suppression linter cannot treat a quoted
    // reviewer (or the id/seat label) as the controller.
    const controllerFields = [{ label: 'the engine line', text: engineLine }];
    if (branch) {
      const branchLine = `Branch: ${branch}`;
      briefLines.push(branchLine);
      controllerFields.push({ label: 'the branch line', text: branchLine });
    }

    const baseSha = rangeObj.base || '';
    const headSha = rangeObj.head || '';
    const baseLine = `Base: ${baseSha}`;
    const headLine = `Head: ${headSha}`;
    briefLines.push(baseLine);
    briefLines.push(headLine);
    briefLines.push('');
    controllerFields.push({ label: 'the base line', text: baseLine });
    controllerFields.push({ label: 'the head line', text: headLine });

    // One paragraph per verified finding (any severity) written in plain prose.
    // The id/seat prefix is brief text only.
    for (const f of findingsList) {
      const disp = dispMap.get(f.id);
      if (disp && disp.disposition === 'verified') {
        const cleanText = (f.text || '')
          .replace(/```[\s\S]*?```/g, ' ')
          .replace(/[🔴🟠🟡🔵]/g, '')
          .replace(/\baround\s+line\s+\d+\b/gi, 'at the specified line')
          .replace(/[\r\n]+/g, ' ')
          .trim();
        const findingPrefix = `Finding ${f.id} from seat ${f.seat}:`;
        briefLines.push(`${findingPrefix} ${cleanText}`);
        if (typeof f.class === 'string' && f.class && Array.isArray(f.class_sites) && f.class_sites.length > 0) {
          const classLine = `Class ${f.class} sites ${f.class_sites.join(' ')}.`;
          briefLines.push(classLine);
          controllerFields.push({ label: 'the class line', text: classLine });
        }
        briefLines.push('');
      }
    }
    const givenClasses = [];
    for (const f of findingsList) {
      const disp = dispMap.get(f.id);
      if (disp && disp.disposition === 'verified' && typeof f.class === 'string' && f.class && !givenClasses.includes(f.class)) {
        givenClasses.push(f.class);
      }
    }
    if (givenClasses.length > 0) {
      const scanLine = `Return a class_scan table for ${givenClasses.join(' ')}: every site found (path:line) and the test that covers it.`;
      briefLines.push(scanLine);
      briefLines.push('');
      controllerFields.push({ label: 'the class_scan line', text: scanLine });
    }

    if (flags['controller-notes']) {
      briefLines.push('Controller notes:');
      briefLines.push(controllerNotes.replace(/\s+$/, ''));
      briefLines.push('');
      controllerFields.push({ label: 'controller notes', text: controllerNotes });
    }

    writeFileSyncAtomic(briefPath, briefLines.join('\n').trim() + '\n');
    const controllerText = controllerFields.map((field) => field.text).join('\n').trim() + '\n';

    const runPromptCheck = (scriptPath, scriptLabel, args) => {
      const res = spawnSync(scriptPath, args, {
        encoding: 'utf8',
        cwd: repoRoot || process.cwd(),
        env: { ...process.env },
      });
      if (res.error) {
        console.error(`ERROR: ${scriptLabel} not found at ${scriptPath}`);
        process.exit(1);
      }
      return res;
    };

    // Run scripts/check-redispatch-prompt.sh from __dirname (with env override)
    const checkScript = process.env.AUTOPILOT_CHECK_REDISPATCH_PROMPT_SCRIPT
      || path.join(__dirname, 'check-redispatch-prompt.sh');

    // Both linters scan controller-written lines only (controllerPath). The
    // verbatim reviewer finding text in the brief is not scanned: the controller
    // cannot edit it, so a leaky word in a reviewer slug must not fail finalize.
    const suppressionScript = path.join(__dirname, 'check-dispatch-suppression.sh');
    const controllerPath = path.join(gDir, `.hands-brief-controller-${process.pid}.txt`);
    let checkRes;
    let suppressionRes;
    try {
      writeFileSyncAtomic(controllerPath, controllerText);
      checkRes = runPromptCheck(checkScript, 'check-redispatch-prompt.sh', [controllerPath]);
      suppressionRes = spawnSync(suppressionScript, [controllerPath], {
        encoding: 'utf8',
        cwd: repoRoot || process.cwd(),
        env: { ...process.env },
      });
    } finally {
      try {
        if (fs.existsSync(controllerPath)) fs.unlinkSync(controllerPath);
      } catch (_e) {}
    }

    if (checkRes.status !== 0) {
      console.error(`ERROR: check-redispatch-prompt.sh failed for the controller-written lines of ${briefPath}: ${checkRes.stderr || checkRes.stdout}`);
      process.exit(1);
    }

    if (suppressionRes && suppressionRes.error) {
      console.error(`ERROR: check-dispatch-suppression.sh not found at ${suppressionScript}`);
      process.exit(1);
    }

    if (!suppressionRes || suppressionRes.status !== 0) {
      const detail = suppressionRes ? (suppressionRes.stderr || suppressionRes.stdout || '') : 'no result';
      const phrases = [];
      for (const line of String(detail).split('\n')) {
        const matched = /^\s+-\s+(.*\S)\s*$/.exec(line);
        if (matched) phrases.push(matched[1]);
      }
      const blocked = [];
      for (const field of controllerFields) {
        const haystack = field.text.toLowerCase();
        if (phrases.some((phrase) => haystack.includes(phrase.toLowerCase()))) {
          blocked.push(field.label);
        }
      }
      const fieldLabel = blocked.length > 0 ? blocked.join(', ') : 'controller-written text';
      const quoted = phrases.length > 0 ? phrases.map((phrase) => `"${phrase}"`).join(', ') : '"(unparsed)"';
      console.error(`ERROR: check-dispatch-suppression.sh failed for ${briefPath}: ${fieldLabel} blocked by suppression phrase ${quoted}; rewrite it as a neutral instruction or move quoted reviewer text out of controller notes. ${detail}`);
      process.exit(1);
    }
  }

  // Update target chain entry
  targetChainEntry.status = 'finalized';
  targetChainEntry.finalized_at = new Date().toISOString();
  targetChainEntry.disposition_schema = deriveReceiptState.DISPOSITION_SCHEMA;
  targetChainEntry.dispositions_path = snapshotRelPath;
  targetChainEntry.dispositions_sha256 = dispSha256;
  if (familyWarnings) targetChainEntry.capability_warnings = familyWarnings;
  if (sameFamilyException) targetChainEntry.same_family_exception = sameFamilyException;
  if (!targetChainEntry.findings_sha256 && fs.existsSync(findingsPath)) {
    targetChainEntry.findings_sha256 = crypto.createHash('sha256').update(fs.readFileSync(findingsPath)).digest('hex');
  }
  if (targetChainEntry.reviewed_seats === undefined && Array.isArray(targetChainEntry.seats)) {
    const revCount = targetChainEntry.seats.filter((s) => typeof s === 'string' || s.status === 'reviewed').length;
    targetChainEntry.reviewed_seats = revCount;
    targetChainEntry.total_seats = targetChainEntry.seats.length;
    targetChainEntry.reviewed_seats_count = revCount;
    targetChainEntry.total_seats_count = targetChainEntry.seats.length;
  }

  writeFileSyncAtomic(chainPath, JSON.stringify(chain, null, 2) + '\n');

  // Receipt
  let phaseBaseSha = '';
  const gen1Entry = chain.find((c) => c && c.generation === 1);
  if (gen1Entry && gen1Entry.base) {
    phaseBaseSha = gen1Entry.base;
  }

  const genSubstitutedSeats = Array.isArray(targetChainEntry.substituted_seats)
    ? targetChainEntry.substituted_seats
    : [];
  for (const sub of genSubstitutedSeats) {
    if (sub && typeof sub.notice === 'string' && sub.notice) {
      console.error(sub.notice);
    }
  }

  const receipt = {
    kind: 'review',
    phase,
    branch: branch || undefined,
    ...(chain.some((c) => c && c.packet) ? { packet: (() => { const p = chain.find((c) => c && c.packet).packet; return { set: p.set, id: p.id }; })() } : {}),
    phase_base_sha: phaseBaseSha,
    chain,
    verdict,
    open_findings: openFindings,
    ...(capDemotions.length ? {
      cap_demotions: capDemotions.map((d) => ({ id: d.id, severity: d.severity, class: d.klass, reason: d.reason })),
      cap_followup_draft: { path: `review-${phase}/${CAP_FOLLOWUP_DRAFT}`, sha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(reviewPhaseDir, CAP_FOLLOWUP_DRAFT))).digest('hex') },
      // Ticket 01M9SS60WJ + PM ruling 01MB00HT0CS4ETQY28QCA86QNG: the original task the follow-up was
      // recorded on, the follow-up ticket a no-parent run opened, or the recorded failure.
      ...(targetChainEntry.cap_followup_recorded_on ? { cap_followup_recorded_on: targetChainEntry.cap_followup_recorded_on } : {}),
      ...(targetChainEntry.cap_followup_ticket_id ? { cap_followup_ticket_id: targetChainEntry.cap_followup_ticket_id } : {}),
      ...(targetChainEntry.cap_followup_error ? { cap_followup_error: targetChainEntry.cap_followup_error } : {}),
    } : {}),
    ...(targetChainEntry.same_class_escalation ? { same_class_escalation: targetChainEntry.same_class_escalation } : {}),
    ...(unresolvedAllowed ? { unresolved_allowed: unresolvedAllowed } : {}),
    ...(genSubstitutedSeats.length ? {
      substituted_seats: genSubstitutedSeats,
      panel_report: genSubstitutedSeats.map((s) => s.notice),
    } : {}),
    resolved_from: resolvedFrom,
    ...(freshContext === 'off' ? { review_fresh_context: 'off' } : {}),
    written_at: new Date().toISOString(),
  };

  const receiptPath = path.join(ledgerDir, `receipt-${phase}.json`);
  writeFileSyncAtomic(receiptPath, JSON.stringify(receipt, null, 2) + '\n');

  // Opt-in archive copy. Absent or empty dir: resolve config only, then return.
  // Any failure is one stderr line. The summary and exit code stay as they were.
  try {
    const archiveLib = require('./lib/review-ledger-copy.js');
    const archiveCfg = archiveLib.resolveArchiveConfig();
    if (archiveCfg.dir) {
      if (fs.existsSync(archiveCfg.dir)) {
        fs.accessSync(archiveCfg.dir, fs.constants.W_OK);
      }
      archiveLib.copyLedger({
        ledgerDir,
        repoDir: repoRoot,
        phases: [phase],
      });
    }
  } catch (archiveErr) {
    console.error(`review-ledger-archive: ${archiveErr && archiveErr.message ? archiveErr.message : archiveErr}`);
  }

  // BL-0399: open_findings_count used to mix two states. A finding verified in THIS generation stays
  // open by design until a later generation resolves it (verified_pending_resolution); a finding of an
  // EARLIER generation that this one did not resolve is a true leftover. Split the count with the same
  // discriminator the BL-0384 unresolved check above uses (membership in this generation's
  // findings.json), and next to a nonzero pending count print how to mark them resolved (the entry
  // shape of the ERROR above / refinalize --add-resolutions).
  const verifiedPendingResolution = openFindings.filter((f) => f && findingsMap.has(f.id));
  const stillOpenFindings = openFindings.filter((f) => f && !findingsMap.has(f.id));
  const summary = {
    phase,
    generation,
    verdict,
    open_findings_count: stillOpenFindings.length,
    verified_pending_resolution_count: verifiedPendingResolution.length,
    ...(genSubstitutedSeats.length ? {
      substituted_seats: genSubstitutedSeats,
      panel_report: genSubstitutedSeats.map((s) => s.notice),
    } : {}),
  };
  console.log(JSON.stringify(summary, null, 2));
  if (verifiedPendingResolution.length > 0) {
    console.error(`verified_pending_resolution_count: ${verifiedPendingResolution.length} finding(s) verified in generation ${generation} stay open by design until a later generation resolves them: add a { "id": "<finding id>", "rationale": "..." } entry to the "resolutions" array in the next generation's dispositions file, or run refinalize --add-resolutions <file> to close them after finalize.`);
  }
  try {
    const receiptSha = crypto.createHash('sha256').update(JSON.stringify(receipt)).digest('hex');
    require('./lib/stage-event').emitStage({
      taskId: typeof flags['fleet-task'] === 'string' ? flags['fleet-task'] : '',
      stage: `review/gen${generation}`,
      sha: receiptSha,
      detail: verdict,
      repoRoot,
    });
  } catch (error) {
    console.error(`stage-event: ${error.message}`);
  }
  process.exit(0);
}

// BL-0384 (b): independent verification of a resolutions addendum (ADR-0001: the claim is re-derived from
// the chain and git, never trusted). Returns an error string, or '' when every item holds. Pure apart from
// read-only git calls. The checker repeats these checks on its own (check-phase-review-receipt.js).
function verifyAddendumItems(items, ctx) {
  const { chain, findingsByGeneration, dispositionsByGeneration, baseDerived, repoRoot } = ctx;
  const git = (args) => spawnSync('git', args, { cwd: repoRoot || process.cwd(), encoding: 'utf8' });
  const seen = new Set();
  const dispOf = (g) => {
    const d = dispositionsByGeneration.get(g);
    return d && Array.isArray(d.findings) ? d.findings : [];
  };
  for (const it of items) {
    for (const k of ['id', 'rationale', 'fix_sha', 'reviewed_head']) {
      if (typeof it[k] !== 'string' || it[k].trim().length === 0) return `resolution entry needs a non-empty string '${k}'`;
    }
    if (it.fix_sha.startsWith('-') || it.reviewed_head.startsWith('-')) return `resolution '${it.id}': fix_sha/reviewed_head must be commit ids`;
    if (seen.has(it.id)) return `resolution '${it.id}' appears twice in the addendum`;
    seen.add(it.id);
    if (!baseDerived.open_findings.some((f) => f && f.id === it.id)) {
      return `resolution '${it.id}' names no open verified finding of the chain`;
    }
    const headEntry = chain.find((c) => c && c.status === 'finalized' && c.head === it.reviewed_head);
    if (!headEntry) return `resolution '${it.id}': reviewed_head ${it.reviewed_head} is not the head of a finalized generation`;
    let findingGen = 0;
    for (const e of chain) {
      if (!e || e.status !== 'finalized') continue;
      const fl = findingsByGeneration.get(e.generation) || [];
      const verified = fl.some((f) => f && f.id === it.id) && dispOf(e.generation).some((d) => d && d.id === it.id && d.disposition === 'verified');
      if (verified) findingGen = e.generation;
    }
    const findingEntry = chain.find((c) => c && c.generation === findingGen);
    if (!findingEntry || !findingEntry.head) return `resolution '${it.id}': cannot locate the generation that raised the finding`;
    const fix = git(['rev-parse', '--verify', '--quiet', `${it.fix_sha}^{commit}`]);
    if (fix.status !== 0 || !fix.stdout.trim()) return `resolution '${it.id}': fix_sha ${it.fix_sha} is not a commit in this repository`;
    const fixSha = fix.stdout.trim();
    if (git(['merge-base', '--is-ancestor', '--end-of-options', fixSha, it.reviewed_head]).status !== 0) {
      return `resolution '${it.id}': fix_sha ${fixSha} is not an ancestor of reviewed_head ${it.reviewed_head}`;
    }
    // Lower bound = the raising generation's HEAD (the code the reviewers flagged), not its base: a commit
    // inside that generation's own range is not a fix made after the finding. The head bound implies the base
    // bound (the head descends from the base), and together with the ancestor rule above it makes reviewed_head
    // a strictly later finalized head than the raising one.
    if (fixSha === findingEntry.head || git(['merge-base', '--is-ancestor', '--end-of-options', findingEntry.head, fixSha]).status !== 0) {
      return `resolution '${it.id}': fix_sha ${fixSha} is not a strict descendant of the head ${findingEntry.head} of generation ${findingGen}, the code the finding was raised on`;
    }
    it.fix_sha = fixSha;
  }
  return '';
}

function addendumRelPath(phase) {
  return `review-${phase}/resolutions-addendum.json`;
}

// refinalize (BL-0092): repair path for a chain whose closed_findings stamps were written by an older
// derive (e.g. pre-v2.36.3 attributing a closure to an aborted generation). Pure re-derivation: every
// finalized generation's findings.json / dispositions.json must still hash to the sha256 its chain
// entry recorded, otherwise it refuses and writes nothing. No new claim is accepted — the stamps,
// verdict and open_findings are recomputed from the same on-disk evidence, the other receipt fields
// are carried over unchanged.
async function handleRefinalize(flags) {
  const ledgerDir = resolveLedgerDir(flags);
  const phase = flags.phase;
  const generation = parseInt(flags.generation, 10);
  if (!ledgerDir || !phase || isNaN(generation) || generation < 1) {
    console.error('ERROR: --phase <id> and --generation <n> are required for refinalize');
    process.exit(2);
  }
  const reviewPhaseDir = path.join(ledgerDir, `review-${phase}`);
  const chainPath = path.join(reviewPhaseDir, 'chain.json');
  const receiptPath = path.join(ledgerDir, `receipt-${phase}.json`);
  if (!fs.existsSync(chainPath) || !fs.existsSync(receiptPath)) {
    console.error(`ERROR: refinalize needs both ${chainPath} and ${receiptPath}`);
    process.exit(1);
  }
  acquireChainLock(chainPath);
  let chain;
  let receipt;
  try {
    chain = JSON.parse(fs.readFileSync(chainPath, 'utf8'));
    receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  } catch (e) {
    console.error(`ERROR: Failed to parse chain or receipt: ${e.message}`);
    process.exit(1);
  }
  if (!Array.isArray(chain) || chain.length === 0) {
    console.error('ERROR: Malformed chain.json: expected a non-empty array');
    process.exit(1);
  }
  const last = chain[chain.length - 1];
  if (!last || last.generation !== generation || last.status !== 'finalized') {
    console.error(`ERROR: --generation must be the last chain entry and finalized (last is generation ${last && last.generation}, status '${last && last.status}')`);
    process.exit(1);
  }
  const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
  const findingsByGeneration = new Map();
  const dispositionsByGeneration = new Map();
  for (const entry of chain) {
    if (entry.status !== 'finalized') continue;
    const g = entry.generation;
    if (!entry.findings_sha256 || !entry.dispositions_sha256 || !entry.dispositions_path) {
      console.error(`ERROR: Generation ${g} has no recorded findings/dispositions sha256 to verify against; refinalize cannot vouch for it`);
      process.exit(1);
    }
    const fPath = path.join(reviewPhaseDir, `g${g}`, 'findings.json');
    const dPath = path.isAbsolute(entry.dispositions_path) ? entry.dispositions_path : path.join(ledgerDir, entry.dispositions_path);
    let fBytes;
    let dBytes;
    try {
      fBytes = fs.readFileSync(fPath);
      dBytes = fs.readFileSync(dPath);
    } catch (e) {
      console.error(`ERROR: Cannot read evidence of generation ${g}: ${e.message}`);
      process.exit(1);
    }
    if (sha(fBytes) !== entry.findings_sha256) {
      console.error(`ERROR: findings.json of generation ${g} no longer matches its recorded sha256; refusing to refinalize`);
      process.exit(1);
    }
    if (sha(dBytes) !== entry.dispositions_sha256) {
      console.error(`ERROR: dispositions.json of generation ${g} no longer matches its recorded sha256; refusing to refinalize`);
      process.exit(1);
    }
    let fData;
    let dData;
    try {
      fData = JSON.parse(fBytes.toString('utf8'));
      dData = JSON.parse(dBytes.toString('utf8'));
    } catch (e) {
      console.error(`ERROR: Cannot parse evidence of generation ${g}: ${e.message}`);
      process.exit(1);
    }
    findingsByGeneration.set(g, Array.isArray(fData.findings) ? fData.findings : []);
    dispositionsByGeneration.set(g, {
      findings: Array.isArray(dData.findings) ? dData.findings : [],
      resolutions: Array.isArray(dData.resolutions) ? dData.resolutions : [],
    });
  }
  const baseDerived = deriveReceiptState(chain, findingsByGeneration, dispositionsByGeneration);
  if (baseDerived.unmatched_resolutions.length > 0) {
    const u = baseDerived.unmatched_resolutions[0];
    console.error(`ERROR: Resolution '${u.id}' (generation ${u.generation}) names no open verified finding of an earlier generation`);
    process.exit(1);
  }
  // BL-0384 (b): resolutions addendum. An addendum the receipt already carries is re-verified (sha pin,
  // then the same checks as a new one) and stays applied; --add-resolutions adds entries. Every check
  // runs before the first write, so a refusal leaves the ledger untouched.
  let addendumItems = [];
  let addendumWrite = null;
  const addendumPath = path.join(ledgerDir, addendumRelPath(phase));
  if (receipt.resolutions_addendum !== undefined) {
    const ra = receipt.resolutions_addendum;
    if (!ra || ra.path !== addendumRelPath(phase) || typeof ra.sha256 !== 'string') {
      console.error('ERROR: receipt.resolutions_addendum is malformed (needs the phase addendum path and a sha256)');
      process.exit(1);
    }
    let bytes;
    try { bytes = fs.readFileSync(addendumPath); } catch (e) {
      console.error(`ERROR: Cannot read ${addendumPath}: ${e.message}`);
      process.exit(1);
    }
    if (sha(bytes) !== ra.sha256) {
      console.error(`ERROR: ${addendumPath} no longer matches receipt.resolutions_addendum.sha256; refusing to refinalize`);
      process.exit(1);
    }
    try { addendumItems = JSON.parse(bytes.toString('utf8')); } catch (e) {
      console.error(`ERROR: Cannot parse ${addendumPath}: ${e.message}`);
      process.exit(1);
    }
    if (!Array.isArray(addendumItems) || addendumItems.length === 0) {
      console.error(`ERROR: ${addendumPath} must hold a non-empty JSON array; nothing was written`);
      process.exit(1);
    }
  }
  if (flags['add-resolutions'] !== undefined) {
    if (typeof flags['add-resolutions'] !== 'string') {
      console.error('ERROR: --add-resolutions needs a file path');
      process.exit(2);
    }
    let added;
    try { added = JSON.parse(fs.readFileSync(path.resolve(flags['add-resolutions']), 'utf8')); } catch (e) {
      console.error(`ERROR: Cannot read --add-resolutions file: ${e.message}`);
      process.exit(1);
    }
    if (!Array.isArray(added) || added.length === 0 || added.some((r) => !r || typeof r !== 'object' || Array.isArray(r))) {
      console.error('ERROR: --add-resolutions file must be a non-empty JSON array of { id, rationale, fix_sha, reviewed_head }');
      process.exit(1);
    }
    addendumItems = addendumItems.concat(added.map((r) => ({ id: r.id, rationale: r.rationale, fix_sha: r.fix_sha, reviewed_head: r.reviewed_head })));
    addendumWrite = true;
  }
  let derived = baseDerived;
  if (addendumItems.length > 0) {
    const repoRoot = flags['repo-root'] ? path.resolve(flags['repo-root']) : '';
    if (!repoRoot) {
      console.error('ERROR: --repo-root <path> is required to verify a resolutions addendum against git');
      process.exit(2);
    }
    const bad = verifyAddendumItems(addendumItems, { chain, findingsByGeneration, dispositionsByGeneration, baseDerived, repoRoot });
    if (bad) {
      console.error(`ERROR: ${bad}; nothing was written`);
      process.exit(1);
    }
    derived = deriveReceiptState(chain, findingsByGeneration, dispositionsByGeneration, addendumItems);
    if (derived.unmatched_resolutions.length > 0) {
      const u = derived.unmatched_resolutions[0];
      console.error(`ERROR: Resolution '${u.id}' names no open verified finding at its reviewed_head; nothing was written`);
      process.exit(1);
    }
  }
  if (addendumWrite) {
    const addBytes = JSON.stringify(addendumItems, null, 2) + '\n';
    fs.mkdirSync(reviewPhaseDir, { recursive: true });
    writeFileSyncAtomic(addendumPath, addBytes);
    receipt.resolutions_addendum = { path: addendumRelPath(phase), sha256: sha(Buffer.from(addBytes, 'utf8')) };
  }
  // Cross-family rule, same as finalize: the recorded exception (never a flag here) is the only way past it.
  let refVerdict = derived.verdict;
  if (refVerdict === 'SHIP-AS-IS') {
    const reviewedIds = new Set((last.seats || []).filter((s) => s && typeof s === 'object' && s.status === 'reviewed').map((s) => s.id));
    const fam = familyGate.evaluate(chain, last, reviewedIds);
    if (!fam.ok) {
      console.error(`ERROR: ${fam.error}; nothing was written`);
      process.exit(1);
    }
    if (!fam.cross_family) {
      last.capability_warnings = [familyGate.warningFor(fam)];
      if (!familyGate.validRecordedException(last.same_family_exception)) refVerdict = 'FIX-THEN-SHIP';
    } else {
      delete last.capability_warnings;
    }
  }
  writeFileSyncAtomic(chainPath, JSON.stringify(chain, null, 2) + '\n');
  receipt.chain = chain;
  receipt.verdict = refVerdict;
  receipt.open_findings = derived.open_findings;
  // unresolved_allowed is derived output too: re-derive its id set from the new open set (an addendum may have closed some).
  if (receipt.unresolved_allowed !== undefined) {
    const lastIds = new Set((findingsByGeneration.get(generation) || []).filter((f) => f && f.id).map((f) => f.id));
    const ids = derived.open_findings.filter((f) => f && !lastIds.has(f.id)).map((f) => f.id);
    if (ids.length > 0) receipt.unresolved_allowed = { ...receipt.unresolved_allowed, ids };
    else delete receipt.unresolved_allowed;
  }
  if (refVerdict === 'SHIP-AS-IS') {
    const lastIdsWarn = new Set((findingsByGeneration.get(generation) || []).filter((f) => f && f.id).map((f) => f.id));
    const earlierOpen = derived.open_findings.filter((f) => f && !lastIdsWarn.has(f.id)).map((f) => f.id);
    const recordedIds = new Set(Array.isArray(receipt.unresolved_allowed && receipt.unresolved_allowed.ids) ? receipt.unresolved_allowed.ids : []);
    const unrecorded = earlierOpen.filter((id) => !recordedIds.has(id));
    if (unrecorded.length > 0) {
      console.error(`WARNING: verdict is SHIP-AS-IS but ${unrecorded.length} verified finding(s) from earlier generations stay open with no resolution: ${unrecorded.map((id) => String(id).slice(0, 8)).join(', ')}`);
    }
  }
  // A top-level closed_findings (older writers) is derived output too; leaving it would keep a stale value the checker compares.
  if (receipt.closed_findings !== undefined) receipt.closed_findings = derived.closed_findings;
  receipt.written_at = new Date().toISOString();
  writeFileSyncAtomic(receiptPath, JSON.stringify(receipt, null, 2) + '\n');
  console.log(JSON.stringify({ phase, generation, verdict: refVerdict, open_findings_count: derived.open_findings.length, refinalized: true }, null, 2));
  process.exit(0);
}

async function handleOptOut(flags) {
  const repoRoot = flags['repo-root'] ? path.resolve(flags['repo-root']) : '';
  const ledgerDir = resolveLedgerDir(flags);
  const phase = flags.phase;
  const knob = flags.knob;

  if (!ledgerDir || !phase || !knob) {
    console.error('ERROR: --phase <id> and --knob <knob> are required for opt-out');
    process.exit(2);
  }

  if (knob !== 'plan_review' && knob !== 'hetero_review') {
    console.error(`ERROR: Invalid --knob '${knob}' (must be plan_review or hetero_review)`);
    process.exit(2);
  }

  const configRelPath = path.join('.claude', 'review-loop-config.md');
  const configPath = repoRoot ? path.join(repoRoot, configRelPath) : configRelPath;

  if (!fs.existsSync(configPath)) {
    console.error(`ERROR: Config source file does not exist at ${configPath}`);
    process.exit(1);
  }

  let configuredValue = 'absent';
  let configBytes;

  try {
    configBytes = fs.readFileSync(configPath);
    const text = configBytes.toString('utf8');
    const lines = text.split(/\r?\n/);
    const regex = new RegExp(`(?:^|[-\\s#*>])${knob}(?:[\\s:=]+)(off|on|auto)\\b`, 'i');
    for (const line of lines) {
      const m = line.match(regex);
      if (m) {
        configuredValue = m[1].toLowerCase();
        break;
      }
    }
  } catch (e) {
    console.error(`ERROR: Failed to read config source file at ${configPath}: ${e.message}`);
    process.exit(1);
  }

  const sha256 = crypto.createHash('sha256').update(configBytes).digest('hex');
  const configSource = {
    path: configPath,
    sha256,
  };

  const resolverPath = getResolverPath(repoRoot);
  let resolvedFrom = resolveField(resolverPath, repoRoot, `${knob}_resolved_from`);
  if (!resolvedFrom) {
    resolvedFrom = 'unknown';
  }

  const receipt = {
    kind: 'opt-out',
    phase,
    knob,
    configured_value: configuredValue,
    config_source: configSource,
    resolved_from: resolvedFrom,
    written_at: new Date().toISOString(),
  };

  const receiptPath = path.join(ledgerDir, `receipt-${phase}.json`);
  writeFileSyncAtomic(receiptPath, JSON.stringify(receipt, null, 2) + '\n');

  const summary = {
    phase,
    knob,
    configured_value: configuredValue,
  };
  console.log(JSON.stringify(summary, null, 2));
  process.exit(0);
}

function loadJsonFile(filePath, label) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (e) {
    console.error(`ERROR: cannot read ${label}: ${e.message}`);
    process.exit(1);
  }
}

// fix-round: the implementer redispatch step. Review JSON and the fix report are
// files (a real engine is never invoked). A missing class_scan is returned, not merged.
function handleFixRound(flags) {
  const ledgerDir = resolveLedgerDir(flags);
  const phase = flags.phase;
  const generation = Number(flags.generation);
  const reviewPath = flags.review ? path.resolve(flags.review) : '';
  const reportPath = flags.report ? path.resolve(flags.report) : '';
  if (!ledgerDir || !phase || !generation || !reviewPath || !reportPath) {
    console.error('ERROR: fix-round needs --phase, --generation, --review, and --report');
    process.exit(2);
  }
  const review = loadJsonFile(reviewPath, 'review JSON');
  const checked = findingClass.validateReview(review);
  if (!checked.ok) {
    console.error(`ERROR: ${checked.reason}`);
    process.exit(1);
  }
  const report = loadJsonFile(reportPath, 'fix report');
  const classes = findingClass.classesOf(checked);
  const missing = findingClass.missingClassScan(report, classes);
  const reviewPhaseDir = path.join(ledgerDir, `review-${phase}`);
  const gDir = path.join(reviewPhaseDir, `g${generation}`);
  fs.mkdirSync(gDir, { recursive: true });
  const implementer = typeof flags['implementer-engine'] === 'string' ? flags['implementer-engine'] : '';
  const ladder = typeof flags.ladder === 'string' ? flags.ladder : '';
  if (missing) {
    const state = {
      status: 'rejected',
      merged: false,
      missing_class: missing,
      reason: `missing class_scan for ${missing}`,
    };
    writeFileSyncAtomic(path.join(reviewPhaseDir, 'class-gate.json'), `${JSON.stringify(state, null, 2)}\n`);
    console.error(`rejected: missing class_scan for ${missing}`);
    process.exit(1);
  }
  let previous = { findings: [] };
  if (flags.prev) {
    previous = loadJsonFile(path.resolve(flags.prev), 'previous review');
  } else if (generation >= 2) {
    const prevPath = path.join(reviewPhaseDir, `g${generation - 1}`, 'findings.json');
    if (fs.existsSync(prevPath)) previous = loadJsonFile(prevPath, 'previous findings');
  }
  const repeated = generation >= 2 ? findingClass.repeatedClass(previous, checked) : null;
  const to = repeated ? findingClass.escalateTarget(implementer, ladder) : implementer;
  const state = {
    status: repeated ? 'escalated' : 'accepted',
    merged: !repeated,
    generation,
    ...(repeated ? {
      reason: `same_class_repeat:${repeated}`,
      from: implementer,
      to,
    } : {}),
  };
  writeFileSyncAtomic(path.join(reviewPhaseDir, 'class-gate.json'), `${JSON.stringify(state, null, 2)}\n`);
  const briefLines = [
    `Engine: ${repeated ? to : (implementer || 'lane-seat')}`,
  ];
  for (const finding of checked.findings) {
    briefLines.push(`Class ${finding.class} sites ${finding.class_sites.join(' ')}.`);
  }
  briefLines.push(`Return a class_scan table for ${classes.join(' ')}: every site found (path:line) and the test that covers it.`);
  writeFileSyncAtomic(path.join(gDir, 'hands-brief.md'), `${briefLines.join('\n')}\n`);
  if (repeated) {
    console.error(`WARN: same_class_repeat:${repeated}: previous round incomplete; escalating from ${implementer} to ${to}`);
  }
  console.log(JSON.stringify(state));
  process.exit(0);
}

// ---- recheck: generation-cap repair recheck (PM ruling; shared logic in lib/repair-recheck.js) ----
const RECHECK_HUNK_MARGIN = 10;
const RECHECK_ITEM_CHARS = 6000;

function findingSites(finding) {
  const text = [finding.text, ...(Array.isArray(finding.class_sites) ? finding.class_sites : [])].join('\n');
  const sites = [];
  for (const m of text.matchAll(/([A-Za-z0-9_./-]+\.[A-Za-z0-9]+):(\d+)/g)) sites.push({ file: m[1], line: Number(m[2]) });
  return sites;
}

function diffHunksNear(repoRoot, fromRev, toRev, site) {
  const res = spawnSync('git', ['diff', '-U3', `${fromRev}..${toRev}`, '--', site.file], { encoding: 'utf8', cwd: repoRoot, maxBuffer: 64 * 1024 * 1024 });
  if (res.status !== 0 || !res.stdout) return '';
  const header = [];
  const hunks = [];
  let current = null;
  for (const line of res.stdout.split('\n')) {
    const h = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (h) {
      current = { oldStart: Number(h[1]), oldLen: h[2] === undefined ? 1 : Number(h[2]), newStart: Number(h[3]), newLen: h[4] === undefined ? 1 : Number(h[4]), lines: [line] };
      hunks.push(current);
    } else if (current) current.lines.push(line);
    else header.push(line);
  }
  const near = (start, len) => site.line >= start - RECHECK_HUNK_MARGIN && site.line <= start + Math.max(len, 1) + RECHECK_HUNK_MARGIN;
  const picked = hunks.filter((hk) => near(hk.oldStart, hk.oldLen) || near(hk.newStart, hk.newLen));
  if (picked.length === 0) return '';
  return `${header.join('\n')}\n${picked.map((hk) => hk.lines.join('\n')).join('\n')}`;
}

function loadRecheckAddendum(ledgerDir, phase) {
  const receiptPath = path.join(ledgerDir, `receipt-${phase}.json`);
  if (!fs.existsSync(receiptPath)) return [];
  let receipt;
  try {
    receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  } catch (e) {
    console.error(`ERROR: cannot read receipt-${phase}.json: ${e.message}`);
    process.exit(1);
  }
  if (!receipt || receipt.resolutions_addendum === undefined) return [];
  const ra = receipt.resolutions_addendum;
  const expectRel = addendumRelPath(phase);
  if (!ra || typeof ra !== 'object' || ra.path !== expectRel || typeof ra.sha256 !== 'string') {
    console.error(`ERROR: receipt.resolutions_addendum is malformed (expected path '${expectRel}' and sha256)`);
    process.exit(1);
  }
  const addPath = path.join(ledgerDir, expectRel);
  let bytes;
  try {
    bytes = fs.readFileSync(addPath);
  } catch (e) {
    console.error(`ERROR: cannot read ${addPath}: ${e.message}`);
    process.exit(1);
  }
  const actualSha = crypto.createHash('sha256').update(bytes).digest('hex');
  if (actualSha !== ra.sha256) {
    console.error(`ERROR: ${addPath} no longer matches receipt.resolutions_addendum.sha256`);
    process.exit(1);
  }
  let items;
  try {
    items = JSON.parse(bytes.toString('utf8'));
  } catch (e) {
    console.error(`ERROR: cannot parse ${addPath}: ${e.message}`);
    process.exit(1);
  }
  if (!Array.isArray(items)) {
    console.error(`ERROR: ${addPath} must hold a JSON array`);
    process.exit(1);
  }
  return items.filter((r) => r && typeof r.id === 'string' && typeof r.reviewed_head === 'string');
}

// Walk non-aborted generations 1..generation using the same closure and superseding rules as
// scripts/lib/review-chain-derive.js (explicit dispositions `resolutions` + pinned
// resolutions-addendum.json; later re-occurrence of the same id supersedes the earlier one).
// Returns [{ finding: { ...f, from_generation }, from_generation, head }].
// depth0-R (PM ruling 01M9SS39Q6 item 3): for a finding COLLECTED AT THE CAP, a blocker the ruling
// auto-demotes (a coverage class, or an admission-stamped note) is NOT a recheck blocker — it does
// not hold the merge and is not sent to the repair seat. The scope is per-finding generation, the
// same boundary finalize uses (it demotes only the generation being finalized): a pre-cap
// generation's blocker was never demoted and still holds the merge. The same capDemoteDecision the
// finalize cap judgment uses decides, so the two paths never disagree on which blockers survive. A
// reachable product defect still blocks.
function collectRecheckBlockers(chain, generation, ledgerDir, reviewPhaseDir, phase) {
  const entries = (Array.isArray(chain) ? chain : [])
    .filter((c) => c && Number.isInteger(c.generation) && c.generation >= 1 && c.generation <= generation && c.status !== 'aborted')
    .sort((a, b) => a.generation - b.generation);
  const addenda = loadRecheckAddendum(ledgerDir, phase);
  const active = new Map();

  for (const c of entries) {
    const g = c.generation;
    const gDir = path.join(reviewPhaseDir, `g${g}`);
    let genFindings;
    try {
      const fData = JSON.parse(fs.readFileSync(path.join(gDir, 'findings.json'), 'utf8'));
      if (!fData || typeof fData !== 'object' || Array.isArray(fData) || !Array.isArray(fData.findings)) {
        console.error(`ERROR: g${g}/findings.json must be a JSON object holding a findings array`);
        process.exit(1);
      }
      genFindings = fData.findings;
    } catch (e) {
      console.error(`ERROR: cannot read g${g}/findings.json: ${e.message}`);
      process.exit(1);
    }

    const dispPath = (typeof c.dispositions_path === 'string' && c.dispositions_path)
      ? (path.isAbsolute(c.dispositions_path) ? c.dispositions_path : path.join(ledgerDir, c.dispositions_path))
      : path.join(gDir, 'dispositions.json');

    let dispData = null;
    if (g === generation) {
      try {
        const parsed = JSON.parse(fs.readFileSync(dispPath, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          dispData = parsed;
        }
      } catch (_e) {
        /* requested generation dispositions missing, unreadable, or unparsable: every Critical/Major is a candidate */
        dispData = null;
      }
    } else if (c.status === 'finalized') {
      try {
        dispData = JSON.parse(fs.readFileSync(dispPath, 'utf8'));
      } catch (e) {
        console.error(`ERROR: cannot read dispositions of finalized generation ${g} at ${dispPath}: ${e.message}`);
        process.exit(1);
      }
    } else if (fs.existsSync(dispPath)) {
      try {
        dispData = JSON.parse(fs.readFileSync(dispPath, 'utf8'));
      } catch (e) {
        console.error(`ERROR: cannot parse dispositions of generation ${g} at ${dispPath}: ${e.message}`);
        process.exit(1);
      }
    }

    const currentFindingIds = new Set(genFindings.map((f) => f && f.id).filter(Boolean));
    const genResolutions = (dispData && Array.isArray(dispData.resolutions)) ? dispData.resolutions : [];
    const addForGen = c.status === 'finalized'
      ? addenda.filter((a) => a.reviewed_head === c.head)
      : [];
    for (const r of genResolutions.concat(addForGen)) {
      if (!r || typeof r.id !== 'string') continue;
      if (active.has(r.id) && !currentFindingIds.has(r.id)) {
        active.delete(r.id);
      }
    }

    const dispFindings = (dispData && Array.isArray(dispData.findings)) ? dispData.findings : [];
    const dispMap = new Map();
    for (const d of dispFindings) {
      if (d && typeof d.id === 'string') dispMap.set(d.id, d);
    }

    for (const f of genFindings) {
      if (!f || typeof f.id !== 'string') continue;
      const isBlockingSeverity = f.severity === 'Critical' || f.severity === 'Major';
      // depth0-R: for a finding collected AT THE CAP (g >= CODE_CAP — the same per-generation
      // boundary finalize's cap judgment uses; a pre-cap generation's blocker was never demoted and
      // still holds the merge), an auto-demotable blocker is not a recheck blocker at all — the
      // ruling demotes it to a note and the merge is not held for it, so asking a repair seat to
      // fix it is the same hold by another route. A reachable product defect keeps its blocking
      // severity and stays a candidate. capDemoteDecision returns { demoted: false } for anything
      // it cannot rule on, so an undecidable finding stays a candidate (fail closed). The delete
      // before the continue carries the superseding rule: a later occurrence capDemoteDecision
      // marks demoted supersedes an earlier verified occurrence of the same id, so the repair seat
      // is not asked for an id the ruling already demoted.
      if (g >= repairRecheck.CODE_CAP && capDemoteDecision(f).demoted) {
        active.delete(f.id);
        continue;
      }
      if (dispData === null) {
        // Requested generation has no readable dispositions: every Critical/Major is a candidate.
        if (g === generation) {
          active.delete(f.id);
          if (isBlockingSeverity) {
            active.set(f.id, { finding: { ...f, from_generation: g }, from_generation: g, head: c.head });
          }
        }
        continue;
      }
      const disp = dispMap.get(f.id);
      const disposition = disp ? disp.disposition : undefined;
      active.delete(f.id);
      if (disposition === 'verified' && isBlockingSeverity) {
        active.set(f.id, { finding: { ...f, from_generation: g }, from_generation: g, head: c.head });
      }
    }
  }

  return Array.from(active.values());
}

async function handleRecheck(flags) {
  const generation = parseInt(flags.generation, 10);
  const phase = flags.phase;
  if (!phase || !Number.isInteger(generation) || generation < 1) {
    console.error('ERROR: recheck needs --phase <id> and --generation <n>');
    process.exit(2);
  }
  const repoRoot = flags['repo-root'] ? path.resolve(flags['repo-root']) : process.cwd();
  const ledgerDir = resolveLedgerDir(flags);
  const reviewPhaseDir = path.join(ledgerDir, `review-${phase}`);
  let chain;
  try {
    chain = JSON.parse(fs.readFileSync(path.join(reviewPhaseDir, 'chain.json'), 'utf8'));
  } catch (e) {
    console.error(`ERROR: cannot read chain.json under ${reviewPhaseDir}: ${e.message}`);
    process.exit(1);
  }
  const entry = Array.isArray(chain) ? chain.find((c) => c && c.generation === generation) : null;
  if (!entry || !entry.head || entry.status === 'aborted') {
    console.error(`ERROR: generation ${generation} has no collected (non-aborted) chain entry`);
    process.exit(1);
  }
  const blockerEntries = collectRecheckBlockers(chain, generation, ledgerDir, reviewPhaseDir, phase);
  if (blockerEntries.length === 0) {
    console.error(`ERROR: no unresolved Critical or Major finding across generations 1..${generation}; nothing to recheck`);
    process.exit(1);
  }
  let repairedHead;
  try {
    repairedHead = runGitRevParse(flags['repaired-head'] || flags.branch || 'HEAD', repoRoot);
  } catch (e) {
    console.error(`ERROR: cannot resolve the repaired head: ${e.message}`);
    process.exit(1);
  }
  if (repairedHead === entry.head) {
    console.error('ERROR: repaired_head_unchanged: the repaired head equals the reviewed head; nothing was repaired');
    process.exit(3);
  }
  const resolvedEntries = blockerEntries.map((b) => {
    const fromHead = b.head || entry.head;
    const fixRange = `${fromHead}..${repairedHead}`;
    return {
      ...b,
      from_head: fromHead,
      fix_range: fixRange,
      finding: {
        ...b.finding,
        from_head: fromHead,
        fix_range: fixRange,
      },
    };
  });
  const blockersRaw = resolvedEntries.map((b) => b.finding);
  const items = resolvedEntries.map(({ finding: f, from_generation: fromGen, from_head: fromHead, fix_range: fixRange }) => {
    const hunks = findingSites(f).map((site) => diffHunksNear(repoRoot, fromHead, repairedHead, site)).filter(Boolean);
    const repaired = hunks.length ? hunks.join('\n') : '';
    return {
      id: f.id,
      from_generation: fromGen,
      from_head: fromHead,
      fix_range: fixRange,
      original: String(f.text || '').slice(0, RECHECK_ITEM_CHARS),
      repair: '',
      repaired: repaired.slice(0, RECHECK_ITEM_CHARS),
    };
  });

  const seats = resolveSeats(typeof flags.seats === 'string' ? flags.seats : '', repoRoot);
  const implementerEngines = familyGate.recordedImplementerEngines(chain);
  const implementerFamilies = [...new Set(implementerEngines.flatMap((e) => familyGate.familiesOfImplementer(e).families))].filter((f) => f && f !== 'unknown');
  const familyOf = (seat) => seat.family || familyOfEngine(seat.engine);

  const recheckDir = path.join(reviewPhaseDir, `recheck-g${generation}`);
  fs.mkdirSync(recheckDir, { recursive: true });
  const timeout = flags.timeout || '20m';
  const nonce = crypto.randomBytes(12).toString('hex');
  const seatAnswers = {};  // seat id -> last accepted answer text; becomes recheck.seat.artifact
  const ask = async (seat, prompt) => {
    const specFile = path.join(recheckDir, `question-${seat.id}.md`);
    writeFileSyncAtomic(specFile, `${prompt}\n`);
    writeFileSyncAtomic(path.join(recheckDir, 'diff.txt'), `${items.map((i) => i.repaired).join('\n')}\n`);
    const res = await runSeatDispatch(seat, repoRoot, recheckDir, specFile, timeout, implementerFamilies.join(','), true);
    const raw = res.rawOutput && typeof res.rawOutput === 'object' ? res.rawOutput : {};
    const ok = res.status === 'reviewed' && typeof raw.answer === 'string';
    if (ok) seatAnswers[seat.id] = raw.answer;
    return {
      ok,
      text: ok ? raw.answer : '',
      usage: res.usage,
      duration_ms: res.duration_ms,
      error: ok ? '' : (raw.error || raw.reject_reason || res.stderr || 'no verdict'),
    };
  };
  require('./dispatch-plan-review').assertNoFinalGenerationLanguage(repairRecheck.recheckControllerText('code'));
  const missingEvidence = items.filter((item) => !item.repaired).map((item) => ({ id: item.id, status: 'not_fixed', reason: 'no_repair_hunk' }));
  const evidencedItems = items.filter((item) => item.repaired);
  const run = evidencedItems.length === 0
    ? {
      status: 'failed', blocker_count: items.length, seat: null, excluded_seats: [], attempts: [],
      results: missingEvidence, not_fixed_ids: missingEvidence.map((item) => item.id),
      error: null, usage: null, duration_ms: 0,
    }
    : await repairRecheck.runRecheck({
      kind: 'code', blockers: evidencedItems, seats, implementerFamilies, familyOf, ask, nonce,
    });
  if (missingEvidence.length && evidencedItems.length) {
    run.blocker_count = items.length;
    run.results = [...run.results, ...missingEvidence];
    run.not_fixed_ids = [...run.not_fixed_ids, ...missingEvidence.map((item) => item.id)];
    if (run.status === 'passed') run.status = 'failed';
  }
  const metaById = new Map(resolvedEntries.map((b) => [b.finding.id, {
    from_generation: b.from_generation,
    from_head: b.from_head,
    fix_range: b.fix_range,
  }]));
  run.results = (Array.isArray(run.results) ? run.results : []).map((r) => {
    const meta = metaById.get(r.id) || {};
    return {
      ...r,
      from_generation: meta.from_generation,
      from_head: meta.from_head,
      fix_range: meta.fix_range,
    };
  });
  const passed = run.status === 'passed';
  const listed = run.status === 'failed' ? blockersRaw.filter((f) => run.not_fixed_ids.includes(f.id)) : blockersRaw;
  const recheckBlockOut = repairRecheck.recheckBlock(run);
  if (passed && recheckBlockOut.seat && typeof seatAnswers[recheckBlockOut.seat.id] === 'string') {
    const ansRel = path.join(`recheck-g${generation}`, `answer-${recheckBlockOut.seat.id}.txt`);
    writeFileSyncAtomic(path.join(reviewPhaseDir, ansRel), seatAnswers[recheckBlockOut.seat.id]);
    recheckBlockOut.seat.artifact = {
      path: path.join(`review-${phase}`, ansRel),
      sha256: crypto.createHash('sha256').update(seatAnswers[recheckBlockOut.seat.id]).digest('hex'),
    };
  }
  const out = {
    schema_version: 1,
    artifact_type: 'code_review_recheck',
    phase,
    generation,
    reviewed_head: entry.head,
    repaired_head: repairedHead,
    verdict: passed ? 'SHIP-AS-IS' : 'FIX-THEN-SHIP',
    policy_reason: passed ? repairRecheck.POLICY_PASSED
      : (run.status === 'failed' ? repairRecheck.POLICY_ADJUDICATION : `recheck_${run.status}`),
    terminal: passed,
    findings: passed ? [] : listed,
    recheck: recheckBlockOut,
    usage: run.usage,
    duration_ms: run.duration_ms,
  };
  writeFileSyncAtomic(path.join(reviewPhaseDir, `recheck-g${generation}.json`), `${JSON.stringify(out, null, 2)}\n`);
  console.log(JSON.stringify(out, null, 2));
  process.exit(passed || run.status === 'failed' ? 0 : 5);
}

async function main() {
  const argv = process.argv.slice(2);
  const { positional, flags } = parseArgv(argv);

  if (flags.help || positional.length === 0) {
    showHelp();
    process.exit(0);
  }

  const subcommand = positional[0];

  if (subcommand === 'collect') {
    await handleCollect(flags);
  } else if (subcommand === 'finalize') {
    await handleFinalize(flags);
  } else if (subcommand === 'refinalize') {
    await handleRefinalize(flags);
  } else if (subcommand === 'opt-out') {
    await handleOptOut(flags);
  } else if (subcommand === 'fix-round') {
    handleFixRound(flags);
  } else if (subcommand === 'recheck') {
    await handleRecheck(flags);
  } else {
    console.error(`Subcommand '${subcommand}' is not yet implemented.`);
    console.error('Usage: node scripts/hetero-review-loop.js <subcommand> [flags]');
    process.exit(2);
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Unexpected error:', err);
    process.exit(1);
  });
}

module.exports = {
  openCapFollowupTicket,
  capFollowupParentTaskId,
};
