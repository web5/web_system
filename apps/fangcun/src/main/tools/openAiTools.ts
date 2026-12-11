import type { ToolRegistry, ToolResult } from '@fangcun/core';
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
  'kb.map',
  'kb.chunk',
  'kb.eval',
  'kb.stats',
  'kb.index',
  'memory.propose',
  'memory.list',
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
    // low 直接给；medium 只给 kb.index（执行前必须人工审批，见 tools/index.ts）
    if (spec.risk !== 'low' && !(spec.risk === 'medium' && spec.name === 'kb.index')) continue;
    let api = apiNameFor(spec.name);
    while (used.has(api)) api = `${api}_`;
    used.add(api);
    byApiName.set(api, { name: spec.name, title: spec.title, risk: spec.risk });
    out.push({
      type: 'function',
      function: { name: api, description: spec.description, parameters: spec.inputSchema },
    });
  }

  // 合成工具：只「提议」，不写盘（真正的写在 artifact:apply，由用户点击触发）
  byApiName.set('artifact_propose', { name: 'artifact.propose', title: '提议改稿', risk: 'low' });
  out.push({
    type: 'function',
    function: {
      name: 'artifact_propose',
      description:
        '向用户提议修改当前文稿（可一次多处）。不会直接写入，用户点「应用」后才生效。edits 每项的 find 必须是原文里精确且唯一的片段（≥8 字），replace 是替换后的文字；多处修改按顺序应用。改格式（多余空行/间距）时，find 里带上相邻两段的文字边界。',
      parameters: {
        type: 'object',
        properties: {
          edits: {
            type: 'array',
            minItems: 1,
            maxItems: 20,
            items: {
              type: 'object',
              properties: {
                find: { type: 'string', description: '原文中要替换的精确片段（≥8 字，全文唯一）' },
                replace: { type: 'string', description: '替换后的文字' },
              },
              required: ['find', 'replace'],
              additionalProperties: false,
            },
          },
          reason: { type: 'string', description: '为什么这样改（给用户看）' },
        },
        required: ['edits'],
        additionalProperties: false,
      },
    },
  });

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
    'data_research 研报 / kb_search 本地检索 / kb_map 空间地图 / kb_chunk 取单块 / kb_stats 索引状态 / file_read 读文件。',
    '需要数据时直接调用，不要凭记忆报数；工具失败就说明失败。',
    'kb_index 会扫描目录建索引（需用户点「允许」才执行），只在需要检索本地资料时调用。',
    '长期记忆已注入 system；用户问「你记得什么/看我的记忆」时调用 memory_list 列出（sensitive 不返回）。',
    '改稿用 artifact_propose：edits 数组每项 find 给原文精确片段（≥8 字且全文唯一），',
    'replace 给新文；能一次说完的多处改动放同一个 edits 数组（按顺序应用），不要整篇重写。',
    '用户确认后才生效。改格式（多余空行/间距）时，find 带上相邻两段的文字边界，',
    'replace 去掉多余空行，不要只发空白字符。',
  ].join(' ');
}
