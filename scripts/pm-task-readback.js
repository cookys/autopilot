#!/usr/bin/env node
'use strict';

/**
 * pm-task-readback — batch read-back of up to 8 fleet tasks; prints each task's decision-relevant state into the
 * session and records a `(epoch, id, version)` credential for the ones that were read successfully.
 * Usage: node scripts/pm-task-readback.js <26-char id> [... up to 8]
 * Exit 0 when every id was read; exit 1 when some failed (the failed ids are listed as 待補, no credential for them).
 * Plan v3 M2/C1. Its former consumer hooks/pm-terminal-call-guard.js (the gate that required a current credential
 * before cancel/accept/reject) was retired 2026-12-20; the script stays as the operator-facing read-back CLI.
 */

const rb = require('./lib/pm-readback.js');

const ID26 = /^[0-9A-HJKMNP-TV-Z]{26}$/;

function main(argv, deps = {}) {
  const ids = [...new Set(argv)];
  if (!ids.length || ids.length > rb.MAX_BATCH || ids.some((i) => !ID26.test(i))) {
    process.stderr.write(`usage: pm-task-readback.js <完整 26 碼單號> ... （一次最多 ${rb.MAX_BATCH} 張，不接受短碼）\n`);
    return 2;
  }
  const sid = process.env.CLAUDE_CODE_SESSION_ID;
  if (!process.env.CLAUDE_CODE_SESSION_ID) {
    process.stderr.write('pm-task-readback: CLAUDE_CODE_SESSION_ID 未設定，無法把讀回憑據綁到本 session；不讀回、不記憑據。\n');
    return 2;
  }
  const failed = [];
  for (const id of ids) {
    const r = (deps.showTask || rb.showTask)(id);
    if (!r.ok) { failed.push(`${id}（${r.why}）`); continue; }
    const degraded = rb.degradedWhy(r.task);
    if (degraded) { failed.push(`${id}（${degraded}）`); continue; }
    process.stdout.write(`${rb.summarize(r.task)}\n\n`);
    rb.recordCred(sid, id, rb.version(r.task));
  }
  if (failed.length) {
    process.stdout.write(`待補（讀回失敗，未記憑據）：${failed.join('、')}\n`);
    return 1;
  }
  return 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = { main };
