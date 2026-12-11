import { describe, expect, it } from 'vitest';
import {
  addUsage,
  emptyLedger,
  estimateTokens,
  formatTokenCount,
  formatUsageLine,
  quotaExceeded,
  remainingTokens,
  totalTokens,
} from './usage';

describe('计量账本', () => {
  it('累加 prompt/completion/calls，不改入参', () => {
    const base = emptyLedger('2026-12-10T00:00:00.000Z');
    const next = addUsage(base, { promptTokens: 1200, completionTokens: 300 }, '2026-12-10T01:00:00.000Z');
    expect(next.promptTokens).toBe(1200);
    expect(next.completionTokens).toBe(300);
    expect(next.calls).toBe(1);
    expect(next.updatedAt).toBe('2026-12-10T01:00:00.000Z');
    expect(base.calls).toBe(0);
  });

  it('负数/非整数按 0 处理（一次坏 usage 不能把额度算穿）', () => {
    const base = emptyLedger('x');
    const next = addUsage(base, { promptTokens: -500, completionTokens: 12.9 }, 't');
    expect(next.promptTokens).toBe(0);
    expect(next.completionTokens).toBe(12);
  });

  it('总量 / 剩余 / 超限', () => {
    const ledger = { promptTokens: 150_000, completionTokens: 50_000, calls: 3, since: 'x', updatedAt: null };
    expect(totalTokens(ledger)).toBe(200_000);
    expect(remainingTokens(ledger, 200_000)).toBe(0);
    expect(quotaExceeded(ledger, 200_000)).toBe(true);
    expect(quotaExceeded(ledger, 300_000)).toBe(false);
    // 额度 <= 0 = 不限制（own 模式 / 排障）
    expect(quotaExceeded(ledger, 0)).toBe(false);
  });

  it('字符估算偏保守（中文按 1.6 字/token 向上取整）', () => {
    expect(estimateTokens(0)).toBe(0);
    expect(estimateTokens(-5)).toBe(0);
    expect(estimateTokens(16)).toBe(10);
    expect(estimateTokens(17)).toBe(11);
  });

  it('人话格式化：1k/10k/M 三档', () => {
    expect(formatTokenCount(0)).toBe('0');
    expect(formatTokenCount(999)).toBe('999');
    expect(formatTokenCount(1500)).toBe('1.5k');
    expect(formatTokenCount(12_345)).toBe('12k');
    expect(formatTokenCount(1_234_567)).toBe('1.2M');
  });

  it('用量行：有额度时带剩余，没额度时只报用量', () => {
    const ledger = { promptTokens: 1000, completionTokens: 500, calls: 2, since: 'x', updatedAt: null };
    expect(formatUsageLine(ledger)).toContain('本机用量 1.5k');
    expect(formatUsageLine(ledger, 200_000)).toContain('剩余 199k / 200k');
  });
});
