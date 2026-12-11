import { describe, expect, it } from 'vitest'
import {
  MAX_QUOTE_CODES,
  QUOTE_SOURCE_LABEL,
  formatQuoteLine,
  isQuoteStale,
  normalizeQuoteCode,
  parseGtimgQuotes,
  parseQuoteCodes,
  parseTradeDate,
  parseWestockTable,
} from './quote'

/** 真实报文（2026-12-10 15:35 抓取，GBK 已解码）：万华化学 / 平安银行 / 万达轴承（北交所） */
const GTIMG = `v_sh600309="1~万华化学~600309~69.90~69.94~70.19~175400~102738~72661~69.90~256~69.89~48~69.88~31~69.86~92~69.85~37~69.92~4~69.93~78~69.94~390~69.95~14~69.96~64~~20261210153558~-0.04~-0.06~70.56~69.36~69.90/175400/1230292992~175400~123029~0.56~11.50~~70.56~69.36~1.72~2188.20~2188.20~1.88~76.93~62.95~0.69~-86~70.14~10.48~17.47~~~0.81~123029.2992~65.7060~94~   A~GP-A~-6.33~1.36~2.95~16.36~6.12~94.94~64.20~2.54~1.42~-10.45~3130471626~3130471626~-8.48~-11.07~3130471626~~~3.96~-0.10~~CNY~0~___D__F__N~70.00~-914~";
v_sz000001="51~平安银行~000001~12.09~12.08~12.05~1126803~556444~570358~12.08~923~12.07~3151~12.06~1664~12.05~2154~12.04~1522~12.09~4382~12.10~3163~12.11~5008~12.12~9148~12.13~5806~~20261210153600~0.01~0.08~12.12~11.99~12.09/1126803/1358006218~1126803~135801~0.58~5.40~~12.12~11.99~1.08~2346.15~2346.18~0.49~13.29~10.87~0.87~-18093~12.05~4.49~5.50~~~0.02~135800.6218~72.9027~603~   A~GP-A~11.93~-0.08~5.04~7.81~0.73~12.51~9.74~-2.89~2.54~5.58~19405684991~19405918198~-49.00~16.80~19405684991~~~12.77~0.08~~CNY~0~~11.99~7766~";
v_bj920002="62~万达轴承~920002~44.12~44.20~44.87~9515~4063~5452~44.11~2~44.10~26~44.08~1~44.07~7~44.03~6~44.12~11~44.14~9~44.15~4~44.18~4~44.19~14~~20261210153432~-0.08~-0.18~45.15~43.60~44.12/9515/42159789~9515~4215.98~2.13~39.75~~45.15~43.60~3.51~19.68~28.11~3.63~57.46~30.94~0.94~0~44.31~37.82~44.84~~~~4215.9789~0.0000~0~ ~GP~-43.62~-6.33~0.00~9.06~8.19~83.39~39.94~5.80~-8.84~-15.02~44597153~63704155~0.00~-29.38~44597153~~~-40.23~0.05~~CNY~1~NBFND~0.00~0";`

/** 真实 CLI 输出（2026-12-10 15:36）：个股与指数各一只 */
const WESTOK_STOCK = `| code | market_type | market_name | name | symbol | price_currency | price | prev_close | open | high | low | volume | amount | change | change_percent | turnover_rate | volume_ratio | range_pct | avg_price | time | wb_ratio | pe_ratio | pe_fwd | pe_lyr | pb_ratio | dividend_ratio_ttm | total_market_cap | pre_quote_change | chg_ytd | outer_volume | chg_5d | inner_volume | high_52week | pre_quote_amount | pre_quote_change_pct | circulating_market_cap | price_ceiling | pre_quote_low | low_52week | pre_quote_turnover_rate | chg_20d | pre_quote_price | chg_10d | pre_quote_volume | chg_60d | total_shares | pre_quote_high | float_shares | price_floor |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| sh600309 | 1 | 上海主板 | 万华化学 | sh600309 |  | 69.9 | 69.94 | 70.19 | 70.56 | 69.36 | 175400 | 1230292992 | -0.04 | -0.06 | 0.56 | 0.69 | 1.72 | 70.14 | 2026-12-10 | -8.48 | 11.5 | 10.48 | 17.47 | 1.88 | 2.95 | 218819999999.99997 | 0.25 | -6.33 | 102738 | 1.36 | 72661 | 94.94 | 17652785 | 0.36 | 218819999999.99997 | 76.93 | 70.19 | 64.2 | 0.01 | 1.42 | 70.19 | 2.54 | 2515 | -10.45 | 3130471626 | 70.19 | 3130471626 | 62.95 |`

const WESTOK_INDEX = `| code | market_type | market_name | name | symbol | price_currency | price | prev_close | open | high | low | volume | amount | change | change_percent | turnover_rate | volume_ratio | range_pct | avg_price | time | wb_ratio | pe_ratio | pe_fwd | pe_lyr | pb_ratio | dividend_ratio_ttm | total_market_cap | total_shares | pre_quote_high | pre_quote_turnover_rate | pre_quote_change | circulating_market_cap | chg_20d | chg_10d | inner_volume | chg_ytd | pre_quote_low | chg_5d | pre_quote_amount | pre_quote_change_pct | price_ceiling | high_52week | price_floor | pre_quote_volume | float_shares | pre_quote_price | low_52week | outer_volume | chg_60d |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| sh000001 | 1 | 上海主板 | 上证指数 | sh000001 |  | 3652.71 | 3635.07 | 3646.83 | 3679.27 | 3628.2 | 473409966 | 803781366934 | 17.64 | 0.49 | 0.97 | 1.01 | 1.41 | 3651 | 2026-12-10 | -19 | 16.66 | 0 | 0 | 0 | 0 | 641340.43 | 0 | 3646.83 | 0.01 | 11.76 | 574112.42 | -0.09 | 5.06 | 0 | -7.97 | 3646.83 | -0.31 | 5721356492 | 0.32 | -1 | 4258.86 | -1 | 3886212 | 4866539010122 | 3646.83 | 3455.04 | 0 | -7.56 |`

describe('股票代码归一化', () => {
  it('六位数字按市场段补前缀（与 web_system toF10Code 同口径）', () => {
    expect(normalizeQuoteCode('600309')).toBe('sh600309')
    expect(normalizeQuoteCode('000001')).toBe('sz000001') // 平安银行，不是上证指数
    expect(normalizeQuoteCode('300750')).toBe('sz300750')
    expect(normalizeQuoteCode('688981')).toBe('sh688981')
    expect(normalizeQuoteCode('920002')).toBe('bj920002') // 北交所 920 段优先于「9→沪」
    expect(normalizeQuoteCode('830799')).toBe('bj830799')
  })

  it('显式前缀/后缀原样保留（指数必须写前缀）', () => {
    expect(normalizeQuoteCode('sh000001')).toBe('sh000001')
    expect(normalizeQuoteCode('SH600309')).toBe('sh600309')
    expect(normalizeQuoteCode('600309.SH')).toBe('sh600309')
    expect(normalizeQuoteCode('  sz002470 ')).toBe('sz002470')
  })

  it('非法输入返回 null', () => {
    for (const bad of ['', '  ', 'abc', '6003090', 'sh60030', '300750.XX']) {
      expect(normalizeQuoteCode(bad)).toBeNull()
    }
  })
})

describe('批量代码解析', () => {
  it('支持空格/中英文逗号分隔、去重保序', () => {
    const r = parseQuoteCodes('600309，sz000001、600309  300750')
    expect(r.codes).toEqual(['sh600309', 'sz000001', 'sz300750'])
    expect(r.invalid).toEqual([])
  })

  it('非法项单独列出，不拖垮整批', () => {
    const r = parseQuoteCodes('600309,abc,000001')
    expect(r.codes).toEqual(['sh600309', 'sz000001'])
    expect(r.invalid).toEqual(['abc'])
  })

  it('单次上限 20 只', () => {
    const many = Array.from({ length: MAX_QUOTE_CODES + 5 }, (_, i) => String(600000 + i))
    expect(parseQuoteCodes(many).codes).toHaveLength(MAX_QUOTE_CODES)
  })
})

describe('gtimg 解析（与 content-hub 同字段索引）', () => {
  it('三只标的都能解出代码与名称', () => {
    const quotes = parseGtimgQuotes(GTIMG)
    expect(quotes.map((q) => [q.code, q.name])).toEqual([
      ['sh600309', '万华化学'],
      ['sz000001', '平安银行'],
      ['bj920002', '万达轴承'],
    ])
  })

  it('价格/涨跌/估值/市值/成交额口径正确', () => {
    const q = parseGtimgQuotes(GTIMG)[0]
    expect(q.price).toBe(69.9)
    expect(q.prevClose).toBe(69.94)
    expect(q.change).toBe(-0.04)
    expect(q.changePct).toBe(-0.06)
    expect(q.high).toBe(70.56)
    expect(q.low).toBe(69.36)
    expect(q.peTtm).toBe(11.5)
    expect(q.pb).toBe(1.88)
    expect(q.volumeRatio).toBe(0.69)
    expect(q.turnoverRate).toBe(0.56)
    expect(q.totalMarketCapYi).toBe(2188.2)
    expect(q.amountYi).toBe(12.3) // 123029 万元 → 12.3 亿
    expect(q.volume).toBe(175400)
  })

  it('交易日从 14 位时间戳里取，as_of 与交易日是两件事', () => {
    const q = parseGtimgQuotes(GTIMG)[0]
    expect(q.tradeDate).toBe('2026-12-10')
    expect(parseTradeDate('20261210153558')).toBe('2026-12-10')
    expect(parseTradeDate('2026-12-10')).toBe('2026-12-10')
    expect(parseTradeDate('bad')).toBeNull()
  })

  it('gtimg 没有的字段一律 null（不许凭空补 0）', () => {
    const q = parseGtimgQuotes(GTIMG)[0]
    expect(q.high52w).toBeNull()
    expect(q.chg5d).toBeNull()
  })

  it('空报文/噪声不抛异常', () => {
    expect(parseGtimgQuotes('')).toEqual([])
    expect(parseGtimgQuotes('v_sh600309=""')).toEqual([])
    expect(parseGtimgQuotes('hello world')).toEqual([])
  })
})

describe('westock CLI 解析（按表头名取值）', () => {
  it('个股：含 52 周高低与 5/20/60 日涨幅', () => {
    const [q] = parseWestockTable(WESTOK_STOCK)
    expect(q.code).toBe('sh600309')
    expect(q.name).toBe('万华化学')
    expect(q.price).toBe(69.9)
    expect(q.changePct).toBe(-0.06)
    expect(q.high52w).toBe(94.94)
    expect(q.low52w).toBe(64.2)
    expect(q.chg5d).toBe(1.36)
    expect(q.chg10d).toBe(2.54)
    expect(q.chg20d).toBe(1.42)
    expect(q.chg60d).toBe(-10.45)
    expect(q.peFwd).toBe(10.48)
    expect(q.totalMarketCapYi).toBe(2188.2)
    expect(q.amountYi).toBe(12.3) // 1230292992 元 → 12.3 亿
  })

  it('指数行也能解（空列不错位）', () => {
    const [q] = parseWestockTable(WESTOK_INDEX)
    expect(q.code).toBe('sh000001')
    expect(q.name).toBe('上证指数')
    expect(q.price).toBe(3652.71)
    expect(q.prevClose).toBe(3635.07)
    expect(q.high).toBe(3679.27)
    expect(q.low).toBe(3628.2)
  })

  it('CLI 增删列不会错位（表头驱动解析的核心价值）', () => {
    const lines = WESTOK_STOCK.split('\n')
    const header = lines[0].split('|').map((c) => c.trim())
    const dropIdx = header.indexOf('price_currency') // 首元素是空串，故下标与 cells 对齐
    const strip = (line: string): string => {
      const cells = line.split('|')
      cells.splice(dropIdx, 1)
      return cells.join('|')
    }
    const shrunk = lines.map(strip).join('\n')
    const [q] = parseWestockTable(shrunk)
    expect(q.price).toBe(69.9)
    expect(q.turnoverRate).toBe(0.56)
  })

  it('表头缺失或缺列时返回空，而不是瞎猜', () => {
    expect(parseWestockTable('')).toEqual([])
    expect(parseWestockTable('| foo | bar |\n|---|---|\n| 1 | 2 |')).toEqual([])
  })
})

describe('数据时效与摘要', () => {
  it('交易日不是今天就算 stale', () => {
    expect(isQuoteStale({ tradeDate: '2026-12-10' }, '2026-12-10T15:00:00+08:00')).toBe(false)
    expect(isQuoteStale({ tradeDate: '2026-12-09' }, '2026-12-10T15:00:00+08:00')).toBe(true)
    expect(isQuoteStale({ tradeDate: null }, '2026-12-10')).toBe(true)
  })

  it('一行摘要包含名称/代码/价格/涨跌幅/估值', () => {
    const line = formatQuoteLine(parseGtimgQuotes(GTIMG)[0])
    expect(line).toContain('万华化学（sh600309）')
    expect(line).toContain('69.90')
    expect(line).toContain('-0.06%')
    expect(line).toContain('PE(TTM) 11.50')
    expect(line).toContain('总市值 2188 亿')
  })

  it('来源标签人话可读（UI 与审计共用）', () => {
    expect(QUOTE_SOURCE_LABEL['qt-gtimg']).toContain('腾讯')
    expect(QUOTE_SOURCE_LABEL['westock-cli']).toContain('自选股')
  })
})
