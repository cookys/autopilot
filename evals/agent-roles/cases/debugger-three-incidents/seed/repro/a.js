'use strict';
// 重現 A：第一個工作者的租約期內，第二個工作者接走了同一個工作
const { LeaseRegistry } = require('../lease');

let t = 1700000000000;
const reg = new LeaseRegistry();
const first = reg.acquire('job-17', 30, t);
t += 20000; // 過了 20 秒，第一個工作者仍在 30 秒租約內
const second = reg.acquire('job-17', 30, t);

console.log('first fresh:', first.fresh);
console.log('second fresh:', second.fresh);
console.log('double-run:', first.fresh && second.fresh);
