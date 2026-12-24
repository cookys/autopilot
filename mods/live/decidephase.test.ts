// mods/live/decidephase.test.ts — the one phase machine's transition table (fleet 01MAHJ9DP4NJ91ZB3VJ0AG12VJ, lane undokey8-1224).
// Every event × every phase: the accepting rows assert the resulting phase (and the marks that moved with it), every non-accepting row asserts the state comes
// back unchanged — a deliberately broken case (wrong seq, wrong phase, stale sent mark) staying red is the negative control for the whole machine.
import { test, expect } from 'claude-code/testing'
import { NO_DECIDE } from './model'
import type { DecideState } from './model'
import { ackLost, answerTextOf, bannerShown, canSend, nextSeq, phaseOf, rejectedAsAnswered, step } from './decidephase'
import type { DecideEvent } from './decidephase'

const ID = 'c'

// the minimal state whose card c sits in each phase; seq 1 is the run the async events below carry
const FIXTURE: Record<string, DecideState> = {
  idle: { ...NO_DECIDE },
  holding: { ...NO_DECIDE, hold: { [ID]: 100 }, seq: { [ID]: 1 }, titles: { [ID]: 'T' }, picks: { [ID]: 0 } },
  claiming: { ...NO_DECIDE, claiming: { [ID]: 5 }, seq: { [ID]: 1 }, titles: { [ID]: 'T' }, picks: { [ID]: 0 } },
  sent: { ...NO_DECIDE, sent: { [ID]: 5 }, picks: { [ID]: 0 } },
  unsent: { ...NO_DECIDE, unsent: { [ID]: 5 }, seq: { [ID]: 1 }, titles: { [ID]: 'T' }, picks: { [ID]: 0 } },
  lost: { ...NO_DECIDE, answeredFirst: { [ID]: { answer: 'x', pick: 0 } }, picks: { [ID]: 0 } },
  fixing: { ...NO_DECIDE, sent: { [ID]: 4 }, fixing: { [ID]: 5 }, picks: { [ID]: 0 } },
}
const PHASES = Object.keys(FIXTURE) as (keyof typeof FIXTURE)[]

const phaseOfEvent = (ev: DecideEvent): string => ev.type
// event builders, one per type; seq/at values match the fixtures above
const EVENTS: Record<string, DecideEvent> = {
  hold: { type: 'hold', until: 100, seq: 2 },
  undo: { type: 'undo' },
  windowEnd: { type: 'windowEnd', at: 6, offList: false },
  windowEndOffList: { type: 'windowEnd', at: 6, offList: true },
  windowEndCorrection: { type: 'windowEnd', at: 6, offList: false, correction: true },
  claimOk: { type: 'claimOk', seq: 1, at: 6 },
  claimLost: { type: 'claimLost', seq: 1, answer: 'other' },
  claimFailed: { type: 'claimFailed', seq: 1, at: 6 },
  queryLost: { type: 'queryLost', seq: 1, answer: 'other' },
  fix: { type: 'fix', at: 6 },
  fixSent: { type: 'fixSent', at: 6 },
  postFailed: { type: 'postFailed', at: 5 }, // the fixing fixture's sent mark — the guard a newer run must not break
}
// which (phase, event) rows ACCEPT the event, and the phase the card lands in — everything else must leave the state untouched
const ACCEPTS: Record<string, Record<string, string>> = {
  hold: { idle: 'holding', unsent: 'holding', fixing: 'holding' },
  undo: { holding: 'idle' },
  windowEnd: { holding: 'claiming' },
  windowEndOffList: { holding: 'unsent' },
  windowEndCorrection: { holding: 'fixing' },
  claimOk: { claiming: 'sent' },
  claimLost: { claiming: 'lost' },
  claimFailed: { claiming: 'unsent' },
  queryLost: { unsent: 'lost' },
  fix: { sent: 'fixing', lost: 'fixing' },
  fixSent: { fixing: 'sent' },
  postFailed: { sent: 'unsent' },
}

test('decidephase: the transition table — every event lands its accepting phases, and every other phase is left byte-identical', () => {
  for (const [evName, ev] of Object.entries(EVENTS)) {
    for (const ph of PHASES) {
      const st0 = FIXTURE[ph]
      const next = step(st0, ID, ev)
      const want = ACCEPTS[evName]?.[ph]
      if (want === undefined) {
        expect(next, `${ph} + ${evName} must be a no-op`).toBe(st0)
        expect(phaseOf(ID, next), `${ph} + ${evName} keeps the phase`).toBe(ph)
      } else {
        expect(phaseOf(ID, next), `${ph} + ${evName} -> ${want}`).toBe(want)
      }
    }
  }
})

test('decidephase: one step writes the whole transition — windowEnd drops the hold in the same write, no windowless intermediate exists', () => {
  const next = step(FIXTURE.holding, ID, EVENTS.windowEnd)
  expect(next.hold?.[ID]).toBeUndefined() // the countdown mark left with the claiming mark, one write
  expect(next.claiming?.[ID]).toBe(6)
})

test('decidephase: rule 1 — the off-list window end keeps the answer (unsent) and arms the lookup; a correction window end keeps fixing', () => {
  const off = step(FIXTURE.holding, ID, EVENTS.windowEndOffList)
  expect(phaseOf(ID, off)).toBe('unsent')
  expect(off.picks[ID]).toBe(0) // the pick is untouched: read-only query first, save kept
  const fix = step(FIXTURE.holding, ID, EVENTS.windowEndCorrection)
  expect(phaseOf(ID, fix)).toBe('fixing')
  expect(fix.fixing?.[ID]).toBe(6) // the correcting send's window end re-marks fixing with its own time
})

test('decidephase: rule 10 — a result with a spent or moved seq is dropped; undo spends the run (seq -1) so nothing lands afterwards', () => {
  const staleSeq = { ...FIXTURE.claiming, seq: { [ID]: 2 } }
  expect(step(staleSeq, ID, EVENTS.claimOk)).toBe(staleSeq) // wrong seq: unchanged, byte for byte
  // recalled card: the undo stamped seq -1, a late claim/lookup of the dead run must not move it
  const recalled = step(FIXTURE.holding, ID, EVENTS.undo)
  expect(recalled.seq?.[ID]).toBe(-1)
  expect(phaseOf(ID, recalled)).toBe('idle')
  const afterUndo: DecideState = { ...recalled, unsent: { [ID]: 9 } } // a resent card left an unsent mark: the dead run's lookup must not move it
  expect(step(afterUndo, ID, EVENTS.queryLost)).toBe(afterUndo) // dropped, byte for byte
  expect(phaseOf(ID, afterUndo)).toBe('unsent')
  // a card with NO seq (an older process's leftover) is guarded by the phase alone — the claim still lands
  const legacy = { ...NO_DECIDE, claiming: { [ID]: 5 } }
  expect(phaseOf(ID, step(legacy, ID, EVENTS.claimOk))).toBe('sent')
})

test('decidephase: rule 4 — postFailed takes the sent mark back only while it is still that very send; a re-marked card keeps its newer mark', () => {
  expect(phaseOf(ID, step(FIXTURE.sent, ID, EVENTS.postFailed))).toBe('unsent')
  const remarried = { ...NO_DECIDE, sent: { [ID]: 9 } } // a newer run already re-marked it
  expect(step(remarried, ID, EVENTS.postFailed)).toBe(remarried)
})

test('decidephase: rule 5 — canSend is the one gate: idle/unsent/fixing may send, holding/claiming/sent/lost never (lost only via fix)', () => {
  for (const ph of PHASES) {
    const want = ph === 'idle' || ph === 'unsent' || ph === 'fixing'
    expect(canSend(ID, FIXTURE[ph]), `canSend(${ph})`).toBe(want)
  }
  expect(phaseOf(ID, step(FIXTURE.lost, ID, EVENTS.fix))).toBe('fixing') // the one way out of lost
})

test('decidephase: rule 8 — the lost line carries the title stored at hold time, even with the card off the list', () => {
  const next = step(FIXTURE.claiming, ID, EVENTS.claimLost)
  expect(next.answeredFirst?.[ID]).toEqual({ answer: 'other', pick: 0, title: 'T' })
  expect(answerTextOf({ option: '已選 A', free_text: '' })).toBe('已選 A')
  expect(answerTextOf({ free_text: 'note' })).toBe('note')
  expect(answerTextOf(null)).toBe(null)
})

test('decidephase: rule 2 boundary — already-answered rejections are lost, everything else is a failed registration', () => {
  expect(rejectedAsAnswered('already answered', undefined)).toBe(true)
  expect(rejectedAsAnswered('Already Answered', null)).toBe(true)
  expect(rejectedAsAnswered('boom', { option: 'x' })).toBe(true) // a rejection carrying the registered answer
  expect(rejectedAsAnswered('boom', undefined)).toBe(false) // a plain failure: unsent, resendable
  expect(rejectedAsAnswered('', null)).toBe(false)
  expect(rejectedAsAnswered('claim timeout', null)).toBe(false)
})

test('decidephase: precedence — the fixture marks judge to exactly one phase, in hold > fixing > claiming > sent > unsent > lost > idle order', () => {
  expect(phaseOf(ID, { ...NO_DECIDE, hold: { [ID]: 1 }, fixing: { [ID]: 1 }, claiming: { [ID]: 1 }, sent: { [ID]: 1 }, unsent: { [ID]: 1 }, answeredFirst: { [ID]: { answer: null, pick: null } } })).toBe('holding')
  expect(phaseOf(ID, { ...NO_DECIDE, fixing: { [ID]: 1 }, claiming: { [ID]: 1 }, sent: { [ID]: 1 } })).toBe('fixing')
  expect(phaseOf(ID, { ...NO_DECIDE, claiming: { [ID]: 1 }, sent: { [ID]: 1 } })).toBe('claiming')
  expect(phaseOf(ID, { ...NO_DECIDE, unsent: { [ID]: 1 }, answeredFirst: { [ID]: { answer: null, pick: null } } })).toBe('unsent')
})

test('decidephase: rule 6 — ackLost only acks drawn lost banners; the lost mark survives the ack so rule 5 still counts the card out', () => {
  const st0 = { ...FIXTURE.lost, lostAck: { [ID]: true as const } }
  expect(ackLost(st0, [ID])).toBe(st0) // already acked: no write
  const st1: DecideState = { ...NO_DECIDE, answeredFirst: { [ID]: { answer: 'x', pick: null } } }
  expect(bannerShown(ID, st1)).toBe(true)
  const acked = ackLost(st1, [ID])
  expect(bannerShown(ID, acked)).toBe(false)
  expect(acked.answeredFirst?.[ID]).toEqual({ answer: 'x', pick: null }) // the lost mark survives (rule 5)
  expect(ackLost(NO_DECIDE, [ID])).toBe(NO_DECIDE) // nothing drawn: no write
})

test('decidephase: nextSeq hands out rising numbers', () => {
  const a = nextSeq()
  const b = nextSeq()
  expect(b).toBeGreaterThan(a)
})
