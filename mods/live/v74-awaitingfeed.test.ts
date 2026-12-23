// v74-awaitingfeed.test.ts (PM 01M8N4VP, 2026-11-30): 等你動手 follows the store's status at every poll.
// The old module cache was written only by the band-box snapshot builder, so a card the store had closed
// (d-a3a6ec11) lingered on the pane; the feed re-reads `open-decision.js show --json` on the poll tick.
import { test, expect } from 'claude-code/testing'
import { makeAwaitingFeed, parseAwaitingJson, parseDamagedNames, type CliRunner } from './v74/feeds'

const AW = { id: 'd-a3a6ec11', title: 'ThinkSmart 換版說 yes', question: '換版說 yes', operator_steps: ['到 cuda 主機 thinksmart--claude 的 tmux pane 輸入框打 yes 送出'] }
const SHOW_JSON = JSON.stringify({ schema: 'autopilot.decision/2', decisions: [{ ...AW, status: 'awaiting_operator_action' }, { id: 'd-open0001', title: '還開著', question: '還開著的卡', status: 'open', operator_steps: [] }] })

// (a) parseAwaitingJson keeps only awaiting_operator_action cards, mapped to DurableAwaiting
expect(parseAwaitingJson(SHOW_JSON)).toEqual([AW])
expect(parseAwaitingJson(JSON.stringify({ schema: 'autopilot.decision/2', decisions: [] }))).toEqual([])

// (b) bad JSON, non-object, missing decisions, malformed entry -> null
expect(parseAwaitingJson('{bad')).toBe(null)
expect(parseAwaitingJson('[]')).toBe(null)
expect(parseAwaitingJson('{}')).toBe(null)
expect(parseAwaitingJson(JSON.stringify({ decisions: 'no' }))).toBe(null)
expect(parseAwaitingJson(JSON.stringify({ decisions: [{ question: 'no id', status: 'awaiting_operator_action' }] }))).toBe(null)
expect(parseAwaitingJson(JSON.stringify({ decisions: [{ id: 'd-x', status: 'awaiting_operator_action' }] }))).toBe(null)

test('awaiting feed: parse, ttl, keep last rows, errors', async () => {
  const argv = ['node', 'scripts/open-decision.js', 'show', '--json']

  // (c) refresh succeeds -> rows has data, fetchedMs === nowMs
  {
    const feed = makeAwaitingFeed(30_000)
    const run: CliRunner = async () => ({ exitCode: 0, stdout: SHOW_JSON, stderr: '' })
    const ok = await feed.refresh(run, argv, 1000)
    expect(ok).toBe(true)
    expect(feed.rows()).toEqual([AW])
    expect(feed.fetchedMs()).toBe(1000)
    expect(feed.error()).toBe(null)
  }

  // (d) second refresh within TTL -> returns false and does not re-run
  {
    const feed = makeAwaitingFeed(30_000)
    let calls = 0
    const run: CliRunner = async () => {
      calls++
      return { exitCode: 0, stdout: SHOW_JSON, stderr: '' }
    }
    expect(await feed.refresh(run, argv, 1000)).toBe(true)
    expect(await feed.refresh(run, argv, 5000)).toBe(false)
    expect(calls).toBe(1)
  }

  // (e) succeed then fail -> rows retained, error non-null
  {
    const feed = makeAwaitingFeed(30_000)
    let fail = false
    const run: CliRunner = async () => {
      if (fail) return { exitCode: 1, stdout: '', stderr: 'boom\ndetail' }
      return { exitCode: 0, stdout: SHOW_JSON, stderr: '' }
    }
    expect(await feed.refresh(run, argv, 1000)).toBe(true)
    fail = true
    expect(await feed.refresh(run, argv, 40_000)).toBe(true)
    expect(feed.rows()).toEqual([AW])
    expect(feed.fetchedMs()).toBe(1000)
    expect(feed.error()).toBe('boom（rc=1）')
  }

  // (f) exitCode !== 0 on initial fetch -> error non-null, rows === null
  {
    const feed = makeAwaitingFeed(30_000)
    const run: CliRunner = async () => ({ exitCode: 2, stdout: '', stderr: 'not found' })
    expect(await feed.refresh(run, argv, 1000)).toBe(true)
    expect(feed.rows()).toBe(null)
    expect(feed.fetchedMs()).toBe(null)
    expect(feed.error()).toBe('not found（rc=2）')
  }

  // (g) rc 19 with valid JSON = success on the good cards, first stderr line kept in error (a damaged file
  // must not pin the pane to stale rows); rc 19 with invalid JSON still fails closed like any other rc.
  {
    const feed = makeAwaitingFeed(30_000)
    const run: CliRunner = async () => ({ exitCode: 19, stdout: SHOW_JSON, stderr: 'open-decision: 卡檔損壞：/tmp/x.json — truncated\nsecond line' })
    expect(await feed.refresh(run, argv, 1000)).toBe(true)
    expect(feed.rows()).toEqual([AW])
    expect(feed.fetchedMs()).toBe(1000)
    expect(feed.error()).toBe('open-decision: 卡檔損壞：/tmp/x.json — truncated')
    const bad = makeAwaitingFeed(30_000)
    expect(await bad.refresh(async () => ({ exitCode: 19, stdout: '{bad', stderr: 'damaged' }), argv, 1000)).toBe(true)
    expect(bad.rows()).toBe(null)
    expect(bad.error()).toBe('invalid awaiting json')
  }
})

test('awaiting feed: rc 19 names the damaged files in their own field; rc 0 clears it; rc 1 (no cards) is not damage', async () => {
  const argv = ['node', 'scripts/open-decision.js', 'show', '--json']
  // parseDamagedNames: the file names verbatim, [] on a body without damage
  expect(parseDamagedNames(JSON.stringify({ damaged: [{ file: '/a.json', error: 'x' }, { file: '/b.json' }, 'junk', {}] }))).toEqual(['/a.json', '/b.json'])
  expect(parseDamagedNames(SHOW_JSON)).toEqual([])
  expect(parseDamagedNames('not json')).toEqual([])
  // rc 19: the store's damaged[] lands in the feed's own field (the store emits the file's own name only)
  {
    const feed = makeAwaitingFeed(30_000)
    const body = JSON.stringify({ schema: 'autopilot.decision/2', decisions: [], damaged: [{ file: 'x.json', error: '不是完整的 JSON' }] })
    const run: CliRunner = async () => ({ exitCode: 19, stdout: body, stderr: 'open-decision: 卡檔損壞：x.json — 不是完整的 JSON' })
    expect(await feed.refresh(run, argv, 1000)).toBe(true)
    expect(feed.rows()).toEqual([])
    expect(feed.damaged()).toEqual(['x.json'])
    expect(feed.error()).toBe('open-decision: 卡檔損壞：x.json — 不是完整的 JSON')
  }
  // rc 0: nothing damaged
  {
    const feed = makeAwaitingFeed(30_000)
    expect(await feed.refresh(async () => ({ exitCode: 0, stdout: SHOW_JSON, stderr: '' }), argv, 1000)).toBe(true)
    expect(feed.damaged()).toEqual([])
  }
  // rc 1 (no cards): the store said nothing is damaged — the field carries no list
  {
    const feed = makeAwaitingFeed(30_000)
    expect(await feed.refresh(async () => ({ exitCode: 1, stdout: '', stderr: 'no open decision' }), argv, 1000)).toBe(true)
    expect(feed.damaged()).toBe(null)
    expect(feed.error()).toBe('no open decision（rc=1）')
  }
  // rc 1 after a damage report clears it (the file was moved away or fixed); other failures (timeout) keep it
  {
    const feed = makeAwaitingFeed(30_000)
    const damaged19: CliRunner = async () => ({ exitCode: 19, stdout: JSON.stringify({ schema: 'autopilot.decision/2', decisions: [], damaged: [{ file: 'x.json', error: '不是完整的 JSON' }] }), stderr: 'open-decision: 卡檔損壞：x.json — 不是完整的 JSON' })
    expect(await feed.refresh(damaged19, argv, 1000)).toBe(true)
    expect(feed.damaged()).toEqual(['x.json'])
    // a timed-out read keeps the last damage report: the store may still be broken
    expect(await feed.refresh(async () => { throw new Error('timed out after 5000 ms') }, argv, 40_000)).toBe(true)
    expect(feed.damaged()).toEqual(['x.json'])
    expect(feed.error()).toBe('timed out after 5000 ms')
    // rc 1 = the store read every file: the notice clears
    expect(await feed.refresh(async () => ({ exitCode: 1, stdout: '', stderr: 'no open decision' }), argv, 80_000)).toBe(true)
    expect(feed.damaged()).toBe(null)
    expect(feed.error()).toBe('no open decision（rc=1）')
  }
})
