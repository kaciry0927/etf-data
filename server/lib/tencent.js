'use strict'

/**
 * 腾讯行情备用日线。
 *
 * 东方财富 push2his 会直接断开 GitHub Actions 出口 IP 的连接（socket hang up）。
 * 全部沿用旧缓存会让交易日锚点停在前一交易日，后面的份额、中金所持仓和
 * 龙虎榜都不会去补新日期。这里只用来给已有缓存补缺失日期；返回不复权收盘价，
 * 避免覆盖东方财富那边的复权历史。
 */

const { requestJson } = require('./http')
const { BY_CODE } = require('./universe')

const KLINE_URL = 'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get'

function symbolOf(code) {
  const etf = BY_CODE[code]
  if (!etf) throw new Error('未知 ETF 代码: ' + code)
  return (etf.exch === '沪' ? 'sh' : 'sz') + code
}

/**
 * @param {string} code ETF 代码
 * @param {Object} [options]
 * @param {number} [options.count=30] 取最近多少个交易日
 * @returns {Promise<Array<{date: string, close: number}>>}
 */
async function fetchKline(code, options) {
  const opts = options || {}
  const count = Math.max(1, Math.min(640, Number(opts.count) || 30))
  const symbol = symbolOf(code)
  // 末尾的逗号是腾讯接口“不复权”的参数位，不能省略，否则只返回 version 空数据
  const url = KLINE_URL + '?param=' + symbol + ',day,,,' + count + ','
  const json = await requestJson(url, {
    headers: { Referer: 'https://gu.qq.com/' },
    retries: 1,
    timeout: 15000
  })
  const data = json && json.data && json.data[symbol]
  const rows = data && data.day
  if (!Array.isArray(rows) || !rows.length) {
    throw new Error('腾讯日线未返回 ' + code)
  }

  const result = rows
    .map((item) => ({
      date: String((item && item[0]) || ''),
      close: Number(item && item[2])
    }))
    .filter((row) => /^\d{4}-\d{2}-\d{2}$/.test(row.date) && isFinite(row.close) && row.close > 0)
  if (!result.length) throw new Error('腾讯日线没有有效数据 ' + code)
  return result
}

module.exports = { fetchKline }
