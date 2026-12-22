'use strict'
// scripts/panel-print.test.js — panel-print.js: the read-only plain-text panel printer.
// Runs the real command as a child process against a fake `fleet` (the AUTOPILOT_PANEL_PRINT_FLEET_BIN
// seam) serving mods/live fixture JSON, in a throwaway HOME, and checks:
//   - tabs / decisions / decisions --id print EXACTLY the text the panel's own builders produce
//     (stripRows / frameRows from mods/live/pages/frame.ts, loaded with the same one-line .ts
//     resolve hook panel-print.js uses), not just a few keywords
//   - ANSI colour codes carried in card data never reach the output, while real brackets in a
//     title (e.g. `[WIP]`) survive verbatim
//   - a run leaves the fake HOME byte-for-byte unchanged (read-only), and the fake fleet is
//     only ever called with `decision list --json`
//   - a read failure (decision list rc != 0) and an unknown --id exit non-zero and name the item
//   - a successful read with no cards prints the panel's own empty page and exits 0 (normal state)
// Run: timeout 120 node --test scripts/panel-print.test.js
const test = require('node:test')
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { register } = require('node:module')
const { pathToFileURL } = require('node:url')

const REPO = path.resolve(__dirname, '..')
const SCRIPT = path.join(REPO, 'scripts', 'panel-print.js')
const LIVE = path.join(REPO, 'mods', 'live')
const DECIDE_FIXTURE = path.join(REPO, 'mods', 'live', 'fixtures', 'v74', 'decide.json')

// The fake fleet serves `fleet decision list --json` from a fixture file the test writes, or
// fails with rc 9 when the file is absent (courier unreachable, like a host with no courier).
// It records every argv it saw so the test can prove only the read-only list form is ever run.
function fakeFleet(dir, fixtureJson) {
  const bin = path.join(dir, 'fleet')
  const log = path.join(dir, 'fleet.log')
  if (fixtureJson !== null) fs.writeFileSync(path.join(dir, 'decisions.json'), fixtureJson)
  fs.writeFileSync(bin, `#!/bin/sh
echo "$*" >> ${JSON.stringify(log)}
if [ "$1" = decision ] && [ "$2" = list ] && [ "$3" = --json ]; then
  if [ -f ${JSON.stringify(path.join(dir, 'decisions.json'))} ]; then cat ${JSON.stringify(path.join(dir, 'decisions.json'))}; exit 0; fi
  echo 'fleet decision: courier_unreachable' >&2; exit 9
fi
echo 'fleet fake: unexpected argv' >&2; exit 2
`)
  fs.chmodSync(bin, 0o755)
  return bin
}

// Assert the fake fleet saw only `decision list --json`, once per command run.
function assertFleetCalls(dir, runs) {
  const log = path.join(dir, 'fleet.log')
  const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(x => x !== '') : []
  assert.deepEqual(calls, Array.from({ length: runs }, () => 'decision list --json'), 'fake fleet calls')
}

// The fleet JSON for the decide.json fixture cards, in the `card` shape parseDecideList reads.
function fleetJson(cards) {
  return JSON.stringify({ cards: cards.map(c => ({ card: { card_id: c.id, title: c.title, question: c.question, background: c.background, options: c.options.map(o => ({ label: o.label, description: o.detail })), recommendation: (c.options.find(o => o.recommended) || {}).label ?? null } })) })
}

function runPrint(bin, home, args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8', timeout: 110_000,
    env: { ...process.env, HOME: home, AUTOPILOT_PANEL_PRINT_FLEET_BIN: bin, AUTOPILOT_LOCALE: 'zh-TW', LC_ALL: '', LANG: '' },
  })
}

function tree(dir) {
  const out = {}
  const walk = (d, rel) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) walk(p, rel ? rel + '/' + e.name : e.name)
      else out[rel ? rel + '/' + e.name : e.name] = fs.readFileSync(p)
    }
  }
  walk(dir, '')
  return out
}

// Load the panel's own builders exactly as panel-print.js does: the one-line .ts resolve hook
// from mods/live/consolestrip.golden.js. The expected text is then derived from the parsed
// fixture cards (the same data the fake fleet serves), never from the command's output.
let panelModsPromise = null
function loadPanelMods() {
  if (panelModsPromise === null) {
    register('data:text/javascript,' + encodeURIComponent('export async function resolve(s,c,n){try{return await n(s,c)}catch(e){if(s.startsWith(\'.\')){try{return await n(s+\'.ts\',c)}catch{}}throw e}}'), pathToFileURL(__filename))
    panelModsPromise = (async () => {
      const i18n = await import(pathToFileURL(path.join(LIVE, 'i18n.ts')).href)
      const frame = await import(pathToFileURL(path.join(LIVE, 'pages', 'frame.ts')).href)
      const index = await import(pathToFileURL(path.join(LIVE, 'pages', 'index.ts')).href)
      const feeds = await import(pathToFileURL(path.join(LIVE, 'v74', 'feeds.ts')).href)
      return { i18n, frame, index, feeds }
    })()
  }
  return panelModsPromise
}

const NOW_MS = 1_765_000_000_000 // fixed clock: panel-print sets decideFetchedMs = nowMs, so the age is 0 either way
const rowText = row => row.map(s => s.text).join('')

// The ctx panel-print.js builds for a decisions print (pageCtx + the v74 block), rebuilt here
// from the same parsed cards so frameRows is called the same way.
function decisionsCtx(mods, cards, { cols = 120, rows = 40, cursor = 0 } = {}) {
  return {
    live: null, console: null, size: { cols, rows }, t: mods.i18n.makeT('zh-TW'), nowMs: NOW_MS,
    v74: { pm: null, pmFetchedMs: null, decide: cards, awaiting: null, decideFetchedMs: NOW_MS, todo: null, nav: { cursor, picks: {}, notes: {}, noteMode: false }, ages: { decide: NOW_MS }, errors: {} },
  }
}

test('tabs prints exactly stripRows output at both widths', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-print-tabs-'))
  try {
    const bin = fakeFleet(dir, null)
    const mods = await loadPanelMods()
    const page = mods.index.PAGES.find(p => p.id === 'decide')
    for (const [cols, rows] of [[120, 40], [60, 40]]) {
      const expected = mods.frame.stripRows(page, { live: null, console: null, size: { cols, rows }, t: mods.i18n.makeT('zh-TW'), nowMs: NOW_MS }).map(r => rowText(r) + '\n').join('')
      const r = runPrint(bin, dir, ['--page', 'tabs', '--cols', String(cols), '--rows', String(rows)])
      assert.equal(r.status, 0, r.stderr)
      assert.equal(r.stdout, expected, 'tabs at ' + cols + ' cols must equal stripRows text')
    }
    assertFleetCalls(dir, 0) // tabs reads only the PAGES registry: no fleet call at all
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('decisions prints exactly frameRows output, strips ANSI from card data, keeps [WIP] brackets, and writes nothing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-print-decisions-'))
  try {
    const cards = JSON.parse(fs.readFileSync(DECIDE_FIXTURE, 'utf8'))
    // Colour the question and the first option of the first card, and give its title real
    // brackets: the print must drop the escapes and keep the `[WIP]` text.
    const coloured = cards.map((c, i) => i === 0
      ? { ...c, title: '[WIP] ' + c.title, question: '\x1b[31m' + c.question + '\x1b[0m', options: c.options.map((o, j) => j === 0 ? { ...o, label: '\x1b[1m' + o.label + '\x1b[22m' } : o) }
      : c)
    const bin = fakeFleet(dir, fleetJson(coloured))
    const before = tree(dir)
    const r = runPrint(bin, dir, ['--page', 'decisions', '--cols', '120', '--rows', '40'])
    assert.equal(r.status, 0, r.stderr)
    assert.ok(!/\x1b/.test(r.stdout), 'no ANSI escape in the output')
    assert.ok(r.stdout.includes('[WIP]'), 'brackets in the title survive verbatim')
    const mods = await loadPanelMods()
    const parsed = mods.feeds.parseDecideList(fleetJson(coloured))
    assert.ok(parsed !== null && parsed.length === cards.length)
    const page = mods.index.PAGES.find(p => p.id === 'decide')
    // Expected text is derived from the same parsed cards, with the escape codes removed the
    // same way rowText does, so the comparison is exact, not keyword-based.
    const stripAnsi = s => s.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\)|[@-Z\\-_])/g, '')
    const expected = mods.frame.frameRows(page, decisionsCtx(mods, parsed.map(c => ({ ...c, title: stripAnsi(c.title), question: stripAnsi(c.question), options: c.options.map(o => ({ ...o, label: stripAnsi(o.label), detail: stripAnsi(o.detail) })) })))).map(r => stripAnsi(rowText(r)) + '\n').join('')
    assert.equal(r.stdout, expected, 'decisions output must equal frameRows text')
    assertFleetCalls(dir, 1)
    // The fake fleet's own log is the fake's, not the command's: remove it before comparing.
    fs.rmSync(path.join(dir, 'fleet.log'), { force: true })
    const after = tree(dir)
    assert.deepEqual(Object.keys(after).sort(), Object.keys(before).sort(), 'no file created or removed')
    for (const k of Object.keys(before)) assert.ok(before[k].equals(after[k]), 'unchanged: ' + k)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('decisions --id prints exactly frameRows output focused on that card', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-print-id-'))
  try {
    const cards = JSON.parse(fs.readFileSync(DECIDE_FIXTURE, 'utf8'))
    const bin = fakeFleet(dir, fleetJson(cards))
    const r = runPrint(bin, dir, ['--page', 'decisions', '--id', cards[1].id, '--cols', '120', '--rows', '40'])
    assert.equal(r.status, 0, r.stderr)
    const mods = await loadPanelMods()
    const parsed = mods.feeds.parseDecideList(fleetJson(cards))
    const page = mods.index.PAGES.find(p => p.id === 'decide')
    const expected = mods.frame.frameRows(page, decisionsCtx(mods, parsed, { cursor: 1 })).map(r => rowText(r) + '\n').join('')
    assert.equal(r.stdout, expected, 'decisions --id output must equal frameRows text at cursor 1')
    assertFleetCalls(dir, 1)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('todo is refused with the missing item named, not printed as an empty page', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-print-todo-'))
  try {
    const bin = fakeFleet(dir, null)
    const r = runPrint(bin, dir, ['--page', 'todo'])
    assert.notEqual(r.status, 0)
    assert.equal(r.stdout, '')
    assert.ok(r.stderr.includes('fleet todo'), r.stderr)
    assertFleetCalls(dir, 0)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('a missing decision list exits non-zero and names the item', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-print-missing-'))
  try {
    const bin = fakeFleet(dir, null) // no fixture: the fake fleet exits 9 like a host with no courier
    const r = runPrint(bin, dir, ['--page', 'decisions'])
    assert.notEqual(r.status, 0)
    assert.equal(r.stdout, '')
    assert.ok(r.stderr.includes('decision list'), r.stderr)
    assert.ok(r.stderr.includes('fleet decision list --json'), r.stderr)
    assertFleetCalls(dir, 1)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('a successful read with no cards prints the panel empty page and exits 0', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-print-empty-'))
  try {
    const bin = fakeFleet(dir, JSON.stringify({ cards: [] }))
    const r = runPrint(bin, dir, ['--page', 'decisions', '--cols', '120', '--rows', '40'])
    assert.equal(r.status, 0, r.stderr)
    assert.equal(r.stderr, '')
    const mods = await loadPanelMods()
    const page = mods.index.PAGES.find(p => p.id === 'decide')
    const expected = mods.frame.frameRows(page, decisionsCtx(mods, [])).map(r => rowText(r) + '\n').join('')
    assert.equal(r.stdout, expected, 'empty list prints frameRows for decide: []')
    assert.ok(!/\x1b/.test(r.stdout))
    assertFleetCalls(dir, 1)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('an unknown --id exits non-zero and names the card', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-print-badid-'))
  try {
    const cards = JSON.parse(fs.readFileSync(DECIDE_FIXTURE, 'utf8'))
    const bin = fakeFleet(dir, fleetJson(cards))
    const r = runPrint(bin, dir, ['--page', 'decisions', '--id', 'd-00000000'])
    assert.notEqual(r.status, 0)
    assert.ok(r.stderr.includes('d-00000000'), r.stderr)
    assertFleetCalls(dir, 1)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('an unknown --id with no cards at all still exits non-zero and names the card', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-print-badid-empty-'))
  try {
    const bin = fakeFleet(dir, JSON.stringify({ cards: [] }))
    const r = runPrint(bin, dir, ['--page', 'decisions', '--id', 'd-00000000'])
    assert.notEqual(r.status, 0)
    assert.ok(r.stderr.includes('d-00000000'), r.stderr)
    assertFleetCalls(dir, 1)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
