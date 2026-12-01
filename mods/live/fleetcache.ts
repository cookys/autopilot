// mods/live/fleetcache.ts — a per-host result cache for the band's fleet CLI reads (`fleet tasks --tree --json`, `fleet pm status --json`, `fleet console --json`).
// Every seat ran its own copy of the same command per feed TTL, so N seats meant N fleet starts per interval (6 seats measured: 300 spawns / 10 min). This module
// shares ONE result per distinct argv across all seats of a host: the first seat to refresh runs the command single-flight under flock, the others wait on the lock
// and read the cached result. A result is reused for FLEETCACHE_TTL_MS (30 s = the shortest feed TTL); every command that really runs gets `nice -n 10` so the
// band's reads never fight the interactive work for the CPU (hangar M-task 01M8RDFZQ, PM 01M8RD8EV1).
//
// The four-way split of the single-flight run (plan 2026-12-01-band-fleet-cache, review generation 1):
//   flock -n -o -E 204 <lock> nice -n 10 <argv...>
//   exit 0        → winner: the child ran; the result is kept and written to the cache (tmp + mv, the atomic swap the host can do)
//   exit 204      → loser: bounded wait (flock -w 8), then read the cache at any age; no cache after the wait → a skipped tick: no second fleet start, no throw
//   exit 64..78   → flock's own failure (sysexits): degrade to one direct run, still `nice -n 10`
//   anything else → the child itself failed: report as-is, no cache write, no stale read, no retry
//
// Pure and injected: run / readText / writeText / stat / clock / envGet / nonce. register.ts adapts the host $ API. The mod sandbox has no node:fs and no
// rename or unlink — the tmp swap and the cleanup go through the same argv exec path as the fleet reads. A corrupt cache entry reads as a miss and the next
// refresh's mv overwrites it — no retire write (writeText would follow a symlink planted in the cache dir; review generation 2). The cache lives only under
// XDG_RUNTIME_DIR (0700 per systemd; the dir is created -m 700): without a usable XDG path the cache is off and runs go direct — no /tmp fallback, whose
// pre-planted directory the sandbox stat (kind and link only, no owner or mode fields) could not re-verify (B122). Nothing in this file throws: on any
// failure the caller gets a well-formed result and the feed keeps its last-good snapshot. Syntax is erasable, so `node` imports this file directly.

export const FLEETCACHE_SCHEMA = 'autopilot.fleetcache/1'
export const FLEETCACHE_TTL_MS = 30_000 // = the shortest feed TTL (fleet.ts FLEET_TTL_MS, v74/feeds.ts V74_FEED_TTL_MS); measured: 30 s → ~0.2 spawns per seat-minute, 10 s → 0.6
export const FLEETCACHE_MAX_BYTES = 8 * 1024 * 1024 // a result over this is returned but not cached; measured: `fleet console --json` stdout ~5.2 MB, so 4 MiB never cached it (every tick re-ran)
const LOCK_WAIT_S = 8 // the loser's bounded wait for the winner, seconds (flock -w takes seconds)
const FLOCK_CONFLICT = 204 // the exit code `-E 204` hands back when another holder is running
const SYSEXITS_MIN = 64 // sysexits.h: flock's own failures (usage, unavailable, ...), not the child's
const SYSEXITS_MAX = 78
const TOOL_TIMEOUT_MS = 2_000 // mkdir / mv / rm — trivial coreutils
const WAIT_TIMEOUT_MS = 10_000 // the loser's flock -w run: LOCK_WAIT_S plus margin
const DIR_NAME = 'autopilot-band-fleet'

export type RunResult = { exitCode: number; stdout: string; stderr?: string }
export type StatResult = { kind: string; isLink: boolean }

export type FleetCacheDeps = {
  run: (argv: readonly string[], timeoutMs: number) => Promise<RunResult> // the host exec path (argv, no shell), also used for mkdir / mv / rm / flock
  readText: (path: string) => Promise<string | null> // null on any error, missing file included
  writeText: (path: string, text: string) => Promise<void>
  stat: (path: string) => Promise<StatResult | null> // null on any error
  clock: () => Promise<number> // epoch ms — the session's clock, so tests that move it move the cache's TTL with it
  envGet: (name: string) => Promise<string | undefined>
  nonce: () => string // unique per call, for the tmp names
}

export type FleetCache = {
  // The cached shape of a feed's runner: same result contract, one shared fleet start per argv per TTL per host.
  run: (argv: readonly string[], timeoutMs: number) => Promise<RunResult>
  // B121: put a fresh result into the cache without running anything — for a run that already happened outside the cache
  // (the kreview decision write's forced list refresh). Never throws; silently skips a result that must not be cached.
  writeThrough: (argv: readonly string[], result: RunResult) => Promise<void>
}

type CacheEntry = { schema: string; key: string; at_ms: number; ttl_ms: number; stdout: string }

// The cache dir is resolved once and remembered: XDG_RUNTIME_DIR only (B122 — no /tmp fallback); without a usable XDG path the cache is off.
export function makeFleetCache(deps: FleetCacheDeps): FleetCache {
  let dirState: 'unknown' | 'ok' | 'no' = 'unknown'
  let dirPath: string | null = null
  const ensureDir = async (): Promise<string | null> => {
    if (dirState === 'ok') return dirPath
    if (dirState === 'no') return null
    const xdg = await deps.envGet('XDG_RUNTIME_DIR').catch(() => undefined)
    const clean = typeof xdg === 'string' ? xdg.trim() : ''
    // no /tmp fallback (B122): the sandbox stat exposes no owner/mode fields, so a pre-planted /tmp directory could not be
    // re-verified — without a usable XDG path the cache is simply off and every run goes direct
    if (!clean.startsWith('/') || clean.split('/').includes('..')) { dirState = 'no'; return null }
    const base = clean + '/' + DIR_NAME
    try {
      await deps.run(['mkdir', '-p', '-m', '700', base], TOOL_TIMEOUT_MS)
      const st = await deps.stat(base)
      if (st === null || st.kind !== 'dir' || st.isLink) { dirState = 'no'; return null } // the engine's kind vocabulary is 'file' / 'dir'
    } catch (_e) {
      dirState = 'no'
      return null
    }
    dirState = 'ok'
    dirPath = base
    return base
  }
  // FNV-1a over the exact argv, plus a readable prefix: one cache file and one lock per distinct command (the console's argv carries its ingest-from state, so
  // different ingest values never share an entry).
  const keyOf = (argv: readonly string[]): string => {
    const flat = argv.join(' ')
    let h = 2166136261
    for (let i = 0; i < flat.length; i++) {
      h ^= flat.charCodeAt(i)
      h = Math.imul(h, 16777619) >>> 0
    }
    const prefix = flat.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 48)
    return (prefix === '' ? 'empty' : prefix) + '-' + h.toString(36)
  }
  const readCache = async (path: string, key: string, maxAgeMs: number | null): Promise<string | null> => {
    const text = await deps.readText(path).catch(() => null)
    if (text === null || text === '') return null
    let rec: CacheEntry | null = null
    try {
      const parsed: unknown = JSON.parse(text)
      if (parsed !== null && typeof parsed === 'object') rec = parsed as CacheEntry
    } catch (_e) {
      rec = null
    }
    const ok = rec !== null && rec.schema === FLEETCACHE_SCHEMA && rec.key === key && typeof rec.at_ms === 'number' &&
      Number.isFinite(rec.at_ms) && typeof rec.stdout === 'string' && rec.stdout.length <= FLEETCACHE_MAX_BYTES
    if (!ok) return null // corrupt: a miss for everyone; the next refresh's mv overwrites it (no retire write — writeText follows a symlink planted in the dir)
    // stale is a miss but NOT a retire: the loser's post-wait read accepts any age, so an expired entry must survive for it
    const age = (await deps.clock()) - rec.at_ms
    if (age < 0 || (maxAgeMs !== null && age >= maxAgeMs)) return null
    return rec.stdout
  }
  const run: (argv: readonly string[], timeoutMs: number) => Promise<RunResult> = async (argv, timeoutMs) => {
    const key = keyOf(argv)
    const dir = await ensureDir()
    if (dir === null) return direct(deps, argv, timeoutMs)
    const dest = dir + '/cache-' + key + '.json'
    const hit = await readCache(dest, key, FLEETCACHE_TTL_MS).catch(() => null)
    if (hit !== null) return { exitCode: 0, stdout: hit }
    const lock = dir + '/lock-' + key
    let r: RunResult | null = null
    try {
      r = await deps.run(['flock', '-n', '-o', '-E', String(FLOCK_CONFLICT), lock, 'nice', '-n', '10', ...argv], timeoutMs + WAIT_TIMEOUT_MS)
    } catch (_e) {
      r = null // flock itself could not start: degrade below
    }
    if (r !== null && r.exitCode === FLOCK_CONFLICT) {
      // loser: wait for the winner's lock — the lock covers only the child, the winner's cache write lands just after release, so this read can still miss
      // (a skipped tick; the next tick hits) — then read at any age
      try { await deps.run(['flock', '-w', String(LOCK_WAIT_S), lock, 'true'], WAIT_TIMEOUT_MS) } catch (_e) { /* a timeout still leaves the read below */ }
      const waited = await readCache(dest, key, null).catch(() => null)
      if (waited !== null) return { exitCode: 0, stdout: waited }
      return { exitCode: 1, stdout: '', stderr: 'fleetcache: lock held and no cached result yet, tick skipped' }
    }
    if (r !== null && r.exitCode !== 0 && r.exitCode >= SYSEXITS_MIN && r.exitCode <= SYSEXITS_MAX) r = null
    if (r === null) return direct(deps, argv, timeoutMs) // flock unusable (missing binary, sandbox) or its own sysexits failure: one direct run
    if (r.exitCode !== 0) return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr }
    await store(dir, key, r.stdout)
    return r
  }
  // The winner's atomic write (tmp + mv), shared with writeThrough; an oversize stdout is not stored. A failed write leaves
  // no entry — the next tick re-runs the command and rewrites.
  const store = async (dir: string, key: string, stdout: string): Promise<void> => {
    if (stdout.length > FLEETCACHE_MAX_BYTES) return
    const tmp = dir + '/cache-' + key + '.' + deps.nonce() + '.tmp'
    const entry: CacheEntry = { schema: FLEETCACHE_SCHEMA, key, at_ms: await deps.clock(), ttl_ms: FLEETCACHE_TTL_MS, stdout }
    try {
      await deps.writeText(tmp, JSON.stringify(entry))
      await deps.run(['mv', '-f', tmp, dir + '/cache-' + key + '.json'], TOOL_TIMEOUT_MS)
    } catch (_e) {
      try { await deps.run(['rm', '-f', tmp], TOOL_TIMEOUT_MS) } catch (_e2) { /* the tmp name is unique; a leftover is harmless in the runtime dir */ }
    }
  }
  // B121: the kreview decision write and its forced list refresh run outside the cache (a write is never served from a cache
  // hit); writeThrough puts the fresh list back so the OTHER seats' next tick within the TTL reads the post-decision list
  // instead of one up to 30 s stale. Same never-throw contract as run.
  const writeThrough = async (argv: readonly string[], result: RunResult): Promise<void> => {
    if (result.exitCode !== 0) return
    const dir = await ensureDir()
    if (dir === null) return
    await store(dir, keyOf(argv), result.stdout)
  }
  return { run, writeThrough }
}

// One direct run, still nice; only a nice that cannot even start falls back to the bare argv. Used when the cache dir is unusable and as the flock degradation.
async function direct(deps: FleetCacheDeps, argv: readonly string[], timeoutMs: number): Promise<RunResult> {
  try {
    return await deps.run(['nice', '-n', '10', ...argv], timeoutMs)
  } catch (_e) {
    // even the bare run can reject (spawn-level failure, e.g. fd exhaustion): a well-formed nonzero
    // result keeps the never-throw feed contract (R4) — review g4 [direct-fallback-can-reject]
    return await deps.run(argv, timeoutMs).catch(() => ({ exitCode: 1, stdout: '', stderr: 'fleetcache: spawn failed' }))
  }
}
