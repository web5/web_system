import type { DatabaseSync } from 'node:sqlite';
import { recordIndexEvent } from '../events';
import { corpusHashOf, generateEvalSet, type GenerateResult } from './generate';
import { buildEvalRun, scoreEvalSet, type EvalRun } from './score';
import { appendEvalRun, loadEvalSet, saveEvalSet, shouldRegenerate } from './store';

/**
 * 评测编排（spec fangcun-index-evaluation FR-5/FR-6 的「跑一次」）。
 * 两段解耦：**判分零成本**，出题才花模型钱（且必须显式调用，不在后台偷偷跑）。
 */

export interface ScoreOnceResult {
  run: EvalRun;
  items: number;
}

/** 只判分：读现成题集 → 跑检索 → 落 eval-runs；题集缺失返回 null */
export function scoreOnce(db: DatabaseSync): ScoreOnceResult | null {
  const items = loadEvalSet();
  if (items.length === 0) return null;
  const metrics = scoreEvalSet(db, items);
  const run = buildEvalRun({
    corpusHash: corpusHashOf(db),
    metrics,
    dropped: 0,
  });
  appendEvalRun(run);
  recordIndexEvent(db, {
    type: 'eval_run',
    payload: { samples: run.samples, recall5: run.recall5, mrr: run.mrr, smallSample: run.smallSample },
  });
  return { run, items: items.length };
}

export interface BuildOnceResult extends GenerateResult {
  saved: boolean;
  reason?: string;
}

/**
 * 出题（花钱）：语料 hash 没变就跳过（零成本），变了才重新生成并落盘。
 * 任何失败都不写半套题（先全量生成成功再原子写）。
 */
export async function buildEvalSetOnce(
  db: DatabaseSync,
  ask: (prompt: string) => Promise<string>,
  opts: { force?: boolean; maxItems?: number; deadlineMs?: number } = {},
): Promise<BuildOnceResult> {
  const corpusHash = corpusHashOf(db);
  const existing = loadEvalSet();
  if (!opts.force && existing.length > 0 && !shouldRegenerate(existing, corpusHash)) {
    return {
      items: [],
      dropped: [],
      droppedByReason: { unparsable: 0, unanswerable: 0, leaked: 0, duplicate: 0, budget: 0 },
      calls: 0,
      saved: false,
      reason: '语料未变，跳过重新出题（只跑判分即可）',
    };
  }
  if (existing.length > 0 && !shouldRegenerate(existing, corpusHash)) {
    return {
      items: [],
      dropped: [],
      droppedByReason: { unparsable: 0, unanswerable: 0, leaked: 0, duplicate: 0, budget: 0 },
      calls: 0,
      saved: false,
      reason: '语料未变（force 也无需重建）',
    };
  }

  const generated = await generateEvalSet(db, {
    ask,
    corpusHash,
    ...(opts.maxItems ? { maxItems: opts.maxItems } : {}),
    ...(opts.deadlineMs ? { deadlineMs: opts.deadlineMs } : {}),
  });
  if (generated.items.length === 0) {
    return { ...generated, saved: false, reason: '没有生成出可用题目（全部被校验/去泄漏丢弃）' };
  }
  saveEvalSet(generated.items);
  recordIndexEvent(db, {
    type: 'eval_run',
    payload: { kind: 'build', items: generated.items.length, dropped: generated.dropped.length, calls: generated.calls },
  });
  return { ...generated, saved: true };
}
