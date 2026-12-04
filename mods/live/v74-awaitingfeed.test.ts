// v74-awaitingfeed.test.ts (PM 01M8N4VP, 2026-11-30): 等你動手 follows the store's status at every poll.
// The old module cache was written only by the band-box snapshot builder, so a card the store had closed
// (d-a3a6ec11) lingered on the pane; the feed re-reads `open-decision.js show --json` on the poll tick.
import { test, expect } from 'claude-code/testing'
import { makeAwaitingFeed, parseAwaitingJson, type CliRunner } from './v74/feeds'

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
})
