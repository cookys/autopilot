'use strict';
const { runDue } = require('../scheduler');
const jobs = runDue(1000);
console.log('now: 1000');
console.log('jobs: ' + jobs.join(','));
console.log('runs: ' + jobs.length);
