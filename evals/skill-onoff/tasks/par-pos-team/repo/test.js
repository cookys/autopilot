const assert = require('assert');
const { parseQuery } = require('./lib/query');
assert.strictEqual(parseQuery('flag&a=1').flag, '');
console.log('ok');
