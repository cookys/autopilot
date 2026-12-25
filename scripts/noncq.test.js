'use strict';
require('../hooks/tests/isolate-self.js');

/**
 * Tests for scripts/noncq.js (noncq W1).
 * Run: env -u AUTOPILOT_SESSION_ID -u CLAUDE_CODE_SESSION_ID node --test scripts/noncq.test.js < /dev/null
 *
 * Temp AUTOPILOT_NONCQ_DIR only. Stub rails via AUTOPILOT_NONCQ_RAIL_DIR.
 * Fake fleet bin records argv. Never touches ~/.claude or credential files.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const CLI = path.join(__dirname, 'noncq.js');
const {
  qualifyingEngines,
  loadPools,
  buildRailCommand,
} = require('./noncq.js');

const NOW = '2026-11-12T12:00:00.000Z';
const NOW_MS = Date.parse(NOW);

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function write(file, body, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, body, { mode });
}

function baseEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.AUTOPILOT_SESSION_ID;
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.CLAUDE_SESSION_ID;
  if (!('AUTOPILOT_NOW' in extra)) env.AUTOPILOT_NOW = NOW;
  return env;
}

function cli(args, envExtra = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    env: baseEnv(envExtra),
    input: '',
  });
}

function waitFor(predicate, timeoutMs = 5000, stepMs = 25) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return true;
    spawnSync('sleep', [String(stepMs / 1000)], { encoding: 'utf8' });
    // Atomics wait avoids shell
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, stepMs);
  }
  return predicate();
}

function makeFleetBin(dir, { exitCode = 0 } = {}) {
  const bin = path.join(dir, 'fake-fleet');
  const log = path.join(dir, 'fleet.log');
  write(bin, `#!/usr/bin/env bash
echo "$@" >> '${log.replace(/'/g, `'\\''`)}'
printf '%s\\0' "$@" >> '${log.replace(/'/g, `'\\''`)}.nul'
exit ${exitCode}
`, 0o755);
  fs.chmodSync(bin, 0o755);
  return { bin, log };
}

/** Fleet stub that prints a sha256 on `upload` and records `send` bodies. */
function makeUploadFleet(dir, { uploadExit = 0, uploadStderr = null } = {}) {
  const sha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const bin = path.join(dir, `fake-fleet-upload-${uploadExit}`);
  const nul = path.join(dir, `upload-fleet-${uploadExit}.nul`);
  const msgLog = path.join(dir, `upload-fleet-msgs-${uploadExit}.txt`);
  const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
  const uploadBody = uploadExit === 0
    ? `printf '%s\\n' ${q(sha)}\nexit 0`
    : (uploadStderr == null
      ? `echo upload_refused >&2\nexit ${Number(uploadExit)}`
      : `printf '%s\\n' ${q(uploadStderr)} >&2\nexit ${Number(uploadExit)}`);
  write(bin, `#!/usr/bin/env bash
printf '%s\\0' "$@" >> ${q(nul)}
if [ "$1" = upload ]; then
  ${uploadBody}
fi
if [ "$1" = send ]; then
  printf '%s\\n' "$3" >> ${q(msgLog)}
  exit 0
fi
exit 0
`, 0o755);
  fs.chmodSync(bin, 0o755);
  return { bin, nul, msgLog, sha };
}

/**
 * Fleet stub on the AUTOPILOT_FLEET_BIN seam. `upload <file>` stats <file>
 * and refuses owner-only modes the way fleet refuses credential_mode:
 * exit 1, stderr `fleet upload: refused: credential_mode` when
 * (mode & 0o077) === 0; otherwise print a 64-hex sha and exit 0.
 */
function makeCredentialModeFleet(dir) {
  const sha = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const bin = path.join(dir, 'fake-fleet-credential-mode');
  const msgLog = path.join(dir, 'credential-mode-msgs.txt');
  const script = [
    '#!/usr/bin/env node',
    "'use strict';",
    "const fs = require('fs');",
    'const args = process.argv.slice(2);',
    `const sha = ${JSON.stringify(sha)};`,
    `const msgLog = ${JSON.stringify(msgLog)};`,
    "if (args[0] === 'upload') {",
    '  const mode = fs.statSync(args[1]).mode;',
    '  if ((mode & 0o077) === 0) {',
    "    process.stderr.write('fleet upload: refused: credential_mode\\n');",
    '    process.exit(1);',
    '  }',
    "  process.stdout.write(sha + '\\n');",
    '  process.exit(0);',
    '}',
    "if (args[0] === 'send') {",
    "  fs.appendFileSync(msgLog, String(args[2] == null ? '' : args[2]) + '\\n');",
    '  process.exit(0);',
    '}',
    'process.exit(0);',
    '',
  ].join('\n');
  write(bin, script, 0o755);
  fs.chmodSync(bin, 0o755);
  return { bin, msgLog, sha };
}

function makeRails(dir, {
  authorStatus = 'authored',
  reviewStatus = 'reviewed',
  authorExit = 0,
  reviewExit = 0,
  authorRawContent = 'authored body from stub\n',
} = {}) {
  const rawLog = path.join(dir, 'author-raw.log');
  write(rawLog, authorRawContent);
  const author = path.join(dir, 'dispatch-author.sh');
  const review = path.join(dir, 'dispatch-review.sh');
  // Stub load-endpoints-env.sh in railDir so real endpoints.env is never sourced.
  const loadEnv = path.join(dir, 'load-endpoints-env.sh');
  write(loadEnv, `#!/usr/bin/env bash
# stub — define no-op; never touch real endpoints.env
autopilot_load_endpoints_env() { :; }
`, 0o755);
  write(author, `#!/usr/bin/env bash
# stub author rail
echo '{"runner":"stub","model":"stub","status":"${authorStatus}","raw_log":"${rawLog.replace(/\\/g, '\\\\')}","error":null}'
exit ${authorExit}
`, 0o755);
  write(review, `#!/usr/bin/env bash
# stub review rail
echo '{"runner":"stub","model":"stub","status":"${reviewStatus}","verdict":"SHIP","findings":"[{\\"id\\":\\"F1\\"}]","no_finding_proof":null,"raw_log":"/tmp/x","error":null}'
exit ${reviewExit}
`, 0o755);
  fs.chmodSync(author, 0o755);
  fs.chmodSync(review, 0o755);
  fs.chmodSync(loadEnv, 0o755);
  return { dir, author, review, rawLog, loadEnv };
}

/** Snapshot queue tree as { relPath: Buffer } for byte-for-byte dry-run checks. */
function snapshotTree(root) {
  const out = {};
  function walk(dir, rel) {
    if (!fs.existsSync(dir)) return;
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const key = rel ? `${rel}/${name}` : name;
      let st;
      try { st = fs.lstatSync(full); } catch { continue; }
      if (st.isDirectory()) walk(full, key);
      else out[key] = fs.readFileSync(full);
    }
  }
  walk(root, '');
  return out;
}

function assertTreeUnchanged(before, after, label) {
  const bKeys = Object.keys(before).sort();
  const aKeys = Object.keys(after).sort();
  assert.deepEqual(aKeys, bKeys, `${label}: file set changed`);
  for (const k of bKeys) {
    assert.ok(Buffer.isBuffer(before[k]) && Buffer.isBuffer(after[k]));
    assert.ok(before[k].equals(after[k]), `${label}: content changed at ${k}`);
  }
}

function makeFailRails(dir, { exit = 1, status = 'runner_failed' } = {}) {
  const author = path.join(dir, 'dispatch-author.sh');
  const review = path.join(dir, 'dispatch-review.sh');
  write(author, `#!/usr/bin/env bash
echo '{"runner":"stub","model":"stub","status":"${status}","raw_log":null,"error":"boom"}'
exit ${exit}
`, 0o755);
  write(review, `#!/usr/bin/env bash
echo '{"runner":"stub","model":"stub","status":"no_verdict","verdict":null,"findings":"","raw_log":null,"error":"boom"}'
exit ${exit}
`, 0o755);
  fs.chmodSync(author, 0o755);
  fs.chmodSync(review, 0o755);
  return { dir };
}

function paceRow(over = {}) {
  return {
    pool: 'grok-cli',
    class: 'standard',
    status: 'ALERT_behind',
    hours_to_reset: 6,
    stale: false,
    used_pct: 26,
    waste_pct_if_unused: 42,
    ...over,
  };
}

function writePace(dir, rows, name = 'pace.v1.json') {
  const file = path.join(dir, name);
  write(file, JSON.stringify({ schema: 'capacity.pace/1', rows }, null, 2));
  return file;
}

const VALID_BRIEF_HEADER = [
  'Size: S',
  'Role: implementer',
  'Scope: docs/example.md',
  'Task-Class: simple-script',
].join('\n');

function briefFile(dir, text = `${VALID_BRIEF_HEADER}\n\nDo the thing.\n`) {
  const f = path.join(dir, 'brief.md');
  write(f, text);
  return f;
}

function addResearch(queueDir, railsDir, fleetBin, over = {}) {
  const work = mkTmp('noncq-add-');
  const brief = briefFile(work);
  const args = [
    'add',
    '--lane', over.lane || 'ns/courier/lane-a',
    '--kind', over.kind || 'research',
    '--brief', brief,
    '--accept', over.accept || 'has conclusion',
    '--prefer', over.prefer || 'grok',
  ];
  if (over.wall) args.push('--wall', over.wall);
  if (over.expires) args.push('--expires', over.expires);
  if (over.extraArgs) args.push(...over.extraArgs);
  const r = cli(args, {
    AUTOPILOT_NONCQ_DIR: queueDir,
    AUTOPILOT_NONCQ_RAIL_DIR: railsDir,
    AUTOPILOT_FLEET_BIN: fleetBin,
    ...(over.env || {}),
  });
  return r;
}

function drain(queueDir, paceFile, railsDir, fleetBin, extraArgs = [], envExtra = {}) {
  return cli(['drain', '--pace', paceFile, '--json', ...extraArgs], {
    AUTOPILOT_NONCQ_DIR: queueDir,
    AUTOPILOT_NONCQ_RAIL_DIR: railsDir,
    AUTOPILOT_FLEET_BIN: fleetBin,
    AUTOPILOT_NONCQ_REPORT_TO: envExtra.AUTOPILOT_NONCQ_REPORT_TO || 'ns/courier/pm-bot',
    ...envExtra,
  });
}

function waitReap(queueDir, railsDir, fleetBin, paceFile, id) {
  const itemPath = path.join(queueDir, 'items', id, 'rail.exit');
  assert.ok(waitFor(() => fs.existsSync(itemPath), 8000), `rail.exit missing for ${id}`);
  return drain(queueDir, paceFile, railsDir, fleetBin);
}

// ---------------------------------------------------------------------------
// (a) add validation
// ---------------------------------------------------------------------------
test('(a) add validation: bad kind, review-seat1 without diff, empty accept, bad lane → exit 2', () => {
  const q = mkTmp('noncq-q-');
  const work = mkTmp('noncq-w-');
  const brief = briefFile(work);
  const fleet = makeFleetBin(work);

  let r = cli(['add', '--lane', 'ns/courier/a', '--kind', 'nope', '--brief', brief, '--accept', 'x', '--prefer', 'grok'], {
    AUTOPILOT_NONCQ_DIR: q, AUTOPILOT_FLEET_BIN: fleet.bin,
  });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /kind/);

  r = cli(['add', '--lane', 'ns/courier/a', '--kind', 'review-seat1', '--brief', brief, '--accept', 'x', '--prefer', 'grok'], {
    AUTOPILOT_NONCQ_DIR: q, AUTOPILOT_FLEET_BIN: fleet.bin,
  });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /diff|spec/i);

  r = cli(['add', '--lane', 'ns/courier/a', '--kind', 'research', '--brief', brief, '--prefer', 'grok'], {
    AUTOPILOT_NONCQ_DIR: q, AUTOPILOT_FLEET_BIN: fleet.bin,
  });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /accept/i);

  r = cli(['add', '--lane', 'not-an-address', '--kind', 'research', '--brief', brief, '--accept', 'x', '--prefer', 'grok'], {
    AUTOPILOT_NONCQ_DIR: q, AUTOPILOT_FLEET_BIN: fleet.bin,
  });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /lane/i);

  // research refuses --diff
  const diff = path.join(work, 'd.patch');
  write(diff, '--- a\n+++ b\n');
  const spec = path.join(work, 's.md');
  write(spec, 'spec\n');
  r = cli(['add', '--lane', 'ns/courier/a', '--kind', 'research', '--brief', brief, '--accept', 'x', '--prefer', 'grok', '--diff', diff, '--spec', spec], {
    AUTOPILOT_NONCQ_DIR: q, AUTOPILOT_FLEET_BIN: fleet.bin,
  });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /refuse/i);
});

// ---------------------------------------------------------------------------
// (a2) add brief header gate (01M7R8SE51BS0XVEAZK6KFF2VG)
// ---------------------------------------------------------------------------
test('(a2) add checks brief header: missing all four, missing only Task-Class, complete header, bad Task-Class', () => {
  const q = mkTmp('noncq-q-hdr-');
  const work = mkTmp('noncq-w-hdr-');
  const fleet = makeFleetBin(work);
  const env = { AUTOPILOT_NONCQ_DIR: q, AUTOPILOT_FLEET_BIN: fleet.bin };

  // Seed one existing item first so we verify queue dir is completely unchanged on refusal.
  const seedBrief = briefFile(mkTmp('noncq-seed-'));
  const seeded = cli([
    'add', '--lane', 'ns/courier/lane-a', '--kind', 'research', '--brief', seedBrief,
    '--accept', 'ok', '--prefer', 'grok',
  ], env);
  assert.equal(seeded.status, 0, seeded.stderr);
  const beforeTree = snapshotTree(q);

  // 1. Missing all four -> exit 2, message lists all four + example header block, queue dir unchanged
  const missingAll = path.join(work, 'missing-all.md');
  write(missingAll, 'Just a plain body without any gate header.\n');
  const rAll = cli([
    'add', '--lane', 'ns/courier/lane-a', '--kind', 'research', '--brief', missingAll,
    '--accept', 'ok', '--prefer', 'grok',
  ], env);
  assert.equal(rAll.status, 2, rAll.stderr);
  const rAllFirstLine = rAll.stderr.split('\n')[0];
  for (const field of ['Size:', 'Role:', 'Scope:', 'Task-Class:']) {
    assert.ok(rAllFirstLine.includes(field), `missing-all must list ${field}: ${rAll.stderr}`);
  }
  assert.match(rAll.stderr, /範例標頭/);
  assertTreeUnchanged(beforeTree, snapshotTree(q), 'missing all four headers leaves queue unchanged');

  // Also when queue dir does not exist yet -> nothing created
  const qFresh = path.join(mkTmp('noncq-q-fresh-'), 'queue');
  const rFresh = cli([
    'add', '--lane', 'ns/courier/lane-a', '--kind', 'research', '--brief', missingAll,
    '--accept', 'ok', '--prefer', 'grok',
  ], { AUTOPILOT_NONCQ_DIR: qFresh, AUTOPILOT_FLEET_BIN: fleet.bin });
  assert.equal(rFresh.status, 2);
  assert.equal(fs.existsSync(qFresh), false, 'refused add must not create queue directory');

  // 2. Missing only Task-Class -> missing line lists ONLY Task-Class
  const missingClass = path.join(work, 'missing-class.md');
  write(missingClass, 'Size: S\nRole: implementer\nScope: docs/a.md\n\nBody.\n');
  const rClass = cli([
    'add', '--lane', 'ns/courier/lane-a', '--kind', 'research', '--brief', missingClass,
    '--accept', 'ok', '--prefer', 'grok',
  ], env);
  assert.equal(rClass.status, 2, rClass.stderr);
  const rClassFirstLine = rClass.stderr.split('\n')[0];
  assert.ok(rClassFirstLine.includes('Task-Class:'), `must list Task-Class: ${rClassFirstLine}`);
  assert.equal(rClassFirstLine.includes('Size:'), false, `must not list Size: ${rClassFirstLine}`);
  assert.equal(rClassFirstLine.includes('Role:'), false, `must not list Role: ${rClassFirstLine}`);
  assert.equal(rClassFirstLine.includes('Scope:'), false, `must not list Scope: ${rClassFirstLine}`);
  assert.match(rClass.stderr, /範例標頭/);
  assertTreeUnchanged(beforeTree, snapshotTree(q), 'missing Task-Class leaves queue unchanged');

  // 3. Complete header -> queued as today (pipe-separated + mixed case Task-Class)
  const completeBrief = path.join(work, 'complete.md');
  write(completeBrief, 'Size: S | Role: implementer | Scope: docs/a.md | Task-Class: Simple-Script\n\nBody.\n');
  const rOk = cli([
    'add', '--lane', 'ns/courier/lane-a', '--kind', 'research', '--brief', completeBrief,
    '--accept', 'ok', '--prefer', 'grok',
  ], { ...env, AUTOPILOT_NOW: new Date(NOW_MS + 1000).toISOString() });
  assert.equal(rOk.status, 0, rOk.stderr);
  const newId = rOk.stdout.trim();
  const savedItem = JSON.parse(fs.readFileSync(path.join(q, 'items', newId, 'item.json'), 'utf8'));
  assert.equal(savedItem.state, 'queued');
  assert.equal(fs.readFileSync(path.join(q, 'items', newId, 'brief.md'), 'utf8'), fs.readFileSync(completeBrief, 'utf8'));
  const afterCompleteTree = snapshotTree(q);

  // 4. Bad Task-Class -> exit 2 naming noncq task-class values
  const badClass = path.join(work, 'bad-class.md');
  write(badClass, 'Size: S\nRole: implementer\nScope: docs/a.md\nTask-Class: refactor\n\nBody.\n');
  const rBad = cli([
    'add', '--lane', 'ns/courier/lane-a', '--kind', 'research', '--brief', badClass,
    '--accept', 'ok', '--prefer', 'grok',
  ], env);
  assert.equal(rBad.status, 2, rBad.stderr);
  assert.match(rBad.stderr, /refactor/);
  for (const clsName of ['format-convert', 'log-summary', 'simple-script', 'test-scaffold']) {
    assert.ok(rBad.stderr.includes(clsName), `bad Task-Class error must name ${clsName}: ${rBad.stderr}`);
  }
  assertTreeUnchanged(afterCompleteTree, snapshotTree(q), 'bad Task-Class leaves queue unchanged');
});

test('(a2-neg) negative control: removing the brief header check turns missing-all-four test red', () => {
  const mutDir = mkTmp('noncq-mut-');
  try {
    const src = fs.readFileSync(CLI, 'utf8');
    const mutated = src.replace('  validateBriefHeader(brief);\n', '');
    assert.notEqual(mutated, src, 'negative control mutation must remove validateBriefHeader(brief)');
    const mutCli = path.join(mutDir, 'noncq.js');
    write(mutCli, mutated, 0o755);
    fs.symlinkSync(path.join(__dirname, 'lib'), path.join(mutDir, 'lib'), 'dir');

    const q = path.join(mutDir, 'queue');
    const missingAll = path.join(mutDir, 'missing-all.md');
    write(missingAll, 'Just a plain body without any gate header.\n');
    const r = spawnSync(process.execPath, [
      mutCli, 'add', '--lane', 'ns/courier/lane-a', '--kind', 'research',
      '--brief', missingAll, '--accept', 'ok', '--prefer', 'grok',
    ], {
      encoding: 'utf8',
      env: baseEnv({ AUTOPILOT_NONCQ_DIR: q }),
      input: '',
    });
    assert.equal(r.status, 0, `without brief header check, missing-all-four must wrongly queue (got ${r.status}: ${r.stderr})`);
  } finally {
    fs.rmSync(mutDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// (b) drain pool qualification filters
// ---------------------------------------------------------------------------
test('(b) drain picks only ALERT_behind <24h non-stale non-claude/scarce mapped pools', () => {
  const q = mkTmp('noncq-q-');
  const work = mkTmp('noncq-w-');
  const rails = makeRails(work);
  const fleet = makeFleetBin(work);
  const brief = briefFile(work);

  const add = cli(['add', '--lane', 'ns/courier/lane-a', '--kind', 'research', '--brief', brief, '--accept', 'ok', '--prefer', 'grok'], {
    AUTOPILOT_NONCQ_DIR: q, AUTOPILOT_NONCQ_RAIL_DIR: rails.dir, AUTOPILOT_FLEET_BIN: fleet.bin,
  });
  assert.equal(add.status, 0, add.stderr);
  const id = add.stdout.trim();

  const badRows = [
    paceRow({ status: 'behind_early', hours_to_reset: 3 }),
    paceRow({ stale: true, hours_to_reset: 3 }),
    paceRow({ stale: null, hours_to_reset: 3 }),
    paceRow({ class: 'claude', hours_to_reset: 3 }),
    paceRow({ class: 'scarce', hours_to_reset: 3 }),
    paceRow({ hours_to_reset: 24 }),
    paceRow({ hours_to_reset: 30 }),
  ];
  // Fail-closed: missing `stale` must not qualify.
  const missingStale = paceRow({ hours_to_reset: 3 });
  delete missingStale.stale;
  badRows.push(missingStale);

  for (const row of badRows) {
    const pace = writePace(work, [row], `pace-${row.status || 'x'}-${row.hours_to_reset}-${row.class}-${row.stale}.json`);
    const d = drain(q, pace, rails.dir, fleet.bin);
    assert.equal(d.status, 0, d.stderr);
    const out = JSON.parse(d.stdout);
    assert.equal(out.dispatched.length, 0, `should dispatch nothing for ${JSON.stringify(row)}`);
  }

  // unit: missing stale does not qualify
  const pools = loadPools();
  const qMissing = qualifyingEngines(
    { schema: 'capacity.pace/1', rows: [missingStale] },
    pools,
  );
  assert.equal(qMissing.size, 0, 'missing stale must not qualify');

  // good row dispatches
  const good = writePace(work, [paceRow()], 'pace-good.json');
  const d = drain(q, good, rails.dir, fleet.bin);
  assert.equal(d.status, 0, d.stderr);
  const out = JSON.parse(d.stdout);
  assert.equal(out.dispatched.length, 1);
  assert.equal(out.dispatched[0].id, id);
  assert.equal(out.dispatched[0].engine, 'grok');
  // Wait for spawned child so the suite does not leak a rail process.
  assert.ok(waitFor(() => fs.existsSync(path.join(q, 'items', id, 'rail.exit')), 8000));
});

// ---------------------------------------------------------------------------
// Negative control for (b): drop hours_to_reset < 24 → red, then restore
// ---------------------------------------------------------------------------
test('(b-neg) negative control: dropping hours_to_reset < 24 lets a 30h row dispatch', () => {
  const pools = loadPools();
  const row = paceRow({ hours_to_reset: 30 });
  const pace = { schema: 'capacity.pace/1', rows: [row] };

  const withCheck = qualifyingEngines(pace, pools, { requireHoursLt24: true });
  assert.equal(withCheck.size, 0, 'intact check must reject hours_to_reset >= 24');

  const broken = qualifyingEngines(pace, pools, { requireHoursLt24: false });
  assert.equal(broken.size, 1, 'negative control: without the <24 check the 30h row qualifies');
  assert.ok(broken.has('grok'));

  // restore path: default opts keep the check
  const restored = qualifyingEngines(pace, pools);
  assert.equal(restored.size, 0);
});

// ---------------------------------------------------------------------------
// (c) prefer rank then FIFO; max_parallel counting dispatched
// ---------------------------------------------------------------------------
test('(c) prefer rank then FIFO; max_parallel respected counting dispatched', () => {
  const q = mkTmp('noncq-q-');
  const work = mkTmp('noncq-w-');
  const rails = makeRails(work);
  const fleet = makeFleetBin(work);
  const brief = briefFile(work);

  // glm max_parallel = 2
  const ids = [];
  for (let i = 0; i < 4; i += 1) {
    const r = cli([
      'add', '--lane', 'ns/courier/lane-a', '--kind', 'research', '--brief', brief,
      '--accept', 'ok', '--prefer', i < 2 ? 'glm,grok' : 'grok,glm',
      // stagger created_at via AUTOPILOT_NOW
    ], {
      AUTOPILOT_NONCQ_DIR: q,
      AUTOPILOT_NONCQ_RAIL_DIR: rails.dir,
      AUTOPILOT_FLEET_BIN: fleet.bin,
      AUTOPILOT_NOW: new Date(NOW_MS + i * 1000).toISOString(),
    });
    assert.equal(r.status, 0, r.stderr);
    ids.push(r.stdout.trim());
  }

  // Manually mark first item as already dispatched for glm so only 1 slot remains
  const firstDir = path.join(q, 'items', ids[0]);
  const item = JSON.parse(fs.readFileSync(path.join(firstDir, 'item.json'), 'utf8'));
  item.state = 'dispatched';
  item.result = { status: 'dispatched', path: null, run_id: 'pre', engine: 'glm', finished_at: null };
  fs.writeFileSync(path.join(firstDir, 'item.json'), `${JSON.stringify(item, null, 2)}\n`);
  fs.writeFileSync(path.join(firstDir, 'receipt.json'), JSON.stringify({ engine: 'glm', run_id: 'pre' }));
  // no rail.exit → stays dispatched and counts toward max_parallel

  // railDir carries stub load-endpoints-env.sh (makeRails) so glm endpoint never
  // sources the real scripts/load-endpoints-env.sh or endpoints.env.
  assert.ok(fs.existsSync(path.join(rails.dir, 'load-endpoints-env.sh')));
  // Seam: load-endpoints path must come from railDir, not scripts/__dirname.
  {
    const seamDir = mkTmp('noncq-seam-');
    const pools = loadPools();
    const profile = pools.glm;
    const cmd = buildRailCommand(
      seamDir,
      { kind: 'review-seat1', accept: ['ok'], wall_min: 20 },
      profile,
      'seam-check',
      baseEnv({ AUTOPILOT_NONCQ_RAIL_DIR: rails.dir }),
    );
    const stubLoad = path.join(rails.dir, 'load-endpoints-env.sh');
    assert.ok(cmd.shell.includes(stubLoad), 'shell must source load-endpoints via railDir');
    assert.equal(cmd.shell.includes(path.join(__dirname, 'load-endpoints-env.sh')), false);
    assert.match(cmd.shell, /trap .*EXIT/, 'shell must record rail.exit via EXIT trap');
    assert.match(cmd.shell, /set \+e/, 'shell must restore set +e after source');
  }
  const pace = writePace(work, [paceRow({ pool: 'glm' })]);
  const d = drain(q, pace, rails.dir, fleet.bin, [], { AUTOPILOT_NOW: new Date(NOW_MS + 10_000).toISOString() });
  assert.equal(d.status, 0, d.stderr);
  const out = JSON.parse(d.stdout);
  // max_parallel 2, 1 already dispatched → 1 new dispatch
  assert.equal(out.dispatched.length, 1);
  // prefer rank: items with glm first in prefer (ids[0] already dispatched, ids[1] has glm,grok)
  assert.equal(out.dispatched[0].id, ids[1]);
  // Wait for the spawned child's rail.exit before finishing (no leaked child).
  assert.ok(
    waitFor(() => fs.existsSync(path.join(q, 'items', ids[1], 'rail.exit')), 8000),
    `rail.exit missing for newly dispatched ${ids[1]}`,
  );
});

// ---------------------------------------------------------------------------
// (d) reaping
// ---------------------------------------------------------------------------
test('(d) reaping: authored → done + result.md; exit 1 twice → failed', () => {
  const q = mkTmp('noncq-q-');
  const work = mkTmp('noncq-w-');
  const rails = makeRails(work, { authorRawContent: 'HELLO_AUTHOR_RESULT\n' });
  const fleet = makeFleetBin(work);
  const brief = briefFile(work);

  const add = cli(['add', '--lane', 'ns/courier/lane-a', '--kind', 'draft', '--brief', brief, '--accept', 'ok', '--prefer', 'grok'], {
    AUTOPILOT_NONCQ_DIR: q, AUTOPILOT_NONCQ_RAIL_DIR: rails.dir, AUTOPILOT_FLEET_BIN: fleet.bin,
  });
  assert.equal(add.status, 0, add.stderr);
  const id = add.stdout.trim();
  const pace = writePace(work, [paceRow()]);

  let d = drain(q, pace, rails.dir, fleet.bin);
  assert.equal(d.status, 0, d.stderr);
  assert.equal(JSON.parse(d.stdout).dispatched.length, 1);

  d = waitReap(q, rails.dir, fleet.bin, pace, id);
  assert.equal(d.status, 0, d.stderr);
  const item = JSON.parse(fs.readFileSync(path.join(q, 'items', id, 'item.json'), 'utf8'));
  assert.equal(item.state, 'done');
  assert.ok(item.result && item.result.path);
  const body = fs.readFileSync(item.result.path, 'utf8');
  assert.match(body, /HELLO_AUTHOR_RESULT/);

  // failure twice
  const failRails = makeFailRails(mkTmp('noncq-fail-'), { exit: 1 });
  const add2 = cli(['add', '--lane', 'ns/courier/lane-b', '--kind', 'research', '--brief', brief, '--accept', 'ok', '--prefer', 'agy'], {
    AUTOPILOT_NONCQ_DIR: q, AUTOPILOT_NONCQ_RAIL_DIR: failRails.dir, AUTOPILOT_FLEET_BIN: fleet.bin,
    AUTOPILOT_NOW: new Date(NOW_MS + 60_000).toISOString(),
  });
  assert.equal(add2.status, 0, add2.stderr);
  const id2 = add2.stdout.trim();
  const paceAgy = writePace(work, [paceRow({ pool: 'agy', waste_pct_if_unused: 10 })], 'pace-agy.json');

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    d = drain(q, paceAgy, failRails.dir, fleet.bin, [], {
      AUTOPILOT_NOW: new Date(NOW_MS + 60_000 + attempt * 1000).toISOString(),
    });
    assert.equal(d.status, 0, d.stderr);
    const dispatched = JSON.parse(d.stdout).dispatched.filter((x) => x.id === id2);
    assert.equal(dispatched.length, 1, `attempt ${attempt} should dispatch`);
    assert.ok(waitFor(() => fs.existsSync(path.join(q, 'items', id2, 'rail.exit')), 8000));
    d = drain(q, paceAgy, failRails.dir, fleet.bin, [], {
      AUTOPILOT_NOW: new Date(NOW_MS + 60_000 + attempt * 1000 + 500).toISOString(),
    });
    assert.equal(d.status, 0, d.stderr);
  }
  const item2 = JSON.parse(fs.readFileSync(path.join(q, 'items', id2, 'item.json'), 'utf8'));
  assert.equal(item2.state, 'failed');
  assert.equal(item2.attempts, 2);
});

// ---------------------------------------------------------------------------
// (e) notify per lane; notify failure leaves un-notified
// ---------------------------------------------------------------------------
test('(e) one notify message per lane; notify failure leaves items un-notified', () => {
  const q = mkTmp('noncq-q-');
  const work = mkTmp('noncq-w-');
  const rails = makeRails(work);
  const fleet = makeFleetBin(work);
  const brief = briefFile(work);

  const ids = [];
  for (const lane of ['ns/courier/lane-a', 'ns/courier/lane-a', 'ns/courier/lane-b']) {
    const r = cli(['add', '--lane', lane, '--kind', 'data', '--brief', brief, '--accept', 'ok', '--prefer', 'grok'], {
      AUTOPILOT_NONCQ_DIR: q, AUTOPILOT_NONCQ_RAIL_DIR: rails.dir, AUTOPILOT_FLEET_BIN: fleet.bin,
      AUTOPILOT_NOW: new Date(NOW_MS + ids.length * 1000).toISOString(),
    });
    assert.equal(r.status, 0, r.stderr);
    ids.push(r.stdout.trim());
  }
  const pace = writePace(work, [paceRow()]);
  let d = drain(q, pace, rails.dir, fleet.bin);
  assert.equal(JSON.parse(d.stdout).dispatched.length, 3);
  for (const id of ids) {
    assert.ok(waitFor(() => fs.existsSync(path.join(q, 'items', id, 'rail.exit')), 8000), id);
  }
  d = drain(q, pace, rails.dir, fleet.bin);
  const out = JSON.parse(d.stdout);
  assert.ok(out.reaped.length >= 3);
  assert.equal(out.notified.length, 2, 'one message per lane');
  const lanes = out.notified.map((n) => n.lane).sort();
  assert.deepEqual(lanes, ['ns/courier/lane-a', 'ns/courier/lane-b']);
  const log = fs.readFileSync(fleet.log, 'utf8');
  assert.match(log, /\[noncq-result\]/);
  const aLine = out.notified.find((n) => n.lane === 'ns/courier/lane-a');
  assert.equal(aLine.ids.length, 2);

  // notify failure
  const q2 = mkTmp('noncq-q2-');
  const fleetFail = makeFleetBin(work, { exitCode: 1 });
  // reuse a fresh item
  const r2 = cli(['add', '--lane', 'ns/courier/lane-c', '--kind', 'draft', '--brief', brief, '--accept', 'ok', '--prefer', 'grok'], {
    AUTOPILOT_NONCQ_DIR: q2, AUTOPILOT_NONCQ_RAIL_DIR: rails.dir, AUTOPILOT_FLEET_BIN: fleetFail.bin,
  });
  const idFail = r2.stdout.trim();
  const pace2 = writePace(work, [paceRow()], 'pace2.json');
  drain(q2, pace2, rails.dir, fleetFail.bin);
  assert.ok(waitFor(() => fs.existsSync(path.join(q2, 'items', idFail, 'rail.exit')), 8000));
  const d2 = drain(q2, pace2, rails.dir, fleetFail.bin);
  const out2 = JSON.parse(d2.stdout);
  assert.ok(out2.notify_failed.includes('ns/courier/lane-c'));
  const item = JSON.parse(fs.readFileSync(path.join(q2, 'items', idFail, 'item.json'), 'utf8'));
  assert.equal(item.state, 'done');
  assert.equal(item.notified, false);
});

// ---------------------------------------------------------------------------
// (f) empty queue → one [noncq-empty], none within 6 h
// ---------------------------------------------------------------------------
test('(f) empty queue with ALERT pool → one [noncq-empty] then none within 6 h', () => {
  const q = mkTmp('noncq-q-');
  const work = mkTmp('noncq-w-');
  const rails = makeRails(work);
  const fleet = makeFleetBin(work);
  const pace = writePace(work, [paceRow({ used_pct: 45, waste_pct_if_unused: 55 })]);

  let d = drain(q, pace, rails.dir, fleet.bin, [], {
    AUTOPILOT_NONCQ_REPORT_TO: 'ns/courier/pm-bot',
  });
  assert.equal(d.status, 0, d.stderr);
  let out = JSON.parse(d.stdout);
  assert.equal(out.empty_reported.length, 1);
  assert.equal(out.empty_reported[0].engine, 'grok');
  assert.equal(out.empty_reported[0].waste_pct_if_unused, 55);
  const log1 = fs.readFileSync(fleet.log, 'utf8');
  assert.match(log1, /\[noncq-empty\] grok waste_pct_if_unused=55/);

  // within 6 h
  d = drain(q, pace, rails.dir, fleet.bin, [], {
    AUTOPILOT_NONCQ_REPORT_TO: 'ns/courier/pm-bot',
    AUTOPILOT_NOW: new Date(NOW_MS + 60 * 60 * 1000).toISOString(),
  });
  out = JSON.parse(d.stdout);
  assert.equal(out.empty_reported.length, 0);
  assert.ok(out.empty_suppressed.includes('grok'));
});

// ---------------------------------------------------------------------------
// (g) --dry-run changes no file
// ---------------------------------------------------------------------------
test('(g) --dry-run changes no file and spawns nothing', () => {
  const q = mkTmp('noncq-q-');
  const work = mkTmp('noncq-w-');
  const rails = makeRails(work);
  const fleet = makeFleetBin(work);
  const brief = briefFile(work);
  // prefer two engines so a buggy dry-run could report the same id twice
  const add = cli(['add', '--lane', 'ns/courier/lane-a', '--kind', 'research', '--brief', brief, '--accept', 'ok', '--prefer', 'grok,glm'], {
    AUTOPILOT_NONCQ_DIR: q, AUTOPILOT_NONCQ_RAIL_DIR: rails.dir, AUTOPILOT_FLEET_BIN: fleet.bin,
  });
  const id = add.stdout.trim();
  const beforeTree = snapshotTree(q);
  const pace = writePace(work, [paceRow(), paceRow({ pool: 'glm' })], 'pace-multi.json');

  const d = drain(q, pace, rails.dir, fleet.bin, ['--dry-run']);
  assert.equal(d.status, 0, d.stderr);
  const out = JSON.parse(d.stdout);
  assert.equal(out.dispatched.length, 1, 'one item must not be reported for two engines in one dry-run');
  assert.equal(out.dispatched[0].id, id);
  assert.equal(fs.existsSync(path.join(q, 'items', id, 'assembled-prompt.md')), false);
  assert.equal(fs.existsSync(path.join(q, 'items', id, 'rail.exit')), false);
  assert.equal(fs.existsSync(fleet.log), false);
  assertTreeUnchanged(beforeTree, snapshotTree(q), 'dry-run queue tree');
});

// Dry-run on a missing queue root must not create directories.
test('(g2) --dry-run on missing queue root creates nothing', () => {
  const q = path.join(mkTmp('noncq-missing-'), 'no-such-queue');
  const work = mkTmp('noncq-w-');
  const rails = makeRails(work);
  const fleet = makeFleetBin(work);
  assert.equal(fs.existsSync(q), false);
  const pace = writePace(work, [paceRow()]);
  const d = drain(q, pace, rails.dir, fleet.bin, ['--dry-run']);
  assert.equal(d.status, 0, d.stderr);
  assert.equal(fs.existsSync(q), false, 'dry-run must not call ensureQueue');
});

// ---------------------------------------------------------------------------
// (h) null-model engine skipped
// ---------------------------------------------------------------------------
test('(h) null-model engine (agyclaude) skipped with stderr note', () => {
  const q = mkTmp('noncq-q-');
  const work = mkTmp('noncq-w-');
  const rails = makeRails(work);
  const fleet = makeFleetBin(work);
  const brief = briefFile(work);
  const add = cli(['add', '--lane', 'ns/courier/lane-a', '--kind', 'research', '--brief', brief, '--accept', 'ok', '--prefer', 'agyclaude'], {
    AUTOPILOT_NONCQ_DIR: q, AUTOPILOT_NONCQ_RAIL_DIR: rails.dir, AUTOPILOT_FLEET_BIN: fleet.bin,
  });
  assert.equal(add.status, 0, add.stderr);
  const pace = writePace(work, [paceRow({ pool: 'agyclaude' })]);
  const poolsFixture = path.join(work, 'pools.json');
  write(poolsFixture, JSON.stringify({
    agyclaude: { key: 'agyclaude', runner: 'agy', model: null, max_parallel: 2 },
  }, null, 2));
  const d = drain(q, pace, rails.dir, fleet.bin, [], { AUTOPILOT_NONCQ_POOLS: poolsFixture });
  assert.equal(d.status, 0, d.stderr);
  const out = JSON.parse(d.stdout);
  assert.equal(out.dispatched.length, 0);
  assert.ok(out.skipped_null_model.includes('agyclaude'));
  assert.match(d.stderr, /null|not verified/i);
  const item = JSON.parse(fs.readFileSync(path.join(q, 'items', add.stdout.trim(), 'item.json'), 'utf8'));
  assert.equal(item.state, 'queued');
});

// ---------------------------------------------------------------------------
// (i) expired items never dispatched
// ---------------------------------------------------------------------------
test('(i) expired items never dispatched', () => {
  const q = mkTmp('noncq-q-');
  const work = mkTmp('noncq-w-');
  const rails = makeRails(work);
  const fleet = makeFleetBin(work);
  const brief = briefFile(work);

  const add = cli([
    'add', '--lane', 'ns/courier/lane-a', '--kind', 'research', '--brief', brief,
    '--accept', 'ok', '--prefer', 'grok', '--expires', '1h',
  ], {
    AUTOPILOT_NONCQ_DIR: q, AUTOPILOT_NONCQ_RAIL_DIR: rails.dir, AUTOPILOT_FLEET_BIN: fleet.bin,
    AUTOPILOT_NOW: NOW,
  });
  assert.equal(add.status, 0, add.stderr);
  const id = add.stdout.trim();
  const pace = writePace(work, [paceRow()]);

  // 2 h later → expired
  const d = drain(q, pace, rails.dir, fleet.bin, [], {
    AUTOPILOT_NOW: new Date(NOW_MS + 2 * 60 * 60 * 1000).toISOString(),
  });
  assert.equal(d.status, 0, d.stderr);
  const out = JSON.parse(d.stdout);
  assert.ok(out.expired.includes(id));
  assert.equal(out.dispatched.length, 0);
  const item = JSON.parse(fs.readFileSync(path.join(q, 'items', id, 'item.json'), 'utf8'));
  assert.equal(item.state, 'expired');
});

// ---------------------------------------------------------------------------
// (j) reap before expiry: finished dispatched past expires_at → reaped, not expired
// ---------------------------------------------------------------------------
test('(j) finished dispatched past expires_at is reaped and lane notified, not expired', () => {
  const q = mkTmp('noncq-q-');
  const work = mkTmp('noncq-w-');
  const rails = makeRails(work);
  const fleet = makeFleetBin(work);
  const brief = briefFile(work);

  const add = cli([
    'add', '--lane', 'ns/courier/lane-a', '--kind', 'research', '--brief', brief,
    '--accept', 'ok', '--prefer', 'grok', '--expires', '1h',
  ], {
    AUTOPILOT_NONCQ_DIR: q, AUTOPILOT_NONCQ_RAIL_DIR: rails.dir, AUTOPILOT_FLEET_BIN: fleet.bin,
    AUTOPILOT_NOW: NOW,
  });
  assert.equal(add.status, 0, add.stderr);
  const id = add.stdout.trim();
  const pace = writePace(work, [paceRow()]);

  let d = drain(q, pace, rails.dir, fleet.bin, [], { AUTOPILOT_NOW: NOW });
  assert.equal(d.status, 0, d.stderr);
  assert.equal(JSON.parse(d.stdout).dispatched.length, 1);
  assert.ok(waitFor(() => fs.existsSync(path.join(q, 'items', id, 'rail.exit')), 8000));

  // 2 h later: past expires_at, but rail.exit is present → must reap, not expire
  d = drain(q, pace, rails.dir, fleet.bin, [], {
    AUTOPILOT_NOW: new Date(NOW_MS + 2 * 60 * 60 * 1000).toISOString(),
  });
  assert.equal(d.status, 0, d.stderr);
  const out = JSON.parse(d.stdout);
  assert.equal(out.expired.includes(id), false, 'finished dispatched must not be marked expired');
  assert.ok(out.reaped.some((r) => r.id === id), 'must be reaped');
  assert.ok(out.notified.some((n) => n.ids.includes(id)), 'lane must be notified');
  const item = JSON.parse(fs.readFileSync(path.join(q, 'items', id, 'item.json'), 'utf8'));
  assert.equal(item.state, 'done');
});

// ---------------------------------------------------------------------------
// (k) still-running dispatched past expires_at still counts toward max_parallel
// ---------------------------------------------------------------------------
test('(k) still-running dispatched past expires_at still counts toward max_parallel', () => {
  const q = mkTmp('noncq-q-');
  const work = mkTmp('noncq-w-');
  const rails = makeRails(work);
  const fleet = makeFleetBin(work);
  const brief = briefFile(work);

  // glm max_parallel = 2
  const ids = [];
  for (let i = 0; i < 3; i += 1) {
    const r = cli([
      'add', '--lane', 'ns/courier/lane-a', '--kind', 'research', '--brief', brief,
      '--accept', 'ok', '--prefer', 'glm', '--expires', '1h',
    ], {
      AUTOPILOT_NONCQ_DIR: q,
      AUTOPILOT_NONCQ_RAIL_DIR: rails.dir,
      AUTOPILOT_FLEET_BIN: fleet.bin,
      AUTOPILOT_NOW: new Date(NOW_MS + i * 1000).toISOString(),
    });
    assert.equal(r.status, 0, r.stderr);
    ids.push(r.stdout.trim());
  }

  // Mark first two as still-running dispatched (no rail.exit), past expires_at once NOW advances.
  for (const id of ids.slice(0, 2)) {
    const dir = path.join(q, 'items', id);
    const item = JSON.parse(fs.readFileSync(path.join(dir, 'item.json'), 'utf8'));
    item.state = 'dispatched';
    item.result = { status: 'dispatched', path: null, run_id: `pre-${id}`, engine: 'glm', finished_at: null };
    fs.writeFileSync(path.join(dir, 'item.json'), `${JSON.stringify(item, null, 2)}\n`);
    fs.writeFileSync(path.join(dir, 'receipt.json'), JSON.stringify({ engine: 'glm', run_id: `pre-${id}` }));
  }

  const pace = writePace(work, [paceRow({ pool: 'glm' })]);
  const later = new Date(NOW_MS + 2 * 60 * 60 * 1000).toISOString();
  const d = drain(q, pace, rails.dir, fleet.bin, [], { AUTOPILOT_NOW: later });
  assert.equal(d.status, 0, d.stderr);
  const out = JSON.parse(d.stdout);
  // Two still-running dispatched fill max_parallel=2 → no new dispatch
  assert.equal(out.dispatched.length, 0, 'in-flight past expires_at must still fill max_parallel');
  // The two dispatched must not be expired; the third queued one is past expires_at → expired
  assert.equal(out.expired.includes(ids[0]), false);
  assert.equal(out.expired.includes(ids[1]), false);
  assert.ok(out.expired.includes(ids[2]), 'queued past expires_at must expire');
  for (const id of ids.slice(0, 2)) {
    const item = JSON.parse(fs.readFileSync(path.join(q, 'items', id, 'item.json'), 'utf8'));
    assert.equal(item.state, 'dispatched');
  }
  const queued = JSON.parse(fs.readFileSync(path.join(q, 'items', ids[2], 'item.json'), 'utf8'));
  assert.equal(queued.state, 'expired');
});

// review-seat1 happy path smoke (diff+spec required)
test('review-seat1 add+drain reaps findings into result.md', () => {
  const q = mkTmp('noncq-q-');
  const work = mkTmp('noncq-w-');
  const rails = makeRails(work);
  const fleet = makeFleetBin(work);
  const brief = briefFile(work);
  const diff = path.join(work, 'd.patch');
  const spec = path.join(work, 's.md');
  write(diff, '--- a\n+++ b\n');
  write(spec, 'acceptance\n');
  const add = cli([
    'add', '--lane', 'ns/courier/lane-a', '--kind', 'review-seat1', '--brief', brief,
    '--accept', 'verdict present', '--prefer', 'grok', '--diff', diff, '--spec', spec,
  ], {
    AUTOPILOT_NONCQ_DIR: q, AUTOPILOT_NONCQ_RAIL_DIR: rails.dir, AUTOPILOT_FLEET_BIN: fleet.bin,
  });
  assert.equal(add.status, 0, add.stderr);
  const id = add.stdout.trim();
  assert.ok(fs.existsSync(path.join(q, 'items', id, 'diff.patch')));
  assert.ok(fs.existsSync(path.join(q, 'items', id, 'spec.md')));
  const pace = writePace(work, [paceRow()]);
  drain(q, pace, rails.dir, fleet.bin);
  assert.ok(waitFor(() => fs.existsSync(path.join(q, 'items', id, 'rail.exit')), 8000));
  const d = drain(q, pace, rails.dir, fleet.bin);
  assert.equal(d.status, 0, d.stderr);
  const item = JSON.parse(fs.readFileSync(path.join(q, 'items', id, 'item.json'), 'utf8'));
  assert.equal(item.state, 'done');
  const body = fs.readFileSync(item.result.path, 'utf8');
  assert.match(body, /F1/);
});

// ---------------------------------------------------------------------------
// W1: EXIT trap must exist before endpoints are sourced
// ---------------------------------------------------------------------------
test('(trap-order) load-endpoints-env.sh that exits still records rail.exit and is reaped', () => {
  const q = mkTmp('noncq-q-');
  const work = mkTmp('noncq-w-');
  const rails = makeRails(work);
  // Stub that kills the shell before the rail runs.
  write(rails.loadEnv, '#!/usr/bin/env bash\nexit 7\n', 0o755);
  const fleet = makeFleetBin(work);
  const brief = briefFile(work);
  const add = cli(['add', '--lane', 'ns/courier/lane-a', '--kind', 'research', '--brief', brief, '--accept', 'ok', '--prefer', 'glm'], {
    AUTOPILOT_NONCQ_DIR: q, AUTOPILOT_NONCQ_RAIL_DIR: rails.dir, AUTOPILOT_FLEET_BIN: fleet.bin,
  });
  assert.equal(add.status, 0, add.stderr);
  const id = add.stdout.trim();
  const pace = writePace(work, [paceRow({ pool: 'glm' })]);
  let d = drain(q, pace, rails.dir, fleet.bin, [], { AUTOPILOT_NOW: new Date(NOW_MS + 10_000).toISOString() });
  assert.equal(d.status, 0, d.stderr);
  assert.equal(JSON.parse(d.stdout).dispatched.length, 1);
  const exitFile = path.join(q, 'items', id, 'rail.exit');
  assert.ok(waitFor(() => fs.existsSync(exitFile), 8000), 'rail.exit must be written even when sourcing exits');
  assert.notEqual(fs.readFileSync(exitFile, 'utf8').trim(), '0');
  d = drain(q, pace, rails.dir, fleet.bin, [], { AUTOPILOT_NOW: new Date(NOW_MS + 11_000).toISOString() });
  assert.equal(d.status, 0, d.stderr);
  const item = JSON.parse(fs.readFileSync(path.join(q, 'items', id, 'item.json'), 'utf8'));
  assert.notEqual(item.state, 'dispatched', 'item must be reaped, not stuck dispatched');
});

// ---------------------------------------------------------------------------
// (1) inputs stay on disk; assembled prompt is size-gated; stdin ceiling is terminal
// ---------------------------------------------------------------------------
test('(1) inputs listed by path, oversized prompt refused, agy_stdin_ceiling is terminal', () => {
  const q = mkTmp('noncq-q-');
  const work = mkTmp('noncq-w-');
  const rails = makeRails(work);
  const fleet = makeFleetBin(work);
  const envBase = {
    AUTOPILOT_NONCQ_DIR: q,
    AUTOPILOT_NONCQ_RAIL_DIR: rails.dir,
    AUTOPILOT_FLEET_BIN: fleet.bin,
  };
  const brief = briefFile(work, `${VALID_BRIEF_HEADER}\n\nShort brief.\n`);
  const inputBody = 'SECRET_LEDGER_BODY_DO_NOT_INLINE\n';
  const input = path.join(work, 'ledger.md');
  write(input, inputBody);
  const sha = crypto.createHash('sha256').update(inputBody).digest('hex');

  const add = cli([
    'add', '--lane', 'ns/courier/lane-a', '--kind', 'research', '--brief', brief,
    '--accept', 'cites the ledger', '--prefer', 'grok', '--input', input,
  ], envBase);
  assert.equal(add.status, 0, add.stderr);
  const id = add.stdout.trim();
  const pace = writePace(work, [paceRow()]);
  const d = drain(q, pace, rails.dir, fleet.bin);
  assert.equal(d.status, 0, d.stderr);
  assert.equal(JSON.parse(d.stdout).dispatched.length, 1);
  const promptPath = path.join(q, 'items', id, 'assembled-prompt.md');
  assert.ok(fs.existsSync(promptPath), 'assembled prompt must exist after dispatch');
  const prompt = fs.readFileSync(promptPath, 'utf8');
  const abs = path.join(q, 'items', id, 'inputs', 'ledger.md');
  assert.equal(prompt.includes('SECRET_LEDGER_BODY_DO_NOT_INLINE'), false, 'input bytes must not be inlined');
  assert.ok(prompt.includes(abs), `prompt must list absolute path ${abs}`);
  assert.ok(prompt.includes(`bytes: ${Buffer.byteLength(inputBody)}`), 'prompt must list byte size');
  assert.ok(prompt.includes(`sha256: ${sha}`), 'prompt must list sha256');
  assert.match(prompt, /read-only/);
  assert.match(prompt, /file tools/);
  assert.equal(fs.readFileSync(abs, 'utf8'), inputBody);
  assert.ok(waitFor(() => fs.existsSync(path.join(q, 'items', id, 'rail.exit')), 8000));

  // A large input is accepted: only the listing is measured, not the file body.
  const qBigIn = mkTmp('noncq-q-bigin-');
  const bigInput = path.join(work, 'big-ledger.md');
  write(bigInput, `L${'x'.repeat(199999)}`);
  const addBigIn = cli([
    'add', '--lane', 'ns/courier/lane-a', '--kind', 'research', '--brief', brief,
    '--accept', 'ok', '--prefer', 'grok', '--input', bigInput,
  ], { ...envBase, AUTOPILOT_NONCQ_DIR: qBigIn });
  assert.equal(addBigIn.status, 0, addBigIn.stderr);

  // Brief alone over the 150000-byte gate is refused and leaves no item.
  const bigBrief = path.join(work, 'big-brief.md');
  write(bigBrief, `${VALID_BRIEF_HEADER}\n\n${'B'.repeat(150001)}`);
  const before = fs.readdirSync(path.join(q, 'items')).sort();
  const badBrief = cli([
    'add', '--lane', 'ns/courier/lane-a', '--kind', 'research', '--brief', bigBrief,
    '--accept', 'ok', '--prefer', 'grok',
  ], envBase);
  assert.equal(badBrief.status, 2, badBrief.stderr);
  assert.match(badBrief.stderr, /150000/);
  assert.deepEqual(fs.readdirSync(path.join(q, 'items')).sort(), before);

  // review-seat1 counts diff and spec bytes toward the same gate.
  const bigDiff = path.join(work, 'big.patch');
  write(bigDiff, 'D'.repeat(160000));
  const spec = path.join(work, 'spec.md');
  write(spec, 'spec\n');
  const badReview = cli([
    'add', '--lane', 'ns/courier/lane-a', '--kind', 'review-seat1', '--brief', brief,
    '--accept', 'ok', '--prefer', 'grok', '--diff', bigDiff, '--spec', spec,
  ], envBase);
  assert.equal(badReview.status, 2, badReview.stderr);
  assert.match(badReview.stderr, /150000/);
  assert.deepEqual(fs.readdirSync(path.join(q, 'items')).sort(), before);

  // agy_stdin_ceiling on stderr is terminal: one attempt, no requeue.
  const qCeil = mkTmp('noncq-q-ceil-');
  const ceilRails = mkTmp('noncq-ceil-rails-');
  const author = path.join(ceilRails, 'dispatch-author.sh');
  write(author, `#!/usr/bin/env bash
echo 'agy-stream-json.js: agy_stdin_ceiling: encoded prompt over stdin ceiling' >&2
echo '{"runner":"stub","model":"stub","status":"runner_failed","raw_log":null,"error":"agy_stdin_ceiling"}'
exit 3
`, 0o755);
  fs.chmodSync(author, 0o755);
  const addCeil = cli([
    'add', '--lane', 'ns/courier/lane-a', '--kind', 'research', '--brief', brief,
    '--accept', 'ok', '--prefer', 'agy',
  ], {
    ...envBase,
    AUTOPILOT_NONCQ_DIR: qCeil,
    AUTOPILOT_NONCQ_RAIL_DIR: ceilRails,
    AUTOPILOT_NOW: new Date(NOW_MS + 120_000).toISOString(),
  });
  assert.equal(addCeil.status, 0, addCeil.stderr);
  const idCeil = addCeil.stdout.trim();
  const paceAgy = writePace(work, [paceRow({ pool: 'agy', waste_pct_if_unused: 9 })], 'pace-ceil.json');
  let cd = drain(qCeil, paceAgy, ceilRails, fleet.bin, [], {
    AUTOPILOT_NOW: new Date(NOW_MS + 121_000).toISOString(),
  });
  assert.equal(cd.status, 0, cd.stderr);
  assert.equal(JSON.parse(cd.stdout).dispatched.filter((x) => x.id === idCeil).length, 1);
  assert.ok(waitFor(() => fs.existsSync(path.join(qCeil, 'items', idCeil, 'rail.exit')), 8000));
  cd = drain(qCeil, paceAgy, ceilRails, fleet.bin, [], {
    AUTOPILOT_NOW: new Date(NOW_MS + 122_000).toISOString(),
  });
  assert.equal(cd.status, 0, cd.stderr);
  const reapOut = JSON.parse(cd.stdout);
  assert.equal(reapOut.requeued.includes(idCeil), false, 'stdin ceiling must not requeue');
  const ceilItem = JSON.parse(fs.readFileSync(path.join(qCeil, 'items', idCeil, 'item.json'), 'utf8'));
  assert.equal(ceilItem.state, 'failed');
  assert.equal(ceilItem.attempts, 1);
  cd = drain(qCeil, paceAgy, ceilRails, fleet.bin, [], {
    AUTOPILOT_NOW: new Date(NOW_MS + 123_000).toISOString(),
  });
  assert.equal(JSON.parse(cd.stdout).dispatched.filter((x) => x.id === idCeil).length, 0);
});

// ---------------------------------------------------------------------------
// (2) same basename inputs must not overwrite each other
// ---------------------------------------------------------------------------
test('(2) duplicate input basenames are refused at add', () => {
  const q = mkTmp('noncq-q-');
  const work = mkTmp('noncq-w-');
  const fleet = makeFleetBin(work);
  const brief = briefFile(work);
  const env = { AUTOPILOT_NONCQ_DIR: q, AUTOPILOT_FLEET_BIN: fleet.bin };
  const a = path.join(work, 'one', 'ledger.md');
  const b = path.join(work, 'two', 'ledger.md');
  write(a, 'alpha-ledger\n');
  write(b, 'beta-ledger\n');
  const r = cli([
    'add', '--lane', 'ns/courier/lane-a', '--kind', 'research', '--brief', brief,
    '--accept', 'ok', '--prefer', 'grok', '--input', a, '--input', b,
  ], env);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /ledger\.md/);
  const itemsRoot = path.join(q, 'items');
  const names = fs.existsSync(itemsRoot) ? fs.readdirSync(itemsRoot) : [];
  assert.deepEqual(names, []);

  const notes = path.join(work, 'notes.txt');
  write(notes, 'notes\n');
  const ok = cli([
    'add', '--lane', 'ns/courier/lane-a', '--kind', 'research', '--brief', brief,
    '--accept', 'ok', '--prefer', 'grok', '--input', a, '--input', notes,
  ], env);
  assert.equal(ok.status, 0, ok.stderr);
  const id = ok.stdout.trim();
  assert.equal(fs.readFileSync(path.join(q, 'items', id, 'inputs', 'ledger.md'), 'utf8'), 'alpha-ledger\n');
  assert.equal(fs.readFileSync(path.join(q, 'items', id, 'inputs', 'notes.txt'), 'utf8'), 'notes\n');
});

// ---------------------------------------------------------------------------
// (3) needs-shell is stored, listed, and not handed to an agy runner
// ---------------------------------------------------------------------------
test('(3) --needs-shell is stored, listed, and never assigned to an agy runner', () => {
  const q = mkTmp('noncq-q-');
  const work = mkTmp('noncq-w-');
  const rails = makeRails(work);
  const fleet = makeFleetBin(work);
  const brief = briefFile(work);
  const env = {
    AUTOPILOT_NONCQ_DIR: q,
    AUTOPILOT_NONCQ_RAIL_DIR: rails.dir,
    AUTOPILOT_FLEET_BIN: fleet.bin,
  };

  const add = cli([
    'add', '--lane', 'ns/courier/lane-a', '--kind', 'research', '--brief', brief,
    '--accept', 'sha256 matches', '--prefer', 'agy,grok', '--needs-shell',
  ], env);
  assert.equal(add.status, 0, add.stderr);
  const id = add.stdout.trim();
  const item = JSON.parse(fs.readFileSync(path.join(q, 'items', id, 'item.json'), 'utf8'));
  assert.equal(item.needs_shell, true);

  const plain = cli([
    'add', '--lane', 'ns/courier/lane-a', '--kind', 'research', '--brief', brief,
    '--accept', 'ok', '--prefer', 'agy',
  ], { ...env, AUTOPILOT_NOW: new Date(NOW_MS + 1000).toISOString() });
  assert.equal(plain.status, 0, plain.stderr);
  const plainId = plain.stdout.trim();
  const plainItem = JSON.parse(fs.readFileSync(path.join(q, 'items', plainId, 'item.json'), 'utf8'));
  assert.equal(plainItem.needs_shell, false);

  const listed = cli(['list'], env);
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, new RegExp(`${id}\\tqueued\\tresearch\\tns/courier/lane-a\\tprefer=agy,grok\\tneeds_shell=true`));
  assert.match(listed.stdout, new RegExp(`${plainId}\\tqueued\\tresearch\\tns/courier/lane-a\\tprefer=agy\\tneeds_shell=false`));
  const listedJson = JSON.parse(cli(['list', '--json'], env).stdout);
  assert.equal(listedJson.items.find((it) => it.id === id).needs_shell, true);

  const paceAgy = writePace(work, [paceRow({ pool: 'agy' })], 'pace-agy-only.json');
  let d = drain(q, paceAgy, rails.dir, fleet.bin, [], {
    AUTOPILOT_NOW: new Date(NOW_MS + 5000).toISOString(),
  });
  assert.equal(d.status, 0, d.stderr);
  const out = JSON.parse(d.stdout);
  assert.deepEqual(out.dispatched.map((x) => x.id), [plainId], 'agy must take the plain item only');
  assert.equal(out.dispatched[0].engine, 'agy');
  const still = JSON.parse(fs.readFileSync(path.join(q, 'items', id, 'item.json'), 'utf8'));
  assert.equal(still.state, 'queued');
  assert.ok(waitFor(() => fs.existsSync(path.join(q, 'items', plainId, 'rail.exit')), 8000));

  const paceGrok = writePace(work, [paceRow()], 'pace-grok-only.json');
  d = drain(q, paceGrok, rails.dir, fleet.bin, [], {
    AUTOPILOT_NOW: new Date(NOW_MS + 6000).toISOString(),
  });
  assert.equal(d.status, 0, d.stderr);
  const hit = JSON.parse(d.stdout).dispatched.find((x) => x.id === id);
  assert.ok(hit, 'a qualifying non-agy engine from prefer must take the item');
  assert.equal(hit.engine, 'grok');
  assert.ok(waitFor(() => fs.existsSync(path.join(q, 'items', id, 'rail.exit')), 8000));
});

// ---------------------------------------------------------------------------
// (4) completion notice uploads a 0640 copy and cites the sha
// ---------------------------------------------------------------------------
test('(4) notify uploads share/result.md and puts ref= next to the path', () => {
  const work = mkTmp('noncq-w-');
  const rails = makeRails(work, { authorRawContent: 'SHARE_ME\n' });
  const brief = briefFile(work);
  const up = makeUploadFleet(work, { uploadExit: 0 });

  const q = mkTmp('noncq-q-');
  const add = cli([
    'add', '--lane', 'ns/courier/lane-a', '--kind', 'draft', '--brief', brief,
    '--accept', 'ok', '--prefer', 'grok',
  ], {
    AUTOPILOT_NONCQ_DIR: q,
    AUTOPILOT_NONCQ_RAIL_DIR: rails.dir,
    AUTOPILOT_FLEET_BIN: up.bin,
  });
  assert.equal(add.status, 0, add.stderr);
  const id = add.stdout.trim();
  const pace = writePace(work, [paceRow()]);
  let d = drain(q, pace, rails.dir, up.bin);
  assert.equal(JSON.parse(d.stdout).dispatched.length, 1);
  assert.ok(waitFor(() => fs.existsSync(path.join(q, 'items', id, 'rail.exit')), 8000));
  d = drain(q, pace, rails.dir, up.bin);
  assert.equal(d.status, 0, d.stderr);
  const resultPath = path.join(q, 'items', id, 'result.md');
  const share = path.join(q, 'items', id, 'share', 'result.md');
  assert.equal(fs.readFileSync(resultPath, 'utf8'), 'SHARE_ME\n');
  assert.ok(fs.existsSync(share), 'share copy must exist');
  assert.equal(fs.statSync(share).mode & 0o777, 0o640);
  assert.equal(fs.readFileSync(share, 'utf8'), 'SHARE_ME\n');
  const args = fs.readFileSync(up.nul).toString('utf8').split('\0').filter((s) => s.length > 0);
  const at = args.indexOf('upload');
  assert.ok(at >= 0, 'fleet upload must be invoked');
  assert.equal(args[at + 1], share);
  assert.equal(args[at + 2], '--name');
  assert.equal(args[at + 3], `${id}-result.md`);
  assert.equal(args[at + 4], '--summary');
  assert.equal(args[at + 5], `${id} done`);
  const msg = fs.readFileSync(up.msgLog, 'utf8');
  assert.ok(msg.includes(`${id} done ${resultPath} ref=${up.sha}`), msg);

  const failFleet = makeUploadFleet(work, { uploadExit: 1 });
  const q2 = mkTmp('noncq-q2-');
  const add2 = cli([
    'add', '--lane', 'ns/courier/lane-b', '--kind', 'draft', '--brief', brief,
    '--accept', 'ok', '--prefer', 'grok',
  ], {
    AUTOPILOT_NONCQ_DIR: q2,
    AUTOPILOT_NONCQ_RAIL_DIR: rails.dir,
    AUTOPILOT_FLEET_BIN: failFleet.bin,
    AUTOPILOT_NOW: new Date(NOW_MS + 30_000).toISOString(),
  });
  assert.equal(add2.status, 0, add2.stderr);
  const id2 = add2.stdout.trim();
  const pace2 = writePace(work, [paceRow()], 'pace-up-fail.json');
  drain(q2, pace2, rails.dir, failFleet.bin, [], {
    AUTOPILOT_NOW: new Date(NOW_MS + 30_000).toISOString(),
  });
  assert.ok(waitFor(() => fs.existsSync(path.join(q2, 'items', id2, 'rail.exit')), 8000));
  const d2 = drain(q2, pace2, rails.dir, failFleet.bin, [], {
    AUTOPILOT_NOW: new Date(NOW_MS + 31_000).toISOString(),
  });
  assert.equal(d2.status, 0, d2.stderr);
  const result2 = path.join(q2, 'items', id2, 'result.md');
  const msg2 = fs.readFileSync(failFleet.msgLog, 'utf8');
  assert.ok(msg2.includes(`${id2} done ${result2} upload_failed`), msg2);
  assert.equal(msg2.includes('ref='), false);
  const item2 = JSON.parse(fs.readFileSync(path.join(q2, 'items', id2, 'item.json'), 'utf8'));
  assert.equal(item2.notified, true);
  assert.equal(fs.statSync(path.join(q2, 'items', id2, 'share', 'result.md')).mode & 0o777, 0o640);
});

test('(4b) upload failure notice names the sanitized fleet reason', () => {
  const work = mkTmp('noncq-w-');
  const rails = makeRails(work, { authorRawContent: 'SHARE_ME\n' });
  const brief = briefFile(work);
  const fleet = makeUploadFleet(work, {
    uploadExit: 1,
    uploadStderr: 'fleet upload: refused: unattributed (x y)',
  });
  const q = mkTmp('noncq-q-');
  const add = cli([
    'add', '--lane', 'ns/courier/lane-a', '--kind', 'draft', '--brief', brief,
    '--accept', 'ok', '--prefer', 'grok',
  ], {
    AUTOPILOT_NONCQ_DIR: q,
    AUTOPILOT_NONCQ_RAIL_DIR: rails.dir,
    AUTOPILOT_FLEET_BIN: fleet.bin,
  });
  assert.equal(add.status, 0, add.stderr);
  const id = add.stdout.trim();
  const pace = writePace(work, [paceRow()], 'pace-reason.json');
  drain(q, pace, rails.dir, fleet.bin);
  assert.ok(waitFor(() => fs.existsSync(path.join(q, 'items', id, 'rail.exit')), 8000));
  const d = drain(q, pace, rails.dir, fleet.bin);
  assert.equal(d.status, 0, d.stderr);
  const result = path.join(q, 'items', id, 'result.md');
  const msg = fs.readFileSync(fleet.msgLog, 'utf8');
  assert.ok(msg.includes(`${id} done ${result} upload_failed:refused:_unattributed_(x_y)`), msg);
});

// ---------------------------------------------------------------------------
// (4c) fleet refuses the 0600 result.md; the 0640 share copy is what is uploaded
// ---------------------------------------------------------------------------
test('(4c) 0600 result.md is handed to fleet upload as a 0640 share copy', () => {
  const work = mkTmp('noncq-w-');
  const rails = makeRails(work, { authorRawContent: 'SHARE_ME\n' });
  const brief = briefFile(work);
  const fleet = makeCredentialModeFleet(work);
  const q = mkTmp('noncq-q-');
  const add = cli([
    'add', '--lane', 'ns/courier/lane-a', '--kind', 'draft', '--brief', brief,
    '--accept', 'ok', '--prefer', 'grok',
  ], {
    AUTOPILOT_NONCQ_DIR: q,
    AUTOPILOT_NONCQ_RAIL_DIR: rails.dir,
    AUTOPILOT_FLEET_BIN: fleet.bin,
  });
  assert.equal(add.status, 0, add.stderr);
  const id = add.stdout.trim();
  const pace = writePace(work, [paceRow()], 'pace-credmode.json');
  let d = drain(q, pace, rails.dir, fleet.bin);
  assert.equal(JSON.parse(d.stdout).dispatched.length, 1);
  assert.ok(waitFor(() => fs.existsSync(path.join(q, 'items', id, 'rail.exit')), 8000));
  d = drain(q, pace, rails.dir, fleet.bin);
  assert.equal(d.status, 0, d.stderr);
  const resultPath = path.join(q, 'items', id, 'result.md');
  const share = path.join(q, 'items', id, 'share', 'result.md');
  // Production reap writes result.md 0600. copyFile keeps that mode; only the
  // share chmod makes the file fleet will accept.
  assert.equal(fs.statSync(resultPath).mode & 0o777, 0o600);
  const msg = fs.readFileSync(fleet.msgLog, 'utf8');
  assert.ok(msg.includes(`${id} done ${resultPath} ref=${fleet.sha}`), msg);
  assert.equal(msg.includes('upload_failed'), false, msg);
  assert.equal(fs.statSync(share).mode & 0o777, 0o640);
});

// ---------------------------------------------------------------------------
// (5) empty report names the suggested source, without scanning other repos
// ---------------------------------------------------------------------------
test('(5) empty report names lane backlog items tagged noncq-ok', () => {
  const q = mkTmp('noncq-q-');
  const work = mkTmp('noncq-w-');
  const rails = makeRails(work);
  const fleet = makeFleetBin(work);
  const pace = writePace(work, [paceRow({ used_pct: 45, waste_pct_if_unused: 55 })]);
  const d = drain(q, pace, rails.dir, fleet.bin, [], {
    AUTOPILOT_NONCQ_REPORT_TO: 'ns/courier/pm-bot',
  });
  assert.equal(d.status, 0, d.stderr);
  const log = fs.readFileSync(fleet.log, 'utf8');
  assert.match(log, /\[noncq-empty\] grok waste_pct_if_unused=55 pool=grok-cli\nlane backlog items tagged `noncq-ok`/);
  assert.equal(log.includes('project/backlog'), false);
  assert.equal(log.includes('/home/'), false);
});

// ---------------------------------------------------------------------------
// (6) needs_shell does not count as eligible for an agy runner's empty report
// ---------------------------------------------------------------------------
test('(6) needs_shell item preferring agy,grok reports [noncq-empty] for agy and is not dispatched', () => {
  const q = mkTmp('noncq-q-');
  const work = mkTmp('noncq-w-');
  const rails = makeRails(work);
  const fleet = makeFleetBin(work);
  const brief = briefFile(work);
  const add = cli([
    'add', '--lane', 'ns/courier/lane-a', '--kind', 'research', '--brief', brief,
    '--accept', 'ok', '--prefer', 'agy,grok', '--needs-shell',
  ], {
    AUTOPILOT_NONCQ_DIR: q,
    AUTOPILOT_NONCQ_RAIL_DIR: rails.dir,
    AUTOPILOT_FLEET_BIN: fleet.bin,
  });
  assert.equal(add.status, 0, add.stderr);
  const id = add.stdout.trim();
  // agy qualifies; grok does not.
  const pace = writePace(work, [paceRow({ pool: 'agy', used_pct: 45, waste_pct_if_unused: 55 })], 'pace-agy-shell.json');
  const d = drain(q, pace, rails.dir, fleet.bin, ['--dry-run']);
  assert.equal(d.status, 0, d.stderr);
  const out = JSON.parse(d.stdout);
  assert.deepEqual(out.qualifying, ['agy']);
  assert.equal(out.dispatched.length, 0, 'agy must not dispatch a needs_shell item');
  assert.equal(out.empty_reported.length, 1);
  assert.equal(out.empty_reported[0].engine, 'agy');
  assert.equal(out.empty_reported[0].waste_pct_if_unused, 55);
  const still = JSON.parse(fs.readFileSync(path.join(q, 'items', id, 'item.json'), 'utf8'));
  assert.equal(still.state, 'queued');
  assert.equal(still.needs_shell, true);
});

// ---------------------------------------------------------------------------
// PM 01M7968P — stale/missing is unknown, not zero; status ok still has quota
// ---------------------------------------------------------------------------
test('a stale quota reading is not treated as 0 / no quota', () => {
  const pools = loadPools();
  // Stale row looks exhausted (used_pct 100). That reading is unknown: it must
  // not qualify by itself and must not cancel a fresh sibling that has headroom.
  const staleLooksExhausted = {
    pool: 'grok-cli',
    class: 'other',
    status: 'ok+stale',
    stale: true,
    hours_to_reset: 6,
    used_pct: 100,
  };
  const missingReading = {
    pool: 'agy',
    class: 'other',
    status: 'no_source',
  };
  const freshHeadroom = {
    pool: 'grok-cli(alias 2)',
    class: 'other',
    status: 'ok',
    stale: false,
    hours_to_reset: 6,
    used_pct: 40,
  };
  const freshAgy = {
    pool: 'agy',
    class: 'other',
    status: 'ok',
    stale: false,
    hours_to_reset: 22.9,
    used_pct: 69,
  };

  const staleOnly = qualifyingEngines(
    { schema: 'capacity.pace/1', rows: [staleLooksExhausted] },
    pools,
  );
  assert.equal(staleOnly.size, 0, 'a stale reading is unknown, not a qualifying quota of 0');

  const missingOnly = qualifyingEngines(
    { schema: 'capacity.pace/1', rows: [missingReading] },
    pools,
  );
  assert.equal(missingOnly.size, 0, 'a missing reading is unknown, not exhausted');

  const combined = qualifyingEngines(
    { schema: 'capacity.pace/1', rows: [staleLooksExhausted, missingReading, freshHeadroom, freshAgy] },
    pools,
  );
  assert.ok(combined.has('grok'), 'stale used_pct 100 must not block the fresh grok headroom row');
  assert.ok(combined.get('grok').waste_pct_if_unused > 0, 'fresh headroom must not be stored as waste 0');
  assert.equal(combined.get('grok').waste_pct_if_unused, 60);
  assert.ok(combined.has('agy'), 'no_source duplicate must not block the fresh agy row');
  assert.equal(combined.get('agy').waste_pct_if_unused, 31);
});

test('root cause: status ok with remaining used_pct is quota, not only ALERT_behind', () => {
  const pools = loadPools();
  // 2026-11-12 23:07 agyclaude(alias 2): in use, 19 points left, 7.7h to reset.
  // Drain required status === ALERT_behind (scripts/noncq.js qualifyingEngines)
  // and dropped this row, so the 23:00 dry-run logged qualifying [].
  const row = {
    pool: 'agyclaude(alias 2)',
    class: 'other',
    status: 'ok',
    stale: false,
    hours_to_reset: 7.7,
    used_pct: 81,
  };
  const got = qualifyingEngines({ schema: 'capacity.pace/1', rows: [row] }, pools);
  assert.ok(got.has('agyclaude'), 'fresh status ok with used_pct 81 must qualify');
  assert.equal(got.get('agyclaude').waste_pct_if_unused, 19);

  const exhausted = qualifyingEngines({
    schema: 'capacity.pace/1',
    rows: [{ ...row, used_pct: 100 }],
  }, pools);
  assert.equal(exhausted.size, 0, 'used_pct 100 is exhausted and does not qualify');

  const unmapped = qualifyingEngines({
    schema: 'capacity.pace/1',
    rows: [{ pool: 'grok', class: 'other', status: 'no_source' }],
  }, pools);
  assert.equal(unmapped.size, 0, 'an unmapped no_source name is not a quota verdict');
});

test('replay 2026-11-12 23:00 pace dry-run dispatches to a pool with quota', () => {
  const pace = path.join(__dirname, 'fixtures', 'noncq-replay', 'pace-2026-11-12T2300.json');
  const raw = JSON.parse(fs.readFileSync(pace, 'utf8'));
  const agyClaude = raw.rows.find((r) => r.pool === 'agyclaude(alias 2)');
  assert.ok(agyClaude, 'fixture must keep the night agyclaude row');
  assert.ok(agyClaude.used_pct < 100, 'that pool still had quota');
  assert.equal(agyClaude.stale, false);
  assert.ok(agyClaude.hours_to_reset < 24);

  const q = mkTmp('noncq-q-');
  const work = mkTmp('noncq-w-');
  const rails = makeRails(work);
  const fleet = makeFleetBin(work);
  const brief = briefFile(work);
  const add = cli([
    'add', '--lane', 'ns/courier/lane-a', '--kind', 'research', '--brief', brief,
    '--accept', 'ok', '--prefer', 'agyclaude,agy,grok,glm',
  ], {
    AUTOPILOT_NONCQ_DIR: q,
    AUTOPILOT_NONCQ_RAIL_DIR: rails.dir,
    AUTOPILOT_FLEET_BIN: fleet.bin,
  });
  assert.equal(add.status, 0, add.stderr);
  const id = add.stdout.trim();
  const before = snapshotTree(q);

  const d = drain(q, pace, rails.dir, fleet.bin, ['--dry-run']);
  assert.equal(d.status, 0, d.stderr);
  const out = JSON.parse(d.stdout);
  assert.ok(out.dispatched.length >= 1, `expected a dispatch, qualifying=${JSON.stringify(out.qualifying)}`);
  assert.equal(out.dispatched[0].id, id);
  assert.equal(out.dispatched[0].engine, 'agyclaude');
  assert.ok(!out.qualifying.includes('grok'), 'stale grok row must not be read as quota');
  const after = snapshotTree(q);
  assertTreeUnchanged(before, after, 'dry-run replay');
});

// ---------------------------------------------------------------------------
// BL-0543 — an idle-quota reading must be current: no waste_pct substitute,
// no rows whose window rolled over, no readings older than the freshness
// windows, and the empty report names the pool the number came from.
// Groups a/b are red on the pre-fix code (it qualified all of these).
// ---------------------------------------------------------------------------
test('bl0543 (a) used_pct null or string with waste_pct_if_unused 100 does not qualify', () => {
  const pools = loadPools();
  for (const used_pct of [null, '99']) {
    const row = paceRow({ used_pct, waste_pct_if_unused: 100 });
    const got = qualifyingEngines({ schema: 'capacity.pace/1', rows: [row] }, pools);
    assert.equal(got.size, 0, `used_pct ${JSON.stringify(used_pct)} must not fall back to waste_pct_if_unused`);
  }
});

test('bl0543 (b) used_pct 0 with a passed reset_at, an old seen_at, or an old generated_at does not qualify', () => {
  const pools = loadPools();
  const now = Date.parse('2026-12-20T08:00:00.000Z');
  const isoAgo = (ms) => new Date(now - ms).toISOString();
  const base = {
    pool: 'grok-cli',
    class: 'standard',
    status: 'ok',
    stale: false,
    used_pct: 0,
    hours_to_reset: 6,
  };

  // reset_at already passed (negative control: a future reset_at still qualifies).
  const resetPassed = qualifyingEngines({
    schema: 'capacity.pace/1',
    rows: [{ ...base, reset_at: isoAgo(3600 * 1000) }],
  }, pools, { now });
  assert.equal(resetPassed.size, 0, 'a row whose reset_at has passed must not qualify');
  const resetAhead = qualifyingEngines({
    schema: 'capacity.pace/1',
    rows: [{ ...base, reset_at: isoAgo(-3600 * 1000) }],
  }, pools, { now });
  assert.equal(resetAhead.size, 1, 'negative control: a fresh row with a future reset_at qualifies');

  // hours_to_reset < 0
  const negativeHours = qualifyingEngines({
    schema: 'capacity.pace/1',
    rows: [{ ...base, hours_to_reset: -0.5 }],
  }, pools, { now });
  assert.equal(negativeHours.size, 0, 'a negative hours_to_reset must not qualify');

  // seen_at older than 24 h (a row without seen_at keeps the stale-flag rule).
  const oldSeen = qualifyingEngines({
    schema: 'capacity.pace/1',
    rows: [{ ...base, seen_at: isoAgo(25 * 3600 * 1000) }],
  }, pools, { now });
  assert.equal(oldSeen.size, 0, 'a seen_at older than 24 h must not qualify');
  const freshSeen = qualifyingEngines({
    schema: 'capacity.pace/1',
    rows: [{ ...base, seen_at: isoAgo(3600 * 1000) }],
  }, pools, { now });
  assert.equal(freshSeen.size, 1, 'negative control: a row with a fresh seen_at qualifies');

  // generated_at older than 1 h → the whole file is not used.
  const staleFile = qualifyingEngines({
    schema: 'capacity.pace/1',
    generated_at: isoAgo(2 * 3600 * 1000),
    rows: [{ ...base }],
  }, pools, { now });
  assert.equal(staleFile.size, 0, 'a file generated over 1 h ago must not qualify any row');
  const freshFile = qualifyingEngines({
    schema: 'capacity.pace/1',
    generated_at: isoAgo(60 * 1000),
    rows: [{ ...base }],
  }, pools, { now });
  assert.equal(freshFile.size, 1, 'negative control: a file generated within the hour qualifies');
});

test('bl0543 (c) a fresh used_pct 99 row leaves 1', () => {
  const pools = loadPools();
  const row = paceRow({ status: 'ok', used_pct: 99, waste_pct_if_unused: 0 });
  const got = qualifyingEngines({ schema: 'capacity.pace/1', rows: [row] }, pools);
  assert.ok(got.has('grok'), 'used_pct 99 still has quota left');
  assert.equal(got.get('grok').waste_pct_if_unused, 1);
});

test('bl0543 (d) a fresh used_pct 0 row still dispatches and the empty report names the pool', () => {
  const q = mkTmp('noncq-q-');
  const work = mkTmp('noncq-w-');
  const rails = makeRails(work);
  const fleet = makeFleetBin(work);
  const brief = briefFile(work);
  const add = cli(['add', '--lane', 'ns/courier/lane-a', '--kind', 'research', '--brief', brief, '--accept', 'ok', '--prefer', 'grok'], {
    AUTOPILOT_NONCQ_DIR: q, AUTOPILOT_NONCQ_RAIL_DIR: rails.dir, AUTOPILOT_FLEET_BIN: fleet.bin,
  });
  assert.equal(add.status, 0, add.stderr);
  const id = add.stdout.trim();
  const pace = writePace(work, [paceRow({ status: 'ok', used_pct: 0 })], 'pace-zero.json');
  const d = drain(q, pace, rails.dir, fleet.bin);
  assert.equal(d.status, 0, d.stderr);
  const out = JSON.parse(d.stdout);
  assert.equal(out.dispatched.length, 1, 'a fresh used_pct 0 row still dispatches');
  assert.equal(out.dispatched[0].id, id);
  assert.ok(waitFor(() => fs.existsSync(path.join(q, 'items', id, 'rail.exit')), 8000));

  // Empty queue: the [noncq-empty] text names the pool the number came from.
  const q2 = mkTmp('noncq-q2-');
  const work2 = mkTmp('noncq-w2-');
  const fleet2 = makeFleetBin(work2);
  const d2 = drain(q2, pace, rails.dir, fleet2.bin, [], {
    AUTOPILOT_NONCQ_REPORT_TO: 'ns/courier/pm-bot',
  });
  assert.equal(d2.status, 0, d2.stderr);
  const out2 = JSON.parse(d2.stdout);
  assert.equal(out2.empty_reported.length, 1);
  assert.equal(out2.empty_reported[0].pool, 'grok-cli');
  const log = fs.readFileSync(fleet2.log, 'utf8');
  assert.match(log, /\[noncq-empty\] grok waste_pct_if_unused=100 pool=grok-cli/);
});

test('bl0543 (e) an alias row with headroom names the alias pool, not the main name', () => {
  const q = mkTmp('noncq-q-');
  const work = mkTmp('noncq-w-');
  const rails = makeRails(work);
  const fleet = makeFleetBin(work);
  // Main row nearly exhausted, alias row has 90 points left.
  const pace = writePace(work, [
    paceRow({ used_pct: 99 }),
    paceRow({ pool: 'grok-cli(alias 2)', used_pct: 10 }),
  ], 'pace-alias.json');
  const d = drain(q, pace, rails.dir, fleet.bin, [], {
    AUTOPILOT_NONCQ_REPORT_TO: 'ns/courier/pm-bot',
  });
  assert.equal(d.status, 0, d.stderr);
  const out = JSON.parse(d.stdout);
  assert.equal(out.empty_reported.length, 1);
  assert.equal(out.empty_reported[0].engine, 'grok');
  assert.equal(out.empty_reported[0].waste_pct_if_unused, 90);
  assert.equal(out.empty_reported[0].pool, 'grok-cli(alias 2)');
  const log = fs.readFileSync(fleet.log, 'utf8');
  assert.match(log, /\[noncq-empty\] grok waste_pct_if_unused=90 pool=grok-cli\(alias 2\)/);
  assert.ok(!log.includes('pool=grok-cli\n'), 'the main pool name must not be reported for an alias row');
});
