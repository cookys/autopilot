#!/usr/bin/env node
'use strict';
//
// build-qualification-defaults.js — derive the shipped official qualification
// defaults artifact from a scorecard store + a selection recipe.
//
// The artifact (references/official-qualification-defaults.json) is what a
// consuming repo adopts when it enables a heterogeneous role without running
// the administrations itself. It is DERIVED, never hand-authored: the roster
// gets re-administered, and a hand-maintained copy would silently rot into a
// claim nobody re-checked.
//
// ADR-0001 (docs/dev/adr/0001-verification-over-attestation.md) is binding here.
// This artifact is DISCLOSURE, not attestation. It carries no hash chain, no
// signature, no witness receipt, no trust root — and, since the depth-0 panel,
// no digest fields either. An earlier cut recorded a `store_projection_sha256`
// "for re-derivation"; nothing ever read it, and `--check` already re-derives
// the artifact and byte-compares the whole file, which is a strictly stronger
// check than any digest it could have carried. A written-but-never-read hash is
// indistinguishable from trust machinery to the next reader, so it is gone.
// The consumer's real verification path is re-derivation in their own
// environment: self-qualify.
//
// Usage:
//   node scripts/build-qualification-defaults.js build [--store <dir>] [--recipe <path>]
//                                                      [--out <path>] [--repo-root <dir>]
//   node scripts/build-qualification-defaults.js --check [--store <dir>] [--recipe <path>]
//                                                        [--artifact <path>] [--repo-root <dir>]
//
//   --capability-store  capability store DIRECTORY holding qualification-evidence.jsonl.
//                 Default: $ENGINE_CAPABILITY_DIR, else ~/.autopilot/engine-capability.
//                 READ-ONLY. The qualifier-store ANCHOR wrapper for each row is
//                 pulled from here and shipped alongside it: engine-scorecard.js
//                 `record` refuses an internal_eval row whose evidence_store
//                 triple does not resolve in the destination capability store,
//                 so a scorecard row that travels alone is not adoptable.
//   --store       scorecard store DIRECTORY holding scorecard.jsonl.
//                 Default: $ENGINE_SCORECARD_DIR, else ~/.autopilot/engine-scorecard.
//                 READ-ONLY — this script never writes to a scorecard store.
//   --recipe      selection recipe. Default: <repo-root>/references/official-qualification-defaults.recipe.json
//   --out         artifact output path (build). Default: <repo-root>/references/official-qualification-defaults.json
//   --artifact    artifact to verify (--check). Default: same as --out default.
//   --repo-root   repo root used to resolve default paths and evidence bundles.
//                 Default: the parent directory of this script's directory.
//   --from-snapshot <path>   (BL-0194 P4a / B1) derive the artifact from a qualification-feed SNAPSHOT
//                 (a v1 feed, or a v2 feed — v2 is a superset — saved to a local file or taken from the feed
//                 cache) instead of the local scorecard store. Read through the strict feed reader
//                 (scripts/lib/qualification-feed.js: strict UTF-8, JSON preflight, no symlink, size cap).
//                 `build` records {digest, generated_at, feed_schema} of the snapshot under `snapshot` in the
//                 recipe; `--check --from-snapshot` fails when the file's sha256 is not the recorded digest
//                 (tamper) and otherwise byte-compares the re-derived artifact. A path only, never a URL: the
//                 operator fetches explicitly (qualification-feed fetch), then builds. The store/capability
//                 flags are unused in this mode. A recipe that records a snapshot cannot be `--check`ed without
//                 the snapshot. Disclosure, not attestation (ADR-0001): the digest is a cache key and a
//                 re-derivation input, not a signature.
//   --check-snapshot-age [--max-days <n>] [--now <iso>]   release gate used by preflight-release.sh: exit 1
//                 when the recipe records a snapshot whose generated_at is older than n days (default 30), or
//                 is missing, malformed or in the future; exit 0 when the recipe records no snapshot.
//   --check       re-derive in memory and byte-compare against the artifact on
//                 disk. This is the anti-hand-edit gate: any manual edit to the
//                 artifact (or any drift from the store) exits 1.
//
// Determinism contract: the output contains NO wall-clock and NO host-specific
// path. Same store + same recipe + same bundles in ⇒ byte-identical artifact out.
//
// Exit codes:
//   0 = success (build wrote the artifact / --check matched)
//   1 = validation failure (missing event id, bundle/store identity mismatch,
//       or --check byte mismatch)
//   2 = usage error

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { readFeedSource, parseFeed, generatedAtAge } = require('./lib/qualification-feed.js');

const SCRIPT_DIR = __dirname;
const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, '..');

const ARTIFACT_SCHEMA_VERSION = 1;
const ARTIFACT_TYPE = 'official_qualification_defaults';

// Disclosure block: every field a consumer needs to judge whether the official
// administration environment transfers to theirs. Board design point 1 —
// "official environment != user environment; disclose, never hide."
const DISCLOSURE_FIELDS = [
  'engine',
  'model',
  'model_version',
  'version_source',
  'runner',
  'runner_version',
  'family',
  'harness_version',
  'corpus_version',
  'prompt_config_hash',
  'effort',
  'date',
  'qualified_at',
];

// Fields the recipe/store cross-check must agree on between the shipped store
// row and the evidence bundle's own emitted row. A mismatch means the recipe
// points a row at the wrong bundle — fail closed rather than ship a wrong
// evidence pointer.
const CROSSCHECK_FIELDS = [
  'engine',
  'runner',
  'role',
  'status',
  'date',
  'corpus_version',
  'prompt_config_hash',
];

function fail(msg, code) {
  process.stderr.write(`build-qualification-defaults: ${msg}\n`);
  process.exit(code === undefined ? 1 : code);
}

function failUsage(msg) {
  fail(msg, 2);
}

function expandTilde(p) {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

// Deterministic key ordering + stable stringification. Object.keys() insertion
// order is not a contract we want to inherit from JSON.parse, so every emitted
// object is rebuilt in an explicit order (arrays/objects recursed) before it is
// serialized.
function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonicalize(value[key]);
    return out;
  }
  return value;
}

function canonicalJson(value) {
  return JSON.stringify(canonicalize(value));
}

// F3 (depth-0 panel), later reopened: scripts/validate-json-schema.js used to
// reject EVERY non-integer numeric literal before any schema keyword ran, so
// `capability_score` (the store's only fractional field — cases_passed /
// cases_total) could not travel as a JSON number at all. That cut worked
// around it by shipping the score as a lossless DECIMAL STRING instead. The
// validator itself now accepts a non-integer numeric literal whenever it
// round-trips losslessly (parse → canonical re-serialize → exact byte match;
// see validate-json-schema.js `parseNumber`), which is exactly the guarantee
// this function already enforced by hand — so the score ships as a real JSON
// number again and the string workaround is retired.
//
// Fail closed on a non-finite score rather than emitting null: capability_score
// is in engine-scorecard.js REQUIRED_FIELDS, so a row without one is malformed
// at the source and must not be packaged as an official default.
function losslessNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(`${label} is not a finite number (${JSON.stringify(value)}) — refusing to package a default with no usable capability_score`);
  }
  return value;
}

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

// Re-derived locally from the identical two-line algorithm in
// scripts/engine-scorecard.js (seatIdentityHash) — never shelled out
// cross-script, per the note at that call site.
//
// What is actually pinned, stated precisely (a first-pass reviewer caught the
// earlier over-claim here by mutating this function and watching both suites
// stay green): hooks/tests/qualification-defaults.test.sh §7 pins the
// COMMITTED ARTIFACT's seat_hash three ways — against an independent inline
// derivation and against what `engine-scorecard.js seat-status` prints. It
// does not call this function, so a drift here is caught on the NEXT suite run
// after a regeneration is committed, not at the moment the drift is written.
//
// The blast radius of a drift is correspondingly small: the artifact's
// seat_hash is DISCLOSURE only. engine-scorecard.js re-derives seat identity
// live from {engine, runner, role} at read time, so strike accrual on an
// adopted row does not depend on this value being right — a drift ships a
// wrong ADVERTISED hash, not a broken fold.
// Effort joins the seat WHEN PRESENT (v2.35.9), mirroring engine-scorecard.js's seatIdentityHash
// and engine-capability-state.js's normalizeSeatIdentity. Only-when-present keeps every
// effort-less seat's advertised hash byte-identical to what shipped before.
function seatHash(engine, runner, role, effort) {
  return sha256(canonicalJson({
    engine: String(engine),
    runner: String(runner),
    role: String(role),
    ...(effort === undefined || effort === null ? {} : { effort: String(effort) }),
  }));
}

function readJson(file, label) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    fail(`cannot read ${label}: ${file} (${err.code || err.message})`);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    fail(`${label} is not valid JSON: ${file} (${err.message})`);
  }
  return null;
}

function readStoreRows(storeDir) {
  const file = path.join(storeDir, 'scorecard.jsonl');
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    fail(`cannot read scorecard store: ${file} (${err.code || err.message})`);
  }
  const rows = [];
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      fail(`malformed scorecard line ${i + 1} in ${file}: ${err.message}`);
    }
    // record_kind rows (field-outcome, supersession) are not qualification
    // evidence: the recipe selects rows by event_id, so they are skipped here
    // and can never be packaged as an official default.
    if (parsed && parsed.record_kind !== undefined) continue;
    rows.push(parsed);
  }
  return rows;
}

function readCapabilityEvidenceRows(capabilityDir) {
  const file = path.join(capabilityDir, 'qualification-evidence.jsonl');
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return new Map();
    fail(`cannot read capability evidence store: ${file} (${err.code || err.message})`);
  }
  const byEventId = new Map();
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    let parsed;
    try {
      parsed = JSON.parse(t);
    } catch {
      continue; // a malformed line in someone else's store is not ours to repair
    }
    if (parsed && typeof parsed.event_id === 'number') byEventId.set(parsed.event_id, parsed);
  }
  return byEventId;
}

function buildEntry(row, recipeEntry, repoRoot, capabilityRows) {
  const eventId = recipeEntry.event_id;

  if (row.role !== recipeEntry.role) {
    fail(`recipe/store role mismatch for event ${eventId}: recipe says '${recipeEntry.role}', store row says '${row.role}'`);
  }

  // Cross-check the evidence bundle. A recipe pointing a row at the wrong
  // bundle is the exact failure evidence-discipline §13 is about: an evidence
  // pointer nobody re-derived certifies nothing.
  const bundleRel = recipeEntry.evidence_bundle;
  const bundleDir = path.resolve(repoRoot, bundleRel);
  if (!fs.existsSync(bundleDir) || !fs.statSync(bundleDir).isDirectory()) {
    fail(`evidence bundle missing for event ${eventId}: ${bundleRel}`);
  }
  let bundleRow = null;
  for (const candidate of ['record-out.json', 'qualify-out.json', 'emitted-row.json']) {
    const p = path.join(bundleDir, candidate);
    if (fs.existsSync(p)) {
      bundleRow = readJson(p, `evidence bundle row (${candidate})`);
      break;
    }
  }
  if (!bundleRow) {
    fail(`evidence bundle for event ${eventId} holds no record-out.json / qualify-out.json / emitted-row.json: ${bundleRel}`);
  }
  for (const field of CROSSCHECK_FIELDS) {
    if (bundleRow[field] !== row[field]) {
      fail(`evidence-bundle mismatch for event ${eventId} (${bundleRel}): ${field} is '${bundleRow[field]}' in the bundle but '${row[field]}' in the store — the recipe points this row at the wrong bundle`);
    }
  }

  const disclosure = {};
  for (const field of DISCLOSURE_FIELDS) {
    disclosure[field] = row[field] === undefined ? null : row[field];
  }

  // The row that gets copied into a consuming store on adoption. `event_id` is
  // stripped because the destination store assigns its own; everything else
  // rides verbatim so `engine-scorecard.js record`'s evidence-binding
  // validation still passes on the other side.
  const shippedRow = { ...row };
  delete shippedRow.event_id;
  shippedRow.capability_score = losslessNumber(
    row.capability_score, `event ${eventId} row.capability_score`,
  );

  // The qualifier-store anchor. `engine-scorecard.js record` refuses any
  // internal_eval row whose `evidence_store` triple does not resolve to a
  // matching wrapper in the CAPABILITY store (verifyEvidenceStoreAnchor). So a
  // scorecard row alone is not adoptable — the wrapper has to travel with it,
  // or the consumer's `record` rejects the row and the whole defaults idea is
  // inert. This is the difference between "the file exists" and "the flow
  // works" (references/evidence-discipline.md §1).
  let capabilityEvidence = null;
  if (row.evidence && row.evidence.source === 'internal_eval') {
    const anchor = row.evidence_store;
    if (!anchor || typeof anchor.event_id !== 'number') {
      fail(`event ${eventId} carries internal_eval evidence but no evidence_store anchor — it cannot be adopted`);
    }
    const wrapper = capabilityRows.get(anchor.event_id);
    if (!wrapper) {
      fail(`event ${eventId} anchors capability-evidence event ${anchor.event_id}, which is not in the capability store — fail closed rather than ship a default that no consumer can record`);
    }
    if (wrapper.producer !== anchor.producer || wrapper.transcript_hash !== anchor.transcript_hash) {
      fail(`event ${eventId} anchor mismatch: capability-evidence event ${anchor.event_id} has producer='${wrapper.producer}' transcript_hash='${wrapper.transcript_hash}', the scorecard row expects producer='${anchor.producer}' transcript_hash='${anchor.transcript_hash}'`);
    }
    capabilityEvidence = wrapper;
  }

  return {
    default_id: `official:${row.role}:${row.engine}:${row.runner}:${eventId}`,
    role: row.role,
    status: row.status,
    seat: {
      engine: row.engine,
      runner: row.runner,
      role: row.role,
      // Advertised so a consumer can see WHICH partition it is adopting. Absent when the source
      // administration recorded none — that is the legacy partition, a real and distinct seat.
      ...(row.effort === undefined || row.effort === null ? {} : { effort: row.effort }),
    },
    seat_hash: seatHash(row.engine, row.runner, row.role, row.effort),
    administration: disclosure,
    quality: row.quality === undefined ? null : row.quality,
    capability_score: losslessNumber(row.capability_score, `event ${eventId} capability_score`),
    evidence_pointers: {
      official_event_id: eventId,
      evidence_bundle: bundleRel,
      evidence_store: row.evidence_store === undefined ? null : row.evidence_store,
      evidence_id: (row.evidence && row.evidence.evidence_id) || null,
    },
    row: shippedRow,
    capability_evidence: capabilityEvidence,
  };
}

function deriveArtifact(opts) {
  const recipe = readJson(opts.recipe, 'recipe');
  if (!Array.isArray(recipe.entries) || recipe.entries.length === 0) {
    fail('recipe has no entries[]');
  }

  const rows = readStoreRows(opts.storeDir);
  const capabilityRows = readCapabilityEvidenceRows(opts.capabilityDir);
  const byEventId = new Map();
  for (const row of rows) {
    if (row && typeof row.event_id === 'number') byEventId.set(row.event_id, row);
  }

  const seen = new Set();
  const entries = [];
  for (const recipeEntry of recipe.entries) {
    const eventId = recipeEntry.event_id;
    if (typeof eventId !== 'number') {
      fail(`recipe entry has a non-numeric event_id: ${JSON.stringify(recipeEntry)}`);
    }
    if (seen.has(eventId)) fail(`recipe names event ${eventId} twice`);
    seen.add(eventId);
    const row = byEventId.get(eventId);
    if (!row) {
      fail(`recipe names event ${eventId}, which is not in the scorecard store at ${opts.storeDir} — fail closed rather than ship a default with no administration behind it`);
    }
    entries.push(buildEntry(row, recipeEntry, opts.repoRoot, capabilityRows));
  }

  return renderArtifact(recipe, entries);
}

// BL-0194 P4a (B1). A feed entry carries extra producer-side keys (`feed`, `board`) that the shipped artifact
// schema does not allow; the artifact entry is the feed entry projected onto exactly these keys.
const ARTIFACT_ENTRY_KEYS = [
  'default_id', 'role', 'status', 'seat', 'seat_hash', 'administration', 'quality',
  'capability_score', 'evidence_pointers', 'row', 'capability_evidence',
];
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

const ARTIFACT_NOTICES = {
    // No wall-clock: a timestamp here would break the byte-identical regeneration contract.
    disclosure_notice: 'These rows record administrations run in the autopilot maintainer\'s environment, not yours. Every entry carries the full administration environment (engine/runner/CLI versions, transport harness, prompt_config_hash, effort, corpus_version, date) precisely because official environment != user environment. FAILED rows ship alongside QUALIFIED ones: a FAILED administration is routing information, not an embarrassment to hide.',
    adr_0001_notice: 'DISCLOSURE, NOT ATTESTATION. Nothing here is signed, hash-chained, or witnessed, and no field is tamper-evidence (ADR-0001). Adopting these defaults is an informed choice to reuse someone else\'s evidence; the only verification path is re-derivation — self-qualify in your own environment via the engine-qualify flow, which overrides a default on the same seat identity.',
    downgrade_notice: 'An adopted default is a seat-scoped strike target exactly like a self-qualified row (references/strike-decay.md). Authority is withdrawn by accumulated mechanical no-confidence, never because a date passed (there is no date on a default).',
};

function assembleArtifact(recipe, entries) {
  entries.sort((a, b) => {
    if (a.role !== b.role) return a.role < b.role ? -1 : 1;
    return a.evidence_pointers.official_event_id - b.evidence_pointers.official_event_id;
  });
  const roleCounts = {};
  for (const entry of entries) {
    if (!roleCounts[entry.role]) roleCounts[entry.role] = { qualified: 0, failed: 0, other: 0 };
    if (entry.status === 'qualified') roleCounts[entry.role].qualified += 1;
    else if (entry.status === 'failed') roleCounts[entry.role].failed += 1;
    else roleCounts[entry.role].other += 1;
  }
  return { roleCounts, entries };
}

// Reads the snapshot through the strict feed reader. Returns the parsed feed plus the three values the recipe records.
async function loadSnapshot(file) {
  let source;
  let parsed;
  try {
    source = await readFeedSource(file);
    parsed = parseFeed(source.body, source.origin, source.bytes);
  } catch (err) {
    fail(`snapshot rejected: ${err.message}`);
  }
  if (!parsed.is_feed) fail(`snapshot is not a qualification feed (v1 or v2): ${file}`);
  const generatedAt = parsed.doc.generated_at;
  if (typeof generatedAt !== 'string' || !ISO_UTC.test(generatedAt) || Number.isNaN(Date.parse(generatedAt))) {
    fail(`snapshot carries no valid UTC generated_at (got ${JSON.stringify(generatedAt)}): ${file}`);
  }
  if (!Array.isArray(parsed.doc.defaults) || parsed.doc.defaults.length === 0) {
    fail(`snapshot has no defaults[]: ${file}`);
  }
  return {
    parsed,
    record: { digest: parsed.digest, generated_at: generatedAt, feed_schema: parsed.feed_schema },
  };
}

function deriveFromSnapshot(recipe, snapshot) {
  const seen = new Set();
  const entries = snapshot.parsed.doc.defaults.map((src, i) => {
    if (!src || typeof src !== 'object' || Array.isArray(src)) fail(`snapshot defaults[${i}] is not an object`);
    const entry = {};
    for (const key of ARTIFACT_ENTRY_KEYS) {
      if (src[key] === undefined) fail(`snapshot defaults[${i}] lacks '${key}'`);
      entry[key] = src[key];
    }
    if (seen.has(entry.default_id)) fail(`snapshot repeats default_id ${entry.default_id}`);
    seen.add(entry.default_id);
    losslessNumber(entry.capability_score, `snapshot defaults[${i}].capability_score`);
    return entry;
  });
  return renderArtifact(recipe, entries);
}

function registeredSeatsFromRecipe(recipe) {
  if (recipe.registered_seats === undefined) return undefined;
  if (!Array.isArray(recipe.registered_seats)) {
    fail('recipe registered_seats must be an array');
  }
  const roles = new Set();
  for (const [i, seat] of recipe.registered_seats.entries()) {
    if (!seat || typeof seat !== 'object' || Array.isArray(seat)) {
      fail(`recipe registered_seats[${i}] is not an object`);
    }
    for (const field of ['seat_id', 'engine', 'model', 'model_version', 'runner', 'role', 'effort', 'prompt_config_hash', 'corpus_version']) {
      if (typeof seat[field] !== 'string' || !seat[field]) {
        fail(`recipe registered_seats[${i}] missing ${field}`);
      }
    }
    if (!/^[0-9a-f]{64}$/.test(seat.prompt_config_hash)) {
      fail(`recipe registered_seats[${i}] prompt_config_hash is not a SHA-256 digest`);
    }
    roles.add(`${seat.engine}\0${seat.role}`);
  }
  return recipe.registered_seats;
}

function renderArtifact(recipe, rawEntries) {
  const { roleCounts, entries } = assembleArtifact(recipe, rawEntries);
  const artifact = {
    schema_version: ARTIFACT_SCHEMA_VERSION,
    artifact_type: ARTIFACT_TYPE,
    recipe_version: recipe.recipe_version === undefined ? null : recipe.recipe_version,
    generated_by: 'scripts/build-qualification-defaults.js',
    ...ARTIFACT_NOTICES,
    role_summary: roleCounts,
    defaults: entries,
  };
  const registered = registeredSeatsFromRecipe(recipe);
  if (registered !== undefined) artifact.registered_seats = registered;
  return `${JSON.stringify(canonicalize(artifact), null, 2)}\n`;
}

// Release gate: a recipe that records a snapshot must not carry a stale one.
function checkSnapshotAge(opts) {
  const recipe = readJson(opts.recipe, 'recipe');
  if (recipe.snapshot === undefined || recipe.snapshot === null) {
    process.stdout.write(`${JSON.stringify({ status: 'no-snapshot' })}\n`);
    return;
  }
  const at = recipe.snapshot.generated_at;
  const nowMs = opts.now ? Date.parse(opts.now) : Date.now();
  const age = generatedAtAge(at, nowMs, opts.maxDays);
  if (age.reason === 'malformed') {
    fail(`recipe snapshot.generated_at is missing or malformed (${JSON.stringify(at)})`);
  }
  if (Number.isNaN(nowMs)) failUsage(`--now is not a timestamp: ${opts.now}`);
  const ageDays = age.age_days;
  const report = { status: 'ok', generated_at: at, age_days: Math.round(ageDays * 100) / 100, max_days: opts.maxDays };
  if (age.reason === 'future') {
    fail(`recipe snapshot.generated_at ${at} is in the future (clock skew or a bad snapshot)`);
  }
  if (age.reason === 'stale') {
    fail(`official defaults snapshot is ${report.age_days} days old (generated_at ${at}), over the ${opts.maxDays}-day release limit — re-fetch the feed and rebuild: node scripts/build-qualification-defaults.js build --from-snapshot <feed>`);
  }
  process.stdout.write(`${JSON.stringify(report)}\n`);
}

function parseArgs(argv) {
  const opts = {
    mode: null,
    storeDir: null,
    capabilityDir: null,
    recipe: null,
    out: null,
    artifact: null,
    repoRoot: null,
    fromSnapshot: null,
    checkSnapshotAge: false,
    maxDays: 30,
    now: null,
  };

  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h' || arg === 'help') {
      process.stdout.write(fs.readFileSync(__filename, 'utf8').split('\n')
        .filter((l) => l.startsWith('//')).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
      process.stdout.write('\n');
      process.exit(0);
    }
    if (arg === '--check') { opts.mode = 'check'; continue; }
    if (arg === 'build' || arg === 'check') { opts.mode = arg === 'check' ? 'check' : 'build'; continue; }
    if (arg === '--store') { opts.storeDir = argv[++i]; continue; }
    if (arg === '--capability-store') { opts.capabilityDir = argv[++i]; continue; }
    if (arg === '--recipe') { opts.recipe = argv[++i]; continue; }
    if (arg === '--out') { opts.out = argv[++i]; continue; }
    if (arg === '--artifact') { opts.artifact = argv[++i]; continue; }
    if (arg === '--repo-root') { opts.repoRoot = argv[++i]; continue; }
    if (arg === '--from-snapshot') { opts.fromSnapshot = argv[++i]; continue; }
    if (arg === '--check-snapshot-age') { opts.checkSnapshotAge = true; continue; }
    if (arg === '--max-days') { opts.maxDays = Number(argv[++i]); continue; }
    if (arg === '--now') { opts.now = argv[++i]; continue; }
    if (arg.startsWith('--')) failUsage(`unknown flag '${arg}'`);
    rest.push(arg);
  }
  if (rest.length > 0) failUsage(`unexpected argument '${rest[0]}'`);

  opts.mode = opts.mode || 'build';
  if (opts.fromSnapshot !== null && (typeof opts.fromSnapshot !== 'string' || opts.fromSnapshot.length === 0)) {
    failUsage('--from-snapshot requires a file path');
  }
  if (opts.fromSnapshot !== null && /^[a-z][a-z0-9+.-]*:\/\//i.test(opts.fromSnapshot)) {
    failUsage('--from-snapshot takes a local file (fetch the feed first), not a URL');
  }
  if (!Number.isFinite(opts.maxDays) || opts.maxDays <= 0) failUsage('--max-days must be a positive number');
  opts.repoRoot = path.resolve(expandTilde(opts.repoRoot || DEFAULT_REPO_ROOT));
  opts.storeDir = path.resolve(expandTilde(
    opts.storeDir || process.env.ENGINE_SCORECARD_DIR || path.join('~', '.autopilot', 'engine-scorecard'),
  ));
  opts.capabilityDir = path.resolve(expandTilde(
    opts.capabilityDir || process.env.ENGINE_CAPABILITY_DIR || path.join('~', '.autopilot', 'engine-capability'),
  ));
  opts.recipe = path.resolve(expandTilde(
    opts.recipe || path.join(opts.repoRoot, 'references', 'official-qualification-defaults.recipe.json'),
  ));
  const defaultArtifact = path.join(opts.repoRoot, 'references', 'official-qualification-defaults.json');
  opts.out = path.resolve(expandTilde(opts.out || defaultArtifact));
  opts.artifact = path.resolve(expandTilde(opts.artifact || opts.out));
  return opts;
}

// Validate the derived artifact against the committed schema BEFORE it is
// written, so a shape regression cannot reach the repo in the first place.
//
// These are the EXACT bytes that get written and committed — no normalized
// copy. An earlier cut handed the validator a document with fractional
// capability_score values replaced by 0, then a later one shipped them as
// decimal STRINGS, because scripts/validate-json-schema.js rejected every
// non-integer numeric literal in its document preflight. Now that the
// validator accepts a non-integer literal whenever it round-trips losslessly
// (see `losslessNumber` above), capability_score ships as a real JSON number
// and the committed bytes still validate directly — no normalized copy, no
// string workaround. If a future field reintroduces a lossy literal, this
// gate goes red instead of quietly validating something else.
function validateAgainstSchema(derived, opts) {
  const schemaPath = path.join(opts.repoRoot, 'schemas', 'official-qualification-defaults.schema.json');
  const validator = path.join(SCRIPT_DIR, 'validate-json-schema.js');
  // Fail closed, not silently open: a gate that disables itself when its own
  // schema goes missing is the "script exists but is switched off" failure
  // (references/evidence-discipline.md §1).
  if (!fs.existsSync(schemaPath)) fail(`schema missing, cannot validate the derived artifact: ${schemaPath}`);
  if (!fs.existsSync(validator)) fail(`validator missing, cannot validate the derived artifact: ${validator}`);
  const tmp = `${os.tmpdir()}/qualification-defaults-schemacheck-${process.pid}.json`;
  fs.writeFileSync(tmp, derived);
  try {
    const res = spawnSync(process.execPath, [validator, '--schema', schemaPath, '--document', tmp], { encoding: 'utf8' });
    if (res.status !== 0) {
      fail(`derived artifact does not satisfy schemas/official-qualification-defaults.schema.json (validator exit ${res.status}): ${(res.stdout || '').trim()} ${(res.stderr || '').trim()}`);
    }
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* best effort */ }
  }
}

function writeRecipeSnapshot(opts, recipe, record) {
  const next = { ...recipe, snapshot: record };
  const tmp = `${opts.recipe}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
  fs.renameSync(tmp, opts.recipe);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.checkSnapshotAge) { checkSnapshotAge(opts); return; }

  let derived;
  let snapshotRecord = null;
  let recipeForWrite = null;
  if (opts.fromSnapshot !== null) {
    const recipe = readJson(opts.recipe, 'recipe');
    const snapshot = await loadSnapshot(opts.fromSnapshot);
    snapshotRecord = snapshot.record;
    recipeForWrite = recipe;
    if (opts.mode === 'check') {
      // Tamper gate: the recorded digest is what the committed artifact was derived from. A snapshot file
      // that no longer hashes to it is a different input and must not be compared as if it were the same.
      const rec = recipe.snapshot;
      if (!rec || typeof rec.digest !== 'string') {
        fail('--check --from-snapshot: the recipe records no snapshot digest (build with --from-snapshot first)');
      }
      if (rec.digest !== snapshotRecord.digest) {
        fail(`snapshot digest mismatch: recipe records ${rec.digest}, the file hashes to ${snapshotRecord.digest} — the snapshot was altered or is not the one this artifact was built from`);
      }
      if (rec.generated_at !== snapshotRecord.generated_at) {
        fail(`snapshot generated_at mismatch: recipe records ${rec.generated_at}, the file says ${snapshotRecord.generated_at}`);
      }
    }
    derived = deriveFromSnapshot(recipe, snapshot);
  } else {
    if (opts.mode === 'check') {
      const recipe = readJson(opts.recipe, 'recipe');
      if (recipe.snapshot !== undefined && recipe.snapshot !== null) {
        fail('the recipe records a feed snapshot, so the artifact was derived from it: pass --from-snapshot <file> to --check');
      }
    }
    derived = deriveArtifact(opts);
  }
  validateAgainstSchema(derived, opts);

  if (opts.mode === 'check') {
    let onDisk;
    try {
      onDisk = fs.readFileSync(opts.artifact, 'utf8');
    } catch (err) {
      fail(`cannot read artifact for --check: ${opts.artifact} (${err.code || err.message})`);
    }
    if (onDisk === derived) {
      process.stdout.write(`${JSON.stringify({ status: 'match', artifact: path.relative(opts.repoRoot, opts.artifact), bytes: derived.length })}\n`);
      return;
    }
    const derivedLines = derived.split('\n');
    const diskLines = onDisk.split('\n');
    let firstDiff = -1;
    for (let i = 0; i < Math.max(derivedLines.length, diskLines.length); i += 1) {
      if (derivedLines[i] !== diskLines[i]) { firstDiff = i + 1; break; }
    }
    process.stderr.write(`${JSON.stringify({
      status: 'mismatch',
      artifact: path.relative(opts.repoRoot, opts.artifact),
      first_differing_line: firstDiff,
      on_disk: diskLines[firstDiff - 1] === undefined ? null : diskLines[firstDiff - 1].slice(0, 200),
      re_derived: derivedLines[firstDiff - 1] === undefined ? null : derivedLines[firstDiff - 1].slice(0, 200),
      remedy: 'the artifact is DERIVED — do not hand-edit it. Re-run: node scripts/build-qualification-defaults.js build',
    }, null, 2)}\n`);
    process.exit(1);
  }

  fs.mkdirSync(path.dirname(opts.out), { recursive: true });
  const tmp = `${opts.out}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, derived);
  fs.renameSync(tmp, opts.out);
  if (snapshotRecord) writeRecipeSnapshot(opts, recipeForWrite, snapshotRecord);
  process.stdout.write(`${JSON.stringify({
    status: 'written',
    artifact: path.relative(opts.repoRoot, opts.out),
    entries: JSON.parse(derived).defaults.length,
    bytes: derived.length,
  })}\n`);
}

if (require.main === module) main().catch((err) => fail(err && err.message ? err.message : String(err)));

module.exports = { deriveArtifact, seatHash, canonicalJson, DISCLOSURE_FIELDS };
