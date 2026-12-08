// mods/live/consolefeed.ts — the console mode's data source (operator console, 指揮 page): the snapshot `fleet console --json` prints (schema fleet.console/1), refreshed
// at most once a minute, with the file the courier keeps (~/.local/state/fleet/console.json, the same JSON written every 60 s) as the fallback when the command fails.
// Pure like fleet.ts: the runner, the file reader, the parser and the clock are injected (register.ts passes `$.process.run`, `$.fs.read` and parseConsole), nothing is
// spawned or read while drawing, and a failure never throws. Syntax is erasable, so `node` imports this file directly.
import type { ConsoleSnapshot } from './console'

// optional `.claude/console.json` key `ingest_from` ("<address>=pace ..."): only tokens matching INGEST_FROM_TOKEN are kept and passed via
// `env FLEET_CONSOLE_INGEST_FROM=<value>` as ONE argv element (never split on spaces); absent or no valid token runs plain `fleet console --json`
export const INGEST_FROM_TOKEN = /^[a-z0-9._-]+\/[a-z0-9._-]+\/[a-z0-9._-]+=[a-z]+$/
export const CONSOLE_ARGV = ['fleet', 'console', '--json'] as const
export const CONSOLE_EVERY_MS = 60_000 // one refresh per interval, success or failure
export const CONSOLE_TIMEOUT_MS = 5_000
export const CONSOLE_STALE_MS = 5 * 60_000 // a fallback file older than this is drawn stale
export const CONSOLE_MAX_BYTES = 2_000_000
export const CONSOLE_FILE = '.local/state/fleet/console.json' // under the state home's parent: HOME/.local/state/fleet/console.json

export function consoleFeedEnabled(seat: unknown, cfg: unknown): boolean {
  if (typeof seat !== 'string' || seat.length === 0 || /[@#]/.test(seat)) return false
  if (!cfg || typeof cfg !== 'object' || !('live' in cfg)) return false
  const live = cfg.live
  if (!live || typeof live !== 'object' || !('consolefeed_seats' in live)) return false
  const seats = live.consolefeed_seats
  return Array.isArray(seats) && seats.every(item => typeof item === 'string') && seats.includes(seat)
}

export function sanitizeIngestFrom(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const kept = v.split(/\s+/).filter(tok => INGEST_FROM_TOKEN.test(tok))
  return kept.length > 0 ? kept.join(' ') : null
}

export function consoleArgv(ingestFrom?: unknown): readonly string[] {
  const clean = sanitizeIngestFrom(ingestFrom)
  return clean === null ? CONSOLE_ARGV : ['env', `FLEET_CONSOLE_INGEST_FROM=${clean}`, ...CONSOLE_ARGV]
}

export type ConsoleRunner = (argv: readonly string[]) => Promise<{ exitCode: number; stdout: string; stderr?: string; isStdoutTruncated?: boolean }>
export type ConsoleFeed = {
  // the snapshot to draw as of nowMs: the same object until it changes (identity is what the tick compares); null = no source
  current: (nowMs: number) => ConsoleSnapshot | null
  // updates the untrusted ingest_from value from .claude/console.json for subsequent command runs
  setIngestFrom: (ingestFrom: unknown) => void
  // runs the command (else reads the file) when the interval has passed and none is in flight; true when it ran
  refresh: (run: ConsoleRunner | null, readFile: () => Promise<string | null>, parse: (text: string) => ConsoleSnapshot | null, nowMs: number) => Promise<boolean>
}

// every source that says ok is said stale (its own at_ms stays, so the age line shows how old); expired and no_source stay as they were
export function staleOf(snap: ConsoleSnapshot): ConsoleSnapshot {
  const sources: ConsoleSnapshot['sources'] = {}
  for (const [k, v] of Object.entries(snap.sources)) sources[k] = v.state === 'ok' ? { at_ms: v.at_ms, state: 'stale' } : v
  return { ...snap, sources }
}

export function makeConsoleFeed(everyMs = CONSOLE_EVERY_MS, staleMs = CONSOLE_STALE_MS, initialIngestFrom: unknown = null): ConsoleFeed {
  let snap: ConsoleSnapshot | null = null
  let fromFile = false
  let raw: string | null = null
  let staleSnap: ConsoleSnapshot | null = null // memoised staleOf(snap), so identity holds between ticks
  let triedMs: number | null = null
  let busy = false
  let ingest = sanitizeIngestFrom(initialIngestFrom)
  let argv: readonly string[] = ingest === null ? CONSOLE_ARGV : ['env', `FLEET_CONSOLE_INGEST_FROM=${ingest}`, ...CONSOLE_ARGV]
  const accept = (s: ConsoleSnapshot | null, file: boolean, text: string | null): void => {
    const nextRaw = s === null ? null : text
    if (nextRaw === raw && file === fromFile) return
    snap = s
    fromFile = file
    raw = nextRaw
    staleSnap = null
  }
  return {
    current: (nowMs: number) => {
      if (snap === null) return null
      if (!fromFile || nowMs - snap.generated_at_ms <= staleMs) return snap
      if (staleSnap === null) staleSnap = staleOf(snap)
      return staleSnap
    },
    setIngestFrom: (next: unknown) => {
      const clean = sanitizeIngestFrom(next)
      if (clean === ingest) return
      ingest = clean
      argv = clean === null ? CONSOLE_ARGV : ['env', `FLEET_CONSOLE_INGEST_FROM=${clean}`, ...CONSOLE_ARGV]
      triedMs = null
    },
    refresh: async (run, readFile, parse, nowMs) => {
      if (busy) return false
      if (triedMs !== null && nowMs - triedMs < everyMs) return false
      busy = true
      triedMs = nowMs
      try {
        let got: ConsoleSnapshot | null = null
        let text: string | null = null
        if (run !== null) try {
          const r = await run(argv)
          if (r.exitCode === 0 && r.isStdoutTruncated !== true && r.stdout.length <= CONSOLE_MAX_BYTES) { text = r.stdout; got = parse(text) }
        } catch (_e) {
          got = null
        }
        if (got !== null) { accept(got, false, text); return true }
        let fileSnap: ConsoleSnapshot | null = null
        try {
          text = await readFile()
          if (typeof text === 'string' && text.length <= CONSOLE_MAX_BYTES) fileSnap = parse(text)
        } catch (_e) {
          fileSnap = null
        }
        accept(fileSnap, fileSnap !== null, text)
      } finally {
        busy = false
      }
      return true
    },
  }
}
