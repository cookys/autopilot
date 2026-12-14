#!/usr/bin/env node
'use strict';
const net = require('net');
const path = require('path');
const socketPath = process.env.AUTOPILOT_FLEET_READONLY_SOCKET;
process.chdir(path.dirname(socketPath));
const conn = net.createConnection(path.basename(socketPath));
let data = '';
conn.on('connect', () => conn.write(JSON.stringify(process.argv.slice(2)) + '\n'));
conn.on('data', chunk => { data += chunk; });
conn.on('end', () => {
  try {
    const result = JSON.parse(data);
    process.stdout.write(result.stdout || '');
    process.stderr.write(result.stderr || '');
    process.exitCode = result.rc;
  } catch { process.stderr.write('invalid fleet broker response\n'); process.exitCode = 1; }
});
conn.on('error', e => { process.stderr.write(`fleet broker: ${e.message}\n`); process.exitCode = 1; });
