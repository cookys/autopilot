// color256.test.ts: the pane's grey must clear the TEXT bar (4.5) on both CC themes, in truecolour and in the 256 form CC quantizes it to under tmux.
// B114 (01M8KGMVT7TG6T9880BCGGPJFZ) measured both themes in a real terminal: the theme key `inactive` clears 4.5 on its own theme's background in both
// depths, so it is sent as the key and CC swaps it per theme. The old pane-side fixed grey #767676 cleared only 3:1 (3.67 on the dark background), so it is gone.
// Only `claude` keeps a 256 replacement, and only because it draws the frame and the `here` mark (non-text, 3.0): its light-256 form #d78787 is 2.73 on white.
// The measured colour pairs live in scripts/contrast-fixtures (codeforge repo, contrast-check gate); the numbers below are the same measurements.
import { test, expect } from 'claude-code/testing'
import { PAGES } from './pages/index'
import { frameRows } from './pages/frame'
import { decidePage } from './pages/decide'
import { makeT } from './i18n'
import { PALETTE } from '../tux/palette.ts'
import { CLAUDE_256, drawSeg, ink, is256, isTruecolorValue, setTruecolor } from './ui'
import type { Seg } from './model'

const lum = (hex: string): number => {
  const c = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
  return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!
}
const ratio = (a: string, b: string): number => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x! + 0.05) / (y! + 0.05) }

// the two real CC themes (2.1.332), read out of the binary, and what tmux quantizes each to (both shots measured 2026-11-29)
const DARK_BG = '#1e1e1e'
const LIGHT_BG = '#ffffff'
const TEXT_BAR = 4.5

test('ink: 256 mode swaps only the frame key; every text key (inactive included) passes through so CC picks it per theme', () => {
  try {
    setTruecolor(false)
    expect(is256()).toBe(true)
    expect(ink('claude')).toBe(CLAUDE_256)
    expect(ink('inactive')).toBe('inactive')
    expect(ink('success')).toBe('success')
    expect(ink(undefined)).toBeUndefined()
    setTruecolor(true)
    expect(ink('claude')).toBe('claude')
    expect(ink('inactive')).toBe('inactive')
  } finally { setTruecolor(true) }
  expect(isTruecolorValue('truecolor', 'xterm') && isTruecolorValue('24bit', 'xterm') && isTruecolorValue(undefined, undefined)).toBe(true)
  expect(isTruecolorValue('truecolor', 'xterm-256color'), 'truecolor claimed on a *-256color terminal: CC quantizes, so lean to 256').toBe(false)
  expect(isTruecolorValue('truecolor', 'xterm', '/tmp/tmux-1/default,1,0'), 'under tmux').toBe(false)
  expect(isTruecolorValue(undefined, 'xterm-256color') || isTruecolorValue('', 'screen-256color'), 'a real 256-colour terminal is not truecolor').toBe(false)
})

test('the inactive key clears the 4.5 text bar on its own theme, truecolour and 256-quantized alike', () => {
  expect(ratio('#999999', DARK_BG), 'inactive, dark theme, truecolour').toBeGreaterThanOrEqual(TEXT_BAR)
  expect(ratio('#949494', DARK_BG), 'inactive, dark theme as tmux draws it (246)').toBeGreaterThanOrEqual(TEXT_BAR)
  expect(ratio('#666666', LIGHT_BG), 'inactive, light theme, truecolour').toBeGreaterThanOrEqual(TEXT_BAR)
  expect(ratio('#626262', LIGHT_BG), 'inactive, light theme as tmux draws it (241)').toBeGreaterThanOrEqual(TEXT_BAR)
  // why the pane's old grey is gone: it clears 3:1 on both but loses the text bar on dark
  expect(ratio('#767676', DARK_BG), 'the retired fixed grey fails the text bar on dark').toBeLessThan(TEXT_BAR)
  // and why `claude` still needs its 256 replacement: non-text bar, light theme only
  expect(ratio('#d78787', LIGHT_BG), 'the quantized claude key is the failure being kept out').toBeLessThan(3)
  expect(ratio(CLAUDE_256, LIGHT_BG), CLAUDE_256 + ' on the light background').toBeGreaterThanOrEqual(3)
  expect(ratio(CLAUDE_256, DARK_BG), CLAUDE_256 + ' on the dark background').toBeGreaterThanOrEqual(3)
})

test('drawSeg: a dim run is the inactive theme key in both depths and never SGR 2; the frame key keeps its 256 swap', () => {
  try {
    setTruecolor(false)
    const dim256 = drawSeg({ text: 'x', dim: true })
    expect(dim256.color).toBe('inactive')
    expect(dim256.dimColor).toBeUndefined()
    expect(drawSeg({ text: 'x', color: 'inactive' }).color).toBe('inactive')
    expect(drawSeg({ text: 'x', color: 'claude' }).color).toBe(CLAUDE_256)
    setTruecolor(true)
    expect(drawSeg({ text: 'x', color: 'claude' }).color).toBe('claude')
    expect(drawSeg({ text: 'x', dim: true }).color).toBe('inactive')
    expect(drawSeg({ text: 'x', dim: true }).dimColor).toBeUndefined()
  } finally { setTruecolor(true) }
  // a palette colour a segment carries wins over its dim flag
  expect(drawSeg({ text: 'x', dim: true, color: 'warning' } as Seg).color).toBe('warning')
})

test('rendered 待決 frame at 13/14/17/40/50 rows: nothing is drawn with SGR 2 or with the frame key in 256 mode', () => {
  const t = makeT('zh-TW') as never
  try {
    setTruecolor(false)
    for (const rows of [13, 14, 17, 40, 50]) {
      const cards = [{ id: 'd-c1', title: '合併 plan', question: '要不要合併？', background: null, options: [{ label: '合併', detail: '', recommended: true }, { label: '再審', detail: '', recommended: false }] }]
      const ctx = { live: null, console: null, size: { cols: 120, rows }, t, nowMs: 0, box: true, maxRows: rows, v74: { decide: cards, awaiting: [{ id: 'd-a1', title: '插電', question: '插？', operator_steps: ['插電', '按完成'] }], pm: null, todo: null, nav: { cursor: 0, picks: {}, notes: {}, noteMode: false } } } as never
      const segs = frameRows(decidePage, ctx, { pages: PAGES, topAnchor: true }).flat() as Seg[]
      expect(segs.length, rows + ' rows: something is drawn').toBeGreaterThan(0)
      let dimmed = 0
      for (const s of segs) {
        const d = drawSeg(s)
        expect(d.dimColor, rows + ' rows: SGR 2 on ' + JSON.stringify(s.text)).toBeUndefined()
        expect(d.color === 'claude', rows + ' rows: the quantized frame key on ' + JSON.stringify(s.text)).toBe(false)
        if (s.dim === true) dimmed++
      }
      expect(dimmed, rows + ' rows: the frame draws dim runs, so the rule above is not vacuous').toBeGreaterThan(0)
    }
  } finally { setTruecolor(true) }
})

test('the 建議 row is readable on a light background (PM 01M8N7WWHSZ, B120): light takes action (remember), dark keeps attention', () => {
  // attention/warning lands at ~3.25 on the light theme's 256 cube; remember measures 8.59 on light (B116).
  // The row is the mod's own drawing, so no exemption (PM: 能改的就不要豁免); dark 維持原色.
  const t = makeT('zh-TW') as never
  const cards = [{ id: 'd-c1', title: '合併 plan', question: '要不要合併？', background: null, options: [{ label: '合併', detail: '', recommended: true }, { label: '再審', detail: '', recommended: false }] }]
  const recColorOf = (lightBg?: boolean): string | undefined => {
    const ctx = { live: null, console: null, size: { cols: 120, rows: 40 }, t, nowMs: 0, box: true, maxRows: 40, ...(lightBg === undefined ? {} : { lightBg }), v74: { decide: cards, awaiting: null, pm: null, todo: null, nav: { cursor: 0, picks: {}, notes: {}, noteMode: false } } } as never
    const segs = frameRows(decidePage, ctx, { pages: PAGES, topAnchor: true }).flat() as Seg[]
    const rec = segs.find(s => s.text.includes('建議'))
    expect(rec, 'the recommended row drew its ✧ 建議 mark').toBeDefined()
    const label = segs.find(s => s.text.includes('a: 合併') && s.color !== undefined)
    expect(label, 'the recommended option label carries the same colour').toBeDefined()
    expect(label!.color, 'label and mark share the row colour').toBe(rec!.color)
    return rec!.color
  }
  expect(recColorOf(), 'dark (no light signal) keeps attention').toBe(PALETTE.attention)
  expect(recColorOf(false), 'dark keeps attention').toBe(PALETTE.attention)
  expect(recColorOf(true), 'a light background takes action (remember)').toBe(PALETTE.action)
})
