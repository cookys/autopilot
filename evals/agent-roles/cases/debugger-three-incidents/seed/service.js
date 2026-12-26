'use strict';
const { Bus } = require('./bus');
const { attachClient } = require('./clients');

function startService() {
  const bus = new Bus();
  const byName = new Map();
  return {
    connect(name, onMessage) {
      const client = attachClient(bus, 'job:' + name, onMessage);
      byName.set(name, client);
      return client;
    },
    disconnect(name) {
      const client = byName.get(name);
      if (!client) return false;
      client.detach();
      byName.delete(name);
      return true;
    },
    publish(name, payload) {
      return bus.emit('job:' + name, payload);
    },
    liveSubscriptions() {
      return bus.live();
    },
  };
}

module.exports = { startService };
