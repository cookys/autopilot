// mods/live/pages/keys.ts — the pane's ONE key table (plan r2 §3.2, v7.4 B): digits, Esc, Enter and the 待決 note mode are decided here and nowhere else; register.ts calls routeKey.
// Pure. The state is host facts: which page shows, whether the pane (not the prompt box) holds the keyboard, whether a Button has focus, whether the note mode is on.
// 'pass' hands the key back to Claude Code (Esc interrupts the turn there); 'button' means the host's focused Button takes this Enter and the pane does nothing else with it.
import { PET_KEY, PICK_KEYS, V74_KEY, V74_PAGES } from '../v74/contract'
import { decideListMode, decideTwoColumnNav } from './layout'

// PM 01MABY9RJK: 我問 is a bottom tab. `t` opens that page from anywhere; it no longer switches an inner 待決/我問 layer,
// and the old DECIDE_TAB_KEY / decide_tab residue is gone with it (routeKey emits { kind: 'page', to: 'ask' }).
export const ASK_PAGE_KEY = 't'

export type KeyState = { page: string; paneFocus: boolean; focusedButton: boolean; textMode: boolean; armed?: boolean; bgOpen?: boolean; compactExpanded?: boolean; cardCount?: number; wide?: boolean; askFocus?: boolean; askExpanded?: boolean; merged?: boolean; maxRows?: number; cols?: number }
export type KeyAction =
  | { kind: 'page'; to: string } | { kind: 'close' } | { kind: 'pass' } | { kind: 'button' } | { kind: 'submit' } | { kind: 'confirm' } | { kind: 'disarm' }
  | { kind: 'pick'; index: number } | { kind: 'text'; ch: string } | { kind: 'text_save' } | { kind: 'text_cancel' }
  | { kind: 'note' } | { kind: 'undo' } | { kind: 'prev' } | { kind: 'next' } | { kind: 'fill' }
  | { kind: 'move'; by: 1 | -1 } | { kind: 'movePage'; by: 1 | -1 } | { kind: 'cursor'; at: number } | { kind: 'fold' } | { kind: 'open' } | { kind: 'none' } | { kind: 'list' }
  | { kind: 'scroll'; by: 1 | -1; page: boolean } | { kind: 'style' } | { kind: 'expand' } | { kind: 'toggle_expand' } | { kind: 'toggle_ctx' } | { kind: 'copy_url' }
  | { kind: 'ask_move'; by: 1 | -1 } | { kind: 'ask_expand' }
  | { kind: 'kreview'; verdict: 'approved' | 'rejected' } // 審查 候選教訓: a approves, x rejects the focused candidate (fleet 01M8ARXSD4)

const pageForDigit = (key: string): string | undefined => {
  if (key === PET_KEY) return 'pet'
  const hit = Object.entries(V74_KEY).find(([, k]) => k === key)
  return hit?.[0]
}

// shell menus d 待決 / r 圓桌 / u 用量 / p 寵物 / h 說明 as page keys (d is page 2, h is page 9, the rest are here)
export const SHELL_MENU_PAGES: Record<string, string> = { r: 'room', u: 'spend', p: 'pet' }
const CARD_PAGES = new Set(['decide', 'todo'])

export function routeKey(key: string, st: KeyState): KeyAction {
  if (!st.paneFocus) return { kind: 'pass' }
  if (st.textMode) return key === 'Enter' ? { kind: 'text_save' } : key === 'Escape' ? { kind: 'text_cancel' } : { kind: 'text', ch: key }
  // 我問 is its own page: j/k / Enter / Esc drive the ask list there, never as an inner 待決 tab.
  const askOn = st.page === 'ask'
  if (key === 'Escape') return askOn && st.askExpanded === true ? { kind: 'ask_expand' } : st.page === 'decide' && st.bgOpen === true ? { kind: 'expand' } : st.page === 'decide' && st.wide !== true && st.compactExpanded === true && (st.cardCount === undefined || st.cardCount >= 2) ? { kind: 'list' } : st.armed === true && st.page === 'decide' ? { kind: 'disarm' } : { kind: 'close' }
  if (key === 'Tab' && st.wide === true) { const at = (V74_PAGES as readonly string[]).indexOf(st.page); return { kind: 'page', to: V74_PAGES[(at + 1) % V74_PAGES.length] } } // console v5 wide band: Tab cycles 1 -> 9 -> 1
  if (key === 'e' && st.wide === true && st.page !== 'decide') return { kind: 'toggle_ctx' } // console v5 wide pane: e opens / folds the context (來龍去脈); 待決 keeps its own e
  if (key === 'w') return { kind: 'toggle_expand' }
  // B120: 待決 Enter sends (framed host delivers Enter to the focused submit Button; this is the wide band). A focused Button still owns Enter. askFocus (and only while merged) keeps ask_expand. textMode already returned above.
  if (key === 'Enter') return st.focusedButton ? { kind: 'button' } : askOn ? { kind: 'ask_expand' } : st.page === 'decide' ? { kind: 'submit' } : { kind: 'fold' }
  if (key === ASK_PAGE_KEY) return st.page === 'ask' ? { kind: 'none' } : { kind: 'page', to: 'ask' }
  if (askOn) {
    if (key === 'ArrowUp' || key === 'k') return { kind: 'ask_move', by: -1 }
    if (key === 'ArrowDown' || key === 'j') return { kind: 'ask_move', by: 1 }
  }
  // l returns from the single-card view to the list layer (two or more cards); in text mode l is text (returned above).
  if (key === 'l' && st.page === 'decide' && st.wide !== true && st.compactExpanded === true && (st.cardCount === undefined || st.cardCount >= 2)) return { kind: 'list' }
  // Removed on 待決 (PM 01M8M8EV / B120): p/n and h/l duplicated j/k, v was the single-card toggle, y/x were the two-step preview. p stays the pet page key on every other page.
  // 01MB2CNB: 's' is back on 待決 — the bottom hint has said 「s 送出」 while this table answered none. Outside textMode (returned above as text) s is the same submit key as Enter; s is not Enter, so a focused Button does not own it.
  if (st.page === 'decide' && key === 's') return { kind: 'submit' }
  if (st.page === 'decide' && (key === 'p' || key === 'n' || key === 'v' || key === 'y' || key === 'x' || key === 'h' || key === 'l')) return { kind: 'none' }
  if (st.page === 'decide') {
    if (key === 'e') return { kind: 'expand' }
    // The one list-mode judgment (layout.ts decideListMode, fed the same facts the frame renders
    // with): in the list the arrows and the wheel walk the cards and PgUp/PgDn jump a page; expanded,
    // the arrows scroll the open card's body and PgUp/PgDn turn it a page. textMode returned above,
    // so these never swallow note typing. A PgUp/PgDn with no cardCount yet is not a list: the host
    // still needs a card before the frame can page.
    // Panewidth 1223: at >= DECIDE_THREE_MIN_COLS the two-column draw is on screen even when
    // the height alone would call it the list layer, so the arrows walk the cards and
    // PgUp/PgDn scroll the right body. The list judgment is decided here with the same facts
    // the frame renders with (cols is set by the paneKey caller); below 160 the arrows only
    // scroll the open card's body when expanded.
    const listMode = decideListMode({ effMaxRows: st.maxRows ?? 24, compactExpanded: st.compactExpanded, cardCount: st.cardCount ?? 0, wide: st.wide, cols: st.cols })
    // The two-column draw (not the list layer) also walks cards on the arrows; PgUp/PgDn
    // scroll the right body there. Panefix1224: the judgment is decideTwoColumnNav — the one
    // width+height+card-count+wide rule layout.ts owns — so a lone card scrolls its body on
    // the arrows (the hint no longer names ↑↓/j/k for it) and the wide band never counts as
    // two-column.
    const twoColumn = st.cols !== undefined && decideTwoColumnNav({ cols: st.cols, effMaxRows: st.maxRows ?? 24, cardCount: st.cardCount ?? 0, wide: st.wide })
    if (key === 'ArrowUp' || key === 'ArrowDown') return listMode || twoColumn ? { kind: 'move', by: key === 'ArrowUp' ? -1 : 1 } : { kind: 'scroll', by: key === 'ArrowUp' ? -1 : 1, page: false }
    if (key === 'PageUp' || key === 'PageDown') return listMode ? { kind: 'movePage', by: key === 'PageUp' ? -1 : 1 } : { kind: 'scroll', by: key === 'PageUp' ? -1 : 1, page: true }
  }
  const moved = SHELL_MENU_PAGES[key] // r / p / u page keys (u stays undo on 待決)
  if (moved !== undefined && !(key === 'u' && st.page === 'decide')) return moved === st.page ? { kind: 'none' } : { kind: 'page', to: moved }
  const target = /^[1-9]$/.test(key) ? pageForDigit(key) : key === PET_KEY ? 'pet' : undefined
  if (target !== undefined) return target === st.page ? { kind: 'none' } : { kind: 'page', to: target }
  if (/^[0-9]$/.test(key)) return { kind: 'none' }
  if (key === 'PageUp' || key === 'PageDown') return { kind: 'scroll', by: key === 'PageUp' ? -1 : 1, page: true } // a cut body scrolls one screen (frameKey ignores it on a page that is not cut)
  if (key === 'j' || key === 'ArrowDown') return { kind: 'move', by: 1 }
  if (key === 'k' || key === 'ArrowUp') return { kind: 'move', by: -1 }
  if (key === 'z') return { kind: 'fold' }
  if (key === 'o' && !CARD_PAGES.has(st.page)) return { kind: 'open' }
  if (st.page === 'review') {
    if (key === 'a') return { kind: 'kreview', verdict: 'approved' }
    if (key === 'x') return { kind: 'kreview', verdict: 'rejected' }
  }
  if (st.page === 'decide' || st.page === 'todo') {
    const pick = PICK_KEYS.indexOf(key as (typeof PICK_KEYS)[number])
    if (pick >= 0) return { kind: 'pick', index: pick }
    if (key === 'm' && st.page === 'decide') return { kind: 'note' }
  }
  if (st.page === 'decide') {
    if (key === 'u') return { kind: 'undo' }
    if (key === 'f') return { kind: 'fill' }
    if (key === 'g' && st.wide === true) return { kind: 'copy_url' } // console v5 wide band: g hands out the open card's URL
  }
  return { kind: 'none' }
}
