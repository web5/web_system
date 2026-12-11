import { nowIso, type ToolResult, type ToolSpec } from '@scenario/core';
import { listMemories, proposeMemory } from '../memory';

/** 模型只能「提议」记忆；写入要用户在记忆抽屉里确认。 */
export const memoryProposeTool: ToolSpec = {
  name: 'memory.propose',
  title: '提议长期记忆',
  description:
    '把值得长期记住的稳定信息（偏好、事实、决策、人物/项目设定）写成一条记忆提议。不会立即生效：用户在「记忆」里确认后才注入上下文。不要记一次性的行情/价格数字。',
  risk: 'low',
  inputSchema: {
    type: 'object',
    properties: {
      text: { type: 'string', description: '一句话记忆（必填）' },
      kind: { type: 'string', enum: ['preference', 'fact', 'decision', 'person', 'project', 'other'] },
      subject: { type: 'string', description: '主语（可选，结构化用）' },
      predicate: { type: 'string', description: '关系/谓词（可选）' },
      object: { type: 'string', description: '宾语/值（可选）' },
      confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
      sensitivity: { type: 'string', enum: ['normal', 'sensitive'], description: 'sensitive 不注入外部模型' },
    },
    required: ['text'],
  },
  async run(input): Promise<ToolResult> {
    const raw = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
    try {
      const entry = proposeMemory({
        text: String(raw['text'] ?? ''),
        ...(typeof raw['kind'] === 'string' ? { kind: raw['kind'] } : {}),
        ...(typeof raw['subject'] === 'string' ? { subject: raw['subject'] } : {}),
        ...(typeof raw['predicate'] === 'string' ? { predicate: raw['predicate'] } : {}),
        ...(typeof raw['object'] === 'string' ? { object: raw['object'] } : {}),
        ...(typeof raw['confidence'] === 'string' ? { confidence: raw['confidence'] } : {}),
        ...(typeof raw['sensitivity'] === 'string' ? { sensitivity: raw['sensitivity'] } : {}),
      });
      return {
        ok: true,
        as_of: nowIso(),
        data: entry.duplicate
          ? {
              id: entry.id,
              status: entry.status,
              duplicate: true,
              note: '已存在相似记忆，本次未重复写入；如需修改请先在记忆面板忽略旧条目',
            }
          : { id: entry.id, status: entry.status, duplicate: false, note: '已提议，等待用户在「记忆」里确认' },
      };
    } catch (err) {
      return { ok: false, as_of: nowIso(), error: (err as Error).message };
    }
  },
};

/** 模型查看已确认记忆（sensitive 不返回，避免进外部模型上下文） */
export const memoryListTool: ToolSpec = {
  name: 'memory.list',
  title: '查看已确认的长期记忆',
  description:
    '当用户问「你记得什么」「看我的记忆」时调用，返回已确认的长期记忆（不含 sensitive）。新记忆仍需用户确认后才生效。',
  risk: 'low',
  inputSchema: { type: 'object', properties: {}, required: [] },
  async run(): Promise<ToolResult> {
    const { active } = listMemories();
    const visible = active.filter((m) => m.sensitivity === 'normal');
    return {
      ok: true,
      as_of: nowIso(),
      data: {
        total: visible.length,
        hiddenSensitive: active.length - visible.length,
        memories: visible.map((m) => ({ id: m.id, kind: m.kind, text: m.text, confidence: m.confidence })),
      },
    };
  },
};
