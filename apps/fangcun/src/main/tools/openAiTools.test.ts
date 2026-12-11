import { describe, expect, it } from 'vitest';
import {
  buildModelTools,
  compactToolResult,
  MODEL_TOOL_ALLOWLIST,
  modelToolPromptNote,
} from './openAiTools';

function registry(names: Array<{ name: string; risk?: string }>) {
  return {
    list: () =>
      names.map((n) => ({
        name: n.name,
        title: n.name,
        description: `${n.name} 描述`,
        risk: n.risk ?? 'low',
        inputSchema: { type: 'object', properties: {} },
      })),
  };
}

describe('工具暴露与名字映射', () => {
  it('只暴露 allowlist 内的 low risk 工具', () => {
    const built = buildModelTools(
      registry([
        { name: 'data.quote' },
        { name: 'kb.index', risk: 'medium' },
        { name: 'not.allowed' },
      ]),
    );
    expect(built.tools.map((t) => t.function.name)).toEqual(['data_quote', 'kb_index', 'artifact_propose']);
    expect(built.byApiName.get('kb_index')?.risk).toBe('medium');
    expect(built.byApiName.get('data_quote')?.name).toBe('data.quote');
    expect(built.byApiName.get('artifact_propose')?.name).toBe('artifact.propose');
  });

  it('function name 合法（只含字母数字下划线短横）', () => {
    const built = buildModelTools(registry(MODEL_TOOL_ALLOWLIST.map((name) => ({ name }))));
    for (const t of built.tools) expect(t.function.name).toMatch(/^[a-zA-Z0-9_-]+$/);
    expect(built.byApiName.get('data_quote')?.name).toBe('data.quote');
    expect(built.byApiName.get('artifact_propose')?.name).toBe('artifact.propose');
  });

  it('同名转义冲突时追加下划线（不丢工具）', () => {
    const built = buildModelTools(registry([{ name: 'data.quote' }, { name: 'data_quote' }]));
    const names = built.tools.map((t) => t.function.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it('工具结果超长截断并标注', () => {
    const text = compactToolResult({ ok: true, as_of: 't', data: { blob: 'x'.repeat(5000) } }, 500);
    expect(text.length).toBeLessThan(560);
    expect(text).toContain('已截断');
  });

  it('system prompt 工具说明包含行情/资金/公告', () => {
    const note = modelToolPromptNote();
    expect(note).toContain('data_quote');
    expect(note).toContain('不要凭记忆报数');
  });
});
