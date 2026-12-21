'use strict'

/**
 * 新浪行情备用日线（不复权），作为腾讯日线也失败时的第三道保险。
 * 和腾讯源一样，只用于给已有缓存补缺失日期，不覆盖复权历史。
 */

const { requestJson } = require('./http')
const { BY_CODE } = require('./universe')

const KLINE_URL = 'https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData'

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
  const count = Math.max(1, Math.min(1000, Number(opts.count) || 30))
  const symbol = symbolOf(code)
  const url = KLINE_URL + '?symbol=' + symbol + '&scale=240&ma=no&datalen=' + count
  const json = await requestJson(url, {
    headers: { Referer: 'https://finance.sina.com.cn/' },
    retries: 1,
    timeout: 15000
  })
  if (!Array.isArray(json) || !json.length) {
    throw new Error('新浪日线未返回 ' + code)
  }

  const result = json
    .map((item) => ({
      date: String((item && item.day) || ''),
      close: Number(item && item.close)
    }))
    .filter((row) => /^\d{4}-\d{2}-\d{2}$/.test(row.date) && isFinite(row.close) && row.close > 0)
  if (!result.length) throw new Error('新浪日线没有有效数据 ' + code)
  return result
}

module.exports = { fetchKline }
