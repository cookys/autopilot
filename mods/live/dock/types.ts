// mods/live/dock/types.ts - 01MB34RQ: the seam between the docked panel's BASE (keyboard, focus, data, pane open / close, tabs, send states, drafts) and its DRAWING.
// A drawing (DockPainter) takes plain data (DockView) and a size, and answers cells plus the actions bound to them. It reads no file, calls no fleet, changes no state.
// A new design is a new painter file plus its line in painter.ts; nothing else changes. Every time is in ms; `null` = the source did not say (never a guess, never a placeholder word).

export type DockPage = string // page id: now, decide, ask, dispatch, review, spend, hygiene, fleet, todo, help, pet

export type DockTab = {
  key: string // the hotkey (1-9, t, 0); the base binds it
  id: DockPage // what { type: 'page' } takes
  current: boolean // the page being shown
}

export type DockNeeds = {
  cardId: string // the card the status line names
  question: string // its question, as the card store holds it
  hasRecommendation: boolean // one of its options is the suggested one
}

export type DockStatus = {
  needs: DockNeeds | null // what waits on the operator; null = nothing, or the source is not read
  lines: { stalled: number | null; running: number | null; failed: number | null; waiting: number | null } // fleet line counts
  linesAgeMs: number | null // age of those counts
  pendingCount: number | null // open decision cards
  sourceKind: 'dev' | 'cache' | 'unknown' | null // where the running plugin was loaded from
  sourceFlags: number | null // things in that load that need a person
  qc: 'alert' | 'ok' | 'none' // local check before push: owed, fine, never published
  tps: number | null // last measured output tokens per second
  speedHistory: readonly number[] // the last few measured speeds, oldest first ([] = none)
}

export type DockWaiting = {
  taskId: string
  title: string
  owner: string | null // the seat that holds the task
  who: string | null // whom it waits on, only as the task says it
  what: string | null // what it waits for, only as the task says it
  etaMs: number | null // next evidence due minus now (negative = overdue); null = the task has no time
  progress: string | null // the last progress note
  progressAgeMs: number | null // its age
}

export type DockProject = {
  name: string
  mark: 'fail' | 'parked' | 'ok' | 'unknown'
  stuck: number | null
  overdue: number | null
  running: number | null
  waiting: number | null
}

export type DockNow = {
  ageMs: number | null // age of the fleet read
  readFailed: boolean // the last fleet read failed; the numbers below may be missing or old
  projects: readonly DockProject[] // failing ones first
  waiting: readonly DockWaiting[] // one per task that waits
  session: { elapsedMs: number | null; contextPct: number | null }
  push: { owed: boolean; range: string | null; protectedFiles: number | null } | null // null = not published
  decidedForYou: readonly { text: string; ageMs: number | null }[] // decisions taken without asking
}

export type DockCardStatus = 'open' | 'countdown' | 'sending' | 'sent' | 'failed'

export type DockOption = {
  letter: string // the key that picks it (the base binds it); '' past the fifth
  label: string
  detail: string
  recommended: boolean
  picked: boolean
}

export type DockCard = {
  id: string
  title: string
  question: string
  background: string | null
  options: readonly DockOption[]
  note: string // the saved note, '' = none
  status: DockCardStatus
  failure: string | null // status failed: one plain sentence
  secondsLeft: number | null // status countdown
}

export type DockSendItem = {
  id: string
  title: string
  choice: string | null // the option that will go out; null = note only
  note: string | null // the note that will go out
}

export type DockResult = {
  id: string
  title: string
  choice: string | null
  note: string | null
  status: Exclude<DockCardStatus, 'open'>
  failure: string | null
  secondsLeft: number | null
}

export type DockDecide = {
  ageMs: number | null // age of the card list
  readFailed: boolean // the card list could not be read
  cards: readonly DockCard[] | null // null = never read
  cursor: number // index of the card the keys act on
  noteOpen: boolean // the note input is up
  noteDraft: string // what is typed in it
  noteSink: string | null // m on a card that takes no note: the line the base shows beside its typing field (the base draws both)
  backgroundOpen: boolean // e: the person asked for the whole background
  willSend: readonly DockSendItem[] // exactly what a send press freezes now; a card not listed here is not sent
  results: readonly DockResult[] // every card that was sent off: counting down, sending, sent, failed (listed or gone from the list)
}

export type DockView = {
  nowMs: number
  page: DockPage
  tabs: readonly DockTab[]
  keyboardHeld: boolean // keys go to the panel
  scroll: number // rows the body is scrolled down (the base owns it)
  status: DockStatus
  now: DockNow
  decide: DockDecide
}

export type DockSize = { cols: number; rows: number } // what the host gives the pane (209x51 terminal: 93 x 44)

export type DockAction =
  | { type: 'pick'; index: number } // option of the cursor card
  | { type: 'card'; at: number } // move the cursor to a card
  | { type: 'note' } // open the note input
  | { type: 'send' } // send the picked cards
  | { type: 'undo' } // take a counting-down send back
  | { type: 'page'; page: DockPage } // switch tab
  | { type: 'collapse' } // open / fold the panel

export type DockSpan = {
  text: string // drawn as it is, in the order of the row
  fg?: string // a theme key, '#rrggbb' or 'rgb(r,g,b)'; absent = the terminal's text colour
  bg?: string // same forms; absent = none
  bold?: boolean
  dim?: boolean
  inverse?: boolean
  action?: DockAction // a click on this span does it
}

export type DockFrame = {
  rows: readonly (readonly DockSpan[])[] // one entry per terminal row, top first
  inputRow?: number // where the note input (or the sink field) replaces a row while noteOpen or noteSink; absent = below the last row
  scrollMax?: number // the largest useful `view.scroll`
  keys?: readonly { key: string; action: DockAction }[] // extra keys beyond the base's own set
}

export type DockPainter = {
  paint: (view: DockView, size: DockSize) => DockFrame | null // null = leave this page to the built-in drawing
  paintFolded?: (view: DockView, size: DockSize) => DockFrame | null // the one-row band while the panel is folded (clicks only; the base keeps the built-in row's keys bound)
}
