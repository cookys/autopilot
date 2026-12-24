// mods/live/decide.test.ts — the 待決 (Decide) tab, pure half: the cards, the choice and field rows, the send row, the badge and the reply text.
// The mounted half (press an option, type a note, send, the sent state, a phone without Input) is in live.test.ts ("DECIDE mounted ...").
// Run through `bash mods/live/run-tests.sh` (a wrapper plugin named `autopilot`); the new assertions here were red on the tree before the tab existed.
import { test, expect } from 'claude-code/testing'
import { makeT } from './i18n'
import { cardTitleOf } from './cardtitle'
import { DECIDE_NONE, DECIDE_REPLY_HEAD, NO_DECIDE, NO_DETAIL, NO_SECTIONS, bandCardNote, decideFillText, decideLine, decideReply, recommendedIndex } from './model'
import { sendNow } from './decideundo'
import { appendSendLog } from './sendlog'
import { cardMain } from './band'
import { wrapLines } from './model'
import type { DecideJob, DecideView, LiveDecision, LiveSnapshot, PaneLine } from './model'
import { decideBandPlan, decideTabLines, nowLines, stripOf, tabNeeds } from './tabs'
import * as ui from './ui'
import { applyScroll, newScroll } from './scrollmath'
import { violations } from './invariants.testkit'

const LOCALES = [['zh-TW', makeT('zh-TW')], ['en', makeT('en')]] as const
const dec = (id: string | null, question: string, over: Partial<LiveDecision> = {}): LiveDecision => ({
  id, question, background: null, options: [], recommendation: null, why: null, blocks: null, not_authorized: null, source: null, opened_at: null, stale: false, age_s: 60, orphaned: false, origin: null, ...over,
})
const OPT = (label: string, description = ''): { label: string; description: string } => ({ label, description })
const THREE = [
  dec('d-4290499d', 'P5 殘留分頁要不要把已清掉的也列出來', { background: '殘留分頁現在只列要人處理的；已清掉的在自動清理那段只有數字。', options: [OPT('OK', '照現況'), OPT('完整顯示', '全列出來')], recommendation: 'OK', blocks: '下一個派工' }),
  dec('d-c24ecfd9', 'U6 要不要把建議也寫進回覆', { options: [OPT('要'), OPT('不要')] }),
  dec('d-0000free', '這個分支要叫什麼名字？'),
]
const snapOf = (pending: LiveDecision[]): LiveSnapshot => ({
  state: 'ok', text: '', header: 'h', metrics: { ctx: '37%' },
  band: { kind: 'decide', key: 'warning', why: 'r', verdictReason: null, mark: '⏶', verdict: 'v', head: '', progress: '—', progressDim: false, reason: null, project: 'repo', elapsed: '10m', phase: '—', slots: [] },
  pending, project_key: null, root_run_id: null, link: null, rows: [], gates: null, sections: NO_SECTIONS, review: null, published_at: null, session_as_of: null, host_as_of: null,
  detail: { ...NO_DETAIL, now_ms: 1, counts: { confirmed_live: 0, exited: 0, unknown: 0 } },
  activity: [], recent: [],
}) as never
const view = (over: Partial<DecideView> = {}): DecideView => ({ ...NO_DECIDE, inputs: true, ...over })
const ctxOf = (t: ReturnType<typeof makeT>, cols: number, decide?: DecideView) => ({ t, cols, expanded: new Set<string>(), folded: new Set<string>(), ...(decide === undefined ? {} : { decide }) })
const texts = (ls: PaneLine[]): string[] => ls.map(l => l.text.trimEnd())
const pressIds = (ls: PaneLine[]): string[] => ls.flatMap(l => [...new Set((l.segs ?? []).flatMap(s => (s.press === undefined ? [] : [s.press])))])

test('DECIDE card: question, then rows in the key/value grammar (key at column 2, value at column 12), a blank between cards', () => {
  const zh = makeT('zh-TW')
  const ls = decideTabLines(snapOf(THREE), ctxOf(zh, 76, view()))
  const t = texts(ls)
  expect(ls[0].kind).toBe('header')
  expect(t[0]).toMatch(/^▾ 要你決定  3 ─+$/) // the section header every other tab has, the count on its right
  expect(ui.displayWidth(ls[0].text)).toBe(75)
  expect(t[1]).toBe('⏶ 1. P5 殘留分頁要不要把已清掉的也列出來')
  const at = (prefix: string, from = 0): number => t.findIndex((x, i) => i >= from && x.startsWith(prefix))
  const bg = at('  背景      殘留分頁現在只列要人處理的')
  const blocks = at('  卡住      下一個派工')
  const row = ls.findIndex(l => l.kind === 'choice' && l.text.includes('[ ]'))
  const advice = at('  建議      ')
  const note = ls.findIndex(l => l.field !== undefined && l.field.key === 'note:d-4290499d')
  expect(bg).toBe(2)
  expect([bg < blocks, blocks < row, row < advice, advice < note], 'the order is 背景, 卡住, 選項, 建議, 補充').toEqual([true, true, true, true])
  expect(t[row + 1]).toBe('            照現況') // every option shows its description under it, not only the picked one
  expect(t[row + 2]).toBe('            [ ] 完整顯示')
  expect(t[row + 3]).toBe('            全列出來')
  expect(t[row]).toBe('  選項      [ ] ✧ OK') // the star marks the recommendation, on the option only
  expect(ls[row].segs?.filter(s => s.role === 'glyph').map(s => s.text)).toEqual([ui.GLYPHS.structure.recommend])
  expect(pressIds(ls.slice(row, row + 4))).toEqual(['pick:d-4290499d:0', 'pick:d-4290499d:1']) // one pressable row per option (its description row is plain)
  expect(t[advice]).toBe('  建議      OK') // no reason given: the recommended option alone
  expect(t[note]).toBe('  補充')
  expect(ls[note].field?.placeholder).toBe('選填；都不要就直接寫你的答案')
  expect(ls[note].segs?.[1].text).toBe('補充      ') // the key slot is 10 cells: the field starts at column 12
  // every value row hangs at column 12
  for (const l of ls.filter(x => x.kind === 'kv')) expect(l.hang).toBe(12)
  // the second card is numbered 2 and has its own row; the third has no options, so it asks for a typed reply
  expect(t.some(x => x === '⏶ 2. U6 要不要把建議也寫進回覆')).toBe(true)
  expect(t.some(x => x === '  選項      [ ] 要')).toBe(true)
  expect(t.some(x => x === '            [ ] 不要')).toBe(true)
  expect(t.some(x => x === '⏶ 3. 這個分支要叫什麼名字？')).toBe(true)
  const free = ls.find(l => l.field !== undefined && l.field.key === 'note:d-0000free')
  expect(free?.text.trim()).toBe('回覆')
  expect(free?.field?.placeholder).toBe('請輸入你的回答')
  // a blank line after every card (drawn: pane.tsx gives it a row), none before the first title or between a title and its rows
  expect(ls.filter(l => l.kind === 'blank').length).toBe(3)
  expect(ls.map((l, i) => (l.kind === 'blank' ? i : -1)).filter(i => i >= 0).every(i => ls[i + 1].kind === 'item' || ls[i + 1].kind === 'choice')).toBe(true)
  expect(ls[1].kind).toBe('item')
  // the send row is last and is inert while nothing is chosen; it says where the answers go
  const last = ls[ls.length - 1]
  expect(last.text.trim()).toBe('[ 送出（已答 0/3） ]  答案會貼進這個對話送出')
  expect(pressIds([last])).toEqual([])
  expect(last.segs?.find(s => s.text.includes('答案會貼進'))?.dim).toBe(true)
  // a card is not a screenful: three cards of this kind fit well under a page
  expect(ls.length).toBeLessThan(28)
})

test('DECIDE undo window (PM 2026-12-24 補 2, fleet 01MAHJ9DP4NJ91ZB3VJ0AG12VJ): at 80 columns the held row counts down 「N 秒後送出，按 u 收回」 and the old 即將送出，可撤回 is gone', () => {
  const until = 60_000
  const held = { hold: { 'd-4290499d': until }, now: until - 4_000 } // the same now clock pages/decide.ts draws v74.d.held with: 4 s left
  const zh = makeT('zh-TW')
  const ls = decideTabLines(snapOf(THREE), ctxOf(zh, 80, view(held)))
  const rows = texts(ls)
  expect(rows.some(x => x.includes('4 秒後送出，按 u 收回')), 'the row counts the seconds left').toBe(true)
  expect(rows.some(x => x.includes('即將送出，可撤回')), 'the old wording is gone').toBe(false)
  const en = makeT('en')
  const le = decideTabLines(snapOf(THREE), ctxOf(en, 80, view(held)))
  expect(texts(le).some(x => x.includes('in 4s, press u to take it back')), 'the en row counts down too').toBe(true)
})

test('DECIDE title: the question is bold default text, wraps from column 2 and is never repeated; the glyph keeps the attention colour; a sent title is plain (negative controls)', () => {
  const zh = makeT('zh-TW')
  const q = '這個題目非常長所以一行放不下它必須換行而且續行要從第二欄開始不能再用角落符號把整題重複一次'
  const ls = decideTabLines(snapOf([dec('d-long', q, { options: [OPT('甲'), OPT('乙')] })]), ctxOf(zh, 40, view()))
  const titles = ls.filter(l => l.kind === 'item')
  const short = cardTitleOf({ question: q }) // a card without an explicit title: the heading is the short title (20 code points and …), the full question stays on the card under 題目
  expect(short).not.toBe(q)
  expect(titles.length).toBeGreaterThanOrEqual(2)
  expect(titles[0].text.startsWith('⏶ 1. ')).toBe(true)
  for (const l of titles.slice(1)) expect(l.text.startsWith('  ') && !l.text.startsWith('   ')).toBe(true) // continuation lines start at column 2
  expect(titles.map(l => l.text.slice(2)).join('').replace('1. ', '')).toBe(short) // the whole short title once, in order
  expect(ls.some(l => l.text.includes(ui.GLYPHS.structure.detail)), 'no └ copy of the question').toBe(false)
  const qrows = ls.filter(l => l.kind !== 'item' && l.text.includes('這個題目非常長'))
  expect(qrows.length, 'the full question is on the card once, in its 題目 row').toBe(1)
  expect(qrows[0].text.startsWith('  ' + zh('decide.k_question'))).toBe(true)
  expect(ls.filter(l => l.text.includes('這個題目非常長')).length).toBe(2) // the heading's prefix and the 題目 row: no third copy
  for (const l of titles) for (const s of (l.segs ?? []).filter(x => x.role === 'title')) { expect(s.bold).toBe(true); expect(s.color).toBeUndefined(); expect(ui.boldUseOf(l, s)).toBe('question title') }
  expect(titles[0].segs?.find(s => s.role === 'glyph')?.color).toBe(ui.PALETTE.attention)
  expect(titles[0].segs?.find(s => s.role === 'glyph')?.bold).toBeUndefined()
  // a sent question is not bold: the bold title is the thing that still waits for you
  const sent = decideTabLines(snapOf([dec('d-long', q, { options: [OPT('甲'), OPT('乙')] })]), ctxOf(zh, 40, view({ sent: { 'd-long': 1 } })))
  expect(sent.filter(l => l.kind === 'item').every(l => (l.segs ?? []).every(s => s.bold !== true))).toBe(true)
  // control 1: the bold title is on the whitelist, and I4 stays clean on the real card
  expect(ui.BOLD_USES).toContain('question title')
  expect(violations(ls, 40, zh).filter(v => v.startsWith('I4'))).toEqual([])
  // control 2: bold on anything that is not a question title is flagged by I4 (a background value, an option key, a title segment that lost its role)
  const bend = (pick: (l: PaneLine) => boolean, edit: (s: any) => unknown): PaneLine[] =>
    decideTabLines(snapOf(THREE), ctxOf(zh, 76, view())).map(l => (pick(l) && l.segs !== undefined ? ui.carry(l, { ...l, segs: l.segs.map(s => (s.text.trim() === '' ? s : (edit(s) as never))) }) : l))
  const real = decideTabLines(snapOf(THREE), ctxOf(zh, 76, view()))
  expect(violations(real, 76, zh).filter(v => v.startsWith('I4'))).toEqual([]) // green side
  expect(violations(bend(l => l.kind === 'kv', s => ({ ...s, bold: true })), 76, zh).some(v => v.startsWith('I4'))).toBe(true)
  expect(violations(bend(l => l.kind === 'item' && l.text.startsWith('⏶'), s => (s.role === 'title' ? { ...s, role: 'prose' } : s)), 76, zh).some(v => v.startsWith('I4'))).toBe(true)
  expect(violations(bend(l => l.kind === 'detail' || l.kind === 'empty' || l.kind === 'header', s => ({ ...s, bold: true, role: 'title' })), 76, zh).some(v => v.startsWith('I4'))).toBe(true) // the role alone does not whitelist a non-item line
})

test('DECIDE choose: the picked option is `[x]` in bold default text (no background, no inverse), the others stay plain, the send row counts it and becomes pressable', () => {
  const zh = makeT('zh-TW')
  const ls = decideTabLines(snapOf(THREE), ctxOf(zh, 76, view({ picks: { 'd-4290499d': 1 } })))
  const row = ls.find(l => l.kind === 'choice' && l.text.includes('完整顯示')) as PaneLine
  expect(row.text.trimEnd()).toBe('            [x] 完整顯示')
  expect(texts(ls)).toContain('  選項      [ ] ✧ OK') // the other option stays unpicked
  const picked = (row.segs ?? []).filter(s => s.text.includes('完整顯示') || s.text === '[x] ')
  expect(picked.length).toBeGreaterThan(0)
  for (const s of picked) { expect(s.color).toBe(ui.PALETTE.action); expect(s.bold).toBe(true); expect('backgroundColor' in s || 'inverse' in s).toBe(false) } // default text, bold: the picked option is on the bold whitelist
  const desc = ls.find(l => l.text.includes('全列出來')) as PaneLine
  expect(desc.text, 'the picked option shows its description, dim, at column 12').toBe('            全列出來')
  expect(desc.segs?.every(s => s.dim === true || s.text.trim() === '')).toBe(true)
  const last = ls[ls.length - 1]
  expect(last.text.trim()).toBe('[ 送出（已答 1/3） ]  答案會貼進這個對話送出')
  expect(pressIds([last])).toEqual(['submit'])
  // a pick that is no longer one of the options (the list changed under it) counts as no pick
  const stale = decideTabLines(snapOf(THREE), ctxOf(zh, 76, view({ picks: { 'd-4290499d': 7 } })))
  expect(stale[stale.length - 1].text.trim()).toBe('[ 送出（已答 0/3） ]  答案會貼進這個對話送出')
})

test('DECIDE sent: a question already sent says so, draws its options without Buttons and without a field, and the send row stops offering it', () => {
  const zh = makeT('zh-TW')
  const v = view({ picks: { 'd-4290499d': 0 }, sent: { 'd-4290499d': 5 } })
  const ls = decideTabLines(snapOf(THREE), ctxOf(zh, 76, v))
  expect(texts(ls)[1]).toBe('○ 1. P5 殘留分頁要不要把已清掉的也列出來 · 已送出，等處理')
  expect(pressIds(ls).filter(p => p.startsWith('pick:d-4290499d'))).toEqual([])
  expect(ls.some(l => l.field?.key === 'note:d-4290499d')).toBe(false)
  expect(texts(ls).some(x => x === '  選項      [x] ✧ OK')).toBe(true) // the choice made stays visible
  expect(texts(ls).some(x => x === '            [ ] 完整顯示')).toBe(true)
  expect(pressIds(ls).some(p => p.startsWith('pick:d-c24ecfd9'))).toBe(true) // the other questions are still open
  // all sent: nothing left to send
  const all = decideTabLines(snapOf(THREE), ctxOf(zh, 76, view({ sent: { 'd-4290499d': 5, 'd-c24ecfd9': 5, 'd-0000free': 5 } })))
  expect(all[all.length - 1].text.trim()).toBe('[ 全部已送出，等處理 ]')
  expect(pressIds(all), 'a sent card offers only 改答案').toEqual(['fix:d-4290499d', 'fix:d-c24ecfd9', 'fix:d-0000free'])
})

test('DECIDE phone: with no text field a question without options says to answer in the conversation, and no field line is made at all', () => {
  for (const [loc, t] of LOCALES) {
    const ls = decideTabLines(snapOf(THREE), ctxOf(t, 60, view({ inputs: false })))
    expect(ls.some(l => l.field !== undefined), loc).toBe(false)
    expect(texts(ls).some(x => x === '  ' + t('decide.in_chat')), loc).toBe(true)
    // the option Buttons are still there: a phone can press them
    expect(pressIds(ls).some(p => p.startsWith('pick:d-4290499d')), loc).toBe(true)
  }
})

test('DECIDE none: no question is the section header and one empty line, and no badge; each question adds to the badge', () => {
  for (const [loc, t] of LOCALES) {
    const none = decideTabLines(snapOf([]), ctxOf(t, 76, view()))
    expect(none.map(l => l.kind), loc).toEqual(['header', 'empty']) // the section header stays; the empty line is the one line under it
    expect(none[0].text, loc).toContain(t('decide.title'))
    expect(none[1].text, loc).toContain(t('decide.none'))
    expect(tabNeeds(snapOf([])).decide, loc).toBeUndefined()
    expect(tabNeeds(snapOf(THREE)).decide, loc).toEqual({})
  }
  // the need reaches the strip: the tab name is warning bold, no symbol; no number
  const strip = stripOf(snapOf(THREE), { t: makeT('zh-TW'), cols: 76 }, 'now', true)
  const dtab = strip.tabs.find(x => x.id === 'decide')!
  expect(dtab.label.color).toBe('warning')
  expect(dtab.label.bold).toBe(true)
  expect(strip.rule.map(s => s.text).join('')).not.toMatch(/[⏶◉⚑]/)
  expect(strip.tabs.map(x => x.id)).toEqual(['now', 'decide', 'dispatch', 'review', 'spend', 'hygiene', 'fleet', 'legend'])
})

test('DECIDE every invariant: I1-I8 and I10 hold on the tab in both locales, with and without text fields, picked and sent, at 40-160 columns', () => {
  const states: DecideView[] = [view(), view({ inputs: false }), view({ picks: { 'd-4290499d': 0, 'd-c24ecfd9': 1 }, notes: { 'd-0000free': '叫 main' } }), view({ notes: { 'd-4290499d': '自己的答案' } }), view({ sent: { 'd-4290499d': 1 } })]
  const found = new Set<string>()
  for (const [, t] of LOCALES) for (const cols of [40, 60, 76, 120, 160]) for (const v of states) for (const pending of [THREE, []]) {
    const ls = decideTabLines(snapOf(pending), ctxOf(t, cols, v))
    for (const x of violations(ls, cols, t)) found.add(x.replace(/ line \d+/, ''))
    for (const l of ls) expect(ui.displayWidth(l.text), 'width ' + cols + ': ' + l.text).toBeLessThanOrEqual(cols - 1)
  }
  expect([...found]).toEqual([])
  // control: the checker does flag a background planted on an option segment
  const bent = decideTabLines(snapOf(THREE), ctxOf(makeT('en'), 76, view())).map(l => (l.kind === 'choice' && l.segs !== undefined ? ui.carry(l, { ...l, segs: l.segs.map(s => ({ ...s, backgroundColor: 'red' }) as never) }) : l))
  expect(violations(bent, 76, makeT('en')).some(v => v.startsWith('I6'))).toBe(true)
})

test('DECIDE bold whitelist (I4): only the picked option and the send button may be bold; an unpicked option, the star or a plain segment on a choice line is flagged (negative control)', () => {
  const t = makeT('en')
  const ls = decideTabLines(snapOf(THREE), ctxOf(t, 76, view({ picks: { 'd-4290499d': 1 } })))
  expect(violations(ls, 76, t).filter(v => v.startsWith('I4'))).toEqual([]) // control: the real card (picked option bold, send button bold) is clean
  expect(ls.some(l => l.kind === 'choice' && (l.segs ?? []).some(s => s.bold === true && s.role === 'pick'))).toBe(true)
  expect(ls.some(l => l.kind === 'choice' && (l.segs ?? []).some(s => s.bold === true && s.role === 'send'))).toBe(true)
  // plant: bold on every NON-picked, non-send segment of the option rows (an unpicked option label, the star, the spacing)
  const bent = ls.map(l => (l.kind === 'choice' && l.segs !== undefined ? ui.carry(l, { ...l, segs: l.segs.map(s => (s.role === 'pick' || s.role === 'send' || s.text.trim() === '' ? s : { ...s, bold: true })) }) : l))
  expect(violations(bent, 76, t).some(v => v.startsWith('I4'))).toBe(true)
  // the same bold on a send-role seg that has no press id (a button that cannot be pressed) is flagged too
  const dead = ls.map(l => (l.kind === 'choice' && l.segs !== undefined ? ui.carry(l, { ...l, segs: l.segs.map(s => (s.role === 'send' ? { ...s, press: undefined } : s)) }) : l))
  expect(violations(dead, 76, t).some(v => v.startsWith('I4'))).toBe(true)
  // BOLD_USES is the list I4 reads
  expect(ui.BOLD_USES).toContain('picked option')
})

test('DECIDE owner: the cards are the 待決 tab\'s own fact, and 現況 shows only the one summary row', () => {
  const zh = makeT('zh-TW')
  const cards = decideTabLines(snapOf(THREE), ctxOf(zh, 76, view()))
  for (const l of cards) expect(l.fact === 'pane.chrome' || ui.FACT_OWNER[l.fact] === 'decide', l.text).toBe(true)
  const now = nowLines(snapOf(THREE), ctxOf(zh, 76))
  const rows = now.filter(l => l.fact === 'decide.cards')
  expect(rows.length).toBe(1)
  expect(rows[0].text).toMatch(/^⏶ 待決議事項 3 件 +待決 ›$/)
  expect(rows[0].goto).toBe('decide')
  expect(now.length, '現況 with three questions is no longer than with one').toBe(nowLines(snapOf([THREE[0]]), ctxOf(zh, 76)).length)
})

test('DECIDE recommendation: matched to an option by label (equal, or one starts with the other); an unmatched one is written as it is on the 建議 row', () => {
  expect(recommendedIndex(dec('a', 'q', { options: [OPT('OK'), OPT('No')], recommendation: 'ok' }))).toBe(0)
  expect(recommendedIndex(dec('a', 'q', { options: [OPT('OK'), OPT('No')], recommendation: 'No — it is cheaper' }))).toBe(1)
  expect(recommendedIndex(dec('a', 'q', { options: [OPT('OK'), OPT('No')], recommendation: 'something else' }))).toBe(null)
  expect(recommendedIndex(dec('a', 'q', { options: [OPT('OK')], recommendation: null }))).toBe(null)
  const zh = makeT('zh-TW')
  const ls = decideTabLines(snapOf([dec('d-1', 'q?', { options: [OPT('甲'), OPT('乙')], recommendation: '先做丙' })]), ctxOf(zh, 76, view()))
  expect(ls.some(l => l.text.includes('✧'))).toBe(false)
  expect(texts(ls).some(x => x === '  建議      先做丙')).toBe(true)
})

test('DECIDE send note: the button says where the answers go, in both locales; on a narrow pane the note takes the line below; a folded section is only its header (negative controls)', () => {
  for (const [loc, t] of LOCALES) {
    const wide = decideTabLines(snapOf(THREE), ctxOf(t, 76, view()))
    const row = wide[wide.length - 1]
    expect(row.text.trim(), loc).toBe('[ ' + t('decide.submit', { n: 0, total: 3 }) + ' ]  ' + t('decide.submit_note'))
    expect(row.segs?.some(s => s.dim === true && s.text === t('decide.submit_note')), loc).toBe(true)
    const narrow = decideTabLines(snapOf(THREE), ctxOf(t, 36, view()))
    const btn = narrow.findIndex(l => l.kind === 'choice' && l.text.includes('[ ' + t('decide.submit', { n: 0, total: 3 }) + ' ]'))
    expect(btn, loc).toBeGreaterThan(0)
    expect(narrow[btn].text.trim(), loc).toBe('[ ' + t('decide.submit', { n: 0, total: 3 }) + ' ]') // the note did not fit beside it
    expect(narrow.slice(btn + 1).map(l => l.text.trim()).join(' '), loc).toBe(t('decide.submit_note')) // it is wrapped below, at column 2
    for (const l of narrow) expect(ui.displayWidth(l.text), l.text).toBeLessThanOrEqual(35)
    // the pressable form keeps its press id and its note
    const pick = decideTabLines(snapOf(THREE), ctxOf(t, 76, view({ picks: { 'd-4290499d': 0 } })))
    expect(pressIds([pick[pick.length - 1]]), loc).toEqual(['submit'])
    // folded: the header alone, no cards, no send row
    const folded = decideTabLines(snapOf(THREE), { ...ctxOf(t, 76, view()), folded: new Set(['sec:decide.cards']) })
    expect(folded.length, loc).toBe(1)
    expect(folded[0].toggle, loc).toBe('sec:decide.cards')
    expect(folded[0].text, loc).toMatch(/^▸ /)
    expect(decideTabLines(snapOf(THREE), ctxOf(t, 76, view()))[0].text, loc).toMatch(/^▾ /)
    // the count on the header is the number of questions, as a plain count (no formatter-less number)
    expect(decideTabLines(snapOf([THREE[0], THREE[1]]), ctxOf(t, 76, view()))[0].text, loc).toMatch(/ 2 ─+$/)
  }
  // control: the send note is not part of the press target: the Button text is only `[ ... ]`
  const row = decideTabLines(snapOf(THREE), ctxOf(makeT('zh-TW'), 76, view({ picks: { 'd-4290499d': 0 } }))).slice(-1)[0]
  expect(row.segs?.filter(s => s.press !== undefined).map(s => s.text)).toEqual(['[ 送出（已答 1/3） ]'])
})

test('DECIDE wrap: a closing mark never starts a continuation line (negative control: the checker flags a planted one)', () => {
  const zh = makeT('zh-TW')
  const bgText = 'P5 已審查通過並合併（bcaef0cc）。審查員指出計畫裡「殘留分頁截圖」只有資料產生端的證據，沒有你機器上的畫面，所以這一項改回待確認。'
  const startsClosed = (ls: PaneLine[]): string[] => texts(ls).filter(x => /^\s+[）」』、。，；：！？]/.test(x))
  for (const cols of [60, 66, 70, 76, 80]) {
    const ls = decideTabLines(snapOf([dec('d-1', 'q?', { background: bgText, options: [OPT('甲'), OPT('乙')] })]), ctxOf(zh, cols, view()))
    expect(startsClosed(ls), 'cols ' + cols).toEqual([])
    expect(texts(ls).filter(x => x.startsWith('  背景') || x.startsWith('            ')).filter(x => !/^\s+\[[ x]\] /.test(x)).map(x => x.trim()).join('').replace(/^背景\s+/, '')).toBe(bgText) // nothing lost to the wrap
  }
  expect(startsClosed([{ ...decideTabLines(snapOf(THREE), ctxOf(zh, 76, view()))[0], text: '            」只有' }])).toEqual(['            」只有'])
})

test('DECIDE wrap: a run of closing marks, a space before a mark and an astral character never put a closing mark at the head of a line, and nothing is lost', () => {
  const zh = makeT('zh-TW')
  const cases = [
    '他說「這一項改回待確認。」然後又說「這是第二句話，後面還有括號（註一）。」最後一句「結束了！」）」',
    '𠀋𠀋𠀋 名字裡有擴充字元「𠀋」。後面接一串「引號裡的句子。」再一串（括號裡的句子。）以及更多文字直到換行為止。',
    'the reviewer said (see the plan ) and then ( more text here ) , then a list ; of items : done !',
  ]
  const closing = /^\s+[）」』、。，；：！？)\]}】》〉,.;:!?]/
  for (const bg of cases) for (let cols = 40; cols <= 80; cols++) {
    const ls = decideTabLines(snapOf([dec('d-1', 'q?', { background: bg, options: [OPT('甲'), OPT('乙')] })]), ctxOf(zh, cols, view()))
    const rows = texts(ls).filter(x => x.startsWith('  背景') || x.startsWith('            ')).filter(x => !/^\s+\[[ x]\] /.test(x))
    expect(rows.filter(x => closing.test(x.replace(/^  背景/, '    '))), 'cols ' + cols + ': ' + bg.slice(0, 12)).toEqual([])
    expect(rows.some(x => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(x)), 'cols ' + cols + ': a lone surrogate').toBe(false)
    expect(rows.map(x => x.trim()).join('').replace(/^背景\s+/, '').replace(/ /g, ''), 'cols ' + cols + ': nothing lost').toBe(bg.replace(/ /g, ''))
  }
})

// ---- the reply text: a wire format the model reads back; the id is what ties an answer to its question ----
test('DECIDE reply: the head line, then `<id>｜<first 30 characters> → <answer>` per answered question, `｜補充：` for a note; only answered, unsent questions with an id', () => {
  const st = { picks: { 'd-4290499d': 0, 'd-c24ecfd9': 1 }, notes: { 'd-c24ecfd9': '  要，\n但只寫一句 ', 'd-0000free': '叫 main' }, sent: {} }
  const r = decideReply(THREE, st)
  expect(r).not.toBeNull()
  expect(r?.text).toBe([
    '[待決回覆]',
    'd-4290499d｜P5 殘留分頁要不要把已清掉的也列出來 → OK',
    'd-c24ecfd9｜U6 要不要把建議也寫進回覆 → 不要｜補充：要， 但只寫一句',
    'd-0000free｜這個分支要叫什麼名字？ → 叫 main',
  ].join('\n'))
  expect(r?.ids).toEqual(['d-4290499d', 'd-c24ecfd9', 'd-0000free'])
  expect(DECIDE_REPLY_HEAD).toBe('[待決回覆]')
  // the question is cut at 30 characters with an ellipsis
  const long = dec('d-long', '一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十多出來的字', { options: [OPT('甲'), OPT('乙')] })
  expect(decideLine(long, { ...NO_DECIDE, picks: { 'd-long': 1 } })).toBe('d-long｜一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十… → 乙')
  // nothing chosen sends nothing; a sent question and a question with no id send nothing. A note with no pick is an answer.
  expect(decideReply(THREE, NO_DECIDE)).toBeNull()
  expect(decideReply([THREE[0]], { ...NO_DECIDE, notes: { 'd-4290499d': '只有補充' } })?.text).toBe('[待決回覆]\nd-4290499d｜P5 殘留分頁要不要把已清掉的也列出來 → 都不選｜補充：只有補充')
  expect(decideReply([THREE[0]], { picks: { 'd-4290499d': 0 }, notes: {}, sent: { 'd-4290499d': 9 } })).toBeNull()
  expect(decideReply([dec(null, '沒有 id', { options: [OPT('甲'), OPT('乙')] })], { ...NO_DECIDE, picks: { null: 0 } })).toBeNull()
  // one answered question among three: only that one is in the text
  expect(decideReply(THREE, { ...NO_DECIDE, picks: { 'd-c24ecfd9': 0 } })?.text).toBe('[待決回覆]\nd-c24ecfd9｜U6 要不要把建議也寫進回覆 → 要')
})

// # RED at 7ebd408a3:
// decideLine returned null for an option card with no pick and note 自己的答案; note_ph was still 選填，可留空; mounted send had no submit Button
test('DECIDE reply: an option card with no pick and a non-empty note is answered as 都不選｜補充：<note>, and the send row counts it', () => {
  const d = THREE[0]
  const st = { ...NO_DECIDE, notes: { 'd-4290499d': '  自己的答案 ' } }
  expect(decideLine(d, st)).toBe('d-4290499d｜P5 殘留分頁要不要把已清掉的也列出來 → 都不選｜補充：自己的答案')
  expect(decideReply([d], st)?.text).toBe('[待決回覆]\nd-4290499d｜P5 殘留分頁要不要把已清掉的也列出來 → 都不選｜補充：自己的答案')
  for (const [loc, t] of LOCALES) {
    const ls = decideTabLines(snapOf([d]), ctxOf(t, 76, view({ notes: { 'd-4290499d': '自己的答案' } })))
    const last = ls[ls.length - 1]
    const label = t('decide.submit', { n: 1, total: 1 })
    expect(label, loc).toBe(loc === 'zh-TW' ? '送出（已答 1/1）' : 'Send (1/1 answered)')
    expect(last.text, loc).toContain(label)
    expect(pressIds([last]), loc).toEqual(['submit'])
  }
  const blank = { ...NO_DECIDE, notes: { 'd-4290499d': ' \n\t ' } }
  expect(decideLine(d, blank)).toBeNull()
  const none = decideTabLines(snapOf([d]), ctxOf(makeT('zh-TW'), 76, view({ notes: { 'd-4290499d': '   ' } })))
  expect(none[none.length - 1].text).toContain(makeT('zh-TW')('decide.submit', { n: 0, total: 1 }))
  expect(pressIds([none[none.length - 1]])).toEqual([])
  expect(decideLine(THREE[1], { ...NO_DECIDE, picks: { 'd-c24ecfd9': 1 }, notes: { 'd-c24ecfd9': '  要，\n但只寫一句 ' } })).toBe('d-c24ecfd9｜U6 要不要把建議也寫進回覆 → 不要｜補充：要， 但只寫一句')
  expect(decideLine(THREE[2], { ...NO_DECIDE, notes: { 'd-0000free': '叫 main' } })).toBe('d-0000free｜這個分支要叫什麼名字？ → 叫 main')
})

test('DECIDE copy: the note placeholder and the submit label say a written answer counts, in both locales', () => {
  expect(makeT('zh-TW')('decide.note_ph')).toBe('選填；都不要就直接寫你的答案')
  expect(makeT('en')('decide.note_ph')).toBe('optional; or write your own answer instead of picking')
  expect(makeT('zh-TW')('decide.submit', { n: 1, total: 2 })).toBe('送出（已答 1/2）')
  expect(makeT('en')('decide.submit', { n: 1, total: 2 })).toBe('Send (1/2 answered)')
  expect(makeT('zh-TW')('decide.reply_ph')).toBe('請輸入你的回答')
  expect(makeT('en')('decide.reply_ph')).toBe('type your answer')
})

// ---- review round 1 ----
test('DECIDE rows: 背景 → 卡住 → 選項 → 建議 → 補充, a row with nothing to say is not drawn, the source is never drawn, 建議 is `<option>：<reason>` with no star (negative controls)', () => {
  const zh = makeT('zh-TW')
  const full = (over: Partial<LiveDecision>) => decideTabLines(snapOf([dec('d-1', 'q?', { options: [OPT('甲'), OPT('乙')], ...over })]), ctxOf(zh, 76, view()))
  const one = (over: Partial<LiveDecision>) => texts(full(over))
  const all = one({ background: '為什麼問', recommendation: '甲', why: '少一屏', blocks: '下一個派工', source: 'lane-x', not_authorized: '深度零不能決定' })
  const keys = ['  背景      為什麼問', '  卡住      下一個派工', '  選項      [ ] ✧ 甲', '            [ ] 乙', '  建議      甲', '            少一屏', '  補充']
  expect(keys.map(k => all.indexOf(k)), 'every row is there').not.toContain(-1)
  expect(keys.map(k => all.indexOf(k)), 'in this order').toEqual(keys.map(k => all.indexOf(k)).slice().sort((a, b) => a - b))
  expect(all.join('\n'), 'the source is data for the assistant, not the owner').not.toMatch(/lane-x|來源/)
  expect(all.join('\n'), 'not_authorized is deliberately not drawn: being on this tab already says the owner decides').not.toContain('深度零不能決定')
  // nothing to say: only the title, the options and the note
  const none = one({})
  expect(none.some(x => /^ {2}(背景|卡住|建議) /.test(x))).toBe(false)
  expect(none.join('\n')).not.toMatch(/(背景|卡住|建議)\s*$/m)
  // only some: the others are not drawn
  const blocksOnly = one({ blocks: '下一個派工' })
  expect(blocksOnly).toContain('  卡住      下一個派工')
  expect(blocksOnly.some(x => x.startsWith('  背景') || x.startsWith('  建議'))).toBe(false)
  expect(one({ source: 'lane-x' }).join('\n')).not.toMatch(/lane-x|來源/)
  // a reason without a recommendation has nothing to hang under: not drawn
  expect(one({ why: '少一屏' }).some(x => x.includes('少一屏'))).toBe(false)
  // a recommendation without a reason: the recommended option's label alone
  expect(one({ recommendation: '甲' })).toContain('  建議      甲')
  expect(one({ recommendation: '乙' })).toContain('  建議      乙')
  // the star is on the option only; 建議 carries none
  const ls = full({ recommendation: '甲', why: '少一屏' })
  const starred = (l: PaneLine[]): PaneLine[] => l.filter(x => x.kind !== 'choice' && x.text.includes(ui.GLYPHS.structure.recommend))
  expect(starred(ls)).toEqual([])
  expect(ls.filter(x => x.kind === 'choice' && x.text.includes('✧')).length).toBe(1)
  // the value of 建議 is default text, the 背景 value is dim, the key is dim
  const adv = ls.find(x => x.text.startsWith('  建議')) as PaneLine
  expect(adv.kind).toBe('kv')
  expect(adv.segs?.find(s => s.role === 'key')?.dim).toBe(true)
  expect(adv.segs?.find(s => s.role === 'prose')?.dim).toBeUndefined()
  const bgl = full({ background: '為什麼問' }).find(x => x.text.startsWith('  背景')) as PaneLine
  expect(bgl.segs?.find(s => s.role === 'prose')?.dim).toBe(true)
  // control: the star checker does flag a star planted on the 建議 row, and the source check a planted source
  const bent = ls.map(x => (x.text.startsWith('  建議') ? ui.carry(x, { ...x, text: x.text + ' ✧', segs: [...(x.segs ?? []), { text: ' ✧' }] }) : x))
  expect(starred(bent).length).toBeGreaterThan(0)
  expect(texts(bent).join('\n') + '來源：lane-x').toMatch(/lane-x|來源/)
})

test('DECIDE send row: the total counts only the questions still open from the pane (an id, not sent, not a dialog)', () => {
  const zh = makeT('zh-TW')
  const list = [THREE[0], THREE[1], THREE[2], dec(null, '沒有 id', { options: [OPT('甲'), OPT('乙')] }), dec('d-dlg', '對話框題', { options: [OPT('甲'), OPT('乙')], origin: 'ask_user_question' })]
  const ls = decideTabLines(snapOf(list), ctxOf(zh, 76, view({ picks: { 'd-4290499d': 0 }, sent: { 'd-0000free': 3 } })))
  expect(ls[ls.length - 1].text.trim()).toBe('[ 送出（已答 1/2） ]  答案會貼進這個對話送出')
})

test('DECIDE dialog: a question the asking session\'s dialog answers has no option Buttons, no field, says so, and is not counted or sent', () => {
  for (const [loc, t] of LOCALES) {
    const d = dec('d-dlg', '要不要繼續？', { options: [OPT('是'), OPT('否')], origin: 'ask_user_question' })
    const ls = decideTabLines(snapOf([d]), ctxOf(t, 76, view()))
    expect(pressIds(ls), loc).toEqual([])
    expect(ls.some(l => l.field !== undefined), loc).toBe(false)
    expect(texts(ls).some(x => x === '  ' + t('decide.in_dialog')), loc).toBe(true)
    expect(ls.some(l => l.text.includes('[ ]')), loc + ': the options are still shown, as plain text').toBe(true)
  }
  expect(texts(decideTabLines(snapOf([dec('d-dlg', 'q', { origin: 'ask_user_question' })]), ctxOf(makeT('zh-TW'), 76, view())))).toContain('  請在對話框回答。')
  expect(decideReply([dec('d-dlg', 'q', { options: [OPT('是'), OPT('否')], origin: 'ask_user_question' })], { ...NO_DECIDE, picks: { 'd-dlg': 0 } })).toBeNull()
  // the other cards still send
  expect(decideReply([dec('d-dlg', 'q', { options: [OPT('是'), OPT('否')], origin: 'ask_user_question' }), THREE[1]], { ...NO_DECIDE, picks: { 'd-dlg': 0, 'd-c24ecfd9': 0 } })?.ids).toEqual(['d-c24ecfd9'])
})

test('DECIDE reply: one question is one line whatever the labels and typed text hold (line breaks become blanks, a typed `｜` is not a separator)', () => {
  const d = dec('d-x', '第一行\n第二行\r\n第三行？', { options: [OPT('甲\n乙'), OPT('丙')] })
  const r = decideReply([d, THREE[2]], { picks: { 'd-x': 0 }, notes: { 'd-x': '先做\n\n再做｜然後', 'd-0000free': '一行\n又一行｜x' }, sent: {} })
  expect(r?.text).toBe('[待決回覆]\nd-x｜第一行 第二行 第三行？ → 甲 乙｜補充：先做 再做|然後\nd-0000free｜這個分支要叫什麼名字？ → 一行 又一行|x')
  expect(r?.text.split('\n').length, 'the head and one line per question').toBe(3)
})

// ---- pressable file paths (the viewer mod): a path written in a card's text opens the viewer window ----
const LINKED = [dec('d-link0001', '看哪一份設計？', { background: '見 docs/plans/2026-10-13-live-pane-design-system.md §12 與 mods/live/ui.ts:120，也可看 README.md。網址 https://example.com/a/b.html 不算，版本 v2.36.1 和 3/4 也不算。', options: [OPT('A'), OPT('B')] })]
const linkSegsOf = (ls: PaneLine[]) => ls.flatMap(l => (l.segs ?? []).filter(s => s.press !== undefined && s.press.startsWith(ui.SHOW_PRESS)))

test('DECIDE paths: a file path in a card\'s text is a pressable run in the action colour; a :line suffix opens at that line; URLs, versions and plain fractions are not links', () => {
  for (const [, t] of LOCALES) {
    const ls = decideTabLines(snapOf(LINKED), ctxOf(t, 120, view()))
    const links = linkSegsOf(ls)
    expect(links.map(s => s.text)).toEqual(['docs/plans/2026-10-13-live-pane-design-system.md', 'mods/live/ui.ts:120', 'README.md'])
    expect(links.map(s => s.press)).toEqual(['show:docs/plans/2026-10-13-live-pane-design-system.md', 'show:mods/live/ui.ts:120', 'show:README.md'])
    for (const s of links) expect(s.color, 'one colour, one meaning: a pressable run is the action role').toBe(ui.PALETTE.action)
    // the text of the line is unchanged by the links (they only split it into runs)
    const bg = ls.find(l => l.kind === 'kv' && l.text.includes('見 docs/plans'))
    expect(bg?.text).toContain('見 docs/plans/2026-10-13-live-pane-design-system.md §12 與 mods/live/ui.ts:120，也可看 README.md。')
    expect(violations(ls, 120, t)).toEqual([])
  }
})

test('DECIDE paths: showTarget reads the press id back; a malformed id is nothing (negative controls)', () => {
  expect(ui.showTarget('show:mods/live/ui.ts:120')).toEqual({ path: 'mods/live/ui.ts', line: 120 })
  expect(ui.showTarget('show:/tmp/x/out.log:end')).toEqual({ path: '/tmp/x/out.log', line: 'end' })
  expect(ui.showTarget('show:README.md')).toEqual({ path: 'README.md', line: null })
  expect(ui.showTarget('show:')).toBeNull()
  expect(ui.showTarget('pick:d-1:0')).toBeNull()
  expect(ui.showPress('a/b.md', 'end')).toBe('show:a/b.md:end')
  // linkSegs: no path -> exactly one segment with the base options
  expect(ui.linkSegs('只有文字 and words', { role: 'prose', dim: true })).toEqual([{ text: '只有文字 and words', role: 'prose', dim: true }])
  for (const not of ['https://example.com/a/b.html', 'v2.36.1', '3/4', 'a/b', 'e.g.']) expect(ui.linkSegs('see ' + not + ' now', { role: 'prose' }).length, not).toBe(1)
})

test('DECIDE paths: a sent card links its paths too (reading the background does not need the card to be open)', () => {
  const ls = decideTabLines(snapOf(LINKED), ctxOf(makeT('en'), 120, view({ sent: { 'd-link0001': 1 } })))
  expect(linkSegsOf(ls).length).toBe(3)
})

// ---- BL-0369: a long card reads as lines (the owner picked layout A from screenshots) ----
const HOSTA = dec('d-hosta', 'hostA 要 codeforge 修 bootstrap/install 的三點再發 v0.0.7，要做嗎？', {
  background: 'hostA 的 ~/.claude/settings.json 是 symlink 到 dotfiles（進版控、全機共用）。三點：(1) hook 指令現在寫絕對路徑＋版號 /home/<user>/.local/share/codeforge/hooks/0.0.6/…，要改成 $HOME 開頭、不帶版號；(2) cleanupPeriodDays 3650 會隨 dotfiles 擴散到每台，要改 opt-in 或在 dry-run 標明；(3) 選做：settings.json 是 symlink 或在 git 裡時先警告。牽涉：B31 決定 hooks 之後改由 autopilot 的 opt-in 清單註冊，你也說過 hook 機制要和 fleet/autopilot 一起重新設計。',
  options: [OPT('A 三點都做，發 v0.0.7'), OPT('B 只做 2、3，發 v0.0.7'), OPT('C 先不做')],
  recommendation: 'A', why: '路徑帶版號＋絕對 home 是真的 bug：共用 settings.json 時每升一版、每換一台都要重寫；B31 之後 autopilot 註冊 hooks 也需要穩定、不帶版號的腳本路徑，這次改的不會白做',
})
const hostaRows = (cols = 88): PaneLine[] => decideTabLines(snapOf([HOSTA]), ctxOf(makeT('zh-TW'), cols, view()))

test('DECIDE card layout: (1)(2)(3) each start a row, every option has its own row, 建議 is the option name then the reason on a row below', () => {
  const ls = hostaRows()
  const t = texts(ls)
  const at = (needle: string): number => t.findIndex(x => x.includes(needle))
  const [r1, r2, r3] = ['(1) hook', '(2) cleanupPeriodDays', '(3) 選做'].map(at)
  expect([r1, r2, r3].every(x => x > 0), 'each item is found').toBe(true)
  expect(new Set([r1, r2, r3]).size, 'three different rows').toBe(3)
  for (const r of [r1, r2, r3]) expect(t[r].replace(/^ +/, '').startsWith('('), 'the item opens its row').toBe(true)
  expect(t[at('  背景      ')]).not.toContain('(1)')
  const opt = [at('[ ] ✧ A'), at('[ ] B'), at('[ ] C')]
  expect(opt.every(x => x > 0) && opt[1] === opt[0] + 1 && opt[2] === opt[1] + 1, 'one option per row, in order').toBe(true)
  expect(t[opt[0]]).toBe('  選項      [ ] ✧ A 三點都做，發 v0.0.7')
  const adv = t.findIndex(x => x.startsWith('  建議      '))
  expect(t[adv]).toBe('  建議      A 三點都做，發 v0.0.7')
  expect(t[adv + 1].startsWith('            路徑帶版號'), 'the reason starts on the next row, hung at column 12').toBe(true)
  expect(pressIds(ls.filter(l => l.kind === 'choice' && l.text.includes('[ ]')))).toEqual(['pick:d-hosta:0', 'pick:d-hosta:1', 'pick:d-hosta:2'])
})

const lead = (x: string): number => ui.displayWidth(x) - ui.displayWidth(x.replace(/^ +/, '')) // display cells of the leading spaces

test('DECIDE card layout: a continuation row starts at the display column where its field\'s first row content starts; an item\'s continuation sits under the item text (wide characters counted)', () => {
  for (const cols of [88, 76, 60]) {
    const t = texts(hostaRows(cols))
    for (const x of t) expect(ui.displayWidth(x), 'a row never overruns the pane').toBeLessThanOrEqual(cols - 1)
    // each field: the first row's value starts at column 12 (the 2-cell indent plus the 10-cell key slot, wide key counted), and every row hung under it starts there too
    for (const key of ['  背景      ', '  選項      ', '  建議      ']) {
      const k = t.findIndex(x => x.startsWith(key))
      expect(ui.displayWidth(key), key).toBe(12)
      let n = 0
      for (let i = k + 1; i < t.length && t[i].startsWith(' '.repeat(12)); i += 1, n += 1) expect(lead(t[i]) === 12 || lead(t[i]) === 16, key + ' row ' + i + ' [' + t[i] + ']').toBe(true)
      expect(n, key + ' has hung rows').toBeGreaterThan(0)
    }
    for (const key of ['  選項      ', '  建議      ']) {
      const k = t.findIndex(x => x.startsWith(key))
      for (let i = k + 1; i < t.length && t[i].startsWith(' '.repeat(12)); i += 1) expect(lead(t[i]), key + ' row ' + i).toBe(12)
    }
    // an item: `(1) text` opens at column 12; the next row of the same item starts at 12 + the width of `(1) ` = 16, under `hook`, not under `(1)`
    const item = t.findIndex(x => x.startsWith('            (1) hook'))
    expect(item).toBeGreaterThan(0)
    expect(ui.displayWidth(t[item].slice(0, t[item].indexOf('hook')))).toBe(16)
    const next = t[item + 1]
    if (!/^ {12}\(\d\)/.test(next)) expect(lead(next), 'continuation of item 1').toBe(16)
  }
})

test('DECIDE card layout: a short background with no newline and no list is drawn exactly as the plain key/value row', () => {
  const zh = makeT('zh-TW')
  for (const bgText of ['為什麼問', '殘留分頁現在只列要人處理的；已清掉的在自動清理那段只有數字。版本 v1.2.3 與 2.5 倍都不是清單。', 'a b c ' + 'x'.repeat(120)]) {
    const got = decideTabLines(snapOf([dec('d-s', 'q?', { background: bgText })]), ctxOf(zh, 76, view())).filter(l => l.kind === 'kv')
    const want = ui.cardRow({ t: zh as never, cols: 76 }, '背景', bgText, { fact: 'decide.cards', subtle: true })
    expect(got.map(l => l.text)).toEqual(want.map(l => l.text))
    expect(JSON.stringify(got)).toBe(JSON.stringify(want))
  }
})

test('DECIDE card layout (review): `1、` items split without a following space; `1.`/`1)` still need one; narrow panes never overrun', () => {
  const p = ui.cardParas('背景：1、甲；2、乙')
  expect(p.map(x => x.text)).toEqual(['背景：', '1、甲；', '2、乙'])
  const w = ui.displayWidth('1、')
  expect([p[1].hang, p[2].hang], 'the hang is the width of the marker as drawn').toEqual([w, w])
  for (const keep of ['v1.2.3', '版本 2.5 已出', '見第1.點', '甲 - 乙 * 丙']) expect(ui.cardParas(keep), keep).toEqual([{ text: keep, hang: 0 }])
  expect(ui.cardParas('- 甲\n- 乙').map(x => x.hang), 'a leading dash is an item').toEqual([2, 2])
  for (const cols of [16, 17, 18, 20, 24]) {
    const ls = decideTabLines(snapOf([dec('d-n', 'q?', { background: '背景：1、' + '甲'.repeat(12) + '；2、乙乙乙乙乙乙', options: [OPT('甲'), OPT('乙')] })]), ctxOf(makeT('zh-TW'), cols, view()))
    for (const x of texts(ls).filter(x => x.startsWith('  背景') || x.startsWith('            ')).filter(x => !/^\s+\[[ x]\] /.test(x))) expect(ui.displayWidth(x), 'cols ' + cols + ' [' + x + ']').toBeLessThanOrEqual(cols - 1)
  }
})

// ---- cardwrap: a card is read whole in a narrow terminal (no horizontal scroll): nothing is cut, every row fits, the layout is a pure function of the width ----
const BG300 = Array.from({ length: 30 }, (_, i) => '第' + (i + 1) + '段說明文字寫得很長很長，').join('').slice(0, 300) // 300 Chinese characters, no spaces
const LONG_LABEL = '採用方案甲並且在合併之前先把所有相關的測試都重新跑過一遍再決定要不要發版'
const LONG_DESC = '這個選項的說明也很長，它會把背景裡提到的每一件事情都再講一次，直到整行寫滿為止，然後還要繼續換行才寫得完。'
const wide = (): LiveDecision => dec('d-wide', 'q?', { background: BG300, options: [OPT(LONG_LABEL, LONG_DESC), OPT('乙', '')] })
// the value of a card row with the key slot (12 cells) taken off
const val12 = (x: string): string => (/^ {2}\S/.test(x) ? x.replace(/^ {2}\S+ +/, '') : x.slice(12))
const rowsOf = (cols: number): PaneLine[] => decideTabLines(snapOf([wide()]), ctxOf(makeT('zh-TW'), cols, view()))
function cardText(ls: PaneLine[]): { bg: string; label: string; desc: string } {
  const t = texts(ls)
  const bgAt = t.findIndex(x => x.startsWith('  背景'))
  const optAt = t.findIndex(x => x.startsWith('  選項'))
  const bg = t.slice(bgAt, optAt).filter((_, i) => ls[bgAt + i].field === undefined).map(val12).join('')
  let label = ''
  let desc = ''
  for (let i = optAt; i < ls.length && ls[i].kind !== 'blank' && !ls[i].bar; i++) {
    if (ls[i].kind === 'choice' && !t[i].includes('乙') && !t[i].includes('field')) label += val12(t[i]).replace(/^\[ \] /, '').replace(/^ {4}/, '')
    else if (ls[i].kind === 'kv') desc += val12(t[i])
  }
  return { bg, label, desc }
}
for (const cols of [40, 80] as const) {
  test('cardwrap: at ' + cols + ' columns a 300-character background, a long option label and its long description come back whole, no ellipsis, every row <= cols - 1 cells', () => {
    const ls = rowsOf(cols)
    const got = cardText(ls)
    expect(got.bg).toBe(BG300)
    expect(got.label).toBe(LONG_LABEL)
    expect(got.desc).toBe(LONG_DESC)
    for (const x of texts(ls)) { expect(x.includes('…'), x).toBe(false); expect(ui.displayWidth(x), x).toBeLessThanOrEqual(cols - 1) }
    expect(violations(ls, cols, makeT('zh-TW')), 'the design invariants hold').toEqual([])
    // every row of the wrapped option is a Button of the same press; the continuation rows hang under the label text (column 16)
    const opt = ls.filter(l => l.kind === 'choice' && (l.segs ?? []).some(s => s.press === 'pick:d-wide:0'))
    expect(opt.length).toBeGreaterThan(cols === 40 ? 2 : 1)
    for (const l of opt) expect((l.segs ?? []).some(s => s.press === 'pick:d-wide:0')).toBe(true)
    if (opt.length > 1) expect(texts(opt)[1].startsWith(' '.repeat(16))).toBe(true)
  })
}
test('cardwrap: the layout is a pure function of the width (a resize re-flows): 40 -> 80 -> 40 gives the same rows as a fresh 40', () => {
  const a = texts(rowsOf(40))
  rowsOf(80)
  expect(texts(rowsOf(40))).toEqual(a)
  expect(texts(rowsOf(80)).length).toBeLessThan(a.length)
})
test('cardwrap: four options with a 120-character description each, 40 columns: every description is whole across the scrolled body', () => {
  const descs = [0, 1, 2, 3].map(k => Array.from({ length: 12 }, (_, i) => String.fromCharCode(0x4e00 + k * 100 + i * 7).repeat(10)).join('').slice(0, 120))
  const d = dec('d-four', 'q?', { options: descs.map((x, k) => OPT('選項' + (k + 1), x)) })
  const ls = decideTabLines(snapOf([d]), ctxOf(makeT('zh-TW'), 40, view())).filter(l => !l.bar)
  const room = 10
  const m = { ...newScroll(), room, max: Math.max(0, ls.length - room) }
  const seen = new Set<number>()
  for (let guard = 0; guard < 100; guard++) {
    for (let i = m.offset; i < Math.min(ls.length, m.offset + room); i++) seen.add(i)
    if (!applyScroll(m, { by: room, contentRows: ls.length })) break
  }
  const body = ls.filter((_, i) => seen.has(i)).map(l => l.text.trimEnd())
  expect(seen.size, 'the scroll reached every row').toBe(ls.length)
  for (const x of descs) expect(body.map(r => r.trim()).join('')).toContain(x)
})
test('cardwrap: the narrow band wraps the options (no ellipsis), points at the pane when the card has a background, and keeps the send row inside its row budget', () => {
  const zh = makeT('zh-TW')
  const snap = snapOf([wide()])
  const ctx = ctxOf(zh, 40, view({ inputs: false }))
  const open = decideBandPlan(snap, ctx)
  expect(open.pointer).toBe('decide.band_bg')
  expect(zh('decide.band_bg')).toBe('背景與說明見待決分頁')
  expect(open.rows.map(l => l.text).join('')).toContain('採用方案甲')
  for (const l of open.rows) { expect(l.text.includes('…')).toBe(false); expect(ui.displayWidth(l.text)).toBeLessThanOrEqual(39) }
  expect(open.bars.length).toBeGreaterThan(0)
  const need = open.rows.length + 1 + open.bars.length
  expect(decideBandPlan(snap, ctx, need).pointer).toBe('decide.band_bg') // exactly fits
  const tight = decideBandPlan(snap, ctx, need - 1) // one row short: the rows from the top stay, a pointer stands for the rest, the send row stays
  expect(tight.pointer).toBe('decide.band_more')
  expect(tight.rows.length + 1 + tight.bars.length).toBe(need - 1)
  expect(tight.bars).toEqual(open.bars)
  // a card with nothing the pane alone shows has no pointer
  expect(decideBandPlan(snapOf([dec('d-p', 'q?', { options: [OPT('甲'), OPT('乙')] })]), ctx).pointer).toBeNull()
})
test('cardwrap: wrapPlain keeps a URL and an ANSI escape whole, an escape is 0 cells wide, a URL longer than the line takes its own line', () => {
  const url = 'https://example.invalid/some/very/long/path/that/keeps/going/index.html?x=1'
  const esc = '\u001b[1;31m'
  const rst = '\u001b[0m'
  const w = (s: string, n: number): string[] => ui.wrapPlain(s, n, n)
  const line = '看這個 ' + url + ' 然後 ' + esc + '紅色的字' + rst + ' 結束'
  for (const n of [20, 30, 40, 60]) {
    const out = w(line, n)
    expect(out.join('').includes(url), 'width ' + n + ': the URL is whole on one row').toBe(true)
    expect(out.some(r => r.includes(url)), 'n ' + n).toBe(true)
    expect(out.every(r => (r.match(/\u001b/g) ?? []).length === (r.match(/\u001b\[[0-9;]*m/g) ?? []).length), 'no escape is split').toBe(true)
    expect(out.join('').replace(/ /g, '')).toBe(line.replace(/ /g, ''))
    for (const r of out) if (!r.includes(url)) expect(ui.displayWidth(r)).toBeLessThanOrEqual(n)
  }
  expect(ui.displayWidth(esc + 'ab' + rst)).toBe(2)
  expect(w(url, 20)).toEqual([url]) // longer than the line: its own line, not cut
  expect(w('前面的字 ' + url, 20)).toEqual(['前面的字', url]) // and it starts a new line instead of splitting after a `/`
  const colored = w('甲乙丙丁戊己庚辛' + esc + '紅紅紅紅紅紅' + rst + '壬癸', 12)
  expect(colored.map(r => ui.displayWidth(r)).every(n => n <= 12)).toBe(true)
  expect(colored.join('')).toBe('甲乙丙丁戊己庚辛' + esc + '紅紅紅紅紅紅' + rst + '壬癸')
})
test('cardwrap: I3 admits a wrapped option label only at its label column (16 / 18); another lead on a choice row is still flagged (negative control)', () => {
  const zh = makeT('zh-TW')
  const ls = rowsOf(40)
  const cont = ls.findIndex(l => l.kind === 'choice' && l.text.startsWith(' '.repeat(16)))
  expect(cont).toBeGreaterThan(0)
  expect(violations(ls, 40, zh).filter(v => v.startsWith('I3'))).toEqual([])
  const bent = ls.map((l, i) => (i === cont ? ui.carry(l, { ...l, text: ' ' + l.text, segs: [{ text: ' ' }, ...(l.segs ?? [])] }) : l))
  expect(violations(bent, 40, zh).some(v => v.startsWith('I3'))).toBe(true)
})
test('cardwrap: on the card, a URL longer than the pane stays whole on its own row (the second wrap pass in wrapLines does not split it either), in a background and in an option description', () => {
  const url = 'https://example.invalid/review/some/very/long/path/that/keeps/going/index.html'
  const d = dec('d-url', 'q?', { background: '詳見 ' + url + ' 然後結束。', options: [OPT('甲', '看 ' + url + ' 就知道'), OPT('乙')] })
  for (const cols of [30, 40, 60]) {
    const t = texts(decideTabLines(snapOf([d]), ctxOf(makeT('zh-TW'), cols, view())))
    expect(t.filter(x => x.includes(url)).length, 'cols ' + cols + ': the URL is on a row, whole, twice').toBe(2)
    for (const x of t) if (!x.includes(url)) expect(ui.displayWidth(x), x).toBeLessThanOrEqual(cols - 1)
  }
})

// ---- cardwrap round 2 (four-seat review, generation 1) ----
const ESC = String.fromCharCode(27)
for (const [name, loc] of [['zh-TW', makeT('zh-TW')], ['en', makeT('en')]] as const) {
  test('cardwrap r2.1: a band too short for the card ' + name + ' never says there is nothing to answer; the pointer and the send row stay', () => {
    const snap = snapOf([wide()])
    for (const cols of [40, 100]) {
      const ctx = ctxOf(loc, cols, view({ inputs: false }))
      const bars = decideBandPlan(snap, ctx).bars.length
      for (const maxRows of [bars + 1, bars, 2, 1, 0]) {
        const plan = decideBandPlan(snap, ctx, maxRows)
        expect(plan.empty, 'cols ' + cols + ' maxRows ' + maxRows + ': a card exists').toBe(false)
        expect(plan.bars.length, 'the send row stays').toBe(bars)
        if (maxRows === bars + 1) expect(plan.pointer, 'room for the pointer alone').toBe('decide.band_more')
      }
    }
    expect(decideBandPlan(snapOf([]), ctxOf(loc, 40, view({ inputs: false }))).empty, 'no card at all is the one empty case').toBe(true)
  })
}
test('cardwrap r2.2: an address after an astral character (emoji, CJK Ext-B) is marked at the right index, no throw, whole on its row', () => {
  const url = 'https://example.invalid/abcdefghijklmnopqrstuvwxyz'
  for (const lead of ['😀 ', '😀😀😀 ', '𠀋𠀋 ', '']) {
    const d = dec('d-astral', 'q?', { background: lead + url + ' 結束', options: [OPT(lead + url, lead + url)] })
    const t = texts(decideTabLines(snapOf([d]), ctxOf(makeT('zh-TW'), 40, view())))
    expect(t.filter(x => x.includes(url)).length, JSON.stringify(lead) + ': background, label and description each keep the URL whole').toBe(3)
  }
  const long = { kind: 'detail' as const, text: '  😀 ' + url, segs: [{ text: '  😀 ' }, { text: url }] } as PaneLine
  expect(wrapLines([long], 20).map(l => l.text).join('|').includes(url)).toBe(true)
  const spans = ui.urlSpans('😀 ' + url)
  expect(spans).toEqual([{ start: 2, end: 2 + url.length }])
})
test('cardwrap r2.3: wrapLines never splits or counts an ANSI escape sequence, and keeps the segment metadata', () => {
  const a = { kind: 'detail' as const, text: 'x'.repeat(15) + ESC + '[1;31m' + 'y'.repeat(20), segs: [{ text: 'x'.repeat(15) }, { text: ESC + '[1;31m' + 'y'.repeat(20), color: 'error' as const }] } as PaneLine
  const out = wrapLines([a], 20)
  expect(out.map(l => l.text).join('')).toBe(a.text)
  for (const l of out) {
    expect((l.text.match(/\u001b/g) ?? []).length, l.text).toBe((l.text.match(/\u001b\[[0-9;]*m/g) ?? []).length)
    expect(ui.displayWidth(l.text), l.text).toBeLessThanOrEqual(20)
  }
  expect(out.some(l => (l.segs ?? []).some(s => s.color === 'error')), 'the colour seg survives').toBe(true)
  const title = dec('d-esc', ESC + '[1m' + 'a'.repeat(34) + ESC + '[0m 之後的字', {})
  const t = texts(decideTabLines(snapOf([title]), ctxOf(makeT('zh-TW'), 40, view())))
  expect(t.join('')).toContain(ESC + '[1m')
  for (const r of t) expect((r.match(/\u001b/g) ?? []).length, r).toBe((r.match(/\u001b\[[0-9;]*m/g) ?? []).length)
})
test('cardwrap r2.4: a URL with hyphens, digits, ? # & = and a port is matched whole (explicit \\u escapes in the class)', () => {
  for (const u of ['http://a-b.com/very/long/path', 'https://x-y-z.example.invalid:8080/a-b/c_d?x=1&y=2#frag-ment', 'http://a-b.com/' + '-'.repeat(5)]) {
    expect(ui.urlSpans('see ' + u + ' ok'), u).toEqual([{ start: 4, end: 4 + u.length }])
    expect(ui.wrapPlain('see ' + u + ' ok', 12, 12).includes(u), u).toBe(true)
  }
  expect(ui.urlSpans('網址https://a-b.com/x。後面')).toEqual([{ start: 2, end: 2 + 'https://a-b.com/x'.length }]) // CJK mark and text end it
  expect(ui.URL_RE.source.includes('\\u3000-\\u303f')).toBe(true) // written as escapes, not as invisible literal characters
})
test('cardwrap r2.5: a URL that is the first word of a label, a background or a description stays beside its prefix, and a re-wrapped option row hangs under the label', () => {
  const url = 'https://example.invalid/abcdefghijklmnopqrstuvwxyz0123456789'
  const d = dec('d-first', 'q?', { background: url + ' 後面還有字', options: [OPT(url + ' 之後還有一些字要寫', url + ' 說明'), OPT('✧ 乙', '')], recommendation: null })
  const ls = decideTabLines(snapOf([d]), ctxOf(makeT('zh-TW'), 40, view()))
  const t = texts(ls)
  expect(t.some(x => x.startsWith('  背景      ' + url)), 'background: key and URL on one row').toBe(true)
  expect(t.some(x => x.startsWith('  選項      [ ] ' + url)), 'label: prefix and URL on one row').toBe(true)
  expect(t.some(x => x.startsWith('            ' + url)), 'description: URL at column 12').toBe(true)
  const at = t.findIndex(x => x.startsWith('  選項      [ ] ' + url))
  expect(t[at + 1].startsWith(' '.repeat(16) + '之後'), 'the continuation of the label hangs at 16, not at 2 or 12').toBe(true)
  expect(ls.filter(l => l.kind === 'choice' && (l.text.startsWith('  選項') || l.text.startsWith(' '.repeat(16)))).every(l => l.hang === 16)).toBe(true)
  expect(violations(ls, 40, makeT('zh-TW')).filter(v => v.startsWith('I3'))).toEqual([])
})
test('cardwrap r3: below 32 columns a URL that starts a label still stays beside its prefix (the declared hang, not the clamped one, says where the prefix ends); 24, 30, 32, 40 columns', () => {
  const url = 'https://example.invalid/abcdefghijklmnopqrstuvwxyz0123456789'
  for (const label of [url, url + ' 之後還有一些字要寫']) for (const cols of [24, 30, 32, 40]) {
    const d = dec('d-narrow', 'q?', { background: url, options: [OPT(label), OPT('乙')] })
    const ls = decideTabLines(snapOf([d]), ctxOf(makeT('zh-TW'), cols, view()))
    const t = texts(ls)
    const loc = 'cols ' + cols + ' label ' + label.length
    expect(t.some(x => x.startsWith('  選項      [ ] ' + url)), loc + ': prefix and URL on one row').toBe(true)
    expect(t.some(x => /^ {2}選項 +\[ \]$/.test(x)), loc + ': the prefix is never alone on a row').toBe(false)
    expect(t.some(x => x.startsWith('  背景      ' + url)), loc + ': background too').toBe(true)
    expect(violations(ls, cols, makeT('zh-TW')).filter(v => v.startsWith('I3')), loc).toEqual([])
  }
})
test('cardwrap r4: a URL that follows words on a continuation line is not mistaken for the first token after the prefix (24 and 30 columns)', () => {
  const url = 'https://example.invalid/abcdefghijklmnopqrstuvwxyz0123456789'
  for (const label of ['甲乙丙丁戊 ' + url, '甲乙丙丁戊 https://x.io']) for (const cols of [24, 30]) {
    const ls = decideTabLines(snapOf([dec('d-cont', 'q?', { options: [OPT(label), OPT('乙')] })]), ctxOf(makeT('zh-TW'), cols, view()))
    const loc = 'cols ' + cols + ' ' + label.slice(-12)
    const rows = texts(ls)
    const u = label.slice(6)
    const at = rows.findIndex(x => x.includes(u))
    expect(at, loc + ': the URL is on a row').toBeGreaterThan(0)
    expect(rows[at].trim(), loc + ': the URL has a row of its own, not glued to a short word').toBe(u)
    if (u.length < cols - 1 - 16) expect(ui.displayWidth(rows[at]), loc + ': a URL that fits a fresh continuation row does not overflow it').toBeLessThanOrEqual(cols - 1)
    expect(violations(ls, cols, makeT('zh-TW')).filter(v => v.startsWith('I3')), loc).toEqual([])
  }
})
test('cardwrap r4b: wrapLines on one long choice row (prefix 16, label with words before the URL): the URL starts its own continuation row, 24 and 30 columns', () => {
  const url = 'https://example.invalid/abcdefghijklmnopqrstuvwxyz0123456789'
  for (const tail of [url, 'https://x.io']) for (const cols of [24, 30]) {
    const text = '  選項      [ ] 甲乙丙丁戊 ' + tail
    const row = { kind: 'choice' as const, text, segs: [{ text: '  選項      [ ] ', press: 'pick:d:0' }, { text: '甲乙丙丁戊 ' + tail, press: 'pick:d:0' }], hang: 16 } as PaneLine
    const out = wrapLines([row], cols).map(l => l.text)
    const at = out.findIndex(x => x.includes(tail))
    const loc = cols + ' ' + tail.slice(-8) + ' ' + JSON.stringify(out)
    expect(at, loc).toBeGreaterThan(0)
    expect(out[at].trim(), loc + ': the URL has a row of its own').toBe(tail)
    expect(out.join('').replace(/ /g, ''), loc).toBe(text.replace(/ /g, ''))
  }
})

// bandinput: the text the band's 附註／其他回答 / 打字回答 button puts in the prompt box is the pane's own reply line up to where the owner types on
test('bandinput fill text: head line, then the line decideLine writes for the same card with a sentinel note, cut before the sentinel (option card, picked / none picked; typed card; long and ｜ questions)', () => {
  const SENT = 'ZZSENTINEL'
  const longQ = dec('d-00aa11bb', '這是一個很長很長的問題，它超過三十個字所以會被截斷，而且裡面有 ｜ 全形直線', { options: [OPT('甲'), OPT('含｜線的選項')] })
  const cases: [string, LiveDecision, DecideView][] = [
    ['picked', THREE[0], view({ picks: { 'd-4290499d': 1 } })],
    ['none picked', THREE[1], view()],
    ['typed', THREE[2], view()],
    ['long question, ｜ in the label', longQ, view({ picks: { 'd-00aa11bb': 1 } })],
  ]
  for (const [name, d, v] of cases) {
    const fill = decideFillText(d, v) as string
    const line = decideLine(d, { ...v, notes: { [d.id as string]: SENT } }) as string
    expect(fill.split('\n')[0], name + ': head').toBe(DECIDE_REPLY_HEAD)
    expect(fill.split('\n').length, name + ': two lines').toBe(2)
    expect(fill.split('\n')[1] + SENT, name + ': the same line as the pane sends, minus what the owner types').toBe(line)
  }
  expect(decideFillText(THREE[1], view()), 'no pick: 都不選｜補充：').toBe(DECIDE_REPLY_HEAD + '\nd-c24ecfd9｜U6 要不要把建議也寫進回覆 → ' + DECIDE_NONE + '｜補充：')
  expect(decideFillText(THREE[2], view()), 'typed card ends after the arrow').toBe(DECIDE_REPLY_HEAD + '\nd-0000free｜這個分支要叫什麼名字？ → ')
})
test('bandinput fill text: a card with no id and a dialog card (ask_user_question) have none', () => {
  expect(decideFillText(dec(null, 'no id', { options: [OPT('a')] }), view())).toBeNull()
  expect(decideFillText(dec('d-11112222', 'dialog', { options: [OPT('a')], origin: 'ask_user_question' }), view())).toBeNull()
})

// Changing this order needs the operator's confirmation first (PM 01M7PCAA).
test('decide card answer-area order is background < blocks < options < advice < note', () => {
  const zh = makeT('zh-TW')
  const card = dec('d-0a1b2c3d', '合成測試：發佈前要不要先跑回歸套件？', {
    background: '合成背景：上一輪改動碰到排程邊界',
    blocks: '合成卡住：發佈流水線等待確認',
    options: [OPT('先跑回歸'), OPT('只跑冒煙'), OPT('跳過直接發')],
    recommendation: '先跑回歸',
    why: '涵蓋排程邊界',
  })
  for (const cols of [160, 80] as const) {
    const ls = decideTabLines(snapOf([card]), ctxOf(zh, cols, view()))
    const out = texts(ls)
    const bg = out.findIndex(r => r.startsWith('  背景') && r.includes('合成背景'))
    const blocks = out.findIndex(r => r.startsWith('  卡住') && r.includes('合成卡住'))
    const opt = ls.findIndex(l => l.kind === 'choice' && l.text.includes('先跑回歸'))
    const optLast = ls.findIndex(l => l.kind === 'choice' && l.text.includes('跳過直接發'))
    const advice = out.findIndex(r => r.startsWith('  建議') && r.includes('先跑回歸'))
    const note = ls.findIndex(l => l.field?.key === 'note:d-0a1b2c3d')
    const indices = [bg, blocks, opt, optLast, advice, note]
    expect(indices.every(i => i >= 0)).toBe(true)
    for (let i = 1; i < indices.length; i++) expect(indices[i]).toBeGreaterThan(indices[i - 1])
  }
})

// undomin1-1224: sendNow is the batch sender over the frozen jobs now (the countdown ended, holding -> sending), so these cases seed the job
// they would have sent; the old net-state assertions stand as they were (a refusal calls onSendFailed and the card is not sent, a resolution marks it sent).
const sendJob = (card: LiveDecision, seq: number): DecideJob => ({ id: card.id as string, seq, title: 'q', card, answer: { option: card.options[0].label }, entry: 'page', correction: false, until: 0, stage: 'sending' })

test('sendNow: post rejection calls onSendFailed with reason and rolls back sent; post resolution does not', async () => {
  const card = dec('d-send-err', 'Pick one?', { options: [OPT('A'), OPT('B')] })
  const makeState = () => ({ picks: { 'd-send-err': 0 }, notes: {}, sent: {} as Record<string, number>, hold: {}, fixing: {}, dismissed: {} })
  // Red on old code: onSendFailed did not exist on SendDeps and post rejection was swallowed silently.
  let st1: any = makeState()
  st1.pending = [sendJob(card, 1)]
  const failures1: string[] = []
  await sendNow({
    now: async () => 1000,
    read: async () => st1,
    update: async fn => { st1 = fn(st1) },
    pool: () => [card],
    register: async () => ({ ok: true, answer_id: 'a'.repeat(24), reason: null }),
    post: async () => { throw new Error('Prompt not submitted: test') },
    onSendFailed: r => failures1.push(r),
  }, [sendJob(card, 1)])
  await Promise.resolve()
  await Promise.resolve()
  expect(failures1.length).toBe(1)
  expect(failures1[0]).toContain('Prompt not submitted: test')
  expect(st1.sent['d-send-err']).toBeUndefined()

  // Negative control: post resolves -> no failure callback, sent mark kept.
  let st2: any = makeState()
  st2.pending = [sendJob(card, 2)]
  const failures2: string[] = []
  await sendNow({
    now: async () => 1000,
    read: async () => st2,
    update: async fn => { st2 = fn(st2) },
    pool: () => [card],
    register: async () => ({ ok: true, answer_id: 'a'.repeat(24), reason: null }),
    post: async () => ({}),
    onSendFailed: r => failures2.push(r),
  }, [sendJob(card, 2)])
  await Promise.resolve()
  expect(failures2).toEqual([])
  expect(st2.sent['d-send-err']).toBe(1000)
})

test('cardMain: step card renders step_done button and step_hint without decide.in_chat; pressing it calls done', () => {
  const zh = makeT('zh-TW')
  type Node = { type: string; props: Record<string, unknown>; children: unknown[] }
  // react-jsx calls the component with one props object; children live on props.children, not as extra arguments
  const listed = (c: unknown): unknown[] => c == null || c === false ? [] : Array.isArray(c) ? c.flat(8) : [c]
  const h = (type: string) => (props: Record<string, unknown> | null): Node => {
    const p = props ?? {}
    return { type, props: p, children: listed(p.children) }
  }
  const el = { Box: h('Box') as never, Text: h('Text') as never, Button: h('Button') as never }
  const collectText = (n: unknown): string => {
    if (typeof n === 'string' || typeof n === 'number') return String(n)
    if (Array.isArray(n)) return n.map(collectText).join('')
    if (n && typeof n === 'object' && 'children' in n) return collectText((n as Node).children)
    return ''
  }
  const findButtons = (n: unknown): Node[] => {
    if (Array.isArray(n)) return n.flatMap(findButtons)
    if (n && typeof n === 'object' && 'type' in n) {
      const node = n as Node
      return [...(node.type === 'Button' ? [node] : []), ...findButtons(node.children)]
    }
    return []
  }
  const dismissed: string[] = []
  const rendered = cardMain(el, {
    key: 'd-step1',
    question: 'Run migration manually',
    background: null,
    advice: null,
    notAuthorized: null,
    options: [],
    note: zh('decide.step_hint'),
    meta: null,
    locked: false,
    split: false,
    grey: false,
    fix: null,
    fill: null,
    done: { label: zh('decide.step_done'), onPress: () => dismissed.push('d-step1') },
    width: 60,
    onPress: () => {},
  }, zh)
  const allText = collectText(rendered.rows)
  expect(allText).not.toContain('這題請在對話裡回答')
  expect(allText).toContain('做完了')
  expect(allText).toContain('做完後按〔做完了〕')
  const btns = findButtons(rendered.rows)
  const doneBtn = btns.find(b => collectText(b.children).includes('做完了'))
  expect(doneBtn).toBeDefined()
  ;(doneBtn!.props.onPress as () => void)()
  expect(dismissed).toEqual(['d-step1'])
})

test('bandCardNote: step card picks step_hint + doneId; option-less non-step picks in_chat; locked step has no done', () => {
  const stepCard = dec('d-step-1', 'Run migration manually', { kind: 'step', options: [] })
  expect(bandCardNote(stepCard, false, null)).toEqual({ note: 'decide.step_hint', doneId: 'd-step-1' })

  const freeCard = dec('d-free-1', 'What branch name?', { options: [] })
  expect(bandCardNote(freeCard, false, null)).toEqual({ note: 'decide.in_chat', doneId: null })

  expect(bandCardNote(stepCard, true, null)).toEqual({ note: null, doneId: null })
})

test('sendNow + appendSendLog: rejected prompt.submit writes one post_refused JSONL line; resolving submit writes none', async () => {
  const files = new Map<string, string>()
  const fakeFs = {
    read: async (p: string) => {
      const v = files.get(p)
      if (v === undefined) throw new Error('ENOENT')
      return v
    },
    write: async (p: string, content: string) => {
      files.set(p, content)
    },
  }
  const card = dec('d-send-1', 'Ship it?', { options: [OPT('Yes'), OPT('No')] })
  const job = sendJob(card, 7)
  const makeState = () => ({ ...NO_DECIDE, picks: { 'd-send-1': 0 }, pending: [job] } as any)
  const runSend = (rejectWith: string | null) => {
    let st = makeState()
    return sendNow({
      now: async () => 1700000000000,
      read: async () => st,
      update: async fn => { st = fn(st) }, // undomin1-1224 applies the job write-back through update; the old stub swallowed it
      pool: () => [card],
      register: async () => ({ ok: true, answer_id: 'b'.repeat(24), reason: null }),
      post: async () => {
        if (rejectWith !== null) throw new Error(rejectWith)
        return {}
      },
      onSendFailed: (reason, ids) => {
        void appendSendLog(fakeFs.read, fakeFs.write, '/tmp/live-test', { ts: 1700000000000, event: 'post_refused', ids, reason })
      },
    }, [job])
  }

  await runSend(null)
  await new Promise(r => setTimeout(r, 0))
  expect(files.get('/tmp/live-test/decide-send.jsonl')).toBeUndefined()

  await runSend('Prompt not submitted: test')
  await new Promise(r => setTimeout(r, 0))
  const raw = files.get('/tmp/live-test/decide-send.jsonl') ?? ''
  const lines = raw.trim().split('\n').filter(Boolean)
  expect(lines.length).toBe(1)
  expect(JSON.parse(lines[0])).toEqual({
    ts: 1700000000000,
    event: 'post_refused',
    ids: ['d-send-1'],
    reason: 'Prompt not submitted: test',
  })
})
test('DECIDE draft preserved across 3 list refreshes and card reordering', () => {
  const zh = makeT('zh-TW')
  const draft = '尚未送出的草稿內容'
  const v = view({ notes: { 'd-4290499d': draft } })
  const refreshes: LiveDecision[][] = [
    THREE,
    [THREE[1], THREE[0], THREE[2]], // reordered
    [THREE[2], THREE[0]],           // another card closed
  ]
  for (let i = 0; i < refreshes.length; i++) {
    const ls = decideTabLines(snapOf(refreshes[i]), ctxOf(zh, 76, v))
    const field = ls.find(l => l.field?.key === 'note:d-4290499d')?.field
    expect(field?.value, `refresh ${i + 1} keeps draft`).toBe(draft)
  }
})
