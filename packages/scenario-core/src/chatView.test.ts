import { describe, expect, it } from 'vitest';
import { foldMessages } from './chatView';

const msgs = Array.from({ length: 250 }, (_, i) => ({ id: i + 1 }));

describe('会话折叠', () => {
  it('未超阈值：全部可见', () => {
    const r = foldMessages(msgs.slice(0, 10), 200);
    expect(r.visible).toHaveLength(10);
    expect(r.hidden).toBe(0);
  });

  it('超阈值：保留最近 N 条，hidden 计数正确', () => {
    const r = foldMessages(msgs, 200);
    expect(r.visible).toHaveLength(200);
    expect(r.visible[0]?.id).toBe(51);
    expect(r.hidden).toBe(50);
  });

  it('展开后全部可见且 hidden 归零', () => {
    const r = foldMessages(msgs, 200, true);
    expect(r.visible).toHaveLength(250);
    expect(r.hidden).toBe(0);
  });

  it('limit 为 0 表示不折叠（排障用）', () => {
    expect(foldMessages(msgs, 0).visible).toHaveLength(250);
  });

  it('空列表/异常输入不崩', () => {
    expect(foldMessages([], 200)).toEqual({ visible: [], hidden: 0 });
    expect(foldMessages(null as unknown as unknown[], 200)).toEqual({ visible: [], hidden: 0 });
  });
});
