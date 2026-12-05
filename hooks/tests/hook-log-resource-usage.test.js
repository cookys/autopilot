'use strict';
// recordStat self-reports CPU and maxRSS (rust-hotpath P0 (b)).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { recordStat, readStats } = require('../_shared/hook-log.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-log-ru-'));
const file = path.join(dir, 'stats.jsonl');
recordStat('probe', 'allow', 0.01, { AUTOPILOT_GUARD_STATS: file });
const [row] = readStats(file);
assert.ok(row, 'row written');
for (const k of ['cpu_user_s', 'cpu_sys_s', 'max_rss_kb']) assert.strictEqual(typeof row[k], 'number', k);
assert.ok(row.max_rss_kb > 0, 'maxRSS positive');
// negative control: a row without the fields must be detectable as old-format
fs.writeFileSync(file, JSON.stringify({ hook: 'x', result: 'allow', seconds: 0, at: new Date().toISOString() }) + '\n');
assert.strictEqual(readStats(file)[0].max_rss_kb, undefined);
fs.rmSync(dir, { recursive: true, force: true });
console.log('ok hook-log-resource-usage');
