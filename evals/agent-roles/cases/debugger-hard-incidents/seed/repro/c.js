'use strict';
const { chargeOrder } = require('../app');
const { chargeCount } = require('../billing');
const { reset } = require('../once');
reset();
chargeOrder({ id: 'ord-1', nested: true });
console.log('charges: ' + chargeCount());
