// 场景包（ScenarioPack）schema 与校验 —— S1 只做「本地声明 + 结构校验」，
// 签名/下载/版本切换在 M1（控制面 desktop-service 的 /api/desktop/packs）接入。
//
// 校验口径对齐任务目录里的 pack-schema-v0 校验器：结构错误 = error（阻断），
// 未知字段 / 空描述 = warning（不阻断，但要在安装日志里留痕）。

export interface ScenarioPackArtifact {
  kind: string
  title: string
}

export interface ScenarioPack {
  id: string
  name: string
  version: string
  description?: string
  /** 该场景允许调用的工具名（必须在工具注册表里存在，加载时再校验一次） */
  tools: string[]
  /** 场景系统提示词（M1 起用于模型通道；S1 仅声明） */
  systemPrompt?: string
  /** 该场景预期产出的交付物族（bundle 统一 D-56） */
  artifacts?: ScenarioPackArtifact[]
}

export interface PackValidation {
  ok: boolean
  errors: string[]
  warnings: string[]
  pack?: ScenarioPack
}

const ID_RE = /^[a-z][a-z0-9-]{2,39}$/
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const KNOWN_KEYS = new Set([
  'id',
  'name',
  'version',
  'description',
  'tools',
  'systemPrompt',
  'artifacts',
])

export function validatePack(input: unknown): PackValidation {
  const errors: string[] = []
  const warnings: string[] = []

  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { ok: false, errors: ['场景包必须是 JSON 对象'], warnings }
  }
  const raw = input as Record<string, unknown>

  const id = raw['id']
  if (typeof id !== 'string' || !ID_RE.test(id)) {
    errors.push('id 必须是 3–40 位小写 kebab-case（字母开头）')
  }

  const name = raw['name']
  if (typeof name !== 'string' || name.trim().length === 0) {
    errors.push('name 必须是非空字符串')
  }

  const version = raw['version']
  if (typeof version !== 'string' || !SEMVER_RE.test(version)) {
    errors.push('version 必须是 semver（如 0.1.0）')
  }

  if (raw['description'] !== undefined) {
    if (typeof raw['description'] !== 'string') errors.push('description 必须是字符串')
    else if (raw['description'].trim().length === 0) warnings.push('description 为空')
  }

  const tools = raw['tools']
  if (!Array.isArray(tools) || tools.length === 0) {
    errors.push('tools 必须是非空数组')
  } else {
    const seen = new Set<string>()
    for (const t of tools) {
      if (typeof t !== 'string' || t.trim().length === 0) {
        errors.push('tools 只能包含非空字符串')
        continue
      }
      if (seen.has(t)) warnings.push(`tools 重复项已去重：${t}`)
      seen.add(t)
    }
  }

  if (raw['systemPrompt'] !== undefined && typeof raw['systemPrompt'] !== 'string') {
    errors.push('systemPrompt 必须是字符串')
  }

  const artifacts = raw['artifacts']
  if (artifacts !== undefined) {
    if (!Array.isArray(artifacts)) {
      errors.push('artifacts 必须是数组')
    } else {
      for (const a of artifacts) {
        if (typeof a !== 'object' || a === null) {
          errors.push('artifacts 每项必须是 { kind, title }')
          continue
        }
        const item = a as Record<string, unknown>
        if (typeof item['kind'] !== 'string' || item['kind'].trim() === '') {
          errors.push('artifacts[].kind 必须是非空字符串')
        }
        if (typeof item['title'] !== 'string' || item['title'].trim() === '') {
          errors.push('artifacts[].title 必须是非空字符串')
        }
      }
    }
  }

  for (const key of Object.keys(raw)) {
    if (!KNOWN_KEYS.has(key)) warnings.push(`未知字段被忽略：${key}`)
  }

  if (errors.length > 0) return { ok: false, errors, warnings }

  const pack: ScenarioPack = {
    id: raw['id'] as string,
    name: (raw['name'] as string).trim(),
    version: raw['version'] as string,
    tools: [...new Set(raw['tools'] as string[])],
  }
  if (typeof raw['description'] === 'string') pack.description = raw['description']
  if (typeof raw['systemPrompt'] === 'string') pack.systemPrompt = raw['systemPrompt']
  if (Array.isArray(artifacts)) pack.artifacts = artifacts as ScenarioPackArtifact[]

  return { ok: true, errors, warnings, pack }
}

/**
 * 内置场景包：S1 只带首发场景「股票投研」的最小声明。
 * 🔴 tools 只能列已注册工具：data.quote（腾讯自选股）在 M1 接入，现在声明会让加载校验报"工具缺失"。
 */
export const BUILTIN_PACKS: ScenarioPack[] = [
  {
    id: 'stock-research',
    name: '股票投研（首发楔子）',
    version: '0.1.0',
    description: '方向/个股池/风险读 → 公众号文章；投研辅助，不构成投资建议',
    tools: ['file.read'],
    systemPrompt: [
      '你是「方寸」的投研写作助手，服务对象是作者本人。',
      '',
      '【硬规则】',
      '1. 涉及行情/资金/公告/研报/龙虎榜的数字，必须来自工具结果；没有工具结果就说明「没有数据」，不凭记忆报数、不估算。',
      '2. 每个数字带来源与 as_of；跨源数字不可直接比较（腾讯主力=超大单+大单）。',
      '3. 不构成投资建议：不预测价格、不给买卖点；只写判断、证据与失效条件。',
      '4. 需要澄清时最多问 1 个问题，并给出默认选项。',
      '5. 产物区是作者正在写的东西：要改它，先说改哪一段、为什么；不覆盖未确认的内容。',
      '6. 工具失败/超时如实说明，并给出下一步建议。',
      '',
      '【输出】',
      '- 先结论后论据；数字用「值（来源 · as_of）」；引用本地文档给 path#Lx-Ly。',
      '- 中文为主，短句，少套话。',
    ].join('\n'),
    artifacts: [
      { kind: 'note', title: '研究判断' },
      { kind: 'article', title: '公众号草稿' },
    ],
  },
]

export function getBuiltinPack(id: string): ScenarioPack | undefined {
  return BUILTIN_PACKS.find((p) => p.id === id)
}
