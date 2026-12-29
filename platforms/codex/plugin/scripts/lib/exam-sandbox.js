#!/usr/bin/env node
'use strict';
// Shared rules and primitives for isolated qualification exams.
// One definition of which CLI engines may sit an exam inside the sealed
// networkless key-proxy sandbox (sealed-read-netless-keyproxy-v1), the
// refusal text for login-bound engines, and the bwrap/host-proxy launch
// helpers used by qualification-review-provider.js. dispatch-hetero.sh owns
// the shell counterpart of the same sealed mount set.

const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const opencodeContainment = require('./opencode-containment');

const SEALED_SANDBOX_NAME = 'sealed-read-netless-keyproxy-v1';
const EXAM_CONTAINMENT_TAG = 'impl-exam-sealed-read-netless-keyproxy-v1';
const REFUSAL_MESSAGE = '這個引擎目前不能在隔離下考';
const PROXY_PORT = 41999;
const PROXY_JS = path.join(__dirname, 'exam-key-proxy.js');

function refusalMessage(kind, detail) {
  return `${REFUSAL_MESSAGE} (${kind}${detail ? `: ${detail}` : ''})`;
}

function walkPath(bin, env = process.env) {
  if (!bin) return '';
  if (bin.includes('/')) {
    const abs = path.resolve(bin);
    try {
      const real = fs.realpathSync(abs);
      const stat = fs.statSync(real);
      if (stat.isFile() && (stat.mode & 0o111) !== 0) return real;
    } catch { /* missing */ }
    return '';
  }
  for (const dir of String(env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const cand = path.join(dir, bin);
    try {
      const real = fs.realpathSync(cand);
      const stat = fs.statSync(real);
      if (stat.isFile() && (stat.mode & 0o111) !== 0) return real;
    } catch { /* next */ }
  }
  return '';
}

function resolveExecutable(bin, env = process.env) {
  return walkPath(bin, env);
}

function resolveNodePrefix() {
  const nodeReal = resolveExecutable('node');
  if (!nodeReal) return '';
  const dir = path.dirname(nodeReal);
  return path.basename(dir) === 'bin' ? path.dirname(dir) : dir;
}

function findOpencodeAuthFile(env = process.env) {
  const homes = [];
  if (env.QRP_CLI_HOME) homes.push(env.QRP_CLI_HOME);
  if (env.HOME) homes.push(env.HOME);
  const candidates = [];
  if (env.XDG_DATA_HOME) candidates.push(path.join(env.XDG_DATA_HOME, 'opencode', 'auth.json'));
  for (const home of homes) candidates.push(path.join(home, '.local', 'share', 'opencode', 'auth.json'));
  for (const cand of candidates) {
    try {
      if (fs.statSync(cand).isFile()) return cand;
    } catch { /* next */ }
  }
  return '';
}

const LOCAL_ENDPOINTS_JSON = path.join(__dirname, 'local-sandbox-endpoints.json');

function opencodeModelSupported(model) {
  return /^opencode-go\//.test(String(model || ''));
}

function endpointConfig(name) {
  let doc;
  try { doc = JSON.parse(fs.readFileSync(LOCAL_ENDPOINTS_JSON, 'utf8')); } catch { return null; }
  const eps = doc && doc.endpoints;
  if (!eps || typeof eps !== 'object') return null;
  const key = String(name || '').toLowerCase();
  for (const [k, v] of Object.entries(eps)) {
    if (k.toLowerCase() === key && v && typeof v === 'object') return v;
  }
  return null;
}

function endpointNoToken(name) {
  const cfg = endpointConfig(name);
  return Boolean(cfg && cfg.no_token === true);
}

// claudeUpstream resolves the ONE paired (url, key source) set the outer layer
// hands to the exam. The pairs, in priority order:
//   1. a named endpoint (QRP_ENDPOINT): URL and key come from the SAME endpoint
//      record (AUTOPILOT_ENDPOINT_<N>_URL + AUTOPILOT_ENDPOINT_<N>_TOKEN), or
//      the registry's explicit no_token;
//   2. the exam-explicit pair QRP_BASE_URL + QRP_AUTH_TOKEN (QRP_TOKENLESS=1 is
//      the explicit tokenless declaration);
//   3. the ambient pair ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN.
// Pairs are never stitched across sources: half a pair is an error. The
// anthropic kind never reads OpenCode's login file — no key source and no
// explicit tokenless choice is a refusal, not a fallback.
// `env` is read-only: a caller (qualification-review-provider.js) may pass its
// own gate environment with the named endpoint's URL injected — process.env is
// never written and never required to carry the pair.
function claudeUpstream(env = process.env) {
  if (env.QRP_ENDPOINT) {
    const name = String(env.QRP_ENDPOINT);
    const up = name.toUpperCase();
    const url = env[`AUTOPILOT_ENDPOINT_${up}_URL`] || '';
    if (!url) return { error: `named endpoint ${name} has no upstream URL` };
    if (endpointNoToken(name)) {
      return { url: String(url), token: '', noAuth: true };
    }
    const tokenVar = `AUTOPILOT_ENDPOINT_${up}_TOKEN`;
    const token = env[tokenVar] || '';
    if (!token) {
      return { error: `named endpoint ${name} requires its own credential ${tokenVar}` };
    }
    return { url: String(url), token: String(token), noAuth: false };
  }
  const explicitUrl = env.QRP_BASE_URL || '';
  const explicitToken = env.QRP_AUTH_TOKEN || '';
  if (explicitUrl && !explicitToken) {
    if (env.QRP_TOKENLESS === '1') return { url: String(explicitUrl), token: '', noAuth: true };
    return { error: 'exam upstream QRP_BASE_URL is missing its paired key QRP_AUTH_TOKEN; refusing to stitch a key from another source' };
  }
  if (!explicitUrl && explicitToken) {
    return { error: 'exam key QRP_AUTH_TOKEN has no paired QRP_BASE_URL; refusing to stitch a URL from another source' };
  }
  if (explicitUrl) {
    return { url: String(explicitUrl), token: String(explicitToken), noAuth: false };
  }
  const url = env.ANTHROPIC_BASE_URL || '';
  if (!url) return null;
  const token = env.ANTHROPIC_AUTH_TOKEN || '';
  if (!token) {
    if (env.QRP_TOKENLESS === '1') return { url: String(url), token: '', noAuth: true };
    return { error: 'upstream requires a credential; only an endpoint configured without a key may omit one' };
  }
  return { url: String(url), token: String(token), noAuth: false };
}

function cliEligibility(kind, { env = process.env, model = '' } = {}) {
  if (kind === 'opencode') {
    if (model !== undefined && model !== null && model !== '' && !opencodeModelSupported(model)) {
      return { eligible: false, message: refusalMessage(kind, `only opencode-go/* models are supported (got: ${model})`) };
    }
    return {
      eligible: true,
      kind,
      service: 'opencode',
      keyFromStdin: Boolean(env.OPENCODE_API_KEY),
      authFile: env.OPENCODE_API_KEY ? '' : findOpencodeAuthFile(env),
    };
  }
  if (kind === 'claude') {
    const upstream = claudeUpstream(env);
    if (!upstream) {
      return { eligible: false, message: refusalMessage(kind, 'subscription login cannot stay outside the sandbox') };
    }
    if (upstream.error) {
      return { eligible: false, message: refusalMessage(kind, upstream.error) };
    }
    return { eligible: true, kind, service: 'anthropic', upstream };
  }
  return {
    eligible: false,
    message: refusalMessage(kind, 'login-based engine cannot keep its login outside the sandbox'),
  };
}

// Round 4 whitelist: the candidate sees ONLY these system roots (read-only),
// a per-file /etc built host-side, the staged copies of the engine/language
// executables, this exam's own work dir, empty home and the agent socket.
// Everything else "does not exist" — there is no protected-path list and no
// executable exception any more; a mount source outside the allowlist is a
// hard error (no skip, no downgrade).
const ALLOWED_SYSTEM_ROOTS = [
  '/usr/bin', '/usr/sbin', '/usr/lib', '/usr/lib64', '/usr/lib32', '/usr/libexec', '/usr/include',
];
// /usr/share is NOT mounted wholesale: only the language-runtime directories
// below (existing ones only). /usr/local, /usr/src, /opt, /srv, /var, /home,
// /root and /run are never mounted.
const ALLOWED_SHARE_SUBDIRS = [
  'git-core', 'perl', 'python3', 'zoneinfo', 'ca-certificates', 'terminfo', 'locale', 'nodejs',
];
// /bin, /sbin, /lib, /lib64 follow the host: a host symlink is recreated as a
// symlink inside the sandbox, a real host dir is bound read-only.
const LEGACY_ROOT_NAMES = ['bin', 'sbin', 'lib', 'lib64'];
// /etc is per-file only. passwd/group/resolv.conf/hosts are generated (minimal,
// self-produced content, never the host's); the rest is copied from the host.
const EXAM_ETC_HOST_ENTRIES = [
  'nsswitch.conf', 'ld.so.cache', 'ld.so.conf', 'ld.so.conf.d',
  'ssl/certs', 'alternatives', 'localtime',
];
// Filenames that look like a login file. When a staged engine/runtime install
// tree contains one, staging STOPS with an error instead of copying it.
const LOGIN_FILE_NAME_RE = /^(?:auth|auth\.json|auth\.yml|credentials|credentials\.json|credentials\.yml|\.credentials\.json|\.netrc|\.git-credentials|\.gitconfig|\.npmrc|\.pypirc|id_rsa|id_ed25519|id_ecdsa)$/i;

function allowedSystemRoots() {
  const out = [];
  const push = (p) => {
    try { if (fs.statSync(p).isDirectory()) out.push(p); } catch { /* absent */ }
  };
  for (const root of ALLOWED_SYSTEM_ROOTS) push(root);
  for (const sub of ALLOWED_SHARE_SUBDIRS) push(path.join('/usr/share', sub));
  return out;
}

// The legacy roots that are REAL directories on this host (not symlinks into
// /usr/*): baseMountArgs binds them read-only at their own path, so their
// contents are already covered by the mount set and must not be re-staged.
function legacyRealDirRoots() {
  const out = [];
  for (const name of LEGACY_ROOT_NAMES) {
    const host = path.join(path.sep, name);
    try { if (fs.lstatSync(host).isDirectory()) out.push(host); } catch { /* absent or symlink */ }
  }
  return out;
}

function isSystemCovered(p, roots) {
  return (roots || []).some((root) => p === root || p.startsWith(`${root}${path.sep}`));
}

function baseMountArgs({ etcDir } = {}) {
  const args = [];
  for (const root of allowedSystemRoots()) args.push('--ro-bind', root, root);
  if (etcDir) args.push('--ro-bind', etcDir, '/etc');
  for (const name of LEGACY_ROOT_NAMES) {
    const host = path.join(path.sep, name);
    let st;
    try { st = fs.lstatSync(host); } catch { continue; }
    if (st.isSymbolicLink()) {
      args.push('--symlink', fs.readlinkSync(host), host);
    } else if (st.isDirectory()) {
      args.push('--ro-bind-try', host, host);
    }
  }
  return [...args, '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp'];
}

function realPathOr(p) {
  if (!p) return '';
  try { return fs.realpathSync(p); } catch { return path.resolve(String(p)); }
}

function isRegularFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

function systemTmpRoot() {
  return Reflect.apply(os.tmpdir, os, []);
}

// assertMountSourceAllowed — the ONLY mount-source judgment (round 4 whitelist).
// The source is resolved to its real path first; the real path must sit inside
// an allowed system root or inside one of this exam's own dirs (examRoots).
// Anything else — host home, another exam's dir, the repo, dispatch logs,
// /usr/local, … — is a hard error. No skip, no downgrade, no executable
// exception: executables enter only as staged copies under an exam dir.
function assertMountSourceAllowed(src, opts = {}) {
  if (!src) throw new Error('exam sandbox unavailable: empty mount source');
  const real = realPathOr(src);
  if (!real || real === '/') {
    throw new Error(`exam sandbox unavailable: refusing mount source ${src}`);
  }
  for (const root of allowedSystemRoots()) {
    if (real === root || real.startsWith(`${root}${path.sep}`)) return real;
  }
  // The legacy roots follow the host (baseMountArgs): where /bin,/sbin,/lib,
  // /lib64 are REAL host dirs they are bound read-only at their own path, so
  // the exact root is an allowed bind source — the product's own mount set
  // must pass its own allowlist. Symlinked hosts emit --symlink instead and
  // their /bin resolves into /usr/* above. Only the exact root opens up: a
  // lookalike dir named bin elsewhere is still refused.
  for (const name of LEGACY_ROOT_NAMES) {
    const host = path.join(path.sep, name);
    if (real !== host) continue;
    try {
      if (fs.lstatSync(host).isDirectory()) return real;
    } catch { /* absent */ }
    break;
  }
  for (const root of (opts.examRoots || []).filter(Boolean).map(realPathOr)) {
    if (real === root || real.startsWith(`${root}${path.sep}`)) return real;
  }
  throw new Error(`exam sandbox unavailable: mount source ${src} resolves to ${real}, outside the exam allowlist (allowed: system roots + this exam's own dirs)`);
}

// Internal IPv4 ranges that must never leak into the sandbox: 10/8,
// 172.16/12, 192.168/16 and 100.64/10 (CGNAT). Loopback and public
// addresses are fine. The lookarounds keep 110.23.45.67 or a longer dotted
// number from matching on a substring.
const INTERNAL_IPV4_RE = /(?<![\d.])(?:10\.(?:\d{1,3}\.){2}\d{1,3}|(?:172\.(?:1[6-9]|2\d|3[01])|192\.168|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\.\d{1,3}\.\d{1,3})(?![\d.])/;

// assertNoInternalAddresses scans every plain-text file in the prepared
// /etc (generated and host-copied alike) and throws on the first internal
// address. Copied host entries such as ld.so.conf.d or alternatives can
// carry internal addresses or host paths the allowlist copy cannot see;
// the exam must not start with one inside. The error names only the file
// (relative to the prepared /etc) — never the address or file content.
// A regular file that cannot be read also throws, naming only the file:
// an unreadable file is a blind spot, not a pass. opts.readFileSync may
// inject the read (tests use it; production uses fs.readFileSync).
// Binary files (NUL byte) are skipped: an address cannot hide in a
// generated binary cache entry as readable text.
function assertNoInternalAddresses(destDir, opts = {}) {
  const readFileSync = opts.readFileSync || fs.readFileSync;
  const stack = [destDir];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) { stack.push(p); continue; }
      if (!ent.isFile()) continue;
      let data;
      try { data = readFileSync(p); } catch {
        throw new Error(`exam sandbox unavailable: prepared /etc file ${path.relative(destDir, p)} could not be read; refusing to start the exam`);
      }
      if (data.includes(0)) continue;
      if (INTERNAL_IPV4_RE.test(data.toString('utf8'))) {
        throw new Error(`exam sandbox unavailable: prepared /etc file ${path.relative(destDir, p)} contains an internal address; refusing to start the exam`);
      }
    }
  }
}

// prepareEtcDir builds the sandbox's whole /etc host-side: generated minimal
// passwd/group (never the host's), an empty resolv.conf (network is unshared),
// a localhost-only hosts (never the host's, which carries internal addresses
// and hostnames), and per-file copies of the host entries the runtime needs. Entries are
// walked item by item: every item is resolved to its real path FIRST (a path
// through a symlinked parent resolves to the real target), and the copy is
// skipped unless that real path sits inside /etc or an allowed system root.
// Descent carries the real paths of the directories currently being walked:
// a target already in that set, or an ancestor of one of them, is skipped, so
// links to `.`, `..`, a parent, or a mutually-pointing sibling never recurse
// forever or drag in a same-level item outside the walk. A dangling or
// unreadable item is skipped — one bad entry never stops the rest, and
// nothing outside the allowlist can be carried in. opts.etcRoot /
// opts.allowedRoots override the host roots (tests use fake dirs).
function prepareEtcDir(destDir, opts = {}) {
  fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const gid = typeof process.getgid === 'function' ? process.getgid() : 0;
  const passwd = [
    'root:x:0:0:root:/:/bin/sh',
    `exam:x:${uid}:${gid}::/:/bin/sh`,
    'nobody:x:65534:65534::/:/bin/sh',
    '',
  ].join('\n');
  const group = [
    'root:x:0:',
    `exam:x:${gid}:`,
    'nogroup:x:65534:',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(destDir, 'passwd'), passwd, { mode: 0o644 });
  fs.writeFileSync(path.join(destDir, 'group'), group, { mode: 0o644 });
  fs.writeFileSync(path.join(destDir, 'resolv.conf'), '', { mode: 0o644 });
  const hosts = [
    '127.0.0.1 localhost',
    '::1 localhost',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(destDir, 'hosts'), hosts, { mode: 0o644 });
  const etcRoot = opts.etcRoot || path.join(path.sep, 'etc');
  // Allowed targets: /etc itself, the allowed system roots, and the legacy
  // roots only where they are REAL directories (symlinked ones resolve into
  // /usr/*, which the system roots already cover).
  const allowed = (opts.allowedRoots || [etcRoot, ...allowedSystemRoots(), ...legacyRealDirRoots()])
    .map(realPathOr).filter(Boolean);
  const inAllowed = (real) => allowed.some((root) => real === root || real.startsWith(`${root}${path.sep}`));
  // Copy one entry, resolving its real path before anything else. Returns
  // false (skip) on any missing, dangling, unreadable, out-of-allowlist or
  // ancestor-cycling item. `ancestors` holds the real paths of the
  // directories currently being walked (including the one this call belongs
  // to, once descended); a target already in it, or an ancestor of a member,
  // is skipped so a link to `.`/`..`/a parent, or two dirs pointing at each
  // other, can neither recurse forever nor pull in same-level siblings.
  const copyEntry = (src, dest, ancestors = []) => {
    let lst;
    try { lst = fs.lstatSync(src); } catch { return false; }
    // A host symlink is RECREATED as a symlink at the resolved real target, never
    // copied as content: /etc/alternatives/cc must stay a link into /usr/bin or
    // gcc resolved through it cannot find its own components (the content copy
    // made the driver look for cc1/as/ld next to the copy). The link is built
    // only when the resolved target sits inside a mounted root (the allowed
    // system dirs, the legacy real dirs, or the prepared /etc itself), so a link
    // can never point outside what the sandbox already shows (Fleet-Task
    // 01MAEA6AGY). Anything else is skipped.
    if (lst.isSymbolicLink()) {
      let real;
      try { real = fs.realpathSync(src); } catch { return false; }
      if (!inAllowed(real)) return false;
      if (ancestors.includes(real) || ancestors.some((a) => a.startsWith(`${real}${path.sep}`))) return false;
      try {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.symlinkSync(real, dest);
        return true;
      } catch { return false; }
    }
    let real;
    try { real = fs.realpathSync(src); } catch { return false; }
    if (!inAllowed(real)) return false;
    if (ancestors.includes(real) || ancestors.some((a) => a.startsWith(`${real}${path.sep}`))) return false;
    if (lst.isFile()) {
      try {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(real, dest);
        return true;
      } catch { return false; }
    }
    if (lst.isDirectory()) {
      let entries;
      try { entries = fs.readdirSync(real, { withFileTypes: true }); } catch { return false; }
      try { fs.mkdirSync(dest, { recursive: true }); } catch { return false; }
      const childAncestors = [...ancestors, real];
      for (const ent of entries) copyEntry(path.join(real, ent.name), path.join(dest, ent.name), childAncestors);
      return true;
    }
    return false;
  };
  const copied = [];
  for (const entry of EXAM_ETC_HOST_ENTRIES) {
    if (copyEntry(path.join(etcRoot, entry), path.join(destDir, entry))) copied.push(entry);
  }
  assertNoInternalAddresses(destDir, opts);
  return { dir: destDir, copied };
}

function dynamicLibraries(bin, env = process.env) {
  const result = spawnSync('ldd', [bin], {
    encoding: 'utf8',
    timeout: 15_000,
    env: { PATH: env.PATH || '/usr/bin:/bin', LANG: 'C.UTF-8' },
  });
  if (result.error || result.status !== 0 || !result.stdout) return [];
  const libs = new Set();
  for (const line of String(result.stdout).split(/\r?\n/)) {
    const match = /=>\s+(\/[^\s]+)/.exec(line) || /^\s*(\/[^\s]+)\s+\(/.exec(line);
    if (match) libs.add(match[1]);
  }
  return [...libs];
}

// stageRuntimeFile copies ONE file host-side into this exam's private staging
// dir, from where it is bound read-only at a fixed sandbox location. The copy
// never follows symlinks (the source is resolved first) and refuses a
// login-like filename with an error instead of copying it. Executables
// (engines, the bridge, node) still need execute permission; shared libraries
// (library: true) do not — they stage read-only.
function stageRuntimeFile({ src, stageDir, name, library = false }) {
  const real = realPathOr(src);
  if (!real || !isRegularFile(real)) {
    throw new Error(`exam sandbox unavailable: ${src} is not a regular file`);
  }
  if (!library) {
    try {
      fs.accessSync(real, fs.constants.X_OK);
    } catch {
      throw new Error(`exam sandbox unavailable: ${real} is not executable`);
    }
  }
  if (LOGIN_FILE_NAME_RE.test(path.basename(real))) {
    throw new Error(`exam sandbox unavailable: ${real} looks like a login file (${path.basename(real)}); refusing to stage it`);
  }
  fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });
  const dest = path.join(stageDir, name);
  fs.copyFileSync(real, dest);
  fs.chmodSync(dest, library ? 0o444 : 0o555);
  return dest;
}

function assertNoLoginFileNames(root) {
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      const p = path.join(dir, ent.name);
      if (LOGIN_FILE_NAME_RE.test(ent.name)) {
        throw new Error(`exam sandbox unavailable: ${p} looks like a login file (${ent.name}); refusing to stage the tree`);
      }
      if (ent.isDirectory()) stack.push(p);
    }
  }
}

// stageRuntimeTree copies a whole install directory (symlinks kept as links,
// never followed out of the tree) after a login-file scan of its names.
function stageRuntimeTree({ src, stageDir, name }) {
  const real = realPathOr(src);
  let st;
  try { st = fs.statSync(real); } catch { /* absent */ }
  if (!st || !st.isDirectory()) {
    throw new Error(`exam sandbox unavailable: ${src} is not a directory`);
  }
  assertNoLoginFileNames(real);
  fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });
  const dest = path.join(stageDir, name);
  fs.cpSync(real, dest, { recursive: true, dereference: false });
  return dest;
}

// nodeRuntimeMounts stages the node executable and every dynamic library the
// allowed system roots do not already cover, then returns the read-only bind
// list. Nothing is mounted from its host location any more: the sandbox only
// ever sees this exam's staged copies.
function nodeRuntimeMounts(opts = {}) {
  const env = opts.env || process.env;
  const stageDir = opts.stageDir;
  if (!stageDir) throw new Error('exam sandbox unavailable: runtime staging dir required');
  const nodeReal = resolveExecutable('node', env);
  if (!nodeReal) throw new Error('exam sandbox unavailable: node executable not found');
  const stagedNode = stageRuntimeFile({ src: nodeReal, stageDir: path.join(stageDir, 'node'), name: 'node' });
  const mounts = [{ flag: '--ro-bind', src: stagedNode, dest: '/opt/node/bin/node' }];
  const dirs = new Set();
  // A library under a real-dir /lib or /lib64 is already covered by the base
  // mount set (bound read-only at its own path), like any /usr/* root.
  const coveredRoots = [...allowedSystemRoots(), ...legacyRealDirRoots()];
  const covered = (p) => isSystemCovered(p, coveredRoots);
  let libIndex = 0;
  for (const lib of dynamicLibraries(nodeReal, env)) {
    if (covered(realPathOr(lib))) continue;
    const staged = stageRuntimeFile({
      src: lib,
      stageDir: path.join(stageDir, 'libs', `lib${libIndex}`),
      name: path.basename(lib),
      library: true,
    });
    libIndex += 1;
    const parent = path.dirname(lib);
    if (!covered(parent) && parent !== '/') dirs.add(parent);
    mounts.push({ flag: '--ro-bind', src: staged, dest: lib });
  }
  if (opts.includeNodeModules) {
    const moduleDir = path.join(path.dirname(path.dirname(nodeReal)), 'lib', 'node_modules');
    if (fs.existsSync(moduleDir)) {
      const stagedModules = stageRuntimeTree({
        src: moduleDir,
        stageDir: path.join(stageDir, 'modules'),
        name: 'node_modules',
      });
      dirs.add('/opt/node/lib');
      mounts.push({ flag: '--ro-bind', src: stagedModules, dest: '/opt/node/lib/node_modules' });
    }
  }
  return { nodeReal, mounts, dirs: [...dirs] };
}

function nodeRuntimeArgs(runtime) {
  const args = [];
  const dirs = ['/opt', '/opt/node', '/opt/node/bin', ...(runtime.dirs || [])];
  for (const dir of new Set(dirs)) args.push('--dir', dir);
  for (const mount of runtime.mounts || []) args.push(mount.flag, mount.src, mount.dest);
  return args;
}

function resolveBwrap(env = process.env) {
  const bin = env.QRP_BWRAP_BIN || 'bwrap';
  return resolveExecutable(bin, env);
}

function verifyBwrap(bwrapPath) {
  if (!bwrapPath) throw new Error('exam sandbox unavailable: bwrap not found on PATH');
  const tmp = fs.mkdtempSync(path.join(systemTmpRoot(), 'qrp-exam-probe-'));
  try {
    const etcDir = prepareEtcDir(path.join(tmp, 'etc')).dir;
    const probe = spawnSync(bwrapPath, [
      '--die-with-parent', '--unshare-net', '--unshare-pid',
      ...baseMountArgs({ etcDir }),
      '--clearenv', '--setenv', 'PATH', '/usr/bin:/bin', '--', 'true',
    ], { encoding: 'utf8', timeout: 10_000 });
    if (probe.error || probe.status !== 0) {
      throw new Error(`exam sandbox unavailable: bwrap isolation probe failed: ${
        probe.error ? probe.error.message : String(probe.stderr || '').trim()
      }`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return true;
}

function makeFakeHome(homeDir) {
  for (const rel of ['.config', '.local/share', '.local/state', '.cache', '.claude']) {
    fs.mkdirSync(path.join(homeDir, rel), { recursive: true, mode: 0o700 });
  }
  return {
    HOME: '/sandbox/home',
    XDG_CONFIG_HOME: '/sandbox/home/.config',
    XDG_DATA_HOME: '/sandbox/home/.local/share',
    XDG_STATE_HOME: '/sandbox/home/.local/state',
    XDG_CACHE_HOME: '/sandbox/home/.cache',
    CLAUDE_CONFIG_DIR: '/sandbox/home/.claude',
  };
}

function proxyEnv(env = process.env) {
  const out = { PATH: env.PATH || '/usr/local/bin:/usr/bin:/bin' };
  if (env.AUTOPILOT_TEST_ALLOW_HETERO_SEAMS === '1') {
    out.AUTOPILOT_TEST_ALLOW_HETERO_SEAMS = '1';
    if (env.EXAM_KEY_PROXY_UPSTREAM) out.EXAM_KEY_PROXY_UPSTREAM = env.EXAM_KEY_PROXY_UPSTREAM;
  }
  return out;
}

function waitForSocket(child, socketPath, fakeOut, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (fs.statSync(socketPath).isSocket() && fs.statSync(fakeOut).size > 0) return true;
    } catch { /* keep waiting */ }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  return false;
}

function startHostProxy({ rootDir, service, upstream, authFile, key, noAuth, env = process.env }) {
  let sockDir = path.join(rootDir, 'sock');
  let externalSockDir = '';
  const stateDir = path.join(rootDir, 'state');
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(stateDir, 0o700); } catch { /* already */ }
  let socketPath = path.join(sockDir, 'proxy.sock');
  if (Buffer.byteLength(socketPath) > 107) {
    try {
      externalSockDir = fs.mkdtempSync(path.join('/tmp', 'qrp-exam-sock-'));
      fs.chmodSync(externalSockDir, 0o700);
      sockDir = externalSockDir;
      socketPath = path.join(sockDir, 'proxy.sock');
    } catch { /* fall through to length refusal */ }
  }
  fs.mkdirSync(sockDir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(sockDir, 0o700); } catch { /* already */ }
  if (Buffer.byteLength(socketPath) > 107) {
    throw new Error(`exam sandbox unavailable: proxy socket path too long (${Buffer.byteLength(socketPath)} > 107)`);
  }
  const fakeOut = path.join(stateDir, 'fake');
  const errFile = path.join(stateDir, 'proxy.err');
  const args = [PROXY_JS, 'serve', '--socket', socketPath, '--fake-out', fakeOut, '--service', service];
  if (service === 'anthropic') {
    args.push('--upstream', upstream);
    if (noAuth) args.push('--no-auth');
  }
  if (key) {
    const keyFile = path.join(stateDir, 'key');
    fs.writeFileSync(keyFile, String(key), { mode: 0o600 });
    args.push('--key-file', keyFile);
  } else if (service === 'opencode' && authFile) {
    args.push('--auth-file', authFile);
  }
  const errFd = fs.openSync(errFile, 'a', 0o600);
  const child = spawn(process.execPath, args, {
    env: proxyEnv(env),
    stdio: ['ignore', 'ignore', errFd],
  });
  try { fs.closeSync(errFd); } catch { /* child holds its own duplicated fd */ }
  const ready = waitForSocket(child, socketPath, fakeOut);
  if (!ready) {
    let stderr = '';
    try { stderr = fs.readFileSync(errFile, 'utf8'); } catch { /* absent */ }
    try { child.kill('SIGKILL'); } catch { /* gone */ }
    throw new Error(`exam sandbox unavailable: host key proxy failed to start${
      stderr.trim() ? `: ${stderr.trim().slice(0, 300)}` : ''
    }`);
  }
  const fakeKey = fs.readFileSync(fakeOut, 'utf8');
  let stopped = false;
  function stop() {
    if (stopped) return;
    stopped = true;
    try { child.kill('SIGTERM'); } catch { /* gone */ }
    try { fs.rmSync(rootDir, { recursive: true, force: true }); } catch { /* best effort */ }
    if (externalSockDir) { try { fs.rmSync(externalSockDir, { recursive: true, force: true }); } catch { /* best effort */ } }
  }
  return { child, socketPath, sockDir, stateDir, fakeOut, fakeKey, stop };
}

const BRIDGE_WRAPPER = [
  'set -e',
  'node /opt/bridge/exam-key-proxy.js bridge --socket /run/examkey/proxy.sock --port 41999 >/dev/null 2>&1 &',
  'bp=$!',
  'ok=0',
  'for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30 31 32 33 34 35 36 37 38 39 40; do',
  '  kill -0 "$bp" 2>/dev/null || exit 2',
  '  if node -e "const n=require(\'net\');const s=n.connect(41999,\'127.0.0.1\',()=>{s.end();process.exit(0)});s.on(\'error\',()=>process.exit(1))"; then ok=1; break; fi',
  '  sleep 0.05',
  'done',
  '[ "$ok" = 1 ] || exit 2',
  'exec "$@"',
].join('\n');

// buildSealedBwrapArgs assembles the sealed exam bwrap argv. engineSrc,
// bridgeSrc and the nodeRuntime mounts are STAGED copies under this exam's
// private dirs; every mount source is re-checked against the allowlist here so
// a future caller cannot bypass the whitelist by accident.
function buildSealedBwrapArgs({
  bwrapPath, nodeRuntime, engineSrc, engineName, bridgeSrc, etcDir, homeDir, workDir, socketDir,
  examRoots = [], extraMounts = [], env = {}, cwd, enginePath, engineArgs = [], versionProbe = false,
}) {
  if (!engineSrc) throw new Error('exam sandbox unavailable: staged engine required');
  if (!bridgeSrc) throw new Error('exam sandbox unavailable: staged bridge required');
  if (!etcDir) throw new Error('exam sandbox unavailable: prepared /etc required');
  const policy = { examRoots };
  for (const root of allowedSystemRoots()) assertMountSourceAllowed(root, policy);
  assertMountSourceAllowed(etcDir, policy);
  assertMountSourceAllowed(engineSrc, policy);
  assertMountSourceAllowed(bridgeSrc, policy);
  if (homeDir) assertMountSourceAllowed(homeDir, policy);
  if (workDir) assertMountSourceAllowed(workDir, policy);
  if (socketDir) assertMountSourceAllowed(socketDir, policy);
  const args = [
    bwrapPath,
    '--die-with-parent', '--new-session', '--unshare-pid', '--unshare-ipc',
    '--unshare-uts', '--unshare-net',
    ...baseMountArgs({ etcDir }),
    ...nodeRuntimeArgs(nodeRuntime),
    '--dir', '/opt/exam-bin', '--dir', '/opt/bridge',
    '--ro-bind', engineSrc, `/opt/exam-bin/${engineName}`,
    '--ro-bind', bridgeSrc, '/opt/bridge/exam-key-proxy.js',
  ];
  if (homeDir) args.push('--dir', '/sandbox', '--bind', homeDir, '/sandbox/home');
  if (workDir) args.push('--bind', workDir, workDir);
  for (const extra of extraMounts) args.push(extra);
  if (socketDir) args.push('--dir', '/run', '--ro-bind', socketDir, '/run/examkey');
  args.push('--clearenv');
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || value === null) continue;
    args.push('--setenv', name, String(value));
  }
  if (cwd) args.push('--chdir', cwd);
  args.push('--');
  if (versionProbe) {
    args.push(enginePath, ...engineArgs);
  } else {
    args.push('bash', '-c', BRIDGE_WRAPPER, 'exam-sandbox', enginePath, ...engineArgs);
  }
  return args;
}

function probeVersionInSandbox({ bwrapPath, nodeRuntime, engineSrc, engineName, baseDir, etcDir, bridgeSrc, examRoots = [] }) {
  const workDir = path.join(baseDir, 'probe-work');
  fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
  const args = buildSealedBwrapArgs({
    bwrapPath,
    nodeRuntime,
    engineSrc,
    engineName,
    bridgeSrc,
    etcDir,
    examRoots,
    homeDir: '',
    workDir: '',
    socketDir: '',
    env: {
      PATH: `/opt/exam-bin:/opt/node/bin:/opt/node:/usr/bin:/bin`,
      HOME: '/tmp',
      TMPDIR: '/tmp',
      LANG: 'C.UTF-8',
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      OPENCODE_DISABLE_MODELS_FETCH: '1',
    },
    cwd: '/tmp',
    enginePath: `/opt/exam-bin/${engineName}`,
    engineArgs: ['--version'],
    versionProbe: true,
  });
  const probe = spawnSync(bwrapPath, args.slice(1), {
    encoding: 'utf8', timeout: 30_000, env: proxyEnv(),
  });
  if (probe.error || probe.status !== 0) {
    throw new Error(`exam sandbox unavailable: ${engineName} --version probe failed inside the sandbox: ${
      probe.error ? probe.error.message : String(probe.stderr || '').slice(0, 300)
    }`);
  }
  return String(probe.stdout || '');
}

function buildOpencodeConfig(baseConfig, fakeKey) {
  return JSON.stringify({
    ...baseConfig,
    provider: {
      'opencode-go': {
        options: { baseURL: `http://127.0.0.1:${PROXY_PORT}/v1`, apiKey: fakeKey },
      },
    },
  });
}

const LOCKFILE_CANDIDATES = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb'];

// nodeModulesArgs: read-only node_modules mount for a worktree cut from <base>.
// Only when a lockfile present on BOTH sides (git show <base>:<file> and the
// working tree) has identical sha256, <repo>/node_modules is a directory and
// <dest> does not yet exist. Returns [] (no mount, current behaviour) otherwise.
function nodeModulesArgs({ repo, base, dest } = {}) {
  if (!repo || !base || !dest) return [];
  try { if (fs.statSync(dest)) return []; } catch { /* dest absent: ok */ }
  let srcStat;
  try { srcStat = fs.statSync(path.join(repo, 'node_modules')); } catch { return []; }
  if (!srcStat.isDirectory()) return [];
  for (const name of LOCKFILE_CANDIDATES) {
    let workBytes;
    try { workBytes = fs.readFileSync(path.join(repo, name)); } catch { continue; }
    const shown = spawnSync('git', ['-C', repo, 'show', `${base}:${name}`], { maxBuffer: 64 * 1024 * 1024 });
    if (shown.error || shown.status !== 0 || !shown.stdout) continue;
    const crypto = require('node:crypto');
    const hash = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
    if (hash(workBytes) !== hash(shown.stdout)) continue;
    return ['--ro-bind', path.join(repo, 'node_modules'), dest];
  }
  return [];
}

function runCli(argv) {
  const command = argv[0];
  if (command === 'opencode-model-ok') {
    const model = argv[1] || '';
    if (!opencodeModelSupported(model)) {
      process.stderr.write(`opencode supports only opencode-go/* models (got: ${model})\n`);
      process.exit(1);
    }
    process.exit(0);
  }
  const opts = {
    env: process.env,
    examRoots: [],
    stageDir: '',
    includeNodeModules: false,
    etcDir: '',
    name: '',
    bin: '',
    src: '',
    repo: '',
    base: '',
    dest: '',
  };
  const sources = [];
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--src') {
      opts.src = argv[++i];
      sources.push(opts.src);
    }
    else if (arg === '--current-exam') opts.examRoots.push(argv[++i]);
    else if (arg === '--stage-dir') opts.stageDir = argv[++i];
    else if (arg === '--etc-dir') opts.etcDir = argv[++i];
    else if (arg === '--name') opts.name = argv[++i];
    else if (arg === '--bin') opts.bin = argv[++i];
    else if (arg === '--include-node-modules') opts.includeNodeModules = true;
    else if (arg === '--repo') opts.repo = argv[++i];
    else if (arg === '--base') opts.base = argv[++i];
    else if (arg === '--dest') opts.dest = argv[++i];
    else {
      process.stderr.write(`exam-sandbox: unknown arg ${arg}\n`);
      process.exit(2);
    }
  }
  try {
    if (command === 'mount-ok') {
      for (const item of sources) assertMountSourceAllowed(item, opts);
      process.exit(0);
    }
    if (command === 'base-mount-args') {
      fs.writeSync(1, `${baseMountArgs({ etcDir: opts.etcDir }).join('\0')}\0`);
      process.exit(0);
    }
    if (command === 'node-runtime-args') {
      const runtime = nodeRuntimeMounts(opts);
      const args = nodeRuntimeArgs(runtime);
      fs.writeSync(1, args.length ? `${args.join('\0')}\0` : '');
      process.exit(0);
    }
    if (command === 'node-modules-args') {
      const args = nodeModulesArgs(opts);
      fs.writeSync(1, args.length ? `${args.join('\0')}\0` : '');
      process.exit(0);
    }
    if (command === 'stage-runtime') {
      const staged = stageRuntimeFile({ src: opts.bin, stageDir: opts.stageDir, name: opts.name });
      process.stdout.write(`${staged}\n`);
      process.exit(0);
    }
    if (command === 'stage-tree') {
      // --src is the documented spelling; --bin is kept as a compatible alias.
      const staged = stageRuntimeTree({ src: opts.src || opts.bin, stageDir: opts.stageDir, name: opts.name });
      process.stdout.write(`${staged}\n`);
      process.exit(0);
    }
    if (command === 'prepare-etc') {
      const built = prepareEtcDir(opts.etcDir);
      process.stdout.write(`${built.dir}\n`);
      process.exit(0);
    }
    process.stderr.write('usage: exam-sandbox.js mount-ok|base-mount-args|node-runtime-args|node-modules-args|stage-runtime|stage-tree|prepare-etc|opencode-model-ok ...\n'
      + '  mount-ok --src <p> [--src <p>…] --current-exam <root> […]\n'
      + '  base-mount-args [--etc-dir <dir>]\n  node-runtime-args --stage-dir <dir> [--include-node-modules]\n'
      + '  node-modules-args --repo <dir> --base <sha> --dest <abs-path>\n'
      + '  stage-runtime --bin <path> --stage-dir <dir> --name <name>\n'
      + '  stage-tree --src <dir> --stage-dir <dir> --name <name>\n'
      + '  prepare-etc --etc-dir <dir>\n');
    process.exit(2);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}

module.exports = {
  SEALED_SANDBOX_NAME,
  EXAM_CONTAINMENT_TAG,
  REFUSAL_MESSAGE,
  PROXY_PORT,
  refusalMessage,
  resolveExecutable,
  resolveNodePrefix,
  findOpencodeAuthFile,
  opencodeModelSupported,
  endpointConfig,
  endpointNoToken,
  claudeUpstream,
  cliEligibility,
  ALLOWED_SYSTEM_ROOTS,
  ALLOWED_SHARE_SUBDIRS,
  LEGACY_ROOT_NAMES,
  EXAM_ETC_HOST_ENTRIES,
  LOGIN_FILE_NAME_RE,
  allowedSystemRoots,
  legacyRealDirRoots,
  isSystemCovered,
  baseMountArgs,
  prepareEtcDir,
  assertNoInternalAddresses,
  stageRuntimeFile,
  stageRuntimeTree,
  assertMountSourceAllowed,
  nodeRuntimeMounts,
  nodeRuntimeArgs,
  nodeModulesArgs,
  resolveBwrap,
  verifyBwrap,
  makeFakeHome,
  proxyEnv,
  startHostProxy,
  BRIDGE_WRAPPER,
  buildSealedBwrapArgs,
  probeVersionInSandbox,
  buildOpencodeConfig,
  opencodeContainment,
};

if (require.main === module) runCli(process.argv.slice(2));
