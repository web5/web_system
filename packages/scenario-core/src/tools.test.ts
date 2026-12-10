import { describe, expect, it } from 'vitest'
import { createToolRegistry, describeTool, nowIso, type ToolSpec } from './tools'

const echo: ToolSpec = {
  name: 'echo',
  title: '回显',
  description: '测试用',
  risk: 'low',
  inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  run: async (input) => {
    const text = (input as { text?: unknown }).text
    if (typeof text !== 'string') return { ok: false, error: 'text 必须是字符串', as_of: nowIso() }
    return { ok: true, data: { text }, as_of: nowIso() }
  },
}

describe('工具注册表契约', () => {
  it('注册后可 list / has / riskOf', () => {
    const reg = createToolRegistry([echo])
    expect(reg.has('echo')).toBe(true)
    expect(reg.riskOf('echo')).toBe('low')
    expect(reg.list()).toHaveLength(1)
    expect(describeTool(echo).inputSchema).toMatchObject({ type: 'object' })
  })

  it('重名注册必须抛错（防静默覆盖）', () => {
    expect(() => createToolRegistry([echo, echo])).toThrow(/重复注册/)
  })

  it('未知工具返回失败结果而不是抛异常', async () => {
    const reg = createToolRegistry([echo])
    const r = await reg.run('nope', {})
    expect(r.ok).toBe(false)
    expect(r.error).toContain('未注册')
    expect(r.as_of).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })

  it('工具内部抛错被收敛为失败结果', async () => {
    const boom: ToolSpec = {
      name: 'boom',
      title: '炸',
      description: '测试用',
      risk: 'high',
      inputSchema: { type: 'object' },
      run: async () => {
        throw new Error('内部错误')
      },
    }
    const r = await createToolRegistry([boom]).run('boom', {})
    expect(r).toMatchObject({ ok: false, error: '内部错误' })
  })
})
