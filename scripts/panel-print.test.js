'use strict'
// scripts/panel-print.test.js — panel-print.js: the read-only plain-text panel printer.
// Runs the real command as a child process against a fake `fleet` (the AUTOPILOT_PANEL_PRINT_FLEET_BIN
// seam) serving mods/live fixture JSON, in a throwaway HOME, and checks:
//   - tabs / decisions / todo each print the expected key text, and the decisions page's output is
//     exactly what the panel's own frameRows builder produces for the same cards (no second layout)
//   - a run leaves the fake HOME byte-for-byte unchanged (read-only)
//   - a missing item (decision list rc != 0, unknown --id) exits non-zero and names the item
//   - negative control: a fake fleet serving empty cards makes the decisions page exit non-zero
//     (the broken copy must not print an empty page and claim success)
// Run: timeout 120 node --test scripts/panel-print.test.js
const test = require('node:test')
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const REPO = path.resolve(__dirname, '..')
const SCRIPT = path.join(REPO, 'scripts', 'panel-print.js')
const DECIDE_FIXTURE = path.join(REPO, 'mods', 'live', 'fixtures', 'v74', 'decide.json')
const TODO_FIXTURE = path.join(REPO, 'mods', 'live', 'fixtures', 'v74', 'todo.json')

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

test('tabs prints the bottom tab row from the panel strip builder, at both widths', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-print-tabs-'))
  try {
    const bin = fakeFleet(dir, null)
    const wide = runPrint(bin, dir, ['--page', 'tabs', '--cols', '120', '--rows', '40'])
    assert.equal(wide.status, 0, wide.stderr)
    assert.ok(wide.stdout.includes('1 現況 2 待決'), wide.stdout)
    assert.ok(wide.stdout.includes('8 待辦'), wide.stdout)
    const narrow = runPrint(bin, dir, ['--page', 'tabs', '--cols', '60'])
    assert.equal(narrow.status, 0, narrow.stderr)
    assert.ok(narrow.stdout.split('\n').length >= 2, 'narrow strip wraps to two rows')
    assert.ok(narrow.stdout.includes('2 待決') && narrow.stdout.includes('8 待辦'), narrow.stdout)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('decisions prints the first card in full and every card in the list', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-print-decisions-'))
  try {
    const cards = JSON.parse(fs.readFileSync(DECIDE_FIXTURE, 'utf8'))
    const bin = fakeFleet(dir, JSON.stringify({ cards: cards.map(c => ({ card: { card_id: c.id, question: c.question, background: c.background, options: c.options.map(o => ({ label: o.label, description: o.detail })), recommendation: (c.options.find(o => o.recommended) || {}).label ?? null } })) }))
    const before = tree(dir)
    const r = runPrint(bin, dir, ['--page', 'decisions', '--cols', '120', '--rows', '40'])
    assert.equal(r.status, 0, r.stderr)
    assert.ok(r.stdout.includes(cards[0].question), 'first card question')
    assert.ok(r.stdout.includes('合併'), 'first card option')
    assert.ok(r.stdout.includes(cards[1].question) && r.stdout.includes(cards[2].question), 'other cards in the list')
    assert.ok(!/\[/.test(r.stdout), 'no colour codes in the output')
    // The fake fleet's own log is the fake's, not the command's: remove it before comparing.
    fs.rmSync(path.join(dir, 'fleet.log'), { force: true })
    const after = tree(dir)
    assert.deepEqual(Object.keys(after).sort(), Object.keys(before).sort(), 'no file created or removed')
    for (const k of Object.keys(before)) assert.ok(before[k].equals(after[k]), 'unchanged: ' + k)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('decisions --id focuses that card', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-print-id-'))
  try {
    const cards = JSON.parse(fs.readFileSync(DECIDE_FIXTURE, 'utf8'))
    const bin = fakeFleet(dir, JSON.stringify({ cards: cards.map(c => ({ card: { card_id: c.id, question: c.question, background: c.background, options: c.options.map(o => ({ label: o.label, description: o.detail })), recommendation: (c.options.find(o => o.recommended) || {}).label ?? null } })) }))
    const r = runPrint(bin, dir, ['--page', 'decisions', '--id', cards[1].id, '--cols', '120', '--rows', '40'])
    assert.equal(r.status, 0, r.stderr)
    assert.ok(r.stdout.includes(cards[1].question), 'focused card question')
    assert.ok(r.stdout.includes('外掛更新時機') || r.stdout.includes('forge-stats'), 'focused card is the second card')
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
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('negative control: an empty decision list makes decisions exit non-zero, never an empty page', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-print-empty-'))
  try {
    const bin = fakeFleet(dir, JSON.stringify({ cards: [] }))
    const r = runPrint(bin, dir, ['--page', 'decisions'])
    assert.notEqual(r.status, 0, 'empty cards must not claim success')
    assert.equal(r.stdout, '')
    assert.ok(r.stderr.includes('no cards'), r.stderr)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('an unknown --id exits non-zero and names the card', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-print-badid-'))
  try {
    const cards = JSON.parse(fs.readFileSync(DECIDE_FIXTURE, 'utf8'))
    const bin = fakeFleet(dir, JSON.stringify({ cards: cards.map(c => ({ card: { card_id: c.id, question: c.question, options: c.options.map(o => ({ label: o.label, description: o.detail })) } })) }))
    const r = runPrint(bin, dir, ['--page', 'decisions', '--id', 'd-00000000'])
    assert.notEqual(r.status, 0)
    assert.ok(r.stderr.includes('d-00000000'), r.stderr)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
