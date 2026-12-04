// mods/live/pollgate.ts — the "is anybody looking" gate for the band host's fleet CLI polls (fleet tasks --tree, fleet pm status, fleet console), plus the `nice` prefix they run under.
// Why: every Claude seat pane loads mods/live; on a host with many seats each one polled the fleet CLI every tick even when its tmux window was not on any screen (412 short-lived
// fleet processes in 10 minutes on a 7-seat host). Pure like fleet.ts: the probe runner and the clock are injected (register.ts passes `$.process.run`), nothing is spawned here,
// and a failure never throws. Syntax is erasable, so `node` imports this file directly.

export const NICE_PREFIX = ['nice', '-n', '10'] as const
export const niceArgv = (argv: readonly string[]): string[] => [...NICE_PREFIX, ...argv]

export const SEEN_TTL_MS = 5_000 // one tmux probe per this interval, however many polls ask
export const SEEN_TIMEOUT_MS = 2_000
// asked of the pane's own tmux: how many clients are attached to its session, and is its window the session's current one
export const SEEN_FORMAT = '#{session_attached} #{window_active}'
export const seenArgv = (pane: string | undefined): string[] => ['tmux', 'display-message', '-p', ...(pane !== undefined && pane !== '' ? ['-t', pane] : []), SEEN_FORMAT]

export type SeenProbe = () => Promise<{ exitCode: number; stdout: string } | null> // null = tmux is not in use here (no TMUX in the environment)

// true = poll (someone may be looking, or we cannot tell); false = skip, keep the last data. Only a clean answer of "no client attached" or "window not shown" skips.
export function parseSeen(r: { exitCode: number; stdout: string } | null): boolean {
  if (r === null || r.exitCode !== 0) return true
  const m = /^\s*(\d+)\s+([01])\s*$/.exec(r.stdout)
  if (m === null) return true
  return Number(m[1]) > 0 && m[2] === '1'
}

export type SeenGate = { check: (probe: SeenProbe, nowMs: number) => Promise<boolean> }
export function makeSeenGate(ttlMs = SEEN_TTL_MS): SeenGate {
  let at: number | null = null
  let last = true
  let inflight: Promise<boolean> | null = null
  return {
    check: (probe, nowMs) => {
      if (inflight !== null) return inflight
      if (at !== null && nowMs - at < ttlMs) return Promise.resolve(last)
      at = nowMs
      inflight = probe().then(parseSeen, () => true).then(v => { last = v; return v }).finally(() => { inflight = null })
      return inflight
    },
  }
}
