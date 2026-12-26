// mods/live/fleet.test.ts — the Fleet tab's data, pure half (fleet.ts): parsing the hub's task tree, the stuck rules, the lane grouping and the feed's TTL.
// The mounted half (the tab drawn from a mocked `fleet tasks --tree --json`) is in live.test.ts ("G23 Fleet tab"). Run through `bash mods/live/run-tests.sh`.
import { test, expect } from 'claude-code/testing'
import { FLEET_MAX_BYTES, FLEET_TITLE_MAX, capTitle, fleetArgv, fleetLanes, fleetSummary, fleetSummaryDocument, fleetView, makeFleetFeed, othersView, utf8Bytes, OPEN_UNACCEPTED_MS, parseFleetTasks, QUIET_MS, STALE_NO_PROGRESS_MS, stuckOf, taskTitle, ulidMs } from './fleet'
import type { FleetLane, FleetRow, FleetTask } from './fleet'
import { stateOf } from './ui'
import { fleetTabLines } from './tabs'
import { makeT, T_EN } from './i18n'
import type { LiveSnapshot } from './model'

const NOW = Date.parse('2026-11-03T00:00:00.000Z')
// the argv the caller builds (register.ts, over the plugin root): node running the slimming script
const ARGV = fleetArgv('.')
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
// a ULID for `ms` (the test's own encoder, so the decoder is checked against an independent writer)
function ulid(ms: number, tail = 'Q'.repeat(16)): string {
  let out = ''
  for (let i = 0, v = ms; i < 10; i++, v = Math.floor(v / 32)) out = CROCKFORD[v % 32] + out
  return out + tail
}
const row = (o: Record<string, unknown>) => ({ kind: 'work', source: 'reported', progress: '', observed_at: new Date(NOW - 60_000).toISOString(), ...o })

test('ulidMs reads the creation time a task id carries; a non-ULID is null', () => {
  expect(ulidMs(ulid(NOW - 7_000))).toBe(NOW - 7_000)
  expect(ulidMs('01M6FA4ZXD73GRFN6QCPNSXPRY')).toBe(Date.parse('2026-11-02T23:40:12.077Z')) // a real hub id: the G23 dispatch
  expect(ulidMs('not-an-id')).toBe(null)
  expect(ulidMs('01M6FA4ZXD73GRFN6QCPNSXPRU')).toBe(null) // U is not a Crockford digit
})

test('a brief header is not a title: the row falls back to its progress, then to its id', () => {
  expect(taskTitle('[REG a1] events contract', 'x', 'ID')).toBe('[REG a1] events contract')
  expect(taskTitle('Engine: claude-opus-5-5 | Role: implementer | Lane: codeforge', 'G23 started\nmore', 'ID')).toBe('G23 started')
  expect(taskTitle('Engine: x | Role: y | Lane: z', '', '01M6FA4ZXD73GRFN6QCPNSXPRY')).toBe('CPNSXPRY')
})

test('parseFleetTasks keeps work rows and drops observed runs and finished rows; a non-list is an error', () => {
  const json = JSON.stringify([
    row({ task_id: ulid(NOW - 600_000), state: 'running', title: 'live', assignee: 'host-a/autopilot--claude' }),
    row({ task_id: ulid(NOW - 600_000, 'R'.repeat(16)), state: 'unknown', title: 'pid 42', assignee: 'host-a/autopilot--claude', kind: 'observed_run' }),
    row({ task_id: ulid(NOW - 600_000, 'S'.repeat(16)), state: 'done', title: 'shipped', assignee: 'openclaw/hangar--claude' }),
    row({ task_id: ulid(NOW - 600_000, 'T'.repeat(16)), state: 'TASK_ACCEPTED', title: 'ack', assignee: 'solo' }),
  ])
  const { rows, capped } = parseFleetTasks(json)
  expect(capped).toBe(0)
  expect(rows.map(r => r.title)).toEqual(['live', 'ack'])
  expect(rows[0]).toMatchObject({ lane: 'autopilot--claude', host: 'host-a', state: 'running', createdMs: NOW - 600_000, observedMs: NOW - 60_000 })
  expect(rows[1]).toMatchObject({ lane: 'solo', host: '', state: 'task_accepted' })
  expect(() => parseFleetTasks('{"members":[]}')).toThrow()
})

test('a waiting row says what it waits on: a linked watch first, else a live child (an observed run counts); a finished child or a row that is not waiting says nothing', () => {
  const W = ulid(NOW - 60_000, 'W'.repeat(16)), C = ulid(NOW - 60_000, 'C'.repeat(16)), D = ulid(NOW - 60_000, 'D'.repeat(16)), R = ulid(NOW - 60_000, 'R'.repeat(16))
  const { rows } = parseFleetTasks(JSON.stringify([
    row({ task_id: W, state: 'waiting', title: 'w', assignee: 'h/a--claude', watch_ids: ['01WATCH'] }),
    row({ task_id: C, state: 'waiting', title: 'c', assignee: 'h/a--claude', watch_ids: [] }),
    row({ task_id: ulid(NOW, 'K'.repeat(16)), state: 'unknown', title: 'pid 9', assignee: 'h/a--claude', kind: 'observed_run', parent_task_id: C }),
    row({ task_id: D, state: 'waiting', title: 'd', assignee: 'h/a--claude' }),
    row({ task_id: ulid(NOW, 'E'.repeat(16)), state: 'done', title: 'finished child', assignee: 'h/b--claude', parent_task_id: D }),
    row({ task_id: R, state: 'running', title: 'r', assignee: 'h/a--claude', watch_ids: ['01WATCH'] }),
  ]))
  expect(rows.map(r => [r.title, r.waitsOn])).toEqual([['w', 'watch'], ['c', 'child'], ['d', null], ['r', null]])
})

test('a child that failed or was lost is not waited on (review g1): the parent says nothing; the failed child row itself still shows', () => {
  for (const ended of ['failed', 'lost', 'FAILED']) {
    const P = ulid(NOW - 60_000, 'P'.repeat(16)), K = ulid(NOW - 30_000, 'K'.repeat(16))
    const { rows } = parseFleetTasks(JSON.stringify([
      row({ task_id: P, state: 'waiting', title: 'parent', assignee: 'h/a--claude' }),
      row({ task_id: K, state: ended, title: 'only child', assignee: 'h/b--claude', parent_task_id: P }),
    ]))
    expect(rows.map(r => [r.title, r.waitsOn]), ended).toEqual([['parent', null], ['only child', null]])
  }
})

test('work rows past the cap are counted, not kept (review g1)', () => {
  const json = JSON.stringify([0, 1, 2, 3].map(i => row({ task_id: ulid(NOW - i * 1000, String(i).repeat(16)), state: 'running', title: 't' + i, assignee: 'h/a--claude' })))
  const { rows, capped } = parseFleetTasks(json, 3)
  expect(rows.map(r => r.title)).toEqual(['t0', 't1', 't2'])
  expect(capped).toBe(1)
})

test('an output over the byte bound, or one the engine cut, is refused and the last rows stay (review g1)', async () => {
  const good = JSON.stringify([row({ task_id: ulid(NOW), state: 'running', title: 'kept', assignee: 'h/a--claude' })])
  let reply: { exitCode: number; stdout: string; stderr: string; isStdoutTruncated?: boolean } = { exitCode: 0, stdout: good, stderr: '' }
  const feed = makeFleetFeed(0)
  const run = async () => reply
  expect(await feed.refresh(run, ARGV, NOW)).toBe(true)
  expect(feed.rows().map(r => r.title)).toEqual(['kept'])
  reply = { exitCode: 0, stdout: '[' + ' '.repeat(FLEET_MAX_BYTES) + ']', stderr: '' }
  expect(await feed.refresh(run, ARGV, NOW + 1)).toBe(true)
  expect(feed.error()).toContain('not read')
  expect(feed.rows().map(r => r.title)).toEqual(['kept'])
  expect(feed.fetchedMs()).toBe(NOW)
  // review g2: the bound is UTF-8 bytes, not UTF-16 units: CJK text under the bound in `length` but over it in bytes is refused too
  const cjk = '["' + '中'.repeat(Math.ceil(FLEET_MAX_BYTES / 3) + 10) + '"]'
  expect(cjk.length).toBeLessThan(FLEET_MAX_BYTES)
  expect(utf8Bytes(cjk)).toBeGreaterThan(FLEET_MAX_BYTES)
  reply = { exitCode: 0, stdout: cjk, stderr: '' }
  expect(await feed.refresh(run, ARGV, NOW + 2)).toBe(true)
  expect(feed.error()).toContain('not read')
  expect(feed.rows().map(r => r.title)).toEqual(['kept'])
  expect(feed.fetchedMs()).toBe(NOW)
  reply = { exitCode: 0, stdout: good.replace('kept', 'cut'), stderr: '', isStdoutTruncated: true }
  expect(await feed.refresh(run, ARGV, NOW + 3)).toBe(true)
  expect(feed.error()).toContain('not read')
  expect(feed.rows().map(r => r.title)).toEqual(['kept'])
})

test('utf8Bytes counts UTF-8 bytes: ASCII 1, Latin-1 and Greek 2, CJK 3, an astral pair 4, a lone surrogate 3 (as U+FFFD)', () => {
  expect(utf8Bytes('')).toBe(0)
  expect(utf8Bytes('ab')).toBe(2)
  expect(utf8Bytes('é')).toBe(2)
  expect(utf8Bytes('中文')).toBe(6)
  expect(utf8Bytes('𝄞')).toBe(4)
  expect(utf8Bytes('\ud800x')).toBe(4)
})

const r = (o: Partial<FleetRow>): FleetRow => ({ id: ulid(NOW - 60_000), lane: 'a--claude', host: 'h', title: 't', progress: '', state: 'running', createdMs: NOW - 60_000, observedMs: NOW - 60_000, progressMs: null, ...o })

test('stuck: open past the hour unaccepted, a seat quiet past four hours, the hub own suspect / lost / blocked_human; each just inside its bound is not', () => {
  expect(stuckOf(r({ state: 'open', createdMs: NOW - OPEN_UNACCEPTED_MS - 1 }), NOW)).toBe('unaccepted')
  expect(stuckOf(r({ state: 'open', createdMs: NOW - OPEN_UNACCEPTED_MS }), NOW)).toBe(null)
  expect(stuckOf(r({ state: 'task_accepted', createdMs: NOW - 10 * OPEN_UNACCEPTED_MS }), NOW)).toBe(null) // accepted: the hour rule is about nobody taking it
  expect(stuckOf(r({ observedMs: NOW - QUIET_MS - 1 }), NOW)).toBe('quiet')
  expect(stuckOf(r({ observedMs: NOW - QUIET_MS }), NOW)).toBe(null)
  for (const s of ['suspect', 'lost', 'blocked_human']) expect(stuckOf(r({ state: s }), NOW)).toBe('hub')
})

test('lanes: in flight (stuck first, then newest) before upcoming (oldest first); a lane with a stuck row first, then the busiest, then by name', () => {
  const rows: FleetRow[] = [
    r({ id: 'b1', lane: 'b--claude', state: 'running', createdMs: NOW - 5_000 }),
    r({ id: 'b2', lane: 'b--claude', state: 'running', createdMs: NOW - 1_000 }),
    r({ id: 'c1', lane: 'c--claude', state: 'running', createdMs: NOW - 1_000 }),
    r({ id: 'a1', lane: 'a--claude', state: 'running', createdMs: NOW - 9_000 }),
    r({ id: 'a2', lane: 'a--claude', state: 'open', createdMs: NOW - 1_000 }),
    r({ id: 'a3', lane: 'a--claude', state: 'open', createdMs: NOW - OPEN_UNACCEPTED_MS - 5 }),
    r({ id: 'a4', lane: 'a--claude', state: 'running', createdMs: NOW - 2_000, observedMs: NOW - QUIET_MS - 5 }),
  ]
  const lanes = fleetLanes(rows, NOW)
  expect(lanes.map(l => l.lane)).toEqual(['a--claude', 'b--claude', 'c--claude'])
  expect(lanes[0].inflight.map(t => t.id)).toEqual(['a4', 'a1'])
  expect(lanes[0].upcoming.map(t => t.id)).toEqual(['a3', 'a2'])
  expect(lanes[0].stuck).toBe(2)
  expect(lanes[1].inflight.map(t => t.id)).toEqual(['b2', 'b1'])
  expect(lanes[0].upcoming[0]).toMatchObject({ stuck: 'unaccepted', ageMs: OPEN_UNACCEPTED_MS + 5, inflight: false })
})

// A task the pane would draw as running or stalled, with no progress for more than a day, is stale: after the other rows, and out of those counts.
// `x > Infinity` is false, so passing Infinity is the negative control (the 25h row stays where it was). No special case for Infinity.
const H = 3_600_000
const DAY = 24 * H
const H25 = 25 * H
const H23 = 23 * H
const lanesAt = (rows: readonly FleetRow[], staleMs?: number): FleetLane[] =>
  (fleetLanes as (rows: readonly FleetRow[], nowMs: number, staleMs?: number) => FleetLane[])(rows, NOW, staleMs)
const staleOf = (lane: FleetLane): FleetTask[] => (lane as FleetLane & { stale?: FleetTask[] }).stale ?? []
const fleetTexts = (lanes: FleetLane[], t = T_EN): string[] => fleetTabLines({ pending: [] } as LiveSnapshot, {
  t, cols: 100, fleet: { lanes, fetchedMs: NOW, error: null, nowMs: NOW, capped: 0 },
}).map(l => l.text)
const atTitle = (lines: string[], title: string): number => lines.findIndex(l => l.includes(title))

test('a task with no progress for more than 24h is stale and last; 23h stays; Infinity leaves the 25h row running', () => {
  expect(STALE_NO_PROGRESS_MS).toBe(DAY)
  const old = r({ id: 'old25', state: 'running', createdMs: NOW - H25, title: 'old work' })
  const young = r({ id: 'young23', state: 'running', createdMs: NOW - H23, title: 'young work' })
  const soon = r({ id: 'soon', state: 'open', createdMs: NOW - 60_000, title: 'soon work' })
  const older = r({ id: 'older', state: 'running', createdMs: NOW - H25 - 5_000, title: 'older work' })
  const open25 = r({ id: 'open25', state: 'open', createdMs: NOW - H25, title: 'old open' })
  const quiet23 = r({ id: 'quiet23', state: 'running', createdMs: NOW - H23, observedMs: NOW - H23, title: 'quiet seat' })
  const failed25 = r({ id: 'failed25', state: 'failed', createdMs: NOW - H25, title: 'old failure' })
  const waiting25 = r({ id: 'wait25', state: 'waiting', createdMs: NOW - H25, title: 'old wait' })
  const exact = r({ id: 'exact24', state: 'running', createdMs: NOW - DAY, title: 'exact day' })
  const lanes = lanesAt([older, old, young, soon, open25, quiet23, failed25, waiting25, exact])
  const lane = lanes[0]
  expect(staleOf(lane).map(t => t.id)).toEqual(['older', 'old25', 'open25'])
  expect(lane.inflight.map(t => t.id)).toEqual(['quiet23', 'young23', 'exact24', 'failed25', 'wait25'])
  expect(lane.upcoming.map(t => t.id)).toEqual(['soon'])
  expect(lane.stuck).toBe(1) // quiet23 only; failed stays failed, and the 25h open row is stale, not stuck
  for (const t of staleOf(lane)) {
    expect(t.stuck).toBe(null)
    expect(stateOf('fleetTask', { state: t.state, stuck: false, stale: true } as { state: string; stuck: boolean }).id).toBe('stale')
  }
  expect(lane.inflight.find(t => t.id === 'quiet23')?.stuck).toBe('quiet')
  expect(lane.inflight.find(t => t.id === 'young23')?.stuck).toBe(null)
  const counted = summaryOf([old, young, open25, quiet23])
  expect(counted.totals.running).toBe(1) // young23; old is stale
  expect(counted.totals.stuck).toBe(1) // quiet23; open25 is stale
  const en = fleetTexts(lanesAt([old, young, soon]))
  const oldLine = en[atTitle(en, 'old work')]
  const youngAt = atTitle(en, 'young work')
  const soonAt = atTitle(en, 'soon work')
  const oldAt = atTitle(en, 'old work')
  expect(oldLine.includes('stale')).toBe(true)
  expect(youngAt).toBeLessThan(soonAt)
  expect(soonAt).toBeLessThan(oldAt)
  const zh = fleetTexts(lanesAt([old]), makeT('zh-TW'))
  expect(zh[atTitle(zh, 'old work')].includes('過期')).toBe(true)
  // progress stamp beats the created time: updated an hour ago stays; a fresh id with progress 25h ago is stale
  const saved = { ...r({ id: 'saved', state: 'running', createdMs: NOW - H25, title: 'saved work' }), progressMs: NOW - H }
  const aged = { ...r({ id: 'aged', state: 'running', createdMs: NOW - H, title: 'aged work' }), progressMs: NOW - H25 }
  const stamped = lanesAt([saved, aged])
  expect(stamped[0].inflight.map(t => t.id)).toEqual(['saved'])
  expect(staleOf(stamped[0]).map(t => t.id)).toEqual(['aged'])
  const { rows } = parseFleetTasks(JSON.stringify([
    row({ task_id: ulid(NOW - H25, 'A'.repeat(16)), state: 'running', title: 'iso saved', assignee: 'h/a--claude', updated_at: new Date(NOW - H).toISOString() }),
    row({ task_id: ulid(NOW - H, 'B'.repeat(16)), state: 'running', title: 'progress wins', assignee: 'h/a--claude', progress_at: new Date(NOW - H25 - 3_000).toISOString(), updated_at: new Date(NOW - H).toISOString(), activity_at: new Date(NOW - H).toISOString(), updated_ms: NOW - H }),
    row({ task_id: ulid(NOW - H, 'C'.repeat(16)), state: 'running', title: 'activity only', assignee: 'h/a--claude', activity_at: new Date(NOW - H25 - 2_000).toISOString() }),
    row({ task_id: ulid(NOW - H, 'D'.repeat(16)), state: 'running', title: 'millis only', assignee: 'h/a--claude', updated_ms: NOW - H25 - 1_000 }),
  ]))
  const parsed = lanesAt(rows)
  expect(parsed[0].inflight.map(t => t.title)).toEqual(['iso saved'])
  expect(staleOf(parsed[0]).map(t => t.title)).toEqual(['progress wins', 'activity only', 'millis only'])
  // negative control: Infinity is not a cutoff. The 25h row stays running, and its line does not say stale.
  const inf = lanesAt([old, soon], Infinity)
  expect(inf[0].inflight.map(t => t.id)).toEqual(['old25'])
  expect(staleOf(inf[0])).toEqual([])
  expect(inf[0].upcoming.map(t => t.id)).toEqual(['soon'])
  const infLines = fleetTexts(inf)
  const infOld = infLines[atTitle(infLines, 'old work')]
  expect(infOld.includes('running')).toBe(true)
  expect(infOld.includes('stale')).toBe(false)
})

// Name order would put the stale-only lane first (a--claude before b--claude). Both have no in-flight row and nothing stuck, so only
// "has fresh upcoming work" keeps the 1m open row above the 25h stale row in the pane.
test('a lane with only stale tasks sorts after a lane with fresh open work', () => {
  const fresh = r({ id: 'fresh1m', lane: 'b--claude', state: 'open', createdMs: NOW - 60_000, title: 'fresh open' })
  const old = r({ id: 'stale25', lane: 'a--claude', state: 'running', createdMs: NOW - H25, title: 'stale only' })
  const lanes = lanesAt([old, fresh])
  const a = lanes.filter(l => l.lane === 'a--claude')[0]
  const b = lanes.filter(l => l.lane === 'b--claude')[0]
  expect(a.stuck).toBe(0)
  expect(b.stuck).toBe(0)
  expect(a.inflight).toEqual([])
  expect(b.inflight).toEqual([])
  expect(a.upcoming).toEqual([])
  expect(b.upcoming.map(t => t.id)).toEqual(['fresh1m'])
  expect(staleOf(a).map(t => t.id)).toEqual(['stale25'])
  expect(staleOf(b)).toEqual([])
  expect(lanes.map(l => l.lane)).toEqual(['b--claude', 'a--claude'])
  const lines = fleetTexts(lanes)
  const freshAt = atTitle(lines, 'fresh open')
  const staleAt = atTitle(lines, 'stale only')
  expect(freshAt).toBeGreaterThanOrEqual(0)
  expect(staleAt).toBeGreaterThan(freshAt)
})

test('the feed runs the CLI once per TTL and never twice at once; a failed run keeps the last rows and their time and reports the error', async () => {
  const calls: string[] = []
  let reply: { exitCode: number; stdout: string; stderr: string } = { exitCode: 0, stdout: JSON.stringify([row({ task_id: ulid(NOW), state: 'running', title: 'x', assignee: 'h/a--claude' })]), stderr: '' }
  let release: () => void = () => {}
  let gate: Promise<void> | null = null
  const run = async (argv: readonly string[]) => {
    calls.push(argv.join(' '))
    if (gate !== null) await gate
    return reply
  }
  const feed = makeFleetFeed(30_000)
  expect(ARGV).toEqual(['node', './scripts/fleet-rows.js']) // node runs the slimming script, no direct fleet call
  expect(await feed.refresh(run, ARGV, NOW)).toBe(true)
  expect(calls).toEqual([ARGV.join(' ')])
  expect(feed.rows().length).toBe(1)
  expect(feed.fetchedMs()).toBe(NOW)
  expect(await feed.refresh(run, ARGV, NOW + 29_999)).toBe(false) // inside the TTL
  gate = new Promise<void>(res => { release = res })
  const slow = feed.refresh(run, ARGV, NOW + 30_000)
  expect(await feed.refresh(run, ARGV, NOW + 90_000, true)).toBe(false) // one run at a time, even forced
  release()
  expect(await slow).toBe(true)
  gate = null
  reply = { exitCode: 2, stdout: '', stderr: 'hub unreachable\nretry later' }
  expect(await feed.refresh(run, ARGV, NOW + 60_000)).toBe(true)
  expect(feed.error()).toBe('hub unreachable')
  expect(feed.rows().length).toBe(1) // the last good rows stay
  expect(feed.fetchedMs()).toBe(NOW + 30_000) // and their time: the pane shows how old they are
  reply = { exitCode: 0, stdout: 'not json', stderr: '' }
  expect(await feed.refresh(run, ARGV, NOW + 90_000)).toBe(true)
  expect(feed.error()).not.toBe(null)
  expect(calls.length).toBe(4)
})

// ---- G33a: the published summary ----
const drawn = (task: FleetTask): string => stateOf('fleetTask', { state: task.state, stuck: task.stuck !== null, stale: task.stale }).id // what register.ts passes
const summaryOf = (rows: FleetRow[], extra: { fetchedMs?: number | null; error?: string | null; capped?: number } = {}) =>
  fleetSummary({ lanes: fleetLanes(rows, NOW), fetchedMs: extra.fetchedMs === undefined ? NOW : extra.fetchedMs, error: extra.error ?? null, nowMs: NOW, capped: extra.capped ?? 0 }, drawn)

test('fleetSummary counts each row by the state the Fleet tab draws: ⏶ blocked_human, ✗ failed/lost, ⊘ stuck (an hour-old open row too), ◉ running, ⋯ waiting; pending and findings in no count', () => {
  const s = summaryOf([
    r({ id: ulid(NOW - 1000, 'A'.repeat(16)), lane: 'a--claude', state: 'running' }),
    r({ id: ulid(NOW - 2000, 'B'.repeat(16)), lane: 'a--claude', state: 'in_progress' }),
    r({ id: ulid(NOW - 3000, 'C'.repeat(16)), lane: 'a--claude', state: 'waiting' }),
    r({ id: ulid(NOW - 4000, 'D'.repeat(16)), lane: 'b--claude', state: 'blocked_human' }),
    r({ id: ulid(NOW - 5000, 'E'.repeat(16)), lane: 'b--claude', state: 'failed' }),
    r({ id: ulid(NOW - 6000, 'F'.repeat(16)), lane: 'b--claude', state: 'lost' }),
    r({ id: ulid(NOW - 7000, 'G'.repeat(16)), lane: 'b--claude', state: 'suspect' }),
    r({ id: ulid(NOW - 8000, 'H'.repeat(16)), lane: 'c--claude', state: 'running', observedMs: NOW - QUIET_MS - 1 }), // quiet seat: drawn ⊘, not ◉
    r({ id: ulid(NOW - OPEN_UNACCEPTED_MS - 1, 'I'.repeat(16)), lane: 'c--claude', state: 'open', createdMs: NOW - OPEN_UNACCEPTED_MS - 1 }), // upcoming, nobody accepted it: ⊘
    r({ id: ulid(NOW - 9000, 'J'.repeat(16)), lane: 'c--claude', state: 'open' }), // upcoming: pending, no count
    r({ id: ulid(NOW - 9500, 'K'.repeat(16)), lane: 'c--claude', state: 'task_accepted' }), // pending
    r({ id: ulid(NOW - 9900, 'L'.repeat(16)), lane: 'c--claude', state: 'result_reported' }), // findings
  ])
  expect(s.v).toBe(1)
  expect(s.totals).toEqual({ needYou: 1, failed: 2, stuck: 3, running: 2, waiting: 1 })
  const lane = (name: string) => s.lanes.find(l => l.lane === name)
  expect(lane('a--claude')).toEqual({ lane: 'a--claude', host: 'h', needYou: 0, failed: 0, stuck: 0, running: 2, waiting: 1 })
  expect(lane('b--claude')).toEqual({ lane: 'b--claude', host: 'h', needYou: 1, failed: 2, stuck: 1, running: 0, waiting: 0 })
  expect(lane('c--claude')).toEqual({ lane: 'c--claude', host: 'h', needYou: 0, failed: 0, stuck: 2, running: 0, waiting: 0 })
  // lanes in the tab's order: those with a stuck row first (b: 3 flagged incl. failed/lost/suspect by the hub rule; c: 2), then by in-flight count
  expect(s.lanes.map(l => l.lane)).toEqual(fleetLanes([], NOW).map(l => l.lane).concat(['b--claude', 'c--claude', 'a--claude']))
})

test('fleetSummary: topStuck is the first flagged row in the tab order with its rule and age; the feed state (time, error, capped) passes through; none flagged -> null', () => {
  const s = summaryOf([
    r({ id: ulid(NOW - 1000, 'A'.repeat(16)), lane: 'a--claude', state: 'running' }),
    r({ id: ulid(NOW - OPEN_UNACCEPTED_MS - 5, 'B'.repeat(16)), lane: 'a--claude', state: 'open', title: 'nobody took it', createdMs: NOW - OPEN_UNACCEPTED_MS - 5 }),
  ], { fetchedMs: NOW - 40_000, capped: 7 })
  expect(s.topStuck).toEqual({ lane: 'a--claude', host: 'h', title: 'nobody took it', ageMs: OPEN_UNACCEPTED_MS + 5, rule: 'unaccepted' })
  expect([s.fetchedMs, s.error, s.capped]).toEqual([NOW - 40_000, null, 7])
  expect(summaryOf([r({ state: 'running' })]).topStuck).toBe(null)
  expect(summaryOf([], { fetchedMs: null }).fetchedMs).toBe(null)
  // an errored fetch publishes no counts at all, last-good rows included: unreadable is not zero
  const e = summaryOf([
    r({ id: ulid(NOW - 1000, 'A'.repeat(16)), lane: 'a--claude', state: 'running' }),
    r({ id: ulid(NOW - OPEN_UNACCEPTED_MS - 5, 'B'.repeat(16)), lane: 'a--claude', state: 'open', title: 'nobody took it', createdMs: NOW - OPEN_UNACCEPTED_MS - 5 }),
  ], { fetchedMs: NOW - 40_000, error: 'hub unreachable', capped: 7 })
  expect(e.topStuck).toBe(null)
  expect(e.totals).toBe(null)
  expect(e.lanes).toEqual([])
})

test('capTitle: at most FLEET_TITLE_MAX characters (CJK counts one each), ending in … only when cut', () => {
  expect(capTitle('short')).toBe('short')
  const exact = '中'.repeat(FLEET_TITLE_MAX)
  expect(capTitle(exact)).toBe(exact)
  const cut = capTitle('中'.repeat(FLEET_TITLE_MAX + 5))
  expect([...cut].length).toBe(FLEET_TITLE_MAX)
  expect(cut.endsWith('…')).toBe(true)
  // through the summary: a long stuck title arrives capped
  const long = summaryOf([r({ state: 'suspect', title: 'x'.repeat(500) })])
  expect([...(long.topStuck?.title ?? '')].length).toBe(FLEET_TITLE_MAX)
})

test('fleetView feeds fleetSummary unchanged (the register.ts path): a fresh feed with no run yet publishes no time and no lanes', () => {
  const s = fleetSummary(fleetView(makeFleetFeed(), NOW), drawn)
  expect(s).toEqual({ v: 1, fetchedMs: null, error: null, capped: 0, totals: { needYou: 0, failed: 0, stuck: 0, running: 0, waiting: 0 }, lanes: [], topStuck: null })
})

test('a failed fetch publishes no counts: totals null, lanes empty, topStuck null — the written JSON carries "totals":null, never zeros', async () => {
  const feed = makeFleetFeed(0)
  await feed.refresh(async () => ({ exitCode: 2, stdout: '', stderr: 'hub unreachable' }), ARGV, NOW)
  expect(feed.error()).toBe('hub unreachable')
  const s = fleetSummary(fleetView(feed, NOW), drawn)
  expect(s.totals).toBe(null)
  expect(s.lanes).toEqual([])
  expect(s.topStuck).toBe(null)
  expect(s.error).toBe('hub unreachable')
  expect(JSON.stringify(fleetSummaryDocument(s))).toContain('"totals":null')
})

// ---- fleetcards 1: othersView (the PM host's mirror and to-do files, read only) ----
const ISO = (ms: number) => new Date(ms).toISOString()
const mirrorOf = (cards: Record<string, unknown>, extra: Record<string, unknown> = {}) => JSON.stringify({ schema: 'autopilot.fleet-card-mirror/1', synced_at: ISO(NOW - 30_000), last_error: null, cards, closed: { 'd-0000000c': { at: ISO(NOW - 1000), state: 'closed', member: 'm' } }, ...extra })
const goodCard = (id: string, over: Record<string, unknown> = {}) => ({ card_id: id, question: 'Q?', state: 'open', opened_at: ISO(NOW - 60_000), member: 'proj--claude', courier: 'host-b', namespace: 'ns-a', session: 'S1', ...over })

test('othersView: a good card is listed with the session to answer in; a bad one is skipped and counted, not shown', () => {
  const v = othersView(mirrorOf({
    'd-0000000a': goodCard('d-0000000a'),
    'd-0000000b': goodCard('d-0000000b', { question: '   ' }), // empty question
    'd-0000000d': goodCard('d-0000000d', { courier: 'bad host' }), // not an address part
    'd-0000000e': goodCard('d-0000000f'), // key and card_id differ
    'x-1': goodCard('x-1'), // bad id
    'd-00000011': goodCard('d-00000011', { namespace: undefined }), // no namespace
    'd-00000010': goodCard('d-00000010', { opened_at: 'yesterday' }),
  }), null, NOW)
  expect(v.cards.map(c => c.id)).toEqual(['d-0000000a'])
  expect(v.cards[0].where).toBe('ns-a/host-b/proj--claude@S1')
  expect(v.skipped).toBe(6)
})
test('othersView: a file that cannot be read is an error, never an empty table; a missing file is "not present"', () => {
  expect(othersView('not json', null, NOW).unreadable).toBe('not JSON')
  expect(othersView(JSON.stringify({ schema: 'other/1', cards: {}, closed: {} }), null, NOW).unreadable).toBe('not a card mirror')
  expect(othersView('x'.repeat(1_100_000), null, NOW).unreadable).toContain('over')
  const none = othersView(null, null, NOW)
  expect(none.present).toBe(false)
  expect(none.unreadable).toBe(null)
})
test('othersView: stale is strictly over five minutes (boundary pair) and a never-synced mirror is stale', () => {
  expect(othersView(mirrorOf({}, { synced_at: ISO(NOW - 300_000) }), null, NOW).stale).toBe(false)
  expect(othersView(mirrorOf({}, { synced_at: ISO(NOW - 300_001) }), null, NOW).stale).toBe(true)
  expect(othersView(mirrorOf({}, { synced_at: null }), null, NOW).stale).toBe(true)
})
test('othersView: the to-do list is reconciled by card id against open and closed cards; an unknown id is not reconciled; a bad item is skipped; a bad file is an error', () => {
  const todo = JSON.stringify({ items: [
    { card_id: 'd-0000000a', step: 's1', owner_session: 'o', since: ISO(NOW - 1000), due: null },
    { card_id: 'd-0000000c', step: 's2', owner_session: 'o', since: ISO(NOW - 1000) },
    { card_id: 'd-000000ff', step: 's3', owner_session: 'o', since: ISO(NOW - 1000), due: ISO(NOW + 1000) },
    { card_id: 'd-00000011', step: '', owner_session: 'o', since: ISO(NOW - 1000) },
    { card_id: 'd-00000012', step: 's5', owner_session: 'o', since: ISO(NOW - 1000), due: 'soon' },
  ] })
  const v = othersView(mirrorOf({ 'd-0000000a': goodCard('d-0000000a') }), todo, NOW)
  expect(v.todo.map(t => [t.id, t.reconciled])).toEqual([['d-0000000a', true], ['d-0000000c', true], ['d-000000ff', false]])
  expect(v.todoSkipped).toBe(2)
  expect(v.todo[2].dueMs).toBe(NOW + 1000)
  expect(othersView(mirrorOf({}), 'oops', NOW).todoError).toBe('not JSON')
  expect(othersView(mirrorOf({}), '{}', NOW).todoError).toBe('no items list')
})
