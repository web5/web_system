import { describe, expect, it } from 'vitest'
import { computeFlowStats, evaluateFlowGate, formatFundFlowSummary, parseWestockFundFlow, type FundFlowDay } from './fundflow'

/** 真实 CLI 输出（2026-12-10 16:2x，`westock fund flow sh600309 --start 2026-11-25 --end 2026-12-10`） */
const CLIP = `| code | date | MainNetFlow | JumboNetFlow | BlockNetFlow | MidNetFlow | SmallNetFlow | MainInFlow | MainOutFlow | RetailInFlow | RetailOutFlow | ClosePrice | EndDate | SecuCode |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| sh600309 | 2026-11-25 | 28499991.60 | 16252585.32 | 12247406.28 | -59810684.61 | 31310693.01 | 546709123.42 | 518209131.82 | 952310624.71 | 980810616.31 | 67.86 | 2026-11-25 | sh600309 |
| sh600309 | 2026-12-04 | -281387696.25 | -265036730.73 | -16350965.52 | 110529536.87 | 170858159.38 | 880229787.43 | 1161617483.68 | 1441827259.00 | 1160439562.75 | 66.91 | 2026-12-04 | sh600309 |
| sh600309 | 2026-12-10 | -65806649 | -19110660 | -46695989 | 2472894 | 63333756 | 374185829 | 439992478 | 856764223 | 790957574 | 69.90 | 2026-12-10 | sh600309 |`

function series(mains亿元: number[], startDay = 1): FundFlowDay[] {
  // 生成连续交易日（日期只用于排序，不校验真实日历）
  return mains亿元.map((yi, i) => ({
    date: `2026-11-${String(startDay + i).padStart(2, '0')}`,
    mainNetFlow: Math.round(yi * 1e8),
    jumboNetFlow: null,
    blockNetFlow: null,
    midNetFlow: null,
    smallNetFlow: null,
    close: 70,
  }))
}

describe('资金流解析（表头驱动）', () => {
  it('解出日期/主力净流入/分层/收盘，按日期升序', () => {
    const days = parseWestockFundFlow(CLIP)
    expect(days).toHaveLength(3)
    expect(days.map((d) => d.date)).toEqual(['2026-11-25', '2026-12-04', '2026-12-10'])
    expect(days[0].mainNetFlow).toBeCloseTo(28499991.6, 1)
    expect(days[1].mainNetFlow).toBeCloseTo(-281387696.25, 1)
    expect(days[2].jumboNetFlow).toBe(-19110660)
    expect(days[2].smallNetFlow).toBe(63333756)
    expect(days[2].close).toBe(69.9)
  })

  it('列被增删也不错位（表头驱动）', () => {
    const lines = CLIP.split('\n')
    const header = lines[0].split('|').map((c) => c.trim())
    const dropIdx = header.indexOf('SecuCode')
    const strip = (line: string): string => {
      const cells = line.split('|')
      cells.splice(dropIdx, 1)
      return cells.join('|')
    }
    const days = parseWestockFundFlow(lines.map(strip).join('\n'))
    expect(days).toHaveLength(3)
    expect(days[2].mainNetFlow).toBe(-65806649)
  })

  it('空/噪声报文返回空数组', () => {
    expect(parseWestockFundFlow('')).toEqual([])
    expect(parseWestockFundFlow('| foo | bar |\n|---|---|\n| 1 | 2 |')).toEqual([])
  })
})

describe('多周期累计（单位亿元）', () => {
  it('S3/S5/S10/S20 = 最近 N 日主力净流入之和，日均同期', () => {
    const days = series([1, -0.5, 2, 0, 3, 1, -1, 0.5, 2, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1])
    const { stats } = computeFlowStats(days)
    const s3 = stats.find((s) => s.window === 3)
    expect(s3?.sumYi).toBeCloseTo(3, 2) // 最后三天各 1 亿
    expect(s3?.avgYi).toBeCloseTo(1, 2)
    const s20 = stats.find((s) => s.window === 20)
    const total = days.reduce((s, d) => s + d.mainNetFlow, 0)
    expect(s20?.sumYi).toBeCloseTo(Math.round((total / 1e8) * 100) / 100, 2)
  })

  it('不足 20 日时按实际天数算并给 warning（不拿更早数据凑）', () => {
    const { stats, warnings } = computeFlowStats(series([1, 2, 3]))
    expect(stats.find((s) => s.window === 20)?.sumYi).toBeCloseTo(6, 2)
    expect(warnings.some((w) => w.includes('不足 20 日'))).toBe(true)
  })
})

describe('13 关卡判定（文档两级规则）', () => {
  it('数据不足 20 日 → 不通过且标明「无法判定」', () => {
    const r = evaluateFlowGate(series([1, 2, 3]))
    expect(r.gate.passed).toBe(false)
    expect(r.gate.grade).toBeNull()
    expect(r.gate.conclusion).toContain('数据不足')
  })

  it('A 级：四周期全正 + Acc≥1.5', () => {
    // 前 17 天每天 0.2 亿，最后 3 天每天 2 亿 → A3=2, A20≈0.47, Acc≈4.3
    const days = series([...Array(17).fill(0.2), 2, 2, 2])
    const r = evaluateFlowGate(days)
    expect(r.gate.passed).toBe(true)
    expect(r.gate.grade).toBe('A')
    expect(r.acc).toBeGreaterThanOrEqual(1.5)
  })

  it('B 级：四周期全正且 0.5≤Acc<1.5', () => {
    // 20 天全部 1 亿 → A3=A20=1, Acc=1
    const r = evaluateFlowGate(series(Array(20).fill(1)))
    expect(r.gate.grade).toBe('B')
    expect(r.gate.passed).toBe(true)
  })

  it('C 级：四周期全正但 Acc<0.5（减速）', () => {
    // 前 17 天各 3 亿，最后 3 天各 0.2 亿 → A3=0.2, A20≈2.58, Acc≈0.08
    const r = evaluateFlowGate(series([...Array(17).fill(3), 0.2, 0.2, 0.2]))
    expect(r.gate.grade).toBe('C')
    expect(r.gate.passed).toBe(false) // C 只观察，不推荐
  })

  it('D 级：S3/S5 为正但 S10 为负（长短背离，且不触发否决）', () => {
    // 早期大幅流入撑住 S20，中期流出把 S10 打负，最近 3 日回流为正
    // S20 = 50 -5 -15 +5 = +35；S10 = -15 +5 = -10；S5 = +5；S3 = +3
    const r = evaluateFlowGate(
      series([10, 10, 10, 10, 10, -1, -1, -1, -1, -1, -3, -3, -3, -3, -3, 1, 1, 1, 1, 1]),
    )
    expect(r.gate.veto).toEqual([])
    expect(r.gate.grade).toBe('D')
    expect(r.gate.conclusion).toContain('长短背离')
  })

  it('一票否决：S3<0 / S5<0 / (S20<0 且 S3>0) 三种', () => {
    const s3neg = evaluateFlowGate(series([...Array(17).fill(1), -1, -1, -1]))
    expect(s3neg.gate.passed).toBe(false)
    expect(s3neg.gate.veto.join()).toContain('S3=')

    const s5neg = evaluateFlowGate(series([...Array(15).fill(2), -1, -1, -1, -1, -1]))
    expect(s5neg.gate.veto.some((v) => v.includes('S5='))).toBe(true)

    // 20 日整体为负、最近 3 日为正 → 反弹非反转
    const rebound = evaluateFlowGate(series([...Array(17).fill(-2), 3, 3, 3]))
    expect(rebound.gate.passed).toBe(false)
    expect(rebound.gate.veto.some((v) => v.includes('反弹非反转'))).toBe(true)
  })

  it('A20=0 时不编造 Acc', () => {
    const r = evaluateFlowGate(series(Array(20).fill(0)))
    expect(r.acc).toBeNull()
  })
})

describe('摘要', () => {
  it('包含四周期、Acc 与结论', () => {
    const r = evaluateFlowGate(series(Array(20).fill(1)))
    const text = formatFundFlowSummary('sh600309', '万华化学', r)
    expect(text).toContain('万华化学（sh600309）')
    expect(text).toContain('S3 +3.00 亿')
    expect(text).toContain('S20 +20.00 亿')
    expect(text).toContain('Acc 1')
    expect(text).toContain('B · 温和吸筹')
  })
})
