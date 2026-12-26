'use strict';
class Bus {
  constructor() {
    this.handlers = new Map();
  }

  on(name, fn) {
    let set = this.handlers.get(name);
    if (!set) {
      set = [];
      this.handlers.set(name, set);
    }
    set.push(fn);
    return () => this.off(name, fn);
  }

  off(name, fn) {
    const set = this.handlers.get(name);
    if (!set) return false;
    const i = set.indexOf(fn);
    if (i < 0) return false;
    set.splice(i, 1);
    return true;
  }

  emit(name, payload) {
    const set = this.handlers.get(name);
    if (!set) return 0;
    for (const fn of set.slice()) fn(payload);
    return set.length;
  }

  live() {
    let n = 0;
    for (const set of this.handlers.values()) n += set.length;
    return n;
  }
}

module.exports = { Bus };
