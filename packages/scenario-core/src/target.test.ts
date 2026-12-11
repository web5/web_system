import { describe, expect, it } from 'vitest'
import { pathCandidates } from './target'

const paths = (r: string): string[] => pathCandidates(r).map((c) => c.path)

describe('路径 / 尾随指令拆分', () => {
  it('纯路径：first 候选就是整段且无 tail', () => {
    const [first] = pathCandidates('/Users/x/a.md')
    expect(first).toEqual({ path: '/Users/x/a.md', tail: '' })
  })

  it('路径含空格 + 尾随指令：前缀候选里必须出现完整路径', () => {
    const r = '/Users/x/电梯里的第_13_层-成本核算 (1).md 分析下这个文件'
    const picked = pathCandidates(r).find((c) => c.path === '/Users/x/电梯里的第_13_层-成本核算 (1).md')
    expect(picked).toBeDefined()
    expect(picked?.tail).toBe('分析下这个文件')
  })

  it('引号包裹的路径优先，tail 取引号之后', () => {
    const r = '"/Users/x/成本 核算.md" 帮我总结'
    expect(pathCandidates(r)[0]).toEqual({ path: '/Users/x/成本 核算.md', tail: '帮我总结' })
  })

  it('只有一句人话（没有路径）也不崩，至少给得出整段候选', () => {
    expect(paths('分析下这个文件')).toContain('分析下这个文件')
  })

  it('空输入返回空数组', () => {
    expect(pathCandidates('   ')).toEqual([])
  })

  it('候选不重复', () => {
    const list = pathCandidates('a b c')
    const keys = list.map((c) => `${c.path}|${c.tail}`)
    expect(new Set(keys).size).toBe(keys.length)
  })
})
