import type { DatabaseSync } from 'node:sqlite';
import { searchIndex } from '../search';
import type { EvalItem } from './generate';

/**
 * 判分（spec fangcun-index-evaluation FR-6）：**零模型成本**，纯计算。
 *
 * 指标口径：
 *   - recall@5：gold 文件出现在前 5 的比例；
 *   - MRR：gold 首次命中的倒数排名；
 *   - context precision：返回的命中里属于 gold 文件的比例（塞一堆无关块 = 低）。
 * 引用正确率由 citations.ts 在运行时算，不在离线判分里重复造（避免两个真源）。
 */

export interface EvalFailure {
  id: string;
  query: string;
  gold: string;
  got: string[];
  rank: number;
}

export interface EvalMetrics {
  samples: number;
  recall5: number;
  mrr: number;
  contextPrecision: number;
  failures: EvalFailure[];
}

export interface ScoreOptions {
  /** 每个 query 取几条（默认 5，与 recall@5 对齐） */
  limit?: number;
}

export function scoreEvalSet(db: DatabaseSync, items: EvalItem[], opts: ScoreOptions = {}): EvalMetrics {
  const limit = Math.max(1, opts.limit ?? 5);
  if (items.length === 0) {
    return { samples: 0, recall5: 0, mrr: 0, contextPrecision: 0, failures: [] };
  }
  let recallHits = 0;
  let mrrSum = 0;
  let precisionSum = 0;
  let precisionQueries = 0;
  const failures: EvalFailure[] = [];

  for (const item of items) {
    let res;
    try {
      res = searchIndex({ db, query: item.query, intent: item.intent, limit });
    } catch {
      failures.push({ id: item.id, query: item.query, gold: item.goldPath, got: [], rank: 0 });
      continue;
    }
    const got = res.hits.map((h) => h.path);
    const rank = got.findIndex((p) => p === item.goldPath) + 1;
    if (rank > 0) {
      recallHits += 1;
      mrrSum += 1 / rank;
    } else {
      failures.push({ id: item.id, query: item.query, gold: item.goldPath, got: got.slice(0, 5), rank: 0 });
    }
    if (got.length > 0) {
      const inGold = got.filter((p) => p === item.goldPath).length;
      precisionSum += inGold / got.length;
      precisionQueries += 1;
    }
  }

  return {
    samples: items.length,
    recall5: recallHits / items.length,
    mrr: mrrSum / items.length,
    contextPrecision: precisionQueries > 0 ? precisionSum / precisionQueries : 0,
    failures: failures.slice(0, 20),
  };
}

export interface EvalRun extends EvalMetrics {
  at: string;
  corpusHash: string;
  /** 诚实口径：报告必须带丢弃数，避免"只报好看的分母" */
  dropped: number;
  /** 样本不足时不当作结论 */
  smallSample: boolean;
}

export function buildEvalRun(input: {
  at?: string;
  corpusHash: string;
  metrics: EvalMetrics;
  dropped: number;
}): EvalRun {
  return {
    at: input.at ?? new Date().toISOString(),
    corpusHash: input.corpusHash,
    dropped: input.dropped,
    smallSample: input.metrics.samples < 40,
    ...input.metrics,
  };
}
