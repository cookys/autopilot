'use strict';
/**
 * seat-rule-layers.js — 三層席位規則解析、載入、量測與檢核共用模組（Node built-ins only）。
 *
 * 三層切分：
 *   L1 Core       references/seat-rules/core.md          人人常駐短原則與紅線
 *   L2 Role       references/seat-rules/roles/<role>.md  派工或起席依角色載入
 *   L3 Procedural references/seat-rules/procedural/*     程序細節用到才讀
 *
 * 單席試驗（opt-in canary，預設關閉）：
 *   - AUTOPILOT_RULE_LAYERS=0 強制關閉
 *   - AUTOPILOT_RULE_LAYERS_SEATS=seat-a--claude,seat-b--claude（或 *）
 *   - ~/.autopilot/config.json: { "rule_layers": { "seats": ["seat-a--claude"] } }
 *   - AUTOPILOT_RULE_LAYER_ROLE=<pm|lead|member|implementer|reviewer|research>（派工或試驗指定角色）
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { configPath } = require('./config-path.js');

const DEFAULT_ROOT = path.resolve(__dirname, '..', '..');
const MANIFEST_REL = path.join('references', 'seat-rules', 'manifest.json');
const DEFAULT_TOKEN_DIVISOR = 3.5;

function repoRootOf(opts) {
  return path.resolve((opts && opts.rootDir) || DEFAULT_ROOT);
}

function estimateTokens(text, divisor = DEFAULT_TOKEN_DIVISOR) {
  const s = String(text || '');
  const bytes = Buffer.byteLength(s, 'utf8');
  const nonAscii = (s.match(/[^\x00-\x7f]/g) || []).length;
  const ascii = s.length - nonAscii;
  return {
    bytes,
    chars: s.length,
    lines: s ? s.split(/\r?\n/).length : 0,
    est_tokens: Math.ceil(bytes / divisor),
    est_tokens_cjk: Math.ceil(ascii / 4 + nonAscii * 1.5),
  };
}

function loadManifest(rootDir = DEFAULT_ROOT) {
  const root = path.resolve(rootDir);
  const manifestPath = path.join(root, MANIFEST_REL);
  const raw = fs.readFileSync(manifestPath, 'utf8');
  const manifest = JSON.parse(raw);
  if (!manifest || manifest.schema !== 'seat-rule-layers/1') {
    throw new Error(`unsupported seat-rule-layers manifest schema: ${manifest && manifest.schema}`);
  }
  return manifest;
}

function readUserRuleLayersConfig(homeDir) {
  try {
    const cfgFile = configPath({ home: homeDir || os.homedir() });
    if (!fs.existsSync(cfgFile)) return {};
    const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    if (cfg && cfg.rule_layers && typeof cfg.rule_layers === 'object' && !Array.isArray(cfg.rule_layers)) {
      return cfg.rule_layers;
    }
    return {};
  } catch {
    return {};
  }
}

function parseSeatList(raw) {
  if (Array.isArray(raw)) {
    return raw.map((s) => String(s || '').trim()).filter(Boolean);
  }
  if (typeof raw === 'string') {
    return raw.split(',').map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

function stripSeatHost(addr) {
  const trimmed = String(addr || '').trim();
  if (!trimmed) return '';
  return trimmed.replace(/@.*$/, '').trim();
}

function normalizeSeatMember(addr) {
  const trimmed = stripSeatHost(addr);
  if (!trimmed) return '';
  return trimmed.split('/').pop().trim();
}

function lookupOwnerAddress(opts) {
  try {
    const fn = typeof opts.ownerAddress === 'function'
      ? opts.ownerAddress
      : () => require('./fleet-task.js').ownerAddress();
    return String(fn() || '').trim();
  } catch {
    return '';
  }
}

function resolveSeatAddress(payload, opts = {}) {
  const env = opts.env || process.env;
  const explicit = String(
    opts.seatAddress
    || (payload && payload.fleet_address)
    || env.FLEET_ADDRESS
    || env.AUTOPILOT_FLEET_ADDRESS
    || '',
  ).trim();
  if (explicit) return explicit;
  const allowlist = Array.isArray(opts.allowlist)
    ? opts.allowlist
    : getAllowlistedSeats({ homeDir: opts.homeDir, env });
  if (!allowlist.length) return '';
  return lookupOwnerAddress(opts);
}

function getAllowlistedSeats({ homeDir, env = process.env } = {}) {
  if (String(env.AUTOPILOT_RULE_LAYERS || '').trim() === '0') return [];
  if (typeof env.AUTOPILOT_RULE_LAYERS_SEATS === 'string') {
    return parseSeatList(env.AUTOPILOT_RULE_LAYERS_SEATS);
  }
  const cfg = readUserRuleLayersConfig(homeDir);
  return parseSeatList(cfg.seats);
}

function seatMatchesAllowlist(seatAddress, allowlist) {
  if (!Array.isArray(allowlist) || allowlist.length === 0) return false;
  if (allowlist.includes('*')) return true;
  const full = stripSeatHost(seatAddress);
  const member = normalizeSeatMember(full);
  if (!full && !member) return false;
  for (const entry of allowlist) {
    const e = stripSeatHost(entry);
    if (!e) continue;
    if (e.includes('/')) {
      if (e === full) return true;
    } else if (member && e === member) {
      return true;
    }
  }
  return false;
}

function roleFromSeatAddress(seatAddress) {
  const member = normalizeSeatMember(seatAddress);
  if (!member) return '';
  const base = member.replace(/--[^/]+$/, '');
  if (base === 'pm') return 'pm';
  if (base === 'lead' || base.endsWith('-lead') || base === 'hangar') return 'lead';
  return '';
}

function resolveTeamRole(opts = {}) {
  const teamMod = require('./team.js');
  const explicitHome = opts.homeDir || (opts.env && opts.env.HOME);
  if (!explicitHome) return teamMod.resolve();
  const prevHome = process.env.HOME;
  process.env.HOME = explicitHome;
  try {
    return teamMod.resolve();
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
  }
}

function resolveSeatRuleRole(payload, opts = {}) {
  const env = opts.env || process.env;
  const rootDir = repoRootOf(opts);
  const manifest = opts.manifest || loadManifest(rootDir);
  const validRoles = new Set(Object.keys((manifest.layers && manifest.layers.roles) || {}));

  const explicitRole = String(
    opts.role
    || env.AUTOPILOT_RULE_LAYER_ROLE
    || readUserRuleLayersConfig(opts.homeDir).role
    || '',
  ).trim().toLowerCase();
  if (explicitRole && validRoles.has(explicitRole)) {
    return explicitRole;
  }

  const addr = resolveSeatAddress(payload, opts);
  const fromAddr = roleFromSeatAddress(addr);
  if (fromAddr && validRoles.has(fromAddr)) return fromAddr;

  try {
    const team = resolveTeamRole(opts);
    if (team && team.role === 'pm' && validRoles.has('pm')) return 'pm';
    if (team && team.role === 'lead' && validRoles.has('lead')) return 'lead';
  } catch { /* fallback to member */ }

  return validRoles.has('member') ? 'member' : Array.from(validRoles)[0];
}

function isRuleLayersActive(payload, opts = {}) {
  const env = opts.env || process.env;
  if (String(env.AUTOPILOT_RULE_LAYERS || '').trim() === '0') return false;
  const allowlist = getAllowlistedSeats({ homeDir: opts.homeDir, env });
  if (!allowlist.length) return false;
  const addr = resolveSeatAddress(payload, { ...opts, allowlist });
  return seatMatchesAllowlist(addr, allowlist);
}

function resolveContainedPath(rootDir, relPath) {
  if (typeof relPath !== 'string' || !relPath.trim()) {
    throw new Error(`layer path missing or invalid: ${JSON.stringify(relPath)}`);
  }
  const root = path.resolve(rootDir);
  const abs = path.resolve(root, relPath);
  const rel = path.relative(root, abs);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`layer path escapes repo root: ${relPath}`);
  }
  return abs;
}

function readLayerFile(rootDir, relPath) {
  const abs = resolveContainedPath(rootDir, relPath);
  return fs.readFileSync(abs, 'utf8').replace(/\r\n/g, '\n').trimEnd();
}

function renderLayeredContext(role, opts = {}) {
  const rootDir = repoRootOf(opts);
  const manifest = opts.manifest || loadManifest(rootDir);
  const rolesMap = (manifest.layers && manifest.layers.roles) || {};
  const normRole = String(role || '').trim().toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(rolesMap, normRole)) {
    throw new Error(`unknown seat rule role: ${JSON.stringify(role)} (valid: ${Object.keys(rolesMap).join(', ')})`);
  }
  const layerMode = opts.layer || 'both';
  const coreText = readLayerFile(rootDir, manifest.layers.core.path);
  const roleText = readLayerFile(rootDir, rolesMap[normRole].path);

  let text;
  if (layerMode === 'core') {
    text = coreText;
  } else if (layerMode === 'role') {
    text = roleText;
  } else if (layerMode === 'both') {
    text = `[Autopilot Seat Rules — L1 Core + L2 Role:${normRole}]\n${coreText}\n\n${roleText}`;
  } else {
    throw new Error(`unknown layer mode: ${JSON.stringify(layerMode)} (valid: core, role, both)`);
  }

  return {
    role: normRole,
    layer: layerMode,
    core_path: manifest.layers.core.path,
    role_path: rolesMap[normRole].path,
    text,
    stats: estimateTokens(text, opts.divisor || manifest.token_divisor || DEFAULT_TOKEN_DIVISOR),
  };
}

function resolveForSession(payload, opts = {}) {
  try {
    const env = opts.env || process.env;
    if (String(env.AUTOPILOT_RULE_LAYERS || '').trim() === '0') return null;
    const allowlist = getAllowlistedSeats({ homeDir: opts.homeDir, env });
    if (!allowlist.length) return null;
    const addr = resolveSeatAddress(payload, { ...opts, allowlist });
    if (!seatMatchesAllowlist(addr, allowlist)) return null;
    const wired = { ...opts, seatAddress: addr };
    const rootDir = repoRootOf(wired);
    const manifest = loadManifest(rootDir);
    const role = resolveSeatRuleRole(payload, { ...wired, rootDir, manifest });
    const rendered = renderLayeredContext(role, { ...wired, rootDir, manifest, layer: 'both' });
    // source=compact: one filename pointer per layer. The summary already carried the rule text.
    const compactPointers = `L1 核心原則：${rendered.core_path}\nL2 角色規則：${rendered.role_path}`;
    const resumePointers = rendered.text
      .replace(readLayerFile(rootDir, rendered.core_path), `${readLayerFile(rootDir, rendered.core_path).split('\n').find((line) => line.startsWith('- **安全與隔離**'))}\n全程正體中文。核心原則：${rendered.core_path}（用到才讀）`)
      .replace(readLayerFile(rootDir, rendered.role_path), `角色規則：${rendered.role_path}（用到才讀）`);
    return {
      active: true,
      seat: normalizeSeatMember(addr),
      role,
      text: payload && payload.source === 'compact'
        ? compactPointers
        : payload && payload.source === 'resume'
          ? resumePointers
          : rendered.text,
      stats: rendered.stats,
    };
  } catch {
    return null;
  }
}

function checkLayers(rootDir = DEFAULT_ROOT) {
  const root = path.resolve(rootDir);
  const failures = [];
  let manifest;
  try {
    manifest = loadManifest(root);
  } catch (err) {
    return { ok: false, failures: [`manifest error: ${err.message}`], checked: 0 };
  }

  let checked = 0;
  const coreDef = manifest.layers && manifest.layers.core;
  if (!coreDef || !coreDef.path) {
    failures.push('manifest missing layers.core.path');
  } else {
    checked += 1;
    let coreAbs = null;
    try {
      coreAbs = resolveContainedPath(root, coreDef.path);
    } catch (err) {
      failures.push(`core path invalid: ${err.message}`);
    }
    if (coreAbs && !fs.existsSync(coreAbs)) {
      failures.push(`core file missing: ${coreDef.path}`);
    } else if (coreAbs) {
      const content = fs.readFileSync(coreAbs, 'utf8');
      const bytes = Buffer.byteLength(content, 'utf8');
      if (bytes === 0) failures.push(`core file is empty: ${coreDef.path}`);
      if (Number.isFinite(coreDef.max_bytes) && bytes > coreDef.max_bytes) {
        failures.push(`core ${coreDef.path} is ${bytes} B > max_bytes ${coreDef.max_bytes}`);
      }
      for (const anchor of coreDef.required_anchors || []) {
        if (!content.includes(anchor)) {
          failures.push(`core missing required anchor: ${JSON.stringify(anchor)}`);
        }
      }
    }
  }

  const rolesMap = (manifest.layers && manifest.layers.roles) || {};
  const roleNames = Object.keys(rolesMap);
  if (roleNames.length === 0) failures.push('manifest defines no roles');
  for (const name of roleNames) {
    checked += 1;
    const def = rolesMap[name];
    if (!def || !def.path) {
      failures.push(`role file missing (${name}): ${def && def.path}`);
      continue;
    }
    let roleAbs;
    try {
      roleAbs = resolveContainedPath(root, def.path);
    } catch (err) {
      failures.push(`role path invalid (${name}): ${err.message}`);
      continue;
    }
    if (!fs.existsSync(roleAbs)) {
      failures.push(`role file missing (${name}): ${def.path}`);
      continue;
    }
    const content = fs.readFileSync(roleAbs, 'utf8');
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes === 0) failures.push(`role file is empty (${name}): ${def.path}`);
    if (Number.isFinite(def.max_bytes) && bytes > def.max_bytes) {
      failures.push(`role ${name} (${def.path}) is ${bytes} B > max_bytes ${def.max_bytes}`);
    }
    for (const anchor of def.required_anchors || []) {
      if (!content.includes(anchor)) {
        failures.push(`role ${name} missing required anchor: ${JSON.stringify(anchor)}`);
      }
    }
    for (const forbidden of def.forbidden_anchors || []) {
      if (content.includes(forbidden)) {
        failures.push(`role ${name} contains forbidden cross-role anchor: ${JSON.stringify(forbidden)}`);
      }
    }
  }

  const proceduralList = (manifest.layers && manifest.layers.procedural) || [];
  if (proceduralList.length === 0) failures.push('manifest defines no procedural L3 docs');
  for (const item of proceduralList) {
    checked += 1;
    if (!item || !item.path) {
      failures.push(`procedural L3 file missing (${item && item.id}): ${item && item.path}`);
      continue;
    }
    let procAbs;
    try {
      procAbs = resolveContainedPath(root, item.path);
    } catch (err) {
      failures.push(`procedural L3 path invalid (${item.id}): ${err.message}`);
      continue;
    }
    if (!fs.existsSync(procAbs)) {
      failures.push(`procedural L3 file missing (${item.id}): ${item.path}`);
    } else if (fs.statSync(procAbs).size === 0) {
      failures.push(`procedural L3 file is empty (${item.id}): ${item.path}`);
    }
  }

  return {
    ok: failures.length === 0,
    checked,
    roles: roleNames,
    procedural_count: proceduralList.length,
    failures,
  };
}

function measureLayers(rootDir = DEFAULT_ROOT, opts = {}) {
  const root = path.resolve(rootDir);
  const manifest = loadManifest(root);
  const divisor = Number(opts.divisor) > 0 ? Number(opts.divisor) : (manifest.token_divisor || DEFAULT_TOKEN_DIVISOR);

  const statFile = (rel) => {
    const abs = resolveContainedPath(root, rel);
    if (!fs.existsSync(abs)) return null;
    return { path: rel, ...estimateTokens(fs.readFileSync(abs, 'utf8'), divisor) };
  };

  // Baseline (before three-layer convergence)
  const baseline = {
    entry_docs: {},
    subdir_docs: {},
    session_start_static: {},
    skills_descriptions: null,
  };
  for (const rel of (manifest.baseline_sources && manifest.baseline_sources.entry_docs) || []) {
    const st = statFile(rel);
    if (st) baseline.entry_docs[rel] = st;
  }
  for (const rel of (manifest.baseline_sources && manifest.baseline_sources.subdir_docs) || []) {
    const st = statFile(rel);
    if (st) baseline.subdir_docs[rel] = st;
  }

  try {
    const ss = require('../../src/hooks/handlers/session-start.js');
    const defaultBase = ss.buildBaseContext(root, { slim: false });
    const slimBase = ss.buildBaseContext(root, { slim: true });
    baseline.session_start_static.default = estimateTokens(defaultBase, divisor);
    baseline.session_start_static.slim = estimateTokens(slimBase, divisor);
  } catch { /* optional when run against synthetic root */ }

  try {
    const msi = require('../measure-seat-injection.js');
    if (fs.existsSync(path.join(root, 'skills'))) {
      const sk = msi.measureSkills(root);
      baseline.skills_descriptions = {
        bytes: sk.description_total_bytes,
        reachable_floor_bytes: sk.reachable_floor_bytes,
        est_tokens: Math.ceil(sk.description_total_bytes / divisor),
        skill_count: Object.keys(sk.skills).length,
      };
    }
  } catch { /* optional */ }

  // Three-layer breakdown
  const coreStats = statFile(manifest.layers.core.path);
  const rolesStats = {};
  const perRoleTotals = {};
  const claudeBaselineBytes = (baseline.entry_docs['CLAUDE.md'] ? baseline.entry_docs['CLAUDE.md'].bytes : 0)
    + (baseline.session_start_static.slim ? baseline.session_start_static.slim.bytes : 0);
  const claudeBaselineTokens = (baseline.entry_docs['CLAUDE.md'] ? baseline.entry_docs['CLAUDE.md'].est_tokens : 0)
    + (baseline.session_start_static.slim ? baseline.session_start_static.slim.est_tokens : 0);
  const agentsBaselineBytes = baseline.entry_docs['AGENTS.md'] ? baseline.entry_docs['AGENTS.md'].bytes : 0;

  for (const [role, def] of Object.entries(manifest.layers.roles)) {
    const st = statFile(def.path);
    rolesStats[role] = { label: def.label, load_at: def.load_at, max_bytes: def.max_bytes, ...st };
    const combined = renderLayeredContext(role, { rootDir: root, manifest, divisor, layer: 'both' }).stats;
    const savedVsClaudeBytes = claudeBaselineBytes > 0 ? claudeBaselineBytes - combined.bytes : null;
    const savedVsClaudePct = claudeBaselineBytes > 0
      ? Number((((claudeBaselineBytes - combined.bytes) / claudeBaselineBytes) * 100).toFixed(1))
      : null;
    const savedVsAgentsPct = agentsBaselineBytes > 0
      ? Number((((agentsBaselineBytes - combined.bytes) / agentsBaselineBytes) * 100).toFixed(1))
      : null;
    perRoleTotals[role] = {
      label: def.label,
      l1_bytes: coreStats ? coreStats.bytes : 0,
      l1_est_tokens: coreStats ? coreStats.est_tokens : 0,
      l2_bytes: st ? st.bytes : 0,
      l2_est_tokens: st ? st.est_tokens : 0,
      resident_bytes: combined.bytes,
      resident_est_tokens: combined.est_tokens,
      resident_est_tokens_cjk: combined.est_tokens_cjk,
      baseline_claude_plus_ss_bytes: claudeBaselineBytes,
      baseline_claude_plus_ss_est_tokens: claudeBaselineTokens,
      saved_vs_claude_bytes: savedVsClaudeBytes,
      saved_vs_claude_pct: savedVsClaudePct,
      saved_vs_agents_pct: savedVsAgentsPct,
    };
  }

  const proceduralStats = [];
  let proceduralTotalBytes = 0;
  let proceduralTotalTokens = 0;
  let proceduralTotalTokensCjk = 0;
  for (const item of manifest.layers.procedural) {
    const st = statFile(item.path);
    if (!st) continue;
    proceduralTotalBytes += st.bytes;
    proceduralTotalTokens += st.est_tokens;
    proceduralTotalTokensCjk += st.est_tokens_cjk;
    proceduralStats.push({ id: item.id, trigger: item.trigger, ...st });
  }

  return {
    schema: 'seat-rule-layers-measure/1',
    divisor,
    baseline,
    layers: {
      l1_core: { max_bytes: manifest.layers.core.max_bytes, ...coreStats },
      l2_roles: rolesStats,
      l3_procedural: {
        count: proceduralStats.length,
        total_bytes: proceduralTotalBytes,
        total_est_tokens: proceduralTotalTokens,
        total_est_tokens_cjk: proceduralTotalTokensCjk,
        items: proceduralStats,
      },
    },
    per_role_resident: perRoleTotals,
  };
}

module.exports = {
  DEFAULT_ROOT,
  MANIFEST_REL,
  DEFAULT_TOKEN_DIVISOR,
  estimateTokens,
  loadManifest,
  getAllowlistedSeats,
  normalizeSeatMember,
  seatMatchesAllowlist,
  roleFromSeatAddress,
  resolveSeatAddress,
  resolveSeatRuleRole,
  isRuleLayersActive,
  resolveContainedPath,
  renderLayeredContext,
  resolveForSession,
  checkLayers,
  measureLayers,
};
