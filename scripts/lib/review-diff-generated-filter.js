#!/usr/bin/env node
/**
 * review-diff-generated-filter.js — drop committed generated code from a diff BEFORE it is sent to an
 * external reviewer (dispatch-review.sh calls it ahead of the outbound secret scan).
 *
 *   node review-diff-generated-filter.js --in DIFF --out FILTERED [--repo DIR --base SHA]
 *   exit 0  FILTERED written (a "生成碼略過：<paths>" line is prepended when anything was dropped)
 *   exit 3  every file section in DIFF is generated: nothing left to review, FILTERED not written
 *   exit 2  usage / unreadable input
 *   stdout: JSON {"skipped":[paths],"kept":N}
 *
 * Generated = (a) `linguist-generated` is set/true in the .gitattributes of the --base commit (the review merge-base;
 * worktree, branch-only and info/attributes lines are ignored; no --base = no attribute skip), or
 * (b) a default pattern: gen/**, *_pb.ts, *_pb.rs, *.pb.go, *_pb2.py. The secret-scan rules are NOT relaxed:
 * a long base64 run in a non-generated path is still refused downstream.
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const DEFAULT_RES = [/(^|\/)gen\//, /_pb\.ts$/, /_pb\.rs$/, /\.pb\.go$/, /_pb2\.py$/];

// Attributes come ONLY from the review merge-base tree: the branch under review (worktree .gitattributes,
// .git/info/attributes, uncommitted edits) must not be able to exempt its own files from the outbound scan.
// `git check-attr --source` still reads info/attributes, so the base tree's .gitattributes files are copied into a
// throwaway repo and asked there. No base (or an unreadable base tree) = no attribute skip.
function baseAttrChecker(repo, base) {
  if (!repo || !base) return () => false;
  const g = (args, cwd, extra) => spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 << 20, ...extra });
  const ls = g(['-C', repo, 'ls-tree', '-r', '--name-only', base], undefined);
  if (ls.status !== 0) return () => false;
  const files = (ls.stdout || '').split('\n').filter((f) => f === '.gitattributes' || f.endsWith('/.gitattributes'));
  if (!files.length) return () => false;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rdgf-attr-'));
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1' };
  delete env.GIT_DIR; delete env.GIT_WORK_TREE; delete env.GIT_INDEX_FILE;
  try {
    if (g(['init', '-q', tmp], undefined, { env }).status !== 0) return () => false;
    for (const f of files) {
      const c = spawnSync('git', ['-C', repo, 'show', `${base}:${f}`], { encoding: 'buffer', maxBuffer: 64 << 20 });
      if (c.status !== 0) return () => false;
      const dest = path.join(tmp, f);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, c.stdout);
    }
    return (p) => {
      const r = g(['-C', tmp, 'check-attr', 'linguist-generated', '--', p], undefined, { env });
      if (r.status !== 0) return false;
      const m = /: linguist-generated: (.*)$/m.exec(r.stdout || '');
      return !!m && (m[1] === 'true' || m[1] === 'set');
    };
  } catch (e) { return () => false; }
  // tmp is removed by cleanup() at process exit
  finally { CLEAN.push(tmp); }
}
const CLEAN = [];
function cleanup() { for (const d of CLEAN.splice(0)) try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { /* best effort */ } }

function isGenerated(p, attr) {
  if (DEFAULT_RES.some((re) => re.test(p))) return true;
  return !!attr && attr(p);
}

function filterDiff(text, attr) {
  const lines = text.split('\n');
  const out = [];
  const skipped = [];
  let kept = 0;
  let dropping = false;
  for (const line of lines) {
    const m = /^diff --git a\/(\S+) b\/(\S+)$/.exec(line);
    if (m) {
      const p = m[2];
      dropping = isGenerated(p, attr);
      if (dropping) skipped.push(p); else kept += 1;
    }
    if (!dropping) out.push(line);
  }
  return { text: out.join('\n'), skipped, kept };
}

function main(argv) {
  let inF = '', outF = '', repo = '', base = '';
  for (let i = 0; i < argv.length; i += 2) {
    if (argv[i] === '--in') inF = argv[i + 1];
    else if (argv[i] === '--out') outF = argv[i + 1];
    else if (argv[i] === '--repo') repo = argv[i + 1] ? path.resolve(argv[i + 1]) : '';
    else if (argv[i] === '--base') base = argv[i + 1] || '';
    else { process.stderr.write(`unknown arg ${argv[i]}\n`); return 2; }
  }
  if (!inF || !outF) { process.stderr.write('usage: --in DIFF --out FILTERED [--repo DIR --base SHA]\n'); return 2; }
  let text;
  try { text = fs.readFileSync(inF, 'utf8'); } catch (e) { process.stderr.write(`unreadable: ${inF}\n`); return 2; }
  const r = filterDiff(text, baseAttrChecker(repo && fs.existsSync(repo) ? repo : '', base));
  cleanup();
  process.stdout.write(JSON.stringify({ skipped: r.skipped, kept: r.kept }) + '\n');
  if (r.skipped.length && r.kept === 0) return 3;
  const body = r.skipped.length ? `生成碼略過：${r.skipped.join(', ')}\n${r.text}` : r.text;
  fs.writeFileSync(outF, body);
  return 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
module.exports = { filterDiff, isGenerated };
