// 01MB34RQ: the two read failures the person saw on the 產線 area - an over-size task list and `courier_unavailable` - and the one
// plain line that stands for either; the CLI's own error text is never drawn.
import { test, expect } from 'claude-code/testing'
import { makePmFeed } from './v74/feeds'
import { nowPage } from './pages/now'
import { dispatchView } from './pages/dispatch'
import { fleetView } from './pages/fleet'
import { v74BodyStatusRow } from './pages/frame'
import { makeT } from './i18n'

const t = makeT('zh-TW')
const NOW = 1795150000000
const PLAIN = '產線資料暫時讀不到'
const doc = (extra: object = {}) => JSON.stringify({ schema: 'fleet.pm.status', schema_version: 2, generated_at_ms: NOW, selector: null,
  projects: [{ project: 'line-a', root_id: null, counts: { stuck: 0, overdue: 0, running: 1, waiting: 0, total: 1 }, tasks: [] }], ...extra })
const COURIER = 'courier_unavailable: no courier answered the task query'
const all = (ctx: any): string[] => {
  const text = (rows: any[]) => rows.map(r => r.map((s: any) => s.text).join('')).join('\n')
  const status = v74BodyStatusRow(nowPage, ctx)
  return [text(nowPage.render(ctx).body), text(dispatchView(ctx).body), text(fleetView(ctx).body), status === null ? '' : text([status])]
}
const ctxOf = (pmError: string | null, fleetError: string | null): any => ({
  live: null, console: null, size: { cols: 94, rows: 36 }, t, nowMs: NOW,
  v74: { pm: null, pmFetchedMs: null, pmError, fleetError, decide: null, todo: null, nav: { cursor: 0, picks: {}, notes: {}, noteMode: false }, errors: { now: pmError, fleet: fleetError } },
})
const plainOnly = (pages: string[], raw: RegExp): void => {
  for (const [i, shown] of pages.entries()) {
    expect(shown, 'view ' + i).not.toMatch(raw)
    if (i < 3) expect(shown.split(PLAIN).length - 1, 'one plain line, view ' + i + '\n' + shown).toBe(1)
  }
}

test('pm status: exit 3 for a cut list is a read; exit 3 because the courier did not answer is a failure that keeps the last rows', async () => {
  const feed = makePmFeed()
  await feed.refresh(async () => ({ exitCode: 3, stdout: doc({ list_cut: true, truncated: true }), stderr: 'fleet: courier snapshot miss; computing locally' }), NOW, true)
  expect(feed.error()).toBeNull()
  expect(feed.status()?.projects.map(p => p.project)).toEqual(['line-a'])
  const local = doc({ projects: [], warning: COURIER, task_read: { coverage: 'stale' } })
  await feed.refresh(async () => ({ exitCode: 3, stdout: local, stderr: COURIER }), NOW + 1, true)
  expect(feed.error()).toContain('courier_unavailable')
  expect(feed.status()?.projects.length, 'the last good rows stay').toBe(1)
})

test('courier_unavailable draws one plain line on every 產線 view, never the error text', async () => {
  plainOnly(all(ctxOf(COURIER + '（rc=1）', null)), /courier|rc=|fleet pm status 讀取失敗/)
})

test('an over-size task list draws one plain line on every 產線 view, never the error text', async () => {
  plainOnly(all(ctxOf(null, 'output over 2000000 bytes, not read')), /output over|bytes|上次讀取失敗/)
})
