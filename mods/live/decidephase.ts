// mods/live/decidephase.ts — the ONE place a 待決 card's submission phase is judged and changed (fleet 01MAHJ9DP4NJ91ZB3VJ0AG12VJ, lane undokey8-1224).
//
// A card's phase used to be scattered across hold / claiming / sent / unsent / answeredFirst / fixing / the batch's ans and the decide.pending store, and every
// caller re-assembled its own "is this card sent yet" chain out of those fields — seven review rounds in a row each found a fresh hole in a different chain. Now:
//
//   `phaseOf(id, state)`  the only place that JUDGES the phase
//   `step(state, id, ev)` the only place that CHANGES the phase, one atomic write per event — never two writes leaving an intermediate state
//   `canSend(id, state)`  the one gate shared by the send-row count, the countdown, the reply text and the actual send; a lost card never sends until the owner pressed 改答案
//
// In the running pane a card's send is one frozen job (DecideState.pending): decideundo.ts moves it and phaseOf / canSend read it here. `step` moves the plain marks of a
// state that carries no job; the pane does not call it.
//
// Every countdown is stamped with a `seq` in the state. An asynchronous result (claim, query, post) carries the seq of the run that started it: a result whose seq is
// gone, or whose phase no longer accepts it, is dropped by step — a stale async can never move a card it no longer belongs to (rule 10). Pure: no $, the clock and the
// engine stay outside; register.ts wires them (undokey1224 lane, 2026-12-24).
import type { DecideState } from './model'

// idle     選好未送 — the card is on the list, its pick/note can still change
// holding  倒數中 — send pressed, the undo window runs, u takes it back
// claiming 登記中 — the window ended, the courier registration is in flight (the card shows 送出中, never 已送出)
// sent     已登記成功 — the registration settled ok; the card may be named in the [待決回覆]
// unsent   沒送成 — the send did not go out (refused prompt, failed registration, query found nobody): the answer stays, the card can be sent again
// lost     別人先答 — the courier confirmed another answer is registered; the card sends nothing until the owner pressed 改答案
// fixing   已送出後要改 — the owner reopened a sent card; its next send is a correction line
export type DecidePhase = 'idle' | 'holding' | 'claiming' | 'sent' | 'unsent' | 'lost' | 'fixing'

// The phase of one card, judged from the state alone. The order IS the precedence: a running countdown outranks everything (the card is about to send), a correction
// reopening outranks the sent mark underneath it, an in-flight registration outranks the sent mark it will land on, and a not-sent mark outranks a lost mark written by
// an earlier run (a card whose resend was rejected reads lost — the lost write clears the unsent mark it supersedes).
// The card's frozen send (DecideState.pending, decideundo.ts) is what the running pane writes; the marks below it are judged for a state that carries no job.
export function phaseOf(id: string, st: DecideState): DecidePhase {
  if (st.hold?.[id] !== undefined) return 'holding'
  const job = (st.pending ?? []).find(j => j.id === id)
  if (job !== undefined && job.stage === 'sending') return 'claiming'
  if (job !== undefined && job.stage === 'unsent' && st.fixing?.[id] === undefined) return job.taken === true ? 'lost' : 'unsent'
  if (st.fixing?.[id] !== undefined) return 'fixing'
  if (st.claiming?.[id] !== undefined) return 'claiming'
  if (st.sent[id] !== undefined) return 'sent'
  if (st.unsent?.[id] !== undefined) return 'unsent'
  if (st.answeredFirst?.[id] !== undefined) return 'lost'
  return 'idle'
}

// The one send gate, shared by the send-row count (送出已選 N 張), the countdown (holdSend), the reply text and the actual send: a card takes part in a send exactly when
// its phase says it may. lost 一律不可送 — the owner first presses 改答案, which turns the card fixing (rule 5); holding/claiming/sent cards are already on their way.
export const canSend = (id: string, st: DecideState): boolean => {
  const p = phaseOf(id, st)
  return p === 'idle' || p === 'unsent' || p === 'fixing'
}

// Countdown numbering: every countdown gets the next seq, written into the state with the hold. An async result carries the seq of the run that started it; step drops
// a result whose seq is no longer the card's (rule 10: the card was re-sent, recalled, or the run is over).
let seqCounter = 0
export const nextSeq = (): number => ++seqCounter

export type DecideEvent =
  | { type: 'hold'; until: number; seq: number; title?: string } // send pressed: the card enters its undo window (its title is kept for the answered-first line, rule 8)
  | { type: 'undo' } // u pressed inside the window: nothing was sent, nothing was claimed
  | { type: 'windowEnd'; at: number; offList: boolean; correction?: boolean } // the window ended: on the list the registration starts (a correction posts instead, never claimed); off the list the read-only lookup arbitrates and the card reads 還沒送出 meanwhile (rule 1)
  | { type: 'claimOk'; seq: number; at: number } // the registration settled ok (or rejected with our own earlier answer, rule 4): the card may go into the [待決回覆]
  | { type: 'claimLost'; seq: number; answer: string | null } // the courier rejected the registration: another answer is registered (rule 4)
  | { type: 'claimFailed'; seq: number; at: number } // the registration failed or timed out: the answer stays, the card can be sent again (rule 4)
  | { type: 'queryLost'; seq: number; answer: string } // the read-only lookup found a confirmed registered answer (rule 1); a failed/nobody/timeout result emits nothing (rule 2)
  | { type: 'fix'; at: number } // 改答案 pressed on a sent (or lost) card: it is editable again, its next send is a correction
  | { type: 'fixSent'; at: number } // the correction went out: the card is answered with the corrected answer (rule 9)
  | { type: 'postFailed'; at: number } // the [待決回覆] prompt was refused: the card reads not sent and can be sent again (rule 4); `at` is the sent mark being taken back

// what the courier registered, as one line of text (the answer the answered-first line names); null = nothing readable
export function answerTextOf(a: { option?: string; free_text?: string } | null | undefined): string | null {
  if (a === null || a === undefined || typeof a !== 'object') return null
  if (typeof a.option === 'string' && a.option !== '') return a.option
  if (typeof a.free_text === 'string' && a.free_text !== '') return a.free_text
  return null
}
// the lost/unsent boundary of a registration result: a rejection that says the card is already answered (with or without the answer text) is a LOSS — someone registered
// first; anything else (a plain failure, a throw, the process limit) is a FAILED registration — the answer stays and the card can be sent again (rule 4).
export function rejectedAsAnswered(reason: string | null, answered?: { option?: string; free_text?: string } | null): boolean {
  return (reason ?? '').trim().toLowerCase() === 'already answered' || (answered !== undefined && answered !== null)
}

const dropKeys = <V,>(r: Record<string, V> | undefined, id: string): Record<string, V> => {
  if (r === undefined || r[id] === undefined) return r ?? {}
  const next = { ...r }
  delete next[id]
  return next
}
const lostEntry = (st: DecideState, id: string, answer: string | null): import('./model').AnsweredFirst => {
  const prev = st.answeredFirst?.[id]
  const title = prev?.title ?? st.titles?.[id] // rule 8: the title stored at hold time, so the line names the card even off-list
  return { answer, pick: st.picks[id] ?? null, ...(title !== undefined ? { title } : {}) }
}

// The one phase transition. Returns the WHOLE next state in one write — a caller never splits a transition into two updates, so no intermediate state is ever readable.
// An event whose phase does not accept it, or whose seq has moved on, returns the state unchanged: stale async results are dropped, never applied (rule 10). A card with
// no seq in the state (a leftover of an older process) is guarded by the phase alone.
const stale = (st: DecideState, id: string, seq: number): boolean => st.seq?.[id] !== undefined && st.seq[id] !== seq
export function step(st: DecideState, id: string, ev: DecideEvent): DecideState {
  const phase = phaseOf(id, st)
  switch (ev.type) {
    case 'hold': // only a card that may send enters a window; the countdown's seq and the card's title are stored with it (rules 8, 10)
      if (phase !== 'idle' && phase !== 'unsent' && phase !== 'fixing') return st
      return {
        ...st,
        hold: { ...(st.hold ?? {}), [id]: ev.until },
        seq: { ...(st.seq ?? {}), [id]: ev.seq },
        ...(ev.title === undefined ? {} : { titles: { ...(st.titles ?? {}), [id]: ev.title } }),
      }
    case 'undo': // recalled: the run is dead — its seq is spent, so a query or claim of this run can never land afterwards, not even on the unsent mark a resent card left (rule 10)
      if (phase !== 'holding') return st
      return { ...st, hold: dropKeys(st.hold, id), seq: { ...(st.seq ?? {}), [id]: -1 } }
    case 'windowEnd': // the hold mark leaves in the SAME write that moves the phase on: no windowless intermediate state exists
      if (phase !== 'holding') return st
      if (ev.correction === true) return { ...st, hold: dropKeys(st.hold, id), fixing: { ...(st.fixing ?? {}), [id]: ev.at } } // a correction is never claimed: the card stays (or becomes) fixing and posts its own line
      if (ev.offList) return { ...st, hold: dropKeys(st.hold, id), unsent: { ...(st.unsent ?? {}), [id]: ev.at } } // rule 1: the store answer stays, the lookup arbitrates
      return { ...st, hold: dropKeys(st.hold, id), claiming: { ...(st.claiming ?? {}), [id]: ev.at } }
    case 'claimOk': // registered: the run's seq is spent; an earlier lost mark from a previous run goes with it
      if (phase !== 'claiming' || stale(st, id, ev.seq)) return st
      return { ...st, sent: { ...st.sent, [id]: ev.at }, claiming: dropKeys(st.claiming, id), unsent: dropKeys(st.unsent, id), answeredFirst: dropKeys(st.answeredFirst, id), seq: dropKeys(st.seq, id) }
    case 'claimLost': // rejected: the phase is lost, the old not-sent mark it supersedes goes (the page names the winner, never 還沒送出)
      if (phase !== 'claiming' || stale(st, id, ev.seq)) return st
      return { ...st, claiming: dropKeys(st.claiming, id), unsent: dropKeys(st.unsent, id), answeredFirst: { ...(st.answeredFirst ?? {}), [id]: lostEntry(st, id, ev.answer) }, lostAck: dropKeys(st.lostAck, id), seq: dropKeys(st.seq, id) }
    case 'claimFailed': // failed or timed out: the answer stays (the store entry is the caller's to keep), the card can be sent again (rule 4)
      if (phase !== 'claiming' || stale(st, id, ev.seq)) return st
      return { ...st, claiming: dropKeys(st.claiming, id), unsent: { ...(st.unsent ?? {}), [id]: ev.at }, seq: dropKeys(st.seq, id) }
    case 'queryLost': // the lookup's confirmed answer, and only that, turns the card lost (rules 1, 2): a nobody/failure/timeout result emits no event at all
      if (phase !== 'unsent' || stale(st, id, ev.seq)) return st // rule 10: re-sent, recalled or listed again — the result is dropped
      return { ...st, unsent: dropKeys(st.unsent, id), answeredFirst: { ...(st.answeredFirst ?? {}), [id]: lostEntry(st, id, ev.answer) }, lostAck: dropKeys(st.lostAck, id), seq: dropKeys(st.seq, id) }
    case 'fix': // a sent card reopens; a lost card reopens too — 改答案 is the only way out of lost (rule 5)
      if (phase !== 'sent' && phase !== 'lost') return st
      return { ...st, fixing: { ...(st.fixing ?? {}), [id]: ev.at } }
    case 'fixSent': // the correction went out: the card is answered again, the lost mark of the run before it goes with it (rule 9)
      if (phase !== 'fixing') return st
      return { ...st, sent: { ...st.sent, [id]: ev.at }, fixing: dropKeys(st.fixing, id), answeredFirst: dropKeys(st.answeredFirst, id), seq: dropKeys(st.seq, id) }
    case 'postFailed': // the prompt was refused: never shown as sent (rule 4); the sent mark taken back is the guard against a card a newer run already re-marked
      if (phase !== 'sent' || st.sent[id] !== ev.at) return st
      return { ...st, sent: dropKeys(st.sent, id), unsent: { ...(st.unsent ?? {}), [id]: ev.at } }
  }
}

// The answered-first banner is an acknowledgement, not a state: it shows until the owner moved on (a real cursor move, or sending the next card) AFTER it has been drawn
// (rule 6). The lost mark underneath survives the ack — a lost card never re-enters the send count (rule 5) — so the ack is its own field, not the mark's removal.
export const ackLost = (st: DecideState, ids: readonly string[]): DecideState => {
  const ack = ids.filter(i => st.answeredFirst?.[i] !== undefined && st.lostAck?.[i] !== true)
  if (ack.length === 0) return st
  return { ...st, lostAck: { ...(st.lostAck ?? {}), ...Object.fromEntries(ack.map(i => [i, true as const])) } }
}
export const bannerShown = (id: string, st: DecideState): boolean => st.answeredFirst?.[id] !== undefined && st.lostAck?.[id] !== true
