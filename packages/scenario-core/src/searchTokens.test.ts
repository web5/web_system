import { describe, expect, it } from 'vitest'
import { findTerms, planQuery, tokenize, tokensForIndex } from './searchTokens'

describe('检索分词（中文 bigram）', () => {
  it('中文连续段切成重叠二元组', () => {
    expect(tokenize('净息差')).toEqual(['净息', '息差'])
    expect(tokenize('平安银行')).toEqual(['平安', '安银', '银行'])
  })

  it('单字中文保留（否则单字查询永远打不中）', () => {
    expect(tokenize('房')).toEqual(['房'])
    expect(tokenize('房租')).toEqual(['房租'])
  })

  it('拉丁/数字按词切且小写化', () => {
    expect(tokenize('ROE 3.2%')).toEqual(['roe', '3', '2'])
    expect(tokenize('PB=0.8')).toEqual(['pb', '0', '8'])
  })

  it('中英混排：数字段在中文前断开，不产生「4年」这种跨 script 的 bigram', () => {
    const t = tokenize('2024年净息差3.2%')
    expect(t).toContain('2024')
    expect(t).toContain('净息')
    expect(t).toContain('息差')
    // 数字与汉字相邻时按边界切开；汉字之间才是 bigram
    expect(t).not.toContain('4年')
    expect(t).not.toContain('差3')
  })

  it('标点/空行只做分隔符，不产生空 token', () => {
    expect(tokenize('  ，。！ \n\n ')).toEqual([])
    expect(tokensForIndex('甲，乙')).toBe('甲 乙')
  })

  it('超长拉丁串截断到 40 字，避免单个 token 吃掉整段', () => {
    const long = 'a'.repeat(200)
    expect(tokenize(long)[0]).toHaveLength(40)
  })
})

describe('查询计划（FTS5 MATCH）', () => {
  it('多词用 OR 连接，每个 token 加引号（防 FTS 语法注入）', () => {
    const plan = planQuery('平安银行 净息差')
    expect(plan.tokens).toEqual(['平安', '安银', '银行', '净息', '息差'])
    expect(plan.match).toBe('"平安" OR "安银" OR "银行" OR "净息" OR "息差"')
  })

  it('重复 token 去重保序', () => {
    expect(planQuery('息差 息差').tokens).toEqual(['息差'])
  })

  it('单词 CJK 查询进 singleChars（bigram 索引搜不到，需 LIKE 兜底）', () => {
    const plan = planQuery('房')
    expect(plan.match).toBe('')
    expect(plan.singleChars).toEqual(['房'])
  })

  it('双引号被转义，不会破坏 MATCH 表达式', () => {
    expect(planQuery('他说"净息差"').match).not.toMatch(/""\s*$/)
  })

  it('空查询返回空计划', () => {
    expect(planQuery('   ')).toEqual({ tokens: [], match: '', singleChars: [] })
  })
})

describe('命中解释', () => {
  it('只回报真正出现在原文里的 token', () => {
    expect(findTerms('第一章 净息差 1.83%', ['净息', '毛利', '1'])).toEqual(['净息', '1'])
  })

  it('大小写不敏感', () => {
    expect(findTerms('ROE 12%', ['roe'])).toEqual(['roe'])
  })
})
