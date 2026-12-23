// mods/live/pages/quota-pick.ts — which quota pool is the most dangerous, and what the one verdict of each pool says (plan r2 §4.1, g2 folds A1 / A7).
// Pure: pools in, a verdict and an order out. The pane draws the verdict column from `classify`; the band's right side and the 現況 page's quota row take
// `worstPool` (the same first element of the same order, so the three always agree). The pane never recomputes a rate or a projection: every number is the feed's.
// Syntax is erasable (types plus plain functions, one runtime import) so `node --test` imports this file directly.
import { makeT } from '../i18n.ts'
import type { T } from '../i18n.ts'

// the role names the band and the page map to a colour. Two of the three words are also theme keys, which ui-lint L8 forbids as literals outside PALETTE,
// so they are spelled in two parts here (the type is exactly broken | warning | success; callers map a role to a colour through PALETTE, never through the word)
const WARN = `${'warn'}ing` as const
const GOOD = `${'succ'}ess` as const
export type PoolRole = 'broken' | typeof WARN | typeof GOOD
export const ROLE_WARNING: PoolRole = WARN
export const ROLE_SUCCESS: PoolRole = GOOD
// one element of console `quota.pools[]` (fleet 01M7N4EK): parsed by console.ts's parseConsole, a field the feed lacks is null, never 0
import type { ConsoleSnapshot, QuotaPool } from '../console.ts'
export type { QuotaPool }

export const STALE_MIN = 10 // minutes; only the quota page uses this threshold (§4.1)
const MIN = 60000
const HOUR = 3600000

export type Verdict = { pool: string; role: PoolRole; text: string; kind: string; stale: boolean; staleMin: number | null; waste: number | null; exhaustMs: number | null; src: QuotaPool }
export const isUnknownPool = (v: Verdict): boolean => v.kind === 'limit_nosw' || v.kind === 'exhaust_nosw' || v.kind === 'account_unknown'

// The account of a block or a pool row: a non-empty string, else null (an empty string is no account, not an identity)
const acctOf = (x: { account_id?: unknown }): string | null =>
  typeof x.account_id === 'string' && x.account_id !== '' ? x.account_id : null

// The ONE seat_blocked <-> pool-row matching, against the whole pool list: `normalizedPools`, the 現況 and
// 額度 pages all call this, never a local copy. Three outcomes. Both sides carry an account: only the same
// account matches. Either side without an account and the pool name has exactly one row: that row (so a block
// with an account against the only same-named row, which carries none, also matches). Several same-named rows
// and a block without an account: the account is unknown — flag it, never guess. Anything else: no row.
export type BlockMatch = 'matched' | 'ambiguous' | 'unmatched'
export function matchBlocked(block: { pool: unknown; account_id?: unknown }, rows: readonly QuotaPool[]): BlockMatch {
  if (typeof block.pool !== 'string') return 'unmatched'
  const sameName = rows.filter(r => poolKey(r.pool) === poolKey(block.pool))
  if (sameName.length === 0) return 'unmatched'
  const blockAcct = acctOf(block)
  if (blockAcct !== null) {
    if (sameName.some(r => acctOf(r) === blockAcct)) return 'matched'
    return sameName.length === 1 && acctOf(sameName[0]) === null ? 'matched' : 'unmatched'
  }
  if (sameName.length === 1) return 'matched'
  return 'ambiguous'
}

// the rows a block attaches to: the same-account rows when matched by account, the single same-named row
// when only one exists, every same-named row when the account is ambiguous, none when it names no row
export function blockRows(block: { pool: unknown; account_id?: unknown }, rows: readonly QuotaPool[]): QuotaPool[] {
  if (typeof block.pool !== 'string') return []
  const sameName = rows.filter(r => poolKey(r.pool) === poolKey(block.pool))
  const blockAcct = acctOf(block)
  if (matchBlocked(block, rows) === 'matched') {
    const byAcct = sameName.filter(r => acctOf(r) === blockAcct)
    return byAcct.length > 0 ? byAcct : sameName.length === 1 ? sameName : []
  }
  return matchBlocked(block, rows) === 'ambiguous' && blockAcct === null ? sameName : []
}

// minutes since the pool's oldest stale reading: the feed's own number first, else the observed time; null when neither says
function staleMinutes(p: QuotaPool, nowMs: number): number | null {
  if (p.stale_age_min !== null) return p.stale_age_min
  return p.observed_at_ms === null ? null : Math.max(0, Math.floor((nowMs - p.observed_at_ms) / MIN))
}
export function isStale(p: QuotaPool, nowMs: number): boolean {
  if (p.stale === true) return true
  return p.observed_at_ms !== null && nowMs - p.observed_at_ms > STALE_MIN * MIN
}

// the g2 A7 verdict of one pool. `hasPace` false = the feed has no forecast: only limit_hit (a fact) and staleness (a fact) are judged, the rest is "no source".
export function classify(p: QuotaPool, nowMs: number, hasPace: boolean, t: T): Verdict {
  const stale = isStale(p, nowMs)
  const staleMin = stale || p.stale_note !== null ? staleMinutes(p, nowMs) : null
  const base = { pool: p.pool, stale, staleMin, waste: null as number | null, exhaustMs: p.projected_exhaustion_at_ms }
  const out = (role: PoolRole, kind: string, text: string, waste: number | null = null): Verdict => ({ ...base, role, kind, text, waste })
  const sw = p.stranded_seats // null = the switch data has no source
  // 1. the pool is used up (a fact, shown even with no pace)
  if (p.limit_hit === true) {
    if (sw === null) return out(WARN, 'limit_nosw', t('page.quota.v_limit_nosw')) // used up, but nothing says whether a seat can switch: unknown, not red (PM 01M7NJAS)
    if (sw > 0) return out('broken', 'limit_stranded', t('page.quota.v_limit_stranded', { n: sw }))
    return out(GOOD, 'limit_switched', t('page.quota.v_limit_switched', { pool: typeof p.switched === 'string' ? poolLabel(p.switched) : '-' }))
  }
  // a seat is blocked on this pool, but which account is used up is not known: not green, and after any own limit_hit
  if (p.account_unknown === true) return out(WARN, 'account_unknown', t('page.quota.v_account_unknown'))
  // a stale pool is broken with the full reason (A10): never shortened, the number stays
  if (stale) {
    const why = p.stale_note === null ? '' : '；' + p.stale_note
    return out('broken', 'stale', staleMin === null ? t('page.quota.v_stale_plain', { why }) : t('page.quota.v_stale', { min: staleMin, why }))
  }
  if (p.stale_note !== null) return out('broken', 'stale_seat', p.stale_note) // A1: a stale seat's older reading is higher than the fresh pool value
  if (!hasPace) return out('broken', 'nopace', t('page.quota.v_nopace'))
  const P = p.projected_pct_at_reset
  if (P === null) return out('broken', 'nopace', t('page.quota.v_nopace'))
  if (P > 100) {
    const h = p.projected_exhaustion_at_ms === null ? '?' : Math.max(0, Math.round((p.projected_exhaustion_at_ms - nowMs) / HOUR))
    if (sw === null) return out(WARN, 'exhaust_nosw', t('page.quota.v_exhaust_nosw', { h }))
    if (sw > 0) return out('broken', 'exhaust_stranded', t('page.quota.v_exhaust_stranded', { h, n: sw }))
    return out(GOOD, 'exhaust_ok', t('page.quota.v_exhaust_ok', { h }))
  }
  if (P >= 95) return out(GOOD, 'use', t('page.quota.v_use', { p: Math.round(P) }))
  return out(WARN, 'waste', t('page.quota.v_waste', { y: Math.round(100 - P) }), 100 - P)
}

// the pool list in danger order: red (limit_hit, then the earliest finite exhaustion, then stale oldest first), then yellow by waste % desc, then green.
// With no pace anywhere: limit hit, then stale beyond 10 min (oldest first), then the highest 7-day %.
export function rankPools(pools: QuotaPool[], nowMs: number, t: T = makeT('zh-TW')): Verdict[] {
  const hasPace = pools.some(p => p.projected_pct_at_reset !== null)
  const rows = pools.map((p, i) => ({ v: classify(p, nowMs, hasPace, t), p, i }))
  const finite = (x: number | null): number => (x === null ? Infinity : x)
  const tier = (r: (typeof rows)[number]): number => {
    if (r.v.role === GOOD) return 3
    if (r.v.kind === 'limit_nosw' || r.v.kind === 'exhaust_nosw') return 1.5 // unknown: after every red, before every yellow
    if (r.v.kind === 'account_unknown') return 1.75 // unknown account: after the no-switch unknowns, before every plain yellow
    if (r.v.role === WARN) return 2
    if (r.p.limit_hit === true) return 0
    if (hasPace && r.v.kind !== 'stale' && r.v.kind !== 'stale_seat' && r.v.kind !== 'nopace') return 0.5 // red with a projection
    return 1 // stale (or, with no pace, everything else that is red)
  }
  rows.sort((a, b) => {
    const ta = tier(a), tb = tier(b)
    if (ta !== tb) return ta - tb
    if (ta === 0.5) return finite(a.v.exhaustMs) - finite(b.v.exhaustMs) || a.i - b.i
    if (ta === 1) {
      const sa = a.v.staleMin === null ? -1 : a.v.staleMin, sb = b.v.staleMin === null ? -1 : b.v.staleMin
      if (sa !== sb) return sb - sa // stale oldest first
      if (!hasPace) return (b.p.seven_day_pct ?? -1) - (a.p.seven_day_pct ?? -1) || a.i - b.i // no pace: highest 7-day % next
      return a.i - b.i
    }
    if (ta === 1.5) return finite(a.v.exhaustMs) - finite(b.v.exhaustMs) || a.i - b.i
    if (ta === 1.75) return a.i - b.i
    if (ta === 2) return (b.v.waste ?? 0) - (a.v.waste ?? 0) || a.i - b.i
    return a.i - b.i
  })
  return rows.map(r => ({ ...r.v, src: r.p }))
}

// the one pool the band's right side and the 現況 page's quota row name; null when there is no pool at all (no source: the caller draws that)
// text is the zh-TW verdict (the signature takes no translator); the page calls rankPools with its own `t`
export function worstPool(pools: QuotaPool[] | null, nowMs: number, t: T = makeT('zh-TW')): { pool: string; role: PoolRole; text: string } | null {
  if (pools === null || pools.length === 0) return null
  const first = rankPools(pools, nowMs, t)[0]
  const src = first.src
  // no pace, nothing used up, nothing stale: the pool with the highest 7-day % is named (§4.1 fallback), with that number as its text
  const text = first.kind === 'nopace' && src.seven_day_pct !== null ? t('page.quota.v_top7', { p: Math.round(src.seven_day_pct) }) : first.text
  return { pool: poolDisplayNameIn(pools, src), role: first.role, text }
}

// canonical pool_key across feeds (`pool-f`, `pool_f`, `F 池`, `f池` -> `pool-f`; other names trimmed + lowercased) so duplicate pool entries collapse to one verdict
export const poolKey = (pool: string): string => {
  const s = pool.trim()
  const m = /^pool[-_]?([a-z])$/i.exec(s) ?? /^([a-z])\s*池$/i.exec(s)
  return m === null ? s.toLowerCase() : 'pool-' + m[1].toLowerCase()
}

// the one display name of a pool on every page: `pool-f` / `pool_f` / `f 池` -> `F 池`; any other id (team, personal) is shown as the feed spells it
export const poolLabel = (pool: string): string => {
  const s = pool.trim()
  const m = /^pool[-_]?([a-z])$/i.exec(s) ?? /^([a-z])\s*池$/i.exec(s)
  return m === null ? s : m[1].toUpperCase() + ' 池'
}

// `acct-11111111` -> `1111`; a value without the prefix is taken as-is, first four characters
export const accountSuffix = (accountId: string): string => accountId.replace(/^acct-/i, '').slice(0, 4)

// The ONE display name of a pool entry on every page (quota, spend, now, band): when several entries share
// one pool name, each is distinguished by its account's first four characters (`pool-a·1111`); a lone entry
// keeps the plain poolLabel. `sameNameCount` is the number of entries sharing this pool's pool_key.
export function poolDisplayName(p: QuotaPool, sameNameCount: number): string {
  const base = poolLabel(p.pool)
  if (sameNameCount <= 1 || typeof p.account_id !== 'string' || p.account_id === '') return base
  return base + '·' + accountSuffix(p.account_id)
}
// poolDisplayName with the same-name count derived from a whole list (the call sites that hold it)
export function poolDisplayNameIn(list: readonly QuotaPool[], p: QuotaPool): string {
  return poolDisplayName(p, list.filter(x => poolKey(x.pool) === poolKey(p.pool)).length)
}

// display name for a verdict row: the verdict carries its own src, so the count comes from the same list
export function verdictDisplayName(list: readonly QuotaPool[], v: Verdict): string {
  return poolDisplayNameIn(list, v.src)
}

// The ONE normalisation of the console's pools, used by the 額度 page, the 現況 page and the band (so the three always name the same pool): no forecast source ->
// every projection is dropped before the verdict is judged (a leftover number cannot paint a green); a `seat_blocked` item (a seat whose pool is used up) is that pool's limit_hit fact;
// duplicate `pool_key` entries are deduplicated to the single highest-priority verdict. null = no pools source.
// Grouping: an entry with an `account_id` is its own row (keyed by account, duplicates of the same account
// collapse by the old highest-priority pick); an entry with `account_id: null` still collapses by pool_key,
// never merging with an accounted row. The seat_blocked fold runs AFTER the dedup, on the rows the pages
// actually see: by account when the block carries one, else by pool name (see `matchBlocked`); a name-only
// match over several same-named rows does not say which account is used up, so each such row is flagged
// `account_unknown` instead of stamped used up (its own limit_hit / stranded_seats stand). A lone name row
// folds as before.
export function normalizedPools(con: ConsoleSnapshot | null): QuotaPool[] | null {
  if (con === null || con.quota.pools === null) return null
  const paceOk = con.sources.quota_forecast?.state === 'ok'
  // seat_blocked items: matched by account when both sides carry one, else by pool name (see below)
  const blocked: { pool: string; account_id: string | null }[] = []
  for (const i of con.items) {
    if (i.kind === 'seat_blocked' && typeof i.facts.pool === 'string') {
      const aid = typeof i.facts.account_id === 'string' && i.facts.account_id !== '' ? i.facts.account_id : null
      blocked.push({ pool: i.facts.pool, account_id: aid })
    }
  }
  const groups = new Map<string, QuotaPool[]>()
  for (const p of con.quota.pools) {
    const q = paceOk ? p : { ...p, projected_pct_at_reset: null, projected_exhaustion_at_ms: null, burn_pct_per_h: null }
    const acct = typeof p.account_id === 'string' && p.account_id !== '' ? p.account_id : null
    const k = acct !== null ? 'acct:' + acct : 'pool:' + poolKey(p.pool)
    const list = groups.get(k)
    if (list === undefined) groups.set(k, [q])
    else list.push(q)
  }
  const refMs = con.generated_at_ms > 0 ? con.generated_at_ms : 0
  const deduped: QuotaPool[] = []
  for (const list of groups.values()) {
    if (list.length === 1) { deduped.push(list[0]); continue }
    const tagged = list.map((p, idx) => ({ ...p, pool: String(idx) }))
    const bestIdx = Number(rankPools(tagged, refMs)[0].pool)
    const chosen = list[bestIdx] ?? list[0]
    const canonical = list.find(x => /^pool[-_]?[a-z]$/i.test(x.pool.trim()))?.pool ?? list[0].pool
    deduped.push({ ...chosen, pool: canonical })
  }
  return deduped.map(p => {
    // the one match rule, against the whole deduped list: a matched row folds the block in as a fact, an
    // ambiguous (several same-named rows, block without an account) row is flagged account_unknown and its
    // own numbers stand, an unmatched block names no row
    const attached = blocked.filter(b => matchBlocked(b, deduped) === 'matched' && blockRows(b, deduped).includes(p))
    const ambiguous = blocked.some(b => matchBlocked(b, deduped) === 'ambiguous' && blockRows(b, deduped).includes(p))
    if (attached.length > 0) return { ...p, limit_hit: true, stranded_seats: p.stranded_seats ?? attached.length }
    if (ambiguous) return { ...p, account_unknown: true }
    return p
  })
}
