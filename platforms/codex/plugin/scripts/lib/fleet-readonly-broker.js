#!/usr/bin/env node
'use strict';
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const [socketPath, fleet] = process.argv.slice(2);
if (!socketPath || !fleet) process.exit(2);
// Enumeration, not pattern matching: every tasks argument must equal one of these
// flags verbatim; `=value` forms are never accepted. Value-carrying flags
// (--assignee, --held-by, --root, --origin) are deliberately absent.
const TASKS_FLAGS = new Set([
  '--all', '--archive', '--envelope', '--events', '--include-runs', '--include-terminal',
  '--json', '--lead', '--mine', '--no-origin', '--open-only', '--owned', '--requester',
  '--runs', '--stuck', '--tree',
]);
function allowed(a) {
  return Array.isArray(a) && a.every(x => typeof x === 'string' && !x.includes('\0')) && (
    (a.length === 3 && a[0] === 'task' && a[1] === 'show' && a[2] && !a[2].startsWith('-')) ||
    (a.length === 4 && a[0] === 'task' && a[1] === 'done-when' && a[2] && !a[2].startsWith('-') && a[3] === 'show') ||
    (a.length === 1 && a[0] === 'recent') ||
    (a[0] === 'tasks' && a.slice(1).every(x => TASKS_FLAGS.has(x)))
  );
}
const server = net.createServer(conn => {
  let data = ''; let handled = false;
  const reply = (rc, stdout, stderr) => { if (!conn.destroyed) conn.end(JSON.stringify({rc, stdout, stderr}) + '\n'); };
  conn.on('data', chunk => {
    if (handled) return;
    data += chunk;
    if (data.length > 65536) { handled = true; reply(2, '', 'request too large\n'); return; }
    if (!data.includes('\n')) return;
    handled = true;
    let args; try { args = JSON.parse(data.slice(0, data.indexOf('\n'))); } catch { return reply(2, '', 'invalid request\n'); }
    if (!allowed(args)) return reply(2, '', 'fleet command denied by read-only broker\n');
    const child = spawn(fleet, args, { stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 });
    let stdout = '', stderr = '';
    child.stdout.on('data', b => { stdout += b; });
    child.stderr.on('data', b => { stderr += b; });
    child.on('error', e => { stderr += `${e.message}\n`; });
    child.on('close', (code, signal) => reply(code === null ? (signal === 'SIGTERM' ? 124 : 1) : code, stdout, stderr));
  });
});
const originalCwd = process.cwd();
process.chdir(path.dirname(socketPath));
server.listen(path.basename(socketPath), () => process.chdir(originalCwd));
