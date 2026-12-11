import { describe, expect, it } from 'vitest'
import { chunkText, profileForExt } from './chunk'

/** 引用坐标可回读的唯一判据：块的 text 必须等于原文对应区间 */
function assertExactSlices(source: string, chunks: ReturnType<typeof chunkText>): void {
  for (const c of chunks) {
    expect(source.slice(c.charStart, c.charEnd)).toBe(c.text)
  }
}

describe('分块：Markdown', () => {
  const md = [
    '# 年报',
    '',
    '## 3 财务摘要',
    '',
    '净息差 1.83%，同比下降 12bp。',
    '',
    '手续费收入 12.4 亿，占比 18%。',
    '',
    '## 4 风险提示',
    '',
    '不良率 1.12%。',
  ].join('\n')

  it('标题进 headingPath，正文成块', () => {
    const chunks = chunkText(md, { profile: 'markdown' })
    expect(chunks.length).toBeGreaterThan(0)
    const fin = chunks.find((c) => c.text.includes('净息差'))
    expect(fin?.headingPath).toBe('年报 / 3 财务摘要')
    const risk = chunks.find((c) => c.text.includes('不良率'))
    expect(risk?.headingPath).toBe('年报 / 4 风险提示')
  })

  it('每块都是原文精确切片（引用能回读）', () => {
    assertExactSlices(md, chunkText(md, { profile: 'markdown' }))
  })

  it('行号 1-based 且覆盖到命中行', () => {
    const chunks = chunkText(md, { profile: 'markdown' })
    const fin = chunks.find((c) => c.text.includes('净息差 1.83%'))
    expect(fin?.lineStart).toBe(5)
    expect(fin?.lineEnd).toBe(7)
  })

  it('ordinal 从 0 单调递增', () => {
    const chunks = chunkText(md, { profile: 'markdown' })
    expect(chunks.map((c) => c.ordinal)).toEqual(chunks.map((_, i) => i))
  })

  it('空文件不产生块', () => {
    expect(chunkText('   \n\n  ', { profile: 'markdown' })).toEqual([])
  })
})

describe('分块：超长块硬切 + 重叠', () => {
  const long = '甲'.repeat(3000)

  it('每块不超过 maxChars，且首尾坐标连续可回读', () => {
    const chunks = chunkText(long, { profile: 'plain', maxChars: 500, overlapChars: 50 })
    expect(chunks.length).toBeGreaterThan(1)
    for (const c of chunks) {
      expect(c.text.length).toBeLessThanOrEqual(500)
    }
    assertExactSlices(long, chunks)
  })

  it('相邻块有重叠（上下文不被切断）', () => {
    const chunks = chunkText(long, { profile: 'plain', maxChars: 500, overlapChars: 50 })
    expect(chunks[0].charEnd - chunks[1].charStart).toBe(50)
  })

  it('最后一块正好盖到文件末尾（不漏尾）', () => {
    const chunks = chunkText(long, { profile: 'plain', maxChars: 500, overlapChars: 50 })
    expect(chunks[chunks.length - 1].charEnd).toBe(long.length)
  })
})

describe('分块：CSV 按行（行不跨块合并）', () => {
  const csv = ['sheet,科目,金额', '利润表,净利息收入,1200', '利润表,手续费收入,300', '资产负债表,总资产,98000'].join('\n')

  it('kind=row，且每个块都含完整行', () => {
    const chunks = chunkText(csv, { profile: 'rows', maxChars: 60 })
    expect(chunks.every((c) => c.kind === 'row')).toBe(true)
    for (const c of chunks) {
      for (const line of c.text.split('\n')) {
        expect(csv.split('\n')).toContain(line)
      }
    }
    assertExactSlices(csv, chunks)
  })

  it('按扩展名挑档位', () => {
    expect(profileForExt('.CSV')).toBe('rows')
    expect(profileForExt('md')).toBe('markdown')
    expect(profileForExt('.txt')).toBe('plain')
  })
})
