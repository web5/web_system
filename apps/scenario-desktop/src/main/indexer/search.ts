import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { findTerms, planQuery } from '@scenario/core';
import { openIndexDb } from './db';

/**
 * 检索（FTS5 / bm25）。
 *
 * 与 05 §4.3 的对应关系：V1 只做 ②硬过滤（目录 + text_status）+ ③BM25 召回 + ⑥组装解释，
 * 向量召回与 LLM 重排是 M1/M2 的事。**每个结果必须带引用坐标与「为什么命中」**，
 * 这是「可解释检索」的最低要求，也是投研场景能不能信这个结果的前提。
 */

export interface SearchOptions {
  query: string;
  limit?: number;
  /** 只在某个根目录下搜（模糊前缀匹配，不要求已经索引过） */
  root?: string;
  /** 同一文件最多返回几块，避免一个文件霸榜 */
  maxPerFile?: number;
  dbPath?: string;
  db?: DatabaseSync;
}

export interface Citation {
  path: string;
  chunkId: string;
  lineStart: number;
  lineEnd: number;
  charStart: number;
  charEnd: number;
  /** 可直接贴进对话/文章的行内定位串：`/abs/path.md#L5-L7` */
  locator: string;
}

export interface SearchHit {
  path: string;
  title: string;
  chunkId: string;
  kind: string;
  headingPath: string;
  score: number;
  matched: string[];
  why: string;
  snippet: string;
  citation: Citation;
  fileSize: number;
  fileMtime: string;
}

export interface SearchResponse {
  query: string
  hits: SearchHit[];
  total: number;
  tookMs: number;
  asOf: string;
  /** 检索器给调用方的实话：为什么没有结果 / 用了什么兜底 */
  note?: string;
}

interface RawRow {
  chunk_id: number;
  file_id: number;
  kind: string;
  ordinal: number;
  heading_path: string;
  line_start: number;
  line_end: number;
  char_start: number;
  char_end: number;
  text: string;
  path: string;
  size: number;
  mtime: number;
  score: number;
}

const SNIPPET_BEFORE = 60;
const SNIPPET_AFTER = 140;

function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, (m) => `\\${m}`);
}

/** 摘要：以第一个命中词为中心取窗口，前后加省略号（不改原文，只标位置） */
function snippetOf(text: string, matched: string[]): string {
  const flat = text.replace(/\n+/g, ' ').trim();
  if (flat.length === 0) return '';
  let at = -1;
  for (const term of matched) {
    const i = flat.toLowerCase().indexOf(term.toLowerCase());
    if (i >= 0 && (at < 0 || i < at)) at = i;
  }
  if (at < 0) return flat.slice(0, SNIPPET_BEFORE + SNIPPET_AFTER) + (flat.length > SNIPPET_BEFORE + SNIPPET_AFTER ? '…' : '');
  const start = Math.max(0, at - SNIPPET_BEFORE);
  const end = Math.min(flat.length, at + SNIPPET_AFTER);
  return `${start > 0 ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`;
}

function buildHit(row: RawRow, tokens: string[]): SearchHit {
  const matched = findTerms(row.text, tokens);
  const whyParts: string[] = [];
  if (matched.length > 0) whyParts.push(`命中「${matched.join('」「')}」`);
  if (row.heading_path) whyParts.push(`章节「${row.heading_path}」`);
  whyParts.push(`bm25 ${(-row.score).toFixed(3)}`);
  const lineStart = Number(row.line_start);
  const lineEnd = Number(row.line_end);
  return {
    path: row.path,
    title: path.basename(row.path),
    chunkId: String(row.chunk_id),
    kind: row.kind,
    headingPath: row.heading_path,
    score: -row.score,
    matched,
    why: whyParts.join(' · '),
    snippet: snippetOf(row.text, matched),
    citation: {
      path: row.path,
      chunkId: String(row.chunk_id),
      lineStart,
      lineEnd,
      charStart: Number(row.char_start),
      charEnd: Number(row.char_end),
      locator: `${row.path}#L${lineStart}-L${lineEnd}`,
    },
    fileSize: Number(row.size),
    fileMtime: new Date(Number(row.mtime)).toISOString(),
  };
}

const BASE_COLUMNS = `
  c.id AS chunk_id, c.file_id, c.kind, c.ordinal, c.heading_path,
  c.line_start, c.line_end, c.char_start, c.char_end, c.text,
  f.path AS path, f.size AS size, f.mtime AS mtime`;

export function searchIndex(opts: SearchOptions): SearchResponse {
  const started = Date.now();
  const asOf = new Date().toISOString();
  const limit = Math.max(1, Math.min(opts.limit ?? 10, 50));
  const maxPerFile = Math.max(1, opts.maxPerFile ?? 3);
  const plan = planQuery(opts.query);

  const owned = opts.db ? null : openIndexDb(opts.dbPath);
  const db = opts.db ?? (owned as DatabaseSync);

  try {
    if (plan.match.length === 0 && plan.singleChars.length === 0) {
      return { query: opts.query, hits: [], total: 0, tookMs: Date.now() - started, asOf, note: '查询里没有可检索的词（只有标点/空白）' };
    }

    const rootFilter = opts.root ? ` AND f.path LIKE ? ESCAPE '\\'` : '';
    const rootArgs = opts.root ? [`${escapeLike(path.resolve(opts.root))}%`] : [];

    let rows: RawRow[] = [];
    let note: string | undefined;
    let total = 0;

    if (plan.match.length > 0) {
      const sql = `
        SELECT ${BASE_COLUMNS}, bm25(chunks_fts) AS score
        FROM chunks_fts
        JOIN chunks c ON c.id = chunks_fts.chunk_id
        JOIN files f ON f.id = c.file_id
        WHERE chunks_fts MATCH ? AND f.text_status = 'indexed'${rootFilter}
        ORDER BY score
        LIMIT ?`;
      rows = db
        .prepare(sql)
        .all(plan.match, ...rootArgs, Math.min(limit * 6, 300)) as unknown as RawRow[];
      total = rows.length;
    }

    // 单词 CJK（「房」「债」）打不中 bigram 索引 → 用 LIKE 兜底；只在 FTS 结果不足时做
    if (rows.length < limit && plan.singleChars.length > 0) {
      const likeSql = `
        SELECT ${BASE_COLUMNS}, 0 AS score
        FROM chunks c
        JOIN files f ON f.id = c.file_id
        WHERE c.text LIKE ? ESCAPE '\\' AND f.text_status = 'indexed'${rootFilter}
        LIMIT ?`;
      for (const ch of plan.singleChars.slice(0, 3)) {
        if (rows.length >= limit * 2) break;
        const more = db
          .prepare(likeSql)
          .all(`%${escapeLike(ch)}%`, ...rootArgs, Math.min(limit * 3, 100)) as unknown as RawRow[];
        rows = rows.concat(more);
      }
      note = '单字查询用 LIKE 兜底（bigram 索引对单字无效）';
    }

    // 去重 + 每文件限额（同一段文本可能被 FTS 与 LIKE 各命中一次）
    const seenChunk = new Set<number>();
    const perFile = new Map<string, number>();
    const hits: SearchHit[] = [];
    for (const row of rows) {
      const cid = Number(row.chunk_id);
      if (seenChunk.has(cid)) continue;
      seenChunk.add(cid);
      const used = perFile.get(row.path) ?? 0;
      if (used >= maxPerFile) continue;
      perFile.set(row.path, used + 1);
      hits.push(buildHit(row, plan.tokens));
      if (hits.length >= limit) break;
    }

    return {
      query: opts.query,
      hits,
      total,
      tookMs: Date.now() - started,
      asOf,
      ...(note ? { note } : {}),
      ...(hits.length === 0 && plan.match.length > 0
        ? { note: note ?? '索引里没有命中；若目录已索引，可能是文件里没有这个词（换个关键词或确认内容）' }
        : {}),
    };
  } finally {
    if (owned) owned.close();
  }
}
