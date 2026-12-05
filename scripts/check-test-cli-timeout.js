#!/usr/bin/env node
'use strict';

/**
 * check-test-cli-timeout.js — lints *.test.js and *.test.sh under hooks/ and scripts/
 * for child-process / node CLI invocations missing an explicit timeout.
 *
 * Also lints production .js/.sh/.py (and extensionless python-shebang) files under
 * hooks/ and scripts/ for fleet CLI calls. Test files and platforms/ mirrors are
 * out of that scan. Fleet findings are never waived by the timeout baseline:
 *   fleet-bounds       execFile/spawn/execSync missing timeout or maxBuffer
 *   fleet-stderr       stderr sent to /dev/null or set to ignore
 *   fleet-catch-empty  a catch around the call returns []
 *   fleet-tasks-check  a tasks read that checks neither complete nor exit 3 and 4
 *
 * Known limits (heuristic, regex-based; PM ruled to ship as is):
 *   (a) command position: any argument equal to fleet or tasks counts as a fleet call or
 *       tasks subcommand, e.g. a git show call whose revision argument is the word fleet (false positive).
 *   (b) non-executed text: a JS comment such as a commented-out fleet version call and an
 *       echo "x; fleet tasks --json" quoted separator are scanned as calls (false positive).
 *   (c) option data: 'timeout:' or 'maxBuffer:' text inside an env value or argument, e.g.
 *       { env: { NOTE: 'timeout: 5 maxBuffer: 9' } }, counts as the option (false negative);
 *       "stdio: 'ignore'" text in data is likewise read as an option (untested direction).
 *   (d) shell scope: `if fleet version 2>/dev/null; then`, a quoted "$FLEET_BIN" executable and
 *       a `fleet \` line continued by `tasks --json` are missed (false negative); a 2>/dev/null
 *       belonging to another command on the same line, e.g. `git status 2>/dev/null; fleet version`,
 *       is charged to fleet (false positive).
 *   (e) completeness marker: any `complete` in the function, or an unrelated [3, 4], passes
 *       fleet-tasks-check (false negative).
 * Trigger to rewrite with a real tokenizer: the lint misses one real fleet call, or blocks one
 * wrongly; see backlog.
 *
 * Usage:
 *   node scripts/check-test-cli-timeout.js [--check] [--write-baseline] [--root <dir>] [--baseline <path>]
 */

const fs = require('fs');
const path = require('path');

const CALL_RE = /\b(spawnSync|execFileSync|execSync|spawn)\s*\(/g;

function walkTestFiles(dir, exts, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTestFiles(full, exts, out);
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

function extractCallArgs(text, openParenIdx) {
  let depth = 0;
  let quote = null;
  for (let i = openParenIdx; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) {
        return text.slice(openParenIdx + 1, i);
      }
    }
  }
  return text.slice(openParenIdx + 1);
}

function lineNumberAt(text, idx) {
  let line = 1;
  for (let i = 0; i < idx; i++) {
    if (text[i] === '\n') line++;
  }
  return line;
}

function scanJsFile(filePath, rootDir) {
  const text = fs.readFileSync(filePath, 'utf8');
  const rel = path.relative(rootDir, filePath).replace(/\\/g, '/');
  const violations = [];
  CALL_RE.lastIndex = 0;
  let m;
  while ((m = CALL_RE.exec(text)) !== null) {
    const kind = m[1];
    const openParenIdx = m.index + m[0].length - 1;
    const argsText = extractCallArgs(text, openParenIdx);
    if (!/\btimeout\s*:/.test(argsText)) {
      const line = lineNumberAt(text, m.index);
      violations.push({
        key: `${rel}:${line}:${kind}`,
        file: rel,
        line,
        kind,
      });
    }
  }
  return violations;
}

function scanShFile(filePath, rootDir) {
  const text = fs.readFileSync(filePath, 'utf8');
  const rel = path.relative(rootDir, filePath).replace(/\\/g, '/');
  const lines = text.split(/\r?\n/);
  const violations = [];
  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i];
    const trimmed = lineText.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (/\bnode\s+(?:scripts|hooks)\//.test(trimmed)) {
      const hasTimeout = /\btimeout\s+(?:-\S+\s+)*\d+[sm]?\b/.test(trimmed);
      if (!hasTimeout) {
        const line = i + 1;
        violations.push({
          key: `${rel}:${line}:sh-node`,
          file: rel,
          line,
          kind: 'sh-node',
        });
      }
    }
  }
  return violations;
}

function scanRepo(rootDir) {
  const jsFiles = [
    ...walkTestFiles(path.join(rootDir, 'hooks'), ['.test.js']),
    ...walkTestFiles(path.join(rootDir, 'scripts'), ['.test.js']),
  ].sort();
  const shFiles = [
    ...walkTestFiles(path.join(rootDir, 'hooks'), ['.test.sh']),
    ...walkTestFiles(path.join(rootDir, 'scripts'), ['.test.sh']),
  ].sort();

  const violations = [];
  for (const f of jsFiles) violations.push(...scanJsFile(f, rootDir));
  for (const f of shFiles) violations.push(...scanShFile(f, rootDir));
  return violations;
}

const PROD_CALL_RE = /\b(execFileSync|execFile|spawnSync|spawn|execSync|exec)\s*\(/g;
const PY_CALL_RE = /\b(?:subprocess\.(?:run|Popen|check_output|check_call|call)|os\.system)\s*\(/g;
const TEST_FILE_RE = /\.(?:test|spec)\.(?:js|sh|py)$/;
const SKIP_DIR = new Set(['node_modules', '.git', 'fixtures', 'testdata', '__tests__']);

function walkProduction(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIR.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkProduction(full, out);
    } else if (entry.isFile()) {
      const kind = classifyProduction(full, entry.name);
      if (kind) out.push({ full, kind });
    }
  }
  return out;
}

function readHead(full) {
  let fd;
  try {
    fd = fs.openSync(full, 'r');
    const buf = Buffer.alloc(120);
    const n = fs.readSync(fd, buf, 0, 120, 0);
    return buf.slice(0, n).toString('utf8');
  } catch (_e) {
    return '';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function classifyProduction(full, name) {
  if (TEST_FILE_RE.test(name)) return null;
  if (name.endsWith('.js')) return 'js';
  if (name.endsWith('.sh')) return 'sh';
  if (name.endsWith('.py')) return 'py';
  if (name.includes('.')) return null;
  const head = readHead(full);
  if (head.includes('\0')) return null;
  if (/^#!.*\bpython[0-9.]*/.test(head)) return 'py';
  return null;
}

function isFleetArgs(argsText) {
  if (/(?:FLEET_BIN|AUTOPILOT_FLEET_BIN)/.test(argsText)) return true;
  return /(['"`])fleet(?:\1|\s)/.test(argsText);
}

function readsTasks(argsText) {
  if (/(['"`])tasks\1/.test(argsText)) return true;
  return /(['"`])fleet\s+tasks\b/.test(argsText);
}

function stderrSuppressed(argsText) {
  if (/stderr\s*:\s*['"]ignore['"]/.test(argsText)) return true;
  if (/stdio\s*:\s*['"]ignore['"]/.test(argsText)) return true;
  if (/stdio\s*:\s*\[[\s\S]*?,\s*[\s\S]*?,\s*['"]ignore['"]/.test(argsText)) return true;
  if (/2>\s*\/dev\/null/.test(argsText)) return true;
  if (/&>\s*\/dev\/null/.test(argsText)) return true;
  if (/>\s*\/dev\/null\s+2>&1/.test(argsText)) return true;
  if (/stderr\s*=\s*(?:subprocess\.)?DEVNULL/.test(argsText)) return true;
  if (/stderr\s*=\s*open\(\s*['"]\/dev\/null/.test(argsText)) return true;
  if (/stdio\s*:\s*\[[\s\S]*?\/dev\/null/.test(argsText)) return true;
  return false;
}

function hasTruncationCheck(text) {
  if (/\bcomplete\b/.test(text)) return true;
  if (/\bin\s*\(\s*3\s*,\s*4\s*\)/.test(text) || /\[\s*3\s*,\s*4\s*\]/.test(text)) return true;
  const has = (n) => new RegExp(
    '(?:status|exitCode|exit_code|returncode|\\brc\\b|\\$\\?|\\bcode\\b)\\s*[\'")]?\\s*(?:===?|!==?|-eq|-ne|==)\\s*' + n + '\\b'
  ).test(text);
  return has(3) && has(4);
}

function skipStringOrComment(text, i) {
  const ch = text[i];
  if (ch === '/' && text[i + 1] === '/') {
    let j = i + 2;
    while (j < text.length && text[j] !== '\n') j++;
    return j - 1;
  }
  if (ch === '/' && text[i + 1] === '*') {
    let j = i + 2;
    while (j < text.length && !(text[j] === '*' && text[j + 1] === '/')) j++;
    return Math.min(text.length - 1, j + 1);
  }
  return null;
}

function matchBraceForward(text, openIdx) {
  let depth = 0;
  let quote = null;
  for (let i = openIdx; i < text.length; i++) {
    const skipped = !quote ? skipStringOrComment(text, i) : null;
    if (skipped !== null) {
      i = skipped;
      continue;
    }
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return text.length - 1;
}

function matchBraceBackward(text, closeIdx) {
  let depth = 0;
  let quote = null;
  for (let i = closeIdx; i >= 0; i--) {
    const ch = text[i];
    if (quote) {
      if (ch === quote && text[i - 1] !== '\\') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      let q = i - 1;
      while (q >= 0 && text[q] !== '\n') {
        if (text[q] === ch && text[q - 1] !== '\\') break;
        q--;
      }
      quote = ch;
      continue;
    }
    if (ch === '}') depth++;
    else if (ch === '{') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return 0;
}

function blockAtDepth(text, idx, targetDepth) {
  let depth = 0;
  let quote = null;
  const opens = [];
  let start = -1;
  let end = -1;
  for (let i = 0; i < text.length; i++) {
    const skipped = !quote ? skipStringOrComment(text, i) : null;
    if (skipped !== null) {
      i = skipped;
      continue;
    }
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '{') {
      depth++;
      if (depth === targetDepth) opens.push(i);
    } else if (ch === '}') {
      if (depth === targetDepth && opens.length) {
        const open = opens.pop();
        if (idx >= open && idx <= i) {
          start = open;
          end = i;
        }
      }
      if (depth > 0) depth--;
    }
  }
  if (start >= 0) return text.slice(start, end + 1);
  const line = lineNumberAt(text, idx);
  return text.split(/\r?\n/).slice(line - 1, line + 40).join('\n');
}

function catchBodies(text) {
  const re = /\bcatch\s*(?:\([^)]*\))?\s*\{/g;
  const out = [];
  let m;
  while ((m = re.exec(text)) !== null) {
    const brace = m.index + m[0].lastIndexOf('{');
    const close = matchBraceForward(text, brace);
    let i = m.index - 1;
    while (i >= 0 && /\s/.test(text[i])) i--;
    if (text[i] !== '}') continue;
    const tryOpen = matchBraceBackward(text, i);
    out.push({
      body: text.slice(brace + 1, close),
      tryStart: tryOpen,
      tryEnd: i,
    });
  }
  return out;
}

function handlerSwallowsEmpty(handler) {
  const t = handler.trim();
  if (t === '[]' || t === '([])') return true;
  if (/=>\s*\(?\s*\[\s*\]\s*\)?\s*$/.test(t)) return true;
  return /\breturn\s*\[\s*\]/.test(t) || /\breturn\s*\(\s*\[\s*\]\s*\)/.test(t);
}

function pushFleet(violations, rel, line, kind) {
  violations.push({ key: `${rel}:${line}:${kind}`, file: rel, line, kind });
}

function scanFleetJs(filePath, rootDir) {
  const text = fs.readFileSync(filePath, 'utf8');
  const rel = path.relative(rootDir, filePath).replace(/\\/g, '/');
  const violations = [];
  const catches = catchBodies(text);
  PROD_CALL_RE.lastIndex = 0;
  let m;
  while ((m = PROD_CALL_RE.exec(text)) !== null) {
    const openParenIdx = m.index + m[0].length - 1;
    const argsText = extractCallArgs(text, openParenIdx);
    if (!isFleetArgs(argsText)) continue;
    const line = lineNumberAt(text, m.index);
    if (!/\btimeout\s*:/.test(argsText) || !/\bmaxBuffer\s*:/.test(argsText)) {
      pushFleet(violations, rel, line, 'fleet-bounds');
    }
    if (stderrSuppressed(argsText)) pushFleet(violations, rel, line, 'fleet-stderr');
    const callEnd = openParenIdx + argsText.length;
    for (const c of catches) {
      if (m.index >= c.tryStart && m.index <= c.tryEnd && handlerSwallowsEmpty(c.body)) {
        pushFleet(violations, rel, line, 'fleet-catch-empty');
        break;
      }
    }
    let j = callEnd + 2;
    while (j < text.length && /\s/.test(text[j])) j++;
    if (text.startsWith('.catch', j)) {
      const handlerOpen = text.indexOf('(', j);
      const handler = extractCallArgs(text, handlerOpen);
      if (handlerSwallowsEmpty(handler)) pushFleet(violations, rel, line, 'fleet-catch-empty');
    }
    if (readsTasks(argsText) && !hasTruncationCheck(blockAtDepth(text, m.index, 1))) {
      pushFleet(violations, rel, line, 'fleet-tasks-check');
    }
  }
  return violations;
}

function shellCode(line) {
  return line.replace(/#.*$/, '');
}

function isShellFleet(line) {
  const code = shellCode(line).trim();
  if (!code) return false;
  return /(?:^|[;&|`(])\s*(?:[\w.-]+=\S+\s+)*(?:timeout\s+\S+\s+)*(?:[\w.-]+=\S+\s+)*(?:\$\{?(?:FLEET_BIN|AUTOPILOT_FLEET_BIN)\b[^ \t;|&)]*|fleet)\b/.test(code);
}

function scanFleetSh(filePath, rootDir) {
  const text = fs.readFileSync(filePath, 'utf8');
  const rel = path.relative(rootDir, filePath).replace(/\\/g, '/');
  const lines = text.split(/\r?\n/);
  const violations = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (!isShellFleet(lines[i])) continue;
    const line = i + 1;
    const blob = lines.slice(i, Math.min(lines.length, i + 8)).join('\n');
    if (stderrSuppressed(blob)) pushFleet(violations, rel, line, 'fleet-stderr');
    const windowText = lines.slice(i, Math.min(lines.length, i + 40)).join('\n');
    if (/\bfleet\s+tasks\b/.test(shellCode(lines[i])) || /(?:FLEET_BIN|AUTOPILOT_FLEET_BIN)[^|\n]*\btasks\b/.test(shellCode(lines[i]))) {
      if (!hasTruncationCheck(windowText)) pushFleet(violations, rel, line, 'fleet-tasks-check');
    }
  }
  return violations;
}

function pyWindow(lines, lineIdx) {
  const indent = (lines[lineIdx].match(/^\s*/) || [''])[0].length;
  let end = Math.min(lines.length, lineIdx + 40);
  for (let i = lineIdx + 1; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t || t.startsWith('#')) continue;
    const ind = (lines[i].match(/^\s*/) || [''])[0].length;
    if (ind <= indent && (/^(def |class )/.test(t) || ind === 0)) {
      end = i;
      break;
    }
  }
  return lines.slice(Math.max(0, lineIdx - 5), end).join('\n');
}

function pyCatchEmpty(lines, lineIdx) {
  let tryAt = -1;
  let tryIndent = 0;
  const callIndent = (lines[lineIdx].match(/^\s*/) || [''])[0].length;
  for (let i = lineIdx; i >= 0; i--) {
    if (/^\s*try\s*:/.test(lines[i])) {
      const ind = (lines[i].match(/^\s*/) || [''])[0].length;
      if (ind < callIndent) {
        tryAt = i;
        tryIndent = ind;
        break;
      }
    }
  }
  if (tryAt < 0) return false;
  for (let i = lineIdx + 1; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t) continue;
    const ind = (lines[i].match(/^\s*/) || [''])[0].length;
    if (ind <= tryIndent && /^except\b/.test(t)) {
      for (let j = i + 1; j < lines.length; j++) {
        const t2 = lines[j].trim();
        if (!t2 || t2.startsWith('#')) continue;
        const ind2 = (lines[j].match(/^\s*/) || [''])[0].length;
        if (ind2 <= ind) break;
        if (/^return\s*\[\s*\]/.test(t2) || /^return\s*\(\s*\[\s*\]\s*\)/.test(t2)) return true;
      }
      continue;
    }
    if (ind <= tryIndent && !/^(except|finally|else)\b/.test(t)) break;
  }
  return false;
}

function scanFleetPy(filePath, rootDir) {
  const text = fs.readFileSync(filePath, 'utf8');
  const rel = path.relative(rootDir, filePath).replace(/\\/g, '/');
  const lines = text.split(/\r?\n/);
  const violations = [];
  PY_CALL_RE.lastIndex = 0;
  let m;
  while ((m = PY_CALL_RE.exec(text)) !== null) {
    const openParenIdx = m.index + m[0].length - 1;
    const argsText = extractCallArgs(text, openParenIdx);
    if (!isFleetArgs(argsText)) continue;
    const line = lineNumberAt(text, m.index);
    if (stderrSuppressed(argsText)) pushFleet(violations, rel, line, 'fleet-stderr');
    const lineIdx = line - 1;
    if (pyCatchEmpty(lines, lineIdx)) pushFleet(violations, rel, line, 'fleet-catch-empty');
    if (readsTasks(argsText) && !hasTruncationCheck(pyWindow(lines, lineIdx))) {
      pushFleet(violations, rel, line, 'fleet-tasks-check');
    }
  }
  return violations;
}

function scanFleet(rootDir) {
  const files = [
    ...walkProduction(path.join(rootDir, 'hooks')),
    ...walkProduction(path.join(rootDir, 'scripts')),
  ];
  const violations = [];
  for (const f of files) {
    if (f.kind === 'js') violations.push(...scanFleetJs(f.full, rootDir));
    else if (f.kind === 'sh') violations.push(...scanFleetSh(f.full, rootDir));
    else if (f.kind === 'py') violations.push(...scanFleetPy(f.full, rootDir));
  }
  return violations;
}

function parseArgs(argv) {
  const opts = {
    mode: 'check',
    root: path.resolve(__dirname, '..'),
    baseline: null,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--write-baseline') opts.mode = 'write-baseline';
    else if (a === '--check') opts.mode = 'check';
    else if (a === '--root' && i + 1 < argv.length) opts.root = path.resolve(argv[++i]);
    else if (a === '--baseline' && i + 1 < argv.length) opts.baseline = path.resolve(argv[++i]);
  }
  if (!opts.baseline) {
    opts.baseline = path.join(opts.root, 'scripts', 'check-test-cli-timeout.baseline.json');
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv);
  const violations = scanRepo(opts.root);
  const fleetViolations = scanFleet(opts.root);

  if (opts.mode === 'write-baseline') {
    const payload = {
      schema: 1,
      violations: violations.map((v) => v.key),
    };
    fs.writeFileSync(opts.baseline, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    process.stdout.write(`wrote ${violations.length} baseline entries to ${opts.baseline}\n`);
    process.exit(0);
  }

  let baselineSet = new Set();
  if (fs.existsSync(opts.baseline)) {
    const raw = JSON.parse(fs.readFileSync(opts.baseline, 'utf8'));
    if (Array.isArray(raw.violations)) {
      baselineSet = new Set(raw.violations);
    }
  }

  const currentKeys = new Set(violations.map((v) => v.key));
  const newViolations = violations.filter((v) => !baselineSet.has(v.key));
  const disappeared = [...baselineSet].filter((k) => !currentKeys.has(k));

  if (disappeared.length > 0) {
    process.stdout.write(`baseline entries disappeared (${disappeared.length}):\n`);
    for (const k of disappeared) process.stdout.write(`  - ${k}\n`);
  }

  let exitCode = 0;
  if (newViolations.length > 0) {
    process.stderr.write(`check-test-cli-timeout: ${newViolations.length} new violation(s) without timeout:\n`);
    for (const v of newViolations) {
      process.stderr.write(`  ${v.key}\n`);
    }
    exitCode = 1;
  }

  if (fleetViolations.length > 0) {
    process.stderr.write(`check-test-cli-timeout: ${fleetViolations.length} fleet-call violation(s) (no baseline waiver):\n`);
    for (const v of fleetViolations) {
      process.stderr.write(`  ${v.key}\n`);
    }
    exitCode = 1;
  }

  if (exitCode !== 0) process.exit(exitCode);

  process.stdout.write(`check-test-cli-timeout: OK (${violations.length} baselined, 0 new)\n`);
  process.exit(0);
}

if (require.main === module) {
  main();
}

module.exports = { scanRepo, scanJsFile, scanShFile, scanFleet };
