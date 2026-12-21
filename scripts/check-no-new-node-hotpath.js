#!/usr/bin/env node
'use strict';
// Shrink-only baseline gate (rust-hotpath P0): no NEW node hot-path file may appear.
// Hot-path set = hooks/*.js (non-test) plus every script hooks/hooks.json runs through `node`.
// The allowlist (scripts/hotpath-node-baseline.json) may only shrink: a file not on it is red,
// and an entry whose file no longer exists is red too (remove it in the phase that migrates it).
// Usage: check-no-new-node-hotpath.js [--root <repo>] [--baseline <file>] [--write-baseline]
const fs = require('fs');
const path = require('path');
const { unwrapHookCommand } = require('./lib/chain-command.js');

function args(argv) {
  const o = { root: path.resolve(__dirname, '..'), baseline: null, write: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--root') o.root = path.resolve(argv[++i]);
    else if (argv[i] === '--baseline') o.baseline = path.resolve(argv[++i]);
    else if (argv[i] === '--write-baseline') o.write = true;
  }
  if (!o.baseline) o.baseline = path.join(o.root, 'scripts', 'hotpath-node-baseline.json');
  return o;
}

function currentSet(root, unsupported = []) {
  const set = new Set();
  const dir = path.join(root, 'hooks');
  for (const n of fs.readdirSync(dir)) {
    if (n.endsWith('.js') && !n.endsWith('.test.js')) {
      const body = fs.readFileSync(path.join(dir, n), 'utf8');
      if (body.includes('已刪 hook 的墓碑')) continue;
      set.add(`hooks/${n}`);
    }
  }
  const json = JSON.parse(fs.readFileSync(path.join(dir, 'hooks.json'), 'utf8'));
  for (const groups of Object.values(json.hooks)) {
    for (const g of groups) {
      for (const h of g.hooks) {
        const cmd = unwrapHookCommand(h.command || '');
        for (const seg of cmd.split(/&&|\|\||;|\||\n/)) {
          // executable position only: skip VAR=value prefixes, then the first word must be node
          const words = seg.trim().split(/\s+/).filter(Boolean);
          let i = 0;
          while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) i++;
          if (!/^(?:\S*\/)?node$/.test(words[i] || '')) continue;
          i++;
          while (i < words.length && words[i].startsWith('-')) i++;
          const m = /^["']?\$\{CLAUDE_PLUGIN_ROOT\}\/([\w./-]+\.(?:js|mjs|cjs))["']?$/.exec(words[i] || '');
          if (m) set.add(m[1]); else unsupported.push(seg.trim());
        }
      }
    }
  }
  return set;
}

function check(root, baselineFile) {
  const base = new Set(JSON.parse(fs.readFileSync(baselineFile, 'utf8')).files);
  const unsupported = [];
  const cur = currentSet(root, unsupported);
  const problems = [];
  for (const c of unsupported) problems.push(`unsupported node command form (cannot see which script it runs): ${c}`);
  for (const f of [...cur].sort()) if (!fs.existsSync(path.join(root, f))) problems.push(`hot-path file referenced but missing on disk: ${f}`);
  for (const f of [...cur].sort()) if (!base.has(f)) problems.push(`NEW node hot-path file not on baseline: ${f}`);
  for (const f of [...base].sort()) if (!cur.has(f)) problems.push(`baseline entry has no file (remove it, the list only shrinks): ${f}`);
  return problems;
}

if (require.main === module) {
  const o = args(process.argv.slice(2));
  if (o.write) {
    const files = [...currentSet(o.root)].sort();
    fs.writeFileSync(o.baseline, `${JSON.stringify({ note: 'Shrink-only allowlist of existing node hot-path files; remove entries when a phase migrates the file (rust-hotpath plan). Never add.', files }, null, 2)}\n`);
    process.stdout.write(`wrote ${files.length} entries\n`);
  } else {
    const problems = check(o.root, o.baseline);
    if (problems.length) { process.stderr.write(`${problems.join('\n')}\n`); process.exit(1); }
    process.stdout.write('ok: no new node hot-path files\n');
  }
}
module.exports = { currentSet, check };
