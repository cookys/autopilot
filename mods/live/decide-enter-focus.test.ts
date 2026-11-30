// B120 reviewer MUST-FIX ②: on the docked (non-box) decide face the Enter carrier is the submit Button, not the inert anchor.
// The host gives Enter to the ONE autoFocus Button (pane.tsx r11 note); this test presses that Button and requires the submit press id to reach frame.onPress (register.ts framePress → holdDecide).
import { test, expect } from 'claude-code/testing'
import { FOCUS_ANCHOR_KEY, Pane } from './pane'
import { makeT } from './i18n'
import { PAGES } from './pages/index'
import { NO_NAV } from './pages/decide'
import decideFx from './fixtures/v74/decide.fixture'
import type { DecideCard, V74Ctx } from './v74/contract'

const t = makeT('zh-TW')
const NOW = 1794200000000
const cards = decideFx as DecideCard[]
type Node = { kind: string; props: Record<string, any> }
const mk = (kind: string) => (props: Record<string, any>): Node => ({ kind, props })
const EL = { Box: mk('Box'), Text: mk('Text'), Button: mk('Button'), Link: mk('Link'), Input: mk('Input') }
const walk = (n: unknown, out: Node[] = []): Node[] => {
  if (n === null || n === undefined || n === false || typeof n !== 'object') return out
  if (Array.isArray(n)) { n.forEach(c => walk(c, out)); return out }
  const node = n as Node
  if (node.kind !== undefined) out.push(node)
  walk((node.props as { children?: unknown })?.children, out)
  return out
}
const flat = (n: Node): string => { const c = n.props.children; return typeof c === 'string' ? c : Array.isArray(c) ? c.flat(9).map((x: any) => (typeof x === 'string' ? x : x?.props ? flat(x) : '')).join('') : c?.props ? flat(c) : '' }

const v74 = (): V74Ctx => ({ pm: null, pmFetchedMs: null, decide: cards, todo: [], nav: { cursor: 0, picks: {}, notes: {}, noteMode: false } })

// the docked frame (no v74Box): the face the reviewer found Enter dead on (the anchor ate it)
const draw = (pressed: string[], picks: Record<string, number>): Node[] => walk(Pane(EL as never, null, 'decide', () => {}, t, 120, () => {}, new Set(), () => {}, new Set(), null, null, null, null, null, {
  pages: PAGES, console: null, nowMs: NOW, rows: 30,
  v74: v74(), decide: { ...NO_NAV, picks },
  onPress: (id: string) => { pressed.push(id) },
})) as Node[]

test('B120 ②: on the docked decide face an answered cursor card moves the one autoFocus from the inert anchor to the submit Button', () => {
  const pressed: string[] = []
  const btns = draw(pressed, { [cards[0].id]: 0 }).filter(n => n.kind === 'Button')
  const auto = btns.filter(n => n.props.autoFocus === true)
  expect(auto.length, 'exactly one autoFocus Button').toBe(1)
  expect(auto[0].props.key !== FOCUS_ANCHOR_KEY, 'the anchor yields to the submit Button').toBe(true)
  expect(flat(auto[0]), 'the focused Button is the 送出 row').toContain('送出')
  // the host delivers Enter to this Button: pressing it must send, i.e. route the submit press id to frame.onPress
  auto[0].props.onPress()
  expect(pressed, 'the Enter carrier press routes to submit (framePress → holdDecide)').toContain('submit')
})

test('B120 ②: with no answer on the cursor card the docked face keeps the inert anchor as the only autoFocus (Enter stays a no-op)', () => {
  const pressed: string[] = []
  const btns = draw(pressed, {}).filter(n => n.kind === 'Button')
  const auto = btns.filter(n => n.props.autoFocus === true)
  expect(auto.map(n => n.props.key), 'the one autoFocus Button is still the anchor').toEqual([FOCUS_ANCHOR_KEY])
})
