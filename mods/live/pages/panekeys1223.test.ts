// mods/live/pages/panekeys1223.test.ts — PM panel 待決 page: arrows / wheel / PgUp / PgDn in the
// list layer and in the expanded single card. Drives the mounted host the same way
// pending-scroll-r2.test.ts does: real key events through $.ui.scroll (the host arrow / wheel /
// page event) and real hotkey presses through band.press, never a direct call into a handler.
// The PANEKEYS_DUMP environment variable writes the screen text before and after every key into
// that dir (through the host fs hook) when set; unset, nothing is written.
import { test, expect, mock } from 'claude-code/testing'
import { frameHintText, frameHintShort, frameHintMin } from './frame'
import { PAGES } from './index'
import { decidePage } from './decide'
import { makeT } from '../i18n'
import { decideListMode } from './layout'
import { routeKey } from './keys'

const walk = (n: any): any[] => !n || typeof n !== 'object' ? [] : Array.isArray(n) ? n.flatMap(walk) : [n, ...walk(n.children)]
const text = (n: any): string => typeof n === 'string' ? n : Array.isArray(n) ? n.map(text).join('') : n?.props?.width === 0 || n?.props?.height === 0 ? '' : text(n?.children ?? [])

async function host($: any, on: any, cards: number, firstBgLines: number, geo: { cols: number; rows: number; maxRows: number } = { cols: 120, rows: 30, maxRows: 10 }) {
  const root = '/fixture/panekeys1223'
  const now = Date.parse('2026-11-01T00:00:00Z')
  const clock = mock.clock(on, { now })
  on('env.get', (_, e: any) => ({ value: e.name === 'HOME' ? root : e.name === 'AUTOPILOT_LOCALE' ? 'zh-TW' : undefined }))
  on('fs.read', (_, e: any) => { if (e.path.endsWith('/.git/HEAD')) return { value: 'ref: refs/heads/main\n' }; throw new Error('ENOENT') })
  on('fs.exists', () => ({ value: false }))
  on('fs.write', () => ({ value: undefined }))
  on('fs.list', () => ({ value: [] }))
  on('fs.stat', (_, e: any) => ({ value: { kind: e.path === root ? 'dir' : 'file', size: 1, mtimeMs: 0, isLink: false, realPath: e.path } }))
  on('config.list', () => ({ value: [] }))
  on('session.id', () => ({ value: 'panekeys-fixture' }))
  on('session.cwd', () => ({ value: root }))
  on('session.root', () => ({ value: root }))
  on('session.start', () => ({ cwd: root }))
  on('session.end', () => ({ sessionId: 'panekeys-fixture' }))
  on('command.register', (_, e: any) => ({ value: { command: e.name } }))
  on('ui.invalidate', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.focus', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.panes', () => ({ value: [] }))
  on('ui.close', () => ({ value: undefined }))
  on('process.run', (_, e: any) => ({ value: { exitCode: e.argv.includes('decision') ? 0 : 1, stdout: e.argv.includes('decision') ? JSON.stringify({ cards: Array.from({ length: cards }, (_, i) => ({ card: { card_id: 'pk-' + i, title: 'Card ' + (i + 1), question: 'Question ' + (i + 1), background: i === 0 ? Array.from({ length: firstBgLines }, (_, n) => 'Background line ' + n).join('\n') + '\nMOUNTED-END' : 'Short background', options: [{ label: 'Option A', description: 'Option detail' }], recommendation: 'Option A' } })) }) : '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('ui.render', { component: 'AbovePrompt' }, () => ({ type: 'engine', ref: 0 }))
  await $.session.start({ surface: 'terminal', cwd: root })
  await clock.advance(5000)
  await $.command.run({ command: 'live-pane', args: '' })
  let band: any
  let seq = 0
  let dumpDir: string | undefined
  const dump = (name: string, body: string) => {
    // PANEKEYS_DUMP=<dir> writes the screen text before and after every key into that dir
    // (unset: nothing is written). The write goes through the host fs hook, the only I/O a
    // hooks-module test may use; the test harness records the write instead of touching disk.
    if (dumpDir === undefined) {
      const v = typeof process !== 'undefined' && process.env ? process.env.PANEKEYS_DUMP : undefined
      dumpDir = typeof v === 'string' && v !== '' ? v : ''
    }
    if (dumpDir) void $.fs.write(dumpDir + '/' + name, body).catch(() => undefined)
  }
  const draw = async (tag = '') => {
    if (band) await band.unmount()
    band = await $.ui.mount({ plugin: 'autopilot', surface: 'terminal', component: 'AbovePrompt', requestId: 'above-prompt', props: { bodyColumns: geo.cols, maxRows: geo.maxRows }, viewport: { columns: geo.cols, rows: geo.rows, isFullscreen: true } })
    const tree = await band.drawn()
    if (tag !== '') dump('panekeys-' + String(++seq).padStart(3, '0') + '-' + tag + '.txt', text(tree))
    return tree
  }
  const scroll = async (by: number, tag: string, bodyRows: number | null = 10) => {
    const before = text(await draw('before-' + tag))
    await $.ui.scroll({ component: 'AbovePrompt', requestId: 'above-prompt', by, offset: 0, ...(bodyRows === null ? {} : { bodyRows }), contentRows: 10, origin: { kind: 'person' } })
    await clock.advance(500)
    const after = text(await draw('after-' + tag))
    return { before, after }
  }
  const key = async (letter: string) => {
    const tree = await draw()
    const button = walk(tree).find((n: any) => n.type === 'Button' && n.props?.hotkey === letter)
    expect(button !== undefined, 'registered hotkey ' + letter).toBe(true)
    await band.press({ key: button.props.key })
    await clock.advance(50)
    return text(await draw())
  }
  await draw()
  await key('2')
  return { draw, scroll, key, close: async () => { await band.unmount(); await $.session.end({ reason: 'exit' }) } }
}

const countRow = (s: string, n: number) => s.includes('卡 #' + String(n).padStart(2, '0') + ' / ')

test('panekeys1223: list of 6 — arrows, PgUp/PgDn and wheel walk the cursor and stop at the ends', async ($: any, on: any) => {
  const h = await host($, on, 6, 2)
  expect(text(await h.draw())).toContain('e 或點列打開卡片（1/6）')
  expect(text(await h.draw())).toContain('‣ 01 Card 1')
  const down1 = await h.scroll(1, 'down1')
  expect(down1.after).toContain('‣ 02 Card 2')
  expect(down1.after).toContain('e 或點列打開卡片（2/6）')
  const down2 = await h.scroll(1, 'down2')
  expect(down2.after).toContain('‣ 03 Card 3')
  const up = await h.scroll(-1, 'up')
  expect(up.after).toContain('‣ 02 Card 2')
  const pageDown = await h.scroll(10, 'pgdn')
  expect(pageDown.after).toContain('‣ 06 Card 6') // one drawn page (4 cards) down from card 2, clamped at the end
  expect(pageDown.after).toContain('↑ 上面還有')
  expect(pageDown.after).not.toContain('下面還有')
  const last = await h.scroll(10, 'pgdn-last')
  expect(last.after).toBe(last.before) // at the end: holds, no wrap
  const pageUp = await h.scroll(-10, 'pgup')
  expect(pageUp.after).toContain('‣ 02 Card 2') // one drawn page up from card 6
  const wheel = await h.scroll(3, 'wheel')
  expect(wheel.after).toContain('‣ 03 Card 3') // a wheel notch of 3 rows moves one card (from card 2), never a page
  expect(wheel.after).not.toContain('‣ 06 Card 6')
  await h.close()
})

test('panekeys1223: list of 20 — arrows move one, PgDn jumps a drawn page, list follows the cursor', async ($: any, on: any) => {
  const h = await host($, on, 20, 2)
  const down1 = await h.scroll(1, 'down1')
  expect(down1.after).toContain('‣ 02 Card 2')
  const down2 = await h.scroll(1, 'down2')
  expect(down2.after).toContain('‣ 03 Card 3')
  const up = await h.scroll(-1, 'up')
  expect(up.after).toContain('‣ 02 Card 2')
  const pageDown = await h.scroll(10, 'pgdn')
  expect(pageDown.after).toContain('‣ 06 Card 6') // one drawn page (4 cards) down from card 2
  expect(pageDown.after).not.toContain('‣ 02 Card 2')
  expect(pageDown.after).toContain('↑ 上面還有')
  expect(pageDown.after).toContain('↓ 下面還有')
  const pageUp = await h.scroll(-10, 'pgup')
  expect(pageUp.after).toContain('‣ 02 Card 2') // one drawn page up from card 6
  const wheel = await h.scroll(3, 'wheel')
  expect(wheel.after).toContain('‣ 03 Card 3') // by=3 (a wheel notch) is one card
  const noRows = await h.scroll(3, 'wheel-no-bodyrows', null)
  expect(noRows.after).toContain('‣ 04 Card 4') // an event with no bodyRows is one card
  const bigWheel = await h.scroll(3, 'wheel-small-body', 3)
  expect(bigWheel.after).toContain('‣ 08 Card 8') // |by| >= bodyRows is a page (4 cards) from card 4
  const back = await h.scroll(-10, 'pgup-again')
  expect(back.after).toContain('‣ 04 Card 4')
  // PgDn is a page step, never a jump to the end: repeat it until the cursor holds at the last card.
  let end = await h.scroll(10, 'end1')
  end = await h.scroll(10, 'end2')
  end = await h.scroll(10, 'end3')
  end = await h.scroll(10, 'end4')
  expect(end.after).toContain('‣ 20 Card 20')
  expect(end.after).toContain('↑ 上面還有')
  expect(end.after).not.toContain('下面還有')
  const hold = await h.scroll(10, 'end-hold')
  expect(hold.after.replace(/\d+ 秒前更新/, '')).toBe(hold.before.replace(/\d+ 秒前更新/, '')) // at the end: holds, no wrap
  await h.close()
})

test('panekeys1223: expanded long card — arrows and wheel scroll the body, PgUp/PgDn turn a page, cursor stays', async ($: any, on: any) => {
  // First expand card 1 with e, then arrows/wheel/PgUp/PgDn must scroll the open card's
  // background, never move the cursor. Panewidth 1223: at 120 cols the expanded card is the
  // single-column view, whose head reads 第 1 張 instead of 卡 #01 / 3.
  const h = await host($, on, 3, 80)
  expect(text(await h.draw())).toContain('‣ 01 Card 1')
  await h.key('e')
  const expanded = text(await h.draw())
  expect(expanded).toContain('第 1 張，共 3 張')
  expect(expanded).toContain('Background line 0')
  const first = await h.scroll(1, 'down1')
  expect(first.after).toContain('第 1 張，共 3 張')
  expect(first.after).toContain('Background line 0') // first row is still on screen after one row of scroll
  expect(first.after).not.toBe(expanded)
  const second = await h.scroll(1, 'down2')
  expect(second.after).not.toBe(first.after)
  expect(second.after).toContain('第 1 張，共 3 張')
  const up = await h.scroll(-1, 'up')
  expect(up.after).not.toBe(second.after)
  expect(up.after).toContain('第 1 張，共 3 張')
  const pageDown = await h.scroll(10, 'pgdn')
  expect(pageDown.after).not.toBe(up.after)
  expect(pageDown.after).toContain('第 1 張，共 3 張')
  const pageUp = await h.scroll(-10, 'pgup')
  expect(pageUp.after).not.toBe(pageDown.after)
  expect(pageUp.after).toContain('第 1 張，共 3 張')
  const wheel = await h.scroll(3, 'wheel')
  expect(wheel.after).not.toBe(pageUp.after)
  expect(wheel.after).toContain('第 1 張，共 3 張')
  await h.close()
})

test('panewidth1223: 200 columns — arrow changes the right card, PgDn scrolls the right body only', async ($: any, on: any) => {
  const h = await host($, on, 6, 40, { cols: 200, rows: 30, maxRows: 30 })
  const initial = text(await h.draw())
  expect(initial).toContain('│') // two-column grid
  expect(initial).toContain('卡 #01 / 6')
  expect(initial).toContain('Question 1')
  const down = await h.scroll(1, 'pw200-down')
  expect(down.after).toContain('卡 #02 / 6')
  expect(down.after).toContain('Question 2')
  expect(down.after).not.toContain('Question 1')
  const up = await h.scroll(-1, 'pw200-up')
  expect(up.after).toContain('卡 #01 / 6')
  expect(up.after).toContain('Question 1')
  const pageDown = await h.scroll(9, 'pw200-pgdn')
  expect(pageDown.after).toContain('卡 #01 / 6') // cursor card unchanged
  expect(pageDown.after).not.toBe(pageDown.before) // right body moved
  expect(pageDown.after).toContain('Background line')
  expect(pageDown.after).toContain('↓ 下面還有') // unseen rows still named
  await h.close()
})

test('panewidth1223: 200 columns — PANEKEYS_DUMP writes the full screen', async ($: any, on: any) => {
  const h = await host($, on, 6, 2, { cols: 200, rows: 30, maxRows: 30 })
  const screen = text(await h.draw('panewidth1223-200x6'))
  expect(screen).toContain('│')
  expect(screen).toContain('卡 #01 / 6')
  await h.close()
})

test('panewidth1223: 159 columns — PANEKEYS_DUMP writes the single-column screen', async ($: any, on: any) => {
  const h = await host($, on, 6, 2, { cols: 159, rows: 30, maxRows: 30 })
  await h.key('e') // open the first card out of the list layer
  const screen = text(await h.draw('panewidth1223-159x6'))
  expect(screen).toContain('第 1 張，共 6 張')
  expect(screen).not.toContain('卡 #01 / 6')
  await h.close()
})

test('panewidth1223: 80 columns — PANEKEYS_DUMP writes the narrow screen', async ($: any, on: any) => {
  const h = await host($, on, 6, 2, { cols: 80, rows: 30, maxRows: 30 })
  await h.key('e') // open the first card out of the list layer
  const screen = text(await h.draw('panewidth1223-80x6'))
  expect(screen).toContain('第 1 張，共 6 張')
  await h.close()
})

test('panekeys1223: every bottom-hint key is live on every page, both widths, both locales', () => {
  // The hint is built from the same decideListMode the frame renders with; a key the hint names
  // must route to something that is not none / pass / button. A move-type action (move, movePage,
  // scroll, ask_move) must also carry a non-zero `by` with the right sign: ArrowUp / k / PgUp are -1,
  // ArrowDown / j / PgDn are 1. This checks the routing only; that the cursor really moves is proved
  // by the host tests earlier in this file.
  // The hint spells PgUp/PgDn; the key table spells PageUp/PageDown — map before routing.
  const pageById = new Map(PAGES.map(p => [p.id, p]))
  const keysFor = (hint: string): string[] => {
    const out = new Set<string>()
    for (const m of hint.matchAll(/\b(Enter|Escape|PgUp|PgDn|ArrowUp|ArrowDown)\b/g)) out.add(m[1])
    if (hint.includes('↑↓')) { out.add('ArrowUp'); out.add('ArrowDown') }
    if (hint.includes('↑') && !hint.includes('↑↓')) out.add('ArrowUp')
    if (hint.includes('↓') && !hint.includes('↑↓')) out.add('ArrowDown')
    for (const m of hint.matchAll(/(?<![A-Za-z0-9])([a-z])\//g)) out.add(m[1])
    for (const m of hint.matchAll(/(?<![A-Za-z0-9])([a-z])\/([a-z])(?![A-Za-z0-9])/g)) { out.add(m[1]); out.add(m[2]) } // j/k: both sides
    for (const m of hint.matchAll(/(?<![A-Za-z0-9])\/([a-z])(?![A-Za-z0-9])/g)) out.add(m[1])
    for (const letter of ['e', 'w', 'l', 'm', 'f', 'u']) if (new RegExp(`(?<![A-Za-z0-9])${letter}(?=[ ·])`).test(hint)) out.add(letter)
    return [...out]
  }
  const dead: string[] = []
  const checked = new Set<string>()
  for (const locale of ['zh-TW', 'en'] as const) {
    const t = makeT(locale)
    for (const id of ['now', 'decide', 'ask', 'dispatch', 'review', 'spend', 'hygiene', 'fleet', 'todo', 'help', 'pet'] as const) {
      const page = pageById.get(id)!
      for (const cols of [120, 40]) {
        const ctx = { live: null, console: null, size: { cols, rows: 14 }, bodyColumns: cols, maxRows: 14, box: true as const, t, nowMs: 0, v74: { pm: null, pmFetchedMs: null, decide: [{ id: 'h1', title: 'H1', question: 'Q1', background: 'B1', options: [{ label: 'A', detail: '' }] }, { id: 'h2', title: 'H2', question: 'Q2', background: 'B2', options: [{ label: 'A', detail: '' }] }], todo: [], nav: { cursor: 0, picks: {}, notes: {}, noteMode: false } }, decide: { cursor: 0, picks: {}, notes: {}, textMode: false, textBuf: '', opt: null, compactExpanded: id === 'decide' && cols === 40 } } as never
        for (const hint of [frameHintText(page, ctx), frameHintShort(page, ctx), frameHintMin(page, ctx)]) {
          if (hint === '') continue
          for (const key of keysFor(hint)) {
            if (key === 'Enter' || key === 'Escape') continue // Enter is the focused Button's; Esc is the close path
            const st = { page: id, paneFocus: true, focusedButton: false, textMode: false, compactExpanded: id === 'decide' && cols === 40, cardCount: 2, wide: false, maxRows: 14 }
            const act = routeKey(key === 'PgUp' ? 'PageUp' : key === 'PgDn' ? 'PageDown' : key, st)
            checked.add(key)
            if (act.kind === 'none' || act.kind === 'pass' || act.kind === 'button') dead.push(`${locale} ${id} ${cols} ${key} -> ${JSON.stringify(act)}`)
            else if (act.kind === 'move' || act.kind === 'movePage' || act.kind === 'scroll' || act.kind === 'ask_move') {
              const want = key === 'ArrowUp' || key === 'k' || key === 'PgUp' ? -1 : key === 'ArrowDown' || key === 'j' || key === 'PgDn' ? 1 : null
              const by = (act as { by?: number }).by
              if (by === 0 || by === undefined || (want !== null && by !== want)) dead.push(`${locale} ${id} ${cols} ${key} -> wrong by ${JSON.stringify(act)}`)
            }
          }
        }
      }
    }
  }
  // Guard against an empty scan: the letter keys must really have been seen and routed.
  expect(checked.has('w'), 'w was checked').toBe(true)
  expect(checked.has('e') || checked.has('l'), 'e or l was checked').toBe(true)
  expect(checked.has('j') && checked.has('k'), 'j and k were checked').toBe(true)
  expect(dead.join('\n')).toBe('')
})

// Panewidth 1223: the single-column expanded card is the scrollable detail under a
// 第 1 張，共 N 張 count head (no (k/n) pick prefix), and the decide box caps at
// 100 cols. Panefix1224: the shortest hint is back at its old length, so the
// 「l 回清單」 guard runs at 80/90 again — a blank hint fails.
for (const cols of [80, 90]) {
  test(`panekeys1223: expanded single card at ${cols} cols x 24 rows really draws the 「l 回清單」 hint (a blank hint fails)`, async ($: any, on: any) => {
    const h = await host($, on, 6, 30, { cols, rows: 24, maxRows: 6 })
    expect(text(await h.draw()), `list at ${cols}`).toContain('‣ 01 Card 1')
    await h.key('e')
    const expanded = text(await h.draw())
    expect(expanded, `expanded at ${cols}`).toContain('第 1 張，共 6 張')
    expect(expanded, `expanded at ${cols}`).toContain('Card 1：Question 1')
    expect(expanded, `back-to-list hint at ${cols}`).toContain('l 回清單')
    await h.close()
  })
}
