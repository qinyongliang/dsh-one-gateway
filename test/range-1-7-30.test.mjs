/**
 * The overview range is 1 / 7 / 30 days, and every number follows it.
 *
 * Two contracts, because they broke together:
 *
 *  1. Client and server must offer the SAME whitelist. The server silently
 *     falls back on an unknown `days`, so a mismatch would show a 1-day button
 *     that actually returned 30 days of data.
 *  2. A preset must bound the totals, not only the trend chart. Previously
 *     `totals` read the forever aggregate unbounded whenever no explicit date
 *     was picked, so "1 day" changed nothing on the stat cards.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { RequestStore } from '../lib/request-store.js'

const index = fs.readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
const client = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

/* 1. Both sides agree on 1 / 7 / 30, and 90 is gone. */
const serverList = index.includes('const range = [1, 7, 30].includes(requested) ? requested : 30')
assert.ok(serverList, 'the server whitelists 1/7/30 with a 30-day fallback')
assert.ok(!index.includes('[7, 30, 90]'), 'the server no longer accepts 90 days')
const clientRanges = client.split('[1, 7, 30].map(').length - 1
assert.equal(clientRanges, 2, 'both the overview and the records tab offer 1/7/30')
assert.ok(!client.includes('[7, 30, 90]'), 'no control still offers 90 days')

/* 2. Both labels exist in both dictionaries. */
assert.ok(client.includes('days1: "1天"'), 'zh has a 1-day label')
assert.ok(client.includes('days1: "1d"'), 'en has a 1-day label')

/* 3. The preset bounds the totals; the wall stays year-wide. */
assert.ok(
  index.includes('const totalsFilter = from === undefined && to === undefined'),
  'totals are given their own filter',
)
assert.ok(
  index.includes('? { ...filter, fromDay: cutoffKey, toDay: dayKey(Date.now()) }'),
  'with a preset, totals are bounded by that preset',
)
assert.ok(
  index.includes('const activity = requestStore.activity(dayFilter)'),
  'the contribution wall keeps its own span',
)

/* ---- behaviour: a 1-day preset sums today only ---- */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'range-1d-'))
const store = new RequestStore({ file: path.join(dir, 'r.db'), logger: console })
const DAY = 86400000
const now = Date.now()
const dayKey = (ms) => {
  const d = new Date(ms)
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')
}

store.record({ ts: now, key: 'k', provider: 'p', model: 'm', status: 'answered', inputTokens: 10, outputTokens: 5 })
store.record({ ts: now - 3 * DAY, key: 'k', provider: 'p', model: 'm', status: 'answered', inputTokens: 100, outputTokens: 50 })
store.record({ ts: now - 20 * DAY, key: 'k', provider: 'p', model: 'm', status: 'answered', inputTokens: 1000, outputTokens: 500 })

const today = dayKey(now)
const allTime = store.totals({})
const oneDay = store.totals({ fromDay: today, toDay: today })
const sevenDays = store.totals({ fromDay: dayKey(now - 6 * DAY), toDay: today })
const thirtyDays = store.totals({ fromDay: dayKey(now - 29 * DAY), toDay: today })

assert.equal(allTime.requests, 3, 'all time sees every row')
assert.equal(oneDay.requests, 1, 'a 1-day window sees only today')
assert.equal(sevenDays.requests, 2, 'a 7-day window sees the last week')
assert.equal(thirtyDays.requests, 3, 'a 30-day window sees the month')
assert.ok(oneDay.inputTokens < sevenDays.inputTokens, 'the window narrows the token count')
assert.ok(sevenDays.inputTokens < allTime.inputTokens, 'the window narrows it monotonically')

store.close()
fs.rmSync(dir, { recursive: true, force: true })
console.log('RANGE-1-7-30-TESTS-PASSED')
