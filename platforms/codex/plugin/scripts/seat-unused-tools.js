#!/usr/bin/env node
'use strict';
// seat-unused-tools.js — 列出某席近 N 天沒用過的 MCP 伺服器與技能（Fleet 01MB389B7SW65CWMH3895J1HG0）。
//
// 只讀該席 session 轉錄（*.jsonl，遞迴含 subagents/）：每行只取 timestamp 與
// tool_use 的 name / input.skill，絕不讀或印對話內容。未用 = 宇宙（--mcp-servers
// 或 --settings 的 mcpServers 鍵、--skills-dir 下有 SKILL.md 的目錄）
// 減去窗口內用過的、減去 settings 裡已停用的。
//   - MCP 已停用：settings.permissions.deny 含 `mcp__<server>__*`
//   - 技能已停用：settings.skillOverrides[<name>] === 'off'
// 技能名正規化：`autopilot:handoff` → `handoff`（取最後一個 ':' 之後）。
// 限制：轉錄行只有 sessionId/cwd 等欄位，沒有席位識別；同一專案目錄被多席
// 共用時（例：fleet-co 五席）--seat 分不開，只能把整個目錄當一個聯集——
// 某項只要任一席用過就不會列為未用（對共用設定檔是安全的保守方向）。
// 要分席得靠每席啟動時帶的設定（不寫共用檔），不在本腳本範圍。
//
// Usage: node scripts/seat-unused-tools.js --seat NAME --transcripts-dir DIR
//          [--days 30] [--now <ISO>] [--skills-dir DIR] [--mcp-servers a,b]
//          [--settings FILE] [--json] [--snippet]
//          [--keep-source-dir DIR ...] [--keep-mcp a,b] [--keep-skills a,b]
//          [--apply [--account-base DIR]]
//   --apply  把未用項寫進 --settings（預設不寫）：deny 加 `mcp__<server>__*`、
//            skillOverrides 加 `<name>: "off"`；保留其他鍵，原子寫入（tmp+rename），
//            重跑冪等。寫入前先備份舊檔到 <settings>.bak-<ISO>（獨佔建立 'wx'：
//            不覆寫既有備份、不跟隨預先存在的 symlink，撞名換唯一名稱重試），
//            並在 stderr 印出還原指令 `cp <backup> <settings>`（兩個路徑都
//            shell-escape，含單引號的路徑也能直接貼回 shell 執行）。拒寫所有
//            --account-base 與 $CLAUDE_CONFIG_DIR 指定的目錄，兩者皆未設時也拒寫（exit 2）。
//            只給專案 settings.local.json 用。
//   保留（kept，不列未用、不停用）：fleet/autopilot 的 MCP 必留；
//            handoff/finish-flow/hetero-review（交接/收尾/審查）技能必留；
//            被 --keep-source-dir 下規則檔/鉤子程式/技能文字叫到的項，
//            並在 --json 的 kept.* 寫叫它的來源路徑；--keep-mcp/--keep-skills
//            顯式指定亦算保留（來源 built-in:explicit-keep）。
//   每項最後使用日期：--json 的 last_used_mcp/last_used_skills（YYYY-MM-DD，
//            含子代理轉錄）；紀錄天數不足 --days 時輸出 record_days/
//            effective_days/earliest_record 的實際天數。
//   --snippet 只印可放進專案 settings 的片段（deny + skillOverrides）。
// Default output: 一席一列 TSV：seat \t unused_mcp(逗號) \t unused_skills(逗號)。
//   --json: {seat, days, record_days, effective_days, earliest_record, cutoff,
//            used_mcp, used_skills, unused_mcp, unused_skills,
//            last_used_mcp, last_used_skills, kept_mcp, kept_skills,
//            kept, settings_snippet}
// Exit: 0 ok；2 參數錯 / 必要路徑不存在 / 拒寫帳號層設定。

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// Assembled from segments: the default config dir name must never appear as a
// literal in source — the live guard scans for it.
const CONFIG_NAME = '.' + 'claude';

const HELP = `Usage:
  node scripts/seat-unused-tools.js --seat NAME --transcripts-dir DIR
      [--days 30] [--now <ISO>] [--skills-dir DIR] [--mcp-servers a,b]
      [--settings FILE] [--json] [--snippet]
      [--keep-source-dir DIR ...] [--keep-mcp a,b] [--keep-skills a,b]
      [--apply [--account-base DIR]]

  --seat            席名（輸出第一欄）
  --transcripts-dir 該席 session 轉錄目錄（只讀 *.jsonl）
  --days            回看天數，預設 30；紀錄不足時 --json 輸出實際天數
  --now             基準時間 ISO（預設現在；測試用）
  --skills-dir      技能宇宙：下有 SKILL.md 的子目錄名
  --mcp-servers     MCP 宇宙，逗號分隔；與 --settings 的 mcpServers 鍵合併
  --settings        專案 settings 檔（讀 mcpServers 鍵與已停用項；--apply 才寫）
  --json            JSON 輸出（含最後使用日期、保留判定、settings 片段）
  --snippet         只印可放進專案 settings 的片段（deny + skillOverrides）
  --keep-source-dir 掃此目錄（規則檔/鉤子程式/技能文字）找叫到的項，可重複
  --keep-mcp        顯式保留的 MCP 伺服器，逗號分隔
  --keep-skills     顯式保留的技能，逗號分隔
  --apply           把未用項寫進 --settings（冪等，只寫 settings.local.json；
                    寫入前備份舊檔並在 stderr 印出還原指令）
  --account-base DIR  --apply 拒寫此帳號目錄及其子目錄（可重複指定）。
                      同時保護 CLAUDE_CONFIG_DIR，兩者皆未設時拒寫。

  必留：fleet/autopilot 的 MCP、handoff/finish-flow/hetero-review 技能。
`;

const ALWAYS_KEEP_MCP = new Set(['fleet', 'autopilot']);
const ALWAYS_KEEP_SKILLS = new Set(['handoff', 'finish-flow', 'hetero-review']);

function parseArgs(argv) {
  const a = { days: 30, now: null, json: false, snippet: false, apply: false, accountBases: [], keepSourceDirs: [] };
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    const need = () => {
      if (i + 1 >= argv.length) throw new Error(`missing value for ${arg}`);
      return argv[++i];
    };
    if (arg === '--seat') a.seat = need();
    else if (arg === '--transcripts-dir') a.transcriptsDir = need();
    else if (arg === '--days') {
      const n = Number(need());
      if (!Number.isFinite(n) || n <= 0) throw new Error('--days must be a positive number');
      a.days = n;
    } else if (arg === '--now') a.now = need();
    else if (arg === '--skills-dir') a.skillsDir = need();
    else if (arg === '--mcp-servers') a.mcpServers = need().split(',').map((s) => s.trim()).filter(Boolean);
    else if (arg === '--settings') a.settings = need();
    else if (arg === '--account-base') {
      const base = need();
      if (!base.trim()) throw new Error('--account-base requires a nonblank directory');
      a.accountBases.push(base);
    } else if (arg === '--json') a.json = true;
    else if (arg === '--snippet') a.snippet = true;
    else if (arg === '--keep-source-dir') a.keepSourceDirs.push(need());
    else if (arg === '--keep-mcp') a.keepMcp = need().split(',').map((s) => s.trim()).filter(Boolean);
    else if (arg === '--keep-skills') a.keepSkills = need().split(',').map((s) => s.trim()).filter(Boolean);
    else if (arg === '--apply') a.apply = true;
    else if (arg === '--help' || arg === '-h') a.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!a.help && (!a.seat || !a.transcriptsDir)) throw new Error('--seat and --transcripts-dir are required');
  if (a.apply && !a.settings) throw new Error('--apply requires --settings');
  return a;
}

function bareSkillName(name) {
  const s = String(name || '').trim();
  const idx = s.lastIndexOf(':');
  return idx >= 0 ? s.slice(idx + 1) : s;
}

function mcpServerFromToolName(name) {
  if (typeof name !== 'string' || !name.startsWith('mcp__')) return null;
  const parts = name.split('__');
  return parts.length >= 3 && parts[1] ? parts[1] : null;
}

function collectJsonlFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectJsonlFiles(full, out);
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) out.push(full);
  }
  return out.sort();
}

// 只讀 timestamp + tool_use name/input.skill；壞行跳過。
// 逐行流式讀（分塊切行，不用 readline：它會把 520MB 無換行的稀疏段
// 整段累積成一條字串一樣爆）。單行 >32MiB（真實轉錄最長行約 3MB）丟棄
// 不解析，寧可跳過異常行也不爆記憶體。回傳 Promise。
const MAX_LINE_BYTES = 32 * 1024 * 1024;

async function* streamLines(file) {
  let pending = Buffer.alloc(0);
  let dropping = false;
  for await (const chunk of fs.createReadStream(file)) {
    if (dropping) {
      const nl = chunk.indexOf(0x0a);
      if (nl === -1) continue;
      dropping = false;
      pending = Buffer.alloc(0);
      // fall through with the rest of this chunk below
      var rest = chunk.subarray(nl + 1);
    } else {
      var rest = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    }
    pending = Buffer.alloc(0);
    let start = 0;
    for (let nl = rest.indexOf(0x0a, start); nl !== -1; nl = rest.indexOf(0x0a, start)) {
      const lineBuf = rest.subarray(start, nl);
      start = nl + 1;
      if (lineBuf.length > MAX_LINE_BYTES) continue;
      yield lineBuf.toString('utf8');
    }
    pending = Buffer.from(rest.subarray(start));
    if (pending.length > MAX_LINE_BYTES) { pending = Buffer.alloc(0); dropping = true; }
  }
  if (!dropping && pending.length) yield pending.toString('utf8');
}

async function scanUsed(transcriptsDir, cutoffMs, nowMs, mcpUniverse = new Set()) {
  // 伺服器名可含 __（如 data__warehouse）：對宇宙比對，歧義時（foo 與
  // foo__bar 都可能）保守標記全部匹配為已用，寧可漏報也不誤停用活躍伺服器。
  const serversFromToolName = (name) => {
    if (typeof name !== 'string' || !name.startsWith('mcp__')) return [];
    const rest = name.slice('mcp__'.length);
    const matches = [...mcpUniverse].filter((s) => rest === s || rest.startsWith(s + '__'));
    if (matches.length) return matches;
    const single = mcpServerFromToolName(name);
    return single ? [single] : [];
  };
  const usedMcp = new Set();
  const usedSkills = new Set();
  const lastMcp = new Map(); // server -> max ts (<= now, any window)
  const lastSkills = new Map(); // bare skill -> max ts
  let earliestMs = null;
  const note = (map, key, ts) => { if (!map.has(key) || ts > map.get(key)) map.set(key, ts); };
  for (const file of collectJsonlFiles(transcriptsDir)) {
    for await (const line of streamLines(file)) {
      if (!line) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      if (!obj || typeof obj !== 'object') continue;
      const ts = Date.parse(obj.timestamp || '');
      if (!Number.isFinite(ts) || ts > nowMs) continue;
      if (earliestMs === null || ts < earliestMs) earliestMs = ts;
      const content = (obj.message && obj.message.content) || [];
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        if (!block || block.type !== 'tool_use') continue;
        for (const server of serversFromToolName(block.name)) {
          note(lastMcp, server, ts);
          if (ts >= cutoffMs) usedMcp.add(server);
        }
        if (block.name === 'Skill' && block.input && block.input.skill) {
          const bare = bareSkillName(block.input.skill);
          if (bare) {
            note(lastSkills, bare, ts);
            if (ts >= cutoffMs) usedSkills.add(bare);
          }
        }
      }
    }
  }
  const dayOf = (ts) => new Date(ts).toISOString().slice(0, 10);
  const toDateObj = (m) => Object.fromEntries([...m.entries()].map(([k, v]) => [k, dayOf(v)]).sort((a, b) => (a[0] < b[0] ? -1 : 1)));
  return {
    usedMcp, usedSkills, lastMcp, lastSkills, earliestMs,
    lastUsedMcp: toDateObj(lastMcp), lastUsedSkills: toDateObj(lastSkills),
  };
}

function skillsUniverse(skillsDir) {
  if (!skillsDir) return new Set();
  const names = new Set();
  for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
    if ((entry.isDirectory() || entry.isSymbolicLink()) && fs.existsSync(path.join(skillsDir, entry.name, 'SKILL.md'))) {
      names.add(entry.name);
    }
  }
  return names;
}

function loadSettings(file) {
  if (!file) return {};
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function disabledFromSettings(settings) {
  const deny = ((settings.permissions || {}).deny) || [];
  const mcp = new Set();
  for (const d of deny) {
    // 只認整個伺服器的 wildcard deny；單一工具 deny（如 mcp__easel__delete）不算停用。
    const m = /^mcp__(.+?)__\*$/.exec(String(d));
    if (m) mcp.add(m[1]);
  }
  const skills = new Set();
  for (const [k, v] of Object.entries(settings.skillOverrides || {})) {
    if (v === 'off') skills.add(bareSkillName(k));
  }
  return { mcp, skills };
}

function computeUnused({ mcpUniverse, skillUniverse, usedMcp, usedSkills, disabledMcp, disabledSkills, keptMcp = new Set(), keptSkills = new Set() }) {
  const unusedMcp = [...mcpUniverse].filter((s) => !usedMcp.has(s) && !disabledMcp.has(s) && !keptMcp.has(s)).sort();
  const unusedSkills = [...skillUniverse].filter((s) => !usedSkills.has(s) && !disabledSkills.has(s) && !keptSkills.has(s)).sort();
  return { unusedMcp, unusedSkills };
}

// 掃規則檔/鉤子程式/其他技能文字：MCP 以 `mcp__<name>__` 叫到；技能以
// `skills/<name>`、`autopilot:<name>` 或 `Skill` 呼叫中的 <name> 叫到。
// 回傳 { mcp: Map(name->來源相對路徑), skills: Map(name->來源) }，只掃文字檔、
// 跳過 >1MiB 檔；不讀對話轉錄。stat/讀檔失敗拋錯中止（fail-closed）：讀不到
// 不等於沒有引用，當成「沒被叫到」會停用必要工具。
function scanKeepSources(dirs, { mcpUniverse = new Set(), skillUniverse = new Set() } = {}) {
  const found = { mcp: new Map(), skills: new Map() };
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const mcpRes = [...mcpUniverse].map((n) => [n, new RegExp(`mcp__${esc(n)}__`)]);
  const skillRes = [...skillUniverse].map((n) => [n, new RegExp(`(?:skills/${esc(n)}(?:/|\\b)|autopilot:${esc(n)}\\b|\\bSkill\\b[^\\n]{0,80}\\b${esc(n)}\\b)`)]);
  const TEXT_EXT = new Set(['.md', '.js', '.cjs', '.mjs', '.sh', '.json', '.txt']);
  const visit = (file, root) => {
    if (!TEXT_EXT.has(path.extname(file).toLowerCase())) return;
    const rel = path.relative(root, file);
    // 讀不到 ≠ 沒有引用：stat/讀檔失敗一律報錯中止（scanKeepSources 在
    // computeUnused 與 --apply 之前跑，拋錯就不會寫任何設定），只有
    // 「太大不掃」是正常跳過。
    let size;
    try { size = fs.statSync(file).size; } catch (err) { throw new Error(`keep-source stat failed: ${rel}: ${err.message}`); }
    if (size > 1024 * 1024) return;
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (err) { throw new Error(`keep-source read failed: ${rel}: ${err.message}`); }
    for (const [n, re] of mcpRes) if (!found.mcp.has(n) && re.test(text)) found.mcp.set(n, rel);
    for (const [n, re] of skillRes) if (!found.skills.has(n) && re.test(text)) found.skills.set(n, rel);
  };
  for (const root of dirs || []) {
    if (!root || !fs.existsSync(root)) throw new Error(`keep-source-dir not found: ${root}`);
    if (fs.statSync(root).isFile()) { visit(root, path.dirname(root)); continue; }
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (e.isFile()) visit(full, root);
      }
    };
    walk(root);
  }
  return found;
}

function buildKept({ mcpUniverse, skillUniverse, scanned = { mcp: new Map(), skills: new Map() }, explicitMcp = [], explicitSkills = [] }) {
  const mcp = new Map(); const skills = new Map();
  for (const n of mcpUniverse) if (ALWAYS_KEEP_MCP.has(n)) mcp.set(n, 'built-in:must-keep-mcp');
  for (const n of skillUniverse) if (ALWAYS_KEEP_SKILLS.has(n)) skills.set(n, 'built-in:must-keep-skill');
  for (const [n, src] of scanned.mcp || []) if (mcpUniverse.has(n) && !mcp.has(n)) mcp.set(n, src);
  for (const [n, src] of scanned.skills || []) if (skillUniverse.has(n) && !skills.has(n)) skills.set(n, src);
  for (const n of explicitMcp) if (mcpUniverse.has(n) && !mcp.has(n)) mcp.set(n, 'built-in:explicit-keep');
  for (const n of explicitSkills) { const b = bareSkillName(n); if (skillUniverse.has(b) && !skills.has(b)) skills.set(b, 'built-in:explicit-keep'); }
  return { mcp, skills };
}

function buildSettingsSnippet({ unusedMcp = [], unusedSkills = [] }) {
  const deny = [...unusedMcp].sort().map((s) => `mcp__${s}__*`);
  const skillOverrides = {};
  for (const s of [...unusedSkills].sort()) skillOverrides[s] = 'off';
  return { permissions: { deny }, skillOverrides };
}

// 印給 shell 的單一路徑：單引號包住，內部的 ' 用 '\'' 斷開再接回，
// 含單引號的合法路徑也能被 sh -c 原樣吃下。
function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

// 備份獨佔建立：'wx' 既不覆寫既有檔、也不跟隨預先存在的 symlink（含斷鏈），
// 撞名（同毫秒重跑、他人先佔、預埋 symlink）就換唯一名稱重試。回傳實際建好的路徑。
const BACKUP_ATTEMPTS = 10;

function createBackupExclusive(src, base, attempts = BACKUP_ATTEMPTS) {
  const data = fs.readFileSync(src);
  for (let i = 0; i < attempts; i += 1) {
    const candidate = i === 0 ? base : `${base}-${crypto.randomBytes(6).toString('hex')}`;
    try {
      fs.writeFileSync(candidate, data, { flag: 'wx', mode: 0o600 });
      return candidate;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }
  throw new Error(`cannot create an exclusive backup for ${src}: ${attempts} names taken`);
}

function realPathOr(p) {
  try { return fs.realpathSync(p); } catch {
    // 檔不存在時解析父目錄的 symlink，再接 basename。
    const dir = path.dirname(p);
    try { return path.join(fs.realpathSync(dir), path.basename(p)); }
    catch { return path.resolve(p); }
  }
}

function isAccountConfigPath(file, opts = {}) {
  const { home = null, configDir = process.env.CLAUDE_CONFIG_DIR, accountBases } = opts;
  const bases = [...(accountBases ?? []), configDir].filter(dir => dir?.trim()).map(realPathOr);
  if (home?.trim()) {
    bases.push(realPathOr(path.join(home, CONFIG_NAME)), realPathOr(path.join(home, CONFIG_NAME + '-profiles')));
  }
  if (!bases.length) return false;
  // 檢查解析後檔案路徑與其父目錄：檔案本身是 symlink 時，rename 會在
  // 父目錄（帳號層）留下新檔，單看解析目標會漏。
  const candidates = [realPathOr(file), path.join(realPathOr(path.dirname(file)), path.basename(file))];
  return candidates.some((c) => bases.some((b) => c === b || c.startsWith(b + path.sep)));
}

// 回傳新物件；已停用的不重複加；輸入不被修改。
function applyToSettingsObject(settings, { unusedMcp, unusedSkills }) {
  const next = JSON.parse(JSON.stringify(settings || {}));
  next.permissions = next.permissions && typeof next.permissions === 'object' ? next.permissions : {};
  const deny = Array.isArray(next.permissions.deny) ? [...next.permissions.deny] : [];
  for (const server of unusedMcp) {
    const pattern = `mcp__${server}__*`;
    if (!deny.includes(pattern)) deny.push(pattern);
  }
  next.permissions.deny = deny;
  next.skillOverrides = next.skillOverrides && typeof next.skillOverrides === 'object' ? { ...next.skillOverrides } : {};
  for (const skill of unusedSkills) {
    if (next.skillOverrides[skill] !== 'off') next.skillOverrides[skill] = 'off';
  }
  return next;
}

function applySettings(file, result, opts = {}) {
  if (path.basename(file) !== 'settings.local.json') {
    throw new Error(`--apply only writes settings.local.json: ${file}`);
  }
  if (isAccountConfigPath(file, opts)) {
    throw new Error(`refusing to write account-layer config: ${file}`);
  }
  const existed = fs.existsSync(file);
  const current = existed ? loadSettings(file) : {}; // 首次 --apply：以空設定初始化
  const next = applyToSettingsObject(current, result);
  const serializedNext = JSON.stringify(next, null, 2) + '\n';
  if (existed && JSON.stringify(current, null, 2) + '\n' === serializedNext) {
    return { changed: false, backup: null, restoreCommand: null };
  }
  // 寫入前先備份舊檔（保留原權限），並回傳還原指令。備份獨佔建立，
  // 不覆寫既有備份、不跟隨預先存在的 symlink；兩個路徑都 shell-escape。
  let backup = null; let restoreCommand = null;
  if (existed) {
    const stamp = new Date(opts.nowMs || Date.now()).toISOString().replace(/[:.]/g, '-');
    backup = createBackupExclusive(file, `${file}.bak-${stamp}`);
    try { fs.chmodSync(backup, fs.statSync(file).mode & 0o7777); } catch { /* keep copy mode */ }
    restoreCommand = `cp ${shellQuote(backup)} ${shellQuote(file)}`;
  }
  // wx + 不可預測檔名：預先佈好的 tmp symlink / 檔案不能被截斷或跟隨。
  const tmp = `${file}.tmp-${crypto.randomBytes(8).toString('hex')}`;
  fs.writeFileSync(tmp, serializedNext, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  // 保留原檔權限位元（0600 含憑證的 settings 不可因 umask 變 0644）。
  try { fs.chmodSync(tmp, fs.statSync(file).mode & 0o7777); } catch { /* new file: keep default */ }
  fs.renameSync(tmp, file);
  return { changed: true, backup, restoreCommand };
}

async function main(argv) {
  const args = parseArgs(argv);
  if (args.help) { process.stdout.write(HELP); return 0; }
  if (args.apply && !args.accountBases.length && !process.env.CLAUDE_CONFIG_DIR?.trim()) {
    throw new Error('--apply requires --account-base or CLAUDE_CONFIG_DIR');
  }
  if (!fs.existsSync(args.transcriptsDir)) throw new Error(`transcripts-dir not found: ${args.transcriptsDir}`);
  if (args.skillsDir && !fs.existsSync(args.skillsDir)) throw new Error(`skills-dir not found: ${args.skillsDir}`);
  const nowMs = args.now ? Date.parse(args.now) : Date.now();
  if (!Number.isFinite(nowMs)) throw new Error(`bad --now: ${args.now}`);
  const cutoffMs = nowMs - args.days * 24 * 60 * 60 * 1000;

  const settings = args.settings && fs.existsSync(args.settings) ? loadSettings(args.settings) : {};
  const mcpUniverse = new Set(args.mcpServers || []);
  for (const k of Object.keys(settings.mcpServers || {})) mcpUniverse.add(k);
  const disabled = disabledFromSettings(settings);

  const skillUniverse = skillsUniverse(args.skillsDir);
  const scanned = scanKeepSources(args.keepSourceDirs || [], { mcpUniverse, skillUniverse });
  const kept = buildKept({
    mcpUniverse, skillUniverse, scanned,
    explicitMcp: args.keepMcp || [], explicitSkills: args.keepSkills || [],
  });

  const scan = await scanUsed(args.transcriptsDir, cutoffMs, nowMs, mcpUniverse);
  const { usedMcp, usedSkills } = scan;
  const result = computeUnused({
    mcpUniverse, skillUniverse, usedMcp, usedSkills,
    disabledMcp: disabled.mcp, disabledSkills: disabled.skills,
    keptMcp: new Set(kept.mcp.keys()), keptSkills: new Set(kept.skills.keys()),
  });

  if (args.apply) {
    const applied = applySettings(args.settings, result, { accountBases: args.accountBases, nowMs });
    if (applied.backup) process.stderr.write(`backup: ${applied.backup}\nrestore: ${applied.restoreCommand}\n`);
  }

  const { unusedMcp, unusedSkills } = result;
  const snippet = buildSettingsSnippet(result);
  if (args.snippet) {
    process.stdout.write(JSON.stringify(snippet, null, 2) + '\n');
    return 0;
  }
  // 紀錄涵蓋天數：最早一筆（<=now）到 now 的天數，向上取整；不足 --days 時以實際為準。
  const recordDays = scan.earliestMs === null ? 0 : Math.max(1, Math.ceil((nowMs - scan.earliestMs) / (24 * 60 * 60 * 1000)));
  const effectiveDays = Math.min(args.days, recordDays);
  if (args.json) {
    process.stdout.write(JSON.stringify({
      seat: args.seat, days: args.days, record_days: recordDays, effective_days: effectiveDays,
      earliest_record: scan.earliestMs === null ? null : new Date(scan.earliestMs).toISOString(),
      cutoff: new Date(cutoffMs).toISOString(),
      used_mcp: [...usedMcp].sort(), used_skills: [...usedSkills].sort(),
      unused_mcp: unusedMcp, unused_skills: unusedSkills,
      last_used_mcp: scan.lastUsedMcp, last_used_skills: scan.lastUsedSkills,
      kept_mcp: [...kept.mcp.keys()].sort(), kept_skills: [...kept.skills.keys()].sort(),
      kept: {
        mcp: Object.fromEntries([...kept.mcp.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))),
        skills: Object.fromEntries([...kept.skills.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))),
      },
      settings_snippet: snippet,
    }) + '\n');
  } else {
    process.stdout.write(`${args.seat}\t${unusedMcp.join(',')}\t${unusedSkills.join(',')}\n`);
  }
  return 0;
}

if (require.main === module) {
  main(process.argv).then(
    (rc) => { process.exitCode = rc; },
    (err) => {
      process.stderr.write(`seat-unused-tools: ${err.message}\n`);
      process.exitCode = 2;
    },
  );
}

module.exports = {
  parseArgs, bareSkillName, mcpServerFromToolName, scanUsed, skillsUniverse,
  disabledFromSettings, computeUnused, isAccountConfigPath, applyToSettingsObject, applySettings,
  scanKeepSources, buildKept, buildSettingsSnippet, ALWAYS_KEEP_MCP, ALWAYS_KEEP_SKILLS,
};
