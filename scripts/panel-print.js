'use strict'
// scripts/panel-print.js — read-only plain-text print of one live panel page, using the panel's own
// data readers and row builders (mods/live/*), never a second layout.
//
//   node scripts/panel-print.js --page tabs|decisions|todo [--id <card id>] [--cols <width, default 120>] [--rows <height, default 40>]
//
//   tabs       the bottom tab row of the framed pages (frame.ts stripRows on the 待決 page), as the
//              expanded panel shows it
//   decisions  the 2 待決 page (pages/decide.ts render, through frameRows); with --id that card is
//              focused, without it the list is printed with the first card focused
//   todo       the 8 待辦 page (pages/todo.ts render, through frameRows)
//
// Read-only by construction: the only I/O is `fleet decision list --json` (via v74/feeds.ts)
// and the locale env vars. Nothing is written: no cache file, no state, no setting; the fleet
// command is never sent a key or a message and no card is answered. (The tabs row reads only the
// PAGES registry; the todo page's source is not wired in the panel, so it fails with the missing
// item instead of printing the page's broken row.)
//
// Output is plain text: rowText joins the Seg rows the panel builders return by their `text` and
// strips any ANSI escape sequences the source data carried (the panel's own colour rides on Seg
// fields, not escape codes), so the print is plain text with no second layout. A page whose data
// cannot be read prints which item is missing to stderr and exits non-zero. A successful read
// with no cards is a normal state, not a failure: the panel's own empty page is printed and the
// exit is 0; only a --id that matches no card exits non-zero.
//
// Loading the .ts modules: the one-line `.ts` resolve hook from mods/live/consolestrip.golden.js
// (the hook the panel tests register), so a bare `node` runs it with nothing installed.

const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { register } = require('node:module')
const { pathToFileURL } = require('node:url')

const REPO = path.resolve(__dirname, '..')
const LIVE = path.join(REPO, 'mods', 'live')
const DECIDE_TIMEOUT_MS = 5_000

const USAGE = 'usage: node scripts/panel-print.js --page tabs|decisions|todo [--id <card id>] [--cols <width, default 120>] [--rows <height, default 40>]'

function parseArgs(argv) {
  const out = { page: null, id: null, cols: 120, rows: 40 }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const take = () => {
      if (i + 1 >= argv.length) throw new Error(a + ' needs a value')
      return argv[++i]
    }
    if (a === '--page') out.page = take()
    else if (a === '--id') out.id = take()
    else if (a === '--cols') {
      const n = Number(take())
      if (!Number.isInteger(n) || n < 20) throw new Error('--cols needs an integer >= 20')
      out.cols = n
    } else if (a === '--rows') {
      const n = Number(take())
      if (!Number.isInteger(n) || n < 4) throw new Error('--rows needs an integer >= 4')
      out.rows = n
    } else if (a === '-h' || a === '--help') throw new Error(USAGE)
    else throw new Error('unknown argument: ' + a)
  }
  if (!['tabs', 'decisions', 'todo'].includes(out.page)) throw new Error('--page must be tabs, decisions or todo')
  return out
}

// The runner the feeds expect: { exitCode, stdout, stderr }. `fleet` reads only; the commands are
// the read-only list/show forms the panel itself uses.
function runFleet(argv, timeoutMs) {
  // Test seam only (AUTOPILOT_PANEL_PRINT_FLEET_BIN, registered in scripts/lib/config-keys.json):
  // production runs the real `fleet` on PATH; tests point it at a fake that serves fixture JSON.
  const bin = process.env.AUTOPILOT_PANEL_PRINT_FLEET_BIN
  const cmd = argv[0] === 'fleet' && bin !== undefined && bin !== '' ? [bin, ...argv.slice(1)] : argv
  const r = spawnSync(cmd[0], cmd.slice(1), { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 2_000_000 })
  if (r.error) return { exitCode: 1, stdout: '', stderr: r.error.message }
  return { exitCode: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}

async function loadLive() {
  register('data:text/javascript,' + encodeURIComponent('export async function resolve(s,c,n){try{return await n(s,c)}catch(e){if(s.startsWith(\'.\')){try{return await n(s+\'.ts\',c)}catch{}}throw e}}'), pathToFileURL(__filename))
  const i18n = await import(pathToFileURL(path.join(LIVE, 'i18n.ts')).href)
  const frame = await import(pathToFileURL(path.join(LIVE, 'pages', 'frame.ts')).href)
  const index = await import(pathToFileURL(path.join(LIVE, 'pages', 'index.ts')).href)
  const feeds = await import(pathToFileURL(path.join(LIVE, 'v74', 'feeds.ts')).href)
  return { i18n, frame, index, feeds }
}

// The panel's locale choice (mods/core/locale.ts resolveLocale), with only the env inputs a
// standalone run has: AUTOPILOT_LOCALE, then LC_ALL / LANG. No config file is read.
function localeOf() {
  const env = process.env.AUTOPILOT_LOCALE
  if (env === 'en' || env === 'zh-TW') return env
  const posix = process.env.LC_ALL || process.env.LANG || ''
  return /^zh[-_]TW/i.test(posix) ? 'zh-TW' : 'en'
}

function rowText(row) {
  // The Seg texts are plain data; strip any ANSI escape sequences the card data carried
  // (colour, cursor moves) before printing, so the output is plain text. Brackets are data
  // and stay: a title like `[WIP] …` prints verbatim.
  return row.map(s => s.text).join('').replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\)|[@-Z\\-_])/g, '')
}

// The decision list, exactly as the panel reads it: `fleet decision list --json` through
// parseDecideList (the decideFeed). register.ts merges the durable store (open-decision.js) in
// for the band box only, and that store has no read-only list form the panel's own parsers
// accept here; a list-only print is what the panel draws before the first store refresh lands.
// A list failure is missing data.
async function readDecideCards(mods, nowMs) {
  const feed = mods.feeds.makeDecideFeed()
  await feed.refresh(argv => Promise.resolve(runFleet(argv, DECIDE_TIMEOUT_MS)), nowMs, true)
  const list = feed.cards()
  if (list === null) return { cards: null, missing: 'decision list (fleet decision list --json: ' + (feed.error() ?? 'unreadable') + ')' }
  return { cards: list, missing: null }
}

function pageCtx(mods, args, nowMs, extra) {
  const t = mods.i18n.makeT(localeOf())
  return { live: null, console: null, size: { cols: args.cols, rows: args.rows }, t, nowMs, ...extra }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const mods = await loadLive()
  const nowMs = Date.now()

  if (args.page === 'tabs') {
    // stripRows reads only the PAGES registry and the locale — no feed. The tab row is the same
    // whether or not a console snapshot is readable, so tabs never fails on missing feed data.
    const page = mods.index.PAGES.find(p => p.id === 'decide')
    const ctx = pageCtx(mods, args, nowMs, {})
    for (const row of mods.frame.stripRows(page, ctx)) process.stdout.write(rowText(row) + '\n')
    return
  }

  if (args.page === 'decisions') {
    const { cards, missing } = await readDecideCards(mods, nowMs)
    if (missing !== null) { process.stderr.write('panel-print: missing ' + missing + '\n'); process.exitCode = 1; return }
    const page = mods.index.PAGES.find(p => p.id === 'decide')
    // A successful read with no cards is normal: print the panel's own empty page (frameRows
    // with decide: []) and exit 0. Only a --id matching no card is an error.
    const cursor = args.id === null ? 0 : cards.findIndex(c => c.id === args.id)
    if (cursor < 0) { process.stderr.write('panel-print: missing decision card ' + args.id + ' (not in fleet decision list --json)\n'); process.exitCode = 1; return }
    const ctx = pageCtx(mods, args, nowMs, {
      v74: { pm: null, pmFetchedMs: null, decide: cards, awaiting: null, decideFetchedMs: nowMs, todo: null, nav: { cursor, picks: {}, notes: {}, noteMode: false }, ages: { decide: nowMs }, errors: {} },
    })
    for (const row of mods.frame.frameRows(page, ctx)) process.stdout.write(rowText(row) + '\n')
    return
  }

  // todo: the panel's todo source is not wired (register.ts V74_TODO = null; there is no
  // `fleet todo` command), so the page has no data to print. Fail with the missing item instead
  // of printing the page's broken row as if it were data.
  process.stderr.write('panel-print: missing todo cards (fleet todo --json is not wired: the panel draws no source)\n')
  process.exitCode = 1
}

main().catch(e => {
  process.stderr.write('panel-print: ' + (e && e.message ? e.message : String(e)) + '\n')
  process.exitCode = 1
})
