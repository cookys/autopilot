'use strict';

// Refusal (exit 3) also names disk occupants. Sandbox HOME only; never the real home.
// Run: node --test scripts/lib/disk-guard-occupants.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const GUARD = process.env.DISK_GUARD_TEST_SCRIPT || path.join(__dirname, 'disk-guard.js');

// This file asserts disk-guard's DEFAULT percentage threshold. A supported AUTOPILOT_DISK_GUARD_MIN_FREE_PCT
// override inherited from the ambient shell would silently move that default (25 makes the 400 GiB disk
// refuse at 80 GiB free), so every child env here drops it first.
const GUARD_ENV = { ...process.env };
delete GUARD_ENV.AUTOPILOT_DISK_GUARD_MIN_FREE_PCT;

test('large disks use 100 GiB available; smaller disks retain the percentage threshold', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-capacity-'));
  const seam = path.join(home, 'statfs.json');
  const gib = 1024 ** 3;
  try {
    function check(total, free) {
      fs.writeFileSync(seam, JSON.stringify({ total_bytes: total * gib, free_bytes: free * gib, free_pct: 100 * free / total }));
      return spawnSync(process.execPath, [GUARD, 'check', '--path', home], {
        encoding: 'utf8', timeout: 25000,
        env: { ...GUARD_ENV, HOME: home, AUTOPILOT_DISK_GUARD_FAKE_STATFS: seam },
      });
    }
    assert.equal(check(2800, 584).status, 0);
    assert.equal(check(2800, 100).status, 0);
    assert.equal(check(2800, 99).status, 3);
    assert.equal(check(400, 79).status, 3);
    assert.equal(check(400, 80).status, 0);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('refusal prints occupant lines from a sandbox HOME', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-occ-home-'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-occ-path-'));
  const seam = path.join(home, 'statfs.json');
  try {
    fs.mkdirSync(path.join(home, 'sub'));
    fs.writeFileSync(path.join(home, 'sub', 'big.bin'), Buffer.alloc(1024 * 1024, 1));
    fs.writeFileSync(seam, JSON.stringify({ free_pct: 5 }));
    const r = spawnSync(process.execPath, [GUARD, 'check', '--path', dir, '--min-free-pct', '20'], {
      encoding: 'utf8',
      timeout: 25000,
      env: {
        ...GUARD_ENV,
        HOME: home,
        AUTOPILOT_DISK_GUARD_FAKE_STATFS: seam,
      },
    });
    assert.equal(r.status, 3);
    assert.match(r.stderr, /disk-guard: refused: free 5\.0% < min 20%/);
    assert.match(r.stderr, /^disk-guard: occupant: /m);
    const occ = r.stderr.split('\n').filter((l) => l.startsWith('disk-guard: occupant: '));
    assert.ok(occ.length >= 1 && occ.length <= 5);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('occupants never list anything below ~/.claude, ~/.claude-pools, ~/.grok', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-occ-excl-'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-occ-path-'));
  const seam = path.join(home, 'statfs.json');
  try {
    for (const d of ['.claude', '.claude-pools', '.grok']) {
      fs.mkdirSync(path.join(home, d, 'secretsub'), { recursive: true });
      fs.writeFileSync(path.join(home, d, 'secretsub', 'x.bin'), Buffer.alloc(2 * 1024 * 1024, 1));
    }
    fs.writeFileSync(seam, JSON.stringify({ free_pct: 5 }));
    const r = spawnSync(process.execPath, [GUARD, 'check', '--path', dir, '--min-free-pct', '20'], {
      encoding: 'utf8', timeout: 25000,
      env: { ...GUARD_ENV, HOME: home, AUTOPILOT_DISK_GUARD_FAKE_STATFS: seam },
    });
    assert.equal(r.status, 3);
    assert.doesNotMatch(r.stderr, /secretsub/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
