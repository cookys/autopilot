'use strict';
// autopilot status — one human/agent-legible control surface over the three
// observation substrates that already exist (never re-derive, always reuse):
//   quota  → scripts/engine-capability-state.js report --capability quota
//   runs   → scripts/dispatch-status.js --list (+ per-live-run --run enrich)
//   roster → scripts/resolve-review-loop.sh --check-scorecard
//
// Subcommands:
//   autopilot status              overview (quota + live runs + roster seats)
//   autopilot status quota [--json] [--probe]
//   autopilot status runs  [--json]
//   autopilot status roster [--json]
//   autopilot status readiness [--json] [--probe]
//   autopilot status events [--since <cursor|ISO|0|->] [--limit N] [--kinds k,..] [--project <key>] [--review-ledger <dir>]... [--json]
//
// HONESTY CONTRACT: subscription CLIs (codex/grok/agy) expose no "remaining %"
// programmatically — what we CAN show is the recorded per-pool status, its
// reset_at, and HOW OLD the observation is (quota pools are per-model, not
// per-vendor: the 2026-07-14 lesson — gpt-5.3-codex-spark stayed available
// while gpt-5.5/gpt-5.6-sol were exhausted). `quota --probe` refreshes via
// probe-engine-capability.sh --safe (binary/auth surface only, NO model spend).
// `readiness --probe` is explicit bounded live spend through the readiness
// coordinator. Stale rows are flagged, never silently trusted.

const path = require('path');
const { spawnSync } = require('child_process');
const {
  collectProviderReadiness,
} = require('../readiness/status');
const { collectTaskStatus } = require('./task-runtime');
// runs-fields is required lazily (inside the runs paths): hooks/tests/status-finish-followup
// copies cli.js alone into a hermetic repo and only exercises `status task`.
const DEFAULT_ENRICH_CAP = 8;

const ROOT = path.resolve(__dirname, '..', '..');

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: opts.timeout || 30000, cwd: opts.cwd || ROOT });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', error: r.error || null };
}

function parseJsonSafe(text) {
  try { return JSON.parse(text); } catch (_e) { return null; }
}

function ageLabel(iso, nowMs) {
  const ms = Date.parse(String(iso || ''));
  if (!Number.isFinite(ms)) return 'unknown-age';
  const mins = Math.round((nowMs - ms) / 60000);
  if (mins < 60) return `${mins}m ago`;
  if (mins < 60 * 48) return `${Math.round(mins / 60)}h ago`;
  return `${Math.round(mins / 1440)}d ago`;
}

// --- quota --------------------------------------------------------------------

function collectQuota() {
  const r = sh('node', [path.join(ROOT, 'scripts', 'engine-capability-state.js'), 'report', '--capability', 'quota']);
  const rows = parseJsonSafe(r.stdout) || [];
  const nowMs = Date.now();
  return rows.map((row) => {
    const q = (row.capability && row.capability.quota) || {};
    const observedMs = Date.parse(String(row.observed_at || ''));
    const ttl = Number(q.ttl_seconds) || 0;
    const stale = Number.isFinite(observedMs) && ttl > 0
      ? (nowMs - observedMs) / 1000 > ttl
      : true;
    return {
      runner: row.runner,
      model: row.model,
      source_class: sourceClassOf(row.runner),
      status: q.status || 'unknown',
      reset_at: q.reset_at || null,
      observed_at: row.observed_at || null,
      observed_age: ageLabel(row.observed_at, nowMs),
      stale,
      evidence: q.evidence || null,
    };
  });
}

function probeQuotaSafe(rows, stderr) {
  // SAFE surface only (binary/--version/auth status) — never a model prompt.
  const probe = path.join(ROOT, 'scripts', 'probe-engine-capability.sh');
  const seen = new Set();
  for (const row of rows) {
    const key = `${row.runner}:${row.model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const r = sh('bash', [probe, 'quota', '--runner', row.runner, '--model', row.model, '--safe'], { timeout: 60000 });
    if (r.status !== 0 && r.status !== null) {
      stderr.write(`probe ${key}: exit ${r.status}\n`);
    }
  }
}

// Engine SOURCE CLASSES have different quota semantics — never render a local
// model as if it had a subscription pool, and never key a metered endpoint's
// wallet on runner+model alone:
//   subscription      OAuth CLIs (codex/grok/agy/claude-native): vendor pools,
//                     PER-MODEL (2026-07-14 lesson), reset windows, no remaining-%.
//   metered-endpoint  token-billed via a named endpoint (cc-shim /
//                     anthropic-compatible): the WALLET identity is the endpoint,
//                     not runner+model. The capability store records exact
//                     runner/model/effort/endpoint tuples for strict admission;
//                     this status surface is non-authorizing telemetry and must
//                     not present endpoint-omitted rows as authoritative.
//   provider-config   pi: metered OR local depending on ~/.pi/agent/models.json.
//   local             no quota concept at all — availability/load is the signal
//                     (no local runner is wired yet; class reserved).
const RUNNER_SOURCE_CLASS = {
  codex: 'subscription',
  grok: 'subscription',
  agy: 'subscription',
  'claude-native': 'subscription',
  'cc-shim': 'metered-endpoint',
  'anthropic-compatible': 'metered-endpoint',
  pi: 'provider-config',
};
const CLASS_CAPTION = {
  subscription: 'vendor pools, PER-MODEL — never extrapolate across models; no remaining-% API, status+reset+age is the ceiling',
  'metered-endpoint': 'token-billed; wallet identity = the NAMED ENDPOINT (DIFFERENT wallet per endpoint). Store records endpoint on exact tuples for admission; this status probe is non-authorizing telemetry and must not treat endpoint-omitted rows as authoritative',
  'provider-config': 'pi routes per ~/.pi/agent/models.json — semantics follow the configured provider (metered or local)',
  local: 'no quota concept — availability/load is the signal',
  unknown: 'unrecognized runner — semantics unknown, verify before relying',
};

function sourceClassOf(runner) {
  return RUNNER_SOURCE_CLASS[runner] || 'unknown';
}

function quotaHuman(rows, stdout) {
  if (rows.length === 0) {
    stdout.write('quota: no recorded observations (run a dispatch, or probe per-model with a tiny codex exec)\n');
    return;
  }
  stdout.write('QUOTA (recorded state, grouped by engine SOURCE CLASS — each class means something different)\n');
  const byClass = new Map();
  for (const r of rows) {
    const cls = sourceClassOf(r.runner);
    if (!byClass.has(cls)) byClass.set(cls, []);
    byClass.get(cls).push(r);
  }
  for (const [cls, group] of byClass) {
    stdout.write(`  [${cls}] ${CLASS_CAPTION[cls] || CLASS_CAPTION.unknown}\n`);
    for (const r of group) {
      const flags = [r.stale ? 'STALE' : 'fresh', r.reset_at ? `reset ${r.reset_at}` : null].filter(Boolean).join(', ');
      stdout.write(`    ${r.runner}/${r.model}: ${r.status} (${r.observed_age}; ${flags})\n`);
    }
  }
  stdout.write('note: a model ABSENT here has no fresh observation (TTL-expired or never probed) — treat as unknown, probe before relying.\n');
}

// --- runs ---------------------------------------------------------------------

function collectRuns({ enrichCap = DEFAULT_ENRICH_CAP, env = process.env, project = null } = {}) {
  // CPU4 S4: the manifest reads are in-process. The watcher used to spawn `node dispatch-status.js --list`
  // once per tick (and one more `--run` per probed live run) — a node boot every 10 s to read files this
  // process can read itself. `listRuns`/`runStatus` are the same code the CLI runs, so the argv contract and
  // the row shape are unchanged; only the process boundary is gone. Required lazily like runs-fields below.
  const { listRuns, runStatus } = require('../../scripts/dispatch-status');
  const listed = listRuns();
  const runs = Array.isArray(listed.rows) ? listed.rows : [];
  // Each probe is a liveness check, so enrichment is capped per call with bounded
  // rotation (src/status/runs-fields.js): the next call resumes where this one stopped.
  const ensured = require('../../scripts/lib/runtime-paths').ensureRunsDir(process.env);
  const dir = ensured.path;
  if (!ensured.ok) {
    // A refused directory is never read (not even by the manifest enrichment): the reason is the answer.
    const rows = [];
    rows.runs_dir_error = `runs directory unusable: ${ensured.reason}`;
    if (collectRuns.warned !== rows.runs_dir_error) { collectRuns.warned = rows.runs_dir_error; process.stderr.write(`status runs: ${rows.runs_dir_error}\n`); }
    return rows;
  }
  const { buildRunRows } = require('./runs-fields');
  const rows = buildRunRows({
    list: runs,
    enrichCap,
    dir,
    env,
    project,
    // --stall-secs 180 is the CLI's own default (DEFAULT_STALL_SECS), so leaving it out keeps the probe's
    // stall verdict identical without restating the number here.
    // A probe that answers { error, ... } (manifest unreadable) or THROWS (buildStatus on a manifest it
    // cannot build) is a failed observation, never a verdict: forward the error object so buildRunRows keeps
    // the last cached probe (it overwrites the cache only for a real status object), and catch the throw so
    // one broken run cannot kill the whole `status runs` tick.
    probeRun: (runId) => {
      try {
        const r = runStatus(runId);
        if (r && r.error) return r;
        return (r && r.status) || null;
      } catch (_e) {
        return null;
      }
    },
  });
  // An unusable runs directory is not "no dispatches": carry the reason with the (empty) rows and say it once.
  const dirError = ensured.ok ? (listed.dir ? null : `runs directory unusable: ${listed.reason}`) : `runs directory unusable: ${ensured.reason}`;
  if (dirError) {
    rows.runs_dir_error = dirError;
    if (collectRuns.warned !== dirError) { collectRuns.warned = dirError; process.stderr.write(`status runs: ${dirError}\n`); }
  }
  return rows;
}

function runsHuman(runs, stdout) {
  const live = runs.filter((r) => !(r.ended_at || r.final_status));
  const done = runs.length - live.length;
  stdout.write(`RUNS (${live.length} live, ${done} finished manifests)\n`);
  if (runs.runs_dir_error) stdout.write(`  ${runs.runs_dir_error}\n`);
  for (const r of live) {
    const stall = r.stall ? ' STALL(report-only — cross-check before reacting)' : '';
    stdout.write(`  LIVE ${r.run_id} role=${r.role || '?'} ${r.runner || '?'}/${r.model || '?'} phase=${r.phase || '?'} alive=${r.probe_age_s === null && r.alive === null ? undefined : r.alive}${stall}\n`);
  }
  if (live.length === 0) stdout.write('  (none live)\n');
}

function runsTree(runs) {
  // Shape: each node keeps existing run fields and gains `children: []`; synthetic
  // roots for missing parents are explicit nodes: { synthetic_external: true, run_id,
  // parent_run_id: null, children: [...] }. A node whose parent chain loops back to
  // itself (self-ref or A→B→A cycle — malformed lineage) is routed to `roots` with
  // `cycle_detected: true` instead of being folded: a malformed chain must NEVER
  // silently hide runs (the flat view stays the source of truth).
  const nodeById = new Map();
  for (const run of runs) {
    if (!run || !run.run_id) continue;
    nodeById.set(`${run.run_id}`, { ...run, children: [] });
  }
  // inCycle: walk the parent chain from `startId`; true iff it returns to startId.
  // A missing parent (synthetic external) or parentless ancestor terminates honestly.
  const inCycle = (startId) => {
    const seen = new Set([startId]);
    let cur = nodeById.get(startId);
    while (cur) {
      const p = cur.parent_run_id;
      if (!p) return false;
      const pid = `${p}`;
      if (pid === startId) return true;
      if (seen.has(pid)) return false; // a cycle strictly above startId, handled at its own nodes
      seen.add(pid);
      cur = nodeById.get(pid);
    }
    return false;
  };
  const roots = [];
  const synthetic = new Map();
  for (const node of nodeById.values()) {
    const parent = node.parent_run_id;
    if (!parent) {
      roots.push(node);
      continue;
    }
    const parentId = `${parent}`;
    if (inCycle(`${node.run_id}`)) {
      node.cycle_detected = true;
      roots.push(node);
      continue;
    }
    const parentNode = nodeById.get(parentId);
    if (parentNode) {
      parentNode.children.push(node);
      continue;
    }
    let syn = synthetic.get(parentId);
    if (!syn) {
      syn = {
        synthetic_external: true,
        run_id: parentId,
        role: 'external',
        runner: null,
        model: null,
        phase: null,
        started_at: null,
        ended_at: null,
        final_status: null,
        parent_run_id: null,
        root_run_id: null,
        depth: null,
        children: [],
      };
      synthetic.set(parentId, syn);
      roots.push(syn);
    }
    syn.children.push(node);
  }
  return roots;
}

function runsTreeHuman(nodes, stdout, indent = '') {
  const render = (node, prefix, depth) => {
    const linePrefix = `${indent}${'  '.repeat(depth)}`;
    if (node.synthetic_external) {
      stdout.write(`${linePrefix}SYNTHETIC ROOT (external): ${node.run_id}\n`);
    } else {
      const live = !(node.ended_at || node.final_status);
      const status = live ? 'LIVE' : 'DONE';
      const phase = node.phase || (live ? 'running' : 'exited');
      const alive = node.alive === undefined || node.alive === null ? 'null' : node.alive;
      const stall = node.stall ? ' STALL(report-only — cross-check before reacting)' : '';
      const cycle = node.cycle_detected ? ` CYCLE(parent=${node.parent_run_id} — malformed lineage, flat \`runs\` is the source of truth)` : '';
      stdout.write(`${linePrefix}${status} ${node.run_id} role=${node.role || '?'} ${node.runner || '?'}/${node.model || '?'} phase=${phase} alive=${alive}${stall}${cycle}\n`);
    }
    for (const child of (node.children || [])) render(child, prefix, depth + 1);
  };
  for (const node of nodes) render(node, indent, 0);
}

// --- roster -------------------------------------------------------------------

function collectRoster(cwd) {
  const r = sh('bash', [path.join(ROOT, 'scripts', 'resolve-review-loop.sh'), '--check-scorecard'], { cwd });
  const j = parseJsonSafe(r.stdout);
  if (!j) return null;
  return {
    source: j.source,
    implementer: `${j.implementer_engine}@${j.implementer_effort} (${j.implementer_runner})`,
    reviewer_high_risk: `${j.reviewer_engine}@${j.reviewer_effort} (${j.reviewer_runner})`,
    reviewer_low_risk: j.reviewer_engine_low_risk
      ? `${j.reviewer_engine_low_risk}@${j.reviewer_effort_low_risk}`
      : '(tiering off)',
    on_family_conflict: j.on_family_conflict,
    fallback_preference: j.reviewer_fallback_preference,
    fallback_preference_low_risk: j.reviewer_fallback_preference_low_risk,
    reviewer_qualified: j.reviewer_qualified,
    fallback_ladder: (j.fallback_ladder || []).map((row) => `${row.engine}(${row.runner}${row.effort ? `@${row.effort}` : ''})`),
    qc_panel: j.qc_panel,
  };
}

function rosterHuman(ro, stdout) {
  if (!ro) { stdout.write('roster: resolver unavailable\n'); return; }
  stdout.write(`ROSTER (source: ${ro.source})\n`);
  stdout.write(`  implementer:        ${ro.implementer}\n`);
  stdout.write(`  reviewer high-risk: ${ro.reviewer_high_risk} (qualified=${ro.reviewer_qualified})\n`);
  stdout.write(`  reviewer low-risk:  ${ro.reviewer_low_risk}\n`);
  stdout.write(`  family conflict:    ${ro.on_family_conflict} | preference: ${JSON.stringify(ro.fallback_preference)} low-risk: ${JSON.stringify(ro.fallback_preference_low_risk)}\n`);
  stdout.write(`  fallback ladder:    ${ro.fallback_ladder.join(' > ') || '(empty)'}\n`);
  stdout.write(`  qc panel:           ${JSON.stringify(ro.qc_panel)}\n`);
}

// --- readiness ----------------------------------------------------------------

function readinessHuman(receipt, stdout, brainSeat) {
  stdout.write(`READINESS (${receipt.overall_status})\n`);
  for (const seat of receipt.seats) {
    const selected = seat.selected
      ? ` via ${seat.selected.source}:${seat.selected.tuple.runner}/${seat.selected.tuple.model}`
      : '';
    const axes = seat.failing_axes.length === 0
      ? 'all axes ready'
      : seat.failing_axes
        .map((axis) => `${axis.axis}=${axis.status}:${axis.reason}`)
        .join(', ');
    stdout.write(`  ${seat.seat_id}: ${seat.status}${selected} (${axes})\n`);
  }
  if (brainSeat) {
    stdout.write(`  brain-seat: ${brainSeat.status} (strikes ${brainSeat.strikes_since_pass}/${brainSeat.strike_threshold})\n`);
  } else {
    stdout.write('  brain-seat: not configured (pin brain_seat_identity_file in .claude/review-loop-config.md)\n');
  }
  stdout.write(`  receipt: ${receipt.receipt_digest} expires ${receipt.expires_at}\n`);
}

// Brain-seat standing (plan 2026-08-17-brain-seat-exam-suite P4): diagnostic only,
// derived from the SAME pinned incumbent identity the P7 rail consumes; never
// fails readiness when unconfigured or unreadable.
function collectBrainSeatStanding(cwd) {
  try {
    const fs = require('fs');
    const path = require('path');
    const config = fs.readFileSync(
      path.join(cwd, '.claude', 'review-loop-config.md'), 'utf8',
    );
    const match = config.match(/^-\s*brain_seat_identity_file:\s*(.+)\s*$/mu);
    if (!match) return null;
    const identityPath = path.resolve(cwd, match[1].trim());
    const identity = JSON.parse(fs.readFileSync(identityPath, 'utf8'));
    const {
      brainSeatStatus, resolveStoreConfig,
    } = require('../../scripts/engine-capability-state');
    return brainSeatStatus(resolveStoreConfig({}), identity, null);
  } catch {
    return null;
  }
}

// --- task ---------------------------------------------------------------------

const NEXT_ACTION = Object.freeze({
  mission_terminal_false: 'finish the Mission and issue a terminal receipt',
  mission_terminal_unknown: 'repair or provide the authoritative Mission receipt',
  mission_not_complete: 'satisfy the remaining Mission acceptance and budget predicates',
  campaigns_terminal_false: 'finish every required implementation campaign',
  campaigns_terminal_unknown: 'repair or provide the complete campaign evidence set',
  campaigns_not_terminal: 'finish every required implementation campaign',
  acceptance_unknown: 'repair the Mission-to-campaign acceptance evidence',
  acceptance_not_accepted: 'resolve the first accepted blocker under its current campaign',
  accepted_blockers_present: 'resolve the first accepted blocker under its current campaign',
  product_merged_false: 'execute the sealed required product merge edge',
  product_merged_unknown: 'repair the integration refs or candidate evidence',
  consumer_updated_false: 'execute the sealed required consumer update edge',
  consumer_updated_unknown: 'repair the consumer integration evidence',
  pushed_false: 'push the required integration ref after explicit approval',
  pushed_unknown: 'repair the remote-ref evidence',
  zero_residue_false: 'reap or explicitly preserve owned worktrees and branches, then issue a fresh lifecycle receipt',
  zero_residue_unknown: 'issue and validate a fresh lifecycle residue receipt',
  merge_edges_incomplete: 'execute every required sealed merge edge',
  merge_edges_unknown: 'provide a digest-valid merge preflight or execution receipt',
  merge_execution_unknown: 'execute the sealed merge intent and provide its receipt',
  merge_preflight_unknown: 'produce a fresh sealed merge preflight',
  merge_preflight_not_safe: 'resolve the preflight blockers or approve exact preservation paths',
});

function stateLabel(value) {
  if (value === true) return 'true';
  if (value === false) return 'false';
  return 'unknown';
}

function taskHuman(receipt, stdout) {
  const labels = [
    `product_merged=${stateLabel(receipt.product_merged)}`,
    `consumer_updated=${stateLabel(receipt.consumer_updated)}`,
    `pushed=${stateLabel(receipt.pushed)}`,
    `zero_residue=${stateLabel(receipt.zero_residue)}`,
  ].join(' ');
  stdout.write(`${receipt.can_close === true ? 'DONE' : 'NOT DONE'} ${labels}\n`);
  if (receipt.can_close !== true) {
    const blocker = receipt.failed_predicates[0] || 'can_close_unknown';
    stdout.write(`Blocker: ${blocker}\n`);
    stdout.write(`Next action: ${NEXT_ACTION[blocker] || 'inspect the JSON evidence and repair this predicate'}\n`);
  }
}

// --- entry --------------------------------------------------------------------

function runStatusCli(argv, {
  stdout = process.stdout,
  stderr = process.stderr,
  cwd = process.cwd(),
  env = process.env,
  collectTask = collectTaskStatus,
} = {}) {
  const args = argv.slice();
  const sub = args[0] && !args[0].startsWith('--') ? args.shift() : 'overview';
  if (sub === 'events') {
    // lazy: the events modules are not loaded by any other subcommand (see the header note on status-finish-followup)
    return require('./events/cli').runEventsCli(args, { stdout, stderr, cwd, env });
  }
  const json = args.includes('--json');
  const tree = args.includes('--tree');
  const probe = args.includes('--probe');
  let rootRunId = null;
  const rootRunIndex = args.indexOf('--root-run-id');
  if (rootRunIndex !== -1) {
    rootRunId = args[rootRunIndex + 1] || null;
    args.splice(rootRunIndex, 2);
  }
  const takeValue = (flag) => {
    const i = args.indexOf(flag);
    if (i === -1) return { present: false, value: null };
    const value = args[i + 1];
    args.splice(i, value === undefined ? 1 : 2);
    return { present: true, value: value === undefined ? null : value };
  };
  const selectors = {
    project: takeValue('--project'), root: takeValue('--root'),
    since: takeValue('--since'), enrichCap: takeValue('--enrich-cap'),
    interval: takeValue('--interval'), idleExit: takeValue('--idle-exit'),
  };
  // --render [<out-root>]: the value is optional (a following non-flag token is the out-root).
  let render = null;
  const renderIndex = args.indexOf('--render');
  if (renderIndex !== -1) {
    const next = args[renderIndex + 1];
    const hasValue = next !== undefined && !next.startsWith('--');
    render = hasValue ? next : true;
    args.splice(renderIndex, hasValue ? 2 : 1);
  }
  // --no-render: the explicit way to watch without job pages. A bare --watch renders, exactly as the autostart hook's argv does
  // (watchLaunchArgv): a watcher without pages holds the project lock yet shows no owner card (BL cardvis).
  const noRenderIndex = args.indexOf('--no-render');
  const noRender = noRenderIndex !== -1;
  if (noRender) args.splice(noRenderIndex, 1);
  const watch = sub === 'runs' && args.includes('--watch');
  if (noRender && render !== null) {
    stderr.write('--no-render and --render exclude each other\n');
    return 2;
  }
  if (watch && render === null && !noRender) render = true;
  const stop = sub === 'runs' && args.includes('--stop');
  for (const a of args) {
    if (a !== '--json' && a !== '--probe' && !(a === '--tree' && sub === 'runs')
      && !((a === '--watch' || a === '--stop') && sub === 'runs')) {
      stderr.write(`unknown status argument: ${a}\n`);
      return 2;
    }
  }

  if ((render !== null || noRender) && !watch) {
    stderr.write('--render / --no-render is only valid with status runs --watch\n');
    return 2;
  }
  for (const [name, sel] of Object.entries(selectors)) {
    if (!sel.present) continue;
    const flag = name === 'enrichCap' ? '--enrich-cap' : (name === 'idleExit' ? '--idle-exit' : `--${name}`);
    if ((name === 'interval' || name === 'idleExit') && !watch) {
      stderr.write(`${flag} is only valid with status runs --watch\n`);
      return 2;
    }
    if (sub !== 'runs') {
      stderr.write(`${flag} is only valid for status runs\n`);
      return 2;
    }
    if (sel.value === null || sel.value === '') {
      stderr.write(`${flag} requires a value\n`);
      return 2;
    }
  }
  let enrichCap = DEFAULT_ENRICH_CAP;
  if (selectors.enrichCap.present) {
    if (!/^[1-9][0-9]*$/.test(selectors.enrichCap.value)) {
      stderr.write('--enrich-cap must be a positive integer\n');
      return 2;
    }
    enrichCap = Number(selectors.enrichCap.value);
  }
  if (selectors.since.present && !Number.isFinite(Date.parse(selectors.since.value))) {
    stderr.write('--since must be an ISO timestamp\n');
    return 2;
  }

  if (sub === 'task') {
    if (!rootRunId) {
      stderr.write('status task requires --root-run-id <id>\n');
      return 2;
    }
    let receipt;
    try {
      receipt = collectTask(rootRunId, { cwd, env });
    } catch (error) {
      stderr.write(`task status: ${error.code || 'unavailable'}: ${error.message}\n`);
      return 1;
    }
    if (json) stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
    else taskHuman(receipt, stdout);
    return 0;
  }
  if (rootRunId !== null) {
    stderr.write('--root-run-id is only valid for status task\n');
    return 2;
  }
  if (sub === 'quota') {
    let rows = collectQuota();
    if (probe) { probeQuotaSafe(rows, stderr); rows = collectQuota(); }
    if (json) stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
    else quotaHuman(rows, stdout);
    return 0;
  }
  if (sub === 'runs' && (watch || stop)) {
    if (watch && stop) {
      stderr.write('--watch and --stop are mutually exclusive\n');
      return 2;
    }
    let interval = 10;
    if (selectors.interval.present) {
      if (!/^[1-9][0-9]*$/.test(selectors.interval.value)) {
        stderr.write('--interval must be a positive integer (seconds)\n');
        return 2;
      }
      interval = Number(selectors.interval.value);
    }
    let idleExit;
    if (selectors.idleExit.present) {
      if (!/^[1-9][0-9]*$/.test(selectors.idleExit.value)) {
        stderr.write('--idle-exit must be a positive integer (seconds)\n');
        return 2;
      }
      idleExit = Number(selectors.idleExit.value);
    }
    const { runWatchCli } = require('./runs-watch');
    return runWatchCli({
      watch, stop, project: selectors.project.value, interval, idleExit, render,
      enrichCap: selectors.enrichCap.present ? enrichCap : null,
      binPath: path.join(ROOT, 'bin', 'autopilot.js'),
      collect: ({ enrichCap: cap, project }) => collectRuns({ enrichCap: cap, env, project }),
      cwd, env, stdout, stderr,
    });
  }
  if (sub === 'runs') {
    const { applySelectors } = require('./runs-fields');
    const collected = collectRuns({ enrichCap, env, project: selectors.project.value });
    // An array expando: neither JSON.stringify nor a filtering selector keeps it, so it is read before both.
    const runsDirError = collected.runs_dir_error;
    const selected = applySelectors(collected, {
      project: selectors.project.value,
      root: selectors.root.value,
      since: selectors.since.value,
    });
    const runs = Array.isArray(selected) ? selected : selected.runs;
    if (runsDirError) runs.runs_dir_error = runsDirError;
    if (json) {
      const body = tree ? runsTree(runs) : selected;
      let out = tree && !Array.isArray(selected) ? { ...selected, runs: body } : body;
      // Only on a failure does the flat array become an object, so the reason can be carried.
      if (runsDirError) out = { ...(Array.isArray(selected) ? {} : selected), runs: tree ? body : runs, runs_dir_error: runsDirError };
      stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    } else if (tree) runsTreeHuman(runsTree(runs), stdout);
    else runsHuman(runs, stdout);
    return 0;
  }
  if (sub === 'roster') {
    const ro = collectRoster(cwd);
    if (json) stdout.write(`${JSON.stringify(ro, null, 2)}\n`);
    else rosterHuman(ro, stdout);
    return 0;
  }
  if (sub === 'readiness') {
    // Qualification is admitted only through a live in-process host provider.
    // The status CLI derives the SAME strict-l5 bootstrap the engine builds at
    // /l5 entry (same process, never serialized), so the diagnostic reports
    // what an actual /l5 invocation would decide. If the bootstrap cannot be
    // built (roster unresolvable), fall back to the provider-less view — the
    // qualification axis then honestly reads unknown.
    let bootstrap = null;
    try {
      const { createStrictL5ProviderBootstrap } = require('../readiness/provider-bootstrap');
      // v2.36.8: derive under the host's actual level so an l4 roster (VA / QC optional)
      // is diagnosed the way an l4 invocation would decide; unset or other → l5 default.
      const envLevel = String(process.env.AUTOPILOT_LEVEL || '').toLowerCase();
      const level = ['l4', 'l5', 'l6'].includes(envLevel) ? envLevel : undefined;
      bootstrap = createStrictL5ProviderBootstrap({ cwd, ...(level ? { level } : {}) });
    } catch (error) {
      stderr.write(
        `readiness: strict bootstrap unavailable (${error.code || error.message}) — qualification axis reads unknown; the engine path would refuse with the same reason\n`,
      );
      bootstrap = null;
    }
    let receipt;
    try {
      receipt = collectProviderReadiness({
        cwd,
        probe,
        ...(bootstrap ? {
          qualificationProvider: bootstrap.qualificationProvider,
          resolvedRoster: bootstrap.roster,
        } : {}),
      });
    } catch (error) {
      stderr.write(`readiness: ${error.code || 'unavailable'}\n`);
      return 1;
    }
    const brainSeat = collectBrainSeatStanding(cwd);
    if (json) stdout.write(`${JSON.stringify({ ...receipt, brain_seat: brainSeat }, null, 2)}\n`);
    else readinessHuman(receipt, stdout, brainSeat);
    return 0;
  }
  if (sub === 'overview') {
    if (json) {
      stdout.write(`${JSON.stringify({ quota: collectQuota(), runs: collectRuns(), roster: collectRoster(cwd) }, null, 2)}\n`);
      return 0;
    }
    quotaHuman(collectQuota(), stdout);
    stdout.write('\n');
    runsHuman(collectRuns(), stdout);
    stdout.write('\n');
    rosterHuman(collectRoster(cwd), stdout);
    return 0;
  }
  stderr.write(`unknown status subcommand: ${sub} (quota|runs|roster|readiness|task|events or no subcommand for overview)\n`);
  return 2;
}

module.exports = { runStatusCli, taskHuman, collectRuns };
