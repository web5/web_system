import type { DatabaseSync } from 'node:sqlite';

/**
 * 单块取上下文（spec fangcun-retrieval-context FR-3 / L2）。
 *
 * 模型对某条候选感兴趣时，只取**这一块**（≤1500 字）+ 相邻块指针，而不是 file.read 整篇。
 * 30 页研报整读 ≈ 2 万字，只有一段有用；按块取既省 token，又天然带 locator。
 */

export interface ChunkNeighbor {
  chunkId: string;
  ordinal: number;
  headingPath: string;
  lineStart: number;
  lineEnd: number;
}

export interface ChunkContext {
  chunkId: string;
  path: string;
  locator: string;
  headingPath: string;
  kind: string;
  page: number | null;
  lineStart: number;
  lineEnd: number;
  /** 单块正文（超过 1500 字会截断并标注） */
  text: string;
  truncated: boolean;
  prev: ChunkNeighbor | null;
  next: ChunkNeighbor | null;
}

interface Row {
  id: number;
  file_id: number;
  kind: string;
  ordinal: number;
  heading_path: string;
  page: number | null;
  line_start: number;
  line_end: number;
  text: string;
  path: string;
}

const MAX_CHARS = 1500;

export function getChunkContext(db: DatabaseSync, chunkId: number): ChunkContext | null {
  const row = db
    .prepare(
      `SELECT c.id, c.file_id, c.kind, c.ordinal, c.heading_path, c.page, c.line_start, c.line_end, c.text, f.path AS path
       FROM chunks c JOIN files f ON f.id = c.file_id
       WHERE c.id = ?`,
    )
    .get(chunkId) as Row | undefined;
  if (!row) return null;

  const neighbor = (ordinal: number): ChunkNeighbor | null => {
    const n = db
      .prepare(
        'SELECT id, ordinal, heading_path, line_start, line_end FROM chunks WHERE file_id = ? AND ordinal = ?',
      )
      .get(Number(row.file_id), ordinal) as
      | { id: number; ordinal: number; heading_path: string; line_start: number; line_end: number }
      | undefined;
    if (!n) return null;
    return {
      chunkId: String(n.id),
      ordinal: Number(n.ordinal),
      headingPath: String(n.heading_path),
      lineStart: Number(n.line_start),
      lineEnd: Number(n.line_end),
    };
  };

  const text = String(row.text);
  const truncated = text.length > MAX_CHARS;
  return {
    chunkId: String(row.id),
    path: String(row.path),
    locator: `${row.path}#L${row.line_start}-L${row.line_end}`,
    headingPath: String(row.heading_path),
    kind: String(row.kind),
    page: row.page === null ? null : Number(row.page),
    lineStart: Number(row.line_start),
    lineEnd: Number(row.line_end),
    text: truncated ? `${text.slice(0, MAX_CHARS)}…（已截断，原文 ${text.length} 字）` : text,
    truncated,
    prev: neighbor(Number(row.ordinal) - 1),
    next: neighbor(Number(row.ordinal) + 1),
  };
}
