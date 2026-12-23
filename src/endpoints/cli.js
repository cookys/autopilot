'use strict';
// src/endpoints/cli.js — `autopilot endpoints` control surface. Agent-legible + human-friendly
// view/setup for the endpoint-credential system (base ~/.autopilot/endpoints.env + opt-in
// per-repo overlay ~/.autopilot/endpoints.d/<key>.env). Node built-ins only.
//
// SECRET HYGIENE: list/which/doctor NEVER print a token VALUE — only booleans + which layer.
// `set` reads a token from STDIN only (never argv, so it can't leak via process listings) and
// writes it mode-600. Reuses the loader lib's parse + keying (single source of truth).

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { parseEndpointsFile, repoKey, loadEndpointsEnv } = require('../../scripts/lib/load-endpoints-env');

const SCRIPTS = path.join(__dirname, '..', '..', 'scripts');
const REPO_ROOT = path.join(__dirname, '..', '..');
const OWNER_QUERY_TIMEOUT_MS = 5000;
const OWNER_REASONS = new Set(['fleet_missing', 'timeout', 'exit_nonzero', 'bad_json', 'unreadable', 'no_owner_field']);
const NAME_RE = /^[A-Za-z0-9_]+$/;
// A value written into the line-based env file must contain NO control chars — a `\n`/`\r`
// would inject an extra `KEY=VALUE` credential assignment (or corrupt the file) on the next
// line. Reject the whole ASCII control range; a real URL/token has none.
// NOTE: the credential file is a LINE-PARSER target and is NEVER sourced by autopilot (see
// load-endpoints-env.sh), so shell metacharacters in a value are stored + read back LITERALLY
// and never executed. We therefore only forbid the control chars that break the line FORMAT;
// we do not reject `$ ; # ' "` in a token (that would reject legitimate provider tokens to
// defend against a `source`-the-file anti-pattern the design explicitly forbids).
const CONTROL_RE = /[\x00-\x1f]/;

// url grammar, mirrored from resolve-endpoint.sh is_url_safe: no whitespace/control/quote/
// backslash, and https:// (or http:// only for loopback — or, with the explicit
// `--transport plaintext-private` opt-in, http:// to a PRIVATE-RANGE IP LITERAL). Keeps
// `set` consistent with what resolve-endpoint will accept as `ready`. The shell script is
// the policy owner; this twin exists so `set` refuses at write time instead of at dispatch.
const TRANSPORT_VALUES = new Set(['tls', 'plaintext-private']);
function isPrivateIpLiteral(host) {
  const h = host.toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) {
    // Strict syntax first (net.isIP is the same parser the client dials with), then the
    // prefix on the first group. No zone ids, no embedded IPv4 (same rule as the resolver).
    const v6 = h.slice(1, -1);
    if (net.isIP(v6) !== 6 || !/^[0-9a-f:]+$/.test(v6)) return false;
    const first = v6.split(':')[0];
    return /^f[cd][0-9a-f]{2}$/.test(first) || /^fe[89ab][0-9a-f]$/.test(first);
  }
  // Canonical decimal octets only: a zero-padded octet is OCTAL to WHATWG URL parsing
  // (<private-ip> dials 172.14.0.1, public), so it is rejected, not normalized.
  const m = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/.exec(h);
  if (!m) return false;
  const o = m.slice(1).map(Number);
  if (o.some((n) => n > 255)) return false;
  if (o[0] === 10) return true;
  if (o[0] === 192 && o[1] === 168) return true;
  if (o[0] === 169 && o[1] === 254) return true;
  if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return true;
  return false;
}
function isUrlSafe(u, transport) {
  if (!u || /[\s\x00-\x1f"\\]/.test(u)) return false;
  if (/^https:\/\//.test(u)) return true;
  if (/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/.test(u)) return true;
  if (transport === 'plaintext-private') {
    const m = /^http:\/\/(\[[^\]/]+\]|[^/:\[]+)(:\d+)?(\/|$)/.exec(u);
    if (m && isPrivateIpLiteral(m[1])) return true;
  }
  return false;
}

// x-lane condition for `test`: the local fleet gateway authenticates by the x-lane request
// header + source IP, NOT by the bearer token — so a probe to a LOCAL endpoint must carry the
// header or it is refused (auth_failed) even with a valid token. Same condition as
// dispatch-hetero.sh's local arm: only the http:// URL classes this system admits as local
// (loopback) or plaintext-private (PRIVATE-RANGE IP literal) get the header; https endpoints
// (first-party APIs, TLS gateways) never do.
function isLocalHttpEndpoint(u) {
  if (!u || !/^http:\/\//.test(u)) return false;
  if (/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/.test(u)) return true;
  const m = /^http:\/\/(\[[^\]/]+\]|[^/:\[]+)(:\d+)?(\/|$)/.exec(u);
  return !!m && isPrivateIpLiteral(m[1]);
}

// dispatch-hetero.sh (apply_runner_local, ~line 3528) lane rule, mirrored: lane =
// $AUTOPILOT_LANE, else "autopilot". A SET value must match ^[A-Za-z0-9._-]+$ and not be "."
// or ".." (the class also excludes CR/LF); set-but-invalid is refused, never printed.
// Returns { lane } or { invalid: true }.
function resolveTestLane(env) {
  if (!Object.prototype.hasOwnProperty.call(env, 'AUTOPILOT_LANE')) return { lane: 'autopilot' };
  const lane = String(env.AUTOPILOT_LANE);
  if (!/^[A-Za-z0-9._-]+$/.test(lane) || lane === '.' || lane === '..') return { invalid: true };
  return { lane };
}

function basePath(env) {
  return env.AUTOPILOT_ENDPOINTS_ENV || path.join(os.homedir(), '.autopilot', 'endpoints.env');
}
function overlayDir(env) {
  return path.join(path.dirname(basePath(env)), 'endpoints.d');
}

function sanitizeOwner(owner) {
  return String(owner).replace(/[^A-Za-z0-9/_.-]/g, '').slice(0, 80);
}

function ownerResultFromJson(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, reason: 'bad_json' };
  if (parsed.owner === 'unreadable') return { ok: false, reason: 'unreadable' };
  if (typeof parsed.owner !== 'string' || !parsed.owner) return { ok: false, reason: 'no_owner_field' };
  return { ok: true, owner: parsed.owner };
}

function queryOwnerViaFleet(io) {
  const bin = (io && io.env && io.env.AUTOPILOT_FLEET_BIN) || 'fleet';
  let r;
  try {
    r = spawnSync(bin, ['config', 'owner', 'show', '--json'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      input: '',
      timeout: OWNER_QUERY_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
    });
  } catch (_e) {
    return { ok: false, reason: 'unreadable' };
  }
  if (r.error) {
    if (r.error.code === 'ENOENT') return { ok: false, reason: 'fleet_missing' };
    if (r.error.code === 'ETIMEDOUT') return { ok: false, reason: 'timeout' };
    return { ok: false, reason: 'unreadable' };
  }
  if (r.status !== 0) return { ok: false, reason: 'exit_nonzero' };
  let parsed;
  try { parsed = JSON.parse(r.stdout); } catch (_e) { return { ok: false, reason: 'bad_json' }; }
  return ownerResultFromJson(parsed);
}

function queryOwner(io) {
  if (io && typeof io.ownerQuery === 'function') {
    let r;
    try { r = io.ownerQuery(io); } catch (_e) { return { ok: false, reason: 'unreadable' }; }
    if (typeof r === 'string') return ownerResultFromJson({ owner: r });
    if (!r || typeof r !== 'object') return { ok: false, reason: 'bad_json' };
    if (r.ok === false) {
      const reason = typeof r.reason === 'string' ? r.reason : (typeof r.error === 'string' ? r.error : 'unreadable');
      return { ok: false, reason: OWNER_REASONS.has(reason) ? reason : 'unreadable' };
    }
    if (Object.prototype.hasOwnProperty.call(r, 'owner')) return ownerResultFromJson(r);
    if (typeof r.reason === 'string') return { ok: false, reason: OWNER_REASONS.has(r.reason) ? r.reason : 'unreadable' };
    if (typeof r.error === 'string') return { ok: false, reason: OWNER_REASONS.has(r.error) ? r.error : 'unreadable' };
    return { ok: false, reason: 'bad_json' };
  }
  return queryOwnerViaFleet(io);
}

function ownerWriteRefusal(io) {
  const res = queryOwner(io);
  if (res.ok) {
    const owner = res.owner;
    if (owner === 'none' || owner === 'autopilot' || owner.startsWith('autopilot/')) return null;
    io.stderr.write(`ERROR: endpoints set refused: this file is written by ${sanitizeOwner(owner)}\n`);
    return { status: 9 };
  }
  const reason = OWNER_REASONS.has(res.reason) ? res.reason : 'unreadable';
  io.stderr.write(`Warning: endpoints set: could not read who writes this file (${reason}); writing anyway\n`);
  return null;
}

// Parse base + (opt-in) overlay into per-layer entries. warn is swallowed for --json cleanliness.
function readLayers(env, cwd, warn) {
  const warnFn = warn || (() => {});
  const base = parseEndpointsFile(basePath(env), { warn: warnFn });
  let overlay = { rejected: false, entries: {} };
  let overlayFile = null;
  let overlayDirExists = false;
  try { overlayDirExists = fs.statSync(overlayDir(env)).isDirectory(); } catch (_e) { overlayDirExists = false; }
  if (overlayDirExists) {
    const key = repoKey(cwd);
    if (key) {
      overlayFile = path.join(overlayDir(env), `${key}.env`);
      overlay = parseEndpointsFile(overlayFile, { warn: warnFn });
    }
  }
  return { base, overlay, overlayFile, baseFile: basePath(env), overlayDirExists };
}

// Collect endpoint NAMEs and non-secret presence/layer. Overlay wins (added last).
function collectNames(layers) {
  const names = {};
  const add = (entries, layer) => {
    for (const k of Object.keys(entries)) {
      const m = /^AUTOPILOT_ENDPOINT_([A-Za-z0-9_]+)_(URL|TOKEN|TRANSPORT)$/.exec(k);
      if (!m) continue;
      const name = m[1].toLowerCase();
      if (!names[name]) names[name] = { name, url_present: false, token_present: false, url_layer: null, token_layer: null, transport: 'tls' };
      const present = !!entries[k];
      if (m[2] === 'URL' && present) { names[name].url_present = true; names[name].url_layer = layer; }
      if (m[2] === 'TOKEN' && present) { names[name].token_present = true; names[name].token_layer = layer; }
      // non-secret; shown so a plaintext opt-in is never invisible in list/which/doctor
      if (m[2] === 'TRANSPORT' && present) { names[name].transport = String(entries[k]); }
    }
  };
  add(layers.base.entries, 'base');
  add(layers.overlay.entries, 'overlay'); // overlay overrides layer attribution
  return names;
}

function endpointLayer(rec) {
  // where the resolved value predominantly comes from (overlay wins if it contributes)
  if (rec.url_layer === 'overlay' || rec.token_layer === 'overlay') return 'overlay';
  return 'base';
}

function selectedEndpoint(cwd, field) {
  // reviewer_endpoint / implementer_endpoint for THIS repo, via the config resolver (DRY).
  try {
    const r = spawnSync('bash', [path.join(SCRIPTS, 'resolve-review-loop.sh'), '--field', field], {
      cwd, encoding: 'utf8', timeout: 8000,
    });
    if (r.status !== 0 || !r.stdout) return '';
    return r.stdout.trim();
  } catch (_e) { return ''; }
}

function cmdInit(io) {
  const r = spawnSync('bash', [path.join(SCRIPTS, 'load-endpoints-env.sh'), '--init'], { stdio: 'inherit' });
  return { status: r.status === 0 ? 0 : 1 };
}

function cmdList(io, jsonMode) {
  // Surface a perms-rejection warning in non-json mode so a silently-empty list isn't mistaken
  // for "no endpoints configured" when the real cause is a rejected base/overlay (panel finding).
  const layers = readLayers(io.env, io.cwd, jsonMode ? null : (m) => io.stderr.write(m + '\n'));
  const names = collectNames(layers);
  const rows = Object.values(names).map((r) => ({
    name: r.name,
    url_present: r.url_present,
    token_present: r.token_present,
    transport: r.transport,
    layer: endpointLayer(r),
    ready: r.url_present && r.token_present,
  })).sort((a, b) => a.name.localeCompare(b.name));
  if (jsonMode) {
    io.stdout.write(JSON.stringify({ base_file: layers.baseFile, overlay_file: layers.overlayFile, endpoints: rows }) + '\n');
  } else if (rows.length === 0) {
    io.stdout.write('no endpoints defined (run: autopilot endpoints set <name> --url <url> --token-stdin)\n');
  } else {
    for (const r of rows) {
      const tr = r.transport === 'plaintext-private' ? ' transport=PLAINTEXT-PRIVATE' : '';
      io.stdout.write(`${r.ready ? '✓' : '✗'} ${r.name}  url=${r.url_present ? 'yes' : 'MISSING'} token=${r.token_present ? 'yes' : 'MISSING'}${tr} [${r.layer}]\n`);
    }
  }
  return { status: 0 };
}

function cmdWhich(io, jsonMode) {
  const layers = readLayers(io.env, io.cwd, jsonMode ? null : (m) => io.stderr.write(m + '\n'));
  const names = collectNames(layers);
  const roles = ['reviewer_endpoint', 'implementer_endpoint'];
  const out = roles.map((role) => {
    const name = selectedEndpoint(io.cwd, role);
    if (!name) return { role, name: '', selected: false, note: 'unset — uses raw ANTHROPIC_BASE_URL/AUTH_TOKEN env if any' };
    const rec = names[name.toLowerCase()];
    if (!rec) return { role, name, selected: true, defined: false, resolves: false, note: 'selected but no credential defined in base/overlay' };
    return {
      role, name, selected: true, defined: true,
      url_present: rec.url_present, token_present: rec.token_present, transport: rec.transport,
      layer: endpointLayer(rec), resolves: rec.url_present && rec.token_present,
    };
  });
  const key = repoKey(io.cwd);
  let repoKeySource = null;
  if (key) {
    repoKeySource = key.startsWith('path_') ? 'path-fallback' : 'remote';
  }
  if (jsonMode) {
    const response = { repo_key: key, selections: out };
    if (key) {
      response.repo_key_source = repoKeySource;
    }
    io.stdout.write(JSON.stringify(response) + '\n');
  } else {
    for (const o of out) {
      if (!o.selected) { io.stdout.write(`${o.role}: (unset)\n`); continue; }
      if (!o.defined) { io.stdout.write(`${o.role}: ${o.name} — ⚠ ${o.note}\n`); continue; }
      const tr = o.transport === 'plaintext-private' ? ' transport=PLAINTEXT-PRIVATE' : '';
      io.stdout.write(`${o.role}: ${o.name}  ${o.resolves ? '✓ resolves' : '✗ ' + (o.url_present ? '' : 'url ') + (o.token_present ? '' : 'token ') + 'MISSING'}${tr} [${o.layer}]\n`);
    }
    if (repoKeySource === 'path-fallback') {
      io.stdout.write('Warning: repo-key is path-fallback (moving the working tree changes the key)\n');
    }
  }
  return { status: 0 };
}

function upsertLine(content, key, value) {
  const lines = content.length ? content.replace(/\n$/, '').split('\n') : [];
  const re = new RegExp(`^(export\\s+)?${key}=`);
  let found = false;
  const next = lines.map((l) => {
    if (re.test(l.replace(/^\s+/, ''))) { found = true; return `${key}=${value}`; }
    return l;
  });
  if (!found) next.push(`${key}=${value}`);
  return next.join('\n') + '\n';
}

function cmdSet(io, rest) {
  const name = rest[0];
  if (!name || !NAME_RE.test(name)) { io.stderr.write('ERROR: endpoints set <name> — name must be [A-Za-z0-9_]\n'); return { status: 2 }; }
  let url = null; let tokenStdin = false; let toRepo = false; let transport = null;
  for (let i = 1; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--url') { url = rest[++i]; if (!url) { io.stderr.write('ERROR: --url requires a value\n'); return { status: 2 }; } }
    else if (a === '--transport') {
      transport = rest[++i];
      if (!transport || !TRANSPORT_VALUES.has(transport)) { io.stderr.write('ERROR: --transport must be tls or plaintext-private\n'); return { status: 2 }; }
    }
    else if (a === '--token-stdin') { tokenStdin = true; }
    else if (a === '--repo') { toRepo = true; }
    else { io.stderr.write(`ERROR: unknown endpoints set option: ${a}\n`); return { status: 2 }; }
  }
  // Validate the URL AFTER the whole argv is read so `--transport` may follow `--url`.
  if (url && !isUrlSafe(url, transport)) {
    io.stderr.write(transport === 'plaintext-private'
      ? 'ERROR: --url with --transport plaintext-private must be http:// to a PRIVATE-RANGE IP LITERAL (10/8, 172.16/12, 192.168/16, 169.254/16, IPv6 fc00::/7 or fe80::/10) — no hostnames, no public addresses\n'
      : 'ERROR: --url must be https:// (or http://localhost) with no whitespace/quotes; a private-LAN http:// endpoint needs --transport plaintext-private\n');
    return { status: 2 };
  }
  if (!url && !tokenStdin && !transport) { io.stderr.write('ERROR: nothing to set (pass --url, --token-stdin and/or --transport)\n'); return { status: 2 }; }
  if (transport === 'plaintext-private') {
    io.stderr.write('Warning: plaintext-private sends the bearer AND every prompt (repository contents) unencrypted on this LAN. Single-operator LAN + local model only; put TLS + an api-key in front of a shared server instead.\n');
  }
  // NEVER accept a token on argv — only via stdin.
  let token = null;
  if (tokenStdin) {
    try { token = (io.readStdin ? io.readStdin() : fs.readFileSync(0, 'utf8')).replace(/\r?\n$/, ''); }
    catch (_e) { io.stderr.write('ERROR: --token-stdin: could not read a token from STDIN\n'); return { status: 2 }; }
    if (!token) { io.stderr.write('ERROR: --token-stdin: empty token on STDIN\n'); return { status: 2 }; }
    if (CONTROL_RE.test(token)) { io.stderr.write('ERROR: --token-stdin: token must not contain control characters (newline injection)\n'); return { status: 2 }; }
  }
  // Target file: base, or the per-repo overlay. Every filesystem op below is wrapped so an
  // EACCES/EISDIR/ENOENT surfaces as a clean `stderr + {status:2}` instead of an uncaught throw
  // (the runEndpointsCli contract — panel finding). The error string carries err.code/path only,
  // never the token value.
  try {
    let target;
    if (toRepo) {
      const key = repoKey(io.cwd);
      if (!key) { io.stderr.write('ERROR: --repo: not inside a git repo (cannot key the overlay)\n'); return { status: 2 }; }
      if (key.startsWith('path_')) {
        io.stderr.write('Warning: repo has no git remote. Overlay is keyed to the checkout PATH and will stop applying if the tree moves.\n');
      }
      target = path.join(overlayDir(io.env), `${key}.env`);
    } else {
      const refusal = ownerWriteRefusal(io);
      if (refusal) return refusal;
      target = basePath(io.env);
    }
    // Ensure the holding dir is mode 700 even if it PRE-EXISTS (mkdir's mode only applies on
    // creation, so a pre-existing ~/.autopilot at 0755 would leak endpoint filenames — panel).
    const tdir = path.dirname(target);
    fs.mkdirSync(tdir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(tdir, 0o700); } catch (_e) { /* best-effort dir hardening */ }
    // Refuse a symlink OR any non-regular existing target (never write through one / into a dir).
    let st = null;
    try { st = fs.lstatSync(target); } catch (_e) { st = null; } // absent is fine
    if (st) {
      if (st.isSymbolicLink()) { io.stderr.write(`ERROR: refusing to write through a symlink: ${target}\n`); return { status: 2 }; }
      if (!st.isFile()) { io.stderr.write(`ERROR: target is not a regular file: ${target}\n`); return { status: 2 }; }
    }
    let content = st ? fs.readFileSync(target, 'utf8') : '';
    const upper = name.toUpperCase();
    const setKeys = [];
    if (url) { content = upsertLine(content, `AUTOPILOT_ENDPOINT_${upper}_URL`, url); setKeys.push(`${upper}_URL`); }
    if (token) { content = upsertLine(content, `AUTOPILOT_ENDPOINT_${upper}_TOKEN`, token); setKeys.push(`${upper}_TOKEN`); }
    if (transport) { content = upsertLine(content, `AUTOPILOT_ENDPOINT_${upper}_TRANSPORT`, transport); setKeys.push(`${upper}_TRANSPORT`); }
    // ATOMIC write (tmp in the same dir + rename) so a crash mid-write can't leave the secret
    // file partial/corrupt — panel finding. tmp is created mode 600 under umask 077.
    const prevMask = process.umask(0o077);
    const tmp = `${target}.tmp-${process.pid}`;
    try {
      fs.writeFileSync(tmp, content, { mode: 0o600 });
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, target);
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch (_e2) { /* nothing to clean */ }
      throw e;
    } finally { process.umask(prevMask); }
    io.stdout.write(`endpoints: set ${setKeys.join(', ')} in ${target} (mode 600)\n`); // never echoes the token value
    return { status: 0 };
  } catch (err) {
    io.stderr.write(`ERROR: endpoints set failed: ${(err && err.code) || (err && err.message) || 'io error'}\n`);
    return { status: 2 };
  }
}

function cmdDoctor(io, jsonMode) {
  const layers = readLayers(io.env, io.cwd, (m) => { if (!jsonMode) io.stderr.write(m + '\n'); });
  const issues = [];
  if (layers.base.rejected) issues.push(`base file rejected: ${layers.base.reason} (${layers.baseFile})`);
  if (layers.overlay.rejected) issues.push(`overlay file rejected: ${layers.overlay.reason} (${layers.overlayFile})`);
  const names = collectNames(layers);
  const eps = Object.values(names).map((r) => {
    const problems = [];
    if (!r.url_present) problems.push('url missing');
    // A tokenless plaintext-private endpoint is the always-on local service the health probe
    // uses instead of a lease (lib/local-impl-slot.js), so no token is the intended shape there.
    const tokenless = !r.token_present && r.url_present && r.transport === 'plaintext-private';
    if (!r.token_present && !tokenless) {
      problems.push(r.url_present ? 'token missing (half-set: URL without TOKEN)' : 'token missing');
    }
    return { name: r.name, ok: problems.length === 0, problems, transport: r.transport, tokenless };
  });
  for (const e of eps) if (!e.ok) issues.push(`${e.name}: ${e.problems.join(', ')}`);
  const plaintext = eps.filter((e) => e.transport === 'plaintext-private').map((e) => e.name);
  const healthy = issues.length === 0;
  if (jsonMode) {
    io.stdout.write(JSON.stringify({ healthy, base_file: layers.baseFile, overlay_file: layers.overlayFile, endpoints: eps, issues }) + '\n');
  } else {
    io.stdout.write(`base:    ${layers.baseFile}${layers.base.rejected ? ' — REJECTED (' + layers.base.reason + ')' : ''}\n`);
    io.stdout.write(`overlay: ${layers.overlayFile || '(none for this repo)'}${layers.overlay.rejected ? ' — REJECTED (' + layers.overlay.reason + ')' : ''}\n`);
    if (healthy) io.stdout.write('✓ all defined endpoints resolve (url + token present, or a tokenless plaintext-private local endpoint)\n');
    else for (const i of issues) io.stdout.write(`✗ ${i}\n`);
    for (const n of plaintext) io.stdout.write(`⚠ ${n}: transport=plaintext-private (unencrypted on the LAN — single-operator local model only)\n`);
    for (const e of eps) if (e.tokenless) io.stdout.write(`· ${e.name}: no token — tokenless local endpoint, checked by the health probe (GET /v1/models)\n`);
  }
  return { status: healthy ? 0 : 1 };
}

function cmdTest(io, rest) {
  const name = rest[0];
  const jsonMode = rest.includes('--json');
  // Default stays the historical probe id. GLM/MiniMax gateways map claude-* ;
  // local servers that validate model ids need --model. Do not modernize the
  // default without a live per-gateway spike.
  const DEFAULT_TEST_MODEL = 'claude-3-haiku-20240307';
  let model = DEFAULT_TEST_MODEL;
  const mi = rest.indexOf('--model');
  if (mi !== -1) {
    const id = rest[mi + 1];
    if (!id || String(id).startsWith('--')) {
      if (jsonMode) {
        io.stdout.write(JSON.stringify({ outcome: 'not_configured' }) + '\n');
      } else {
        io.stderr.write('ERROR: endpoints test --model requires an id\n');
      }
      return { status: 2 };
    }
    model = id;
  }
  if (!name || !NAME_RE.test(name)) {
    if (jsonMode) {
      io.stdout.write(JSON.stringify({ outcome: 'not_configured' }) + '\n');
    } else {
      io.stderr.write('ERROR: endpoints test <name> — name must be [A-Za-z0-9_]\n');
    }
    return { status: 2 };
  }

  // Load endpoints env first
  const loadedEnv = loadEndpointsEnv({ env: io.env, cwd: io.cwd, warn: () => {} });
  if (loadedEnv.rejected && loadedEnv.endpointSource === 'managed') {
    const code = loadedEnv.error || loadedEnv.reason || 'endpoints_env_rejected';
    if (jsonMode) io.stdout.write(JSON.stringify({ outcome: 'refused', reason: code }) + '\n');
    else io.stderr.write(`ERROR: ${code}\n`);
    return { status: 2 };
  }

  const upper = name.toUpperCase();
  const urlKey = `AUTOPILOT_ENDPOINT_${upper}_URL`;
  const tokenKey = `AUTOPILOT_ENDPOINT_${upper}_TOKEN`;
  const url = io.env[urlKey];
  const token = io.env[tokenKey];

  if (!url || !token) {
    if (jsonMode) {
      io.stdout.write(JSON.stringify({ outcome: 'not_configured' }) + '\n');
    } else {
      io.stdout.write('not_configured\n');
    }
    return { status: 2 };
  }

  // Local (http://) endpoints authenticate to the fleet gateway by x-lane + source IP, not the
  // bearer token — same rule as dispatch-hetero's local arm. The lane value is passed to the
  // probe via env and is NEVER printed in any output.
  let testLane = '';
  if (isLocalHttpEndpoint(url)) {
    const lr = resolveTestLane(io.env);
    if (lr.invalid) {
      if (jsonMode) {
        io.stdout.write(JSON.stringify({ outcome: 'not_configured' }) + '\n');
      } else {
        io.stderr.write('ERROR: local endpoint test refused: AUTOPILOT_LANE is set to an invalid value (must match [A-Za-z0-9._-]+, not "." or ".."; unset means "autopilot")\n');
      }
      return { status: 2 };
    }
    testLane = lr.lane;
  }

  const childCode = `
const { URL } = require('url');
const url = process.env.TEST_URL;
const token = process.env.TEST_TOKEN;
const model = process.env.TEST_MODEL || 'claude-3-haiku-20240307';
const timeoutMs = Number(process.env.AUTOPILOT_TEST_TIMEOUT_MS) || 15000;

function resolveEndpointUrl(baseUrl) {
  let clean = baseUrl;
  while (clean.endsWith('/')) {
    clean = clean.slice(0, -1);
  }
  if (clean.endsWith('/v1/messages')) return clean;
  if (clean.endsWith('/v1')) return clean + '/messages';
  return clean + '/v1/messages';
}

let parsedUrl;
try {
  parsedUrl = new URL(resolveEndpointUrl(url));
} catch (err) {
  console.log(JSON.stringify({ outcome: 'not_configured' }));
  process.exit(0);
}

const payload = JSON.stringify({
  // Connectivity/auth probe only. Compatible gateways (GLM/MiniMax) map claude-* ids
  // to their own models — same mechanism cc-shim relies on. Modernizing this id needs
  // a live spike against each gateway; do not swap it blind.
  model: model,
  max_tokens: 1,
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
});

const transport = parsedUrl.protocol === 'http:' ? require('http') : require('https');
const startTime = Date.now();

const req = transport.request(
  {
    protocol: parsedUrl.protocol,
    hostname: parsedUrl.hostname,
    port: parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80),
    path: parsedUrl.pathname + parsedUrl.search,
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(payload),
      authorization: 'Bearer ' + token,
      'anthropic-version': '2023-06-01',
      connection: 'close',
      // Local (http://) endpoints authenticate by x-lane + source IP, not the bearer token.
      // TEST_LANE is set only for local endpoints (the parent resolved + validated it); the
      // value is never printed here or by the parent.
      ...(process.env.TEST_LANE ? { 'x-lane': process.env.TEST_LANE } : {}),
    },
  },
  (res) => {
    let responseClosed = false;
    const chunks = [];
    res.on('data', (chunk) => {
      if (chunks.reduce((acc, c) => acc + c.length, 0) < 1024) {
        chunks.push(chunk);
      }
    });
    res.on('end', () => {
      if (responseClosed) return;
      responseClosed = true;
      const latency = Date.now() - startTime;
      const statusCode = res.statusCode;
      if (statusCode >= 200 && statusCode < 300) {
        console.log(JSON.stringify({ outcome: 'ok', latency }));
      } else if (statusCode === 401 || statusCode === 403) {
        console.log(JSON.stringify({ outcome: 'auth_failed', latency }));
      } else if (statusCode === 408 || statusCode === 429 || statusCode >= 500) {
        // Retryable / server-side conditions are NOT credential failures
        console.log(JSON.stringify({ outcome: 'network_failed', http_status: statusCode, latency }));
      } else {
        console.log(JSON.stringify({ outcome: 'auth_failed', http_status: statusCode, latency }));
      }
      process.exit(0);
    });
    res.on('error', (err) => {
      if (responseClosed) return;
      responseClosed = true;
      console.log(JSON.stringify({ outcome: 'network_failed', latency: Date.now() - startTime }));
      process.exit(0);
    });
  }
);

const timer = setTimeout(() => {
  req.destroy(new Error('timeout'));
}, timeoutMs);

req.on('error', (err) => {
  clearTimeout(timer);
  const latency = Date.now() - startTime;
  console.log(JSON.stringify({ outcome: 'network_failed', latency }));
  process.exit(0);
});

req.on('close', () => clearTimeout(timer));
req.write(payload);
req.end();
`;

  const r = spawnSync(process.execPath, ['-'], {
    input: childCode,
    env: Object.assign({}, io.env, {
      TEST_URL: url,
      TEST_TOKEN: token,
      TEST_MODEL: model,
      TEST_LANE: testLane,
    }),
    encoding: 'utf8',
    timeout: 18000,
  });

  let res;
  if (r.status === 0 && r.stdout) {
    try {
      res = JSON.parse(r.stdout.trim());
    } catch (e) {
      res = { outcome: 'network_failed' };
    }
  } else {
    res = { outcome: 'network_failed' };
  }

  if (jsonMode) {
    const obj = { outcome: res.outcome };
    if (res.http_status) obj.http_status = res.http_status;
    if (res.latency !== undefined) obj.latency_ms = res.latency;
    io.stdout.write(JSON.stringify(obj) + '\n');
  } else {
    if (res.latency !== undefined) {
      const details = res.http_status ? ` (HTTP ${res.http_status})` : '';
      io.stdout.write(`${res.outcome}${details} (${res.latency}ms)\n`);
    } else {
      io.stdout.write(`${res.outcome}\n`);
    }
  }
  // rc is derived from the outcome, never from a child-reported field: 0 only on a
  // successful reply, 1 on any failed reply (auth_failed / network_failed / timeout /
  // unreachable), 2 on a not-configured endpoint (bad name, missing url/token, bad lane).
  return { status: res.outcome === 'ok' ? 0 : (res.outcome === 'not_configured' ? 2 : 1) };
}

function printHelp(io) {
  io.stdout.write(`Usage: autopilot endpoints <cmd>
  init                          scaffold ~/.autopilot/endpoints.env from the template
  list [--json]                 list defined endpoints (name, url/token present, layer)
  which [--json]                for THIS repo: which endpoints reviewer/implementer select + resolve
  set <name> --url <u> [--token-stdin] [--repo] [--transport tls|plaintext-private]
                                write url (+ token via STDIN only) to base or the per-repo overlay;
                                plaintext-private permits http:// to a PRIVATE-RANGE IP literal
                                (local model on your own LAN) and is disclosed in list/which/doctor
  test <name> [--json] [--model <id>]  sends one tiny live request; costs tokens (verify auth + latency);
                                      local (http://) endpoints carry the x-lane header (AUTOPILOT_LANE,
                                      else "autopilot") — exit 0 on ok, 1 on a failed reply, 2 if not configured
  doctor [--json]               diagnose file perms + unresolved endpoints (no network)
Tokens are NEVER printed and NEVER read from argv.
`);
}

function runEndpointsCli(args, io) {
  io = io || {};
  io.env = io.env || process.env;
  io.cwd = io.cwd || process.cwd();
  io.stdout = io.stdout || process.stdout;
  io.stderr = io.stderr || process.stderr;
  const sub = args[0];
  const rest = args.slice(1);
  const jsonMode = rest.includes('--json');
  switch (sub) {
    case 'init': return cmdInit(io);
    case 'list': return cmdList(io, jsonMode);
    case 'which': return cmdWhich(io, jsonMode);
    case 'set': return cmdSet(io, rest);
    case 'test': return cmdTest(io, rest);
    case 'doctor': return cmdDoctor(io, jsonMode);
    case 'help': case '-h': case '--help': printHelp(io); return { status: 0 };
    default:
      io.stderr.write(`ERROR: unknown endpoints subcommand: ${sub || '<missing>'}\n`);
      printHelp(io);
      return { status: 2 };
  }
}

module.exports = { runEndpointsCli };
