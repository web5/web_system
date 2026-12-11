import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { findTerms, planQuery } from '@fangcun/core';
import { openIndexDb } from './db';

/**
 * 检索（FTS5 / bm25）。
 *
 * 与 05 §4.3 的对应关系：V1 只做 ②硬过滤（目录 + text_status）+ ③BM25 召回 + ⑥组装解释，
 * 向量召回与 LLM 重排是 M1/M2 的事。**每个结果必须带引用坐标与「为什么命中」**，
 * 这是「可解释检索」的最低要求，也是投研场景能不能信这个结果的前提。
 */

export type SearchIntent = 'find_doc' | 'find_fact' | 'find_compare' | 'find_prior';

export interface SearchOptions {
  query: string;
  limit?: number;
  /** 意图：决定排序口径（find_doc 抬文件名） */
  intent?: SearchIntent;
  /** 只看这些扩展名（不带点） */
  types?: string[];
  /** 修改时间下界 / 上界（ISO 或 yyyy-mm-dd） */
  since?: string;
  until?: string;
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

export type SearchVerdict = 'enough' | 'thin' | 'none';

export interface SearchResponse {
  query: string
  hits: SearchHit[];
  total: number;
  tookMs: number;
  asOf: string;
  /** 检索器对「够不够」的裁决：模型据此决定作答还是换词（FR-6） */
  verdict: SearchVerdict;
  /** 查询词在命中里的覆盖率 0–1 */
  coverage: number;
  /** 下一步建议（人话，直接回灌模型） */
  next?: string;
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
  const intent: SearchIntent = opts.intent ?? 'find_fact';
  const types = (opts.types ?? []).map((t) => String(t).toLowerCase().replace(/^\./, '')).filter((t) => t.length > 0);
  const sinceMs = opts.since ? Date.parse(opts.since) : Number.NaN;
  const untilMs = opts.until ? Date.parse(opts.until) : Number.NaN;
  const typeSql = types.length > 0 ? ` AND f.ext IN (${types.map(() => '?').join(',')})` : '';
  const timeSql = `${Number.isFinite(sinceMs) ? ' AND f.mtime >= ?' : ''}${Number.isFinite(untilMs) ? ' AND f.mtime <= ?' : ''}`;
  const filterArgs = [...types, ...(Number.isFinite(sinceMs) ? [Math.floor(sinceMs)] : []), ...(Number.isFinite(untilMs) ? [Math.floor(untilMs)] : [])];

  const owned = opts.db ? null : openIndexDb(opts.dbPath);
  const db = opts.db ?? (owned as DatabaseSync);

  try {
    if (plan.match.length === 0 && plan.singleChars.length === 0) {
      return {
        query: opts.query,
        hits: [],
        total: 0,
        tookMs: Date.now() - started,
        asOf,
        verdict: 'none',
        coverage: 0,
        next: '查询里没有可检索的词：换成实词再试',
        note: '查询里没有可检索的词（只有标点/空白）',
      };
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
        WHERE chunks_fts MATCH ? AND f.text_status = 'indexed'${rootFilter}${typeSql}${timeSql}
        ORDER BY score
        LIMIT ?`;
      rows = db
        .prepare(sql)
        .all(plan.match, ...rootArgs, ...filterArgs, Math.min(limit * 6, 300)) as unknown as RawRow[];
      total = rows.length;
    }

    // find_doc 的文件名/目录路由（spec ③ 多路召回）：正文没有这个词、但文件名有的也必须能找到
    if (intent === 'find_doc' && plan.tokens.length > 0) {
      const nameSql = `
        SELECT ${BASE_COLUMNS}, 0 AS score
        FROM chunks c
        JOIN files f ON f.id = c.file_id
        WHERE f.path LIKE ? ESCAPE '\\' AND f.text_status = 'indexed'${rootFilter}${typeSql}${timeSql}
        LIMIT ?`;
      const nameRows: RawRow[] = [];
      for (const term of plan.tokens.slice(0, 6)) {
        if (term.length === 0) continue;
        const more = db
          .prepare(nameSql)
          .all(`%${escapeLike(term)}%`, ...rootArgs, ...filterArgs, Math.min(limit * 2, 60)) as unknown as RawRow[];
        nameRows.push(...more);
      }
      if (nameRows.length > 0) rows = rows.concat(nameRows);
    }

    // 单词 CJK（「房」「债」）打不中 bigram 索引 → 用 LIKE 兜底；只在 FTS 结果不足时做
    if (rows.length < limit && plan.singleChars.length > 0) {
      const likeSql = `
        SELECT ${BASE_COLUMNS}, 0 AS score
        FROM chunks c
        JOIN files f ON f.id = c.file_id
        WHERE c.text LIKE ? ESCAPE '\\' AND f.text_status = 'indexed'${rootFilter}${typeSql}${timeSql}
        LIMIT ?`;
      for (const ch of plan.singleChars.slice(0, 3)) {
        if (rows.length >= limit * 2) break;
        const more = db
          .prepare(likeSql)
          .all(`%${escapeLike(ch)}%`, ...rootArgs, ...filterArgs, Math.min(limit * 3, 100)) as unknown as RawRow[];
        rows = rows.concat(more);
      }
      note = '单字查询用 LIKE 兜底（bigram 索引对单字无效）';
    }

    // 排序：bm25 为主；find_doc 时文件名命中直接抬高（「那份年报」靠文件名比靠正文可靠）
    const termsLower = plan.tokens.map((t) => t.toLowerCase()).filter((t) => t.length > 0);
    // 分桶排序：find_doc 下「文件名命中」整桶优先（bm25 只在桶内比较），
    // 否则正文多命中的文件会永远压过文件名匹配 —— 而找材料时文件名才是最强信号
    const filenameHit = (row: RawRow): number => {
      if (intent !== 'find_doc') return 0;
      const base = path.basename(row.path).toLowerCase();
      return termsLower.some((t) => base.includes(t)) ? 1 : 0;
    };
    rows.sort((a, b) => {
      const bucket = filenameHit(b) - filenameHit(a);
      if (bucket !== 0) return bucket;
      return -Number(b.score) - -Number(a.score);
    });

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

    // 裁决：模型不该自己猜「够了没」，这里直接给结论 + 下一步
    const matchedTerms = new Set<string>();
    for (const row of rows) {
      const text = String(row.text).toLowerCase();
      for (const t of termsLower) if (text.includes(t)) matchedTerms.add(t);
    }
    const coverage = termsLower.length > 0 ? matchedTerms.size / termsLower.length : 0;
    const verdict: SearchVerdict =
      hits.length === 0 ? 'none' : coverage >= 0.6 && hits.length >= 3 ? 'enough' : 'thin';
    const next =
      verdict === 'enough'
        ? '可据此作答；引用必须带 locator'
        : verdict === 'thin'
          ? `命中 ${hits.length} 条、词覆盖 ${Math.round(coverage * 100)}%：建议换词或放宽 types/since（不要重复搜同一句）`
          : plan.match.length === 0
            ? '查询里没有可检索的词：换成实词再试'
            : '换关键词再试；若该目录还没建索引，请用户点「允许」建索引（kb.index）';

    return {
      query: opts.query,
      hits,
      total,
      tookMs: Date.now() - started,
      asOf,
      verdict,
      coverage,
      next,
      ...(note ? { note } : {}),
      ...(hits.length === 0 && plan.match.length > 0
        ? { note: note ?? '索引里没有命中；若目录已索引，可能是文件里没有这个词（换个关键词或确认内容）' }
        : {}),
    };
  } finally {
    if (owned) owned.close();
  }
}
