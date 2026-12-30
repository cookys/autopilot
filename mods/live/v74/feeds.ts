// v74/feeds.ts — PM status and decision list feeds for PageCtx.v74 (sub-task B). Impure CLI runners live in register.ts.
import { parsePmStatus, type DecideCard, type CardOption, type PmStatus } from './contract'
import type { DurableAwaiting } from '../model'
import { cellWidth, displayWidth } from '../../tux/width.ts'
import { awaitingSteps } from './awaiting-steps.ts' // the awaiting-card steps rule moved here pure (zero deps) so a bare `node` can load model.ts without feeds.ts's CLI deps
export { awaitingSteps }

export const PM_STATUS_ARGV = ['fleet', 'pm', 'status', '--json'] as const
export const DECIDE_LIST_ARGV = ['fleet', 'decision', 'list', '--json'] as const
export const ASKS_LIST_TAIL = ['list', '--answers', '--open', '--json'] as const
export const V74_FEED_TTL_MS = 30_000

export type CliRunner = (argv: readonly string[]) => Promise<{ exitCode: number; stdout: string; stderr: string }>
export type PmFeed = { status: () => PmStatus | null; fetchedMs: () => number | null; error: () => string | null; refresh: (run: CliRunner, nowMs: number, force?: boolean) => Promise<boolean> }
export type DecideFeed = { cards: () => DecideCard[] | null; fetchedMs: () => number | null; error: () => string | null; refresh: (run: CliRunner, nowMs: number, force?: boolean) => Promise<boolean> }
export type AskRow = { status: string; count: number; at: string; ask: string; answer: string | null }
export type AsksFeed = { rows: () => AskRow[] | null; fetchedMs: () => number | null; error: () => string | null; refresh: (run: CliRunner, argv: readonly string[], nowMs: number, force?: boolean) => Promise<boolean> }

const firstLine = (s: string): string => s.split('\n').map(l => l.trim()).find(l => l !== '') ?? ''
const exitError = (stderr: string, exitCode: number): string => {
  const line = firstLine(stderr)
  return (line !== '' ? line : 'exit') + '（rc=' + exitCode + '）'
}

// `fleet pm status` exits 3 when its list is cut (old finished tasks past the archive's cap: every run on a long-lived hub)
// and still prints the whole document, so that is a read. It also exits 3 when the courier did not answer and the rows are
// this host's own (the document then carries `warning` / `task_read`): those numbers are not the fleet's, so that is a failure.
const cutListOnly = (stdout: string): boolean => {
  try {
    const doc = JSON.parse(stdout) as Record<string, unknown>
    return doc.warning === undefined && doc.task_read === undefined
  } catch { return false }
}

// The courier list has no title field of its own (an older build showed the card's `kind` word, i.e. "decide"): the title falls back
// to the question, cut by code points to TITLE_MAX display columns (CJK = 2) plus '...'.
const TITLE_MAX = 40
export const cutTitle = (text: string): string => {
  if (displayWidth(text) <= TITLE_MAX) return text
  let out = ''
  let w = 0
  for (const ch of text) {
    const cw = cellWidth(ch.codePointAt(0)!)
    if (w + cw > TITLE_MAX - 3) break
    out += ch
    w += cw
  }
  return out + '...'
}

// fleet decision list and the open-decision.js store name the same card by id. The list wins on a clash: the list card keeps its place
// and its question/options, but takes the store card's title when the store has one (the store card, mapped from the durable entry,
// carries the real title the list lacks). A working list with no cards stays [] (not "no source").
export function mergeDecideCards(list: readonly DecideCard[] | null, store: readonly DecideCard[]): DecideCard[] | null {
  if (list === null && store.length === 0) return null
  const storeTitles = new Map<string, string>()
  const storeSteps = new Map<string, string[]>()
  const storeOpened = new Map<string, number>()
  for (const c of store) {
    if (c.id !== '' && c.title !== '') storeTitles.set(c.id, c.title)
    if (c.id !== '' && c.operator_steps !== undefined && c.operator_steps.length > 0) storeSteps.set(c.id, c.operator_steps)
    if (c.id !== '' && typeof c.openedAtMs === 'number' && Number.isFinite(c.openedAtMs)) storeOpened.set(c.id, c.openedAtMs)
  }
  const seen = new Set<string>()
  const out: DecideCard[] = []
  const push = (c: DecideCard, adoptStore: boolean): void => {
    if (c.id === '' || seen.has(c.id)) return
    seen.add(c.id)
    const title = adoptStore ? storeTitles.get(c.id) : undefined
    const steps = adoptStore && (c.operator_steps === undefined || c.operator_steps.length === 0) ? storeSteps.get(c.id) : undefined
    const opened = adoptStore ? storeOpened.get(c.id) : undefined
    if (title === undefined && steps === undefined && opened === undefined) { out.push(c); return }
    out.push({ ...c, ...(title !== undefined && title !== c.title ? { title } : {}), ...(steps !== undefined ? { operator_steps: steps } : {}), ...(opened !== undefined ? { openedAtMs: opened } : {}) })
  }
  for (const c of list ?? []) push(c, true)
  for (const c of store) push(c, false)
  return out
}

export function parseDecideList(json: string, nowMs?: number): DecideCard[] | null {
  let o: unknown
  try { o = JSON.parse(json) } catch { return null }
  if (typeof o !== 'object' || o === null || Array.isArray(o)) return null
  const rec = o as Record<string, unknown>
  if (rec.cards === undefined) return Object.keys(rec).length === 0 ? [] : null
  if (!Array.isArray(rec.cards)) return null
  const out: DecideCard[] = []
  for (const row of rec.cards) {
    if (typeof row !== 'object' || row === null) continue
    const rr = row as { card?: unknown; published_age_ms?: unknown }
    const c = rr.card
    if (typeof c !== 'object' || c === null) continue
    const card = c as Record<string, unknown>
    const id = typeof card.card_id === 'string' ? card.card_id : ''
    if (id === '') continue
    // The list has no title field: the card's title when it has one, else the question cut to TITLE_MAX display columns (never the `kind` word)
    const question = typeof card.question === 'string' ? card.question : ''
    const rawTitle = typeof card.title === 'string' && card.title !== '' ? card.title : question
    const title = rawTitle !== '' ? cutTitle(rawTitle) : id.slice(0, 8)
    const background = typeof card.background === 'string' ? card.background : null
    const options: CardOption[] = []
  const opts = card.options
    if (Array.isArray(opts)) {
      for (const op of opts) {
        if (typeof op !== 'object' || op === null) continue
        const q = op as Record<string, unknown>
        options.push({
          label: typeof q.label === 'string' ? q.label : '',
          detail: typeof q.description === 'string' ? q.description : '',
          recommended: card.recommendation === q.label,
        })
      }
    }
    const rec = typeof card.recommendation === 'string' ? card.recommendation : null
    if (options.length === 0 && Array.isArray(card.blocks)) {
      for (const b of card.blocks) {
        if (typeof b !== 'object' || b === null) continue
        const bl = b as Record<string, unknown>
        if (bl.type === 'options' && Array.isArray(bl.options)) {
          for (const op of bl.options) {
            if (typeof op !== 'object' || op === null) continue
            const q = op as Record<string, unknown>
            const label = typeof q.label === 'string' ? q.label : ''
            options.push({ label, detail: typeof q.description === 'string' ? q.description : '', recommended: rec === label })
          }
        }
      }
    }
    if (options.length === 0) continue
    // PM 01M8KBE3: the list entry may carry the card's operator steps; when absent, mergeDecideCards adopts them from the durable store.
    const steps = Array.isArray(card.operator_steps) ? (card.operator_steps as unknown[]).filter((s): s is string => typeof s === 'string' && s.trim() !== '') : undefined
    const ageRaw = typeof rr.published_age_ms === 'string' && rr.published_age_ms.trim() !== '' ? Number(rr.published_age_ms) : NaN
    const openedAtMs = nowMs !== undefined && Number.isFinite(nowMs) && Number.isFinite(ageRaw) ? nowMs - ageRaw : undefined
    const expiresRaw = typeof card.expires_at === 'string' ? Date.parse(card.expires_at) : NaN
    const expiresAtMs = Number.isFinite(expiresRaw) ? expiresRaw : undefined
    out.push({
      id, title, question, background, options,
      ...(steps !== undefined && steps.length > 0 ? { operator_steps: steps } : {}),
      ...(openedAtMs !== undefined ? { openedAtMs } : {}),
      ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
    })
  }
  return out
}

export function makePmFeed(ttlMs = V74_FEED_TTL_MS): PmFeed {
  let status: PmStatus | null = null
  let fetchedMs: number | null = null
  let triedMs: number | null = null
  let error: string | null = null
  let busy = false
  return {
    status: () => status,
    fetchedMs: () => fetchedMs,
    error: () => error,
    refresh: async (run, nowMs, force = false) => {
      if (busy) return false
      if (!force && triedMs !== null && nowMs - triedMs < ttlMs) return false
      busy = true
      triedMs = nowMs
      try {
        const r = await run(PM_STATUS_ARGV)
        const parsed = parsePmStatus(r.stdout)
        if (r.exitCode !== 0 && !(r.exitCode === 3 && parsed !== null && cutListOnly(r.stdout))) throw new Error(exitError(r.stderr, r.exitCode))
        if (parsed === null) throw new Error('invalid pm status json')
        status = parsed
        fetchedMs = nowMs
        error = null
      } catch (e) {
        // retain last successful status & fetchedMs so title/status row stay truthful
        error = firstLine(e instanceof Error ? e.message : String(e)) || 'failed'
      } finally {
        busy = false
      }
      return true
    },
  }
}

export function parseAsksJson(json: string): AskRow[] | null {
  let o: unknown
  try { o = JSON.parse(json) } catch { return null }
  if (!Array.isArray(o)) return null
  const out: AskRow[] = []
  for (const item of o) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return null
    const r = item as Record<string, unknown>
    if (typeof r.status !== 'string' || typeof r.at !== 'string' || typeof r.ask !== 'string') return null
    if (typeof r.count !== 'number' || !Number.isFinite(r.count)) return null
    if (r.answer !== null && typeof r.answer !== 'string') return null
    out.push({ status: r.status, count: r.count, at: r.at, ask: r.ask, answer: r.answer })
  }
  return out
}

export function makeAsksFeed(ttlMs = V74_FEED_TTL_MS): AsksFeed {
  let rows: AskRow[] | null = null
  let fetchedMs: number | null = null
  let triedMs: number | null = null
  let error: string | null = null
  let busy = false
  return {
    rows: () => rows,
    fetchedMs: () => fetchedMs,
    error: () => error,
    refresh: async (run, argv, nowMs, force = false) => {
      if (busy) return false
      if (!force && triedMs !== null && nowMs - triedMs < ttlMs) return false
      busy = true
      triedMs = nowMs
      try {
        const r = await run(argv)
        if (r.exitCode !== 0) throw new Error(exitError(r.stderr, r.exitCode))
        const parsed = parseAsksJson(r.stdout)
        if (parsed === null) throw new Error('invalid asks json')
        rows = parsed
        fetchedMs = nowMs
        error = null
      } catch (e) {
        // retain last successful rows & fetchedMs so title/status row stay truthful
        error = firstLine(e instanceof Error ? e.message : String(e)) || 'failed'
      } finally {
        busy = false
      }
      return true
    },
  }
}

// PM 01M8N4VP (2026-11-30): 等你動手 follows the store's status at every poll. The old module cache was written
// only by the band-box snapshot builder, so a card the store had closed (d-a3a6ec11, closed_at 02:34:03Z) lingered
// on the pane. `open-decision.js show --json` is the store's own view; the feed keeps the last good parse on failure.
// rc 19 (a card file is damaged) also carries `damaged[].file` in the JSON body: the feed keeps those names in their
// own field (`damaged`), never mixed into `error`, so the page can say which file is broken. rc 1 (no cards) is not damage.
export type AwaitingFeed = { rows: () => DurableAwaiting[] | null; damaged: () => string[] | null; reposRead: () => string[] | null; fetchedMs: () => number | null; error: () => string | null; refresh: (run: CliRunner, argv: readonly string[], nowMs: number, force?: boolean) => Promise<boolean> }

// The damaged card files the store named in a `show --json` body (`damaged[].file`), verbatim — the store emits the
// file's own name only (path.basename), and the page renders it verbatim; [] when the body carries none. Pure.
export function parseDamagedNames(json: string): string[] {
  let o: unknown
  try { o = JSON.parse(json) } catch { return [] }
  if (typeof o !== 'object' || o === null || Array.isArray(o)) return []
  const list = (o as { damaged?: unknown }).damaged
  if (!Array.isArray(list)) return []
  const out: string[] = []
  for (const d of list) {
    if (typeof d !== 'object' || d === null || Array.isArray(d)) continue
    const f = (d as { file?: unknown }).file
    if (typeof f === 'string' && f !== '') out.push(f)
  }
  return out
}

export function parseAwaitingJson(json: string): DurableAwaiting[] | null {
  let o: unknown
  try { o = JSON.parse(json) } catch { return null }
  if (o === null || typeof o !== 'object' || Array.isArray(o)) return null
  const list = (o as { decisions?: unknown }).decisions
  if (!Array.isArray(list)) return null
  const out: DurableAwaiting[] = []
  for (const item of list) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return null
    const r = item as Record<string, unknown>
    if (typeof r.status !== 'string' || r.status !== 'awaiting_operator_action') continue
    if (typeof r.id !== 'string' || r.id === '') return null
    if (typeof r.question !== 'string' || r.question.trim() === '') return null
    out.push({
      id: r.id,
      title: typeof r.title === 'string' ? r.title : null,
      question: r.question,
      operator_steps: awaitingSteps({ operator_steps: r.operator_steps, awaiting_operator: r.awaiting_operator, question: r.question }),
    })
  }
  return out
}

// The `repos_read` the store's show --json body carries at the top level (scripts/open-decision.js: the repo
// roots the read actually walked, in read order — the marker repo first when the session marker names one):
// what the panel printer's 讀的卡庫 line prints. A body without the field (an older store) reads as null. Pure.
export function parseReposRead(json: string): string[] | null {
  let o: unknown
  try { o = JSON.parse(json) } catch { return null }
  if (o === null || typeof o !== 'object' || Array.isArray(o)) return null
  const list = (o as { repos_read?: unknown }).repos_read
  if (!Array.isArray(list)) return null
  const out: string[] = []
  for (const item of list) {
    if (typeof item !== 'string' || item.trim() === '') return null
    out.push(item)
  }
  return out
}

// The argv the 等你動手 feed reads with: the store bin override (tests pin it through
// AUTOPILOT_DECIDE_STORE_BIN) wins, otherwise the plugin tree's own open-decision.js. The panel
// printer (scripts/panel-print.js) calls this too, so a print and the panel read the same store
// the same way. Pure.
export function awaitingArgv(bin: string | undefined, root: string): readonly string[] {
  const script = typeof bin === 'string' && bin.trim() !== '' ? bin.trim() : root + '/scripts/open-decision.js'
  return ['node', script, 'show', '--json']
}

export function makeAwaitingFeed(ttlMs = V74_FEED_TTL_MS): AwaitingFeed {
  let rows: DurableAwaiting[] | null = null
  let damaged: string[] | null = null
  let reposRead: string[] | null = null
  let fetchedMs: number | null = null
  let triedMs: number | null = null
  let error: string | null = null
  let busy = false
  return {
    rows: () => rows,
    damaged: () => damaged,
    reposRead: () => reposRead,
    fetchedMs: () => fetchedMs,
    error: () => error,
    refresh: async (run, argv, nowMs, force = false) => {
      if (busy) return false
      if (!force && triedMs !== null && nowMs - triedMs < ttlMs) return false
      busy = true
      triedMs = nowMs
      try {
        const r = await run(argv)
        // A clean read of an empty store is `show --json` rc 1 with BOTH streams empty: `show` prints nothing
        // (not even the text `no open decision`) and writes no stderr when --json is given (scripts/open-decision.js,
        // `if (!args.json) process.stdout.write(...)`), and reportDamaged writes nothing when nothing is damaged.
        // That is distinguishable from every real failure — a missing executable throws, a timeout throws, a bad
        // parse keeps its message on stderr — so rc 1 + empty stdout + empty stderr means zero live cards: clear the
        // rows and fetchedMs instead of pinning the last card on the pane forever. Any rc 1 that carries output, or
        // any other rc, is a failure and keeps the last good rows.
        if (r.exitCode === 1 && r.stdout.trim() === '' && r.stderr.trim() === '') {
          rows = []
          fetchedMs = nowMs
          damaged = null
          reposRead = null
          error = null
          return true
        }
        // rc 19 = a card file is damaged, but stdout still carries every good card: parse it as a success and
        // keep the first stderr line in error, instead of pinning the pane to stale rows forever.
        if (r.exitCode !== 0 && r.exitCode !== 19) {
          // rc 1 (no cards) means the store read every file: the damage report clears here, before the throw —
          // a file moved away or fixed must not pin the notice. Any other failure (timeout, rc 2, …) keeps it.
          if (r.exitCode === 1) damaged = null
          throw new Error(exitError(r.stderr, r.exitCode))
        }
        const parsed = parseAwaitingJson(r.stdout)
        if (parsed === null) throw new Error('invalid awaiting json')
        rows = parsed
        fetchedMs = nowMs
        reposRead = parseReposRead(r.stdout)
        error = r.exitCode === 19 ? (firstLine(r.stderr) || 'card file damaged') : null
        // rc 19: name the broken files in their own field; a clean read (rc 0) clears it. rc 1 (no cards) is not damage.
        damaged = r.exitCode === 19 ? parseDamagedNames(r.stdout) : []
      } catch (e) {
        // retain last successful rows & fetchedMs so the 等你動手 block stays truthful
        error = firstLine(e instanceof Error ? e.message : String(e)) || 'failed'
      } finally {
        busy = false
      }
      return true
    },
  }
}

export function makeDecideFeed(ttlMs = V74_FEED_TTL_MS): DecideFeed {
  let cards: DecideCard[] | null = null
  let fetchedMs: number | null = null
  let triedMs: number | null = null
  let error: string | null = null
  let busy = false
  return {
    cards: () => cards,
    fetchedMs: () => fetchedMs,
    error: () => error,
    refresh: async (run, nowMs, force = false) => {
      if (busy) return false
      if (!force && triedMs !== null && nowMs - triedMs < ttlMs) return false
      busy = true
      triedMs = nowMs
      try {
        const r = await run(DECIDE_LIST_ARGV)
        if (r.exitCode !== 0) throw new Error(exitError(r.stderr, r.exitCode))
        const parsed = parseDecideList(r.stdout, nowMs)
        if (parsed === null) throw new Error('invalid decision list json')
        cards = parsed
        fetchedMs = nowMs
        error = null
      } catch (e) {
        // retain last successful cards & fetchedMs so title/status row stay truthful
        error = firstLine(e instanceof Error ? e.message : String(e)) || 'failed'
      } finally {
        busy = false
      }
      return true
    },
  }
}

// ---- knowledge-review candidates (審查 候選教訓, fleet 01M8ARXSD4): the same store the knowledge-review.js CLI reads, through the injected runner ----
export const KR_LIST_TAIL = ['list', '--json', '--status', 'pending'] as const
export type KReviewFeed = { rows: () => KReviewCandidate[] | null; fetchedMs: () => number | null; error: () => string | null; refresh: (run: CliRunner, argv: readonly string[], nowMs: number, force?: boolean) => Promise<boolean>; fail: (message: string) => void }

// Trust boundary: the list comes from another program. Wrong shape (not an array of {key, topic, ...}) answers null (source broken), never [] — an empty list is a
// parsed success, a broken one is not.
export function parseKReviewList(json: string): KReviewCandidate[] | null {
  let o: unknown
  try { o = JSON.parse(json) } catch { return null }
  if (!Array.isArray(o)) return null
  const out: KReviewCandidate[] = []
  for (const item of o) {
    if (typeof item !== 'object' || item === null) return null
    const r = item as Record<string, unknown>
    if (typeof r.key !== 'string' || r.key === '' || typeof r.topic !== 'string' || typeof r.status !== 'string') return null
    if (!/^(?!-)[\w.:-]+$/.test(r.key)) return null // a leading '-' would read as a CLI flag (krDecideArgv passes the key verbatim)
    const str = (v: unknown): string => (typeof v === 'string' ? v : '')
    const count = typeof r.count === 'number' && Number.isFinite(r.count) ? r.count : 0
    out.push({ key: r.key, topic: r.topic, pitfall: str(r.pitfall_type), solution: str(r.solution_type), tool: str(r.tool), repo: str(r.repo), count })
  }
  return out
}

export function makeKReviewFeed(ttlMs = V74_FEED_TTL_MS): KReviewFeed {
  let rows: KReviewCandidate[] | null = null
  let fetchedMs: number | null = null
  let triedMs: number | null = null
  let error: string | null = null
  let busy = false
  return {
    rows: () => rows,
    fetchedMs: () => fetchedMs,
    error: () => error,
    fail: (message: string) => { error = firstLine(message) || 'failed' },
    refresh: async (run, argv, nowMs, force = false) => {
      if (busy) return false
      if (!force && triedMs !== null && nowMs - triedMs < ttlMs) return false
      busy = true
      triedMs = nowMs
      try {
        const r = await run(argv)
        if (r.exitCode !== 0) throw new Error(exitError(r.stderr, r.exitCode))
        const parsed = parseKReviewList(r.stdout)
        if (parsed === null) throw new Error('invalid knowledge-review list json')
        rows = parsed
        fetchedMs = nowMs
        error = null
      } catch (e) {
        // retain last successful rows & fetchedMs so title/status row stay truthful
        error = firstLine(e instanceof Error ? e.message : String(e)) || 'failed'
      } finally {
        busy = false
      }
      return true
    },
  }
}
