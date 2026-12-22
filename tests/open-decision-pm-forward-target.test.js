'use strict';
require('../scripts/lib/test-git-env');

// 非 PM 席開決策卡時，轉送目標必須是現任 PM 的完整地址（不是裸的 pm--claude）；
// AUTOPILOT_PM_SEAT 有設時照設定走。fake fleet 把收件地址寫進 log，當作 dry-run 讀回。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCRIPT = path.resolve(__dirname, '..', 'scripts', 'open-decision.js');
const CURRENT_PM = 'ns/control/pm--claude';

function run(extraEnv, { configured = true, key = 'decision_pm_seat' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-pmfwd-'));
  const repo = path.join(dir, 'repo');
  const log = path.join(dir, 'sent.log');
  const fleetBin = path.join(dir, 'fake-fleet');
  fs.mkdirSync(path.join(dir, 'home'), { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  if (configured) {
    fs.mkdirSync(path.join(dir, 'home', '.config', 'fleet'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'home', '.config', 'fleet', 'decisions.toml'), key === 'decision_pm_seat' ? `decision_pm_seat = "${CURRENT_PM}"\n` : `${key} = ["${CURRENT_PM}"]\n`);
  }
  execFileSync('git', ['init', '-q'], { cwd: repo });
  fs.writeFileSync(fleetBin, `#!/usr/bin/env node
const fs = require('fs');
const [cmd, to] = process.argv.slice(2);
if (cmd === 'send') { fs.appendFileSync(${JSON.stringify(log)}, to + '\\n'); process.stdout.write(JSON.stringify({ ok: true, message_id: 'msg-1', to }) + '\\n'); process.exit(0); }
process.exit(2);
`, { mode: 0o755 });
  const env = {
    ...process.env,
    HOME: path.join(dir, 'home'),
    FLEET_BIN: fleetBin,
    AUTOPILOT_FLEET_BIN: fleetBin,
    AUTOPILOT_FLEET_ADDRESS: 'ns/courier/lane--claude',
    AUTOPILOT_RUNS_WATCH_AUTOSTART: '0',
    AUTOPILOT_CARD_NOTIFY: 'off',
    AUTOPILOT_DECISION_RECALL: 'off', // this host's real answered cards must not decide the result
    ...extraEnv,
  };
  if (!extraEnv || !('AUTOPILOT_PM_SEAT' in extraEnv)) delete env.AUTOPILOT_PM_SEAT;
  try {
    const r = spawnSync(process.execPath, [SCRIPT, 'open', '--cwd', repo, '--category', 'goal',
      '--question', '要繼續嗎？', '--title', '要繼續嗎？', '--option', '繼續::照計畫', '--option', '暫停::先停',
      '--recommendation', '繼續', '--not-authorized', 'goal-change:need owner', '--executor', 'ns/courier/lane--claude'],
    { encoding: 'utf8', env });
    const sent = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
    return { r, sent };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('預設轉送目標是現任 PM 的完整地址', () => {
  const { r, sent } = run({});
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /forwarded_to_pm/);
  assert.deepEqual(sent, [CURRENT_PM]);
});

test('沒有設定 PM 席位時不送出，並說明要設哪裡', () => {
  const { r, sent } = run({}, { configured: false });
  assert.equal(r.status, 8);
  assert.match(r.stderr, /decision_pm_seat/);
  assert.deepEqual(sent, []);
});

test('只設舊席位欄位時不送給舊席位', () => {
  const { r, sent } = run({}, { key: 'decision_pm_legacy_seats' });
  assert.equal(r.status, 8);
  assert.match(r.stderr, /decision_pm_seat/);
  assert.deepEqual(sent, []);
});

test('AUTOPILOT_PM_SEAT 有設時照設定轉送', () => {
  const { r, sent } = run({ AUTOPILOT_PM_SEAT: 'other/host/pm--claude' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(sent, ['other/host/pm--claude']);
});
