#!/usr/bin/env node
'use strict';
/**
 * seat-rule-layers.test.js — 三層席位規則單元測試、SessionStart 單席試驗整合測試與完整負對照。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const LIB = require(path.join(REPO_ROOT, 'scripts', 'lib', 'seat-rule-layers.js'));
const CLI = path.join(REPO_ROOT, 'scripts', 'seat-rule-layers.js');

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

function makeTempRuleRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-rule-layers-test-'));
  copyDir(path.join(REPO_ROOT, 'references', 'seat-rules'), path.join(dir, 'references', 'seat-rules'));
  // Copy referenced L3 files that live outside references/seat-rules/
  const manifest = LIB.loadManifest(dir);
  for (const item of manifest.layers.procedural) {
    const src = path.join(REPO_ROOT, item.path);
    const dst = path.join(dir, item.path);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    if (!fs.existsSync(dst)) fs.copyFileSync(src, dst);
  }
  return dir;
}

test('正對照：真 repo 的 checkLayers 全綠且涵蓋 6 個角色與 L3 清單', () => {
  const res = LIB.checkLayers(REPO_ROOT);
  assert.equal(res.ok, true, `unexpected failures: ${res.failures.join('; ')}`);
  assert.deepEqual(res.roles.sort(), ['implementer', 'lead', 'member', 'pm', 'research', 'reviewer']);
  assert.ok(res.procedural_count >= 10);
});

test('正對照：measureLayers 回報改前與三層分項 bytes／token，各角色常駐較改前降幅 > 75%', () => {
  const m = LIB.measureLayers(REPO_ROOT);
  assert.equal(m.schema, 'seat-rule-layers-measure/1');
  assert.ok(m.layers.l1_core.bytes > 0 && m.layers.l1_core.bytes <= m.layers.l1_core.max_bytes);
  assert.ok(m.layers.l3_procedural.total_bytes > 50000);
  for (const role of ['pm', 'lead', 'member', 'implementer', 'reviewer', 'research']) {
    const row = m.per_role_resident[role];
    assert.ok(row, `missing role ${role}`);
    assert.ok(row.resident_bytes > row.l1_bytes);
    assert.ok(row.saved_vs_claude_pct > 75, `expected >75% savings for ${role}, got ${row.saved_vs_claude_pct}%`);
  }
});

test('正對照：renderLayeredContext 支援 6 角色與 core/role/both 三種輸出', () => {
  for (const role of ['pm', 'lead', 'member', 'implementer', 'reviewer', 'research']) {
    const both = LIB.renderLayeredContext(role, { rootDir: REPO_ROOT, layer: 'both' });
    assert.ok(both.text.includes(`[Autopilot Seat Rules — L1 Core + L2 Role:${role}]`));
    assert.ok(both.text.includes('核心原則（L1・人人常駐）'));
    const onlyCore = LIB.renderLayeredContext(role, { rootDir: REPO_ROOT, layer: 'core' });
    const onlyRole = LIB.renderLayeredContext(role, { rootDir: REPO_ROOT, layer: 'role' });
    assert.ok(!onlyCore.text.includes('角色規則（L2'));
    assert.ok(onlyRole.text.includes('角色規則（L2'));
  }
});

test('單席白名單與角色解析：預設全關、只對白名單單席開啟、AUTOPILOT_RULE_LAYERS=0 強制關', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-rule-home-'));
  try {
    fs.mkdirSync(path.join(tmpHome, '.autopilot'), { recursive: true });
    // 預設未設定時為關
    assert.equal(LIB.isRuleLayersActive({}, { homeDir: tmpHome, env: { FLEET_ADDRESS: 'ns/c/canary--claude' } }), false);

    // 寫入 config.json 單席白名單
    fs.writeFileSync(
      path.join(tmpHome, '.autopilot', 'config.json'),
      JSON.stringify({ rule_layers: { seats: ['canary--claude'] } }),
    );
    assert.equal(LIB.isRuleLayersActive({}, { homeDir: tmpHome, env: { FLEET_ADDRESS: 'ns/c/canary--claude' } }), true);
    assert.equal(LIB.isRuleLayersActive({}, { homeDir: tmpHome, env: { FLEET_ADDRESS: 'ns/c/other--claude' } }), false);
    assert.equal(
      LIB.isRuleLayersActive({}, { homeDir: tmpHome, env: { FLEET_ADDRESS: 'ns/c/canary--claude', AUTOPILOT_RULE_LAYERS: '0' } }),
      false,
    );

    // 角色自動推斷與覆寫
    assert.equal(LIB.resolveSeatRuleRole({}, { homeDir: tmpHome, env: { FLEET_ADDRESS: 'ns/c/pm--claude' } }), 'pm');
    assert.equal(LIB.resolveSeatRuleRole({}, { homeDir: tmpHome, env: { FLEET_ADDRESS: 'ns/c/game-lead--claude' } }), 'lead');
    assert.equal(LIB.resolveSeatRuleRole({}, { homeDir: tmpHome, env: { FLEET_ADDRESS: 'ns/c/canary--claude' } }), 'member');
    assert.equal(
      LIB.resolveSeatRuleRole({}, { homeDir: tmpHome, env: { FLEET_ADDRESS: 'ns/c/canary--claude', AUTOPILOT_RULE_LAYER_ROLE: 'reviewer' } }),
      'reviewer',
    );
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('角色解析：支援非 Claude 引擎後綴（pm--codex、game-lead--codex、hangar--codex）與 team.json 回退', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-rule-role-fallback-'));
  try {
    fs.mkdirSync(path.join(tmpHome, '.autopilot'), { recursive: true });

    // 非 Claude 引擎後綴推斷
    assert.equal(LIB.roleFromSeatAddress('ns/c/pm--codex'), 'pm');
    assert.equal(LIB.roleFromSeatAddress('ns/c/pm--agy'), 'pm');
    assert.equal(LIB.roleFromSeatAddress('ns/c/game-lead--codex'), 'lead');
    assert.equal(LIB.roleFromSeatAddress('ns/c/hangar--codex'), 'lead');
    // 未辨識席位名必須回傳空字串，讓 resolveSeatRuleRole 能走到 team.json 回退
    assert.equal(LIB.roleFromSeatAddress('ns/c/ops-seat--codex'), '');
    assert.equal(LIB.roleFromSeatAddress('ns/c/canary--claude'), '');

    assert.equal(LIB.resolveSeatRuleRole({}, { homeDir: tmpHome, env: { FLEET_ADDRESS: 'ns/c/pm--codex' } }), 'pm');
    assert.equal(LIB.resolveSeatRuleRole({}, { homeDir: tmpHome, env: { FLEET_ADDRESS: 'ns/c/game-lead--codex' } }), 'lead');

    // team.json 設為 pm 時，未辨識席位名回退到 team.json 的 pm（負對照：若 roleFromSeatAddress 回傳 'member' 會短路導致誤判）
    fs.writeFileSync(path.join(tmpHome, '.autopilot', 'team.json'), JSON.stringify({ role: 'pm' }));
    assert.equal(
      LIB.resolveSeatRuleRole({}, { homeDir: tmpHome, env: { FLEET_ADDRESS: 'ns/c/ops-seat--codex' } }),
      'pm',
    );

    // team.json 設為 lead 時，未辨識席位名回退到 lead
    fs.writeFileSync(path.join(tmpHome, '.autopilot', 'team.json'), JSON.stringify({ role: 'lead' }));
    assert.equal(
      LIB.resolveSeatRuleRole({}, { homeDir: tmpHome, env: { FLEET_ADDRESS: 'ns/c/ops-seat--claude' } }),
      'lead',
    );

    // team.json 為 lane 時，最終回退為 member
    fs.writeFileSync(path.join(tmpHome, '.autopilot', 'team.json'), JSON.stringify({ role: 'lane' }));
    assert.equal(
      LIB.resolveSeatRuleRole({}, { homeDir: tmpHome, env: { FLEET_ADDRESS: 'ns/c/ops-seat--codex' } }),
      'member',
    );
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('SessionStart 單席試驗整合：member/pm 角色隔離、跨 session byte-stable、非白名單席不受影響、compact 正常恢復', () => {
  const pilotRes = spawnSync(process.execPath, [CLI, 'pilot', '--seat', 'ns/pilot/canary-member--claude', '--json'], {
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(pilotRes.status, 0, `pilot CLI failed: ${pilotRes.stderr}`);
  const parsed = JSON.parse(pilotRes.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.checks.byte_stable_across_sessions, true);
  assert.equal(parsed.checks.other_seat_unaffected, true);

  // PM 席單獨測試：載入 open-decision.js，不載入 request-decision.js
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-rule-ss-pm-'));
  try {
    const home = path.join(tmp, 'home');
    const xdg = path.join(tmp, 'xdg');
    fs.mkdirSync(path.join(home, '.autopilot'), { recursive: true });
    fs.mkdirSync(xdg, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(home, '.autopilot', 'config.json'), JSON.stringify({ rule_layers: { seats: ['pm--claude'] } }));
    const runSS = (source, sid) => spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, 'hooks', 'session-start.js')],
      {
        input: JSON.stringify({ hook_event_name: 'SessionStart', source, session_id: sid, cwd: tmp }),
        env: {
          PATH: process.env.PATH,
          HOME: home,
          TMPDIR: process.env.TMPDIR || os.tmpdir(),
          XDG_RUNTIME_DIR: xdg,
          CLAUDE_PLUGIN_ROOT: REPO_ROOT,
          FLEET_ADDRESS: 'ns/pilot/pm--claude',
          AUTOPILOT_FLEET_BIN: path.join(home, 'no-fleet'),
          AUTOPILOT_ONBOARD_HINT: '0',
          AUTOPILOT_UPDATE_CHECK: '0',
          AUTOPILOT_PRICES_FETCH: '0',
        },
        encoding: 'utf8',
        timeout: 15000,
      },
    );
    const rStartup = runSS('startup', 'pm-s1');
    assert.equal(rStartup.status, 0);
    const ctxStartup = JSON.parse(rStartup.stdout).hookSpecificOutput.additionalContext;
    assert.ok(ctxStartup.includes('[Autopilot Seat Rules — L1 Core + L2 Role:pm]'));
    assert.ok(ctxStartup.includes('open-decision.js open'));
    assert.ok(!ctxStartup.includes('request-decision.js send'));

    // compact 恢復仍保留 compaction checkpoint
    fs.writeFileSync(path.join(home, '.autopilot', 'compaction-state-pm-c1.md'), '## Workflow Snapshot\nstage: build\nbranch: feat/test\n');
    const rCompact = runSS('compact', 'pm-c1');
    assert.equal(rCompact.status, 0);
    const ctxCompact = JSON.parse(rCompact.stdout).hookSpecificOutput.additionalContext;
    assert.ok(ctxCompact.includes('[Autopilot Seat Rules — L1 Core + L2 Role:pm]'));
    assert.ok(ctxCompact.includes('[Autopilot State Recovery — Post-Compaction]'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ==================== 負對照（每個檢查撤掉／破壞必紅） ====================

test('負對照 1：刪掉 L1 核心必保錨點（~/.claude）→ checkLayers 紅', () => {
  const tmp = makeTempRuleRepo();
  try {
    const corePath = path.join(tmp, 'references', 'seat-rules', 'core.md');
    const broken = fs.readFileSync(corePath, 'utf8').replace('~/.claude', 'REDACTED');
    fs.writeFileSync(corePath, broken);
    const res = LIB.checkLayers(tmp);
    assert.equal(res.ok, false);
    assert.ok(res.failures.some((f) => f.includes('~/.claude')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('負對照 2：L1 核心超過 max_bytes 預算上限 → checkLayers 紅', () => {
  const tmp = makeTempRuleRepo();
  try {
    const corePath = path.join(tmp, 'references', 'seat-rules', 'core.md');
    fs.appendFileSync(corePath, '\n' + 'x'.repeat(1500));
    const res = LIB.checkLayers(tmp);
    assert.equal(res.ok, false);
    assert.ok(res.failures.some((f) => f.includes('max_bytes')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('負對照 3：L2 角色檔超過 max_bytes 預算上限 → checkLayers 紅', () => {
  const tmp = makeTempRuleRepo();
  try {
    const rolePath = path.join(tmp, 'references', 'seat-rules', 'roles', 'member.md');
    fs.appendFileSync(rolePath, '\n' + 'y'.repeat(1500));
    const res = LIB.checkLayers(tmp);
    assert.equal(res.ok, false);
    assert.ok(res.failures.some((f) => f.includes('role member') && f.includes('max_bytes')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('負對照 4：L2 角色檔缺少必保錨點 → checkLayers 紅', () => {
  const tmp = makeTempRuleRepo();
  try {
    const rolePath = path.join(tmp, 'references', 'seat-rules', 'roles', 'member.md');
    fs.writeFileSync(rolePath, fs.readFileSync(rolePath, 'utf8').replace('task_progress running', 'removed'));
    const res = LIB.checkLayers(tmp);
    assert.equal(res.ok, false);
    assert.ok(res.failures.some((f) => f.includes('task_progress running')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('負對照 5：L2 一般席誤塞入跨角色禁詞（open-decision.js open）→ checkLayers 紅', () => {
  const tmp = makeTempRuleRepo();
  try {
    const rolePath = path.join(tmp, 'references', 'seat-rules', 'roles', 'member.md');
    fs.appendFileSync(rolePath, '\nopen-decision.js open\n');
    const res = LIB.checkLayers(tmp);
    assert.equal(res.ok, false);
    assert.ok(res.failures.some((f) => f.includes('forbidden cross-role anchor')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('負對照 6：L3 程序細節檔案遺失 → checkLayers 與 CLI check 皆紅（exit 1）', () => {
  const tmp = makeTempRuleRepo();
  try {
    fs.unlinkSync(path.join(tmp, 'references', 'seat-rules', 'procedural', 'branch-and-merge.md'));
    const res = LIB.checkLayers(tmp);
    assert.equal(res.ok, false);
    assert.ok(res.failures.some((f) => f.includes('procedural L3 file missing')));

    const cliRes = spawnSync(process.execPath, [CLI, 'check', '--root', tmp], { encoding: 'utf8', timeout: 10000 });
    assert.equal(cliRes.status, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('負對照 7：manifest 路徑越界逃逸 repo root → renderLayeredContext、checkLayers、measureLayers 皆拒絕', () => {
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-rule-escape-outer-'));
  const tmp = path.join(outer, 'repo');
  try {
    // 在 repo root 外放一個真實存在且非空的檔案，確保沒做邊界檢查時 L3 會誤過關
    fs.writeFileSync(path.join(outer, 'outside.md'), 'outside repo secret\n');
    copyDir(path.join(REPO_ROOT, 'references', 'seat-rules'), path.join(tmp, 'references', 'seat-rules'));
    const origManifest = LIB.loadManifest(tmp);
    for (const item of origManifest.layers.procedural) {
      const src = path.join(REPO_ROOT, item.path);
      const dst = path.join(tmp, item.path);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      if (!fs.existsSync(dst)) fs.copyFileSync(src, dst);
    }

    const mp = path.join(tmp, 'references', 'seat-rules', 'manifest.json');

    // (a) L2 role 路徑越界
    const mRole = JSON.parse(JSON.stringify(origManifest));
    mRole.layers.roles.member.path = '../../etc/passwd';
    fs.writeFileSync(mp, JSON.stringify(mRole, null, 2));
    assert.throws(() => LIB.renderLayeredContext('member', { rootDir: tmp }), /escapes repo root/);
    const resRole = LIB.checkLayers(tmp);
    assert.equal(resRole.ok, false);
    assert.ok(resRole.failures.some((f) => f.includes('escapes repo root')), `expected escape failure, got: ${resRole.failures.join('; ')}`);
    assert.throws(() => LIB.measureLayers(tmp), /escapes repo root/);

    // (b) L3 procedural 路徑越界（指向確實存在的 ../outside.md，沒防越界時 checkLayers 會誤判 ok:true）
    const mProc = JSON.parse(JSON.stringify(origManifest));
    mProc.layers.procedural[0].path = '../outside.md';
    fs.writeFileSync(mp, JSON.stringify(mProc, null, 2));
    const resProc = LIB.checkLayers(tmp);
    assert.equal(resProc.ok, false, 'checkLayers must reject escaping L3 procedural path');
    assert.ok(resProc.failures.some((f) => f.includes('escapes repo root')), `expected escape failure, got: ${resProc.failures.join('; ')}`);
    assert.throws(() => LIB.measureLayers(tmp), /escapes repo root/);

    // (c) L1 core 路徑越界
    const mCore = JSON.parse(JSON.stringify(origManifest));
    mCore.layers.core.path = '../outside.md';
    fs.writeFileSync(mp, JSON.stringify(mCore, null, 2));
    const resCore = LIB.checkLayers(tmp);
    assert.equal(resCore.ok, false, 'checkLayers must reject escaping L1 core path');
    assert.ok(resCore.failures.some((f) => f.includes('escapes repo root')), `expected escape failure, got: ${resCore.failures.join('; ')}`);
    assert.throws(() => LIB.measureLayers(tmp), /escapes repo root/);
  } finally {
    fs.rmSync(outer, { recursive: true, force: true });
  }
});

test('負對照 8：撤掉 session-start.js 的三層接線後，單席試驗 pilot 必紅', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-rule-neg-wire-'));
  try {
    // 複製最小必要檔案來還原未接線的 session-start.js
    const orig = fs.readFileSync(path.join(REPO_ROOT, 'hooks', 'session-start.js'), 'utf8');
    const unwired = orig.replace(/layered = srl\.resolveForSession\([^)]*\);/, 'layered = null;');
    assert.notEqual(unwired, orig, 'mutation must actually alter session-start.js');

    // 建立指向 REPO_ROOT 各目錄的暫存根，僅替換 hooks/session-start.js
    for (const d of ['src', 'scripts', 'references', 'docs', '.claude-plugin']) {
      fs.symlinkSync(path.join(REPO_ROOT, d), path.join(tmp, d));
    }
    fs.mkdirSync(path.join(tmp, 'hooks'), { recursive: true });
    for (const ent of fs.readdirSync(path.join(REPO_ROOT, 'hooks'))) {
      if (ent === 'session-start.js') continue;
      fs.symlinkSync(path.join(REPO_ROOT, 'hooks', ent), path.join(tmp, 'hooks', ent));
    }
    fs.writeFileSync(path.join(tmp, 'hooks', 'session-start.js'), unwired);

    const cliRes = spawnSync(
      process.execPath,
      [CLI, 'pilot', '--seat', 'ns/pilot/canary-member--claude', '--root', tmp, '--json'],
      { encoding: 'utf8', timeout: 20000 },
    );
    assert.equal(cliRes.status, 1, 'unwired session-start must fail pilot');
    const parsed = JSON.parse(cliRes.stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.checks.pilot_has_layered_header, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('負對照 9：完整路徑白名單（含 /）不跨 namespace/cluster 誤匹配，忽略選填 @host，純席位名才退回成員比對', () => {
  // 完整位址白名單：只匹配同 ns/cluster（忽略 @host）
  assert.equal(LIB.seatMatchesAllowlist('ns1/c1/canary--claude', ['ns1/c1/canary--claude']), true);
  assert.equal(LIB.seatMatchesAllowlist('ns1/c1/canary--claude@node-a', ['ns1/c1/canary--claude']), true);
  assert.equal(LIB.seatMatchesAllowlist('ns1/c1/canary--claude', ['ns1/c1/canary--claude@node-a']), true);
  assert.equal(LIB.seatMatchesAllowlist('ns1/c1/canary--claude@node-b', ['ns1/c1/canary--claude@node-a']), true);

  // 跨 namespace / 跨 cluster / 純名稱不得誤匹配
  assert.equal(LIB.seatMatchesAllowlist('ns2/c2/canary--claude', ['ns1/c1/canary--claude']), false);
  assert.equal(LIB.seatMatchesAllowlist('ns1/c2/canary--claude', ['ns1/c1/canary--claude']), false);
  assert.equal(LIB.seatMatchesAllowlist('ns2/c2/canary--claude@node-a', ['ns1/c1/canary--claude@node-a']), false);
  assert.equal(LIB.seatMatchesAllowlist('canary--claude', ['ns1/c1/canary--claude']), false);

  // 純成員名稱白名單（不含 /）：退回成員比對
  assert.equal(LIB.seatMatchesAllowlist('ns1/c1/canary--claude', ['canary--claude']), true);
  assert.equal(LIB.seatMatchesAllowlist('ns2/c2/canary--claude@node-a', ['canary--claude']), true);
  assert.equal(LIB.seatMatchesAllowlist('canary--claude', ['canary--claude']), true);
  assert.equal(LIB.seatMatchesAllowlist('ns1/c1/other--claude', ['canary--claude']), false);

  // 整合檢查 isRuleLayersActive 的跨 namespace 隔離
  assert.equal(
    LIB.isRuleLayersActive({}, { env: { AUTOPILOT_RULE_LAYERS_SEATS: 'ns1/c1/canary--claude', FLEET_ADDRESS: 'ns1/c1/canary--claude@node-a' } }),
    true,
  );
  assert.equal(
    LIB.isRuleLayersActive({}, { env: { AUTOPILOT_RULE_LAYERS_SEATS: 'ns1/c1/canary--claude', FLEET_ADDRESS: 'ns2/c2/canary--claude' } }),
    false,
  );
});

function withRuleHome(seats, fn) {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-rule-owner-'));
  try {
    if (seats) {
      fs.mkdirSync(path.join(tmpHome, '.autopilot'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpHome, '.autopilot', 'config.json'),
        JSON.stringify({ rule_layers: { seats } }),
      );
    }
    return fn(tmpHome);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
}

test('env 無位址時退回 opts.ownerAddress，白名單席 resolveForSession 啟用', () => {
  withRuleHome(['autopilot--claude'], (homeDir) => {
    let calls = 0;
    const res = LIB.resolveForSession({}, {
      homeDir,
      rootDir: REPO_ROOT,
      env: {},
      ownerAddress: () => {
        calls += 1;
        return 'ns/c/autopilot--claude';
      },
    });
    assert.equal(calls, 1);
    assert.ok(res);
    assert.equal(res.active, true);
    assert.equal(res.seat, 'autopilot--claude');
  });
});

test('ownerAddress 回 null 時 fail-closed，resolveForSession 回 null', () => {
  withRuleHome(['autopilot--claude'], (homeDir) => {
    const res = LIB.resolveForSession({}, {
      homeDir,
      rootDir: REPO_ROOT,
      env: {},
      ownerAddress: () => null,
    });
    assert.equal(res, null);
  });
});

test('ownerAddress 丟例外時 resolveForSession 回 null，不拋出', () => {
  withRuleHome(['autopilot--claude'], (homeDir) => {
    const res = LIB.resolveForSession({}, {
      homeDir,
      rootDir: REPO_ROOT,
      env: {},
      ownerAddress: () => {
        throw new Error('owner lookup failed');
      },
    });
    assert.equal(res, null);
  });
});

test('白名單空時不呼叫 ownerAddress', () => {
  withRuleHome(null, (homeDir) => {
    let calls = 0;
    const res = LIB.resolveForSession({}, {
      homeDir,
      rootDir: REPO_ROOT,
      env: {},
      ownerAddress: () => {
        calls += 1;
        return 'ns/c/autopilot--claude';
      },
    });
    assert.equal(res, null);
    assert.equal(calls, 0);
  });
});
