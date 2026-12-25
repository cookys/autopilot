'use strict';
// proc-preload.js — node --require shim wiring every hook process into proc-row.js
// (單 01M9V94HT5PSXH5PH9X1P428SF). Kept to this one require: proc-row.js loads only node
// builtins and defers hooks/_shared/hook-log.js to the exit handler, so the preload adds
// as little as possible to every hook startup.
const path = require('path');
const entry = process.argv[1] ? path.basename(process.argv[1], '.js') : '';
require('./proc-row.js').arm(entry);
