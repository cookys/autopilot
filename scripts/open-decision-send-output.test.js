'use strict';
// fleet send 的輸出認得已送出（舊提交 c46da8f6b47，新版缺失補回）：CLI 可能在 JSON ack 前後印人類行（「已送出 <id>」），
// 整段 JSON.parse 失敗就會把已送出的答覆留成 pending_dispatch 並報「not JSON」。三則：人類行+JSON、JSON 單行、無 ack 報錯。
require('./lib/test-tmp').isolateTmp('odso-');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { sendFleet } = require('./open-decision.js');

// 假的 fleet：printf 出給定的行、exit 0（sendFleet 的 FLEET_BIN 指向它，不碰真的 fleet）
function fakeFleet(lines) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'odsend-'));
  const bin = path.join(dir, 'fleet-fake.sh');
  const body = lines.map((l) => `printf '%s\\n' '${l}'`).join('\n');
  fs.writeFileSync(bin, `#!/bin/sh\n${body}\n`);
  fs.chmodSync(bin, 0o755);
  return bin;
}

function withFakeFleet(lines, fn) {
  const saved = process.env.FLEET_BIN;
  process.env.FLEET_BIN = fakeFleet(lines);
  try { fn(); } finally {
    if (saved === undefined) delete process.env.FLEET_BIN; else process.env.FLEET_BIN = saved;
  }
}

test('sendFleet 認得人類行＋JSON 兩行輸出（已送出）', () => {
  withFakeFleet(['已送出 01J9XYZABCDEFGHJKMNP-TVZ2', '{"ok":true,"message_id":"m-123"}'], () => {
    const r = sendFleet('ns/c/m', 'text');
    assert.deepStrictEqual(r, { ok: true, message_id: 'm-123' });
  });
});

test('sendFleet 認得 JSON 單行輸出', () => {
  withFakeFleet(['{"ok":true,"message_id":"m-456"}'], () => {
    const r = sendFleet('ns/c/m', 'text');
    assert.deepStrictEqual(r, { ok: true, message_id: 'm-456' });
  });
});

test('sendFleet 沒有 ack 時報錯（非 JSON / 沒有 ok:true）', () => {
  withFakeFleet(['已送出 01J9XYZABCDEFGHJKMNP-TVZ2'], () => {
    const r = sendFleet('ns/c/m', 'text');
    assert.strictEqual(r.ok, false);
    assert.match(r.error, /not JSON/);
  });
  withFakeFleet(['{"ok":true}'], () => {
    const r = sendFleet('ns/c/m', 'text');
    assert.strictEqual(r.ok, false);
    assert.match(r.error, /no ok:true/);
  });
});
