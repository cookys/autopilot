import { test, expect, mock } from 'claude-code/testing'
import { mountSurface, hotkeyOn, cardPos } from './dock-twin.testkit'

const cards = Array.from({ length: 5 }, (_, i) => ({ id: 'v74-scroll-' + i, title: 'Card ' + (i + 1) }))
const walk = n => !n || typeof n !== 'object' ? [] : Array.isArray(n) ? n.flatMap(walk) : [n, ...walk(n.children)]
const text = n => typeof n === 'string' ? n : Array.isArray(n) ? n.map(text).join('') : n?.props?.width === 0 || n?.props?.height === 0 ? '' : text(n?.children ?? [])

async function host($, on, maxRows = 34, dock = false) {
  const root = '/fixture/v74-frame-scroll'
  const now = Date.parse('2026-11-01T00:00:00Z')
  const clock = mock.clock(on, { now })
  on('env.get', (_, e) => ({ value: e.name === 'HOME' ? root : e.name === 'AUTOPILOT_LOCALE' ? 'zh-TW' : undefined }))
  on('fs.read', (_, e) => { if (e.path.endsWith('/.git/HEAD')) return { value: 'ref: refs/heads/main\n' }; throw new Error('ENOENT') })
  on('fs.exists', () => ({ value: false }))
  on('fs.write', () => ({ value: undefined }))
  on('fs.list', () => ({ value: [] }))
  on('fs.stat', (_, e) => ({ value: { kind: e.path === root ? 'dir' : 'file', size: 1, mtimeMs: 0, isLink: false, realPath: e.path } }))
  on('config.list', () => ({ value: [] }))
  on('session.id', () => ({ value: 'v74-frame-scroll-fixture' }))
  on('session.cwd', () => ({ value: root }))
  on('session.root', () => ({ value: root }))
  on('session.start', () => ({ cwd: root }))
  on('session.end', () => ({ sessionId: 'v74-frame-scroll-fixture' }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.invalidate', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.focus', () => ({ value: undefined }))
  on('ui.scroll', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.panes', () => ({ value: [] }))
  on('ui.close', () => ({ value: undefined }))
  on('process.run', (_, e) => ({
    value: {
      exitCode: e.argv.includes('decision') ? 0 : 1,
      stdout: e.argv.includes('decision') ? JSON.stringify({
        cards: cards.map((c, i) => ({
          card: {
            card_id: c.id,
            title: c.title,
            question: 'Question ' + (i + 1),
            background: i === 0
              ? Array.from({ length: 80 }, (_, n) => 'Background line ' + n).join('\n') + '\nMOUNTED-END'
              : 'Short background ' + (i + 1),
            options: [{ label: 'Option A', description: 'Option detail' }],
            recommendation: 'Option A',
          },
        })),
      }) : '',
      stderr: '',
      isStdoutTruncated: false,
      isStderrTruncated: false,
    },
  }))
  on('ui.render', { component: 'AbovePrompt' }, () => ({ type: 'engine', ref: 0 }))

  await $.session.start({ surface: 'terminal', cwd: root })
  await clock.advance(5000)
  await $.command.run({ command: 'live-pane', args: '' })

  let band
  const draw = async () => {
    if (band) await band.unmount()
    band = await mountSurface($, { dock, cols: dock ? 209 : 199, maxRows, rows: 50 })
    return await band.drawn()
  }

  const key = async letter => {
    const tree = await draw()
    const button = await hotkeyOn(band, letter)
    expect(button !== undefined, 'registered hotkey ' + letter).toBe(true)
    await band.press({ key: button.props.key })
    await clock.advance(50)
    return await draw()
  }

  await draw()
  await key('2')
  // Panewidth 1223: at 199 / 209 cols the two-column left list carries the card:N buttons;
  // the first card is the cursor, so its row is plain text and only the other cards
  // are buttons. Press the second card's row to open the two-column view, then k
  // back to card 0 — the long-background card the scroll tests exercise.
  {
    const tree = await draw()
    const row = walk(tree).find(n => n.type === 'Button' && /^card:1$/.test(String(n.props?.key)))
    expect(row !== undefined, 'card row is clickable').toBe(true)
    await band.press({ key: row.props.key })
    await clock.advance(50)
    await draw()
    const kBtn = walk(await draw()).find(n => n.type === 'Button' && n.props?.hotkey === 'k')
    expect(kBtn !== undefined, 'k hotkey registered').toBe(true)
    await band.press({ key: kBtn.props.key })
    await clock.advance(50)
    await draw()
  }
  return { draw, key, close: async () => { await band.unmount(); await $.session.end({ reason: 'exit' }) } }
}

// 01MB34RQ: scrolling is the same promise on both surfaces
for (const w of [{ tag: ' (box 199)', dock: false, at: { component: 'AbovePrompt', requestId: 'above-prompt' } }, { tag: ' (dock)', dock: true, at: { component: 'Pane', requestId: 'autopilot-live' } }] as const) {
test('v7.4 frame: ui.scroll by=50 scrolls detail without changing card, by=-50 returns, bottom clamps' + w.tag, async ($, on) => {
  // Panewidth 1223: the host opens card 1 then k back to card 0 (the 80-line
  // background), so the two-column head reads 卡 #01 / 5 and the detail scrolls
  // independently.
  const h = await host($, on, 34, w.dock)
  const initial = text(await h.draw())
  expect(cardPos(initial)).toBe('卡 #01 / 5')

  const scroll = by => $.ui.scroll({
    ...w.at,
    by,
    offset: 0,
    bodyRows: 34,
    contentRows: 34,
    origin: { kind: 'person' },
  })

  await scroll(50)
  const afterDown = text(await h.draw())
  expect(afterDown).not.toBe(initial)
  expect(cardPos(afterDown)).toBe('卡 #01 / 5')
  expect(afterDown).toContain('上面還有')

  await scroll(-50)
  const afterUp = text(await h.draw())
  expect(cardPos(afterUp)).toBe('卡 #01 / 5')
  // Panefix1224: a scroll step is relative and clamps to one drawn window (a PgDn
  // walk must pass through every window, never jump straight to the end), so
  // down 50 then up 50 lands back at the top: no unseen-rows-above count.
  expect(afterUp, 'by=-50 returns to the top without changing card').not.toContain('上面還有')

  let prev = afterUp
  for (let i = 0; i < 20; i++) {
    await scroll(50)
    const cur = text(await h.draw())
    expect(cardPos(cur)).toBe('卡 #01 / 5')
    if (cur === prev) break
    prev = cur
  }
  await scroll(50)
  expect(text(await h.draw())).toBe(prev)

  await h.close()
})

test('v7.4 frame: ui.focus step scrolls detail 1 line without changing card, key(j) resets scroll' + w.tag, async ($, on) => {
  // Panewidth 1223: in the two-column draw a focus step is an arrow step, so
  // it moves the cursor (卡 #01 -> 卡 #02); j then moves to 卡 #03 and the
  // detail resets with the card.
  const h = await host($, on, 34, w.dock)
  const before = text(await h.draw())
  expect(cardPos(before)).toBe('卡 #01 / 5')

  await $.ui.focus({
    ...w.at,
    element: 'tab:dispatch',
    origin: { kind: 'person' },
  })
  const afterFocus = text(await h.draw())
  expect(afterFocus).not.toBe(before)
  // the box draws two columns, so an arrow step walks the cards; the Pane is one column, so it scrolls the card one line
  if (w.dock) expect(cardPos(afterFocus)).toBe('卡 #01 / 5')
  else expect(cardPos(afterFocus)).toBe('卡 #02 / 5')
  if (w.dock) expect(afterFocus).toContain('上面還有 1')
  else expect(afterFocus).not.toContain('上面還有')

  const nextCard = text(await h.key('j'))
  expect(cardPos(nextCard)).toBe(w.dock ? '卡 #02 / 5' : '卡 #03 / 5')
  expect(nextCard).not.toContain('上面還有')

  await h.close()
})
}
