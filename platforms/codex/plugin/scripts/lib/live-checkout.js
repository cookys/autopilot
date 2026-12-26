'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { segments, commandPosition } = require('./bash-launch-rules.js');
const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
const expandHome = (p, home) => p.startsWith('~/') ? path.join(home, p.slice(2)) : p.startsWith('$HOME/') ? path.join(home, p.slice(6)) : p;
function liveRoots({ pluginRoot, env } = {}) {
  const e = env || process.env; const home = os.homedir(); const out = [];
  const add = (p) => { const r = real(p); if (r && !out.includes(r)) out.push(r); };
  const fromEnv = typeof e.AUTOPILOT_LIVE_CHECKOUT === 'string' && e.AUTOPILOT_LIVE_CHECKOUT.trim() ? e.AUTOPILOT_LIVE_CHECKOUT : null;
  add(expandHome(fromEnv || path.join(home, 'projects', 'autopilot'), home));
  if (pluginRoot) { try { if (fs.statSync(path.join(pluginRoot, '.git')).isDirectory()) add(pluginRoot); } catch { /* not a live checkout */ } }
  return out;
}
function isLive(dir, roots) {
  if (!dir || !Array.isArray(roots) || !roots.length) return false;
  let cur = real(dir) || path.resolve(dir);
  for (;;) { if (fs.existsSync(path.join(cur, '.git'))) return roots.some((r) => real(r) === cur); const p = path.dirname(cur); if (p === cur) return false; cur = p; }
}
function literal(p, base, home) {
  if (!p || /[$`*\?[]/.test(p)) return null;
  const e = expandHome(p, home); return path.isAbsolute(e) ? path.resolve(e) : base ? path.resolve(base, e) : null;
}
function dangerous(verb, args) {
  if (['merge', 'rebase', 'cherry-pick'].includes(verb) && args.includes('--abort')) return false;
  if (['merge', 'pull', 'rebase', 'cherry-pick', 'revert', 'commit', 'am'].includes(verb)) return true;
  if (verb === 'reset') {
    if (args.some((a) => ['--hard', '--soft', '--mixed', '--keep', '--merge'].includes(a))) return true;
    return args.some((a) => !a.startsWith('-') && a !== 'HEAD');
  }
  if (verb === 'switch') return !(args.includes('--detach') || args.includes('-d'));
  if (verb === 'checkout') {
    if (args.includes('-b') || args.includes('-B')) return true;
    if (args.includes('--detach') || args.includes('-d') || args.includes('--')) return false;
    const first = args.find((a) => !a.startsWith('-')); return !!first && !/^[0-9a-f]{40}$/.test(first);
  }
  return false;
}
function liveGitHit(command, { cwd, roots } = {}) {
  if (!command || !Array.isArray(roots) || !roots.length) return null;
  const home = os.homedir(); let cur = cwd ? path.resolve(cwd) : null;
  for (const seg of segments(String(command))) {
    let pos; try { pos = commandPosition(seg.text, { decode: true }); } catch { continue; }
    if (!pos.head) continue;
    if (pos.head === 'cd') { cur = pos.rest.length === 1 ? literal(pos.rest[0], cur, home) : null; continue; }
    if (pos.head !== 'git') continue;
    let dir = null; let i = 0; const a = pos.rest;
    while (i < a.length && a[i].startsWith('-') && a[i] !== '--') {
      if (a[i] === '-C') { dir = literal(a[i + 1], cur, home); i += 2; }
      else if (['-c', '--git-dir', '--work-tree'].includes(a[i])) i += 2;
      else i += 1;
    }
    const verb = a[i]; if (!verb || !dangerous(verb, a.slice(i + 1))) continue;
    const eff = dir || cur; if (!eff || !isLive(eff, roots)) continue;
    return { verb, dir: eff };
  }
  return null;
}
function hint(dir) {
  return '這是線上目錄，全帳號的席都在跑它；換版只能用換版工具。\n開發與合併請到 ~/projects/autopilot-dev（沒有就先 git clone），或自己的工作樹。';
}
module.exports = { liveRoots, isLive, liveGitHit, hint };
