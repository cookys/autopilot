'use strict';
// 記錄最近請求的 key（環形緩衝，供運維檢視）
class History {
  constructor(capacity) {
    this.capacity = capacity > 0 ? capacity : 16;
    this.items = [];
  }

  push(key) {
    this.items.push(key);
    if (this.items.length > this.capacity) this.items.shift();
  }

  recent(n) {
    const k = Number.isInteger(n) && n > 0 ? n : this.items.length;
    return this.items.slice(-k);
  }

  has(key) {
    return this.items.includes(key);
  }

  clear() {
    this.items = [];
  }
}

module.exports = { History };
