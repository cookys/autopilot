import { describe, expect, it } from 'bun:test'
import { wideDecide, type WideCard } from '../decide'
import { BAND_LIST_COLS, BAND_REPLY_COLS } from '../geometry'
import { askBlockRows } from '../../askband'
import type { AskRow } from '../../v74/feeds'

function charWidth(cp: number): number {
  if (cp === 0) return 0
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3040 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0xa4cf) ||
    (cp >= 0xa960 && cp <= 0xa97f) ||
    (cp >= 0xac00 && cp <= 0xd7af) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe1f) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f9ff) ||
    (cp >= 0x20000 && cp <= 0x2fffd) ||
    (cp >= 0x30000 && cp <= 0x3fffd)
  ) {
    return 2
  }
  return 1
}

function verifyWidth(str: string): number {
  let w = 0
  for (const ch of str) w += charWidth(ch.codePointAt(0) ?? 0)
  return w
}

function makeCards(n: number, withAwaiting = false): WideCard[] {
  return Array.from({ length: n }, (_, i) => ({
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
}

const sampleAsks: AskRow[] = [
  { at: '2026-11-29T08:20:00Z', status: '未答', ask: '部署腳本是否需要手動切換環境變數，以及是否要同步更新遠端設定檔？', answer: null },
  { at: '2026-11-29T08:05:00Z', status: '已答', ask: '舊版 API 預計何時下線？', answer: '下週三維護窗口' },
  { at: '2026-11-29T07:50:00Z', status: '未答', ask: '第三個問題：快取預熱腳本要跑多久？', answer: null },
  { at: '2026-11-29T07:30:00Z', status: '已答', ask: '第四個問題：資料庫備份完成了嗎？', answer: '已完成' },
]

describe('ask-pane layout (wide & narrow)', () => {
  it('left column shows only numbered titles and ↓另 N 張 when > 12 cards', () => {
    const out = wideDecide({
      cards: makeCards(14),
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
      expect(verifyWidth(row)).toBeLessThanOrEqual(BAND_LIST_COLS)
    }
  })

  it('right column shows 3 blocks when awaiting + asks present, and collapses awaiting when empty (4 asks)', () => {
    const withAwait = wideDecide({
      cards: makeCards(3, true),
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
    expect(awaitText).toContain('── 等你動手 (2) ')
    expect(awaitText).toContain('── 我問 (2 未答) ')
    for (const row of withAwait.reply) {
      expect(verifyWidth(row)).toBeLessThanOrEqual(BAND_REPLY_COLS)
    }

    const noAwait = wideDecide({
      cards: makeCards(3, false),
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
    expect(noAwaitText).toContain('── 我問 (2 未答) ')
    expect(noAwaitText).toContain('第三個問題')
    expect(noAwaitText).toContain('第四個問題')
    for (const row of noAwait.reply) {
      expect(verifyWidth(row)).toBeLessThanOrEqual(BAND_REPLY_COLS)
    }
  })

  it('expands selected ask item on Enter without truncation', () => {
    const expanded = wideDecide({
      cards: makeCards(2, false),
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
    const joined = expanded.reply.join('')
    expect(joined).toContain('以及是否要同步更新遠端設定檔？')
    for (const row of expanded.reply) {
      expect(verifyWidth(row)).toBeLessThanOrEqual(BAND_REPLY_COLS)
    }
  })

  it('narrow askBlockRows (40 cols) respects width and expands on Enter', () => {
    const collapsed = askBlockRows(sampleAsks, 40, false, 0, false)
    expect(collapsed.length).toBe(5) // 1 heading + 4 items
    for (const row of collapsed) {
      expect(verifyWidth(row)).toBeLessThanOrEqual(40)
    }
    const expanded = askBlockRows(sampleAsks, 40, false, 0, true)
    expect(expanded.join('')).toContain('以及是否要同步更新遠端設定檔？')
    for (const row of expanded) {
      expect(verifyWidth(row)).toBeLessThanOrEqual(40)
    }
  })
})
