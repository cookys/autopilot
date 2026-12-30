// keys.test.ts — r2 §3.2 / v7.4 B key table
import { test, expect } from 'claude-code/testing'
import { routeKey } from './keys'
import { V74_KEY, PET_KEY, pickIndex, pickKeys } from '../v74/contract'

type St = { page: string; paneFocus: boolean; focusedButton: boolean; textMode: boolean }
const st = (o: Partial<St>): St => ({ page: 'now', paneFocus: true, focusedButton: false, textMode: false, ...o })
const ALL = [...new Set([...Object.keys(V74_KEY), 'pet', 'todo', 'quota', 'forge'])]
const DIGITS = ['1', '2', '3', '4', '5', '6', '7', '8', '9']
const show = (x: unknown) => JSON.stringify(x)

test('keys: Enter on a focused Button is that Button only, on every page', () => {
  const bad: string[] = []
  for (const page of ALL) {
    const a = routeKey('Enter', st({ page, focusedButton: true }))
    if (a.kind !== 'button') bad.push(`${page}=${show(a)}`)
  }
  expect(bad.join(' ')).toBe('')
})

test('keys: Enter without focus folds (v7.4)', () => {
  expect(routeKey('Enter', st({ page: 'fleet' }))).toEqual({ kind: 'fold' })
})

test('keys: decide Enter sends; text mode still saves and types a space; removed keys are none', () => {
  const d = st({ page: 'decide' })
  expect(routeKey('Enter', d)).toEqual({ kind: 'submit' })
  expect(routeKey('Enter', { ...d, askFocus: true })).toEqual({ kind: 'submit' })
  expect(routeKey('t', d)).toEqual({ kind: 'page', to: 'ask' })
  expect(routeKey('Enter', st({ page: 'ask' }))).toEqual({ kind: 'ask_expand' })
  expect(routeKey('Enter', { ...d, textMode: true })).toEqual({ kind: 'text_save' })
  expect(routeKey(' ', { ...d, textMode: true })).toEqual({ kind: 'text', ch: ' ' })
  expect(routeKey('Enter', { ...d, focusedButton: true })).toEqual({ kind: 'button' })
  // 01MB2CNB: the hint says 「s 送出」 — s is the submit key on 待決 outside textMode; in textMode it is text (contrast below)
  expect(routeKey('s', d)).toEqual({ kind: 'submit' })
  expect(routeKey('s', { ...d, textMode: true })).toEqual({ kind: 'text', ch: 's' })
  for (const k of ['p', 'n', 'h', 'l', 'y', 'v', 'x']) expect(routeKey(k, d)).toEqual({ kind: 'none' })
  expect(routeKey('j', d)).toEqual({ kind: 'move', by: 1 })
  expect(routeKey('k', d)).toEqual({ kind: 'move', by: -1 })
  expect(routeKey('a', d)).toEqual({ kind: 'pick', index: 0 })
  expect(routeKey('m', d)).toEqual({ kind: 'note' })
  expect(routeKey('u', d)).toEqual({ kind: 'undo' })
  expect(routeKey('f', d)).toEqual({ kind: 'fill' })
  expect(routeKey('e', d)).toEqual({ kind: 'expand' })
  expect(routeKey('w', d)).toEqual({ kind: 'toggle_expand' })
  expect(routeKey('z', d)).toEqual({ kind: 'fold' })
  expect(routeKey('Escape', d)).toEqual({ kind: 'close' })
  expect(routeKey('2', d)).toEqual({ kind: 'none' })
  expect(routeKey('3', d)).toEqual({ kind: 'page', to: 'dispatch' })
  expect(routeKey('g', { ...d, wide: true })).toEqual({ kind: 'copy_url' })
  expect(routeKey('p', st({ page: 'now' }))).toEqual({ kind: 'page', to: 'pet' })
})

// Fleet 01M9X56WY2 (review F1): the 我問 pane owns j/k / Enter / Esc only while the merged 待決/我問 column is drawn (st.merged,
// set by the caller from isMergedLayout). Below the width threshold, stored 我問 focus is ignored and j/k move the card and Enter sends. Negative control: route the ask keys on askFocus alone (drop the merged gate)
// and the `merged: false` assertions go red (they come back ask_move / ask_expand).
test('keys: a stored 我問 focus is ignored once the merged column is gone (review F1)', () => {
  const ask = st({ page: 'decide', askFocus: true })
  // 我問 is its own page: decide never routes j/k / Enter to the ask list
  expect(routeKey('Enter', { ...ask, merged: true })).toEqual({ kind: 'submit' })
  expect(routeKey('j', { ...ask, merged: true })).toEqual({ kind: 'move', by: 1 })
  expect(routeKey('k', { ...ask, merged: true })).toEqual({ kind: 'move', by: -1 })
  expect(routeKey('Enter', { ...ask, merged: false })).toEqual({ kind: 'submit' })
  expect(routeKey('j', { ...ask, merged: false })).toEqual({ kind: 'move', by: 1 })
  expect(routeKey('k', { ...ask, merged: false })).toEqual({ kind: 'move', by: -1 })
  expect(routeKey('j', st({ page: 'ask' }))).toEqual({ kind: 'ask_move', by: 1 })
  expect(routeKey('k', st({ page: 'ask' }))).toEqual({ kind: 'ask_move', by: -1 })
})

test('keys: Esc with focus in the prompt box is passed to Claude Code', () => {
  for (const page of ALL) {
    expect(routeKey('Escape', st({ page, paneFocus: false })).kind).toBe('pass')
  }
})

test('keys: digits 1–9 and pet 0 switch pages', () => {
  const bad: string[] = []
  for (const page of ALL) {
    for (const d of DIGITS) {
      const to = Object.entries(V74_KEY).find(([, k]) => k === d)?.[0]
      if (to === undefined) continue
      const a = routeKey(d, st({ page }))
      const want = to === page ? { kind: 'none' } : { kind: 'page', to }
      if (show(a) !== show(want)) bad.push(`${page}:${d}=${show(a)}`)
    }
    const p = routeKey(PET_KEY, st({ page }))
    const want0 = page === 'pet' ? { kind: 'none' } : { kind: 'page', to: 'pet' }
    if (show(p) !== show(want0)) bad.push(`${page}:0=${show(p)}`)
  }
  expect(bad.join(' ')).toBe('')
})

test('keys: a/b/c pick on decide and todo only (negative on now)', () => {
  expect(routeKey('a', st({ page: 'decide' }))).toEqual({ kind: 'pick', index: 0 })
  expect(routeKey('a', st({ page: 'todo' }))).toEqual({ kind: 'pick', index: 0 })
  expect(routeKey('a', st({ page: 'now' })).kind).toBe('none')
})
// Restored invariants (dropped by the B hand; still v7.4 rules).
test('keys: with focus in the prompt box every key is passed to Claude Code, on every page', () => {
  const bad: string[] = []
  const keys = [...DIGITS, '0', 'a', 'b', 'c', 'm', 's', 'n', 'u', 'j', 'k', 'z', 'o', 'PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'Enter', 'Escape']
  for (const page of ALL)
    for (const k of keys) {
      const a = routeKey(k, st({ page, paneFocus: false }))
      if (a.kind !== 'pass') bad.push(`${page}:${k}=${show(a)}`)
    }
  expect(bad.join(' ')).toBe('')
})

test('keys: Esc with the pane focused closes it; in text mode it only leaves text mode', () => {
  expect(routeKey('Escape', st({ page: 'fleet' }))).toEqual({ kind: 'close' })
  expect(routeKey('Escape', st({ page: 'decide', textMode: true }))).toEqual({ kind: 'text_cancel' })
  expect(routeKey('Enter', st({ page: 'decide', textMode: true }))).toEqual({ kind: 'text_save' })
})

test('keys: decide note mode — digits, 0 and a/b/c/m/s are text, never page switches or picks', () => {
  expect(routeKey('m', st({ page: 'decide' })).kind).toBe('note')
  const bad: string[] = []
  for (const ch of [...DIGITS, '0', 'a', 'b', 'c', 'm', 's', 'j', 'k', 'z', 'o']) {
    const a = routeKey(ch, st({ page: 'decide', textMode: true }))
    if (show(a) !== show({ kind: 'text', ch })) bad.push(`${ch}=${show(a)}`)
  }
  expect(bad.join(' ')).toBe('')
})

test('keys: a/b/c/m/s mean nothing outside decide/todo (no pick, page, note or submit)', () => {
  const bad: string[] = []
  for (const page of ALL) {
    if (page === 'decide' || page === 'todo') continue
    for (const k of ['a', 'b', 'c', 'm', 's', 'n']) {
      const a = routeKey(k, st({ page }))
      if (['pick', 'page', 'note', 'submit'].includes(a.kind)) bad.push(`${page}:${k}=${show(a)}`)
    }
  }
  expect(bad.join(' ')).toBe('')
})

test('R6: routed letters resolve against the card and ambiguous labels stay positional', () => {
  const action = routeKey('a', st({ page: 'decide' }))
  if (action.kind !== 'pick') throw new Error('expected pick')
  expect(pickIndex([{ label: 'B 先不要' }, { label: 'A 可以' }], action.index)).toBe(1)
  expect(pickKeys([{ label: 'first' }, { label: 'second' }])).toEqual(['a', 'b'])
  expect(pickKeys([{ label: 'A first' }, { label: 'A second' }])).toEqual(['a', 'b'])
})

test('keys: Esc with one card does not return to the list; two cards (or unknown count) still do', () => {
  const base = { page: 'decide', paneFocus: true, focusedButton: false, textMode: false, compactExpanded: true }
  expect(routeKey('Escape', { ...base, cardCount: 1 })).toEqual({ kind: 'close' })
  expect(routeKey('Escape', { ...base, cardCount: 2 })).toEqual({ kind: 'list' })
  expect(routeKey('Escape', base)).toEqual({ kind: 'list' })
})
