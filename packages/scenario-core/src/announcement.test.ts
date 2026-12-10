import { describe, expect, it } from 'vitest'
import {
  formatNoticeLine,
  formatNoticeSummary,
  parseWestockNoticeDetail,
  parseWestockNoticeList,
} from './announcement'

/** 真实输出（2026-12-10 16:3x，`westock notice list sh600309 --limit 5`） */
const LIST = `共 1786 条（第 1 页，每页 5 条，共 358 页）
| type | Ftranslate | id | newstype | symbol | time | title | update_time | url |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 0 | 0 | nos1225686083 | 01010503,010113,012305 | sh600309 | 2026-11-24 17:22:37 | 万华化学：万华化学宁波工业园MDI二期装置停产检修公告 | 2026-11-24 17:35:38 |  |
| 0 | 0 | nos1225670240 | 01010503,010113,012399 | sh600309 | 2026-11-13 15:47:25 | 万华化学：万华化学2026年第三季度业绩说明会公告 | 2026-11-13 15:54:33 |  |
| 0 | 0 | nos1225661003 | 01010503,010113,012307 | sh600309 | 2026-11-06 16:13:09 | 万华化学：万华化学关于持股5%以上股东部分股份解除质押公告 | 2026-11-06 16:43:16 |  |
`

/** 真实 detail 输出（同一公告） */
const DETAIL = `# 万华化学：万华化学宁波工业园MDI二期装置停产检修公告

日期: 2026-11-24 17:22:37

股票简称：万华化学 股票代码：600309 公告编号：临 2026-65 号
    万华化学集团股份有限公司
    宁波工业园 MDI 二期装置停产检修公告
    本公司董事会及全体董事保证本公告内容不存在任何虚假记载、误导性陈述或者重大遗漏。
`

describe('公告列表解析', () => {
  it('解出发布时间/标题/ID，并按发布时间倒序', () => {
    const items = parseWestockNoticeList(LIST)
    expect(items).toHaveLength(3)
    expect(items.map((i) => i.publishedAt)).toEqual([
      '2026-11-24 17:22:37',
      '2026-11-13 15:47:25',
      '2026-11-06 16:13:09',
    ])
    expect(items[0].id).toBe('nos1225686083')
    expect(items[0].title).toContain('停产检修公告')
  })

  it('发布时间与修订时间分开存（不许混用）', () => {
    const [first] = parseWestockNoticeList(LIST)
    expect(first.publishedAt).toBe('2026-11-24 17:22:37')
    expect(first.updatedAt).toBe('2026-11-24 17:35:38')
    expect(first.publishedAt).not.toBe(first.updatedAt)
  })

  it('乱序输入也按发布时间倒序输出', () => {
    const lines = LIST.split('\n')
    const table = lines.slice(1)
    const reordered = [table[0], table[1], table[3], table[2], table[4]].join('\n')
    const items = parseWestockNoticeList(reordered)
    expect(items[0].publishedAt > items[1].publishedAt).toBe(true)
  })

  it('列被增删不错位', () => {
    const lines = LIST.split('\n').slice(1)
    const header = lines[0].split('|').map((c) => c.trim())
    const dropIdx = header.indexOf('newstype')
    const strip = (line: string): string => {
      const cells = line.split('|')
      cells.splice(dropIdx, 1)
      return cells.join('|')
    }
    const items = parseWestockNoticeList(lines.map(strip).join('\n'))
    expect(items).toHaveLength(3)
    expect(items[0].title).toContain('停产检修')
  })

  it('空表/无公告返回空数组', () => {
    expect(parseWestockNoticeList('')).toEqual([])
    expect(parseWestockNoticeList('| foo | bar |\n|---|---|\n| 1 | 2 |')).toEqual([])
  })
})

describe('公告详情解析', () => {
  it('标题/发布时间/正文分开，正文去掉标题与日期行', () => {
    const d = parseWestockNoticeDetail(DETAIL, 'nos1225686083')
    expect(d.title).toContain('停产检修公告')
    expect(d.publishedAt).toBe('2026-11-24 17:22:37')
    expect(d.body).toContain('宁波工业园')
    expect(d.body.startsWith('#')).toBe(false)
    expect(d.body.includes('日期:')).toBe(false)
  })

  it('超长正文按上限截断并标记（原文不出本机的下限保护）', () => {
    const long = `# 标题\n\n日期: 2026-11-24 17:22:37\n\n${'甲'.repeat(200)}`
    const d = parseWestockNoticeDetail(long, 'x', 50)
    expect(d.truncated).toBe(true)
    expect(d.body.length).toBe(50)
    expect(d.bodyChars).toBe(200)
  })

  it('缺标题/日期的脏数据不崩', () => {
    const d = parseWestockNoticeDetail('随便一段话', 'x')
    expect(d.title).toBe('')
    expect(d.publishedAt).toBeNull()
    expect(d.body).toBe('随便一段话')
  })
})

describe('摘要', () => {
  it('一行含发布时间与标题；列表摘要带条数', () => {
    const items = parseWestockNoticeList(LIST)
    expect(formatNoticeLine(items[0])).toBe('2026-11-24 17:22:37 · 万华化学：万华化学宁波工业园MDI二期装置停产检修公告')
    const s = formatNoticeSummary('sh600309', items)
    expect(s).toContain('sh600309 最近 3 条公告')
    expect(s).toContain('按发布时间倒序')
    expect(formatNoticeSummary('sh600309', [])).toContain('暂无公告')
  })
})
