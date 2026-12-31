'use strict';
require('./test-tmp').isolateTmp('co-');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { capacityOutFile } = require('./capacity-out.js');

function home() { return fs.mkdtempSync(path.join(os.tmpdir(), 'capout-')); }
function touch(file) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, '{}'); }

test('live file wins over the stale dev checkout copy', () => {
  const h = home();
  touch(path.join(h, 'live', 'capacity', 'out', 'pace.v1.json'));
  touch(path.join(h, 'projects', 'capacity', 'out', 'pace.v1.json'));
  assert.equal(capacityOutFile('pace.v1.json', { HOME: h }), path.join(h, 'live', 'capacity', 'out', 'pace.v1.json'));
});

test('without a live copy the dev path is returned (also when neither exists)', () => {
  const h = home();
  const dev = path.join(h, 'projects', 'capacity', 'out', 'pace.v1.json');
  assert.equal(capacityOutFile('pace.v1.json', { HOME: h }), dev);
  touch(dev);
  assert.equal(capacityOutFile('pace.v1.json', { HOME: h }), dev);
});

test('the choice is per file: a live burn_more does not drag pace to live', () => {
  const h = home();
  touch(path.join(h, 'live', 'capacity', 'out', 'burn_more.v1.json'));
  assert.equal(capacityOutFile('pace.v1.json', { HOME: h }), path.join(h, 'projects', 'capacity', 'out', 'pace.v1.json'));
});

test('negative control: a reader that hardcodes the dev path misses the live file', () => {
  const src = fs.readFileSync(path.join(__dirname, 'capacity-out.js'), 'utf8');
  const mutated = src.replace('if (fs.existsSync(live)) return live;', '');
  assert.notEqual(mutated, src);
  const file = path.join(__dirname, `.mut-capacity-out-${process.pid}.js`);
  fs.writeFileSync(file, mutated);
  try {
    const h = home();
    touch(path.join(h, 'live', 'capacity', 'out', 'pace.v1.json'));
    assert.equal(require(file).capacityOutFile('pace.v1.json', { HOME: h }), path.join(h, 'projects', 'capacity', 'out', 'pace.v1.json'));
    assert.equal(capacityOutFile('pace.v1.json', { HOME: h }), path.join(h, 'live', 'capacity', 'out', 'pace.v1.json'));
  } finally { fs.rmSync(file, { force: true }); }
});
