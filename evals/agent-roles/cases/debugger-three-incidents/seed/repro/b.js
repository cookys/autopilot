'use strict';
// 重現 B：客戶端全部離開後，訂閱應該歸零
const { startService } = require('../service');

const svc = startService();
const got = { alpha: [], beta: [] };
svc.connect('alpha', (m) => got.alpha.push(m));
svc.connect('beta', (m) => got.beta.push(m));
svc.disconnect('alpha');
svc.disconnect('beta');

console.log('live after disconnect:', svc.liveSubscriptions());
svc.publish('beta', 'ping');
console.log('beta received after detach:', got.beta.length);
