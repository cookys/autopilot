'use strict';
// 重現 B：同一批客戶端重連幾次，再全部離開
const { startService } = require('../service');

const svc = startService();
for (let i = 0; i < 3; i += 1) {
  svc.connect('alpha', () => {});
  svc.connect('beta', () => {});
}
svc.disconnect('alpha');
svc.disconnect('beta');

console.log('live after disconnect:', svc.liveSubscriptions());
