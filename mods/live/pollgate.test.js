// mods/live/pollgate.test.js — the band poll gate (pollgate.ts): the tmux "is anybody looking" answer, its cache, and the nice prefix.
// Imports the REAL pollgate.ts (erasable syntax). Run: node --test mods/live/pollgate.test.js   (also run by run-tests.sh)
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

let G
test.before(async () => { G = await import(path.join(__dirname, 'pollgate.ts')) })

const out = (code, stdout) => async () => ({ exitCode: code, stdout })
const counted = fn => { const f = async () => { f.n++; return fn() }; f.n = 0; return f }

test('parseSeen: attached and shown polls; no client or a hidden window skips; tmux not in use, a failure or garbage polls (old behaviour)', () => {
  assert.equal(G.parseSeen({ exitCode: 0, stdout: '1 1\n' }), true)
  assert.equal(G.parseSeen({ exitCode: 0, stdout: '3 1\n' }), true)
  assert.equal(G.parseSeen({ exitCode: 0, stdout: '0 1\n' }), false)
  assert.equal(G.parseSeen({ exitCode: 0, stdout: '1 0\n' }), false)
  assert.equal(G.parseSeen(null), true)
  assert.equal(G.parseSeen({ exitCode: 1, stdout: '' }), true)
  assert.equal(G.parseSeen({ exitCode: 0, stdout: 'no server running' }), true)
})

test('niceArgv puts nice -n 10 in front without touching the rest', () => {
  assert.deepEqual(G.niceArgv(['fleet', 'tasks', '--tree', '--json']), ['nice', '-n', '10', 'fleet', 'tasks', '--tree', '--json'])
  assert.deepEqual(G.NICE_PREFIX, ['nice', '-n', '10'])
})

test('seenArgv targets the pane when TMUX_PANE is known, else the current one', () => {
  assert.deepEqual(G.seenArgv('%3'), ['tmux', 'display-message', '-p', '-t', '%3', '#{session_attached} #{window_active}'])
  assert.deepEqual(G.seenArgv(undefined), ['tmux', 'display-message', '-p', '#{session_attached} #{window_active}'])
})

test('gate: the probe runs once per TTL however many polls ask, and again after it', async () => {
  const gate = G.makeSeenGate()
  const probe = counted(out(0, '0 1\n'))
  assert.equal(await gate.check(probe, 1000), false)
  assert.equal(await gate.check(probe, 1000 + G.SEEN_TTL_MS - 1), false)
  assert.equal(probe.n, 1)
  assert.equal(await gate.check(probe, 1000 + G.SEEN_TTL_MS), false)
  assert.equal(probe.n, 2)
})

test('gate: concurrent asks share one probe; a throwing probe polls; attach is noticed after the TTL', async () => {
  const gate = G.makeSeenGate()
  const probe = counted(out(0, '0 1\n'))
  const [a, b] = await Promise.all([gate.check(probe, 0), gate.check(probe, 0)])
  assert.deepEqual([a, b, probe.n], [false, false, 1])
  assert.equal(await gate.check(out(0, '1 1\n'), G.SEEN_TTL_MS), true)
  const bad = makeThrowing()
  assert.equal(await G.makeSeenGate().check(bad, 0), true)
})
function makeThrowing() { return async () => { throw new Error('spawn tmux ENOENT') } }
