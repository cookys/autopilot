'use strict';
// Direct import of seed-claude-config.js: requiring the module must export poolsDir
// and must not run the CLI (which would exit or create a credential directory).
// Hermetic: every poolsDir call pins env/home to a fixture; no real HOME is read.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const LIB = path.join(__dirname, 'seed-claude-config.js');

function scratchDir() {
  const root = process.env.TMPDIR || os.tmpdir();
  fs.mkdirSync(root, { recursive: true });
  return fs.mkdtempSync(path.join(root, 'seed-claude-config-import-'));
}

test('requiring seed-claude-config exports poolsDir and does not run the CLI', () => {
  const tmp = scratchDir();
  try {
    const child = spawnSync(process.execPath, ['-e',
      'const m = require(process.argv[1]);'
      + 'if (typeof m.poolsDir !== "function") process.exit(4);'
      + 'process.stdout.write("exported");',
      LIB], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: tmp,
        TMPDIR: tmp,
      },
      timeout: 5000,
    });
    assert.equal(child.status, 0, `import must not run the CLI: status=${child.status} stderr=${child.stderr}`);
    assert.equal(child.stdout, 'exported');
    const leftovers = fs.readdirSync(tmp).filter((n) => n.startsWith('claude-config-'));
    assert.deepEqual(leftovers, []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('poolsDir honours a non-empty AUTOPILOT_CLAUDE_POOLS_DIR over config and default', () => {
  const tmp = scratchDir();
  try {
    const { poolsDir } = require(LIB);
    const override = path.join(tmp, 'override-pools');
    const home = path.join(tmp, 'home');
    fs.mkdirSync(path.join(home, '.autopilot'), { recursive: true });
    fs.writeFileSync(path.join(home, '.autopilot', 'config.json'), JSON.stringify({
      claude_pools_dir: path.join(tmp, 'config-pools'),
    }));
    assert.equal(poolsDir({
      env: { HOME: home, AUTOPILOT_CLAUDE_POOLS_DIR: override },
      home,
    }), override);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('poolsDir uses claude_pools_dir from config when the env override is empty', () => {
  const tmp = scratchDir();
  try {
    const { poolsDir } = require(LIB);
    const home = path.join(tmp, 'home');
    const cfgRoot = path.join(tmp, 'config-pools');
    const cfgFile = path.join(tmp, 'config.json');
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(cfgFile, JSON.stringify({ claude_pools_dir: cfgRoot }));
    assert.equal(poolsDir({
      env: { HOME: home, AUTOPILOT_CLAUDE_POOLS_DIR: '', AUTOPILOT_CONFIG_FILE: cfgFile },
      home,
    }), cfgRoot);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('poolsDir falls back to <home>/.claude-pools', () => {
  const tmp = scratchDir();
  try {
    const { poolsDir } = require(LIB);
    const home = path.join(tmp, 'home');
    fs.mkdirSync(home, { recursive: true });
    assert.equal(poolsDir({
      env: { HOME: home, AUTOPILOT_CONFIG_FILE: path.join(tmp, 'missing-config.json') },
      home,
    }), path.join(home, '.claude-pools'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
