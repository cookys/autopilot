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

function claudeUpstream(env = process.env) {
  if (env.QRP_ENDPOINT) {
    const name = String(env.QRP_ENDPOINT);
    const up = name.toUpperCase();
    const url = env[`AUTOPILOT_ENDPOINT_${up}_URL`] || env.ANTHROPIC_BASE_URL || env.QRP_BASE_URL || '';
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
  const url = env.QRP_BASE_URL || env.ANTHROPIC_BASE_URL || '';
  if (!url) return null;
  const token = env.QRP_AUTH_TOKEN || env.ANTHROPIC_AUTH_TOKEN || '';
  if (!token) {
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

function baseMountArgs() {
  const args = [];
  for (const src of ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc']) {
    let exists = false;
    try { exists = fs.existsSync(src); } catch { exists = false; }
    if (!exists) continue;
    args.push(src === '/usr' ? '--ro-bind' : '--ro-bind-try', src, src);
  }
  return [...args, '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp'];
}

const BASE_MOUNT_SOURCES = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc'];
const KNOWN_HOME_PRIVATE = [
  '.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker',
  '.config', '.cache', '.local', '.claude', '.codex', '.gemini',
  '.autopilot', '.opencode', '.npm', '.cargo', '.rustup',
  '.netrc', '.git-credentials', '.gitconfig', '.npmrc', '.pypirc',
  '.profile', '.bashrc', '.zshrc', '.bash_history', '.zsh_history',
];
const EXAM_TMP_PREFIX = /^(?:qrp-exam-|dispatch-hetero-ocseal-|dispatch-hetero-examseal-|impl-live-|impl-wt-|autopilot-impl-qualify-test-)/;

function realPathOr(p) {
  if (!p) return '';
  try { return fs.realpathSync(p); } catch { return path.resolve(String(p)); }
}

function isRegularFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

function pathOverlap(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  return a.startsWith(`${b}${path.sep}`) || b.startsWith(`${a}${path.sep}`);
}

function systemTmpRoot() {
  return Reflect.apply(os.tmpdir, os, []);
}

function discoverOtherExamDirs(env = process.env, currentDirs = []) {
  const bases = new Set([path.join(path.sep, 'tmp'), systemTmpRoot()]);
  if (env.TMPDIR) bases.add(env.TMPDIR);
  if (env.OPENCODE_SEAL_TMP_ROOT) bases.add(env.OPENCODE_SEAL_TMP_ROOT);
  const current = currentDirs.filter(Boolean).map(realPathOr);
  const out = new Set();
  for (const base of bases) {
    let entries;
    try { entries = fs.readdirSync(base, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (!ent.isDirectory() || !EXAM_TMP_PREFIX.test(ent.name)) continue;
      const p = realPathOr(path.join(base, ent.name));
      if (current.some((c) => pathOverlap(c, p))) continue;
      out.add(p);
    }
  }
  return [...out];
}

function sensitiveMountPaths({
  env = process.env, stateDirs = [], otherExamDirs = [], currentExamDirs = [],
  scanOtherExams = true, extraSensitive = [],
} = {}) {
  const out = new Set();
  const homes = new Set();
  if (env.HOME) homes.add(realPathOr(env.HOME));
  try { homes.add(realPathOr(os.homedir())); } catch { /* none */ }
  try { homes.add(realPathOr(os.userInfo().homedir)); } catch { /* none */ }
  for (const home of homes) {
    if (!home) continue;
    for (const rel of KNOWN_HOME_PRIVATE) out.add(path.join(home, rel));
  }
  for (const name of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'CLAUDE_CONFIG_DIR', 'AUTOPILOT_ENDPOINTS_ENV']) {
    if (env[name]) out.add(realPathOr(env[name]));
  }
  for (const d of stateDirs) if (d) out.add(realPathOr(d));
  for (const d of otherExamDirs) if (d) out.add(realPathOr(d));
  for (const d of extraSensitive) if (d) out.add(realPathOr(d));
  if (scanOtherExams) {
    for (const d of discoverOtherExamDirs(env, currentExamDirs)) out.add(d);
  }
  return [...out];
}

function assertMountSourceAllowed(src, opts = {}) {
  if (!src) throw new Error('exam sandbox unavailable: empty mount source');
  const real = realPathOr(src);
  if (!real || real === '/') {
    throw new Error(`exam sandbox unavailable: refusing mount source ${src}`);
  }
  const protectedPaths = opts.protectedPaths || sensitiveMountPaths(opts);
  for (const sensitive of protectedPaths) {
    if (!sensitive) continue;
    const insideProtected = real.startsWith(`${sensitive}${path.sep}`);
    const containsProtected = sensitive.startsWith(`${real}${path.sep}`);
    if (real === sensitive) {
      throw new Error(`exam sandbox unavailable: mount source ${real} is inside a protected location (${sensitive})`);
    }
    if (insideProtected) {
      if (opts.executable && isRegularFile(real)) continue;
      throw new Error(`exam sandbox unavailable: mount source ${real} is inside a protected location (${sensitive})`);
    }
    if (containsProtected) {
      throw new Error(`exam sandbox unavailable: mount source ${real} contains protected location (${sensitive})`);
    }
  }
  return real;
}

function baseMountCovers(src) {
  const real = realPathOr(src);
  for (const base of BASE_MOUNT_SOURCES) {
    const rb = realPathOr(base);
    if (real === rb || real.startsWith(`${rb}${path.sep}`)) return true;
  }
  return false;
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

function nodeRuntimeMounts(opts = {}) {
  const env = opts.env || process.env;
  const protectedPaths = opts.protectedPaths || sensitiveMountPaths({ ...opts, env });
  const nodeReal = resolveExecutable('node', env);
  if (!nodeReal) throw new Error('exam sandbox unavailable: node executable not found');
  assertMountSourceAllowed(nodeReal, { ...opts, env, protectedPaths, executable: true });
  const mounts = [{ flag: '--ro-bind', src: nodeReal, dest: '/opt/node/bin/node' }];
  const dirs = new Set();
  for (const lib of dynamicLibraries(nodeReal, env)) {
    if (baseMountCovers(lib)) continue;
    assertMountSourceAllowed(lib, { ...opts, env, protectedPaths, executable: false });
    const parent = path.dirname(lib);
    if (!baseMountCovers(parent) && parent !== '/') dirs.add(parent);
    mounts.push({ flag: '--ro-bind', src: lib, dest: lib });
  }
  if (opts.includeNodeModules) {
    const moduleDir = path.join(path.dirname(path.dirname(nodeReal)), 'lib', 'node_modules');
    if (fs.existsSync(moduleDir)) {
      const realModule = assertMountSourceAllowed(moduleDir, { ...opts, env, protectedPaths, executable: false });
      dirs.add('/opt/node/lib');
      mounts.push({ flag: '--ro-bind', src: realModule, dest: '/opt/node/lib/node_modules' });
    }
  }
  return { nodeReal, protectedPaths, mounts, dirs: [...dirs] };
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
  const probe = spawnSync(bwrapPath, [
    '--die-with-parent', '--unshare-net', '--unshare-pid',
    ...baseMountArgs(),
    '--clearenv', '--setenv', 'PATH', '/usr/bin:/bin', '--', 'true',
  ], { encoding: 'utf8', timeout: 10_000 });
  if (probe.error || probe.status !== 0) {
    throw new Error(`exam sandbox unavailable: bwrap isolation probe failed: ${
      probe.error ? probe.error.message : String(probe.stderr || '').trim()
    }`);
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

function buildSealedBwrapArgs({
  bwrapPath, nodeRuntime, engineReal, engineName, homeDir, workDir, socketDir,
  extraMounts = [], env = {}, cwd, enginePath, engineArgs = [], versionProbe = false,
  ...mountOpts
}) {
  const runtime = nodeRuntime || nodeRuntimeMounts(mountOpts);
  const protectedPaths = mountOpts.protectedPaths || runtime.protectedPaths || sensitiveMountPaths(mountOpts);
  const policy = { ...mountOpts, protectedPaths };
  for (const base of BASE_MOUNT_SOURCES) {
    let exists = false;
    try { exists = fs.existsSync(base); } catch { exists = false; }
    if (exists) assertMountSourceAllowed(base, policy);
  }
  assertMountSourceAllowed(engineReal, { ...policy, executable: true });
  assertMountSourceAllowed(PROXY_JS, policy);
  if (homeDir) assertMountSourceAllowed(homeDir, policy);
  if (workDir) assertMountSourceAllowed(workDir, policy);
  if (socketDir) assertMountSourceAllowed(socketDir, policy);
  const args = [
    bwrapPath,
    '--die-with-parent', '--new-session', '--unshare-pid', '--unshare-ipc',
    '--unshare-uts', '--unshare-net',
    ...baseMountArgs(),
    ...nodeRuntimeArgs(runtime),
    '--dir', '/opt/exam-bin', '--dir', '/opt/bridge',
    '--ro-bind', engineReal, `/opt/exam-bin/${engineName}`,
    '--ro-bind', PROXY_JS, '/opt/bridge/exam-key-proxy.js',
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

function probeVersionInSandbox({ bwrapPath, nodeRuntime, engineReal, engineName, baseDir, mountOpts = {} }) {
  const workDir = path.join(baseDir, 'probe-work');
  fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
  const args = buildSealedBwrapArgs({
    bwrapPath,
    nodeRuntime,
    ...mountOpts,
    engineReal,
    engineName,
    homeDir: '',
    workDir: '',
    socketDir: '',
    env: {
      PATH: `/opt/exam-bin:/opt/node/bin:/opt/node:/usr/local/bin:/usr/bin:/bin`,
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
    stateDirs: [],
    otherExamDirs: [],
    currentExamDirs: [],
    extraSensitive: [],
    scanOtherExams: true,
    includeNodeModules: false,
  };
  const sources = [];
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--src') sources.push({ src: argv[++i], executable: false });
    else if (arg === '--src-exec') sources.push({ src: argv[++i], executable: true });
    else if (arg === '--state-dir') opts.stateDirs.push(argv[++i]);
    else if (arg === '--other-exam-dir') opts.otherExamDirs.push(argv[++i]);
    else if (arg === '--current-exam') opts.currentExamDirs.push(argv[++i]);
    else if (arg === '--extra-sensitive') opts.extraSensitive.push(argv[++i]);
    else if (arg === '--no-scan-exams') opts.scanOtherExams = false;
    else if (arg === '--include-node-modules') opts.includeNodeModules = true;
    else {
      process.stderr.write(`exam-sandbox: unknown arg ${arg}\n`);
      process.exit(2);
    }
  }
  try {
    if (command === 'mount-ok') {
      const protectedPaths = sensitiveMountPaths(opts);
      for (const item of sources) {
        assertMountSourceAllowed(item.src, {
          ...opts, protectedPaths, executable: item.executable,
        });
      }
      process.exit(0);
    }
    if (command === 'node-runtime-args') {
      const runtime = nodeRuntimeMounts(opts);
      const args = nodeRuntimeArgs(runtime);
      fs.writeSync(1, args.length ? `${args.join('\0')}\0` : '');
      process.exit(0);
    }
    process.stderr.write('usage: exam-sandbox.js mount-ok|node-runtime-args|opencode-model-ok ...\n');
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
  baseMountArgs,
  sensitiveMountPaths,
  assertMountSourceAllowed,
  discoverOtherExamDirs,
  nodeRuntimeMounts,
  nodeRuntimeArgs,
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
