'use strict'

/**
 * 日线多源回退回归测试（不联网，mock 三个行情源）。
 * 腾讯为主源（只补缓存后的新日期），新浪接替，东方财富最后兜底。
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

async function testTencentIsPrimary() {
  const kline = blankKline()
  let eastmoneyCalls = 0
  let sinaCalls = 0
  eastmoney.fetchKline = async () => { eastmoneyCalls++; throw new Error('socket hang up') }
  tencent.fetchKline = async (code) => [{ date: end, close: 12.34 }]
  sina.fetchKline = async () => { sinaCalls++; throw new Error('sina down') }
  const logs = []
  await refreshKline(kline, 5, (msg) => logs.push(msg), { budgetMs: 60000 })
  CODES.forEach((code) => {
    assert.deepStrictEqual(kline[code].rows, [[before, 10], [end, 12.34]], code + ' 应被腾讯主源补齐')
  })
  assert.strictEqual(eastmoneyCalls, 0, '腾讯成功后不应再请求东方财富')
  assert.strictEqual(sinaCalls, 0, '腾讯成功后不应再请求新浪')
  assert(logs.some((line) => line.includes('腾讯主源 16/16') && line.includes('补入新日期 16 只')))
  console.log('PASS 腾讯主源成功时不再请求东财/新浪')
}

async function testSinaBackupWhenTencentFails() {
  const kline = blankKline()
  let eastmoneyCalls = 0
  tencent.fetchKline = async () => { throw new Error('tencent down') }
  sina.fetchKline = async () => [{ date: end, close: 12.34 }]
  eastmoney.fetchKline = async () => { eastmoneyCalls++; throw new Error('socket hang up') }
  const logs = []
  await refreshKline(kline, 5, (msg) => logs.push(msg), { budgetMs: 60000 })
  CODES.forEach((code) => {
    assert.deepStrictEqual(kline[code].rows, [[before, 10], [end, 12.34]], code + ' 应由新浪接替补齐')
  })
  assert.strictEqual(eastmoneyCalls, 0, '新浪成功后不应再请求东方财富')
  assert(logs.some((line) => line.includes('备用源接管 16 只')))
  assert(logs.some((line) => line.includes('腾讯失败，新浪补入 1 天')))
  console.log('PASS 腾讯失败时新浪接替，且不请求东财')
}

async function testEastmoneyIsLastResort() {
  const kline = blankKline()
  tencent.fetchKline = async () => { throw new Error('tencent down') }
  sina.fetchKline = async () => { throw new Error('sina down') }
  eastmoney.fetchKline = async () => [{ date: before, close: 10.4 }, { date: end, close: 10.5 }]
  const logs = []
  await refreshKline(kline, 5, (msg) => logs.push(msg), { budgetMs: 60000 })
  CODES.forEach((code) => {
    assert.deepStrictEqual(kline[code].rows, [[before, 10.4], [end, 10.5]], '东财最后接管时应采用其完整复权序列')
  })
  assert(logs.some((line) => line.includes('东方财富全量 16 只')))
  console.log('PASS 腾讯/新浪都失败时才用东财全量接管')
}

async function testAllSourcesDownFailsLoudly() {
  const kline = blankKline()
  eastmoney.fetchKline = async () => { throw new Error('socket hang up') }
  tencent.fetchKline = async () => { throw new Error('tencent down') }
  sina.fetchKline = async () => { throw new Error('sina down') }
  let error = null
  try {
    await refreshKline(kline, 5, null, { budgetMs: 60000 })
  } catch (e) {
    error = e
  }
  assert(error && /全部 ETF 日线抓取失败/.test(error.message), '三源全挂必须抛错，不能静默发布旧快照')
  console.log('PASS 三个行情源全部失败时构建抛错')
}

async function testPrimaryKeepsAdjustedHistoryAndIgnoresBackupValue() {
  const kline = blankKline()
  let backupCalls = 0
  tencent.fetchKline = async () => [{ date: before, close: 99 }, { date: end, close: 10.5 }]
  sina.fetchKline = async () => { backupCalls++; return [{ date: end, close: 99 }] }
  eastmoney.fetchKline = async () => { backupCalls++; return [{ date: end, close: 99 }] }
  await refreshKline(kline, 5, null, { budgetMs: 60000 })
  CODES.forEach((code) => {
    assert.deepStrictEqual(kline[code].rows, [[before, 10], [end, 10.5]], '腾讯只需补新日期，已有复权历史不能被改写')
  })
  assert.strictEqual(backupCalls, 0)
  console.log('PASS 腾讯主源只追加新日期，不改写缓存历史')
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
    await testTencentIsPrimary()
    await testSinaBackupWhenTencentFails()
    await testEastmoneyIsLastResort()
    await testAllSourcesDownFailsLoudly()
    await testPrimaryKeepsAdjustedHistoryAndIgnoresBackupValue()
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
