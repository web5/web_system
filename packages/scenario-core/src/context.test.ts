import { describe, expect, it } from 'vitest';
import { buildChatMessages, composeGatewayInput, trimHistory } from './context';

const history = [
  { role: 'user' as const, content: '第一问' },
  { role: 'assistant' as const, content: '第一答' },
  { role: 'user' as const, content: '第二问' },
  { role: 'assistant' as const, content: '第二答' },
];

describe('上下文拼装', () => {
  it('system 在最前、user 在最后、历史保持顺序', () => {
    const msgs = buildChatMessages({ system: '你是助手', history, user: '第三问' });
    expect(msgs[0]).toEqual({ role: 'system', content: '你是助手' });
    expect(msgs.at(-1)).toEqual({ role: 'user', content: '第三问' });
    expect(msgs.slice(1, -1).map((m) => m.content)).toEqual(['第一问', '第一答', '第二问', '第二答']);
  });

  it('没有 system 时不产生空 system 消息', () => {
    const msgs = buildChatMessages({ history: [], user: 'hi' });
    expect(msgs).toEqual([{ role: 'user', content: 'hi' }]);
  });

  it('只保留最近 N 轮（N*2 条）', () => {
    const long = Array.from({ length: 20 }, (_, i) => ({ role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant', content: `m${i}` }));
    const kept = trimHistory(long, 3);
    expect(kept).toHaveLength(6);
    expect(kept[0]?.content).toBe('m14');
    expect(kept.at(-1)?.content).toBe('m19');
  });

  it('单条超长截断并标注', () => {
    const kept = trimHistory([{ role: 'user', content: 'a'.repeat(500) }], 8, 200);
    expect(kept[0]?.content.endsWith('…（已截断）')).toBe(true);
    expect(kept[0]?.content.length).toBeLessThan(220);
  });

  it('空历史/坏数据不崩', () => {
    expect(trimHistory([])).toEqual([]);
    expect(trimHistory(null as unknown as [])).toEqual([]);
    const msgs = buildChatMessages({ history: [{ role: 'user', content: '' } as never], user: 'x' });
    expect(msgs).toEqual([{ role: 'user', content: 'x' }]);
  });

  it('gateway 文本包含 system、历史与当前问题', () => {
    const text = composeGatewayInput({ system: '规则', history, user: '第三问' });
    expect(text).toContain('【角色与规则】');
    expect(text).toContain('用户：第一问');
    expect(text).toContain('助手：第二答');
    expect(text).toContain('【当前问题】');
    expect(text).toContain('第三问');
  });
});
