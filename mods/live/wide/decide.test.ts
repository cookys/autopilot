// console v5 P3: the 待決 page in the wide band (wide/decide.ts + wide/band.ts) against the design's 2-* steps and C1-C3 (fixtures/decide-steps.testkit.ts, band rows 25-41 of out-wide-all).
// The design draws a few glyphs this repo bans (▲ ★ ⚠ ▏ ●); the expected rows swap them for the glyph table's (⏶ ✧ △ _ ◉) and nothing else.
import { test, expect } from 'claude-code/testing'
import { displayWidth } from '../../tux/width'
import { WIDE_TABS, wideBand } from './band'
import type { WideModel } from './band'
import { cardUrl, damagedRow, wideCrossNote, wideDecide, WIDE_DECIDE_TEXT } from './decide'
import { wideAsk } from './ask'
import type { WideCard, WideDecideInput } from './decide'
import { BAND_BODY_ROWS, BAND_LIST_COLS, BAND_REPLY_COLS } from './geometry'
import { askBlockRows } from '../askband'
import type { AskRow } from '../v74/feeds'
import { DECIDE_STEPS } from './fixtures/decide-steps.testkit'
import { routeKey } from '../pages/keys'
import { decideReduce, NO_NAV } from '../pages/decide'

const SWAP: [string, string][] = [['▲', '▴'], ['★', '✧'], ['⚠', '△'], ['▏', '_'], ['●', '◉']]
const norm = (s: string): string => SWAP.reduce((a, [x, y]) => a.split(x).join(y), s)
const cols = (s: string, from: number, to: number): string => {
  let out = ''
  let at = 0
  for (const ch of s) {
    const w = displayWidth(ch)
    if (at >= from && at + w <= to) out += ch
    at += w
  }
  return out
}

const opt = (label: string, detail: string, recommended = false) => ({ label, detail, recommended })
const C = '待辦'
const cc = '離開待決，到期日前不再出現'
const c1: WideCard = { id: 'c1', title: '合併 plan', question: '要不要把 tui 共用計畫合進 develop？', background: null, options: [opt('合併', '計畫已凍結兩輪；今天就能開工', true), opt('再審一輪', '換一家再看一次；晚一天'), opt(C, cc)] }
const c2: WideCard = { id: 'c2', title: '外掛更新時機', question: 'forge-stats 外掛今晚還是明早更新？', background: null, options: [opt('今晚', '今晚就用到新版；出事沒人在線上'), opt('明早', '有人在線上看著換', true), opt(C, cc)] }
const c3: WideCard = { id: 'c3', title: '預覽先拍幾欄', question: '預覽先拍 80 欄還是 120 欄？', background: null, options: [opt('80 欄', '筆電的問題先抓到；寬螢幕晚半天'), opt('120 欄', '平常畫面先過閘門；80 欄晚半天', true), opt(C, cc)] }
const c4opts = [opt('照建議定案', '8 個值都和 staging 看到的一致', true), opt('不照建議', '按 m 寫哪一個值要改'), opt(C, '還沒空做，到期日前不再出現')]
const c4: WideCard = { id: 'c4', title: '時冶 PL02 定案', question: '時冶 PL02 模型的 8 個推定值照建議定案？', background: null, options: [opt('照建議定案', '8 個值都和 staging 看到的一致', true), opt('不照建議', '按 m 寫哪一個值要改'), opt(C, '還沒空做，到期日前不再出現')], awaiting: { steps: [] } }
const URL = 'https://staging.shiye.test/pl02?v=241115'
const c4bg: WideCard = { ...c4, options: c4opts, background: `1. 打開 staging 頁 ${URL}\n2. 走一圈，核對 8 個推定值` }
const c4steps: WideCard = { ...c4, options: c4opts, awaiting: { label: 'staging', steps: [`打開 staging 頁 ${URL}`, '走一圈，核對 8 個推定值：\n衰減、半徑、上限、下限\n權重 1、權重 2、權重 3、權重 4', '有不一致的值，按 m 寫是哪一個'] } }
const four = [c1, c2, c3, c4]
const NOTE4 = 'staging 走過一圈，8 個都對；第 5、7 兩個值和 11-24 的對照一致'
const base: WideDecideInput = { cards: four, cursor: 0, picks: {}, notes: {}, sent: {}, textMode: false, textBuf: '', armed: false, notice: null, source: null }

test('unreadable decision list shows the exit code without stderr', () => {
  const out = wideDecide({ ...base, source: { reason: 'fleet: hub unreachable（rc=1）', retrySec: 30 } })
  expect(out.reply[0]).toBe('⊘ decision list 讀不到（fleet decision list 結束碼 1）')
})

// PM 01MAH9TT6YZH3T5C2D919CZVPZ: a damaged card file must be visible on the 待決 page, never disguised as "no cards".
test('待決頁: only damaged files — the first row names the broken file and 沒有待決的卡 stays off', () => {
  const out = wideDecide({ ...base, cards: [], damaged: ['/store/decisions/proj--root-a.json', '/store/decisions/proj--root-b.json'] })
  expect(out.reply[0]).toContain('卡檔損壞，讀不到：proj--root-a.json')
  expect(out.reply[0]).toContain('另 1 個')
  expect(out.reply.join('\n')).not.toContain('沒有待決的卡')
  for (const row of out.reply) expect(displayWidth(row)).toBeLessThanOrEqual(BAND_REPLY_COLS)
  // the 200-col band at 200 欄: title and left column say the list is unreadable, never 沒有卡 / 待決 0 張
  expect(out.stepTitle).toBe('待決讀不到')
  expect(out.list).toEqual(['待決讀不到'])
  expect(out.stepTitle).not.toContain('沒有卡')
  expect(out.list.join('\n')).not.toContain('待決 0 張')
})

test('待決頁: one good card + one damaged file — the damage line leads, the card still shows', () => {
  const out = wideDecide({ ...base, damaged: ['/store/decisions/proj--root-a.json'] })
  expect(out.reply[0]).toContain('卡檔損壞，讀不到：proj--root-a.json')
  expect(out.reply[0]).not.toContain('另')
  expect(out.reply.join('\n')).toContain('要不要把 tui 共用計畫合進 develop？')
  for (const row of out.reply) expect(displayWidth(row)).toBeLessThanOrEqual(BAND_REPLY_COLS)
})

test('待決頁: no cards and no damage — 沒有待決的卡 stays, no damage line', () => {
  const out = wideDecide({ ...base, cards: [] })
  expect(out.reply[0]).toContain('沒有待決的卡')
  expect(out.reply.join('\n')).not.toContain('卡檔損壞')
  expect(damagedRow([], BAND_REPLY_COLS)).toBe(null)
  expect(damagedRow(undefined, BAND_REPLY_COLS)).toBe(null)
})

test('待決頁: an over-long damaged file name is cut to the row width, never wrapped', () => {
  const longName = '/store/decisions/a-very-long-project-key--a-root-segment-that-keeps-going-and-never-seems-to-end.json'
  const row = damagedRow([longName, 'second.json'], BAND_REPLY_COLS)!
  expect(row).toContain('卡檔損壞，讀不到：')
  expect(row).toContain('另 1 個')
  expect(row).toContain('…')
  expect(displayWidth(row)).toBeLessThanOrEqual(BAND_REPLY_COLS)
})

// PM 01MAH9TT6YZH3T5C2D919CZVPZ: an exactly-12-row card (2 options × 9 background lines, 3 × 8, 4 × 7) plus the damage line.
// The card spills its steps to the pane one row earlier; without that the band cuts the last two rows — with 2 × 9 both options vanish.
const exactRowCard = (n: number, bgLines: number): WideCard => ({
  id: `exact-${n}x${bgLines}`, title: '剛好十二列', question: '每個選項都要看得到？',
  background: Array.from({ length: bgLines }, (_, i) => `背景第 ${i + 1} 行`).join('\n'),
  options: Array.from({ length: n }, (_, i) => opt(`選項 ${String.fromCharCode(97 + i)}`, `說明 ${i + 1}`, i === 0)),
})

for (const [n, bg] of [[2, 9], [3, 8], [4, 7]] as const) {
  test(`待決頁: damaged file + exactly 12-row card (${n} options × ${bg} background lines) — every option stays on the band`, () => {
    const card = exactRowCard(n, bg)
    const out = wideDecide({ ...base, cards: [card], damaged: ['/store/decisions/proj--root-a.json'] })
    expect(out.reply[0]).toContain('卡檔損壞，讀不到：proj--root-a.json')
    // the damage line is one of the 12 band rows: the reply must fit it, never be cut by the band's limitRows
    expect(out.reply.length, JSON.stringify(out.reply)).toBeLessThanOrEqual(BAND_BODY_ROWS)
    const joined = out.reply.join('\n')
    for (let i = 0; i < n; i++) expect(joined, `option ${i + 1}/${n} of the exactly-12-row card visible`).toContain(`選項 ${String.fromCharCode(97 + i)}`)
    // the background moved to the pane whole (the band keeps the question and the options) and says where it went
    expect(out.overflow.steps).toEqual(card.background!.split('\n').map(l => `  ${l}`))
    expect(joined).toContain(WIDE_DECIDE_TEXT.stepsInPane)
  })

  test(`待決頁: the same exactly-12-row card (${n} × ${bg}) with no damaged file draws exactly as before — no damage line, no early spill`, () => {
    const card = exactRowCard(n, bg)
    const out = wideDecide({ ...base, cards: [card] })
    expect(out.reply.join('\n')).not.toContain('卡檔損壞')
    expect(out.reply.length).toBeLessThanOrEqual(BAND_BODY_ROWS)
    for (let i = 0; i < n; i++) expect(out.reply.join('\n')).toContain(`選項 ${String.fromCharCode(97 + i)}`)
    expect(out.overflow.steps).toEqual([])
    expect(out.reply.join('\n')).toContain('背景第 1 行')
  })
}

// the armed preview loses a row to the damage line too: with 6+ cards picked the rest-marker row must survive, not be cut by the band
for (const picked of [6, 7] as const) {
  test(`送出預覽: damaged file + ${picked} cards picked — the preview fits the 12 band rows with its 其餘列 marker intact`, () => {
    const cards: WideCard[] = Array.from({ length: picked }, (_, i) => ({ ...exactRowCard(2, 1), id: `p${i + 1}` }))
    const picks = Object.fromEntries(cards.map(c => [c.id, 0]))
    const out = wideDecide({ ...base, cards, picks, armed: true, damaged: ['/store/decisions/proj--root-a.json'] })
    expect(out.reply[0]).toContain('卡檔損壞，讀不到：proj--root-a.json')
    expect(out.reply.length, JSON.stringify(out.reply)).toBeLessThanOrEqual(BAND_BODY_ROWS)
    expect(out.reply[out.reply.length - 1]).toBe(WIDE_DECIDE_TEXT.previewRest(out.overflow.steps.length))
  })
}

// 14 cards for 2-M: the first four picked with their recommendation, the fifth is the open one
const many: WideCard[] = (() => {
  const mk = (id: string, title: string, q: string, pick: number | null, act = false): WideCard => ({
    id, title, question: q, background: null, ...(act ? { awaiting: { steps: [] } } : {}),
    options: [opt('先裝 canary', '一台出事只影響一台；全部晚半天', pick === 0 || pick === null), opt('全部一起裝', '今天就全上；出事要一起回滾', pick === 1), opt(C, cc)],
  })
  const m5: WideCard = { ...mk('c5', 'hippo 安裝', 'hippo P1.5 要先裝 canary 還是全部一起裝？', null) }
  return [
    mk('c1', '合併 plan', 'q1', 0), mk('c2', '外掛更新時機', 'q2', 1), mk('c3', '預覽先拍幾欄', 'q3', 0), mk('c4', '時冶 PL02', 'q4', 0), m5,
    mk('c6', 'mnemos 匯入', 'q6', null), mk('c7', 'alfred 上線', 'q7', null, true), mk('c8', 'lab gate 放行', 'q8', null), mk('c9', 'docs 版本對齊', 'q9', null),
    mk('c10', 'mnemos 索引重建', 'q10', null), mk('c11', 'x11', 'q11', null), mk('c12', 'x12', 'q12', null, true), mk('c13', 'x13', 'q13', null), mk('c14', 'x14', 'q14', null),
  ]
})()

const P1 = { c1: 0, c2: 1 }
const P3 = { c1: 0, c2: 1, c4: 0 }
const MODELS: Record<string, WideDecideInput> = {
  '2-N': base,
  '2-E': { ...base, cards: [] },
  '2-M': { ...base, cards: many, cursor: 4, picks: { c1: 0, c2: 1, c3: 0, c4: 0 } },
  '2-L': { ...base, cards: [c1, c2, c3, c4bg], cursor: 3 },
  '2-X': { ...base, source: { reason: 'fleet decision list 結束碼 1', retrySec: 30 } },
  '2-S': { ...base, cursor: 1, picks: P1, notice: { kind: 'changed', n: 2, what: '選項 b 的說明' } },
  '2-L2': { ...base, cards: [c1, c2, c3, c4steps], cursor: 3, picks: P1 },
  '2-L3': { ...base, cards: [c1, c2, c3, c4steps], cursor: 3, picks: P1 },
  '2-A': { ...base, cards: [c1, c2, c3, c4steps], cursor: 3, picks: P3 },
  '2-I': { ...base, cards: [c1, c2, c3, c4steps], cursor: 3, picks: P3, textMode: true, textBuf: NOTE4 },
  '2-P': { ...base, cursor: 3, picks: P3, notes: { c4: NOTE4 }, armed: true },
  '2-Pc': { ...base, cards: [c1, c2, c3, c4bg], cursor: 3, picks: P3, notes: { c4: NOTE4 }, notice: { kind: 'cancelled' } },
  '2-R': { ...base, cursor: 2, picks: P3, sent: { c1: 1, c2: 1, c4: 1 }, notice: { kind: 'sent', n: 3, at: '09:42', receipt: '01M89R…' } },
  '2-F': { ...base, cards: [c1, c2, c3, c4bg], cursor: 3, picks: P3, notes: { c4: NOTE4 }, notice: { kind: 'failed', n: 3, reason: 'courier 逾時（30 秒）' } },
  '2-Fl0': { ...base, cursor: 0, picks: { c2: 0 } },
  '2-Fl': { ...base, cursor: 0, picks: { c1: 0, c2: 0, c3: 1 }, notice: { kind: 'filled', filled: [{ n: 1, letter: 'a' }, { n: 3, letter: 'b' }], kept: [{ n: 2, letter: 'a', label: '今晚' }], blocked: [4] } },
  C1: { ...base, cursor: 1, picks: P1, notes: { c2: '明早 9 點有人在' } },
  C3: { ...base, cursor: 1, picks: P1, notes: { c2: '明早 9 點有人在' }, notice: { kind: 'back', n: 2 } },
}

const wideOf = (rows: string[], out: { stepTitle: string; list: string[]; reply: string[]; hints: string }, page = 2): WideModel => ({
  page, tabs: WIDE_TABS, stepTitle: out.stepTitle, list: out.list, reply: out.reply, status: norm(cols(rows[14], 2, 108).trimEnd()), hints: out.hints,
})

for (const step of DECIDE_STEPS) {
  if (step.id === 'C2') continue
  test(`P3 wide 待決 ${step.id} (${step.title}): the 17 band rows equal the design (glyph table swaps only), each 110 columns`, () => {
    const out = wideDecide(MODELS[step.id])
    const band = wideBand(wideOf(step.rows, out))
    const want = step.rows.map(norm)
    expect(band.rows.length).toBe(17)
    for (const r of band.rows) expect(displayWidth(r)).toBe(110)
    // 2-L3 is 2-L2 scrolled to the end; the wide band has no scroll, so only its title differs
    const skip = step.id === '2-L3' ? 1 : 0
    if (step.id === '2-L2' || step.id === '2-L3' || step.id === '2-A') {
      // PM 01MABY9RJK: 等你動手 left the 待決 reply; the focused card stays.
      const reply = band.rows.slice(1, 13).join('\n')
      expect(reply).toContain('時冶 PL02')
      expect(reply).not.toContain('── 等你動手')
      expect(band.rows[15]).toBe(norm(step.rows[15]))
    } else {
      expect(band.rows.slice(skip)).toEqual(want.slice(skip))
    }
  })
  test(`P3 wide 待決 ${step.id}: structure rows verbatim (frame, divider, tabs, bottom hint ending), status row has no 卡住`, () => {
    const out = wideDecide(MODELS[step.id])
    const band = wideBand(wideOf(step.rows, out))
    for (const i of [13, 15]) expect(band.rows[i]).toBe(norm(step.rows[i]))
    expect(band.rows[16]).toBe(norm(step.rows[16]))
    expect(band.rows[13].startsWith('├') && band.rows[13].includes('┴') && band.rows[13].endsWith('┤')).toBe(true)
    expect(band.rows[16].includes('Tab 換頁 ─')).toBe(true)
    expect(band.rows[14].includes('卡住')).toBe(false)
  })
}

test('P3 wide 待決 C2 (open card, looking at 艦隊): the note in the reply column, the fleet list untouched', () => {
  const step = DECIDE_STEPS.find(s => s.id === 'C2')!
  const note = wideCrossNote('艦隊', { n: 2, pick: 'b', note: true })!
  const list = step.rows.slice(1, 13).map(r => norm(cols(r, 2, 36).trimEnd()))
  const band = wideBand({ page: 7, tabs: WIDE_TABS, stepTitle: note.stepTitle, list, reply: note.reply, status: norm(cols(step.rows[14], 2, 108).trimEnd()), hints: 'j/k 換筆 · o 展開 · Esc 關閉' })
  expect(band.rows).toEqual(step.rows.map(norm))
  expect(wideCrossNote('艦隊', { n: 2, pick: null, note: false })).toBe(null)
})

test('P3 wide 待決: under 3-block layout, awaiting steps render in the awaiting block (2 rows) instead of overflow.steps', () => {
  const long: WideCard = { ...c4steps, awaiting: { label: 'staging', steps: Array.from({ length: 12 }, (_, i) => `步驟 ${i + 1}`) } }
  const out = wideDecide({ ...base, cards: [c1, c2, c3, long], cursor: 3 })
  expect(out.reply.length).toBeLessThanOrEqual(12)
  expect(out.reply[0].endsWith(long.question)).toBe(true)
  expect(out.reply.filter(r => /^ {4}[abc]: /.test(r)).length).toBe(3)
  expect(out.reply.some(r => r.includes('── 等你動手 (12)'))).toBe(false)
  expect(out.reply.some(r => r.includes('1. 步驟 1'))).toBe(false)
  expect(out.overflow.steps.length).toBe(0)
})

test('P3 wide 待決: more than 12 list rows show 12 numbered titles with ↓另 N 張 on the last row; overflow.list is empty', () => {
  const out = wideDecide({ ...base, cards: many, cursor: 4 })
  expect(out.list.length).toBe(12)
  expect(out.list[11]).toContain('↓另 2 張')
  expect(out.overflow.list.length).toBe(0)
})

test('P3 wide 待決: g copies the current card URL - the key routes only in the wide band, the reducer hands the URL out', () => {
  const st = { page: 'decide', paneFocus: true, focusedButton: false, textMode: false }
  expect(routeKey('g', { ...st, wide: true }).kind).toBe('copy_url')
  expect(routeKey('g', st).kind).toBe('none')
  expect(routeKey('g', { ...st, wide: false }).kind).toBe('none')
  expect(routeKey('g', { ...st, page: 'now', wide: true }).kind).toBe('none')
  expect(cardUrl(c4bg)).toBe(URL)
  expect(cardUrl(c4steps)).toBe(URL)
  expect(cardUrl(c1)).toBe(null)
  const ctx = { v74: { decide: [{ id: 'd1', title: 't', question: 'q', background: `1. 開 ${URL}`, options: [] }] }, size: { cols: 209, rows: 49 }, t: (k: string) => k } as never
  const r = decideReduce({ ...NO_NAV }, { kind: 'copy_url' }, ctx, 0)
  expect(r.effect).toEqual({ kind: 'copy_url', url: URL })
  const none = decideReduce({ ...NO_NAV }, { kind: 'copy_url' }, { v74: { decide: [{ id: 'd2', title: 't', question: 'q', background: null, options: [] }] }, size: { cols: 209, rows: 49 }, t: (k: string) => k } as never, 0)
  expect(none.effect).toBe(null)
})

test('armed preview: a question that starts with its title draws the title once', () => {
  const title = '丙線：測試綠了，合併到 develop'
  const dup: WideCard = { id: 'dup', title, question: title + ' 嗎？', background: null, options: [opt('好', '', true), opt(C, cc)] }
  const out = wideDecide({ ...base, cards: [dup], cursor: 0, picks: { dup: 0 }, armed: true })
  const row = out.reply.find(r => r.includes(title)) as string
  expect(row.split(title).length - 1).toBe(1)
  expect(row).toContain(title + '嗎？')
})

const makeAskCards = (n: number, withAwaiting = false): WideCard[] =>
  Array.from({ length: n }, (_, i) => ({
    id: `c-${i + 1}`,
    title: `第 ${i + 1} 張卡片的測試標題`,
    question: `第 ${i + 1} 張卡片的完整問題內容？`,
    background: null,
    options: [
      { label: '先跑完整測試', detail: '確保零回歸', recommended: true },
      { label: '僅跑煙霧測試', detail: '加速上線', recommended: false },
      { label: '暫緩部署', detail: '等待明日窗口', recommended: false },
    ],
    ...(withAwaiting && i === 0
      ? { awaiting: { label: 'staging', steps: ['檢查 staging 連線池狀態', '確認無殘留鎖定後再選 a'] } }
      : {}),
  }))

const sampleAsks: AskRow[] = [
  { at: '2026-11-29T08:20:00Z', status: '未答', ask: '部署腳本是否需要手動切換環境變數，以及是否要同步更新遠端設定檔？', answer: null },
  { at: '2026-11-29T08:05:00Z', status: '已答', ask: '舊版 API 預計何時下線？', answer: '下週三維護窗口' },
  { at: '2026-11-29T07:50:00Z', status: '未答', ask: '第三個問題：快取預熱腳本要跑多久？', answer: null },
  { at: '2026-11-29T07:30:00Z', status: '已答', ask: '第四個問題：資料庫備份完成了嗎？', answer: '已完成' },
]

test('ask-pane: left column shows only numbered titles and ↓另 N 張 when > 12 cards', () => {
  const out = wideDecide({
    cards: makeAskCards(14),
    cursor: 0,
    picks: { 'c-1': 0 },
    notes: {},
    sent: { 'c-2': true },
    textMode: false,
    textBuf: '',
    armed: false,
    notice: null,
    source: null,
  })
  expect(out.list.length).toBe(12)
  expect(out.list[0]).toMatch(/^\s*1\. /)
  expect(out.list[0]).not.toContain('：a')
  expect(out.list[1]).not.toContain('已送出')
  expect(out.list.join('\n')).not.toContain('待決')
  expect(out.list[11]).toContain('↓另 2 張')
  for (const row of out.list) {
    expect(displayWidth(row)).toBeLessThanOrEqual(BAND_LIST_COLS)
  }
})

test('ask-pane: right column shows 3 blocks when awaiting + asks present, and collapses awaiting when empty (4 asks)', () => {
  const withAwait = wideDecide({
    cards: makeAskCards(3, true),
    cursor: 0,
    picks: {},
    notes: {},
    sent: {},
    textMode: false,
    textBuf: '',
    armed: false,
    notice: null,
    source: null,
    asks: sampleAsks,
  })
  const awaitText = withAwait.reply.join('\n')
  expect(awaitText).not.toContain('── 等你動手 (2) ')
  expect(awaitText).not.toContain('── 我問 (2 未答) ')
  for (const row of withAwait.reply) {
    expect(displayWidth(row)).toBeLessThanOrEqual(BAND_REPLY_COLS)
  }

  const noAwait = wideDecide({
    cards: makeAskCards(3, false),
    cursor: 0,
    picks: {},
    notes: {},
    sent: {},
    textMode: false,
    textBuf: '',
    armed: false,
    notice: null,
    source: null,
    asks: sampleAsks,
  })
  const noAwaitText = noAwait.reply.join('\n')
  expect(noAwaitText).not.toContain('── 等你動手')
  expect(noAwaitText).not.toContain('── 我問 (2 未答) ')
  expect(noAwaitText).not.toContain('第三個問題')
  expect(noAwaitText).not.toContain('第四個問題')
  for (const row of noAwait.reply) {
    expect(displayWidth(row)).toBeLessThanOrEqual(BAND_REPLY_COLS)
  }
})

test('ask-pane: expands selected ask item on Enter without truncation and collapses back', () => {
  const askNow = Date.parse('2026-11-29T09:00:00Z')
  const expanded = wideAsk({ asks: sampleAsks, nowMs: askNow, cursor: 0, expanded: true })
  const joined = expanded.reply.join('').replace(/\s+/g, '')
  expect(joined).toContain('以及是否要同步更新遠端設定檔？')
  for (const row of expanded.reply) {
    expect(displayWidth(row)).toBeLessThanOrEqual(BAND_REPLY_COLS)
  }
  const collapsed = wideAsk({ asks: sampleAsks, nowMs: askNow, cursor: 0, expanded: false })
  expect(collapsed.reply.join('').replace(/\s+/g, '')).toContain('以及是否要同步更新遠端設定檔？')
  const onDecide = wideDecide({
    cards: makeAskCards(2, false),
    cursor: 0,
    picks: {},
    notes: {},
    sent: {},
    textMode: false,
    textBuf: '',
    armed: false,
    notice: null,
    source: null,
    asks: sampleAsks,
    askCursor: 0,
    askExpanded: true,
  })
  expect(onDecide.reply.join('')).not.toContain('以及是否要同步更新遠端設定檔？')
})

test('ask-pane: narrow askBlockRows (40 cols) wraps whole questions, lists only open asks, expands on Enter', () => {
  // deterministic now: both 未答 fixtures are younger than the 24h open window; the two 已答 rows never list
  const nowMs = Date.parse('2026-11-29T09:00:00Z')
  const collapsed = askBlockRows(sampleAsks, 40, false, 0, false, { nowMs })
  expect(collapsed[0]).toContain('Asks (2 unanswered)') // only the open (未答, ≤24h) items count
  expect(collapsed.length).toBe(6) // head + 3-line + 2-line wrapped items: every question whole, never cut
  for (const row of collapsed) {
    expect(displayWidth(row)).toBeLessThanOrEqual(40)
  }
  const joined = collapsed.map(r => r.trimStart()).join('')
  expect(joined).toContain('部署腳本是否需要手動切換環境變數，以及是否要同步更新遠端設定檔？')
  expect(joined).toContain('第三個問題：快取預熱腳本要跑多久？')
  expect(joined).not.toContain('舊版 API') // 已答 rows stay out of the open list
  expect(joined).not.toContain('第四個問題')
  const expanded = askBlockRows(sampleAsks, 40, false, 0, true, { nowMs })
  expect(expanded.map(r => r.trimStart()).join('')).toContain('以及是否要同步更新遠端設定檔？')
  for (const row of expanded) {
    expect(displayWidth(row)).toBeLessThanOrEqual(40)
  }
  const stale: AskRow[] = [{ at: '2026-11-01T08:20:00Z', status: '未答', ask: '超過一天的未答不算。', answer: null }]
  expect(askBlockRows(stale, 40, false, 0, false, { nowMs })).toEqual([]) // older than 24h: not open
})

test('ask-pane: Enter expands the DRAWN row (review F1); a heading with no room for an item is not drawn either (F2)', () => {
  const nowMs = Date.parse('2026-11-29T09:00:00Z')
  // the newest feed row is 已答: the list shows the two 未答, so cursor 0 must expand the first 未答, never the hidden 已答 row
  const rows: AskRow[] = [
    { at: '2026-11-29T08:30:00Z', status: '已答', ask: '已答：資料庫遷移進度如何？', answer: '已上線' },
    { at: '2026-11-29T08:20:00Z', status: '未答', ask: '第一則未答：快取預熱腳本要跑多久？', answer: null },
    { at: '2026-11-29T08:00:00Z', status: '未答', ask: '第二則未答：金絲雀要不要再跑一次？', answer: null },
  ]
  const expanded = askBlockRows(rows, 40, false, 0, true, { nowMs })
  const text = expanded.map(r => r.trimStart()).join('')
  expect(text).toContain('快取預熱腳本要跑多久？')
  expect(text).not.toContain('資料庫遷移進度如何') // a row the list hides never expands under the cursor
  // a cursor past the drawn list clamps to its last item instead of falling off the list
  const tail = askBlockRows(rows, 40, false, 9, true, { nowMs })
  expect(tail.map(r => r.trimStart()).join('')).toContain('金絲雀要不要再跑一次？')
  // F2: 2 rows of budget fit no whole item -> the block draws nothing (a bare heading carries no ask)
  expect(askBlockRows(rows, 40, true, 0, false, { nowMs, maxRows: 2 })).toEqual([])
  // with 4 rows of budget the heading plus the first whole item fits
  expect(askBlockRows(rows, 40, true, 0, false, { nowMs, maxRows: 4 }).length).toBeGreaterThan(1)
})
