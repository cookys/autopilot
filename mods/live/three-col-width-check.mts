// mods/live/three-col-width-check.mts — PM 01M8KBE3 deliverable: 三欄每一列的寬度用腳本驗證.
// Renders the 待決 host box with cards + 等你動手 + 我問 at the ruled sizes and prints, per row, the measured display width
// and the display columns of the two separators, then checks the invariants (left 40, right 65, separators aligned, no row wider
// than the pane; <160 falls back to the two-column layout). usage: node --import ./scripts/lib/ts-ext-register.js mods/live/three-col-width-check.mts
import { decidePage, NO_NAV } from './pages/decide.ts'
import { makeT } from './i18n.ts'
import { displayWidth } from './model.ts'

const t = makeT('zh-TW')
const stamp = Date.parse('2026-11-29T09:00:00Z')

const cards = Array.from({ length: 3 }, (_, i) => ({
  id: 'd-3c' + i,
  title: '合併計畫 ' + i,
  question: '要不要合併這一輪的修正？',
  background: i === 0 ? '第 01 行：背景說明。\n第 02 行：更多背景，讓中欄有內容可捲。' : null,
  options: [
    { label: '可以合併', detail: '', recommended: true },
    { label: '先不要', detail: '', recommended: false },
  ],
}))
const aw = [{ id: 'd-aw01', title: '插電', question: '插電？', operator_steps: ['到機櫃把第二槽電源線插好', '回到這張卡按完成'] }]
const asks = [
  { at: '2026-11-29T08:20:00Z', status: '未答', ask: '部署腳本是否需要手動切換環境變數？', answer: null },
  { at: '2026-11-29T08:00:00Z', status: '未答', ask: '快取預熱腳本要跑多久？', answer: null },
]

const ctxOf = (cols: number, rows: number) => ({
  live: null, console: null, size: { cols, rows }, t, nowMs: stamp, box: true, maxRows: rows,
  decide: { ...NO_NAV, picks: {}, notes: {}, asks },
  v74: { decide: cards, awaiting: aw, pm: null, todo: null, nav: { cursor: 0, picks: {}, notes: {}, noteMode: false } },
}) as never

let fails = 0
const check = (cond: boolean, label: string): void => {
  if (!cond) { fails += 1; console.log('  FAIL ' + label) }
}

for (const [cols, rows] of [[209, 49], [164, 40], [160, 30], [159, 30]] as const) {
  const body = decidePage.render(ctxOf(cols, rows)).body
  console.log(`\n== ${cols}x${rows} (${cols >= 160 ? 'three columns' : 'two columns, below the 160 floor'}) ==`)
  let threeSeen = 0
  for (let i = 0; i < body.length; i++) {
    const row = body[i]
    const s = row.map((seg) => seg.text).join('')
    const w = row.reduce((acc, seg) => acc + displayWidth(seg.text), 0)
    const i1 = s.indexOf('│')
    const i2 = i1 < 0 ? -1 : s.indexOf('│', i1 + 1)
    const c1 = i1 < 0 ? -1 : displayWidth(s.slice(0, i1))
    const c2 = i2 < 0 ? -1 : displayWidth(s.slice(0, i2))
    const head = s.trim().slice(0, 24)
    console.log(`  row ${String(i).padStart(2)} width=${String(w).padStart(3)} sep@${String(c1).padStart(3)},${String(c2).padStart(3)} | ${head}`)
    check(w <= cols, `row ${i}: width ${w} exceeds ${cols}`)
    const seps = (s.match(/│/g) ?? []).length
    if (cols >= 160) {
      if (seps >= 2) {
        threeSeen += 1
        check(c1 === 41, `row ${i}: first separator at ${c1}, expected 41 (left 40 + 1 space)`)
        check(c2 === cols - 67, `row ${i}: second separator at ${c2}, expected ${cols - 67} (right 65)`)
        check(seps === 2, `row ${i}: ${seps} separators, expected exactly 2`)
      }
    } else {
      check(seps <= 1, `row ${i}: ${seps} separators in the two-column fallback`)
    }
  }
  if (cols >= 160) {
    check(threeSeen > 10, `only ${threeSeen} grid rows with two separators`)
    // content check: the right column must carry 等你動手 (top) and 我問 (bottom), the middle the focused card's options
    const rights = body.map((row) => { const s = row.map((seg) => seg.text).join(''); const i1 = s.indexOf('│'); const i2 = i1 < 0 ? -1 : s.indexOf('│', i1 + 1); return i2 < 0 ? '' : s.slice(i2 + 1) })
    const rightText = rights.join('')
    check(rightText.includes('到機櫃把第二槽電源線插好'), 'right column: 等你動手 steps')
    check(rightText.includes('回到這張卡按完成'), 'right column: first awaiting card whole')
    check(rightText.includes('快取預熱腳本要跑多久？'), 'right column: 我問 open items')
    for (const r of rights) if (r.trim() !== '') console.log('  right | ' + r.trim().slice(0, 60))
  } else {
    check(threeSeen === 0, 'three columns drawn below 160 columns')
  }
}

console.log(fails === 0 ? '\nPASS: every row fits, left 40 / right 65 / separators aligned; <160 stays two columns' : `\nFAIL: ${fails} checks`)
if (fails !== 0) throw new Error('FAIL: ' + fails + ' checks')
