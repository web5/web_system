import { describe, expect, it } from 'vitest';
import { aggregateSeats, formatLhbSummary, parseWestockLhb } from './lhb';

const RANGE_OUTPUT = `[Batch] 状态: success | 总数: 1 | 成功: 1 | 失败: 0


📊 龙虎榜区间成交统计（共 3 条上榜记录）

| date | name | NetBuy | Reason | TotalBuy | TotalSell | changePct | closePrice | symbol |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-12-08 | 电科网安 | 86365198.02 | 日涨幅偏离值达7% | 429498276.14 | 343133078.12 |  | 20.46 | sz002268 |
| 2026-12-09 | 电科网安 | 115481985.13 | 日涨幅偏离值达7% | 570981741.87 | 455499756.74 |  | 22.51 | sz002268 |
| 2026-12-09 | 电科网安 | 440419537.00 | 连续三个交易日内，涨幅偏离值累计达20% | 1437757419.54 | 997337882.54 |  | 22.51 | sz002268 |

**营业部买卖明细**

| date | Buy | HotMoneyTags | Name | Rank | RankType | Reason | Sell | symbol |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-12-08 | 95685447.40 |  | 机构专用 | 2 | 买入营业部排行榜 | 日涨幅偏离值达7% | 42504344.00 | sz002268 |
| 2026-12-08 | 95685447.40 |  | 机构专用 | 4 | 卖出营业部排行榜 | 日涨幅偏离值达7% | 42504344.00 | sz002268 |
| 2026-12-08 | 96939420.14 |  | 深股通专用 | 1 | 买入营业部排行榜 | 日涨幅偏离值达7% | 115864014.67 | sz002268 |
`;

const DATE_OUTPUT = `| date | code | name | NetBuy | Reason | TotalBuy | TotalSell | changePct | closePrice |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-12-09 | sz002268 | 电科网安 | 115481985.13 | 日涨幅偏离值达7% | 570981741.87 | 455499756.74 |  | 22.51 |
`;

describe('龙虎榜解析（区间模式 / 当日模式）', () => {
  it('区间模式：声明条数 + 每条记录（同一天多原因原样保留）', () => {
    const parse = parseWestockLhb(RANGE_OUTPUT);
    expect(parse.declaredCount).toBe(3);
    expect(parse.empty).toBe(false);
    expect(parse.records).toHaveLength(3);
    expect(parse.records[0]?.code).toBe('sz002268');
    expect(parse.records[0]?.close).toBe(20.46);
    expect(parse.records[0]?.netBuyYuan).toBeCloseTo(86365198.02, 2);
    expect(parse.records.filter((r) => r.date === '2026-12-09')).toHaveLength(2);
  });

  it('当日模式表头用 code（不是 symbol），同样能取到', () => {
    const parse = parseWestockLhb(DATE_OUTPUT);
    expect(parse.records).toHaveLength(1);
    expect(parse.records[0]?.code).toBe('sz002268');
    expect(parse.records[0]?.reason).toContain('7%');
  });

  it('席位明细按 date+name+reason 去重（买卖榜各一次不算两笔）', () => {
    const parse = parseWestockLhb(RANGE_OUTPUT);
    expect(parse.seats).toHaveLength(2);
    expect(parse.seats.map((s) => s.name)).toEqual(['机构专用', '深股通专用']);
  });

  it('「未上龙虎榜」是空结果，不是解析失败', () => {
    const parse = parseWestockLhb('区间内未上龙虎榜');
    expect(parse.empty).toBe(true);
    expect(parse.records).toEqual([]);
    expect(formatLhbSummary('sh600519', parse)).toContain('未上龙虎榜');
  });
});

describe('席位聚合', () => {
  it('按席位求和并换算亿元；买入排行在前', () => {
    const parse = parseWestockLhb(RANGE_OUTPUT);
    const agg = aggregateSeats(parse.seats);
    expect(agg[0]?.name).toBe('深股通专用');
    expect(agg[0]?.buyYi).toBeCloseTo(0.97, 2);
    expect(agg[0]?.sellYi).toBeCloseTo(1.16, 2);
    expect(agg[0]?.netYi).toBeCloseTo(-0.19, 2);
    const inst = agg.find((a) => a.name === '机构专用');
    expect(inst?.appearances).toBe(1);
    expect(inst?.buyYi).toBeCloseTo(0.96, 2);
  });

  it('空输入返回空数组（不崩）', () => {
    expect(aggregateSeats([])).toEqual([]);
  });
});

describe('摘要口径', () => {
  it('显式写「同日多原因不可相加」，并给席位前列', () => {
    const text = formatLhbSummary('sz002268', parseWestockLhb(RANGE_OUTPUT));
    expect(text).toContain('电科网安（sz002268）');
    expect(text).toContain('不可相加');
    expect(text).toContain('净买 +4.4 亿');
    expect(text).toContain('席位买入前列');
  });
});
