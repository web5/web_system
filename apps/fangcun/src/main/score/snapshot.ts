import type { DatabaseSync } from 'node:sqlite';
import { loadLastEvalRun } from '../indexer/eval/store';
import {
  DIMENSIONS,
  contribution,
  deltaLabel,
  median,
  scoreDimension,
  scoreTotal,
  SCORE_MODEL_VERSION,
  type DimId,
  type DimScoreResult,
  type SubId,
} from './model';

/**
 * 每日快照（spec fangcun-smartness FR-3/FR-4/FR-7）。
 *
 * 数据源：
 *   - `eval-runs.jsonl`（recall@5 / 上下文精确率）
 *   - `index_events`（检索、采纳、引用校验、回合成败、检索耗时）
 *   - `index_changes`（迁移/建索引留痕 → 归因卡）
 *
 * 口径：
 *   - 同一天只算一次（`score_snapshots.date` 主键，INSERT OR IGNORE）；
 *   - 缺数据的维度**退出总分**，不按 0 分算；卡片上标「口径 N/5 维」；
 *   - 基线取过去 7 天同 model 版本的**中位数**，<3 天就写「基线积累中」。
 */

export interface DimSnapshot {
  score: number | null;
  used: Array<{ id: SubId; score: number }>;
  skipped: SubId[];
  baseline: number | null;
  delta: number | null;
  /** 贡献到总分的点数（权重 × Δ / 100） */
  contribution: number | null;
  label: string;
}

export interface ScoreSnapshot {
  date: string;
  scoreModel: string;
  score: number | null;
  scope: string;
  dims: Record<DimId, DimSnapshot>;
  samples: Record<string, number>;
  drivers: Array<{ at: string; kind: string; detail: string }>;
  caveats: string[];
  createdAt: string;
}

function localDate(now: Date): string {
  // sv-SE 输出 YYYY-MM-DD（本地时区），比手拼 getMonth 少一次 off-by-one
  return now.toLocaleDateString('sv-SE');
}

function daysAgoIso(days: number, now: Date): string {
  return new Date(now.getTime() - days * 86_400_000).toISOString();
}

interface EventRow {
  type: string;
  payload: string;
  at: string;
}

function loadEvents(db: DatabaseSync, sinceIso: string): EventRow[] {
  try {
    return db.prepare('SELECT type, payload, at FROM index_events WHERE at >= ?').all(sinceIso) as unknown as EventRow[];
  } catch {
    return [];
  }
}

function payloadOf(row: EventRow): Record<string, unknown> {
  try {
    const parsed = JSON.parse(row.payload) as unknown;
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export interface BuildSnapshotOptions {
  db: DatabaseSync;
  now?: Date;
  /** 评测结果读取（测试注入；默认读 ~/.fangcun/index/eval-runs.jsonl） */
  readLastEvalRun?: () => { recall5?: number; contextPrecision?: number; samples?: number; smallSample?: boolean } | null;
  /** 事件窗口（默认 7 天） */
  windowDays?: number;
}

/** 纯计算：不写库，方便单测 */
export function computeSnapshot(opts: BuildSnapshotOptions): ScoreSnapshot {
  const now = opts.now ?? new Date();
  const windowDays = Math.max(1, opts.windowDays ?? 7);
  const db = opts.db;
  const date = localDate(now);
  const events = loadEvents(db, daysAgoIso(windowDays, now));

  let searchCount = 0;
  let hitUsed = 0;
  let citationTotal = 0;
  let citationBad = 0;
  let turnTotal = 0;
  let turnOk = 0;
  const searchTook: number[] = [];

  for (const ev of events) {
    const p = payloadOf(ev);
    if (ev.type === 'search') {
      searchCount += 1;
      const took = Number(p['tookMs']);
      if (Number.isFinite(took) && took >= 0) searchTook.push(took);
    } else if (ev.type === 'hit_used') {
      hitUsed += 1;
    } else if (ev.type === 'citation_check') {
      citationTotal += Number(p['total'] ?? 0);
      citationBad += Number(p['unverified'] ?? 0);
    } else if (ev.type === 'turn') {
      turnTotal += 1;
      if (p['ok'] === true) turnOk += 1;
    }
  }

  const evalRun = (opts.readLastEvalRun ?? ((): ReturnType<NonNullable<BuildSnapshotOptions['readLastEvalRun']>> => {
    try {
      return loadLastEvalRun();
    } catch {
      return null;
    }
  }))();

  const citationOk = citationTotal > 0 ? 1 - citationBad / citationTotal : null;
  const hallucination = citationTotal > 0 ? citationBad / citationTotal : null;
  const adoption = searchCount > 0 ? Math.min(1, hitUsed / searchCount) : null;
  const turnOkRate = turnTotal > 0 ? turnOk / turnTotal : null;
  const latencyP95 =
    searchTook.length > 0
      ? searchTook.slice().sort((a, b) => a - b)[Math.min(searchTook.length - 1, Math.floor(searchTook.length * 0.95))]
      : null;

  const raw: Partial<Record<SubId, number | null>> = {
    recall5: typeof evalRun?.recall5 === 'number' ? evalRun.recall5 : null,
    contextPrecision: typeof evalRun?.contextPrecision === 'number' ? evalRun.contextPrecision : null,
    adoption,
    freshness: null, // M1 没有独立的「改完到可搜」时延埋点，先不出分
    citationOk,
    hallucination,
    dataToolOk: null,
    memoryHit: null,
    clarification: null,
    rephrase: null,
    retention: null,
    undoRate: null,
    citationKept: null,
    turnOk: turnOkRate,
    toolFail: null,
    latency: latencyP95,
  };

  const results = {} as Record<DimId, DimScoreResult>;
  for (const dim of DIMENSIONS) results[dim.id] = scoreDimension(dim, raw);
  const total = scoreTotal(
    Object.fromEntries(DIMENSIONS.map((d) => [d.id, results[d.id].score])) as Partial<Record<DimId, number | null>>,
  );

  // 基线：过去 7 天同 model 版本的分维中位数
  const baselineRows = (() => {
    try {
      return db
        .prepare('SELECT date, dims FROM score_snapshots WHERE score_model = ? AND date < ? ORDER BY date DESC LIMIT 7')
        .all(SCORE_MODEL_VERSION, date) as Array<{ date: string; dims: string }>;
    } catch {
      return [];
    }
  })();
  const baselineOf = (id: DimId): number | null => {
    const values = baselineRows.map((row) => {
      try {
        const parsed = JSON.parse(row.dims) as Record<string, { score?: number | null }>;
        const v = parsed?.[id]?.score;
        return typeof v === 'number' ? v : null;
      } catch {
        return null;
      }
    });
    return median(values);
  };

  const dims = {} as Record<DimId, DimSnapshot>;
  for (const dim of DIMENSIONS) {
    const result = results[dim.id];
    const baseline = baselineRows.length >= 3 ? baselineOf(dim.id) : null;
    const delta = result.score !== null && baseline !== null ? Number((result.score - baseline).toFixed(1)) : null;
    dims[dim.id] = {
      score: result.score,
      used: result.used,
      skipped: result.skipped,
      baseline,
      delta,
      contribution: contribution(dim, result.score, baseline, total.weightSum),
      label: deltaLabel(delta, result.used.length * 10),
    };
  }

  const drivers = (() => {
    try {
      return db
        .prepare('SELECT at, kind, detail FROM index_changes ORDER BY id DESC LIMIT 3')
        .all() as Array<{ at: string; kind: string; detail: string }>;
    } catch {
      return [];
    }
  })();

  const caveats: string[] = [];
  if (total.computed.length < DIMENSIONS.length) caveats.push(`口径 ${total.scope} 维（缺数据的维度已退出分母）`);
  if (baselineRows.length < 3) caveats.push(`基线积累中（${baselineRows.length}/3 天）`);
  if (evalRun?.smallSample) caveats.push('评测样本不足（<40 条）');
  caveats.push('关联非因果：未跑 A/B 的归因只作线索');

  return {
    date,
    scoreModel: SCORE_MODEL_VERSION,
    score: total.score,
    scope: total.scope,
    dims,
    samples: { search: searchCount, hitUsed, citationTotal, turnTotal },
    drivers,
    caveats,
    createdAt: now.toISOString(),
  };
}

/** 读当日快照；没有就算一次并落库（同日幂等，只算一次） */
export function loadOrBuildSnapshot(db: DatabaseSync, now = new Date()): ScoreSnapshot {
  const date = localDate(now);
  const existing = (() => {
    try {
      return db.prepare('SELECT * FROM score_snapshots WHERE date = ?').get(date) as
        | {
            date: string;
            score_model: string;
            score: number | null;
            scope: string;
            dims: string;
            samples: string;
            baseline: string;
            drivers: string;
            caveats: string;
            created_at: string;
          }
        | undefined;
    } catch {
      return undefined;
    }
  })();
  if (existing) {
    try {
      return {
        date: String(existing.date),
        scoreModel: String(existing.score_model),
        score: existing.score === null ? null : Number(existing.score),
        scope: String(existing.scope),
        dims: JSON.parse(existing.dims) as ScoreSnapshot['dims'],
        samples: JSON.parse(existing.samples) as ScoreSnapshot['samples'],
        drivers: JSON.parse(existing.drivers) as ScoreSnapshot['drivers'],
        caveats: JSON.parse(existing.caveats) as string[],
        createdAt: String(existing.created_at),
      };
    } catch {
      // 坏行就当没有，重新算
    }
  }

  const snapshot = computeSnapshot({ db, now });
  try {
    db.prepare(
      'INSERT OR IGNORE INTO score_snapshots(date, score_model, score, scope, dims, samples, baseline, drivers, caveats, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      snapshot.date,
      snapshot.scoreModel,
      snapshot.score,
      snapshot.scope,
      JSON.stringify(snapshot.dims),
      JSON.stringify(snapshot.samples),
      '{}',
      JSON.stringify(snapshot.drivers),
      JSON.stringify(snapshot.caveats),
      snapshot.createdAt,
    );
  } catch {
    // 写失败只影响下次重算，不影响本次展示
  }
  return snapshot;
}
