#!/usr/bin/env node
'use strict';
// export-public.js -- allowlist export of the dev repo into a target directory (3.0.0 relayout, plan section C2).
// Node built-ins only. Default is a dry run; --write copies. It never creates a repo, never pushes.
//
//   node tools/release/export-public.js <target-dir> [--write] [--ref <rev>] [--repo <dir>] [--strict] [--verify-bin]
//
// Source of truth is the git tree of --ref (default HEAD): only TRACKED files can ever be exported, an untracked
// file in the work tree is invisible. A path is exported when it matches the allowlist AND no exclusion matches
// (exclusion first at every level). --strict also fails when a tracked top-level entry is neither allowlisted nor
// on the known-excluded list (the plan's "unregistered path fails" rule); without it such paths are only counted.
// Target must be outside the repo and must not exist or must be an empty directory.
// Basenames containing ".test." are excluded at any depth. A relative reference to an excluded
// test file aborts before any write; other excluded targets are reported as dangling references.
// Before any write it also refuses: a non-symlink blob bigger than 3 MiB (git cat-file -s; exactly 3 MiB is
// allowed); a NUL in the first 8000 bytes unless the extension is a known binary; hooks/hooks.json that is not
// JSON or whose ${CLAUDE_PLUGIN_ROOT}/ paths are not in the export set. --verify-bin (only with --write) runs
// node <target>/bin/autopilot.js --help after the copy when that file was written. The same ref is written in
// path order, so two targets get the same bytes and modes.

const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const USAGE = 'usage: export-public.js <target-dir> [--write] [--ref <rev>] [--repo <dir>] [--strict] [--verify-bin]';
const MAX_BLOB = 3 * 1024 * 1024;
const NUL_PROBE = 8000;
const BINARY_OK = new Set(['.png', '.jpg', '.jpeg', '.gif', '.ico', '.webp', '.woff', '.woff2', '.ttf', '.pdf']);

// Top-level directories exported whole (minus exclusions).
const ALLOW_DIRS = [
  '.claude-plugin', '.agents', '.opencode', 'skills', 'agents', 'hooks', 'lib', 'scripts', 'mods', 'bin', 'src',
  'schemas', 'references', 'profiles', 'project-config-template', 'platforms', 'docs/guide', 'docs/dev',
  'docs/assets', 'docs/metrics', '.githooks', 'config',
];
// Root-level files: exact names or prefix patterns (README*, CHANGELOG*, ...).
const ALLOW_ROOT_EXACT = ['LICENSE', 'plugin.json', '.gitattributes', '.gitignore', 'settings.example.json', 'tsconfig.json'];
// Single files outside the allowlisted directories.
const ALLOW_FILES = new Set(['docs/README.md', 'docs/scripts-inventory.md']);
const ALLOW_ROOT_PREFIX = ['README', 'CHANGELOG', 'CONTRIBUTING', 'SECURITY', 'CODE_OF_CONDUCT'];
// Never exported, at any depth: tests depend on unpublished evidence; fixtures/evidence-style files are private.
const EXCLUDE_SEGMENTS = new Set(['tests', 'evals', 'evidence', 'project', '.claude', 'fixtures']);
const EXCLUDE_BASENAME = [/^\.env(\..*)?$/, /\.jsonl$/];
// Known-excluded top-level entries; anything else unregistered trips --strict.
const KNOWN_EXCLUDED_TOP = new Set(['tests', 'evals', 'evidence', 'project', '.claude']);
// Ruled not exported (when in doubt, do not export): whole top-level entries, then narrower path prefixes/files.
// A new path elsewhere stays 'unregistered' until someone rules on it.
const IGNORE_TOP = new Set(['.hippo', '.qc', 'tools', 'skill-creator-workspace', 'website', 'AGENTS.md', 'CLAUDE.md', '.mailmap',
  '.autopilot', '.gitleaksignore', // private mech receipts; scanner config for the dev repo
]);
const IGNORE_PATH = [
  /^docs\/plans\//, /^docs\/mission-[^/]*\.json$/, /^\.github\/workflows\//,
  // mods/tux/index.js only requires the tux test files.
  /^mods\/tux\/index\.js$/,
  // per-mod test runners: every file they run is an excluded test.
  /^mods\/[^/]+\/run-tests\.sh$/,
];

// Qualification exam tooling depends on the unpublished evals/ corpus (PM ruling 01M8XCECBQ): not exported,
// and each Markdown line naming one of these files gets a "not public" note.
const PRIVATE_TOOLS = ['engine-qualify.js', 'engine-qualify.sh', 'qualification-review-provider.js',
  'measure-streamjson-equivalence.js', 'qualification-sweep.sh', 'test-grok-effort.sh'];
const PRIVATE_TOOL_PATHS = new Set(PRIVATE_TOOLS.flatMap((n) => [`scripts/${n}`, `platforms/codex/plugin/scripts/${n}`]));
// Their text is pinned by profile hashes, so it is copied unchanged.
const NO_NOTE = /(^|\/)skills\/(dev-flow|ceo-agent)\/SKILL\.md$/;

function annotate(filePath, buf) {
  if (!filePath.endsWith('.md') || NO_NOTE.test(filePath)) return buf;
  const text = buf.toString('utf8');
  if (!PRIVATE_TOOLS.some((n) => text.includes(n))) return buf;
  return text.split('\n').map((line) => {
    const named = PRIVATE_TOOLS.filter((n) => line.includes(n));
    return named.length ? `${line}（不公開：${named.join('、')}）` : line;
  }).join('\n');
}

function classify(p) {
  const segs = p.split('/');
  const base = segs[segs.length - 1];
  if (segs.includes('.hippo')) return 'excluded';
  if (segs.slice(0, -1).some((s) => EXCLUDE_SEGMENTS.has(s))) return 'excluded';
  if (EXCLUDE_BASENAME.some((re) => re.test(base))) return 'excluded';
  if (base.includes('.test.')) return 'excluded';
  if (IGNORE_TOP.has(segs[0]) || IGNORE_PATH.some((re) => re.test(p))) return 'excluded';
  if (PRIVATE_TOOL_PATHS.has(p)) return 'excluded';
  if (ALLOW_FILES.has(p)) return 'allowed';
  if (segs.length === 1) {
    if (ALLOW_ROOT_EXACT.includes(base) || ALLOW_ROOT_PREFIX.some((x) => base.startsWith(x))) return 'allowed';
    return 'unregistered';
  }
  if (ALLOW_DIRS.some((d) => p.startsWith(d + '/'))) return 'allowed';
  return 'unregistered';
}

function git(repo, args, opts = {}) {
  return execFileSync('git', ['-C', repo, ...args], { maxBuffer: 1 << 30, ...opts });
}

function realExisting(p) {
  // realpath of the deepest existing ancestor, re-joined with the non-existing tail.
  let cur = path.resolve(p);
  const tail = [];
  while (!fs.existsSync(cur)) { tail.unshift(path.basename(cur)); cur = path.dirname(cur); }
  return path.join(fs.realpathSync(cur), ...tail);
}

function checkTarget(repoRoot, target) {
  const t = realExisting(target);
  const r = fs.realpathSync(repoRoot);
  if (t === r || t.startsWith(r + path.sep)) throw new Error(`refusing: target ${t} is inside the repo ${r}`);
  if (fs.existsSync(t)) {
    if (!fs.statSync(t).isDirectory()) throw new Error(`refusing: target ${t} exists and is not a directory`);
    if (fs.readdirSync(t).length) throw new Error(`refusing: target ${t} is not empty`);
  }
  return t;
}

function plan(repo, ref) {
  const out = git(repo, ['ls-tree', '-r', '-z', '--full-tree', ref]).toString('utf8');
  const files = [];
  const tracked = new Set();
  const counts = { allowed: 0, excluded: 0, unregistered: 0 };
  const unregTop = new Map();
  for (const rec of out.split('\0')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    const [mode, type, sha] = rec.slice(0, tab).split(' ');
    const p = rec.slice(tab + 1);
    if (type !== 'blob') continue; // submodule commits are never exported
    tracked.add(p);
    const c = classify(p);
    counts[c]++;
    if (c === 'unregistered') {
      const top = p.split('/')[0];
      if (!KNOWN_EXCLUDED_TOP.has(top)) unregTop.set(top, (unregTop.get(top) || 0) + 1);
    }
    if (c === 'allowed') {
      if (mode === '120000') {
        // A symlink is exported as a symlink only when relative and its target stays inside the allowlist.
        const link = git(repo, ['cat-file', 'blob', sha]).toString();
        const r = path.posix.normalize(path.posix.join(path.posix.dirname(p), link));
        const ok = !link.startsWith('/') && !r.startsWith('..') && (classify(r) === 'allowed' || classify(r + '/_') === 'allowed');
        if (!ok) throw new Error(`refusing: symlink ${p} -> ${link} leaves the allowlist`);
        files.push({ path: p, mode, sha, link });
        continue;
      }
      files.push({ path: p, mode, sha });
    }
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { files, counts, unregTop, tracked };
}

// Size of each exported blob via `git cat-file -s <sha>`.
function blobSizes(repo, blobs) {
  return blobs.map((f) => Number(git(repo, ['cat-file', '-s', f.sha]).toString().trim()));
}

// One `git cat-file --batch` for every blob that still needs a NUL scan. Each record is
// "<sha> <type> <size>\n<bytes>\n".
function batchContents(repo, blobs) {
  const input = blobs.map((f) => f.sha).join('\n') + '\n';
  const buf = git(repo, ['cat-file', '--batch'], { input, maxBuffer: (MAX_BLOB + 128) * blobs.length + 64 });
  const parts = [];
  let i = 0;
  while (i < buf.length) {
    const nl = buf.indexOf(0x0a, i);
    if (nl < 0) break;
    const size = Number(buf.slice(i, nl).toString('utf8').split(' ').pop());
    const start = nl + 1;
    parts.push(buf.subarray(start, start + size));
    i = start + size + 1;
  }
  if (parts.length !== blobs.length) throw new Error('refusing: git cat-file --batch returned an unexpected record count');
  return parts;
}

function checkBlobLimits(repo, files) {
  const blobs = files.filter((f) => !f.link);
  if (!blobs.length) return;
  const sizes = blobSizes(repo, blobs);
  for (let i = 0; i < blobs.length; i++) {
    const size = sizes[i];
    if (size > MAX_BLOB) throw new Error(`refusing: ${blobs[i].path} is ${size} bytes, over the ${MAX_BLOB} byte limit`);
  }
  const need = [];
  for (const f of blobs) {
    if (BINARY_OK.has(path.posix.extname(f.path).toLowerCase())) continue;
    need.push(f);
  }
  if (!need.length) return;
  const contents = batchContents(repo, need);
  for (let i = 0; i < need.length; i++) {
    if (contents[i].subarray(0, NUL_PROBE).includes(0)) {
      throw new Error(`refusing: ${need[i].path} contains a NUL byte and is not an allowed binary type`);
    }
  }
}

function pluginRootRefs(value, found) {
  if (typeof value === 'string') {
    const re = /\$\{CLAUDE_PLUGIN_ROOT\}\/([^\s"']+)/g;
    let m;
    while ((m = re.exec(value))) found.push(m[1]);
  } else if (Array.isArray(value)) {
    for (const v of value) pluginRootRefs(v, found);
  } else if (value && typeof value === 'object') {
    for (const v of Object.values(value)) pluginRootRefs(v, found);
  }
}

function checkHooks(repo, files) {
  const hook = files.find((f) => f.path === 'hooks/hooks.json' && !f.link);
  if (!hook) return;
  const text = git(repo, ['cat-file', 'blob', hook.sha]).toString('utf8');
  let data;
  try { data = JSON.parse(text); } catch (e) {
    throw new Error(`refusing: hooks/hooks.json is not valid JSON (${e.message})`);
  }
  const exported = new Set(files.map((f) => f.path));
  const missing = [];
  const refs = [];
  pluginRootRefs(data, refs);
  for (const rel of refs) if (!exported.has(rel)) missing.push(rel);
  const uniq = [...new Set(missing)].sort();
  if (uniq.length) throw new Error(`refusing: hooks/hooks.json references paths that are not exported: ${uniq.join(' ')}`);
}

const CODE_EXT = new Set(['.js', '.cjs', '.mjs', '.ts', '.tsx']);

// One pass over comments, strings and regex literals; each quoted string becomes "<index>".
function maskJs(text) {
  const strings = [];
  let out = '';
  let i = 0;
  const n = text.length;

  function pushStr(raw) {
    out += `"${strings.push(raw) - 1}"`;
  }

  // Decided on the masked output so far, where comments are already blank.
  function canBeRegex() {
    const before = out.trimEnd();
    // A keyword starts an expression (so `/` can be a regex) only as its own token.
    // Identifier continues (\p{ID_Continue}, $, ZWNJ, ZWJ), a private `#`, a
    // `.` with optional space (`o. throw`, `πthrow`, `this.#in`), or a brace
    // unicode escape (`foo\u{61}throw`) glue it into a name, so the `/` is
    // division. `await` and `yield` can be plain identifiers.
    return before === '' || /(?:[(,=:[!&|?{};]|=>|(?<![\p{ID_Continue}$\u200C\u200D#]|\.\s*|\\u\{[0-9A-Fa-f]+\})(?:throw|typeof|void|delete|case|else|do|instanceof|in|new|return))$/u.test(before);
  }

  function readRegex() {
    let j = i + 1;
    while (j < n) {
      const c = text[j];
      if (c === '\\') { j += 2; continue; }
      if (c === '[') {
        j++;
        while (j < n && text[j] !== '\n' && text[j] !== ']') {
          if (text[j] === '\\') j += 2; else j++;
        }
        if (j < n && text[j] === ']') j++;
        continue;
      }
      if (c === '/' || c === '\n') break;
      j++;
    }
    if (j >= n || text[j] !== '/') return false;
    j++;
    while (j < n && /[A-Za-z]/.test(text[j])) j++;
    out += '0';
    i = j;
    return true;
  }

  // A template with no ${} is a string. Literal text is dropped; each ${} is code,
  // including nested templates and nested braces.
  function readTemplate() {
    i++;
    const pieces = [];
    let lit = '';
    while (i < n) {
      const c = text[i];
      if (c === '\\') { lit += c + (text[i + 1] || ''); i += 2; continue; }
      if (c === '`') {
        i++;
        pieces.push(lit);
        if (pieces.length === 1) pushStr(lit);
        else {
          for (let p = 0; p < pieces.length; p++) out += p % 2 === 0 ? ' ' : `(${pieces[p]})`;
        }
        return;
      }
      if (c === '$' && text[i + 1] === '{') {
        pieces.push(lit);
        lit = '';
        i += 2;
        const saved = out;
        out = '';
        scan(true);
        pieces.push(out);
        out = saved;
        continue;
      }
      lit += c;
      i++;
    }
  }

  function scan(stopBrace) {
    let depth = stopBrace ? 1 : 0;
    while (i < n) {
      const c = text[i];
      if (c === '/' && text[i + 1] === '/') {
        // ECMAScript LineTerminator: LF, CR, U+2028, U+2029. Stopping only at LF
        // swallows the code after a CR/LS/PS (including inside ${}).
        let j = i + 2;
        while (j < n) {
          const d = text[j];
          if (d === '\n' || d === '\r' || d === '\u2028' || d === '\u2029') break;
          j++;
        }
        i = j;
        out += ' ';
        continue;
      }
      if (c === '/' && text[i + 1] === '*') {
        const end = text.indexOf('*/', i + 2);
        i = end < 0 ? n : end + 2;
        out += ' ';
        continue;
      }
      if (c === "'" || c === '"') {
        const q = c;
        let j = i + 1;
        let raw = '';
        while (j < n && text[j] !== q && text[j] !== '\n') {
          if (text[j] === '\\') {
            const len = text.startsWith('\r\n', j + 1) ? 3 : 2;
            raw += text.slice(j, j + len); j += len; continue;
          }
          raw += text[j];
          j++;
        }
        if (j < n && text[j] === q) { i = j + 1; pushStr(raw); }
        else { out += c; i++; }
        continue;
      }
      if (c === '`') { readTemplate(); continue; }
      if (c === '/' && text[i + 1] !== '/' && text[i + 1] !== '*' && canBeRegex()) {
        if (readRegex()) continue;
      }
      if (c === '{') { depth++; out += c; i++; continue; }
      if (c === '}') {
        if (stopBrace) {
          depth--;
          if (depth === 0) { i++; return; }
        }
        out += c;
        i++;
        continue;
      }
      out += c;
      i++;
    }
  }

  scan(false);
  return { code: out, strings };
}

function decodeJsString(raw) {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] !== '\\') { out += raw[i]; continue; }
    const n = raw[++i];
    if (n === undefined) break;
    const simple = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', '\\': '\\', "'": "'", '"': '"', '`': '`' };
    if (Object.prototype.hasOwnProperty.call(simple, n)) { out += simple[n]; continue; }
    if (n === '\n' || n === '\u2028' || n === '\u2029') continue;
    if (n === '\r') { if (raw[i + 1] === '\n') i++; continue; }
    if (n === 'x' && /^[0-9a-fA-F]{2}/.test(raw.slice(i + 1, i + 3))) {
      out += String.fromCharCode(parseInt(raw.slice(i + 1, i + 3), 16));
      i += 2;
      continue;
    }
    if (n === 'u' && raw[i + 1] === '{') {
      const end = raw.indexOf('}', i + 2);
      const hex = end < 0 ? '' : raw.slice(i + 2, end);
      // JS allows any number of hex digits; only the code point is bounded.
      // Strip leading zeros so a long digit run cannot lose precision in parseInt.
      const significant = hex.replace(/^0+/, '') || (hex ? '0' : '');
      if (/^[0-9a-fA-F]+$/.test(significant) && significant.length <= 6) {
        const cp = parseInt(significant, 16);
        if (cp <= 0x10FFFF) {
          out += String.fromCodePoint(cp);
          i = end;
          continue;
        }
      }
    }
    if (n === 'u' && /^[0-9a-fA-F]{4}/.test(raw.slice(i + 1, i + 5))) {
      out += String.fromCharCode(parseInt(raw.slice(i + 1, i + 5), 16));
      i += 4;
      continue;
    }
    if (n >= '0' && n <= '7') {
      let oct = n;
      for (let k = n <= '3' ? 2 : 1; k > 0 && raw[i + 1] >= '0' && raw[i + 1] <= '7'; k--) oct += raw[++i];
      out += String.fromCharCode(parseInt(oct, 8));
      continue;
    }
    out += n;
  }
  return out;
}

function specsIn(filePath, text) {
  const specs = [];
  const ext = path.posix.extname(filePath);
  if (CODE_EXT.has(ext)) {
    // Whole-text match (a call may span lines) on code with comments dropped and string bodies set aside.
    const { code, strings } = maskJs(text);
    const re = /(?:\brequire\s*\(\s*|\bfrom\s*|\bimport\s*\(\s*|\bimport\s*)"(\d+)"/g;
    let m;
    while ((m = re.exec(code))) {
      const spec = decodeJsString(strings[m[1]]);
      if (spec.startsWith('.')) specs.push(spec);
    }
  } else if (ext === '.sh') {
    for (const line of text.split('\n')) {
      const t = line.trim();
      // A fully commented line is not a reference. A source/dot path is still one
      // when a comment or another command follows it on the same line.
      if (t.startsWith('#') || t.startsWith('//') || t.startsWith('*')) continue;
      const quoted = t.match(/^(?:source|\.)\s+(['"])(\.[^'"]+)\1(?=$|[\s;&|<>)])/);
      if (quoted) { specs.push(quoted[2]); continue; }
      const bare = t.match(/^(?:source|\.)\s+(\.[^\s$`;&|<>]+)/);
      if (bare) specs.push(bare[1]);
    }
  }
  return specs;
}

function resolveTracked(from, spec, tracked) {
  if (!spec.startsWith('.')) return null;
  const joined = path.posix.normalize(path.posix.join(path.posix.dirname(from), spec));
  if (joined.startsWith('..') || path.posix.isAbsolute(joined)) return null;
  const candidates = [joined];
  if (!path.posix.extname(joined)) {
    candidates.push(joined + '.js', joined + '.ts', joined + '.json', joined + '/index.js');
  } else if (joined.endsWith('.js')) {
    candidates.push(joined.slice(0, -3) + '.ts');
  }
  for (const c of candidates) if (tracked.has(c)) return c;
  return null;
}

function scanRefs(repo, files, tracked) {
  const broken = new Set();
  const dangling = new Set();
  for (const f of files) {
    if (f.link) continue;
    const ext = path.posix.extname(f.path);
    if (!CODE_EXT.has(ext) && ext !== '.sh') continue;
    const text = git(repo, ['cat-file', 'blob', f.sha]).toString('utf8');
    for (const spec of specsIn(f.path, text)) {
      const to = resolveTracked(f.path, spec, tracked);
      if (!to || classify(to) !== 'excluded') continue;
      const pair = `${f.path} -> ${to}`;
      if (path.posix.basename(to).includes('.test.')) broken.add(pair);
      else dangling.add(pair);
    }
  }
  return { broken: [...broken].sort(), dangling: [...dangling].sort() };
}

function verifyBinHelp(target) {
  const bin = path.join(target, 'bin', 'autopilot.js');
  if (!fs.existsSync(bin)) return;
  const r = spawnSync(process.execPath, [bin, '--help'], { timeout: 20000, encoding: 'utf8' });
  if (r.error) throw new Error(`refusing: bin/autopilot.js --help failed: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`refusing: bin/autopilot.js --help exited ${r.status}`);
}

function main(argv) {
  const args = { write: false, strict: false, verifyBin: false, ref: 'HEAD', repo: path.resolve(__dirname, '..', '..'), target: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--write') args.write = true;
    else if (a === '--strict') args.strict = true;
    else if (a === '--verify-bin') args.verifyBin = true;
    else if (a === '--ref') args.ref = argv[++i];
    else if (a === '--repo') args.repo = path.resolve(argv[++i]);
    else if (a.startsWith('--')) throw new Error(`unknown option ${a}`);
    else if (args.target === null) args.target = a;
    else throw new Error('only one target directory is allowed');
  }
  if (!args.target || (args.verifyBin && !args.write)) throw new Error(USAGE);
  const repoRoot = git(args.repo, ['rev-parse', '--show-toplevel']).toString().trim();
  const target = checkTarget(repoRoot, args.target);
  const { files, counts, unregTop, tracked } = plan(repoRoot, args.ref);
  checkBlobLimits(repoRoot, files);
  checkHooks(repoRoot, files);
  const { broken, dangling } = scanRefs(repoRoot, files, tracked);
  const lines = [`mode: ${args.write ? 'WRITE' : 'dry-run'}  ref: ${args.ref}  target: ${target}`,
    `allowed: ${counts.allowed}  excluded: ${counts.excluded}  unregistered: ${counts.unregistered}`];
  if (unregTop.size) lines.push('unregistered top-level (not exported): ' + [...unregTop].map(([k, v]) => `${k}(${v})`).join(' '));
  for (const d of dangling) lines.push(`dangling reference: ${d}`);
  lines.push(`dangling references: ${dangling.length}`);
  if (broken.length) {
    for (const b of broken) console.error(`broken reference (test file): ${b}`);
    console.log(lines.join('\n'));
    throw new Error('refusing: reference to an excluded test file');
  }
  if (args.strict && unregTop.size) { console.log(lines.join('\n')); throw new Error('--strict: unregistered top-level paths present'); }
  if (!args.write) {
    for (const f of files) lines.push(f.path);
    console.log(lines.join('\n'));
    return;
  }
  for (const f of files) {
    const dest = path.join(target, f.path);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (f.link) { fs.symlinkSync(f.link, dest); continue; }
    fs.writeFileSync(dest, annotate(f.path, git(repoRoot, ['cat-file', 'blob', f.sha])), { mode: f.mode === '100755' ? 0o755 : 0o644 });
  }
  if (args.verifyBin) verifyBinHelp(target);
  lines.push(`wrote ${files.length} files`);
  console.log(lines.join('\n'));
}

if (require.main === module) {
  try { main(process.argv.slice(2)); } catch (e) { console.error(`export-public: ${e.message}`); process.exit(1); }
}
module.exports = { classify, main };
