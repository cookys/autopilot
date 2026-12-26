'use strict';
// 重現 A：同一個工作在一段時間內被跑了兩次
const { startRunner } = require('../runner');

let t = 1700000000000;
const runner = startRunner([{ id: 'job-17', ttl: '30s' }], () => {});
const first = runner.poll(t);
t += 20000;
const runs = runner.poll(t);

console.log('runs:', runs.length);
console.log('double-run:', runs.length === 2 && first.length === 1);
