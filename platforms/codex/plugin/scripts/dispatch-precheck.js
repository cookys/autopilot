#!/usr/bin/env node
'use strict';

// dispatch-precheck.js — checklist before dispatch-hetero creates a worktree.
// Plan: project/plans/2026-12-09-dispatch-closeout.md §5.5, appendix D, appendix E.
// Zero LLM. Does not call the hub. A check that cannot run is a one-line log and
// does not block. A real refusal exits 2 and prints the remedy on stderr.
//
//   node scripts/dispatch-precheck.js [--brief <file>] [--size XS|S|M|L|XL]
//     [--timeout <dur>] [--timeout-supplied 0|1] [--effort-supplied 0|1]
//     [--runner <name>] [--no-campaign] [--campaign <id>] [--mission-mode <mode>]
//     [--repo <dir>] [--plans-dir <dir>] [--paths <p> ...] [--worktree-count <n>]
//     [--record-out <file>]
//
// stdout: one JSON object. timeout_applied is true only when --timeout was absent
// and Size is above XS, so the 9m default is never silent.
// Negative control: the S row timeout below is '20m'. Replacing it with '9m'
// must fail scripts/dispatch-precheck.test.js (S without --timeout).

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const SIZE_ROWS = {
  XS: { timeout: '9m', effort: 'low', neon: 'allow', split: false },
  S: { timeout: '20m', effort: 'high', neon: 'allow', split: false },
  // S_compile grades as S everywhere size-based limits apply.
  S_compile: { timeout: '20m', effort: 'high', neon: 'allow', split: false },
  M: { timeout: '45m', effort: 'high', neon: 'refuse', split: false },
  L: { timeout: null, effort: null, neon: 'refuse', split: true },
  XL: { timeout: null, effort: null, neon: 'refuse', split: true },
};

const SIBLING_REF_WARNING = '同 repo 有其他 worktree 正在動 ref 時本輪會作廢';
const MERGE_WORKAROUND = 'pre-merge-commit 讀不到 git merge -F 的訊息。替代做法：merge --no-commit 再 commit -F';
const MISSION_REMEDY = '帶 --campaign <id>，或一般 backlog 工作加 --no-campaign';

function oneLine(text) {
  return String(text || '').split('\n')[0];
}

function loadManaged(configPath) {
  const file = configPath || path.join(__dirname, 'lib', 'managed-paths.json');
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  return {
    managed: cfg.managed || [],
    nonManaged: (cfg.non_managed_patterns || []).map((re) => new RegExp(re)),
  };
}

function isManagedPath(rel, gate) {
  const norm = String(rel || '').replace(/^\.\//, '').replace(/\\/g, '/');
  if (!norm || norm.startsWith('/')) return false;
  return gate.managed.some((p) => norm === p.replace(/\/$/, '') || norm.startsWith(p))
    && !gate.nonManaged.some((re) => re.test(norm));
}

function scopeBlock(text) {
  const re = /```ya?ml\n([\s\S]*?)```/g;
  let m;
  while ((m = re.exec(text))) {
    if (/^scope:/m.test(m[1])) return m[1];
  }
  return '';
}

function parseScope(text) {
  const items = [];
  for (const line of scopeBlock(text).split('\n')) {
    const m = /^\s*-\s*\{\s*id:\s*([\w.-]+)\s*,\s*repo:\s*([\w.-]+)\s*,\s*paths:\s*\[([^\]]*)\]\s*\}/.exec(line);
    if (!m) continue;
    items.push({
      id: m[1],
      repo: m[2],
      paths: m[3].split(',').map((s) => s.trim()).filter(Boolean),
    });
  }
  return items;
}

function pathCovered(file, scopePath) {
  const f = file.replace(/^\.\//, '');
  const p = scopePath.replace(/^\.\//, '');
  if (f === p) return true;
  const prefix = p.endsWith('/') ? p : `${p}/`;
  return f.startsWith(prefix);
}

function listPlanFiles(dir) {
  if (!dir || !fs.existsSync(dir)) return [];
  const out = [];
  const walk = (current) => {
    for (const ent of fs.readdirSync(current, { withFileTypes: true })) {
      if (ent.name === 'node_modules' || ent.name.startsWith('.')) continue;
      const full = path.join(current, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile() && ent.name.endsWith('.md')) out.push(full);
    }
  };
  walk(dir);
  return out;
}

function planCovers(plansDir, rel) {
  for (const file of listPlanFiles(plansDir)) {
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    for (const item of parseScope(text)) {
      if (item.paths.some((p) => pathCovered(rel, p))) return file;
    }
  }
  return '';
}

function headerValue(brief, name) {
  const re = new RegExp(`^${name}:[ \\t]*(.+?)[ \\t]*$`, 'mi');
  const m = re.exec(brief || '');
  return m ? m[1].trim() : '';
}

function normSize(raw) {
  const up = String(raw || '').toUpperCase();
  return up === 'S_COMPILE' ? 'S_compile' : up;
}

function briefSize(brief) {
  const raw = normSize(headerValue(brief, 'Size'));
  return Object.prototype.hasOwnProperty.call(SIZE_ROWS, raw) ? raw : '';
}

function briefPaths(brief) {
  const scope = headerValue(brief, 'Scope');
  if (!scope) return [];
  return scope.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
}

function isSmallTool(brief) {
  return /^(?:Tool-Class|Class|Task-Class):[ \t]*(?:小工具|small-tool)[ \t]*$/mi.test(brief || '');
}

function isNeon(runner) {
  const name = String(runner || '').trim().toLowerCase();
  return name === 'agy' || name === 'neon';
}

function worktreeCount(repo, override) {
  if (override !== undefined && override !== null && override !== '') {
    const n = Number(override);
    return Number.isFinite(n) ? n : null;
  }
  if (!repo) return null;
  const r = spawnSync('git', ['-C', repo, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  const n = (r.stdout.match(/^worktree /gm) || []).length;
  return n;
}

function missionModeOf(opts) {
  if (opts.missionMode) return { mode: String(opts.missionMode).trim(), error: '' };
  if (!opts.repo) return { mode: '', error: '' };
  const gov = path.join(opts.repo, '.claude', 'owner-kernel-governance.json');
  if (!fs.existsSync(gov)) return { mode: 'off', error: '' };
  try {
    const { projectMissionMode } = require('./implementation-campaign-check.js');
    return { mode: projectMissionMode(opts.repo), error: '' };
  } catch (error) {
    return { mode: '', error: error.message || String(error) };
  }
}

function runPrecheck(opts) {
  const warnings = [];
  const logs = [];
  const brief = opts.briefText || '';
  const size = (opts.size && normSize(opts.size)) || briefSize(brief);
  const row = size ? SIZE_ROWS[size] : null;
  if (opts.size && !row) logs.push(`size ignored: ${opts.size}`);

  const timeoutSupplied = opts.timeoutSupplied === true || opts.timeoutSupplied === 1 || opts.timeoutSupplied === '1';
  const effortSupplied = opts.effortSupplied === true || opts.effortSupplied === 1 || opts.effortSupplied === '1';

  let block = null;
  let timeout = timeoutSupplied ? String(opts.timeout || '') : (row && row.timeout) || '9m';
  let timeoutApplied = false;
  let effort = null;
  let effortApplied = false;

  if (row && row.split) {
    block = {
      code: 'size_split',
      message: `Size ${size} 不直接派，先拆單`,
    };
  } else if (row && row.neon === 'refuse' && isNeon(opts.runner)) {
    block = {
      code: 'neon_size',
      message: `Size ${size} 不派 neon（agy），或者先拆成 S`,
    };
  } else if (row && !timeoutSupplied && size !== 'XS') {
    timeout = row.timeout;
    timeoutApplied = true;
    warnings.push(`Size ${size} 未帶 --timeout，不沿用預設 9m，改套 ${row.timeout}（effort ${row.effort}）`);
    if (!effortSupplied && row.effort) {
      effort = row.effort;
      effortApplied = true;
    }
  } else if (row && !timeoutSupplied && size === 'XS') {
    timeout = row.timeout;
  }

  const mission = missionModeOf(opts);
  if (mission.error) logs.push(`mission mode unreadable: ${mission.error}`);
  const hasCampaign = Boolean(opts.campaign) || opts.noCampaign === true;
  if (!block && mission.mode === 'enforce' && !hasCampaign) {
    block = {
      code: 'mission_enforce',
      message: `Mission enforce mode refuses this dispatch. ${MISSION_REMEDY}`,
    };
  }

  let sibling = null;
  try {
    const count = worktreeCount(opts.repo, opts.worktreeCount);
    if (count !== null && count > 1) {
      sibling = SIBLING_REF_WARNING;
      warnings.push(sibling);
    }
  } catch (error) {
    logs.push(`worktree list failed: ${error.message || error}`);
  }

  let gate = opts.gate || null;
  if (!gate) {
    try {
      gate = loadManaged(opts.managedPathsFile);
    } catch (error) {
      logs.push(oneLine(`managed paths unreadable: ${error.message || error}`));
      gate = { managed: [], nonManaged: [] };
    }
  }
  try {
    const paths = [];
    for (const p of [...(opts.paths || []), ...briefPaths(brief)]) {
      const norm = String(p).replace(/^\.\//, '').replace(/\\/g, '/');
      if (norm && !paths.includes(norm)) paths.push(norm);
    }
    const plansDir = opts.plansDir || (opts.repo ? path.join(opts.repo, 'project', 'plans') : '');
    if (plansDir && !fs.existsSync(plansDir)) {
      if (paths.some((p) => isManagedPath(p, gate))) logs.push(`計畫目錄讀不到，缺計畫檔檢查略過: ${plansDir}`);
    } else if (plansDir) {
      for (const rel of paths) {
        if (!isManagedPath(rel, gate)) continue;
        let covered = '';
        try { covered = planCovers(plansDir, rel); } catch (error) {
          logs.push(oneLine(`plan scan failed: ${error.message || error}`));
          break;
        }
        if (!covered) {
          warnings.push(`缺計畫檔：${rel} 落在 managed paths，找不到含它的 scope 計畫檔（只提醒，不擋）`);
        }
      }
    }
  } catch (error) {
    logs.push(oneLine(`managed path check failed: ${error.message || error}`));
  }

  const reviewCap = isSmallTool(brief) ? 2 : null;
  const result = {
    ok: !block,
    block,
    warnings,
    logs,
    size: size || null,
    timeout: timeout || null,
    timeout_applied: timeoutApplied,
    effort,
    effort_applied: effortApplied,
    review_cap: reviewCap,
    merge_workaround: MERGE_WORKAROUND,
    sibling_ref_warning: sibling,
  };
  return result;
}

function parseArgs(argv) {
  const out = {
    paths: [],
    timeoutSupplied: false,
    effortSupplied: false,
    noCampaign: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      out.help = true;
      continue;
    }
    if (arg === '--no-campaign') {
      out.noCampaign = true;
      continue;
    }
    if (!arg.startsWith('--')) throw new Error(`unknown arg: ${arg}`);
    const key = arg.slice(2);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`missing --${key} value`);
    i += 1;
    if (key === 'paths') out.paths.push(...value.split(',').map((s) => s.trim()).filter(Boolean));
    else if (key === 'timeout-supplied') out.timeoutSupplied = value === '1';
    else if (key === 'effort-supplied') out.effortSupplied = value === '1';
    else if (key === 'worktree-count') out.worktreeCount = value;
    else if (key === 'brief') out.briefFile = value;
    else if (key === 'size') out.size = value;
    else if (key === 'timeout') out.timeout = value;
    else if (key === 'runner') out.runner = value;
    else if (key === 'campaign') out.campaign = value;
    else if (key === 'mission-mode') out.missionMode = value;
    else if (key === 'repo') out.repo = value;
    else if (key === 'plans-dir') out.plansDir = value;
    else if (key === 'record-out') out.recordOut = value;
    else if (key === 'managed-paths') out.managedPathsFile = value;
    else throw new Error(`unknown arg: --${key}`);
  }
  if (out.timeout && !argv.includes('--timeout-supplied')) out.timeoutSupplied = true;
  return out;
}

function main(argv) {
  let args;
  try { args = parseArgs(argv); } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 2;
  }
  if (args.help) {
    process.stdout.write('usage: dispatch-precheck.js [--brief file] [--size XS|S|M|L|XL] [--timeout dur] [--runner name] [--no-campaign] [--campaign id] [--paths p] [--plans-dir dir] [--worktree-count n] [--record-out file]\n');
    process.stdout.write(`${MERGE_WORKAROUND}\n`);
    return 0;
  }
  let briefText = '';
  if (args.briefFile) {
    try { briefText = fs.readFileSync(args.briefFile, 'utf8'); } catch (error) {
      process.stderr.write(`precheck: brief unreadable (${error.message}); continuing\n`);
    }
  }
  let result;
  try {
    result = module.exports.runPrecheck({ ...args, briefText });
  } catch (error) {
    process.stderr.write(`precheck: ${oneLine(error.message || error)}\n`);
    return 0;
  }
  const json = `${JSON.stringify(result)}\n`;
  process.stdout.write(json);
  for (const line of result.logs) process.stderr.write(`precheck: ${line}\n`);
  for (const line of result.warnings) process.stderr.write(`precheck: ${line}\n`);
  if (args.recordOut) {
    try {
      fs.mkdirSync(path.dirname(args.recordOut), { recursive: true });
      fs.writeFileSync(args.recordOut, json);
    } catch (error) {
      process.stderr.write(`precheck: record not written (${error.message})\n`);
    }
  }
  if (result.block) {
    process.stderr.write(`precheck: ${result.block.message}\n`);
    return 2;
  }
  return 0;
}

module.exports = {
  runPrecheck,
  main,
  parseScope,
  isManagedPath,
  loadManaged,
  SIZE_ROWS,
  SIBLING_REF_WARNING,
  MERGE_WORKAROUND,
  MISSION_REMEDY,
};

if (require.main === module) process.exit(main(process.argv.slice(2)));
