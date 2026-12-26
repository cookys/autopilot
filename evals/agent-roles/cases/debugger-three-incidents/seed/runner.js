'use strict';
const { LeaseRegistry } = require('./lease');
const { parseDuration } = require('./duration');

function startRunner(jobs, onRun) {
  const reg = new LeaseRegistry();
  const runs = [];
  return {
    poll(now) {
      for (const job of jobs) {
        const ttlMs = parseDuration(job.ttl);
        const lease = reg.acquire(job.id, ttlMs, now);
        if (lease.fresh) {
          runs.push({ id: job.id, owner: lease.owner, at: now });
          onRun(job, lease);
        }
      }
      return runs.slice();
    },
    taken() {
      return reg.taken();
    },
  };
}

module.exports = { startRunner, LeaseRegistry };
