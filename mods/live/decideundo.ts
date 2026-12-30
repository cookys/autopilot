// mods/live/decideundo.ts - the 待決 send step as one frozen job per card (undomin1-1224, task 01MAHJ9DP4NJ91ZB3VJ0AG12VJ).
//
//   press an option      -> only SELECTS (applyPick): the card stays open, pick and note can still change
//   press send           -> holdSend: every answered card is frozen into one DecideJob (model.ts) in its 10 s countdown; nothing is registered, written or sent
//   press undo           -> undoHold: a job still in `holding` is dropped; nothing was registered, pick and note are kept
//   the countdown ends   -> tickHold: due jobs flip holding -> sending in ONE update (only the jobs that flip are acted on) and go to the batch sender
//   the batch sender     -> sendNow: each job's registration runs in the background (decision-claim, or the card store close for v7.4); when the whole batch has a result,
//                           the registered ones compose ONE `[待決回覆]` prompt (line ends with the answer_id, as always), the prompt is awaited, and only then is the card marked sent
//
// Every step after the freeze reads only the job: never the list, the picks or the snapshot again. An async result whose seq is no longer
// the current job of its card is dropped. A card whose registration or prompt failed stays `unsent` with its answer; sending again
// reuses a registration that already succeeded (its answer_id) and registers nothing.
//
// Pure of the engine: the clock, the state, the registration and the prompt are injected (UndoDeps / SendDeps), so a test drives time by hand and register.ts wires the real ones.
import { DECIDE_UNDO_MS, DECIDE_REPLY_HEAD, NO_DECIDE, decideAnswer, decideCorrectionLine, decideFixing, decideHeld, decideJobLocks, decideLine, decideOpen, decideReply } from './model'
import type { ClaimAnswer, DecideJob, DecideState, LiveDecision } from './model'

// The registration of one job: `decision-claim.js` (entry page) or the card store close (entry v74), run by register.ts.
// ok with answer_id null = registered on a host with no courier that speaks `fleet decision` (its line goes out without an id).
// already = the card was answered elsewhere first; winner is that seat's answer when the result carried it.
export type ClaimResult = { ok: boolean; answer_id: string | null; reason: string | null; already?: boolean; winner?: string | null }
export type ClaimCard = (card: { id: string; question: string }, answer: ClaimAnswer) => Promise<ClaimResult>

export type UndoDeps = {
  now: () => Promise<number>
  read: () => Promise<DecideState>
  update: (fn: (s: DecideState) => DecideState) => Promise<void>
  pool: (st: DecideState) => LiveDecision[] // the cards that can be acted on now (decidebatch.ts actionable)
}
// the real send posts; only register.ts sendDecide holds the one prompt.submit (ui-lint allowlist), so only it builds these.
// `register` is the entry's registration step; it owns its own timeout (the claim process limit / the close's), so a job always settles.
export type SendDeps = UndoDeps & {
  post: (text: string) => Promise<unknown>
  register: (job: DecideJob) => Promise<ClaimResult>
  onSendFailed?: (reason: string, ids: string[]) => void
}

const dropIds = <V,>(r: Record<string, V> | undefined, ids: readonly string[]): Record<string, V> => Object.fromEntries(Object.entries(r ?? {}).filter(([i]) => !ids.includes(i)))
// a card that was sent (and not reopened) or whose send is frozen or running takes no edit; a job whose registration already
// succeeded locks the card too (the answer is at the courier — an unsent job without one can still be changed and sent again)
const locked = (s: DecideState, id: string): boolean => (s.sent[id] !== undefined && s.fixing?.[id] === undefined) || s.hold?.[id] !== undefined || decideJobLocks(s, id)

// A press on an option: select it (pressing the selected one again unselects). Nothing is sent or marked sent.
export function applyPick(s: DecideState, id: string, k: number): DecideState {
  if (locked(s, id)) return s
  const picks = { ...s.picks }
  if (picks[id] === k) delete picks[id]
  else picks[id] = k
  return { ...s, picks }
}

let jobSeq = 0
// the next seq: one past the larger of what this process issued and what the state still holds, so a job read back from the
// store after a restart (its seq can be anything) never collides with a fresh freeze nor has a fresh one overwrite it
const nextSeq = (s: DecideState): number => {
  jobSeq = (s.pending ?? []).reduce((n, j) => Math.max(n, j.seq), jobSeq) + 1
  return jobSeq
}
// the answer's picks and notes as a DecideState shim, so the frozen card and answer go through the same decideLine / decideCorrectionLine as everything else
export const jobState = (job: DecideJob): DecideState => {
  const note = 'freeText' in job.answer && job.answer.freeText !== undefined ? job.answer.freeText : ''
  const pick = 'option' in job.answer ? job.card.options.findIndex(o => o.label === job.answer.option) : -1
  return { ...NO_DECIDE, picks: pick >= 0 ? { [job.id]: pick } : {}, notes: { [job.id]: note } }
}
// jobs read back from the store at startup: a countdown from a gone process never sends by itself, so everything arrives as `unsent`.
// Their seqs are the highest this process has seen (the next freeze must not reuse one).
export const unsentJobs = (jobs: readonly DecideJob[]): DecideJob[] => {
  for (const j of jobs) jobSeq = Math.max(jobSeq, j.seq)
  return jobs.map(j => ({ ...j, stage: 'unsent' as const, until: 0 }))
}
// a plugin reload lands here (register.ts ensureLiveStart): a job that was mid-registration goes back to `unsent` (the notice shows,
// the owner sends again, nothing is registered twice), a countdown that was still running keeps its `until` and sends exactly once
export const reloadedJobs = (jobs: readonly DecideJob[]): DecideJob[] => jobs.map(j => (j.stage === 'sending' ? { ...j, stage: 'unsent' as const } : j))
// both answers come from decideAnswer, so their field order is the same and a JSON compare is the whole truth
const sameAnswer = (a: ClaimAnswer, b: ClaimAnswer): boolean => JSON.stringify(a) === JSON.stringify(b)

// The open cards that carry an answer (a pick, or a note alone): a card with neither is never sent. A taken card never sends again (undomin4-1224):
// its job is the 已有人先答 notice until the owner moves on.
function sendable(pool: readonly LiveDecision[], st: DecideState): LiveDecision[] {
  const takenIds = new Set((st.pending ?? []).filter(j => j.taken === true).map(j => j.id))
  return pool.filter(c => c.id !== null && decideOpen(c, st) && !decideHeld(c, st) && decideLine(c, st) !== null && !takenIds.has(c.id as string))
}
// What a send press would freeze right now (01MB34RQ: the drawing shows it before the press): holdSend's cards, then the unsent jobs they do not cover.
export function sendList(pool: readonly LiveDecision[], st: DecideState): { id: string; title: string; answer: ClaimAnswer }[] {
  const jobs = st.pending ?? []
  const cards = sendable(pool, st).flatMap(c => {
    const answer = decideAnswer(c, st)
    const old = jobs.find(j => j.id === c.id)
    if (answer === null || old?.stage === 'holding' || old?.stage === 'sending') return []
    const frozen = old !== undefined && old.stage === 'unsent' && !old.correction && old.answerId !== undefined
    return [{ id: c.id as string, title: c.title ?? c.question, answer: frozen ? old.answer : answer }]
  })
  const revived = jobs.filter(j => j.stage === 'unsent' && j.taken !== true && !cards.some(x => x.id === j.id))
  return [...cards, ...revived.map(j => ({ id: j.id, title: j.title, answer: j.answer }))]
}
// Send pressed: the answered open cards are frozen into jobs, and every `unsent` job that is not taken re-enters the countdown from
// itself — even when its card left the list and the picks are gone (a reopened conversation). A job whose registration already
// succeeded (answerId set, null counts) is sent again with its frozen answer and answer_id (its card is locked, the pick cannot
// change); an unregistered one takes the card's current answer when it differs. Returns the frozen jobs' ids.
export async function holdSend(d: UndoDeps, entry: 'page' | 'v74' = 'page'): Promise<string[]> {
  await flushRollbacks() // a keypress is a writable moment: a rollback a refused update left behind lands before this freeze
  const st = await d.read()
  const cards = sendable(d.pool(st), st)
  if (cards.length === 0 && !(st.pending ?? []).some(j => j.stage === 'unsent' && j.taken !== true)) return []
  const now = await d.now()
  const until = now + DECIDE_UNDO_MS
  let frozen: string[] = []
  await d.update(s => {
    const before = s.pending ?? []
    // the 已有人先答 notice clears on the next send; every unsent job re-enters below (through the cards or revived), so kept holds only the
    // jobs this send does not touch — the taken notices, the countdowns and the in-flight sends (undomin4-1224 keeps the original job
    // of a holding or sending card whole). An unsent job kept here AND revived would sit in pending twice.
    const kept = before.filter(j => j.taken === true || j.stage === 'holding' || j.stage === 'sending')
    const jobs: DecideJob[] = cards.flatMap(c => {
      const answer = decideAnswer(c, s)
      if (answer === null) return []
      const old = before.find(j => j.id === c.id)
      // a card whose job is mid-countdown or mid-registration keeps its original job (undomin4-1224): a re-freeze would hand out a
      // new seq and the in-flight registration's result would land nowhere — the same card registered twice
      if (old !== undefined && (old.stage === 'holding' || old.stage === 'sending')) return []
      // a send again from the job: an unregistered job whose answer the owner changed takes the new answer, everything else goes out as it was frozen
      if (old !== undefined && old.stage === 'unsent' && !old.correction && (old.answerId !== undefined || sameAnswer(old.answer, answer)))
        return [{ ...old, seq: nextSeq(s), until, stage: 'holding' as const, resent: true }]
      return [{
        id: c.id as string, seq: nextSeq(s), title: c.title ?? c.question, card: c, answer,
        // a correction stays a correction (undomin4-1224): the old job's verdict stands even when the fixing mark is gone and the answer changed
        entry, correction: old !== undefined ? old.correction : decideFixing(c, s), until, stage: 'holding',
        ...(old !== undefined && old.answerId !== undefined ? { answerId: old.answerId } : {}),
        ...(old !== undefined && old.stage === 'unsent' ? { resent: true } : {}),
      }]
    })
    // the unsent jobs the cards above did not cover: their frozen card and answer stand, whatever the list and the picks say now
    const revived = before.filter(j => j.stage === 'unsent' && j.taken !== true && !jobs.some(x => x.id === j.id))
      .map(j => ({ ...j, seq: nextSeq(s), until, stage: 'holding' as const, resent: true }))
    frozen = [...jobs, ...revived].map(j => j.id)
    if (frozen.length === 0) return s
    return { ...s, hold: { ...(s.hold ?? {}), ...Object.fromEntries(frozen.map(i => [i, until])) }, pending: [...kept, ...jobs, ...revived] }
  })
  return frozen
}

// Undo pressed: a job still in its countdown is dropped whole — nothing was registered, the pick and the note stay as they were. A resent
// job (it sat unsent before this countdown, undomin3-1224) goes back to `unsent` whole instead: answerId, answer and error reason survive.
export async function undoHold(d: UndoDeps, id: string): Promise<void> {
  await flushRollbacks() // a keypress is a writable moment (undomin5-1224)
  await d.update(s => {
    const job = (s.pending ?? []).find(j => j.id === id)
    if (job === undefined || job.stage !== 'holding') return s
    const pending = job.resent === true
      ? (s.pending ?? []).map(j => (j === job ? { ...j, stage: 'unsent' as const } : j))
      : (s.pending ?? []).filter(j => j !== job)
    return { ...s, hold: dropIds(s.hold, [id]), pending }
  })
}

// The elsewhere notices clear when the owner moves the cursor or sends the next card. `ids` limits it to the notices the owner has
// actually been shown (undokey1224: a verdict that lands between the draw and the key is not acknowledged by that key).
export async function clearTaken(d: UndoDeps, ids?: ReadonlySet<string>): Promise<void> {
  const cleared = (j: DecideJob): boolean => j.stage === 'unsent' && j.taken === true && (ids === undefined || ids.has(j.id))
  const st = await d.read()
  if (!(st.pending ?? []).some(cleared)) return
  await d.update(s => ({ ...s, pending: (s.pending ?? []).filter(j => !cleared(j)) }))
}

// undokey1224 rule 1: the countdown of these jobs ended after their card left the list: nothing is registered, they stay `unsent` with their answer.
export async function parkUnsent(d: UndoDeps, jobs: readonly DecideJob[]): Promise<void> {
  const seqs = new Set(jobs.map(j => j.seq))
  await d.update(s => ({ ...s, pending: (s.pending ?? []).map(j => (seqs.has(j.seq) && j.stage === 'sending' ? { ...j, stage: 'unsent' as const } : j)) }))
}
// The read-only lookup found another seat's registered answer for a parked job: it becomes `taken` exactly like a rejected registration. Only the
// run that was looked up (id + seq, still unsent) changes: a job sent again or taken back since then drops the late result (rule 10).
export async function takeParked(d: UndoDeps, id: string, seq: number, winner: string): Promise<void> {
  await d.update(s => {
    if (!(s.pending ?? []).some(j => j.id === id && j.seq === seq && j.stage === 'unsent' && j.taken !== true)) return s
    return {
      ...s,
      pending: (s.pending ?? []).map(j => (j.id === id && j.seq === seq ? { ...j, taken: true, winner } : j)),
      picks: dropIds(s.picks, [id]),
      notes: dropIds(s.notes, [id]),
    }
  })
}

let ticking = false
// One tick of the timer: the due jobs flip holding -> sending FIRST (so an undo landing meanwhile finds nothing, and the next tick cannot send them
// twice), then go out to the batch sender. `idle` is true when no card is left in a countdown, so the caller can stop its timer.
export async function tickHold(d: UndoDeps, send: (batch: DecideJob[]) => unknown): Promise<{ idle: boolean }> {
  if (ticking) return { idle: false }
  ticking = true
  try {
    await flushRollbacks() // a tick is a writable moment: a kept rollback lands before this tick reads or writes
    const st = await d.read()
    const now = await d.now()
    const due = (st.pending ?? []).filter(j => j.stage === 'holding' && j.until <= now)
    if (due.length > 0) {
      let batch: DecideJob[] = []
      await d.update(s => {
        const take = (s.pending ?? []).filter(j => j.stage === 'holding' && j.until <= now)
        if (take.length === 0) return s
        const flipped = take.map(j => ({ ...j, stage: 'sending' as const }))
        batch = flipped
        const bySeq = new Map(flipped.map(j => [j.seq, j] as const))
        return { ...s, hold: dropIds(s.hold, flipped.map(j => j.id)), pending: (s.pending ?? []).map(j => bySeq.get(j.seq) ?? j) }
      })
      if (batch.length > 0) await send(batch)
    }
    return { idle: Object.keys((await d.read()).hold ?? {}).length === 0 }
  } finally {
    ticking = false
  }
}

// 改答案 pressed on a card that was sent from here: it is editable again, with the pick and note it was sent with.
export async function reopen(d: UndoDeps, id: string): Promise<void> {
  await flushRollbacks() // a keypress is a writable moment (undomin5-1224)
  const at = await d.now()
  await d.update(s => (s.sent[id] === undefined || s.hold?.[id] !== undefined ? s : { ...s, fixing: { ...(s.fixing ?? {}), [id]: at } }))
}

// v7.4 s: the card store close of ONE frozen job (open-decision.js close, the same step writeV74Answers always ran), before any model turn.
// Only a card whose close succeeded is registered; a failed close (non-zero exit, timeout, no script) comes back `failed`. A close whose
// output shows the card was answered elsewhere first comes back `taken` with that seat's answer — the close's own verdict, nothing else is queried.
export type CloseRun = { ok: boolean; output: string; reason?: string } // reason: the close script's first stderr line (0cfe5499e01)
// open-decision.js close prints this on stdout (claim exit 3, claimBeforeClose), followed by the console answer as one JSON object
const ALREADY_ANSWERED = 'already answered on the console:'
const winnerOf = (output: string): string => {
  const at = output.indexOf(ALREADY_ANSWERED)
  if (at < 0) return ''
  const line = output.slice(at + ALREADY_ANSWERED.length).split('\n')[0].trim()
  try {
    const v: unknown = JSON.parse(line)
    if (v !== null && typeof v === 'object') {
      const o = v as Record<string, unknown>
      for (const k of ['answer', 'answer_text', 'free_text', 'option']) if (typeof o[k] === 'string' && (o[k] as string) !== '') return o[k] as string
    }
  } catch (_e) { // not JSON: the raw text is the answer
  }
  return line
}
export async function writeV74Answers(d: {
  cards: readonly LiveDecision[]
  state: DecideState
  now: number
  run: (args: string[]) => Promise<boolean | CloseRun> // a plain boolean is the pre-undomin2 shape (no output to read the verdict from)
  post?: (text: string) => Promise<unknown>
}): Promise<{ state: DecideState; failed: string[]; taken: { id: string; winner: string }[] }> {
  const ready = d.cards.filter(c => c.id !== null && decideOpen(c, d.state) && decideLine(c, d.state) !== null
    && !(d.state.pending ?? []).some(j => j.id === c.id && j.taken === true)) // a taken card is not closed again (undomin4-1224)
  const sent = { ...d.state.sent }
  const closed: LiveDecision[] = []
  const failed: string[] = []
  const taken: { id: string; winner: string }[] = []
  for (const c of ready) {
    const id = c.id as string
    const ans = decideAnswer(c, d.state)
    if (ans === null) continue
    const hasNote = ans.freeText !== undefined && ans.freeText !== ''
    if (!('option' in ans) && !hasNote) continue
    const args = ['close', '--id', id]
    if ('option' in ans) args.push('--option', ans.option)
    if (hasNote) args.push('--free-text', ans.freeText as string)
    const r: boolean | CloseRun = await d.run(args).catch(() => false)
    const ok = typeof r === 'boolean' ? r : r.ok
    const output = typeof r === 'boolean' ? '' : r.output
    // the output is read FIRST (undomin4-1224): a close that found the card answered elsewhere prints the marker and may still
    // exit non-zero — it is `taken` either way, the exit code alone decides only when there is no marker
    if (output.includes(ALREADY_ANSWERED)) taken.push({ id, winner: winnerOf(output) })
    else if (ok) { sent[id] = d.now; closed.push(c) } else failed.push(id)
  }
  const next: DecideState = { ...d.state, sent }
  if (d.post !== undefined && closed.length > 0) {
    const reply = decideReply(closed, d.state)
    if (reply !== null) void d.post(reply.text).catch(() => undefined)
  }
  return { state: next, failed, taken }
}

// a rollback whose state update was refused (the store busy, a host refusal) waits here: the job and the moment it
// was sent are kept in memory, and the next moment the state can be written (a tick, a keypress) completes the
// rollback first, so the card reads unsent again before anything else redraws or writes over it (undomin5-1224).
const pendingRollbacks: { d: SendDeps; jobs: readonly DecideJob[]; at: number; patch: { error: string } }[] = []
let flushingRollbacks: Promise<boolean> | null = null
// retry every kept rollback, oldest first; one that bounces again stays queued for the next moment.
export function flushRollbacks(): Promise<boolean> {
  if (flushingRollbacks !== null) return flushingRollbacks
  if (pendingRollbacks.length === 0) return Promise.resolve(false)
  const due = pendingRollbacks.splice(0, pendingRollbacks.length)
  flushingRollbacks = (async () => {
    let restored = false
    for (const r of due) {
      try { await rollbackSent(r.d, r.jobs, r.at, r.patch); restored = true }
      catch (_e) { pendingRollbacks.push(r) }
    }
    return restored
  })().finally(() => { flushingRollbacks = null })
  return flushingRollbacks
}

// the batch sender: the countdown of `batch` ended. Every job's registration runs here (a correction is never claimed; a job whose
// registration already succeeded is not registered again); the panel does not wait — the caller fires this without awaiting. When the
// whole batch has a result, the registered first answers compose ONE `[待決回覆]` prompt and the corrections one line each; the prompt
// is issued and the cards are marked sent at once (like the online version — a prompt.submit can take long), and a refusal afterwards
// takes the sent mark back and leaves the job `unsent` with its answer: the notice row says 這張還沒送出, and sending again reuses the
// answer_id this job already earned. Returns what happened for the caller's bookkeeping: sent = the cards actually marked sent,
// closed = the v7.4 cards whose card store close succeeded (the store write stands even when the prompt was refused), failed = the jobs that ended `unsent`.
export async function sendNow(d: SendDeps, batch: readonly DecideJob[]): Promise<{ sent: string[]; closed: string[]; failed: DecideJob[] }> {
  if (batch.length === 0) return { sent: [], closed: [], failed: [] }
  const sentIds: string[] = []
  // every result is written back the moment the job has one (undomin4-1224: by id + seq, only while the job is still the `sending`
  // one this batch flipped), and the write mirrors to the store like any other — one slow registration never sits on the batch
  const writeBack = async (done: DecideJob): Promise<void> => {
    await d.update(s => {
      const takenIds = done.taken === true ? [done.id] : []
      return {
        ...s,
        pending: (s.pending ?? []).map(j => (j.id === done.id && j.seq === done.seq && j.stage === 'sending' ? done : j)),
        // a taken card keeps no answer of ours (undomin4-1224): the next send must not carry it out again
        picks: dropIds(s.picks, takenIds),
        notes: dropIds(s.notes, takenIds),
      }
    })
  }
  const settled = await Promise.all(batch.map(async job => {
    if (job.correction || job.answerId !== undefined) return job // a correction is never claimed; a registered job keeps its answer_id
    try {
      const r = await d.register(job)
      const done = r.ok
        ? { ...job, answerId: r.answer_id }
        : { ...job, stage: 'unsent' as const, ...(r.already === true ? { taken: true } : {}), ...(r.winner != null && r.winner !== '' ? { winner: r.winner } : {}), error: r.reason ?? 'claim failed' }
      await writeBack(done)
      return done
    } catch (e) {
      const done = { ...job, stage: 'unsent' as const, error: e instanceof Error ? e.message : String(e) }
      await writeBack(done)
      return done
    }
  }))
  // the jobs still `sending` with a result of this batch: the registered first answers, as they now stand in pending
  let live: DecideJob[] = []
  await d.update(s => {
    const results = new Map(settled.map(j => [j.seq, j] as const))
    live = (s.pending ?? []).filter(j => j.stage === 'sending' && results.has(j.seq))
    return s
  })
  const at = await d.now()
  // the refusal of one prompt is handled in the callback (undomin4-1224: rollback, log and redraw land there), never by waiting on
  // the post: a prompt.submit that never answers must not sit on the rest of the batch or on the caller's bookkeeping
  const refuse = (jobs: readonly DecideJob[], ids: readonly string[], err: unknown): void => {
    const reason = err instanceof Error ? err.message : String(err ?? 'unknown error')
    try { d.onSendFailed?.(reason, [...ids]) } catch (_e) { /* a bad notice never takes the sender down */ }
    // the callback runs after the dispatch that spawned the post: a late engine call can be refused (host rule). A refused
    // rollback (the state update bounced) is kept for the next writable moment — the answer must not vanish with one bounce.
    void rollbackSent(d, jobs, at, { error: reason }).catch(() => pendingRollbacks.push({ d, jobs, at, patch: { error: reason } }))
  }
  // the post is fired here (undomin5-1224): a synchronous throw and a rejected promise take the same refusal path, and
  // neither blocks the batch's later posts — a first answer whose post throws on the spot must not sit on the corrections.
  const fire = (text: string, jobs: readonly DecideJob[], ids: readonly string[]): void => {
    try { void Promise.resolve(d.post(text)).then(undefined, err => refuse(jobs, ids, err)) }
    catch (err) { refuse(jobs, ids, err) }
  }
  // the [待決回覆] prompt is the registered first answers only; a correction goes out as its own line below
  const rows = live.filter(j => !j.correction).flatMap(j => { const line = decideLine(j.card, jobState(j), j.answerId ?? undefined); return line === null ? [] : [{ id: j.id, line, job: j }] })
  if (rows.length > 0) {
    const ids = rows.map(r => r.id)
    await markSent(d, batch, ids, at) // issued and marked sent in one step; the refusal callback takes the mark back
    sentIds.push(...ids)
    fire([DECIDE_REPLY_HEAD, ...rows.map(r => r.line)].join('\n'), rows.map(r => r.job), ids)
  }
  for (const job of live.filter(j => j.correction)) {
    const line = decideCorrectionLine(job.card, jobState(job))
    if (line === null) { await markUnsent(d, batch, [job.id], { error: 'no correction line' }); continue }
    await markSent(d, batch, [job.id], at)
    sentIds.push(job.id)
    fire(line, [job], [job.id])
  }
  const failed = settled.filter(j => j.stage === 'unsent')
  return { sent: sentIds, closed: live.filter(j => j.entry === 'v74' && !j.correction).map(j => j.id), failed }
}

export const answerParts = (a: ClaimAnswer): { choice: string | null; note: string | null } => ({ choice: 'option' in a ? a.option : null, note: a.freeText === undefined || a.freeText.trim() === '' ? null : a.freeText })
// the batch's jobs leave `pending` and the cards read sent; a correction also leaves `fixing`
async function markSent(d: SendDeps, batch: readonly DecideJob[], ids: readonly string[], at: number): Promise<void> {
  const seqs = new Set(batch.map(j => j.seq))
  await d.update(s => ({
    ...s,
    sent: { ...s.sent, ...Object.fromEntries(ids.map(i => [i, at])) },
    done: { ...(s.done ?? {}), ...Object.fromEntries(batch.filter(j => ids.includes(j.id)).map(j => [j.id, { title: j.title, ...answerParts(j.answer) }])) },
    fixing: dropIds(s.fixing, ids),
    pending: (s.pending ?? []).filter(j => !seqs.has(j.seq) || !ids.includes(j.id)),
  }))
}
// the batch's jobs stay with their answer, `unsent`: the notice row draws from them and sending again starts from them
async function markUnsent(d: SendDeps, batch: readonly DecideJob[], ids: readonly string[], patch: { error: string }): Promise<void> {
  const seqs = new Set(batch.map(j => j.seq))
  await d.update(s => ({
    ...s,
    pending: (s.pending ?? []).map(j => (seqs.has(j.seq) && ids.includes(j.id) && j.stage === 'sending' ? { ...j, stage: 'unsent' as const, ...patch } : j)),
  }))
}
// a refused prompt after the optimistic sent-mark: the cards read unsent again and the jobs go back whole (a registration's answer_id
// stays, a correction is fixing again at `at`). A card that already carries a newer job (the owner sent again meanwhile) keeps it: the refused job is dropped.
// A refusal landing very late (undomin4-1224) touches only the cards this send still owns — the sent mark is the one this send wrote (at)
// and no newer job took the card since; a later successful send's mark and job stand.
async function rollbackSent(d: SendDeps, jobs: readonly DecideJob[], at: number, patch: { error: string }): Promise<void> {
  const seqs = new Set(jobs.map(j => j.seq)) // only the refused jobs leave pending (undomin3-1224): the batch's other jobs — a registration that failed, a correction still sending — stay
  await d.update(s => {
    const sent = { ...s.sent }
    const fixing = { ...(s.fixing ?? {}) }
    const mine = jobs.filter(j => s.sent[j.id] === at && !(s.pending ?? []).some(x => x.id === j.id && x.seq > j.seq))
    // every refused job rolls back whole, a correction and a first answer alike (undomin5-1224): the sent mark
    // came from this send's own optimism, and a card that reads sent without a delivered prompt hides the answer.
    // A registration's answer_id stays on the restored job — the next send reuses it and registers nothing.
    const back = mine
    for (const j of back) { delete sent[j.id]; if (j.correction) fixing[j.id] = at }
    const pending = (s.pending ?? []).filter(j => !seqs.has(j.seq))
    const restored = back.flatMap(j => (pending.some(x => x.id === j.id) ? [] : [{ ...j, stage: 'unsent' as const, ...patch }]))
    return { ...s, sent, fixing, pending: [...pending, ...restored] }
  })
}

