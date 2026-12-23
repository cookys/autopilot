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
//   - todo reads the same 等你動手 feed the panel polls (the awaiting feed over the decision
//     store's `show --json`, through the AUTOPILOT_DECIDE_STORE_BIN seam — the fake store is
//     always a test script, never the real one — except the marker-routing test below, which runs the
//     real store against throwaway sandbox repos): an awaiting card prints with its operator
//     steps, an empty store prints the panel's empty page, the store's rc 19 still prints the
//     good cards and names the damaged file on stderr, an `open`-status card never shows, and a
//     dead or unparseable store exits 1 with the reason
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

function runPrint(bin, home, args, extraEnv = {}, cwd) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8', timeout: 110_000,
    ...(cwd !== undefined ? { cwd } : {}),
    env: { ...process.env, HOME: home, AUTOPILOT_PANEL_PRINT_FLEET_BIN: bin, AUTOPILOT_LOCALE: 'zh-TW', LC_ALL: '', LANG: '', ...extraEnv },
  })
}

// The fake decision store (the AUTOPILOT_DECIDE_STORE_BIN seam): `node <bin> show --json` is what
// the awaiting feed runs, so the fake is a node script that writes what the test asked for and
// exits with its rc. Every todo test pins this seam — the real scripts/open-decision.js is never
// invoked (it would read a real store, never touched here).
function fakeStore(dir, rc, stdout, stderr = '') {
  const bin = path.join(dir, 'open-decision.js')
  fs.writeFileSync(bin, 'process.stderr.write(' + JSON.stringify(stderr) + ')\nprocess.stdout.write(' + JSON.stringify(stdout) + ')\nprocess.exitCode = ' + rc + '\n')
  return bin
}

// The v74 ctx panel-print.js builds for a todo print (pageCtx + the v74 block), rebuilt here from
// the same parsed store cards so frameRows is called the same way.
function todoCtx(mods, awaiting, { cols = 120, rows = 40, damaged = [] } = {}) {
  return {
    live: null, console: null, size: { cols, rows }, t: mods.i18n.makeT('zh-TW'), nowMs: NOW_MS,
    v74: { pm: null, pmFetchedMs: null, decide: null, awaiting, awaitingFetchedMs: NOW_MS, damaged, decideFetchedMs: NOW_MS, todo: null, nav: { cursor: 0, picks: {}, notes: {}, noteMode: false }, ages: {}, errors: {} },
  }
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

// (c) a store that cannot be read — the bin does not exist, or `show --json` answers rc 0 with an
// unparseable body — exits non-zero, names the command in the message and carries the reason.
// (The pre-wiring version of this test asserted todo always fails; todo now reads the store, and
// this is the remaining failure shape: a read that produced no rows at all.)
test('todo with an unreadable store exits non-zero and names the reason', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-print-todo-dead-'))
  try {
    const fleet = fakeFleet(dir, null)
    const deadBin = path.join(dir, 'missing-store.js') // never created: the spawn fails
    const r = runPrint(fleet, dir, ['--page', 'todo'], { AUTOPILOT_DECIDE_STORE_BIN: deadBin })
    assert.notEqual(r.status, 0)
    assert.equal(r.stdout, '')
    assert.ok(r.stderr.includes('panel-print: missing todo cards (open-decision.js show --json:'), r.stderr)
    assert.ok(r.stderr.includes('ENOENT') || r.stderr.includes('cannot find') || r.stderr.trim().length > 'panel-print: missing todo cards (open-decision.js show --json:)'.length, 'stderr carries the reason: ' + r.stderr)
    assertFleetCalls(dir, 0) // todo reads the store, never the fleet list
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('todo with an unparseable store body exits non-zero and names the reason', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-print-todo-badjson-'))
  try {
    const fleet = fakeFleet(dir, null)
    const bin = fakeStore(dir, 0, '{bad')
    const r = runPrint(fleet, dir, ['--page', 'todo'], { AUTOPILOT_DECIDE_STORE_BIN: bin })
    assert.notEqual(r.status, 0)
    assert.equal(r.stdout, '')
    assert.ok(r.stderr.includes('panel-print: missing todo cards (open-decision.js show --json:'), r.stderr)
    assert.ok(r.stderr.includes('invalid awaiting json'), r.stderr)
    assertFleetCalls(dir, 0)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

// (a) one awaiting_operator_action card with four steps: the print is EXACTLY the frameRows text
// the panel's own todo page produces, and the title and every step are in it.
test('todo prints the awaiting card with every operator step, exactly as the panel draws it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-print-todo-card-'))
  try {
    const card = { id: 'd-await0001', title: '換版說 yes', question: '到 thinksmart--claude 的 tmux pane 輸入框打 yes 送出', status: 'awaiting_operator_action', operator_steps: ['ssh 到 cuda 主機', '進 thinksmart--claude 的 tmux', '到 live pane 的輸入框', '打 yes 送出'] }
    const fleet = fakeFleet(dir, null)
    const bin = fakeStore(dir, 0, JSON.stringify({ schema: 'autopilot.decision/2', decisions: [card] }))
    const r = runPrint(fleet, dir, ['--page', 'todo', '--cols', '120', '--rows', '40'], { AUTOPILOT_DECIDE_STORE_BIN: bin })
    assert.equal(r.status, 0, r.stderr)
    assert.ok(r.stdout.includes(card.title), r.stdout)
    for (const step of card.operator_steps) assert.ok(r.stdout.includes(step), step)
    const mods = await loadPanelMods()
    const parsed = mods.feeds.parseAwaitingJson(JSON.stringify({ decisions: [card] }))
    assert.ok(parsed !== null && parsed.length === 1)
    const page = mods.index.PAGES.find(p => p.id === 'todo')
    const expected = mods.frame.frameRows(page, todoCtx(mods, parsed)).map(row => rowText(row) + '\n').join('')
    assert.equal(r.stdout, expected, 'todo output must equal frameRows text for the awaiting card')
    assertFleetCalls(dir, 0) // the store feed, not the fleet list
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

// todofoot 01MABY9RJK: with a card waiting on the operator, the bottom line names the count and
// never says the calm line — in both locales (zh-TW pinned by runPrint, en via the env override).
test('todo with an awaiting card names the count in the bottom line, never the calm line', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-print-todo-foot-'))
  try {
    const card = { id: 'd-awaitfoot1', title: '換版說 yes', question: '到 live pane 的輸入框打 yes 送出', status: 'awaiting_operator_action', operator_steps: ['打 yes 送出'] }
    const fleet = fakeFleet(dir, null)
    const bin = fakeStore(dir, 0, JSON.stringify({ schema: 'autopilot.decision/2', decisions: [card] }))
    const zh = runPrint(fleet, dir, ['--page', 'todo', '--cols', '120', '--rows', '40'], { AUTOPILOT_DECIDE_STORE_BIN: bin })
    assert.equal(zh.status, 0, zh.stderr)
    assert.ok(zh.stdout.includes('1 張等你動手'), zh.stdout)
    assert.ok(!zh.stdout.includes('沒有要你處理的事'), zh.stdout)
    const en = runPrint(fleet, dir, ['--page', 'todo', '--cols', '120', '--rows', '40'], { AUTOPILOT_DECIDE_STORE_BIN: bin, AUTOPILOT_LOCALE: 'en' })
    assert.equal(en.status, 0, en.stderr)
    assert.ok(en.stdout.includes('1 card(s) wait on your hands'), en.stdout)
    assert.ok(!en.stdout.includes('Nothing needs you'), en.stdout)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

// (b) rc 1 with BOTH streams empty = the store read cleanly and found no live card: the panel's
// own empty page (等 no-cards, not the missing-source row) and exit 0.
test('todo with an empty store (rc 1, both streams empty) prints the empty page and exits 0', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-print-todo-empty-'))
  try {
    const fleet = fakeFleet(dir, null)
    const bin = fakeStore(dir, 1, '', '')
    const r = runPrint(fleet, dir, ['--page', 'todo', '--cols', '120', '--rows', '40'], { AUTOPILOT_DECIDE_STORE_BIN: bin })
    assert.equal(r.status, 0, r.stderr)
    // todo names the store root it read on stderr (exactly one line, the caller-cwd repo root) and a read
    // that landed never says 資料不足 even when it found no card
    assert.equal(r.stderr, 'panel-print: 讀的卡庫：' + REPO + '\n')
    const mods = await loadPanelMods()
    const page = mods.index.PAGES.find(p => p.id === 'todo')
    const expected = mods.frame.frameRows(page, todoCtx(mods, [])).map(row => rowText(row) + '\n').join('')
    assert.equal(r.stdout, expected, 'empty store prints frameRows for awaiting: []')
    assert.ok(r.stdout.includes('目前沒有待辦卡'), r.stdout)
    assert.ok(!r.stdout.includes('資料不足，無法判定'), 'a read store with no card is not missing data: ' + r.stdout)
    assert.ok(!/\x1b/.test(r.stdout))
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

// (d) rc 19 = a damaged card file, but stdout still carries every good card: the good card prints
// (exit 0) and the damaged file name lands on one stderr line.
test('todo with rc 19 prints the good card and names the damaged file on stderr', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-print-todo-damaged-'))
  try {
    const card = { id: 'd-await0002', title: '好的卡', question: '沒有損壞的卡', status: 'awaiting_operator_action', operator_steps: ['做一件事'] }
    const body = JSON.stringify({ schema: 'autopilot.decision/2', decisions: [card], damaged: [{ file: 'broken-card.json', error: '不是完整的 JSON' }] })
    const fleet = fakeFleet(dir, null)
    const bin = fakeStore(dir, 19, body, 'open-decision: 卡檔損壞：broken-card.json — 不是完整的 JSON\n')
    const r = runPrint(fleet, dir, ['--page', 'todo', '--cols', '120', '--rows', '40'], { AUTOPILOT_DECIDE_STORE_BIN: bin })
    assert.equal(r.status, 0, r.stderr)
    assert.ok(r.stdout.includes(card.title), r.stdout)
    assert.ok(r.stdout.includes('做一件事'), r.stdout)
    assert.equal(r.stderr.trim().split('\n').length, 2, 'two stderr lines (store root + damage): ' + r.stderr)
    assert.ok(r.stderr.includes('broken-card.json'), r.stderr)
    const mods = await loadPanelMods()
    const parsed = mods.feeds.parseAwaitingJson(body)
    const page = mods.index.PAGES.find(p => p.id === 'todo')
    const expected = mods.frame.frameRows(page, todoCtx(mods, parsed, { damaged: ['broken-card.json'] })).map(row => rowText(row) + '\n').join('')
    assert.equal(r.stdout, expected, 'todo output must equal frameRows text for the good card')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

// (e) a card the store still holds in `open` status is not the operator's to act on: it never
// shows on the todo page — an empty page prints instead, exit 0.
test('todo never shows an open-status card', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-print-todo-open-'))
  try {
    const card = { id: 'd-open0001', title: '還開著', question: '還開著的卡', status: 'open', operator_steps: [] }
    const fleet = fakeFleet(dir, null)
    const bin = fakeStore(dir, 0, JSON.stringify({ schema: 'autopilot.decision/2', decisions: [card] }))
    const r = runPrint(fleet, dir, ['--page', 'todo', '--cols', '120', '--rows', '40'], { AUTOPILOT_DECIDE_STORE_BIN: bin })
    assert.equal(r.status, 0, r.stderr)
    assert.ok(!r.stdout.includes('還開著'), 'the open card must not appear: ' + r.stdout)
    assert.ok(r.stdout.includes('目前沒有待辦卡'), r.stdout)
    const mods = await loadPanelMods()
    const page = mods.index.PAGES.find(p => p.id === 'todo')
    const expected = mods.frame.frameRows(page, todoCtx(mods, [])).map(row => rowText(row) + '\n').join('')
    assert.equal(r.stdout, expected)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

// todofoot3 01MABY9RJK: the store still holds an `open` decision card and no card waits on the
// operator, but the todo page's whole-page ctx always carries console: null — the pending side was
// never looked at, so the bottom line must not declare the all-clear calm line in either locale.
test('todo with an open decision card and no awaiting card never says the calm line', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-print-todo-opencalm-'))
  try {
    const card = { id: 'd-open0002', title: '還開著', question: '還開著的卡', status: 'open', operator_steps: [] }
    const fleet = fakeFleet(dir, null)
    const bin = fakeStore(dir, 0, JSON.stringify({ schema: 'autopilot.decision/2', decisions: [card] }))
    const zh = runPrint(fleet, dir, ['--page', 'todo', '--cols', '120', '--rows', '40'], { AUTOPILOT_DECIDE_STORE_BIN: bin })
    assert.equal(zh.status, 0, zh.stderr)
    assert.ok(!zh.stdout.includes('沒有要你處理的事'), zh.stdout)
    const en = runPrint(fleet, dir, ['--page', 'todo', '--cols', '120', '--rows', '40'], { AUTOPILOT_DECIDE_STORE_BIN: bin, AUTOPILOT_LOCALE: 'en' })
    assert.equal(en.status, 0, en.stderr)
    assert.ok(!en.stdout.includes('Nothing needs you'), en.stdout)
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

// ---- the todopage2 fixes: cards without steps, damaged-only stores, long steps, killed stores, control text ----

// 必修 1: a card with no operator_steps must not vanish: awaiting_operator splits on newlines, else the question
test('todo keeps a card with no operator_steps: the awaiting_operator note, then the question, draws as its steps (negative: the old parse drops it)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-print-todo-nosteps-'))
  try {
    const body = { schema: 'autopilot.decision/2', decisions: [
      { id: 'd-note0001', title: '只有備註', question: 'q2', status: 'awaiting_operator_action', awaiting_operator: '先 ssh\n\n再打 yes' },
      { id: 'd-bare00001', title: '都沒有', question: '問題本身就是步驟', status: 'awaiting_operator_action' },
    ] }
    const fleet = fakeFleet(dir, null)
    const bin = fakeStore(dir, 0, JSON.stringify(body))
    const r = runPrint(fleet, dir, ['--page', 'todo'], { AUTOPILOT_DECIDE_STORE_BIN: bin })
    assert.equal(r.status, 0, r.stderr)
    assert.ok(r.stdout.includes('只有備註'), 'the no-steps card prints: ' + r.stdout)
    assert.ok(r.stdout.includes('1. 先 ssh'), r.stdout)
    assert.ok(r.stdout.includes('2. 再打 yes'), r.stdout)
    assert.ok(r.stdout.includes('1. 問題本身就是步驟'), 'the question is the single step: ' + r.stdout)
    assert.ok(!r.stdout.includes('目前沒有待辦卡'), 'the empty page does not show')
    assertFleetCalls(dir, 0)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

// 必修 4: a damaged store with no good card draws the damaged row (not the empty page) and still exits 0
test('todo with only damaged card files draws the damaged row and exits 0 (negative: the old draw says 目前沒有待辦卡)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-print-todo-dmgonly-'))
  try {
    const body = JSON.stringify({ schema: 'autopilot.decision/2', decisions: [], damaged: [{ file: 'broken-card.json', error: '不是完整的 JSON' }] })
    const fleet = fakeFleet(dir, null)
    const bin = fakeStore(dir, 19, body, 'open-decision: 卡檔損壞：broken-card.json — 不是完整的 JSON\n')
    const r = runPrint(fleet, dir, ['--page', 'todo'], { AUTOPILOT_DECIDE_STORE_BIN: bin })
    assert.equal(r.status, 0, r.stderr)
    assert.ok(r.stdout.includes('卡檔損壞，讀不到：'), r.stdout)
    assert.ok(r.stdout.includes('broken-card.json'), r.stdout)
    assert.ok(!r.stdout.includes('目前沒有待辦卡'), 'the empty page is replaced by the damaged row')
    assertFleetCalls(dir, 0)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

// 必修 5: a very long step prints in full at 40 and 80 columns — wrapped, never cut with …
test('todo prints a very long step in full at 40 and 80 columns (negative: the old fit cuts the tail)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-print-todo-long-'))
  try {
    const step = '在 cuda 主機的 tmux pane 輸入框打 yes 送出，然後等 fleet watch 的綠燈，再把審查結論寫回單上，最後合併並清理 worktree'
    const card = { id: 'd-long0001', title: '長步驟卡', question: 'q', status: 'awaiting_operator_action', operator_steps: [step] }
    const fleet = fakeFleet(dir, null)
    const bin = fakeStore(dir, 0, JSON.stringify({ schema: 'autopilot.decision/2', decisions: [card] }))
    for (const cols of [40, 80]) {
      const r = runPrint(fleet, dir, ['--page', 'todo', '--cols', String(cols)], { AUTOPILOT_DECIDE_STORE_BIN: bin })
      assert.equal(r.status, 0, r.stderr)
      assert.ok(!r.stdout.includes('…'), 'no ellipsis at ' + cols)
      assert.ok(r.stdout.includes('最後合併並清理 worktree'), 'the tail of the step survives at ' + cols + ': ' + r.stdout)
      const lines = r.stdout.split('\n')
      for (const line of lines) {
        if (line.trim() === '') continue
        const wide = [...line].reduce((n, ch) => n + (ch.codePointAt(0) > 0x1100 ? 2 : 1), 0)
        assert.ok(wide <= cols, 'row fits ' + cols + ' cols: ' + JSON.stringify(line))
      }
    }
    assertFleetCalls(dir, 0)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

// 小修: a store killed by a signal is a failure, never the rc-1-empty-both-streams "no cards" shape
test('todo with a signal-killed store exits non-zero and names the signal, never the empty page (negative: the old runArgv printed the empty page)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-print-todo-sigkill-'))
  try {
    const fleet = fakeFleet(dir, null)
    const bin = path.join(dir, 'kill-store.js')
    fs.writeFileSync(bin, "process.kill(process.pid, 'SIGKILL')\n")
    fs.chmodSync(bin, 0o755)
    const r = runPrint(fleet, dir, ['--page', 'todo'], { AUTOPILOT_DECIDE_STORE_BIN: bin })
    assert.notEqual(r.status, 0)
    assert.ok(r.stderr.includes('signal'), r.stderr)
    assert.ok(!r.stdout.includes('目前沒有待辦卡'), 'a killed store must not print the empty page')
    assertFleetCalls(dir, 0)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

// 小修: control characters in the card text are filtered before printing (shared cleanCardText, rows.ts)
test('todo filters control characters and takes a multi-line question’s first non-blank line as the title, with no flush-left row', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-print-todo-ctl-'))
  try {
    const cards = [
      { id: 'd-ctl00001', title: '鈴\x07格\x08退\r回\t位\u0085鬼', question: 'q-ctl', status: 'awaiting_operator_action', operator_steps: ['步\x1b[31m驟'] },
      { id: 'd-multiline1', title: null, question: '第一行標題\n\n第二行', status: 'awaiting_operator_action', operator_steps: [] },
    ]
    const fleet = fakeFleet(dir, null)
    const bin = fakeStore(dir, 0, JSON.stringify({ schema: 'autopilot.decision/2', decisions: cards }))
    const r = runPrint(fleet, dir, ['--page', 'todo'], { AUTOPILOT_DECIDE_STORE_BIN: bin })
    assert.equal(r.status, 0, r.stderr)
    assert.ok(r.stdout.includes('鈴格退回 位鬼'), 'bell/backspace/CR/C1 gone, Tab one space: ' + r.stdout)
    assert.ok(!/\x07|\x08|\r|\x1b|\u0085/.test(r.stdout), 'no control characters in the output: ' + JSON.stringify(r.stdout))
    assert.ok(r.stdout.includes('第一行標題'), 'the question’s first non-blank line is the title: ' + r.stdout)
    for (const line of r.stdout.split('\n')) {
      if (line.includes('第二行')) assert.ok(line.startsWith('  '), 'no flush-left continuation row: ' + JSON.stringify(line))
    }
    assertFleetCalls(dir, 0)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

// todopage4: both columns filled — the close --awaiting-operator rewrite (awaiting_operator) wins over the
// operator_steps stored at open, so a rewritten card never prints its stale steps
test('todo prints the awaiting_operator steps when a card carries both columns (negative: the old order prints the stale operator_steps)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-print-todo-both-'))
  try {
    const card = { id: 'd-both00001', title: '兩欄都有', question: '問題q', status: 'awaiting_operator_action', operator_steps: ['舊步驟一', '舊步驟二'], awaiting_operator: '新做法' }
    const fleet = fakeFleet(dir, null)
    const bin = fakeStore(dir, 0, JSON.stringify({ schema: 'autopilot.decision/2', decisions: [card] }))
    const r = runPrint(fleet, dir, ['--page', 'todo'], { AUTOPILOT_DECIDE_STORE_BIN: bin })
    assert.equal(r.status, 0, r.stderr)
    assert.ok(r.stdout.includes('1. 新做法'), 'the awaiting_operator step prints: ' + r.stdout)
    assert.ok(!r.stdout.includes('舊步驟一'), 'the stale operator_steps do not print: ' + r.stdout)
    assert.ok(!r.stdout.includes('舊步驟二'), r.stdout)
    assertFleetCalls(dir, 0)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

// todopage4: the store-root line on stderr — success or failure alike, from the caller's cwd, stdout untouched
test('todo names the store root it read on stderr (success, failure and the non-repo cwd fallback); stdout stays clean', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-print-todo-root-'))
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-print-todo-cwd-'))
  try {
    const fleet = fakeFleet(dir, null)
    // success: the line carries the repo root of the caller's cwd (here: this repo, the child inherits the test's cwd)
    const okBin = fakeStore(dir, 0, JSON.stringify({ schema: 'autopilot.decision/2', decisions: [] }))
    const ok = runPrint(fleet, dir, ['--page', 'todo'], { AUTOPILOT_DECIDE_STORE_BIN: okBin })
    assert.equal(ok.status, 0, ok.stderr)
    assert.ok(ok.stderr.includes('panel-print: 讀的卡庫：' + REPO), 'store root on stderr: ' + ok.stderr)
    assert.ok(!ok.stdout.includes('讀的卡庫'), 'stdout is the page alone: ' + ok.stdout)
    // failure: the dead store still names the root
    const deadBin = path.join(dir, 'dead.js')
    const bad = runPrint(fleet, dir, ['--page', 'todo'], { AUTOPILOT_DECIDE_STORE_BIN: deadBin })
    assert.notEqual(bad.status, 0)
    assert.ok(bad.stderr.includes('panel-print: 讀的卡庫：' + REPO), 'store root on stderr even on failure: ' + bad.stderr)
    // a cwd outside any git repo falls back to the cwd itself (inside a repo-shaped TMPDIR the root is that repo)
    const fallback = runPrint(fleet, dir, ['--page', 'todo'], { AUTOPILOT_DECIDE_STORE_BIN: okBin }, cwd)
    assert.equal(fallback.status, 0, fallback.stderr)
    const probe = spawnSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', cwd })
    const expectedRoot = probe.status === 0 && probe.stdout.trim() !== '' ? probe.stdout.trim() : cwd
    assert.ok(fallback.stderr.includes('panel-print: 讀的卡庫：' + expectedRoot), 'cwd names its store root: ' + fallback.stderr)
    assert.ok(!fallback.stdout.includes('讀的卡庫'), 'stdout is the page alone: ' + fallback.stdout)
    assertFleetCalls(dir, 0)
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); fs.rmSync(dir, { recursive: true, force: true }) }
})

// The one test that runs the REAL scripts/open-decision.js (never the fake store): the 讀的卡庫 line must
// survive the session marker routing the read to another repo. cwd is repoA (holds the card), the marker
// names repoB — the store reads repoB first, then the cwd repo (repos_read), so the stderr line names both
// with the marker's repo first and never claims only repoA was read. Everything lives in throwaway dirs,
// the marker is a fake session marker (AUTOPILOT_SESSION_MODE_DIR), and the scratch-path card guard is
// switched off for the sandbox repos only (AUTOPILOT_ALLOW_SCRATCH_CARD).
test('todo names the repos the store actually read: the session marker repo first, then the cwd repo (negative: the old line claims only the cwd repo)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-print-todo-marker-'))
  const git = ['git', '-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'init.defaultBranch=develop', '-c', 'commit.gpgsign=false']
  const run = (cwd, argv, env) => spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', cwd, env })
  try {
    const repoA = path.join(dir, 'repo-a'), repoB = path.join(dir, 'repo-b'), modes = path.join(dir, 'modes')
    for (const repo of [repoA, repoB]) {
      fs.mkdirSync(repo)
      assert.equal(run(repo, [...git, 'init', '-q']).status, 0)
      assert.equal(run(repo, [...git, 'commit', '-q', '--allow-empty', '-m', 'base']).status, 0)
    }
    fs.mkdirSync(modes)
    const marker = { session_id: 'pp-todo-marker', level: null, started_at: new Date().toISOString(), expires_at: new Date(Date.now() + 3_600_000).toISOString(), root_run_id: 'job-panel-print-test', repo_root: repoB }
    fs.writeFileSync(path.join(modes, 'pp-todo-marker.json'), JSON.stringify(marker))
    // a clean child env: no ambient session marker, root run id or card-routing state may reach the real store
    const cardEnv = { ...process.env }
    for (const k of ['AUTOPILOT_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_SESSION_ID', 'CODEX_THREAD_ID', 'AUTOPILOT_ROOT_RUN_ID', 'AUTOPILOT_SESSION_MODE_DIR', 'AUTOPILOT_DECIDE_STORE_BIN']) delete cardEnv[k]
    Object.assign(cardEnv, { AUTOPILOT_ALLOW_SCRATCH_CARD: '1', AUTOPILOT_CARD_NOTIFY: 'off', AUTOPILOT_DECISION_RECALL: 'off' })
    const OD = path.join(REPO, 'scripts', 'open-decision.js')
    const opened = run(repoA, [process.execPath, OD, 'open', '--category', 'goal', '--executor', 'ns/cc/exec--claude', '--title', '要改嗎', '--question', '面板的卡庫標示?', '--option', 'a::1', '--option', 'b::2', '--recommendation', 'a'], cardEnv)
    assert.equal(opened.status, 0, opened.stderr)
    const id = (opened.stdout.match(/d-[0-9a-f]{8}/) || [])[0]
    assert.ok(id, 'a card id is printed: ' + opened.stdout)
    const awaiting = run(repoA, [process.execPath, OD, 'close', '--id', id, '--answer', '決定好了', '--awaiting-operator', '把第二槽插好'], cardEnv)
    assert.equal(awaiting.status, 0, awaiting.stderr)
    // the print: cwd repoA, marker -> repoB. The stderr line names repoB first (the store read it first),
    // then repoA — never only repoA — and the page lists the card stranded in repoA.
    const fleet = fakeFleet(dir, null)
    const printEnv = { ...cardEnv, HOME: dir, AUTOPILOT_PANEL_PRINT_FLEET_BIN: fleet, AUTOPILOT_LOCALE: 'zh-TW', LC_ALL: '', LANG: '', AUTOPILOT_SESSION_ID: 'pp-todo-marker', AUTOPILOT_SESSION_MODE_DIR: modes, AUTOPILOT_DECIDE_STORE_BIN: OD }
    const r = run(repoA, [process.execPath, SCRIPT, '--page', 'todo'], printEnv)
    assert.equal(r.status, 0, r.stderr)
    assert.ok(r.stderr.includes('panel-print: 讀的卡庫：' + repoB), 'the marker repo is named: ' + r.stderr)
    assert.ok(r.stderr.includes('、' + repoA), 'the cwd repo is named after it: ' + r.stderr)
    assert.ok(r.stderr.indexOf(repoB) < r.stderr.indexOf(repoA), 'the marker repo comes first: ' + r.stderr)
    assert.ok(r.stdout.includes('1 張等你動手'), 'the repoA card is on the page: ' + r.stdout)
    assert.ok(r.stdout.includes('把第二槽插好'), 'the awaiting step is drawn: ' + r.stdout)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
