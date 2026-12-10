import { describe, expect, it } from 'vitest'
import { BUILTIN_PACKS, getBuiltinPack, validatePack } from './pack'

const base = {
  id: 'stock-research',
  name: '股票投研',
  version: '0.1.0',
  tools: ['file.read'],
}

describe('场景包校验', () => {
  it('最小合法包通过', () => {
    const r = validatePack(base)
    expect(r.ok).toBe(true)
    expect(r.errors).toEqual([])
    expect(r.pack?.tools).toEqual(['file.read'])
  })

  it('非法 id / version 必须报 error', () => {
    const r = validatePack({ ...base, id: 'Stock_Research', version: 'v1' })
    expect(r.ok).toBe(false)
    expect(r.errors.join()).toContain('id')
    expect(r.errors.join()).toContain('version')
  })

  it('空 tools 阻断；重复 tools 只告警并去重', () => {
    expect(validatePack({ ...base, tools: [] }).ok).toBe(false)
    const r = validatePack({ ...base, tools: ['file.read', 'file.read'] })
    expect(r.ok).toBe(true)
    expect(r.warnings.join()).toContain('重复')
    expect(r.pack?.tools).toEqual(['file.read'])
  })

  it('未知字段只告警不阻断', () => {
    const r = validatePack({ ...base, owner: 'chase' })
    expect(r.ok).toBe(true)
    expect(r.warnings.join()).toContain('owner')
  })

  it('非对象输入直接失败', () => {
    expect(validatePack('x').ok).toBe(false)
    expect(validatePack(null).ok).toBe(false)
    expect(validatePack([]).ok).toBe(false)
  })

  it('内置包自身必须通过校验（防声明漂移）', () => {
    for (const p of BUILTIN_PACKS) {
      expect(validatePack(p).ok).toBe(true)
    }
    expect(getBuiltinPack('stock-research')?.name).toContain('股票')
  })
})
