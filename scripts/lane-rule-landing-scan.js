#!/usr/bin/env node
'use strict';
/**
 * lane-rule-landing-scan — list existing PM memory files (top level of the given directory) that
 * hooks/lane-rule-landing-guard.js would block today (lane long-term rule without a verifiable landing).
 * Usage: node scripts/lane-rule-landing-scan.js <memory-dir>   (reads only that directory)
 * Output on stderr; exit 1 when any file violates, 0 when clean, 2 on usage error.
 * Env: AUTOPILOT_LANE_REPO_MAP (lane map JSON), FLEET_BIN (fleet binary) as for the hook.
 */
const fs = require('fs');
const path = require('path');
const { evaluate } = require('../hooks/lane-rule-landing-guard.js');

function scan(dir, env = process.env) {
  const bad = [];
  for (const name of fs.readdirSync(dir).sort()) {
    if (!name.endsWith('.md') || name === 'MEMORY.md') continue;
    const file = path.join(dir, name);
    if (!fs.statSync(file).isFile()) continue;
    const ev = evaluate(fs.readFileSync(file, 'utf8'), env);
    if (ev.block) bad.push({ file, reasons: ev.reasons });
  }
  return bad;
}

function main() {
  const dir = process.argv[2];
  if (!dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    process.stderr.write('用法：node scripts/lane-rule-landing-scan.js <memory目錄>\n');
    process.exit(2);
  }
  const bad = scan(dir);
  for (const b of bad) process.stderr.write(`未落地：${b.file}：${b.reasons.join('；')}\n`);
  process.stderr.write(`lane-rule-landing-scan: ${bad.length} 個檔未落地\n`);
  process.exit(bad.length ? 1 : 0);
}

if (require.main === module) main();
module.exports = { scan };
