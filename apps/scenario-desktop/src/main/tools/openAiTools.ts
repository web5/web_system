import type { ToolRegistry, ToolResult } from '@scenario/core';
import { tools as defaultRegistry } from './index';

/**
 * 暴露给模型的工具（P1）—— 只给 low risk，且只给与本产品场景相关的七个。
 *
 * 🔴 名字转义：OpenAI function name 只允许 `[a-zA-Z0-9_-]`，而我们的工具名带点号
 *    （`data.quote`）。统一把非白名单字符换成 `_`，回程用 byApiName 还原。
 * 🔴 高风险/中风险工具不在这里：审批 UI 没做之前，模型不该有机会碰它们。
 */

export const MODEL_TOOL_ALLOWLIST = [
  'data.quote',
  'data.fundflow',
  'data.announcement',
  'data.dragon',
  'data.research',
  'kb.search',
  'file.read',
] as const;

export interface ModelToolMeta {
  name: string;
  title: string;
  risk: string;
}

export interface ModelTools {
  tools: Array<{ type: 'function'; function: { name: string; description: string; parameters: unknown } }>;
  byApiName: Map<string, ModelToolMeta>;
}

interface RegistryLike {
  list: () => Array<{ name: string; title: string; description: string; risk: string; inputSchema: unknown }>;
}

function apiNameFor(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/^_+/, '') || 'tool';
}

export function buildModelTools(registry: RegistryLike = defaultRegistry as unknown as ToolRegistry): ModelTools {
  const byApiName = new Map<string, ModelToolMeta>();
  const used = new Set<string>();
  const out: ModelTools['tools'] = [];

  for (const spec of registry.list()) {
    if (!(MODEL_TOOL_ALLOWLIST as readonly string[]).includes(spec.name)) continue;
    if (spec.risk !== 'low') continue;
    let api = apiNameFor(spec.name);
    while (used.has(api)) api = `${api}_`;
    used.add(api);
    byApiName.set(api, { name: spec.name, title: spec.title, risk: spec.risk });
    out.push({
      type: 'function',
      function: { name: api, description: spec.description, parameters: spec.inputSchema },
    });
  }
  return { tools: out, byApiName };
}

/** 工具结果压成给模型的短文本：≤2000 字，超出截断并标注 */
export function compactToolResult(result: ToolResult, limit = 2000): string {
  const raw = JSON.stringify({
    ok: result.ok,
    as_of: result.as_of,
    ...(result.error ? { error: result.error } : {}),
    ...(result.data !== undefined ? { data: result.data } : {}),
  });
  if (raw.length <= limit) return raw;
  return `${raw.slice(0, limit)}…（已截断，原始 ${raw.length} 字）`;
}

/** 给 system prompt 的一行工具说明（只在 openai 通道用） */
export function modelToolPromptNote(): string {
  return [
    '【可用工具】',
    'data_quote 行情 / data_fundflow 主力资金 / data_announcement 公告 / data_dragon 龙虎榜 /',
    'data_research 研报 / kb_search 本地检索 / file_read 读文件。',
    '需要数据时直接调用，不要凭记忆报数；工具失败就说明失败。',
  ].join(' ');
}
