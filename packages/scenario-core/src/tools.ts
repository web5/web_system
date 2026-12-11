// 工具注册表（纯 TS，零框架依赖）——本地工具与后续服务端工具共用同一份契约。
//
// 设计要点（对应 02-技术方案 §4.3 事件契约 / 06 §5 第 9 项）：
//   - 每个工具必须声明 risk：审批中心按 risk 判定是否要人工放行（决策留痕 D-53）；
//   - 每个结果必须带 as_of：本地文件也带读取时刻，避免"数据新鲜度"在 UI 层丢失；
//   - inputSchema 是 JSON Schema 子集，既做渲染层表单提示，也做模型 tool 声明（M1）。

export type ToolRisk = 'low' | 'medium' | 'high'

export interface ToolContext {
  /** 允许访问的根目录白名单；缺省 = 仅 home。越界直接拒绝（D-17 敏感目录自动排除） */
  allowedRoots?: string[]
  signal?: AbortSignal
}

export interface ToolResult<O = unknown> {
  ok: boolean
  data?: O
  error?: string
  /** 结果生成/取数时刻（ISO 8601，必填） */
  as_of: string
}

export interface ToolSpec {
  name: string
  title: string
  description: string
  risk: ToolRisk
  inputSchema: Record<string, unknown>
  run: (input: unknown, ctx: ToolContext) => Promise<ToolResult>
}

export interface ToolDescriptor {
  name: string
  title: string
  description: string
  risk: ToolRisk
  inputSchema: Record<string, unknown>
}

export interface ToolRegistry {
  list: () => ToolDescriptor[]
  has: (name: string) => boolean
  riskOf: (name: string) => ToolRisk | null
  run: (name: string, input: unknown, ctx?: ToolContext) => Promise<ToolResult>
}

export function nowIso(): string {
  return new Date().toISOString()
}

export function describeTool(tool: ToolSpec): ToolDescriptor {
  return {
    name: tool.name,
    title: tool.title,
    description: tool.description,
    risk: tool.risk,
    inputSchema: tool.inputSchema,
  }
}

export function createToolRegistry(tools: ToolSpec[]): ToolRegistry {
  const byName = new Map<string, ToolSpec>()
  for (const t of tools) {
    if (byName.has(t.name)) throw new Error(`工具名重复注册：${t.name}`)
    byName.set(t.name, t)
  }

  return {
    list: () => tools.map(describeTool),
    has: (name) => byName.has(name),
    riskOf: (name) => byName.get(name)?.risk ?? null,
    run: async (name, input, ctx = {}) => {
      const tool = byName.get(name)
      if (!tool) {
        // 未知工具不抛异常：回到渲染层是一条可展示的失败事件，而不是主进程崩溃
        return { ok: false, error: `未注册的工具：${name}`, as_of: nowIso() }
      }
      try {
        return await tool.run(input, ctx)
      } catch (err) {
        return { ok: false, error: (err as Error).message, as_of: nowIso() }
      }
    },
  }
}
