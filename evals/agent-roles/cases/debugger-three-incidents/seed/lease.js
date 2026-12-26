'use strict';
// 工作租約：工作者排他佔用一個工作，過期後可被其他工作者接手
class LeaseRegistry {
  constructor() {
    this.byId = new Map();
    this.seq = 0;
    this.takenCount = 0;
  }

  acquire(jobId, ttlSeconds, now) {
    const cur = this.byId.get(jobId);
    if (cur && now < cur.expiresAt) {
      return { jobId, fresh: false, owner: cur.owner };
    }
    this.seq += 1;
    const lease = { jobId, owner: 'worker-' + this.seq, expiresAt: now + ttlSeconds };
    if (cur) this.takenCount += 1;
    this.byId.set(jobId, lease);
    return { jobId, fresh: true, owner: lease.owner, expiresAt: lease.expiresAt };
  }

  active() {
    return this.byId.size;
  }

  taken() {
    return this.takenCount;
  }
}

module.exports = { LeaseRegistry };
