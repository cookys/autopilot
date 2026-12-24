// v74-d.test.ts — S3 待決 (all cards on one page, Buttons only on the selected card) and S9 待辦. ctx.v74 is built from fixtures/v74/*.json here; the pages never read fixtures.
import { test, expect } from 'claude-code/testing'
import decideFx from '../fixtures/v74/decide.fixture'
import todoFx from '../fixtures/v74/todo.fixture'
import { frameRows, v74BodyStatusRow, v74TitleSegs } from './frame'
import { PAGES } from './index'
import { displayWidth } from '../model'
import { decidePage, decideReduce, NO_NAV, v74Pool } from './decide'
import { todoPage, dueText } from './todo'
import { makeT } from '../i18n'
import { PALETTE } from '../../tux/palette.ts'
import type { DecideCard, TodoCard, V74Ctx } from '../v74/contract'
import type { Row } from './rows'
import { newScroll } from '../scrollmath'

// r10b #2: s previews first, the second s sends
const sendS = (nav: Parameters<typeof decideReduce>[0], c: Parameters<typeof decideReduce>[2], now: number) => decideReduce(nav, { kind: 'submit' }, c, now)


const t = makeT('zh-TW')
const decide = decideFx as DecideCard[]
const todo = todoFx as TodoCard[]
const v74 = (o: Partial<V74Ctx> = {}): V74Ctx => ({ pm: null, pmFetchedMs: null, decide, todo, nav: { cursor: 0, picks: {}, notes: {}, noteMode: false }, ...o })
const ctxOf = (o: Partial<V74Ctx>, rows = 30, cols = 120) => ({ live: null, console: null, size: { cols, rows }, t, nowMs: 1794200000000, v74: v74(o) }) as never
const text = (r: Row): string => r.map(s => s.text).join('')
const pressed = (rows: Row[]): string[] => rows.flatMap(r => r.filter(s => s.press !== undefined && s.press.startsWith('key:')).map(s => s.press as string))

test('v74-d: 待決 draws every card; only the selected card has a/b/c Buttons (negative: others have none)', () => {
  const { body, actions } = decidePage.render(ctxOf({ nav: { cursor: 2, picks: {}, notes: {}, noteMode: false } }))
  const all = body.map(text).join('\n')
  for (const c of decide) expect(all).toContain(c.title)
  expect(all).toContain('‣  3. 預覽先拍幾欄')
  expect(all).not.toContain('‣  1.')
  expect(all).not.toContain('▸  3.')
  expect(all).toContain('· 合併 ✧') // card 1: plain text with the recommended mark
  expect(all).toContain('a: 80 欄')
  expect(all).toContain('b: 120 欄 ✧')
  expect(all).not.toContain('a: 合併')
  expect(pressed(body).filter(p => /key:[abc]/.test(p))).toEqual(['key:a', 'key:b', 'key:c'])
  expect(pressed(body)).toContain('key:m')
  expect(text(actions[0])).toBe('送出已選 0 張 · 另 3 張未選')
})

test('v74-d: cursor on card 1 moves the Buttons to card 1 (negative: card 3 plain again)', () => {
  const { body } = decidePage.render(ctxOf({}))
  const all = body.map(text).join('\n')
  expect(all).toContain('a: 合併 ✧')
  expect(all).toContain('· 120 欄 ✧')
  expect(all).not.toContain('a: 80 欄')
})

test('v74-d: send-all counts answered cards and a note shows inside the selected card', () => {
  const nav = { ...NO_NAV, cursor: 1, picks: { 'd-a1b2c3e1': 0, 'd-a1b2c3e2': 1 }, notes: { 'd-a1b2c3e2': '今晚太趕' } }
  const ctx = { ...ctxOf({}), decide: nav }
  const { body, actions } = decidePage.render(ctx)
  expect(text(actions[0])).toBe('送出已選 2 張 · 另 1 張未選')
  expect(body.map(text).join('\n')).toContain('m 附註：今晚太趕')
})

test('v74-d: reducer on v7.4 cards: j/k move, pick + s holds every answered card (negative: s with no answer sends nothing)', () => {
  const ctx = ctxOf({})
  const t0 = 1794200000000
  expect(sendS(NO_NAV, ctx, t0).effect).toBeNull()
  let n = decideReduce(NO_NAV, { kind: 'move', by: 1 }, ctx, t0).nav
  expect(n.cursor).toBe(1)
  expect(decideReduce({ ...n, cursor: 2 }, { kind: 'move', by: 1 }, ctx, t0).nav.cursor).toBe(2) // clamped
  n = decideReduce(n, { kind: 'pick', index: 1 }, ctx, t0).nav
  expect(n.picks['d-a1b2c3e2']).toBe(1)
  const sent = decideReduce({ ...n, cursor: 0 }, { kind: 'pick', index: 0 }, ctx, t0).nav
  const r = sendS(sent, ctx, t0)
  expect(r.effect?.kind).toBe('send')
  expect(Object.keys(r.nav.hold ?? {}).sort()).toEqual(['d-a1b2c3e1', 'd-a1b2c3e2'])
})

test('v74-d: v74Pool adds the list cards to the send pool once (negative: same id not doubled)', () => {
  const own = v74Pool([], decide)
  expect(own.map(d => d.id)).toEqual(decide.map(c => c.id))
  expect(own[0].options[0].label).toBe('合併')
  expect(v74Pool(own, decide).length).toBe(3)
  expect(v74Pool([], null)).toEqual([])
})

test('v74-d: 待決 with a null source shows the broken row, no cards; the legacy draw (no v74) is unchanged', () => {
  const { body, actions } = decidePage.render(ctxOf({ decide: null }))
  expect(body.length).toBe(1)
  expect(text(body[0])).toBe('✗ 沒有待決來源（fleet decision list）')
  expect(body[0].some(s => s.color === PALETTE.broken)).toBe(true)
  expect(actions.map(text).join('')).toContain('待決在 band 上')
  expect(pressed(actions)).toEqual([])
  expect(decidePage.render({ live: null, console: null, size: { cols: 120, rows: 30 }, t, nowMs: 0 } as never).body).toEqual([])
})

test('v74-d: 待決 separates empty list, source error with rc, and missing source', () => {
  // 1. Empty list (source healthy, no open cards): calm state, no ✗, no error color
  const empty = decidePage.render(ctxOf({ decide: [] }))
  expect(empty.body.length).toBe(1)
  expect(text(empty.body[0])).toContain('目前沒有待決卡')
  expect(text(empty.body[0])).not.toContain('✗')
  expect(empty.body[0].some(s => s.color === PALETTE.broken)).toBe(false)
  expect(empty.actions).toEqual([])

  const emptyEn = decidePage.render({ live: null, console: null, size: { cols: 120, rows: 30 }, t: makeT('en'), nowMs: 1794200000000, v74: v74({ decide: [] }) } as never)
  expect(text(emptyEn.body[0])).toContain('No pending decision cards')
  expect(text(emptyEn.body[0])).not.toContain('✗')

  // 2. Source error (cards null + error): ✗ + raw error + rc + source tag, in error color
  const errored = decidePage.render(ctxOf({ decide: null, decideError: 'bus timeout（rc=2）' }))
  const errText = errored.body.map(text).join('')
  expect(errText).toContain('✗')
  expect(errText).toContain('bus timeout（rc=2）')
  expect(errText).toContain('（fleet decision list）')
  expect(errText).not.toContain('沒有待決來源')
  expect(errored.body.every(r => r.some(s => s.color === PALETTE.broken))).toBe(true)

  const viaErrors = decidePage.render(ctxOf({ decide: null, errors: { decide: 'cli down（rc=7）' } }))
  const viaText = viaErrors.body.map(text).join('')
  expect(viaText).toContain('✗')
  expect(viaText).toContain('cli down（rc=7）')
  expect(viaText).toContain('（fleet decision list）')

  // 3. No source (cards null + no error): preserves original missing-source string
  const missing = decidePage.render(ctxOf({ decide: null, decideError: null }))
  expect(missing.body.length).toBe(1)
  expect(text(missing.body[0])).toBe('✗ 沒有待決來源（fleet decision list）')
  expect(missing.body[0].some(s => s.color === PALETTE.broken)).toBe(true)
})

test('v74-d: 待辦 shows due dates and Buttons only for the selected card', () => {
  expect(todoPage.id).toBe('todo')
  expect(todoPage.key).toBe('8')
  expect(PAGES.find(p => p.id === 'todo')).toBe(todoPage)
  const { body, actions } = todoPage.render(ctxOf({ nav: { cursor: 1, picks: {}, notes: {}, noteMode: false } }))
  const all = body.map(text).join('\n')
  expect(all).toContain('待辦 1／2 到期 ' + dueText(todo[0].dueMs))
  expect(all).toContain('待辦 2／2 無期限')
  expect(all).toContain('截圖保留天數')
  expect(pressed(body)).toEqual([]) // the cards themselves carry no Button
  expect(actions.map(text).join('\n')).toContain('對第 2 張')
  expect(pressed(actions)).toEqual(['key:a', 'key:b', 'key:c'])
  expect(dueText(null)).toBeNull()
  expect(dueText(todo[0].dueMs)).toMatch(/^\d\d-\d\d$/)
})

test('v74-d: 待辦 with a null source draws the broken row, never fixture data (negative control)', () => {
  const { body, actions } = todoPage.render(ctxOf({ todo: null }))
  expect(body.length).toBe(1)
  expect(text(body[0])).toContain('無來源：fleet todo 尚未接線')
  expect(body.map(text).join('')).not.toContain('金鑰')
  expect(actions).toEqual([])
})

test('v74-d: 待辦 with a fetched-but-empty awaiting store draws the no-todo page; never fetched keeps the broken row', () => {
  // the store was read at least once (awaitingFetchedMs set) and simply has no card: the normal empty page
  const empty = todoPage.render(ctxOf({ todo: null, awaiting: [], awaitingFetchedMs: 1794200000000 }))
  const all = empty.body.map(text).join('\n')
  expect(all).toContain(t('v74.d.todo_none'))
  // the deferred-card hint is gone: the todo page has no deferred-card source, the sentence could never come true
  expect(all).not.toContain(t('v74.d.todo_none_hint'))
  expect(all).not.toContain('延後')
  expect(all).not.toContain('無來源')
  expect(empty.actions).toEqual([])
  // never fetched (no awaitingFetchedMs): the missing-source row stays
  const never = todoPage.render(ctxOf({ todo: null }))
  expect(never.body.length).toBe(1)
  expect(text(never.body[0])).toContain('無來源：fleet todo 尚未接線')
  expect(never.actions).toEqual([])
})

test('v74-d: 待辦 keeps a card with no operator_steps (the question draws as its single step) (negative: the old filter drops it)', () => {
  // awaitingSteps (feeds.ts) falls back to the question when the steps are empty: the card stays on the page
  const card = { id: 'd-nostep0001', title: '沒有步驟的卡', question: '先在審查席把結論寫回單上', operator_steps: [] }
  const all = todoPage.render(ctxOf({ todo: null, awaiting: [card], awaitingFetchedMs: 1794200000000 })).body.map(text).join('\n')
  expect(all).toContain('沒有步驟的卡')
  expect(all).toContain('1. 先在審查席把結論寫回單上')
  expect(all).not.toContain(t('v74.d.todo_none'))
})

test('v74-d: the frame stops reading 待辦 as failed once the store was fetched; a later failure shows the last read under the error (whole frameRows page + border title)', () => {
  const awaiting = [{ id: 'd-frame0001', title: '換版卡', question: '換版說 yes', operator_steps: ['到 live pane 打 yes'] }]
  const name = { text: '待辦' }
  // fetched (awaitingFetchedMs set): the whole framed page — border title included — carries no 讀取失敗, and the card draws
  const okCtx = ctxOf({ todo: null, awaiting, awaitingFetchedMs: 1794200000000, ages: { todo: 1794200000000 }, errors: {} })
  const okAll = frameRows(todoPage, okCtx, { pages: PAGES }).map(text).join('\n')
  expect(okAll).not.toContain('讀取失敗')
  expect(okAll).toContain('到 live pane 打 yes')
  expect(v74TitleSegs(todoPage, okCtx, name).map(s => s.text).join('')).not.toContain('讀取失敗')
  // read before, failed since: the border title fails, the body status row names the reason and says this is the last read's data
  const staleCtx = ctxOf({ todo: null, awaiting, awaitingFetchedMs: 1794200000000, ages: { todo: 1794200000000 }, errors: { todo: 'boom（rc=1）' } })
  const staleAll = frameRows(todoPage, staleCtx, { pages: PAGES }).map(text).join('\n')
  const staleTitle = v74TitleSegs(todoPage, staleCtx, name).map(s => s.text).join('')
  expect(staleTitle).toContain('讀取失敗')
  expect(staleTitle).toContain('fleet todo --json')
  const status = v74BodyStatusRow(todoPage, staleCtx, 120)
  expect(status === null ? '' : text(status)).toContain('讀取失敗：boom（rc=1）')
  expect(status === null ? '' : text(status)).toContain('上次')
  expect(staleAll).toContain('到 live pane 打 yes') // the last good cards still draw under the failure
  // never fetched keeps the old broken-source wording in the border
  const neverCtx = ctxOf({ todo: null })
  expect(v74TitleSegs(todoPage, neverCtx, name).map(s => s.text).join('')).toContain('讀取失敗')
})

test('v74-d: 卡檔損壞 with no good card draws the damaged row instead of the empty page; with good cards the row sits above them', () => {
  const damaged = ['broken-card.json']
  const awaiting = [{ id: 'd-good00001', title: '好卡', question: '好卡的問題', operator_steps: ['做一件事'] }]
  // only damage, no card: the damaged row replaces the no-todo page
  const only = todoPage.render(ctxOf({ todo: null, awaiting: [], awaitingFetchedMs: 1794200000000, damaged }))
  const onlyAll = only.body.map(text).join('\n')
  expect(onlyAll).toContain('卡檔損壞，讀不到：')
  expect(onlyAll).toContain('broken-card.json')
  expect(onlyAll).not.toContain(t('v74.d.todo_none'))
  // with good cards: the damaged row comes before the first card's head row
  const mixed = todoPage.render(ctxOf({ todo: null, awaiting, damaged }))
  const rows = mixed.body.map(text)
  const dmgAt = rows.findIndex(l => l.includes('卡檔損壞'))
  const cardAt = rows.findIndex(l => l.includes('等你動手'))
  expect(dmgAt).toBeGreaterThanOrEqual(0)
  expect(cardAt).toBeGreaterThan(dmgAt)
})

test('v74-d: a long step prints in full at 40 and 80 columns — wrapped rows, no cut and no ellipsis (negative: the old fit cuts the tail)', () => {
  const step = '在 cuda 主機的 tmux pane 輸入框打 yes 送出，然後等 fleet watch 的綠燈，再把審查結論寫回單上，最後合併並清理 worktree'
  const tail = '最後合併並清理 worktree'
  const awaiting = [{ id: 'd-long0001', title: '長步驟卡', question: 'q', operator_steps: [step] }]
  for (const [cols, rowsN] of [[40, 30], [80, 30]] as const) {
    const body = todoPage.render(ctxOf({ todo: null, awaiting, awaitingFetchedMs: 1794200000000 }, rowsN, cols)).body
    const all = body.map(text).join('\n')
    expect(all, 'head of the step survives at ' + cols).toContain('1. 在 cuda 主機的 tmux pane')
    expect(all, 'tail of the step survives at ' + cols).toContain(tail)
    expect(all, 'no ellipsis at ' + cols).not.toContain('…')
    for (const r of body) expect(displayWidth(text(r)), 'row fits ' + cols).toBeLessThanOrEqual(cols)
  }
})

test('v74-d: card text control characters are filtered, and a multi-line question title takes its first non-blank line with no flush-left row', () => {
  const card = { id: 'd-ctl00001', title: '鈴\x07格\x08退\r回\t位\u0085鬼', question: '', operator_steps: [] }
  const cardMulti = { id: 'd-multiline1', title: null, question: '第一行標題\n\n第二行', operator_steps: [] }
  const body = todoPage.render(ctxOf({ todo: null, awaiting: [card, cardMulti], awaitingFetchedMs: 1794200000000 })).body
  const rows = body.map(text)
  const all = rows.join('\n')
  expect(all).toContain('鈴格退回 位鬼') // bell/backspace/CR/C1 gone, Tab became one space
  for (const ch of ['\x07', '\x08', '\r', '\u0085']) expect(all, 'control char gone: ' + JSON.stringify(ch)).not.toContain(ch)
  expect(all).toContain('1. 第一行標題') // first non-blank line is the title / the question step
  expect(all).toContain('第二行') // the rest of the question still draws, hung under it
  for (const r of rows) {
    if (r.includes('第二行')) expect(r.startsWith('  '), 'no flush-left continuation: ' + JSON.stringify(r)).toBe(true)
  }
})

test('v74-d: both pages keep the fixed frame height at 80 / 120 / 209 columns', () => {
  for (const [cols, rows] of [[80, 24], [120, 30], [209, 49]] as const) {
    for (const page of [decidePage, todoPage]) {
      expect(frameRows(page, ctxOf({}, rows, cols), { pages: PAGES }).length).toBe(rows)
    }
  }
})

test('v74-d: a short allocation keeps the selected card on screen', () => {
  const { body } = decidePage.render(ctxOf({ nav: { cursor: 2, picks: {}, notes: {}, noteMode: false } }, 14, 120))
  expect(body.map(text).join('\n')).toContain('a: 80 欄')
})

test('R6: letters label both the key and the selected option', () => {
  const cards = [{ ...decide[0], options: [
    { label: 'B 先不要', detail: '', recommended: false },
    { label: 'A 可以', detail: '', recommended: false },
  ] }]
  const ctx = ctxOf({ decide: cards })
  const body = decidePage.render(ctx).body
  expect(body.map(text).join('\n')).toContain('a: A 可以')
  expect(pressed(body)).toContain('key:a')
  expect(decideReduce(NO_NAV, { kind: 'pick', index: 0 }, ctx, 0).nav.picks[cards[0].id]).toBe(1)
  // Reverse control: the old positional mapping selects B, so it fails the A assertion.
  expect(cards[0].options[0].label.startsWith('A ')).toBe(false)
})

test('R6: todo action labels use the option letters', () => {
  const cards = [{ ...todo[0], options: [
    { label: 'B 先不要', detail: '', recommended: false },
    { label: 'A 可以', detail: '', recommended: false },
  ] }]
  const actions = todoPage.render(ctxOf({ todo: cards })).actions
  expect(actions.map(text).join('\n')).toContain('[a] A 可以')
  expect(pressed(actions)).toContain('key:a')
})

test('v74-d: the framed 待辦 page never says 資料不足 once the store was read — cards, no cards and damage-only alike (negative: without awaitingFetchedMs the line stays)', () => {
  // read (awaitingFetchedMs set), empty store: never 資料不足 — and, ctx.console being null (the
  // panel's whole-page ctx), the bottom is the todo_none line: the page never looked at 待決, so it
  // does not get to say the calm line either (todofoot3 01MABY9RJK; the old assertion expected frame.calm here)
  const empty = frameRows(todoPage, ctxOf({ todo: null, awaiting: [], awaitingFetchedMs: 1794200000000, errors: {} }), { pages: PAGES }).map(text).join('\n')
  expect(empty).not.toContain('資料不足，無法判定')
  expect(empty).not.toContain(t('frame.calm'))
  expect(empty).toContain(t('v74.d.todo_none'))
  // read with a card: the card's own actions fill the area, and 資料不足 does not appear either
  const withCard = frameRows(todoPage, ctxOf({ todo: null, awaiting: [{ id: 'd-frame0002', title: '換版卡', question: '換版說 yes', operator_steps: ['到 live pane 打 yes'] }], awaitingFetchedMs: 1794200000000, errors: {} }), { pages: PAGES }).map(text).join('\n')
  expect(withCard).toContain('到 live pane 打 yes')
  expect(withCard).not.toContain('資料不足，無法判定')
  // damage-only read: still a read, still no 資料不足
  const damaged = frameRows(todoPage, ctxOf({ todo: null, awaiting: [], awaitingFetchedMs: 1794200000000, damaged: ['broken-card.json'], errors: {} }), { pages: PAGES }).map(text).join('\n')
  expect(damaged).toContain('卡檔損壞，讀不到：')
  expect(damaged).not.toContain('資料不足，無法判定')
  // never read (no awaitingFetchedMs): the missing-source wording stays
  const never = frameRows(todoPage, ctxOf({ todo: null, errors: {} }), { pages: PAGES }).map(text).join('\n')
  expect(never).toContain('資料不足，無法判定')
})

test('v74-d: the 待辦 bottom line counts 等你動手 cards and never says 沒有要你處理的事 while one waits (whole frameRows page)', () => {
  const awaiting = [{ id: 'd-foot00001', title: '換版卡', question: '換版說 yes', operator_steps: ['到 live pane 打 yes'] }]
  // (a) awaiting cards, no pending decisions: the bottom line names the count, never the calm line
  const withCard = frameRows(todoPage, ctxOf({ todo: null, awaiting, awaitingFetchedMs: 1794200000000, errors: {} }), { pages: PAGES }).map(text).join('\n')
  expect(withCard).toContain('1 張等你動手')
  expect(withCard).not.toContain(t('frame.calm'))
  expect(withCard).not.toContain('資料不足，無法判定')
  // (a2) awaiting cards AND pending decision cards (console.cards, sources ok): both clauses, joined with ；
  const snap = { generated_at_ms: 1794200000000, sources: { cards: { at_ms: 1794200000000, state: 'ok' } }, counts: { decisions: 2, exceptions: 0, quota_risk: 0, tabs: {}, summary: { lines: {}, hosts: {}, hints: 0, quota_worst: null } }, items: [], quota: { pools: [], seats: [] }, cards: [{ id: 'd-c0000001', question: 'q1', status: 'open', opened_at_ms: 1794100000000, executor_display: null }, { id: 'd-c0000002', question: 'q2', status: 'open', opened_at_ms: 1794100000000, executor_display: null }], lines: [] }
  const both = frameRows(todoPage, { ...(ctxOf({ todo: null, awaiting, awaitingFetchedMs: 1794200000000, errors: {} }) as object), console: snap } as never, { pages: PAGES }).map(text).join('\n')
  expect(both).toContain('1 張等你動手；待決 2 張卡等你')
  expect(both).not.toContain(t('frame.calm'))
  // (b) 0 pending + 0 awaiting, the store read landed, ctx.console null (the panel's whole-page
  // ctx): the todo_none line — the page never looked at 待決, so not the calm line (todofoot3 01MABY9RJK;
  // the old assertion expected frame.calm here)
  const empty = frameRows(todoPage, ctxOf({ todo: null, awaiting: [], awaitingFetchedMs: 1794200000000, errors: {} }), { pages: PAGES }).map(text).join('\n')
  expect(empty).not.toContain(t('frame.calm'))
  expect(empty).toContain(t('v74.d.todo_none'))
  // (c) the awaiting store never read (no awaitingFetchedMs): 資料不足, never the calm line
  const unreadable = frameRows(todoPage, ctxOf({ todo: null, errors: {} }), { pages: PAGES }).map(text).join('\n')
  expect(unreadable).toContain('資料不足，無法判定')
  expect(unreadable).not.toContain(t('frame.calm'))
})

test('v74-d: a todo read that came back incomplete never bottoms out at the calm line — damage-only and read-error alike (whole frameRows page)', () => {
  // (a) only damaged files, no good card: the body keeps its single 卡檔損壞 row and the bottom is the
  // one incomplete line — never the calm line, never a second damage list
  const damaged = frameRows(todoPage, ctxOf({ todo: null, awaiting: [], awaitingFetchedMs: 1794200000000, damaged: ['broken-card.json'], errors: {} }), { pages: PAGES }).map(text).join('\n')
  expect(damaged).toContain('卡檔損壞，讀不到：')
  expect(damaged).not.toContain(t('frame.calm'))
  expect(damaged).toContain(t('frame.todo_incomplete'))
  expect(damaged.indexOf('卡檔損壞，讀不到：')).toBe(damaged.lastIndexOf('卡檔損壞，讀不到：'))
  // (b) the store read landed but errored (errors.todo, the awaiting feed's error; 0 rows kept): not the calm line either
  const errored = frameRows(todoPage, ctxOf({ todo: null, awaiting: [], awaitingFetchedMs: 1794200000000, errors: { todo: 'open-decision: timeout（rc=2）' } }), { pages: PAGES }).map(text).join('\n')
  expect(errored).not.toContain(t('frame.calm'))
  expect(errored).toContain(t('frame.todo_incomplete'))
})

// todofoot3 01MABY9RJK: 有待決卡（v74.decide 的 fixture 三張）、沒有待辦卡（awaiting: []），而
// ctx.console 為 null —— 面板整頁用 frameRows、panel-print 的整頁 ctx 一律 console: null，待決從來
// 沒被查過，底列不得下「沒有事」的結論（negative: 拿掉 emptyState 的 todo_none 子句此題變紅）。
test('v74-d: the todo page with decide cards pending but no console source never bottoms out at the calm line (whole frameRows page)', () => {
  const out = frameRows(todoPage, ctxOf({ todo: null, awaiting: [], awaitingFetchedMs: 1794200000000, errors: {} }), { pages: PAGES }).map(text).join('\n')
  expect(out).not.toContain(t('frame.calm'))
  expect(out).toContain(t('v74.d.todo_none'))
})

test('v74-d: 待決 list summary (pendingBody) says 送出中 while the claim is in flight, never 已送出', () => {
  const now = 1794200000000
  const nav = { ...NO_NAV, cursor: 0, picks: { 'd-a1b2c3e1': 0 }, sent: { 'd-a1b2c3e2': now }, claiming: { 'd-a1b2c3e2': now } }
  const ctx = { ...ctxOf({}), decide: nav, pendingScroll: { list: newScroll(), detail: newScroll(), cursor: '' } }
  const { body } = decidePage.render(ctx as never)
  const all = body.map(text).join('\n')
  expect(all).toContain('外掛更新時機')
  expect(all, 'the non-cursor card summary says 送出中 while claiming').toContain('送出中')
  expect(all, 'the summary does not say 已送出 before the claim settles').not.toContain('已送出')
})
