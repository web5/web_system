import { describe, expect, it } from 'vitest'
import { composeUserPrompt } from './prompt'

describe('模型 prompt 组装（指令 + 产物区上下文）', () => {
  it('产物区非空：带上全文并明确标注', () => {
    const r = composeUserPrompt({ instruction: '把这篇按 markdown 格式化', docSnapshot: '# 标题\n正文若干字，足够长到可以被带上。' })
    expect(r.docChars).toBeGreaterThan(0)
    expect(r.truncated).toBe(false)
    expect(r.prompt).toContain('当前产物区')
    expect(r.prompt).toContain('# 标题')
    expect(r.prompt).toContain('用户要求：把这篇按 markdown 格式化')
  })

  it('产物区是占位/空：不带上下文（避免把占位符当文章）', () => {
    for (const empty of ['', '   ', '短', '产物区（真源）：S1 只放占位文档，场景工作区改版在 S2。']) {
      const r = composeUserPrompt({ instruction: '写一段话', docSnapshot: empty })
      expect(r.docChars).toBe(0)
      expect(r.prompt).toBe('写一段话')
    }
  })

  it('超长：截断并显式告知（模型与用户都要知道不完整）', () => {
    const long = '甲'.repeat(5000)
    const r = composeUserPrompt({ instruction: '总结', docSnapshot: long, docLimit: 1000 })
    expect(r.truncated).toBe(true)
    expect(r.docChars).toBe(1000)
    expect(r.prompt).toContain('已截断')
    expect(r.prompt).toContain('原文 5000 字')
  })

  it('指令为空时也不崩（只回上下文）', () => {
    const r = composeUserPrompt({ instruction: '   ', docSnapshot: '一段足够长的产物内容，用来测试边界。' })
    expect(r.prompt).toContain('用户要求：')
  })
})
