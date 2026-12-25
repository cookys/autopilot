// The clearable counts say when they were measured (residue.json `at`, the scan's own end): short, host local, dropped before any number, never invented.
import { test, expect } from 'claude-code/testing'
import { makeT } from './i18n'
import { NO_DETAIL, NO_SECTIONS, RESIDUE_STALE_MIN, displayWidth, hhmm, measuredAt, readResidue } from './model'
import { hygieneTabLines, nowLines } from './tabs'
import type { LiveSnapshot, PaneLine } from './model'

const KEY = 'measured'
const AT = '2026-10-15T21:11:32.126Z'
const T = hhmm(Date.parse(AT))
const ZH = makeT('zh-TW')
const EN = makeT('en')

const band = { kind: 'running', key: 'suggestion', why: 'ok', verdictReason: null, mark: '◉', verdict: 'v', head: '', progress: '—', progressDim: false, reason: null, project: 'repo', elapsed: '10m', phase: '—', slots: [] }
const doc = (at: string | null) => ({
  schema: 'autopilot.residue/1', project_key: KEY, ...(at === null ? {} : { at }), reapable_worktrees: 2, by_class: { 'clean-integrated': 2 }, needs_human_count: 2, needs_human_bytes: null,
  needs_human: [1, 2].map(n => ({ kind: 'worktree', class: 'clean-integrated', age_days: 1, bytes: null, reason: 'merged', command: 'git worktree remove /w/a' + n, path: '/w/a' + n })),
})
const snap = (at: string | null): LiveSnapshot => ({
  state: 'ok', text: '', header: 'h', metrics: { ctx: '37%' }, band, pending: [], project_key: null, root_run_id: null, link: null, rows: [], gates: null, sections: NO_SECTIONS,
  review: { plan: null, code: null }, published_at: null, session_as_of: null, host_as_of: null,
  detail: { ...NO_DETAIL, now_ms: Date.parse(AT), project: 'repo', residue: readResidue(JSON.stringify(doc(at)), KEY) }, activity: [], recent: [],
}) as never
const ctx = (t: typeof ZH, cols: number) => ({ t, cols, expanded: new Set<string>(), folded: new Set<string>() })
const line = (ls: PaneLine[], word: string): string => ls.map(l => l.text.trimEnd()).find(l => l.includes(word)) ?? ''

test('measuredAt: full words, then the bare time, then nothing; no readable time says nothing', () => {
  expect(measuredAt(ZH, AT)).toBe(T + ' 量')
  expect(measuredAt(EN, AT)).toBe('as of ' + T)
  expect(measuredAt(EN, AT, 6)).toBe(T)
  expect(measuredAt(ZH, AT, 4)).toBe('')
  expect(measuredAt(ZH, null)).toBe('')
  expect(measuredAt(ZH, 'not a time')).toBe('')
})

test('the 可以直接清掉 header and the 現況 row carry the time in both locales, and keep the count when narrow', () => {
  expect(line(hygieneTabLines(snap(AT), ctx(ZH, 76)), '可以直接清掉')).toContain('可以直接清掉  2 · ' + T + ' 量')
  expect(line(hygieneTabLines(snap(AT), ctx(EN, 76)), 'Safe to clear')).toContain('as of ' + T)
  expect(line(nowLines(snap(AT), ctx(ZH, 76)), '個可清')).toContain('2 個可清 · ' + T + ' 量')
  for (const cols of [20, 24, 28, 32]) {
    const head = line(hygieneTabLines(snap(AT), ctx(ZH, cols)), '可以直接')
    expect(head).toContain('2')
    expect(displayWidth(head)).toBeLessThanOrEqual(cols)
    if (cols <= 24) expect(head.includes(T)).toBe(false)
  }
})

test('no time in the file: no time on screen', () => {
  expect(line(hygieneTabLines(snap(null), ctx(ZH, 76)), '可以直接清掉')).not.toContain('量')
  expect(line(nowLines(snap(null), ctx(ZH, 76)), '個可清')).not.toContain('量')
})

test('an hour-old scan is normal: the panel calls residue.json stale only past the rescan cap', () => {
  expect(RESIDUE_STALE_MIN > 60 && RESIDUE_STALE_MIN <= 70).toBe(true)
})
