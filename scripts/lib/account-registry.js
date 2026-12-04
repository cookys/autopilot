#!/usr/bin/env node
'use strict';
// G37 P1: account registry + token store validation (plan section 5.1, 5.5, 2.5).
// Library plus a thin CLI: `list`, `check`. This file NEVER creates a token file; only the
// operator does. `check` reads a token only to measure its shape and never prints it.
//
// Exit codes: 0 ok or not configured, 2 invalid (one line reason on stderr).
// Only ENOENT on the registry path means "not configured"; every other probe error is invalid.

const fs = require('fs');
const os = require('os');
const path = require('path');

const ALIAS_RE = /^[a-z0-9-]{1,24}$/;
const RESERVED_RE = /^(acct|codex)-[0-9a-f]{8}$/;
const SCHEMA = 'autopilot.accounts/1';
const ROW_KEYS = ['alias', 'enabled', 'priority'];
const TOP_KEYS = ['schema', 'accounts'];

class RegistryError extends Error {
  constructor(reason, alias, detail) {
    super(`${alias ? alias + ': ' : ''}${reason}${detail ? ' (' + detail + ')' : ''}`);
    this.reason = reason;
    this.alias = alias || null;
  }
}

function realHomeDir(opts) {
  return (opts && opts.realHome) || os.userInfo().homedir;
}

function accountsDir(opts) {
  const o = opts || {};
  const env = o.env || process.env;
  if (o.accountsDir) return o.accountsDir;
  if (env.AUTOPILOT_ACCOUNTS_DIR) return env.AUTOPILOT_ACCOUNTS_DIR;
  return path.join(realHomeDir(o), '.config', 'autopilot', 'accounts');
}

function uidOf(o) {
  if (o.uid !== undefined) return o.uid;
  return typeof process.getuid === 'function' ? process.getuid() : undefined;
}

// Unvalidated strings are never echoed (an operator may paste a token into an alias or key), and no
// fingerprint of them is given either (short hashes of short secrets can be brute-forced): diagnostics
// carry only a code and a position.

function aliasProblem(alias) {
  if (typeof alias !== 'string' || !ALIAS_RE.test(alias)) return 'alias_invalid';
  // Sentinel exception: audit uses `-` for "no alias yet", so an alias made only of dashes is
  // reserved. The grammar itself is unchanged.
  if (/^-+$/.test(alias)) return 'alias_reserved';
  if (RESERVED_RE.test(alias)) return 'alias_reserved';
  return null;
}

function inside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

// Open without following links, then fstat and read from the SAME fd (no lstat-then-reopen gap).
// `what` is 'registry' or 'token'; missing -> <what>_missing; a link -> <what>_is_symlink.
function readChecked(file, o, uid, what, maxSize, needNonEmpty, alias) {
  if (typeof o.beforeOpen === 'function') o.beforeOpen(file, what);
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (e) {
    const c = e && e.code;
    if (c === 'ENOENT') throw new RegistryError(what + '_missing', alias);
    if (c === 'ELOOP') throw new RegistryError(what + '_is_symlink', alias);
    throw new RegistryError(what + '_probe_error', alias, c || 'unknown');
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new RegistryError(what + '_not_regular_file', alias);
    if (uid !== undefined && st.uid !== uid) throw new RegistryError(what + '_foreign_owner', alias);
    if ((st.mode & 0o077) !== 0) throw new RegistryError(what + '_mode_too_open', alias);
    if (st.size > maxSize || (needNonEmpty && st.size < 1)) throw new RegistryError(what + '_size_out_of_range', alias);
    if (typeof o.afterFstat === 'function') o.afterFstat(file, what);
    // Read at most maxSize + 1 bytes from this fd: a file grown after the fstat cannot exceed the cap.
    const buf = Buffer.alloc(maxSize + 1);
    let got = 0;
    while (got < buf.length) {
      const n = fs.readSync(fd, buf, got, buf.length - got, null);
      if (n === 0) break;
      got += n;
    }
    if (got > maxSize) throw new RegistryError(what + '_size_out_of_range', alias);
    return buf.toString('utf8', 0, got);
  } finally {
    fs.closeSync(fd);
  }
}

// Only ENOENT means absent; any other probe failure is a credentials_probe_error.
function exists(p, alias) {
  try { fs.lstatSync(p); return true; } catch (e) {
    if (e && e.code === 'ENOENT') return false;
    throw new RegistryError('credentials_probe_error', alias, e && e.code ? e.code : 'unknown');
  }
}

// Structural validation of registry text (shared by loadRegistry, set-default and restore). Returns {doc, accounts}.
function parseRegistryText(text) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (e) {
    throw new RegistryError('registry_not_json');
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new RegistryError('registry_not_object');
  for (const k of Object.keys(doc)) {
    if (!TOP_KEYS.includes(k)) throw new RegistryError('registry_unknown_key', null, 'top-level key rejected');
  }
  if (doc.schema !== SCHEMA) throw new RegistryError('registry_schema_unsupported');
  if (!Array.isArray(doc.accounts)) throw new RegistryError('registry_accounts_not_array');
  const seen = new Set();
  const accounts = [];
  for (const [idx, row] of doc.accounts.entries()) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new RegistryError('registry_row_not_object');
    const alias = row.alias;
    for (const k of Object.keys(row)) {
      if (!ROW_KEYS.includes(k)) throw new RegistryError('registry_unknown_key', null, `row ${idx} key rejected`);
    }
    const p = aliasProblem(alias);
    if (p) throw new RegistryError(p, null, `row ${idx} alias rejected`);
    if (seen.has(alias)) throw new RegistryError('alias_duplicate', alias);
    seen.add(alias);
    if (typeof row.enabled !== 'boolean') throw new RegistryError('enabled_not_boolean', alias);
    if (row.priority !== undefined && !(Number.isFinite(row.priority))) {
      throw new RegistryError('priority_not_number', alias);
    }
    accounts.push({ alias, enabled: row.enabled, priority: row.priority === undefined ? 100 : row.priority });
  }
  return { doc, accounts };
}

// The accounts dir itself: a real directory (not a link), no group/other access.
function checkAccountsDir(dir) {
  let dst;
  try {
    dst = fs.lstatSync(dir);
  } catch (e) {
    throw new RegistryError('registry_probe_error', null, e && e.code ? e.code : 'unknown');
  }
  if (dst.isSymbolicLink() || !dst.isDirectory()) throw new RegistryError('accounts_dir_not_directory');
  if ((dst.mode & 0o077) !== 0) throw new RegistryError('accounts_dir_mode_too_open');
}

// ONE read of registry.json plus the accounts-dir check. Returns {configured:false,...} on ENOENT only, else
// {configured:true, dir, file, text}. Callers that must act on a consistent snapshot parse this text and never re-read.
function readRegistryText(opts) {
  const o = opts || {};
  const dir = accountsDir(o);
  const file = path.join(dir, 'registry.json');
  let text;
  try {
    text = readChecked(file, o, uidOf(o), 'registry', 1 << 20, false);
  } catch (e) {
    if (e instanceof RegistryError && e.reason === 'registry_missing') return { configured: false, dir, file };
    throw e;
  }
  checkAccountsDir(dir);
  return { configured: true, dir, file, text };
}

// Load and structurally validate registry.json. Returns {configured:false} on ENOENT only.
function loadRegistry(opts) {
  const r = readRegistryText(opts);
  if (!r.configured) return { configured: false, dir: r.dir, file: r.file, accounts: [] };
  return { configured: true, dir: r.dir, file: r.file, accounts: parseRegistryText(r.text).accounts };
}

// --- org identity (alias = account + org) -----------------------------------------------------------------
// Per-alias org metadata lives in <accounts-dir>/<alias>/token-meta.json (schema autopilot.token-meta/1, 0600),
// never in registry.json (strict row keys). The e-mail of a login is never recorded anywhere.
const TOKEN_META_SCHEMA = 'autopilot.token-meta/1';
const ORG_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

// Printable label for an org: 1-64 chars, no control characters, nothing the personal-data patterns recognise
// (an e-mail, a credential shape, a private path), and never an '@'-address. Returns a reason code or null.
function orgLabelProblem(label) {
  if (typeof label !== 'string' || label.length < 1 || label.length > 64) return 'org_label_length';
  if (label !== label.trim()) return 'org_label_untrimmed';
  if (/[\p{C}\u2028\u2029]/u.test(label)) return 'org_label_control_chars';
  if (label.includes('@')) return 'org_label_email_shaped';
  if (label.includes('"')) return 'org_label_quote'; // status prints org="<label>"; a quote would make key=value ambiguous
  if (require('./personal-data-patterns').findAll(label).length > 0) return 'org_label_personal_data';
  return null;
}
const ACCOUNT_KEY_RE = /^acct-[0-9a-f]{8}$/;
function orgIdProblem(id) { return typeof id === 'string' && ORG_ID_RE.test(id) ? null : 'org_id_invalid'; }

function tokenMetaPath(dir, alias) { return path.join(dir, alias, 'token-meta.json'); }

// Tolerant read: any problem (absent, link, loose mode, not JSON) is "no metadata" (null), never a throw.
function readTokenMeta(dir, alias, opts) {
  if (aliasProblem(alias)) return null;
  const o = opts || {};
  try {
    const doc = JSON.parse(readChecked(tokenMetaPath(dir, alias), o, uidOf(o), 'meta', 4096, true, alias));
    return doc && typeof doc === 'object' && !Array.isArray(doc) ? doc : null;
  } catch (e) { return null; }
}

// Strict read for the write path: absent = {} (a new file); anything unreadable (loose mode, over 4096 bytes, bad
// JSON, not an object, foreign owner) is meta_unreadable, so a write never replaces fields it could not read
// (G40's issued_at lives in the same file).
function readMetaStrict(dir, alias, o) {
  const file = tokenMetaPath(dir, alias);
  let text;
  try {
    text = readChecked(file, o, uidOf(o), 'meta', 4096, true, alias);
  } catch (e) {
    if (e instanceof RegistryError && e.reason === 'meta_missing') return {};
    throw new RegistryError('meta_unreadable', alias, e instanceof RegistryError ? e.reason : 'error');
  }
  let doc;
  try { doc = JSON.parse(text); } catch (e) { throw new RegistryError('meta_unreadable', alias, 'not_json'); }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new RegistryError('meta_unreadable', alias, 'not_object');
  return doc;
}

// Merge `patch` into the alias's token-meta (other keys, e.g. issued_at, are kept). 0600; the temp file is created
// exclusively ('wx', unpredictable name) and renamed over the target, so a pre-placed link is never followed.
// org_id is stored lower-case.
function writeTokenMeta(dir, alias, patch, opts) {
  const p = aliasProblem(alias);
  if (p) throw new RegistryError(p, null, 'token-meta alias rejected');
  const o = opts || {};
  const file = tokenMetaPath(dir, alias);
  try {
    if (fs.lstatSync(file).isSymbolicLink()) throw new RegistryError('meta_is_symlink', alias);
  } catch (e) { if (e instanceof RegistryError) throw e; if (!(e && e.code === 'ENOENT')) throw new RegistryError('meta_probe_error', alias); }
  const prev = readMetaStrict(dir, alias, o);
  const add = Object.assign({}, patch);
  if (typeof add.org_id === 'string') add.org_id = add.org_id.toLowerCase();
  const doc = Object.assign({}, prev, add, { schema: TOKEN_META_SCHEMA, alias });
  const tmp = `${file}.tmp-${process.pid}-${require('crypto').randomBytes(8).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(doc) + '\n', { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) { /* never created, or already renamed */ }
    throw new RegistryError('meta_write_failed', alias, e && e.code ? e.code : 'error');
  }
  return doc;
}

// First OTHER alias (sorted) whose token-meta satisfies match(meta). Scans every alias directory under the accounts dir.
function findHolder(dir, exceptAlias, match) {
  let names;
  try { names = fs.readdirSync(dir); } catch (e) { return null; }
  for (const name of names.sort()) {
    if (name === exceptAlias || aliasProblem(name)) continue;
    let st;
    try { st = fs.lstatSync(path.join(dir, name)); } catch (e) { continue; }
    if (!st.isDirectory() || st.isSymbolicLink()) continue;
    const m = readTokenMeta(dir, name);
    if (m && match(m)) return name;
  }
  return null;
}

// Which OTHER alias already holds this org_id?
function findOrgOwner(dir, orgId, exceptAlias) {
  const want = String(orgId).toLowerCase();
  return findHolder(dir, exceptAlias, (m) => typeof m.org_id === 'string' && m.org_id.toLowerCase() === want);
}

// Which OTHER alias already holds this account_key (org + member)?
function findKeyHolder(dir, accountKey, exceptAlias) {
  if (typeof accountKey !== 'string' || !ACCOUNT_KEY_RE.test(accountKey)) return null;
  return findHolder(dir, exceptAlias, (m) => m.account_key === accountKey);
}

function realpathOrNull(p) {
  try { return fs.realpathSync(p); } catch (e) { return null; }
}

// Isolation + token checks for one enabled alias. Throws RegistryError.
function checkAlias(reg, alias, opts) {
  const o = opts || {};
  const uid = uidOf(o);
  const env = o.env || process.env;
  const home = realHomeDir(o);
  const dirReal = realpathOrNull(reg.dir);
  const aliasDir = path.join(reg.dir, alias);
  const realClaude = realpathOrNull(path.join(home, '.claude')) || path.join(home, '.claude');
  const realHomeReal = realpathOrNull(home) || home;
  const callerCfg = env.CLAUDE_CONFIG_DIR ? (realpathOrNull(env.CLAUDE_CONFIG_DIR) || env.CLAUDE_CONFIG_DIR) : null;

  const escapes = (why) => new RegistryError('path_escapes_isolation', alias, why);

  let ast;
  try { ast = fs.lstatSync(aliasDir); } catch (e) {
    if (e && e.code === 'ENOENT') throw new RegistryError('alias_dir_missing', alias);
    throw new RegistryError('registry_probe_error', alias, e && e.code);
  }
  if (ast.isSymbolicLink() || !ast.isDirectory()) throw escapes('alias dir is a link or not a directory');

  for (const sub of ['', 'claude', 'home']) {
    const p = sub ? path.join(aliasDir, sub) : aliasDir;
    let st = null;
    try { st = fs.lstatSync(p); } catch (e) {
      if (!(e && e.code === 'ENOENT')) throw new RegistryError('registry_probe_error', alias, e && e.code);
    }
    if (!st) {
      if (o.create === false) continue;
      fs.mkdirSync(p, { mode: 0o700 });
      st = fs.lstatSync(p);
    }
    if (st.isSymbolicLink()) throw escapes(`${sub || 'alias dir'} is a link`);
    if (!st.isDirectory()) throw escapes(`${sub || 'alias dir'} is not a directory`);
    const real = realpathOrNull(p);
    if (!real || !dirReal || !inside(real, dirReal)) throw escapes(`${sub || 'alias dir'} outside accounts dir`);
    if (real === realHomeReal) throw escapes(`${sub || 'alias dir'} equals real home`);
    if (inside(real, realClaude)) throw escapes(`${sub || 'alias dir'} inside real .claude`);
    if (callerCfg && real === callerCfg && !inside(callerCfg, dirReal)) {
      throw escapes(`${sub || 'alias dir'} is the caller config dir`);
    }
  }

  const homeDir = path.join(aliasDir, 'home');
  let hl = null;
  try { hl = fs.lstatSync(path.join(homeDir, '.claude')); } catch (e) {
    if (!(e && e.code === 'ENOENT')) throw new RegistryError('credentials_probe_error', alias, e && e.code ? e.code : 'unknown');
  }
  if (hl && hl.isSymbolicLink()) throw escapes('home/.claude is a link');
  if (exists(path.join(homeDir, '.claude', '.credentials.json'), alias)) throw escapes('home holds .claude credentials');

  const cfgDir = path.join(aliasDir, 'claude');
  if (exists(path.join(cfgDir, '.credentials.json'), alias)) throw new RegistryError('config_dir_has_credentials', alias);

  // Token file: shape only, never printed.
  const tokenFile = path.join(aliasDir, 'token');
  let body = readChecked(tokenFile, o, uid, 'token', 4096, true, alias);
  body = body.replace(/\r?\n$/, '');
  if (body.length === 0) throw new RegistryError('token_empty', alias);
  if (/\s/.test(body)) throw new RegistryError('token_whitespace', alias);
  return { alias, tokenFile, configDir: cfgDir, homeDir };
}

// Full check: every enabled alias must pass; any failure throws (the whole run fails).
function checkRegistry(opts) {
  const reg = loadRegistry(opts);
  if (!reg.configured) return { configured: false, enabled: [] };
  const enabled = [];
  for (const row of reg.accounts) {
    if (row.enabled) enabled.push(checkAlias(reg, row.alias, opts));
  }
  return { configured: true, enabled, accounts: reg.accounts, dir: reg.dir };
}

// `--alias X` must point at an enabled registered row; never a path input.
function requireAlias(reg, alias) {
  const p = aliasProblem(alias);
  if (p) throw new RegistryError(p, null, '--alias value rejected');
  const row = (reg.accounts || []).find((r) => r.alias === alias);
  if (!row) throw new RegistryError('alias_not_registered', alias);
  if (!row.enabled) throw new RegistryError('alias_disabled', alias);
  return row;
}

function writeFileAtomic600(dir, file, text) {
  const tmp = path.join(dir, `registry.json.tmp-${process.pid}-${require('crypto').randomBytes(8).toString('hex')}`);
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) { /* never created, or already renamed */ }
    throw new RegistryError('registry_write_failed', null, e && e.code ? e.code : 'error');
  }
}

// Make `alias` the host default (what `run --pin-default` resolves: the enabled row with the lowest priority number,
// ties to the earlier row). Rule: the alias gets priority (lowest priority among the OTHER enabled rows) - 1, so it is
// strictly lowest; nothing else changes. Already strictly lowest -> no write. Disabled rows never count. Refuses
// (nothing written, no backup) for an unregistered or disabled alias, or a registry file whose bytes are not the
// exact form the writers emit, JSON.stringify(doc) + newline (a rewrite could then change more than priorities), or a new priority that is not strictly below every other enabled row (priority_floor); the registry is read once.
// Before writing, registry.json is copied byte-for-byte to registry.json.bak.<ms> (0600, exclusive create).
// Returns {changed, priority, previous, backup}.
function setDefault(alias, opts) {
  const o = opts || {};
  const read = readRegistryText(o); // the only read: target, others and the edited doc all come from this text
  if (!read.configured) throw new RegistryError('registry_not_configured');
  const { dir, file, text } = read;
  const { doc, accounts } = parseRegistryText(text);
  const row = requireAlias({ accounts }, alias);
  if (JSON.stringify(doc) + '\n' !== text) throw new RegistryError('registry_format_noncanonical', null, 'refusing to rewrite');
  const others = accounts.filter((r) => r.enabled && r.alias !== alias).map((r) => r.priority);
  if (others.length === 0 || row.priority < Math.min(...others)) {
    return { changed: false, priority: row.priority, previous: row.priority, backup: null };
  }
  const priority = Math.min(...others) - 1;
  if (!(priority < Math.min(...others))) throw new RegistryError('priority_floor', alias, 'no strictly lower number exists; only one priority may change');
  doc.accounts.find((r) => r.alias === alias).priority = priority;
  // Resolve --pin-default from the text about to be written: it must parse and pick `alias`.
  const newText = JSON.stringify(doc) + '\n';
  const next = parseRegistryText(newText).accounts;
  let best = null;
  for (const r of next) if (r.enabled && (best === null || r.priority < best.priority)) best = r;
  if (best === null || best.alias !== alias) throw new RegistryError('default_not_resolved', alias, 'new registry would not resolve to the alias');
  const backup = path.join(dir, `registry.json.bak.${(o.now ? o.now() : Date.now())}`);
  try {
    fs.writeFileSync(backup, text, { mode: 0o600, flag: 'wx' });
    fs.chmodSync(backup, 0o600);
  } catch (e) {
    throw new RegistryError('backup_write_failed', null, e && e.code ? e.code : 'error');
  }
  writeFileAtomic600(dir, file, newText);
  return { changed: true, priority, previous: row.priority, backup };
}

// Put a backup made by setDefault back, byte for byte. The backup must sit in the accounts dir, be named
// registry.json.bak.<digits>, be 0600 and still validate as a registry.
function restoreRegistry(backup, opts) {
  const o = opts || {};
  const dir = accountsDir(o);
  checkAccountsDir(dir);
  const abs = path.resolve(String(backup));
  if (path.dirname(abs) !== path.resolve(dir) || !/^registry\.json\.bak\.\d+$/.test(path.basename(abs))) {
    throw new RegistryError('backup_path_rejected', null, 'must be registry.json.bak.<n> in the accounts dir');
  }
  const text = readChecked(abs, o, uidOf(o), 'backup', 1 << 20, false);
  parseRegistryText(text);
  writeFileAtomic600(path.resolve(dir), path.join(path.resolve(dir), 'registry.json'), text);
}

function main(argv) {
  const [maj, min] = process.versions.node.split('.').map(Number);
  if (maj < 20 || (maj === 20 && min < 10)) {
    process.stderr.write('account-registry: node >= 20.10 required\n');
    return 2;
  }
  const cmd = argv[0];
  try {
    if (cmd === 'list') {
      const reg = loadRegistry({});
      if (!reg.configured) { process.stdout.write('unconfigured\n'); return 0; }
      for (const r of reg.accounts) process.stdout.write(`${r.alias}\t${r.enabled ? 'enabled' : 'disabled'}\t${r.priority}\n`);
      return 0;
    }
    if (cmd === 'check') {
      const r = checkRegistry({});
      process.stdout.write(r.configured ? 'ok\n' : 'unconfigured\n');
      return 0;
    }
  } catch (e) {
    if (e instanceof RegistryError) {
      process.stderr.write(`account-registry: ${e.message}\n`);
      return 2;
    }
    process.stderr.write(`account-registry: ${e && e.code ? e.code : 'error'}\n`);
    return 2;
  }
  process.stderr.write('usage: account-registry.js list|check\n');
  return 2;
}

module.exports = {
  ALIAS_RE, RESERVED_RE, SCHEMA, RegistryError,
  TOKEN_META_SCHEMA, orgLabelProblem, orgIdProblem, readTokenMeta, writeTokenMeta, findOrgOwner, findKeyHolder, ACCOUNT_KEY_RE,
  accountsDir, aliasProblem, loadRegistry, checkAlias, checkRegistry, requireAlias, setDefault, restoreRegistry,
};

if (require.main === module) process.exitCode = main(process.argv.slice(2));
