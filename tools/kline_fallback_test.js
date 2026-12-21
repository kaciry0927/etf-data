'use strict'

/**
 * 日线多源回退回归测试（不联网，mock 三个行情源）。
 * 背景：东方财富 push2his 全量 socket hang up 时，旧代码沿用 18 号缓存，
 * 导致交易日锚点不前进，后面所有依赖日期的数据都停在 18 号。
 *
 * Run: node tools/kline_fallback_test.js
 */

const assert = require('assert')
const eastmoney = require('../server/lib/eastmoney')
const tencent = require('../server/lib/tencent')
const sina = require('../server/lib/sina')
const builder = require('../server/lib/builder')
const { refreshKline, mergeNewRows, pickAnchor, isoToday } = builder
const { CODES } = require('../server/lib/universe')

const real = {
  eastmoney: eastmoney.fetchKline,
  tencent: tencent.fetchKline,
  sina: sina.fetchKline
}

const end = isoToday()
const before = (() => {
  const d = new Date(end + 'T00:00:00Z')
  d.setUTCDate(d.getUTCDate() - 1)
  return d.toISOString().slice(0, 10)
})()

function restore() {
  eastmoney.fetchKline = real.eastmoney
  tencent.fetchKline = real.tencent
  sina.fetchKline = real.sina
}

function blankKline() {
  const kline = {}
  CODES.forEach((code) => {
    kline[code] = { updated: before, rows: [[before, 10]] }
  })
  return kline
}

async function testFallbackWhenEastmoneyFails() {
  const kline = blankKline()
  eastmoney.fetchKline = async () => { throw new Error('socket hang up') }
  tencent.fetchKline = async (code) => [{ date: end, close: 12.34 }]
  sina.fetchKline = async () => { throw new Error('sina down') }
  const logs = []
  await refreshKline(kline, 5, (msg) => logs.push(msg), { retryDelays: [0], budgetMs: 60000 })
  CODES.forEach((code) => {
    assert.deepStrictEqual(kline[code].rows, [[before, 10], [end, 12.34]], code + ' 应被备用源补齐')
  })
  assert(logs.some((line) => line.includes('东方财富 0/16') && line.includes('备用源补入新日期 16 只')))
  console.log('PASS 东方财富全挂时由备用源补齐日期')
}

async function testAllSourcesDownFailsLoudly() {
  const kline = blankKline()
  eastmoney.fetchKline = async () => { throw new Error('socket hang up') }
  tencent.fetchKline = async () => { throw new Error('tencent down') }
  sina.fetchKline = async () => { throw new Error('sina down') }
  let error = null
  try {
    await refreshKline(kline, 5, null, { retryDelays: [0], budgetMs: 60000 })
  } catch (e) {
    error = e
  }
  assert(error && /全部 ETF 日线抓取失败/.test(error.message), '三源全挂必须抛错，不能静默发布旧快照')
  console.log('PASS 三个行情源全部失败时构建抛错')
}

async function testPrimaryWinsOverNewerFallbackValue() {
  const kline = blankKline()
  eastmoney.fetchKline = async () => [{ date: before, close: 10 }, { date: end, close: 10.5 }]
  tencent.fetchKline = async () => [{ date: before, close: 99 }, { date: end, close: 99 }]
  sina.fetchKline = async () => { throw new Error('sina down') }
  await refreshKline(kline, 5, null, { retryDelays: [0], budgetMs: 60000 })
  CODES.forEach((code) => {
    assert.deepStrictEqual(kline[code].rows, [[before, 10], [end, 10.5]], '东方财富成功时保留其复权价')
  })
  console.log('PASS 主源成功时不被备用源覆盖')
}

function testMergeOnlyAppendsNewDates() {
  const merged = mergeNewRows(
    [['2026-12-17', 4.069], ['2026-12-18', 4.078]],
    [
      { date: '2026-12-18', close: 4.0 },
      { date: '2026-12-21', close: 4.065 },
      { date: '2026-12-22', close: 0 }
    ]
  )
  assert.deepStrictEqual(merged.rows, [['2026-12-17', 4.069], ['2026-12-18', 4.078], ['2026-12-21', 4.065]])
  assert.strictEqual(merged.added, 1)
  console.log('PASS 只补新日期，重叠日期保留原值，非法收盘价被忽略')
}

function testAnchorPrefersNewerRowsOverLongerOldCache() {
  const anchor = pickAnchor({
    old: { rows: [['2026-12-17', 1], ['2026-12-18', 1], ['2026-12-18', 1]] },
    fresh: { rows: [['2026-12-18', 1], ['2026-12-21', 1]] }
  })
  assert.strictEqual(anchor.rows[anchor.rows.length - 1][0], '2026-12-21', '旧缓存再长也不能压过更新的日期')
  console.log('PASS 日期锚点优先取最新日期而不是最长旧缓存')
}

async function main() {
  try {
    await testFallbackWhenEastmoneyFails()
    await testAllSourcesDownFailsLoudly()
    await testPrimaryWinsOverNewerFallbackValue()
    testMergeOnlyAppendsNewDates()
    testAnchorPrefersNewerRowsOverLongerOldCache()
  } finally {
    restore()
  }
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e)
  process.exit(1)
})
