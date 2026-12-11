import { describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { openIndexDb } from '../indexer/db';
import { recordIndexEvent } from '../indexer/events';
import {
  contribution,
  deltaLabel,
  DIMENSIONS,
  dimById,
  median,
  normalizeSub,
  scoreDimension,
  scoreTotal,
  shouldReportDelta,
} from './model';
import { computeSnapshot, loadOrBuildSnapshot } from './snapshot';

/**
 * 聪明度评分（spec fangcun-smartness）：
 * 钉住三条硬规则 —— 加权和可精确拆解、缺数据不扣分、不制造虚假趋势。
 */

describe('评分模型（纯函数）', () => {
  it('归一化：higher 与 lower 方向都对，越界被夹到 0/100', () => {
    const high = dimById('index').subs[0]; // recall5, floor .4 target .85
    expect(normalizeSub(high, 0.4)).toBe(0);
    expect(normalizeSub(high, 0.85)).toBe(100);
    expect(normalizeSub(high, 0.625)).toBeCloseTo(50, 0);
    expect(normalizeSub(high, 0.1)).toBe(0);
    expect(normalizeSub(high, 1)).toBe(100);

    const low = dimById('stability').subs[2]; // latency, floor 3000 target 800
    expect(normalizeSub(low, 3000)).toBe(0);
    expect(normalizeSub(low, 800)).toBe(100);
    expect(normalizeSub(low, 5000)).toBe(0);

    expect(normalizeSub(high, null)).toBeNull();
  });

  it('维度：缺数据的子项退出分母并重归一，不是按 0 分算', () => {
    const dim = dimById('index'); // recall5 35 / precision 25 / adoption 25 / freshness 15
    const onlyRecall = scoreDimension(dim, { recall5: 0.85 });
    expect(onlyRecall.score).toBe(100);
    expect(onlyRecall.skipped).toContain('contextPrecision');
    expect(onlyRecall.used).toHaveLength(1);

    const half = scoreDimension(dim, { recall5: 0.625, contextPrecision: 0.6 });
    expect(half.score).toBeCloseTo(50, 0);
  });

  it('整维没数据 → null（退出总分），不是 0', () => {
    expect(scoreDimension(dimById('memory'), {}).score).toBeNull();
  });

  it('总分：缺维度时权重重归一，parts 之和 = 总分', () => {
    const total = scoreTotal({ index: 80, evidence: 60, memory: null, draft: null, stability: 90 });
    expect(total.scope).toBe('3/5');
    expect(total.score).toBeCloseTo((80 * 25 + 60 * 25 + 90 * 10) / 60, 5);
    expect(total.weightSum).toBe(60);
    const partsSum = total.parts.reduce((n, p) => n + p.points, 0);
    expect(partsSum).toBeCloseTo(total.score ?? 0, 5);
    expect(total.skipped).toEqual(['memory', 'draft']);
  });

  it('全部没数据 → null（不报假分）', () => {
    expect(scoreTotal({}).score).toBeNull();
    expect(scoreTotal({}).scope).toBe('0/5');
  });

  it('贡献值：权重 × Δ/100，一位小数', () => {
    const dim = dimById('index');
    expect(contribution(dim, 84.3, 62.1)).toBe(5.6);
    expect(contribution(dim, 84.3, 62.1, 60)).toBe(9.3);
    expect(contribution(dim, null, 62.1)).toBeNull();
  });

  it('噪音抑制：Δ<2 或样本<5 不报趋势', () => {
    expect(shouldReportDelta(1.4, 10)).toBe(false);
    expect(shouldReportDelta(2.1, 3)).toBe(false);
    expect(shouldReportDelta(2.1, 10)).toBe(true);
    expect(deltaLabel(1.4, 10)).toBe('基本持平');
    expect(deltaLabel(2.5, 10)).toContain('▲');
    expect(deltaLabel(-3.2, 10)).toContain('▼');
    expect(deltaLabel(null, 10)).toBe('基线积累中');
  });

  it('中位数：偶数取中间两数均值，忽略 null', () => {
    expect(median([1, 3, 2])).toBe(2);
    expect(median([1, 2, 3, 4])).toBe(2.5);
    expect(median([null, 5])).toBe(5);
    expect(median([null])).toBeNull();
  });

  it('权重表合计 100（防止有人改权重时漏掉）', () => {
    expect(DIMENSIONS.reduce((n, d) => n + d.weight, 0)).toBe(100);
  });
});

function seedEvents(db: DatabaseSync): void {
  const now = new Date().toISOString();
  recordIndexEvent(db, { type: 'search', at: now, payload: { intent: 'find_fact', tookMs: 120 } });
  recordIndexEvent(db, { type: 'search', at: now, payload: { intent: 'find_fact', tookMs: 150 } });
  recordIndexEvent(db, { type: 'search', at: now, payload: { intent: 'find_doc', tookMs: 200 } });
  recordIndexEvent(db, { type: 'search', at: now, payload: { intent: 'find_doc', tookMs: 900 } });
  recordIndexEvent(db, { type: 'hit_used', at: now, payload: { chunkId: 1 } });
  recordIndexEvent(db, { type: 'hit_used', at: now, payload: { chunkId: 2 } });
  recordIndexEvent(db, { type: 'citation_check', at: now, payload: { total: 4, unverified: 1 } });
  for (let i = 0; i < 5; i += 1) {
    recordIndexEvent(db, { type: 'turn', at: now, payload: { ok: i !== 0 } });
  }
}

describe('每日快照', () => {
  it('按事件与评测算分：口径 3/5 维，含采纳率与引用正确率', () => {
    const db = openIndexDb(':memory:');
    seedEvents(db);
    const snap = computeSnapshot({
      db,
      readLastEvalRun: () => ({ recall5: 0.85, contextPrecision: 0.8, samples: 60 }),
    });
    expect(snap.scope).toBe('3/5');
    expect(snap.samples.search).toBe(4);
    expect(snap.samples.hitUsed).toBe(2);
    expect(snap.samples.citationTotal).toBe(4);
    expect(snap.samples.turnTotal).toBe(5);

    expect(snap.dims.index.score).toBeGreaterThan(80);
    expect(snap.dims.index.skipped).toContain('freshness');
    expect(snap.dims.evidence.score).not.toBeNull();
    expect(snap.dims.stability.score).not.toBeNull();
    expect(snap.dims.memory.score).toBeNull();
    expect(snap.dims.draft.score).toBeNull();
    expect(snap.score).not.toBeNull();
    expect(snap.caveats.some((c) => c.includes('口径'))).toBe(true);
    db.close();
  });

  it('没有任何数据 → 总分 null，口径 0/5（不编分数）', () => {
    const db = openIndexDb(':memory:');
    const snap = computeSnapshot({ db, readLastEvalRun: () => null });
    expect(snap.score).toBeNull();
    expect(snap.scope).toBe('0/5');
    expect(Array.isArray(snap.drivers)).toBe(true);
    expect(snap.drivers.every((d) => typeof d.kind === 'string')).toBe(true);
    db.close();
  });

  it('同日幂等：第二次直接返回已存快照（createdAt 不变）', () => {
    const db = openIndexDb(':memory:');
    seedEvents(db);
    const first = loadOrBuildSnapshot(db);
    const second = loadOrBuildSnapshot(db);
    expect(second.createdAt).toBe(first.createdAt);
    const rows = db.prepare('SELECT COUNT(*) AS n FROM score_snapshots').get() as { n: number };
    expect(Number(rows.n)).toBe(1);
    db.close();
  });

  it('基线：≥3 天历史才给 Δ，且贡献 = 权重 × Δ', () => {
    const db = openIndexDb(':memory:');
    seedEvents(db);
    const dims = {
      index: { score: 60 },
      evidence: { score: 60 },
      memory: { score: null },
      draft: { score: null },
      stability: { score: 60 },
    };
    for (const date of ['2026-12-08', '2026-12-09', '2026-12-10']) {
      db.prepare(
        'INSERT INTO score_snapshots(date, score_model, score, scope, dims, samples, baseline, drivers, caveats, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(date, 'v1', 60, '3/5', JSON.stringify(dims), '{}', '{}', '[]', '[]', new Date().toISOString());
    }
    const snap = computeSnapshot({
      db,
      now: new Date('2026-12-11T12:00:00+08:00'),
      readLastEvalRun: () => ({ recall5: 0.85, contextPrecision: 0.8, samples: 60 }),
    });
    const indexDim = snap.dims.index;
    expect(indexDim.baseline).toBe(60);
    expect(indexDim.delta).not.toBeNull();
    expect(indexDim.contribution).toBeCloseTo(Math.round((((indexDim.delta ?? 0) * 25) / 60) * 10) / 10, 1);
    db.close();
  });
});
