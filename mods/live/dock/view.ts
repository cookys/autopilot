// mods/live/dock/view.ts - 01MB34RQ: builds the plain data a DockPainter draws. Pure: everything comes in as arguments; no file, no process, no state change.
import { phaseOf } from '../decidephase'
import { answerParts, sendList } from '../decideundo'
import type { DecideState, LiveDecision, LiveSnapshot } from '../model'
import { PICK_KEYS, fleetLines, pickKeys } from '../v74/contract'
import type { DecideCard, PmStatus, PmTask } from '../v74/contract'
import type { OneRowInput } from '../band-onerow'
import type { T } from '../i18n'
import type { DockCard, DockDecide, DockNow, DockResult, DockStatus, DockTab, DockView, DockWaiting } from './types'

export type DockInput = {
  nowMs: number
  page: string
  tabs: readonly { key: string; id: string }[]
  keyboardHeld: boolean
  scroll: number
  band: OneRowInput | null // the last one-row band's input
  speeds: readonly number[]
  snapshot: LiveSnapshot | null
  pm: PmStatus | null
  pmFetchedMs: number | null
  pmError: string | null
  cards: readonly DecideCard[] | null // already in the order the cursor walks
  cardsFetchedMs: number | null
  cardsError: string | null
  state: DecideState
  pool: readonly LiveDecision[] // the same cards a send press works on
  cursor: number
  noteOpen: boolean
  noteDraft: string
  noteSink: string | null
  backgroundOpen: boolean
  t: T
}

const age = (nowMs: number, atMs: number | null): number | null => (atMs === null || !Number.isFinite(atMs) ? null : Math.max(0, nowMs - atMs))

// Why a send did not go out, as one plain sentence. The registration's raw error stays in the job; it is never shown.
export function failureText(id: string, state: DecideState, t: T): string | null {
  const phase = phaseOf(id, state)
  const job = (state.pending ?? []).find(j => j.id === id)
  if (phase === 'lost') {
    const winner = job?.winner ?? state.answeredFirst?.[id]?.answer ?? ''
    return winner === '' ? t('dock.fail.taken') : t('dock.fail.taken_with', { answer: winner })
  }
  if (phase !== 'unsent') return null
  if (job === undefined) return t('dock.fail.not_sent')
  if (job.answerId !== undefined) return t('dock.fail.reply')
  if (/timed? ?out|timeout/i.test(job.error ?? '')) return t('dock.fail.timeout')
  return job.error === undefined ? t('dock.fail.not_sent') : t('dock.fail.register')
}

const statusOf = (id: string, state: DecideState): DockCard['status'] => {
  const phase = phaseOf(id, state)
  return phase === 'holding' ? 'countdown' : phase === 'claiming' ? 'sending' : phase === 'sent' ? 'sent' : phase === 'unsent' || phase === 'lost' ? 'failed' : 'open'
}
const secondsLeft = (id: string, state: DecideState, nowMs: number): number | null => {
  const until = state.hold?.[id]
  return until === undefined ? null : Math.max(0, Math.ceil((until - nowMs) / 1000))
}

function decideOf(i: DockInput): DockDecide {
  const state = i.state
  const sorted = i.cards
  const cards: DockCard[] | null = sorted === null ? null : sorted.map(c => {
    const keys = pickKeys(c.options)
    const picked = state.picks[c.id]
    return {
      id: c.id, title: c.title, question: c.question, background: c.background,
      options: c.options.map((o, k) => ({ letter: k < PICK_KEYS.length ? keys[k] || PICK_KEYS[k] : '', label: o.label, detail: o.detail, recommended: o.recommended, picked: picked === k })),
      note: state.notes[c.id] ?? '', status: statusOf(c.id, state), failure: failureText(c.id, state, i.t), secondsLeft: secondsLeft(c.id, state, i.nowMs),
    }
  })
  const willSend = sendList(i.pool, state).map(j => ({ id: j.id, title: j.title, ...answerParts(j.answer) }))
  const results = new Map<string, DockResult>()
  for (const [id, d] of Object.entries(state.done ?? {})) {
    if (phaseOf(id, state) !== 'sent') continue
    results.set(id, { id, title: d.title, choice: d.choice, note: d.note, status: 'sent', failure: null, secondsLeft: null })
  }
  for (const j of state.pending ?? []) {
    const status = statusOf(j.id, state)
    if (status === 'open') continue
    results.set(j.id, { id: j.id, title: j.title, ...answerParts(j.answer), status, failure: failureText(j.id, state, i.t), secondsLeft: secondsLeft(j.id, state, i.nowMs) })
  }
  const cursor = cards === null || cards.length === 0 ? 0 : Math.max(0, Math.min(cards.length - 1, i.cursor))
  return { ageMs: age(i.nowMs, i.cardsFetchedMs), readFailed: i.cardsError !== null, cards, cursor, noteOpen: i.noteOpen, noteDraft: i.noteDraft, noteSink: i.noteSink, backgroundOpen: i.backgroundOpen, willSend, results: [...results.values()] }
}

// A task waits when it says what it waits on, or its state says so.
const WAITING_STATES: ReadonlySet<string> = new Set(['waiting', 'blocked', 'blocked_human'])

// waiting_on is `task:<id>`, `card:<id>`, `person:<addr> msg:<id>`, `go:<task>`, `release:…`, `resource:…`. Only what it (and the named task) says is used.
export function waitingOf(task: PmTask, byId: ReadonlyMap<string, PmTask>, nowMs: number): DockWaiting {
  const raw = task.waiting_on === null ? '' : task.waiting_on.trim()
  let who: string | null = null
  let what: string | null = null
  const person = /^person:(\S+)/.exec(raw)
  const ref = /^(?:task|go):([^\s@]+)/.exec(raw)
  if (person !== null) who = person[1]
  else if (ref !== null) {
    const other = byId.get(ref[1])
    who = other === undefined || other.owner === '' ? null : other.owner
    what = other === undefined || other.title === '' ? raw : other.title
  } else if (raw !== '') what = raw
  return {
    taskId: task.id, title: task.title, owner: task.owner === '' ? null : task.owner, who, what,
    etaMs: task.next_evidence_due_ms === null ? null : task.next_evidence_due_ms - nowMs,
    progress: task.last_progress, progressAgeMs: age(nowMs, task.last_progress_at_ms),
  }
}

function nowOf(i: DockInput): DockNow {
  const tasks = i.pm === null ? [] : i.pm.projects.flatMap(p => p.tasks)
  const byId = new Map(tasks.flatMap(x => [[x.id, x], [x.short_id, x]] as const))
  const qc = i.snapshot?.detail.qc ?? null
  const ctxRaw = /^(\d+)%$/.exec(i.snapshot?.metrics?.ctx ?? '')
  return {
    ageMs: age(i.nowMs, i.pmFetchedMs),
    readFailed: i.pmError !== null,
    projects: i.pm === null ? [] : fleetLines(i.pm).map(l => ({ name: l.project, mark: l.mark, stuck: l.counts.stuck, overdue: l.counts.overdue, running: l.counts.running, waiting: l.counts.waiting })),
    waiting: tasks.filter(x => (x.waiting_on !== null && x.waiting_on.trim() !== '') || WAITING_STATES.has(x.state)).map(x => waitingOf(x, byId, i.nowMs)),
    session: { elapsedMs: age(i.nowMs, i.snapshot?.detail.session_started_ms ?? null), contextPct: ctxRaw === null ? null : Number(ctxRaw[1]) },
    push: qc === null ? null : { owed: qc.state === 'owed', range: qc.range ?? null, protectedFiles: qc.protected_files_count ?? null },
    decidedForYou: (i.snapshot?.detail.decisions?.rows ?? []).map(r => ({ text: r.decision, ageMs: age(i.nowMs, r.at === null || r.at === undefined ? null : Date.parse(r.at)) })),
  }
}

function statusLine(i: DockInput, cards: readonly DockCard[] | null): DockStatus {
  const b = i.band
  const cardId = b?.reminder.cardId ?? null
  const card = cards?.find(c => c.id === cardId)
  return {
    needs: card === undefined ? null : { cardId: card.id, question: card.question, hasRecommendation: card.options.some(o => o.recommended) },
    lines: { stalled: b?.line.stalled ?? null, running: b?.line.running ?? null, failed: b?.line.failed ?? null, waiting: b?.line.waiting ?? null },
    linesAgeMs: age(i.nowMs, i.pmFetchedMs),
    pendingCount: b?.pend.count ?? null,
    sourceKind: (i.snapshot?.detail.load_source?.source === 'dev' ? 'dev' : i.snapshot?.detail.load_source?.source === 'cache' ? 'cache' : i.snapshot?.detail.load_source === null || i.snapshot?.detail.load_source === undefined ? null : 'unknown'),
    sourceFlags: b?.source.flags ?? null,
    qc: b?.qc.status ?? 'none',
    tps: b?.tps.value ?? null,
    speedHistory: i.speeds,
  }
}

export function buildDockView(i: DockInput): DockView {
  const decide = decideOf(i)
  const tabs: DockTab[] = i.tabs.map(x => ({ key: x.key, id: x.id, current: x.id === i.page }))
  return { nowMs: i.nowMs, page: i.page, tabs, keyboardHeld: i.keyboardHeld, scroll: i.scroll, status: statusLine(i, decide.cards), now: nowOf(i), decide }
}

