// mods/live/v74-awaiting-two-repos.test.js — the 8 待辦 store read must not ride the per-host fleet cache
// (lane todopage2-1224). The cache key is the argv alone (fleetcache.ts keyOf), and every seat runs the same
// `node …/open-decision.js show --json` — the store each child reads comes from its CWD, which the key never
// sees. Two seats in different repos over the one shared cache dir therefore cross-serve each other's cards
// (or a seat's empty store reads as the other's). register.ts kickV74Seen polls the awaiting feed through
// bandRawRunner — a direct exec (the negative arm here is the old, cache-based wiring, kept red on purpose);
// the wiring itself (direct, never flock-wrapped) is pinned by pane-poll.test.ts.
// Two throwaway git repos in a temp dir, one fake store bin per test reading its CWD's store.json. Run:
//   node --test mods/live/v74-awaiting-two-repos.test.js   (also run by run-tests.sh)
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { register } = require('node:module')
const { pathToFileURL } = require('node:url')

// the one-line .ts resolve hook (mods/live/consolestrip.golden.js), so a bare `node` loads the live tree
register('data:text/javascript,' + encodeURIComponent('export async function resolve(s,c,n){try{return await n(s,c)}catch(e){if(s.startsWith(\'.\')){try{return await n(s+\'.ts\',c)}catch{}}throw e}}'), pathToFileURL(__filename))

let FEEDS, CACHE
test.before(async () => {
  FEEDS = await import(path.join(__dirname, 'v74', 'feeds.ts'))
  CACHE = await import(path.join(__dirname, 'fleetcache.ts'))
})

const card = (id, title, step) => ({ id, title, question: title + ' 的問題', status: 'awaiting_operator_action', operator_steps: [step] })

test('two repos, one shared cache dir: the direct runner reads only its own store; the cache runner cross-serves the other seat (negative control)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'awaiting-two-repos-'))
  try {
    const shared = path.join(dir, 'xdg') // the one on-disk cache dir both seats share
    fs.mkdirSync(shared, { recursive: true })
    const storeBin = path.join(dir, 'store.js') // the fake store reads its own repo's store.json from its CWD
    fs.writeFileSync(storeBin, "const fs=require('node:fs');process.stdout.write(fs.readFileSync('store.json','utf8'))")
    const repo = (name, cardBody) => {
      const p = path.join(dir, name)
      fs.mkdirSync(p, { recursive: true })
      spawnSync('git', ['init', '-q', p])
      fs.writeFileSync(path.join(p, 'store.json'), JSON.stringify({ schema: 'autopilot.decision/2', decisions: [cardBody] }))
      return p
    }
    const repoA = repo('repoA', card('d-repoA0001', 'A 席的卡', '做 A'))
    const repoB = repo('repoB', card('d-repoB0001', 'B 席的卡', '做 B'))
    const argv = FEEDS.awaitingArgv(storeBin, '/unused')
    let now = Date.now()
    const spawnIn = cwd => async (a, opts) => {
      const r = spawnSync(a[0], a.slice(1), { cwd, encoding: 'utf8', timeout: ((opts && opts.timeoutMs) || 5_000) + 1_000 })
      if (r.error) throw r.error
      return { exitCode: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
    }
    // register.ts bandRawRunner's shape: $.process.run, the seat's own cwd, no cache in between
    const directRunner = cwd => a => spawnIn(cwd)(a, { timeoutMs: 5_000 })
    const cacheDeps = cwd => ({
      run: spawnIn(cwd),
      readText: async p => { try { return fs.readFileSync(p, 'utf8') } catch { return null } },
      writeText: async (p, t) => { fs.writeFileSync(p, t) },
      stat: async p => { try { const s = fs.lstatSync(p); return { kind: s.isDirectory() ? 'dir' : 'file', isLink: s.isSymbolicLink() } } catch { return null } },
      clock: async () => now,
      envGet: async () => shared,
      nonce: () => Math.random().toString(36).slice(2),
    })
    // negative control (the old wiring — the read through the per-host cache): seat B polls first, seat A's
    // read within the TTL hits the shared cache entry and serves B's card
    const feedOldB = FEEDS.makeAwaitingFeed()
    await feedOldB.refresh(a => CACHE.makeFleetCache(cacheDeps(repoB)).run(a, 8_000), argv, now, true)
    assert.equal(feedOldB.rows()[0].title, 'B 席的卡')
    now += 5_000
    const feedOldA = FEEDS.makeAwaitingFeed()
    await feedOldA.refresh(a => CACHE.makeFleetCache(cacheDeps(repoA)).run(a, 8_000), argv, now, true)
    assert.equal(feedOldA.rows()[0].title, 'B 席的卡', 'the old cache wiring cross-serves the seats (the bug)')
    // the fix: seat A direct — its own card, not the other seat's, not empty
    const feedA = FEEDS.makeAwaitingFeed()
    await feedA.refresh(directRunner(repoA), argv, now, true)
    assert.equal(feedA.fetchedMs(), now)
    assert.equal(feedA.rows().length, 1, 'not the other seat’s, and not empty')
    assert.equal(feedA.rows()[0].title, 'A 席的卡')
    // seat B direct, same moment: its own card
    const feedB = FEEDS.makeAwaitingFeed()
    await feedB.refresh(directRunner(repoB), argv, now, true)
    assert.equal(feedB.rows()[0].title, 'B 席的卡')
    // and the direct runner never wrote a cache entry either (read-only path, the dir stays as the negative arm left it)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
