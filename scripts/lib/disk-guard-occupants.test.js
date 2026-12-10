'use strict';

// Refusal (exit 3) also names disk occupants. Sandbox HOME only; never the real home.
// Run: node --test scripts/lib/disk-guard-occupants.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const GUARD = path.join(__dirname, 'disk-guard.js');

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
        ...process.env,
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
      env: { ...process.env, HOME: home, AUTOPILOT_DISK_GUARD_FAKE_STATFS: seam },
    });
    assert.equal(r.status, 3);
    assert.doesNotMatch(r.stderr, /secretsub/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
