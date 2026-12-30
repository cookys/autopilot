// mods/live/types/index.d.ts — the live mod's $.state contract (named by "types" in .claude-plugin/plugin.json; checked by `claude plugin validate`).
// `decide` is what the owner picked and typed on the 待決 tab, by decision id, and which questions were already sent to the session:
//   picks  decision id -> index of the chosen option
//   notes  decision id -> the text typed in its note / reply field
//   sent   decision id -> clock ms the answer was submitted (the card says "sent" until the id leaves the decisions file)
//   hold   decision id -> clock ms its undo window ends (send pressed, nothing sent yet)
//   unsent decision id -> clock ms a send that did not go out was taken back (refused post, failed claim, or a leftover read from the store on the next start)
//   claiming decision id -> clock ms the courier claim of its send is in flight (shown 送出中, never 已送出)
//   fixing decision id -> clock ms a sent card was reopened with 改答案 to correct
//   dismissed decision id -> clock ms a step / 給你看 card was dismissed from the pane
//   pending  the frozen sends (DecideJob in mods/live/model.ts): one per card pressed send on, from the countdown through the send
//   clean  residue worktree path -> what the 殘留 tab's cleanup button reported (ok, or the reason it was kept)
//   answeredFirst decision id -> { answer, pick } another session answered first (answer null = unreadable)
// mods/live/model.ts `DecideState` is the same shape; keep the two equal.
export type LiveDecideJob = {
  id: string
  seq: number
  title: string
  card: { id: string; title: string | null; question: string; background: string | null; options: { label: string; description: string }[] } & Record<string, unknown>
  answer: { option: string; freeText?: string } | { freeText: string }
  entry: 'page' | 'v74'
  correction: boolean
  until: number
  stage: 'holding' | 'sending' | 'unsent'
  answerId?: string | null
  error?: string
  taken?: boolean
  winner?: string
}
export type LiveDecideState = {
  picks: Record<string, number>
  notes: Record<string, string>
  sent: Record<string, number>
  hold?: Record<string, number>
  unsent?: Record<string, number>
  claiming?: Record<string, number>
  fixing?: Record<string, number>
  dismissed?: Record<string, number>
  pending?: LiveDecideJob[]
  clean?: Record<string, { ok: boolean; note: string }>
  answeredFirst?: Record<string, { answer: string | null; pick: number | null }>
}

// One timed model request (mods/live/speed.ts `Step`); the list keeps the last 200 under the shape tag `steps-2`.
export type LiveStep = {
  at: number
  model: string
  isSubagent: boolean
  ttftMs: number | null
  decodeMs: number | null
  outTokens: number
  tps: number | null
}

// The fleet summary (PM G33a; mods/live/fleet.ts `FleetSummary`, keep the two equal): what codeforge's forge-stats band reads. `v` is 1; a reader that sees another
// value draws nothing. `totals` is null when the last fetch failed — unreadable is not zero, draw the error. Counts per state the Fleet tab draws: needYou ⏶,
// failed ✗, stuck ⊘, running ◉, waiting ⋯. `title` is at most 200 characters, ending in `…` when cut.
export type LiveFleetCounts = { needYou: number; failed: number; stuck: number; running: number; waiting: number }
export type LiveFleetSummary = {
  v: 1
  fetchedMs: number | null
  error: string | null
  capped: number
  totals: LiveFleetCounts | null
  lanes: ({ lane: string; host: string } & LiveFleetCounts)[]
  topStuck: { lane: string; host: string; title: string; ageMs: number | null; rule: 'unaccepted' | 'quiet' | 'hub' } | null
}

// `panel_open_at_ms`: clock ms of the last draw of the O4 shell (band.tsx Shell), written at most every 15 s while it is on screen. codeforge's forge-stats reads it: within a minute of now it
// keeps the quota mirror and its `forge-stats.panel` current. 0 until the shell was first drawn.

// `live_pane_open`: 1 when the person last left the pane open, else 0 (mods/live/register.ts PANE_OPEN).
// `live_prompt_draft_stash`: prompt text and cursor parked while the wide pane holds the keyboard (mods/live/register.ts PROMPT_DRAFT_STASH).
// `v74_nav`: the 待決 card cursor / picks / notes the v7.4 pane restores (mods/live/register.ts V74_NAV).
export type LivePromptDraftStash = { text: string; cursor: number }
export type LiveV74Nav = { cursor: number; picks: Record<string, number>; notes: Record<string, string>; noteMode: boolean }

declare module 'claude-code' {
  interface PluginState {
    autopilot: { decide: LiveDecideState; steps: Shaped<LiveStep[]>; fleet: LiveFleetSummary; panel_open_at_ms: number; live_pane_open: number; live_prompt_draft_stash: LivePromptDraftStash | null; v74_nav: LiveV74Nav }
  }
}
