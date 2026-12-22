'use strict';
// load-endpoints-env.js — Node twin of scripts/load-endpoints-env.sh.
// Populates the Anthropic-compatible endpoint credential env vars from the by-user BASE file
// plus (opt-in) a per-repo OVERLAY, so the JS reviewer (dispatch-anthropic-review.js) and the
// `autopilot endpoints` CLI honor the same one-credential-home + overlay contract.
//
// Node built-ins ONLY (fs, os, path, child_process) — must run under a dep-minimal sandbox.
//
// SECRET HYGIENE: never returns or logs a token VALUE — `loaded`/entries expose KEY names +
// values only to the in-process caller, never to a log. Same safety gate + allowlist +
// line-parser (never eval) as the shell twin. Keying is delegated to the shell twin's
// `--repo-key` so the bash + JS overlay resolution can never drift.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

// Managed (authoritative) file defaults. Tests inject replacements ONLY through function options
// (managedRoot / managedUid / managedAccount), never through environment variables.
const MANAGED_ROOT_DEFAULT = '/var/lib/hangar/managed';
const MANAGED_UID_DEFAULT = 0;

function managedAccountName() {
  let u;
  try {
    u = typeof os.userInfo === 'function' ? os.userInfo() : null;
  } catch (_err) {
    u = null;
  }
  if (u && typeof u.username === 'string' && u.username) return u.username;
  const err = new Error('cannot determine system account for managed endpoints');
  err.code = 'managed_account_unavailable';
  throw err;
}

function managedEndpointsFile(root, account) {
  const base = String(root || MANAGED_ROOT_DEFAULT).replace(/\/+$/, '');
  return path.join(base, account || managedAccountName(), 'endpoints.env');
}

function lookupFile(file) {
  try {
    return { state: 'present', stat: fs.lstatSync(file) };
  } catch (err) {
    const code = err && err.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { state: 'absent' };
    return { state: 'error', code: code || 'EUNKNOWN' };
  }
}

// Allowlisted credential var NAMES (in sync with the shell twin + resolve-endpoint.sh).
function keyAllowed(key) {
  switch (key) {
    case 'ANTHROPIC_BASE_URL':
    case 'ANTHROPIC_AUTH_TOKEN':
    case 'ANTHROPIC_COMPATIBLE_BASE_URL':
    case 'ANTHROPIC_COMPATIBLE_AUTH_TOKEN':
    case 'MINIMAX_API_KEY':
    case 'AUTOPILOT_MINIMAX_BASE_URL':
      return true;
    default:
      break;
  }
  // _TRANSPORT: the non-secret plaintext-private opt-in read by resolve-endpoint.sh.
  // _MODEL: the non-secret served model id read by lib/local-impl-slot.js.
  return /^AUTOPILOT_ENDPOINT_([A-Za-z0-9_]+)_(URL|TOKEN|TOKEN_FILE|TRANSPORT|MODEL)$/.test(key);
}

function stripOneQuoteLayer(val) {
  if (val.length >= 2) {
    const a = val[0];
    const b = val[val.length - 1];
    if ((a === '"' && b === '"') || (a === "'" && b === "'")) {
      return val.slice(1, -1);
    }
  }
  return val;
}

// repoKey(cwd) -> the per-repo overlay key, or null. Delegates to the shell twin's `--repo-key`
// (single source of truth for keying — bash + JS can never drift). Returns null when not a git
// repo / bash|git unavailable (⇒ overlay simply does not apply).
function repoKey(cwd) {
  try {
    const sh = path.join(__dirname, '..', 'load-endpoints-env.sh');
    const r = spawnSync('bash', [sh, '--repo-key'], {
      cwd: cwd || process.cwd(),
      encoding: 'utf8',
      timeout: 5000,
    });
    if (r.status !== 0 || !r.stdout) return null;
    const key = r.stdout.trim();
    return key || null;
  } catch (_err) {
    return null;
  }
}

// Keys whose value must not override the managed file (URL / MODEL / TRANSPORT). Token keys are
// deliberately NOT protected.
function keyProtected(key) {
  if (key === 'ANTHROPIC_BASE_URL'
      || key === 'ANTHROPIC_COMPATIBLE_BASE_URL'
      || key === 'AUTOPILOT_MINIMAX_BASE_URL') return true;
  return /^AUTOPILOT_ENDPOINT_[A-Za-z0-9_]+_(URL|MODEL|TRANSPORT)$/.test(key);
}

function namedKeyInfo(key) {
  const m = /^AUTOPILOT_ENDPOINT_([A-Za-z0-9_]+)_(TOKEN_FILE|URL|TOKEN|TRANSPORT|MODEL)$/.exec(key);
  if (!m) return null;
  return { name: m[1].toUpperCase(), suffix: m[2] };
}

function namedProtectedSuffix(suffix) {
  return suffix === 'URL' || suffix === 'MODEL' || suffix === 'TRANSPORT';
}

function parseEntriesText(content) {
  const entries = {};
  for (const raw of content.split('\n')) {
    let line = raw.replace(/^\s+/, '');
    if (line === '' || line[0] === '#') continue;
    if (/^export[ \t]+/.test(line)) line = line.replace(/^export[ \t]+/, '');
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq);
    if (!/^[A-Za-z0-9_]+$/.test(key)) continue;
    if (!keyAllowed(key)) continue;
    entries[key] = stripOneQuoteLayer(line.slice(eq + 1));
  }
  return entries;
}

// parseEndpointsFile(file, opts) -> { rejected, reason?, entries } — perms-gate + line-parse ONE
// credential file. `entries` is a plain object of allowlisted KEY -> value (empty when rejected).
// NEVER executes file contents. Mirrors the shell twin's _autopilot_endpoints_load_file gate.
function parseEndpointsFile(file, opts) {
  opts = opts || {};
  const warn = opts.warn || ((m) => process.stderr.write(m + '\n'));
  const entries = {};
  let lst;
  try {
    lst = fs.lstatSync(file);
  } catch (_err) {
    return { rejected: false, reason: 'absent', entries }; // no file ⇒ nothing to parse
  }
  if (lst.isSymbolicLink()) {
    warn(`load-endpoints-env: refusing symlink credential file: ${file}`);
    return { rejected: true, reason: 'symlink', entries };
  }
  if (!lst.isFile()) {
    warn(`load-endpoints-env: not a regular file, skipping: ${file}`);
    return { rejected: true, reason: 'not-regular', entries };
  }
  const hasUid = typeof process.getuid === 'function';
  if (hasUid) {
    if (lst.uid !== process.getuid()) {
      warn(`load-endpoints-env: refusing credential file not owned by you: ${file}`);
      return { rejected: true, reason: 'not-owner', entries };
    }
    const mode = lst.mode & 0o777;
    if (mode & 0o022) {
      warn(`load-endpoints-env: refusing group/other-writable credential file (chmod 600 ${file})`);
      return { rejected: true, reason: 'writable', entries };
    }
    if (mode & 0o044) {
      warn(`load-endpoints-env: WARNING credential file is group/other-readable (chmod 600 ${file} recommended)`);
    }
  } else {
    // Can't verify ownership/perms (e.g. no getuid) ⇒ fail closed, matching the shell twin's
    // "cannot determine permissions, refusing". Credential loading is unix-first by design.
    warn(`load-endpoints-env: refusing credential file (cannot verify permissions on this platform): ${file}`);
    return { rejected: true, reason: 'perms-unverifiable', entries };
  }

  let content;
  try {
    content = fs.readFileSync(file, 'utf8');
  } catch (_err) {
    warn(`load-endpoints-env: cannot read credential file: ${file}`);
    return { rejected: true, reason: 'read-error', entries };
  }
  Object.assign(entries, parseEntriesText(content));
  return { rejected: false, entries };
}

// ---- managed (authoritative) file helpers ------------------------------------------------

function dirWritableByMe(dir) {
  if (typeof process.getuid !== 'function') return true; // fail closed
  let st;
  try { st = fs.statSync(dir); } catch (_err) { return true; }
  if (!st.isDirectory()) return true;
  const uid = process.getuid();
  const mode = st.mode & 0o7777;
  if (st.uid === uid && (mode & 0o200)) return true;
  if (mode & 0o002) return true;
  if (mode & 0o020) {
    const groups = [];
    if (typeof process.getgid === 'function') groups.push(process.getgid());
    if (typeof process.getgroups === 'function') groups.push(...process.getgroups());
    if (groups.includes(st.gid)) return true;
  }
  return false;
}

function checkManagedFile(file, root, expectedUid) {
  let lst;
  try { lst = fs.lstatSync(file); } catch (_err) {
    return { ok: false, reason: 'managed_unverifiable' };
  }
  if (lst.isSymbolicLink()) return { ok: false, reason: 'managed_symlink' };
  if (!lst.isFile()) return { ok: false, reason: 'managed_not_regular' };
  if (typeof process.getuid !== 'function') return { ok: false, reason: 'managed_unverifiable' };
  if (lst.uid !== expectedUid) {
    return { ok: false, reason: 'managed_owner', detail: `owner uid ${lst.uid}, required ${expectedUid}` };
  }
  if ((lst.mode & 0o022) !== 0) return { ok: false, reason: 'managed_writable' };
  try { fs.accessSync(file, fs.constants.R_OK); } catch (_err) {
    return { ok: false, reason: 'managed_read_error' };
  }
  const rootNorm = String(root || MANAGED_ROOT_DEFAULT).replace(/\/+$/, '');
  let dir = path.dirname(file);
  while (true) {
    let st;
    try { st = fs.statSync(dir); } catch (_err) {
      return { ok: false, reason: 'managed_parent_unverifiable' };
    }
    if (!st.isDirectory()) return { ok: false, reason: 'managed_parent_unverifiable' };
    if (dirWritableByMe(dir)) {
      return { ok: false, reason: 'managed_parent_writable', detail: dir };
    }
    if (dir === rootNorm) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return { ok: true };
}

function legacyFileState(file) {
  let lst;
  try { lst = fs.lstatSync(file); } catch (err) {
    const code = err && err.code;
    return (code === 'ENOENT' || code === 'ENOTDIR') ? 'absent' : 'rejected';
  }
  if (lst.isSymbolicLink() || !lst.isFile()) return 'rejected';
  if (typeof process.getuid === 'function') {
    if (lst.uid !== process.getuid()) return 'rejected';
    if ((lst.mode & 0o022) !== 0) return 'rejected';
  } else {
    return 'rejected';
  }
  try { fs.accessSync(file, fs.constants.R_OK); } catch (_err) { return 'rejected'; }
  return 'ok';
}

// Quiet parse of the legacy file ONLY when it passes the legacy gate; used for drift reporting
// against a qualified managed file. Never warns and never touches env.
function legacyEntriesForDrift(file) {
  let lst;
  try { lst = fs.lstatSync(file); } catch (_err) { return null; }
  if (lst.isSymbolicLink() || !lst.isFile()) return null;
  if (typeof process.getuid === 'function') {
    if (lst.uid !== process.getuid()) return null;
    if ((lst.mode & 0o022) !== 0) return null;
  } else {
    return null;
  }
  try { return parseEntriesText(fs.readFileSync(file, 'utf8')); } catch (_err) { return null; }
}

function sha256_8(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex').slice(0, 8);
}

function floorWarnReason(reason, detail, file) {
  const why = detail ? ` (${detail})` : '';
  return `load-endpoints-env: refusing managed endpoints file: ${reason}${why}: ${file}`;
}

// loadEndpointsEnv({ path?, env?, warn?, cwd?, managedRoot?, managedUid?, managedAccount? }) ->
//   { loaded: string[], rejected: bool, reason?, error?, endpointSource, drift: string[] }
// Loads the authoritative managed file when present; otherwise the by-user base plus (opt-in)
// per-repo overlay (existing-env-wins). A missing base is a success no-op. managedRoot /
// managedUid / managedAccount are TEST-ONLY function options (production uses constants).
function loadEndpointsEnv(opts) {
  opts = opts || {};
  const env = opts.env || process.env;
  const warn = opts.warn || ((m) => process.stderr.write(m + '\n'));
  const cwd = opts.cwd || process.cwd();
  const base = opts.path
    || env.AUTOPILOT_ENDPOINTS_ENV
    || path.join(os.homedir(), '.autopilot', 'endpoints.env');

  const loaded = [];
  const fill = (entries) => {
    for (const [k, v] of Object.entries(entries)) {
      if (!env[k]) { env[k] = v; loaded.push(k); }
    }
  };
  const fillSorted = (entries) => {
    for (const k of Object.keys(entries).sort()) {
      if (!env[k]) { env[k] = entries[k]; loaded.push(k); }
    }
  };

  const managedRoot = opts.managedRoot || MANAGED_ROOT_DEFAULT;
  const managedUid = opts.managedUid !== undefined ? Number(opts.managedUid) : MANAGED_UID_DEFAULT;
  let managedFile;
  try {
    const managedAccount = opts.managedAccount || managedAccountName();
    managedFile = managedEndpointsFile(managedRoot, managedAccount);
  } catch (err) {
    warn('load-endpoints-env: refusing managed endpoints file (cannot determine account)');
    return {
      loaded, rejected: true, reason: 'managed_account_unavailable', error: 'managed_endpoints_refused',
      endpointSource: 'managed', drift: [], legacyOnly: [], legacy_only: [],
    };
  }
  const managedLookup = lookupFile(managedFile);
  if (managedLookup.state === 'error') {
    warn(`load-endpoints-env: refusing managed endpoints file (lookup error: ${managedLookup.code}): ${managedFile}`);
    return {
      loaded, rejected: true, reason: 'managed_lookup_error', error: 'managed_endpoints_refused',
      endpointSource: 'managed', drift: [], legacyOnly: [], legacy_only: [],
    };
  }

  if (managedLookup.state === 'present') {
    const gate = checkManagedFile(managedFile, managedRoot, managedUid);
    if (!gate.ok) {
      warn(floorWarnReason(gate.reason, gate.detail, managedFile));
      return {
        loaded, rejected: true, reason: gate.reason, error: 'managed_endpoints_refused',
        endpointSource: 'managed', drift: [], legacyOnly: [], legacy_only: [],
      };
    }
    let managed;
    try {
      managed = parseEntriesText(fs.readFileSync(managedFile, 'utf8'));
    } catch (_err) {
      warn(floorWarnReason('managed_read_error', '', managedFile));
      return {
        loaded, rejected: true, reason: 'managed_read_error', error: 'managed_endpoints_refused',
        endpointSource: 'managed', drift: [], legacyOnly: [], legacy_only: [],
      };
    }
    const legacyState = legacyFileState(base);
    const legacy = legacyEntriesForDrift(base) || {};
    const overlaydir = path.join(path.dirname(base), 'endpoints.d');
    let overlayEntries = {};
    let overlayDirExists = false;
    try { overlayDirExists = fs.statSync(overlaydir).isDirectory(); } catch (_e) { overlayDirExists = false; }
    if (overlayDirExists && legacyState !== 'rejected') {
      const key = repoKey(cwd);
      if (key) {
        const overlayfile = path.join(overlaydir, `${key}.env`);
        const ov = parseEndpointsFile(overlayfile, { warn });
        if (!ov.rejected) overlayEntries = ov.entries;
      }
    }

    const managedNames = new Set();
    for (const k of Object.keys(managed)) {
      const ni = namedKeyInfo(k);
      if (ni) managedNames.add(ni.name);
    }
    const legacyNames = new Set();
    for (const k of [...Object.keys(legacy), ...Object.keys(overlayEntries)]) {
      const ni = namedKeyInfo(k);
      if (ni && !managedNames.has(ni.name)) legacyNames.add(ni.name.toLowerCase());
    }
    const legacyOnly = [...legacyNames].sort();

    const driftSet = new Set();
    for (const k of Object.keys(managed)) {
      if (Object.prototype.hasOwnProperty.call(legacy, k) && managed[k] !== legacy[k]) driftSet.add(k);
    }
    for (const k of Object.keys(legacy)) {
      const ni = namedKeyInfo(k);
      if (ni && managedNames.has(ni.name)
          && !Object.prototype.hasOwnProperty.call(managed, k)
          && keyProtected(k)) driftSet.add(k);
    }
    const drift = [...driftSet].sort();
    for (const k of drift) {
      if (Object.prototype.hasOwnProperty.call(managed, k) && Object.prototype.hasOwnProperty.call(legacy, k)) {
        warn(`load-endpoints-env: DRIFT ${k} managed=${sha256_8(managed[k])} legacy=${sha256_8(legacy[k])}`);
      } else {
        warn(`load-endpoints-env: DRIFT ${k} managed=absent legacy=${sha256_8(legacy[k])}`);
      }
    }

    const refused = [];
    for (const k of Object.keys(env)) {
      if (!keyAllowed(k) || !keyProtected(k)) continue;
      const cur = env[k];
      if (!cur) continue;
      const ni = namedKeyInfo(k);
      if (ni) {
        if (managedNames.has(ni.name)
            && cur !== (Object.prototype.hasOwnProperty.call(managed, k) ? managed[k] : '')) refused.push(k);
      } else if (Object.prototype.hasOwnProperty.call(managed, k) && cur !== managed[k]) {
        refused.push(k);
      }
    }
    for (const k of Object.keys(overlayEntries)) {
      if (!keyProtected(k)) continue;
      const ni = namedKeyInfo(k);
      if (ni) {
        if (managedNames.has(ni.name)
            && overlayEntries[k] !== (Object.prototype.hasOwnProperty.call(managed, k) ? managed[k] : '')) refused.push(k);
      } else if (Object.prototype.hasOwnProperty.call(managed, k) && overlayEntries[k] !== managed[k]) {
        refused.push(k);
      }
    }

    if (refused.length) {
      const keys = [...new Set(refused)].sort();
      warn(`load-endpoints-env: endpoint_override_refused: ${keys.join(' ')}`);
      return {
        loaded, rejected: true, reason: 'endpoint_override_refused', error: 'endpoint_override_refused',
        endpointSource: 'managed', drift, legacyOnly, legacy_only: legacyOnly,
      };
    }

    const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
    const allKeys = new Set([...Object.keys(managed), ...Object.keys(overlayEntries), ...Object.keys(legacy)]);
    for (const k of [...allKeys].sort()) {
      let val;
      let have = false;
      if (has(managed, k)) {
        val = managed[k]; have = true;
      } else {
        const ni = namedKeyInfo(k);
        if (ni && managedNames.has(ni.name) && namedProtectedSuffix(ni.suffix)) continue;
        const ovHas = has(overlayEntries, k);
        const lHas = has(legacy, k);
        if (ovHas && overlayEntries[k] !== '') { val = overlayEntries[k]; have = true; }
        else if (lHas && legacy[k] !== '') { val = legacy[k]; have = true; }
        else if (ovHas) { val = overlayEntries[k]; have = true; }
        else if (lHas) { val = legacy[k]; have = true; }
      }
      if (!have) continue;
      if (!env[k]) { env[k] = val; loaded.push(k); }
    }
    return { loaded, rejected: false, endpointSource: 'managed', drift, legacyOnly, legacy_only: legacyOnly };
  }

  // --- No managed file (transition period): legacy behavior unchanged. ---

  // Gate + parse the BASE FIRST. A present-but-rejected base fails closed — load NOTHING (not
  // even a valid overlay), so `rejected:true` guarantees no secret entered `env` (panel finding).
  const b = parseEndpointsFile(base, { warn });
  if (b.rejected) {
    return { loaded, rejected: true, reason: b.reason, endpointSource: 'legacy', drift: [], legacyOnly: [], legacy_only: [] };
  }

  // Opt-in per-repo overlay — only if the endpoints.d/ dir exists (else a pure no-op). Loaded
  // BEFORE the base values so the overlay wins.
  const overlaydir = path.join(path.dirname(base), 'endpoints.d');
  let overlayDirExists = false;
  try { overlayDirExists = fs.statSync(overlaydir).isDirectory(); } catch (_e) { overlayDirExists = false; }
  if (overlayDirExists) {
    const key = repoKey(cwd);
    if (key) {
      const overlayfile = path.join(overlaydir, `${key}.env`);
      const ov = parseEndpointsFile(overlayfile, { warn }); // best-effort; warns on rejection
      fill(ov.entries);
    }
  }

  // Base values (already gated above).
  fill(b.entries);
  return { loaded, rejected: false, endpointSource: 'legacy', drift: [], legacyOnly: [], legacy_only: [] };
}

// Return the file token only to the caller; never print the value here.
function resolveTokenFromFile(name, env = process.env) {
  const key = `AUTOPILOT_ENDPOINT_${name.toUpperCase()}_TOKEN`;
  if (env[key] || !env[`${key}_FILE`]) return { error: 'missing' };
  let fd;
  try {
    fd = fs.openSync(env[`${key}_FILE`], fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { error: 'unreadable' };
    if (stat.mode & 0o7177) return { error: 'perm' };
    const token = fs.readFileSync(fd, 'utf8').replace(/[\r\n]+$/, '');
    return token || { error: 'missing' };
  } catch (_err) {
    return { error: 'unreadable' };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// inspectManaged(opts) — read the managed file metadata for override checks. opts supports
// managedRoot / managedUid / managedAccount test injection.
function inspectManaged(opts) {
  opts = opts || {};
  const root = opts.managedRoot || MANAGED_ROOT_DEFAULT;
  const uid = opts.managedUid !== undefined ? Number(opts.managedUid) : MANAGED_UID_DEFAULT;
  let file;
  try {
    const account = opts.managedAccount || managedAccountName();
    file = managedEndpointsFile(root, account);
  } catch (_err) {
    return { present: true, qualified: false, reason: 'managed_account_unavailable', error: 'managed_endpoints_refused', entries: {} };
  }
  const lookup = lookupFile(file);
  if (lookup.state === 'absent') return { present: false, qualified: false, entries: {} };
  if (lookup.state === 'error') {
    return { present: true, qualified: false, reason: 'managed_lookup_error', error: 'managed_endpoints_refused', entries: {} };
  }
  const gate = checkManagedFile(file, root, uid);
  if (!gate.ok) return { present: true, qualified: false, reason: gate.reason, error: 'managed_endpoints_refused', entries: {} };
  try {
    return { present: true, qualified: true, entries: parseEntriesText(fs.readFileSync(file, 'utf8')) };
  } catch (_err) {
    return { present: true, qualified: false, reason: 'managed_read_error', error: 'managed_endpoints_refused', entries: {} };
  }
}

// checkEndpointOverrides({ baseUrl?, model?, transport?, endpoint? }, opts) -> { rejected, reason?,
// error?, keys? } — refuses command-line/service overrides (e.g. --base-url / --model) that
// differ from a qualified managed file. No managed file ⇒ no-op (legacy behavior).
function checkEndpointOverrides(spec, opts) {
  spec = spec || {};
  const info = inspectManaged(opts);
  if (!info.present) return { rejected: false, keys: [] };
  if (!info.qualified) {
    return {
      rejected: true, reason: info.reason || 'managed_unqualified',
      error: 'managed_endpoints_refused', keys: [],
    };
  }
  const entries = info.entries;
  const norm = (u) => String(u || '').replace(/\/+$/, '');
  const hasOwn = (k) => Object.prototype.hasOwnProperty.call(entries, k);
  const ep = String(spec.endpoint || '').toUpperCase();
  const epValid = Boolean(ep && /^[A-Z0-9_]+$/.test(ep));
  const managedNames = new Set();
  for (const k of Object.keys(entries)) {
    const ni = namedKeyInfo(k);
    if (ni) managedNames.add(ni.name);
  }
  const refused = [];

  if (typeof spec.baseUrl === 'string' && spec.baseUrl) {
    const candidate = norm(spec.baseUrl);
    if (epValid) {
      const urlKey = `AUTOPILOT_ENDPOINT_${ep}_URL`;
      if (hasOwn(urlKey)) {
        if (norm(entries[urlKey]) !== candidate) refused.push(urlKey);
      } else if (managedNames.has(ep)) {
        refused.push(urlKey);
      }
    } else if (!ep) {
      const nonNamedUrlKeys = ['ANTHROPIC_BASE_URL', 'ANTHROPIC_COMPATIBLE_BASE_URL', 'AUTOPILOT_MINIMAX_BASE_URL']
        .filter((k) => hasOwn(k));
      if (nonNamedUrlKeys.length && !nonNamedUrlKeys.some((k) => norm(entries[k]) === candidate)) {
        refused.push(nonNamedUrlKeys[0]);
      }
    }
  }

  if (typeof spec.model === 'string' && spec.model && epValid) {
    const mk = `AUTOPILOT_ENDPOINT_${ep}_MODEL`;
    if (hasOwn(mk)) {
      if (entries[mk] !== spec.model) refused.push(mk);
    } else if (managedNames.has(ep)) {
      refused.push(mk);
    }
  }

  if (typeof spec.transport === 'string' && spec.transport && epValid) {
    const tk = `AUTOPILOT_ENDPOINT_${ep}_TRANSPORT`;
    if (hasOwn(tk)) {
      if (entries[tk] !== spec.transport) refused.push(tk);
    } else if (managedNames.has(ep)) {
      refused.push(tk);
    }
  }

  if (refused.length) {
    return {
      rejected: true, reason: 'endpoint_override_refused', error: 'endpoint_override_refused',
      keys: [...new Set(refused)].sort(),
    };
  }
  return { rejected: false, keys: [] };
}

module.exports = {
  loadEndpointsEnv, keyAllowed, keyProtected, parseEndpointsFile, repoKey,
  resolveTokenFromFile, inspectManaged, checkEndpointOverrides,
  managedEndpointsFile, MANAGED_ROOT_DEFAULT, MANAGED_UID_DEFAULT,
};
