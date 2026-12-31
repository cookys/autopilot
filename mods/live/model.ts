// mods/live/model.ts — pure helpers for the live mod (plan P1c). No `$` in here: every file read, every clock
// read and every UI call stays in register.ts. Nothing in this file derives a number the producer already
// published: counts, cost, context, the progress numbers and the decision are copied from the envelope / context
// file / job model. The selections made here: the verdict word (a precedence over fields the producers already
// published), the project short name, the earliest start and the quietest stalled run.
// W3a: the per-session files (tasks, attention), the watcher sidecars (decisions, foreman, sources manifest) and the
// campaign progress receipts are parsed here too; every sidecar carries its scope and a scope that is not the one
// wanted is an absent file (same rule as checkEnvelope).
// TUI v2: every user-visible word is an id in locales/{en,zh-TW}.json, resolved through a `t` this file receives as a parameter
// (never imported as state), so tests call the layout with a fixed `t`. Glyphs, numbers, ids, paths, shas and commands stay literal.

import { T_EN } from './i18n.ts'
import type { T } from './i18n'
import type { FleetView } from './fleet'
import * as ui from './ui.ts' // the design system's builders; `ui.kv` etc. keep clear of this file's own legacy `kv` / `row`
import * as U from './ui.ts'
import { GLYPHS } from '../tux/glyphs.ts'
import { PALETTE } from '../tux/palette.ts'
import { cellWidth, displayWidth } from '../tux/width.ts'
import { STATES, carry, isStale, stateOf, ansiSpans, urlSpans } from './ui.ts'
import { ratioLevel, floorPercent, BAND_CONTRACT } from './band-contract.ts'
import { awaitingSteps } from './v74/awaiting-steps.ts' // the store's awaiting-card steps rule (the feed parse and the page draw share it)
import { cleanLookTarget } from './look-target.ts'
import type { LookTarget } from './look-target.ts'
import { normalizeAbs, gitdirOfGitFile, commonDirOfGitdir } from '../core/git-path.ts'
import { sortDecideCards } from './v74/contract.ts'
export { normalizeAbs, gitdirOfGitFile, commonDirOfGitdir }
export { BAND_CONTRACT }
export type { LookTarget }
const GS = GLYPHS.state
const GT = GLYPHS.structure
const GC = GLYPHS.chart
import type { Ctx as UiCtx, Column as UiColumn, FactId, FmtKind, ForgeSegment, Frag, LineKind, RunSubject, SegRole, Stated, TableListRow as UiTableListRow } from './ui'


// ---- the snapshot the tick builds and the band / pane draw (module state in register.ts) ----
export type LivePaneRow = {
  stall: boolean // the producer's own stall flag for this run (the Dispatch table draws it as the state)
  run_id: string
  role: string | null
  runner: string | null
  model: string | null
  started_at: string | null
  elapsed_s: number | null
  phase: string | null
  rc: number | null
  final_status: string | null
  probe_age_s: number | null
  ended_at: string | null
  // the producer's own end test (runs-watch computeCounts: phase exited, ended_at or final_status; an rc is an end too) and its own freshness test
  // (confirmed_live: alive === true and a probe no older than counts.fresh_bound_s). A row the producer never probed is not `fresh`, and a row that
  // ended without an rc and without a final_status is `ended` and not `fresh`, so it reads ◌ 已停 and never ◉ 執行中 (design plan §2.5, §3.3 run row 6)
  ended: boolean
  fresh: boolean
  starting: boolean
}

export type LiveGateRow = {
  phase: string | null
  generation: number | null
  verdict: string | null
  status: string | null
}

// one open owner question or operator step/look item (autopilot.decision/2 entry, as the job model or durable store carries it): the full context the owner needs without scrolling back
export type LiveDecision = {
  id: string | null; title: string | null; question: string; background: string | null; options: { label: string; description: string }[]
  recommendation: string | null; why: string | null; blocks: string | null; not_authorized: string | null; source: string | null; opened_at: string | null
  stale: boolean; age_s: number | null
  origin: string | null // `ask_user_question`: hooks/ask-decision.js opened it, the asker's own dialog answers it (the pane never does)
  orphaned: boolean // the asking session left no turn file: it ended (or crashed) without answering; the watcher derives it, the entry is never removed by it
  kind?: string | null // `decide` | `go` -> 要你決定; `step` | `look` -> 要你做或看
  attachments?: string[]
  look_target?: LookTarget | null
  operator_steps?: string[] // PM 01M8KBE3: open cards carry the owner's steps too (scripts/open-decision.js), drawn on the card
}

export const isStepCard = (d: LiveDecision): boolean => d.kind === 'step' || d.kind === 'look'

// `kind`, `fact`, `goto`, `group` and `ts` are stamped by the ui.ts components (the design system, project/plans/2026-10-13-live-pane-design-system.md §6.1); `kind` and
// `fact` are required: a line no component made does not type-check.
export type PaneLine = { toggle?: string; text: string; dim?: boolean; bold?: boolean; warn?: boolean; color?: ThemeKey; segs?: Seg[]; wrap?: boolean; hang?: number; kind: LineKind; fact: FactId; goto?: PaneTab; group?: string; ts?: number; field?: { key: string; placeholder: string; value: string }; bar?: true }
export type VerdictKind = 'decide' | 'stalled' | 'waiting' | 'running' | 'idle'
// P4: the sections are DATA, the tab builders turn them into lines (design plan §7). attention = a permission / question the session waits on; the notes say why a
// source has nothing to show (its writer is not wired); the rest is the source view as read.
export type PaneSections = {
  attention: AttentionView | null
  attentionNotWired: boolean
  tasks: TasksView | null
  tasksNote: 'todo_hint' | 'not_wired' | null // why `tasks` is null
  decisionsNotWired: boolean
  foreman: ForemanView | null
}
export const NO_SECTIONS: PaneSections = { attention: null, attentionNotWired: false, tasks: null, tasksNote: null, decisionsNotWired: false, foreman: null }

// The two band lines of an ok snapshot. Every ok band carries one of five words; the fifth, 待命, is the idle word.
export type BandView = {
  kind: VerdictKind
  key: ThemeKey
  why: string // the verdict's own reason, always set: the first item under 要你處理 when the verdict asks something of the owner, else the first row of 位置 (§2.2)
  verdictReason: string | null // the one-phrase reason the wide band draws after a 要你決定 / 疑似卡住 verdict (null for the other verdicts)
  mark: string
  verdict: string
  head: string // "<project> · <phase> · <elapsed> · " (the progress follows it)
  progress: string
  progressDim: boolean // no frozen denominator: 現況 adds 「沒有固定總數」 (§3.5, never `N*`)
  reason: string | null
  project: string // P7 Now tab row: verdict + project + elapsed; progress and phase are their own lines
  elapsed: string
  phase: string
  slots: Slot[] // P7: the one-line band's slots in priority order (width-independent; layoutBand applies the width table)
}

export type LiveSnapshot = {
  // ok | stale | unavailable | unreadable | no-pointer | no-project
  state: 'ok' | 'stale' | 'unavailable' | 'unreadable' | 'no-pointer' | 'no-project'
  // the exact band text (an ok snapshot: line 1, then the reason on its own line)
  text: string
  band: BandView | null // set for state ok only
  // the state text of a non-ok snapshot; for an ok one the legacy one-line "session / host / ctx" text (the pane draws the verdict header from `band` and `metrics`)
  header: string
  // the context figure of the global header (`22%`, `—`); the two spend figures come from `detail.spend` (undefined = a snapshot built without it)
  metrics?: { ctx: string }
  // what is awaited from the human, from the job model's decisions list, newest first ([] = nothing awaited)
  pending: LiveDecision[]
  // answered cards that still need the operator's own step (status awaiting_operator_action); drawn apart from `pending`, never counted as a question
  awaiting?: LiveAwaiting[]
  // answered cards whose dispatch the caller has not confirmed yet (status pending_dispatch); also never a question
  dispatching?: LiveAwaiting[]
  project_key: string | null
  root_run_id: string | null
  // page the Link in the pane points at (null until an envelope was found)
  link: string | null
  // pane data, copied from the envelope / the review job model; null = not published
  rows: LivePaneRow[] | null
  gates: LiveGateRow[] | null
  // W3a pane sections, text already built from the sources (empty = nothing to say)
  sections: PaneSections
  // P7d: plan-review state + latest code-review round of this project (null = none published)
  review: ReviewView | null
  published_at: string | null
  // a neutral line under the header when the snapshot's watcher has left (idle exit or another exit_reason) and nothing it read has changed; null = nothing to say
  watcher_note: string | null
  session_as_of: string | null
  host_as_of: string | null
  // P7: the facts the panel's tabs draw (null = the fact is not published: the tab says "no data")
  detail: PaneDetail
  // the last RECENT_MAX prompts of this session, each with its reply (null / [] = nothing available; undefined = a snapshot built without the tick)
  recent?: RecentGroup[] | null
  // what the session left running in the background: shell commands, Monitor watches, subagents (null / [] = none; undefined = no tick)
  activity?: ActivityItem[] | null
  // the logged-in Claude account and its rate-limit windows (undefined = no tick)
  account?: AccountSnap
}

// host_all_n and brain are MONEY (spend vs cap); tok holds the real token counts (no feed yet: undefined = unknown)
export type SpendView = { session: string; host_all: string; host_all_n: number | null; brain: number | null; tok?: { session: number | null; host: number | null } | null; cap: number | null; mode: string; hourly?: number[] | null }
export type PaneDetail = {
  counts: Counts | null // the envelope's dispatch counts (merged over the root set); null = not published
  stalled: number // stalled runs + a stalled foreman (the band's ⊘ count)
  now_ms: number | null
  project: string | null
  marker: MarkerView | null
  qc: QcView | null
  qc_at?: string | null
  stage: StageWalkView | null
  decisions: DecisionsView | null
  load_source: LoadSourceView | null
  residue: ResidueView | null
  spend: SpendView | null
}
export const NO_DETAIL: PaneDetail = { counts: null, stalled: 0, now_ms: null, project: null, marker: null, qc: null, stage: null, decisions: null, load_source: null, residue: null, spend: null }

// ---- the host-wide spend history (<live>/runs/spend-history.json, schema autopilot.spend-history/1) -> the Spend tab's hourly sparkline ----
export const SPEND_HISTORY_SCHEMA = 'autopilot.spend-history/1'
export const SPARK_BARS = GLYPHS.spark.join('')
const HOUR_MS = 3600 * 1000
export const SPEND_BUCKETS = 24
export type SpendSample = { ms: number; usd: number }
export function readSpendHistory(text: string | null): SpendSample[] | null {
  if (text === null) return null
  const parsed = parseJson(text)
  if (!parsed.ok || !isObject(parsed.value) || parsed.value.schema !== SPEND_HISTORY_SCHEMA || !Array.isArray(parsed.value.samples)) return null
  const out: SpendSample[] = []
  for (const x of parsed.value.samples) {
    if (!isObject(x) || typeof x.at !== 'string' || !finite(x.usd) || x.usd < 0) continue
    const ms = Date.parse(x.at)
    if (Number.isFinite(ms)) out.push({ ms, usd: x.usd })
  }
  return out.sort((a, b) => a.ms - b.ms)
}

// The last 24 hourly buckets (oldest first, the current hour last) of spend ADDED per hour. A sample's usd is the cumulative figure since the host's
// "today" began (scripts/lib/brain-spend.js sums UTC-day rows: its header, `todayPrefix` and `todaySpend`), but the rule here does not depend on where
// that boundary is: delta = cur >= prev ? cur - prev : cur, so a reset yields the new cumulative value, never a spike or a zero. A baseline more than
// 1 h older than the sample is unknown (a watcher gap): that sample adds no bar; the very first sample has no baseline and adds none. The delta lands
// in the bucket of the sample that shows it. Fewer than 2 samples inside the window -> null (no sparkline).
export const SPEND_BASELINE_MAX_MS = HOUR_MS
export function hourlySpend(samples: SpendSample[] | null, nowMs: number): number[] | null {
  if (samples === null) return null
  const endHour = Math.floor(nowMs / HOUR_MS)
  const startHour = endHour - (SPEND_BUCKETS - 1)
  const buckets: number[] = new Array(SPEND_BUCKETS).fill(0)
  let inWindow = 0
  samples.forEach((cur, i) => {
    const h = Math.floor(cur.ms / HOUR_MS)
    if (h < startHour || h > endHour) return
    inWindow += 1
    if (i === 0) return
    const prev = samples[i - 1]
    if (cur.ms - prev.ms > SPEND_BASELINE_MAX_MS) return
    buckets[h - startHour] += cur.usd >= prev.usd ? cur.usd - prev.usd : cur.usd
  })
  return inWindow >= 2 ? buckets : null
}

// `▁▂▃▄▅▆▇█`, one cell per bucket scaled to the peak; an all-zero window is a flat floor
export function sparkText(values: number[]): string {
  const peak = Math.max(...values)
  return values.map(v => SPARK_BARS[peak <= 0 ? 0 : Math.min(SPARK_BARS.length - 1, Math.round((v / peak) * (SPARK_BARS.length - 1)))]).join('')
}

export const SNAPSHOT_SCHEMA = 'autopilot.runs-live/1'
export const MODEL_SCHEMA = 'review-job-model/1'
export const POINTER_SCHEMA = 'autopilot.live-pointer/1'
export const DEFAULT_VALID_FOR_S = 180
export const TRACE_STALE_MIN = 5
export const TRACE_STALE_MS = TRACE_STALE_MIN * 60_000
export const CONTEXT_MAX_AGE_MS = 120000

export function liveAgeMs(live: Pick<LiveSnapshot, 'published_at'> | null, nowMs: number): number | null {
  if (live === null || typeof live.published_at !== 'string') return null
  const ms = Date.parse(live.published_at)
  return Number.isFinite(ms) ? Math.max(0, nowMs - ms) : null
}
export const DEFAULT_REVIEW_PORT = 8787
export const RUNS_HINT = 'autopilot status runs --watch'

export type Json = Record<string, unknown>

export const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)
export const isKey = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{16}$/.test(v)

// -> { ok, value }: ok false = not JSON (malformed), never throws.
export function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch (_e) {
    return { ok: false }
  }
}

// Same rule as src/status/runs-watch.js safeSegment: it names the per-root envelope file and the job directory.
export function safeSegment(value: string): string {
  return String(value).replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 96) || '_'
}

export function scopeKeyOf(projectKey: string, root: string | null): string {
  return root ? projectKey + '--' + safeSegment(root) : projectKey
}

export function hhmm(ms: number): string {
  const d = new Date(ms)
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0')
}

export const usd = (n: unknown): string => (typeof n === 'number' && Number.isFinite(n) ? '$' + n.toFixed(2) : '$—')

// Longest path-boundary prefix of `real` among the merged runs/paths maps; -> project_key | null.
export function longestPrefixKey(real: string, maps: Json[]): string | null {
  let best: { len: number; key: string } | null = null
  for (const map of maps) {
    for (const p of Object.keys(map)) {
      const entry = map[p]
      if (!isObject(entry) || !isKey(entry.project_key)) continue
      const base = p.length > 1 ? p.replace(/\/+$/, '') : p
      const hit = real === base || real.startsWith(base === '/' ? '/' : base + '/')
      if (hit && (best === null || base.length > best.len)) best = { len: base.length, key: entry.project_key }
    }
  }
  return best === null ? null : best.key
}

// moved: set on a stale envelope whose writer is gone and whose sources changed since the publish (see sourcesMoved)
export type EnvelopeCheck = { status: 'missing' | 'malformed' | 'fresh' | 'stale'; envelope: Json | null; moved?: boolean }

// The envelope's `sources` (src/status/runs-watch.js sourceFingerprint): one group per directory the snapshot was built from, narrowed to THIS project:
// { role, dir, dir_mtime_ms, suffix, match_field, match_value, files: [{ path, mtime_ms }] }. null = the envelope carries none (an older watcher, or one that did not
// know the project's identity yet): nothing can be said about change, so age alone keeps deciding.
export type SourceGroup = { role: string; dir: string; dir_mtime_ms: number | null; suffix: string; match_field: string; match_value: string; files: { path: string; mtime_ms: number | null }[] }
export function sourcesOf(env: Json): SourceGroup[] | null {
  if (!Array.isArray(env.sources) || env.sources.length === 0) return null
  const out: SourceGroup[] = []
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
  for (const g of env.sources) {
    if (!isObject(g) || typeof g.dir !== 'string' || !g.dir || typeof g.suffix !== 'string' || typeof g.match_field !== 'string' || typeof g.match_value !== 'string' || !g.match_field || !g.match_value || !Array.isArray(g.files)) return null
    const files: SourceGroup['files'] = []
    for (const f of g.files) {
      if (!isObject(f) || typeof f.path !== 'string' || !f.path) return null
      files.push({ path: f.path, mtime_ms: num(f.mtime_ms) })
    }
    out.push({ role: typeof g.role === 'string' ? g.role : '', dir: g.dir, dir_mtime_ms: num(g.dir_mtime_ms), suffix: g.suffix, match_field: g.match_field, match_value: g.match_value, files })
  }
  return out
}
// has this source moved since the watcher stat-ed it? `now` is the mtime now (null = absent). Newer, or present where it was absent, or gone where it was present.
export const sourceMoved = (recorded: number | null, now: number | null): boolean => (recorded === null ? now !== null : now === null || now > recorded)


// readEnvelope's contract (src/status/runs-watch.js): a wrong schema or a scope that is not the one wanted is a
// MISSING file; fresh depends on published_at alone, never on when the mod read the file.
export function checkEnvelope(text: string | null, want: { project_key: string; root_run_id: string | null }, nowMs: number): EnvelopeCheck {
  if (text === null) return { status: 'missing', envelope: null }
  const parsed = parseJson(text)
  if (!parsed.ok) return { status: 'malformed', envelope: null }
  const env = parsed.value
  if (!isObject(env) || env.schema !== SNAPSHOT_SCHEMA || !isObject(env.scope)) return { status: 'missing', envelope: null }
  const sameRoot = (typeof env.scope.root_run_id === 'string' ? env.scope.root_run_id : null) === want.root_run_id
  if (env.scope.project_key !== want.project_key || !sameRoot) return { status: 'missing', envelope: null }
  const publishedMs = typeof env.published_at === 'string' ? Date.parse(env.published_at) : NaN
  const validFor = typeof env.valid_for_s === 'number' && Number.isFinite(env.valid_for_s) ? env.valid_for_s : DEFAULT_VALID_FOR_S
  if (!Number.isFinite(publishedMs) || nowMs - publishedMs > validFor * 1000) return { status: 'stale', envelope: env }
  return { status: 'fresh', envelope: env }
}

const rowsOf = (env: Json): Json[] | null => (Array.isArray(env.runs) ? env.runs.filter(isObject) : null)
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const startedMs = (r: Json): number => Date.parse(String(r.started_at || r.fact_at || ''))

// the band's verdict mark and colour come from the design system's state table: the five owner-approved words map onto states (§3.2)
const VERDICT_MARK = Object.fromEntries((['decide', 'stalled', 'waiting', 'running', 'idle'] as const).map(k => {
  const st = STATES[stateOf('verdict', k).id]
  return [k, { mark: st.glyph, key: st.key }]
})) as Record<VerdictKind, { mark: string; key: ThemeKey | undefined }>
export const verdictOf = (kind: VerdictKind, t: T): { kind: VerdictKind; mark: string; word: string; key: ThemeKey | undefined } => ({ kind, mark: VERDICT_MARK[kind].mark, word: t('verdict.' + kind), key: VERDICT_MARK[kind].key })

// "<project>": the last directory of a normal repo's git common dir. Any other shape (bare repo, no prefix, a path
// inside .git, empty) falls back to the first 8 hex of the project key. Pure string work: never git, never a hash.
export function projectName(identity: unknown, projectKey: string): string {
  const fallback = projectKey.slice(0, 8)
  const PREFIX = 'git-common-dir:'
  if (typeof identity !== 'string' || !identity.startsWith(PREFIX)) return fallback
  const dir = identity.slice(PREFIX.length).replace(/\/+$/, '')
  if (!dir.endsWith('/.git')) return fallback
  const name = dir.slice(0, -'/.git'.length).split('/').pop()
  return name ? name : fallback
}

// "38m" / "2h14m" / "1d03h" (ui.dur, the one duration format): now minus the start of this piece of work; no start -> an em dash.
export function elapsedFrom(startMs: number | null, nowMs: number): string {
  if (startMs === null || !Number.isFinite(startMs) || !Number.isFinite(nowMs) || nowMs < startMs) return '—'
  const minutes = Math.floor((nowMs - startMs) / 60000) // the band's elapsed never shows seconds
  return minutes < 1 ? '0m' : ui.dur(minutes * 60000)
}

// the earliest start among the scope's runs (null: none has one)
export function earliestRunMs(env: Json): number | null {
  let earliest = Infinity
  for (const r of rowsOf(env) || []) {
    const ms = Date.parse(String(r.started_at || ''))
    if (Number.isFinite(ms) && ms < earliest) earliest = ms
  }
  return earliest === Infinity ? null : earliest
}

// "seconds ago" in the same shorthand as the band: 45s / 20m / 3h5m / 2d1h
export function ageText(s: number): string {
  if (!Number.isFinite(s) || s < 0) return '—'
  return ui.dur(s * 1000)
}

export type JobProgress = { frozen: boolean; percent: number | null; done: number | null; total: number | null }

// frozen: "62.5%（5/8）" (the percent as the job model published it). Not frozen: "3 done" with dim set, so 現況 names the missing total. No count: an em dash.
export function progressView(p: JobProgress | null, t: T = T_EN): { text: string; dim: boolean } {
  if (p === null) return { text: '—', dim: false }
  if (p.frozen && p.percent !== null && p.done !== null && p.total !== null) return { text: t('progress.frozen', { pct: p.percent, done: p.done, total: p.total }), dim: false }
  if (p.done !== null) return { text: t('progress.unfrozen', { n: p.done }), dim: true }
  return { text: '—', dim: false }
}

// The stalled rows are the ones the producer flagged (`stall: true`); the age is the producer's last_event_age_s.
export function stalledReason(env: Json, t: T = T_EN): string | null {
  const stalled = (rowsOf(env) || []).filter(r => r.stall === true)
  if (stalled.length === 0) return null
  const ages = stalled.map(r => r.last_event_age_s).filter(finite)
  if (ages.length === 0) return t('reason.stalled_count', { n: stalled.length })
  return t('reason.stalled_age', { m: Math.floor(Math.max(...ages) / 60) })
}

// ---- W3a: the sources the band and pane read besides the envelope and the job model ----
export const TASKS_SCHEMA = 'autopilot.session-tasks/1'
export const ATTENTION_SCHEMA = 'autopilot.attention/1'
export const TURN_SCHEMA = 'autopilot.session-turn/1'
export const TURN_EFFECTIVE_SCHEMA = 'autopilot.session-turn-effective/1'
export const DECISIONS_SCHEMA = 'autopilot.decisions-sidecar/1'
export const FOREMAN_SCHEMA = 'autopilot.foreman-activity/1'
export const SOURCES_SCHEMA = 'autopilot.sources/1'
export const LOAD_SOURCE_SCHEMA = 'autopilot.load-source/1'
export const NOT_WIRED_ID = 'nodata.not_wired'
export const TODO_TOOLS_ID = 'tasks.todo_hint'

// scripts/lib/live-state-dir.js sanitizeSessionId: every scalar outside [A-Za-z0-9_-] becomes one "_", first 64 scalars, empty -> unknown.
export function sanitizeSid(raw: string): string {
  if (raw.length === 0) return 'unknown'
  const kept = Array.from(raw).slice(0, 64).map(ch => (/^[A-Za-z0-9_-]$/.test(ch) ? ch : '_')).join('')
  return kept.length > 0 ? kept : 'unknown'
}

export type ScopeWant = { project_key: string; root_run_id: string | null }

// a sidecar names the scope it was built for; any other scope is an absent file (the checkEnvelope rule)
function scopeMatches(v: Json, want: ScopeWant): boolean {
  const s = v.scope
  if (!isObject(s)) return false
  const root = typeof s.root_run_id === 'string' && s.root_run_id ? s.root_run_id : null
  return s.project_key === want.project_key && root === want.root_run_id
}

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)

export type TasksView = {
  total: number; completed: number; in_progress: number
  current: string | null
  first_created_ms: number | null
  rows: { subject: string; status: string }[]
}

// <live>/tasks/<sid>.json (W1d). Counts are the writer's own (deleted tasks excluded there); another session's file is absent.
export function readTasks(text: string | null, sid: string): TasksView | null {
  if (text === null) return null
  const parsed = parseJson(text)
  if (!parsed.ok || !isObject(parsed.value) || parsed.value.schema !== TASKS_SCHEMA) return null
  const v = parsed.value
  if (typeof v.session_id === 'string' && v.session_id !== sid) return null
  const c = v.counts
  if (!isObject(c) || !isCount(c.total) || !isCount(c.completed) || !isCount(c.in_progress)) return null
  const first = typeof v.first_created_at === 'string' ? Date.parse(v.first_created_at) : NaN
  const rows = (Array.isArray(v.tasks) ? v.tasks : []).filter(isObject)
    .map(t => ({ subject: str(t.subject) || '—', status: str(t.status) || 'pending' }))
    .filter(t => t.status !== 'deleted')
  return {
    total: c.total, completed: c.completed, in_progress: c.in_progress,
    current: isObject(v.current) ? str(v.current.subject) : null,
    first_created_ms: Number.isFinite(first) ? first : null,
    rows,
  }
}

export type AttentionView = { kind: 'permission' | 'question' | 'idle'; summary: string; since_ms: number | null }

// <live>/attention/<sid>.json (W1e): present only while the session waits. A file of another session / schema is absent.
export function readAttention(text: string | null, sid: string): AttentionView | null {
  if (text === null) return null
  const parsed = parseJson(text)
  if (!parsed.ok || !isObject(parsed.value) || parsed.value.schema !== ATTENTION_SCHEMA) return null
  const v = parsed.value
  if (typeof v.session_id === 'string' && v.session_id !== sid) return null
  const kind = v.kind
  if (kind !== 'permission' && kind !== 'question' && kind !== 'idle') return null
  const since = typeof v.since === 'string' ? Date.parse(v.since) : NaN
  return { kind, summary: str(v.summary) || '', since_ms: Number.isFinite(since) ? since : null }
}

export type TurnView = { state: 'active' | 'ended'; since_ms: number | null }
// the session marker's TTL (scripts/session-mode.js DEFAULT_TTL_HOURS): a turn file older than that is a crashed session's leftover
export const TURN_TTL_MS = 24 * 3600 * 1000

// <live>/turn/<sid>.json (TURN): active while a prompt is being worked, ended after Stop. Another session / schema, no `since`
// that parses, or one older than the marker TTL is absent (stale).
// effectiveText = <live>/turn-effective/<sid>.json (GATEFIX2, watcher-owned): an Escape interrupt fires no Stop, so the watcher reads it
// from the transcript and publishes `ended` for ONE turn (its `turn_since`). It ends an `active` turn only while the turn file's `since`
// is that same value, so a newer UserPromptSubmit wins at once. Anything unreadable / foreign leaves the turn as the hook wrote it.
export function readTurn(text: string | null, sid: string, nowMs: number, effectiveText: string | null = null): TurnView | null {
  if (text === null) return null
  const parsed = parseJson(text)
  if (!parsed.ok || !isObject(parsed.value) || parsed.value.schema !== TURN_SCHEMA) return null
  const v = parsed.value
  if (typeof v.session_id === 'string' && v.session_id !== sid) return null
  if (v.state !== 'active' && v.state !== 'ended') return null
  const since = typeof v.since === 'string' ? Date.parse(v.since) : NaN
  if (!Number.isFinite(since) || nowMs - since > TURN_TTL_MS) return null
  if (v.state === 'active' && effectiveText !== null) {
    const eff = parseJson(effectiveText)
    if (eff.ok && isObject(eff.value) && eff.value.schema === TURN_EFFECTIVE_SCHEMA && eff.value.state === 'ended'
      && (typeof eff.value.session_id !== 'string' || eff.value.session_id === sid) && eff.value.turn_since === v.since) return { state: 'ended', since_ms: since }
  }
  return { state: v.state, since_ms: since }
}

export type Manifest = Record<string, { installed: boolean; enabled: boolean } | undefined>

// autopilot.sources/1 (WATCH-A): sidecar `<live>/runs/sources/<scope_key>.json`, or the job model's own copy.
export function readManifest(value: unknown, want: ScopeWant): Manifest | null {
  if (!isObject(value) || value.schema !== SOURCES_SCHEMA || !isObject(value.sources) || !scopeMatches(value, want)) return null
  const out: Manifest = {}
  for (const k of Object.keys(value.sources)) {
    const e = value.sources[k]
    if (isObject(e) && typeof e.installed === 'boolean' && typeof e.enabled === 'boolean') out[k] = { installed: e.installed, enabled: e.enabled }
  }
  return out
}

// The producer (scripts/render-review-page.js) writes a task-sourced phase as the zh-only `做：<subject>`. Strip that prefix and re-prefix from the locale table so an en session never shows Chinese.
const TASK_PHASE_PREFIX = '做：'
function phaseText(ph: { label: string; source: string | null }, t: T): string {
  return ph.source === 'task' && ph.label.startsWith(TASK_PHASE_PREFIX) ? t('phase.task', { subject: ph.label.slice(TASK_PHASE_PREFIX.length) }) : ph.label
}

// true / false = the writer is / is not installed AND enabled; null = no manifest, or it does not name this source
export function liveSource(m: Manifest | null, name: string): boolean | null {
  if (m === null) return null
  const e = m[name]
  return e === undefined ? null : e.installed && e.enabled
}

// the manifest says none of these writers is live (every one is named, and every one is off)
export function notWired(m: Manifest | null, names: string[]): boolean {
  return names.every(n => liveSource(m, n) === false)
}

export type DecisionRow = { round: number | null; decision: string; irreversible: boolean; writer: string | null; decision_id: string | null; source: string | null; root: string | null; at?: string | null }
export type LadderView = { rung: string; at: string }
export type DecisionsView = { rows: DecisionRow[]; count: number; irreversible: number; writers: string[]; undocumented: number; identity: string | null; root: string | null; ladder: LadderView | null }

// <live>/runs/<scope_key>.decisions.json (WATCH-B). The counts are the publisher's own.
export function readDecisions(text: string | null, want: ScopeWant): DecisionsView | null {
  if (text === null) return null
  const parsed = parseJson(text)
  if (!parsed.ok || !isObject(parsed.value) || parsed.value.schema !== DECISIONS_SCHEMA || !scopeMatches(parsed.value, want)) return null
  const v = parsed.value
  if (!isCount(v.count) || !isCount(v.irreversible_count) || !isCount(v.undocumented_dispatches) || !Array.isArray(v.writers_wired)) return null
  const rows = (Array.isArray(v.rows) ? v.rows : []).filter(isObject).map(r => ({
    round: Number.isInteger(r.round) ? (r.round as number) : null,
    decision: str(r.decision) || '—',
    irreversible: r.irreversible === true,
    writer: str(r.writer), decision_id: str(r.decision_id), source: str(r.source), root: want.root_run_id,
    at: typeof r.at === 'string' && Number.isFinite(Date.parse(r.at)) ? r.at : null, // kept for ordering: roots are concatenated, so position is not time across roots
  }))
  const scope = v.scope as Json
  return {
    rows, count: v.count, irreversible: v.irreversible_count, writers: v.writers_wired.filter((w): w is string => typeof w === 'string'),
    undocumented: v.undocumented_dispatches, identity: str(scope.repo_identity), root: want.root_run_id,
    ladder: readLadder(v.ladder),
  }
}

// D2: the latest unknown-escalation rung the sidecar publishes (`{ rung: "U0".."U5", at }`); anything else is no ladder.
export function readLadder(v: unknown): LadderView | null {
  if (!isObject(v) || typeof v.rung !== 'string' || !/^U[0-5]$/.test(v.rung) || typeof v.at !== 'string' || !Number.isFinite(Date.parse(v.at))) return null
  return { rung: v.rung, at: v.at }
}

// ---- P1W SCOPE: one session, several roots (the marker's job root + the campaigns it launched) ----
// The band reads every root of the set and merges. Live counts, stall rows and proxy decisions are summed; the frozen
// progress and the phase come from the NEWEST campaign root that has them (campaign roots are ordered oldest -> newest).

// base's scope / sessions / host cost, every fresh envelope's runs concatenated and counts summed (an envelope with no
// readable counts adds none; when no envelope has counts the base's are kept).
export function mergeEnvelopes(base: Json, others: Json[]): Json {
  if (others.length === 0) return base
  const all = [base, ...others]
  const runs: Json[] = []
  let sum: Counts | null = null
  for (const env of all) {
    runs.push(...(rowsOf(env) || []))
    const c = countsOf(env)
    if (c !== null) sum = sum === null ? { ...c } : { confirmed_live: sum.confirmed_live + c.confirmed_live, exited: sum.exited + c.exited, unknown: sum.unknown + c.unknown }
  }
  const merged: Json = { ...base, runs }
  if (sum !== null) merged.counts = { ...(isObject(base.counts) ? base.counts : {}), ...sum }
  return merged
}

const isFrozenProgress = (p: JobProgress | null): p is JobProgress => p !== null && p.frozen && p.done !== null && p.total !== null

// primary = the marker root's job model (or null), campaigns = the campaign roots' job models, oldest -> newest (absent ones left out).
// Acceptance, gates and sources come from the primary (else the newest campaign); a decision awaited under ANY root is awaited;
// progress = the newest campaign's frozen progress, phase = the newest campaign's phase, each falling back to the base's own.
const sortLiveDecisions = (list: readonly LiveDecision[], nowMs: number): LiveDecision[] =>
  sortDecideCards(list.map(d => {
    const ms = d.opened_at === null ? NaN : Date.parse(d.opened_at)
    return { d, ...(Number.isFinite(ms) ? { openedAtMs: ms } : {}) }
  }), nowMs).map(x => x.d)
export function mergeJobModels(primary: JobModel | null, campaigns: JobModel[], nowMs = 0): JobModel | null {
  const newestFirst = [...campaigns].reverse()
  const base: JobModel | null = primary !== null ? primary : (newestFirst[0] ?? null)
  if (base === null) return null
  const all = primary !== null ? [primary, ...campaigns] : campaigns
  const asking = all.find(m => m.needs_decision)
  const frozen = newestFirst.find(m => isFrozenProgress(m.progress))
  const phased = newestFirst.find(m => m.phase !== null)
  return {
    ...base,
    needs_decision: asking !== undefined,
    // One id shows once per kind. A step/look copy of the same id is kept beside the decision so the shell can mark that one list row 要你做.
    decisions: sortLiveDecisions(all.flatMap(m => m.decisions).filter((d, i, a) => d.id === null || a.findIndex(x => x.id === d.id && isStepCard(x) === isStepCard(d)) === i), nowMs),
    awaiting_operator: all.flatMap(m => m.awaiting_operator ?? []).filter((d, i, a) => d.id === null || a.findIndex(x => x.id === d.id) === i),
    pending_dispatch: all.flatMap(m => m.pending_dispatch ?? []).filter((d, i, a) => d.id === null || a.findIndex(x => x.id === d.id) === i),
    conclusion: asking !== undefined ? asking.conclusion : base.conclusion,
    progress: frozen !== undefined ? frozen.progress : base.progress,
    phase: phased !== undefined ? phased.phase : base.phase,
  }
}

export function mergeDecisions(views: DecisionsView[]): DecisionsView | null {
  const first = views[0]
  if (first === undefined) return null
  if (views.length === 1) return first
  const writers: string[] = []
  for (const v of views) for (const w of v.writers) if (!writers.includes(w)) writers.push(w)
  return {
    rows: views.flatMap(v => v.rows),
    count: views.reduce((n, v) => n + v.count, 0),
    irreversible: views.reduce((n, v) => n + v.irreversible, 0),
    writers,
    undocumented: views.reduce((n, v) => n + v.undocumented, 0),
    identity: views.map(v => v.identity).find(i => i !== null) || null,
    root: first.root,
    ladder: views.map(v => v.ladder).filter((l): l is LadderView => l !== null).sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0] ?? null,
  }
}

export type ForemanView = {
  binding: string
  agents: { id: string; description: string | null; label: string | null; at_ms: number | null; age_s: number | null; stale: boolean; stamped: boolean; ended: boolean }[]
  stage: string | null; stage_source: string | null; stage_at_ms: number | null; stage_age_s: number | null
}

// <live>/runs/<scope_key>.foreman.json (WATCH-B): liveness ages only, never a verdict. Absent file = not wired.
export function readForeman(text: string | null, want: ScopeWant): ForemanView | null {
  if (text === null) return null
  const parsed = parseJson(text)
  if (!parsed.ok || !isObject(parsed.value) || parsed.value.schema !== FOREMAN_SCHEMA || !scopeMatches(parsed.value, want)) return null
  const v = parsed.value
  const ms = (x: unknown): number | null => { const n = typeof x === 'string' ? Date.parse(x) : NaN; return Number.isFinite(n) ? n : null }
  const agents = (Array.isArray(v.agents) ? v.agents : []).filter(isObject).map(a => ({
    id: str(a.agent_id) || '?', description: str(a.description), label: str(a.label),
    at_ms: ms(a.last_activity_at), age_s: finite(a.age_s) ? a.age_s : null, stale: a.stale === true,
    stamped: a.stamped === true, ended: ms(a.ended_at) !== null,
  }))
  return {
    binding: str(v.binding) || 'session', agents,
    stage: str(v.stage), stage_source: str(v.stage_source), stage_at_ms: ms(v.stage_at), stage_age_s: finite(v.stage_age_s) ? v.stage_age_s : null,
  }
}

export const QC_SCHEMA = 'autopilot.qc-status/1'
export type QcView = { state: 'ok' | 'owed' | 'not_needed' | 'unknown'; range: string | null; protected_files_count: number; evidence: 'trailer' | 'artifact' | null }

// Extract timestamp (at / checked_at / updated_at) from a valid qc fact into detail.qc_at without altering readQc's 4-key P7c shape.
export function readQcAt(text: string | null, want: ScopeWant): string | null {
  if (text === null) return null
  const parsed = parseJson(text)
  if (!parsed.ok || !isObject(parsed.value) || parsed.value.schema !== QC_SCHEMA || !scopeMatches(parsed.value, { project_key: want.project_key, root_run_id: null })) return null
  const v = parsed.value
  if (v.state !== 'ok' && v.state !== 'owed' && v.state !== 'not_needed' && v.state !== 'unknown') return null
  return str(v.at) ?? str(v.checked_at) ?? str(v.updated_at)
}

// <live>/runs/<project_key>.qc.json (stage-graph P7c): the pre-push qc-gate decision for HEAD vs its upstream, re-derived by the watcher
// (scripts/qc-evidence-status.js). Absent / foreign scope / unknown state = null (nothing to say).
export function readQc(text: string | null, want: ScopeWant): QcView | null {
  if (text === null) return null
  const parsed = parseJson(text)
  if (!parsed.ok || !isObject(parsed.value) || parsed.value.schema !== QC_SCHEMA || !scopeMatches(parsed.value, { project_key: want.project_key, root_run_id: null })) return null
  const v = parsed.value
  if (v.state !== 'ok' && v.state !== 'owed' && v.state !== 'not_needed' && v.state !== 'unknown') return null
  return {
    state: v.state, range: str(v.range), protected_files_count: isCount(v.protected_files_count) ? v.protected_files_count : 0,
    evidence: v.evidence === 'trailer' || v.evidence === 'artifact' ? v.evidence : null,
  }
}

// the review-slot chip: `QC✓` (evidence present), `QC⏶` (protected diff, no evidence: it awaits a person); nothing owed or unknown = no chip
export function qcChip(q: QcView | null, t: T = T_EN): string | null {
  if (q === null) return null
  const label = t('band.qc')
  return q.state === 'ok' ? label + ui.CHIP_MARK + GS.done : q.state === 'owed' ? label + ui.CHIP_MARK + GS.need_you : null
}

// `git-common-dir:<abs path>` -> the path (only an absolute one); anything else -> null
export function commonDirOf(identity: unknown): string | null {
  if (typeof identity !== 'string' || !identity.startsWith('git-common-dir:')) return null
  const dir = identity.slice('git-common-dir:'.length).replace(/\/+$/, '')
  return dir.startsWith('/') && !dir.split('/').includes('..') ? dir : null
}

// the same root-name rule as src/status/work-order-progress.js: a root names a directory, so it must be a plain segment
export const isPlainRoot = (root: string): boolean => /^[A-Za-z0-9._-]+$/.test(root) && root !== '.' && root !== '..'

// Earliest `issued_at` of the controller progress receipts bound to `root` (W1a's binding rule: the receipt's own
// root_run_id equals the root; a work-order file whose own top-level root_run_id is present and different is unbound).
export function earliestReceiptMs(texts: string[], root: string): number | null {
  let best = Infinity
  for (const text of texts) {
    const parsed = parseJson(text)
    if (!parsed.ok || !isObject(parsed.value)) continue
    const file = parsed.value
    if (typeof file.root_run_id === 'string' && file.root_run_id !== root) continue
    const list = isObject(file.controller) && Array.isArray(file.controller.progress_receipts) ? file.controller.progress_receipts : []
    for (const r of list) {
      if (!isObject(r) || r.artifact_type !== 'controller_progress_receipt' || r.root_run_id !== root) continue
      const ms = typeof r.issued_at === 'string' ? Date.parse(r.issued_at) : NaN
      if (Number.isFinite(ms) && ms < best) best = ms
    }
  }
  return best === Infinity ? null : best
}

// Start of this piece of work, chosen by campaign-vs-session, not by "has a root" (every plain session carries a root since
// PLAINROOT): the earliest bound progress receipt (a campaign has one; a session never does), else the tasks file's
// first_created_at, else the marker's started_at, else the earliest run, else null (shown as an em dash).
export function startMsOf(root: string | null, env: Json, tasks: TasksView | null, markerStartedAt: unknown, receiptMs: number | null): number | null {
  if (root !== null && receiptMs !== null) return receiptMs
  if (tasks !== null && tasks.first_created_ms !== null) return tasks.first_created_ms
  const m = typeof markerStartedAt === 'string' ? Date.parse(markerStartedAt) : NaN
  return Number.isFinite(m) ? m : earliestRunMs(env)
}

// P7b: <live>/load-source.json (machine-wide, not scope-bound): which copy of the plugin Claude Code loads. Watcher-published
// (src/status/load-source.js); an absent / foreign-schema file reads as null (= no chip).
export type LoadSourceView = {
  plugin_version: string | null
  source: string // "dev" | "cache:<semver>" | "unknown"
  marketplace: string
  marketplace_path: string | null
  behind_upstream: number | null
  flags: string[]
  stale_cache_dirs: { dir: string; in_use_pids: string[]; alive: string[] }[]
  at?: string | null
}
export function readLoadSource(text: string | null): LoadSourceView | null {
  if (text === null) return null
  const parsed = parseJson(text)
  if (!parsed.ok || !isObject(parsed.value) || parsed.value.schema !== LOAD_SOURCE_SCHEMA) return null
  const v = parsed.value
  const strs = (x: unknown): string[] => (Array.isArray(x) ? x.filter((y): y is string => typeof y === 'string') : [])
  const lsAt = str(v.at) ?? str(v.updated_at) ?? str(v.written_at)
  return {
    plugin_version: str(v.plugin_version), source: str(v.source) || 'unknown', marketplace: str(v.marketplace) || 'missing', marketplace_path: str(v.marketplace_path),
    behind_upstream: finite(v.behind_upstream) && Number.isInteger(v.behind_upstream) && v.behind_upstream >= 0 ? v.behind_upstream : null,
    flags: strs(v.flags),
    stale_cache_dirs: (Array.isArray(v.stale_cache_dirs) ? v.stale_cache_dirs : []).filter(isObject).map(d => ({ dir: str(d.dir) || '?', in_use_pids: strs(d.in_use_pids), alive: strs(d.alive) })),
    ...(lsAt === null ? {} : { at: lsAt }),
  }
}

// Narrow the watcher's conservative source with the session's own claude pid when the caller has one: a pid listed in a cache
// dir's .in_use means THIS session loaded that copy; a pid listed in none means it loaded no cache copy (dev when the dev link
// is sound, else unknown). How the mod learns its claude pid is [unverified]; register.ts passes null today, which keeps the
// watcher's any-alive-pid reading.
export function loadSourceFor(v: LoadSourceView, sessionPid: number | string | null): string {
  if (sessionPid === null) return v.source
  const pid = String(sessionPid)
  for (const d of v.stale_cache_dirs) {
    if (d.in_use_pids.includes(pid)) return 'cache:' + (d.dir.split('/').filter(x => x !== '').pop() || '?')
  }
  if (!v.source.startsWith('cache:')) return v.source
  return v.flags.includes('dev_link_missing_or_stale') ? 'unknown' : 'dev'
}

// The hygiene slot's load-source chip: `dev` / `dev ↓3` (behind upstream by 3), `dev ⏶` (the marketplace is not this repo's directory),
// `cache 2.36.36 ⏶` (a stale cache copy is what loads), `src ? ⏶` (unknown). warn = the chip carries ⏶ (the renderer picks the warning colour).
export function hygieneChip(v: LoadSourceView | null, sessionPid: number | string | null = null, t: T = T_EN): { text: string; warn: boolean } | null {
  if (v === null) return null
  const src = loadSourceFor(v, sessionPid)
  const marketplaceBad = v.flags.includes('marketplace_not_directory') || v.flags.includes('marketplace_not_this_repo')
  if (src.startsWith('cache:')) return { text: t('band.src_cache') + ' ' + src.slice('cache:'.length) + ' ' + GS.need_you, warn: true }
  if (src === 'dev') {
    const behind = v.behind_upstream !== null && v.behind_upstream > 0 ? ui.CHIP_LEAD + GT.behind + ui.CHIP_MARK + v.behind_upstream : ''
    return { text: t('band.src_dev') + behind + (marketplaceBad ? ' ' + GS.need_you : ''), warn: marketplaceBad }
  }
  return { text: t('band.src_unknown') + ' ' + GS.unknown + ui.CHIP_MARK + GS.need_you, warn: true }
}

export type Sources = {
  tasks: TasksView | null
  attention: AttentionView | null
  turn: TurnView | null
  decisions: DecisionsView | null
  manifest: Manifest | null
  foreman: ForemanView | null
  loadSource?: LoadSourceView | null
  marker?: MarkerView | null
  review?: ReviewView | null
  qc?: QcView | null
  residue?: ResidueView | null
  stage?: StageWalkView | null
  quota?: readonly QuotaWindow[] | null
  startMs: number | null
}
export const NO_SOURCES: Sources = { tasks: null, attention: null, turn: null, decisions: null, manifest: null, foreman: null, startMs: null }

// P1W FOREMAN: a background foreman (a native subagent) leaves no manifest, task or turn behind, so its tool-call stamp is the only
// sign it works. THE one stall bound: the same 180 s the dispatch stall uses (scripts/dispatch-status.js DEFAULT_STALL_SECS).
export const FOREMAN_STALL_S = 180
export type ForemanNow = { fresh: { name: string; age_s: number } | null; stalled: { age_s: number } | null }
// Agents of the session that wrote a stamp, not ended (SubagentStop) and not older than the marker TTL. Un-ended and quiet under the
// bound = fresh (the freshest one is named); un-ended and quiet at/over it = stalled (the quietest one sets the age).
export function foremanNow(f: ForemanView | null, nowMs: number): ForemanNow {
  const out: ForemanNow = { fresh: null, stalled: null }
  if (f === null) return out
  for (const a of f.agents) {
    if (!a.stamped || a.ended || a.at_ms === null) continue
    const ageMs = nowMs - a.at_ms
    if (ageMs > TURN_TTL_MS) continue
    const age_s = Math.max(0, Math.floor(ageMs / 1000))
    if (age_s < FOREMAN_STALL_S) {
      if (out.fresh === null || age_s < out.fresh.age_s) out.fresh = { name: a.description || a.label || a.id, age_s }
    } else if (out.stalled === null || age_s > out.stalled.age_s) out.stalled = { age_s }
  }
  return out
}

// the band's ⊘ count: the producer's stalled runs plus a stalled foreman
export function stalledCount(env: Json, foreman: ForemanView | null, nowMs: number): number {
  return (rowsOf(env) || []).filter(r => r.stall === true).length + (foremanNow(foreman, nowMs).stalled !== null ? 1 : 0)
}

const waitingMinutes = (sinceMs: number | null, nowMs: number): number | null => (sinceMs === null ? null : Math.max(0, Math.floor((nowMs - sinceMs) / 60000)))

// what the human is being waited on for, from the attention file (permission / question only)
export function attentionReason(a: AttentionView, nowMs: number, t: T = T_EN): string {
  const n = waitingMinutes(a.since_ms, nowMs)
  return t((a.kind === 'permission' ? 'reason.permission' : 'reason.question') + (n === null ? '' : '_waited'), { summary: a.summary, n: n === null ? 0 : n })
}

// 「（已等 N 天）」: only the model's stale flag, only when a whole day has passed. 「（提問的 session 已結束）」: only the model's orphaned flag (the asker is gone,
// nobody is waiting on this any more); the entry stays listed, closing it is the owner's `open-decision.js close --id`
export function staleSuffix(d: LiveDecision | null, t: T = T_EN): string {
  if (d === null) return ''
  const orphan = d.orphaned ? t('decision.orphaned') : ''
  if (!d.stale || d.age_s === null || d.age_s < 86400) return orphan
  return t('decision.stale_days', { d: Math.floor(d.age_s / 86400) }) + orphan
}

// 僅自動裁決, worded from the writers the sidecar says are wired; next-pick is the depth-0 writer
export function writersLabel(writers: string[], t: T = T_EN): string | null {
  if (writers.includes('next-pick')) return null
  return writers.length === 0 ? t('proxy.writers_none') : t('proxy.writers_only', { writers: writers.join(t('sep.list')) })
}

// band line 2 tail: the proxy decisions (only when non-zero) and the dispatches nobody wrote down
export function proxySegments(d: DecisionsView | null, t: T = T_EN): string[] {
  if (d === null) return []
  const out: string[] = []
  if (d.count > 0) {
    out.push(t('proxy.decided', { n: d.count, irr: d.irreversible }))
    const label = writersLabel(d.writers, t)
    if (label !== null) out.push(label)
  }
  if (d.undocumented > 0) out.push(t('proxy.undocumented', { n: d.undocumented }))
  return out
}

// Precedence: 1 needs a decision (attention permission / question, or an open decision), 2 stalled (a dispatch run, or an un-ended foreman quiet >= FOREMAN_STALL_S), 3 complete and
// waiting acceptance (frozen progress done = total, or every session task completed; NO live run in scope and no un-ended fresh foreman), 4 running
// (a live run, a fresh foreman, a session task in progress, or an active turn), 5 idle (the turn ended: nothing live, no task in progress).
export function bandView(env: Json, jobModel: JobModel | null, projectKey: string, nowMs: number, src: Sources = NO_SOURCES, t: T = T_EN): BandView {
  const counts = countsOf(env)
  const progress = jobModel === null ? null : jobModel.progress
  const stalled = stalledReason(env, t)
  const noneLive = counts !== null && counts.confirmed_live === 0
  const undecided = jobModel === null || (jobModel.acceptance !== 'accepted' && jobModel.acceptance !== 'rejected')
  const frozenDone = progress !== null && progress.frozen && progress.done !== null && progress.total !== null && progress.done === progress.total
  const tasksDone = src.tasks !== null && src.tasks.total > 0 && src.tasks.completed === src.tasks.total
  const fm = foremanNow(src.foreman, nowMs)
  const waiting = noneLive && undecided && ((frozenDone && jobModel !== null) || tasksDone) && fm.fresh === null
  const taskRunning = src.tasks !== null && src.tasks.in_progress > 0
  const turnActive = src.turn !== null && src.turn.state === 'active'
  const awaiting = src.attention !== null && src.attention.kind !== 'idle' ? src.attention : null
  let kind: VerdictKind
  let reason: string | null = null
  if (awaiting !== null || (jobModel !== null && jobModel.needs_decision)) {
    kind = 'decide'
    if (awaiting !== null) reason = attentionReason(awaiting, nowMs, t)
    else if (jobModel !== null && jobModel.decisions.length > 0) reason = jobModel.decisions[0].question + staleSuffix(jobModel.decisions[0], t)
    else reason = (jobModel !== null && jobModel.conclusion) || t('reason.decide_fallback')
  } else if (stalled !== null) {
    kind = 'stalled'
    reason = stalled
  } else if (fm.stalled !== null) {
    kind = 'stalled'
    reason = t('reason.foreman_stalled', { m: Math.floor(fm.stalled.age_s / 60) })
  } else if (waiting) {
    kind = 'waiting'
    reason = frozenDone ? t('reason.waiting_verdict') : t('reason.waiting_tasks', { done: (src.tasks as TasksView).completed, total: (src.tasks as TasksView).total })
  } else if ((counts !== null && counts.confirmed_live > 0) || fm.fresh !== null || taskRunning || turnActive) {
    // GATEFIX / TURN: a live run, a session task in progress, or an active turn (the session is mid-work); the live run names itself first, then the task.
    kind = 'running'
    reason = counts !== null && counts.confirmed_live > 0
      ? t('reason.running_dispatch', { n: counts.confirmed_live })
      : fm.fresh !== null
        ? t('reason.running_foreman', { name: fm.fresh.name, m: Math.floor(fm.fresh.age_s / 60) })
      : taskRunning
        ? (src.tasks !== null && src.tasks.current ? t('reason.running_task', { what: src.tasks.current }) : t('reason.running_tasks', { n: (src.tasks as TasksView).in_progress }))
        : (() => { const n = waitingMinutes((src.turn as TurnView).since_ms, nowMs); return n === null ? t('reason.running_turn') : t('reason.running_turn_min', { n }) })()
  } else {
    kind = 'idle'
    reason = t('reason.idle')
    if (src.attention !== null && src.attention.kind === 'idle') {
      const n = waitingMinutes(src.attention.since_ms, nowMs)
      if (n !== null) reason += ' · ' + t('reason.idle_hold', { n })
    }
  }
  const pick = verdictOf(kind, t)
  const tail = proxySegments(src.decisions, t)
  const line2 = [reason, ...tail].join(' · ')
  const identity = isObject(env.scope) ? env.scope.repo_identity : null
  // the phase is the job model's `phase.label` (campaign > receipt > marker stage `size·level ▸ stage` + `unit k/N` (the producer's format, scripts/render-review-page.js; tabs.ts and ui.hasStageArrow read that `▸`; it is never drawn into the band, whose position slot reads `size·level·stage`) > task in progress > deliverable); absent / malformed: an em dash, never the process phase.
  // No writer of a stage live per the sources manifest: 來源未接 (a phase the model really carries is shown whatever the manifest says).
  const phase = jobModel !== null && jobModel.phase !== null ? phaseText(jobModel.phase, t) : notWired(src.manifest, ['stage', 'progress', 'task_status_input']) ? t(NOT_WIRED_ID) : '—'
  let prog = progressView(progress, t)
  if (prog.text === '—') {
    if (src.tasks !== null && src.tasks.total > 0) prog = { text: t('progress.unfrozen', { n: src.tasks.completed }), dim: true } // task counts have no frozen denominator
    else if (notWired(src.manifest, ['progress', 'tasks'])) prog = { text: t(NOT_WIRED_ID), dim: false }
  }
  const stalledN = (rowsOf(env) || []).filter(r => r.stall === true).length + (fm.stalled !== null ? 1 : 0)
  const slots = bandSlots({
    verdict: pick, marker: src.marker ?? null, live: counts === null ? 0 : counts.confirmed_live, stalled: stalledN, review: src.review ?? null, qc: src.qc ?? null,
    decisions: src.decisions, spend: spendOf(env), loadSource: src.loadSource ?? null, residue: src.residue ?? null, stage: src.stage ?? null, quota: src.quota ?? null, nowMs,
    reason: kind === 'decide' || kind === 'stalled' ? reason : null,
  }, t)
  return {
    kind,
    key: pick.key,
    why: reason ?? '',
    verdictReason: kind === 'decide' || kind === 'stalled' ? reason : null,
    mark: pick.mark,
    verdict: pick.word,
    head: projectName(identity, projectKey) + ' · ' + phase + ' · ' + elapsedFrom(src.startMs, nowMs) + ' · ',
    progress: prog.text,
    progressDim: prog.dim,
    reason: line2,
    project: projectName(identity, projectKey),
    elapsed: elapsedFrom(src.startMs, nowMs),
    phase,
    slots,
  }
}

export function bandLine1(v: BandView): string {
  return v.mark + ' ' + v.verdict + ' ' + v.head + v.progress
}

export function sessionUsd(env: Json, sid: string): { text: string; as_of: string | null } {
  const sessions = isObject(env.sessions) ? env.sessions : {}
  const s = Object.prototype.hasOwnProperty.call(sessions, sid) ? sessions[sid] : undefined
  if (!isObject(s) || !finite(s.session_usd)) return { text: '$—', as_of: null }
  return { text: usd(s.session_usd), as_of: typeof s.as_of === 'string' ? s.as_of : null }
}

// context file of THIS sid only, same contract as scripts/lib/live-state-dir.js readLive.
export function ctxText(text: string | null, nowMs: number): string {
  if (text === null) return '—'
  const parsed = parseJson(text)
  if (!parsed.ok || !isObject(parsed.value) || parsed.value.schema_version !== 1) return '—'
  const writtenMs = typeof parsed.value.written_at === 'string' ? Date.parse(parsed.value.written_at) : NaN
  if (!Number.isFinite(writtenMs) || nowMs - writtenMs > CONTEXT_MAX_AGE_MS) return '—'
  const cw = parsed.value.context_window
  const pct = isObject(cw) ? cw.used_percentage : undefined
  return finite(pct) ? Math.round(pct) + '%' : '—'
}

// no usable context value and no writer live per the manifest: 來源未接 (a value that exists is shown whatever the manifest says)
export function ctxShown(ctx: string, manifest: Manifest | null, t: T = T_EN): string {
  return ctx === '—' && notWired(manifest, ['context']) ? t(NOT_WIRED_ID) : ctx
}

// pane header row: what left the band. Session cost and context are this sid's own; host cost is the day's total.
export function headerText(env: Json, sid: string, ctx: string, t: T = T_EN): string {
  return t('pane.header', { session: sessionUsd(env, sid).text, host: usd(env.host_today_usd), ctx })
}

export function paneRows(env: Json, nowMs: number | null = null): LivePaneRow[] | null {
  const rows = rowsOf(env)
  if (rows === null) return null
  const str = (v: unknown) => (typeof v === 'string' && v ? v : null)
  const bound = isObject(env.counts) && finite(env.counts.fresh_bound_s) ? env.counts.fresh_bound_s : null
  return rows.map(r => {
    const rc = Number.isInteger(r.rc) ? (r.rc as number) : null
    const ended = r.phase === 'exited' || str(r.ended_at) !== null || str(r.final_status) !== null || rc !== null
    const probe = finite(r.probe_age_s) ? r.probe_age_s : null
    return {
      stall: r.stall === true,
      run_id: String(r.run_id === undefined || r.run_id === null ? '?' : r.run_id),
      role: str(r.role), runner: str(r.runner), model: str(r.model), started_at: str(r.started_at),
      elapsed_s: finite(r.elapsed_s) ? r.elapsed_s : null, phase: str(r.phase),
      rc, final_status: str(r.final_status),
      probe_age_s: probe, ended_at: str(r.ended_at), ended,
      fresh: !ended && r.alive === true && probe !== null && (bound === null || probe <= bound),
      starting: !ended && probe === null && bound !== null && nowMs !== null && Number.isFinite(Date.parse(str(r.started_at) ?? '')) && nowMs - Date.parse(str(r.started_at) as string) <= bound * 1000, // never probed, launched inside the bound as of NOW (elapsed_s is a stale copy in a heartbeat rewrite): ○ not started yet, not ◌ stopped
    }
  })
}

// a card that is answered but still needs the operator's own step (open-decision.js close --awaiting-operator): NOT a pending question
export type LiveAwaiting = { id: string | null; question: string; answer: string | null; awaiting_operator: string | null; executor: string | null; asker: string | null }

export type JobModel = {
  acceptance: string
  gates: LiveGateRow[]
  needs_decision: boolean
  conclusion: string | null
  decisions: LiveDecision[]
  awaiting_operator?: LiveAwaiting[]
  pending_dispatch?: LiveAwaiting[]
  progress: JobProgress | null
  phase: { code: string | null; label: string; source: string | null } | null
  sources_manifest: unknown
}

// The job page's model.json (review-job-model/1): acceptance axis, gate rows, the decision awaited, the progress
// numbers and the phase (`{code, label, source}`; only a string `label` counts). Absent / malformed -> null. `needs_decision` is true only when the model says exactly true.
export function readJobModel(text: string | null): JobModel | null {
  if (text === null) return null
  const parsed = parseJson(text)
  if (!parsed.ok || !isObject(parsed.value) || parsed.value.schema !== MODEL_SCHEMA || !isObject(parsed.value.axes)) return null
  const m = parsed.value
  const raw = isObject(m.axes) ? m.axes.acceptance : undefined
  const acceptance = raw === 'accepted' || raw === 'rejected' ? raw : 'unknown'
  const gates = (Array.isArray(m.gates) ? m.gates : []).filter(isObject).map(g => ({
    phase: typeof g.phase === 'string' ? g.phase : null,
    generation: Number.isInteger(g.generation) ? (g.generation as number) : null,
    verdict: typeof g.verdict === 'string' ? g.verdict : null,
    status: typeof g.status === 'string' ? g.status : null,
  }))
  const optText = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null)
  const decisions: LiveDecision[] = (Array.isArray(m.decisions) ? m.decisions : []).filter(isObject).filter(d => typeof d.question === 'string' && d.question !== '').map(d => ({
    id: optText(d.id),
    title: optText(d.title),
    question: d.question as string,
    background: optText(d.background),
    options: (Array.isArray(d.options) ? d.options : []).filter(isObject).map(o => ({
      label: typeof o.label === 'string' ? o.label : '',
      description: typeof o.description === 'string' ? o.description : '',
    })).filter(o => o.label !== ''),
    recommendation: optText(d.recommendation), why: optText(d.why), blocks: optText(d.blocks), not_authorized: optText(d.not_authorized), source: optText(d.source), opened_at: optText(d.opened_at),
    stale: d.stale === true,
    age_s: finite(d.age_s) ? d.age_s : null,
    orphaned: d.orphaned === true,
    origin: optText(d.origin),
    kind: optText(d.kind),
    attachments: parseAttachments(d.attachments),
    look_target: parseLookTarget(d.look_target),
  }))
  const awaiting_operator: LiveAwaiting[] = (Array.isArray(m.awaiting_operator) ? m.awaiting_operator : []).filter(isObject).filter(d => typeof d.question === 'string' && d.question !== '').map(d => ({
    id: optText(d.id), question: d.question as string, answer: optText(d.answer), awaiting_operator: optText(d.awaiting_operator), executor: optText(d.executor), asker: optText(d.asker),
  }))
  const pending_dispatch: LiveAwaiting[] = (Array.isArray(m.pending_dispatch) ? m.pending_dispatch : []).filter(isObject).filter(d => typeof d.question === 'string' && d.question !== '').map(d => ({
    id: optText(d.id), question: d.question as string, answer: optText(d.answer), awaiting_operator: null, executor: optText(d.executor), asker: optText(d.asker),
  }))
  const p = m.progress
  const progress: JobProgress | null = isObject(p)
    ? {
        frozen: p.frozen === true,
        percent: finite(p.percent) ? p.percent : null,
        done: Number.isInteger(p.done) ? (p.done as number) : null,
        total: Number.isInteger(p.total) ? (p.total as number) : null,
      }
    : null
  const ph = m.phase
  const phase = isObject(ph) && typeof ph.label === 'string' && ph.label ? { code: typeof ph.code === 'string' ? ph.code : null, label: ph.label, source: typeof ph.source === 'string' ? ph.source : null } : null
  return { acceptance, gates, needs_decision: m.needs_decision === true, conclusion: typeof m.conclusion === 'string' && m.conclusion ? m.conclusion : null, decisions, awaiting_operator, pending_dispatch, progress, phase, sources_manifest: m.sources_manifest }
}

export const DECISION_STORE_SCHEMA = 'autopilot.decision/2'

function parseAttachments(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((a): a is string => typeof a === 'string' && a.trim() !== '').map(a => a.trim()) : []
}

// Canonical implementation generated from src/status/look-target.js into ./look-target.ts (node mods/live/gen-look-target.js).
export const parseLookTarget: (v: unknown) => LookTarget | null = cleanLookTarget

// Direct read of <git-common-dir>/autopilot/decisions/<scope>.json (the durable store scripts/open-decision.js writes), so cards and `給你看` items appear at once and survive
// pane reload even before the watcher republishes model.json; closed entries shadow any older open copy in model.json.
// `awaiting` returns the answered cards that still wait on the operator's own step (status awaiting_operator_action) with their operator_steps
// (scripts/open-decision.js `open --operator-step`), apart from `open`: they are never a question.
export type DurableAwaiting = { id: string; title: string | null; question: string; operator_steps: string[] }
// The session marker's repo_root, when it is a usable absolute path (the same shape scripts/session-mode.js mints
// and open-decision's cardRepoMismatch already trusts). The pane's durable decisions read falls back to it when the
// session cwd sits outside the marker repo: a session resumed from another directory must still read the cards of
// the repo its marker names (01M8V347W).
export function markerRepoRootOf(marker: unknown): string | null {
  if (!isObject(marker)) return null
  const r = (marker as Json).repo_root
  return typeof r === 'string' && r.startsWith('/') ? r : null
}
function parseOperatorSteps(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string' && s.trim() !== '').map(s => s.trim()) : []
}
export function readDurableDecisionFiles(texts: readonly string[], want: { project_key: string; repo_identity: unknown }, nowMs: number): { open: LiveDecision[]; closedIds: Set<string>; awaiting: DurableAwaiting[] } {
  const optText = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null)
  const rankOf = (status: string): number => (status === 'closed' ? 3 : status !== 'open' ? 2 : 1)
  const bestById = new Map<string, { rank: number; card: LiveDecision | null; order: number; awaiting: DurableAwaiting | null }>()
  const unnamed: { card: LiveDecision; order: number }[] = []
  let seq = 0
  for (const text of texts) {
    const parsed = parseJson(text)
    if (!parsed.ok || !isObject(parsed.value) || parsed.value.schema !== DECISION_STORE_SCHEMA) continue
    if (parsed.value.project_key !== want.project_key) continue
    if (typeof want.repo_identity === 'string' && want.repo_identity !== '' && typeof parsed.value.repo_identity === 'string' && parsed.value.repo_identity !== '' && parsed.value.repo_identity !== want.repo_identity) continue
    const list = Array.isArray(parsed.value.decisions) ? parsed.value.decisions : []
    for (const d of list) {
      if (!isObject(d) || typeof d.question !== 'string' || d.question.trim() === '') continue
      const status = typeof d.status === 'string' && d.status !== '' ? d.status : 'open'
      const rank = rankOf(status)
      const id = optText(d.id)
      const openedAt = optText(d.opened_at)
      const openedMs = openedAt === null ? NaN : Date.parse(openedAt)
      const ageS = Number.isFinite(openedMs) ? Math.max(0, Math.round((nowMs - openedMs) / 1000)) : null
      const card: LiveDecision | null = status === 'open' ? {
        id,
        title: optText(d.title),
        question: d.question,
        background: optText(d.background),
        options: (Array.isArray(d.options) ? d.options : []).filter(isObject).map(o => ({
          label: typeof o.label === 'string' ? o.label : '',
          description: typeof o.description === 'string' ? o.description : '',
        })).filter(o => o.label !== ''),
        recommendation: optText(d.recommendation),
        why: optText(d.why),
        blocks: optText(d.blocks),
        not_authorized: optText(d.not_authorized),
        source: optText(d.source),
        opened_at: openedAt,
        stale: ageS !== null && ageS > 24 * 3600,
        age_s: ageS,
        origin: optText(d.origin),
        orphaned: false,
        kind: optText(d.kind),
        attachments: parseAttachments(d.attachments),
        look_target: parseLookTarget(d.look_target),
        operator_steps: parseOperatorSteps(d.operator_steps),
      } : null
      const order = seq++
      const awaiting: DurableAwaiting | null = id === null ? null : status === 'awaiting_operator_action'
        ? { id, title: optText(d.title), question: d.question, operator_steps: awaitingSteps({ operator_steps: d.operator_steps, awaiting_operator: d.awaiting_operator, question: d.question }) }
        : null
      if (id === null) {
        if (card !== null) unnamed.push({ card, order })
        continue
      }
      const prev = bestById.get(id)
      const wins = prev === undefined || rank > prev.rank || (rank === prev.rank && card !== null)
      if (wins) {
        const adoptAwaiting = prev === undefined || rank > prev.rank
        bestById.set(id, { rank, card, order: prev === undefined ? order : prev.order, awaiting: adoptAwaiting ? awaiting : prev.awaiting })
      }
    }
  }
  const closedIds = new Set<string>()
  const openOrdered: { card: LiveDecision; order: number }[] = [...unnamed]
  for (const [id, v] of bestById) {
    if (v.rank > 1 || v.card === null) closedIds.add(id)
    else openOrdered.push({ card: v.card, order: v.order })
  }
  openOrdered.sort((a, b) => a.order - b.order)
  const awaiting: DurableAwaiting[] = []
  for (const v of bestById.values()) if (v.awaiting !== null) awaiting.push(v.awaiting)
  return { open: openOrdered.map(x => x.card), closedIds, awaiting }
}

export function mergeDurableDecisions(base: readonly LiveDecision[], durable: { open: readonly LiveDecision[]; closedIds: ReadonlySet<string> }, dismissed: Readonly<Record<string, number>> = {}, nowMs = 0): LiveDecision[] {
  const isGone = (d: LiveDecision): boolean => d.id !== null && (durable.closedIds.has(d.id) || dismissed[d.id] !== undefined)
  const byId = new Map<string, LiveDecision>()
  for (const d of durable.open) if (d.id !== null) byId.set(d.id, d)
  const out: LiveDecision[] = base.filter(d => !isGone(d)).map(d => {
    const hit = d.id === null ? undefined : byId.get(d.id)
    if (hit === undefined) return d
    return {
      ...d,
      kind: d.kind ?? hit.kind ?? null,
      attachments: (d.attachments?.length ?? 0) > 0 ? d.attachments : hit.attachments,
      look_target: d.look_target ?? hit.look_target ?? null,
    }
  })
  const seen = new Set(out.flatMap(d => (d.id === null ? [] : [d.id])))
  for (const d of durable.open) {
    if (isGone(d)) continue
    if (d.id !== null && seen.has(d.id)) continue
    if (d.id !== null) seen.add(d.id)
    out.push(d)
  }
  return sortLiveDecisions(out, nowMs)
}

// Axis words follow the review page's chip mapping (plan A12).
export const acceptWord = (a: string, t: T = T_EN): string => t(a === 'accepted' ? 'accept.accepted' : a === 'rejected' ? 'accept.rejected' : 'accept.pending')

export type Counts = { confirmed_live: number; exited: number; unknown: number }

export function countsOf(env: Json): Counts | null {
  const c = env.counts
  if (!isObject(c) || !Number.isInteger(c.confirmed_live) || !Number.isInteger(c.exited) || !Number.isInteger(c.unknown)) return null
  return { confirmed_live: c.confirmed_live as number, exited: c.exited as number, unknown: c.unknown as number }
}

export function executionToast(before: Counts, after: Counts, t: T = T_EN): string | null {
  if (before.confirmed_live === after.confirmed_live && before.exited === after.exited && before.unknown === after.unknown) return null
  return t('toast.execution', { r0: before.confirmed_live, r1: after.confirmed_live, e0: before.exited, e1: after.exited, u0: before.unknown, u1: after.unknown })
}

export function acceptanceToast(before: string, after: string, t: T = T_EN): string | null {
  return before === after ? null : t('toast.acceptance', { from: acceptWord(before, t), to: acceptWord(after, t) })
}

// job directory for a scope: the scope's root, else the root of the most recently started row, else "unbound"
// (the watcher's renderer names an unbound job exactly that).
export function jobOf(env: Json, root: string | null): string {
  if (root) return safeSegment(root)
  let best: { ms: number; root: string } | null = null
  for (const r of rowsOf(env) || []) {
    if (typeof r.root_run_id !== 'string' || !r.root_run_id) continue
    const ms = startedMs(r)
    const at = Number.isFinite(ms) ? ms : -Infinity
    if (best === null || at >= best.ms) best = { ms: at, root: r.root_run_id }
  }
  return best === null ? 'unbound' : safeSegment(best.root)
}

export function reviewLink(port: number, projectKey: string, date: string | null, job: string): string {
  const base = 'http://localhost:' + port + '/' + projectKey + '/'
  return date === null ? base : base + date + '/' + job + '/current/'
}

export function portOf(text: string | null): number {
  if (text === null) return DEFAULT_REVIEW_PORT
  const parsed = parseJson(text)
  const p = parsed.ok && isObject(parsed.value) ? parsed.value.port : undefined
  return Number.isInteger(p) && (p as number) >= 1 && (p as number) <= 65535 ? (p as number) : DEFAULT_REVIEW_PORT
}

export const stateText = (t: T) => ({
  noPointer: t('state.no_pointer', { hint: RUNS_HINT }),
  noProject: t('state.no_project', { hint: RUNS_HINT }),
  // a repo with no watcher scope still shows its residue reminder: ⚑N from <git-common-dir>/autopilot-residue-auto.json
  noProjectWt: (wt: number) => t('state.no_project_wt', { wt: GT.residue, n: wt, hint: RUNS_HINT }),
  unreadable: t('state.unreadable'),
  stale: (publishedAt: string | null) => (publishedAt ? t('state.stale_at', { at: publishedAt }) : t('state.stale')),
  // an old snapshot whose watcher is gone AND whose sources have moved since: the data really is outdated
  staleMoved: (publishedAt: string | null) => (publishedAt ? t('state.stale_moved_at', { at: publishedAt }) : t('state.stale_moved')),
  // a snapshot whose sources have not moved stays ok; its watcher having left is a neutral note, not a fault
  watcherNote: (exitReason: string) => (exitReason === 'idle_exit' ? t('state.idle_note') : t('state.exited_note', { reason: exitReason })),
  unavailable: () => t('state.unavailable'),
  // BL-0336: the launch result the autostart hook reports too (src/status/watcher-launch.js); same sentence, same file
  watcherFailed: (reason: string) => t('state.watcher_failed', { reason }),
})

// ---- W3a pane sections: text built from the sources, drawn by pane.tsx ----
const ledgerPath = (source: string | null, common: string | null, root: string | null): string | null => {
  if (common === null) return null
  if (source === 'ledger_root') return root === null ? null : common + '/autopilot/work-orders/' + root + '/decision-ledger.jsonl'
  return common + '/autopilot/ledger/decisions.jsonl'
}

// the veto verb is decision-ledger.js `veto --ledger <ledger> --id <decision_id>` (its own round report prints the same line)
export function vetoStep(r: DecisionRow, common: string | null, root: string | null, t: T = T_EN): { cmd: string } | { note: string } {
  if (r.decision_id === null) return { note: t('veto.no_id') }
  const path = ledgerPath(r.source, common, r.root !== null ? r.root : root) // a merged view carries rows of several roots: each names its own
  if (path === null && r.source === 'ledger_root') return { note: t('veto.no_path') }
  return { cmd: 'decision-ledger.js veto ' + (path === null ? '' : '--ledger ' + path + ' ') + '--id ' + r.decision_id }
}

// "<age> ago" / "<age> 前": the one place a time and its direction word live together (word order differs per language)
export const agoText = (s: number, t: T = T_EN): string => t('ago', { age: ageText(s) })

export function buildSections(src: Sources, foreman: ForemanView | null): PaneSections {
  const m = src.manifest
  const a = src.attention
  const tk = src.tasks
  return {
    attention: a !== null && a.kind !== 'idle' ? a : null,
    attentionNotWired: a === null && liveSource(m, 'attention') === false,
    tasks: tk,
    tasksNote: tk !== null ? null : liveSource(m, 'tasks') === true ? 'todo_hint' : liveSource(m, 'tasks') === false ? 'not_wired' : null,
    decisionsNotWired: src.decisions === null && notWired(m, ['ledger_engine', 'ledger_depth0']),
    foreman,
  }
}

// ---- stage-graph P7d: the review fact (<live>/runs/<project_key>.review.json, schema autopilot.review/1, written by the watcher) ----
// `plan` is the plan-review state of this repo (dispatch-plan-review.js), `code` the latest hetero-review-loop round summary;
// either may be null. The file is project-scoped, so a project_key that is not the wanted one is an absent file.
export const REVIEW_SCHEMA = 'autopilot.review/1'
export type ReviewSeat = { id: string; family: string | null; status: string | null; verdict?: string | null }
export type PlanReviewView = { branch?: string | null; logical_plan_id: string | null; generation: number; max_generations: number | null; terminal: boolean; verdict: string | null; seats: ReviewSeat[]; updated_at: string | null }
export type CodeReviewView = { branch?: string | null; phase: string | null; generation: number | null; base: string | null; head: string | null; seats: ReviewSeat[]; converged: boolean; at: string | null }
export type ReviewView = { plan: PlanReviewView | null; code: CodeReviewView | null }

function reviewSeats(v: unknown, withVerdict: boolean): ReviewSeat[] {
  if (!Array.isArray(v)) return []
  return v.filter(isObject).map(s => ({ id: str(s.id) || '—', family: str(s.family), status: str(s.status), ...(withVerdict ? { verdict: str(s.verdict) } : {}) }))
}

export function readReview(text: string | null, projectKey: string): ReviewView | null {
  if (text === null) return null
  const parsed = parseJson(text)
  if (!parsed.ok || !isObject(parsed.value) || parsed.value.schema !== REVIEW_SCHEMA || parsed.value.project_key !== projectKey) return null
  const v = parsed.value
  const p = isObject(v.plan) ? v.plan : null
  const c = isObject(v.code) ? v.code : null
  const plan: PlanReviewView | null = p === null || !Number.isInteger(p.generation) ? null : {
    ...(str(p.branch) === null ? {} : { branch: str(p.branch) }), logical_plan_id: str(p.logical_plan_id), generation: p.generation as number, max_generations: Number.isInteger(p.max_generations) ? (p.max_generations as number) : null,
    terminal: p.terminal === true, verdict: str(p.verdict), seats: reviewSeats(p.seats, false), updated_at: str(p.updated_at),
  }
  const code: CodeReviewView | null = c === null ? null : {
    ...(str(c.branch) === null ? {} : { branch: str(c.branch) }), phase: str(c.phase), generation: Number.isInteger(c.generation) ? (c.generation as number) : null, base: str(c.base), head: str(c.head),
    seats: reviewSeats(c.seats, true), converged: c.converged === true, at: str(c.at),
  }
  return plan === null && code === null ? null : { plan, code }
}

// The review round the band and the Review tab name: `R<n>`, n = the code-review round when there is one, else the plan-review generation; null = none.
export function reviewRound(r: ReviewView | null): number | null {
  if (r === null) return null
  return r.code !== null && r.code.generation !== null ? r.code.generation : r.plan !== null ? r.plan.generation : null
}

// The band's review slot text: `↺ R<n>`; null = no slot.
export function reviewSlot(r: ReviewView | null): string | null {
  const n = reviewRound(r)
  return n === null ? null : GT.round + ui.CHIP_MARK + 'R' + n
}

const short = (sha: string | null): string => (sha === null ? '—' : sha.slice(0, 8))

// ================= stage-graph P7: the one-line band (contract 2) and the panel's facts =================
// Colours are theme keys used as TEXT colour only (owner decision 5): no backgroundColor, no inverse, no raw colour.
export type ThemeKey = 'claude' | 'warning' | 'error' | 'success' | 'suggestion' | 'inactive' | 'subtle' | 'merged' | 'remember'
export type SlotId = 'verdict' | 'fleet' | 'position' | 'unit' | 'dispatch' | 'review' | 'decisions' | 'decide' | 'spend' | 'quota' | 'hygiene'
// tag: which part the width table may drop or shorten (age, k/N, 族, the bar, the stage text). fleet* tags are the one-line band's own drops (layoutBandLine).
export type SegTag = 'age' | 'kn' | 'fam' | 'bar' | 'stage' | 'live' | 'stalled' | 'chip' | 'wt' | 'walk' | 'dot' | 'reason' | 'round' | 'qc' | 'amt' | 'pct' | 'bar10' | 'bar5' | 'bar3' | 'qx' | 'fleetWord' | 'fleetRun' | 'fleetWait' | 'fleetStuck'
export type Seg = { text: string; color?: ThemeKey; bold?: boolean; dim?: boolean; tag?: SegTag; slot?: SlotId; role?: SegRole; here?: boolean; fmt?: FmtKind; fact?: FactId; press?: string; href?: string } // slot: set by layoutBand on the band line (the Button it presses); a separator has none

// Default colour, bold: the collapsed band's needs-you words (reminder, unanswered count) and the current tab name.
export const bandWords = (text: string): Seg => ({ text, bold: true })
export type Slot = { id: SlotId; segs: Seg[] }

// displayWidth / cellWidth live in ui.ts (the design system owns the width rules); displayWidth is re-exported for the band and the tests.
export { displayWidth }

// the longest prefix of `text` that fits `width` cells, ending in `…` when it was cut (width < 1 -> empty)
export function truncateToWidth(text: string, width: number): string {
  if (width < 1) return ''
  if (displayWidth(text) <= width) return text
  let out = ''
  let w = 0
  for (const ch of text) {
    const cw = cellWidth(ch.codePointAt(0) as number)
    if (w + cw > width - 1) break
    out += ch
    w += cw
  }
  return out + '…'
}

// ---- marker (§2.9 fields) ----
export type UnitView = { kind: string; index: number; total: number; label: string }
export type MarkerView = {
  size: string | null; urgent: boolean; bug: boolean; high_risk: boolean; level: string | null
  stage: string | null; stage_set_at_ms: number | null; unit: UnitView | null; review_families: string[]
}
const SIZES = ['XS', 'S', 'M', 'L', 'XL']

// The session marker's stage-graph fields (scripts/session-mode.js §2.9, written by stage-advance.js). A field of the wrong type reads as absent.
export function readMarker(m: Json | null): MarkerView | null {
  if (m === null) return null
  const u = m.unit
  const pos = (x: unknown): x is number => typeof x === 'number' && Number.isInteger(x) && x >= 1
  const unit: UnitView | null = isObject(u) && typeof u.kind === 'string' && u.kind && pos(u.index) && pos(u.total)
    ? { kind: u.kind, index: u.index, total: u.total, label: typeof u.label === 'string' ? u.label : '' }
    : null
  const at = typeof m.stage_set_at === 'string' ? Date.parse(m.stage_set_at) : NaN
  return {
    size: typeof m.size === 'string' && SIZES.includes(m.size) ? m.size : null,
    urgent: m.urgent === true, bug: m.bug === true, high_risk: m.high_risk === true,
    level: typeof m.level === 'string' && m.level ? m.level : null,
    stage: str(m.stage), stage_set_at_ms: Number.isFinite(at) ? at : null, unit,
    review_families: Array.isArray(m.review_families) ? m.review_families.filter((f): f is string => typeof f === 'string' && f !== '') : [],
  }
}

// ---- D3 residue / D4 stage walk / D1 spend ----
export const RESIDUE_SCHEMA = 'autopilot.residue/1'
// Residue auto-reap R4 (evidence/2026-10-09-residue-auto-reap/contract.md): the band's `wt N` and the Hygiene tab show
// needs_human_*, the residue a person must act on. Fields absent from an older fact read as 0 / null / [].
export type NeedsHumanEntry = { branch?: string | null; kind: string; target: string; class: string; age_days: number | null; bytes: number | null; reason: string | null; command: string | null }
// residue.json's `at` is when its scan finished: an unchanged repo is rescanned once an hour, so it is stale only past that
export const RESIDUE_STALE_MIN = 65
// The short "measured at" words for that time, host local. Given the cells left on the row it shortens to the bare time, then to nothing, so the
// time never pushes a number off the row. No readable time: nothing.
export function measuredAt(t: (key: string, p?: Record<string, string>) => string, at: string | null, room = Infinity): string {
  const ms = at === null ? NaN : Date.parse(at)
  if (!Number.isFinite(ms)) return ''
  const time = hhmm(ms)
  return [t('residue.measured_at', { time }), time].find(s => displayWidth(s) <= room) ?? ''
}
export type ResidueView = {
  reapable: number; by_class: Record<string, number>; at: string | null
  needs_human_count: number; needs_human_bytes: number | null; needs_human: NeedsHumanEntry[]
  auto_ran_at: string | null; auto_removed_count: number | null; auto_archived_count: number | null
}
// the producer's own list of what a person must act on (path, branch or ref names the target); at most 20 entries are read
const isBusyEntry = (e: Record<string, unknown>): boolean => typeof e.class === 'string' && e.class.trim().toLowerCase() === 'busy'
function readNeedsHuman(list: unknown): NeedsHumanEntry[] {
  const rows: NeedsHumanEntry[] = []
  if (!Array.isArray(list)) return rows
  for (const e of list) {
    if (!isObject(e)) continue
    if (isBusyEntry(e)) continue // a worktree a process uses is not residue: dropped before any row, count or button exists
    const target = str(e.path) ?? str(e.branch) ?? str(e.ref)
    if (target === null) continue
    rows.push({
      ...(str(e.branch) === null ? {} : { branch: str(e.branch) }), kind: str(e.kind) ?? '—', target, class: str(e.class) ?? '—',
      age_days: typeof e.age_days === 'number' && Number.isFinite(e.age_days) ? e.age_days : null,
      bytes: isCount(e.bytes) ? e.bytes : null, reason: str(e.reason), command: str(e.command),
    })
    if (rows.length >= 20) break
  }
  return rows
}
export function readResidue(text: string | null, projectKey: string): ResidueView | null {
  if (text === null) return null
  const parsed = parseJson(text)
  if (!parsed.ok || !isObject(parsed.value) || parsed.value.schema !== RESIDUE_SCHEMA || parsed.value.project_key !== projectKey) return null
  const v = parsed.value
  if (!isCount(v.reapable_worktrees)) return null
  const by: Record<string, number> = {}
  if (isObject(v.by_class)) for (const k of Object.keys(v.by_class)) if (isCount(v.by_class[k])) by[k] = v.by_class[k] as number
  const rows = readNeedsHuman(v.needs_human)
  const busy = Array.isArray(v.needs_human) ? v.needs_human.filter(e => isObject(e) && isBusyEntry(e)).length : 0
  return {
    reapable: v.reapable_worktrees, by_class: by, at: str(v.at),
    needs_human_count: isCount(v.needs_human_count) ? Math.max(0, v.needs_human_count - busy) : 0,
    needs_human_bytes: isCount(v.needs_human_bytes) ? v.needs_human_bytes : null,
    needs_human: rows, auto_ran_at: str(v.auto_ran_at),
    auto_removed_count: isCount(v.auto_removed_count) ? v.auto_removed_count : null,
    auto_archived_count: isCount(v.auto_archived_count) ? v.auto_archived_count : null,
  }
}

// What the owner has to judge versus what can simply be cleared (ui.RESIDUE_KINDS, the one table). The producer's list is capped (20), so entries it counted but did not
// list have no class here: they are counted as 'judge' (the safe side), never as 'clean'. Bytes: needs_human_bytes covers both kinds; the cleanable share is the listed
// 'clean' entries' own bytes, and the judge share is what is left.
export type ResidueTally = { judge: NeedsHumanEntry[]; clean: NeedsHumanEntry[]; judgeCount: number; judgeBytes: number | null; cleanCount: number; cleanBytes: number | null; unlisted: number }
export function residueTally(r: { needs_human_count: number; needs_human_bytes: number | null; needs_human: readonly NeedsHumanEntry[] }): ResidueTally {
  const judge = r.needs_human.filter(e => U.residueKindOf(e.class) === 'judge')
  const clean = r.needs_human.filter(e => U.residueKindOf(e.class) === 'clean')
  const unlisted = Math.max(0, r.needs_human_count - r.needs_human.length)
  const cleanKnown = clean.some(e => e.bytes !== null)
  const cleanBytes = cleanKnown ? clean.reduce((a, e) => a + (e.bytes ?? 0), 0) : null
  return {
    judge, clean, unlisted, judgeCount: judge.length + unlisted, cleanCount: clean.length, cleanBytes,
    judgeBytes: r.needs_human_bytes === null ? null : Math.max(0, r.needs_human_bytes - (cleanBytes ?? 0)),
  }
}

// What the cleanup buttons may act on RIGHT NOW: the clearable worktrees and the unused plugin cache copies of the snapshot, minus every target a press already reported on
// (`done`: decide.clean). One function for the 全部清掉 count and for the press, so the button never promises what the press will not do.
export function cleanTargets(d: { residue: { needs_human_count: number; needs_human_bytes: number | null; needs_human: readonly NeedsHumanEntry[] } | null; load_source: { stale_cache_dirs: readonly { dir: string; alive: readonly string[] }[] } | null }, done: Readonly<Record<string, { ok: boolean }>> = {}): { worktrees: NeedsHumanEntry[]; caches: string[] } {
  const worktrees = d.residue === null ? [] : residueTally(d.residue).clean.filter(e => e.kind === 'worktree' && done[e.target]?.ok !== true)
  const caches = (d.load_source === null ? [] : d.load_source.stale_cache_dirs).filter(c => c.alive.length === 0 && done[c.dir]?.ok !== true).map(c => c.dir)
  return { worktrees, caches }
}

// `reap --auto`'s own result file (<git-common-dir>/autopilot-residue-auto.json): what the owner has to judge (residueTally.judgeCount), else 0.
export function autoResidueCount(text: string | null): number {
  if (text === null) return 0
  const parsed = parseJson(text)
  if (!parsed.ok || !isObject(parsed.value) || parsed.value.schema !== 'autopilot.residue-auto/1') return 0
  const n = parsed.value.needs_human_count
  if (!isCount(n)) return 0
  return residueTally({ needs_human_count: n, needs_human_bytes: null, needs_human: readNeedsHuman(parsed.value.needs_human) }).judgeCount
}

export const STAGE_WALK_SCHEMA = 'autopilot.stage-walk/1'
export type StageWalkView = {
  size: string | null; urgent: boolean; bug: boolean; high_risk: boolean; units: number | null
  nodes: string[]; walk: string[]; entry: string | null; terminal: string | null; unit_kind: string | null
  current: string | null; stage_set_at: string | null; at: string | null
}
export function readStageWalk(text: string | null, sid: string): StageWalkView | null {
  if (text === null) return null
  const parsed = parseJson(text)
  if (!parsed.ok || !isObject(parsed.value) || parsed.value.schema !== STAGE_WALK_SCHEMA) return null
  const v = parsed.value
  if (typeof v.sid === 'string' && v.sid !== sid && v.sid !== sanitizeSid(sid)) return null
  const names = (x: unknown): string[] => (Array.isArray(x) ? x.map(n => (typeof n === 'string' ? n : isObject(n) ? (str(n.id) ?? str(n.node_id) ?? str(n.name)) : null)).filter((n): n is string => n !== null) : [])
  const walk = names(v.walk)
  if (walk.length === 0) return null
  return {
    size: str(v.size), urgent: v.urgent === true, bug: v.bug === true, high_risk: v.high_risk === true, units: isCount(v.units) ? v.units : null,
    nodes: names(v.nodes), walk, entry: str(v.entry), terminal: str(v.terminal), unit_kind: str(v.unit_kind), current: str(v.current),
    stage_set_at: str(v.stage_set_at), at: str(v.at),
  }
}

// D1: host-today brain-tier spend and the cost-fuse cap, as the watcher published them on the envelope (null = not published)
export function spendOf(env: Json): { brain: number; cap: number } | null {
  const brain = env.host_today_brain_usd
  const cap = env.brain_cap_usd
  return finite(brain) && finite(cap) && cap > 0 ? { brain, cap } : null
}

// ---- the slots ----
// Colour semantics: one meaning per colour, through the ui.ts PALETTE roles only (text colour, never a background; the table and the rules are in the 2026-10-16 revision of
// project/plans/2026-10-13-live-pane-design-system.md). attention = the owner must look or act · broken = stalled / over cap · done = finished · running = running now
// here = you are here (current stage, current bar cell) · idle = zero / absent / not yet · structure = separators · dim = labels and hints. Bold only on the verdict.
const sp = (text: string, extra: Partial<Seg> = {}): Seg => ({ text, ...extra })

export function slotVerdict(v: { mark: string; word: string; key: ThemeKey | undefined }, reason: string | null = null): Slot {
  const segs: Seg[] = [sp(v.mark + ' ' + v.word, { ...ui.tone(v.key), bold: v.key !== PALETTE.idle })]
  if (reason !== null && reason !== '') segs.push(sp(reason, { dim: true, tag: 'reason' })) // layoutBand places it, clipped, when the line is wide
  return { id: 'verdict', segs }
}

// The fleet summary on the band's own line, right after the verdict: `艦隊 ⊘ N  ◉ N  ⋯ N`. The word is dim; each count is a chip whose glyph carries the
// theme key (stuck broken, running running, waiting idle) and whose number is plain. Both the glyph and the number carry the drop tag, so a width step
// that removes a count removes the number with it. Zeros stay (a fetched summary always names all three). Null hides the slot: nothing has been fetched.
export function slotFleet(c: { stuck: number; running: number; waiting: number; failed?: number; normal?: number } | null | undefined, t: T = T_EN, v74Order = false): Slot | null {
  if (c == null) return null
  const chip = (glyph: string, n: number, color: ThemeKey, tag: SegTag): Seg[] => ui.chipSegs([sp(glyph, { color, tag })], [sp(String(n), { tag })])
  const failed = (c.failed ?? 0) > 0 ? [chip(GS.failed, c.failed!, PALETTE.broken, 'fleetStuck')] : []
  const normal = (c.normal ?? 0) > 0 ? [chip(GS.pending, c.normal!, PALETTE.idle, 'fleetWait')] : []
  const stuck = chip(GS.stalled, c.stuck, PALETTE.broken, 'fleetStuck')
  const run = chip(GS.running, c.running, PALETTE.running, 'fleetRun')
  const wait = chip(GS.waiting, c.waiting, PALETTE.idle, 'fleetWait')
  // r8 #12: design S1/S2 read `⊘ stalled  ◉ running  ✗ failed`, then the idle counts; the older order (✗ first) stays for the pane and the legacy band
  const chips = ui.chipsJoin(v74Order ? [stuck, run, ...failed, ...normal, wait] : [...failed, stuck, ...normal, run, wait], 'next')
  return { id: 'fleet', segs: [sp(t(v74Order ? 'shell.fleet_lines' : 'shell.fleet'), { dim: true, tag: 'fleetWord' }), ui.gapSeg(ui.CHIP_LEAD, 'fleetWord'), ...chips] }
}

// The stage walk as `✓─✓─◐─○─○` (done `✓` done, current `◐` here, later `○` idle, links structure; the same marks as the pane's walk); null = nothing to draw
// (no walk published, the current stage is not on it, or it is longer than the band can carry).
export const WALK_MAX = 9
export function walkSegs(w: StageWalkView | null, current: string | null): Seg[] | null {
  if (w === null || current === null) return null
  const at = w.walk.indexOf(current)
  if (at < 0 || w.walk.length < 2 || w.walk.length > WALK_MAX) return null
  const out: Seg[] = []
  w.walk.forEach((_n, i) => {
    if (i > 0) out.push(sp(GT.rule, { color: PALETTE.structure, tag: 'walk' }))
    out.push(i < at ? sp(GS.done, { color: PALETTE.done, tag: 'walk' }) : i === at ? sp(GC.here, { color: PALETTE.here, tag: 'walk' }) : sp(GS.pending, { color: PALETTE.idle, tag: 'walk' }))
  })
  return out
}

// `<size>[!]·<level>·<stage>` + ` ◷<age>`; with a stage walk the wide band draws `<size>·<level> <walk> <stage> ◷<age>`; no marker stage = no slot
export function slotPosition(m: MarkerView | null, nowMs: number, w: StageWalkView | null = null): Slot | null {
  if (m === null || m.stage === null) return null
  const head = [m.size === null ? null : m.size + (m.urgent ? '!' : ''), m.level].filter((x): x is string => x !== null).join('·') // no size: no leading `·`
  const segs: Seg[] = []
  const walk = walkSegs(w, m.stage)
  if (head !== '') segs.push(sp(head)) // `size·level·stage`: the `·` is the band's separator (`▸` only ever means folded); the wide band swaps it for the walk
  if (walk === null) { if (head !== '') segs.push(sp('·')) }
  else { if (head !== '') segs.push(sp('·', { tag: 'dot' })); segs.push(sp(' ', { tag: 'walk' }), ...walk, sp(' ', { tag: 'walk' })) }
  segs.push(sp(m.stage, { tag: 'stage' }))
  const age = m.stage_set_at_ms === null ? '—' : elapsedFrom(m.stage_set_at_ms, nowMs)
  if (age !== '—') segs.push(ui.gapSeg(ui.CHIP_LEAD, 'age'), ...ui.chipSegs([sp(GT.age, { dim: true, tag: 'age' })], [sp(age, { dim: true, tag: 'age' })]))
  return { id: 'position', segs }
}

// `<bar> <k>/<N>` + ` ·<n>fam`; bar: k-1 done `▰` success, the current `▰` claude, the rest `▱` inactive; N > 10 scales to 10 cells
export function unitBarSegs(index: number, total: number): Seg[] {
  const cells = Math.min(total, 10)
  const k = Math.min(Math.max(index, 1), total)
  const cur = total > 10 ? Math.max(1, Math.min(10, Math.ceil((k * 10) / total))) : k
  const segs: Seg[] = []
  if (cur > 1) segs.push(sp(GC.meterOn.repeat(cur - 1), { color: PALETTE.done, tag: 'bar' }))
  segs.push(sp(GC.meterOn, { color: PALETTE.here, tag: 'bar' }))
  if (cells > cur) segs.push(sp(GC.meterOff.repeat(cells - cur), { color: PALETTE.idle, tag: 'bar' }))
  return segs
}
export function slotUnit(m: MarkerView | null, t: T = T_EN): Slot | null {
  if (m === null || m.unit === null) return null
  const { index, total } = m.unit
  const segs: Seg[] = unitBarSegs(index, total)
  segs.push(sp(' ' + index + '/' + total, { tag: 'kn' }))
  if (m.review_families.length > 0) segs.push(sp(ui.CHIP_META + t('band.fam', { n: m.review_families.length }), { dim: true, tag: 'fam' })) // meta: CHIP_META (` · `), dim
  return { id: 'unit', segs }
}

export function slotDispatch(live: number, stalled: number): Slot | null {
  if (live <= 0 && stalled <= 0) return null
  const chip = (glyph: string, n: number, color: ThemeKey, tag: SegTag): Seg[] => ui.chipSegs([sp(glyph, { color, tag })], [sp(String(n), { color, tag })])
  const chips: Seg[][] = []
  if (live > 0) chips.push(chip(GS.running, live, PALETTE.running, 'live'))
  if (stalled > 0) chips.push(chip(GS.stalled, stalled, PALETTE.broken, 'stalled'))
  return { id: 'dispatch', segs: ui.chipsJoin(chips, 'next') }
}

// `↺ R<n>` (↺ dim) + `  QC ⏶` / `  QC ✓`: the round goes at < 120, the QC chip stays down to 80
export function slotReview(r: ReviewView | null, q: QcView | null, t: T = T_EN): Slot | null {
  const round = reviewRound(r)
  const chip = qcChip(q, t)
  if (round === null && chip === null) return null
  const chips: Seg[][] = []
  if (round !== null) chips.push(ui.chipSegs([sp(GT.round, { dim: true, tag: 'round' })], [sp('R' + round, { tag: 'round' })]))
  // the label stays default text; only the mark carries the colour (the owner's attention is yellow once: the verdict word)
  const label = t('band.qc')
  if (chip !== null) chips.push(ui.chipSegs([sp(label, { tag: 'qc' })], [sp(chip.slice(label.length + ui.CHIP_MARK.length), { color: chip === label + ui.CHIP_MARK + GS.done ? PALETTE.done : PALETTE.attention, tag: 'qc' })]))
  return { id: 'review', segs: ui.chipsJoin(chips) }
}

// `⬥ <proxy>` + `  ? <undocumented>` + `  <rung>`: ⬥ is a plain value now (claude is reserved for "you are here"), `?` inactive
export function slotDecisions(d: DecisionsView | null): Slot | null {
  if (d === null) return null
  const parts: Seg[][] = []
  if (d.count > 0) parts.push(ui.chipSegs([sp(GS.done)], [sp(String(d.count))]))
  if (d.undocumented > 0) parts.push(ui.chipSegs([sp(GS.unknown, { color: PALETTE.idle })], [sp(String(d.undocumented), { color: PALETTE.idle })]))
  if (d.ladder !== null) parts.push([sp(d.ladder.rung)])
  if (parts.length === 0) return null
  return { id: 'decisions', segs: ui.chipsJoin(parts) }
}

// brain-tier spend vs the cap: warn and error percents come from the shared contract, judged on the raw ratio
export function spendColor(brain: number, cap: number): ThemeKey | undefined {
  const ratio = brain / cap // the raw ratio, never a rounded percent: the band slot and the Spend tab judge the same number
  const level = ratioLevel(ratio)
  return level === 'over' ? PALETTE.broken : level === 'warn' ? PALETTE.attention : undefined
}

// `▰▰▰▱▱`: filled = round(ratio * n) cells in the state colour, the rest inactive; one tag per width variant
export function spendBarSegs(brain: number, cap: number, n: number, tag?: SegTag): Seg[] {
  const f = Math.min(n, Math.max(0, Math.round((brain / cap) * n)))
  const segs: Seg[] = []
  if (f > 0) segs.push(sp(GC.meterOn.repeat(f), { ...ui.tone(spendColor(brain, cap)), ...(tag === undefined ? {} : { tag }) }))
  if (n > f) segs.push(sp(GC.meterOff.repeat(n - f), { color: PALETTE.idle, ...(tag === undefined ? {} : { tag }) }))
  return segs
}

// `$60 ▰▰▰▰▰▰▱▱▱▱ 60%`: the amount goes below 120 columns (`$▰▰▱` stays), the 10-cell bar + percent are for >= 160, a 5-cell bar for 120-159, 3 cells below
export function slotSpend(s: { brain: number; cap: number } | null): Slot | null {
  if (s === null) return null
  const color = spendColor(s.brain, s.cap)
  const c = color === undefined ? {} : { color }
  const pct = floorPercent(s.brain / s.cap)
  return {
    id: 'spend',
    segs: [
      sp('$', c), sp(String(Math.round(s.brain)), { ...c, tag: 'amt' }),
      sp(' ', { tag: 'bar10' }), ...spendBarSegs(s.brain, s.cap, 10, 'bar10'), sp(' ', { tag: 'pct' }), sp(pct + '%', { dim: true, tag: 'pct' }),
      sp(' ', { tag: 'bar5' }), ...spendBarSegs(s.brain, s.cap, 5, 'bar5'),
      ...spendBarSegs(s.brain, s.cap, 3, 'bar3'),
    ],
  }
}

// hygieneChip text (`dev ↓ 3`, the arrow chip dim) + `  ⚑ <n>` (n = residueTally(...).judgeCount = what a person must judge, the cleanable entries not counted, n > 0 only; the owner reminder, never dropped)
export function slotHygiene(ls: LoadSourceView | null, residue: ResidueView | null, t: T = T_EN): Slot | null {
  const chip = hygieneChip(ls, null, t)
  const wt = residue === null ? 0 : residueTally(residue).judgeCount // what the owner has to judge; the cleanable ones are not a reminder
  if (chip === null && wt === 0) return null
  const chips: Seg[][] = []
  if (chip !== null) {
    const col = chip.warn ? { color: PALETTE.attention } : {}
    const m = new RegExp('^(.*?)' + GT.behind + ui.CHIP_MARK + '(\\d+)(.*)$').exec(chip.text)
    if (m === null) chips.push([sp(chip.text, { ...col, tag: 'chip' })])
    else chips.push([
      sp(m[1], { ...col, tag: 'chip' }), // `dev ` (the word and the first chip are CHIP_LEAD apart: it is part of the text)
      ...ui.chipSegs([sp(GT.behind, { dim: true, tag: 'chip' })], [sp(m[2], { dim: true, tag: 'chip' })]),
      ...(m[3] === '' ? [] : [sp(m[3], { ...col, tag: 'chip' })]),
    ])
  }
  // the mark is yellow, the number default text
  if (wt > 0) chips.push(ui.chipSegs([sp(GT.residue, { color: PALETTE.attention, tag: 'wt' })], [sp(String(wt), { tag: 'wt' })]))
  // the gap goes with the chip before it: a lone `⚑ N` has no leading gap. A text label (`dev`, `cache 2.36.36 ⏶`) belongs to the chip after it (CHIP_LEAD, one blank);
  // CHIP_GAP is only for chip to chip (`dev ↓ 3  ⚑ 2`: the label is inside the first chip)
  const labelOnly = chip !== null && chips.length === 2 && chips[0].length === 1
  const segs = labelOnly ? [...chips[0], ui.gapSeg(ui.CHIP_LEAD, 'chip'), ...chips[1]] : ui.chipsJoin(chips)
  return { id: 'hygiene', segs }
}

export type BandFacts = {
  verdict: { mark: string; word: string; key: ThemeKey | undefined }
  marker: MarkerView | null; live: number; stalled: number
  review: ReviewView | null; qc: QcView | null; decisions: DecisionsView | null
  spend: { brain: number; cap: number } | null; loadSource: LoadSourceView | null; residue: ResidueView | null
  stage?: StageWalkView | null
  reason?: string | null
  quota?: readonly QuotaWindow[] | null
  fleet?: { stuck: number; running: number; waiting: number } | null
  nowMs: number
}
// The collapsed row keeps action fields. Progress (live count, position, unit, review round, decisions), spend and the quota windows leave it.
export function bandSlots(f: BandFacts, t: T = T_EN): Slot[] {
  return [
    slotVerdict(f.verdict, f.reason ?? null), slotFleet(f.fleet, t), slotDispatch(0, f.stalled), slotReview(null, f.qc, t), slotHygiene(f.loadSource, f.residue, t),
  ].filter((s): s is Slot => s !== null)
}

// Compact position token for the published file: `size[!]·level·stage`. No age, no unit label.
export function positionToken(m: MarkerView | null): string | null {
  if (m === null || m.stage === null) return null
  const head = [m.size === null ? null : m.size + (m.urgent ? '!' : ''), m.level].filter((x): x is string => x !== null).join('·')
  return head === '' ? m.stage : head + '·' + m.stage
}

export function bandFactsDocument(input: {
  written_at_ms: number
  session_id: string
  live: number
  marker: MarkerView | null
  review: ReviewView | null
  decisions: number
  spend: { brain: number; cap: number } | null
}): {
  v: 1
  written_at_ms: number
  session_id: string
  contract: typeof BAND_CONTRACT
  progress: { live_dispatches: number; position: string | null; unit: string | null; review_round: number | null; decisions_open: number }
  spend: { usd: number | null; cap_usd: number | null }
} {
  const unit = input.marker?.unit ?? null
  return {
    v: 1,
    written_at_ms: input.written_at_ms,
    session_id: input.session_id,
    contract: { ...BAND_CONTRACT },
    progress: {
      live_dispatches: input.live,
      position: positionToken(input.marker),
      unit: unit === null ? null : unit.index + '/' + unit.total,
      review_round: reviewRound(input.review),
      decisions_open: input.decisions,
    },
    spend: input.spend === null ? { usd: null, cap_usd: null } : { usd: input.spend.brain, cap_usd: input.spend.cap },
  }
}

export const BAND_SEP = ui.CHIP_MARK + GT.bandSep + ui.CHIP_MARK
export const BAND_ICON = GT.info
// the i Button's label: the glyph plus a space. i (U+24D8) is East Asian Width Ambiguous: displayWidth counts it one cell, a CJK-locale terminal
// (the owner's) draws it two, so a one-cell Button left the glyph's right half outside the control. The space makes the Button two cells either way.
export const BAND_INFO_LABEL = BAND_ICON + ' '
export type BandLayout = { segs: Seg[]; text: string; width: number }

// slots in one group read as one thing (CHIP_GAP between): stalled dispatch with the QC chip. Other collapsed slots are their own groups.
// A slot the collapsed row no longer draws still gets a unique group, so a direct layoutBand of those slots does not join them.
const GROUP: Partial<Record<SlotId, number>> = { verdict: 0, fleet: 1, dispatch: 2, review: 2, hygiene: 3 }
const groupOf = (id: SlotId): number => GROUP[id] ?? 20 + id.charCodeAt(0)
const REASON_MAX = 48
const REASON_MIN = 8

// The collapsed row (PM 2026-11-16): verdict, fleet, stalled ⊘, QC, hygiene (source chip and ⚑N). The reason phrase is for >= 160.
// The source chip is not dropped. QC is not dropped. A caller that still passes position, unit, spend, quota or decisions gets the old width tags.
// Then, if the line still does not fit: the position's stage text is cut with `…`, then a directly passed unit slot goes, then the
// verdict WORD is shortened (the glyph stays). Never the verdict glyph, the i, the stalled count, QC or `⚑N`.
export function layoutBand(slots: Slot[], columns: number): BandLayout {
  const drop = new Set<string>()
  if (columns >= 160) { drop.add('dot'); drop.add('bar5'); drop.add('bar3') }
  else {
    for (const x of ['reason', 'walk', 'pct', 'bar10', 'age', 'fam', 'decisions']) drop.add(x)
    if (columns >= 120) drop.add('bar3')
    else {
      for (const x of ['bar5', 'kn', 'round', 'amt', 'position', 'qx']) drop.add(x)
      if (columns < 80) for (const x of ['unit', 'spend', 'quota']) drop.add(x)
    }
  }
  const rs: { text: string | null } = { text: null }
  let kept: Slot[] = slots.filter(s => !drop.has(s.id)).map(s => {
    const own = s.segs.filter(g => g.tag === undefined || !drop.has(g.tag))
    const r = own.find(g => g.tag === 'reason')
    if (r !== undefined) rs.text = r.text
    return { id: s.id, segs: own.filter(g => g.tag !== 'reason') }
  }).filter(s => s.segs.length > 0)
  const join = (list: Slot[]): Seg[] => {
    const out: Seg[] = []
    list.forEach((s, i) => {
      if (i > 0) out.push(groupOf(s.id) === groupOf(list[i - 1].id) ? ui.gapSeg(ui.CHIP_GAP) : sp(BAND_SEP, { color: PALETTE.structure }))
      out.push(...s.segs.map(g => ({ ...g, slot: s.id })))
    })
    out.push(sp(BAND_SEP, { color: PALETTE.structure }))
    return out
  }
  const widthOf = (g: Seg[]) => g.reduce((n, x) => n + displayWidth(x.text), 0) + displayWidth(BAND_INFO_LABEL)
  let segs = join(kept)
  // too long: the quota windows go first, before any other text is cut
  if (widthOf(segs) > columns && kept.some(s => s.id === 'quota')) { kept = kept.filter(s => s.id !== 'quota'); segs = join(kept) }
  let over = widthOf(segs) - columns
  if (over > 0) segs = segs.map(g => (g.tag === 'stage' ? { ...g, text: truncateToWidth(g.text, Math.max(2, displayWidth(g.text) - over)) } : g))
  // below the width table: a directly passed unit slot goes. Stalled, QC and hygiene stay.
  const fallbacks: ((s: Slot) => Slot | null)[] = [
    s => (s.id === 'unit' ? null : s),
  ]
  for (const f of fallbacks) {
    if (widthOf(segs) <= columns) break
    kept = kept.map(f).filter((s): s is Slot => s !== null && s.segs.length > 0)
    segs = join(kept)
  }
  // last: shorten the verdict WORD, the glyph stays; the i is never touched
  over = widthOf(segs) - columns
  if (over > 0) {
    const v = segs[0]
    const glyph = Array.from(v.text)[0]
    const target = displayWidth(v.text) - over
    segs = [{ ...v, text: target >= 2 ? truncateToWidth(v.text, target) : glyph }, ...segs.slice(1)]
  }
  // the verdict's reason phrase (wide bands only): whatever room is left, clipped, right after the verdict word
  const room = columns - widthOf(segs) - 1
  if (rs.text !== null && segs[0] !== undefined && kept[0] !== undefined && kept[0].id === 'verdict' && room >= REASON_MIN) { // widthOf() already counts the i, so room = free cells - 1 and the inserted ' ' + reason (1 + room) fills the line exactly
    segs = [segs[0], { ...sp(' ' + truncateToWidth(rs.text, Math.min(room, REASON_MAX)), { dim: true }), slot: 'verdict' }, ...segs.slice(1)]
  }
  return { segs, text: segs.map(g => g.text).join('') + BAND_INFO_LABEL, width: widthOf(segs) }
}

// What layoutBandLine may drop as the one line gets narrower (PM 01M78CB8). Order is the array order. `fleetStuck` is a legal id so a test can put the
// stuck count on a drop list; BAND_NARROW_STEPS does not contain it, and the verdict is not a drop id at all.
export type BandNarrowId = 'pet' | 'trend' | 'speed' | 'fleetWord' | 'fleetRun' | 'fleetWait' | 'fleetStuck' | 'quota' | 'bar10' | 'bar5' | 'bar3' | 'pct'
export const BAND_NARROW_STEPS: readonly (readonly BandNarrowId[])[] = [
  ['pet'],
  ['fleetWait'],
  ['fleetRun', 'fleetWord'],
  ['trend'],
  ['speed'],
]

const SPEED_DROP: ReadonlySet<BandNarrowId> = new Set(['pet', 'trend', 'speed'])
function narrowSpeed(speed: readonly ForgeSegment[] | null, drop: ReadonlySet<BandNarrowId>): ForgeSegment[] | null {
  if (speed === null || drop.has('speed')) return null
  const kept = speed.filter(g => {
    if (drop.has('pet') && (g.role === 'pet' || g.role === 'sep')) return false
    if (drop.has('trend') && (g.role === 'trend' || g.role === 'gap')) return false
    return true
  })
  return kept.length === 0 ? null : kept
}
function narrowSlots(slots: readonly Slot[], drop: ReadonlySet<BandNarrowId>): Slot[] {
  const segDrop = new Set<string>()
  for (const id of drop) if (!SPEED_DROP.has(id) && id !== 'quota') segDrop.add(id)
  const base = drop.has('quota') ? slots.filter(s => s.id !== 'quota') : slots.slice()
  if (segDrop.size === 0) return base
  return base.map(s => ({ ...s, segs: s.segs.filter(g => g.tag === undefined || !segDrop.has(g.tag)) })).filter(s => s.segs.length > 0)
}

export type BandLineLayout = { band: BandLayout; speed: ForgeSegment[] | null; applied: number }

function segTextWidth(segs: readonly { text: string }[]): number {
  return segs.reduce((n, s) => n + displayWidth(s.text), 0)
}

// The one width the one-line band shares. `segWidth` is the slot texts only (no i: layoutBand.width already added it, so callers pass the segs).
// The i label is 2 cells, the speed label is forgeBar's own width, and `more` is the dim `›` plus the space after it.
export function fittedBandWidth(segWidth: number, speed: readonly ForgeSegment[] | null, more: boolean): number {
  const speedW = speed === null || speed.length === 0 ? 0 : ui.forgeBar(speed).width
  const moreW = more ? displayWidth(GLYPHS.structure.goto) + 1 : 0
  return segWidth + displayWidth(BAND_INFO_LABEL) + speedW + moreW
}

// The row (register.ts) shortens the segs until `fittedBandWidth` fits the room. layoutBandLine does not: its last candidate is returned even when it
// overflows, so a pure caller at width 20 still has the verdict and the action fields that fit.
export function shrinkToFitted(segs: readonly Seg[], speed: readonly ForgeSegment[] | null, more: boolean, room: number): Seg[] {
  const out = segs.map(s => ({ ...s }))
  while (fittedBandWidth(segTextWidth(out), speed, more) > room && out.length > 0) {
    const last = out[out.length - 1]
    const w = displayWidth(last.text)
    if (w <= 1) { out.pop(); continue }
    const cut = truncateToWidth(last.text, w - 1)
    if (cut === last.text || displayWidth(cut) >= w) { out.pop(); continue }
    out[out.length - 1] = { ...last, text: cut }
  }
  return out
}

// v7.4 narrow band (PM): 艦隊, 待決 and tok/s stay. Drop other slots first, then fleet counts. Never cut the 待決 slot.
const V74_BAND_KEEP = new Set(['verdict', 'fleet', 'decide'])
function collapseBandSeps(segs: readonly Seg[]): Seg[] {
  const out: Seg[] = []
  for (const s of segs) {
    const prev = out[out.length - 1]
    if (s.slot === undefined && prev !== undefined && prev.slot === undefined) continue
    out.push(s)
  }
  while (out.length > 0 && out[0].slot === undefined) out.shift()
  return out
}
export function v74FitBand(segs: readonly Seg[], speed: readonly ForgeSegment[] | null, more: boolean, room: number): Seg[] {
  let out = segs.map(s => ({ ...s }))
  const width = (): number => fittedBandWidth(segTextWidth(out), speed, more)
  const dropSlot = (id: string): void => { out = out.filter(s => s.slot !== id) }
  while (width() > room) {
    const ids = [...new Set(out.map(s => s.slot).filter((id): id is string => id !== undefined && !V74_BAND_KEEP.has(id)))]
    if (ids.length === 0) break
    dropSlot(ids[ids.length - 1])
  }
  // Counts may go. The fleet word stays, so the segment is never an empty pair of separators.
  while (width() > room) {
    let at = -1
    for (let i = out.length - 1; i >= 0; i--) {
      const s = out[i]
      if (s.slot === 'fleet' && s.tag !== 'fleetWord' && s.tag !== undefined) { at = i; break }
    }
    if (at < 0) break
    out.splice(at, 1)
  }
  return collapseBandSeps(out)
}

// `columns` is the room for the indicator, the i, the speed label and, when `more` is set, the `›` cell (the caller already removed the tab strip and the one-cell gap).
// The width table is shown at least 120 columns. A candidate whose verdict word was shortened is refused and the next step is tried.
// The stuck count is not a step, so it is still on the line when every step has been applied.
// Verdict, fleet, stalled dispatch, QC and hygiene stay on the collapsed row. Nothing else is optional. The last candidate is returned even when it still overflows.
const BAND_OPTIONAL: readonly SlotId[] = []
export function layoutBandLine(slots: readonly Slot[], columns: number, speed: readonly ForgeSegment[] | null, steps: readonly (readonly BandNarrowId[])[] = BAND_NARROW_STEPS, more = false): BandLineLayout {
  const verdict = slots.find(s => s.id === 'verdict')?.segs[0]?.text ?? null
  const bandCols = columns >= 160 ? columns : Math.max(columns, 120)
  const fits = (c: BandLineLayout) => (verdict === null || c.band.segs[0]?.text === verdict) && fittedBandWidth(segTextWidth(c.band.segs), c.speed, more) <= columns
  const search = (list: readonly Slot[]): BandLineLayout => {
    let last: BandLineLayout | null = null
    for (let n = 0; n <= steps.length; n++) {
      const drop = new Set<BandNarrowId>()
      for (const step of steps.slice(0, n)) for (const id of step) {
        if (id === 'fleetWord' && columns >= 120) continue // U1: wide bands always name the fleet group.
        drop.add(id)
      }
      const band = layoutBand(narrowSlots(list, drop), bandCols)
      const nextSpeed = narrowSpeed(speed, drop)
      last = { band, speed: nextSpeed, applied: n }
      if (fits(last)) return last
    }
    return last as BandLineLayout
  }
  let list = slots.slice()
  let last = search(list)
  for (const id of BAND_OPTIONAL) {
    if (fits(last)) break
    if (!list.some(s => s.id === id)) continue
    list = list.filter(s => s.id !== id)
    last = search(list)
  }
  return last
}

// a non-ok snapshot: one dim line `<reason> │ i `, the reason cut to fit
export function plainBandText(reason: string, columns: number): string {
  return truncateToWidth(reason.replace(/\s*\n\s*/g, ' '), Math.max(1, columns - displayWidth(BAND_SEP) - displayWidth(BAND_INFO_LABEL)))
}

// ---- the panel's tabs: Now (absorbs the stage walk) · Dispatch · Review (absorbs the decisions) · Spend · Hygiene · Fleet (every lane's work, console C1 v0) · ? (the legend) ----
export const PANE_TABS = ['now', 'decide', 'dispatch', 'review', 'spend', 'hygiene', 'fleet', 'legend'] as const
export type PaneTab = (typeof PANE_TABS)[number]
// a band slot pressed opens the pane on the tab that explains it; position and unit live in Now's 目前位置 section, which the press also unfolds
const SLOT_TAB: Partial<Record<SlotId, PaneTab>> = { verdict: 'now', fleet: 'fleet', dispatch: 'dispatch', review: 'review', hygiene: 'hygiene', decide: 'decide' }
export const slotTab = (id: SlotId): PaneTab => SLOT_TAB[id] ?? (id === 'quota' || id === 'spend' ? 'spend' : id === 'decisions' ? 'decide' : 'now')
export const slotUnfolds = (id: SlotId): string | null => (id === 'position' || id === 'unit' ? SECTION.where : id === 'quota' ? SECTION.limits : null)
export const tabLabel = (tab: PaneTab, t: T): string => t('tab.' + tab)

// What a pane line is drawn with: the translator and the pane's width in cells (rules and bars size themselves to it)
export type PaneCtx = { t: T; cols: number; expanded?: ReadonlySet<string>; folded?: ReadonlySet<string>; decide?: DecideView; fleet?: FleetView | null } // fleet: the Fleet tab's data (fleet.ts), null before the first fetch

// ---- the 待決 tab: what the owner picked and typed, and what was already sent. The pane keeps it in $.state (`autopilot.decide`, types/index.d.ts), keyed by the
// decision id; `inputs` says whether the surface draws text fields (a phone does not). The reply is one machine-readable prompt: the head line, then one line per
// answered question `<id>｜<first 30 characters of the question> → <answer>[｜補充：<note>]`, or `→ 都不選｜補充：<note>` when the owner picked none of the options. These strings are a wire format the model reads back, so they are not
// in the locale tables and do not change with the language. ----
// `hold`: cards the owner pressed send on that still sit in the undo window (id -> the clock time the window ends); nothing is claimed or sent until then.
// `pending` holds the frozen sends (DecideJob below): the one place a send's progress lives, mirrored to the store. `unsent`, `claiming`, `answeredFirst`, `seq`, `titles`
// and `lostAck` are the marks decidephase.ts `step` moves for a state without jobs; the running pane writes jobs only.
// `fixing`: sent cards the owner reopened with 改答案 (id -> the clock time it was reopened); their next send is a correction line, not a first answer.
// `answeredFirst`: cards another session answered first while this one was holding an answer (id -> the OTHER side's registered answer, null = unreadable, and the owner's losing pick index).
export type AnsweredFirst = { answer: string | null; pick: number | null; title?: string } // title: the card as it was last listed (undokey1224 必修1: the line names the card)
export type DecideState = { picks: Record<string, number>; notes: Record<string, string>; sent: Record<string, number>; clean?: Record<string, U.CleanResult>; hold?: Record<string, number>; unsent?: Record<string, number>; claiming?: Record<string, number>; fixing?: Record<string, number>; dismissed?: Record<string, number>; dismissConfirmId?: string; answeredFirst?: Record<string, AnsweredFirst>; seq?: Record<string, number>; titles?: Record<string, string>; lostAck?: Record<string, true>; pending?: DecideJob[]; done?: Record<string, DoneSend> }
// what went out for a sent card (01MB34RQ): the job is gone by then and the card may have left the list, but its own result line still names it
export type DoneSend = { title: string; choice: string | null; note: string | null }
// One frozen send (undomin1-1224): everything the send needs, frozen when the owner pressed send, so every step after the countdown reads the job and never
// re-checks the list, the picks or the snapshot (a card that left the list changes nothing; the registration result is the only verdict on "answered elsewhere").
// `seq` rises once per freeze; an async result whose seq is no longer the current job of its card is dropped.
// `stage`: holding = the countdown runs (u takes it back), sending = the countdown ended and the registration runs in the background, unsent = the last
// attempt did not send (the answer is kept; send again). `answerId` exists only after a successful registration; `taken`/`winner` say another seat answered first.
export type DecideJob = {
  id: string
  seq: number
  title: string // the card title, or its question when the card has none: the notice lines name it
  card: LiveDecision // the card as frozen at press time
  answer: ClaimAnswer // decideAnswer's result at press time
  entry: 'page' | 'v74' // which send entry froze it: page = decision-claim, v74 = the card store close
  correction: boolean // a reopened card: its send is one [待決回覆·更正] line and is never claimed
  until: number // the clock ms the countdown ends
  stage: 'holding' | 'sending' | 'unsent'
  answerId?: string | null // the registration's answer_id; null = registered on a host with no courier, undefined = not registered
  error?: string // why the last attempt did not send
  taken?: boolean // another seat answered the card first (the registration said so)
  winner?: string // that seat's answer, when the registration result carried it
  resent?: boolean // this countdown re-sends a job that already sat unsent: u puts it back unsent whole instead of dropping it (undomin3-1224)
}
// the undo window between pressing send and the send (operator, 2026-11-08): the card stays on the pane and shows 撤回 with the seconds left
export const DECIDE_UNDO_MS = 10_000
export const NO_DECIDE: DecideState = { picks: {}, notes: {}, sent: {} }
export type DecideView = DecideState & { inputs: boolean; batch?: import('./decidebatch').DecideBatch; now?: number } // now: the clock time of this draw, for the seconds left in an undo window
export const DECIDE_REPLY_HEAD = '[待決回覆]'
// the first line of a correction of an answer that was already sent (scripts/lib/decide-line.js parseCorrectionLine reads it; hooks/advisory-relay.js records it on the card)
export const DECIDE_FIX_HEAD = '[待決回覆\u00b7更正]'
const DECIDE_ARROW = '\u2192' // written as an escape: it is wire text the model parses, never a glyph the pane draws (ui-lint L2 keeps drawn glyphs in GLYPHS)
// wire text the model on the receiving end reads as "owner picked none of the options and wrote their own answer in the note"
export const DECIDE_NONE = '都不選'
const DECIDE_NOTE_MARK = '｜補充：'
const DECIDE_EXCERPT = 30
const flat = (s: string): string => s.replace(/\s+/g, ' ').trim()
const excerptOf = (q: string): string => { const cs = [...flat(q)]; return cs.length <= DECIDE_EXCERPT ? cs.join('') : cs.slice(0, DECIDE_EXCERPT).join('') + '…' }
// a question the dialog of the asking session answers itself: the pane shows it but never answers it (a second answer would be a duplicate)
export const decideDialog = (d: LiveDecision): boolean => d.origin === 'ask_user_question'
// a question the owner can answer from the pane: it has an id, is a decision card (not a step/look card), the pane is the way to answer it, and it was not sent yet
export const decideOpen = (d: LiveDecision, st: DecideState): boolean => d.id !== null && !isStepCard(d) && !decideDialog(d) && (st.sent[d.id] === undefined || st.fixing?.[d.id] !== undefined)
// a card whose send was pressed and whose undo window is still running
export const decideHeld = (d: LiveDecision, st: DecideState): boolean => d.id !== null && st.hold?.[d.id] !== undefined
// a sent card the owner reopened to correct
export const decideFixing = (d: LiveDecision, st: DecideState): boolean => d.id !== null && st.fixing?.[d.id] !== undefined
// a card frozen into a job takes no edit while its countdown runs or its registration runs, and also none once the registration
// succeeded (answerId set, null counts: the answer is at the courier already); an unregistered `unsent` job stays editable
export const decideJobLocks = (st: DecideState, id: string | null): boolean => id !== null && (st.pending ?? []).some(j => j.id === id && (j.stage !== 'unsent' || j.answerId !== undefined))
// the frozen sends that can go out again on the next send press (undomin3-1224): the unsent jobs no other seat took. holdSend revives them
// whatever the list and the picks look like now, so every send surface counts them into its sendable cards — a card already counted there
// must not count its job too (the caller dedupes by id)
export const decideResendable = (st: DecideState): DecideJob[] => (st.pending ?? []).filter(j => j.stage === 'unsent' && j.taken !== true).sort((a, b) => a.seq - b.seq)
// the picked option of a question (an index that is still one of its options), else null
export const decidePick = (d: LiveDecision, st: DecideState): number | null => {
  const k = d.id === null ? undefined : st.picks[d.id]
  return k !== undefined && Number.isInteger(k) && k >= 0 && k < d.options.length ? k : null
}
const decideNote = (d: LiveDecision, st: DecideState): string => flat(d.id === null ? '' : st.notes[d.id] ?? '')
// one question is ONE line of the reply: line breaks in a label or a typed text become blanks (`flat`), and `｜` in a free text is the separator, so it is replaced
const wire = (s: string): string => flat(s).replace(/｜/g, '|')
// which option the question recommends: its `recommendation` text equals an option's label, or one starts with the other (a recommendation often adds a reason); null = none
export function recommendedIndex(d: LiveDecision): number | null {
  const r = d.recommendation === null ? '' : flat(d.recommendation).toLowerCase()
  if (r === '') return null
  const labels = d.options.map(o => flat(o.label).toLowerCase())
  const exact = labels.indexOf(r)
  if (exact >= 0) return exact
  const part = labels.findIndex(l => l !== '' && (r.startsWith(l) || l.startsWith(r)))
  return part >= 0 ? part : null
}
// the answer line of one question, or null when nothing is answered (an option question needs a pick or a non-empty note, a free one needs text)
// `answerId` (F4): the id the fleet courier returned when this card's answer was claimed (mods/live/decideundo.ts). It is the LAST `｜` field of the line, which is where hooks/advisory-relay.js
// reads it (scripts/lib/decide-line.js parseDecideLine); fleet ids are alphanumeric and the hook only accepts [0-9A-Za-z]{20,40}. No id (claim failed, timed out, no courier): no field.
export function decideLine(d: LiveDecision, st: DecideState, answerId?: string | null): string | null {
  if (d.id === null || isStepCard(d) || decideDialog(d)) return null
  const note = decideNote(d, st)
  const pick = decidePick(d, st)
  const notePart = note === '' ? '' : DECIDE_NOTE_MARK + wire(note)
  const answer = d.options.length === 0 ? wire(note) : pick === null ? (note === '' ? '' : DECIDE_NONE + notePart) : wire(d.options[pick].label) + notePart
  return answer === '' ? null : d.id + '｜' + wire(excerptOf(d.question)) + ' ' + DECIDE_ARROW + ' ' + answer + (answerId === undefined || answerId === null || answerId === '' ? '' : '｜' + answerId)
}
// what the band's 附註／其他回答 button puts in the prompt box (`$.prompt.fill`, never a submit): the head line, then the answer line of this card up to the point where the owner types on.
// An option card ends in `｜補充：` after the picked label (`都不選` when none is picked); a free-text card ends after the arrow. The text before the cursor is byte-for-byte what decideLine writes
// for the same card, so the owner pressing Enter sends a line the relay reads like the pane's own. Null: the card has no id or belongs to a dialog (nothing to answer from here).
export function decideFillText(d: LiveDecision, st: DecideState): string | null {
  if (d.id === null || isStepCard(d) || decideDialog(d)) return null
  const pick = decidePick(d, st)
  const head = d.id + '｜' + wire(excerptOf(d.question)) + ' ' + DECIDE_ARROW + ' '
  return DECIDE_REPLY_HEAD + '\n' + (d.options.length === 0 ? head : head + (pick === null ? DECIDE_NONE : wire(d.options[pick].label)) + DECIDE_NOTE_MARK)
}
// what `fleet decision claim` is given for this card: the picked option's label, or the typed text (a free card, or an option card where none was picked and a note was typed).
// Both are the same strings decideLine writes into the line (before `wire`), because the hook compares the line's answer with what the courier stored.
export type ClaimAnswer = { option: string; freeText?: string } | { freeText: string }
export function decideAnswer(d: LiveDecision, st: DecideState): ClaimAnswer | null {
  if (decideLine(d, st) === null) return null
  const pick = decidePick(d, st)
  if (d.options.length > 0 && pick !== null) { const note = decideNote(d, st); return note === '' ? { option: d.options[pick].label } : { option: d.options[pick].label, freeText: note } } // option + note (補充): both reach the courier
  return { freeText: decideNote(d, st) }
}
// the correction line of a reopened card: `[待決回覆·更正] <id> → <answer>[｜補充：<note>]`; no excerpt, no answer id (the courier takes one claim per card, so a correction is not claimed)
export function decideCorrectionLine(d: LiveDecision, st: DecideState): string | null {
  if (decideLine(d, st) === null || d.id === null) return null
  const note = decideNote(d, st)
  const pick = decidePick(d, st)
  const notePart = note === '' ? '' : DECIDE_NOTE_MARK + wire(note)
  const answer = d.options.length === 0 ? wire(note) : pick === null ? DECIDE_NONE + notePart : wire(d.options[pick].label) + notePart
  return DECIDE_FIX_HEAD + ' ' + d.id + ' ' + DECIDE_ARROW + ' ' + answer
}
// the reply to send now: every open question that has an answer, in list order; null when there is none. A reopened card is not here: it goes out as its own correction line.
// `answerIds`: the claimed answer_id of the cards that have one (decideundo.ts); a card without one is sent without an id.
export function decideReply(list: readonly LiveDecision[], st: DecideState, answerIds: Readonly<Record<string, string>> = {}): { text: string; ids: string[] } | null {
  const rows = list.filter(d => decideOpen(d, st) && !decideFixing(d, st)).flatMap(d => { const line = decideLine(d, st, answerIds[d.id as string]); return line === null ? [] : [{ id: d.id as string, line }] })
  return rows.length === 0 ? null : { text: [DECIDE_REPLY_HEAD, ...rows.map(r => r.line)].join('\n'), ids: rows.map(r => r.id) }
}
// the panel is exactly as wide as the body the host gives it (rules, bars and wrapping all size to it); no body width known -> the default
export const DEFAULT_PANE_COLS = 76
export const paneWidth = (bodyColumns: number | null | undefined): number => (typeof bodyColumns === 'number' && Number.isFinite(bodyColumns) ? Math.max(20, Math.floor(bodyColumns)) : DEFAULT_PANE_COLS)



// ---- wrapping: panel text is never clipped. A line wider than the pane breaks at spaces, after a `/`, and between CJK characters; its continuation
// lines are indented by `hang` (kv rows: under the value column; other rows: their own leading blanks). Only a single unbreakable token longer than
// a whole line is hard-broken. A line that fits is returned untouched.
const CLOSING_PUNCT = '）」』、。，；：！？)]}】》〉,.;:!?'
type WrapCh = { ch: string; si: number; w: number; u?: true; a?: number } // u: part of an http(s) address, never split; a: part of the ANSI escape sequence with this id (0 cells wide, never split)
function wrapLine(l: PaneLine, cols: number): PaneLine[] {
  if (displayWidth(l.text) <= cols) return [l]
  const base: Seg[] = l.segs ?? [{ text: l.text, ...(l.color !== undefined ? { color: l.color } : l.warn ? { color: PALETTE.attention } : {}), ...(l.bold ? { bold: true } : {}), ...(l.dim ? { dim: true } : {}) }]
  const chars: WrapCh[] = []
  base.forEach((s, si) => { for (const ch of s.text) chars.push({ ch, si, w: cellWidth(ch.codePointAt(0) as number) }) })
  const joined = chars.map(c => c.ch).join('')
  for (const sp of urlSpans(joined)) for (let k = sp.start; k < sp.end; k++) chars[k].u = true // spans are in code points, as `chars` is
  ansiSpans(joined).forEach((sp, id) => { for (let k = sp.start; k < sp.end; k++) { chars[k].a = id + 1; chars[k].w = 0 } })
  const lead = (l.text.match(/^ */) as RegExpMatchArray)[0].length
  const hang = Math.min(l.hang ?? lead, Math.max(0, Math.floor(cols / 2)))
  const prefixW = l.hang ?? lead // the row's own prefix width as declared; `hang` is that clamped for continuation lines, so it cannot say where the prefix ends on a narrow pane
  // tokens: runs of blanks, and runs of other characters that end after a `/` or a wide (CJK) character
  const tokens: { cs: WrapCh[]; blank: boolean; w: number }[] = []
  for (const c of chars) {
    const blank = c.ch === ' '
    const last = tokens[tokens.length - 1]
    const lastCh = last === undefined ? null : last.cs[last.cs.length - 1]
    const closing = !blank && last !== undefined && !last.blank && CLOSING_PUNCT.includes(c.ch)
    const inUrl = c.u === true && lastCh !== null && lastCh.u === true
    const inEsc = c.a !== undefined && lastCh !== null && lastCh.a === c.a
    const escOpen = c.a !== undefined && !inEsc && last !== undefined && !last.blank // an escape sequence joins the word before it (it is 0 cells wide), never starts a break
    const joins = inUrl || inEsc || escOpen || closing || last !== undefined && last.blank === blank && !(lastCh !== null && (lastCh.ch === '/' || lastCh.w === 2)) && !(c.w === 2 && lastCh !== null && lastCh.w !== 2 && !blank)
    if (joins) { last.cs.push(c); last.w += c.w } else tokens.push({ cs: [c], blank, w: c.w })
  }
  const lines: WrapCh[][] = []
  let cur: WrapCh[] = []
  let w = 0
  let content = false
  const pad = (n: number): WrapCh[] => Array.from({ length: n }, () => ({ ch: ' ', si: -1, w: 1 }))
  const newLine = () => {
    while (cur.length > 0 && cur[cur.length - 1].ch === ' ') cur.pop()
    lines.push(cur)
    cur = pad(hang)
    w = hang
    content = false
  }
  for (const tk of tokens) {
    if (tk.blank) {
      if (!content && lines.length > 0) continue // a blank at the start of a continuation line
      if (w + tk.w <= cols) { cur.push(...tk.cs); w += tk.w } else newLine()
      continue
    }
    const urlTk = tk.cs.some(c => c.u === true)
    if (w + tk.w > cols && content && !(urlTk && lines.length === 0 && w <= prefixW)) newLine() // an address that is the first thing after the row's own prefix stays (first line only: a continuation line starts at the clamped hang, which can be under the prefix width, so w <= prefixW there says nothing): it overflows rather than leaving the prefix alone
    if (w + tk.w <= cols) { cur.push(...tk.cs); w += tk.w; content = true; continue }
    if (urlTk) { cur.push(...tk.cs); w += tk.w; content = true; continue } // an address longer than a whole line overflows it (never split)
    for (const c of tk.cs) { // one token longer than a whole line: hard-break it
      if (c.w > 0 && w + c.w > cols && content) newLine() // an escape sequence (0 cells) is never where a line breaks
      cur.push(c); w += c.w; content = true
    }
  }
  while (cur.length > 0 && cur[cur.length - 1].ch === ' ') cur.pop()
  if (cur.length > 0 || lines.length === 0) lines.push(cur)
  // a continuation line holding a single glyph is a widow: pull the previous line's last word (or last character) down beside it
  if (lines.length > 1) {
    const lastLine = lines[lines.length - 1]
    const body = lastLine.slice(hang)
    if (body.length === 1) {
      const prev = lines[lines.length - 2]
      let k = prev.length
      while (k > hang && prev[k - 1].ch !== ' ') k--
      if (k === hang || k === prev.length) { k = prev.length - 1; while (k > hang && CLOSING_PUNCT.includes(prev[k].ch)) k-- } // no blank to break at: move one character, with any closing punctuation joined to it
      const moved = prev.slice(k)
      const rest = prev.slice(0, k)
      while (rest.length > 0 && rest[rest.length - 1].ch === ' ') rest.pop()
      const gap: WrapCh[] = moved[moved.length - 1]?.w === 2 || body[0].w === 2 ? [] : [{ ch: ' ', si: -1, w: 1 }]
      const merged = [...pad(hang), ...moved, ...gap, ...body]
      const mw = merged.reduce((n, c) => n + c.w, 0)
      if (rest.length > hang && mw <= cols) { lines[lines.length - 2] = rest; lines[lines.length - 1] = merged }
    }
  }
  return lines.map(cs => {
    const text = cs.map(c => c.ch).join('')
    if (l.segs === undefined) return carry(l, Object.assign({}, l, { text, hang: undefined, wrap: undefined }))
    const segs: Seg[] = []
    let run = ''
    let at = -2
    const flush = () => { if (run !== '') segs.push(at < 0 ? { text: run } : { ...base[at], text: run }); run = '' }
    for (const c of cs) { if (c.si !== at) { flush(); at = c.si } run += c.ch }
    flush()
    return carry(l, { text, segs, ...(l.toggle !== undefined ? { toggle: l.toggle } : {}), ...(l.goto !== undefined ? { goto: l.goto } : {}) }) // every piece of a wrapped toggle line stays pressable and keeps its goto; a made line's pieces stay made
  })
}
export const wrapLines = (lines: PaneLine[], cols: number): PaneLine[] => lines.flatMap(l => wrapLine(l, cols))

// the Now tab's foldable sections (what waits for you never folds); the ids share the toggle channel with the recent groups, hence the prefix
export const SECTION = { where: 'sec:now.where', account: 'sec:account', recent: 'sec:now.recent', limits: 'sec:limits', today: 'sec:today', last24: 'sec:last24' } as const
export const isSectionId = (id: string): boolean => id.startsWith('sec:') || /^(now|decide|dispatch|review|spend|hygiene|fleet|legend)\./.test(id)
const BG_EXIT = /^\[exited with code (\d+)\]$/
export const exitCodeOf = (tail: string | null): number | null => {
  if (tail === null) return null
  const m = BG_EXIT.exec(tail.trim())
  return m === null ? null : Number(m[1])
}

// ================= Recent prompts (the Now tab's trailing section) =================
// The last RECENT_MAX real prompts of this session, each with the assistant's reply, from $.session.messages(). Pure functions only: grouping, redaction
// (secret-shaped strings become ***, in code, no model call) and the line builders. The tick (register.ts) owns the cache and the expanded set.
export type SessionMsg = { role: 'user' | 'assistant'; text: string; toolUses?: unknown[]; toolResults?: unknown[] }
export type RecentGroup = { id: string; prompt: string; reply: string }
export const RECENT_MAX = 3
export const RECENT_COLLAPSED_CHARS = 60
export const RECENT_EXPANDED_LINES = 20
const RECENT_STORE_CHARS = 8000 // what one prompt / reply keeps: the pane shows at most ~20 lines of it
// a user message that starts with one of these is something the harness injected, not something the person typed
export const INJECTED_PREFIXES: readonly string[] = ['<system-reminder>', '<task-notification>', '<local-command-', '<command-name>', '<command-message>', '<command-args>']

const REDACTIONS: { re: RegExp; to: string }[] = [
  { re: /github_pat_[A-Za-z0-9_]{16,}/g, to: '***' },
  { re: /\bgh[posu]_[A-Za-z0-9]{16,}/g, to: '***' },
  { re: /\bsk-[A-Za-z0-9_-]{16,}/g, to: '***' },
  { re: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/g, to: 'Bearer ***' },
  { re: /\bAKIA[0-9A-Z]{16}\b/g, to: '***' },
  { re: /\bxox[abprs]-[A-Za-z0-9-]{8,}/g, to: '***' },
]
export function redactSecrets(text: string): string {
  let out = text
  for (const r of REDACTIONS) out = out.replace(r.re, r.to)
  return out
}

export function isRealPrompt(m: SessionMsg): boolean {
  if (m.role !== 'user' || typeof m.text !== 'string') return false
  const head = m.text.trim()
  if (head === '') return false
  if (Array.isArray(m.toolResults) && m.toolResults.length > 0) return false
  return !INJECTED_PREFIXES.some(p => head.startsWith(p))
}

// cut on a code-point boundary: a UTF-16 slice can split a surrogate pair into a stray replacement glyph
const clip = (s: string) => (s.length > RECENT_STORE_CHARS ? s.slice(0, /[\uD800-\uDBFF]/.test(s[RECENT_STORE_CHARS - 1]) ? RECENT_STORE_CHARS - 1 : RECENT_STORE_CHARS) : s)

export function groupRecent(messages: readonly SessionMsg[], max: number = RECENT_MAX): RecentGroup[] {
  const groups: { id: string; prompt: string; replies: string[] }[] = []
  messages.forEach((m, i) => {
    if (isRealPrompt(m)) groups.push({ id: String(i), prompt: m.text.trim(), replies: [] })
    else if (m.role === 'assistant' && groups.length > 0 && typeof m.text === 'string' && m.text.trim() !== '') groups[groups.length - 1].replies.push(m.text.trim())
  })
  return groups.slice(-max).map(g => ({ id: g.id, prompt: clip(redactSecrets(g.prompt)), reply: clip(redactSecrets(g.replies.join('\n\n'))) }))
}

// Recompute only when the transcript changed (message count, plus the newest message's length: the engine keeps just the newest 4096, so a full
// transcript's count stops moving). `computed` counts the recomputations.
export function makeRecentTracker() {
  let key = ''
  let value: RecentGroup[] | null = null
  const tracker = {
    computed: 0,
    update(sid: string, messages: readonly SessionMsg[]): RecentGroup[] | null {
      const last = messages.length > 0 ? messages[messages.length - 1] : undefined
      const k = sid + ':' + messages.length + ':' + (last === undefined || typeof last.text !== 'string' ? 0 : last.text.length)
      if (k === key) return value
      key = k
      tracker.computed++
      value = groupRecent(messages)
      return value
    },
  }
  return tracker
}

export const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim()
export function collapsedPrompt(prompt: string): string {
  const cps = [...oneLine(prompt)]
  return cps.length > RECENT_COLLAPSED_CHARS ? cps.slice(0, RECENT_COLLAPSED_CHARS).join('') + '…' : cps.join('')
}

// ================= Background work (rows of the Now tab's working section) =================
// What the session left running: background Bash commands (asked for, or moved to the background by a timeout) and Monitor watches, scanned from
// $.session.messages(), plus the subagents $.agent.list() reports running. A task ends on a <task-notification> that carries a <status> (a Monitor
// event notification has none), or on a TaskStop of its id, or, for a result flagged `backgroundEndsWithFinalResponse`, on the next real prompt.
// Session resume (BL-0002, verified on Claude Code 2.1.358): the resumed process scans the transcript and writes a <task-notification> with
// <status>stopped/failed for each live task with no record of its end; an aggregate summary carries several <task-id> tags in one notification
// (plus internal __orphan_summary__:* scan markers), so every listed id ends its row. No timer and no heuristic guess about the owner.
// Known gap: a task that ends mid-turn keeps its row until the turn ends, because its notification waits in the input queue, not in the messages.
export type BgKind = 'shell' | 'monitor'
export type BgTask = { id: string; kind: BgKind; label: string; output: string | null; lastEvent: string | null }
export type ActivityItem = { kind: BgKind | 'agent'; label: string; detail: string | null; tail: string | null; quietMs: number | null; output?: string | null } // output: the file the command writes to (a press on its tail opens it)
const BG_LABEL_CHARS = 200
const BG_TAIL_CHARS = 300

const strOf = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : null)
const oneLineClip = (s: string, n: number): string => { const cps = [...oneLine(s)]; return cps.length > n ? cps.slice(0, n).join('') + '…' : cps.join('') }
// A row label from text Claude or a subagent wrote: one line, secrets masked, clipped.
export const bgLabel = (s: string): string => oneLineClip(redactSecrets(s), BG_LABEL_CHARS)
const tagOf = (chunk: string, tag: string): string | null => { const m = new RegExp('<' + tag + '>([\\s\\S]*?)</' + tag + '>').exec(chunk); return m === null ? null : m[1].trim() }
const tagsOf = (chunk: string, tag: string): string[] => {
  const re = new RegExp('<' + tag + '>([\\s\\S]*?)</' + tag + '>', 'g')
  const out: string[] = []
  for (let m = re.exec(chunk); m !== null; m = re.exec(chunk)) {
    const v = m[1].trim()
    if (v !== '') out.push(v)
  }
  return out
}

// one task-notification block: its ids (an aggregate resume notification lists several task ids), its status (absent on a Monitor event) and its event text
type BgNote = { taskIds: string[]; toolUseIds: string[]; status: string | null; event: string | null }
function notesOf(text: string): BgNote[] {
  return text.split('<task-notification>').slice(1).map(chunk => ({ taskIds: tagsOf(chunk, 'task-id'), toolUseIds: tagsOf(chunk, 'tool-use-id'), status: tagOf(chunk, 'status'), event: tagOf(chunk, 'event') }))
}

export function scanBackground(messages: readonly SessionMsg[]): BgTask[] {
  const tasks: (BgTask & { toolUseId: string; turn: number; endsWithFinal: boolean })[] = []
  const ended = new Set<string>()
  const events = new Map<string, string>()
  let turn = 0 // real prompts seen so far: a new one means the turn that started a task has ended
  for (const m of messages) {
    if (m === null || typeof m !== 'object') continue
    if (isRealPrompt(m)) turn++
    if (m.role === 'user' && typeof m.text === 'string' && m.text.includes('<task-notification>')) {
      for (const n of notesOf(m.text)) {
        if (n.status !== null && !/^(running|pending)$/i.test(n.status)) {
          for (const id of n.taskIds) ended.add(id)
          for (const id of n.toolUseIds) ended.add(id)
        } else if (n.event !== null) {
          for (const id of n.taskIds) events.set(id, n.event)
        }
      }
      continue
    }
    if (m.role !== 'assistant' || !Array.isArray(m.toolUses)) continue
    for (const raw of m.toolUses) {
      if (raw === null || typeof raw !== 'object') continue
      const u = raw as { tool_use_id?: unknown; tool?: unknown; input?: unknown; result?: unknown; text?: unknown; isError?: unknown }
      if (u.isError === true) continue // refused: nothing started
      const input = u.input !== null && typeof u.input === 'object' ? (u.input as Record<string, unknown>) : {}
      const stored = u.result !== null && typeof u.result === 'object'
      const result = stored ? (u.result as Record<string, unknown>) : {}
      const text = typeof u.text === 'string' ? u.text : ''
      // The result text is the fallback only when no result was stored (headless): a stored foreground result's text is the command's own output.
      const fromText = (re: RegExp): string | null => (stored ? null : (re.exec(text)?.[1] ?? null))
      const toolUseId = typeof u.tool_use_id === 'string' ? u.tool_use_id : ''
      if (u.tool === 'TaskStop') {
        const id = strOf(input.task_id) ?? strOf(input.shell_id)
        if (id !== null) ended.add(id)
        continue
      }
      let kind: BgKind
      let id: string | null
      if (u.tool === 'Bash') {
        kind = 'shell'
        id = strOf(result.backgroundTaskId) ?? fromText(/^Command running in background with ID: (\S+?)\./) // keyed on the result: a timed-out foreground command moves to the background too
      } else if (u.tool === 'Monitor') {
        kind = 'monitor'
        id = strOf(result.taskId) ?? fromText(/^Monitor started \(task (\S+?),/)
      } else continue
      if (id === null) continue
      const label = strOf(input.description) ?? strOf(input.command) ?? id
      // The output file is named after the task id, so only a path ending in `<id>.output` is taken.
      const output = kind === 'shell' ? (new RegExp('written to: (\\S+/' + id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\.output)').exec(text)?.[1] ?? null) : null
      // Source: Claude Code 2.1.300 Bash result schema, `backgroundEndsWithFinalResponse`: "True when this backgrounded command is terminated at its
      // caller's final response, so no completion notification can follow (a synchronous subagent's command, or a headless session ...)". So it shows up
      // mainly in a synchronous subagent or headless. The evidence that the turn is over is a later real prompt; until then the command is still running.
      tasks.push({ id, toolUseId, kind, label: bgLabel(label), output, lastEvent: null, turn, endsWithFinal: result.backgroundEndsWithFinalResponse === true })
    }
  }
  return tasks
    .filter(task => !ended.has(task.id) && !(task.toolUseId !== '' && ended.has(task.toolUseId)) && !(task.endsWithFinal && task.turn < turn))
    .map(({ toolUseId: _u, turn: _t, endsWithFinal: _e, ...task }) => ({ ...task, lastEvent: events.has(task.id) ? oneLineClip(redactSecrets(events.get(task.id) as string), BG_TAIL_CHARS) : null }))
}

// The last line a background command printed: escape codes stripped, a progress bar's `\r` redraws reduced to the final one, secrets masked.
export function lastOutputLine(text: string): string | null {
  // eslint-disable-next-line no-control-regex
  const plain = text.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
  const lines = plain.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const parts = lines[i].split('\r').filter(p => p.trim() !== '')
    if (parts.length > 0) return oneLineClip(redactSecrets(parts[parts.length - 1]), BG_TAIL_CHARS)
  }
  return null
}

// ================= Account and quota =================
// The rate-limit windows come from `$.session.usage().rateLimits` (empty off a subscription or before the first reading); the account from
// Claude Code's own `~/.claude.json` `oauthAccount` (verified by reading the real file; the mods API has no account getter, and `$.settings`
// says it never reads that file). Only these fields are taken from it.
export type QuotaWindow = { kind: string; pct: number; resetsAtMs: number | null }
export type AccountView = { email: string | null; name: string | null; org: string | null; role: string | null; plan: string | null; extraUsage: boolean }
// account: undefined = no tick / the file was not read; null = read, no Claude account (API key or a third-party provider)
export type AccountSnap = { account: AccountView | null | undefined; quota: QuotaWindow[] }

const QUOTA_ORDER = ['five_hour', 'seven_day', 'spend_limit']
export function readQuota(v: unknown): QuotaWindow[] {
  if (!Array.isArray(v)) return []
  const out: QuotaWindow[] = []
  for (const w of v) {
    if (w === null || typeof w !== 'object') continue
    const { kind, percentUsed, resetsAt } = w as { kind?: unknown; percentUsed?: unknown; resetsAt?: unknown }
    if (typeof kind !== 'string' || kind === '' || typeof percentUsed !== 'number' || !Number.isFinite(percentUsed)) continue
    const at = typeof resetsAt === 'string' ? Date.parse(resetsAt) : NaN
    const reading = { kind, pct: Math.max(0, percentUsed), resetsAtMs: Number.isFinite(at) ? at : null }
    const i = out.findIndex(o => o.kind === kind)
    if (i < 0) out.push(reading)
    else if (reading.pct > out[i].pct) out[i] = reading // one row per kind: the most used reading
  }
  const rank = (k: string) => { const i = QUOTA_ORDER.indexOf(k); return i < 0 ? QUOTA_ORDER.length : i }
  return out.sort((a, b) => rank(a.kind) - rank(b.kind))
}

// `claude_max` + `default_claude_max_20x` -> `claude max · 20x`
function planText(type: unknown, tier: unknown): string | null {
  const ty = typeof type === 'string' && type !== '' ? type.replace(/_/g, ' ') : null
  const mult = typeof tier === 'string' ? /_(\d+x)$/.exec(tier)?.[1] ?? null : null
  if (ty === null) return mult
  return mult === null ? ty : ty + ' · ' + mult
}
// null = the file has no `oauthAccount` (an API-key login); the email is shown whole (owner's call), every text goes through bgLabel (one line, masked)
export function readAccount(text: string | null): AccountView | null | undefined {
  if (text === null) return undefined
  const parsed = parseJson(text)
  if (!parsed.ok || !isObject(parsed.value)) return undefined
  const a = parsed.value.oauthAccount
  if (!isObject(a)) return null
  const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? bgLabel(v) : null)
  const email = str(a.emailAddress)
  if (email === null && str(a.accountUuid) === null) return null
  return { email, name: str(a.displayName), org: str(a.organizationName), role: str(a.organizationRole), plan: planText(a.organizationType, a.organizationRateLimitTier), extraUsage: a.hasExtraUsageEnabled === true }
}

// the shown percent is floored, so text and colour agree (79.9 shows 79% uncoloured) and 100% means the limit is reached
const quotaPct = (pct: number): number => floorPercent(pct / 100)
// used share of a window: the spend slot's thresholds, from the shared contract
const quotaColor = (pct: number): ThemeKey | undefined => spendColor(pct, 100)
const QUOTA_ID: Record<string, string> = { five_hour: 'band.q_5h', seven_day: 'band.q_7d', spend_limit: 'band.q_cap' } // not `$`: the spend slot's `$60` sits beside it

// `5h 42% 7d 18%`: the known windows only, each label dim and its percent coloured; below 120 columns only the most used window stays
export function slotQuota(q: readonly QuotaWindow[] | null | undefined, t: T = T_EN): Slot | null {
  const known = (q ?? []).filter(w => QUOTA_ID[w.kind] !== undefined)
  if (known.length === 0) return null
  const top = known.reduce((m, w) => (w.pct > m.pct ? w : m), known[0])
  const segs: Seg[] = []
  for (const w of known) {
    const tag = w === top ? undefined : 'qx'
    const c = quotaColor(w.pct)
    if (segs.length > 0) segs.push(sp(' ', { tag: 'qx' })) // a separator only matters while two windows show
    segs.push(sp(t(QUOTA_ID[w.kind]) + ' ', { dim: true, ...(tag === undefined ? {} : { tag }) }), sp(quotaPct(w.pct) + '%', { ...(c === undefined ? {} : { color: c }), ...(tag === undefined ? {} : { tag }) }))
  }
  return { id: 'quota', segs }
}

export const QUOTA_KEYS: Record<string, string> = { five_hour: 'label.quota_5h', seven_day: 'label.quota_7d', spend_limit: 'label.quota_spend' }

// ================= Dispatch =================

// the subject `stateOf('run', …)` classifies (design plan §3.3). `fresh` is the producer's own freshness test, read once in paneRows; an ended row is never fresh.
export const runSubject = (r: LivePaneRow): RunSubject => ({ rc: r.rc, final_status: r.final_status, stall: r.stall, fresh: r.fresh, starting: r.starting })
// when a run ended (ms): the manifest's ended_at, else started_at + elapsed_s (the producer freezes elapsed_s at the end); null = unknown
export function runEndedMs(r: LivePaneRow): number | null {
  const end = r.ended_at === null ? NaN : Date.parse(r.ended_at)
  if (Number.isFinite(end)) return end
  if (r.final_status === null) return null // the producer freezes elapsed_s only for a run that really ended; a dead process without ended_at keeps counting, so it cannot date the end
  const start = r.started_at === null ? NaN : Date.parse(r.started_at)
  return Number.isFinite(start) && r.elapsed_s !== null ? start + r.elapsed_s * 1000 : null
}
// F5 (§2.5): a finished run older than FRESH_MS.dispatch is counted in the section chip and not listed; unknown times keep the run listed
export const runAgedOut = (r: LivePaneRow, nowMs: number | null): boolean => {
  const end = runEndedMs(r)
  return r.ended && nowMs !== null && end !== null && isStale('dispatch', nowMs - end)
}

// band-kind predicates: tabs.ts asks the band what it is without spelling a state word (lint L7)
export const bandAsks = (b: BandView): boolean => b.kind === 'decide' || b.kind === 'stalled' || b.kind === 'waiting'
export const bandIsDecide = (b: BandView): boolean => b.kind === 'decide'
export const bandIsStalled = (b: BandView): boolean => b.kind === 'stalled'
export const bandIsWaiting = (b: BandView): boolean => b.kind === 'waiting'
export const bandIsQuiet = (b: BandView): boolean => b.kind === 'running' || b.kind === 'idle'

export function bandCardNote(cur: LiveDecision | undefined, locked: boolean, fill: unknown | null): { note: string | null; doneId: string | null } {
  const isStep = cur !== undefined && isStepCard(cur)
  const optN = cur === undefined || cur.id === null || decideDialog(cur) ? 0 : cur.options.length
  const note = cur === undefined || locked || fill !== null ? null
    : isStep ? 'decide.step_hint'
    : optN === 0 ? (cur.id === null || !decideDialog(cur) ? 'decide.in_chat' : 'decide.in_dialog') : null
  const doneId = isStep && cur.id !== null && !locked ? cur.id : null
  return { note, doneId }
}
