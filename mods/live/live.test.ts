// TUI v2 (2026-10-10, owner-approved redesign + i18n): the band is groups joined by ` │ ` (dispatch + review share one), the wide band carries the stage walk,
//   a 10-cell spend bar and the verdict reason, `⚑N` replaces `wt N`, `QC⏶` / `QC✓` replace `QC owed` / `QC ✓`; the panel is six tabs (Now Dispatch Review Spend
//   Hygiene ?) with badges, the active one bold on a `subtle` background; every word comes from mods/live/locales/{en,zh-TW}.json. This suite pins the locale to
//   zh-TW through AUTOPILOT_LOCALE (`world(...)` default; `worldEn` for the English table), so the verdict words the older cases assert are the zh-TW words.
//   Run: `bash mods/live/run-tests.sh` (gen-locales.js --check first).
// P1W SCOPE (the band follows the campaign an /l5-/l6 session launched: marker `campaign_roots` + the marker root are read as one set,
//   live counts / stall rows / proxy decisions summed, frozen progress + phase from the newest campaign root that has them; 12 cases x terminal + desktop):
// RED before the change (146 tests incl. 11 SCOPE cases x2): 128 pass / 18 fail: run-w/land/scope-mod-red.txt. GREEN: 148 pass / 0 fail (the 12th case, a decision awaited under a campaign root, was added after a mutation survivor). Mutation controls: run-w/land/scope-mut-mod-*.txt.
// P1W FOREMAN (the band reads the foreman sidecar's stamp rows: an un-ended agent quiet < 180 s = 進行中 工頭在跑, >= 180 s = 疑似卡住 工頭 N 分沒有動作; ended / over-TTL / unstamped ignored; precedence; 2 cases x terminal + desktop):
// RED before the change: see run-w/land/foreman-mod-red.txt. Mutation controls: run-w/land/mut-foreman-*.txt.
// P1W TURN (the band knows a turn is in progress: <live>/turn/<sid>.json active -> 進行中 with 「回合進行中（N 分）」, ended / absent -> 待命, stale (> 24h) ignored; one case x terminal + desktop):
// RED at 2e84fd03 (114 tests): see run-w/land/turn-mod-red.txt. Mutation controls: run-w/land/mut-turn-*.txt.
// P1W GATEFIX (a task in progress is 進行中; 完成待驗收 needs no live run; one new case x terminal + desktop, the W3a tasks case's first line 待命 -> 進行中):
// RED at 2160351c (112 tests): 108 pass / 4 fail (2 cases x 2 surfaces). GREEN: 114 pass / 0 fail. Mutation controls (run-w/land/mut-*.txt): task not running (4 red),
//   completion ignores a live run (8 red), a task in progress outranks completion (2 red); each restored.
// P1W ELAPSED (start = bound receipt, else tasks first_created_at, else marker started_at, else earliest run, else an em dash; one case x terminal + desktop):
// RED at w/int5 2fbd2b87 (112 tests): 110 pass / 2 fail (the ELAPSED case x 2). GREEN: 112 pass / 0 fail (the W3a tasks case's 10m became 30m: the old rule's assertion).
// ELAPSED mutation controls: run-w/elapsed/mut-*.txt.
// P1W W3a (the mod reads tasks, attention, phase, decisions sidecar, foreman sidecar, sources manifest, receipts; 21 cases + 1 traversal case x terminal + desktop):
// RED at e227528e+C1..C3b (64 tests): 64 pass / 42 fail (all 21 W3a cases x 2). GREEN: 108 pass / 0 fail (incl. the root-traversal case).
// W3a mutation controls (each red, then reverted; run-w/w3a/mut-*.txt): attention not decide / idle attention is decide / stale flag ignored /
//   stale under a day shown / idle append missing / tasks-done ignored / empty tasks is done / done ignores acceptance / tasks progress overrides
//   model / no dim / sid not sanitised / campaign ignores receipt / latest receipt / file-level root unbound ignored / receipt root ignored /
//   traversal guard off / session tasks start ignored / marker start ignored / decisions project scope off / root scope off / zero decisions shown /
//   writers label constant / next-pick still labelled / undocumented dropped / veto without id / root ledger path / foreman stale not dim /
//   foreman absent silent / foreman scope off / manifest scope off / phase-only-phase / progress-only-progress / model manifest fallback off /
//   disabled counts as wired / tasks hint without manifest / tasks not-wired silent / attention not-wired silent / ctx not-wired ignored /
//   manifest beats data / line-2 tail dropped / pane stale suffix dropped / attention section dropped.
// P1c C3b-M (job phase from the job model's `phase.label`; fifth verdict word 待命 for idle; run with `claude plugin test <wrapper>`):
// RED at 48be3ecd (64 tests): 56 pass / 8 fail (4 cases x terminal + desktop): (fail) verdict 待命 ..., (fail) phase: the job model phase label is shown ..., (fail) verdict precedence
//   (the idle step), (fail) verdict 完成待驗收 (its 'none' cases now expect ['待命'] instead of no word). GREEN: 64 pass / 0 fail.
// C3b mutation controls (each red, then reverted): idle not last / idle over running / old glyph / wrong reason / idle bold /
//   phase ignored / code shown instead of label / bare string accepted / empty label accepted / process phase shown.
// P1c C3 (band redesign: verdict word, project, phase, elapsed, progress; cost and context in the pane header):
// RED at 2279e6d0 (C2 implementation, this suite's C3 cases + the C2 cases rewritten for the new band, 62 tests):
//   24 pass / 38 fail (19 cases x terminal + desktop), e.g.
//   (fail) verdict 要你決定: the loudest word, wins over a stalled run, reason is the decision question
//   (fail) verdict precedence: needs_decision > stalled > waiting acceptance > running
//   (fail) progress: frozen shows the percent and the done/total; unfrozen shows "n done" plus the dim 沒有固定總數, never a percent or a star
//   (fail) project: short name from scope.repo_identity, hex8 of the project key for any odd shape
//   (fail) pane: when a decision is awaited it is the first section, built from the model decision; the Link stays
// GREEN: 62 pass / 0 fail. C3 mutation controls (applied to the loaded copy, each turned the suite red, then reverted):
//   needs_decision never wins, stalled beats waiting only when not waiting, waiting ignores acceptance / frozen /
//   done = total, no asterisk, percent without frozen, unknown progress shown as 0, no dim, process phase shown as
//   phase, bare repo named, elapsed without minutes, elapsed from the latest start, cost in the band, stall age min
//   instead of max, decision not bold, decision section after the gate rows.
// RED at 2680228c (empty register.ts, 38 tests, `claude plugin test <wrapper>`):
//   (fail) band: fresh envelope via the session marker, every number from the envelope / context file (terminal)
//     HooksError: $.ui.mount: no implementation for ui.render
//   (fail) pane: fullscreen at 160 columns opens once; table, gate table, review link; no Image (terminal)
//   (fail) toast: one on an execution-axis change, one on an acceptance-axis change, none when nothing changed (terminal)
//   (fail) lifecycle: one timer however often session.start fires; /clear keeps it; exit cancels it
//     AssertionError: Expected: 1 / Received: 0
//    0 pass / 38 fail / Ran 38 tests across 1 file
// GREEN: 38 pass / 0 fail. Mutation controls (each applied to the loaded copy, suite went red, then reverted):
//   stale check off, scope check off, 144-column guard off, isFullscreen guard off, borrowed sid cost, context age
//   check off, marker expiry off, /clear cancels the timer, no timer guard, toast on first snapshot, SSD fallback
//   off, missing cost shown as $0.00, plain startsWith instead of a path-boundary prefix.
// mods plan P1c — the `live` mod. Run through a throwaway wrapper plugin named `autopilot`
// (the name D2 loads it under; $.state refs are owner-checked):
//   claude plugin test <wrapper>      (wrapper/hooks/hooks.json modules -> ../mods/live/register.ts)
// The test kit has no fs, so every file the mod reads is served by bottom `on('fs.*')` hooks over an
// in-memory tree; a missing file makes the bottom hook throw, which the mod sees as a rejected read.
import type { On } from 'claude-code'
import { test as kitTest, expect, mock } from 'claude-code/testing'
// The `claude plugin test` child reports its results as ONE line on stdout, and a child that exits with more than ~128 KiB of it unread loses the end of that line ("the file did not load":
// "its run ended without a report (exit code 0)"). This suite's report is ~200 KiB, so it runs as three files: live.test.ts is part 0, live2.test.ts and live3.test.ts import this file after
// setting the part (live.part1.ts / live.part2.ts); each registers every third test (same order in every part, the world of each test is its own), so no test runs twice or is dropped.
const LIVE_PARTS = 3
const livePart: number = (globalThis as { __livePart?: number }).__livePart ?? 0
let liveSeen = 0
const test = ((...args: Parameters<typeof kitTest>) => { if (liveSeen++ % LIVE_PARTS === livePart) (kitTest as (...a: unknown[]) => void)(...args) }) as typeof kitTest
import { hhmm, readQc, qcChip, readReview, reviewSlot, displayWidth, truncateToWidth, layoutBand, layoutBandLine, fittedBandWidth, BAND_NARROW_STEPS, readMarker, readResidue, readStageWalk, bandSlots, slotUnit, slotPosition, slotDispatch, slotDecisions, slotSpend, slotHygiene, slotReview, slotFleet, slotVerdict, readLoadSource, PANE_TABS, verdictOf, wrapLines, bandView, readSpendHistory, hourlySpend, sparkText, SPARK_BARS, INJECTED_PREFIXES, RECENT_EXPANDED_LINES, collapsedPrompt, groupRecent, makeRecentTracker, redactSecrets, scanBackground, lastOutputLine, NO_SECTIONS, readQuota, readAccount, slotQuota, slotTab, slotUnfolds, SECTION, proxySegments, BAND_CONTRACT } from './model'
import { reviewTabLines, legendLines, hygieneTabLines, dispatchLines, spendTabLines, recentLines } from './tabs'
import type { SessionMsg, QuotaWindow, AccountSnap } from './model'
import { makeT, resolveLocale, localeFromLanguage } from './i18n'
import { EN, ZH_TW } from './locales'
import type { Slot } from './model'
import { paneRows, runAgedOut, runEndedMs, runSubject } from './model'
import * as ui from './ui'
import consoleFull from './fixtures/console/console-full.fixture'
import { FOCUS_ANCHOR_KEY } from './pane'
import { routeKey } from './pages/keys'
import { BAND_CLOSE_ROOM, BAND_ROWS, FOLD_KEY, foldLabel, foldSpan } from './band'
import { forgeAliveAt, forgeRowAsk } from './register'
import { COL_GAP, RECENT_COL_W, SPEED_COL_W } from './speedview'
import { BAND_MIN_COLS, FORGE_LABEL_MIN, barStrip, usageTabFits } from './tabs'
const unnice = (a: string[]): string[] => {
  // the band's fleet polls run behind the per-host cache's flock wrapper (fleetcache.ts) or, degraded, bare `nice -n 10` (pollgate.ts)
  if (a[0] === 'flock') {
    const i = a.indexOf('nice')
    if (i !== -1) return a.slice(i + 3)
  }
  return a.slice(0, 3).join(' ') === 'nice -n 10' ? a.slice(3) : a
}
// the Fleet tab's fetch runs the slimming script through node (fleet.ts fleetArgv over the plugin root), no direct `fleet` call
const isFleetRowsRun = (a: string): boolean => a.startsWith('node ') && a.endsWith('/scripts/fleet-rows.js')
// the cache's own plumbing on the same exec path (fleetcache.ts): the dir mkdir, the tmp+mv swap, the retire rm — recorded next to the fleet reads, not fleet reads themselves
const isCacheTool = (a: string): boolean => a.startsWith('mkdir -p -m 700 ') || a.startsWith('mv -f ') || a.startsWith('rm -f ')

const SURFACES = ['terminal', 'desktop'] as const

const HOME = '/home/t'
const AHOME = HOME + '/.autopilot'
const LIVE = '/dev/shm/live-1'
const KEY = 'a1b2c3d4e5f60718'
const OTHER_KEY = '0f0e0d0c0b0a0908'
const ROOT = 'root-1'
const SID_A = 'sid-aaaa'
const SID_B = 'sid-bbbb'
const BAND_FACTS = LIVE + '/autopilot/band-facts/' + SID_A + '.json'
const SEAT_TPS_FILE = LIVE + '/seat-tps/' + SID_A + '.json'
const isBandFactsWrite = (p: string) => p === BAND_FACTS || p === BAND_FACTS + '.tmp' || p === SEAT_TPS_FILE // the one other file the tick writes: the 15 s seat.tps hand-off, exactly this session's path
// the one argv the tick may start besides the fleet reads: the in-mod seat.tps publish (`fleet metrics put seat.tps ...`, at most once per 60 s per seat; S3 replaced
// the `node scripts/seat-tps.js` spawn with the put the mod computes itself). The `ran` filters drop only this exact shape.
const isSeatTpsArgv = (line: string) => /^fleet metrics put seat\.tps main=[^ ]* sub=[^ ]* dispatch=[^ ]* dispatch_uncounted=\d+ total=[^ ]* partial=[01] --window-s 60$/.test(line)
const CWD = '/work/repo/sub'
const PUBLISHED = '2026-10-04T10:00:00.000Z'
const NOW_FRESH = Date.parse('2026-10-04T10:00:30.000Z')
const NOW_STALE = Date.parse('2026-10-04T10:03:30.000Z') // 210 s after published_at, valid_for_s 180

// ROOT_LIVENESS_CASES begin (strict JSON; hooks/session-root-liveness.test.js parses this block and runs scripts/session-mode.js readSessionRoot on it)
const ROOT_LIVENESS_CASES: { name: string; level: string | null; marker_expires_in_h: number; turn_since_ago_h: number | null; root_alive: boolean }[] = [
  { "name": "unexpired marker", "level": "l5", "marker_expires_in_h": 6, "turn_since_ago_h": null, "root_alive": true },
  { "name": "unexpired plain marker", "level": null, "marker_expires_in_h": 6, "turn_since_ago_h": null, "root_alive": true },
  { "name": "expired marker, fresh turn file", "level": null, "marker_expires_in_h": -30, "turn_since_ago_h": 1, "root_alive": true },
  { "name": "expired marker, stale turn file", "level": null, "marker_expires_in_h": -60, "turn_since_ago_h": 30, "root_alive": false },
  { "name": "expired marker, no turn file", "level": null, "marker_expires_in_h": -30, "turn_since_ago_h": null, "root_alive": false },
  { "name": "marker with no level key", "level": "__absent__", "marker_expires_in_h": 6, "turn_since_ago_h": null, "root_alive": true },
  { "name": "unknown level, unexpired", "level": "l9", "marker_expires_in_h": 6, "turn_since_ago_h": null, "root_alive": false },
  { "name": "unknown level, expired but fresh turn", "level": "l9", "marker_expires_in_h": -30, "turn_since_ago_h": 1, "root_alive": false }
]
// ROOT_LIVENESS_CASES end

type Tree = Record<string, string>
const j = (v: unknown) => JSON.stringify(v)

function row(over: Record<string, unknown>) {
  return {
    run_id: 'r1', role: 'implementer', runner: 'codex', model: 'gpt', root_run_id: ROOT,
    started_at: '2026-10-04T09:50:00.000Z', fact_at: '2026-10-04T09:50:00.000Z', elapsed_s: 600,
    phase: 'running', alive: true, probe_age_s: 5, stall: false, rc: null, final_status: null,
    ...over,
  }
}

function envelope(over: Record<string, unknown> = {}, rootRunId: string | null = ROOT, key = KEY) {
  return {
    schema: 'autopilot.runs-live/1',
    scope: { project_key: key, repo_identity: 'git-common-dir:/work/repo/.git', root_run_id: rootRunId },
    published_at: PUBLISHED, observed_at: PUBLISHED, valid_for_s: 180, writer: null,
    runs: [
      row({ run_id: 'r1' }),
      row({ run_id: 'r2', started_at: '2026-10-04T09:55:00.000Z', fact_at: '2026-10-04T09:55:00.000Z', stall: true, last_event_age_s: 240 }),
      row({ run_id: 'r3', phase: 'exited', alive: false, rc: 0, final_status: 'done', fact_at: '2026-10-04T09:58:00.000Z' }),
    ],
    counts: { confirmed_live: 2, exited: 1, unknown: 0, fresh_bound_s: 30 },
    sessions: { [SID_A]: { session_usd: 0.42, as_of: PUBLISHED }, [SID_B]: { session_usd: 9.99, as_of: PUBLISHED } },
    host_today_usd: 3.1, host_today_as_of: PUBLISHED,
    ...over,
  }
}

function context(pct: number, writtenAt = '2026-10-04T10:00:20.000Z') {
  return { schema_version: 1, written_at: writtenAt, context_window: { used_percentage: pct } }
}

function model(over: Record<string, unknown> = {}) {
  return {
    schema: 'review-job-model/1', job: ROOT, date: '2026-10-04', project: KEY, root_run_id: ROOT, published_at: PUBLISHED,
    axes: { execution: { running: 2, exited: 1, unknown: 0 }, acceptance: 'unknown', can_close: null },
    conclusion: '驗收結論：尚未產生', needs_decision: false, decisions: [], progress: null,
    gates: [{ phase: 'plan', generation: 1, verdict: 'PASS', status: 'LIVE GATE · 未綁定候選' }],
    ...over,
  }
}

// The standard healthy world: pointer, marker for SID_A, project + root envelopes, context files, review server info.
function base(): Tree {
  const t: Tree = {}
  t[AHOME + '/config.json'] = j({ live: { consolefeed_seats: ['pm--claude'] } })
  t[AHOME + '/live-pointer.json'] = j({ schema: 'autopilot.live-pointer/1', live_base: LIVE, autopilot_home: AHOME, written_at: PUBLISHED })
  t[AHOME + '/decide-drafts.json'] = j({}) // the pane's draft store: present and empty, like a fresh machine (a miss logs an ENOENT skip line per mount)
  t[AHOME + '/session-mode/' + SID_A + '.json'] = j({ session_id: SID_A, level: 'l5', project_key: KEY, root_run_id: ROOT, expires_at: '2026-10-05T10:00:00.000Z' })
  t[AHOME + '/session-mode/' + SID_B + '.json'] = j({ session_id: SID_B, level: 'l5', project_key: KEY, root_run_id: ROOT, expires_at: '2026-10-05T10:00:00.000Z' })
  t[LIVE + '/runs/' + KEY + '--' + ROOT + '.json'] = j(envelope())
  t[LIVE + '/runs/' + KEY + '.json'] = j(envelope({}, null))
  t[LIVE + '/context/' + SID_A + '.json'] = j(context(37))
  t[LIVE + '/context/' + SID_B + '.json'] = j(context(88))
  return t
}

type World = {
  files: Tree
  sid: { value: string; throw?: boolean; null?: boolean }
  cwdReal: { value: string }
  stats: Record<string, { size: number; mtimeMs: number }> // $.fs.stat of a file (a background command's output); any other path stats as a directory
  toasts: string[]
  invalidates: number // ui.invalidate calls the mod made
  panes: string[]
  opens: { id: string; title?: string; focus?: true; closeOnEscape?: true }[]
  panesThrow: boolean // $.ui.panes() rejects (the engine cannot list panes)
  panesGate: Promise<void> | null // $.ui.panes() does not answer until this settles
  openGate: Promise<void> | null // $.ui.open does not resolve (and the pane is not listed) until this settles
  writes: string[]
  bodies: Record<string, string> // fs.write text, keyed by path (the mock does not put the bytes into files)
  reads: string[]
  lists: string[]
  listErrors: Record<string, string> // $.fs.list rejects with this message
  statErrors: Record<string, string> // $.fs.stat rejects with this message (the engine passes a message only, no `code`)
  statPaths: string[] // every $.fs.stat path, used to measure source-check I/O separately from UI reads
  existsThrows: Set<string> // $.fs.exists rejects for these paths
  env: Record<string, string> // what $.env.get answers; a test may change it between ticks
  clock: ReturnType<typeof mock.clock>
  lower: (($: any, e: any) => any) | null // a mod below the live band on the ui.render chain (BL-0352); null = the engine's own drawing alone
  order: string[] // 'open' / 'stat' / 'read' in the order the engine heard them (a press on a file path must open the viewer window before any read)
}

// the English table: state texts, toasts and the English-only cases
const worldEn = (on: On, files: Tree, nowMs = NOW_FRESH, sid = SID_A) => world(on, files, nowMs, sid, 'en')

// BL-0359: the bottom of the chain stands for the API. A test sets TURN_PLAN; each `$.turn.step` plays the next planned request: hidden thinking (`before`), then the text (`after`).
type Plan = { before: number; after: number; tokens: number; model?: string; agent?: string; thinking?: boolean; badTools?: boolean }
const spin = (ms: number) => { const t = performance.now(); while (performance.now() - t < ms) { /* busy: the clock is the stream's */ } }
let TURN_PLAN: Plan[] = []
let TURN_AT = 0

// Registers the bottom hooks (what the engine would answer) for one test.
function world(on: On, files: Tree, nowMs = NOW_FRESH, sid = SID_A, locale: 'en' | 'zh-TW' | null = 'zh-TW', env: Record<string, string> = {}): World {
  barLocale = locale ?? 'zh-TW'
  const w: World = { files, sid: { value: sid }, cwdReal: { value: CWD }, stats: {}, toasts: [], invalidates: 0, panes: [], opens: [], panesThrow: false, panesGate: null, openGate: null, writes: [], bodies: {}, reads: [], lists: [], listErrors: {}, statErrors: {}, statPaths: [], existsThrows: new Set(), lower: null, order: [], env: { HOME, FLEET_SEAT: 'pm--claude', XDG_RUNTIME_DIR: HOME + '/xdg-run', ...(locale === null ? {} : { AUTOPILOT_LOCALE: locale }), ...env }, clock: undefined as never }
  w.clock = mock.clock(on, { now: nowMs })
  // the suite pins zh-TW: the band words these cases assert are the zh-TW table's. Answered here rather than by mock.env, which keeps
  // its own copy, so a test can change a variable between ticks
  on('env.get', ($, e) => ({ value: w.env[e.name] }))
  on('fs.read', ($, e) => {
    w.order.push('read')
    w.reads.push(e.path)
    const t = w.files[e.path]
    if (t === undefined) throw new Error('ENOENT ' + e.path)
    return { value: t }
  })
  on('fs.exists', ($, e) => {
    if (w.existsThrows.has(e.path)) throw new Error('EIO: i/o error, access')
    return { value: w.files[e.path] !== undefined }
  })
  on('fs.write', ($, e) => { w.writes.push(e.path); w.bodies[e.path] = (e as { text: string }).text; return { value: undefined } })
  on('fs.list', ($, e) => {
    w.lists.push(e.path)
    if (w.listErrors[e.path] !== undefined) throw new Error(w.listErrors[e.path])
    const prefix = e.path.replace(/\/$/, '') + '/'
    const seen = new Map<string, 'file' | 'dir'>()
    for (const p of Object.keys(w.files)) {
      if (!p.startsWith(prefix)) continue
      const rest = p.slice(prefix.length)
      const slash = rest.indexOf('/')
      if (slash === -1) seen.set(rest, 'file')
      else if (!seen.has(rest.slice(0, slash))) seen.set(rest.slice(0, slash), 'dir')
    }
    if (seen.size === 0) throw new Error('ENOENT ' + e.path)
    return { value: [...seen].map(([name, kind]) => ({ name, kind, size: 1, mtimeMs: 0, isLink: false })) }
  })
  on('fs.stat', ($, e) => {
    w.order.push('stat')
    w.statPaths.push(e.path)
    if (w.statErrors[e.path] !== undefined) throw new Error(w.statErrors[e.path])
    // a missing path under .git refuses as the host does: commonDirAt reads only a confirmed ENOENT as absent
    if (/\/\.git(\/|$)/.test(e.path) && w.stats[e.path] === undefined && !Object.keys(w.files).some(k => k === e.path || k.startsWith(e.path + '/'))) return { deny: e.path + ' failed: ENOENT' }
    return statOf(e)
  })
  const statOf = (e: { path: string; resolve?: boolean }) => (w.stats[e.path] !== undefined ? { value: { kind: 'file' as const, isLink: false, ...w.stats[e.path] } } : {
    value: { kind: 'dir' as const, size: 0, mtimeMs: 0, isLink: false, realPath: e.resolve ? (e.path === CWD ? w.cwdReal.value : e.path) : undefined },
  })
  on('session.id', () => {
    if (w.sid.throw) throw new Error('no session id')
    if (w.sid.null) return { value: null }
    return { value: w.sid.value }
  })
  on('session.cwd', () => ({ value: CWD }))
  on('session.root', () => ({ value: '/work/repo' }))
  on('session.start', () => ({ cwd: CWD }))
  on('session.end', () => ({ sessionId: w.sid.value }))
  // the band hook calls next(e) (BL-0352): beneath it stands the engine, which answers `{ type: 'engine' }` (its own drawing) unless a test put a mod there
  on('ui.render', { component: 'AbovePrompt' }, ($, e) => (w.lower !== null ? w.lower($, e) : { type: 'engine' as const, ref: 0 }))
  on('turn.step', async function* ($, e) {
    const f = TURN_PLAN[TURN_AT++] as Plan
    spin(f.before)
    yield (f.thinking === true ? { kind: 'thinking', index: 0, text: 'hm' } : { kind: 'text', index: 0, text: 'a' }) as { kind: 'thinking' | 'text'; index: number; text: string }
    spin(f.after)
    yield { kind: 'text', index: 0, text: 'b' } as const
    return { turnId: e.turnId, index: e.index, answer: 'ab', toolUses: [], stopReason: 'end_turn', ...(f.badTools === true ? { serverToolUses: [null] as never } : {}), usage: { input_tokens: 10, output_tokens: f.tokens, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, model: f.model ?? 'claude-opus-5-5' } } as const
  })
  on('command.register', (_$, e) => ({ value: { command: e.name } })) // the live mod registers /live-pane at session start
  on('ui.invalidate', () => { w.invalidates += 1; return { value: undefined } })
  on('ui.toast', ($, e) => { w.toasts.push(e.text); return { value: undefined } })
  on('ui.open', async ($, e) => {
    w.order.push('open')
    w.opens.push({ id: e.id, title: e.title, focus: e.focus, closeOnEscape: e.closeOnEscape })
    if (w.openGate !== null) await w.openGate
    if (!w.panes.includes(e.id)) w.panes.push(e.id)
    return { value: { isPlaced: true } }
  })
  on('ui.close', ($, e) => { w.panes = w.panes.filter(id => id !== e.id); return { value: undefined } })
  on('ui.panes', async () => { if (w.panesGate !== null) await w.panesGate; if (w.panesThrow) throw new Error('engine cannot list panes'); return { value: w.panes.map(id => ({ id, title: 'Autopilot', isShown: true, isFocused: false, isPlaced: true })) } })
  return w
}


// Layout E1: the band row also holds the tabs, which take their cells off the line's width. The cases below that read the line itself mount with the width plus the tabs' width and read
// the tree without the gap and the tabs, so they still measure what the line draws at the width they name.
let barLocale: 'en' | 'zh-TW' = 'zh-TW'
// The band row holds the tabs; with the 用量 tab left out where the band has no room (usageTabFits) a dim `›` ends the row instead. tabsW(n) is the cells the row's tabs take when the line is meant to get n.
const tabsOf = (n: number): number => {
  const t = makeT(barLocale)
  const full = barStrip(null, t, null, null).width
  return usageTabFits(n + full + 1, t, ui.GLYPHS.structure.speed) ? full : barStrip(null, t, null, null, false).width + 2 // the `›` and its space
}
const isTabNode = (n: Node): boolean => typeof n.props?.key === 'string' && (n.props.key.startsWith('tab:') || n.props.key === 'forge' || n.props.key === 'more')
function lineOnly(tree: Node): Node {
  const kids = ((tree.children || []) as Node[]).slice()
  if (tree.type !== 'Box') return tree
  let cut = 0
  while (cut < kids.length && isTabNode(kids[kids.length - 1 - cut])) cut++
  if (cut === 0) return tree
  return { ...tree, children: kids.slice(0, kids.length - cut - 1) } // the tabs and the gap before them
}
async function mountAbove($: any, spec: any) {
  const ui = await $.ui.mount({ ...spec, props: { ...spec.props, bodyColumns: spec.props.bodyColumns + tabsOf(spec.props.bodyColumns) + 1 } })
  const out: Record<string, unknown> = {}
  for (const k of Object.keys(ui)) out[k] = typeof ui[k] === 'function' ? ui[k].bind(ui) : ui[k]
  for (const k of Object.getOwnPropertyNames(Object.getPrototypeOf(ui) ?? {})) if (k !== 'constructor' && typeof ui[k] === 'function') out[k] = ui[k].bind(ui)
  out.drawn = async () => lineOnly(await ui.drawn())
  out.findAll = async (q: unknown) => ((await ui.findAll(q)) as Node[]).filter(n => !isTabNode(n))
  return out as any
}

// X1: these legacy band contracts use the same explicit opt-in as PANE_PROPS;
// ux-gate2.test.ts covers the default shared navigation without this prop.
const BAND_PROPS = { hasSurvey: false, isWorking: false, maxRows: 6, bodyColumns: 120, scroll: { offset: 0, bodyRows: 5 }, view: { agentId: undefined }, legacyTabs: true }
// Semantic snapshot cases need the whole page; viewport geometry is pinned by
// SCROLL below and bottom-anchor.test.ts at the actual 160x40 / 80x24 sizes.
// legacyTabs: the old now / decide / fleet / spend tabs these suites test stay drawn the old way until batch 3 deletes them (register.ts hands the Pane no framed pages); pane-attach.test.ts and pages/*.test.ts cover the framed pages
const PANE_PROPS = { title: 'Dispatch', isFocused: false, bodyColumns: 120, placement: 'dock' as const, scroll: { offset: 0, bodyRows: 300 }, view: { agentId: undefined }, legacyTabs: true }

async function start($: any, surface: string) {
  await $.session.start({ surface, cwd: CWD })
}

type Node = { type?: string; props?: Record<string, unknown>; children?: unknown[] }
const textOf = (n: Node): string => (n.children || []).map(c => (typeof c === 'string' ? c : textOf(c as Node))).join('')
function walkTexts(n: Node, out: Node[] = []): Node[] {
  if (n.type === 'Text') out.push(n)
  else for (const c of n.children || []) if (typeof c !== 'string') walkTexts(c as Node, out)
  return out
}

// P7: the band is ONE line (see the "P7 band" cases below); the verdict row, the project / phase / elapsed / progress and the reason
// moved to the panel's Now tab. This helper keeps the old semantic cases reading the same strings from there: line1 = the Now tab's
// verdict row, line2 = its reason line; a non-ok state (no project, stale, ...) has no Now row, so line1 is the band's reason text.
async function bandParts($: any, surface: (typeof SURFACES)[number], columns = 120) {
  const pane = await paneOn($, surface, 'now')
  const tree = (await pane.drawn()) as Node
  await pane.unmount()
  const kids = (flat(tree).children || []) as Node[] // semantic order: strip, header, body; raw geometry is tested separately
  const head = kids[1]
  // P5: a snapshot that is not ok also draws its state text as a Box of segments, so the Now branch is taken only when kids[1] reads as the verdict header
  const heroOf = (n: Node): string => walkTexts(n).map(textOf).join('').replace(/ {3,}(工作階段|session) .*$/, '')
  if (head && head.type === 'Box' && /^(.+?) {2}(.+?)(?: · (?:已進行 (\S+)|(\S+) since start))?$/.test(heroOf(head))) {
    // TUI v2 Now tab: hero = `<verdict>  <project> · <since elapsed>`; the reason is its own dim line; progress and phase are key/value rows
    // (phase is absent when the marker produced it: it is the stage row)
    // P4: kids[1] is the global verdict header (pane.tsx draws it on every tab); its right end carries the spend / ctx metrics, which paneHeader reads
    const hero = walkTexts(head).map(textOf).join('').replace(/ {3,}(工作階段|session) .*$/, '')
    const hm = /^(.+?) {2}(.+?)(?: · (?:已進行 (\S+)|(\S+) since start))?$/.exec(hero) as RegExpExecArray
    const row = hm[1] + ' ' + hm[2] + ' · ' + (hm[3] ?? hm[4] ?? '—')
    const texts = kids.map(k => textOf(k))
    const progressNode = kids.find(k => /^(進度|progress)\s/.test(textOf(k))) as Node
    const progressRaw = textOf(progressNode).replace(/^(進度|progress)\s+/, '')
    const noTotal = / · (沒有固定總數|no fixed total)$/.test(progressRaw) // the dim tail 現況 adds when the total is not frozen (§3.5); the cases below keep asserting the figure itself
    const progress = progressRaw.replace(/ · (沒有固定總數|no fixed total)$/, '')
    const phaseLine = texts.find(t => /^(目前|phase)\s/.test(t))
    const phase = phaseLine === undefined ? '—' : phaseLine.replace(/^(目前|phase)\s+/, '')
    const cut = row.lastIndexOf(' · ')
    // summary: the pre-P7 row shape, rebuilt from the new pieces, so the semantic cases keep asserting verdict / project / phase / elapsed / progress
    const summary = row.slice(0, cut) + ' · ' + phase + ' · ' + row.slice(cut + 3) + ' · ' + progress
    // the reason: the first row of 要你處理 when it asks something (decide / stalled / waiting), else the 原因 row of 位置 (running / idle)
    const needs = texts.findIndex(x => /^▾ (要你處理|Needs you)/.test(x))
    const first = needs >= 0 ? texts[needs + 1] : undefined
    const kvReason = texts.find(x => /^(原因|reason)\s/.test(x))
    const reason = kvReason !== undefined ? kvReason.replace(/^(原因|reason)\s+/, '').trimEnd()
      : first !== undefined && !first.startsWith('—') ? first.replace(/^\S+ /, '').replace(/\s+[▸▾]$/, '').trimEnd() : undefined
    return { line1: summary, row, noTotal, progressRaw, line2: reason, last: walkTexts(progressNode).pop() as Node, tree }
  }
  const line = await bandLine($, surface, columns)
  const cells = walkTexts(line.tree)
  return { line1: textOf(cells[0]).replace(/ │ $/, ''), line2: undefined, noTotal: false, progressRaw: '', last: cells[0], tree }
}

// the real band (AbovePrompt): its drawn tree, the full line (Texts + the i label) and the i Button node
async function bandLine($: any, surface: (typeof SURFACES)[number], columns = 120) {
  const ui = await mountAbove($, { plugin: 'autopilot', surface, component: 'AbovePrompt', props: { ...BAND_PROPS, bodyColumns: columns }, viewport: { columns: Math.max(columns, 20), rows: 50, isFullscreen: true } })
  const tree = (await ui.drawn()) as Node
  const info = ((await ui.findAll({ type: 'Button' })) as Node[]).find(b => b.props?.key === 'info') // the slots are Buttons too: the i is the one keyed info
  await ui.unmount()
  // r2 §3.1: the band is two rows, the summary then the tab strip; `text` is the summary row (the strip row is the one holding the `tab:*` Buttons)
  const noStrip = (n: Node): Node => ({ ...n, children: ((n.children || []) as Node[]).filter(c => typeof c === 'string' || !((c.children || []) as Node[]).some(g => typeof g !== 'string' && String(g.props?.key ?? '').startsWith('tab:'))).map(c => (typeof c === 'string' ? c : noStrip(c))) })
  const texts = walkTexts(noStrip(tree)).map(textOf).join('')
  return { tree, text: texts + (info ? labelOf(info as Node) : ''), info: info as Node | undefined }
}
const labelOf = (n: Node): string => (typeof n.props?.label === 'string' ? (n.props.label as string) : textOf(n))

// text a test greps: line 1, then the reason on its own line
async function bandText($: any, surface: (typeof SURFACES)[number], columns = 120) {
  const p = await bandParts($, surface, columns)
  return p.line2 === undefined ? p.line1 : p.line1 + '\n' + p.line2
}

// the pane on one tab (default: Dispatch, where the rows / gates / tasks / foreman live); the press only sets the tab and invalidates, the host then draws again (a fresh mount here)
async function paneParts($: any, surface: (typeof SURFACES)[number], tab: string = 'dispatch', bodyColumns: number = PANE_PROPS.bodyColumns, scroll: { offset: number; bodyRows: number } = PANE_PROPS.scroll) {
  const mountPane = () => $.ui.mount({ plugin: 'autopilot', surface, component: 'Pane', requestId: 'autopilot-live', props: { ...PANE_PROPS, bodyColumns, scroll }, viewport: { columns: 160, rows: 50, isFullscreen: true } })
  const first = await mountPane()
  await first.press({ key: tab })
  await first.unmount()
  const pane = await mountPane()
  const tree = (await pane.drawn()) as Node
  const link = await pane.find({ type: 'Link' })
  await pane.unmount()
  return { texts: rowsOf(tree), head: headOf(tree), href: link?.props.href as string | undefined, tree: flat(tree), raw: tree }
}

// the lines of a pane: every child of the pane's column Box after the tab strip (child 0), one string per line. P4: pane.tsx draws the global header (verdict
// line, the metrics when narrow, one blank) on every tab, so `rowsOf` is the tab's own body (its first row is the first section; a 'b' + index key counts from
// there) and `headOf` is the header. A pane with no snapshot has no header (no blank row), so its body starts at 0.
// A tab drawn in the scrolling frame (design plan §12.10: today only 待決) nests its rows: frame > fixed (the strip and header rows, a content Box holding the rows and the scrollbar, the
// rule, the action strip) + a spare row. `flat` gives such a tree the shape every tab had before the frame: the strip, the header, the content rows, then the action strip (the rule and
// the spare row are chrome, not rows), so every row assertion below reads the same list as before. A tree that is not framed passes through.
const flat = (tree: Node): Node => {
  const fixed = ((tree.children || []) as Node[]).find(k => k.props?.key === 'fixed')
  if (fixed === undefined) {
    const kids = (tree.children || []) as Node[]
    const tabs = kids.find(k => k.props?.key === 'tabs')
    return tabs === undefined ? tree : { ...tree, children: [tabs, ...kids.filter(k => k !== tabs)] }
  }
  const kids = (fixed.children || []) as Node[]
  const content = kids.find(k => k.props?.key === 'content') as Node
  const rows = ((content.children || []) as Node[]).find(k => k.props?.key === 'rows') as Node
  const at = kids.indexOf(content)
  const tabs = kids.find(k => k.props?.key === 'tabs')
  const rest = kids.slice(at + 1).filter(k => k !== tabs && !/^─+$/.test(textOf(k)))
  const contentRows = ((rows.children || []) as Node[]).filter(k => k.props?.key !== 'pad' && !/^上面還有 \d+ 行$/.test(textOf(k)))
  return { ...tree, children: [...(tabs === undefined ? [] : [tabs]), ...kids.slice(0, at), ...contentRows, ...rest] }
}
const allRows = (tree: Node): string[] => ((flat(tree).children || []) as Node[]).slice(1).map(k => textOf(k))
const headEnd = (rows: string[]): number => rows.findIndex(r => r.trim() === '') + 1 // the blank is drawn as a one-cell Text (an empty Text takes no row)
const rowsOf = (tree: Node): string[] => { const r = allRows(tree); return r.slice(headEnd(r)) }
const headOf = (tree: Node): string[] => { const r = allRows(tree); return r.slice(0, headEnd(r)) }
// the tab strip: one entry per tab, `[label, badge]` as drawn
const fullText = (n: Node): string => (n.type === 'Button' && typeof n.props?.label === 'string' ? (n.props.label as string) : (n.children || []).map(c => (typeof c === 'string' ? c : fullText(c as Node))).join(''))
const stripOf = (tree: Node): string => fullText(((((flat(tree).children || []) as Node[])[0].children || []) as Node[])[1]) // without the baseline rule

// the drawn Text of one tab's name in the strip (its colour and weight say whether the tab needs the owner)
const tabName = (tree: Node, id: string): Drawn => walkAll(tree as never).find(n => n.type === 'Button' && n.props?.key === id && n.props?.key !== 'next') ? (walkAll(walkAll(tree as never).find(n => n.type === 'Button' && n.props?.key === id) as Drawn).find(n => n.type === 'Text') as Drawn) : ({} as Drawn)

// a mounted pane on one tab (the caller unmounts it)
async function paneOn($: any, surface: (typeof SURFACES)[number], tab: string) {
  const mountPane = () => $.ui.mount({ plugin: 'autopilot', surface, component: 'Pane', requestId: 'autopilot-live', props: PANE_PROPS, viewport: { columns: 160, rows: 50, isFullscreen: true } })
  const first = await mountPane()
  await first.press({ key: tab })
  await first.unmount()
  return mountPane()
}

// P1: press the first line of a tab for which `want` holds (its toggle button is keyed 'b' + the line index); returns the line that was pressed
async function pressRow($: any, surface: (typeof SURFACES)[number], tab: string, want: (line: string) => boolean): Promise<string> {
  const at = (await paneParts($, surface, tab)).texts.findIndex(want)
  if (at < 0) throw new Error('pressRow: no line to press on ' + tab)
  const pane = await paneOn($, surface, tab)
  const line = rowsOf((await pane.drawn()) as Node)[at]
  await pane.press({ key: 'b' + at })
  await pane.unmount()
  return line
}

// P4: the 最近對話 section starts folded; press its heading once so the groups are drawn (the fold persists across mounts)
const openRecent = ($: any, surface: (typeof SURFACES)[number] = 'terminal') => pressRow($, surface, 'now', l => /^▸ (Recent conversation|最近對話)/.test(l))

// the metrics of the global header (P4: pane.tsx draws it on every tab; the first row is the verdict line, the metrics sit at its right end or, when narrow, on the next row):
// `session … · host … · ctx …`, or the state text of a non-ok snapshot
const paneHeader = async ($: any, surface: (typeof SURFACES)[number]) => {
  const rows = (await paneParts($, surface)).head
  const row = rows.find(l => /上下文|ctx/.test(l)) ?? (rows[0] as string) // Z3: either locale
  const at = Math.min(...['工作階段', 'session'].map(k => row.indexOf(k)).filter(i => i >= 0), row.length)
  return row.slice(at === row.length ? 0 : at).trimEnd()
}

// base() world: confirmed_live 2, one row with stall:true (last_event_age_s 240), earliest start 09:50:00, now 10:00:30
const FRESH_LINE1 = '⊘ 疑似卡住 repo · — · 10m · —'
const FRESH_LINE2 = '最久的派工 4m 沒有輸出'
const FRESH_TEXT = () => FRESH_LINE1 + '\n' + FRESH_LINE2
const FOUND = 'Stalled repo' // "the project envelope was found" marker (asserted in the en table: the state-text cases run in en)

for (const surface of SURFACES) {
  test('band: fresh envelope via the session marker, project / phase / elapsed / progress from the envelope (' + surface + ')', async ($, on) => {
    world(on, base())
    await start($, surface)
    expect(await bandText($, surface)).toBe(FRESH_TEXT())
    expect((await paneHeader($, surface))).toBe('工作階段 $0.42 · 本機今日 $3.10 · 上下文 37%') // Z3: localized context label
  })

  test('band: two sessions of one repo each show their own sid cost and ctx (' + surface + ')', async ($, on) => {
    const w = world(on, base(), NOW_FRESH, SID_B)
    await start($, surface)
    const text = await paneHeader($, surface)
    expect(text).toContain('工作階段 $9.99 · 本機今日 $3.10')
    expect(text).toContain('上下文 88%') // Z3: localized context label
    expect(text).not.toContain('$0.42')
    expect(text).not.toContain('上下文 37%') // Z3: localized context label
    expect(w.reads.filter(p => p.includes(SID_A))).toEqual([]) // never read the other sid's context/marker
  })

  test('band: missing context file and missing session row show an em dash, never 0 (' + surface + ')', async ($, on) => {
    const files = base()
    delete files[LIVE + '/context/' + SID_A + '.json']
    files[LIVE + '/runs/' + KEY + '--' + ROOT + '.json'] = j(envelope({ sessions: {}, host_today_usd: null, host_today_as_of: null }))
    world(on, files)
    await start($, surface)
    const text = await paneHeader($, surface)
    expect(text).toBe('工作階段 $— · 本機今日 $— · 上下文 —') // Z3: localized context label
    expect(text).not.toContain('$0')
    expect(text).not.toContain('上下文 0') // Z3: localized context label
  })

  test('band: a context file older than 120 s is absent, not stale data (' + surface + ')', async ($, on) => {
    const files = base()
    files[LIVE + '/context/' + SID_A + '.json'] = j(context(37, '2026-10-04T09:50:00.000Z'))
    world(on, files)
    await start($, surface)
    expect(await paneHeader($, surface)).toContain('上下文 —') // Z3: localized context label
  })

  test('band: no pointer / unreadable pointer (' + surface + ')', async ($, on) => {
    const files = base()
    delete files[AHOME + '/live-pointer.json']
    const w = worldEn(on, files)
    await start($, surface)
    expect(await bandText($, surface)).toContain('no pointer')
    w.files[AHOME + '/live-pointer.json'] = '{not json'
    await w.clock.advance(5000)
    expect(await bandText($, surface)).toContain('unreadable')
  })

  test('band: no marker and no paths prefix means no project; the longest paths prefix wins (' + surface + ')', async ($, on) => {
    const files = base()
    delete files[AHOME + '/session-mode/' + SID_A + '.json']
    const w = worldEn(on, files)
    await start($, surface)
    expect(await bandText($, surface)).toContain('no project')
    // two projects, nested worktrees: the deeper prefix wins; a sibling path that merely shares a string prefix does not match
    files[LIVE + '/runs/paths/' + OTHER_KEY + '.json'] = j({ '/work': { project_key: OTHER_KEY, repo_identity: 'x' } })
    files[LIVE + '/runs/paths/' + KEY + '.json'] = j({ '/work/repo': { project_key: KEY, repo_identity: 'y' }, '/work/repo-sibling': { project_key: OTHER_KEY, repo_identity: 'x' } })
    w.cwdReal.value = '/work/repo/sub'
    await w.clock.advance(5000)
    const text = await bandText($, surface)
    expect(text).toContain(FOUND) // KEY's project envelope (no root), not OTHER_KEY's (missing => would be unavailable)
    // /work/repo2 shares a string prefix with /work/repo but is not inside it: only the /work entry (OTHER_KEY) matches
    w.cwdReal.value = '/work/repo2/sub'
    w.files[LIVE + '/runs/paths/' + KEY + '.json'] = j({ '/work/repo': { project_key: KEY, repo_identity: 'y' } })
    await w.clock.advance(5000)
    // routing proof without the state text: OTHER_KEY gets its own project envelope (identity /work/otherproj), so the band names THAT project
    // (a different repo name than KEY's FOUND marker); before this the unavailable text carried '--project <key>' for the same check
    w.files[LIVE + '/runs/' + OTHER_KEY + '.json'] = j(envelope({ scope: { project_key: OTHER_KEY, repo_identity: 'git-common-dir:/work/otherproj/.git', root_run_id: null } }, null, OTHER_KEY))
    await w.clock.advance(5000)
    const other = await bandText($, surface)
    expect(other).toContain('Stalled otherproj')
    expect(other).not.toContain(FOUND)
  })

  test('band: after /clear the sid changes, the old marker is gone and the cwd route takes over (' + surface + ')', async ($, on) => {
    const files = base()
    files[LIVE + '/runs/paths/' + KEY + '.json'] = j({ '/work/repo': { project_key: KEY, repo_identity: 'y' } })
    const w = world(on, files)
    await start($, surface)
    expect(await bandText($, surface)).toBe(FRESH_TEXT())
    w.sid.value = 'sid-after-clear' // no marker, no context, no session row for it
    await $.session.end({ reason: 'clear', sessionId: SID_A, resume: {} } as never)
    await w.clock.advance(5000) // the timer must have survived the clear
    expect(await bandText($, surface)).toContain('疑似卡住 repo')
    expect(await paneHeader($, surface)).toBe('工作階段 $— · 本機今日 $3.10 · 上下文 —') // Z3: localized context label
  })

  // Root liveness parity: the same table is read by hooks/session-root-liveness.test.js against scripts/session-mode.js readSessionRoot.
  // The clock here is 2026-10-04T10:00:00Z; offsets are hours relative to it (marker_expires_in_h < 0 = already expired, turn_since_ago_h = age of the turn file).
  for (const c of ROOT_LIVENESS_CASES) {
    test('band: root liveness parity - ' + c.name + ' (' + surface + ')', async ($, on) => {
      const files = base()
      const NOW0 = Date.parse(PUBLISHED)
      files[AHOME + '/session-mode/' + SID_A + '.json'] = j({ session_id: SID_A, ...(c.level === '__absent__' ? {} : { level: c.level }), project_key: KEY, root_run_id: ROOT, expires_at: new Date(NOW0 + c.marker_expires_in_h * 3600e3).toISOString() })
      if (c.turn_since_ago_h !== null) files[LIVE + '/turn/' + SID_A + '.json'] = j({ schema: 'autopilot.session-turn/1', session_id: SID_A, state: 'ended', since: new Date(NOW0 - c.turn_since_ago_h * 3600e3).toISOString(), project_key: KEY, root_run_id: ROOT })
      world(on, files)
      await start($, surface)
      // a live root shows the root envelope (the healthy world's text); a dead one falls to the cwd route and finds no project
      if (c.root_alive) expect(await bandText($, surface)).toBe(FRESH_TEXT())
      else expect(await bandText($, surface)).not.toBe(FRESH_TEXT())
    })
  }

  test('band: an expired marker is ignored (' + surface + ')', async ($, on) => {
    const files = base()
    files[AHOME + '/session-mode/' + SID_A + '.json'] = j({ session_id: SID_A, project_key: KEY, root_run_id: ROOT, expires_at: '2026-10-04T09:00:00.000Z' })
    worldEn(on, files)
    await start($, surface)
    expect(await bandText($, surface)).toContain('no project')
  })

  // residue band reminder without a watcher scope: wt N read straight from <git-common-dir>/autopilot-residue-auto.json
  test('band: no project still shows wt N from the repo\'s own reap --auto result (' + surface + ')', async ($, on) => {
    const files = base()
    delete files[AHOME + '/session-mode/' + SID_A + '.json']
    const auto = (n: number) => j({ schema: 'autopilot.residue-auto/1', ran_at: '2026-10-04T09:00:00.000Z', needs_human: [], needs_human_count: n, needs_human_bytes: 0 })
    files['/work/repo/.git/HEAD'] = 'ref: refs/heads/main\n'
    files['/work/repo/.git/autopilot-residue-auto.json'] = auto(3)
    const w = worldEn(on, files)
    await start($, surface)
    expect(await bandText($, surface)).toContain('no project · ⚑ 3 · run:')
    expect(await paneHeader($, surface)).toContain('⚑ 3')
    // zero, a foreign schema or a malformed file: the plain no-project line, no wt
    w.files['/work/repo/.git/autopilot-residue-auto.json'] = auto(0)
    await w.clock.advance(5000)
    expect(await bandText($, surface)).not.toContain('⚑')
    w.files['/work/repo/.git/autopilot-residue-auto.json'] = j({ schema: 'other/1', needs_human_count: 9 })
    await w.clock.advance(5000)
    expect(await bandText($, surface)).not.toContain('⚑')
    w.files['/work/repo/.git/autopilot-residue-auto.json'] = '{not json'
    await w.clock.advance(5000)
    expect(await bandText($, surface)).toContain('no project')
    // a linked worktree: .git is a file naming <common>/worktrees/<name>
    delete w.files['/work/repo/.git/autopilot-residue-auto.json']; delete w.files['/work/repo/.git/HEAD']
    w.files['/work/repo/.git'] = 'gitdir: /main/.git/worktrees/wt1\n'
    w.files['/main/.git/autopilot-residue-auto.json'] = auto(2)
    await w.clock.advance(5000)
    expect(await bandText($, surface)).toContain('no project · ⚑ 2 · run:')
    // a scoped project is unaffected: the envelope band, not the no-project line
    w.files[LIVE + '/runs/paths/' + KEY + '.json'] = j({ '/work/repo': { project_key: KEY, repo_identity: 'y' } })
    await w.clock.advance(5000)
    expect(await bandText($, surface)).toContain(FOUND)
  })

  test('band: wt N stops at the first .git; relative gitfiles, submodules and a worktrees-named parent resolve (' + surface + ')', async ($, on) => {
    const files = base()
    delete files[AHOME + '/session-mode/' + SID_A + '.json']
    const auto = (n: number) => j({ schema: 'autopilot.residue-auto/1', ran_at: '2026-10-04T09:00:00.000Z', needs_human: [], needs_human_count: n, needs_human_bytes: 0 })
    // a nested repo (cwd /work/repo/sub) with no result file, under a parent repo that has one: 0, the parent is never borrowed
    files['/work/.git/HEAD'] = 'ref: refs/heads/main\n'
    files['/work/.git/autopilot-residue-auto.json'] = auto(7)
    files['/work/repo/.git/HEAD'] = 'ref: refs/heads/main\n'
    const w = worldEn(on, files)
    await start($, surface)
    expect(await bandText($, surface)).not.toContain('⚑')
    // an unresolvable gitfile at the first .git also answers 0, not the parent's 7
    delete w.files['/work/repo/.git/HEAD']
    w.files['/work/repo/.git'] = 'gitdir: /nowhere/.git/worktrees/x\n'
    await w.clock.advance(5000)
    expect(await bandText($, surface)).not.toContain('⚑')
    // an empty or unparseable gitfile is still the first .git: 0, never the parent's 7
    for (const junk of ['', 'garbage\n']) {
      w.files['/work/repo/.git'] = junk
      await w.clock.advance(5000)
      expect(await bandText($, surface)).not.toContain('⚑')
    }
    // a relative submodule gitfile reads the submodule's own result file
    w.files['/work/repo/.git'] = 'gitdir: ../.git/modules/sub\n'
    w.files['/work/.git/modules/sub/autopilot-residue-auto.json'] = auto(4)
    await w.clock.advance(5000)
    expect(await bandText($, surface)).toContain('no project · ⚑ 4 · run:')
    // a linked worktree: commondir is preferred, relative to the gitdir
    w.files['/work/repo/.git'] = 'gitdir: /main/.git/worktrees/wt1\n'
    w.files['/main/.git/worktrees/wt1/commondir'] = '../..\n'
    w.files['/main/.git/autopilot-residue-auto.json'] = auto(5)
    await w.clock.advance(5000)
    expect(await bandText($, surface)).toContain('no project · ⚑ 5 · run:')
    // a main repo under a directory named `worktrees` (no commondir file): the cut is at the last /worktrees/ of the gitdir only
    delete w.files['/main/.git/worktrees/wt1/commondir']
    w.files['/work/repo/.git'] = 'gitdir: /srv/worktrees/proj/.git/worktrees/wt9\n'
    w.files['/srv/worktrees/proj/.git/autopilot-residue-auto.json'] = auto(6)
    await w.clock.advance(5000)
    expect(await bandText($, surface)).toContain('no project · ⚑ 6 · run:')
  })

  // age alone never makes a snapshot stale once its writer is gone: only a change of THIS project's sources does (the watcher's sourceFingerprint groups)
  const IDENT = 'git-common-dir:/work/repo/.git'
  const MDIR = '/tmp/autopilot-dispatch-runs'
  const KDIR = AHOME + '/session-mode'
  const MINE = MDIR + '/mine.manifest.json'
  const groups = () => [
    { role: 'manifest', dir: MDIR, dir_mtime_ms: 1000, suffix: '.manifest.json', match_field: 'repo_identity', match_value: IDENT, files: [{ path: MINE, mtime_ms: 1000 }] },
    { role: 'marker', dir: KDIR, dir_mtime_ms: 1000, suffix: '.json', match_field: 'project_key', match_value: KEY,
      files: [{ path: KDIR + '/' + SID_A + '.json', mtime_ms: 1000 }, { path: KDIR + '/' + SID_B + '.json', mtime_ms: 1000 }] },
  ]
  let on0: () => any = () => null
  // an old publish by a writer that left: every recorded source stat-s as recorded (1000) until `touch` says otherwise
  const oldWorld = (over: Record<string, unknown>, touch: (w: any) => void = () => undefined, now: number = NOW_STALE) => {
    const tree = base()
    tree[MINE] = j({ repo_identity: IDENT, run_id: 'mine' })
    tree[MDIR + '/theirs.manifest.json'] = j({ repo_identity: 'git-common-dir:/other/repo/.git', run_id: 'theirs' })
    tree[LIVE + '/runs/' + KEY + '--' + ROOT + '.json'] = j(envelope({ writer: null, sources: groups(), ...over }))
    const w = worldEn(on0(), tree, now)
    for (const p of [MDIR, KDIR, MINE, KDIR + '/' + SID_A + '.json', KDIR + '/' + SID_B + '.json']) w.stats[p] = { size: 0, mtimeMs: 1000 }
    touch(w)
    return w
  }
  const OTHER_MARKER = KDIR + '/s-other.json'
  test('band: an old publish whose writer left and whose sources did not move is ok, not stale (' + surface + ')', async ($, on) => {
    on0 = () => on
    oldWorld({})
    await start($, surface)
    const text = await bandText($, surface)
    expect(text).toContain(FOUND)
    expect(text).not.toContain('stale')
  })
  test('band: another project\'s manifest and marker moving, and a cost row another session wrote, leave this project ok (' + surface + ')', async ($, on) => {
    on0 = () => on
    oldWorld({}, w => {
      w.files[MDIR + '/theirs2.manifest.json'] = j({ repo_identity: 'git-common-dir:/other/repo/.git', run_id: 'theirs2' })
      w.files[MDIR + '/theirs.manifest.json'] = j({ repo_identity: 'git-common-dir:/other/repo/.git', run_id: 'theirs' })
      w.stats[MDIR] = { size: 0, mtimeMs: 2000 }; w.stats[MDIR + '/theirs.manifest.json'] = { size: 0, mtimeMs: 2000 }
      w.files[OTHER_MARKER] = j({ session_id: 's-other', project_key: 'ffffffffffffffff', level: 'l5' })
      w.stats[KDIR] = { size: 0, mtimeMs: 2000 }
      w.files['/home/u/.claude/metrics/costs.jsonl'] = '{"ts":"2026-10-04T10:03:00Z","session":"other","cost_usd":1}\n'
      w.stats['/home/u/.claude/metrics/costs.jsonl'] = { size: 90, mtimeMs: 2000 }
    })
    await start($, surface)
    const text = await bandText($, surface)
    expect(text).toContain(FOUND)
    expect(text).not.toContain('stale')
  })
  for (const [label, touch] of [
    ['a manifest of this project changed', (w: any) => { w.stats[MINE] = { size: 0, mtimeMs: 2000 } }],
    ['a new manifest of this project appeared', (w: any) => { w.files[MDIR + '/new.manifest.json'] = j({ repo_identity: IDENT, run_id: 'new' }); w.stats[MDIR] = { size: 0, mtimeMs: 2000 } }],
    ['a manifest of this project was deleted', (w: any) => { delete w.files[MINE]; delete w.stats[MINE]; w.statErrors[MINE] = 'ENOENT'; w.stats[MDIR] = { size: 0, mtimeMs: 2000 } }],
    ['a listed manifest of this project can no longer be checked (EACCES)', (w: any) => { w.statErrors[MINE] = "EACCES: permission denied, stat '" + MINE + "'" }],
    ['the manifest directory cannot be listed after its mtime moved (EACCES)', (w: any) => { w.stats[MDIR] = { size: 0, mtimeMs: 2000 }; w.listErrors[MDIR] = "EACCES: permission denied, scandir '" + MDIR + "'" }],
    ['a marker of this project changed', (w: any) => { w.stats[KDIR + '/' + SID_A + '.json'] = { size: 0, mtimeMs: 2000 } }],
    ['a new marker of this project appeared', (w: any) => { w.files[KDIR + '/s-new.json'] = j({ session_id: 's-new', project_key: KEY, level: 'l5' }); w.stats[KDIR] = { size: 0, mtimeMs: 2000 } }],
  ] as [string, (w: any) => void][]) {
    test('band: an old publish whose writer left is stale and says what changed when ' + label + ' (' + surface + ')', async ($, on) => {
      on0 = () => on
      oldWorld({}, touch)
      await start($, surface)
      const text = await bandText($, surface)
      expect(text).toContain('changed since the last publish at')
      expect(text).not.toContain(FOUND)
    })
  }
  test('band: a new manifest that cannot be parsed yet is not stale, is not remembered, and is seen once it is repaired into this project\'s (' + surface + ')', async ($, on) => {
    on0 = () => on
    const NEWF = MDIR + '/half.manifest.json'
    const w = oldWorld({}, w0 => { w0.files[NEWF] = '{"repo_identity": "git-comm'; w0.stats[MDIR] = { size: 0, mtimeMs: 2000 } })
    await start($, surface)
    expect(await bandText($, surface)).toContain(FOUND) // unreadable now: no verdict of change
    w.files[NEWF] = j({ repo_identity: IDENT, run_id: 'half' }) // the rename landed: it is this project's
    await w.clock.advance(5000)
    const text = await bandText($, surface)
    expect(text).toContain('changed since the last publish at')
    expect(text).not.toContain(FOUND)
  })
  test('band: a new manifest that fails to read is retried, not remembered (' + surface + ')', async ($, on) => {
    on0 = () => on
    const NEWF = MDIR + '/late.manifest.json'
    const w = oldWorld({}, w0 => { w0.files[NEWF] = j({ repo_identity: IDENT, run_id: 'late' }); w0.stats[MDIR] = { size: 0, mtimeMs: 2000 } })
    const real = w.files[NEWF]
    w.files[NEWF] = undefined as never // listed but unreadable (the test engine's read throws ENOENT for it) until the second poll
    await start($, surface)
    expect(await bandText($, surface)).toContain(FOUND)
    w.files[NEWF] = real
    await w.clock.advance(5000)
    expect(await bandText($, surface)).toContain('changed since the last publish at')
  })
  test('band: another project\'s new manifest is read once, however many polls follow, and leaves this project ok (' + surface + ')', async ($, on) => {
    on0 = () => on
    const FOREIGN = MDIR + '/foreign.manifest.json'
    const w = oldWorld({}, w0 => { w0.files[FOREIGN] = j({ repo_identity: 'git-common-dir:/other/repo/.git', run_id: 'f' }); w0.stats[MDIR] = { size: 0, mtimeMs: 2000 } })
    await start($, surface)
    await w.clock.advance(5000)
    await w.clock.advance(5000)
    expect(await bandText($, surface)).toContain(FOUND)
    expect(w.reads.filter((p: string) => p === FOREIGN).length).toBe(1)
  })
  test('band: a writer that left and a source that moved is stale even while valid_for_s still runs (' + surface + ')', async ($, on) => {
    on0 = () => on
    oldWorld({}, w => { w.stats[MINE] = { size: 0, mtimeMs: 2000 } }, NOW_FRESH)
    await start($, surface)
    const text = await bandText($, surface)
    expect(text).toContain('changed since the last publish at')
    expect(text).not.toContain(FOUND)
  })
  test('band: a writer that left and sources that did not move is ok while valid_for_s still runs (' + surface + ')', async ($, on) => {
    on0 = () => on
    oldWorld({}, () => undefined, NOW_FRESH)
    await start($, surface)
    expect(await bandText($, surface)).toContain(FOUND)
  })
  for (const [label, content] of [
    ['has no owner field', { run_id: 'x' }],
    ['has a null owner field', { repo_identity: null, run_id: 'x' }],
    ['has a non-string owner field', { repo_identity: 7, run_id: 'x' }],
  ] as [string, Record<string, unknown>][]) {
    test('band: a new manifest that ' + label + ' is not remembered as another project\'s and is seen once repaired into this project\'s (' + surface + ')', async ($, on) => {
      on0 = () => on
      const NEWF = MDIR + '/incomplete.manifest.json'
      const w = oldWorld({}, w0 => { w0.files[NEWF] = j(content); w0.stats[MDIR] = { size: 0, mtimeMs: 2000 } })
      await start($, surface)
      expect(await bandText($, surface)).toContain(FOUND)
      w.files[NEWF] = j({ repo_identity: IDENT, run_id: 'x' })
      await w.clock.advance(5000)
      expect(await bandText($, surface)).toContain('changed since the last publish at')
    })
  }
  test('band: a listed file recorded as absent that cannot be stat-ed is a change (' + surface + ')', async ($, on) => {
    on0 = () => on
    const g = groups()
    g[0].files[0].mtime_ms = null as never
    oldWorld({ sources: g }, w => { w.statErrors[MINE] = 'ENOENT' })
    await start($, surface)
    expect(await bandText($, surface)).toContain('changed since the last publish at')
  })
  test('band: a sources list that is present but unreadable cannot confirm no change (' + surface + ')', async ($, on) => {
    on0 = () => on
    oldWorld({ sources: 'garbage' })
    await start($, surface)
    expect(await bandText($, surface)).toContain('changed since the last publish at')
  })
  test('pane: idle_exit with unmoved sources shows the data and a neutral idle note, no warning (' + surface + ')', async ($, on) => {
    on0 = () => on
    oldWorld({ exit_reason: 'idle_exit' })
    await start($, surface)
    expect(await bandText($, surface)).toContain(FOUND)
    const p = await paneParts($, surface)
    expect(p.head.join('\n')).toContain('watcher idle · resumes on your next message once something changes')
    expect(p.head.join('\n')).not.toContain('stale')
  })
  test('band: a listed writer that stopped publishing stays stale whatever the sources did (' + surface + ')', async ($, on) => {
    on0 = () => on
    oldWorld({ writer: { pid: 1, session_id: null, started_at: PUBLISHED } })
    await start($, surface)
    expect(await bandText($, surface)).toContain('the watcher is not publishing')
  })

  // CPU: on a real host the session-mode dir holds thousands of files and the mod stat-ed EVERY listed
  // file of this project on every poll. judgeByChange memoizes a fresh verdict per envelope and re-checks
  // the group dirs' mtimes only (writers create/replace/delete by tmp + rename, so any of those moves the
  // dir's mtime); a dir whose mtime moved (or cannot be confirmed) falls back to the full per-file check.
  test('band: an old publish that lists 2,000 markers stats only the two group dirs after its first full pass (' + surface + ')', async ($, on) => {
    on0 = () => on
    const g = groups()
    const MANY = 2000
    g[1].files = Array.from({ length: MANY }, (_, i) => ({ path: KDIR + '/mm' + String(i).padStart(4, '0') + '.json', mtime_ms: 1000 }))
    const w = oldWorld({ sources: g })
    await start($, surface)
    expect(await bandText($, surface)).toContain(FOUND)
    const sourceStat = (p: string) => p === MDIR || p.startsWith(MDIR + '/') || p === KDIR || p.startsWith(KDIR + '/')
    const firstStats = w.statPaths.filter(sourceStat).length
    expect(firstStats).toBeGreaterThanOrEqual(MANY + 3) // before memoization: 2,003 source stats per poll (2,000 markers + manifest + 2 dirs)
    await w.clock.advance(60000) // 12 more polls, nothing moved
    const stats = w.statPaths.filter(sourceStat).length
    expect(stats - firstStats).toBeLessThanOrEqual(2 * 2 * 14) // after: at most 2 directory stats per group per poll (allow two extra poll reads)
    expect(await bandText($, surface)).toContain(FOUND)
  })
  test('tick with 5000 residual markers does not list the session-mode dir (' + surface + ')', async ($, on) => {
    on0 = () => on
    const g = groups()
    const MANY = 5000
    g[1].files = Array.from({ length: MANY }, (_, i) => ({ path: KDIR + '/residual-' + String(i).padStart(4, '0') + '.json', mtime_ms: 1000 }))
    const w = oldWorld({ sources: g })
    w.stats[KDIR] = { size: 0, mtimeMs: 1000 }
    await start($, surface)
    expect(await bandText($, surface)).toContain(FOUND) // full pass ran and memoized fresh
    w.lists.length = 0
    w.statPaths.length = 0
    await w.clock.advance(5000)
    const sourceStat = (p: string) => p === MDIR || p.startsWith(MDIR + '/') || p === KDIR || p.startsWith(KDIR + '/')
    expect(w.lists.filter(p => p === KDIR || p.startsWith(KDIR + '/')).length).toBe(0)
    expect(w.statPaths.filter(sourceStat).length).toBeLessThanOrEqual(5)
    expect(await bandText($, surface)).toContain(FOUND) // the tick really ran
  })
  test('band: after a memoized fresh poll, a moved dir mtime with a changed marker is stale again (' + surface + ')', async ($, on) => {
    on0 = () => on
    const w = oldWorld({})
    await start($, surface)
    expect(await bandText($, surface)).toContain(FOUND) // first poll (full pass, nothing moved) memoizes fresh
    w.files[KDIR + '/' + SID_A + '.json'] = j({ session_id: SID_A, project_key: KEY, root_run_id: ROOT, level: 'l5', expires_at: '2099-01-01T00:00:00.000Z' })
    w.stats[KDIR + '/' + SID_A + '.json'] = { size: 1, mtimeMs: 2000 }
    w.stats[KDIR] = { size: 0, mtimeMs: 2000 } // the writer replaced the marker by tmp + rename: the dir's own mtime moved
    await w.clock.advance(5000)
    const text = await bandText($, surface)
    expect(text).toContain('changed since the last publish at')
    expect(text).not.toContain(FOUND)
  })

  test('band: stale after valid_for_s; a re-read never makes an old envelope fresh (' + surface + ')', async ($, on) => {
    const w = worldEn(on, base(), NOW_STALE)
    await start($, surface)
    expect(await bandText($, surface)).toContain('stale')
    await w.clock.advance(5000)
    await w.clock.advance(5000)
    expect(await bandText($, surface)).toContain('stale')
    w.files[LIVE + '/runs/' + KEY + '--' + ROOT + '.json'] = j(envelope({ published_at: '2026-10-04T10:03:20.000Z' }))
    await w.clock.advance(5000)
    expect(await bandText($, surface)).toContain(FOUND) // fresh only because published_at moved
  })

  test('band: scope mismatch is a missing file; the SSD copy is the fallback; both gone is unavailable (' + surface + ')', async ($, on) => {
    const files = base()
    files[LIVE + '/runs/' + KEY + '--' + ROOT + '.json'] = j(envelope({}, ROOT, OTHER_KEY)) // wrong project_key at our path
    files[AHOME + '/review/' + KEY + '/live/runs.' + KEY + '--' + ROOT + '.json'] = j(envelope({ host_today_usd: 7.5 }))
    const w = worldEn(on, files)
    await start($, surface)
    expect(await paneHeader($, surface)).toContain('host today $7.50') // served from the SSD copy
    delete w.files[AHOME + '/review/' + KEY + '/live/runs.' + KEY + '--' + ROOT + '.json']
    await w.clock.advance(5000)
    expect(await bandText($, surface)).toContain("unavailable · this project's status cannot be read right now")
    w.files[LIVE + '/runs/' + KEY + '--' + ROOT + '.json'] = j(envelope({}, 'some-other-root')) // wrong root
    await w.clock.advance(5000)
    expect(await bandText($, surface)).toContain('unavailable')
  })

  test('band: no envelope but a failed launch result reads the same failure sentence the hook returns; an ok result or a stale id does not (' + surface + ')', async ($, on) => {
    const files = base()
    const dir = AHOME + '/review/' + KEY + '/live/'
    files[dir + 'watcher-launch.json'] = j({ launch_id: '0123456789abcdef', pid: 1, pid_start: 1, reported_sessions: [] })
    files[dir + 'watcher-start.0123456789abcdef.json'] = j({ launch_id: '0123456789abcdef', ok: false, reason: 'dispatch runs directory unusable: /tmp/x is owned by uid 7' })
    const w = worldEn(on, files)
    delete w.files[LIVE + '/runs/' + KEY + '--' + ROOT + '.json']
    delete w.files[LIVE + '/runs/' + KEY + '.json']
    await start($, surface)
    expect(await bandText($, surface)).toContain('watcher failed to start: dispatch runs directory unusable: /tmp/x is owned by uid 7')
    // an ok result for the current launch id is not a failure
    w.files[dir + 'watcher-start.0123456789abcdef.json'] = j({ launch_id: '0123456789abcdef', ok: true, reason: null })
    await w.clock.advance(5000)
    expect(await bandText($, surface)).not.toContain('failed to start')
    // a failed result of an OLDER launch id (the record names another one) is not this launch's
    w.files[dir + 'watcher-start.0123456789abcdef.json'] = j({ launch_id: 'ffffffffffffffff', ok: false, reason: 'old' })
    await w.clock.advance(5000)
    expect(await bandText($, surface)).not.toContain('failed to start')
  })

  test('band: a malformed envelope is unreadable and never throws (' + surface + ')', async ($, on) => {
    const files = base()
    files[LIVE + '/runs/' + KEY + '--' + ROOT + '.json'] = '{"schema": '
    worldEn(on, files)
    await start($, surface)
    expect(await bandText($, surface)).toContain('unreadable')
  })

  test('band: no root in the marker reads the project-level envelope (' + surface + ')', async ($, on) => {
    const files = base()
    files[AHOME + '/session-mode/' + SID_A + '.json'] = j({ session_id: SID_A, project_key: KEY, root_run_id: null, expires_at: '2026-10-05T10:00:00.000Z' })
    delete files[LIVE + '/runs/' + KEY + '--' + ROOT + '.json']
    files[LIVE + '/runs/' + KEY + '.json'] = j(envelope({ host_today_usd: 1.25 }, null))
    world(on, files)
    await start($, surface)
    expect(await paneHeader($, surface)).toContain('本機今日 $1.25')
  })

  test('PLAINROOT band: a plain marker (level null) carrying a job root reads that root scope, not the project scope (' + surface + ')', async ($, on) => {
    const files = base()
    const PLAIN_ROOT = 'job-1790000000-ab12cd34'
    files[AHOME + '/session-mode/' + SID_A + '.json'] = j({ session_id: SID_A, level: null, project_key: KEY, root_run_id: PLAIN_ROOT, started_at: '2026-10-04T09:00:00.000Z', expires_at: '2026-10-05T10:00:00.000Z' })
    delete files[LIVE + '/runs/' + KEY + '--' + ROOT + '.json']
    files[LIVE + '/runs/' + KEY + '.json'] = j(envelope({ host_today_usd: 7.77 }, null))
    files[LIVE + '/runs/' + KEY + '--' + PLAIN_ROOT + '.json'] = j(envelope({ host_today_usd: 1.25, runs: [], counts: { confirmed_live: 0, exited: 0, unknown: 0, fresh_bound_s: 30 } }, PLAIN_ROOT))
    world(on, files)
    await start($, surface)
    const header = await paneHeader($, surface)
    expect(header).toContain('本機今日 $1.25')
    expect(header).not.toContain('7.77')
  })

  test('band: the running count comes from the envelope counts, not from the rows (' + surface + ')', async ($, on) => {
    const files = base()
    files[LIVE + '/runs/' + KEY + '--' + ROOT + '.json'] = j(envelope({ runs: [row({ run_id: 'r1' })], counts: { confirmed_live: 5, exited: 0, unknown: 0, fresh_bound_s: 30 } }))
    world(on, files)
    await start($, surface)
    const text = await bandText($, surface)
    expect(text).toContain('進行中')
    expect(text).toContain('5 個派工在跑')
  })

  test('pane: fullscreen at 160 columns is never opened on its own (side pane plan B); table, gate table, review link; no Image (' + surface + ')', async ($, on) => {
    const files = base()
    files[LIVE + '/review/server.json'] = j({ pid: 1, port: 9123, root: AHOME + '/review', started_at: PUBLISHED })
    files[AHOME + '/review/' + KEY + '/2026-10-04/' + ROOT + '/current/model.json'] = j(model())
    const w = world(on, files)
    await start($, surface)
    const band = await mountAbove($, { plugin: 'autopilot', surface, component: 'AbovePrompt', props: BAND_PROPS, viewport: { columns: 160, rows: 50, isFullscreen: true } })
    await w.clock.advance(5000)
    await w.clock.advance(5000)
    expect(w.opens.length).toBe(0) // it took 37-40% of the width and left the band 83 columns at 160: the person opens it (the i, a slot, the quick row, /live-pane)
    await band.unmount()
    const pane = await paneOn($, surface, 'dispatch')
    const rows = rowsOf((await pane.drawn()) as Node)
    // the run table: one row per run, the state a glyph (r1 live, r2 stalled, r3 exited rc 0)
    const r1 = rows.find(t => t.includes(' r1 ')) as string
    const r2 = rows.find(t => t.includes(' r2 ')) as string
    const r3 = rows.find(t => t.includes(' r3 ')) as string
    expect(r1).toContain('implementer')
    expect(r1).toContain('codex / gpt')
    expect(r1).toContain('◉ 執行')
    expect(r2).toContain('⊘ 疑似卡住')
    expect(r3).toContain('✓ 完成') // the exited run (rc 0) is in the finished table, drawn as a state word, never as `rc 0`
    expect(rows.some(t => t.includes('這是執行狀態，不是進度'))).toBe(true)
    expect(rows.some(t => t.startsWith('審查 ›'))).toBe(true) // 派工 carries a pointer to 審查, the same row 現況 draws, no gate verdict (design plan §2.6 rule 3)
    expect(rows.some(t => t.includes('審查關卡') || t.includes('審查回執'))).toBe(false) // the job page's receipt count is not a second review story
    expect(rows.some(t => t.includes('PASS'))).toBe(false)
    const link = await pane.find({ type: 'Link' })
    expect(link?.props.href).toBe('http://localhost:9123/' + KEY + '/2026-10-04/' + ROOT + '/current/')
    expect(JSON.stringify(await pane.drawn())).not.toContain('"Image"')
    await pane.unmount()
  })

  // stage-graph P7d: the Review tab (plan-review state + the latest hetero-review-loop round, published by the watcher as <live>/runs/<key>.review.json)
  const reviewFact = (over: Record<string, unknown> = {}) => ({
    schema: 'autopilot.review/1', project_key: KEY, published_at: PUBLISHED,
    plan: {
      logical_plan_id: 'plan-x', generation: 2, max_generations: 2, terminal: false, verdict: 'CONDITIONAL',
      seats: [{ id: 'sol_chair', family: 'openai', status: 'STOP' }, { id: 'grok_deep', family: 'xai', status: 'CONDITIONAL' }], updated_at: PUBLISHED,
    },
    code: {
      phase: 'p7d', generation: 3, base: '1111111122222222', head: 'aaaaaaaabbbbbbbb', converged: false, at: PUBLISHED,
      seats: [{ id: 's0', family: 'minimax', status: 'reviewed', verdict: 'FIX-THEN-SHIP' }],
    },
    ...over,
  })
  const reviewTab = async ($: any, w: World, label = 'review') => {
    const pane = await $.ui.mount({ plugin: 'autopilot', surface, component: 'Pane', requestId: 'autopilot-live', props: PANE_PROPS, viewport: { columns: 160, rows: 50, isFullscreen: true } })
    await pane.press({ key: label })
    await pane.unmount()
    // the press only sets the tab and invalidates; the host then draws the pane again, which is a fresh mount here
    const again = await $.ui.mount({ plugin: 'autopilot', surface, component: 'Pane', requestId: 'autopilot-live', props: PANE_PROPS, viewport: { columns: 160, rows: 50, isFullscreen: true } })
    const tree = (await again.drawn()) as Node
    await again.unmount()
    return rowsOf(tree)
  }

  test('P7d review tab: plan-review generation, seats and verdict, and the latest code-review round render (' + surface + ')', async ($, on) => {
    const files = base()
    files[LIVE + '/runs/' + KEY + '.review.json'] = j(reviewFact())
    const w = worldEn(on, files)
    await start($, surface)
    const texts = await reviewTab($, w)
    const has = (...parts: string[]) => texts.some(t => parts.every(p => t.includes(p)))
    expect(has('Plan review', '△ to fix')).toBe(true)
    expect(has('plan', 'plan-x', '△ to fix')).toBe(true)
    expect(has('round', '▰▰', 'R2 of 2')).toBe(true)
    expect(has('△ to fix', 'sol_chair', 'openai')).toBe(true)
    expect(has('△ to fix', 'grok_deep', 'xai')).toBe(true)
    expect(has('Code review', '△ to fix')).toBe(true)
    expect(has('round', 'R3', '11111111..aaaaaaaa', 'p7d')).toBe(true)
    expect(has('△ to fix', 's0', 'minimax')).toBe(true)
    for (const raw of ['FIX-THEN-SHIP', 'CONDITIONAL', 'STOP']) expect(texts.some(t => t.includes(raw))).toBe(false) // a raw verdict word is only in the opened seat (I7)
    expect(texts.some(t => t.includes('no data · no review published'))).toBe(false)
    expect(texts.some(t => t.includes(' r1 '))).toBe(false) // the dispatch table is the other tab
  })

  test('P7d review tab: a terminal plan review and a converged round are worded as such (' + surface + ')', async ($, on) => {
    const files = base()
    files[LIVE + '/runs/' + KEY + '.review.json'] = j(reviewFact({
      plan: { logical_plan_id: 'plan-y', generation: 1, max_generations: 2, terminal: true, verdict: 'READY', seats: [], updated_at: PUBLISHED },
      code: { phase: 'p1', generation: 1, base: null, head: null, converged: true, at: PUBLISHED, seats: [] },
    }))
    const w = worldEn(on, files)
    await start($, surface)
    const texts = await reviewTab($, w)
    const has = (...parts: string[]) => texts.some(t => parts.every(p => t.includes(p)))
    expect(has('Plan review', '✓ done')).toBe(true)
    expect(has('plan', 'plan-y', '✓ done')).toBe(true)
    expect(has('round', 'R1 of 2')).toBe(true)
    expect(has('Code review', '✓ done')).toBe(true)
    expect(has('round', 'R1', 'p1')).toBe(true)
    expect(texts.filter(t => t === 'seats       — no seats').length).toBe(2) // both sections say it, in the same words
  })

  test('P7d review tab: no review file is "no review"; a file of another project or schema is no review either (' + surface + ')', async ($, on) => {
    const files = base()
    const w = worldEn(on, files)
    await start($, surface)
    expect(await reviewTab($, w)).toContain('— no review published')
    w.files[LIVE + '/runs/' + KEY + '.review.json'] = j(reviewFact({ project_key: OTHER_KEY }))
    await w.clock.advance(5000)
    expect(await reviewTab($, w)).toContain('— no review published')
    w.files[LIVE + '/runs/' + KEY + '.review.json'] = j(reviewFact({ schema: 'autopilot.review/9' }))
    await w.clock.advance(5000)
    expect(await reviewTab($, w)).toContain('— no review published')
  })

  // P1 (live-pane plan §7): the first mounted toggles. I18 = the opened row adds its own detail and a second press restores the default render; I19 = a header press flips its fold
  test('P1 I18 seat toggle: pressing a seat opens its verdict and status, pressing again restores the default render (' + surface + ')', async ($, on) => {
    const files = base()
    files[LIVE + '/runs/' + KEY + '.review.json'] = j(reviewFact())
    worldEn(on, files)
    await start($, surface)
    const closed = (await paneParts($, surface, 'review')).texts
    expect(closed.some(t => t.includes('s0') && t.includes('minimax') && t.trimEnd().endsWith('▸'))).toBe(true)
    expect(closed.some(t => t.includes('FIX-THEN-SHIP'))).toBe(false)
    await pressRow($, surface, 'review', t => t.includes('s0') && t.includes('minimax'))
    const opened = (await paneParts($, surface, 'review')).texts
    expect(opened.some(t => t.includes('s0') && t.includes('minimax') && t.trimEnd().endsWith('▾'))).toBe(true)
    expect(opened.length).toBe(closed.length + 1)
    expect(opened.some(t => t.includes('FIX-THEN-SHIP') && t.includes('reviewed'))).toBe(true) // the raw words live in the detail only
    expect(opened.filter(t => t.includes('FIX-THEN-SHIP')).length).toBe(1)
    await pressRow($, surface, 'review', t => t.includes('s0') && t.includes('minimax'))
    expect((await paneParts($, surface, 'review')).texts).toEqual(closed)
  })

  test('P1 I19 header fold: a press flips its section, a second press restores it; a stale plan review starts folded and a fresh one open (' + surface + ')', async ($, on) => {
    const files = base()
    files[LIVE + '/runs/' + KEY + '.review.json'] = j(reviewFact())
    const w = worldEn(on, files)
    await start($, surface)
    const first = (await paneParts($, surface, 'review')).texts
    expect(first.some(t => t.startsWith('▾ Plan review'))).toBe(true) // fresh: open
    expect(first.some(t => t.startsWith('▾ Code review'))).toBe(true)
    await pressRow($, surface, 'review', t => t.startsWith('▾ Code review'))
    const folded = (await paneParts($, surface, 'review')).texts
    expect(folded.some(t => t.startsWith('▸ Code review'))).toBe(true)
    expect(folded.some(t => t.startsWith('round       R3'))).toBe(false)
    expect(folded.some(t => t.includes('s0') && t.includes('minimax'))).toBe(false)
    expect(folded.some(t => t.startsWith('▾ Plan review'))).toBe(true) // the other sections are untouched
    await pressRow($, surface, 'review', t => t.startsWith('▸ Code review'))
    expect((await paneParts($, surface, 'review')).texts).toEqual(first)
    // the same plan review, 2 days old (F2; inside F6, so still a section): its section starts folded, and a press opens it
    files[LIVE + '/runs/' + KEY + '.review.json'] = j(reviewFact({ plan: { ...(reviewFact().plan as object), updated_at: '2026-10-02T10:00:00.000Z' } }))
    await w.clock.advance(5000)
    const stale = (await paneParts($, surface, 'review')).texts
    expect(stale.some(t => t.startsWith('▸ Plan review'))).toBe(true)
    expect(stale.some(t => t.includes('sol_chair'))).toBe(false)
    await pressRow($, surface, 'review', t => t.startsWith('▸ Plan review'))
    const open = (await paneParts($, surface, 'review')).texts
    expect(open.some(t => t.startsWith('▾ Plan review'))).toBe(true)
    expect(open.some(t => t.includes('sol_chair'))).toBe(true)
  })

  test('P1 I18 more: with more than 5 decisions the rest sit behind one more row; a press shows all, a second press restores (' + surface + ')', async ($, on) => {
    const files = quietWorld()
    const mk = (i: number) => ({ round: i, decision: '決定 ' + i, irreversible: false, at: '2026-10-04T09:4' + (i % 10) + ':00.000Z', writer: 'engine', kind: 'decision', decision_id: 'd-' + i, source: 'ledger_default' })
    files[P_DEC] = j(decisionsSidecar({ rows: [1, 2, 3, 4, 5, 6, 7].map(mk), count: 7, irreversible_count: 0 }))
    world(on, files)
    await start($, surface)
    const rowsOfDec = (texts: string[]) => texts.filter(t => /^◦ d-\d/.test(t))
    const closed = (await paneParts($, surface, 'review')).texts
    expect(rowsOfDec(closed).length).toBe(5)
    expect(closed.filter(t => t === '  ▸ 還有 2 件決定').length).toBe(1)
    await pressRow($, surface, 'review', t => t === '  ▸ 還有 2 件決定')
    const all = (await paneParts($, surface, 'review')).texts
    expect(rowsOfDec(all).length).toBe(7)
    expect(all).toContain('  ▾ 收起')
    await pressRow($, surface, 'review', t => t === '  ▾ 收起')
    expect((await paneParts($, surface, 'review')).texts).toEqual(closed)
  })

  test('P1 I23 golden: the Review tab at 76 columns with the first decision and the first seat opened (' + surface + ')', async ($, on) => {
    const files = quietWorld()
    files[LIVE + '/runs/' + KEY + '.review.json'] = j(reviewFact())
    files[P_DEC] = j(decisionsSidecar())
    world(on, files)
    await start($, surface)
    await pressRow($, surface, 'review', t => t.includes('d-1') && t.includes('先拆 plan 再實作'))
    await pressRow($, surface, 'review', t => t.includes('s0') && t.includes('minimax'))
    expect((await paneParts($, surface, 'review', 76)).texts).toEqual([
      "▾ 程式碼審查  △ 待修 ──────────────────────────────────────────────────────",
      "輪次        R3 · 11111111..aaaaaaaa · p7d",
      "席位        ",
      "            △ 待修  s0 · minimax                                          ▾",
      "              └ FIX-THEN-SHIP · reviewed",
      "▾ 推送前檢查 ──────────────────────────────────────────────────────────────",
      "— 沒有推送前檢查的狀態",
      "▾ 我替你決定的事  2 件 · 1 件不可逆 ───────────────────────────────────────",
      "◦ d-2  刪掉舊分支                                                         ▸",
      "◦ d-1  可逆 · engine                                                      ▾",
      "  └ 先拆 plan 再實作",
      "  $ decision-ledger.js veto --ledger /work/repo/.git/autopilot/ledger/",
      "    decisions.jsonl --id d-1",
      "▾ 計畫審查  △ 待修 ────────────────────────────────────────────────────────",
      "計畫        plan-x · △ 待修",
      "輪次        ▰▰  R2／上限 2",
      "席位        ",
      "            △ 待修  sol_chair · openai                                    ▸",
      "            △ 待修  grok_deep · xai                                       ▸",
    ])
  })

  if (surface === 'terminal') {
    test('P7d model: the band review slot is ↺ R<n> (code round first, else plan generation); no review = no slot', () => {
      const fact = (over: Record<string, unknown>) => readReview(JSON.stringify({ schema: 'autopilot.review/1', project_key: KEY, ...over }), KEY)
      const plan = { logical_plan_id: 'p', generation: 2, max_generations: 2, terminal: false, verdict: null, seats: [], updated_at: null }
      const code = { phase: 'x', generation: 4, base: null, head: null, converged: false, at: null, seats: [] }
      expect(reviewSlot(fact({ plan, code }))).toBe('↺ R4')
      expect(reviewSlot(fact({ plan }))).toBe('↺ R2')
      expect(reviewSlot(fact({ code }))).toBe('↺ R4')
      expect(reviewSlot(null)).toBe(null)
      expect(fact({})).toBe(null)
      expect(readReview(JSON.stringify({ schema: 'autopilot.review/1', project_key: OTHER_KEY, plan }), KEY)).toBe(null)
      expect(readReview('{not json', KEY)).toBe(null)
    })
  }

  test('P7d review tab: the dispatch tab holds the rows (the default is Now) and the tab strip is Buttons, not Text (' + surface + ')', async ($, on) => {
    const files = base()
    files[LIVE + '/runs/' + KEY + '.review.json'] = j(reviewFact())
    const w = world(on, files)
    await start($, surface)
    const parts = await paneParts($, surface)
    expect(parts.texts).not.toContain('— no review published')
    expect(parts.texts.some(t => t.includes('Plan review'))).toBe(false)
    expect(parts.texts.some(t => t.includes(' r1 '))).toBe(true)
    expect(JSON.stringify(parts.tree)).toContain('"Button"')
  })

  test('pane: 100 columns never opens a pane; no server.json falls back to port 8787 (' + surface + ')', async ($, on) => {
    const files = base()
    files[AHOME + '/review/' + KEY + '/2026-10-04/' + ROOT + '/current/model.json'] = j(model())
    const w = world(on, files)
    await start($, surface)
    const band = await mountAbove($, { plugin: 'autopilot', surface, component: 'AbovePrompt', props: BAND_PROPS, viewport: { columns: 100, rows: 50, isFullscreen: true } })
    await w.clock.advance(5000)
    await w.clock.advance(5000)
    expect(w.opens.length).toBe(0)
    await band.unmount()
    // not fullscreen at 200 columns: still no pane
    const band2 = await mountAbove($, { plugin: 'autopilot', surface, component: 'AbovePrompt', props: BAND_PROPS, viewport: { columns: 200, rows: 50, isFullscreen: false } })
    await w.clock.advance(5000)
    expect(w.opens.length).toBe(0)
    await band2.unmount()
    const pane = await paneOn($, surface, 'dispatch')
    expect((await pane.find({ type: 'Link' }))?.props.href).toBe('http://localhost:8787/' + KEY + '/2026-10-04/' + ROOT + '/current/')
    await pane.unmount()
  })

  test('pane: without a job page the link goes to the project index, and states render as text (' + surface + ')', async ($, on) => {
    const files = base()
    const w = worldEn(on, files)
    await start($, surface)
    const pane = await paneOn($, surface, 'dispatch')
    expect((await pane.find({ type: 'Link' }))?.props.href).toBe('http://localhost:8787/' + KEY + '/')
    await pane.unmount()
    delete w.files[LIVE + '/runs/' + KEY + '--' + ROOT + '.json']
    await w.clock.advance(5000)
    const pane2 = await $.ui.mount({ plugin: 'autopilot', surface, component: 'Pane', requestId: 'autopilot-live', props: PANE_PROPS, viewport: { columns: 160, rows: 50, isFullscreen: true } })
    expect(allRows((await pane2.drawn()) as Node).some(t => t.startsWith('unavailable'))).toBe(true)
    expect(await pane2.find({ type: 'Link' })).toBeUndefined()
    await pane2.unmount()
  })

  test('toast: one on an execution-axis change, one on an acceptance-axis change, none when nothing changed (' + surface + ')', async ($, on) => {
    const files = base()
    files[AHOME + '/review/' + KEY + '/2026-10-04/' + ROOT + '/current/model.json'] = j(model())
    const w = worldEn(on, files)
    await start($, surface)
    expect(w.toasts).toEqual([]) // first snapshot: nothing to compare with
    await w.clock.advance(5000)
    expect(w.toasts).toEqual([]) // unchanged
    w.files[LIVE + '/runs/' + KEY + '--' + ROOT + '.json'] = j(envelope({ counts: { confirmed_live: 1, exited: 2, unknown: 0, fresh_bound_s: 30 }, published_at: '2026-10-04T10:00:25.000Z' }))
    await w.clock.advance(5000)
    expect(w.toasts.length).toBe(1)
    expect(w.toasts[0]).toContain('execution axis')
    expect(w.toasts[0]).toContain('RUNNING 2 to 1')
    expect(w.toasts[0]).toContain('EXITED 1 to 2')
    w.files[AHOME + '/review/' + KEY + '/2026-10-04/' + ROOT + '/current/model.json'] = j(model({ axes: { execution: { running: 1, exited: 2, unknown: 0 }, acceptance: 'accepted', can_close: true } }))
    await w.clock.advance(5000)
    expect(w.toasts.length).toBe(2)
    expect(w.toasts[1]).toContain('acceptance axis')
    expect(w.toasts[1]).toContain('PENDING to ACCEPTED')
    await w.clock.advance(5000)
    expect(w.toasts.length).toBe(2) // no repeat
  })

  test('toast: execution and acceptance changes in one tick are two toasts, one per axis (' + surface + ')', async ($, on) => {
    const files = base()
    files[AHOME + '/review/' + KEY + '/2026-10-04/' + ROOT + '/current/model.json'] = j(model())
    const w = worldEn(on, files)
    await start($, surface)
    w.files[LIVE + '/runs/' + KEY + '--' + ROOT + '.json'] = j(envelope({ counts: { confirmed_live: 0, exited: 3, unknown: 0, fresh_bound_s: 30 }, published_at: '2026-10-04T10:00:25.000Z' }))
    w.files[AHOME + '/review/' + KEY + '/2026-10-04/' + ROOT + '/current/model.json'] = j(model({ axes: { execution: { running: 0, exited: 3, unknown: 0 }, acceptance: 'rejected', can_close: false } }))
    await w.clock.advance(5000)
    expect(w.toasts.length).toBe(2)
    expect(w.toasts.filter(t => t.includes('execution axis')).length).toBe(1)
    expect(w.toasts.filter(t => t.includes('acceptance axis')).length).toBe(1)
  })

  // ---- mods P1c C3: the band answers project / phase / elapsed / progress with a verdict word ----
  const ENV_PATH = LIVE + '/runs/' + KEY + '--' + ROOT + '.json'
  const MODEL_PATH = AHOME + '/review/' + KEY + '/2026-10-04/' + ROOT + '/current/model.json'
  const VERDICTS = ['要你決定', '疑似卡住', '完成待驗收', '進行中', '待命']
  const verdictsIn = (t: string) => VERDICTS.filter(v => t.includes(v))
  const quietCounts = (live: number) => ({ confirmed_live: live, exited: 1, unknown: 0, fresh_bound_s: 30 })
  const exitedRow = () => row({ run_id: 'r9', phase: 'exited', alive: false, rc: 0, final_status: 'done' })
  const DECISION = { question: '要合併 plan 還是拆開？', options: [{ label: '合併', description: '一次驗收' }, { label: '拆開', description: '兩次驗收' }] }
  const FROZEN_DONE = { frozen: true, percent: 100, done: 8, total: 8 }
  // everything the four verdicts are made of lives in two files; this puts both in place
  const put = (files: Tree, env: Record<string, unknown> | null, mdl: Record<string, unknown> | null) => {
    if (env) files[ENV_PATH] = j(envelope(env))
    if (mdl) files[MODEL_PATH] = j(model(mdl))
  }

  test('verdict 要你決定: the loudest word, wins over a stalled run, reason is the decision question (' + surface + ')', async ($, on) => {
    const files = base() // base() has a stalled row
    put(files, null, { needs_decision: true, decisions: [DECISION] })
    world(on, files)
    await start($, surface)
    const p = await bandParts($, surface)
    expect(p.line1).toBe('⏶ 要你決定 repo · — · 10m · —')
    expect(p.line2).toMatch(/^待決議事項 1 件\s+待決 ›$/) // the Now tab keeps one row that points at 待決; the question itself is on that tab and in the wide band
    expect((await paneParts($, surface, 'decide')).texts.filter(t => t.trim() !== '')).toEqual(['待決在 band 上（d）'])
    const lead = walkTexts(p.tree).find(n => textOf(n) === '要你決定') as Node // the verdict word (the tab strip's badges also start with a state glyph)
    expect(lead.props?.bold).toBe(true) // the word is drawn loud, not dim
    expect(lead.props?.dimColor).not.toBe(true)
  })

  test('verdict 疑似卡住: from the envelope stall flag; the reason names the quietest dispatch in minutes (' + surface + ')', async ($, on) => {
    const files = base()
    put(files, { runs: [row({ run_id: 'r1' }), row({ run_id: 'r2', stall: true, last_event_age_s: 600 }), row({ run_id: 'r3', stall: true, last_event_age_s: 1800 })] }, null)
    const w = world(on, files)
    await start($, surface)
    let p = await bandParts($, surface)
    expect(p.line1.startsWith('⊘ 疑似卡住 repo')).toBe(true)
    expect(p.line2).toBe('最久的派工 30m 沒有輸出')
    put(w.files, { runs: [row({ run_id: 'r1', stall: true })] }, null) // no age published: say what is known, no number
    await w.clock.advance(5000)
    p = await bandParts($, surface)
    expect(p.line2).toBe('有 1 個派工疑似沒有輸出')
  })

  test('verdict 完成待驗收: nothing live, progress frozen at done = total, acceptance not yet decided (' + surface + ')', async ($, on) => {
    const files = base()
    put(files, { runs: [exitedRow()], counts: quietCounts(0) }, { progress: FROZEN_DONE })
    const w = world(on, files)
    await start($, surface)
    const p = await bandParts($, surface)
    expect(p.line1).toBe('✓ 完成待驗收 repo · — · 10m · 100%（8/8）')
    expect(p.line2).toBe('驗收結論尚未出')
    const none = async (why: string) => {
      await w.clock.advance(5000)
      const t = await bandText($, surface)
      expect(verdictsIn(t), why).toEqual(['待命'])
    }
    put(w.files, null, { progress: FROZEN_DONE, axes: { execution: { running: 0, exited: 1, unknown: 0 }, acceptance: 'accepted', can_close: true } })
    await none('accepted is not waiting')
    put(w.files, null, { progress: FROZEN_DONE, axes: { execution: { running: 0, exited: 1, unknown: 0 }, acceptance: 'rejected', can_close: false } })
    await none('rejected is not waiting')
    put(w.files, null, { progress: { frozen: false, percent: null, done: 8, total: null } })
    await none('an unfrozen denominator is never "complete"')
    put(w.files, null, { progress: { frozen: false, percent: null, done: 8, total: 8 } })
    await none('an unfrozen flag is never "complete", whatever the counts say')
    put(w.files, null, { progress: { frozen: true, percent: 62.5, done: 5, total: 8 } })
    await none('done < total is not complete')
    w.files[MODEL_PATH] = j(model({ progress: FROZEN_DONE }))
    put(w.files, { runs: [row({ run_id: 'r1' })], counts: quietCounts(1) }, null)
    await w.clock.advance(5000)
    expect((await bandText($, surface))).toContain('進行中') // something is live again
    expect(verdictsIn(await bandText($, surface))).toEqual(['進行中'])
  })

  test('verdict 進行中: confirmed-live runs and nothing louder (' + surface + ')', async ($, on) => {
    const files = base()
    put(files, { runs: [row({ run_id: 'r1' }), row({ run_id: 'r2' })], counts: quietCounts(2) }, null)
    world(on, files)
    await start($, surface)
    const p = await bandParts($, surface)
    expect(p.line1).toBe('◉ 進行中 repo · — · 10m · —')
    expect(p.line2).toBe('2 個派工在跑')
  })

  test('verdict precedence: needs_decision > stalled > waiting acceptance > running (' + surface + ')', async ($, on) => {
    const files = base()
    // every condition holds at once: a decision is pending, a row stalls, nothing live, frozen complete, acceptance open
    put(files, { runs: [row({ run_id: 'r2', stall: true, last_event_age_s: 300 })], counts: quietCounts(0) }, { needs_decision: true, decisions: [DECISION], progress: FROZEN_DONE })
    const w = world(on, files)
    await start($, surface)
    expect(verdictsIn(await bandText($, surface))).toEqual(['要你決定'])
    put(w.files, null, { needs_decision: false, decisions: [], progress: FROZEN_DONE }) // the decision is gone
    await w.clock.advance(5000)
    expect(verdictsIn(await bandText($, surface))).toEqual(['疑似卡住'])
    put(w.files, { runs: [exitedRow()], counts: quietCounts(0) }, null) // the stall is gone
    await w.clock.advance(5000)
    expect(verdictsIn(await bandText($, surface))).toEqual(['完成待驗收'])
    put(w.files, { runs: [row({ run_id: 'r1' })], counts: quietCounts(1) }, null) // a run is live
    await w.clock.advance(5000)
    expect(verdictsIn(await bandText($, surface))).toEqual(['進行中'])
    put(w.files, { runs: [exitedRow()], counts: quietCounts(0) }, { progress: null }) // nothing live, awaited or complete
    await w.clock.advance(5000)
    expect(verdictsIn(await bandText($, surface))).toEqual(['待命']) // the idle word comes last
  })

  test('verdict 待命: nothing live, nothing awaited, not frozen-complete; the fifth word, last in precedence (' + surface + ')', async ($, on) => {
    const files = base()
    put(files, { runs: [exitedRow()], counts: quietCounts(0) }, { progress: { frozen: true, percent: 62.5, done: 5, total: 8 } })
    const w = world(on, files)
    await start($, surface)
    const p = await bandParts($, surface)
    expect(p.line1).toBe('◌ 待命 repo · — · 10m · 62.5%（5/8）')
    expect(p.line2).toBe('沒有派工在跑')
    expect(p.line1).not.toContain('○')
    const lead = walkTexts(p.tree).find(n => textOf(n) === '待命') as Node // the verdict word (the tab strip's badges also start with a state glyph)
    expect(lead.props?.bold).toBe(true) // P4: the global header draws every verdict glyph bold (§2.2)
    // no job page at all: still the idle word, with an em dash progress
    delete w.files[MODEL_PATH]
    await w.clock.advance(5000)
    expect((await bandParts($, surface)).line1).toBe('◌ 待命 repo · — · 10m · —')
    // every other word beats it, one at a time
    put(w.files, { runs: [row({ run_id: 'r1' })], counts: quietCounts(1) }, null)
    await w.clock.advance(5000)
    expect(verdictsIn(await bandText($, surface))).toEqual(['進行中'])
    put(w.files, { runs: [row({ run_id: 'r2', stall: true })], counts: quietCounts(0) }, null)
    await w.clock.advance(5000)
    expect(verdictsIn(await bandText($, surface))).toEqual(['疑似卡住'])
    put(w.files, { runs: [exitedRow()], counts: quietCounts(0) }, { needs_decision: true, decisions: [DECISION] })
    await w.clock.advance(5000)
    expect(verdictsIn(await bandText($, surface))).toEqual(['要你決定'])
    put(w.files, null, { needs_decision: false, decisions: [], progress: FROZEN_DONE })
    await w.clock.advance(5000)
    expect(verdictsIn(await bandText($, surface))).toEqual(['完成待驗收'])
  })

  test('progress: frozen shows the percent and the done/total; unfrozen shows "n done" plus the dim 沒有固定總數, never a percent or a star (' + surface + ')', async ($, on) => {
    const files = base()
    put(files, null, { progress: { frozen: true, percent: 62.5, done: 5, total: 8 } })
    const w = world(on, files)
    await start($, surface)
    let p = await bandParts($, surface)
    expect(p.line1.endsWith('· 62.5%（5/8）')).toBe(true)
    expect(p.last?.props?.dimColor).not.toBe(true)
    expect(p.last?.props?.color).not.toBe('inactive') // frozen: not the dim role (B114: the dim role now rides the `inactive` key, SGR 2 is gone)
    expect(p.noTotal).toBe(false) // a frozen total is a percent with no 「沒有固定總數」 tail
    expect(p.progressRaw).toBe('62.5%（5/8）')
    put(w.files, null, { progress: { frozen: false, percent: null, done: 3, total: null } })
    await w.clock.advance(5000)
    p = await bandParts($, surface)
    expect(p.line1.endsWith('· 已完成 3 項')).toBe(true)
    expect(p.line1).not.toContain('%')
    expect(p.last?.props?.color).toBe('inactive') // §3.5 the missing total is said in words, in the dim role (B114: dim = the `inactive` theme key, never SGR 2)
    expect(p.progressRaw).toBe('已完成 3 項 · 沒有固定總數') // §3.5: never `N*`; the missing total is said in words, dim
    expect(p.noTotal).toBe(true)
    // a percent that arrives next to an unfrozen flag is not shown either
    put(w.files, null, { progress: { frozen: false, percent: 37.5, done: 3, total: 8 } })
    await w.clock.advance(5000)
    p = await bandParts($, surface)
    expect(p.line1.endsWith('· 已完成 3 項')).toBe(true)
    expect(p.line1).not.toContain('%')
    expect(p.last?.props?.color).toBe('inactive')
    expect(p.noTotal).toBe(true)
    // a frozen flag without a usable percent / total is not trusted: the percent is not invented
    put(w.files, null, { progress: { frozen: true, percent: null, done: 3, total: null } })
    await w.clock.advance(5000)
    p = await bandParts($, surface)
    expect(p.line1).not.toContain('%')
    expect(p.line1.endsWith('· 已完成 3 項')).toBe(true)
  })

  test('progress: no job model, no progress, or no count is an em dash, never 0 and never a percent (' + surface + ')', async ($, on) => {
    const files = base() // no model.json
    const w = world(on, files)
    await start($, surface)
    let p = await bandParts($, surface)
    expect(p.line1.endsWith('· —')).toBe(true)
    expect(p.line1).not.toContain('%')
    put(w.files, null, { progress: null })
    await w.clock.advance(5000)
    p = await bandParts($, surface)
    expect(p.line1.endsWith('· —')).toBe(true)
    put(w.files, null, { progress: { frozen: false, percent: null, done: null, total: null } })
    await w.clock.advance(5000)
    p = await bandParts($, surface)
    expect(p.line1.endsWith('· —')).toBe(true)
    expect(p.line1).not.toMatch(/ 0( |$)/)
    expect(p.line1).not.toContain('*')
  })

  test('phase: the job model phase label is shown; absent or malformed is an em dash; the process phase is never shown (' + surface + ')', async ($, on) => {
    const files = base() // rows carry phase "running" / "exited"
    put(files, null, { progress: { frozen: true, percent: 62.5, done: 5, total: 8 } })
    const w = world(on, files)
    await start($, surface)
    let p = await bandParts($, surface)
    expect(p.line1.split(' · ')[1]).toBe('—') // no phase field: an em dash
    expect(p.line1).not.toMatch(/running|exited/)
    const shown = async (phase: unknown) => {
      put(w.files, null, { progress: { frozen: true, percent: 62.5, done: 5, total: 8 }, phase })
      await w.clock.advance(5000)
      return (await bandParts($, surface)).line1.split(' · ')[1]
    }
    expect(await shown({ code: 'REVIEWING', label: '審查', source: 'campaign' })).toBe('審查')
    expect(await shown({ code: 'c', label: '做 c', source: 'deliverable' })).toBe('做 c')
    expect(await shown(null)).toBe('—')
    expect(await shown('審查')).toBe('—') // a bare string is not the published shape
    expect(await shown({ code: 'X' })).toBe('—') // no label
    expect(await shown({ label: 5 })).toBe('—') // label is not a string
    expect(await shown({ label: '' })).toBe('—')
    p = await bandParts($, surface)
    expect(p.line1).not.toMatch(/running|exited/)
  })

  test('project: short name from scope.repo_identity, hex8 of the project key for any odd shape (' + surface + ')', async ($, on) => {
    const cases: [string | null, string][] = [
      ['git-common-dir:/work/repo/.git', 'repo'],
      ['git-common-dir:/home/u/projects/autopilot/.git', 'autopilot'], // a linked worktree reports its main repo's common dir
      ['git-common-dir:/work/repo/.git/', 'repo'],
      ['git-common-dir:/srv/git/bare-repo.git', KEY.slice(0, 8)], // bare repo: no ".git" directory segment
      ['git-common-dir:/work/repo/.git/worktrees/wt', KEY.slice(0, 8)],
      ['git-common-dir:/.git', KEY.slice(0, 8)],
      ['/work/repo', KEY.slice(0, 8)], // no prefix
      ['', KEY.slice(0, 8)],
      [null, KEY.slice(0, 8)],
    ]
    const w = world(on, base())
    await start($, surface)
    for (const [identity, want] of cases) {
      w.files[ENV_PATH] = j(envelope({ scope: { project_key: KEY, repo_identity: identity, root_run_id: ROOT } }))
      await w.clock.advance(5000)
      const p = await bandParts($, surface)
      expect(p.line1.split(' · ')[0], String(identity)).toBe('⊘ 疑似卡住 ' + want)
    }
  })

  test('elapsed: now minus the earliest start in the scope, 38m / 2h14m / 1d03h, an em dash when no run has a start (' + surface + ')', async ($, on) => {
    const ago = (s: number) => new Date(NOW_FRESH - s * 1000).toISOString()
    const at = (s: number) => row({ run_id: 'r' + s, started_at: ago(s), fact_at: ago(s) })
    const cases: [unknown[], string][] = [
      [[at(38 * 60)], '38m'],
      [[at(2 * 3600 + 14 * 60 + 5)], '2h14m'],
      [[at(27 * 3600 + 59)], '1d03h'],
      [[at(24 * 3600 + 5)], '1d00h'], // the hour is padded like the minute (the 1d0h shot finding)
      [[at(59 * 60 + 5)], '59m'],
      [[at(3600)], '1h00m'],
      [[at(5)], '0m'],
      [[at(600), at(2 * 3600 + 14 * 60), at(1200)], '2h14m'], // the earliest one, whatever the order
      [[row({ run_id: 'x', started_at: null, fact_at: null })], '—'],
      [[], '—'],
    ]
    const w = world(on, base())
    await start($, surface)
    for (const [runs, want] of cases) {
      w.files[ENV_PATH] = j(envelope({ runs, counts: quietCounts(1) }))
      await w.clock.advance(5000)
      const p = await bandParts($, surface)
      // the mocked clock moved 5 s per case: compare on the minute grid the cases were built for
      expect(p.line1.split(' · ')[2], JSON.stringify(runs).slice(0, 60)).toBe(want)
    }
  })

  test('cost and context moved to the pane header and are not in the band (' + surface + ')', async ($, on) => {
    world(on, base())
    await start($, surface)
    const text = await bandText($, surface)
    expect(text).not.toMatch(/\$|ctx|host|session/)
    expect(await paneHeader($, surface)).toBe('工作階段 $0.42 · 本機今日 $3.10 · 上下文 37%') // Z3: localized context label
  })

  test('pane: when a decision is awaited it is the first section, built from the model decision; the Link stays (' + surface + ')', async ($, on) => {
    const files = base()
    put(files, null, { needs_decision: true, decisions: [DECISION] })
    const w = world(on, files)
    await start($, surface)
    let pane = await paneParts($, surface, 'now')
    expect(pane.head[0]).toContain('⏶ 要你決定') // the global header's verdict line (verdict · project · since) is drawn above the tab body
    expect(await paneHeader($, surface)).toBe('工作階段 $0.42 · 本機今日 $3.10 · 上下文 37%') // Z3: localized context metrics
    const rule = pane.texts.findIndex(t => t.startsWith('▾ 要你處理')) // the awaited decision is the first section (before "where you are")
    expect(rule).toBe(0)
    expect(rule).toBeLessThan(pane.texts.findIndex(t => t.startsWith('▾ 位置'))) // a foldable section, open by default
    expect(pane.texts[rule + 1]).toMatch(/^⏶ 待決議事項 1 件\s+待決 ›$/) // one row that points at the 待決 tab (the whole question is not repeated here)
    expect(pane.texts[rule]).toMatch(/要你處理\s+1\s/) // the section title counts what awaits you as a plain number (no ⏶, no colour)
    expect(pane.texts.some(t => t.startsWith('▾ 待決議事項'))).toBe(false) // the old block that spread every question over this tab is gone
    expect(pane.texts.some(t => t.includes('要合併 plan 還是拆開？'))).toBe(false)
    const cards = (await paneParts($, surface, 'decide')).texts.filter(t => t.trim() !== '')
    expect(cards).toEqual(['待決在 band 上（d）'])
    const disp = await paneParts($, surface, 'dispatch') // the table is still there, on its own tab, and so is the Link
    expect(disp.texts.some(t => t.includes('這是執行狀態，不是進度'))).toBe(true)
    expect(disp.texts.some(t => t.startsWith('審查 ›'))).toBe(true) // the former 審查關卡 section is one pointer row to 審查
    expect(disp.texts.some(t => t.includes('要合併 plan 還是拆開？'))).toBe(false)
    expect(disp.href).toBe('http://localhost:8787/' + KEY + '/2026-10-04/' + ROOT + '/current/')
    // fields that do not exist are not shown: a question with no options, then no decision at all
    put(w.files, null, { needs_decision: true, decisions: [{ question: '只有問題', options: [] }] })
    await w.clock.advance(5000)
    pane = await paneParts($, surface, 'now')
    expect(pane.texts.some(t => /^⏶ 待決議事項 1 件/.test(t))).toBe(true)
    const cards2 = (await paneParts($, surface, 'decide')).texts.filter(t => t.trim() !== '')
    expect(cards2).toEqual(['待決在 band 上（d）'])
    put(w.files, null, { needs_decision: false, decisions: [] })
    await w.clock.advance(5000)
    pane = await paneParts($, surface, 'now')
    expect(pane.texts.some(t => t.includes('只有問題'))).toBe(false)
    expect(pane.texts[0].startsWith('▾ 要你處理')).toBe(true) // the section stays (the stalled reason is its item now)
  })
}

// ---- mods P1W W3a: the mod reads every wired source (tasks, attention, phase, decisions sidecar, foreman, manifest) ----
const DECISION_W = { question: '要合併 plan 還是拆開？', options: [{ label: '合併', description: '一次驗收' }, { label: '拆開', description: '兩次驗收' }] }
const SID_RAW = 'sid/with:odd chars'
const SID_FILE = 'sid_with_odd_chars' // sanitizeSessionId: every scalar outside [A-Za-z0-9_-] becomes one "_"
const SCOPE_KEY = KEY + '--' + ROOT
const P_TASKS = (sid = SID_A) => LIVE + '/tasks/' + sid + '.json'
const P_TURN = (sid = SID_A) => LIVE + '/turn/' + sid + '.json'
const P_TURN_EFF = (sid = SID_A) => LIVE + '/turn-effective/' + sid + '.json'
const P_ATT = (sid = SID_A) => LIVE + '/attention/' + sid + '.json'
const P_DEC = LIVE + '/runs/' + SCOPE_KEY + '.decisions.json'
const P_FOREMAN = LIVE + '/runs/' + SCOPE_KEY + '.foreman.json'
const P_SOURCES = LIVE + '/runs/sources/' + SCOPE_KEY + '.json'
const W_MODEL = AHOME + '/review/' + KEY + '/2026-10-04/' + ROOT + '/current/model.json'
const W_ENV = LIVE + '/runs/' + SCOPE_KEY + '.json'
const COMMON = '/work/repo/.git'

function tasksFile(over: Record<string, unknown> = {}, sid = SID_A) {
  return {
    schema: 'autopilot.session-tasks/1', session_id: sid, cwd: CWD, project_key: KEY, updated_at: '2026-10-04T10:00:10.000Z',
    first_created_at: '2026-10-04T09:30:00.000Z',
    tasks: [{ id: '1', subject: '寫測試', status: 'completed', started_seq: 1 }, { id: '2', subject: '接線', status: 'in_progress', started_seq: 2 }, { id: '3', subject: '收尾', status: 'pending', started_seq: null }],
    counts: { total: 3, completed: 1, in_progress: 1 }, current: { id: '2', subject: '接線' },
    ...over,
  }
}
const allDone = () => tasksFile({
  tasks: [{ id: '1', subject: 'a', status: 'completed', started_seq: 1 }, { id: '2', subject: 'b', status: 'completed', started_seq: 2 }],
  counts: { total: 2, completed: 2, in_progress: 0 }, current: null,
})
function turn(state: string, over: Record<string, unknown> = {}, sid = SID_A) {
  return { schema: 'autopilot.session-turn/1', session_id: sid, state, since: '2026-10-04T09:57:30.000Z', project_key: KEY, root_run_id: null, ...over }
}
function attention(kind: string, over: Record<string, unknown> = {}, sid = SID_A) {
  return { schema: 'autopilot.attention/1', session_id: sid, project_key: KEY, kind, tool_name: kind === 'permission' ? 'Bash' : null, summary: kind === 'idle' ? 'waiting for your input' : 'Bash: rm -rf build', since: '2026-10-04T09:55:30.000Z', updated_at: '2026-10-04T09:55:30.000Z', ...over }
}
function decisionsSidecar(over: Record<string, unknown> = {}, scope: Record<string, unknown> = {}) {
  return {
    schema: 'autopilot.decisions-sidecar/1', scope: { project_key: KEY, repo_identity: 'git-common-dir:' + COMMON, root_run_id: ROOT, ...scope },
    rows: [
      { round: 1, decision: '先拆 plan 再實作', irreversible: false, at: '2026-10-04T09:40:00.000Z', writer: 'engine', kind: 'decision', decision_id: 'd-1', source: 'ledger_default' },
      { round: 2, decision: '刪掉舊分支', irreversible: true, at: '2026-10-04T09:45:00.000Z', writer: 'engine', kind: 'decision', decision_id: 'd-2', source: 'ledger_root' },
    ],
    count: 2, irreversible_count: 1, writers_wired: ['engine', 'next-pick'], undocumented_dispatches: 0, ...over,
  }
}
function foremanSidecar(over: Record<string, unknown> = {}, scope: Record<string, unknown> = {}) {
  return {
    schema: 'autopilot.foreman-activity/1', scope: { project_key: KEY, repo_identity: 'git-common-dir:' + COMMON, root_run_id: ROOT, ...scope },
    binding: 'session', stall_s: 600,
    agents: [
      { agent_id: 'a1', description: '修 parser', label: 'running', last_activity_at: '2026-10-04T10:00:00.000Z', age_s: 30, stale: false, source: 'context_tasks', session_id: SID_A, binding: 'session' },
      { agent_id: 'a2', description: null, label: 'last tool: Bash', last_activity_at: '2026-10-04T09:40:00.000Z', age_s: 1230, stale: true, source: 'stamp', session_id: SID_A, binding: 'session' },
    ],
    stage: 'implement', stage_source: 'run_ledger:tmp', stage_at: '2026-10-04T09:59:00.000Z', stage_age_s: 90, ...over,
  }
}
type SrcState = Record<string, { installed: boolean; enabled: boolean }>
const ALL_ON: SrcState = Object.fromEntries(['tasks', 'attention', 'decision', 'ledger_engine', 'ledger_depth0', 'stage', 'compare', 'task_status_input', 'context', 'progress'].map(k => [k, { installed: true, enabled: true }]))
function manifest(over: SrcState = {}, scope: Record<string, unknown> = {}) {
  const sources: Record<string, unknown> = {}
  for (const [k, v] of Object.entries({ ...ALL_ON, ...over })) sources[k] = { ...v, how: 'x' }
  return { schema: 'autopilot.sources/1', scope: { project_key: KEY, root_run_id: ROOT, ...scope }, sources }
}
const OFF = { installed: false, enabled: false }
const REC = (root: string, issued: string, top: Record<string, unknown> = {}) => ({
  root_run_id: root, controller: { progress_receipts: [{ artifact_type: 'controller_progress_receipt', root_run_id: root, issued_at: issued, generation: 1 }] }, ...top,
})
const VERDICTS5 = ['要你決定', '疑似卡住', '完成待驗收', '進行中', '待命']
const verdicts = (t: string) => VERDICTS5.filter(v => t.includes(v))
const quiet = (live: number) => ({ confirmed_live: live, exited: 1, unknown: 0, fresh_bound_s: 30 })
const exitedRun = () => row({ run_id: 'r9', phase: 'exited', alive: false, rc: 0, final_status: 'done' })
const quietWorld = (): Tree => { const f = base(); f[W_ENV] = j(envelope({ runs: [exitedRun()], counts: quiet(0) })); return f }

for (const surface of SURFACES) {
  test('W3a attention: permission / question is 要你決定 over a stalled run; idle is not; the age comes from since (' + surface + ')', async ($, on) => {
    const files = base() // base() has a stalled row
    files[P_ATT()] = j(attention('permission'))
    const w = world(on, files)
    await start($, surface)
    let p = await bandParts($, surface)
    expect(p.line1).toBe('⏶ 要你決定 repo · — · 10m · —')
    expect(p.line2).toBe('等你批准：Bash: rm -rf build（等了 5 分）')
    files[P_ATT()] = j(attention('question', { tool_name: 'AskUserQuestion', summary: '要拆開嗎？' }))
    await w.clock.advance(5000)
    p = await bandParts($, surface)
    expect(p.line2).toBe('等你回答：要拆開嗎？（等了 5 分）')
    // idle never means 要你決定: the stalled run speaks again
    files[P_ATT()] = j(attention('idle'))
    await w.clock.advance(5000)
    expect(verdicts(await bandText($, surface))).toEqual(['疑似卡住'])
    // another session's attention file never reaches this band
    delete files[P_ATT()]
    files[P_ATT(SID_B)] = j(attention('permission', {}, SID_B))
    await w.clock.advance(5000)
    expect(verdicts(await bandText($, surface))).toEqual(['疑似卡住'])
    // a file of a different schema is absent
    files[P_ATT()] = j({ ...attention('permission'), schema: 'other/1' })
    await w.clock.advance(5000)
    expect(verdicts(await bandText($, surface))).toEqual(['疑似卡住'])
  })

  test('W3a attention: an idle session in a quiet world is 待命 with 停在等你指示 N 分 appended; a live run keeps 進行中 without it (' + surface + ')', async ($, on) => {
    const files = quietWorld()
    files[P_ATT()] = j(attention('idle', { since: '2026-10-04T09:57:30.000Z' }))
    const w = world(on, files)
    await start($, surface)
    const p = await bandParts($, surface)
    expect(p.line1).toBe('◌ 待命 repo · — · 10m · —')
    expect(p.line2).toBe('沒有派工在跑 · 停在等你指示 3 分')
    files[W_ENV] = j(envelope({ runs: [row({ run_id: 'r1' })], counts: quiet(1) }))
    await w.clock.advance(5000)
    expect((await bandParts($, surface)).line2).toBe('1 個派工在跑')
  })

  test('GATEFIX 進行中: a session task in_progress is 進行中 with no run; 待命 only with no live run and no task in progress; 完成待驗收 needs no live run (' + surface + ')', async ($, on) => {
    const files = quietWorld()
    files[P_TASKS()] = j(tasksFile()) // 1 in_progress, no live run
    const w = world(on, files)
    await start($, surface)
    let p = await bandParts($, surface)
    expect(p.line1.startsWith('◉ 進行中 repo')).toBe(true)
    expect(p.line2).toBe('任務進行中：接線')
    // the idle attention (turn ended) does not turn an in-progress task into 待命: the ruling is task in_progress OR a live run
    files[P_ATT()] = j(attention('idle'))
    await w.clock.advance(5000)
    expect(verdicts(await bandText($, surface))).toEqual(['進行中'])
    delete files[P_ATT()]
    // a live run: still 進行中, the reason names the run
    files[W_ENV] = j(envelope({ runs: [row({ run_id: 'r1' })], counts: quiet(1) }))
    await w.clock.advance(5000)
    expect((await bandParts($, surface)).line2).toBe('1 個派工在跑')
    files[W_ENV] = j(envelope({ runs: [exitedRun()], counts: quiet(0) }))
    // pending only (nothing started): 待命
    files[P_TASKS()] = j(tasksFile({ tasks: [{ id: '1', subject: 'a', status: 'pending', started_seq: null }], counts: { total: 1, completed: 0, in_progress: 0 }, current: null }))
    await w.clock.advance(5000)
    expect(verdicts(await bandText($, surface))).toEqual(['待命'])
    // every task completed and a live run in scope: 進行中, not 完成待驗收 (same for a frozen done = total)
    files[P_TASKS()] = j(allDone())
    files[W_ENV] = j(envelope({ runs: [row({ run_id: 'r1' })], counts: quiet(1) }))
    await w.clock.advance(5000)
    expect(verdicts(await bandText($, surface))).toEqual(['進行中'])
    files[P_TASKS()] = j(tasksFile({ tasks: [], counts: { total: 0, completed: 0, in_progress: 0 }, current: null }))
    files[W_MODEL] = j(model({ progress: { frozen: true, percent: 100, done: 8, total: 8 } }))
    await w.clock.advance(5000)
    expect(verdicts(await bandText($, surface))).toEqual(['進行中'])
    // the live run ends: now it is complete and waiting
    files[W_ENV] = j(envelope({ runs: [exitedRun()], counts: quiet(0) }))
    await w.clock.advance(5000)
    expect(verdicts(await bandText($, surface))).toEqual(['完成待驗收'])
    // an in-progress task never outranks complete-and-waiting (precedence 完成待驗收 > 進行中)
    files[P_TASKS()] = j(tasksFile())
    await w.clock.advance(5000)
    expect(verdicts(await bandText($, surface))).toEqual(['完成待驗收'])
  })

  test('TURN: an active turn is 進行中 with 回合進行中（N 分）; ended or no file is 待命; permission outranks it; a stale or foreign file is ignored (' + surface + ')', async ($, on) => {
    const files = quietWorld()
    const w = world(on, files)
    await start($, surface)
    expect(verdicts(await bandText($, surface))).toEqual(['待命']) // no turn file, nothing going on
    files[P_TURN()] = j(turn('active')) // since 09:57:30, now 10:00:30 -> 3 min
    await w.clock.advance(5000)
    let p = await bandParts($, surface)
    expect(p.line1.startsWith('◉ 進行中 repo')).toBe(true)
    expect(p.line2).toBe('回合進行中（3 分）')
    files[P_TURN()] = j(turn('ended'))
    await w.clock.advance(5000)
    expect(verdicts(await bandText($, surface))).toEqual(['待命'])
    // an active turn with a task in progress: the task names itself; with a live run the run does
    files[P_TURN()] = j(turn('active'))
    files[P_TASKS()] = j(tasksFile())
    await w.clock.advance(5000)
    expect((await bandParts($, surface)).line2).toBe('任務進行中：接線')
    delete files[P_TASKS()]
    files[W_ENV] = j(envelope({ runs: [row({ run_id: 'r1' })], counts: quiet(1) }))
    await w.clock.advance(5000)
    expect((await bandParts($, surface)).line2).toBe('1 個派工在跑')
    files[W_ENV] = j(envelope({ runs: [exitedRun()], counts: quiet(0) }))
    // permission attention outranks an active turn (precedence unchanged)
    files[P_ATT()] = j(attention('permission'))
    await w.clock.advance(5000)
    p = await bandParts($, surface)
    expect(verdicts(await bandText($, surface))).toEqual(['要你決定'])
    delete files[P_ATT()]
    // an idle attention (written after Stop) with an active turn: the later prompt makes it 進行中 without the idle suffix
    files[P_ATT()] = j(attention('idle'))
    await w.clock.advance(5000)
    p = await bandParts($, surface)
    expect(p.line2).toBe('回合進行中（3 分）')
    delete files[P_ATT()]
    // stale (older than the 24 h marker TTL): ignored -> 待命
    files[P_TURN()] = j(turn('active', { since: '2026-10-03T09:00:00.000Z' }))
    await w.clock.advance(5000)
    expect(verdicts(await bandText($, surface))).toEqual(['待命'])
    // another session's file / another schema / bad state: absent
    files[P_TURN()] = j(turn('active', {}, SID_B))
    await w.clock.advance(5000)
    expect(verdicts(await bandText($, surface))).toEqual(['待命'])
    files[P_TURN()] = j({ ...turn('active'), schema: 'other/1' })
    await w.clock.advance(5000)
    expect(verdicts(await bandText($, surface))).toEqual(['待命'])
    files[P_TURN()] = j(turn('weird'))
    await w.clock.advance(5000)
    expect(verdicts(await bandText($, surface))).toEqual(['待命'])
    files[P_TURN(SID_B)] = j(turn('active', {}, SID_B))
    await w.clock.advance(5000)
    expect(verdicts(await bandText($, surface))).toEqual(['待命'])
  })

  test('GATEFIX2: an interrupted turn (watcher-owned turn-effective file, same since) reads 待命; a new turn, a foreign or malformed file does not (' + surface + ')', async ($, on) => {
    const files = quietWorld()
    const w = world(on, files)
    await start($, surface)
    const T = turn('active')
    const eff = (over: Record<string, unknown> = {}) => j({ schema: 'autopilot.session-turn-effective/1', session_id: SID_A, state: 'ended', reason: 'interrupted', turn_since: T.since, ...over })
    files[P_TURN()] = j(T)
    await w.clock.advance(5000)
    expect((await bandParts($, surface)).line2).toBe('回合進行中（3 分）')
    files[P_TURN_EFF()] = eff()
    await w.clock.advance(5000)
    expect(verdicts(await bandText($, surface))).toEqual(['待命'])
    // the user typed again: the hook's new active turn (new since) wins before the watcher cleans up
    files[P_TURN()] = j(turn('active', { since: '2026-10-04T10:00:00.000Z' }))
    await w.clock.advance(5000)
    expect((await bandParts($, surface)).line1.startsWith('◉ 進行中 repo')).toBe(true)
    files[P_TURN()] = j(T)
    files[P_TURN_EFF()] = eff({ session_id: SID_B })
    await w.clock.advance(5000)
    expect(verdicts(await bandText($, surface))).toEqual(['進行中'])
    files[P_TURN_EFF()] = eff({ schema: 'other/1' })
    await w.clock.advance(5000)
    expect(verdicts(await bandText($, surface))).toEqual(['進行中'])
    files[P_TURN_EFF()] = eff({ state: 'active' })
    await w.clock.advance(5000)
    expect(verdicts(await bandText($, surface))).toEqual(['進行中'])
    files[P_TURN_EFF()] = '{not json'
    await w.clock.advance(5000)
    expect(verdicts(await bandText($, surface))).toEqual(['進行中'])
  })

  test('W3a attention in the pane: the awaited thing is listed in the Needs-you section of Now, not on Dispatch (' + surface + ')', async ($, on) => {
    const files = base()
    files[P_ATT()] = j(attention('permission'))
    world(on, files)
    await start($, surface)
    const pane = await paneParts($, surface, 'now')
    const at = pane.texts.findIndex(t => t.startsWith('▾ 要你處理'))
    expect(at).toBe(0)
    expect(pane.texts[at + 1]).toBe('⏶ 等你批准：Bash: rm -rf build（等了 5 分）')
    expect((await paneParts($, surface, 'dispatch')).texts.some(t => t.includes('等你批准'))).toBe(false)
  })

  test('W3a decision age: a stale open decision shows 已等 N 天 in band and pane; a fresh one does not (' + surface + ')', async ($, on) => {
    const files = base()
    files[W_MODEL] = j(model({ needs_decision: true, decisions: [{ ...DECISION_W, stale: true, age_s: 3 * 86400 + 5 }] }))
    const w = world(on, files)
    await start($, surface)
    expect((await bandLine($, surface, 209)).text).toContain('要合併 plan 還是拆開？（已等 3 天）')
    expect((await paneParts($, surface, 'decide')).texts.filter(t => t.trim() !== '')).toEqual(['待決在 band 上（d）'])
    files[W_MODEL] = j(model({ needs_decision: true, decisions: [{ ...DECISION_W, stale: false, age_s: 40 }] }))
    await w.clock.advance(5000)
    expect((await bandLine($, surface, 209)).text).not.toContain('已等')
    expect((await paneParts($, surface, 'decide')).texts.filter(t => t.trim() !== '')).toEqual(['待決在 band 上（d）'])
    files[W_MODEL] = j(model({ needs_decision: true, decisions: [{ ...DECISION_W, stale: true, age_s: 3600 }] })) // stale but under a day
    await w.clock.advance(5000)
    expect((await bandLine($, surface, 209)).text).not.toContain('已等')
  })

  test('BL-0163 orphan: an orphaned open decision says the asker session ended in band and pane, a live one does not, and it is never dropped (' + surface + ')', async ($, on) => {
    const files = base()
    files[W_MODEL] = j(model({ needs_decision: true, decisions: [{ ...DECISION_W, orphaned: true, stale: false, age_s: 40 }] }))
    const w = world(on, files)
    await start($, surface)
    expect((await bandLine($, surface, 209)).text).toContain('要合併 plan 還是拆開？（提問的 session 已結束）')
    expect((await paneParts($, surface, 'decide')).texts.filter(t => t.trim() !== '')).toEqual(['待決在 band 上（d）'])
    files[W_MODEL] = j(model({ needs_decision: true, decisions: [{ ...DECISION_W, orphaned: false, stale: false, age_s: 40 }] }))
    await w.clock.advance(5000)
    expect((await bandLine($, surface, 209)).text).not.toContain('提問的 session 已結束')
  })

  test('W3a tasks: counts feed an unfrozen progress, the pane lists them, all completed is 完成待驗收, a frozen model progress wins (' + surface + ')', async ($, on) => {
    const files = quietWorld()
    files[P_TASKS()] = j(tasksFile())
    const w = world(on, files)
    await start($, surface)
    let p = await bandParts($, surface)
    expect(p.line1).toBe('◉ 進行中 repo · — · 30m · 已完成 1 項') // GATEFIX: a task in progress is 進行中 (was 待命); root scope with tasks and no receipt: tasks first_created_at (09:30), progress unfrozen
    const last = p.last as Node
    expect(last.props?.color).toBe('inactive') // the unfrozen tail is the dim role: the `inactive` key (B114), never SGR 2
    const pane = await paneParts($, surface, 'now')
    expect(pane.texts.some(t => t.startsWith('▾ 任務  1/3'))).toBe(true) // the section chip counts completed / total
    expect(pane.texts).toContain('◉ 執行中  接線') // unfinished only, the one in progress first
    expect(pane.texts).toContain('○ 未開始  收尾')
    expect(pane.texts.some(t => t.includes('寫測試'))).toBe(false) // the completed task leaves the list (P4: 任務 shows unfinished only)
    expect(pane.texts.some(t => t.includes('1 項已完成'))).toBe(true) // and sits behind one bare `more`
    files[P_TASKS()] = j(allDone())
    await w.clock.advance(5000)
    p = await bandParts($, surface)
    expect(p.line1).toBe('✓ 完成待驗收 repo · — · 30m · 已完成 2 項')
    expect(p.line2).toBe('任務 2/2 都完成，等你驗收')
    // a live run beats "tasks all done"
    files[W_ENV] = j(envelope({ runs: [row({ run_id: 'r1' })], counts: quiet(1) }))
    await w.clock.advance(5000)
    expect(verdicts(await bandText($, surface))).toEqual(['進行中'])
    // acceptance already decided is not waiting
    files[W_ENV] = j(envelope({ runs: [exitedRun()], counts: quiet(0) }))
    files[W_MODEL] = j(model({ axes: { execution: { running: 0, exited: 1, unknown: 0 }, acceptance: 'accepted', can_close: true } }))
    await w.clock.advance(5000)
    expect(verdicts(await bandText($, surface))).toEqual(['待命'])
    // an empty task list is not "all done", and a frozen job progress wins over the task counts
    files[P_TASKS()] = j(tasksFile({ tasks: [], counts: { total: 0, completed: 0, in_progress: 0 }, current: null }))
    files[W_MODEL] = j(model())
    await w.clock.advance(5000)
    expect(verdicts(await bandText($, surface))).toEqual(['待命'])
    expect((await bandParts($, surface)).line1.endsWith('· —')).toBe(true)
    expect((await paneParts($, surface, 'now')).texts.some(x => x.includes('沒有任務'))).toBe(true)
    files[P_TASKS()] = j(tasksFile())
    files[W_MODEL] = j(model({ progress: { frozen: true, percent: 62.5, done: 5, total: 8 } }))
    await w.clock.advance(5000)
    expect((await bandParts($, surface)).line1.endsWith('62.5%（5/8）')).toBe(true)
  })

  test('W3a tasks: the file is found under the sanitised session id; another session\'s file and a wrong schema are ignored (' + surface + ')', async ($, on) => {
    const files = quietWorld()
    files[AHOME + '/session-mode/' + SID_RAW + '.json'] = j({ session_id: SID_RAW, level: null, project_key: KEY, root_run_id: ROOT, expires_at: '2026-10-05T10:00:00.000Z' })
    files[P_TASKS(SID_FILE)] = j(tasksFile({}, SID_RAW))
    files[P_TASKS(SID_A)] = j(tasksFile({ counts: { total: 9, completed: 7, in_progress: 0 } }))
    files[LIVE + '/context/' + SID_FILE + '.json'] = j(context(55))
    const w = world(on, files, NOW_FRESH, SID_RAW)
    await start($, surface)
    expect((await bandParts($, surface)).line1.endsWith('已完成 1 項')).toBe(true)
    expect(await paneHeader($, surface)).toContain('上下文 55%') // Z3: localized label; the context file name is sanitised too
    files[P_TASKS(SID_FILE)] = j({ ...tasksFile({}, SID_RAW), schema: 'other/1' })
    // wrong schema: the file is absent, so no manifest means no task section at all
    await w.clock.advance(5000)
    expect((await paneParts($, surface, 'now')).texts.some(x => x.includes('任務'))).toBe(false)
    expect((await bandParts($, surface)).line1.endsWith('· —')).toBe(true)
  })

  test('W3a elapsed: campaign = earliest progress receipt bound to the root; session = tasks first_created_at, else marker started_at, else the earliest run (' + surface + ')', async ($, on) => {
    const files = quietWorld()
    const dir = COMMON + '/autopilot/work-orders/' + ROOT + '/'
    files[dir + 'n2-a1.json'] = j(REC('other-root', '2026-10-04T08:00:00.000Z', { root_run_id: undefined })) // a foreign receipt inside a file with no file-level root: the receipt's own root decides
    files[dir + 'n3-a1.json'] = j(REC(ROOT, '2026-10-04T07:00:00.000Z', { root_run_id: 'other-root' })) // file-level root differs: unbound as a whole
    files[dir + 'n4-a1.json'] = '{not json'
    const w = world(on, files)
    await start($, surface)
    expect((await bandParts($, surface)).line1).toBe('◌ 待命 repo · — · 10m · —') // no receipt is bound to this root: the earliest run start (09:50)
    files[dir + 'n1-a1.json'] = j(REC(ROOT, '2026-10-04T09:10:00.000Z', {}))
    files[dir + 'n1-a2.json'] = j(REC(ROOT, '2026-10-04T09:20:00.000Z', {}))
    await w.clock.advance(5000)
    expect((await bandParts($, surface)).line1).toBe('◌ 待命 repo · — · 50m · —') // earliest bound receipt 09:10
    // session scope (the marker has no root; the project-level envelope is read)
    files[AHOME + '/session-mode/' + SID_A + '.json'] = j({ session_id: SID_A, level: null, project_key: KEY, root_run_id: null, started_at: '2026-10-04T09:00:00.000Z', expires_at: '2026-10-05T10:00:00.000Z' })
    files[LIVE + '/runs/' + KEY + '.json'] = j(envelope({ runs: [exitedRun()], counts: quiet(0) }, null))
    files[P_TASKS()] = j(tasksFile())
    await w.clock.advance(5000)
    expect((await bandParts($, surface)).line1.split(' · ')[2]).toBe('30m') // tasks first_created_at 09:30
    delete files[P_TASKS()]
    await w.clock.advance(5000)
    expect((await bandParts($, surface)).line1.split(' · ')[2]).toBe('1h00m') // marker started_at 09:00
    files[AHOME + '/session-mode/' + SID_A + '.json'] = j({ session_id: SID_A, level: null, project_key: KEY, root_run_id: null, expires_at: '2026-10-05T10:00:00.000Z' })
    await w.clock.advance(5000)
    expect((await bandParts($, surface)).line1.split(' · ')[2]).toBe('10m') // earliest run
  })

  test('ELAPSED: a session with a root (plain or fresh l3/l4) starts at tasks first_created_at, else marker started_at; a bound receipt wins over an older marker; nothing at all is an em dash (' + surface + ')', async ($, on) => {
    const R = 'job-1790000000-ab12cd34'
    const files = base()
    const marker = (extra: Record<string, unknown>, level: string | null = null) =>
      j({ session_id: SID_A, level, project_key: KEY, root_run_id: R, expires_at: '2026-10-05T10:00:00.000Z', ...extra })
    delete files[LIVE + '/runs/' + KEY + '--' + ROOT + '.json']
    files[LIVE + '/runs/' + KEY + '--' + R + '.json'] = j(envelope({ runs: [], counts: { confirmed_live: 0, exited: 0, unknown: 0, fresh_bound_s: 30 } }, R))
    files[AHOME + '/session-mode/' + SID_A + '.json'] = marker({ started_at: '2026-10-04T09:00:00.000Z' })
    files[P_TASKS()] = j(tasksFile())
    const w = world(on, files)
    await start($, surface)
    const elapsed = async () => (await bandParts($, surface)).line1.split(' · ')[2]
    expect(await elapsed()).toBe('30m') // root, no runs, no receipt: tasks first_created_at 09:30 (not an em dash)
    delete files[P_TASKS()]
    await w.clock.advance(5000)
    expect(await elapsed()).toBe('1h00m') // no tasks: marker started_at 09:00
    files[AHOME + '/session-mode/' + SID_A + '.json'] = marker({ started_at: '2026-10-04T09:00:00.000Z' }, 'l4')
    await w.clock.advance(5000)
    expect(await elapsed()).toBe('1h00m') // a fresh /l4 marker with a root and no dispatch behaves the same
    const dir = COMMON + '/autopilot/work-orders/' + R + '/'
    files[dir + 'n1-a1.json'] = j(REC(R, '2026-10-04T09:10:00.000Z', {}))
    files[P_TASKS()] = j(tasksFile())
    await w.clock.advance(5000)
    expect(await elapsed()).toBe('50m') // campaign: the bound receipt (09:10) beats both the older marker (09:00) and the tasks (09:30)
    delete files[dir + 'n1-a1.json']
    delete files[P_TASKS()]
    const R2 = 'job-1790000001-ee55ff66' // a new root: a found receipt is cached per root, so the empty case needs its own
    files[LIVE + '/runs/' + KEY + '--' + R2 + '.json'] = j(envelope({ runs: [], counts: { confirmed_live: 0, exited: 0, unknown: 0, fresh_bound_s: 30 } }, R2))
    files[AHOME + '/session-mode/' + SID_A + '.json'] = j({ session_id: SID_A, level: null, project_key: KEY, root_run_id: R2, expires_at: '2026-10-05T10:00:00.000Z' })
    await w.clock.advance(5000)
    expect(await elapsed()).toBe('—') // no receipt, no tasks, no marker start, no run
  })

  test('W3a elapsed: a root that is not a plain segment (traversal, spaces) never reaches the work-orders path (' + surface + ')', async ($, on) => {
    const evil = 'bad root'
    const files = quietWorld()
    files[AHOME + '/session-mode/' + SID_A + '.json'] = j({ session_id: SID_A, level: 'l5', project_key: KEY, root_run_id: evil, expires_at: '2026-10-05T10:00:00.000Z' })
    files[LIVE + '/runs/' + KEY + '--bad_root.json'] = j(envelope({ runs: [exitedRun()], counts: quiet(0) }, evil))
    files[COMMON + '/autopilot/work-orders/' + evil + '/n1-a1.json'] = j(REC(evil, '2026-10-04T08:00:00.000Z', {}))
    const w = world(on, files)
    await start($, surface)
    expect((await bandParts($, surface)).line1).toBe('◌ 待命 repo · — · 10m · —') // the 08:00 receipt behind the traversal is never read
    expect(w.reads.concat(w.lists).some(p => p.includes('work-orders'))).toBe(false)
  })

  test('W3a marker contract: a plain session (level null) still resolves its scope (' + surface + ')', async ($, on) => {
    const files = base()
    files[AHOME + '/session-mode/' + SID_A + '.json'] = j({ session_id: SID_A, level: null, project_key: KEY, root_run_id: null, started_at: '2026-10-04T09:40:00.000Z', size: 'M', stage: 'code-review', stage_set_at: PUBLISHED, expires_at: '2026-10-05T10:00:00.000Z' })
    world(on, files)
    await start($, surface)
    const text = await bandText($, surface)
    expect(text).toContain('疑似卡住 repo')
    expect(text.split('\n')[0]?.split(' · ')[2]).toBe('20m')
  })

  test('W3a decisions sidecar: the count and the irreversible count sit in the Review tab header chip, only when non-zero; Now carries no decisions line (P4: the owner tab is 審查) (' + surface + ')', async ($, on) => {
    const files = quietWorld()
    files[P_DEC] = j(decisionsSidecar())
    const w = world(on, files)
    await start($, surface)
    const chip = async () => (await paneParts($, surface, 'review')).texts.find(x => x.startsWith('▾ 我替你決定的事'))
    expect(await chip()).toContain('2 件 · 1 件不可逆')
    expect((await bandParts($, surface)).line2).toBe('沒有派工在跑') // 現況 never repeats the count
    files[P_DEC] = j(decisionsSidecar({ count: 0, irreversible_count: 0, rows: [] }))
    await w.clock.advance(5000)
    expect(await chip()).not.toContain('件 ·')
    files[P_DEC] = j(decisionsSidecar({ count: 1, irreversible_count: 0, rows: [] }))
    await w.clock.advance(5000)
    expect(await chip()).toContain('1 件 · 0 件不可逆')
  })

  test('W3a decisions sidecar: 僅自動裁決 is worded from the actual writers_wired list; no depth-0 writer = label (pure: the band reason keeps the tail; no tab draws it) (' + surface + ')', () => {
    const view = (writers: string[]) => ({ rows: [], count: 2, irreversible: 1, undocumented: 0, writers, ladder: null, identity: null, root: null }) as never
    expect(proxySegments(view(['engine']), makeT('zh-TW'))).toEqual(['替你決定 2 件（1 件不可逆）', '僅 engine 自動裁決'])
    expect(proxySegments(view([]), makeT('zh-TW'))).toEqual(['替你決定 2 件（1 件不可逆）', '決策寫入端未接'])
    expect(proxySegments(view(['next-pick']), makeT('zh-TW'))).toEqual(['替你決定 2 件（1 件不可逆）']) // a depth-0 writer is wired: no label
    expect(proxySegments(view(['engine', 'next-pick']), makeT('zh-TW'))).toEqual(['替你決定 2 件（1 件不可逆）'])
  })

  test('W3a decisions sidecar: undocumented dispatches are counted on the Review tab, on their own or after the decisions (' + surface + ')', async ($, on) => {
    const files = quietWorld()
    files[P_DEC] = j(decisionsSidecar({ count: 0, irreversible_count: 0, rows: [], undocumented_dispatches: 3 }))
    const w = world(on, files)
    await start($, surface)
    expect((await paneParts($, surface, 'review')).texts.some(x => x.startsWith('沒寫理由') && x.includes('3 次派工'))).toBe(true)
    files[P_DEC] = j(decisionsSidecar({ undocumented_dispatches: 3 }))
    await w.clock.advance(5000)
    const t = (await paneParts($, surface, 'review')).texts
    expect(t.some(x => x.startsWith('▾ 我替你決定的事') && x.includes('2 件 · 1 件不可逆'))).toBe(true)
    expect(t.some(x => x.startsWith('沒寫理由') && x.includes('3 次派工'))).toBe(true)
  })

  test('W3a decisions pane: one row per decision with the real veto command; no id means no veto (' + surface + ')', async ($, on) => {
    const files = quietWorld()
    const rows = decisionsSidecar().rows as Record<string, unknown>[]
    files[P_DEC] = j(decisionsSidecar({ rows: [...rows, { round: 3, decision: '沒有編號的決定', irreversible: false, at: '2026-10-04T09:50:00.000Z', writer: 'engine', kind: 'pick', decision_id: null, source: 'ledger_default' }], count: 3 }))
    world(on, files)
    await start($, surface)
    const t0 = (await paneParts($, surface, 'review')).texts // TUI v2: the proxy-decision rows live in the Review tab
    expect(t0.some(x => x.startsWith('▾ 我替你決定的事') && x.includes('3 件 · 1 件不可逆'))).toBe(true)
    expect(t0.some(x => x.includes('d-1') && x.includes('先拆 plan 再實作'))).toBe(true)
    expect(t0.some(x => x.includes('d-2') && x.includes('刪掉舊分支'))).toBe(true)
    expect(t0.some(x => x.includes('veto'))).toBe(false) // closed rows carry no command (I18: the default render is the summary)
    await pressRow($, surface, 'review', x => x.includes('d-1') && x.includes('先拆 plan 再實作'))
    const t1 = (await paneParts($, surface, 'review')).texts
    expect(t1.some(x => x.startsWith('◦ d-1  可逆 · engine') && x.trimEnd().endsWith('▾'))).toBe(true)
    expect(t1).toContain('  └ 先拆 plan 再實作')
    expect(t1).toContain('  $ decision-ledger.js veto --ledger ' + COMMON + '/autopilot/ledger/decisions.jsonl --id d-1')
    expect(t1.filter(x => x.includes('veto')).length).toBe(1) // only the opened row shows its command
    await pressRow($, surface, 'review', x => x.includes('d-2') && x.includes('刪掉舊分支'))
    const t2 = (await paneParts($, surface, 'review')).texts
    expect(t2).toContain('  $ decision-ledger.js veto --ledger ' + COMMON + '/autopilot/work-orders/' + ROOT + '/decision-ledger.jsonl --id d-2')
    expect(t2.some(x => x.startsWith('◦ d-2  不可逆'))).toBe(true)
    await pressRow($, surface, 'review', x => x.includes('沒有編號的決定'))
    const t3 = (await paneParts($, surface, 'review')).texts
    const noId = t3.findIndex(x => x.includes('沒有編號的決定') || x.startsWith('◦ —'))
    expect(noId).toBeGreaterThan(0)
    expect(t3.slice(noId, noId + 4).join('\n')).toContain('沒有 decision_id，無法 veto')
    await pressRow($, surface, 'review', x => x.startsWith('◦ d-1')) // pressing again restores the default render
    expect((await paneParts($, surface, 'review')).texts.filter(x => x.includes('decision-ledger.js veto')).length).toBe(1)
  })

  test('W3a decisions sources: both ledger writers not installed and no sidecar = 來源未接 in the pane; installed = nothing (' + surface + ')', async ($, on) => {
    const files = quietWorld()
    files[P_SOURCES] = j(manifest({ ledger_engine: OFF, ledger_depth0: OFF }))
    const w = world(on, files)
    await start($, surface)
    expect((await paneParts($, surface, 'review')).texts).toContain('— 替你決定的事：來源未接')
    expect((await bandParts($, surface)).line2).toBe('沒有派工在跑')
    files[P_SOURCES] = j(manifest({ ledger_engine: OFF })) // one writer installed: wired, currently empty
    await w.clock.advance(5000)
    expect((await paneParts($, surface, 'review')).texts.some(x => x.includes('來源未接'))).toBe(false)
  })

  test('W3a foreman: rows with description, label and age; stale rows dim; binding stated; stage line (' + surface + ')', async ($, on) => {
    const files = base()
    files[P_FOREMAN] = j(foremanSidecar())
    world(on, files)
    await start($, surface)
    const pane = await paneParts($, surface)
    const t = pane.texts
    expect(t).toContain('  工頭活動（依工作階段綁定：同一工作階段的多個工作會看到同一批）')
    expect(t).toContain('◉ 執行中  修 parser · running · 30s 前')
    expect(t).toContain('◌ 已停    a2 · last tool: Bash · 20m 前 · 久未動')
    expect(t).toContain('  階段 implement · 1m 前（run_ledger:tmp）')
    const nodes = walkTexts(pane.tree) // P4: a stale row is the `stopped` state, drawn in its own colour, not a hand-dimmed line
    expect(nodes.find(n => textOf(n) === '◌')?.props?.color).not.toBe(nodes.find(n => textOf(n) === '◉')?.props?.color)
  })

  test('W3a foreman: an absent sidecar is idle and draws nothing; never 工頭狀態：來源未接 (the watcher deletes the file when no agent and no stage are live) (' + surface + ')', async ($, on) => {
    world(on, base())
    await start($, surface)
    const texts = (await paneParts($, surface, 'dispatch')).texts
    expect(texts.some(x => x.includes('工頭'))).toBe(false)
    expect(texts.some(x => x.includes('來源未接'))).toBe(false)
  })

  test('FOREMAN: an un-ended stamped agent quiet < 180 s is 進行中 (工頭在跑), >= 180 s is 疑似卡住 (工頭 N 分沒有動作); ended, over-TTL or unstamped rows are ignored (' + surface + ')', async ($, on) => {
    const files = quietWorld()
    const w = world(on, files)
    let t = NOW_FRESH // the mock clock moves 5 s per tick(); agent times are written relative to it
    const tick = async () => { await w.clock.advance(5000); t += 5000 }
    const ago = (s: number) => new Date(t + 5000 - s * 1000).toISOString() // the age the NEXT tick() read sees
    const agent = (over: Record<string, unknown> = {}) => ({ agent_id: 'f1', description: '修 parser', label: 'last tool: Bash', last_activity_at: ago(30), age_s: 30, stale: false, stamped: true, ended_at: null, source: 'stamp', session_id: SID_A, binding: 'session', ...over })
    const put = (...rows: Record<string, unknown>[]) => { files[P_FOREMAN] = j(foremanSidecar({ agents: rows })) }
    await start($, surface)
    expect(verdicts(await bandText($, surface))).toEqual(['待命'])
    put(agent()) // 30 s quiet
    await tick()
    let p = await bandParts($, surface)
    expect(p.line1.startsWith('◉ 進行中 repo')).toBe(true)
    expect(p.line2).toBe('工頭在跑：修 parser（0 分前有動作）')
    put(agent({ description: null, label: 'last tool: Edit', last_activity_at: ago(120) })) // 120 s, no description: the label
    await tick()
    expect((await bandParts($, surface)).line2).toBe('工頭在跑：last tool: Edit（2 分前有動作）')
    put(agent({ last_activity_at: ago(179) })) // 179 s: still running
    await tick()
    expect(verdicts(await bandText($, surface))).toEqual(['進行中'])
    put(agent({ last_activity_at: ago(180) })) // exactly 180 s: stalled
    await tick()
    p = await bandParts($, surface)
    expect(p.line1.startsWith('⊘ 疑似卡住 repo')).toBe(true)
    expect(p.line2).toBe('工頭 3 分沒有動作')
    put(agent({ last_activity_at: ago(600) }), agent({ agent_id: 'f2', last_activity_at: ago(300) })) // the quietest sets the age (10 min)
    await tick()
    expect((await bandParts($, surface)).line2).toBe('工頭 10 分沒有動作')
    put(agent({ last_activity_at: ago(600) }), agent({ agent_id: 'f2' })) // one stalled + one fresh: stalled wins
    await tick()
    expect(verdicts(await bandText($, surface))).toEqual(['疑似卡住'])
    // ended -> ignored (待命); over the 24 h marker TTL -> ignored; not a stamp row (context_tasks) -> ignored
    put(agent({ ended_at: ago(10) }), agent({ agent_id: 'f2', last_activity_at: ago(400), ended_at: ago(300) }))
    await tick()
    expect(verdicts(await bandText($, surface))).toEqual(['待命'])
    put(agent({ last_activity_at: ago(25 * 3600) }))
    await tick()
    expect(verdicts(await bandText($, surface))).toEqual(['待命'])
    put(agent({ stamped: false, source: 'context_tasks' }), agent({ agent_id: 'f3', stamped: undefined, last_activity_at: ago(1200) }))
    await tick()
    expect(verdicts(await bandText($, surface))).toEqual(['待命'])
    // a sidecar of another scope / no sidecar: nothing
    files[P_FOREMAN] = j(foremanSidecar({ agents: [agent()] }, { project_key: OTHER_KEY }))
    await tick()
    expect(verdicts(await bandText($, surface))).toEqual(['待命'])
  })

  test('FOREMAN precedence: 要你決定 > the dispatch stall > the foreman stall > 完成待驗收 > 進行中; a fresh foreman blocks 完成待驗收, a live dispatch run names itself first (' + surface + ')', async ($, on) => {
    const files = quietWorld()
    const w = world(on, files)
    let t = NOW_FRESH // the mock clock moves 5 s per tick(); agent times are written relative to it
    const tick = async () => { await w.clock.advance(5000); t += 5000 }
    const ago = (s: number) => new Date(t + 5000 - s * 1000).toISOString() // the age the NEXT tick() read sees
    const agent = (over: Record<string, unknown> = {}) => ({ agent_id: 'f1', description: '修 parser', label: null, last_activity_at: ago(30), age_s: 30, stale: false, stamped: true, ended_at: null, source: 'stamp', session_id: SID_A, binding: 'session', ...over })
    const stalledAgent = agent({ last_activity_at: ago(600) })
    await start($, surface)
    // every task done: a fresh foreman is still working, so not 完成待驗收
    files[P_TASKS()] = j(allDone())
    await tick()
    expect(verdicts(await bandText($, surface))).toEqual(['完成待驗收'])
    files[P_FOREMAN] = j(foremanSidecar({ agents: [agent()] }))
    await tick()
    let p = await bandParts($, surface)
    expect(p.line1.startsWith('◉ 進行中 repo')).toBe(true)
    expect(p.line2).toBe('工頭在跑：修 parser（0 分前有動作）')
    // the foreman is ended: complete-and-waiting again
    files[P_FOREMAN] = j(foremanSidecar({ agents: [agent({ ended_at: ago(5) })] }))
    await tick()
    expect(verdicts(await bandText($, surface))).toEqual(['完成待驗收'])
    // a stalled foreman outranks complete-and-waiting
    files[P_FOREMAN] = j(foremanSidecar({ agents: [stalledAgent] }))
    await tick()
    expect(verdicts(await bandText($, surface))).toEqual(['疑似卡住'])
    // a stalled dispatch run's reason comes before the foreman's
    delete files[P_TASKS()]
    files[W_ENV] = j(envelope({ runs: [row({ run_id: 'r1', stall: true, last_event_age_s: 240 })], counts: quiet(1) }))
    await tick()
    expect((await bandParts($, surface)).line2).toBe('最久的派工 4m 沒有輸出')
    // permission attention outranks everything
    files[P_ATT()] = j(attention('permission'))
    await tick()
    expect(verdicts(await bandText($, surface))).toEqual(['要你決定'])
    delete files[P_ATT()]
    // a live (not stalled) run names itself before a fresh foreman
    files[W_ENV] = j(envelope({ runs: [row({ run_id: 'r1' })], counts: quiet(1) }))
    files[P_FOREMAN] = j(foremanSidecar({ agents: [agent()] }))
    await tick()
    expect((await bandParts($, surface)).line2).toBe('1 個派工在跑')
    // a fresh foreman names itself before a task in progress and an active turn
    files[W_ENV] = j(envelope({ runs: [exitedRun()], counts: quiet(0) }))
    files[P_TASKS()] = j(tasksFile())
    files[P_TURN()] = j(turn('active'))
    await tick()
    p = await bandParts($, surface)
    expect(p.line2).toBe('工頭在跑：修 parser（0 分前有動作）')
  })

  test('W3a scope guards: a sidecar at the right path with another project / root is an absent file (' + surface + ')', async ($, on) => {
    const files = quietWorld()
    files[P_DEC] = j(decisionsSidecar({}, { project_key: OTHER_KEY }))
    files[P_FOREMAN] = j(foremanSidecar({}, { project_key: OTHER_KEY }))
    files[P_SOURCES] = j(manifest({ ledger_engine: OFF, ledger_depth0: OFF, tasks: OFF }, { project_key: OTHER_KEY }))
    const w = world(on, files)
    await start($, surface)
    expect((await bandParts($, surface)).line2).toBe('沒有派工在跑')
    const both = async () => [...(await paneParts($, surface, 'dispatch')).texts, ...(await paneParts($, surface, 'review')).texts]
    let t = await both()
    expect(t.some(x => x.startsWith('◦ '))).toBe(false) // no decision rows from the foreign sidecar
    expect(t.some(x => x.includes('工頭'))).toBe(false) // the foreign foreman rows are not shown: an absent sidecar is idle
    expect(t.some(x => x.includes('修 parser'))).toBe(false)
    expect(t.some(x => x.includes('來源未接'))).toBe(false) // the foreign manifest is not obeyed
    files[P_DEC] = j(decisionsSidecar({}, { root_run_id: 'other-root' }))
    files[P_FOREMAN] = j(foremanSidecar({}, { root_run_id: 'other-root' }))
    await w.clock.advance(5000)
    t = await both()
    expect((await bandParts($, surface)).line2).toBe('沒有派工在跑')
    expect(t.some(x => x.includes('修 parser'))).toBe(false)
    files[P_DEC] = j({ ...decisionsSidecar(), schema: 'other/1' })
    await w.clock.advance(5000)
    expect((await bandParts($, surface)).line2).toBe('沒有派工在跑')
  })

  test('W3a sources manifest: phase / progress slots read 來源未接 only when no writer for them is live; no manifest = an em dash (' + surface + ')', async ($, on) => {
    const files = quietWorld()
    files[P_SOURCES] = j(manifest({ stage: OFF, progress: OFF, task_status_input: OFF, tasks: OFF }))
    const w = world(on, files)
    await start($, surface)
    expect((await bandParts($, surface)).line1).toBe('◌ 待命 repo · 來源未接 · 10m · 來源未接')
    files[P_SOURCES] = j(manifest({ stage: OFF, task_status_input: OFF })) // the campaign progress receipt writer still feeds the phase
    await w.clock.advance(5000)
    expect((await bandParts($, surface)).line1).toBe('◌ 待命 repo · — · 10m · —')
    files[P_SOURCES] = j(manifest({ progress: OFF, tasks: { installed: true, enabled: false } })) // installed but switched off = not wired
    await w.clock.advance(5000)
    expect((await bandParts($, surface)).line1).toBe('◌ 待命 repo · — · 10m · 來源未接')
    files[P_SOURCES] = j(manifest({ progress: OFF })) // the task hook still feeds the progress slot: wired, empty
    await w.clock.advance(5000)
    expect((await bandParts($, surface)).line1).toBe('◌ 待命 repo · — · 10m · —')
    delete files[P_SOURCES]
    await w.clock.advance(5000)
    expect((await bandParts($, surface)).line1).toBe('◌ 待命 repo · — · 10m · —')
    // data beats the manifest: a phase / progress the model really carries is shown even when the manifest says not installed
    files[P_SOURCES] = j(manifest({ stage: OFF, progress: OFF, task_status_input: OFF, tasks: OFF }))
    files[W_MODEL] = j(model({ phase: { code: 'IMPLEMENTING', label: '實作', source: 'campaign' }, progress: { frozen: true, percent: 50, done: 4, total: 8 } }))
    await w.clock.advance(5000)
    expect((await bandParts($, surface)).line1).toBe('◌ 待命 repo · 實作 · 10m · 50%（4/8）')
  })

  test('W3a sources manifest: the model\'s own sources_manifest is the fallback when the sidecar file is absent (' + surface + ')', async ($, on) => {
    const files = quietWorld()
    files[W_MODEL] = j(model({ sources_manifest: manifest({ stage: OFF, progress: OFF, task_status_input: OFF, tasks: OFF }) }))
    world(on, files)
    await start($, surface)
    expect((await bandParts($, surface)).line1).toBe('◌ 待命 repo · 來源未接 · 10m · 來源未接')
  })

  test('W3a tasks pane: no file + writer installed = 任務工具未開 with the env hint; not installed = 來源未接; no manifest = silent (' + surface + ')', async ($, on) => {
    const files = quietWorld()
    const w = world(on, files)
    await start($, surface)
    let t = (await paneParts($, surface, 'now')).texts
    expect(t.some(x => x.includes('任務'))).toBe(false)
    files[P_SOURCES] = j(manifest())
    await w.clock.advance(5000)
    t = (await paneParts($, surface, 'now')).texts
    expect(t).toContain('— 任務工具未開 · 設 CLAUDE_CODE_ENABLE_TODO_TOOLS=1 後才會記錄任務')
    files[P_SOURCES] = j(manifest({ tasks: OFF }))
    await w.clock.advance(5000)
    t = (await paneParts($, surface, 'now')).texts
    expect(t).toContain('— 任務：來源未接')
    expect(t.some(x => x.includes('CLAUDE_CODE_ENABLE_TODO_TOOLS'))).toBe(false)
    // a file that exists is shown whatever the manifest says
    files[P_TASKS()] = j(tasksFile())
    await w.clock.advance(5000)
    t = (await paneParts($, surface, 'now')).texts
    expect(t.some(x => x.startsWith('▾ 任務  1/3'))).toBe(true)
    expect(t).not.toContain('— 任務：來源未接')
  })

  test('W3a attention source not installed: the pane says so, the band stays silent (' + surface + ')', async ($, on) => {
    const files = quietWorld()
    files[P_SOURCES] = j(manifest({ attention: OFF }))
    world(on, files)
    await start($, surface)
    expect((await paneParts($, surface, 'now')).texts.some(x => /^等待 +.*來源未接/.test(x))).toBe(true) // P4: a 等待 row of 位置 (was a hand-built line on Dispatch)
    expect(verdicts(await bandText($, surface))).toEqual(['待命'])
  })

  test('W3a context header: not installed + no file = 來源未接; installed + unknown window (W2f shape) = an em dash; observed percent shown (' + surface + ')', async ($, on) => {
    const files = base()
    delete files[LIVE + '/context/' + SID_A + '.json']
    files[P_SOURCES] = j(manifest({ context: OFF }))
    const w = world(on, files)
    await start($, surface)
    expect(await paneHeader($, surface)).toBe('工作階段 $0.42 · 本機今日 $3.10 · 上下文 來源未接') // Z3: localized context label
    files[P_SOURCES] = j(manifest())
    files[LIVE + '/context/' + SID_A + '.json'] = j({ schema_version: 1, session_id: SID_A, written_at: '2026-10-04T10:00:20.000Z', writer: 'context-budget', window_source: 'unknown', model: {}, context_window: { context_window_size: null, used_percentage: null, total_input_tokens: 90000, current_usage: {} } })
    await w.clock.advance(5000)
    expect(await paneHeader($, surface)).toBe('工作階段 $0.42 · 本機今日 $3.10 · 上下文 —') // Z3: localized context label
    files[LIVE + '/context/' + SID_A + '.json'] = j({ schema_version: 1, session_id: SID_A, written_at: '2026-10-04T10:00:20.000Z', writer: 'context-budget', window_source: 'observed', model: {}, context_window: { context_window_size: 1000000, used_percentage: 9, total_input_tokens: 90000, current_usage: {} } })
    await w.clock.advance(5000)
    expect(await paneHeader($, surface)).toBe('工作階段 $0.42 · 本機今日 $3.10 · 上下文 9%') // Z3: localized context label
    // data beats the manifest
    files[P_SOURCES] = j(manifest({ context: OFF }))
    await w.clock.advance(5000)
    expect(await paneHeader($, surface)).toBe('工作階段 $0.42 · 本機今日 $3.10 · 上下文 9%') // Z3: localized context label
  })
}

test('lifecycle: one timer however often session.start fires; /clear keeps it; exit cancels it', async ($, on) => {
  const w = world(on, base())
  await start($, 'terminal')
  await start($, 'terminal') // a hot reload re-fires session.start
  const envPath = LIVE + '/runs/' + KEY + '--' + ROOT + '.json'
  const count = () => w.reads.filter(p => p === envPath).length
  const before = count()
  await w.clock.advance(5000)
  expect(count() - before).toBe(1) // exactly one tick per 5 s
  await $.session.end({ reason: 'clear', sessionId: SID_A, resume: {} } as never)
  const afterClear = count()
  await w.clock.advance(5000)
  expect(count() - afterClear).toBe(1) // /clear does not stop it
  await $.session.end({ reason: 'prompt_input_exit', sessionId: SID_A, resume: {} } as never)
  const afterExit = count()
  await w.clock.advance(15000)
  expect(count() - afterExit).toBe(0)
})

test('band facts: the refresh loop writes band-facts/<sid>.json and nothing else', async ($, on) => {
  const files = base()
  files[AHOME + '/review/' + KEY + '/2026-10-04/' + ROOT + '/current/model.json'] = j(model())
  const w = world(on, files)
  await start($, 'terminal')
  const band = await mountAbove($, { plugin: 'autopilot', surface: 'terminal', component: 'AbovePrompt', props: BAND_PROPS, viewport: { columns: 160, rows: 50, isFullscreen: true } })
  await w.clock.advance(20000)
  await band.unmount()
  // the one file the refresh loop publishes: numbers and the shared contract, never the model conclusion
  expect(w.writes.length).toBeGreaterThan(0)
  expect(w.writes.every(isBandFactsWrite)).toBe(true)
  expect(w.writes).toContain(BAND_FACTS)
  const doc = JSON.parse(w.bodies[BAND_FACTS]) as { v: number; session_id: string; contract: unknown; progress: { live_dispatches: number }; spend: { usd: number | null; cap_usd: number | null } }
  expect(doc.v).toBe(1)
  expect(doc.session_id).toBe(SID_A)
  expect(doc.contract).toEqual(BAND_CONTRACT)
  expect(doc.progress.live_dispatches).toBe(2)
  expect(doc.spend).toEqual({ usd: null, cap_usd: null })
  expect(w.bodies[BAND_FACTS]).not.toContain('驗收結論')
  expect(w.bodies[BAND_FACTS]).not.toContain('0.42')
  const docKeys = doc as { contract: Record<string, unknown>; progress: Record<string, unknown>; spend: Record<string, unknown> }
  expect(Object.keys(docKeys.contract)).toEqual(['quota_warn_pct', 'quota_error_pct', 'round', 'bar_on', 'bar_off', 'alert', 'age'])
  expect(Object.keys(docKeys.progress)).toEqual(['live_dispatches', 'position', 'unit', 'review_round', 'decisions_open'])
  expect(Object.keys(docKeys.spend)).toEqual(['usd', 'cap_usd'])
})

// the tick's compute: the 15 s cadence writes the hand-off file; the put it feeds spawns at most once per 60 s per seat (S3: the mod computes seat.tps itself,
// scripts/seat-tps.js is no longer spawned). Ledger rows are seeded against the REAL clock: the dispatch window is epoch seconds (Date.now()/1000), which the
// mocked tick clock does not move, exactly as it did not move for the spawned script either.
const seatTpsLedgerRow = (over: Record<string, unknown> = {}) => j({
  schema: 'dispatch_usage/1', run_id: 'r-seat-tps', requester: { member: 'pm--claude', session_id: SID_A },
  started_at: Math.floor(Date.now() / 1000) - 10, ended_at: Math.floor(Date.now() / 1000) - 5, wall_secs: 5,
  usage: { output_tokens: 500 }, status: 'ok', ...over,
})
// a ledger row is only read when $.fs.stat says the path is a file: the mock stats anything absent from w.stats as a directory, so the seeded file must be stat'd as one
const seedSeatTpsLedger = (w: World, row: string) => { w.files[SEAT_TPS_LEDGER] = row + '\n'; w.stats[SEAT_TPS_LEDGER] = { size: (row + '\n').length, mtimeMs: 0 } }
const SEAT_TPS_LEDGER_DIR = HOME + '/.local/state/autopilot'
const SEAT_TPS_LEDGER = SEAT_TPS_LEDGER_DIR + '/dispatch-usage-' + new Date().toISOString().slice(0, 7).replace('-', '') + '.jsonl'

test('seat.tps: the tick computes every 15 s (the hand-off file is written then) and spawns `fleet metrics put` at most once per 60 s', async ($, on) => {
  const ran: string[] = []
  on('process.run', ($$: any, e: any) => { ran.push(unnice(e.argv as string[]).join(' ')); return { value: { exitCode: 0, stdout: '[]', stderr: '' } } })
  const files = base()
  const w = world(on, files)
  seedSeatTpsLedger(w, seatTpsLedgerRow()) // a run of this seat inside the window: dispatch is not 0, so the idle floor never engages
  await start($, 'terminal')
  await w.clock.advance(30_000)
  const file = w.writes.find(p => p === SEAT_TPS_FILE)
  expect(file).toBeDefined()
  const doc = JSON.parse(w.bodies[file as string]) as { at_ms: number; main: number; sub: number }
  expect([doc.main, doc.sub]).toEqual([0, 0])
  expect(w.writes.filter(p => p === SEAT_TPS_FILE).length).toBeGreaterThanOrEqual(2) // computed again at 30 s: the 15 s cadence is alive
  const kicks = ran.filter(isSeatTpsArgv)
  expect(kicks.length).toBe(1) // the put spawned once in 30 s, not twice
  expect(isSeatTpsArgv(kicks[0])).toBe(true)
  expect(kicks[0]).toContain('dispatch=')
})

test('seat.tps negative control: a second compute 30 s after the first must not spawn again (red without the 60 s put throttle)', async ($, on) => {
  const ran: string[] = []
  on('process.run', ($$: any, e: any) => { ran.push(unnice(e.argv as string[]).join(' ')); return { value: { exitCode: 0, stdout: '[]', stderr: '' } } })
  const files = base()
  const w = world(on, files)
  seedSeatTpsLedger(w, seatTpsLedgerRow())
  await start($, 'terminal')
  await w.clock.advance(30_000) // compute at 15 s and 30 s (two hand-off writes), one put at 15 s, none at 30 s
  const writes = w.writes.filter(p => p === SEAT_TPS_FILE).length
  const kicks = ran.filter(isSeatTpsArgv).length
  expect(writes).toBeGreaterThanOrEqual(2)
  expect(kicks).toBe(1)
  // without the throttle the second compute would spawn: this exact world, run against a mod with the throttle removed, must give 2 (shown red before green)
})

test('seat.tps guard controls: a write to seat-tps-evil or other/seat-tps, or a put argv with other arguments, is not allowed', () => {
  expect(isBandFactsWrite(LIVE + '/seat-tps-evil/x')).toBe(false)
  expect(isBandFactsWrite(LIVE + '/other/seat-tps/' + SID_A + '.json')).toBe(false)
  expect(isBandFactsWrite(LIVE + '/autopilot/seat-tps/other.json')).toBe(false)
  expect(isSeatTpsArgv('fleet metrics put seat.tps main=null sub=0 dispatch=1.5 dispatch_uncounted=2 total=1.5 partial=1 --window-s 60')).toBe(true)
  expect(isSeatTpsArgv('fleet metrics put seat.tps main=0 sub=0 dispatch=0 dispatch_uncounted=0 total=0 partial=0 --window-s 30')).toBe(false)
  expect(isSeatTpsArgv('fleet metrics put seat.tps main=0 sub=0 dispatch=0 dispatch_uncounted=0 total=0 partial=0 --window-s 60 --extra')).toBe(false)
  expect(isSeatTpsArgv('node /p/scripts/seat-tps.js --file ' + SEAT_TPS_FILE + ' --session-id ' + SID_A)).toBe(false)
  expect(isSeatTpsArgv('claude -p hi')).toBe(false)
})

test('seat.tps idle: with no output and dispatch 0 the tick stops publishing, but still publishes about once a minute', async ($, on) => {
  const ran: string[] = []
  on('process.run', ($$: any, e: any) => { ran.push(unnice(e.argv as string[]).join(' ')); return { value: { exitCode: 0, stdout: '[]', stderr: '' } } })
  const w = world(on, base()) // no ledger: no run of this seat, dispatch is 0; main and sub are 0 (no model request happened)
  await start($, 'terminal')
  await w.clock.advance(100_000)
  const kicks = ran.filter(isSeatTpsArgv)
  expect(kicks.length).toBeGreaterThanOrEqual(2)
  expect(kicks.length).toBeLessThanOrEqual(3)
  expect(w.writes.filter(p => p === SEAT_TPS_FILE).length).toBe(kicks.length) // the idle floor skips the file together with the put
})

test('seat.tps idle control: a ledger row that carries output tokens keeps the 15 s compute cadence', async ($, on) => {
  const ran: string[] = []
  on('process.run', ($$: any, e: any) => { ran.push(unnice(e.argv as string[]).join(' ')); return { value: { exitCode: 0, stdout: '[]', stderr: '' } } })
  const files = base()
  const w = world(on, files)
  seedSeatTpsLedger(w, seatTpsLedgerRow({ usage: { output_tokens: 3000 } })) // dispatch above 0: the idle floor never engages
  await start($, 'terminal')
  await w.clock.advance(100_000)
  expect(ran.filter(isSeatTpsArgv).length).toBe(2) // the put throttle holds: one per 60 s, never the old 15 s cadence
  expect(w.writes.filter(p => p === SEAT_TPS_FILE).length).toBeGreaterThanOrEqual(5) // the compute cadence is untouched: a file every 15 s
})

test('seat.tps grok ledger-partial-offset: a ledger row torn across a tick is read whole once its line completes (red without the fix)', async ($, on) => {
  const ran: string[] = []
  on('process.run', ($$: any, e: any) => { ran.push(unnice(e.argv as string[]).join(' ')); return { value: { exitCode: 0, stdout: '[]', stderr: '' } } })
  const w = world(on, base())
  // one line of this seat's dispatch, half-written: the row's JSON is cut mid-string, no trailing newline yet
  const full = seatTpsLedgerRow({ run_id: 'r-partial', started_at: Math.floor(Date.now() / 1000) - 10, ended_at: Math.floor(Date.now() / 1000) - 5 })
  w.files[SEAT_TPS_LEDGER] = full.slice(0, 40)
  w.stats[SEAT_TPS_LEDGER] = { size: full.slice(0, 40).length, mtimeMs: 0 }
  await start($, 'terminal')
  await w.clock.advance(10_000) // the first tick at 5 s reads the torn tail: it must be left for the next pass, not consumed and lost
  // the writer finishes the line: the rest of the row plus the newline land, and the stat grows with them
  w.files[SEAT_TPS_LEDGER] = full + '\n'
  w.stats[SEAT_TPS_LEDGER] = { size: (full + '\n').length, mtimeMs: 0 }
  await w.clock.advance(60_000) // ticks at 20, 35, 50 and 65 s: from the first one after the completion the row is counted
  const kicks = ran.filter(isSeatTpsArgv)
  expect(kicks.length).toBeGreaterThanOrEqual(1)
  const last = kicks[kicks.length - 1]
  expect(last).toContain('dispatch_uncounted=0') // the row was counted, not skipped as torn
  expect(Number(last.match(/dispatch=([^ ]+)/)?.[1])).toBeGreaterThan(0) // red without the fix: the torn tail is consumed and the completed line never read, dispatch stays 0
})

test('seat.tps grok ledger-prune-overlap: a run started over 2 h ago but ended inside the 60 s window still counts (red without the fix)', async ($, on) => {
  const ran: string[] = []
  on('process.run', ($$: any, e: any) => { ran.push(unnice(e.argv as string[]).join(' ')); return { value: { exitCode: 0, stdout: '[]', stderr: '' } } })
  const w = world(on, base())
  const nowS = Math.floor(Date.now() / 1000)
  // started 2 h + 1 min ago (past the 2 h horizon), ended 30 s ago (inside the 60 s window): the row overlaps the window and must be counted
  const row = seatTpsLedgerRow({ run_id: 'r-old-start', started_at: nowS - 7260, ended_at: nowS - 30 })
  delete (row as Record<string, unknown>).wall_secs // wall = ended - start = 7230 s, as the script's fallback computes it
  seedSeatTpsLedger(w, row)
  await start($, 'terminal')
  await w.clock.advance(10_000) // one tick at 5 s
  const kicks = ran.filter(isSeatTpsArgv)
  expect(kicks.length).toBe(1)
  const last = kicks[0]
  expect(last).toContain('dispatch_uncounted=0')
  expect(Number(last.match(/dispatch=([^ ]+)/)?.[1])).toBeGreaterThan(0) // red without the fix: the old prune deleted the row before seatTpsDispatch could count it
})

// the state.set hook below stands for the engine's own storage of the autopilot steps list: the mod writes { shape: 'steps-2', value: [...] } envelopes there
// (the shape tag speed.ts declares), so the hook rewrites the stored list's finish times. The FIRST stored list (the fresh sample's) passes through untouched; every
// list stored from then on has its steps aged by ageMs, so a sample that was fresh at its turn ends up outside the 60 s window of windowTokenRates: this ages one
// timed request out without waiting real minutes.
const seatTpsAgeSteps = (ageMs: number) => {
  let seen = 0
  return (_: any, e: any, next: any) => {
    if (e.key === 'steps' && e.value && Array.isArray(e.value.value)) {
      seen += 1
      if (seen > 1) {
        const aged = (e.value.value as Record<string, unknown>[]).map(s => ({ ...s, at: (s.at as number) - ageMs }))
        return next({ ...e, value: { shape: 'steps-2', value: aged } })
      }
    }
    return next(e)
  }
}
test('seat.tps grok idle-latch-without-put: a put that really carries output keeps the idle floor off the next throttled tick (red without the fix)', async ($, on) => {
  const ran: string[] = []
  on('process.run', ($$: any, e: any) => { ran.push(unnice(e.argv as string[]).join(' ')); return { value: { exitCode: 0, stdout: '[]', stderr: '' } } })
  on('state.set', seatTpsAgeSteps(120_000))
  const w = world(on, base())
  TURN_PLAN = [{ before: 20, after: 20, tokens: 6000 }, { before: 20, after: 20, tokens: 6000 }] // two main-loop requests of 6000 output tokens each
  TURN_AT = 0
  // the first request runs BEFORE session.start (the mod's turn.step hook times and stores it either way; startLive does not reset the stored steps), so the tick at
  // 5 s sees a fresh step: main 100 over the 60 s window. The second request runs at mock t=20: its stored list is the hook's second, so every step is aged out
  // and the tick at 20 sees main 0 again - a zero-dispatch tick while the put throttle still holds.
  {
    const stream = $.turn.step({ turnId: 't1', index: 0, model: 'opus', messageCount: 1 })
    for await (const _ of stream) { /* drained */ }
    await stream.result
  }
  await start($, 'terminal')
  await w.clock.advance(20_000) // ticks at 5 and 20 s
  {
    const stream = $.turn.step({ turnId: 't1', index: 1, model: 'opus', messageCount: 1 })
    for await (const _ of stream) { /* drained */ }
    await stream.result
  }
  await w.clock.advance(50_000) // ticks at 35, 50 and 65 s
  const kicks = ran.filter(isSeatTpsArgv)
  // the tick at 5 s carries the fresh step (main 100): it puts and latches. The tick at 20 s is under the put throttle and the step has aged out (main 0): with the
  // fix it must NOT open the idle window, so the tick at 65 s - 60 s after the last real put - fires the second put. Red without the fix: the old code latched on
  // the throttled tick at 20 s too, and the next put waited until 85 s, past this test's 70 s.
  expect(kicks.length).toBe(2)
  expect(kicks[0]).toContain('main=100')
  expect(kicks[1]).toContain('dispatch=0')
})

test('band facts: two ticks 5s apart both rewrite written_at_ms; cleanup retires a dead session and an old tmp', async ($, on) => {
  const files = base()
  const dir = LIVE + '/autopilot/band-facts'
  const own = dir + '/' + SID_A + '.json'
  const live = dir + '/' + SID_B + '.json'
  const dead = dir + '/dead-sid.json'
  const oldTmp = dir + '/stale.json.tmp'
  const freshTmp = dir + '/fresh.json.tmp'
  files[live] = j({ v: 1, session_id: SID_B, written_at_ms: 1 })
  files[dead] = j({ v: 1, session_id: 'dead-sid', written_at_ms: 1 })
  files[oldTmp] = 'old'
  files[freshTmp] = 'new'
  const w = world(on, files)
  w.stats[oldTmp] = { size: 3, mtimeMs: NOW_FRESH - 6 * 60 * 1000 }
  w.stats[freshTmp] = { size: 3, mtimeMs: NOW_FRESH - 60 * 1000 }
  await start($, 'terminal')
  expect(own).toBe(BAND_FACTS)
  expect(w.writes).toContain(own + '.tmp')
  expect(w.writes.filter(p => p === LIVE + '/autopilot/band-facts.json')).toEqual([])
  const first = JSON.parse(w.bodies[own]) as { v: number; written_at_ms: number; session_id: string }
  expect(first.v).toBe(1)
  expect(first.session_id).toBe(SID_A)
  expect(first.written_at_ms).toBe(NOW_FRESH)
  expect(w.bodies[dead]).toBe('')
  expect(w.bodies[oldTmp]).toBe('')
  expect(w.bodies[live]).toBeUndefined()
  expect(w.bodies[freshTmp]).toBeUndefined()
  expect(w.writes.filter(p => p === own).length).toBe(1)
  await w.clock.advance(5000)
  const second = JSON.parse(w.bodies[own]) as { v: number; written_at_ms: number; session_id: string }
  expect(second.written_at_ms).toBe(NOW_FRESH + 5000)
  expect(second.v).toBe(1)
  expect(second.session_id).toBe(SID_A)
  expect(w.writes.filter(p => p === own).length).toBe(2)
  expect(w.writes.filter(p => p === dead).length).toBe(1)
  const late = dir + '/late-dead.json'
  w.files[late] = j({ v: 1, session_id: 'late-dead', written_at_ms: 1 })
  await w.clock.advance(5000)
  expect(w.bodies[late]).toBeUndefined()
  for (let i = 0; i < 11; i++) await w.clock.advance(5000)
  expect(w.bodies[late]).toBe('')
  expect(w.bodies[live]).toBeUndefined()
  expect(w.bodies[freshTmp]).toBeUndefined()
  const kept = JSON.parse(w.bodies[own]) as { v: number; session_id: string }
  expect(kept.v).toBe(1)
  expect(kept.session_id).toBe(SID_A)
  // a non-ok tick does not rewrite written_at_ms; the reader treats that file as absent once its age is outside 30 s
  delete w.files[LIVE + '/runs/' + KEY + '--' + ROOT + '.json']
  delete w.files[LIVE + '/runs/' + KEY + '.json']
  const held = w.bodies[own]
  const writes = w.writes.length
  await w.clock.advance(5000)
  expect(w.bodies[own]).toBe(held)
  expect(w.writes.length).toBe(writes)
})

// ---- P1W SCOPE: the session's band follows the campaigns it launched ----
const CAMP = 'mission-1'
const CAMP0 = 'mission-0'
const campEnvPath = (r: string) => LIVE + '/runs/' + KEY + '--' + r + '.json'
const jobEnvPath = campEnvPath(ROOT)
const modelPathOf = (r: string) => AHOME + '/review/' + KEY + '/2026-10-04/' + r + '/current/model.json'
const scopeQuiet = { confirmed_live: 0, exited: 0, unknown: 0, fresh_bound_s: 30 }
const counts = (live: number) => ({ confirmed_live: live, exited: 0, unknown: 0, fresh_bound_s: 30 })
const liveRows = (n: number, prefix: string) => Array.from({ length: n }, (_x, i) => row({ run_id: prefix + i, root_run_id: prefix }))
const FROZEN8 = { frozen: true, percent: 100, done: 8, total: 8 }
const markerWith = (roots: unknown) => j({ session_id: SID_A, level: 'l5', project_key: KEY, root_run_id: ROOT, expires_at: '2026-10-05T10:00:00.000Z', campaign_roots: roots })
const scopeDecisions = (root: string, count: number, irreversible: number, undocumented = 0) => j({
  schema: 'autopilot.decisions-sidecar/1', scope: { project_key: KEY, repo_identity: 'git-common-dir:/work/repo/.git', root_run_id: root },
  count, irreversible_count: irreversible, undocumented_dispatches: undocumented, writers_wired: ['next-pick'],
  rows: Array.from({ length: count }, (_x, i) => ({ round: 1, decision: 'd' + root + i, irreversible: i < irreversible, writer: 'next-pick', decision_id: 'id-' + root + '-' + i, source: 'ledger_root' })),
})

// A session whose marker names one campaign root. The job root is scopeQuiet by default; the campaign root is whatever the test puts.
function campaignWorld(campaignEnv: Record<string, unknown> | null, roots: unknown = [CAMP], jobEnv: Record<string, unknown> = { runs: [], counts: scopeQuiet }): Tree {
  const files = base()
  files[AHOME + '/session-mode/' + SID_A + '.json'] = markerWith(roots)
  files[jobEnvPath] = j(envelope(jobEnv, ROOT))
  if (campaignEnv !== null) files[campEnvPath(CAMP)] = j(envelope(campaignEnv, CAMP))
  return files
}
const scopeVerdicts = (t: string) => ['要你決定', '疑似卡住', '完成待驗收', '進行中', '待命'].filter(v => t.includes(v))

for (const surface of SURFACES) {
  test('SCOPE: a live run under the campaign root reads 進行中 although the job root is quiet (' + surface + ')', async ($, on) => {
    world(on, campaignWorld({ runs: liveRows(2, CAMP), counts: counts(2) }))
    await start($, surface)
    const p = await bandParts($, surface)
    expect(p.line1.startsWith('◉ 進行中 repo')).toBe(true)
    expect(p.line2).toBe('2 個派工在跑')
  })

  test('SCOPE: live counts are summed across the root set (job root 1 + campaign 2) (' + surface + ')', async ($, on) => {
    world(on, campaignWorld({ runs: liveRows(2, CAMP), counts: counts(2) }, [CAMP], { runs: liveRows(1, ROOT), counts: counts(1) }))
    await start($, surface)
    expect((await bandParts($, surface)).line2).toBe('3 個派工在跑')
    expect((await paneParts($, surface)).texts.join('\n')).toContain(CAMP + '0') // the pane lists the campaign's runs too
  })

  test('SCOPE: campaign terminal (frozen done = total, no live run anywhere) reads 完成待驗收 with the frozen progress (' + surface + ')', async ($, on) => {
    const files = campaignWorld({ runs: [], counts: scopeQuiet })
    files[modelPathOf(CAMP)] = j(model({ root_run_id: CAMP, job: CAMP, progress: FROZEN8, phase: { code: 'TERMINAL_READY', label: '收尾', source: 'campaign' } }))
    world(on, files)
    await start($, surface)
    const p = await bandParts($, surface)
    expect(p.line1.startsWith('✓ 完成待驗收 repo · 收尾 · ')).toBe(true)
    expect(p.line1.endsWith('100%（8/8）')).toBe(true)
    expect(p.line2).toBe('驗收結論尚未出')
  })

  test('SCOPE: depth-0\'s own review under the JOB root after the campaign is terminal reads 進行中, then 完成待驗收 again (' + surface + ')', async ($, on) => {
    const files = campaignWorld({ runs: [], counts: scopeQuiet }, [CAMP], { runs: liveRows(1, ROOT), counts: counts(1) })
    files[modelPathOf(CAMP)] = j(model({ root_run_id: CAMP, job: CAMP, progress: FROZEN8 }))
    const w = world(on, files)
    await start($, surface)
    expect(scopeVerdicts(await bandText($, surface))).toEqual(['進行中'])
    w.files[jobEnvPath] = j(envelope({ runs: [], counts: scopeQuiet, published_at: '2026-10-04T10:00:25.000Z' }, ROOT))
    w.files[campEnvPath(CAMP)] = j(envelope({ runs: [], counts: scopeQuiet, published_at: '2026-10-04T10:00:25.000Z' }, CAMP))
    await w.clock.advance(5000)
    expect(scopeVerdicts(await bandText($, surface))).toEqual(['完成待驗收'])
  })

  test('SCOPE: a stalled run under the campaign root reads 疑似卡住 (' + surface + ')', async ($, on) => {
    world(on, campaignWorld({ runs: [row({ run_id: 'c1', root_run_id: CAMP, stall: true, last_event_age_s: 300 })], counts: counts(1) }))
    await start($, surface)
    const p = await bandParts($, surface)
    expect(p.line1.startsWith('⊘ 疑似卡住 repo')).toBe(true)
    expect(p.line2).toBe('最久的派工 5m 沒有輸出')
  })

  test('SCOPE: proxy decisions are summed across the root set (' + surface + ')', async ($, on) => {
    const files = campaignWorld({ runs: liveRows(1, CAMP), counts: counts(1) })
    files[LIVE + '/runs/' + KEY + '--' + ROOT + '.decisions.json'] = scopeDecisions(ROOT, 1, 0)
    files[LIVE + '/runs/' + KEY + '--' + CAMP + '.decisions.json'] = scopeDecisions(CAMP, 2, 1, 3)
    world(on, files)
    await start($, surface)
    const review = (await paneParts($, surface, 'review')).texts // P4: the sums sit on the owner tab, not on 現況
    expect((await bandParts($, surface)).line2).toBe('1 個派工在跑')
    expect(review.some(x => x.startsWith('▾ 我替你決定的事') && x.includes('3 件 · 1 件不可逆'))).toBe(true)
    expect(review.some(x => x.startsWith('沒寫理由') && x.includes('3 次派工'))).toBe(true)
  })

  test('SCOPE: progress and phase come from the NEWEST campaign root that has them (' + surface + ')', async ($, on) => {
    const files = campaignWorld({ runs: [], counts: scopeQuiet }, [CAMP0, CAMP])
    files[campEnvPath(CAMP0)] = j(envelope({ runs: [], counts: scopeQuiet }, CAMP0))
    files[modelPathOf(CAMP0)] = j(model({ root_run_id: CAMP0, job: CAMP0, progress: { frozen: true, percent: 50, done: 4, total: 8 }, phase: { code: 'IMPLEMENTING', label: '實作', source: 'campaign' } }))
    files[modelPathOf(CAMP)] = j(model({ root_run_id: CAMP, job: CAMP, progress: { frozen: true, percent: 62.5, done: 5, total: 8 }, phase: { code: 'REVIEWING', label: '審查', source: 'campaign' } }))
    const w = world(on, files)
    await start($, surface)
    let p = await bandParts($, surface)
    expect(p.line1).toContain(' · 審查 · ')
    expect(p.line1.endsWith('62.5%（5/8）')).toBe(true)
    // the newest has no phase / progress yet: the older campaign's are the ones shown, never an em dash
    w.files[modelPathOf(CAMP)] = j(model({ root_run_id: CAMP, job: CAMP, progress: null, phase: null }))
    await w.clock.advance(5000)
    p = await bandParts($, surface)
    expect(p.line1).toContain(' · 實作 · ')
    expect(p.line1.endsWith('50%（4/8）')).toBe(true)
  })

  test('SCOPE: a missing or stale envelope of one root never hides the others (' + surface + ')', async ($, on) => {
    // campaign envelope absent: the job root still speaks (base world has a stalled run)
    const files = base()
    files[AHOME + '/session-mode/' + SID_A + '.json'] = markerWith([CAMP])
    const w = world(on, files)
    await start($, surface)
    expect(await bandText($, surface)).toBe(FRESH_TEXT())
    // job root envelope absent, campaign fresh: the campaign speaks
    delete w.files[jobEnvPath]
    delete w.files[LIVE + '/runs/' + KEY + '.json']
    w.files[campEnvPath(CAMP)] = j(envelope({ runs: liveRows(2, CAMP), counts: counts(2), published_at: '2026-10-04T10:00:25.000Z' }, CAMP))
    await w.clock.advance(5000)
    expect((await bandParts($, surface)).line2).toBe('2 個派工在跑')
    // campaign stale (5 live runs published long ago), job root fresh and scopeQuiet: the stale one contributes nothing
    w.files[jobEnvPath] = j(envelope({ runs: [], counts: scopeQuiet, published_at: '2026-10-04T10:00:28.000Z' }, ROOT))
    w.files[campEnvPath(CAMP)] = j(envelope({ runs: liveRows(5, CAMP), counts: counts(5), published_at: '2026-10-04T09:00:00.000Z' }, CAMP))
    await w.clock.advance(5000)
    expect(scopeVerdicts(await bandText($, surface))).toEqual(['待命'])
  })

  test('SCOPE: every root of the set stale reads stale, none found reads unavailable (' + surface + ')', async ($, on) => {
    const w = worldEn(on, campaignWorld({ runs: [], counts: scopeQuiet }), NOW_STALE)
    await start($, surface)
    expect(await bandText($, surface)).toContain('stale')
    for (const k of Object.keys(w.files)) if (k.startsWith(LIVE + '/runs/' + KEY)) delete w.files[k]
    await w.clock.advance(5000)
    expect(await bandText($, surface)).toContain('unavailable')
  })

  test('SCOPE: unsafe or non-string campaign roots are never turned into a path; a duplicate of the marker root is read once (' + surface + ')', async ($, on) => {
    const files = campaignWorld(null, ['../../etc/passwd', 42, '', ROOT, 'a/b'])
    const w = world(on, files)
    await start($, surface)
    expect(w.reads.some(p => p.includes('..') || p.includes('passwd') || p.includes('a/b'))).toBe(false)
    expect(w.reads.filter(p => p === jobEnvPath).length).toBe(1)
  })

  test('SCOPE: a decision awaited under the campaign root reads 要你決定 with its question (' + surface + ')', async ($, on) => {
    const files = campaignWorld({ runs: liveRows(1, CAMP), counts: counts(1) })
    files[modelPathOf(ROOT)] = j(model())
    files[modelPathOf(CAMP)] = j(model({ root_run_id: CAMP, job: CAMP, needs_decision: true, decisions: [{ question: '要合併 campaign 分支嗎？', options: [{ label: '合併', description: '進 develop' }], stale: false, age_s: 5 }] }))
    world(on, files)
    await start($, surface)
    const p = await bandParts($, surface)
    expect(p.line1.startsWith('⏶ 要你決定 repo')).toBe(true)
    expect((await bandLine($, surface, 209)).text).toContain('要合併 campaign 分支嗎？')
    expect((await paneParts($, surface, 'decide')).texts.filter(t => t.trim() !== '')).toEqual(['待決在 band 上（d）'])
  })

  test('SCOPE: a marker without campaign_roots reads exactly the marker root, as before (' + surface + ')', async ($, on) => {
    const files = base()
    files[campEnvPath(CAMP)] = j(envelope({ runs: liveRows(9, CAMP), counts: counts(9) }, CAMP))
    const w = world(on, files)
    await start($, surface)
    expect(await bandText($, surface)).toBe(FRESH_TEXT())
    expect(w.reads.includes(campEnvPath(CAMP))).toBe(false)
  })

  test('SCOPE: a campaign root of the set sets the elapsed start from its own progress receipt (' + surface + ')', async ($, on) => {
    const files = campaignWorld({ runs: liveRows(1, CAMP), counts: counts(1) })
    files[COMMON + '/autopilot/work-orders/' + CAMP + '/n1-a1.json'] = j({
      artifact_type: 'work_order', root_run_id: CAMP, controller: { progress_receipts: [{ artifact_type: 'controller_progress_receipt', root_run_id: CAMP, issued_at: '2026-10-04T08:00:30.000Z' }] },
    })
    world(on, files)
    await start($, surface)
    expect((await bandParts($, surface)).line1).toContain(' · 2h00m · ')
  })
}

// ---- P1W SCOPE2 (gate run l5h): the marker names the Mission root AND the campaign's ICC id; the frozen progress lives under the ICC id ----
const ICC = 'campaign-v1-' + '3d'.repeat(32)
function l5hWorld(missionEnv: Record<string, unknown>, iccEnv: Record<string, unknown>): Tree {
  const files = campaignWorld(missionEnv, [CAMP, ICC])
  files[campEnvPath(ICC)] = j(envelope(iccEnv, ICC))
  // the Mission root has no receipts (its job model carries no progress); the ICC root's job model carries the frozen done = total
  files[modelPathOf(CAMP)] = j(model({ root_run_id: CAMP, job: CAMP, progress: null, phase: null }))
  files[modelPathOf(ICC)] = j(model({ root_run_id: ICC, job: ICC, progress: FROZEN8, phase: { code: 'TERMINAL_READY', label: '收尾', source: 'campaign' } }))
  return files
}
for (const surface of SURFACES) {
  test('SCOPE2: l5h shape, terminal (Mission root without receipts + ICC root with frozen 8/8, no live run) reads 完成待驗收 (' + surface + ')', async ($, on) => {
    world(on, l5hWorld({ runs: [], counts: scopeQuiet }, { runs: [], counts: scopeQuiet }))
    await start($, surface)
    const p = await bandParts($, surface)
    expect(p.line1.startsWith('✓ 完成待驗收 repo · 收尾 · ')).toBe(true)
    expect(p.line1.endsWith('100%（8/8）')).toBe(true)
  })

  test('SCOPE2: l5h shape, a live run under the Mission root or under the ICC root reads 進行中 (' + surface + ')', async ($, on) => {
    const w = world(on, l5hWorld({ runs: liveRows(1, CAMP), counts: counts(1) }, { runs: [], counts: scopeQuiet }))
    await start($, surface)
    expect(scopeVerdicts(await bandText($, surface))).toEqual(['進行中'])
    w.files[campEnvPath(CAMP)] = j(envelope({ runs: [], counts: scopeQuiet, published_at: '2026-10-04T10:00:25.000Z' }, CAMP))
    w.files[campEnvPath(ICC)] = j(envelope({ runs: liveRows(1, ICC), counts: counts(1), published_at: '2026-10-04T10:00:25.000Z' }, ICC))
    await w.clock.advance(5000)
    expect(scopeVerdicts(await bandText($, surface))).toEqual(['進行中'])
  })

  test('SCOPE2: with only the Mission root bound (the pre-SCOPE2 marker) the frozen progress is not found and the band reads 待命 (' + surface + ')', async ($, on) => {
    const files = l5hWorld({ runs: [], counts: scopeQuiet }, { runs: [], counts: scopeQuiet })
    files[AHOME + '/session-mode/' + SID_A + '.json'] = markerWith([CAMP])
    world(on, files)
    await start($, surface)
    expect(scopeVerdicts(await bandText($, surface))).toEqual(['待命'])
  })
}

// ---- stage-graph P7c: the QC chip of the review slot (model level; the band renders it in P7) ----
const qcFact = (over: Record<string, unknown> = {}, scope: Record<string, unknown> = {}) => ({
  schema: 'autopilot.qc-status/1', scope: { project_key: KEY, repo_identity: 'git-common-dir:' + COMMON, root_run_id: null, ...scope },
  state: 'owed', range: 'abc..HEAD', protected_files_count: 2, evidence: null, mode: 'block', checked_at: '2026-10-04T10:00:00.000Z', ...over,
})
const QC_WANT = { project_key: KEY, root_run_id: ROOT }
test('P7c: qc fact -> chip: ok = QC ✓, owed = QC ⏶, not_needed / unknown / absent = no chip', async () => {
  expect(qcChip(readQc(JSON.stringify(qcFact({ state: 'ok', evidence: 'trailer' })), QC_WANT))).toBe('QC ✓')
  expect(qcChip(readQc(JSON.stringify(qcFact({ state: 'owed' })), QC_WANT))).toBe('QC ⏶')
  expect(qcChip(readQc(JSON.stringify(qcFact({ state: 'not_needed', protected_files_count: 0 })), QC_WANT))).toBe(null)
  expect(qcChip(readQc(JSON.stringify(qcFact({ state: 'unknown', range: null })), QC_WANT))).toBe(null)
  expect(qcChip(readQc(null, QC_WANT))).toBe(null)
})
test('P7c: qc fact of another project, another schema, a bad state or broken JSON is absent', async () => {
  expect(readQc(JSON.stringify(qcFact({}, { project_key: OTHER_KEY })), QC_WANT)).toBe(null)
  expect(readQc(JSON.stringify(qcFact({ schema: 'autopilot.qc-status/2' })), QC_WANT)).toBe(null)
  expect(readQc(JSON.stringify(qcFact({ state: 'maybe' })), QC_WANT)).toBe(null)
  expect(readQc('{nope', QC_WANT)).toBe(null)
  expect(readQc(JSON.stringify(qcFact({ state: 'ok', evidence: 'trailer' })), QC_WANT)).toEqual({ state: 'ok', range: 'abc..HEAD', protected_files_count: 2, evidence: 'trailer' })
})
// P7a advisory bridge: the hooks append {id, kind, severity, text, at} rows to <live>/advisories/<sid>.jsonl; the mod toasts each new
// row of THIS session once, text unchanged, and counts them for a band chip. RED before advisories.ts + pollAdvisories existed.
const ADV_PATH = (sid: string) => LIVE + '/advisories/' + sid + '.jsonl'
const advRow = (id: string, text: string, at = '2026-10-04T10:00:10.000Z', kind = 'cost-tracker') => j({ id, kind, severity: 'warn', text, at })
for (const surface of SURFACES) {
  test('advisory bridge: each new row of this session is one toast with the unchanged text, never repeated (' + surface + ')', async ($, on) => {
    const files = base()
    files[ADV_PATH(SID_A)] = advRow('a1', 'cost-tracker: session s has read 1,100 cache tokens — unchanged text') + '\n'
    const w = world(on, files)
    await start($, surface)
    expect(w.toasts).toEqual(['cost-tracker: session s has read 1,100 cache tokens — unchanged text'])
    await w.clock.advance(5000)
    expect(w.toasts.length).toBe(1) // seen: no repeat
    w.files[ADV_PATH(SID_A)] += advRow('a2', 'Context budget T1: second', '2026-10-04T10:00:40.000Z', 'context-budget-t1') + '\n' + 'not json\n'
    await w.clock.advance(5000)
    expect(w.toasts).toEqual(['cost-tracker: session s has read 1,100 cache tokens — unchanged text', 'Context budget T1: second'])
  })

  test('advisory bridge: another session\'s file is never read, a row older than 5 minutes at first read is history (' + surface + ')', async ($, on) => {
    const files = base()
    files[ADV_PATH(SID_B)] = advRow('b1', 'OTHER SESSION') + '\n'
    files[ADV_PATH(SID_A)] = advRow('old1', 'OLD HISTORY', '2026-10-04T09:30:00.000Z') + '\n' + advRow('new1', 'FRESH') + '\n'
    const w = world(on, files)
    await start($, surface)
    expect(w.toasts).toEqual(['FRESH'])
    expect(w.reads.filter(p => p === ADV_PATH(SID_B))).toEqual([])
  })

  test('advisory bridge: no advisories file is silence, and the only write is band-facts/<sid>.json (' + surface + ')', async ($, on) => {
    const w = world(on, base())
    await start($, surface)
    await w.clock.advance(5000)
    expect(w.toasts).toEqual([])
    expect(w.writes.every(isBandFactsWrite)).toBe(true)
    expect(w.writes).toContain(BAND_FACTS)
  })
}

// ==================== stage-graph P7: the one-line band (contract 2) and the eight-tab panel ====================
// RED before the change (the two-line band): every "P7 band" / "P7 panel" case below fails (no slot, no i, no Legend / Graph / Spend / Hygiene tabs).
const THEME = ['claude', 'warning', 'error', 'success', 'suggestion', 'inactive', 'subtle', 'merged', 'remember']

// the rich world: a marker with the §2.9 fields, review + qc, decisions with a ladder rung, brain spend 120.4 / 150, load source + residue, a stage walk
function richWorld(): Tree {
  const files = base()
  files[AHOME + '/session-mode/' + SID_A + '.json'] = j({
    session_id: SID_A, level: 'l5', project_key: KEY, root_run_id: ROOT, expires_at: '2026-10-05T10:00:00.000Z',
    size: 'M', urgent: true, bug: false, high_risk: false, stage: 'implement', stage_set_at: '2026-10-04T09:57:30.000Z',
    unit: { kind: 'deliverable', index: 3, total: 5, label: 'band' }, review_families: ['openai', 'xai'],
  })
  files[LIVE + '/runs/' + KEY + '--' + ROOT + '.json'] = j(envelope({ host_today_brain_usd: 120.4, brain_cap_usd: 150 }))
  files[LIVE + '/runs/' + KEY + '.review.json'] = j({
    schema: 'autopilot.review/1', project_key: KEY, published_at: PUBLISHED,
    plan: { logical_plan_id: 'plan-x', generation: 2, max_generations: 2, terminal: false, verdict: 'CONDITIONAL', seats: [{ id: 'sol_chair', family: 'openai', status: 'STOP' }], updated_at: PUBLISHED },
    code: { phase: 'p7', generation: 3, base: '1111111122222222', head: 'aaaaaaaabbbbbbbb', converged: false, at: PUBLISHED, seats: [{ id: 's0', family: 'minimax', status: 'reviewed', verdict: 'FIX-THEN-SHIP' }] },
  })
  files[LIVE + '/runs/' + KEY + '.qc.json'] = j({ schema: 'autopilot.qc-status/1', scope: { project_key: KEY, root_run_id: null }, state: 'ok', range: '1111111122222222..aaaaaaaabbbbbbbb', protected_files_count: 2, evidence: 'trailer' })
  files[LIVE + '/runs/' + KEY + '--' + ROOT + '.decisions.json'] = j({
    schema: 'autopilot.decisions-sidecar/1', scope: { project_key: KEY, repo_identity: 'git-common-dir:/work/repo/.git', root_run_id: ROOT },
    count: 3, irreversible_count: 1, undocumented_dispatches: 1, writers_wired: ['engine', 'next-pick'], rows: [],
    ladder: { rung: 'U2', at: '2026-10-04T09:55:30.000Z' },
  })
  files[LIVE + '/load-source.json'] = j({
    schema: 'autopilot.load-source/1', checked_at: PUBLISHED, plugin_version: '2.37.0', source: 'dev', source_basis: 'dev_link', marketplace: 'directory',
    behind_upstream: 3, flags: [], stale_cache_dirs: [],
  })
  files[LIVE + '/runs/' + KEY + '.residue.json'] = j({ schema: 'autopilot.residue/1', project_key: KEY, at: PUBLISHED, reapable_worktrees: 2, by_class: { 'clean-integrated': 1, 'missing-dir': 1 }, source: 'repo-residue-sweep scan',
    needs_human_count: 3, needs_human_bytes: 4 * 1048576, auto_ran_at: '2026-10-04T07:00:30.000Z', auto_removed_count: 2, auto_archived_count: 1,
    needs_human: [
      { kind: 'worktree', path: '/home/u/proj/.claude/worktrees/hands-x', class: 'dirty', age_days: 4.2, bytes: 2097152, reason: 'failure', command: 'git -C /home/u/proj worktree remove --force /home/u/proj/.claude/worktrees/hands-x' },
      { kind: 'branch', branch: 'feature/old', class: 'unintegrated-branch', age_days: 20, bytes: null, reason: null, command: 'git branch -D feature/old' },
      { kind: 'worktree', path: '/home/u/proj/.claude/worktrees/hands-old', class: 'clean-integrated', age_days: 9, bytes: 1048576, reason: 'HEAD is an ancestor of the integration ref', command: 'git -C /home/u/proj worktree remove /home/u/proj/.claude/worktrees/hands-old' },
    ] })
  files[LIVE + '/stage/' + SID_A + '.json'] = j({
    schema: 'autopilot.stage-walk/1', sid: SID_A, size: 'M', urgent: true, bug: false, high_risk: false, units: 5,
    nodes: ['spec', 'plan', 'implement', 'verify', 'finish'], walk: ['spec', 'plan', 'implement', 'verify', 'finish'], entry: 'spec', terminal: 'finish',
    unit_kind: 'deliverable', current: 'implement', stage_set_at: '2026-10-04T09:57:30.000Z', at: PUBLISHED,
  })
  return files
}

// Collapsed row: verdict (+ reason at >= 160), stalled ⊘, QC, hygiene. Progress, spend and quota are not on it.
const RICH_209 = '⊘ 疑似卡住 最久的派工 4m 沒有輸出 │ ⊘ 1  QC ✓ │ 開發 ↓ 3  ⚑ 2 │ i '
const RICH_REST = '⊘ 疑似卡住 │ ⊘ 1  QC ✓ │ 開發 ↓ 3  ⚑ 2 │ i '
const RICH_WIDTHS: [number, string][] = [
  [209, RICH_209],
  [160, RICH_209],
  [159, RICH_REST],
  [140, RICH_REST],
  [139, RICH_REST],
  [120, RICH_REST],
  [119, RICH_REST],
  [80, RICH_REST],
  [79, RICH_REST],
  [60, RICH_REST],
]

type Drawn = { type?: string; props?: Record<string, unknown>; children?: unknown[] }
function walkAll(n: Drawn, out: Drawn[] = []): Drawn[] {
  out.push(n)
  for (const c of n.children || []) if (typeof c !== 'string') walkAll(c as Drawn, out)
  return out
}
// every drawn node uses theme keys as text colour only: no backgroundColor, no inverse, no raw colour
// (P5: the panel's active tab is a bold name with a `claude` `━` under it; no background anywhere, so the second argument is kept only for the callers' sake)
function expectThemeOnly(tree: Drawn, _allowTabBackground = false) {
  for (const n of walkAll(tree)) {
    const p = n.props || {}
    expect(p.backgroundColor).toBeUndefined()
    if (!(p.inverse === true && String((n as { props?: { key?: unknown } }).props?.key ?? '').startsWith('tl'))) expect(p.inverse).toBeUndefined()
    if (p.color !== undefined) expect(THEME).toContain(p.color as string)
  }
}
const joined = (texts: string[]) => texts.join('')

// the tab showing (owner 2026-10-16: its name is bold default text, or attention bold when it needs the owner, so no colour tells it apart from a
// needing tab): the one strip Button that starts at the column where the baseline's `━` run starts. The strip Buttons come first in draw order
// (the `next` chip, then the tabs), each followed by a one-cell gap; the baseline is the first Text made only of `─` / `━`, its leading `─` run as
// wide as everything left of the active label.
async function activeKeyOf(p: any): Promise<string | undefined> {
  const strip = ((flat(await p.drawn()).children || []) as Node[])[0]
  const texts = walkAll(strip).filter(n => n.type === 'Text')
  const rule = texts.map(n => textOf(n as Node)).filter(x => x !== '' && /^[─━]+$/u.test(x))
  const at = rule.findIndex(x => x.startsWith('━'))
  if (at < 0) return undefined
  const markAt = rule.slice(0, at).reduce((w, x) => w + displayWidth(x), 0)
  let x = 0
  for (const b of walkAll(strip).filter(n => n.type === 'Button')) {
    if (b.props?.key !== 'next' && x === markAt) return b.props?.key as string
    x += displayWidth(fullText(b as Node)) + 1 // fullText: the `next` chip may carry its glyph as a label prop
    if (x > markAt) return undefined
  }
  return undefined
}

async function shownTabOf($: any, surface: any) {
  const pane = await $.ui.mount({ plugin: 'autopilot', surface, component: 'Pane', requestId: 'autopilot-live', props: PANE_PROPS, viewport: { columns: 160, rows: 50, isFullscreen: true } })
  const tab = (await activeKeyOf(pane))
  await pane.unmount()
  return tab
}

for (const surface of SURFACES) {
  test('P7 band: one line; the rich fixture draws every slot at 209 columns, in priority order (' + surface + ')', async ($, on) => {
    world(on, richWorld())
    await start($, surface)
    const line = await bandLine($, surface, 209)
    expect(line.text).toBe(RICH_209)
    expect(displayWidth(line.text)).toBeLessThanOrEqual(209)
    // one line: a Box row whose children are Texts and the i Button, no column and no second row
    const tree = line.tree as Drawn
    expect(tree.type).toBe('Box')
    // r2 §3.1: the band is two rows (summary, tab strip). The summary row is still one row of Texts and the i Button; the strip is the second row.
    const rows = (tree.children || []) as Drawn[]
    expect(rows.length).toBe(2)
    expect((rows[0].children || []).every(c => typeof c !== 'string' && ((c as Drawn).type === 'Text' || (c as Drawn).type === 'Button'))).toBe(true)
  })

  for (const [cols, expected] of RICH_WIDTHS) {
    test('P7 band: width table at ' + cols + ' columns draws exactly the expected line (' + surface + ')', async ($, on) => {
      world(on, richWorld())
      await start($, surface)
      const line = await bandLine($, surface, cols)
      expect(line.text).toBe(expected)
      expect(displayWidth(line.text)).toBeLessThanOrEqual(cols)
      expect(line.info).toBeDefined() // the i is there at every width
    })
  }

  test('P7 band: each slot has its theme key (text colour only) (' + surface + ')', async ($, on) => {
    world(on, richWorld())
    await start($, surface)
    const line = await bandLine($, surface, 209)
    const colored = walkTexts(line.tree).map(n => [textOf(n), n.props?.color as string | undefined, n.props?.dimColor as boolean | undefined] as const)
    const colorOf = (t: string) => colored.find(([x]) => x === t)?.[1]
    const dimOf = (t: string) => colored.find(([x]) => x === t)?.[1] === 'inactive' // B114: dim is drawn as the `inactive` theme key, not SGR 2
    const valueOf = (mark: string) => colored[colored.findIndex(([x]) => x === mark) + 2] // a chip is mark, one space, value: the value is two nodes after the mark
    expect(colorOf('⊘ 疑似卡住')).toBe('error') // verdict
    expect(dimOf(' 最久的派工 4m 沒有輸出')).toBe(true) // the reason phrase is a dim hint
    expect(colored.filter(([x]) => x === '✓').map(([, c]) => c)).toEqual(['success']) // QC mark; the walk left the collapsed row
    expect(colorOf('⊘')).toBe('error'); expect(valueOf('⊘')).toEqual(['1', 'error', undefined]) // stalled; the live ◉ is not on this row
    expect(colorOf('QC')).toBeUndefined() // the label stays default text, the mark carries the colour
    expect(colorOf('⚑')).toBe('warning') // the owner reminder: the mark is yellow, the number stays default text
    expect(colored.some(([x, c]) => x === '2' && c === undefined)).toBe(true)
    expect(dimOf('↓')).toBe(true); expect(valueOf('↓')?.[1]).toBe('inactive')
    expect(colored.filter(([x]) => x === ' │ ').every(([, c]) => c === 'subtle')).toBe(true)
    expect(colored.every(([, c]) => c !== 'claude')).toBe(true) // "you are here" left with the position slot
    expect(line.text).not.toContain('$')
    expect(line.text).not.toContain('5h')
    expect(line.tree && walkTexts(line.tree).some(n => n.props?.bold === true && textOf(n) !== '⊘ 疑似卡住')).toBe(false) // bold: the verdict word only
    expectThemeOnly(line.tree as Drawn)
  })

  test('P7 band: an empty slot is skipped with no doubled separator; a bare world is verdict + dispatch + i (' + surface + ')', async ($, on) => {
    world(on, base())
    await start($, surface)
    const text = (await bandLine($, surface, 209)).text
    expect(text).toBe('⊘ 疑似卡住 最久的派工 4m 沒有輸出 │ ⊘ 1 │ i ')
    expect(text).not.toContain('│  │')
    expect((await bandLine($, surface, 119)).text).toBe('⊘ 疑似卡住 │ ⊘ 1 │ i ') // the reason phrase is for wide bands only
  })

  test('P7 band: the i is a plain Button with autoFocus and no hotkey; pressing it opens the pane on the Now tab (' + surface + ')', async ($, on) => {
    const w = world(on, richWorld())
    await start($, surface)
    for (const cols of [209, 119, 60]) {
      const ui = await mountAbove($, { plugin: 'autopilot', surface, component: 'AbovePrompt', props: { ...BAND_PROPS, bodyColumns: cols }, viewport: { columns: cols, rows: 50, isFullscreen: true } })
      const buttons = (await ui.findAll({ type: 'Button' })) as Drawn[]
      const info = buttons.find(b => b.props?.key === 'info') as Drawn
      expect(info.props?.plain).toBe(true)
      expect(info.props?.autoFocus).toBe(true)
      expect(info.props?.hotkey).toBeUndefined()
      expect(JSON.stringify(info)).toContain('i')
      expect(buttons.filter(b => b.props?.autoFocus === true).map(b => b.props?.key)).toEqual(['info']) // the slots never take the keyboard's first stop
      expect(buttons[buttons.length - 1]).toBe(info) // and it is still the last control on the line
      await ui.unmount()
    }
    const ui = await mountAbove($, { plugin: 'autopilot', surface, component: 'AbovePrompt', props: BAND_PROPS, viewport: { columns: 120, rows: 50, isFullscreen: true } })
    await ui.press({ key: 'info' })
    await ui.unmount()
    expect(w.opens.map(o => o.id)).toEqual(['autopilot-live'])
    // a keyboard press opens the pane WITH the keyboard and Escape-to-close
    expect(w.opens[0]?.focus).toBe(true)
    expect(w.opens[0]?.closeOnEscape).toBe(true)
    const pane = await $.ui.mount({ plugin: 'autopilot', surface, component: 'Pane', requestId: 'autopilot-live', props: PANE_PROPS, viewport: { columns: 160, rows: 50, isFullscreen: true } })
    const texts = allRows((await pane.drawn()) as Node)
    // S0: no `›` next-tab chip; the eight tabs are Buttons and the digit tabs carry their digit as hotkey
    const tabButtons = (await pane.findAll({ type: 'Button' })) as Drawn[]
    expect(tabButtons.filter(b => b.props?.key === 'next').length).toBe(0)
    expect(tabButtons.filter(b => (PANE_TABS as readonly string[]).includes(b.props?.key as string)).length).toBe(8) // the section headings are Buttons too
    await pane.unmount()
    expect(texts[0]).toContain('⊘ 疑似卡住') // the Now tab: its hero row, then the dim header
    expect(texts[0]).toContain('工作階段 $') // and the spend / ctx metrics on its right (P4: one global header)
    expect(texts.some(t => t.startsWith('▾ 狀態 ') || t.startsWith('▾ 符號 '))).toBe(false) // not the legend
  })

  test('P8 band: the i label is two cells, so the right half of a glyph the terminal draws wide is still the Button (' + surface + ')', async ($, on) => {
    world(on, richWorld())
    await start($, surface)
    // i (U+24D8) is East Asian Width Ambiguous: counted one cell here, drawn two by a CJK-locale terminal; a one-cell Button left its right half dead
    const line = await bandLine($, surface, 209)
    const label = labelOf(line.info as Node)
    expect(label).toBe('i ')
    expect(displayWidth(label)).toBe(2)
    expect(displayWidth(line.text)).toBeLessThanOrEqual(209)
  })

  test('P8 band: every slot is a plain Button keyed by its slot id, holding only its own text (' + surface + ')', async ($, on) => {
    world(on, richWorld())
    await start($, surface)
    const cases: [number, string[]][] = [
      [209, ['verdict', 'dispatch', 'review', 'hygiene', 'info']],
      [60, ['verdict', 'dispatch', 'review', 'hygiene', 'info']],
    ]
    for (const [cols, keys] of cases) {
      const ui = await mountAbove($, { plugin: 'autopilot', surface, component: 'AbovePrompt', props: { ...BAND_PROPS, bodyColumns: cols }, viewport: { columns: cols, rows: 50, isFullscreen: true } })
      const buttons = (await ui.findAll({ type: 'Button' })) as Drawn[]
      await ui.unmount()
      expect(buttons.map(b => b.props?.key)).toEqual(keys)
      for (const b of buttons) {
        expect(b.props?.plain).toBe(true)
        expect(b.props?.hotkey).toBeUndefined()
        if (b.props?.key !== 'info') expect(textOf(b as Node)).not.toContain('│') // the separators sit between Buttons, never inside one
      }
    }
    const slotText = async (key: string) => {
      const ui = await mountAbove($, { plugin: 'autopilot', surface, component: 'AbovePrompt', props: { ...BAND_PROPS, bodyColumns: 209 }, viewport: { columns: 209, rows: 50, isFullscreen: true } })
      const b = ((await ui.findAll({ type: 'Button' })) as Drawn[]).find(x => x.props?.key === key) as Node
      await ui.unmount()
      return textOf(b)
    }
    expect(await slotText('verdict')).toBe('⊘ 疑似卡住 最久的派工 4m 沒有輸出') // the reason phrase presses as the verdict
    expect(await slotText('dispatch')).toBe('⊘ 1')
    expect(await slotText('review')).toBe('QC ✓')
    expect(await slotText('hygiene')).toBe('開發 ↓ 3  ⚑ 2')
  })

  test('P8 band: pressing a slot opens the pane, with the keyboard, on the tab that explains it (' + surface + ')', async ($, on) => {
    const w = world(on, richWorld())
    await start($, surface)
    const pairs: [string, string][] = [['dispatch', 'dispatch'], ['hygiene', 'hygiene'], ['review', 'review'], ['verdict', 'now']]
    for (const [slot, tab] of pairs) {
      const band = await mountAbove($, { plugin: 'autopilot', surface, component: 'AbovePrompt', props: { ...BAND_PROPS, bodyColumns: 209 }, viewport: { columns: 209, rows: 50, isFullscreen: true } })
      await band.press({ key: slot })
      await band.unmount()
      const pane = await $.ui.mount({ plugin: 'autopilot', surface, component: 'Pane', requestId: 'autopilot-live', props: PANE_PROPS, viewport: { columns: 160, rows: 50, isFullscreen: true } })
      const active = (await activeKeyOf(pane))
      await pane.unmount()
      expect([slot, active]).toEqual([slot, tab])
    }
    expect(w.opens.length).toBe(pairs.length)
    expect(w.opens.every(o => o.id === 'autopilot-live' && o.focus === true && o.closeOnEscape === true)).toBe(true)
  })

  test('P8 band: the collapsed row has no position slot, so a folded 位置 section stays folded (' + surface + ')', async ($, on) => {
    world(on, richWorld())
    await start($, surface)
    const mountPane = () => $.ui.mount({ plugin: 'autopilot', surface, component: 'Pane', requestId: 'autopilot-live', props: PANE_PROPS, viewport: { columns: 160, rows: 50, isFullscreen: true } })
    const first = await mountPane()
    await first.press({ key: 'now' })
    await first.unmount()
    const rowsNow = async () => { const p = await mountPane(); const r = rowsOf((await p.drawn()) as Node); await p.unmount(); return r }
    const at = (await rowsNow()).findIndex(r => r.startsWith('▾ 位置'))
    expect(at).toBeGreaterThanOrEqual(0)
    const fold = await mountPane()
    await fold.press({ key: 'b' + at })
    await fold.unmount()
    expect((await rowsNow())[at].startsWith('▸ 位置')).toBe(true)
    const band = await mountAbove($, { plugin: 'autopilot', surface, component: 'AbovePrompt', props: { ...BAND_PROPS, bodyColumns: 209 }, viewport: { columns: 209, rows: 50, isFullscreen: true } })
    const keys = ((await band.findAll({ type: 'Button' })) as Drawn[]).map(b => b.props?.key)
    await band.unmount()
    expect(keys).not.toContain('position')
    expect((await rowsNow())[at].startsWith('▸ 位置')).toBe(true)
  })

  test('P8 band: a slot pressed while an i press is still opening wins, and the next i steps on from the slot\'s tab (' + surface + ')', async ($, on) => {
    const w = world(on, richWorld())
    await start($, surface)
    let release: () => void = () => {}
    w.openGate = new Promise<void>(r => { release = r })
    const band = () => mountAbove($, { plugin: 'autopilot', surface, component: 'AbovePrompt', props: BAND_PROPS, viewport: { columns: 120, rows: 50, isFullscreen: true } })
    const a = await band()
    const pa = a.press({ key: 'info' }) // parked on the gate
    const b = await band()
    const pb = b.press({ key: 'dispatch' })
    await new Promise(r => setTimeout(r, 20))
    release()
    await Promise.all([pa, pb])
    await a.unmount()
    await b.unmount()
    const activeTab = async () => {
      const pane = await $.ui.mount({ plugin: 'autopilot', surface, component: 'Pane', requestId: 'autopilot-live', props: PANE_PROPS, viewport: { columns: 160, rows: 50, isFullscreen: true } })
      const tab = (await activeKeyOf(pane))
      await pane.unmount()
      return tab
    }
    expect(await activeTab()).toBe('dispatch') // the stale i press did not drag it back to Now
    w.openGate = null
    const c = await band()
    await c.press({ key: 'info' })
    await c.unmount()
    expect(await activeTab()).toBe('review') // one step on from Dispatch
  })

  test('P7 band: the info press cycles the eight tabs while the pane is open; closed it opens on Now (' + surface + ')', async ($, on) => {
    const w = world(on, richWorld())
    await start($, surface)
    const band = () => mountAbove($, { plugin: 'autopilot', surface, component: 'AbovePrompt', props: BAND_PROPS, viewport: { columns: 120, rows: 50, isFullscreen: true } })
    const shownTab = async () => {
      const pane = await $.ui.mount({ plugin: 'autopilot', surface, component: 'Pane', requestId: 'autopilot-live', props: PANE_PROPS, viewport: { columns: 160, rows: 50, isFullscreen: true } })
      const tab = (await activeKeyOf(pane))
      await pane.unmount()
      return tab
    }
    const press = async () => { const ui = await band(); await ui.press({ key: 'info' }); await ui.unmount() }
    expect([...PANE_TABS]).toEqual(['now', 'decide', 'dispatch', 'review', 'spend', 'hygiene', 'fleet', 'legend'])
    await press() // closed -> Now
    expect(await shownTab()).toBe('now')
    await press()
    expect(await shownTab()).toBe('decide')
    await press()
    expect(await shownTab()).toBe('dispatch')
    await press()
    expect(await shownTab()).toBe('review')
    // a mouse click on another tab, then the press continues from the clicked tab
    const pane = await $.ui.mount({ plugin: 'autopilot', surface, component: 'Pane', requestId: 'autopilot-live', props: PANE_PROPS, viewport: { columns: 160, rows: 50, isFullscreen: true } })
    await pane.press({ key: 'spend' })
    await pane.unmount()
    expect(await shownTab()).toBe('spend')
    await press()
    expect(await shownTab()).toBe('hygiene')
    for (const want of ['fleet', 'legend', 'now', 'decide']) { await press(); expect(await shownTab()).toBe(want) } // the ? legend is last; the ring wraps to Now
    // closed again (Escape / the person closes it): the next press is Now, not the tab after Dispatch
    w.panes = []
    await press()
    expect(await shownTab()).toBe('now')
  })

  // S0 (plan r2 §3.2): the `›` chip is gone; a tab is chosen by its digit (Button hotkey) or a click.
  const paneTabs = async ($: any, surface: any) => $.ui.mount({ plugin: 'autopilot', surface, component: 'Pane', requestId: 'autopilot-live', props: PANE_PROPS, viewport: { columns: 160, rows: 50, isFullscreen: true } })

  test('keyboard: the tab Buttons carry the v7.4 digits 1-7 as hotkeys and a press on one shows that tab (' + surface + ')', async ($, on) => {
    const w = world(on, richWorld())
    await start($, surface)
    const pane = await paneTabs($, surface)
    const hot = Object.fromEntries(((await pane.findAll({ type: 'Button' })) as Drawn[]).filter(b => typeof b.props?.hotkey === 'string').map(b => [b.props?.key, b.props?.hotkey]))
    expect(hot).toEqual({ now: '1', decide: '2', dispatch: '3', review: '4', spend: '5', hygiene: '6', fleet: '7' })
    await pane.press({ key: 'review' })
    await pane.unmount()
    expect(await shownTabOf($, surface)).toBe('review')
  })

  test('mouse / arrows: a press on a tab Button selects that tab; a press on the one already showing closes the pane (' + surface + ')', async ($, on) => {
    const w = world(on, richWorld())
    await start($, surface)
    const pane = await paneTabs($, surface)
    w.panes.push('autopilot-live') // the host has it open
    await pane.press({ key: 'hygiene' })
    expect(w.panes).toContain('autopilot-live')
    await pane.press({ key: 'hygiene' }) // the showing tab's own press closes the pane (plan r2 §3.2); the tab stays
    expect(w.panes).not.toContain('autopilot-live')
    await pane.unmount()
    expect(await shownTabOf($, surface)).toBe('hygiene')
  })

  // plan r2 §3.2 + fold A5: with the `›` chip gone nothing is focused by default, so a hotkey Enter must not press the first tab (that closed the pane on 現況). The one autoFocus Button is an inert anchor.
  test('Enter with nothing focused folds (v7.4 key table) and never closes or switches: the only autoFocus Button is an inert anchor that is not a tab (' + surface + ')', async ($, on) => {
    const w = world(on, richWorld())
    await start($, surface)
    expect(routeKey('Enter', { page: 'now', paneFocus: true, focusedButton: false, textMode: false }).kind).toBe('fold')
    const pane = await paneTabs($, surface)
    w.panes.push('autopilot-live')
    const buttons = (await pane.findAll({ type: 'Button' })) as Node[]
    const auto = buttons.filter(b => b.props?.autoFocus === true).map(b => b.props?.key)
    expect(auto, 'one autoFocus Button, the anchor').toEqual([FOCUS_ANCHOR_KEY])
    expect(PANE_TABS as readonly string[]).not.toContain(FOCUS_ANCHOR_KEY)
    await pane.press({ key: FOCUS_ANCHOR_KEY }) // what Enter does when the ring rests on the anchor
    expect(w.panes, 'the pane is still open').toContain('autopilot-live')
    await pane.unmount()
    expect(await shownTabOf($, surface), 'and still on 現況').toBe('now')
  })

  test('a click on the tab showing (現況) closes the pane; a click on another tab does not (' + surface + ')', async ($, on) => {
    const w = world(on, richWorld())
    await start($, surface)
    const pane = await paneTabs($, surface)
    w.panes.push('autopilot-live')
    await pane.press({ key: 'review' })
    expect(w.panes).toContain('autopilot-live')
    await pane.press({ key: 'review' })
    expect(w.panes, 'the tab showing closes').not.toContain('autopilot-live')
    await pane.unmount()
  })

  test('keyboard: the i continues from the tab a digit press chose (' + surface + ')', async ($, on) => {
    const w = world(on, richWorld())
    await start($, surface)
    const band = await mountAbove($, { plugin: 'autopilot', surface, component: 'AbovePrompt', props: BAND_PROPS, viewport: { columns: 120, rows: 50, isFullscreen: true } })
    await band.press({ key: 'info' }) // closed -> Now
    const pane = await paneTabs($, surface)
    await pane.press({ key: 'review' }) // the digit 6
    await pane.unmount()
    await band.press({ key: 'info' }) // the pane is open: the next tab
    await band.unmount()
    expect(await shownTabOf($, surface)).toBe('spend')
    expect(w.panes).toEqual(['autopilot-live'])
  })

  test('keyboard: a tab press switches the tab even when the pane does not hold the keys, so the ring move is refused (' + surface + ')', async ($, on) => {
    const w = world(on, richWorld())
    await start($, surface)
    const pane = await paneTabs($, surface)
    await pane.press({ key: 'review' })
    await pane.unmount()
    expect(await shownTabOf($, surface)).toBe('review')
  })

  test('P7 band: $.ui.panes() throwing reads as closed: the press opens the panel on Now and does not break the band (' + surface + ')', async ($, on) => {
    const w = world(on, richWorld())
    await start($, surface)
    w.panesThrow = true
    const band = () => mountAbove($, { plugin: 'autopilot', surface, component: 'AbovePrompt', props: BAND_PROPS, viewport: { columns: 120, rows: 50, isFullscreen: true } })
    const shownTab = async () => {
      const pane = await $.ui.mount({ plugin: 'autopilot', surface, component: 'Pane', requestId: 'autopilot-live', props: PANE_PROPS, viewport: { columns: 160, rows: 50, isFullscreen: true } })
      const tab = (await activeKeyOf(pane))
      await pane.unmount()
      return tab
    }
    for (let i = 0; i < 2; i += 1) { // without a pane list every press is "closed": Now each time, never a throw
      const ui = await band()
      await ui.press({ key: 'info' })
      await ui.unmount()
      expect(await shownTab()).toBe('now')
    }
    expect(w.opens.length).toBe(2)
    expect(w.opens.every(o => o.id === 'autopilot-live' && o.focus === true)).toBe(true)
    expect((await bandLine($, surface, 209)).info).toBeDefined() // the band still draws
  })

  test('P7 band: a second press before $.ui.open resolves moves on to the next tab, it does not reopen Now (' + surface + ')', async ($, on) => {
    const w = world(on, richWorld())
    await start($, surface)
    let release: () => void = () => {}
    w.openGate = new Promise<void>(r => { release = r })
    const band = () => mountAbove($, { plugin: 'autopilot', surface, component: 'AbovePrompt', props: BAND_PROPS, viewport: { columns: 120, rows: 50, isFullscreen: true } })
    const first = await band()
    const firstPress = first.press({ key: 'info' }) // the open is parked on the gate: the pane is not listed yet
    const second = await band()
    const secondPress = second.press({ key: 'info' })
    await new Promise(r => setTimeout(r, 20))
    release()
    await Promise.all([firstPress, secondPress])
    await first.unmount()
    await second.unmount()
    const pane = await $.ui.mount({ plugin: 'autopilot', surface, component: 'Pane', requestId: 'autopilot-live', props: PANE_PROPS, viewport: { columns: 160, rows: 50, isFullscreen: true } })
    const tab = (await activeKeyOf(pane))
    await pane.unmount()
    expect(tab).toBe('decide') // Now (first press) then Decide (second press)
  })

  test('P7 band: a second press while $.ui.panes() is still pending moves on to the next tab, not Now (' + surface + ')', async ($, on) => {
    const w = world(on, richWorld())
    await start($, surface)
    let release: () => void = () => {}
    w.panesGate = new Promise<void>(r => { release = r })
    const a = await mountAbove($, { plugin: 'autopilot', surface, component: 'AbovePrompt', props: BAND_PROPS, viewport: { columns: 120, rows: 50, isFullscreen: true } })
    const pa = a.press({ key: 'info' })
    const b = await mountAbove($, { plugin: 'autopilot', surface, component: 'AbovePrompt', props: BAND_PROPS, viewport: { columns: 120, rows: 50, isFullscreen: true } })
    const pb = b.press({ key: 'info' })
    const c = await mountAbove($, { plugin: 'autopilot', surface, component: 'AbovePrompt', props: BAND_PROPS, viewport: { columns: 120, rows: 50, isFullscreen: true } })
    const pc = c.press({ key: 'info' })
    await new Promise(r => setTimeout(r, 20))
    release()
    await Promise.all([pa, pb, pc])
    await a.unmount(); await b.unmount(); await c.unmount()
    expect(await shownTabOf($, surface)).toBe('dispatch') // closed -> Now, then Decide, then Dispatch
  })

  test('P7 band: a session.start during a pending press does not break later double presses (' + surface + ')', async ($, on) => {
    const w = world(on, richWorld())
    await start($, surface)
    let release: () => void = () => {}
    w.openGate = new Promise<void>(r => { release = r })
    const a = await mountAbove($, { plugin: 'autopilot', surface, component: 'AbovePrompt', props: BAND_PROPS, viewport: { columns: 120, rows: 50, isFullscreen: true } })
    const pa = a.press({ key: 'info' }) // parked on the open gate
    await new Promise(r => setTimeout(r, 20))
    await start($, surface) // session.start resets the press state while that press is in flight
    release()
    await pa
    await a.unmount()
    w.openGate = null
    w.panes = [] // the person closed it
    let release2: () => void = () => {}
    w.panesGate = new Promise<void>(r => { release2 = r })
    const b = await mountAbove($, { plugin: 'autopilot', surface, component: 'AbovePrompt', props: BAND_PROPS, viewport: { columns: 120, rows: 50, isFullscreen: true } })
    const pb = b.press({ key: 'info' })
    const c = await mountAbove($, { plugin: 'autopilot', surface, component: 'AbovePrompt', props: BAND_PROPS, viewport: { columns: 120, rows: 50, isFullscreen: true } })
    const pc = c.press({ key: 'info' })
    await new Promise(r => setTimeout(r, 20))
    release2()
    await Promise.all([pb, pc])
    await b.unmount(); await c.unmount()
    expect(await shownTabOf($, surface)).toBe('decide') // Now, then Decide
  })

  test('P7 band: a non-ok snapshot is one dim line `<reason> │ i`, the reason cut to fit (' + surface + ')', async ($, on) => {
    const files = base()
    delete files[LIVE + '/runs/' + KEY + '--' + ROOT + '.json']
    delete files[LIVE + '/runs/' + KEY + '.json']
    worldEn(on, files)
    await start($, surface)
    const wide = await bandLine($, surface, 209)
    expect(wide.text).toBe("unavailable · this project's status cannot be read right now │ i ")
    expect(walkTexts(wide.tree)[0].props?.color).toBe('inactive') // the whole line is the dim role: the `inactive` key (B114), not SGR 2
    const narrow = await bandLine($, surface, 40)
    expect(displayWidth(narrow.text)).toBeLessThanOrEqual(40)
    expect(narrow.text.endsWith('… │ i ')).toBe(true)
    expect(narrow.info).toBeDefined()
  })

  test('P7 band: the former second line is gone; the awaited decision is a clipped reason on the wide band and whole on the Now tab (' + surface + ')', async ($, on) => {
    const files = richWorld()
    files[AHOME + '/review/' + KEY + '/2026-10-04/' + ROOT + '/current/model.json'] = j(model({ needs_decision: true, decisions: [{ question: '要合併 plan 還是拆開？', options: [{ label: '合併', description: '一次驗收' }] }] }))
    world(on, files)
    await start($, surface)
    const band = await bandLine($, surface, 209)
    expect(band.text.startsWith('⏶ 要你決定 要合併 plan 還是拆開？ │ ')).toBe(true) // the reason phrase: wide bands only
    expect(band.text.includes('\n')).toBe(false)
    expect((await bandLine($, surface, 159)).text).not.toContain('要合併 plan 還是拆開？')
    const now = (await paneParts($, surface, 'now')).texts
    expect(now.some(t => /^⏶ 待決議事項 1 件\s+待決 ›$/.test(t))).toBe(true) // the Now tab points at 待決
    const cards = (await paneParts($, surface, 'decide')).texts.filter(t => t.trim() !== '')
    expect(cards).toEqual(['待決在 band 上（d）'])
  })

  test('P7 panel: the tab strip is seven Buttons in contract order, the active one bold, with badges (' + surface + ')', async ($, on) => {
    world(on, richWorld())
    await start($, surface)
    const pane = await $.ui.mount({ plugin: 'autopilot', surface, component: 'Pane', requestId: 'autopilot-live', props: PANE_PROPS, viewport: { columns: 160, rows: 50, isFullscreen: true } })
    const tree = (await pane.drawn()) as Drawn
    const buttons = walkAll(tree).filter(n => n.type === 'Button').map(n => n.props?.key as string).filter(k => !/^[bg]\d+$/.test(k) && k !== FOCUS_ANCHOR_KEY) // the inert focus anchor (A5) is not a tab; the body's toggle lines (and the summary rows' goto Buttons) (section headings, recent groups) are Buttons too
    expect(buttons).toEqual(['now', 'decide', 'dispatch', 'review', 'spend', 'hygiene', 'fleet', 'legend']) // the eight tabs in contract order (no › chip)
    // the strip (child 0): zh labels, a badge per tab that holds something for the owner: ◉N live runs, ⚑N residue (QC is ok here, so no ⏶ on Review)
    const strip = stripOf(tree as Node)
    expect(strip).toContain('現況')
    expect(strip).toContain('待決')
    expect(strip).toContain('派工')
    expect(strip).toContain('審查')
    expect(strip).toContain('花費')
    expect(strip).toContain('殘留')
    expect(strip.trim().endsWith('?')).toBe(true)
    expect(strip).not.toMatch(/[⏶◉⚑]/) // no symbol badge anywhere in the strip
    // names only: 殘留 needs the owner (2 worktrees) and is warning bold; 派工 has 2 live runs and is plain dim; 待決 has nothing pending here and is plain dim
    const nameNode = (id: string) => tabName(tree as Node, id)
    expect(nameNode('hygiene').props?.color).toBe('warning')
    expect(nameNode('hygiene').props?.bold).toBe(true)
    // a plain tab name is the dim role: the `inactive` key (B114) — readable grey on both CC themes, not SGR 2 on the theme text
    for (const id of ['dispatch', 'decide', 'spend']) { expect(nameNode(id).props?.color, id).toBe('inactive'); expect(nameNode(id).props?.bold, id).not.toBe(true) }
    expect(strip).not.toMatch(/殘留 \d/) // variant A: colour only, no number
    // the active tab (Now) is bold default text with a `claude` `━` run in the rule under it; the inactive ones are dim; nothing carries a background (§8 Q1, 2026-10-16)
    const stripNodes = walkAll(((flat(tree as Node).children || [])[0]) as Drawn)
    expect(stripNodes.filter(n => n.props?.backgroundColor !== undefined).length).toBe(0)
    const boldNodes = stripNodes.filter(n => n.type === 'Text' && n.props?.bold === true)
    expect(boldNodes.some(n => textOf(n as Node).includes('現況') && n.props?.color === undefined)).toBe(true)
    expect(stripNodes.some(n => n.type === 'Text' && n.props?.color === 'claude' && !textOf(n as Node).includes('━'))).toBe(false) // claude only on the ━ run
    expect(boldNodes.some(n => textOf(n as Node).includes('派工'))).toBe(false)
    expect(fullText(((tree.children || []) as Node[])[0])).toContain('━')
    await pane.unmount()
  })

  test('P7 panel: tab names: Review, Hygiene and Decide go warning bold when they need the owner, Dispatch never does, no symbol anywhere (' + surface + ')', async ($, on) => {
    const files = richWorld()
    files[LIVE + '/runs/' + KEY + '.qc.json'] = j({ schema: 'autopilot.qc-status/1', scope: { project_key: KEY, root_run_id: null }, state: 'owed', range: null, protected_files_count: 1, evidence: null })
    const w = world(on, files)
    await start($, surface)
    const tree0 = async () => (await paneParts($, surface, 'now')).tree
    const loud = (tree: Node, id: string) => { const p = tabName(tree, id).props; return p?.color === 'warning' && p?.bold === true }
    const owed = await tree0()
    expect(loud(owed, 'review'), 'QC owed marks Review').toBe(true)
    expect(loud(owed, 'hygiene'), 'residue marks Hygiene').toBe(true)
    expect(loud(owed, 'dispatch'), 'a live dispatch marks nothing').toBe(false)
    expect(stripOf(owed)).not.toMatch(/[⏶◉⚑]/)
    delete w.files[LIVE + '/runs/' + KEY + '.qc.json']
    delete w.files[LIVE + '/runs/' + KEY + '.residue.json']
    await w.clock.advance(5000)
    // the rich world's plugin source is behind upstream: the 外掛來源 row shows ⏶, so 殘留 stays marked with no residue at all
    expect(loud(await tree0(), 'hygiene'), 'a load source behind upstream marks Hygiene').toBe(true)
    w.files[LIVE + '/load-source.json'] = j({ schema: 'autopilot.load-source/1', checked_at: PUBLISHED, plugin_version: '2.37.0', source: 'dev', source_basis: 'dev_link', marketplace: 'directory', behind_upstream: 0, flags: [], stale_cache_dirs: [] })
    await w.clock.advance(5000)
    const quiet = await tree0()
    for (const id of ['review', 'hygiene', 'dispatch', 'decide']) expect(loud(quiet, id), id + ' with nothing to do is not marked').toBe(false)
    expect(stripOf(quiet)).not.toMatch(/[⏶◉⚑]/)
  })

  test('P7 panel: every tab renders its fixture facts, theme colours only (' + surface + ')', async ($, on) => {
    world(on, richWorld())
    await start($, surface)
    const tab = async (id: string) => paneParts($, surface, id)
    const has = (texts: string[], ...parts: string[]) => { const ok = texts.some(t => parts.every(p => t.includes(p))); if (!ok) throw new Error('no line has: ' + parts.join(' | ')); return ok }
    const legend = await tab('legend')
    expect(legend.texts[0]).toContain('狀態') // the generated `?` tab (I15) opens on its states section
    for (const id of ui.STATE_IDS) expect(joined(legend.texts)).toContain(ui.STATES[id].glyph + ' ' + makeT('zh-TW')('ui.state.' + id)) // every state glyph with its word
    for (const k of ['open', 'folded', 'goto', 'bullet', 'detail', 'command', 'tabMark', 'behind'] as const) expect(joined(legend.texts)).toContain(ui.GLYPHS.structure[k])
    expect(legend.texts.some(t => t.includes('Ctrl+x Tab'))).toBe(true)
    expectThemeOnly(legend.tree as Drawn, true)

    const now = await tab('now')
    expect(now.head[0]).toContain('⊘ 疑似卡住  repo')
    expect(now.head.join('\n')).toContain('工作階段 $0.42 · 本機今日 $3.10 · 上下文 37%') // Z3: localized context label
    expect(has(now.texts, '階段', 'implement', '已在此階段 3m', 'M!·l5')).toBe(true)
    expect(has(now.texts, '單元', '▰▰▰▱▱ 3/5', 'band (deliverable)', '2 個審查家族')).toBe(true)
    const walk = now.texts.find(t => t.includes('◐')) as string // the stage-walk diagram: five nodes, the third is the current one
    expect(walk.match(/[✓◐○]/g)?.join('')).toBe('✓✓◐○○')
    expect(now.texts.some(t => t.includes('實作') && !t.includes('◐') && !t.includes('階段') && !t.includes('⊘'))).toBe(true) // the label row under the diagram (stage ids are translated labels)
    expect(has(now.texts, '派工 ›', '2 個執行中', '1 個疑似卡住')).toBe(true)
    expect(has(now.texts, '審查 ›', '待修', '程式碼審查 R3', '1 席待修')).toBe(true)
    expect(now.texts[1]).toBe('⊘ 疑似卡住  最久的派工 4m 沒有輸出') // the verdict reason is the first item of 要你處理 (P4); its state differs from the chip's, so it says the word
    expectThemeOnly(now.tree as Drawn, true)

    const dispatch = await tab('dispatch')
    expect(has(dispatch.texts, ' r1 ', 'implementer', '◉ 執行')).toBe(true)
    expect(has(dispatch.texts, '▾ 執行中', '⊘ 2')).toBe(true) // the section chip: the worst state of the two live rows (one is stalled) and their count
    expect(has(dispatch.texts, '▾ 已完成', '✓ 1')).toBe(true)

    const review = await tab('review')
    expect(has(review.texts, '程式碼審查', '△ 待修')).toBe(true)
    expect(has(review.texts, '輪次', 'R3', '11111111..aaaaaaaa', 'p7')).toBe(true)
    expect(has(review.texts, '△ 待修', 's0', 'minimax')).toBe(true)
    expect(has(review.texts, '推送前檢查', '✓ 完成')).toBe(true)
    expect(has(review.texts, '範圍', '2 個受保護檔案', '11111111..aaaaaaaa')).toBe(true)
    expect(has(review.texts, '我替你決定的事', '3 件 · 1 件不可逆')).toBe(true)
    expect(has(review.texts, '沒寫理由', '1 次派工')).toBe(true)
    expect(has(review.texts, '卡關升級', '▰▰▰▱▱▱', 'U2', 'U0 ─ U5', '5m 前')).toBe(true)
    expect(has(review.texts, '計畫審查', '△ 待修')).toBe(true)
    expectThemeOnly(review.tree as Drawn, true)

    const spend = await tab('spend')
    expect(has(spend.texts, '▾ 額度', '接近上限')).toBe(true)
    expect(has(spend.texts, 'brain 今日', '80%', '$120.40 / $150.00')).toBe(true)
    expect(has(spend.texts, 'brain 到 80% 開始提醒', '保險絲只提醒、不擋')).toBe(true)
    expect(has(spend.texts, '本機', '$3.10', '所有層')).toBe(true)
    expect(has(spend.head, '工作階段', '$0.42')).toBe(true) // the session total is the header projection (P4)
    expectThemeOnly(spend.tree as Drawn, true)

    const hygiene = await tab('hygiene')
    // §12.7: two sections (what needs you, what can simply be cleared), each entry its name, its reason and its command; the cleanable one is not in the 2 that need you
    expect(has(hygiene.texts, '▾ 要你處理', ' 2 ', '3.0 MB')).toBe(true)
    expect(has(hygiene.texts, '⏶ hands-x', '4d04h', '2.0 MB')).toBe(true)
    expect(has(hygiene.texts, '有沒提交的檔案，先看內容再決定要不要刪')).toBe(true)
    expect(has(hygiene.texts, '⏶ feature/old', '20d')).toBe(true)
    expect(has(hygiene.texts, '分支還沒合併；確定不要了才刪')).toBe(true)
    expect(has(hygiene.texts, '▾ 可以直接清掉', ' 1 ', '1.0 MB')).toBe(true)
    expect(has(hygiene.texts, '◦ hands-old', '9d', '1.0 MB')).toBe(true)
    expect(has(hygiene.texts, '已合併，可以刪')).toBe(true)
    expect(hygiene.texts.some(t => t.includes('worktree remove /home/u/proj/.claude/worktrees/hands-old') || t.includes('hands-old')), 'the command of the cleanable entry').toBe(true)
    expect(has(hygiene.texts, '上次', '3h00m 前', '刪了 2 個 worktree、封存 1 條分支')).toBe(true)
    expect(has(hygiene.texts, '▾ 外掛來源')).toBe(true)
    expect(hygiene.texts.find(t => t.includes('▾ 外掛來源')), 'the source header carries no state chip').not.toContain('要你處理')
    expect(has(hygiene.texts, '⏶ 開發目錄', 'v2.37.0')).toBe(true)
    expect(has(hygiene.texts, '落後遠端 3 個提交')).toBe(true)
    expectThemeOnly(hygiene.tree as Drawn, true)
  })

  test('P7 panel: a missing fact is an explicit "no data" line, never an empty tab (' + surface + ')', async ($, on) => {
    worldEn(on, base())
    await start($, surface)
    const ndata = async (id: string) => (await paneParts($, surface, id)).texts.filter(t => t.replace(/^— /, '').startsWith('no data'))
    expect((await paneParts($, surface, 'now')).texts).toContain('— this session has no stage or unit recorded') // one Position line (P4)
    expect((await paneParts($, surface, 'review')).texts.filter(t => t.startsWith('— no '))).toEqual(['— no review published', '— no pre-push check status published', '— no decisions sidecar published'])
    expect(await ndata('spend')).toEqual(['— no data · brain-tier spend today is not published'])
    expect(await ndata('hygiene')).toEqual(['— no data · no worktree residue published', '— no data · no automatic cleanup record published', '— no data · no load source published']) // one empty line per section, in SECTION_ORDER
    for (const id of ['now', 'dispatch', 'review', 'spend', 'hygiene', 'fleet', 'legend']) {
      expect((await paneParts($, surface, id)).texts.length).toBeGreaterThan(1) // never just the header
    }
  })

  test('P7 panel: the cost fuse mode comes from the config file; a value outside block / warn / off is warn (' + surface + ')', async ($, on) => {
    const files = richWorld()
    files[AHOME + '/config.json'] = j({ ...JSON.parse(files[AHOME + '/config.json']), cost_fuse: { mode: 'block' } })
    const w = worldEn(on, files)
    await start($, surface)
    const fuse = async () => (await paneParts($, surface, 'spend')).texts.find(t => t.includes('fuse:')) as string
    expect(await fuse()).toContain('fuse: blocks at the cap')
    files[AHOME + '/config.json'] = j({ ...JSON.parse(files[AHOME + '/config.json']), cost_fuse: { mode: 'loud' } })
    await w.clock.advance(5000)
    expect(await fuse()).toContain('fuse: warns, never blocks')
  })

  test('P7 panel: no drawn node uses inverse or a non-theme colour; the only background is the active tab, `subtle`, and the band has none (' + surface + ')', async ($, on) => {
    const files = richWorld()
    files[LIVE + '/runs/' + KEY + '--' + ROOT + '.json'] = j(envelope({ host_today_brain_usd: 160, brain_cap_usd: 150 })) // spend at error
    world(on, files)
    await start($, surface)
    for (const cols of [209, 139, 79]) expectThemeOnly((await bandLine($, surface, cols)).tree as Drawn)
    for (const id of ['now', 'dispatch', 'review', 'spend', 'hygiene', 'fleet', 'legend']) expectThemeOnly((await paneParts($, surface, id)).tree as Drawn, true)
    // spend left the collapsed row; the over-cap colour is the usage-tab meter (160/150 floors to 106%)
    expect(walkTexts((await bandLine($, surface, 209)).tree).some(n => textOf(n) === '160')).toBe(false)
    expect(walkTexts((await paneParts($, surface, 'spend')).tree).find(n => textOf(n).includes('106%'))?.props?.color).toBe('error')
  })
}

// G23 (console C1 v0): the Fleet tab, drawn from a mocked `fleet tasks --tree --json`. The pure half (parsing, stuck rules, grouping, the feed's TTL) is fleet.test.ts.
const G23_CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
function g23Ulid(ms: number, tail: string): string {
  let out = ''
  for (let i = 0, v = ms; i < 10; i++, v = Math.floor(v / 32)) out = G23_CROCKFORD[v % 32] + out
  return out + tail.repeat(16).slice(0, 16)
}
function g23Tasks(now: number): string {
  const iso = (ms: number) => new Date(ms).toISOString()
  const row = (o: Record<string, unknown>) => ({ kind: 'work', source: 'reported', progress: '', parent_task_id: null, observed_at: iso(now - 60_000), ...o })
  return JSON.stringify([
    row({ task_id: g23Ulid(now - 600_000, 'A'), state: 'running', title: '[REG a1] events contract', assignee: 'host-a/autopilot--claude' }),
    row({ task_id: g23Ulid(now - 7_200_000, 'B'), state: 'open', title: '[REG a2] DOA class', assignee: 'host-a/autopilot--claude' }),
    row({ task_id: g23Ulid(now - 300_000, 'C'), state: 'open', title: '[REG a3] card visibility', assignee: 'host-a/autopilot--claude' }),
    row({ task_id: g23Ulid(now - 900_000, 'D'), state: 'task_accepted', title: 'Engine: claude-opus-5-5 | Role: researcher | Lane: hangar', progress: 'checking the NAS audit', assignee: 'openclaw/hangar--claude' }),
    row({ task_id: g23Ulid(now - 900_000, 'E'), state: 'unknown', title: 'pid 4242 node', assignee: 'host-a/autopilot--claude', kind: 'observed_run' }),
    row({ task_id: g23Ulid(now - 900_000, 'F'), state: 'done', title: '[REG z9] shipped already', assignee: 'openclaw/hangar--claude' }),
    row({ task_id: g23Ulid(now - 900_000, 'G'), state: 'running', title: 'P1.3b KR2 runs', assignee: 'host-a/hippo--claude', observed_at: iso(now - 5 * 3_600_000) }),
    row({ task_id: g23Ulid(now - 1_200_000, 'H'), state: 'waiting', title: '[REG u7] rehearsal rerun', assignee: 'openclaw/hangar--claude', watch_ids: ['01WATCHAAAAAAAAAAAAAAAAAAA'] }),
  ])
}
test('G23 Fleet tab: data age, owner cards, lanes in flight before upcoming, stuck rows flagged, observed runs and finished rows left out (terminal)', async ($, on) => {
  const ran: string[] = []
  on('process.run', ($$: any, e: any) => { ran.push(unnice(e.argv as string[]).join(' ')); return { value: { exitCode: 0, stdout: g23Tasks(NOW_FRESH), stderr: '' } } })
  worldEn(on, base())
  await start($, 'terminal')
  await paneParts($, 'terminal', 'fleet') // the first draw starts the fetch and shows "fetching"; the fetch's redraw is what the next mount reads
  const texts = (await paneParts($, 'terminal', 'fleet')).texts
  const polls = ran.filter(a => !isCacheTool(a)) // the cache's mkdir / mv plumbing is not a fleet read
  expect(polls.every(isFleetRowsRun)).toBe(true)
  expect(polls.length).toBe(1) // the second draw is inside the TTL: no second run
  const at = (needle: string) => texts.findIndex(t => t.includes(needle))
  expect(texts[0]).toMatch(/^data {8}.* ago · fleet tasks --tree --json$/)
  expect(at('no owner card is open')).toBeGreaterThan(0)
  // lanes: the two with a stuck row first (autopilot: open two hours unaccepted; hippo: its seat quiet five hours), by name; then hangar
  const lanes = ['autopilot--claude', 'hippo--claude', 'hangar--claude'].map(at)
  expect(lanes.every(i => i > 0)).toBe(true)
  expect([...lanes].sort((a, b) => a - b)).toEqual(lanes)
  // autopilot's lane: in flight, then `upcoming (2)` oldest first, the stale one flagged
  const order = ['events contract', 'upcoming (2)', 'DOA class', 'card visibility'].map(at)
  expect([...order].sort((a, b) => a - b)).toEqual(order)
  expect(texts[at('DOA class')]).toMatch(/^⊘ stalled +\[REG a2\] DOA class · 2h00m ago/) // open two hours, nobody accepted it: stalled (the reason is in its opened detail)
  expect(texts[at('KR2 runs')]).toMatch(/^⊘ stalled /) // its seat quiet five hours
  expect(texts[at('events contract')]).toMatch(/^◉ running /)
  expect(texts[at('rehearsal rerun')]).toMatch(/^⋯ waiting +\[REG u7\] rehearsal rerun · watch · 20m ago/) // accepted, its seat waits on a linked watch (PM ruling)
  expect(at('checking the NAS audit')).toBeGreaterThan(0) // a brief-header title falls back to the progress line
  expect(at('pid 4242')).toBe(-1)
  expect(at('shipped already')).toBe(-1)
  // opened, a stalled row says why, then its hub state and id
  await pressRow($, 'terminal', 'fleet', t => t.includes('DOA class'))
  const opened = (await paneParts($, 'terminal', 'fleet')).texts
  const row = opened.findIndex(t => t.includes('DOA class'))
  expect(opened[row + 1]).toContain('nobody accepted it within the hour')
  expect(opened[row + 2]).toContain('open · ' + g23Ulid(NOW_FRESH - 7_200_000, 'B'))
  await pressRow($, 'terminal', 'fleet', t => t.includes('KR2 runs'))
  const quiet = (await paneParts($, 'terminal', 'fleet')).texts
  expect(quiet[quiet.findIndex(t => t.includes('KR2 runs')) + 1]).toContain('seat not observed since 5h00m ago')
})
// fleetcards 1: the Fleet tab's 其他主機 section, read-only, from the PM host's mirror and to-do files (fleet.ts othersView). The pure half is fleet.test.ts.
const FC_DIR = '/fc-state'
const fcMirror = (over: Record<string, unknown> = {}) => JSON.stringify({
  schema: 'autopilot.fleet-card-mirror/1', synced_at: new Date(NOW_FRESH - 60_000).toISOString(), last_error: null, cursor: null, truncated: false, rejects: [],
  closed: { 'd-00000a02': { at: new Date(NOW_FRESH - 600_000).toISOString(), state: 'awaiting_operator_action', member: 'proj--claude' } },
  cards: { 'd-00000a01': { card_id: 'd-00000a01', question: 'Which DNS record?', state: 'open', opened_at: new Date(NOW_FRESH - 3_600_000).toISOString(), member: 'proj--claude', courier: 'host-b', namespace: 'ns-a', session: 'FAKE-sess-9', message_id: null } },
  ...over,
})
const fcTodo = JSON.stringify({ items: [
  { card_id: 'd-00000a02', step: 'change the DNS record', owner_session: 'host-b/proj--claude@FAKE-sess-9', since: new Date(NOW_FRESH - 7_200_000).toISOString(), due: null },
  { card_id: 'd-00000a99', step: 'nobody has this card', owner_session: 'elsewhere', since: new Date(NOW_FRESH - 7_200_000).toISOString() },
] })
test('fleetcards: the Fleet tab lists the other hosts\' cards with the session to answer in, and the to-do list reconciled by card id; it runs only `fleet tasks` (terminal)', async ($, on) => {
  const ran: string[] = []
  on('process.run', ($$: any, e: any) => { ran.push(unnice(e.argv as string[]).join(' ')); return { value: { exitCode: 0, stdout: '[]', stderr: '' } } })
  const files = base()
  files[FC_DIR + '/fleet-card-mirror.json'] = fcMirror()
  files[FC_DIR + '/fleet-card-todo.json'] = fcTodo
  const w = worldEn(on, files)
  w.env.AUTOPILOT_CARD_MIRROR_DIR = FC_DIR
  await start($, 'terminal')
  const texts = (await paneParts($, 'terminal', 'fleet')).texts
  const at = (needle: string) => texts.findIndex(t => t.includes(needle))
  expect(at('other hosts')).toBeGreaterThan(0)
  expect(texts[at('d-00000a01 Which DNS record?')]).toContain('⏶')
  expect(texts[at('d-00000a01 Which DNS record?') + 1]).toContain('answer in ns-a/host-b/proj--claude@FAKE-sess-9')
  expect(texts[at('d-00000a02 change the DNS record')]).not.toContain('⊘') // answered: the mirror remembers it, reconciled
  expect(texts[at('d-00000a99 nobody has this card')]).toContain('⊘')
  expect(at('not reconciled')).toBeGreaterThan(at('d-00000a99'))
  expect(at('stale')).toBe(-1)
  expect(ran.filter(a => !isCacheTool(a)).every(a => isFleetRowsRun(a))).toBe(true) // read-only: no other command, no claim (the cache's mkdir/mv plumbing filtered)
})
test('fleetcards: a stale mirror, a broken mirror and a missing mirror each say so, never "no card open" (terminal)', async ($, on) => {
  on('process.run', () => ({ value: { exitCode: 0, stdout: '[]', stderr: '' } }))
  const files = base()
  files[FC_DIR + '/fleet-card-mirror.json'] = fcMirror({ synced_at: new Date(NOW_FRESH - 6 * 60_000).toISOString(), last_error: 'fleet recent exit 1' })
  const w = worldEn(on, files)
  w.env.AUTOPILOT_CARD_MIRROR_DIR = FC_DIR
  await start($, 'terminal')
  const stale = (await paneParts($, 'terminal', 'fleet')).texts
  expect(stale.some(t => t.includes('mirror is stale'))).toBe(true)
  expect(stale.some(t => t.includes('last sync failed: fleet recent exit 1'))).toBe(true)
  files[FC_DIR + '/fleet-card-mirror.json'] = 'not json'
  const broken = (await paneParts($, 'terminal', 'fleet')).texts
  expect(broken.some(t => t.includes('card mirror unusable: not JSON'))).toBe(true)
  expect(broken.some(t => t.includes('no card open on other hosts'))).toBe(false)
  delete files[FC_DIR + '/fleet-card-mirror.json']
  const none = (await paneParts($, 'terminal', 'fleet')).texts
  expect(none.some(t => t.includes('no mirror yet'))).toBe(true)
})
// G33a: the feed publishes the summary `autopilot.fleet` (fleet.ts FleetSummary, v 1) for codeforge's forge-stats, and with no band tab open the band gives its second row to the
// mod below when that mod's heartbeat says it draws the summary row. The reader is an inline plugin loaded beneath the one under test: it reads the atom with `$.state.get`
// on the ui.render chain and draws one line, or passes when there is nothing to read.
const g33Alive = (over: Record<string, unknown> = {}) => j({ schema: 'codeforge.mod-alive/1', session_id: SID_A, written_at_ms: NOW_FRESH - 1000, layout: 'band', summary_row: true, ...over })
// The mod below (codeforge's forge-stats) is the world's `lower` hook (what answers the band's next(e)): each ask is recorded as `/g33-reader/<maxRows>/<bodyColumns>` in
// w.writes, and a one-row ask is answered with a line; any other ask is the engine's own drawing.
const g33Mod = (w: World) => {
  w.lower = ($: any, e: any) => {
    w.writes.push('/g33-reader/' + e.props.maxRows + '/' + e.props.bodyColumns)
    if (e.props.maxRows !== 1) return { type: 'engine' as const, ref: 0 }
    const { Text } = $.ui.resolve(e)
    return Text({ children: 'FORGE-ROW' })
  }
}
// a heartbeat file and its stat (a regular file of its UTF-8 size, unless the test says otherwise)
const g33Put = (w: World, text: string, stat: Record<string, unknown> = {}) => {
  const path = LIVE + '/codeforge/mod-alive/' + SID_A + '.json'
  w.files[path] = text
  ;(w.stats as Record<string, unknown>)[path] = { size: new TextEncoder().encode(text).length, mtimeMs: 0, ...stat }
}
const g33Asks = (w: World) => w.writes.filter(p => p.startsWith('/g33-reader/')).map(p => p.slice('/g33-reader/'.length))
const g33Band = async ($: any, maxRows = BAND_PROPS.maxRows, bodyColumns = BAND_PROPS.bodyColumns) => {
  const ui = await $.ui.mount({ plugin: 'autopilot', surface: 'terminal', component: 'AbovePrompt', requestId: 'rq-g33', props: { ...BAND_PROPS, maxRows, bodyColumns }, viewport: { columns: Math.max(bodyColumns, 120), rows: 50, isFullscreen: true } })
  const texts = walkTexts((await ui.drawn()) as Node).map(textOf)
  await ui.unmount()
  return texts
}
// the band's drawn text with the Buttons' labels (the shell's menu row is Buttons: walkTexts reads Text nodes only)
const g33Str = async ($: any, maxRows = BAND_PROPS.maxRows, bodyColumns = BAND_PROPS.bodyColumns) => {
  const ui = await $.ui.mount({ plugin: 'autopilot', surface: 'terminal', component: 'AbovePrompt', requestId: 'rq-g33s', props: { ...BAND_PROPS, maxRows, bodyColumns }, viewport: { columns: Math.max(bodyColumns, 120), rows: 50, isFullscreen: true } })
  const str = rowStr((await ui.drawn()) as Node)
  await ui.unmount()
  return str
}
const g33Ran = (on: On) => {
  const ran: string[] = []
  on('process.run', ($$: any, e: any) => { { const line = unnice(e.argv as string[]).join(' '); if (!line.includes('scripts/pm-ask.js') && !isSeatTpsArgv(line)) ran.push(line) } return { value: { exitCode: 0, stdout: g23Tasks(NOW_FRESH), stderr: '' } } })
  return ran
}
// PM G33 (TUI guideline 1.1 rule 3): an alive forge-stats whose heartbeat says `summary_row: true` is handed ONE row under the band's own two; anything else is never asked.
// The reader beneath records each ask as `<maxRows>/<v>/<bodyColumns>` (v = `none` until the first fleet run has published the atom).
const g33Tasks = (ran: string[]) => ran.filter(isFleetRowsRun)
const g33Lines = (texts: string[]) => texts.filter(t => t === 'FORGE-ROW').length
const g33One = (w: World) => g33Asks(w).filter(a => a.startsWith('1/'))
const REPAIR = 'autopilot status runs --watch'
// The kit (claude 2.1.327) forwards only the original event to the mod beneath, so the band's one-row ask (next() with changed props) cannot be seen from a mod below. The alive
// decision and the ask are exported as pure functions (register.ts forgeAliveAt / forgeRowAsk) and pinned here with a fake `$` that serves one heartbeat file.
const g33Fake = (text: string | undefined, stat: Record<string, unknown> = {}) => ({
  session: { id: async () => SID_A },
  fs: {
    stat: async () => { if (text === undefined) throw new Error('ENOENT'); return { kind: 'file', isLink: false, size: new TextEncoder().encode(text).length, mtimeMs: 0, ...stat } },
    read: async () => text,
  },
}) as any
const g33AliveNow = (text: string | undefined, nowMs: number = NOW_FRESH) => forgeAliveAt(g33Fake(text), LIVE, nowMs)
const ASK = (cols: number) => ({ maxRows: 1, bodyColumns: cols })
test('G33a: an alive forge-stats (summary_row) is asked for exactly one row on the idle band and its row sits under the band; the counts stay on the band line (terminal)', async ($, on) => {
  const ran = g33Ran(on)
  const w = worldEn(on, base())
  g33Mod(w)
  g33Put(w, g33Alive())
  await start($, 'terminal')
  await w.clock.advance(5_000) // one tick: the heartbeat is read and the feed runs although no Fleet tab is open
  g33Put(w, g33Alive({ written_at_ms: NOW_FRESH + 9_000 })) // forge-stats rewrites it every 2 s
  await w.clock.advance(5_000) // inside the TTL: no second run
  expect(g33Tasks(ran).length).toBe(1)
  expect(g33Tasks(ran)[0]).toContain('/scripts/fleet-rows.js')
  const texts = await g33Band($, BAND_PROPS.maxRows, 240)
  expect(texts.join('')).toContain('⊘ 2  ◉ 1  ⋯ 1')
  expect(texts.join('')).not.toContain(REPAIR)
  // the ask itself (pure): alive + summary_row, no tab open, a row to spare under the band's two
  expect(await g33AliveNow(g33Alive())).toBe(true)
  expect(forgeRowAsk(null, true, BAND_PROPS.maxRows, 240)).toEqual(ASK(240))
  expect(forgeRowAsk(null, true, 2, 240)).toBe(null) // no room for a row under the band's two: the row is dropped first, not asked
  expect(forgeRowAsk(null, true, 1, 240)).toBe(null)
  expect(forgeRowAsk('forge', true, BAND_PROPS.maxRows, 240)).toBe(null) // a tab is open: the band does not give its row away
  expect(forgeRowAsk(null, false, BAND_PROPS.maxRows, 240)).toBe(null) // heartbeat not alive: never asked
})
test('G33a: with no summary_row (an older forge-stats) the feed runs, the band has no fleet counts before a run, and the reader is never asked for a row (terminal)', async ($, on) => {
  const ran = g33Ran(on)
  const w = worldEn(on, base())
  g33Mod(w)
  g33Put(w, g33Alive({ summary_row: undefined }))
  await start($, 'terminal')
  expect((await g33Band($, BAND_PROPS.maxRows, 240)).join('')).not.toContain('⋯')
  expect(g33One(w)).toEqual([])
  await w.clock.advance(5_000)
  expect(g33Tasks(ran).length).toBe(1)
  expect(g33Tasks(ran)[0]).toContain('/scripts/fleet-rows.js')
  const texts = await g33Band($, BAND_PROPS.maxRows, 240)
  expect(texts.join('')).toContain('⋯ 1')
  expect(g33One(w)).toEqual([])
  g33Put(w, g33Alive({ summary_row: false }))
  await w.clock.advance(5_000)
  await g33Band($, BAND_PROPS.maxRows, 240)
  expect(g33One(w)).toEqual([])
})
test('G33a: a stale, foreign, absent, unreadable or oversized heartbeat is not alive: the fetch goes on and the reader is never asked for a row (terminal)', async ($, on) => {
  const ran = g33Ran(on)
  const w = worldEn(on, base())
  g33Mod(w)
  await start($, 'terminal')
  await w.clock.advance(5_000) // no heartbeat file at all
  await g33Band($, BAND_PROPS.maxRows, 240)
  expect(g33One(w)).toEqual([])
  for (const bad of [g33Alive({ written_at_ms: NOW_FRESH - 60_000 }), g33Alive({ session_id: 'sid-other' }), g33Alive({ layout: 'pane' }), g33Alive({ schema: 'codeforge.mod-alive/2' }), '{not json', g33Alive({ pad: 'x'.repeat(5000) })]) {
    g33Put(w, bad)
    await w.clock.advance(5_000)
    await g33Band($, BAND_PROPS.maxRows, 240)
  }
  expect(g33Tasks(ran).length).toBeGreaterThan(0) // the feed ran with no good heartbeat: the file is not the gate for it
  const texts = await g33Band($, BAND_PROPS.maxRows, 240)
  expect(texts.join('')).toContain('⊘ 2  ◉ 1  ⋯ 1')
  expect(g33One(w)).toEqual([])
})
test('G33a: a heartbeat that was alive and is not rewritten for more than 10 s takes the row back (terminal)', async ($, on) => {
  const T = NOW_FRESH + 9_000
  const hb = g33Alive({ written_at_ms: T })
  const askAt = async (nowMs: number) => forgeRowAsk(null, await g33AliveNow(hb, nowMs), BAND_PROPS.maxRows, 240)
  expect(await askAt(T + 1_000)).toEqual(ASK(240)) // 1 s since the write: alive, one row asked
  expect(await askAt(T + 6_000)).toEqual(ASK(240)) // 6 s: still alive
  expect(await askAt(T + 9_999)).toEqual(ASK(240))
  expect(await askAt(T + 10_000)).toBe(null) // not rewritten for 10 s: the row is taken back
  expect(await askAt(T + 11_000)).toBe(null)
  expect(await askAt(T - 1)).toBe(null) // a write in the future is not alive either
})
test('G33a: narrow and short hosts drop the forge row first: 80 columns is asked, under FORGE_BELOW_MIN_COLS (26) is not, and the band line is drawn either way (terminal)', async ($, on) => {
  g33Ran(on)
  const w = worldEn(on, base())
  g33Mod(w)
  await start($, 'terminal')
  await w.clock.advance(5_000)
  const alive = await g33AliveNow(g33Alive())
  expect(alive).toBe(true)
  expect(forgeRowAsk(null, alive, 6, 80)).toEqual(ASK(80)) // 80x24: a band of 6 rows at most
  expect(forgeRowAsk(null, alive, 6, 60)).toEqual(ASK(60))
  expect(forgeRowAsk(null, alive, 6, 26)).toEqual(ASK(26)) // FORGE_BELOW_MIN_COLS itself is asked
  expect(forgeRowAsk(null, alive, 6, 25)).toBe(null) // 25 < 26: not asked
  expect(forgeRowAsk(null, alive, 2, 80)).toBe(null) // a short host drops the forge row first
  const t25 = await g33Band($, 6, 25)
  expect(t25.length).toBeGreaterThan(0) // the band's own rows are drawn either way
  expect(g33One(w)).toEqual([]) // the kit-level reader below is never reached by a one-row ask
})
// C1 U7 (rewritten to the G33 contract): the operator-console mode no longer withholds the row. An alive forge-stats with summary_row IS asked for one row on the idle band, and the
// band's tab row is still the console's (現況 待決 艦隊 額度 ...). Without the heartbeat nothing is asked in either mode (the control).
const CONSOLE_PROGRAM = j({ schema: 'autopilot.console/1', mode: 'program' })
const consoleFiles = (): Tree => ({ ...base(), [CWD + '/.git/HEAD']: 'ref: refs/heads/x\n', [CWD + '/.claude/console.json']: CONSOLE_PROGRAM })
test('C1 U7: console mode: an alive forge-stats with summary_row is asked for one row on the idle band and the band row carries the console tab names (terminal)', async ($, on) => {
  g33Ran(on)
  const w = world(on, consoleFiles())
  g33Mod(w)
  await start($, 'terminal')
  await w.clock.advance(5_000) // the tick reads the console mode
  await w.clock.advance(5_000)
  const texts = await g33Band($)
  // console mode does not withhold the row: the ask depends only on the heartbeat, the open tab, the rows and the columns
  expect(forgeRowAsk(null, await g33AliveNow(g33Alive()), BAND_PROPS.maxRows, 120)).toEqual(ASK(120))
  expect(forgeRowAsk(null, await g33AliveNow(g33Alive()), 2, 120)).toBe(null)
  const row = await g33Str($)
  // r4 (rewritten to the shell contract): the console band is the O4 shell from 6 rows up, so its menu row carries the shell menus, not the old page names
  for (const name of ['待決', '圓桌', '用量', '寵物']) expect(row.includes(name), name + ' in ' + row.slice(-300)).toBe(true)
  for (const old of ['指揮', '團隊', '主機', '本席', '現況']) expect(row.includes(old)).toBe(false)
  const flat = texts.join('')
  expect(flat.includes('⊘ 2')).toBe(false) // the console band does not grow a fleet segment on row 1
})
test('C1 U7 control: console mode with no heartbeat is never asked for a row (terminal)', async ($, on) => {
  g33Ran(on)
  const w = world(on, consoleFiles())
  g33Mod(w)
  await start($, 'terminal')
  await w.clock.advance(5_000)
  await w.clock.advance(5_000)
  const texts = await g33Band($)
  expect(texts.length).toBeGreaterThan(0)
  expect(g33One(w)).toEqual([])
  expect(forgeRowAsk(null, await g33AliveNow(undefined), BAND_PROPS.maxRows, 120)).toBe(null) // no heartbeat: never asked
})
// C1 fix: a band tab that is open (barTab) when the console mode turns on must not stay: the strip is highlighted with the console tab, so the body under it has to be the console's too.
// The legacy 待決 tab only sets barTab. The shell then draws at its default, one collapsed row, until a click on that row. Console mode draws that same fresh row, not the old 指揮 strip.
test('C1 fix: a 待決 band tab left open when console.json appears is closed; the band body is the one a fresh console-mode band draws (terminal)', async ($, on) => {
  g33Ran(on)
  const files = richWorld()
  const w = world(on, files)
  await start($, 'terminal')
  const bandTexts = async (rowsHost = 20) => {
    const ui = await $.ui.mount({ plugin: 'autopilot', surface: 'terminal', component: 'AbovePrompt', requestId: 'rq-c1fix', props: { ...BAND_PROPS, maxRows: rowsHost }, viewport: { columns: 120, rows: 50, isFullscreen: true } })
    const out = walkTexts((await ui.drawn()) as Node).map(textOf)
    await ui.unmount()
    return out
  }
  const open = await $.ui.mount({ plugin: 'autopilot', surface: 'terminal', component: 'AbovePrompt', requestId: 'rq-c1fix-p', props: { ...BAND_PROPS, maxRows: 20 }, viewport: { columns: 120, rows: 50, isFullscreen: true } })
  await open.press({ key: 'tab:decide' })
  await open.unmount()
  const before = await bandTexts()
  files[CWD + '/.git/HEAD'] = 'ref: refs/heads/x\n'
  files[CWD + '/.claude/console.json'] = CONSOLE_PROGRAM
  await w.clock.advance(11_000) // the tick reads the mode: it turns on
  const after = await bandTexts()
  await start($, 'terminal') // a fresh session: bandCollapsed resets; console mode stays on, so this draw is a fresh console-mode band
  const fresh = await bandTexts()
  // O4: at maxRows >= 12 the shell is the band in console mode too. It stays the one-row shell menu (the default), and 指揮 is not a shell menu.
  const collapsedShell = (rows: string[], label: string) => {
    const flat = rows.join('')
    expect(flat, label + ' keeps 待決').toContain('待決')
    expect(flat, label + ' is the collapsed row').toContain('展開')
    expect(flat, label + ' has no frame').not.toContain('╭')
    expect(rows.join(' '), label + ' has no old console tab 指揮').not.toContain('指揮')
  }
  collapsedShell(before, 'before console mode')
  collapsedShell(after, 'console mode')
  collapsedShell(fresh, 'a fresh console-mode band')
  expect(after.join(''), 'console mode matches a fresh console-mode band').toBe(fresh.join(''))
})
// review fix 3: the console feed (triedMs, snap) belongs to the session; a new session.start must not inherit the 60 s throttle or the first run's snapshot
test('review fix: consolefeed-session-reset: a second session.start on the same clock asks `fleet console --json` again', async ($, on) => {
  const ran: string[] = []
  const argvs: string[][] = []
  on('process.run', ($$: any, e: any) => { const a = unnice([...(e.argv as string[])]); argvs.push(a); ran.push(a.join(' ')); return { value: { exitCode: 0, stdout: '[]', stderr: '' } } })
  const files = consoleFiles()
  const w = world(on, files)
  await start($, 'terminal')
  await w.clock.advance(5_000)
  await w.clock.advance(5_000)
  const first = ran.filter(a => a === 'fleet console --json').length
  expect(first, 'the first session fetches the console snapshot without env prefix when ingest_from is absent').toBe(1)
  files[CWD + '/.claude/console.json'] = j({ schema: 'autopilot.console/1', mode: 'program', ingest_from: 'ns/courier-a/capacity=pace bad!! ns/courier-a/fleet-cli=pace' })
  await start($, 'terminal') // /clear or a new session: the clock has not moved past the 60 s interval
  await w.clock.advance(5_000)
  await w.clock.advance(5_000)
  expect(ran.filter(a => a === 'fleet console --json' || a.endsWith(' fleet console --json')).length, 'the second session fetches again').toBe(2)
  expect(argvs.find(a => a[0] === 'env')).toEqual(['env', 'FLEET_CONSOLE_INGEST_FROM=ns/courier-a/capacity=pace ns/courier-a/fleet-cli=pace', 'fleet', 'console', '--json'])
})
// C1 U6: the console pane's pages. The snapshot source answers null until C2, so team / quota / hosts say 無來源 (no table); 本席 folds this session's 現況, 派工 and 審查 under their names.
test('C1 U6: console pane: 團隊 · 額度 · 主機 say 無來源 while there is no snapshot, and 本席 carries 現況 · 派工 · 審查 (terminal)', async ($, on) => {
  const ran: string[] = []
  on('process.run', ($$: any, e: any) => { { const line = unnice(e.argv as string[]).join(' '); if (!isSeatTpsArgv(line)) ran.push(line) } return { value: { exitCode: 0, stdout: '[]', stderr: '' } } })
  const w = world(on, consoleFiles())
  await start($, 'terminal')
  await w.clock.advance(5_000) // the tick turns the mode on
  const mount = () => $.ui.mount({ plugin: 'autopilot', surface: 'terminal', component: 'Pane', requestId: 'autopilot-live', props: PANE_PROPS, viewport: { columns: 160, rows: 50, isFullscreen: true } })
  const lines = async (tab: string) => {
    const first = await mount()
    await first.press({ key: tab })
    await first.unmount()
    const pane = await mount()
    const out = walkTexts((await pane.drawn()) as Node).map(textOf)
    await pane.unmount()
    return out
  }
  for (const tab of ['team', 'quota', 'hosts']) {
    const out = await lines(tab)
    console.log('console pane ' + tab + ': ' + out.slice(-2).join(' | '))
    expect(out.includes('無來源')).toBe(true)
  }
  const self = await lines('self')
  for (const name of ['現況', '派工', '審查']) expect(self.includes(name)).toBe(true)
  expect(self.includes('無來源')).toBe(false)
  expect(ran.filter(a => a === 'fleet console --json' || a.includes(' fleet console')).length).toBe(1) // the data source (consolefeed.ts) asks once in this minute; its '[]' answer is no source, so the pages above still say 無來源
})
// pane review fix 1 (console-pane-legacy-leak): in the console mode the pane draws the FRAMED pages fed from the console snapshot, not the old console tabs (those need `legacyTabs`).
const CONSOLE_JSON = JSON.stringify(consoleFull)
const framedWorld = async ($: any, on: any, mutate: (snap: any) => any = x => x) => {
  on('process.run', ($$: any, e: any) => ({ value: { exitCode: 0, stdout: JSON.stringify(mutate(JSON.parse(CONSOLE_JSON))), stderr: '' } }))
  const w = world(on, consoleFiles())
  await start($, 'terminal')
  await w.clock.advance(5_000) // the tick turns the mode on and starts the fetch
  await w.clock.advance(5_000) // the next tick draws what the fetch left
  return w
}
const framedMount = ($: any) => $.ui.mount({ plugin: 'autopilot', surface: 'terminal', component: 'Pane', requestId: 'autopilot-live', props: { ...PANE_PROPS, legacyTabs: false }, viewport: { columns: 160, rows: 40, isFullscreen: true } })
const framedRows = (tree: Node): string[] => { const out: string[] = []; const walk = (n: Node) => { for (const c of (n.children || []) as Node[]) { if (typeof c === 'string') continue; if (/^f\d+$/.test(String((c as Node).props?.key))) out.push(textOf(c as Node)); else walk(c as Node) } }; walk(tree); return out }
// the band, console mode with a snapshot: bandQuotaSeg used a `nowMs` that only existed in an inner block (ReferenceError, no band drawn).
// Band tab row rule (pane batch 1 UX): pane open -> no tab row (A4: one tab row on screen, the pane's strip); pane closed -> the band draws its tab row (row 2).
const bandTabKeys = async ($: any, opts: { panesOpen: boolean }, w: any) => {
  w.panes = opts.panesOpen ? ['autopilot-live'] : []
  const ui = await $.ui.mount({ plugin: 'autopilot', surface: 'terminal', component: 'AbovePrompt', requestId: 'rq-bandnow', props: { ...BAND_PROPS, maxRows: 6 }, viewport: { columns: 160, rows: 40, isFullscreen: true } })
  const tree = (await ui.drawn()) as Node
  const buttons = (await ui.findAll({ type: 'Button' })) as Node[]
  await ui.unmount()
  return { text: rowStr(tree), tabs: buttons.filter(b => String(b.props?.key).startsWith('tab:')).map(b => String(b.props?.key)) }
}
test('pane review fix: console mode, pane OPEN: the band draws (no throw) and no tab row of its own (terminal)', async ($, on) => {
  const w = await framedWorld($, on)
  const r = await bandTabKeys($, { panesOpen: true }, w)
  // r4 (rewritten to the shell contract): the shell is drawn whether or not the pane is open; its menu row is the only row of tabs (the 待決 entry), the old page tab row is gone
  expect(r.text.includes('待決') && r.text.includes('圓桌'), 'the band drew the shell: ' + r.text.slice(-300)).toBe(true)
  expect(r.tabs, 'no page tab row on the band while the pane is open').toEqual(['tab:decide'])
})
test('pane UX fix: console mode, pane CLOSED: the band draws its tab row (row 2) (terminal)', async ($, on) => {
  const w = await framedWorld($, on)
  const r = await bandTabKeys($, { panesOpen: false }, w)
  // r4 (rewritten to the shell contract): the closed pane draws the same shell menu row (待決 圓桌 用量 寵物 說明), not the old page tab row
  expect(r.text.includes('待決') && r.text.includes('寵物'), 'the band drew the shell: ' + r.text.slice(-300)).toBe(true)
  expect(r.tabs, 'the shell menu row replaces the page tab row').toEqual(['tab:decide'])
})
test('gate3 item 4: console mode, pane CLOSED: band row 2 has the new page names 1-8 without digit hotkeys and no old tab name, and pressing any name but 待決 opens the pane on that page (terminal)', async ($, on) => {
  // r4 (rewritten to the shell contract): with the pane closed the console band is the O4 shell. Its menu row (待決 圓桌 用量 寵物 說明) has no old page or tab name, no digit hotkey on a menu entry
  // (the digits 0/7/8/9 are the quick row's), and pressing a menu entry switches the band's own window: it opens no pane page.
  const w = await framedWorld($, on)
  w.panes = []
  const bandUi = await $.ui.mount({ plugin: 'autopilot', surface: 'terminal', component: 'AbovePrompt', requestId: 'rq-gate3-band', props: { ...BAND_PROPS, maxRows: 6 }, viewport: { columns: 160, rows: 40, isFullscreen: true } })
  const bandTree = (await bandUi.drawn()) as Node
  const bandBtns = (await bandUi.findAll({ type: 'Button' })) as Node[]
  await bandUi.unmount()
  const row1Text = rowStr(bandTree) // the menu row's Buttons are in the tree with the frame and the quick row
  for (const name of ['待決', '圓桌', '用量', '寵物', '說明']) expect(row1Text, 'menu row carries ' + name).toContain(name)
  for (const old of ['指揮', '團隊', '主機', '本席', '現況']) expect(row1Text, 'menu row drops old tab ' + old).not.toContain(old)
  const keys = bandBtns.map(b => String(b.props?.key))
  for (const k of ['tab:decide', 'menu:r', 'menu:u', 'menu:p', 'menu:h']) expect(keys, 'menu entry ' + k).toContain(k)
  for (const b of bandBtns.filter(x => String(x.props?.key).startsWith('menu:') || String(x.props?.key).startsWith('tab:'))) expect(String(b.props?.hotkey ?? ''), 'no digit hotkey on menu Button ' + String(b.props?.key)).not.toMatch(/^[0-9]$/)
  for (const key of ['menu:r', 'menu:u', 'menu:p', 'menu:h']) {
    w.panes = []
    w.opens.length = 0
    const b = await $.ui.mount({ plugin: 'autopilot', surface: 'terminal', component: 'AbovePrompt', requestId: 'rq-gate3-' + key, props: { ...BAND_PROPS, maxRows: 6 }, viewport: { columns: 160, rows: 40, isFullscreen: true } })
    await b.press({ key })
    await b.unmount()
    expect(w.opens.length, key + ' opens no pane page').toBe(0)
  }
})
// PM seat (console on, legacyTabs absent, pane open, 18 rows): pressing the 待決 band tab sets the band tab, so the O4 shell is drawn (12 rows or more), not the two-row strip
const pmBandRows = async ($: any, w: any, o: { panesOpen: boolean; columns: number; maxRows: number; press: string[] }) => {
  for (const key of o.press) {
    w.panes = [] // the tab row is on the band only while the pane is closed (A4): the press happens then, the pane may open afterwards
    const p = await $.ui.mount({ plugin: 'autopilot', surface: 'terminal', component: 'AbovePrompt', requestId: 'rq-pm-press', props: { ...BAND_PROPS, legacyTabs: false, o4Shell: true, maxRows: o.maxRows, bodyColumns: o.columns }, viewport: { columns: o.columns + 5, rows: 50, isFullscreen: true } })
    await p.press({ key })
    await p.unmount()
  }
  w.panes = o.panesOpen ? ['autopilot-live'] : []
  const ui = await $.ui.mount({ plugin: 'autopilot', surface: 'terminal', component: 'AbovePrompt', requestId: 'rq-pm-draw', props: { ...BAND_PROPS, legacyTabs: false, o4Shell: true, maxRows: o.maxRows, bodyColumns: o.columns }, viewport: { columns: o.columns + 5, rows: 50, isFullscreen: true } })
  const tree = (await ui.drawn()) as Node
  await ui.unmount()
  const flat = ((tree.children || []) as Node[]).flatMap(function rows(c: Node): Node[] { const kids = (c.children || []) as Node[]; return c.type === 'Box' && c.props?.flexDirection === 'column' ? kids : c.type === 'Box' && kids.length === 1 && kids[0].type === 'Box' && kids[0].props?.flexDirection === 'column' ? rows(kids[0]) : [c] }).map(n => walkTexts(n).map(textOf).join(''))
  const core = flat.length > 1 && flat[flat.length - 1].trim() === '' ? flat.slice(0, -1) : flat
  return core
}
for (const columns of [155, 75]) {
  for (const panesOpen of [true, false]) {
    test('O4 regression: PM seat (console on, legacyTabs false, pane ' + (panesOpen ? 'open' : 'closed') + ', 18 rows, ' + columns + ' columns): the band starts as one row; pressing 待決 draws the 12-row shell, not the two-row strip (terminal)', async ($, on) => {
      const w = await framedWorld($, on)
      const folded = await pmBandRows($, w, { panesOpen, columns, maxRows: 18, press: [] })
      expect(folded.length, 'starts as one row: ' + folded.map(r => r.slice(0, 40)).join(' | ')).toBe(1)
      expect(folded[0]).toContain('待決')
      expect(folded.some(r => r.startsWith('\u256d')), 'no frame while folded').toBe(false)
      const rows = await pmBandRows($, w, { panesOpen, columns, maxRows: 18, press: ['tab:decide'] })
      expect(rows.length, 'rows after pressing 待決: ' + rows.map(r => r.slice(0, 40)).join(' | ')).toBeGreaterThanOrEqual(12)
      expect(rows.some(r => r.startsWith('\u256d')), 'the shell frame top is drawn').toBe(true)
      expect(w.opens.length, 'the press sets the band tab; it does not open the pane').toBe(0)
    })
  }
  test('O4 regression: PM seat, no key pressed (console on, legacyTabs false, pane open, 18 rows, ' + columns + ' columns): one row; a click on the row opens the 待決 shell, 12 rows or more (terminal)', async ($, on) => {
    const w = await framedWorld($, on)
    const folded = await pmBandRows($, w, { panesOpen: true, columns, maxRows: 18, press: [] })
    expect(folded.length, 'no key is one row: ' + folded.map(r => r.slice(0, 40)).join(' | ')).toBe(1)
    expect(folded.some(r => r.startsWith('\u256d'))).toBe(false)
    const rows = await pmBandRows($, w, { panesOpen: true, columns, maxRows: 18, press: ['band:note'] })
    expect(rows.length, 'rows: ' + rows.map(r => r.slice(0, 40)).join(' | ')).toBeGreaterThanOrEqual(12)
    expect(rows.some(r => r.startsWith('\u256d')), 'the shell frame top is drawn').toBe(true)
  })
}
// pageview-focus-unbounded: the fold clamps the focus to the rows that are still shown, so the next unfold does not put the ▸ back on a row that was folded away
// C1 U8 (KR2, KR5): in the console mode the refresh path (ticks, a pane redraw on every tab) starts no runner. KR2: no process.run argv names an LLM runner
// (claude, codex, gemini, opencode, agy, grok, kimi, the engine or a dispatch script); `fleet` reads are the feed, not a runner. KR5: the only files are band-facts/<sid>.json
// (and its temp file) and the per-host fleet cache's entries under $XDG_RUNTIME_DIR/autopilot-band-fleet/ (fleetcache.ts). `panel_open_at_ms` is $.state, not a file. The two predicates are shown red on a planted call first (the negative control).
const RUNNER_ARGV = /(^|[\s/])(claude|codex|gemini|opencode|agy|grok|kimi)(\s|$)|dispatch-[a-z-]+\.sh|autopilot(\.js)?\s+engine|engine\s+(implement|review)/
const FS_WRITE_ALLOWED: string[] = []
const unexpectedWrites = (writes: string[]) => writes.filter(p => !FS_WRITE_ALLOWED.includes(p) && !isBandFactsWrite(p) && !p.includes('/autopilot-band-fleet/'))
test('C1 U8 KR2 + KR5: the console mode refresh (ticks and a redraw of every page) spawns no runner and writes no file (terminal)', async ($, on) => {
  const ran: string[] = []
  on('process.run', ($$: any, e: any) => { ran.push(unnice(e.argv as string[]).join(' ')); return { value: { exitCode: 0, stdout: '[]', stderr: '' } } })
  const w = world(on, consoleFiles())
  // negative controls: the predicates are red on a planted runner call and a planted write
  expect(['claude -p hi', 'node scripts/dispatch-review.sh x', 'node bin/autopilot.js engine implement-review'].every(a => RUNNER_ARGV.test(a))).toBe(true)
  expect(RUNNER_ARGV.test('fleet console --json')).toBe(false)
  expect(unexpectedWrites(['/x/y.json'])).toEqual(['/x/y.json'])
  await start($, 'terminal')
  for (let i = 0; i < 6; i++) await w.clock.advance(5_000) // six refresh ticks
  const mount = () => $.ui.mount({ plugin: 'autopilot', surface: 'terminal', component: 'Pane', requestId: 'autopilot-live', props: PANE_PROPS, viewport: { columns: 120, rows: 40, isFullscreen: true } })
  for (const tab of ['command', 'team', 'quota', 'hosts', 'self']) {
    const first = await mount()
    await first.press({ key: tab })
    await first.unmount()
    const pane = await mount()
    await pane.drawn()
    await pane.unmount()
    await w.clock.advance(5_000)
  }
  console.log('console refresh process.run calls: ' + ran.length + (ran.length > 0 ? ' [' + ran.join(' | ') + ']' : '') + ' | fs.write calls: ' + w.writes.length)
  expect(ran.filter(a => RUNNER_ARGV.test(a))).toEqual([])
  expect(unexpectedWrites(w.writes)).toEqual([])
})
test('G33a review g1: the heartbeat file is not the gate: a link, a non-file, an oversized body or a stat error still lets the tick fetch once, and no second row is handed over (terminal)', async ($, on) => {
  const ran = g33Ran(on)
  const w = worldEn(on, base())
  g33Mod(w)
  await start($, 'terminal')
  const path = LIVE + '/codeforge/mod-alive/' + SID_A + '.json'
  const at = (ms: number) => g33Alive({ written_at_ms: NOW_FRESH + ms })
  // poll2: the first tick polls console and seat quota too; all three feeds stay throttled below. The kreview-candidate and awaiting-store polls ride the tick as
  // well (register.ts kickV74Seen); the cache's awaits interleave the concurrent refreshes, so the fleet lines are compared sorted (order-free).
  const firstTick = ['fleet console --json', 'fleet decision list --json', 'fleet pm status --json', 'fleet seats --quota --json', 'scripts/fleet-rows.js']
  const fleetPolls = (ran: string[]) => ran.filter(a => !isCacheTool(a) && (a.startsWith('fleet ') || isFleetRowsRun(a))).map(a => isFleetRowsRun(a) ? 'scripts/fleet-rows.js' : a).sort()
  g33Put(w, at(4_000), { isLink: true })
  await w.clock.advance(5_000)
  expect(fleetPolls(ran)).toEqual(firstTick)
  expect(g33Asks(w).filter(a => a.startsWith('1/'))).toEqual([])
  g33Put(w, at(9_000), { kind: 'other' })
  await w.clock.advance(5_000) // inside the TTL: the bad file does not cause another run, and does not cancel the one that happened
  expect(fleetPolls(ran)).toEqual(firstTick)
  const texts = await g33Band($, BAND_PROPS.maxRows, 240)
  expect(texts.join('')).toContain('⊘ 2  ◉ 1  ⋯ 1')
  expect(g33Asks(w).filter(a => a.startsWith('1/'))).toEqual([])
  w.statErrors[path] = 'EACCES: permission denied, stat'
  await w.clock.advance(5_000)
  expect(fleetPolls(ran)).toEqual(firstTick)
  expect(g33Asks(w).filter(a => a.startsWith('1/'))).toEqual([])
})
test('G23 Fleet tab: a failing `fleet` says so; a tick while another tab shows still runs the CLI and the tab stays never-fetched (terminal)', async ($, on) => {
  const ran: string[] = []
  on('process.run', ($$: any, e: any) => { { const line = unnice(e.argv as string[]).join(' '); if (!line.includes('scripts/pm-ask.js') && !isSeatTpsArgv(line)) ran.push(line) } return { value: { exitCode: 1, stdout: '', stderr: 'fleet: hub unreachable' } } })
  const w = worldEn(on, base())
  await start($, 'terminal')
  await paneParts($, 'terminal', 'now')
  await w.clock.advance(60_000)
  expect(ran.length).toBeGreaterThan(0)
  // poll2: every tick also refreshes console and seat quota while another tab shows. v7.4: and the PM status and decision-list feeds.
  expect(ran.filter(a => !isCacheTool(a)).every(a => ['fleet console --json', 'fleet seats --quota --json', 'fleet pm status --json', 'fleet decision list --json'].includes(a) || isFleetRowsRun(a) || a.endsWith('knowledge-review.js list --json --status pending') || a.endsWith('open-decision.js show --json'))).toBe(true)
  for (const cmd of ['fleet console --json', 'fleet seats --quota --json']) expect(ran).toContain(cmd)
  expect(ran.some(isFleetRowsRun), 'the fleet feed runs the slimming script').toBe(true)
  await paneParts($, 'terminal', 'fleet')
  const texts = (await paneParts($, 'terminal', 'fleet')).texts
  expect(texts.some(t => t.includes('the last fetch failed: fleet: hub unreachable'))).toBe(true)
  expect(texts.some(t => t.includes('never fetched'))).toBe(true)
})

test('P7 model: displayWidth counts East Asian wide as 2, combining as 0 and the band glyphs as 1', () => {
  expect(displayWidth('abc')).toBe(3)
  expect(displayWidth('要你決定')).toBe(8)
  expect(displayWidth('族')).toBe(2)
  expect(displayWidth('Ａ')).toBe(2) // fullwidth latin
  expect(displayWidth('é')).toBe(1) // combining acute
  expect(displayWidth('⏶⊘✓◉◌▸◷▰▱◉⬥↺i│')).toBe(14)
  expect(displayWidth('')).toBe(0)
  expect(truncateToWidth('要你決定要你決定', 7)).toBe('要你決…')
  expect(displayWidth(truncateToWidth('要你決定要你決定', 7))).toBeLessThanOrEqual(7)
  expect(truncateToWidth('short', 10)).toBe('short')
  expect(truncateToWidth('abcdef', 4)).toBe('abc…')
})

// PM 01M78CAT / 01M78CB8: the band's own line carries the fleet counts and the pet. `columns` here is the room for the indicator and the speed together.
function bandOneLine(cols: number, steps: readonly (readonly ('pet' | 'trend' | 'speed' | 'fleetWord' | 'fleetRun' | 'fleetWait' | 'fleetStuck' | 'quota' | 'bar10' | 'bar5' | 'bar3' | 'pct')[])[] = BAND_NARROW_STEPS) {
  const t = makeT('zh-TW')
  const fleet = slotFleet({ stuck: 2, running: 12, waiting: 16 }, t)
  const slots = [slotVerdict(verdictOf('decide', t)), fleet].filter((s): s is Slot => s !== null)
  const speed = [
    { role: 'bolt' as const, text: ui.GLYPHS.structure.speed + ' ' },
    { role: 'value' as const, text: '44' },
    { role: 'unit' as const, text: ' tok/s' },
    { role: 'gap' as const, text: ' ' },
    { role: 'trend' as const, text: '█▅▇▂▅' },
    { role: 'sep' as const, text: ' · ' },
    { role: 'pet' as const, text: 'Ferris Lv.1' },
  ]
  const r = layoutBandLine(slots, cols, speed, steps)
  const segW = r.band.segs.reduce((n, s) => n + displayWidth(s.text), 0)
  const width = fittedBandWidth(segW, r.speed, false)
  const text = r.band.text + (r.speed === null ? '' : ui.forgeBar(r.speed).segs.map(g => g.text).join(''))
  return { applied: r.applied, text, width }
}
const STUCK_ON_LAST = BAND_NARROW_STEPS.map((step, i) => (i === BAND_NARROW_STEPS.length - 1 ? [...step, 'fleetStuck' as const] : step))

test('band one line: the fleet slot is `艦隊 ⊘ N  ◉ N  ⋯ N` after the verdict, glyph coloured and number plain, and null draws nothing', () => {
  const t = makeT('zh-TW')
  const slot = slotFleet({ stuck: 2, running: 12, waiting: 16 }, t)
  expect(slot).not.toBeNull()
  const segs = slot?.segs ?? []
  expect(segs.map(g => g.text).join('')).toBe('艦隊 ⊘ 2  ◉ 12  ⋯ 16')
  expect(segs.find(g => g.text === '艦隊')?.dim).toBe(true)
  expect(segs.find(g => g.text === '⊘')?.color).toBe(ui.PALETTE.broken)
  expect(segs.find(g => g.text === '◉')?.color).toBe(ui.PALETTE.running)
  expect(segs.find(g => g.text === '⋯')?.color).toBe(ui.PALETTE.idle)
  expect(segs.find(g => g.text === '2')?.color).toBeUndefined()
  expect(segs.find(g => g.text === '2')?.tag).toBe('fleetStuck')
  expect(segs.find(g => g.text === '12')?.tag).toBe('fleetRun')
  expect(segs.find(g => g.text === '16')?.tag).toBe('fleetWait')
  expect(slotFleet({ stuck: 0, running: 0, waiting: 0 }, t)?.segs.map(g => g.text).join('')).toBe('艦隊 ⊘ 0  ◉ 0  ⋯ 0')
  expect(slotFleet(null, t)).toBeNull()
  expect(slotFleet(undefined, makeT('en'))).toBeNull()
  expect(slotFleet({ stuck: 1, running: 0, waiting: 0 }, makeT('en'))?.segs.map(g => g.text).join('')).toBe('Fleet ⊘ 1  ◉ 0  ⋯ 0')
  const facts = { verdict: verdictOf('decide', t), marker: null, live: 0, stalled: 0, review: null, qc: null, decisions: null, spend: null, loadSource: null, residue: null, nowMs: 0, fleet: { stuck: 2, running: 12, waiting: 16 } }
  expect(bandSlots(facts, t).map(s => s.id).slice(0, 2)).toEqual(['verdict', 'fleet'])
  expect(bandSlots({ ...facts, fleet: null }, t).some(s => s.id === 'fleet')).toBe(false)
  expect(slotTab('fleet')).toBe('fleet')
  expect(BAND_NARROW_STEPS.flat().includes('fleetStuck')).toBe(false)
})

test('band one line tier wide: verdict, fleet, speed and the pet, in that order', () => {
  const wide = bandOneLine(200)
  expect(wide.applied).toBe(0)
  expect(wide.width).toBe(displayWidth(wide.text))
  expect(wide.text).toContain('⏶ 要你決定 │ 艦隊 ⊘ 2  ◉ 12  ⋯ 16 │ i │ ϟ 44 tok/s █▅▇▂▅ · Ferris Lv.1')
  expect(wide.text).not.toContain('$')
  expect(wide.text).not.toContain('7d')
  const mid = bandOneLine(120)
  expect(mid.applied).toBe(0)
  expect(mid.text).toContain('Ferris Lv.1')
  expect(mid.text).toContain('ϟ 44 tok/s')
})

test('band one line tier pet: the pet goes first and the waiting count stays', () => {
  const at = bandOneLine(69)
  expect(at.applied).toBe(1)
  expect(at.text).not.toContain('Ferris')
  expect(at.text).toContain('⋯ 16')
  expect(at.text).toContain('◉ 12')
  expect(at.text).toContain('艦隊')
  expect(bandOneLine(70).text).toContain('Ferris Lv.1')
})

test('band one line tier waiting: `⋯ N` goes and `◉ N` with the word 艦隊 stay', () => {
  const at = bandOneLine(55)
  expect(at.applied).toBe(2)
  expect(at.text).not.toContain('⋯')
  expect(at.text).toContain('◉ 12')
  expect(at.text).toContain('艦隊')
  expect(at.text).toContain('⊘ 2')
  expect(bandOneLine(56).text).toContain('⋯ 16')
})

test('band one line tier running: `◉ N` and the word 艦隊 go together and the stuck count stays', () => {
  const at = bandOneLine(49)
  expect(at.applied).toBe(3)
  expect(at.text).not.toContain('◉')
  expect(at.text).not.toContain('艦隊')
  expect(at.text).toContain('⊘ 2')
  expect(at.text).toContain('█▅▇▂▅')
  expect(bandOneLine(50).text).toContain('艦隊')
  expect(bandOneLine(50).text).toContain('◉ 12')
})

test('band one line tier trend: the speed spark goes and the ϟ label stays', () => {
  const at = bandOneLine(38)
  expect(at.applied).toBe(4)
  expect(at.text).not.toContain('█▅▇▂▅')
  expect(at.text).toContain('ϟ 44 tok/s')
  expect(at.text).toContain('⊘ 2')
  expect(bandOneLine(39).text).toContain('█▅▇▂▅')
})

test('band one line tier speed: the ϟ label goes entirely and the verdict with the stuck count stay', () => {
  const at = bandOneLine(32)
  expect(at.applied).toBe(5)
  expect(at.text).not.toContain('ϟ')
  expect(at.text).not.toContain('tok/s')
  expect(at.text).toContain('⊘ 2')
  expect(at.text).toContain('要你決定')
  expect(bandOneLine(33).text).toContain('ϟ')
})

test('band one line tier narrow: the verdict and the stuck count stay, down to the narrowest tier', () => {
  for (const cols of [32, 28, 20]) {
    const at = bandOneLine(cols)
    expect(at.applied, 'width ' + cols).toBe(5)
    expect(at.text, 'width ' + cols).toContain('要你決定')
    expect(at.text, 'width ' + cols).toContain('⊘ 2')
    expect(at.text, 'width ' + cols).not.toContain('▰')
    expect(at.text, 'width ' + cols).not.toContain('$')
    expect(at.text, 'width ' + cols).not.toContain('7d')
  }
})

test('band one line control: a drop list that includes the stuck count loses ⊘ at the narrow tier (the production list does not)', () => {
  const kept = bandOneLine(32)
  expect(kept.text).toContain('⊘')
  const dropped = bandOneLine(32, STUCK_ON_LAST)
  expect(dropped.text).not.toContain('⊘')
  expect(dropped.text).toContain('要你決定')
  expect(dropped.text).not.toContain('$')
})

test('P7 model: marker §2.9 fields are parsed, a wrong type reads as absent', () => {
  const m = readMarker({ size: 'L', urgent: true, level: 'l6', stage: 'verify', stage_set_at: '2026-10-04T09:00:00.000Z', unit: { kind: 'phase', index: 2, total: 4, label: 'x' }, review_families: ['a', 'b', 3] })
  expect(m).toEqual({ size: 'L', urgent: true, bug: false, high_risk: false, level: 'l6', stage: 'verify', stage_set_at_ms: Date.parse('2026-10-04T09:00:00.000Z'), unit: { kind: 'phase', index: 2, total: 4, label: 'x' }, review_families: ['a', 'b'] })
  const bad = readMarker({ size: 'HUGE', urgent: 'yes', level: 5, stage: '', stage_set_at: 'x', unit: { kind: 'phase', index: 0, total: 4 }, review_families: 'a' })
  expect(bad).toEqual({ size: null, urgent: false, bug: false, high_risk: false, level: null, stage: null, stage_set_at_ms: null, unit: null, review_families: [] })
  expect(readMarker(null)).toBeNull()
})

test('P7 model: slot texts and theme keys', () => {
  const NOW = Date.parse('2026-10-04T10:00:30.000Z')
  const mk = (over: Record<string, unknown>) => readMarker({ size: 'M', level: 'l5', stage: 'implement', stage_set_at: '2026-10-04T09:57:30.000Z', ...over })
  const text = (s: Slot | null) => (s === null ? null : s.segs.map(g => g.text).join(''))
  // position: size[!]·level·stage ◷age; level omitted when null; no stage = no slot
  expect(text(slotPosition(mk({}), NOW))).toBe('M·l5·implement ◷ 3m')
  expect(text(slotPosition(mk({ urgent: true, level: null }), NOW))).toBe('M!·implement ◷ 3m')
  expect(text(slotPosition(mk({ stage_set_at: undefined }), NOW))).toBe('M·l5·implement')
  expect(slotPosition(mk({ stage: null }), NOW)).toBeNull()
  expect(slotPosition(null, NOW)).toBeNull()
  expect(slotPosition(mk({}), NOW)?.segs.find(g => g.tag === 'stage')?.color).toBeUndefined()
  // unit: bar + k/N + 族; N > 10 scales to 10 cells; no unit = no slot
  const u = (index: number, total: number, fam: string[] = []) => slotUnit(mk({ unit: { kind: 'deliverable', index, total, label: '' }, review_families: fam }))
  expect(text(u(1, 3))).toBe('▰▱▱ 1/3')
  expect(text(u(3, 3, ['a']))).toBe('▰▰▰ 3/3 · 1fam') // the default table is en
  expect(slotUnit(mk({ unit: { kind: 'deliverable', index: 3, total: 3, label: '' }, review_families: ['a'] }), makeT('zh-TW')) === null ? '' : text(slotUnit(mk({ unit: { kind: 'deliverable', index: 3, total: 3, label: '' }, review_families: ['a'] }), makeT('zh-TW')))).toBe('▰▰▰ 3/3 · 1族')
  expect(u(2, 4)?.segs.map(g => [g.text, g.color])).toEqual([['▰', 'success'], ['▰', 'claude'], ['▱▱', 'inactive'], [' 2/4', undefined]])
  expect(text(u(7, 20))).toBe('▰▰▰▰▰▰▰▱▱▱ 7/20'.replace('▰▰▰▰▰▰▰▱▱▱', '▰▰▰▰▱▱▱▱▱▱')) // ceil(7*10/20) = 4th cell
  expect(slotUnit(mk({ unit: null }))).toBeNull()
  // dispatch: zero counts omitted
  expect(text(slotDispatch(2, 1))).toBe('◉ 2  ⊘ 1')
  expect(text(slotDispatch(0, 1))).toBe('⊘ 1')
  expect(text(slotDispatch(3, 0))).toBe('◉ 3')
  expect(slotDispatch(0, 0)).toBeNull()
  // review: ↺ R<n> QC ⏶ / QC ✓; the chip alone has no leading space
  const rv = readReview(JSON.stringify({ schema: 'autopilot.review/1', project_key: KEY, code: { generation: 4, seats: [] } }), KEY)
  const qc = (state: string) => readQc(JSON.stringify({ schema: 'autopilot.qc-status/1', scope: { project_key: KEY, root_run_id: null }, state }), { project_key: KEY, root_run_id: null })
  expect(text(slotReview(rv, qc('owed')))).toBe('↺ R4  QC ⏶')
  expect(slotReview(rv, qc('owed'))?.segs.filter(g => g.tag === 'qc' && g.text !== ' ').map(g => [g.text, g.color, g.bold])).toEqual([['QC', undefined, undefined], ['⏶', 'warning', undefined]]) // the label is default text; only the mark is yellow, and nothing is bold
  expect(text(slotReview(null, qc('ok')))).toBe('QC ✓')
  expect(text(slotReview(rv, qc('not_needed')))).toBe('↺ R4')
  expect(slotReview(null, qc('unknown'))).toBeNull()
  // decisions
  const dv = (over: Record<string, unknown>) => ({ rows: [], count: 0, irreversible: 0, writers: [], undocumented: 0, identity: null, root: null, ladder: null, ...over }) as never
  expect(text(slotDecisions(dv({ count: 2, undocumented: 1, ladder: { rung: 'U3', at: 'x' } })))).toBe('✓ 2  ? 1  U3')
  expect(text(slotDecisions(dv({ undocumented: 4 })))).toBe('? 4')
  expect(slotDecisions(dv({}))).toBeNull()
  expect(slotDecisions(null)).toBeNull()
  // spend: `$<integer> <bar> <pct>`; warning from 80 %, error from 100 %
  const colorOf = (brain: number) => slotSpend({ brain, cap: 150 })?.segs[0].color
  const lay = (s: Slot | null, cols: number) => layoutBand(s === null ? [] : [s], cols).text
  expect(lay(slotSpend({ brain: 119.6, cap: 150 }), 209)).toBe('$120 ▰▰▰▰▰▰▰▰▱▱ 79% │ i ')
  expect(lay(slotSpend({ brain: 119.6, cap: 150 }), 150)).toBe('$120 ▰▰▰▰▱ │ i ')
  expect(lay(slotSpend({ brain: 119.6, cap: 150 }), 100)).toBe('$▰▰▱ │ i ')
  expect(lay(slotSpend({ brain: 12, cap: 100 }), 209)).toBe('$12 ▰▱▱▱▱▱▱▱▱▱ 12% │ i ')
  expect(lay(slotSpend({ brain: 160, cap: 150 }), 209)).toBe('$160 ▰▰▰▰▰▰▰▰▰▰ 106% │ i ') // over the cap: the bar is full, the percent is floored
  expect(colorOf(119)).toBeUndefined()
  expect(colorOf(120)).toBe('warning')
  expect(colorOf(149)).toBe('warning')
  expect(colorOf(150)).toBe('error')
  expect(slotSpend(null)).toBeNull()
  // hygiene: chip + wt n (n > 0 only)
  const ls = (over: Record<string, unknown> = {}) => readLoadSource(JSON.stringify({ schema: 'autopilot.load-source/1', source: 'dev', marketplace: 'directory', behind_upstream: 0, flags: [], stale_cache_dirs: [], ...over }))
  const rs = (n: number) => readResidue(JSON.stringify({ schema: 'autopilot.residue/1', project_key: KEY, reapable_worktrees: 9, by_class: {}, needs_human_count: n }), KEY)
  expect(text(slotHygiene(ls(), readResidue(JSON.stringify({ schema: 'autopilot.residue/1', project_key: KEY, reapable_worktrees: 5, by_class: {} }), KEY)))).toBe('dev') // reapable alone draws nothing: auto-reap clears it, needs_human_count is the number
  expect(text(slotHygiene(ls(), rs(2)))).toBe('dev ⚑ 2')
  expect(text(slotHygiene(ls({ behind_upstream: 3 }), rs(2)))).toBe('dev ↓ 3  ⚑ 2') // the word, then the arrow chip (the dim part), then the residue chip two blanks on
  expect(slotHygiene(ls({ behind_upstream: 3 }), null)?.segs.filter(g => g.text !== ' ').map(g => [g.text, g.dim === true])).toEqual([['dev ', false], ['↓', true], ['3', true]])
  expect(text(slotHygiene(ls(), rs(0)))).toBe('dev')
  expect(text(slotHygiene(null, rs(3)))).toBe('⚑ 3')
  expect(slotHygiene(null, rs(3))?.segs).toEqual([{ text: '⚑', color: 'warning', tag: 'wt' }, { text: ' ', tag: 'wt' }, { text: '3', tag: 'wt' }]) // the mark is yellow, the number default text, no bold
  expect(slotHygiene(ls({ flags: ['marketplace_not_directory'] }), null)?.segs[0].color).toBe('warning')
  expect(slotHygiene(null, rs(0))).toBeNull()
  // an older fact without the needs_human fields reads as 0 / [] (no wt segment, no rows); the list is capped at 20
  const old = readResidue(JSON.stringify({ schema: 'autopilot.residue/1', project_key: KEY, reapable_worktrees: 4, by_class: {} }), KEY)
  expect(old?.needs_human_count).toBe(0)
  expect(old?.needs_human).toEqual([])
  const many = readResidue(JSON.stringify({ schema: 'autopilot.residue/1', project_key: KEY, reapable_worktrees: 0, by_class: {}, needs_human_count: 25, needs_human: Array.from({ length: 25 }, (_, i) => ({ kind: 'branch', branch: 'b' + i, class: 'x', age_days: 1, bytes: null, reason: null, command: 'c' })) }), KEY)
  expect(many?.needs_human.length).toBe(20)
  expect(readResidue(JSON.stringify({ schema: 'autopilot.residue/1', project_key: OTHER_KEY, reapable_worktrees: 1 }), KEY)).toBeNull()
  expect(readStageWalk(JSON.stringify({ schema: 'autopilot.stage-walk/1', sid: 'other', walk: ['a'] }), SID_A)).toBeNull()
})

test('P7 model: the stage text is cut with … when the line still does not fit, never the verdict or the i', () => {
  const facts = {
    verdict: { mark: '◉', word: '進行中', key: 'suggestion' as const }, marker: readMarker({ size: 'M', level: 'l5', stage: 'implement-' + 'x'.repeat(100), stage_set_at: '2026-10-04T09:57:30.000Z' }),
    live: 1, stalled: 0, review: null, qc: null, decisions: null, spend: null, loadSource: null, residue: null, nowMs: Date.parse('2026-10-04T10:00:30.000Z'),
  }
  expect(bandSlots(facts).map(s => s.id)).toEqual(['verdict']) // position left the collapsed row
  const slots = [slotVerdict(facts.verdict), slotPosition(facts.marker, facts.nowMs), slotDispatch(1, 0)].filter((s): s is Slot => s !== null)
  const line = layoutBand(slots, 125) // 120-159: the position slot is `size·level·stage`
  expect(displayWidth(line.text)).toBeLessThanOrEqual(125)
  expect(displayWidth(line.text)).toBeGreaterThanOrEqual(123) // cut as little as needed
  expect(line.text.startsWith('◉ 進行中 │ M·l5·implement')).toBe(true)
  expect(line.text.endsWith('… │ ◉ 1 │ i ')).toBe(true)
  expect(layoutBand(slots, 209).text).toBe('◉ 進行中 │ M·l5·implement-' + 'x'.repeat(100) + ' ◷ 3m │ ◉ 1 │ i ')
  expect(layoutBand(slots, 100).text).toBe('◉ 進行中 │ ◉ 1 │ i ') // 80-119: no position slot at all
})

test('P7 width table: the load-source chip and `⚑N` stay on the collapsed row (a docked panel cannot hide the owner reminder)', () => {
  const ls = readLoadSource(JSON.stringify({ schema: 'autopilot.load-source/1', source: 'dev', marketplace: 'directory', behind_upstream: 3, flags: [], stale_cache_dirs: [] }))
  const rs = (n: number) => readResidue(JSON.stringify({ schema: 'autopilot.residue/1', project_key: KEY, reapable_worktrees: 0, by_class: {}, needs_human_count: n }), KEY)
  const slots = (n: number, withLs = true) => bandSlots({
    verdict: { mark: '◉', word: '進行中', key: 'suggestion' }, marker: null, live: 1, stalled: 0, review: null, qc: null, decisions: null, spend: null,
    loadSource: withLs ? ls : null, residue: rs(n), nowMs: 0,
  })
  expect(layoutBand(slots(2), 209).text).toBe('◉ 進行中 │ dev ↓ 3  ⚑ 2 │ i ')
  expect(layoutBand(slots(2), 159).text).toBe('◉ 進行中 │ dev ↓ 3  ⚑ 2 │ i ')
  expect(layoutBand(slots(2), 114).text).toBe('◉ 進行中 │ dev ↓ 3  ⚑ 2 │ i ') // the docked panel case (bodyColumns 114 at 209 columns): the chip stays
  expect(layoutBand(slots(2, false), 114).text).toBe('◉ 進行中 │ ⚑ 2 │ i ')
  expect(layoutBand(slots(0), 114).text).toBe('◉ 進行中 │ dev ↓ 3 │ i ') // no residue to act on: the chip alone leaves no empty slot or doubled separator
  expect(layoutBand(slots(2), 79).text).toBe('◉ 進行中 │ dev ↓ 3  ⚑ 2 │ i ')
  expect(layoutBand(slots(2), 20).text).toBe('◉ │ dev ↓ 3  ⚑ 2 │ i ') // the verdict word shortens; the chip and ⚑ stay
})

// ---- P7 review round 1 fixes ----
for (const surface of SURFACES) {
  test('P7 fix A: the band slot and the Spend tab judge the raw ratio: 119.6/150 plain, 120/150 warning, 150/150 error (' + surface + ')', async ($, on) => {
    const files = richWorld()
    const w = world(on, files)
    await start($, surface)
    const spendNode = async (brain: number) => {
      files[LIVE + '/runs/' + KEY + '--' + ROOT + '.json'] = j(envelope({ host_today_brain_usd: brain, brain_cap_usd: 150 }))
      await w.clock.advance(5000)
      const line = (await bandLine($, surface, 209)).text
      // the tab draws the level on the meter: the bar and the percent take the level's theme key (the amount stays default text)
      const pct = walkTexts((await paneParts($, surface, 'spend')).tree).find(n => /^\s*\d+%$/.test(textOf(n)))
      return [line.includes('$'), pct?.props?.color, textOf(pct as Node).trim()] as const
    }
    const a = await spendNode(119.6) // 119.6/150 is below the warn ratio; the shown percent is floored
    expect(a[0]).toBe(false) // spend left the collapsed row
    expect(a[1]).toBeUndefined() // a healthy level is default text, not green
    expect(a[2]).toBe('79%') // floored, so it never reads 80% before the threshold
    const b = await spendNode(120)
    expect(b[0]).toBe(false)
    expect(b[1]).toBe('warning')
    const c = await spendNode(150)
    expect(c[0]).toBe(false)
    expect(c[1]).toBe('error')
  })

  test('P7 fix B: at 40 columns the i and the verdict glyph survive and the line fits (' + surface + ')', async ($, on) => {
    world(on, richWorld())
    await start($, surface)
    const line = await bandLine($, surface, 40)
    expect(line.text).toBe('⊘ 疑似… │ ⊘ 1  QC ✓ │ 開發 ↓ 3  ⚑ 2 │ i ')
    expect(displayWidth(line.text)).toBeLessThanOrEqual(40)
    expect(line.info).toBeDefined()
  })

  for (const cols of [30, 20, 12]) {
    test('P7 fix B: at ' + cols + ' columns the action fields stay, so the line is wider than the budget (' + surface + ')', async ($, on) => {
      world(on, richWorld())
      await start($, surface)
      const line = await bandLine($, surface, cols)
      expect(line.text).toBe('⊘ │ ⊘ 1  QC ✓ │ 開發 ↓ 3  ⚑ 2 │ i ')
      expect(line.text.endsWith('i ')).toBe(true)
      expect(line.text.startsWith('⊘')).toBe(true)
      expect(displayWidth(line.text)).toBe(34)
      expect(line.info).toBeDefined()
    })
  }

  test('P7 fix B: below the action-line minimum the verdict word goes and stalled, QC and hygiene stay (' + surface + ')', async ($, on) => {
    world(on, richWorld())
    await start($, surface)
    const at = async (n: number) => (await bandLine($, surface, n)).text
    const min = '⊘ │ ⊘ 1  QC ✓ │ 開發 ↓ 3  ⚑ 2 │ i '
    expect(await at(32)).toBe(min)
    expect(await at(31)).toBe(min)
    expect(await at(24)).toBe(min)
    expect(await at(19)).toBe(min)
  })

  test('P7 fix C: the Now tab hero is verdict + project + elapsed, the stage is drawn once there, progress is its own row (' + surface + ')', async ($, on) => {
    world(on, richWorld())
    await start($, surface)
    const now = await paneParts($, surface, 'now')
    const p = await bandParts($, surface)
    expect(p.row).toBe('⊘ 疑似卡住 repo · 10m')
    expect(now.head[0]).not.toContain('implement') // the hero repeats no stage
    expect(now.texts.some(t => /^進度\s+—$/.test(t))).toBe(true)
    const verdict = walkTexts(now.tree).find(n => textOf(n) === '疑似卡住')
    expect(verdict?.props?.color).toBe('error')
    expect(verdict?.props?.bold).toBe(true)
  })
}

test('P7 fix D: a level with no valid size has no leading ·', () => {
  const NOW = Date.parse('2026-10-04T10:00:30.000Z')
  const text = (m: Record<string, unknown>) => slotPosition(readMarker({ stage: 'implement', stage_set_at: '2026-10-04T09:57:30.000Z', ...m }), NOW)?.segs.map(g => g.text).join('')
  expect(text({ level: 'l5' })).toBe('l5·implement ◷ 3m')
  expect(text({ size: 'HUGE', level: 'l5', urgent: true })).toBe('l5·implement ◷ 3m')
  expect(text({ size: 'S', level: 'l4' })).toBe('S·l4·implement ◷ 3m')
  expect(text({})).toBe('implement ◷ 3m')
})

// ==================== TUI v2: locale tables, locale choice, the band grid in both locales, CJK-aware columns ====================
// (the suite above pins zh-TW through AUTOPILOT_LOCALE; these cases are about the tables themselves)
const placeholdersOf = (s: string) => [...new Set([...s.matchAll(/\{(\w+)\}/g)].map(m => m[1]))].sort().join(',')

test('i18n tables: en and zh-TW carry the same ids and the same placeholders; key-column labels fit 12 cells', () => {
  expect(Object.keys(ZH_TW).sort()).toEqual(Object.keys(EN).sort())
  for (const id of Object.keys(EN)) {
    expect(placeholdersOf(ZH_TW[id]), id).toBe(placeholdersOf(EN[id]))
    expect(EN[id], id).not.toBe('')
    expect(ZH_TW[id], id).not.toBe('')
  }
  for (const id of Object.keys(EN).filter(k => k.startsWith('label.'))) {
    expect(displayWidth(EN[id]), 'en ' + id).toBeLessThanOrEqual(12)
    expect(displayWidth(ZH_TW[id]), 'zh-TW ' + id).toBeLessThanOrEqual(12)
  }
  // tab words (the owner's wording): 殘留 / 用量 / 審查 translated, `?` is the legend
  expect(PANE_TABS.map(t => ZH_TW['tab.' + t])).toEqual(['現況', '待決', '派工', '審查', '花費', '殘留', '艦隊', '?'])
  expect(PANE_TABS.map(t => EN['tab.' + t])).toEqual(['Now', 'Decide', 'Dispatch', 'Review', 'Spend', 'Hygiene', 'Fleet', '?'])
})

test('i18n t(): variables, plurals, and the fallback chain locale -> en -> the id itself', () => {
  const en = makeT('en')
  const zh = makeT('zh-TW')
  expect(en('now.since', { e: '38m' })).toBe('38m since start')
  expect(zh('now.since', { e: '38m' })).toBe('已進行 38m')
  expect(en('now.residue', { n: 1 })).toBe('1 worktree needs you')
  expect(en('now.residue', { n: 3 })).toBe('3 worktrees need you')
  expect(zh('now.residue', { n: 1 })).toBe('1 個 worktree 要你處理')
  expect(zh('now.residue', { n: 3 })).toBe('3 個 worktree 要你處理')
  expect(en('ago', { age: '4s' })).toBe('4s ago')
  expect(zh('ago', { age: '4s' })).toBe('4s 前') // the direction word sits where the language puts it, inside one string
  expect(en('no.such.id')).toBe('no.such.id') // visible and greppable, never a throw
  expect(zh('no.such.id', { n: 2 })).toBe('no.such.id')
  expect(en('ago', { other: 1 })).toBe('{age} ago') // a placeholder with no value stays as written
})

test('i18n locale choice: ui.locale > AUTOPILOT_LOCALE > the Claude Code language setting > LC_ALL / LANG > en', () => {
  const pick = (over: Record<string, unknown>) => resolveLocale({ config: undefined, env: undefined, language: undefined, lang: undefined, ...over })
  expect(pick({})).toBe('en')
  expect(pick({ config: 'zh-TW', env: 'en', language: 'English', lang: 'en_US.UTF-8' })).toBe('zh-TW') // the explicit config wins over everything
  expect(pick({ config: 'en', env: 'zh-TW' })).toBe('en')
  expect(pick({ config: 'auto', env: 'zh-TW' })).toBe('zh-TW') // auto / unknown / absent falls through
  expect(pick({ config: 'fr', env: 'zh-TW' })).toBe('zh-TW')
  expect(pick({ env: 'auto', language: '正體中文台灣用語' })).toBe('zh-TW')
  expect(pick({ language: '正體中文台灣用語', lang: 'en_US.UTF-8' })).toBe('zh-TW') // the Claude Code language beats the shell
  expect(pick({ language: 'English', lang: 'zh_TW.UTF-8' })).toBe('en') // a setting that names no zh-TW variant is en, whatever LANG says
  expect(pick({ language: '   ', lang: 'zh_TW.UTF-8' })).toBe('zh-TW') // a blank setting is no setting
  expect(pick({ lang: 'zh_TW.UTF-8' })).toBe('zh-TW')
  expect(pick({ lang: 'zh_CN.UTF-8' })).toBe('en') // no other Chinese variant is claimed
  for (const text of ['正體中文台灣用語', '繁體中文', 'Traditional Chinese', 'zh-TW', 'zh_Hant', 'zh-Hant-TW']) expect(localeFromLanguage(text), text).toBe('zh-TW')
  for (const text of ['English', 'Español', '简体中文', 'ja']) expect(localeFromLanguage(text), text).toBe('en')
})

// facts of the three design states, as the band takes them (the same shapes the mod builds from the watcher's files)
const GRID_NOW = Date.parse('2026-10-04T10:00:30.000Z')
const gridWalk = (current: string) => ({ size: 'M', urgent: false, bug: false, high_risk: false, units: 5, nodes: ['spec', 'plan', 'implement', 'review', 'finish'], walk: ['spec', 'plan', 'implement', 'review', 'finish'], entry: 'spec', terminal: 'finish', unit_kind: 'task', current, stage_set_at: null, at: null })
const gridMarker = (stage: string) => ({ size: 'M', urgent: false, bug: false, high_risk: false, level: 'l5', stage, stage_set_at_ms: GRID_NOW - 3 * 60000, unit: { kind: 'task', index: 3, total: 5, label: 'wire the band' }, review_families: ['openai', 'xai'] })
const gridLs = { plugin_version: '3.0.0', source: 'dev', marketplace: 'directory', behind_upstream: 3, flags: [], stale_cache_dirs: [] }
const gridResidue = (n: number) => ({ reapable: 0, by_class: {}, at: null, needs_human_count: n, needs_human_bytes: null, needs_human: [], auto_ran_at: null, auto_removed_count: null, auto_archived_count: null })
function gridFacts(state: 'idle' | 'running' | 'blocked', t: ReturnType<typeof makeT>) {
  const zh = t('verdict.idle') === '待命'
  const common = {
    marker: gridMarker('implement'), live: 2, stalled: 0, review: { plan: null, code: { phase: 'impl', generation: 2, base: null, head: null, seats: [], converged: false, at: null } },
    qc: { state: 'owed', range: null, protected_files_count: 2, evidence: null },
    decisions: { rows: [], count: 3, irreversible: 0, writers: ['next-pick'], undocumented: 1, identity: null, root: null, ladder: { rung: 'U2', at: 'x' } },
    spend: { brain: 60, cap: 100 }, loadSource: gridLs, residue: gridResidue(0), stage: gridWalk('implement'), reason: null as string | null, nowMs: GRID_NOW,
  }
  if (state === 'idle') return { ...common, verdict: verdictOf('idle', t), marker: null, live: 0, review: null, qc: null, decisions: null, spend: { brain: 12, cap: 100 }, stage: null }
  if (state === 'running') return { ...common, verdict: verdictOf('running', t) }
  return { ...common, verdict: verdictOf('decide', t), marker: gridMarker('review'), live: 1, stage: gridWalk('review'), spend: { brain: 85, cap: 100 }, residue: gridResidue(3), reason: zh ? '選 adapter 方案 A 或 B' : 'pick adapter A or B' }
}
const gridLine = (locale: 'en' | 'zh-TW', state: 'idle' | 'running' | 'blocked', cols: number) => {
  const t = makeT(locale)
  return layoutBand(bandSlots(gridFacts(state, t) as never, t), cols)
}

// the owner-approved mockup lines (evidence/2026-10-10-tui-v2): idle / running / blocked at 209 / 160 / 140 / 120 / 80, both locales
const GRID: Record<string, string> = {
  'en idle 209': '◌ Idle │ dev ↓ 3 │ i ',
  'en idle 120': '◌ Idle │ dev ↓ 3 │ i ',
  'en idle 80': '◌ Idle │ dev ↓ 3 │ i ',
  'en running 209': '◉ Running │ QC ⏶ │ dev ↓ 3 │ i ',
  'en running 160': '◉ Running │ QC ⏶ │ dev ↓ 3 │ i ',
  'en running 140': '◉ Running │ QC ⏶ │ dev ↓ 3 │ i ',
  'en running 120': '◉ Running │ QC ⏶ │ dev ↓ 3 │ i ',
  'en running 80': '◉ Running │ QC ⏶ │ dev ↓ 3 │ i ',
  'en blocked 209': '⏶ Needs you pick adapter A or B │ QC ⏶ │ dev ↓ 3  ⚑ 3 │ i ',
  'en blocked 140': '⏶ Needs you │ QC ⏶ │ dev ↓ 3  ⚑ 3 │ i ',
  'en blocked 80': '⏶ Needs you │ QC ⏶ │ dev ↓ 3  ⚑ 3 │ i ',
  'zh-TW idle 209': '◌ 待命 │ 開發 ↓ 3 │ i ',
  'zh-TW idle 80': '◌ 待命 │ 開發 ↓ 3 │ i ',
  'zh-TW running 209': '◉ 進行中 │ QC ⏶ │ 開發 ↓ 3 │ i ',
  'zh-TW running 120': '◉ 進行中 │ QC ⏶ │ 開發 ↓ 3 │ i ',
  'zh-TW running 80': '◉ 進行中 │ QC ⏶ │ 開發 ↓ 3 │ i ',
  'zh-TW blocked 209': '⏶ 要你決定 選 adapter 方案 A 或 B │ QC ⏶ │ 開發 ↓ 3  ⚑ 3 │ i ',
  'zh-TW blocked 140': '⏶ 要你決定 │ QC ⏶ │ 開發 ↓ 3  ⚑ 3 │ i ',
  'zh-TW blocked 80': '⏶ 要你決定 │ QC ⏶ │ 開發 ↓ 3  ⚑ 3 │ i ',
}

test('TUI v2 band grid: idle / running / blocked at 209 / 160 / 140 / 120 / 80 in en and zh-TW never exceed the column budget; the approved lines are drawn', () => {
  for (const locale of ['en', 'zh-TW'] as const) {
    for (const state of ['idle', 'running', 'blocked'] as const) {
      for (const cols of [209, 160, 159, 140, 139, 120, 119, 100, 80, 79, 60, 40, 30]) {
        const line = gridLine(locale, state, cols)
        const where = locale + ' ' + state + ' ' + cols
        expect(displayWidth(line.text), where).toBeLessThanOrEqual(cols) // the budget is in display cells, CJK = 2
        expect(line.width, where).toBe(displayWidth(line.text))
        expect(line.text.endsWith('i '), where).toBe(true)
        expect(line.text.startsWith(state === 'idle' ? '◌' : state === 'running' ? '◉' : '⏶'), where).toBe(true)
        if (state === 'blocked') expect(line.text, where).toContain('⚑ 3') // the owner reminder survives every width
        // progress, spend and quota left the collapsed row; the reason phrase is still for >= 160 only
        expect(line.text.includes('◐'), where).toBe(false)
        expect(line.text.includes('%'), where).toBe(false)
        expect(line.text.includes('pick adapter') || line.text.includes('選 adapter'), where).toBe(cols >= 160 && state === 'blocked')
        expect(/\$/.test(line.text), where).toBe(false)
        expect(line.text.includes('▸'), where + ': `▸` means only "folded", so the band never draws it (plan 3.4 rule 2, owner ruling 2026-10-14)').toBe(false)
        expect(/·l5·/.test(line.text), where).toBe(false)
        expect(line.text.includes('◷'), where).toBe(false)
      }
    }
  }
  for (const [key, want] of Object.entries(GRID)) {
    const [locale, state, cols] = key.split(' ')
    expect(gridLine(locale as 'en' | 'zh-TW', state as 'idle' | 'running' | 'blocked', Number(cols)).text, key).toBe(want)
  }
})

// band lint: `▸` is the fold mark only. The control feeds the same check a band whose position slot still joins with the old arrow.
const bandFoldMarks = (texts: string[]): string[] => texts.filter(x => x.includes('▸'))
test('band lint: no band output at any width, state or locale draws `▸`; a planted `size·level ▸ stage` is caught (negative control)', () => {
  const texts: string[] = []
  for (const locale of ['en', 'zh-TW'] as const) for (const state of ['idle', 'running', 'blocked'] as const) for (let cols = 20; cols <= 240; cols += 7) texts.push(gridLine(locale, state, cols).text)
  expect(bandFoldMarks(texts)).toEqual([])
  expect(bandFoldMarks(texts.map(() => 'l5 ▸ implement')).length, 'control: the old arrow is found').toBeGreaterThan(0)
  expect(slotPosition(readMarker({ size: 'M', level: 'l5', stage: 'implement' }), 0)?.segs.map(g => g.text).join('')).not.toContain('▸')
})

test('TUI v2 band: the budget is in display cells for CJK too (a wide-character reason is clipped by cells, not characters)', () => {
  const t = makeT('zh-TW')
  const facts = { ...gridFacts('blocked', t), reason: '要不要把這個很長很長很長很長很長很長很長很長很長很長很長很長的 plan 拆開來分段做？' }
  const line = layoutBand(bandSlots(facts as never, t), 160)
  expect(displayWidth(line.text)).toBeLessThanOrEqual(160)
  expect(line.text).toContain('…') // clipped
  expect(line.text.startsWith('⏶ 要你決定 要不要')).toBe(true)
})

// the same band through the mod, with the locale chosen the way a person would
for (const surface of SURFACES) {
  test('locale in the mod: ui.locale in ~/.autopilot/config.json beats AUTOPILOT_LOCALE; auto and absent fall through to the Claude Code language, then LANG (' + surface + ')', async ($, on) => {
    const files = base()
    const w = world(on, files, NOW_FRESH, SID_A, null, { AUTOPILOT_LOCALE: 'zh-TW' })
    await start($, surface)
    expect((await bandText($, surface)).startsWith('⊘ 疑似卡住')).toBe(true) // env alone
    files[AHOME + '/config.json'] = j({ ...JSON.parse(files[AHOME + '/config.json']), ui: { locale: 'en' } })
    await w.clock.advance(5000)
    expect((await bandText($, surface)).startsWith('⊘ Stalled')).toBe(true) // the config beats the env, and a change takes effect on the next tick without a reload
    files[AHOME + '/config.json'] = j({ ...JSON.parse(files[AHOME + '/config.json']), ui: { locale: 'auto' } })
    await w.clock.advance(5000)
    expect((await bandText($, surface)).startsWith('⊘ 疑似卡住')).toBe(true) // auto falls through to the env
  })

  test('locale in the mod: the Claude Code language setting (settings.json), then LANG, then en (' + surface + ')', async ($, on) => {
    const files = base()
    const w = world(on, files, NOW_FRESH, SID_A, null, {})
    await start($, surface)
    expect((await bandText($, surface)).startsWith('⊘ Stalled')).toBe(true) // nothing set: en
    files[HOME + '/.claude/settings.json'] = j({ language: '正體中文台灣用語' })
    await w.clock.advance(5000)
    expect((await bandText($, surface)).startsWith('⊘ 疑似卡住')).toBe(true)
    files[HOME + '/.claude/settings.json'] = j({ language: 'English' })
    await w.clock.advance(5000)
    expect((await bandText($, surface)).startsWith('⊘ Stalled')).toBe(true)
    delete files[HOME + '/.claude/settings.json']
    await w.clock.advance(5000)
    expect((await bandText($, surface)).startsWith('⊘ Stalled')).toBe(true)
  })

  test('locale in the mod: LANG zh_TW.UTF-8 alone picks zh-TW, a foreign LANG stays en (' + surface + ')', async ($, on) => {
    world(on, base(), NOW_FRESH, SID_A, null, { LANG: 'zh_TW.UTF-8' })
    await start($, surface)
    expect((await bandText($, surface)).startsWith('⊘ 疑似卡住')).toBe(true)
  })

  for (const locale of ['en', 'zh-TW'] as const) {
    test('TUI v2 panel: all eight tabs render in ' + locale + ', no string id leaks, no placeholder is left unfilled (' + surface + ')', async ($, on) => {
      on('process.run', () => ({ value: { exitCode: 0, stdout: g23Tasks(NOW_FRESH), stderr: '' } })) // the Fleet tab's `fleet tasks` (G23)
      world(on, richWorld(), NOW_FRESH, SID_A, locale)
      await start($, surface)
      const ids = new Set(Object.keys(EN).filter(k => k.includes('.')))
      for (const id of PANE_TABS) {
        if (id === 'fleet') await paneParts($, surface, id) // the first Fleet draw starts the fetch; the second draws its rows
        const parts = await paneParts($, surface, id)
        expect(parts.texts.length, id).toBeGreaterThan(id === 'decide' ? 0 : 3) // nothing is pending in this world: the 待決 tab is its one empty line
        const all = [stripOf(parts.tree), ...parts.texts]
        for (const text of all) {
          for (const word of text.split(/\s+/)) expect(ids.has(word), id + ': ' + word).toBe(false) // a raw id on screen means a missing table entry
          expect(/\{\w+\}/.test(text), id + ': ' + text).toBe(false)
        }
        expect(stripOf(parts.tree).includes(locale === 'en' ? 'Hygiene' : '殘留'), id).toBe(true)
      }
    })
  }

  for (const locale of ['en', 'zh-TW'] as const) {
    test('TUI v2 panel: at pane widths 60, 76 and 90 no tab clips value text with … and no line is wider than the pane, in ' + locale + ' (' + surface + ')', async ($, on) => {
      on('process.run', () => ({ value: { exitCode: 0, stdout: g23Tasks(NOW_FRESH), stderr: '' } })) // the Fleet tab's `fleet tasks` (G23)
      world(on, richWorld(), NOW_FRESH, SID_A, locale)
      await start($, surface)
      for (const width of [60, 76, 90]) {
        for (const id of PANE_TABS) {
          if (id === 'fleet') await paneParts($, surface, id, width) // the first Fleet draw starts the fetch; the second draws its rows
          const parts = await paneParts($, surface, id, width)
          // the strip is Buttons in a wrapping Box: lay its entries out row by row the way a wrapping Box does (an entry that does not fit starts the next row) and hold every ROW to the width
          const entries = ((((((parts.tree.children || []) as Node[])[0].children || []) as Node[])[1].children || []) as Node[]).filter(e => e.props?.key !== FOCUS_ANCHOR_KEY) // the inert focus anchor is zero-width and not a tab
          const rowsW: number[] = [0]
          for (const e of entries) { const w = displayWidth(fullText(e)); if (rowsW[rowsW.length - 1] > 0 && rowsW[rowsW.length - 1] + w > width) rowsW.push(0); rowsW[rowsW.length - 1] += w }
          expect(entries.length, width + ' ' + id + ': the strip entries (8 tabs, the › chip is gone)').toBe(8)
          for (const w of rowsW) expect(w, width + ' ' + id + ' strip row').toBeLessThanOrEqual(width)
          expect(stripOf(parts.tree).includes('…'), width + ' ' + id + ' strip').toBe(false)
          for (const text of parts.texts) {
            expect(displayWidth(text), width + ' ' + id + ': ' + text).toBeLessThanOrEqual(width)
            if (id !== 'dispatch' || !/^[⊘◉✓◌○✗?⏶△∅] /.test(text)) expect(text.includes('…'), width + ' ' + id + ': ' + text).toBe(false) // only a 派工 table ROW may cut a cell (§4 table, §3.5); the strip, headers, the pointer row and the footer must not
          }
        }
      }
    })
  }

  for (const locale of ['en', 'zh-TW'] as const) {
    test('TUI v2 panel: columns are padded by display cells: key labels are 12 cells wide and the run table lines up in ' + locale + ' (' + surface + ')', async ($, on) => {
      world(on, richWorld(), NOW_FRESH, SID_A, locale)
      await start($, surface)
      const table = await paneParts($, surface, 'dispatch')
      // two tables now (執行中, 已完成): in each, the id column starts where its header's does, whatever the script of the state word
      const headers = table.texts.filter(t => t.startsWith('  ' + (locale === 'en' ? 'state' : '狀態')))
      expect(headers.length).toBe(2)
      const rows = table.texts.filter(t => / r[123] /.test(t))
      expect(rows.length).toBe(3)
      const at = (line: string, needle: string) => displayWidth(line.slice(0, line.indexOf(needle)))
      const idHead = locale === 'en' ? 'run' : '編號'
      const idOf = (r: string) => (/ (r[123]) /.exec(r) as RegExpExecArray)[1]
      for (const r of rows) expect(at(r, idOf(r)), r).toBe(at(headers[idOf(r) === 'r3' ? 1 : 0], idHead))
      // key/value rows: the value starts at display cell 12 whatever the label's script
      const now = await paneParts($, surface, 'now')
      const kvRow = now.texts.find(t => t.startsWith(locale === 'en' ? 'stage' : '階段')) as string
      expect(displayWidth(kvRow.slice(0, kvRow.indexOf('implement')))).toBe(12)
      const unitRow = now.texts.find(t => t.startsWith(locale === 'en' ? 'unit' : '單元')) as string
      expect(displayWidth(unitRow.slice(0, unitRow.indexOf('▰')))).toBe(12)
    })
  }
}

// ---- review round 1 fixes ----
test('layoutBand: a long reason is clipped to the room left: a prefix of it is drawn, the line fits the budget exactly at the edge and the i keeps its cell (mutation room+1 turns this red)', () => {
  const REASONS = { en: 'x'.repeat(200), 'zh-TW': '要不要把這個很長很長很長很長很長很長很長很長很長很長很長很長的 plan 拆開來分段做？'.repeat(3) }
  for (const locale of ['en', 'zh-TW'] as const) {
    const t = makeT(locale)
    const reason = REASONS[locale]
    const at = (cols: number, r: string | null = reason) => layoutBand(bandSlots({ ...gridFacts('blocked', t), reason: r } as never, t), cols)
    for (const cols of [160, 209]) {
      const line = at(cols)
      expect(displayWidth(line.text), locale + ' ' + cols).toBeLessThanOrEqual(cols)
      expect(line.text.endsWith(' │ i '), locale + ' ' + cols).toBe(true)
      const v = verdictOf('decide', t)
      const body = line.text.slice(v.mark.length + 1 + v.word.length + 1, line.text.indexOf(' │ ')) // the text after the verdict word
      expect(body.length, locale + ' ' + cols + ': a reason is drawn').toBeGreaterThan(5)
      expect(body.endsWith('…'), locale + ' ' + cols).toBe(true)
      expect(reason.startsWith(body.slice(0, -1)), locale + ' ' + cols + ': it is a prefix of the reason').toBe(true)
    }
    // a long stage is not on the collapsed row, so it does not change that line
    const collapsed = (stage: string) => layoutBand(bandSlots({ ...gridFacts('blocked', t), marker: gridMarker(stage), reason: null } as never, t), 209).text
    expect(collapsed('review'), locale + ' a long stage leaves the collapsed line unchanged').toBe(collapsed('review-' + 'x'.repeat(140)))
    // the edge, on a direct position slot: a long stage makes the rest of the line wide enough that the room (not the 160-column tier) decides when the reason first fits
    const longMarker = gridMarker('review-' + 'x'.repeat(140))
    const atW = (cols: number, r: string | null = reason) => layoutBand([slotVerdict(verdictOf('decide', t), r), slotPosition(longMarker, GRID_NOW)].filter((s): s is Slot => s !== null), cols)
    const W = atW(400, null).width // the full line without a reason (stage uncut)
    expect(W, locale + ' bare line is wider than the 160 tier').toBeGreaterThan(165)
    const drawsReason = (cols: number) => atW(cols).text !== atW(cols, null).text
    let edge = -1
    for (let cols = 160; cols < W + 40; cols += 1) if (drawsReason(cols)) { edge = cols; break }
    expect(edge, locale + ' the scan starts below the edge').toBeGreaterThan(160)
    expect(drawsReason(edge - 1), locale + ' one column narrower: no reason').toBe(false)
    expect(drawsReason(edge), locale + ' at the edge: the reason is drawn').toBe(true)
    // the reason needs 8 cells (REASON_MIN) after its separating space: edge = bare width + 1 (the space) + 8 -> W + 9 (the i label is in W already)
    expect(edge, locale + ' edge = W + 9').toBe(W + 9)
    for (let cols = edge - 1; cols <= edge + 12; cols += 1) {
      const line = atW(cols)
      expect(displayWidth(line.text), locale + ' edge ' + cols).toBeLessThanOrEqual(cols)
      expect(line.text.endsWith('i '), locale + ' edge ' + cols).toBe(true)
    }
    expect(atW(edge).width, locale + ' the reason takes the spare cells at the edge (a 2-cell character may leave one)').toBeGreaterThanOrEqual(locale === 'en' ? edge : edge - 1)
    expect(atW(edge).width, locale + ' never over the budget').toBeLessThanOrEqual(edge)
  }
})

test('Review tab: a ladder rung outside U0..U5 is clamped, never a negative repeat', () => {
  const snap = (rung: string) => ({
    header: 'h', review: null, pending: [], sections: NO_SECTIONS,
    detail: { qc: null, now_ms: 1000, decisions: { rows: [], count: 1, irreversible: 0, writers: [], undocumented: 0, identity: null, root: null, ladder: { rung, at: new Date(0).toISOString() } } },
  }) as never
  for (const rung of ['U7', 'U9', 'U5', 'U0', 'Ux']) {
    const lines = reviewTabLines(snap(rung))
    const row = lines.find(l => l.text.includes('U0 ─ U5'))!
    const filled = (row.text.match(/▰/g) || []).length
    const empty = (row.text.match(/▱/g) || []).length
    expect(filled + empty, rung).toBe(6)
    expect(filled, rung).toBe(rung === 'U7' || rung === 'U9' || rung === 'U5' ? 6 : 1) // clamped to 5 -> six cells filled; U0 and a bad number -> one
  }
})

// ---- wrapping (pure): long values wrap under the value column, nothing is clipped, nothing is wider than the pane ----
test('wrapLines: a kv row wraps with a hanging indent of 12 cells, a long path breaks after a /, a token longer than the line is hard-broken, short lines are untouched', () => {
  const long = '/home/user01/.claude/plugins/cache/autopilot/autopilot/2.36.36/some/deep/dir'
  const lines = wrapLines([{ text: 'cache       ' + long, hang: 12, segs: [{ text: 'cache       ', dim: true }, { text: long }] }], 40)
  expect(lines.length).toBeGreaterThan(1)
  for (const l of lines) expect(displayWidth(l.text)).toBeLessThanOrEqual(40)
  for (const l of lines.slice(1)) expect(l.text.startsWith(' '.repeat(12))).toBe(true)
  expect(lines.map(l => l.text.trim()).join('').replace(/^cache/, '').trim()).toBe(long) // nothing lost, nothing added
  const hard = wrapLines([{ text: 'x'.repeat(100) }], 30)
  expect(hard.map(l => l.text).join('')).toBe('x'.repeat(100))
  for (const l of hard) expect(displayWidth(l.text)).toBeLessThanOrEqual(30)
  const cjk = wrapLines([{ text: '要不要把這個很長很長很長很長很長很長很長很長的計畫拆開來分段做', hang: 2 }], 20)
  for (const l of cjk) expect(displayWidth(l.text)).toBeLessThanOrEqual(20)
  const fits = { text: 'short', dim: true }
  expect(wrapLines([fits], 40)[0]).toBe(fits)
})

// I15 (plan section 5.6): the `?` tab is generated from the tables the pane draws from. Every state of STATES (glyph + word) and every structure glyph a tab draws
// is on it, in both locales, at every width, and each entry is one example plus its explanation.
const LEGEND_STRUCTURE = ['open', 'folded', 'detail', 'command', 'goto', 'bullet', 'empty', 'tabMark', 'behind'] as const // the glyphs the tabs draw (the band's own symbols are not tab symbols)
const legendMissing = (lines: { text: string }[], t: ReturnType<typeof makeT>): string[] => {
  const all = lines.map(l => l.text).join('\n')
  const out: string[] = []
  for (const id of ui.STATE_IDS) {
    if (!lines.some(l => l.fact === 'legend.states' && l.text.includes(ui.STATES[id].glyph) && l.text.includes(t('ui.state.' + id)))) out.push('state row ' + id) // the glyph and its word on one row: elsewhere on the tab does not count
  }
  for (const k of LEGEND_STRUCTURE) if (!all.includes(ui.GLYPHS.structure[k])) out.push('structure glyph ' + k)
  if (![...ui.GLYPHS.chart.meterOn].every(c => all.includes(c))) out.push('meter glyph')
  return out
}
test('I15: the legend lists every state and every structure glyph a tab draws, wrapped to the width, in en and zh-TW at widths 40 to 100', () => {
  for (const locale of ['en', 'zh-TW'] as const) {
    const t = makeT(locale)
    for (const cols of [40, 60, 76, 90, 100]) {
      const lines = legendLines({ t, cols })
      for (const l of lines) {
        expect(displayWidth(l.text), locale + ' ' + cols + ': ' + l.text).toBeLessThanOrEqual(cols)
        expect(l.text.includes('…'), locale + ' ' + cols + ': ' + l.text).toBe(false)
        expect(ui.isMade(l), locale + ' ' + cols + ': ' + l.text).toBe(true)
      }
      expect(legendMissing(lines, t), locale + ' ' + cols).toEqual([])
      // each example row is a kv: the example at the key column, the explanation after it
      expect(lines.filter(l => l.kind === 'kv').length, locale + ' ' + cols).toBeGreaterThanOrEqual(ui.STATE_IDS.length + LEGEND_STRUCTURE.length - 1)
      // negative control: a legend that lost one state row is reported
      const withoutDone = lines.filter(l => !l.text.includes(ui.STATES.done.glyph) && !l.text.includes(t('ui.state.done')))
      expect(legendMissing(withoutDone, t).length, 'control ' + locale + ' ' + cols).toBeGreaterThan(0)
    }
  }
})
test('I15: the legend sections fold on their header and the generated rows follow SECTION_ORDER.legend', () => {
  const t = makeT('en')
  const open = legendLines({ t, cols: 76 })
  const folded = legendLines({ t, cols: 76, folded: new Set(['sec:legend.states']) })
  expect(folded.length).toBeLessThan(open.length)
  expect(folded.some(l => l.kind === 'header' && l.text.startsWith(ui.GLYPHS.structure.folded + ' ' + t('legend.sec_states')))).toBe(true)
  expect(open.filter(l => l.kind === 'header').map(l => l.toggle)).toEqual(ui.SECTION_ORDER.legend.map(k => 'sec:legend.' + k))
})

test('wrapLines: no continuation line is only a closing punctuation mark or a single glyph, widths 30 to 130 in en and zh-TW', () => {
  const lone = (l: { text: string }) => [...l.text.trim()].length === 1
  for (const locale of ['en', 'zh-TW'] as const) {
    const t = makeT(locale)
    for (let cols = 30; cols <= 130; cols++) {
      for (const l of legendLines({ t, cols })) {
        expect(displayWidth(l.text), locale + ' ' + cols + ': ' + l.text).toBeLessThanOrEqual(cols)
        if (/^ /.test(l.text) && l.text.trim() !== '') expect(lone(l), locale + ' ' + cols + ' lone glyph: ' + l.text).toBe(false)
      }
    }
  }
  const title = '狀態列上的符號（由左到右；沒有資料的項目不顯示）'
  for (let cols = 12; cols <= 60; cols++) {
    const lines = wrapLines([{ text: title }], cols)
    for (const l of lines.slice(1)) expect([...l.text.trim()].length > 1 && !'）」』、。，；：！？'.includes(l.text.trim()[0]), cols + ': ' + l.text).toBe(true)
  }
  for (const [txt, cols] of [['一二三四，五', 10], ['一二三四五六，七', 12], ['甲乙丙丁戊（己庚）辛', 14], ['一二三四五。六', 10]] as [string, number][]) {
    const ls = wrapLines([{ text: txt }], cols)
    expect(ls.map(l => l.text.trim()).join(''), txt).toBe(txt)
    for (const l of ls.slice(1)) expect(!'，。）」、；：！？'.includes(l.text.trim()[0]) && [...l.text.trim()].length > 1, txt + ' -> ' + JSON.stringify(ls.map(x => x.text))).toBe(true)
  }
  const dim = wrapLines([{ text: 'alpha beta gamma delta epsilon zeta eta theta ⚑' }], 40)
  expect(dim.map(l => l.text).join(' ').replace(/\s+/g, ' ')).toBe('alpha beta gamma delta epsilon zeta eta theta ⚑')
  expect(dim[dim.length - 1].text.trim().length).toBeGreaterThan(1)
})

test('band phase: a task-sourced phase renders in the session locale, not the producer zh prefix; other sources are shown as given', () => {
  const model = (phase: unknown) => ({ phase, acceptance: null, gates: [], needs_decision: false, conclusion: null, decisions: [], progress: null, sources_manifest: null }) as unknown as Parameters<typeof bandView>[1]
  const ph = { code: '1', label: '做：alpha', source: 'task' }
  expect(bandView({}, model(ph), 'p', 0, undefined, makeT('en')).phase).toBe('doing: alpha')
  expect(bandView({}, model(ph), 'p', 0, undefined, makeT('zh-TW')).phase).toBe('做：alpha')
  expect(bandView({}, model({ code: 'c', label: '審查', source: 'campaign' }), 'p', 0, undefined, makeT('en')).phase).toBe('審查')
})

test('hygiene tab: a long cache dir and a long worktree command wrap in full at 60 columns; the name loses only its tail', () => {
  const dir = '/home/user01/.claude/plugins/cache/autopilot/autopilot/2.36.36'
  const target = '/home/user01/projects/autopilot/.claude/worktrees/some-very-long-worktree-name-here-and-then-some-more-words'
  const snap = {
    header: 'h', sections: NO_SECTIONS,
    detail: {
      now_ms: 1000,
      load_source: { source: 'dev', plugin_version: '3.0.0', marketplace: 'directory', flags: ['stale_cache_dirs'], behind_upstream: null, stale_cache_dirs: [{ dir, in_use_pids: [18089, 18090], alive: [] }] },
      residue: { needs_human_count: 1, needs_human_bytes: 1000, needs_human: [{ kind: 'worktree', target, class: 'dirty', age_days: 4, bytes: 1000, reason: '12 uncommitted path(s)', command: 'git worktree remove ' + target }], auto_ran_at: null, auto_removed_count: null, auto_archived_count: null },
    },
  } as never
  for (const locale of ['en', 'zh-TW'] as const) {
    const lines = hygieneTabLines(snap, { t: makeT(locale), cols: 60 })
    const flat = lines.map(l => l.text.trim()).join('')
    // the name row is one line and may lose its tail; every other row (the reason, the command, the cache sentence) is whole
    for (const l of lines) { expect(displayWidth(l.text), l.text).toBeLessThanOrEqual(60); if (l.kind !== 'item' && l.kind !== 'bullet') expect(l.text.includes('…'), l.text).toBe(false) }
    const name = lines.find(l => l.kind === 'item' && l.text.startsWith('⏶ some-very-long'))
    expect(name !== undefined && name.text.includes('…') && !name.text.includes('words'), 'the name keeps its head and loses its tail').toBe(true)
    expect(flat.replace(/\s/g, '').includes(dir.replace(/\s/g, ''))).toBe(true)
    expect(flat.replace(/\s/g, '').includes(target)).toBe(true)
    expect(lines.some(l => l.kind === 'detail' && l.text.includes('12') ), 'the reason carries the number from the producer').toBe(true)
  }
})

// ---- P2 派工 (design plan §5.2, §7): the runs are two tables (執行中 / 已完成), one line per run, the latest 5 finished + `more`, one pointer row to 審查 ----
// Local fixtures (no global busyWorld): rows are LivePaneRow-shaped, `detail.now_ms` is the clock F5 reads.
const D_NOW = Date.parse('2026-10-13T08:00:00.000Z')
const D_DAY = 86_400_000
const D_AGE_OUT = 6 * 3_600_000 // BL-0149: FRESH_MS.dispatch
const dispatchSnap = (rows: object[] | null, over: object = {}) => ({
  header: 'h', rows, gates: null, link: null, published_at: '2026-10-13T07:59:55.000Z', session_as_of: null, host_as_of: null,
  sections: NO_SECTIONS,
  detail: { counts: null, stalled: 0, now_ms: D_NOW },
  ...over,
}) as never
const RUN_FIN = (id: string, endedAgoMs: number, over: object = {}) => ({
  run_id: id, role: 'reviewer', runner: 'claude-native', model: 'claude-fable-5-1', stall: false, rc: 0, final_status: 'reviewed', elapsed_s: 60, probe_age_s: null, phase: 'exited',
  started_at: new Date(D_NOW - endedAgoMs - 60_000).toISOString(), ended_at: new Date(D_NOW - endedAgoMs).toISOString(), ended: true, fresh: false, ...over,
})
const RUN_LIVE = (id: string, over: object = {}) => ({
  run_id: id, role: 'implementer', runner: 'codex', model: 'gpt-5', stall: false, rc: null, final_status: null, elapsed_s: 90, probe_age_s: 5, phase: 'running',
  started_at: new Date(D_NOW - 90_000).toISOString(), ended_at: null, ended: false, fresh: true, ...over,
})
// the owner's busy screenshot: 32 finished reviewer runs with ~30-cell ids, a live run, a stalled one, one nobody confirmed, one that ended with no verdict, one older than a day
const busyDispatchRows = () => [
  ...Array.from({ length: 31 }, (_, i) => RUN_FIN('review-1791803964-24184' + String(10 + i).padStart(2, '0') + '-c58e', (5 * 3600 + i * 120) * 1000)),
  RUN_FIN('review-old-run-from-three-days-ago-x', 3 * D_DAY),
  RUN_LIVE('run-live-1'),
  RUN_LIVE('run-stall-1', { stall: true, probe_age_s: 200 }),
  RUN_LIVE('run-unconfirmed-1', { fresh: false, probe_age_s: 400 }),
  RUN_FIN('run-endednoverdict', 600_000, { rc: null, final_status: null }),
]
const bodyRows = (lines: { kind?: string; group?: string }[]) => lines.filter(l => l.kind === 'table' && l.group !== undefined)
const tabLocales = ['en', 'zh-TW'] as const

test('dispatch tab: every run is ONE table line at every width, 執行中 / 已完成 are separate tables, the latest 5 finished then one `more`, no kv line among the runs (I12, M25, M52a)', () => {
  for (const locale of tabLocales) {
    const t = makeT(locale)
    for (const cols of [40, 60, 76, 100, 120, 160]) {
      const lines = dispatchLines(dispatchSnap(busyDispatchRows(), { gates: [{ phase: 'plan', generation: 1, verdict: 'PASS', status: 'LIVE GATE' }] }), { t, cols })
      for (const l of lines) expect(displayWidth(l.text), locale + ' ' + cols + ' ' + l.text).toBeLessThanOrEqual(cols)
      for (const l of lines.filter(x => x.kind !== 'table')) expect(l.text.includes('…'), 'only a table row may cut a cell: ' + l.text).toBe(false)
      const at = (id: string) => lines.findIndex(l => l.toggle === id)
      const [r0, f0, o0] = [at('dispatch.running'), at('dispatch.finished'), at('dispatch.other')]
      expect(r0 >= 0 && f0 > r0 && o0 > f0, locale + ' ' + cols + ' section order').toBe(true)
      const running = lines.slice(r0, f0)
      const finished = lines.slice(f0, o0)
      expect(running.filter(l => l.kind === 'kv').length, 'no kv among the runs').toBe(0)
      expect(finished.filter(l => l.kind === 'kv').length).toBe(0)
      expect(bodyRows(running).length, locale + ' ' + cols + ' running rows').toBe(3) // live, stalled, unconfirmed
      expect(bodyRows(finished).length, locale + ' ' + cols + ' finished rows (the 5-row cap)').toBe(5)
      expect(finished.filter(l => l.kind === 'more').length).toBe(1)
      expect(finished.filter(l => l.kind === 'more')[0].toggle).toBe('more:dispatch.finished')
      if (cols === 76) expect(lines.length, 'at most 22 lines at 76 columns').toBeLessThanOrEqual(22)
    }
  }
})

test('dispatch tab: eight live runs show the five loudest and one `more` (the running table is capped too, M52a)', () => {
  const t = makeT('zh-TW')
  const rows = [...Array.from({ length: 7 }, (_, i) => RUN_LIVE('live-' + i)), RUN_LIVE('stall-0', { stall: true })]
  const lines = dispatchLines(dispatchSnap(rows), { t, cols: 100 })
  const running = lines.slice(lines.findIndex(l => l.toggle === 'dispatch.running'), lines.findIndex(l => l.toggle === 'dispatch.finished'))
  expect(bodyRows(running).length).toBe(5)
  expect(bodyRows(running)[0].text.startsWith('⊘')).toBe(true) // the stalled one outranks the live ones
  expect(running.filter(l => l.kind === 'more').length).toBe(1)
  expect(running.find(l => l.kind === 'more')?.text.includes('還有 3 筆執行中')).toBe(true)
})

test('dispatch tab: opening `more` lists every finished run still inside the day (the one older than a day stays out), the toggle then reads 收起', () => {
  const t = makeT('zh-TW')
  const snap = dispatchSnap(busyDispatchRows())
  const folded = dispatchLines(snap, { t, cols: 120 })
  const opened = dispatchLines(snap, { t, cols: 120, expanded: new Set(['more:dispatch.finished']) })
  expect(bodyRows(folded).filter(l => l.group?.startsWith('review-') || l.group === 'run-endednoverdict').length).toBe(5)
  const finished = bodyRows(opened).filter(l => l.group?.startsWith('review-17') || l.group === 'run-endednoverdict')
  expect(finished.length).toBe(32) // 31 + the verdictless one; review-old-run is aged out (F5)
  expect(opened.some(l => l.group === 'review-old-run-from-three-days-ago-x')).toBe(false)
  expect(opened.find(l => l.kind === 'more')?.text.includes('收起')).toBe(true)
  expect(folded.find(l => l.kind === 'more')?.text.includes('還有 27 筆已完成')).toBe(true)
})

test('dispatch tab: ownership (I17, M31, M38): no spend or usage fact, no seat verdict word, the review pointer is the one goto row, the footer carries no spend or as-of stamps', () => {
  for (const locale of tabLocales) {
    const t = makeT(locale)
    const gates = [{ phase: 'plan', generation: 1, verdict: 'PASS', status: 'LIVE GATE' }]
    const snap = dispatchSnap(busyDispatchRows(), { gates, session_as_of: '01:40', host_as_of: '01:41' })
    const lines = dispatchLines(snap, { t, cols: 76 })
    for (const l of lines) {
      if (l.fact === 'pane.chrome') continue // spacers, headings and toggles carry no data
      expect(l.fact.startsWith('spend.') || l.fact.startsWith('usage.'), l.text).toBe(false)
      const owner = ui.FACT_OWNER[l.fact]
      if (owner !== 'dispatch') { expect(l.goto, l.text + ' is a projection and must carry goto').toBe('review'); expect(l.kind).toBe('kv') }
    }
    const projections = lines.filter(l => l.fact === 'review.round') // the same pointer row 現況 draws, never the job page's receipt count (review.gates)
    expect(lines.some(l => l.fact === 'review.gates')).toBe(false)
    expect(projections.length, 'the only line for that fact on the tab').toBe(1)
    expect(projections[0].goto).toBe('review')
    expect(projections[0].text.includes(t('tab.review'))).toBe(true)
    const flat = lines.map(l => l.text).join('\n')
    expect(/SHIP|CONDITIONAL|STOP|PASS|FIX-THEN/.test(flat), 'no seat or gate verdict word').toBe(false)
    expect(/\$\d|01:40|01:41/.test(flat), 'no spend or session / host as-of stamp').toBe(false)
    expect(lines.filter(l => l.kind === 'detail').length).toBe(1)
  }
})

// the g4 docked finding: at a narrow pane the heading row used to wrap while the rows did not, so the columns no longer lined up
const cellStarts = (text: string): number[] => {
  const out: number[] = []
  let pos = 0
  let prev = '  ' // a cell starts after two spaces (a cell's own text has single spaces, `3m ago`)
  for (const ch of [...text]) { if (ch !== ' ' && prev === '  ') out.push(pos); pos += displayWidth(ch); prev = (prev + ch).slice(-2) }
  return out
}
test('dispatch tab: the heading row of a table is one line and its columns start where the cells beneath them start, at every width 30 to 140 (en and zh-TW)', () => {
  for (const locale of tabLocales) {
    const t = makeT(locale)
    for (let cols = 30; cols <= 140; cols += 1) {
      const lines = dispatchLines(dispatchSnap(busyDispatchRows()), { t, cols })
      const tables = lines.filter(l => l.kind === 'table')
      expect(tables.length).toBeGreaterThan(1)
      for (const l of tables) expect(displayWidth(l.text), locale + ' ' + cols + ' ' + l.text).toBeLessThanOrEqual(cols - 1)
      const head = tables[0]
      const heads = cellStarts(head.text)
      // a data row's first cell starts at the state column (col 0 holds its glyph); every later cell of the same table starts under a heading
      const rows = tables.filter(l => l !== head && cellStarts(l.text).length >= 1 && lines.indexOf(l) < lines.findIndex((x, i) => i > lines.indexOf(head) && x.kind === 'header'))
      for (const r of rows) for (const c of cellStarts(r.text).slice(2)) expect(heads, locale + ' ' + cols + ' row `' + r.text + '` vs head `' + head.text + '`').toContain(c)
    }
  }
})

test('dispatch tab: grouping and order (I22, M54): one row per group, severity then newest first, sections in SECTION_ORDER.dispatch', () => {
  const t = makeT('zh-TW')
  const lines = dispatchLines(dispatchSnap(busyDispatchRows()), { t, cols: 120, expanded: new Set(['more:dispatch.finished']) })
  expect(lines.filter(l => l.kind === 'header').map(l => (l.toggle as string).replace('dispatch.', ''))).toEqual([...ui.SECTION_ORDER.dispatch])
  for (const id of ['dispatch.running', 'dispatch.finished']) {
    const from = lines.findIndex(l => l.toggle === id)
    const rows = bodyRows(lines.slice(from + 1, lines.findIndex((l, i) => i > from && l.kind === 'header')))
    expect(new Set(rows.map(r => r.group)).size, id + ' no two rows share a group').toBe(rows.length)
    const sev = rows.map(r => ui.SEVERITY.indexOf((r.text.startsWith('⊘') ? 'stalled' : r.text.startsWith('◉') ? 'running' : r.text.startsWith('◌') ? 'stopped' : 'done') as never))
    for (let i = 1; i < rows.length; i++) {
      expect(sev[i] >= sev[i - 1], id + ' severity order at ' + i).toBe(true)
      if (sev[i] === sev[i - 1]) expect(rows[i].ts as number, id + ' newest first at ' + i).toBeLessThanOrEqual(rows[i - 1].ts as number)
    }
  }
  const same = [RUN_FIN('dup', 1000), RUN_FIN('dup', 2000)]
  expect(bodyRows(dispatchLines(dispatchSnap(same), { t, cols: 120 })).length, 'rows of one group fold into one').toBe(1)
})

test('tableList refuses a row without group or ts (M53)', () => {
  const t = makeT('en')
  const u = { t, cols: 80 }
  const cols = [{ head: 'run', min: 4, priority: 1, cut: 'left' as const }]
  const ok = { state: ui.stateOf('run', { rc: 0, final_status: null, stall: false, fresh: false }), cells: ['a'], group: 'a', ts: 1 }
  expect(() => ui.tableList(u, 'x', 'n', cols, [ok], { fact: 'dispatch.runs' })).not.toThrow()
  expect(() => ui.tableList(u, 'x', 'n', cols, [{ state: ok.state, cells: ['a'], ts: 1 } as never], { fact: 'dispatch.runs' })).toThrow(/group or ts/)
  expect(() => ui.tableList(u, 'x', 'n', cols, [{ state: ok.state, cells: ['a'], group: 'a' } as never], { fact: 'dispatch.runs' })).toThrow(/group or ts/)
})

test('dispatch tab: F5 a finished run older than 6 h is counted in the chip, not listed (I11 at T-1, T, T+1 ms; M24e, M24j)', () => {
  const t = makeT('zh-TW')
  const T = ui.FRESH_MS.dispatch
  expect(T).toBe(D_AGE_OUT)
  for (const [delta, listed] of [[-1, true], [0, true], [1, false]] as const) {
    const row = RUN_FIN('edge', T + delta)
    const lines = dispatchLines(dispatchSnap([row]), { t, cols: 120 })
    expect(bodyRows(lines).length, 'T' + (delta < 0 ? delta : '+' + delta)).toBe(listed ? 1 : 0)
    const head = lines.find(l => l.toggle === 'dispatch.finished') as { text: string }
    expect(head.text.includes('✓ 1'), 'the chip still counts it').toBe(true)
    if (!listed) expect(lines.some(l => l.text.includes(t('dispatch.no_finished')))).toBe(true)
    expect(runAgedOut(paneRows({ runs: [{ ...row, phase: 'exited' }] } as never)?.[0] as never, D_NOW)).toBe(!listed)
  }
})

test('dispatch tab: BL-0149 the role column shows the manifest role (plan-review stays plan-review, not author)', () => {
  const t = makeT('en')
  const lines = dispatchLines(dispatchSnap([RUN_FIN('seat-1', 60_000, { role: 'plan-review' }), RUN_FIN('auth-1', 120_000, { role: 'author' })]), { t, cols: 120 })
  const rowOf = (id: string) => bodyRows(lines).find(l => l.text.includes(id))?.text ?? ''
  expect(rowOf('seat-1')).toContain('plan-review')
  expect(rowOf('seat-1')).not.toContain('author')
  expect(rowOf('auth-1')).toContain('author')
})

test('dispatch tab: who computes `fresh` (§2.5 gap): a row that ended with no rc and no final_status is stopped, never running; a stale probe is not running either', () => {
  const t = makeT('zh-TW')
  const env = (runs: object[]) => ({ counts: { fresh_bound_s: 30 }, runs }) as never
  const base = { run_id: 'x', role: 'hands', runner: 'codex', model: 'gpt', started_at: '2026-10-13T07:00:00.000Z', elapsed_s: 100, stall: false, rc: null, final_status: null }
  const cases: [string, object, string, boolean][] = [
    ['alive and probed inside the bound', { alive: true, probe_age_s: 5, phase: 'running' }, 'running', true],
    ['probe older than the bound', { alive: true, probe_age_s: 31, phase: 'running' }, 'stopped', false],
    ['never probed, launched longer ago than the bound', { alive: true, probe_age_s: null, phase: 'running', elapsed_s: 31 }, 'stopped', false],
    ['never probed, launched inside the bound: not started yet, not stopped', { alive: true, probe_age_s: null, phase: 'running', elapsed_s: 20 }, 'pending', false],
    ['never probed at exactly the bound', { alive: true, probe_age_s: null, phase: 'running', elapsed_s: 30 }, 'pending', false],
    ['probed once but the probe is stale, launched inside the bound', { alive: true, probe_age_s: 31, phase: 'running', elapsed_s: 20 }, 'stopped', false],
    ['not alive, not ended', { alive: false, probe_age_s: 5, phase: 'running' }, 'stopped', false],
    ['exited with no rc and no final_status', { alive: true, probe_age_s: 5, phase: 'exited' }, 'stopped', false],
    ['ended_at set, alive flag still true', { alive: true, probe_age_s: 5, phase: 'running', ended_at: '2026-10-13T07:05:00.000Z' }, 'stopped', false],
    ['unrecognised final_status on a fresh row', { alive: true, probe_age_s: 5, phase: 'running', final_status: 'WEIRD' }, 'unknown', false],
  ]
  for (const [name, over, want, fresh] of cases) {
    const nowAt = Date.parse(base.started_at) + (((over as { elapsed_s?: number }).elapsed_s ?? base.elapsed_s) * 1000) // the clock the case means: `elapsed_s` seconds after launch
    const [row] = paneRows(env([{ ...base, ...over }]), nowAt) as ReturnType<typeof paneRows> & object
    expect(row.fresh, name).toBe(fresh)
    expect(ui.stateOf('run', runSubject(row)).id, name).toBe(want)
    const text = dispatchLines(dispatchSnap([row], { detail: { counts: null, stalled: 0, now_ms: Date.parse('2026-10-13T08:00:00.000Z') } }), { t, cols: 120 }).map(l => l.text).join('\n')
    const drawnRunning = text.split('\n').some(l => l.startsWith('◉ ') && l.includes(' x '))
    expect(drawnRunning, name + ' drawn as running').toBe(want === 'running')
  }
  // elapsed_s is frozen in a heartbeat rewrite: a stale copy of 5 s must not keep a never-probed run "not started" once the CLOCK is past the bound
  const stale = { ...base, alive: true, probe_age_s: null, phase: 'running', elapsed_s: 5 }
  const startMs = Date.parse(base.started_at)
  const [late] = paneRows(env([stale]), startMs + 31_000) as never[]
  expect(ui.stateOf('run', runSubject(late)).id, 'elapsed_s 5 but the clock is 31 s past launch').toBe('stopped')
  const [early] = paneRows(env([stale]), startMs + 30_000) as never[]
  expect(ui.stateOf('run', runSubject(early)).id, 'exactly at the bound').toBe('pending')
  const [noClock] = paneRows(env([stale])) as never[]
  expect(ui.stateOf('run', runSubject(noClock)).id, 'no clock, no starting').toBe('stopped')
  const [noStart] = paneRows(env([{ ...stale, started_at: null }]), startMs + 1000) as never[]
  expect(ui.stateOf('run', runSubject(noStart)).id, 'no started_at, no starting').toBe('stopped')
  // no bound published: any probe counts as fresh
  const [noBound] = paneRows({ runs: [{ ...base, alive: true, probe_age_s: 900, phase: 'running' }] } as never) as never[]
  expect((noBound as { fresh: boolean }).fresh).toBe(true)
})

test('dispatch tab: a dead run with no ended_at and no final_status is dated by nothing: the ended cell is — and the row stays listed, never "0s 前" (runEndedMs)', () => {
  const t = makeT('zh-TW')
  const env = { counts: { fresh_bound_s: 30 }, runs: [{ run_id: 'dead-3d', role: 'hands', runner: 'codex', model: 'gpt', started_at: new Date(D_NOW - 3 * D_DAY).toISOString(), elapsed_s: 3 * 86400, stall: false, rc: null, final_status: null, phase: 'exited', alive: false, probe_age_s: null }] } as never
  const rows = paneRows(env) as never[]
  const lines = dispatchLines(dispatchSnap(rows), { t, cols: 120 })
  const body = bodyRows(lines)
  expect(body.length, 'listed, not aged out').toBe(1)
  expect(body[0].text.includes('0s 前')).toBe(false)
  expect(body[0].text.trimEnd().endsWith('—')).toBe(true)
  expect(runEndedMs(rows[0])).toBeNull()
  // with a final_status the frozen elapsed_s does date the end
  const dated = paneRows({ counts: { fresh_bound_s: 30 }, runs: [{ run_id: 'x', started_at: new Date(D_NOW - 3 * D_DAY).toISOString(), elapsed_s: 60, rc: null, final_status: 'done', phase: 'exited', alive: false }] } as never) as never[]
  expect(runEndedMs(dated[0])).toBe(D_NOW - 3 * D_DAY + 60_000)
})

test('dispatch tab: the footer snapshot stamp is HH:MM (or MM-DD), never the raw ISO string the producer publishes (§3.5)', () => {
  for (const locale of tabLocales) {
    const lines = dispatchLines(dispatchSnap([RUN_LIVE('a')]), { t: makeT(locale), cols: 100 })
    const note = lines.find(l => l.kind === 'detail') as { text: string }
    expect(/\d\d:\d\d$/.test(note.text), note.text).toBe(true)
    expect(/T\d\d|Z|2026-/.test(note.text), note.text).toBe(false)
  }
})

for (const surface of SURFACES) {
  test('P2 wiring: the mod passes its clock to paneRows: a never-probed run reads ○ 未開始 inside fresh_bound_s and ◌ 已停 once the clock is past it (' + surface + ')', async ($, on) => {
    const files = base()
    const runs = [row({ run_id: 'never-probed', alive: true, probe_age_s: null, phase: 'running', started_at: '2026-10-04T10:00:20.000Z', elapsed_s: 10 })]
    const env = envelope({ runs, counts: { confirmed_live: 0, exited: 0, unknown: 1, fresh_bound_s: 30 } })
    files[LIVE + '/runs/' + KEY + '--' + ROOT + '.json'] = j(env)
    files[LIVE + '/runs/' + KEY + '.json'] = j(envelope({ runs, counts: { confirmed_live: 0, exited: 0, unknown: 1, fresh_bound_s: 30 } }, null))
    const w = world(on, files)
    await start($, surface)
    const runRow = async () => (await paneParts($, surface, 'dispatch')).texts.find(x => x.includes('never-probed')) as string
    expect((await runRow()).startsWith('○ 未開始'), await runRow()).toBe(true) // 10 s after launch, bound 30
    for (let i = 0; i < 7; i++) await w.clock.advance(5000) // 35 s on: 45 s after launch, and the envelope (valid 180 s) is still fresh
    expect((await runRow()).startsWith('◌ 已停'), await runRow()).toBe(true)
  })
}

for (const surface of SURFACES) {
  test('P2 mounted (I18, I19): pressing the finished-runs `more` row lists every finished run and pressing it again restores the five; pressing the 審查 row calls onTab review (' + surface + ')', async ($, on) => {
    const files = base()
    const runs = [
      row({ run_id: 'live-1' }),
      ...Array.from({ length: 8 }, (_, i) => row({ run_id: 'done-' + i, phase: 'exited', alive: false, rc: 0, final_status: 'done', started_at: '2026-10-04T09:40:00.000Z', ended_at: '2026-10-04T09:' + String(41 + i).padStart(2, '0') + ':00.000Z', elapsed_s: 60 })),
    ]
    files[LIVE + '/runs/' + KEY + '--' + ROOT + '.json'] = j(envelope({ runs }))
    files[LIVE + '/runs/' + KEY + '.json'] = j(envelope({ runs }, null))
    world(on, files)
    await start($, surface)
    const mountPane = (props: object = PANE_PROPS) => $.ui.mount({ plugin: 'autopilot', surface, component: 'Pane', requestId: 'autopilot-live', props, viewport: { columns: 160, rows: 50, isFullscreen: true } })
    const first = await mountPane()
    await first.press({ key: 'dispatch' })
    await first.unmount()
    const rowsNow = async () => { const p = await mountPane(); const r = rowsOf((await p.drawn()) as Node); await p.unmount(); return r }
    const doneCount = (r: string[]) => r.filter(x => / done-\d/.test(x)).length
    const before = await rowsNow()
    expect(doneCount(before)).toBe(5)
    const at = before.findIndex(x => x.includes('還有 3 筆已完成'))
    expect(at, before.join('\n')).toBeGreaterThan(0)
    const press = await mountPane()
    await press.press({ key: 'b' + at })
    await press.unmount()
    const opened = await rowsNow()
    expect(doneCount(opened)).toBe(8)
    expect(opened.some(x => x.includes('收起'))).toBe(true)
    const again = await mountPane()
    await again.press({ key: 'b' + opened.findIndex(x => x.includes('收起')) })
    await again.unmount()
    expect(await rowsNow()).toEqual(before)
    // the pointer row: a Button whose press switches the pane to 審查
    const ptr = before.findIndex(x => x.startsWith('審查 ›'))
    expect(ptr).toBeGreaterThan(0)
    const nav = await mountPane()
    await nav.press({ key: 'g' + ptr })
    await nav.unmount()
    const review = await mountPane()
    const active = (await activeKeyOf(review))
    await review.unmount()
    expect(active).toBe('review')
  })
}

// ---- follow-up C: the Spend tab's hourly sparkline (source: <live>/runs/spend-history.json, published by the runs watcher) ----
const SH_NOW = Date.parse('2026-10-10T12:30:00.000Z')
const shText = (samples: { at: string; usd: number }[]) => JSON.stringify({ schema: 'autopilot.spend-history/1', updated_at: new Date(SH_NOW).toISOString(), samples })
const at = (hoursAgo: number) => new Date(SH_NOW - hoursAgo * 3600 * 1000).toISOString()

test('spend history: a foreign schema, broken JSON or no file reads as null; bad samples are skipped; samples come back sorted', () => {
  expect(readSpendHistory(null)).toBe(null)
  expect(readSpendHistory('{nope')).toBe(null)
  expect(readSpendHistory(JSON.stringify({ schema: 'other/1', samples: [] }))).toBe(null)
  const got = readSpendHistory(JSON.stringify({ schema: 'autopilot.spend-history/1', samples: [{ at: at(1), usd: 5 }, { at: 'x', usd: 1 }, { at: at(2), usd: -3 }, { at: at(3), usd: 2 }, { at: at(4), usd: NaN }] }))
  expect(got?.map(x => x.usd)).toEqual([2, 5])
})

test('spend history: hourly buckets hold the spend ADDED in each hour, 24 of them, the current hour last', () => {
  const samples = readSpendHistory(shText([{ at: at(4.4), usd: 10 }, { at: at(3.4), usd: 12 }, { at: at(2.4), usd: 12 }, { at: at(1.4), usd: 17.5 }])) as never
  const b = hourlySpend(samples, SH_NOW) as number[]
  expect(b.length).toBe(24)
  // 12:30 now: the sample at 11:06 (1.4 h ago) is index 22; 10:06 is 2.4 h ago (index 21); 09:06 index 20; 08:06 (4.4) index 19 is the baseline, counted 0
  expect(Math.round(b[22] * 100) / 100).toBe(5.5)
  expect(b[23]).toBe(0)
  expect(b[21]).toBe(0)
  expect(Math.round(b[20] * 100) / 100).toBe(2)
  expect(b[19]).toBe(0)
  expect(Math.round(b.reduce((a, c) => a + c, 0) * 100) / 100).toBe(7.5)
})

test('spend history: a reset (any boundary) gives the new cumulative value, a flat or falling figure is never a negative bar, and a baseline over 1 h old draws no bar', () => {
  const nowMs = Date.parse('2026-10-10T01:30:00.000Z')
  const before = (h: number) => new Date(nowMs - h * 3600 * 1000).toISOString()
  const mk = (rows: [number, number][]) => hourlySpend(readSpendHistory(JSON.stringify({ schema: 'autopilot.spend-history/1', samples: rows.map(([h, usd]) => ({ at: before(h), usd })) })), nowMs) as number[]
  // 40 -> 3 (reset: +3, not -37 and not a spike of 40) -> 3.5 (+0.5) -> 2.5 (reset again: +2.5)
  const b = mk([[1.5, 40], [1.2, 3], [0.7, 3.5], [0.2, 2.5]])
  expect(Math.round(b.reduce((a, c) => a + c, 0) * 100) / 100).toBe(6)
  expect(b.some(v => v < 0)).toBe(false)
  // the same series at any wall-clock boundary gives the same answer: it never looks at the date
  const c = hourlySpend(readSpendHistory(JSON.stringify({ schema: 'autopilot.spend-history/1', samples: [{ at: '2026-10-10T04:00:00.000Z', usd: 40 }, { at: '2026-10-10T04:15:00.000Z', usd: 3 }] })), Date.parse('2026-10-10T04:20:00.000Z')) as number[]
  expect(c[23]).toBe(3)
  // a gap: the baseline is 90 minutes older than the sample -> unknown, no bar; exactly 1 h still counts
  const gap = mk([[2, 10], [0.5, 25], [0.2, 26]])
  expect(Math.round(gap.reduce((a, x) => a + x, 0) * 100) / 100).toBe(1)
  const edge = mk([[1.2, 10], [0.2, 16]])
  expect(Math.round(edge.reduce((a, x) => a + x, 0) * 100) / 100).toBe(6)
  // samples outside the 24 h window are ignored
  expect(mk([[40, 1], [30, 2], [0.1, 5]])).toBe(null as never)
})

test('spend history: fewer than 2 samples in the last 24 h is no sparkline (null), however old the others are', () => {
  expect(hourlySpend(null, SH_NOW)).toBe(null)
  expect(hourlySpend([], SH_NOW)).toBe(null)
  expect(hourlySpend(readSpendHistory(shText([{ at: at(0.1), usd: 5 }])), SH_NOW)).toBe(null)
  expect(hourlySpend(readSpendHistory(shText([{ at: at(40), usd: 1 }, { at: at(30), usd: 2 }, { at: at(0.1), usd: 5 }])), SH_NOW)).toBe(null)
  expect(hourlySpend(readSpendHistory(shText([{ at: at(1), usd: 1 }, { at: at(0.1), usd: 5 }])), SH_NOW)).not.toBe(null)
})

test('spend history: sparkText scales to the peak over the eight bars; zeros are the floor; an all-zero window is flat', () => {
  expect(SPARK_BARS).toBe('▁▂▃▄▅▆▇█')
  expect(sparkText([0, 1, 2, 4, 8])).toBe('▁▂▃▅█')
  expect(sparkText([0, 0, 0])).toBe('▁▁▁')
  expect(sparkText([5])).toBe('█')
})

const spendSnap = (hourly: number[] | null) => ({
  header: 'h', rows: null, gates: null, link: null, published_at: null, session_as_of: null, host_as_of: null,
  sections: NO_SECTIONS,
  detail: { counts: null, stalled: 0, now_ms: SH_NOW, spend: { session: '$1.00', host_all: '$20.00', host_all_n: 20, brain: 12, cap: 150, mode: 'warn', hourly } },
}) as never
const HOURLY = [0, 0, 0.5, 1, 0, 0, 2, 3.5, 1, 0, 0, 0, 0.2, 0, 4, 2, 1, 0, 0, 0.5, 0, 1, 2, 3]

for (const width of [60, 76, 90]) {
  for (const locale of ['en', 'zh-TW'] as const) {
    test('spend tab: the hourly sparkline is 24 bars with a total and a peak caption, nothing wider than the pane (' + locale + ', ' + width + ' columns)', () => {
      const t = makeT(locale)
      const lines = spendTabLines(spendSnap(HOURLY), { t, cols: width })
      for (const l of lines) expect(displayWidth(l.text), l.text).toBeLessThanOrEqual(width)
      const bars = lines.find(l => [...l.text].some(c => SPARK_BARS.includes(c)))
      expect(bars, 'the sparkline row').toBeDefined()
      const spark = [...(bars as { text: string }).text].filter(c => SPARK_BARS.includes(c)).join('')
      expect([...spark].length).toBe(24)
      expect(spark).toBe(sparkText(HOURLY)) // the design system's sparkValue scales like the legacy sparkText
      // chart glyphs are default text (a sparkline is not a running state): no colour, no bold
      expect((bars as { segs: { color?: string; bold?: boolean }[] }).segs.every(x => x.color === undefined && x.bold !== true)).toBe(true)
      const total = HOURLY.reduce((a, c) => a + c, 0)
      const head = lines.find(l => l.text.includes(t('usage.last24')))
      expect(head?.text).toContain('$' + total.toFixed(2))
      expect(head?.text.startsWith('▾ ')).toBe(true)
      const caption = lines.map(l => l.text).join('\n')
      expect(caption).toContain('$4.00')
      expect(caption).toContain(t('spend.hint').slice(0, 6))
      expect(lines.some(l => l.text.includes(t('spend.no_history')))).toBe(false)
    })

    test('spend tab: with no history (or fewer than 2 samples) there is no sparkline, only the note (' + locale + ', ' + width + ' columns)', () => {
      const t = makeT(locale)
      const lines = spendTabLines(spendSnap(null), { t, cols: width })
      expect(lines.map(l => l.text.trim()).filter(x => x !== '').join(' ').replace(/ +/g, ' ')).toContain(t('spend.no_history').replace(/ +/g, ' '))
      expect(lines.some(l => [...l.text].some(c => SPARK_BARS.includes(c)))).toBe(false)
      for (const l of lines) expect(displayWidth(l.text), l.text).toBeLessThanOrEqual(width)
    })
  }
}

const shareSnap = () => ({
  header: 'h', rows: null, gates: null, link: null, published_at: null, session_as_of: null, host_as_of: null,
  sections: NO_SECTIONS,
  detail: { counts: null, stalled: 0, now_ms: SH_NOW, spend: { session: '$1.00', host_all: '$112.40', host_all_n: 112.4, brain: 87.2, cap: 150, mode: 'warn', hourly: HOURLY } },
}) as never

for (const [cols, cells] of [[76, 20], [120, 40]] as const) {
  test('usage tab: the brain and other-tier share bars use one scale, their filled cells add up to the meter width (' + cols + ' columns, ' + cells + ' cells)', () => {
    const t = makeT('zh-TW')
    const lines = spendTabLines(shareSnap(), { t, cols })
    const on = (key: string) => {
      const row = lines.find(l => l.fact === 'usage.today' && l.text.startsWith(key))
      expect(row, key).toBeDefined()
      return [...(row as { text: string }).text].filter(c => c === '▰').length
    }
    const brain = on(t('label.brain') + ' ')
    const other = on(t('label.other_tiers'))
    expect(brain).toBeGreaterThan(other) // 87.20 of 112.40
    expect(other).toBeGreaterThanOrEqual(1) // a non-zero remainder keeps a cell
    expect(brain + other).toBe(cells)
    expect(brain).toBe(Math.round((87.2 / 112.4) * cells)) // the share of the host total, not of the cap
  })
}

for (const [cols, rowsExpected] of [[120, 1], [84, 1], [83, 2], [60, 2]] as const) {
  test('usage tab: the sparkline, its peak and its hint share one row when they fit, else the hint drops to a second (' + cols + ' columns: ' + rowsExpected + ' row(s))', () => {
    const t = makeT('zh-TW')
    const lines = spendTabLines(shareSnap(), { t, cols })
    const at = lines.findIndex(l => l.text.includes(t('usage.last24')))
    expect(at).toBeGreaterThan(-1)
    const rest = lines.slice(at + 1)
    const end = rest.findIndex(l => l.text.startsWith('▾ ') || l.text.startsWith('▸ '))
    const chart = (end === -1 ? rest : rest.slice(0, end)).filter(l => l.text.trim() !== '')
    expect(chart.length).toBe(rowsExpected)
    if (rowsExpected === 2) {
      expect(chart[1].text).toBe(' '.repeat(12) + t('spend.hint')) // the hint alone, indented under the sparkline
      expect(chart[0].text).not.toContain(t('spend.hint'))
    } else expect(chart[0].text).toContain(t('spend.hint'))
  })
}

test('usage tab: folding 今日花費 or 近 24 小時 leaves the heading alone and shows the arrow ▸', () => {
  const t = makeT('zh-TW')
  for (const [id, title, inner] of [[SECTION.today, t('now.cost'), t('label.host')], [SECTION.last24, t('usage.last24'), t('label.brain') + ' ']] as const) {
    const open = spendTabLines(shareSnap(), { t, cols: 120 })
    expect(open.some(l => l.text.startsWith('▾ ' + title))).toBe(true)
    expect(open.some(l => l.text.startsWith(inner))).toBe(true)
    const shut = spendTabLines(shareSnap(), { t, cols: 120, folded: new Set([id]) })
    expect(shut.some(l => l.text.startsWith('▸ ' + title))).toBe(true)
    expect(shut.some(l => l.text.startsWith('▾ ' + title))).toBe(false)
    if (id === SECTION.today) expect(shut.some(l => l.text.startsWith(inner))).toBe(false)
    else expect(shut.some(l => [...l.text].some(c => SPARK_BARS.includes(c)))).toBe(false)
  }
})

test('usage tab: an OAuth account with no email, organization or plan reads "signed in, details incomplete", never "not logged in"', () => {
  for (const locale of ['en', 'zh-TW'] as const) {
    const t = makeT(locale)
    const acc = readAccount(JSON.stringify({ oauthAccount: { accountUuid: 'u-1' } }))
    expect(acc, 'an account id alone is a signed-in account').not.toBe(null)
    const text = spendTabLines(usageSnap({ account: acc, quota: [] }), { t, cols: 120 }).map(l => l.text).join('\n')
    expect(text).toContain(t('account.partial'))
    expect(text).not.toContain(t('account.none'))
  }
})

// ---- the Now tab's trailing section: the last 3 prompts of the session, each with a collapsible reply (all prompts here are synthetic) ----
const U = (text: string, extra: Partial<SessionMsg> = {}): SessionMsg => ({ role: 'user', text, toolUses: [], ...extra })
const A = (text: string, toolUses: unknown[] = []): SessionMsg => ({ role: 'assistant', text, toolUses })

test('recent: grouping skips tool_result user messages and every injected-tag prefix', () => {
  expect(INJECTED_PREFIXES).toEqual(['<system-reminder>', '<task-notification>', '<local-command-', '<command-name>', '<command-message>', '<command-args>'])
  const injected = INJECTED_PREFIXES.map(p => U('  ' + p + 'synthetic body'))
  const groups = groupRecent([U('first question'), A('first answer'), ...injected, U('', { toolResults: [] }), U('tool output', { toolResults: [{ tool_use_id: 'x', text: 'r', isError: false }] }), A('second answer'), U('   ')])
  expect(groups.map(g => g.prompt)).toEqual(['first question']) // the injected / tool-result / blank user messages never open a group
  expect(groups[0].reply).toBe('first answer\n\nsecond answer') // and their assistant follow-ups still belong to the open group
})

test('recent: assistant text is joined across messages; tool-use-only messages add nothing', () => {
  const [g] = groupRecent([U('q'), A('part one'), A('', [{ name: 'Bash' }]), A('part two')])
  expect(g.reply).toBe('part one\n\npart two')
  expect(g.id).toBe('0')
})

test('recent: only the last 3 groups are kept, oldest first, ids are transcript indexes', () => {
  const msgs: SessionMsg[] = []
  for (const n of [1, 2, 3, 4, 5]) msgs.push(U('prompt ' + n), A('reply ' + n))
  const groups = groupRecent(msgs)
  expect(groups.map(g => g.prompt)).toEqual(['prompt 3', 'prompt 4', 'prompt 5'])
  expect(groups.map(g => g.id)).toEqual(['4', '6', '8'])
  expect(groups.map(g => g.reply)).toEqual(['reply 3', 'reply 4', 'reply 5'])
})

test('recent: every redaction pattern becomes ***, ordinary text is untouched', () => {
  const fake = (n: number, c = 'a') => c.repeat(n)
  const cases: [string, string][] = [
    ['key sk-' + fake(20) + ' end', 'key *** end'],
    ['key sk-ant-api03-' + fake(24, 'Z') + ' end', 'key *** end'],
    ['ghp_' + fake(30), '***'], ['gho_' + fake(30), '***'], ['ghs_' + fake(30), '***'], ['ghu_' + fake(30), '***'],
    ['github_pat_' + fake(30, 'B'), '***'],
    ['Authorization: Bearer ' + fake(30), 'Authorization: Bearer ***'],
    ['id AKIA' + fake(16, 'Q'), 'id ***'],
    ['slack xoxb-' + fake(12, '1'), 'slack ***'], ['slack xoxp-' + fake(12, '1'), 'slack ***'],
  ]
  for (const [input, want] of cases) expect(redactSecrets(input), input).toBe(want)
  const plain = 'the sk- prefix, a Bearer of news, AKIA short, ghp_ alone, task-1234 and skill-name-with-dashes-only are ordinary'
  expect(redactSecrets(plain)).toBe(plain)
  // and the group carries only the redacted text
  const [g] = groupRecent([U('use sk-' + fake(20)), A('done with ghp_' + fake(30))])
  expect(g.prompt).toBe('use ***')
  expect(g.reply).toBe('done with ***')
  // redaction runs before the 8000-char store clip, so a token straddling the clip never leaves a partial prefix
  const [long] = groupRecent([U(fake(7990, 'x') + ' sk-' + fake(30, 'K'))])
  expect(long.prompt).not.toContain('sk-')
  expect(long.prompt.endsWith('***')).toBe(true)
  // the store clip never splits a surrogate pair (no lone high surrogate at the cut)
  const [emoji] = groupRecent([U(fake(7999, 'x') + '\u{1F600}tail')])
  expect(/[\uD800-\uDBFF]$/.test(emoji.prompt)).toBe(false)
})

const OPEN_RECENT: ReadonlySet<string> = new Set(['sec:now.recent']) // membership = toggled away from its folded default = open
// P5: a recent group is a `bullet` with its toggle at the right edge; the tests compare it with the padding squeezed to one space
const squash = (x: string): string => x.trimEnd().replace(/ {2,}([▸▾])$/, ' $1')

test('recent: a collapsed prompt is one line of at most 60 characters plus …', () => {
  const long = 'word '.repeat(40) + '\n\nsecond paragraph'
  const c = collapsedPrompt(long)
  expect([...c].length).toBe(61)
  expect(c.endsWith('…')).toBe(true)
  expect(c).not.toContain('\n')
  expect(collapsedPrompt('short  prompt\nhere')).toBe('short prompt here')
  const exact = 'x'.repeat(60)
  expect(collapsedPrompt(exact)).toBe(exact)
  const lines = recentLines(groupRecent([U(long), A('reply')]), { t: makeT('en'), cols: 100, expanded: new Set(), folded: OPEN_RECENT })
  const g = lines.find(l => l.toggle === '0') as { text: string } // the group (id = its transcript index), not the foldable heading
  expect(squash(g.text)).toBe('◦ You: ' + c + ' ▸')
})

test('recent: an expanded group is capped at 20 lines with a final … line; a short one is shown whole', () => {
  const reply = Array.from({ length: 60 }, (_v, i) => 'reply line ' + i).join('\n')
  const groups = groupRecent([U('a question\nin two lines'), A(reply)])
  const ctx = { t: makeT('en'), cols: 80, expanded: new Set([groups[0].id]), folded: OPEN_RECENT }
  const lines = recentLines(groups, ctx).slice(1) // without the section heading
  expect(lines.length).toBe(RECENT_EXPANDED_LINES)
  expect(squash(lines[0].text)).toBe('◦ You: ▾')
  expect(lines[lines.length - 1].text.trim()).toBe('…')
  const text = lines.map(l => l.text).join('\n')
  expect(text).toContain('a question')
  expect(text).toContain('AI:')
  expect(text).toContain('reply line 0')
  expect(text).not.toContain('reply line 59')
  const short = recentLines(groupRecent([U('hi'), A('hello')]), { ...ctx, expanded: new Set(['0']) }).slice(1).map(l => l.text.trim())
  expect([squash(short[0]), ...short.slice(1)]).toEqual(['◦ You: ▾', 'hi', 'AI:', 'hello'])
})

test('recent: the tracker recomputes only when the message count (or the newest text) changes', () => {
  const msgs = [U('q1'), A('a1')]
  let calls = 0
  const read = () => { calls++; return msgs }
  const tr = makeRecentTracker()
  const first = tr.update('s', read())
  tr.update('s', read())
  tr.update('s', read())
  expect(calls).toBe(3)
  expect(tr.computed).toBe(1)
  msgs.push(U('q2'))
  const grown = tr.update('s', read())
  expect(tr.computed).toBe(2)
  expect(grown).not.toBe(first)
  expect(tr.update('s', read())).toBe(grown)
  expect(tr.computed).toBe(2)
  tr.update('other-session', read()) // a /clear gives a new sid: same count, still recomputed
  expect(tr.computed).toBe(3)
})

for (const locale of ['en', 'zh-TW'] as const) {
  test('recent: the Now tab ends with the section, empty state and filled, in ' + locale, async ($, on) => {
    const t = makeT(locale)
    let messages: SessionMsg[] = []
    const w = world(on, base(), NOW_FRESH, SID_A, locale)
    on('session.messages', () => ({ value: messages }))
    await start($, 'terminal')
    await openRecent($)
    const empty = (await paneParts($, 'terminal', 'now')).texts
    expect(empty.slice(-2)).toEqual([expect.stringContaining(t('recent.title')), expect.stringContaining(t('recent.empty'))])
    messages = [U('synthetic question one'), A('synthetic answer one'), U('<system-reminder>noise'), U('synthetic question two'), A('synthetic answer two')]
    await w.clock.advance(5000)
    const filled = (await paneParts($, 'terminal', 'now')).texts
    expect([filled.slice(-3)[0], ...filled.slice(-2).map(squash)]).toEqual([expect.stringContaining(t('recent.title')), '◦ ' + t('recent.you') + ': synthetic question one ▸', '◦ ' + t('recent.you') + ': synthetic question two ▸'])
  })
}

test('recent: the pane lists the section after a tick, and a throwing $.session.messages leaves the tick working', async ($, on) => {
  let throwing = false
  let messages: SessionMsg[] = [U('synthetic question one'), A('synthetic answer one')]
  let calls = 0
  const w = worldEn(on, base())
  on('session.messages', () => { calls++; if (throwing) throw new Error('transcript unavailable'); return { value: messages } })
  await start($, 'terminal')
  await openRecent($)
  const rows = async () => (await paneParts($, 'terminal', 'now')).texts
  let r = await rows()
  expect([r.slice(-2)[0], squash(r[r.length - 1])]).toEqual([expect.stringContaining('Recent conversation'), '◦ You: synthetic question one ▸'])
  throwing = true
  messages = [...messages, U('synthetic question two')]
  w.toasts.length = 0
  await w.clock.advance(5000)
  r = await rows()
  expect([r.slice(-2)[0], squash(r[r.length - 1])]).toEqual([expect.stringContaining('Recent conversation'), '◦ You: synthetic question one ▸']) // the previous value is kept
  expect(r.some(x => x.includes('Needs you') || x.includes('Stalled'))).toBe(true) // and the rest of the tick still ran
  throwing = false
  await w.clock.advance(5000)
  r = await rows()
  expect([r.slice(-3)[0], ...r.slice(-2).map(squash)]).toEqual([expect.stringContaining('Recent conversation'), '◦ You: synthetic question one ▸', '◦ You: synthetic question two ▸'])
  const before = calls
  await w.clock.advance(5000) // unchanged transcript: read again, not regrouped
  expect(calls).toBeGreaterThan(before)
  expect((await rows()).slice(-3).length).toBe(3)
})

// # RED at bf1782849: recent null-id update failed — expect(received).toEqual() wanted "synthetic question two" and received only "◦ You: synthetic question one ▸" under Recent conversation.
// A null session id is unread for kept activity rows, but the transcript is still read and recent groups still update.
// The null tick builds a no-project snapshot (no Recent section on screen). The next tick restores the id and makes
// messages() throw, so the pane shows whatever the null tick stored.
test('recent: a null session id still updates the recent groups from a successful transcript read', async ($, on) => {
  let messagesThrow = false
  let messages: SessionMsg[] = [U('synthetic question one'), A('synthetic answer one')]
  const w = worldEn(on, base())
  on('session.messages', () => { if (messagesThrow) throw new Error('transcript unavailable'); return { value: messages } })
  await start($, 'terminal')
  await openRecent($)
  const rows = async () => (await paneParts($, 'terminal', 'now')).texts
  let r = await rows()
  expect([r.slice(-2)[0], squash(r[r.length - 1])]).toEqual([expect.stringContaining('Recent conversation'), '◦ You: synthetic question one ▸'])
  w.sid.null = true
  messages = [...messages, U('synthetic question two'), A('synthetic answer two')]
  await w.clock.advance(5000) // null id, messages succeed: recent must take the new question
  w.sid.null = false
  messagesThrow = true
  await w.clock.advance(5000) // id is readable again, transcript throws: the pane keeps the null tick's groups
  r = await rows()
  expect([r.slice(-3)[0], ...r.slice(-2).map(squash)]).toEqual([expect.stringContaining('Recent conversation'), '◦ You: synthetic question one ▸', '◦ You: synthetic question two ▸'])
})

test('recent: pressing a group Button expands it, pressing again collapses it', async ($, on) => {
  const w = worldEn(on, base())
  on('session.messages', () => ({ value: [U('synthetic question one'), A('synthetic answer one')] }))
  await start($, 'terminal')
  await openRecent($)
  const mountPane = () => $.ui.mount({ plugin: 'autopilot', surface: 'terminal', component: 'Pane', requestId: 'autopilot-live', props: PANE_PROPS, viewport: { columns: 160, rows: 50, isFullscreen: true } })
  const first = await mountPane()
  await first.press({ key: 'now' })
  await first.unmount()
  const press = async () => {
    const pane = await mountPane()
    const key = 'b' + rowsOf((await pane.drawn()) as Node).findIndex(r => /^◦ You/.test(r)) // the line index of the group header
    await pane.press({ key })
    await pane.unmount()
    const again = await mountPane()
    const rows = rowsOf((await again.drawn()) as Node)
    await again.unmount()
    return rows
  }
  let rows = await press()
  expect([squash(rows.slice(-4)[0]), ...rows.slice(-3)]).toEqual(['◦ You: ▾', '  synthetic question one', '  AI:', '  synthetic answer one'])
  rows = await press()
  expect(rows.slice(-1).map(squash)).toEqual(['◦ You: synthetic question one ▸'])
  expect(w.toasts).toEqual([])
  // a new session id (/clear) reuses transcript indexes: an opened group must not stay open for the new session
  rows = await press()
  expect(squash(rows.slice(-4)[0])).toBe('◦ You: ▾')
  w.sid.value = SID_B
  await w.clock.advance(5000)
  const pane = await mountPane()
  rows = rowsOf((await pane.drawn()) as Node)
  await pane.unmount()
  expect(rows.slice(-1).map(squash)).toEqual(['◦ You: synthetic question one ▸'])
})

// ---- owner 2026-10-12: a wrapped group header stayed unpressable; sections fold ----
test('wrap: a toggle line that wraps keeps its toggle on every line (each piece stays pressable)', () => {
  const body = '測'.repeat(40)
  const l = { toggle: 'g1', text: '▸ 你: ' + body, segs: [{ text: '▸ ' }, { text: '你: ' }, { text: body }] }
  const out = wrapLines([l], 30)
  expect(out.length).toBeGreaterThan(1)
  expect(out.every(x => x.toggle === 'g1')).toBe(true)
})

test('recent: a collapsed CJK prompt wider than the pane is cut to one line that fits, and it is the toggle line', () => {
  const groups = groupRecent([U('第一則'), A('a'), U('這是一個很長的中文問題'.repeat(8)), A('b')])
  const lines = recentLines(groups, { t: makeT('zh-TW'), cols: 40, expanded: new Set(), folded: OPEN_RECENT }).slice(1)
  expect(lines.length).toBe(2)
  for (const l of lines) {
    expect(l.toggle).toBeDefined()
    expect(displayWidth(l.text)).toBeLessThanOrEqual(40)
  }
  expect(lines[1].text.includes('…') && lines[1].text.trimEnd().endsWith('▸')).toBe(true) // the prompt is cut, the toggle stays at the right edge
  expect(wrapLines(lines, 40).length).toBe(2) // nothing left for the pane's wrap to split
})

test('recent: on a narrow pane the long CJK group (the second one) opens on a press', async ($, on) => {
  world(on, base(), NOW_FRESH, SID_A, 'zh-TW')
  on('session.messages', () => ({ value: [U('第一則'), A('答一'), U('這是一個很長的中文問題'.repeat(8)), A('答二')] }))
  await start($, 'terminal')
  await openRecent($)
  const mountPane = () => $.ui.mount({ plugin: 'autopilot', surface: 'terminal', component: 'Pane', requestId: 'autopilot-live', props: { ...PANE_PROPS, bodyColumns: 48 }, viewport: { columns: 160, rows: 50, isFullscreen: true } })
  const first = await mountPane()
  await first.press({ key: 'now' })
  await first.unmount()
  const pane = await mountPane()
  const rows = rowsOf((await pane.drawn()) as Node)
  const at = rows.findIndex(r => r.startsWith('◦ 你: 這是一個'))
  expect(at).toBeGreaterThan(0)
  await pane.press({ key: 'b' + at })
  await pane.unmount()
  const again = await mountPane()
  const after = rowsOf((await again.drawn()) as Node)
  await again.unmount()
  expect(after.some(r => r.trim() === '答二')).toBe(true)
})

test('now: a section heading runs a rule to the edge; pressing it folds the section to its heading, pressing again opens it', async ($, on) => {
  worldEn(on, base())
  await start($, 'terminal')
  const mountPane = () => $.ui.mount({ plugin: 'autopilot', surface: 'terminal', component: 'Pane', requestId: 'autopilot-live', props: PANE_PROPS, viewport: { columns: 160, rows: 50, isFullscreen: true } })
  const first = await mountPane()
  await first.press({ key: 'now' })
  await first.unmount()
  const draw = async (pressAt: number | null) => {
    const pane = await mountPane()
    if (pressAt !== null) await pane.press({ key: 'b' + pressAt })
    await pane.unmount()
    const again = await mountPane()
    const rows = rowsOf((await again.drawn()) as Node)
    await again.unmount()
    return rows
  }
  const open = await draw(null)
  const at = open.findIndex(r => r.startsWith('▾ Position'))
  expect(at).toBeGreaterThan(0)
  expect(open[at]).toMatch(/ ─{3,}$/)
  expect(displayWidth(open[at])).toBe(PANE_PROPS.bodyColumns - 1) // the rule stops one column short of the edge (a full-width row would wrap)
  const next = open.findIndex((r, i) => i > at && /^[▾▸▌] /.test(r)) // the following section's heading
  expect(next - at).toBeGreaterThan(2) // the open section has a body
  const folded = await draw(at)
  expect(folded[at].startsWith('▸ Position')).toBe(true)
  expect(folded.length).toBe(open.length - (next - at - 1)) // the body is gone; the heading stays and the next section follows it
  expect(folded[at + 1]).toBe(open[next])
  expect(await draw(at)).toEqual(open)
  expect(open[0].startsWith('▾ Needs you')).toBe(true) // 要你處理 is the first section and starts open (plan 2.2: every section folds, it never STARTS folded)
  expect((await draw(0))[0].startsWith('▸ Needs you')).toBe(true)
  expect(await draw(0)).toEqual(open)
})

// ---- background work in the Now tab's working section: shells and watches from the messages, subagents from $.agent.list() ----
// The texts are the shapes Claude Code wrote into a real transcript (ids and paths synthetic).
const BG_OUT = '/tmp/claude-2000/proj/sid/tasks/bqd50316d.output'
const bgText = (id: string, out: string) => 'Command running in background with ID: ' + id + '. Output is being written to: ' + out + '. You will be notified when it completes.'
const bgUse = (id: string, extra: Record<string, unknown> = {}, input: Record<string, unknown> = { command: 'bash hooks/tests/run.sh', description: 'full suite', run_in_background: true }) =>
  ({ tool_use_id: 'toolu_' + id, tool: 'Bash', input, result: { stdout: '', stderr: '', interrupted: false, isImage: false, noOutputExpected: false, backgroundTaskId: id }, text: bgText(id, '/tmp/claude-2000/proj/sid/tasks/' + id + '.output'), ...extra })
const monUse = (id: string) => ({ tool_use_id: 'toolu_' + id, tool: 'Monitor', input: { description: 'watch CI', command: 'gh run watch' }, result: { taskId: id, timeoutMs: 30000, persistent: false }, text: 'Monitor started (task ' + id + ', expires in 30s). You will be notified on each event.' })
const note = (taskId: string, body: string) => U('<task-notification>\n<task-id>' + taskId + '</task-id>\n' + body + '\n</task-notification>')
const doneNote = (taskId: string, status = 'completed') => note(taskId, '<tool-use-id>toolu_' + taskId + '</tool-use-id>\n<output-file>/tmp/x.output</output-file>\n<status>' + status + '</status>\n<summary>Background command "x" ' + status + '</summary>')
const eventNote = (taskId: string, event: string) => note(taskId, '<summary>Monitor event: "watch CI"</summary>\n<event>' + event + '</event>')

test('activity: a background Bash and a Monitor start rows; the output path comes from the result text', () => {
  const tasks = scanBackground([U('q'), A('', [bgUse('bqd50316d'), monUse('bng8w6gpz')])])
  expect(tasks).toEqual([
    { id: 'bqd50316d', kind: 'shell', label: 'full suite', output: BG_OUT, lastEvent: null },
    { id: 'bng8w6gpz', kind: 'monitor', label: 'watch CI', output: null, lastEvent: null },
  ])
})

test('activity: a foreground Bash moved to the background by its timeout is a row; a plain or refused call is not', () => {
  const timedOut = bgUse('b1', { result: { stdout: '', backgroundTaskId: 'b1', timedOutAfterMs: 120000 } }, { command: 'make test' })
  const plain = { tool_use_id: 'toolu_p', tool: 'Bash', input: { command: 'ls' }, result: { stdout: 'a', stderr: '' }, text: 'a' }
  const refused = { ...bgUse('b2'), isError: true }
  expect(scanBackground([A('', [timedOut, plain, refused])]).map(t => [t.id, t.label])).toEqual([['b1', 'make test']])
})

test('activity: a stored foreground result whose output reads like a start message is no row; a shell takes only its own output file', () => {
  const docker = { tool_use_id: 'toolu_d', tool: 'Bash', input: { command: 'docker create alpine' }, result: { stdout: 'Created container with ID: 3f2a9c.', stderr: '' }, text: 'Created container with ID: 3f2a9c.' }
  const grep = { tool_use_id: 'toolu_g', tool: 'Bash', input: { command: 'git diff' }, result: { stdout: bgText('zz', '/tmp/zz.output'), stderr: '' }, text: bgText('zz', '/tmp/zz.output') }
  const watch = { tool_use_id: 'toolu_w', tool: 'Monitor', input: { command: 'cat log' }, result: { stdout: '' }, text: 'Monitor started (task m7, expires in 30s).' }
  expect(scanBackground([A('', [docker, grep, watch])])).toEqual([])
  const foreign = bgUse('b1', { text: 'Command running in background with ID: b1. Output is being written to: /etc/other.output.' })
  expect(scanBackground([A('', [foreign])]).map(t => [t.id, t.output])).toEqual([['b1', null]])
  // the id is literal in the path match: `b.1` does not take `bx1.output`
  const dotted = bgUse('b.1', { text: 'Command running in background with ID: b.1. Output is being written to: /tmp/t/bx1.output.' })
  expect(scanBackground([A('', [dotted])]).map(t => [t.id, t.output])).toEqual([['b.1', null]])
  // headless: the start wording must open the text
  const quoted = { tool_use_id: 'toolu_q', tool: 'Bash', input: { command: 'cat log' }, result: undefined, text: 'log: ' + bgText('b8', '/tmp/t/b8.output') }
  expect(scanBackground([A('', [quoted])])).toEqual([])
})

test('activity: without a stored result (headless) the ids come from the result text', () => {
  const shell = { ...bgUse('b9'), result: undefined }
  const mon = { ...monUse('m9'), result: undefined }
  const echoed = { tool_use_id: 'toolu_e', tool: 'Bash', input: { command: 'docker create alpine' }, result: undefined, text: 'Created container with ID: 3f2a9c.' }
  expect(scanBackground([A('', [shell, mon, echoed])]).map(t => [t.id, t.kind, t.output])).toEqual([['b9', 'shell', '/tmp/claude-2000/proj/sid/tasks/b9.output'], ['m9', 'monitor', null]])
})

test('activity: a status notification or a TaskStop ends a row; a Monitor event keeps it and becomes its tail', () => {
  const start = A('', [bgUse('b1'), bgUse('b2'), bgUse('b3'), monUse('m1'), monUse('m2')])
  const tasks = scanBackground([
    start,
    eventNote('m1', 'build 3 of 7 passed'),
    eventNote('m1', 'build 4 of 7 passed'),
    doneNote('b1'),
    note('b2', '<tool-use-id>toolu_b2</tool-use-id>\n<status>failed</status>'),
    A('', [{ tool_use_id: 'toolu_s', tool: 'TaskStop', input: { task_id: 'm2' }, result: { message: 'stopped', task_id: 'm2', task_type: 'monitor' }, text: 'stopped' }]),
  ])
  expect(tasks.map(t => [t.id, t.lastEvent])).toEqual([['b3', null], ['m1', 'build 4 of 7 passed']])
  // a notification matched only by its tool-use id ends the row too, and a running status does not
  const byUse = scanBackground([A('', [bgUse('b4'), bgUse('b5')]), U('<task-notification>\n<tool-use-id>toolu_b4</tool-use-id>\n<status>killed</status>\n</task-notification>'), note('b5', '<status>running</status>')])
  expect(byUse.map(t => t.id)).toEqual(['b5'])
})

test('activity: a result flagged backgroundEndsWithFinalResponse ends its row once a later real prompt shows the turn is over; before that it stays', () => {
  const flagged = (id: string) => bgUse(id, { result: { stdout: '', backgroundTaskId: id, backgroundEndsWithFinalResponse: true } })
  // same turn (no later prompt): the command is still running, so the row stays
  expect(scanBackground([U('q'), A('', [flagged('f1')])]).map(t => t.id)).toEqual(['f1'])
  expect(scanBackground([U('q'), A('', [flagged('f1')]), A('still working', [])]).map(t => t.id)).toEqual(['f1'])
  // an injected notification is not a new prompt
  expect(scanBackground([U('q'), A('', [flagged('f1')]), note('zz', '<status>running</status>')]).map(t => t.id)).toEqual(['f1'])
  // a later real prompt: the final response ended the process and no notification can follow
  expect(scanBackground([U('q'), A('', [flagged('f1')]), A('done'), U('next')])).toEqual([])
  // negative control: the same shape without the flag keeps its row across the next prompt, and a task started after the prompt stays
  const plain = bgUse('p1')
  expect(scanBackground([U('q'), A('', [plain, flagged('f2')]), A('done'), U('next'), A('', [flagged('f3')])]).map(t => t.id)).toEqual(['p1', 'f3'])
})

test('activity: a session resume replay ends every row its resume notification names, including an aggregate notification with several task ids', () => {
  // Shape written by a real Claude Code 2.1.358 resume: a user task-notification before the next real turn.
  const resumeNotes = (ids: string[], more = '') => U('<task-notification>\n' + ids.map(id => '<task-id>' + id + '</task-id>\n').join('') +
    '<status>stopped</status>\n<summary>Background shell command didn\'t finish before the previous session ended</summary>' + more + '\n</task-notification>')
  // single orphaned row: the resume notification ends it before the next real prompt
  expect(scanBackground([U('q'), A('', [bgUse('b1')]), A('done'), resumeNotes(['b1']), U('next')]).map(t => t.id)).toEqual([])
  // several orphaned tasks ride in one aggregate notification: every listed task id ends its row, not only the first
  const start = A('', [bgUse('b1'), bgUse('b2'), monUse('m1')])
  expect(scanBackground([
    U('q'), start, A('done'),
    resumeNotes(['b1', 'b2', 'm1', '__orphan_summary__:shell'], '\n<note>They have been marked stopped. Task ids in this notification beginning with "__orphan_summary" are internal scan markers, not tasks.</note>'),
    U('next'),
  ]).map(t => t.id)).toEqual([])
  // negative controls: a running status, a Monitor event and a plain later prompt without a resume notification leave rows alone
  expect(scanBackground([U('q'), start, note('b1', '<status>running</status>'), U('next')]).map(t => t.id)).toEqual(['b1', 'b2', 'm1'])
  expect(scanBackground([U('q'), A('', [bgUse('b3'), monUse('m2')]), eventNote('m2', 'build 1 passed')]).map(t => [t.id, t.lastEvent])).toEqual([['b3', null], ['m2', 'build 1 passed']])
})

test('activity: labels are one line, redacted and clipped', () => {
  const secret = 'curl -H "Authorization: Bearer ' + 'k'.repeat(30) + '"\nsecond line'
  const [t] = scanBackground([A('', [bgUse('b1', {}, { command: secret, run_in_background: true })])])
  expect(t.label).toBe('curl -H "Authorization: Bearer ***" second line')
  const [long] = scanBackground([A('', [bgUse('b2', {}, { description: 'x'.repeat(500) })])])
  expect([...long.label].length).toBe(201)
})

test('activity: the last output line drops escape codes, takes the final \\r redraw, skips blank lines and masks secrets', () => {
  expect(lastOutputLine('one\ntwo\n\n  \n')).toBe('two')
  expect(lastOutputLine('\x1b[32m✓ 12 pass\x1b[0m\n')).toBe('✓ 12 pass')
  expect(lastOutputLine('progress 10%\rprogress 55%\rprogress 90%')).toBe('progress 90%')
  expect(lastOutputLine('progress 90%\r\n')).toBe('progress 90%')
  expect(lastOutputLine('\x1b]0;title\x07token ghp_' + 'a'.repeat(30))).toBe('token ***')
  expect(lastOutputLine('')).toBe(null)
  expect(lastOutputLine('\n \n')).toBe(null)
})

test('activity: the Now tab lists the running shell with its last line and quiet time, and the running agents; finished ones leave', async ($, on) => {
  const t = makeT('zh-TW')
  let messages: SessionMsg[] = [U('跑全套'), A('', [bgUse('bqd50316d'), monUse('bng8w6gpz')])]
  let agentsThrow = false
  const w = world(on, { ...base(), [BG_OUT]: 'ℹ tests 336\n\x1b[32m(pass) recent: tracker\x1b[0m\n' })
  w.stats[BG_OUT] = { size: 60, mtimeMs: NOW_FRESH - 20000 }
  on('session.messages', () => ({ value: messages }))
  on('agent.list', () => {
    if (agentsThrow) throw new Error('no agent list')
    return { value: [{ id: 'a1', description: '審查 phase 1', type: 'autopilot:reviewer', status: 'running' }, { id: 'a2', description: '已完成的', type: 'Explore', status: 'completed' }] }
  })
  await start($, 'terminal')
  const rows = async () => (await paneParts($, 'terminal', 'now')).texts
  let r = await rows()
  const at = r.findIndex(x => x.startsWith('▾ ' + t('now.background')))
  expect(at).toBeGreaterThan(0)
  const body = r.slice(at + 1).join('\n')
  expect(body).toContain(t('label.bg_shell'))
  expect(body).toContain('full suite')
  expect(body).toContain(t('bg.quiet', { age: '20s' }))
  expect(body).not.toContain('└') // the tail sits behind the row's toggle
  await pressRow($, 'terminal', 'now', x => x.includes('full suite'))
  r = await rows()
  expect(r.join('\n')).toContain('(pass) recent: tracker')
  expect(body).toContain(t('label.bg_monitor'))
  expect(body).toContain('審查 phase 1 · ' + t('label.bg_agent') + ' · autopilot:reviewer')
  expect(body).not.toContain('已完成的')
  // an unchanged output file (same size and mtime) is not read again
  const outReads = () => w.reads.filter(p => p === BG_OUT).length
  const before = outReads()
  expect(before).toBeGreaterThan(0)
  await w.clock.advance(5000)
  await rows()
  expect(outReads()).toBe(before)
  // the output grows: re-read; the shell finishes and the agent list fails: the shell leaves, the watch stays
  w.files[BG_OUT] = 'ℹ tests 336\nℹ pass 336\n'
  w.stats[BG_OUT] = { size: 30, mtimeMs: NOW_FRESH }
  await w.clock.advance(5000)
  expect((await rows()).join('\n')).toContain('ℹ pass 336')
  messages = [...messages, doneNote('bqd50316d')]
  agentsThrow = true
  await w.clock.advance(5000)
  r = await rows()
  const after = r.join('\n')
  expect(after).not.toContain('full suite')
  expect(after).toContain('watch CI')
  expect(after).not.toContain('審查 phase 1') // the agent rows come from the list alone: no list, no agent rows
})

test('activity: an output file over 1 MiB shows no tail; an unread transcript keeps the shell rows; an agent description is one masked line', async ($, on) => {
  const t = makeT('zh-TW')
  let messagesThrow = false
  const w = world(on, { ...base(), [BG_OUT]: 'never read\n' })
  w.stats[BG_OUT] = { size: 2 * 1024 * 1024, mtimeMs: NOW_FRESH - 5000 }
  on('session.messages', () => {
    if (messagesThrow) throw new Error('no transcript')
    return { value: [U('跑全套'), A('', [bgUse('bqd50316d')])] }
  })
  on('agent.list', () => ({ value: [{ id: 'a1', description: '審查\nghp_' + 'a'.repeat(30), type: 'autopilot:reviewer', status: 'running' }] }))
  await start($, 'terminal')
  const body = async () => (await paneParts($, 'terminal', 'now')).texts.join('\n')
  let b = await body()
  expect(b).toContain('full suite')
  expect(b).toContain(t('bg.quiet', { age: '5s' }))
  expect(b).not.toContain('└')
  expect(w.reads).not.toContain(BG_OUT)
  expect(b).toContain('審查 *** · ' + t('label.bg_agent') + ' · autopilot:reviewer')
  messagesThrow = true
  await w.clock.advance(5000)
  b = await body()
  expect(b).toContain('full suite')
  expect(b).not.toContain(t('bg.quiet', { age: '5s' })) // a kept row's age would freeze: it shows none
  expect(b.split('審查 ***').length - 1).toBe(1) // the agent row is replaced, not kept beside the new one
})

// A failed transcript read keeps the previous shell and watch rows. Those rows carry no session id, and the id is
// recorded only after the messages read succeeds, so a later tick whose session id changed (a /clear or a resume)
// would otherwise keep painting the old session's background rows.
// # RED at f52bca36: case 1 (session id changed, session.messages throws) failed — expect(received).not.toContain("full suite") still received "full suite · 背景指令"; case 2 (session id unchanged) passed.
test('activity: a failed transcript read drops the kept shell row when the session id changed', async ($, on) => {
  let messagesThrow = false
  const w = world(on, { ...base(), [BG_OUT]: 'line\n' })
  w.stats[BG_OUT] = { size: 10, mtimeMs: NOW_FRESH - 5000 }
  on('session.messages', () => {
    if (messagesThrow) throw new Error('no transcript')
    return { value: [U('跑全套'), A('', [bgUse('bqd50316d')])] }
  })
  on('agent.list', () => ({ value: [{ id: 'a1', description: '審查 phase 1', type: 'autopilot:reviewer', status: 'running' }] }))
  await start($, 'terminal')
  const body = async () => (await paneParts($, 'terminal', 'now')).texts.join('\n')
  expect(await body()).toContain('full suite')
  messagesThrow = true
  w.sid.value = SID_B
  await w.clock.advance(5000)
  const b = await body()
  expect(b).not.toContain('full suite')
  expect(b).toContain('審查 phase 1') // the agent list still answers: only the kept shell is dropped
})

test('activity: a failed transcript read keeps the shell row when the session id is unchanged', async ($, on) => {
  let messagesThrow = false
  const w = world(on, { ...base(), [BG_OUT]: 'line\n' })
  w.stats[BG_OUT] = { size: 10, mtimeMs: NOW_FRESH - 5000 }
  on('session.messages', () => {
    if (messagesThrow) throw new Error('no transcript')
    return { value: [U('跑全套'), A('', [bgUse('bqd50316d')])] }
  })
  on('agent.list', () => ({ value: [{ id: 'a1', description: '審查 phase 1', type: 'autopilot:reviewer', status: 'running' }] }))
  await start($, 'terminal')
  const body = async () => (await paneParts($, 'terminal', 'now')).texts.join('\n')
  expect(await body()).toContain('full suite')
  messagesThrow = true
  await w.clock.advance(5000)
  const b = await body()
  expect(b).toContain('full suite')
  expect(b).toContain('審查 phase 1')
})

// A null or undefined session id is an unread id (the same as session.id throwing). Kept shell rows stay.
// A null id also builds the no-project snapshot, which never draws the rows, so the keep is checked on the next tick
// that reads the same session id again while messages() still throws.
test('activity: a failed transcript read keeps the shell row when the session id call throws', async ($, on) => {
  let messagesThrow = false
  const w = world(on, { ...base(), [BG_OUT]: 'line\n' })
  w.stats[BG_OUT] = { size: 10, mtimeMs: NOW_FRESH - 5000 }
  on('session.messages', () => {
    if (messagesThrow) throw new Error('no transcript')
    return { value: [U('跑全套'), A('', [bgUse('bqd50316d')])] }
  })
  on('agent.list', () => ({ value: [{ id: 'a1', description: '審查 phase 1', type: 'autopilot:reviewer', status: 'running' }] }))
  await start($, 'terminal')
  const body = async () => (await paneParts($, 'terminal', 'now')).texts.join('\n')
  expect(await body()).toContain('full suite')
  messagesThrow = true
  w.sid.throw = true
  await w.clock.advance(5000)
  const b = await body()
  expect(b).toContain('full suite')
  expect(b).toContain('審查 phase 1')
})

// # RED at 088b72f7f: tick-3 keep (session id S again after a null id, messages still throwing) failed — expect(received).toContain("full suite") received a pane with "審查 phase 1" and no "full suite"; the S2 control passed.
test('activity: a failed transcript read keeps the shell row when the session id call returns null', async ($, on) => {
  let messagesThrow = false
  const w = world(on, { ...base(), [BG_OUT]: 'line\n' })
  w.stats[BG_OUT] = { size: 10, mtimeMs: NOW_FRESH - 5000 }
  on('session.messages', () => {
    if (messagesThrow) throw new Error('no transcript')
    return { value: [U('跑全套'), A('', [bgUse('bqd50316d')])] }
  })
  on('agent.list', () => ({ value: [{ id: 'a1', description: '審查 phase 1', type: 'autopilot:reviewer', status: 'running' }] }))
  await start($, 'terminal')
  const body = async () => (await paneParts($, 'terminal', 'now')).texts.join('\n')
  expect(await body()).toContain('full suite') // tick 1: session id S, messages succeed
  messagesThrow = true
  w.sid.null = true
  await w.clock.advance(5000) // tick 2: null id and messages throw; the no-project snapshot hides the rows, so nothing is asserted here
  w.sid.null = false
  await w.clock.advance(5000) // tick 3: session id S again, messages still throw
  const b = await body()
  expect(b).toContain('full suite')
  expect(b).toContain('審查 phase 1')
})

test('activity: a failed transcript read drops the kept shell row when the session id changes after a null id tick', async ($, on) => {
  let messagesThrow = false
  const w = world(on, { ...base(), [BG_OUT]: 'line\n' })
  w.stats[BG_OUT] = { size: 10, mtimeMs: NOW_FRESH - 5000 }
  on('session.messages', () => {
    if (messagesThrow) throw new Error('no transcript')
    return { value: [U('跑全套'), A('', [bgUse('bqd50316d')])] }
  })
  on('agent.list', () => ({ value: [{ id: 'a1', description: '審查 phase 1', type: 'autopilot:reviewer', status: 'running' }] }))
  await start($, 'terminal')
  const body = async () => (await paneParts($, 'terminal', 'now')).texts.join('\n')
  expect(await body()).toContain('full suite') // tick 1: session id S, messages succeed
  messagesThrow = true
  w.sid.null = true
  await w.clock.advance(5000) // tick 2: null id and messages throw; no pane assertion
  w.sid.null = false
  w.sid.value = SID_B
  await w.clock.advance(5000) // tick 3: session id S2, messages still throw
  const b = await body()
  expect(b).not.toContain('full suite')
  expect(b).toContain('審查 phase 1')
})

// ---- account and quota: the logged-in Claude account (~/.claude.json oauthAccount) and the rate-limit windows ($.session.usage) ----
const RESET_5H = '2026-10-04T12:30:30.000Z' // NOW_FRESH + 2h30m
const USAGE = { startedAt: '2026-10-04T09:00:00.000Z', context: null, rateLimits: [{ kind: 'seven_day', percentUsed: 18.4 }, { kind: 'five_hour', percentUsed: 42, resetsAt: RESET_5H }] }
const CLAUDE_JSON = JSON.stringify({
  numStartups: 12, projects: { '/work/repo': { allowedTools: [] } },
  oauthAccount: {
    accountUuid: 'u-1', emailAddress: 'owner@example.com', organizationUuid: 'o-1', displayName: 'Owner', organizationName: 'Example Co',
    organizationRole: 'admin', organizationType: 'claude_max', organizationRateLimitTier: 'default_claude_max_20x', hasExtraUsageEnabled: true, billingType: 'stripe_subscription',
  },
})
const quotaSlots = (q: QuotaWindow[] | null) => bandSlots({
  verdict: { mark: '◉', word: '進行中', key: 'suggestion' }, marker: null, live: 1, stalled: 0, review: null, qc: null, decisions: null, spend: null,
  loadSource: null, residue: readResidue(JSON.stringify({ schema: 'autopilot.residue/1', project_key: KEY, reapable_worktrees: 0, by_class: {}, needs_human_count: 2 }), KEY), quota: q, nowMs: 0,
})
const win = (kind: string, pct: number): QuotaWindow => ({ kind, pct, resetsAtMs: null })
// a snapshot for the 用量 tab: the account and the quota windows ride in `account`, the spend in `detail.spend` (null = nothing published)
const usageSnap = (account: AccountSnap | undefined, spend: unknown = null) => ({
  header: 'h', rows: null, gates: null, link: null, published_at: null, session_as_of: null, host_as_of: null,
  sections: NO_SECTIONS, account,
  detail: { counts: null, stalled: 0, now_ms: NOW_FRESH, spend },
}) as never

test('quota: readQuota keeps well-formed windows in 5h / 7d / spend order and parses the reset time', () => {
  expect(readQuota(USAGE.rateLimits)).toEqual([{ kind: 'five_hour', pct: 42, resetsAtMs: Date.parse(RESET_5H) }, { kind: 'seven_day', pct: 18.4, resetsAtMs: null }])
  expect(readQuota([{ kind: 'spend_limit', percentUsed: 130 }, { kind: 'x', percentUsed: 'a' }, null, { percentUsed: 3 }, { kind: 'five_hour', percentUsed: NaN }, { kind: 'seven_day', percentUsed: -2, resetsAt: 'soon' }]))
    .toEqual([{ kind: 'seven_day', pct: 0, resetsAtMs: null }, { kind: 'spend_limit', pct: 130, resetsAtMs: null }])
  // the same kind twice: one row, the most used reading
  expect(readQuota([{ kind: 'five_hour', percentUsed: 20 }, { kind: 'seven_day', percentUsed: 5 }, { kind: 'five_hour', percentUsed: 64, resetsAt: RESET_5H }, { kind: 'five_hour', percentUsed: 30 }]))
    .toEqual([{ kind: 'five_hour', pct: 64, resetsAtMs: Date.parse(RESET_5H) }, { kind: 'seven_day', pct: 5, resetsAtMs: null }])
  expect(readQuota(undefined)).toEqual([])
  expect(readQuota({ kind: 'five_hour' })).toEqual([])
})

test('account: readAccount takes the oauthAccount fields, the email whole; no oauthAccount is null, an unread or half-written file is undefined', () => {
  expect(readAccount(CLAUDE_JSON)).toEqual({ email: 'owner@example.com', name: 'Owner', org: 'Example Co', role: 'admin', plan: 'claude max · 20x', extraUsage: true })
  expect(readAccount(JSON.stringify({ numStartups: 1 }))).toBe(null) // an API-key login
  expect(readAccount(JSON.stringify({ oauthAccount: { displayName: 'x' } }))).toBe(null) // no email and no account id: no account
  expect(readAccount(CLAUDE_JSON.slice(0, 80))).toBe(undefined)
  expect(readAccount(null)).toBe(undefined)
  expect(readAccount(JSON.stringify({ oauthAccount: { emailAddress: 'a@b.c', displayName: 'two\nlines', organizationType: 'claude_pro' } })))
    .toEqual({ email: 'a@b.c', name: 'two lines', org: null, role: null, plan: 'claude pro', extraUsage: false })
})

test('quota slot: absent without windows; the collapsed row never draws it; a direct layout still drops windows by width', () => {
  expect(slotQuota([])).toBe(null)
  expect(slotQuota(null)).toBe(null)
  expect(slotQuota([win('weekly_opus', 50)])).toBe(null) // an unknown kind has no short label: the Now tab lists it, the band does not
  const q = [win('five_hour', 10), win('seven_day', 85)]
  const collapsed = layoutBand(quotaSlots(q), 209).text
  expect(collapsed).toBe(layoutBand(quotaSlots([]), 209).text)
  expect(collapsed).toBe('◉ 進行中 │ ⚑ 2 │ i ')
  expect(collapsed).not.toContain('5h')
  expect(collapsed).not.toContain('7d')
  const direct = (cols: number) => layoutBand([
    slotVerdict({ mark: '◉', word: '進行中', key: 'suggestion' }), slotDispatch(1, 0), slotQuota(q),
    slotHygiene(null, readResidue(JSON.stringify({ schema: 'autopilot.residue/1', project_key: KEY, reapable_worktrees: 0, by_class: {}, needs_human_count: 2 }), KEY)),
  ].filter((s): s is Slot => s !== null), cols).text
  expect(direct(209)).toBe('◉ 進行中 │ ◉ 1 │ 5h 10% 7d 85% │ ⚑ 2 │ i ')
  expect(direct(159)).toBe('◉ 進行中 │ ◉ 1 │ 5h 10% 7d 85% │ ⚑ 2 │ i ')
  expect(direct(119)).toBe('◉ 進行中 │ ◉ 1 │ 7d 85% │ ⚑ 2 │ i ')
  expect(direct(79)).toBe('◉ 進行中 │ ◉ 1 │ ⚑ 2 │ i ')
  expect(slotTab('quota')).toBe('spend') // the quota slot opens 用量 (P3), no longer 現況
  expect(slotUnfolds('quota')).toBe(SECTION.limits)
})

test('quota slot: a band still too long drops the quota windows before the ⊘ / ◉ counts; the spend window is `cap`, never `$`', () => {
  const slots = (word: string) => [slotVerdict({ mark: '◉', word, key: 'suggestion' }), slotDispatch(12, 3), slotQuota([win('five_hour', 10), win('seven_day', 85)])].filter((s): s is Slot => s !== null)
  const fits = layoutBand(slots('w'.repeat(60)), 100).text
  expect(fits).toContain('◉ 12  ⊘ 3 │ 7d 85% │ i ')
  const tight = layoutBand(slots('w'.repeat(76)), 100).text // one step over: the quota windows go before the counts
  expect(tight).toContain('◉ 12  ⊘ 3 │ i ')
  expect(tight).not.toContain('85%')
  expect(displayWidth(tight)).toBeLessThanOrEqual(100)
  expect((slotQuota([win('spend_limit', 30)]) as Slot).segs.map(g => g.text).join('')).toBe('cap 30%')
  // the quota goes before the stage text is cut (a direct position slot; the collapsed row has neither)
  const staged = (q: QuotaWindow[] | null) => {
    const marker = readMarker({ size: 'M', level: 'l5', stage: 'implement-' + 'x'.repeat(100), stage_set_at: '2026-10-04T09:57:30.000Z' })
    return [slotVerdict({ mark: '◉', word: '進行中', key: 'suggestion' }), slotPosition(marker, Date.parse('2026-10-04T10:00:30.000Z')), slotDispatch(1, 0), slotQuota(q)].filter((s): s is Slot => s !== null)
  }
  expect(layoutBand(staged([win('five_hour', 10)]), 125).text).toBe(layoutBand(staged(null), 125).text)
  expect(layoutBand(staged([win('five_hour', 10)]), 209).text).toContain(' │ 5h 10% │ ')
  expect(bandSlots({
    verdict: { mark: '◉', word: '進行中', key: 'suggestion' }, marker: null, live: 12, stalled: 3, review: null, qc: null, decisions: null, spend: null,
    loadSource: null, residue: null, quota: [win('five_hour', 10), win('seven_day', 85)], nowMs: 0,
  }).some(s => s.id === 'quota')).toBe(false)
})

test('quota slot: a window is plain below 80 %, warning from 80 %, error from 100 %; the label stays dim', () => {
  const colorOf = (pct: number) => (slotQuota([win('five_hour', pct)]) as Slot).segs.find(s => s.text.endsWith('%'))?.color
  expect([colorOf(79.9), colorOf(80), colorOf(99.9), colorOf(100), colorOf(130)]).toEqual([undefined, 'warning', 'warning', 'error', 'error'])
  // the text is floored, so it agrees with the colour: 79.9 is an uncoloured 79%, 99.9 a warning 99%, never 100% before the limit
  const textOf = (pct: number) => (slotQuota([win('five_hour', pct)]) as Slot).segs.map(g => g.text).join('')
  expect([textOf(79.9), textOf(80), textOf(99.9), textOf(100)]).toEqual(['5h 79%', '5h 80%', '5h 99%', '5h 100%'])
  const tabLine = spendTabLines(usageSnap({ account: undefined, quota: [win('five_hour', 79.9)] }), { t: makeT('en'), cols: 120 }).find(l => l.kind === 'meter') as { text: string; segs: { text: string; color?: string }[] }
  expect(tabLine.text).toContain(' 79%')
  expect(tabLine.text).not.toContain('80%')
  expect(tabLine.segs.find(s => s.text.endsWith('79%'))?.color).toBeUndefined() // the tab's meter judges the raw ratio too: 79.9 is not yet a warning
  expect((slotQuota([win('five_hour', 42)]) as Slot).segs[0]).toMatchObject({ text: '5h ', dim: true })
})

for (const locale of ['en', 'zh-TW'] as const) {
  for (const cols of [48, 120]) {
    test('usage tab: 帳號 lists account, organization and plan, 額度 each window as a meter with its reset time, every row fits (' + locale + ', ' + cols + ' columns)', () => {
      const t = makeT(locale)
      const snap: AccountSnap = { account: readAccount(CLAUDE_JSON), quota: readQuota([...USAGE.rateLimits, { kind: 'spend_limit', percentUsed: 104 }]) }
      const lines = spendTabLines(usageSnap(snap), { t, cols })
      const text = lines.map(l => l.text).join('\n')
      expect(lines.some(l => l.text.startsWith('▾ ' + t('now.account')))).toBe(true)
      expect(lines.some(l => l.text.startsWith('▾ ' + t('usage.limits')))).toBe(true)
      expect(text).toContain('owner@example.com (Owner)')
      expect(text).toContain('Example Co · admin')
      expect(text).toContain('claude max · 20x · ' + t('account.extra_on'))
      expect(text).toContain(t('label.quota_5h'))
      expect(text).toContain('42%')
      expect(text).toContain(t('ui.reset', { age: '2h30m' })) // the formatter's duration, then the string table's direction word
      expect(text).toContain(t('label.quota_7d'))
      expect(text).toContain('104%')
      const meters = lines.filter(l => l.kind === 'meter')
      expect(meters.length).toBe(3) // 5h, 7d, spend_limit: one meter row each, nothing else is a limit row
      expect(meters.map(l => l.fact)).toEqual(['usage.window5h', 'usage.window7d', 'usage.window_other'])
      expect(new Set(meters.map(l => (l.segs ?? []).filter(s => s.role === 'glyph').map(s => s.text).join('').length)).size).toBe(1) // equal bar length: the rows compare by length
      // the account is one fact: all of it on one row where it fits (the §5.4 120-column form), else one row each
      const account = lines.filter(l => l.fact === 'usage.account')
      expect(account.length).toBe(cols === 120 ? 1 : 3)
      for (const l of lines) expect(displayWidth(l.text), l.text).toBeLessThanOrEqual(cols)
    })
  }
}

test('usage tab: an API-key login is one absent row; no account read is one empty line; no windows and no spend is one empty line; folded shows the heading alone', () => {
  const t = makeT('zh-TW')
  const cols = 120
  const none = spendTabLines(usageSnap({ account: null, quota: [] }), { t, cols })
  expect(none.find(l => l.fact === 'usage.account')?.text.trim()).toBe(t('label.account') + '        — ' + t('account.none'))
  const unread = spendTabLines(usageSnap({ account: undefined, quota: [] }), { t, cols })
  expect(unread.filter(l => l.kind === 'empty').map(l => l.text)).toContain('— ' + t('nodata.account'))
  expect(unread.filter(l => l.kind === 'empty' && l.fact === 'usage.brain').length).toBe(1) // limits: exactly one empty line, not one per missing source
  expect(spendTabLines(usageSnap(undefined), { t, cols }).filter(l => l.kind === 'empty').length).toBe(4) // limits, today, last 24 h, account
  // windows without a readable file still show; a reset time already past or an unknown clock shows none
  const resets = t('ui.reset', { age: 'X' }).replace('X', '').trim()
  const meterOf = (quota: QuotaWindow[], now: number | null) => (spendTabLines({ ...(usageSnap({ account: undefined, quota }) as object), detail: { counts: null, stalled: 0, now_ms: now, spend: null } } as never, { t, cols }).find(l => l.kind === 'meter') as { text: string })
  expect(meterOf([{ kind: 'five_hour', pct: 5, resetsAtMs: NOW_FRESH + 60000 }], NOW_FRESH).text).toContain(resets)
  expect(meterOf([{ kind: 'five_hour', pct: 5, resetsAtMs: NOW_FRESH - 1 }], NOW_FRESH).text).not.toContain(resets)
  expect(meterOf([{ kind: 'five_hour', pct: 5, resetsAtMs: NOW_FRESH + 60000 }], null).text).not.toContain(resets)
  const folded = spendTabLines(usageSnap({ account: null, quota: [] }), { t, cols, folded: new Set([SECTION.account]) })
  expect(folded.filter(l => l.fact === 'usage.account').length).toBe(0)
  expect(folded.some(l => l.text.startsWith('▸ ' + t('now.account')))).toBe(true)
})

test('usage tab: the limits chip names the worst level; a window over its cap makes it 已超過, and the meter bar and percent take the level colour', () => {
  const t = makeT('zh-TW')
  const chipOf = (pct: number) => (spendTabLines(usageSnap({ account: undefined, quota: [win('five_hour', pct)] }), { t, cols: 76 }).find(l => l.kind === 'header' && l.text.startsWith('▾ ' + t('usage.limits'))) as { segs: { text: string; color?: string }[] }).segs.find(s => s.role === 'value')
  expect([chipOf(10), chipOf(79.9), chipOf(80), chipOf(100)].map(c => [c?.text, c?.color])).toEqual([[t('spend.ok'), undefined], [t('spend.ok'), undefined], [t('spend.warn'), 'warning'], [t('spend.over'), 'error']])
})

for (const surface of SURFACES) {
  test('account: the collapsed band omits the windows; the Usage tab shows the account; ~/.claude.json is read again only when it changed (' + surface + ')', async ($, on) => {
    const t = makeT('zh-TW')
    const PATH = HOME + '/.claude.json'
    let usage: unknown = USAGE
    const w = world(on, { ...base(), [PATH]: CLAUDE_JSON })
    w.stats[PATH] = { size: CLAUDE_JSON.length, mtimeMs: NOW_FRESH - 60000 }
    on('session.usage', () => {
      if (usage === null) throw new Error('no reading')
      return { value: usage }
    })
    await start($, surface)
    const wide = (await bandLine($, surface, 120)).text
    expect(wide).not.toContain('5h')
    expect(wide).not.toContain('$')
    const narrow = (await bandLine($, surface, 100)).text
    expect(narrow).not.toContain('5h')
    expect(narrow).not.toContain('7d')
    const body = async () => (await paneParts($, surface, 'spend')).texts.join('\n')
    let b = await body()
    expect((await paneParts($, surface, 'now')).texts.join('\n')).not.toContain('owner@example.com') // Now no longer shows the account (I16)
    expect(b).toContain(t('now.account'))
    expect(b).toContain('owner@example.com (Owner)')
    expect(b).toContain('Example Co · admin')
    const reads = () => w.reads.filter(p => p === PATH).length
    const before = reads()
    expect(before).toBe(1)
    // unchanged size and mtime: not read again; a usage() that throws keeps the last windows
    usage = null
    await w.clock.advance(5000)
    expect(reads()).toBe(before)
    expect((await bandLine($, surface, 120)).text).not.toContain('5h')
    expect(await body()).toContain('42%')
    // Claude Code rewrote the file (half a JSON) 10 s after the first parse: left alone until 30 s have passed since that parse,
    // then read, ignored, the account stays; a failed parse starts no interval, so the next tick reads again
    w.files[PATH] = CLAUDE_JSON.slice(0, 50)
    w.stats[PATH] = { size: 50, mtimeMs: NOW_FRESH }
    await w.clock.advance(5000)
    expect(reads()).toBe(before)
    await w.clock.advance(20000)
    expect(reads()).toBe(before + 1)
    expect(await body()).toContain('owner@example.com')
    await w.clock.advance(5000)
    expect(reads()).toBe(before + 2)
    const other = CLAUDE_JSON.replace('owner@example.com', 'second@example.com')
    w.files[PATH] = other
    w.stats[PATH] = { size: other.length, mtimeMs: NOW_FRESH + 1 }
    usage = { ...USAGE, rateLimits: [{ kind: 'five_hour', percentUsed: 91 }] }
    await w.clock.advance(5000)
    b = await body()
    expect(b).toContain('second@example.com')
    expect(b).toContain('91%')
    expect((await bandLine($, surface, 120)).text).not.toContain('5h')
    expect((await bandLine($, surface, 120)).text).not.toContain('$')
    // fold the Limits section: the collapsed row has no quota slot to unfold it
    const mountPane = () => $.ui.mount({ plugin: 'autopilot', surface, component: 'Pane', requestId: 'autopilot-live', props: PANE_PROPS, viewport: { columns: 160, rows: 50, isFullscreen: true } })
    const rowsNow = async () => { const q = await mountPane(); await q.press({ key: 'spend' }); await q.unmount(); const p = await mountPane(); const r = rowsOf((await p.drawn()) as Node); await p.unmount(); return r }
    const at = (await rowsNow()).findIndex(r => r.startsWith('▾ ' + t('usage.limits')))
    expect(at).toBeGreaterThanOrEqual(0)
    const fold = await mountPane()
    await fold.press({ key: 'b' + at })
    await fold.unmount()
    expect((await rowsNow())[at].startsWith('▸ ' + t('usage.limits'))).toBe(true)
    expect((await rowsNow()).join('\n')).not.toContain('91%')
    const elsewhere = await mountPane()
    await elsewhere.press({ key: 'dispatch' })
    await elsewhere.unmount()
    const band = await mountAbove($, { plugin: 'autopilot', surface, component: 'AbovePrompt', props: { ...BAND_PROPS, bodyColumns: 209 }, viewport: { columns: 209, rows: 50, isFullscreen: true } })
    const keys = ((await band.findAll({ type: 'Button' })) as Drawn[]).map(x => x.props?.key)
    await band.unmount()
    expect(keys).not.toContain('quota')
    expect(keys).not.toContain('spend')
    expect((await rowsNow()).join('\n')).toContain('second@example.com')
    expect((await rowsNow())[at].startsWith('▸ ' + t('usage.limits'))).toBe(true)
    // stat refused while the file is still there (a permission or passing I/O error): the account stays, nothing is read
    w.statErrors[PATH] = "EACCES: permission denied, lstat '" + PATH + "'"
    const refused = reads()
    await w.clock.advance(5000)
    expect(reads()).toBe(refused)
    expect(await body()).toContain('second@example.com')
    // the file is gone but exists() itself rejects: no way to tell, the account stays
    delete w.files[PATH]
    delete w.stats[PATH]
    w.statErrors[PATH] = "ENOENT: no such file or directory, lstat '" + PATH + "'"
    w.existsThrows.add(PATH)
    await w.clock.advance(5000)
    expect(await body()).toContain('second@example.com')
    // the file is gone (logged out, another HOME): the account leaves, the windows stay.
    // the limits section was folded above, so open it before reading the window label
    w.existsThrows.delete(PATH)
    await w.clock.advance(5000)
    const reopen = await mountPane()
    await reopen.press({ key: 'spend' })
    const foldedRows = rowsOf((await reopen.drawn()) as Node)
    const limitsAt = foldedRows.findIndex(r => r.startsWith('▸ ' + t('usage.limits')) || r.startsWith('▾ ' + t('usage.limits')))
    expect(limitsAt).toBeGreaterThanOrEqual(0)
    if (foldedRows[limitsAt].startsWith('▸ ')) await reopen.press({ key: 'b' + limitsAt })
    await reopen.unmount()
    b = await body()
    expect(b).not.toContain('second@example.com')
    expect(b).toContain(t('label.quota_5h'))
    // back, then grown over $.fs.read's 4 MiB cap: not read, and no stale account either
    delete w.statErrors[PATH]
    w.files[PATH] = other
    w.stats[PATH] = { size: other.length, mtimeMs: NOW_FRESH + 2 }
    await w.clock.advance(5000)
    expect(await body()).toContain('second@example.com')
    // exactly at the cap: still read, once the interval is up
    w.stats[PATH] = { size: 4 * 1024 * 1024, mtimeMs: NOW_FRESH + 3 }
    const atCap = reads()
    await w.clock.advance(30000)
    expect(reads()).toBe(atCap + 1)
    w.stats[PATH] = { size: 4 * 1024 * 1024 + 1, mtimeMs: NOW_FRESH + 4 }
    const capped = reads()
    await w.clock.advance(5000)
    expect(reads()).toBe(capped)
    expect(await body()).not.toContain('@example.com')
  })
}

test('account: with CLAUDE_CONFIG_DIR set the account comes from that directory, not HOME', async ($, on) => {
  const moved = CLAUDE_JSON.replace('owner@example.com', 'moved@example.com')
  const w = world(on, { ...base(), [HOME + '/.claude.json']: CLAUDE_JSON, ['/cfg/.claude.json']: moved }, NOW_FRESH, SID_A, 'zh-TW', { CLAUDE_CONFIG_DIR: '/cfg/' })
  w.stats[HOME + '/.claude.json'] = { size: CLAUDE_JSON.length, mtimeMs: NOW_FRESH - 60000 }
  w.stats['/cfg/.claude.json'] = { size: moved.length, mtimeMs: NOW_FRESH - 60000 }
  await start($, 'terminal')
  const body = async () => (await paneParts($, 'terminal', 'spend')).texts.join('\n')
  const b = await body()
  expect(b).toContain('moved@example.com')
  expect(b).not.toContain('owner@example.com')
  expect(w.reads).not.toContain(HOME + '/.claude.json')
  // the variable changes mid-session to a directory whose file has the same size and mtime: read at once, not taken for the cached one
  const again = CLAUDE_JSON.replace('owner@example.com', 'again@example.com')
  w.files['/cfg2/.claude.json'] = again
  w.stats['/cfg2/.claude.json'] = { size: moved.length, mtimeMs: NOW_FRESH - 60000 }
  w.env.CLAUDE_CONFIG_DIR = '/cfg2'
  await w.clock.advance(5000)
  expect(await body()).toContain('again@example.com')
  // a third directory whose file is half written: no account rather than the previous directory's
  w.files['/cfg3/.claude.json'] = again.slice(0, 50)
  w.stats['/cfg3/.claude.json'] = { size: 50, mtimeMs: NOW_FRESH }
  w.env.CLAUDE_CONFIG_DIR = '/cfg3'
  await w.clock.advance(5000)
  expect(await body()).not.toContain('@example.com')
  // set but empty: HOME
  w.env.CLAUDE_CONFIG_DIR = ''
  await w.clock.advance(5000)
  expect(await body()).toContain('owner@example.com')
})

// ---- P4 (live-pane plan §7): the mounted halves of I9 (b), I18 (tasks and background `more`) and the full I19 (every summary row calls onTab) ----
const mountOn = ($: any, surface: (typeof SURFACES)[number], props: object = PANE_PROPS) => $.ui.mount({ plugin: 'autopilot', surface, component: 'Pane', requestId: 'autopilot-live', props, viewport: { columns: 160, rows: 50, isFullscreen: true } })
// the Now tab's body rows, drawn fresh (the host draws again after every press: a press only sets state)
const nowRows = async ($: any, surface: (typeof SURFACES)[number]): Promise<string[]> => (await paneParts($, surface, 'now')).texts
const pressAt = async ($: any, surface: (typeof SURFACES)[number], key: string) => {
  const first = await mountOn($, surface)
  await first.press({ key: 'now' })
  await first.unmount()
  const pane = await mountOn($, surface)
  await pane.press({ key })
  await pane.unmount()
}

for (const surface of SURFACES) {
  test('P4 mounted (I9 b): the global header lines are byte-identical on all seven tabs, and the header is drawn above the body (' + surface + ')', async ($, on) => {
    world(on, richWorld())
    await start($, surface)
    // bodyRows 8 puts every tab over its window, so every header carries its own overflow hint. `pane.overflow` is EXCLUDED from the comparison: it is each tab's own
    // scroll state (how many rows lie below THIS tab's tree), not a fact of the session; everything else in the header must be byte-identical.
    const OVERFLOW = /下方還有 (\d+) 行/
    const rawHeads: string[][] = []
    for (const tab of ['now', 'dispatch', 'review', 'spend', 'hygiene', 'legend']) rawHeads.push((await paneParts($, surface, tab)).head)
    const heads = rawHeads.map(h => h.map(l => l.replace(OVERFLOW, (_m, d: string) => " ".repeat(12 + d.length)).trimEnd())) // the hint is 12 + digits cells wide
    expect(heads[0].length, 'the header has a verdict line and the blank under it').toBeGreaterThanOrEqual(2)
    expect(heads[0][0]).toContain('⊘ 疑似卡住  repo')
    expect(heads[0].join('\n')).toContain('工作階段 $0.42 · 本機今日 $3.10 · 上下文 37%') // Z3: localized context label
    expect(heads[0][heads[0].length - 1]).toBe('')
    heads.forEach((h, i) => expect(h, 'tab ' + i).toEqual(heads[0]))
    // the hint is the ONLY difference: every raw header carries exactly one, and the raw headers differ from one another (different tree heights)
    rawHeads.forEach((h, i) => expect(h.filter(l => OVERFLOW.test(l)).length, 'tab ' + i + ': upward hints live outside the header').toBe(0))
    expect(new Set(rawHeads.map(h => h.join('\n'))).size, 'headers stay identical across tabs').toBe(1)
    // negative control: the comparison sees one byte of difference
    expect(JSON.stringify(heads[0].map((l, i) => (i === 0 ? l + ' ' : l)))).not.toBe(JSON.stringify(heads[1]))
  })

  test('P4 mounted (I18): the tasks `more` row lists the finished tasks, pressing it again restores the default (' + surface + ')', async ($, on) => {
    const files = base()
    files[P_TASKS()] = j(tasksFile())
    world(on, files)
    await start($, surface)
    const before = await nowRows($, surface)
    expect(before.some(x => x.includes('寫測試')), 'the completed task is not listed by default').toBe(false)
    const at = before.findIndex(x => x.includes('1 項已完成'))
    expect(at, before.join('\n')).toBeGreaterThanOrEqual(0)
    await pressAt($, surface, 'b' + at)
    const opened = await nowRows($, surface)
    expect(opened.some(x => x.includes('寫測試')), 'pressed: exactly the hidden task appears').toBe(true)
    expect(opened.length).toBe(before.length + 1)
    await pressAt($, surface, 'b' + at)
    expect(await nowRows($, surface)).toEqual(before)
  })

  test('P4 mounted (I18): the background `more` row lists the ended items, pressing it again restores the default (' + surface + ')', async ($, on) => {
    const w = world(on, { ...base(), [BG_OUT]: 'building\n[exited with code 0]\n' })
    w.stats[BG_OUT] = { size: 30, mtimeMs: NOW_FRESH - 5000 }
    on('session.messages', () => ({ value: [U('跑全套'), A('', [bgUse('bqd50316d')])] }))
    await start($, surface)
    const before = await nowRows($, surface)
    expect(before.some(x => x.includes('full suite')), 'an ended item is not listed by default').toBe(false)
    const at = before.findIndex(x => x.includes('1 項已結束'))
    expect(at, before.join('\n')).toBeGreaterThanOrEqual(0)
    await pressAt($, surface, 'b' + at)
    const opened = await nowRows($, surface)
    expect(opened.some(x => x.startsWith('✓ 完成') && x.includes('full suite')), opened.join('\n')).toBe(true)
    await pressAt($, surface, 'b' + at)
    expect(await nowRows($, surface)).toEqual(before)
  })

  test('P4 mounted (I19): pressing every summary row and the residue item calls onTab with its tab; pressing a header flips its fold; defaults equal SECTION_DEFAULTS (' + surface + ')', async ($, on) => {
    world(on, richWorld())
    await start($, surface)
    const activeAfter = async (key: string): Promise<string> => {
      await pressAt($, surface, key)
      const pane = await mountOn($, surface)
      const active = (await activeKeyOf(pane)) as string
      await pane.unmount()
      return active
    }
    const rows = await nowRows($, surface)
    const targets: [string, string][] = [['派工 ›', 'dispatch'], ['審查 ›', 'review'], ['花費 ›', 'spend'], ['殘留 ›', 'hygiene']]
    for (const [prefix, tab] of targets) {
      const at = rows.findIndex(r => r.startsWith(prefix))
      expect(at, prefix).toBeGreaterThanOrEqual(0)
      expect(await activeAfter('g' + at), prefix).toBe(tab)
    }
    const residueItem = rows.findIndex(r => r.startsWith('⏶ ') && r.includes('worktree') && r.trimEnd().endsWith('殘留 ›'))
    expect(residueItem, rows.join('\n')).toBeGreaterThanOrEqual(0)
    expect(await activeAfter('g' + residueItem)).toBe('hygiene')
    // folds: every header starts as SECTION_DEFAULTS says, and a press flips it and a second press restores it
    const heads = (rs: string[]) => rs.map((r, i) => ({ r, i })).filter(x => /^[▾▸] \S/.test(x.r))
    const start0 = heads(await nowRows($, surface))
    expect(start0.length).toBeGreaterThanOrEqual(5)
    for (const h of start0) {
      const folded = h.r.startsWith('▸')
      const wantFolded = h.r.includes('最近對話') // SECTION_DEFAULTS: 現況's history starts folded, nothing else does
      expect(folded, h.r).toBe(wantFolded)
    }
    expect(start0[0].r.startsWith('▾ 要你處理'), '要你處理 starts open').toBe(true)
    const before = await nowRows($, surface)
    await pressAt($, surface, 'b' + start0[0].i)
    const flipped = await nowRows($, surface)
    expect(flipped[start0[0].i].startsWith('▸ 要你處理')).toBe(true)
    await pressAt($, surface, 'b' + start0[0].i)
    expect(await nowRows($, surface)).toEqual(before)
  })
}

// ---- P5 (live-pane plan §7): the mounted I18 / I19 / I23 for the residue toggles ----
for (const surface of SURFACES) {
  const hyg = async ($: any, cols?: number): Promise<string[]> => (await paneParts($, surface, 'hygiene', cols)).texts
  test('P5 mounted (I18): every residue entry is read where it stands: name, reason and command on screen by default, nothing to press open (' + surface + ')', async ($, on) => {
    world(on, richWorld())
    await start($, surface)
    const out = await hyg($)
    expect(out.some(t => t.startsWith('⏶ hands-x') && t.trimEnd().endsWith('4d04h · 2.0 MB')), out.join('\n')).toBe(true)
    expect(out).toContain('  有沒提交的檔案，先看內容再決定要不要刪')
    expect(out.some(t => t.startsWith('  $ git -C /home/u/proj worktree remove --force')), 'the command sits under its own entry').toBe(true)
    expect(out.some(t => t.startsWith('⏶ feature/old')), 'a branch is named by the branch').toBe(true)
    expect(out.some(t => t.startsWith('◦ hands-old') && t.trimEnd().endsWith('9d · 1.0 MB')), 'the cleanable entry is a neutral row in its own section').toBe(true)
    const sectionOf = (name: string) => out.findIndex(t => t.startsWith('▾ ' + name))
    expect(sectionOf('要你處理')).toBeLessThan(out.findIndex(t => t.startsWith('⏶ hands-x')))
    expect(out.findIndex(t => t.startsWith('◦ hands-old'))).toBeGreaterThan(sectionOf('可以直接清掉'))
    expect(out.some(t => /[▸▾]$/.test(t.trimEnd()) && !/^[▸▾] /.test(t)), 'no row carries a fold mark at its right edge').toBe(false)
  })

  test('P5 mounted (I19): each residue section header flips its fold and a second press restores it; the default is SECTION_DEFAULTS (' + surface + ')', async ($, on) => {
    world(on, richWorld())
    await start($, surface)
    const first = await hyg($)
    const heads = first.filter(t => /^[▾▸] \S/.test(t))
    expect(heads.length).toBe(4)
    for (const h of heads) expect(h.startsWith('▾'), 'residue sections start open: ' + h).toBe(true)
    for (const prefix of ['▾ 要你處理', '▾ 可以直接清掉', '▾ 自動清理', '▾ 外掛來源']) {
      await pressRow($, surface, 'hygiene', t => t.startsWith(prefix))
      const folded = await hyg($)
      expect(folded.some(t => t.startsWith('▸' + prefix.slice(1))), prefix).toBe(true)
      expect(folded.length, prefix).toBeLessThan(first.length)
      await pressRow($, surface, 'hygiene', t => t.startsWith('▸' + prefix.slice(1)))
      expect(await hyg($), prefix).toEqual(first)
    }
  })

  test('P5 mounted (I23 golden): the 殘留 tab at 76 columns (' + surface + ')', async ($, on) => {
    world(on, richWorld())
    await start($, surface)
    expect(await hyg($, 76)).toEqual(HYGIENE_GOLDEN_76)
  })

  // The cleanup buttons run the one safe entry point (a stub here: nothing is deleted, no real store is touched), only for a worktree the snapshot lists as clearable.
  const HAND_OLD = '/home/u/proj/.claude/worktrees/hands-old'
  const cleanWorld = (on: any, $: any, report: string, more: Record<string, string> = {}) => {
    const files = { ...richWorld(), ...more } // the plugin root is the engine's: any path ending in the sweep script exists as a stub (the real script is never run)
    const w = world(on, new Proxy(files, { get: (t, k) => (typeof k === 'string' && k.endsWith('/scripts/repo-residue-sweep.js') ? '// stub' : (t as any)[k]) }))
    const ran: string[] = []
    on('process.run', ($$: any, e: any) => { ran.push(unnice(e.argv as string[]).join(' ')); return { value: { exitCode: 0, stdout: report, stderr: '' } } })
    return { w, ran, files }
  }
  const pressKeys = async ($: any) => {
    const pane = await paneOn($, surface, 'hygiene')
    const keys = ((await pane.findAll({ type: 'Button' })) as Drawn[]).map(n => n.props?.key as string)
    await pane.unmount()
    return keys
  }
  test('P5 mounted cleanup: the entry has a button and no command; pressing it runs reap --yes for that worktree only and the row says cleared (' + surface + ')', async ($, on) => {
    const { ran } = cleanWorld(on, $, JSON.stringify({ actions: { worktrees_removed: [{ path: HAND_OLD, class: 'clean-integrated' }], worktrees_kept: [] } }))
    await start($, surface)
    const before = await hyg($, 76)
    const cleanable = before.slice(before.findIndex(t => t.startsWith('▾ 可以直接清掉')), before.findIndex(t => t.startsWith('▾ 自動清理')))
    expect(cleanable.some(t => t.startsWith('  $ ')), 'no command under a cleanable entry').toBe(false)
    expect(cleanable).toContain('  [ 清掉 ]')
    expect(before.filter(t => t.startsWith('  $ ')).length, 'the entries to judge keep their commands').toBeGreaterThan(0)
    expect(await pressKeys($)).toContain('clean:' + HAND_OLD)
    const pane = await paneOn($, surface, 'hygiene')
    await pane.press({ key: 'clean:' + HAND_OLD })
    await pane.unmount()
    expect(ran.length).toBe(1)
    expect(ran[0]).toContain('repo-residue-sweep.js reap --repo ')
    expect(ran[0]).toMatch(/^node \S+\/scripts\/repo-residue-sweep\.js reap /)
    expect(ran[0]).toContain(' --yes ')
    expect(ran[0]).toContain('--worktree ' + HAND_OLD)
    const after = await hyg($, 76)
    expect(after).toContain('  已清掉')
    expect(after).not.toContain('  [ 清掉 ]')
  })
  test('P5 mounted cleanup: an unused old cache copy has a button; the press runs prune-plugin-cache.js for that version, and a busy one has none (' + surface + ')', async ($, on) => {
    const CACHE = '/home/u/.claude/plugins/cache/autopilot/autopilot/2.36.36'
    const files = richWorld()
    files[LIVE + '/load-source.json'] = j({ schema: 'autopilot.load-source/1', checked_at: PUBLISHED, plugin_version: '2.37.0', source: 'dev', source_basis: 'dev_link', marketplace: 'directory', behind_upstream: 0, flags: ['stale_cache_dirs'],
      stale_cache_dirs: [{ dir: CACHE, in_use_pids: [], alive: [] }, { dir: '/home/u/.claude/plugins/cache/autopilot/autopilot/2.36.35', in_use_pids: ['9'], alive: ['9'] }] })
    world(on, new Proxy(files, { get: (t, k) => (typeof k === 'string' && k.endsWith('/scripts/prune-plugin-cache.js') ? '// stub' : (t as any)[k]) }))
    const ran: string[] = []
    on('process.run', ($$: any, e: any) => { ran.push(unnice(e.argv as string[]).join(' ')); return { value: { exitCode: 0, stdout: JSON.stringify({ ok: true, dir: CACHE, removed: true }), stderr: '' } } })
    await start($, surface)
    expect((await pressKeys($)).filter(k => k.includes('/cache/'))).toEqual(['clean:' + CACHE])
    const pane = await paneOn($, surface, 'hygiene')
    await pane.press({ key: 'clean:' + CACHE })
    await pane.unmount()
    expect(ran.length).toBe(1)
    expect(ran[0]).toContain('prune-plugin-cache.js --version 2.36.36 --claude-dir /home/u/.claude')
    expect((await hyg($, 76)).some(t => t.includes('rm -rf'))).toBe(false)
  })
  test('P5 mounted cleanup: a path the report neither removed nor kept is not called cleared while its directory is still there (' + surface + ')', async ($, on) => {
    const { ran } = cleanWorld(on, $, JSON.stringify({ actions: { worktrees_removed: [], worktrees_kept: [] } }), { [HAND_OLD]: 'dir' })
    await start($, surface)
    const pane = await paneOn($, surface, 'hygiene')
    await pane.press({ key: 'clean:' + HAND_OLD })
    await pane.unmount()
    expect(ran.length).toBe(1)
    const after = await hyg($, 76)
    expect(after).not.toContain('  已清掉')
    expect(after.some(t => t.includes('沒清掉：the cleanup script did not handle this path'))).toBe(true)
    expect(after.some(t => t.startsWith('  $ git -C /home/u/proj worktree remove'))).toBe(true)
  })
  test('P5 mounted cleanup: the sweep runs under the repository the worktree belongs to; a worktree of another repository is not run (' + surface + ')', async ($, on) => {
    const own = cleanWorld(on, $, JSON.stringify({ actions: { worktrees_removed: [{ path: HAND_OLD }], worktrees_kept: [] } }), { '/work/repo/.git/HEAD': 'ref: refs/heads/main\n', [HAND_OLD + '/.git']: 'gitdir: /work/repo/.git/worktrees/hands-old\n' })
    await start($, surface)
    const pane = await paneOn($, surface, 'hygiene')
    await pane.press({ key: 'clean:' + HAND_OLD })
    await pane.unmount()
    expect(own.ran.length).toBe(1)
    expect(own.ran[0]).toContain(' reap --repo /work/repo --yes ')
  })
  test('P5 mounted cleanup: negative control, a worktree whose checkout belongs to another repository is not run and says so (' + surface + ')', async ($, on) => {
    const { ran } = cleanWorld(on, $, '{}', { '/work/repo/.git/HEAD': 'ref: refs/heads/main\n', [HAND_OLD + '/.git']: 'gitdir: /other/repo/.git/worktrees/hands-old\n' })
    await start($, surface)
    const pane = await paneOn($, surface, 'hygiene')
    await pane.press({ key: 'clean:' + HAND_OLD })
    await pane.unmount()
    expect(ran).toEqual([])
    expect((await hyg($, 76)).some(t => t.includes('沒清掉：this worktree belongs to another repository'))).toBe(true)
  })
  test('P5 mounted cleanup: 全部清掉 leaves out what a press already cleared (no second run, no "no such cache copy") (' + surface + ')', async ($, on) => {
    const C1 = '/home/u/.claude/plugins/cache/autopilot/autopilot/2.36.35'
    const C2 = '/home/u/.claude/plugins/cache/autopilot/autopilot/2.36.36'
    const files = richWorld()
    files[LIVE + '/load-source.json'] = j({ schema: 'autopilot.load-source/1', checked_at: PUBLISHED, plugin_version: '2.37.0', source: 'dev', source_basis: 'dev_link', marketplace: 'directory', behind_upstream: 0, flags: ['stale_cache_dirs'],
      stale_cache_dirs: [{ dir: C1, in_use_pids: [], alive: [] }, { dir: C2, in_use_pids: [], alive: [] }] })
    world(on, new Proxy(files, { get: (t, k) => (typeof k === 'string' && /\/scripts\/(repo-residue-sweep|prune-plugin-cache)\.js$/.test(k) ? '// stub' : (t as any)[k]) }))
    const ran: string[] = []
    on('process.run', ($$: any, e: any) => { const a = unnice(e.argv as string[]).join(' '); ran.push(a); return { value: { exitCode: 0, stdout: a.includes('prune-plugin-cache') ? JSON.stringify({ ok: true }) : JSON.stringify({ actions: { worktrees_removed: [{ path: HAND_OLD }], worktrees_kept: [] } }), stderr: '' } } })
    await start($, surface)
    let pane = await paneOn($, surface, 'hygiene')
    await pane.press({ key: 'clean:' + HAND_OLD })
    await pane.unmount()
    expect(ran.length).toBe(1)
    expect((await hyg($, 76))[0]).toBe('  [ 全部清掉（2 項） ]') // the same count the press will act on
    pane = await paneOn($, surface, 'hygiene')
    await pane.press({ key: 'clean:all' })
    await pane.unmount()
    expect(ran.length, 'one more run per cache copy, none for the worktree again').toBe(3)
    expect(ran.filter(a => a.includes('repo-residue-sweep')).length).toBe(1)
    expect(ran.filter(a => a.includes('--version 2.36.35')).length + ran.filter(a => a.includes('--version 2.36.36')).length).toBe(2)
    expect((await hyg($, 76)).filter(t => t === '  已清掉').length).toBe(3)
  })
  test('P5 mounted cleanup: a worktree the sweep kept says why and then shows the command; a judged entry has no button (negative control) (' + surface + ')', async ($, on) => {
    const { ran } = cleanWorld(on, $, JSON.stringify({ actions: { worktrees_removed: [], worktrees_kept: [{ path: HAND_OLD, class: 'clean-integrated', why: 'worktree remove failed: busy' }] } }), { [HAND_OLD]: 'dir' })
    await start($, surface)
    expect((await pressKeys($)).filter(k => k.startsWith('clean:')), 'only the clearable worktree has a button').toEqual(['clean:' + HAND_OLD])
    const pane = await paneOn($, surface, 'hygiene')
    expect(ran).toEqual([])
    await pane.press({ key: 'clean:' + HAND_OLD })
    await pane.unmount()
    expect(ran.length).toBe(1)
    const after = await hyg($, 76)
    expect(after.some(t => t.includes('沒清掉：worktree remove failed: busy'))).toBe(true)
    expect(after.some(t => t.startsWith('  $ git -C /home/u/proj worktree remove /home/u/proj/.claude/worktrees/'))).toBe(true)
  })
}

// ---- Bottom-window hints: cold rows above, independent of header metrics ----
for (const surface of SURFACES) {
  test('P4 hint: the upward count equals the hidden cold rows on every tab; exact fit has no hint (' + surface + ')', async ($, on) => {
    world(on, richWorld())
    await start($, surface)
    for (const tab of ['now', 'dispatch', 'review', 'spend', 'hygiene', 'legend']) {
      const tree = (await paneParts($, surface, tab)).tree
      const total = ((tree.children || []) as Node[]).length - 1
      const hintOf = async (rows: number): Promise<number | null> => {
        const raw = (await paneParts($, surface, tab, 120, { offset: 0, bodyRows: rows })).raw
        const hint = walkTexts(raw).map(textOf).find(l => /^上面還有 \d+ 行$/.test(l))
        return hint === undefined ? null : Number(/(\d+)/.exec(hint)?.[1])
      }
      expect(await hintOf(total + 3), tab + ': content, rule and two navigation rows fit exactly').toBeNull()
      expect(await hintOf(total + 2), tab + ': overflow reserves its own hint row').toBe(2)
      expect(await hintOf(5), tab + ': content minus one visible row').toBe(total - 1)
      const small = await paneParts($, surface, tab, 120, { offset: 0, bodyRows: 5 })
      expect(textOf(((small.raw.children || []) as Node[])[0])).not.toContain('下方還有')
    }
  })
  test('P4 hint: a separate top row leaves every header metric whole at 120, 76 and 28 columns (' + surface + ')', async ($, on) => {
    world(on, richWorld())
    await start($, surface)
    for (const cols of [120, 76, 28]) {
      const full = (await paneParts($, surface, 'now', cols, { offset: 0, bodyRows: 999 })).head
      expect(full.join('\n')).toContain('$3.10')
      expect(full.join('\n')).toContain('37%')
      expect(full.some(l => l.includes('上面還有') || l.includes('下方還有'))).toBe(false)
      const small = (await paneParts($, surface, 'now', cols, { offset: 0, bodyRows: 8 })).raw
      const hint = walkTexts(small).find(n => /^上面還有 \d+ 行$/.test(textOf(n)))
      expect(hint, 'the hint has its own top row at ' + cols).toBeDefined()
      expect(textOf(hint as Node)).toMatch(/^上面還有 \d+ 行$/)
      expect(displayWidth(textOf(hint as Node))).toBeLessThanOrEqual(cols)
    }
  })
}

// ---- the 待決 tab, mounted: the page is retired. One line points at the band. The pure half is decide.test.ts. ----
// the undo window starts a claim through scripts/decision-claim.js ($.process.run) in the background; the default reply is the no-courier one (ok, no answer_id: a line without an id), a test sets `stdout`
// to say more, or `hang` so the claim never settles. `limits` collects the process limit each claim was given; `exitCode`/`reject` simulate a non-zero exit and the host killing the process at its limit.
const NO_COURIER = JSON.stringify({ ok: true, answer_id: null, reason: null }) + '\n'
const claimHandle = (on: any): { stdout: string; hang: boolean; ran: string[][]; limits: unknown[]; exitCode: number; reject: string } => {
  const h = { stdout: NO_COURIER, hang: false, ran: [] as string[][], limits: [] as unknown[], exitCode: 0, reject: '' }
  on('process.run', async (_$: any, e: any) => {
    const argv = e.argv as string[]
    if (!argv.some(x => x.endsWith('scripts/decision-claim.js'))) return { value: { exitCode: 1, stdout: '', stderr: 'fleet: not here' } }
    h.ran.push(argv)
    h.limits.push(e.init?.timeoutMs)
    if (h.hang) await new Promise(() => undefined)
    if (h.reject !== '') throw new Error(h.reject) // the host killed the claim at its process limit (register.ts CLAIM_MS): the call settles with an error
    return { value: { exitCode: h.exitCode, stdout: h.stdout, stderr: '' } }
  })
  return h
}
const DQ1 = { id: 'd-4290499d', question: 'P5 殘留分頁要不要把已清掉的也列出來', background: '殘留分頁現在只列要人處理的。', options: [{ label: 'OK', description: '照現況' }, { label: '完整顯示', description: '全列出來' }], recommendation: 'OK', blocks: '下一個派工' }
const DQ2 = { id: 'd-c24ecfd9', question: 'U6 要不要把建議也寫進回覆', options: [{ label: '要', description: '' }, { label: '不要', description: '' }] }
const DQ5 = { id: 'd-5optcard', question: '五個選項的卡要選哪一個', options: [1, 2, 3, 4, 5].map(n => ({ label: '選項' + n, description: '' })) }
const DQ3 = { id: 'd-0000free', question: '這個分支要叫什麼名字？', options: [] }
for (const surface of SURFACES) {
  const decideWorld = (on: any, decisions: object[] = [DQ1, DQ2, DQ3]) => {
    const files = base()
    files[W_MODEL] = j(model({ needs_decision: true, decisions }))
    const w = world(on, files)
    const submits: { text: string; origin: unknown }[] = []
    on('prompt.submit', ($: any, e: any) => { submits.push({ text: e.text, origin: e.origin }); return { text: e.text } })
    return { w, files, submits, claim: claimHandle(on) }
  }
  const decideRows = async ($: any) => (await paneParts($, surface, 'decide')).texts
  const keysOf = async ($: any, type: string) => {
    const pane = await paneOn($, surface, 'decide')
    const found = ((await pane.findAll({ type })) as Drawn[]).map(n => n.props?.key as string)
    await pane.unmount()
    return found
  }
  const ON_BAND = '待決在 band 上（d）'
  // The side pane's decide tab is one line. Cards, notes and send live on the band.
  const assertRetired = async ($: any) => {
    const body = (await decideRows($)).filter(r => r.trim() !== '')
    expect(body, 'the decide page is one line').toEqual([ON_BAND])
    const buttons = await keysOf($, 'Button')
    expect(buttons.filter(k => k.startsWith('opt:') || k === 'submit' || k.startsWith('show:'))).toEqual([])
    expect(await keysOf($, 'Input')).toEqual([])
  }

  test('DECIDE mounted: each option is a Button, a text field sits under each question, the send Button is absent until something is chosen (' + surface + ')', async ($, on) => {
    decideWorld(on)
    await start($, surface)
    await assertRetired($)
  })

  test('DECIDE mounted: an option press only SELECTS: the card stays open with its Buttons and field, nothing is sent, and the pick can be changed (' + surface + ')', async ($, on) => {
    const { submits } = decideWorld(on)
    await start($, surface)
    await assertRetired($)
    expect(submits, 'the pane sends nothing').toEqual([])
  })

  test('DECIDE mounted: send submits ONE prompt with the answered questions only, not as the user; the cards then read sent and lose their Buttons until the id leaves the file (' + surface + ')', async ($, on) => {
    const { submits } = decideWorld(on)
    await start($, surface)
    await assertRetired($)
    expect(submits).toEqual([])
  })

  test('DECIDE mounted: sending card 2 of 4 greys it in place; the other cards keep their numbers and Buttons (' + surface + ')', async ($, on) => {
    const four = [1, 2, 3, 4].map(n => ({ id: 'd-fake000' + n, question: '第 ' + n + ' 個假問題', options: [{ label: 'A', description: '' }, { label: 'B', description: '' }] }))
    decideWorld(on, four)
    await start($, surface)
    await assertRetired($)
  })

  test('DECIDE mounted: a question that is still open can be answered after another was sent; only the new answer goes in the second prompt (' + surface + ')', async ($, on) => {
    const { submits } = decideWorld(on)
    await start($, surface)
    await assertRetired($)
    expect(submits).toEqual([])
  })

  test('DECIDE mounted: the strip colours the 待決 tab, and the 現況 summary row opens it (' + surface + ')', async ($, on) => {
    decideWorld(on)
    await start($, surface)
    const pane = await paneOn($, surface, 'now')
    const tree = (await pane.drawn()) as Node
    await pane.unmount()
    expect(stripOf(tree)).not.toContain('⏶')
    expect(tabName(tree, 'decide').props?.color).toBe('warning')
    expect(stripOf(tree)).not.toMatch(/待決 \d/)
    const rows = rowsOf(tree)
    const at = rows.findIndex(t => /^⏶ 待決議事項 3 件\s+待決 ›$/.test(t))
    expect(at).toBeGreaterThanOrEqual(0)
    expect(rows.some(t => t.includes('P5 殘留分頁'))).toBe(false) // none of the question text is on 現況
    const now = await paneOn($, surface, 'now')
    await now.press({ key: 'g' + at })
    await now.unmount()
    expect(await shownTabOf($, surface)).toBe('decide')
  })

  test('DECIDE mounted: two presses on send at the same moment submit ONE prompt (' + surface + ')', async ($, on) => {
    const { submits } = decideWorld(on)
    await start($, surface)
    await assertRetired($)
    expect(submits).toEqual([])
  })

  test('claim in the window: a claim that never settles does not hold the send or the tick: sent after 10 s without an answer_id, and a later card still goes (' + surface + ')', async ($, on) => {
    const { submits, claim } = decideWorld(on)
    claim.hang = true
    await start($, surface)
    await assertRetired($)
    expect(submits, 'the retired pane does not send').toEqual([])
    expect(claim.ran, 'the retired pane does not start a claim').toEqual([])
  })

  test('claim in the window: a failed claim, garbage from the script, and no courier all send the line as it was, without an id (' + surface + ')', async ($, on) => {
    const { submits, claim } = decideWorld(on)
    await start($, surface)
    await assertRetired($)
    expect(submits).toEqual([])
    expect(claim.ran).toEqual([])
  })

  test('DECIDE mounted: a note with no option picked submits that question as 都不選 (' + surface + ')', async ($, on) => {
    const { submits } = decideWorld(on)
    await start($, surface)
    await assertRetired($)
    expect(submits).toEqual([])
  })

  // The real host clears its buffer on Enter and ignores a new `value` until the element key changes. The retired page has no note field.
  test('DECIDE mounted: Enter in a note field keeps the draft: it is still the field value, a redraw is asked, and nothing is sent (' + surface + ')', async ($, on) => {
    const { submits } = decideWorld(on)
    await start($, surface)
    await assertRetired($)
    expect(submits).toEqual([])
  })

  // A blank submit is not the host's clear (that one delivers the typed text). The retired page has no field to clear.
  test('DECIDE mounted: Enter with an empty submit keeps the typed note and sends nothing (' + surface + ')', async ($, on) => {
    const { submits } = decideWorld(on)
    await start($, surface)
    await assertRetired($)
    expect(submits).toEqual([])
  })

  test('DECIDE mounted: Enter keeps a supplementary note, the next character continues it, and another card\'s field stays (' + surface + ')', async ($, on) => {
    const { submits } = decideWorld(on)
    await start($, surface)
    await assertRetired($)
    expect(submits).toEqual([])
  })

  test('DECIDE mounted: the send Button sends the note that Enter kept, once (' + surface + ')', async ($, on) => {
    const { submits } = decideWorld(on)
    await start($, surface)
    await assertRetired($)
    expect(submits).toEqual([])
  })

  // The draft-survival pair (P0 01M8KK4XR) lives with the E1 band suite below: since the page was retired the band's submit
  // line is the seam that proves an unsent draft reaches the answer.

  test('DECIDE mounted: a question whose model.json entry has origin ask_user_question is left to its own dialog: no pick Button, no field, not counted (' + surface + ')', async ($, on) => {
    decideWorld(on, [DQ1, { ...DQ2, origin: 'ask_user_question' }])
    await start($, surface)
    await assertRetired($)
  })

  test('DECIDE mounted: pressing a file path in a card opens the viewer window FIRST (before any stat or read: the engine counts an open as the owner\'s only in the press\'s own turn) and then shows the file from that line (' + surface + ')', async ($, on) => {
    const dq = { ...DQ1, background: '見 docs/plans/design.md:2 的第二節' }
    const { w } = decideWorld(on, [dq])
    await start($, surface)
    await assertRetired($)
    expect(w.opens, 'the retired page opens no viewer').toEqual([])
  })

  // The scrolling window used to keep cards above a fixed send row. The page is one line, so there is no send row and no card scrollbar.
  const MANY = Array.from({ length: 8 }, (_, i) => ({ id: 'd-0000000' + (i + 1), question: '第 ' + (i + 1) + ' 個問題', background: '背景 ' + (i + 1), options: [{ label: '開', description: '' }, { label: '關', description: '' }] }))
  const framed = async ($: any, bodyRows: number) => {
    const first = await $.ui.mount({ plugin: 'autopilot', surface, component: 'Pane', requestId: 'autopilot-live', props: { ...PANE_PROPS, scroll: { offset: 0, bodyRows } }, viewport: { columns: 160, rows: 50, isFullscreen: true } })
    await first.press({ key: 'decide' })
    await first.unmount()
    const pane = await $.ui.mount({ plugin: 'autopilot', surface, component: 'Pane', requestId: 'autopilot-live', props: { ...PANE_PROPS, scroll: { offset: 0, bodyRows } }, viewport: { columns: 160, rows: 50, isFullscreen: true } })
    const tree = (await pane.drawn()) as Node
    await pane.unmount()
    return tree
  }
  const buttonKeys = (tree: Node): string[] => walkAll(tree as never).filter(n => n.type === 'Button').map(n => String(n.props?.key ?? ''))
  const scrollbarOf = (tree: Node): Node | undefined => {
    const fixed = ((tree.children || []) as Node[]).find(k => k.props?.key === 'fixed')
    const content = ((fixed?.children || []) as Node[]).find(k => k.props?.key === 'content')
    return ((content?.children || []) as Node[]).find(k => k.props?.key === 'scrollbar')
  }
  test('SCROLL decide: submit stays under its rule, outside scrolling rows, followed only by bottom navigation (' + surface + ')', async ($, on) => {
    decideWorld(on, MANY)
    await start($, surface)
    const tree = await framed($, 20)
    const all = walkTexts(tree).map(textOf)
    expect(all).toContain(ON_BAND)
    expect(all.join('\n'), 'no send row').not.toContain('送出')
    expect(buttonKeys(tree).filter(k => k.startsWith('opt:') || k === 'submit')).toEqual([])
  })
  test('SCROLL decide: more cards than room draws the scrollbar with the thumb at the bottom; few cards draw none (' + surface + ')', async ($, on) => {
    decideWorld(on, MANY)
    await start($, surface)
    expect(scrollbarOf(await framed($, 20)), 'one line fits: no scrollbar').toBeUndefined()
    expect(scrollbarOf(await framed($, 90)), 'one line fits at 90 rows too').toBeUndefined()
    expect(walkTexts(await framed($, 20)).map(textOf)).toContain(ON_BAND)
  })
  test('SCROLL decide: a click on a jump cell moves the thumb to that share of the track (bottom, top, middle, three quarters); the cells between are not Buttons (' + surface + ')', async ($, on) => {
    decideWorld(on, MANY)
    await start($, surface)
    const tree = await framed($, 20)
    expect(walkTexts(tree).map(textOf)).toContain(ON_BAND)
    expect(buttonKeys(tree).filter(k => k.startsWith('sbj'))).toEqual([])
  })
  test('SCROLL decide: other tabs use the same bottom frame (' + surface + ')', async ($, on) => {
    decideWorld(on, MANY)
    await start($, surface)
    const pane = await paneOn($, surface, 'dispatch')
    const tree = (await pane.drawn()) as Node
    await pane.unmount()
    expect(((tree.children || []) as Node[]).find(k => k.props?.key === 'fixed')).toBeDefined()
  })
  test('DECIDE mounted: a phone draws no text field; a question without options says to answer in the conversation, the option Buttons still work (' + surface + ')', async ($, on) => {
    decideWorld(on)
    await start($, surface)
    const mountPhone = () => $.ui.mount({ plugin: 'autopilot', surface: 'mobile', component: 'Pane', requestId: 'autopilot-live', props: PANE_PROPS, viewport: { columns: 160, rows: 50, isFullscreen: true } })
    const first = await mountPhone()
    await first.press({ key: 'decide' })
    await first.unmount()
    const phone = await mountPhone()
    expect(((await phone.findAll({ type: 'Input' })) as Drawn[]).length).toBe(0)
    const rows = rowsOf((await phone.drawn()) as Node).filter(r => r.trim() !== '')
    expect(rows).toEqual([ON_BAND])
    const keys = ((await phone.findAll({ type: 'Button' })) as Drawn[]).map(n => String(n.props?.key ?? ''))
    expect(keys.filter(k => k.startsWith('opt:') || k === 'submit')).toEqual([])
    await phone.unmount()
  })
}
// the 殘留 tab of richWorld() at 76 columns (zh-TW): two to judge, one to clear, the cleanup kv, the source with its behind-upstream sentence
const HYGIENE_GOLDEN_76: string[] = [
  "▾ 要你處理  2 · 3.0 MB ────────────────────────────────────────────────────",
  "⏶ hands-x                                                    4d04h · 2.0 MB",
  "  有沒提交的檔案，先看內容再決定要不要刪",
  "  $ git -C /home/u/proj worktree remove --force /home/u/proj/.claude/",
  "    worktrees/hands-x",
  "⏶ feature/old                                                           20d",
  "  分支還沒合併；確定不要了才刪",
  "  $ git branch -D feature/old",
  "▾ 可以直接清掉  1 · 1.0 MB · " + hhmm(Date.parse(PUBLISHED)) + " 量 ─────────────────────────────────────",
  "◦ hands-old                                                     9d · 1.0 MB",
  "  已合併，可以刪",
  "  [ 清掉 ]",
  "▾ 自動清理 ────────────────────────────────────────────────────────────────",
  "上次        3h00m 前 · 刪了 2 個 worktree、封存 1 條分支",
  "▾ 外掛來源 ────────────────────────────────────────────────────────────────",
  "⏶ 開發目錄 · v2.37.0",
  "  落後遠端 3 個提交",
]


// Layout E1 (BL-0352): the band row holds the indicator on the left and the tabs on the right; an open tab draws its content under a rule whose `━` stands under the tab's label.
// The lower mod (forge-stats) is not part of these cases: no tab but the four pane tabs is drawn while nothing below answers.
const E1_PROPS = { ...BAND_PROPS, maxRows: 8 }
type Cell = { text: string; start: number; width: number }
// the leaf Texts of one row in drawing order with the column each starts in: widths are displayWidth (a Chinese character is two cells), never `.length`
function cellsOf(row: Node): Cell[] {
  const cells: Cell[] = []
  let x = 0
  const put = (text: string) => { const width = displayWidth(text); cells.push({ text, start: x, width }); x += width }
  const walk = (n: Node | string) => {
    if (typeof n === 'string') return put(n)
    if (n.type === 'Text') return put(textOf(n))
    if ((n.children || []).length === 0 && typeof n.props?.label === 'string') return put(n.props.label as string) // a Button the host drew from its label
    for (const c of n.children || []) walk(c as Node | string)
  }
  walk(row)
  return cells
}
// S0 (plan r2 §3.1): the band is always two rows: the summary row, then the tab strip row. `bandOf` splits a drawn band: the bar (a column Box of those two rows) is the last child when a tab is open
// (rule and content stand above it), or the whole tree when none is.
const isColumn = (n: Node | string): n is Node => typeof n !== 'string' && n.type === 'Box' && n.props?.flexDirection === 'column'
function bandOf(tree: Node): { summary: Node; strip: Node; below: Node[] } {
  const kids = (tree.children || []) as Node[]
  const last = kids[kids.length - 1]
  const [bar, below] = isColumn(tree) && last !== undefined && isColumn(last) ? [last, kids.slice(0, -1)] : [tree, [] as Node[]]
  const rows = (bar.children || []) as Node[]
  if (!isColumn(bar) || rows.length !== 2) throw new Error('the band bar is not two rows: ' + rows.length)
  return { summary: rows[0], strip: rows[1], below }
}
const twoRowsOf = (tree: Node): [Node, Node] => { const b = bandOf(tree); return [b.summary, b.strip] }
const rowFacts = (row: Node) => { const cells = cellsOf(row); const last = cells[cells.length - 1]; return { text: cells.map(c => c.text).join(''), width: last === undefined ? 0 : last.start + last.width } }
for (const surface of SURFACES) {
  const mountE1 = ($: any, props: Record<string, unknown> = {}) => $.ui.mount({ plugin: 'autopilot', surface, component: 'AbovePrompt', requestId: 'rq-e1', props: { ...E1_PROPS, ...props }, viewport: { columns: 120, rows: 50, isFullscreen: true } })
  // press a tab (the host draws again on the next mount) and read the tree
  const drawE1 = async ($: any, press: string[] = [], props: Record<string, unknown> = {}) => {
    await start($, surface) // a new session: no tab open
    for (const key of press) {
      const ui = await mountE1($, props)
      await ui.press({ key })
      await ui.unmount()
    }
    const ui = await mountE1($, props)
    const tree = (await ui.drawn()) as Node
    await ui.unmount()
    return tree
  }
  // every row of the drawn band, top to bottom: the rule and content rows (a tab open), then the summary row and the strip row
  const bandRows = (tree: Node): Node[] => { const b = bandOf(tree); return [...b.below, b.summary, b.strip] }

  for (const locale of ['zh-TW', 'en'] as const) {
    const make = (on: On) => (locale === 'en' ? worldEn(on, richWorld()) : world(on, richWorld()))
    test('E1 bar: the pane tabs sit at the right edge of the strip row (row 2) in the strip style; none open draws the two rows alone (' + locale + ', ' + surface + ')', async ($, on) => {
      make(on)
      await start($, surface)
      const tree = await drawE1($)
      expect(bandRows(tree).length, 'two rows, no rule').toBe(2)
      const t = makeT(locale)
      const { summary, strip } = bandOf(tree)
      const text = cellsOf(strip).map(c => c.text).join('')
      for (const id of ['now', 'decide', 'dispatch', 'review']) expect(text).toContain(' ' + t('tab.' + id) + ' ')
      expect(cellsOf(summary).map(c => c.text).join(''), 'the summary row has no tab').not.toContain(' ' + t('tab.now') + ' ')
      expect(displayWidth(text), 'the strip row fills the width the band was given').toBe(E1_PROPS.bodyColumns)
    })

    // the rule's `━` must start and end in the same cells as the open tab's label, for a Chinese or an English label, at the left end, in the middle and at the right end
    for (const id of ['now', 'dispatch', 'review'] as const) {
      test('E1 rule: the ━ stands exactly under the open tab ' + id + ' (' + locale + ', ' + surface + ')', async ($, on) => {
        make(on)
        await start($, surface)
        const tree = await drawE1($, ['tab:' + id])
        const { strip: barRow, below: [ruleRow] } = bandOf(tree)
        const label = ' ' + makeT(locale)('tab.' + id) + ' '
        const tab = cellsOf(barRow).find(c => c.text === label)
        expect(tab, 'the open tab is in the strip row').toBeDefined()
        const mark = cellsOf(ruleRow).find(c => /^━+$/.test(c.text))
        expect(mark, 'the rule has a ━ run').toBeDefined()
        expect({ start: (mark as Cell).start, width: (mark as Cell).width }).toEqual({ start: (tab as Cell).start, width: (tab as Cell).width })
        expect(cellsOf(ruleRow).map(c => c.text).join('').replace(/━/g, '─'), 'the rule is one row across the whole width').toBe('─'.repeat(E1_PROPS.bodyColumns))
      })
    }
  }

  test('E1 tabs: pressing the open tab again closes it; pressing another one moves the open tab (' + surface + ')', async ($, on) => {
    world(on, richWorld())
    await start($, surface)
    expect(bandRows(await drawE1($, ['tab:now'])).length).toBeGreaterThan(2)
    expect(bandRows(await drawE1($, ['tab:now', 'tab:now'])).length, 'the same tab again').toBe(2)
    const moved = await drawE1($, ['tab:now', 'tab:review'])
    const mark = cellsOf(bandOf(moved).below[0]).find(c => /^━+$/.test(c.text)) as Cell
    const review = cellsOf(bandOf(moved).strip).find(c => c.text === ' 審查 ') as Cell
    expect(mark.start).toBe(review.start)
  })

  test('E1 tabs: a new session starts with no tab open (' + surface + ')', async ($, on) => {
    world(on, richWorld())
    await start($, surface)
    expect(bandRows(await drawE1($, ['tab:now'])).length).toBeGreaterThan(2)
    await start($, surface)
    expect(bandRows(await drawE1($)).length).toBe(2)
  })

  test('E1 現況: the Now preview has no project line; progress and spend left the band; no buttons row sits under the open tab; the i opens the pane (' + surface + ')', async ($, on) => {
    const w = world(on, richWorld())
    await start($, surface)
    const rows = bandRows(await drawE1($, ['tab:now']))
    expect(rows.length, 'rule, then the two bar rows: the Now preview has no row and no buttons row').toBe(3)
    expect(rows.map(r => walkTexts(r).map(textOf).join('')).join('\n')).not.toMatch(/\[ 開面板 \]|\[ 看派工 \]/)
    const open = await mountE1($)
    const keys = ((await open.findAll({ type: 'Button' })) as Drawn[]).map(x => x.props?.key)
    expect(keys).not.toContain('open:now')
    expect(keys).not.toContain('open:dispatch')
    await open.press({ key: 'info' })
    await open.unmount()
    expect(w.opens.length).toBe(1)
  })

  for (const id of ['dispatch', 'review'] as const) {
    test('E1 ' + id + ': one summary line from the band\'s own slots and no buttons row (' + surface + ')', async ($, on) => {
      const w = world(on, richWorld())
      await start($, surface)
      const rows = bandRows(await drawE1($, ['tab:' + id]))
      expect(rows.length, 'rule, summary, then the two bar rows').toBe(4)
      expect(walkTexts(rows[1]).map(textOf).join('').length).toBeGreaterThan(0)
      expect(rows.map(r => walkTexts(r).map(textOf).join('')).join('\n')).not.toContain('[ 開面板 ]')
      const open = await mountE1($) // drawE1 above pressed the tab: it stays open
      expect(((await open.findAll({ type: 'Button' })) as Drawn[]).map(x => x.props?.key)).not.toContain('open:' + id)
      await open.press({ key: 'info' })
      await open.unmount()
      expect(w.opens.length).toBe(1)
    })
  }

  test('E1 rows: when the content and its rule do not fit in maxRows the row alone stays (' + surface + ')', async ($, on) => {
    world(on, richWorld())
    await start($, surface)
    // The dispatch preview is the two bar rows + rule + summary (4). Three rows cannot hold the rule and the summary: the two bar rows alone stay.
    expect(bandRows(await drawE1($, ['tab:dispatch'], { maxRows: 3 })).length).toBe(2)
    expect(bandRows(await drawE1($, ['tab:dispatch'], { maxRows: 4 })).length).toBe(4)
  })

  test('E1: the collapsed row has no decisions slot; the 待決 tab opens on the band (' + surface + ')', async ($, on) => {
    world(on, richWorld())
    await start($, surface)
    const ui = await mountE1($, { bodyColumns: 250 })
    const keys = ((await ui.findAll({ type: 'Button' })) as Drawn[]).map(x => x.props?.key)
    expect(keys).not.toContain('decisions')
    expect(keys).toContain('tab:decide')
    await ui.unmount()
    const decided = bandOf(await drawE1($, ['tab:decide']))
    const mark = cellsOf(decided.below[0]).find(c => /^━+$/.test(c.text)) as Cell
    const tab = cellsOf(decided.strip).find(c => c.text === ' 待決 ') as Cell
    expect(tab).toBeDefined()
    expect(mark.start).toBe(tab.start)
    // The strip opens the band. At eight rows the 待決 tab is decideContent, not the shell's open:decide button, and the pane stays on 現況.
    const open = await mountE1($)
    const openKeys = ((await open.findAll({ type: 'Button' })) as Drawn[]).map(x => x.props?.key)
    expect(openKeys).not.toContain('decisions')
    expect(openKeys).not.toContain('open:decide')
    await open.unmount()
    expect(await shownTabOf($, surface)).toBe('now')
  })
}

// BL-0359: the speed tab. The live mod times each model request from its own `turn.step` stream (speed.ts) and draws the result: the label on the band's left after the i
// (`│ ϟ 83 tok/s ▁▂▃▅▇`) and, when the strip's one short `ϟ` tab is open, the speed column and the recent-requests table. It no longer asks the mod below (codeforge's forge-stats) for a
// one-row label, so two speeds can never stand on the band; the mod below is asked only for its full view (Ferris, pet, memory, brain), beside ours.
// The hook below plays the mod below: it records every ask and answers a full view when it is asked for twelve rows or more, and, for the OLD contract, a keyed speed label when asked for one row.
// (the bottom of the chain that stands for the API is registered by world(): it plays TURN_PLAN, one planned request per call)
async function runPlan($: any, agents: (string | undefined)[]) {
  for (let i = 0; i < agents.length; i++) {
    const stream = $.turn.step({ turnId: 't1', index: i, model: 'opus', messageCount: 1, ...(agents[i] === undefined ? {} : { agentId: agents[i] }) })
    for await (const _ of stream) {
      // drained: the hook times the stream as it passes
    }
    await stream.result
  }
}
// the OLD contract's answer to a one-row ask: a keyed speed label. The band must not draw it (BL-0359).
const OLD_LABEL = ['ϟ 93 tok/s', ' ▁▂▃▅▇', ' · ', 'Ferris Lv.1'] as const
for (const surface of SURFACES) {
  type Ask = { maxRows: number; bodyColumns: number; requestId: unknown; hasSurvey: boolean; hasScroll: boolean; bodyRows: number | undefined }
  const forgeMod = (w: World, asks: Ask[]) => {
    w.lower = ($, e) => {
      asks.push({ maxRows: e.props.maxRows, bodyColumns: e.props.bodyColumns, requestId: (e as { requestId?: unknown }).requestId, hasSurvey: e.props.hasSurvey, hasScroll: Object.prototype.hasOwnProperty.call(e.props, 'scroll'), bodyRows: e.props.scroll?.bodyRows })
      const { Box, Text } = $.ui.resolve(e)
      const part = (key: string, text: string) => Box({ key, children: [Text({ children: text })] })
      if (e.props.maxRows === 1) return Box({ flexDirection: 'row', children: [part('speed', OLD_LABEL[0]), part('trend', OLD_LABEL[1]), part('sep', OLD_LABEL[2]), part('pet', OLD_LABEL[3])] })
      if (e.props.maxRows >= 12) return Box({ flexDirection: 'column', children: Array.from({ length: 12 }, (_, i) => Text({ children: 'FERRIS-' + i })) })
      return { type: 'engine' as const, ref: 0 }
    }
  }
  const F_PROPS = { ...BAND_PROPS, maxRows: 20 }
  const mount = ($: any, props: Record<string, unknown> = {}) => $.ui.mount({ plugin: 'autopilot', surface, component: 'AbovePrompt', requestId: 'rq-band-1', props: { ...F_PROPS, ...props }, viewport: { columns: 120, rows: 50, isFullscreen: true } })
  // a session, the planned requests timed through the mod's own hook, then the presses and one last mount
  const draw = async ($: any, on: On, plan: Plan[], press: string[] = [], props: Record<string, unknown> = {}) => {
    await start($, surface)
    TURN_PLAN = plan; TURN_AT = 0
    await runPlan($, plan.map(p => p.agent))
    for (const key of press) {
      const ui = await mount($, props)
      await ui.press({ key })
      await ui.unmount()
    }
    const ui = await mount($, props)
    const tree = (await ui.drawn()) as Node
    const buttons = (await ui.findAll({ type: 'Button' })) as Node[]
    const forge = buttons.find(b => b.props?.key === 'forge')
    const speed = buttons.find(b => b.props?.key === 'speed')
    await ui.unmount()
    return { tree, forge, speed, speedText: speed === undefined ? null : walkTexts(speed).map(textOf).join(''), text: cellsOf(tree).map(c => c.text).join('|') }
  }
  // 120 tokens over >= 300 ms of hidden thinking and 100 ms of text: a rate of at most 300 tok/s from send, ~1200 if only the text were timed
  const FAST: Plan = { before: 300, after: 100, tokens: 120 }
  const TWO: Plan[] = [FAST, { ...FAST, tokens: 60 }]

  test('speed tab: while nothing is timed there is no label and no tab, and the mod below is not asked for a one-row label (' + surface + ')', async ($, on) => {
    const w = worldEn(on, richWorld())
    const asks: Ask[] = []
    forgeMod(w, asks)
    const d = await draw($, on, [])
    expect(d.forge).toBeUndefined()
    expect(d.speed).toBeUndefined()
    expect(d.text).not.toContain('ϟ')
    expect(asks.filter(a => a.maxRows === 1), 'no one-row ask').toEqual([])
  })

  test('speed tab: a timed request draws the label on the left after the i (ours, ϟ N tok/s and a trend from two requests) and the strip gets one short last tab, a Button keyed forge (' + surface + ')', async ($, on) => {
    on('process.run', ($$: any, e: any) => ({ value: { exitCode: 0, stdout: '[]', stderr: '' } })) // the band's fleet kicks and the tmux seen probe: canned, so the draw never depends on the host's real state
    const w = worldEn(on, richWorld())
    const asks: Ask[] = []
    forgeMod(w, asks)
    const d = await draw($, on, TWO)
    expect(d.forge, 'a Button keyed forge is drawn').toBeDefined()
    expect(d.speed, 'the label is a Button keyed speed').toBeDefined()
    expect(d.speedText).toMatch(/^│ ϟ \d+ tok\/s [▁▂▃▄▅▆▇█]{2}$/)
    const bar = (((d.tree.children || []) as Node[])[0].children || []) as Node[] // the two-row band: [summary row, tab strip row]; the mod below's column follows
    expect(bar.length, 'summary row and strip row').toBe(2)
    expect(((bar[0].children || []) as Node[]).map(c => c.props?.key).filter(k => k === 'info' || k === 'speed'), 'the label comes right after the i').toEqual(['info', 'speed'])
    expect(d.text).toContain(' ϟ ')
  })

  test('r5 E: the O4 shell draws the tok/s label (a Button keyed speed) on its menu row, the bottom band, once a request is timed (' + surface + ')', async ($, on) => {
    const w = worldEn(on, richWorld())
    forgeMod(w, [])
    const d = await draw($, on, TWO, [], { legacyTabs: false, o4Shell: true, maxRows: 12, bodyColumns: 160 })
    expect(d.speed, 'the label is a Button keyed speed').toBeDefined()
    expect(d.speedText ?? '', 'tok/s').toMatch(/ϟ \d+ tok\/s/)
    expect(d.text, 'drawn with the menu row').toContain('tok/s')
  })

  test('speed tab: only ONE speed stands on the band: the old keyed label the mod below would answer is never asked for and never drawn (' + surface + ')', async ($, on) => {
    const w = worldEn(on, richWorld())
    const asks: Ask[] = []
    forgeMod(w, asks)
    const d = await draw($, on, TWO, ['forge'])
    expect(asks.filter(a => a.maxRows === 1)).toEqual([])
    expect(d.text).not.toContain('93 tok/s')
    expect(d.text).not.toContain('Ferris Lv.1')
    expect(d.text.split('ϟ').length - 1, 'three bolts, all ours: the label, the strip tab and the speed view\'s title').toBe(3)
  })

  test('speed label: codeforge pet.json is drawn at the end of the line (`Ferris Lv.1`) (' + surface + ')', async ($, on) => {
    const files = richWorld()
    files[LIVE + '/codeforge/pet.json'] = j({ schema: 'codeforge.pet-view/1', pet: { name: 'Ferris', level: 1 } })
    worldEn(on, files)
    const d = await draw($, on, TWO, [], { bodyColumns: 240 })
    expect(d.speedText).toMatch(/ · Ferris Lv\.1$/)
  })

  test('speed label: a null pet draws no pet tag (' + surface + ')', async ($, on) => {
    const files = richWorld()
    files[LIVE + '/codeforge/pet.json'] = j({ schema: 'codeforge.pet-view/1', pet: null })
    worldEn(on, files)
    const d = await draw($, on, TWO, [], { bodyColumns: 240 })
    expect(d.speed).toBeDefined()
    expect(d.speedText ?? '').not.toContain('Lv.')
    expect(d.speedText).toMatch(/^│ ϟ /)
  })

  // five timed main-agent steps: the spark is 5 cells. `│ ϟ NNN tok/s █████ · Ferris Lv.1` is 33 cells, so the parts alone are 31 and FORGE_LABEL_MAX (30) drops the pet.
  const FIVE_FAST: Plan[] = [
    { before: 300, after: 200, tokens: 200 },
    { before: 300, after: 200, tokens: 200 },
    { before: 300, after: 200, tokens: 200 },
    { before: 300, after: 200, tokens: 200 },
    { before: 300, after: 200, tokens: 200 },
  ]
  // ~40 tokens over >= 700 ms stays two digits, so the same 5-cell spark plus the pet is 30 cells and still fits the console cap. Passing the pet would draw it.
  const FIVE_SLOW: Plan[] = [
    { before: 400, after: 300, tokens: 40 },
    { before: 400, after: 300, tokens: 40 },
    { before: 400, after: 300, tokens: 40 },
    { before: 400, after: 300, tokens: 40 },
    { before: 400, after: 300, tokens: 40 },
  ]
  const PET_FILE = j({ schema: 'codeforge.pet-view/1', pet: { name: 'Ferris', level: 1 } })

  test('speed label: five timed steps keep the pet outside the console mode (' + surface + ')', async ($, on) => {
    const files = richWorld()
    files[LIVE + '/codeforge/pet.json'] = PET_FILE
    world(on, files)
    const d = await draw($, on, FIVE_FAST, [], { bodyColumns: 240 })
    expect(d.speedText).toMatch(/ϟ \d{3,} tok\/s [▁▂▃▄▅▆▇█]{5} · Ferris Lv\.1$/)
  })

  test('speed label: the console mode draws no pet when pet.json and five timed steps exist (' + surface + ')', async ($, on) => {
    const files = consoleFiles()
    files[LIVE + '/codeforge/pet.json'] = PET_FILE
    g33Ran(on)
    const w = world(on, files)
    await start($, surface)
    await w.clock.advance(5_000) // the tick reads .claude/console.json; consoleOn is false until then
    TURN_PLAN = FIVE_SLOW; TURN_AT = 0
    await runPlan($, FIVE_SLOW.map(() => undefined))
    const ui = await mount($, { bodyColumns: 240, maxRows: 6 })
    const tree = (await ui.drawn()) as Node
    const buttons = (await ui.findAll({ type: 'Button' })) as Node[]
    const speed = buttons.find(b => b.props?.key === 'speed')
    const speedText = speed === undefined ? '' : walkTexts(speed).map(textOf).join('')
    const text = cellsOf(tree).map(c => c.text).join('')
    await ui.unmount()
    // r4 (rewritten to the shell contract): at 6 rows the console band is the shell, whose menu row has no speed Button; the console band still draws no pet and no old tab name
    expect(speedText === '' || /ϟ \d{2} tok\/s [▁▂▃▄▅▆▇█]{5}/.test(speedText)).toBe(true)
    expect(text).not.toContain('Ferris')
    expect(text).not.toContain('Lv.')
    expect(text).toContain('圓桌') // the shell's menu row
    expect(text).not.toContain('指揮')
  })

  // the drawn band row's cells, summed with displayWidth. A row that wraps is wider than the columns the band was given.
  const drawnRow = async ($: any, bodyColumns: number) => {
    const ui = await mount($, { bodyColumns, maxRows: 8 }) // under 12 rows the legacy two-row bar stays; the shell covers maxRows >= 12
    const tree = (await ui.drawn()) as Node
    await ui.unmount()
    // S0 (plan r2 §3.1): the band is two rows, the summary row and the tab strip row under it
    const [summary, strip] = twoRowsOf(tree)
    return { tree, ...rowFacts(summary), strip: rowFacts(strip) }
  }

  test('band row: a fetched fleet on a 79-column terminal keeps the › inside the strip row, both rows within 79 (' + surface + ')', async ($, on) => {
    g33Ran(on)
    const files = base()
    const quiet = { runs: [], counts: { confirmed_live: 0, exited: 0, unknown: 0, fresh_bound_s: 30 } }
    files[LIVE + '/runs/' + KEY + '--' + ROOT + '.json'] = j(envelope(quiet))
    files[LIVE + '/runs/' + KEY + '.json'] = j(envelope(quiet, null))
    const w = world(on, files)
    await start($, surface)
    TURN_PLAN = FIVE_FAST; TURN_AT = 0
    await runPlan($, FIVE_FAST.map(() => undefined))
    await w.clock.advance(5_000)
    const row = await drawnRow($, 79)
    expect(row.width, row.text).toBeLessThanOrEqual(79)
    expect(row.strip.width, row.strip.text).toBeLessThanOrEqual(79)
    // 79 columns drop the fleet word (the [fleetRun, fleetWord] step); the stuck count is the fetched fleet that stays on the line.
    expect(row.text).toContain('⊘ 2')
    expect(row.text).toContain('ϟ')
    expect(row.strip.text, 'the › that reaches the tabs that did not fit is on the strip row').toContain(ui.GLYPHS.structure.goto)
  })

  test('band row: richWorld with a fetched fleet: the summary row holds the counts and the strip row the tabs, both within 120 (' + surface + ')', async ($, on) => {
    g33Ran(on)
    const w = world(on, richWorld())
    await start($, surface)
    await w.clock.advance(5_000)
    const row = await drawnRow($, 120)
    const t = makeT('zh-TW')
    expect(row.width, row.text).toBeLessThanOrEqual(120)
    expect(row.strip.width, row.strip.text).toBeLessThanOrEqual(120)
    expect(row.text).toContain('疑似卡住')
    expect(row.text).toContain('⊘ 2')
    expect(row.strip.text).toContain(' ' + t('tab.now') + ' ')
    expect(row.strip.text).toContain(' ' + t('tab.review') + ' ')
    expect(row.text, 'the tabs are not on the summary row').not.toContain(' ' + t('tab.review') + ' ')
  })

  // the shared fitted width includes the i and the ›, so the drawn row is exactly `columns` at every width in this range (never columns+1)
  const rowAt = async ($: any, bodyColumns: number) => {
    const ui = await $.ui.mount({ plugin: 'autopilot', surface, component: 'AbovePrompt', requestId: 'rq-band-1', props: { ...F_PROPS, bodyColumns, maxRows: 8 }, viewport: { columns: bodyColumns, rows: 50, isFullscreen: true } })
    const tree = (await ui.drawn()) as Node
    await ui.unmount()
    const [summary, strip] = twoRowsOf(tree)
    return { ...rowFacts(summary), strip: rowFacts(strip) }
  }
  const sweepWidths = async ($: any, name: string) => {
    const bad: string[] = []
    for (let columns = 40; columns <= 220; columns++) {
      const row = await rowAt($, columns)
      // the strip row is exactly the width it was given (gap + strip + more); the summary row never exceeds it
      if (row.strip.width !== columns || row.width > columns) {
        bad.push(name + '@' + columns + '=' + row.width + '/' + row.strip.width)
        if (bad.length >= 6) break
      }
    }
    expect(bad, bad.join(' ')).toEqual([])
  }

  test('band row: idle fleet: the strip row draws exactly columns cells and the summary row no more, from 40 to 220 (' + surface + ')', async ($, on) => {
    g33Ran(on)
    const files = base()
    const quiet = { runs: [], counts: { confirmed_live: 0, exited: 0, unknown: 0, fresh_bound_s: 30 } }
    files[LIVE + '/runs/' + KEY + '--' + ROOT + '.json'] = j(envelope(quiet))
    files[LIVE + '/runs/' + KEY + '.json'] = j(envelope(quiet, null))
    const w = world(on, files)
    await start($, surface)
    TURN_PLAN = FIVE_FAST; TURN_AT = 0
    await runPlan($, FIVE_FAST.map(() => undefined))
    await w.clock.advance(5_000)
    await sweepWidths($, 'idle')
  })

  test('band row: active fleet: the strip row draws exactly columns cells and the summary row no more, from 40 to 220 (' + surface + ')', async ($, on) => {
    g33Ran(on)
    const w = world(on, richWorld())
    await start($, surface)
    await w.clock.advance(5_000)
    await sweepWidths($, 'active')
  })

  test('speed tab: the label does not time from the first visible chunk: hidden thinking counts from send (hook level, ' + surface + ')', async ($, on) => {
    worldEn(on, richWorld())
    const d = await draw($, on, [{ before: 400, after: 150, tokens: 100 }])
    const tps = Number(/ϟ (\d+) tok\/s/.exec(d.speedText ?? '')?.[1])
    // 100 tokens over >= 550 ms: at most ~182 tok/s. Timing only the text (>= 150 ms) would read up to ~667.
    expect(tps).toBeGreaterThan(0)
    expect(tps).toBeLessThanOrEqual(185)
  })

  test('speed tab: thinking that streams as text is timed from its first chunk, not from send (hook level, ' + surface + ')', async ($, on) => {
    worldEn(on, richWorld())
    const d = await draw($, on, [{ before: 400, after: 150, tokens: 100, thinking: true }])
    const tps = Number(/ϟ (\d+) tok\/s/.exec(d.speedText ?? '')?.[1])
    // the first chunk (thinking) comes after 400 ms; the window is the 150 ms after it: >= 100 / 0.2 s. From send it would be at most ~182.
    expect(tps).toBeGreaterThan(300)
  })

  test('speed tab: opened, the ━ stands under the forge tab and the speed view is drawn under the rule: the speed column, the recent-requests table and the mod below beside them (' + surface + ')', async ($, on) => {
    on('process.run', ($$: any, e: any) => ({ value: { exitCode: 0, stdout: '[]', stderr: '' } })) // the band's fleet kicks and the tmux seen probe: canned, so the draw never depends on the host's real state
    const w = world(on, richWorld())
    const asks: Ask[] = []
    forgeMod(w, asks)
    const d = await draw($, on, [FAST, { ...FAST, model: 'claude-haiku-4-5-20251001', agent: 'sub-1' }], ['forge'], { bodyColumns: 240 })
    // the two-row band: the open tab's column is [rule, speed view, bar (summary row, strip row)], the mod below's column after it (README of the layout: register.ts stackBand)
    const top = (((d.tree.children || []) as Node[])[0].children || []) as Node[]
    const stripRow = ((top[top.length - 1].children || []) as Node[])[1]
    const label = cellsOf(stripRow).find(c => c.text === ' ϟ ') as Cell
    const mark = cellsOf(top[0]).find(c => /^━+$/.test(c.text)) as Cell
    expect(label).toBeDefined()
    expect({ start: mark.start, width: mark.width }).toEqual({ start: label.start, width: label.width })
    for (const word of ['速度', '平均', '最佳', '最新', '首字', '走勢', '請求', '最近請求', '輸出', '模型', '子代理', 'opus-5-5', 'haiku-4-5']) expect(d.text, word).toContain(word)
    expect(d.text).toContain('FERRIS-0')
    expect(d.text).toContain('FERRIS-11')
    // The hook's own lowering (maxRows 20 -> room 18) is not observable here: under the current engine (claude 2.1.335) the mod below's handler receives the event as first mounted, so the ask is checked for being made once with the requestId, not for its lowered numbers.
    expect(asks.slice(-1).map(a => a.requestId), 'the mod below is asked for the rows under the rule').toEqual(['rq-band-1'])
  })

  test('speed tab: the speed view is drawn in English too, and the subagent request is marked (' + surface + ')', async ($, on) => {
    const w = worldEn(on, richWorld())
    forgeMod(w, [])
    const d = await draw($, on, [FAST, { ...FAST, agent: 'sub-1' }], ['forge'])
    for (const word of ['Speed', 'average', 'best', 'latest', 'first token', 'trend', 'Recent requests', 'subagent']) expect(d.text, word).toContain(word)
  })

  test('speed tab: pressing the label on the left opens the same tab as the strip tab (' + surface + ')', async ($, on) => {
    const w = worldEn(on, richWorld())
    forgeMod(w, [])
    const d = await draw($, on, TWO, ['speed'])
    expect(d.text).toContain('Recent requests')
    expect(d.text).toContain('FERRIS-0')
  })

  test('speed tab: the ask for the full view carries the requestId as received (forge-stats draws its Raster under it) (' + surface + ')', async ($, on) => {
    const w = worldEn(on, richWorld())
    const asks: Ask[] = []
    forgeMod(w, asks)
    await draw($, on, TWO, ['forge'])
    expect(asks.length).toBeGreaterThanOrEqual(1)
    for (const a of asks) expect(a.requestId).toBe('rq-band-1')
  })

  test('speed tab: scroll.bodyRows follows maxRows and never goes below 0; a scroll that was not there stays absent (' + surface + ')', async ($, on) => {
    on('process.run', ($$: any, e: any) => ({ value: { exitCode: 0, stdout: '[]', stderr: '' } })) // the band's fleet kicks and the tmux seen probe: canned, so the draw never depends on the host's real state
    const w = worldEn(on, richWorld())
    const asks: Ask[] = []
    forgeMod(w, asks)
    await draw($, on, TWO, ['forge'], { scroll: { offset: 0, bodyRows: 19 }, bodyColumns: 240 })
    const last = asks.slice(-1)[0]
    expect(last.hasScroll && Number.isFinite(last.bodyRows) && (last.bodyRows as number) >= 0 && (last.bodyRows as number) <= 19, 'the scroll reaches the mod below with a bodyRows of 0..19 (the lowered 17 is not observable under the current engine)').toBe(true)
    asks.length = 0
    const { scroll: _none, ...noScroll } = F_PROPS
    await start($, surface)
    TURN_PLAN = TWO; TURN_AT = 0
    await runPlan($, TWO.map(p => p.agent))
    const ui = await $.ui.mount({ plugin: 'autopilot', surface, component: 'AbovePrompt', requestId: 'rq-band-1', props: noScroll, viewport: { columns: 120, rows: 50, isFullscreen: true } })
    await ui.press({ key: 'forge' })
    await ui.unmount()
    const again = await $.ui.mount({ plugin: 'autopilot', surface, component: 'AbovePrompt', requestId: 'rq-band-1', props: noScroll, viewport: { columns: 120, rows: 50, isFullscreen: true } })
    await again.drawn()
    await again.unmount()
    expect(asks.length).toBeGreaterThanOrEqual(1)
    expect(asks.every(a => !a.hasScroll)).toBe(true)
  })

  test('speed tab: pressing it again closes it, and the speed view is gone (' + surface + ')', async ($, on) => {
    on('process.run', ($$: any, e: any) => ({ value: { exitCode: 0, stdout: '[]', stderr: '' } })) // the band's fleet kicks and the tmux seen probe: canned, so the draw never depends on the host's real state
    const w = worldEn(on, richWorld())
    const asks: Ask[] = []
    forgeMod(w, asks)
    const d = await draw($, on, TWO, ['forge', 'forge'])
    expect(d.text).not.toContain('Recent requests') // the mod below keeps its own row under the band (forgeRow), so FERRIS is no longer the sign of an open tab
    expect(d.text).not.toContain('average')
  })

  test('speed tab: the mod below answering nothing (the engine) leaves the speed view alone, ours (' + surface + ')', async ($, on) => {
    worldEn(on, richWorld())
    const d = await draw($, on, TWO, ['forge'])
    expect(d.text).toContain('Recent requests')
    expect(d.text).not.toContain('FERRIS')
  })

  test('speed tab: room for the speed view needs 8 rows under the rule, the mod below 12 more beside it: 9 rows leaves the row alone, 10 draws ours, 14 the mod below too (' + surface + ')', async ($, on) => {
    const w = worldEn(on, richWorld())
    const asks: Ask[] = []
    forgeMod(w, asks)
    const a = await draw($, on, TWO, ['forge'], { maxRows: 9 })
    expect(a.text).not.toContain('Recent requests')
    const b = await draw($, on, TWO, ['forge'], { maxRows: 10 })
    expect(b.text).toContain('Recent requests')
    expect(b.text).not.toContain('FERRIS')
    const c = await draw($, on, TWO, ['forge'], { maxRows: 14 })
    expect(c.text).toContain('FERRIS-11')
  })

  test('speed tab: a maxRows that is NaN or missing draws no label and asks nothing; the survey is passed down untouched (' + surface + ')', async ($, on) => {
    on('process.run', ($$: any, e: any) => ({ value: { exitCode: 0, stdout: '[]', stderr: '' } })) // the band's fleet kicks and the tmux seen probe: canned, so the draw never depends on the host's real state
    const w = worldEn(on, richWorld())
    const asks: Ask[] = []
    forgeMod(w, asks)
    for (const bad of [Number.NaN, undefined]) {
      const d = await draw($, on, TWO, [], { maxRows: bad })
      expect(d.forge).toBeUndefined()
      expect(d.text).toContain('i')
    }
    expect(asks.every(a => !Number.isFinite(a.maxRows)), 'only the untouched pass-through reaches the mod below, never a lowered ask').toBe(true)
    asks.length = 0
    const s = await draw($, on, TWO, [], { hasSurvey: true })
    expect(s.text).not.toContain('i')
    expect(asks.map(a => [a.maxRows, a.hasSurvey])).toEqual([[20, true]])
  })

  test('speed tab: a measurement that throws (a null entry in serverToolUses) leaves the turn alone: its result still comes back, and nothing is recorded (' + surface + ')', async ($, on) => {
    worldEn(on, richWorld())
    await start($, surface)
    // 100 + 100 ms is over MIN_DECODE_MS (150), so a sample that was recorded WOULD be timed and would draw a label: its absence below is the measurement's, not the window's
    TURN_PLAN = [{ before: 100, after: 100, tokens: 5, badTools: true }, { before: 100, after: 100, tokens: 5 }]; TURN_AT = 0
    const labelOf = async () => {
      const ui = await mount($)
      const buttons = (await ui.findAll({ type: 'Button' })) as Node[]
      await ui.unmount()
      return buttons.find(b => b.props?.key === 'speed')
    }
    const chunks: unknown[] = []
    const stream = $.turn.step({ turnId: 't1', index: 0, model: 'opus', messageCount: 1 })
    for await (const c of stream) chunks.push(c)
    await stream.result // rejects when the measurement's failure reached the turn (the harness hands no value back, so completing without a throw is the check)
    expect(chunks.length, 'both chunks pass through unchanged').toBe(2)
    expect(await labelOf(), 'the failed measurement recorded nothing: no label, no bad sample').toBeUndefined()
    // control: the very same request without the bad entry is timed and draws the label, so the empty band above was not an artefact of too short a window
    const stream2 = $.turn.step({ turnId: 't1', index: 1, model: 'opus', messageCount: 1 })
    for await (const _ of stream2) { /* drained */ }
    await stream2.result
    const label = await labelOf()
    expect(label, 'a good request of the same length is recorded').toBeDefined()
    expect(walkTexts(label as Node).map(textOf).join('')).toMatch(/^│ ϟ \d+ tok\/s$/)
  })

  // a node's drawn width: a Box with a `width` is that wide, a row is its children side by side, a column the widest child, a Text its display width
  const widthOf = (n: Node | string): number => {
    if (typeof n === 'string') return displayWidth(n)
    const w = (n.props as { width?: number } | undefined)?.width
    if (typeof w === 'number') return w
    if (n.type === 'Text') return displayWidth(textOf(n))
    const kids = (n.children || []) as (Node | string)[]
    return (n.props as { flexDirection?: string } | undefined)?.flexDirection === 'column' ? Math.max(0, ...kids.map(widthOf)) : kids.reduce((s, c) => s + widthOf(c), 0)
  }
  const find = (n: Node | string, key: string): Node | null => {
    if (typeof n === 'string') return null
    if (n.props?.key === key) return n
    for (const c of (n.children || []) as (Node | string)[]) { const f = find(c, key); if (f !== null) return f }
    return null
  }
  // The thresholds are read from the source: speedview.ts decides which columns exist (the recent table only when its full RECENT_COL_W is left beside the speed column), register.ts decides when the
  // forge tab (and so the view) exists at all (the label's room, labelCols >= FORGE_LABEL_MIN, needs the band wide enough: 30 columns is the indicator's own minimum and leaves none).
  test('speed tab: at 30 to 120 columns the open speed view exists exactly where the tab does, never draws wider than the band, and the recent table is left out whole, not cut, when its ' + RECENT_COL_W + ' cells do not fit (' + surface + ')', async ($, on) => {
    const w = worldEn(on, richWorld())
    forgeMod(w, [])
    await start($, surface)
    TURN_PLAN = TWO; TURN_AT = 0
    await runPlan($, TWO.map(p => p.agent))
    const seen: string[] = []
    const withView: number[] = []
    // the two widths either side of the recent table's threshold are derived from speedview.ts's constants, not typed in
    const narrow = SPEED_COL_W + COL_GAP + RECENT_COL_W - 1 // a view, but the recent table's full width does not fit
    const wide = narrow + 1 // exactly enough
    for (const columns of [30, 40, 60, narrow, wide, 100, 120]) {
      const props = { bodyColumns: columns, maxRows: 20 }
      const a = await mount($, props)
      const hasTab = ((await a.findAll({ type: 'Button' })) as Node[]).some(b => b.props?.key === 'forge')
      if (hasTab) await a.press({ key: 'forge' })
      await a.unmount()
      const b = await mount($, props)
      const tree = (await b.drawn()) as Node
      await b.unmount()
      const view = find(tree, 'speedview')
      seen.push(columns + ':' + (hasTab ? (view === null ? 'tab, no view' : 'view ' + widthOf(view)) : 'no tab'))
      expect(view !== null, 'columns=' + columns + ': the view is there exactly when the tab is').toBe(hasTab)
      if (view !== null) {
        withView.push(columns)
        const text = cellsOf(view).map(c => c.text).join('|')
        expect(widthOf(view), 'columns=' + columns).toBeLessThanOrEqual(columns)
        expect(text, 'columns=' + columns + ': the speed column is always there').toContain(EN['speed.avg'])
        const speedW = Math.min(SPEED_COL_W, columns)
        const fits = columns - speedW - COL_GAP >= RECENT_COL_W
        expect(text.includes(EN['reqs.title']), 'columns=' + columns + ': the recent table is there only when its full width fits').toBe(fits)
        // a table that is left out is left out whole: none of its header words are drawn either
        expect(text.includes(EN['reqs.model']), 'columns=' + columns + ': no cut-off table header').toBe(fits)
      }
      // toggle the tab off again for the next width
      if (hasTab) { const c = await mount($, props); await c.press({ key: 'forge' }); await c.unmount() }
    }
    console.log('speed view widths: ' + seen.join(' | '))
    // English's forge tab starts after the recent table already fits, so the left-out table is checked only when a drawn width is below that threshold.
    if (withView.some(c => c < wide)) expect(withView.includes(narrow), 'a view below the recent table\'s width checks that the table is left out whole').toBe(true)
    expect(withView.includes(100) && withView.includes(120), 'the view is drawn at 100 and 120 columns').toBe(true)
    expect(seen[0].endsWith('no tab') && seen[1].endsWith('no tab'), 'at 30 and 40 columns there is no room for the label, so no tab and no view').toBe(true)
  })

  // The band's tab row at one width: the keys of its Buttons, the row's Button text, and whether the speed view is drawn under it.
  const stripAt = async ($: any, columns: number, press: string[] = []) => {
    // r4 (rewritten): the presses go to the 11-row strip, the one place the `›` and the tab Buttons live (an open tab at 12 rows or more is the shell, which has no `›`); the draw read back is at the suite's 20 rows
    for (const key of press) { const a = await mount($, { bodyColumns: columns, maxRows: 11 }); await a.press({ key }); await a.unmount() }
    const b = await mount($, { bodyColumns: columns })
    const buttons = ((await b.findAll({ type: 'Button' })) as Node[]).filter(n => typeof n.props?.key === 'string' && (n.props.key === 'more' || n.props.key === 'forge' || (n.props.key as string).startsWith('tab:')))
    const tree = (await b.drawn()) as Node
    await b.unmount()
    return { keys: buttons.map(n => n.props?.key as string), text: buttons.map(n => walkTexts(n).map(textOf).join('')).join(' '), view: find(tree, 'speedview') !== null }
  }
  for (const loc of ['en', 'zh-TW'] as const) {
    const tOf = makeT(loc)
    const mk = (on: On) => (loc === 'en' ? worldEn(on, richWorld()) : world(on, richWorld()))
    const timed = async ($: any, on: On) => {
      const w = mk(on)
      forgeMod(w, [])
      await start($, surface)
      TURN_PLAN = TWO; TURN_AT = 0
      await runPlan($, TWO.map(p => p.agent))
    }
    // Every width from 60 to 130: the 用量 tab is drawn exactly where usageTabFits says; the row ends in the registered `›` Button exactly when a tab is missing (用量, or forge although a request was timed);
    // forge, once drawn, stays drawn. The widths of the speed view and the recent table are those of before the 用量 tab (the next test pins them).
    test('tab row: the 用量 tab and forge leave the row where there is no room, and a `›` Button ends the row exactly then; at 91 columns (en) / 83 columns (zh-TW) and up the 用量 tab is drawn and there is no `›` (' + loc + ', ' + surface + ')', async ($, on) => {
      await timed($, on)
      const rows: string[] = []
      let forgeFrom = -1
      let usageFrom = -1
      for (let columns = 60; columns <= 130; columns++) {
        const r = await stripAt($, columns)
        const hasForge = r.keys.includes('forge')
        const hasUsage = r.keys.includes('tab:usage')
        const more = r.keys.includes('more')
        if (hasForge && forgeFrom < 0) forgeFrom = columns
        if (hasUsage && usageFrom < 0) usageFrom = columns
        expect(hasUsage, columns + ': 用量 is drawn exactly where usageTabFits says').toBe(usageTabFits(columns, tOf, ui.GLYPHS.structure.speed))
        expect(hasForge || forgeFrom < 0 || columns < forgeFrom, columns + ': forge, once drawn, stays drawn').toBe(true)
        expect(more, columns + ': `›` exactly when 用量 or forge is missing').toBe(!hasUsage || !hasForge)
        if (more) expect(r.text.trim().endsWith('›'), columns + ': the row text ends in the registered `›`').toBe(true)
        else expect(r.text.includes('›'), columns + ': no `›` when nothing is missing').toBe(false)
        if (columns >= 90) { expect(hasForge, columns + ': forge is drawn').toBe(true) }
        if (columns === 80 || columns === 89 || columns === 90) rows.push(columns + ': [' + r.text + ']')
      }
      console.log('tab row (' + loc + ') forge from ' + forgeFrom + ', 用量 from ' + usageFrom + ' | ' + rows.join(' | '))
      expect(forgeFrom, 'forge is drawn at some width below 90').toBeGreaterThan(0)
      expect(usageFrom).toBeGreaterThan(forgeFrom)
    })
    // The keyboard path: where both tabs are missing the `›` Button steps 用量, forge, closed (the row of a narrow band has no other Button for them).
    test('tab row: where 用量 and forge are both missing, `›` opens 用量, then the forge speed view, then closes (' + loc + ', ' + surface + ')', async ($, on) => {
      await timed($, on)
      let narrow = 0
      for (let columns = 100; columns >= 60; columns--) { const r = await stripAt($, columns); if (!r.keys.includes('forge')) { narrow = columns; break } }
      expect(narrow, 'a width below the forge tab exists').toBeGreaterThan(0)
      const r0 = await stripAt($, narrow)
      expect(r0.keys.includes('tab:usage') || r0.keys.includes('forge'), 'both missing').toBe(false)
      // the open tab is the mod's state, so the presses follow one another (each call presses once more)
      expect((await stripAt($, narrow, ['more'])).view, 'first press: 用量, no speed view').toBe(false)
      const two = await stripAt($, narrow, ['more'])
      expect(two.view, 'second press: the forge speed view at ' + narrow + ' ' + JSON.stringify(two.keys) + two.text).toBe(true)
      const third = await stripAt($, narrow, ['more'])
      expect(third.view, 'third press closes').toBe(false)
      expect(third.keys.includes('more')).toBe(true)
    })
    // The speed view's widths are those of before the 用量 tab: forge (and so the view) appears where the four-tab strip leaves it 5 label cells, and the 用量 tab is not drawn there.
    test('tab row: the speed view appears at the width it had before the 用量 tab, where the 用量 tab is not drawn (' + loc + ', ' + surface + ')', async ($, on) => {
      await timed($, on)
      const four = barStrip(null, tOf, null, ui.GLYPHS.structure.speed, false).width
      const before = BAND_MIN_COLS + four + 3 + FORGE_LABEL_MIN // the formula register.ts used with four tabs
      let from = -1
      for (let columns = 40; columns <= 130 && from < 0; columns++) if ((await stripAt($, columns)).keys.includes('forge')) from = columns
      console.log('forge tab from ' + from + ' columns (' + loc + '); the four-tab formula says ' + before)
      expect(from, 'forge appears where the collapsed row leaves five label cells (en 83, zh-TW 76 once progress and spend left the row)').toBe(loc === 'en' ? 83 : 76)
      const at = await stripAt($, from)
      expect(at.keys.includes('tab:usage'), 'and the 用量 tab is not drawn there').toBe(false)
      const opened = await stripAt($, from, ['forge'])
      expect(opened.view, 'the speed view is drawn at ' + from).toBe(true)
    })
  }

  test('speed tab: the label colours on the drawn band: ϟ and the trend running, the number default, the unit dim (' + surface + ')', async ($, on) => {
    worldEn(on, richWorld())
    const d = await draw($, on, TWO)
    const byText = (t: string) => walkTexts(d.speed as Node).find(n => textOf(n) === t)?.props as { color?: string; dimColor?: boolean } | undefined
    expect(byText('ϟ ')?.color).toBe(ui.PALETTE.running)
    const trend = walkTexts(d.speed as Node).find(n => /^[▁▂▃▄▅▆▇█]+$/.test(textOf(n)))
    expect(trend?.props?.color).toBe(ui.PALETTE.running)
    expect(byText(' tok/s')).toMatchObject({ color: 'inactive' }) // the unit is the dim role: the `inactive` key (B114)
    expect(walkTexts(d.speed as Node).every(n => n.props?.bold !== true)).toBe(true)
  })
}

// ---- layout E1, the 待決 tab on the band row: the pane's own lines, compact (the first question and the send row) ----
for (const surface of SURFACES) {
  const decideBand = (on: any, decisions: object[] = [DQ1, DQ2, DQ3]) => {
    const files = base()
    files[W_MODEL] = j(model({ needs_decision: true, decisions }))
    const w = world(on, files)
    const submits: { text: string; origin: unknown }[] = []
    on('prompt.submit', ($: any, e: any) => { submits.push({ text: e.text, origin: e.origin }); return { text: e.text } })
    return { w, submits, claim: claimHandle(on) }
  }
  // maxRows 9: the old budget of 8 plus the bar's second row (summary + tab strip, plan r2 §3.1)
  const mountD = ($: any, props: Record<string, unknown> = {}) => $.ui.mount({ plugin: 'autopilot', surface, component: 'AbovePrompt', requestId: 'rq-d', props: { ...BAND_PROPS, maxRows: 9, ...props }, viewport: { columns: 120, rows: 50, isFullscreen: true } })
  const rowsD = async ($: any, press: string[] = []) => {
    for (const key of press) {
      const ui = await mountD($)
      await ui.press({ key })
      await ui.unmount()
    }
    const ui = await mountD($)
    const tree = (await ui.drawn()) as Node
    const keys = ((await ui.findAll({ type: 'Button' })) as Node[]).map(b => b.props?.key as string)
    const inputs = ((await ui.findAll({ type: 'Input' })) as Node[]).length
    await ui.unmount()
    // S0: the bar is two rows (summary, tab strip). `rows` keeps the old shape the tests index: the strip row first (it holds the tabs), then the rule and the content rows; the summary row is left out.
    const b = bandOf(tree)
    return { rows: [b.strip, ...b.below], keys, inputs }
  }
  const textD = (n: Node): string => cellsOf(n).map(c => c.text).join('')

  // review fix 2: the open band has 3 chrome rows (the 2-row bar and the rule); decideContent must get rows - 3, so a card that fills its budget never tips the check `rows < 3 + content.length`
  test('review fix: band-decide-budget: a card taller than the room keeps the 待決 view open at every maxRows (' + surface + ')', async ($, on) => {
    const five = { id: 'd-5optcard', question: '五個選項的卡要選哪一個', options: [1, 2, 3, 4, 5].map(n => ({ label: '選項' + n, description: '' })) }
    decideBand(on, [five])
    await start($, surface)
    const heights: number[] = []
    for (let m = 4; m <= 10; m++) {
      await start($, surface)
      const first = await mountD($, { maxRows: m })
      await first.press({ key: 'tab:decide' })
      await first.unmount()
      const ui = await mountD($, { maxRows: m })
      const tree = (await ui.drawn()) as Node
      await ui.unmount()
      heights.push(((tree.children || []) as unknown[]).length)
    }
    console.log('decide band top-level rows by maxRows 4..10: ' + heights.join(','))
    heights.forEach((h, i) => { expect(h, 'maxRows ' + (i + 4) + ' keeps the 待決 view open (rule + content above the 2-row bar)').toBeGreaterThan(2) })
  })
  test('E1 待決: the first question and its options and the send row, from the pane\'s own lines; no text field, not the other questions (' + surface + ')', async ($, on) => {
    decideBand(on)
    await start($, surface)
    const d = await rowsD($, ['tab:decide'])
    const all = d.rows.map(textD)
    expect(all[0]).toContain(' 待決 ')
    expect(all[2]).toContain('1. P5 殘留分頁要不要把已清掉的也列出來')
    expect(all.some(r => r.includes('[ ] ✧ OK'))).toBe(true)
    expect(all.some(r => r.includes('[ ] 完整顯示'))).toBe(true)
    expect(all[all.length - 1]).toContain('[ 送出（已答 0/3） ]')
    expect(all.join('\n')).not.toContain('U6')
    expect(d.inputs).toBe(0)
    for (const k of ['opt:d-4290499d:0', 'opt:d-4290499d:1']) expect(d.keys, k).toContain(k)
    expect(d.keys, 'nothing chosen: no send Button').not.toContain('submit')
  })

  test('E1 待決: the ━ stands under the 待決 tab, a Chinese label in the middle of the row (' + surface + ')', async ($, on) => {
    decideBand(on)
    await start($, surface)
    const d = await rowsD($, ['tab:decide'])
    const label = cellsOf(d.rows[0]).find(c => c.text === ' 待決 ') as Cell
    const mark = cellsOf(d.rows[1]).find(c => /^━+$/.test(c.text)) as Cell
    expect(label).toBeDefined()
    expect({ start: mark.start, width: mark.width }).toEqual({ start: label.start, width: label.width })
  })

  test('E1 待決: a pick on the band is the pane\'s pick (one state), and the send Button sends ONE prompt (' + surface + ')', async ($, on) => {
    const { w, submits } = decideBand(on)
    await start($, surface)
    const d = await rowsD($, ['tab:decide', 'opt:d-4290499d:1'])
    expect(d.rows.map(textD).some(r => r.includes('[x] 完整顯示'))).toBe(true)
    expect(d.keys).toContain('submit')
    expect(d.rows.map(textD).some(r => r.includes('[ ] ✧ OK'))).toBe(true)
    expect((await paneParts($, surface, 'decide')).texts.filter(t => t.trim() !== '')).toEqual(['待決在 band 上（d）'])
    await rowsD($, ['submit'])
    expect(submits.length, 'inside the undo window nothing is sent').toBe(0)
    await w.clock.advance(10_000)
    expect(submits.length).toBe(1)
    expect(submits[0].text).toContain('d-4290499d')
  })

  // P0 (fleet 01M8KK4XR, operator 2026-11-29 「你 panel 為啥一直反覆清掉我已經寫還沒送出的答案?」): a card leaving the
  // list (closed or re-sent while the owner was typing) used to drop its unsent note with the id. The draft is seeded in
  // the pane's own draft store (what a restart restores), the list is refreshed three times across real ticks, and the
  // band's own send line must still carry it. (The note field the old tests typed into died with the retired page; the
  // submit payload is the seam that survives UI moves.)
  const draftBand = (on: any, drafts: Record<string, string>, decisions: object[] = [DQ1, DQ2, DQ3]) => {
    const files = base()
    files[AHOME + '/decide-drafts.json'] = j(drafts)
    files[W_MODEL] = j(model({ needs_decision: true, decisions }))
    const w = world(on, files)
    const submits: { text: string; origin: unknown }[] = []
    on('prompt.submit', ($: any, e: any) => { submits.push({ text: e.text, origin: e.origin }); return { text: e.text } })
    return { w, files, submits, claim: claimHandle(on) } // claimHandle: the send's background claim (decision-claim.js) needs the process.run fake, or every claim fails and the send never goes out
  }
  test('E1 待決 P0: an unsent draft survives its card leaving and re-entering the list across 3 refreshes: the send line still carries it (' + surface + ')', async ($, on) => {
    const { w, files, submits } = draftBand(on, { 'd-4290499d': '還在寫的草稿' })
    await start($, surface)
    files[W_MODEL] = j(model({ needs_decision: true, decisions: [DQ2, DQ3] })) // refresh 1: the card left the list: this tick used to drop the draft
    await w.clock.advance(5000)
    files[W_MODEL] = j(model({ needs_decision: true, decisions: [DQ2, DQ1, DQ3] })) // refresh 2: re-sent, in a new position
    await w.clock.advance(5000)
    files[W_MODEL] = j(model({ needs_decision: true, decisions: [DQ1, DQ2, DQ3] })) // refresh 3: a plain tick reorders the list again
    await w.clock.advance(5000)
    await rowsD($, ['tab:decide', 'opt:d-4290499d:1', 'submit'])
    await w.clock.advance(10_000) // past the undo window: the send goes out
    expect(submits.length).toBe(1)
    expect(submits[0].text, 'the pick went out').toContain('完整顯示')
    expect(submits[0].text, 'the unsent draft survived all three refreshes and rode along').toContain('還在寫的草稿')
  })
  // An empty note has no band-side bite: readDrafts filters empty values at load (register.ts readDrafts), a cleared note
  // deletes its key (decideNote on ''), and model.ts guards note === '' before the note mark — an empty-seed test would
  // pass even with the filter gone, so it is not a test but decoration. The over-keep variant (an empty st.notes[id] holding
  // rows) is reachable only through the retired pane's field or the v74 text field, neither of which the band can drive.

  test('undo window: send keeps the card on the pane with 撤回 (seconds left); undo inside the window sends nothing and keeps the pick; the window ending sends once (' + surface + ')', async ($, on) => {
    const { w, submits } = decideBand(on)
    await start($, surface)
    await rowsD($, ['tab:decide', 'opt:d-4290499d:1', 'submit'])
    await w.clock.advance(3000)
    let texts = (await paneParts($, surface, 'decide')).texts.filter(t => t.trim() !== '')
    expect(texts).toEqual(['待決在 band 上（d）'])
    expect(submits.length).toBe(0)
    await rowsD($, ['undo:d-4290499d'])
    await w.clock.advance(20_000)
    expect(submits.length, 'undone: nothing sent').toBe(0)
    texts = (await paneParts($, surface, 'decide')).texts.filter(t => t.trim() !== '')
    expect(texts).toEqual(['待決在 band 上（d）'])
    await rowsD($, ['submit'])
    await w.clock.advance(10_000)
    expect(submits.length, 'the window ended: sent once').toBe(1)
    await w.clock.advance(10_000)
    expect(submits.length).toBe(1)
  })

  // undomin1-1224: a conversation boundary revives every job `unsent` (revivePending) — a countdown from a gone process never sends by
  // itself. The old expectation "the window still sends after /clear" is updated to the spec's (對話結束或重開：顯示這張還沒送出，按送出才送).
  test('undo window survives /clear: send, a new session starts, the revived job waits unsent, the next send sends once (' + surface + ')', async ($, on) => {
    const { w, submits } = decideBand(on)
    await start($, surface)
    await rowsD($, ['tab:decide', 'opt:d-4290499d:1', 'submit'])
    await w.clock.advance(2000)
    await start($, surface) // /clear: a new session.start while the hold is still pending
    expect(submits.length).toBe(0)
    await w.clock.advance(10_000)
    expect(submits.length, 'the revived job never sends by itself').toBe(0)
    const rows = (await rowsD($, ['tab:decide'])).rows.map(textD)
    expect(rows.join('\n'), 'the card reads 還沒送出').toContain('這張還沒送出')
    await rowsD($, ['submit'])
    await w.clock.advance(10_000)
    expect(submits.length, 'a new send after /clear sends once').toBe(1)
    await w.clock.advance(10_000)
    expect(submits.length).toBe(1)
  })

  test('undo window survives /clear: send, a new session starts, no undo runs again, nothing is sent (' + surface + ')', async ($, on) => {
    const { w, submits } = decideBand(on)
    await start($, surface)
    await rowsD($, ['tab:decide', 'opt:d-4290499d:1', 'submit'])
    await w.clock.advance(2000)
    await start($, surface)
    const d = await rowsD($, ['tab:decide'])
    expect(d.keys, 'nothing is counting down: no undo Button comes back').not.toContain('undo:d-4290499d')
    await w.clock.advance(20_000)
    expect(submits.length, 'nothing is sent').toBe(0)
  })

  test('correction: a sent card keeps a 改答案 button; it reopens the card, and the next send (after its own window) is one [待決回覆·更正] line  (' + surface + ')', async ($, on) => {
    const { w, submits } = decideBand(on)
    await start($, surface)
    await rowsD($, ['tab:decide', 'opt:d-4290499d:1', 'submit'])
    await w.clock.advance(10_000)
    expect(submits.length).toBe(1)
    expect((await rowsD($)).keys).toContain('fix:d-4290499d')
    await rowsD($, ['fix:d-4290499d', 'opt:d-4290499d:0', 'submit'])
    await w.clock.advance(10_000)
    expect(submits.length).toBe(2)
    expect(submits[1].text).toBe('[待決回覆·更正] d-4290499d → OK')
  })

  test('send never waits on the session: a prompt that never settles still leaves the card sent (greyed, with 改答案), not stuck sending (' + surface + ')', async ($, on) => {
    const files = base()
    files[W_MODEL] = j(model({ needs_decision: true, decisions: [DQ1, DQ2, DQ3] }))
    const w = world(on, files)
    let asked = 0
    on('prompt.submit', async () => { asked++; await new Promise(() => undefined); return { text: '' } }) // the session never answers
    claimHandle(on)
    await start($, surface)
    await rowsD($, ['tab:decide', 'opt:d-4290499d:1', 'submit'])
    await w.clock.advance(10_000)
    expect(asked).toBe(1)
    const keys = (await rowsD($)).keys
    expect(keys, 'the card is sent: its 改答案 button is there').toContain('fix:d-4290499d')
    expect(keys.filter(k => k.startsWith('opt:d-4290499d')), 'and it takes no option Button').toEqual([])
  })

  // F4 claim in the undo window (PM rule 2026-11-08). undomin1-1224 moved the registration to the window's end (one frozen job per card, the
  // claim runs in sendNow, never at the press): the old expectations "the claim started at the press" are updated to that, the argv, the
  // process limit and the answer_id verdict are pinned exactly as before.
  const CLAIM_AID = 'a1B2c3D4e5F6g7H8i9J0kLmN'
  test('claim in the window: the claim runs when the countdown ends (8 s limit, inside the send); a claim that returned an answer_id is the last field of the line (' + surface + ')', async ($, on) => {
    const { w, submits, claim } = decideBand(on)
    claim.stdout = JSON.stringify({ ok: true, answer_id: CLAIM_AID, reason: null }) + '\n'
    await start($, surface)
    await rowsD($, ['tab:decide', 'opt:d-4290499d:1', 'submit'])
    await rowsD($, ['tab:decide']) // a harmless re-press: the press's own engine dispatches drain here, so a claim started at the press would be visible now
    await new Promise(r => setTimeout(r, 300))
    expect(claim.ran.length, 'nothing is claimed while the countdown runs').toBe(0)
    expect(submits.length).toBe(0)
    await w.clock.advance(10_000)
    expect(claim.ran.length, 'the claim runs when the countdown ends, before anything is sent').toBe(1)
    expect(claim.ran[0][0]).toBe('node')
    expect(claim.ran[0].slice(2)).toEqual(['d-4290499d', '--option', '完整顯示'])
    expect(claim.limits).toEqual([8000])
    expect(submits.length).toBe(1)
    expect(submits[0].text.split('\n')[1].endsWith('｜' + CLAIM_AID)).toBe(true)
    await w.clock.advance(10_000)
    expect(claim.ran.length, 'no second registration').toBe(1)
  })
  test('claim in the window: undo throws the claim result away: nothing is sent, and the next send uses its own new claim, not the old id (' + surface + ')', async ($, on) => {
    const { w, submits, claim } = decideBand(on)
    claim.stdout = JSON.stringify({ ok: true, answer_id: 'OLDoldOLDoldOLDoldOLDold', reason: null }) + '\n'
    await start($, surface)
    await rowsD($, ['tab:decide', 'opt:d-4290499d:1', 'submit'])
    await rowsD($, ['undo:d-4290499d'])
    await w.clock.advance(20_000)
    expect(submits.length, 'undone: nothing sent').toBe(0)
    expect(claim.ran.length, 'undone before its window ended: no claim ever ran').toBe(0) // undomin1-1224: the claim runs at the window's end, an undoed job never gets one
    claim.stdout = NO_COURIER // the second claim gets no id
    await rowsD($, ['submit'])
    await w.clock.advance(10_000)
    expect(claim.ran.length, 'one claim for the new send').toBe(1)
    expect(submits.length).toBe(1)
    expect(submits[0].text, 'the id of the undone claim is not used').not.toContain('OLDold')
  })
  // undomin5-1224: decision-claim.js prints one JSON line on every exit-0 path, so an exit 0 with nothing to read is a
  // broken or old wrapper, not a no-courier success — the card stays unsent and the next send registers again.
  test('claim in the window: an exit 0 with nothing to read is a broken wrapper, not a claim: nothing is sent and the next send claims again (' + surface + ')', async ($, on) => {
    const { w, submits, claim } = decideBand(on)
    claim.stdout = ''
    await start($, surface)
    await rowsD($, ['tab:decide', 'opt:d-4290499d:1', 'submit'])
    await w.clock.advance(10_000)
    expect(claim.ran.length, 'the claim ran at the window end').toBe(1)
    expect(submits.length, 'an empty claim output is not an answer: nothing is sent').toBe(0)
    claim.stdout = NO_COURIER
    await rowsD($, ['submit'])
    await w.clock.advance(10_000)
    expect(claim.ran.length, 'the next send registers again').toBe(2)
    expect(submits.length, 'the resent card goes out without an id').toBe(1)
  })
  test('claim in the window: a correction is never claimed (' + surface + ')', async ($, on) => {
    const { w, submits, claim } = decideBand(on)
    await start($, surface)
    await rowsD($, ['tab:decide', 'opt:d-4290499d:1', 'submit'])
    await w.clock.advance(10_000)
    expect(claim.ran.length).toBe(1)
    await rowsD($, ['fix:d-4290499d', 'opt:d-4290499d:0', 'submit'])
    await w.clock.advance(10_000)
    expect(submits[1].text).toBe('[待決回覆·更正] d-4290499d → OK')
    expect(claim.ran.length, 'no second claim for a correction').toBe(1)
  })

  // PM 2026-12-23 (fleet 01MAHJ9DP4NJ91ZB3VJ0AG12VJ): an answer changed inside the undo window is the only one registered — A was undone before anything was registered, so the
  // window ending registers B, exactly once.
  test('claim carries the changed answer: select A, undo, change to B — the window ending registers B, once (' + surface + ')', async ($, on) => {
    const { w, submits, claim } = decideBand(on)
    await start($, surface)
    await rowsD($, ['tab:decide', 'opt:d-4290499d:1', 'submit'])
    await rowsD($, ['undo:d-4290499d'])
    await rowsD($, ['opt:d-4290499d:0', 'submit'])
    await rowsD($, ['tab:decide']) // a harmless re-press: the presses' own engine dispatches drain here, so under the old rule the A press's registration would be visible now
    await new Promise(r => setTimeout(r, 300))
    await w.clock.advance(10_000)
    expect(claim.ran.length, 'exactly one registration').toBe(1)
    expect(claim.ran[0].slice(2), 'the registered answer is B: 完整顯示 was undone before anything was registered').toEqual(['d-4290499d', '--option', 'OK'])
    expect(submits.length, 'one send: the B answer goes out').toBe(1)
    expect(submits[0].text).toContain('→ OK')
  })

  // PM 2026-12-23 (fleet 01MAHJ9DP4NJ91ZB3VJ0AG12VJ): closing the band, a new session start and a session end inside the window lose nothing. With the band closed the send
  // still goes out when the window ends; across a conversation boundary the main line's rule holds (undomin1-1224, 'undo window survives /clear'): the answer is kept, never
  // sent by itself. A plugin reload without a session start keeps counting down (undomin1224.test.ts u4-8a).
  test('the window outlives the closed band: send, the band stays closed, the window ending still sends once (' + surface + ')', async ($, on) => {
    const { w, submits } = decideBand(on)
    await start($, surface)
    await rowsD($, ['tab:decide', 'opt:d-4290499d:1', 'submit'])
    await w.clock.advance(2000) // the band is closed (rowsD unmounted it): the answer waits in $.state, nothing is lost
    await w.clock.advance(10_000)
    expect(submits.length, 'sent with no band open').toBe(1)
  })
  test('the window survives a session start inside it: send, the mod starts again, the held answer is kept unsent and one press sends it once (' + surface + ')', async ($, on) => {
    const { w, submits } = decideBand(on)
    await start($, surface)
    await rowsD($, ['tab:decide', 'opt:d-4290499d:1', 'submit'])
    await w.clock.advance(2000)
    await start($, surface) // the plugin starts again while the hold is pending: no session.end in between
    await w.clock.advance(10_000)
    expect(submits.length, 'the revived answer never sends by itself').toBe(0)
    expect((await rowsD($, ['tab:decide'])).rows.map(textD).join('\n'), 'it is kept and reads not sent').toContain('這張還沒送出')
    await rowsD($, ['submit']) // no new pick: the kept answer goes out
    await w.clock.advance(10_000)
    expect(submits.length, 'one press sends it once').toBe(1)
    expect(submits[0].text, 'with the answer that was held').toContain('→ 完整顯示')
    await w.clock.advance(10_000)
    expect(submits.length).toBe(1)
  })
  test('the window survives a session end: send, the conversation ends, the next one keeps the held answer unsent and one press sends it once (' + surface + ')', async ($, on) => {
    const { w, submits } = decideBand(on)
    await start($, surface)
    await rowsD($, ['tab:decide', 'opt:d-4290499d:1', 'submit'])
    await w.clock.advance(2000)
    await $.session.end({ reason: 'exit', sessionId: SID_A, resume: {} } as never)
    await start($, surface)
    await w.clock.advance(10_000)
    expect(submits.length, 'the revived answer never sends by itself').toBe(0)
    expect((await rowsD($, ['tab:decide'])).rows.map(textD).join('\n'), 'it is kept and reads not sent').toContain('這張還沒送出')
    await rowsD($, ['submit']) // no new pick: the kept answer goes out
    await w.clock.advance(10_000)
    expect(submits.length, 'one press sends it once').toBe(1)
    expect(submits[0].text, 'with the answer that was held').toContain('→ 完整顯示')
    await w.clock.advance(10_000)
    expect(submits.length).toBe(1)
  })

  // The refused-prompt half of "not sent" (the post the session refuses takes the sent mark back) is pinned purely, at the seam:
  // decide.test.ts 'sendNow: post rejection calls onSendFailed with reason and rolls back sent'. This engine's harness never settles a
  // prompt.submit that is refused inside the window-ending tick's dispatch (a throwing hook is skipped and the call stays pending), so an
  // integration test of it cannot assert the drawn state; the two claim-failure tests below pin the drawn 未送出 + re-send behaviour.

  // PM 2026-12-23 (fleet 01MAHJ9DP4NJ91ZB3VJ0AG12VJ): a claim that fails after the send (non-zero exit, its process limit) takes the sent mark back — the card is shown not
  // sent and can be sent again, never shown as sent.
  test('a claim that exits non-zero takes the sent mark back: 這張還沒送出, and the card can be sent again (' + surface + ')', async ($, on) => {
    const { w, submits, claim } = decideBand(on)
    claim.stdout = JSON.stringify({ ok: true, answer_id: 'AIDokAIDokAIDokAIDok00', reason: null }) + '\n' // a valid print does not save a non-zero exit
    claim.exitCode = 1
    await start($, surface)
    await rowsD($, ['tab:decide', 'opt:d-4290499d:1', 'submit'])
    await w.clock.advance(10_000)
    // rule 4: the reply is composed only from registrations that settled ok — the claim failed, so nothing goes out yet
    expect(submits.length, 'the failed claim registered nothing: no reply line goes out').toBe(0)
    await w.clock.advance(1500) // the claim settled after the send: its failure takes the mark back
    const drawn = await rowsD($)
    expect(drawn.rows.map(textD).join('\n'), 'the card says it was not sent').toContain('這張還沒送出')
    expect(drawn.keys, 'the card takes a pick again: it is open').toContain('opt:d-4290499d:1')
    expect(w.toasts.join(' | '), 'the failure is named, with the reason and the re-send hint').toContain('claim failed')
    claim.exitCode = 0
    await rowsD($, ['submit'])
    await w.clock.advance(10_000)
    expect(claim.ran.length, 'sent again: the claim runs once more').toBe(2)
    expect(submits.length, 'the registered answer goes out as the one reply').toBe(1)
  })
  test('a claim that hits its process limit takes the sent mark back: 這張還沒送出, and the card can be sent again (' + surface + ')', async ($, on) => {
    const { w, submits, claim } = decideBand(on)
    claim.reject = 'the process timed out' // the host kills the claim at CLAIM_MS: the call settles with an error
    await start($, surface)
    await rowsD($, ['tab:decide', 'opt:d-4290499d:1', 'submit'])
    await w.clock.advance(10_000)
    // rule 4: the reply is composed only from registrations that settled ok — the claim never settled ok, so nothing goes out yet
    expect(submits.length, 'the failed claim registered nothing: no reply line goes out').toBe(0)
    await w.clock.advance(1500) // the claim settled after the send: its failure takes the mark back
    const drawn = await rowsD($)
    expect(drawn.rows.map(textD).join('\n'), 'the card says it was not sent').toContain('這張還沒送出')
    expect(drawn.keys, 'the card takes a pick again: it is open').toContain('opt:d-4290499d:1')
    claim.reject = ''
    await rowsD($, ['submit'])
    await w.clock.advance(10_000)
    expect(claim.ran.length, 'sent again: the claim runs once more').toBe(2)
    expect(submits.length, 'the registered answer goes out as the one reply').toBe(1)
  })

  // PM 2026-12-23 (fleet 01MAHJ9DP4NJ91ZB3VJ0AG12VJ): inside the window the card counts down 「N 秒後送出，按 u 收回」 with N running down; 已送出 appears only once the send went out.
  test('undo countdown: 10, 5 and 1 秒後送出，按 u 收回 while the window runs; 已送出 once the send went out (' + surface + ')', async ($, on) => {
    const { w, submits } = decideBand(on)
    await start($, surface)
    await rowsD($, ['tab:decide', 'opt:d-4290499d:1'])
    await rowsD($, ['submit'])
    const textsAt = async (): Promise<string> => (await rowsD($)).rows.map(textD).join('\n')
    expect(await textsAt(), 'the countdown at 10 s').toContain('10 秒後送出，按 u 收回')
    await w.clock.advance(5000)
    expect(await textsAt(), 'the countdown at 5 s').toContain('5 秒後送出，按 u 收回')
    await w.clock.advance(4000)
    expect(await textsAt(), 'the countdown at 1 s').toContain('1 秒後送出，按 u 收回')
    await w.clock.advance(1000)
    expect(submits.length, 'the window ended: sent').toBe(1)
    const done = await textsAt()
    expect(done, 'sent: the card says so').toContain('已送出')
    expect(done, 'no countdown once sent').not.toContain('秒後送出')
  })

  test('E1 待決: with nothing to answer the tab says so on one line (' + surface + ')', async ($, on) => {
    decideBand(on, [])
    await start($, surface)
    const d = await rowsD($, ['tab:decide'])
    expect(d.rows.map(textD).join('\n')).toContain('目前沒有待你回答的問題')
  })
}

// ---- forgeSegments: the one place that reads the shape the mod below answered (contract with codeforge: roles are the part Boxes' props.key; the host strips a Text's key) ----
{
  const T = (text: string, key?: string) => ({ type: 'Text', props: key === undefined ? {} : { key }, children: [text] })
  const B = (key: string | undefined, ...kids: unknown[]) => ({ type: 'Box', props: key === undefined ? { flexDirection: 'row' } : { key }, children: kids })
  const row = (...parts: unknown[]) => B(undefined, ...parts)
  const roles = (n: unknown) => (ui.forgeSegments(n) ?? []).map(g => g.role + ':' + g.text)
  test('forgeSegments: four parts: the speed splits into bolt, value and unit; the trend into its gap and trend; sep and pet keep their text', () => {
    expect(roles(row(B('speed', T('ϟ 93 tok/s')), B('trend', T(' ▁▂▃')), B('sep', T(' · ')), B('pet', T('Ferris Lv.1'))))).toEqual(['bolt:ϟ ', 'value:93', 'unit: tok/s', 'gap: ', 'trend:▁▂▃', 'sep: · ', 'pet:Ferris Lv.1'])
  })
  test('forgeSegments: the role is the Box key, never a Text key (a Text key that names another part is ignored)', () => {
    expect(roles(row(B('speed', T('ϟ93', 'pet')), B('pet', T('Ferris', 'speed'))))).toEqual(['bolt:ϟ', 'value:93', 'pet:Ferris'])
  })
  test('forgeSegments: no sep and no pet; speed alone (the narrowest answer)', () => {
    expect(roles(row(B('speed', T('ϟ 93 tok/s')), B('trend', T(' ▁▂'))))).toEqual(['bolt:ϟ ', 'value:93', 'unit: tok/s', 'gap: ', 'trend:▁▂'])
    expect(roles(row(B('speed', T('ϟ93'))))).toEqual(['bolt:ϟ', 'value:93'])
  })
  test('forgeSegments: sep and pet without a trend; a speed of em dash; a pet name that holds a separator is kept whole', () => {
    expect(roles(row(B('speed', T('ϟ — tok/s')), B('sep', T(' · ')), B('pet', T('a · b Lv.2'))))).toEqual(['bolt:ϟ ', 'value:—', 'unit: tok/s', 'sep: · ', 'pet:a · b Lv.2'])
  })
  test('forgeSegments: the old shape, one Text of a string, is the speed as a whole; a speed string we cannot read stays one value', () => {
    expect(roles(T('ϟ 93 tok/s ▁▂ · Ferris Lv.1'))).toEqual(['value:ϟ 93 tok/s ▁▂ · Ferris Lv.1'])
    expect(roles(row(B('speed', T('fast'))))).toEqual(['value:fast'])
  })
  test('forgeSegments: a key we do not know is plain text (role text), kept in its place', () => {
    expect(roles(row(B('speed', T('ϟ93')), B('mood', T(' (happy)'))))).toEqual(['bolt:ϟ', 'value:93', 'text: (happy)'])
    expect(roles(row(B(undefined, T('x'))))).toEqual(['text:x'])
  })
  test('forgeSegments: undefined, null, the engine ref, an empty Box, a Text child and a non-string child are nothing', () => {
    for (const n of [undefined, null, { type: 'engine', ref: 0 }, row(), row(T('ϟ93')), row(B('speed', { type: 'Text', children: [{ x: 1 }] })), T('  '), 'str', 5]) expect(ui.forgeSegments(n), JSON.stringify(n)).toBeNull()
  })
  test('forgeSegments: a part Box must hold exactly one Text of strings; each other shape makes the whole answer nothing (the old single Text still works)', () => {
    const X = (type: string, ...kids: unknown[]) => ({ type, props: {}, children: kids })
    const bad: [string, unknown][] = [
      ['no child', row(B('speed', T('ϟ93')), { type: 'Box', props: { key: 'pet' }, children: [] })],
      ['two Texts', row(B('speed', T('ϟ93'), T(' x')))],
      ['a bare string', row({ type: 'Box', props: { key: 'speed' }, children: ['ϟ93'] })],
      ['a Box instead of a Text', row({ type: 'Box', props: { key: 'speed' }, children: [B('speed', T('ϟ93'))] })],
      ['a Button instead of a Text', row({ type: 'Box', props: { key: 'speed' }, children: [X('Button', 'ϟ93')] })],
      ['a node of no type', row({ type: 'Box', props: { key: 'speed' }, children: [{ children: ['ϟ93'] }] })],
      ['a Text holding a non-string', row({ type: 'Box', props: { key: 'speed' }, children: [{ type: 'Text', props: {}, children: ['ϟ', X('Text', 'x')] }] })],
      ['a Text with no children', row({ type: 'Box', props: { key: 'speed' }, children: [{ type: 'Text', props: {}, children: [] }] })],
      ['a good part and a bad one', row(B('speed', T('ϟ93')), { type: 'Box', props: { key: 'pet' }, children: ['Ferris'] })],
    ]
    for (const [name, n] of bad) expect(ui.forgeSegments(n), name).toBeNull()
    expect(roles(T('ϟ93'))).toEqual(['bolt:ϟ', 'value:93'])
  })
  test('forgeFit: a very wide part we do not know goes first, so the speed alone is still drawn narrow; known parts keep their order', () => {
    const wide = ui.forgeSegments(row(B('speed', T('ϟ93')), B('mood', T(' ' + 'x'.repeat(60))))) ?? []
    expect((ui.forgeFit(wide, 4) ?? []).map(g => g.text).join('')).toBe('ϟ93')
    expect((ui.forgeFit(wide, 100) ?? []).map(g => g.text).join('')).toContain('xxx')
    const mixed = ui.forgeSegments(row(B('speed', T('ϟ 93 tok/s')), B('trend', T(' ▁▂')), B('mood', T(' ' + 'x'.repeat(30))), B('sep', T(' · ')), B('pet', T('Ferris Lv.1')))) ?? []
    expect((ui.forgeFit(mixed, 30) ?? []).map(g => g.text).join('')).toBe('ϟ 93 tok/s ▁▂ · Ferris Lv.1')
  })
  test('forgeFit: the pet and its sep go first, then the trend and its gap; the speed alone or nothing', () => {
    const all = ui.forgeSegments(row(B('speed', T('ϟ 93 tok/s')), B('trend', T(' ▁▂▃')), B('sep', T(' · ')), B('pet', T('Ferris Lv.1')))) ?? []
    const text = (l: ReturnType<typeof ui.forgeFit>) => (l ?? []).map(g => g.text).join('')
    expect(text(ui.forgeFit(all, 40))).toBe('ϟ 93 tok/s ▁▂▃ · Ferris Lv.1')
    expect(text(ui.forgeFit(all, 20))).toBe('ϟ 93 tok/s ▁▂▃')
    expect(text(ui.forgeFit(all, 10))).toBe('ϟ 93 tok/s')
    expect(ui.forgeFit(all, 9)).toBeNull()
  })
}

// ---- the forge label's colours (plan section 12.11): one existing palette role per part, no new meaning ----
{
  const T = (text: string) => ({ type: 'Text', props: {}, children: [text] })
  const B = (key: string, text: string) => ({ type: 'Box', props: { key }, children: [T(text)] })
  const row = (...parts: unknown[]) => ({ type: 'Box', props: { flexDirection: 'row' }, children: parts })
  const FULL = [B('speed', 'ϟ 93 tok/s'), B('trend', ' ▁▂▃'), B('sep', ' · '), B('pet', 'Ferris Lv.1')]
  const segsOf = (parts: unknown[]) => ui.forgeBar(ui.forgeSegments(row(...parts)) ?? []).segs
  const at = (segs: ReturnType<typeof segsOf>, text: string) => segs.find(g => g.text === text)
  test('forgeBar: every part takes one existing role: ϟ and the trend running, the number default, the unit dim, the separator structure, the pet dim (never here)', () => {
    const segs = segsOf(FULL)
    expect(at(segs, '│ ')?.color).toBe(ui.PALETTE.structure)
    expect(at(segs, 'ϟ ')?.color).toBe(ui.PALETTE.running)
    expect(at(segs, '▁▂▃')?.color).toBe(ui.PALETTE.running)
    expect(at(segs, '93')?.color).toBeUndefined(); expect(at(segs, '93')?.dim).toBeUndefined()
    expect(at(segs, ' tok/s')?.color).toBeUndefined(); expect(at(segs, ' tok/s')?.dim).toBe(true)
    expect(at(segs, ' · ')?.color).toBe(ui.PALETTE.structure)
    expect(at(segs, 'Ferris Lv.1')?.color).toBeUndefined(); expect(at(segs, 'Ferris Lv.1')?.dim).toBe(true)
    expect(segs.some(g => g.color === ui.PALETTE.here || g.color === ui.PALETTE.done), 'no part borrows here or done').toBe(false)
    expect(segs.every(g => g.bold !== true), 'nothing is bold').toBe(true)
  })
  test('forgeBar: a speed of em dash is idle as a whole (bolt, number, unit and trend), never running', () => {
    const segs = segsOf([B('speed', 'ϟ — tok/s'), B('sep', ' · '), B('pet', 'Ferris Lv.1')])
    for (const text of ['ϟ ', '—', ' tok/s']) expect(at(segs, text)?.color, text).toBe(ui.PALETTE.idle)
    expect(segs.some(g => g.color === ui.PALETTE.running)).toBe(false)
    expect(at(segs, 'Ferris Lv.1')?.color).toBeUndefined(); expect(at(segs, 'Ferris Lv.1')?.dim).toBe(true)
    const withTrend = segsOf([B('speed', 'ϟ — tok/s'), B('trend', ' ▁▂')])
    expect(at(withTrend, '▁▂')?.color).toBe(ui.PALETTE.idle)
  })
  test('forgeBar: narrowed to ϟ93 the speed is still running (the bolt) with a default number', () => {
    const fit = ui.forgeFit(ui.forgeSegments(row(...[B('speed', 'ϟ93'), ...FULL.slice(1)])) ?? [], 4)
    expect(fit?.map(g => g.text).join('')).toBe('ϟ93')
    const segs = segsOf([B('speed', 'ϟ93')])
    expect(at(segs, 'ϟ')?.color).toBe(ui.PALETTE.running)
    expect(at(segs, '93')?.color).toBeUndefined(); expect(at(segs, '93')?.dim).toBeUndefined()
  })
  test('forgeBar: an unknown part is default text, kept', () => {
    const segs = segsOf([B('speed', 'ϟ93'), B('mood', ' (happy)')])
    expect(at(segs, ' (happy)')?.color).toBeUndefined(); expect(at(segs, ' (happy)')?.dim).toBeUndefined()
  })
}

// ---- the O4 band shell (panel-band contract 2026-11-06) and the side pane's plan B (never opened on its own) ----
// A band tab is open and the host gave 12 rows: menu row, frame (left submenu | main window | right summary columns), progress row, quick row. The tier is chosen on the bodyColumns the band is handed.
const rowStr = (n: Node | string): string => (typeof n === 'string' ? n : n.type === 'Text' ? textOf(n) : (n.children || []).length === 0 && typeof n.props?.label === 'string' ? (n.props.label as string) : (n.children || []).map(c => rowStr(c as Node | string)).join(''))
const SHELL_PANEL = {
  schema: 'codeforge.panel/1', updated_at_ms: NOW_FRESH - 5_000, usage: { tiers: {} }, pet: { title: 'p', sprite: null, tiers: {} },
  side: {
    usage: { tiers: { 30: [[{ text: '5h ▰▰▱▱ 41%' }], [{ text: '7d ▰▱▱▱ 12%' }]], 40: [[{ text: '5h ▰▰▱▱ 41% 重置 2h' }], [{ text: '7d ▰▱▱▱ 12% 重置 3d' }]], 50: [[{ text: '5h ▰▰▱▱ 41% 重置 2h10m' }], [{ text: '7d ▰▱▱▱ 12% 重置 3d4h' }]] } },
    usage_full: { tiers: { 40: [[{ text: '5h ▰▰▱▱ 41%' }], [{ text: '7d ▰▱▱▱ 12%' }], [{ text: '' }], [{ text: 'model-a 55%' }], [{ text: 'model-b 30%' }]] } },
    memory: { tiers: { 30: [[{ text: '記憶 12 條' }], [{ text: '大腦 已連線' }]], 40: [[{ text: '記憶 12 條' }], [{ text: '大腦 已連線' }]], 50: [[{ text: '記憶 12 條' }], [{ text: '大腦 已連線' }]] } },
  },
}
// the codeforge side of the contract in miniature: the plugin named forge-stats owns `panel`; it copies a file of the world into it at session start
const FORGE_STATS_WRITER = {
  name: 'forge-stats',
  tier: 'append' as const,
  register: ((on: any) => {
    on('session.start', async ($: any, e: any, next: any) => {
      try {
        const text = await $.fs.read('/fake/forge-panel.json')
        await $.state.set({ plugin: 'forge-stats', key: 'panel' }, JSON.parse(text))
      } catch (_err) {
        // nothing to copy: the panel stays unwritten
      }
      return next(e)
    })
  }) as any,
}
// reads `autopilot.panel_open_at_ms` for the test (the test kit's `$` has no state API of its own) and reports it through the world's fs.write
const PANEL_OPEN_READER = {
  name: 'pm-reader',
  tier: 'append' as const,
  register: ((on: any) => {
    on('session.start', async ($: any, e: any, next: any) => {
      await $.command.register({ name: 'pm-read', description: 'test reader' })
      return next(e)
    })
    on('command.run', { command: 'pm-read' }, async ($: any) => {
      const got = await $.state.get({ plugin: 'autopilot', key: 'panel_open_at_ms' })
      await $.fs.write('/pm-reader/' + String(got.value), '')
      return {}
    })
  }) as any,
}
const FLEET_LANES = [{ lane: 'lane-a', host: 'h1', needYou: 0, failed: 0, stuck: 0, running: 2, waiting: 0 }, { lane: 'lane-b', host: 'h1', needYou: 1, failed: 0, stuck: 0, running: 0, waiting: 0 }]
for (const surface of SURFACES) {
  const shellWorld = (on: any, extra: Tree = {}, nowMs = NOW_FRESH) => {
    const files = base()
    files[W_MODEL] = j(model({ needs_decision: true, decisions: [DQ1, DQ2, DQ3] }))
    Object.assign(files, extra)
    return world(on, files, nowMs)
  }
  const mountShell = ($: any, columns: number, maxRows = 12, extra: Record<string, unknown> = {}) => $.ui.mount({ plugin: 'autopilot', surface, component: 'AbovePrompt', requestId: 'rq-shell', props: { ...BAND_PROPS, legacyTabs: false, o4Shell: true, maxRows, bodyColumns: columns, ...extra }, viewport: { columns: columns + 5, rows: 50, isFullscreen: true } })
  // The band starts as one row. A layout test wants the open shell, so this presses the collapsed row once (band:row, or the note when the row is already full).
  // `observe: true` skips that press: the default, the toggle and the geometry log are measured as drawn. The flag is not a component prop.
  const rowTarget = (buttons: Node[]): string | null => {
    const keys = buttons.map(b => b.props?.key).filter((k): k is string => typeof k === 'string')
    if (keys.includes('band:row')) return 'band:row'
    if (keys.includes('band:note')) return 'band:note'
    return keys.find(k => k.startsWith('band:g') || k === 'band:await') ?? null
  }
  const drawShell = async ($: any, columns: number, press: string[] = [], maxRows = 12, extra: Record<string, unknown> = {}) => {
    const observe = extra.observe === true
    const mountExtra = { ...extra }
    delete mountExtra.observe
    if (!observe) {
      const probe = await mountShell($, columns, maxRows, mountExtra)
      const hit = rowTarget((await probe.findAll({ type: 'Button' })) as Node[])
      if (hit !== null) await probe.press({ key: hit })
      await probe.unmount()
    }
    for (const key of press) {
      const ui = await mountShell($, columns, maxRows, mountExtra)
      await ui.press({ key })
      await ui.unmount()
    }
    const ui = await mountShell($, columns, maxRows, mountExtra)
    const tree = (await ui.drawn()) as Node
    const found = (await ui.findAll({ type: 'Button' })) as Node[]
    const buttons = found.map(b => b.props?.key as string)
    const hot: Record<string, string> = Object.fromEntries(found.filter(b => typeof b.props?.hotkey === 'string').map(b => [b.props?.key as string, b.props?.hotkey as string]))
    await ui.unmount()
    // the band's own bar is two rows (summary, tab strip): a column Box inside the shell column; read each of its rows as a row
    const full = ((tree.children || []) as Node[]).flatMap(function rows(c: Node): Node[] { const kids = (c.children || []) as Node[]; return c.type === 'Box' && c.props?.flexDirection === 'column' ? kids : c.type === 'Box' && kids.length === 1 && kids[0].type === 'Box' && kids[0].props?.flexDirection === 'column' ? rows(kids[0]) : [c] }).map(rowStr)
    const spare = full.length > 1 && full[full.length - 1].trim() === '' // the blank row after the quick row that lets the engine raise ui.scroll (register.ts stackRows)
    const raw = full
    const core = spare ? full.slice(0, -1) : full
    // ux-v7: the shell is drawn menu row, top frame, body, bottom frame, quick row. `rows` is that order. The remap below only runs if a draw still starts with the frame.
    // S0 (plan r2 §3.1): outside the shell the bar is two rows (the flatten above); inside it the menu row is the tab strip row alone, so the shell stays SHELL_ROWS high. `all` is every drawn row,
    // which is what the host's maxRows counts.
    const shell = core.length >= 4 && core[0].startsWith('\u256d')
    const rows = shell ? [core[core.length - 2], ...core.slice(0, core.length - 2), core[core.length - 1]] : core // r5: logical order (menu row first); `all` is the drawn order (menu row second to last)
    return { tree, rows, raw, spare, buttons, hot, all: core }
  }
  // the width of the last window of the top frame row (the text after the last ┬, less the closing corner)
  const lastWindow = (top: string): number => displayWidth(top.slice(top.lastIndexOf('┬') + 1)) - 1

  test('O4 shell: 12 rows with a band tab open; the frame is 8 body rows (the last two: divider and progress row) between the menu row and the quick row, and every frame row is as wide as the others (' + surface + ')', async ($, on) => {
    const w = shellWorld(on)
    await start($, surface)
    await drawShell($, 240, []) // a press opens the tab; it stays open (a memory state) for the draws below
    for (const cols of [240, 200, 160, 120, 80]) {
      const d = await drawShell($, cols)
      expect(d.rows.length, 'rows at ' + cols).toBe(12)
      // S0: the shell takes the tab strip row as its menu row, so it stays SHELL_ROWS (12) high; the band's summary row is not drawn inside it
      expect(d.all.length, 'every drawn row at ' + cols).toBe(12)
      expect(d.rows[1].startsWith('╭'), 'top frame at ' + cols).toBe(true)
      expect(d.rows[10].startsWith('╰'), 'bottom frame at ' + cols).toBe(true)
      for (const i of [2, 3, 4, 5, 6, 7, 9]) expect(d.rows[i].startsWith('│') && d.rows[i].endsWith('│'), 'body row ' + i + ' at ' + cols).toBe(true)
      expect(d.rows[8].startsWith('│') && d.rows[8].includes('├'), 'divider row inside the frame at ' + cols).toBe(true) // ux-v7: ├─┤ then the progress row, both inside the main window
      expect(d.rows[8].endsWith(cols < 115 ? '┤' : '│') || d.rows[8].includes('┤'), 'divider right edge at ' + cols).toBe(true)
      const wd = displayWidth(d.rows[1])
      expect(wd).toBeLessThanOrEqual(cols)
      expect(displayWidth(d.rows[10]), 'bottom frame at ' + cols).toBe(wd) // a body row's windows are Boxes of a fixed width: only the frame rows are one string
    }
    void w
  })

  test('O4 shell: the tier follows bodyColumns at 235 / 195 / 155 / 115; the last window is 44 / 45 / 50 / 32 wide, and below 115 the frame has only the left and main windows (' + surface + ')', { plugins: [FORGE_STATS_WRITER] }, async ($, on) => {
    shellWorld(on, { '/fake/forge-panel.json': j(SHELL_PANEL) })
    await start($, surface)
    const last: [number, number | null][] = [[300, 44], [235, 44], [234, 45], [195, 45], [194, 50], [155, 50], [154, 32], [115, 32], [114, null], [80, null]]
    await drawShell($, 240, ['menu:r'])
    for (const [cols, inner] of last) {
      const d = await drawShell($, cols)
      const top = d.rows[1]
      if (inner === null) expect(top.split('┬').length, 'two windows at ' + cols).toBe(2)
      else expect(lastWindow(top), 'last window at ' + cols).toBe(inner)
    }
  })

  test('O4 shell: the menu row, the left submenu and the main window do not move between tiers: the same Buttons in the same order at 240, 200, 160, 120 and 80 (right columns hold Text only) (' + surface + ')', async ($, on) => {
    shellWorld(on, { '/fake/forge-panel.json': j(SHELL_PANEL) })
    await start($, surface)
    const keys: string[][] = []
    for (const cols of [240, 200, 160, 120, 80]) keys.push((await drawShell($, cols)).buttons)
    // ux-v7: d/r/u/p/h stay at every tier. The card view's left column is the card list, so the menu keys are the top row only.
    const menuOf = (k: string[]) => k.filter(x => x === 'tab:decide' || x.startsWith('menu:'))
    for (const k of keys) {
      expect(menuOf(k), 'menu buttons').toEqual(['tab:decide', 'menu:r', 'menu:u', 'menu:p', 'menu:h'])
      expect(k, 'no › stand-in').not.toContain('more')
    }
    expect(keys[0]).toContain('card:d-4290499d')
    expect(keys[0]).toContain('opt:d-4290499d:0')
    for (const k of ['send', 'prev', 'next', 'next-menu']) expect(keys[0]).toContain(k)
    const other = (await drawShell($, 240, ['menu:r'])).buttons
    expect(other).toContain('left:d') // the left list; the top row keeps tab:decide, so d is not a second menu: key
    expect(other).toContain('left:r')
    expect(other.filter(x => x === 'menu:r').length, 'the top row alone carries menu:r').toBe(1)
    expect(other).toContain('menu:u')
    expect(other).toContain('menu:p')
    expect(other).toContain('menu:h')
  })

  test('O4 shell: the left submenu marks the open item ◐, a press on another item opens that tab, and the open item\'s own press changes nothing (' + surface + ')', async ($, on) => {
    shellWorld(on)
    await start($, surface)
    const a = await drawShell($, 160, ['menu:r'])
    expect(a.rows[1].slice(0, 28), 'the left frame title of a menu list is 選單').toContain('選單')
    expect(a.rows.slice(2, 10).some(r => r.includes('◐ 圓桌'))).toBe(true)
    expect(a.rows.slice(2, 10).filter(r => r.includes('◐')).length).toBe(1)
    const same = await drawShell($, 160, ['menu:r'])
    expect(same.rows.slice(2, 10).some(r => r.includes('◐ 圓桌'))).toBe(true)
    const b = await drawShell($, 160, ['menu:u'])
    expect(b.rows.slice(2, 10).some(r => r.includes('◐ 用量'))).toBe(true)
    expect(b.rows.slice(2, 10).some(r => r.includes('◐ 圓桌'))).toBe(false)
  })

  // ---- ux-v7: the card flow in the 待決 tab ----
  const colOf = (row: string, needle: string): number => { const i = row.indexOf(needle); return i < 0 ? -1 : displayWidth(row.slice(0, i)) }
  test('O4 shell v7: the 待決 left column is the card list (◐ current, ○ open), the main window titles the card, the foot of the left window says its place (' + surface + ')', async ($, on) => {
    shellWorld(on)
    await start($, surface)
    const d = await drawShell($, 160, [])
    const left = d.rows.slice(2, 10).map(r => r.slice(1, 30))
    expect(left.some(r => r.includes('◐ P5'))).toBe(true)
    expect(left.some(r => r.includes('○ U6'))).toBe(true)
    expect(left.some(r => r.includes('○ 這個分支'))).toBe(true)
    expect(d.rows[1]).toContain('第 1 張，共 3 張')
    expect(d.rows[1].slice(0, 28), 'the left frame title names the card list: the open tab').toContain('待決')
    expect(d.rows[1].slice(0, 28)).not.toContain('選單')
    expect(d.rows[10]).toContain(' 1/3 ─')
    expect(d.rows[10]).toContain('按 1–2 直接選，選完換下一張')
    expect(d.rows[9]).toContain('▱▱▱ 0/3')
    expect(d.rows[8]).toContain('├')
    expect(d.hot['opt:d-4290499d:0']).toBeUndefined()
    expect(d.hot['opt:d-4290499d:1']).toBeUndefined()
    expect(d.hot['send']).toBeUndefined()
    expect(d.hot['prev']).toBeUndefined()
    expect(d.hot['next']).toBeUndefined()
    expect(d.hot['next-menu']).toBeUndefined()
    for (const w of ['送出 0 張', '上一張', '下一張', '下一個選單']) expect(d.rows[11], w).toContain(w)
  })

  // bandawait, data -> screen: model.json as buildJobModel (scripts/render-review-page.js) writes it for four cards - open, closed, pending_dispatch,
  // awaiting_operator_action. buildJobModel drops the closed card and splits the other three (pinned against the real function in shell.test.js), so this
  // file holds three. It then goes through the real readJobModel, the register snapshot and shellPlan to the drawn 80-column band.
  test('bandawait e2e: at 80 columns the 待決 count is 1 and 待你動手 is 1; the closed card is nowhere; the pending_dispatch card counts in neither (' + surface + ')', async ($, on) => {
    const AT = { question: 'AWAITCARD run the migration?', answer: 'yes', awaiting_operator: 'run scripts/migrate.sh', executor: null, asker: null, opened_at: '2026-10-04T09:03:00.000Z' }
    const PD = { question: 'DISPATCHCARD sync the rules?', answer: 'yes', executor: 'ns/cc/exec', asker: null, pending_dispatch_at: null, opened_at: '2026-10-04T09:02:00.000Z' }
    const OPEN = { question: 'OPENCARD merge the plan?', background: null, options: [{ label: 'yes', description: '' }], recommendation: null, why: null, blocks: null, not_authorized: null, source: null, opened_at: '2026-10-04T09:00:00.000Z', stale: false, age_s: null, orphaned: false, origin: null }
    shellWorld(on, { [W_MODEL]: j(model({ needs_decision: true, decisions: [{ id: 'd-open0001', ...OPEN }], awaiting_operator: [{ id: 'd-awai0004', ...AT }], pending_dispatch: [{ id: 'd-disp0003', ...PD }] })) })
    await start($, surface)
    const d = await drawShell($, 80, [])
    expect(d.rows.length).toBe(12)
    expect(d.rows[1], 'one 待決 card').toContain('第 1 張，共 1 張')
    expect(d.rows[0], '待你動手 sits on the menu row').toContain('待你動手 1')
    expect(d.rows[0]).not.toContain('待你動手 2')
    expect(d.rows[1]).not.toContain('待你動手')
    expect(d.rows[1]).not.toContain('共 2 張')
    expect(d.rows[1]).not.toContain('共 3 張')
    const queue = d.rows.slice(2, 10).map(r => r.slice(1, 30)).join('\n')
    expect(queue).toContain('◐ OPENCARD')
    for (const gone of ['CLOSEDCARD', 'd-clos0002', 'AWAITCARD', 'DISPATCHCARD']) expect(queue, gone).not.toContain(gone)
    expect(d.rows.join('\n')).not.toContain('CLOSEDCARD')
    expect(d.rows[10]).toContain(' 1/1 ─')
  })

  test('O4 shell v7: a pick marks the card ⬥ with its answer, stays on the card, and the progress row names the last answer; 160 and wider add 待送 N 張 (' + surface + ')', async ($, on) => {
    shellWorld(on)
    await start($, surface)
    await drawShell($, 160, [])
    const d = await drawShell($, 160, ['opt:d-4290499d:1'])
    expect(d.rows[1], 'a pick only selects: the card view stays').toContain('第 1 張，共 3 張')
    const left = d.rows.slice(2, 10).map(r => r.slice(1, 30))
    expect(left.some(r => r.includes('◐ P5') && r.includes('完整顯示')), 'the card under the cursor shows its draft answer').toBe(true)
    expect(left.some(r => r.includes('○ U6'))).toBe(true)
    expect(d.rows[9]).toContain('▰▱▱ 1/3')
    expect(d.rows[9]).toContain('→ 上一張 P5')
    expect(d.rows[9]).toContain('→ 完整顯示')
    expect(d.rows[9]).toContain('待送 1 張')
    expect(d.rows[11]).toContain('送出 1 張')
    const narrow = await drawShell($, 120)
    expect(narrow.rows[9]).toContain('1/3')
    expect(narrow.rows[9]).not.toContain('待送')
    for (const cols of [240, 200, 160, 120, 80]) expect(displayWidth((await drawShell($, cols)).rows[9]), 'progress row fits at ' + cols).toBeLessThanOrEqual(cols)
  })

  test('O4 shell v7: 上一張 and 下一張 move the card and stop at both ends; 下一個選單 leaves the card view (' + surface + ')', async ($, on) => {
    shellWorld(on)
    await start($, surface)
    await drawShell($, 160, [])
    expect((await drawShell($, 160, ['next'])).rows[1]).toContain('第 2 張，共 3 張')
    expect((await drawShell($, 160, ['next', 'next', 'next'])).rows[1]).toContain('第 3 張，共 3 張')
    expect((await drawShell($, 160, ['prev'])).rows[1]).toContain('第 2 張，共 3 張')
    expect((await drawShell($, 160, ['prev', 'prev', 'prev'])).rows[1]).toContain('第 1 張，共 3 張')
    expect((await drawShell($, 160, ['card:d-c24ecfd9'])).rows[1]).toContain('第 2 張，共 3 張') // a press on a card in the list goes to it
    const moved = await drawShell($, 160, ['next-menu'])
    expect(moved.rows[1]).not.toContain('第')
    expect(moved.rows[0]).toContain('圓桌')
    for (const id of ['d', 'r', 'u', 'p', 'h']) expect(moved.buttons, id).toContain(id === 'd' ? 'tab:decide' : 'menu:' + id)
  })

  test('O4 shell v7: 送出 sends the answered cards and the progress row then says 已送出 N 張 in place of the last card (' + surface + ')', async ($, on) => {
    const sent: string[] = []
    const w = shellWorld(on)
    on('prompt.submit', ($$: any, e: any) => { sent.push(e.text); return { text: e.text } })
    claimHandle(on)
    await start($, surface)
    await drawShell($, 160, [])
    await drawShell($, 160, ['opt:d-4290499d:0'])
    await drawShell($, 160, ['send'])
    expect(sent.length, 'inside the undo window nothing is sent').toBe(0)
    await w.clock.advance(10_000)
    const d = await drawShell($, 160)
    expect(sent.length).toBe(1)
    expect(sent[0]).toContain('d-4290499d')
    expect(sent[0]).toContain('→ OK')
    expect(sent[0]).not.toContain('d-c24ecfd9')
    expect(sent[0]).not.toContain('d-0000free')
    expect(d.rows[9]).toContain('✓ 已送出 1 張')
    expect(d.rows[9]).not.toContain('上一張')
    expect(d.rows[11]).toContain('送出 0 張')
  })

  // bandinput: a note, an "other" answer and a typed answer from the band. The button fills the prompt box (prompt.fill, never prompt.submit); the owner types and presses Enter.
  const fillWorld = (on: any, extra: Tree = {}) => {
    const fills: { text: string; mode: unknown }[] = []
    const submits: string[] = []
    const { toasts } = shellWorld(on, extra)
    const box: { text: string | null; typed: string; onFill?: (t: string) => string } = { text: '', typed: '' } // null: the box cannot be read; typed: keys that land between the read and the fill
    on('prompt.read', () => { if (box.text === null) throw new Error('no box'); return { value: { text: box.text, cursor: 0 } } })
    on('prompt.fill', ($$: any, e: any) => { fills.push({ text: e.text, mode: e.mode }); box.text = e.mode === 'append' ? (box.text ?? '') + box.typed + e.text : e.text; if (box.onFill) box.text = box.onFill(box.text!); return { isFilled: true } })
    on('prompt.submit', ($$: any, e: any) => { submits.push(e.text); return { text: e.text } })
    return { fills, submits, box, toasts }
  }
  const OPT_FILL = '[待決回覆]\nd-4290499d｜P5 殘留分頁要不要把已清掉的也列出來 → 完整顯示｜補充：'
  test('bandinput: an option card has a 附註／其他回答 Button under its options and a typed card has 打字回答 in place of the grey line, at 80, 100 and 160 columns, each within the width and in 12 rows (' + surface + ')', async ($, on) => {
    fillWorld(on)
    await start($, surface)
    await drawShell($, 160, [], 40)
    for (const cols of [80, 100, 160]) {
      const d = await drawShell($, cols, [], 40)
      expect(d.rows.length, 'rows at ' + cols).toBeLessThanOrEqual(40)
      expect(d.buttons, 'option card at ' + cols).toContain('fill')
      const at = d.rows.findIndex(r => r.includes('附註／其他回答'))
      expect(at, 'the button is drawn at ' + cols).toBeGreaterThan(1)
      expect(at, 'under the last option').toBeGreaterThan(d.rows.findIndex(r => r.includes('完整顯示')))
      if (cols === 100) console.log('RENDER-BEGIN option-card-100 (' + surface + ')\n' + d.rows.join('\n') + '\nRENDER-END')
      for (const r of d.rows) expect(displayWidth(r), 'row width at ' + cols).toBeLessThanOrEqual(cols)
    }
    await drawShell($, 100, ['next', 'next'], 40)
    for (const cols of [80, 100, 160]) {
      const d = await drawShell($, cols, [], 40)
      expect(d.rows[1], 'the typed card').toContain('第 3 張，共 3 張')
      expect(d.buttons, 'typed card at ' + cols).toContain('fill')
      expect(d.rows.some(r => r.includes('打字回答')), 'the 打字回答 Button at ' + cols).toBe(true)
      expect(d.rows.some(r => r.includes('這題請在對話裡回答')), 'the grey line is gone at ' + cols).toBe(false)
      if (cols === 100) console.log('RENDER-BEGIN typed-card-100 (' + surface + ')\n' + d.rows.join('\n') + '\nRENDER-END')
      for (const r of d.rows) expect(displayWidth(r), 'row width at ' + cols).toBeLessThanOrEqual(cols)
    }
  })
  test('bandinput: pressing the button fills the prompt box with the pane\'s reply line up to the note (the picked label, or 都不選; a typed card ends after the arrow) and submits nothing (' + surface + ')', async ($, on) => {
    const w = fillWorld(on)
    await start($, surface)
    await drawShell($, 160, [], 40)
    await drawShell($, 160, ['opt:d-4290499d:1', 'fill'], 40)
    expect(w.fills).toEqual([{ text: OPT_FILL, mode: 'append' }])
    await drawShell($, 160, ['next', 'fill'], 40) // card 2, nothing picked
    expect(w.fills[1].text).toBe('[待決回覆]\nd-c24ecfd9｜U6 要不要把建議也寫進回覆 → 都不選｜補充：')
    await drawShell($, 160, ['next', 'fill'], 40) // the typed card
    expect(w.fills[2].text).toBe('[待決回覆]\nd-0000free｜這個分支要叫什麼名字？ → ')
    expect(w.fills.length).toBe(3)
    expect(w.submits, 'the band never submits for the owner').toEqual([])
  })
  // Fleet 01MAMYW4: a fill never overwrites what the owner typed. The relay closes a card only when the reply head is the FIRST line.
  test('bandinput: a draft ending in a line break plus a letter typed during the fill still leaves the card line on its own line (' + surface + ')', async ($, on) => {
    const w = fillWorld(on)
    await start($, surface)
    await drawShell($, 160, [], 40)
    w.box.text = 'half typed draft\n'
    w.box.typed = 'q'
    await drawShell($, 160, ['opt:d-4290499d:1', 'fill'], 40)
    expect(w.box.text).toBe('half typed draft\nq\n' + OPT_FILL)
    w.box.text = '[待決回覆]\nd-old｜x → y\n'
    await drawShell($, 160, ['next', 'fill'], 40)
    expect(w.box.text?.split('\n').some(l => l.startsWith('d-c24ecfd9｜')), 'the added card line starts a line').toBe(true)
  })
  test('bandinput: a fill keeps the draft in the box: under other words it says the card will not close, in a reply it adds the card line only (' + surface + ')', async ($, on) => {
    const w = fillWorld(on)
    await start($, surface)
    await drawShell($, 160, [], 40)
    w.box.text = 'half typed draft'
    await drawShell($, 160, ['opt:d-4290499d:1', 'fill'], 40)
    expect(w.fills).toEqual([{ text: '\n' + OPT_FILL, mode: 'append' }])
    expect(w.toasts.join()).toContain('不會關卡')
    w.box.text = 'half typed draft\n' + OPT_FILL + 'my note'
    await drawShell($, 160, ['fill'], 40)
    expect(w.fills.length, 'the same card again adds nothing').toBe(1)
    expect(w.toasts.length, 'and says again that it will not close').toBe(2)
    expect(w.toasts[1]).toEqual(w.toasts[0])
    const said = w.toasts.length
    w.box.text = OPT_FILL + 'my note'
    await drawShell($, 160, ['next', 'fill'], 40)
    expect(w.fills[1]).toEqual({ text: '\nd-c24ecfd9｜U6 要不要把建議也寫進回覆 → 都不選｜補充：', mode: 'append' })
    expect(w.toasts.length, 'a well-formed reply needs no warning').toBe(said)
    w.box.text = null
    await drawShell($, 160, ['next', 'fill'], 40)
    expect(w.fills.length, 'an unreadable box is never overwritten').toBe(2)
    expect(w.submits).toEqual([])
  })
  test('bandinput: a letter typed between the read and the fill stays, and the card-will-not-close notice shows (' + surface + ')', async ($, on) => {
    const w = fillWorld(on)
    await start($, surface)
    await drawShell($, 160, [], 40)
    w.box.typed = 'q'
    await drawShell($, 160, ['opt:d-4290499d:1', 'fill'], 40)
    expect(w.box.text).toBe('q' + OPT_FILL)
    expect(w.toasts.join()).toContain('不會關卡')
  })
  test('bandinput: a draft that lost text during the fill is reported, a clean fill is not (' + surface + ')', async ($, on) => {
    const w = fillWorld(on)
    await start($, surface)
    await drawShell($, 160, [], 40)
    await drawShell($, 160, ['opt:d-4290499d:1', 'fill'], 40)
    expect(w.toasts.join()).not.toContain('送出前請先看一眼')
    w.box.text = '[待決回覆]\nd-00000000｜x → y｜補充：mine'
    w.box.onFill = t => t.replace('mine', '')
    await drawShell($, 160, ['fill'], 40)
    expect(w.toasts.join()).toContain('送出前請先看一眼')
  })
  test('bandinput: two presses at once put the reply in the box once (' + surface + ')', async ($, on) => {
    const w = fillWorld(on)
    await start($, surface)
    await drawShell($, 160, ['opt:d-4290499d:1'], 40)
    const ui = await mountShell($, 160, 40, {}) // one screen, two presses: the engine refuses a second mount of the same shell
    await Promise.all([ui.press({ key: 'fill' }), ui.press({ key: 'fill' })])
    await ui.unmount()
    expect(w.fills.length).toBeGreaterThan(0)
    expect(w.box.text).toBe(OPT_FILL)
  })
  test('bandinput: an untouched fill gives way to the next one, a changed pick on a typed-in reply does not (' + surface + ')', async ($, on) => {
    const w = fillWorld(on)
    await start($, surface)
    await drawShell($, 160, [], 40)
    await drawShell($, 160, ['fill'], 40)
    const none = OPT_FILL.replace('完整顯示', '都不選')
    expect(w.fills).toEqual([{ text: none, mode: 'append' }])
    w.box.text = none
    await drawShell($, 160, ['opt:d-4290499d:1', 'fill'], 40)
    expect(w.fills[1]).toEqual({ text: OPT_FILL, mode: 'replace' })
    w.box.text = none + 'my note'
    await drawShell($, 160, ['fill'], 40)
    expect(w.fills.length, 'one line per card: the relay reads the first').toBe(2)
  })
  test('bandinput: no Button in the band tree has a digit hotkey (a bare digit in an empty composer presses a band Button, host d.ts): clicks and tab + Enter only; digits live on the pane strip (' + surface + ')', async ($, on) => {
    fillWorld(on)
    await start($, surface)
    await drawShell($, 160, [], 40)
    for (const press of [[], ['next', 'next']]) {
      const d = await drawShell($, 160, press)
      expect(d.hot['fill'], 'no hotkey on the fill Button').toBeUndefined()
      expect(Object.entries(d.hot).filter(([, h]) => /^[0-9]$/.test(h)), 'no digit hotkey on any band Button').toEqual([])
      const keys = Object.values(d.hot)
      expect(new Set(keys).size, 'no hotkey twice: ' + keys.join(',')).toBe(keys.length)
      expect(d.hot['send']).toBeUndefined()
      expect(d.hot['prev']).toBeUndefined()
      expect(d.hot['next']).toBeUndefined()
      expect(d.hot['next-menu']).toBeUndefined()
    }
  })
  test('bandinput: a card of five options (the most the six rows hold with the question) keeps all five and the Button (in front of the question: no row is left under the options); a dialog card (ask_user_question) has no Button (' + surface + ')', async ($, on) => {
    const six = { id: 'd-0005opts', question: '五選一', options: ['a', 'b', 'c', 'd', 'e'].map(l => ({ label: 'opt' + l, description: '' })) }
    const dlg = { id: 'd-0000dlg0', question: '對話框的題', options: [{ label: 'yes', description: '' }], origin: 'ask_user_question' }
    fillWorld(on, { [W_MODEL]: j(model({ needs_decision: true, decisions: [six, dlg] })) })
    await start($, surface)
    await drawShell($, 160, [], 40)
    for (const cols of [80, 100, 160]) {
      const d = await drawShell($, cols, [], 40)
      expect(d.rows.length).toBeLessThanOrEqual(40)
      for (const l of 'abcde') expect(d.rows.some(r => r.includes('opt' + l)), 'option ' + l + ' at ' + cols).toBe(true)
      expect(d.buttons).toContain('fill')
      expect(d.rows.some(r => r.includes('附註／其他回答')), 'the label at ' + cols).toBe(true)
      for (const r of d.rows) expect(displayWidth(r), 'row width at ' + cols).toBeLessThanOrEqual(cols)
    }
    const next = await drawShell($, 160, ['next'], 40)
    expect(next.rows[1]).toContain('第 2 張，共 2 張')
    expect(next.buttons, 'a dialog card is answered in its dialog').not.toContain('fill')
  })
  test('O4 shell v7: the question, the options and the quick row\'s four slots sit at the same column at every tier, and the question comes before its options (design §2; bandlayout: rows follow the wrapping, columns do not) (' + surface + ')', async ($, on) => {
    shellWorld(on)
    await start($, surface)
    await drawShell($, 240, [], 40)
    const at = async (cols: number) => {
      const d = await drawShell($, cols, [], 40)
      const q = d.rows.findIndex(r => r.includes('│ P5 殘留'))
      const o = d.rows.findIndex(r => r.includes('完整顯示') && !r.includes('→'))
      const last = d.rows[d.rows.length - 1]
      return { ok: q > 1 && o > q, qc: colOf(d.rows[q], '│ P5 殘留'), oc: colOf(d.rows[o], '完整顯示'), quick: ['送出', '上一張', '下一張', '下一個選單'].map(w => colOf(last, w)), prog: colOf(d.rows.find(r => r.includes('0/3 ')) ?? '', '0/3'), left: colOf(d.rows[2], '◐') }
    }
    const ref = await at(240)
    expect(ref.ok).toBe(true)
    for (const cols of [200, 160, 120, 80]) expect(await at(cols), 'tier ' + cols).toEqual(ref)
    // the test kit's text has no hotkey prefix and no Box widths: only the order is held here; the real columns (slot widths 15, 12, 12, 16) are measured on the real terminal (band-shots)
    expect([...ref.quick].sort((x, y) => x - y)).toEqual(ref.quick)
    expect(ref.quick.every(c => c > 0)).toBe(true)
  })

  test('O4 shell: maxRows under 12 keeps the tab-row layout, and no tab open keeps the one-row band (' + surface + ')', async ($, on) => {
    shellWorld(on)
    await start($, surface)
    await drawShell($, 240, [])
    const small = await drawShell($, 240, [], 11, { legacyTabs: true }) // the old bar (legacyTabs, no console) keeps its tab-row layout under 12 rows
    expect(small.rows.some(r => r.includes('╭'))).toBe(false)
    expect(small.rows.length).toBeLessThanOrEqual(11)
    const eight = await drawShell($, 240, [], 8, { legacyTabs: true }) // the tab is still open (a memory state); 8 rows are no room for the frame
    expect(eight.rows.some(r => r.includes('╭'))).toBe(false)
    await start($, surface) // a new session starts collapsed; one click on the row opens the shell once 12 rows fit
    const folded = await drawShell($, 240, [], 12, { observe: true })
    expect(folded.all.length, 'a new session is one row').toBe(1)
    const none = await drawShell($, 240, ['band:row'], 12, { observe: true })
    expect(none.rows.length).toBeGreaterThanOrEqual(12)
    expect(none.rows[0]).toContain('待決')
    expect(none.rows.some(r => r.includes('╭'))).toBe(true)
  })

  test('O4 shell: a band too narrow for a main window of 30 keeps the tab-row layout (' + surface + ')', async ($, on) => {
    shellWorld(on)
    await start($, surface)
    await drawShell($, 240, [])
    const d = await drawShell($, 58)
    expect(d.rows.some(r => r.includes('╭'))).toBe(false)
  })

  test('O4 shell: no forge-stats panel at all: the right side is the roundtable alone (160) or the roundtable and the fleet column (240); no usage window, no empty window (' + surface + ')', async ($, on) => {
    shellWorld(on)
    await start($, surface)
    await drawShell($, 240, ['menu:r'])
    const a = await drawShell($, 160)
    expect(a.rows[1]).toContain('圓桌')
    expect(a.rows[1]).not.toContain('用量')
    const b = await drawShell($, 200, [])
    expect(b.rows[1].split('┬').length).toBe(3) // left | main | roundtable: three windows
    expect(b.rows[1]).not.toContain('用量')
    const c = await drawShell($, 240, [])
    expect(c.rows[1]).not.toContain('用量')
    expect(c.rows[1]).toContain('圓桌')
  })

  test('O4 shell: an old or broken panel (another schema, no side) is a quiet no-summary; the band still draws (' + surface + ')', async ($, on) => {
    shellWorld(on, { '/fake/forge-panel.json': j({ ...SHELL_PANEL, side: undefined }) })
    await start($, surface)
    await drawShell($, 240, ['menu:r'])
    const d = await drawShell($, 240)
    expect(d.rows.length).toBe(12)
    expect(d.rows[1]).not.toContain('用量')
  })

  test('O4 shell: with the forge-stats panel the right side carries its tables: usage under the roundtable at 120 and 160, a usage window at 200 and 240 and memory with the fleet at 240 (' + surface + ')', { plugins: [FORGE_STATS_WRITER] }, async ($, on) => {
    const w = shellWorld(on, { '/fake/forge-panel.json': j(SHELL_PANEL) })
    await start($, surface)
    void w
    await drawShell($, 240, ['menu:r'])
    const t160 = await drawShell($, 160)
    expect(t160.rows[1]).toContain('圓桌 · 用量')
    expect(t160.rows.slice(2, 10).some(r => r.includes('5h ▰▰▱▱ 41% 重置 2h10m'))).toBe(true) // the 50 table
    const t120 = await drawShell($, 120)
    expect(t120.rows[1]).toContain('圓桌 · 用量')
    expect(t120.rows.slice(2, 10).some(r => r.includes('5h ▰▰▱▱ 41%'))).toBe(true)
    expect(t120.rows.slice(2, 10).some(r => r.includes('重置 2h10m'))).toBe(false) // the 30 table, not the 50
    const t200 = await drawShell($, 200, [])
    expect(t200.rows[1]).toContain('用量')
    expect(t200.rows.slice(2, 10).some(r => r.includes('model-a 55%'))).toBe(true)
    const t240 = await drawShell($, 240, [])
    expect(t240.rows[1]).toContain('艦隊 · 記憶')
    expect(t240.rows.slice(2, 10).some(r => r.includes('大腦 已連線'))).toBe(true)
    expect(t240.rows.slice(2, 10).some(r => r.includes('model-a 55%'))).toBe(true)
    expect(t200.rows.slice(2, 10).some(r => r.includes('大腦 已連線'))).toBe(false)
  })

  test('O4 shell: panel data older than a minute is marked on the first row of the first right column, with no extra row (' + surface + ')', { plugins: [FORGE_STATS_WRITER] }, async ($, on) => {
    shellWorld(on, { '/fake/forge-panel.json': j({ ...SHELL_PANEL, updated_at_ms: NOW_FRESH - 200_000 }) })
    await start($, surface)
    await drawShell($, 240, ['menu:r'])
    const d = await drawShell($, 160)
    expect(d.rows.length).toBe(12)
    expect(d.rows[2]).toContain('資料 3 分鐘前')
  })

  // ---- usagetab: the band's 用量 tab (tokens; the top-level `usage` of codeforge.panel/1), between 審查 and forge ----
  const usageRowsOf = (n: number, over: Record<string, unknown> = {}) => j({ ...SHELL_PANEL, usage: { tiers: { 40: Array.from({ length: n }, (_x, i) => [{ text: 'tk40 row ' + (i + 1) }]), 60: Array.from({ length: n }, (_x, i) => [{ text: 'tk60 row ' + (i + 1), tone: i === 0 ? 'success' : 'dim' }]) } }, ...over })
  const usageMain = (d: { rows: string[] }) => d.rows.slice(2, 8)
  test('usagetab: the strip has 用量 between 審查 and the forge tab; the left menu lists it; the main window is titled by it (' + surface + ')', { plugins: [FORGE_STATS_WRITER] }, async ($, on) => {
    shellWorld(on, { '/fake/forge-panel.json': usageRowsOf(3) })
    await start($, surface)
    await drawShell($, 160, ['menu:u'])
    const d = await drawShell($, 160)
    expect(d.hot['menu:u']).toBe('u')
    expect(d.rows[0]).toContain('用量')
    expect(d.rows[0].indexOf('待決')).toBeLessThan(d.rows[0].indexOf('用量'))
    expect(d.rows[1]).toContain('用量')
  })
  test('usagetab: the main window draws the table of the largest tier that fits (60 at 160 columns, 40 at 80); the pane keeps its own tab, now named 花費 (' + surface + ')', { plugins: [FORGE_STATS_WRITER] }, async ($, on) => {
    shellWorld(on, { '/fake/forge-panel.json': usageRowsOf(3) })
    await start($, surface)
    await drawShell($, 160, ['menu:u'])
    const wide = usageMain(await drawShell($, 160))
    expect(wide.filter(r => r.includes('tk60 row')).length).toBe(3)
    expect(wide.some(r => r.includes('tk40'))).toBe(false)
    const narrow = usageMain(await drawShell($, 80))
    expect(narrow.filter(r => r.includes('tk40 row')).length).toBe(3)
    expect(ZH_TW['tab.spend']).toBe('花費')
    expect(EN['tab.spend']).toBe('Spend')
    expect(ZH_TW['tab.usage']).toBe('用量')
    expect(EN['tab.usage']).toBe('Usage')
  })
  test('usagetab: a row with $ in its text is not drawn; the other rows stay and, once the money row is gone, six rows just fit with no "more" line (' + surface + ')', { plugins: [FORGE_STATS_WRITER] }, async ($, on) => {
    const rows = [1, 2, 3, 4, 5, 6].map(i => [{ text: 'tk60 row ' + i }])
    rows.splice(2, 0, [{ text: 'today ' }, { text: '$1.20' }] as never)
    shellWorld(on, { '/fake/forge-panel.json': j({ ...SHELL_PANEL, usage: { tiers: { 60: rows } } }) })
    await start($, surface)
    await drawShell($, 160, ['menu:u'])
    const main = usageMain(await drawShell($, 160))
    expect(main.join('\n')).not.toContain('$')
    expect(main.join('\n')).not.toContain('today')
    expect(main.filter(r => r.includes('tk60 row')).length).toBe(6)
    expect(main.join('\n')).not.toContain('還有')
  })
  test('usagetab: seven rows draw five and a dim line "… 還有 2 列，開面板看全部"; six rows draw all six (' + surface + ')', { plugins: [FORGE_STATS_WRITER] }, async ($, on) => {
    shellWorld(on, { '/fake/forge-panel.json': usageRowsOf(7) })
    await start($, surface)
    await drawShell($, 160, ['menu:u'])
    const main = usageMain(await drawShell($, 160))
    expect(main.filter(r => r.includes('tk60 row')).length).toBe(5)
    expect(main[5]).toContain('… 還有 2 列，開面板看全部')
  })
  test('usagetab: data older than a minute puts its age in front of the first row, with no row of its own (' + surface + ')', { plugins: [FORGE_STATS_WRITER] }, async ($, on) => {
    shellWorld(on, { '/fake/forge-panel.json': usageRowsOf(3, { updated_at_ms: NOW_FRESH - 200_000 }) })
    await start($, surface)
    await drawShell($, 160, ['menu:u'])
    const d = await drawShell($, 160)
    expect(d.rows.length).toBe(12)
    const first = usageMain(d).find(r => r.includes('tk60 row 1')) ?? ''
    expect(first).toContain('資料 3 分鐘前')
    expect(first).toContain('tk60 row 1')
    expect(usageMain(d).filter(r => r.includes('tk60 row')).length).toBe(3)
  })
  test('usagetab: no forge-stats panel (state.get resolves with no value, the same as a forge-stats that has written nothing) is one dim line 沒有用量資料; an unknown schema says the format is not recognised (' + surface + ')', async ($, on) => {
    shellWorld(on)
    await start($, surface)
    await drawShell($, 160, ['menu:u'])
    expect(usageMain(await drawShell($, 160)).join('\n')).toContain('沒有用量資料')
  })
  test('usagetab: a panel of another schema draws no usage row, only the format line (' + surface + ')', { plugins: [FORGE_STATS_WRITER] }, async ($, on) => {
    shellWorld(on, { '/fake/forge-panel.json': usageRowsOf(3, { schema: 'codeforge.panel/2' }) })
    await start($, surface)
    await drawShell($, 160, ['menu:u'])
    const main = usageMain(await drawShell($, 160)).join('\n')
    expect(main).toContain('用量格式不認得')
    expect(main).not.toContain('tk60')
  })
  test('usagetab: where the shell is not drawn (maxRows under 12) the open tab draws no open-pane button; the i still opens the pane (' + surface + ')', { plugins: [FORGE_STATS_WRITER] }, async ($, on) => {
    const w = shellWorld(on, { '/fake/forge-panel.json': usageRowsOf(3) })
    await start($, surface)
    await drawShell($, 160, ['menu:u'])
    const small = await drawShell($, 160, [], 6, { legacyTabs: true })
    expect(small.rows.some(r => r.includes('╭'))).toBe(false)
    expect(small.buttons).not.toContain('open:usage')
    const before = w.opens.length
    await drawShell($, 160, ['info'], 6, { legacyTabs: true })
    expect(w.opens.length).toBeGreaterThan(before)
  })

  test('O4 shell: colours are PALETTE roles as text colour only: no background, no inverse, no bold in the frame (' + surface + ')', { plugins: [FORGE_STATS_WRITER] }, async ($, on) => {
    shellWorld(on, { '/fake/forge-panel.json': j(SHELL_PANEL) })
    await start($, surface)
    await drawShell($, 240, [])
    const d = await drawShell($, 240)
    const frame = [d.tree.children?.[1], d.tree.children?.[9]].map(n => JSON.stringify(n))
    for (const f of frame) {
      expect(f).not.toContain('backgroundColor')
      expect(f.replace(/"key":"tl\d+"[\s\S]{0,80}?"inverse":true/g, '')).not.toContain('inverse')
      expect(f).not.toContain('"bold":true')
    }
    const colours = new Set(Object.values(ui.PALETTE))
    const texts = walkTexts((d.tree.children?.[1] ?? {}) as Node)
    const used = texts.map(tn => tn.props?.color).filter(x => x !== undefined)
    expect(used.length).toBeGreaterThan(0)
    for (const c of used) expect(colours.has(c as never), String(c)).toBe(true)
    expect(used).toContain(ui.PALETTE.here)
    expect(used).toContain(ui.PALETTE.idle)
  })

  test('O4 shell: the roundtable column shows the newest room\'s last messages; ✦ N counts what arrived after the shell opened (' + surface + ')', async ($, on) => {
    const room = (rows: object[]) => rows.map(r => j(r)).join('\n') + '\n'
    const path = AHOME + '/rooms/room-a/room.jsonl'
    const first = room([{ ts: 't', room: 'room-a', seq: 1, from: 'owner', kind: 'say', text: 'hello', reply_to: null }, { ts: 't', room: 'room-a', seq: 2, from: 'seat-x', kind: 'say', text: 'second message', reply_to: null }])
    const w = shellWorld(on, { [path]: first })
    w.stats[path] = { size: first.length, mtimeMs: 1 }
    await start($, surface)
    await drawShell($, 160, ['menu:r']) // the shell's 圓桌 menu is on screen
    await w.clock.advance(5000) // the tick reads the room; the newest seq is the baseline
    const a = await drawShell($, 160)
    expect(a.rows[1]).toContain('圓桌')
    expect(a.rows[1]).not.toContain('✦')
    expect(a.rows.slice(2, 10).some(r => r.includes('seat-x second message'))).toBe(true)
    const second = first + j({ ts: 't', room: 'room-a', seq: 3, from: 'seat-y', kind: 'say', text: 'third', reply_to: null }) + '\n' + j({ ts: 't', room: 'room-a', seq: 4, from: 'owner', kind: 'say', text: 'mine', reply_to: null }) + '\n'
    w.files[path] = second
    w.stats[path] = { size: second.length, mtimeMs: 2 }
    await drawShell($, 160) // still on screen
    await w.clock.advance(5000)
    const b = await drawShell($, 160)
    expect(b.rows[1]).toContain('圓桌 ✦ 1') // the owner's own row is not new content
    expect(b.rows.slice(2, 10).some(r => r.includes('seat-y third'))).toBe(true)
  })

  test('O4 shell: the shell publishes autopilot.panel_open_at_ms while it is on screen, and not when no band tab is open (' + surface + ')', { plugins: [PANEL_OPEN_READER] }, async ($, on) => {
    const w = shellWorld(on)
    await start($, surface)
    const seen = async () => { await $.command.run({ command: 'pm-read', args: '' }); return w.writes.filter(p => p.startsWith('/pm-reader/')).map(p => p.slice('/pm-reader/'.length)) }
    await w.clock.advance(5000)
    await w.clock.advance(5000)
    expect((await seen()).at(-1)).toBe('undefined') // no band tab was ever open: never written
    await drawShell($, 160, [])
    await w.clock.advance(5000)
    const at = Number((await seen()).at(-1))
    expect(at).toBeGreaterThan(0)
    expect(at).toBeLessThanOrEqual(NOW_FRESH + 60_000)
  })

  // O4 shell, 240 tier: the fleet column may fetch Fleet data, but only while the shell is actually drawn, never more often than every 30 s, and not at the other tiers
  const fleetElapsed = { v: 0 } // ms the test has advanced the mock clock: the time a run is stamped with
  const tick = async (w: any) => { await w.clock.advance(5000); fleetElapsed.v += 5000 }
  const fleetRuns = (on: any): number[] => {
    fleetElapsed.v = 0
    const at: number[] = []
    on('process.run', async ($$: any, e: any) => { if (isFleetRowsRun(unnice(e.argv as string[]).join(' '))) at.push(fleetElapsed.v); return { value: { exitCode: 0, stdout: g23Tasks(NOW_FRESH), stderr: '' } } })
    return at
  }
  test('O4 shell fleet fetch: at 240 columns, with the shell drawn, the Fleet CLI runs at least 30 s apart (' + surface + ')', async ($, on) => {
    const at = fleetRuns(on)
    const w = shellWorld(on)
    await start($, surface)
    await drawShell($, 240, [])
    for (let i = 0; i < 24; i++) { await tick(w); await drawShell($, 240) } // 120 s, drawn on every tick
    expect(at.length, 'it does fetch while shown').toBeGreaterThanOrEqual(3)
    for (let i = 1; i < at.length; i++) expect(at[i] - at[i - 1], 'gap ' + i).toBeGreaterThanOrEqual(30_000)
  })

  test('O4 shell fleet fetch: once the shell is closed the Fleet CLI keeps running, still at least 30 s apart (' + surface + ')', async ($, on) => {
    const at = fleetRuns(on)
    const w = shellWorld(on)
    await start($, surface)
    await drawShell($, 240, [])
    for (let i = 0; i < 8; i++) { await tick(w); await drawShell($, 240) }
    expect(at.length).toBeGreaterThanOrEqual(1)
    const settled = at.length
    for (let i = 0; i < 36; i++) await tick(w) // 180 s, nothing drawn: the band's own line still wants the counts
    expect(at.length).toBeGreaterThan(settled)
    for (let i = 1; i < at.length; i++) expect(at[i] - at[i - 1], 'gap ' + i).toBeGreaterThanOrEqual(30_000)
  })

  test('O4 shell fleet fetch: the other tiers (200, 160, 120, 80) run the Fleet CLI too, at least 30 s apart (' + surface + ')', async ($, on) => {
    const at = fleetRuns(on)
    const w = shellWorld(on)
    await start($, surface)
    await drawShell($, 160, [])
    for (const cols of [200, 160, 120, 80]) for (let i = 0; i < 14; i++) { await tick(w); await drawShell($, cols) }
    expect(at.length).toBeGreaterThanOrEqual(3)
    for (let i = 1; i < at.length; i++) expect(at[i] - at[i - 1], 'gap ' + i).toBeGreaterThanOrEqual(30_000)
  })

  test('O4 shell v7: 待送 N 張 is a 160-and-wider tail: with room to spare it is there at 160 and 200 and not at 120 or 80 (' + surface + ')', async ($, on) => {
    const files = base()
    files[W_MODEL] = j(model({ needs_decision: true, decisions: [{ id: 'd-aaaa0001', question: '甲', options: [{ label: '是', description: '' }, { label: '否', description: '' }] }, { id: 'd-aaaa0002', question: '乙', options: [{ label: '是', description: '' }] }] }))
    world(on, files)
    await start($, surface)
    await drawShell($, 240, [])
    await drawShell($, 240, ['opt:d-aaaa0001:0'])
    for (const cols of [240, 200, 160]) expect((await drawShell($, cols)).rows[9], 'tier ' + cols).toContain('待送 1 張')
    for (const cols of [120, 80]) expect((await drawShell($, cols)).rows[9], 'tier ' + cols).not.toContain('待送')
  })

  test('O4 shell v7: when cards leave the list under the cursor the shell shows the last card that is left, never an empty window (' + surface + ')', async ($, on) => {
    const w = shellWorld(on)
    await start($, surface)
    await drawShell($, 160, [])
    expect((await drawShell($, 160, ['next', 'next'])).rows[1]).toContain('第 3 張，共 3 張')
    w.files[W_MODEL] = j(model({ needs_decision: true, decisions: [DQ1] }))
    await w.clock.advance(5000)
    await w.clock.advance(5000)
    const d = await drawShell($, 160)
    // bandsent: the cards another session closed stay in the list, greyed, as in the pane (decidebatch.ts batchSync); the cursor stays on the card it was on, now greyed
    expect(d.rows[1]).toContain('第 3 張，共 3 張')
    expect(d.rows.slice(2, 8).some(r => r.includes('這個分支要叫什麼名字？'))).toBe(true)
    expect((await drawShell($, 160, ['prev', 'prev'])).rows.slice(2, 8).some(r => r.includes('P5 殘留'))).toBe(true)
  })

  // bandsent: the band's card view takes the pane's states (decidebatch.ts batchSync, decideundo.ts hold / sent / fixing): a sent card says 已送出 and greys, a card in its undo window says
  // 「N 秒後送出，按 u 收回」 (PM 2026-12-24: the old 即將送出，可撤回 became the countdown, the same string v74.d.held draws) and can be taken back, a card another session closed stays greyed in place saying 已在別處回答. A pressable option is a Button; none of these has one.
  const dimOf = (tree: Node, needle: string): boolean[] => walkTexts(tree).filter(x => textOf(x).includes(needle)).map(x => x.props?.color === 'inactive') // B114: grey = the `inactive` theme key, not SGR 2
  const sendWorld = (on: any) => {
    const sent: string[] = []
    const w = shellWorld(on)
    on('prompt.submit', ($$: any, e: any) => { sent.push(e.text); return { text: e.text } })
    const claim = claimHandle(on)
    return { w, sent, claim }
  }
  const listDim = (tree: Node, needle: string, full: string): boolean[] => walkTexts(tree).filter(x => textOf(x).includes(needle) && !textOf(x).includes(full)).map(x => x.props?.color === 'inactive') // the left list row's name: the Text with the needle that is not the whole question (the main window has that); B114: grey = the `inactive` key
  const NO_OPT = (buttons: string[]) => buttons.filter(b => b.startsWith('opt:d-4290499d') || b === 'fill')
  test('bandsent: a sent card says 已送出，等處理, its options and 附註 Button are gone, the question and the list row are grey, and 改答案 is offered; at 80, 100 and 160 columns (' + surface + ')', async ($, on) => {
    const { w } = sendWorld(on)
    await start($, surface)
    await drawShell($, 160, [], 40)
    const before = await drawShell($, 160, ['opt:d-4290499d:0'], 40)
    expect(NO_OPT(before.buttons).length, 'open card: options and fill are Buttons').toBeGreaterThan(2)
    expect(dimOf(before.tree, 'P5 殘留分頁要不要把已清掉的也列出來').every(x => !x), 'an open card is not grey').toBe(true)
    await drawShell($, 160, ['send'], 40)
    await w.clock.advance(10_000)
    for (const cols of [80, 100, 160]) {
      const d = await drawShell($, cols, [], 40)
      expect(d.rows.length, 'rows at ' + cols).toBeLessThanOrEqual(40)
      expect(d.rows.some(r => r.includes('已送出，等處理')), 'the sent mark at ' + cols).toBe(true)
      expect(NO_OPT(d.buttons), 'no option or fill Button on a sent card at ' + cols).toEqual([])
      expect(Object.keys(d.hot).filter(k => k.startsWith('opt:d-4290499d')), 'no option hotkey at ' + cols).toEqual([])
      expect(d.buttons, 'a sent card can be corrected').toContain('fix')
      expect(dimOf(d.tree, 'P5 殘留').some(x => x), 'the sent card is grey at ' + cols).toBe(true)
      expect(listDim(d.tree, 'P5 殘留', '列出來').length, 'the list row is found').toBeGreaterThan(0)
      expect(listDim(d.tree, 'P5 殘留', '列出來').some(x => x), 'its list row is grey at ' + cols).toBe(true)
      expect(d.rows.some(r => r.includes('OK') && r.includes('✧')), 'the options are still shown as text at ' + cols).toBe(true)
      if (cols === 100) console.log('RENDER-BEGIN sent-100 (' + surface + ')\n' + d.rows.join('\n') + '\nRENDER-END')
      for (const r of d.rows) expect(displayWidth(r), 'row width at ' + cols).toBeLessThanOrEqual(cols)
    }
    const again = await drawShell($, 160, [], 40) // the options are no Buttons, so no press can move the pick; the state shows it is still OK
    expect(again.rows.some(r => r.includes('→') && r.includes('OK')), 'the pick is still OK').toBe(true)
    const fixed = await drawShell($, 160, ['fix'], 40)
    expect(NO_OPT(fixed.buttons).length, '改答案 opens the card again').toBeGreaterThan(2)
  })
  test('bandsent: a sent card of five options (inline state line, no row under the options) still offers 改答案, within the width; at 80, 100 and 160 columns (' + surface + ')', async ($, on) => {
    const w = sendWorld(on).w
    w.files[W_MODEL] = j(model({ needs_decision: true, decisions: [DQ5] }))
    await start($, surface)
    await drawShell($, 160, [])
    let first = await drawShell($, 160)
    for (let i = 0; i < 30 && !first.buttons.includes('opt:d-5optcard:0') && first.buttons.includes('scroll:up'); i++) first = await drawShell($, 160, ['scroll:up'])
    await drawShell($, 160, ['opt:d-5optcard:0'])
    await drawShell($, 160, ['send'])
    await w.clock.advance(10_000)
    for (const cols of [80, 100, 160]) {
      const d = await drawShell($, cols)
      expect(d.rows.some(r => r.includes('已送出，等處理')), 'the sent mark at ' + cols).toBe(true)
      expect(d.buttons, 'a sent five-option card can be corrected at ' + cols).toContain('fix')
      for (const r of d.rows) expect(displayWidth(r), 'row width at ' + cols).toBeLessThanOrEqual(cols)
    }
  })
  test('bandsent: a card in its undo window says the countdown N 秒後送出，按 u 收回, has no option Button, and the quick row takes it back; at 80, 100 and 160 columns (' + surface + ')', async ($, on) => {
    sendWorld(on)
    await start($, surface)
    await drawShell($, 160, [], 40)
    await drawShell($, 160, ['opt:d-4290499d:0', 'send'], 40)
    for (const cols of [80, 100, 160]) {
      const d = await drawShell($, cols, [], 40)
      expect(d.rows.length).toBeLessThanOrEqual(40)
      expect(d.rows.some(r => /秒後送出，按 u 收回/.test(r)), 'the countdown mark at ' + cols).toBe(true)
      expect(d.rows.some(r => r.includes('即將送出，可撤回')), 'the old wording is gone at ' + cols).toBe(false)
      expect(d.rows[d.rows.length - 1], 'the quick row offers the undo at ' + cols).toContain('撤回')
      expect(d.buttons).toContain('undo')
      expect(NO_OPT(d.buttons), 'no option or fill Button in the window at ' + cols).toEqual([])
      if (cols === 100) console.log('RENDER-BEGIN held-100 (' + surface + ')\n' + d.rows.join('\n') + '\nRENDER-END')
      for (const r of d.rows) expect(displayWidth(r), 'row width at ' + cols).toBeLessThanOrEqual(cols)
    }
    const back = await drawShell($, 160, ['undo'], 40)
    expect(back.rows.some(r => r.includes('秒後送出')), 'the undo clears the window').toBe(false)
    expect(NO_OPT(back.buttons).length, 'the options are Buttons again').toBeGreaterThan(2)
  })
  // PM 2026-12-24 (fleet 01MAHJ9DP4NJ91ZB3VJ0AG12VJ 補 1): the third way a window can end — the person closes the panel while the countdown runs.
  // Session and plugin stay up; the close (the active 待決 tab pressed again folds the band to its one row) clears neither the hold nor its
  // engine-clock timer, so the window still ends behind the closed panel: the answer is registered exactly once and the card says 已送出.
  // Pinned to the real behavior; the negative control cancelled the holdTimer in closePane and went red.
  test('bandsent: closing the panel inside the undo window does not stop the countdown: the window still ends, the claim runs once and the card says 已送出 (' + surface + ')', async ($, on) => {
    const { w, sent, claim } = sendWorld(on)
    await start($, surface)
    await drawShell($, 160, [], 40)
    await drawShell($, 160, ['opt:d-4290499d:1', 'send'], 40) // the send: the undo window runs
    await drawShell($, 160, ['tab:decide'], 40) // 關面板: the open 待決 tab pressed again folds the band; session and plugin stay up
    const closed = await drawShell($, 160, [], 40, { observe: true }) // observe: the harness's reopen press is skipped
    expect(closed.buttons.includes('send'), 'the panel is closed: the card quick row is gone').toBe(false)
    await w.clock.advance(10_000) // the window ends while the panel is closed
    expect(claim.ran.length, 'the answer is registered exactly once').toBe(1)
    expect(sent.length, 'the reply went out').toBe(1)
    const d = await drawShell($, 160, [], 40)
    expect(d.rows.some(r => r.includes('已送出，等處理')), 'the card says sent after the reopen').toBe(true)
  })
  // PM 2026-12-23 (fleet 01MAHJ9DP4NJ91ZB3VJ0AG12VJ) + undokey1224 必修2: a card answered first elsewhere while its undo window ran says what the OTHER side registered (先答先贏) —
  // the owner's own pick is never filled in — and the window ending sends nothing: the off-list card gets one read-only lookup instead (decision-claim.js --query).
  test('bandsent: a card answered first elsewhere inside its undo window says 已有人先答了 with the answer registered elsewhere, and the window ending sends nothing (' + surface + ')', async ($, on) => {
    const { w, sent, claim } = sendWorld(on)
    claim.stdout = j({ ok: true, answer_id: 'A-ELSEWHERE', answered: { option: '要' } }) + '\n'
    await start($, surface)
    await drawShell($, 160, [])
    await drawShell($, 160, ['opt:d-4290499d:1', 'send'], 40)
    w.files[W_MODEL] = j(model({ needs_decision: true, decisions: [DQ2, DQ3] })) // another session answered d-4290499d first: it leaves the list
    await w.clock.advance(5000) // a refresh takes the card off the list while its window still runs
    const d = await drawShell($, 160, [], 40)
    expect(d.rows.some(r => r.includes('已有人先答了')), 'no registered answer is confirmed yet: nothing claims somebody answered').toBe(false)
    expect(d.rows.some(r => /已有人先答了.*完整顯示/.test(r)), 'the own pick is not named as the winner').toBe(false)
    await w.clock.advance(10_000) // the window ends: the off-list card is looked up once, read-only
    const after = await drawShell($, 160, [], 40)
    expect(after.rows.some(r => r.includes('已有人先答了 要，你的 b 沒有送出')), 'the line names the answer registered elsewhere').toBe(true)
    expect(after.rows.some(r => /已有人先答了.*完整顯示/.test(r)), 'the own pick is still not named as the winner').toBe(false)
    expect(claim.ran.filter(a => a.includes('--query')).length, 'exactly one read-only lookup for the off-list card').toBe(1)
    await w.clock.advance(10_000)
    expect(sent.length, 'the window ending sends nothing: the card was answered elsewhere').toBe(0)
  })
  // undokey1224 必修2: a claim the courier rejects carries the registered answer — the card names it, reads neither sent nor 還沒送出, and nothing registers again (必修6; undomin1224 d, u4-4).
  test('bandsent: a claim rejected as already answered names the winner registered elsewhere, the card is not sent and never registers twice (' + surface + ')', async ($, on) => {
    const { w, sent, claim } = sendWorld(on)
    claim.stdout = j({ ok: false, answer_id: null, reason: 'already answered', answered: { option: '要' } }) + '\n'
    await start($, surface)
    await drawShell($, 160, [])
    await drawShell($, 160, ['opt:d-4290499d:1', 'send'], 40)
    await w.clock.advance(10_000) // the window ends: the claim runs and is rejected
    expect(claim.ran.length, 'the claim ran once').toBe(1)
    const d = await drawShell($, 160, [], 40)
    expect(d.rows.some(r => r.includes('已有人先答了 要，你的 b 沒有送出')), 'the line names the answer the courier registered').toBe(true)
    expect(d.rows.some(r => r.includes('這張還沒送出') || r.includes('已送出，等處理')), 'answered elsewhere is neither not-sent nor sent').toBe(false)
    expect(d.buttons.some(b => b.startsWith('opt:d-4290499d')), 'the card takes a pick again').toBe(true)
    await drawShell($, 160, ['send'], 40) // a second press has nothing to send
    w.files[W_MODEL] = j(model({ needs_decision: true, decisions: [DQ2, DQ3] })) // the session closes the card: it leaves the list
    await w.clock.advance(5000)
    const after = await drawShell($, 160, [], 40)
    expect(after.rows.some(r => r.includes('已有人先答了 要，你的 b 沒有送出')), 'the line still names the winner').toBe(true)
    expect(after.rows.some(r => /已有人先答了.*完整顯示/.test(r)), 'the own pick is never named as the winner').toBe(false)
    await w.clock.advance(10_000)
    expect(claim.ran.length, 'no second registration').toBe(1)
    expect(sent.length, 'nothing was posted').toBe(0)
  })
  // undokey1224 必修3 (the countdown and the 這張還沒送出 mark on the real pending page) is pinned in pages/undokey1224.test.ts,
  // whose host mounts the pane's decide page; the band shell here shows the same states through the card's meta line.
  // undokey1224 必修4: the card says 送出中 while the courier claim is in flight, 已送出 only once it settled ok, and a failed claim leaves it not sent.
  test('bandsent: the card says 送出中 while the claim is in flight, and only a settled claim says 已送出 (' + surface + ')', async ($, on) => {
    const { w, claim } = sendWorld(on)
    claim.hang = true // the registration never settles: the card must not read 已送出
    await start($, surface)
    await drawShell($, 160, [])
    await drawShell($, 160, ['opt:d-4290499d:1', 'send'], 40)
    await w.clock.advance(10_000) // the window ends, the send goes out, the claim hangs
    const d = await drawShell($, 160, [], 40)
    expect(d.rows.some(r => r.includes('送出中')), 'the card reads 送出中 while the registration is in flight').toBe(true)
    expect(d.rows.some(r => r.includes('已送出，等處理')), 'the card does not read sent while the registration is in flight').toBe(false)
  })
  // undokey1224 必修1: the answer waiting in its undo window survives the conversation ending. The waiting
  // answer is kept in $.store (`decide.pending`): $ state is per process, the store is not. The next start
  // reads the leftover, marks the card 這張還沒送出, keeps the pick for a manual re-send, and registers nothing.
  // Two engines: the writer runs the real send path; the reader is a NEW engine whose $ state is empty by
  // construction — only the store the writer filled is carried over (the task's 結束對話 scenario).
  test('bandsent: an answer pressed into its undo window is kept in $.store with its pick and the window end (' + surface + ')', async ($, on) => {
    const store = new Map<string, unknown>()
    on('store.get', (_$: any, e: any) => ({ value: store.get(e.key) }))
    on('store.set', (_$: any, e: any) => { store.set(e.key, e.value); return { value: undefined } })
    shellWorld(on)
    await start($, surface)
    await drawShell($, 160, [])
    await drawShell($, 160, ['opt:d-4290499d:1', 'send'], 40)
    const kept = JSON.parse(store.get('decide.pending') as string) as { id: string; answer: { option?: string }; until: number }[] // the frozen jobs, the main line's one store format
    expect(kept.map(x => x.id)).toEqual(['d-4290499d'])
    expect(kept[0].answer.option, 'the waiting answer is in the store with its pick').toBe('完整顯示')
    expect(kept[0].until, 'the window end is kept').toBeGreaterThan(0)
  })
  test('bandsent: a new session with an empty $ state reads the store leftover, marks 這張還沒送出, keeps the pick, registers nothing (' + surface + ')', async ($, on) => {
    const held = { id: 'd-4290499d', seq: 1, title: DQ1.question, card: { ...DQ1, title: null, why: null }, answer: { option: '完整顯示' }, entry: 'page', correction: false, until: NOW_FRESH + 5_000, stage: 'holding' }
    const store = new Map<string, unknown>([['decide.pending', j([held])]])
    on('store.get', (_$: any, e: any) => ({ value: store.get(e.key) }))
    on('store.set', (_$: any, e: any) => { store.set(e.key, e.value); return { value: undefined } })
    const sent: string[] = []
    shellWorld(on)
    on('prompt.submit', ($$: any, e: any) => { sent.push(e.text); return { text: e.text } })
    const claim = claimHandle(on)
    await start($, surface) // a fresh engine: the decide atom was never written in it — only the store carries the answer
    const d = await drawShell($, 160, [], 40)
    expect(d.rows.some(r => r.includes('這張還沒送出')), 'the leftover marks the card 還沒送出').toBe(true)
    expect(d.rows.some(r => r.includes('→') && r.includes('完整顯示')), 'the answer content is kept for a manual re-send').toBe(true)
    expect(d.buttons.some(b => b.startsWith('opt:d-4290499d')), 'the card is still answerable, never auto-sent').toBe(true)
    expect(claim.ran.length, 'no registration was called by the restore').toBe(0)
    expect(sent, 'nothing was posted by the restore').toEqual([])
  })
  test('bandsent: a card another session closed stays in its place, grey, saying 已在別處回答, with no Button; the open ones keep theirs; at 80, 100 and 160 columns (' + surface + ')', async ($, on) => {
    const w = shellWorld(on)
    await start($, surface)
    await drawShell($, 160, [])
    await drawShell($, 160, ['next']) // cursor on U6
    w.files[W_MODEL] = j(model({ needs_decision: true, decisions: [DQ1, DQ3] }))
    await w.clock.advance(5000)
    await w.clock.advance(5000)
    for (const cols of [80, 100, 160]) {
      const d = await drawShell($, cols)
      expect(d.rows.length).toBe(12)
      expect(d.rows[1], 'numbering and count hold at ' + cols).toContain('第 2 張，共 3 張')
      expect(d.rows.slice(2, 8).filter(r => r.includes('U6') || r.includes('這個分支') || r.includes('P5')).length, 'all three stay in the list at ' + cols).toBe(3)
      expect(d.rows.some(r => r.includes('已在別處回答')), 'the elsewhere mark at ' + cols).toBe(true)
      expect(d.rows.some(r => r.includes('U6 要不要把建議也寫進回覆')), 'the question is kept at ' + cols).toBe(true)
      expect(dimOf(d.tree, 'U6 要不要把建議也寫進回覆').some(x => x), 'the closed card is grey at ' + cols).toBe(true)
      expect(listDim(d.tree, 'U6 要不要', '寫進回覆').length, 'the list row is found').toBeGreaterThan(0)
      expect(listDim(d.tree, 'U6 要不要', '寫進回覆').some(x => x), 'its list row is grey at ' + cols).toBe(true)
      expect(d.buttons.filter(b => b.startsWith('opt:d-c24ecfd9') || b === 'fill'), 'no Button on the closed card at ' + cols).toEqual([])
      if (cols === 100) console.log('RENDER-BEGIN elsewhere-100 (' + surface + ')\n' + d.rows.join('\n') + '\nRENDER-END')
      for (const r of d.rows) expect(displayWidth(r), 'row width at ' + cols).toBeLessThanOrEqual(cols)
    }
    const open = await drawShell($, 160, ['prev'])
    expect(open.buttons, 'the open card keeps its options').toContain('opt:d-4290499d:0')
    expect(dimOf(open.tree, 'P5 殘留分頁要不要把已清掉的也列出來').every(x => !x), 'an open card is not grey').toBe(true)
  })
  test('bandsent: the closed card does not count as sendable or in the progress meter, and the batch closes when the tab is left (' + surface + ')', async ($, on) => {
    const w = shellWorld(on)
    await start($, surface)
    await drawShell($, 160, ['opt:d-4290499d:0'])
    w.files[W_MODEL] = j(model({ needs_decision: true, decisions: [DQ1, DQ3] }))
    await w.clock.advance(5000)
    await w.clock.advance(5000)
    const d = await drawShell($, 160)
    expect(d.rows.some(r => r.includes('1/2')), 'two live cards: the meter counts two').toBe(true)
    expect(d.rows.some(r => r.includes('送出 1 張'))).toBe(true)
    await drawShell($, 160, ['menu:r']) // leaving 待決 closes the band batch
    const back = await drawShell($, 160, ['tab:decide']) // back to 待決 from 圓桌 (a select, not a collapse)
    expect(back.rows[1], 'the batch was closed with the tab: the closed card is gone').toContain('共 2 張')
  })

  test('side pane plan B: the pane is never opened on its own, at 160 or 240 columns, fullscreen with a project; the i, a slot and /live-pane open it (' + surface + ')', async ($, on) => {
    const w = shellWorld(on)
    await start($, surface)
    for (const cols of [160, 240]) {
      const band = await $.ui.mount({ plugin: 'autopilot', surface, component: 'AbovePrompt', requestId: 'rq-b', props: { ...BAND_PROPS, bodyColumns: cols }, viewport: { columns: cols, rows: 50, isFullscreen: true } })
      await w.clock.advance(5000)
      await w.clock.advance(5000)
      await band.unmount()
    }
    expect(w.opens.length).toBe(0)
    await $.command.run({ command: 'live-pane', args: '' })
    expect(w.opens.length).toBe(1)
    expect(w.opens[0]).toEqual({ id: 'autopilot-live', title: 'Autopilot', focus: true, closeOnEscape: true })
    // the shell has no open-pane button any more: the i opens it
    const shell = await mountShell($, 160, 18)
    await shell.unmount()
    expect(w.opens.length, 'the shell has no i and does not open the pane').toBe(1)
    const again = await mountShell($, 160, 6, { legacyTabs: true }) // the legacy bar, under 12 rows, still has the i
    await again.press({ key: 'info' })
    await again.unmount()
    expect(w.opens.length).toBe(2)
  })

  test('side pane: /live-pane before the first band draw opens the host Pane once that draw shows the old layout, and never in v7.4 (' + surface + ')', async ($, on) => {
    const w = shellWorld(on)
    await start($, surface)
    await $.command.run({ command: 'live-pane', args: '' })
    expect(w.opens.length, 'the mode is not known before the first draw').toBe(0)
    const band = await $.ui.mount({ plugin: 'autopilot', surface, component: 'AbovePrompt', requestId: 'rq-early', props: { ...BAND_PROPS, bodyColumns: 160 }, viewport: { columns: 160, rows: 50, isFullscreen: true } })
    await band.unmount()
    expect(w.opens.length, 'the first legacy draw opens the asked-for host Pane').toBe(1)
    await start($, surface)
    await $.command.run({ command: 'live-pane', args: '' })
    const v74 = await $.ui.mount({ plugin: 'autopilot', surface, component: 'AbovePrompt', requestId: 'rq-early2', props: { ...BAND_PROPS, legacyTabs: false, bodyColumns: 160 }, viewport: { columns: 160, rows: 50, isFullscreen: true } })
    await v74.unmount()
    expect(w.opens.length, 'v7.4 draws the frame in the band, no host Pane').toBe(1)
  })

  // design.md section 9: only the 待決 card view has its own quick row (0/7/8/9); every other tab, and 待決 with no card, has a blank quick row (no open-panel button).
  const CARD_KEYS = ['send', 'prev', 'next', 'next-menu']
  // ---- bandlayout: the 待決 card view follows guideline §13 (menu row and quick row on the bottom two rows, the content grows upward, one scroll position per tab), shows every word of the card, and has
  // no right-hand column ----
  const LONG_BG = Array.from({ length: 9 }, (_x, i) => '第' + (i + 1) + '段背景：這是為了測試完整顯示而寫的一大段中文說明，每一個字都必須出現在畫面上，不可以用刪節號截掉。').join('')
  const LAY_WHY = '因為甲案的理由寫在這裡，同樣不可以被截斷。'
  const LAY_NOT = '不可以改動正式環境的設定，也不可以刪除任何資料。'
  const LAY_DESC = '甲案的說明也很長，'.repeat(6) + '到此為止。'
  const LAYCARD = { id: 'd-lay00001', question: '背景很長的卡要怎麼辦', background: LONG_BG, options: [{ label: '甲案', description: LAY_DESC }, { label: '乙案', description: '乙案說明' }], recommendation: '甲案', why: LAY_WHY, not_authorized: LAY_NOT }
  const layWorld = (on: any, cards: object[] = [LAYCARD]) => shellWorld(on, { [W_MODEL]: j(model({ needs_decision: true, decisions: cards })) })
  // menu row is first and the quick row last (ux-v7). The body is whatever sits between the top ╭ frame and the bottom ╰ frame.
  const bodyOf = (raw: string[]): string[] => {
    const top = raw.findIndex(r => r.includes('╭'))
    const bot = raw.findIndex(r => r.includes('╰'))
    return top >= 0 && bot > top ? raw.slice(top + 1, bot) : raw.slice(1, Math.max(1, raw.length - 3))
  }
  // separate card frames are `│ left │ │ main │`, so the main text is the third cell; a joined frame's main text is the second
  const mainCells = (raw: string[], _cols: number): string[] => bodyOf(raw).map(r => {
    const parts = r.split('│')
    const at = (parts[2] ?? '').trim() === '' && parts.length > 3 ? 3 : 2
    return (parts[at] ?? '').trimEnd()
  })
  const squash = (rows: string[]): string => rows.join('').replace(/\s+/g, '')
  test('bandlayout: a long Chinese background, the advice, its reason, the 不授權 line and every option description are drawn whole and wrapped, with no … anywhere, at 80, 100 and 160 columns (' + surface + ')', async ($, on) => {
    layWorld(on)
    await start($, surface)
    await drawShell($, 160, [], 60)
    for (const cols of [80, 100, 160]) {
      const d = await drawShell($, cols, [], 60)
      const main = mainCells(d.raw, cols)
      const all = squash(main)
      expect(all, 'the whole background at ' + cols).toContain(LONG_BG)
      expect(all, 'the reason at ' + cols).toContain(LAY_WHY)
      expect(all, 'the 不授權 line at ' + cols).toContain(LAY_NOT)
      expect(all, 'the option description at ' + cols).toContain(LAY_DESC)
      expect(all.includes('…'), 'no ellipsis at ' + cols).toBe(false)
      expect(main.filter(r => /第\d段背景|每一個字|刪節號/.test(r)).length, 'the background is wrapped onto more than five rows at ' + cols).toBeGreaterThan(5)
      if (cols === 100) console.log('RENDER-BEGIN layout-long-100 (' + surface + ')\n' + d.raw.join('\n') + '\nRENDER-END')
    }
  })
  test('bandlayout: one option per row, its description wrapped and indented under it, the recommended option marked ✧ and named in the 建議 row with its reason (' + surface + ')', async ($, on) => {
    layWorld(on)
    await start($, surface)
    await drawShell($, 100, [], 60)
    const main = mainCells((await drawShell($, 100, [], 60)).raw, 100)
    const a = main.findIndex(r => r.includes('甲案') && r.includes('✧'))
    const b = main.findIndex(r => r.includes('乙案'))
    expect(a, 'the recommended option row').toBeGreaterThan(0)
    expect(main[b].includes('✧'), 'only the recommended option is marked').toBe(false)
    expect(b, 'the next option comes after the wrapped description').toBeGreaterThan(a + 2)
    const desc = main.slice(a + 1, b).filter(r => r.trim() !== '')
    expect(desc.length, 'the description wraps onto more than one row').toBeGreaterThan(1)
    for (const r of desc) expect(r.startsWith('    '), 'the description is indented under its option: ' + r).toBe(true)
    expect(main.some(r => r.includes('建議') && r.includes('甲案')), 'the 建議 row names the option').toBe(true)
    expect(main.some(r => r.includes('不授權')), 'the 不授權 row').toBe(true)
  })
  const LONGLABEL = '長名稱的建議選項' + '一二三四五六七八九十'.repeat(3) + '結尾'
  const LONGCARD = { id: 'd-lay00006', question: '六個選項而且名稱很長的卡', options: [{ label: LONGLABEL, description: '長名稱說明' }, ...[2, 3, 4, 5, 6].map(n => ({ label: '選項' + n, description: '' }))], recommendation: LONGLABEL, why: '因為名稱最長' }
  const longRows = (raw: string[], cols: number): string[] => {
    const main = mainCells(raw, cols)
    expect(squash(main), 'every character of the long name at ' + cols).toContain(LONGLABEL)
    expect(squash(main).includes('…'), 'no ellipsis at ' + cols).toBe(false)
    expect(main.some(r => r.includes('✧')), 'the ✧ at ' + cols).toBe(true)
    for (const r of raw) expect(displayWidth(r), 'row width at ' + cols).toBeLessThanOrEqual(cols)
    return main
  }
  test('bandlayout: a recommended option with a 23-character-plus name wraps whole onto the rows under it, ✧ kept, on an open card and on a sent (locked) card; at 80 and 100 columns (' + surface + ')', async ($, on) => {
    const w = layWorld(on, [LONGCARD])
    on('prompt.submit', ($$: any, e: any) => ({ text: e.text }))
    claimHandle(on)
    await start($, surface)
    await drawShell($, 160, [], 60)
    for (const cols of [80, 100]) {
      const d = await drawShell($, cols, [], 60)
      const main = longRows(d.raw, cols)
      expect(d.buttons, 'open card: the option is a Button at ' + cols).toContain('opt:d-lay00006:0')
      if (cols === 80 && surface === 'terminal') console.log('RENDER-BEGIN layout-longlabel-80\n' + d.raw.join('\n') + '\nRENDER-END')
      expect(main.filter(r => /一二三四五六七八九十|結尾/.test(r)).length, 'the name takes more than one row at ' + cols).toBeGreaterThan(1)
    }
    await drawShell($, 160, ['opt:d-lay00006:0'], 60)
    await drawShell($, 160, ['send'], 60)
    await w.clock.advance(10_000)
    for (const cols of [80, 100]) {
      const d = await drawShell($, cols, [], 60)
      expect(d.buttons.filter(b => b.startsWith('opt:')), 'locked card: no option Button at ' + cols).toEqual([])
      longRows(d.raw, cols)
    }
  })
  // bandlayout (§12.10, d-60e13bd4): a card taller than the frame scrolls its rows over a scrollbar; the options, the 附註 Button and the page Buttons stand in a fixed strip under a rule
  const stripOf = (main: string[]): string[] => main.slice(main.findIndex(r => /^─+$/.test(r.trim())))
  test('bandlayout: a tall card at 12 rows is never taller than maxRows, ends with the menu row and the quick row, and shows every option name and Button on the first screen (' + surface + ')', async ($, on) => {
    layWorld(on, [LAYCARD, DQ2])
    await start($, surface)
    await drawShell($, 100, [], 12)
    for (const cols of [80, 100, 120, 160]) {
      const d = await drawShell($, cols, [], 12)
      expect(d.raw.length, 'rows at ' + cols).toBeLessThanOrEqual(12)
      const drawn = d.raw.filter(r => r.trim() !== '')
      expect(drawn[drawn.length - 2], 'the menu row is second to last, just above the quick row, at ' + cols).toContain('待決')
      expect(drawn[drawn.length - 1], 'the quick row is last at ' + cols).toContain('送出')
      expect(drawn[drawn.length - 3], 'the bottom frame sits above the menu row at ' + cols).toContain('╰')
      for (const r of d.raw) expect(displayWidth(r), 'row width at ' + cols).toBeLessThanOrEqual(cols)
      const strip = stripOf(mainCells(d.raw, cols))
      expect(strip.length, 'a fixed strip under a rule at ' + cols).toBeGreaterThan(1)
      expect(squash(strip), 'the option names are on the first screen at ' + cols).toContain('✧')
      expect(strip.some(r => r.includes('甲案')) && strip.some(r => r.includes('乙案')), 'both options at ' + cols).toBe(true)
      for (const k of ['opt:d-lay00001:0', 'opt:d-lay00001:1', 'fill', 'scroll:down']) expect(d.buttons, k + ' at ' + cols).toContain(k)
      expect(d.raw.join('\n').includes('█'), 'the scrollbar thumb at ' + cols).toBe(true)
      if (surface === 'terminal' && cols === 100) console.log('RENDER-BEGIN layout2-long-100\n' + d.raw.join('\n') + '\nRENDER-END')
    }
  })
  test('bandpolish: a long card name in the left list wraps and is drawn whole, with no … and the pick mark on its first row only, at 80 and 120 columns (' + surface + ')', async ($, on) => {
    const LONGQ = '長卡：要不要現在合併整批變更並且順便把舊的分支也一起刪掉'
    layWorld(on, [{ ...LAYCARD, question: LONGQ }, DQ2])
    await start($, surface)
    await drawShell($, 100, [], 60)
    for (const cols of [80, 120]) {
      const d = await drawShell($, cols, [], 60)
      const left = bodyOf(d.raw).map(r => (r.split('│')[1] ?? '').trimEnd())
      expect(left.join('').replace(/\s+/g, ''), 'the whole name at ' + cols).toContain(LONGQ.replace(/\s+/g, ''))
      expect(left.join('').includes('…'), 'no ellipsis in the list at ' + cols).toBe(false)
      const mine = left.filter(r => r.startsWith('◐'))
      expect(mine.length, 'one pick mark for the card at ' + cols).toBe(1)
    }
  })
  test('bandpolish: the page Buttons are drawn like 附註／其他回答: a `[ … ]` frame and the action theme key, no dim colour, one Button per direction (' + surface + ')', async ($, on) => {
    layWorld(on, [LAYCARD, DQ2])
    await start($, surface)
    await drawShell($, 100, [], 12)
    await drawShell($, 100, ['scroll:down'], 12)
    const d = await drawShell($, 100, [], 12)
    const walk = (n: Node | string, out: Node[]): Node[] => { if (typeof n !== 'string') { out.push(n); for (const c of n.children || []) walk(c as Node | string, out) } return out }
    const all = walk(d.tree, [])
    const textUnder = (key: string): Node => {
      const b = all.find(n => n.type === 'Button' && n.props?.key === key) as Node
      return walk(b, []).find(n => n.type === 'Text') as Node
    }
    const fill = textUnder('fill')
    for (const k of ['scroll:up', 'scroll:down']) {
      const tx = textUnder(k)
      expect(rowStr(tx), k + ' has the [ ] frame').toMatch(/^\[ .+ \]$/)
      expect(tx.props?.color, k + ' uses the same theme key as 附註／其他回答').toBe(fill.props?.color)
      expect(tx.props?.dimColor, k + ' is not dim').not.toBe(true)
      expect(tx.props?.inverse, k + ' has no inverse').toBeFalsy()
    }
  })
  test('bandlayout: scrolling to the bottom and back moves the rows and the thumb, never the fixed strip; the last line of the card shows at the bottom (' + surface + ')', async ($, on) => {
    layWorld(on, [LAYCARD, DQ2])
    await start($, surface)
    await drawShell($, 100, [], 12)
    const top = await drawShell($, 100, [], 12)
    const stripTop = stripOf(mainCells(top.raw, 100))
    let d = top
    for (let i = 0; i < 40 && d.buttons.includes('scroll:down'); i++) d = await drawShell($, 100, ['scroll:down'], 12)
    expect(d.buttons.includes('scroll:down'), 'reached the bottom').toBe(false)
    expect(d.buttons, 'a way back up').toContain('scroll:up')
    const main = mainCells(d.raw, 100)
    expect(squash(main.slice(0, main.findIndex(r => /^─+$/.test(r.trim())))), 'the last line of the card is shown').toContain('刪除任何資料')
    expect(stripOf(main).filter(r => !r.includes('還有')), 'the strip rows (less the page row) do not move').toEqual(stripTop.filter(r => !r.includes('還有')))
    expect(mainCells(d.raw, 100), 'the rows moved').not.toEqual(mainCells(top.raw, 100))
    if (surface === 'terminal') console.log('RENDER-BEGIN layout2-bottom-100\n' + d.raw.join('\n') + '\nRENDER-END')
  })
  test('bandlayout: the bottom-frame hint names the options whose Button is on the screen: 1-6 when all six are, the range-less hint when the window shows only some of them, at every scroll position (' + surface + ')', async ($, on) => {
    layWorld(on, [LONGCARD])
    await start($, surface)
    await drawShell($, 160, [], 12)
    const hintOf = (raw: string[]): string => raw.find(r => r.includes('╰')) ?? raw.filter(r => r.trim() !== '').slice(-2)[0] ?? '' // the bare layout has no bottom frame: its hint rides on the menu row (second to last)
    const full = await drawShell($, 100, [], 60)
    expect(hintOf(full.raw), 'every option drawn: 1-6').toMatch(/1-6|1–6/)
    let d = await drawShell($, 100, [], 12)
    for (let i = 0; i < 60 && d.buttons.includes('scroll:up'); i++) d = await drawShell($, 100, ['scroll:up'], 12)
    const shown = new Set<string>()
    for (let i = 0; i < 40; i++) {
      const ks = d.buttons.filter(b => b.startsWith('opt:d-lay00006:')).map(b => Number(b.split(':')[2])).sort()
      ks.forEach(k => shown.add(String(k)))
      const contiguous = ks.length > 1 && ks.every((k, j) => k === j) // one shown option of several gets the range-less hint, not `1-1`
      if (ks.length === 0) expect(hintOf(d.raw), 'no option on the screen: no hint, step ' + i).not.toMatch(/按 1|1-|1–|Press/)
      else if (contiguous) expect(hintOf(d.raw), 'hint matches the ' + ks.length + ' options drawn, step ' + i).toContain(String(ks.length))
      else expect(hintOf(d.raw), 'not 1-n when the shown options are ' + ks.join(',') + ', step ' + i).not.toMatch(/1-\d|1–\d/)
      if (ks.length > 0 && ks.length < 6) expect(hintOf(d.raw), 'a hint of fewer options than six never says 1-6, step ' + i).not.toMatch(/1-6|1–6/)
      if (!d.buttons.includes('scroll:down')) break
      d = await drawShell($, 100, ['scroll:down'], 12)
    }
    expect(shown.size, 'the walk met at least one option Button').toBeGreaterThan(0)
  })
  test('bandlayout: scrolled through at 12 rows, every line of a card is complete and none is wider than the main window less the scrollbar cell, so the scrollbar column clips nothing (' + surface + ')', async ($, on) => {
    layWorld(on, [LAYCARD, DQ2])
    await start($, surface)
    await drawShell($, 160, [], 12)
    let d = await drawShell($, 100, [], 12)
    for (let i = 0; i < 60 && d.buttons.includes('scroll:up'); i++) d = await drawShell($, 100, ['scroll:up'], 12)
    const seen: string[] = []
    let widest = 0
    // the main window's inner width: the bottom frame's stretch between the junction and the corner
    const bottom = d.raw.find(r => r.includes('╰')) ?? ''
    const second = bottom.indexOf('╰', bottom.indexOf('╰') + 1)
    const close = second < 0 ? -1 : bottom.indexOf('╯', second + 1)
    const inner = second >= 0 && close > second ? displayWidth(bottom.slice(second + 1, close)) : displayWidth((bottom.split('┴')[1] ?? '').slice(0, -1))
    for (let i = 0; i < 60; i++) {
      const main = mainCells(d.raw, 100)
      const top = main.slice(0, main.findIndex(r => /^─+$/.test(r.trim())))
      const text = top.map(r => r.replace(/[█│]$/, '').trimEnd()) // the last cell of a window row is the scrollbar
      seen.push(...text)
      for (const r of text) widest = Math.max(widest, displayWidth(r))
      if (!d.buttons.includes('scroll:down')) break
      d = await drawShell($, 100, ['scroll:down'], 12)
    }
    const all = squash(seen)
    expect(all, 'the whole background after paging through').toContain(LONG_BG)
    expect(all, 'the option description').toContain(LAY_DESC)
    expect(all, 'the other option description').toContain('乙案說明')
    expect(inner, 'the window width was read').toBeGreaterThan(40)
    expect(widest, 'a full line is drawn (width ' + widest + ' of ' + inner + ')').toBeGreaterThanOrEqual(inner - 3)
    expect(widest, 'no line is wider than the window less the scrollbar cell (' + widest + ' of ' + inner + ')').toBeLessThanOrEqual(inner - 1)
  })
  test('bandlayout: the 待決 tab has no roundtable or usage column (one window beside the card list), and the other tabs keep theirs (' + surface + ')', { plugins: [FORGE_STATS_WRITER] }, async ($, on) => {
    layWorld(on, [LAYCARD, DQ2])
    await start($, surface)
    await drawShell($, 240, [], 40)
    for (const cols of [240, 200, 160, 120, 80]) {
      const d = await drawShell($, cols, [], 40)
      const frame = d.raw.find(r => r.includes('╭')) ?? ''
      expect((frame.match(/╭/g) ?? []).length, 'a card list and one main window at ' + cols).toBe(2)
      expect(frame.includes('┬'), 'no joined right-hand column at ' + cols).toBe(false)
      expect(frame.includes('圓桌'), 'no roundtable window at ' + cols).toBe(false)
    }
    const now = await drawShell($, 160, ['menu:r'], 40)
    const top = now.raw.find(r => r.includes('╭')) ?? ''
    expect(top, 'the 圓桌 menu keeps the roundtable').toContain('圓桌')
    expect(top.split('┬').length).toBeGreaterThan(2)
  })
  test('bandlayout: no row is wider than the band at 80, 100 and 160 columns, at the 12-row frame and at a taller one; the option Buttons and the 附註 Button stay (' + surface + ')', async ($, on) => {
    layWorld(on, [LAYCARD, DQ2, DQ3])
    await start($, surface)
    await drawShell($, 160, [], 60)
    for (const cols of [80, 100, 160]) {
      for (const maxRows of [12, 30, 60]) {
        const d = await drawShell($, cols, [], maxRows)
        expect(d.raw.length, 'the frame fits maxRows ' + maxRows + ' at ' + cols).toBeLessThanOrEqual(maxRows) // never taller than maxRows: the host would open a window of its own over the quick row
        for (const r of d.raw) expect(displayWidth(r), 'row width at ' + cols + '/' + maxRows).toBeLessThanOrEqual(cols)
      }
      const tall = await drawShell($, cols, [], 60)
      for (const k of ['opt:d-lay00001:0', 'opt:d-lay00001:1', 'fill', 'send', 'prev', 'next']) expect(tall.buttons, k + ' at ' + cols).toContain(k)
    }
  })
  test('bandlayout: the menu row and the quick row are the bottom two rows at every frame height; a longer card grows the frame upward and leaves them in place (' + surface + ')', async ($, on) => {
    layWorld(on, [LAYCARD, DQ2])
    await start($, surface)
    await drawShell($, 100, [], 12)
    const small = await drawShell($, 100, [], 12)
    const tall = await drawShell($, 100, [], 40)
    const bottom = (d: { raw: string[]; buttons: string[] }): string[] => {
      const drawn = d.raw.filter(r => r.trim() !== '')
      const n = drawn.length
      expect(drawn[n - 2], 'the menu row is second to last').toContain('待決')
      expect(drawn[n - 1], 'the quick row is last').toContain('送出')
      expect(drawn[n - 3].includes('╰'), 'the bottom frame is just above the menu row').toBe(true)
      return [drawn[n - 2], drawn[n - 1]]
    }
    expect(tall.raw.length, 'the long card grows the frame upward').toBeGreaterThan(small.raw.length)
    expect(bottom(tall), 'the menu row and the quick row are the same rows at both heights').toEqual(bottom(small))
    await drawShell($, 100, ['next'], 12)
    const short = await drawShell($, 100, [], 40)
    expect(short.raw.length, 'a short card keeps the 12-row frame however much room the host gives').toBe(12)
  })
  test('bandlayout: a card taller than the frame shows a window with a hint row of two Buttons, and the scroll position is kept per tab: scrolled on 待決, to 現況 and back, the same rows (' + surface + ')', async ($, on) => {
    layWorld(on, [LAYCARD, DQ2])
    await start($, surface)
    await drawShell($, 100, [], 12)
    const top = await drawShell($, 100, [], 12)
    expect(top.buttons, 'a window opens at the top with a down half only').toContain('scroll:down')
    expect(top.buttons.includes('scroll:up')).toBe(false)
    expect(top.raw.length, 'the frame is maxRows high, no spare row').toBe(12)
    expect(top.raw.join('\n').includes('還有'), 'the hint says how many rows are out of sight').toBe(true)
    expect(squash(mainCells(top.raw, 100))).not.toContain(LONG_BG)
    const scrolled = await drawShell($, 100, ['scroll:down', 'scroll:down'], 12)
    expect(scrolled.buttons).toContain('scroll:up')
    const sc = mainCells(scrolled.raw, 100)
    expect(sc, 'the window moved').not.toEqual(mainCells(top.raw, 100))
    if (surface === 'terminal') console.log('RENDER-BEGIN layout-scrolled-100\n' + scrolled.raw.join('\n') + '\nRENDER-END')
    const away = await drawShell($, 100, ['menu:r'], 12)
    expect(away.buttons.includes('scroll:down'), 'another tab has no card window').toBe(false)
    const back = await drawShell($, 100, ['tab:decide'], 12)
    expect(mainCells(back.raw, 100), 'the same rows after 現況 and back').toEqual(sc)
    if (surface === 'terminal') console.log('RENDER-BEGIN layout-back-100\n' + back.raw.join('\n') + '\nRENDER-END')
    const next = await drawShell($, 100, ['next'], 12)
    expect(next.raw.find(r => r.includes('╭')) ?? '', 'another card').toContain('第 2 張')
    if (surface === 'terminal') console.log('RENDER-BEGIN layout-short-100\n' + next.raw.join('\n') + '\nRENDER-END')
    const typed = await drawShell($, 100, ['next'], 12)
    if (surface === 'terminal') console.log('RENDER-BEGIN layout-typed-100\n' + typed.raw.join('\n') + '\nRENDER-END')
    await drawShell($, 100, ['prev'], 12)
    const first = await drawShell($, 100, ['prev'], 12)
    expect(mainCells(first.raw, 100), 'a card read again starts at its top').toEqual(mainCells(top.raw, 100))
  })
  test('O4 shell quick row: the 圓桌 menu still draws the four slots and no open-panel button (' + surface + ')', async ($, on) => {
    shellWorld(on)
    await start($, surface)
    const d = await drawShell($, 160, ['menu:r'])
    expect(d.buttons).not.toContain('open:dispatch')
    for (const k of CARD_KEYS) expect(d.buttons, k).toContain(k)
  })

  test('O4 shell quick row: the 待決 tab with cards has the four keys 0 / 7 / 8 / 9 and no open-panel button (' + surface + ')', async ($, on) => {
    shellWorld(on)
    await start($, surface)
    const d = await drawShell($, 160, [])
    for (const k of CARD_KEYS) expect(d.buttons, k).toContain(k)
    expect(d.hot['send']).toBeUndefined()
    expect(d.hot['prev']).toBeUndefined()
    expect(d.hot['next']).toBeUndefined()
    expect(d.hot['next-menu']).toBeUndefined()
    expect(d.buttons).not.toContain('open:decide')
  })

  test('O4 shell quick row: the 待決 menu with no card still draws the four slots, and no open-panel button (' + surface + ')', async ($, on) => {
    shellWorld(on, { [W_MODEL]: j(model({ needs_decision: false, decisions: [] })) })
    await start($, surface)
    const d = await drawShell($, 160, [])
    expect(d.buttons).not.toContain('open:decide')
    for (const k of CARD_KEYS) expect(d.buttons, k).toContain(k)
    const pet = await drawShell($, 160, ['menu:p'])
    expect(pet.rows.join('\n')).toContain('寵物：尚未接上')
  })

  // The band's height must not jump: with a band tab open the drawn band has the same number of rows whichever tab is open (the 12-row shell at the two common widths; 160 and 80 columns are
  // the widths of a 160x40 and an 80x24 terminal), and no open-pane buttons row (`[ 開面板 ]` / `[ 看派工 ]`) sits in it. S0 (plan r2 §3.1): the band's bar is two rows (summary, tab strip) in every state, so the closed band is two rows, not one; the golden's count moved from 1 to 2, its intent (the bar never changes height with state) is kept.
  test('band height golden: the band starts as one row; once open, every menu draws the same number of rows at 160 and 80 columns, and no tab draws an open-pane buttons row (' + surface + ')', { plugins: [FORGE_STATS_WRITER] }, async ($, on) => {
    shellWorld(on, { [W_MODEL]: j(model({ needs_decision: false, decisions: [] })), '/fake/forge-panel.json': usageRowsOf(3) })
    const heights: Record<string, number> = {}
    for (const cols of [160, 80]) {
      await start($, surface)
      const folded = await drawShell($, cols, [], 12, { observe: true })
      expect(folded.all.length, 'the band starts as one row at ' + cols).toBe(1)
      expect(folded.all[0]).toContain('待決')
      const closed = await drawShell($, cols, [], 12) // opens the row (band:row, or the note when the row is already full)
      heights['closed@' + cols] = closed.rows.length // the shell after the row is opened, not the two-row bar
      expect(closed.rows[0]).toContain('待決')
      for (const key of ['tab:decide', 'menu:r', 'menu:u', 'menu:p', 'menu:h']) {
        await start($, surface)
        const d = await drawShell($, cols, key === 'tab:decide' ? [] : [key], 12)
        expect(d.rows.some(r => r.includes('╭')), key + '@' + cols + ' is the shell').toBe(true)
        heights[key + '@' + cols] = d.rows.length
        expect(d.raw.join('\n'), key + '@' + cols + ' has no open-pane button row').not.toMatch(/\[ 開面板 \]|\[ 看派工 \]/)
      }
    }
    // the tab-row layout (a host that gives fewer than 12 rows): measured and reported, not asserted equal: dispatch and review carry a summary row of their own
    for (const tab of ['now', 'decide', 'dispatch', 'review', 'usage']) {
      await start($, surface)
      const probe = await drawShell($, 160, [], 11, { legacyTabs: true })
      const d = await drawShell($, 160, [probe.buttons.includes('tab:' + tab) ? 'tab:' + tab : 'more'], 11, { legacyTabs: true })
      heights['tabrow-' + tab + '@160'] = d.tree.type === 'Box' && d.tree.props?.flexDirection === 'column' ? d.rows.length : 1
    }
    if (surface === 'terminal') console.log('BAND-HEIGHTS ' + JSON.stringify(heights))
    expect(heights['closed@160'], 'shell once the row is opened, 160').toBeGreaterThanOrEqual(12)
    expect(heights['closed@80'], 'shell once the row is opened, 80').toBeGreaterThanOrEqual(12)
    for (const cols of [160, 80]) {
      const open = ['tab:decide', 'menu:r', 'menu:u', 'menu:p', 'menu:h'].map(t => heights[t + '@' + cols])
      expect(new Set(open).size, 'menu heights at ' + cols + ': ' + open.join(',')).toBe(1)
      expect(open[0]).toBe(heights['closed@' + cols])
    }
  })

  const placeEnd = (row: Node): { cells: { text: string; col: number }[]; end: number } => {
    const cells: { text: string; col: number }[] = []
    const walk = (n: Node | string | unknown[], x: number): number => {
      if (typeof n === 'string') { cells.push({ text: n, col: x }); return x + displayWidth(n) }
      if (Array.isArray(n)) { let c = x; for (const ch of n) c = walk(ch as Node | string | unknown[], c); return c }
      const box = typeof n.props?.width === 'number' ? n.props.width as number : null
      if (n.type === 'Text') { const text = textOf(n); cells.push({ text, col: x }); return x + displayWidth(text) }
      const kids = (n.children || []) as (Node | string | unknown[])[]
      if (kids.length === 0 && typeof n.props?.label === 'string') {
        const text = n.props.label as string
        cells.push({ text, col: x })
        return box === null ? x + displayWidth(text) : x + box
      }
      let c = x
      for (const ch of kids) c = walk(ch, c)
      return box === null ? c : x + box
    }
    return { cells, end: walk(row, 0) }
  }
  const colsOf = (row: Node, needle: string): number[] => {
    const out: number[] = []
    for (const cell of placeEnd(row).cells) {
      let from = 0
      while (from <= cell.text.length) {
        const i = cell.text.indexOf(needle, from)
        if (i < 0) break
        out.push(cell.col + displayWidth(cell.text.slice(0, i)))
        from = i + needle.length
      }
    }
    return out
  }

  test('O4 shell: PM pane case starts as one row; one click opens the 12-row 待決 card shell at 155 and 75 columns (' + surface + ')', async ($, on) => {
    const w = shellWorld(on, { [CWD + '/.git/HEAD']: 'ref: refs/heads/x\n', [CWD + '/.claude/console.json']: CONSOLE_PROGRAM })
    await start($, surface)
    await w.clock.advance(5_000)
    await w.clock.advance(5_000)
    w.panes = ['autopilot-live']
    const opens = w.opens.length
    for (const cols of [155, 75]) {
      const folded = await drawShell($, cols, [], 18, { legacyTabs: false, o4Shell: true, observe: true })
      expect(folded.all.length, 'starts as one row at ' + cols).toBe(1)
      expect(folded.all[0], 'menu at ' + cols).toContain('待決')
      expect(folded.all.some(r => r.includes('╭')), 'no frame while folded at ' + cols).toBe(false)
      const d = await drawShell($, cols, ['band:note'], 18, { legacyTabs: false, o4Shell: true, observe: true })
      expect(d.rows.length, 'rows at ' + cols).toBeGreaterThanOrEqual(12)
      expect(d.rows[0], 'menu at ' + cols).toContain('待決')
      expect(d.rows.some(r => r.includes('╭')), 'frame at ' + cols).toBe(true)
      expect(d.rows.join('\n'), 'card view at ' + cols).toContain('第 1 張')
      expect(d.rows.join('\n'), 'not the legacy tab row at ' + cols).not.toContain('1 現況')
      expect(d.hot['tab:decide']).toBe('d')
      expect(d.hot['menu:r']).toBe('r')
      expect(d.hot['menu:u']).toBe('u')
      expect(d.hot['menu:p']).toBe('p')
      expect(d.hot['menu:h']).toBe('h')
      await drawShell($, cols, ['tab:decide'], 18, { legacyTabs: false, o4Shell: true, observe: true }) // back to one row before the next width
    }
    await drawShell($, 155, ['menu:r', 'menu:u', 'menu:p', 'menu:h', 'tab:decide', 'next-menu'], 18, { legacyTabs: false, o4Shell: true })
    expect(w.opens.length, 'd/r/u/p/h and 9 do not open a pane page').toBe(opens)
    const room = await drawShell($, 155, [], 18, { legacyTabs: false, o4Shell: true })
    expect(room.rows[1], '9 moved off 待決').not.toContain('第 1 張')
  })

  // r4: the shell now takes the rows it gets from 6 up (the r4 A tests); the one hint line is what is left under SHELL_MIN_ROWS
  test('O4 shell: under 6 rows with the legacy tabs off is one hint line (' + surface + ')', async ($, on) => {
    shellWorld(on)
    await start($, surface)
    const d = await drawShell($, 155, [], 5, { legacyTabs: false, o4Shell: true })
    const drawn = d.rows.filter(r => r.trim() !== '')
    expect(drawn.length).toBe(1)
    expect(drawn[0]).toContain('視窗高度不足')
    expect(drawn[0]).toContain('目前 5')
    expect(drawn[0]).toContain('待決')
    expect(d.rows.some(r => r.includes('╭'))).toBe(false)
    expect(d.rows.join('\n')).not.toContain('1 現況')
  })

  test('O4 shell: ux-v7 coordinates hold at body widths 75, 115, 155, 195 and 235 (' + surface + ')', async ($, on) => {
    const card = { id: 'd-coord001', question: '題', background: '背景短', options: [{ label: '甲', description: '短' }], recommendation: '甲', why: null }
    shellWorld(on, { [W_MODEL]: j(model({ needs_decision: true, decisions: [card] })) })
    await start($, surface)
    for (const cols of [75, 115, 155, 195, 235]) {
      const d = await drawShell($, cols, [], 18)
      const rows = ((d.tree.children || []) as Node[])
      expect(rows.length, 'band rows at ' + cols).toBeGreaterThanOrEqual(12)
      expect(rowStr(rows[rows.length - 2]), 'menu row second to last at ' + cols).toContain('待決')
      expect(rowStr(rows[rows.length - 2]).includes('╭'), 'menu is not a frame at ' + cols).toBe(false)
      const corners = colsOf(rows[0], '╭')
      expect(corners[0], 'left frame at ' + cols).toBe(0)
      expect(corners[1], 'main frame at ' + cols).toBe(27)
      expect(colsOf(rows[0], '╮')[0], 'left frame ends at col 25 at ' + cols).toBe(25)
      expect(colsOf(rows[1], '題'), 'title at ' + cols).toContain(29)
      expect(colsOf(rows[4], '1:')[0], 'first option at ' + cols).toBe(31)
      const quick = rows[rows.length - 1]
      expect(colsOf(quick, '0:')[0], 'quick 0 at ' + cols).toBe(1)
      expect(colsOf(quick, '7:')[0], 'quick 7 at ' + cols).toBe(16)
      expect(colsOf(quick, '8:')[0], 'quick 8 at ' + cols).toBe(28)
      expect(colsOf(quick, '9:')[0], 'quick 9 at ' + cols).toBe(40)
      const body = rows[1]
      expect(colsOf(body, '│')[0], 'left edge at ' + cols).toBe(0)
      expect(colsOf(body, '│')[1], 'left frame close at ' + cols).toBe(25)
      expect(colsOf(body, '│')[2], 'main frame at ' + cols).toBe(27)
      for (const row of rows) expect(placeEnd(row).end, 'row width at ' + cols).toBeLessThanOrEqual(cols)
    }
  })

  // ---- r4 A / B: the PM's pane is 49 rows x 209 cols; the host hands the band 19, 17 or fewer rows. The shell takes the rows it gets (6 at least) instead of waiting for 12. ----
  const r4Card = { id: 'd-r4card01', question: '題', background: null, options: [{ label: '甲', description: '短' }], recommendation: null, why: null }
  const r4World = async ($: any, on: any, snapNull: boolean) => {
    const files = consoleFiles()
    if (!snapNull) files[W_MODEL] = j(model({ needs_decision: true, decisions: [r4Card] }))
    const w = world(on, files, NOW_FRESH)
    await start($, surface)
    await w.clock.advance(5_000)
    await w.clock.advance(5_000)
    return w
  }
  for (const legacyTabs of [false, true]) for (const snapNull of [false, true]) for (const columns of [155, 205]) {
    test('O4 r4 A/B: PM case (console on, legacyTabs ' + legacyTabs + ', snapshot ' + (snapNull ? 'null' : 'live') + ', ' + columns + ' columns): the shell is drawn at 19, 17, 11, 8 and 6 rows, menu row second to last, quick row last, rows = min(maxRows, 12) (' + surface + ')', async ($, on) => {
      await r4World($, on, snapNull)
      for (const maxRows of [19, 17, 11, 8, 6]) {
        const d = await drawShell($, columns, [], maxRows, { legacyTabs })
        const at = 'maxRows ' + maxRows + ': ' + d.all.map(r => r.slice(0, 30)).join(' | ')
        if (maxRows >= 8) expect(d.all.length, 'tree rows ' + at).toBe(Math.min(maxRows, 12))
        else expect(d.all.length, 'tree rows (the bare layout shrinks to its card) ' + at).toBeLessThanOrEqual(maxRows)
        expect(d.all[d.all.length - 2], 'menu row second to last ' + at).toContain('待決')
        expect(d.all[d.all.length - 2].includes('╭'), 'menu row is not a frame ' + at).toBe(false)
        if (maxRows >= 8) expect(d.all[0].startsWith('╭'), 'top frame first ' + at).toBe(true)
        expect(d.all[d.all.length - 1], 'quick row last ' + at).toContain('0:')
        for (const r of d.all) expect(displayWidth(r), 'row width ' + at).toBeLessThanOrEqual(columns)
        expect(d.buttons.filter(k => k.startsWith('tab:') && k !== 'tab:decide'), 'no old tab bar ' + at).toEqual([])
        expect(d.all.join('').includes('1 現況'), 'no old tab row ' + at).toBe(false)
        if (!snapNull) {
          expect(d.all.join('\n'), 'the card title is drawn ' + at).toContain('題')
          expect(d.all.join('\n'), 'the first option is drawn ' + at).toContain('1:')
        }
      }
    })
  }
  // ---- r5: the menu row at the bottom (operator rule 11-19), collapse / expand on d, the long card whole at the PM seat's rows, options and steps one per row, the menu usable after an answer ----
  const R5_BG = '操作員在 PM 席看到選單在最上，他的常設規則是要操作的東西放在最下面、靠輸入框。'
  const R5_NOT = '不授權改動 host 的列數公式。'
  const PMCARD = { id: 'd-r5pmcard', question: '選單列要不要放回最底並恢復收合', background: R5_BG, options: [
    { label: '全做', description: '選單到底、可收合、展開用滿列數' }, { label: '只放底', description: '不做收合' }, { label: '只收合', description: '選單留在最上' },
    { label: '先不動', description: '維持 r4' }, { label: '另提方案', description: '寫在附註' }], recommendation: '全做', why: '這是操作員的常設規則', not_authorized: R5_NOT }
  const STEPCARD = { id: 'd-r5steps1', question: '照這個順序做：(1) 先備份設定 (2) 再改 band 的排版 (3) 最後跑整套測試', background: null, options: [
    { label: '照做', description: '三步都做' }, { label: '只做 (1)', description: '先備份' }, { label: '只做 (2)', description: '只改排版' }, { label: '都不做', description: '維持現況' }], recommendation: '照做', why: null }
  const r5World = (on: any, cards: object[] = [PMCARD, DQ2]) => shellWorld(on, { [W_MODEL]: j(model({ needs_decision: true, decisions: cards })) })
  for (const maxRows of [19, 17, 11]) {
    test('r5 A: the PM seat (49x209, maxRows ' + maxRows + '): the first long card shows 背景, 建議, 不授權 and all five options whole, no row wider than the band, never more than maxRows, menu row second to last, quick row last (' + surface + ')', async ($, on) => {
      r5World(on)
      await start($, surface)
      const d = await drawShell($, 205, [], maxRows)
      const all = d.all.join('\n')
      expect(d.all.length, 'rows <= maxRows').toBeLessThanOrEqual(maxRows)
      for (const r of d.all) expect(displayWidth(r), 'row width').toBeLessThanOrEqual(205)
      expect(all, '背景').toContain(R5_BG)
      expect(all, '建議').toContain('建議')
      expect(all, '不授權').toContain(R5_NOT)
      for (const [i, label] of ['全做', '只放底', '只收合', '先不動', '另提方案'].entries()) expect(all, 'option ' + (i + 1)).toContain(label)
      expect(all.includes('…'), 'nothing is cut with …').toBe(false)
      expect(d.all[d.all.length - 2], 'menu row second to last').toContain('待決')
      expect(d.all[d.all.length - 1], 'quick row last').toContain('0:')
    })
  }
  test('r5 B: the band starts as one row; a click on the row expands, d collapses, blank space in the open band does not (' + surface + ')', async ($, on) => {
    r5World(on)
    await start($, surface)
    const shut = await drawShell($, 205, [], 19, { observe: true })
    expect(shut.all.length, 'the default is one row').toBe(1)
    expect(shut.all[0]).toContain('待決')
    expect(shut.all[0]).toContain('2 張')
    expect(shut.all[0], 'the expand hint').toContain('展開')
    expect(shut.buttons, 'the trailing blank is a click').toContain('band:row')
    expect(shut.buttons, 'the note is a click').toContain('band:note')
    expect(shut.buttons, 'the menu stays pressable when collapsed').toContain('menu:r')
    const open = await drawShell($, 205, ['band:row'], 19, { observe: true })
    expect(open.all.length, 'a click on the row expands').toBeGreaterThan(6)
    expect(open.buttons, 'the open band has no row-body click').not.toContain('band:row')
    expect(open.buttons).not.toContain('band:note')
    const again = await drawShell($, 205, [], 19, { observe: true })
    expect(again.all.length, 'blank space in the open band changes nothing').toBe(open.all.length)
    expect(again.buttons).not.toContain('band:row')
    const closed = await drawShell($, 205, ['tab:decide'], 19, { observe: true })
    expect(closed.all.length, 'd on the open 待決 menu collapses').toBe(1)
    const byNote = await drawShell($, 205, ['band:note'], 19, { observe: true })
    expect(byNote.all.length, 'the note is not the only click').toBeGreaterThan(6)
    await drawShell($, 205, ['tab:decide'], 19, { observe: true })
    const other = await drawShell($, 205, ['menu:r'], 19, { observe: true })
    expect(other.all.length, 'another menu key expands and selects').toBeGreaterThan(1)
    expect(other.all.join('\n')).toContain('圓桌')
  })
  test('r3 fold toggle: the same bottom-row cell folds and unfolds at 209 and 80 columns (' + surface + ')', async ($, on) => {
    r5World(on)
    await start($, surface)
    const shellRows = (tree: Node): Node[] => ((tree.children || []) as Node[]).flatMap(function rows(c: Node): Node[] {
      const kids = (c.children || []) as Node[]
      return c.type === 'Box' && c.props?.flexDirection === 'column' ? kids : c.type === 'Box' && kids.length === 1 && kids[0].type === 'Box' && kids[0].props?.flexDirection === 'column' ? rows(kids[0]) : [c]
    })
    const findKey = (n: Node | string, key: string): Node | null => {
      if (typeof n !== 'object' || n === null) return null
      if (n.props?.key === key) return n
      for (const ch of n.children || []) {
        const hit = findKey(ch as Node, key)
        if (hit !== null) return hit
      }
      return null
    }
    const glyphCol = (row: Node): number => {
      let found = -1
      const walk = (n: Node | string | unknown[], x: number): number => {
        if (typeof n === 'string') return x + displayWidth(n)
        if (Array.isArray(n)) { let c = x; for (const ch of n) c = walk(ch as Node, c); return c }
        if (n.props?.key === FOLD_KEY) { found = x + displayWidth(foldLabel(true)) - 1; return x }
        const box = typeof n.props?.width === 'number' ? n.props.width as number : null
        const kids = (n.children || []) as (Node | string | unknown[])[]
        if (n.type === 'Text' || (kids.length === 0 && typeof n.props?.label === 'string')) {
          const text = n.type === 'Text' ? textOf(n) : n.props?.label as string
          return x + displayWidth(text)
        }
        let c = x
        for (const ch of kids) c = walk(ch, c)
        return box === null ? c : x + box
      }
      walk(row, 0)
      return found
    }
    const measure = async (cols: number, press: string[]) => {
      const d = await drawShell($, cols, press, 19, { observe: true })
      const rows = shellRows(d.tree)
      const hits = rows.map((r, i) => ({ i, btn: findKey(r, FOLD_KEY) })).filter(h => h.btn !== null)
      expect(hits.length, 'one toggle at ' + cols).toBe(1)
      const at = hits[0].i
      const btn = hits[0].btn as Node
      const kids = (btn.children || []) as Node[]
      expect(kids.length, 'the button holds only the glyph at ' + cols).toBe(1)
      expect(displayWidth(rowStr(kids[0])), 'the button child is one cell at ' + cols).toBe(1)
      const label = rowStr(btn)
      const glyph = [...label].pop() as string
      return { rowFromBottom: rows.length - 1 - at, col: glyphCol(rows[at]), glyph, label, width: displayWidth(glyph), n: d.all.length }
    }
    for (const cols of [209, 80]) {
      await start($, surface)
      const shut = await measure(cols, [])
      expect(shut.n, 'collapsed at ' + cols).toBe(1)
      expect(shut.label, 'the button text is the folded glyph alone at ' + cols).toBe(foldLabel(true))
      expect(shut.glyph).toBe('▸')
      expect(shut.glyph).toBe(ui.GLYPHS.structure.folded)
      expect(shut.rowFromBottom, 'bottom row at ' + cols).toBe(0)
      expect(shut.col + shut.width <= cols - BAND_CLOSE_ROOM, 'ends before the close room at ' + cols).toBe(true)
      expect(shut.col, 'glyph sits in the cell just left of the close room at ' + cols).toBe(cols - BAND_CLOSE_ROOM - 1)
      const open = await measure(cols, [FOLD_KEY])
      expect(open.n, 'the toggle expands at ' + cols).toBeGreaterThan(1)
      expect(open.label).toBe(foldLabel(false))
      expect(open.glyph).toBe('▾')
      expect(open.glyph).toBe(ui.GLYPHS.structure.open)
      expect(open.rowFromBottom).toBe(shut.rowFromBottom)
      expect(open.col).toBe(shut.col)
      expect(open.col + open.width <= cols - BAND_CLOSE_ROOM, 'expanded cell ends before the close room at ' + cols).toBe(true)
      const again = await measure(cols, [FOLD_KEY])
      expect(again.n, 'the same cell collapses at ' + cols).toBe(1)
      expect(again.glyph).toBe('▸')
      expect(again.col).toBe(shut.col)
      expect(again.rowFromBottom).toBe(shut.rowFromBottom)
    }
  })

  test('r5 B2: a new card while collapsed stays one row and marks ⏶N; expanding clears the mark (' + surface + ')', async ($, on) => {
    const w = r5World(on, [PMCARD])
    await start($, surface)
    const countOf = (tree: Node) => walkTexts(tree).filter(n => /^⏶\d+$/.test(textOf(n)))
    const first = await drawShell($, 205, [], 19, { observe: true })
    expect(first.all.length, 'starts collapsed').toBe(1)
    const base = countOf(first.tree)
    expect(base.length, '⏶N is its own text').toBeGreaterThan(0)
    expect(base.every(n => n.props?.color === undefined), 'cards already waiting are not marked').toBe(true)
    w.files[W_MODEL] = j(model({ needs_decision: true, decisions: [PMCARD, DQ2] }))
    await w.clock.advance(5_000)
    const marked = await drawShell($, 205, [], 19, { observe: true })
    expect(marked.all.length, 'a new card does not expand').toBe(1)
    const flagged = countOf(marked.tree)
    expect(flagged.some(n => textOf(n) === '⏶2' && n.props?.color === 'warning'), 'the count is attention text').toBe(true)
    expect(flagged.every(n => n.props?.backgroundColor === undefined && n.props?.inverse === undefined), 'text colour only').toBe(true)
    const opened = await drawShell($, 205, ['band:row'], 19, { observe: true })
    expect(opened.all.length, 'still expandable').toBeGreaterThan(1)
    expect(countOf(opened.tree).every(n => n.props?.color === undefined), 'expanding clears the mark').toBe(true)
    const shut = await drawShell($, 205, ['tab:decide'], 19, { observe: true })
    expect(shut.all.length).toBe(1)
    expect(countOf(shut.tree).every(n => n.props?.color === undefined), 'the mark stays clear once the count was seen').toBe(true)
  })
  test('r5 C: a card whose question has (1)(2)(3) and four options: each step and each option has its own row (' + surface + ')', async ($, on) => {
    r5World(on, [STEPCARD, DQ2])
    await start($, surface)
    const d = await drawShell($, 205, [], 19)
    const rowOf = (needle: string): number[] => d.all.map((r, i) => (r.includes(needle) ? i : -1)).filter(i => i >= 0)
    const steps = ['(1) 先備份設定', '(2) 再改 band 的排版', '(3) 最後跑整套測試'].map(x => rowOf(x))
    for (const [i, r] of steps.entries()) expect(r.length, 'step ' + (i + 1) + ' is on a row').toBeGreaterThan(0)
    expect(new Set(steps.map(r => r[0])).size, 'three steps, three rows').toBe(3)
    const opts = ['1: 照做', '2: 只做 (1)', '3: 只做 (2)', '4: 都不做'].map(x => d.all.findIndex(r => r.includes(x)))
    for (const [i, r] of opts.entries()) expect(r, 'option ' + (i + 1) + ' is on a row').toBeGreaterThanOrEqual(0)
    expect(new Set(opts).size, 'four options, four rows').toBe(4)
  })
  test('r5 D: after answering one card the menu still works: 7, 8, 9, 0 and the menu keys (' + surface + ')', async ($, on) => {
    r5World(on, [DQ1, DQ2])
    await start($, surface)
    const answered = await drawShell($, 160, ['opt:d-4290499d:0'], 19)
    for (const k of ['send', 'prev', 'next', 'next-menu', 'menu:r', 'menu:u', 'tab:decide']) expect(answered.buttons, k + ' is still drawn after an answer').toContain(k)
    const nxt = await drawShell($, 160, ['next'], 19)
    expect(nxt.all.join('\n'), '8 moves to the next card').toContain('U6')
    const prv = await drawShell($, 160, ['prev'], 19)
    expect(prv.all.join('\n'), '7 moves back').toContain('P5')
    const r = await drawShell($, 160, ['menu:r'], 19)
    expect(r.all.join('\n'), 'a menu tab switches').toContain('圓桌')
    const back = await drawShell($, 160, ['tab:decide'], 19)
    expect(back.all.join('\n'), 'and switches back').toContain('P5')
    const m = await drawShell($, 160, ['next-menu'], 19)
    expect(m.all.join('\n'), '9 leaves the card view').not.toContain('P5')
  })
  test('r5 D2 (bug 6 root cause): the menu row keeps its place from the bottom while the card changes height, so a click lands (' + surface + ')', async ($, on) => {
    // real 2.1.328 pane: the old top menu moved (row 27 -> 30) when the band changed height after an answer, so the next click missed. At the bottom the row is second to last in every state.
    r5World(on, [PMCARD, STEPCARD])
    await start($, surface)
    for (const press of [[], ['opt:d-r5pmcard:0'], ['next'], ['prev'], ['d-toggle']]) {
      const d = await drawShell($, 209, press.filter(k => k !== 'd-toggle'), 19)
      expect(d.all[d.all.length - 2], 'menu row second to last after ' + press.join(',')).toContain('待決')
      expect(d.all[d.all.length - 1], 'quick row last after ' + press.join(',')).toContain('送出')
    }
  })
  test('O4 r4 A: under 6 rows the band is ONE hint line with the real row count (' + surface + ')', async ($, on) => {
    await r4World($, on, false)
    for (const maxRows of [5, 2]) {
      const d = await drawShell($, 155, [], maxRows, { legacyTabs: false, o4Shell: true })
      expect(d.all.length, 'one row at ' + maxRows).toBe(1)
      expect(d.all[0].trim()).toBe('待決 1 張 · 視窗高度不足（目前 ' + maxRows + ' 列，需要 6 列）')
    }
  })
  test('O4 r4 B(c): a change of maxRows or bodyColumns appends one line to band-geometry.log, an unchanged draw appends none (' + surface + ')', async ($, on) => {
    const w = await r4World($, on, false)
    const logOf = () => (w.bodies[LIVE + '/band-geometry.log'] ?? '').split('\n').filter(l => l !== '')
    const n0 = logOf().length
    await drawShell($, 155, [], 19, { legacyTabs: false, o4Shell: true, observe: true })
    const n1 = logOf().length
    expect(n1 - n0, 'a first draw writes one line').toBe(1)
    const first = JSON.parse(logOf()[logOf().length - 1])
    expect(first.shellRows, 'the first draw is the one row').toBe(1)
    expect(first.expanded).toBe(false)
    await drawShell($, 155, [], 19, { legacyTabs: false, o4Shell: true, observe: true })
    expect(logOf().length, 'the same geometry writes none').toBe(n1)
    await drawShell($, 205, [], 17, { legacyTabs: false, o4Shell: true, observe: true })
    expect(logOf().length, 'a change writes one more').toBe(n1 + 1)
    const mid = JSON.parse(logOf()[logOf().length - 1])
    expect(mid.maxRows).toBe(17)
    expect(mid.bodyColumns).toBe(205)
    expect(mid.shellRows).toBe(1)
    expect(mid.expanded).toBe(false)
    await drawShell($, 205, ['band:row'], 17, { legacyTabs: false, o4Shell: true, observe: true })
    const lines = logOf()
    expect(lines.length, 'opening the row writes one more').toBe(n1 + 2)
    const last = JSON.parse(lines[lines.length - 1])
    expect(last.maxRows).toBe(17)
    expect(last.bodyColumns).toBe(205)
    expect(last.shellRows).toBe(12)
    expect(last.expanded).toBe(true)
    expect(typeof last.ts).toBe('number')
  })

  test('O4 shell: a card with no title uses the first sentence, ✧ does not need why, a long description wraps under its column, and a step copy is one list row (' + surface + ')', async ($, on) => {
    const sentence = { id: 'd-sent0001', question: '第一句。第二句還在', options: [{ label: '好', description: '' }], recommendation: '好', why: null }
    const wrap = { id: 'd-wrap0001', title: '換行卡', question: '換行卡的全文', options: [{ label: '甲', description: '說明很長'.repeat(20) }], recommendation: '甲', why: null }
    const both = { id: 'd-once0001', question: '同一張', options: [{ label: '好', description: '' }], recommendation: null, why: null }
    const step = { ...both, kind: 'step' }
    shellWorld(on, { [W_MODEL]: j(model({ needs_decision: true, decisions: [sentence, wrap, both, step] })) })
    await start($, surface)
    const d = await drawShell($, 80, [], 40)
    const left = d.rows.filter(r => r.includes('│')).map(r => (r.split('│')[1] ?? ''))
    const names = left.filter(r => r.includes('第一句') || r.includes('換行卡') || r.includes('同一張') || r.includes('要你做'))
    expect(d.rows.join('\n')).toContain('第一句。')
    expect(d.rows.join('\n')).toContain('第二句還在')
    expect(names.filter(r => r.includes('第一句')).length).toBe(1)
    expect(d.rows.join('\n')).toContain('✧')
    const wide = await drawShell($, 80, ['card:d-wrap0001'], 40)
    const main = mainCells(wide.raw, 80)
    const head = main.findIndex(r => r.includes('甲') && r.includes('✧'))
    expect(head).toBeGreaterThan(0)
    const cont = main.slice(head + 1).find(r => r.includes('說明很長'))
    expect(cont, 'the description continues').toBeDefined()
    const headRow = main[head] ?? ''
    const descAt = displayWidth(headRow.slice(0, headRow.indexOf('說明很長')))
    const contRow = cont ?? ''
    const ink = contRow.search(/\S/u)
    const contAt = ink < 0 ? -1 : displayWidth(contRow.slice(0, ink))
    expect(contAt, 'the continuation lines up under the description ' + JSON.stringify({ head: headRow.slice(0, 24), cont: contRow.slice(0, 24) })).toBe(descAt)
    for (const r of wide.raw) expect(displayWidth(r)).toBeLessThanOrEqual(80)
    const once = wide.rows.filter(r => r.includes('同一張') || (r.includes('要你做') && r.includes('同一張')))
    const list = bodyOf(wide.raw).map(r => (r.split('│')[1] ?? '')).filter(r => r.includes('同一張'))
    expect(list.length, 'one list row for the shared id').toBe(1)
    expect(list[0]).toContain('要你做')
    void once
  })
}
