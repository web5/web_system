import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { searchIndex, type SearchHit } from './search';

/**
 * 空间指代预取（spec fangcun-retrieval-context FR-7/FR-8）。
 *
 * 只在**有指代词/空间名词/工作区实体**时预取一次，命中 top3 以「可能相关，未使用可忽略」注入。
 * 没有触发词就不预取 —— 否则每轮白烧一次检索 + 一段上下文（FR-8 的硬要求）。
 */

/** 指代 / 空间名词（人工白名单，可解释；宁可漏也不滥） */
const REFERENTIAL_RE =
  /(这份|那份|这篇|那篇|这个文档|那个文档|上次|之前|刚才|我的|我写|我做过|那本|那次的|年报|研报|纪要|笔记|合同|方案|报告|财报)/;

export function shouldPrefetch(instruction: string): boolean {
  if (REFERENTIAL_RE.test(instruction)) return true;
  return false;
}

export interface PrefetchResult {
  note: string;
  hits: SearchHit[];
}

/** 指令里的指代词去掉后再检索（否则「上次那篇」本身会被当成检索词） */
function toQuery(instruction: string): string {
  return instruction
    .replace(REFERENTIAL_RE, ' ')
    .replace(/[？?。，,、：:；;!！\n]+/g, ' ')
    .trim()
    .slice(0, 60);
}

function formatNote(hits: SearchHit[]): string {
  const lines = hits.map((h, i) => {
    const section = h.headingPath ? `「${h.headingPath}」` : '';
    return `${i + 1}) ${path.basename(h.path)} ${section} ${h.citation.locator}`;
  });
  const note = ['【可能相关的资料（未使用可忽略）】', ...lines].join('\n');
  return note.length > 600 ? `${note.slice(0, 599)}…` : note;
}

/**
 * 命中就返回注入块，否则 null。
 * 库里没建索引 / 查询为空 都返回 null —— 预取失败不应该变成一条错误提示。
 */
export function buildPrefetch(instruction: string, db: DatabaseSync): PrefetchResult | null {
  const text = instruction.trim();
  if (text.length === 0) return null;
  if (!shouldPrefetch(text)) return null;

  // 工作区实体命中（文件名出现在问句里）也算触发，用文件名直接查
  const query = toQuery(text);
  const tryQuery = (q: string): SearchHit[] => {
    if (q.trim().length === 0) return [];
    try {
      return searchIndex({ db, query: q, intent: 'find_doc', limit: 3 }).hits;
    } catch {
      return [];
    }
  };

  let hits = tryQuery(query);
  if (hits.length === 0) {
    // 兜底：拿问句里最长的中文片段（≥2 字）再试一次
    const chunks = text.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
    const longest = chunks.sort((a, b) => b.length - a.length)[0];
    if (longest) hits = tryQuery(longest.slice(0, 20));
  }
  if (hits.length === 0) return null;
  return { note: formatNote(hits.slice(0, 3)), hits: hits.slice(0, 3) };
}
