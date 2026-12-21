#!/usr/bin/env node
'use strict';
/**
 * publish-fleet-file.js — atomically publish ~/.autopilot/state/fleet.json for the live pane.
 * The plugin fs API has no rename, so mods/live/register.ts (FLEET_PUBLISH_SCRIPTS) runs this
 * by argument vector: write a unique sibling tmp, then renameSync onto the destination.
 *
 *   node scripts/publish-fleet-file.js <absolute-dest-ending-in-/.autopilot/state/fleet.json> <json>
 *
 * The tmp name is `<dest>.<pid>.<random>.tmp`. On any failure the tmp is unlinked.
 * Exit 0 on success, 2 on bad arguments, 1 on I/O or invalid JSON. Node built-ins only.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const dest = process.argv[2];
const body = process.argv[3];

function fail(code, msg) {
  process.stderr.write('publish-fleet-file: ' + msg + '\n');
  process.exit(code);
}

if (typeof dest !== 'string' || dest === '' || typeof body !== 'string') {
  fail(2, 'usage: node scripts/publish-fleet-file.js <dest> <json>');
}
if (!path.isAbsolute(dest) || !dest.replace(/\\/g, '/').endsWith('/.autopilot/state/fleet.json')) {
  fail(2, 'dest must be an absolute .../.autopilot/state/fleet.json path');
}

let text;
try {
  text = JSON.stringify(JSON.parse(body));
} catch (_e) {
  fail(1, 'body is not JSON');
}

const dir = path.dirname(dest);
const tmp = dest + '.' + process.pid + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
try {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, dest);
} catch (e) {
  try { fs.unlinkSync(tmp); } catch (_u) { /* already gone or never created */ }
  fail(1, e && e.message ? e.message : 'publish failed');
}
