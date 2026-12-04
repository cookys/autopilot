// P0 01M8KK4X (fleet 01M8KK4XR2EF9H5H5RCRQGMW1T): the 5s liveTick repaint used to wipe the operator's unsent
// decide-page draft. v74NoteFocusAction is the whole decision (register.ts: the ui.focus hook runs it verbatim);
// this suite pins the table, including the inversion: before the fix an unnamed focus cancelled unconditionally,
// so a non-empty buffer row could not have existed and reads red against the old guard.
import { test, expect } from 'claude-code/testing'
import { v74NoteFocusAction } from './register'

test('unnamed repaint focus keeps a NON-empty draft alive (rearm) — the P0 itself', () => {
  expect(v74NoteFocusAction(true, true, undefined, 5)).toBe('rearm') // liveTick repaint: element absent
  expect(v74NoteFocusAction(true, true, '', 1)).toBe('rearm') // a repaint that names the empty string
})

test('unnamed focus with an EMPTY buffer still releases note mode (cancel) — old semantics kept', () => {
  expect(v74NoteFocusAction(true, true, undefined, 0)).toBe('cancel')
})

test('a NAMED focus is a real leave: the hook falls through to the handlers below', () => {
  expect(v74NoteFocusAction(true, true, 'v74-note', 5)).toBe(null) // the note itself (armNote re-focus)
  expect(v74NoteFocusAction(true, true, 'card-3', 5)).toBe(null) // focus moved to another element
})

test('outside note mode (or unarmed) the predicate never claims the event', () => {
  expect(v74NoteFocusAction(false, true, undefined, 0)).toBe(null)
  expect(v74NoteFocusAction(true, false, undefined, 0)).toBe(null)
})
