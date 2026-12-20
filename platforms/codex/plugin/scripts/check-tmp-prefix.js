#!/usr/bin/env node
'use strict';
// check-tmp-prefix.js — lint: every temp dir/file must carry a tool-name prefix so its owner can be traced.
//
//   node scripts/check-tmp-prefix.js [--root DIR] [--allowlist FILE] [--json] [--log-only]
//
// --log-only (the sync-all / preflight entry): print the report, append one jsonl line {ts, count, findings[file:line], head}
// to ${AUTOPILOT_STATE_DIR:-$HOME/.local/state/autopilot}/tmp-prefix-log.jsonl, and exit 0 even with findings (PM: log first,
// block later; the log is the evidence for turning it into a gate). Without --log-only the exit stays 1 on findings.
//
// Flags (in .sh .bash .js .cjs .mjs under scripts/ hooks/ skills/ bin/; never node_modules, platforms/,
// evidence/, project/, docs/; whole-line comments skipped):
//   - shell `mktemp` with no template, or whose template basename has no tool-name (3+ letters, not "tmp")
//   - JS mkdtemp / mkdtempSync whose prefix literal is empty or generic ("tmp", "tmp-"), or has none
//   - JS spawn of 'mktemp' whose args carry no template
// A template that is only a variable ("$TEMPLATE", `prefix`) is not judged here.
// scripts/tmp-prefix-allowlist.json: [{file, reason}] — whole-file exemptions (stale entries fail the run).
// Exit: 0 clean (or --log-only) | 1 findings | 2 usage.

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const SCAN_DIRS = ['scripts', 'hooks', 'skills', 'bin'];
const EXT = /\.(sh|bash|js|cjs|mjs)$/;
const SKIP_DIR = new Set(['node_modules', 'platforms', 'evidence', 'project', 'docs', '.git', '.claude', '.scratch']);

function walk(dir, out) {
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    if (e.isDirectory()) { if (!SKIP_DIR.has(e.name)) walk(path.join(dir, e.name), out); }
    else if (e.isFile() && EXT.test(e.name)) out.push(path.join(dir, e.name));
  }
}

const GENERIC = new Set(['tmp', 'temp', 'XXX', 'XXXX', 'XXXXX', 'XXXXXX']);
// Split so this scanner's own source is not itself a temp-allocation finding.
const MKTEMP_CALL = 'mk' + 'temp';
const MKDTEMP_CALL = 'mkd' + 'temp';
function namedBase(tpl) {
  // a template whose basename is built from a variable (e.g. "$cfg.XXXXXX") inherits that name
  const rawBase = tpl.replace(/\$\{[^}]*\}/g, (x) => x.replace(/\//g, '_')).replace(/["']/g, '');
  if (/\$/.test(rawBase.slice(rawBase.lastIndexOf('/') + 1).replace(/^\$\{?TMPDIR[^/]*$/, ''))) return true;
  // tpl: raw template text. Drop ${...}, $VAR, quotes; keep basename; need a 3+ letter non-generic word.
  const s = tpl.replace(/\$\{[^}]*\}/g, '').replace(/\$\([^)]*\)/g, '').replace(/\$[A-Za-z_]\w*/g, '').replace(/["'`]/g, '');
  const base = s.slice(s.lastIndexOf('/') + 1).replace(/X{3,}/g, '');
  const words = base.match(/[A-Za-z]{3,}/g) || [];
  return words.some((w) => !GENERIC.has(w.toLowerCase()));
}
function onlyVariable(tpl) {
  return /^["']?(\$\{[^}]*\}|\$[A-Za-z_]\w*)["']?$/.test(tpl);
}

function shellFindings(lines) {
  const res = [];
  const re = new RegExp('(^|[\\s(`|;&=]|\\$\\()' + MKTEMP_CALL + '(?=[\\s)`;|&]|$)', 'g');
  lines.forEach((line, i) => {
    if (/^\s*#/.test(line) || /^\s*(die_\w+|echo|printf)\b/.test(line)) return;
    let m;
    re.lastIndex = 0;
    while ((m = re.exec(line))) {
      const rest = line.slice(m.index + m[0].length);
      // command position only: line start, or after ( ` = | ; & then do
      const pre = line.slice(0, m.index + m[1].length).trim();
      if (pre !== '' && !/(\(|`|=|\||;|&|\bthen|\bdo)$/.test(pre)) continue;
      const argText = rest.split(/[)`;|&]/)[0];
      const args = argText.match(/(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s"'])+/g) || [];
      const nonOpt = [];
      for (let k = 0; k < args.length; k++) {
        const a = args[k];
        if (a === '-t' || a === '-p' || a === '--tmpdir') { if (a === '-p') k++; if (a === '-t') { const t = args[k + 1]; if (t) { nonOpt.push(t); k++; } } continue; }
        if (/^-/.test(a)) continue;
        nonOpt.push(a);
      }
      if (nonOpt.length === 0) { res.push([i + 1, line.trim()]); continue; }
      const tpl = nonOpt[nonOpt.length - 1];
      if (onlyVariable(tpl)) continue;
      if (!namedBase(tpl)) res.push([i + 1, line.trim()]);
    }
  });
  return res;
}

function jsFindings(lines) {
  const res = [];
  lines.forEach((line, i) => {
    if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
    const mk = new RegExp(MKDTEMP_CALL + '(?:Sync)?\\s*\\(').exec(line);
    if (mk) {
      let args = line.slice(mk.index + mk[0].length);
      // capture balanced arg text (same line)
      let depth = 1, end = args.length;
      for (let k = 0; k < args.length; k++) {
        if (args[k] === '(') depth++;
        else if (args[k] === ')') { depth--; if (depth === 0) { end = k; break; } }
      }
      args = args.slice(0, end);
      const lits = [...args.matchAll(/'([^']*)'|"([^"]*)"|`([^`]*)`/g)].map((x) => x[1] ?? x[2] ?? x[3]);
      const hasVarOnly = lits.length === 0 && /[A-Za-z_]\w*/.test(args) && !/tmpdir|TMPDIR/.test(args);
      if (hasVarOnly) return; // variable prefix, not judged
      const last = lits.length ? lits[lits.length - 1] : '';
      if (!namedBase(last.replace(/\$\{[^}]*\}/g, ''))) res.push([i + 1, line.trim()]);
      return;
    }
    const sp = new RegExp('[\'"]' + MKTEMP_CALL + '[\'"]\\s*,\\s*(\\[[^\\]]*\\]|[^)]*)').exec(line);
    if (sp) {
      const lits = [...sp[1].matchAll(/'([^']*)'|"([^"]*)"/g)].map((x) => x[1] ?? x[2]).filter((x) => !/^-/.test(x));
      if (!lits.length || !namedBase(lits[lits.length - 1])) res.push([i + 1, line.trim()]);
    }
  });
  return res;
}

function scan(root, allowlist) {
  const files = [];
  for (const d of SCAN_DIRS) walk(path.join(root, d), files);
  const findings = [];
  const usedAllow = new Set();
  const allowed = new Map(allowlist.map((a) => [a.file, a]));
  for (const f of files.sort()) {
    const rel = path.relative(root, f);
    let txt;
    try { txt = fs.readFileSync(f, 'utf8'); } catch { continue; }
    if (!new RegExp(MKTEMP_CALL + '|' + MKDTEMP_CALL).test(txt)) continue;
    const lines = txt.split('\n');
    const hits = /\.(js|cjs|mjs)$/.test(f) ? jsFindings(lines) : shellFindings(lines);
    if (!hits.length) continue;
    if (allowed.has(rel)) { usedAllow.add(rel); continue; }
    for (const [line, text] of hits) findings.push({ file: rel, line, text: text.slice(0, 160) });
  }
  const stale = allowlist.filter((a) => !usedAllow.has(a.file)).map((a) => a.file);
  return { findings, stale, scanned: files.length };
}

function appendLog(root, r, env) {
  try {
    const stateDir = env.AUTOPILOT_STATE_DIR || path.join(env.HOME || os.homedir(), '.local', 'state', 'autopilot');
    fs.mkdirSync(stateDir, { recursive: true });
    const g = spawnSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
    const head = g.status === 0 ? g.stdout.trim() : null;
    const rec = { ts: new Date().toISOString(), count: r.findings.length, findings: r.findings.map((f) => `${f.file}:${f.line}`), head };
    fs.appendFileSync(path.join(stateDir, 'tmp-prefix-log.jsonl'), JSON.stringify(rec) + '\n');
  } catch (e) { console.error('check-tmp-prefix: log write failed: ' + e.message); }
}

function main(argv) {
  let root = path.resolve(__dirname, '..');
  let allowFile = null, json = false, logOnly = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--root') root = path.resolve(argv[++i]);
    else if (argv[i] === '--allowlist') allowFile = argv[++i];
    else if (argv[i] === '--json') json = true;
    else if (argv[i] === '--log-only') logOnly = true;
    else { console.error('usage: check-tmp-prefix.js [--root DIR] [--allowlist FILE] [--json] [--log-only]'); return 2; }
  }
  if (!allowFile) allowFile = path.join(root, 'scripts', 'tmp-prefix-allowlist.json');
  let allowlist = [];
  if (fs.existsSync(allowFile)) {
    try { allowlist = JSON.parse(fs.readFileSync(allowFile, 'utf8')); } catch (e) { console.error('check-tmp-prefix: bad allowlist: ' + e.message); return 2; }
  }
  const r = scan(root, allowlist);
  if (json) fs.writeSync(1, JSON.stringify(r, null, 2) + "\n");
  for (const f of r.findings) console.error(`${f.file}:${f.line}: unprefixed temp allocation: ${f.text}`);
  for (const s of r.stale) console.error(`stale allowlist entry (no unprefixed call left): ${s}`);
  if (logOnly) appendLog(root, r, process.env);
  if (r.findings.length || r.stale.length) {
    console.error(`check-tmp-prefix: ${r.findings.length} unprefixed call(s), ${r.stale.length} stale allowlist entr(ies). Use a tool-name prefix on every temp allocation.`);
    return logOnly ? 0 : 1;
  }
  console.log(`check-tmp-prefix: OK (${r.scanned} files scanned, ${allowlist.length} allowlisted)`);
  return 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
module.exports = { scan, shellFindings, jsFindings };
