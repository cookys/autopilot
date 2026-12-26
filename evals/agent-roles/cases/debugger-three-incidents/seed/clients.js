'use strict';
// 把一個客戶端接到事件匯流排，回傳可卸下的句柄
function attachClient(bus, name, onMessage) {
  bus.on(name, onMessage);
  return {
    name,
    detach() {
      bus.off(name, () => onMessage());
    },
  };
}

module.exports = { attachClient };
