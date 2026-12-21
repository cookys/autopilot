// console v5 wide 我問 page. Pure: ask rows -> WideBand fields. PM 01MABY9RJK.
import { askBlockRows, openAskRows } from '../askband'
import type { AskRow } from '../v74/feeds'
import type { WidePageOut } from './types'
import { BAND_LIST_COLS, BAND_REPLY_COLS } from './geometry'

export function wideAsk(inp: { asks: AskRow[] | null; nowMs: number; cursor?: number; expanded?: boolean }): WidePageOut {
  const asks = inp.asks ?? []
  const open = openAskRows(asks, inp.nowMs)
  const block = askBlockRows(asks, BAND_REPLY_COLS, false, inp.cursor ?? 0, inp.expanded ?? false, { nowMs: inp.nowMs })
  const list = open.length === 0
    ? ['我問', '  沒有未答']
    : ['我問 ' + open.length + ' 未答', ...open.slice(0, 8).map(r => '  ' + r.ask)]
  const reply = block.length > 0 ? block : open.length === 0 ? ['目前沒有未答的提問。'] : open.map(r => r.ask)
  return {
    stepTitle: open.length === 0 ? '沒有未答' : open.length + ' 未答',
    list: list.map(l => l.slice(0, BAND_LIST_COLS)),
    reply,
    hints: 'j/k 換筆 · Enter 展開 · Esc 關閉',
    summary: open.length === 0 ? '0 未答' : open.length + ' 未答',
    hist: null,
  }
}
