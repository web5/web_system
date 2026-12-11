import { describe, expect, it, vi } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { tokensForIndex } from '@fangcun/core';
import { insertChunks, openIndexDb, upsertFile, upsertWorkspace } from '../db';
import { runAblation, liftSummary } from './ablation';
import { startEvalScheduler } from './scheduler';
import type { EvalItem } from './generate';

/**
 * Index Lift（spec fangcun-index-evaluation FR-8）+ 免费判分调度（FR-7 运行时机）。
 * 模型调用全部用桩：不碰网络、不花 token，判的是「对照设计」本身对不对。
 */

const TEXT = '净息差 1.83%，同比下降 12bp；手续费收入 12.4 亿元。';

function seed(): DatabaseSync {
  const db = openIndexDb(':memory:');
  const ws = upsertWorkspace(db, '/space');
  const fileId = upsertFile(db, {
    workspaceId: ws,
    path: '/space/30-创作与产物/年报.md',
    size: 100,
    mtime: Date.now(),
    ext: 'md',
    sha256: 'c'.repeat(64),
    textStatus: 'indexed',
    indexedAt: new Date().toISOString(),
  });
  insertChunks(db, fileId, [
    {
      kind: 'text',
      ordinal: 0,
      headingPath: '财务摘要',
      lineStart: 1,
      lineEnd: 1,
      charStart: 0,
      charEnd: TEXT.length,
      text: TEXT,
      tokens: tokensForIndex(TEXT),
    },
  ]);
  return db;
}

const items: EvalItem[] = [
  { id: 'q1', query: '净息差', intent: 'find_fact', goldPath: '/space/30-创作与产物/年报.md', goldChunkId: 1, mustTerms: [], corpusHash: 'h' },
  { id: 'q2', query: '手续费收入', intent: 'find_fact', goldPath: '/space/30-创作与产物/年报.md', goldChunkId: 1, mustTerms: [], corpusHash: 'h' },
];

/** 桩：A 答有资料、B 答无资料、judge 判 A 赢 */
function makeAsk(winner: 'A' | 'B' | 'tie', failAt = 0) {
  let n = 0;
  return async (prompt: string): Promise<string> => {
    n += 1;
    if (failAt > 0 && n === failAt) throw new Error('模型超时');
    if (prompt.includes('判断下面两个回答')) return JSON.stringify({ winner, reason: 'A 更贴合材料' });
    if (prompt.includes('不要使用任何外部资料')) return 'B 凭知识作答';
    return 'A 依据资料作答';
  };
}

describe('Index Lift（离线反事实）', () => {
  it('A 全胜 → lift=1，且每题 3 次调用', async () => {
    const db = seed();
    const res = await runAblation(db, items, { ask: makeAsk('A'), maxItems: 2 });
    expect(res.samples).toBe(2);
    expect(res.aWins).toBe(2);
    expect(res.bWins).toBe(0);
    expect(res.lift).toBe(1);
    expect(res.calls).toBe(6);
    expect(res.details).toHaveLength(2);
    expect(liftSummary(res)).toContain('正向贡献');
    db.close();
  });

  it('B 全胜 → lift=-1 且结论是「没帮上」', async () => {
    const db = seed();
    const res = await runAblation(db, items, { ask: makeAsk('B'), maxItems: 2 });
    expect(res.lift).toBe(-1);
    expect(liftSummary(res)).toContain('没帮上');
    db.close();
  });

  it('调用上限：超了就跳过剩余题并记原因', async () => {
    const db = seed();
    const res = await runAblation(db, items, { ask: makeAsk('A'), maxItems: 2, maxCalls: 3 });
    expect(res.samples).toBe(1);
    expect(res.skipped.length).toBeGreaterThanOrEqual(1);
    expect(res.skipped[0]).toContain('上限');
    db.close();
  });

  it('单题生成失败：跳过该题而不是整批崩', async () => {
    const db = seed();
    const alwaysFail = async (): Promise<string> => {
      throw new Error('模型超时');
    };
    const res = await runAblation(db, items, { ask: alwaysFail, maxItems: 2 });
    expect(res.samples).toBe(0);
    expect(res.skipped.filter((s) => s.includes('生成失败')).length).toBe(2);
    db.close();
  });

  it('样本为 0 时 lift=0，summary 不吹牛', async () => {
    const db = seed();
    const res = await runAblation(db, [], { ask: makeAsk('A') });
    expect(res.lift).toBe(0);
    expect(liftSummary(res)).toContain('没有可测的题');
    db.close();
  });
});

describe('评测调度（只跑免费判分）', () => {
  it('到点触发一次；stop 之后不再触发', async () => {
    const db = openIndexDb(':memory:');
    const score = vi.fn(() => null);
    const s = startEvalScheduler({ db, score, firstDelayMs: 10, intervalMs: 60_000 });
    await new Promise((r) => setTimeout(r, 60));
    expect(score).toHaveBeenCalledTimes(1);
    s.stop();
    await new Promise((r) => setTimeout(r, 40));
    expect(score).toHaveBeenCalledTimes(1);
    db.close();
  });

  it('判分抛错不冒泡（调度不能把主进程带崩）', async () => {
    const db = openIndexDb(':memory:');
    const onError = vi.fn();
    const s = startEvalScheduler({
      db,
      score: () => {
        throw new Error('boom');
      },
      onError,
      firstDelayMs: 5,
      intervalMs: 60_000,
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(onError).toHaveBeenCalled();
    s.stop();
    db.close();
  });
});
