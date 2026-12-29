// mods/core/register.ts — every-seat core (pane split P1). No import from mods/live.
// Owns: turn.step tok/s samples, seatTpsTick publishing seat.tps, liveBaseSeen from the live pointer,
// and the advisory-sink toast bridge. Band-facts stays in live: publishing it needs the live snapshot.

import type { EngineInterface, Register } from 'claude-code'
import { atom, read, update } from 'claude-code'

import { newTracker, parseAdvisories, takeNew } from './advisories'
import type { AdvisoryTracker } from './advisories'
import { KEEP_STEPS, latestMainTps, serverToolMs, STEPS_SHAPE, stepRate, validSteps, windowTokenRates } from './speed'
import type { Step } from './speed'

const TICK_MS = 5000
const POINTER_SCHEMA = 'autopilot.live-pointer/1'

export const STEPS = atom({ plugin: 'autopilot', key: 'steps' } as const, [] as Step[], { shape: STEPS_SHAPE })
export async function readSteps($: EngineInterface): Promise<unknown> {
  return read($, STEPS)
}

let liveBaseSeen: string | null = null
export function getLiveBaseSeen(): string | null { return liveBaseSeen }
export function setLiveBaseSeen(v: string | null): void { liveBaseSeen = v }

type Json = Record<string, unknown>
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)
function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try { return { ok: true, value: JSON.parse(text) } } catch (_e) { return { ok: false } }
}
export function sanitizeSid(raw: string): string {
  if (raw.length === 0) return 'unknown'
  const kept = Array.from(raw).slice(0, 64).map(ch => (/^[A-Za-z0-9_-]$/.test(ch) ? ch : '_')).join('')
  return kept.length > 0 ? kept : 'unknown'
}

async function readText($: EngineInterface, path: string): Promise<string | null> {
  try {
    const v = await $.fs.read(path)
    return typeof v === 'string' ? v : null
  } catch (_e) {
    return null
  }
}
async function readObject($: EngineInterface, path: string): Promise<Json | null> {
  const text = await readText($, path)
  if (text === null) return null
  const parsed = parseJson(text)
  return parsed.ok && isObject(parsed.value) ? parsed.value : null
}

async function notePointer($: EngineInterface): Promise<void> {
  const home = await $.env.get('HOME').catch(() => undefined)
  if (!home) return
  const pointer = await readObject($, home + '/.autopilot/live-pointer.json')
  if (pointer === null || pointer.schema !== POINTER_SCHEMA || typeof pointer.live_base !== 'string' || !pointer.live_base) return
  liveBaseSeen = pointer.live_base.replace(/\/+$/, '')
}

const advisories: AdvisoryTracker = newTracker()

async function pollAdvisories($: EngineInterface, nowMs: number): Promise<void> {
  try {
    const home = await $.env.get('HOME')
    if (!home) return
    const pointer = await readObject($, home + '/.autopilot/live-pointer.json')
    if (pointer === null || pointer.schema !== POINTER_SCHEMA || typeof pointer.live_base !== 'string' || !pointer.live_base) return
    const sid = await $.session.id()
    if (!sid) return
    const text = await readText($, pointer.live_base.replace(/\/+$/, '') + '/advisories/' + sanitizeSid(sid) + '.jsonl')
    for (const row of takeNew(advisories, sid, parseAdvisories(text), nowMs)) $.ui.toast(row.text)
  } catch (_e) {
    // the bridge never takes the session down
  }
}

// seat.tps (fleet 01M959FHK3; S3 01MA2NT7CXBBXXWECXJG2EMNA3): computed IN the resident mod, never a spawn of scripts/seat-tps.js.
const SEAT_TPS_EVERY_MS = 15_000
const SEAT_TPS_IDLE_MS = 60_000
const SEAT_TPS_PUT_EVERY_MS = 60_000
const SEAT_TPS_WINDOW_S = 60
const SEAT_TPS_RUNNING_MAX_AGE_S = 2 * 3600
const SEAT_TPS_LEDGER_MAX_BYTES = 4 * 1024 * 1024
let seatTpsMs = -Infinity
let seatTpsPublishedMs = -Infinity
let seatTpsLastDispatchZero = false
let seatTpsPutMs = -Infinity
let seatTpsUnknownSeen = false
type SeatTpsRow = { run_id?: unknown; schema?: unknown; started_at?: unknown; ended_at?: unknown; wall_secs?: unknown; usage?: unknown; requester?: unknown }
type SeatTpsLedger = { rows: Map<string, SeatTpsRow>; offsets: Map<string, number> }
let seatTpsLedger: SeatTpsLedger = { rows: new Map(), offsets: new Map() }

const seatTpsNum = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null)
const seatTpsRound = (v: number | null): number | null => (v === null ? null : Math.round(v * 100) / 100)
function seatTpsNames(requester: unknown, address: unknown): string[] {
  const names: string[] = []
  const add = (a: unknown): void => {
    const m = String(a ?? '').trim().replace(/@.*$/, '')
    if (m !== '') { names.push(m); names.push(m.split('/').pop() as string) }
  }
  add(requester)
  add(address)
  return names
}
function seatTpsDispatch(rows: Iterable<SeatTpsRow>, me: string[], nowS: number, windowS: number, sessionId: string | null): { dispatch: number | null; uncounted: number; overlapped: boolean } {
  const from = nowS - windowS
  let sum = 0
  let counted = 0
  let uncounted = 0
  let overlapped = false
  for (const r of rows) {
    if (!r || r.schema !== 'dispatch_usage/1') continue
    const req = isObject(r.requester) ? r.requester as Json : {}
    const reqSid = typeof req.session_id === 'string' ? req.session_id : ''
    if (reqSid !== '') { if (sessionId === null || reqSid !== sessionId) continue }
    else if (typeof req.member !== 'string' || req.member === '' || !me.includes(req.member)) continue
    const start = seatTpsNum(r.started_at)
    if (start === null || start > nowS) continue
    const ended = seatTpsNum(r.ended_at)
    const usage = isObject(r.usage) ? r.usage : null
    const tokens = usage === null ? null : seatTpsNum(usage.output_tokens)
    if (ended === null) {
      if (nowS - start <= SEAT_TPS_RUNNING_MAX_AGE_S) uncounted += 1
      continue
    }
    const lo = Math.max(start, from)
    const hi = Math.min(ended, nowS)
    if (hi <= lo) continue
    overlapped = true
    const wall = seatTpsNum(r.wall_secs) ?? ended - start
    if (tokens === null || wall <= 0) { uncounted += 1; continue }
    counted += 1
    sum += (tokens / wall) * (hi - lo)
  }
  return { dispatch: counted === 0 && uncounted > 0 ? null : sum / windowS, uncounted, overlapped }
}
function seatTpsBuild(main: number | null, sub: number | null, dispatch: number | null, uncounted: number): { main: number | null; sub: number | null; dispatch: number | null; dispatch_uncounted: number; total: number; partial: number } {
  const parts = [main, sub, dispatch]
  const total = parts.reduce<number>((a, v) => a + (v === null ? 0 : v), 0)
  return {
    main: seatTpsRound(main), sub: seatTpsRound(sub), dispatch: seatTpsRound(dispatch),
    dispatch_uncounted: uncounted, total: seatTpsRound(total), partial: parts.some(v => v === null) ? 1 : 0,
  }
}
function seatTpsPutArgs(v: { main: number | null; sub: number | null; dispatch: number | null; dispatch_uncounted: number; total: number; partial: number }): string[] {
  const f = (x: number | null): string => (x === null ? 'null' : String(x))
  return ['metrics', 'put', 'seat.tps', `main=${f(v.main)}`, `sub=${f(v.sub)}`, `dispatch=${f(v.dispatch)}`,
    `dispatch_uncounted=${v.dispatch_uncounted}`, `total=${v.total}`, `partial=${v.partial}`, '--window-s', String(SEAT_TPS_WINDOW_S)]
}
function seatTpsLedgerFiles(dir: string, nowS: number): string[] {
  const ym = (s: number): string => { const d = new Date(s * 1000); return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}` }
  const names = new Set([ym(nowS - SEAT_TPS_RUNNING_MAX_AGE_S), ym(nowS)])
  return [...names].sort().map(n => dir + '/dispatch-usage-' + n + '.jsonl')
}
async function seatTpsDir($: EngineInterface): Promise<string | null> {
  const text = (v: unknown): string => (typeof v === 'string' && v.trim() !== '' ? v.trim().replace(/\/+$/, '') : '')
  const over = text(await $.env.get('AUTOPILOT_STATE_DIR').catch(() => undefined))
  if (over !== '') return over
  const live = text(await $.env.get('AUTOPILOT_LIVE_DIR').catch(() => undefined))
  if (live !== '') return live
  const xdg = text(await $.env.get('XDG_STATE_HOME').catch(() => undefined))
  if (xdg !== '') return xdg.replace(/\/+$/, '') + '/autopilot'
  const home = text(await $.env.get('HOME').catch(() => undefined))
  return home !== '' ? home.replace(/\/+$/, '') + '/.local/state/autopilot' : null
}
// the one process call of this file: both `fleet metrics put` publishers (seat.tps, seat.worktrees) go through it
function runPut($: EngineInterface, argv: string[]) {
  return $.process.run(argv, { timeoutMs: 1000 })
}
let seatWorktreesMs = -Infinity
async function seatWorktreesTick($: EngineInterface, nowMs: number): Promise<void> {
  if (nowMs - seatWorktreesMs < 600_000) return
  seatWorktreesMs = nowMs
  const dir = await seatTpsDir($)
  if (dir === null) return
  const row = await readObject($, dir + '/worktree-count.json')
  const member = await $.env.get('FLEET_SEAT').catch(() => undefined)
  if (row === null || typeof member !== 'string' || member === '' || row.publisher !== member ||
      typeof row.at_ms !== 'number' || !Number.isFinite(row.at_ms) || !isObject(row.values)) return
  const entries = Object.entries(row.values)
  if (entries.length > 15 || entries.some(([k, v]) => !/^[a-z_]+$/.test(k) || k === 'counted_age_s' ||
      !(v === null || (typeof v === 'number' && Number.isFinite(v))))) return
  const bin = (await $.env.get('AUTOPILOT_FLEET_BIN').catch(() => undefined)) ?? ''
  const argv = [typeof bin === 'string' && bin.trim() !== '' ? bin.trim() : 'fleet', 'metrics', 'put', 'seat.worktrees',
    ...entries.map(([k, v]) => `${k}=${String(v)}`), `counted_age_s=${(Date.now() - row.at_ms) / 1000}`, '--window-s', '600']
  void runPut($, argv).catch(() => undefined)
}
async function seatTpsLedgerPass($: EngineInterface, files: string[]): Promise<void> {
  const keep = new Set(files)
  for (const f of [...seatTpsLedger.offsets.keys()]) if (!keep.has(f)) seatTpsLedger.offsets.delete(f)
  for (const f of files) {
    const st = await $.fs.stat(f).catch(() => null)
    if (st === null || st.kind !== 'file' || typeof st.size !== 'number' || st.size > SEAT_TPS_LEDGER_MAX_BYTES) continue
    const text = await readText($, f)
    if (text === null) continue
    let from = seatTpsLedger.offsets.get(f) ?? 0
    if (text.length < from) from = 0
    const end = text.endsWith('\n') ? text.length : text.lastIndexOf('\n') + 1
    const lines = text.slice(from, end).split('\n')
    for (const line of lines) {
      if (line === '') continue
      const parsed = parseJson(line)
      if (!parsed.ok || !isObject(parsed.value)) continue
      const row = parsed.value as SeatTpsRow
      const key = typeof row.run_id === 'string' && row.run_id !== '' ? row.run_id : 'row-' + seatTpsLedger.rows.size
      seatTpsLedger.rows.set(key, row)
    }
    seatTpsLedger.offsets.set(f, end)
  }
  const nowPruneS = Math.floor(Date.now() / 1000)
  const horizon = nowPruneS - SEAT_TPS_RUNNING_MAX_AGE_S
  const windowFloor = nowPruneS - SEAT_TPS_WINDOW_S
  for (const [key, row] of seatTpsLedger.rows) {
    const start = seatTpsNum(row.started_at)
    const ended = seatTpsNum(row.ended_at)
    if (ended === null) {
      if (start !== null && start < horizon) seatTpsLedger.rows.delete(key)
    } else if (ended < windowFloor) {
      seatTpsLedger.rows.delete(key)
    }
  }
}
export async function seatTpsTick($: EngineInterface, nowMs: number): Promise<void> {
  if (liveBaseSeen === null || nowMs - seatTpsMs < SEAT_TPS_EVERY_MS) return
  seatTpsMs = nowMs
  const wallMs = Date.now()
  const steps = validSteps(await read($, STEPS))
  const rates = windowTokenRates(steps, wallMs)
  const latest = latestMainTps(steps)
  const sid = await $.session.id()
  const nowS = Math.floor(wallMs / 1000)
  const dir = await seatTpsDir($)
  if (dir !== null) {
    await seatTpsLedgerPass($, seatTpsLedgerFiles(dir, nowS)).catch(() => undefined)
  }
  const me = seatTpsNames(await $.env.get('AUTOPILOT_REQUESTER_MEMBER').catch(() => undefined), await $.env.get('FLEET_ADDRESS').catch(() => undefined))
  const disp = seatTpsDispatch(seatTpsLedger.rows.values(), me, nowS, SEAT_TPS_WINDOW_S, sid)
  const putThrottled = nowMs - seatTpsPutMs < SEAT_TPS_PUT_EVERY_MS
  if (rates.main === 0 && rates.sub === 0 && disp.dispatch === 0 && seatTpsLastDispatchZero && nowMs - seatTpsPublishedMs < SEAT_TPS_IDLE_MS) return
  const file = liveBaseSeen + '/seat-tps/' + sanitizeSid(sid ?? '') + '.json'
  await $.fs.write(file, JSON.stringify({ at_ms: wallMs, main: rates.main, sub: rates.sub, latest }))
  if (seatTpsUnknownSeen) return
  if (putThrottled) return
  seatTpsPutMs = nowMs
  seatTpsPublishedMs = nowMs
  seatTpsLastDispatchZero = disp.dispatch === 0
  const values = seatTpsBuild(rates.main, rates.sub, disp.dispatch, disp.uncounted)
  const bin = (await $.env.get('AUTOPILOT_FLEET_BIN').catch(() => undefined)) ?? ''
  const argv = [...(typeof bin === 'string' && bin.trim() !== '' ? [bin.trim()] : ['fleet']), ...seatTpsPutArgs(values)]
  void runPut($, argv).then(r => {
    const out = `${r.stdout ?? ''}${r.stderr ?? ''}`
    if (r.exitCode !== 0 && /unknown (sub)?command|unrecognized (sub)?command|no such (sub)?command/i.test(out)) seatTpsUnknownSeen = true
  }).catch(() => undefined)
}

let timer: { cancel: () => void } | undefined

function clearCoreTimer(): void {
  try {
    timer?.cancel()
  } catch (_e) {
    // A host may already have torn down the timer during reload.
  } finally {
    timer = undefined
  }
}

export async function coreTick($: EngineInterface): Promise<void> {
  await notePointer($)
  const nowMs = await $.clock.now()
  await pollAdvisories($, nowMs)
  void seatTpsTick($, nowMs).catch(() => undefined)
  void seatWorktreesTick($, nowMs).catch(() => undefined)
}

function resetSeatTpsState(): void {
  seatWorktreesMs = -Infinity
  seatTpsMs = -Infinity
  seatTpsPublishedMs = -Infinity
  seatTpsLastDispatchZero = false
  seatTpsPutMs = -Infinity
  seatTpsUnknownSeen = false
  seatTpsLedger = { rows: new Map(), offsets: new Map() }
}

export async function startCore($: EngineInterface): Promise<void> {
  coreStarted = true
  coreRearmed = false
  resetSeatTpsState()
  advisories.sid = null
  advisories.seen = new Set()
  advisories.count = 0
  liveBaseSeen = null
  await notePointer($)
  clearCoreTimer()
  try {
    timer = $.clock.every(TICK_MS, () => coreTick($))
  } catch (_e) {
    // a host that cannot arm the timer still gets the first advisory poll below
  }
  try {
    const nowMs = await $.clock.now()
    await pollAdvisories($, nowMs)
  } catch (_e) {
    await pollAdvisories($, Date.now()).catch(() => undefined)
  }
}

let coreStarted = false
let coreRearmed = false
export function resetCoreStart(): void {
  clearCoreTimer()
  if (coreStarted) coreRearmed = true
}
export async function ensureCoreStart($: EngineInterface): Promise<void> {
  if (!coreRearmed) return
  coreRearmed = false
  coreStarted = true
  await startCore($)
}

export function stopCoreTimer(reason: string | undefined): void {
  if (reason !== 'clear' && timer !== undefined) {
    timer.cancel()
    timer = undefined
  }
}

export function registerCore(on: Parameters<Register>[0]): void {
  on('turn.step', async function* ($, e, next) {
    await ensureCoreStart($)
    const sent = performance.now()
    let first: number | null = null
    let last: number | null = null
    let thinkingStreamed = false
    const stream = next(e)
    for await (const chunk of stream) {
      if (chunk.kind !== 'engine') {
        const now = performance.now()
        if (first === null) first = now
        last = now
        if (chunk.kind === 'thinking' && chunk.text.length > 0) thinkingStreamed = true
      }
      yield chunk
    }
    const result = await stream.result
    try {
      const usage = result.usage
      if (usage) {
        const outTokens = usage.output_tokens ?? 0
        const { decodeMs, tps } = stepRate({ sent, first, last, outTokens, thinkingStreamed, serverToolMs: serverToolMs(result.serverToolUses) })
        let agent: string | undefined
        if (e.agentId !== undefined) {
          try {
            const found = (await $.agent.list()).find(a => a.id === e.agentId)
            const named = found?.description || found?.name || found?.type
            if (named) agent = named.slice(0, 40)
          } catch (_e) { /* no agent list: the sample is kept without a name */ }
        }
        const step: Step = { at: Date.now(), model: usage.model ?? e.model, isSubagent: e.agentId !== undefined, ttftMs: first !== null ? first - sent : null, decodeMs, outTokens, tps, ...(e.agentId !== undefined ? { agentId: e.agentId } : {}), ...(agent !== undefined ? { agent } : {}), ...(first !== null && !thinkingStreamed ? { floor: true } : {}) }
        await update($, STEPS, list => [...validSteps(list), step].slice(-KEEP_STEPS))
        await $.ui.invalidate('ui.render')
      }
    } catch (_e) {
      // a sample lost is a sample lost; the turn goes on
    }
    return result
  })
}

export const register: Register = on => {
  resetCoreStart()
  registerCore(on)
  on('session.end', async ($, e, next) => {
    stopCoreTimer(e.reason)
    return next(e)
  })
  on('session.start', async ($, e, next) => {
    await startCore($)
    return next(e)
  })
}
