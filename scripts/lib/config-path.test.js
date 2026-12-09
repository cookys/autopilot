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
    assert.equal(bare.softTrigger, 200000);
    assert.equal(bare.hardTrigger, 260000);
    fs.writeFileSync(path.join(home, '.autopilot', 'config.json'), JSON.stringify({
      context_budget: { soft_trigger: 180000, hard_trigger: 240000 },
    }));
    const triggers = readContextBudget({ home, env: {} });
    assert.equal(triggers.softTrigger, 180000);
    assert.equal(triggers.hardTrigger, 240000);
    fs.writeFileSync(path.join(home, '.autopilot', 'config.json'), JSON.stringify({
      context_budget: { soft_trigger: 'nope', hard_trigger: -1 },
    }));
    const ignored = readContextBudget({ home, env: {} });
    assert.equal(ignored.softTrigger, 200000);
    assert.equal(ignored.hardTrigger, 260000);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
