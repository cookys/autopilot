// mods/live/dock/draw.tsx - 01MB34RQ: the BASE side of a painted dock. Turns a DockFrame into host elements and binds the keys: every page key and tab digit is
// bound here whatever the painter drew (an unbound letter is typed into the prompt box), and the note input is the same one the built-in drawing uses.
import { focusAnchorKey, pageKeys } from '../pane'
import type { KeyAction } from '../pages/keys'
import { cellProps } from '../ui'
import type { DockAction, DockFrame, DockSize, DockSpan, DockView } from './types'

type El = (props: any) => any
export type DockBase = {
  key: (k: KeyAction) => void // the same key path as the built-in drawing
  page: (id: string) => void // tab switch
  press: (id: string) => void // 'submit' goes through the send row's guards
  text: (v: string) => void // the note being typed
  close: () => void // leave the typing field of a card that takes no note
}
export type DockDrawOpts = { keys: boolean; epoch: number; notePlaceholder: string; cancelLabel: string; rank?: Map<string, number> }

export function runDockAction(a: DockAction, base: DockBase): void {
  if (a.type === 'pick') base.key({ kind: 'pick', index: a.index })
  else if (a.type === 'card') base.key({ kind: 'cursor', at: a.at })
  else if (a.type === 'note') base.key({ kind: 'note' })
  else if (a.type === 'send') base.press('submit')
  else if (a.type === 'undo') base.key({ kind: 'undo' })
  else if (a.type === 'page') base.page(a.page)
  else base.key({ kind: 'toggle_expand' })
}

export function drawDock(el: { Box: El; Text: El; Button?: El; Input?: El }, frame: DockFrame, view: DockView, size: DockSize, base: DockBase, o: DockDrawOpts): unknown {
  const { Box, Text, Button, Input } = el
  const ep = o.epoch > 0 ? ':' + o.epoch : ''
  // the typing field is the base's: a note being written, or the sink of a card that takes none. The painter cannot leave it out.
  const sink = view.page === 'decide' && Input !== undefined ? view.decide.noteSink : null
  const typing = sink !== null || (view.page === 'decide' && view.decide.noteOpen && Input !== undefined)
  const cursorId = view.decide.cards?.[view.decide.cursor]?.id
  // Enter sends only when the card under the cursor is one that would go out (B120, the built-in drawing's rule)
  const enterSends = view.page === 'decide' && !typing && view.decide.willSend.some(x => x.id === cursorId)
  let landed = false
  o.rank?.clear()
  const span = (s: DockSpan, at: string, order: number) => {
    const text = <Text key={'t' + at} {...cellProps(s)} wrap="truncate">{s.text}</Text>
    const a = s.action
    if (a === undefined || Button === undefined) return text
    const id = a.type === 'card' ? 'card:' + a.at : 'dk:' + at + ep
    o.rank?.set(id, order)
    const land = a.type === 'send' && enterSends && !landed
    if (land) landed = true
    return <Button key={id} plain {...(land ? { autoFocus: true } : {})} onPress={() => runDockAction(a, base)}>{text}</Button>
  }
  const inputAt = typing ? Math.max(0, Math.min(frame.inputRow ?? frame.rows.length, Math.min(frame.rows.length, size.rows - 1))) : -1
  const rows: unknown[] = []
  for (let i = 0; i < size.rows && (i < frame.rows.length || i === inputAt); i++) {
    if (i === inputAt && Input !== undefined && sink !== null) {
      // what is typed is never stored and never reaches the prompt; Enter or the button leaves
      rows.push(<Box key={'r' + i}><Text wrap="truncate">{sink + ' '}</Text><Input key="v74-note" placeholder="" value="" onInput={() => {}} onSubmit={() => base.close()} autoFocus />{Button === undefined ? null : <Button key={'note:cancel' + ep} plain onPress={() => base.close()}><Text>{o.cancelLabel}</Text></Button>}</Box>)
      continue
    }
    if (i === inputAt && Input !== undefined) {
      rows.push(<Box key={'r' + i}><Input key="v74-note" placeholder={o.notePlaceholder} value={view.decide.noteDraft} onInput={(v: string) => base.text(v)} onSubmit={() => base.key({ kind: 'text_save' })} autoFocus />{Button === undefined ? null : <Button key={'note:cancel' + ep} plain onPress={() => base.key({ kind: 'text_cancel' })}><Text>{o.cancelLabel}</Text></Button>}</Box>)
      continue
    }
    rows.push(<Box key={'r' + i} width={size.cols} height={1} overflow="hidden">{(frame.rows[i] ?? []).map((s, j) => span(s, i + '.' + j, i * 1000 + j))}</Box>)
  }
  const hidden: unknown[] = []
  if (o.keys && Button !== undefined && !typing) {
    const bound = new Set<string>()
    const bind = (letter: string, run: () => void) => {
      if (bound.has(letter)) return
      bound.add(letter)
      hidden.push(<Box key={'hk:' + letter} width={0} height={0} overflow="hidden"><Button key={'pn:' + letter + ep} plain hotkey={letter} onPress={run}>{letter}</Button></Box>)
    }
    for (const k of frame.keys ?? []) bind(k.key, () => runDockAction(k.action, base))
    for (const [letter, act] of Object.entries(pageKeys(view.page))) bind(letter, () => (letter === 's' ? base.press('submit') : base.key(act)))
    bind('w', () => base.key({ kind: 'toggle_expand' }))
    for (const t of view.tabs) bind(t.key, () => base.page(t.id))
    if (!landed) hidden.push(<Button key={focusAnchorKey(o.epoch)} plain autoFocus onPress={() => {}}><Text>{''}</Text></Button>)
  }
  return <Box {...(o.epoch > 0 ? { key: 'dock' + o.epoch } : {})} flexDirection="column" height={size.rows}>{rows}{hidden.length === 0 ? null : <Box key="keys" height={0} overflow="hidden">{hidden}</Box>}</Box>
}
