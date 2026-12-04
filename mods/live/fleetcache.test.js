// mods/live/fleetcache.test.js — the per-host fleet result cache (fleetcache.ts): the four-way single-flight split, the nice prefix on every real fleet path, the
// tmp+mv atomic write, corruption self-heal, the dir resolution and the TTL. Imports the REAL fleetcache.ts. Run: node --test mods/live/fleetcache.test.js
//   (also run by run-tests.sh)
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

let M
test.before(async () => {
  M = await import(path.join(__dirname, 'fleetcache.ts'))
})

const FLEET = ['fleet', 'tasks', '--tree', '--json']
const DIR = '/xdg/autopilot-band-fleet'

// A mock world: `runs` records every exec (argv + timeout); `files` is the fs; `script` optionally overrides the fleet child per test.
const world = script => {
  const st = { runs: [], files: new Map(), now: 1_800_000_000_000, n: 0 }
  const deps = {
    run: async (argv, timeoutMs) => {
      st.runs.push({ argv: [...argv], timeoutMs })
      const head = argv[0]
      if (head === 'mkdir' || head === 'rm' || head === 'mv') {
        if (head === 'mv' && st.files.has(argv[2])) { st.files.set(argv[3], st.files.get(argv[2])); st.files.delete(argv[2]) }
        return { exitCode: 0, stdout: '' }
      }
      if (head === 'flock') {
        if (script && script.flock) return script.flock(argv)
        // flock runs the child with inherited stdio: the -n run's result IS the fleet result
        return argv[1] === '-n' ? (script && script.fleet ? script.fleet() : { exitCode: 0, stdout: '{"tree":1}' }) : { exitCode: 0, stdout: '' }
      }
      if (head === 'nice') {
        if (script && script.niceThrows) throw new Error('ENOENT nice')
        return script && script.fleet ? script.fleet() : { exitCode: 0, stdout: '{"tree":1}' }
      }
      if (head === 'fleet') return script && script.fleet ? script.fleet() : { exitCode: 0, stdout: '{"tree":1}' }
      return { exitCode: 0, stdout: '' }
    },
    readText: async p => (st.files.has(p) ? st.files.get(p) : null),
    writeText: async (p, t) => { st.files.set(p, t) },
    stat: async p => (p === DIR ? { kind: 'dir', isLink: false } : null),
    clock: async () => st.now,
    envGet: async n => (n === 'XDG_RUNTIME_DIR' ? '/xdg' : undefined),
    nonce: () => 'n' + (++st.n),
  }
  return { deps, st }
}

const seed = (st, key, atMs, stdout) => st.files.set(DIR + '/cache-' + key + '.json', JSON.stringify({ schema: M.FLEETCACHE_SCHEMA, key, at_ms: atMs, ttl_ms: M.FLEETCACHE_TTL_MS, stdout }))
const flockArgv = st => st.runs.filter(r => r.argv[0] === 'flock' && r.argv[1] === '-n')
const niceRuns = st => st.runs.filter(r => r.argv[0] === 'nice')
const cacheKey = argv => {
  const flat = argv.join(' ')
  let h = 2166136261
  for (let i = 0; i < flat.length; i++) { h ^= flat.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0 }
  return flat.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 48) + '-' + h.toString(36)
}

test('a fresh cache hit spawns nothing: the cached stdout comes back with exitCode 0', async () => {
  const { deps, st } = world()
  seed(st, cacheKey(FLEET), st.now - 1000, '{"tree":old}')
  const c = M.makeFleetCache(deps)
  const r = await c.run(FLEET, 5000)
  assert.deepEqual(r, { exitCode: 0, stdout: '{"tree":old}' })
  assert.equal(st.runs.filter(x => x.argv[0] !== 'mkdir').length, 0) // no fleet-reaching spawn; mkdir is the one-time cache-dir boot
})

test('a miss single-flights: flock -n -o -E 204 <lock> nice -n 10 <argv...>, the result is kept and the entry written by tmp+mv', async () => {
  const { deps, st } = world()
  const c = M.makeFleetCache(deps)
  const r = await c.run(FLEET, 5000)
  assert.deepEqual(r, { exitCode: 0, stdout: '{"tree":1}' })
  const f = flockArgv(st)
  assert.equal(f.length, 1)
  assert.deepEqual(f[0].argv.slice(0, 6), ['flock', '-n', '-o', '-E', '204', DIR + '/lock-' + cacheKey(FLEET)])
  assert.deepEqual(f[0].argv.slice(6), ['nice', '-n', '10', ...FLEET])
  assert.equal(f[0].timeoutMs, 5000 + 10000)
  const dest = DIR + '/cache-' + cacheKey(FLEET) + '.json'
  const rec = JSON.parse(st.files.get(dest))
  assert.equal(rec.schema, 'autopilot.fleetcache/1')
  assert.equal(rec.key, cacheKey(FLEET))
  assert.equal(rec.stdout, '{"tree":1}')
  assert.equal(rec.ttl_ms, 30000)
})

test('an entry older than the TTL is a miss: the command runs again', async () => {
  const { deps, st } = world()
  seed(st, cacheKey(FLEET), st.now - M.FLEETCACHE_TTL_MS - 1, '{"tree":old}')
  const c = M.makeFleetCache(deps)
  const r = await c.run(FLEET, 5000)
  assert.equal(r.stdout, '{"tree":1}')
  assert.equal(flockArgv(st).length, 1)
})

test('the loser (exit 204) waits bounded, never starts a second fleet, and reports a skipped tick when no cache appears', async () => {
  const { deps, st } = world({ flock: argv => (argv[1] === '-n' ? { exitCode: 204, stdout: '' } : { exitCode: 0, stdout: '' }) })
  const c = M.makeFleetCache(deps)
  const r = await c.run(FLEET, 5000)
  assert.equal(r.exitCode, 1)
  assert.match(r.stderr, /skipped/)
  assert.equal(st.runs.filter(x => x.argv[0] === 'flock').length, 2)
  assert.deepEqual(st.runs.filter(x => x.argv[0] === 'flock')[0].argv.slice(0, 2), ['flock', '-n'])
  assert.deepEqual(st.runs.filter(x => x.argv[0] === 'flock')[1].argv.slice(0, 4), ['flock', '-w', '8', DIR + '/lock-' + cacheKey(FLEET)])
  assert.equal(niceRuns(st).length, 0)
})

test('the loser reads the winner\'s cache at any age after the wait', async () => {
  const { deps, st } = world({ flock: argv => (argv[1] === '-n' ? { exitCode: 204, stdout: '' } : { exitCode: 0, stdout: '' }) })
  seed(st, cacheKey(FLEET), st.now - M.FLEETCACHE_TTL_MS - 5000, '{"tree":winner}')
  const c = M.makeFleetCache(deps)
  const r = await c.run(FLEET, 5000)
  assert.deepEqual(r, { exitCode: 0, stdout: '{"tree":winner}' })
  assert.equal(niceRuns(st).length, 0)
})

test('flock missing (spawn throws) degrades to ONE direct run, still nice', async () => {
  const { deps, st } = world({ flock: () => { throw new Error('ENOENT flock') } })
  const c = M.makeFleetCache(deps)
  const r = await c.run(FLEET, 5000)
  assert.equal(r.stdout, '{"tree":1}')
  assert.equal(niceRuns(st).length, 1)
  assert.deepEqual(niceRuns(st)[0].argv, ['nice', '-n', '10', ...FLEET])
  assert.equal(niceRuns(st)[0].timeoutMs, 5000)
})

test('direct fallback: when the nice run AND the bare run both reject, a well-formed nonzero result comes back (never a throw)', async () => {
  const { deps } = world({ flock: () => { throw new Error('ENOENT flock') }, niceThrows: true, fleet: () => { throw new Error('ENOENT fleet') } })
  const c = M.makeFleetCache(deps)
  const r = await c.run(FLEET, 5000) // must not reject: the feed contract is never-throw (R4)
  assert.deepEqual(r, { exitCode: 1, stdout: '', stderr: 'fleetcache: spawn failed' })
})

test('flock sysexits 64..78 degrades the same way', async () => {
  const { deps, st } = world({ flock: () => ({ exitCode: 67, stdout: '', stderr: 'flock busy' }) })
  const c = M.makeFleetCache(deps)
  const r = await c.run(FLEET, 5000)
  assert.equal(r.stdout, '{"tree":1}')
  assert.deepEqual(niceRuns(st)[0].argv, ['nice', '-n', '10', ...FLEET])
})

test('a failing fleet child (other non-zero exit) is reported as-is: no cache write, no stale read, no retry', async () => {
  const { deps, st } = world({ fleet: () => ({ exitCode: 3, stdout: '', stderr: 'boom' }) })
  const c = M.makeFleetCache(deps)
  const r = await c.run(FLEET, 5000)
  assert.deepEqual(r, { exitCode: 3, stdout: '', stderr: 'boom' })
  assert.equal(st.runs.filter(x => x.argv[0] !== 'mkdir').length, 1)
  assert.equal([...st.files.keys()].filter(k => k.endsWith('.json')).length, 0)
})

test('nice missing too: the last fallback is the bare argv (flock unusable, then nice unusable)', async () => {
  const { deps, st } = world({ niceThrows: true, flock: () => { throw new Error('ENOENT flock') } })
  const c = M.makeFleetCache(deps)
  const r = await c.run(FLEET, 5000)
  assert.equal(r.stdout, '{"tree":1}')
  assert.deepEqual(st.runs[st.runs.length - 1].argv, FLEET)
})

test('an unusable cache dir (link, not a dir, mkdir fails) never touches the cache: one direct nice run, remembered', async () => {
  for (const stat of [async p => (p === DIR ? { kind: 'dir', isLink: true } : null), async () => { throw new Error('gone') }]) {
    const { deps, st } = world()
    deps.stat = stat
    const c = M.makeFleetCache(deps)
    await c.run(FLEET, 5000)
    await c.run(FLEET, 5000)
    assert.equal(flockArgv(st).length, 0)
    assert.equal(niceRuns(st).length, 2)
    assert.equal(st.runs.filter(r => r.argv[0] === 'mkdir').length, 1)
  }
})

test('without XDG_RUNTIME_DIR the cache is off: direct nice runs, no mkdir, remembered (B122)', async () => {
  const { deps, st } = world()
  deps.envGet = async () => undefined
  const c = M.makeFleetCache(deps)
  const first = await c.run(FLEET, 5000)
  const r = await c.run(FLEET, 5000)
  assert.equal(first.stdout, '{"tree":1}')
  assert.equal(r.stdout, '{"tree":1}')
  assert.equal(st.runs.filter(x => x.argv[0] === 'mkdir').length, 0)
  assert.equal(niceRuns(st).length, 2) // two runs, both direct — the off state is remembered
  assert.deepEqual(niceRuns(st)[0].argv, ['nice', '-n', '10', ...FLEET])
})

test('a corrupt cache entry is a miss and the refresh overwrites it: self-heal (no retire write — it would follow a planted symlink)', async () => {
  const { deps, st } = world()
  st.files.set(DIR + '/cache-' + cacheKey(FLEET) + '.json', 'not json at all')
  const c = M.makeFleetCache(deps)
  const r = await c.run(FLEET, 5000)
  assert.equal(r.stdout, '{"tree":1}')
  const dest = DIR + '/cache-' + cacheKey(FLEET) + '.json'
  assert.equal(JSON.parse(st.files.get(dest)).stdout, '{"tree":1}')
})

test('an entry whose key does not match (another argv wrote there) is a miss, not a cross-hit', async () => {
  const { deps, st } = world()
  seed(st, 'some-other-key', st.now - 1000, '{"tree":other}')
  const c = M.makeFleetCache(deps)
  const r = await c.run(FLEET, 5000)
  assert.equal(r.stdout, '{"tree":1}')
})

test('an oversize result is returned but not cached', async () => {
  const { deps, st } = world({ fleet: () => ({ exitCode: 0, stdout: 'x'.repeat(M.FLEETCACHE_MAX_BYTES + 1) }) })
  const c = M.makeFleetCache(deps)
  const r = await c.run(FLEET, 5000)
  assert.equal(r.exitCode, 0)
  assert.equal(st.runs.filter(r => r.argv[0] === 'mv').length, 0)
})

test('a failed cache write cleans its tmp and still returns the result', async () => {
  const { deps, st } = world()
  deps.writeText = async () => { throw new Error('disk full') }
  const c = M.makeFleetCache(deps)
  const r = await c.run(FLEET, 5000)
  assert.equal(r.stdout, '{"tree":1}')
  assert.equal(st.runs.filter(r => r.argv[0] === 'rm' && r.argv[1] === '-f').length, 1)
})

test('two different argvs get different locks and cache files; tmp names are unique per write', async () => {
  const { deps, st } = world()
  const c = M.makeFleetCache(deps)
  await c.run(FLEET, 5000)
  await c.run(['fleet', 'pm', 'status', '--json'], 5000)
  const locks = new Set(st.runs.filter(r => r.argv[0] === 'flock' && r.argv[1] === '-n').map(r => r.argv[5]))
  const dests = new Set([...st.files.keys()].filter(k => k.endsWith('.json')))
  assert.equal(dests.size, 2)
  const mvTargets = st.runs.filter(r => r.argv[0] === 'mv').map(r => r.argv[2])
  assert.equal(new Set(mvTargets).size, 2)
  assert.ok(mvTargets.every(t => t.endsWith('.tmp')))
  assert.equal(locks.size, 2)
})

test('writeThrough stores a fresh result without running anything; the next run hits it (B121)', async () => {
  const { deps, st } = world()
  const c = M.makeFleetCache(deps)
  await c.writeThrough(FLEET, { exitCode: 0, stdout: '{"tree":fresh}' })
  assert.equal(st.runs.filter(r => r.argv[0] === 'flock' || r.argv[0] === 'nice').length, 0) // nothing ran
  const dest = DIR + '/cache-' + cacheKey(FLEET) + '.json'
  assert.equal(JSON.parse(st.files.get(dest)).stdout, '{"tree":fresh}')
  const r = await c.run(FLEET, 5000) // within the TTL: the written-back entry is served, no fleet start
  assert.deepEqual(r, { exitCode: 0, stdout: '{"tree":fresh}' })
  assert.equal(flockArgv(st).length, 0)
})

test('writeThrough skips a nonzero result and never throws on a failed write (B121)', async () => {
  const { deps, st } = world()
  const c = M.makeFleetCache(deps)
  await c.writeThrough(FLEET, { exitCode: 3, stdout: '' })
  assert.equal([...st.files.keys()].filter(k => k.endsWith('.json')).length, 0) // nonzero: not stored
  deps.writeText = async () => { throw new Error('disk full') }
  await c.writeThrough(FLEET, { exitCode: 0, stdout: '{"tree":1}' }) // must not throw; the tmp is cleaned
  assert.equal([...st.files.keys()].filter(k => k.endsWith('.json')).length, 0)
  assert.equal(st.runs.filter(r => r.argv[0] === 'rm' && r.argv[1] === '-f').length, 1)
})
