// console v5 P1: the wide-band switch (hysteresis) and the Tab page cycle.
import { test, expect } from 'claude-code/testing'
import { wideNext, decideDockNext, BAND_ROWS, BAND_COLS, BAND_LIST_COLS, BAND_REPLY_COLS } from './geometry'
import { routeKey } from '../pages/keys'
import { V74_PAGES } from '../v74/contract'

test('P1 wide switch: 199 columns or 16 rows stay on the v7.4 frame; 200 x 17 is wide', () => {
  expect(wideNext(false, 199, 17)).toBe(false)
  expect(wideNext(false, 209, 16)).toBe(false)
  expect(wideNext(false, 200, 17)).toBe(true)
  expect(wideNext(false, 209, 17)).toBe(true)
})

test('P1 wide switch: hysteresis, 197 stays wide, 196 leaves; too few rows always leaves', () => {
  expect(wideNext(true, 197, 17)).toBe(true)
  expect(wideNext(true, 196, 17)).toBe(false)
  expect(wideNext(true, 209, 16)).toBe(false)
  expect(wideNext(false, 197, 17)).toBe(false)
})

test('P1 geometry constants match the design', () => {
  expect([BAND_ROWS, BAND_LIST_COLS, BAND_REPLY_COLS, BAND_COLS]).toEqual([17, 36, 70, 110])
})

test('decideDockNext: width alone decides; 209 enters regardless of rows (0 / 7 / 16 / 47)', () => {
  // decideDockNext takes no rows argument: every row count is the same width-only judgment.
  for (const _rows of [0, 7, 16, 47]) expect(decideDockNext(false, 209)).toBe(true)
  expect(decideDockNext(false, 200)).toBe(true)
})

test('decideDockNext: 199 does not enter; hysteresis 197 stays, 196 leaves', () => {
  expect(decideDockNext(false, 199)).toBe(false)
  expect(decideDockNext(true, 197)).toBe(true)
  expect(decideDockNext(true, 196)).toBe(false)
  expect(decideDockNext(false, 197)).toBe(false)
})

test('decideDockNext: zero / negative width never enters', () => {
  expect(decideDockNext(false, 0)).toBe(false)
  expect(decideDockNext(false, -1)).toBe(false)
  expect(decideDockNext(true, 0)).toBe(false)
})

const st = (page: string, wide: boolean) => ({ page, paneFocus: true, focusedButton: false, textMode: false, wide })

test('P1 keys: in the wide band Tab cycles the pages 1 -> 9 -> 1', () => {
  let page = 'now'
  const seen: string[] = []
  for (let i = 0; i < V74_PAGES.length; i++) {
    const act = routeKey('Tab', st(page, true))
    expect(act.kind).toBe('page')
    page = (act as { to: string }).to
    seen.push(page)
  }
  expect(seen).toEqual([...V74_PAGES.slice(1), 'now'])
  expect((routeKey('Tab', st('help', true)) as { to: string }).to).toBe('ask')
  expect((routeKey('Tab', st('ask', true)) as { to: string }).to).toBe('now')
})

test('P1 keys: outside the wide band Tab changes nothing', () => {
  expect(routeKey('Tab', st('now', false)).kind).toBe('none')
  expect(routeKey('Tab', { page: 'now', paneFocus: true, focusedButton: false, textMode: false }).kind).toBe('none')
})
