#!/usr/bin/env node
'use strict';
/**
 * seat-rule-layers.js — 三層席位規則 CLI（派工／起席載入、分項 token 量測、完整性閘門、單席沙箱試驗）。
 *
 * Usage:
 *   node scripts/seat-rule-layers.js render --role <pm|lead|member|implementer|reviewer|research> [--layer core|role|both] [--root <dir>] [--json]
 *   node scripts/seat-rule-layers.js measure [--root <dir>] [--divisor <n>] [--json]
 *   node scripts/seat-rule-layers.js check [--root <dir>] [--json]
 *   node scripts/seat-rule-layers.js pilot --seat <fleet-address> [--role <role>] [--root <dir>] [--json]
 *
 * Exit codes:
 *   0 = success / all checks passed
 *   1 = check failure or pilot verification failure
 *   2 = usage error
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const layers = require('./lib/seat-rule-layers.js');

const HELP = `Usage:
  node scripts/seat-rule-layers.js render --role <role> [--layer core|role|both] [--root <dir>] [--json]
  node scripts/seat-rule-layers.js measure [--root <dir>] [--divisor <n>] [--json]
  node scripts/seat-rule-layers.js check [--root <dir>] [--json]
  node scripts/seat-rule-layers.js pilot --seat <fleet-address> [--role <role>] [--root <dir>] [--json]
`;

function parseArgs(argv) {
  const cmd = argv[2];
  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') return { help: true };
  const opts = {
    cmd,
    role: null,
    layer: 'both',
    seat: null,
    root: layers.DEFAULT_ROOT,
    divisor: layers.DEFAULT_TOKEN_DIVISOR,
    json: false,
  };
  for (let i = 3; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '-h' || a === '--help') return { help: true };
    if (a === '--json') { opts.json = true; continue; }
    if (a === '--role' || a === '--layer' || a === '--seat' || a === '--root' || a === '--divisor') {
      const v = argv[i + 1];
      if (!v || v.startsWith('--')) throw new Error(`${a} requires a value`);
      i += 1;
      if (a === '--divisor') {
        const n = Number(v);
        if (!Number.isFinite(n) || n <= 0) throw new Error(`invalid --divisor: ${v}`);
        opts.divisor = n;
      } else {
        opts[a.slice(2)] = v;
      }
      continue;
    }
    throw new Error(`unknown argument: ${a}`);
  }
  return opts;
}

function sha16(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex').slice(0, 16);
}

function renderMeasureMarkdown(m) {
  const lines = [];
  lines.push(`# 三層席位規則分項 Token 量測（divisor=${m.divisor} B/tok，附 CJK 加權估計）`);
  lines.push('');
  lines.push('## 一、改前常駐基準');
  lines.push('| 來源 | Bytes | est_tokens (B/3.5) | est_tokens_cjk |');
  lines.push('|---|---:|---:|---:|');
  for (const [k, v] of Object.entries(m.baseline.entry_docs || {})) {
    lines.push(`| ${k} | ${v.bytes} | ${v.est_tokens} | ${v.est_tokens_cjk} |`);
  }
  if (m.baseline.session_start_static.default) {
    const v = m.baseline.session_start_static.default;
    lines.push(`| SessionStart 靜態底線（default） | ${v.bytes} | ${v.est_tokens} | ${v.est_tokens_cjk} |`);
  }
  if (m.baseline.session_start_static.slim) {
    const v = m.baseline.session_start_static.slim;
    lines.push(`| SessionStart 靜態底線（slim） | ${v.bytes} | ${v.est_tokens} | ${v.est_tokens_cjk} |`);
  }
  if (m.baseline.skills_descriptions) {
    const sk = m.baseline.skills_descriptions;
    lines.push(`| 技能描述總計（${sk.skill_count} 支） | ${sk.bytes} | ${sk.est_tokens} | - |`);
  }
  lines.push('');
  lines.push('## 二、改後三層各元件');
  lines.push('| 層級 | 檔案／角色 | Bytes | 上限 Bytes | est_tokens (B/3.5) | est_tokens_cjk |');
  lines.push('|---|---|---:|---:|---:|---:|');
  const c = m.layers.l1_core;
  lines.push(`| L1 核心（人人常駐） | ${c.path} | ${c.bytes} | ${c.max_bytes} | ${c.est_tokens} | ${c.est_tokens_cjk} |`);
  for (const [role, r] of Object.entries(m.layers.l2_roles)) {
    lines.push(`| L2 角色（${r.label}） | ${r.path} | ${r.bytes} | ${r.max_bytes} | ${r.est_tokens} | ${r.est_tokens_cjk} |`);
  }
  lines.push(`| L3 程序細節（按需合計 ${m.layers.l3_procedural.count} 檔） | （用到才讀，起席常駐 0） | ${m.layers.l3_procedural.total_bytes} | - | ${m.layers.l3_procedural.total_est_tokens} | ${m.layers.l3_procedural.total_est_tokens_cjk} |`);
  lines.push('');
  lines.push('## 三、各角色起席常駐合計（L1 + L2）對照改前（CLAUDE.md + SessionStart slim）');
  lines.push('| 角色 | L1 Bytes | L2 Bytes | 常駐合計 Bytes | est_tokens | est_tokens_cjk | 改前基準 Bytes | 降幅（vs CLAUDE+SS） | 降幅（vs AGENTS.md） |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const [role, t] of Object.entries(m.per_role_resident)) {
    const pctC = t.saved_vs_claude_pct != null ? `-${t.saved_vs_claude_pct}%` : '-';
    const pctA = t.saved_vs_agents_pct != null ? `-${t.saved_vs_agents_pct}%` : '-';
    lines.push(`| ${role}（${t.label}） | ${t.l1_bytes} | ${t.l2_bytes} | ${t.resident_bytes} | ${t.resident_est_tokens} | ${t.resident_est_tokens_cjk} | ${t.baseline_claude_plus_ss_bytes} | ${pctC} | ${pctA} |`);
  }
  return lines.join('\n') + '\n';
}

function runSessionStartSandbox({ rootDir, homeDir, xdgDir, tmpDir, cwd, sessionId, fleetAddress, extraEnv }) {
  const hookPath = path.join(rootDir, 'hooks', 'session-start.js');
  const env = {
    PATH: process.env.PATH,
    HOME: homeDir,
    TMPDIR: tmpDir,
    XDG_RUNTIME_DIR: xdgDir,
    CLAUDE_PLUGIN_ROOT: rootDir,
    FLEET_ADDRESS: fleetAddress,
    AUTOPILOT_FLEET_ADDRESS: fleetAddress,
    AUTOPILOT_FLEET_BIN: path.join(homeDir, 'no-fleet'),
    AUTOPILOT_ONBOARD_HINT: '0',
    AUTOPILOT_UPDATE_CHECK: '0',
    AUTOPILOT_PRICES_FETCH: '0',
    ...extraEnv,
  };
  const payload = JSON.stringify({
    hook_event_name: 'SessionStart',
    source: 'startup',
    session_id: sessionId,
    cwd,
  });
  const res = spawnSync(process.execPath, [hookPath], {
    input: payload,
    env,
    encoding: 'utf8',
    timeout: 15000,
  });
  let ctx = '';
  try {
    const parsed = JSON.parse(res.stdout || '{}');
    ctx = (parsed.hookSpecificOutput && parsed.hookSpecificOutput.additionalContext)
      || parsed.additional_context
      || '';
  } catch { /* keep empty */ }
  return {
    status: res.status,
    stderr: (res.stderr || '').trim(),
    context: ctx,
    sha16: sha16(ctx),
    stats: layers.estimateTokens(ctx),
  };
}

function runPilot({ rootDir, seatAddress, roleOverride }) {
  const root = path.resolve(rootDir);
  const member = layers.normalizeSeatMember(seatAddress);
  if (!member) throw new Error(`invalid --seat address: ${JSON.stringify(seatAddress)}`);
  const controlSeat = `ns/pilot/control-other--claude`;
  let tmpBase;
  try {
    tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-rule-pilot-'));
    const home = path.join(tmpBase, 'home');
    const xdg = path.join(tmpBase, 'xdg');
    const subTmp = path.join(tmpBase, 'tmp');
    const cwdA = path.join(tmpBase, 'cwd-a');
    const cwdB = path.join(tmpBase, 'cwd-b');
    fs.mkdirSync(path.join(home, '.autopilot'), { recursive: true });
    fs.mkdirSync(xdg, { recursive: true, mode: 0o700 });
    fs.mkdirSync(subTmp, { recursive: true });
    fs.mkdirSync(cwdA, { recursive: true });
    fs.mkdirSync(cwdB, { recursive: true });
    fs.writeFileSync(path.join(home, '.autopilot', 'team.json'), JSON.stringify({ role: 'lane' }));

    // 1. 對照組：同一席在未開啟白名單時的 SessionStart 輸出
    const baseline = runSessionStartSandbox({
      rootDir: root,
      homeDir: home,
      xdgDir: xdg,
      tmpDir: subTmp,
      cwd: cwdA,
      sessionId: 'pilot-off-1',
      fleetAddress: seatAddress,
      extraEnv: { AUTOPILOT_RULE_LAYERS: '0', AUTOPILOT_SLIM_PREFIX: '1' },
    });

    // 2. 試驗組（透過 config.json 單席白名單只開這一席）
    const cfg = { slim_prefix: true, rule_layers: { seats: [member] } };
    if (roleOverride) cfg.rule_layers.role = roleOverride;
    fs.writeFileSync(path.join(home, '.autopilot', 'config.json'), JSON.stringify(cfg, null, 2));

    const pilotA = runSessionStartSandbox({
      rootDir: root,
      homeDir: home,
      xdgDir: xdg,
      tmpDir: subTmp,
      cwd: cwdA,
      sessionId: 'pilot-on-a',
      fleetAddress: seatAddress,
      extraEnv: {},
    });
    const pilotB = runSessionStartSandbox({
      rootDir: root,
      homeDir: home,
      xdgDir: xdg,
      tmpDir: subTmp,
      cwd: cwdB,
      sessionId: 'pilot-on-b',
      fleetAddress: seatAddress,
      extraEnv: {},
    });

    // 3. 隔離驗證：同設定檔下，未列入白名單的其他席位必須維持舊行為（不含三層標頭）
    const otherSeat = runSessionStartSandbox({
      rootDir: root,
      homeDir: home,
      xdgDir: xdg,
      tmpDir: subTmp,
      cwd: cwdA,
      sessionId: 'pilot-other-1',
      fleetAddress: controlSeat,
      extraEnv: {},
    });

    const expectedRole = roleOverride || layers.roleFromSeatAddress(seatAddress) || 'member';
    const checks = {
      baseline_exited_zero: baseline.status === 0,
      pilot_exited_zero: pilotA.status === 0 && pilotB.status === 0,
      pilot_has_layered_header: pilotA.context.includes(`[Autopilot Seat Rules — L1 Core + L2 Role:${expectedRole}]`),
      baseline_no_layered_header: !baseline.context.includes('[Autopilot Seat Rules — L1 Core + L2 Role:'),
      byte_stable_across_sessions: pilotA.context === pilotB.context && pilotA.sha16 === pilotB.sha16,
      other_seat_unaffected: otherSeat.status === 0 && !otherSeat.context.includes('[Autopilot Seat Rules — L1 Core + L2 Role:') && otherSeat.context === baseline.context,
    };
    const ok = Object.values(checks).every(Boolean);

    return {
      ok,
      seat: seatAddress,
      member,
      resolved_role: expectedRole,
      config_used: cfg,
      checks,
      baseline: { status: baseline.status, sha16: baseline.sha16, stats: baseline.stats },
      pilot_session_a: { status: pilotA.status, sha16: pilotA.sha16, stats: pilotA.stats },
      pilot_session_b: { status: pilotB.status, sha16: pilotB.sha16, stats: pilotB.stats },
      other_seat_control: { seat: controlSeat, status: otherSeat.status, sha16: otherSeat.sha16, stats: otherSeat.stats },
    };
  } finally {
    if (tmpBase) fs.rmSync(tmpBase, { recursive: true, force: true });
  }
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv);
  } catch (err) {
    process.stderr.write(`error: ${err.message}\n${HELP}`);
    process.exit(2);
  }
  if (opts.help) {
    process.stdout.write(HELP);
    process.exit(0);
  }

  try {
    if (opts.cmd === 'render') {
      if (!opts.role) {
        process.stderr.write('error: render requires --role <role>\n');
        process.exit(2);
      }
      const res = layers.renderLayeredContext(opts.role, {
        rootDir: opts.root,
        layer: opts.layer,
        divisor: opts.divisor,
      });
      if (opts.json) process.stdout.write(JSON.stringify(res, null, 2) + '\n');
      else process.stdout.write(res.text + '\n');
      process.exit(0);
    }

    if (opts.cmd === 'measure') {
      const m = layers.measureLayers(opts.root, { divisor: opts.divisor });
      if (opts.json) process.stdout.write(JSON.stringify(m, null, 2) + '\n');
      else process.stdout.write(renderMeasureMarkdown(m));
      process.exit(0);
    }

    if (opts.cmd === 'check') {
      const r = layers.checkLayers(opts.root);
      if (opts.json) {
        process.stdout.write(JSON.stringify(r, null, 2) + '\n');
      } else {
        for (const f of r.failures) process.stderr.write(`FAIL: ${f}\n`);
        process.stdout.write(`seat-rule-layers check: ${r.ok ? 'PASS' : 'FAIL'} (${r.checked} item(s) checked, ${r.failures.length} failure(s))\n`);
      }
      process.exit(r.ok ? 0 : 1);
    }

    if (opts.cmd === 'pilot') {
      if (!opts.seat) {
        process.stderr.write('error: pilot requires --seat <fleet-address>\n');
        process.exit(2);
      }
      const p = runPilot({ rootDir: opts.root, seatAddress: opts.seat, roleOverride: opts.role });
      if (opts.json) {
        process.stdout.write(JSON.stringify(p, null, 2) + '\n');
      } else {
        process.stdout.write(`單席試驗：${p.member}（角色：${p.resolved_role}）=> ${p.ok ? 'PASS' : 'FAIL'}\n`);
        process.stdout.write(`  對照組（關）: ${p.baseline.stats.bytes} B / ${p.baseline.stats.est_tokens} tok (sha16=${p.baseline.sha16})\n`);
        process.stdout.write(`  試驗組 A（開）: ${p.pilot_session_a.stats.bytes} B / ${p.pilot_session_a.stats.est_tokens} tok (sha16=${p.pilot_session_a.sha16})\n`);
        process.stdout.write(`  試驗組 B（開）: ${p.pilot_session_b.stats.bytes} B / ${p.pilot_session_b.stats.est_tokens} tok (sha16=${p.pilot_session_b.sha16})\n`);
        process.stdout.write(`  非白名單席對照: ${p.other_seat_control.stats.bytes} B / ${p.other_seat_control.stats.est_tokens} tok (sha16=${p.other_seat_control.sha16})\n`);
        for (const [k, v] of Object.entries(p.checks)) {
          process.stdout.write(`  [${v ? 'OK' : 'FAIL'}] ${k}\n`);
        }
      }
      process.exit(p.ok ? 0 : 1);
    }

    process.stderr.write(`error: unknown command: ${opts.cmd}\n${HELP}`);
    process.exit(2);
  } catch (err) {
    process.stderr.write(`error: ${err.message}\n`);
    process.exit(2);
  }
}

if (require.main === module) main();

module.exports = { parseArgs, renderMeasureMarkdown, runPilot };
