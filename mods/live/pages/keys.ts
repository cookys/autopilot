// mods/live/pages/keys.ts — the pane's ONE key table (plan r2 §3.2, v7.4 B): digits, Esc, Enter and the 待決 note mode are decided here and nowhere else; register.ts calls routeKey.
// Pure. The state is host facts: which page shows, whether the pane (not the prompt box) holds the keyboard, whether a Button has focus, whether the note mode is on.
// 'pass' hands the key back to Claude Code (Esc interrupts the turn there); 'button' means the host's focused Button takes this Enter and the pane does nothing else with it.
import { PET_KEY, PICK_KEYS, V74_KEY, V74_PAGES } from '../v74/contract'

// Fleet 01M9X56WY2 (2026-12-15): the 待決 page's 待決/我問 tab switch. `t` is free on 待決 (a/b/c/d pick, e/f/m/u are bound,
// j/k scroll the card, Tab already cycles the pages); the reducer only honours it at >= 160 columns (the two-column layout).
export const DECIDE_TAB_KEY = 't'

export type KeyState = { page: string; paneFocus: boolean; focusedButton: boolean; textMode: boolean; armed?: boolean; bgOpen?: boolean; compactExpanded?: boolean; wide?: boolean; askFocus?: boolean; askExpanded?: boolean; merged?: boolean }
export type KeyAction =
  | { kind: 'page'; to: string } | { kind: 'close' } | { kind: 'pass' } | { kind: 'button' } | { kind: 'submit' } | { kind: 'confirm' } | { kind: 'disarm' }
  | { kind: 'pick'; index: number } | { kind: 'text'; ch: string } | { kind: 'text_save' } | { kind: 'text_cancel' }
  | { kind: 'note' } | { kind: 'undo' } | { kind: 'prev' } | { kind: 'next' } | { kind: 'fill' }
  | { kind: 'move'; by: 1 | -1 } | { kind: 'cursor'; at: number } | { kind: 'fold' } | { kind: 'open' } | { kind: 'none' }
  | { kind: 'scroll'; by: 1 | -1; page: boolean } | { kind: 'style' } | { kind: 'expand' } | { kind: 'toggle_expand' } | { kind: 'toggle_ctx' } | { kind: 'copy_url' }
  | { kind: 'ask_move'; by: 1 | -1 } | { kind: 'ask_expand' } | { kind: 'decide_tab' }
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
  // Fleet 01M9X56WY2 (review F1): the 我問 pane owns j/k / Enter / Esc only while the merged 待決/我問 column is drawn
  // (st.merged, set by the caller from isMergedLayout). When the last ask expires and no card waits, the column is gone and the
  // stored 我問 focus is ignored — never cleared — so j/k / Enter fall through to the cards as usual.
  const askOn = st.page === 'decide' && st.askFocus === true && st.merged !== false
  if (key === 'Escape') return askOn && st.askExpanded === true ? { kind: 'ask_expand' } : st.page === 'decide' && (st.bgOpen === true || st.compactExpanded === true) ? { kind: 'expand' } : st.armed === true && st.page === 'decide' ? { kind: 'disarm' } : { kind: 'close' }
  if (key === 'Tab' && st.wide === true) { const at = (V74_PAGES as readonly string[]).indexOf(st.page); return { kind: 'page', to: V74_PAGES[(at + 1) % V74_PAGES.length] } } // console v5 wide band: Tab cycles 1 -> 9 -> 1
  if (key === 'e' && st.wide === true && st.page !== 'decide') return { kind: 'toggle_ctx' } // console v5 wide pane: e opens / folds the context (來龍去脈); 待決 keeps its own e
  if (key === 'w') return { kind: 'toggle_expand' }
  // B120: 待決 Enter sends (framed host delivers Enter to the focused submit Button; this is the wide band). A focused Button still owns Enter. askFocus (and only while merged) keeps ask_expand. textMode already returned above.
  if (key === 'Enter') return st.focusedButton ? { kind: 'button' } : askOn ? { kind: 'ask_expand' } : st.page === 'decide' ? { kind: 'submit' } : { kind: 'fold' }
  if (askOn) {
    if (key === 'ArrowUp' || key === 'k') return { kind: 'ask_move', by: -1 }
    if (key === 'ArrowDown' || key === 'j') return { kind: 'ask_move', by: 1 }
  }
  // Removed on 待決 (PM 01M8M8EV / B120): p/n and h/l duplicated j/k, v was the single-card toggle, s/y/x were the two-step preview. p stays the pet page key on every other page.
  if (st.page === 'decide' && (key === 'p' || key === 'n' || key === 'v' || key === 's' || key === 'y' || key === 'x' || key === 'h' || key === 'l')) return { kind: 'none' }
  if (st.page === 'decide') {
    if (key === DECIDE_TAB_KEY) return { kind: 'decide_tab' } // Fleet 01M9X56WY2: 待決/我問 tab (the reducer honours it only at >= 160 columns)
    if (key === 'e') return { kind: 'expand' }
    if (key === 'ArrowUp' || key === 'ArrowDown' || key === 'PageUp' || key === 'PageDown') return { kind: 'scroll', by: key === 'ArrowUp' || key === 'PageUp' ? -1 : 1, page: key.startsWith('Page') }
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
