'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { readContextBudget } = require('./config-path.js');

test('readContextBudget reads auto_action and fingerprint_files, defaulting clear and []', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-home-'));
  try {
    const bare = readContextBudget({ home, env: {} });
    assert.equal(bare.autoAction, 'clear');
    assert.deepEqual(bare.fingerprintFiles, []);
    fs.mkdirSync(path.join(home, '.autopilot'), { recursive: true });
    fs.writeFileSync(path.join(home, '.autopilot', 'config.json'), JSON.stringify({
      context_budget: {
        auto_action: 'restart',
        fingerprint_files: ['/tmp/a.json', 3, '/tmp/b.json'],
      },
    }));
    const cfg = readContextBudget({ home, env: {} });
    assert.equal(cfg.autoAction, 'restart');
    assert.deepEqual(cfg.fingerprintFiles, ['/tmp/a.json', '/tmp/b.json']);
    fs.writeFileSync(path.join(home, '.autopilot', 'config.json'), JSON.stringify({
      context_budget: { auto_action: 'nope' },
    }));
    assert.equal(readContextBudget({ home, env: {} }).autoAction, 'clear');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
