'use strict';
// Ordered so the reported match is a phrase only, never surrounding transcript text.
module.exports = require('./own-fault-phrases.json').map(({ re, flags }) => new RegExp(re, flags));
