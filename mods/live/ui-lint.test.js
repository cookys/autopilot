// mods/live/ui-lint.test.js — L3 of the live pane design system (docs/plans/2026-10-13-live-pane-design-system.md, I5 (a) and I20).
// Imports the REAL ui.ts (erasable syntax only, so Node strips the types) and lints its glyph tables; the planted-table cases are the
// negative controls (M7 to M10): each broken table must be reported, so a checker that goes quiet turns this suite red.
// Scope (BL-0207): the rules about what a mod screen may draw scan EVERY mod under mods/ through modSources(); the rules that name live's own files say why they stay live (see SCOPE below).
// Run: node --test mods/live/ui-lint.test.js   (also run by run-tests.sh)
require('../../scripts/lib/test-git-env') // drop ambient GIT_DIR & co so fixture git cannot write into the launching repo
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

let ui
test.before(async () => {
  const glyphs = await import(path.join(__dirname, '..', 'tux', 'glyphs.ts'))
  const width = await import(path.join(__dirname, '..', 'tux', 'width.ts'))
  const live = await import(path.join(__dirname, 'ui.ts'))
  ui = { ...live, ...glyphs, ...width }
})

const clone = () => JSON.parse(JSON.stringify(ui.GLYPHS))

test('L3: the real glyph tables have no emoji hazard and every new glyph carries a verified entry', () => {
  assert.deepEqual(ui.glyphTableViolations(ui.GLYPHS), [])
})

test('L3: the real glyph tables keep one glyph to one meaning', () => {
  assert.deepEqual(ui.vocabularyViolations(ui.GLYPHS), [])
})

test('L3: every new-to-vocabulary glyph is recorded, and none is claimed verified before the owner ran glyph-check', () => {
  for (const g of ui.NEW_GLYPHS) assert.equal(typeof ui.GLYPHS.verified[g], 'string', 'verified entry for ' + g)
  for (const g of ui.NEW_GLYPHS) assert.ok(ui.verifiedOk(ui.GLYPHS.verified[g]), g + ' verified entry is pending-owner or "<YYYY-MM-DD> <terminal>"')
})

test('M7 control: stalled = the emoji-prone pause glyph is reported', () => {
  const g = clone()
  g.state.stalled = '⏸'
  const v = ui.glyphTableViolations(g)
  assert.ok(v.some(x => x.includes('⏸')), JSON.stringify(v))
})

test('control: waiting is the one-cell midline ellipsis (EAW N, same class as stopped ◌); a wide waiting glyph is reported', () => {
  assert.equal(ui.GLYPHS.state.waiting, '⋯')
  assert.equal(ui.displayWidth('⋯'), 1)
  for (const [wide, why] of [['⏳', 'Extended_Pictographic'], ['現', 'cells']]) { // ⏳ (EAW W) is stopped by the emoji rule; displayWidth's range table does not list U+23F3
    const g = clone()
    g.state.waiting = wide
    assert.ok(ui.glyphTableViolations(g).some(x => x.includes(why)), wide)
  }
})

test('M8 control: a line containing the gear glyph is reported', () => {
  assert.ok(ui.emojiViolations('◉ 2 ⚙ jobs').length > 0)
  assert.deepEqual(ui.emojiViolations('◉ 2 jobs'), [])
})

test('M9 control: a keycap sequence is reported; plain digits, # and * stay legal', () => {
  assert.ok(ui.emojiViolations('1️⃣').length >= 2)
  assert.ok(ui.emojiViolations('1⃣').length >= 1)
  assert.deepEqual(ui.emojiViolations('0123456789 # *'), [])
})

test('M10 control: a state glyph also in the structure table is reported', () => {
  const g = clone()
  g.structure.bullet = '◉'
  const v = ui.vocabularyViolations(g)
  assert.ok(v.some(x => x.includes('◉')), JSON.stringify(v))
})

test('control: a new glyph without a verified entry is reported', () => {
  const g = clone()
  delete g.verified['⊘']
  assert.ok(ui.glyphTableViolations(g).some(x => x.includes('⊘')))
})

test('control: two states sharing one glyph are reported', () => {
  const g = clone()
  g.state.failed = g.state.done
  assert.ok(ui.vocabularyViolations(g).length > 0)
})

test('verified format: pending-owner and "<date> <terminal>" pass; yes, empty, pending and a bare date are refused (negative controls)', () => {
  assert.equal(ui.verifiedOk('pending-owner'), true)
  assert.equal(ui.verifiedOk('2026-10-13 tmux-ssh'), true)
  for (const bad of ['yes', '', 'pending', '2026-10-13', ' 2026-10-13 x', undefined, 3]) assert.equal(ui.verifiedOk(bad), false, JSON.stringify(bad))
  const ok = clone()
  ok.verified['⊘'] = '2026-10-13 tmux-ssh'
  assert.deepEqual(ui.glyphTableViolations(ok), [])
  for (const bad of ['yes', '', 'pending']) {
    const g = clone()
    g.verified['⊘'] = bad
    assert.ok(ui.glyphTableViolations(g).some(x => x.includes('⊘')), 'refused: ' + JSON.stringify(bad))
  }
})

test('glyph-check.js lists exactly the NEW_GLYPHS, in order', () => {
  const src = require('node:fs').readFileSync(path.join(__dirname, 'glyph-check.js'), 'utf8')
  const m = src.match(/^const GLYPHS = (\[.*\])$/m)
  assert.ok(m, 'glyph-check.js has a GLYPHS array literal')
  assert.deepEqual(JSON.parse(m[1].replace(/'/g, '"')), [...ui.NEW_GLYPHS])
  assert.notDeepEqual(['⊘', '△'], [...ui.NEW_GLYPHS]) // control: a shortened list would not compare equal
})

test('FRESH_MS pins the six freshness thresholds (section 2.5)', () => {
  assert.deepEqual({ ...ui.FRESH_MS }, { quiet: 1_800_000, planReview: 86_400_000, terminalPlan: 604_800_000, abandonedPlan: 604_800_000, codeReview: 86_400_000, dispatch: 21_600_000 })
})

// ---------------------------------------------------------------------------------------------------------------------------------------------
// L1, L2, L4, L5, L6, L7 (plan section 6.2): text lints over the real sources. Each rule is a pure function of one source text, so the negative control
// feeds it a planted violation and the real-source test feeds it the shipped file; a rule that goes quiet turns the control red.
const fs = require('node:fs')
const read = f => fs.readFileSync(path.join(__dirname, f), 'utf8')
// BL-0207 (evidence-discipline section 60): a rule's enforcement scope must equal its stated scope. Section 12 of the design plan binds EVERY mod surface, so a rule that is
// about what a mod screen may draw scans every mod through THIS one list, not `fs.readdirSync(__dirname)`. The list is every non-test source under mods/ (each mod directory,
// recursively, plus the composed mods/register.ts): .ts and .tsx, minus *.test.* and *.testkit.*, the generated locales.ts, the `types/` declaration folder and node_modules.
// Paths are relative to mods/ with the mod name first ('live/ui.ts', 'viewer/pane.tsx', 'register.ts'). A mod added tomorrow is scanned with no edit here.
const MODS_ROOT = path.join(__dirname, '..')
const modSources = (root = MODS_ROOT) => {
  const walkDir = (dir, rel) => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    if (e.isDirectory()) return e.name === 'types' || e.name === 'node_modules' ? [] : walkDir(path.join(dir, e.name), path.join(rel, e.name))
    return [path.join(rel, e.name)]
  })
  return walkDir(root, '').filter(f => /\.(ts|tsx)$/.test(f) && !/\.d\.ts$/.test(f) && !/\.(test|testkit)\.(ts|tsx)$/.test(f) && path.basename(f) !== 'locales.ts').sort()
}
const readMod = (rel, root = MODS_ROOT) => fs.readFileSync(path.join(root, rel), 'utf8')
// per-file scan: returns `rel: finding` lines for every source under mods/ that `rule` reports on, except the files named in `except`
const scanMods = (rule, except = [], root = MODS_ROOT) => modSources(root).filter(f => !except.includes(f)).flatMap(f => rule(readMod(f, root)).map(x => f + ' ' + x))
// code only: block comments and `// ...` line comments are dropped (a glyph in a comment is documentation, not drawing)
const code = src => src.replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, '')).split('\n').map(l => l.replace(/(^|\s)\/\/.*$/, '$1')).join('\n')
const hits = (src, re) => code(src).split('\n').flatMap((l, i) => (re.test(l) ? [`${i + 1}: ${l.trim().slice(0, 100)}`] : []))
const THEME_KEYS = 'claude|warning|error|success|suggestion|inactive|subtle|merged|remember'
const STATE_IDS_RE = 'need_you|failed|stalled|findings|running|done|pending|waiting|stopped|skipped|unknown|stale'

const L1 = src => [
  ...hits(src, new RegExp(`['"\`](${THEME_KEYS})['"\`]`)),
  ...hits(src, /\b(color|bold|dim)\s*:/),
  ...hits(src, /backgroundColor|\binverse\b/),
  ...hits(src, /\b(color|bold|dimColor)\s*=\s*(\{?\s*["'`]|\{\s*(true|false)\b)/),
  ...hits(src, /<(Text|Button|Box)[^>]*\s(bold|dimColor)(\s|>|\/)/),
  ...boldTagHits(src),
]
// outside ui.ts: a codepoint in U+2190-2BFF or U+25A0-25FF (arrows, shapes, symbols, enclosed forms)
const L2_RE = /[←-⯿■-◿]/u
const L2 = src => hits(src, L2_RE)
const L4 = src => {
  const out = []
  for (const m of code(src).matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*['"]\.\/model['"]/g)) {
    for (const name of m[1].split(',').map(x => x.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0])) if (['seg', 'row', 'rule', 'kv', 'padCells', 'NO_DATA'].includes(name)) out.push('imports ' + name + ' from ./model')
  }
  return out
}
const LINE_KINDS = 'verdict|header|kv|item|bullet|table|meter|empty|more|command|detail|chart|blank|choice|field'
// a hand-made line: a cast, a typed literal, or a spread of a PaneLine variable into a new object literal
const L5_HAND = src => [...hits(src, /\bas PaneLine\b/), ...hits(src, /:\s*PaneLine\s*=\s*\{/), ...hits(src, /\{\s*\.\.\.\s*(line|l|piece|head\[[^\]]*\])\s*[,}]/)]
const L5 = src => [...hits(src, new RegExp(`\\bkind\\s*:\\s*['"](${LINE_KINDS})['"]`)), ...L5_HAND(src)]
const L6 = src => [
  ...hits(src, /toFixed|toLocaleString/),
  ...hits(src, /Math\.(round|floor)\([^)]*\)\s*\+\s*['"` ]*\s*(%|MB|GB|KB|h|m)\b/),
  ...hits(src, /(['"`])(%| %|\$| MB| GB| KB|h|m|\*)\1/),
  ...hits(src, /\$\{[^}]*\}\s?(%|[KMGT]B|ms|s|m|h|d)(?![A-Za-z0-9_])/), // a unit written after a template placeholder: `${n} MB`
  ...hits(src, /\$\$\{/), // a currency sign before a placeholder: `$${n}`
]
const L7 = src => [...hits(src, new RegExp(`['"\`](${STATE_IDS_RE})['"\`]`)), ...hits(src, /\b(GLYPHS|STATES)\b/)]

// SCOPE of each rule (BL-0207, judged one by one; shared rules scan every mod through modSources(), see below):
//   all mods:  L2 (glyphs), L5_HAND (no hand-made PaneLine), L6_CORE (no hand-formatted number in drawing code), L8 (palette), L1b/L9 (no background / inverse, bold whitelist), process and prompt.submit allowlists.
//   live only: L1 full / L4 / L5 full / L7 name live's own files (tabs.ts, pane.tsx, band.tsx are live's chrome layer over ui.ts / model.ts; the viewer has no such layering, its
//              look is covered by the all-mod rules and the render-level buttonFindings); L3 lints mods/tux/glyphs.ts (GLYPHS) and mods/tux/palette.ts (PALETTE).
const TABS = 'tabs.ts'
const CHROME = ['tabs.ts', 'pane.tsx', 'band.tsx']

// live only: these three files are live's chrome layer; the all-mod part of this rule is L8 and L1b/L9 below.
test('L1: tabs.ts, pane.tsx and band.tsx hold no theme-key literal, no color:/bold:/dim: property, no background and no inverse', () => {
  for (const f of CHROME) {
    // v7.4 current tab is its own Text (key tlN) with inverse: Button variant is dropped, so the ╰ row would otherwise be one plain string.
    const found = L1(read(f)).filter(x => !(f === 'pane.tsx' && x.includes('inverse') && x.includes("tl")))
    assert.deepEqual(found, [], f)
  }
})
test('L1 control: each planted violation is reported', () => {
  for (const bad of ["const k = 'warning'", 'const o = { color: x }', 'const o = { bold: true }', 'const o = { dim: true }', '<Text backgroundColor={x}>', 'const o = { inverse: true }', '<Text color="claude">', '<Text bold>hi</Text>', '<Text dimColor>hi</Text>']) {
    assert.ok(L1(bad).length > 0, bad)
  }
  assert.deepEqual(L1('// the "claude" key\nconst a = drawSeg(s)'), []) // a comment and a plain call are fine
})

// L8 (owner ruling 2026-10-16, semantic palette): a theme-key literal may appear ONLY in the PALETTE table of ui.ts (and in the ThemeKey type that names the keys).
// Everything else draws a colour through a role (`PALETTE.attention`), so one colour keeps one meaning and a new use has to pick a role on purpose.
const PALETTE_DECL = /export const PALETTE\b[^=]*=\s*\{[^}]*\}/
const THEME_TYPE = /^export type ThemeKey = .*$/m
const blank = m => m.replace(/[^\n]/g, '')
const L8 = src => hits(src.replace(PALETTE_DECL, blank).replace(THEME_TYPE, blank), new RegExp(`['"\`](${THEME_KEYS})['"\`]`))
test('mods source list: every mod directory and mods/register.ts is scanned, tests and generated files are not, and a newly added mod shows up with no edit', () => {
  const files = modSources()
  for (const f of ['core/register.ts', 'live/ui.ts', 'live/model.ts', 'live/tabs.ts', 'live/band.tsx', 'live/scroll.tsx', 'viewer/pane.tsx', 'viewer/show.ts', 'viewer/register.ts', 'register.ts', 'register-pm.ts']) assert.ok(files.includes(f), f)
  for (const f of files) assert.ok(!/\.(test|testkit)\./.test(f) && !f.endsWith('locales.ts') && !f.endsWith('.d.ts') && !f.split(path.sep).includes('types'), 'excluded kind in the list: ' + f)
  // negative control: a throwaway mods root with a brand-new mod, a test, a generated file and a types folder; only the new mod's source is listed
  const tmp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'modsrc-'))
  try {
    fs.mkdirSync(path.join(tmp, 'newmod', 'types'), { recursive: true })
    for (const f of ['newmod/pane.tsx', 'newmod/x.test.ts', 'newmod/y.testkit.ts', 'newmod/locales.ts', 'newmod/types/index.d.ts', 'register.ts']) fs.writeFileSync(path.join(tmp, f), '')
    assert.deepEqual(modSources(tmp), [path.join('newmod', 'pane.tsx'), 'register.ts'])
  } finally { fs.rmSync(tmp, { recursive: true, force: true }) }
})
// The scan-level negative control (BL-0207): the pure-function controls below feed a rule a planted string, which proves the RULE but not that the LIST reaches the viewer. This one
// copies the real mods/ tree to a temp dir, plants ONE violation per shared rule in the copied viewer/pane.tsx and runs the real list + real rule over the copy: each must come
// back non-empty, and the unplanted copy must come back empty. Shrink modSources() to live only and every row below turns red.
test('scan-level control: one violation planted in a copy of viewer/pane.tsx is found by every all-mod rule through the shared source list', () => {
  const tmp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'modscan-'))
  try {
    fs.cpSync(MODS_ROOT, tmp, { recursive: true, filter: src => !src.includes('node_modules') })
    const target = path.join(tmp, 'viewer', 'pane.tsx')
    const clean = fs.readFileSync(target, 'utf8')
    const HINT = '<Text key="hint" dimColor>'
    assert.ok(clean.includes(HINT))
    const rows = [
      ['L8 theme-key literal', L8, [], HINT, '<Text key="hint" color=\'warning\'>'],
      ['L9 bold', boldHits, BOLD_FILES, HINT, '<Text key="hint" bold>'],
      ['L9 bold on its own line', boldHits, BOLD_FILES, HINT, '<Text\n  key="hint"\n  bold\n>'],
      ['L1b inverse', src => hits(src, BG_RE).filter(x => !(x.includes('inverse') && x.includes("tl"))), [], HINT, '<Text key="hint" inverse>'],
      ['L1b backgroundColor', src => hits(src, BG_RE).filter(x => !(x.includes('inverse') && x.includes("tl"))), [], HINT, '<Text key="hint" backgroundColor={x}>'],
      ['L2 glyph', L2, ['tux/glyphs.ts'], HINT, '<Text key="hint" dimColor>{\'⏶\'}</Text>' + HINT],
      ['L5 hand-made line', L5_HAND, ['live/ui.ts'], HINT, 'void ({ text: x } as PaneLine)\n' + HINT],
      ['L6 core hand formatting', L6_CORE, modSources().filter(f => !L6_FILES().includes(f)), HINT, 'void x.toFixed(1)\n' + HINT],
    ]
    for (const [name, rule, except, from, to] of rows) {
      fs.writeFileSync(target, clean)
      assert.deepEqual(scanMods(rule, except, tmp).filter(outsideDockCells), [], name + ': the unplanted copy is clean')
      fs.writeFileSync(target, clean.replace(from, to))
      const found = scanMods(rule, except, tmp).filter(outsideDockCells)
      assert.ok(found.length > 0 && found.every(x => x.startsWith('viewer/pane.tsx ')), name + ': ' + JSON.stringify(found))
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }) }
})
test('L8: no theme-key literal outside the PALETTE table (every source file under every mod in mods/)', () => {
  const files = modSources()
  assert.ok(files.includes('live/ui.ts') && files.includes('live/model.ts') && files.includes('live/tabs.ts') && files.includes('live/band.tsx') && files.includes('viewer/pane.tsx'))
  assert.deepEqual(scanMods(L8), [])
  assert.match(readMod('tux/palette.ts'), PALETTE_DECL, 'palette.ts declares PALETTE') // the exemption must be real: a renamed table would otherwise leave the lint with nothing to exempt
})
test('L8 control: a planted theme-key literal in the real viewer sources is reported (the viewer pane draws no colour of its own: its quiet lines are dim)', () => {
  const pane = readMod('viewer/pane.tsx')
  const planted = pane.replace('<Text key="hint" dimColor>', '<Text key="hint" color=\'subtle\'>')
  assert.notEqual(planted, pane)
  assert.ok(L8(planted).length > 0)
  assert.deepEqual(L8(pane), [])
})
// L1b / L9 (all mods): no background and no inverse anywhere; bold is a whitelist. The only bold in all of mods/ is live's ui.ts (BOLD_USES, checked by the I4 invariant) and live's model.ts (the band: pinned below).
const BG_RE = /\b(backgroundColor|inverse)\b/
const BOLD_ANY = /\bbold\s*[:=]|<(Text|Button|Box)[^>]*\sbold(\s|>|\/)/
const BOLD_FILES = ['live/ui.ts', 'live/model.ts', 'tux/strip.ts']
// 01MB34RQ: the docked panel's drawing layer names text, fg and bg per cell (dock/types.ts), so a design can be swapped as one file. Exempt: the files under live/dock/ and ui.ts cellProps, nothing else.
const outsideDockCells = x => !(x.startsWith('live/dock/') || (x.startsWith('live/ui.ts ') && /cellProps|backgroundColor: c\.bg/.test(x)))
// BL-0210: BOLD_ANY is per line, so a bare `bold` attribute that JSX wraps onto its own line escapes it. This scanner reads each <Text|Button|Box opening tag across lines (brace depth and
// quotes tracked, so `{...}` expressions, strings and comments never count) and reports a `bold` attribute written at the tag's own level. Same whitelist as BOLD_ANY: callers pass BOLD_FILES as the except list.
const boldTagHits = src => {
  const c = code(src), out = [], lineOf = i => c.slice(0, i).split('\n').length
  for (const m of c.matchAll(/<(Text|Button|Box)\b/g)) {
    let depth = 0, q = '', i = m.index + m[0].length
    for (; i < c.length; i++) {
      const ch = c[i]
      if (q) { if (ch === '\\') i++; else if (ch === q) q = ''; continue }
      if (ch === '"' || ch === "'" || ch === '`') q = ch
      else if (ch === '{') depth++
      else if (ch === '}') depth--
      else if (depth === 0 && ch === '>') break
      else if (depth === 0 && /\s/.test(ch) && /^\s+bold(?![\w$-])/.test(c.slice(i, i + 40))) { const at = i + c.slice(i).search(/bold/); out.push(`${lineOf(at)}: ${c.split('\n')[lineOf(at) - 1].trim().slice(0, 100)}`); i = at + 3 }
    }
  }
  return out
}
const boldHits = src => [...new Set([...hits(src, BOLD_ANY), ...boldTagHits(src)])].sort((a, b) => parseInt(a) - parseInt(b))
test('L1b/L9: no mod source sets a background or inverse, and no mod source but live ui.ts and live model.ts sets bold', () => {
  assert.ok(modSources().includes('viewer/pane.tsx'), 'the scan reaches the viewer')
  assert.deepEqual(scanMods(src => hits(src, BG_RE)).filter(outsideDockCells).filter(x => !(x.startsWith('live/pane.tsx ') && x.includes('inverse') && x.includes("tl"))), [])
  assert.deepEqual(scanMods(boldHits, BOLD_FILES), [])
})
test('L1b/L9 control: a bold, a background and an inverse planted in the real viewer sources are each reported (negative control)', () => {
  const pane = readMod('viewer/pane.tsx')
  for (const [name, re, ins] of [['bold attr', BOLD_ANY, '<Text key="hint" bold>'], ['bold prop', BOLD_ANY, '<Text key="hint" {...{ bold: true }}>'], ['background', BG_RE, '<Text key="hint" backgroundColor={x}>'], ['inverse', BG_RE, '<Text key="hint" inverse>']]) {
    const planted = pane.replace('<Text key="hint" dimColor>', ins)
    assert.notEqual(planted, pane, name)
    assert.ok(hits(planted, re).length > 0, name)
    assert.deepEqual(hits(pane, re), [], name + ': the unmodified file is clean')
  }
  const reg = readMod('viewer/register.ts') // a second viewer file, not only the pane
  assert.ok(hits(reg + '\nconst o = { bold: true }', BOLD_ANY).length > 0)
  assert.ok(hits('<Text bold>x</Text> {bold: true}', BOLD_ANY).length > 0, 'the bold scan sees a planted bold')
})
test('L9 control (BL-0210): a bold attribute on its own JSX line is reported; strings, comments, expressions and other attributes are not (negative control)', () => {
  const own = '<Text\n  key="k"\n  bold\n  color={x}\n>hi</Text>'
  assert.equal(hits(own, BOLD_ANY).length, 0, 'the per-line rule alone misses it (this is the gap)')
  assert.deepEqual(boldTagHits(own), ['3: bold'])
  assert.equal(boldHits('<Button\n  bold={ok}\n/>').length, 1)
  assert.equal(boldHits('<Box\n  a="1"\n  bold={true}\n>').length, 1)
  for (const ok of ['<Text\n  key="bold"\n  color={x}\n>bold</Text>', '<Text\n  title="a bold move"\n>x</Text>', '// <Text\n//   bold\n', '<Text\n  {...{ boldly: 1 }}\n  data-bold\n>x</Text>', '<Text\n  onClick={() => (a > b ? 1 : 2)}\n>\n  bold\n</Text>']) assert.deepEqual(boldHits(ok), [], ok)
  // scan level: planted in a copy of the real viewer pane (outside the whitelist) it is reported; in a whitelisted file it is not
  const pane = readMod('viewer/pane.tsx'), HINT = '<Text key="hint" dimColor>'
  assert.ok(pane.includes(HINT))
  assert.ok(boldHits(pane.replace(HINT, '<Text\n  key="hint"\n  bold\n>')).length > 0)
  assert.deepEqual(boldHits(pane), [])
})
test('L8 control: a prose segment painted with a literal key is reported, a role is not (negative control, red before green)', () => {
  // the planted fixture: a prose seg coloured `warning` directly, exactly the regression this lint exists to stop
  assert.ok(L8("const s = sg(body, { role: 'prose', color: 'warning' })").length > 0)
  for (const k of THEME_KEYS.split('|')) assert.ok(L8(`const o = { color: '${k}' }`).length > 0, k)
  assert.deepEqual(L8("const s = sg(body, { role: 'prose', color: PALETTE.attention })"), [])
  // the real ui.ts with ONE seg repainted by hand turns red; the unmodified file is green
  const real = read('ui.ts')
  const planted = real.replace("segs.push(sg(body, { role: 'prose',", "segs.push(sg(body, { color: 'warning', role: 'prose',")
  assert.notEqual(planted, real, 'the planted edit applied')
  assert.deepEqual(L8(real), [])
  assert.equal(L8(planted).length, 1)
  // and the real model.ts (the band) the same way
  const band = read('model.ts')
  const plantedBand = band.replace("sp(m.stage, { tag:", "sp(m.stage, { color: 'claude', tag:")
  assert.notEqual(plantedBand, band, 'the planted band edit applied')
  assert.equal(L8(plantedBand).length, 1)
  // a comment naming a key is documentation, not a colour
  assert.deepEqual(L8("// the 'warning' key\nconst a = 1"), [])
})

// L9: bold is a whitelist. The band draws bold in the verdict word and the collapsed band's needs-you words (bandWords, PM ruling 01M85TGX639); the pane's bold segments live in ui.ts only (the I4 invariant checks what is drawn).
const BOLD_PROP = /\bbold\s*:/
test('L9: the band source (model.ts) is bold only on the needs-you words and the verdict slot (plus the legacy PaneLine bold passthrough); tabs.ts, pane.tsx and band.tsx never set bold (L1)', () => {
  const hit = hits(read('model.ts'), BOLD_PROP)
  assert.equal(hit.length, 3, JSON.stringify(hit))
  assert.match(hit[0], /const bandWords/)
  assert.match(hit[1], /v\.mark \+ ' ' \+ v\.word/)
  assert.match(hit[2], /const base: Seg\[\]/)
})
test('L9 control: a second bold in the band source is reported', () => {
  const planted = read('model.ts').replace("sp(m.stage, { tag:", "sp(m.stage, { bold: true, tag:")
  assert.equal(hits(planted, BOLD_PROP).length, 4)
})

test('L2: outside tux/glyphs.ts no mod source file carries a glyph; glyphs come from GLYPHS', () => {
  const files = modSources()
  assert.ok(files.includes('live/model.ts') && files.includes('live/tabs.ts') && files.includes('live/band.tsx') && files.includes('viewer/pane.tsx') && files.includes('viewer/strings.ts') && files.includes('tux/glyphs.ts'))
  assert.deepEqual(scanMods(L2, ['tux/glyphs.ts']), [])
})
test('L2 control: a glyph planted in the real viewer pane and viewer strings is reported', () => {
  for (const f of ['viewer/pane.tsx', 'viewer/strings.ts']) {
    const src = readMod(f)
    assert.deepEqual(L2(src), [], f)
    assert.ok(L2(src + "\nconst g = '⏶'").length > 0, f)
  }
})
test('L2: no string-table value carries a state or structure glyph', () => {
  for (const loc of ['en', 'zh-TW']) {
    const j = JSON.parse(read('locales/' + loc + '.json'))
    const bad = Object.entries(j).filter(([, v]) => typeof v === 'string' && L2_RE.test(v)).map(([k, v]) => k + ': ' + v)
    assert.deepEqual(bad, [], loc)
  }
})
test('L2 control: a planted glyph is reported, a comment is not', () => {
  assert.ok(L2("const g = '⏶'").length > 0)
  assert.ok(L2("const g = '→'").length > 0)
  assert.ok(L2("const g = 'ⓘ'").length > 0)
  assert.deepEqual(L2('// ⏶ in a comment\nconst g = 1'), [])
  assert.ok(L2_RE.test('⚑') && !L2_RE.test('abc 現況'))
})

// live only: tabs.ts is live's tab-content layer, retired helpers are live's model.ts exports.
test('L4: tabs.ts imports none of seg, row, rule, kv, padCells, NO_DATA from ./model', () => {
  assert.deepEqual(L4(read(TABS)), [])
})
test('L4 control: each retired helper is reported', () => {
  for (const n of ['seg', 'row', 'rule', 'kv', 'padCells', 'NO_DATA']) assert.ok(L4(`import { ${n}, other } from './model'`).length > 0, n)
  assert.deepEqual(L4("import { oneLine } from './model'"), [])
})

// L5 full (a `kind:` literal) is live only: PaneLine kinds are live's line vocabulary and the chrome files are the ones that must not build one. The hand-made-line scan
// (a PaneLine cast, typed literal or spread) applies to EVERY mod source but live ui.ts, the one place a PaneLine is made.
test('L5: outside ui.ts no source builds a line by hand', () => {
  for (const f of CHROME) assert.deepEqual(L5(read(f)), [], f)
  assert.ok(modSources().includes('viewer/pane.tsx'), 'the scan reaches the viewer')
  assert.deepEqual(scanMods(L5_HAND, ['live/ui.ts']), [])
})
test('L5 control: a hand-made line planted in the real viewer pane is reported', () => {
  const pane = readMod('viewer/pane.tsx')
  assert.deepEqual(L5_HAND(pane), [])
  assert.ok(L5_HAND(pane + '\nconst l = { text: x } as PaneLine').length > 0)
  assert.ok(L5_HAND(pane + '\nconst l: PaneLine = { text: x }').length > 0)
})
test('L5 control: a hand-made line, a cast, a typed literal and a spread are reported', () => {
  assert.ok(L5("return { kind: 'kv', text: 'x' }").length > 0)
  assert.ok(L5('const l = { text: x } as PaneLine').length > 0)
  assert.ok(L5("const l: PaneLine = { text: 'x' }").length > 0)
  assert.ok(L5('out[at] = { ...line, text: x }').length > 0)
  assert.deepEqual(L5("const a = { kind: 'plan', verdict: v }"), [])
})

// L6 full is live's tabs.ts only: ui.ts and model.ts are where live's formatters live (they carry toFixed and the unit suffixes by design), and the bare quoted-unit pattern also
// matches a cache key like `(v ? 'v' : 'h')`. The unambiguous core (toFixed, toLocaleString, a unit after a template placeholder, a currency sign before one) applies to
// every drawing file: tabs.ts and every .tsx under mods/.
const L6_CORE = src => [...hits(src, /toFixed|toLocaleString/), ...hits(src, /\$\{[^}]*\}\s?(%|[KMGT]B|ms|s|m|h|d)(?![A-Za-z0-9_])/), ...hits(src, /\$\$\{/)]
const L6_FILES = () => modSources().filter(f => f.endsWith('.tsx') || f === path.join('live', 'tabs.ts'))
test('L6: tabs.ts formats no number by hand; no drawing file (tabs.ts, every .tsx in mods/) does either, in the L6 core', () => {
  assert.deepEqual(L6(read(TABS)), [])
  assert.ok(L6_FILES().includes('viewer/pane.tsx') && L6_FILES().includes('live/tabs.ts'))
  assert.deepEqual(scanMods(L6_CORE, modSources().filter(f => !L6_FILES().includes(f))), [])
})
test('L6 control: toFixed and a unit after a placeholder planted in the real viewer pane are reported', () => {
  const pane = readMod('viewer/pane.tsx')
  assert.deepEqual(L6_CORE(pane), [])
  assert.ok(L6_CORE(pane + '\nconst s = x.toFixed(1)').length > 0)
  assert.ok(L6_CORE(pane + '\nconst s = `${n} MB`').length > 0)
})
test('L6 control: toFixed, toLocaleString and a hand-typed unit are reported', () => {
  for (const bad of ['x.toFixed(1)', 'x.toLocaleString()', "const s = n + ' MB'", "const s = n + '%'", "const s = '$' + n", "const s = n + 'h'", "const s = n + 'm'", 'const s = `${n} MB`', 'const s = `${n}%`', 'const s = `${n}m`', 'const s = `${a} ${b}h`', 'const s = `$${n}`']) assert.ok(L6(bad).length > 0, bad)
  assert.deepEqual(L6('const s = ui.size(n)'), [])
  // the template rule leaves ordinary placeholders alone: a word that merely starts with a unit letter, and a plain id
  assert.deepEqual(L6('const s = `${n} more`'), [])
  assert.deepEqual(L6('const s = `lane ${id}`'), [])
  assert.deepEqual(L6('const s = `${a}/${b}`'), [])
})

// live only: StateId, GLYPHS and STATES are live's state vocabulary, and tabs.ts is the file that must go through ui.stateOf.
test('L7: tabs.ts holds no StateId literal and never reads GLYPHS or STATES', () => {
  assert.deepEqual(L7(read(TABS)), [])
})
test('L7 control: a state id literal and a table access are reported', () => {
  for (const id of STATE_IDS_RE.split('|')) assert.ok(L7(`const s = '${id}'`).length > 0, id)
  assert.ok(L7('const g = ui.GLYPHS.state.done').length > 0)
  assert.ok(L7('const g = STATES[s.id]').length > 0)
  assert.deepEqual(L7('const s = ui.stateOf(d, x)'), [])
})

// docs/plans/2026-10-03-mods-visible-dispatch.md §2.5 (owner ruling 2026-10-15): the pane may send ONE prompt, the owner's own 送出 press, and never as the user.
// The scan is the plan's `grep -r mods/`: every non-test source under mods/, recursively. A use is `prompt.submit`, `prompt["submit"]` / `prompt['submit']`, or a
// destructuring of `submit` out of `prompt` (`const { submit } = $.prompt`); a string such as on('prompt.submit', ...) is an event name, not a call, and is not one.
const SUBMIT_USE = [/\bprompt\s*\.\s*submit\b(?!['"`])/g, /\bprompt\s*\[\s*['"`]submit['"`]\s*\]/g, /\{[^}]*\bsubmit\b[^}]*\}\s*=\s*[^;\n]*\bprompt\b/g]
const submitUses = src => SUBMIT_USE.flatMap(re => [...code(src).matchAll(re)].map(m => ({ at: m.index, text: m[0] })))
const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]))
// $.process allowlist. Owner ruling 2026-10-16 (decision d-7a7ee75c, 「合併，改成不用確認」): the 殘留 cleanup buttons may run `$.process.run` (argument vector, no shell, no
// permission dialog) because the two scripts they run re-check the safety condition themselves at run time (repo-residue-sweep.js reap classifies every worktree again;
// prune-plugin-cache.js re-checks the path, the live pids and the loaded copy). So the ban on `$.process` stays for everything else: `process.run` is allowed once, in
// register.ts, and only while CLEAN_SCRIPTS names exactly those two scripts; `process.spawn`, any other file and any second use are offenders.
// Owner ruling 2026-10-17 (the viewer mod): ONE more use, in mods/viewer/show.ts, `$.process.run(gitDiffArgv(args))` - the `show` tool's `git diff` (argument vector, no shell). It is
// allowed only while gitDiffArgv (viewer/model.ts) forces `--no-ext-diff --no-textconv` after the model's arguments and parseShowInput is a WHITELIST (revisions, --cached, --staged,
// -U<n>, --unified=<n>; git accepts abbreviated long options, so a blacklist is bypassed by --ext / --textc / --open / --outp).
// Roundtable window B (2026-10-19): ONE more use, in mods/roundtable/register.ts, `$.process.run(argv, ...)` whose argv is node + scripts/roundtable-window.js + send + -- before the room and body. The script is the same send as window A. A second use, another file, or a different argv is an offender.
const ALLOWED_CLEAN_SCRIPTS = ['scripts/repo-residue-sweep.js', 'scripts/prune-plugin-cache.js']
// PM ruling 2026-11-07 (panel claim, F4): the send step may run ONE more script through the same exec path, from its own list: scripts/decision-claim.js (wraps `fleet decision claim`, prints JSON). The two lists are checked apart.
const ALLOWED_CLAIM_SCRIPTS = ['scripts/decision-claim.js']
// Operator ruling (persistent pane items): `show` and step/look dismiss persist through the durable decision store via scripts/open-decision.js, using the same single `$.process.run(argv, ...)` exec path.
const ALLOWED_DECISION_SCRIPTS = ['scripts/open-decision.js']
// Pane split P2: fleet.json is published by one Node script (writeFileSync + renameSync) through the same exec path.
const ALLOWED_FLEET_PUBLISH_SCRIPTS = ['scripts/publish-fleet-file.js']
// every way to reach the `process` member of `$`: `$.process`, `$?.process`, `$['process']`, `$["process"]`, `$[`process`]`, and a destructuring `const { process } = $` / `const { process: p } = $`.
// Counting the ACCESS, not the `.run` call, is what makes an alias (`const p = $.process; p.run(...)`, `const { run } = $.process`) show up: the access is still there.
const PROCESS_ACCESS = [/\$\s*\??\.\s*process\b/g, /\$\s*\[\s*['"`]process['"`]\s*\]/g, /\{[^}]*\bprocess\b[^}]*\}\s*=\s*\$(?![\w$])/g]
const processAccesses = src => PROCESS_ACCESS.flatMap(re => [...src.matchAll(re)].map(m => m[0]))
const VIEWER_SHOW = path.join('viewer', 'show.ts')
const RT_REGISTER = path.join('roundtable', 'register.ts')
const CORE_REGISTER = path.join('core', 'register.ts')
const CORE_SHOW_LOOK = path.join('core', 'show-look.ts')
function roundtableSendOffenders(src) {
  const uses = processAccesses(src)
  const out = []
  if (uses.length !== 1) out.push('$.process reached ' + uses.length + ' times, one allowed')
  if (!/\$\.process\.run\(argv,/.test(src)) out.push('the one use is not `$.process.run(argv, ...)`')
  if (!src.includes('scripts/roundtable-window.js')) out.push('argv does not name scripts/roundtable-window.js')
  if (!/['"]send['"]/.test(src)) out.push('argv does not pass the send subcommand')
  if (!/['"]send['"]\s*,\s*['"]--['"]/.test(src)) out.push('argv does not pass -- before the room and body')
  return out
}
function viewerDiffOffenders(src) {
  const uses = processAccesses(src)
  const out = []
  if (uses.length !== 1) out.push('$.process reached ' + uses.length + ' times, one allowed')
  if (!/\$\.process\.run\(gitDiffArgv\(/.test(src)) out.push('the one use is not `$.process.run(gitDiffArgv(...))`')
  return out
}
function corePutOffenders(src) {
  const uses = processAccesses(src)
  const out = []
  if (uses.length !== 1) out.push('$.process reached ' + uses.length + ' times, one allowed')
  if (!/\$\.process\.run\(argv,/.test(src)) out.push('the one use is not `$.process.run(argv, ...)`')
  if (!src.includes('seat.tps')) out.push('argv does not publish seat.tps')
  return out
}
function showLookOffenders(src) {
  const uses = processAccesses(src)
  const out = []
  if (uses.length !== 1) out.push('$.process reached ' + uses.length + ' times, one allowed')
  if (!/\$\.process\.run\(argv,/.test(src)) out.push('the one use is not `$.process.run(argv, ...)`')
  if (!src.includes('scripts/open-decision.js')) out.push('argv does not name scripts/open-decision.js')
  return out
}
function processRunOffenders(src, where) {
  const isRegister = where === true || where === 'register'
  const uses = processAccesses(src)
  if (uses.length === 0) return []
  if (where === 'viewer') return viewerDiffOffenders(src)
  if (where === 'roundtable') return roundtableSendOffenders(src)
  if (where === 'core') return corePutOffenders(src)
  if (where === 'showlook') return showLookOffenders(src)
  if (!isRegister) return ['$.process outside register.ts']
  const out = []
  if (uses.length !== 1) out.push('$.process reached ' + uses.length + ' times, one allowed')
  if (!/\$\.process\.run\(argv,/.test(src)) out.push('the one use is not `$.process.run(argv, ...)`')
  const listOf = name => { const m = new RegExp('export const ' + name + ' = \\[([^\\]]*)\\]').exec(src); return m === null ? null : [...m[1].matchAll(/'([^']+)'/g)].map(x => x[1]) }
  const clean = listOf('CLEAN_SCRIPTS')
  if (clean === null || clean.length !== ALLOWED_CLEAN_SCRIPTS.length || clean.some((n, i) => n !== ALLOWED_CLEAN_SCRIPTS[i])) out.push('CLEAN_SCRIPTS is not exactly the two allowed scripts')
  const claim = listOf('CLAIM_SCRIPTS')
  if (claim === null || claim.length !== ALLOWED_CLAIM_SCRIPTS.length || claim.some((n, i) => n !== ALLOWED_CLAIM_SCRIPTS[i])) out.push('CLAIM_SCRIPTS is not exactly the one allowed script')
  const decision = listOf('DECISION_SCRIPTS')
  if (decision === null || decision.length !== ALLOWED_DECISION_SCRIPTS.length || decision.some((n, i) => n !== ALLOWED_DECISION_SCRIPTS[i])) out.push('DECISION_SCRIPTS is not exactly the one allowed script')
  const fleetPublish = listOf('FLEET_PUBLISH_SCRIPTS')
  if (fleetPublish === null || fleetPublish.length !== ALLOWED_FLEET_PUBLISH_SCRIPTS.length || fleetPublish.some((n, i) => n !== ALLOWED_FLEET_PUBLISH_SCRIPTS[i])) out.push('FLEET_PUBLISH_SCRIPTS is not exactly the one allowed script')
  return out
}
// THE rule (main net): the whole word `process` appears in the code of mods/ (comments stripped, string literals KEPT) exactly as often as the one allowed use,
// `$.process.run(argv, ...)` in live/register.ts, `$.process.run(gitDiffArgv(...))` in viewer/show.ts, `$.process.run(argv, ...)` in roundtable/register.ts (window A send), and `$.process.run(argv, ...)` in core/show-look.ts (viewer look card). No receiver, alias, destructuring, helper argument or string key (`Reflect.get($, 'process')`, `$['process']`) can get a second
// reach for it past a word count. The other nets above only give a better message. Anything legitimate that needs the word (copy, a type name) goes to a locale string.
const PROCESS_WORD_BASELINE = 5 // core/register.ts, core/show-look.ts, live/register.ts, viewer/show.ts, roundtable/register.ts
const processWords = src => [...code(src).matchAll(/\bprocess\b/g)].map(m => m[0])
test('process allowlist, word count: `process` as a whole word occurs exactly ' + PROCESS_WORD_BASELINE + ' time(s) in the non-test sources of mods/, in register.ts', () => {
  const root = path.join(__dirname, '..')
  const files = walk(root).filter(f => /\.(ts|tsx)$/.test(f) && !/\.(test|testkit)\.(ts|tsx)$/.test(f) && !f.includes('node_modules'))
  assert.ok(files.some(f => f.endsWith('register.ts')) && files.some(f => f.endsWith('locales.ts')), 'the scan sees register.ts and the generated locales.ts')
  const found = files.flatMap(f => processWords(fs.readFileSync(f, 'utf8')).map(() => path.relative(root, f)))
  assert.deepEqual(found, ['core/register.ts', 'core/show-look.ts', 'live/register.ts', 'roundtable/register.ts', 'viewer/show.ts'])
  assert.equal(found.length, PROCESS_WORD_BASELINE)
})
test('process allowlist, word count, controls: an alias, a helper argument, a nested destructuring, a string key and a bracket key each add a count (negative controls)', () => {
  const one = 'const r = await $.process.run(argv, {})'
  assert.equal(processWords(code(one)).length, 1)
  assert.equal(processWords(code(one + '\nconst p = $.process; p.run(x)')).length, 2, 'alias')
  assert.equal(processWords(code(one + '\nhelper(eng.process)')).length, 2, 'helper argument')
  assert.equal(processWords(code(one + '\nconst { exec: { process } } = $')).length, 2, 'nested destructuring')
  assert.equal(processWords(code(one + "\nReflect.get($, 'process')")).length, 2, 'string key')
  assert.equal(processWords(code(one + "\nconst q = $['process']")).length, 2, 'bracket key')
  assert.equal(processWords(code('const processing = 1; // a process')).length, 0, 'a longer identifier and a comment are not counted')
})
test('process allowlist controls: an alias, a destructuring, a bracket access, another file, a second use and a changed script list are each reported (negative controls)', () => {
  const list = "export const CLEAN_SCRIPTS = ['scripts/repo-residue-sweep.js', 'scripts/prune-plugin-cache.js'] as const\nexport const CLAIM_SCRIPTS = ['scripts/decision-claim.js'] as const\nexport const DECISION_SCRIPTS = ['scripts/open-decision.js'] as const\nexport const FLEET_PUBLISH_SCRIPTS = ['scripts/publish-fleet-file.js'] as const\n"
  const ok = list + 'const r = await $.process.run(argv, { timeoutMs: 1 })'
  assert.deepEqual(processRunOffenders(code(ok), true), [])
  assert.equal(processRunOffenders(code('await $.process.run(argv, {})'), false).length, 1)
  assert.equal(processRunOffenders(code(ok + '\nawait $.process.run(x)'), true).length, 1)
  assert.ok(processRunOffenders(code(ok + '\nconst p = $.process; await p.run(x)'), true).length > 0, 'alias')
  assert.ok(processRunOffenders(code(ok + '\nconst { run } = $.process; await run(x)'), true).length > 0, 'destructured member')
  assert.ok(processRunOffenders(code(ok + "\nawait $['process'].run(x)"), true).length > 0, 'bracket access')
  assert.ok(processRunOffenders(code(ok + '\nawait $["process"].run(x)'), true).length > 0, 'double-quoted bracket access')
  assert.ok(processRunOffenders(code(ok + '\nawait $[`process`].run(x)'), true).length > 0, 'template bracket access')
  assert.ok(processRunOffenders(code(ok + '\nconst { process: p } = $'), true).length > 0, 'destructured process')
  assert.ok(processRunOffenders(code(list + "const p = $['process']; p.run(argv, {})"), true).length > 0, 'the only access is not the allowed call')
  assert.equal(processRunOffenders(code(list.replace(']', ", 'scripts/other.js']") + 'await $.process.run(argv, {})'), true).length, 1)
  assert.equal(processRunOffenders(code(list.replace("'scripts/prune-plugin-cache.js'", '') + 'await $.process.run(argv, {})'), true).length, 1)
  // the lists are checked apart: a script added to ANY one, or a missing CLAIM_SCRIPTS / DECISION_SCRIPTS, fails the lint (negative controls)
  assert.deepEqual(processRunOffenders(code(ok), true), [], 'clean, claim and decision script lists pass')
  assert.deepEqual(processRunOffenders(code(ok.replace("'scripts/prune-plugin-cache.js']", "'scripts/prune-plugin-cache.js', 'scripts/other.js']")), true), ['CLEAN_SCRIPTS is not exactly the two allowed scripts'], 'a third clean script')
  assert.deepEqual(processRunOffenders(code(ok.replace("['scripts/decision-claim.js']", "['scripts/decision-claim.js', 'scripts/other.js']")), true), ['CLAIM_SCRIPTS is not exactly the one allowed script'], 'a second claim script')
  assert.deepEqual(processRunOffenders(code(ok.replace("['scripts/decision-claim.js']", "['scripts/other.js']")), true), ['CLAIM_SCRIPTS is not exactly the one allowed script'], 'a different claim script')
  assert.deepEqual(processRunOffenders(code(ok.replace(/export const CLAIM_SCRIPTS[^\n]*\n/, '')), true), ['CLAIM_SCRIPTS is not exactly the one allowed script'], 'no claim list')
  assert.deepEqual(processRunOffenders(code(ok.replace("['scripts/open-decision.js']", "['scripts/open-decision.js', 'scripts/other.js']")), true), ['DECISION_SCRIPTS is not exactly the one allowed script'], 'a second decision script')
  assert.deepEqual(processRunOffenders(code(ok.replace(/export const DECISION_SCRIPTS[^\n]*\n/, '')), true), ['DECISION_SCRIPTS is not exactly the one allowed script'], 'no decision list')
  assert.deepEqual(processRunOffenders(code(ok.replace("['scripts/publish-fleet-file.js']", "['scripts/publish-fleet-file.js', 'scripts/other.js']")), true), ['FLEET_PUBLISH_SCRIPTS is not exactly the one allowed script'], 'a second fleet publish script')
  assert.deepEqual(processRunOffenders(code(ok.replace(/export const FLEET_PUBLISH_SCRIPTS[^\n]*\n/, '')), true), ['FLEET_PUBLISH_SCRIPTS is not exactly the one allowed script'], 'no fleet publish list')
})
test('process allowlist, roundtable: the one send argv includes -- before the room; a missing --, a second use, another script and a missing send are each reported (negative controls)', () => {
  const ok = "const argv = ['node', root + '/scripts/roundtable-window.js', 'send', '--', room, body]\nconst ran = await $.process.run(argv, { timeoutMs: 1 })\n"
  assert.deepEqual(roundtableSendOffenders(ok), [])
  assert.ok(roundtableSendOffenders(ok.replace(", '--'", '')).some(s => s.includes('--')), 'missing --')
  assert.ok(roundtableSendOffenders(ok + '\nawait $.process.run(argv, {})').length > 0, 'a second use')
  assert.ok(roundtableSendOffenders(ok.replace('scripts/roundtable-window.js', 'scripts/other.js')).length > 0, 'another script')
  assert.ok(roundtableSendOffenders(ok.replace("'send'", "'tail'")).length > 0, 'missing send')
})
test('process allowlist, viewer: show.ts may run exactly one `$.process.run(gitDiffArgv(...))`; a second use, an alias, another argv and another file are each reported (negative controls)', async () => {
  const ok = 'const ran = await $.process.run(gitDiffArgv(req.args))'
  assert.deepEqual(processRunOffenders(code(ok), 'viewer'), [])
  assert.ok(processRunOffenders(code(ok + '\nawait $.process.run(argv)'), 'viewer').length > 0, 'a second use')
  assert.ok(processRunOffenders(code('await $.process.run(["git", "diff", x])'), 'viewer').length > 0, 'another argv')
  assert.ok(processRunOffenders(code(ok + '\nconst p = $.process'), 'viewer').length > 0, 'alias')
  assert.equal(processRunOffenders(code(ok), '').length, 1, 'any other file is refused')
  // the argv head and the refused options are the ones the rule above names
  const vm = await import(path.join(__dirname, '..', 'viewer', 'model.ts'))
  assert.deepEqual(vm.gitDiffArgv(['HEAD~1', '--', 'p']), ['git', '--no-pager', 'diff', '--no-color', 'HEAD~1', '--no-ext-diff', '--no-textconv', '--', 'p'])
  for (const bad of ['--output=/tmp/x', '--output', '--outp', '--ext-diff', '--ext', '--textconv', '--textc', '--open-files-in-pager', '--open', '-O', '-Oorder', '--no-index']) {
    assert.equal(vm.parseShowInput({ diff: ['HEAD', bad] }).ok, false, bad)
  }
  assert.equal(vm.parseShowInput({ diff: ['HEAD', '--', '--output=x'] }).ok, true, 'after -- an argument is a path')
})
test('prompt.submit allowlist: under mods/ only register.ts sendDecide uses prompt.submit; nothing uses asUser or process spawning', () => {
  const root = path.join(__dirname, '..')
  const files = walk(root).filter(f => /\.(ts|tsx|js|mjs|cjs)$/.test(f) && !/\.(test|testkit)\.(ts|js)$/.test(f) && !f.endsWith('locales.ts'))
  assert.ok(files.some(f => f.endsWith('register.ts')) && files.some(f => f.endsWith(path.join('types', 'index.d.ts')) || f.endsWith('model.ts')))
  const offenders = []
  for (const f of files) {
    const rel = path.relative(root, f)
    const src = code(fs.readFileSync(f, 'utf8'))
    if (/\basUser\b/.test(src)) offenders.push(rel + ': asUser')
    if (/process\s*\.\s*spawn\b/.test(src)) offenders.push(rel + ': process spawn')
    for (const bad of processRunOffenders(src, rel === path.join('live', 'register.ts') ? 'register' : rel === VIEWER_SHOW ? 'viewer' : rel === RT_REGISTER ? 'roundtable' : rel === CORE_REGISTER ? 'core' : rel === CORE_SHOW_LOOK ? 'showlook' : '')) offenders.push(rel + ': ' + bad)
    const uses = submitUses(src)
    if (rel !== path.join('live', 'register.ts')) { if (uses.length > 0) offenders.push(rel + ': prompt.submit') ; continue }
    assert.equal(uses.length, 1, 'exactly one use in register.ts')
    const from = src.lastIndexOf('async function ', uses[0].at)
    assert.match(src.slice(from, from + 40), /^async function sendDecide\b/, 'the use is inside sendDecide')
  }
  assert.deepEqual(offenders, [])
})
test('prompt.submit allowlist controls: the call, the bracket forms, destructuring and asUser are each reported; an event name is not', () => {
  assert.equal(submitUses('async function other($) { $.prompt.submit({ text }) }').length, 1)
  assert.equal(submitUses("$.prompt['submit']({ text })").length, 1)
  assert.equal(submitUses('$.prompt["submit"]({ text })').length, 1)
  assert.equal(submitUses('const { submit } = $.prompt').length, 1)
  assert.equal(submitUses("const { a, submit: go } = $.prompt;").length, 1)
  assert.equal(submitUses("on('prompt.submit', ($, e) => e)").length, 0)
  assert.ok(/\basUser\b/.test(code('$.prompt.submit({ text, asUser: true })')))
})

// BL-0359 (round 2): the speed measurement runs inside the model request's own stream hook, so a failure in it must never reach the turn. The measuring step (from `await stream.result`
// to `return result`) is one try with a catch. The test kit does not show the difference (the host already isolates a hook that throws), so the rule reads the source; the control plants the unguarded form.
// the index just past the `}` that closes the `{` at `open`; string literals are skipped. -1 when it never closes.
const closeBrace = (src, open) => {
  let depth = 0
  for (let i = open; i < src.length; i += 1) {
    const c = src[i]
    if (c === "'" || c === '"' || c === '`') { const q = c; i += 1; while (i < src.length && src[i] !== q) { if (src[i] === '\\') i += 1; i += 1 } continue }
    if (c === '{') depth += 1
    else if (c === '}') { depth -= 1; if (depth === 0) return i + 1 }
  }
  return -1
}
const MEASURE_GUARDED = src => {
  const from = src.indexOf("on('turn.step'")
  if (from < 0) return ['no turn.step hook']
  const tail = code(src.slice(from))
  const a = tail.indexOf('await stream.result')
  const b = tail.indexOf('return result', a)
  if (a < 0 || b < 0) return ['the hook does not await the result and return it']
  const afterStatement = tail.indexOf('\n', a)
  const body = tail.slice(afterStatement < 0 || afterStatement > b ? a : afterStatement, b).trim()
  // the whole stretch (comments are already gone) is ONE `try { ... } catch ... { ... }`: nothing before the try, nothing after the catch block
  const t = /^try\s*\{/.exec(body)
  if (t === null) return ['the measurement is not one try block: something stands before `try {`, or there is none']
  const tryEnd = closeBrace(body, t[0].length - 1)
  if (tryEnd < 0) return ['the try block never closes']
  const c = /^\s*catch\b[^{]*\{/.exec(body.slice(tryEnd))
  if (c === null) return ['the try block has no catch']
  const catchEnd = closeBrace(body, tryEnd + c[0].length - 1)
  if (catchEnd < 0) return ['the catch block never closes']
  return body.slice(catchEnd).trim() === '' ? [] : ['a statement stands after the catch block, outside the protection']
}
// G23 review g1: the shared 5 s tick hands refresh's promise back (the Fleet fetch rides along, unawaited, its failure caught), so the tick never turns refresh into
// a fire-and-forget. The engine's `$.clock.every` and the test kit's `clock.advance` do not await a callback's promise (advance resolves "once the event loop settled"),
// so no mounted test can tell the two forms apart: the shape is held here, in the source.
const TICK_SHAPE = src => {
  const out = []
  if (!/\$\.clock\.every\(TICK_MS, \(\) => liveTick\(\$\)\)/.test(src)) out.push('the tick is not `$.clock.every(TICK_MS, () => liveTick($))`')
  if (!/export function liveTick\(\$: EngineInterface\): Promise<void> \{\s*(?:void syncRollbacks\(\$\)[^\n]*\n\s*)?void fleetTick\(\$\)\.catch\(\(\) => \{\}\)\s*return refresh\(\$\)\s*\}/.test(src)) out.push('liveTick does not return refresh($) after an unawaited, caught fleetTick($)')
  return out
}
test('G23 review g1: the shared tick returns refresh\'s promise; the Fleet fetch rides along unawaited and caught', () => {
  assert.deepEqual(TICK_SHAPE(read('register.ts')), [])
})
test('G23 review g1 control: the pre-fix tick (refresh voided) and a liveTick that drops the return or the catch are each reported', () => {
  const good = read('register.ts')
  assert.ok(TICK_SHAPE(good.replace('$.clock.every(TICK_MS, () => liveTick($))', '$.clock.every(TICK_MS, () => { void refresh($); void fleetTick($).catch(() => {}) })')).length > 0, 'refresh voided in the timer')
  assert.ok(TICK_SHAPE(good.replace('  return refresh($)\n}', '  void refresh($)\n  return Promise.resolve()\n}')).length > 0, 'liveTick drops the promise')
  assert.ok(TICK_SHAPE(good.replace('  void fleetTick($).catch(() => {})\n', '  void fleetTick($)\n')).length > 0, 'fleetTick uncaught')
})

test('turn.step measurement: everything between awaiting the result and returning it is ONE try / catch', () => {
  assert.deepEqual(MEASURE_GUARDED(readMod('core/register.ts')), [])
})
test('turn.step measurement control: a try after an unguarded statement, a statement before the try, one after the catch, no try, a catch-less try (negative controls, round 3)', () => {
  const hook = inner => "on('turn.step', async function* ($, e, next) {\n const result = await stream.result\n" + inner + "\n return result\n})"
  const guarded = "try { await update($); await $.ui.invalidate('x') } catch (_e) { /* lost */ }"
  assert.deepEqual(MEASURE_GUARDED(hook(guarded)), [])
  assert.deepEqual(MEASURE_GUARDED(hook('// why\n' + guarded)), [], 'a comment before the try is fine')
  assert.ok(MEASURE_GUARDED(hook("await update($)\n try { await $.ui.invalidate('x') } catch (_e) { }")).length > 0, 'unguarded statement + guarded block')
  assert.ok(MEASURE_GUARDED(hook("const rate = stepRate(t)\n" + guarded)).length > 0, 'a statement before the try')
  assert.ok(MEASURE_GUARDED(hook(guarded + "\n await update($)")).length > 0, 'a statement after the catch')
  assert.ok(MEASURE_GUARDED(hook('await update($)')).length > 0, 'no try at all')
  assert.ok(MEASURE_GUARDED(hook("try { await update($) } finally { }")).length > 0, 'a try with no catch')
})
test('turn.step measurement control: the unguarded form, and a catch-less try, are reported (negative control)', () => {
  const guarded = "on('turn.step', async function* ($, e, next) {\n const result = await stream.result\n try { await update($) } catch (_e) { }\n return result\n})"
  assert.deepEqual(MEASURE_GUARDED(guarded), [])
  assert.ok(MEASURE_GUARDED(guarded.replace('try {', '{').replace('catch (_e)', 'finally')).length > 0)
  assert.ok(MEASURE_GUARDED("on('turn.step', async function* () {\n const result = await stream.result\n await update($)\n return result\n})").length > 0)
})

// L10 (codeforge tui-guideline §3.5, rule 2): a chip is written in ONE place, ui.chipSegs / chipsJoin; no call site glues a glyph from the GS / GT tables to what
// follows it by `+`. The only legal continuation is `ui.CHIP_MARK` (the one space), so `GS.running + live` (the old `◉3`) is reported. The runtime half is chip-spacing.test.ts.
const L10 = src => hits(src, /\b(?:GS|GT)\.\w+\s*\+(?!\s*ui\.CHIP_MARK)/)
test('L10: no source under mods/ glues a GS / GT glyph to the next piece by `+` (a chip goes through ui.chipSegs)', () => {
  assert.ok(modSources().includes('live/model.ts'))
  assert.deepEqual(scanMods(L10), [])
  assert.match(read('ui.ts'), /export function chipSegs\b/, 'ui.ts declares the one chip helper')
})
test('L10 control: a glyph glued to a count is reported, the helper form and a trailing glyph are not', () => {
  for (const bad of ["sp(GS.running + live, {})", "sp(GT.decisions + d.count)", "const t = GS.stalled + stalled", "x = GT.residue+String(n)"]) assert.ok(L10(bad).length > 0, bad)
  assert.deepEqual(L10("const t = QC_LABEL + ui.CHIP_MARK + GS.done"), [])
  assert.deepEqual(L10("const t = GT.round + ui.CHIP_MARK + 'R' + n"), [])
  assert.deepEqual(L10("const t = 'cache ' + v + ' ' + GS.need_you"), [])
})

// L11: the mod loader refuses a $.env.get whose first argument is not a string literal ("$.env.get takes a literal name as its first argument"), and the whole mod then fails to load.
// Every source under mods/ is scanned; the control plants a variable name into the real live/register.ts (a mutant of the shipped source) and the rule must go red.
const L11_RE = /\$\s*\??\.\s*env\s*\??\.\s*get\s*(?:\?\.)?\s*\((?!\s*(['"])[A-Za-z0-9_]*\1\s*[,)])/
const L11 = src => src.split('\n').flatMap((l, i) => (!/^\s*\/\//.test(l) && L11_RE.test(l) ? [`${i + 1}: ${l.trim().slice(0, 100)}`] : [])) // raw lines: code() would also drop the regex literals in register.ts
test('L11: every $.env.get under mods/ names its variable with a string literal', () => {
  assert.ok(modSources().includes('live/register.ts'))
  assert.deepEqual(scanMods(L11), [])
})
test('L11 control: a variable, a template and a call as the first argument are reported; a literal is not', () => {
  for (const bad of ['await $.env.get(k)', 'await $.env.get(`HOME`)', "await $.env.get(name('HOME'))", 'await $.env?.get(k)', 'await $?.env.get(k)', 'await $.env.get?.(k)', 'await $.env.get (k)']) assert.ok(L11(bad).length > 0, bad)
  for (const ok of ["await $.env.get('HOME').catch(() => undefined)", "await $.env.get( 'HOME' )", 'await $.env.get("X_Y")']) assert.deepEqual(L11(ok), [], ok)
  const real = readMod('live/register.ts')
  const mutant = real.replace("$.env.get('AUTOPILOT_CARD_MIRROR_DIR')", '$.env.get(k)')
  assert.notEqual(mutant, real, 'the mutant applied')
  assert.equal(L11(mutant).length, 1, 'the real register.ts with one call turned back into a variable goes red')
})
test('L11 control: the previous pattern (whitespace outside the lookahead, no optional chaining) is caught in both directions', () => {
  const oldSrc = L11_RE.source.replace(/^.*?\(\?!/, '\\$\\.env\\.get\\(\\s*(?!').replace('(?!\\s*(', '(?!(')
  assert.notEqual(oldSrc, L11_RE.source, 'the mutant applied')
  const oldRe = new RegExp(oldSrc)
  assert.ok(oldRe.test("$.env.get( 'HOME')"), 'old pattern falsely reports a legal literal (red where it must be green)')
  assert.ok(!L11_RE.test("$.env.get( 'HOME')"))
  for (const miss of ['$.env?.get(k)', '$?.env.get(k)', '$.env.get?.(k)', '$.env.get (k)']) {
    assert.ok(!oldRe.test(miss), 'old pattern misses ' + miss + ' (green where it must be red)')
    assert.ok(L11_RE.test(miss), miss)
  }
})

// ---- P2 pet tab: GLYPHS.pet.icons whitelist, petIconViolations, and L19 boundary ----
test('pet icons: GLYPHS.pet.icons entries (cat, chick, crab) pass petIconViolations and verifiedOk; tableGlyphs excludes them and EMOJI_BANNED exception is only pet.icons', () => {
  assert.deepEqual(Object.keys(ui.GLYPHS.pet.icons).sort(), ['cat', 'chick', 'crab'])
  assert.deepEqual(ui.petIconViolations(ui.GLYPHS), [])
  for (const [id, emoji, fallback] of [['cat', '🐱', ':3'], ['chick', '🐣', 'o<'], ['crab', '🦀', '}{']]) {
    assert.deepEqual(ui.GLYPHS.pet.icons[id], { id, emoji, fallback, verified: 'pending-owner' })
    assert.equal(ui.verifiedOk(ui.GLYPHS.pet.icons[id].verified), true)
    assert.equal(ui.tableGlyphs(ui.GLYPHS).includes(emoji), false, 'tableGlyphs excludes ' + emoji)
  }
  assert.deepEqual(ui.glyphTableViolations(ui.GLYPHS), [], 'other glyph tables stay valid without pet.icons')
  // EMOJI_BANNED exception applies ONLY to GLYPHS.pet.icons: planting an emoji into any other key of GLYPHS fails glyphTableViolations
  const nonPetEmoji = clone()
  nonPetEmoji.state.running = '🐱'
  assert.ok(ui.glyphTableViolations(nonPetEmoji).some(v => v.includes('🐱')), 'emoji outside pet.icons is rejected')
  const nonPetBanned = clone()
  nonPetBanned.structure.bullet = '⚠'
  assert.ok(ui.glyphTableViolations(nonPetBanned).some(v => v.includes('⚠')), 'EMOJI_BANNED outside pet.icons is rejected')
})

test('petIconViolations controls: ⚠️, emoji with U+FE0F, width-1 char, bad fallback and bad verified are each reported', () => {
  for (const [label, patch] of [
    ['⚠️', e => { e.emoji = '⚠️' }],
    ['emoji with U+FE0F', e => { e.emoji = '🐱\uFE0F' }],
    ['width-1 char', e => { e.emoji = 'x' }],
    ['width-1 symbol', e => { e.emoji = '✧' }],
    ['single-char fallback', e => { e.fallback = ':' }],
    ['three-char fallback', e => { e.fallback = ':3)' }],
    ['CJK fallback', e => { e.fallback = '寵' }],
    ['East Asian Ambiguous fallback', e => { e.fallback = '✧!' }],
    ['bad verified', e => { e.verified = 'owner-11-18' }],
  ]) {
    const g = clone()
    patch(g.pet.icons.cat)
    const v = ui.petIconViolations(g)
    assert.ok(v.length > 0, label + ': ' + JSON.stringify(v))
  }
})

// L19 (tux-guidelines.md): render modules (shell.ts, band.tsx, consolepages.ts; exceptions panel.ts, pettab.ts) must not reference
// `pace.v1`, `capacity.quota-pane`, `codeforge.panel`, nor import/re-export mods/live/panel.ts (except P6b transitional `readLegacyUsage` in shell.ts).
const L19_RENDER_MODULES = ['shell.ts', 'band.tsx', 'consolepages.ts']
const L19_EXCEPTIONS = ['panel.ts', 'pettab.ts']
const L19_FORBIDDEN_STRINGS = /\bpace\.v1\b|capacity\.quota-pane|codeforge\.panel/
const L19_PANEL_REEXPORT = /\bexport\s+(?:\*|\{[^}]*\})\s*from\s*['"]\.\/panel(?:\.ts)?['"]/
const L19_PANEL_REQUIRE = /\brequire\s*\(\s*['"]\.\/panel(?:\.ts)?['"]\s*\)/
const L19_PANEL_IMPORT = /\bimport\s+((?:type\s+)?(?:\{[^}]*\}|[^\n;{}]+))\s+from\s+['"]\.\/panel(?:\.ts)?['"]/g
const L19_PANEL_SIDE_EFFECT = /\bimport\s+['"]\.\/panel(?:\.ts)?['"]/
function l19Violations(file, src) {
  const c = code(src)
  const out = []
  for (const h of hits(src, L19_FORBIDDEN_STRINGS)) out.push(file + ' forbidden string ' + h)
  if (L19_PANEL_REEXPORT.test(c)) out.push(file + ' re-exports panel.ts')
  if (L19_PANEL_REQUIRE.test(c)) out.push(file + ' requires panel.ts')
  if (L19_PANEL_SIDE_EFFECT.test(c)) out.push(file + ' side-effect imports panel.ts')
  for (const m of c.matchAll(L19_PANEL_IMPORT)) {
    const clause = m[1].trim()
    if (file !== 'shell.ts') { out.push(file + ' imports panel.ts: ' + clause); continue }
    if (clause.startsWith('type ')) continue
    const named = /^\{([^}]*)\}$/.exec(clause)
    if (named === null) { out.push(file + ' non-named import of panel.ts: ' + clause); continue }
    const ids = named[1].split(',').map(x => x.trim()).filter(Boolean).filter(x => !x.startsWith('type '))
    if (ids.some(x => x !== 'readLegacyUsage' && x !== 'STALE_MS')) out.push(file + ' imports disallowed symbol from panel.ts: ' + ids.join(','))
  }
  return out
}
// Reverse check on pettab.ts: must never touch pace.v1, quota, usage, or .side
const L19_REVERSE_RE = /pace\.v1|quota|usage|\.side/i
const l19ReverseViolations = src => src.split('\n').flatMap((l, i) => (L19_REVERSE_RE.test(l) ? [`${i + 1}: ${l.trim().slice(0, 100)}`] : []))

test('L19: render modules (shell.ts, band.tsx, consolepages.ts) hold no forbidden strings or panel.ts imports/re-exports; exceptions panel.ts and pettab.ts are explicit', () => {
  assert.deepEqual(L19_RENDER_MODULES, ['shell.ts', 'band.tsx', 'consolepages.ts'])
  assert.deepEqual(L19_EXCEPTIONS, ['panel.ts', 'pettab.ts'])
  for (const f of L19_RENDER_MODULES) assert.deepEqual(l19Violations(f, read(f)), [], f)
  // the schema literal lives in the shared contract; panel.ts re-exports it. Render modules still must not name it.
  for (const rel of modSources()) {
    if (rel === path.join('live', 'panel.ts') || rel === path.join('tux', 'contracts', 'panel.ts')) continue
    assert.deepEqual(hits(readMod(rel), /codeforge\.panel/), [], rel + ' must not contain codeforge.panel')
  }
  assert.deepEqual(l19ReverseViolations(read('pettab.ts')), [], 'pettab.ts reverse check')
})

test('L19 controls: planted literals, panel.ts imports/re-exports in render modules, and planted panel.usage in a temp copy of pettab.ts all turn red', async () => {
  for (const f of L19_RENDER_MODULES) {
    const clean = read(f)
    assert.ok(l19Violations(f, clean + "\nconst x = 'codeforge.panel/1'").length > 0, f + ' codeforge.panel')
    assert.ok(l19Violations(f, clean + "\nconst x = 'pace.v1'").length > 0, f + ' pace.v1')
    assert.ok(l19Violations(f, clean + "\nexport { readPet } from './panel.ts'").length > 0, f + ' re-export panel.ts')
    assert.ok(l19Violations(f, clean + "\nimport { readPet } from './panel.ts'").length > 0, f + ' import readPet from panel.ts')
  }
  assert.ok(l19Violations('band.tsx', read('band.tsx') + "\nimport { readLegacyUsage } from './panel.ts'").length > 0, 'band.tsx cannot import readLegacyUsage')
  assert.ok(l19Violations('consolepages.ts', read('consolepages.ts') + "\nimport { readLegacyUsage } from './panel.ts'").length > 0, 'consolepages.ts cannot import readLegacyUsage')
  // Reverse check negative control on a temp copy of pettab.ts
  const tmp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'pettab-l19-'))
  try {
    const tmpPet = path.join(tmp, 'pettab.ts')
    fs.copyFileSync(path.join(__dirname, 'pettab.ts'), tmpPet)
    assert.deepEqual(l19ReverseViolations(fs.readFileSync(tmpPet, 'utf8')), [])
    fs.appendFileSync(tmpPet, '\nconst leak = panel.usage\n')
    assert.ok(l19ReverseViolations(fs.readFileSync(tmpPet, 'utf8')).length > 0, 'planted panel.usage in temp pettab.ts is red')
  } finally { fs.rmSync(tmp, { recursive: true, force: true }) }
  // readPet with usage/side poison fields returns identical output
  const panelMod = await import(path.join(__dirname, 'panel.ts'))
  const basePanel = {
    schema: 'codeforge.panel/1',
    updated_at_ms: 1_000_000,
    pet: { title: 'Cat', sprite: [[{ text: 'ok' }]], tiers: { 40: [[{ text: 'HP 10/10' }]] }, icon: { id: 'cat', emoji: '🐱', fallback: ':3', text: '🐱' } },
  }
  const poisoned = {
    ...basePanel,
    usage: { tiers: { 40: [[{ text: '$99.00' }], [{ text: '5h 99%' }]] } },
    side: { usage: { tiers: { 30: [[{ text: '$50' }]] } }, memory: { tiers: { 30: [[{ text: 'poison' }]] } } },
  }
  assert.deepEqual(panelMod.readPet(poisoned), panelMod.readPet(basePanel))
})
