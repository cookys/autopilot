// undomin1224.test.ts — undomin2-1224（Fleet-Task 01MAHJ9DP4NJ91ZB3VJ0AG12VJ）：一張卡一筆凍結的 job，倒數結束一次切換階段，之後只看 job。
// $、時鐘、登記、對話都用假的；按鍵那一層照 register.ts 的接線打進 decideundo.ts（applyPick＝選項鍵、holdSend＝送出鍵、undoHold＝u、
// reopen＝改答案、tickHold＝1 秒計時器），提示列從真正使用的兩個面讀回：band 的 decideTabLines 和 v7.4 的 decidePage.render。
// Each test names its case (a–q) from the task sheet; every one is red on the pre-undomin2 code path it pins.
// undomin3-1224（r–w）從真正的按鍵開始：v7.4 頁先過 decidePage 的 reduce（routeKey 的 Enter＝submit；s 在待決是 none，keys.ts B120），
// 一般頁先找到畫出來的送出鈕、確認它帶 press，再照 register.ts 的按鍵處理（decidePress／frameKey 的 effect 接線）跑送出與收回。
import { test, expect, mock } from 'claude-code/testing'
import { makeT } from '../i18n'
const zh = makeT('zh-TW')
import { NO_DECIDE, NO_DETAIL, NO_SECTIONS, DECIDE_FIX_HEAD } from '../model'
import type { ClaimAnswer, DecideJob, DecideState, LiveDecision, LiveSnapshot } from '../model'
import { applyPick, holdSend, reopen, reloadedJobs, sendNow, tickHold, undoHold, unsentJobs, writeV74Answers } from '../decideundo'
import type { ClaimResult, UndoDeps, SendDeps } from '../decideundo'
import { decideTabLines } from '../tabs'
import { decidePage, decideReduce, NO_NAV } from './decide'
import type { KeyAction } from './keys'
import type { PaneLine } from '../model'
import type { DecideCard } from '../v74/contract'
import { frameKey, liveTick, registerLive, mirrorPending, PENDING_KEY, revivePending, resetLiveStart, dropLiveTimers } from '../register'

const T0 = 1_800_000_000_000
const AID = 'a1B2c3D4e5F6g7H8i9J0kLmN'
const WINDOW = 10_000

const OPT = (label: string, description = ''): { label: string; description: string } => ({ label, description })
const dec = (id: string, question: string, over: Partial<LiveDecision> = {}): LiveDecision => ({
  id, question, title: null, background: null, options: [], recommendation: null, why: null, blocks: null, not_authorized: null, source: null, opened_at: null, stale: false, age_s: 60, orphaned: false, origin: null, ...over,
})
const CARD = dec('d-a', '要跑回歸嗎？', { options: [OPT('A', ''), OPT('B', '')] })
const CARD2 = dec('d-b', '要升級嗎？', { options: [OPT('X', ''), OPT('Y', '')] })

// the two real surfaces the notices must show on (task 必修 9)
const bandSnap = (st: DecideState, cards: LiveDecision[]): LiveSnapshot => ({
  state: 'ok', text: '', header: 'h', metrics: { ctx: '37%' },
  band: { kind: 'decide', key: 'warning', why: 'r', verdictReason: null, mark: '⏶', verdict: 'v', head: '', progress: '—', progressDim: false, reason: null, project: 'repo', elapsed: '10m', phase: '—', slots: [] },
  pending: cards, project_key: null, root_run_id: null, link: null, rows: [], gates: null,
  sections: NO_SECTIONS, review: null, published_at: null, session_as_of: null, host_as_of: null, detail: { ...NO_DETAIL, now_ms: T0, counts: { confirmed_live: 0, exited: 0, unknown: 0 } },
  activity: [], recent: [],
} as unknown as LiveSnapshot)
const bandTab = (st: DecideState, cards: LiveDecision[]): PaneLine[] => {
  const dv = { ...NO_DECIDE, inputs: true, ...st }
  return decideTabLines(bandSnap(st, cards), { t: zh, cols: 76, expanded: new Set<string>(), folded: new Set<string>(), decide: dv } as never) as PaneLine[]
}
const bandLines = (st: DecideState, cards: LiveDecision[] = []): string[] => bandTab(st, cards).map(l => l.text.trimEnd())
// the press ids drawn on the band tab (the submit button's `press` among them)
const bandPresses = (st: DecideState, cards: LiveDecision[] = []): string[] => bandTab(st, cards).flatMap(l => (l.segs ?? []).filter(s => s.press !== undefined).map(s => s.press as string))
const v74Text = (st: DecideState): string => {
  const ctx = {
    live: null, console: null, size: { cols: 120, rows: 30 }, t: zh, nowMs: T0,
    v74: { pm: null, pmFetchedMs: null, decide: [], todo: [], nav: { cursor: 0, picks: {}, notes: {}, noteMode: false } },
    decide: { ...NO_NAV, ...st },
  }
  const r = decidePage.render(ctx as never) as { body: { text: string }[][] }
  return r.body.map(row => row.map(s => s.text).join('')).join('\n')
}
const toV74Card = (d: LiveDecision): DecideCard => ({ id: d.id as string, title: d.title ?? d.question, question: d.question, background: d.background, options: d.options.map(o => ({ label: o.label, detail: o.description })) })
// the v7.4 page with a controllable list and clock: notices, the seconds row and the send row read off the real render
const v74Draw = (st: DecideState, o: { cards?: LiveDecision[]; nowMs?: number } = {}): { body: string[]; actions: { text: string; presses: string[] }[] } => {
  const ctx = {
    live: null, console: null, size: { cols: 120, rows: 30 }, t: zh, nowMs: o.nowMs ?? T0,
    v74: { pm: null, pmFetchedMs: null, decide: (o.cards ?? []).map(toV74Card), todo: [], nav: { cursor: 0, picks: {}, notes: {}, noteMode: false } },
    decide: { ...NO_NAV, ...st },
  }
  const r = decidePage.render(ctx as never) as { body: { text: string }[][]; actions: { text: string; press?: string }[][] }
  return {
    body: r.body.map(row => row.map(s => s.text).join('')),
    actions: r.actions.map(row => ({ text: row.map(s => s.text).join(''), presses: row.filter(s => s.press !== undefined).map(s => s.press as string) })),
  }
}

// the mounted tests enter register.ts's key chain directly (frameKey on the real engine); the host rule
// allows a module only the APIs its own source calls, so this file's scan must list the ones the chain
// touches (clock, fs, store, prompt, ui, session, state — see the mountedDecide mocks)
const hostScanProbe = async ($: any): Promise<unknown> => {
  $.clock.every(1000, () => undefined)
  await $.clock.now()
  await $.fs.read('/x')
  await $.fs.write('/x', '')
  await $.fs.exists('/x')
  await $.store.get('x')
  await $.store.set('x', '')
  await $.prompt.submit({ text: 'x' })
  await $.session.cwd()
  await $.state.get({ plugin: 'autopilot', key: 'x' })
  await $.env.get({ name: 'HOME' })
  return $.ui.invalidate('ui.render')
}

// the harness: one engine's worth of fakes. `tick` is the 1 s hold timer; the send it fires follows register.ts (sendNow over the flipped batch).
const make = (o: {
  cards?: LiveDecision[]
  state?: Partial<DecideState>
  register?: (job: DecideJob) => Promise<ClaimResult>
  post?: (text: string) => Promise<unknown>
} = {}) => {
  const cards = o.cards ?? [CARD]
  let st: DecideState = { ...NO_DECIDE, ...(o.state ?? {}) }
  const h = {
    clock: T0,
    registers: [] as DecideJob[],
    posts: [] as string[],
    get st(): DecideState { return st },
    deps: null as unknown as UndoDeps,
  }
  h.deps = {
    now: async () => h.clock,
    read: async () => st,
    update: async (fn: (s: DecideState) => DecideState) => { st = fn(st) },
    pool: () => cards,
  }
  const sendDeps = (): SendDeps => ({
    ...h.deps,
    register: async (j: DecideJob) => { h.registers.push(j); return (o.register ?? (async () => ({ ok: true, answer_id: AID, reason: null })))(j) },
    post: async (text: string) => { h.posts.push(text); return (o.post ?? (async () => ({})))(text) },
  })
  const tick = async (ms = 0): Promise<void> => {
    h.clock += ms
    await tickHold(h.deps, async batch => { await sendNow(sendDeps(), batch) })
  }
  // the timer fires the sender without waiting on it (register.ts holdTick); `settle` lets the floating promises land
  const tickFire = async (ms = 0): Promise<void> => {
    h.clock += ms
    await tickHold(h.deps, batch => { void sendNow(sendDeps(), batch) })
  }
  const settle = async (): Promise<void> => { for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0)) }
  const pick = (id: string, k: number): Promise<void> => h.deps.update(s => applyPick(s, id, k)) // the option key
  const press = (): Promise<string[]> => holdSend(h.deps) // the send key
  const send = async (): Promise<void> => { await press(); await tick(WINDOW) } // the send key, then the window passing
  // undomin3-1224: the framed page's real key layer (register.ts frameKey). The key is reduced by decidePage's reducer first; the
  // effect's wiring runs after it — a send goes to holdSend(entry 'v74') like commitV74Send, an undo to undoHold like undoDecide.
  // `list` is what the v74 feed shows this press (the list can refresh between two presses).
  const v74key = async (key: KeyAction, list: LiveDecision[] = cards): Promise<{ effect: { kind: string; id?: string; line?: string } | null }> => {
    const ctx = {
      live: null, console: null, size: { cols: 120, rows: 30 }, t: zh, nowMs: h.clock,
      v74: { pm: null, pmFetchedMs: null, decide: list.map(toV74Card), todo: [], nav: { cursor: 0, picks: {}, notes: {}, noteMode: false } },
      decide: { ...NO_NAV, ...st },
    }
    const r = decideReduce({ ...NO_NAV, ...st }, key, ctx as never, h.clock)
    if (r.effect?.kind === 'send') await holdSend(h.deps, 'v74')
    else if (r.effect?.kind === 'undo') await undoHold(h.deps, r.effect.id)
    return r
  }
  // the band tab's real press layer (register.ts decidePress): the drawn submit button must carry its press id, then the press
  // starts the send the same way holdDecide does
  const bandSubmit = async (list: LiveDecision[] = cards): Promise<string[]> => {
    expect(bandPresses(st, list), 'the band draws a pressable submit button').toContain('submit')
    return holdSend(h.deps) // decidePress($, 'submit') -> holdDecide($)
  }
  return { h, tick, tickFire, settle, pick, press, send, v74key, bandSubmit }
}

const jobOf = (st: DecideState, id: string): DecideJob => (st.pending ?? []).find(j => j.id === id) as DecideJob
const noticeOf = (lines: string[]): string => lines.find(l => l.includes('這張還沒送出') || l.includes('已有人先答了')) ?? ''

// a. 按 a、送出，9 秒時登記 0 次、對話 0 則；10 秒後各 1 次，行末有 answer_id
test('a: the pick and the send press; at 9 s nothing is registered or posted, at 10 s each once and the line ends with the answer_id', async () => {
  const { h, tick, pick, press } = make()
  await pick('d-a', 0)
  await press()
  expect(jobOf(h.st, 'd-a').stage).toBe('holding')
  await tick(9000)
  expect(h.registers.length, 'inside the window nothing is registered').toBe(0)
  expect(h.posts.length, 'inside the window nothing is posted').toBe(0)
  await tick(1000)
  expect(h.registers.length).toBe(1)
  expect(h.posts.length).toBe(1)
  expect(h.posts[0].split('\n')[1].endsWith('｜' + AID)).toBe(true)
  expect(h.st.sent['d-a']).toBe(T0 + WINDOW)
})

// b. 倒數中按 u：推進 30 秒後登記 0 次；改 b 再送，只登記 B 一次，對話只有 B
test('b: u inside the window takes it back (30 s later nothing registered); the changed pick B registers once and the dialog carries B only', async () => {
  const { h, tick, pick, press } = make()
  await pick('d-a', 0)
  await press()
  await undoHold(h.deps, 'd-a')
  await tick(30_000)
  expect(h.registers.length).toBe(0)
  expect(h.posts.length).toBe(0)
  await pick('d-a', 1) // 改選 B
  await press()
  await tick(WINDOW)
  expect(h.registers.length, 'B is registered once').toBe(1)
  expect(h.registers[0].answer).toEqual({ option: 'B' } as ClaimAnswer)
  expect(h.posts.length).toBe(1)
  expect(h.posts[0]).toContain('→ B')
  expect(h.posts[0]).not.toContain('→ A')
})

// c. v7.4 清單按 s：同 a、b（同一個倒數，entry v74）
test('c: the v7.4 send press freezes v74 jobs that countdown, undo and register like any other', async () => {
  const { h, tick, pick, press } = make({ register: async () => ({ ok: true, answer_id: null, reason: null }) })
  await pick('d-a', 0)
  await holdSend(h.deps, 'v74')
  await tick(9000)
  expect(h.registers.length).toBe(0)
  await tick(1000)
  expect(h.registers.length).toBe(1)
  expect(h.registers[0].entry, 'the v7.4 press freezes a v74 job').toBe('v74')
  expect(h.posts.length).toBe(1)
  // the undo half of b
  await pick('d-a', 1)
  await press()
  await undoHold(h.deps, 'd-a')
  await tick(30_000)
  expect(h.registers.length, 'undone again: nothing new registered').toBe(1)
})

// d. 登記回「已有人答」：對話 0 則，畫面有標題和對方答案，沒有已送出字樣
test('d: a registration answered elsewhere posts nothing and the notice names the title and the other seat\'s answer, on both pages', async () => {
  const { h, pick, send } = make({ register: async () => ({ ok: false, answer_id: null, reason: 'answered', already: true, winner: '他席選了 A' }) })
  await pick('d-a', 0)
  await send()
  expect(h.posts.length).toBe(0)
  expect(h.st.sent['d-a']).toBeUndefined()
  const job = jobOf(h.st, 'd-a')
  expect(job.taken).toBe(true)
  expect(job.winner).toBe('他席選了 A')
  for (const lines of [bandLines(h.st), [v74Text(h.st)]]) {
    const notice = noticeOf(lines)
    expect(notice, 'the title is on the notice').toContain('要跑回歸嗎')
    expect(notice, 'the other seat\'s answer is on the notice').toContain('他席選了 A')
  }
})

// e. 登記失敗與逾時：顯示還沒送出，再送一次成功，對話共 1 則
test('e: a failed registration shows 還沒送出 and the next send succeeds with one dialog post in all', async () => {
  let n = 0
  const { h, pick, send } = make({ register: async () => { n++; if (n === 1) throw new Error('claim timed out'); return { ok: true, answer_id: AID, reason: null } } })
  await pick('d-a', 0)
  await send()
  expect(noticeOf(bandLines(h.st))).toContain('要跑回歸嗎？：這張還沒送出')
  expect(jobOf(h.st, 'd-a').error).toBe('claim timed out')
  await send() // 再送一次
  expect(h.posts.length).toBe(1)
  expect(h.st.sent['d-a']).toBeDefined()
})

// f. 登記成功、對話拒收：顯示還沒送出，再按送出，登記總數仍是 1，對話送出帶原 answer_id
test('f: a refused prompt after a good registration leaves the job unsent with its answer_id; the resend registers nothing new and posts the same id', async () => {
  let posts = 0
  const { h, pick, send } = make({ post: async () => { posts++; if (posts === 1) throw new Error('Prompt not submitted: refused'); return {} } })
  await pick('d-a', 0)
  await send()
  expect(h.registers.length).toBe(1)
  expect(noticeOf(bandLines(h.st))).toContain('這張還沒送出')
  expect(jobOf(h.st, 'd-a').answerId).toBe(AID)
  await send()
  expect(h.registers.length, 'the registration is reused, not repeated').toBe(1)
  expect(h.posts.length).toBe(2)
  expect(h.posts[1].split('\n')[1].endsWith('｜' + AID)).toBe(true)
})

// g. 倒數中卡片從清單消失：到期照樣登記並送出一次
test('g: a card that left the list while its job counts down still registers and posts once', async () => {
  const cards: LiveDecision[] = [CARD]
  const { h, tick, pick, press } = make({ cards })
  await pick('d-a', 0)
  await press()
  cards.length = 0 // the list refresh took the card away
  await tick(WINDOW)
  expect(h.registers.length).toBe(1)
  expect(h.posts.length).toBe(1)
  expect(h.st.sent['d-a']).toBeDefined()
})

// h. 倒數中建立全新引擎但用同一份 store：顯示還沒送出，推進 30 秒登記 0 次，按送出後登記 1 次、選項正確
test('h: a fresh engine over the same store reads the job unsent, never sends by itself, and the next send registers the right option', async () => {
  const first = make()
  await first.pick('d-a', 0)
  await first.press() // frozen into a job, still counting down in first's engine
  const saved = unsentJobs(first.h.st.pending ?? []) // what the store mirror holds when the process went away
  const { h, tick, pick, send } = make({ state: { ...first.h.st, pending: saved, hold: {} } })
  expect(noticeOf(bandLines(h.st))).toContain('這張還沒送出')
  await tick(30_000)
  expect(h.registers.length, 'a job read back never sends by itself').toBe(0)
  await pick('d-a', 0)
  await send()
  expect(h.registers.length).toBe(1)
  expect(h.registers[0].answer).toEqual({ option: 'A' } as ClaimAnswer)
})

// i. 倒數中關掉再打開面板：只送一次
test('i: closing and reopening the panel changes nothing for the job: exactly one send', async () => {
  const { h, tick, pick, send } = make()
  await pick('d-a', 0)
  await send()
  expect(h.posts.length).toBe(1)
  await tick(30_000) // the panel reopens, ticks run on: nothing is sent twice
  expect(h.posts.length).toBe(1)
  expect(h.registers.length).toBe(1)
})

// j. 兩張同批，一張成功一張被拒：等兩張都有結果才送，對話 1 則且只含成功那張
test('j: one batch of two settles both registrations before ONE post that carries only the accepted card', async () => {
  const { h, pick, send } = make({
    cards: [CARD, CARD2],
    register: async (j) => (j.id === 'd-a' ? { ok: true, answer_id: AID, reason: null } : { ok: false, answer_id: null, reason: 'already', already: true, winner: 'X' }),
  })
  await pick('d-a', 0)
  await pick('d-b', 0)
  await send()
  expect(h.posts.length).toBe(1)
  expect(h.posts[0]).toContain('d-a｜')
  expect(h.posts[0]).not.toContain('d-b｜')
  expect(h.st.sent['d-a']).toBeDefined()
  expect(h.st.sent['d-b']).toBeUndefined()
})

// k. 到期的瞬間按 u：要嘛收回且登記 0 次，要嘛已送出且收回無效，不會兩者都有
test('k: undo landing exactly at the deadline either takes the job back (0 registrations) or is a no-op after the flip (1 send) — never both', async () => {
  // (i) the undo lands before the tick's flip: the job is gone, nothing runs
  const a = make()
  await a.pick('d-a', 0)
  await a.press()
  await undoHold(a.h.deps, 'd-a')
  await a.tick(WINDOW)
  expect(a.h.registers.length).toBe(0)
  expect(a.h.posts.length).toBe(0)
  // (ii) the flip happened and the registration is running: the undo finds no holding job and changes nothing
  let release: ((r: ClaimResult) => void) | null = null
  const b = make({ register: async () => new Promise<ClaimResult>(r => { release = r }) })
  await b.pick('d-a', 0)
  await b.press()
  await b.tickFire(WINDOW) // flipped, registration in flight
  await undoHold(b.h.deps, 'd-a')
  release!({ ok: true, answer_id: AID, reason: null })
  await b.settle()
  expect(b.h.posts.length, 'the undo after the flip is a no-op: the send stands').toBe(1)
  expect(jobOf(b.h.st, 'd-a'), 'the job left pending with the send').toBeUndefined()
})

// l. 改答案整條流程與線上版相同：send → 改答案 → 改選 → 再送 = 一條 [待決回覆·更正] 行，不再登記
test('l: the correction flow is the online one: a reopened card goes out as one 更正 line and is never claimed', async () => {
  const { h, pick, send } = make()
  await pick('d-a', 0)
  await send()
  expect(h.posts.length).toBe(1)
  await reopen(h.deps, 'd-a') // 改答案
  await pick('d-a', 1) // change to B
  await send()
  expect(h.registers.length, 'a correction is never claimed').toBe(1)
  expect(h.posts.length).toBe(2)
  expect(h.posts[1]).toBe('[待決回覆·更正] d-a → B')
  expect(jobOf(h.st, 'd-a'), 'the correction left pending').toBeUndefined()
})

// m. 第一批登記一直不回時，第二批照樣登記並送出
test('m: a batch stuck in registration never blocks the next batch', async () => {
  let claims = 0
  const { h, tickFire, settle, pick, press } = make({ cards: [CARD, CARD2], register: async (j) => { const first = j.id === 'd-a' && claims++ === 0; return first ? new Promise<ClaimResult>(() => undefined) : { ok: true, answer_id: AID, reason: null } } })
  await pick('d-a', 0)
  await press()
  await tickFire(WINDOW) // batch 1: d-a's registration never returns
  await pick('d-b', 0)
  await press()
  await tickFire(WINDOW) // batch 2: d-a is claimed again (its job re-froze), d-b is claimed once, the batch settles and sends
  await settle()
  expect(h.registers.some(j => j.id === 'd-b'), 'the second batch registered').toBe(true)
  expect(h.posts.length, 'the second batch sent').toBe(1)
  expect(h.posts[0]).toContain('d-b｜')
})

// n. 對話送出的 promise 一直不回：卡仍標已送出，下一批照送
test('n: a prompt.submit that never answers still leaves the card sent, and the next batch posts', async () => {
  const { h, tickFire, settle, pick, press } = make({ cards: [CARD, CARD2], post: () => new Promise(() => undefined) })
  await pick('d-a', 0)
  await press()
  await tickFire(WINDOW)
  await settle()
  expect(h.st.sent['d-a'], 'marked sent while the prompt is still out').toBe(T0 + WINDOW)
  expect(h.posts.length).toBe(1)
  await pick('d-b', 0)
  await press()
  await tickFire(WINDOW)
  await settle()
  expect(h.posts.length).toBe(2)
  expect(h.posts[1]).toContain('d-b｜')
})

// o. 重啟後讀到 seq 5 的舊 job，再送新的一張：兩筆 seq 不同，互不覆蓋
test('o: a job revived with seq 5 and a fresh send get different seqs and never overwrite each other', async () => {
  const oldJob: DecideJob = { id: 'd-old', seq: 5, title: '舊卡', card: dec('d-old', '舊卡問題', { options: [OPT('舊答案', '')] }), answer: { option: '舊答案' }, entry: 'page', correction: false, until: 0, stage: 'unsent' }
  const revived = unsentJobs([oldJob]) // what revivePending does at startup (and it raises jobSeq past 5)
  const { h, tick, pick, press } = make({ cards: [CARD, dec('d-old', '舊卡問題', { options: [OPT('舊答案', '')] })], state: { pending: revived } })
  await pick('d-a', 0)
  await press() // holdSend re-holds every unsent job, the old one with it
  const jobs = h.st.pending ?? []
  expect(jobs.length).toBe(2)
  const oldNow = jobs.find(j => j.id === 'd-old') as DecideJob
  const fresh = jobs.find(j => j.id === 'd-a') as DecideJob
  expect(oldNow.seq).not.toBe(5)
  expect(oldNow.seq).not.toBe(fresh.seq)
  await tick(WINDOW)
  expect(h.posts.length, 'one batch, one prompt carrying both lines').toBe(1)
  expect(h.posts[0]).toContain('d-old｜')
  expect(h.posts[0]).toContain('d-a｜')
  expect(h.posts[0]).toContain('舊答案')
})

// p. 登記成功、對話拒收後按別的選項：選項不變；再送用原答案，登記總數仍是 1
test('p: after a good registration and a refused prompt the card is locked: the pick cannot change and the resend uses the original answer', async () => {
  let posts = 0
  const { h, pick, send } = make({ post: async () => { posts++; if (posts === 1) throw new Error('refused'); return {} } })
  await pick('d-a', 0)
  await send()
  await pick('d-a', 1) // the owner presses another option: the card is locked (the answer is registered)
  expect(h.st.picks['d-a']).toBe(0)
  await send()
  expect(h.registers.length).toBe(1)
  expect(h.posts.length).toBe(2)
  expect(h.posts[1]).toContain('→ A｜' + AID)
})

// q. sending 中重新載入外掛：顯示還沒送出，不自動登記
test('q: a plugin reload turns a sending job unsent (notice on, no automatic registration), a countdown keeps running', async () => {
  const mid: DecideJob = { id: 'd-a', seq: 1, title: '要跑回歸嗎？', card: CARD, answer: { option: 'A' }, entry: 'page', correction: false, until: T0, stage: 'sending' }
  const holding: DecideJob = { ...mid, id: 'd-b', seq: 2, card: CARD2, answer: { option: 'X' }, stage: 'holding', until: T0 + 5000 }
  const { h, tick, tickFire, settle } = make({ state: { pending: [mid, holding] } })
  await h.deps.update(s => ({ ...s, pending: reloadedJobs(s.pending ?? []) })) // what ensureLiveStart runs on a reload
  expect(jobOf(h.st, 'd-a').stage).toBe('unsent')
  expect(jobOf(h.st, 'd-b').stage, 'a countdown keeps its until and its holding').toBe('holding')
  expect(noticeOf(bandLines(h.st))).toContain('要跑回歸嗎？：這張還沒送出')
  await tickFire(6000)
  await settle()
  await tick(30_000)
  expect(h.registers.some(j => j.id === 'd-a'), 'the reload never re-registers a sending job by itself').toBe(false)
})

// 必修 8: the v7.4 close's own output is the only verdict — 已有人答 in the output is `taken` with that answer, everything else that
// is not a success is a plain failure
test('v74 close: an already-answered close output makes the job taken with the console answer; a plain failure stays unsent', async () => {
  const state: DecideState = { ...NO_DECIDE, picks: { 'd-a': 0 }, notes: {}, sent: {} }
  const ok = { ok: true, output: '' }
  const takenRun = { ok: true, output: 'already answered on the console: ' + JSON.stringify({ answer_id: 'x9', answer: '他席的答案' }) + '\n' }
  const r = await writeV74Answers({ cards: [CARD], state, now: 5, run: async () => takenRun })
  expect(r.taken).toEqual([{ id: 'd-a', winner: '他席的答案' }])
  expect(r.state.sent['d-a']).toBeUndefined()
  const good = await writeV74Answers({ cards: [CARD], state, now: 5, run: async () => ok })
  expect(good.taken).toEqual([])
  expect(good.state.sent['d-a']).toBe(5)
  const bad = await writeV74Answers({ cards: [CARD], state, now: 5, run: async () => ({ ok: false, output: 'boom' }) })
  expect(bad.failed).toEqual(['d-a'])
})

// ---- undomin3-1224: the unsent card goes out from the real keypress (r–w). Every press here starts at the key layer:
// the v7.4 page through decidePage's reducer, the band through the drawn submit button's press id. holdSend is only ever
// reached the way register.ts reaches it. ----
const refusedOnce = (): { post: (text: string) => Promise<unknown>; n: () => number } => {
  let posts = 0
  return { post: async () => { posts++; if (posts === 1) throw new Error('Prompt not submitted: refused'); return {} }, n: () => posts }
}
// the unsent job a refused prompt leaves behind (registered, answer_id earned, the prompt never went out)
const refusedJob = (): DecideJob => ({ id: 'd-a', seq: 1, title: '要跑回歸嗎？', card: CARD, answer: { option: 'A' }, entry: 'page', correction: false, until: 0, stage: 'unsent', answerId: AID, error: 'Prompt not submitted: refused' })
// the unsent job a restart revives (the countdown never ended, nothing was registered yet)
const revivedJob = (): DecideJob => ({ id: 'd-a', seq: 1, title: '要跑回歸嗎？', card: CARD, answer: { option: 'A' }, entry: 'page', correction: false, until: 0, stage: 'unsent' })

// r. 登記成功、對話被拒後按送出：再送一次，登記總數 1，對話帶原 answer_id。兩個面各一題。
test('r: after a good registration and a refused prompt the send key sends the job again — one registration in all, the prompt carries the original answer_id (band button and v7.4 key)', async () => {
  // the band: the press is the drawn submit button (register.ts decidePress 'submit')
  const band = make(refusedOnce())
  const { h, tick, pick, bandSubmit } = band
  await pick('d-a', 0)
  await bandSubmit() // the first send: the picked card is pressable
  await tick(WINDOW)
  expect(h.registers.length).toBe(1)
  expect(jobOf(h.st, 'd-a').stage).toBe('unsent')
  expect(jobOf(h.st, 'd-a').answerId).toBe(AID)
  await bandSubmit() // the card is locked now: the button is pressable for its job alone
  await tick(WINDOW)
  expect(h.registers.length, 'the registration is reused, not repeated').toBe(1)
  expect(h.posts.length).toBe(2)
  expect(h.posts[1].split('\n')[1].endsWith('｜' + AID)).toBe(true)

  // the v7.4 page: the press is the reducer's submit action (routeKey's Enter)
  const page = make(refusedOnce())
  const ph = page.h
  await page.pick('d-a', 0)
  await page.v74key({ kind: 'submit' })
  await page.tick(WINDOW)
  expect(ph.registers.length).toBe(1)
  expect(jobOf(ph.st, 'd-a').stage).toBe('unsent')
  const r = await page.v74key({ kind: 'submit' })
  expect(r.effect?.kind, 'the locked card does not count; its job sends from the key').toBe('send')
  await page.tick(WINDOW)
  expect(ph.registers.length, 'no second registration').toBe(1)
  expect(ph.posts.length).toBe(2)
  expect(ph.posts[1].split('\n')[1].endsWith('｜' + AID)).toBe(true)
})

// s. 重開對話，picks 空、卡還在清單：按送出送出原答案，不先重選。
test('s: a reopened conversation — picks gone, the card still listed — sends the original answer from the key without a new pick (both pages)', async () => {
  // the v7.4 key: the listed card has no pick, the job answers
  const { h, tick, v74key } = make({ state: { pending: unsentJobs([revivedJob()]) } })
  expect(h.st.picks['d-a']).toBeUndefined()
  const r = await v74key({ kind: 'submit' })
  expect(r.effect?.kind, 'the job sends although nothing is picked').toBe('send')
  expect(h.st.picks['d-a'], '不先重選：the pick is never made').toBeUndefined()
  await tick(WINDOW)
  expect(h.registers.length).toBe(1)
  expect(h.registers[0].answer).toEqual({ option: 'A' } as ClaimAnswer)
  expect(h.posts.length).toBe(1)

  // the band button: answered 0, the job keeps the press alive
  const { h: bh, tick: btick, bandSubmit } = make({ state: { pending: unsentJobs([revivedJob()]) } })
  await bandSubmit()
  await btick(WINDOW)
  expect(bh.registers.length).toBe(1)
  expect(bh.registers[0].answer).toEqual({ option: 'A' } as ClaimAnswer)
  expect(bh.posts.length).toBe(1)
})

// t. 重開對話，清單是空的：兩個面都有送出鈕，按下去登記一次、送出一次。
test('t: with the list empty both surfaces draw the send button; the press registers once and sends once', async () => {
  const { h, tick, v74key, bandSubmit } = make({ state: { pending: unsentJobs([revivedJob()]) } })
  // both surfaces draw the pressable send button over the empty list
  const drawn = v74Draw(h.st)
  expect(drawn.body.join('\n')).toContain('目前沒有待決卡')
  expect(drawn.actions[0]?.presses, 'the v7.4 page draws the send row').toContain('submit')
  expect(bandPresses(h.st, []), 'the band draws the submit button').toContain('submit')
  // the band press starts the countdown; the v7.4 press finds it already counting (no second freeze, no double send)
  await bandSubmit([]) // the band list is empty (no snapshot cards)
  await v74key({ kind: 'submit', list: [] })
  await tick(WINDOW)
  expect(h.registers.length, '登記一次').toBe(1)
  expect(h.posts.length, '送出一次').toBe(1)
  // sent: with nothing left to send the band button is gone again
  expect(bandPresses(h.st, [])).not.toContain('submit')
})

// u. 同批兩張，一張登記失敗、一張登記成功但對話被拒：兩張都還在，都顯示還沒送出。
test('u: one batch of two — the refused card rolls back alone; the failed registration keeps its unsent job and both notices draw', async () => {
  const { h, pick, send } = make({
    cards: [CARD, CARD2],
    register: async (j) => (j.id === 'd-a' ? { ok: true, answer_id: AID, reason: null } : { ok: false, answer_id: null, reason: 'claim failed' }),
    post: async () => { throw new Error('Prompt not submitted: refused') },
  })
  await pick('d-a', 0)
  await pick('d-b', 0)
  await send()
  expect(jobOf(h.st, 'd-a').stage).toBe('unsent')
  expect(jobOf(h.st, 'd-a').answerId).toBe(AID)
  expect(jobOf(h.st, 'd-b'), 'the failed registration stays in pending (the rollback touches the refused jobs only)').toBeDefined()
  expect(jobOf(h.st, 'd-b').stage).toBe('unsent')
  expect(jobOf(h.st, 'd-b').error).toBe('claim failed')
  const lines = bandLines(h.st).join('\n')
  expect(lines).toContain('要跑回歸嗎？：這張還沒送出')
  expect(lines).toContain('要升級嗎？：這張還沒送出')
})

// v. 重送倒數中按 u：回到還沒送出，answerId 還在；再按送出，登記總數仍是 1。
test('v: u inside a resend countdown puts the job back unsent with its answerId; the next send still registers once in all', async () => {
  const ref = refusedOnce()
  const { h, tick, pick, v74key } = make({ post: ref.post })
  await pick('d-a', 0)
  await v74key({ kind: 'submit' }) // the first send, from the key
  await tick(WINDOW)
  expect(ref.n()).toBe(1)
  expect(jobOf(h.st, 'd-a').stage).toBe('unsent')
  const sent = await v74key({ kind: 'submit' }) // the resend enters its countdown
  expect(sent.effect?.kind).toBe('send')
  expect(jobOf(h.st, 'd-a').stage).toBe('holding')
  expect(jobOf(h.st, 'd-a').resent).toBe(true)
  const back = await v74key({ kind: 'undo' }) // u inside the countdown
  expect(back.effect?.kind).toBe('undo')
  expect(jobOf(h.st, 'd-a').stage, 'back to unsent, not dropped').toBe('unsent')
  expect(jobOf(h.st, 'd-a').answerId, 'the answer_id survives the undo').toBe(AID)
  expect(jobOf(h.st, 'd-a').error, 'so does the refused prompt\'s reason').toBe('Prompt not submitted: refused')
  await v74key({ kind: 'submit' }) // send once more
  await tick(WINDOW)
  expect(h.registers.length, 'the registration is still reused: one in all').toBe(1)
  expect(h.posts.length).toBe(2)
})

// w. 卡不在清單的重送倒數：畫面有秒數那一列，按 u 收得回。
test('w: a resend countdown whose card left the list draws the seconds row and the u takes it back', async () => {
  const ref = refusedOnce()
  const { h, tick, pick, v74key } = make({ post: ref.post })
  await pick('d-a', 0)
  await v74key({ kind: 'submit' })
  await tick(WINDOW) // refused: the job is unsent with its answer_id
  const again = await v74key({ kind: 'submit', list: [] }) // the list refreshed empty; the job still sends
  expect(again.effect?.kind).toBe('send')
  expect(jobOf(h.st, 'd-a').stage).toBe('holding')
  // the countdown row names the title and the seconds — the card is not on the list to draw its own 撤回 row
  const drawn = v74Draw(h.st, { nowMs: h.clock })
  const row = drawn.body.find(l => l.includes('秒後送出，按 u 收回'))
  expect(row, 'the seconds row draws with no card on the list').toBeDefined()
  expect(row).toContain('要跑回歸嗎？')
  expect(row).toContain('10 秒後送出')
  // u with no card under the cursor: the job is taken back
  const back = await v74key({ kind: 'undo', list: [] })
  expect(back.effect?.kind).toBe('undo')
  expect(jobOf(h.st, 'd-a').stage).toBe('unsent')
  expect(jobOf(h.st, 'd-a').answerId).toBe(AID)
  // and the notice is back: the row of the unsent job
  expect(v74Draw(h.st, { nowMs: h.clock }).body.join('\n')).toContain('這張還沒送出')
})

// ---- undomin4-1224：審查十條的補釘（1、3–11）。純測照舊打 decideundo；掛載的兩題（1、8）從真正的 register.ts
// 接線進去：第 1 件從 v7.4 的送出鍵（frameKey 的 submit → commitV74Send → registerJob → open-decision.js close），
// 第 8 件用 resetLiveStart + 一次重畫走 ensureLiveStart。----

// 必修 3: 同批裡已在 sending 的卡不再重凍結：原 job 原封不動，結果落地只登記一次
test('u4-3: a send press while a card\'s job is mid-registration never re-freezes it — one job, one registration, the result lands', async () => {
  let release: ((r: ClaimResult) => void) | null = null
  const { h, tickFire, settle, pick, press } = make({ register: () => new Promise<ClaimResult>(r => { release = r }) })
  await pick('d-a', 0)
  await press()
  await tickFire(WINDOW) // flipped, the registration is in flight
  const seq = jobOf(h.st, 'd-a').seq
  await press() // the owner presses send again while the registration runs
  const jobs = (h.st.pending ?? []).filter(j => j.id === 'd-a')
  expect(jobs.length, 'still exactly one job for the card').toBe(1)
  expect(jobs[0].seq, 'the original job survives whole, no new seq').toBe(seq)
  expect(jobs[0].stage, 'mid-registration, not re-frozen').toBe('sending')
  release!({ ok: true, answer_id: AID, reason: null })
  await settle()
  expect(h.registers.length, 'registered once, not twice').toBe(1)
  expect(h.posts.length, 'the answer goes out once').toBe(1)
  expect(h.st.sent['d-a']).toBeDefined()
})

// 必修 4: taken 的卡不再送出；判成 taken 的那一刻，picks 和 notes 一起清掉
test('u4-4: a taken card never registers again on the next send, and its pick and note are cleared the moment the verdict lands', async () => {
  const { h, pick, send } = make({ register: async () => ({ ok: false, answer_id: null, reason: 'answered', already: true, winner: '他席' }) })
  await pick('d-a', 0)
  await h.deps.update(s => ({ ...s, notes: { 'd-a': '備註' } }))
  await send()
  expect(jobOf(h.st, 'd-a').taken).toBe(true)
  expect(h.st.picks['d-a'], 'the taken card keeps no pick of ours').toBeUndefined()
  expect(h.st.notes['d-a'], 'the note is cleared too').toBeUndefined()
  await send() // the card is still listed with its options
  expect(h.registers.length, 'a taken card is not claimed again').toBe(1)
  expect(jobOf(h.st, 'd-a').stage, 'the taken notice job is untouched').toBe('unsent')
})

// 必修 5: 對話送出不等彼此：一則不回，同批的更正照樣發出
test('u4-5: one prompt.submit that never answers does not hold back the batch\'s correction lines', async () => {
  let call = 0
  const { h, tick, tickFire, settle, pick, press } = make({
    cards: [CARD, CARD2],
    post: async () => { call++; if (call === 2) return new Promise(() => undefined); return {} }, // the first correction's post never answers
  })
  await pick('d-a', 0)
  await pick('d-b', 0)
  await press()
  await tick(WINDOW) // the batch prompt goes out (awaited: the corrections below start from a settled batch)
  await reopen(h.deps, 'd-a')
  await reopen(h.deps, 'd-b')
  await pick('d-a', 1)
  await pick('d-b', 1)
  await press()
  await tickFire(WINDOW) // two corrections in one batch; the first post hangs
  await settle()
  const fixes = h.posts.filter(l => l.startsWith(DECIDE_FIX_HEAD))
  expect(fixes.length, 'both corrections were fired, the hanging one included').toBe(2)
  expect(fixes.some(l => l.includes('d-b')), 'the second correction went out behind the hung first').toBe(true)
})

// 必修 6: 很晚才到的拒收不蓋掉後來成功送出的更正
test('u4-6: a correction refused after a newer correction went out changes nothing on that card', async () => {
  const gates: Array<(err: Error) => void> = []
  let call = 0
  let sentAt: number | undefined
  const { h, tickFire, settle, pick, press } = make({
    post: (_text: string) => {
      call++
      if (call !== 2) return Promise.resolve({})
      return new Promise((_resolve, reject) => { gates.push(reject) }) // the first correction's post hangs, then really refuses
    },
  })
  await pick('d-a', 0)
  await press()
  await tickFire(WINDOW) // 1: the first answer goes out
  await settle() // the sender is fired without waiting (register.ts holdTick): let its registration and markSent land before the next step
  await reopen(h.deps, 'd-a')
  await pick('d-a', 1)
  await press()
  await tickFire(WINDOW) // 2: correction A, its post hangs
  await settle()
  await reopen(h.deps, 'd-a')
  await pick('d-a', 0)
  await press()
  await tickFire(WINDOW) // 3: correction B, accepted
  await settle()
  sentAt = h.st.sent['d-a']
  expect(sentAt, 'correction B stands').toBeDefined()
  gates[0](new Error('Prompt not submitted: refused late')) // very late: correction A is refused
  await settle()
  expect(h.st.sent['d-a'], 'the late refusal does not take the newer send\'s mark back').toBe(sentAt)
  expect(jobOf(h.st, 'd-a'), 'no unsent job is put back over the newer send').toBeUndefined()
})

// 必修 7: 每張一有結果就寫回並存檔，整批等齊只為了組對話
test('u4-7: a registration that settles writes its answerId back at once — one slow claim never sits on the batch', async () => {
  let release: ((r: ClaimResult) => void) | null = null
  const { h, tickFire, settle, pick, press } = make({
    cards: [CARD, CARD2],
    register: async j => (j.id === 'd-a' ? new Promise<ClaimResult>(r => { release = r }) : { ok: true, answer_id: AID + 'B', reason: null }),
  })
  await pick('d-a', 0)
  await pick('d-b', 0)
  await press()
  await tickFire(WINDOW)
  await settle()
  expect(jobOf(h.st, 'd-b').answerId, 'd-b\'s answerId is in before the slow claim settles').toBe(AID + 'B')
  release!({ ok: true, answer_id: AID, reason: null })
  await settle()
  expect(h.posts.length, 'the dialog still waits for the whole batch: one prompt, both lines').toBe(1)
  expect(h.posts[0].split('\n').some((l) => l.startsWith('d-a｜') && l.endsWith('｜' + AID)), 'd-a\'s answer lands through the write-back').toBe(true)
  expect(h.posts[0].split('\n').some((l) => l.startsWith('d-b｜') && l.endsWith('｜' + AID + 'B')), 'd-b\'s answer stands').toBe(true)
})

// 必修 10: close 的輸出先看、結束碼後看：非 0 但帶「已有人答」標記也算 taken
test('u4-10: a non-zero exit that still prints the already-answered marker is taken all the same', async () => {
  const state: DecideState = { ...NO_DECIDE, picks: { 'd-a': 0 }, notes: {}, sent: {} }
  const r = await writeV74Answers({ cards: [CARD], state, now: 5, run: async () => ({ ok: false, output: 'already answered on the console: ' + JSON.stringify({ answer: '他席的答案' }) + '\n' }) })
  expect(r.taken, 'the close\'s own verdict is read from the output first').toEqual([{ id: 'd-a', winner: '他席的答案' }])
  expect(r.failed, 'not a failure: the card was answered elsewhere').toEqual([])
  expect(r.state.sent['d-a']).toBeUndefined()
})

// 必修 11: 更正的 job 重開對話後再送仍是更正——fixing 標記沒了、答案改了都一樣
test('u4-11: an unsent correction job stays a correction on the next send; it is never claimed as a first answer', async () => {
  const { h, send, pick } = make({ post: async () => { if (h.posts.length === 2) throw new Error('Prompt not submitted: refused'); return {} } }) // the correction's prompt is refused
  await pick('d-a', 0)
  await send() // the first answer is out
  await reopen(h.deps, 'd-a')
  await pick('d-a', 1)
  await send() // the correction's prompt is refused: the job sits unsent, whole
  expect(jobOf(h.st, 'd-a').correction).toBe(true)
  expect(jobOf(h.st, 'd-a').stage).toBe('unsent')
  await h.deps.update(s => ({ ...s, fixing: {} })) // a restart cleaned the fixing mark; the job survived
  const registers = h.registers.length
  const posts = h.posts.length
  await send()
  expect(h.registers.length, 'a correction is never claimed again').toBe(registers)
  expect(h.posts.length, 'the correction line went out, not a first answer').toBe(posts + 1)
  expect(h.posts[h.posts.length - 1]).toContain('更正')
})

// ---- undomin5-1224：沒送成的一定回到「沒送成、可再送」。x–z 純測打 sendNow；revive 打 register.ts 的
// mirrorPending／revivePending（假 engine：state 與 store 都是物件，寫入可以故意不落地）。----

// x. 對話被拒（連同「這個 host 沒有 prompt surface」的拒法）：第一發的回答也整條退回，卡顯示還沒送出，answer_id 留在 job 上。
test('x: a no-prompt-surface refusal rolls the first answer back too — the card reads unsent with its answer_id', async () => {
  const { h, pick, send } = make({ post: async () => { throw new Error('no implementation for prompt.submit') } })
  await pick('d-a', 0)
  await send()
  expect(jobOf(h.st, 'd-a').stage, 'the first answer rolls back like any other refusal').toBe('unsent')
  expect(jobOf(h.st, 'd-a').answerId, 'the earned answer_id stays on the job').toBe(AID)
  expect(h.st.sent['d-a'], 'the optimistic sent mark is taken back').toBeUndefined()
  expect(noticeOf(bandLines(h.st))).toContain('這張還沒送出')
})

// y. 退回時狀態更新被拒：要退回的 job 和時間留在記憶體，下一次可寫（下一個 tick）先補退回——答案不會因為一次更新被拒就不見。
test('y: a rollback whose state update bounces is completed on the next tick — the answer is kept', async () => {
  let refused = false
  let bounced = false
  const { h, tickFire, settle, tick, pick, press } = make({
    post: async () => { refused = true; throw new Error('Prompt not submitted: refused') },
  })
  await pick('d-a', 0)
  await press()
  const inner = h.deps.update
  h.deps.update = async (fn: (s: DecideState) => DecideState) => {
    if (refused && !bounced) { bounced = true; throw new Error('store busy') } // the rollback's update is the first write after the refusal
    await inner(fn)
  }
  await tickFire(WINDOW)
  await settle()
  expect(bounced, 'the rollback did bounce').toBe(true)
  expect(h.st.sent['d-a'], 'the sent mark still stands while the rollback is kept').toBeDefined()
  await tick(1000) // the next writable moment: the kept rollback lands before the tick reads or writes
  expect(jobOf(h.st, 'd-a').stage, 'the kept rollback completed: the job is back unsent').toBe('unsent')
  expect(jobOf(h.st, 'd-a').answerId, 'the answer_id survived the bounce').toBe(AID)
  expect(h.st.sent['d-a'], 'the card reads unsent again').toBeUndefined()
})

// z. post 同步丟錯：與 promise 拒絕走同一個處理，且不擋後面的更正。
test('z: a post that throws synchronously takes the refusal path and never sits on the batch correction behind it', async () => {
  const cardB = dec('d-b', '要升級嗎？', { options: [OPT('X', ''), OPT('Y', '')] })
  const first: DecideJob = { id: 'd-a', seq: 1, title: '要跑回歸嗎？', card: CARD, answer: { option: 'A' }, entry: 'page', correction: false, until: 0, stage: 'sending' }
  const fix: DecideJob = { id: 'd-b', seq: 2, title: '要升級嗎？', card: cardB, answer: { option: 'X' }, entry: 'page', correction: true, until: 0, stage: 'sending' }
  let st: DecideState = { ...NO_DECIDE, pending: [first, fix] }
  const posts: string[] = []
  const failures: string[] = []
  let calls = 0
  await sendNow({
    now: async () => 1000,
    read: async () => st,
    update: async fn => { st = fn(st) },
    pool: () => [CARD, cardB],
    register: async () => ({ ok: true, answer_id: AID, reason: null }),
    post: (text: string) => { calls++; if (calls === 1) throw new Error('sync throw on the batch prompt'); posts.push(text); return Promise.resolve({}) },
    onSendFailed: (reason) => failures.push(reason),
  }, [first, fix])
  await new Promise(r => setTimeout(r, 0))
  expect(failures.length, 'the synchronous throw took the same refusal path as a rejection').toBe(1)
  expect(failures[0]).toBe('sync throw on the batch prompt')
  expect(posts.length, 'the correction behind the sync throw still went out').toBe(1)
  expect(posts[0]).toContain('更正')
  expect(st.sent['d-a'], 'the refused first answer is not marked sent').toBeUndefined()
  expect((st.pending ?? []).find(j => j.id === 'd-a')?.stage, 'the refused job is back unsent').toBe('unsent')
})

// revive. store 寫入還沒完成就重新啟動：啟動的讀取等排隊的寫入落地，剛凍結的答案要在讔回來的東西裡。
test('revive: a store write still in flight lands before the startup read — the just-frozen answer is in it', async () => {
  const job: DecideJob = { id: 'd-a', seq: 1, title: '要跑回歸嗎？', card: CARD, answer: { option: 'A' }, entry: 'page', correction: false, until: T0, stage: 'holding' }
  const store = new Map<string, string>()
  const calls: string[] = []
  let release: (() => void) | null = null
  const hang = new Promise<void>(r => { release = r })
  let st: DecideState = { ...NO_DECIDE, pending: [] }
  const fake$ = {
    state: {
      get: async () => ({ value: st }),
      set: async (_a: unknown, v: unknown) => { st = v as DecideState; return { isSet: true } },
    },
    store: {
      get: async () => { calls.push('read'); return store.get(PENDING_KEY) },
      set: async (_k: string, v: string) => { await hang; store.set(PENDING_KEY, v); calls.push('write') },
    },
  } as never
  mirrorPending(fake$, [], [job]) // the freeze queues the store write
  const reviving = revivePending(fake$) // the restart: the read waits for the queued write
  await new Promise(r => setTimeout(r, 0))
  expect(calls.includes('read'), 'the read does not start while the write is still in flight').toBe(false)
  release!() // the write lands, then the process is gone and a new one reads
  await reviving
  expect(calls[0], 'the write landed before the read').toBe('write')
  expect((st.pending ?? []).map(j => j.id), 'the just-frozen answer is in what the restart read back').toEqual(['d-a'])
  expect(st.pending?.[0].stage, 'a job read back from a gone process never sends by itself').toBe('unsent')
})

// ---- 掛載的兩題：真正的 register.ts 接線（引擎、時鐘、process.run 都是真的替身）----
const walkMounted = (n: any): any[] => !n || typeof n !== 'object' ? [] : Array.isArray(n) ? n.flatMap(walkMounted) : [n, ...walkMounted(n.children)]
const mountedText = (n: any): string => typeof n === 'string' ? n : Array.isArray(n) ? n.map(mountedText).join('') : mountedText(n?.children ?? [])

async function mountedDecide($: any, on: any, o: { cards?: number; hangClaim?: boolean } = {}) {
  const root = '/fixture/undomin4'
  const closeRuns: string[][] = []
  const claimRuns: string[][] = []
  let releaseClaim: (() => void) | null = null
  const submits: string[] = []
  const gate = { invalidations: 0 }
  const clock = mock.clock(on, { now: T0 })
  const state = { cards: Array.from({ length: o.cards ?? 1 }, (_, i) => i) }
  const cardBody = (i: number) => ({ card: { card_id: 'pf-' + i, title: 'Card ' + (i + 1), question: 'Question ' + (i + 1), background: 'Short background', options: [{ label: 'Option A', description: 'Option detail' }, { label: 'Option B', description: '' }], recommendation: 'Option A' } })
  let real$: any = null // the mocks' first argument is the real engine the mod runs under
  on('env.get', ($: any, e: any) => { real$ = $; return ({ value: e.name === 'HOME' ? root : e.name === 'AUTOPILOT_LOCALE' ? 'zh-TW' : undefined }) })
  on('fs.read', (_, e: any) => { if (e.path.endsWith('/.git/HEAD')) return { value: 'ref: refs/heads/main\n' }; throw new Error('ENOENT') })
  on('fs.exists', (_, e: any) => ({ value: typeof e.path === 'string' && e.path.includes('/scripts/') }))
  on('fs.write', () => ({ value: undefined }))
  on('fs.list', () => ({ value: [] }))
  on('fs.stat', (_, e: any) => ({ value: { kind: e.path === root ? 'dir' : 'file', size: 1, mtimeMs: 0, isLink: false, realPath: e.path } }))
  on('config.list', () => ({ value: [] }))
  const store = new Map<string, string>()
  on('store.get', (_, e: any) => ({ value: store.get(e.key) }))
  on('store.set', (_, e: any) => { store.set(e.key, e.value); return { value: undefined } })
  on('session.id', () => ({ value: 'undomin4-fixture' }))
  on('session.cwd', () => ({ value: root }))
  on('session.root', () => ({ value: root }))
  on('session.start', () => ({ cwd: root }))
  on('session.end', () => ({ sessionId: 'undomin4-fixture' }))
  on('command.register', (_, e: any) => ({ value: { command: e.name } }))
  on('ui.invalidate', () => { gate.invalidations++; return { value: undefined } })
  on('ui.toast', () => ({ value: undefined }))
  on('ui.focus', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.panes', () => ({ value: [] }))
  on('ui.close', () => ({ value: undefined }))
  on('prompt.submit', (_, e: any) => { submits.push(e.text); return { text: e.text } })
  on('process.run', (_, e: any) => {
    const argv: string[] = e.argv ?? []
    if (argv.some((a: string) => String(a).endsWith('decision-claim.js'))) {
      claimRuns.push(argv)
      // hangClaim: the first registration never answers until the test releases it, so the job sits `sending` while the reload lands
      if (o.hangClaim === true && claimRuns.length === 1) {
        return new Promise(resolve => { releaseClaim = () => resolve({ value: { exitCode: 0, stdout: '{"ok":true,"answer_id":null,"reason":null}', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }) })
      }
      return { value: { exitCode: 0, stdout: '{"ok":true,"answer_id":null,"reason":null}', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    if (argv.some(a => String(a).endsWith('open-decision.js')) && argv.includes('close')) {
      closeRuns.push(argv)
      // the v7.4 registration is this close, not decision-claim.js: hang it so the job sits `sending` across the reload
      if (o.hangClaim === true && closeRuns.length === 1) {
        return new Promise(resolve => { releaseClaim = () => resolve({ value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }) })
      }
      return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    if (argv.includes('decision')) {
      const ids = state.cards
      return { value: { exitCode: ids.length > 0 ? 0 : 1, stdout: ids.length > 0 ? JSON.stringify({ cards: ids.map((i: number) => cardBody(i)) }) : '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('ui.render', { component: 'AbovePrompt' }, () => ({ type: 'engine', ref: 0 }))
  await $.session.start({ surface: 'terminal', cwd: root })
  await clock.advance(5000)
  await $.command.run({ command: 'live-pane', args: '' })
  let band: any
  const draw = async () => {
    if (band) await band.unmount()
    band = await $.ui.mount({ plugin: 'autopilot', surface: 'terminal', component: 'AbovePrompt', requestId: 'undomin4', props: { bodyColumns: 200, maxRows: 30 }, viewport: { columns: 200, rows: 30, isFullscreen: true } })
    return await band.drawn()
  }
  const key = async (letter: string) => {
    const tree = await draw()
    const button = walkMounted(tree).find((n: any) => n.type === 'Button' && n.props?.hotkey === letter)
    expect(button !== undefined, 'registered hotkey ' + letter).toBe(true)
    await band.press({ key: button.props.key })
    await clock.advance(50)
    return mountedText(await draw())
  }
  await draw()
  await key('2') // the 待決 page
  const pressSend = async () => {
    const tree = await draw()
    const send = walkMounted(tree).find((n: any) => n.type === 'Button' && mountedText(n).includes('送出已選'))
    expect(send !== undefined, 'the send row button is drawn').toBe(true)
    await band.press({ key: send.props.key })
    await clock.advance(50)
    return mountedText(await draw())
  }
  const pressEnter = async () => {
    const tree = await draw()
    const focused = walkMounted(tree).filter((n: any) => n.type === 'Button' && n.props?.autoFocus === true)
    expect(focused.length, 'Enter has one focused button').toBe(1)
    expect(mountedText(focused[0])).toContain('送出')
    await band.press({ key: focused[0].props.key })
    await clock.advance(50)
    return mountedText(await draw())
  }
  const engine: any = real$ // the real engine the mod runs under: ui.invalidate, clock and fs all exist there
  // undomin8-1224: /reload-plugins re-runs register and the engine drops timers. No session.start.
  // The plugin sandbox does not share globalThis with this file, so the mark is what the plugin's
  // ensureLiveStart reads. resetLiveStart / dropLiveTimers still run for the copy this file holds.
  // The draw is the first event: ensureLiveStart runs where the engine refuses a state write.
  const reload = async (keepTimers = false) => {
    resetLiveStart()
    if (!keepTimers) dropLiveTimers()
    store.set('live.test.reload', keepTimers ? 'rearm' : 'drop-rearm')
    await draw()
    store.delete('live.test.reload')
    await clock.advance(5500)
    for (let i = 0; i < 30; i++) await Promise.resolve() // the kit clock does not await the tick callback's promise
  }
  return { $, engine, clock, draw, key, pressSend, pressEnter, closeRuns, claimRuns, submits, state, store, gate, releaseClaim: () => { const r = releaseClaim; releaseClaim = null; if (r) r() }, reload, close: async () => { if (band) await band.unmount(); await $.session.end({ reason: 'exit' }) } }
}

for (const send of ['s', 'button', 'enter'] as const) {
  test('mounted undo by u, then send B exactly once via ' + send, async ($: any, on: any) => {
    const h = await mountedDecide($, on)
    const sendNow = () => send === 's' ? h.key('s') : send === 'button' ? h.pressSend() : h.pressEnter()
    const before = h.store.get(PENDING_KEY)
    await h.key('u') // no countdown: no state change or submission
    expect(h.store.get(PENDING_KEY)).toEqual(before)
    expect(h.closeRuns.length).toBe(0)
    expect(h.submits.length).toBe(0)
    await h.key('a')
    await sendNow()
    expect(JSON.parse(h.store.get(PENDING_KEY) ?? '[]').length, 'first send starts countdown').toBe(1)
    await h.key('u')
    expect(JSON.parse(h.store.get(PENDING_KEY) ?? '[]').length, 'u cancels countdown').toBe(0)
    await h.key('b')
    await sendNow()
    expect(JSON.parse(h.store.get(PENDING_KEY) ?? '[]').length, 'second send starts countdown').toBe(1)
    await h.clock.advance(WINDOW + 2000)
    const registrations = [...h.closeRuns, ...h.claimRuns]
    expect(registrations.length).toBe(1)
    expect(registrations[0][registrations[0].indexOf('--option') + 1]).toBe('Option B')
    expect(h.submits.length).toBe(1)
    expect(h.submits[0]).toContain('Option B')
    await h.close()
  })
}

// 必修 1（undomin5-1224 重寬）：v7.4 的送出不再先種 job——全新選擇（a 鍵挑選項）、真的按送出鍵，走完倒數，
// register.ts 的登記走 registerJob 的 v74 分支：假的 close 叫一次，--id、--option 的值各自正確。
// 從 s 鍵走 v7.4 頁的送出派遣。
test('u4-1: the v7.4 send freezes the job and register.ts registers it with one card store close, called once with the close args', async ($: any, on: any) => {
  const h = await mountedDecide($, on)
  await h.key('2') // 待決
  await h.key('a') // a fresh pick: Option A is selected through the real key layer, nothing is seeded
  await h.key('s') // the picked card is frozen into a v74 job, the countdown starts
  await h.clock.advance(100)
  const mirror = JSON.parse((h.store.get(PENDING_KEY) ?? '[]') as string) as DecideJob[]
  expect(mirror.length, 'the fresh pick is frozen into exactly one job').toBe(1)
  expect(mirror[0].entry, 'the framed page sends with the card store close as its registration').toBe('v74')
  await h.clock.advance(WINDOW + 2000) // the countdown ends; the tick registers through register.ts
  expect(h.closeRuns.length, 'the card store close ran exactly once').toBe(1)
  const argv = h.closeRuns[0]
  expect(argv.some((a: string) => String(a).endsWith('open-decision.js')), 'the close is open-decision.js').toBe(true)
  expect(argv).toContain('close')
  expect(argv[argv.indexOf('--id') + 1], 'the card id travels as the --id value').toBe('pf-0')
  expect(argv[argv.indexOf('--option') + 1], 'the picked option travels as the --option value').toBe('Option A')
  expect(h.submits.length, 'the registered answer went out as one prompt').toBe(1)
  expect(h.submits[0]).toContain('Option A')
  await h.close()
})

// 必修 8（undomin8-1224 重寫）：重載走掛載中的外掛與會拒絕寫入的真引擎。/reload-plugins = register 重跑
// （resetLiveStart；計時器已消失時再 dropLiveTimers）、沒有 session.start，第一個事件是畫面重畫。
// 把 ensureLiveStart 的狀態寫入改回重畫內執行時，u4-8a/u4-8b 會紅（引擎拒絕重畫中的寫入，startLive 不再跑，計時器也不會回來）。
test('u4-8a: a reload during a countdown re-arms the start — the countdown ends into exactly one registration and one send, and the store mirror keeps writing', async ($: any, on: any) => {
  const h = await mountedDecide($, on)
  await h.key('2')
  await h.key('a')
  await h.pressSend() // the real freeze through register.ts's send wiring
  await h.clock.advance(5000) // mid-countdown
  const mirror = JSON.parse((h.store.get(PENDING_KEY) ?? '[]') as string) as DecideJob[]
  expect(mirror.length, 'the frozen job is mirrored').toBe(1)
  await h.reload() // register re-runs; the tick redraws the mounted band and the re-init runs inside that redraw
  await h.clock.advance(WINDOW) // the countdown ends: flip, register, send — once
  const registrations = [...h.closeRuns, ...h.claimRuns]
  expect(registrations.length, 'the countdown sent exactly once: one registration in all').toBe(1)
  expect(h.submits.length, 'the answer went out as one prompt').toBe(1)
  expect(JSON.parse((h.store.get(PENDING_KEY) ?? '[]') as string).length, 'the store mirror kept writing after the reload: the sent job left').toBe(0)
  await h.close()
})

test('u4-8b: a reload while a job is mid-registration shows 這張還沒送出 on the first tick, the card stays unanswered, and the resend registers exactly once', async ($: any, on: any) => {
  const h = await mountedDecide($, on, { hangClaim: true })
  await h.key('2')
  await h.key('a')
  await h.pressSend()
  await h.clock.advance(WINDOW) // the countdown ends: the job flips to `sending`, its registration is in flight
  for (let i = 0; i < 20 && !String(h.store.get(PENDING_KEY)).includes('"stage":"sending"'); i++) {
    await h.clock.advance(200) // the flip's state write is not awaited by the clock
  }
  for (let i = 0; i < 40; i++) await Promise.resolve() // let that write commit before the reload's tidy
  await h.reload() // the first tick after the reload performs the tidy: sending -> unsent
  const shown = mountedText(await h.draw())
  expect(shown, 'the notice shows').toContain('這張還沒送出')
  expect(shown, 'the card is still listed and unanswered').toContain('Question 1')
  await h.releaseClaim() // the late registration result lands: the job is no longer `sending`, so it is dropped
  await h.pressSend() // the card can be sent again: the unsent job re-enters the countdown
  await h.clock.advance(WINDOW + 2000)
  expect(h.claimRuns.length, 'the resend registered exactly once more').toBe(2)
  expect(h.submits.length, 'the resend sent the answer once in all').toBe(1)
  await h.close()
})

test('u4-8c: a reload with no decision cards re-inits cleanly and /live-pane still opens', async ($: any, on: any) => {
  const h = await mountedDecide($, on, { cards: 0 })
  await h.reload()
  await $.command.run({ command: 'live-pane', args: '' }) // the re-registered command still runs
  const shown = mountedText(await h.draw())
  expect(shown, 'the band drew again after the reload').toContain('待決')
  expect(h.claimRuns.length, 'nothing was registered').toBe(0)
  expect(h.submits.length, 'nothing was sent').toBe(0)
  await h.close()
})

test('u4-8d: a reload whose first event is a fresh draw sends exactly once while the old timer is still alive', async ($: any, on: any) => {
  const h = await mountedDecide($, on)
  await h.key('2')
  await h.key('a')
  await h.pressSend()
  await h.clock.advance(5000) // mid-countdown: the old hold timer is alive and the re-arm cancels it before starting one timer
  resetLiveStart()
  h.store.set('live.test.reload', 'rearm')
  await h.draw()
  h.store.delete('live.test.reload')
  await h.clock.advance(WINDOW + 5000)
  const registrations = [...h.closeRuns, ...h.claimRuns]
  expect(registrations.length, 'one registration in all, old timer or new').toBe(1)
  expect(h.submits.length, 'one send in all, old timer or new').toBe(1)
  await h.close()
})

// undomin10-1224: the handles sit on globalThis after /reload-plugins, but the host has already dropped the
// subscriptions. A handle that is still there must not block the new timers. The stale mark cancels the two
// live timers before it installs handles that never fire. Removing that cancel-then-restart in ensureLiveStart
// leaves this red: the countdown never fires.
test('u4-8e: a reload whose handles remain but never fire starts fresh timers — one registration and one send', async ($: any, on: any) => {
  const h = await mountedDecide($, on)
  await h.key('2')
  await h.key('a')
  await h.pressSend()
  await h.clock.advance(5000) // mid-countdown
  const g = globalThis as { __apLiveProc?: { started: boolean; rearmed: boolean; tidy: boolean; timer?: { cancel: () => void }; hold?: { cancel: () => void } } }
  if (g.__apLiveProc !== undefined) {
    if (g.__apLiveProc.timer !== undefined) g.__apLiveProc.timer.cancel()
    if (g.__apLiveProc.hold !== undefined) g.__apLiveProc.hold.cancel()
    const dead = { cancel() { /* empty: this handle never fires and cancelling it does nothing */ } }
    g.__apLiveProc.timer = dead
    g.__apLiveProc.hold = dead
    g.__apLiveProc.started = true
  }
  resetLiveStart()
  // plugin sandbox: the mark installs the dead handles on the plugin's proc, then ensureLiveStart restarts
  h.store.set('live.test.reload', 'stale')
  await h.draw()
  h.store.delete('live.test.reload')
  await h.clock.advance(5500) // the first tick does the tidy and starts the hold timer
  await h.clock.advance(WINDOW)
  const registrations = [...h.closeRuns, ...h.claimRuns]
  expect(registrations.length, 'the fresh countdown registered once').toBe(1)
  expect(h.submits.length, 'the fresh countdown sent once').toBe(1)
  await h.close()
})

// The old subscriptions are still live. The re-arm cancels them and starts one replacement, so the countdown
// is not delivered twice.
test('u4-8f: a reload while the old timers are still alive registers once and sends once', async ($: any, on: any) => {
  const h = await mountedDecide($, on)
  await h.key('2')
  await h.key('a')
  await h.pressSend()
  await h.clock.advance(5000)
  await h.reload(true) // resetLiveStart, leave the live subscriptions for ensureLiveStart to cancel
  await h.clock.advance(WINDOW)
  const registrations = [...h.closeRuns, ...h.claimRuns]
  expect(registrations.length, 'one registration in all').toBe(1)
  expect(h.submits.length, 'one send in all').toBe(1)
  await h.close()
})

// undomin11-1224: the tidy write lands, then the DECIDE read fails once and comes back null. The flag stays set
// and the next tick starts the one hold timer. Clearing the flag on that null (the pre-fix path) leaves this
// red: nothing is registered and nothing is sent.
test('u4-8g: a reload whose tidy write lands and the next DECIDE read fails once still registers once and sends once', async ($: any, on: any) => {
  const h = await mountedDecide($, on)
  await h.key('2')
  await h.key('a')
  await h.pressSend()
  await h.clock.advance(5000) // mid-countdown; the reload drops this timer
  resetLiveStart()
  dropLiveTimers()
  h.store.set('live.test.reload', 'drop-rearm')
  await h.draw() // ensureLiveStart records the tidy; the write waits for the tick, where a render cannot write
  h.store.delete('live.test.reload')
  h.store.set('live.test.decideRead', 'miss-once') // the read after the landed write fails once and comes back null
  await h.clock.advance(5500) // first tick: the write lands, the following read is null, the flag stays
  for (let i = 0; i < 30; i++) await Promise.resolve()
  expect(h.store.get('live.test.decideRead'), 'the failed read was consumed once').toBe('spent')
  await h.clock.advance(5500) // second tick: the read succeeds and one hold timer starts
  for (let i = 0; i < 30; i++) await Promise.resolve()
  await h.clock.advance(WINDOW)
  const registrations = [...h.closeRuns, ...h.claimRuns]
  expect(registrations.length, 'the retried tidy registered once').toBe(1)
  expect(h.submits.length, 'the retried tidy sent once').toBe(1)
  await h.close()
})


// These entry tests share the real queue with register.ts; injected deps can model both writable and read-only hosts.
async function queuedRefusal() {
  let refused = false
  const gate = { deny: 1, attempts: 0, reads: 0, invalidations: 0 }
  const m = make({ post: async () => { refused = true; throw new Error('prompt refused') } })
  await m.pick('d-a', 0)
  await m.press()
  const inner = m.h.deps.update
  m.h.deps.update = async fn => {
    if (refused) gate.attempts++
    if (refused && gate.deny > 0) { gate.deny--; throw new Error('write refused') }
    await inner(fn)
  }
  await m.tickFire(WINDOW)
  await m.settle()
  expect(gate.attempts, 'the initial rollback was refused once').toBe(1)
  expect(m.h.st.sent['d-a']).toBeDefined()
  expect((m.h.st.pending ?? []).length).toBe(0)
  return { m, gate }
}
function rollbackEngine(m: ReturnType<typeof make>, gate: { reads: number; invalidations: number }) {
  return {
    clock: { now: async () => m.h.clock },
    state: { get: async () => { gate.reads++; return { value: m.h.st } }, set: async () => ({ value: undefined }) },
    ui: { invalidate: async () => { gate.invalidations++ } },
    store: { set: async () => undefined },
    session: { cwd: async () => '/fixture' },
    fs: { read: async () => '', write: async () => undefined },
  } as any
}
test('a refused rollback is retried by one real move key before drawing', async () => {
  const { m, gate } = await queuedRefusal()
  await frameKey(rollbackEngine(m, gate), { kind: 'move', by: 1 })
  expect(jobOf(m.h.st, 'd-a')?.stage, 'the move alone restores the job').toBe('unsent')
  expect(jobOf(m.h.st, 'd-a').answerId).toBe(AID)
  expect(m.h.st.sent['d-a']).toBeUndefined()
  expect(v74Draw(m.h.st).body.join('\n')).toContain('這張還沒送出')
  expect(v74Draw(m.h.st).actions.flatMap(a => a.presses)).toContain('submit')
})

for (const send of ['button', 's'] as const) {
  test('mounted tick restores refused rollback without another key: ' + send, async ($: any, on: any) => {
    let observed: DecideState = NO_DECIDE
    let override = false
    on('state.get', async (_: any, e: any, next: any) => {
      if (e.key !== 'decide') return next(e)
      if (override) return { value: { value: observed, version: 100 } }
      const result = await next(e)
      if (result.value?.value) observed = result.value.value
      return result
    })
    on('state.set', (_: any, e: any, next: any) => {
      if (!override || e.key !== 'decide') return next(e)
      observed = e.value?.value ?? e.value
      return { value: undefined }
    })
    const h = await mountedDecide($, on)
    await h.key('a')
    const sendPress = () => send === 's' ? h.key('s') : h.pressSend()
    await sendPress()
    override = true
    expect((observed.pending ?? []).length).toBe(1)
    let refused = false
    let denied = 0
    const deps: SendDeps = {
      now: async () => T0 + WINDOW + 6000,
      read: async () => observed,
      update: async fn => { if (refused && denied === 0) { denied++; throw new Error('write refused') }; observed = fn(observed) },
      pool: () => [],
      register: async () => ({ ok: true, answer_id: AID, reason: null }),
      post: async () => { refused = true; throw new Error('prompt refused') },
    }
    let due: DecideJob[] = []
    await tickHold(deps, batch => { due = [...batch] })
    await h.clock.advance(1000) // the real countdown timer sees the flip and stops
    await sendNow(deps, due)
    for (let i = 0; i < 20; i++) await Promise.resolve()
    expect(refused).toBe(true)
    expect(denied).toBe(1)
    expect((await deps.read()).sent['pf-0']).toBeDefined()
    await h.clock.advance(5000)
    await liveTick(h.engine)
    for (let i = 0; i < 20; i++) await Promise.resolve()
    expect(observed.pending?.[0]?.stage, 'tick restored job').toBe('unsent')
    expect(mountedText(await h.draw())).toContain('這張還沒送出')
    await sendPress()
    expect(observed.pending?.[0]?.stage, 'the restored answer can start another countdown').toBe('holding')
    await h.close()
  })
}
