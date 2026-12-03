'use strict';

/**
 * qualification-prices.js — seat unit prices: validate, cache, look up, order.
 *
 * WHY: the implementer ladder (resolve-dispatch-topology.js) ranks by effort and then falls
 * through to latency, so seats at the same depth were indistinguishable by cost (BL-0024).
 * The price document is published by model-dyno (schema "model-dyno.model-prices.v1"); this
 * module is the READ side. Producer joins prices to autopilot seats; the reader only does
 * EXACT equality on (engine, runner, model). No substring or longest-prefix matching.
 *
 * Top-level fields beyond schema/generated_at/stale_after_days/rows (unpriced, content_digest,
 * source_revision, n_rows, ...) are accepted and ignored by the reader.
 *
 * Reader strictness matches the publisher's gate (the registry repo model-prices-v1 schema): effective and
 * verified are real calendar days, generated_at is a real UTC YYYY-MM-DDTHH:MM:SSZ (no fraction), and
 * source_url is https with a present ASCII host (punycode ok), no explicit port, whitespace, query, fragment,
 * userinfo or dot-segment. An input price of null is an unknown price, accepted.
 *
 * Both cache write fields (usd_per_mtok_cache_write_5m_micro, usd_per_mtok_cache_write_1h_micro)
 * are unrelated to the seat unit price; absent equals null and means cache write is billed at the
 * input price; a harness that computes cache cost picks the field matching its own TTL, and Claude
 * Code family harnesses use the 1h field.
 *
 * Posture (ADR-0001): the document is untrusted input. A document that fails any check is
 * rejected whole and the previous cache stays. Nothing here is a trust claim; the cache digest
 * is a cache key. Prices are advisory ordering input: stale or missing data warns, never blocks.
 *
 * Fetching/caching reuses scripts/lib/qualification-feed.js (https-only, no redirects, bounded
 * size and time, refuses a cache inside a git work tree). Dispatch paths call only the sync
 * readers here (cache only, no network).
 *
 * Node >= 20.10, built-ins only.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const feed = require('./qualification-feed.js');
const metrics = require('./qualification-metrics.js');
const { preflightJsonSource } = require('../validate-json-schema.js');

const PRICES_SCHEMA_ID = 'model-dyno.model-prices.v1';
const DEFAULT_PRICES_URL = 'https://cookys.github.io/model-dyno/public-bundles/model-prices.json';
const PRICE_FIELDS = ['usd_per_mtok_input_micro', 'usd_per_mtok_output_micro', 'usd_per_mtok_cache_read_micro'];
// Optional. Absent and null both mean "bill the cache write at the input price". The retired
// name usd_per_mtok_cache_write_micro is not listed, so a row that still carries it is ignored.
const CACHE_WRITE_FIELDS = ['usd_per_mtok_cache_write_5m_micro', 'usd_per_mtok_cache_write_1h_micro'];
const BILLING = ['metered', 'subscription'];
// Provenance of the row's effective DATE (assumed = an inferred pin, not a claim about the price). Informational.
const BASIS = ['sourced', 'assumed'];
const MAX_PERCENT_DECODE_ROUNDS = 8;

function priceError(message) {
  const error = new Error(message);
  error.name = 'QualificationPricesError';
  return error;
}

function defaultCacheDir() {
  if (process.env.AUTOPILOT_PRICES_CACHE_DIR) return path.resolve(process.env.AUTOPILOT_PRICES_CACHE_DIR);
  return path.join(os.homedir(), '.autopilot', 'qualification-prices');
}

/** Returns a problem string, or null when `value` is an acceptable source_url. */
function sourceUrlProblem(value) {
  if (typeof value !== 'string' || value.length === 0) return 'source_url must be a non-empty string';
  if (value.includes('?') || value.includes('#')) return 'source_url must not carry a query or fragment';
  let url;
  try { url = new URL(value); } catch { return 'source_url is not a valid URL'; }
  if (url.protocol !== 'https:') return 'source_url must be https';
  // Authority: an ASCII hostname only (punycode xn-- allowed), present, no explicit port. Taken from the raw
  // string too, since new URL() strips a default :443 and normalizes whitespace and unicode away.
  if (/[\s\x00-\x1f\x7f]/.test(value)) return 'source_url must not contain whitespace or control characters';
  const authority = /^https:[/\\]{2}([^/\\]*)/i.exec(value);
  if (!authority || authority[1] === '') return 'source_url must have a host';
  if (/:\d*$/.test(authority[1]) && !authority[1].includes('@')) return 'source_url must not carry an explicit port';
  if (!/^[a-z0-9.-]+$/i.test(authority[1]) || url.hostname === '' || !/^[a-z0-9.-]+$/.test(url.hostname)) {
    return 'source_url host must be ASCII [a-z0-9.-]';
  }
  if (url.username !== '' || url.password !== '') return 'source_url must not carry userinfo';
  if (url.search !== '' || url.hash !== '') return 'source_url must not carry a query or fragment';
  // Dot-segments, checked after percent-decoding to a fixed point (%2e%2e, %252e%252e, ...).
  // Both slash spellings count, since a decoded %5c is a separator to some consumers.
  // Taken from the RAW string: new URL().pathname has already collapsed `a/../x` and `%2e%2e`. WHATWG treats a backslash as a separator, so the authority ends at `/` or `\\`.
  const rawPath = /^https:[/\\]{2}[^/\\]*(.*)$/i.exec(value);
  let text = rawPath ? rawPath[1] : url.pathname;
  for (let round = 0; ; round += 1) {
    if (round > MAX_PERCENT_DECODE_ROUNDS) return 'source_url is percent-encoded too deeply';
    const segments = text.split(/[\\/]/);
    if (segments.some((s) => s === '.' || s === '..')) return 'source_url must not contain dot-segments';
    let decoded;
    try { decoded = decodeURIComponent(text); } catch { return 'source_url has invalid percent-encoding'; }
    if (decoded === text) break;
    text = decoded;
  }
  return null;
}

function isNonEmptyString(v) { return typeof v === 'string' && v.length > 0; }
/** A real calendar day: YYYY-MM-DD that round-trips (rejects 2026-02-30, which Date.parse would roll over). */
function isDay(v) {
  const m = typeof v === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(v) : null;
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
}
/** Strict UTC timestamp YYYY-MM-DDTHH:MM:SSZ (no fraction, no offset) with a real date and a real time. */
function isUtcTimestamp(v) {
  const m = typeof v === 'string' ? /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})Z$/.exec(v) : null;
  return Boolean(m) && isDay(m[1]) && Number(m[2]) <= 23 && Number(m[3]) <= 59 && Number(m[4]) <= 59;
}

/**
 * Validate a parsed prices document. Throws QualificationPricesError on the first problem:
 * the whole document is refused, never partially accepted.
 */
function validatePrices(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw priceError('prices document must be a JSON object');
  if (doc.schema !== PRICES_SCHEMA_ID) throw priceError(`prices schema must be "${PRICES_SCHEMA_ID}"`);
  if (!isUtcTimestamp(doc.generated_at)) {
    throw priceError('generated_at must be a real UTC timestamp YYYY-MM-DDTHH:MM:SSZ');
  }
  if (doc.stale_after_days !== undefined && !(Number.isSafeInteger(doc.stale_after_days) && doc.stale_after_days > 0)) {
    throw priceError('stale_after_days must be a positive integer');
  }
  if (!Array.isArray(doc.rows)) throw priceError('rows must be an array');
  const seen = new Set();
  doc.rows.forEach((row, i) => {
    const at = `rows[${i}]`;
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw priceError(`${at} must be an object`);
    for (const k of ['engine', 'runner', 'model']) {
      if (!isNonEmptyString(row[k])) throw priceError(`${at}.${k} must be a non-empty string`);
    }
    if (row.model_ref !== undefined && typeof row.model_ref !== 'string') throw priceError(`${at}.model_ref must be a string`);
    for (const f of PRICE_FIELDS) {
      const v = row[f];
      if (v === null) continue;
      if (!(typeof v === 'number' && Number.isSafeInteger(v) && v >= 0)) {
        throw priceError(`${at}.${f} must be a non-negative integer (below 2^53) or null`);
      }
    }
    for (const f of CACHE_WRITE_FIELDS) {
      const v = row[f];
      if (v === undefined || v === null) continue;
      if (!(typeof v === 'number' && Number.isSafeInteger(v) && v >= 0)) {
        throw priceError(`${at}.${f} must be a non-negative integer (below 2^53) or null`);
      }
    }
    if (!BILLING.includes(row.billing)) throw priceError(`${at}.billing must be metered or subscription`);
    if (!BASIS.includes(row.effective_basis)) throw priceError(`${at}.effective_basis must be sourced or assumed`);
    if (!isDay(row.effective)) throw priceError(`${at}.effective must be a real YYYY-MM-DD date`);
    if (!isDay(row.verified)) throw priceError(`${at}.verified must be a YYYY-MM-DD date`);
    const problem = sourceUrlProblem(row.source_url);
    if (problem) throw priceError(`${at}: ${problem}`);
    const key = seatKey(row.engine, row.runner, row.model);
    if (seen.has(key)) throw priceError(`${at} duplicates seat ${row.engine}/${row.runner}/${row.model}`);
    seen.add(key);
  });
  return doc;
}

function seatKey(engine, runner, model) {
  return JSON.stringify([engine, runner, model]);
}

function parsePrices(body) {
  let doc;
  try {
    preflightJsonSource(body, 'prices document');
    doc = JSON.parse(body);
  } catch (err) {
    // The preflight rejects an unsafe integer literal (2^53 and above, UNSUPPORTED_JSON_NUMBER)
    // before a field check can name rows[i].<field>. Any such integer literal falls through to
    // validatePrices. Every other preflight rejection (duplicate keys, fractional lossy
    // literals) keeps its original error.
    if (err && err.code === 'UNSUPPORTED_JSON_NUMBER' && /lossy numeric literal "-?\d+"/.test(String(err.message))) {
      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch (parseErr) {
        throw priceError(`prices document is not valid JSON (${parseErr.message})`);
      }
      validatePrices(parsed);
    }
    throw priceError(`prices document is not valid JSON (${err.message})`);
  }
  return validatePrices(doc);
}

/** Index rows by exact (engine, runner, model). */
function indexPrices(doc) {
  const map = new Map();
  for (const row of doc.rows) map.set(seatKey(row.engine, row.runner, row.model), row);
  return map;
}

/**
 * Unit price in micro-USD per Mtok (input + output) for one seat, or null when unknown.
 * Known = an exact row (rows in a cache already passed validation: https source_url, verified date)
 * whose input and output are both non-null (cache_read may be null). Unknown otherwise, never 0.
 * `effective_basis` says how the price's EFFECTIVE DATE was pinned (sourced|assumed), not where the
 * price came from, so it is informational only and never affects the price or the order.
 * A subscription row uses its retail-converted price (shared quota is not free).
 */
function priceMicro(index, seat) {
  if (!index || !seat) return null;
  const row = index.get(seatKey(seat.engine, seat.runner, seat.model || seat.engine));
  if (!row) return null;
  const inp = row.usd_per_mtok_input_micro;
  const out = row.usd_per_mtok_output_micro;
  if (typeof inp !== 'number' || typeof out !== 'number') return null;
  return inp + out;
}

/** Sort key: known price ascending, unknown last (same semantics as engine-scorecard costSortValue). */
function sortValue(index, seat) {
  const p = priceMicro(index, seat);
  return p === null ? Infinity : p;
}

function pricesFile(cacheDir, digest) {
  return path.join(cacheDir, digest, 'prices.json');
}

/** Persist a validated document: <cache>/<digest>/prices.json plus current.json. Atomic renames. */
function writeCache(cacheDir, body, bytes, doc, origin, nowIso) {
  const root = path.resolve(cacheDir);
  feed.assertOutsideGit(root, 'qualification prices cache');
  const digest = feed.sha256(bytes);
  const dir = path.join(root, digest);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = pricesFile(root, digest);
  if (!fs.existsSync(file)) {
    const tmp = `${file}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, bytes, { mode: 0o600 });
    fs.renameSync(tmp, file);
  }
  const manifest = {
    schema_version: 1,
    digest,
    origin,
    fetched_at: nowIso,
    generated_at: doc.generated_at,
    stale_after_days: doc.stale_after_days === undefined ? null : doc.stale_after_days,
    n_rows: doc.rows.length,
  };
  const current = path.join(root, 'current.json');
  const tmp = `${current}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, current);
  return manifest;
}

/**
 * Fetch, validate, cache. A rejected document leaves the previous cache untouched (the throw
 * happens before any write).
 */
async function fetchPrices(from, { cacheDir = defaultCacheDir(), fetchImpl = globalThis.fetch, now = new Date().toISOString() } = {}) {
  const { body, bytes, origin } = await feed.readFeedSource(from, { fetchImpl });
  const doc = parsePrices(body);
  const previous = feed.readCurrentManifest(cacheDir);
  const manifest = writeCache(cacheDir, body, bytes, doc, origin, now);
  return { manifest, changed: previous ? previous.digest !== manifest.digest : null };
}

/**
 * Read the current cache synchronously (no network). Re-validates the stored bytes and checks
 * their digest. Returns null when there is no usable cache.
 */
function readCache(cacheDir = defaultCacheDir()) {
  try {
    const root = path.resolve(cacheDir);
    const manifest = feed.readCurrentManifest(root);
    if (!manifest || !/^[0-9a-f]{64}$/.test(String(manifest.digest))) return null;
    const bytes = fs.readFileSync(pricesFile(root, manifest.digest));
    if (feed.sha256(bytes) !== manifest.digest) return null;
    const doc = parsePrices(bytes.toString('utf8'));
    return { manifest, doc, index: indexPrices(doc) };
  } catch {
    return null;
  }
}

const ATTEMPT_FILE = 'last-attempt';

/** Stamp the start of a fetch attempt (best effort; a failure to stamp never blocks the fetch). */
function recordAttempt(cacheDir = defaultCacheDir()) {
  try {
    const root = path.resolve(cacheDir);
    feed.assertOutsideGit(root, 'qualification prices cache');
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(root, ATTEMPT_FILE), `${new Date().toISOString()}\n`, { mode: 0o600 });
  } catch { /* advisory */ }
}

/** Epoch ms of the newest of: last successful fetch, last attempt. null when neither exists. */
function lastActivityMs(cacheDir = defaultCacheDir()) {
  const times = [];
  const manifest = feed.readCurrentManifest(path.resolve(cacheDir));
  if (manifest && Number.isFinite(Date.parse(manifest.fetched_at))) times.push(Date.parse(manifest.fetched_at));
  try {
    const t = Date.parse(fs.readFileSync(path.join(path.resolve(cacheDir), ATTEMPT_FILE), 'utf8').trim());
    if (Number.isFinite(t)) times.push(t);
  } catch { /* none */ }
  return times.length ? Math.max(...times) : null;
}

const DAY_S = 24 * 3600;

/**
 * Freshness. Staleness of a row is verified + stale_after_days (the publisher's number); with no
 * stale_after_days the metrics default applies. Warnings only: stale prices are still served.
 */
function describeFreshness(cache, nowIso) {
  if (!cache) return { present: false, warnings: ['no price cache: ladder keeps its current ordering (run: node scripts/qualification-prices.js fetch)'] };
  const { manifest, doc } = cache;
  const maxAgeS = doc.stale_after_days ? doc.stale_after_days * DAY_S : metrics.DEFAULT_MAX_AGE_S;
  const ages = metrics.describeAges(manifest, nowIso, { maxAgeS });
  const nowMs = Date.parse(nowIso);
  const staleRows = doc.rows.filter((r) => (nowMs - Date.parse(`${r.verified}T00:00:00Z`)) / 1000 > maxAgeS);
  const warnings = ages.warnings.slice();
  if (staleRows.length > 0) {
    warnings.push(`${staleRows.length} of ${doc.rows.length} rows verified more than ${Math.round(maxAgeS / DAY_S)} days ago: still used for ordering`);
  }
  return {
    present: true,
    labels: ages.labels,
    fetch_age_s: ages.fetch_age_s,
    producer_age_s: ages.producer_age_s,
    max_age_s: maxAgeS,
    stale_rows: staleRows.length,
    warnings,
  };
}

module.exports = {
  PRICES_SCHEMA_ID,
  DEFAULT_PRICES_URL,
  defaultCacheDir,
  sourceUrlProblem,
  validatePrices,
  parsePrices,
  indexPrices,
  priceMicro,
  sortValue,
  fetchPrices,
  recordAttempt,
  lastActivityMs,
  readCache,
  describeFreshness,
};
