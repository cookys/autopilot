#!/usr/bin/env node
'use strict';
// Chinese-cloud dispatch gate. Decisions follow the operator receiving the payload.
// Restricted operators may receive only a redacted, scan-clean brief from a fresh
// empty sandbox outside every git work tree. Local endpoint names must resolve locally.
// Exam flag (PM 01M8YNKNRS): synthetic qualification and SWE exams have no private source, so they may name a
// placeholder source repo (a git directory tracking `.cn-gate-placeholder-source`). The gate takes such a source
// only when check() gets `exam: true` (CLI `--exam`); without it the class is restricted_operator_placeholder_source.
// Real-source dispatch must never pass the flag. Harness case ids (whole quoted string C<n>_<name>-t<n>-c<n>) skip
// the base64 rule only; anything appended to one is scanned.
const fs = require('node:fs');
const crypto = require('node:crypto');
const { StringDecoder } = require('node:string_decoder');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { familyOfEngine } = require('./stage-write');
const { redactText, defaultRules } = require('./ar-redact-rules');
const personal = require('./personal-data-patterns');
const outbound = require('./outbound-secret-scan');
const { configPath } = require('./config-path');
const modelPool = require('./model-pool');
const publishedLocal = require('./published-local');

const TASK = '01M7E2A1';
const CARD = 'd-1dfcf757';
// d-68d55b35 (operator, 2026-12-09): the repo slug allowlist lives in one place —
// cn-repo-allowlist-families.json (read through model-pool). The CN_REPO_ALLOWLIST export
// stays for lane-launch.sh; it is a getter on module.exports so requiring this module
// never reads the pool at load time.
const BARRED_FAMILIES = Object.freeze(['moonshot', 'zhipu', 'alibaba', 'deepseek', 'minimax', 'qoder']);
const LOCAL_ENDPOINTS_PATH = path.join(__dirname, 'local-sandbox-endpoints.json');
const OPERATORS_PATH = path.join(__dirname, 'cloud-operators.json');
const ALLOWLIST_FAMILIES_PATH = path.join(__dirname, 'cn-repo-allowlist-families.json');
function repoAllowlistFamilies(env = process.env) {
  const override = (env && env.AUTOPILOT_CN_REPO_ALLOWLIST_FAMILIES_FILE) || process.env.AUTOPILOT_CN_REPO_ALLOWLIST_FAMILIES_FILE;
  if (override) {
    const listed = readJson(override).repo_allowlist_families;
    return Array.isArray(listed) ? listed.map(String) : [];
  }
  try {
    return modelPool.repoAllowlistFamilies({ env });
  } catch {
    const listed = readJson(ALLOWLIST_FAMILIES_PATH).repo_allowlist_families;
    return Array.isArray(listed) ? listed.map(String) : [];
  }
}
// Fleet-Task 01MB0MQNVDX8DP426Y0H8AJ656: the same data file carries the slug allowlist;
// the lane gate (data-class-policy.js) reads it through here too — one source of truth.
function repoAllowlistSlugs(env = process.env) {
  const override = (env && env.AUTOPILOT_CN_REPO_ALLOWLIST_FAMILIES_FILE) || process.env.AUTOPILOT_CN_REPO_ALLOWLIST_FAMILIES_FILE;
  if (override) {
    const listed = readJson(override).repo_allowlist_slugs;
    // Legacy override (families only, no slugs key): fall back to model-pool.
    // An explicit empty array is kept as-is (caller chose to narrow the list).
    if (listed !== undefined) return Array.isArray(listed) ? listed.map(String) : [];
  }
  try {
    return modelPool.repoAllowlistSlugs({ env });
  } catch {
    const listed = readJson(ALLOWLIST_FAMILIES_PATH).repo_allowlist_slugs;
    return Array.isArray(listed) ? listed.map(String) : [];
  }
}
function operatorsInventory(env = process.env) {
  try {
    return modelPool.cloudOperators({ env });
  } catch {
    return readJson(OPERATORS_PATH, null);
  }
}
function modelProvider(model) {
  const s = String(model || '');
  const i = s.indexOf('/');
  return i > 0 ? s.slice(0, i) : '';
}
function refusalLine(family, cls) { return `cn_model_dispatch_barred ${family} ${cls} (${TASK}, ${CARD})`; }
// Every refusal ends with one command that passes (PM rule): the last segment of the line.
function passHint(cls) {
  if (cls === 'local_name_unresolved' || cls === 'local_name_external_host') return 'pass: AUTOPILOT_CN_LOCAL_BYPASS=<Fleet-Task id> <same command> (PM seat; audited), or set the endpoint URL in endpoints.env';
  if (cls === 'restricted_operator_not_public_source') return 'pass: AUTOPILOT_CN_WORK_TIER=T0 <same command> (public-source work only), or --runner local --model qwen4-a3b';
  if (cls === 'restricted_operator_private_workdir') return 'pass: cd "$(mktemp -d)" && <same command> (fresh non-repo sandbox), or --runner local --model qwen4-a3b';
  return 'pass: <same command> with --runner local --model qwen4-a3b (local engine)';
}
function auditLocalBypass(env, row) {
  const who = String(env.FLEET_ADDRESS || env.FLEET_MEMBER || env.USER || 'unknown');
  const line = JSON.stringify({ ts: new Date().toISOString(), who, endpoint: row.endpoint, cls: row.cls, task: row.task }) + '\n';
  try {
    const dir = path.join(env.HOME || os.homedir(), '.autopilot', 'audit');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.appendFileSync(path.join(dir, 'cn-gate-local-bypass.jsonl'), line, { mode: 0o600 });
  } catch (e) { process.stderr.write(`cn-gate: audit line not written (${e.code || e.message})\n`); }
}
function readJson(file, fallback = {}) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } }
function localEndpoints() { const a = readJson(LOCAL_ENDPOINTS_PATH).local_sandbox_endpoints; return Array.isArray(a) ? a.map(String) : []; }
function familyOf(runner, model, endpoint) {
  const raw = [endpoint, model, runner].filter(Boolean).map((x) => /qoder/i.test(String(x)) ? 'qoder' : familyOfEngine(String(x)));
  return raw.find((x) => BARRED_FAMILIES.includes(x)) || raw.find((x) => x !== 'unknown') || 'unknown';
}
function repoRootOf(cwd = process.cwd()) {
  let dir; try { dir = fs.realpathSync(cwd); } catch { return ''; }
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir); if (parent === dir) return ''; dir = parent;
  }
}
function resolveEndpoint(name, env) {
  const script = path.join(__dirname, '..', 'resolve-endpoint.sh');
  const r = spawnSync('bash', [script, name], { cwd: process.cwd(), env: { ...process.env, ...env }, encoding: 'utf8', timeout: 15000 });
  // The resolver exits 1 for a non-https LAN gateway (url_unsafe) but still prints the JSON with base_url; the locality decision only needs base_url.
  try { return JSON.parse(String(r.stdout).split('\n').find((s) => s.startsWith('{')) || 'null'); } catch { return null; }
}
function hostOf(url) { try { return new URL(url).hostname.toLowerCase(); } catch { return ''; } }
// Same three sources isLocalHost already unions. Empty pieces are dropped.
function listedGatewayHosts(env = process.env) {
  let configured = [];
  try {
    const config = JSON.parse(fs.readFileSync(env.AUTOPILOT_CONFIG || configPath({ env }), 'utf8'));
    configured = Array.isArray(config.local_gateway_hosts) ? config.local_gateway_hosts : [];
  } catch { /* missing or invalid optional config contributes no host */ }
  return [...(readJson(LOCAL_ENDPOINTS_PATH).local_gateway_hosts || []), ...String(env.AUTOPILOT_LOCAL_GATEWAY_HOSTS || '').split(','), ...configured]
    .map((x) => String(x).toLowerCase().trim()).filter(Boolean);
}
function isListedGatewayHost(host, env = process.env) {
  const normalized = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  return normalized !== '' && listedGatewayHosts(env).includes(normalized);
}
function isLocalHost(host, env) {
  const normalized = host.replace(/^\[|\]$/g, '');
  if (normalized === 'localhost' || normalized === '::1' || /^127(?:\.\d{1,3}){3}$/.test(normalized)) return true;
  const listed = listedGatewayHosts(env);
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/.test(host)) return false;
  const octets = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!octets) return listed.includes(host);
  const [a, b, c, d] = octets.slice(1).map(Number);
  if ([a, b, c, d].some((n) => n > 255) || !listed.includes(host)) return false;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}
// A roster endpoint (local-sandbox-endpoints.json) on a private LAN IPv4 literal is our own hardware, not a CN cloud:
// the roster itself is the attestation, so no per-host gateway list is needed (PM 01M9F5DHC4). Hostnames still need
// listing (a name can resolve anywhere); public IPs stay barred.
function isRosterLanHost(host) {
  const o = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(host || ''));
  if (!o) return false;
  // Only canonical dotted decimal (callers pass a WHATWG-normalized host); a leading zero would be octal to URL parsers.
  if (o.slice(1).some((t) => t !== String(Number(t)))) return false;
  const [a, b, c, d] = o.slice(1).map(Number);
  if ([a, b, c, d].some((n) => n > 255)) return false;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}
function operatorFor(endpoint, host, inventory) {
  const name = String(endpoint || '').toLowerCase();
  host = String(host || '');
  const entries = Array.isArray(inventory.operators) ? inventory.operators : [];
  for (const row of entries) {
    if ((row.endpoints || []).some((x) => String(x).toLowerCase() === name)) return row;
    if ((row.host_suffixes || []).some((suffix) => host === suffix || host.endsWith(`.${suffix}`))) return row;
  }
  return null;
}
function freshSandbox(cwd, files) {
  let root;
  try { root = fs.realpathSync(cwd); } catch { return false; }
  if (repoRootOf(root)) return false;
  const permitted = new Set(files.filter(Boolean).map((f) => { try { return fs.realpathSync(f); } catch { return ''; } }));
  if (!permitted.size || permitted.has('')) return false;
  const seen = new Set();
  function walk(dir) {
    let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return false; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) return false;
      if (entry.isDirectory()) { if (!walk(full)) return false; }
      else if (entry.isFile()) { let real; try { real = fs.realpathSync(full); } catch { return false; } if (!permitted.has(real)) return false; seen.add(real); }
      else return false;
    }
    return true;
  }
  return walk(root) && seen.size === permitted.size && [...seen].every((f) => f.startsWith(`${root}${path.sep}`));
}
// PM 01M8YNKNRS (2026-12-04): a harness case id is a label, not a secret, but its length trips the base64 rule.
// Only a quoted string that IS a case id from its first to its last character is exempt; anything appended to it,
// or any other base64-like text in the brief, is scanned as before.
const CASE_ID_RE = /"C[0-9]+_[a-z_]+-t[0-9]+-c[0-9]+"/g;
function stripCaseIds(text) { return text.replace(CASE_ID_RE, '"case_id"'); }
function scanBrief(files) {
  if (!files.length) return false;
  const hostInventory = process.env.AUTOPILOT_LEAK_GUARD_HOSTS;
  process.env.AUTOPILOT_LEAK_GUARD_HOSTS = path.join(__dirname, 'leak-guard-hosts.example.json');
  try {
  for (const file of files) {
    let text; try { text = fs.readFileSync(file, 'utf8'); } catch { return false; }
    if (redactText(stripCaseIds(text), defaultRules()).total > 0) return false;
    // Host inventory entries are configuration-dependent. Also reject private host-style names
    // that the inventory classifies when its machine-specific inventory is unavailable.
    if (/(?:^|[\s/@])(?:[a-z0-9-]+\.)+(?:internal|local|lan|corp|private)\b/i.test(text)) return false;
    if (personal.findAll(text).length > 0 || personal.hasHostSerial(text) || outbound.scanText(text).length > 0) return false;
  }
  return true;
  } finally {
    if (hostInventory === undefined) delete process.env.AUTOPILOT_LEAK_GUARD_HOSTS;
    else process.env.AUTOPILOT_LEAK_GUARD_HOSTS = hostInventory;
  }
}
function parseBrief(text, extensions = new Set()) {
  if (Buffer.byteLength(text) > 40 * 1024) return false;
  const lines = text.split(/\r?\n/), names = ['Task', 'Inputs', 'Output', 'Limits'];
  if (lines[0] !== 'Brief-Class: clean-sandbox') return false;
  const sections = Object.fromEntries(names.map((n) => [n, []]));
  let state = -1, fence = '', blockLines = 0, totalLines = 0, indent = 0;
  const finishIndent = () => { if (indent >= 20) { totalLines += indent; if (indent > 40) return false; } indent = 0; return true; };
  for (const line of lines.slice(1)) {
    const header = /^(Brief-Class|Task|Inputs|Output|Limits):(?:\s*(.*))?$/.exec(line);
    if (header && !fence) {
      if (!finishIndent() || header[1] !== names[state + 1]) return false;
      state++; sections[names[state]].push(header[2] || ''); continue;
    }
    if (state < 0) { if (line.trim()) return false; continue; }
    sections[names[state]].push(line);
    const trimmed = line.trimStart();
    const mark = /^(\`{3,}|~{3,})/.exec(trimmed);
    if (fence) { if (mark && mark[1][0] === fence && mark[1].length >= 3) { fence = ''; if (blockLines > 40) return false; totalLines += blockLines; blockLines = 0; } else blockLines++; continue; }
    if (mark) { if (!finishIndent()) return false; fence = mark[1][0]; continue; }
    if (/^(?: {4}|\t)/.test(line) && line.trim()) indent++; else if (!finishIndent()) return false;
  }
  if (!finishIndent()) return false;
  if (fence) { if (blockLines > 40) return false; totalLines += blockLines; }
  if (state !== 3 || totalLines > 80) return false;
  for (const [name, limit] of [['Task', 6144], ['Inputs', 24576], ['Output', 2048], ['Limits', 2048]]) {
    const content = sections[name].join('\n');
    if (!content.trim() || Buffer.byteLength(content) > limit) return false;
    for (let token of content.split(/\s+/)) {
      token = token.replace(/^[`*_[({<"']+|[`*_)\]}>"',;!?]+$/g, '');
      if (/^(?:\.\.?\/|~\/|\/)/.test(token) || /[^\s:]+:\d+(?::\d+)?$/.test(token)) return false;
      if (token.includes('/') && extensions.has(path.extname(token).toLowerCase())) return false;
    }
  }
  return true;
}
// A placeholder source repo (tracked marker file) stands in for "no real source" on synthetic qualification and SWE exams.
// It makes the shingle and path-extension checks vacuous, so only a caller that declares opts.exam may use one.
const PLACEHOLDER_MARKER = '.cn-gate-placeholder-source';
const SHINGLE_VERSION = 'cn-shingle-v2';
// The repo-selecting git variables are cleared from the child env with the SAME shared
// list every other rail uses (lib/git-env-sanitize.js). The previous hand-rolled
// five-key list missed GIT_CONFIG, GIT_CONFIG_PARAMETERS and GIT_CONFIG_COUNT, so an
// ambient GIT_CONFIG_COUNT could fake a public origin for a private repo and pass the
// allowlist judgment (Fleet-Task 01MAHPMW90WMMF1HA1F2N3W4RA).
const { gitLocalEnvVarNames } = require('./git-env-sanitize');
function git(root, args) {
  const env = { ...process.env };
  for (const k of gitLocalEnvVarNames()) delete env[k];
  const r = spawnSync('git', ['-C', root, ...args], { env, encoding: 'buffer', maxBuffer: 128 * 1024 * 1024 });
  if (r.status !== 0 || r.error) throw Error('git');
  return r.stdout;
}
function sourceInfo(source) {
  const root = fs.realpathSync(source);
  if (fs.realpathSync(String(git(root, ['rev-parse', '--show-toplevel'])).trim()) !== root) throw Error('root');
  const tracked = String(git(root, ['ls-files', '-z'])).split('\0').filter(Boolean);
  if (!tracked.length) throw Error('empty');
  const untracked = String(git(root, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean);
  return { root, placeholder: tracked.includes(PLACEHOLDER_MARKER), names: [...new Set([...tracked, ...untracked])].sort(), extensions: new Set(tracked.map(x => path.extname(x).toLowerCase()).filter(Boolean)) };
}
function words(text) {
  return text.normalize('NFKC').toLowerCase().match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]|[\p{L}\p{N}_]+/gu) || [];
}
function hashWindow(w) { return crypto.createHash('sha256').update(w.join('\0')).digest('hex').slice(0, 16); }
function windows(text) { const w = words(text), result = []; for (let i = 0; i + 8 <= w.length; i++) result.push(hashWindow(w.slice(i, i + 8))); return result; }
function shingleIndex(info, env) {
  const runtime = fs.realpathSync(env.XDG_RUNTIME_DIR || '');
  if (fs.statfsSync(runtime).type !== 0x01021994) throw Error('tmpfs');
  fs.accessSync(runtime, fs.constants.W_OK);
  const base = path.join(runtime, 'autopilot'), dir = path.join(base, 'cn-shingle');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); fs.chmodSync(base, 0o700); fs.chmodSync(dir, 0o700);
  if (fs.statfsSync(fs.realpathSync(dir)).type !== 0x01021994) throw Error('tmpfs');
  const entries = [], signatures = [];
  for (const name of info.names) {
    const file = path.join(info.root, name); let st;
    try { st = fs.lstatSync(file); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
    if (st.isSymbolicLink() || !st.isFile()) continue;
    const fd = fs.openSync(file, 'r'), digest = crypto.createHash('sha256'), buf = Buffer.allocUnsafe(65536);
    let n, first = true, binary = false, size = 0;
    try { while ((n = fs.readSync(fd, buf, 0, buf.length, null))) { const b = buf.subarray(0, n); if (first) binary = b.subarray(0, 8192).includes(0); first = false; size += n; digest.update(b); } } finally { fs.closeSync(fd); }
    if (binary) continue;
    entries.push({ name, file }); signatures.push(`${name}:${size}:${digest.digest('hex')}`);
  }
  if (!entries.length) throw Error('empty');
  const key = crypto.createHash('sha256').update(JSON.stringify([SHINGLE_VERSION, info.root, signatures])).digest('hex');
  const cache = path.join(dir, `${key}.bin`);
  function decode(buf) {
    if (buf.length < 52 || buf.subarray(0, 8).toString() !== 'CNSHNG02') throw Error('magic');
    const len = buf.readUInt32BE(8); if (len !== buf.length - 44) throw Error('length');
    const payload = buf.subarray(12, 12 + len); if (!crypto.createHash('sha256').update(payload).digest().equals(buf.subarray(12 + len))) throw Error('checksum');
    const namesLen = payload.readUInt32LE(0), count = payload.readUInt32LE(4);
    const offset = 8 + namesLen;
    if (offset > payload.length || count * 16 !== payload.length - offset) throw Error('layout');
    const names = JSON.parse(payload.subarray(8, offset).toString());
    if (!Array.isArray(names) || names.length !== entries.length || names.some((name, i) => name !== entries[i].name)) throw Error('entries');
    const rows = new Uint32Array(count * 4);
    for (let i = 0; i < rows.length; i++) rows[i] = payload.readUInt32LE(offset + i * 4);
    return { entries: names, rows };
  }
  try { const cached = decode(fs.readFileSync(cache)); fs.chmodSync(cache, 0o600); return cached; } catch { /* invalid or absent cache: rebuild */ }
  const chunks = [], chunkSize = 65536; let chunk, count = 0;
  for (let id = 0; id < entries.length; id++) {
    const fd = fs.openSync(entries[id].file, 'r'), decoder = new StringDecoder('utf8'), buf = Buffer.allocUnsafe(65536);
    let pending = '', line = 1, window = [], n;
    const consume = (text, final = false) => {
      let combined = pending + text, cut = combined.length;
      if (!final) { const match = /[\p{L}\p{N}_\p{M}]+$/u.exec(combined); if (match) cut = match.index; }
      pending = combined.slice(cut); combined = combined.slice(0, cut);
      const re = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]|[\p{L}\p{N}_]+|\n/gu;
      for (const match of combined.normalize('NFKC').toLowerCase().matchAll(re)) {
        if (match[0] === '\n') { line++; continue; }
        window.push([match[0], line]); if (window.length > 8) window.shift();
        if (window.length === 8) {
          const h = hashWindow(window.map(x => x[0]));
          if (count % chunkSize === 0) { chunk = new Uint32Array(chunkSize * 4); chunks.push(chunk); }
          const pos = (count++ % chunkSize) * 4;
          chunk[pos] = parseInt(h.slice(0, 8), 16); chunk[pos + 1] = parseInt(h.slice(8), 16);
          chunk[pos + 2] = id; chunk[pos + 3] = window[0][1];
        }
      }
    };
    try { while ((n = fs.readSync(fd, buf, 0, buf.length, null))) consume(decoder.write(buf.subarray(0, n))); consume(decoder.end(), true); } finally { fs.closeSync(fd); }
  }
  let rows = new Uint32Array(count * 4), at = 0;
  for (const c of chunks) { const part = c.subarray(0, Math.min(c.length, rows.length - at)); rows.set(part, at); at += part.length; }
  chunks.length = 0;
  // Sort rows in place by hash, file and line; the first duplicate is the earliest line.
  const compare = (pos, hi, lo, id, line) => rows[pos] - hi || rows[pos + 1] - lo || rows[pos + 2] - id || rows[pos + 3] - line;
  const swap = (a, b) => { for (let j = 0; j < 4; j++) { const v = rows[a + j]; rows[a + j] = rows[b + j]; rows[b + j] = v; } };
  const stack = count ? [0, count - 1] : [];
  while (stack.length) {
    const end = stack.pop(), start = stack.pop(), pivot = ((start + end) >>> 1) * 4;
    const hi = rows[pivot], lo = rows[pivot + 1], id = rows[pivot + 2], line = rows[pivot + 3];
    let left = start, i = start, right = end;
    while (i <= right) {
      const cmp = compare(i * 4, hi, lo, id, line);
      if (cmp < 0) swap(left++ * 4, i++ * 4);
      else if (cmp > 0) swap(i * 4, right-- * 4);
      else i++;
    }
    if (start < left - 1) stack.push(start, left - 1);
    if (right + 1 < end) stack.push(right + 1, end);
  }
  let kept = 0, distinct = 0, hasRare = false;
  let prevHi, prevLo, prevId;
  for (let i = 0; i < rows.length; i += 4) {
    const hi = rows[i], lo = rows[i + 1], id = rows[i + 2], line = rows[i + 3];
    if (i === 0 || hi !== prevHi || lo !== prevLo) {
      if (distinct && distinct < 20) hasRare = true;
      distinct = 0;
    } else if (id === prevId) continue;
    prevHi = hi; prevLo = lo; prevId = id;
    distinct++; rows[kept++] = hi; rows[kept++] = lo; rows[kept++] = id; rows[kept++] = line;
  }
  if (distinct && distinct < 20) hasRare = true;
  if (!hasRare) throw Error('no windows');
  rows = rows.subarray(0, kept);
  const result = { entries: entries.map(x => x.name), rows }, names = Buffer.from(JSON.stringify(result.entries));
  const payload = Buffer.allocUnsafe(8 + names.length + rows.byteLength), header = Buffer.alloc(12);
  payload.writeUInt32LE(names.length, 0); payload.writeUInt32LE(kept / 4, 4); names.copy(payload, 8);
  for (let i = 0; i < kept; i++) payload.writeUInt32LE(rows[i], 8 + names.length + i * 4);
  header.write('CNSHNG02'); header.writeUInt32BE(payload.length, 8);
  const tmp = path.join(dir, `.${key}.${process.pid}.${crypto.randomBytes(6).toString('hex')}`);
  try { const fd = fs.openSync(tmp, 'wx', 0o600); try { fs.writeFileSync(fd, header); fs.writeFileSync(fd, payload); fs.writeFileSync(fd, crypto.createHash('sha256').update(payload).digest()); } finally { fs.closeSync(fd); } fs.renameSync(tmp, cache); } finally { try { fs.unlinkSync(tmp); } catch {} }
  for (const name of fs.readdirSync(dir)) { const file = path.join(dir, name); try { if (fs.statSync(file).mtimeMs < Date.now() - 86400000) fs.unlinkSync(file); } catch {} }
  return result;
}
function shingleHits(text, data, env) {
  const ws = windows(text), hits = [], runs = new Map(), rows = data.rows, count = rows.length / 4;
  for (const h of ws) {
    const hi = parseInt(h.slice(0, 8), 16), lo = parseInt(h.slice(8), 16), next = new Map();
    let left = 0, right = count;
    while (left < right) { const mid = Math.floor((left + right) / 2), pos = mid * 4; if (rows[pos] < hi || (rows[pos] === hi && rows[pos + 1] < lo)) left = mid + 1; else right = mid; }
    const start = left;
    while (left < count && rows[left * 4] === hi && rows[left * 4 + 1] === lo) { const id = rows[left * 4 + 2]; next.set(id, (runs.get(id) || 0) + 1); left++; }
    if (left > start && (left - start < 20 || [...next.values()].some(x => x >= 4))) hits.push([start, left]);
    runs.clear(); for (const [k, v] of next) runs.set(k, v);
  }
  if (hits.length) {
    const log = path.join(fs.realpathSync(env.XDG_RUNTIME_DIR), 'autopilot', 'cn-gate.log');
    const lines = []; for (const [start, end] of hits) for (let i = start; i < end; i++) lines.push(`${data.entries[rows[i * 4 + 2]]}:${rows[i * 4 + 3]}`);
    const fd = fs.openSync(log, 'a', 0o600); try { fs.fchmodSync(fd, 0o600); fs.writeFileSync(fd, `${lines.join('\n')}\n`); } finally { fs.closeSync(fd); }
  }
  return hits.length;
}
// Tier rule shared with the qualification bank eligibility check: T0 for every restricted family, T1 except MiniMax.
function tierAllowed(family, tier) { const t = String(tier || '').toUpperCase(); return t === 'T0' || (t === 'T1' && family !== 'minimax'); }
// ssh git@<host-alias>:owner/name, scp <host-alias>:owner/name (no user@), and
// https://github.com/owner/name, trailing .git removed. Extra path segments stay in the slug.
// Host of an scp form contains no '/'. A URL scheme (anything with ://) is not scp.
// Anything else (a local path, file://, a non-GitHub URL, an SSH host that contains '/' or whitespace) is not a slug.
function normalizeOriginSlug(url) {
  const s = String(url || '').trim().replace(/\.git$/, '');
  const ssh = /^git@[^:/\s]+:(.+)$/.exec(s);
  if (ssh) return ssh[1].replace(/\/+$/, '');
  const https = /^https:\/\/github\.com\/(.+)$/.exec(s);
  if (https) return https[1].replace(/\/+$/, '');
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(s)) {
    const scp = /^[^:/\s@]+:(.+)$/.exec(s);
    if (scp) return scp[1].replace(/\/+$/, '');
  }
  return '';
}
function declaredSourceRepos(opts) {
  const listed = [];
  if (opts.sourceRepo) listed.push(opts.sourceRepo);
  if (Array.isArray(opts.sourceRepos)) for (const repo of opts.sourceRepos) if (repo) listed.push(repo);
  return listed;
}
function chainSeatSelectable(family, cwd, opts = {}) {
  const fam = String(family || '');
  const listed = repoAllowlistFamilies(opts.env || process.env);
  if (listed.includes(fam)) return originAllowlisted(cwd, opts);
  // deepseek has no T0/sandbox implementer path on this rail: off the family list it is never a chain seat.
  if (fam === 'deepseek') return false;
  return true;
}
function originAllowlisted(cwd, opts = {}) {
  const cwdRoot = repoRootOf(cwd);
  const roots = cwdRoot ? [cwdRoot] : declaredSourceRepos(opts);
  if (!roots.length) return false;
  const env = { ...process.env };
  for (const k of gitLocalEnvVarNames()) delete env[k];
  const policyEnv = opts.env || process.env;
  for (const root of roots) {
    // Codex review round 3 (origin-multiple-urls): judge the primary FETCH URL. `git config
    // --get remote.origin.url` returns the LAST of several origin URLs; git fetches the FIRST.
    // `git remote get-url origin` returns the first URL and exits non-zero when origin is
    // missing, keeping the fail-closed contract of the old call.
    const r = spawnSync('git', ['remote', 'get-url', 'origin'], { cwd: root, env, encoding: 'utf8', timeout: 5000 });
    if (r.status !== 0 || r.error || !r.stdout) return false;
    if (!repoAllowlistSlugs(policyEnv).includes(normalizeOriginSlug(String(r.stdout).trim()))) return false;
  }
  return true;
}
function check(opts = {}) {
  const { runner = '', model = '', cwd = process.cwd(), files = [], env = process.env } = opts;
  // Remember whether the caller named the endpoint before the defaults below fill it in: an explicit
  // endpoint must stand on its own (01MADDVVQ2YC0F4RJGKK11Z9QA).
  const callerEndpoint = String(opts.endpoint || '').trim() !== '';
  let { endpoint = '' } = opts;
  if (!endpoint && ['kimi', 'qoderclicn', 'opencode'].includes(String(runner).toLowerCase())) endpoint = String(runner).toLowerCase();
  if (!endpoint) endpoint = modelProvider(model);
  const family = familyOf(runner, model, endpoint);
  if (env.AUTOPILOT_TEST_CN_GATE_OFF === '1' || !BARRED_FAMILIES.includes(family)) return { allowed: true, family };
  // A published local engine (fleet.model-pool local_engines) counts as local
  // under the shared judgment, before the in-code roster. Two things happen
  // here BEFORE that release can fire, because the release must never be the
  // only look at the address:
  //   1. the loopback restricted-name refusal below runs FIRST: a published NEW
  //      endpoint (not in the in-code roster) whose resolved address is loopback
  //      and whose rows or this dispatch's model name hit a restricted family is
  //      refused outright — the test-sandbox allowance never releases it, and it
  //      must not fall through to the raw-loopback path below. Every row of the
  //      endpoint is judged, not just the first, and so is the model name being
  //      dispatched (a general first row must not hide a restricted second one);
  //   2. the shared judgment then sees the resolved address and must match a
  //      published row's host and port; an unresolved address is not released.
  // A row that is not a published local endpoint falls through unchanged.
  if (String(endpoint || '').trim() && !String(endpoint).includes('://')) {
    const epName = String(endpoint).trim();
    const resolved = resolveEndpoint(epName, env);
    const resolvedUrl = resolved && typeof resolved.base_url === 'string' ? resolved.base_url : '';
    // BOTH addresses the loopback judgment must see: the resolver's answer (the
    // published list has priority, so this is the address a row publishes) and
    // the host-config override (env var or endpoints env file) — the address the
    // host can point the name at. Either one being loopback with a restricted
    // name is refused; an override to a private address must not mask a loopback
    // list address. Host extraction is published-local's parseBaseUrl, so
    // bracketed IPv6 literals parse like every other judgment here.
    const overrideUrl = (publishedLocal.hostOverrideUrl(epName, env) || {}).url || '';
    const parsedAddresses = [resolvedUrl, overrideUrl].map((u) => {
      const raw = typeof u === 'string' ? u.trim() : '';
      return raw ? { parsed: publishedLocal.parseBaseUrl(raw) } : null;
    });
    const addresses = parsedAddresses.filter((a) => a && a.parsed).map((a) => a.parsed);
    const rows = publishedLocal.publishedRows(epName, { env });
    if (rows.length && !publishedLocal.isInCodeLocalEndpoint(epName)) {
      // A NON-EMPTY address that does not parse (query, fragment, userinfo,
      // bare IPv6, ...) is a refusal on its own when a restricted name is
      // involved: never drop it and let the other source release the dispatch.
      // Empty sources are still "no source" and do not trigger this.
      if (parsedAddresses.some((a) => a && !a.parsed)
        && (publishedLocal.endpointRestrictedHit(epName, model, { env }) || BARRED_FAMILIES.includes(familyOf('', model, epName)))) {
        return { allowed: false, family, cls: 'restricted_operator_loopback', line: refusalLine(family, 'restricted_operator_loopback') };
      }
      if (addresses.some((a) => publishedLocal.isLoopbackHost(a.host))
        && (publishedLocal.endpointRestrictedHit(epName, model, { env }) || BARRED_FAMILIES.includes(familyOf('', model, epName)))) {
        return { allowed: false, family, cls: 'restricted_operator_loopback', line: refusalLine(family, 'restricted_operator_loopback') };
      }
    }
    if (publishedLocal.isPublishedLocalEndpoint(epName, resolvedUrl, { env, model })) {
      process.stderr.write(`cn-gate: published local endpoint ${epName} allowed (gateway/local host)\n`);
      return { allowed: true, family };
    }
  }
  const locals = localEndpoints();
  const localName = locals.find((x) => x.toLowerCase() === String(endpoint).toLowerCase());
  if (localName) {
    const resolved = resolveEndpoint(localName, env);
    const host = resolved && hostOf(resolved.base_url);
    // No base_url (the endpoint is not configured on this host) is its own reason: still barred, but it is
    // a missing setting, not an external host (01M9K8CN4P: a seat without the qwen_local URL read as external).
    const localCls = !host ? 'local_name_unresolved' : (!(isLocalHost(host, env) || isRosterLanHost(host)) ? 'local_name_external_host' : '');
    if (localCls) {
      // PM release path (operator ask a-098dcc9d, 01M9K8CN4P): a roster name is our own engine, so a PM seat may
      // pass a local-name refusal with an explicit task id; every pass leaves one audit line. Cloud endpoints
      // never reach this branch.
      const bypass = String(env.AUTOPILOT_CN_LOCAL_BYPASS || '').trim();
      if (/^[0-9A-HJKMNP-TV-Z]{26}$/.test(bypass)) {
        auditLocalBypass(env, { endpoint: localName, cls: localCls, task: bypass });
        process.stderr.write(`cn-gate: local endpoint ${localName} passed by AUTOPILOT_CN_LOCAL_BYPASS (${localCls}, task ${bypass})\n`);
        return { allowed: true, family, bypass: localCls };
      }
      return { allowed: false, family, cls: localCls, line: refusalLine(family, localCls) };
    }
    process.stderr.write(`cn-gate: local endpoint ${localName} allowed (gateway/local host)\n`);
    return { allowed: true, family };
  }
  let rawUrl = '';
  try {
    const parsed = new URL(String(endpoint));
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') rawUrl = String(endpoint);
  } catch { /* endpoint names are resolved through the canonical endpoint resolver */ }
  const resolved = rawUrl ? { base_url: rawUrl } : (endpoint ? resolveEndpoint(endpoint, env) : null);
  const host = resolved && hostOf(resolved.base_url);
  // Decisions follow where the payload goes: a raw URL or a resolved endpoint name that points at a local gateway host is allowed, whatever the model family.
  // A cloud Chinese family reaches 'local' only through a name in local-sandbox-endpoints.json (handled above):
  // a loopback URL could be a tunnel or proxy to the cloud, so it is judged as a remote endpoint.
  if (host && isLocalHost(host, env) && family !== 'moonshot' && family !== 'minimax') return { allowed: true, family };
  const inventory = operatorsInventory(env);
  const endpointOperator = inventory && operatorFor(endpoint, host, inventory);
  // An endpoint the caller named explicitly must resolve to its own operator: it may not borrow the
  // model-derived one (01MADDVVQ2YC0F4RJGKK11Z9QA). Otherwise an unlisted --endpoint on a barred
  // model family fell back to the model's operator (opencode) and the private-code exception below
  // let private-repo content through. Without an explicit endpoint the fallback stays.
  const operator = callerEndpoint ? endpointOperator : (inventory && (endpointOperator || operatorFor(modelProvider(model), host, inventory)));
  if (!operator) return { allowed: false, family, cls: 'restricted_operator_unknown_endpoint', line: refusalLine(family, 'restricted_operator_unknown_endpoint') };
  if (!operator.restricted) return { allowed: true, family };
  const block = (cls) => ({ allowed: false, family, cls, line: refusalLine(family, cls) });
  // Published pool: runner+model id may take private-repo code. Transcript/host-fact/outbound scans still apply.
  // The resolved operator must be the exception runner's operator (opencode), so a vendor-direct
  // endpoint such as moonshot stays refused even when --runner opencode is set.
  const exceptionRunner = String(opts.runner || '').trim().toLowerCase();
  const exceptionOperator = String(operator.operator || '').trim().toLowerCase();
  const exceptionBound = exceptionRunner !== '' && (exceptionOperator === exceptionRunner
    || ((exceptionRunner === 'opencode' || exceptionRunner === 'opencode-go') && exceptionOperator === 'opencode'));
  if (exceptionBound && modelPool.privateCodeAllowed({ runner: opts.runner, model, dataClass: 'code' }, { env })) {
    if (!scanBrief(files)) return block('restricted_operator_brief_scan');
    let briefText;
    try { briefText = files.map((file) => fs.readFileSync(file, 'utf8')).join('\n'); } catch { return block('restricted_operator_brief_scan'); }
    if (personal.findAll(briefText).length > 0 || personal.hasHostSerial(briefText) || outbound.scanText(briefText).length > 0) return block('restricted_operator_brief_scan');
    return { allowed: true, family, cls: 'model_pool_private_code' };
  }
  // d-68d55b35: families listed in cn-repo-allowlist-families.json may take a code-only brief
  // from cookys/autopilot or cookys/fleet. A miss leaves the tier, sandbox, and shingle checks below unchanged.
  if (repoAllowlistFamilies(env).includes(family) && originAllowlisted(cwd, opts)) {
    if (!scanBrief(files)) return block('restricted_operator_brief_scan');
    let briefText;
    try { briefText = files.map((file) => fs.readFileSync(file, 'utf8')).join('\n'); } catch { return block('restricted_operator_brief_scan'); }
    if (personal.findAll(briefText).length > 0 || personal.hasHostSerial(briefText) || outbound.scanText(briefText).length > 0) return block('restricted_operator_brief_scan');
    return { allowed: true, family, cls: 'repo_allowlist', card: 'd-68d55b35' };
  }
  // d-38676fad (2026-11-25): restricted operators take only public-source work. The caller must declare the tier (opts.tier or
  // AUTOPILOT_CN_WORK_TIER): T0/T1 pass, MiniMax takes T0 only, anything else (including undeclared, i.e. any brief rewritten from private requirements) is T2 and stops here.
  const tier = String(opts.tier || env.AUTOPILOT_CN_WORK_TIER || '').toUpperCase();
  if (!tierAllowed(family, tier)) return block('restricted_operator_not_public_source');
  if (!freshSandbox(cwd, files)) return block('restricted_operator_private_workdir');
  if (!scanBrief(files)) return block('restricted_operator_brief_scan');
  const sources = opts.sourceRepos || (opts.sourceRepo !== undefined ? [opts.sourceRepo] : []);
  if (sources.length !== 1 || !sources[0]) return block('restricted_operator_shingle_source_missing');
  let info; try { info = sourceInfo(sources[0]); } catch { return block('restricted_operator_shingle_source_missing'); }
  if (info.placeholder && opts.exam !== true) return block('restricted_operator_placeholder_source');
  // requirePlaceholder (CLI `--require-placeholder`, dispatch-hetero --exam): the caller runs the gate from a substitute empty
  // directory because the real worker sits in a synthetic exam repo; that substitution is valid only for a synthetic source.
  if (opts.requirePlaceholder === true && !info.placeholder) return block('restricted_operator_exam_real_source');
  let text; try { text = files.map(file => fs.readFileSync(file, 'utf8')).join('\n'); } catch { return block('restricted_operator_brief_template'); }
  if (!parseBrief(text, info.extensions)) return block('restricted_operator_brief_template');
  let hits; try { hits = shingleHits(text, shingleIndex(info, env), env); } catch { return block('restricted_operator_shingle_unavailable'); }
  if (hits) { const result = block('restricted_operator_brief_shingle'); result.line += ` hits=${hits}`; return result; }
  return { allowed: true, family };
}
function rungParts(rung) {
  const raw = String(rung); const m = /^(.*?)(?:\/[a-z]+)?@([^@]+)$/.exec(raw);
  if (!m) { const i = raw.indexOf('#'); return i < 0 ? { model: raw, runner: '', endpoint: '' } : { model: raw.slice(0, i), runner: '', endpoint: raw.slice(i + 1) }; }
  const hash = m[2].indexOf('#'); return { model: m[1], runner: hash < 0 ? m[2] : m[2].slice(0, hash), endpoint: hash < 0 ? '' : m[2].slice(hash + 1) };
}
function filterLadder(rungs, ctx = {}) { const kept = []; const barred = []; for (const rung of rungs) { const p = rungParts(rung); const c = check({ ...ctx, ...p, endpoint: p.endpoint || ctx.endpoint }); if (c.allowed) kept.push(rung); else barred.push({ rung, family: c.family, line: c.line, cls: c.cls }); } return { kept, barred }; }
function main(argv) {
  const cmd = argv[0], o = { files: [], sourceRepos: [] }, rest = [];
  for (let i = 1; i < argv.length; i++) { const a = argv[i]; if (a === '--') { rest.push(...argv.slice(i + 1)); break; }
    if (a === '--exam') { o.exam = true; continue; }
    if (a === '--require-placeholder') { o.requirePlaceholder = true; continue; }
    if (['--runner', '--model', '--endpoint', '--cwd', '--prompt-file', '--source-repo', '--url'].includes(a)) { const k = a.slice(2); const v = argv[++i]; if (k === 'prompt-file') o.files.push(v); else if (k === 'source-repo') { o.sourceRepos.push(v); if (o.sourceRepo === undefined) o.sourceRepo = v; } else o[k] = v; }
    else { process.stderr.write(`cn-model-dispatch-gate: unknown arg ${a}\n`); return 64; }
  }
  if (cmd === 'gateway-host') {
    process.stdout.write(isListedGatewayHost(hostOf(o.url || '')) ? 'yes\n' : 'no\n');
    return 0;
  }
  if (cmd === 'check') { const c = check(o); if (!c.allowed) { process.stderr.write(`${c.line} | ${passHint(c.cls)}\n`); return 2; } return 0; }
  if (cmd === 'filter-ladder') { const r = filterLadder(rest, o); if (!r.kept.length && r.barred.length) { process.stderr.write(`${r.barred[0].line} | ${passHint(r.barred[0].cls)}\n`); return 2; } for (const x of r.kept) process.stdout.write(`${x}\n`); return 0; }
  process.stderr.write('usage: cn-model-dispatch-gate.js check|filter-ladder ...\n'); return 64;
}
module.exports = { get CN_REPO_ALLOWLIST() { return Object.freeze(repoAllowlistSlugs()); }, normalizeOriginSlug, BARRED_FAMILIES, repoAllowlistFamilies, repoAllowlistSlugs, originAllowlisted, chainSeatSelectable, tierAllowed, localEndpoints, TASK, CARD, familyOf, check, filterLadder, refusalLine, repoRootOf, isLocalHost, hostOf, isRosterLanHost, resolveEndpoint, listedGatewayHosts, isListedGatewayHost, publishedLocal };
if (require.main === module) process.exitCode = main(process.argv.slice(2));
