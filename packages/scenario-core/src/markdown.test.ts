import { describe, expect, it } from 'vitest'
import { docJsonToMarkdown } from './markdown'

const doc = (content: unknown[]): unknown => ({ type: 'doc', content })
const para = (text: string): unknown => ({ type: 'paragraph', content: [{ type: 'text', text }] })
const heading = (level: number, text: string): unknown => ({ type: 'heading', attrs: { level }, content: [{ type: 'text', text }] })

describe('ProseMirror → Markdown', () => {
  it('标题保持 # 层级（getText 会压平，这正是要修的）', () => {
    const md = docJsonToMarkdown(doc([heading(1, '标题'), heading(3, '小节')]))
    expect(md.trim()).toBe('# 标题\n\n### 小节')
  })

  it('段落用空行分隔', () => {
    expect(docJsonToMarkdown(doc([para('第一段'), para('第二段')])).trim()).toBe('第一段\n\n第二段')
  })

  it('无序列表保持 - 前缀，嵌套缩进', () => {
    const md = docJsonToMarkdown(
      doc([
        {
          type: 'bulletList',
          content: [
            { type: 'listItem', content: [para('一')] },
            { type: 'listItem', content: [para('二')] },
          ],
        },
      ]),
    )
    expect(md.trim()).toBe('- 一\n- 二')
  })

  it('有序列表编号递增', () => {
    const md = docJsonToMarkdown(
      doc([
        {
          type: 'orderedList',
          content: [{ type: 'listItem', content: [para('甲')] }, { type: 'listItem', content: [para('乙')] }],
        },
      ]),
    )
    expect(md.trim()).toBe('1. 甲\n2. 乙')
  })

  it('引用块每行加 >（证据块插入后要能存回 markdown）', () => {
    const md = docJsonToMarkdown(doc([{ type: 'blockquote', content: [para('来源：腾讯自选股')] }]))
    expect(md.trim()).toBe('> 来源：腾讯自选股')
  })

  it('代码块包 ```', () => {
    const md = docJsonToMarkdown(doc([{ type: 'codeBlock', content: [{ type: 'text', text: 'const a = 1' }] }]))
    expect(md.trim()).toBe('```\nconst a = 1\n```')
  })

  it('空文档返回空串（不产生只剩空行的假文件）', () => {
    expect(docJsonToMarkdown(doc([para('')]))).toBe('')
    expect(docJsonToMarkdown(null)).toBe('')
  })

  it('未知节点退化成文本，不丢字', () => {
    const md = docJsonToMarkdown(doc([{ type: 'mystery', content: [{ type: 'text', text: '别丢我' }] }]))
    expect(md).toContain('别丢我')
  })

  it('表格序列化为管道表格（记忆账本/行情表不能丢）', () => {
    const cell = (text: string) => ({ type: 'tableCell', content: [para(text)] })
    const md = docJsonToMarkdown(
      doc([
        {
          type: 'table',
          content: [
            { type: 'tableRow', content: [cell('编号'), cell('内容')] },
            { type: 'tableRow', content: [cell('M1'), cell('先给结论')] },
          ],
        },
      ]),
    )
    expect(md).toContain('| 编号 | 内容 |')
    expect(md).toContain('| --- | --- |')
    expect(md).toContain('| M1 | 先给结论 |')
  })

  it('连续空行压成最多一个空行', () => {
    expect(docJsonToMarkdown(doc([para('a'), para(''), para(''), para('b')])).trim()).toBe('a\n\nb')
  })
})
