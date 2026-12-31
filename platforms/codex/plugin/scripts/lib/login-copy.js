#!/usr/bin/env node
'use strict';
// login-copy.js — the ONE place that makes a disposable copy of an OAuth login
// file (codex auth.json / claude .credentials.json) for an isolated engine run.
//
// Why: a copy that still carries the refresh credential lets the engine rotate
// it inside the throwaway home. The new credential is then deleted with the
// copy while the original keeps only the spent one, so the account cannot log
// in again without re-authenticating. So a login copy here:
//   1. reads the original READ-ONLY (never opens it for writing, in any path);
//   2. refuses to copy when the remaining lifetime is less than the dispatch
//      hard deadline plus MARGIN_MS, or when no expiry can be read at all —
//      the engine is never started in that case (exit 2, one metadata-only
//      stderr line naming the expiry time and the remedy);
//   3. blanks the refresh field (kept present, value "") so the engine cannot
//      rotate anything; the copy is mode 0600 in the caller's private dir;
//   4. copies API-key-only login files verbatim (no expiring credential).
//
// No credential bytes ever appear in stdout, stderr, or logs: messages carry
// only the expiry time, the file path, and field names.
//
//   node scripts/lib/login-copy.js --kind codex|claude --src FILE --dst FILE
//                                  --hard-seconds N [--now-ms MS] [--margin-ms MS]
//                                  [--renew-wait-seconds N]
//   --renew-wait-seconds N (non-negative, default 0): only for --kind codex,
//   when a copy is refused for insufficient lifetime, wait up to N seconds
//   for codex to renew its own login (see codex-login-renew.js), then retry
//   the copy once. 0 / flag absent: refuse immediately, as before.
//   exit 0: copy written. exit 2: refused (expiry / unreadable / unparseable /
//   bad usage). --now-ms / --margin-ms are test seams only.
//   Requireable: exports makeLoginCopy({kind, src, dst, hardSeconds, nowMs,
//   marginMs}) -> { ok, reason?, expiresAt? } and the field constants.
//
// Codex auth.json format (from codex's public source, login crate:
// AuthDotJson / TokenData / parse_jwt_expiration): there is NO
// tokens.expires_at field. The expiry is the numeric `exp` claim (Unix
// seconds) in the payload of tokens.access_token, a JWT. The API-key field
// is uppercase OPENAI_API_KEY (may be null); auth_mode and last_refresh sit
// beside tokens. Codex only refreshes when access_token's exp is under 5
// minutes away; when access_token has no exp it falls back to last_refresh
// being over 8 days old. This gate does not use last_refresh: an access_token
// whose exp cannot be read is refused (no_expiry), exactly like any other
// unreadable expiry. The JWT is decoded only to read `exp` — never verified,
// never printed.
const fs = require('fs');

const MARGIN_MS = 10 * 60 * 1000; // 10 minutes on top of the hard deadline

// kind -> { refreshField: dotted path, expiryField: dotted path (claude) or
//           expiryFrom: parsed -> epoch ms | null (codex),
//           apiKeyOnly: predicate(parsed) -> true when no expiring credential }
const KINDS = {
  codex: {
    refreshField: 'tokens.refresh_token',
    // Expiry lives in tokens.access_token's JWT payload (`exp`, Unix
    // seconds), not in any expires_at field. Undecodable, missing or
    // non-numeric exp -> null (no_expiry), the same refusal as before.
    expiryFrom: (d) => {
      const token = d && d.tokens && typeof d.tokens === 'object' ? d.tokens.access_token : undefined;
      if (typeof token !== 'string' || token === '') return null;
      const parts = token.split('.');
      if (parts.length !== 3 || parts[1] === '') return null;
      try {
        const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
        return typeof payload.exp === 'number' && Number.isFinite(payload.exp) ? payload.exp * 1000 : null;
      } catch {
        return null;
      }
    },
    // API-key-only when OPENAI_API_KEY is a non-empty string and there is no
    // tokens object (absent or null) — nothing expiring to rotate. With a
    // tokens object present, the expiring credential path applies even when
    // OPENAI_API_KEY is also set.
    apiKeyOnly: (d) => typeof d.OPENAI_API_KEY === 'string' && d.OPENAI_API_KEY.length > 0
      && !(d.tokens && typeof d.tokens === 'object'),
  },
  claude: {
    refreshField: 'claudeAiOauth.refreshToken',
    expiryField: 'claudeAiOauth.expiresAt',
    // A credentials file without a claudeAiOauth block carries no OAuth
    // credential to rotate (e.g. a bare api key shape).
    apiKeyOnly: (d) => !(d.claudeAiOauth && typeof d.claudeAiOauth === 'object'),
  },
};

function getPath(obj, dotted) {
  let cur = obj;
  for (const part of dotted.split('.')) {
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
    cur = cur[part];
  }
  return cur;
}

function setPath(obj, dotted, value) {
  const parts = dotted.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object' || Array.isArray(cur[parts[i]])) return false;
    cur = cur[parts[i]];
  }
  if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return false;
  cur[parts[parts.length - 1]] = value;
  return true;
}

// Parse an expiry value: epoch ms (claude expiresAt) or an ISO-8601 string.
// Returns epoch ms, or null when unreadable.
function parseExpiry(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value > 1e12 ? value : value * 1000;
  if (typeof value === 'string' && value.trim() !== '') {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function refuse(reason, extra) {
  return { ok: false, reason, ...(extra || {}) };
}

// makeLoginCopy — read `src` read-only, apply the expiry gate and the refresh
// blank, write `dst` mode 0600. The parent directory of `dst` must already
// exist (callers allocate their private 0700 dir). Never writes `src`.
function makeLoginCopy({ kind, src, dst, hardSeconds, nowMs = Date.now(), marginMs = MARGIN_MS, dryRun = false } = {}) {
  const spec = KINDS[kind];
  if (!spec) return refuse('unknown_kind');
  if (!src || typeof src !== 'string' || (!dryRun && (!dst || typeof dst !== 'string'))) return refuse('bad_args');
  if (typeof hardSeconds !== 'number' || !Number.isFinite(hardSeconds) || hardSeconds < 0) return refuse('bad_hard_seconds');
  let raw;
  try {
    raw = fs.readFileSync(src, 'utf8'); // read-only open; never opened for write
  } catch {
    return refuse('unreadable');
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return refuse('unparseable');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return refuse('unparseable');
  if (spec.apiKeyOnly(parsed)) {
    if (dryRun) return { ok: true, dryRun: true, apiKeyOnly: true };
    try {
      fs.writeFileSync(dst, raw, { mode: 0o600, flag: 'wx' });
      fs.chmodSync(dst, 0o600);
    } catch {
      return refuse('write_failed');
    }
    return { ok: true, apiKeyOnly: true };
  }
  const expiresMs = typeof spec.expiryFrom === 'function'
    ? spec.expiryFrom(parsed)
    : parseExpiry(getPath(parsed, spec.expiryField));
  if (expiresMs === null) return refuse('no_expiry', { field: spec.expiryFrom ? 'tokens.access_token' : spec.expiryField });
  const requiredMs = nowMs + hardSeconds * 1000 + marginMs;
  if (expiresMs < requiredMs) {
    return refuse('insufficient_lifetime', { expiresAt: new Date(expiresMs).toISOString(), requiredMs });
  }
  if (dryRun) return { ok: true, dryRun: true, expiresAt: new Date(expiresMs).toISOString() };
  const refreshValue = getPath(parsed, spec.refreshField);
  if (typeof refreshValue === 'string' && refreshValue.length > 0) {
    if (!setPath(parsed, spec.refreshField, '')) return refuse('refresh_field_missing', { field: spec.refreshField });
  }
  let out;
  try {
    out = `${JSON.stringify(parsed, null, 2)}\n`;
  } catch {
    return refuse('unparseable');
  }
  try {
    fs.writeFileSync(dst, out, { mode: 0o600, flag: 'wx' });
    fs.chmodSync(dst, 0o600);
  } catch {
    return refuse('write_failed');
  }
  return { ok: true, expiresAt: new Date(expiresMs).toISOString() };
}

function fail(msg) {
  process.stderr.write(`login-copy: ${msg}\n`);
  process.exit(2);
}

if (require.main === module) {
  (async () => {
  const argv = process.argv.slice(2);
  let kind = '';
  let src = '';
  let dst = '';
  let hardSeconds = null;
  let nowMs;
  let marginMs;
  let dryRun = false;
  let renewWaitSeconds = 0;
  for (let i = 0; i < argv.length; i += 1) {
    const next = () => {
      if (i + 1 >= argv.length) fail(`--${argv[i].slice(2)} requires a value`);
      i += 1;
      return argv[i];
    };
    if (argv[i] === '--dry-run') dryRun = true;
    else if (argv[i] === '--kind') kind = next();
    else if (argv[i] === '--src') src = next();
    else if (argv[i] === '--dst') dst = next();
    else if (argv[i] === '--hard-seconds') {
      const n = Number(next());
      if (!Number.isFinite(n) || n < 0) fail('--hard-seconds must be a non-negative number');
      hardSeconds = n;
    } else if (argv[i] === '--now-ms') {
      const n = Number(next());
      if (!Number.isFinite(n)) fail('--now-ms must be a number');
      nowMs = n;
    } else if (argv[i] === '--margin-ms') {
      const n = Number(next());
      if (!Number.isFinite(n) || n < 0) fail('--margin-ms must be a non-negative number');
      marginMs = n;
    } else if (argv[i] === '--renew-wait-seconds') {
      const n = Number(next());
      if (!Number.isFinite(n) || n < 0) fail('--renew-wait-seconds must be a non-negative number');
      renewWaitSeconds = n;
    } else {
      fail(`unknown or incomplete argument "${argv[i]}"`);
    }
  }
  if (!KINDS[kind]) fail(`--kind must be one of ${Object.keys(KINDS).join(', ')}`);
  if (!src || (!dryRun && !dst)) fail(dryRun ? '--src is required' : '--src and --dst are required');
  if (hardSeconds === null) fail('--hard-seconds is required');
  const result = makeLoginCopy({ kind, src, dst, hardSeconds, nowMs, marginMs, dryRun });
  if (!result.ok && result.reason === 'insufficient_lifetime' && kind === 'codex' && !dryRun && renewWaitSeconds > 0) {
    // Wait for codex to renew its own login, then retry the copy once with
    // the current time. Lazy require: this file is sometimes copied on its
    // own (without codex-login-renew.js) into a scratch dir.
    let renewal = { renewed: false, reason: 'renew_failed' };
    try {
      const { renewWhenDue } = require('./codex-login-renew');
      renewal = await renewWhenDue({
        src,
        expiresAtMs: Date.parse(result.expiresAt),
        maxWaitMs: renewWaitSeconds * 1000,
        // A changed expiry means someone renewed meanwhile, even if it is still too short for us.
        stillDueFn: () => {
          const now = makeLoginCopy({ kind, src, hardSeconds, nowMs: Date.now(), marginMs, dryRun: true });
          return now.reason === 'insufficient_lifetime' && now.expiresAt === result.expiresAt;
        },
        log: (msg) => process.stderr.write(`${msg}\n`),
      });
    } catch {
      renewal = { renewed: false, reason: 'renew_failed' };
    }
    const retry = makeLoginCopy({ kind, src, dst, hardSeconds, nowMs: Date.now(), marginMs, dryRun });
    if (retry.ok) process.exit(0);
    if (retry.reason === 'insufficient_lifetime') {
      fail(`登入在 ${retry.expiresAt} 到期，不夠跑完這次；補救：在正本所在帳號直接用該工具跑一次一般指令讓它自己更新，再重派（本次未啟動引擎）（續期結果：${renewal.reason}）`);
    }
    if (retry.reason === 'no_expiry') {
      fail(`讀不出到期時刻（欄位 ${retry.field}），不產生副本；補救：在正本所在帳號直接用該工具跑一次一般指令讓它自己更新，再重派（本次未啟動引擎）`);
    }
    fail(`${retry.reason}: source ${src} — refused to copy (no copy produced, engine not started)`);
  }
  if (!result.ok) {
    if (result.reason === 'insufficient_lifetime') {
      fail(`登入在 ${result.expiresAt} 到期，不夠跑完這次；補救：在正本所在帳號直接用該工具跑一次一般指令讓它自己更新，再重派（本次未啟動引擎）`);
    }
    if (result.reason === 'no_expiry') {
      fail(`讀不出到期時刻（欄位 ${result.field}），不產生副本；補救：在正本所在帳號直接用該工具跑一次一般指令讓它自己更新，再重派（本次未啟動引擎）`);
    }
    fail(`${result.reason}: source ${src} — refused to copy (no copy produced, engine not started)`);
  }
  process.exit(0);
  })().catch((e) => fail(`internal error: ${e && e.message ? e.message : e}`));
}

module.exports = { makeLoginCopy, parseExpiry, getPath, setPath, KINDS, MARGIN_MS };
