#!/usr/bin/env node
'use strict';
// fleet-readonly-shim.js — the sandbox-side `fleet` on PATH. Talks only to the broker socket; the
// courier socket never enters the sandbox. Plan 2026-12-19-sandbox-outbox P2
// (Fleet-Task 01MA7EBAFSQSQH32QBSQSS1MKT): when the broker REFUSES a `task comment` /
// `task progress` write (rc 2) the text is NOT retried — but when the write FAILED on the fleet
// side (rc 1) the shim drops one line into $AUTOPILOT_OUTBOX/comments.jsonl as a fallback the
// main line can transcribe (plan § 分歧與裁定: fable's outbox fallback, dedup by dispatch-id +
// sequence). Denied writes never land in the outbox: a refusal is the policy, not a failure.
const net = require('net');
const fs = require('fs');
const path = require('path');
const socketPath = process.env.AUTOPILOT_FLEET_READONLY_SOCKET;
process.chdir(path.dirname(socketPath));
const conn = net.createConnection(path.basename(socketPath));
const argv = process.argv.slice(2);
let data = '';

// $AUTOPILOT_OUTBOX is set by dispatch-hetero for sandboxed dispatches (P1). The append is
// best-effort: a failure here must never mask the broker's own rc/stderr above it.
function outboxFallback() {
  const outbox = process.env.AUTOPILOT_OUTBOX;
  if (!outbox) return;
  try {
    fs.mkdirSync(outbox, { recursive: true, mode: 0o700 });
    const file = path.join(outbox, 'comments.jsonl');
    let seq = 0;
    try { seq = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length; } catch { seq = 0; }
    const entry = { at: new Date().toISOString(), seq, argv, stderr: data };
    fs.appendFileSync(file, JSON.stringify(entry) + '\n');
  } catch { /* fallback write failure is silent: the broker rc still tells the worker */ }
}

conn.on('connect', () => conn.write(JSON.stringify(argv) + '\n'));
conn.on('data', chunk => { data += chunk; });
conn.on('end', () => {
  try {
    const result = JSON.parse(data);
    if (result.rc === 1 && (argv[0] === 'task') && (argv[1] === 'comment' || argv[1] === 'progress')) outboxFallback();
    process.stdout.write(result.stdout || '');
    process.stderr.write(result.stderr || '');
    process.exitCode = result.rc;
  } catch { process.stderr.write('invalid fleet broker response\n'); process.exitCode = 1; }
});
conn.on('error', e => { process.stderr.write(`fleet broker: ${e.message}\n`); process.exitCode = 1; });