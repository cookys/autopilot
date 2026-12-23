#!/usr/bin/env node
'use strict';
// gate-prune-install.test.js — sandboxed runs of scripts/gate-prune-install.sh and
// scripts/gate-prune-daily.sh. The real home and the real systemctl are never touched:
// XDG_CONFIG_HOME / HOME point at a mkdtemp sandbox, and a fake systemctl that only
// records its arguments sits first on PATH. The verify command runs with `env -u TMPDIR`,
// so os.tmpdir() falls back to /tmp, which is a read-only mount in the dispatch sandbox:
// the sandbox root walks up from this file to the first writable ancestor (same pattern
// as gate-prune.test.js).
//   (1) the installed service unit carries an Environment=PATH= line whose first entry is
//       the directory of the node found at install time
//   (2) running the daily wrapper with a clean environment that only carries that unit's
//       PATH line (and --dry-run) does not exit 127
//   (3) with no node on PATH the installer exits non-zero, writes no files and never calls
//       systemctl
//   (4) the daily wrapper with no node on PATH exits 127 with a readable reason
// Negative control: deleting the Environment=PATH= line from the installed unit makes
// test (2) exit 127 again — the assertion is shown failing against the broken unit first.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const INSTALL = path.join(__dirname, 'gate-prune-install.sh');
const DAILY = path.join(__dirname, 'gate-prune-daily.sh');
const NOW = '2026-12-20T00:00:00.000Z';
const HEADER = 'id\towner_repo\tincident\tadded_at\texpires\tenabled\thard_exempt';

// The verify command runs with `env -u TMPDIR`, so os.tmpdir() falls back to /tmp, which is a
// read-only mount in the dispatch sandbox. Walk up from the script location to the first
// writable ancestor and use it as the sandbox root.
function tmpRoot() {
  let dir = __dirname;
  for (;;) {
    try {
      const probe = fs.mkdtempSync(path.join(dir, 'gpi-probe-'));
      fs.rmSync(probe, { recursive: true, force: true });
      return dir;
    } catch { /* not writable here */ }
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('no writable root found above ' + __dirname);
    dir = parent;
  }
}

const ROOT = tmpRoot();
// Sandboxes are created under ROOT with the gpi- prefix; a suite-level after hook removes any
// that survive (a failing test would otherwise leave them in the repo tree).
const SANDBOXES = [];
test.after(() => {
  for (const dir of SANDBOXES) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* already gone */ }
  }
});

let sandboxSeq = 0;
function sandbox() {
  const root = fs.mkdtempSync(path.join(ROOT, 'gate-prune-install-test-'));
  SANDBOXES.push(root);
  // Fake systemctl: records its arguments, never touches the real user services.
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const log = path.join(root, 'systemctl.log');
  fs.writeFileSync(path.join(bin, 'systemctl'),
    '#!/usr/bin/env bash\nprintf \'%s\\n\' "$*" >> ' + JSON.stringify(log) + '\n');
  fs.chmodSync(path.join(bin, 'systemctl'), 0o755);
  const xdg = path.join(root, 'xdg-config');
  fs.mkdirSync(xdg, { recursive: true });
  return { root, bin, log, xdg, unitDir: path.join(xdg, 'systemd', 'user') };
}

// PATH without any node: a fresh directory holding symlinks to only the tools the
// installer / daily wrapper actually use (bash, dirname, mkdir, cat) and no node.
// A fixed /usr/bin:/bin list would go red on hosts where node lives there, so the
// node-free-ness is built, not assumed. Cached and cleaned up with the sandboxes.
let nodeFreeDir = null;
function nodeFreePath() {
  if (nodeFreeDir) return nodeFreeDir;
  const dir = fs.mkdtempSync(path.join(ROOT, 'gpi-nodefree-'));
  SANDBOXES.push(dir);
  for (const tool of ['bash', 'dirname', 'mkdir', 'cat']) {
    const real = spawnSync('bash', ['-c', 'command -v ' + tool], { encoding: 'utf8' }).stdout.trim();
    assert.ok(real, 'no ' + tool + ' on this machine to seed the node-free PATH with');
    fs.symlinkSync(real, path.join(dir, tool));
  }
  nodeFreeDir = dir;
  return dir;
}

// Run the installer with a fake config dir and the fake systemctl first on PATH, plus any
// extra PATH entries (e.g. the real node directory) the caller wants to expose.
function install(sb, extraPath, args = []) {
  return spawnSync('bash', [INSTALL, ...args], {
    encoding: 'utf8',
    env: {
      PATH: [sb.bin, ...(extraPath ? [extraPath] : []), nodeFreePath()].join(':'),
      HOME: sb.root,
      XDG_CONFIG_HOME: sb.xdg,
    },
  });
}

// Run the daily wrapper with a clean environment carrying only the given PATH, plus the
// sandbox home and an empty registry/events fixture so a real node run exits 0.
function runDaily(sb, envPath) {
  const registry = path.join(sb.root, 'empty.tsv');
  fs.writeFileSync(registry, HEADER + '\n');
  const events = path.join(sb.root, 'empty.jsonl');
  fs.writeFileSync(events, '');
  return spawnSync('bash', [DAILY, '--dry-run', '--registry', registry, '--events', events,
    '--state-dir', path.join(sb.root, 'state'), '--now', NOW], {
    encoding: 'utf8',
    env: { PATH: envPath, HOME: sb.root, XDG_STATE_HOME: path.join(sb.root, 'state-home') },
  });
}

function pathLineOf(unitText) {
  const line = unitText.split('\n').find((l) => l.startsWith('Environment="PATH='));
  assert.ok(line, 'service unit has no Environment="PATH= line:\n' + unitText);
  assert.ok(line.endsWith('"'), 'Environment="PATH= line must close its quote:\n' + unitText);
  return line.slice('Environment="PATH='.length, -1);
}

test('(1) installed service unit carries the install-time node directory in Environment=PATH=', () => {
  const sb = sandbox();
  const realNode = spawnSync('bash', ['-c', 'command -v node'], { encoding: 'utf8' }).stdout.trim();
  assert.ok(realNode, 'no real node on this machine to install with');
  const r = install(sb, path.dirname(realNode));
  assert.equal(r.status, 0, r.stderr);
  const unit = fs.readFileSync(path.join(sb.unitDir, 'gate-prune-daily.service'), 'utf8');
  const entries = pathLineOf(unit).split(':');
  assert.equal(entries[0], path.dirname(realNode), 'first PATH entry must be the node directory');
  assert.deepEqual(entries.slice(1), ['/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin']);
  // The installer must have used the fake systemctl, not the real one.
  const calls = fs.readFileSync(sb.log, 'utf8').trim().split('\n');
  assert.deepEqual(calls, ['--user daemon-reload', '--user enable --now gate-prune-daily.timer']);
});

test('(1-spaces) node in a directory whose name contains a space stays one quoted PATH entry', () => {
  const sb = sandbox();
  const realNode = spawnSync('bash', ['-c', 'command -v node'], { encoding: 'utf8' }).stdout.trim();
  assert.ok(realNode, 'no real node on this machine to install with');
  // Install with a copy of node inside a directory whose name has a space.
  const nodeDir = path.join(sb.root, 'node dir with spaces');
  fs.mkdirSync(nodeDir, { recursive: true });
  fs.copyFileSync(realNode, path.join(nodeDir, 'node'));
  fs.chmodSync(path.join(nodeDir, 'node'), 0o755);
  const r = install(sb, nodeDir);
  assert.equal(r.status, 0, r.stderr);
  const unit = fs.readFileSync(path.join(sb.unitDir, 'gate-prune-daily.service'), 'utf8');
  // The whole PATH assignment must be wrapped in double quotes so systemd does not
  // split on the space; pathLineOf asserts the closing quote, then the raw line must
  // have kept the spaced directory verbatim as the first entry.
  const rawLine = unit.split('\n').find((l) => l.startsWith('Environment="PATH='));
  assert.ok(rawLine, 'service unit has no Environment="PATH= line:\n' + unit);
  assert.equal(rawLine, 'Environment="PATH=' + nodeDir + ':/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"');
  assert.equal(pathLineOf(unit).split(':')[0], nodeDir);
});

test('(2) daily wrapper runs with a clean environment carrying only the unit PATH line', () => {
  const sb = sandbox();
  const realNode = spawnSync('bash', ['-c', 'command -v node'], { encoding: 'utf8' }).stdout.trim();
  assert.ok(realNode, 'no real node on this machine to install with');
  const r = install(sb, path.dirname(realNode));
  assert.equal(r.status, 0, r.stderr);
  const unit = fs.readFileSync(path.join(sb.unitDir, 'gate-prune-daily.service'), 'utf8');
  const d = runDaily(sb, pathLineOf(unit));
  assert.notEqual(d.status, 127, 'daily wrapper must not exit 127 under the unit PATH:\n' + d.stderr);
  assert.equal(d.status, 0, d.stderr);
  assert.match(d.stdout + d.stderr, /using node /, 'dry-run must print which node it uses');
});

test('(2-negative) without the Environment=PATH= line the daily wrapper exits 127', () => {
  const sb = sandbox();
  const realNode = spawnSync('bash', ['-c', 'command -v node'], { encoding: 'utf8' }).stdout.trim();
  assert.ok(realNode, 'no real node on this machine to install with');
  const r = install(sb, path.dirname(realNode));
  assert.equal(r.status, 0, r.stderr);
  const unit = fs.readFileSync(path.join(sb.unitDir, 'gate-prune-daily.service'), 'utf8');
  const broken = unit.split('\n').filter((l) => !l.startsWith('Environment="PATH=')).join('\n');
  assert.ok(!broken.includes('Environment="PATH='), 'negative control fixture must drop the PATH line');
  // The only PATH left is the bare system dirs, which have no node.
  assert.equal(spawnSync('bash', ['-c', 'command -v node'],
    { encoding: 'utf8', env: { PATH: nodeFreePath() } }).stdout.trim(), '',
    'nodeFreePath() must really be node-free');
  const d = runDaily(sb, nodeFreePath());
  assert.equal(d.status, 127, d.stdout + d.stderr);
});

test('(3) no node on PATH: installer exits non-zero, writes nothing, never calls systemctl', () => {
  const sb = sandbox();
  assert.equal(spawnSync('bash', ['-c', 'command -v node'],
    { encoding: 'utf8', env: { PATH: nodeFreePath() } }).stdout.trim(), '',
    'nodeFreePath() must really be node-free');
  const r = install(sb, null);
  assert.notEqual(r.status, 0, 'installer must fail without node');
  assert.match(r.stderr, /node/, 'failure must name node as the cause');
  assert.equal(fs.existsSync(sb.unitDir), false, 'installer must not write any unit files');
  assert.equal(fs.existsSync(sb.log), false, 'installer must not call systemctl');
});

test('(4) daily wrapper without node on PATH exits 127 with a readable reason', () => {
  const sb = sandbox();
  const d = runDaily(sb, nodeFreePath());
  assert.equal(d.status, 127, d.stdout + d.stderr);
  assert.match(d.stderr, /node not found/, d.stderr);
});

test('(3-dry-run) install --dry-run prints the node it would use and writes nothing', () => {
  const sb = sandbox();
  const realNode = spawnSync('bash', ['-c', 'command -v node'], { encoding: 'utf8' }).stdout.trim();
  assert.ok(realNode, 'no real node on this machine to install with');
  const r = install(sb, path.dirname(realNode), ['--dry-run']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp('would use node ' + realNode.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(fs.existsSync(sb.unitDir), false, 'dry-run must not write unit files');
  assert.equal(fs.existsSync(sb.log), false, 'dry-run must not call systemctl');
});
