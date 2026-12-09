'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { scan, format } = require('./handoff-scrub.js');

const ENV = { AUTOPILOT_SCRUB_HOSTS: 'fakebox' };

test('does not touch normal content (bad way 5)', () => {
  const ok = [
    '路徑 ~/.local/state/autopilot/handoff 與 settings.local.json',
    '版本 10.2.1、3.0.0-alpha.7、v1.2.3',
    '單號 01M8Q7AVS0DF2PRNWNXBK7J5H8 與 sha b79ddbc11',
  ].join('\n');
  assert.deepStrictEqual(scan(ok, 'model_note', ENV), []);
});

test('flags real host names, full IPs and home paths with position (bad way 5)', () => {
  const text = '第一行乾淨\n連 fakebox 失敗\n位址 192.168.1.20 與 169.254.7.8 與 8.8.8.8\n檔 /home/alice/x\n另一台 node1.lan';
  const hits = scan(text, 'last_operator', ENV);
  const got = hits.map((h) => `${h.kind}@${h.line}:${h.col}=${h.match}`);
  assert.deepStrictEqual(got.sort(), [
    'home_path@4:3=/home/alice', 'host_suffix@5:5=node1.lan', 'hostname@2:3=fakebox',
    'ipv4@3:4=192.168.1.20', 'ipv4@3:19=169.254.7.8', 'ipv4@3:33=8.8.8.8',
  ].sort());
  assert.match(format(hits), /last_operator:2:3 hostname "fakebox"/);
});

test('host name needs a full word boundary', () => {
  assert.deepStrictEqual(scan('myfakeboxes fakebox2', 'f', ENV), []);
});
