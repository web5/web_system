import type { DatabaseSync } from 'node:sqlite';

/**
 * 索引埋点（spec fangcun-index-evaluation FR-7）。
 *
 * 口径：**写失败绝不打断主流程**。埋点是观测，不是业务；索引写成功、埋点丢了，
 * 比"埋点失败把检索搞崩"好得多。所以这里只有 insert，没有事务、没有抛错。
 *
 * 事件类型（与 17 号 §11.4 对齐）：prefetch / search / hit_used / citation_check /
 * citation_kept / user_rephrase / index_audit / eval_run。
 */

export type IndexEventType =
  | 'prefetch'
  | 'search'
  | 'hit_used'
  | 'citation_check'
  | 'citation_kept'
  | 'user_rephrase'
  | 'index_audit'
  | 'eval_run'
  | 'turn';

export interface IndexEventInput {
  type: IndexEventType;
  payload?: Record<string, unknown>;
  sessionId?: string;
  at?: string;
}

export function recordIndexEvent(db: DatabaseSync, input: IndexEventInput): boolean {
  try {
    db.prepare('INSERT INTO index_events(at, type, payload, session_id) VALUES (?, ?, ?, ?)').run(
      input.at ?? new Date().toISOString(),
      input.type,
      JSON.stringify(input.payload ?? {}).slice(0, 4000),
      input.sessionId ?? '',
    );
    return true;
  } catch {
    return false;
  }
}

export interface EventCount {
  type: string;
  n: number;
}

/** 按类型统计（供评测/聪明度读） */
export function countEventsSince(db: DatabaseSync, sinceIso: string): EventCount[] {
  try {
    const rows = db
      .prepare('SELECT type, COUNT(*) AS n FROM index_events WHERE at >= ? GROUP BY type ORDER BY n DESC')
      .all(sinceIso) as Array<{ type: string; n: number }>;
    return rows.map((r) => ({ type: String(r.type), n: Number(r.n) }));
  } catch {
    // 老库没有这张表（迁移失败过）→ 当作没有埋点，不抛
    return [];
  }
}
