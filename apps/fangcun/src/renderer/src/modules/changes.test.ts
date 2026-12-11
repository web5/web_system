import { describe, expect, it } from 'vitest';
import { computeChangeMarkers, shouldDegrade, type EditStatus } from './changes';

const blocks = ['第一段：净息差 1.83%。', '第二段：不良率 1.12%。', '第三段：拨备覆盖率 261%。'];

describe('改动刻度定位', () => {
  it('按块定位并给出百分比位置', () => {
    const edits = [{ find: '不良率 1.12%', replace: '不良率 1.10%' }];
    const marks = computeChangeMarkers(edits, ['pending'], blocks);
    expect(marks).toHaveLength(1);
    expect(marks[0].paraIndex).toBe(1);
    expect(marks[0].top).toBeGreaterThan(33);
    expect(marks[0].top).toBeLessThan(67);
    expect(marks[0].count).toBe(1);
  });

  it('同段多处合并成一枚，indices 全记录', () => {
    const edits = [
      { find: '净息差 1.83%', replace: '净息差 1.80%' },
      { find: '第一段', replace: '开头' },
      { find: '拨备覆盖率', replace: '拨备覆盖' },
    ];
    const marks = computeChangeMarkers(edits, ['pending', 'pending', 'pending'], blocks);
    expect(marks).toHaveLength(2);
    expect(marks[0].count).toBe(2);
    expect(marks[0].indices).toEqual([0, 1]);
  });

  it('找不到原文 → 标 stale，仍挂在第 0 块（不静默丢）', () => {
    const edits = [{ find: '这句话正文里没有', replace: 'x' }];
    const marks = computeChangeMarkers(edits, ['pending' as EditStatus], blocks);
    expect(marks[0].status).toBe('stale');
    expect(marks[0].paraIndex).toBe(0);
    expect(marks[0].label).toContain('定位失效');
  });

  it('合并状态取最需处理的（pending > stale > accepted > rejected）', () => {
    const edits = [
      { find: '净息差', replace: 'a' },
      { find: '第一段', replace: 'b' },
    ];
    const marks = computeChangeMarkers(edits, ['rejected', 'pending'], blocks);
    expect(marks[0].status).toBe('pending');
  });

  it('已接受/已拒绝不混进 pending 的展示', () => {
    const edits = [{ find: '净息差', replace: 'a' }];
    const marks = computeChangeMarkers(edits, ['accepted'], blocks);
    expect(marks[0].status).toBe('accepted');
    expect(marks[0].label).toContain('已接受');
  });

  it('>40 处降级整篇替换', () => {
    const many = Array.from({ length: 41 }, (_, i) => ({ find: `第${i}段`, replace: 'x' }));
    expect(shouldDegrade(many, blocks)).toBe(true);
    expect(shouldDegrade([{ find: '净息差', replace: 'x' }], blocks)).toBe(false);
  });

  it('改动覆盖全文 80% 以上也降级', () => {
    const whole = [{ find: blocks.join(''), replace: '整篇新内容' }];
    expect(shouldDegrade(whole, blocks)).toBe(true);
  });
});
