// mods/live/dock/probe-painter.ts - 01MB34RQ: the smallest second drawing, for tests and a real-terminal walk only. Draws 現況 and 待決; every other page stays built-in.
import type { DockFrame, DockPainter, DockSpan, DockView } from './types'

const span = (text: string, o: Partial<DockSpan> = {}): DockSpan => ({ text, ...o })
const tabs = (view: DockView): DockSpan[] => view.tabs.flatMap(t => [span(t.key + ':' + t.id, { action: { type: 'page', page: t.id }, inverse: t.current }), span(' ')])

function decideRows(view: DockView): DockSpan[][] {
  const d = view.decide
  const rows: DockSpan[][] = [[span('PROBE decide', { fg: '#000000', bg: '#ffcc00' })]]
  ;(d.cards ?? []).forEach((c, i) => {
    rows.push([span((i === d.cursor ? '> ' : '  ') + c.id + ' ' + c.status + (c.failure === null ? '' : ' ' + c.failure), { action: { type: 'card', at: i } })])
    if (i !== d.cursor) return
    c.options.forEach((o, k) => rows.push([span('    ' + o.letter + ' ' + o.label + (o.picked ? ' *' : ''), { action: { type: 'pick', index: k } })]))
    rows.push([span('    note=' + c.note, { action: { type: 'note' } })])
  })
  const input = rows.length
  rows.push([span('')])
  rows.push([span('will=' + d.willSend.map(x => x.id + ':' + (x.choice ?? '-') + (x.note === null ? '' : '+note')).join(','), { action: { type: 'send' } })])
  for (const r of d.results) rows.push([span('result ' + r.id + ' ' + r.status + (r.failure === null ? '' : ' ' + r.failure))])
  rows[input] = [span('')]
  return rows
}

function nowRows(view: DockView): DockSpan[][] {
  return [[span('PROBE now', { fg: '#ffffff', bg: '#3355aa' })],
    ...view.now.waiting.map(w => [span('wait ' + w.taskId + ' who=' + w.who + ' what=' + w.what + ' eta=' + w.etaMs)])]
}

export const probePainter: DockPainter = {
  paintFolded: (view): DockFrame => ({ rows: [[span('PROBE folded ' + view.decide.willSend.length, { action: { type: 'collapse' } })]] }),
  paint: (view, size): DockFrame | null => {
    if (view.page !== 'decide' && view.page !== 'now') return null
    const body = view.page === 'decide' ? decideRows(view) : nowRows(view)
    const rows = body.slice(view.scroll, view.scroll + Math.max(1, size.rows - 1))
    return { rows: [...rows, tabs(view)], scrollMax: Math.max(0, body.length - (size.rows - 1)) }
  },
}
