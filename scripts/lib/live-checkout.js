'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { segments, commandPosition } = require('./bash-launch-rules.js');
const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
const expandHome = (p, home) => {
  if (p === '~' || p === '$HOME' || p === '${HOME}') return home;
  if (p.startsWith('~/')) return path.join(home, p.slice(2));
  if (p.startsWith('$HOME/')) return path.join(home, p.slice(6));
  if (p.startsWith('${HOME}/')) return path.join(home, p.slice(8));
  if (p.startsWith('~')) return null; // ~user: uncomputable, never judged
  return p;
};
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
  if (!p) return null;
  const e = expandHome(p, home);
  if (e === null || /[$`*\?[]/.test(e)) return null;
  return path.isAbsolute(e) ? path.resolve(e) : base ? path.resolve(base, e) : null;
}
function dangerous(verb, args) {
  if (['merge', 'rebase', 'cherry-pick'].includes(verb) && args.includes('--abort')) return false;
  if (['merge', 'pull', 'rebase', 'cherry-pick', 'revert', 'commit', 'am'].includes(verb)) return true;
  if (verb === 'reset') {
    const dd = args.indexOf('--');
    const pre = dd >= 0 ? args.slice(0, dd) : args; // paths after -- are restores, not a reset target
    if (pre.some((a) => ['--hard', '--soft', '--mixed', '--keep', '--merge'].includes(a))) return true;
    return pre.some((a) => !a.startsWith('-') && a !== 'HEAD');
  }
  if (verb === 'switch') return !(args.includes('--detach') || args.includes('-d'));
  if (verb === 'checkout') {
    if (args.some((a) => a === '-b' || a === '-B' || /^-[bB].+/.test(a))) return true;
    if (args.includes('--detach') || args.includes('-d') || args.includes('--')) return false;
    const first = args.find((a) => !a.startsWith('-')); return !!first && !/^[0-9a-f]{40}$/.test(first);
  }
  return false;
}
function liveGitHit(command, { cwd, roots } = {}) {
  if (!command || !Array.isArray(roots) || !roots.length) return null;
  const home = os.homedir();
  // Cwd per shell level: a `cd` inside a `( … )` subshell must not leak to the outer shell.
  const cwdByLvl = new Map([[0, cwd ? path.resolve(cwd) : null]]);
  for (const seg of segments(String(command))) {
    if (!cwdByLvl.has(seg.lvl)) cwdByLvl.set(seg.lvl, seg.plvl != null && cwdByLvl.has(seg.plvl) ? cwdByLvl.get(seg.plvl) : null);
    let cur = cwdByLvl.get(seg.lvl);
    let pos; try { pos = commandPosition(seg.text, { decode: true }); } catch { continue; }
    if (!pos.head) continue;
    if (pos.head === 'cd') {
      // No argument (`cd` = $HOME, depends on session state) or `cd -` (OLDPWD) is unknown; a
      // single literal target is tracked, anything else ($VAR, glob, $()) makes the cwd unknown.
      cwdByLvl.set(seg.lvl, pos.rest.length === 1 && pos.rest[0] !== '-' ? literal(pos.rest[0], cur, home) : null);
      continue;
    }
    if (pos.head !== 'git') continue;
    let dir = null; let unknown = false; let i = 0; const a = pos.rest;
    while (i < a.length && a[i].startsWith('-') && a[i] !== '--') {
      if (a[i] === '-C') { // successive -C stack: each resolves against the previous one
        dir = literal(a[i + 1], dir || cur, home); if (dir === null) unknown = true; i += 2;
      } else if (a[i].startsWith('-C') && a[i].length > 2) {
        dir = literal(a[i].slice(2), dir || cur, home); if (dir === null) unknown = true; i += 1;
      } else if (a[i] === '--git-dir' || a[i] === '--work-tree' || a[i].startsWith('--git-dir=') || a[i].startsWith('--work-tree=')) {
        unknown = true; i += a[i].includes('=') ? 1 : 2; // target repo is not the -C/cwd repo
      } else if (a[i] === '-c') i += 2;
      else i += 1;
    }
    if (unknown) continue; // uncomputable -C / --git-dir / --work-tree: never fall back to cwd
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
if (require.main === module) {
  const [cmd, dir] = process.argv.slice(2);
  if (cmd !== 'check' || !dir || process.argv.length !== 4) process.exit(2);
  if (isLive(dir, liveRoots({ pluginRoot: null, env: process.env }))) {
    process.stderr.write(hint(dir) + '\n');
    process.exit(3);
  }
}
