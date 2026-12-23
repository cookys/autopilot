// quota-pick.test.js — worstPool / rankPools (g2 folds A1 / A7, plan r2 §4.1): the red / yellow / green order, the no-pace fallback, null never read as 0.
// Run: node --test mods/live/pages/quota-pick.test.js   (also run by run-tests.sh)
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { worstPool, rankPools, classify, poolKey, poolLabel, isUnknownPool, normalizedPools, blockRows, matchBlocked, poolDisplayNameIn } = require('./quota-pick.ts')
const { makeT } = require('../i18n.ts')

const NOW = 1794200000000
const H = 3600000
const base = { seven_day_pct: null, five_hour_pct: null, resets_at_ms: null, burn_pct_per_h: null, burn_window_h: 6, projected_pct_at_reset: null, projected_exhaustion_at_ms: null,
  verdict: null, limit_hit: null, stale: null, stale_age_min: null, stale_note: null, observed_at_ms: NOW - 40000, stranded_seats: null, stranded_seat_list: null, switched: null,
  seats: 1, projection_source: 'fleet', switch_suggestion: null }
const pool = (name, o = {}) => ({ ...base, pool: name, ...o })
const order = (pools) => rankPools(pools, NOW).map(v => v.pool).join(',')

test('worstPool: no pools -> null (null and empty are no source, never a pool)', () => {
  assert.equal(worstPool(null, NOW), null)
  assert.equal(worstPool([], NOW), null)
})

test('A7 table: each of the five rows gives its role and text', () => {
  const t = makeT('zh-TW')
  const v = (o, pace = true) => classify(pool('x', o), NOW, pace, t)
  assert.deepEqual([v({ limit_hit: true }).role, v({ limit_hit: true }).text], ['warning', '判定未知：缺換池資料（capacity）']) // PM 01M7NJAS: no switch data is unknown, not red
  assert.deepEqual([v({ limit_hit: true, stranded_seats: 3 }).role, v({ limit_hit: true, stranded_seats: 3 }).text], ['broken', '已用完，3 席停擺'])
  assert.deepEqual([v({ limit_hit: true, stranded_seats: 0, switched: 'lab' }).role, v({ limit_hit: true, stranded_seats: 0, switched: 'lab' }).text], ['success', '已用完，席位已切到 lab'])
  const ex = { projected_pct_at_reset: 120, projected_exhaustion_at_ms: NOW + 17 * H }
  assert.deepEqual([v({ ...ex, stranded_seats: 2 }).role, v({ ...ex, stranded_seats: 2 }).text], ['broken', '約 17 時後用完，2 席沒池可切'])
  assert.deepEqual([v({ ...ex, stranded_seats: 0 }).role, v({ ...ex, stranded_seats: 0 }).text], ['success', '約 17 時後用完，席位可切池'])
  assert.deepEqual([v(ex).role, v(ex).text], ['warning', '約 17 時後用完；判定未知：缺換池資料（capacity）'])
  assert.deepEqual([v({ projected_pct_at_reset: 98 }).role, v({ projected_pct_at_reset: 98 }).text], ['success', '會用到 98%'])
  assert.deepEqual([v({ projected_pct_at_reset: 100 }).role, v({ projected_pct_at_reset: 95 }).role], ['success', 'success'])
  assert.deepEqual([v({ projected_pct_at_reset: 94 }).role, v({ projected_pct_at_reset: 43 }).text], ['warning', '約剩 57% 會浪費'])
  assert.ok(!/↑/.test(v({ projected_pct_at_reset: 98 }).text), 'A7: no ↑')
})

test('A7 order: limit_hit -> earliest finite exhaustion -> stale oldest first; then yellow by waste desc; then green', () => {
  const pools = [
    pool('green', { projected_pct_at_reset: 98 }),
    pool('lab', { projected_pct_at_reset: 43 }),
    pool('grok', { projected_pct_at_reset: 10 }),
    pool('twgame', { stale_note: '席 twgame-2 過期 14 分，舊值 55% 較高', stale_age_min: 14, projected_pct_at_reset: 94 }),
    pool('trinity', { stale: true, stale_age_min: 180, projected_pct_at_reset: 47 }),
    pool('late', { projected_pct_at_reset: 120, projected_exhaustion_at_ms: NOW + 30 * H }),
    pool('team', { projected_pct_at_reset: 120, projected_exhaustion_at_ms: NOW + 17 * H }),
    pool('personal', { limit_hit: true }),
  ]
  // red (stale, oldest first) -> unknown (no switch data: earliest exhaustion first, none last) -> yellow by waste -> green
  assert.equal(order(pools), 'trinity,twgame,team,late,personal,grok,lab,green')
  assert.deepEqual(worstPool(pools, NOW), { pool: 'trinity', role: 'broken', text: '180 分未更新（>10 分）' })
  assert.equal(worstPool(pools.filter(p => p.pool !== 'trinity' && p.pool !== 'twgame'), NOW).pool, 'team', 'with no red the unknown one comes first')
})

test('A7: an infinite or missing exhaustion time sorts after every finite one', () => {
  const a = pool('a', { projected_pct_at_reset: 110, projected_exhaustion_at_ms: null })
  const b = pool('b', { projected_pct_at_reset: 110, projected_exhaustion_at_ms: NOW + 50 * H })
  assert.equal(order([a, b]), 'b,a')
})

test('A1: a pool older than 10 minutes is stale (red, full reason) even when the feed did not flag it', () => {
  const t = makeT('zh-TW')
  const v = classify(pool('old', { observed_at_ms: NOW - 12 * 60000, stale_note: 'statusline 沒在跑', projected_pct_at_reset: 50 }), NOW, true, t)
  assert.equal(v.role, 'broken')
  assert.equal(v.text, '12 分未更新（>10 分；statusline 沒在跑）')
  assert.equal(classify(pool('fresh', { observed_at_ms: NOW - 9 * 60000, projected_pct_at_reset: 50 }), NOW, true, t).role, 'warning')
})

test('no pace anywhere (§4.1 fallback): limit hit -> stale > 10 min (oldest first) -> highest 7-day %', () => {
  const pools = [
    pool('codex', { seven_day_pct: 80 }),
    pool('team', { seven_day_pct: 68 }),
    pool('trinity', { seven_day_pct: 31, stale: true, stale_age_min: 180 }),
    pool('old2', { seven_day_pct: 5, stale: true, stale_age_min: 30 }),
    pool('personal', { seven_day_pct: 100, limit_hit: true }),
  ]
  assert.equal(order(pools), 'trinity,old2,codex,team,personal') // personal is unknown (no switch data): after every red
  assert.deepEqual(worstPool(pools.slice(0, 2), NOW), { pool: 'codex', role: 'broken', text: '7 天 80% 最高，沒有預測' })
})

test('null stays null: a pool with every number null is not read as 0% (no pace, nothing flagged, rank last)', () => {
  const pools = [pool('empty'), pool('lab', { seven_day_pct: 22 })]
  assert.equal(order(pools), 'lab,empty')
})

test('rankPools: each verdict carries its own src, so two pools sharing a name keep their own numbers', () => {
  const low = pool('team', { seven_day_pct: 30, five_hour_pct: 5, projected_pct_at_reset: 30 })
  const high = pool('team', { seven_day_pct: 90, five_hour_pct: 80, projected_pct_at_reset: 90, limit_hit: true, stranded_seats: 2 })
  const ranked = rankPools([low, high], NOW)
  assert.equal(ranked.length, 2)
  assert.equal(ranked[0].src, high, 'the limit-hit verdict points at the high pool, not the first name match')
  assert.equal(ranked[1].src, low)
  assert.equal(ranked[0].src.seven_day_pct, 90)
  assert.equal(ranked[1].src.seven_day_pct, 30)
  // worstPool's no-pace fallback reads the first verdict's own pool, not a name lookup
  const a = pool('dup', { seven_day_pct: 40, projected_pct_at_reset: null })
  const b = pool('dup', { seven_day_pct: 80, projected_pct_at_reset: null })
  assert.equal(worstPool([a, b], NOW).text, '7 天 80% 最高，沒有預測')
})

test('worstPool: two pools sharing a name keep their own 7-day % (the quota page and the spend page both read the first verdict)', () => {
  // the low pool is listed first; a name lookup would take it and print 40% for the 80% pool
  const low = pool('team', { seven_day_pct: 40, projected_pct_at_reset: null })
  const high = pool('team', { seven_day_pct: 80, projected_pct_at_reset: null })
  assert.equal(worstPool([low, high], NOW).text, '7 天 80% 最高，沒有預測')
})

test('negative control: a broken order (waste ascending) is caught by the same assertion', () => {
  const pools = [pool('lab', { projected_pct_at_reset: 43 }), pool('grok', { projected_pct_at_reset: 10 })]
  assert.notEqual(order(pools), 'lab,grok') // yellow is by waste desc: grok (90) before lab (57); the wrong order would make this equal
  assert.equal(order(pools), 'grok,lab')
})

test('R1 & R4: poolKey / poolLabel normalise pool ids and normalizedPools deduplicates duplicate pool_key entries to one verdict', () => {
  assert.equal(poolKey('pool-f'), 'pool-f')
  assert.equal(poolKey('pool_F'), 'pool-f')
  assert.equal(poolKey('F 池'), 'pool-f')
  assert.equal(poolKey('f池'), 'pool-f')
  assert.equal(poolLabel('pool-f'), 'F 池')
  assert.equal(poolLabel('f 池'), 'F 池')
  const t = makeT('zh-TW')
  assert.equal(isUnknownPool(classify(pool('personal', { limit_hit: true }), NOW, true, t)), true)
  assert.equal(isUnknownPool(classify(pool('team', { projected_pct_at_reset: 130, projected_exhaustion_at_ms: NOW + 14 * H }), NOW, true, t)), true)
  assert.equal(isUnknownPool(classify(pool('grok', { projected_pct_at_reset: 10 }), NOW, true, t)), false)

  const snap = {
    generated_at_ms: NOW,
    sources: { quota_forecast: { at_ms: NOW, state: 'ok' } },
    items: [{ kind: 'seat_blocked', facts: { pool: 'F 池' } }],
    quota: {
      pools: [
        pool('F 池', { limit_hit: true, stranded_seats: null, seven_day_pct: 100 }),
        pool('pool-f', { projected_pct_at_reset: 120, projected_exhaustion_at_ms: NOW + 10 * H, seven_day_pct: 95 }),
        pool('team', { projected_pct_at_reset: 60, seven_day_pct: 40 }),
      ],
      seats: [],
    },
  }
  const norm = normalizedPools(snap)
  assert.equal(norm.length, 2)
  assert.equal(norm[0].pool, 'pool-f')
  assert.equal(norm[0].limit_hit, true)
  assert.equal(norm[0].stranded_seats, 1)
})

test('seat_blocked by account: only the matching account row is used up', () => {
  const snap = {
    generated_at_ms: NOW,
    sources: { quota_forecast: { at_ms: NOW, state: 'ok' } },
    items: [{ kind: 'seat_blocked', facts: { pool: 'pool-a', account_id: 'acct-22222222' } }],
    quota: {
      pools: [
        pool('pool-a', { account_id: 'acct-11111111', seven_day_pct: 26, projected_pct_at_reset: 26 }),
        pool('pool-a', { account_id: 'acct-22222222', seven_day_pct: 93, projected_pct_at_reset: 93 }),
      ],
      seats: [],
    },
  }
  const norm = normalizedPools(snap)
  assert.equal(norm.length, 2)
  assert.equal(norm[0].limit_hit, null)
  assert.equal(norm[1].limit_hit, true)
  assert.equal(norm[1].stranded_seats, 1)
  assert.equal(poolLabel(norm[0].pool), 'A 池')
})

test('seat_blocked without account over same-named rows: neither row is stamped used up, both are flagged account_unknown', () => {
  const snap = {
    generated_at_ms: NOW,
    sources: { quota_forecast: { at_ms: NOW, state: 'ok' } },
    items: [{ kind: 'seat_blocked', facts: { pool: 'pool-a' } }],
    quota: {
      pools: [
        pool('pool-a', { account_id: 'acct-11111111', seven_day_pct: 26, projected_pct_at_reset: 26, stranded_seats: null }),
        pool('pool-a', { account_id: 'acct-22222222', seven_day_pct: 93, projected_pct_at_reset: 93, stranded_seats: 4 }),
      ],
      seats: [],
    },
  }
  const norm = normalizedPools(snap)
  assert.equal(norm.length, 2)
  for (const row of norm) {
    assert.equal(row.limit_hit, null)
    assert.equal(row.account_unknown, true)
  }
  assert.equal(norm[1].stranded_seats, 4, 'the row keeps its own stranded_seats')
})

test('seat_blocked without account, one row only: folds as before', () => {
  const snap = {
    generated_at_ms: NOW,
    sources: { quota_forecast: { at_ms: NOW, state: 'ok' } },
    items: [{ kind: 'seat_blocked', facts: { pool: 'team' } }],
    quota: { pools: [pool('team', { seven_day_pct: 68, projected_pct_at_reset: 60 })], seats: [] },
  }
  const norm = normalizedPools(snap)
  assert.equal(norm.length, 1)
  assert.equal(norm[0].limit_hit, true)
  assert.equal(norm[0].stranded_seats, 1)
  assert.equal(norm[0].account_unknown, undefined)
})

test('account_id: the same account listed twice collapses to one row; different accounts stay apart', () => {
  const snap = {
    generated_at_ms: NOW,
    sources: { quota_forecast: { at_ms: NOW, state: 'ok' } },
    items: [],
    quota: {
      pools: [
        pool('pool-a', { account_id: 'acct-11111111', seven_day_pct: 26, projected_pct_at_reset: 26 }),
        pool('pool-a', { account_id: 'acct-11111111', seven_day_pct: 30, projected_pct_at_reset: 30 }),
        pool('pool-a', { account_id: 'acct-22222222', seven_day_pct: 93, projected_pct_at_reset: 93 }),
      ],
      seats: [],
    },
  }
  const norm = normalizedPools(snap)
  assert.equal(norm.length, 2)
  assert.deepEqual(norm.map(p => p.account_id).sort(), ['acct-11111111', 'acct-22222222'])
})

test('account_unknown: a no-account block over same-named rows judges as warning, unknown, after own limit_hit', () => {
  const t = makeT('zh-TW')
  const snap = {
    generated_at_ms: NOW,
    sources: { quota_forecast: { at_ms: NOW, state: 'ok' } },
    items: [{ kind: 'seat_blocked', facts: { pool: 'pool-a' } }],
    quota: {
      pools: [
        pool('pool-a', { account_id: 'acct-11111111', seven_day_pct: 26, projected_pct_at_reset: 26 }),
        pool('pool-a', { account_id: 'acct-22222222', seven_day_pct: 93, projected_pct_at_reset: 93 }),
        pool('pool-b', { projected_pct_at_reset: 50 }),
      ],
      seats: [],
    },
  }
  const norm = normalizedPools(snap)
  const ranked = rankPools(norm, NOW, t)
  assert.equal(ranked.length, 3)
  for (const v of ranked.filter(x => x.src.account_unknown === true)) {
    assert.equal(v.kind, 'account_unknown')
    assert.equal(v.role, 'warning', 'unknown account is never green')
    assert.equal(v.text, '席位停擺，但不確定是哪個帳號')
    assert.equal(isUnknownPool(v), true)
  }
  // both flagged rows rank ahead of the plain yellow pool-b
  assert.equal(ranked[2].pool, 'pool-b')
  assert.ok(ranked.slice(0, 2).every(v => v.kind === 'account_unknown'))
  // a row's own limit_hit still outranks the account_unknown flag
  const hit = classify(pool('x', { limit_hit: true, stranded_seats: 2, account_unknown: true }), NOW, true, t)
  assert.equal(hit.kind, 'limit_stranded')
  assert.equal(hit.role, 'broken')
})

test('matchBlocked (pairwise cases): same account matches, different account does not, one side without an account names no row', () => {
  const p1111 = pool('pool-a', { account_id: 'acct-11111111' })
  const pNone = pool('pool-a', {})
  assert.equal(matchBlocked({ pool: 'pool-a', account_id: 'acct-11111111' }, [p1111]), 'matched')
  assert.equal(matchBlocked({ pool: 'pool-a', account_id: 'acct-22222222' }, [p1111]), 'unmatched')
  assert.equal(matchBlocked({ pool: 'pool-a' }, [p1111]), 'matched', 'no-account block against the only same-named row')
  assert.equal(matchBlocked({ pool: 'A 池' }, [pNone]), 'matched')
  assert.equal(matchBlocked({ pool: 'pool-b' }, [pNone]), 'unmatched')
})

test('case B: one row only (acct-1111), block for acct-2222 -> the row is not stamped used up and the block names no row', () => {
  const snap = {
    generated_at_ms: NOW,
    sources: { quota_forecast: { at_ms: NOW, state: 'ok' } },
    items: [{ kind: 'seat_blocked', facts: { pool: 'pool-a', account_id: 'acct-22222222' } }],
    quota: { pools: [pool('pool-a', { account_id: 'acct-11111111', seven_day_pct: 26, projected_pct_at_reset: 26 })], seats: [] },
  }
  const norm = normalizedPools(snap)
  assert.equal(norm.length, 1)
  assert.equal(norm[0].limit_hit, null)
  assert.equal(norm[0].account_unknown, undefined)
  assert.equal(matchBlocked(snap.items[0].facts, norm), 'unmatched', 'the block is unmatched, so the page must keep its own row')
})

test('case C: no account_id anywhere and distinct pool names -> the block folds by name as before', () => {
  const snap = {
    generated_at_ms: NOW,
    sources: { quota_forecast: { at_ms: NOW, state: 'ok' } },
    items: [{ kind: 'seat_blocked', facts: { pool: 'team' } }],
    quota: {
      pools: [pool('team', { seven_day_pct: 68, projected_pct_at_reset: 60 }), pool('lab', { seven_day_pct: 22, projected_pct_at_reset: 43 })],
      seats: [],
    },
  }
  const norm = normalizedPools(snap)
  assert.equal(norm.length, 2)
  assert.equal(norm[0].limit_hit, true)
  assert.equal(norm[1].limit_hit, null)
  assert.equal(norm[0].account_unknown, undefined)
  assert.equal(norm[1].account_unknown, undefined)
})

test('case D: two different pools with empty-string account_id stay two rows with their own numbers', () => {
  const snap = {
    generated_at_ms: NOW,
    sources: { quota_forecast: { at_ms: NOW, state: 'ok' } },
    items: [],
    quota: {
      pools: [
        pool('pool-a', { account_id: '', seven_day_pct: 26, projected_pct_at_reset: 26 }),
        pool('pool-b', { account_id: '', seven_day_pct: 93, projected_pct_at_reset: 93 }),
      ],
      seats: [],
    },
  }
  const norm = normalizedPools(snap)
  assert.equal(norm.length, 2)
  assert.equal(norm[0].seven_day_pct, 26)
  assert.equal(norm[1].seven_day_pct, 93)
  assert.equal(poolDisplayNameIn(norm, norm[0]), 'A 池')
  assert.equal(poolDisplayNameIn(norm, norm[1]), 'B 池')
})

test('matchBlocked: 三態對照表（兩邊都有帳號、同名單列、同名多列、完全對不到）', () => {
  const p1111 = pool('pool-a', { account_id: 'acct-11111111' })
  const p2222 = pool('pool-a', { account_id: 'acct-22222222' })
  const pNone = pool('pool-a', {})
  const pNone2 = pool('pool-a', {})
  // 兩邊都有帳號：相同才對到，不同就完全對不到
  assert.equal(matchBlocked({ pool: 'pool-a', account_id: 'acct-11111111' }, [p1111, p2222]), 'matched')
  assert.equal(matchBlocked({ pool: 'pool-a', account_id: 'acct-99999999' }, [p1111, p2222]), 'unmatched')
  // 紀錄沒帳號、同名剛好一列：對到那一列（即使列有帳號）
  assert.equal(matchBlocked({ pool: 'pool-a' }, [p1111]), 'matched')
  assert.equal(matchBlocked({ pool: 'pool-a' }, [pNone]), 'matched')
  // 紀錄沒帳號、同名兩列以上：帳號不明
  assert.equal(matchBlocked({ pool: 'pool-a' }, [p1111, p2222]), 'ambiguous')
  assert.equal(matchBlocked({ pool: 'pool-a' }, [pNone, pNone2]), 'ambiguous')
  // 紀錄有帳號、唯一同名列沒帳號：對到那一列（停擺有帳號、列沒帳號的那一邊）
  assert.equal(matchBlocked({ pool: 'pool-a', account_id: 'acct-22222222' }, [pNone]), 'matched')
  assert.equal(matchBlocked({ pool: 'pool-a', account_id: 'acct-22222222' }, [p1111]), 'unmatched', '同名只有一列但列有不同帳號')
  assert.equal(matchBlocked({ pool: 'pool-a', account_id: 'acct-22222222' }, [p1111, pNone]), 'unmatched', '同名兩列：一列帳號不同、一列沒帳號，仍對不到')
  assert.equal(matchBlocked({ pool: 'pool-a', account_id: 'acct-22222222' }, [pNone, pNone2]), 'unmatched', '同名兩列都沒帳號，停擺有帳號：對不到')
  // 其他：完全對不到
  assert.equal(matchBlocked({ pool: 'pool-b' }, [p1111]), 'unmatched')
  assert.equal(matchBlocked({ pool: 'pool-a' }, []), 'unmatched')
  assert.equal(blockRows({ pool: 'pool-a' }, [p1111, p2222]).length, 2, 'ambiguous 對到全部同名列')
  assert.deepEqual(blockRows({ pool: 'pool-a', account_id: 'acct-11111111' }, [p1111, p2222]), [p1111], '帶帳號只對到該帳號列')
  assert.deepEqual(blockRows({ pool: 'pool-a', account_id: 'acct-22222222' }, [pNone]), [pNone], '停擺有帳號、唯一同名列沒帳號：回那唯一一列')
  assert.deepEqual(blockRows({ pool: 'pool-a', account_id: 'acct-22222222' }, [p1111, pNone]), [], '同名兩列、停擺有帳號對不到任何一列：回空')
})

test('case b: s1、s2 屬於不同帳號且都沒有對應的列，兩列都不被蓋成已用完', () => {
  const snap = {
    generated_at_ms: NOW,
    sources: { quota_forecast: { at_ms: NOW, state: 'ok' } },
    items: [
      { kind: 'seat_blocked', facts: { pool: 'pool-a', account_id: 'acct-33333333' } },
      { kind: 'seat_blocked', facts: { pool: 'pool-a', account_id: 'acct-44444444' } },
    ],
    quota: {
      pools: [
        pool('pool-a', { account_id: 'acct-11111111', seven_day_pct: 26, projected_pct_at_reset: 26 }),
        pool('pool-a', { account_id: 'acct-22222222', seven_day_pct: 93, projected_pct_at_reset: 93 }),
      ],
      seats: [],
    },
  }
  const norm = normalizedPools(snap)
  assert.equal(norm.length, 2)
  for (const row of norm) {
    assert.equal(row.limit_hit, null, '沒有對應列的停擺不蓋成已用完')
    assert.equal(row.account_unknown, undefined)
  }
})

test('case d: 只有一列且有帳號，停擺紀錄沒帳號：對到那一列並標已用完', () => {
  const snap = {
    generated_at_ms: NOW,
    sources: { quota_forecast: { at_ms: NOW, state: 'ok' } },
    items: [{ kind: 'seat_blocked', facts: { pool: 'pool-a' } }],
    quota: { pools: [pool('pool-a', { account_id: 'acct-11111111', seven_day_pct: 26, projected_pct_at_reset: 26 })], seats: [] },
  }
  const norm = normalizedPools(snap)
  assert.equal(norm.length, 1)
  assert.equal(norm[0].limit_hit, true)
  assert.equal(norm[0].stranded_seats, 1)
  assert.equal(norm[0].account_unknown, undefined)
})
