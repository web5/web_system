import { describe, expect, it } from 'vitest'
import { buildArticleBundle, bundleDirName, evidenceFromToolResult, evidenceToHtml } from './articleBundle'

const AT = '2026-12-10T16:50:00+08:00'

describe('bundle 目录名', () => {
  it('日期 + 任务 slug + 时分（路径安全）', () => {
    expect(bundleDirName('平准基金方向研判', AT)).toBe('2026-12-10-平准基金方向研判-1650')
    expect(bundleDirName('石油/化工:定价权?', AT)).toBe('2026-12-10-石油-化工-定价权-1650')
    expect(bundleDirName('   ', AT)).toBe('2026-12-10-untitled-1650')
  })

  it('超长任务名截断到 40 字，不留首尾短横', () => {
    const name = bundleDirName('甲'.repeat(60), AT)
    expect(name.endsWith('-1650')).toBe(true)
    // 形如 2026-12-10-<slug>-1650：取日期后、时间前的那段
    const slug = name.replace(/^2026-12-10-/, '').replace(/-1650$/, '')
    expect(slug.length).toBe(40)
  })
})

describe('文章骨架（七步循环的判断/交付段）', () => {
  it('含结论/证据/假设/失效条件/风险/引用五段', () => {
    const b = buildArticleBundle({ task: '万华化学三季报', createdAt: AT })
    for (const section of ['## 一、结论', '## 二、证据', '## 三、逻辑', '### 失效条件', '## 四、风险提示', '## 五、引用与数据来源']) {
      expect(b.draft).toContain(section)
    }
    expect(b.draft).toContain('# 万华化学三季报')
    expect(b.draft).toContain('不构成投资建议')
  })

  it('没有取证时明确写「还没有取证」，而不是留空让人误判', () => {
    const b = buildArticleBundle({ task: 't', createdAt: AT })
    expect(b.draft).toContain('还没有取证')
    expect(b.manifest.compliance.sources_cited).toBe(false)
  })

  it('注入证据：带来源/数据时间/as_of，且原文不改写', () => {
    const b = buildArticleBundle({
      task: '万华 13 关卡',
      createdAt: AT,
      evidence: [
        { kind: 'quote', summary: '万华化学（sh600309） · 69.90 · -0.06%', source: '腾讯自选股(westock)', asOf: '2026-12-10T08:30:00Z', dataTime: '2026-12-10' },
        { kind: 'fundflow', summary: 'S3 +0.35 亿 · S5 -2.59 亿', source: '腾讯自选股(westock)', asOf: '2026-12-10T08:31:00Z', dataTime: '2026-12-10' },
        { kind: 'search', summary: '研报里的一段话', source: '本地索引', asOf: '2026-12-10T08:32:00Z', locator: '/Users/x/研报.md#L5-L7' },
      ],
    })
    expect(b.draft).toContain('**[行情]** 万华化学（sh600309） · 69.90 · -0.06%')
    expect(b.draft).toContain('来源：腾讯自选股(westock)，数据时间 2026-12-10；as_of 2026-12-10T08:30:00Z')
    expect(b.draft).toContain('/Users/x/研报.md#L5-L7')
    expect(b.draft).toContain('1. 研报里的一段话')
  })

  it('manifest 记录来源清单与合规位', () => {
    const b = buildArticleBundle({
      task: 't',
      createdAt: AT,
      model: 'deepseek-v4-pro',
      evidence: [{ kind: 'search', summary: 's', source: '本地索引', asOf: '2026-12-10T08:32:00Z', locator: '/a.md#L1-L2' }],
    })
    expect(b.manifest.bundle_id).toBe('2026-12-10-t-1650')
    expect(b.manifest.model).toBe('deepseek-v4-pro')
    expect(b.manifest.files).toEqual(['manifest.json', '04-article/draft-v1.md'])
    expect(b.manifest.sources[0]).toMatchObject({ kind: 'search', locator: '/a.md#L1-L2' })
    expect(b.manifest.compliance).toEqual({ disclaimer: true, no_advice: true, sources_cited: true })
  })
})

describe('工具结果 → 证据', () => {
  it('行情：取 summary 首行 + 数据日', () => {
    const e = evidenceFromToolResult(
      'data.quote',
      { summary: '万华化学（sh600309） · 69.90\n来源：…', sourceLabel: '腾讯自选股(westock)', asOf: 'A', tradeDate: '2026-12-10' },
      'fallback',
    )
    expect(e).toMatchObject({ kind: 'quote', summary: '万华化学（sh600309） · 69.90', dataTime: '2026-12-10', asOf: 'A' })
  })

  it('公告：数据时间取最新一条发布时间', () => {
    const e = evidenceFromToolResult(
      'data.announcement',
      { summary: '信源 · 最近 3 条公告', sourceLabel: '腾讯自选股', asOf: 'A', items: [{ publishedAt: '2026-11-24 17:22:37' }] },
      'f',
    )
    expect(e).toMatchObject({ kind: 'announcement', dataTime: '2026-11-24 17:22:37' })
  })

  it('检索：带引用坐标', () => {
    const e = evidenceFromToolResult(
      'kb.search',
      { summary: 'hits', asOf: 'A', hits: [{ citation: { locator: '/a.md#L1-L2' } }] },
      'f',
    )
    expect(e).toMatchObject({ kind: 'search', locator: '/a.md#L1-L2' })
  })

  it('无 summary 时不产证据（不编）', () => {
    expect(evidenceFromToolResult('data.quote', {}, 'f')).toBeNull()
    expect(evidenceFromToolResult('data.quote', null, 'f')).toBeNull()
  })
})

describe('证据 HTML（插入 Tiptap）', () => {
  it('blockquote 含正文与来源，且转义尖括号', () => {
    const html = evidenceToHtml({
      kind: 'quote',
      summary: '<script>alert(1)</script>',
      source: '腾讯',
      asOf: 'A',
      dataTime: '2026-12-10',
    })
    expect(html).toContain('<blockquote>')
    expect(html).toContain('&lt;script&gt;')
    expect(html).not.toContain('<script>')
    expect(html).toContain('数据时间 2026-12-10')
  })
})
